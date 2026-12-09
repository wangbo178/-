import {test} from 'node:test';import assert from 'node:assert/strict';
import {AgentHost} from '../agent/host/host.js';import {decodeEnvelope,type Envelope} from '../contracts/protocol.js';import {createApp} from '../server/api/app.js';
function msg(sequence:number,type:string,payload:Record<string,unknown>={},session_id='m'){
  return JSON.stringify({protocol_version:'1.0',connection_id:'c',request_id:String(sequence),session_id,sequence,type,payload});
}
test('握手、转写幂等与状态流，不误报云持久化',()=>{
  const out:Envelope[]=[];const h=new AgentHost(m=>out.push(m));
  h.handle(msg(1,'hello',{nonce:'random-test-nonce'}));h.handle(msg(2,'session.start'));
  h.handle(msg(3,'transcript.final',{segment_id:'s1',revision:1,source:'local_mic',start_ms:0,end_ms:100,text:'测试'}));
  assert.equal(out[0]?.type,'ready');assert.equal(out.at(-1)?.payload.level,'received');
  assert.equal(out.at(-1)?.payload.persistence,'NOT_CONNECTED');h.handle(msg(3,'session.pause'));
  assert.equal(out.at(-1)?.payload.duplicate,true);
  h.handle(msg(4,'question.ask',{text:'问题'}));assert.equal(out.at(-1)?.payload.code,'MODEL_GATEWAY_NOT_CONFIGURED');
});
test('无握手、序号缺口及畸形协议拒绝',()=>{
  const out:Envelope[]=[];const h=new AgentHost(m=>out.push(m));h.handle(msg(1,'session.start'));
  assert.equal(out.at(-1)?.payload.code,'HANDSHAKE_REQUIRED');h.handle(msg(1,'hello',{nonce:'nonce'}));h.handle(msg(3,'session.start'));
  assert.equal(out.at(-1)?.payload.code,'SEQUENCE_GAP');assert.throws(()=>decodeEnvelope('{bad'));
  assert.throws(()=>decodeEnvelope(msg(0,'hello',{nonce:'n'})));
});
test('API活性与就绪分离，未实现业务路由默认不开放',async()=>{
  const app=createApp(async()=>false);
  assert.equal((await app.inject({url:'/health/live'})).statusCode,200);
  assert.equal((await app.inject({url:'/health/ready'})).statusCode,503);
  assert.equal((await app.inject({url:'/v1/admin/config'})).statusCode,404);await app.close();
});
test('管理路由漏声明无法启动，运行期无法验证权限时拒绝访问',async()=>{
  const app=createApp(async()=>true);
  try{
    assert.throws(()=>app.get('/v1/admin/undeclared',async()=>({sensitive:true})),/requires a permission declaration/);
    app.get('/v1/admin/declared',{config:{adminCapability:'overview'}},async()=>({sensitive:true}));
    const refused=await app.inject({url:'/v1/admin/declared'});
    assert.equal(refused.statusCode,403);
    assert.equal(refused.json().sensitive,undefined);
  }finally{await app.close();}
});
