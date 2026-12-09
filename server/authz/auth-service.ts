import {createHash,randomBytes,randomUUID} from 'node:crypto';
import type {Pool,PoolConnection,ResultSetHeader,RowDataPacket} from 'mysql2/promise';
import {DomainError} from '../../contracts/errors.js';
import {isUuid} from '../../contracts/meeting-events.js';
import {assertSystemAdminInTransaction} from './admin-guard.js';
import type {Principal} from './permissions.js';
import {grantDeadline} from './active-grants.js';
import {normalizeEmail} from './login-rate-limiter.js';
import {loginClients,type DeviceSession,type LoginClient,type ManagedDeviceSessions} from '../../contracts/auth-devices.js';
import {checkPassword,passwordHash,rehashPassword} from './passwords.js';

const digest=(token:string)=>createHash('sha256').update(token,'utf8').digest();
const opaque=()=>randomBytes(32).toString('base64url');
const ACCESS_TTL_SECONDS=15*60,REFRESH_TTL_SECONDS=30*24*60*60;
const invalidCredentials=()=>new DomainError('INVALID_CREDENTIALS','邮箱或密码错误',401);
const noDevice=()=>new DomainError('DEVICE_SESSION_NOT_FOUND','未找到登录设备',404);
const unavailableSession=()=>new DomainError('UNAUTHENTICATED','登录已失效',401);
const revokedDevice=()=>new DomainError('DEVICE_SESSION_REVOKED','此设备的登录已失效，请重新登录',401);

