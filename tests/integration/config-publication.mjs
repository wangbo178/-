import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import mysql from 'mysql2/promise';
import {createApp} from '../../server/api/app.ts';
import {AuthService} from '../../server/authz/auth-service.ts';
import {ConfigPublisher} from '../../server/data/config-publisher.ts';
import {DesktopPreferencesStore} from '../../server/data/desktop-preferences.ts';
import {MigrationRunner} from '../../server/data/migration-runner.ts';
import {MysqlMigrationConnection} from '../../server/data/mysql-migration-connection.ts';
import {migrations} from '../../server/data/migrations.ts';
import {ConfigRepository} from '../../server/data/config-repository.ts';
import {audioDiscoverySetting,registerAudioDiscovery} from '../../server/config/audio-discovery.ts';

const [portText]=process.argv.slice(2);
const port=Number(portText);
if(!Number.isInteger(port)||port<1024||port>65535)
  throw new Error('Provide the port of a disposable MySQL instance bound to localhost.');
const params={host:'127.0.0.1',port,user:'root'};
const database='raccoon_config_test_'+randomBytes(6).toString('hex');
const root=await mysql.createConnection(params);
let created=false,pool,app;
try{
  await root.query('CREATE DATABASE ??',[database]);created=true;
  pool=mysql.createPool({...params,database,connectionLimit:5});
  pool.on('connection',connection=>connection.query("SET time_zone = '+08:00'"));
  const conn=await pool.getConnection();
  try{await new MigrationRunner(new MysqlMigrationConnection(conn),database).apply(migrations.filter(m=>m.version<=12));}
  finally{conn.release();}
  const auth=new AuthService(pool);
  const publisher=new ConfigPublisher(pool);
  app=createApp(async()=>true,auth,undefined,publisher,undefined,undefined,undefined,new DesktopPreferencesStore(pool),undefined,
    {audioDiscoveryAvailable:true});
  registerAudioDiscovery(app,auth,()=>new ConfigRepository(pool).systemSnapshot());

  const email='rehearsal@raccoon.test',pass=randomBytes(24).toString('hex');
  const user=await auth.createUser(email,pass,'local-rehearsal',randomUUID());
  for(const permission of ['admin.console.enter','config.read','config.publish']){
    await pool.execute("INSERT INTO role_grants(grant_id,user_id,permission_code,scope_type,scope_id,granted_by) VALUES(?,?,?,'SYSTEM','SYSTEM',?)",
      [randomUUID(),user,permission,user]);
  }
  const login=await app.inject({method:'POST',url:'/v1/auth/login',payload:{email,password:pass}});
  assert.equal(login.statusCode,200);
  const refreshed=await app.inject({method:'POST',url:'/v1/auth/refresh',payload:{refreshToken:login.json().refreshToken}});
  assert.equal(refreshed.statusCode,200);
  const headers={authorization:'Bearer '+refreshed.json().accessToken};
  assert.equal((await app.inject({method:'GET',url:'/v1/auth/me',headers})).statusCode,200);
  const zoneCheck=await pool.query('SELECT @@session.time_zone AS zone');
  assert.equal(zoneCheck[0][0].zone,'+08:00');

  const secretId=randomUUID();
  await pool.execute(`INSERT INTO encrypted_secrets(secret_id,secret_version,database_scope,scope_type,scope_id,config_key,
    ciphertext,nonce,auth_tag,encrypted_dek,key_id,encryption_profile_id,aad_version,crypto_version)
    VALUES(?,1,DATABASE(),'SYSTEM','SYSTEM','private',?,?,?,?,?,?,1,1)`,
  [secretId,Buffer.alloc(1),Buffer.alloc(12),Buffer.alloc(16),Buffer.alloc(1),'test','test']);
  await pool.query(`INSERT INTO config_definitions(config_key,value_type,is_secret,apply_mode,default_json,validation_json)
    VALUES ('label','string',0,'HOT',NULL,'{}'),('optional','string',0,'HOT',NULL,'{}'),
    ('defaulted','string',0,'HOT',JSON_QUOTE('preset'),'{}'),('private','string',1,'HOT',NULL,JSON_OBJECT('required',true)),
    ('server.trustedLoginProxyIps','string',0,'RESTART',NULL,'{}'),('audio.discoveryWindowsV1','object',0,'HOT',NULL,'{}')`);
  const initial=randomUUID();
  await pool.execute("INSERT INTO system_config_snapshots(scope_id,release_id,values_json,active) VALUES('SYSTEM',?,?,1)",
    [initial,JSON.stringify({label:'orig',private:{secretId,secretVersion:1}})]);

  const post=(url,payload)=>app.inject({method:'POST',url:'/v1/admin/config/'+url,headers,payload});
  const read=()=>app.inject({method:'GET',url:'/v1/admin/config',headers});
  const discoveryUrl='/v1/config/windows-audio-discovery?revision=1';
  const discovery=(h=headers)=>app.inject({url:discoveryUrl,headers:h});
  assert.equal((await discovery({})).statusCode,401);
  const builtIn=(await discovery()).json();
  assert.deepEqual(Object.keys(builtIn.apps),['feishu','tencent','dingtalk']);
  assert.equal((await app.inject({url:'/v1/config/windows-audio-discovery?revision=2',headers})).json().code,'AUDIO_DISCOVERY_REVISION_UNSUPPORTED');
  assert.equal((await discovery()).body.includes(secretId),false);
  const restricted={feishu:{executables:['Feishu','FeishuAlias'],publishers:[builtIn.apps.feishu.publishers[0]]}};
  const draft={values:{label:'new',optional:'remove-on-rollback',[audioDiscoverySetting]:restricted},expectedReleaseId:initial};
  for(const unsafe of [{feishu:{executables:['C:\\other.exe'],publishers:restricted.feishu.publishers}},
    {feishu:{executables:['Feishu'],publishers:['unexpected publisher']}},
    {feishu:restricted.feishu,tencent:{...builtIn.apps.tencent,executables:['FEISHU']}}])
    assert.equal((await post('preview',{values:{[audioDiscoverySetting]:unsafe},expectedReleaseId:initial})).json().code,'CONFIG_VALIDATION_FAILED');
  const proxyDraft=ips=>({values:{'server.trustedLoginProxyIps':ips},expectedReleaseId:initial});
  assert.equal((await post('preview',proxyDraft('192.0.2.0/24'))).json().code,'CONFIG_VALIDATION_FAILED');
  assert.equal((await post('preview',proxyDraft('192.0.2.10,2001:db8::10'))).statusCode,200);
  const reader=await auth.createUser('reader@raccoon.test',pass,'local-rehearsal',user);
  for(const code of ['admin.console.enter','config.read'])await pool.execute(`INSERT INTO role_grants
    (grant_id,user_id,permission_code,scope_type,scope_id,granted_by) VALUES(?,?,?,'SYSTEM','SYSTEM',?)`,[randomUUID(),reader,code,user]);
  const readerHeaders={authorization:'Bearer '+(await auth.login('reader@raccoon.test',pass)).accessToken};
  assert.equal((await app.inject({method:'GET',url:'/v1/admin/config',headers:readerHeaders})).statusCode,200);
  for(const endpoint of ['preview','publish','releases/'+initial+'/rollback']){
    assert.equal((await app.inject({method:'POST',url:'/v1/admin/config/'+endpoint,headers:readerHeaders,
      payload:endpoint.startsWith('releases/')?{expectedReleaseId:initial}:draft})).statusCode,403);
  }
  await assert.rejects(publisher.publishSystem(draft.values,reader,initial),{code:'PERMISSION_DENIED'});
  const privateDraft={...draft,values:{...draft.values,private:{secretId,secretVersion:1}}};
  for(const operation of ['preview','publish'])assert.equal((await post(operation,privateDraft)).json().code,'CONFIG_SECRET_UPDATE_DENIED');
  assert.equal((await post('preview',{values:draft.values})).statusCode,400);
  const preview=await post('preview',draft);
  assert.equal(preview.statusCode,200);
  assert.deepEqual(preview.json().changedKeys,[audioDiscoverySetting,'defaulted','label','optional']);
  assert.deepEqual(preview.json().secretKeys,['private']);
  assert.equal(preview.payload.includes(secretId),false);
  const [noWrites]=await pool.query('SELECT COUNT(*) AS count FROM config_releases');
  assert.equal(noWrites[0].count,0);

  const concurrent=await Promise.all([post('publish',draft),post('publish',{...draft,values:{...draft.values,label:'other'}})]);
  assert.deepEqual(concurrent.map(r=>r.statusCode).sort(),[200,409]);
  const current=concurrent.find(r=>r.statusCode===200).json().releaseId;
  assert.equal((await post('preview',draft)).statusCode,409);
  assert.deepEqual((await discovery()).json(),{revision:1,releaseId:current,apps:restricted});
  if(process.argv.includes('--desktop')){
    const origin=await app.listen({host:'127.0.0.1',port:0});
    const project=fileURLToPath(new URL('Raccoon.SyncProbe/Raccoon.SyncProbe.csproj',import.meta.url));
    await new Promise((resolve,reject)=>{
      const child=spawn('dotnet',['run','--project',project,'--',origin,'--audio-discovery'],{
        stdio:['pipe','inherit','inherit'],signal:AbortSignal.timeout(45_000),windowsHide:true});
      child.once('error',reject);child.stdin.on('error',reject);
      child.once('exit',code=>code===0?resolve():reject(new Error('Desktop discovery probe failed: '+code)));
      child.stdin.end(JSON.stringify({email,password:pass})+'\n');
    });
  }
  const config=(await read()).json();
  assert.equal(config.values.defaulted,'preset');
  assert.equal(Object.hasOwn(config.values,'private'),false);
  const rotatedSecret=randomUUID();
  await pool.execute(`INSERT INTO encrypted_secrets(secret_id,secret_version,database_scope,scope_type,scope_id,config_key,
    ciphertext,nonce,auth_tag,encrypted_dek,key_id,encryption_profile_id,aad_version,crypto_version)
    SELECT ?,secret_version,database_scope,scope_type,scope_id,config_key,ciphertext,nonce,auth_tag,encrypted_dek,
      key_id,encryption_profile_id,aad_version,crypto_version FROM encrypted_secrets WHERE secret_id=?`,[rotatedSecret,secretId]);
  await pool.execute("UPDATE system_config_snapshots SET values_json=JSON_SET(values_json,'$.private.secretId',?) WHERE release_id=?",[rotatedSecret,current]);
  await pool.execute('UPDATE encrypted_secrets SET revoked_at=UTC_TIMESTAMP(3) WHERE secret_id=?',[secretId]);
  const restored=await post('releases/'+initial+'/rollback',{expectedReleaseId:current});
  assert.equal(restored.statusCode,200);
  assert.deepEqual((await read()).json().values,{defaulted:'preset',label:'orig'});
  assert.deepEqual((await discovery()).json().apps,builtIn.apps);
  const [activeSecret]=await pool.query("SELECT JSON_UNQUOTE(JSON_EXTRACT(values_json,'$.private.secretId')) AS id FROM system_config_snapshots WHERE scope_id='SYSTEM' AND active=1");
  assert.equal(activeSecret[0].id,rotatedSecret);
  await pool.execute('UPDATE encrypted_secrets SET revoked_at=UTC_TIMESTAMP(3) WHERE secret_id=?',[rotatedSecret]);
  const revoked=await post('releases/'+initial+'/rollback',{expectedReleaseId:restored.json().releaseId});
  assert.equal(revoked.json().code,'CONFIG_SECRET_NOT_AVAILABLE');
  const [outbox]=await pool.query("SELECT COUNT(*) AS count FROM event_outbox WHERE event_type='CONFIG_RELEASE_ACTIVATED'");
  assert.equal(outbox[0].count,2);
  assert.equal((await publisher.releases()).length,3);
  const path='/v1/me/desktop-preferences';
  const getSettings=(h=headers)=>app.inject({method:'GET',url:path,headers:h});
  const saveSettings=(payload,h=headers)=>app.inject({method:'PUT',url:path,headers:h,payload});
  assert.equal((await getSettings({})).statusCode,401);
  const defaults={shortcut:'Ctrl+Shift+F8',onHide:'stop',version:0};
  assert.deepEqual((await getSettings()).json(),defaults);
  assert.equal((await saveSettings({shortcut:'Win+L',onHide:'continue',expectedVersion:0})).statusCode,400);
  const settings={shortcut:'Ctrl+Shift+F9',onHide:'continue',expectedVersion:0};
  const simultaneous=await Promise.all([saveSettings(settings),saveSettings({...settings,shortcut:'Ctrl+Shift+F10'})]);
  assert.deepEqual(simultaneous.map(r=>r.statusCode).sort(),[200,409]);
  const active=simultaneous.find(r=>r.statusCode===200).json();
  assert.deepEqual((await getSettings()).json(),active);
  assert.deepEqual((await saveSettings({shortcut:active.shortcut,onHide:active.onHide,expectedVersion:0})).json(),active);
  assert.equal((await saveSettings({shortcut:'Ctrl+Shift+F11',onHide:'continue',expectedVersion:0})).statusCode,409);
  const otherEmail='other@raccoon.test';
  await auth.createUser(otherEmail,pass,'local-rehearsal',randomUUID());
  const other={authorization:'Bearer '+(await auth.login(otherEmail,pass)).accessToken};
  assert.deepEqual((await getSettings(other)).json(),defaults);
  assert.equal((await saveSettings(settings,other)).json().version,1);
  assert.deepEqual((await getSettings()).json(),active);
  const [userRows]=await pool.query("SELECT COUNT(*) AS count FROM config_revisions WHERE scope_type='USER' AND config_key='desktop.privacy'");
  assert.equal(userRows[0].count,2);
  console.log('MySQL integration passed: UTC sessions, redaction, preview, concurrent publication, rollback, revocation and isolated desktop preferences.');
}finally{
  await app?.close();
  await pool?.end();
  try{if(created)await root.query('DROP DATABASE ??',[database]);}
  finally{await root.end();}
}
