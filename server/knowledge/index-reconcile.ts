import {randomUUID} from 'node:crypto';
import type {Pool,RowDataPacket} from 'mysql2/promise';
import {DomainError} from '../../contracts/errors.js';
import {vectorFieldNames} from '../../contracts/knowledge-index.js';
import {isUuid} from '../../contracts/meeting-events.js';
import {vectorIdentity} from './index-jobs.js';
import {pinnedProfile,type IndexProvider} from './index-provider.js';
import {lifecycleTx} from './lifecycle.js';

type Check=RowDataPacket&{kb_id:string;tenant_id:string;generation:string;profile_id:string;prior:string;
  through_document:string|null;status:string;error_code:string|null;affected_document:string|null;lease_token:string};
type Document=RowDataPacket&{document_id:string;active_version:number;version_id:string|null;chunk_count:number|null;valid:number};
type Chunk=RowDataPacket&{version_id:string;ordinal:number;chunk_id:string};
type Result={state:'OK'|'DRIFT'|'UNAVAILABLE';code?:string;document?:string;through?:string;count:number;delay?:number};
const providerCode=(error:unknown)=>error instanceof DomainError&&/^[A-Z0-9_]{1,64}$/.test(error.code)?error.code:'INDEX_RECONCILE_UNAVAILABLE';

