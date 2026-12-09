import {randomUUID} from 'node:crypto';
import type {Pool,RowDataPacket,ResultSetHeader} from 'mysql2/promise';
import {DomainError} from '../../contracts/errors.js';
import {authorize,type Principal} from '../authz/permissions.js';
import {append} from './meeting-writes.js';
import {grantDeadline} from '../authz/active-grants.js';

export const summarySections=['overview','decisions','actions','questions'] as const;
export type SummarySection=typeof summarySections[number];
export type SummaryItem={text:string;refs:string[]};
export type SummaryResult=Record<SummarySection,SummaryItem[]>;
export type SummaryJob={id:string;meetingId:string;tenantId:string;ownerId:string;snapshotSeq:string;attempt:number};
export type SummarySource={seq:string;kind:string;data:Record<string,unknown>};
const json=(v:unknown)=>typeof v==='string'?JSON.parse(v):v;
const lost=()=>new DomainError('SUMMARY_LEASE_LOST','纪要任务执行权已失效',409);
const boundedFailure=(e:unknown)=>e instanceof DomainError&&/^[A-Z][A-Z0-9_]{0,63}$/.test(e.code)?e.code:'SUMMARY_FAILED';

export class SummaryJobs{
  constructor(private readonly pool:Pool,private readonly timedGrants=false){}
  async view(p:Principal,meetingId:string){
    const [rows]=await this.pool.execute<RowDataPacket[]>(`SELECT m.tenant_id,m.owner_id,j.status,j.error_code,j.result_json,
      CAST(j.snapshot_seq AS CHAR) AS seq,e.payload_json AS created FROM meetings m LEFT JOIN summary_jobs j ON j.meeting_id=m.meeting_id
      JOIN meeting_events e ON e.meeting_id=m.meeting_id AND e.event_seq=1 AND e.kind='meeting.created'
      WHERE m.meeting_id=?`,[meetingId]);
    const row=rows[0];
    if(!row||row.owner_id!==p.userId||row.tenant_id!==p.tenantId)
      throw new DomainError('MEETING_NOT_FOUND','会议不存在',404);
    authorize(p,['meeting.read'],{tenantId:p.tenantId,ownerId:p.userId});
    const confirmed= row.status==='SUCCEEDED' ? await this.confirmed(meetingId,String(row.seq)) : [];
    return {status:(row.status??null) as string|null,errorCode:(row.error_code??null) as string|null,snapshotSeq:(row.seq??null) as string|null,
      title:String(json(row.created).title),sections:row.result_json===null?null:json(row.result_json) as SummaryResult,confirmed};
  }
  async preview(p:Principal,meetingId:string,format:'markdown'|'json',sections:SummarySection[]){
    const view=await this.view(p,meetingId);
    if(view.status!=='SUCCEEDED'||!view.sections)throw new DomainError('SUMMARY_NOT_READY','纪要尚未生成',409);
    const confirmed=view.confirmed.filter(item=>sections.includes(item.kind==='action.confirmed'?'actions':'decisions'));
    const selected=Object.fromEntries(sections.map(s=>[s,view.sections![s]]));
    if(format==='json'){
      if(sections.length!==1||sections[0]!=='actions')throw new DomainError('EXPORT_INVALID','JSON 仅支持行动项');
      return {text:JSON.stringify({title:view.title,snapshotSeq:view.snapshotSeq,suggestedActions:selected.actions,
        confirmedActions:confirmed},null,2)};
    }
    const escape=(s:unknown)=>String(s).replace(/[\r\n\t]/g,' ').replace(/[\\&<>`*_{}\[\]()!#|:]/g,'\\$&');
    const names={overview:'概览',decisions:'候选决策',actions:'候选行动项',questions:'待解决问题'};
    const markdown=[`# ${escape(view.title)}`,`会议快照：#${view.snapshotSeq}`];
    for(const section of sections){
      markdown.push(`## ${names[section]}`,...view.sections[section].map(item=>`- ${escape(item.text)}（事件 ${item.refs.map(r=>'#'+r).join('、')}）`));
      if(!view.sections[section].length)markdown.push('无记录。');
      if(section==='decisions'||section==='actions'){
        markdown.push(section==='actions'?'### 已确认的行动项':'### 已确认的决策');
        const items=confirmed.filter(item=>item.kind===(section==='actions'?'action.confirmed':'decision.confirmed'));
        markdown.push(...items.map(item=>`- ${escape(item.text)}${item.ownerText?'；负责人：'+escape(item.ownerText):''}${item.dueText?'；截止：'+escape(item.dueText):''}（事件 #${item.ref}）`));
        if(!items.length)markdown.push('无记录。');
      }
    }
    return {text:markdown.join('\n\n')+'\n'};
  }
  private async confirmed(meetingId:string,snapshotSeq:string){
    const [rows]=await this.pool.execute<RowDataPacket[]>(`SELECT kind,CAST(event_seq AS CHAR) AS ref,payload_json
      FROM meeting_events WHERE meeting_id=? AND event_seq<=CAST(? AS UNSIGNED) AND kind IN ('decision.confirmed','action.confirmed')
      ORDER BY event_seq`,[meetingId,snapshotSeq]);
    return rows.map(r=>{
      const v=json(r.payload_json) as Record<string,unknown>;
      return {kind:r.kind,ref:r.ref,text:v.text,ownerText:v.ownerText??null,dueText:v.dueText??null};
    });
  }
  async claim():Promise<SummaryJob|undefined>{
    const c=await this.pool.getConnection();
    try{
      await c.beginTransaction();
      const [rows]=await c.query<RowDataPacket[]>(`SELECT job_id,meeting_id,attempt,CAST(snapshot_seq AS CHAR) AS seq
        FROM summary_jobs WHERE status='PENDING' OR (status='RUNNING' AND lease_until<=UTC_TIMESTAMP(3))
        ORDER BY updated_at,meeting_id LIMIT 1 FOR UPDATE SKIP LOCKED`);
      const row=rows[0];
      if(!row){await c.commit();return;}
      const [m]=await c.execute<RowDataPacket[]>('SELECT tenant_id,owner_id FROM meetings WHERE meeting_id=?',[row.meeting_id]);
      if(!m[0])throw new DomainError('SUMMARY_MEETING_MISSING','纪要任务找不到会议',409);
      await c.execute(`UPDATE summary_jobs SET status='RUNNING',attempt=attempt+1,
        lease_until=DATE_ADD(UTC_TIMESTAMP(3),INTERVAL 45 SECOND) WHERE meeting_id=?`,[row.meeting_id]);
      await c.commit();
      return {id:String(row.job_id),meetingId:String(row.meeting_id),tenantId:String(m[0].tenant_id),ownerId:String(m[0].owner_id),
        snapshotSeq:String(row.seq),attempt:Number(row.attempt)+1};
    }catch(error){await c.rollback();throw error;}finally{c.release();}
  }
  async renew(job:SummaryJob){
    const [r]=await this.pool.execute<ResultSetHeader>(`UPDATE summary_jobs SET lease_until=DATE_ADD(UTC_TIMESTAMP(3),INTERVAL 45 SECOND)
      WHERE meeting_id=? AND attempt=? AND status='RUNNING' AND lease_until>UTC_TIMESTAMP(3)`,[job.meetingId,job.attempt]);
    if(r.affectedRows!==1)throw lost();
    await this.assertOwnerAccess(job);
  }
  async assertOwnerAccess(job:SummaryJob){
    const [r]=await this.pool.execute<RowDataPacket[]>(`SELECT 1 FROM meetings m JOIN users u ON u.user_id=m.owner_id
      WHERE m.meeting_id=? AND m.tenant_id=? AND m.status='FINALIZING' AND u.enabled=1 AND u.tenant_id=m.tenant_id
      AND (SELECT COUNT(DISTINCT g.permission_code) FROM role_grants g WHERE g.user_id=m.owner_id
        AND g.revoked_at IS NULL${grantDeadline('g',this.timedGrants)} AND g.permission_code IN ('meeting.event.write','meeting.read') AND
        ((m.tenant_id='SYSTEM' AND g.scope_type='SYSTEM') OR (m.tenant_id<>'SYSTEM' AND g.scope_type IN ('SELF','TENANT'))))=2`,
      [job.meetingId,job.tenantId]);
    if(!r.length)throw new DomainError('SUMMARY_ACCESS_REVOKED','会议纪要权限已撤销',403);
  }
  async *sources(job:SummaryJob):AsyncGenerator<SummarySource>{
    let cursor='0';
    // Compute the latest revision against the full fixed snapshot before applying the page cursor.
    while(true){
      const [rows]=await this.pool.execute<RowDataPacket[]>(`WITH source_events AS (
        SELECT event_seq,kind,payload_json,ROW_NUMBER() OVER (
          PARTITION BY CASE WHEN kind IN ('transcript.final','transcript.revision')
            THEN CONCAT('T:',JSON_UNQUOTE(JSON_EXTRACT(payload_json,'$.segment_id'))) ELSE CONCAT('E:',event_seq) END
          ORDER BY CAST(JSON_UNQUOTE(JSON_EXTRACT(payload_json,'$.revision')) AS UNSIGNED) DESC,event_seq DESC
        ) AS revision_rank FROM meeting_events WHERE meeting_id=? AND event_seq<=CAST(? AS UNSIGNED)
          AND kind IN ('transcript.final','transcript.revision','meeting.note','decision.confirmed','action.confirmed'))
        SELECT CAST(event_seq AS CHAR) AS seq,kind,payload_json FROM source_events
        WHERE revision_rank=1 AND event_seq>CAST(? AS UNSIGNED) ORDER BY event_seq LIMIT 100`,[job.meetingId,job.snapshotSeq,cursor]);
      for(const r of rows){cursor=String(r.seq);yield {seq:cursor,kind:String(r.kind),data:json(r.payload_json)};}
      if(rows.length<100)return;
    }
  }
  async checkpoint(job:SummaryJob,hash:string):Promise<unknown>{
    const [r]=await this.pool.execute<RowDataPacket[]>(`SELECT c.result_json FROM summary_jobs j
      LEFT JOIN summary_checkpoints c ON c.meeting_id=j.meeting_id AND c.input_hash=?
      WHERE j.meeting_id=? AND j.attempt=? AND j.status='RUNNING' AND j.lease_until>UTC_TIMESTAMP(3)`,
      [hash,job.meetingId,job.attempt]);
    if(!r[0])throw lost();
    return r[0].result_json===null?undefined:json(r[0].result_json);
  }
  async saveCheckpoint(job:SummaryJob,hash:string,result:SummaryResult){
    const c=await this.pool.getConnection();
    try{
      await c.beginTransaction();
      const [r]=await c.execute<RowDataPacket[]>(`SELECT 1 FROM summary_jobs
        WHERE meeting_id=? AND attempt=? AND status='RUNNING' AND lease_until>UTC_TIMESTAMP(3) FOR UPDATE`,[job.meetingId,job.attempt]);
      if(!r.length)throw lost();
      await c.execute(`INSERT INTO summary_checkpoints(meeting_id,input_hash,result_json) VALUES(?,?,?)
        ON DUPLICATE KEY UPDATE input_hash=input_hash`,[job.meetingId,hash,JSON.stringify(result)]);
      await c.commit();
    }catch(error){await c.rollback();throw error;}finally{c.release();}
  }
  async finish(job:SummaryJob,outcome:{result:SummaryResult}|{error:unknown}){
    const c=await this.pool.getConnection();
    try{
      await c.beginTransaction();
      const [meetings]=await c.execute<RowDataPacket[]>(`SELECT status,CAST(last_event_seq AS CHAR) AS seq,
        CAST(row_version AS CHAR) AS version FROM meetings WHERE meeting_id=? FOR UPDATE`,[job.meetingId]);
      const m=meetings[0];if(m?.status!=='FINALIZING')throw lost();
      const success='result' in outcome,errorCode=success?null:boundedFailure(outcome.error);
      const [r]=await c.execute<ResultSetHeader>(`UPDATE summary_jobs SET status=?,result_json=?,error_code=?,lease_until=NULL
        WHERE meeting_id=? AND attempt=? AND status='RUNNING' AND lease_until>UTC_TIMESTAMP(3)`,
        [success?'SUCCEEDED':'FAILED',success?JSON.stringify(outcome.result):null,errorCode,job.meetingId,job.attempt]);
      if(r.affectedRows!==1)throw lost();
      const status=success?'ARCHIVED':'FINALIZING';
      await append(c,job.meetingId,String(m.seq),randomUUID(),success?'meeting.archived':'meeting.summary-failed',
        {status,rowVersion:String(BigInt(m.version)+1n),snapshotSeq:job.snapshotSeq,errorCode});
      if(success)await c.execute(`UPDATE meetings SET status='ARCHIVED' WHERE meeting_id=?`,[job.meetingId]);
      await c.commit();
    }catch(error){await c.rollback();throw error;}finally{c.release();}
  }
}
