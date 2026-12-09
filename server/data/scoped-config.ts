import {createHash,randomUUID} from 'node:crypto';
import type {Pool,PoolConnection,RowDataPacket} from 'mysql2/promise';
import {DomainError} from '../../contracts/errors.js';
import {isUuid} from '../../contracts/meeting-events.js';
import {scopedConfigValues,type ConfigScope,type ConfigVersions,type ScopedConfigView,type ScopedKey,type ScopedValues} from '../../contracts/scoped-config.js';
import {authorize,type Principal} from '../authz/permissions.js';
import {grantDeadline} from '../authz/active-grants.js';
import {assertSystemAdminInTransaction,authorizeSystemAdmin} from '../authz/admin-guard.js';

type Obj=Readonly<Record<string,unknown>>;
type Draft={values:unknown;expected:ConfigVersions};
type Layer={id:string|null;values:ScopedValues};
type Target={type:string;id:string;tenant:string|null;user:string|null;operator:boolean};
export type ScopedActor=Principal&{sessionId:string};
const keys=Object.keys(scopedConfigValues) as ScopedKey[];
const missing=()=>new DomainError('CONFIG_NOT_READY','配置版本不可用',503);
const denied=()=>new DomainError('PERMISSION_DENIED','没有配置该作用域的权限',403);
const invalid=()=>new DomainError('CONFIG_SCOPE_INVALID','设置不允许在此范围覆盖，或值无效');
const record=(x:unknown):x is Obj=>!!x&&typeof x==='object'&&!Array.isArray(x);
const decode=(x:unknown)=>typeof x==='string'?JSON.parse(x) as unknown:x;
const tenantKey=(tenant:string)=>/^[A-Za-z0-9_-]{1,64}$/.test(tenant)&&tenant!=='SYSTEM'?tenant:null;
const tenantScopeId=(tenant:string)=>createHash('sha256').update(tenant).digest('hex');
const userKey=(id:string)=>{if(!isUuid(id))throw denied();return id;};
const valueOk=(key:ScopedKey,v:unknown)=>{
  const rule=scopedConfigValues[key];
  return rule.kind==='boolean'?typeof v==='boolean':typeof v==='number'&&Number.isInteger(v)&&v>=rule.min&&v<=rule.max;
};
export function assertScopedSystemValue(key:string,value:unknown){
  if(Object.hasOwn(scopedConfigValues,key)&&value!==null&&!valueOk(key as ScopedKey,value))throw invalid();
}
function layerValues(value:unknown,scope:ConfigScope):ScopedValues{
  if(!record(value))throw invalid();
  return Object.fromEntries(Object.entries(value).map(([key,v])=>{
    if(!Object.hasOwn(scopedConfigValues,key)||scope==='user'&&!scopedConfigValues[key as ScopedKey].user||!valueOk(key as ScopedKey,v))throw invalid();
    return [key,v];
  }));
}
export function mergeScopedConfig(system:Obj,tenant:ScopedValues,user:ScopedValues):Required<ScopedValues>{
  return Object.fromEntries(keys.map(key=>{
    const rule=scopedConfigValues[key],base=system[key],t=tenant[key],u=user[key];
    if(base!==undefined&&base!==null&&!valueOk(key,base))throw missing();
    const parent=base??rule.baseline;
    const value=rule.merge==='and'?parent===true&&t!==false&&u!==false:rule.merge==='min'?
      Math.min(Number(parent),Number(t??parent),Number(u??parent)):u??t??parent;
    return [key,value];
  })) as Required<ScopedValues>;
}
const versionsMatch=(a:ConfigVersions,b:ConfigVersions)=>a.system===b?.system&&a.tenant===b?.tenant&&a.user===b?.user;

