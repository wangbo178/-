import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import mysql from 'mysql2/promise';
import {createApp} from '../../server/api/app.ts';
import {AuthService} from '../../server/authz/auth-service.ts';
import {EventCommitter} from '../../server/data/event-committer.ts';
import {Insights} from '../../server/data/insights.ts';
import {MeetingRecords} from '../../server/data/meeting-records.ts';
import {MigrationRunner} from '../../server/data/migration-runner.ts';
import {MysqlMigrationConnection} from '../../server/data/mysql-migration-connection.ts';
import {migrations} from '../../server/data/migrations.ts';
import {assertSchemaCompatible} from '../../server/data/schema-compatibility.ts';

const port=Number(process.argv[2]);
if(!Number.isInteger(port)||port<1024||port>65535)throw new Error('Provide a disposable local MySQL port.');
const params={host:'127.0.0.1',port,user:'root'};
const database='raccoon_projection_test_'+randomBytes(6).toString('hex'),root=await mysql.createConnection(params);
let created=false,pool,app;
try{
  await root.query('CREATE DATABASE ??',[database]);created=true;
  pool=mysql.createPool({...params,database,connectionLimit:8});
  const migrate=async version=>{
    const c=await pool.getConnection();
    try{
      const runner=new MigrationRunner(new MysqlMigrationConnection(c),database),manifest=migrations.filter(m=>m.version<=version);
      await runner.apply(manifest,true);
      assert.deepEqual(await runner.verify(manifest),{applied:version,pending:0});
    }finally{c.release();}
  };
  await migrate(20);
  const auth=new AuthService(pool),meetings=new MeetingRecords(pool),secret=randomBytes(24).toString('hex');
  const user=async (email,tenant,grants)=>{
    const id=await auth.createUser(email,secret,tenant,randomUUID());
    for(const code of grants)await pool.execute(`INSERT INTO role_grants(grant_id,user_id,permission_code,scope_type,scope_id,granted_by)
      VALUES(?,?,?,'SELF',?,?)`,[randomUUID(),id,code,id,id]);
    const token=(await auth.login(email,secret)).accessToken;
    return {p:await auth.authenticate(token),headers:{authorization:'Bearer '+token}};
  };
  const owner=await user('projection@raccoon.test','meeting-test',['meeting.read','meeting.event.write']);
  const other=await user('other@raccoon.test','meeting-test',['meeting.read']);
  const foreign=await user('foreign@raccoon.test','other-tenant',['meeting.read']);
  const {meetingId}=await meetings.create(owner.p,{commandId:randomUUID(),title:'Legacy transcript',consentVersion:'cloud-event-storage-v1'});
  const producerId=randomUUID(),epoch='18446744073709551615',segment=randomUUID();
  const batch=events=>({batchId:events[0].eventId,events});
  const event=(producerSeq,kind,payload)=>({meetingId,eventId:randomUUID(),producerId,producerEpoch:epoch,producerSeq:String(producerSeq),kind,payload});
  const transcript=(revision,text,id=segment)=>({segment_id:id,revision,source:'local_mic',start_ms:100,end_ms:900,text});
  const first=event(1,'transcript.final',transcript(1,'初始字幕'));
  const second=event(2,'transcript.revision',transcript(2,'旧库中最终字幕'));
  const pre=new EventCommitter(pool);
  const old=await pre.commitBatch(owner.p,[first,second]);
  await migrate(21);
  assert.equal(await assertSchemaCompatible(pool),21);
  const events=new EventCommitter(pool,true,true),insights=new Insights(pool,undefined,true,true);
  app=createApp(async()=>true,auth,events);
  const base='/v1/meetings/'+meetingId;
  const get=(path,headers=owner.headers)=>app.inject({url:base+path,headers});
  const post=(...items)=>app.inject({method:'POST',url:base+'/events:append',headers:owner.headers,payload:batch(items)});
  const cursor='/producers/'+producerId+'/cursor?epoch='+epoch;
  assert.equal((await get(cursor)).json().lastProducerSeq,'2');
  assert.equal((await get('/producers/'+randomUUID()+'/cursor?epoch=1')).json().lastProducerSeq,'0');
  assert.equal((await get('/producers/'+producerId+'/cursor?epoch=0')).statusCode,400);
  assert.deepEqual((await get('/event-receipts/'+second.eventId)).json(),old.acks[1]);
  assert.equal((await get('/batch-receipts/'+first.eventId)).statusCode,404);
  for(const path of [cursor,'/event-receipts/'+first.eventId,'/batch-receipts/'+first.eventId,'/transcript']){
    for(const intruder of [other,foreign])assert.equal((await get(path,intruder.headers)).statusCode,404);
    assert.equal((await get(path,{})).statusCode,401);
  }
  const legacy=(await get('/transcript')).json();
  assert.deepEqual(legacy,{segments:[{segmentId:segment,revision:2,source:'local_mic',startMs:100,endMs:900,
    text:'旧库中最终字幕',eventSeq:old.acks[1].eventSeq}],nextAfterSegmentId:null});
  assert.equal((await post(first,second,event(3,'meeting.note',{text:'不允许扩充旧批次'}))).json().code,'IDEMPOTENCY_CONFLICT');
  assert.deepEqual((await post(first,second)).json(),old);
  assert.equal((await get('/batch-receipts/'+first.eventId)).statusCode,404); // Older event data cannot establish a batch boundary.
  await assert.rejects(insights.load(meetingId,[{id:segment,revision:1}]),{code:'INSIGHT_STALE'});

  const third=event(3,'transcript.revision',transcript(3,'新字幕'));
  const fourth=event(4,'transcript.final',transcript(1,'远端独立字幕','段落😀'));
  const mismatch=event(4,'transcript.revision',transcript(3,'同一修订但不同内容'));
  assert.equal((await post(third,mismatch)).json().code,'TRANSCRIPT_REVISION_CONFLICT');
  assert.equal((await get('/event-receipts/'+third.eventId)).statusCode,404);
  assert.equal((await get('/batch-receipts/'+third.eventId)).statusCode,404);
  assert.equal((await get(cursor)).json().lastProducerSeq,'2');
  assert.equal((await get('/transcript')).json().segments[0].revision,2);

  const raced=await Promise.all([post(third,fourth),post(third,fourth)]);
  assert.deepEqual(raced.map(r=>r.statusCode),[200,200],raced.map(r=>r.body).join('\n'));
  const merged=raced[0].json();
  assert.deepEqual(merged,raced[1].json());
  assert.equal((await post(third)).json().code,'IDEMPOTENCY_CONFLICT');
  assert.equal((await post(third,{...fourth,payload:{...fourth.payload,text:'变更过内容'}})).json().code,'IDEMPOTENCY_CONFLICT');
  assert.equal((await get(cursor)).json().lastProducerSeq,'4');
  const [outbox]=await pool.execute('SELECT COUNT(*) AS n FROM event_outbox WHERE aggregate_id=?',[meetingId]);
  assert.equal(outbox[0].n,5); // Meeting created and four saved transcript events.
  assert.equal((await insights.load(meetingId,[{id:segment,revision:3}]))[0].eventSeq,merged.acks[0].eventSeq);

  const badOld=event(5,'transcript.final',transcript(1,'同一历史修订但不同内容'));
  assert.equal((await post(badOld)).json().code,'TRANSCRIPT_REVISION_CONFLICT');
  assert.equal((await post(event(5,'transcript.revision',transcript(2,'不存在的初始字幕',randomUUID())))).json().code,'TRANSCRIPT_SEGMENT_NOT_FOUND');
  assert.equal((await post(event(5,'transcript.revision',{...transcript(4,'不允许换轨'),source:'remote_app'}))).json().code,'TRANSCRIPT_REVISION_CONFLICT');
  assert.equal((await post(event(5,'transcript.final',first.payload))).statusCode,200);
  const page=(await get('/transcript?limit=1')).json();
  assert.deepEqual(page.segments.map(s=>[s.segmentId,s.revision]),[[segment,3]]);
  assert.equal(page.nextAfterSegmentId,segment);
  const next=(await get('/transcript?limit=1&afterSegmentId='+encodeURIComponent(segment))).json();
  assert.deepEqual(next.segments.map(s=>s.segmentId),['段落😀']);
  assert.equal(next.nextAfterSegmentId,null);

  await pool.execute('UPDATE meetings SET last_event_seq=18446744073709551614 WHERE meeting_id=?',[meetingId]);
  const limitEvent=event(6,'meeting.note',{text:'最后一个 64 位序号'});
  assert.deepEqual((await post(limitEvent)).json().acks,[{eventId:limitEvent.eventId,eventSeq:'18446744073709551615'}]);
  assert.deepEqual((await get('/events?afterSeq=18446744073709551614')).json().events.map(e=>e.eventId),[limitEvent.eventId]);
  assert.equal((await post(event(7,'meeting.note',{text:'不能继续增加'}))).json().code,'MEETING_SEQUENCE_LIMIT');

  await pool.execute("UPDATE meetings SET status='ENDED' WHERE meeting_id=?",[meetingId]);
  assert.deepEqual((await post(third,fourth)).json(),merged);
  assert.deepEqual((await get('/batch-receipts/'+third.eventId)).json(),{batchId:third.eventId,...merged});
  await pool.execute("UPDATE role_grants SET revoked_at=UTC_TIMESTAMP(3) WHERE user_id=? AND permission_code='meeting.read'",[owner.p.userId]);
  for(const path of [cursor,'/event-receipts/'+first.eventId,'/batch-receipts/'+third.eventId,'/transcript'])
    assert.equal((await get(path)).statusCode,403);
  console.log('MySQL meeting projection: v20→v21, legacy rebuild, binary key paging, atomic recovery, collision checks and owner-only lookups passed.');
}finally{
  try{await app?.close();await pool?.end();}
  finally{try{if(created)await root.query('DROP DATABASE ??',[database]);}finally{await root.end();}}
}
