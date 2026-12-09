import {createHash,randomUUID} from 'node:crypto';
import type {Pool,PoolConnection,RowDataPacket} from 'mysql2/promise';
import type {CapabilityExecutionState,CapabilityImpact,CapabilityProposal} from '../../contracts/capabilities.js';
import {DomainError} from '../../contracts/errors.js';
import {isUint64,isUuid} from '../../contracts/meeting-events.js';
import type {AuthService} from '../authz/auth-service.js';
import {authorize} from '../authz/permissions.js';
import {verifyMeetingGrants} from '../data/meeting-writes.js';
import type {BudgetService} from '../data/budget-service.js';
import {CapabilityRegistry,type CapabilityJson} from './registry.js';

type Actor=Awaited<ReturnType<AuthService['authenticateWithSession']>>;
type Auth=Pick<AuthService,'authenticateWithSession'|'assertSessionInTransaction'>;
type Context={meetingId:string;tenantId:string;actorId:string;taskId:string;executionId:string};
type Outcome={state:'applied';bytes:Uint8Array}|{state:'notApplied'}|{state:'unknown'};
type Evidence=Outcome&{executionId:string};

export interface CapabilityAdapter{
  releaseHash:string;
  billing?:Readonly<{provider:string;product:string}>;
  // In-process, reviewed adapter. No I/O in preview, and only database checks in allow().
  preview(context:Context,input:CapabilityJson):CapabilityImpact;
  allow(db:PoolConnection,context:Context,impact:CapabilityImpact,phase:'propose'|'approve'|'dispatch'|'reconcile'):Promise<void>;
  run(context:Context,input:CapabilityJson,signal:AbortSignal,maxOutputBytes:number):Promise<Outcome>;
  check?(context:Context,impact:CapabilityImpact,signal:AbortSignal,maxOutputBytes:number):Promise<Evidence>;
}
export type CapabilityRuntime={adapter:CapabilityAdapter;registry:CapabilityRegistry};
export type CapabilityRuntimeLookup=(name:string)=>CapabilityRuntime|undefined;
export type CapabilityCatalog=(db:PoolConnection,tenantId:string)=>Promise<(ReturnType<CapabilityRegistry['publicDescriptor']>&{maxCostMicros:string})[]>;

type Execution=RowDataPacket&{execution_id:string;meeting_id:string;tenant_id:string;actor_id:string;device_id:string;task_id:string;
  lease_owner_id:string;epoch:string;tool_name:string;release_hash:string;schema_hash:string;action_digest:string;input_json:CapabilityJson;
  impact_json:CapabilityImpact;state:CapabilityExecutionState;approval_expired:number;work_expired:number;expires:string;
  work_token:string|null;result_json:CapabilityJson;reason_code:string|null};
type FinalState='SUCCEEDED'|'FAILED'|'UNKNOWN'|'INVALID_RESULT'|'CANCELLED_SAFE';
type Result={state:FinalState;code?:string;output?:CapabilityJson};
const uncertain=['UNKNOWN','INVALID_RESULT'];
const inFlight=['DISPATCHED','CANCEL_REQUESTED'];
const selection=`*,CAST(lease_epoch AS CHAR) AS epoch,expires_at<=UTC_TIMESTAMP(3) AS approval_expired,
  work_until<=UTC_TIMESTAMP(3) AS work_expired,DATE_FORMAT(expires_at,'%Y-%m-%dT%H:%i:%s.%fZ') AS expires`;
const missing=()=>new DomainError('CAPABILITY_EXECUTION_NOT_FOUND','工具执行记录不存在',404);
const stale=()=>new DomainError('CAPABILITY_COMMAND_CONFLICT','工具审批或参数已变更',409);
const invalid=()=>new DomainError('CAPABILITY_COMMAND_INVALID','工具执行参数无效');
const unavailable=()=>new DomainError('CAPABILITY_NOT_AVAILABLE','工具未启用',503);
const sameHash=(value:unknown)=>typeof value==='string'&&/^[0-9a-f]{64}$/.test(value);
const context=(row:Execution):Context=>({meetingId:row.meeting_id,tenantId:row.tenant_id,actorId:row.actor_id,
  executionId:row.execution_id,taskId:row.task_id});
