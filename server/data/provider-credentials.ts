import {randomUUID,timingSafeEqual} from 'node:crypto';
import type {Pool,PoolConnection,RowDataPacket} from 'mysql2/promise';
import {credentialKeys,providerCredentialValue,type CredentialKey,type CredentialStatus} from '../../contracts/provider-credentials.js';
import {encryptionProfileSetting} from '../../contracts/encryption-profiles.js';
import {DomainError} from '../../contracts/errors.js';
import {isUuid} from '../../contracts/meeting-events.js';
import {assertSystemAdminInTransaction} from '../authz/admin-guard.js';
import {encryptSecret,type PrivateKeyRing} from '../config/crypto.js';
import {providerProbe,providerTarget} from '../config/provider-probe.js';
import type {ConfigRepository} from './config-repository.js';
import {bumpCredentialCacheEpoch} from './credential-cache-epoch.js';

type Values=Record<string,unknown>;
type SecretRef={secretId:string;secretVersion:number};
type Candidate=RowDataPacket&{candidate_id:string;created_by:string;config_key:CredentialKey;secret_id:string;secret_version:number;
  state:string;base_release_id:string;tested_release_id:string|null;available:number;recent:number;probe_id:string|null;target_origin:string};
const conflict=(message='配置或凭据状态已变更，请刷新后重试')=>new DomainError('CREDENTIAL_CONFLICT',message,409);
const invalid=()=>new DomainError('CREDENTIAL_INVALID','凭据操作参数无效',400);
const absent=()=>new DomainError('CREDENTIAL_NOT_FOUND','找不到该凭据版本',404);
const unavailable=()=>new DomainError('CREDENTIAL_NOT_READY','凭据管理所需的加密配置不可用',503);
const object=(v:unknown):Values|undefined=>v&&typeof v==='object'&&!Array.isArray(v)?v as Values:undefined;
const ref=(v:unknown):SecretRef|undefined=>{
  const o=object(v);return isUuid(o?.secretId)&&typeof o?.secretVersion==='number'&&Number.isInteger(o.secretVersion)&&o.secretVersion>0?
    {secretId:o.secretId,secretVersion:o.secretVersion}:undefined;
};
const id=(v:unknown):string=>{if(!isUuid(v))throw invalid();return v;};
const keyName=(key:CredentialKey)=>{if(!credentialKeys.includes(key))throw invalid();return key;};