export class ScopedConfig{
  constructor(private readonly pool:Pool,private readonly timed=false){}
  private async view(db:Pool|PoolConnection,tenant:string|null,user:string|null){
    const [rows]=await db.execute<RowDataPacket[]>(`SELECT s.release_id AS system_id,s.values_json AS system_json,
      t.release_id AS tenant_id,tr.config_json AS tenant_json,u.release_id AS user_id,ur.config_json AS user_json
      FROM system_config_snapshots s
      LEFT JOIN scoped_config_heads t ON t.scope_type='TENANT' AND t.scope_id=?
      LEFT JOIN config_releases tr ON tr.release_id=t.release_id AND tr.scope_type='TENANT' AND tr.scope_id=t.scope_id AND tr.status='PUBLISHED'
      LEFT JOIN scoped_config_heads u ON u.scope_type='USER' AND u.scope_id=?
      LEFT JOIN config_releases ur ON ur.release_id=u.release_id AND ur.scope_type='USER' AND ur.scope_id=u.scope_id AND ur.status='PUBLISHED'
      WHERE s.scope_id='SYSTEM' AND s.active=1`,[tenant?tenantScopeId(tenant):null,user]);
    const r=rows[0],system=decode(r?.system_json);
    if(rows.length!==1||!isUuid(r?.system_id)||!record(system))throw missing();
    const read=(id:unknown,json:unknown,scope:ConfigScope):Layer=>{
      if(id===null)return {id:null,values:{}};
      if(!isUuid(id)||json===null)throw missing();
      try{return {id,values:layerValues(decode(json),scope)};}catch{throw missing();}
    };
    const t=read(r!.tenant_id,r!.tenant_json,'tenant'),u=read(r!.user_id,r!.user_json,'user');
    return {system,t,u,versions:{system:r!.system_id as string,tenant:t.id,user:u.id}};
  }
  async effective(tenant:string,user?:string){
    const current=await this.view(this.pool,tenantKey(tenant),user?userKey(user):null);
    return mergeScopedConfig(current.system,current.t.values,current.u.values);
  }
  async snapshot(tenant:string,user?:string){
    const current=await this.view(this.pool,tenantKey(tenant),user?userKey(user):null);
    const effective=mergeScopedConfig(current.system,current.t.values,current.u.values);
    const modelStamp=[current.versions.system,effective['modelGateway.enabled'],effective['modelGateway.maxOutputTokens']];
    return {releaseId:createHash('sha256').update(JSON.stringify(modelStamp)).digest('hex'),values:{...current.system,...effective}};
  }
  async read(p:Principal,scope:ConfigScope,selectedTenant?:string):Promise<ScopedConfigView>{
    const target=this.scope(p,scope,false,selectedTenant);
    if(target.operator)await this.ensureTenant(this.pool,target.tenant!);
    const current=await this.view(this.pool,target.tenant,target.user);
    return {versions:current.versions,effective:mergeScopedConfig(current.system,current.t.values,current.u.values),
      overrides:scope==='tenant'?current.t.values:current.u.values};
  }
  private scope(p:Principal,scope:ConfigScope,write:boolean,selectedTenant?:string):Target{
    if(!p.enabled)throw denied();
    if(scope==='user')return {type:'USER',id:userKey(p.userId),tenant:tenantKey(p.tenantId),user:p.userId,operator:false};
    if(selectedTenant!==undefined){
      authorizeSystemAdmin(p,write?'configWrite':'config');
      const tenant=tenantKey(selectedTenant);if(!tenant)throw invalid();
      return {type:'TENANT',id:tenantScopeId(tenant),tenant,user:null,operator:true};
    }
    const tenant=tenantKey(p.tenantId);if(!tenant)throw denied();
    authorize(p,write?['config.tenant.read','config.tenant.publish']:['config.tenant.read'],{tenantId:tenant,ownerId:p.userId});
    return {type:'TENANT',id:tenantScopeId(tenant),tenant,user:null,operator:false};
  }
  private async ensureTenant(db:Pool|PoolConnection,id:string){
    const [rows]=await db.execute<RowDataPacket[]>(`SELECT 1 FROM users WHERE tenant_id=? AND BINARY tenant_id=BINARY ? LIMIT 1`,[id,id]);
    if(!rows.length)throw new DomainError('TENANT_NOT_FOUND','租户不存在',404);
  }
  private async currentAuth(c:PoolConnection,p:ScopedActor,scope:ConfigScope,target:Target){
    const [rows]=await c.execute<RowDataPacket[]>('SELECT enabled,tenant_id FROM users WHERE user_id=? FOR SHARE',[p.userId]);
    if(!rows[0]?.enabled||rows[0].tenant_id!==p.tenantId)throw denied();
    const [sessions]=await c.execute<RowDataPacket[]>(`SELECT 1 FROM auth_sessions s JOIN users usr ON usr.user_id=s.user_id
      JOIN auth_device_access a ON a.session_id=s.session_id JOIN auth_devices d ON d.device_id=a.device_id AND d.user_id=s.user_id
      WHERE s.session_id=? AND s.user_id=? AND s.authz_epoch=usr.authz_epoch AND s.revoked_at IS NULL
        AND s.expires_at>UTC_TIMESTAMP(3) AND d.revoked_at IS NULL AND d.expires_at>UTC_TIMESTAMP(3) FOR SHARE`,[p.sessionId,p.userId]);
    if(!sessions.length)throw new DomainError('UNAUTHENTICATED','登录已失效',401);
    if(target.operator){await assertSystemAdminInTransaction(c,p.userId,'configWrite',this.timed);return;}
    if(scope==='tenant'){
      const [grants]=await c.execute<RowDataPacket[]>(`SELECT permission_code FROM role_grants g WHERE g.user_id=? AND g.scope_type='TENANT'
        AND BINARY g.scope_id=BINARY ? AND g.revoked_at IS NULL AND g.permission_code IN ('config.tenant.read','config.tenant.publish')
        ${grantDeadline('g',this.timed)} FOR SHARE`,[p.userId,p.tenantId]);
      if(!['config.tenant.read','config.tenant.publish'].every(code=>grants.some(g=>g.permission_code===code)))throw denied();
    }
  }
  private async registered(c:PoolConnection,values:ScopedValues){
    for(const key of Object.keys(values).sort() as ScopedKey[]){
      const [rows]=await c.execute<RowDataPacket[]>(`SELECT config_key,value_type,is_secret,apply_mode,validation_json FROM config_definitions
        WHERE config_key=? AND enabled=1 FOR SHARE`,[key]);
      const row=rows[0],rule=scopedConfigValues[key];
      if(row?.config_key!==key||row.is_secret||row.apply_mode!=='HOT'||row.value_type!==(rule.kind==='integer'?'number':'boolean'))throw invalid();
      const validation=decode(row.validation_json),value=values[key];
      if(!record(validation)||typeof value==='number'&&(
        typeof validation.min==='number'&&value<validation.min||typeof validation.max==='number'&&value>validation.max)||
        Array.isArray(validation.enum)&&!validation.enum.includes(value))throw invalid();
    }
  }
  async history(p:Principal,scope:ConfigScope,selectedTenant?:string){
    const {type,id,operator,tenant}=this.scope(p,scope,false,selectedTenant);
    if(operator)await this.ensureTenant(this.pool,tenant!);
    const [rows]=await this.pool.execute<RowDataPacket[]>(`SELECT release_id,DATE_FORMAT(published_at,'%Y-%m-%dT%H:%i:%s.%fZ') AS published
      FROM config_releases WHERE scope_type=? AND scope_id=? AND status='PUBLISHED' ORDER BY published_at DESC,release_id DESC LIMIT 50`,[type,id]);
    return {releases:rows.map(r=>({releaseId:String(r.release_id),publishedAt:String(r.published)}))};
  }
  preview(p:ScopedActor,scope:ConfigScope,draft:Draft,tenant?:string){return this.change(p,scope,draft,false,undefined,tenant);}
  publish(p:ScopedActor,scope:ConfigScope,draft:Draft,tenant?:string){return this.change(p,scope,draft,true,undefined,tenant);}
  restore(p:ScopedActor,scope:ConfigScope,source:string,expected:ConfigVersions,tenant?:string){
    if(!isUuid(source))throw invalid();return this.change(p,scope,{expected,values:{}},true,source,tenant);
  }
  private async change(p:ScopedActor,scope:ConfigScope,draft:Draft,write:boolean,source?:string,selectedTenant?:string):Promise<ScopedConfigView>{
    const target=this.scope(p,scope,true,selectedTenant),{type,id,tenant,user}=target;
    const c=await this.pool.getConnection();
    try{
      await c.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
      await c.beginTransaction();
      await this.currentAuth(c,p,scope,target);
      if(target.operator)await this.ensureTenant(c,tenant!);
      // The lock order is definitions -> system -> tenant -> user. SYSTEM publications therefore cannot race the version check.
      let proposed=layerValues(draft.values,scope);
      if(source){
        const [rows]=await c.execute<RowDataPacket[]>(`SELECT config_json FROM config_releases WHERE release_id=? AND scope_type=? AND scope_id=?
          AND status='PUBLISHED'`,[source,type,id]);
        if(!rows[0])throw new DomainError('RELEASE_NOT_FOUND','发布版本不存在',404);
        proposed=layerValues(decode(rows[0].config_json),scope);
      }
      await this.registered(c,proposed);
      await c.execute("SELECT release_id FROM system_config_snapshots WHERE scope_id='SYSTEM' FOR SHARE");
      if(tenant&&scope==='user'){
        // Materialize the empty tenant head too: an absent row at READ COMMITTED cannot lock a racing first release.
        await c.execute("INSERT INTO scoped_config_heads(scope_type,scope_id,release_id) VALUES('TENANT',?,NULL) ON DUPLICATE KEY UPDATE scope_id=scope_id",[tenantScopeId(tenant)]);
      }
      await c.execute(`INSERT INTO scoped_config_heads(scope_type,scope_id,release_id) VALUES(?,?,NULL)
        ON DUPLICATE KEY UPDATE scope_id=scope_id`,[type,id]);
      const old=await this.view(c,tenant,user);
      if(!versionsMatch(old.versions,draft.expected))throw new DomainError('CONFIG_RELEASE_CONFLICT','配置版本已更新，请重新读取',409);
      const effective=mergeScopedConfig(old.system,scope==='tenant'?proposed:old.t.values,scope==='user'?proposed:{});
      const previous=scope==='tenant'?old.t.values:old.u.values;
      const changed=keys.filter(k=>previous[k]!==proposed[k]);
      if(!write||!changed.length){await c.rollback();return {versions:old.versions,effective,overrides:proposed};}
      const releaseId=randomUUID();
      await c.execute(`INSERT INTO config_releases(release_id,scope_type,scope_id,status,config_json,created_by,published_at)
        VALUES(?,?,?,'PUBLISHED',?,?,UTC_TIMESTAMP(3))`,[releaseId,type,id,JSON.stringify(proposed),p.userId]);
      for(const key of changed){
        const [rows]=await c.execute<RowDataPacket[]>(`SELECT COALESCE(MAX(revision_no),0)+1 AS next_no FROM config_revisions
          WHERE scope_type=? AND scope_id=? AND config_key=?`,[type,id,key]);
        await c.execute(`INSERT INTO config_revisions(revision_id,scope_type,scope_id,config_key,value_json,revision_no,status,created_by)
          VALUES(?,?,?,?,?,?,?,?)`,[randomUUID(),type,id,key,proposed[key]===undefined?null:JSON.stringify(proposed[key]),rows[0]!.next_no,
          proposed[key]===undefined?'REMOVED':'PUBLISHED',p.userId]);
      }
      await c.execute('UPDATE scoped_config_heads SET release_id=? WHERE scope_type=? AND scope_id=?',[releaseId,type,id]);
      const details=JSON.stringify({scope:type,scopeId:scope==='tenant'?tenant:id,releaseId,keys:changed,...(source?{source}:{})});
      await c.execute(`INSERT INTO audit_log(audit_id,actor_id,action_code,resource_type,resource_id,details_json)
        VALUES(?,?,?,'CONFIG_RELEASE',?,?)`,[randomUUID(),p.userId,source?'config.scope.rollback':'config.scope.publish',releaseId,details]);
      await c.execute(`INSERT INTO event_outbox(outbox_id,aggregate_type,aggregate_id,event_type,payload_json,status,available_at)
        VALUES(?,'CONFIG_RELEASE',?,'CONFIG_RELEASE_ACTIVATED',?,'PENDING',UTC_TIMESTAMP(3))`,[randomUUID(),releaseId,details]);
      await this.currentAuth(c,p,scope,target);
      await c.commit();
      return {versions:{...old.versions,[scope]:releaseId},effective,overrides:proposed};
    }catch(error){try{await c.rollback();}catch{c.destroy();}throw error;}finally{c.release();}
  }
}
