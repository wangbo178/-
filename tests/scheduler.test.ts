import {test} from 'node:test';import assert from 'node:assert/strict';
import {MeetingState} from '../agent/meeting/state.js';import {AnalysisScheduler,type Outcome,type Snapshot} from '../agent/meeting/scheduler.js';
import type {Insight} from '../contracts/insights.js';
const seed={id:'s',revision:1,track:'remote_app' as const,startMs:0,endMs:100,text:'问题'};
const wait=(ms=10)=>new Promise(r=>setTimeout(r,ms));
function setup(){const state=new MeetingState('m');state.applyProvider(seed);return state;}
test('用户问题取消普通任务，迟到旧结果不能发布',async()=>{
  const state=setup(),results:Outcome[]=[],started:string[]=[];
  const scheduler=new AnalysisScheduler(state,{async execute(s,signal){started.push(s.kind);
    if(s.kind==='quick')await wait(80);else await wait();
    return {text:s.kind,refs:s.segments.map(({id,revision})=>({id,revision}))};}},o=>results.push(o));
  scheduler.enqueue('quick',[...state.segments.values()]);await wait();
  scheduler.enqueue('question',[...state.segments.values()],'用户问题');await scheduler.idle();await wait(90);
  assert.deepEqual(started,['quick','question']);assert.equal(results.filter(r=>r.state==='SUCCEEDED').length,1);
  assert.equal(results.find(r=>r.state==='SUCCEEDED')?.result?.text,'question');
});
test('运行期间来源修订，旧结果作废',async()=>{
  const state=setup(),results:Outcome[]=[];
  const scheduler=new AnalysisScheduler(state,{async execute(s){await wait(30);return{text:'old',refs:[]};}},o=>results.push(o));
  scheduler.enqueue('quick',[...state.segments.values()]);await wait();
  state.edit('s','修订',1);scheduler.cancelStale();await scheduler.idle();
  assert.equal(results.some(r=>r.state==='SUCCEEDED'),false);
});
test('任务失败后相同输入仍可重试，成功后去重',async()=>{
  const state=setup(),outcomes:Outcome[]=[];let calls=0;
  const scheduler=new AnalysisScheduler(state,{async execute(s){if(++calls===1)throw new Error('offline');return{text:'ok',refs:[]};}},o=>outcomes.push(o));
  const input=[...state.segments.values()];scheduler.enqueue('quick',input);await scheduler.idle();await wait();
  scheduler.enqueue('quick',input);await scheduler.idle();await wait();
  assert.equal(calls,2);assert.equal(outcomes.at(-1)?.state,'SUCCEEDED');
  assert.equal(scheduler.enqueue('quick',input),'already-published');
});
test('无效引用拒绝发布',async()=>{
  const state=setup(),outcomes:Outcome[]=[];
  const scheduler=new AnalysisScheduler(state,{async execute(){return{text:'伪造',refs:[{id:'not-in-context',revision:1}]};}},o=>outcomes.push(o));
  scheduler.enqueue('quick',[...state.segments.values()]);await scheduler.idle();
  assert.equal(outcomes[0]?.code,'INVALID_RESULT');
});
test('超时任务标记过期，未响应取消的迟到输出不发布',async()=>{
  const state=setup(),outcomes:Outcome[]=[];
  const scheduler=new AnalysisScheduler(state,{async execute(){await wait(60);return{text:'too late',refs:[]};}},o=>outcomes.push(o),20);
  scheduler.enqueue('quick',[...state.segments.values()]);await scheduler.idle();await wait(70);
  assert.equal(outcomes.length,1);assert.equal(outcomes[0]?.state,'EXPIRED');
});
test('深度队列独立运行，保留运行项并用最新任务替换等待项',async()=>{
  const state=setup(),outcomes:Outcome[]=[],started:string[]=[];
  let allowFirst!:()=>void;
  const firstDone=new Promise<void>(resolve=>{allowFirst=resolve;});
  let firstStarted!:()=>void,mainFinished!:()=>void;
  const deepRunning=new Promise<void>(resolve=>{firstStarted=resolve;});
  const mainFinishedSignal=new Promise<void>(resolve=>{mainFinished=resolve;});
  const scheduler=new AnalysisScheduler(state,{async execute(s){
    started.push(s.question);
    if(s.kind==='quick')return {text:'主队列',refs:[]};
    if(s.question==='running'){firstStarted();await firstDone;}
    return {kind:'deep',text:'深度结论',refs:[{id:'s',revision:1}],items:[]} satisfies Insight;
  }},result=>{outcomes.push(result);if(result.kind==='quick')mainFinished();},2000);
  const input=[...state.segments.values()];
  const first=scheduler.enqueue('deep',input,'running');
  await deepRunning;
  const replaced=scheduler.enqueue('deep',input,'replace me');
  const latest=scheduler.enqueue('deep',input,'newest');
  scheduler.enqueue('quick',input,'main');
  try{
    await Promise.race([mainFinishedSignal,wait(350)]);
    assert.deepEqual(started,['running','main']);
    assert.equal(outcomes.find(x=>x.taskId===replaced)?.state,'SUPERSEDED');
    assert.equal(outcomes.some(x=>x.taskId===first),false);
  }finally{allowFirst();}
  await scheduler.idle();
  assert.deepEqual(started,['running','main','newest']);
  assert.equal(outcomes.find(x=>x.taskId===latest)?.state,'SUCCEEDED');
});
