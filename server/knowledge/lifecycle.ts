import {createHash,randomUUID} from 'node:crypto';
import type {Pool,PoolConnection,RowDataPacket} from 'mysql2/promise';
import {DomainError} from '../../contracts/errors.js';
import type {CleanupStatus,LibraryAction,MutationAck,MutationInput} from '../../contracts/knowledge-lifecycle.js';
import {isUint64,isUuid} from '../../contracts/meeting-events.js';
import type {Principal} from '../authz/permissions.js';
import {grantDeadline} from '../authz/active-grants.js';

export type Kind='LIBRARY'|'DOCUMENT';
type Library=RowDataPacket&{kb_id:string;tenant_id:string;owner_id:string;status:string};
type Doc=RowDataPacket&{document_id:string;kb_id:string;tenant_id:string;status:string;latest_version:number};
export type Tombstone=RowDataPacket&{cleanup_id:string;resource_kind:Kind;resource_id:string;tenant_id:string;kb_id:string;
  actor_id:string;status:string;phase:string;position_json:unknown;lease_token:string;failures:number;error_code:string|null};
const missing=()=>new DomainError('KNOWLEDGE_RESOURCE_NOT_FOUND','没有找到可管理的资源',404);
const conflict=()=>new DomainError('KNOWLEDGE_STATE_CONFLICT','知识库或文档状态已变化，请刷新',409);
const json=<T>(x:unknown):T=>typeof x==='string'?JSON.parse(x):x as T;
export async function lifecycleTx<T>(pool:Pool,work:(db:PoolConnection)=>Promise<T>){
  const db=await pool.getConnection();
  try{
    await db.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
    await db.beginTransaction();
    const value=await work(db);await db.commit();return value;
  }catch(error){await db.rollback();throw error;}finally{db.release();}
}
export async function lifecycleEvent(db:PoolConnection,kind:Kind,id:string,actor:string,event:string,payload:object){
  const value=JSON.stringify(payload);
  await db.execute(`INSERT INTO audit_log(audit_id,actor_id,action_code,resource_type,resource_id,details_json)
    VALUES(?,?,?,?,?,?)`,[randomUUID(),actor,event,kind,id,value]);
  await db.execute(`INSERT INTO event_outbox(outbox_id,aggregate_type,aggregate_id,event_type,payload_json,status,available_at)
    VALUES(?,'KNOWLEDGE',?,?,?,'PENDING',UTC_TIMESTAMP(3))`,[randomUUID(),id,event,value]);
}
export async function tombstone(db:PoolConnection,kind:Kind,id:string,kb:string,tenant:string,actor:string,cleanupId:string=randomUUID()){
  await db.execute(`INSERT INTO knowledge_tombstones(cleanup_id,resource_kind,resource_id,kb_id,tenant_id,actor_id,
    status,phase,position_json,next_at,deleted_at) VALUES(?,?,?,?,?,?,'PENDING',?,'{}',UTC_TIMESTAMP(3),UTC_TIMESTAMP(3))`,
    [cleanupId,kind,id,kb,tenant,actor,kind==='LIBRARY'?'DOCUMENTS':'VECTORS']);
  return cleanupId;
}
export async function revokeDocument(db:PoolConnection,id:string,kb:string,tenant:string,actor:string,parent?:string,replayId?:string){
  await db.execute(`UPDATE knowledge_documents SET status='DELETING',active_version=NULL WHERE document_id=?`,[id]);
  // Keep job and chunk identities until the worker verifies that both established and partial writes are gone.
  await db.execute(`UPDATE knowledge_document_versions SET parse_status='CANCELLED',state='DELETING',lease_token=NULL,lease_until=NULL
    WHERE document_id=?`,[id]);
  await db.execute(`UPDATE knowledge_index_jobs SET status='CANCELLED',lease_token=NULL,lease_until=NULL WHERE document_id=?`,[id]);
  const cleanupId=await tombstone(db,'DOCUMENT',id,kb,tenant,actor,replayId);
  await lifecycleEvent(db,'DOCUMENT',id,actor,'knowledge.document.delete',{kbId:kb,cleanupId,...(parent?{parent}:{} )});
  return cleanupId;
}
const manage=(timed:boolean)=>`EXISTS(SELECT 1 FROM role_grants g WHERE g.user_id=u.user_id AND g.revoked_at IS NULL${grantDeadline('g',timed)}
  AND g.permission_code='knowledge.manage' AND ((k.tenant_id='SYSTEM' AND g.scope_type='SYSTEM') OR
    (k.tenant_id<>'SYSTEM' AND ((g.scope_type='TENANT' AND g.scope_id=k.tenant_id) OR
      (g.scope_type='SELF' AND g.scope_id=u.user_id AND k.owner_id=u.user_id) OR
      (g.scope_type='ASSIGNED_KBS' AND FIND_IN_SET(k.kb_id,g.scope_id)>0)))))`;
