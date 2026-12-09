import {randomUUID} from 'node:crypto';
import type {Pool,PoolConnection,ResultSetHeader,RowDataPacket} from 'mysql2/promise';
import {DomainError} from '../../contracts/errors.js';
import {indexBatchSize,vectorFieldNames} from '../../contracts/knowledge-index.js';
import {isUuid} from '../../contracts/meeting-events.js';
import {vectorIdentity} from './index-jobs.js';
import {IndexProviderError,pinnedProfile,type IndexProvider} from './index-provider.js';
import {lifecycleEvent,lifecycleTx,revokeDocument,type Tombstone} from './lifecycle.js';
import {vectorMutation} from './vector-mutation-lock.js';

type Position={version?:number;ordinal?:number;generation?:string;sweep?:number;file?:string};
type Progress={phase?:string;position?:Position;wait?:number;done?:boolean};
type VectorRow=RowDataPacket&{version_no:number;ordinal:number;chunk_id:string;profile_id:string;generation:string};
const drift=()=>new DomainError('KNOWLEDGE_CLEANUP_DRIFT','清理记录与资源身份不一致',422);
const lost=()=>new DomainError('KNOWLEDGE_CLEANUP_LEASE','清理任务执行权已变化',409);
const unhealthy=(code:string)=>new DomainError(code,'清理等待重试',503);

