import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {setTimeout as sleep} from 'node:timers/promises';
import mysql from 'mysql2/promise';
import {createApp} from '../../server/api/app.ts';
import {AuthService} from '../../server/authz/auth-service.ts';
import {registerAdminBudget} from '../../server/authz/admin-budget-routes.ts';
import {AdminBudget} from '../../server/data/admin-budget.ts';
import {BudgetService} from '../../server/data/budget-service.ts';
import {MigrationRunner} from '../../server/data/migration-runner.ts';
import {MysqlMigrationConnection} from '../../server/data/mysql-migration-connection.ts';
import {migrations} from '../../server/data/migrations.ts';
import {assertSchemaCompatible} from '../../server/data/schema-compatibility.ts';
import {seedPermissionCatalog} from '../../server/data/permission-seed.ts';

const port=Number(process.argv[2]),browser=process.argv[3]==='--browser',browserPort=Number(process.argv[4]);
const allowed=p=>Number.isInteger(p)&&p>=1024&&p<=65535;
if(!allowed(port)||browser&&!allowed(browserPort))throw new Error('Specify disposable loopback ports.');
const database='raccoon_budget_'+randomBytes(6).toString('hex'),connection={host:'127.0.0.1',port,user:'root'};
const root=await mysql.createConnection(connection);
let created=false,pool,app,ui;
try{
  await root.query('CREATE DATABASE ??',[database]);created=true;
  pool=mysql.createPool({...connection,database,connectionLimit:8});
  const lock=await pool.getConnection();
  try{
    const runner=new MigrationRunner(new MysqlMigrationConnection(lock),database);
    await runner.apply(migrations.filter(m=>m.version<=17),true);
    assert.equal(await assertSchemaCompatible(pool),17);
    await runner.apply(migrations.filter(m=>m.version<=18));
    assert.equal(await assertSchemaCompatible(pool),18);
    await runner.verify(migrations.filter(m=>m.version<=18));
  }finally{lock.release();}
  await seedPermissionCatalog(pool);
  const password=browser?'Only-Loopback-Budget-User-2026!':randomBytes(24).toString('hex'),tenant='budget-local';
  const auth=new AuthService(pool,true);
  let ops=new AdminBudget(pool),budget=new BudgetService(pool,true);
  async function account(name,codes,scope='SYSTEM'){
    const email=name+'@raccoon.test',id=await auth.createUser(email,password,tenant,randomUUID());
    for(const code of ['admin.console.enter',...codes]){
      const type=code==='budget.read'?scope:'SYSTEM';
      await pool.execute(`INSERT INTO role_grants(grant_id,user_id,permission_code,scope_type,scope_id,granted_by) VALUES(?,?,?,?,?,?)`,
        [randomUUID(),id,code,type,type==='SYSTEM'?'SYSTEM':tenant,id]);
    }
    return {id,token:(await auth.login(email,password)).accessToken};
  }
  const reader=await account('viewer',['budget.read']),tenantReader=await account('tenantviewer',['budget.read'],'TENANT');
  const admin=await account('budget',['budget.read','budget.update','budget.reconcile','budget.correct','budget.export']);
  const reviewer=await account('reviewer',['budget.read','budget.correct','budget.export']);
  const setup=()=>{const app=createApp(async()=>true,auth);registerAdminBudget(app,ops);return app;};
  app=setup();
  const req=(method,sub,actor=admin,payload,org=tenant)=>app.inject({method,url:`/v1/admin/budget/${org}${sub}`,
    headers:{authorization:'Bearer '+actor.token},...(payload?{payload}:{})});
  const get=async(actor=admin)=>(await req('GET','',actor)).json();
  const {date}=await get(),end='2099-12-31';
  const period={periodStart:date,periodEnd:end,limitMicros:'9007199254740993',enabled:true,expectedVersion:null};
  assert.equal((await req('GET','',tenantReader)).statusCode,403);
  assert.equal((await req('PUT','/periods',reader,period)).statusCode,403);
  assert.equal((await req('PUT','/periods',admin,{...period,limitMicros:Number(period.limitMicros)})).statusCode,400);
  assert.equal((await req('PUT','/periods',admin,{...period,periodStart:'2026-02-31'})).statusCode,400);
  const [first,second]=await Promise.all([req('PUT','/periods',admin,period),req('PUT','/periods',admin,period)]);
  assert.deepEqual([first.statusCode,second.statusCode].sort(),[200,409]);
  assert.equal((await get()).activePeriod.limitMicros,'9007199254740993');
  assert.equal((await get()).availableMicros,'9007199254740993');
  assert.equal((await req('PUT','/periods',admin,{...period,periodStart:'2000-01-01'})).json().code,'BUDGET_PERIOD_OVERLAP');
  assert.equal((await req('PUT','/periods',admin,{...period,expectedVersion:'1',limitMicros:'10000000'})).json().version,'2');
  assert.equal((await req('PUT','/periods',admin,{...period,expectedVersion:'1'})).statusCode,409);
  const held=async(name,amount,dispatch)=>{
    const h=await budget.reserve(tenant,undefined,amount,name,60);
    if(dispatch)await budget.markForReview(h.reservationId,tenant,dispatch);
    return h.reservationId;
  };
  const model={provider:'bailian',model:'qwen-test'},audio={provider:'bailian',model:'fun-asr-realtime',providerRequestId:'synthetic-asr-task'};
  const expired=await held('before-dispatch',300000n),charged=await held('unknown-charge',3000000n,model),
    free=await held('known-no-charge',1000000n,audio),unknown=await held('remain-unknown',500000n,model),
    fresh=await held('still-running',500000n,model),late=await held('late-usage',1000000n,model);
  const evidence=(reservationId,extra={})=>({reservationId,...model,receiptRef:'receipt-'+reservationId,outcome:'CHARGED',
    amountMicros:'3300000',inputUnits:'3',outputUnits:'4',...extra});
  assert.equal((await req('POST','/reviews',admin,evidence(charged))).json().code,'BUDGET_REVIEW_NOT_READY');
  await pool.query('UPDATE budget_reservations SET expires_at=CURRENT_TIMESTAMP(3)-INTERVAL 1 SECOND WHERE reservation_id IN (?)',[[expired,charged,free,unknown,late]]);
  await pool.query('UPDATE budget_dispatch SET dispatched_at=CURRENT_TIMESTAMP(3)-INTERVAL 6 MINUTE WHERE reservation_id IN (?)',[[charged,free,unknown,late]]);
  assert.equal((await get()).reviewMicros,'6000000');
  assert.equal((await get()).reservedMicros,'0');
  await assert.rejects(budget.reserve(tenant,undefined,4000001n,'over-held'),{code:'BUDGET_EXHAUSTED'});
  assert.equal(await ops.runBatch(),1);
  const [unreleased]=await pool.execute('SELECT status FROM budget_reservations WHERE reservation_id=?',[unknown]);
  assert.equal(unreleased[0].status,'REVIEW');
  assert.equal((await req('POST','/reviews',reader,evidence(charged))).statusCode,403);
  assert.equal((await req('POST','/reviews',admin,evidence(charged),'wrong-tenant')).statusCode,404);
  assert.equal((await req('POST','/reviews',admin,evidence(expired))).statusCode,409);
  assert.equal((await req('POST','/reviews',admin,evidence(fresh))).statusCode,409);
  assert.equal((await req('POST','/reviews',admin,evidence(charged,{model:'wrong'}))).json().code,'BILLING_TARGET_MISMATCH');
  const noCharge=evidence(free,{provider:audio.provider,model:audio.model,receiptRef:audio.providerRequestId,
    outcome:'NOT_CHARGED',amountMicros:'0',inputUnits:'0',outputUnits:'0'});
  assert.equal((await req('POST','/reviews',admin,{...noCharge,receiptRef:'other-receipt'})).json().code,'BILLING_TARGET_MISMATCH');
  assert.equal((await req('POST','/reviews',admin,{...noCharge,amountMicros:'1'})).statusCode,400);
  const readOnly=await get(reader),operator=await get();
  assert.equal(readOnly.reviews.find(r=>r.reservationId===free).providerRequestId,undefined);
  assert.equal(operator.reviews.find(r=>r.reservationId===free).providerRequestId,audio.providerRequestId);
  assert.equal((await req('POST','/reviews',admin,noCharge)).json().status,'PENDING');
  assert.equal((await req('POST','/reviews',admin,evidence(charged))).json().status,'PENDING');
  assert.equal((await req('POST','/reviews',admin,evidence(unknown,{receiptRef:evidence(charged).receiptRef}))).json().code,'BUDGET_EVIDENCE_CONFLICT');
  assert.equal((await req('POST','/reviews',admin,evidence(charged,{amountMicros:'42'}))).statusCode,409);
  assert.equal((await req('POST','/reviews',admin,evidence(late))).statusCode,200);
  const measured={reservationId:late,...model,inputUnits:2n,outputUnits:3n,amountMicros:700000n,idempotencyKey:'late-actual'};
  await Promise.all([budget.settle(tenant,measured),budget.settle(tenant,measured)]);
  await assert.rejects(budget.settle(tenant,{...measured,amountMicros:1n}),{code:'IDEMPOTENCY_CONFLICT'});
  const counts=await Promise.all([ops.runBatch(),new AdminBudget(pool).runBatch()]);assert.equal(counts.reduce((a,b)=>a+b,0),3);
  const after=await get();
  assert.equal(after.reviewMicros,'3600000');assert.equal(after.settledMicros,'4000000');assert.equal(after.availableMicros,'2400000');
  assert.equal(after.usage.length,2);assert.equal(after.usage.find(x=>x.amountMicros==='3300000').status,'OVERAGE');
  assert.equal((await req('POST','/reviews',admin,evidence(late))).json().status,'CONFLICT');
  assert.equal((await req('POST','/reviews',admin,noCharge)).json().status,'APPLIED');
  assert.equal(await ops.runBatch(),0);
  assert.equal((await req('POST','/export',reader,{start:date,end:date})).statusCode,403);
  const exported=await req('POST','/export',admin,{start:date,end:date});
  assert.equal(exported.statusCode,200,exported.body);assert.match(exported.headers['content-disposition'],/attachment/);
  assert.equal(exported.json().entries.length,2);
  assert.doesNotMatch(exported.body,/receipt_hash|idempotency|reservationId|meetingId|synthetic-asr-task/);
  const [audit]=await pool.execute("SELECT action_code,details_json FROM audit_log WHERE action_code LIKE 'budget.%'");
  assert.equal(audit.filter(r=>r.action_code==='budget.review.apply').length,2);
  assert.equal(audit.filter(r=>r.action_code==='budget.review.conflict').length,1);
  assert.doesNotMatch(JSON.stringify(audit),/synthetic-asr-task|receipt-/);
  const lateAfterRelease={reservationId:free,provider:audio.provider,model:audio.model,inputUnits:10n,outputUnits:0n,amountMicros:500000n,
    idempotencyKey:'late-after-no-charge'};
  await assert.rejects(budget.settle(tenant,lateAfterRelease),{code:'BUDGET_USAGE_DISPUTED'});
  await assert.rejects(budget.settle(tenant,{...lateAfterRelease,amountMicros:400000n}),{code:'BUDGET_USAGE_DISPUTED'});
  const disputed=await get();
  assert.equal(disputed.reviewMicros,'4100000');assert.equal(disputed.settledMicros,'4000000');
  assert.equal(disputed.conflicts.find(x=>x.reservationId===free).state,'DISPUTED');
  await assert.rejects(budget.reserve(tenant,undefined,1900001n,'over-disputed'),{code:'BUDGET_EXHAUSTED'});
  const [events]=await pool.execute("SELECT COUNT(*) n FROM audit_log WHERE action_code='budget.review.dispute' AND resource_id=?",[free]);
  assert.equal(events[0].n,1);
  await pool.execute("UPDATE role_grants SET revoked_at=UTC_TIMESTAMP(3) WHERE user_id=? AND permission_code='budget.update'",[admin.id]);
  await assert.rejects(ops.putPeriod(admin.id,tenant,{...period,expectedVersion:'2'}),{code:'PERMISSION_DENIED'});

  // Upgrade the populated v18 database: old receipts and the existing live ledger stay authoritative.
  await app.close();app=undefined;
  const next=await pool.getConnection();
  try{
    const runner=new MigrationRunner(new MysqlMigrationConnection(next),database);
    await runner.apply(migrations.filter(m=>m.version<=19));
    assert.equal(await assertSchemaCompatible(pool),19);
    await runner.verify(migrations.filter(m=>m.version<=19));
  }finally{next.release();}
  ops=new AdminBudget(pool,true);budget=new BudgetService(pool,true,true);app=setup();
  assert.equal((await get()).conflicts.find(x=>x.reservationId===late).canCorrect,false);
  assert.equal((await get(reader)).conflicts.find(x=>x.reservationId===late).canCorrect,false);
  assert.equal((await get(reviewer)).conflicts.find(x=>x.reservationId===late).canCorrect,true);
  const yesterday=new Date(Date.parse(date+'T00:00:00Z')-86400000).toISOString().slice(0,10);
  await pool.execute('UPDATE usage_ledger SET created_at=? WHERE reservation_id=?',[yesterday+' 12:00:00',late]);
  const change={reservationId:late,commandId:randomUUID(),expectedState:'CONFLICT',expectedBookedMicros:'700000',expectedHeldMicros:'2600000',
    correctedMicros:'200000',receiptRef:'supplier-adjustment-previous-period',reason:'VERIFIED_STATEMENT'};
  assert.equal((await req('POST','/corrections',reader,change)).statusCode,403);
  assert.equal((await req('POST','/corrections',admin,change)).json().code,'BUDGET_CORRECTION_REVIEWER_REQUIRED');
  assert.equal((await req('POST','/corrections',reviewer,change,'other-tenant')).statusCode,404);
  assert.equal((await req('POST','/corrections',reviewer,{...change,expectedHeldMicros:'1'})).statusCode,409);
  assert.equal((await req('POST','/corrections',reviewer,{...change,receiptRef:evidence(charged).receiptRef})).json().code,'BUDGET_EVIDENCE_CONFLICT');
  const [win,replay]=await Promise.all([req('POST','/corrections',reviewer,change),req('POST','/corrections',reviewer,change)]);
  assert.equal(win.statusCode,200,win.body);assert.deepEqual(win.json(),replay.json());
  assert.equal(win.json().deltaMicros,'-500000');assert.equal(win.json().budgetDate,yesterday);
  assert.equal((await req('POST','/corrections',reviewer,{...change,correctedMicros:'2'})).statusCode,409);
  const removed=await get();
  assert.equal(removed.reviewMicros,'1500000');assert.equal(removed.settledMicros,'3300000');assert.equal(removed.availableMicros,'5200000');
  const oldExport=(await req('POST','/export',reviewer,{start:yesterday,end:yesterday})).json();
  assert.equal(oldExport.entries[0].amountMicros,'700000');assert.equal(oldExport.corrections[0].deltaMicros,'-500000');
  assert.doesNotMatch(JSON.stringify(oldExport),/supplier-adjustment|receipt_hash|reservationId/);
  assert.equal((await req('POST','/reviews',admin,evidence(unknown,{receiptRef:change.receiptRef}))).json().code,'BUDGET_EVIDENCE_CONFLICT');
  const [original]=await pool.execute('SELECT amount_micros FROM usage_ledger WHERE reservation_id=?',[late]);assert.equal(original[0].amount_micros,700000);
  if(!browser){
    const topup={...change,commandId:randomUUID(),reservationId:free,expectedState:'DISPUTED',expectedBookedMicros:'0',expectedHeldMicros:'500000',
      correctedMicros:'600000',receiptRef:'supplier-new-charge'};
    const result=await req('POST','/corrections',reviewer,topup);
    assert.equal(result.statusCode,200,result.body);assert.equal(result.json().deltaMicros,'600000');assert.equal(result.json().budgetDate,date);
    const corrected=await get();
    assert.equal(corrected.reviewMicros,'1000000');assert.equal(corrected.settledMicros,'3900000');assert.equal(corrected.availableMicros,'5100000');
    assert.equal(corrected.conflicts.length,0);
    await assert.rejects(budget.reserve(tenant,undefined,5100001n,'post-correction-over'),{code:'BUDGET_EXHAUSTED'});
    await budget.settle(tenant,lateAfterRelease);assert.equal((await get()).conflicts.length,0);
    const [adjustments]=await pool.query("SELECT COUNT(*) n FROM audit_log WHERE action_code='budget.review.correct'");
    assert.equal(adjustments[0].n,2);
  }
  if(browser){
    await pool.execute("UPDATE role_grants SET revoked_at=NULL WHERE user_id=? AND permission_code='budget.update'",[admin.id]);
    ui=setup();const dir=new URL('../../admin-web/dist/',import.meta.url),done=new AbortController();
    ui.get('/',async(_,reply)=>reply.type('text/html').send(await readFile(new URL('index.html',dir))));
    ui.get('/assets/:file',async(r,reply)=>{
      if(!/^[a-z0-9_-]+\.(js|css|svg)$/i.test(r.params.file))return reply.code(404).send();
      return reply.type(r.params.file.endsWith('.js')?'application/javascript':r.params.file.endsWith('.css')?'text/css':'image/svg+xml')
        .send(await readFile(new URL('assets/'+r.params.file,dir)));
    });
    ui.post('/smoke-finished',async(_,reply)=>{setTimeout(()=>done.abort(),100);return reply.code(204).send();});
    console.log('Local budget fixture: '+await ui.listen({host:'127.0.0.1',port:browserPort}));
    await sleep(180000,undefined,{signal:done.signal}).catch(()=>{});
  }
  console.log('MySQL budget: v17→v18→v19, exact money, permissions, receipt dedupe, dispute race and immutable corrections passed.');
}finally{
  await ui?.close();await app?.close();await pool?.end();
  try{if(created)await root.query('DROP DATABASE ??',[database]);}finally{await root.end();}
}