const view=(t:Tombstone):CleanupStatus=>({cleanupId:t.cleanup_id,kind:t.resource_kind,resourceId:t.resource_id,kbId:t.kb_id,
  status:t.status,phase:t.phase,errorCode:t.error_code});

export class KnowledgeLifecycle{
  constructor(private readonly pool:Pool,private readonly timedGrants=false){}
  private async account(db:PoolConnection,p:Principal){
    const [r]=await db.execute<RowDataPacket[]>('SELECT enabled FROM users WHERE user_id=? AND tenant_id=? FOR UPDATE',[p.userId,p.tenantId]);
    if(!p.enabled||!r[0]?.enabled)throw missing();
  }
  private async library(db:PoolConnection,p:Principal,kb:string){
    const [r]=await db.execute<Library[]>('SELECT * FROM knowledge_libraries WHERE kb_id=? AND tenant_id=? FOR UPDATE',[kb,p.tenantId]);
    const k=r[0];if(!k)throw missing();
    const [g]=await db.execute<RowDataPacket[]>(`SELECT scope_type,scope_id FROM role_grants g WHERE user_id=?
      AND permission_code='knowledge.manage' AND revoked_at IS NULL${grantDeadline('g',this.timedGrants)} FOR SHARE`,[p.userId]);
    if(!g.some(x=>k.tenant_id==='SYSTEM'?x.scope_type==='SYSTEM':
      x.scope_type==='TENANT'&&x.scope_id===k.tenant_id||x.scope_type==='SELF'&&x.scope_id===p.userId&&k.owner_id===p.userId||
      x.scope_type==='ASSIGNED_KBS'&&String(x.scope_id).split(',').includes(kb)))throw missing();
    return k;
  }
  async libraries(p:Principal){
    if(!p.enabled)return [];
    const [r]=await this.pool.execute<RowDataPacket[]>(`SELECT k.kb_id,k.name,k.status,CAST(COALESCE(c.row_version,1) AS CHAR) row_version
      FROM knowledge_libraries k JOIN users u ON u.user_id=? AND u.tenant_id=k.tenant_id AND u.enabled=1
      LEFT JOIN knowledge_library_control c ON c.kb_id=k.kb_id
      WHERE k.tenant_id=? AND k.status<>'DELETED' AND ${manage(this.timedGrants)} ORDER BY k.created_at DESC,k.kb_id LIMIT 100`,[p.userId,p.tenantId]);
    return r.map(k=>({kbId:k.kb_id,name:k.name,state:k.status,rowVersion:k.row_version}));
  }
  async mutate(p:Principal,kind:Kind,id:string,action:LibraryAction,input:MutationInput):Promise<MutationAck>{
    if(!isUuid(id)||!isUuid(input.commandId)||!isUint64(input.expectedVersion)||input.expectedVersion==='0'||
      !['disable','resume','delete'].includes(action)||kind==='DOCUMENT'&&action!=='delete')
      throw new DomainError('KNOWLEDGE_COMMAND_INVALID','知识库操作参数无效',400);
    const hash=createHash('sha256').update(JSON.stringify([p.tenantId,kind,id,action,input.expectedVersion])).digest('hex');
    return lifecycleTx(this.pool,async db=>{
      await this.account(db,p);
      let d:Doc|undefined;
      if(kind==='DOCUMENT'){
        const [rows]=await db.execute<Doc[]>(`SELECT * FROM knowledge_documents WHERE document_id=? AND tenant_id=? FOR UPDATE`,[id,p.tenantId]);
        d=rows[0];if(!d)throw missing();
      }
      const k=await this.library(db,p,d?.kb_id??id);
      const [seen]=await db.execute<RowDataPacket[]>(`SELECT request_hash,receipt FROM knowledge_lifecycle_commands
        WHERE actor_id=? AND command_id=?`,[p.userId,input.commandId]);
      if(seen[0]){
        if(seen[0].request_hash!==hash)throw new DomainError('IDEMPOTENCY_CONFLICT','命令已用于其它知识库操作',409);
        return json<MutationAck>(seen[0].receipt);
      }
      const ack:MutationAck={resourceId:id,state:'DELETING',rowVersion:input.expectedVersion};
      if(d){
        if(d.status!=='ACTIVE'||!['ACTIVE','DISABLED'].includes(k.status)||String(d.latest_version)!==input.expectedVersion)throw conflict();
        ack.cleanupId=await revokeDocument(db,id,k.kb_id,p.tenantId,p.userId);
      }else{
        if(action==='disable'&&k.status!=='ACTIVE'||action==='resume'&&k.status!=='DISABLED'||
          action==='delete'&&!['ACTIVE','DISABLED'].includes(k.status))throw conflict();
        const [v]=await db.execute<RowDataPacket[]>('SELECT CAST(row_version AS CHAR) n FROM knowledge_library_control WHERE kb_id=?',[id]);
        const current=v[0]?.n??'1';
        if(current!==input.expectedVersion||current==='18446744073709551615')throw conflict();
        ack.rowVersion=(BigInt(current)+1n).toString();
        ack.state=action==='disable'?'DISABLED':action==='resume'?'ACTIVE':'DELETING';
        await db.execute(`INSERT INTO knowledge_library_control(kb_id,row_version) VALUES(?,?)
          ON DUPLICATE KEY UPDATE row_version=row_version+1`,[id,ack.rowVersion]);
        await db.execute('UPDATE knowledge_libraries SET status=? WHERE kb_id=?',[ack.state,id]);
        if(action==='delete')ack.cleanupId=await tombstone(db,kind,id,id,p.tenantId,p.userId);
        await lifecycleEvent(db,kind,id,p.userId,'knowledge.library.'+action,ack);
      }
      await db.execute('INSERT INTO knowledge_lifecycle_commands(actor_id,command_id,request_hash,receipt) VALUES(?,?,?,?)',
        [p.userId,input.commandId,hash,JSON.stringify(ack)]);
      return ack;
    });
  }
  async cleanup(p:Principal,kbId?:string){
    if(!p.enabled)return [];
    const [rows]=await this.pool.execute<Tombstone[]>(`SELECT t.* FROM knowledge_tombstones t
      JOIN knowledge_libraries k ON k.kb_id=t.kb_id AND k.tenant_id=t.tenant_id
      JOIN users u ON u.user_id=? AND u.tenant_id=k.tenant_id AND u.enabled=1
      WHERE t.tenant_id=? AND ${manage(this.timedGrants)}${kbId?' AND t.kb_id=?':''}
      ORDER BY (t.status='DONE'),t.deleted_at DESC,t.cleanup_id LIMIT 100`,[p.userId,p.tenantId,...(kbId?[kbId]:[])]);
    return rows.map(view);
  }
  async retry(p:Principal,id:string){
    return lifecycleTx(this.pool,async db=>{
      await this.account(db,p);
      const [found]=await db.execute<Tombstone[]>('SELECT * FROM knowledge_tombstones WHERE cleanup_id=? AND tenant_id=?',[id,p.tenantId]);
      const t=found[0];if(!t)throw missing();
      await this.library(db,p,t.kb_id);
      const [r]=await db.execute<Tombstone[]>('SELECT * FROM knowledge_tombstones WHERE cleanup_id=? FOR UPDATE',[id]);
      if(r[0]?.status!=='FAILED')throw conflict();
      await db.execute(`UPDATE knowledge_tombstones SET status='PENDING',error_code=NULL,failures=0,
        next_at=UTC_TIMESTAMP(3),lease_token=NULL,lease_until=NULL WHERE cleanup_id=?`,[id]);
      await lifecycleEvent(db,t.resource_kind,t.resource_id,p.userId,'knowledge.cleanup.retry',{cleanupId:id,kbId:t.kb_id});
      return view({...t,status:'PENDING',error_code:null});
    });
  }
}
