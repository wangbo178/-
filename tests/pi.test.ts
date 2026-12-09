import {test} from 'node:test';import assert from 'node:assert/strict';
import {mkdtemp,readdir,rm,writeFile} from 'node:fs/promises';import {tmpdir} from 'node:os';import {join} from 'node:path';
import {createIsolatedPiSession,createMemoryModelRuntime} from '../agent/pi/session.js';
import {PiInsightExecutor} from '../agent/pi/insight-executor.js';
import {randomUUID} from 'node:crypto';
test('真实Pi SDK采用内存会话、禁用默认工具、不读取项目指令或写会话文件',async()=>{
  const cwd=await mkdtemp(join(tmpdir(),'raccoon-sdk-test-'));
  try{
    await writeFile(join(cwd,'AGENTS.md'),'THIS_UNTRUSTED_INSTRUCTION_MUST_NOT_LOAD');
    const runtime=await createMemoryModelRuntime();const model=runtime.getModels()[0];assert.ok(model);
    const session=await createIsolatedPiSession({cwd,model,runtime,systemPrompt:'浣熊受控会话测试，不发出模型请求。'});
    try{
      assert.deepEqual(session.getActiveToolNames(),[]);
      assert.equal(session.systemPrompt.includes('THIS_UNTRUSTED_INSTRUCTION_MUST_NOT_LOAD'),false);
      assert.deepEqual((await readdir(cwd)).sort(),['AGENTS.md']);
    }finally{session.dispose();}
  }finally{await rm(cwd,{recursive:true,force:true});}
});
test('Pi 在内存会话通过桌面代理输出结构化建议',async()=>{
  const id=randomUUID(),taskId=randomUUID();
  const draft={kind:'risk',text:'确认截止时间。',refs:[{id,revision:2}]};
  let calls=0;
  const pi=new PiInsightExecutor(async (task,refs,signal)=>{
    calls++;assert.equal(task,taskId);assert.deepEqual(refs,draft.refs);assert.equal(signal.aborted,false);
    return {text:JSON.stringify(draft),usage:{prompt_tokens:4,completion_tokens:3,total_tokens:7}};
  });
  const result=await pi.execute({taskId,kind:'quick',question:'',topic:0,generation:0,
    segments:[{id,revision:2,providerRevision:2,origin:'ASR',track:'local_mic',startMs:0,endMs:1000,text:'截止时间还没有确认'}]},
    AbortSignal.timeout(3000));
  assert.equal(calls,1);assert.deepEqual(result,draft);
});
