import {createHash} from 'node:crypto';
import type {Pool,ResultSetHeader,RowDataPacket} from 'mysql2/promise';
import {asrTracks,type AsrBinding,type AsrTrack} from '../../contracts/asr.js';
import {DomainError} from '../../contracts/errors.js';
import {isUint64,isUuid} from '../../contracts/meeting-events.js';
import type {AsrProfile} from './fun-asr.js';

export const ticketLimit=()=>new DomainError('ASR_TICKET_LIMIT','实时转写票据已达上限',429);
export const ticketTtl=60;
export const userTicketLimit=8,totalTicketLimit=512;
export const ticketDigest=(token:string)=>createHash('sha256').update(token).digest();
export function profileDigest(p:AsrProfile){
  return createHash('sha256').update(JSON.stringify([p.url,p.workspace,p.model,p.secretId,p.secretVersion,p.rateMicros.toString()])).digest();
}
export type TicketBinding={binding:AsrBinding;userId:string;tenantId:string;generation:string;profileHash:Buffer};
export type SharedTicket=TicketBinding&{sessionId:string};
export interface SharedTicketStore{
  issue(key:Buffer,ticket:SharedTicket):Promise<void>;
  redeem(key:Buffer):Promise<SharedTicket|undefined>;
}

export class MysqlAsrTickets implements SharedTicketStore{
  constructor(private readonly pool:Pool){}
  async issue(key:Buffer,ticket:SharedTicket){
    const c=await this.pool.getConnection();
    try{
      await c.beginTransaction();
      // Serialize count/insert over all issuers so the caps also hold during a burst across instances.
      await c.execute('INSERT INTO asr_ticket_gate(gate_id) VALUES(1) ON DUPLICATE KEY UPDATE gate_id=1');
      await c.execute('DELETE FROM asr_tickets WHERE expires_at<=UTC_TIMESTAMP(3)');
      const [counts]=await c.execute<RowDataPacket[]>(`SELECT COUNT(*) AS total,COUNT(CASE WHEN user_id=? THEN 1 END) AS owned
        FROM asr_tickets WHERE expires_at>UTC_TIMESTAMP(3)`,[ticket.userId]);
      if(Number(counts[0]?.total)>=totalTicketLimit||Number(counts[0]?.owned)>=userTicketLimit)throw ticketLimit();
      const {meetingId,streamId,trackId,captureEpoch}=ticket.binding;
      await c.execute(`INSERT INTO asr_tickets(ticket_hash,session_id,user_id,tenant_id,meeting_id,stream_id,track_id,capture_epoch,
        meeting_generation,profile_hash,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?,TIMESTAMPADD(SECOND,?,UTC_TIMESTAMP(3)))`,
        [key,ticket.sessionId,ticket.userId,ticket.tenantId,meetingId,streamId,trackId,captureEpoch,ticket.generation,ticket.profileHash,ticketTtl]);
      await c.commit();
    }catch(error){try{await c.rollback();}catch{c.destroy();}throw error;}finally{c.release();}
  }
  async redeem(key:Buffer){
    const c=await this.pool.getConnection();
    try{
      await c.beginTransaction();
      const [rows]=await c.execute<RowDataPacket[]>(`SELECT session_id,user_id,tenant_id,meeting_id,stream_id,track_id,capture_epoch,
        CAST(meeting_generation AS CHAR) AS generation,profile_hash
        FROM asr_tickets WHERE ticket_hash=? FOR UPDATE`,[key]);
      const r=rows[0];
      const live=r?(await c.execute<ResultSetHeader>('DELETE FROM asr_tickets WHERE ticket_hash=? AND expires_at>UTC_TIMESTAMP(3)',[key]))[0].affectedRows===1:false;
      await c.commit();
      if(!live||!r||!isUuid(r.session_id)||!isUuid(r.meeting_id)||!isUuid(r.stream_id)||!isUuid(r.user_id)||
        typeof r.tenant_id!=='string'||!isUint64(r.generation)||!Buffer.isBuffer(r.profile_hash)||r.profile_hash.length!==32||
        !asrTracks.includes(r.track_id)||!Number.isSafeInteger(r.capture_epoch)||r.capture_epoch<1||r.capture_epoch>4294967295)return undefined;
      return {sessionId:r.session_id,userId:r.user_id,tenantId:r.tenant_id,generation:r.generation,profileHash:r.profile_hash,
        binding:{meetingId:r.meeting_id,streamId:r.stream_id,trackId:r.track_id as AsrTrack,captureEpoch:r.capture_epoch}};
    }catch(error){try{await c.rollback();}catch{c.destroy();}throw error;}finally{c.release();}
  }
  async pruneExpired(){
    // The table's issuance cap bounds every sweep. The try-lock avoids competing workers sweeping simultaneously.
    const c=await this.pool.getConnection();
    try{
      await c.beginTransaction();
      const [gate]=await c.execute<RowDataPacket[]>('SELECT gate_id FROM asr_ticket_gate WHERE gate_id=1 FOR UPDATE SKIP LOCKED');
      if(gate.length)await c.execute('DELETE FROM asr_tickets WHERE expires_at<=UTC_TIMESTAMP(3)');
      await c.commit();
    }catch(error){try{await c.rollback();}catch{c.destroy();}throw error;}finally{c.release();}
  }
}
