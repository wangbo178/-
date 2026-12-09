import {randomUUID} from 'node:crypto';
import type {Pool,PoolConnection,RowDataPacket,ResultSetHeader} from 'mysql2/promise';
import {DomainError} from '../../contracts/errors.js';
import {authorize,type Principal} from '../authz/permissions.js';
import {isUuid} from '../../contracts/meeting-events.js';
import type {ParsedKnowledge} from '../../contracts/knowledge-documents.js';
import type {KnowledgeFiles} from './files.js';
import type {ParseInWorker} from './parser-process.js';
import {grantDeadline} from '../authz/active-grants.js';

const notFound=()=>new DomainError('DOCUMENT_NOT_FOUND','找不到文档或知识库',404);
const busy=()=>new DomainError('DOCUMENT_LEASE_LOST','解析任务执行权已变化',409);
const revoked=()=>new DomainError('DOCUMENT_ACCESS_REVOKED','文档或知识库授权已撤销',422);
type DocumentRow=RowDataPacket&{document_id:string;kb_id:string;tenant_id:string;owner_id:string;title:string;
  latest_version:number;active_version:number|null;status:string};
type VersionRow=RowDataPacket&{version_id:string;version_no:number;document_id:string;file_id:string;state:string;
  created_by:string;parse_status:string;attempts:number;error_code:string|null;normalized_hash:string|null;
  parser_version:string|null;tokenizer:string|null;chunk_count:number};
type Job={id:string;token:string;attempt:number};
type Start={commandId:string;fileId:string;kbId:string;title:string};
const value=(x:unknown)=>typeof x==='string'?JSON.parse(x):x;
const versionView=(r:VersionRow)=>({versionId:r.version_id,version:r.version_no,fileId:r.file_id,state:r.state,
  parseStatus:r.parse_status,errorCode:r.error_code,normalizedHash:r.normalized_hash,parserVersion:r.parser_version,
  tokenizer:r.tokenizer,chunkCount:r.chunk_count});
const docView=(r:DocumentRow)=>({documentId:r.document_id,kbId:r.kb_id,title:r.title,
  latestVersion:r.latest_version,activeVersion:r.active_version});

