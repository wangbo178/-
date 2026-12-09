import {createHash,randomUUID} from 'node:crypto';
import type {Pool,RowDataPacket} from 'mysql2/promise';
import {DomainError} from '../../contracts/errors.js';
import {authorize,type Principal} from '../authz/permissions.js';
import {verifyMeetingGrants} from './meeting-writes.js';
import {isUint64,isUuid,uint64Max,type BatchReceipt,type EventAck,type EventPage,type MeetingEventInput,
  type ProducerCursor,type TranscriptPage} from '../../contracts/meeting-events.js';
import {ensureTranscriptProjection,projectTranscript,readProjectedPage} from './transcript-projection.js';

function owner(principal:Principal,row:RowDataPacket|undefined){
  if(!principal.enabled||!row||row.tenant_id!==principal.tenantId||row.owner_id!==principal.userId)
    throw new DomainError('MEETING_NOT_FOUND','会议不存在',404);
  return {tenantId:principal.tenantId,ownerId:principal.userId};
}
const object=(value:unknown)=>(typeof value==='string'?JSON.parse(value):value) as Record<string,unknown>;
export const clientMeetingKinds=['transcript.final','transcript.revision','capture.gap','meeting.note'] as const;
function validateContent(event:MeetingEventInput){
  const validText=(value:unknown,max:number)=>typeof value==='string'&&value.length<=max&&value.trim().length>0;
  const fixedKeys=(keys:string[])=>Object.keys(event.payload).length===keys.length&&keys.every(k=>Object.hasOwn(event.payload,k));
  const millis=(value:unknown):value is number=>typeof value==='number'&&Number.isSafeInteger(value)&&value>=0;
  const p=event.payload;
  if(event.kind==='meeting.note'){
    if(fixedKeys(['text'])&&validText(p.text,2000))return;
    throw new DomainError('INVALID_EVENT','会议备注无效');
  }
  const track=typeof p.source==='string'&&['local_mic','remote_app','remote_device'].includes(p.source);
  if(!track||!millis(p.start_ms)||!millis(p.end_ms)||p.end_ms<p.start_ms)
    throw new DomainError('INVALID_EVENT','轨道或时间戳无效');
  if(event.kind==='transcript.final'||event.kind==='transcript.revision'){
    if(fixedKeys(['segment_id','revision','source','start_ms','end_ms','text'])&&validText(p.segment_id,128)&&validText(p.text,32000)&&
      millis(p.revision)&&(event.kind==='transcript.final'?p.revision===1:p.revision>=2))return;
  }else if(event.kind==='capture.gap'&&fixedKeys(['source','start_ms','end_ms','reason'])&&validText(p.reason,64))return;
  throw new DomainError('INVALID_EVENT','不接受此事件类型或内容');
}
function canonical(value:unknown):string{
  if(value===null||typeof value!=='object')return JSON.stringify(value)??'null';
  if(Array.isArray(value))return `[${value.map(canonical).join(',')}]`;
  return `{${Object.keys(value).sort().map(k=>`${JSON.stringify(k)}:${canonical((value as Record<string,unknown>)[k])}`).join(',')}}`;
}
export class EventCommitter{
  constructor(private readonly pool:Pool,private readonly timedGrants=false,readonly syncProjection=false){}
  async commitBatch(principal:Principal,events:readonly MeetingEventInput[],batchId=events[0]?.eventId):Promise<{acks:EventAck[]}>{
    if(!principal.enabled||events.length<1||events.length>100)throw new DomainError('INVALID_EVENT_BATCH','事件批次无效');
    const meetingId=events[0]!.meetingId;
    if(!isUuid(meetingId)||!isUuid(batchId)||batchId!==events[0]?.eventId||events.some(e=>e.meetingId!==meetingId)||
      Buffer.byteLength(JSON.stringify({batchId,events}))>512*1024)throw new DomainError('INVALID_EVENT_BATCH','会议事件批次无效或过大');
    const ids=new Set<string>();
    for(const e of events){
      if(!isUuid(e.eventId)||!isUuid(e.producerId)||e.producerId===meetingId||!isUint64(e.producerEpoch)||e.producerEpoch==='0'||
        !isUint64(e.producerSeq)||e.producerSeq==='0'||!e.payload||typeof e.payload!=='object'||Array.isArray(e.payload)||ids.has(e.eventId)||
        Buffer.byteLength(JSON.stringify(e.payload))>256*1024)throw new DomainError('INVALID_EVENT','会议事件格式无效');
      ids.add(e.eventId);
      validateContent(e);
    }
    const batchHash=this.syncProjection?createHash('sha256').update(canonical(events)).digest('hex'):undefined;
    const connection=await this.pool.getConnection();
    try{
      await connection.beginTransaction();
      const [meetings]=await connection.execute<RowDataPacket[]>(`SELECT tenant_id,owner_id,status,CAST(last_event_seq AS CHAR) AS last_event_seq
        FROM meetings WHERE meeting_id=? FOR UPDATE`,[meetingId]);
      const meeting=meetings[0];
      authorize(principal,['meeting.event.write'],owner(principal,meeting));
      if(this.timedGrants)await verifyMeetingGrants(connection,principal,['meeting.event.write'],true);
      if(batchHash){
        const [receipts]=await connection.execute<RowDataPacket[]>(`SELECT request_hash,acks_json FROM meeting_batch_receipts
          WHERE meeting_id=? AND batch_id=?`,[meetingId,batchId]);
        if(receipts[0]){
          if(receipts[0].request_hash!==batchHash)throw new DomainError('IDEMPOTENCY_CONFLICT','批次标识已用于不同内容',409);
          const acks=receiptAcks(receipts[0].acks_json);await connection.commit();return {acks};
        }
      }
      let next=BigInt(String(meeting!.last_event_seq));let changed=false,replayed=false;const acks:EventAck[]=[];
      let transcriptReady=false;
      for(const event of events){
        const serialized=JSON.stringify(event.payload);
        if(serialized===undefined)throw new DomainError('INVALID_EVENT','会议事件内容不可序列化');
        const normalized=JSON.parse(serialized) as Record<string,unknown>;
        const body=canonical(normalized);const contentHash=createHash('sha256').update(body).digest('hex');
        const [existing]=await connection.execute<RowDataPacket[]>(`SELECT CAST(event_seq AS CHAR) AS event_seq,producer_id,
          CAST(producer_epoch AS CHAR) AS producer_epoch,CAST(producer_seq AS CHAR) AS producer_seq,kind,payload_json
          FROM meeting_events WHERE meeting_id=? AND event_id=?`,[meetingId,event.eventId]);
        if(existing.length){
          if(batchHash&&changed)throw mixedBatch();
          const old=existing[0]!;const oldPayload=object(old.payload_json);
          if(old.producer_id!==event.producerId||String(old.producer_epoch)!==event.producerEpoch||
            String(old.producer_seq)!==event.producerSeq||old.kind!==event.kind||createHash('sha256').update(canonical(oldPayload)).digest('hex')!==contentHash)
            throw new DomainError('IDEMPOTENCY_CONFLICT','事件ID已被不同内容使用',409);
          replayed=true;acks.push({eventId:event.eventId,eventSeq:String(old.event_seq)});continue;
        }
        // Before v21 event receipts existed without a batch boundary. Replaying
        // them must not turn an old identifier into permission to append new work.
        if(batchHash&&replayed)throw mixedBatch();
        if(meeting!.status!=='ACTIVE'&&meeting!.status!=='PAUSED')throw new DomainError('MEETING_CLOSED','会议不接受新事件',409);
        if(meeting!.status==='PAUSED'&&event.kind!=='meeting.note')throw new DomainError('MEETING_PAUSED','暂停期间不接受新转写',409);
        if(next===uint64Max)throw new DomainError('MEETING_SEQUENCE_LIMIT','会议序号已到上限',409);
        const [producerEvents]=await connection.execute<RowDataPacket[]>(`SELECT event_id FROM meeting_events
          WHERE meeting_id=? AND producer_id=? AND producer_epoch=CAST(CAST(? AS CHAR) AS UNSIGNED)
          AND producer_seq=CAST(CAST(? AS CHAR) AS UNSIGNED)`,
        [meetingId,event.producerId,event.producerEpoch,event.producerSeq]);
        if(producerEvents.length)throw new DomainError('PRODUCER_SEQUENCE_CONFLICT','生产者序号已用于其他事件',409);
        const [cursors]=await connection.execute<RowDataPacket[]>(`SELECT CAST(last_producer_seq AS CHAR) AS last_producer_seq FROM event_producer_cursors
          WHERE meeting_id=? AND producer_id=? AND producer_epoch=CAST(CAST(? AS CHAR) AS UNSIGNED) FOR UPDATE`,[meetingId,event.producerId,event.producerEpoch]);
        const last=cursors.length?BigInt(String(cursors[0]!.last_producer_seq)):0n;const producerSeq=BigInt(event.producerSeq);
        if(producerSeq!==last+1n)throw new DomainError(producerSeq<=last?'PRODUCER_SEQUENCE_CONFLICT':'PRODUCER_SEQUENCE_GAP',
          producerSeq<=last?'生产者序号已提交过其他事件':`生产者序号不连续，期望${last+1n}`,409);
        next++;
        const transcript=this.syncProjection&&(event.kind==='transcript.final'||event.kind==='transcript.revision');
        if(transcript&&!transcriptReady){await ensureTranscriptProjection(connection,meetingId);transcriptReady=true;}
        if(transcript)await projectTranscript(connection,meetingId,next.toString(),normalized);
        await connection.execute(`INSERT INTO meeting_events(meeting_id,event_seq,event_id,producer_id,producer_epoch,producer_seq,kind,payload_json,created_at)
          VALUES(?,?,?,?,?,?,?,?,UTC_TIMESTAMP(3))`,[meetingId,next.toString(),event.eventId,event.producerId,event.producerEpoch,event.producerSeq,event.kind,serialized]);
        await connection.execute(`INSERT INTO event_outbox(outbox_id,aggregate_type,aggregate_id,event_type,payload_json,status,available_at)
          VALUES(?,'MEETING',?,? ,?,'PENDING',CURRENT_TIMESTAMP(3))`,[randomUUID(),meetingId,event.kind,
          JSON.stringify({eventId:event.eventId,eventSeq:next.toString(),meetingId})]);
        await connection.execute(`INSERT INTO event_producer_cursors(meeting_id,producer_id,producer_epoch,last_producer_seq)
          VALUES(?,?,?,?) ON DUPLICATE KEY UPDATE last_producer_seq=VALUES(last_producer_seq),updated_at=CURRENT_TIMESTAMP(3)`,
        [meetingId,event.producerId,event.producerEpoch,event.producerSeq]);
        changed=true;
        acks.push({eventId:event.eventId,eventSeq:next.toString()});
      }
      if(changed)await connection.execute(`UPDATE meetings SET last_event_seq=?,row_version=row_version+1 WHERE meeting_id=?`,[next.toString(),meetingId]);
      if(batchHash&&changed)await connection.execute(`INSERT INTO meeting_batch_receipts(meeting_id,batch_id,request_hash,acks_json) VALUES(?,?,?,?)`,
        [meetingId,batchId,batchHash,JSON.stringify(acks)]);
      await connection.commit();return {acks};
    }catch(error){await connection.rollback();throw error;}finally{connection.release();}
  }
  private async checkRead(principal:Principal,meetingId:string){
    if(!isUuid(meetingId))throw new DomainError('MEETING_NOT_FOUND','会议不存在',404);
    const [meetings]=await this.pool.execute<RowDataPacket[]>('SELECT tenant_id,owner_id FROM meetings WHERE meeting_id=?',[meetingId]);
    authorize(principal,['meeting.read'],owner(principal,meetings[0]));
  }
  async cursor(principal:Principal,meetingId:string,producerId:string,producerEpoch:string):Promise<ProducerCursor>{
    if(!isUuid(producerId)||producerId===meetingId||!isUint64(producerEpoch)||producerEpoch==='0')
      throw new DomainError('INVALID_PRODUCER','生产者或代次无效');
    await this.checkRead(principal,meetingId);
    const [rows]=await this.pool.execute<RowDataPacket[]>(`SELECT CAST(last_producer_seq AS CHAR) AS seq FROM event_producer_cursors
      WHERE meeting_id=? AND producer_id=? AND producer_epoch=CAST(CAST(? AS CHAR) AS UNSIGNED)`,[meetingId,producerId,producerEpoch]);
    return {producerId,producerEpoch,lastProducerSeq:String(rows[0]?.seq??'0')};
  }
  async receipt(principal:Principal,meetingId:string,eventId:string):Promise<EventAck>{
    if(!isUuid(eventId))throw missingReceipt();
    await this.checkRead(principal,meetingId);
    const [rows]=await this.pool.execute<RowDataPacket[]>(`SELECT CAST(event_seq AS CHAR) AS seq FROM meeting_events WHERE meeting_id=? AND event_id=?`,
      [meetingId,eventId]);
    if(!rows[0])throw missingReceipt();
    return {eventId,eventSeq:String(rows[0].seq)};
  }
  async batchReceipt(principal:Principal,meetingId:string,batchId:string):Promise<BatchReceipt>{
    if(!isUuid(batchId))throw missingReceipt();
    await this.checkRead(principal,meetingId);
    const [rows]=await this.pool.execute<RowDataPacket[]>('SELECT acks_json FROM meeting_batch_receipts WHERE meeting_id=? AND batch_id=?',[meetingId,batchId]);
    if(!rows[0])throw missingReceipt();
    return {batchId,acks:receiptAcks(rows[0].acks_json)};
  }
  async transcript(principal:Principal,meetingId:string,after:string,limit:number):Promise<TranscriptPage>{
    if(typeof after!=='string'||after.length>128||!Number.isInteger(limit)||limit<1||limit>16)
      throw new DomainError('INVALID_TRANSCRIPT_CURSOR','转写查询游标无效');
    await this.checkRead(principal,meetingId);
    const [ready]=await this.pool.execute<RowDataPacket[]>('SELECT 1 FROM meeting_transcript_ready WHERE meeting_id=?',[meetingId]);
    if(!ready.length){
      const c=await this.pool.getConnection();
      try{
        await c.beginTransaction();
        const [meetings]=await c.execute<RowDataPacket[]>('SELECT tenant_id,owner_id FROM meetings WHERE meeting_id=? FOR UPDATE',[meetingId]);
        authorize(principal,['meeting.read'],owner(principal,meetings[0]));
        await verifyMeetingGrants(c,principal,['meeting.read'],this.timedGrants);
        await ensureTranscriptProjection(c,meetingId);
        await c.commit();
      }catch(error){await c.rollback();throw error;}finally{c.release();}
    }
    return readProjectedPage(this.pool,meetingId,after,limit);
  }
  async readAfter(principal:Principal,meetingId:string,after:string,limit=32):Promise<EventPage>{
    if(!isUuid(meetingId)||!isUint64(after)||!Number.isInteger(limit)||limit<1||limit>200)
      throw new DomainError('INVALID_EVENT_CURSOR','事件补拉游标无效');
    const [meetings]=await this.pool.execute<RowDataPacket[]>(`SELECT tenant_id,owner_id,status,CAST(row_version AS CHAR) AS row_version,
      CAST(last_event_seq AS CHAR) AS last_event_seq FROM meetings WHERE meeting_id=?`,[meetingId]);
    const meeting=meetings[0];
    authorize(principal,['meeting.read'],owner(principal,meeting));
    const watermark=String(meeting!.last_event_seq);
    if(BigInt(after)>BigInt(watermark))throw new DomainError('INVALID_EVENT_CURSOR','游标超过云确认点',409);
    const [rows]=await this.pool.execute<RowDataPacket[]>(`SELECT CAST(event_seq AS CHAR) AS event_seq,event_id,producer_id,
      CAST(producer_epoch AS CHAR) AS producer_epoch,CAST(producer_seq AS CHAR) AS producer_seq,kind,payload_json,
      DATE_FORMAT(created_at,'%Y-%m-%dT%H:%i:%s.%fZ') AS created_at
      FROM meeting_events WHERE meeting_id=? AND event_seq>CAST(CAST(? AS CHAR) AS UNSIGNED)
        AND event_seq<=CAST(CAST(? AS CHAR) AS UNSIGNED)
      ORDER BY meeting_events.event_seq LIMIT ?`,[meetingId,after,watermark,Math.min(limit,32)]);
    return {events:rows.map(r=>({eventSeq:String(r.event_seq),eventId:String(r.event_id),producerId:String(r.producer_id),
      producerEpoch:String(r.producer_epoch),producerSeq:String(r.producer_seq),kind:String(r.kind),
      payload:r.kind==='insight.knowledge_saved'?{knowledgeRestricted:true}:object(r.payload_json),createdAt:String(r.created_at)})),lastEventSeq:watermark,
      rowVersion:String(meeting!.row_version),status:String(meeting!.status)};
  }
}
const missingReceipt=()=>new DomainError('EVENT_RECEIPT_NOT_FOUND','没有该确认记录',404);
const mixedBatch=()=>new DomainError('IDEMPOTENCY_CONFLICT','不能在已保存的批次中追加新事件',409);
const receiptAcks=(value:unknown)=>(typeof value==='string'?JSON.parse(value):value) as EventAck[];
