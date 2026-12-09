import {randomUUID} from 'node:crypto';
import type {PoolConnection,RowDataPacket} from 'mysql2/promise';
import {DomainError} from '../../contracts/errors.js';
import {isUint64,isUuid,uint64Max} from '../../contracts/meeting-events.js';
import {authorizeAdmin,type Principal} from './permissions.js';
import {RoleService,sys,type Account,type Authority,type Change,type GrantScope} from './role-service.js';

export type RoleGrant={permissionCode:string;scope:GrantScope;kbIds?:string[]};
export type RoleDraft={name:string;scope:'SYSTEM'|'TENANT';grants:RoleGrant[]};
export type RoleUpdate={name:string;rowVersion:string;grants:RoleGrant[]};
export type RoleBinding={roleVersion:string;authzEpoch:string;bound:boolean;expiresAt?:string|null};
type Role=RowDataPacket&{role_id:string;tenant_id:string;scope_type:'SYSTEM'|'TENANT';name:string;version:string;grants_json:unknown;members:number};
const denied=()=>new DomainError('PERMISSION_DENIED','权限或数据范围不允许操作该角色',403);
const bad=()=>new DomainError('ROLE_INVALID','角色参数无效',400);
const stale=()=>new DomainError('ROLE_VERSION_CONFLICT','角色或用户授权已变化，请刷新',409);
const missing=()=>new DomainError('ROLE_NOT_FOUND','未找到可管理的角色',404);
const selectors=`r.role_id,r.tenant_id,r.scope_type,r.name,CAST(r.row_version AS CHAR) AS version,r.grants_json`;
const ordered=(a:RoleGrant,b:RoleGrant)=>(a.permissionCode+':'+a.scope).localeCompare(b.permissionCode+':'+b.scope);
const describe=(r:Role)=>({roleId:r.role_id,name:r.name,scope:r.scope_type,version:r.version,grants:readRules(r),members:Number(r.members??0)});
function label(name:unknown){
  if(typeof name!=='string'||!name.trim()||name.trim().length>100||/[\u0000-\u001f\u007f]/u.test(name))throw bad();
  return name.trim().normalize('NFC');
}
function rules(value:RoleGrant[],scope:'SYSTEM'|'TENANT'){
  if(!Array.isArray(value)||!value.length||value.length>24)throw bad();
  const result=value.map(g=>{
    if(!g||typeof g.permissionCode!=='string'||!['SYSTEM','TENANT','SELF','ASSIGNED_KBS'].includes(g.scope)||
      (scope==='SYSTEM')!==(g.scope==='SYSTEM'))throw bad();
    if(g.scope==='ASSIGNED_KBS'){
      if(!g.kbIds?.length||g.kbIds.length>20||!g.kbIds.every(isUuid)||new Set(g.kbIds).size!==g.kbIds.length)throw bad();
      return {permissionCode:g.permissionCode,scope:g.scope,kbIds:[...g.kbIds].sort()};
    }
    if(g.kbIds!==undefined)throw bad();
    return {permissionCode:g.permissionCode,scope:g.scope};
  }).sort(ordered);
  if(new Set(result.map(g=>g.permissionCode+':'+g.scope)).size!==result.length)throw bad();
  return result;
}
function readRules(r:Role){return rules((typeof r.grants_json==='string'?JSON.parse(r.grants_json):r.grants_json) as RoleGrant[],r.scope_type);}
const same=(a:RoleGrant[],b:RoleGrant[])=>JSON.stringify(a)===JSON.stringify(b);
const expiryText=(alias:string)=>`DATE_FORMAT(${alias}.expires_at,'%Y-%m-%dT%H:%i:%s.%fZ')`;
const iso=(x:unknown)=>typeof x==='string'?x.slice(0,23)+'Z':null;
function validDeadline(x:string){
  const value=Date.parse(x);
  return Number.isFinite(value)&&new Date(value).toISOString()===x;
}
const automated='00000000-0000-4000-8000-000000000000';

