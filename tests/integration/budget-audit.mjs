import assert from 'node:assert/strict';
import {createHash,createHmac,randomBytes,randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {setTimeout as sleep} from 'node:timers/promises';
import {gzipSync} from 'node:zlib';
import mysql from 'mysql2/promise';
import {billingAuditTag,billingAuditTarget,slsAuditReader} from '../../server/config/bailian-audit.ts';
import {AdminBudget} from '../../server/data/admin-budget.ts';
import {BudgetAuditWorker} from '../../server/data/budget-audit-worker.ts';
import {BudgetService} from '../../server/data/budget-service.ts';
import {MigrationRunner} from '../../server/data/migration-runner.ts';
import {MysqlMigrationConnection} from '../../server/data/mysql-migration-connection.ts';
import {migrations} from '../../server/data/migrations.ts';
import {assertSchemaCompatible} from '../../server/data/schema-compatibility.ts';
import {createApp} from '../../server/api/app.ts';
import {AuthService} from '../../server/authz/auth-service.ts';
import {registerAdminBudget} from '../../server/authz/admin-budget-routes.ts';

const port=Number(process.argv[2]),browser=process.argv[3]==='--browser',browserPort=Number(process.argv[4]);
const allowed=p=>Number.isInteger(p)&&p>=1024&&p<=65535;
if(!allowed(port)||browser&&!allowed(browserPort))throw new Error('Specify disposable loopback ports.');
const database='raccoon_baudit_'+randomBytes(6).toString('hex'),connection={host:'127.0.0.1',port,user:'root'};
const root=await mysql.createConnection(connection);
let created=false,pool,ui;
try{
  await root.query('CREATE DATABASE ??',[database]);created=true;
  pool=mysql.createPool({...connection,database,connectionLimit:8});
  const lock=await pool.getConnection();
  try{
    const runner=new MigrationRunner(new MysqlMigrationConnection(lock),database);
    await runner.apply(migrations.filter(m=>m.version<=19),true);
    assert.equal(await assertSchemaCompatible(pool),19);
    const manifest=migrations.filter(m=>m.version<=20);
    await runner.apply(manifest);
    assert.equal(await assertSchemaCompatible(pool),20);
    await runner.verify(manifest);
  }finally{lock.release();}
  const config={'billing.audit.enabled':true,'billing.audit.region':'cn-beijing','billing.audit.project':'audit-local','billing.audit.logstore':'model-audit',
    'billing.audit.runtimeRoleArn':'acs:ram::12345678:role/readonly-log','bailian.workspaceId':'ws-test'};
  let values=config;
  const org='metering-local',calls=[];
  await pool.execute(`INSERT INTO budget_limits(tenant_id,period_start,period_end,limit_micros) VALUES(?,CURRENT_DATE(),CURRENT_DATE(),3000)`,[org]);
  const budget=new BudgetService(pool,true,true,true),service=new AdminBudget(pool,true,true);
  const make=async(workspace='ws-test')=>{
    const id=(await budget.reserve(org,undefined,100n,randomUUID(),60)).reservationId;
    await budget.markForReview(id,org,{provider:'bailian',model:'qwen-test',auditWorkspace:workspace});
    await pool.execute('UPDATE budget_dispatch SET dispatched_at=CURRENT_TIMESTAMP(3)-INTERVAL 6 MINUTE WHERE reservation_id=?',[id]);
    await pool.execute('UPDATE budget_audit_probes SET next_attempt_at=UTC_TIMESTAMP(3)-INTERVAL 1 SECOND WHERE reservation_id=?',[id]);
    return id;
  };
  const id=await make(),other=await make('ws-other');
  const creds={accessKeyId:'synthetic-id',accessKeySecret:'synthetic-signature-key',stsToken:'synthetic-sts',expires:Date.now()+300000};
  let scenario='incomplete';
  let active=id;
  let onLookup;
  const reader=slsAuditReader(async(role)=>{assert.equal(role,'readonly-log');return creds;},async(url,init)=>{
    assert.equal(url,'https://audit-local.cn-beijing.log.aliyuncs.com/logstores/model-audit/logs');
    assert.equal(init.redirect,'error');assert.equal(init.method,'POST');
    const body=JSON.parse(init.body),h=new Headers(init.headers);
    const md5=createHash('md5').update(init.body).digest('hex').toUpperCase();assert.equal(h.get('content-md5'),md5);
    const expected=['POST',md5,'application/json',h.get('date'),'x-acs-security-token:synthetic-sts','x-log-apiversion:0.6.0',
      'x-log-bodyrawsize:'+Buffer.byteLength(init.body),'x-log-signaturemethod:hmac-sha1','/logstores/model-audit/logs'].join('\n');
    assert.equal(h.get('authorization'),'LOG synthetic-id:'+createHmac('sha1',creds.accessKeySecret).update(expected).digest('base64'));
    assert.ok(body.query.includes(billingAuditTag(active)));
    assert.ok(body.query.includes('workspace_id: "ws-test"'));
    assert.doesNotMatch(body.query,/select \*|prompt|response/i);
    calls.push(active);
    await onLookup?.();
    const row={request_id:'supplier-request-'+active,model:'qwen-test',source:'model',workspace_id:scenario==='wrong-workspace'?'ws-other':'ws-test',
      status_code:'200',trace_tag:billingAuditTag(active),started_ms:(body.from+120)*1000,input_units:'6',output_units:'4',total_units:'10',
      amount_micros:'99999',prompt:'this field must not be persisted'};
    const reply={meta:{progress:scenario==='incomplete'?'Incomplete':'Complete'},data:scenario==='duplicate'?[row,row]:[row]};
    return scenario==='ok'?new Response(gzipSync(JSON.stringify(reply)),{headers:{'x-log-compresstype':'gzip'}}):Response.json(reply);
  });
  const worker=new BudgetAuditWorker(pool,async()=>values,reader),stop=new AbortController().signal;
  const schedule=()=>pool.execute('UPDATE budget_audit_probes SET next_attempt_at=UTC_TIMESTAMP(3)-INTERVAL 1 SECOND WHERE reservation_id=?',[active]);
  const result=async(id=active)=>(await pool.execute('SELECT status,attempts,provider_request_id FROM budget_audit_probes WHERE reservation_id=?',[id]))[0][0];
  await assert.rejects(reader(billingAuditTarget(config),{reservationId:"unsafe' OR *",workspace:'ws-test',model:'qwen-test',dispatched:2000},stop),
    {code:'BILLING_AUDIT_SOURCE_UNAVAILABLE'});
  values={...config,'billing.audit.enabled':false};assert.equal(await worker.runOne(stop),false);assert.equal(calls.length,0);
  values=config;
  for(scenario of ['incomplete','wrong-workspace','duplicate']){
    await schedule();assert.equal(await worker.runOne(stop),true);assert.equal((await result()).status,'PENDING');
  }
  assert.equal((await result()).attempts,3);
  scenario='ok';
  let unhold;
  const entered=Promise.withResolvers();
  onLookup=()=>new Promise(resolve=>{unhold=resolve;entered.resolve();});
  await schedule();const lookup=worker.runOne(stop);await entered.promise;
  assert.equal(await new BudgetAuditWorker(pool,async()=>values,reader).runOne(stop),false);
  unhold();await lookup;onLookup=undefined;
  assert.equal(calls.length,4);assert.equal((await result()).status,'OBSERVED');assert.equal((await result(other)).attempts,0);
  const view=await service.overview(org,true),redacted=await service.overview(org,false);
  assert.deepEqual(view.reviews.find(r=>r.reservationId===id).auditUsage,{state:'OBSERVED',inputUnits:'6',outputUnits:'4'});
  assert.equal(view.reviews.find(r=>r.reservationId===id).providerRequestId,'supplier-request-'+id);
  assert.equal(redacted.reviews.find(r=>r.reservationId===id).providerRequestId,undefined);
  assert.equal(view.reviewMicros,'200');assert.equal(view.settledMicros,'0');assert.equal(view.usage.length,0);
  assert.doesNotMatch(JSON.stringify(view),/99999|this field must not be persisted/);
  await budget.settle(org,{reservationId:id,provider:'bailian',model:'qwen-test',inputUnits:6n,outputUnits:4n,amountMicros:12n,idempotencyKey:'normal-meter'});
  assert.equal((await service.overview(org)).settledMicros,'12');
  active=await make();
  onLookup=()=>budget.settle(org,{reservationId:active,provider:'bailian',model:'qwen-test',inputUnits:1n,outputUnits:0n,
    amountMicros:3n,idempotencyKey:'settle-during-probe'});
  assert.equal(await worker.runOne(stop),true);assert.equal((await result()).status,'CLOSED');onLookup=undefined;
  active=await make();
  await pool.execute(`UPDATE budget_audit_probes SET attempts=8,lease_token=?,lease_until=UTC_TIMESTAMP(3)-INTERVAL 1 SECOND
    WHERE reservation_id=?`,[randomUUID(),active]);
  scenario='incomplete';await worker.runOne(stop);assert.equal((await result()).status,'EXHAUSTED');
  assert.equal((await service.overview(org)).reviewMicros,'200');
  if(browser){
    active=await make();scenario='ok';await worker.runOne(stop);
    await pool.execute('UPDATE budget_reservations SET expires_at=CURRENT_TIMESTAMP(3)-INTERVAL 1 SECOND WHERE reservation_id=?',[active]);
    const auth=new AuthService(pool,true),account=await auth.createUser('audit-usage@raccoon.test','Only-Loopback-Usage-2026!',org,randomUUID());
    for(const permission of ['admin.console.enter','budget.read','budget.reconcile'])await pool.execute(`INSERT INTO role_grants
      (grant_id,user_id,permission_code,scope_type,scope_id,granted_by) VALUES(?,?,?,'SYSTEM','SYSTEM',?)`,[randomUUID(),account,permission,account]);
    ui=createApp(async()=>true,auth);registerAdminBudget(ui,service);
    const dir=new URL('../../admin-web/dist/',import.meta.url),done=new AbortController();
    ui.get('/',async(_,reply)=>reply.type('text/html').send(await readFile(new URL('index.html',dir))));
    ui.get('/assets/:file',async(r,reply)=>{
      if(!/^[a-z0-9_-]+\.(js|css|svg)$/i.test(r.params.file))return reply.code(404).send();
      return reply.type(r.params.file.endsWith('.js')?'application/javascript':r.params.file.endsWith('.css')?'text/css':'image/svg+xml')
        .send(await readFile(new URL('assets/'+r.params.file,dir)));
    });
    ui.post('/smoke-finished',async(_,reply)=>{setTimeout(()=>done.abort(),100);return reply.code(204).send();});
    console.log('Local provider audit fixture: '+await ui.listen({host:'127.0.0.1',port:browserPort}));
    await sleep(180000,undefined,{signal:done.signal}).catch(()=>{});
  }
  console.log('Provider audit MySQL: v19→v20, signed SLS protocol, exact matching, durable retries, lease recovery, and no inferred settlement passed.');
}finally{
  await ui?.close();await pool?.end();
  try{if(created)await root.query('DROP DATABASE ??',[database]);}finally{await root.end();}
}