export class ProviderCredentials{
  constructor(private readonly pool:Pool,private readonly repo:ConfigRepository,private readonly ring:PrivateKeyRing,
    private readonly probe=providerProbe(),private readonly notifyCredentialCache=false){}
  private async tx<T>(fn:(conn:PoolConnection)=>Promise<T>){
    const db=await this.pool.getConnection();
    try{
      await db.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');await db.beginTransaction();
      const result=await fn(db);await db.commit();return result;
    }catch(e){await db.rollback().catch(()=>{});throw e;}
    finally{db.release();}
  }
  private async snapshot(db:PoolConnection,expected:string){
    const [rows]=await db.execute<RowDataPacket[]>(`SELECT release_id,values_json FROM system_config_snapshots
      WHERE scope_id='SYSTEM' AND active=1 FOR UPDATE`);
    const row=rows[0];if(!row)throw unavailable();if(row.release_id!==expected)throw conflict();
    const values=object(typeof row.values_json==='string'?JSON.parse(row.values_json):row.values_json);
    if(!values)throw unavailable();return values;
  }
  private async candidate(db:PoolConnection,candidateId:string){
    const [rows]=await db.execute<Candidate[]>(`SELECT c.*,s.revoked_at IS NULL AS available,
      COALESCE(c.last_probe_at>UTC_TIMESTAMP(3)-INTERVAL 30 SECOND,0) AS recent
      FROM provider_credential_candidates c JOIN encrypted_secrets s ON s.secret_id=c.secret_id AND s.secret_version=c.secret_version
      AND BINARY s.database_scope=BINARY DATABASE() AND s.scope_type='SYSTEM' AND s.scope_id='SYSTEM' AND s.config_key=c.config_key
      WHERE c.candidate_id=? FOR UPDATE`,[candidateId]);
    return rows[0];
  }
  async status():Promise<CredentialStatus>{
    const current=await this.repo.systemSnapshot();
    const providers=await Promise.all(credentialKeys.map(async key=>{
      const active=ref(current.values[key]);
      let target:string|undefined;
      try{target=providerTarget(key,current.values).origin;}catch{/* still expose revocable metadata */}
      const [rows]=await this.pool.execute<RowDataPacket[]>(`SELECT s.secret_id,s.secret_version,s.created_at,s.revoked_at,c.candidate_id,
        c.state,c.base_release_id,c.target_origin,c.tested_release_id,c.last_probe_at>UTC_TIMESTAMP(3)-INTERVAL 10 MINUTE AS verified_recent
        FROM encrypted_secrets s LEFT JOIN provider_credential_candidates c ON c.secret_id=s.secret_id AND c.secret_version=s.secret_version
        WHERE BINARY s.database_scope=BINARY DATABASE() AND s.scope_type='SYSTEM' AND s.scope_id='SYSTEM' AND s.config_key=?
        ORDER BY (s.secret_id=? AND s.secret_version=?) DESC,s.created_at DESC,s.secret_id DESC,s.secret_version DESC LIMIT 50`,
      [key,active?.secretId??'',active?.secretVersion??0]);
      const versions:CredentialStatus['providers'][number]['versions']=rows.map(r=>{
        const selected=r.secret_id===active?.secretId&&r.secret_version===active?.secretVersion;
        const verified=r.state==='VERIFIED'&&r.verified_recent===1&&r.tested_release_id===current.releaseId;
        const pending=r.state==='DRAFT'||r.state==='VERIFIED';
        return {id:String(r.secret_id),version:Number(r.secret_version),active:selected,candidateId:r.candidate_id??null,
          state:r.revoked_at?'REVOKED':selected?(!target||r.target_origin&&r.target_origin!==target?'UNAVAILABLE':'ACTIVE'):
            pending&&r.base_release_id!==current.releaseId?'STALE':verified?'VERIFIED':pending?'DRAFT':'HISTORICAL',
          verifiedForRelease:verified?r.tested_release_id:null,createdAt:String(r.created_at)};
      });
      return {key,versions};
    }));
    return {releaseId:current.releaseId,providers};
  }
  async stage(actor:string,key:CredentialKey,candidateId:string,expected:string,secret:Buffer){
    keyName(key);id(actor);id(candidateId);id(expected);
    if(!Buffer.isBuffer(secret)||secret.length>512||!providerCredentialValue.test(secret.toString('latin1')))throw invalid();
    return this.tx(async db=>{
      const authorize=()=>assertSystemAdminInTransaction(db,actor,'credentialReplace',true);
      await authorize();
      const current=await this.snapshot(db,expected);
      const target=providerTarget(key,current);
      const prior=await this.candidate(db,candidateId);
      if(prior){
        if(prior.config_key!==key||prior.created_by!==actor||prior.base_release_id!==expected||!prior.available||prior.state==='ACTIVATED')throw conflict();
        const original=await this.repo.candidateSecret(key,prior.secret_id,prior.secret_version,this.ring,candidateId,db);
        try{if(original.length!==secret.length||!timingSafeEqual(original,secret))throw conflict('该请求标识已用于不同的候选内容');}
        finally{original.fill(0);}
        return {candidateId,version:prior.secret_version};
      }
      const profileId=current[encryptionProfileSetting],previous=ref(current[key]);
      const [profiles]=await db.execute<RowDataPacket[]>(`SELECT p.active_key_id,p.public_key_fingerprint,DATABASE() AS database_scope
        FROM encryption_profiles p WHERE profile_id=? AND state='ACTIVE' AND wrap_algorithm='RSA-OAEP-256'
        AND content_algorithm='A256GCM' AND crypto_version=1 FOR SHARE`,[typeof profileId==='string'?profileId:'']);
      const p=profiles[0];
      if(!p||!this.ring.matchesFingerprint(p.active_key_id,p.public_key_fingerprint))throw unavailable();
      const [pending]=await db.execute<RowDataPacket[]>(`SELECT COUNT(*) AS n FROM provider_credential_candidates c
        JOIN encrypted_secrets s ON s.secret_id=c.secret_id AND s.secret_version=c.secret_version
        WHERE c.config_key=? AND c.state IN ('DRAFT','VERIFIED') AND s.revoked_at IS NULL`,[key]);
      if(Number(pending[0]?.n)>=8)throw conflict('候选版本已达上限，请先撤销不再使用的候选');
      const secretId=previous?.secretId??randomUUID();
      const [latest]=await db.execute<RowDataPacket[]>(`SELECT COALESCE(MAX(secret_version),0)+1 AS version
        FROM encrypted_secrets WHERE secret_id=?`,[secretId]);
      const version=Number(latest[0]?.version);
      if(!Number.isInteger(version)||version<1||version>2147483647)throw unavailable();
      const cipher=encryptSecret(secret,{databaseScope:p.database_scope,scopeType:'SYSTEM',scopeId:'SYSTEM',configKey:key,
        secretId,secretVersion:version},p.active_key_id,this.ring);
      secret.fill(0);
      await db.execute(`INSERT INTO encrypted_secrets(secret_id,secret_version,database_scope,scope_type,scope_id,config_key,
        ciphertext,nonce,auth_tag,encrypted_dek,key_id,encryption_profile_id,aad_version,crypto_version)
        VALUES(?,?,?,'SYSTEM','SYSTEM',?,?,?,?,?,?,?,1,1)`,[secretId,version,p.database_scope,key,cipher.ciphertext,cipher.nonce,
        cipher.authTag,cipher.encryptedDek,cipher.keyId,profileId]);
      await db.execute(`INSERT INTO provider_credential_candidates(candidate_id,config_key,secret_id,secret_version,created_by,state,base_release_id,target_origin)
        VALUES(?,?,?,?,?,'DRAFT',?,?)`,[candidateId,key,secretId,version,actor,expected,target.origin]);
      await this.audit(db,actor,key,secretId,version,'stage');await authorize();
      return {candidateId,version};
    });
  }
  async test(actor:string,candidateId:string,expected:string){
    id(actor);id(candidateId);id(expected);
    const probeId=randomUUID();
    const {row,values,active}=await this.tx(async db=>{
      await assertSystemAdminInTransaction(db,actor,'credentialTest',true);
      const values=await this.snapshot(db,expected),row=await this.candidate(db,candidateId);
      if(!row||!row.available)throw absent();
      if(row.state==='ACTIVATED'||row.base_release_id!==expected)throw conflict('请在当前配置版本下重新录入候选');
      if(row.recent)throw new DomainError('CREDENTIAL_PROBE_WAIT','请等待 30 秒后重试此候选',429);
      if(providerTarget(row.config_key,values).origin!==row.target_origin)throw conflict();
      const active=ref(values[row.config_key]);
      await db.execute(`UPDATE provider_credential_candidates SET state='DRAFT',tested_release_id=NULL,probe_id=?,last_probe_at=UTC_TIMESTAMP(3)
        WHERE candidate_id=?`,[probeId,candidateId]);
      await this.audit(db,actor,row.config_key,row.secret_id,row.secret_version,'probe.start');
      return {row,values,active};
    });
    let plaintext:Buffer|undefined;
    try{
      plaintext=await this.repo.candidateSecret(row.config_key,row.secret_id,row.secret_version,this.ring,candidateId);
      if(active){
        // Reject an identical, still-live key before calling the supplier. A revoked current version cannot serve traffic.
        const [live]=await this.pool.execute<RowDataPacket[]>(`SELECT COALESCE(c.target_origin,?) AS target FROM encrypted_secrets s
          LEFT JOIN provider_credential_candidates c ON c.secret_id=s.secret_id AND c.secret_version=s.secret_version
          WHERE s.secret_id=? AND s.secret_version=? AND s.revoked_at IS NULL`,[row.target_origin,active.secretId,active.secretVersion]);
        if(live.length){
          const previous=await this.repo.systemSecret(row.config_key,active.secretId,active.secretVersion,this.ring,live[0]!.target);
          try{if(previous.length===plaintext.length&&timingSafeEqual(previous,plaintext))
            throw new DomainError('CREDENTIAL_UNCHANGED','候选凭据与当前凭据相同',422);}
          finally{previous.fill(0);}
        }
      }
      await this.probe(row.config_key,values,plaintext);
    }catch(e){
      await this.tx(async db=>{
        await this.audit(db,actor,row.config_key,row.secret_id,row.secret_version,'probe.fail',{
          reason:e instanceof DomainError&&e.code==='CREDENTIAL_UNCHANGED'?'UNCHANGED':'NOT_VERIFIED'});
      }).catch(()=>{});
      throw e;
    }finally{plaintext?.fill(0);}
    return this.tx(async db=>{
      await assertSystemAdminInTransaction(db,actor,'credentialTest',true);
      await this.snapshot(db,expected);
      const fresh=await this.candidate(db,candidateId);
      if(!fresh?.available||fresh.state!=='DRAFT'||fresh.probe_id!==probeId)throw conflict();
      await db.execute(`UPDATE provider_credential_candidates SET state='VERIFIED',tested_release_id=?,last_probe_at=UTC_TIMESTAMP(3)
        WHERE candidate_id=?`,[expected,candidateId]);
      await this.audit(db,actor,row.config_key,row.secret_id,row.secret_version,'probe.pass');
      return {verified:true};
    });
  }
  async activate(actor:string,candidateId:string,expected:string){
    id(actor);id(candidateId);id(expected);
    return this.tx(async db=>{
      const authorize=()=>assertSystemAdminInTransaction(db,actor,'credentialActivate',true);
      await authorize();
      const values=await this.snapshot(db,expected),row=await this.candidate(db,candidateId);
      if(!row||!row.available)throw absent();
      if(row.state!=='VERIFIED'||row.tested_release_id!==expected)throw conflict('请先在当前配置版本下验证该凭据');
      const [age]=await db.execute<RowDataPacket[]>(`SELECT 1 FROM provider_credential_candidates WHERE candidate_id=?
        AND last_probe_at>UTC_TIMESTAMP(3)-INTERVAL 10 MINUTE`,[candidateId]);
      if(!age.length)throw conflict('验证已过期，请重新测试');
      if(providerTarget(row.config_key,values).origin!==row.target_origin)throw conflict();
      const validated=await this.repo.candidateSecret(row.config_key,row.secret_id,row.secret_version,this.ring,candidateId,db);
      validated.fill(0);
      const previous=ref(values[row.config_key]),releaseId=randomUUID();
      const next=JSON.stringify({...values,[row.config_key]:{secretId:row.secret_id,secretVersion:row.secret_version}});
      const [known]=await db.execute<RowDataPacket[]>('SELECT 1 FROM config_releases WHERE release_id=?',[expected]);
      if(!known.length)await db.execute(`INSERT INTO config_releases(release_id,scope_type,scope_id,status,config_json,created_by)
        VALUES(?,'SYSTEM','SYSTEM','PUBLISHED',?,?)`,[expected,JSON.stringify(values),actor]);
      await db.execute(`INSERT INTO config_releases(release_id,scope_type,scope_id,status,config_json,created_by,published_at)
        VALUES(?,'SYSTEM','SYSTEM','PUBLISHED',?,?,UTC_TIMESTAMP(3))`,[releaseId,next,actor]);
      const [r]=await db.execute<RowDataPacket[]>(`SELECT COALESCE(MAX(revision_no),0)+1 AS n FROM config_revisions
        WHERE scope_type='SYSTEM' AND scope_id='SYSTEM' AND config_key=?`,[row.config_key]);
      await db.execute(`INSERT INTO config_revisions(revision_id,scope_type,scope_id,config_key,secret_id,secret_version,revision_no,status,created_by)
        VALUES(?,'SYSTEM','SYSTEM',?,?,?,?,'PUBLISHED',?)`,[randomUUID(),row.config_key,row.secret_id,row.secret_version,r[0]!.n,actor]);
      await db.execute(`UPDATE provider_credential_candidates SET state='ACTIVATED' WHERE candidate_id=?`,[candidateId]);
      await db.execute(`UPDATE system_config_snapshots SET release_id=?,values_json=?,updated_at=UTC_TIMESTAMP(3) WHERE scope_id='SYSTEM'`,[releaseId,next]);
      await this.outbox(db,'CONFIG','SYSTEM','CONFIG_RELEASE_ACTIVATED',{releaseId});
      await this.audit(db,actor,row.config_key,row.secret_id,row.secret_version,'activate',{previousVersion:previous?.secretVersion??null});
      await authorize();await bumpCredentialCacheEpoch(db,this.notifyCredentialCache);return {releaseId,version:row.secret_version};
    });
  }
  async revoke(actor:string,key:CredentialKey,secretId:string,version:number,expected:string,confirmActive:boolean){
    id(actor);id(secretId);id(expected);keyName(key);
    if(!Number.isInteger(version)||version<1||version>2147483647||typeof confirmActive!=='boolean')throw invalid();
    return this.tx(async db=>{
      const authorize=()=>assertSystemAdminInTransaction(db,actor,'credentialRevoke',true);
      await authorize();
      const values=await this.snapshot(db,expected),current=ref(values[key]);
      const active=current?.secretId===secretId&&current.secretVersion===version;
      const [row]=await db.execute<RowDataPacket[]>(`SELECT revoked_at FROM encrypted_secrets WHERE secret_id=? AND secret_version=?
        AND BINARY database_scope=BINARY DATABASE() AND scope_type='SYSTEM' AND scope_id='SYSTEM' AND config_key=? FOR UPDATE`,[secretId,version,key]);
      if(!row.length)throw absent();
      if(row[0]!.revoked_at)return {revoked:true};
      if(active&&!confirmActive)throw conflict('撤销当前凭据会中断该供应商，请确认');
      await db.execute('UPDATE encrypted_secrets SET revoked_at=UTC_TIMESTAMP(3) WHERE secret_id=? AND secret_version=?',[secretId,version]);
      await this.audit(db,actor,key,secretId,version,'revoke',{active});
      await this.outbox(db,'CREDENTIAL',secretId,'CREDENTIAL_REVOKED',{key,version,active});
      await authorize();await bumpCredentialCacheEpoch(db,this.notifyCredentialCache);return {revoked:true};
    });
  }
  private async audit(db:PoolConnection,actor:string,key:CredentialKey,resource:string,version:number,action:string,detail:object={}){
    await db.execute(`INSERT INTO audit_log(audit_id,actor_id,action_code,resource_type,resource_id,details_json)
      VALUES(?,?,?,'PROVIDER_CREDENTIAL',?,?)`,[randomUUID(),actor,'credential.secret.'+action,resource,JSON.stringify({key,version,...detail})]);
  }
  private async outbox(db:PoolConnection,kind:string,id:string,event:string,detail:object){
    await db.execute(`INSERT INTO event_outbox(outbox_id,aggregate_type,aggregate_id,event_type,payload_json,status,available_at)
      VALUES(?,?,?,?,?,'PENDING',UTC_TIMESTAMP(3))`,[randomUUID(),kind,id,event,JSON.stringify(detail)]);
  }
}
