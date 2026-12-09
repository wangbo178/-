import {test} from 'node:test';
import assert from 'node:assert/strict';
import {summaryProvider} from '../server/model/summary-worker.js';
import {DomainError} from '../contracts/errors.js';

test('纪要凭据失效时阻止新调用，丢弃在途结果并保留已测用量',async()=>{
  for(const timing of ['before','in-flight']){
    let revoked=false;
    const work:string[]=[];
    const generate=summaryProvider({
      profile:async()=>{
        if(revoked)throw new DomainError('SECRET_NOT_AVAILABLE','敏感配置不可用',503);
        return {releaseId:'current',secretId:'credential',secretVersion:1,url:'http://127.0.0.1',workspace:'synthetic',
          model:'qwen-test',inputRate:1000000n,outputRate:1000000n};
      },
      key:async()=>'synthetic-key',
      budget:{
        async reserve(){if(timing==='before')revoked=true;return {reservationId:'test',amountMicros:'1000'};},
        async markForReview(){work.push('dispatch');},
        async release(){work.push('release');},
        async settle(_,usage){assert.equal(usage.amountMicros,17n);work.push('settle');},
      },
      fetch:async()=>{
        work.push('upstream');revoked=true;
        const response=[
          {choices:[{index:0,delta:{content:'{}'},finish_reason:'stop'}]},
          {choices:[],usage:{prompt_tokens:11,completion_tokens:6,total_tokens:17}},
          '[DONE]',
        ].map(value=>'data: '+(typeof value==='string'?value:JSON.stringify(value))+'\n\n').join('');
        return new Response(response,{headers:{'content-type':'text/event-stream'}});
      },
    });
    await assert.rejects(generate({id:'test-job',meetingId:'meeting',tenantId:'tenant',ownerId:'owner',snapshotSeq:'1',attempt:1},'test',[],
      new AbortController().signal),{code:'SECRET_NOT_AVAILABLE'});
    assert.deepEqual(work,timing==='before'?['release']:['dispatch','upstream','settle']);
  }
});
