import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import mysql from 'mysql2/promise';
import {createApp} from '../../server/api/app.ts';
import {AuthService} from '../../server/authz/auth-service.ts';
import {AnalysisLeases} from '../../server/data/analysis-leases.ts';
import {BudgetService} from '../../server/data/budget-service.ts';
import {CapabilityExecutions} from '../../server/capabilities/executions.ts';
import {meetingTaskExecutions,meetingTaskName} from '../../server/capabilities/meeting-tasks.ts';
import {CapabilityRegistry,describeCapability} from '../../server/capabilities/registry.ts';
import {registerCapabilityExecutions} from '../../server/capabilities/routes.ts';
import {MigrationRunner} from '../../server/data/migration-runner.ts';
import {MysqlMigrationConnection} from '../../server/data/mysql-migration-connection.ts';
import {migrations} from '../../server/data/migrations.ts';
import {assertSchemaCompatible} from '../../server/data/schema-compatibility.ts';
import {seedPermissionCatalog} from '../../server/data/permission-seed.ts';

const port=Number(process.argv[2]);
if(!Number.isInteger(port)||port<1024||port>65535)throw new Error('Specify a disposable MySQL loopback port.');
const connection={host:'127.0.0.1',port,user:'root'},database='raccoon_capability_'+randomBytes(6).toString('hex');
const root=await mysql.createConnection(connection),apps=[],pools=[];
const bootstrapUser='tool_'+randomBytes(6).toString('hex'),bootstrapSecret=randomBytes(20).toString('hex');
let created=false,bootstrapCreated=false;
try{
  await root.query('CREATE DATABASE ??',[database]);created=true;
  const pool=()=>{const p=mysql.createPool({...connection,database,connectionLimit:8});pools.push(p);return p;};
  const a=pool(),b=pool();
  const db=await a.getConnection();
  try{
    const migrator=new MigrationRunner(new MysqlMigrationConnection(db),database);
    await migrator.apply(migrations.filter(m=>m.version<=26),true);
    assert.equal(await assertSchemaCompatible(a),26);
    const v27=migrations.filter(m=>m.version<=27);
    await migrator.apply(v27);assert.deepEqual(await migrator.verify(v27),{applied:27,pending:0});
    assert.equal(await assertSchemaCompatible(b),27);
  }finally{db.release();}
  await seedPermissionCatalog(a);
  await root.query("CREATE USER ?@'127.0.0.1' IDENTIFIED BY ?",[bootstrapUser,bootstrapSecret]);bootstrapCreated=true;
  await root.query("GRANT SELECT, INSERT, UPDATE ON ??.* TO ?@'127.0.0.1'",[database,bootstrapUser]);
  // Prime caching_sha2_password through TLS on the disposable loopback server before running the CLI fixture.
  const bootstrapLogin=await mysql.createConnection({...connection,database,user:bootstrapUser,password:bootstrapSecret,ssl:{rejectUnauthorized:false}});
  await bootstrapLogin.end();
  await new Promise((resolve,reject)=>{
    const script=fileURLToPath(new URL('../../scripts/bootstrap-admin.ts',import.meta.url)),pw=randomBytes(20).toString('hex');
    const process=spawn('node',['--import','tsx',script,'--confirm-bootstrap-admin'],{windowsHide:true,
      env:{...globalThis.process.env,DB_HOST:'127.0.0.1',DB_PORT:String(port),DB_USER:bootstrapUser,DB_PASSWORD:bootstrapSecret,DB_NAME:database,DB_TLS_MODE:'disabled'},
      stdio:['pipe','ignore','inherit'],signal:AbortSignal.timeout(15_000)});
    process.once('error',reject);process.stdin.on('error',reject);
    process.once('exit',code=>code===0?resolve():reject(new Error('Bootstrap tool delegation test failed: '+code)));
    process.stdin.end(JSON.stringify({email:'bootstrap-tools@raccoon.test',tenantId:'tool-bootstrap',password:pw,toolDelegation:true})+'\n');
  });
  const [seeded]=await a.execute(`SELECT permission_code,scope_type,scope_id FROM role_grants WHERE permission_code='extension.execute'`);
  assert.deepEqual(seeded,[{permission_code:'extension.execute',scope_type:'TENANT',scope_id:'tool-bootstrap'}]);
  const auth=new AuthService(a,true,true),authB=new AuthService(b,true,true);
  const pw=randomBytes(20).toString('hex'),tenant='tool-tenant';
  const email='tool-owner@raccoon.test',otherEmail='tool-other@raccoon.test';
  const userId=await auth.createUser(email,pw,tenant,randomUUID()),otherId=await auth.createUser(otherEmail,pw,tenant,randomUUID());
  const grants=async(id,codes)=>{for(const code of codes)await a.execute(`INSERT INTO role_grants(grant_id,user_id,permission_code,scope_type,scope_id,granted_by)
    VALUES(?,?,?,'SELF',?,?)`,[randomUUID(),id,code,id,id]);};
  await grants(userId,['meeting.read','meeting.event.write','extension.execute']);
  await grants(otherId,['meeting.read','meeting.event.write','extension.execute']);
  const actor=await auth.login(email,pw,'windows'),device2=await auth.login(email,pw,'windows'),outsider=await auth.login(otherEmail,pw);
  const meeting=randomUUID(),leaseOwner=randomUUID();
  await a.execute(`INSERT INTO meetings(meeting_id,tenant_id,owner_id,status,started_at) VALUES(?,?,?,'ACTIVE',UTC_TIMESTAMP(3))`,[meeting,tenant,userId]);
  const leases=new AnalysisLeases(a),lease=await leases.acquire(meeting,leaseOwner,120);
  let epoch=lease.epoch;
  const source={kind:'tool'},fixtureSchema={type:'object',properties:{text:{type:'string',maxLength:100}},required:['text'],additionalProperties:false};
  const manifest={id:'fixture-supplier',entry:'submit',version:'1.0.0',sideEffect:'WRITE_EXTERNAL',platform:'server',timeoutMs:250,
    maxOutputBytes:256,networkAllowlist:[],fileScopes:[],credentialRefs:[],artifactHash:'a'.repeat(64),inputSchema:fixtureSchema,outputSchema:fixtureSchema};
  const descriptor=describeCapability(source,manifest);
  const external=new Map(),calls=[];
  let resultMode='hang',lookupMode='unknown',impactSuffix='',dispatchGate;
  const mk=(pool,auth,raw=manifest,billed=false)=>{
    const d=describeCapability(source,raw),r=new CapabilityRegistry(new Map([[d.name,d.releaseHash]]),new Set());
    r.register(source,raw);
    const adapter={releaseHash:d.releaseHash,...(billed?{billing:{provider:'fixture-supplier',product:'basic-run'}}:{}),
      preview:(_,input)=>({target:'合成记录',description:input.text+impactSuffix,maxCostMicros:billed?'5':'0'}),
      async allow(_,c,impact,phase){if(phase==='dispatch')await dispatchGate?.(c,impact);},
      async run(c,input){
        calls.push(c.executionId);
        switch(resultMode){
          case 'wait': await sleep(60);break;
          case 'notApplied':return {state:'notApplied'};
          case 'invalid':return {state:'applied',bytes:Buffer.from('{"other":"bad"}')};
          case 'hang':external.set(c.executionId,input);await sleep(350);return {state:'applied',bytes:Buffer.from(JSON.stringify(input))};
        }
        external.set(c.executionId,input);return {state:'applied',bytes:Buffer.from(JSON.stringify(input))};
      },
      async check(c){
        if(lookupMode==='unknown')return {state:'unknown',executionId:c.executionId};
        if(lookupMode==='wrong')return {state:'notApplied',executionId:randomUUID()};
        if(!external.has(c.executionId))return {state:'notApplied',executionId:c.executionId};
        return {state:'applied',executionId:c.executionId,bytes:Buffer.from(JSON.stringify(external.get(c.executionId)))};
      }};
    return new CapabilityExecutions(pool,auth,r,new Map([[d.name,adapter]]),new BudgetService(pool,true,true));
  };
  const mount=(service,auth)=>{
    const app=createApp(async()=>true,auth,undefined,undefined,undefined,undefined,undefined,undefined,undefined,
      {capabilityExecutionsAvailable:true});apps.push(app);registerCapabilityExecutions(app,service);return app;
  };
  const leftService=mk(a,auth),rightService=mk(b,authB),left=mount(leftService,auth),right=mount(rightService,authB);
  const internal=mount(meetingTaskExecutions(a,auth),auth),internalB=mount(meetingTaskExecutions(b,authB),authB);
  const send=(app,method,path='',payload,who=actor)=>app.inject({method,url:`/v1/meetings/${meeting}/tool-executions${path}`,
    headers:who?{authorization:'Bearer '+who.accessToken}:{},payload});
  const proposal=(text='测试待办',name=descriptor.name)=>({executionId:randomUUID(),taskId:randomUUID(),ownerId:leaseOwner,epoch,name,input:{text}});
  const api=async(response,code=200)=>{const r=await response;assert.equal(r.statusCode,code,r.body);return r.json();};
  const propose=(p,app=left)=>api(send(app,'POST','',p));
  const decision=(p,d,app=right,approved=true)=>api(send(app,'POST',`/${p.executionId}/decision`,{digest:d.digest,approved}));
  const exec=(p,app=left,who=actor)=>send(app,'POST',`/${p.executionId}/dispatch`,undefined,who);
  const status=(p,app=right)=>api(send(app,'GET',`/${p.executionId}`));
  const op=(p,action,app=right)=>api(send(app,'POST',`/${p.executionId}/${action}`));
  const prepare=async(p=proposal())=>{const d=await propose(p);assert.equal((await decision(p,d)).state,'PREPARED');return p;};

  const p=proposal('synthetic sensitive test content');
  assert.equal((await send(left,'POST','',p,null)).statusCode,401);
  assert.equal((await send(left,'POST','',p,outsider)).statusCode,404);
  const [draft,replay]=await Promise.all([propose(p),propose(p,right)]);
  assert.deepEqual(draft,replay);assert.equal(draft.state,'WAITING_APPROVAL');assert.equal(calls.length,0);
  assert.equal((await api(exec(p),409)).code,'CAPABILITY_APPROVAL_REQUIRED');
  assert.equal((await api(send(right,'POST','',{...p,input:{text:'changed'}}),409)).code,'CAPABILITY_COMMAND_CONFLICT');
  assert.equal((await api(send(right,'POST',`/${p.executionId}/decision`,{digest:'0'.repeat(64),approved:true}),409)).code,'CAPABILITY_COMMAND_CONFLICT');
  assert.equal((await send(right,'POST',`/${p.executionId}/decision`,{digest:draft.digest,approved:'true'})).statusCode,400);
  assert.equal((await send(right,'GET',`/${p.executionId}`,undefined,outsider)).statusCode,404);
  const decisions=await Promise.all([decision(p,draft),decision(p,draft,left)]);
  assert.ok(decisions.every(d=>d.state==='PREPARED'));
  assert.equal((await api(exec(p,right,device2),409)).code,'CAPABILITY_DEVICE_MISMATCH');
  impactSuffix=' changed';assert.equal((await api(exec(p),409)).code,'CAPABILITY_COMMAND_CONFLICT');impactSuffix='';
  const updated=mount(mk(b,authB,{...manifest,artifactHash:'b'.repeat(64)}),authB);
  assert.equal((await api(exec(p,updated),409)).code,'CAPABILITY_COMMAND_CONFLICT');
  const [originalInput]=await a.execute('SELECT input_json FROM capability_executions WHERE execution_id=?',[p.executionId]);
  await a.execute('UPDATE capability_executions SET input_json=? WHERE execution_id=?',[JSON.stringify({text:'tampered'}),p.executionId]);
  assert.equal((await api(exec(p),409)).code,'CAPABILITY_COMMAND_CONFLICT');
  await a.execute('UPDATE capability_executions SET input_json=? WHERE execution_id=?',[JSON.stringify(originalInput[0].input_json),p.executionId]);
  const [first,second]=await Promise.all([api(exec(p)),api(exec(p,right))]);
  assert.ok([first,second].some(x=>x.state==='UNKNOWN'));assert.equal(calls.filter(id=>id===p.executionId).length,1);
  assert.equal((await op(p,'reconcile')).state,'UNKNOWN');
  lookupMode='wrong';assert.equal((await op(p,'reconcile')).state,'UNKNOWN');
  lookupMode='verify';const known=await op(p,'reconcile');
  assert.equal(known.state,'SUCCEEDED');assert.deepEqual(known.result,p.input);
  assert.equal((await api(exec(p,right))).state,'SUCCEEDED');assert.equal(calls.filter(id=>id===p.executionId).length,1);
  const [audits]=await a.execute('SELECT details_json FROM audit_log WHERE resource_id=? ORDER BY created_at',[p.executionId]);
  assert.deepEqual(audits.map(x=>x.details_json.state),['WAITING_APPROVAL','PREPARED','DISPATCHED','UNKNOWN','SUCCEEDED']);
  assert.doesNotMatch(JSON.stringify(audits),/synthetic sensitive test content/);

  const reject=proposal(),rd=await propose(reject);
  assert.equal((await decision(reject,rd,right,false)).state,'REJECTED');assert.equal((await api(exec(reject))).state,'REJECTED');
  const cancel=await prepare();assert.equal((await op(cancel,'cancel')).state,'CANCELLED_SAFE');
  assert.equal((await api(exec(cancel))).state,'CANCELLED_SAFE');
  const expired=await prepare();await a.execute('UPDATE capability_executions SET expires_at=UTC_TIMESTAMP(3) WHERE execution_id=?',[expired.executionId]);
  await Promise.all([leftService.sweep(),rightService.sweep()]);assert.equal((await status(expired)).state,'EXPIRED');
  const crash=await prepare();await a.execute(`UPDATE capability_executions SET state='DISPATCHED',work_token=?,work_until=UTC_TIMESTAMP(3) WHERE execution_id=?`,
    [randomUUID(),crash.executionId]);
  await rightService.sweep();assert.equal((await api(exec(crash))).state,'UNKNOWN');assert.equal(calls.includes(crash.executionId),false);
  assert.equal((await op(crash,'reconcile')).state,'FAILED');
  const malformed=await prepare();resultMode='invalid';assert.equal((await api(exec(malformed))).state,'INVALID_RESULT');
  const explicit=await prepare();resultMode='notApplied';assert.equal((await api(exec(explicit))).state,'FAILED');
  const cancelledLate=await prepare();resultMode='hang';
  const running=api(exec(cancelledLate));
  for(let i=0;i<100&&!calls.includes(cancelledLate.executionId);i++)await sleep(5);
  assert.equal((await op(cancelledLate,'cancel')).state,'CANCEL_REQUESTED');
  assert.equal((await running).state,'UNKNOWN');assert.equal((await op(cancelledLate,'reconcile')).state,'SUCCEEDED');

  const revoked=await prepare();
  await a.execute("UPDATE role_grants SET revoked_at=UTC_TIMESTAMP(3) WHERE user_id=? AND permission_code='extension.execute'",[userId]);
  assert.equal((await exec(revoked)).statusCode,403);assert.equal(calls.includes(revoked.executionId),false);
  await grants(userId,['extension.execute']);
  const fenced=await prepare();await leases.release(meeting,leaseOwner,epoch);
  epoch=(await leases.acquire(meeting,leaseOwner,120)).epoch;
  assert.equal((await api(exec(fenced),409)).code,'LEASE_FENCED');assert.equal(calls.includes(fenced.executionId),false);

  const paid=mount(mk(b,authB,manifest,true),authB),bill=proposal();
  const paidDraft=await propose(bill,paid);assert.equal(paidDraft.impact.maxCostMicros,'5');
  await decision(bill,paidDraft,paid);
  assert.equal((await api(exec(bill,paid),403)).code,'BUDGET_NOT_CONFIGURED');
  assert.equal(calls.includes(bill.executionId),false);
  await a.execute(`INSERT INTO budget_limits(tenant_id,period_start,period_end,limit_micros,enabled)
    VALUES(?,CURRENT_DATE()-INTERVAL 1 DAY,CURRENT_DATE()+INTERVAL 1 DAY,5,1)`,[tenant]);
  resultMode='hang';assert.equal((await api(exec(bill,paid))).state,'UNKNOWN');
  const [holds]=await a.execute(`SELECT b.status,d.provider,d.model FROM budget_reservations b JOIN budget_dispatch d USING(reservation_id)
    WHERE b.reservation_id=?`,[bill.executionId]);
  assert.deepEqual(holds,[{status:'REVIEW',provider:'fixture-supplier',model:'basic-run'}]);
  const blocked=proposal();await decision(blocked,await propose(blocked,paid),paid);
  assert.equal((await api(exec(blocked,paid),429)).code,'BUDGET_EXHAUSTED');assert.equal(calls.includes(blocked.executionId),false);

  const local=proposal('发送一份内部会议纪要供审阅',meetingTaskName),preview=await propose(local,internal);
  assert.match(preview.impact.description,/发送一份内部会议纪要供审阅/);
  assert.equal((await decision(local,preview,internalB)).state,'PREPARED');
  await Promise.all([api(exec(local,internal)),api(exec(local,internalB))]);
  const done=await status(local,internalB);assert.equal(done.state,'SUCCEEDED');
  const [notes]=await a.execute('SELECT kind,payload_json FROM meeting_events WHERE event_id=?',[local.executionId]);
  assert.deepEqual(notes,[{kind:'meeting.note',payload_json:{toolExecutionId:local.executionId,text:'待办：发送一份内部会议纪要供审阅'}}]);
  console.log('MySQL v26→v27: permission, digest, exactly-one local effect, cross-instance replays, fenced lease, timeout/restart, and external reconciliation passed.');
  await leases.renew(meeting,leaseOwner,epoch,120);
  const origin=await internalB.listen({host:'127.0.0.1',port:0});
  await new Promise((resolve,reject)=>{
    const project=fileURLToPath(new URL('Raccoon.SyncProbe/Raccoon.SyncProbe.csproj',import.meta.url));
    const process=spawn('dotnet',['run','--project',project,'--',origin,'--tools',meeting,leaseOwner,epoch],
      {stdio:['pipe','inherit','inherit'],signal:AbortSignal.timeout(55_000),windowsHide:true});
    process.once('error',reject);process.stdin.on('error',reject);
    process.once('exit',code=>code===0?resolve():reject(new Error('Desktop tool probe failed: '+code)));
    process.stdin.end(JSON.stringify({email,password:pw})+'\n');
  });
}finally{
  try{await Promise.all(apps.map(app=>app.close()));await Promise.all(pools.map(pool=>pool.end()));}
  finally{try{
    if(created)await root.query('DROP DATABASE ??',[database]);
    if(bootstrapCreated)await root.query("DROP USER ?@'127.0.0.1'",[bootstrapUser]);
  }finally{await root.end();}}
}
