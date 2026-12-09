import {createHash,randomUUID} from 'node:crypto';
import type {Pool,PoolConnection,RowDataPacket} from 'mysql2/promise';
import {asrTracks,type AsrBinding} from '../../contracts/asr.js';
import {DomainError} from '../../contracts/errors.js';
import {authorize,type Principal} from '../authz/permissions.js';

export interface AsrAccess{
  check(principal:Principal,meetingId:string):Promise<void>;
  generation?(principal:Principal,meetingId:string):Promise<string>;
  claim(principal:Principal,binding:AsrBinding):Promise<()=>Promise<void>>;
}
export class MysqlAsrAccess implements AsrAccess{
  constructor(private readonly data:Pool,private readonly locks:Pool){}
  async check(principal:Principal,meetingId:string){
    await this.state(principal,meetingId,false);
  }
  generation(principal:Principal,meetingId:string){
    return this.state(principal,meetingId,true);
  }
  private async state(principal:Principal,meetingId:string,capture:boolean){
    const [rows]=await this.data.execute<RowDataPacket[]>(`SELECT tenant_id,owner_id,status${capture?`,COALESCE((
      SELECT CAST(event_seq AS CHAR) FROM meeting_events WHERE meeting_id=m.meeting_id AND
        producer_id=m.meeting_id AND producer_epoch=1 AND kind IN ('meeting.paused','meeting.ended')
      ORDER BY producer_seq DESC LIMIT 1
    ),'0') AS generation`:''} FROM meetings m WHERE meeting_id=?`,[meetingId]);
    const row=rows[0];
    if(!row||row.tenant_id!==principal.tenantId||row.owner_id!==principal.userId)
      throw new DomainError('MEETING_NOT_FOUND','会议不存在',404);
    authorize(principal,['meeting.read','meeting.event.write'],{tenantId:principal.tenantId,ownerId:principal.userId});
    if(row.status!=='ACTIVE')throw new DomainError('MEETING_NOT_ACTIVE','会议未运行',409);
    return String(row.generation??'0');
  }
  async claim(principal:Principal,binding:AsrBinding){
    if(!asrTracks.includes(binding.trackId))throw new DomainError('ASR_PROTOCOL','无效音轨');
    const track=binding.trackId==='local_mic'?'local':'remote';
    const key='raccoon:asr:'+createHash('sha256').update(JSON.stringify([principal.tenantId,binding.meetingId,track])).digest('hex').slice(0,50);
    const conn=await this.locks.getConnection();
    try{
      const [rows]=await conn.execute<RowDataPacket[]>('SELECT GET_LOCK(?,0) AS locked',[key]);
      if(Number(rows[0]?.locked)!==1)throw new DomainError('ASR_TRACK_BUSY','此会议的该音轨正在使用',409);
      try{
        await this.data.execute(`INSERT INTO audit_log(audit_id,actor_id,action_code,resource_type,resource_id,details_json)
          VALUES(?,?,'asr.consent','MEETING',?,?)`,[randomUUID(),principal.userId,binding.meetingId,
          JSON.stringify({consentVersion:'live-transcription-v1',trackId:binding.trackId,streamId:binding.streamId,captureEpoch:binding.captureEpoch})]);
      }catch(error){await conn.execute('SELECT RELEASE_LOCK(?)',[key]).catch(()=>conn.destroy());throw error;}
      return async()=>release(conn,key);
    }catch(error){conn.release();throw error;}
  }
}
async function release(conn:PoolConnection,key:string){
  try{await conn.execute('SELECT RELEASE_LOCK(?)',[key]);conn.release();}
  catch{conn.destroy();}
}
export async function claimMeetingAnalysis(pool:Pool,meetingId:string,lane:'main'|'deep'='main',userId?:string):Promise<()=>Promise<void>>{
  const key='raccoon:model:'+meetingId+':'+lane;
  const conn=await pool.getConnection();
  const acquired:string[]=[];
  async function take(lock:string){
    const [rows]=await conn.execute<RowDataPacket[]>('SELECT GET_LOCK(?,0) AS locked',[lock]);
    if(Number(rows[0]?.locked)!==1)return false;
    acquired.push(lock);return true;
  }
  async function cleanup(){
    try{for(const lock of acquired.reverse())await conn.execute('SELECT RELEASE_LOCK(?)',[lock]);conn.release();}
    catch{conn.destroy();}
  }
  try{
    if(!await take(key))throw new DomainError('MODEL_BUSY','本会议的分析队列已有请求在运行',409);
    if(userId&&!await take('raccoon:model:user:'+userId+':1')&&!await take('raccoon:model:user:'+userId+':2'))
      throw new DomainError('MODEL_ACCOUNT_BUSY','当前账号的并行分析已达上限',429);
    return cleanup;
  }catch(error){await cleanup();throw error;}
}
