import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomBytes,randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import mysql from 'mysql2/promise';
import {createApp} from '../../server/api/app.ts';
import {AuthService} from '../../server/authz/auth-service.ts';
import {EventCommitter} from '../../server/data/event-committer.ts';
import {MeetingRecords} from '../../server/data/meeting-records.ts';
import {MigrationRunner} from '../../server/data/migration-runner.ts';
import {MysqlMigrationConnection} from '../../server/data/mysql-migration-connection.ts';
import {migrations} from '../../server/data/migrations.ts';
import {AsrRelay} from '../../server/asr/relay.ts';
import {MysqlAsrTickets} from '../../server/asr/tickets.ts';
import {MysqlAsrAccess} from '../../server/asr/access.ts';
import {BudgetService} from '../../server/data/budget-service.ts';
import {AnalysisLeases} from '../../server/data/analysis-leases.ts';
import {ModelGateway} from '../../server/model/gateway.ts';
import {claimMeetingAnalysis} from '../../server/asr/access.ts';
import {Insights} from '../../server/data/insights.ts';

const port=Number(process.argv.slice(2).find(arg=>!arg.startsWith('--')));
if(!Number.isInteger(port)||port<1024||port>65535)throw new Error('Provide a disposable local MySQL port.');
const params={host:'127.0.0.1',port,user:'root'};
const database='raccoon_sync_test_'+randomBytes(6).toString('hex');
const root=await mysql.createConnection(params);
let created=false,pool,app,locks;
try{
  await root.query('CREATE DATABASE ??',[database]);created=true;
  pool=mysql.createPool({...params,database,connectionLimit:5});
  const sharedTickets=process.argv.includes('--v22'),projection=sharedTickets||process.argv.includes('--v21');
  const conn=await pool.getConnection();
  try{await new MigrationRunner(new MysqlMigrationConnection(conn),database).apply(migrations.filter(m=>m.version<=(sharedTickets?22:projection?21:12)),projection);}
  finally{conn.release();}
  const auth=new AuthService(pool),events=new EventCommitter(pool,false,projection),meetings=new MeetingRecords(pool);
  app=createApp(async()=>true,auth,events,undefined,undefined,meetings);
  const asr=process.argv.includes('--asr');
  const rebind=asr&&process.argv.includes('--rebind');
  const model=process.argv.includes('--model');
  const insight=process.argv.includes('--insight');
  const deep=process.argv.includes('--deep');
  if([asr,model,insight,deep].filter(Boolean).length>1)throw new Error('Choose one probe.');
  if(asr){
    locks=mysql.createPool({...params,database,connectionLimit:6,waitForConnections:false});
    const access=new MysqlAsrAccess(pool,locks);
    new AsrRelay({authenticate:token=>auth.authenticate(token),access,budget:new BudgetService(pool),
      ...(sharedTickets?{shared:{store:new MysqlAsrTickets(pool),identify:token=>auth.authenticateWithSession(token),
        authenticate:id=>auth.authenticateSession(id)}}:{}),
      profile:async()=>({model:'fun-asr-realtime',workspace:'local-test',url:'ws://127.0.0.1',secretId:'unused',secretVersion:1,rateMicros:330n}),
      provider:async()=> (_profile,onResult)=>{
        let resolve;
        const finished=new Promise(done=>{resolve=done;});
        return {ready:Promise.resolve(),finished,async send(pcm){
          assert.equal(pcm.length,3200);
          const result={utteranceId:'1',final:true,beginMs:0,endMs:60,text:'合成字幕'};
          onResult(result);onResult({...result,text:'合成字幕最终修订'});
        },async finish(){resolve({durationSeconds:1});},close(){resolve({durationSeconds:null});}};
      }}).register(app);
    await pool.query(`INSERT INTO budget_limits(tenant_id,period_start,period_end,limit_micros)
      VALUES ('sync-tenant',CURRENT_DATE(),CURRENT_DATE(),100000)`);
  }
  if(model||insight||deep){
    locks=mysql.createPool({...params,database,connectionLimit:6,waitForConnections:false});
    const access=new MysqlAsrAccess(pool,locks);
    const store=new Insights(pool,undefined,false,projection);
    new ModelGateway({auth:token=>auth.authenticate(token),check:(p,meeting)=>access.check(p,meeting),
      leases:new AnalysisLeases(pool),claim:(meeting,lane,user)=>claimMeetingAnalysis(locks,meeting,lane,user),budget:new BudgetService(pool),
      sources:(meeting,refs)=>store.load(meeting,refs),
      receipt:(p,request,draft,sources)=>store.receipt(p,request,draft,sources),
      publish:(p,meeting,input)=>store.publish(p,meeting,input),
      confirm:(p,meeting,kind,input)=>store.confirm(p,meeting,kind,input),
      profile:async()=>({releaseId:'test',model:'qwen-plus',workspace:'local-test',url:'http://127.0.0.1',secretId:'unused',
        secretVersion:1,inputRate:1000000n,outputRate:2000000n}),
      key:async()=> 'synthetic-test-key',
      fetch:async(_url,init)=>{
        const body=JSON.parse(init.body);
        const content=body.messages.at(-1).content;
        const {segments,focus}=JSON.parse(content.slice(content.lastIndexOf('\n')+1)),source=segments[0];
        if(insight||deep)assert.match(source.text,/风险/);
        if(deep)assert.match(focus,/比较方案/);
        const refs=[{id:source.id,revision:source.revision}];
        const draft=JSON.stringify(deep?{kind:'deep',text:'候选方案待确认。',refs,items:[
          {kind:'decision',text:'选择一个方案。',refs,alternatives:['方案 A','方案 B']},
          {kind:'action',text:'整理反馈。',refs,ownerText:null,dueText:null},
          {kind:'action',text:'核对时间。',refs,ownerText:null,dueText:null}
        ]}:{...insight&&{kind:'risk'},text:insight?'请确认日期。':'明天汇总。',refs});
        const frames=[{choices:[{index:0,delta:{content:draft},finish_reason:null}]},
          {choices:[{index:0,delta:{},finish_reason:'stop'}]},
          {choices:[],usage:{prompt_tokens:100,completion_tokens:50,total_tokens:150}}];
        return new Response(frames.map(frame=>'data: '+JSON.stringify(frame)+'\n\n').join('')+'data: [DONE]\n\n',
          {headers:{'content-type':'text/event-stream'}});
      }}).register(app);
    await pool.query(`INSERT INTO budget_limits(tenant_id,period_start,period_end,limit_micros)
      VALUES ('sync-tenant',CURRENT_DATE(),CURRENT_DATE(),100000)`);
  }
  const email='desktop@raccoon.test',secret=randomBytes(24).toString('hex');
  const owner=await auth.createUser(email,secret,'sync-tenant',randomUUID());
  const other=await auth.createUser('other@raccoon.test',secret,'sync-tenant',randomUUID());
  for(const [user,codes] of [[owner,['meeting.read','meeting.event.write']],[other,['meeting.read']]]){
    for(const code of codes)await pool.execute(`INSERT INTO role_grants(grant_id,user_id,permission_code,scope_type,scope_id,granted_by)
      VALUES(?,?,?,'SELF',?,?)`,[randomUUID(),user,code,user,user]);
  }
  const origin=await app.listen({host:'127.0.0.1',port:0});
  const project=fileURLToPath(new URL('Raccoon.SyncProbe/Raccoon.SyncProbe.csproj',import.meta.url));
  await new Promise((resolve,reject)=>{
    const child=spawn('dotnet',['run','--project',project,'--',origin,
      ...(asr?(rebind?['--asr-rebind']:['--asr']):model?['--model']:insight||deep?[deep?'--deep':'--insight',fileURLToPath(new URL('../../',import.meta.url))]:[])],{
      stdio:['pipe','inherit','inherit'],windowsHide:true,signal:AbortSignal.timeout(40000)});
    child.stdin.on('error',reject);
    child.once('error',reject);child.once('exit',code=>code===0?resolve():reject(new Error('Sync probe failed: '+code)));
    child.stdin.end(JSON.stringify({email,password:secret})+'\n');
  });
  const [record]=await pool.query('SELECT meeting_id FROM meetings');
  assert.equal(record.length,1);
  if(asr){
    const [usage]=await pool.query(`SELECT COUNT(*) AS n,SUM(amount_micros) AS total FROM usage_ledger WHERE status='SETTLED'`);
    assert.equal(usage[0].n,2);assert.equal(Number(usage[0].total),660);
    const [consent]=await pool.query(`SELECT COUNT(*) AS n FROM audit_log WHERE action_code='asr.consent'`);assert.equal(consent[0].n,2);
    const [events]=await pool.query("SELECT COUNT(*) n FROM meeting_events WHERE kind IN ('transcript.final','transcript.revision')");assert.equal(events[0].n,4);
    if(rebind){
      const [gaps]=await pool.query("SELECT payload_json FROM meeting_events WHERE kind='capture.gap' ORDER BY event_seq");
      assert.deepEqual(gaps.map(r=>r.payload_json),[
        {source:'local_mic',start_ms:100,end_ms:400,reason:'source_rebind'},
        {source:'local_mic',start_ms:500,end_ms:850,reason:'source_unavailable'}]);
      const [tracks]=await pool.query("SELECT details_json FROM audit_log WHERE action_code='asr.consent'");
      assert.deepEqual(tracks.map(r=>r.details_json.captureEpoch).sort(),[1,2]);
      assert.equal(new Set(tracks.map(r=>r.details_json.streamId)).size,2);
      console.log('MySQL ASR rebind passed: separate streams, increasing epochs, gaps and settled charges.');
    }
    const budget=new BudgetService(pool);
    const hold=await budget.reserve('sync-tenant',record[0].meeting_id,60000n,'unknown-test');
    await budget.markForReview(hold.reservationId,'sync-tenant');
    await pool.execute('UPDATE budget_reservations SET expires_at=TIMESTAMPADD(SECOND,-1,CURRENT_TIMESTAMP(3)) WHERE reservation_id=?',[hold.reservationId]);
    await assert.rejects(budget.reserve('sync-tenant',record[0].meeting_id,50000n,'limited-test'),{code:'BUDGET_EXHAUSTED'});
    console.log('MySQL ASR passed: separate consent, durable events, settled charges and unknown-charge budget hold.');
  }else if(insight||deep){
    const [stored]=await pool.query("SELECT COUNT(*) AS n FROM meeting_events WHERE kind='insight.published'");
    assert.equal(stored[0].n,1);
    const [charges]=await pool.query("SELECT COUNT(*) AS n FROM usage_ledger WHERE status='SETTLED'");
    assert.equal(charges[0].n,2);
    const [receipts]=await pool.query("SELECT COUNT(*) AS n FROM audit_log WHERE action_code='analysis.draft.ready' AND JSON_LENGTH(details_json,'$.sources')=1");
    assert.equal(receipts[0].n,2);
    if(deep){
      const [confirmed]=await pool.query("SELECT CAST(COUNT(*) AS CHAR) AS n FROM meeting_events WHERE kind IN ('decision.confirmed','action.confirmed')");
      assert.equal(confirmed[0].n,'2');
      const [audit]=await pool.query("SELECT COUNT(*) AS n FROM audit_log WHERE action_code IN ('analysis.decision.confirmed','analysis.action.confirmed')");
      assert.equal(audit[0].n,2);
      const gate=await claimMeetingAnalysis(locks,randomUUID(),'main',owner);
      const otherLane=await claimMeetingAnalysis(locks,randomUUID(),'deep',owner);
      try{await assert.rejects(claimMeetingAnalysis(locks,randomUUID(),'main',owner),{code:'MODEL_ACCOUNT_BUSY'});}
      finally{await otherLane();await gate();}
      console.log('MySQL deep passed: durable decision/action and two active slots per account.');
    }
    console.log('MySQL insight passed: two billed analyses, one formally saved result, bound audit receipts.');
  }else if(model){
    const [usage]=await pool.query(`SELECT input_units,output_units,amount_micros,status FROM usage_ledger`);
    assert.equal(usage.length,1);assert.equal(usage[0].status,'SETTLED');
    assert.equal(Number(usage[0].input_units),100);assert.equal(Number(usage[0].output_units),50);
    assert.equal(Number(usage[0].amount_micros),200);
    const [lease]=await pool.query('SELECT lease_epoch,lease_until<=UTC_TIMESTAMP(3) expired FROM analysis_leases');
    assert.equal(Number(lease[0].lease_epoch),2);assert.equal(Number(lease[0].expired),1);
    console.log('MySQL model passed: usage charged once, older lease fenced, and released lease expired.');
  }else{
  const id=record[0].meeting_id;
  const headers=user=>({authorization:'Bearer '+user.accessToken});
  const own=headers(await auth.login(email,secret)),foreign=headers(await auth.login('other@raccoon.test',secret));
  assert.equal((await app.inject({url:'/v1/meetings/'+id+'/events',headers:foreign})).statusCode,404);
  assert.deepEqual((await app.inject({url:'/v1/meetings',headers:foreign})).json().meetings,[]);
  const [outbox]=await pool.query('SELECT COUNT(*) n FROM event_outbox');assert.equal(outbox[0].n,40);
  assert.equal((await app.inject({url:'/v1/meetings/'+id+'/events?afterSeq=41',headers:own})).statusCode,409);
  const send=(e,header=own)=>app.inject({method:'POST',url:'/v1/meetings/'+id+'/events:append',
    headers:header,payload:{batchId:e.eventId,events:[e]}});
  const e={eventId:randomUUID(),meetingId:id,producerId:randomUUID(),producerEpoch:'18446744073709551615',
    producerSeq:'1',kind:'meeting.note',payload:{text:'确认测试'}};
  assert.equal((await send(e,foreign)).statusCode,404);
  assert.equal((await send({...e,kind:'analysis.result'})).statusCode,400);
  await pool.execute('UPDATE meetings SET last_event_seq=9007199254740992 WHERE meeting_id=?',[id]);
  const committed=await send(e);
  assert.equal(committed.statusCode,200);
  assert.deepEqual(committed.json().acks,[{eventId:e.eventId,eventSeq:'9007199254740993'}]);
  await pool.execute("UPDATE meetings SET status='ENDED' WHERE meeting_id=?",[id]);
  assert.deepEqual((await send(e)).json(),committed.json());
  assert.equal((await send({...e,payload:{text:'内容不同'}})).json().code,'IDEMPOTENCY_CONFLICT');
  assert.equal((await send({...e,eventId:randomUUID(),producerSeq:'2'})).json().code,'MEETING_CLOSED');
  const page=(await app.inject({url:'/v1/meetings/'+id+'/events?afterSeq=9007199254740992',headers:own})).json();
  assert.equal(page.events[0].eventSeq,'9007199254740993');
  assert.equal(page.events[0].producerEpoch,e.producerEpoch);
  console.log('MySQL/Fastify passed: owner scope, protected kinds, exact uint64 ordering and receipts after close.');
  }
}finally{
  try{await app?.close();await Promise.all([pool?.end(),locks?.end()]);}
  finally{try{if(created)await root.query('DROP DATABASE ??',[database]);}finally{await root.end();}}
}
