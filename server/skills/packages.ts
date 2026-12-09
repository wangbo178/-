import {createHash,randomUUID} from 'node:crypto';
import {addAbortSignal,type Readable} from 'node:stream';
import type {Pool,PoolConnection,RowDataPacket} from 'mysql2/promise';
import {DomainError} from '../../contracts/errors.js';
import {isUint64,isUuid} from '../../contracts/meeting-events.js';
import {maxSkillArchiveBytes,type SkillContext,type SkillDependency,type SkillIndex} from '../../contracts/skill-packages.js';
import {assertSystemAdminInTransaction,authorizeSystemAdmin} from '../authz/admin-guard.js';
import {authorize,type Principal} from '../authz/permissions.js';
import {verifyMeetingGrants} from '../data/meeting-writes.js';
import type {KnowledgeObjects} from '../knowledge/object-store.js';
import type {MalwareScanner} from '../knowledge/verify-file.js';
import {skillHash,skillId,skillVersion,validSkillPath} from './archive.js';
import {inspectSkillInWorker,type SkillArchiveInspector} from './archive-worker.js';

type Store=Pick<KnowledgeObjects,'id'|'put'|'read'>;
type Head=RowDataPacket&{skill_id:string;active_version:string|null;revision:string;access_revision:string;tenant_ids_json:string[]};
type Version=RowDataPacket&{skill_id:string;version:string;state:string;package_hash:string;archive_hash:string;
  index_json:SkillIndex;archive_size:number;object_store_id:string;object_key:string};
export type SkillSelection={id:string;packageSha256:string;references:string[]};
export type PinnedSkill={context:SkillContext;recheck(principal:Principal):Promise<void>};
const missing=()=>new DomainError('SKILL_NOT_FOUND','Skill 不存在或未授权',404);
const invalid=()=>new DomainError('SKILL_COMMAND_INVALID','Skill 操作参数无效');
const stale=()=>new DomainError('SKILL_VERSION_CONFLICT','Skill 版本或授权已变化，请刷新后重试',409);
const unavailable=()=>new DomainError('SKILL_STORAGE_UNAVAILABLE','Skill 私有存储暂不可用',503);
const corrupt=()=>new DomainError('SKILL_PACKAGE_CHANGED','Skill 包校验失败，无法读取',503);
const knownDep=(d:SkillDependency)=>JSON.stringify([d.name,d.version,d.sha256]);
const objectKey=(id:string,version:string,sha:string)=>`skills/packages/${id}/${version}/${sha}.zip`;
const parseJSON=<T>(v:T|string):T=>typeof v==='string'?JSON.parse(v) as T:v;
function allowedTenants(value:unknown):string[]{
  if(!Array.isArray(value)||value.length>32||new Set(value).size!==value.length||
    value.some(v=>typeof v!=='string'||!/^[A-Za-z0-9_-]{1,64}$/.test(v)||v.toUpperCase()==='SYSTEM'))throw invalid();
  return [...value].sort() as string[];
}

