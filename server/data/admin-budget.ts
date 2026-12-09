import {createHash,randomUUID} from 'node:crypto';
import type {Pool,PoolConnection,RowDataPacket} from 'mysql2/promise';
import {DomainError} from '../../contracts/errors.js';
import {isUint64,isUuid,uint64Max} from '../../contracts/meeting-events.js';
import {billableNamePattern,budgetCorrectionReasons,receiptReferencePattern,tenantIdPattern,type BudgetEvidenceInput,type BudgetLimitInput,
  type BudgetCorrection,type BudgetCorrectionInput,type BudgetOverview,type BudgetPeriod,type BudgetUsage} from '../../contracts/admin-budget.js';
import {assertSystemAdminInTransaction} from '../authz/admin-guard.js';
import {budgetTotals,lockBudgetTenant} from './budget-accounting.js';

const bad=()=>new DomainError('INVALID_BILLING_INPUT','预算或对账参数无效',400);
const stale=()=>new DomainError('BUDGET_VERSION_CONFLICT','预算已变更，请重新读取',409);
const missing=()=>new DomainError('BUDGET_REVIEW_NOT_FOUND','待核对的预留不存在',404);
const evidenceConflict=()=>new DomainError('BUDGET_EVIDENCE_CONFLICT','该回执或预留已登记过其它核对结果',409);
const correctionConflict=()=>new DomainError('BUDGET_CORRECTION_CONFLICT','争议状态、占用或入账金额已变化，请刷新后核对',409);
const billable=new RegExp(billableNamePattern),tenantPattern=new RegExp(tenantIdPattern),reference=new RegExp(receiptReferencePattern);
const periodDate=(v:unknown):v is string=>typeof v==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(v)&&v>='1000-01-01'&&
  Number.isFinite(Date.parse(v))&&new Date(v).toISOString().slice(0,10)===v;
function tenant(value:string){if(!tenantPattern.test(value))throw bad();return value;}
type Evidence=RowDataPacket&{reservation_id:string;tenant_id:string;actor_id:string;provider:string;model:string;receipt_hash:string;
  outcome:'CHARGED'|'NOT_CHARGED';status:string;amount:string;input:string;output:string};
type Hold=RowDataPacket&{tenant_id:string;meeting_id:string|null;amount:string;status:string;settled_micros:string|null;expired:number};
type CorrectionRow=RowDataPacket&{correction_id:string;reservation_id:string;tenant_id:string;actor_id:string;receipt_hash:string;
  reason:BudgetCorrection['reason'];prior_state:string;held:string;previous:string;corrected:string;budget_date_text:string;created:string};
const formatDate=(c:string)=>`DATE_FORMAT(${c},'%Y-%m-%d')`;
const formatTime=(c:string)=>`LEFT(DATE_FORMAT(${c},'%Y-%m-%dT%H:%i:%s.%f'),23)`;
const evidenceSelect=`SELECT reservation_id,tenant_id,actor_id,provider,model,receipt_hash,outcome,status,
  CAST(amount_micros AS CHAR) AS amount,CAST(input_units AS CHAR) AS input,CAST(output_units AS CHAR) AS output,
  CAST(disputed_micros AS CHAR) AS disputed FROM budget_review_evidence`;
const correctionSelect=`SELECT correction_id,reservation_id,tenant_id,actor_id,receipt_hash,reason,prior_state,
  CAST(prior_held_micros AS CHAR) AS held,CAST(previous_micros AS CHAR) AS previous,CAST(corrected_micros AS CHAR) AS corrected,
  ${formatDate('budget_date')} AS budget_date_text,${formatTime('created_at')} AS created FROM budget_corrections`;
const correctionView=(r:CorrectionRow):BudgetCorrection=>({correctionId:r.correction_id,previousMicros:r.previous,correctedMicros:r.corrected,
  deltaMicros:String(BigInt(r.corrected)-BigInt(r.previous)),budgetDate:r.budget_date_text,createdAt:r.created,reason:r.reason});

