import {Subject,bufferTime,filter} from 'rxjs';
import type {Segment,SegmentRef} from './state.js';

export interface TriggerConfig {silenceMs:number;maxWaitMs:number;minChars:number;maxChars:number;cooldownMs:number}
export const triggerSeed:TriggerConfig={silenceMs:1500,maxWaitMs:8000,minChars:40,maxChars:500,cooldownMs:3000};
// seed供首次数据库初始化和测试使用；生产由配置快照显式注入。
export class CandidateBuilder {
  private pending=new Map<string,Segment>(); private firstAt=0; private lastAt=0; private lastSuccess=-Infinity;
  constructor(private readonly config:TriggerConfig) {}
  accept(segment:Segment,now:number):void {
    if (!this.pending.size)this.firstAt=now;
    this.pending.set(segment.id,{...segment});this.lastAt=now;
  }
  due(now:number):Segment[]|undefined {
    if (!this.pending.size||now-this.lastSuccess<this.config.cooldownMs)return;
    const segments=[...this.pending.values()].sort((a,b)=>a.startMs-b.startMs||a.id.localeCompare(b.id));
    const chars=segments.reduce((n,s)=>n+[...s.text].length,0);
    const question=segments.some(s=>/[？?]|需要确认|截止|风险|决定|怎么处理|是否/.test(s.text));
    if ((now-this.lastAt>=this.config.silenceMs&&chars>=this.config.minChars)||
        now-this.firstAt>=this.config.maxWaitMs||chars>=this.config.maxChars||question)return segments;
    return;
  }
  covered(refs:readonly SegmentRef[],now:number):void {
    for(const r of refs)if(this.pending.get(r.id)?.revision===r.revision)this.pending.delete(r.id);
    this.lastSuccess=now;
    if(this.pending.size)this.firstAt=now; // remaining revisions retain a bounded next deadline
  }
  clear(){this.pending.clear();}
  get size(){return this.pending.size;}
}
export class CandidatePipeline {
  private readonly input=new Subject<Segment>();
  private readonly subscription;
  private readonly timer:ReturnType<typeof setInterval>;
  constructor(readonly builder:CandidateBuilder,onCandidate:(s:Segment[])=>void,clock=()=>performance.now()) {
    this.subscription=this.input.pipe(bufferTime(1000),filter(batch=>batch.length>0))
      .subscribe(batch=>{const now=clock();for(const s of batch)builder.accept(s,now);});
    this.timer=setInterval(()=>{const candidate=builder.due(clock());if(candidate)onCandidate(candidate);},250);
    this.timer.unref();
  }
  push(segment:Segment){this.input.next({...segment});}
  dispose(){clearInterval(this.timer);this.subscription.unsubscribe();this.input.complete();this.builder.clear();}
}
