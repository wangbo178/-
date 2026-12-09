import {randomUUID} from 'node:crypto';
import type {Pool,PoolConnection,ResultSetHeader,RowDataPacket} from 'mysql2/promise';
import {DomainError} from '../../contracts/errors.js';
import {encryptionProfileSetting,type KeyStatus,type StartKeyRotation} from '../../contracts/encryption-profiles.js';
import {isUuid} from '../../contracts/meeting-events.js';
import {assertSystemAdminInTransaction} from '../authz/admin-guard.js';
import {rewrapDek,type PrivateKeyRing} from '../config/crypto.js';
import {bumpCredentialCacheEpoch} from './credential-cache-epoch.js';

type Profile=RowDataPacket&{profile_id:string;active_key_id:string;public_key_fingerprint:string;
  state:string;wrap_algorithm:string;content_algorithm:string;crypto_version:number};
type Job=RowDataPacket&{rotation_id:string;source_release_id:string;profile_id:string;to_profile_id:string;status:string;
  from_key_id:string;from_fingerprint:string;to_key_id:string;to_fingerprint:string;
  cursor_secret_id:string|null;cursor_secret_version:number|null;rewrapped_count:string;started_by:string};
type Secret=RowDataPacket&{secret_id:string;secret_version:number;in_database:number;key_id:string;
  aad_version:number;crypto_version:number;encrypted_dek:Buffer};
const keyPattern=/^[A-Za-z0-9_-]{1,64}$/;
const fingerprintPattern=/^[0-9a-f]{64}$/;
const setting=encryptionProfileSetting;
const batchSize=16;
const conflict=(message='配置已变更，请重新读取')=>new DomainError('KEY_ROTATION_CONFLICT',message,409);
const invalid=()=>new DomainError('KEY_ROTATION_INVALID','密钥轮换参数无效',400);
const unavailable=()=>new DomainError('KEY_ROTATION_NOT_READY','加密方案或私钥密钥环未就绪',503);
const profileOk=(p:Profile|undefined)=>!!p&&p.wrap_algorithm==='RSA-OAEP-256'&&p.content_algorithm==='A256GCM'&&p.crypto_version===1;
class BatchFailure extends DomainError{
  constructor(readonly rotationId:string,readonly rewrapped:string){super('SECRET_DECRYPT_FAILED','本批次无法重封，已保留断点',503);}
}
const toRecord=(v:unknown):Record<string,unknown>=>{
  if(typeof v==='string')v=JSON.parse(v);
  if(!v||Array.isArray(v)||typeof v!=='object')throw unavailable();
  return v as Record<string,unknown>;
};

