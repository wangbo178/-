import {decodeEnvelope,PROTOCOL_VERSION,textField,type Envelope} from '../../contracts/protocol.js';
import {DomainError} from '../../contracts/errors.js';
import {MeetingState,type ProviderSegment} from '../meeting/state.js';
import type {Segment} from '../meeting/state.js';
import {AnalysisScheduler,type Outcome} from '../meeting/scheduler.js';
import {CandidateBuilder,CandidatePipeline,triggerSeed} from '../meeting/candidates.js';
import {PiInsightExecutor} from '../pi/insight-executor.js';
import {isUuid} from '../../contracts/meeting-events.js';
import type {ModelUsage} from '../../contracts/model-gateway.js';
import type {InsightRef} from '../../contracts/insights.js';

type Call={resolve:(v:{text:string;usage:ModelUsage})=>void;reject:(e:unknown)=>void;cleanup:()=>void};

// Host首阶段实现握手、状态及转写归并；未配置云Gateways时不生成假建议。
export class AgentHost {
  private connection='';private incoming=0;private outgoing=0;private meeting:MeetingState|undefined;
  private scheduler:AnalysisScheduler|undefined;
  private pipeline:CandidatePipeline|undefined;
  private readonly calls=new Map<string,Call>();
  private nextAttempt=0;
  private failures=0;
  constructor(private readonly send:(message:Envelope)=>void){}
  handle(line:string):void{
    let message:Envelope;
    try{message=decodeEnvelope(line);}catch(e){this.error('',e);return;}
    try{
      if(message.type==='hello'){
        if(this.connection)throw new DomainError('ALREADY_INITIALIZED','连接已握手');
        const nonce=textField(message.payload,'nonce',128);
        this.connection=message.connection_id;this.incoming=message.sequence;
        this.reply('ready',message.request_id,{nonce,host_version:'0.1.0',capabilities:['transcript.reducer','session.lifecycle','analysis.desktop-bridge'],analysis_ready:false});return;
      }
      if(!this.connection||message.connection_id!==this.connection)throw new DomainError('HANDSHAKE_REQUIRED','请先完成握手');
      if(message.sequence<=this.incoming){this.reply('ack',message.request_id,{level:'received',duplicate:true});return;}
      if(message.sequence!==this.incoming+1)throw new DomainError('SEQUENCE_GAP','IPC序号不连续');
      this.incoming=message.sequence;
      if(message.type==='session.start'){
        if(!message.session_id)throw new DomainError('INVALID_INPUT','缺少会议ID');
        if(this.meeting&&this.meeting.status!=='ENDED')throw new DomainError('SESSION_ALREADY_ACTIVE','已有会议会话');
        this.resetAnalysis();
        this.meeting=new MeetingState(message.session_id);this.reply('session.started',message.request_id,{state:'RUNNING',persistence:'NOT_CONNECTED'});return;
      }
      if(!this.meeting||message.session_id!==this.meeting.meetingId)throw new DomainError('SESSION_NOT_FOUND','会议不存在');
      switch(message.type){
        case 'analysis.enable':this.enableAnalysis(message.payload.quick!==false);this.reply('ack',message.request_id,{level:'received'});break;
        case 'analysis.disable':this.resetAnalysis();this.reply('ack',message.request_id,{level:'received'});break;
        case 'analysis.gateway.reply':this.acceptGateway(message.payload);break;
        case 'analysis.deep':{
          if(!this.scheduler)throw new DomainError('ANALYSIS_DISABLED','请先开启分析');
          const focus=message.payload.focus;
          if(typeof focus!=='string'||!focus.trim()||focus.length>600)throw new DomainError('INVALID_INPUT','请输入深度分析重点');
          const kb=message.payload.knowledgeKbId;
          if(kb!==undefined&&kb!==null&&!isUuid(kb))throw new DomainError('INVALID_INPUT','知识库选择无效');
          const segments=this.pick([...this.meeting.segments.values()].slice(-48),24,16500);
          if(!segments.length)throw new DomainError('INSUFFICIENT_TRANSCRIPT','还没有可分析的已保存转写');
          const id=this.scheduler.enqueue('deep',segments,focus.trim(),typeof kb==='string'?kb:undefined);
          this.reply('analysis.queued',message.request_id,{taskId:id,kind:'deep'});
          break;
        }
        case 'transcript.confirmed':{
          const segment=this.segment(message.payload);
          if(this.meeting.applyConfirmed(segment)){
            this.scheduler?.cancelStale();
            if(message.payload.replay!==true)this.pipeline?.push(this.meeting.segments.get(segment.id)!);
          }
          break;
        }
        case 'transcript.final':case 'transcript.revision':{
          const result=this.meeting.applyProvider(this.segment(message.payload));
          this.reply('ack',message.request_id,{level:'received',result,segment_count:this.meeting.segments.size,persistence:'NOT_CONNECTED'});break;
        }
        case 'session.pause':this.meeting.pause();this.resetAnalysis();this.reply('session.state',message.request_id,{state:this.meeting.status});break;
        case 'session.resume':this.meeting.resume();this.reply('session.state',message.request_id,{state:this.meeting.status});break;
        case 'session.end':this.meeting.end();this.resetAnalysis();this.reply('session.state',message.request_id,{state:'ENDED',archived:false});break;
        case 'question.ask':throw new DomainError('MODEL_GATEWAY_NOT_CONFIGURED','云模型网关尚未接入',503);
        default:throw new DomainError('UNKNOWN_MESSAGE','不支持的IPC消息');
      }
    }catch(e){this.error(message.request_id,e);}
  }
  dispose(){this.resetAnalysis();}
  private segment(p:Record<string,unknown>):ProviderSegment{
    if(typeof p.revision!=='number'||typeof p.start_ms!=='number'||typeof p.end_ms!=='number'||
       !['local_mic','remote_app','remote_device'].includes(String(p.source)))throw new DomainError('INVALID_SEGMENT','转写字段无效');
    return {id:textField(p,'segment_id',128),text:textField(p,'text'),revision:p.revision,startMs:p.start_ms,endMs:p.end_ms,
      track:p.source as ProviderSegment['track']};
  }
  private enableAnalysis(quick:boolean){
    const meeting=this.meeting!;
    if(meeting.status!=='RUNNING'||!isUuid(meeting.meetingId))throw new DomainError('MEETING_NOT_RUNNING','会议未运行');
    let scheduler=this.scheduler;
    if(!scheduler){
      const controller=new AnalysisScheduler(meeting,new PiInsightExecutor((taskId,refs,signal,kind,focus,kb)=>this.requestModel(taskId,refs,signal,kind,focus,kb)),
      (outcome:Outcome)=>{
        if(this.scheduler!==controller)return;
        if(outcome.kind==='quick'&&outcome.state==='SUCCEEDED'){
          this.failures=0;
          this.pipeline?.builder.covered(this.quickEvidence,performance.now());
        }else if(outcome.kind==='quick'&&(outcome.state==='FAILED'||outcome.state==='EXPIRED')){
          this.nextAttempt=performance.now()+Math.min(60_000,5000*2**this.failures++);
        }
        this.reply('analysis.outcome',outcome.taskId,{kind:outcome.kind,state:outcome.state,result:outcome.result,code:outcome.code});
      },25_000);
      scheduler=controller;this.scheduler=scheduler;
    }
    if(!quick||this.pipeline)return;
    const current=scheduler;
    this.pipeline=new CandidatePipeline(new CandidateBuilder(triggerSeed),segments=>{
      if(this.scheduler!==current||current.mainPending>0||meeting.status!=='RUNNING'||performance.now()<this.nextAttempt)return;
      const selected=this.pick(segments,16,9500);
      if(!selected.length){
        this.pipeline?.builder.covered(segments,performance.now());
        return;
      }
      this.quickEvidence=selected;
      current.enqueue('quick',selected);
    });
  }
  private quickEvidence:ProviderSegment[]=[];
  private pick(segments:readonly Segment[],max:number,bytesMax:number){
    const selected:Segment[]=[];
    let bytes=0;
    for(const s of segments.slice().reverse()){
      const size=Buffer.byteLength(JSON.stringify(s));
      if(!isUuid(s.id)||size+bytes>bytesMax)continue;
      selected.push(s);bytes+=size;
      if(selected.length>=max)break;
    }
    return selected.reverse();
  }
  private resetAnalysis(){
    const active=this.scheduler;
    this.scheduler=undefined;this.pipeline?.dispose();this.pipeline=undefined;
    active?.cancelAll();this.failures=0;this.nextAttempt=0;this.quickEvidence=[];
  }
  private requestModel(taskId:string,sourceRefs:InsightRef[],signal:AbortSignal,kind:'insight'|'deep',focus:string,knowledgeKbId?:string){
    return new Promise<{text:string;usage:ModelUsage}>((resolve,reject)=>{
      const id=this.meeting!.meetingId;
      const abort=()=>{
        this.calls.delete(taskId);
        if(this.meeting?.meetingId===id)this.reply('analysis.gateway.cancel',taskId,{taskId});
        reject(new DomainError('CANCELLED','任务已取消'));
      };
      if(signal.aborted){abort();return;}
      this.calls.set(taskId,{resolve,reject,cleanup:()=>signal.removeEventListener('abort',abort)});
      signal.addEventListener('abort',abort,{once:true});
      this.reply('analysis.gateway.request',taskId,{taskId,sourceRefs,kind,focus,...(knowledgeKbId?{knowledgeKbId}:{})});
    });
  }
  private acceptGateway(p:Record<string,unknown>){
    if(typeof p.taskId!=='string')return;
    const call=this.calls.get(p.taskId);
    if(!call)return;
    this.calls.delete(p.taskId);call.cleanup();
    if(p.ok!==true){call.reject(new DomainError(typeof p.code==='string'?p.code:'MODEL_UNAVAILABLE','会议分析暂不可用'));return;}
    const u=p.usage as Partial<ModelUsage>|undefined;
    const valid=(v:unknown)=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=0&&v<=10_000_000;
    if(typeof p.text!=='string'||p.text.length>65536||!u||!valid(u.prompt_tokens)||!valid(u.completion_tokens)||
      !valid(u.total_tokens)||(u.prompt_tokens!+u.completion_tokens!)!==u.total_tokens){
      call.reject(new DomainError('MODEL_UPSTREAM_PROTOCOL','模型用量或内容无效'));return;
    }
    call.resolve({text:p.text,usage:u as ModelUsage});
  }
  heartbeat(){if(this.connection)this.reply('heartbeat','heartbeat',{state:this.meeting?.status??'IDLE'});}
  private error(request:string,e:unknown){this.reply('error',request,{code:e instanceof DomainError?e.code:'HOST_ERROR',message:e instanceof DomainError?e.message:'宿主处理失败'});}
  private reply(type:string,request:string,payload:Record<string,unknown>){this.send({protocol_version:PROTOCOL_VERSION,type,request_id:request||'invalid',
    session_id:this.meeting?.meetingId??'',connection_id:this.connection||'uninitialized',sequence:++this.outgoing,payload});}
}
