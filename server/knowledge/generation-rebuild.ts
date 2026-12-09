import {randomUUID} from 'node:crypto';
import type {Pool,PoolConnection,ResultSetHeader,RowDataPacket} from 'mysql2/promise';
import {DomainError} from '../../contracts/errors.js';
import {isUuid} from '../../contracts/meeting-events.js';
import {indexBatchSize,vectorFieldNames} from '../../contracts/knowledge-index.js';
import type {Principal} from '../authz/permissions.js';
import {grantDeadline} from '../authz/active-grants.js';
import type {BudgetService} from '../data/budget-service.js';
import {vectorIdentity} from './index-jobs.js';
import {IndexProviderError,pinnedProfile,type IndexProfile,type SemanticProvider,type VectorIdentity} from './index-provider.js';
import {lifecycleEvent,lifecycleTx} from './lifecycle.js';
import {vectorMutation} from './vector-mutation-lock.js';

type Run=RowDataPacket&{generation:string;kb_id:string;tenant_id:string;profile_id:string;source_generation:string;
  source_profile_id:string;release_id:string;actor_id:string;approved_by:string;state:string;retire_generation:string|null;retire_profile_id:string|null;
  cursor_json:unknown;lease_token:string;attempts:number;failures:number;error_code:string|null;rollback_open:number;mirror_rollback:number};
type Catalog=RowDataPacket&{generation:string;profile_id:string};
type Candidate=RowDataPacket&{document_id:string;version_id:string;version_no:number;chunk_count:number;completed_chunks:number};
type Chunk=RowDataPacket&{ordinal:number;chunk_id:string;text_body:string};
type Cursor={version?:string;ordinal?:number;sweep?:number};
export type GenerationStart={commandId:string;expectedGeneration:string;releaseId:string;approved:true;mirrorRollback?:boolean};
export type GenerationAction='activate'|'rollback'|'cancel'|'retry';
const missing=()=>new DomainError('KNOWLEDGE_GENERATION_NOT_FOUND','未找到可管理的索引代次',404);
const conflict=(code='KNOWLEDGE_GENERATION_CONFLICT')=>new DomainError(code,'索引代次或已发布文档已变化，请刷新',409);
const lost=()=>new DomainError('KNOWLEDGE_GENERATION_LEASE','索引代次执行权已变化',409);
const drift=()=>new DomainError('KNOWLEDGE_GENERATION_DRIFT','索引代次数据不一致，请检查',422);
const bill=(tokens:bigint,p:IndexProfile)=>(tokens*p.rate+999999n)/1000000n;
const runSelect=`SELECT *, COALESCE(rollback_until>UTC_TIMESTAMP(3),FALSE) AS rollback_open FROM knowledge_generation_runs`;
const view=(r:Run)=>({kbId:r.kb_id,generation:r.generation,profileId:r.profile_id,sourceGeneration:r.source_generation,
  state:r.state,errorCode:r.error_code,rollbackAvailable:r.state==='ROLLBACK'&&!!r.rollback_open,mirrorRollback:!!r.mirror_rollback});
const published=` FROM knowledge_documents d JOIN knowledge_document_versions v
  ON v.document_id=d.document_id AND v.version_no=d.active_version AND v.state='READY'
  JOIN knowledge_index_jobs j ON j.version_id=v.version_id AND j.document_id=d.document_id AND j.status='SUCCEEDED'
  JOIN knowledge_files f ON f.file_id=v.file_id AND f.kb_id=d.kb_id AND f.tenant_id=d.tenant_id AND f.status='AVAILABLE'`;
const grant=`((k.tenant_id='SYSTEM' AND g.scope_type='SYSTEM') OR (k.tenant_id<>'SYSTEM' AND
  ((g.scope_type='TENANT' AND g.scope_id=k.tenant_id) OR (g.scope_type='SELF' AND g.scope_id=u.user_id AND k.owner_id=u.user_id)
  OR (g.scope_type='ASSIGNED_KBS' AND FIND_IN_SET(k.kb_id,g.scope_id)>0))))`;

