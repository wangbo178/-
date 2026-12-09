import mysql from 'mysql2/promise';
import {databaseConnection,loadPrivateKeyRing} from '../server/config/bootstrap.js';
import {ConfigRepository} from '../server/data/config-repository.js';
import {assertSchemaCompatible} from '../server/data/schema-compatibility.js';
import {createApp} from '../server/api/app.js';
import {providerTarget} from '../server/config/provider-probe.js';
import {credentialKeys} from '../contracts/provider-credentials.js';

const db=databaseConnection();const pool=mysql.createPool({...db,connectionLimit:2});
const app=createApp(async()=>{await new ConfigRepository(pool).systemSnapshot();return true;});
try {
  const ring=loadPrivateKeyRing(),schema=await assertSchemaCompatible(pool);const repository=new ConfigRepository(pool,schema>=16,schema>=17);
  const snapshot=await repository.systemSnapshot();
  let verified=0;
  for(const configKey of credentialKeys){
    const ref=snapshot.values[configKey] as {secretId?:unknown;secretVersion?:unknown}|undefined;
    if(typeof ref?.secretId!=='string'||typeof ref.secretVersion!=='number')throw new Error();
    const plaintext=await repository.systemSecret(configKey,ref.secretId,ref.secretVersion,ring,
      schema>=17?providerTarget(configKey,snapshot.values).origin:'');
    try {if(plaintext.length<10)throw new Error();verified++;}finally{plaintext.fill(0);}
  }
  const address=await app.listen({host:'127.0.0.1',port:0});
  const response=await fetch(address+'/health/ready');
  if(!response.ok)throw new Error();
  console.log(JSON.stringify({status:'verified',releaseId:snapshot.releaseId,encryptedSecrets:verified,
    databaseBackedHealth:response.status,chatModel:snapshot.values['models.chat'],collection:snapshot.values['dashvector.collection'],bucket:snapshot.values['oss.bucket']}));
}catch{
  console.error(JSON.stringify({code:'CLOUD_CONFIG_VERIFICATION_FAILED'}));process.exitCode=1;
}finally{await app.close();await pool.end();}
