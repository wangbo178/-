import {createHash,randomBytes,randomUUID,timingSafeEqual} from 'node:crypto';
import type {Pool,PoolConnection,RowDataPacket} from 'mysql2/promise';
import {authorize,can,type Principal} from '../authz/permissions.js';
import {DomainError} from '../../contracts/errors.js';
import {isUuid} from '../../contracts/meeting-events.js';
import {knowledgePartBytes as partBytes,knowledgeTypes,maxKnowledgeFileBytes,uploadSeconds,type UploadIntent,
  type UploadedPart,type KnowledgeType} from '../../contracts/knowledge-files.js';
import type {KnowledgeObjects} from './object-store.js';
import type {FileVerifier} from './verify-file.js';
import {grantDeadline} from '../authz/active-grants.js';

const hash=(value:string|Buffer)=>createHash('sha256').update(value).digest();
const missing=()=>new DomainError('FILE_NOT_FOUND','文件或知识库不存在',404);
const unavailable=()=>new DomainError('KNOWLEDGE_STORAGE_UNAVAILABLE','知识库文件存储尚未启用',503);
const invalid=()=>new DomainError('FILE_INVALID','文件或分片参数无效',422);
const fileLimit=(size:number,part:number)=>Math.min(partBytes,size-(part-1)*partBytes);
const objectName=(tenant:string,id:string)=>`tenants/${hash(tenant).toString('hex')}/files/${id}/original`;
type FileRow=RowDataPacket&{file_id:string;kb_id:string;owner_id:string;tenant_id:string;file_name:string;size_bytes:number;
  sha256:string;mime:KnowledgeType;object_key:string;storage_id:string;status:string;upload_id:string|null;due:number;
  ticket_hash:Buffer|null;parts_json:unknown;expires_at:string;expired:number;ticket_valid:number;error_code:string|null;cleanup_status:string};
type Part=UploadedPart&{etag:string};
const parsedParts=(r:FileRow)=>(typeof r.parts_json==='string'?JSON.parse(r.parts_json):r.parts_json) as Part[];
const view=(r:FileRow)=>({fileId:r.file_id,kbId:r.kb_id,name:r.file_name,size:r.size_bytes,sha256:r.sha256,mime:r.mime,
  state:r.status,errorCode:r.error_code,cleanupState:r.cleanup_status,expiresAt:r.expires_at,
  partBytes,uploadedParts:parsedParts(r).filter(p=>p.etag).map(p=>p.number).sort((a,b)=>a-b)});
const projection=`*, DATE_FORMAT(expires_at,'%Y-%m-%dT%H:%i:%s.%fZ') AS expires_at,
  expires_at<=UTC_TIMESTAMP(3) AS expired, COALESCE(ticket_expires_at>UTC_TIMESTAMP(3),0) AS ticket_valid,
  next_check_at<=UTC_TIMESTAMP(3) AS due`;
const owned=(p:Principal,r:FileRow|undefined)=>{
  if(!p.enabled||!r||r.owner_id!==p.userId||r.tenant_id!==p.tenantId)throw missing();
  return r;
};

export class KnowledgeFiles{
  constructor(private readonly pool:Pool,private readonly locks:Pool,
    private readonly objects:()=>Promise<KnowledgeObjects>,private readonly verify:FileVerifier,private readonly timedGrants=false){}

