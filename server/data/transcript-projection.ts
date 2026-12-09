import type {Pool,PoolConnection,RowDataPacket} from 'mysql2/promise';
import {DomainError} from '../../contracts/errors.js';
import type {TranscriptSegment} from '../../contracts/meeting-events.js';

const kinds="'transcript.final','transcript.revision'";
export const segmentKey=(id:string)=>Buffer.from(id,'utf8');
const readPayload=(value:unknown)=>(typeof value==='string'?JSON.parse(value):value) as Record<string,unknown>;
const selected=`e.payload_json,CAST(s.event_seq AS CHAR) AS seq`;
const projected=`meeting_transcript_segments s JOIN meeting_events e ON e.meeting_id=s.meeting_id AND e.event_seq=s.event_seq`;

// Call while holding the meeting row lock. Index pointers only; the original text stays in meeting_events.
export async function ensureTranscriptProjection(c:PoolConnection,meetingId:string){
  const [ready]=await c.execute<RowDataPacket[]>('SELECT 1 FROM meeting_transcript_ready WHERE meeting_id=? FOR SHARE',[meetingId]);
  if(ready.length)return;
  await c.execute(`INSERT INTO meeting_transcript_segments(meeting_id,segment_key,revision,event_seq)
    SELECT meeting_id,segment_key,revision,event_seq FROM (
      SELECT meeting_id,segment_key,revision,event_seq,
        ROW_NUMBER() OVER(PARTITION BY segment_key ORDER BY revision DESC,event_seq DESC) AS rank_no
      FROM (SELECT meeting_id,event_seq,CAST(JSON_UNQUOTE(JSON_EXTRACT(payload_json,'$.segment_id')) AS BINARY) AS segment_key,
        CAST(JSON_UNQUOTE(JSON_EXTRACT(payload_json,'$.revision')) AS UNSIGNED) AS revision
        FROM meeting_events WHERE meeting_id=? AND kind IN (${kinds})) AS durable_revisions
    ) AS ranked WHERE rank_no=1`,[meetingId]);
  await c.execute('INSERT INTO meeting_transcript_ready(meeting_id) VALUES(?)',[meetingId]);
}

export async function prepareTranscriptProjection(pool:Pool,meetingId:string){
  const [ready]=await pool.execute<RowDataPacket[]>('SELECT 1 FROM meeting_transcript_ready WHERE meeting_id=?',[meetingId]);
  if(ready.length)return;
  const c=await pool.getConnection();
  try{
    await c.beginTransaction();
    const [meetings]=await c.execute<RowDataPacket[]>('SELECT 1 FROM meetings WHERE meeting_id=? FOR UPDATE',[meetingId]);
    if(meetings.length)await ensureTranscriptProjection(c,meetingId);
    await c.commit();
  }catch(error){await c.rollback();throw error;}finally{c.release();}
}

export async function projectTranscript(c:PoolConnection,meetingId:string,eventSeq:string,payload:Record<string,unknown>){
  const key=segmentKey(payload.segment_id as string),revision=payload.revision as number;
  const [rows]=await c.execute<RowDataPacket[]>(`SELECT ${selected} FROM ${projected} WHERE s.meeting_id=? AND s.segment_key=?`,[meetingId,key]);
  if(rows[0]){
    const prior=readPayload(rows[0].payload_json);
    const conflict=()=>new DomainError('TRANSCRIPT_REVISION_CONFLICT','转写片段的轨道或修订内容冲突',409);
    const sameContent=(old:Record<string,unknown>)=>old.source===payload.source&&old.text===payload.text&&
      old.start_ms===payload.start_ms&&old.end_ms===payload.end_ms;
    if(prior.source!==payload.source||prior.revision===revision&&!sameContent(prior))throw conflict();
    if(Number(prior.revision)>revision){
      const [history]=await c.execute<RowDataPacket[]>(`SELECT payload_json FROM meeting_events WHERE meeting_id=? AND kind IN (${kinds})
        AND CAST(JSON_UNQUOTE(JSON_EXTRACT(payload_json,'$.segment_id')) AS BINARY)=?
        AND CAST(JSON_UNQUOTE(JSON_EXTRACT(payload_json,'$.revision')) AS UNSIGNED)=? ORDER BY event_seq DESC LIMIT 1`,[meetingId,key,revision]);
      if(history[0]&&!sameContent(readPayload(history[0].payload_json)))throw conflict();
    }
    if(Number(prior.revision)>=revision)return;
    await c.execute('UPDATE meeting_transcript_segments SET revision=?,event_seq=? WHERE meeting_id=? AND segment_key=?',
      [revision,eventSeq,meetingId,key]);
  }else{
    if(revision!==1)throw new DomainError('TRANSCRIPT_SEGMENT_NOT_FOUND','转写修订缺少已保存的初始片段',409);
    await c.execute('INSERT INTO meeting_transcript_segments(meeting_id,segment_key,revision,event_seq) VALUES(?,?,?,?)',
      [meetingId,key,revision,eventSeq]);
  }
}

export async function readProjectedSources(db:Pick<Pool|PoolConnection,'query'>,meetingId:string,ids:readonly string[]){
  const [rows]=await db.query<RowDataPacket[]>(`SELECT ${selected} FROM ${projected}
    WHERE s.meeting_id=? AND s.segment_key IN (?)`,[meetingId,ids.map(segmentKey)]);
  return rows;
}

export async function readProjectedPage(pool:Pool,meetingId:string,after:string,limit:number){
  const [rows]=await pool.execute<RowDataPacket[]>(`SELECT ${selected} FROM ${projected}
    WHERE s.meeting_id=? AND s.segment_key>? ORDER BY s.segment_key LIMIT ?`,[meetingId,segmentKey(after),limit+1]);
  const segments:TranscriptSegment[]=rows.slice(0,limit).map(row=>{
    const p=readPayload(row.payload_json);
    return {segmentId:String(p.segment_id),revision:Number(p.revision),source:String(p.source),startMs:Number(p.start_ms),
      endMs:Number(p.end_ms),text:String(p.text),eventSeq:String(row.seq)};
  });
  return {segments,nextAfterSegmentId:rows.length>limit?segments.at(-1)!.segmentId:null};
}