export class AdminBudget{
  constructor(private readonly pool:Pool,readonly correctionsEnabled=false,private readonly auditUsage=false){}
  private async tx<T>(fn:(db:PoolConnection)=>Promise<T>,readOnly=false){
    const db=await this.pool.getConnection();
    try{
      if(readOnly){await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');await db.query('START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY');}
      else{await db.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');await db.beginTransaction();}
      const result=await fn(db);await db.commit();return result;
    }catch(e){await db.rollback().catch(()=>{});throw e;}
    finally{db.release();}
  }
  async overview(tenantId:string,includeProviderReferences=false,correctionActorId?:string):Promise<BudgetOverview>{
    tenant(tenantId);
    return this.tx(async db=>{
      const [clock]=await db.query<RowDataPacket[]>(`SELECT ${formatDate('CURRENT_DATE()')} AS today`),date=String(clock[0]!.today);
      const [rows]=await db.execute<RowDataPacket[]>(`SELECT ${formatDate('l.period_start')} AS period_start,${formatDate('l.period_end')} AS period_end,
        CAST(l.limit_micros AS CHAR) AS amount,l.enabled,CAST(COALESCE(v.row_version,0) AS CHAR) AS version
        FROM budget_limits l LEFT JOIN budget_limit_versions v ON v.tenant_id=l.tenant_id AND v.period_start=l.period_start
        WHERE l.tenant_id=? ORDER BY (l.enabled=1 AND l.period_start<=? AND l.period_end>=?) DESC,l.period_start DESC LIMIT 50`,[tenantId,date,date]);
      const periods:BudgetPeriod[]=rows.map(r=>({periodStart:r.period_start,periodEnd:r.period_end,limitMicros:r.amount,enabled:Boolean(r.enabled),version:r.version}));
      const activePeriod=periods.find(p=>p.enabled&&p.periodStart<=date&&p.periodEnd>=date)??null;
      const counts=await budgetTotals(db,tenantId,activePeriod?.periodStart??null,true,this.correctionsEnabled);
      const available=activePeriod?BigInt(activePeriod.limitMicros)-counts.spent-counts.reserved-counts.review:null;
      const [reviews]=await db.execute<RowDataPacket[]>(`SELECT b.reservation_id,CAST(b.amount_micros AS CHAR) AS amount,
        ${formatTime('b.expires_at')} AS expires,${formatTime('b.created_at')} AS created,d.provider,d.model,e.status AS evidence,
        ${includeProviderReferences?this.auditUsage?'COALESCE(d.provider_request_id,p.provider_request_id)':'d.provider_request_id':'NULL'} AS provider_request_id,
        b.expires_at<=CURRENT_TIMESTAMP(3) AND COALESCE(d.dispatched_at,b.created_at)<=CURRENT_TIMESTAMP(3)-INTERVAL 5 MINUTE AS eligible
        ${this.auditUsage?`,p.status AS probe_status,CAST(p.input_units AS CHAR) AS probe_input,CAST(p.output_units AS CHAR) AS probe_output`:''}
        FROM budget_reservations b LEFT JOIN budget_dispatch d ON d.reservation_id=b.reservation_id
        LEFT JOIN budget_review_evidence e ON e.reservation_id=b.reservation_id AND e.tenant_id=b.tenant_id
        ${this.auditUsage?'LEFT JOIN budget_audit_probes p ON p.reservation_id=b.reservation_id AND p.tenant_id=b.tenant_id':''}
        WHERE b.tenant_id=? AND b.status='REVIEW' ORDER BY b.expires_at,b.reservation_id LIMIT 50`,[tenantId]);
      const [conflicts]=await db.execute<RowDataPacket[]>(`SELECT e.reservation_id,e.actor_id,e.status,${formatTime('e.created_at')} AS created,
        CAST(e.disputed_micros AS CHAR) AS held,CAST(COALESCE(SUM(u.amount_micros),0) AS CHAR) AS booked,
        ((b.status='RELEASED' AND COUNT(u.usage_id)=0) OR (b.status='SETTLED' AND COUNT(u.usage_id)=1
          AND COALESCE(SUM(u.amount_micros),0)=b.settled_micros)) AS correctable
        FROM budget_review_evidence e LEFT JOIN budget_reservations b ON b.reservation_id=e.reservation_id AND b.tenant_id=e.tenant_id
        LEFT JOIN usage_ledger u ON u.reservation_id=e.reservation_id AND u.tenant_id=e.tenant_id
        WHERE e.tenant_id=? AND e.status IN ('CONFLICT','DISPUTED')
        GROUP BY e.reservation_id,e.actor_id,e.status,e.created_at,e.disputed_micros,b.status,b.settled_micros ORDER BY e.created_at DESC LIMIT 50`,[tenantId]);
      const corrections=this.correctionsEnabled?await this.readCorrections(db,tenantId):undefined;
      return {tenantId,date,periods,activePeriod,settledMicros:String(counts.spent),reservedMicros:String(counts.reserved),
        reviewMicros:String(counts.review),availableMicros:available===null?null:String(available),usage:await this.usage(db,tenantId),
        conflicts:conflicts.map(r=>({reservationId:r.reservation_id,state:r.status,createdAt:r.created,
          bookedMicros:r.booked,heldMicros:r.held,canCorrect:this.correctionsEnabled&&r.correctable===1&&!!correctionActorId&&r.actor_id!==correctionActorId})),
        ...(corrections?{corrections}:{}),
        reviews:reviews.map(r=>({reservationId:r.reservation_id,amountMicros:r.amount,expiresAt:r.expires,createdAt:r.created,
          provider:r.provider??null,model:r.model??null,eligible:r.eligible===1,evidenceState:r.evidence==='PENDING'?'PENDING':null,
          ...((['PENDING','OBSERVED','EXHAUSTED'].includes(r.probe_status))?{auditUsage:{state:r.probe_status,inputUnits:r.probe_input??null,
            outputUnits:r.probe_output??null}}:{}),
          ...(r.provider_request_id?{providerRequestId:String(r.provider_request_id)}:{})}))};
    },true);
  }
  private async usage(db:PoolConnection,tenantId:string,start?:string,end?:string):Promise<BudgetUsage[]>{
    const [rows]=await db.execute<RowDataPacket[]>(`SELECT usage_id,provider,model,status,
      CAST(amount_micros AS CHAR) AS amount,CAST(input_units AS CHAR) AS input,CAST(output_units AS CHAR) AS output,
      ${formatTime('created_at')} AS created FROM usage_ledger WHERE tenant_id=?
      ${start&&end?'AND created_at>=? AND created_at<DATE_ADD(?,INTERVAL 1 DAY)':''}
      ORDER BY created_at DESC,usage_id DESC LIMIT ${start&&end?501:50}`,[tenantId,...(start&&end?[start,end]:[])]);
    return rows.map(r=>({usageId:r.usage_id,provider:r.provider,model:r.model,status:r.status,amountMicros:r.amount,
      inputUnits:r.input,outputUnits:r.output,createdAt:r.created}));
  }
  private async readCorrections(db:PoolConnection,tenantId:string,start?:string,end?:string){
    const [rows]=await db.execute<CorrectionRow[]>(`${correctionSelect} WHERE tenant_id=?
      ${start&&end?'AND budget_date BETWEEN ? AND ?':''} ORDER BY created_at DESC,correction_id DESC LIMIT ${start&&end?501:50}`,
    [tenantId,...(start&&end?[start,end]:[])]);
    return rows.map(correctionView);
  }
  async exportUsage(actor:string,tenantId:string,start:string,end:string){
    tenant(tenantId);if(!isUuid(actor)||!periodDate(start)||!periodDate(end)||start>end||Date.parse(end)-Date.parse(start)>30*86400000)throw bad();
    return this.tx(async db=>{
      const authorize=()=>assertSystemAdminInTransaction(db,actor,'budgetExport',true);
      await authorize();
      const entries=await this.usage(db,tenantId,start,end);
      const corrections=this.correctionsEnabled?await this.readCorrections(db,tenantId,start,end):undefined;
      const count=entries.length+(corrections?.length??0);
      if(count>500)throw new DomainError('BUDGET_EXPORT_TOO_LARGE','该区间超过 500 条，请缩小日期范围',422);
      await this.audit(db,actor,'budget.export','TENANT',tenantId,{start,end,count});
      await authorize();return {tenantId,start,end,entries,...(corrections?{corrections}:{})};
    });
  }
  async putPeriod(actor:string,tenantId:string,input:BudgetLimitInput):Promise<BudgetPeriod>{
    tenant(tenantId);
    const {periodStart:start,periodEnd:end,limitMicros,enabled,expectedVersion}=input;
    if(!isUuid(actor)||!periodDate(start)||!periodDate(end)||end<start||typeof enabled!=='boolean'||
      !isUint64(limitMicros)||expectedVersion!==null&&!isUint64(expectedVersion))throw bad();
    return this.tx(async db=>{
      const authorize=()=>assertSystemAdminInTransaction(db,actor,'budgetWrite',true);
      await authorize();await lockBudgetTenant(db,tenantId);
      const [row]=await db.execute<RowDataPacket[]>(`SELECT ${formatDate('l.period_end')} AS period_end,l.enabled,CAST(l.limit_micros AS CHAR) AS amount,
        CAST(COALESCE(v.row_version,0) AS CHAR) AS version FROM budget_limits l
        LEFT JOIN budget_limit_versions v ON v.tenant_id=l.tenant_id AND v.period_start=l.period_start
        WHERE l.tenant_id=? AND l.period_start=? FOR UPDATE`,[tenantId,start]);
      const old=row[0];if((old?.version??null)!==expectedVersion)throw stale();
      const [overlap]=await db.execute<RowDataPacket[]>(`SELECT 1 FROM budget_limits WHERE tenant_id=? AND period_start<>? AND enabled=1
        AND period_start<=? AND period_end>=? LIMIT 1`,[tenantId,start,end,start]);
      if(enabled&&overlap.length)throw new DomainError('BUDGET_PERIOD_OVERLAP','启用的预算周期不能重叠',409);
      if(old?.period_end===end&&old.amount===limitMicros&&Boolean(old.enabled)===enabled)
        return {periodStart:start,periodEnd:end,limitMicros,enabled,version:old.version};
      const next=BigInt(old?.version??0)+1n;if(next>uint64Max)throw stale();
      await db.execute(`INSERT INTO budget_limits(tenant_id,period_start,period_end,limit_micros,enabled) VALUES(?,?,?,?,?)
        ON DUPLICATE KEY UPDATE period_end=?,limit_micros=?,enabled=?`,[tenantId,start,end,limitMicros,enabled,end,limitMicros,enabled]);
      await db.execute(`INSERT INTO budget_limit_versions(tenant_id,period_start,row_version) VALUES(?,?,?)
        ON DUPLICATE KEY UPDATE row_version=?`,[tenantId,start,String(next),String(next)]);
      await this.audit(db,actor,'budget.limit.update','TENANT',tenantId,{periodStart:start,periodEnd:end,limitMicros,enabled,
        previous:old?{periodEnd:old.period_end,limitMicros:old.amount,enabled:Boolean(old.enabled),version:old.version}:null,version:String(next)});
      await authorize();return {periodStart:start,periodEnd:end,limitMicros,enabled,version:String(next)};
    });
  }
  async recordEvidence(actor:string,tenantId:string,input:BudgetEvidenceInput){
    tenant(tenantId);
    const {reservationId,provider,model,receiptRef,outcome,amountMicros,inputUnits,outputUnits}=input;
    if(!isUuid(actor)||!isUuid(reservationId)||!billable.test(provider)||provider.length>64||!billable.test(model)||!reference.test(receiptRef)||
      !['CHARGED','NOT_CHARGED'].includes(outcome)||!isUint64(amountMicros)||!isUint64(inputUnits)||!isUint64(outputUnits)||
      outcome==='NOT_CHARGED'&&[amountMicros,inputUnits,outputUnits].some(n=>n!=='0'))throw bad();
    const fingerprint=createHash('sha256').update(JSON.stringify([provider.toLowerCase(),receiptRef])).digest('hex');
    try{return await this.tx(async db=>{
      const authorize=()=>assertSystemAdminInTransaction(db,actor,'budgetReconcile',true);
      await authorize();await lockBudgetTenant(db,tenantId);
      const hold=await this.hold(db,tenantId,reservationId);if(!hold)throw missing();
      const [ledger]=await db.execute<Evidence[]>(evidenceSelect+' WHERE reservation_id=?',[reservationId]);
      const prior=ledger[0];
      if(prior){
        if(prior.tenant_id!==tenantId||prior.receipt_hash!==fingerprint||prior.provider!==provider||prior.model!==model||prior.outcome!==outcome||
          prior.amount!==amountMicros||prior.input!==inputUnits||prior.output!==outputUnits)throw evidenceConflict();
        return {reservationId,status:prior.status};
      }
      if(hold.status!=='REVIEW'||!hold.expired)throw new DomainError('BUDGET_REVIEW_NOT_READY','预留尚在使用中或已处理，不能登记对账',409);
      const [context]=await db.execute<RowDataPacket[]>(`SELECT d.provider,d.model,
        ${this.auditUsage?'COALESCE(d.provider_request_id,p.provider_request_id)':'d.provider_request_id'} AS provider_request_id,
        COALESCE(d.dispatched_at,b.created_at)<=CURRENT_TIMESTAMP(3)-INTERVAL 5 MINUTE AS old_enough
        FROM budget_reservations b LEFT JOIN budget_dispatch d ON d.reservation_id=b.reservation_id
        ${this.auditUsage?'LEFT JOIN budget_audit_probes p ON p.reservation_id=b.reservation_id AND p.tenant_id=b.tenant_id':''}
        WHERE b.reservation_id=?`,[reservationId]);
      if(context[0]?.old_enough!==1)throw new DomainError('BUDGET_REVIEW_NOT_READY','发送后五分钟内暂不可登记对账',409);
      if(context[0]?.provider&&(context[0].provider!==provider||context[0].model!==model||
        context[0].provider_request_id&&context[0].provider_request_id!==receiptRef))
        throw new DomainError('BILLING_TARGET_MISMATCH','回执与供应商发送记录不匹配',409);
      if(this.correctionsEnabled)await this.claimReceipt(db,fingerprint,tenantId,reservationId,'REVIEW');
      await db.execute(`INSERT INTO budget_review_evidence(reservation_id,tenant_id,actor_id,provider,model,receipt_hash,outcome,status,
        amount_micros,input_units,output_units) VALUES(?,?,?,?,?,?,?,'PENDING',?,?,?)`,[reservationId,tenantId,actor,provider,model,fingerprint,
        outcome,amountMicros,inputUnits,outputUnits]);
      await this.audit(db,actor,'budget.review.record','RESERVATION',reservationId,{tenantId,provider,model,outcome,amountMicros});
      await authorize();return {reservationId,status:'PENDING'};
    });}catch(e){if((e as {code?:string})?.code==='ER_DUP_ENTRY')throw evidenceConflict();throw e;}
  }
  private claimReceipt(db:PoolConnection,hash:string,tenantId:string,reservationId:string,purpose:'REVIEW'|'CORRECTION'){
    return db.execute(`INSERT INTO budget_receipt_claims(receipt_hash,tenant_id,reservation_id,purpose) VALUES(?,?,?,?)`,
      [hash,tenantId,reservationId,purpose]);
  }
  async correct(actor:string,tenantId:string,input:BudgetCorrectionInput):Promise<BudgetCorrection>{
    tenant(tenantId);
    const {commandId,reservationId,expectedState,expectedBookedMicros,expectedHeldMicros,correctedMicros,receiptRef,reason}=input;
    if(!this.correctionsEnabled||!isUuid(actor)||!isUuid(commandId)||!isUuid(reservationId)||!['CONFLICT','DISPUTED'].includes(expectedState)||
      ![expectedBookedMicros,expectedHeldMicros,correctedMicros].every(v=>isUint64(v)&&String(BigInt(v))===v)||
      typeof receiptRef!=='string'||!reference.test(receiptRef)||
      !budgetCorrectionReasons.includes(reason))throw bad();
    try{return await this.tx(async db=>{
      const authorize=()=>assertSystemAdminInTransaction(db,actor,'budgetCorrect',true);
      await authorize();await lockBudgetTenant(db,tenantId);
      const hold=await this.hold(db,tenantId,reservationId);if(!hold)throw missing();
      const [evidence]=await db.execute<Evidence[]>(evidenceSelect+' WHERE reservation_id=? AND tenant_id=? FOR UPDATE',[reservationId,tenantId]);
      const e=evidence[0];if(!e)throw missing();
      const hash=createHash('sha256').update(JSON.stringify([e.provider.toLowerCase(),receiptRef])).digest('hex');
      const [earlier]=await db.execute<CorrectionRow[]>(correctionSelect+' WHERE correction_id=?',[commandId]);
      const previous=earlier[0];
      if(previous){
        if(previous.tenant_id!==tenantId||previous.reservation_id!==reservationId||previous.actor_id!==actor||previous.receipt_hash!==hash||
          previous.reason!==reason||previous.prior_state!==expectedState||previous.held!==expectedHeldMicros||
          previous.previous!==expectedBookedMicros||previous.corrected!==correctedMicros)throw correctionConflict();
        return correctionView(previous);
      }
      if(e.actor_id===actor)throw new DomainError('BUDGET_CORRECTION_REVIEWER_REQUIRED','更正须由未登记原回执的另一名管理员审核',403);
      if(e.status!==expectedState||e.disputed!==expectedHeldMicros||!['SETTLED','RELEASED'].includes(hold.status))throw correctionConflict();
      const [posted]=await db.execute<RowDataPacket[]>(`SELECT CAST(amount_micros AS CHAR) AS amount,${formatDate('created_at')} AS charge_day
        FROM usage_ledger WHERE reservation_id=? AND tenant_id=? LIMIT 2`,[reservationId,tenantId]);
      if(posted.length!==(hold.status==='SETTLED'?1:0)||posted[0]&&posted[0].amount!==hold.settled_micros)throw correctionConflict();
      if((posted[0]?.amount??'0')!==expectedBookedMicros)throw correctionConflict();
      const [reused]=await db.execute<RowDataPacket[]>('SELECT 1 FROM budget_review_evidence WHERE receipt_hash=? LIMIT 1',[hash]);
      if(reused.length)throw evidenceConflict();
      await this.claimReceipt(db,hash,tenantId,reservationId,'CORRECTION');
      await db.execute(`INSERT INTO budget_corrections(correction_id,reservation_id,tenant_id,actor_id,receipt_hash,reason,prior_state,
        prior_held_micros,previous_micros,corrected_micros,budget_date) VALUES(?,?,?,?,?,?,?,?,?,?,COALESCE(?,CURRENT_DATE()))`,
      [commandId,reservationId,tenantId,actor,hash,reason,expectedState,expectedHeldMicros,expectedBookedMicros,correctedMicros,posted[0]?.charge_day??null]);
      await db.execute("UPDATE budget_review_evidence SET status='RESOLVED',disputed_micros=0 WHERE reservation_id=? AND tenant_id=?",[reservationId,tenantId]);
      await this.audit(db,actor,'budget.review.correct','RESERVATION',reservationId,{tenantId,correctionId:commandId,reason,
        previousMicros:expectedBookedMicros,correctedMicros,priorHeldMicros:expectedHeldMicros});
      await authorize();
      const [rows]=await db.execute<CorrectionRow[]>(correctionSelect+' WHERE correction_id=?',[commandId]);
      return correctionView(rows[0]!);
    });}catch(e){if((e as {code?:string})?.code==='ER_DUP_ENTRY')throw evidenceConflict();throw e;}
  }
  private async hold(db:PoolConnection,tenantId:string,reservationId:string){
    const [rows]=await db.execute<Hold[]>(`SELECT tenant_id,meeting_id,status,CAST(amount_micros AS CHAR) AS amount,
      CAST(settled_micros AS CHAR) AS settled_micros,
      expires_at<=CURRENT_TIMESTAMP(3) AS expired FROM budget_reservations WHERE reservation_id=? AND tenant_id=? FOR UPDATE`,[reservationId,tenantId]);
    return rows[0];
  }
  /** No supplier call here. A reservation that may have reached a supplier stays held until evidence arrives. */
  async runBatch():Promise<number>{
    const [pending]=await this.pool.query<Evidence[]>(evidenceSelect+" WHERE status='PENDING' ORDER BY created_at,reservation_id LIMIT 20");
    let count=0;
    for(const e of pending)if(await this.apply(e.tenant_id,e.reservation_id))count++;
    const [changed]=await this.pool.execute<import('mysql2/promise').ResultSetHeader>(`UPDATE budget_reservations FORCE INDEX (ix_budget_expiry) SET status='RELEASED'
      WHERE status='RESERVED' AND expires_at<=CURRENT_TIMESTAMP(3) ORDER BY expires_at,reservation_id LIMIT 100`);
    return count+changed.affectedRows;
  }
  private async apply(tenantId:string,reservationId:string){
    return this.tx(async db=>{
      await lockBudgetTenant(db,tenantId);
      const hold=await this.hold(db,tenantId,reservationId);
      const [rows]=await db.execute<Evidence[]>(evidenceSelect+' WHERE reservation_id=? AND tenant_id=? FOR UPDATE',[reservationId,tenantId]);
      const e=rows[0];if(!e||e.status!=='PENDING')return false;
      let status='APPLIED',difference=0n;
      if(hold?.status==='REVIEW'&&hold.expired){
        if(e.outcome==='CHARGED'){
          await db.execute(`INSERT INTO usage_ledger(usage_id,tenant_id,reservation_id,provider,model,input_units,output_units,
            amount_micros,status,idempotency_key,meeting_id) VALUES(?,?,?,?,?,?,?,?,?,?,?)`,[randomUUID(),tenantId,reservationId,
            e.provider,e.model,e.input,e.output,e.amount,BigInt(e.amount)>BigInt(hold.amount)?'OVERAGE':'SETTLED',
            'provider-reconcile:'+reservationId,hold.meeting_id]);
          await db.execute("UPDATE budget_reservations SET status='SETTLED',settled_micros=? WHERE reservation_id=?",[e.amount,reservationId]);
        }else if(e.outcome==='NOT_CHARGED'){
          await db.execute("UPDATE budget_reservations SET status='RELEASED' WHERE reservation_id=?",[reservationId]);
        }else status='CONFLICT';
      }else{
        const [usage]=await db.execute<RowDataPacket[]>(`SELECT provider,model,CAST(amount_micros AS CHAR) AS amount,
          CAST(input_units AS CHAR) AS input_units,CAST(output_units AS CHAR) AS output_units FROM usage_ledger WHERE reservation_id=? AND tenant_id=?`,
        [reservationId,tenantId]);
        const actual=usage[0];
        const agrees=actual&&actual.provider===e.provider&&actual.model===e.model&&actual.amount===e.amount&&actual.input_units===e.input&&
          actual.output_units===e.output&&(e.outcome==='CHARGED'||actual.amount==='0');
        status=agrees?'SUPERSEDED':'CONFLICT';
        if(!agrees&&hold?.status!=='REVIEW'){
          const delta=BigInt(e.amount)-BigInt(actual?.amount??'0');if(delta>0n)difference=delta;
        }
      }
      await db.execute(`UPDATE budget_review_evidence SET status=?,disputed_micros=?,applied_at=CURRENT_TIMESTAMP(3) WHERE reservation_id=?`,
        [status,String(difference),reservationId]);
      if(this.auditUsage&&status==='APPLIED')await db.execute(`UPDATE budget_audit_probes SET status='CLOSED',lease_token=NULL,lease_until=NULL
        WHERE reservation_id=? AND tenant_id=? AND status='PENDING'`,[reservationId,tenantId]);
      await this.audit(db,e.actor_id,status==='APPLIED'?'budget.review.apply':status==='SUPERSEDED'?'budget.review.supersede':
        'budget.review.conflict','RESERVATION',reservationId,{tenantId,outcome:e.outcome});
      return true;
    });
  }
  private async audit(db:PoolConnection,actor:string,action:string,type:string,resource:string,details:object){
    await db.execute(`INSERT INTO audit_log(audit_id,actor_id,action_code,resource_type,resource_id,details_json)
      VALUES(?,?,?,?,?,?)`,[randomUUID(),actor,action,type,resource,JSON.stringify(details)]);
  }
}
