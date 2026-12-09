import {test} from 'node:test';import assert from 'node:assert/strict';
import {MeetingState} from '../agent/meeting/state.js';import {CandidateBuilder,triggerSeed} from '../agent/meeting/candidates.js';
const segment={id:'s1',revision:1,track:'remote_app' as const,startMs:0,endMs:500,text:'下周五交付'};
test('重复final幂等，乱序revision不回退，相同版本不同内容拒绝',()=>{
  const m=new MeetingState('m');assert.equal(m.applyProvider(segment),'APPLIED');
  assert.equal(m.applyProvider(segment),'DUPLICATE');assert.equal(m.applyProvider({...segment,revision:2,text:'下周六交付'}),'APPLIED');
  assert.equal(m.applyProvider(segment),'STALE');assert.throws(()=>m.applyProvider({...segment,revision:2,text:'相反内容'}));
  assert.equal(m.segments.get('s1')?.text,'下周六交付');
});
test('人工修订不被后到ASR覆盖',()=>{
  const m=new MeetingState('m');m.applyProvider(segment);m.edit('s1','人工确认：周日',1);
  assert.equal(m.applyProvider({...segment,revision:9,text:'机器修改'}),'HUMAN_PRESERVED');
  assert.equal(m.segments.get('s1')?.text,'人工确认：周日');assert.throws(()=>m.edit('s1','过期编辑',1));
});
test('转写内存有界，暂停后拒绝新转写，旧快照失效',()=>{
  const m=new MeetingState('m',1);m.applyProvider(segment);
  assert.throws(()=>m.applyProvider({...segment,id:'s2'}));m.pause();assert.throws(()=>m.applyProvider(segment));
  m.resume();assert.equal(m.isCurrent([{id:'s1',revision:1}],0,0),false);
});
test('持续发言也在8秒最大等待时形成候选',()=>{
  const b=new CandidateBuilder(triggerSeed);
  for(let i=0;i<=8;i++)b.accept({...segment,id:String(i),origin:'ASR',providerRevision:1},i*1000);
  assert.equal(b.due(8000)?.length,9);
});
test('成功覆盖只清除对应revision，新修订仍留待分析，冷却后可触发',()=>{
  const b=new CandidateBuilder(triggerSeed);
  b.accept({...segment,origin:'ASR',providerRevision:1},0);
  b.accept({...segment,revision:2,origin:'HUMAN',providerRevision:1},100);
  b.covered([{id:'s1',revision:1}],200);assert.equal(b.size,1);assert.equal(b.due(500),undefined);
  assert.equal(b.due(9000)?.[0]?.revision,2);
});
