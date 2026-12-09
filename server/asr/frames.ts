import {DomainError} from '../../contracts/errors.js';
import {maxAsrSegmentMs} from '../../contracts/asr.js';

export class FrameSequence{
  private sequence=0;
  private origin:number|undefined;
  private sent=0;
  private clockStart:number|undefined;
  constructor(private readonly now:()=>number=()=>performance.now()){}
  get lastSeq(){return this.sequence;}
  get startMs(){return this.origin;}
  get sentMs(){return this.sent;}
  accept(raw:Buffer):Buffer{
    if(raw.length<14)throw new DomainError('ASR_PROTOCOL','音频帧过短');
    const seq=raw.readUInt32LE(),start=raw.readBigUInt64LE(4),duration=raw.readUInt16LE(12);
    if(start>86_400_000n||seq!==this.sequence+1||duration<20||duration>100||duration%20!==0||raw.length!==14+duration*32)
      throw new DomainError('ASR_PROTOCOL','音频帧格式或序号无效');
    const time=Number(start);
    const origin=this.origin??time;
    if(Math.abs(time-(origin+this.sent))>2)throw new DomainError('ASR_AUDIO_GAP','音频间断需开启新流');
    const clock=this.clockStart??this.now();
    if(this.sent+duration>maxAsrSegmentMs||this.sent+duration>this.now()-clock+1500)
      throw new DomainError('ASR_FRAME_LIMIT','音频流已达到时长或速率限制');
    this.sequence=seq;this.origin=origin;this.sent+=duration;this.clockStart=clock;
    return raw.subarray(14);
  }
}