export class CustomRoles extends RoleService{
  private async role(db:PoolConnection,id:string,actor:Account){
    if(!isUuid(id))throw bad();
    const [r]=await db.execute<Role[]>(`SELECT ${selectors} FROM admin_roles r WHERE role_id=? AND
      (scope_type='SYSTEM' OR scope_type='TENANT' AND tenant_id=?) FOR UPDATE`,[id,actor.tenant_id]);
    if(!r[0])throw missing();
    return r[0];
  }
  private async delegation(db:PoolConnection,owner:Account,authority:Authority[],grants:RoleGrant[],scope:Role['scope_type'],adding:boolean){
    if(scope==='TENANT'&&(owner.tenant_id==='SYSTEM'||!this.knowledgeScopes&&grants.some(g=>g.scope==='ASSIGNED_KBS')))throw denied();
    for(const g of grants){
      if(adding)await this.allowedScope(db,g.permissionCode,g.scope);
      if(g.scope==='SYSTEM'){
        if(!sys(authority,g.permissionCode))throw denied();
      }else if(g.scope==='ASSIGNED_KBS'){
        const [libs]=await db.query<RowDataPacket[]>(`SELECT kb_id,owner_id,status FROM knowledge_libraries
          WHERE tenant_id=? AND kb_id IN (?) ORDER BY kb_id FOR SHARE`,[owner.tenant_id,g.kbIds!]);
        if(libs.length!==g.kbIds!.length||libs.some(k=>adding&&!['ACTIVE','DISABLED'].includes(k.status)||
          !this.kbAccess(owner,authority,g.permissionCode,k as Parameters<CustomRoles['kbAccess']>[3])))throw denied();
      }else if(!authority.some(a=>a.permission_code===g.permissionCode&&a.scope_type==='TENANT'&&a.scope_id===owner.tenant_id)){
        // A role may be bound to users other than its editor, so SELF must derive from tenant authority.
        throw denied();
      }
    }
  }
  private async members(db:PoolConnection,r:Role){
    const [rows]=await db.execute<Account[]>(`SELECT u.user_id,u.tenant_id,u.enabled,CAST(u.authz_epoch AS CHAR) epoch
      FROM admin_user_roles b JOIN users u ON u.user_id=b.user_id AND u.tenant_id=b.tenant_id
      WHERE b.role_id=?${this.timedBindings?` AND NOT EXISTS(SELECT 1 FROM admin_role_deadlines e
        WHERE e.role_id=b.role_id AND e.user_id=b.user_id AND e.expires_at<=UTC_TIMESTAMP(3))`:''} ORDER BY u.user_id FOR UPDATE`,[r.role_id]);
    return rows;
  }
  private async project(db:PoolConnection,r:Role,actor:string,u:Account,grants:RoleGrant[]){
    if(r.scope_type==='TENANT'&&r.tenant_id!==u.tenant_id)throw denied();
    const rows=grants.flatMap(g=>(g.kbIds??[g.scope==='SYSTEM'?'SYSTEM':g.scope==='SELF'?u.user_id:u.tenant_id])
      .map(scopeId=>[randomUUID(),u.user_id,g.permissionCode,g.scope,scopeId,actor]));
    await db.query('INSERT INTO role_grants(grant_id,user_id,permission_code,scope_type,scope_id,granted_by) VALUES ?',[rows]);
    await db.query('INSERT INTO admin_role_projections(grant_id,role_id,user_id) VALUES ?',[rows.map(row=>[row[0],r.role_id,u.user_id])]);
  }
  private async discard(db:PoolConnection,r:Role,user:string){
    await db.execute(`UPDATE role_grants g JOIN admin_role_projections x ON x.grant_id=g.grant_id AND x.user_id=g.user_id
      SET g.revoked_at=UTC_TIMESTAMP(3) WHERE x.role_id=? AND x.user_id=? AND g.revoked_at IS NULL`,[r.role_id,user]);
    // Keep inactive projections for traceability and to distinguish origins in historical inspection.
  }
  private async audit(db:PoolConnection,p:Principal,r:Role,action:string,details:object){
    await db.execute(`INSERT INTO audit_log(audit_id,actor_id,action_code,resource_type,resource_id,details_json)
      VALUES(?,?,?,'ADMIN_ROLE',?,?)`,[randomUUID(),p.userId,action,r.role_id,JSON.stringify(details)]);
  }
  async list(p:Principal){
    authorizeAdmin(p,['admin.roles.manage'],{tenantId:'SYSTEM',ownerId:'SYSTEM'});
    const [rows]=await this.pool.execute<Role[]>(`SELECT r.role_id,r.name,r.scope_type,CAST(r.row_version AS CHAR) AS version,
      (SELECT COUNT(*) FROM admin_user_roles b WHERE b.role_id=r.role_id${this.timedBindings?` AND NOT EXISTS(
        SELECT 1 FROM admin_role_deadlines e WHERE e.role_id=b.role_id AND e.user_id=b.user_id AND e.expires_at<=UTC_TIMESTAMP(3))`:''}) members
      FROM admin_roles r WHERE r.scope_type='SYSTEM' OR r.scope_type='TENANT' AND r.tenant_id=?
      ORDER BY r.scope_type,r.name,r.role_id LIMIT 100`,[p.tenantId]);
    // Name, scope and counts are metadata. Show full definition through the scoped detail endpoint.
    return rows.map(r=>({roleId:r.role_id,name:r.name,scope:r.scope_type,version:r.version,members:Number(r.members)}));
  }
  async detail(p:Principal,id:string){
    return this.withAdminLock(async db=>{
      const {owner,authority}=await this.manage(db,p,p.userId,false),r=await this.role(db,id,owner);
      await this.delegation(db,owner,authority,readRules(r),r.scope_type,false);
      return {...describe(r),members:(await this.members(db,r)).length};
    });
  }
  async boundRoles(p:Principal,id:string){
    if(!isUuid(id))throw bad();
    authorizeAdmin(p,['admin.roles.manage'],{tenantId:'SYSTEM',ownerId:'SYSTEM'});
    const [rows]=await this.pool.execute<RowDataPacket[]>(`SELECT b.role_id,r.name,r.scope_type,CAST(r.row_version AS CHAR) version
      ${this.timedBindings?`,${expiryText('e')} AS expires_at`:',NULL AS expires_at'}
      FROM admin_user_roles b JOIN admin_roles r ON r.role_id=b.role_id
      ${this.timedBindings?'LEFT JOIN admin_role_deadlines e ON e.role_id=b.role_id AND e.user_id=b.user_id':''}
      WHERE b.user_id=? AND (r.scope_type='SYSTEM' OR r.tenant_id=? AND b.tenant_id=r.tenant_id)
      ${this.timedBindings?'AND (e.expires_at IS NULL OR e.expires_at>UTC_TIMESTAMP(3))':''} ORDER BY r.name,r.role_id LIMIT 100`,
      [id,p.tenantId]);
    return rows.map(r=>({roleId:r.role_id,name:r.name,scope:r.scope_type,version:r.version,expiresAt:iso(r.expires_at)}));
  }
  async create(p:Principal,draft:RoleDraft){
    if(!['SYSTEM','TENANT'].includes(draft.scope))throw bad();
    const name=label(draft.name),grants=rules(draft.grants,draft.scope);
    return this.withAdminLock(async db=>{
      const {owner,authority}=await this.manage(db,p,p.userId,false);
      await this.delegation(db,owner,authority,grants,draft.scope,true);
      const id=randomUUID(),tenant=draft.scope==='SYSTEM'?'SYSTEM':owner.tenant_id;
      await this.nameAvailable(db,draft.scope,tenant,name,id);
      await db.execute(`INSERT INTO admin_roles(role_id,scope_type,tenant_id,name,grants_json,created_by) VALUES(?,?,?,?,?,?)`,
        [id,draft.scope,tenant,name,JSON.stringify(grants),p.userId]);
      const role=await this.role(db,id,owner);
      await this.audit(db,p,role,'role.create',{name,scope:draft.scope,grants});
      return describe(role);
    });
  }
  private async nameAvailable(db:PoolConnection,scope:string,tenant:string,name:string,id:string){
    const [found]=await db.execute<RowDataPacket[]>('SELECT role_id FROM admin_roles WHERE scope_type=? AND tenant_id=? AND name=? AND role_id<>?',
      [scope,tenant,name,id]);
    if(found.length)throw new DomainError('ROLE_NAME_CONFLICT','该范围下已有同名角色',409);
  }
  async update(p:Principal,id:string,input:RoleUpdate){
    if(!isUint64(input.rowVersion)||BigInt(input.rowVersion)>=uint64Max)throw bad();
    const name=label(input.name);
    return this.withAdminLock(async db=>{
      const {owner,authority}=await this.manage(db,p,p.userId,false),r=await this.role(db,id,owner);
      if(r.version!==input.rowVersion)throw stale();
      const previous=readRules(r),next=rules(input.grants,r.scope_type),diff=!same(previous,next);
      await this.delegation(db,owner,authority,previous,r.scope_type,false);
      await this.delegation(db,owner,authority,next,r.scope_type,true);
      await this.nameAvailable(db,r.scope_type,r.tenant_id,name,id);
      const users=await this.members(db,r);
      if(!diff&&name===r.name)return {...describe(r),members:users.length};
      if(diff){
        for(const u of users){
          await this.discard(db,r,u.user_id);
          await this.project(db,r,p.userId,u,next);
          await this.changed(db,p.userId,u,'role.binding.refresh',[],{roleId:id},true);
        }
        await this.requireAdmin(db);
      }
      await db.execute('UPDATE admin_roles SET name=?,grants_json=?,row_version=row_version+1 WHERE role_id=?',[name,JSON.stringify(next),id]);
      await this.audit(db,p,r,'role.update',{name,previous,next,version:String(BigInt(r.version)+1n)});
      return {...describe(await this.role(db,id,owner)),members:users.length};
    });
  }
  async remove(p:Principal,id:string,expected:string){
    if(!isUint64(expected))throw bad();
    return this.withAdminLock(async db=>{
      const {owner,authority}=await this.manage(db,p,p.userId,false),r=await this.role(db,id,owner);
      if(r.version!==expected)throw stale();
      await this.delegation(db,owner,authority,readRules(r),r.scope_type,false);
      const [remaining]=await db.execute<RowDataPacket[]>('SELECT 1 FROM admin_user_roles WHERE role_id=? LIMIT 1',[id]);
      if(remaining.length)throw new DomainError('ROLE_IN_USE','角色仍绑定用户，请先解除绑定',409);
      await db.execute('DELETE FROM admin_roles WHERE role_id=?',[id]);
      await this.audit(db,p,r,'role.delete',{name:r.name,version:r.version});
    });
  }
  async bind(p:Principal,targetId:string,id:string,input:RoleBinding){
    if(!isUuid(targetId)||!isUint64(input.roleVersion)||!isUint64(input.authzEpoch)||typeof input.bound!=='boolean'||
      input.expiresAt!==undefined&&(!this.timedBindings||!input.bound||
        input.expiresAt!==null&&(typeof input.expiresAt!=='string'||!validDeadline(input.expiresAt))))throw bad();
    return this.withAdminLock(async db=>{
      const {owner,target,authority}=await this.manage(db,p,targetId,input.bound),r=await this.role(db,id,owner);
      if(r.scope_type==='TENANT'&&target.tenant_id!==r.tenant_id)throw denied();
      if(r.version!==input.roleVersion)throw stale();
      const grants=readRules(r);
      await this.delegation(db,owner,authority,grants,r.scope_type,input.bound);
      const [prior]=await db.execute<RowDataPacket[]>('SELECT user_id FROM admin_user_roles WHERE role_id=? AND user_id=? FOR UPDATE',[id,targetId]);
      const previous=this.timedBindings?await this.deadline(db,id,targetId):undefined;
      const previousExpiry=iso(previous?.expires_at);
      const expiresAt=input.bound?(input.expiresAt===undefined?previousExpiry:input.expiresAt):null;
      if(!!prior.length===input.bound&&(!input.bound||!previous?.expired&&expiresAt===previousExpiry))
        return {bound:input.bound,authzEpoch:target.epoch,expiresAt};
      if(target.epoch!==input.authzEpoch)throw stale();
      if(expiresAt!==null){
        const date=expiresAt.replace('T',' ').slice(0,-1);
        const [valid]=await db.execute<RowDataPacket[]>(`SELECT CAST(? AS DATETIME(3))>UTC_TIMESTAMP(3)
          AND CAST(? AS DATETIME(3))<=DATE_ADD(UTC_TIMESTAMP(3),INTERVAL 30 DAY) ok`,[date,date]);
        if(!valid[0]?.ok)throw new DomainError('ROLE_EXPIRY_INVALID','角色到期时间需在未来 30 天内',400);
      }
      if(input.bound){
        if(!prior.length){
          const [counts]=await db.execute<RowDataPacket[]>(`SELECT (SELECT COUNT(*) FROM admin_user_roles WHERE role_id=?) members,
            (SELECT COUNT(*) FROM admin_user_roles WHERE user_id=?) roles`,[id,targetId]);
          if(Number(counts[0]?.members)>=100||Number(counts[0]?.roles)>=24)
            throw new DomainError('ROLE_BINDING_LIMIT','角色绑定数量已达上限',409);
          await db.execute('INSERT INTO admin_user_roles(role_id,user_id,tenant_id,assigned_by) VALUES(?,?,?,?)',[id,targetId,target.tenant_id,p.userId]);
        }else await this.discard(db,r,targetId);
        if(this.timedBindings){
          await db.execute('DELETE FROM admin_role_deadlines WHERE role_id=? AND user_id=?',[id,targetId]);
          if(expiresAt)await db.execute('INSERT INTO admin_role_deadlines(role_id,user_id,expires_at) VALUES(?,?,?)',
            [id,targetId,expiresAt.replace('T',' ').slice(0,-1)]);
        }
        await this.project(db,r,p.userId,target,grants);
        if(prior.length&&expiresAt)await this.requireAdmin(db);
      }else{
        await this.discard(db,r,targetId);
        await db.execute('DELETE FROM admin_user_roles WHERE role_id=? AND user_id=?',[id,targetId]);
        if(this.timedBindings)await db.execute('DELETE FROM admin_role_deadlines WHERE role_id=? AND user_id=?',[id,targetId]);
        await this.requireAdmin(db);
      }
      const action=input.bound?(prior.length?'role.binding.expiry.change':'role.bind'):'role.unbind';
      return {bound:input.bound,expiresAt,authzEpoch:await this.changed(db,p.userId,target,action,[],{roleId:id,expiresAt},true)};
    });
  }
  private async deadline(db:PoolConnection,role:string,user:string){
    const [rows]=await db.execute<RowDataPacket[]>(`SELECT ${expiryText('e')} AS expires_at,expires_at<=UTC_TIMESTAMP(3) expired
      FROM admin_role_deadlines e WHERE role_id=? AND user_id=? FOR UPDATE`,[role,user]);
    return rows[0];
  }
  async expireOne(){
    if(!this.timedBindings)return false;
    // No shared admin lock acquisition while idle. Recheck under lock before applying.
    const [rows]=await this.pool.query<RowDataPacket[]>(`SELECT role_id,user_id FROM admin_role_deadlines
      WHERE expires_at<=UTC_TIMESTAMP(3) ORDER BY expires_at,role_id,user_id LIMIT 1`);
    const item=rows[0];if(!item)return false;
    return this.withAdminLock(async db=>{
      const user=await this.account(db,item.user_id,true);
      const expiry=await this.deadline(db,item.role_id,item.user_id);
      if(!expiry?.expired)return false;
      const role={role_id:item.role_id} as Role;
      await this.discard(db,role,item.user_id);
      await db.execute('DELETE FROM admin_user_roles WHERE role_id=? AND user_id=?',[item.role_id,item.user_id]);
      await db.execute('DELETE FROM admin_role_deadlines WHERE role_id=? AND user_id=?',[item.role_id,item.user_id]);
      if(user)await this.changed(db,automated,user,'role.binding.expired',[],{roleId:item.role_id,expiresAt:iso(expiry.expires_at)},true);
      return true;
    });
  }
}
