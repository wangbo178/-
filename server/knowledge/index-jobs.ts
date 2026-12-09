import {createHash,randomInt,randomUUID} from 'node:crypto';
import type {Pool,PoolConnection,RowDataPacket,ResultSetHeader} from 'mysql2/promise';
import {DomainError} from '../../contracts/errors.js';
import {indexBatchSize,vectorFieldNames,type IndexAck,type IndexRequest,type VectorFields} from '../../contracts/knowledge-index.js';
import {isUuid} from '../../contracts/meeting-events.js';
import {authorize,type Principal} from '../authz/permissions.js';
import type {BudgetService} from '../data/budget-service.js';
import {IndexProviderError,pinnedProfile,type IndexProfile,type IndexProvider,type VectorIdentity} from './index-provider.js';
import {vectorMutation} from './vector-mutation-lock.js';
import {grantDeadline} from '../authz/active-grants.js';

type Doc=RowDataPacket&{document_id:string;kb_id:string;tenant_id:string;status:string;latest_version:number;active_version:number|null};
type Version=RowDataPacket&{version_id:string;version_no:number;state:string;parse_status:string;chunk_count:number;normalized_hash:string;file_id:string};
type Job=RowDataPacket&{job_id:string;document_id:string;version_id:string;profile_id:string;generation:string;
  approved_by:string;completed_chunks:number;chunk_count:number;status:string;failures:number;attempts:number;lease_token:string;
  expired:number;error_code:string|null};
type Chunk=RowDataPacket&{ordinal:number;chunk_id:string;text_body:string};
const hash=(data:unknown)=>createHash('sha256').update(JSON.stringify(data)).digest('hex');
const missing=()=>new DomainError('DOCUMENT_NOT_FOUND','文档不存在',404);
const lost=()=>new DomainError('INDEX_LEASE_LOST','索引任务执行权已变化',409);
const unavailable=()=>new DomainError('INDEX_ACCESS_REVOKED','文档、文件或授权已失效',422);
const mismatch=()=>new DomainError('INDEX_PROFILE_CHANGED','索引配置已改变，需恢复该配置或执行索引迁移',422);
const cost=(units:bigint,rate:bigint)=>(units*rate+999_999n)/1_000_000n;
const ordinal=(c:Chunk)=>c.ordinal;
const jobView=(j:Job):IndexAck=>({documentId:j.document_id,versionId:j.version_id,jobId:j.job_id,state:j.status,
  completedChunks:j.completed_chunks,chunkCount:j.chunk_count,errorCode:j.error_code});
export function vectorIdentity(d:Pick<Doc,'document_id'|'kb_id'|'tenant_id'>,version:number,chunkId:string,profile:string,generation:string):VectorIdentity{
  const fields:VectorFields={tenant_id:d.tenant_id,kb_id:d.kb_id,document_id:d.document_id,document_version:String(version),
    chunk_id:chunkId,embedding_profile_id:profile,index_generation:generation};
  return {id:hash(vectorFieldNames.map(k=>fields[k])),fields};
}