  async createLibrary(p:Principal,name:string){
    name=name.trim();
    if(!name||name.length>120||/[\x00-\x1f\x7f]/u.test(name))throw invalid();
    authorize(p,['knowledge.manage'],{ownerId:p.userId,tenantId:p.tenantId});
    const c=await this.pool.getConnection();
    try{
      await c.beginTransaction();
      await this.account(c,p);
      const [grants]=await c.execute<RowDataPacket[]>(`SELECT scope_type,scope_id FROM role_grants g WHERE user_id=?
        AND permission_code='knowledge.manage' AND revoked_at IS NULL${grantDeadline('g',this.timedGrants)} FOR SHARE`,[p.userId]);
      if(!grants.some(g=>p.tenantId==='SYSTEM'?g.scope_type==='SYSTEM':['SELF','TENANT'].includes(g.scope_type)))
        throw new DomainError('PERMISSION_DENIED','没有知识库创建权限',403);
      const [existing]=await c.execute<RowDataPacket[]>(`SELECT COUNT(*) AS count FROM knowledge_libraries WHERE tenant_id=? AND owner_id=?
        AND status<>'DELETED'`,[p.tenantId,p.userId]);
      if(Number(existing[0]!.count)>=50)throw new DomainError('KNOWLEDGE_LIBRARY_LIMIT','知识库数量已达上限',409);
      const id=randomUUID();
      await c.execute('INSERT INTO knowledge_libraries(kb_id,tenant_id,owner_id,name) VALUES(?,?,?,?)',[id,p.tenantId,p.userId,name]);
      await c.commit();return {kbId:id,name};
    }catch(e){await c.rollback();throw e;}finally{c.release();}
  }
  async libraries(p:Principal){
    const hasTenant=can(p,'knowledge.manage',{tenantId:p.tenantId,ownerId:'other'});
    const ids=[...new Set(p.grants.filter(g=>g.permissionCode==='knowledge.manage'&&g.scope.type==='ASSIGNED_KBS')
      .flatMap(g=>g.scope.type==='ASSIGNED_KBS'?g.scope.kbIds.filter(isUuid):[]))].slice(0,100);
    const [rows]=await this.pool.query<RowDataPacket[]>(`SELECT kb_id,name,owner_id FROM knowledge_libraries WHERE tenant_id=? AND status='ACTIVE' AND
      (?=1 OR owner_id=? OR kb_id IN (?)) ORDER BY created_at DESC LIMIT 100`,[p.tenantId,Number(hasTenant),p.userId,ids.length?ids:[null]]);
    return rows.filter(r=>can(p,'knowledge.manage',{tenantId:p.tenantId,ownerId:r.owner_id,kbId:r.kb_id}))
      .map(r=>({kbId:r.kb_id,name:r.name}));
  }
  private async account(db:PoolConnection,p:Principal){
    const [users]=await db.execute<RowDataPacket[]>('SELECT enabled,tenant_id FROM users WHERE user_id=? FOR UPDATE',[p.userId]);
    if(!p.enabled||!users[0]?.enabled||users[0].tenant_id!==p.tenantId)throw missing();
  }
  private async library(db:Pool|PoolConnection,p:Principal,id:string,lock=false){
    const [rows]=await db.execute<RowDataPacket[]>('SELECT * FROM knowledge_libraries WHERE kb_id=?'+(lock?' FOR UPDATE':''),[id]);
    const kb=rows[0];
    if(!p.enabled||!kb||kb.tenant_id!==p.tenantId||kb.status!=='ACTIVE')throw missing();
    authorize(p,['knowledge.manage'],{tenantId:p.tenantId,ownerId:kb.owner_id,kbId:id});
    if(lock){
      const [grants]=await db.execute<RowDataPacket[]>(`SELECT scope_type,scope_id FROM role_grants g WHERE user_id=?
        AND permission_code='knowledge.manage' AND revoked_at IS NULL${grantDeadline('g',this.timedGrants)} FOR SHARE`,[p.userId]);
      if(!grants.some(g=>p.tenantId==='SYSTEM'?g.scope_type==='SYSTEM':
        g.scope_type==='TENANT'||g.scope_type==='SELF'&&kb.owner_id===p.userId||
        g.scope_type==='ASSIGNED_KBS'&&String(g.scope_id).split(',').includes(id)))
        throw new DomainError('PERMISSION_DENIED','知识库授权已撤销',403);
    }
    return kb;
  }
  private async read(db:Pool|PoolConnection,id:string){
    const [rows]=await db.execute<FileRow[]>(`SELECT ${projection} FROM knowledge_files WHERE file_id=?`,[id]);
    return rows[0];
  }
  async intent(p:Principal,input:UploadIntent){
    const {kbId,mime,sha256,size,commandId}=input,name=input.name.trim();
    if(!isUuid(commandId)||!isUuid(kbId)||!name||name.length>200||/[\x00-\x1f\x7f/\\]/u.test(name)||
      !knowledgeTypes.includes(mime)||!/^[a-f0-9]{64}$/.test(sha256)||!Number.isInteger(size)||size<1||size>maxKnowledgeFileBytes)
      throw invalid();
    await this.library(this.pool,p,kbId);
    const storage=await this.objects(),c=await this.pool.getConnection();
    try{
      await c.beginTransaction();
      await this.account(c,p);
      const kb=await this.library(c,p,kbId,true);
      const [replays]=await c.execute<FileRow[]>(`SELECT ${projection} FROM knowledge_files
        WHERE tenant_id=? AND owner_id=? AND command_id=?`,[p.tenantId,p.userId,commandId]);
      const replay=replays[0];
      if(replay){
        if(replay.kb_id!==kbId||replay.file_name!==name||replay.sha256!==sha256||replay.mime!==mime||replay.size_bytes!==size)
          throw new DomainError('IDEMPOTENCY_CONFLICT','上传命令已被其他文件使用',409);
        const result=await this.ticket(c,replay);
        await c.commit();return result;
      }
      if(!input.allowDuplicate){
        const [existing]=await c.execute<RowDataPacket[]>(`SELECT file_id FROM knowledge_files WHERE kb_id=? AND sha256=?
          AND status='AVAILABLE' LIMIT 1`,[kbId,sha256]);
        if(existing.length){await c.commit();return {duplicateFileId:String(existing[0]!.file_id)};}
      }
      const [usage]=await c.execute<RowDataPacket[]>(`SELECT COALESCE(SUM(size_bytes),0) AS used,COUNT(*) AS count FROM knowledge_files
        WHERE kb_id=? AND (status IN ('CREATED','UPLOADING','VERIFYING','AVAILABLE','DELETING') OR cleanup_status IN ('PENDING','RETRY'))`,[kbId]);
      if(BigInt(usage[0]!.used)+BigInt(size)>BigInt(kb.quota_bytes)||Number(usage[0]!.count)>=1000)
        throw new DomainError('KNOWLEDGE_STORAGE_QUOTA','知识库文件容量或数量不足',409);
      const id=randomUUID(),key=objectName(p.tenantId,id);
      await c.execute(`INSERT INTO knowledge_files(file_id,kb_id,tenant_id,owner_id,command_id,file_name,size_bytes,sha256,
        mime,storage_id,object_key,status,expires_at,parts_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,'CREATED',DATE_ADD(UTC_TIMESTAMP(3),INTERVAL 24 HOUR),'[]')`,
        [id,kbId,p.tenantId,p.userId,commandId,name,size,sha256,mime,storage.id,key]);
      const result=await this.ticket(c,(await this.read(c,id))!);
      await c.commit();return result;
    }catch(e){await c.rollback();throw e;}finally{c.release();}
  }
  private async ticket(db:PoolConnection,r:FileRow){
    if(r.expired||!['CREATED','UPLOADING'].includes(r.status))return view(r);
    const token=randomBytes(32).toString('base64url');
    await db.execute(`UPDATE knowledge_files SET ticket_hash=?,ticket_expires_at=LEAST(expires_at,
      DATE_ADD(UTC_TIMESTAMP(3),INTERVAL ? SECOND)) WHERE file_id=?`,[hash(token),uploadSeconds,r.file_id]);
    return {...view(r),uploadTicket:token,uploadSeconds};
  }
  async get(p:Principal,id:string){
    const r=await this.read(this.pool,id);
    if(!r||r.tenant_id!==p.tenantId||['DELETING','DELETED'].includes(r.status))throw missing();
    try{await this.library(this.pool,p,r.kb_id);}
    catch(error){if(error instanceof DomainError&&error.statusCode===403)throw missing();throw error;}
    return view(r);
  }
  async renew(p:Principal,id:string){
    return this.exclusive(id,async c=>{
      const r=owned(p,await this.read(c,id));
      await this.library(c,p,r.kb_id);
      return this.ticket(c,r);
    });
  }
  async list(p:Principal,kbId:string){
    await this.library(this.pool,p,kbId);
    const [rows]=await this.pool.execute<FileRow[]>(`SELECT ${projection} FROM knowledge_files WHERE kb_id=? AND tenant_id=? AND status NOT IN ('DELETING','DELETED')
      ORDER BY created_at DESC,file_id DESC LIMIT 100`,[kbId,p.tenantId]);
    return rows.map(view);
  }
  async openAvailable(id:string,kbId:string,tenantId:string){
    const r=await this.read(this.pool,id);
    if(!r||r.kb_id!==kbId||r.tenant_id!==tenantId||r.status!=='AVAILABLE')
      throw new DomainError('DOCUMENT_FILE_UNAVAILABLE','只有校验通过的文件可解析',422);
    const storage=await this.getStorage(r);
    return {source:await storage.read(r.object_key),size:r.size_bytes,sha256:r.sha256,mime:r.mime};
  }
  private async getStorage(r:FileRow){
    if(r.object_key!==objectName(r.tenant_id,r.file_id))throw unavailable();
    const storage=await this.objects();
    if(storage.id!==r.storage_id)throw unavailable();
    return storage;
  }
  private writable(r:FileRow,token:string){
    if(r.expired||!['CREATED','UPLOADING'].includes(r.status))throw new DomainError('UPLOAD_CLOSED','上传已关闭',409);
    if(!r.ticket_valid||!/^[A-Za-z0-9_-]{43}$/.test(token)||!r.ticket_hash||!timingSafeEqual(r.ticket_hash,hash(token)))
      throw new DomainError('UPLOAD_TICKET_INVALID','上传授权无效或已过期',403);
  }
  async preflight(p:Principal,id:string,part:number,token:string,length:number){
    const r=owned(p,await this.read(this.pool,id));
    await this.library(this.pool,p,r.kb_id);
    this.writable(r,token);
    if(!Number.isInteger(part)||part<1||fileLimit(r.size_bytes,part)<=0||length!==fileLimit(r.size_bytes,part))throw invalid();
  }
  private async exclusive<T>(id:string,run:(c:PoolConnection)=>Promise<T>){
    if(!isUuid(id))throw missing();
    const c=await this.locks.getConnection();
    const key='raccoon:file:'+id;
    try{
      const [rows]=await c.execute<RowDataPacket[]>('SELECT GET_LOCK(?,0) AS held',[key]);
      if(rows[0]?.held!==1)throw new DomainError('FILE_BUSY','文件正在处理中，请稍后重试',409);
      try{return await run(c);}
      finally{
        try{await c.execute('SELECT RELEASE_LOCK(?)',[key]);}
        catch{c.destroy();}
      }
    }finally{c.release();}
  }
  async put(p:Principal,id:string,number:number,token:string,body:Buffer){
    return this.exclusive(id,async c=>{
      const r=owned(p,await this.read(c,id));
      await this.library(c,p,r.kb_id);
      this.writable(r,token);
      if(!Number.isInteger(number)||number<1||body.length!==fileLimit(r.size_bytes,number)||body.length<1)throw invalid();
      const digest=hash(body).toString('hex'),parts=parsedParts(r),previous=parts.find(part=>part.number===number);
      if(previous?.sha256&&previous.sha256!==digest)throw new DomainError('UPLOAD_PART_CONFLICT','该分片已有不同内容',409);
      if(previous?.etag)return {part:number,sha256:digest};
      const storage=await this.getStorage(r);
      const entry=previous??{number,size:body.length,sha256:digest,etag:''};
      if(!previous)parts.push(entry);
      const [result]=await c.execute<import('mysql2/promise').ResultSetHeader>(`UPDATE knowledge_files SET status='UPLOADING',parts_json=?
        WHERE file_id=? AND status IN ('CREATED','UPLOADING')`,[JSON.stringify(parts),id]);
      if(result.affectedRows!==1)throw new DomainError('UPLOAD_CLOSED','上传已关闭',409);
      if(r.size_bytes<=partBytes){
        await storage.put(r.object_key,body);
        entry.etag='single';
      }else{
        const upload=r.upload_id??await storage.start(r.object_key);
        if(!r.upload_id)await c.execute('UPDATE knowledge_files SET upload_id=? WHERE file_id=?',[upload,id]);
        entry.etag=await storage.putPart(r.object_key,upload,number,body);
      }
      await c.execute('UPDATE knowledge_files SET parts_json=? WHERE file_id=?',[JSON.stringify(parts),id]);
      return {part:number,sha256:digest};
    });
  }
  async complete(p:Principal,id:string){
    return this.exclusive(id,async c=>{
      const r=owned(p,await this.read(c,id));
      await this.library(c,p,r.kb_id);
      if(!['CREATED','UPLOADING'].includes(r.status))return view(r);
      if(r.expired)throw new DomainError('UPLOAD_CLOSED','上传已过期',409);
      if(parsedParts(r).filter(part=>part.etag).length!==Math.ceil(r.size_bytes/partBytes))
        throw new DomainError('UPLOAD_INCOMPLETE','尚有分片未上传',409);
      await c.execute(`UPDATE knowledge_files SET status='VERIFYING',ticket_hash=NULL,ticket_expires_at=NULL,next_check_at=UTC_TIMESTAMP(3)
        WHERE file_id=? AND status IN ('CREATED','UPLOADING')`,[id]);
      return view((await this.read(c,id))!);
    });
  }
  async runOne(signal:AbortSignal):Promise<boolean>{
    signal.throwIfAborted();
    const [rows]=await this.pool.query<RowDataPacket[]>(`SELECT file_id FROM knowledge_files WHERE
      (status IN ('CREATED','UPLOADING') AND expires_at<=UTC_TIMESTAMP(3)) OR
      ((status='VERIFYING' AND EXISTS (SELECT 1 FROM knowledge_libraries k WHERE k.kb_id=knowledge_files.kb_id AND k.status='ACTIVE')
        OR cleanup_status IN ('PENDING','RETRY','VERIFY')) AND next_check_at<=UTC_TIMESTAMP(3))
      ORDER BY next_check_at,file_id LIMIT 12`);
    for(const candidate of rows){
      try{
        await this.exclusive(candidate.file_id,async c=>{
          const r=await this.read(c,candidate.file_id);
          if(!r)return;
          if(r.expired&&['CREATED','UPLOADING'].includes(r.status)){
            await c.execute(`UPDATE knowledge_files SET status='EXPIRED',cleanup_status='PENDING',ticket_hash=NULL,error_code='UPLOAD_EXPIRED'
              WHERE file_id=? AND status IN ('CREATED','UPLOADING')`,[r.file_id]);
            r.status='EXPIRED';r.cleanup_status='PENDING';
            r.due=1;
          }
          if(!r.due)return;
          if(['PENDING','RETRY','VERIFY'].includes(r.cleanup_status)){
            try{
              const storage=await this.getStorage(r);
              await storage.abortUploads(r.object_key);
              if(r.status==='DELETING')await storage.purge(r.object_key);
              else await storage.remove(r.object_key);
              if(await storage.size(r.object_key)!==null)throw unavailable();
              if(r.status==='DELETING'&&r.cleanup_status!=='VERIFY')
                await c.execute(`UPDATE knowledge_files SET cleanup_status='VERIFY',next_check_at=DATE_ADD(UTC_TIMESTAMP(3),INTERVAL 120 SECOND)
                  WHERE file_id=? AND status='DELETING'`,[r.file_id]);
              else await c.execute(`UPDATE knowledge_files SET cleanup_status='DONE',file_name=IF(status='DELETING','',file_name),
                sha256=IF(status='DELETING',REPEAT('0',64),sha256),size_bytes=IF(status='DELETING',0,size_bytes),
                upload_id=NULL,parts_json=JSON_ARRAY(),error_code=IF(status='DELETING',NULL,error_code),
                status=IF(status='DELETING','DELETED',status) WHERE file_id=? AND status=?`,[r.file_id,r.status]);
            }catch{
              await c.execute(`UPDATE knowledge_files SET cleanup_status='RETRY',next_check_at=DATE_ADD(UTC_TIMESTAMP(3),INTERVAL 60 SECOND)
                WHERE file_id=?`,[r.file_id]);
            }
          }else if(r.status==='VERIFYING')await this.verifyOne(c,r,signal);
        });
        return true;
      }catch(e){if(!(e instanceof DomainError&&e.code==='FILE_BUSY'))throw e;}
    }
    return false;
  }
  private async verifyOne(c:PoolConnection,r:FileRow,signal:AbortSignal){
    try{
      await this.checkUploader(c,r);
      const storage=await this.getStorage(r);
      let size=await storage.size(r.object_key);
      if(size===null&&r.upload_id){
        await storage.complete(r.object_key,r.upload_id,parsedParts(r).sort((a,b)=>a.number-b.number));
        size=await storage.size(r.object_key);
      }
      if(size===null)throw unavailable();
      if(size!==r.size_bytes)throw new DomainError('FILE_SIZE_MISMATCH','对象大小不符',422);
      await this.verify(await storage.read(r.object_key),{size,sha256:r.sha256,mime:r.mime},signal);
      signal.throwIfAborted();
      if(r.size_bytes>partBytes)await storage.abortUploads(r.object_key);
      signal.throwIfAborted();
      await c.beginTransaction();
      try{
        await this.checkUploader(c,r,true);
        await c.execute(`UPDATE knowledge_files SET status='AVAILABLE',error_code=NULL,upload_id=NULL WHERE file_id=? AND status='VERIFYING'`,[r.file_id]);
        await c.commit();
      }catch(error){await c.rollback();throw error;}
    }catch(error){
      if(signal.aborted)return;
      const [scope]=await c.execute<RowDataPacket[]>('SELECT status FROM knowledge_libraries WHERE kb_id=? AND tenant_id=?',[r.kb_id,r.tenant_id]);
      if(scope[0]?.status!=='ACTIVE')return;
      if(error instanceof DomainError&&error.statusCode===422){
        await c.execute(`UPDATE knowledge_files SET status='REJECTED',cleanup_status='PENDING',error_code=?,next_check_at=UTC_TIMESTAMP(3)
          WHERE file_id=? AND status='VERIFYING'`,[error.code,r.file_id]);
      }else{
        await c.execute(`UPDATE knowledge_files SET error_code=?,next_check_at=DATE_ADD(UTC_TIMESTAMP(3),INTERVAL 30 SECOND) WHERE file_id=? AND status='VERIFYING'`,
          [error instanceof DomainError&&error.code==='SCAN_UNAVAILABLE'?error.code:'FILE_VERIFICATION_RETRY',r.file_id]);
      }
    }
  }
  private async checkUploader(c:PoolConnection,r:FileRow,lock=false){
    const [result]=await c.execute<RowDataPacket[]>(`SELECT g.scope_type,g.scope_id,k.owner_id FROM knowledge_libraries k
      JOIN users u ON u.user_id=? AND u.tenant_id=k.tenant_id AND u.enabled=1
      JOIN role_grants g ON g.user_id=u.user_id AND g.permission_code='knowledge.manage' AND g.revoked_at IS NULL${grantDeadline('g',this.timedGrants)}
      WHERE k.kb_id=? AND k.tenant_id=? AND k.status='ACTIVE'${lock?' FOR SHARE':''}`,[r.owner_id,r.kb_id,r.tenant_id]);
    if(!result.some(g=>r.tenant_id==='SYSTEM'?g.scope_type==='SYSTEM':g.scope_type==='TENANT'||
      g.scope_type==='SELF'&&g.owner_id===r.owner_id||g.scope_type==='ASSIGNED_KBS'&&String(g.scope_id).split(',').includes(r.kb_id)))
      throw new DomainError('FILE_ACCESS_REVOKED','上传人的知识库授权已撤销',422);
  }
}
