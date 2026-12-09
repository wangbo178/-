import assert from 'node:assert/strict';
import {generateKeyPairSync,randomBytes,randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {setTimeout as sleep} from 'node:timers/promises';
import mysql from 'mysql2/promise';
import {createApp} from '../../server/api/app.ts';
import {AuthService} from '../../server/authz/auth-service.ts';
import {registerKeyRotation} from '../../server/authz/key-rotation-routes.ts';
import {encryptSecret,decryptSecret,PrivateKeyRing} from '../../server/config/crypto.ts';
import {SecretReadCache} from '../../server/config/secret-read-cache.ts';
import {credentialCacheEpochSql} from '../../server/data/credential-cache-epoch.ts';
import {ConfigPublisher} from '../../server/data/config-publisher.ts';
import {ConfigRepository} from '../../server/data/config-repository.ts';
import {KeyRotation} from '../../server/data/key-rotation.ts';
import {MigrationRunner} from '../../server/data/migration-runner.ts';
import {MysqlMigrationConnection} from '../../server/data/mysql-migration-connection.ts';
import {migrations} from '../../server/data/migrations.ts';
import {assertSchemaCompatible} from '../../server/data/schema-compatibility.ts';
import {seedPermissionCatalog} from '../../server/data/permission-seed.ts';

const port=Number(process.argv[2]),browser=process.argv[3]==='--browser',browserPort=Number(process.argv[4]);
const v26=process.argv.includes('--v26');
const allowedPort=v=>Number.isInteger(v)&&v>=1024&&v<=65535;
if(!allowedPort(port)||browser&&!allowedPort(browserPort))throw new Error('Specify disposable loopback ports.');
const database='raccoon_rotation_'+randomBytes(6).toString('hex'),connection={host:'127.0.0.1',port,user:'root'};
const root=await mysql.createConnection(connection);
let created=false,pool,app,ui,cache;
try{
  await root.query('CREATE DATABASE ??',[database]);created=true;
  pool=mysql.createPool({...connection,database,connectionLimit:6});
  const lock=await pool.getConnection();
  try{
    const runner=new MigrationRunner(new MysqlMigrationConnection(lock),database);
    await runner.apply(migrations.filter(m=>m.version<=15),true);
    assert.equal(await assertSchemaCompatible(pool),15);
    await runner.apply(migrations.filter(m=>m.version<=16));
    assert.equal(await assertSchemaCompatible(pool),16);
    await runner.verify(migrations.filter(m=>m.version<=16));
    if(v26){await runner.apply(migrations.filter(m=>m.version<=26));assert.equal(await assertSchemaCompatible(pool),26);}
  }finally{lock.release();}
  await seedPermissionCatalog(pool);
  const privateKey=()=>generateKeyPairSync('rsa',{modulusLength:2048}).privateKey.export({format:'pem',type:'pkcs8'});
  const old=privateKey(),fresh=privateKey(),third=privateKey();
  const ring=new PrivateKeyRing({old,fresh,third}),oldRing=new PrivateKeyRing({old}),freshRing=new PrivateKeyRing({fresh});
  const key='bailian.apiKey',source='initial-profile',initial=randomUUID();
  const secretId='10000000-0000-4000-8000-000000000001';
  if(v26)cache=new SecretReadCache();
  const repo=new ConfigRepository(pool,true,v26,cache),publisher=new ConfigPublisher(pool,true,v26),auth=new AuthService(pool,true);
  const worker=new KeyRotation(pool,ring,v26),staleWorker=new KeyRotation(pool,oldRing,v26);
  const epoch=async()=>BigInt((await pool.query(`SELECT ${credentialCacheEpochSql} AS value`))[0][0].value);
  await pool.execute(`INSERT INTO encryption_profiles(profile_id,active_key_id,public_key_fingerprint,wrap_algorithm,content_algorithm,crypto_version,state)
    VALUES(?,'old',?,'RSA-OAEP-256','A256GCM',1,'ACTIVE')`,[source,ring.fingerprint('old')]);
  const password=browser?'Only-Loopback-Rotation-User-2026!':randomBytes(24).toString('hex');
  const account=async(name,codes)=>{
    const email=name+'@raccoon.test',id=await auth.createUser(email,password,'local-key-test',randomUUID());
    for(const code of ['admin.console.enter',...codes])await pool.execute(`INSERT INTO role_grants
      (grant_id,user_id,permission_code,scope_type,scope_id,granted_by) VALUES(?,?,?,'SYSTEM','SYSTEM',?)`,[randomUUID(),id,code,id]);
    return {id,token:(await auth.login(email,password)).accessToken};
  };
  const admin=await account('security',['credential.metadata.read','credential.key.rotate','config.read','config.publish']);
  const reader=await account('viewer',['credential.metadata.read']);
  const published=await account('publisher',['config.read','config.publish']);
  await pool.execute(`INSERT INTO config_definitions(config_key,value_type,is_secret,apply_mode,validation_json)
    VALUES(?, 'string',1,'HOT','{}'),('encryption.activeProfileId','string',0,'RESTART','{}'),('label','string',0,'HOT','{}')`,[key]);
  const initialConfig={'encryption.activeProfileId':source,[key]:{secretId,secretVersion:20},label:'Original'};
  await pool.execute("INSERT INTO system_config_snapshots(scope_id,release_id,values_json,active) VALUES('SYSTEM',?,?,1)",[initial,JSON.stringify(initialConfig)]);
  const context=(version,id=secretId)=>({databaseScope:database,scopeType:'SYSTEM',scopeId:'SYSTEM',configKey:key,secretId:id,secretVersion:version});
  const samples=[];
  for(let version=1;version<=21;version++){
    const material=Buffer.from('synthetic-provider-secret-'+version),c=context(version),envelope=encryptSecret(material,c,'old',ring);
    samples.push({c,envelope,material});
    await pool.execute(`INSERT INTO encrypted_secrets(secret_id,secret_version,database_scope,scope_type,scope_id,config_key,
      ciphertext,nonce,auth_tag,encrypted_dek,key_id,encryption_profile_id,aad_version,crypto_version,revoked_at)
      VALUES(?,?,?,'SYSTEM','SYSTEM',?,?,?,?,?,'old',?,1,1,IF(?=1,UTC_TIMESTAMP(3),NULL))`,[secretId,version,database,key,
      envelope.ciphertext,envelope.nonce,envelope.authTag,envelope.encryptedDek,source,version]);
  }
  app=createApp(async()=>{await worker.assertKeyringReady();return true;},auth,undefined,publisher);
  registerKeyRotation(app,worker);
  const path='/v1/admin/security/key-rotation',statusPath='/v1/admin/security/key-status';
  const req=(method,url,user,payload)=>app.inject({method,url,headers:user?{authorization:'Bearer '+user.token}:{},...(payload?{payload}:{})});
  const command={commandId:randomUUID(),expectedReleaseId:initial,keyId:'fresh',fingerprint:ring.fingerprint('fresh'),confirmedFleet:true};
  assert.equal((await req('GET',statusPath)).statusCode,401);
  const view=await req('GET',statusPath,reader);
  assert.equal(view.statusCode,200,view.body);
  assert.equal(view.json().profile.keyId,'old');
  assert.doesNotMatch(view.body,/PRIVATE KEY|encryptedDek|synthetic-provider-secret/);
  assert.equal((await req('POST',path,reader,command)).statusCode,403);
  assert.equal((await req('POST',path,published,command)).statusCode,403);
  assert.equal((await req('POST',path,admin,{...command,confirmedFleet:false})).statusCode,400);
  assert.equal((await req('POST',path,admin,{...command,fingerprint:'0'.repeat(64)})).statusCode,503);
  assert.equal((await req('POST','/v1/admin/config/publish',published,{expectedReleaseId:initial,values:{'encryption.activeProfileId':'other'}})).statusCode,403);
  if(v26)assert.equal(await epoch(),0n);
  const started=await req('POST',path,admin,command);
  assert.equal(started.statusCode,200,started.body);
  assert.deepEqual((await req('POST',path,admin,command)).json(),started.json());
  const active=await worker.status();
  assert.equal(active.profile.keyId,'fresh');
  assert.notEqual(active.releaseId,initial);
  assert.equal((await req('POST',path,admin,{...command,expectedReleaseId:active.releaseId})).statusCode,409);
  assert.equal((await req('POST',path,admin,{...command,expectedReleaseId:active.releaseId,commandId:randomUUID(),keyId:'third',
    fingerprint:ring.fingerprint('third')})).statusCode,409);
  await staleWorker.assertKeyringReady().then(()=>assert.fail('old-only instance cannot serve current profile'),e=>assert.equal(e.code,'KEY_ROTATION_NOT_READY'));
  await worker.assertKeyringReady();
  await repo.assertSystemSecretActive(key,secretId,20,oldRing);
  assert.deepEqual(await repo.systemSecret(key,secretId,20,ring),samples[19].material);
  await assert.rejects(new ConfigRepository(pool).systemSecret(key,secretId,20,ring),{code:'SECRET_NOT_AVAILABLE'});
  await assert.rejects(staleWorker.runOne(),{code:'KEY_ROTATION_NOT_READY'});
  if(v26)assert.equal(await epoch(),1n);

  // Corruption after several good rows must roll the whole batch and its cursor back.
  await pool.execute('UPDATE encrypted_secrets SET encrypted_dek=? WHERE secret_id=? AND secret_version=8',[Buffer.alloc(256),secretId]);
  await assert.rejects(worker.runOne(),{code:'SECRET_DECRYPT_FAILED'});
  assert.equal((await worker.status()).rotation.rewrapped,'0');
  assert.equal((await worker.status()).rotation.lastErrorCode,'SECRET_DECRYPT_FAILED');
  const [before]=await pool.query("SELECT COUNT(*) n FROM encrypted_secrets WHERE key_id='fresh'");
  assert.equal(before[0].n,0);
  if(v26)assert.equal(await epoch(),1n,'a rolled back rewrap must not invalidate other instances');
  await pool.execute('UPDATE encrypted_secrets SET encrypted_dek=? WHERE secret_id=? AND secret_version=8',[samples[7].envelope.encryptedDek,secretId]);
  assert.equal(await worker.runOne(),true);
  assert.equal((await worker.status()).rotation.rewrapped,'16');
  assert.equal((await worker.status()).rotation.lastErrorCode,null);
  if(v26)assert.equal(await epoch(),2n);
  assert.deepEqual(await repo.systemSecret(key,secretId,3,ring),samples[2].material);
  assert.deepEqual(await repo.systemSecret(key,secretId,20,ring),samples[19].material);
  await assert.rejects(new KeyRotation(pool,freshRing).assertKeyringReady(),{code:'KEY_ROTATION_NOT_READY'});
  // A fresh process-style worker resumes using only the durable job and installed key ring.
  const resumed=new KeyRotation(pool,ring,v26);
  await Promise.all([resumed.runOne(),new KeyRotation(pool,ring,v26).runOne()]);
  for(let i=0;i<3&&(await resumed.status()).rotation.status==='RUNNING';i++)await resumed.runOne();
  const complete=await resumed.status();
  assert.equal(complete.rotation.status,'COMPLETED');
  assert.equal(complete.rotation.rewrapped,'21');
  assert.deepEqual(complete.loadedKeys.filter(k=>k.eligible).map(k=>k.keyId),['third']);
  assert.equal((await req('POST',path,admin,{...command,commandId:randomUUID(),expectedReleaseId:complete.releaseId,keyId:'old',
    fingerprint:ring.fingerprint('old')})).statusCode,409);
  assert.equal(await resumed.runOne(),false);
  assert.equal((await req('POST',path,admin,command)).json().status,'COMPLETED');
  if(v26)assert.equal(await epoch(),4n,'two committed batches and completion notify once each');
  const [rows]=await pool.query(`SELECT ciphertext,nonce,auth_tag,encrypted_dek,key_id,encryption_profile_id,revoked_at
    FROM encrypted_secrets ORDER BY secret_version`);
  for(let i=0;i<rows.length;i++){
    const row=rows[i],{envelope,c,material}=samples[i];
    assert.deepEqual([row.ciphertext,row.nonce,row.auth_tag],[envelope.ciphertext,envelope.nonce,envelope.authTag]);
    assert.equal(row.key_id,'fresh');assert.equal(row.encryption_profile_id,complete.profile.profileId);
    assert.equal(Boolean(row.revoked_at),i===0);
    assert.notDeepEqual(row.encrypted_dek,envelope.encryptedDek);
    assert.deepEqual(decryptSecret({...envelope,keyId:'fresh',encryptedDek:row.encrypted_dek},c,freshRing),material);
  }
  await new KeyRotation(pool,freshRing).assertKeyringReady();
  await repo.assertSystemSecretActive(key,secretId,20,freshRing);
  await assert.rejects(repo.assertSystemSecretActive(key,secretId,20,oldRing),{code:'SECRET_NOT_AVAILABLE'});
  await assert.rejects(repo.systemSecret(key,secretId,1,ring),{code:'SECRET_NOT_AVAILABLE'});
  await assert.rejects(repo.systemSecret(key,secretId,20,oldRing),{code:'SECRET_NOT_AVAILABLE'});
  assert.deepEqual(decryptSecret(samples[19].envelope,samples[19].c,oldRing),samples[19].material,'pre-rotation backup still needs its old private key');
  const restored=await publisher.restoreSystem(initial,admin.id,complete.releaseId);
  assert.equal((await repo.systemSnapshot()).values['encryption.activeProfileId'],complete.profile.profileId);
  assert.notEqual(restored.releaseId,complete.releaseId);
  if(v26)assert.equal(await epoch(),5n);
  const [audit]=await pool.query("SELECT action_code FROM audit_log WHERE resource_id=? ORDER BY action_code",[command.commandId]);
  assert.deepEqual(audit.map(r=>r.action_code),['credential.key.rotation.complete','credential.key.rotation.start']);

  if(browser){
    ui=createApp(async()=>true,auth,undefined,publisher);registerKeyRotation(ui,worker);
    const dir=new URL('../../admin-web/dist/',import.meta.url),done=new AbortController();
    ui.get('/',async(_,reply)=>reply.type('text/html').send(await readFile(new URL('index.html',dir))));
    ui.get('/assets/:file',async(r,reply)=>{
      if(!/^[a-z0-9_-]+\.(js|css|svg)$/i.test(r.params.file))return reply.code(404).send();
      return reply.type(r.params.file.endsWith('.js')?'application/javascript':r.params.file.endsWith('.css')?'text/css':'image/svg+xml')
        .send(await readFile(new URL('assets/'+r.params.file,dir)));
    });
    ui.post('/smoke-finished',async(_,reply)=>{setTimeout(()=>done.abort(),100);return reply.code(204).send();});
    console.log('Local key rotation browser fixture: '+await ui.listen({host:'127.0.0.1',port:browserPort}));
    const tick=(async()=>{while(!done.signal.aborted){await worker.runOne();await sleep(500,undefined,{signal:done.signal}).catch(()=>{});}})();
    await sleep(180_000,undefined,{signal:done.signal}).catch(()=>{});done.abort();await tick;
  }
  console.log('MySQL encryption rotation: v15→v16, guarded start, mixed reads, rollback and durable resume, unchanged AEAD and historical backup passed.');
  if(v26)console.log('MySQL v26: rotation start, committed batches and completion notify; failed batches and retries do not.');
}finally{
  cache?.close();await ui?.close();await app?.close();await pool?.end();
  try{if(created)await root.query('DROP DATABASE ??',[database]);}finally{await root.end();}
}
