import assert from 'node:assert/strict';
import {generateKeyPairSync,randomBytes,randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {setTimeout as sleep} from 'node:timers/promises';
import mysql from 'mysql2/promise';
import {createApp} from '../../server/api/app.ts';
import {AuthService} from '../../server/authz/auth-service.ts';
import {registerProviderCredentials} from '../../server/authz/provider-credential-routes.ts';
import {encryptSecret,PrivateKeyRing} from '../../server/config/crypto.ts';
import {providerProbe} from '../../server/config/provider-probe.ts';
import {SecretReadCache} from '../../server/config/secret-read-cache.ts';
import {credentialCacheEpochSql} from '../../server/data/credential-cache-epoch.ts';
import {ConfigPublisher} from '../../server/data/config-publisher.ts';
import {ConfigRepository} from '../../server/data/config-repository.ts';
import {ProviderCredentials} from '../../server/data/provider-credentials.ts';
import {cloudIndexProvider} from '../../server/knowledge/index-provider.ts';
import {MigrationRunner} from '../../server/data/migration-runner.ts';
import {MysqlMigrationConnection} from '../../server/data/mysql-migration-connection.ts';
import {migrations} from '../../server/data/migrations.ts';
import {assertSchemaCompatible} from '../../server/data/schema-compatibility.ts';
import {seedPermissionCatalog} from '../../server/data/permission-seed.ts';

const port=Number(process.argv[2]),browser=process.argv[3]==='--browser',browserPort=Number(process.argv[4]);
const v26=process.argv.includes('--v26');
const allowed=v=>Number.isInteger(v)&&v>=1024&&v<=65535;
if(!allowed(port)||browser&&!allowed(browserPort))throw new Error('Specify disposable loopback ports.');
const database='raccoon_provider_'+randomBytes(6).toString('hex'),connection={host:'127.0.0.1',port,user:'root'};
const root=await mysql.createConnection(connection);
let created=false,pool,otherPool,app,ui,cache,otherCache;
try{
  await root.query('CREATE DATABASE ??',[database]);created=true;
  pool=mysql.createPool({...connection,database,connectionLimit:6});
  const lock=await pool.getConnection();
  try{
    const runner=new MigrationRunner(new MysqlMigrationConnection(lock),database);
    await runner.apply(migrations.filter(m=>m.version<=16),true);
    assert.equal(await assertSchemaCompatible(pool),16);
    await runner.apply(migrations.filter(m=>m.version<=17));
    assert.equal(await assertSchemaCompatible(pool),17);
    await runner.verify(migrations.filter(m=>m.version<=17));
    if(v26){
      await runner.apply(migrations.filter(m=>m.version<=25));
      assert.equal(await assertSchemaCompatible(pool),25);
      await runner.apply(migrations.filter(m=>m.version<=26));
      assert.equal(await assertSchemaCompatible(pool),26);
      await runner.verify(migrations.filter(m=>m.version<=26));
    }
  }finally{lock.release();}
  await seedPermissionCatalog(pool);
  const privateKey=()=>generateKeyPairSync('rsa',{modulusLength:2048}).privateKey.export({format:'pem',type:'pkcs8'});
  const fixture=privateKey(),ring=new PrivateKeyRing({fixture});
  if(v26){cache=new SecretReadCache();otherCache=new SecretReadCache();otherPool=mysql.createPool({...connection,database});}
  const auth=new AuthService(pool,true),repo=new ConfigRepository(pool,true,true,cache),publisher=new ConfigPublisher(pool,true,v26);
  const observer=v26?new ConfigRepository(otherPool,true,true,otherCache):undefined;
  const epoch=async()=>BigInt((await pool.query(`SELECT ${credentialCacheEpochSql} AS value`))[0][0].value);
  const countedRing=new PrivateKeyRing({fixture}),privateFor=countedRing.privateKey.bind(countedRing);
  let decryptions=0;
  countedRing.privateKey=id=>{decryptions++;return privateFor(id);};
  const key='bailian.apiKey',vectorKey='dashvector.apiKey',origin='https://ws-rotation.cn-beijing.maas.aliyuncs.com',
    vectorOrigin='https://vrs-rotation.dashvector.cn-shanghai.aliyuncs.com';
  const initial=randomUUID(),oldId=randomUUID(),oldVectorId=randomUUID(),oldValue='synthetic-old-bailian',newValue='synthetic-new-bailian';
  const initialConfig={'encryption.activeProfileId':'fixture',label:'first',
    'bailian.region':'cn-beijing','bailian.workspaceId':'ws-rotation','bailian.baseUrl':origin,'models.chat':'qwen-test',
    [key]:{secretId:oldId,secretVersion:1},[vectorKey]:{secretId:oldVectorId,secretVersion:1},
    'knowledge.index.enabled':true,'knowledge.embeddingMicrosPerMillion':12,'models.embedding':'text-embedding-v4',
    'models.embeddingDimensions':64,'dashvector.region':'cn-shanghai','dashvector.endpoint':vectorOrigin,
    'dashvector.collection':'kb_test','dashvector.dimensions':64,'dashvector.metric':'cosine'};
  await pool.execute(`INSERT INTO encryption_profiles(profile_id,active_key_id,public_key_fingerprint,wrap_algorithm,content_algorithm,crypto_version,state)
    VALUES('fixture','fixture',?,'RSA-OAEP-256','A256GCM',1,'ACTIVE')`,[ring.fingerprint('fixture')]);
  await pool.execute("INSERT INTO system_config_snapshots(scope_id,release_id,values_json,active) VALUES('SYSTEM',?,?,1)",
    [initial,JSON.stringify(initialConfig)]);
  for(const configKey of Object.keys(initialConfig)){
    const value=initialConfig[configKey],secret=[key,vectorKey].includes(configKey);
    await pool.execute(`INSERT INTO config_definitions(config_key,value_type,is_secret,apply_mode,validation_json)
      VALUES(?,?,?,'HOT','{}')`,[configKey,secret?'string':typeof value,secret]);
  }
  async function insertLegacy(configKey,secretId,value){
    const cipher=encryptSecret(Buffer.from(value),{databaseScope:database,scopeType:'SYSTEM',scopeId:'SYSTEM',configKey,secretId,secretVersion:1},
      'fixture',ring);
    await pool.execute(`INSERT INTO encrypted_secrets(secret_id,secret_version,database_scope,scope_type,scope_id,config_key,
      ciphertext,nonce,auth_tag,encrypted_dek,key_id,encryption_profile_id,aad_version,crypto_version)
      VALUES(?,1,?,'SYSTEM','SYSTEM',?,?,?,?,?,'fixture','fixture',1,1)`,[secretId,database,configKey,cipher.ciphertext,cipher.nonce,cipher.authTag,cipher.encryptedDek]);
  }
  await insertLegacy(key,oldId,oldValue);await insertLegacy(vectorKey,oldVectorId,'synthetic-old-vector');
  const password=browser?'Only-Loopback-Credentials-User-2026!':randomBytes(24).toString('hex');
  async function user(name,codes){
    const email=name+'@raccoon.test',id=await auth.createUser(email,password,'credentials-test',randomUUID());
    for(const code of ['admin.console.enter',...codes])await pool.execute(`INSERT INTO role_grants
      (grant_id,user_id,permission_code,scope_type,scope_id,granted_by) VALUES(?,?,?,'SYSTEM','SYSTEM',?)`,[randomUUID(),id,code,id]);
    return {id,token:(await auth.login(email,password)).accessToken};
  }
  const publisherCodes=['config.read','config.publish'],metadata=['credential.metadata.read'];
  const reader=await user('viewer',metadata),config=await user('config',publisherCodes),rotator=await user('rotator',[...metadata,'credential.secret.rotate']);
  const admin=await user('credentials',[...metadata,...publisherCodes,'credential.secret.replace','credential.secret.test',
    'credential.secret.rotate','credential.secret.revoke']);
  const probes=[];
  let onProbe;
  const probe=providerProbe(async(url,init)=>{
    const u=new URL(url),headers=new Headers(init.headers);
    assert.equal(init.redirect,'error');assert.equal(init.method,'GET');assert.equal(init.body,undefined);
    probes.push(u.origin+u.pathname);
    await onProbe?.();
    if(u.origin===origin){
      assert.equal(u.pathname,'/api/v1/models');assert.equal(u.searchParams.get('model'),'qwen-test');
      assert.equal(headers.get('x-dashscope-workspace'),'ws-rotation');
      assert.match(headers.get('authorization'),/^Bearer synthetic-/);
      if(headers.get('authorization')==='Bearer synthetic-rejected')return Response.json({message:'synthetic-rejected'}, {status:403});
      return Response.json({success:true,output:{models:[{model:'qwen-test'}]}});
    }
    assert.equal(u.href,vectorOrigin+'/v1/collections/kb_test');
    assert.match(headers.get('dashvector-auth-token'),/^synthetic-/);
    assert.equal(headers.get('authorization'),null);
    return Response.json({code:0,output:{name:'kb_test'}});
  });
  const service=new ProviderCredentials(pool,repo,ring,probe,v26),base='/v1/admin/credentials';
  app=createApp(async()=>true,auth,undefined,publisher);registerProviderCredentials(app,service);
  const req=(method,path,actor,payload)=>app.inject({method,url:base+path,headers:actor?{authorization:'Bearer '+actor.token}:{},...(payload?{payload}:{})});
  const stage=(candidateId,expectedReleaseId,value=newValue,provider=key)=>({candidateId,expectedReleaseId,value,key:provider});
  const candidateId=randomUUID(),payload=stage(candidateId,initial),cmd={candidateId,expectedReleaseId:initial};
  assert.equal((await req('GET','',undefined)).statusCode,401);
  assert.equal((await req('GET','',config)).statusCode,403);
  assert.equal((await req('GET','',reader)).statusCode,200);
  assert.equal((await req('POST','/candidates',config,payload)).statusCode,403);
  assert.equal((await req('POST','/candidates',admin,{...payload,value:oldValue+'\n'})).statusCode,400);
  const staged=await req('POST','/candidates',admin,payload);
  assert.equal(staged.statusCode,201,staged.body);
  assert.deepEqual((await req('POST','/candidates',admin,payload)).json(),staged.json());
  assert.equal((await req('POST','/candidates',admin,{...payload,value:'synthetic-different'})).statusCode,409);
  const version=staged.json().version;assert.equal(version,2);
  if(v26){
    assert.equal(await epoch(),0n);
    const readOld=()=>observer.systemSecret(key,oldId,1,countedRing,origin);
    const first=await readOld();assert.equal(first.toString(),oldValue);first.fill(0);
    assert.equal((await readOld()).toString(),oldValue);
    assert.equal(decryptions,1,'matching MySQL and Node envelope hashes allow a real hit');
    await assert.rejects(observer.systemSecret(key,oldId,1,new PrivateKeyRing({fixture:privateKey()}),origin),{code:'SECRET_NOT_AVAILABLE'});
    for(let i=0;i<2;i++)assert.equal((await observer.candidateSecret(key,oldId,version,countedRing,candidateId)).toString(),newValue);
    assert.equal(decryptions,3,'candidate reads decrypt on every use');
    await assert.rejects(observer.systemSecret(key,oldId,version,countedRing,origin),{code:'SECRET_NOT_AVAILABLE'});
  }
  await assert.rejects(repo.systemSecret(key,oldId,version,ring,origin),{code:'SECRET_NOT_AVAILABLE'});
  await assert.rejects(repo.assertSystemSecretActive(key,oldId,version,ring,origin),{code:'SECRET_NOT_AVAILABLE'});
  assert.equal((await repo.systemSecret(key,oldId,1,ring,origin)).toString(),oldValue);
  assert.equal((await req('POST','/activate',admin,cmd)).statusCode,409);
  assert.equal((await req('POST','/activate',rotator,cmd)).statusCode,403);
  assert.equal((await req('POST','/test',reader,cmd)).statusCode,403);
  assert.equal((await req('POST','/test',admin,cmd)).statusCode,200);
  assert.equal((await req('POST','/test',admin,cmd)).statusCode,429);
  if(v26)assert.equal(await epoch(),0n);
  const activated=await req('POST','/activate',admin,cmd);assert.equal(activated.statusCode,200,activated.body);
  let release=activated.json().releaseId;
  assert.equal((await repo.systemSecret(key,oldId,version,ring,origin)).toString(),newValue);
  await assert.rejects(repo.systemSecret(key,oldId,version,ring,'https://ws-other.cn-beijing.maas.aliyuncs.com'),{code:'SECRET_NOT_AVAILABLE'});
  await assert.rejects(repo.systemSecret(key,oldId,version,ring),{code:'SECRET_NOT_AVAILABLE'});
  if(v26){
    assert.equal(await epoch(),1n);
    await observer.refreshCredentialCache();
    const readNext=()=>observer.systemSecret(key,oldId,version,countedRing,origin);
    const readOld=()=>observer.systemSecret(key,oldId,1,countedRing,origin);
    assert.equal((await readOld()).toString(),oldValue);
    assert.equal(decryptions,4,'the observer reloads its previously cached read after activation');
    assert.equal((await readNext()).toString(),newValue);
    await assert.rejects(observer.systemSecret(key,oldId,version,countedRing,'https://ws-other.cn-beijing.maas.aliyuncs.com'),{code:'SECRET_NOT_AVAILABLE'});
    assert.equal((await readNext()).toString(),newValue);assert.equal(decryptions,5);
    const [[{auth_tag:tag}]]=await pool.query('SELECT auth_tag FROM encrypted_secrets WHERE secret_id=? AND secret_version=?',[oldId,version]);
    const corrupt=Buffer.from(tag);corrupt[0]^=1;
    const setTag=value=>pool.execute('UPDATE encrypted_secrets SET auth_tag=? WHERE secret_id=? AND secret_version=?',[value,oldId,version]);
    await setTag(corrupt);
    await assert.rejects(readNext(),{code:'SECRET_NOT_AVAILABLE'});
    await setTag(tag);
    assert.equal((await readNext()).toString(),newValue);
  }
  const revoke=(id,version,provider=key,confirmActive=false)=>req('POST','/revoke',admin,{key:provider,id,version,expectedReleaseId:release,confirmActive});
  assert.equal((await revoke(oldId,1)).statusCode,200);
  assert.equal((await revoke(oldId,1)).statusCode,200);
  await assert.rejects(repo.systemSecret(key,oldId,1,ring,origin),{code:'SECRET_NOT_AVAILABLE'});
  assert.equal((await revoke(oldId,version)).statusCode,409);
  assert.equal((await revoke(oldId,version,vectorKey,true)).statusCode,404);
  if(v26){
    await assert.rejects(observer.systemSecret(key,oldId,1,countedRing,origin),{code:'SECRET_NOT_AVAILABLE'});
    assert.equal(await epoch(),2n,'rejected and repeated revocations do not notify');
  }
  let beforeEmbeddingReply,embeddings=0;
  const adapter=cloudIndexProvider(repo,ring,async(url,init)=>{
    embeddings++;
    assert.equal(new URL(url).origin,origin);assert.equal(new Headers(init.headers).get('authorization'),'Bearer '+newValue);
    await beforeEmbeddingReply?.();
    return Response.json({model:'text-embedding-v4',usage:{total_tokens:1},data:[{index:0,embedding:Array(64).fill(0.5)}]});
  });
  const historical=await adapter.releaseProfile(initial);
  assert.equal(historical.embeddingKey.version,version);
  await adapter.embed(historical,['合成资料'],new AbortController().signal);
  const rolled=await publisher.restoreSystem(initial,admin.id,release);
  release=rolled.releaseId;assert.equal((await repo.systemSnapshot()).values[key].secretVersion,version);
  if(v26)assert.equal(await epoch(),3n);

  const duplicate=randomUUID();
  assert.equal((await req('POST','/candidates',admin,stage(duplicate,release,newValue))).statusCode,201);
  assert.equal((await req('POST','/test',admin,{candidateId:duplicate,expectedReleaseId:release})).json().code,'CREDENTIAL_UNCHANGED');
  assert.equal(probes.length,1);
  const bad=randomUUID();
  await req('POST','/candidates',admin,stage(bad,release,'synthetic-rejected'));
  const badResponse=await req('POST','/test',admin,{candidateId:bad,expectedReleaseId:release});
  assert.equal(badResponse.json().code,'CREDENTIAL_PROBE_FAILED');
  assert.doesNotMatch(badResponse.body,/synthetic-rejected/);
  assert.equal((await req('POST','/activate',admin,{candidateId:bad,expectedReleaseId:release})).statusCode,409);
  const vector=randomUUID();
  await req('POST','/candidates',admin,stage(vector,release,'synthetic-vector-next',vectorKey));
  const vectorCommand={candidateId:vector,expectedReleaseId:release};
  onProbe=async()=>{release=(await publisher.publishSystem({label:'race'},admin.id,release)).releaseId;};
  assert.equal((await req('POST','/test',admin,vectorCommand)).statusCode,409);
  onProbe=undefined;
  assert.equal((await req('POST','/activate',admin,{candidateId:vector,expectedReleaseId:release})).statusCode,409);
  if(v26)assert.equal(await epoch(),4n,'only the concurrent SYSTEM publish advances the epoch');
  const nextVector=randomUUID();
  await req('POST','/candidates',admin,stage(nextVector,release,'synthetic-vector-new',vectorKey));
  assert.equal((await req('POST','/test',admin,{candidateId:nextVector,expectedReleaseId:release})).statusCode,200);
  release=(await req('POST','/activate',admin,{candidateId:nextVector,expectedReleaseId:release})).json().releaseId;
  assert.equal((await revoke(oldVectorId,1,vectorKey)).statusCode,200);
  assert.equal((await adapter.releaseProfile(initial)).vectorKey.version,3);
  const readResult=await req('GET','',reader);
  assert.doesNotMatch(readResult.body,/synthetic-|ciphertext|encrypted_dek/);
  assert.equal(readResult.json().providers[0].versions[0].state,'ACTIVE');
  const [audit]=await pool.query('SELECT action_code,details_json FROM audit_log');
  assert.doesNotMatch(JSON.stringify(audit),/synthetic-/);
  assert.equal(audit.filter(a=>a.action_code==='credential.secret.revoke').length,2);
  const [outbox]=await pool.query("SELECT COUNT(*) n FROM event_outbox WHERE event_type='CREDENTIAL_REVOKED'");
  assert.equal(outbox[0].n,2);

  if(browser){
    ui=createApp(async()=>true,auth,undefined,publisher);registerProviderCredentials(ui,service);
    const dir=new URL('../../admin-web/dist/',import.meta.url),done=new AbortController();
    ui.get('/',async(_,reply)=>reply.type('text/html').send(await readFile(new URL('index.html',dir))));
    ui.get('/assets/:file',async(r,reply)=>{
      if(!/^[a-z0-9_-]+\.(js|css|svg)$/i.test(r.params.file))return reply.code(404).send();
      return reply.type(r.params.file.endsWith('.js')?'application/javascript':r.params.file.endsWith('.css')?'text/css':'image/svg+xml')
        .send(await readFile(new URL('assets/'+r.params.file,dir)));
    });
    ui.post('/smoke-finished',async(_,reply)=>{setTimeout(()=>done.abort(),100);return reply.code(204).send();});
    console.log('Local provider credentials fixture: '+await ui.listen({host:'127.0.0.1',port:browserPort}));
    await sleep(180000,undefined,{signal:done.signal}).catch(()=>{});
  }else{
    beforeEmbeddingReply=async()=>{assert.equal((await revoke(oldId,version,key,true)).statusCode,200);};
    await assert.rejects(adapter.embed(await adapter.releaseProfile(initial),['合成资料'],new AbortController().signal),{code:'SECRET_NOT_AVAILABLE'});
    assert.equal(embeddings,2);
    await assert.rejects(repo.systemSecret(key,oldId,version,ring,origin),{code:'SECRET_NOT_AVAILABLE'});
    await assert.rejects(adapter.embed(await adapter.releaseProfile(initial),['合成资料'],new AbortController().signal),{code:'SECRET_NOT_AVAILABLE'});
    assert.equal(embeddings,2,'a second call may not dispatch with the revoked version');
    const recovery=randomUUID();
    const replacement=await req('POST','/candidates',admin,stage(recovery,release,'synthetic-recovered-key'));
    assert.equal(replacement.statusCode,201,replacement.body);
    const change={candidateId:recovery,expectedReleaseId:release};
    assert.equal((await req('POST','/test',admin,change)).statusCode,200);
    await pool.execute('UPDATE provider_credential_candidates SET last_probe_at=UTC_TIMESTAMP(3)-INTERVAL 11 MINUTE WHERE candidate_id=?',[recovery]);
    assert.equal((await req('POST','/activate',admin,change)).statusCode,409);
    assert.equal((await req('POST','/test',admin,change)).statusCode,200);
    assert.equal((await req('POST','/activate',admin,change)).statusCode,200);
    assert.equal((await repo.systemSecret(key,oldId,replacement.json().version,ring,origin)).toString(),'synthetic-recovered-key');
  }
  console.log('MySQL credentials: v16→v17, staging secrecy, permission split, same-target rotation, stale probe rejection and revocation passed.');
  if(v26)console.log('MySQL v25→v26: verified cache hits, buffer isolation, candidate and origin checks, cross-pool invalidation, and immediate revocation.');
}finally{
  cache?.close();otherCache?.close();await ui?.close();await app?.close();await otherPool?.end();await pool?.end();
  try{if(created)await root.query('DROP DATABASE ??',[database]);}finally{await root.end();}
}
