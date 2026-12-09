import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import type {Pool,PoolConnection,RowDataPacket} from 'mysql2/promise';
import {DomainError} from '../../contracts/errors.js';
import {assertSystemAdminInTransaction} from '../authz/admin-guard.js';
import {encryptionProfileSetting} from '../../contracts/encryption-profiles.js';
import {trustedLoginProxyIps,trustedLoginProxySetting} from '../authz/login-client-ip.js';
import {assertScopedSystemValue} from './scoped-config.js';
import {audioDiscoveryRules,audioDiscoverySetting} from '../config/audio-discovery.js';
import {bumpCredentialCacheEpoch} from './credential-cache-epoch.js';
import {mcpServersSetting,mcpSettings} from '../config/mcp-settings.js';
import {capabilityFingerprint} from '../capabilities/registry.js';

type Values=Readonly<Record<string,unknown>>;
type SecretRef={secretId:string;secretVersion:number};
type Rules={required?:boolean;min?:number;max?:number;enum?:unknown[]};
type Definition=RowDataPacket&{config_key:string;value_type:string;is_secret:number;default_json:unknown;validation_json:unknown};
type Snapshot={releaseId:string|null;values:Values};

function json(value:unknown):unknown{return typeof value==='string'?JSON.parse(value):value;}
function record(value:unknown):value is Values{return !!value&&typeof value==='object'&&!Array.isArray(value);}
function stored(value:unknown):Values{
  const data=json(value);
  if(!record(data))throw new DomainError('INVALID_CONFIG','数据库配置格式无效',503);
  return data;
}
function invalid(key:string,reason:string):never{
  throw new DomainError('CONFIG_VALIDATION_FAILED','配置项 '+key+' '+reason);
}
function validate(key:string,value:unknown,type:string,rules:Rules){
  if(value===null){if(rules.required)invalid(key,'必填');return;}
  const valid=type==='string'?typeof value==='string':type==='number'?typeof value==='number'&&Number.isFinite(value):
    type==='boolean'?typeof value==='boolean':type==='object'?record(value):false;
  if(!valid)invalid(key,'类型无效');
  const size=typeof value==='string'?value.length:typeof value==='number'?value:undefined;
  if(size!==undefined&&(rules.min!==undefined&&size<rules.min||rules.max!==undefined&&size>rules.max))invalid(key,'超出允许范围');
  if(rules.enum&&!rules.enum.some(item=>isDeepStrictEqual(item,value)))invalid(key,'不在允许范围内');
}
function secretRef(value:unknown):SecretRef{
  if(!record(value))throw new DomainError('CONFIG_SECRET_REFERENCE_REQUIRED','敏感配置必须使用加密引用');
  const {secretId,secretVersion}=value;
  if(typeof secretId!=='string'||!/^[A-Za-z0-9-]{1,64}$/.test(secretId)||typeof secretVersion!=='number'||
    !Number.isSafeInteger(secretVersion)||secretVersion<1||Object.keys(value).some(k=>k!=='secretId'&&k!=='secretVersion'))
    throw new DomainError('CONFIG_SECRET_REFERENCE_INVALID','敏感配置引用无效');
  return {secretId,secretVersion};
}

export class ConfigPublisher{
  constructor(private readonly pool:Pool,private readonly timedGrants=false,private readonly notifyCredentialCache=false,
    private readonly mcpEnabled=false){}