export class KeyRotation{
  constructor(private readonly pool:Pool,private readonly ring:PrivateKeyRing,private readonly notifyCredentialCache=false){}
  private async transaction<T>(fn:(db:PoolConnection)=>Promise<T>){
    const db=await this.pool.getConnection();
    try{
      await db.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
      await db.beginTransaction();
      const result=await fn(db);await db.commit();return result;
    }catch(e){await db.rollback().catch(()=>{});throw e;}
    finally{db.release();}
  }
  status(){return this.readStatus(true);}
  private async readStatus(includeCandidates:boolean):Promise<KeyStatus>{
    const [rows]=await this.pool.execute<RowDataPacket[]>(`SELECT s.release_id,p.profile_id,p.active_key_id,p.public_key_fingerprint,p.state,
      p.wrap_algorithm,p.content_algorithm,p.crypto_version,r.rotation_id,r.from_key_id,r.from_fingerprint,r.status,
      CAST(r.rewrapped_count AS CHAR) AS rewrapped_count,r.started_at,r.completed_at,r.last_error_code
      FROM system_config_snapshots s
      LEFT JOIN encryption_profiles p ON BINARY p.profile_id=BINARY JSON_UNQUOTE(JSON_EXTRACT(s.values_json,'$."encryption.activeProfileId"'))
      LEFT JOIN encryption_key_rotations r ON r.to_profile_id=p.profile_id WHERE s.scope_id='SYSTEM' AND s.active=1`);
    const row=rows[0];if(!row)throw unavailable();
    const profile=row.state==='ACTIVE'&&profileOk(row as Profile)?{profileId:String(row.profile_id),keyId:String(row.active_key_id),
      fingerprint:String(row.public_key_fingerprint),available:this.ring.matchesFingerprint(row.active_key_id,row.public_key_fingerprint)}:null;
    const loadedKeys:KeyStatus['loadedKeys']=[];
    if(includeCandidates){
      const local=this.ring.publicMetadata(),slots=local.map(()=>'?').join(',');
      const [used]=await this.pool.execute<RowDataPacket[]>(`SELECT active_key_id,public_key_fingerprint FROM encryption_profiles
        WHERE active_key_id IN (${slots}) OR public_key_fingerprint IN (${slots})`,[...local.map(k=>k.keyId),...local.map(k=>k.fingerprint)]);
      loadedKeys.push(...local.map(key=>({...key,eligible:!used.some(p=>String(p.active_key_id).toLowerCase()===key.keyId.toLowerCase()||
        p.public_key_fingerprint===key.fingerprint)})));
    }
    return {releaseId:String(row.release_id),profile,loadedKeys,rotation:row.rotation_id?{rotationId:String(row.rotation_id),
      fromKeyId:String(row.from_key_id),status:String(row.status),rewrapped:String(row.rewrapped_count),
      sourceKeyAvailable:this.ring.matchesFingerprint(row.from_key_id,row.from_fingerprint),
      startedAt:String(row.started_at),completedAt:row.completed_at?String(row.completed_at):null,
      lastErrorCode:row.last_error_code==='SECRET_DECRYPT_FAILED'?'SECRET_DECRYPT_FAILED':null}:null};
  }
  async assertKeyringReady(){
    const {profile,rotation}=await this.readStatus(false);
    if(!profile?.available||rotation?.status==='RUNNING'&&!rotation.sourceKeyAvailable)throw unavailable();
  }
  async start(actorId:string,input:StartKeyRotation){
    if(!isUuid(actorId)||!isUuid(input.commandId)||!isUuid(input.expectedReleaseId)||typeof input.keyId!=='string'||
      !keyPattern.test(input.keyId)||typeof input.fingerprint!=='string'||!fingerprintPattern.test(input.fingerprint)||input.confirmedFleet!==true)throw invalid();
    if(!this.ring.matchesFingerprint(input.keyId,input.fingerprint))throw unavailable();
    return this.transaction(async db=>{
      const authorize=()=>assertSystemAdminInTransaction(db,actorId,'keyRotation',true);
      await authorize();
      const [snapshots]=await db.execute<RowDataPacket[]>(`SELECT release_id,values_json FROM system_config_snapshots
        WHERE scope_id='SYSTEM' AND active=1 FOR UPDATE`);
      const current=snapshots[0];if(!current)throw unavailable();
      const [existing]=await db.execute<Job[]>('SELECT * FROM encryption_key_rotations WHERE rotation_id=?',[input.commandId]);
      const previous=existing[0];
      if(previous){
        if(previous.started_by!==actorId||previous.source_release_id!==input.expectedReleaseId||
          previous.to_key_id!==input.keyId||previous.to_fingerprint!==input.fingerprint)
          throw conflict('该请求标识已用于其他轮换');
        return {rotationId:previous.rotation_id,status:previous.status};
      }
      if(current.release_id!==input.expectedReleaseId)throw conflict();
      const values=toRecord(current.values_json),oldProfile=values[setting];
      if(typeof oldProfile!=='string'||!keyPattern.test(oldProfile))throw unavailable();
      const [inProgress]=await db.execute<RowDataPacket[]>("SELECT 1 FROM encryption_key_rotations WHERE status='RUNNING' LIMIT 1");
      if(inProgress.length)throw conflict('已有密钥轮换正在进行');
      const [profiles]=await db.execute<Profile[]>('SELECT * FROM encryption_profiles WHERE BINARY profile_id=BINARY ? FOR UPDATE',[oldProfile]);
      const source=profiles[0];
      if(!source||!profileOk(source)||source.state!=='ACTIVE'||
        !this.ring.matchesFingerprint(source.active_key_id,source.public_key_fingerprint))throw unavailable();
      if(source.active_key_id===input.keyId||source.public_key_fingerprint===input.fingerprint)throw invalid();
      const [keyReuse]=await db.execute<RowDataPacket[]>(`SELECT 1 FROM encryption_profiles WHERE active_key_id=?
        OR public_key_fingerprint=? LIMIT 1`,[input.keyId,input.fingerprint]);
      if(keyReuse.length)throw conflict('请使用从未激活过的密钥标识和公钥');
      const nextProfile='rotation-'+input.commandId;
      await db.execute(`INSERT INTO encryption_profiles(profile_id,active_key_id,public_key_fingerprint,wrap_algorithm,content_algorithm,crypto_version,state)
        VALUES(?,?,?,'RSA-OAEP-256','A256GCM',1,'ACTIVE')`,[nextProfile,input.keyId,input.fingerprint]);
      await db.execute("UPDATE encryption_profiles SET state='DRAINING' WHERE profile_id=?",[oldProfile]);
      await db.execute(`INSERT INTO encryption_key_rotations(profile_id,rotation_id,source_release_id,from_key_id,from_fingerprint,to_profile_id,
        to_key_id,to_fingerprint,status,started_by) VALUES(?,?,?,?,?,?,?,?,'RUNNING',?)`,[oldProfile,input.commandId,input.expectedReleaseId,source.active_key_id,
        source.public_key_fingerprint,nextProfile,input.keyId,input.fingerprint,actorId]);
      // The old profile remains readable while its rows are drained. Only new writes use the selected profile.
      const newRelease=randomUUID(),selected=JSON.stringify({...values,[setting]:nextProfile});
      const [known]=await db.execute<RowDataPacket[]>('SELECT 1 FROM config_releases WHERE release_id=?',[current.release_id]);
      if(!known.length)await db.execute(`INSERT INTO config_releases(release_id,scope_type,scope_id,status,config_json,created_by)
        VALUES(?,'SYSTEM','SYSTEM','PUBLISHED',?,?)`,[current.release_id,JSON.stringify(values),actorId]);
      await db.execute(`INSERT INTO config_releases(release_id,scope_type,scope_id,status,config_json,created_by,published_at)
        VALUES(?,'SYSTEM','SYSTEM','PUBLISHED',?,?,UTC_TIMESTAMP(3))`,[newRelease,selected,actorId]);
      const [revision]=await db.execute<RowDataPacket[]>(`SELECT COALESCE(MAX(revision_no),0)+1 AS revision FROM config_revisions
        WHERE scope_type='SYSTEM' AND scope_id='SYSTEM' AND config_key=?`,[setting]);
      await db.execute(`INSERT INTO config_revisions(revision_id,scope_type,scope_id,config_key,value_json,revision_no,status,created_by)
        VALUES(?,'SYSTEM','SYSTEM',?,?,?,'PUBLISHED',?)`,[randomUUID(),setting,JSON.stringify(nextProfile),revision[0]!.revision,actorId]);
      await db.execute(`UPDATE system_config_snapshots SET release_id=?,values_json=?,updated_at=UTC_TIMESTAMP(3) WHERE scope_id='SYSTEM'`,
        [newRelease,selected]);
      await db.execute(`INSERT INTO event_outbox(outbox_id,aggregate_type,aggregate_id,event_type,payload_json,status,available_at)
        VALUES(?,'CONFIG','SYSTEM','CONFIG_RELEASE_ACTIVATED',?,'PENDING',UTC_TIMESTAMP(3))`,[randomUUID(),JSON.stringify({releaseId:newRelease})]);
      await this.audit(db,actorId,input.commandId,'credential.key.rotation.start',{fromKeyId:source.active_key_id,toKeyId:input.keyId});
      await authorize();
      await bumpCredentialCacheEpoch(db,this.notifyCredentialCache);
      return {rotationId:input.commandId,status:'RUNNING'};
    });
  }
  async runOne(){
    try{return await this.rewrapBatch();}
    catch(e){
      if(e instanceof BatchFailure)await this.pool.execute(`UPDATE encryption_key_rotations SET last_error_code=?
        WHERE rotation_id=? AND status='RUNNING' AND rewrapped_count=?`,[e.code,e.rotationId,e.rewrapped]).catch(()=>{});
      throw e;
    }
  }
  private async rewrapBatch(){
    return this.transaction(async db=>{
      const [jobs]=await db.execute<Job[]>(`SELECT *,CAST(rewrapped_count AS CHAR) AS rewrapped_count FROM encryption_key_rotations
        WHERE status='RUNNING' ORDER BY started_at,rotation_id LIMIT 1 FOR UPDATE SKIP LOCKED`);
      const job=jobs[0];if(!job)return false;
      const [profiles]=await db.execute<Profile[]>('SELECT * FROM encryption_profiles WHERE profile_id IN (?,?) FOR UPDATE',[job.profile_id,job.to_profile_id]);
      const from=profiles.find(p=>p.profile_id===job.profile_id),to=profiles.find(p=>p.profile_id===job.to_profile_id);
      if(!from||!to||!profileOk(from)||!profileOk(to)||from.state!=='DRAINING'||to.state!=='ACTIVE'||
        from.active_key_id!==job.from_key_id||to.active_key_id!==job.to_key_id||from.public_key_fingerprint!==job.from_fingerprint||
        to.public_key_fingerprint!==job.to_fingerprint||!this.ring.matchesFingerprint(job.from_key_id,job.from_fingerprint)||
        !this.ring.matchesFingerprint(job.to_key_id,job.to_fingerprint))throw unavailable();
      if((job.cursor_secret_id===null)!==(job.cursor_secret_version===null))throw unavailable();
      const [rows]=await db.execute<Secret[]>(`SELECT secret_id,secret_version,BINARY database_scope=BINARY DATABASE() AS in_database,
        key_id,aad_version,crypto_version,encrypted_dek FROM encrypted_secrets FORCE INDEX (ix_secrets_rewrap) WHERE encryption_profile_id=?
        ${job.cursor_secret_id===null?'':'AND (secret_id>? OR secret_id=? AND secret_version>?)'}
        ORDER BY secret_id,secret_version LIMIT ${batchSize} FOR UPDATE`,[job.profile_id,...(job.cursor_secret_id===null?[]:
          [job.cursor_secret_id,job.cursor_secret_id,job.cursor_secret_version])]);
      if(!rows.length){
        const [left]=await db.execute<RowDataPacket[]>('SELECT 1 FROM encrypted_secrets WHERE encryption_profile_id=? LIMIT 1 FOR UPDATE',[job.profile_id]);
        if(left.length){ // A late restore must not leave older rows unreadable after retirement.
          await db.execute('UPDATE encryption_key_rotations SET cursor_secret_id=NULL,cursor_secret_version=NULL WHERE rotation_id=?',[job.rotation_id]);
          return true;
        }
        await db.execute("UPDATE encryption_profiles SET state='RETIRED' WHERE profile_id=?",[job.profile_id]);
        await db.execute("UPDATE encryption_key_rotations SET status='COMPLETED',last_error_code=NULL,completed_at=UTC_TIMESTAMP(3) WHERE rotation_id=?",[job.rotation_id]);
        await this.audit(db,job.started_by,job.rotation_id,'credential.key.rotation.complete',{rewrapped:job.rewrapped_count});
        await bumpCredentialCacheEpoch(db,this.notifyCredentialCache);
        return true;
      }
      for(const row of rows){
        if(row.in_database!==1||row.key_id!==job.from_key_id||row.aad_version!==1||row.crypto_version!==1)
          throw new BatchFailure(job.rotation_id,job.rewrapped_count);
        let dek:Buffer;
        try{dek=rewrapDek(row.encrypted_dek,job.from_key_id,job.to_key_id,this.ring);}
        catch(e){if(e instanceof DomainError)throw new BatchFailure(job.rotation_id,job.rewrapped_count);throw e;}
        const [write]=await db.execute<ResultSetHeader>(`UPDATE encrypted_secrets SET key_id=?,encryption_profile_id=?,encrypted_dek=?
          WHERE secret_id=? AND secret_version=? AND encryption_profile_id=? AND key_id=? AND encrypted_dek=?`,[job.to_key_id,job.to_profile_id,dek,
          row.secret_id,row.secret_version,job.profile_id,job.from_key_id,row.encrypted_dek]);
        if(write.affectedRows!==1)throw conflict();
      }
      const last=rows.at(-1)!;
      await db.execute(`UPDATE encryption_key_rotations SET cursor_secret_id=?,cursor_secret_version=?,rewrapped_count=rewrapped_count+?,last_error_code=NULL
        WHERE rotation_id=?`,[last.secret_id,last.secret_version,rows.length,job.rotation_id]);
      await bumpCredentialCacheEpoch(db,this.notifyCredentialCache);
      return true;
    });
  }
  private async audit(db:PoolConnection,actor:string,id:string,action:string,details:object){
    await db.execute(`INSERT INTO audit_log(audit_id,actor_id,action_code,resource_type,resource_id,details_json)
      VALUES(?,?,?,'ENCRYPTION_ROTATION',?,?)`,[randomUUID(),actor,action,id,JSON.stringify(details)]);
  }
}
