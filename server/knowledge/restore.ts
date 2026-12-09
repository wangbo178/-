import {createHash,timingSafeEqual} from 'node:crypto';
import type {Pool,RowDataPacket} from 'mysql2/promise';
import {DomainError} from '../../contracts/errors.js';
import {isUuid} from '../../contracts/meeting-events.js';
import {lifecycleEvent,lifecycleTx,revokeDocument,tombstone,type Kind,type Tombstone} from './lifecycle.js';

type Entry={kind:Kind;id:string;cleanupId:string;kbId:string;tenantId:string;actorId:string};
type Journal={format:1;source:string;entries:Entry[]};
const cap=100_000;
const identifier=/^[a-zA-Z0-9_-]{1,64}$/;
const digestPattern=/^[0-9a-f]{64}$/;
const invalid=()=>new DomainError('KNOWLEDGE_RESTORE_INVALID','墓碑恢复日志、范围或目标不匹配',422);
const digest=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');

async function schema(pool:Pool){
  const [rows]=await pool.query<RowDataPacket[]>('SELECT DATABASE() AS name');
  const value=rows[0]?.name;
  if(typeof value!=='string'||!identifier.test(value))throw invalid();
  return value;
}
export async function exportTombstones(pool:Pool){
  const source=await schema(pool);
  // One consistent SQL read of all retained tombstones avoids timestamp boundary gaps.
  const [rows]=await pool.query<Tombstone[]>(`SELECT resource_kind,resource_id,cleanup_id,kb_id,tenant_id,actor_id
    FROM knowledge_tombstones ORDER BY (resource_kind='LIBRARY') DESC,kb_id,resource_id LIMIT ${cap+1}`);
  if(rows.length>cap)throw invalid();
  const entries=rows.map(t=>({kind:t.resource_kind,id:t.resource_id,cleanupId:t.cleanup_id,kbId:t.kb_id,tenantId:t.tenant_id,actorId:t.actor_id}));
  const bytes=Buffer.from(JSON.stringify({format:1,source,entries} satisfies Journal)+'\n');
  return {bytes,digest:digest(bytes),entries:entries.length};
}
export async function requireTombstoneReplay(pool:Pool,expected:string){
  if(!digestPattern.test(expected))throw invalid();
  const [rows]=await pool.execute<RowDataPacket[]>('SELECT journal_digest FROM knowledge_restore_receipts WHERE journal_digest=?',[expected]);
  if(!rows.length)throw new DomainError('KNOWLEDGE_RESTORE_REQUIRED','上线前先重放知识库删除记录',503);
}
export async function replayTombstones(pool:Pool,bytes:Buffer,expected:string,targetName:string){
  if(!digestPattern.test(expected)||!timingSafeEqual(Buffer.from(expected),Buffer.from(digest(bytes))))throw invalid();
  let j:Journal;
  try{j=JSON.parse(bytes.toString('utf8'));}catch{throw invalid();}
  if(j?.format!==1||typeof j.source!=='string'||!identifier.test(j.source)||!Array.isArray(j.entries)||j.entries.length>cap||
    j.entries.some(t=>!t||!['LIBRARY','DOCUMENT'].includes(t.kind)||![t.id,t.cleanupId,t.kbId,t.actorId].every(isUuid)||
      t.kind==='LIBRARY'&&t.kbId!==t.id||typeof t.tenantId!=='string'||!identifier.test(t.tenantId)))throw invalid();
  if(j.source.toLowerCase()===targetName.toLowerCase()||await schema(pool)!==targetName||
    new Set(j.entries.map(t=>t.cleanupId)).size!==j.entries.length||
    new Set(j.entries.map(t=>t.kind+':'+t.id)).size!==j.entries.length)throw invalid();
  const ordered=[...j.entries].sort((a,b)=>a.kind===b.kind?0:a.kind==='LIBRARY'?-1:1);
  // A completed receipt means every individual transaction committed. A crash before it can be replayed.
  for(const t of ordered)await lifecycleTx(pool,async db=>{
    const [docs]=t.kind==='DOCUMENT'?await db.execute<RowDataPacket[]>('SELECT * FROM knowledge_documents WHERE document_id=? FOR UPDATE',[t.id]):[[]];
    const d=docs[0];
    const [libs]=await db.execute<RowDataPacket[]>('SELECT * FROM knowledge_libraries WHERE kb_id=? FOR UPDATE',[t.kbId]);
    const k=libs[0];
    if(d&&(d.kb_id!==t.kbId||d.tenant_id!==t.tenantId||!k)||k&&k.tenant_id!==t.tenantId)throw invalid();
    const [seen]=await db.execute<Tombstone[]>(`SELECT * FROM knowledge_tombstones
      WHERE (resource_kind=? AND resource_id=?) OR cleanup_id=? FOR UPDATE`,[t.kind,t.id,t.cleanupId]);
    const row=seen[0],resource=t.kind==='LIBRARY'?k:d;
    if(row){
      // A document may already have an equivalent tombstone from a library worker on the restored snapshot.
      if(seen.length!==1||row.resource_kind!==t.kind||row.resource_id!==t.id||row.kb_id!==t.kbId||row.tenant_id!==t.tenantId||
        resource&&!['DELETING','DELETED'].includes(resource.status)||resource?.status==='DELETED'&&row.status!=='DONE'||
        resource?.status==='DELETING'&&row.status==='DONE')throw invalid();
      return;
    }
    if(!resource||resource.status==='DELETED'){
      await tombstone(db,t.kind,t.id,t.kbId,t.tenantId,t.actorId,t.cleanupId);
      await db.execute(`UPDATE knowledge_tombstones SET status='DONE',phase='RESTORE_ABSENT',completed_at=UTC_TIMESTAMP(3)
        WHERE cleanup_id=?`,[t.cleanupId]);
    }else if(t.kind==='LIBRARY'){
      if(!['ACTIVE','DISABLED'].includes(resource.status))throw invalid();
      await db.execute("UPDATE knowledge_libraries SET status='DELETING' WHERE kb_id=?",[t.kbId]);
      await db.execute(`INSERT INTO knowledge_library_control(kb_id,row_version) VALUES(?,2)
        ON DUPLICATE KEY UPDATE row_version=row_version+1`,[t.kbId]);
      await tombstone(db,t.kind,t.id,t.kbId,t.tenantId,t.actorId,t.cleanupId);
    }else{
      if(resource.status!=='ACTIVE')throw invalid();
      await revokeDocument(db,t.id,t.kbId,t.tenantId,t.actorId,undefined,t.cleanupId);
    }
    await lifecycleEvent(db,t.kind,t.id,t.actorId,'knowledge.restore.replay',{kbId:t.kbId,cleanupId:t.cleanupId});
  });
  await pool.execute(`INSERT IGNORE INTO knowledge_restore_receipts(journal_digest,source_schema,entry_count,replayed_at)
    VALUES(?,?,?,UTC_TIMESTAMP(3))`,[expected,j.source,j.entries.length]);
  return j.entries.length;
}