export class AuthService{
  constructor(private readonly pool:Pool,private readonly timedGrants=false,readonly managedDevices=false){}
  private async accessSeconds(db:PoolConnection,userId:string){
    if(!this.timedGrants)return ACCESS_TTL_SECONDS;
    const [rows]=await db.execute<RowDataPacket[]>(`SELECT LEAST(?,CEIL(TIMESTAMPDIFF(MICROSECOND,UTC_TIMESTAMP(3),MIN(expires_at))/1000000)) ttl
      FROM admin_role_deadlines WHERE user_id=? AND expires_at>UTC_TIMESTAMP(3)`,[ACCESS_TTL_SECONDS,userId]);
    return rows[0]?.ttl==null?ACCESS_TTL_SECONDS:Math.max(0,Number(rows[0].ttl));
  }
  private sessionExpiry(){
    const normal='TIMESTAMPADD(SECOND,?,UTC_TIMESTAMP(3))';
    return this.timedGrants?`LEAST(${normal},COALESCE((SELECT MIN(e.expires_at) FROM admin_role_deadlines e
      WHERE e.user_id=? AND e.expires_at>UTC_TIMESTAMP(3)),UTC_TIMESTAMP(3)+INTERVAL 1 DAY))`:normal;
  }
  static readonly passwordHash=passwordHash;
  private async issue(userId:string,email:string,verifiedHash:string,nextHash:string|undefined,client:LoginClient){
    const accessToken=opaque(),refreshToken=opaque(),familyId=randomUUID(),sessionId=randomUUID();
    const connection=await this.pool.getConnection();
    let expiresIn:number;
    try{
      await connection.beginTransaction();
      const [rows]=await connection.execute<RowDataPacket[]>(`SELECT enabled,email,password_hash,CAST(authz_epoch AS CHAR) AS epoch
        FROM users WHERE user_id=? FOR UPDATE`,[userId]);
      if(!rows[0]?.enabled||rows[0].email!==email)throw invalidCredentials();
      if(rows[0].password_hash!==verifiedHash){await connection.rollback();return undefined;}
      if(nextHash){
        await connection.execute('UPDATE users SET password_hash=? WHERE user_id=?',[nextHash,userId]);
        await connection.execute(`INSERT INTO audit_log(audit_id,actor_id,action_code,resource_type,resource_id,details_json)
          VALUES(?,?,'auth.password.rehashed','USER',?,JSON_OBJECT('algorithm','argon2id'))`,[randomUUID(),userId,userId]);
      }
      const epoch=String(rows[0].epoch);
      expiresIn=await this.accessSeconds(connection,userId);
      if(this.managedDevices){
        const [devices]=await connection.execute<RowDataPacket[]>(`SELECT device_id FROM auth_devices
          WHERE user_id=? AND revoked_at IS NULL AND expires_at>UTC_TIMESTAMP(3) ORDER BY renewed_at,device_id LIMIT 32`,[userId]);
        if(devices.length===32)await this.markDeviceRevoked(connection,userId,devices[0]!.device_id,'capacity');
        await connection.execute(`INSERT INTO auth_devices(device_id,user_id,client_kind,created_at,renewed_at,expires_at)
          VALUES(?,?,?,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3),TIMESTAMPADD(SECOND,?,UTC_TIMESTAMP(3)))`,[familyId,userId,client,REFRESH_TTL_SECONDS]);
      }
      await connection.execute(`INSERT INTO auth_sessions(session_id,user_id,access_token_hash,authz_epoch,expires_at)
        VALUES(?,?,?,?,${this.sessionExpiry()})`,[sessionId,userId,digest(accessToken),epoch,ACCESS_TTL_SECONDS,...(this.timedGrants?[userId]:[])]);
      if(this.managedDevices)await connection.execute('INSERT INTO auth_device_access(session_id,device_id) VALUES(?,?)',[sessionId,familyId]);
      await connection.execute(`INSERT INTO refresh_tokens(token_id,user_id,token_hash,family_id,expires_at)
        VALUES(?,?,?,?,TIMESTAMPADD(SECOND,?,UTC_TIMESTAMP(3)))`,[randomUUID(),userId,digest(refreshToken),familyId,REFRESH_TTL_SECONDS]);
      await connection.commit();
    }catch(e){await connection.rollback();throw e;}finally{connection.release();}
    return {accessToken,refreshToken,expiresIn};
  }
  async login(email:string,password:string,client:LoginClient='other'){
    if(!loginClients.includes(client))throw new DomainError('INVALID_LOGIN_CLIENT','登录端类型无效');
    const normalized=normalizeEmail(email);
    for(let attempt=0;attempt<2;attempt++){
      const [rows]=await this.pool.execute<RowDataPacket[]>(`SELECT user_id,email,password_hash,enabled FROM users WHERE email=?`,[normalized]);
      const user=rows[0];
      // Use the same identity as the limiter and run the expensive check outside the row lock.
      const previous=user?.enabled&&user.email===normalized&&typeof user.password_hash==='string'?String(user.password_hash):undefined;
      const checked=await checkPassword(password,previous);
      if(!previous||checked==='invalid')throw invalidCredentials();
      const issued=await this.issue(String(user!.user_id),normalized,previous,checked==='upgrade'?await rehashPassword(password):undefined,client);
      if(issued)return issued;
      // The other writer may have rehashed the same password or replaced it. Read and verify again.
    }
    throw invalidCredentials();
  }
  async createUser(email:string,password:string,tenantId:string,createdBy:string):Promise<string>{
    const normalized=normalizeEmail(email);
    if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)||!/^[A-Za-z0-9_-]{1,64}$/.test(tenantId))
      throw new DomainError('INVALID_USER','用户信息无效');
    if(!/^[0-9a-f-]{36}$/i.test(createdBy))throw new DomainError('INVALID_ACTOR','操作人无效');
    const passwordHash=await AuthService.passwordHash(password);const userId=randomUUID();const connection=await this.pool.getConnection();
    try{
      await connection.beginTransaction();
      await connection.execute(`INSERT INTO users(user_id,email,password_hash,tenant_id) VALUES(?,?,?,?)`,[userId,normalized,passwordHash,tenantId]);
      await connection.execute(`INSERT INTO audit_log(audit_id,actor_id,action_code,resource_type,resource_id,details_json)
        VALUES(?,?,?,'USER',?,JSON_OBJECT('tenantId',?))`,[randomUUID(),createdBy,'user.create',userId,tenantId]);
      await connection.commit();return userId;
    }catch(e){await connection.rollback();throw e;}finally{connection.release();}
  }
  async refresh(refreshToken:string){
    if(typeof refreshToken!=='string'||refreshToken.length<32||refreshToken.length>128)
      throw new DomainError('INVALID_REFRESH_TOKEN','刷新令牌无效',401);
    if(this.managedDevices)return this.refreshDevice(refreshToken);
    const connection=await this.pool.getConnection();
    try{
      await connection.beginTransaction();
      const [rows]=await connection.execute<RowDataPacket[]>(`SELECT token_id,user_id,family_id,expires_at<=UTC_TIMESTAMP(3) AS expired,consumed_at,revoked_at
        FROM refresh_tokens WHERE token_hash=? FOR UPDATE`,[digest(refreshToken)]);
      const row=rows[0];
      if(!row){await connection.rollback();throw new DomainError('INVALID_REFRESH_TOKEN','刷新令牌无效',401);}
      if(row.consumed_at||row.revoked_at){
        await connection.execute(`UPDATE refresh_tokens SET revoked_at=COALESCE(revoked_at,CURRENT_TIMESTAMP(3)) WHERE family_id=?`,[row.family_id]);
        await connection.execute(`UPDATE auth_sessions SET revoked_at=COALESCE(revoked_at,CURRENT_TIMESTAMP(3)) WHERE user_id=?`,[row.user_id]);
        await connection.commit();throw new DomainError('REFRESH_REUSE_DETECTED','刷新令牌重复使用，登录会话已撤销',401);
      }
      if(row.expired){
        await connection.execute(`UPDATE refresh_tokens SET revoked_at=CURRENT_TIMESTAMP(3) WHERE token_id=?`,[row.token_id]);
        await connection.commit();throw new DomainError('REFRESH_EXPIRED','刷新令牌已过期',401);
      }
      const [users]=await connection.execute<RowDataPacket[]>(`SELECT enabled,authz_epoch FROM users WHERE user_id=? FOR UPDATE`,[row.user_id]);
      const user=users[0];if(!user||!user.enabled){await connection.rollback();throw new DomainError('ACCOUNT_DISABLED','账号不可用',401);}
      const expiresIn=await this.accessSeconds(connection,row.user_id);
      const accessToken=opaque(),nextRefresh=opaque();
      await connection.execute(`UPDATE refresh_tokens SET consumed_at=CURRENT_TIMESTAMP(3) WHERE token_id=? AND consumed_at IS NULL`,[row.token_id]);
      await connection.execute(`INSERT INTO auth_sessions(session_id,user_id,access_token_hash,authz_epoch,expires_at)
        VALUES(?,?,?,?,${this.sessionExpiry()})`,[randomUUID(),row.user_id,digest(accessToken),user.authz_epoch,ACCESS_TTL_SECONDS,
          ...(this.timedGrants?[row.user_id]:[])]);
      await connection.execute(`INSERT INTO refresh_tokens(token_id,user_id,token_hash,family_id,expires_at)
        VALUES(?,?,?,?,TIMESTAMPADD(SECOND,?,UTC_TIMESTAMP(3)))`,[randomUUID(),row.user_id,digest(nextRefresh),row.family_id,REFRESH_TTL_SECONDS]);
      await connection.commit();return {accessToken,refreshToken:nextRefresh,expiresIn};
    }catch(e){try{await connection.rollback();}catch{}throw e;}finally{connection.release();}
  }
  async authenticate(accessToken:string):Promise<Principal>{
    return (await this.authenticateWithSession(accessToken)).principal;
  }
  async authenticateWithSession(accessToken:string):Promise<{principal:Principal;sessionId:string;deviceId?:string}>{
    if(typeof accessToken!=='string'||accessToken.length<32||accessToken.length>128)
      throw new DomainError('UNAUTHENTICATED','需要登录',401);
    return this.readSession(digest(accessToken));
  }
  // Internal continuation of an already authenticated session. Never accept a session ID as an HTTP credential.
  async authenticateSession(sessionId:string):Promise<Principal>{
    if(!isUuid(sessionId))throw new DomainError('UNAUTHENTICATED','登录已失效',401);
    return (await this.readSession(sessionId)).principal;
  }
  private async readSession(reference:Buffer|string){
    const [rows]=await this.pool.execute<RowDataPacket[]>(`SELECT u.user_id,u.tenant_id,u.enabled,s.session_id${this.managedDevices?',d.device_id':''},
        g.permission_code,g.scope_type,g.scope_id
      FROM auth_sessions s JOIN users u ON u.user_id=s.user_id
      ${this.managedDevices?`JOIN auth_device_access a ON a.session_id=s.session_id JOIN auth_devices d ON d.device_id=a.device_id
        AND d.user_id=s.user_id AND d.revoked_at IS NULL AND d.expires_at>UTC_TIMESTAMP(3)`:''}
      LEFT JOIN role_grants g ON g.user_id=u.user_id AND g.revoked_at IS NULL${grantDeadline('g',this.timedGrants)}
      WHERE ${typeof reference==='string'?'s.session_id':'s.access_token_hash'}=? AND s.revoked_at IS NULL AND s.expires_at>UTC_TIMESTAMP(3)
        AND s.authz_epoch=u.authz_epoch`,[reference]);
    const first=rows[0];if(!first||!first.enabled)throw new DomainError('UNAUTHENTICATED','登录已失效',401);
    const grants:Principal['grants'][number][]=[];
    for(const row of rows){
      if(typeof row.permission_code!=='string')continue;
      const code=row.permission_code;
      if(row.scope_type==='SYSTEM'&&row.scope_id==='SYSTEM')grants.push({permissionCode:code,scope:{type:'SYSTEM'}});
      if(row.scope_type==='TENANT'&&row.scope_id===first.tenant_id)grants.push({permissionCode:code,scope:{type:'TENANT'}});
      if(row.scope_type==='SELF'&&row.scope_id===first.user_id)grants.push({permissionCode:code,scope:{type:'SELF'}});
      if(row.scope_type==='ASSIGNED_KBS'){
        const kbIds=String(row.scope_id).split(',').filter(isUuid);
        if(kbIds.length)grants.push({permissionCode:code,scope:{type:'ASSIGNED_KBS',kbIds}});
      }
    }
    return {sessionId:String(first.session_id),...(this.managedDevices?{deviceId:String(first.device_id)}:{}),
      principal:{userId:String(first.user_id),tenantId:String(first.tenant_id),enabled:Boolean(first.enabled),grants}};
  }
  async logout(accessToken:string,refreshToken?:string):Promise<void>{
    if(this.managedDevices){
      if(accessToken.length<32||accessToken.length>128)return;
      const [sessions]=await this.pool.execute<RowDataPacket[]>(`SELECT s.session_id,s.user_id,a.device_id FROM auth_sessions s
        JOIN auth_device_access a ON a.session_id=s.session_id WHERE s.access_token_hash=?`,[digest(accessToken)]);
      const hit=sessions[0];if(!hit)return;
      await this.deviceTransaction(async c=>{
        await c.execute('SELECT 1 FROM users WHERE user_id=? FOR UPDATE',[hit.user_id]);
        const [liveAccess]=await c.execute<RowDataPacket[]>(`SELECT 1 FROM auth_sessions s JOIN users u ON u.user_id=s.user_id
          WHERE s.session_id=? AND u.enabled=1 AND s.authz_epoch=u.authz_epoch AND s.revoked_at IS NULL AND s.expires_at>UTC_TIMESTAMP(3)`,[hit.session_id]);
        if(!liveAccess.length){
          if(typeof refreshToken!=='string'||refreshToken.length<32||refreshToken.length>128)return;
          const [liveRefresh]=await c.execute<RowDataPacket[]>(`SELECT 1 FROM refresh_tokens
            WHERE token_hash=? AND user_id=? AND family_id=? AND revoked_at IS NULL AND consumed_at IS NULL AND expires_at>UTC_TIMESTAMP(3)`,
            [digest(refreshToken),hit.user_id,hit.device_id]);
          if(!liveRefresh.length)return;
        }
        await this.markDeviceRevoked(c,hit.user_id,hit.device_id,'logout');
      });
      return;
    }
    const connection=await this.pool.getConnection();
    try{
      await connection.beginTransaction();
      await connection.execute(`UPDATE auth_sessions SET revoked_at=CURRENT_TIMESTAMP(3) WHERE access_token_hash=?`,[digest(accessToken)]);
      if(refreshToken)await connection.execute(`UPDATE refresh_tokens SET revoked_at=CURRENT_TIMESTAMP(3) WHERE token_hash=?`,[digest(refreshToken)]);
      await connection.commit();
    }catch(e){await connection.rollback();throw e;}finally{connection.release();}
  }

  async devices(accessToken:string):Promise<{devices:DeviceSession[]}>{
    const {principal,deviceId}=await this.authenticateWithSession(accessToken);
    if(!deviceId)throw unavailableSession();
    return {devices:await this.deviceList(this.pool,principal.userId,deviceId)};
  }

  private async deviceList(db:Pool|PoolConnection,userId:string,current:string):Promise<DeviceSession[]>{
    const [rows]=await db.execute<RowDataPacket[]>(`SELECT device_id,client_kind,
      DATE_FORMAT(created_at,'%Y-%m-%dT%H:%i:%s.%fZ') AS created,DATE_FORMAT(renewed_at,'%Y-%m-%dT%H:%i:%s.%fZ') AS renewed,
      DATE_FORMAT(expires_at,'%Y-%m-%dT%H:%i:%s.%fZ') AS expires FROM auth_devices
      WHERE user_id=? AND revoked_at IS NULL AND expires_at>UTC_TIMESTAMP(3) ORDER BY renewed_at DESC,device_id LIMIT 32`,[userId]);
    return rows.map(r=>({deviceId:r.device_id,client:loginClients.includes(r.client_kind)?r.client_kind:'other',
      createdAt:r.created,lastRenewedAt:r.renewed,expiresAt:r.expires,current:r.device_id===current}));
  }

  async managedDeviceList(accessToken:string,value:string):Promise<ManagedDeviceSessions>{
    const email=normalizeEmail(value);
    if(email.length>320||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))throw new DomainError('DEVICE_ACCOUNT_EMAIL_INVALID','请输入完整邮箱',400);
    const {principal,sessionId,deviceId}=await this.authenticateWithSession(accessToken);
    if(!deviceId)throw unavailableSession();
    return this.deviceTransaction(async c=>{
      await assertSystemAdminInTransaction(c,principal.userId,'devices',this.timedGrants);
      await this.assertDeviceAccess(c,sessionId,principal.userId);
      const [rows]=await c.execute<RowDataPacket[]>('SELECT user_id,email,tenant_id,enabled FROM users WHERE email=? AND BINARY email=BINARY ?',[email,email]);
      const row=rows[0];if(!row)throw new DomainError('DEVICE_ACCOUNT_NOT_FOUND','未找到该邮箱的账号',404);
      return {account:{userId:row.user_id,email:row.email,tenantId:row.tenant_id,enabled:Boolean(row.enabled)},
        devices:await this.deviceList(c,row.user_id,deviceId)};
    });
  }

  async revokeManagedDevice(accessToken:string,userId:string,deviceId:string){
    const target=userId.toLowerCase(),id=deviceId.toLowerCase();
    if(!isUuid(target)||!isUuid(id))throw noDevice();
    const {principal,sessionId,deviceId:current}=await this.authenticateWithSession(accessToken);
    if(!current)throw unavailableSession();
    await this.deviceTransaction(async c=>{
      const actor=principal.userId;
      // Use the same user lock as refresh, and take both users' locks in stable order.
      for(const userId of [...new Set([actor,target])].sort())await c.execute('SELECT 1 FROM users WHERE user_id=? FOR UPDATE',[userId]);
      const authorize=()=>assertSystemAdminInTransaction(c,actor,'deviceRevoke',this.timedGrants);
      await authorize();await this.assertDeviceAccess(c,sessionId,actor);
      const [rows]=await c.execute<RowDataPacket[]>('SELECT 1 FROM auth_devices WHERE device_id=? AND user_id=? FOR UPDATE',[id,target]);
      if(!rows.length)throw noDevice();
      if(id===current)throw new DomainError('DEVICE_SESSION_CURRENT','请使用退出登录结束当前设备会话',409);
      await this.markDeviceRevoked(c,target,id,'admin',actor);
      await authorize();await this.assertDeviceAccess(c,sessionId,actor);
    });
  }

  private async assertDeviceAccess(c:PoolConnection,sessionId:string,userId:string){
    const [actor]=await c.execute<RowDataPacket[]>(`SELECT 1 FROM auth_sessions s JOIN users u ON u.user_id=s.user_id
      JOIN auth_device_access a ON a.session_id=s.session_id JOIN auth_devices d ON d.device_id=a.device_id AND d.user_id=s.user_id
      WHERE s.session_id=? AND s.user_id=? AND u.enabled=1 AND s.revoked_at IS NULL AND s.authz_epoch=u.authz_epoch AND s.expires_at>UTC_TIMESTAMP(3)
        AND d.revoked_at IS NULL AND d.expires_at>UTC_TIMESTAMP(3) FOR SHARE`,[sessionId,userId]);
    if(!actor.length)throw unavailableSession();
  }

  async assertSessionInTransaction(db:PoolConnection,sessionId:string,userId:string){
    if(!this.managedDevices||!isUuid(sessionId)||!isUuid(userId))throw unavailableSession();
    await this.assertDeviceAccess(db,sessionId,userId);
  }

  async revokeDevice(accessToken:string,deviceId:string){
    if(!isUuid(deviceId))throw noDevice();
    const {principal,sessionId,deviceId:current}=await this.authenticateWithSession(accessToken);
    if(!current)throw unavailableSession();
    await this.deviceTransaction(async c=>{
      const [users]=await c.execute<RowDataPacket[]>('SELECT enabled FROM users WHERE user_id=? FOR UPDATE',[principal.userId]);
      if(!users[0]?.enabled)throw unavailableSession();
      await this.assertDeviceAccess(c,sessionId,principal.userId);
      if(deviceId===current)throw new DomainError('DEVICE_SESSION_CURRENT','请使用退出登录结束当前设备会话',409);
      const [rows]=await c.execute<RowDataPacket[]>('SELECT 1 FROM auth_devices WHERE device_id=? AND user_id=? FOR UPDATE',[deviceId,principal.userId]);
      if(!rows.length)throw noDevice();
      await this.markDeviceRevoked(c,principal.userId,deviceId,'user');
    });
  }

  private async refreshDevice(refreshToken:string){
    const hash=digest(refreshToken);
    const [tokens]=await this.pool.execute<RowDataPacket[]>('SELECT user_id,family_id FROM refresh_tokens WHERE token_hash=?',[hash]);
    const ref=tokens[0];
    if(!ref)throw new DomainError('INVALID_REFRESH_TOKEN','刷新令牌无效',401);
    const result=await this.deviceTransaction(async c=>{
      // Device mutation lock order is user -> device -> token. Every write rechecks after acquiring those locks.
      const [users]=await c.execute<RowDataPacket[]>('SELECT enabled,CAST(authz_epoch AS CHAR) AS epoch FROM users WHERE user_id=? FOR UPDATE',[ref.user_id]);
      if(!users[0]?.enabled)throw unavailableSession();
      const [devices]=await c.execute<RowDataPacket[]>(`SELECT revoked_at,expires_at>UTC_TIMESTAMP(3) AS live
        FROM auth_devices WHERE device_id=? AND user_id=? FOR UPDATE`,[ref.family_id,ref.user_id]);
      if(!devices[0]||devices[0].revoked_at||!devices[0].live)throw revokedDevice();
      const [rows]=await c.execute<RowDataPacket[]>(`SELECT token_id,consumed_at,revoked_at,expires_at<=UTC_TIMESTAMP(3) AS expired
        FROM refresh_tokens WHERE token_hash=? AND user_id=? AND family_id=? FOR UPDATE`,[hash,ref.user_id,ref.family_id]);
      const token=rows[0];
      if(!token||token.expired)throw new DomainError('REFRESH_EXPIRED','刷新令牌已过期',401);
      if(token.consumed_at||token.revoked_at){
        await this.markDeviceRevoked(c,ref.user_id,ref.family_id,'refresh_replay');return undefined;
      }
      const accessToken=opaque(),nextRefresh=opaque(),sessionId=randomUUID(),expiresIn=await this.accessSeconds(c,ref.user_id);
      await c.execute('UPDATE refresh_tokens SET consumed_at=UTC_TIMESTAMP(3) WHERE token_id=?',[token.token_id]);
      await c.execute(`INSERT INTO auth_sessions(session_id,user_id,access_token_hash,authz_epoch,expires_at)
        VALUES(?,?,?,?,${this.sessionExpiry()})`,[sessionId,ref.user_id,digest(accessToken),users[0].epoch,ACCESS_TTL_SECONDS,...(this.timedGrants?[ref.user_id]:[])]);
      await c.execute('INSERT INTO auth_device_access(session_id,device_id) VALUES(?,?)',[sessionId,ref.family_id]);
      await c.execute(`INSERT INTO refresh_tokens(token_id,user_id,token_hash,family_id,expires_at)
        VALUES(?,?,?,?,TIMESTAMPADD(SECOND,?,UTC_TIMESTAMP(3)))`,[randomUUID(),ref.user_id,digest(nextRefresh),ref.family_id,REFRESH_TTL_SECONDS]);
      await c.execute(`UPDATE auth_devices SET renewed_at=UTC_TIMESTAMP(3),expires_at=TIMESTAMPADD(SECOND,?,UTC_TIMESTAMP(3)) WHERE device_id=?`,
        [REFRESH_TTL_SECONDS,ref.family_id]);
      return {accessToken,refreshToken:nextRefresh,expiresIn};
    });
    if(!result)throw new DomainError('REFRESH_REUSE_DETECTED','刷新令牌重复使用，此设备的登录已撤销',401);
    return result;
  }

  private async markDeviceRevoked(c:PoolConnection,userId:string,deviceId:string,reason:'user'|'logout'|'refresh_replay'|'capacity'|'admin',actorId=userId){
    const [result]=await c.execute<ResultSetHeader>(`UPDATE auth_devices SET revoked_at=UTC_TIMESTAMP(3)
      WHERE device_id=? AND user_id=? AND revoked_at IS NULL`,[deviceId,userId]);
    if(result.affectedRows)await c.execute(`INSERT INTO audit_log(audit_id,actor_id,action_code,resource_type,resource_id,details_json)
      VALUES(?,?,'auth.device.revoke','AUTH_DEVICE',?,?)`,[randomUUID(),actorId,deviceId,
      JSON.stringify(reason==='admin'?{reason,targetUserId:userId}:{reason})]);
  }

  private async deviceTransaction<T>(fn:(c:PoolConnection)=>Promise<T>){
    const c=await this.pool.getConnection();
    try{await c.beginTransaction();const value=await fn(c);await c.commit();return value;}
    catch(error){try{await c.rollback();}catch{c.destroy();}throw error;}finally{c.release();}
  }
}
