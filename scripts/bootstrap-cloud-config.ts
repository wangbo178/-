import mysql, {type RowDataPacket} from 'mysql2/promise';
import {randomUUID,timingSafeEqual} from 'node:crypto';
import {databaseConnection,loadPrivateKeyRing} from '../server/config/bootstrap.js';
import {encryptSecret,decryptSecret,type SecretContext} from '../server/config/crypto.js';

// 一次性初始化入口：仅从stdin接收已核验配置，不从环境变量读取云服务密钥。
// 已存在SYSTEM快照时拒绝覆盖；不是管理端发布/修订流程的替代品。
let connection:mysql.Connection|undefined;
let locked=false;
const plaintexts:Buffer[]=[];
try {
  const chunks:Buffer[]=[];let size=0;
  for await(const chunk of process.stdin){const b=Buffer.from(chunk);size+=b.length;if(size>65536)throw new Error('INPUT_TOO_LARGE');chunks.push(b);}
  const input:unknown=JSON.parse(Buffer.concat(chunks).toString('utf8'));chunks.forEach(b=>b.fill(0));
  if(!input||typeof input!=='object')throw new Error('INVALID_INPUT');
  const {values,secrets,keyId}=input as {values:Record<string,unknown>;secrets:Record<string,string>;keyId:string};
  if(!values||Array.isArray(values)||typeof values!=='object'||!secrets||typeof keyId!=='string')throw new Error('INVALID_INPUT');
  const entries=Object.entries(secrets);
  if(entries.length!==2||!entries.every(([k,v])=>['bailian.apiKey','dashvector.apiKey'].includes(k)&&typeof v==='string'&&v.length>10))throw new Error('INVALID_SECRETS');
  const db=databaseConnection();const ring=loadPrivateKeyRing();const fingerprint=ring.fingerprint(keyId);
  const profileId='dev-bootstrap-v1';
  const prepared=entries.map(([configKey,value])=>{
    const context:SecretContext={databaseScope:db.database,scopeType:'SYSTEM',scopeId:'SYSTEM',configKey,secretId:randomUUID(),secretVersion:1};
    const plaintext=Buffer.from(value);plaintexts.push(plaintext);
    const encrypted=encryptSecret(plaintext,context,keyId,ring);
    const check=decryptSecret(encrypted,context,ring);
    try {if(!timingSafeEqual(plaintext,check))throw new Error('ENCRYPTION_CHECK_FAILED');}finally{check.fill(0);}
    if(Object.hasOwn(values,configKey))throw new Error('SECRET_CONFIG_COLLISION');
    values[configKey]={secretId:context.secretId,secretVersion:1};
    return {context,encrypted};
  });
  connection=await mysql.createConnection({...db,connectTimeout:15000});
  const [locks]=await connection.execute<RowDataPacket[]>("SELECT GET_LOCK('raccoon:bootstrap:cloud',10) AS acquired");
  if(locks[0]?.acquired!==1)throw new Error('BOOTSTRAP_BUSY');locked=true;
  await connection.beginTransaction();
  const [existing]=await connection.execute<RowDataPacket[]>("SELECT scope_id FROM system_config_snapshots WHERE scope_id='SYSTEM' FOR UPDATE");
  if(existing.length)throw new Error('CONFIG_ALREADY_INITIALIZED');
  await connection.execute(`INSERT INTO encryption_profiles(profile_id,active_key_id,public_key_fingerprint,wrap_algorithm,content_algorithm,crypto_version,state)
    VALUES(?,?,?,'RSA-OAEP-256','A256GCM',1,'ACTIVE')`,[profileId,keyId,fingerprint]);
  for(const {context:c,encrypted:e} of prepared){
    await connection.execute(`INSERT INTO encrypted_secrets(secret_id,secret_version,database_scope,scope_type,scope_id,config_key,
      ciphertext,nonce,auth_tag,encrypted_dek,key_id,encryption_profile_id,aad_version,crypto_version)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,1,1)`,[c.secretId,c.secretVersion,c.databaseScope,c.scopeType,c.scopeId,c.configKey,
      e.ciphertext,e.nonce,e.authTag,e.encryptedDek,e.keyId,profileId]);
    const [rows]=await connection.execute<RowDataPacket[]>('SELECT * FROM encrypted_secrets WHERE secret_id=? AND secret_version=?',[c.secretId,c.secretVersion]);
    const row=rows[0]!;
    const restored=decryptSecret({...e,ciphertext:row.ciphertext,nonce:row.nonce,authTag:row.auth_tag,encryptedDek:row.encrypted_dek},c,ring);
    try{if(!timingSafeEqual(restored,plaintexts[prepared.findIndex(p=>p.context.secretId===c.secretId)]!))throw new Error('DATABASE_SECRET_CHECK_FAILED');}finally{restored.fill(0);}
  }
  values['encryption.activeProfileId']=profileId;
  const releaseId=randomUUID();
  await connection.execute('INSERT INTO system_config_snapshots(scope_id,release_id,values_json,active) VALUES(\'SYSTEM\',?,?,1)',[releaseId,JSON.stringify(values)]);
  await connection.commit();
  console.log(JSON.stringify({status:'initialized',releaseId,encryptedSecrets:prepared.length,roundTripVerified:true}));
} catch(error){
  await connection?.rollback().catch(()=>{});
  const safeCodes=['CONFIG_ALREADY_INITIALIZED','BOOTSTRAP_BUSY','INVALID_INPUT','INVALID_SECRETS','SECRET_CONFIG_COLLISION'];
  const message=error instanceof Error?error.message:'';
  console.error(JSON.stringify({code:safeCodes.includes(message)?message:'CLOUD_CONFIG_BOOTSTRAP_FAILED'}));process.exitCode=1;
} finally {
  plaintexts.forEach(b=>b.fill(0));
  if(locked)await connection?.query("SELECT RELEASE_LOCK('raccoon:bootstrap:cloud')").catch(()=>{});
  await connection?.end();
}