export class KnowledgeCleanupWorker{
  constructor(private readonly pool:Pool,private readonly locks:Pool,private readonly provider:IndexProvider,
    private readonly generations=false,private readonly privateInsights=false){}
  private lineage(){
    return `SELECT version_id,document_id,profile_id,generation,chunk_count FROM knowledge_index_jobs WHERE document_id=?
      ${this.generations?`UNION DISTINCT SELECT version_id,document_id,profile_id,generation,chunk_count
        FROM knowledge_generation_documents WHERE document_id=?`:''}`;
  }
  private lineageArgs(t:Tombstone){return this.generations?[t.resource_id,t.resource_id]:[t.resource_id];}
  private async claim(){
    return lifecycleTx(this.pool,async db=>{
      const [rows]=await db.query<Tombstone[]>(`SELECT * FROM knowledge_tombstones WHERE
        ((status IN ('PENDING','RETRY') AND next_at<=UTC_TIMESTAMP(3)) OR (status='RUNNING' AND lease_until<=UTC_TIMESTAMP(3)))
        ORDER BY next_at,cleanup_id LIMIT 1 FOR UPDATE SKIP LOCKED`);
      const t=rows[0];if(!t)return;
      const token=randomUUID();
      await db.execute(`UPDATE knowledge_tombstones SET status='RUNNING',attempts=attempts+1,lease_token=?,
        lease_until=DATE_ADD(UTC_TIMESTAMP(3),INTERVAL 100 SECOND) WHERE cleanup_id=?`,[token,t.cleanup_id]);
      return {...t,lease_token:token};
    });
  }
  private async live(db:Pool|PoolConnection,t:Tombstone,lock=false){
    const [rows]=await db.execute<RowDataPacket[]>(`SELECT cleanup_id FROM knowledge_tombstones WHERE cleanup_id=?
      AND status='RUNNING' AND lease_token=? AND lease_until>UTC_TIMESTAMP(3)`+(lock?' FOR UPDATE':''),[t.cleanup_id,t.lease_token]);
    if(!rows.length)throw lost();
  }
  private async progress(db:PoolConnection,t:Tombstone,step:Progress){
    const status=step.done?'DONE':'PENDING',phase=step.done?'COMPLETE':step.phase??t.phase;
    const [result]=await db.execute<ResultSetHeader>(`UPDATE knowledge_tombstones SET status=?,phase=?,position_json=?,error_code=NULL,
      failures=0,lease_token=NULL,lease_until=NULL,next_at=DATE_ADD(UTC_TIMESTAMP(3),INTERVAL ? SECOND),
      completed_at=IF(?='DONE',UTC_TIMESTAMP(3),NULL) WHERE cleanup_id=? AND status='RUNNING' AND lease_token=? AND lease_until>UTC_TIMESTAMP(3)`,
      [status,phase,JSON.stringify(step.position??{}),step.wait??0,status,t.cleanup_id,t.lease_token]);
    if(result.affectedRows!==1)throw lost();
  }
  async runOne(stop:AbortSignal){
    stop.throwIfAborted();
    const t=await this.claim();if(!t)return false;
    const signal=AbortSignal.any([stop,AbortSignal.timeout(85_000)]);
    try{
      const p=(typeof t.position_json==='string'?JSON.parse(t.position_json):t.position_json) as Position;
      if(!p||[p.version??0,p.ordinal??0,p.sweep??0].some(n=>!Number.isSafeInteger(n)||n<0)||
        (p.sweep??0)>1||p.file!==undefined&&!isUuid(p.file)||p.generation!==undefined&&!isUuid(p.generation))throw drift();
      if(t.phase==='VECTORS'&&t.resource_kind==='DOCUMENT')await this.vectors(t,p,signal);
      else await lifecycleTx(this.pool,async db=>{
        // Match the management transaction's lock order for the last library checkpoint.
        if(t.phase==='FINAL'&&t.resource_kind==='LIBRARY')
          await db.execute('SELECT kb_id FROM knowledge_libraries WHERE kb_id=? AND tenant_id=? FOR UPDATE',[t.kb_id,t.tenant_id]);
        await this.live(db,t,true);
        const step=t.phase==='DERIVED'&&t.resource_kind==='DOCUMENT'?await this.derived(db,t):
          t.phase==='DOCUMENTS'&&t.resource_kind==='LIBRARY'?await this.documents(db,t):
          t.phase==='LIBRARY_FILES'&&t.resource_kind==='LIBRARY'?await this.libraryFiles(db,t,p):
          t.phase==='FILES'?await this.files(db,t):
          t.phase==='FINAL'?await this.final(db,t):undefined;
        if(!step)throw drift();
        signal.throwIfAborted();
        await this.progress(db,t,step);
      });
    }catch(error){
      if(stop.aborted||error instanceof DomainError&&error.code==='KNOWLEDGE_CLEANUP_LEASE')return true;
      const code=error instanceof DomainError&&/^[A-Z0-9_]{1,64}$/.test(error.code)?error.code:'KNOWLEDGE_CLEANUP_RETRY';
      const attempts=t.failures+1;
      const retry=attempts<6&&(!(error instanceof DomainError)||error.statusCode>=500)&&
        (!(error instanceof IndexProviderError)||error.retry);
      const delay=Math.max(2**Math.min(attempts,8),error instanceof IndexProviderError?error.retryAfter:0);
      await this.pool.execute(`UPDATE knowledge_tombstones SET status=?,error_code=?,failures=?,lease_token=NULL,lease_until=NULL,
        next_at=DATE_ADD(UTC_TIMESTAMP(3),INTERVAL ? SECOND) WHERE cleanup_id=? AND status='RUNNING' AND lease_token=?
        AND lease_until>UTC_TIMESTAMP(3)`,[retry?'RETRY':'FAILED',code,attempts,delay,t.cleanup_id,t.lease_token]);
    }
    return true;
  }
  private async vectors(t:Tombstone,p:Position,signal:AbortSignal){
    await vectorMutation(this.locks,t.resource_id,async()=>{
      await this.live(this.pool,t);
      const [scope]=await this.pool.execute<RowDataPacket[]>(`SELECT document_id FROM knowledge_documents
        WHERE document_id=? AND kb_id=? AND tenant_id=? AND status='DELETING'`,[t.resource_id,t.kb_id,t.tenant_id]);
      if(!scope.length)throw drift();
      const [raw]=await this.pool.execute<VectorRow[]>(`SELECT v.version_no,ch.ordinal,ch.chunk_id,j.profile_id,j.generation
        FROM knowledge_document_versions v JOIN (${this.lineage()}) j ON j.version_id=v.version_id AND j.document_id=v.document_id
        JOIN knowledge_chunks ch ON ch.version_id=v.version_id WHERE v.document_id=?
        AND (v.version_no>? OR (v.version_no=? AND (ch.ordinal>? OR ch.ordinal=? AND j.generation>?)))
        ORDER BY v.version_no,ch.ordinal,j.generation LIMIT ?`,
        [...this.lineageArgs(t),t.resource_id,p.version??0,p.version??0,p.ordinal??0,p.ordinal??0,p.generation??'',indexBatchSize]);
      const first=raw[0],n=first?raw.findIndex(x=>x.profile_id!==first.profile_id):-1;
      const rows=n===-1?raw:raw.slice(0,n);
      let step:Progress;
      if(!rows.length){
        const [incomplete]=await this.pool.execute<RowDataPacket[]>(`SELECT j.version_id FROM (${this.lineage()}) j
          LEFT JOIN knowledge_document_versions v ON v.version_id=j.version_id AND v.document_id=j.document_id
          LEFT JOIN knowledge_chunks ch ON ch.version_id=v.version_id GROUP BY j.version_id,j.generation,j.profile_id,j.chunk_count
          HAVING COUNT(ch.chunk_id)<>j.chunk_count OR COUNT(v.version_id)=0 LIMIT 1`,this.lineageArgs(t));
        if(incomplete.length)throw drift();
        // A timeout can leave an accepted provider write with an unknown outcome.
        // Keep the IDs and sweep again after the write's request window.
        step=p.sweep||p.version===undefined?{phase:'DERIVED'}:{position:{sweep:1},wait:120};
      }else{
        const profile=await pinnedProfile(this.provider,rows[0]!.profile_id,true);
        const identities=rows.map(r=>{
          if(!isUuid(r.chunk_id)||!isUuid(r.generation))throw drift();
          return vectorIdentity({kb_id:t.kb_id,tenant_id:t.tenant_id,document_id:t.resource_id},
            r.version_no,r.chunk_id,r.profile_id,r.generation);
        });
        const ids=identities.map(v=>v.id),found=await this.provider.fetch(profile,ids,signal);
        if(found.some(v=>!identities.some(i=>i.id===v.id&&vectorFieldNames.every(k=>i.fields[k]===v.fields[k]))))throw drift();
        signal.throwIfAborted();
        await this.live(this.pool,t);
        if(found.length){
          await this.provider.remove(profile,[...new Set(found.map(v=>v.id))],signal);
          if((await this.provider.fetch(profile,ids,signal)).length)
            throw new IndexProviderError('KNOWLEDGE_VECTOR_REMAINS',true);
        }
        const last=rows.at(-1)!;
        step={position:{version:last.version_no,ordinal:last.ordinal,generation:last.generation,sweep:p.sweep??0}};
      }
      signal.throwIfAborted();
      await lifecycleTx(this.pool,db=>this.progress(db,t,step));
    });
  }
  private async derived(db:PoolConnection,t:Tombstone):Promise<Progress>{
    if(this.privateInsights){
      const [records]=await db.execute<RowDataPacket[]>(`SELECT task_id FROM knowledge_insight_documents
        WHERE document_id=? ORDER BY task_id LIMIT 16`,[t.resource_id]);
      if(records.length){
        await db.query('DELETE FROM knowledge_insight_confirmations WHERE task_id IN (?)',[records.map(r=>r.task_id)]);
        await db.query('DELETE FROM knowledge_insight_results WHERE task_id IN (?)',[records.map(r=>r.task_id)]);
        await db.query('DELETE FROM knowledge_insight_documents WHERE task_id IN (?)',[records.map(r=>r.task_id)]);
        return {};
      }
    }
    const [rows]=await db.execute<RowDataPacket[]>(`SELECT version_id,file_id FROM knowledge_document_versions
      WHERE document_id=? ORDER BY version_no LIMIT 1 FOR UPDATE`,[t.resource_id]);
    if(!rows.length)return {phase:'FILES'};
    const v=rows[0]!;
    await db.execute(`INSERT IGNORE INTO knowledge_cleanup_files(cleanup_id,file_id,status) VALUES(?,?,'PENDING')`,[t.cleanup_id,v.file_id]);
    const [removed]=await db.execute<ResultSetHeader>('DELETE FROM knowledge_chunks WHERE version_id=? ORDER BY ordinal LIMIT 128',[v.version_id]);
    if(removed.affectedRows===128)return {};
    await db.execute(`DELETE cmd FROM knowledge_index_commands cmd JOIN knowledge_index_jobs j ON j.job_id=cmd.job_id
      WHERE j.version_id=? AND j.document_id=?`,[v.version_id,t.resource_id]);
    await db.execute('DELETE FROM knowledge_index_jobs WHERE version_id=? AND document_id=?',[v.version_id,t.resource_id]);
    if(this.generations)await db.execute('DELETE FROM knowledge_generation_documents WHERE version_id=? AND document_id=?',[v.version_id,t.resource_id]);
    await db.execute('DELETE FROM knowledge_document_versions WHERE version_id=?',[v.version_id]);
    return {};
  }
  private async documents(db:PoolConnection,t:Tombstone):Promise<Progress>{
    const [rows]=await db.execute<RowDataPacket[]>(`SELECT document_id FROM knowledge_documents
      WHERE kb_id=? AND tenant_id=? AND status='ACTIVE' LIMIT 1 FOR UPDATE`,[t.kb_id,t.tenant_id]);
    if(rows[0]){
      await revokeDocument(db,rows[0].document_id,t.kb_id,t.tenant_id,t.actor_id,t.cleanup_id);
      return {};
    }
    const [children]=await db.execute<RowDataPacket[]>(`SELECT status FROM knowledge_tombstones
      WHERE kb_id=? AND tenant_id=? AND resource_kind='DOCUMENT' AND status<>'DONE'
      ORDER BY (status='FAILED') DESC LIMIT 1`,[t.kb_id,t.tenant_id]);
    if(children[0]?.status==='FAILED')throw new DomainError('KNOWLEDGE_CHILD_CLEANUP_FAILED','请先重试失败的文档清理',422);
    return children.length?{wait:5}:{phase:'LIBRARY_FILES'};
  }
  private async libraryFiles(db:PoolConnection,t:Tombstone,p:Position):Promise<Progress>{
    const [rows]=await db.execute<RowDataPacket[]>(`SELECT file_id FROM knowledge_files
      WHERE kb_id=? AND tenant_id=? AND file_id>? AND status<>'DELETED' ORDER BY file_id LIMIT 50`,[t.kb_id,t.tenant_id,p.file??'']);
    if(!rows.length)return {phase:'FILES'};
    await db.query('INSERT IGNORE INTO knowledge_cleanup_files(cleanup_id,file_id,status) VALUES ?',
      [rows.map(r=>[t.cleanup_id,r.file_id,'PENDING'])]);
    return {position:{file:rows.at(-1)!.file_id}};
  }
  private async files(db:PoolConnection,t:Tombstone):Promise<Progress>{
    const [tasks]=await db.execute<RowDataPacket[]>(`SELECT file_id FROM knowledge_cleanup_files
      WHERE cleanup_id=? AND status='PENDING' ORDER BY file_id LIMIT 1`,[t.cleanup_id]);
    if(!tasks.length){
      const [pending]=await db.execute<RowDataPacket[]>(`SELECT f.file_id,f.status,f.cleanup_status FROM knowledge_cleanup_files cf
        LEFT JOIN knowledge_files f ON f.file_id=cf.file_id AND f.kb_id=? AND f.tenant_id=?
        WHERE cf.cleanup_id=? AND cf.status='WAITING'
        ORDER BY (f.file_id IS NULL) DESC,(f.cleanup_status='RETRY') DESC,(f.status='DELETED') DESC LIMIT 1`,[t.kb_id,t.tenant_id,t.cleanup_id]);
      const f=pending[0];
      if(!f)return {phase:'FINAL'};
      if(!f.file_id)throw drift();
      if(f.status==='DELETED'&&f.cleanup_status==='DONE'){
        await this.fileResult(db,t,f.file_id,'DONE');
        return {};
      }
      if(f.cleanup_status==='RETRY')throw unhealthy('KNOWLEDGE_OBJECT_CLEANUP_RETRY');
      return {wait:5};
    }
    const id=tasks[0]!.file_id;
    // Document creation holds a share lock on this row until the new reference commits.
    const [rows]=await db.execute<RowDataPacket[]>(`SELECT status,cleanup_status FROM knowledge_files
      WHERE file_id=? AND kb_id=? AND tenant_id=? FOR UPDATE`,[id,t.kb_id,t.tenant_id]);
    const f=rows[0];if(!f)throw drift();
    const [refs]=await db.execute<RowDataPacket[]>('SELECT version_id FROM knowledge_document_versions WHERE file_id=? LIMIT 1',[id]);
    if(refs.length){
      if(t.resource_kind==='LIBRARY')throw drift();
      await this.fileResult(db,t,id,'RETAINED');
    }else if(f.status==='DELETED'&&f.cleanup_status==='DONE')await this.fileResult(db,t,id,'DONE');
    else{
      if(f.status!=='DELETING')await db.execute(`UPDATE knowledge_files SET status='DELETING',cleanup_status='PENDING',
        ticket_hash=NULL,ticket_expires_at=NULL,error_code=NULL,next_check_at=UTC_TIMESTAMP(3) WHERE file_id=?`,[id]);
      await this.fileResult(db,t,id,'WAITING');
    }
    return {};
  }
  private async fileResult(db:PoolConnection,t:Tombstone,id:string,state:string){
    await db.execute('UPDATE knowledge_cleanup_files SET status=? WHERE cleanup_id=? AND file_id=?',[state,t.cleanup_id,id]);
  }
  private async final(db:PoolConnection,t:Tombstone):Promise<Progress>{
    const [changed]=t.resource_kind==='DOCUMENT'
      ?await db.execute<ResultSetHeader>(`UPDATE knowledge_documents SET status='DELETED',title='' WHERE document_id=?
        AND kb_id=? AND tenant_id=? AND status='DELETING'`,[t.resource_id,t.kb_id,t.tenant_id])
      :await db.execute<ResultSetHeader>(`UPDATE knowledge_libraries SET status='DELETED',name=''
        WHERE kb_id=? AND tenant_id=? AND status='DELETING'`,[t.kb_id,t.tenant_id]);
    if(changed.affectedRows!==1)throw drift();
    if(t.resource_kind==='LIBRARY')await db.execute('DELETE FROM knowledge_index_catalog WHERE kb_id=?',[t.kb_id]);
    if(this.generations&&t.resource_kind==='LIBRARY')
      await db.execute('DELETE FROM knowledge_generation_checks WHERE kb_id=?',[t.kb_id]);
    await lifecycleEvent(db,t.resource_kind,t.resource_id,t.actor_id,'knowledge.cleanup.completed',{kbId:t.kb_id,cleanupId:t.cleanup_id});
    return {done:true};
  }
}