export class KnowledgeDocuments{
  constructor(private readonly pool:Pool,private readonly files:KnowledgeFiles,private readonly parse:ParseInWorker,private readonly timedGrants=false){}
  private async tx<T>(work:(c:PoolConnection)=>Promise<T>){
    const c=await this.pool.getConnection();
    try{await c.beginTransaction();const out=await work(c);await c.commit();return out;}
    catch(e){await c.rollback();throw e;}finally{c.release();}
  }
  private async library(db:Pool|PoolConnection,p:Principal,kbId:string){
    const [r]=await db.execute<RowDataPacket[]>(`SELECT tenant_id,owner_id,status FROM knowledge_libraries WHERE kb_id=?`,[kbId]);
    if(!r[0]||r[0].tenant_id!==p.tenantId||r[0].status!=='ACTIVE')throw notFound();
    authorize(p,['knowledge.manage'],{tenantId:p.tenantId,ownerId:r[0].owner_id,kbId});
    return r[0];
  }
  private async document(db:Pool|PoolConnection,id:string,lock=false){
    const [r]=await db.execute<DocumentRow[]>('SELECT * FROM knowledge_documents WHERE document_id=?'+(lock?' FOR UPDATE':''),[id]);
    return r[0];
  }
  private async version(db:Pool|PoolConnection,id:string){
    const [r]=await db.execute<VersionRow[]>('SELECT * FROM knowledge_document_versions WHERE version_id=?',[id]);
    return r[0];
  }
  private async access(db:Pool|PoolConnection,userId:string,tenantId:string,kbId:string,lock=false){
    const [rows]=await db.execute<RowDataPacket[]>(`SELECT g.scope_type,g.scope_id,k.owner_id FROM users u JOIN knowledge_libraries k
      ON k.tenant_id=u.tenant_id AND k.kb_id=? AND k.status='ACTIVE' JOIN role_grants g ON g.user_id=u.user_id
      AND g.permission_code='knowledge.manage' AND g.revoked_at IS NULL${grantDeadline('g',this.timedGrants)}
      WHERE u.user_id=? AND u.tenant_id=? AND u.enabled=1${lock?' FOR SHARE':''}`,[kbId,userId,tenantId]);
    if(!rows.some(g=>tenantId==='SYSTEM'?g.scope_type==='SYSTEM':g.scope_type==='TENANT'||
      g.scope_type==='SELF'&&g.owner_id===userId||g.scope_type==='ASSIGNED_KBS'&&String(g.scope_id).split(',').includes(kbId)))throw revoked();
  }
  async create(p:Principal,input:Start,revision?:{documentId:string;expectedVersion:number}){
    const title=input.title.trim();
    if(![input.commandId,input.kbId,input.fileId].every(isUuid)||!title||title.length>200||/[\x00-\x1f\x7f]/u.test(title))
      throw new DomainError('DOCUMENT_INVALID','文档参数无效',422);
    await this.library(this.pool,p,input.kbId);
    return this.tx(async c=>{
      const [users]=await c.execute<RowDataPacket[]>('SELECT enabled FROM users WHERE user_id=? AND tenant_id=? FOR UPDATE',[p.userId,p.tenantId]);
      if(!users[0]?.enabled)throw notFound();
      const current=revision?await this.document(c,revision.documentId,true):undefined;
      await this.access(c,p.userId,p.tenantId,input.kbId,true);
      const [replays]=await c.execute<VersionRow[]>(`SELECT * FROM knowledge_document_versions WHERE created_by=? AND command_id=?`,
        [p.userId,input.commandId]);
      if(replays[0]){
        const hit=replays[0],d=await this.document(c,hit.document_id);
        if(!d||d.kb_id!==input.kbId||d.tenant_id!==p.tenantId||d.title!==title||hit.file_id!==input.fileId||
          (revision?revision.documentId!==d.document_id||revision.expectedVersion+1!==hit.version_no:hit.version_no!==1))
          throw new DomainError('IDEMPOTENCY_CONFLICT','命令已用于其它文档',409);
        return {...docView(d),...versionView(hit)};
      }
      const [file]=await c.execute<RowDataPacket[]>(`SELECT status FROM knowledge_files WHERE file_id=? AND kb_id=? AND tenant_id=? FOR SHARE`,
        [input.fileId,input.kbId,p.tenantId]);
      if(file[0]?.status!=='AVAILABLE')throw new DomainError('DOCUMENT_FILE_UNAVAILABLE','只有同一知识库的可用文件可解析',409);
      const documentId=revision?.documentId??randomUUID(),versionId=randomUUID();
      let version=1;
      if(revision){
        const d=current;
        if(!d||d.tenant_id!==p.tenantId||d.kb_id!==input.kbId||d.status!=='ACTIVE')throw notFound();
        if(d.latest_version!==revision.expectedVersion||d.title!==title)
          throw new DomainError('DOCUMENT_VERSION_CONFLICT','文档版本已变化',409);
        version=d.latest_version+1;
        await c.execute('UPDATE knowledge_documents SET latest_version=? WHERE document_id=?',[version,documentId]);
      }else{
        await c.execute(`INSERT INTO knowledge_documents(document_id,kb_id,tenant_id,owner_id,title,latest_version)
          VALUES(?,?,?,?,?,1)`,[documentId,input.kbId,p.tenantId,p.userId,title]);
      }
      await c.execute(`INSERT INTO knowledge_document_versions(version_id,document_id,version_no,file_id,created_by,command_id,state,parse_status,next_check_at)
        VALUES(?,?,?,?,?,?,'DRAFT','PENDING',UTC_TIMESTAMP(3))`,[versionId,documentId,version,input.fileId,p.userId,input.commandId]);
      await c.execute(`INSERT INTO event_outbox(outbox_id,aggregate_type,aggregate_id,event_type,payload_json,status,available_at)
        VALUES(?,'KNOWLEDGE',?,'document.parse.queued',?,'PENDING',UTC_TIMESTAMP(3))`,
        [randomUUID(),documentId,JSON.stringify({versionId,version})]);
      return {...docView((await this.document(c,documentId))!),...versionView((await this.version(c,versionId))!)};
    });
  }
  async list(p:Principal,kbId:string){
    await this.library(this.pool,p,kbId);
    const [r]=await this.pool.execute<(DocumentRow&VersionRow)[]>(`SELECT d.*,v.version_id,v.version_no,v.file_id,v.state,
      v.parse_status,v.error_code,v.normalized_hash,v.parser_version,v.tokenizer,v.chunk_count FROM knowledge_documents d
      JOIN knowledge_document_versions v ON v.document_id=d.document_id AND v.version_no=d.latest_version
      WHERE d.kb_id=? AND d.tenant_id=? AND d.status='ACTIVE' ORDER BY d.created_at DESC LIMIT 100`,[kbId,p.tenantId]);
    return r.map(d=>({...docView(d),...versionView(d)}));
  }
  async preview(p:Principal,versionId:string,after:number){
    const v=await this.version(this.pool,versionId);
    if(!v)throw notFound();
    const d=await this.document(this.pool,v.document_id);
    if(!d||d.tenant_id!==p.tenantId||d.status!=='ACTIVE')throw notFound();
    await this.library(this.pool,p,d.kb_id);
    const [r]=await this.pool.execute<RowDataPacket[]>(`SELECT ch.ordinal,ch.chunk_id,ch.content_hash,ch.token_count,ch.text_body,ch.title_path,ch.locators
      FROM knowledge_chunks ch JOIN knowledge_document_versions v ON v.version_id=ch.version_id
      JOIN knowledge_documents d ON d.document_id=v.document_id AND d.status='ACTIVE'
      JOIN knowledge_libraries k ON k.kb_id=d.kb_id AND k.status='ACTIVE' AND k.tenant_id=d.tenant_id
      JOIN users u ON u.user_id=? AND u.tenant_id=k.tenant_id AND u.enabled=1
      WHERE ch.version_id=? AND k.tenant_id=? AND ch.ordinal>? AND EXISTS(SELECT 1 FROM role_grants g WHERE g.user_id=u.user_id
        AND g.permission_code='knowledge.manage' AND g.revoked_at IS NULL${grantDeadline('g',this.timedGrants)} AND
        ((k.tenant_id='SYSTEM' AND g.scope_type='SYSTEM') OR (k.tenant_id<>'SYSTEM' AND
          ((g.scope_type='TENANT' AND g.scope_id=k.tenant_id) OR (g.scope_type='SELF' AND g.scope_id=u.user_id AND k.owner_id=u.user_id) OR
           (g.scope_type='ASSIGNED_KBS' AND FIND_IN_SET(k.kb_id,g.scope_id)>0)))))
      ORDER BY ch.ordinal LIMIT 20`,[p.userId,versionId,p.tenantId,after]);
    return {...docView(d),...versionView(v),chunks:r.map(c=>({ordinal:c.ordinal,chunkId:c.chunk_id,
      contentHash:c.content_hash,tokenCount:c.token_count,text:c.text_body,titlePath:value(c.title_path),locators:value(c.locators)}))};
  }
  private async claim():Promise<Job|undefined>{
    return this.tx(async c=>{
      const [rows]=await c.query<VersionRow[]>(`SELECT version_id,attempts FROM knowledge_document_versions v WHERE
        ((parse_status='PENDING' AND next_check_at<=UTC_TIMESTAMP(3)) OR (parse_status='RUNNING' AND lease_until<=UTC_TIMESTAMP(3))) AND
        EXISTS(SELECT 1 FROM knowledge_documents d JOIN knowledge_libraries k ON k.kb_id=d.kb_id AND k.tenant_id=d.tenant_id
          WHERE d.document_id=v.document_id AND d.status='ACTIVE' AND k.status='ACTIVE')
        ORDER BY next_check_at,version_id LIMIT 1 FOR UPDATE SKIP LOCKED`);
      const row=rows[0];if(!row)return;
      const token=randomUUID();
      await c.execute(`UPDATE knowledge_document_versions SET parse_status='RUNNING',attempts=attempts+1,lease_token=?,
        lease_until=DATE_ADD(UTC_TIMESTAMP(3),INTERVAL 100 SECOND) WHERE version_id=?`,[token,row.version_id]);
      return {id:row.version_id,token,attempt:row.attempts+1};
    });
  }
  async runOne(signal:AbortSignal){
    signal.throwIfAborted();
    const job=await this.claim();
    if(!job)return false;
    try{
      if(job.attempt>5)throw new DomainError('DOCUMENT_PARSER_RETRY_LIMIT','解析重试次数已达上限',422);
      const v=(await this.version(this.pool,job.id))!,d=await this.document(this.pool,v.document_id);
      if(!d||d.status!=='ACTIVE')throw revoked();
      await this.access(this.pool,v.created_by,d.tenant_id,d.kb_id);
      const {source,...header}=await this.files.openAvailable(v.file_id,d.kb_id,d.tenant_id);
      let parsed:ParsedKnowledge;
      try{parsed=await this.parse(source,{...header,versionId:job.id},signal);}finally{source.destroy();}
      signal.throwIfAborted();
      await this.finish(job,parsed);
    }catch(error){
      if(signal.aborted)return true;
      const [scope]=await this.pool.execute<RowDataPacket[]>(`SELECT k.status FROM knowledge_document_versions v JOIN knowledge_documents d
        ON d.document_id=v.document_id JOIN knowledge_libraries k ON k.kb_id=d.kb_id WHERE v.version_id=?`,[job.id]);
      const paused=scope[0]?.status==='DISABLED';
      const permanent=error instanceof DomainError&&error.statusCode===422;
      const code=error instanceof DomainError&&/^DOCUMENT_[A-Z_0-9]{1,55}$|^NEEDS_OCR$/.test(error.code)?error.code:'DOCUMENT_PARSER_RETRY';
      const state=paused?'PENDING':code==='NEEDS_OCR'?'NEEDS_OCR':permanent||job.attempt>=5?'FAILED':'PENDING';
      await this.pool.execute(`UPDATE knowledge_document_versions SET parse_status=?,error_code=?,lease_token=NULL,lease_until=NULL,
        attempts=attempts-?,next_check_at=DATE_ADD(UTC_TIMESTAMP(3),INTERVAL ? SECOND) WHERE version_id=? AND lease_token=? AND lease_until>UTC_TIMESTAMP(3)`,
        [state,paused?'KNOWLEDGE_DISABLED':code,paused?1:0,Math.min(120,2**job.attempt),job.id,job.token]);
    }
    return true;
  }
  private async finish(job:Job,result:ParsedKnowledge){
    await this.tx(async c=>{
      const initial=await this.version(c,job.id);
      const d=initial?await this.document(c,initial.document_id,true):undefined;
      if(!d||d.status!=='ACTIVE')throw revoked();
      const [locked]=await c.execute<VersionRow[]>(`SELECT * FROM knowledge_document_versions
        WHERE version_id=? AND parse_status='RUNNING' AND lease_token=? AND lease_until>UTC_TIMESTAMP(3) FOR UPDATE`,[job.id,job.token]);
      const v=locked[0];
      if(!v)throw busy();
      await this.access(c,v.created_by,d.tenant_id,d.kb_id,true);
      const [r]=await c.execute<RowDataPacket[]>(`SELECT status FROM knowledge_files WHERE file_id=? AND tenant_id=? AND kb_id=? FOR SHARE`,
        [v.file_id,d.tenant_id,d.kb_id]);
      if(r[0]?.status!=='AVAILABLE')throw revoked();
      for(let i=0;i<result.chunks.length;i+=32)await c.query(`INSERT INTO knowledge_chunks
        (version_id,ordinal,chunk_id,content_hash,token_count,text_body,title_path,locators) VALUES ?`,
        [result.chunks.slice(i,i+32).map(p=>[job.id,p.ordinal,p.chunkId,p.contentHash,p.tokenCount,p.text,
          JSON.stringify(p.titlePath),JSON.stringify(p.locators)])]);
      const [write]=await c.execute<ResultSetHeader>(`UPDATE knowledge_document_versions SET parse_status='PARSED',error_code=NULL,
        lease_token=NULL,lease_until=NULL,normalized_hash=?,parser_version=?,tokenizer=?,chunk_count=?
        WHERE version_id=? AND lease_token=? AND lease_until>UTC_TIMESTAMP(3)`,
        [result.normalizedHash,result.parserVersion,result.tokenizer,result.chunks.length,job.id,job.token]);
      if(write.affectedRows!==1)throw busy();
    });
  }
}