export class SkillPackages{
  private readonly dependencies:Set<string>;
  constructor(private readonly pool:Pool,private readonly locks:Pool,private readonly store:()=>Promise<Store>,private readonly scan:MalwareScanner,
    dependencies:readonly SkillDependency[]=[],private readonly inspect:SkillArchiveInspector=inspectSkillInWorker){this.dependencies=new Set(dependencies.map(knownDep));}
  private async tx<T>(fn:(db:PoolConnection)=>Promise<T>):Promise<T>{
    const db=await this.pool.getConnection();
    try{await db.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');await db.beginTransaction();const out=await fn(db);await db.commit();return out;}
    catch(error){try{await db.rollback();}catch{db.destroy();}throw error;}finally{db.release();}
  }
  private async withImportLock<T>(key:string,fn:()=>Promise<T>){
    const db=await this.locks.getConnection();const name='raccoon:skill:'+createHash('sha256').update(key).digest('hex').slice(0,44);
    let locked=false;
    try{const [rows]=await db.execute<RowDataPacket[]>('SELECT GET_LOCK(?,0) AS held',[name]);locked=Number(rows[0]?.held)===1;
      if(!locked)throw new DomainError('SKILL_IMPORT_BUSY','此版本正在导入',409);
      return await fn();
    }finally{if(locked)try{await db.execute('SELECT RELEASE_LOCK(?)',[name]);}catch{db.destroy();}db.release();}
  }
  private async audit(db:PoolConnection,actor:string,id:string,action:string,details:object){
    await db.execute(`INSERT INTO audit_log(audit_id,actor_id,action_code,resource_type,resource_id,details_json)
      VALUES(?,?,?,'SKILL',?,?)`,[randomUUID(),actor,'extension.skill.'+action,id,JSON.stringify(details)]);
  }
  private async storage(){try{return await this.store();}catch{throw unavailable();}}
  private checkDependency(dependencies:readonly SkillDependency[]){
    if(dependencies.some(d=>!this.dependencies.has(knownDep(d))))throw new DomainError('SKILL_DEPENDENCY_NOT_READY','Skill 依赖不在部署环境的离线锁定清单中',409);
  }
  private async version(db:Pool|PoolConnection,id:string,version:string,lock=false){
    const [rows]=await db.execute<Version[]>(`SELECT * FROM skill_package_versions WHERE skill_id=? AND version=?${lock?' FOR UPDATE':''}`,[id,version]);
    return rows[0];
  }
  private async head(db:Pool|PoolConnection,id:string,lock=false){
    const [rows]=await db.execute<Head[]>(`SELECT skill_id,active_version,tenant_ids_json,CAST(revision AS CHAR) AS revision,CAST(access_revision AS CHAR) AS access_revision
      FROM skill_packages WHERE skill_id=?${lock?' FOR UPDATE':''}`,[id]);
    return rows[0];
  }

  async import(p:Principal,bytes:Buffer,parent:AbortSignal){
    authorizeSystemAdmin(p,'skillsWrite');
    const signal=AbortSignal.any([parent,AbortSignal.timeout(45_000)]);
    const {index}=await this.inspect(bytes,signal),{id,version}=index.manifest;
    this.checkDependency(index.dependencies);
    return this.withImportLock(id,async()=>{
      const old=await this.version(this.pool,id,version);
      if(old?.package_hash!==undefined&&old.package_hash!==index.packageSha256)throw stale();
      if(old?.state==='INSTALLED')return this.tx(async db=>{
        await assertSystemAdminInTransaction(db,p.userId,'skillsWrite',true);
        return {id,version,state:old.state,packageSha256:index.packageSha256,replayed:true};
      });
      const store=await this.storage(),key=objectKey(id,version,index.archiveSha256);
      if(old&&(old.archive_hash!==index.archiveSha256||old.object_store_id!==store.id||old.object_key!==key))throw stale();
      if(await this.scan(bytes,signal)!=='clean')throw new DomainError('SKILL_MALWARE','Skill 包未通过安全扫描',422);
      signal.throwIfAborted();
      await this.tx(async db=>{
        await assertSystemAdminInTransaction(db,p.userId,'skillsWrite',true);
        await db.execute(`INSERT INTO skill_packages(skill_id,tenant_ids_json) VALUES(?,'[]') ON DUPLICATE KEY UPDATE skill_id=skill_id`,[id]);
        if(!old){
          const [[count]]=await db.execute<RowDataPacket[]>(`SELECT (SELECT COUNT(*) FROM skill_package_versions WHERE skill_id=?) AS n,
            (SELECT COUNT(*) FROM skill_packages) AS families`,[id]);
          if(Number(count?.n)>=40||Number(count?.families)>96)throw new DomainError('SKILL_VERSION_LIMIT','Skill 或保留版本数量已达上限',409);
          await db.execute(`INSERT INTO skill_package_versions(skill_id,version,package_hash,archive_hash,object_store_id,object_key,
            archive_size,index_json,state,created_by) VALUES(?,?,?,?,?,?,?,?,'STAGING',?)`,
            [id,version,index.packageSha256,index.archiveSha256,store.id,key,bytes.length,JSON.stringify(index),p.userId]);
        }
      });
      signal.throwIfAborted();
      try{await store.put(key,bytes);}catch{throw unavailable();}
      // A timeout after the put leaves a recoverable staged row; retry requires the original bytes.
      await this.readArchive(store,key,bytes.length,index.archiveSha256,signal).then(blob=>blob.fill(0));
      signal.throwIfAborted();
      return this.tx(async db=>{
        await assertSystemAdminInTransaction(db,p.userId,'skillsWrite',true);
        const row=await this.version(db,id,version,true);
        if(!row||row.state!=='STAGING'||row.archive_hash!==index.archiveSha256||row.object_store_id!==store.id)throw stale();
        await db.execute(`UPDATE skill_package_versions SET state='INSTALLED' WHERE skill_id=? AND version=?`,[id,version]);
        await this.audit(db,p.userId,id,'import',{version,packageSha256:index.packageSha256});
        return {id,version,state:'INSTALLED',packageSha256:index.packageSha256,replayed:false};
      });
    });
  }

  async adminList(p:Principal){
    authorizeSystemAdmin(p,'skills');
    return this.tx(async db=>{
      await assertSystemAdminInTransaction(db,p.userId,'skills',true);
      const [rows]=await db.execute<Head[]>(`SELECT skill_id,active_version,tenant_ids_json,CAST(revision AS CHAR) AS revision FROM skill_packages ORDER BY skill_id LIMIT 96`);
      return {skills:rows.map(row=>({id:row.skill_id,version:row.active_version,revision:row.revision,tenantIds:parseJSON(row.tenant_ids_json)}))};
    });
  }
  async adminVersions(p:Principal,id:string){
    if(!skillId.test(id))throw invalid();authorizeSystemAdmin(p,'skills');
    return this.tx(async db=>{
      await assertSystemAdminInTransaction(db,p.userId,'skills',true);
      const head=await this.head(db,id);if(!head)throw missing();
      const [rows]=await db.execute<Version[]>(`SELECT version,state,package_hash,index_json FROM skill_package_versions WHERE skill_id=?
        ORDER BY created_at DESC,version DESC LIMIT 40`,[id]);
      return {id,activeVersion:head.active_version,revision:head.revision,tenantIds:parseJSON(head.tenant_ids_json),versions:rows.map(row=>({
        version:row.version,state:row.state,packageSha256:row.package_hash,index:parseJSON(row.index_json)}))};
    });
  }
  async activate(p:Principal,id:string,version:string|null,expected:string,tenantIds:unknown,packageHash?:string){
    if(!skillId.test(id)||version!==null&&!skillVersion.test(version)||!isUint64(expected)||version!==null&&(!packageHash||!skillHash.test(packageHash)))throw invalid();
    const tenants=allowedTenants(tenantIds);
    if(version===null?tenants.length>0||packageHash!==undefined:!tenants.length)throw invalid();
    authorizeSystemAdmin(p,'skillsWrite');
    const snapshot=version===null?undefined:await this.version(this.pool,id,version);
    if(version!==null){
      if(!snapshot||snapshot.state!=='INSTALLED'||snapshot.package_hash!==packageHash)throw stale();
      const current=await this.head(this.pool,id);if(!current||current.revision!==expected)throw stale();
      await this.material(snapshot,AbortSignal.timeout(35_000));
    }
    return this.tx(async db=>{
      await assertSystemAdminInTransaction(db,p.userId,'skillsWrite',true);
      const head=await this.head(db,id,true);if(!head)throw missing();if(head.revision!==expected)throw stale();
      const row=version===null?undefined:await this.version(db,id,version,true);
      if(version!==null&&(!row||!snapshot||row.state!=='INSTALLED'||row.package_hash!==packageHash||row.archive_hash!==snapshot.archive_hash))throw stale();
      const sameTenants=JSON.stringify(parseJSON(head.tenant_ids_json))===JSON.stringify(tenants);
      if(head.active_version===version&&sameTenants)return {id,version,revision:expected,tenantIds:tenants};
      const revision=(BigInt(expected)+1n).toString();
      if(!isUint64(revision))throw stale();
      await db.execute(`UPDATE skill_packages SET active_version=?,tenant_ids_json=?,revision=?,access_revision=? WHERE skill_id=?`,
        [version,JSON.stringify(tenants),revision,sameTenants?head.access_revision:revision,id]);
      await this.audit(db,p.userId,id,'activate',{from:head.active_version,version,revision,tenants,packageSha256:packageHash??null});
      return {id,version,revision,tenantIds:tenants};
    });
  }

  private async readArchive(store:Store,key:string,size:number,sha:string,signal:AbortSignal){
    if(!Number.isInteger(size)||size<22||size>maxSkillArchiveBytes)throw corrupt();
    const bytes=Buffer.alloc(size);let offset=0,stream:Readable|undefined;
    try{
      try{stream=await store.read(key);}catch{throw unavailable();}
      for await(const chunk of addAbortSignal(signal,stream)){
        const b=Buffer.isBuffer(chunk)?chunk:Buffer.from(chunk);
        if(offset+b.length>size)throw corrupt();b.copy(bytes,offset);offset+=b.length;
      }
      if(offset!==size||createHash('sha256').update(bytes).digest('hex')!==sha)throw corrupt();
      return bytes;
    }catch(error){bytes.fill(0);if(signal.aborted)throw signal.reason;throw error instanceof DomainError?error:unavailable();}
    finally{stream?.destroy();}
  }
  private async material(v:Version,signal:AbortSignal,refs?:readonly string[]){
    const store=await this.storage();
    if(v.object_store_id!==store.id||v.object_key!==objectKey(v.skill_id,v.version,v.archive_hash))throw corrupt();
    const bytes=await this.readArchive(store,v.object_key,v.archive_size,v.archive_hash,signal);
    try{
      const verified=await this.inspect(bytes,signal,refs);
      if(verified.index.packageSha256!==v.package_hash)throw corrupt();this.checkDependency(verified.index.dependencies);
      return verified;
    }finally{bytes.fill(0);}
  }

  private async access(db:PoolConnection,p:Principal,meeting:string){
    if(!isUuid(meeting))throw invalid();
    const [rows]=await db.execute<RowDataPacket[]>('SELECT owner_id,tenant_id,status FROM meetings WHERE meeting_id=? FOR SHARE',[meeting]);
    const row=rows[0];if(!row||row.owner_id!==p.userId||row.tenant_id!==p.tenantId)throw missing();
    authorize(p,['meeting.read','extension.execute'],{tenantId:p.tenantId,ownerId:p.userId});
    await verifyMeetingGrants(db,p,['meeting.read','extension.execute'],true);
    if(row.status!=='ACTIVE')throw new DomainError('MEETING_NOT_ACTIVE','会议未运行',409);
  }
  async list(p:Principal,meeting:string,trigger?:string){
    if(trigger!==undefined&&(typeof trigger!=='string'||!trigger.trim()||trigger.length>48))throw invalid();
    return this.tx(async db=>{
      await this.access(db,p,meeting);
      const [rows]=await db.execute<Version[]>(`SELECT v.skill_id,v.version,v.package_hash,v.index_json FROM skill_packages h
        JOIN skill_package_versions v ON v.skill_id=h.skill_id AND v.version=h.active_version AND v.state='INSTALLED'
        WHERE JSON_CONTAINS(h.tenant_ids_json,JSON_QUOTE(?)) ORDER BY h.skill_id LIMIT 96`,[p.tenantId]);
      return {skills:rows.flatMap(v=>{
        const i=parseJSON(v.index_json),m=i.manifest;
        if(trigger!==undefined&&!m.triggers.some(t=>t.toLowerCase()===trigger.trim().toLowerCase()))return [];
        if(i.dependencies.some(d=>!this.dependencies.has(knownDep(d))))return [];
        return [{id:v.skill_id,version:v.version,packageSha256:v.package_hash,title:m.title,description:m.description,
          references:m.references,triggers:m.triggers,hasScript:!!m.entry}];
      })};
    });
  }
  async pin(p:Principal,meeting:string,selection:SkillSelection,parent:AbortSignal):Promise<PinnedSkill>{
    if(!selection||!skillId.test(selection.id)||!skillHash.test(selection.packageSha256)||!Array.isArray(selection.references)||
      selection.references.length>6||new Set(selection.references).size!==selection.references.length||!selection.references.every(validSkillPath))throw invalid();
    const id=selection.id,signal=AbortSignal.any([parent,AbortSignal.timeout(35_000)]);
    const {v,accessRevision}=await this.tx(async db=>{
      await this.access(db,p,meeting);const head=await this.head(db,id);
      if(!head?.active_version||!parseJSON(head.tenant_ids_json).includes(p.tenantId))throw missing();
      const row=await this.version(db,id,head.active_version);
      if(!row||row.state!=='INSTALLED'||row.package_hash!==selection.packageSha256)throw stale();
      return {v:row,accessRevision:head.access_revision};
    });
    const m=await this.material(v,signal,selection.references);
    const recheck=async(current:Principal)=>{
      if(current.userId!==p.userId||current.tenantId!==p.tenantId)throw missing();
      await this.tx(async db=>{
        await this.access(db,current,meeting);
        const head=await this.head(db,id);
        if(!head?.active_version||head.access_revision!==accessRevision||!parseJSON(head.tenant_ids_json).includes(current.tenantId))throw missing();
      });
    };
    await recheck(p);
    return {context:{skillId:id,version:v.version,packageSha256:v.package_hash,...m.selection!},recheck};
  }
}
