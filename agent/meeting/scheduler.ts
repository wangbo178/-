import PQueue from 'p-queue';
import {randomUUID} from 'node:crypto';
import {MeetingState,fingerprint,type Segment,type SegmentRef} from './state.js';
import {allInsightRefs,type Insight} from '../../contracts/insights.js';
import {DomainError} from '../../contracts/errors.js';

export type AnalysisKind='quick'|'question'|'deep';
export interface Snapshot {taskId:string;kind:AnalysisKind;topic:number;generation:number;segments:readonly Segment[];question:string;knowledgeKbId?:string}
export type AnalysisResult={text:string;refs:SegmentRef[];kind?:undefined}|Insight;
export type Outcome={taskId:string;kind:AnalysisKind;state:'SUCCEEDED'|'CANCELLED'|'SUPERSEDED'|'EXPIRED'|'FAILED';result?:AnalysisResult;code?:string};
export interface Executor {execute(snapshot:Snapshot,signal:AbortSignal):Promise<AnalysisResult>}
interface Task {snapshot:Snapshot;key:string;abort:AbortController;enqueuedAt:number;running:boolean;superseded?:boolean}

export class AnalysisScheduler {
  private queue=new PQueue({concurrency:1});private deep=new PQueue({concurrency:1});private tasks=new Map<string,Task>();private succeeded=new Set<string>();
  constructor(private readonly meeting:MeetingState,private readonly executor:Executor,
    private readonly publish:(outcome:Outcome)=>void,private readonly deadlineMs=10000,private readonly deepDeadlineMs=30000){}
  enqueue(kind:AnalysisKind,segments:readonly Segment[],question='',knowledgeKbId?:string):string {
    if(this.meeting.status!=='RUNNING')throw new DomainError('MEETING_NOT_RUNNING','会议未运行');
    const key=fingerprint(kind,this.meeting.topicEpoch,segments,knowledgeKbId?JSON.stringify([question,knowledgeKbId]):question);
    const duplicate=[...this.tasks.values()].find(t=>t.key===key&&!t.abort.signal.aborted);
    if(duplicate)return duplicate.snapshot.taskId;
    if(this.succeeded.has(key))return 'already-published';
    if(kind==='question'&&[...this.tasks.values()].filter(t=>t.snapshot.kind==='question'&&!t.running&&!t.abort.signal.aborted).length>=4)
      throw new DomainError('QUEUE_FULL','问题队列已满');
    for(const task of this.tasks.values()){
      if(task.snapshot.kind==='deep'&&kind==='deep'&&!task.running){task.superseded=true;task.abort.abort();}
      if(kind!=='deep'&&task.snapshot.kind==='quick'&&(!task.running||kind==='question'))task.abort.abort();
    }
    const snapshot:Snapshot={taskId:randomUUID(),kind,topic:this.meeting.topicEpoch,generation:this.meeting.generation,
      segments:segments.map(s=>({...s})),question,...(knowledgeKbId?{knowledgeKbId}:{})};
    const task:Task={snapshot,key,abort:new AbortController(),enqueuedAt:performance.now(),running:false};
    this.tasks.set(snapshot.taskId,task);
    void (kind==='deep'?this.deep:this.queue).add(()=>this.run(task),{priority:kind==='question'?100:40,signal:task.abort.signal})
      .catch(()=>{if(!task.running)this.publish({taskId:snapshot.taskId,kind,state:task.superseded?'SUPERSEDED':'CANCELLED'});})
      .finally(()=>this.tasks.delete(snapshot.taskId));
    return snapshot.taskId;
  }
  cancelStale():void {
    for(const task of this.tasks.values())if(!this.current(task)){task.superseded=true;task.abort.abort();}
  }
  cancelAll(){for(const task of this.tasks.values())task.abort.abort();}
  async idle(){await Promise.all([this.queue.onIdle(),this.deep.onIdle()]);}
  get pendingCount(){return [...this.tasks.values()].filter(t=>!t.abort.signal.aborted).length;}
  get mainPending(){return [...this.tasks.values()].filter(t=>t.snapshot.kind!=='deep'&&!t.abort.signal.aborted).length;}
  private current(t:Task){return this.meeting.isCurrent(t.snapshot.segments,t.snapshot.topic,t.snapshot.generation);}
  private async run(t:Task):Promise<void>{
    t.running=true;
    const {kind,taskId}=t.snapshot;
    const remaining=Math.ceil((kind==='deep'?this.deepDeadlineMs:this.deadlineMs)-(performance.now()-t.enqueuedAt));
    if(remaining<=0){this.publish({taskId,kind,state:'EXPIRED'});return;}
    if(!this.current(t)){this.publish({taskId,kind,state:'SUPERSEDED'});return;}
    const deadline=AbortSignal.timeout(remaining);
    const signal=AbortSignal.any([t.abort.signal,deadline]);
    let onAbort:()=>void=()=>{};
    try {
      const cancelled=new Promise<never>((_,reject)=>{
        onAbort=()=>reject(new DomainError('CANCELLED','任务已取消'));
        if(signal.aborted)onAbort();else signal.addEventListener('abort',onAbort,{once:true});
      });
      // Executor必须每任务隔离会话；未响应abort的旧调用仍不能复用同一Pi实例。
      const result=await Promise.race([this.executor.execute(t.snapshot,signal),cancelled]);
      if(signal.aborted)throw new DomainError('CANCELLED','任务已取消');
      if(!this.current(t)){this.publish({taskId,kind,state:'SUPERSEDED'});return;}
      const refs=result.kind===undefined?result.refs:allInsightRefs(result);
      if((result.kind==='deep'&&kind!=='deep')||(kind==='deep'&&result.kind!=='deep')||
        (result.kind==='none'?(result.text!==''||result.refs.length!==0):!result.text.trim())||
        result.text.length>4000||!refs.every(r=>t.snapshot.segments.some(s=>s.id===r.id&&s.revision===r.revision)))
        throw new DomainError('INVALID_RESULT','分析结果或引用无效');
      // An explicit request with knowledge may see a different publication or ACL after a prior successful draft.
      if(!t.snapshot.knowledgeKbId)this.succeeded.add(t.key);
      if(this.succeeded.size>1000)this.succeeded.delete(this.succeeded.values().next().value!);
      this.publish({taskId,kind,state:'SUCCEEDED',result});
    }catch(e){this.publish({taskId,kind,state:t.superseded?'SUPERSEDED':t.abort.signal.aborted?'CANCELLED':deadline.aborted?'EXPIRED':'FAILED',code:e instanceof DomainError?e.code:'ANALYSIS_FAILED'});}
    finally{signal.removeEventListener('abort',onAbort);}
  }
}
