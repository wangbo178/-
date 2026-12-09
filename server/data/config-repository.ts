import {createHash} from 'node:crypto';
import type {Pool,PoolConnection,RowDataPacket} from 'mysql2/promise';
import {DomainError} from '../../contracts/errors.js';
import {decryptSecret, type PrivateKeyRing} from '../config/crypto.js';
import {SecretReadCache} from '../config/secret-read-cache.js';
import {credentialCacheEpochSql} from './credential-cache-epoch.js';
export interface ConfigSnapshot {releaseId:string;values:Readonly<Record<string,unknown>>}
export class ConfigRepository {
  constructor(private readonly pool:Pool,private readonly rotationEnabled=false,private readonly candidatesEnabled=false,
    private readonly cache?:SecretReadCache){}
  private readonly rings=new WeakMap<PrivateKeyRing,number>();
  private ringId=0;
  private cacheKey(ring:PrivateKeyRing,configKey:string,secretId:string,version:number,origin:string){
    let id=this.rings.get(ring);
    if(id===undefined){id=++this.ringId;this.rings.set(ring,id);}
    return JSON.stringify([id,configKey,secretId,version,origin]);
  }
  async refreshCredentialCache(){
    if(!this.cache)return;
    try{
      const [rows]=await this.pool.execute<RowDataPacket[]>(`SELECT ${credentialCacheEpochSql} AS cache_epoch`);
      this.cache.observe(rows[0]?.cache_epoch);
    }catch(error){this.cache.clear();throw error;}
  }
  private allowPublished(){
    return this.candidatesEnabled?` AND NOT EXISTS(SELECT 1 FROM provider_credential_candidates c
      WHERE c.secret_id=s.secret_id AND c.secret_version=s.secret_version
        AND (c.state<>'ACTIVATED' OR BINARY c.target_origin<>BINARY ?))`:'';
  }
  private profileReadable(){
    return this.rotationEnabled?`(p.state='ACTIVE' OR p.state='DRAINING' AND EXISTS(
      SELECT 1 FROM encryption_key_rotations r JOIN encryption_profiles next_profile ON next_profile.profile_id=r.to_profile_id
      WHERE r.profile_id=p.profile_id AND r.status='RUNNING' AND r.from_key_id=p.active_key_id
        AND r.from_fingerprint=p.public_key_fingerprint AND next_profile.state='ACTIVE'
        AND next_profile.active_key_id=r.to_key_id AND next_profile.public_key_fingerprint=r.to_fingerprint))`:"p.state='ACTIVE'";
  }
  private snapshot(row:RowDataPacket):ConfigSnapshot{
    const values=typeof row.values_json==='string'?JSON.parse(row.values_json):row.values_json;
    if(!values||typeof values!=='object'||Array.isArray(values))throw new DomainError('INVALID_CONFIG','数据库配置格式无效',503);
    return {releaseId:String(row.release_id),values:Object.freeze(values)};
  }
  async systemSnapshot():Promise<ConfigSnapshot>{
    const [rows]=await this.pool.execute<RowDataPacket[]>(
      "SELECT release_id, values_json FROM system_config_snapshots WHERE scope_id='SYSTEM' AND active=1");
    if(rows.length!==1)throw new DomainError('CONFIG_NOT_READY','数据库系统配置未就绪',503);
    return this.snapshot(rows[0]!);
  }
  async systemRelease(id:string):Promise<ConfigSnapshot>{
    const current=await this.systemSnapshot();
    if(current.releaseId===id)return current;
    const [rows]=await this.pool.execute<RowDataPacket[]>(`SELECT release_id,config_json AS values_json FROM config_releases
      WHERE release_id=? AND scope_type='SYSTEM' AND scope_id='SYSTEM' AND status='PUBLISHED'`,[id]);
    if(rows.length!==1)throw new DomainError('RELEASE_NOT_FOUND','发布版本不存在',404);
    return this.snapshot(rows[0]!);
  }
  async *systemReleaseHistory():AsyncGenerator<ConfigSnapshot>{
    let offset=0;
    for(;;){
      const [rows]=await this.pool.execute<RowDataPacket[]>(`SELECT release_id,config_json AS values_json FROM config_releases
        WHERE scope_type='SYSTEM' AND scope_id='SYSTEM' AND status='PUBLISHED' ORDER BY created_at DESC,release_id DESC LIMIT 32 OFFSET ?`,[offset]);
      for(const row of rows)yield this.snapshot(row);
      if(rows.length<32)return;
      offset+=rows.length;
    }
  }
  async assertSystemSecretActive(configKey:string,secretId:string,secretVersion:number,ring:PrivateKeyRing,origin=''):Promise<void>{
    const [rows]=await this.pool.execute<RowDataPacket[]>(`SELECT s.key_id,p.public_key_fingerprint${this.cache?`,${credentialCacheEpochSql} AS cache_epoch`:''}
      FROM encrypted_secrets s
      JOIN encryption_profiles p ON p.profile_id=s.encryption_profile_id AND p.active_key_id=s.key_id
      WHERE s.secret_id=? AND s.secret_version=? AND BINARY s.database_scope=BINARY DATABASE()
        AND s.scope_type='SYSTEM' AND s.scope_id='SYSTEM' AND s.config_key=? AND s.revoked_at IS NULL
        AND s.aad_version=1 AND s.crypto_version=1 AND p.crypto_version=1 AND p.wrap_algorithm='RSA-OAEP-256'
        AND p.content_algorithm='A256GCM' AND ${this.profileReadable()}${this.allowPublished()}`,
    [secretId,secretVersion,configKey,...(this.candidatesEnabled?[origin]:[])]).catch(error=>{this.cache?.clear();throw error;});
    if(rows.length!==1||!ring.matchesFingerprint(rows[0]!.key_id,rows[0]!.public_key_fingerprint)){
      if(this.cache)this.cache.remove(this.cacheKey(ring,configKey,secretId,secretVersion,origin));
      throw new DomainError('SECRET_NOT_AVAILABLE','敏感配置不可用',503);
    }
    this.cache?.observe(rows[0]!.cache_epoch);
  }
  /** Resolve a SYSTEM secret reference only after checking its scope, active profile and key fingerprint. */
  async systemSecret(configKey:string,secretId:string,secretVersion:number,ring:PrivateKeyRing,origin=''):Promise<Buffer>{
    const cache=this.cache,key=cache?this.cacheKey(ring,configKey,secretId,secretVersion,origin):undefined;
    try{return await this.readSecret(configKey,secretId,secretVersion,ring,origin,this.pool,undefined,key);}
    catch(error){if(cache&&key)cache.remove(key);throw error;}
  }
  async candidateSecret(configKey:string,secretId:string,secretVersion:number,ring:PrivateKeyRing,candidateId:string,db:Pool|PoolConnection=this.pool):Promise<Buffer>{
    if(!this.candidatesEnabled)throw new DomainError('SECRET_NOT_AVAILABLE','敏感配置不可用',503);
    return this.readSecret(configKey,secretId,secretVersion,ring,'',db,candidateId);
  }
  private async readSecret(configKey:string,secretId:string,secretVersion:number,ring:PrivateKeyRing,origin:string,
    db:Pool|PoolConnection,candidateId?:string,cacheKey?:string,full=false):Promise<Buffer>{
    if(!/^[A-Za-z0-9._-]{1,128}$/.test(configKey)||!/^[A-Za-z0-9-]{1,64}$/.test(secretId)||
      !Number.isSafeInteger(secretVersion)||secretVersion<1)
      throw new DomainError('INVALID_SECRET_REFERENCE','敏感配置引用无效',503);
    const cache=cacheKey===undefined?undefined:this.cache;
    const hasEntry=!full&&cacheKey!==undefined&&cache?.has(cacheKey)===true;
    const blobColumns=['encrypted_dek','nonce','ciphertext','auth_tag'];
    const [rows]=await db.execute<RowDataPacket[]>(`
      SELECT s.database_scope,s.scope_type,s.scope_id,s.config_key,s.secret_id,s.secret_version,
        s.crypto_version,s.key_id,s.encryption_profile_id,s.aad_version,
        p.active_key_id,p.public_key_fingerprint,p.wrap_algorithm,p.content_algorithm,p.crypto_version AS profile_crypto_version,p.state,
        ${hasEntry?`SHA2(CONCAT(${blobColumns.map(x=>`CONCAT(UNHEX(LPAD(HEX(OCTET_LENGTH(s.${x})),8,'0')),s.${x})`).join(',')}),256) AS envelope_hash`:
          blobColumns.map(x=>'s.'+x).join(',')}
        ${cache?`,${credentialCacheEpochSql} AS cache_epoch`:''}
      FROM encrypted_secrets s JOIN encryption_profiles p ON p.profile_id=s.encryption_profile_id
      WHERE s.secret_id=? AND s.secret_version=? AND BINARY s.database_scope=BINARY DATABASE() AND s.revoked_at IS NULL
        AND ${this.profileReadable()}${candidateId===undefined?this.allowPublished():` AND EXISTS(SELECT 1 FROM provider_credential_candidates c
          WHERE c.candidate_id=? AND c.secret_id=s.secret_id AND c.secret_version=s.secret_version AND c.state IN ('DRAFT','VERIFIED'))`}`,
      [secretId,secretVersion,...(candidateId!==undefined?[candidateId]:this.candidatesEnabled?[origin]:[])]);
    const row=rows[0];
    if(rows.length!==1||!row||typeof row.database_scope!=='string'||row.scope_type!=='SYSTEM'||
      row.scope_id!=='SYSTEM'||row.config_key!==configKey||row.aad_version!==1||
      row.wrap_algorithm!=='RSA-OAEP-256'||row.content_algorithm!=='A256GCM'||
      row.crypto_version!==1||row.profile_crypto_version!==1||typeof row.key_id!=='string'||row.active_key_id!==row.key_id||
      !ring.matchesFingerprint(row.key_id,row.public_key_fingerprint))
      throw new DomainError('SECRET_NOT_AVAILABLE','敏感配置不可用',503);
    const meta=[row.cache_epoch,row.database_scope,row.encryption_profile_id,row.key_id,row.public_key_fingerprint,row.state];
    cache?.observe(row.cache_epoch);
    if(hasEntry&&cache&&cacheKey){
      const hit=cache.read(cacheKey,JSON.stringify([...meta,row.envelope_hash]));
      if(hit)return hit;
      // A changed epoch, envelope, or timed expiration needs a fresh, full row and another authorization check.
      return this.readSecret(configKey,secretId,secretVersion,ring,origin,db,candidateId,cacheKey,true);
    }
    try{
      const plain=decryptSecret({cryptoVersion:1,keyId:row.key_id,wrapAlg:'RSA-OAEP-256',contentAlg:'A256GCM',
        encryptedDek:Buffer.from(row.encrypted_dek),nonce:Buffer.from(row.nonce),ciphertext:Buffer.from(row.ciphertext),
        authTag:Buffer.from(row.auth_tag)},
        {databaseScope:String(row.database_scope),scopeType:'SYSTEM',scopeId:'SYSTEM',configKey,
          secretId,secretVersion},ring);
      if(cache&&cacheKey){
        const h=createHash('sha256');
        for(const name of blobColumns){const bytes=Buffer.from(row[name]);const length=Buffer.alloc(4);length.writeUInt32BE(bytes.length);h.update(length).update(bytes);}
        cache.save(cacheKey,JSON.stringify([...meta,h.digest('hex')]),plain);
      }
      return plain;
    }catch{throw new DomainError('SECRET_NOT_AVAILABLE','敏感配置不可用',503);}
  }
}
