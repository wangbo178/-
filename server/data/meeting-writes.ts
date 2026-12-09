import {randomUUID} from 'node:crypto';
import type {PoolConnection,RowDataPacket} from 'mysql2/promise';
import {DomainError} from '../../contracts/errors.js';
import {uint64Max} from '../../contracts/meeting-events.js';
import {authorize,type Principal} from '../authz/permissions.js';
import {grantDeadline} from '../authz/active-grants.js';

export async function verifyMeetingGrants(c:PoolConnection,p:Principal,codes:string[],timed=false){
  const [users]=await c.execute<RowDataPacket[]>('SELECT enabled,tenant_id FROM users WHERE user_id=? FOR SHARE',[p.userId]);
  if(!p.enabled||!users[0]?.enabled||users[0].tenant_id!==p.tenantId)throw new DomainError('UNAUTHENTICATED','账号不可用',401);
  const [grants]=await c.query<RowDataPacket[]>(`SELECT g.permission_code FROM role_grants g WHERE g.user_id=? AND g.revoked_at IS NULL
    ${grantDeadline('g',timed)} AND g.permission_code IN (?) AND
    ((?='SYSTEM' AND g.scope_type='SYSTEM' AND g.scope_id='SYSTEM') OR (?<>'SYSTEM' AND
    (g.scope_type='SELF' AND g.scope_id=? OR g.scope_type='TENANT' AND g.scope_id=?))) FOR SHARE`,
    [p.userId,codes,p.tenantId,p.tenantId,p.userId,p.tenantId]);
  if(!codes.every(code=>grants.some(g=>g.permission_code===code)))throw new DomainError('PERMISSION_DENIED','会议授权已撤销',403);
}
export async function lockMeeting(c:PoolConnection,p:Principal,meetingId:string,timed=false){
  const [meetings]=await c.execute<RowDataPacket[]>(`SELECT tenant_id,owner_id,status,CAST(last_event_seq AS CHAR) AS seq,CAST(row_version AS CHAR) AS version
    FROM meetings WHERE meeting_id=? FOR UPDATE`,[meetingId]);
  const meeting=meetings[0];
  if(!meeting||meeting.tenant_id!==p.tenantId||meeting.owner_id!==p.userId)
    throw new DomainError('MEETING_NOT_FOUND','会议不存在',404);
  authorize(p,['meeting.event.write','meeting.read'],{tenantId:p.tenantId,ownerId:p.userId});
  await verifyMeetingGrants(c,p,['meeting.event.write','meeting.read'],timed);
  return meeting;
}
export async function append(c:PoolConnection,meetingId:string,previous:string,eventId:string,kind:string,payload:unknown){
  const last=BigInt(previous);
  if(last===uint64Max)throw new DomainError('MEETING_SEQUENCE_LIMIT','会议序号已到上限',409);
  const eventSeq=String(last+1n);
  await c.execute(`INSERT INTO meeting_events(meeting_id,event_seq,event_id,producer_id,producer_epoch,producer_seq,kind,payload_json,created_at)
    VALUES(?,?,?, ?,1,?,?,?,UTC_TIMESTAMP(3))`,[meetingId,eventSeq,eventId,meetingId,eventSeq,kind,JSON.stringify(payload)]);
  await c.execute(`UPDATE meetings SET last_event_seq=?,row_version=row_version+1 WHERE meeting_id=?`,[eventSeq,meetingId]);
  await c.execute(`INSERT INTO event_outbox(outbox_id,aggregate_type,aggregate_id,event_type,payload_json,status,available_at)
    VALUES(?,'MEETING',?,? ,?,'PENDING',CURRENT_TIMESTAMP(3))`,[randomUUID(),meetingId,kind,JSON.stringify({eventId,eventSeq,meetingId})]);
  return {eventId,eventSeq};
}