const view=(r:Execution)=>({executionId:r.execution_id,taskId:r.task_id,name:r.tool_name,digest:r.action_digest,
  state:r.state,expiresAt:r.expires,impact:r.impact_json,reasonCode:r.reason_code,result:r.result_json});
const impactSignature=(impact:CapabilityImpact)=>[impact.target,impact.description,impact.maxCostMicros];
const actionDigest=(c:Context,device:string,owner:string,epoch:string,name:string,release:string,schema:string,input:string,
  effect:string,impact:CapabilityImpact)=>createHash('sha256').update(JSON.stringify([c.tenantId,c.actorId,c.meetingId,c.taskId,c.executionId,
    device,owner,epoch,name,release,schema,input,effect,...impactSignature(impact)])).digest('hex');

function reviewedImpact(v:CapabilityImpact):CapabilityImpact{
  if(!v||typeof v.target!=='string'||!v.target.trim()||v.target.length>240||typeof v.description!=='string'||
    !v.description.trim()||v.description.length>600||!isUint64(v.maxCostMicros))throw unavailable();
  return {target:v.target,description:v.description,maxCostMicros:v.maxCostMicros};
}

export class CapabilityExecutions{
  private readonly adapters:ReadonlyMap<string,CapabilityAdapter>;
  constructor(private readonly pool:Pool,private readonly auth:Auth,private readonly registry:CapabilityRegistry,
    adapters:ReadonlyMap<string,CapabilityAdapter>,private readonly budget?:Pick<BudgetService,'reserveToolDispatch'>,
    private readonly remote?:CapabilityRuntimeLookup,private readonly remoteCatalog?:CapabilityCatalog){
    this.adapters=new Map([...adapters].map(([name,adapter])=>[name,{releaseHash:adapter.releaseHash,preview:adapter.preview.bind(adapter),
      allow:adapter.allow.bind(adapter),run:adapter.run.bind(adapter),...(adapter.check?{check:adapter.check.bind(adapter)}:{}),
      ...(adapter.billing?{billing:{...adapter.billing}}:{})}]));
  }

  private billing(adapter:CapabilityAdapter,impact:CapabilityImpact){
    if(impact.maxCostMicros==='0'){
      if(adapter.billing)throw unavailable();
      return undefined;
    }
    if(!adapter.billing||!this.budget)throw new DomainError('CAPABILITY_BILLING_UNAVAILABLE','此工具缺少可核对的费用策略',503);
    return adapter.billing;
  }

