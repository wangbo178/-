import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import mysql from 'mysql2/promise';
import {createApp} from '../../server/api/app.ts';
import {AuthService} from '../../server/authz/auth-service.ts';
import {MysqlAsrAccess} from '../../server/asr/access.ts';
import {AnalysisLeases} from '../../server/data/analysis-leases.ts';
import {BudgetService} from '../../server/data/budget-service.ts';
import {EventCommitter} from '../../server/data/event-committer.ts';
import {MeetingRecords} from '../../server/data/meeting-records.ts';
import {MigrationRunner} from '../../server/data/migration-runner.ts';
import {migrations} from '../../server/data/migrations.ts';
import {MysqlMigrationConnection} from '../../server/data/mysql-migration-connection.ts';
import {assertSchemaCompatible} from '../../server/data/schema-compatibility.ts';
import {SummaryJobs} from '../../server/data/summary-jobs.ts';
import {SummaryWorker,summaryProvider} from '../../server/model/summary-worker.ts';

const port=Number(process.argv[2]);
if(!Number.isInteger(port)||port<1024||port>65535)throw new Error('Provide a disposable local MySQL port.');
const options={host:'127.0.0.1',port,user:'root'},database='raccoon_lifecycle_'+randomBytes(6).toString('hex');
const root=await mysql.createConnection(options);
let created=false,pool,app;
try{
  await root.query('CREATE DATABASE ??',[database]);created=true;
  pool=mysql.createPool({...options,database,connectionLimit:5});
  const conn=await pool.getConnection();
  try{
    const runner=new MigrationRunner(new MysqlMigrationConnection(conn),database);
    await runner.apply(migrations.filter(m=>m.version<=6));
    assert.equal(await assertSchemaCompatible(pool),6);
    await runner.apply(migrations.filter(m=>m.version<=7));
    assert.equal(await assertSchemaCompatible(pool),7);
    await runner.verify(migrations.filter(m=>m.version<=7));
  }finally{conn.release();}
  const auth=new AuthService(pool),events=new EventCommitter(pool),meetings=new MeetingRecords(pool,true);
  const jobs=new SummaryJobs(pool),leases=new AnalysisLeases(pool),budget=new BudgetService(pool);
  app=createApp(async()=>true,auth,events,undefined,undefined,meetings,jobs);
  const secret=randomBytes(24).toString('hex');
  const login=async email=>{
    const id=await auth.createUser(email,secret,'lifecycle-tenant',randomUUID());
    for(const code of ['meeting.read','meeting.event.write'])
      await pool.execute(`INSERT INTO role_grants(grant_id,user_id,permission_code,scope_type,scope_id,granted_by)
        VALUES(?,?,?,'SELF',?,?)`,[randomUUID(),id,code,id,id]);
    const issued=await auth.login(email,secret);
    return {authorization:'Bearer '+issued.accessToken};
  };
  const own=await login('owner@raccoon.test'),foreign=await login('other@raccoon.test');
  const call=(method,url,payload,headers=own)=>app.inject({method,url,headers,...(payload===undefined?{}:{payload})});
  const base='/v1/meetings';
  const res=await call('POST',base,{title:'测试 <tag>',commandId:randomUUID(),consentVersion:'cloud-event-storage-v1'});
  assert.equal(res.statusCode,200,res.body);
  const {meetingId,rowVersion,lifecycleAvailable}=res.json();
  assert.equal(lifecycleAvailable,true);
  const url=base+'/'+meetingId, producerId=randomUUID(),device=randomUUID(),segment=randomUUID();
  const access=new MysqlAsrAccess(pool,pool),principal=await auth.authenticate(own.authorization.slice(7));
  const generation=await access.generation(principal,meetingId);
  const lease=await leases.acquire(meetingId,device);
  const request=version=>({commandId:randomUUID(),expectedRowVersion:version});
  const pause=request(rowVersion);
  assert.equal((await call('POST',url+':pause',pause,foreign)).statusCode,404);
  const paused=await call('POST',url+':pause',pause);
  assert.equal(paused.statusCode,200,paused.body);
  assert.equal(paused.json().status,'PAUSED');
  await assert.rejects(access.generation(principal,meetingId),{code:'MEETING_NOT_ACTIVE'});
  assert.deepEqual((await call('POST',url+':pause',pause)).json(),paused.json());
  await assert.rejects(leases.assertOwner(meetingId,device,lease.epoch),{code:'LEASE_FENCED'});
  const batch=(producerSeq,kind,payload)=>{
    const eventId=randomUUID();
    return {batchId:eventId,events:[{eventId,meetingId,producerId,producerEpoch:'1',producerSeq,kind,payload}]};
  };
  const initial=batch('1','transcript.final',{segment_id:segment,revision:1,source:'local_mic',start_ms:0,end_ms:100,text:'过期字幕'});
  const updated=batch('2','transcript.revision',{...initial.events[0].payload,revision:2,text:'修订字幕 '+ '云'.repeat(2400)});
  assert.equal((await call('POST',url+'/events:append',initial)).json().code,'MEETING_PAUSED');
  assert.equal((await call('POST',url+':resume',request(rowVersion))).json().code,'MEETING_VERSION_CONFLICT');
  assert.equal((await call('POST',url+':resume',request(paused.json().rowVersion))).json().status,'ACTIVE');
  assert.notEqual(await access.generation(principal,meetingId),generation);
  const newLease=await leases.acquire(meetingId,device);
  assert.ok(BigInt(newLease.epoch)>BigInt(lease.epoch));
  for(const payload of [initial,updated,batch('3','meeting.note',{text:'记下风险'})]){
    const r=await call('POST',url+'/events:append',payload);
    assert.equal(r.statusCode,200,r.body);
  }
  const version=async()=>(await call('GET',url+'/events')).json().rowVersion;
  await pool.query(`INSERT INTO budget_limits(tenant_id,period_start,period_end,limit_micros)
    VALUES ('lifecycle-tenant',CURRENT_DATE(),CURRENT_DATE(),1000000)`);
  const end=request(await version());
  const [first,replay]=await Promise.all([call('POST',url+':end',end),call('POST',url+':end',end)]);
  assert.equal(first.statusCode,200,first.body);
  assert.deepEqual(replay.json(),first.json());
  assert.equal(first.json().status,'FINALIZING');
  assert.equal((await call('GET',url+'/summary',undefined,foreign)).statusCode,404);
  await assert.rejects(leases.assertOwner(meetingId,device,newLease.epoch),{code:'LEASE_FENCED'});
  assert.equal((await call('POST',url+'/events:append',updated)).statusCode,200);
  assert.equal((await call('POST',url+'/events:append',batch('4','meeting.note',{text:'迟到的备注'}))).json().code,'MEETING_CLOSED');
  const stale=await jobs.claim();
  assert.equal(stale.snapshotSeq,first.json().eventSeq);
  assert.equal((await jobs.claim()),undefined);
  await pool.execute('UPDATE summary_jobs SET lease_until=UTC_TIMESTAMP(3) WHERE meeting_id=?',[meetingId]);
  const stop=new AbortController(),seen=[];
  let rejectSecond=true;
  const worker=new SummaryWorker(jobs,summaryProvider({
    budget,profile:async()=>({model:'qwen-test',workspace:'test',url:'http://127.0.0.1',inputRate:1000000n,outputRate:1000000n}),
    key:async()=>'synthetic-only',
    fetch:async(_url,init)=>{
      const {messages}=JSON.parse(init.body),content=messages[1].content;
      assert.ok(Buffer.byteLength(JSON.stringify(messages))+512<=6000);
      assert.doesNotMatch(content,/过期字幕|迟到的备注/);
      seen.push(content);
      const lines=JSON.parse(content.slice(content.indexOf('\n')+1));
      const ref=lines[0].ref??lines[0].overview[0].refs[0];
      const invalid=rejectSecond&&seen.length===2;
      const result={overview:[{text:'会议概览',refs:[invalid?'9999':ref]}],actions:[{text:'跟进风险',refs:[ref]}],decisions:[],questions:[]};
      const output=[
        {choices:[{index:0,delta:{content:JSON.stringify(result)}}]},
        {choices:[{index:0,delta:{},finish_reason:'stop'}]},
        {choices:[],usage:{prompt_tokens:120,completion_tokens:50,total_tokens:170}},
        '[DONE]'
      ].map(x=>'data: '+(typeof x==='string'?x:JSON.stringify(x))+'\n\n').join('');
      return new Response(output,{headers:{'content-type':'text/event-stream'}});
    }
  }));
  assert.equal(await worker.runOne(stop.signal),true);
  const failed=(await call('GET',url+'/summary')).json();
  assert.equal(failed.status,'FAILED');
  assert.equal(failed.errorCode,'SUMMARY_INVALID');
  assert.equal((await call('GET',url+'/events')).json().status,'FINALIZING');
  await assert.rejects(jobs.finish(stale,{error:new Error('old')}),{code:'SUMMARY_LEASE_LOST'});
  const retry=request(await version());
  assert.equal((await call('POST',url+':retry-summary',retry)).statusCode,200);
  assert.equal((await call('POST',url+':retry-summary',retry)).statusCode,200);
  rejectSecond=false;
  assert.equal(await worker.runOne(stop.signal),true);
  const archived=(await call('GET',url+'/summary')).json();
  assert.equal(archived.status,'SUCCEEDED');
  assert.equal(archived.snapshotSeq,first.json().eventSeq);
  assert.equal((await call('GET',url+'/events')).json().status,'ARCHIVED');
  assert.equal(seen.filter(s=>s===seen[0]).length,1,'successful checkpoint was reused');
  assert.equal(seen.filter(s=>s===seen[1]).length,2,'failed chunk was retried');
  const [ledger]=await pool.query('SELECT COUNT(*) AS calls,SUM(amount_micros) AS total FROM usage_ledger');
  assert.equal(ledger[0].calls,seen.length);
  assert.equal(Number(ledger[0].total),seen.length*170);
  const preview={format:'markdown',sections:['actions']};
  assert.equal((await call('POST',url+'/summary/export-preview',preview,foreign)).statusCode,404);
  const markdown=(await call('POST',url+'/summary/export-preview',preview)).json().text;
  assert.match(markdown,/候选行动项/);
  assert.match(markdown,/\\<tag\\>/);
  assert.doesNotMatch(markdown,/会议概览|未决问题/);
  const json=(await call('POST',url+'/summary/export-preview',{...preview,format:'json'})).json().text;
  assert.deepEqual(Object.keys(JSON.parse(json)).sort(),['confirmedActions','snapshotSeq','suggestedActions','title']);
  console.log('Local MySQL: v6 → v7, pause/resume, idempotent ending, fencing, checkpoint retry, usage, authenticated export passed.');
}finally{
  try{await app?.close();await pool?.end();}
  finally{try{if(created)await root.query('DROP DATABASE ??',[database]);}finally{await root.end();}}
}
