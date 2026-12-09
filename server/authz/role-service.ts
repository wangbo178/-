import {randomUUID} from 'node:crypto';
import type {Pool,PoolConnection,RowDataPacket} from 'mysql2/promise';
import {DomainError} from '../../contracts/errors.js';
import {isUint64,isUuid} from '../../contracts/meeting-events.js';
import type {Principal} from './permissions.js';
import {permissionCatalog} from './permissions.js';
import {grantDeadline} from './active-grants.js';

export type GrantScope='SYSTEM'|'TENANT'|'SELF'|'ASSIGNED_KBS';
export type GrantRequest={userId:string;permissionCode:string;scope?:GrantScope;kbIds?:string[]};
const permissionCode=/^[a-z][a-z0-9._-]{1,127}$/;
const templates=[
  {id:'SYSTEM_ADMIN',label:'系统管理员',permissions:['admin.console.enter','admin.roles.manage','config.read','config.publish']},
  {id:'OPS',label:'运维',permissions:['admin.console.enter','config.read','extension.manage','budget.read']},
  {id:'AUDITOR',label:'审计员',permissions:['admin.console.enter','audit.read']}
] as const;
export type Authority=RowDataPacket&{permission_code:string;scope_type:string;scope_id:string};
export type Account=RowDataPacket&{user_id:string;tenant_id:string;enabled:number;epoch:string};
type Library=RowDataPacket&{kb_id:string;owner_id:string;name:string;status:string};
export type Change={permissionCode:string;scope:GrantScope;scopeId:string};
const denied=()=>new DomainError('PERMISSION_DENIED','不能委派超出自身权限或数据范围的授权',403);
const invalid=()=>new DomainError('INVALID_GRANT','授权参数或权限目录范围无效',400);
const json=(x:unknown)=>typeof x==='string'?JSON.parse(x):x;
const idsIn=(scope:string)=>scope.split(',').filter(isUuid);
export const sys=(rows:Authority[],code:string)=>rows.some(g=>g.permission_code===code&&g.scope_type==='SYSTEM'&&g.scope_id==='SYSTEM');