  private async verifyMcpChange(db:PoolConnection,before:unknown,after:unknown,releaseId:string|null){
    if(!this.mcpEnabled)throw new DomainError('MCP_SCHEMA_REQUIRED','远程工具配置需要数据库升级',503);
    const previous=mcpSettings(before),next=mcpSettings(after);
    for(const s of next){
      const p=previous.find(x=>x.id===s.id);
      if(!p||p.url!==s.url||p.credentialRef!==s.credentialRef){
        if(s.enabled||s.tools.length)throw new DomainError('MCP_REGISTER_DISABLED','请先登记为停用，探测后再批准工具',409);
        continue;
      }
      const updated=s.tools.filter(t=>!p.tools.some(old=>isDeepStrictEqual(old,t)));
      if(!updated.length&&(!s.enabled||p.enabled||!s.tools.length))continue;
      const [rows]=await db.execute<RowDataPacket[]>(`SELECT tools_json FROM mcp_catalog_heads WHERE server_id=? AND settings_hash=?
        AND observed_at>UTC_TIMESTAMP(3)-INTERVAL 15 MINUTE FOR SHARE`,[s.id,capabilityFingerprint({server:p,releaseId})]);
      const available=json(rows[0]?.tools_json);
      const check=(!p.enabled&&s.enabled)?s.tools:updated;
      if(!Array.isArray(available)||check.some(t=>!available.some(x=>record(x)&&x.name===t.name&&x.fingerprint===t.fingerprint&&
        x.requiresTask===false&&x.schemaOmitted!==true)))
        throw new DomainError('MCP_CATALOG_REVIEW_REQUIRED','请先探测服务并核对工具清单摘要',409);
    }
  }
  private async transaction<T>(write:boolean,fn:(conn:PoolConnection)=>Promise<T>){
    const conn=await this.pool.getConnection();
    try{
      if(write)await conn.beginTransaction();
      else{
        await conn.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
        await conn.query('START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY');
      }
      const result=await fn(conn);
      await conn.commit();
      return result;
    }catch(error){try{await conn.rollback();}catch{/* preserve request error */}throw error;}
    finally{conn.release();}
  }
  private async snapshot(conn:PoolConnection,lock=false):Promise<Snapshot>{
    const [rows]=await conn.execute<RowDataPacket[]>(
      "SELECT release_id,values_json FROM system_config_snapshots WHERE scope_id='SYSTEM' AND active=1"+(lock?' FOR UPDATE':''));
    if(rows.length>1)throw new DomainError('CONFIG_NOT_READY','系统配置快照状态异常',503);
    const row=rows[0];
    return row?{releaseId:String(row.release_id),values:stored(row.values_json)}:{releaseId:null,values:{}};
  }
  private async definitions(conn:PoolConnection,lock=false){
    const [rows]=await conn.execute<Definition[]>(`SELECT config_key,value_type,is_secret,CAST(default_json AS CHAR) AS default_json,validation_json
      FROM config_definitions WHERE enabled=1 ORDER BY config_key`+(lock?' FOR UPDATE':''));
    if(!rows.length)throw new DomainError('CONFIG_DEFINITIONS_NOT_READY','配置定义尚未初始化',503);
    return rows;
  }
  private async resolve(conn:PoolConnection,defs:readonly Definition[],input:Values,base:Values,write:boolean,restore=false){
    const known=new Set(defs.map(d=>d.config_key));
    if(!restore&&Object.keys(input).some(key=>!known.has(key)))throw new DomainError('UNKNOWN_CONFIG_KEY','包含未登记的配置项');
    const entries:[string,unknown][]=[];
    for(const def of defs){
      const key=def.config_key;
      const rules=(json(def.validation_json)??{}) as Rules;
      const value=Object.hasOwn(input,key)?input[key]:Object.hasOwn(base,key)?base[key]:json(def.default_json??undefined);
      if(value===undefined){
        if(rules.required)invalid(key,'必填');
        continue;
      }
      if(!def.is_secret){
        validate(key,value,def.value_type,rules);
        if(key===trustedLoginProxySetting)trustedLoginProxyIps(value);
        assertScopedSystemValue(key,value);
        if(key===audioDiscoverySetting)audioDiscoveryRules(value);
        if(key===mcpServersSetting)mcpSettings(value);
        entries.push([key,value]);continue;
      }
      const ref=secretRef(value);
      const [rows]=await conn.execute<RowDataPacket[]>(`SELECT 1 AS present FROM encrypted_secrets
        WHERE secret_id=? AND secret_version=? AND database_scope=DATABASE() AND scope_type='SYSTEM'
          AND scope_id='SYSTEM' AND config_key=? AND revoked_at IS NULL`+(write?' FOR SHARE':''),[ref.secretId,ref.secretVersion,key]);
      if(rows.length!==1)throw new DomainError('CONFIG_SECRET_NOT_AVAILABLE','配置项 '+key+' 的加密凭据不可用');
      entries.push([key,ref]);
    }
    return Object.fromEntries(entries);
  }
  async previewSystem(input:Values,expectedReleaseId:string|null){
    if(!record(input))throw new DomainError('INVALID_CONFIG_DRAFT','配置草稿无效');
    return this.transaction(false,async conn=>{
      const defs=await this.definitions(conn);
      const current=await this.snapshot(conn);
      if(expectedReleaseId!==current.releaseId)
        throw new DomainError('CONFIG_RELEASE_CONFLICT','配置版本已更新，请重新读取后再提交',409);
      this.requirePublicDraft(input,defs);
      const merged=await this.resolve(conn,defs,input,current.values,false);
      const changedKeys=Array.from(new Set([...Object.keys(current.values),...Object.keys(merged)]))
        .filter(key=>!isDeepStrictEqual(current.values[key],merged[key])).sort();
      const changed=new Set(changedKeys);
      return {currentReleaseId:current.releaseId,changedKeys,unchangedKeys:Object.keys(merged).filter(key=>!changed.has(key)).sort(),
        secretKeys:defs.filter(d=>d.is_secret&&Object.hasOwn(merged,d.config_key)).map(d=>d.config_key)};
    });
  }
  async readView(){
    return this.transaction(false,async conn=>{
      const defs=await this.definitions(conn);
      const {releaseId,values}=await this.snapshot(conn);
      if(releaseId===null)throw new DomainError('CONFIG_NOT_READY','数据库系统配置未就绪',503);
      return {releaseId,values:Object.fromEntries(defs.filter(d=>!d.is_secret&&d.config_key!==encryptionProfileSetting&&Object.hasOwn(values,d.config_key))
        .map(d=>[d.config_key,values[d.config_key]]))};
    });
  }
  async releases():Promise<Array<{releaseId:string;createdBy:string;createdAt:string;publishedAt:string|null}>>{
    const [rows]=await this.pool.execute<RowDataPacket[]>(`SELECT release_id,created_by,created_at,published_at FROM config_releases
      WHERE scope_type='SYSTEM' AND scope_id='SYSTEM' AND status='PUBLISHED' ORDER BY created_at DESC LIMIT 100`);
    return rows.map(r=>({releaseId:String(r.release_id),createdBy:String(r.created_by),createdAt:String(r.created_at),publishedAt:r.published_at?String(r.published_at):null}));
  }
  async restoreSystem(sourceReleaseId:string,actorId:string,expectedReleaseId:string|null){
    if(!/^[0-9a-f-]{36}$/i.test(sourceReleaseId))throw new DomainError('INVALID_RELEASE','发布版本ID无效');
    return this.write({},actorId,expectedReleaseId,sourceReleaseId);
  }
  async publishSystem(input:Values,actorId:string,expectedReleaseId:string|null){
    if(!record(input))throw new DomainError('INVALID_CONFIG_DRAFT','配置草稿无效');
    return this.write(input,actorId,expectedReleaseId);
  }
  private requirePublicDraft(input:Values,defs:readonly Definition[]){
    if(Object.hasOwn(input,encryptionProfileSetting)||defs.some(d=>d.is_secret&&Object.hasOwn(input,d.config_key)))
      throw new DomainError('CONFIG_SECRET_UPDATE_DENIED','敏感配置必须通过凭据管理流程变更',403);
  }
  private async write(input:Values,actorId:string,expectedReleaseId:string|null,sourceReleaseId?:string){
    if(!/^[0-9a-f-]{36}$/i.test(actorId))throw new DomainError('INVALID_CONFIG_DRAFT','配置草稿无效');
    return this.transaction(true,async conn=>{
      await assertSystemAdminInTransaction(conn,actorId,'configWrite',this.timedGrants);
      const defs=await this.definitions(conn,true);
      const current=await this.snapshot(conn,true);
      if(expectedReleaseId!==current.releaseId)
        throw new DomainError('CONFIG_RELEASE_CONFLICT','配置版本已更新，请重新读取后再提交',409);
      if(!sourceReleaseId)this.requirePublicDraft(input,defs);
      let archivedBaseline=false;
      if(current.releaseId){
        const [history]=await conn.execute<RowDataPacket[]>('SELECT 1 FROM config_releases WHERE release_id=?',[current.releaseId]);
        if(!history.length){
          // The initial import predates the version ledger. Keep it available for rollback.
          await conn.execute(`INSERT INTO config_releases(release_id,scope_type,scope_id,status,config_json,created_by)
            VALUES(?,'SYSTEM','SYSTEM','PUBLISHED',?,?)`,[current.releaseId,JSON.stringify(current.values),actorId]);
          archivedBaseline=true;
        }
      }
      if(sourceReleaseId){
        const [rows]=await conn.execute<RowDataPacket[]>(`SELECT config_json FROM config_releases WHERE release_id=?
          AND scope_type='SYSTEM' AND scope_id='SYSTEM' AND status='PUBLISHED'`,[sourceReleaseId]);
        if(rows.length!==1)throw new DomainError('RELEASE_NOT_FOUND','发布版本不存在',404);
        const historical=stored(rows[0]!.config_json);
        input=Object.fromEntries(defs.flatMap(d=>{
          const source=d.is_secret||d.config_key===encryptionProfileSetting||d.config_key===mcpServersSetting?current.values:historical;
          return Object.hasOwn(source,d.config_key)?[[d.config_key,source[d.config_key]]]:[];
        }));
      }
      const values=await this.resolve(conn,defs,input,sourceReleaseId?{}:current.values,true,!!sourceReleaseId);
      if(!isDeepStrictEqual(values[mcpServersSetting],current.values[mcpServersSetting])){
        await assertSystemAdminInTransaction(conn,actorId,'mcpWrite',this.timedGrants);
        await this.verifyMcpChange(conn,current.values[mcpServersSetting],values[mcpServersSetting],current.releaseId);
      }
      const releaseId=randomUUID();
      const serialized=JSON.stringify(values);
      await conn.execute(`INSERT INTO config_releases(release_id,scope_type,scope_id,status,config_json,created_by,published_at)
        VALUES(?,'SYSTEM','SYSTEM','PUBLISHED',?,?,CURRENT_TIMESTAMP(3))`,[releaseId,serialized,actorId]);
      for(const def of defs){
        const key=def.config_key;
        if(!Object.hasOwn(values,key))continue;
        const value=values[key];
        const ref=def.is_secret?secretRef(value):undefined;
        const [versions]=await conn.execute<RowDataPacket[]>(`SELECT COALESCE(MAX(revision_no),0)+1 AS next_revision
          FROM config_revisions WHERE scope_type='SYSTEM' AND scope_id='SYSTEM' AND config_key=?`,[key]);
        await conn.execute(`INSERT INTO config_revisions(revision_id,scope_type,scope_id,config_key,value_json,secret_id,secret_version,
          revision_no,status,created_by) VALUES(?,'SYSTEM','SYSTEM',?,?,?,?,?,'PUBLISHED',?)`,
        [randomUUID(),key,ref?null:JSON.stringify(value)??'null',ref?.secretId??null,ref?.secretVersion??null,
          Number(versions[0]?.next_revision??1),actorId]);
      }
      await conn.execute(`INSERT INTO system_config_snapshots(scope_id,release_id,values_json,active)
        VALUES('SYSTEM',?,?,1) ON DUPLICATE KEY UPDATE release_id=?,values_json=?,active=1,updated_at=CURRENT_TIMESTAMP(3)`,
      [releaseId,serialized,releaseId,serialized]);
      const keys=Object.keys(values).sort();
      await conn.execute(`INSERT INTO audit_log(audit_id,actor_id,action_code,resource_type,resource_id,details_json)
        VALUES(?,?,?,'CONFIG_RELEASE',?,?)`,[randomUUID(),actorId,sourceReleaseId?'config.rollback':'config.publish',releaseId,
        JSON.stringify({scope:'SYSTEM',keys,...(sourceReleaseId?{sourceReleaseId}:{}),
          ...(archivedBaseline?{archivedBaseline:current.releaseId}:{})})]);
      await conn.execute(`INSERT INTO event_outbox(outbox_id,aggregate_type,aggregate_id,event_type,payload_json,status,available_at)
        VALUES(?,'CONFIG','SYSTEM','CONFIG_RELEASE_ACTIVATED',?,'PENDING',CURRENT_TIMESTAMP(3))`,[randomUUID(),JSON.stringify({releaseId})]);
      if(this.timedGrants)await assertSystemAdminInTransaction(conn,actorId,'configWrite',true);
      await bumpCredentialCacheEpoch(conn,this.notifyCredentialCache);
      return {releaseId,keys};
    });
  }
}
