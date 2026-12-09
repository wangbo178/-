import {randomUUID} from 'node:crypto';
import type {Pool,PoolConnection,RowDataPacket} from 'mysql2/promise';
import {DomainError} from '../../contracts/errors.js';
import {uint64Max} from '../../contracts/meeting-events.js';
import {billableNamePattern} from '../../contracts/admin-budget.js';
import {budgetTotals,lockBudgetTenant} from './budget-accounting.js';
import {isUuid} from '../../contracts/meeting-events.js';

export interface UsageInput{reservationId:string;provider:string;model:string;inputUnits:bigint;outputUnits:bigint;amountMicros:bigint;idempotencyKey:string}
export interface BudgetDispatch{provider:string;model:string;providerRequestId?:string;auditWorkspace?:string}
const modelPattern=new RegExp(billableNamePattern);
export class BudgetService{
  constructor(private readonly pool:Pool,private readonly reconciliation=false,private readonly corrections=false,private readonly auditUsage=false){}
  private async limit(connection:PoolConnection,tenantId:string){
    const [limits]=await connection.execute<RowDataPacket[]>(`SELECT CAST(limit_micros AS CHAR) AS limit_micros,DATE_FORMAT(period_start,'%Y-%m-%d') AS period_start
      FROM budget_limits WHERE tenant_id=? AND enabled=1
      AND period_start<=CURRENT_DATE() AND period_end>=CURRENT_DATE() ORDER BY period_start DESC LIMIT 1 FOR UPDATE`,[tenantId]);
    if(!limits.length)throw new DomainError('BUDGET_NOT_CONFIGURED','租户费用额度未配置',403);
    return {cap:BigInt(String(limits[0]!.limit_micros)),start:String(limits[0]!.period_start)};
  }
  private async check(connection:PoolConnection,tenantId:string,limit:{cap:bigint;start:string},amountMicros:bigint){
    const {spent,reserved,review}=await budgetTotals(connection,tenantId,limit.start,this.reconciliation,this.corrections);
    if(spent+reserved+review+amountMicros>limit.cap)
      throw new DomainError('BUDGET_EXHAUSTED','费用预算不足',429);
  }
  /** Read-only admission hint; reserve() acquires the tenant lock before spending. */
  async assertAvailable(connection:PoolConnection,tenantId:string,amountMicros:bigint){
    await this.check(connection,tenantId,await this.limit(connection,tenantId),amountMicros);
  }
  // Share the tool's dispatch transaction: no reservation is left by a rejected or expired approval.
  // Keep cost under review until independently verified, even if the tool reports no effect.
  async reserveToolDispatch(db:PoolConnection,input:{tenantId:string;meetingId:string;executionId:string;maxCostMicros:string;
    provider:string;product:string}){
    const {tenantId,meetingId,executionId,maxCostMicros,provider,product}=input;
    const cost=BigInt(maxCostMicros);
    if(!this.reconciliation||cost<=0n||cost>uint64Max||!isUuid(meetingId)||!isUuid(executionId)||provider.length>64||
      !modelPattern.test(provider)||!modelPattern.test(product))throw new DomainError('CAPABILITY_BILLING_UNAVAILABLE','此工具缺少可核对的费用策略',503);
    await lockBudgetTenant(db,tenantId);
    await this.assertAvailable(db,tenantId,cost);
    await db.execute(`INSERT INTO budget_reservations(reservation_id,tenant_id,meeting_id,amount_micros,status,idempotency_key,expires_at)
      VALUES(?,?,?,?,'REVIEW',?,UTC_TIMESTAMP(3)+INTERVAL 5 MINUTE)`,[executionId,tenantId,meetingId,maxCostMicros,`tool:${executionId}`]);
    await db.execute('INSERT INTO budget_dispatch(reservation_id,provider,model) VALUES(?,?,?)',[executionId,provider,product]);
  }
  async reserve(tenantId:string,meetingId:string|undefined,amountMicros:bigint,idempotencyKey:string,ttlSeconds=300):Promise<{reservationId:string;amountMicros:string}>{
    if(!/^[A-Za-z0-9_-]{1,64}$/.test(tenantId)||amountMicros<=0n||amountMicros>18446744073709551615n||
      !/^[A-Za-z0-9._:-]{1,128}$/.test(idempotencyKey)||!Number.isInteger(ttlSeconds)||ttlSeconds<10||ttlSeconds>3600)
      throw new DomainError('INVALID_RESERVATION','费用预留参数无效');
    const connection=await this.pool.getConnection();
    try{
      await connection.beginTransaction();
      if(this.reconciliation)await lockBudgetTenant(connection,tenantId);
      const cap=await this.limit(connection,tenantId);
      const [afterLock]=await connection.execute<RowDataPacket[]>(`SELECT reservation_id,tenant_id,meeting_id,CAST(amount_micros AS CHAR) AS amount_micros,status,
        expires_at>CURRENT_TIMESTAMP(3) AS unexpired FROM budget_reservations WHERE idempotency_key=? FOR UPDATE`,[idempotencyKey]);
      if(afterLock.length){const row=afterLock[0]!;if(row.tenant_id!==tenantId||row.meeting_id!==(meetingId??null)||String(row.amount_micros)!==amountMicros.toString())
        throw new DomainError('IDEMPOTENCY_CONFLICT','费用幂等键已被其他请求使用',409);
        if(row.status!=='RESERVED'||!Boolean(row.unexpired))throw new DomainError('RESERVATION_EXPIRED','费用预留已失效，请生成新的幂等键',409);
        await connection.commit();return {reservationId:String(row.reservation_id),amountMicros:String(row.amount_micros)};}
      await this.check(connection,tenantId,cap,amountMicros);
      const reservationId=randomUUID();
      await connection.execute(`INSERT INTO budget_reservations(reservation_id,tenant_id,meeting_id,amount_micros,status,idempotency_key,expires_at)
        VALUES(?,?,?,?,'RESERVED',?,DATE_ADD(CURRENT_TIMESTAMP(3),INTERVAL ? SECOND))`,[reservationId,tenantId,meetingId??null,amountMicros.toString(),idempotencyKey,ttlSeconds]);
      await connection.commit();return {reservationId,amountMicros:amountMicros.toString()};
    }catch(error){await connection.rollback();throw error;}finally{connection.release();}
  }
  async settle(tenantId:string,usage:UsageInput):Promise<void>{
    if([usage.amountMicros,usage.inputUnits,usage.outputUnits].some(n=>n<0n||n>uint64Max)||
      ![usage.provider,usage.model,usage.idempotencyKey].every(v=>typeof v==='string'&&v.length>0&&v.length<=128))
      throw new DomainError('INVALID_USAGE','实际用量数据无效');
    const connection=await this.pool.getConnection();
    try{
      await connection.beginTransaction();
      if(this.reconciliation)await lockBudgetTenant(connection,tenantId);
      const [rows]=await connection.execute<RowDataPacket[]>(`SELECT reservation_id,meeting_id,CAST(amount_micros AS CHAR) AS amount_micros,status FROM budget_reservations
        WHERE reservation_id=? AND tenant_id=? FOR UPDATE`,[usage.reservationId,tenantId]);
      const [existing]=await connection.execute<RowDataPacket[]>(`SELECT tenant_id,reservation_id,provider,model,CAST(amount_micros AS CHAR) AS amount,
        CAST(input_units AS CHAR) AS input,CAST(output_units AS CHAR) AS output FROM usage_ledger WHERE idempotency_key=?`,[usage.idempotencyKey]);
      if(existing.length){const old=existing[0]!;if(old.tenant_id!==tenantId||old.reservation_id!==usage.reservationId||old.provider!==usage.provider||
        old.model!==usage.model||old.amount!==String(usage.amountMicros)||old.input!==String(usage.inputUnits)||old.output!==String(usage.outputUnits))
        throw new DomainError('IDEMPOTENCY_CONFLICT','用量幂等键已被其他记录使用',409);
        await connection.commit();return;}
      const reservation=rows[0];
      if(reservation&&this.reconciliation&&['SETTLED','RELEASED'].includes(reservation.status)){
        const [reviews]=await connection.execute<RowDataPacket[]>(`SELECT actor_id,status,provider,model,outcome,CAST(amount_micros AS CHAR) AS amount,
          CAST(input_units AS CHAR) AS input_units,CAST(output_units AS CHAR) AS output_units FROM budget_review_evidence
          WHERE reservation_id=? AND tenant_id=? AND status IN ('APPLIED','DISPUTED'${this.corrections?",'RESOLVED'":''}) FOR UPDATE`,[usage.reservationId,tenantId]);
        const review=reviews[0];
        if(review){
          if(review.provider!==usage.provider||review.model!==usage.model)
            throw new DomainError('BILLING_TARGET_MISMATCH','用量与发送记录不匹配',409);
          if(review.status==='RESOLVED'){
            // A reviewed supplier statement is the final accounting evidence for this dispute.
            await connection.commit();return;
          }
          const matches=review.provider===usage.provider&&review.model===usage.model&&review.amount===String(usage.amountMicros)&&
            review.input_units===String(usage.inputUnits)&&review.output_units===String(usage.outputUnits);
          if(matches){await connection.commit();return;}
          const difference=usage.amountMicros-BigInt(review.amount);
          await connection.execute(`UPDATE budget_review_evidence SET status='DISPUTED',disputed_micros=GREATEST(disputed_micros,CAST(? AS UNSIGNED))
            WHERE reservation_id=? AND tenant_id=?`,[String(difference>0n?difference:0n),usage.reservationId,tenantId]);
          if(review.status==='APPLIED'){
            await connection.execute(`INSERT INTO audit_log(audit_id,actor_id,action_code,resource_type,resource_id,details_json)
              VALUES(?,?,'budget.review.dispute','RESERVATION',?,?)`,[randomUUID(),review.actor_id,usage.reservationId,
              JSON.stringify({tenantId,source:'LATE_METER',provider:usage.provider,model:usage.model,amountMicros:String(usage.amountMicros),
                inputUnits:String(usage.inputUnits),outputUnits:String(usage.outputUnits)})]);
          }
          await connection.commit();
          throw new DomainError('BUDGET_USAGE_DISPUTED','迟到用量与已入账回执不一致，已登记争议',409);
        }
      }
      if(!reservation||!(this.reconciliation?reservation.status==='REVIEW':
        ['RESERVED','REVIEW'].includes(reservation.status)))throw new DomainError('RESERVATION_NOT_AVAILABLE','费用预留不可用',409);
      if(this.reconciliation){
        const [dispatches]=await connection.execute<RowDataPacket[]>('SELECT provider,model FROM budget_dispatch WHERE reservation_id=?',[usage.reservationId]);
        const dispatch=dispatches[0];
        if(dispatch&&(dispatch.provider!==usage.provider||dispatch.model!==usage.model))
          throw new DomainError('BILLING_TARGET_MISMATCH','用量与发送记录不匹配',409);
      }
      const status=usage.amountMicros>BigInt(String(reservation.amount_micros))?'OVERAGE':'SETTLED';
      await connection.execute(`UPDATE budget_reservations SET status='SETTLED',settled_micros=? WHERE reservation_id=?`,[usage.amountMicros.toString(),usage.reservationId]);
      await connection.execute(`INSERT INTO usage_ledger(usage_id,tenant_id,reservation_id,provider,model,input_units,output_units,
        amount_micros,status,idempotency_key,meeting_id) VALUES(?,?,?,?,?,?,?,?,?,?,?)`,[randomUUID(),tenantId,usage.reservationId,usage.provider,usage.model,
        usage.inputUnits.toString(),usage.outputUnits.toString(),usage.amountMicros.toString(),status,usage.idempotencyKey,reservation.meeting_id??null]);
      if(this.auditUsage)await connection.execute(`UPDATE budget_audit_probes SET status='CLOSED',lease_token=NULL,lease_until=NULL
        WHERE reservation_id=? AND tenant_id=? AND status='PENDING'`,[usage.reservationId,tenantId]);
      await connection.commit();
    }catch(error){await connection.rollback();throw error;}finally{connection.release();}
  }
  async release(reservationId:string,tenantId:string):Promise<void>{
    await this.pool.execute(`UPDATE budget_reservations SET status='RELEASED' WHERE reservation_id=? AND tenant_id=? AND status='RESERVED'`,[reservationId,tenantId]);
  }
  /** Caller must still be before the first upstream request. Do not use after dispatch. */
  async releaseBeforeDispatch(reservationId:string,tenantId:string):Promise<void>{
    await this.pool.execute(`UPDATE budget_reservations SET status='RELEASED' WHERE reservation_id=? AND tenant_id=?
      AND status IN ('RESERVED','REVIEW')`,[reservationId,tenantId]);
  }
  /** Before sending billable data, preserve the reservation even if the relay crashes. */
  async markForReview(reservationId:string,tenantId:string,dispatch?:BudgetDispatch):Promise<void>{
    const mark=async(db:Pool|PoolConnection)=>{
      const [write]=await db.execute<import('mysql2/promise').ResultSetHeader>(`UPDATE budget_reservations SET status='REVIEW'
        WHERE reservation_id=? AND tenant_id=? AND status='RESERVED' AND expires_at>CURRENT_TIMESTAMP(3)`,[reservationId,tenantId]);
      if(write.affectedRows!==1)throw new DomainError('RESERVATION_NOT_AVAILABLE','费用预留不可用',409);
    };
    if(!this.reconciliation||!dispatch){await mark(this.pool);return;}
    if(dispatch.provider.length>64||!modelPattern.test(dispatch.provider)||!modelPattern.test(dispatch.model)||
      dispatch.providerRequestId!==undefined&&!modelPattern.test(dispatch.providerRequestId))
      throw new DomainError('INVALID_USAGE','发送计费数据无效');
    const workspace=dispatch.auditWorkspace;
    if(workspace!==undefined&&(!/^ws-[a-z0-9-]{1,120}(?![\s\S])/.test(workspace)||dispatch.provider!=='bailian'||!isUuid(reservationId)))
      throw new DomainError('INVALID_USAGE','发送计费工作空间无效');
    const db=await this.pool.getConnection();
    try{
      await db.beginTransaction();await mark(db);
      await db.execute('INSERT INTO budget_dispatch(reservation_id,provider,model,provider_request_id) VALUES(?,?,?,?)',
        [reservationId,dispatch.provider,dispatch.model,dispatch.providerRequestId??null]);
      if(this.auditUsage&&workspace)await db.execute(`INSERT INTO budget_audit_probes(reservation_id,tenant_id,workspace_id,status,next_attempt_at)
        VALUES(?,?,?,'PENDING',UTC_TIMESTAMP(3)+INTERVAL 5 MINUTE)`,[reservationId,tenantId,workspace]);
      await db.commit();
    }catch(e){await db.rollback().catch(()=>{});throw e;}
    finally{db.release();}
  }
}
