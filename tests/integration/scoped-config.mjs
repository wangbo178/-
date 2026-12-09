import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {readFile} from 'node:fs/promises';
import {setTimeout as sleep} from 'node:timers/promises';
import mysql from 'mysql2/promise';
import {createApp} from '../../server/api/app.ts';
import {AuthService} from '../../server/authz/auth-service.ts';
import {ScopedConfig} from '../../server/data/scoped-config.ts';
import {registerScopedConfig} from '../../server/config/scoped-routes.ts';
import {seedConfigDefinitions} from '../../server/data/config-definitions.ts';
import {MigrationRunner} from '../../server/data/migration-runner.ts';
import {MysqlMigrationConnection} from '../../server/data/mysql-migration-connection.ts';
import {migrations} from '../../server/data/migrations.ts';
import {assertSchemaCompatible} from '../../server/data/schema-compatibility.ts';
import {AsrRelay} from '../../server/asr/relay.ts';
import {asrConsent} from '../../contracts/asr.ts';
import {readProfile} from '../../server/asr/fun-asr.ts';
import {ModelGateway} from '../../server/model/gateway.ts';
import {modelProfile} from '../../server/model/profile.ts';
import {summaryProvider} from '../../server/model/summary-worker.ts';

const port=Number(process.argv[2]),uiPort=process.argv[3]===undefined?undefined:Number(process.argv[3]);
const valid=p=>Number.isInteger(p)&&p>=1024&&p<=65535;
if(!valid(port)||uiPort!==undefined&&!valid(uiPort))throw new Error('Provide disposable local ports.');
const params={host:'127.0.0.1',port,user:'root'},database='raccoon_scoped_'+randomBytes(6).toString('hex');
const root=await mysql.createConnection(params),pools=[],apps=[];
let created=false;
const modelKey='modelGateway.enabled',maxKey='modelGateway.maxOutputTokens',caption='desktop.captionFontSize',asrKey='asr.enabled';
try{
  await root.query('CREATE DATABASE ??',[database]);created=true;
  const pool=()=>{const p=mysql.createPool({...params,database,connectionLimit:7});pools.push(p);return p;};
  const a=pool(),b=pool();
  const c=await a.getConnection();
  try{
    const runner=new MigrationRunner(new MysqlMigrationConnection(c),database),manifest=migrations.filter(x=>x.version<=25);
    await runner.apply(manifest.filter(m=>m.version<=24),true);
    assert.equal(await assertSchemaCompatible(a),24);
    await runner.apply(manifest);assert.deepEqual(await runner.verify(manifest),{applied:25,pending:0});
    assert.equal(await assertSchemaCompatible(a),25);
  }finally{c.release();}
  await seedConfigDefinitions(a);
  const auth=new AuthService(a,true,true),tenant='scope-A',sameCollationTenant='scope-a',password=randomBytes(24).toString('hex');
  const user=async(email,t,codes=[],scope='TENANT')=>{
    const id=await auth.createUser(email,password,t,randomUUID());
    for(const code of codes)await a.execute(`INSERT INTO role_grants(grant_id,user_id,permission_code,scope_type,scope_id,granted_by)
      VALUES(?,?,?,?,?,?)`,[randomUUID(),id,code,scope,t,id]);
    const token=(await auth.login(email,password)).accessToken;
    return {id,token,email,p:await auth.authenticate(token)};
  };
  const authority=['config.tenant.read','config.tenant.publish'];
  const tenantAdmin=await user('scope-owner@raccoon.test',tenant,authority);
  const member=await user('scope-member@raccoon.test',tenant);
  const elsewhere=await user('other-scope@raccoon.test',sameCollationTenant,authority);
  const operator=await user('scope-operator@raccoon.test','SYSTEM',['admin.console.enter','config.read','config.publish'],'SYSTEM');
  const browserClient=await user('scope-desktop@raccoon.test',tenant);
  const systemId=randomUUID(),secretRef=randomUUID(),host='https://ws-scope.cn-beijing.maas.aliyuncs.com';
  const systemValues={[caption]:18,[maxKey]:1000,[asrKey]:true,[modelKey]:false, 'server.host':'127.0.0.1',
    'models.chat':'qwen-test','models.asr':'fun-asr-realtime','bailian.apiKey':{secretId:secretRef,secretVersion:1},
    'bailian.region':'cn-beijing','bailian.workspaceId':'ws-scope','bailian.baseUrl':host,'bailian.nativeBaseUrl':host,
    'modelGateway.inputMicrosPerMillion':1000,'modelGateway.outputMicrosPerMillion':1000,'asr.rateMicrosPerSecond':100};
  await a.execute(`INSERT INTO system_config_snapshots(scope_id,release_id,values_json,active) VALUES('SYSTEM',?,?,1)`,[systemId,JSON.stringify(systemValues)]);
  const store=new ScopedConfig(a,true),create=db=>{
    const auth=new AuthService(db,true,true),app=createApp(async()=>true,auth,undefined,undefined,undefined,undefined,undefined,undefined,undefined,
      {scopedConfigAvailable:true});
    registerScopedConfig(app,auth,new ScopedConfig(db,true));apps.push(app);return app;
  };
  const one=create(a),two=create(b);
  const base='/v1/config/',ops='/v1/admin/config/tenants/'+tenant;
  const req=(app,account,method,url,payload)=>app.inject({method,url,headers:account?{authorization:'Bearer '+account.token}:{},payload});
  const get=(who,route,instance=one)=>req(instance,who,'GET',route);
  const write=(who,route,values,expected,instance=one)=>req(instance,who,'POST',route,{values,expected});
  assert.equal((await get(undefined,base+'bootstrap')).statusCode,401);
  const defaults=(await get(member,base+'bootstrap')).json();
  assert.deepEqual(defaults,{versions:{system:systemId,tenant:null,user:null},values:{[modelKey]:false,[asrKey]:true,[maxKey]:1000,[caption]:18}});
  assert.equal((await get(member,base+'tenant')).statusCode,403);
  assert.equal((await get(tenantAdmin,ops)).statusCode,403);
  assert.equal((await get(operator,ops+'/releases')).statusCode,200);
  assert.equal((await get(operator,'/v1/admin/config/tenants/not-a-tenant')).statusCode,404);
  assert.equal((await write(member,base+'user/publish',{[modelKey]:true},defaults.versions)).json().code,'CONFIG_SCOPE_INVALID');
  assert.equal((await write(tenantAdmin,base+'tenant/publish',{'bailian.apiKey':secretRef},defaults.versions)).json().code,'CONFIG_SCOPE_INVALID');
  assert.equal((await write(tenantAdmin,base+'tenant/publish',{[maxKey]:511.4},defaults.versions)).json().code,'CONFIG_SCOPE_INVALID');

  const firstValues={[modelKey]:true,[asrKey]:false,[maxKey]:800,[caption]:24};
  const preview=await write(operator,ops+'/preview',firstValues,defaults.versions);
  assert.equal(preview.statusCode,200,preview.body);
  assert.equal(preview.json().effective[modelKey],false);
  assert.equal((await get(operator,ops+'/releases')).json().releases.length,0);
  const race=await Promise.all([write(operator,ops+'/publish',firstValues,defaults.versions),
    write(tenantAdmin,base+'tenant/publish',{...firstValues,[caption]:23},defaults.versions,two)]);
  assert.deepEqual(race.map(r=>r.statusCode).sort(),[200,409],race.map(r=>r.body).join('\n'));
  const active=race.find(r=>r.statusCode===200).json();
  assert.ok(active.versions.tenant);
  assert.equal((await get(elsewhere,base+'tenant')).json().versions.tenant,null);
  assert.deepEqual((await get(elsewhere,base+'bootstrap')).json().values,defaults.values);
  const personal=await write(member,base+'user/publish',{[caption]:28,[maxKey]:1200},active.versions,two);
  assert.equal(personal.statusCode,200,personal.body);
  assert.equal(personal.json().effective[maxKey],800);
  assert.equal(personal.json().effective[caption],28);
  assert.equal((await get(member,base+'bootstrap?tenantId='+sameCollationTenant)).json().values[caption],28);
  const reset=await write(member,base+'user/publish',{},personal.json().versions);
  assert.equal(reset.statusCode,200,reset.body);assert.equal(reset.json().effective[caption],active.effective[caption]);
  const restore=await req(two,member,'POST',base+'user/restore',{sourceReleaseId:personal.json().versions.user,expected:reset.json().versions});
  assert.equal(restore.statusCode,200,restore.body);assert.equal(restore.json().effective[caption],28);
  const foreignHistory=await req(one,elsewhere,'POST',base+'tenant/restore',{sourceReleaseId:active.versions.tenant,expected:defaults.versions});
  assert.equal(foreignHistory.statusCode,404);
  const [history]=await a.execute('SELECT status FROM config_revisions WHERE scope_type=? AND scope_id=? AND config_key=? ORDER BY revision_no',
    ['USER',member.id,caption]);
  assert.deepEqual(history.map(x=>x.status),['PUBLISHED','REMOVED','PUBLISHED']);

  const staleTenantActor={...tenantAdmin.p,sessionId:(await auth.authenticateWithSession(tenantAdmin.token)).sessionId};
  await a.execute(`UPDATE role_grants SET revoked_at=UTC_TIMESTAMP(3) WHERE user_id=? AND permission_code='config.tenant.publish'`,[tenantAdmin.id]);
  await assert.rejects(store.publish(staleTenantActor,'tenant',{values:{},expected:active.versions}),{code:'PERMISSION_DENIED'});
  const doomed=await user('stale-session@raccoon.test',tenant),actor={...doomed.p,sessionId:(await auth.authenticateWithSession(doomed.token)).sessionId};
  await auth.logout(doomed.token);
  await assert.rejects(store.publish(actor,'user',{values:{[caption]:21},expected:active.versions}),{code:'UNAUTHENTICATED'});
  const newSystemId=randomUUID();
  await a.execute(`UPDATE system_config_snapshots SET release_id=?,values_json=? WHERE scope_id='SYSTEM'`,
    [newSystemId,JSON.stringify({...systemValues,[modelKey]:true,[maxKey]:900})]);
  assert.equal((await write(member,base+'user/publish',{},restore.json().versions)).statusCode,409);
  const live=(await get(member,base+'bootstrap')).json();
  const low=await write(member,base+'user/publish',{[maxKey]:256,[caption]:30},live.versions,two);
  assert.equal(low.statusCode,200,low.body);

  // Verify the resolved settings control a real gateway, including its provider body.
  const calls=[],budget={reserve:async()=>({reservationId:randomUUID()}),markForReview:async()=>{},settle:async()=>{},release:async()=>{}};
  const profile=async p=>{const s=await store.snapshot(p.tenantId,p.userId);return modelProfile(s.releaseId,s.values);};
  const worker=async job=>profile({tenantId:job.tenantId,userId:job.ownerId});
  let summaryTokens=0;
  const providerResponse=()=>new Response([
    {choices:[{index:0,delta:{content:'{}'},finish_reason:'stop'}]},
    {choices:[],usage:{prompt_tokens:1,completion_tokens:2,total_tokens:3}},'[DONE]'
  ].map(x=>'data: '+(typeof x==='string'?x:JSON.stringify(x))+'\n\n').join(''),{headers:{'content-type':'text/event-stream'}});
  const summarize=summaryProvider({profile:worker,key:async()=> 'local-only-key',budget,
    fetch:async(_url,init)=>{summaryTokens=JSON.parse(init.body).max_tokens;return providerResponse();}});
  const job={id:randomUUID(),meetingId:randomUUID(),ownerId:member.id,tenantId:tenant,attempt:1,snapshotSeq:'1'};
  await summarize(job,'local',[],new AbortController().signal);assert.equal(summaryTokens,256);
  const relayApp=create(a);
  new AsrRelay({authenticate:t=>auth.authenticate(t),access:{check:async()=>{},claim:async()=>async()=>{}},budget,
    profile:async p=>readProfile((await store.snapshot(p.tenantId,p.userId)).values),provider:async()=>assert.fail('No ASR provider')}).register(relayApp);
  const issue=who=>req(relayApp,who,'POST',`/v1/meetings/${job.meetingId}/asr-tickets`,{
    trackId:'local_mic',streamId:randomUUID(),captureEpoch:1,consentVersion:asrConsent});
  assert.equal((await issue(member)).json().code,'ASR_DISABLED');
  assert.equal((await issue(elsewhere)).statusCode,200);
  const modelApp=create(a);
  new ModelGateway({auth:t=>auth.authenticate(t),check:async()=>{},leases:{assertOwner:async()=>{}},claim:async()=>async()=>{},budget,profile,
    key:async()=> 'local-only-key',fetch:async(_url,init)=>{calls.push(JSON.parse(init.body).max_tokens);return providerResponse();}}).register(modelApp);
  const modelUrl=await modelApp.listen({host:'127.0.0.1',port:0});
  const call=async()=>fetch(modelUrl+'/v1/model/chat/completions',{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+member.token},
    body:JSON.stringify({meetingId:job.meetingId,ownerId:randomUUID(),epoch:'1',taskId:randomUUID(),messages:[{role:'user',content:'确认测试'}],stream:true,max_tokens:1024})});
  const capped=await call();assert.equal(capped.status,200,await capped.clone().text());await capped.text();assert.deepEqual(calls,[256]);
  const before=(await get(operator,ops)).json();
  const off=await write(operator,ops+'/publish',{...firstValues,[modelKey]:false},before.versions);
  assert.equal(off.statusCode,200,off.body);
  const blocked=await call();assert.equal((await blocked.json()).code,'MODEL_GATEWAY_DISABLED');assert.deepEqual(calls,[256]);
  await assert.rejects(summarize(job,'local',[],new AbortController().signal),{code:'MODEL_GATEWAY_DISABLED'});

  const origin=await two.listen({host:'127.0.0.1',port:0});
  await new Promise((resolve,reject)=>{
    const project=fileURLToPath(new URL('Raccoon.SyncProbe/Raccoon.SyncProbe.csproj',import.meta.url));
    const child=spawn('dotnet',['run','--project',project,'--',origin,'--scope-config'],{
      stdio:['pipe','inherit','inherit'],signal:AbortSignal.timeout(45_000),windowsHide:true});
    child.once('error',reject);child.stdin.on('error',reject);
    child.once('exit',code=>code===0?resolve():reject(new Error('Desktop scoped configuration probe failed: '+code)));
    child.stdin.end(JSON.stringify({email:browserClient.email,password})+'\n');
  });
  console.log('MySQL scoped configuration: v24→v25, isolation, atomic history, inheritance, runtime restrictions and desktop HTTP passed.');
  if(uiPort!==undefined){
    const ui=create(a),dir=new URL('../../admin-web/dist/',import.meta.url),done=new AbortController();
    const pass=['scoped','local','smoke','account'].join('-');
    const id=await auth.createUser('scope-ui@raccoon.test',pass,'SYSTEM',randomUUID());
    for(const code of ['admin.console.enter','config.read','config.publish'])await a.execute(
      `INSERT INTO role_grants(grant_id,user_id,permission_code,scope_type,scope_id,granted_by) VALUES(?,?,?,'SYSTEM','SYSTEM',?)`,[randomUUID(),id,code,id]);
    ui.get('/',async(_,reply)=>reply.type('text/html').send(await readFile(new URL('index.html',dir))));
    ui.get('/assets/:file',async(r,reply)=>{
      if(!/^[a-z0-9_-]+\.(js|css|svg)$/i.test(r.params.file))return reply.code(404).send();
      const type=r.params.file.endsWith('.js')?'application/javascript':r.params.file.endsWith('.css')?'text/css':'image/svg+xml';
      return reply.type(type).send(await readFile(new URL('assets/'+r.params.file,dir)));
    });
    ui.get('/smoke-finished',async(_,reply)=>{
      if((await store.effective(tenant))[caption]!==26)return reply.code(409).send({verified:false});
      setTimeout(()=>done.abort(),100);return reply.code(204).send();
    });
    console.log('Scoped config UI fixture: '+await ui.listen({host:'127.0.0.1',port:uiPort}));
    await sleep(150_000,undefined,{signal:done.signal}).catch(()=>{});
    assert.ok(done.signal.aborted,'Browser did not complete the publish flow');
  }
}finally{
  try{await Promise.all(apps.map(x=>x.close()));await Promise.all(pools.map(x=>x.end()));}
  finally{try{if(created)await root.query('DROP DATABASE ??',[database]);}finally{await root.end();}}
}
