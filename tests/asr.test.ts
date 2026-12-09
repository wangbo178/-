import {test} from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {WebSocket,WebSocketServer} from 'ws';
import {createApp} from '../server/api/app.js';
import {AsrRelay} from '../server/asr/relay.js';
import {openFunAsr,readProfile,type AsrProfile} from '../server/asr/fun-asr.js';
import {FrameSequence} from '../server/asr/frames.js';
import {asrConsent,asrFormat} from '../contracts/asr.js';
import {DomainError} from '../contracts/errors.js';
import type {Principal} from '../server/authz/permissions.js';

function packet(seq:number,at:number,marker=0,duration=100){
  const frame=Buffer.alloc(14+duration*32,marker);
  frame.writeUInt32LE(seq);frame.writeBigUInt64LE(BigInt(at),4);frame.writeUInt16LE(duration,12);
  return frame;
}
test('ASR 帧检查拦截重放、间断、错尺寸和快于实时的大批发送',()=>{
  const sequence=new FrameSequence(()=>0);
  assert.equal(sequence.accept(packet(1,1000)).length,3200);
  assert.throws(()=>sequence.accept(packet(1,1100)),{code:'ASR_PROTOCOL'});
  assert.throws(()=>sequence.accept(packet(2,1300)),{code:'ASR_AUDIO_GAP'});
  assert.throws(()=>sequence.accept(packet(2,1100).subarray(0,20)),{code:'ASR_PROTOCOL'});
  for(let i=2;i<=15;i++)sequence.accept(packet(i,1000+(i-1)*100));
  assert.throws(()=>sequence.accept(packet(16,2500)),{code:'ASR_FRAME_LIMIT'});
});
test('转写密钥只可发往工作空间绑定的百炼端点',()=>{
  const values={'asr.enabled':true,'models.asr':'fun-asr-realtime','asr.rateMicrosPerSecond':330,
    'bailian.region':'cn-beijing','bailian.workspaceId':'ws-test-workspace','bailian.apiKey':{secretId:'testing',secretVersion:1}};
  assert.equal(readProfile({...values,'bailian.nativeBaseUrl':'https://ws-test-workspace.cn-beijing.maas.aliyuncs.com/api/v1'}).url,
    'wss://ws-test-workspace.cn-beijing.maas.aliyuncs.com/api-ws/v1/inference');
  assert.throws(()=>readProfile({...values,'bailian.nativeBaseUrl':'https://other.example/api/v1'}),{code:'ASR_PROFILE_INVALID'});
  assert.throws(()=>readProfile({...values,'asr.enabled':false}),{code:'ASR_DISABLED'});
});
test('真实 WebSocket 双轨保序、重放票据拒绝、最终修订及计费回执', {timeout:15_000},async()=>{
  const meetingId=randomUUID(),ownerId=randomUUID(),clientToken='x'.repeat(44),otherToken='o'.repeat(44);
  const serviceToken='synthetic-server-only-key';
  const mock=new WebSocketServer({host:'127.0.0.1',port:0});
  await once(mock,'listening');
  const address=mock.address();assert.ok(address&&typeof address==='object');
  const p:AsrProfile={workspace:'test',url:'ws://127.0.0.1:'+address.port,model:'fun-asr-realtime',
    rateMicros:330n,secretId:'placeholder',secretVersion:1};
  const upstreamKeys:string[]=[];
  const samples:number[]=[];
  mock.on('connection',(ws,request)=>{
    upstreamKeys.push(request.headers.authorization??'');
    let task='';
    const emit=(event:string,payload:unknown={})=>ws.send(JSON.stringify({header:{event,task_id:task},payload}));
    ws.on('message',(data,binary)=>{
      if(binary){
        const raw=Buffer.isBuffer(data)?data:Buffer.from(data as ArrayBuffer);
        samples.push(raw[0]!);
        const sentence={sentence_id:1,begin_time:0,end_time:80,text:'模拟字幕 '+raw[0],sentence_end:false};
        emit('result-generated',{output:{sentence}});
        for(const suffix of ['','（修订）','（修订）']){
          emit('result-generated',{output:{sentence:{...sentence,text:sentence.text+suffix,sentence_end:true}},usage:{duration:1}});
        }
        return;
      }
      const {header,payload}=JSON.parse(data.toString());
      if(header.action==='run-task'){
        assert.equal(payload.parameters.format,'pcm');assert.equal(payload.parameters.sample_rate,16000);
        task=header.task_id;emit('task-started');return;
      }
      assert.equal(header.action,'finish-task');emit('task-finished');
    });
  });
  const app=createApp(async()=>true);
  const auth=(uid:string):Principal=>({userId:uid,tenantId:'demo',enabled:true,grants:[]});
  const activeTracks=new Set<string>();
  const states=new Map<string,'RESERVED'|'REVIEW'|'SETTLED'|'RELEASED'>();
  const settledLengths:bigint[]=[];
  new AsrRelay({
    authenticate:async token=>auth(token===clientToken?ownerId:randomUUID()),
    access:{async check(principal,id){if(id!==meetingId||principal.userId!==ownerId)throw new DomainError('MEETING_NOT_FOUND','',404);},
      async claim(_principal,binding){
        const lane=binding.trackId==='local_mic'?'local':'remote';
        if(activeTracks.has(lane))throw new DomainError('ASR_TRACK_BUSY','',409);
        activeTracks.add(lane);return async()=>{activeTracks.delete(lane);};
      }},
    budget:{
      async reserve(_tenant,_meeting,price,key){
        assert.equal(price,125n*330n);
        states.set(key,'RESERVED');return {reservationId:key,amountMicros:String(price)};
      },
      async markForReview(id){assert.equal(states.get(id),'RESERVED');states.set(id,'REVIEW');},
      async settle(_tenant,entry){
        assert.equal(states.get(entry.reservationId),'REVIEW');assert.equal(entry.amountMicros,330n);
        states.set(entry.reservationId,'SETTLED');settledLengths.push(entry.inputUnits);
      },
      async release(id){states.set(id,'RELEASED');}
    },
    profile:async()=>p,provider:async()=> (profile,cb)=>openFunAsr(profile,serviceToken,cb)
  }).register(app);
  const peers:WebSocket[]=[];
  try{
    const base=await app.listen({port:0,host:'127.0.0.1'});
    const issue=(trackId:string,streamId:string,token=clientToken)=>app.inject({method:'POST',url:'/v1/meetings/'+meetingId+'/asr-tickets',
      headers:{authorization:'Bearer '+token},payload:{trackId,streamId,captureEpoch:1,consentVersion:asrConsent}});
    const forbidden=await issue('local_mic',randomUUID(),otherToken);assert.equal(forbidden.statusCode,404);
    async function track(trackId:string){
      const streamId=randomUUID();
      const issued=await issue(trackId,streamId);assert.equal(issued.statusCode,200);
      const {ticket,path}=issued.json();assert.equal(issued.body.includes(serviceToken),false);
      const url=base.replace('http:','ws:')+path;
      const ws=new WebSocket(url,{headers:{Authorization:'Bearer '+ticket}});
      peers.push(ws);
      const messages:Array<Record<string,any>>=[];
      ws.on('message',data=>messages.push(JSON.parse(data.toString())));
      await once(ws,'open');
      const opening=once(ws,'message');
      ws.send(JSON.stringify({type:'open',trackId,streamId,captureEpoch:1,format:asrFormat}));
      await opening;assert.equal(messages.at(-1)?.type,'ready');
      return {url,ticket,streamId,ws,messages};
    }
    const [left,right]=await Promise.all([track('local_mic'),track('remote_app')]);
    const duplicate=new WebSocket(left.url,{headers:{Authorization:'Bearer '+left.ticket}});
    peers.push(duplicate);
    await assert.rejects(once(duplicate,'open'),/401/);
    for(const [index,peer] of [left,right].entries()){
      peer.ws.send(packet(1,index*1000,10+index));
      peer.ws.send(JSON.stringify({type:'finish',lastSeq:1}));
    }
    await Promise.all([once(left.ws,'close'),once(right.ws,'close')]);
    for(const [index,peer] of [left,right].entries()){
      const updates=peer.messages.filter(x=>x.type==='transcript').map(m=>m.update);
      assert.deepEqual(updates.map(u=>u.revision),[0,1,2]);
      assert.equal(new Set(updates.map(u=>u.segmentId)).size,1);
      assert.equal(updates[2].startMs,index*1000);
      assert.equal(updates[2].endMs,index*1000+80);
      assert.equal(peer.messages.at(-1)?.billing,'SETTLED');
    }
    assert.notEqual(left.messages[1]?.update.segmentId,right.messages[1]?.update.segmentId);
    assert.deepEqual(samples.toSorted(),[10,11]);
    assert.deepEqual(upstreamKeys,['Bearer '+serviceToken,'Bearer '+serviceToken]);
    assert.deepEqual(settledLengths,[1n,1n]);

    const aborted=await track('local_mic');
    const received=once(aborted.ws,'message');
    aborted.ws.send(packet(1,2000,12));await received;
    const closed=once(aborted.ws,'close');aborted.ws.terminate();await closed;
    assert.equal(states.get('asr:'+aborted.streamId),'REVIEW');
  }finally{
    for(const peer of peers)if(peer.readyState!==WebSocket.CLOSED){peer.on('error',()=>{});peer.terminate();}
    await app.close();
    for(const peer of mock.clients)peer.terminate();
    await new Promise<void>(resolve=>mock.close(()=>resolve()));
  }
});