export class RoleService{
  constructor(protected readonly pool:Pool,readonly knowledgeScopes=false,private readonly rolesEnabled=false,
    readonly timedBindings=false){}
  private direct(reference:string){
    return this.rolesEnabled?` AND NOT EXISTS(SELECT 1 FROM admin_role_projections x WHERE x.grant_id=${reference}.grant_id)`:'';
  }
  async users(){
    const [rows]=await this.pool.execute<Account[]>(`SELECT user_id,email,tenant_id,enabled,CAST(authz_epoch AS CHAR) AS epoch
      FROM users ORDER BY created_at DESC LIMIT 500`);
    return rows.map(r=>({userId:r.user_id,email:String(r.email),tenantId:r.tenant_id,enabled:Boolean(r.enabled),authzEpoch:r.epoch}));
  }
  async permissions(){
    const [rows]=await this.pool.execute<RowDataPacket[]>(`SELECT permission_code,label,allowed_scopes_json FROM permission_catalog WHERE enabled=1 ORDER BY permission_code`);
    return rows.map(r=>({code:String(r.permission_code),label:String(r.label),scopes:json(r.allowed_scopes_json) as string[]}));
  }
  async grantsForUser(p:Principal,userId:string){
    if(!isUuid(userId))throw invalid();
    const [rows]=await this.pool.execute<RowDataPacket[]>(`SELECT g.permission_code,g.scope_type,g.scope_id,g.granted_by,g.created_at
      FROM role_grants g JOIN users u ON u.user_id=g.user_id WHERE g.user_id=? AND g.revoked_at IS NULL
      AND (u.tenant_id=? OR g.scope_type='SYSTEM')${this.direct('g')} ORDER BY g.permission_code,g.scope_type,g.scope_id`,[userId,p.tenantId]);
    const ids=[...new Set(rows.filter(r=>r.scope_type==='ASSIGNED_KBS').flatMap(r=>idsIn(String(r.scope_id))))];
    const owner=ids.length?await this.account(this.pool,p.userId):undefined;
    const authority=owner?await this.authority(this.pool,p.userId):[];
    const [libraries]=ids.length&&owner?.enabled&&owner.tenant_id===p.tenantId?
      await this.pool.query<Library[]>('SELECT kb_id,owner_id,status FROM knowledge_libraries WHERE tenant_id=? AND kb_id IN (?)',[p.tenantId,ids]):[[]];
    const byId=new Map(libraries.map(k=>[k.kb_id,k]));
    return rows.flatMap(r=>{
      const code=String(r.permission_code);
      const kbIds=r.scope_type==='ASSIGNED_KBS'?idsIn(String(r.scope_id)).filter(id=>{
        const library=byId.get(id);return !!owner&&!!library&&this.kbAccess(owner,authority,code,library);
      }):undefined;
      if(kbIds&&!kbIds.length)return [];
      return [{permissionCode:code,scopeType:String(r.scope_type),scopeId:kbIds?.join(',')??String(r.scope_id),
        ...(kbIds?{kbIds}:{}),grantedBy:String(r.granted_by),createdAt:String(r.created_at)}];
    });
  }
  protected async withAdminLock<T>(fn:(connection:PoolConnection)=>Promise<T>):Promise<T>{
    const db=await this.pool.getConnection();let locked=false;
    try{
      const [rows]=await db.execute<RowDataPacket[]>(`SELECT GET_LOCK('raccoon:role-admin',5) AS acquired`);
      if(rows[0]?.acquired!==1)throw new DomainError('ROLE_ADMIN_BUSY','角色管理正在执行其他操作',409);
      locked=true;
      await db.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
      await db.beginTransaction();const result=await fn(db);await db.commit();return result;
    }catch(error){await db.rollback();throw error;}
    finally{
      if(locked)try{await db.query("SELECT RELEASE_LOCK('raccoon:role-admin')");}catch{db.destroy();}
      db.release();
    }
  }
  protected async authority(db:Pool|PoolConnection,id:string,lock=false,permanent=true){
    const [rows]=await db.execute<Authority[]>(`SELECT g.permission_code,g.scope_type,g.scope_id FROM role_grants g
      WHERE g.user_id=? AND g.revoked_at IS NULL${grantDeadline('g',this.timedBindings,permanent)}`+(lock?' FOR UPDATE':''),[id]);
    return rows;
  }
  protected async account(db:Pool|PoolConnection,id:string,lock=false){
    const [rows]=await db.execute<Account[]>(`SELECT user_id,tenant_id,enabled,CAST(authz_epoch AS CHAR) AS epoch FROM users
      WHERE user_id=?`+(lock?' FOR UPDATE':''),[id]);
    return rows[0];
  }
  protected async manage(db:PoolConnection,actor:Principal,targetId:string,grant:boolean){
    const owner=await this.account(db,actor.userId,true),authority=await this.authority(db,actor.userId,true);
    if(!actor.enabled||!owner?.enabled||owner.tenant_id!==actor.tenantId||
      !sys(authority,'admin.console.enter')||!sys(authority,'admin.roles.manage'))throw denied();
    const target=targetId===actor.userId?owner:await this.account(db,targetId,true);
    if(!target||grant&&!target.enabled)throw new DomainError('USER_NOT_FOUND','用户不可用',404);
    return {owner,target,authority};
  }
  protected async allowedScope(db:PoolConnection,code:string,scope:GrantScope){
    const known=permissionCatalog.find(p=>p.code===code);
    if(!known||!(known.scopes as readonly string[]).includes(scope))throw invalid();
    const [rows]=await db.execute<RowDataPacket[]>(`SELECT enabled,allowed_scopes_json FROM permission_catalog
      WHERE permission_code=? FOR SHARE`,[code]);
    const scopes=json(rows[0]?.allowed_scopes_json);
    if(!rows[0]?.enabled||!Array.isArray(scopes)||!scopes.includes(scope))throw invalid();
  }
  protected kbAccess(owner:Account,rows:Authority[],code:string,k:Library){
    return rows.some(g=>g.permission_code===code&&(g.scope_type==='TENANT'&&g.scope_id===owner.tenant_id||
      g.scope_type==='SELF'&&g.scope_id===owner.user_id&&k.owner_id===owner.user_id||
      g.scope_type==='ASSIGNED_KBS'&&idsIn(g.scope_id).includes(k.kb_id)));
  }
  async assignableLibraries(p:Principal,targetId:string,code:string){
    if(!this.knowledgeScopes||!isUuid(targetId)||!['knowledge.read','knowledge.manage'].includes(code))return [];
    const account=await this.account(this.pool,targetId);
    if(!account?.enabled||account.tenant_id!==p.tenantId||p.tenantId==='SYSTEM')return [];
    const [r]=await this.pool.execute<Library[]>(`SELECT k.kb_id,k.name FROM knowledge_libraries k JOIN users u
      ON u.user_id=? AND u.enabled=1 AND u.tenant_id=k.tenant_id
      WHERE k.tenant_id=? AND k.status IN ('ACTIVE','DISABLED') AND EXISTS(SELECT 1 FROM role_grants g
        WHERE g.user_id=u.user_id AND g.permission_code=? AND g.revoked_at IS NULL${grantDeadline('g',this.timedBindings,true)} AND
        ((g.scope_type='TENANT' AND g.scope_id=k.tenant_id) OR (g.scope_type='SELF' AND g.scope_id=u.user_id AND k.owner_id=u.user_id)
        OR (g.scope_type='ASSIGNED_KBS' AND FIND_IN_SET(k.kb_id,g.scope_id)>0)))
      ORDER BY k.created_at DESC,k.kb_id LIMIT 100`,[p.userId,p.tenantId,code]);
    return r.map(k=>({kbId:k.kb_id,name:k.name}));
  }
  async templateList(actor:Principal){
    const live=await this.authority(this.pool,actor.userId);
    const catalog=await this.permissions();
    return templates.map(t=>({...t,unavailable:t.permissions.filter(code=>!sys(live,code)||
      !catalog.some(p=>p.code===code&&p.scopes.includes('SYSTEM')))}));
  }
  async applyTemplate(actor:Principal,targetId:string,id:string,expectedEpoch:string){
    const template=templates.find(t=>t.id===id);
    if(!template||!isUuid(targetId)||!isUint64(expectedEpoch))throw invalid();
    return this.withAdminLock(async db=>{
      const {target,authority}=await this.manage(db,actor,targetId,true);
      if(target.epoch!==expectedEpoch)throw new DomainError('ROLE_EPOCH_CONFLICT','用户授权已变化，请刷新',409);
      for(const code of template.permissions){
        await this.allowedScope(db,code,'SYSTEM');
        if(!sys(authority,code))throw denied();
      }
      const added:Change[]=[];
      for(const code of template.permissions){
        const item={permissionCode:code,scope:'SYSTEM',scopeId:'SYSTEM'} as const;
        if(await this.add(db,actor.userId,targetId,item))added.push(item);
      }
      return {authzEpoch:await this.changed(db,actor.userId,target,'role.template.apply',added,{templateId:id})};
    });
  }
  async grant(actor:Principal,input:GrantRequest){return this.mutate(actor,input,true);}
  async revoke(actor:Principal,input:GrantRequest){return this.mutate(actor,input,false);}
  private async mutate(actor:Principal,{userId,permissionCode:code,scope='SYSTEM',kbIds}:GrantRequest,adding:boolean){
    if(!isUuid(userId)||!permissionCode.test(code)||!['SYSTEM','TENANT','SELF','ASSIGNED_KBS'].includes(scope)||
      (scope==='ASSIGNED_KBS'?(!this.knowledgeScopes||!Array.isArray(kbIds)||!kbIds.length||kbIds.length>20||
        !kbIds.every(isUuid)||new Set(kbIds).size!==kbIds.length):kbIds!==undefined))throw invalid();
    await this.withAdminLock(async db=>{
      const {owner,target,authority}=await this.manage(db,actor,userId,adding);
      await this.allowedScope(db,code,scope);
      let scopeIds:string[];
      if(scope==='SYSTEM'){
        if(!sys(authority,code))throw denied();
        scopeIds=['SYSTEM'];
      }else{
        if(owner.tenant_id!==target.tenant_id||target.tenant_id==='SYSTEM')throw denied();
        const tenant=authority.some(g=>g.permission_code===code&&g.scope_type==='TENANT'&&g.scope_id===owner.tenant_id);
        if(scope==='ASSIGNED_KBS'){
          const [rows]=await db.query<Library[]>(`SELECT kb_id,owner_id,status FROM knowledge_libraries
            WHERE tenant_id=? AND kb_id IN (?) ORDER BY kb_id FOR SHARE`,[target.tenant_id,[...kbIds!].sort()]);
          if(rows.length!==kbIds!.length||rows.some(k=>adding&&!['ACTIVE','DISABLED'].includes(k.status)||
            !this.kbAccess(owner,authority,code,k)))throw denied();
          scopeIds=kbIds!;
        }else{
          if(!tenant&&!(scope==='SELF'&&owner.user_id===target.user_id&&
            authority.some(g=>g.permission_code===code&&g.scope_type==='SELF'&&g.scope_id===owner.user_id)))throw denied();
          scopeIds=[scope==='TENANT'?target.tenant_id:target.user_id];
        }
      }
      const changes=scopeIds.map(scopeId=>({permissionCode:code,scope,scopeId}));
      if(adding){
        const changed:Change[]=[];
        for(const item of changes)if(await this.add(db,actor.userId,userId,item))changed.push(item);
        await this.changed(db,actor.userId,target,'role.grant',changed);
        return;
      }
      const [current]=await db.execute<Authority[]>(`SELECT g.grant_id,g.scope_id FROM role_grants g WHERE g.user_id=? AND g.permission_code=?
        AND g.scope_type=? AND g.revoked_at IS NULL${this.direct('g')} FOR UPDATE`,[userId,code,scope]);
      const affected=new Set<string>();
      const wasAdmin=scope==='SYSTEM'&&['admin.console.enter','admin.roles.manage'].includes(code)&&await this.isAdmin(db,target);
      for(const row of current){
        const before=scope==='ASSIGNED_KBS'?idsIn(row.scope_id):[row.scope_id];
        const removing=before.filter(id=>scopeIds.includes(id));if(!removing.length)continue;
        await db.execute('UPDATE role_grants SET revoked_at=UTC_TIMESTAMP(3) WHERE grant_id=?',[row.grant_id]);
        const preserved=before.filter(id=>!scopeIds.includes(id));
        for(const scopeId of preserved)await this.add(db,actor.userId,userId,{permissionCode:code,scope,scopeId});
        removing.forEach(id=>affected.add(id));
      }
      if(wasAdmin)await this.requireAdmin(db);
      await this.changed(db,actor.userId,target,'role.revoke',changes.filter(x=>affected.has(x.scopeId)));
    });
  }
  private async add(db:PoolConnection,actor:string,target:string,item:Change){
    const {permissionCode:code,scope,scopeId}=item;
    const [rows]=await db.execute<RowDataPacket[]>(`SELECT g.scope_id FROM role_grants g WHERE g.user_id=? AND g.permission_code=?
      AND g.scope_type=? AND g.revoked_at IS NULL${this.direct('g')} FOR UPDATE`,[target,code,scope]);
    if(rows.some(r=>r.scope_id===scopeId||scope==='ASSIGNED_KBS'&&idsIn(String(r.scope_id)).includes(scopeId)))return false;
    await db.execute(`INSERT INTO role_grants(grant_id,user_id,permission_code,scope_type,scope_id,granted_by)
      VALUES(?,?,?,?,?,?)`,[randomUUID(),target,code,scope,scopeId,actor]);
    return true;
  }
  protected async isAdmin(db:PoolConnection,target:Account){
    const rows=await this.authority(db,target.user_id);
    return !!target.enabled&&sys(rows,'admin.console.enter')&&sys(rows,'admin.roles.manage');
  }
  protected async requireAdmin(db:PoolConnection){
    const [rows]=await db.execute<RowDataPacket[]>(`SELECT 1 FROM users u
      JOIN role_grants a ON a.user_id=u.user_id AND a.permission_code='admin.console.enter'
      JOIN role_grants b ON b.user_id=u.user_id AND b.permission_code='admin.roles.manage'
      WHERE u.enabled=1 AND a.scope_type='SYSTEM' AND b.scope_type='SYSTEM' AND a.scope_id='SYSTEM' AND b.scope_id='SYSTEM'
      AND a.revoked_at IS NULL AND b.revoked_at IS NULL${grantDeadline('a',this.timedBindings,true)}
      ${grantDeadline('b',this.timedBindings,true)} LIMIT 1`);
    if(!rows.length)throw new DomainError('LAST_ADMIN_REQUIRED','不能撤销最后一个有效系统管理员的权限',409);
  }
  protected async changed(db:PoolConnection,actor:string,target:Account,action:string,changes:Change[],extra:object={},force=false){
    if(!changes.length&&!force)return target.epoch;
    const epoch=(BigInt(target.epoch)+1n).toString();
    await db.execute('UPDATE users SET authz_epoch=? WHERE user_id=?',[epoch,target.user_id]);
    await db.execute('UPDATE auth_sessions SET revoked_at=UTC_TIMESTAMP(3) WHERE user_id=? AND revoked_at IS NULL',[target.user_id]);
    const details=JSON.stringify({changes,authzEpoch:epoch,...extra});
    await db.execute(`INSERT INTO audit_log(audit_id,actor_id,action_code,resource_type,resource_id,details_json)
      VALUES(?,?,?,'USER',?,?)`,[randomUUID(),actor,action,target.user_id,details]);
    await db.execute(`INSERT INTO event_outbox(outbox_id,aggregate_type,aggregate_id,event_type,payload_json,status,available_at)
      VALUES(?,'USER',?,'AUTHZ_CHANGED',?,'PENDING',UTC_TIMESTAMP(3))`,
      [randomUUID(),target.user_id,JSON.stringify({userId:target.user_id,authzEpoch:epoch})]);
    return epoch;
  }
}