export class KnowledgeIndex{
  constructor(private readonly pool:Pool,private readonly budget:BudgetService,private readonly provider:IndexProvider,
    private readonly mutationLocks:Pool=pool,private readonly generations=false,private readonly timedGrants=false){}
  private async tx<T>(run:(db:PoolConnection)=>Promise<T>){
    const c=await this.pool.getConnection();
    try{await c.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');await c.beginTransaction();const result=await run(c);await c.commit();return result;}
    catch(error){await c.rollback();throw error;}finally{c.release();}
  }
  private async doc(db:Pool|PoolConnection,id:string,lock=false){
    const [r]=await db.execute<Doc[]>('SELECT * FROM knowledge_documents WHERE document_id=?'+(lock?' FOR UPDATE':''),[id]);
    return r[0];
  }
  private async version(db:Pool|PoolConnection,d:Doc,id:string,lock=false){
    const [r]=await db.execute<Version[]>(`SELECT * FROM knowledge_document_versions WHERE version_id=? AND document_id=?`+
      (lock?' FOR UPDATE':''),[id,d.document_id]);
    return r[0];
  }
  private async job(db:Pool|PoolConnection,id:string){
    const [r]=await db.execute<Job[]>(`SELECT *,job_deadline<=UTC_TIMESTAMP(3) AS expired FROM knowledge_index_jobs WHERE job_id=?`,[id]);
    return r[0];
  }
  private async principal(db:Pool|PoolConnection,p:Principal,d:Doc){
    if(!p.enabled||d.status!=='ACTIVE'||d.tenant_id!==p.tenantId)throw missing();
    const [r]=await db.execute<RowDataPacket[]>('SELECT tenant_id,owner_id,status FROM knowledge_libraries WHERE kb_id=?',[d.kb_id]);
    if(r[0]?.tenant_id!==p.tenantId||r[0]?.status!=='ACTIVE')throw missing();
    authorize(p,['knowledge.manage'],{tenantId:d.tenant_id,ownerId:r[0].owner_id,kbId:d.kb_id});
  }
  private async currentGrant(db:Pool|PoolConnection,actor:string,d:Doc,lock=false){
    const [r]=await db.execute<RowDataPacket[]>(`SELECT k.owner_id,g.scope_type,g.scope_id FROM users u JOIN knowledge_libraries k
      ON k.kb_id=? AND k.tenant_id=u.tenant_id AND k.status='ACTIVE'
      JOIN role_grants g ON g.user_id=u.user_id AND g.revoked_at IS NULL${grantDeadline('g',this.timedGrants)} AND g.permission_code='knowledge.manage'
      WHERE u.user_id=? AND u.tenant_id=? AND u.enabled=1${lock?' FOR SHARE':''}`,[d.kb_id,actor,d.tenant_id]);
    if(!r.some(g=>d.tenant_id==='SYSTEM'?g.scope_type==='SYSTEM':
      g.scope_type==='TENANT'&&g.scope_id===d.tenant_id||g.scope_type==='SELF'&&g.owner_id===actor&&g.scope_id===actor||
      g.scope_type==='ASSIGNED_KBS'&&String(g.scope_id).split(',').includes(d.kb_id)))throw unavailable();
  }
  private async availableSource(db:Pool|PoolConnection,d:Doc,v:Version,lock=false){
    const [r]=await db.execute<RowDataPacket[]>(`SELECT status FROM knowledge_files WHERE file_id=? AND kb_id=? AND tenant_id=?`+
      (lock?' FOR SHARE':''),[v.file_id,d.kb_id,d.tenant_id]);
    if(r[0]?.status!=='AVAILABLE')throw unavailable();
  }
  private async catalog(db:Pool|PoolConnection,kb:string){
    const [r]=await db.execute<RowDataPacket[]>('SELECT profile_id,generation FROM knowledge_index_catalog WHERE kb_id=?',[kb]);
    return r[0] as {profile_id:string;generation:string}|undefined;
  }
  async publish(p:Principal,documentId:string,input:IndexRequest,retry=false):Promise<IndexAck>{
    if(!isUuid(documentId)||!isUuid(input.versionId)||!isUuid(input.commandId)||input.approved!==true||
      !Number.isSafeInteger(input.expectedVersion)||input.expectedVersion<1||!/^[a-f0-9]{64}$/.test(input.normalizedHash))
      throw new DomainError('INDEX_APPROVAL_INVALID','须确认预览后的文档版本',422);
    const before=await this.doc(this.pool,documentId);
    if(!before)throw missing();
    await this.principal(this.pool,p,before);
    const priorCatalog=this.generations?await this.catalog(this.pool,before.kb_id):undefined;
    const offeredProfile=await (priorCatalog?pinnedProfile(this.provider,priorCatalog.profile_id):this.provider.profile())
      .then(value=>({value} as const),error=>({error} as const));
    return this.tx(async db=>{
      const [u]=await db.execute<RowDataPacket[]>('SELECT enabled FROM users WHERE user_id=? AND tenant_id=? FOR UPDATE',[p.userId,p.tenantId]);
      if(!u[0]?.enabled)throw missing();
      const d=await this.doc(db,documentId,true);
      if(!d||d.status!=='ACTIVE'||d.tenant_id!==p.tenantId)throw missing();
      await this.currentGrant(db,p.userId,d,true);
      const digest=hash([documentId,input.versionId,input.expectedVersion,input.normalizedHash,retry]);
      const [commands]=await db.execute<RowDataPacket[]>(`SELECT job_id,request_hash FROM knowledge_index_commands
        WHERE actor_id=? AND command_id=?`,[p.userId,input.commandId]);
      if(commands[0]){
        if(commands[0].request_hash!==digest)throw new DomainError('IDEMPOTENCY_CONFLICT','发布命令已用于其他版本',409);
        const previous=await this.job(db,String(commands[0].job_id));if(!previous)throw lost();
        return jobView(previous);
      }
      const v=await this.version(db,d,input.versionId,true);
      if(!v||v.version_no!==input.expectedVersion||d.latest_version!==v.version_no||v.normalized_hash!==input.normalizedHash||
        v.parse_status!=='PARSED'||v.chunk_count<1)
        throw new DomainError('INDEX_VERSION_CONFLICT','草稿已变更或尚未解析，请重新预览',409);
      await this.availableSource(db,d,v,true);
      const [existing]=await db.execute<Job[]>('SELECT * FROM knowledge_index_jobs WHERE version_id=? FOR UPDATE',[v.version_id]);
      const previous=existing[0];
      if(retry?(previous?.status!=='FAILED'||v.state!=='INDEX_FAILED'):previous||v.state!=='DRAFT')
        throw new DomainError('INDEX_STATE_CONFLICT','当前版本不支持此发布操作',409);
      const [building]=await db.execute<RowDataPacket[]>(`SELECT job_id FROM knowledge_index_jobs
        WHERE document_id=? AND status IN ('PENDING','RUNNING') LIMIT 1`,[d.document_id]);
      if(building.length)throw new DomainError('INDEX_DOCUMENT_BUSY','此文档已有索引任务',409);
      if('error' in offeredProfile)throw offeredProfile.error;
      const profile=offeredProfile.value;
      if(!this.generations&&previous&&previous.profile_id!==profile.id)throw mismatch();
      // Bind the first publication to this KB generation. Profile changes require an explicit migration.
      const [pin]=await db.execute<ResultSetHeader>(`INSERT IGNORE INTO knowledge_index_catalog(kb_id,profile_id,generation) VALUES(?,?,?)`,
        [d.kb_id,profile.id,randomUUID()]);
      if(pin.affectedRows>1)throw lost();
      const [catalog]=await db.execute<RowDataPacket[]>('SELECT profile_id,generation FROM knowledge_index_catalog WHERE kb_id=? FOR SHARE',[d.kb_id]);
      const current=catalog[0];
      if(!current||current.profile_id!==profile.id||!this.generations&&previous&&previous.generation!==current.generation)throw mismatch();
      const reset=!!previous&&(previous.profile_id!==current.profile_id||previous.generation!==current.generation);
      if(reset)await db.execute(`INSERT IGNORE INTO knowledge_generation_documents
        (generation,version_id,document_id,profile_id,chunk_count,completed_chunks,state) VALUES(?,?,?,?,?,?,'PARTIAL')`,
        [previous.generation,v.version_id,d.document_id,previous.profile_id,previous.chunk_count,previous.completed_chunks]);
      const through=reset?0:previous?.completed_chunks??0;
      const [size]=await db.execute<RowDataPacket[]>(`SELECT COUNT(*) AS count,COALESCE(SUM(OCTET_LENGTH(text_body)),0) AS bytes
        FROM knowledge_chunks WHERE version_id=? AND ordinal>?`,[v.version_id,through]);
      if(Number(size[0]!.count)!==v.chunk_count-through)throw unavailable();
      await this.budget.assertAvailable(db,d.tenant_id,cost(BigInt(size[0]!.bytes)+512n*BigInt(size[0]!.count),profile.rate));
      const jobId=previous?.job_id??randomUUID();
      if(previous)await db.execute(`UPDATE knowledge_index_jobs SET status='PENDING',approved_by=?,failures=0,error_code=NULL,
        profile_id=?,generation=?,completed_chunks=?,
        lease_token=NULL,lease_until=NULL,next_check_at=UTC_TIMESTAMP(3),job_deadline=DATE_ADD(UTC_TIMESTAMP(3),INTERVAL 2 HOUR)
        WHERE job_id=?`,[p.userId,current.profile_id,current.generation,through,jobId]);
      else await db.execute(`INSERT INTO knowledge_index_jobs(job_id,document_id,version_id,profile_id,generation,approved_by,
        status,chunk_count,next_check_at,job_deadline) VALUES(?,?,?,?,?,?,'PENDING',?,UTC_TIMESTAMP(3),DATE_ADD(UTC_TIMESTAMP(3),INTERVAL 2 HOUR))`,
      [jobId,d.document_id,v.version_id,profile.id,current.generation,p.userId,v.chunk_count]);
      await db.execute(`UPDATE knowledge_document_versions SET state='PUBLISHED_PENDING_INDEX' WHERE version_id=?`,[v.version_id]);
      await db.execute('INSERT INTO knowledge_index_commands(actor_id,command_id,job_id,request_hash) VALUES(?,?,?,?)',
        [p.userId,input.commandId,jobId,digest]);
      await db.execute(`INSERT INTO audit_log(audit_id,actor_id,action_code,resource_type,resource_id,details_json)
        VALUES(?,?,?,'KNOWLEDGE_DOCUMENT',?,?)`,[randomUUID(),p.userId,retry?'document.index.retry':'document.publish.approved',
        d.document_id,JSON.stringify({jobId,versionId:v.version_id,hash:v.normalized_hash,profileId:profile.id,generation:current.generation})]);
      await this.outbox(db,d.document_id,'document.index.queued',{jobId,versionId:v.version_id});
      return jobView((await this.job(db,jobId))!);
    });
  }
  async status(p:Principal,versionId:string){
    const [r]=await this.pool.execute<Job[]>('SELECT * FROM knowledge_index_jobs WHERE version_id=?',[versionId]);
    if(!r[0])throw missing();
    const d=await this.doc(this.pool,r[0].document_id);
    if(!d)throw missing();
    await this.principal(this.pool,p,d);
    return jobView(r[0]);
  }
  private async outbox(db:PoolConnection,documentId:string,event:string,payload:unknown){
    await db.execute(`INSERT INTO event_outbox(outbox_id,aggregate_type,aggregate_id,event_type,payload_json,status,available_at)
      VALUES(?,'KNOWLEDGE',?,?,?,'PENDING',UTC_TIMESTAMP(3))`,[randomUUID(),documentId,event,JSON.stringify(payload)]);
  }
  private async claim(){
    return this.tx(async db=>{
      const [r]=await db.query<Job[]>(`SELECT *,job_deadline<=UTC_TIMESTAMP(3) AS expired FROM knowledge_index_jobs j WHERE
        ((status='PENDING' AND next_check_at<=UTC_TIMESTAMP(3)) OR (status='RUNNING' AND lease_until<=UTC_TIMESTAMP(3))) AND
        EXISTS(SELECT 1 FROM knowledge_documents d JOIN knowledge_libraries k ON k.kb_id=d.kb_id AND k.tenant_id=d.tenant_id
          WHERE d.document_id=j.document_id AND d.status='ACTIVE' AND k.status='ACTIVE')
        ORDER BY next_check_at,job_id LIMIT 1 FOR UPDATE SKIP LOCKED`);
      const j=r[0];if(!j)return undefined;
      const token=randomUUID();
      await db.execute(`UPDATE knowledge_index_jobs SET status='RUNNING',attempts=attempts+1,lease_token=?,
        lease_until=DATE_ADD(UTC_TIMESTAMP(3),INTERVAL 130 SECOND) WHERE job_id=?`,[token,j.job_id]);
      return {...j,lease_token:token,attempts:j.attempts+1,status:'RUNNING'};
    });
  }
  private async assertLive(db:Pool|PoolConnection,j:Job,lock=false){
    const [r]=await db.execute<Job[]>(`SELECT job_id FROM knowledge_index_jobs WHERE job_id=? AND status='RUNNING'
      AND lease_token=? AND lease_until>UTC_TIMESTAMP(3)`+(lock?' FOR UPDATE':''),[j.job_id,j.lease_token]);
    if(!r.length)throw lost();
  }
  async runOne(stop:AbortSignal):Promise<boolean>{
    stop.throwIfAborted();
    const j=await this.claim();
    if(!j)return false;
    const signal=AbortSignal.any([stop,AbortSignal.timeout(115_000)]);
    try{
      if(j.expired)throw new DomainError('INDEX_JOB_TIMEOUT','索引任务超时',422);
      const d=await this.doc(this.pool,j.document_id);
      if(!d||d.status!=='ACTIVE')throw unavailable();
      const v=await this.version(this.pool,d,j.version_id);
      if(!v||v.state!=='PUBLISHED_PENDING_INDEX'||v.chunk_count!==j.chunk_count)throw unavailable();
      const p=await (this.generations?pinnedProfile(this.provider,j.profile_id):this.provider.profile());
      const catalog=await this.catalog(this.pool,d.kb_id);
      if(p.id!==j.profile_id||catalog?.generation!==j.generation||catalog.profile_id!==p.id)throw mismatch();
      await this.currentGrant(this.pool,j.approved_by,d);
      await this.availableSource(this.pool,d,v);
      const [rows]=await this.pool.execute<Chunk[]>(`SELECT ordinal,chunk_id,text_body FROM knowledge_chunks
        WHERE version_id=? AND ordinal>? ORDER BY ordinal LIMIT ?`,[j.version_id,j.completed_chunks,indexBatchSize]);
      if(rows.length!==Math.min(indexBatchSize,j.chunk_count-j.completed_chunks)||!rows.length||
        rows.some((c,i)=>ordinal(c)!==j.completed_chunks+i+1||!isUuid(c.chunk_id)))throw unavailable();
      const ids=rows.map(c=>vectorIdentity(d,v.version_no,c.chunk_id,j.profile_id,j.generation));
      const ready=async()=>{
        const result=await this.provider.fetch(p,ids.map(x=>x.id),signal);
        const found=new Set<string>();
        for(const a of result){
          const expect=ids.find(v=>a.id===v.id);
          if(!expect||found.has(a.id)||a.vector.length!==p.dimensions||a.vector.every(x=>x===0)||a.vector.some(x=>!Number.isFinite(x))||
            !vectorFieldNames.every(k=>a.fields[k]===expect.fields[k]))
            throw new IndexProviderError('INDEX_VECTOR_DRIFT',false);
          found.add(a.id);
        }
        return found;
      };
      const present=await ready();
      const required=ids.map((id,i)=>({id,text:rows[i]!.text_body})).filter(x=>!present.has(x.id.id));
      if(required.length){
        await this.assertLive(this.pool,j);
        await this.currentGrant(this.pool,j.approved_by,d);
        const vectors=await this.embed(j,d,p,required.map(x=>x.text),signal);
        await vectorMutation(this.mutationLocks,d.document_id,async()=>{
          await this.assertLive(this.pool,j);
          await this.currentGrant(this.pool,j.approved_by,d);
          const live=await this.doc(this.pool,d.document_id);
          if(live?.status!=='ACTIVE')throw unavailable();
          await this.provider.upsert(p,required.map((x,i)=>({...x.id,vector:vectors[i]!})),signal);
        });
        if((await ready()).size!==ids.length)throw new IndexProviderError('INDEX_VECTOR_NOT_VISIBLE',true);
      }
      signal.throwIfAborted();
      await this.progress(j,d,v,rows.length);
    }catch(error){
      if(!stop.aborted&&!(error instanceof DomainError&&error.code==='INDEX_LEASE_LOST'))await this.failure(j,error);
    }
    return true;
  }
  async cleanupOne(stop:AbortSignal):Promise<boolean>{
    stop.throwIfAborted();
    const claimed=await this.tx(async db=>{
      const [r]=await db.query<RowDataPacket[]>(`SELECT outbox_id,aggregate_id,payload_json,attempts FROM event_outbox
        WHERE aggregate_type='KNOWLEDGE' AND event_type='document.index.cleanup' AND
        ((status='PENDING' AND available_at<=UTC_TIMESTAMP(3)) OR (status='RUNNING' AND locked_until<=UTC_TIMESTAMP(3)))
        ORDER BY available_at,outbox_id LIMIT 1 FOR UPDATE SKIP LOCKED`);
      const item=r[0];
      if(!item)return undefined;
      await db.execute(`UPDATE event_outbox SET status='RUNNING',attempts=attempts+1,
        locked_until=DATE_ADD(UTC_TIMESTAMP(3),INTERVAL 90 SECOND) WHERE outbox_id=?`,[item.outbox_id]);
      return item;
    });
    if(!claimed)return false;
    let done=false,wait=0,errorCode:string|undefined,payload:Record<string,unknown>|undefined;
    const signal=AbortSignal.any([stop,AbortSignal.timeout(80_000)]);
    try{
      const parsed=typeof claimed.payload_json==='string'?JSON.parse(claimed.payload_json):claimed.payload_json;
      const old=parsed?.replacedVersion,cursor=parsed?.through??0,failures=parsed?.failures??0;
      if(!Number.isInteger(old)||old<1||!Number.isInteger(cursor)||cursor<0||!Number.isInteger(failures)||failures<0||
        !isUuid(claimed.aggregate_id))throw unavailable();
      const after=parsed?.afterGeneration??'',sweep=parsed?.sweep??0;
      if(this.generations&&((after!==''&&!isUuid(after))||![0,1].includes(sweep)))throw unavailable();
      payload={replacedVersion:old,through:cursor,failures,...(this.generations?{afterGeneration:after,sweep}:{})};
      const d=await this.doc(this.pool,claimed.aggregate_id);
      // Never delete identifiers for the active version, or for a version that
      // could still activate. Publication only advances the active ordinal.
      if(d&&['DELETING','DELETED'].includes(d.status)){
        await this.pool.execute(`UPDATE event_outbox SET status='DONE',locked_until=NULL
          WHERE outbox_id=? AND status='RUNNING' AND attempts=? AND locked_until>UTC_TIMESTAMP(3)`,
          [claimed.outbox_id,Number(claimed.attempts)+1]);
        return true;
      }
      if(!d?.active_version||d.active_version<=old)throw unavailable();
      const work=async()=>{
        const [v]=await this.pool.execute<Version[]>('SELECT * FROM knowledge_document_versions WHERE document_id=? AND version_no=?',[d.document_id,old]);
        const version=v[0];
        if(!version){
          const live=await this.doc(this.pool,d.document_id);
          if(live&&['DELETING','DELETED'].includes(live.status)){done=true;return;}
          throw unavailable();
        }
        const [r]=await this.pool.execute<Job[]>(`SELECT * FROM (SELECT version_id,profile_id,generation,chunk_count
          FROM knowledge_index_jobs WHERE document_id=? AND version_id=?${this.generations?` UNION DISTINCT
          SELECT version_id,profile_id,generation,chunk_count FROM knowledge_generation_documents WHERE document_id=? AND version_id=?`:''})
          lineage WHERE generation>? ORDER BY generation LIMIT 1`,[d.document_id,version.version_id,
          ...(this.generations?[d.document_id,version.version_id]:[]),after]);
        const prior=r[0];
        if(!prior){
          if(!this.generations)throw unavailable();
          if(!sweep&&after){payload!.through=0;payload!.afterGeneration='';payload!.sweep=1;wait=120;}
          else done=true;
          return;
        }
        if(cursor>=prior.chunk_count)throw unavailable();
        const p=await pinnedProfile(this.provider,prior.profile_id,true);
        const [rows]=await this.pool.execute<Chunk[]>(`SELECT ordinal,chunk_id FROM knowledge_chunks
          WHERE version_id=? AND ordinal>? ORDER BY ordinal LIMIT ?`,[prior.version_id,cursor,indexBatchSize]);
        if(rows.length!==Math.min(indexBatchSize,prior.chunk_count-cursor)||!rows.length||
          rows.some((r,i)=>r.ordinal!==cursor+i+1||!isUuid(r.chunk_id)))throw unavailable();
        const ids=rows.map(row=>vectorIdentity(d,old,row.chunk_id,prior.profile_id,prior.generation));
        const remain=await this.provider.fetch(p,ids.map(i=>i.id),signal);
        if(remain.some(v=>!ids.some(i=>i.id===v.id&&vectorFieldNames.every(k=>i.fields[k]===v.fields[k]))))
          throw new IndexProviderError('INDEX_VECTOR_DRIFT',false);
        signal.throwIfAborted();
        const [lease]=await this.pool.execute<RowDataPacket[]>(`SELECT outbox_id FROM event_outbox
          WHERE outbox_id=? AND status='RUNNING' AND attempts=? AND locked_until>UTC_TIMESTAMP(3)`,
          [claimed.outbox_id,Number(claimed.attempts)+1]);
        if(!lease.length)throw lost();
        if(remain.length){
          await this.provider.remove(p,remain.map(v=>v.id),signal);
          if((await this.provider.fetch(p,ids.map(i=>i.id),signal)).length)
            throw new IndexProviderError('INDEX_CLEANUP_NOT_VISIBLE',true);
        }
        signal.throwIfAborted();
        payload!.through=cursor+rows.length;
        payload!.failures=0;
        if(payload!.through===prior.chunk_count){
          if(this.generations){payload!.through=0;payload!.afterGeneration=prior.generation;}
          else done=true;
        }
      };
      await vectorMutation(this.mutationLocks,d.document_id,work);
    }catch(error){
      if(stop.aborted)return true;
      errorCode=error instanceof DomainError&&/^[A-Z0-9_]{1,64}$/.test(error.code)?error.code:'INDEX_CLEANUP_RETRY';
      const permanent=error instanceof IndexProviderError&&!error.retry||errorCode==='INDEX_ACCESS_REVOKED';
      const failures=Number(payload?.failures??0)+1;
      const retry=failures<5&&!permanent;
      const seconds=Math.max(30,error instanceof IndexProviderError?error.retryAfter:0);
      await this.pool.execute(`UPDATE event_outbox SET status=?,locked_until=NULL,payload_json=?,
        available_at=DATE_ADD(UTC_TIMESTAMP(3),INTERVAL ? SECOND) WHERE outbox_id=? AND status='RUNNING' AND attempts=?
        AND locked_until>UTC_TIMESTAMP(3)`,[retry?'PENDING':'FAILED',JSON.stringify({...payload,errorCode,failures}),seconds,claimed.outbox_id,Number(claimed.attempts)+1]);
      return true;
    }
    await this.pool.execute(`UPDATE event_outbox SET status=?,locked_until=NULL,payload_json=?,
      available_at=DATE_ADD(UTC_TIMESTAMP(3),INTERVAL ? SECOND)
      WHERE outbox_id=? AND status='RUNNING' AND attempts=? AND locked_until>UTC_TIMESTAMP(3)`,
      [done?'DONE':'PENDING',JSON.stringify(payload),wait,claimed.outbox_id,Number(claimed.attempts)+1]);
    return true;
  }
  private async embed(j:Job,d:Doc,p:IndexProfile,text:string[],signal:AbortSignal){
    const task='knowledge:'+j.job_id+':'+j.attempts;
    const bound=text.reduce((sum,t)=>sum+BigInt(Buffer.byteLength(t)+512),0n);
    const reservation=await this.budget.reserve(d.tenant_id,undefined,cost(bound,p.rate),task,90);
    let dispatched=false;
    try{
      signal.throwIfAborted();
      await this.assertLive(this.pool,j);
      await this.currentGrant(this.pool,j.approved_by,d);
      await this.budget.markForReview(reservation.reservationId,d.tenant_id,{provider:'bailian',model:p.model,auditWorkspace:p.workspace});
      dispatched=true;
      const result=await this.provider.embed(p,text,signal,reservation.reservationId);
      if(!Number.isSafeInteger(result.tokens)||result.tokens<1||result.tokens>8192*text.length)
        throw new IndexProviderError('INDEX_USAGE_UNCONFIRMED',false);
      const inputUnits=BigInt(result.tokens);
      await this.budget.settle(d.tenant_id,{reservationId:reservation.reservationId,provider:'bailian',model:p.model,inputUnits,outputUnits:0n,
        idempotencyKey:task,amountMicros:cost(inputUnits,p.rate)});
      if(result.vectors.length!==text.length||result.vectors.some(v=>v.length!==p.dimensions||v.every(x=>x===0)||v.some(x=>!Number.isFinite(x))))
        throw new IndexProviderError('INDEX_PROVIDER_PROTOCOL',false);
      return result.vectors;
    }finally{if(!dispatched)await this.budget.release(reservation.reservationId,d.tenant_id);}
  }
  private async progress(j:Job,d:Doc,v:Version,count:number){
    await this.tx(async db=>{
      const [u]=await db.execute<RowDataPacket[]>('SELECT enabled FROM users WHERE user_id=? FOR SHARE',[j.approved_by]);
      if(!u[0]?.enabled)throw unavailable();
      const current=await this.doc(db,d.document_id,true);
      if(!current||current.status!=='ACTIVE')throw unavailable();
      const currentVersion=await this.version(db,current,j.version_id,true);
      if(!currentVersion||currentVersion.state!=='PUBLISHED_PENDING_INDEX'||currentVersion.chunk_count!==j.chunk_count)
        throw unavailable();
      await this.currentGrant(db,j.approved_by,current,true);
      await this.availableSource(db,current,v,true);
      await this.assertLive(db,j,true);
      const catalog=await this.catalog(db,d.kb_id);
      if(catalog?.profile_id!==j.profile_id||catalog.generation!==j.generation)throw mismatch();
      const completed=j.completed_chunks+count,finish=completed===j.chunk_count;
      const [updated]=await db.execute<ResultSetHeader>(`UPDATE knowledge_index_jobs SET completed_chunks=?,status=?,failures=0,
        lease_token=NULL,lease_until=NULL,error_code=NULL,next_check_at=UTC_TIMESTAMP(3)
        WHERE job_id=? AND lease_token=? AND lease_until>UTC_TIMESTAMP(3)`,
        [completed,finish?'SUCCEEDED':'PENDING',j.job_id,j.lease_token]);
      if(updated.affectedRows!==1)throw lost();
      if(!finish)return;
      if(current.active_version!==null&&current.active_version>=v.version_no)throw unavailable();
      await db.execute(`UPDATE knowledge_document_versions SET state='READY' WHERE version_id=?`,[j.version_id]);
      await db.execute(`UPDATE knowledge_documents SET active_version=? WHERE document_id=?`,[v.version_no,d.document_id]);
      if(current.active_version!==null)await this.outbox(db,d.document_id,'document.index.cleanup',
        {replacedVersion:current.active_version,activeVersion:v.version_no});
      await this.outbox(db,d.document_id,'document.index.ready',{jobId:j.job_id,versionId:j.version_id});
    });
  }
  private async failure(j:Job,error:unknown){
    const code=error instanceof DomainError&&/^[A-Z0-9_]{1,64}$/.test(error.code)?error.code:'INDEX_WORKER_RETRY';
    const retry=error instanceof IndexProviderError?error.retry:
      !(error instanceof DomainError&&(error.statusCode<500||['INDEX_DISABLED','INDEX_PROFILE_INVALID','SECRET_NOT_AVAILABLE'].includes(code)));
    const failures=j.failures+1,final=failures>=5||!retry;
    const seconds=Math.max(2**Math.min(failures-1,4)+randomInt(0,2),error instanceof IndexProviderError?error.retryAfter:0);
    await this.tx(async db=>{
      const d=await this.doc(db,j.document_id,true);
      if(d){
        const [r]=await db.execute<RowDataPacket[]>('SELECT status FROM knowledge_libraries WHERE kb_id=? AND tenant_id=? FOR SHARE',[d.kb_id,d.tenant_id]);
        if(r[0]?.status==='DISABLED'){
          await db.execute(`UPDATE knowledge_index_jobs SET status='PENDING',error_code='KNOWLEDGE_DISABLED',
            lease_token=NULL,lease_until=NULL,next_check_at=UTC_TIMESTAMP(3) WHERE job_id=? AND lease_token=? AND lease_until>UTC_TIMESTAMP(3)`,
            [j.job_id,j.lease_token]);
          return;
        }
      }
      const [r]=await db.execute<ResultSetHeader>(`UPDATE knowledge_index_jobs SET status=?,failures=?,error_code=?,lease_token=NULL,
        lease_until=NULL,next_check_at=DATE_ADD(UTC_TIMESTAMP(3),INTERVAL ? SECOND) WHERE job_id=? AND lease_token=?
        AND lease_until>UTC_TIMESTAMP(3)`,[final?'FAILED':'PENDING',failures,code,seconds,j.job_id,j.lease_token]);
      if(r.affectedRows===1&&final)
        await db.execute(`UPDATE knowledge_document_versions SET state='INDEX_FAILED' WHERE version_id=? AND state='PUBLISHED_PENDING_INDEX'`,[j.version_id]);
    });
  }
}