  private async tx<T>(fn:(db:PoolConnection)=>Promise<T>):Promise<T>{
    const db=await this.pool.getConnection();
    try{await db.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');await db.beginTransaction();const out=await fn(db);await db.commit();return out;}
    catch(error){try{await db.rollback();}catch{db.destroy();}throw error;}finally{db.release();}
  }
  private async access(db:PoolConnection,actor:Actor,meetingId:string,active=false,write=true){
    if(!isUuid(meetingId)||!actor.deviceId)throw invalid();
    const {principal:p,sessionId}=actor,codes=write?['meeting.read','extension.execute']:['meeting.read'];
    const [rows]=await db.execute<RowDataPacket[]>('SELECT owner_id,tenant_id,status FROM meetings WHERE meeting_id=? FOR UPDATE',[meetingId]);
    const m=rows[0];if(!m||m.owner_id!==p.userId||m.tenant_id!==p.tenantId)throw missing();
    authorize(p,codes,{tenantId:p.tenantId,ownerId:p.userId});
    await verifyMeetingGrants(db,p,codes,true);
    await this.auth.assertSessionInTransaction(db,sessionId,p.userId);
    if(active&&m.status!=='ACTIVE')throw new DomainError('MEETING_NOT_ACTIVE','会议未运行',409);
  }
  private async lease(db:PoolConnection,meeting:string,owner:string,epoch:string){
    const [rows]=await db.execute<RowDataPacket[]>(`SELECT 1 FROM analysis_leases WHERE meeting_id=? AND owner_device_id=?
      AND lease_epoch=CAST(? AS UNSIGNED) AND lease_until>UTC_TIMESTAMP(3) FOR SHARE`,[meeting,owner,epoch]);
    if(!rows.length)throw new DomainError('LEASE_FENCED','分析租约已变化，请重新发起操作',409);
  }
  private runtime(name:string,releaseHash?:string,schemaHash?:string){
    const builtin=this.adapters.get(name),external=builtin?undefined:this.remote?.(name),adapter=builtin??external?.adapter;
    if(!adapter)throw (releaseHash?stale():unavailable());
    const registry=builtin?this.registry:external!.registry,policy=registry.runtimePolicy(name);
    if(adapter.releaseHash!==policy.releaseHash||releaseHash!==undefined&&(releaseHash!==policy.releaseHash||schemaHash!==policy.schemaHash))throw stale();
    return {adapter,registry,...policy};
  }
  private async row(db:PoolConnection,meeting:string,id:string,actor?:Actor){
    if(!isUuid(id))throw invalid();
    const [rows]=await db.execute<Execution[]>(`SELECT ${selection} FROM capability_executions WHERE execution_id=? AND meeting_id=? FOR UPDATE`,[id,meeting]);
    const r=rows[0];if(!r||actor&&(r.actor_id!==actor.principal.userId||r.tenant_id!==actor.principal.tenantId))throw missing();return r;
  }
  private async audit(db:PoolConnection,c:Context,state:CapabilityExecutionState,reason?:string){
    await db.execute(`INSERT INTO audit_log(audit_id,actor_id,action_code,resource_type,resource_id,details_json)
      VALUES(?,?,'extension.execution.transition','TOOL_EXECUTION',?,?)`,[randomUUID(),c.actorId,c.executionId,
      JSON.stringify({meetingId:c.meetingId,taskId:c.taskId,state,reason:reason??null})]);
    await db.execute(`INSERT INTO event_outbox(outbox_id,aggregate_type,aggregate_id,event_type,payload_json,status,available_at)
      VALUES(?,'TOOL_EXECUTION',?,'capability.execution.changed',?,'PENDING',UTC_TIMESTAMP(3))`,[randomUUID(),c.executionId,
      JSON.stringify({executionId:c.executionId,meetingId:c.meetingId,state})]);
  }
  private async change(db:PoolConnection,r:Execution,state:CapabilityExecutionState,code?:string,output?:CapabilityJson){
    const clear=!['PREPARED','DISPATCHED','CANCEL_REQUESTED'].includes(state);
    await db.execute(`UPDATE capability_executions SET state=?,reason_code=?,result_json=?,
      input_json=IF(?,NULL,input_json),work_token=IF(?,NULL,work_token),work_until=IF(?,NULL,work_until) WHERE execution_id=?`,
      [state,code??null,output===undefined?null:JSON.stringify(output),clear,clear,clear,r.execution_id]);
    await this.audit(db,context(r),state,code);
    return {...r,state,reason_code:code??null,result_json:output??null};
  }
  private async expire(db:PoolConnection,r:Execution){
    if(r.approval_expired&&['WAITING_APPROVAL','PREPARED'].includes(r.state))return this.change(db,r,'EXPIRED');
    if(r.work_expired&&inFlight.includes(r.state))return this.change(db,r,'UNKNOWN','DISPATCH_RESULT_MISSING');
    return r;
  }

  async propose(token:string,meetingId:string,p:CapabilityProposal){
    if(!isUuid(p.executionId)||!isUuid(p.taskId)||!isUuid(p.ownerId)||!isUint64(p.epoch)||p.epoch==='0')throw invalid();
    const actor=await this.auth.authenticateWithSession(token),user=actor.principal;
    if(!actor.deviceId)throw invalid();
    const device=actor.deviceId;
    return this.tx(async db=>{
      await this.access(db,actor,meetingId,true);
      const {adapter,registry,sideEffect}=this.runtime(p.name),input=registry.validateInput(p.name,p.input);
      const c:Context={meetingId,tenantId:user.tenantId,actorId:user.userId,executionId:p.executionId,taskId:p.taskId};
      const impact=reviewedImpact(adapter.preview(c,input.value)),billing=this.billing(adapter,impact);
      const digest=actionDigest(c,device,p.ownerId,p.epoch,p.name,input.releaseHash,input.schemaHash,input.inputHash,
        [sideEffect,billing?.provider,billing?.product].join('/'),impact);
      const old=await this.row(db,meetingId,p.executionId,actor).catch(error=>{if(error instanceof DomainError&&error.code==='CAPABILITY_EXECUTION_NOT_FOUND')return undefined;throw error;});
      if(old){if(old.action_digest!==digest)throw stale();return view(await this.expire(db,old));}
      await this.lease(db,meetingId,p.ownerId,p.epoch);
      await adapter.allow(db,c,impact,'propose');
      const [pending]=await db.execute<RowDataPacket[]>(`SELECT COUNT(*) AS n FROM capability_executions WHERE meeting_id=? AND actor_id=?
        AND state IN ('WAITING_APPROVAL','PREPARED') AND expires_at>UTC_TIMESTAMP(3)`,[meetingId,user.userId]);
      if(Number(pending[0]?.n)>=16)throw new DomainError('CAPABILITY_APPROVAL_LIMIT','当前会议待确认工具过多',429);
      try{await db.execute(`INSERT INTO capability_executions(execution_id,meeting_id,tenant_id,actor_id,device_id,task_id,lease_owner_id,
        lease_epoch,tool_name,release_hash,schema_hash,action_digest,input_json,impact_json,state,expires_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,'WAITING_APPROVAL',UTC_TIMESTAMP(3)+INTERVAL 5 MINUTE)`,
        [p.executionId,meetingId,c.tenantId,c.actorId,actor.deviceId!,p.taskId,p.ownerId,p.epoch,p.name,input.releaseHash,input.schemaHash,digest,
          JSON.stringify(input.value),JSON.stringify(impact)]);}
      catch(error){if((error as {code?:string})?.code==='ER_DUP_ENTRY')throw stale();throw error;}
      await this.audit(db,c,'WAITING_APPROVAL');return view(await this.row(db,meetingId,p.executionId));
    });
  }

  async decide(token:string,meetingId:string,id:string,digest:string,approved:boolean){
    if(!sameHash(digest)||typeof approved!=='boolean')throw invalid();
    const actor=await this.auth.authenticateWithSession(token);
    return this.tx(async db=>{
      await this.access(db,actor,meetingId,approved);
      const r=await this.expire(db,await this.row(db,meetingId,id,actor));
      if(r.action_digest!==digest)throw stale();
      if(r.state!=='WAITING_APPROVAL')return view(r);
      if(!approved)return view(await this.change(db,r,'REJECTED'));
      const {adapter}=this.runtime(r.tool_name,r.release_hash,r.schema_hash);
      await this.lease(db,meetingId,r.lease_owner_id,r.epoch);
      await adapter.allow(db,context(r),r.impact_json,'approve');
      const fresh=await this.expire(db,await this.row(db,meetingId,id,actor));
      return view(fresh.state==='WAITING_APPROVAL'?await this.change(db,fresh,'PREPARED'):fresh);
    });
  }

  async get(token:string,meetingId:string,id:string){
    const actor=await this.auth.authenticateWithSession(token);
    return this.tx(async db=>{await this.access(db,actor,meetingId);return view(await this.expire(db,await this.row(db,meetingId,id,actor)));});
  }

  async list(token:string,meetingId:string){
    const actor=await this.auth.authenticateWithSession(token);
    return this.tx(async db=>{
      await this.access(db,actor,meetingId);
      const [rows]=await db.execute<Execution[]>(`SELECT execution_id,task_id,tool_name,action_digest,state,impact_json,reason_code,
        NULL AS result_json,DATE_FORMAT(expires_at,'%Y-%m-%dT%H:%i:%s.%fZ') AS expires
        FROM capability_executions WHERE meeting_id=? AND actor_id=? AND tenant_id=?
        ORDER BY created_at DESC,execution_id DESC LIMIT 20`,[meetingId,actor.principal.userId,actor.principal.tenantId]);
      return {executions:rows.map(view)};
    });
  }
  async tools(token:string,meetingId:string){
    const actor=await this.auth.authenticateWithSession(token);
    return this.tx(async db=>{
      await this.access(db,actor,meetingId);
      return {tools:await this.remoteCatalog?.(db,actor.principal.tenantId)??[]};
    });
  }

  async cancel(token:string,meetingId:string,id:string){
    const actor=await this.auth.authenticateWithSession(token);
    return this.tx(async db=>{
      await this.access(db,actor,meetingId,false,false);
      const r=await this.expire(db,await this.row(db,meetingId,id,actor));
      const x=['WAITING_APPROVAL','PREPARED'].includes(r.state)?await this.change(db,r,'CANCELLED_SAFE'):
        r.state==='DISPATCHED'?await this.change(db,r,'CANCEL_REQUESTED'):r;
      return {executionId:x.execution_id,state:x.state};
    });
  }

  async dispatch(token:string,meetingId:string,id:string,requestSignal:AbortSignal){
    const actor=await this.auth.authenticateWithSession(token);
    const plan=await this.tx(async db=>{
      await this.access(db,actor,meetingId);
      const r=await this.expire(db,await this.row(db,meetingId,id,actor));
      if(r.state==='WAITING_APPROVAL')throw new DomainError('CAPABILITY_APPROVAL_REQUIRED','工具操作尚未确认',409);
      if(r.state!=='PREPARED')return {state:view(r)};
      if(actor.deviceId!==r.device_id)throw new DomainError('CAPABILITY_DEVICE_MISMATCH','请在发起设备上执行操作',409);
      const {adapter,registry,maxOutputBytes,timeoutMs,sideEffect}=this.runtime(r.tool_name,r.release_hash,r.schema_hash);
      const c=context(r),input=registry.validateInput(r.tool_name,r.input_json);
      const current=reviewedImpact(adapter.preview(c,input.value));
      const billing=this.billing(adapter,current);
      if(actionDigest(c,r.device_id,r.lease_owner_id,r.epoch,r.tool_name,r.release_hash,r.schema_hash,input.inputHash,
        [sideEffect,billing?.provider,billing?.product].join('/'),current)!==r.action_digest||
        JSON.stringify(impactSignature(current))!==JSON.stringify(impactSignature(r.impact_json)))throw stale();
      await adapter.allow(db,c,current,'dispatch');
      await this.access(db,actor,meetingId,true);await this.lease(db,meetingId,r.lease_owner_id,r.epoch);
      if(requestSignal.aborted)return {state:view(await this.change(db,r,'CANCELLED_SAFE'))};
      if(billing){
        await this.budget!.reserveToolDispatch(db,{...billing,tenantId:c.tenantId,meetingId:c.meetingId,executionId:c.executionId,maxCostMicros:current.maxCostMicros});
        await this.access(db,actor,meetingId,true);await this.lease(db,meetingId,r.lease_owner_id,r.epoch);
        if(requestSignal.aborted)throw new DomainError('CAPABILITY_CANCELLED','工具尚未执行',409);
      }
      const claim=randomUUID();
      const [count]=await db.execute<import('mysql2/promise').ResultSetHeader>(`UPDATE capability_executions SET state='DISPATCHED',work_token=?,
        work_until=TIMESTAMPADD(MICROSECOND,?,UTC_TIMESTAMP(3)),input_json=NULL WHERE execution_id=? AND expires_at>UTC_TIMESTAMP(3)`,
        [claim,(timeoutMs+5000)*1000,r.execution_id]);
      if(count.affectedRows!==1){
        if(billing)throw new DomainError('CAPABILITY_APPROVAL_EXPIRED','工具审批已过期',409);
        return {state:view(await this.change(db,r,'EXPIRED'))};
      }
      await this.audit(db,c,'DISPATCHED');
      return {claim,r,c,adapter,registry,input:input.value,maxOutputBytes,timeoutMs};
    });
    if('state' in plan)return plan.state;
    const signal=AbortSignal.any([requestSignal,AbortSignal.timeout(plan.timeoutMs)]);
    const result:Result=requestSignal.aborted?{state:'CANCELLED_SAFE'}:await this.call(plan.registry,plan.r.tool_name,signal,
      ()=>plan.adapter.run(plan.c,plan.input,signal,plan.maxOutputBytes));
    await this.tx(async db=>{
      const fresh=await this.row(db,meetingId,id);
      if(inFlight.includes(fresh.state)&&fresh.work_token===plan.claim)await this.change(db,fresh,result.state,result.code,result.output);
    });
    return this.get(token,meetingId,id);
  }

  async reconcile(token:string,meetingId:string,id:string,requestSignal:AbortSignal){
    const actor=await this.auth.authenticateWithSession(token);
    const plan=await this.tx(async db=>{
      await this.access(db,actor,meetingId);
      const r=await this.expire(db,await this.row(db,meetingId,id,actor));
      // No lookup while the original attempt may still be sending.
      if(!uncertain.includes(r.state)||r.work_token&&!r.work_expired)return {state:view(r)};
      // Standard MCP has no lookup for the result of a prior tools/call. Leave the state for manual review.
      if(r.tool_name.startsWith('mcp/'))return {state:view(r)};
      const {adapter,registry,maxOutputBytes,timeoutMs}=this.runtime(r.tool_name,r.release_hash,r.schema_hash),c=context(r);
      if(!adapter.check)return {state:view(r)};
      await adapter.allow(db,c,r.impact_json,'reconcile');
      if(requestSignal.aborted)return {state:view(r)};
      const claim=randomUUID();
      await db.execute(`UPDATE capability_executions SET work_token=?,work_until=TIMESTAMPADD(MICROSECOND,?,UTC_TIMESTAMP(3))
        WHERE execution_id=?`,[claim,(timeoutMs+5000)*1000,id]);
      return {r,c,claim,registry,check:adapter.check.bind(adapter),maxOutputBytes,timeoutMs};
    });
    if('state' in plan)return plan.state;
    const signal=AbortSignal.any([requestSignal,AbortSignal.timeout(plan.timeoutMs)]);
    const result=await this.call(plan.registry,plan.r.tool_name,signal,async()=>{
      const evidence=await plan.check(plan.c,plan.r.impact_json,signal,plan.maxOutputBytes);
      return evidence.executionId===id?evidence:{state:'unknown'};
    });
    return this.tx(async db=>{
      await this.access(db,actor,meetingId);
      const r=await this.row(db,meetingId,id,actor);
      if(!uncertain.includes(r.state)||r.work_token!==plan.claim)return view(r);
      if(!['SUCCEEDED','FAILED'].includes(result.state)){
        await db.execute('UPDATE capability_executions SET work_token=NULL,work_until=NULL WHERE execution_id=?',[id]);
        return view(r);
      }
      return view(await this.change(db,r,result.state,'EXTERNAL_STATUS_VERIFIED',result.output));
    });
  }

  private async call(registry:CapabilityRegistry,name:string,signal:AbortSignal,invoke:()=>Promise<Outcome>):Promise<Result>{
    let stop:()=>void=()=>{};
    try{
      signal.throwIfAborted();
      const aborted=new Promise<never>((_,reject)=>{stop=()=>reject(signal.reason);signal.addEventListener('abort',stop,{once:true});});
      const response=await Promise.race([aborted,invoke()]);
      if(response.state==='notApplied')return {state:'FAILED',code:'EXTERNAL_NOT_APPLIED'};
      if(response.state!=='applied')return {state:'UNKNOWN',code:'DISPATCH_UNCONFIRMED'};
      try{return {state:'SUCCEEDED',output:registry.validateOutput(name,response.bytes)};}
      catch{return {state:'INVALID_RESULT',code:'OUTPUT_SCHEMA_MISMATCH'};}
    }catch{return {state:'UNKNOWN',code:signal.aborted?'DISPATCH_INTERRUPTED':'DISPATCH_UNCONFIRMED'};}
    finally{signal.removeEventListener('abort',stop);}
  }

  async sweep(){
    return this.tx(async db=>{
      const [rows]=await db.execute<Execution[]>(`SELECT ${selection} FROM capability_executions
        WHERE (state IN ('WAITING_APPROVAL','PREPARED') AND expires_at<=UTC_TIMESTAMP(3))
           OR (state IN ('DISPATCHED','CANCEL_REQUESTED') AND work_until<=UTC_TIMESTAMP(3)) LIMIT 16 FOR UPDATE SKIP LOCKED`);
      for(const row of rows)await this.expire(db,row);
      return rows.length;
    });
  }
}