/** Samples the live generation without sending content or repairing records automatically. */
export class KnowledgeIndexReconcile{
  constructor(private readonly pool:Pool,private readonly provider:IndexProvider){}
  private async claim(){
    return lifecycleTx(this.pool,async db=>{
      await db.query(`INSERT IGNORE INTO knowledge_generation_checks(kb_id,generation,status,next_at)
        SELECT cat.kb_id,cat.generation,'PENDING',UTC_TIMESTAMP(3) FROM knowledge_index_catalog cat
        JOIN knowledge_libraries k ON k.kb_id=cat.kb_id AND k.status='ACTIVE'
        LEFT JOIN knowledge_generation_checks c ON c.kb_id=cat.kb_id
        WHERE c.kb_id IS NULL ORDER BY cat.kb_id LIMIT 12`);
      const [rows]=await db.query<Check[]>(`SELECT c.kb_id,c.status,c.error_code,c.affected_document,
        c.through_document,c.generation AS prior,cat.generation,cat.profile_id,k.tenant_id
        FROM knowledge_generation_checks c JOIN knowledge_index_catalog cat ON cat.kb_id=c.kb_id
        JOIN knowledge_libraries k ON k.kb_id=c.kb_id AND k.status='ACTIVE'
        WHERE (c.next_at<=UTC_TIMESTAMP(3) OR c.generation<>cat.generation)
        AND (c.lease_until IS NULL OR c.lease_until<=UTC_TIMESTAMP(3))
        ORDER BY c.next_at,c.kb_id LIMIT 1 FOR UPDATE OF c SKIP LOCKED`);
      const c=rows[0];if(!c)return;
      const token=randomUUID();
      await db.execute(`UPDATE knowledge_generation_checks SET lease_token=?,lease_until=DATE_ADD(UTC_TIMESTAMP(3),INTERVAL 60 SECOND)
        WHERE kb_id=?`,[token,c.kb_id]);
      return {...c,lease_token:token};
    });
  }
  async runOne(stop:AbortSignal){
    stop.throwIfAborted();
    const c=await this.claim();if(!c)return false;
    const signal=AbortSignal.any([stop,AbortSignal.timeout(48_000)]);
    let result:Result;
    try{result=await this.inspect(c,signal);}
    catch(error){if(stop.aborted)return true;result={state:'UNAVAILABLE',code:providerCode(error),count:0,delay:900};}
    const same=c.prior===c.generation,retain=same&&c.status==='DRIFT'&&result.state!=='DRIFT';
    await this.pool.execute(`UPDATE knowledge_generation_checks c JOIN knowledge_index_catalog cat ON cat.kb_id=c.kb_id
      JOIN knowledge_libraries k ON k.kb_id=c.kb_id AND k.status='ACTIVE'
      SET c.status=?,c.error_code=?,c.affected_document=?,c.through_document=?,
      c.sampled=?,c.generation=cat.generation,c.last_checked_at=UTC_TIMESTAMP(3),
      c.next_at=DATE_ADD(UTC_TIMESTAMP(3),INTERVAL ? SECOND),c.lease_token=NULL,c.lease_until=NULL
      WHERE c.kb_id=? AND cat.generation=? AND c.lease_token=? AND c.lease_until>UTC_TIMESTAMP(3)`,
      [retain?'DRIFT':result.state,retain?c.error_code:result.code??null,retain?c.affected_document:result.document??null,
        result.through??(same&&result.state==='UNAVAILABLE'?c.through_document:null),
        result.count,result.delay??86400,c.kb_id,c.generation,c.lease_token]);
    return true;
  }
  private async inspect(c:Check,signal:AbortSignal):Promise<Result>{
    const [docs]=await this.pool.execute<Document[]>(`SELECT d.document_id,d.active_version,v.version_id,v.chunk_count,
      COALESCE(v.state='READY' AND f.status='AVAILABLE' AND j.status='SUCCEEDED' AND j.document_id=d.document_id
      AND (j.generation=? AND j.profile_id=? OR gd.state='COMPLETE' AND gd.chunk_count=v.chunk_count
        AND gd.completed_chunks=v.chunk_count) AND v.chunk_count>0,FALSE) AS valid
      FROM knowledge_documents d LEFT JOIN knowledge_document_versions v ON v.document_id=d.document_id AND v.version_no=d.active_version
      LEFT JOIN knowledge_files f ON f.file_id=v.file_id AND f.kb_id=d.kb_id AND f.tenant_id=d.tenant_id
      LEFT JOIN knowledge_index_jobs j ON j.version_id=v.version_id
      LEFT JOIN knowledge_generation_documents gd ON gd.version_id=v.version_id AND gd.document_id=d.document_id
        AND gd.generation=? AND gd.profile_id=?
      WHERE d.kb_id=? AND d.tenant_id=? AND d.status='ACTIVE' AND d.active_version IS NOT NULL AND d.document_id>?
      ORDER BY d.document_id LIMIT 5`,[c.generation,c.profile_id,c.generation,c.profile_id,c.kb_id,c.tenant_id,
      c.prior===c.generation?c.through_document??'':'']);
    if(!docs.length)return {state:'OK',count:0,delay:c.prior===c.generation&&c.through_document?0:86400};
    const sample=docs.slice(0,4),through=docs.length>4?sample.at(-1)!.document_id:undefined;
    const base={count:sample.length,...(through?{through}:{})};
    let result:Result={state:'OK',...base};
    const invalid=sample.find(d=>!d.valid||!d.version_id);
    if(invalid)result={state:'DRIFT',code:'INDEX_RECONCILE_DB',document:invalid.document_id,...base};
    else{
      const [counts]=await this.pool.query<RowDataPacket[]>(`SELECT version_id,COUNT(*) AS n FROM knowledge_chunks
        WHERE version_id IN (?) GROUP BY version_id`,[sample.map(d=>d.version_id)]);
      const [chunks]=await this.pool.query<Chunk[]>(`SELECT ch.version_id,ch.ordinal,ch.chunk_id FROM knowledge_chunks ch
        JOIN knowledge_document_versions v ON v.version_id=ch.version_id WHERE ch.version_id IN (?)
        AND ch.ordinal IN (1,v.chunk_count)`,[sample.map(d=>d.version_id)]);
      const expected=sample.flatMap(d=>chunks.filter(ch=>ch.version_id===d.version_id&&isUuid(ch.chunk_id)).map(ch=>
        vectorIdentity({kb_id:c.kb_id,tenant_id:c.tenant_id,document_id:d.document_id},d.active_version,ch.chunk_id,c.profile_id,c.generation)));
      const broken=sample.find(d=>Number(counts.find(n=>n.version_id===d.version_id)?.n)!==d.chunk_count||
        expected.filter(i=>i.fields.document_id===d.document_id).length!==(d.chunk_count===1?1:2));
      if(broken)result={state:'DRIFT',code:'INDEX_RECONCILE_CHUNKS',document:broken.document_id,...base};
      else{
        const p=await pinnedProfile(this.provider,c.profile_id,true);
        signal.throwIfAborted();
        const observed=await this.provider.fetch(p,expected.map(x=>x.id),signal);
        const mismatch=expected.find(e=>observed.filter(o=>o.id===e.id&&vectorFieldNames.every(k=>o.fields[k]===e.fields[k])&&
          o.vector.length===p.dimensions&&o.vector.every(Number.isFinite)&&o.vector.some(v=>v!==0)).length!==1);
        if(mismatch||observed.length!==expected.length)result={state:'DRIFT',code:'INDEX_RECONCILE_VECTORS',
          ...(mismatch?{document:mismatch.fields.document_id}:{}),...base};
      }
    }
    signal.throwIfAborted();
    const [live]=await this.pool.query<RowDataPacket[]>(`SELECT document_id,active_version FROM knowledge_documents
      WHERE kb_id=? AND tenant_id=? AND document_id IN (?) AND status='ACTIVE'`,[c.kb_id,c.tenant_id,sample.map(d=>d.document_id)]);
    return sample.some(d=>!live.some(x=>x.document_id===d.document_id&&x.active_version===d.active_version))?
      {state:'UNAVAILABLE',code:'INDEX_RECONCILE_CHANGED',count:0,delay:15}:result;
  }
}
