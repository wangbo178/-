import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {createApp} from '../server/api/app.js';
import {ModelGateway,type ModelGatewayDeps} from '../server/model/gateway.js';
import {modelProfile} from '../server/model/profile.js';
import {DomainError} from '../contracts/errors.js';

test('模型配置只接受已绑定工作空间的 HTTPS 模型地址',()=>{
  const values={'modelGateway.enabled':true,'modelGateway.inputMicrosPerMillion':100,
    'modelGateway.outputMicrosPerMillion':300,'bailian.workspaceId':'ws-local','bailian.region':'cn-beijing',
    'models.chat':'qwen-plus','bailian.apiKey':{secretId:'x',secretVersion:1}};
  const configured=modelProfile('release',{...values,'bailian.baseUrl':'https://ws-local.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'});
  assert.equal(configured.url,'https://ws-local.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/chat/completions');
  assert.throws(()=>modelProfile('release',{...values,'bailian.baseUrl':'https://outside.example/a'}),{code:'MODEL_PROFILE_INVALID'});
});
test('会议网关的准入、分片 UTF-8、账本确认、重复请求与取消', {timeout:12_000},async()=>{
  const app=createApp(async()=>true),meetingId=randomUUID(),ownerId=randomUUID(),uid=randomUUID();
  const mockedKey='only-in-upstream';
  let lock=false,epoch='2',calls=0,mode:'finish'|'interrupt'='finish';
  let signal:AbortSignal|null=null;
  const status=new Map<string,string>();
  const text=(item:unknown)=>'data: '+(typeof item==='string'?item:JSON.stringify(item))+'\n\n';
  const delta=text({choices:[{index:0,delta:{content:'中文'},finish_reason:null}]});
  const terminal=text({choices:[{index:0,delta:{},finish_reason:'stop'}]});
  const usage=text({choices:[],usage:{prompt_tokens:60,completion_tokens:10,total_tokens:70}});
  const profile={releaseId:'test',url:'http://localhost',workspace:'workspace',model:'qwen-plus',secretId:'placeholder',
    secretVersion:1,inputRate:1_000_000n,outputRate:2_000_000n};
  const deps:ModelGatewayDeps={
    auth:async()=>({userId:uid,tenantId:'test',enabled:true,grants:[]}),
    async check(_principal,meeting){if(meeting!==meetingId)throw new DomainError('NOT_FOUND','',404);},
    async claim(){if(lock)throw new DomainError('MODEL_BUSY','',409);lock=true;return async()=>{lock=false;};},
    leases:{async acquire(){return {epoch,leaseUntil:'test'};},async renew(){},async release(){},
      async assertOwner(_id,device,offered){if(device!==ownerId||offered!==epoch)throw new DomainError('LEASE_FENCED','',409);}},
    profile:async()=>profile,key:async()=>mockedKey,
    budget:{
      async reserve(_tenant,_id,amount,key){
        if(status.has(key))throw new DomainError('RESERVATION_EXPIRED','',409);
        assert.ok(amount>80n);status.set(key,'RESERVED');return {reservationId:key,amountMicros:String(amount)};
      },
      async markForReview(id){assert.equal(status.get(id),'RESERVED');status.set(id,'REVIEW');},
      async settle(_tenant,entry){assert.equal(entry.amountMicros,80n);status.set(entry.reservationId,'SETTLED');},
      async release(id){status.set(id,'RELEASED');}
    },
    fetch:async(_url,init)=>{
      calls++;
      assert.equal((init!.headers as Record<string,string>).authorization,'Bearer '+mockedKey);
      const tag=new Headers(init!.headers).get('x-dashscope-custom-data');
      assert.equal([...status.entries()].some(([id,state])=>state==='REVIEW'&&tag==='raccoon-meter-'+id),true);
      const request=JSON.parse(String(init!.body));
      assert.ok(request.stream_options.include_usage);
      assert.equal(request.messages[0].role,'system');
      assert.ok(!request.tools);
      signal=init!.signal!;
      let timer:NodeJS.Timeout|undefined;
      return new Response(new ReadableStream<Uint8Array>({
        start(stream){
          const value=Buffer.from(delta);
          const byteOffset=value.indexOf(Buffer.from('中'))+1;
          stream.enqueue(value.subarray(0,byteOffset));stream.enqueue(value.subarray(byteOffset));
          if(mode==='interrupt')return;
          timer=setTimeout(()=>{stream.enqueue(Buffer.from(terminal+usage+text('[DONE]')));stream.close();},20);
        },
        cancel(){if(timer)clearTimeout(timer);}
      }),{headers:{'content-type':'text/event-stream'}});
    }
  };
  new ModelGateway(deps).register(app);
  const auth='Bearer '+'x'.repeat(43),taskId=randomUUID(),payload={meetingId,ownerId,epoch,taskId,stream:true,
    messages:[{role:'user',content:'摘要'}]};
  try{
    const base=await app.listen({port:0,host:'127.0.0.1'});
    const path='/v1/model/chat/completions';
    const invoke=(overrides:object={})=>fetch(base+path,{method:'POST',headers:{authorization:auth,'content-type':'application/json'},
      signal:AbortSignal.timeout(3000),body:JSON.stringify({...payload,...overrides})});
    assert.equal((await invoke({meetingId:randomUUID()})).status,404);
    assert.deepEqual(await (await invoke({epoch:'1'})).json(),{code:'LEASE_FENCED',message:''});
    assert.deepEqual(await (await invoke({model:'wrong'})).json(),{code:'MODEL_NOT_ALLOWED',message:'当前模型未被允许'});
    assert.equal(calls,0);
    const success=await invoke();
    const answer=await success.text();
    assert.equal(success.status,200);assert.match(answer,/中文/);assert.match(answer,/\[DONE\]/);
    assert.doesNotMatch(answer,new RegExp(mockedKey));
    assert.doesNotMatch(answer,/raccoon-meter-/);
    assert.equal([...status.values()][0],'SETTLED');
    assert.equal((await invoke()).status,409);
    assert.equal(calls,1);

    mode='interrupt';
    const stop=new AbortController();
    const response=await fetch(base+path,{method:'POST',body:JSON.stringify({...payload,taskId:randomUUID()}),
      headers:{authorization:auth,'content-type':'application/json'},signal:AbortSignal.any([stop.signal,AbortSignal.timeout(3000)])});
    const reader=response.body!.getReader();await reader.read();
    assert.ok(signal);
    const upstream=signal as AbortSignal;
    const cancelled=once(upstream,'abort',{signal:AbortSignal.timeout(2000)});
    stop.abort();await cancelled;
    for(let i=0;i<20&&lock;i++)await delay(10);
    assert.equal(lock,false);assert.deepEqual([...status.values()],['SETTLED','REVIEW']);
  }finally{app.server.closeAllConnections();await app.close();}
});