export class KnowledgeGenerations{
  constructor(private readonly pool:Pool,private readonly locks:Pool,private readonly budget:BudgetService,
    private readonly provider:SemanticProvider,private readonly timedGrants=false){}
  private async allowed(db:Pool|PoolConnection,kb:string,tenant:string,actor:string){
    const [r]=await db.execute<RowDataPacket[]>(`SELECT k.status FROM knowledge_libraries k JOIN users u ON u.user_id=?
      AND u.tenant_id=k.tenant_id AND u.enabled=1 JOIN role_grants g ON g.user_id=u.user_id AND g.revoked_at IS NULL${grantDeadline('g',this.timedGrants)}
      AND g.permission_code='knowledge.manage' WHERE k.kb_id=? AND k.tenant_id=? AND ${grant} LIMIT 1`,[actor,kb,tenant]);
    return r[0]?.status as string|undefined;
  }
  private async manage(db:PoolConnection,p:Principal,kb:string){
    const [u]=await db.execute<RowDataPacket[]>('SELECT enabled FROM users WHERE user_id=? AND tenant_id=? FOR UPDATE',[p.userId,p.tenantId]);
    if(!p.enabled||!u[0]?.enabled)throw missing();
    await db.execute('SELECT kb_id FROM knowledge_libraries WHERE kb_id=? AND tenant_id=? FOR UPDATE',[kb,p.tenantId]);
    const status=await this.allowed(db,kb,p.tenantId,p.userId);
    if(!status)throw missing();
    return status;
  }
  private async catalog(db:Pool|PoolConnection,kb:string){
    const [r]=await db.execute<Catalog[]>('SELECT profile_id,generation FROM knowledge_index_catalog WHERE kb_id=?',[kb]);
    return r[0];
  }
  private async get(db:Pool|PoolConnection,kb:string,id:string,lock=false){
    const [rows]=await db.execute<Run[]>(runSelect+' WHERE kb_id=? AND generation=?'+(lock?' FOR UPDATE':''),[kb,id]);
    return rows[0];
  }
  async status(p:Principal,kb:string){
    if(!p.enabled||!await this.allowed(this.pool,kb,p.tenantId,p.userId))throw missing();
    const [runs]=await this.pool.execute<Run[]>(runSelect+' WHERE kb_id=? AND tenant_id=? ORDER BY created_at DESC LIMIT 15',[kb,p.tenantId]);
    const catalog=await this.catalog(this.pool,kb),generation=catalog?.generation??null;
    const [checks]=await this.pool.execute<RowDataPacket[]>(`SELECT status,error_code,affected_document,sampled,
      DATE_FORMAT(last_checked_at,'%Y-%m-%dT%H:%i:%s.%fZ') AS checked_at FROM knowledge_generation_checks
      WHERE kb_id=? AND generation=?`,[kb,generation]);
    const c=checks[0];
    return {activeGeneration:generation,runs:runs.map(view),reconciliation:c?{status:c.status,errorCode:c.error_code,
      documentId:c.affected_document,sampled:c.sampled,checkedAt:c.checked_at}:null};
  }
  async start(p:Principal,kb:string,input:GenerationStart){
    if(![kb,input.commandId,input.releaseId,input.expectedGeneration].every(isUuid)||input.approved!==true)
      throw new DomainError('KNOWLEDGE_GENERATION_INPUT','确认目标配置后才可重建索引',422);
    if(!p.enabled||!await this.allowed(this.pool,kb,p.tenantId,p.userId))throw missing();
    const offered=await this.target(input.releaseId).then(value=>({value} as const),error=>({error} as const));
    return lifecycleTx(this.pool,async db=>{
      const state=await this.manage(db,p,kb);
      const [replays]=await db.execute<Run[]>(runSelect+' WHERE actor_id=? AND command_id=?',[p.userId,input.commandId]);
      if(replays[0]){
        const r=replays[0];
        if(r.kb_id!==kb||r.release_id!==input.releaseId||r.source_generation!==input.expectedGeneration||
          !!r.mirror_rollback!==!!input.mirrorRollback)throw conflict();
        return view(r);
      }
      const catalog=await this.catalog(db,kb);
      if(state!=='ACTIVE'||!catalog||catalog.generation!==input.expectedGeneration)throw conflict();
      const [ongoing]=await db.execute<RowDataPacket[]>(`SELECT generation FROM knowledge_generation_runs
        WHERE kb_id=? AND state NOT IN ('DONE','CANCELLED') LIMIT 1`,[kb]);
      if(ongoing.length)throw conflict('KNOWLEDGE_GENERATION_BUSY');
      if('error' in offered)throw offered.error;
      const profile=offered.value,generation=randomUUID();
      const [size]=await db.execute<RowDataPacket[]>(`SELECT COALESCE(SUM(OCTET_LENGTH(ch.text_body)+512),0) AS bytes
        ${published} JOIN knowledge_chunks ch ON ch.version_id=v.version_id WHERE d.kb_id=? AND d.tenant_id=? AND d.status='ACTIVE'`,[kb,p.tenantId]);
      await this.budget.assertAvailable(db,p.tenantId,bill(BigInt(size[0]!.bytes),profile));
      await db.execute(`INSERT INTO knowledge_generation_runs(generation,kb_id,tenant_id,profile_id,source_generation,source_profile_id,
        release_id,actor_id,approved_by,command_id,mirror_rollback,state,cursor_json,next_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,'BUILDING','{}',UTC_TIMESTAMP(3))`,
        [generation,kb,p.tenantId,profile.id,catalog.generation,catalog.profile_id,input.releaseId,p.userId,p.userId,input.commandId,!!input.mirrorRollback]);
      await lifecycleEvent(db,'LIBRARY',kb,p.userId,'knowledge.generation.queued',
        {generation,sourceGeneration:catalog.generation,profileId:profile.id,releaseId:input.releaseId,mirrorRollback:!!input.mirrorRollback});
      return view((await this.get(db,kb,generation))!);
    });
  }
  private target(releaseId:string){
    if(!this.provider.releaseProfile)throw drift();
    return this.provider.releaseProfile(releaseId);
  }
  private async candidate(db:Pool|PoolConnection,r:Run,generation:string,profileId:string,mode:'missing'|'sample'='missing',buildingOnly=true){
    const covered=`(gd.state='COMPLETE' AND gd.completed_chunks=v.chunk_count AND gd.chunk_count=v.chunk_count
      ${buildingOnly?'':'OR j.generation=? AND j.profile_id=?'})`;
    const [rows]=await db.execute<Candidate[]>(`SELECT d.document_id,v.version_id,v.version_no,v.chunk_count,
      COALESCE(gd.completed_chunks,0) AS completed_chunks ${published}
      LEFT JOIN knowledge_generation_documents gd ON gd.generation=? AND gd.profile_id=? AND gd.version_id=v.version_id
        AND gd.document_id=d.document_id
      WHERE d.kb_id=? AND d.tenant_id=? AND d.status='ACTIVE' AND ${mode==='sample'?'':'NOT '}COALESCE(${covered},FALSE)
      ORDER BY d.document_id LIMIT 1`,[generation,profileId,r.kb_id,r.tenant_id,...(buildingOnly?[]:[generation,profileId])]);
    return rows[0];
  }
  private async cut(db:PoolConnection,r:Run,from:string,to:string,profile:string){
    const [working]=await db.execute<RowDataPacket[]>(`SELECT j.job_id FROM knowledge_index_jobs j
      JOIN knowledge_documents d ON d.document_id=j.document_id WHERE d.kb_id=? AND d.tenant_id=? AND d.status='ACTIVE'
      AND j.status IN ('RUNNING','PENDING') LIMIT 1`,[r.kb_id,r.tenant_id]);
    // Verify all active versions are present, including rows whose source or job is inconsistent.
    const [unindexed]=await db.execute<RowDataPacket[]>(`SELECT d.document_id FROM knowledge_documents d
      WHERE d.kb_id=? AND d.tenant_id=? AND d.status='ACTIVE' AND d.active_version IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM knowledge_document_versions v JOIN knowledge_index_jobs j ON j.version_id=v.version_id
        AND j.document_id=d.document_id AND j.status='SUCCEEDED'
      JOIN knowledge_files f ON f.file_id=v.file_id AND f.tenant_id=d.tenant_id AND f.kb_id=d.kb_id AND f.status='AVAILABLE'
      WHERE v.document_id=d.document_id AND v.version_no=d.active_version AND v.state='READY'
      AND (j.generation=? AND j.profile_id=? OR EXISTS (SELECT 1 FROM knowledge_generation_documents gd
        WHERE gd.generation=? AND gd.profile_id=? AND gd.document_id=d.document_id AND gd.version_id=v.version_id
        AND gd.state='COMPLETE' AND gd.completed_chunks=v.chunk_count AND gd.chunk_count=v.chunk_count))) LIMIT 1`,
      [r.kb_id,r.tenant_id,to,profile,to,profile]);
    if(working.length||unindexed.length)throw conflict('KNOWLEDGE_GENERATION_CATCHUP');
    const [res]=await db.execute<ResultSetHeader>('UPDATE knowledge_index_catalog SET generation=?,profile_id=? WHERE kb_id=? AND generation=?',
      [to,profile,r.kb_id,from]);
    if(res.affectedRows!==1)throw conflict();
    // A rollback restores an older generation ID; bump the evidence epoch to keep its former tokens revoked.
    await db.execute(`INSERT INTO knowledge_library_control(kb_id,row_version) VALUES(?,2)
      ON DUPLICATE KEY UPDATE row_version=row_version+1`,[r.kb_id]);
  }
  async action(p:Principal,kb:string,id:string,action:GenerationAction){
    return lifecycleTx(this.pool,async db=>{
      const library=await this.manage(db,p,kb);
      const r=await this.get(db,kb,id,true);if(!r||r.tenant_id!==p.tenantId)throw missing();
      const catalog=await this.catalog(db,kb);
      if(action==='activate'){
        if(library!=='ACTIVE'||r.state!=='READY'||catalog?.generation!==r.source_generation)throw conflict();
        await this.cut(db,r,r.source_generation,r.generation,r.profile_id);
        await this.retireState(db,r,'ROLLBACK',r.source_generation,r.source_profile_id,r.mirror_rollback?0:86400);
      }else if(action==='rollback'){
        if(library!=='ACTIVE'||r.state!=='ROLLBACK'||!r.rollback_open||catalog?.generation!==r.generation)throw conflict();
        await this.cut(db,r,r.generation,r.source_generation,r.source_profile_id);
        await this.retireState(db,r,'RETIRING',r.generation,r.profile_id,120);
      }else if(action==='cancel'){
        if(!['BUILDING','READY','FAILED'].includes(r.state)||r.retire_generation||catalog?.generation===r.generation)throw conflict();
        await this.retireState(db,r,'RETIRING',r.generation,r.profile_id,120);
      }else if(action==='retry'){
        if(r.state!=='FAILED')throw conflict();
        await db.execute(`UPDATE knowledge_generation_runs SET state=?,approved_by=?,failures=0,error_code=NULL,next_at=UTC_TIMESTAMP(3)
          WHERE generation=?`,[r.retire_generation?'RETIRING':'BUILDING',p.userId,id]);
      }else throw conflict();
      await lifecycleEvent(db,'LIBRARY',kb,p.userId,'knowledge.generation.'+action,{generation:id});
      return view((await this.get(db,kb,id))!);
    });
  }
  private async retireState(db:PoolConnection,r:Run,state:string,generation:string,profile:string,wait:number){
    await db.execute(`UPDATE knowledge_generation_runs SET state=?,retire_generation=?,retire_profile_id=?,cursor_json='{}',
      next_at=DATE_ADD(UTC_TIMESTAMP(3),INTERVAL ? SECOND),
      rollback_until=IF(?='ROLLBACK',DATE_ADD(UTC_TIMESTAMP(3),INTERVAL 24 HOUR),NULL),
      lease_token=NULL,lease_until=NULL,failures=0,error_code=NULL WHERE generation=?`,[state,generation,profile,wait,state,r.generation]);
  }
  private async claim(){
    return lifecycleTx(this.pool,async db=>{
      const [rows]=await db.query<Run[]>(runSelect+` WHERE state IN ('BUILDING','READY','ROLLBACK','RETIRING') AND next_at<=UTC_TIMESTAMP(3)
        AND (lease_until IS NULL OR lease_until<=UTC_TIMESTAMP(3)) ORDER BY next_at,generation LIMIT 1 FOR UPDATE SKIP LOCKED`);
      const r=rows[0];if(!r)return;
      const token=randomUUID(),state=r.state==='ROLLBACK'&&!r.rollback_open?'RETIRING':r.state;
      await db.execute(`UPDATE knowledge_generation_runs SET state=?,attempts=attempts+1,lease_token=?,
        lease_until=DATE_ADD(UTC_TIMESTAMP(3),INTERVAL 105 SECOND) WHERE generation=?`,[state,token,r.generation]);
      return {...r,state,attempts:r.attempts+1,lease_token:token};
    });
  }
  private async live(db:Pool|PoolConnection,r:Run,lock=false){
    const [rows]=await db.execute<RowDataPacket[]>(`SELECT generation FROM knowledge_generation_runs WHERE generation=? AND state=?
      AND lease_token=? AND lease_until>UTC_TIMESTAMP(3)`+(lock?' FOR UPDATE':''),[r.generation,r.state,r.lease_token]);
    if(!rows.length)throw lost();
  }
  private async progress(db:Pool|PoolConnection,r:Run,state:string,wait=0,cursor:Cursor={}){
    const [updated]=await db.execute<ResultSetHeader>(`UPDATE knowledge_generation_runs SET state=?,cursor_json=?,
      lease_token=NULL,lease_until=NULL,failures=0,error_code=NULL,next_at=DATE_ADD(UTC_TIMESTAMP(3),INTERVAL ? SECOND)
      WHERE generation=? AND state=? AND lease_token=? AND lease_until>UTC_TIMESTAMP(3)`,
      [state,JSON.stringify(cursor),wait,r.generation,r.state,r.lease_token]);
    if(updated.affectedRows!==1)throw lost();
  }
  async runOne(stop:AbortSignal){
    stop.throwIfAborted();
    const r=await this.claim();if(!r)return false;
    const signal=AbortSignal.any([stop,AbortSignal.timeout(90_000)]);
    try{
      if(r.state==='RETIRING')await this.retire(r,signal);
      else await this.build(r,signal);
    }catch(error){
      if(stop.aborted||error instanceof DomainError&&error.code==='KNOWLEDGE_GENERATION_LEASE')return true;
      const code=error instanceof DomainError&&/^[A-Z0-9_]{1,64}$/.test(error.code)?error.code:'KNOWLEDGE_GENERATION_RETRY';
      const retry=r.failures<5&&(!(error instanceof DomainError)||error.statusCode>=500)&&
        (!(error instanceof IndexProviderError)||error.retry);
      await this.pool.execute(`UPDATE knowledge_generation_runs SET state=?,failures=failures+1,error_code=?,lease_token=NULL,lease_until=NULL,
        next_at=DATE_ADD(UTC_TIMESTAMP(3),INTERVAL ? SECOND) WHERE generation=? AND state=? AND lease_token=? AND lease_until>UTC_TIMESTAMP(3)`,
        [r.state==='ROLLBACK'?'ROLLBACK':retry?(r.state==='READY'?'BUILDING':r.state):'FAILED',code,
          Math.max(2**Math.min(8,r.failures+1),error instanceof IndexProviderError?error.retryAfter:0),r.generation,r.state,r.lease_token]);
    }
    return true;
  }
  private async scope(r:Run){
    const [rows]=await this.pool.execute<RowDataPacket[]>('SELECT status FROM knowledge_libraries WHERE kb_id=? AND tenant_id=?',[r.kb_id,r.tenant_id]);
    return rows[0]?.status as string|undefined;
  }
  private async admit(r:Run,d?:Candidate){
    await this.live(this.pool,r);
    const state=await this.allowed(this.pool,r.kb_id,r.tenant_id,r.approved_by);
    if(state==='DISABLED'||state==='DELETING'||state==='DELETED')throw new IndexProviderError('KNOWLEDGE_GENERATION_PAUSED',true,30);
    if(state!=='ACTIVE')throw missing();
    if((await this.catalog(this.pool,r.kb_id))?.generation!==(r.state==='ROLLBACK'?r.generation:r.source_generation))throw lost();
    if(d){
      const [rows]=await this.pool.execute<RowDataPacket[]>(`SELECT 1 AS valid ${published}
        WHERE d.document_id=? AND v.version_id=? AND d.kb_id=? AND d.tenant_id=? AND d.status='ACTIVE'`,
        [d.document_id,d.version_id,r.kb_id,r.tenant_id]);
      if(!rows.length)throw new IndexProviderError('KNOWLEDGE_GENERATION_SOURCE_CHANGED',true,1);
    }
  }
  private ids(r:Run,d:Candidate,rows:Chunk[],profile=r.profile_id,generation=r.generation){
    return rows.map(ch=>{
      if(!isUuid(ch.chunk_id))throw drift();
      return vectorIdentity({document_id:d.document_id,kb_id:r.kb_id,tenant_id:r.tenant_id},d.version_no,ch.chunk_id,profile,generation);
    });
  }
  private async fetch(p:IndexProfile,ids:VectorIdentity[],signal:AbortSignal){
    const result=await this.provider.fetch(p,ids.map(i=>i.id),signal);
    if(new Set(result.map(x=>x.id)).size!==result.length||result.some(x=>
      !ids.some(i=>i.id===x.id&&vectorFieldNames.every(k=>i.fields[k]===x.fields[k]))||
      x.vector.length!==p.dimensions||x.vector.some(v=>!Number.isFinite(v))||x.vector.every(v=>v===0)))throw drift();
    return result;
  }
  private async build(r:Run,signal:AbortSignal){
    const state=await this.scope(r);
    if(state==='DISABLED'){await this.progress(this.pool,r,r.state,30);return;}
    if(state==='DELETING'||state==='DELETED'){
      await lifecycleTx(this.pool,async db=>{
        await this.live(db,r,true);
        await this.retireState(db,r,'RETIRING',r.retire_generation??r.generation,r.retire_profile_id??r.profile_id,120);
      });
      return;
    }
    await this.admit(r);
    const shadow=r.state==='ROLLBACK',generation=shadow?r.source_generation:r.generation,
      profileId=shadow?r.source_profile_id:r.profile_id,next=shadow?'ROLLBACK':'BUILDING';
    if(shadow&&!r.mirror_rollback){await this.progress(this.pool,r,'ROLLBACK',15);return;}
    const d=await this.candidate(this.pool,r,generation,profileId,'missing',!shadow);
    if(!d){
      if(r.state==='BUILDING')await this.sample(r,await this.target(r.release_id),signal);
      await this.progress(this.pool,r,shadow?'ROLLBACK':'READY',15);
      return;
    }
    const profile=await (shadow?pinnedProfile(this.provider,profileId):this.target(r.release_id));
    if(profile.id!==profileId)throw drift();
    await vectorMutation(this.locks,d.document_id,async()=>{
      await this.admit(r,d);
      // Commit identity metadata before dispatch. Tombstone cleanup uses the same document lock.
      await lifecycleTx(this.pool,async db=>{
        const [current]=await db.execute<RowDataPacket[]>(`SELECT 1 FROM knowledge_documents WHERE document_id=? AND kb_id=?
          AND tenant_id=? AND status='ACTIVE' AND active_version=? FOR SHARE`,[d.document_id,r.kb_id,r.tenant_id,d.version_no]);
        if(!current.length)throw new IndexProviderError('KNOWLEDGE_GENERATION_SOURCE_CHANGED',true,1);
        await this.live(db,r,true);
        await db.execute(`INSERT IGNORE INTO knowledge_generation_documents(generation,version_id,document_id,profile_id,
          chunk_count,completed_chunks,state) VALUES(?,?,?,?,?,0,'PARTIAL')`,
          [generation,d.version_id,d.document_id,profileId,d.chunk_count]);
      });
      const [rows]=await this.pool.execute<Chunk[]>(`SELECT ordinal,chunk_id,text_body FROM knowledge_chunks WHERE version_id=? AND ordinal>?
        ORDER BY ordinal LIMIT ?`,[d.version_id,d.completed_chunks,indexBatchSize]);
      if(!rows.length||rows.length!==Math.min(indexBatchSize,d.chunk_count-d.completed_chunks)||
        rows.some((a,i)=>a.ordinal!==d.completed_chunks+i+1))throw drift();
      const ids=this.ids(r,d,rows,profileId,generation),got=new Set((await this.fetch(profile,ids,signal)).map(v=>v.id));
      const pending=ids.flatMap((id,i)=>got.has(id.id)?[]:[{...id,text:rows[i]!.text_body}]);
      if(pending.length){
        const text=pending.map(x=>x.text),task='kbgen:'+r.generation+':'+r.attempts;
        const held=await this.budget.reserve(r.tenant_id,undefined,bill(text.reduce((n,t)=>n+BigInt(Buffer.byteLength(t)+512),0n),profile),task,100);
        let sent=false;
        try{
          signal.throwIfAborted();await this.admit(r,d);
          await this.budget.markForReview(held.reservationId,r.tenant_id,{provider:'bailian',model:profile.model,auditWorkspace:profile.workspace});
          sent=true;
          const result=await this.provider.embed(profile,text,signal,held.reservationId);
          if(!Number.isSafeInteger(result.tokens)||result.tokens<1||result.tokens>8192*text.length)
            throw new IndexProviderError('INDEX_USAGE_UNCONFIRMED',false);
          await this.budget.settle(r.tenant_id,{reservationId:held.reservationId,provider:'bailian',model:profile.model,
            inputUnits:BigInt(result.tokens),outputUnits:0n,amountMicros:bill(BigInt(result.tokens),profile),idempotencyKey:task});
          if(result.vectors.length!==text.length||result.vectors.some(v=>v.length!==profile.dimensions||v.every(x=>x===0)||v.some(x=>!Number.isFinite(x))))
            throw drift();
          signal.throwIfAborted();await this.admit(r,d);
          await this.provider.upsert(profile,pending.map(({id,fields},i)=>({id,fields,vector:result.vectors[i]!})),signal);
          if((await this.fetch(profile,ids,signal)).length!==ids.length)throw new IndexProviderError('INDEX_VECTOR_NOT_VISIBLE',true);
        }finally{if(!sent)await this.budget.releaseBeforeDispatch(held.reservationId,r.tenant_id);}
      }
      signal.throwIfAborted();await this.admit(r,d);
      await lifecycleTx(this.pool,async db=>{
        await this.live(db,r,true);
        const through=d.completed_chunks+rows.length;
        const [changed]=await db.execute<ResultSetHeader>(`UPDATE knowledge_generation_documents SET completed_chunks=?,state=?
          WHERE generation=? AND version_id=? AND completed_chunks=?`,
          [through,through===d.chunk_count?'COMPLETE':'PARTIAL',generation,d.version_id,d.completed_chunks]);
        if(changed.affectedRows!==1)throw lost();
        await this.progress(db,r,next);
      });
    });
  }
  private async sample(r:Run,p:IndexProfile,signal:AbortSignal){
    if(p.id!==r.profile_id)throw drift();
    const d=await this.candidate(this.pool,r,r.generation,r.profile_id,'sample');
    if(!d)return;
    const [rows]=await this.pool.execute<Chunk[]>('SELECT ordinal,chunk_id FROM knowledge_chunks WHERE version_id=? ORDER BY ordinal LIMIT 1',[d.version_id]);
    if(rows.length!==1)throw drift();
    const ids=this.ids(r,d,rows);
    const [sample]=await this.fetch(p,ids,signal);
    if(!sample)throw new IndexProviderError('KNOWLEDGE_GENERATION_SAMPLE_MISSING',true);
    await this.admit(r,d);
    const hits=await this.provider.search(p,sample.vector,[{tenantId:r.tenant_id,kbId:r.kb_id,generation:r.generation,profileId:r.profile_id}],signal);
    if(!hits.length||hits.some(x=>x.fields.tenant_id!==r.tenant_id||x.fields.kb_id!==r.kb_id||
      x.fields.index_generation!==r.generation||x.fields.embedding_profile_id!==r.profile_id))
      throw new IndexProviderError('KNOWLEDGE_GENERATION_SAMPLE_WRONG_SCOPE',true,15);
    const chunks=hits.map(h=>h.fields.chunk_id).filter(isUuid);
    if(chunks.length!==hits.length)throw drift();
    const [current]=await this.pool.query<(Candidate&Chunk)[]>(`SELECT d.document_id,v.version_id,v.version_no,ch.ordinal,ch.chunk_id ${published}
      JOIN knowledge_chunks ch ON ch.version_id=v.version_id JOIN knowledge_generation_documents gd
      ON gd.document_id=d.document_id AND gd.version_id=v.version_id AND gd.generation=? AND gd.profile_id=? AND gd.state='COMPLETE'
      WHERE d.kb_id=? AND d.tenant_id=? AND d.status='ACTIVE' AND ch.chunk_id IN (?)`,
      [r.generation,r.profile_id,r.kb_id,r.tenant_id,chunks]);
    if(!current.some(row=>hits.some(h=>this.ids(r,row,[row])[0]!.id===h.id&&
      h.fields.document_id===row.document_id&&h.fields.document_version===String(row.version_no))))
      throw new IndexProviderError('KNOWLEDGE_GENERATION_SAMPLE_MISSING',true,15);
  }
  private async retire(r:Run,signal:AbortSignal){
    const generation=r.retire_generation,profile=r.retire_profile_id;
    if(!generation||!profile||(await this.catalog(this.pool,r.kb_id))?.generation===generation)throw drift();
    const c=(typeof r.cursor_json==='string'?JSON.parse(r.cursor_json):r.cursor_json) as Cursor;
    if(!c||c.version!==undefined&&!isUuid(c.version)||!Number.isSafeInteger(c.ordinal??0)||(c.ordinal??0)<0||
      ![0,1].includes(c.sweep??0))throw drift();
    const [data]=await this.pool.execute<(Candidate&Chunk)[]>(`SELECT d.document_id,v.version_id,v.version_no,ch.ordinal,ch.chunk_id
      FROM knowledge_documents d JOIN knowledge_document_versions v ON v.document_id=d.document_id
      JOIN knowledge_chunks ch ON ch.version_id=v.version_id WHERE d.kb_id=? AND d.tenant_id=? AND
      (v.version_id>? OR v.version_id=? AND ch.ordinal>?) AND
      (EXISTS(SELECT 1 FROM knowledge_index_jobs j WHERE j.version_id=v.version_id AND j.document_id=d.document_id AND j.generation=? AND j.profile_id=?)
      OR EXISTS(SELECT 1 FROM knowledge_generation_documents g WHERE g.version_id=v.version_id AND g.document_id=d.document_id
        AND g.generation=? AND g.profile_id=?)) ORDER BY v.version_id,ch.ordinal LIMIT ?`,
      [r.kb_id,r.tenant_id,c.version??'',c.version??'',c.ordinal??0,generation,profile,generation,profile,indexBatchSize]);
    const first=data[0];
    if(!first){
      if(!c.sweep&&c.version)await this.progress(this.pool,r,'RETIRING',120,{sweep:1});
      else await lifecycleTx(this.pool,async db=>{
        await this.progress(db,r,'DONE');
        await lifecycleEvent(db,'LIBRARY',r.kb_id,r.actor_id,'knowledge.generation.retired',{generation});
      });
      return;
    }
    const rows=data.filter(x=>x.version_id===first.version_id),ids=this.ids(r,first,rows,profile,generation);
    await vectorMutation(this.locks,first.document_id,async()=>{
      await this.live(this.pool,r);
      if((await this.catalog(this.pool,r.kb_id))?.generation===generation)throw drift();
      const p=await pinnedProfile(this.provider,profile,true);
      const found=await this.fetch(p,ids,signal);
      signal.throwIfAborted();await this.live(this.pool,r);
      if(found.length){
        await this.provider.remove(p,found.map(x=>x.id),signal);
        if((await this.fetch(p,ids,signal)).length)throw new IndexProviderError('KNOWLEDGE_VECTOR_REMAINS',true);
      }
      await this.progress(this.pool,r,'RETIRING',0,{version:first.version_id,ordinal:rows.at(-1)!.ordinal,sweep:c.sweep??0});
    });
  }
}
