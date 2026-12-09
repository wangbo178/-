import {createAssistantMessageEventStream,type AssistantMessage} from '@earendil-works/pi-ai';
import {DomainError} from '../../contracts/errors.js';
import {deepInstructions,insightInstructions,insightJson,type InsightRef} from '../../contracts/insights.js';
import type {ModelUsage} from '../../contracts/model-gateway.js';
import type {Executor,Snapshot} from '../meeting/scheduler.js';
import {createIsolatedPiSession,createMemoryModelRuntime} from './session.js';

export type ModelBridge=(taskId:string,refs:InsightRef[],signal:AbortSignal,kind:'insight'|'deep',focus:string,knowledgeKbId?:string)=>Promise<{text:string;usage:ModelUsage}>;
const rates={input:0,output:0,cacheRead:0,cacheWrite:0,total:0};
let runtimePromise:ReturnType<typeof createMemoryModelRuntime>|undefined;
function runtime(){
  return runtimePromise??=(async()=>{
    const r=await createMemoryModelRuntime();
    r.registerProvider('raccoon-ipc',{baseUrl:'https://ipc.invalid',api:'openai-completions',
      models:[{id:'meeting-insight',name:'Raccoon Desktop IPC',reasoning:false,input:['text'],
        cost:{input:0,output:0,cacheRead:0,cacheWrite:0},contextWindow:24_000,maxTokens:1024}]});
    return r;
  })();
}
export class PiInsightExecutor implements Executor{
  constructor(private readonly bridge:ModelBridge){}
  async execute(snapshot:Snapshot,signal:AbortSignal){
    const models=await runtime();
    signal.throwIfAborted();
    const model=models.getModel('raccoon-ipc','meeting-insight');
    if(!model)throw new DomainError('MODEL_GATEWAY_NOT_CONFIGURED','分析模型未配置',503);
    const kind=snapshot.kind==='deep'?'deep':'insight';
    const session=await createIsolatedPiSession({cwd:process.cwd(),model,runtime:models,systemPrompt:kind==='deep'?deepInstructions:insightInstructions});
    const evidence=snapshot.segments.map(s=>({id:s.id,revision:s.revision}));
    let called=false,bridgeError:unknown;
    session.agent.getApiKey=()=>undefined;
    session.agent.streamFunction=(_model,_context,options)=>{
      const stream=createAssistantMessageEventStream();
      const stop=options?.signal?AbortSignal.any([signal,options.signal]):signal;
      const summary:AssistantMessage={role:'assistant',content:[],api:model.api,provider:model.provider,model:model.id,
        usage:{input:0,output:0,totalTokens:0,cacheRead:0,cacheWrite:0,cost:{...rates}},stopReason:'stop',timestamp:Date.now()};
      stream.push({type:'start',partial:summary});
      void (async()=>{
        try{
          if(called)throw new DomainError('MODEL_TURN_LIMIT','会议分析仅允许一次模型调用');
          called=true;stop.throwIfAborted();
          const {text,usage}=await this.bridge(snapshot.taskId,evidence,stop,kind,snapshot.question,snapshot.knowledgeKbId);
          stop.throwIfAborted();
          summary.content=[{type:'text',text}];
          summary.usage.input=usage.prompt_tokens;
          summary.usage.output=usage.completion_tokens;
          summary.usage.totalTokens=usage.total_tokens;
          stream.push({type:'done',reason:'stop',message:summary});
        }catch(error){
          bridgeError=error;
          const reason=stop.aborted?'aborted':'error';
          summary.stopReason=reason;summary.errorMessage='模型请求未完成';
          stream.push({type:'error',reason,error:summary});
        }
      })();
      return stream;
    };
    const abort=()=>session.agent.abort();
    signal.addEventListener('abort',abort,{once:true});
    try{
      signal.throwIfAborted();
      await session.agent.prompt(JSON.stringify({segments:evidence}));
      if(bridgeError)throw bridgeError;
      signal.throwIfAborted();
      const answer=session.agent.state.messages.filter(m=>m.role==='assistant').at(-1);
      if(!answer||!('stopReason' in answer)||answer.stopReason!=='stop')
        throw new DomainError('ANALYSIS_FAILED','未收到完整的模型建议');
      const content=(answer as AssistantMessage).content;
      if(content.length!==1||content[0]?.type!=='text')throw new DomainError('INVALID_INSIGHT','模型建议格式无效');
      const result=insightJson(content[0].text);
      if((result.kind==='deep')!==(kind==='deep'))throw new DomainError('INVALID_INSIGHT','分析结果类型不匹配');
      return result;
    }finally{signal.removeEventListener('abort',abort);session.dispose();}
  }
}
