import {createHash,randomUUID} from 'node:crypto';
import type {Pool,RowDataPacket} from 'mysql2/promise';
import {DomainError} from '../../contracts/errors.js';
import {meetingConsentVersion,lifecycleActions,isUuid,isUint64,type MeetingHeader,type LifecycleAction,type LifecycleInput,type LifecycleAck} from '../../contracts/meeting-events.js';
import {authorize,type Principal} from '../authz/permissions.js';
import {lockMeeting,append,verifyMeetingGrants} from './meeting-writes.js';

export type CreateMeeting={commandId:string;title:string;consentVersion:string};
const resource=(p:Principal)=>({tenantId:p.tenantId,ownerId:p.userId});
const payload=(json:unknown)=>(typeof json==='string'?JSON.parse(json):json) as CreateMeeting;

export class MeetingRecords{
  constructor(private readonly pool:Pool,readonly lifecycleEnabled=false,private readonly timedGrants=false){}
  async transition(principal:Principal,meetingId:string,action:LifecycleAction,{commandId,expectedRowVersion}:LifecycleInput):Promise<LifecycleAck>{
    if(!this.lifecycleEnabled)throw new DomainError('LIFECYCLE_UNAVAILABLE','会议生命周期功能需要数据库升级',503);
    if(!isUuid(meetingId)||!isUuid(commandId)||!isUint64(expectedRowVersion)||!lifecycleActions.includes(action))
      throw new DomainError('INVALID_LIFECYCLE','无效的会议状态命令');
    const c=await this.pool.getConnection();
    try{
      await c.beginTransaction();
      const meeting=await lockMeeting(c,principal,meetingId,this.timedGrants);
      const kind='meeting.'+({'pause':'paused','resume':'resumed','end':'ended','retry-summary':'summary-retried'}[action]);
      const [replay]=await c.execute<RowDataPacket[]>(`SELECT kind,CAST(event_seq AS CHAR) AS seq,payload_json
        FROM meeting_events WHERE meeting_id=? AND event_id=?`,[meetingId,commandId]);
      if(replay[0]){
        const original=replay[0]!,old=(typeof original.payload_json==='string'?JSON.parse(original.payload_json):original.payload_json);
        if(original.kind!==kind||old.expectedRowVersion!==expectedRowVersion)
          throw new DomainError('IDEMPOTENCY_CONFLICT','状态命令已被其他请求使用',409);
        await c.commit();
        return {eventId:commandId,eventSeq:String(original.seq),status:old.status,rowVersion:old.rowVersion};
      }
      if(meeting.version!==expectedRowVersion)throw new DomainError('MEETING_VERSION_CONFLICT','云端记录已更新，请同步后重试',409);
      const allowed=action==='pause'?meeting.status==='ACTIVE':action==='resume'?meeting.status==='PAUSED':
        action==='end'?['ACTIVE','PAUSED'].includes(meeting.status):meeting.status==='FINALIZING';
      if(!allowed)throw new DomainError('INVALID_MEETING_STATE','当前会议状态不支持此命令',409);
      const status=action==='pause'?'PAUSED':action==='resume'?'ACTIVE':'FINALIZING';
      const rowVersion=String(BigInt(expectedRowVersion)+1n);
      const ack=await append(c,meetingId,String(meeting.seq),commandId,kind,{expectedRowVersion,rowVersion,status,actorId:principal.userId});
      if(action==='end'){
        await c.execute(`UPDATE meetings SET status=?,ended_at=UTC_TIMESTAMP(3) WHERE meeting_id=?`,[status,meetingId]);
        await c.execute(`INSERT INTO summary_jobs(meeting_id,job_id,snapshot_seq,status) VALUES(?,?,?,'PENDING')`,
          [meetingId,commandId,ack.eventSeq]);
      }else if(action==='retry-summary'){
        const [result]=await c.execute<import('mysql2/promise').ResultSetHeader>(`UPDATE summary_jobs SET status='PENDING',
          lease_until=NULL,error_code=NULL WHERE meeting_id=? AND status='FAILED'`,[meetingId]);
        if(result.affectedRows!==1)throw new DomainError('SUMMARY_NOT_RETRYABLE','纪要任务尚未失败或已重试',409);
      }else await c.execute('UPDATE meetings SET status=? WHERE meeting_id=?',[status,meetingId]);
      if(action==='pause'||action==='end')await c.execute(`UPDATE analysis_leases SET lease_epoch=lease_epoch+1,
        owner_device_id=COALESCE(?,owner_device_id),lease_until=UTC_TIMESTAMP(3) WHERE meeting_id=?`,
        [action==='end'?commandId:null,meetingId]);
      await c.commit();return {...ack,status,rowVersion};
    }catch(error){await c.rollback();throw error;}finally{c.release();}
  }
  async create(principal:Principal,input:CreateMeeting):Promise<MeetingHeader>{
    const {commandId,consentVersion}=input;
    const title=input.title.trim();
    if(!isUuid(commandId)||!title||title.length>120||consentVersion!==meetingConsentVersion)
      throw new DomainError('INVALID_MEETING','缺少有效的会议标题或云保存同意');
    authorize(principal,['meeting.read','meeting.event.write'],resource(principal));
    // Same command and authenticated owner resolve to the same opaque meeting ID.
    const hash=createHash('sha256').update(JSON.stringify([principal.tenantId,principal.userId,commandId])).digest('hex');
    const meetingId=[hash.slice(0,8),hash.slice(8,12),'8'+hash.slice(13,16),'8'+hash.slice(17,20),hash.slice(20,32)].join('-');
    const connection=await this.pool.getConnection();
    try{
      await connection.beginTransaction();
      await connection.execute(`INSERT INTO meetings(meeting_id,tenant_id,owner_id,status,started_at)
        VALUES(?,?,?,'ACTIVE',UTC_TIMESTAMP(3)) ON DUPLICATE KEY UPDATE meeting_id=meeting_id`,[meetingId,principal.tenantId,principal.userId]);
      const [rows]=await connection.execute<RowDataPacket[]>(`SELECT tenant_id,owner_id,status,CAST(last_event_seq AS CHAR) AS last_seq,CAST(row_version AS CHAR) AS version,
        DATE_FORMAT(started_at,'%Y-%m-%dT%H:%i:%s.%fZ') AS started_at FROM meetings WHERE meeting_id=? FOR UPDATE`,[meetingId]);
      const row=rows[0];
      if(!row||row.owner_id!==principal.userId||row.tenant_id!==principal.tenantId)
        throw new DomainError('MEETING_NOT_FOUND','会议不存在',404);
      if(this.timedGrants)await verifyMeetingGrants(connection,principal,['meeting.read','meeting.event.write'],true);
      const start={title,consentVersion};
      if(row.last_seq==='0'){
        await connection.execute(`INSERT INTO meeting_events(meeting_id,event_seq,event_id,producer_id,producer_epoch,producer_seq,kind,payload_json,created_at)
          VALUES(?,1,?,?,1,1,'meeting.created',?,UTC_TIMESTAMP(3))`,[meetingId,commandId,meetingId,JSON.stringify(start)]);
        await connection.execute(`UPDATE meetings SET last_event_seq=1 WHERE meeting_id=?`,[meetingId]);
        await connection.execute(`INSERT INTO event_outbox(outbox_id,aggregate_type,aggregate_id,event_type,payload_json,status,available_at)
          VALUES(?,'MEETING',?,'meeting.created',?,'PENDING',CURRENT_TIMESTAMP(3))`,[randomUUID(),meetingId,
          JSON.stringify({eventId:commandId,eventSeq:'1',meetingId})]);
      }else{
        const [existing]=await connection.execute<RowDataPacket[]>(`SELECT event_id,kind,payload_json FROM meeting_events
          WHERE meeting_id=? AND event_seq=1`,[meetingId]);
        const first=existing[0];
        if(!first||first.event_id!==commandId||first.kind!=='meeting.created'||payload(first.payload_json).title!==title||
          payload(first.payload_json).consentVersion!==consentVersion)
          throw new DomainError('IDEMPOTENCY_CONFLICT','会议创建请求与原记录不一致',409);
      }
      await connection.commit();
      return {meetingId,title,status:String(row.status),startedAt:String(row.started_at),lastEventSeq:row.last_seq==='0'?'1':String(row.last_seq),
        rowVersion:String(row.version),lifecycleAvailable:this.lifecycleEnabled};
    }catch(error){await connection.rollback();throw error;}finally{connection.release();}
  }
  async list(principal:Principal):Promise<MeetingHeader[]>{
    authorize(principal,['meeting.read'],resource(principal));
    const [rows]=await this.pool.execute<RowDataPacket[]>(`SELECT m.meeting_id,m.status,CAST(m.last_event_seq AS CHAR) AS last_seq,CAST(m.row_version AS CHAR) AS version,
      DATE_FORMAT(m.started_at,'%Y-%m-%dT%H:%i:%s.%fZ') AS started_at,e.payload_json
      FROM meetings m JOIN meeting_events e ON m.meeting_id=e.meeting_id AND e.event_seq=1 AND e.kind='meeting.created'
      WHERE m.owner_id=? AND m.tenant_id=? ORDER BY m.started_at DESC,m.meeting_id DESC LIMIT 50`,[principal.userId,principal.tenantId]);
    return rows.map(row=>({meetingId:String(row.meeting_id),title:payload(row.payload_json).title,status:String(row.status),
      lastEventSeq:String(row.last_seq),startedAt:String(row.started_at),rowVersion:String(row.version),lifecycleAvailable:this.lifecycleEnabled}));
  }
}
