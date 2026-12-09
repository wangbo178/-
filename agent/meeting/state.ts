import {createHash} from 'node:crypto';
import {DomainError} from '../../contracts/errors.js';

export type Track = 'local_mic'|'remote_app'|'remote_device';
export interface Segment {
  id:string; revision:number; providerRevision:number; origin:'ASR'|'HUMAN';
  track:Track; startMs:number; endMs:number; text:string;
}
export interface ProviderSegment {id:string; revision:number; track:Track; startMs:number; endMs:number; text:string}
export interface SegmentRef {id:string;revision:number}
export type MeetingStatus='RUNNING'|'PAUSED'|'ENDED';

export class MeetingState {
  readonly segments = new Map<string,Segment>();
  status:MeetingStatus='RUNNING'; topicEpoch=0; generation=0;
  constructor(readonly meetingId:string,readonly maxSegments=2000) {}
  applyConfirmed(input:ProviderSegment):boolean{
    validateSegment(input);
    const old=this.segments.get(input.id);
    if(old&&input.revision<=old.revision)return false;
    if(!old&&this.segments.size>=this.maxSegments){
      const oldest=this.segments.keys().next().value;
      if(oldest!==undefined)this.segments.delete(oldest);
    }
    this.segments.set(input.id,{...input,origin:'ASR',providerRevision:input.revision});
    return true;
  }
  applyProvider(input:ProviderSegment): 'APPLIED'|'DUPLICATE'|'STALE'|'HUMAN_PRESERVED' {
    if (this.status!=='RUNNING') throw new DomainError('MEETING_NOT_RUNNING','会议未运行');
    validateSegment(input);
    const old=this.segments.get(input.id);
    if (old) {
      if (input.revision<old.providerRevision) return 'STALE';
      if (input.revision===old.providerRevision) {
        if (old.origin==='HUMAN') return 'HUMAN_PRESERVED';
        if (old.text!==input.text||old.startMs!==input.startMs||old.endMs!==input.endMs||old.track!==input.track)
          throw new DomainError('REVISION_CONFLICT','相同转写版本的内容不一致',409);
        return 'DUPLICATE';
      }
      if (old.origin==='HUMAN') {
        this.segments.set(input.id,{...old,providerRevision:input.revision});
        return 'HUMAN_PRESERVED';
      }
    } else if (this.segments.size>=this.maxSegments) throw new DomainError('BUFFER_FULL','转写内存已满，请保存后释放');
    this.segments.set(input.id,{...input,origin:'ASR',providerRevision:input.revision,revision:(old?.revision??0)+1});
    return 'APPLIED';
  }
  edit(id:string,text:string,expectedRevision:number):Segment {
    if (!text.trim()||text.length>32000) throw new DomainError('INVALID_INPUT','文本无效');
    const old=this.segments.get(id);
    if (!old||old.revision!==expectedRevision) throw new DomainError('VERSION_CONFLICT','转写已更新',409);
    const edited={...old,text,revision:old.revision+1,origin:'HUMAN' as const};
    this.segments.set(id,edited); return edited;
  }
  isCurrent(refs:readonly SegmentRef[],topic:number,generation:number):boolean {
    return this.status==='RUNNING'&&topic===this.topicEpoch&&generation===this.generation&&
      refs.every(r=>this.segments.get(r.id)?.revision===r.revision);
  }
  pause(){if(this.status==='RUNNING'){this.status='PAUSED';this.generation++;}}
  resume(){if(this.status!=='PAUSED')throw new DomainError('INVALID_STATE','会议不是暂停状态');this.status='RUNNING';}
  end(){this.status='ENDED';this.generation++;}
  switchTopic(){this.topicEpoch++;}
}

export function fingerprint(kind:string,topic:number,segments:readonly Segment[],question=''):string {
  return createHash('sha256').update(JSON.stringify([kind,topic,
    [...segments].map(s=>[s.id,s.revision]).sort((a,b)=>String(a[0]).localeCompare(String(b[0]))),question])).digest('hex');
}
function validateSegment(s:ProviderSegment):void {
  if (!s.id||s.id.length>128||!Number.isSafeInteger(s.revision)||s.revision<1||
      !['local_mic','remote_app','remote_device'].includes(s.track)||!s.text.trim()||s.text.length>32000||
      !Number.isSafeInteger(s.startMs)||!Number.isSafeInteger(s.endMs)||s.startMs<0||s.endMs<s.startMs)
    throw new DomainError('INVALID_SEGMENT','转写片段无效');
}
