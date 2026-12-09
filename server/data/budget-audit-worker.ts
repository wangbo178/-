import {randomUUID} from 'node:crypto';
import type {Pool,RowDataPacket} from 'mysql2/promise';
import {billingAuditTarget,slsAuditReader,type AuditObservation,type SlsAuditTarget,type AuditLookup} from '../config/bailian-audit.js';

type Candidate=RowDataPacket&{reservation_id:string;tenant_id:string;workspace_id:string;model:string;dispatched:number;attempts:number};
const limit=9;

export class BudgetAuditWorker{
  constructor(private readonly pool:Pool,private readonly values:()=>Promise<Readonly<Record<string,unknown>>>,private readonly read=slsAuditReader()){}
  async runOne(signal:AbortSignal):Promise<boolean>{
    signal.throwIfAborted();
    const target=billingAuditTarget(await this.values());
    if(!target)return false;
    const job=await this.claim(target.workspace);
    if(!job)return false;
    const lookup:AuditLookup={reservationId:job.reservation_id,model:job.model,workspace:job.workspace_id,dispatched:job.dispatched};
    let matched:AuditObservation|undefined;
    try{
      matched=await this.read(target,lookup,signal);
      const fresh=billingAuditTarget(await this.values());
      if(!fresh||!sameTarget(target,fresh))matched=undefined;
    }catch(e){
      await this.complete(job,undefined).catch(()=>{});
      throw e;
    }
    if(signal.aborted)matched=undefined;
    await this.complete(job,matched);
    return true;
  }
  private async claim(workspace:string){
    const conn=await this.pool.getConnection();
    try{
      await conn.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');await conn.beginTransaction();
      const [rows]=await conn.execute<Candidate[]>(`SELECT p.reservation_id,p.tenant_id,p.workspace_id,d.model,p.attempts,
        FLOOR(UNIX_TIMESTAMP(d.dispatched_at)) AS dispatched
        FROM budget_audit_probes p JOIN budget_reservations b ON b.reservation_id=p.reservation_id AND b.tenant_id=p.tenant_id
        JOIN budget_dispatch d ON d.reservation_id=p.reservation_id
        WHERE p.status='PENDING' AND p.next_attempt_at<=UTC_TIMESTAMP(3) AND p.workspace_id=?
        AND (p.lease_until IS NULL OR p.lease_until<=UTC_TIMESTAMP(3)) AND d.provider='bailian' AND b.status='REVIEW'
        ORDER BY p.next_attempt_at,p.reservation_id LIMIT 1 FOR UPDATE OF p SKIP LOCKED`,[workspace]);
      const row=rows[0];
      if(!row){await conn.commit();return undefined;}
      if(row.attempts>=limit){
        await conn.execute(`UPDATE budget_audit_probes SET status='EXHAUSTED',lease_token=NULL,lease_until=NULL WHERE reservation_id=?`,[row.reservation_id]);
        await conn.commit();return undefined;
      }
      const token=randomUUID();
      await conn.execute(`UPDATE budget_audit_probes SET attempts=attempts+1,lease_token=?,lease_until=UTC_TIMESTAMP(3)+INTERVAL 30 SECOND
        WHERE reservation_id=?`,[token,row.reservation_id]);
      await conn.commit();return {...row,dispatched:Number(row.dispatched),attempts:row.attempts+1,token};
    }catch(error){await conn.rollback().catch(()=>{});throw error;}
    finally{conn.release();}
  }
  private async complete(job:Candidate&{token:string},result:AuditObservation|undefined){
    const attempts=job.attempts;
    await this.pool.execute(`UPDATE budget_audit_probes p JOIN budget_reservations b ON b.reservation_id=p.reservation_id AND b.tenant_id=p.tenant_id
      SET p.status=IF(b.status='REVIEW',?,'CLOSED'),p.attempts=?,p.lease_token=NULL,p.lease_until=NULL,
        p.next_attempt_at=TIMESTAMPADD(SECOND,?,UTC_TIMESTAMP(3)),p.provider_request_id=?,p.input_units=?,p.output_units=?,
        p.observed_at=IF(? IS NULL,NULL,UTC_TIMESTAMP(3))
      WHERE p.reservation_id=? AND p.tenant_id=? AND p.lease_token=? AND p.lease_until>UTC_TIMESTAMP(3)`,
    [result?'OBSERVED':attempts>=limit?'EXHAUSTED':'PENDING',attempts,Math.min(3600,60*2**attempts),result?.requestId??null,
      result?.input??null,result?.output??null,result?.requestId??null,job.reservation_id,job.tenant_id,job.token]);
  }
}
const sameTarget=(a:SlsAuditTarget,b:SlsAuditTarget)=>a.host===b.host&&a.logstore===b.logstore&&a.role===b.role&&a.workspace===b.workspace;
