import {randomUUID} from 'node:crypto';
import type {Pool,PoolConnection,RowDataPacket} from 'mysql2/promise';
import {DomainError} from '../../contracts/errors.js';
import {isUuid} from '../../contracts/meeting-events.js';
import type {Principal} from './permissions.js';
import {adminAccess} from '../../contracts/admin-access.js';
import {assertSystemAdminInTransaction,authorizeSystemAdmin} from './admin-guard.js';
import {grantDeadline} from './active-grants.js';

export type AuditQuery={before?:string;actorId?:string;action?:string;limit?:number};
const timestamp=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}$/;
const actionCode=/^[A-Za-z][A-Za-z0-9._:-]{0,127}$/;
const invalid=()=>new DomainError('AUDIT_FILTER_INVALID','审计筛选参数无效',400);
const cursor=(at:string,id:string)=>Buffer.from(at+':'+id).toString('base64url');
function decode(value:string){
  if(!/^[A-Za-z0-9_-]{1,100}$/.test(value))throw invalid();
  const decoded=Buffer.from(value,'base64url').toString('utf8');
  const at=decoded.slice(0,23),id=decoded.slice(24);
  if(decoded[23]!==':'||!timestamp.test(at)||!Number.isFinite(Date.parse(at+'Z'))||
    new Date(at+'Z').toISOString()!==at+'Z'||!isUuid(id)||cursor(at,id)!==value)throw invalid();
  return {at:at.replace('T',' '),id};
}
export class AdminAudit{
  constructor(private readonly pool:Pool,private readonly timedGrants=false){}
  async page(p:Principal,input:AuditQuery){
    authorizeSystemAdmin(p,'audit');
    return this.query(p,input,this.pool);
  }
  private async query(p:Principal,input:AuditQuery,db:Pool|PoolConnection,exporting=false){
    const {actorId,action,before,limit=30}=input;
    if(actorId!==undefined&&!isUuid(actorId)||action!==undefined&&!actionCode.test(action)||!Number.isInteger(limit)||limit<1||limit>50)throw invalid();
    const position=before!==undefined?decode(before):undefined;
    // Raw details can include resource names, source identifiers, or provider metadata.
    // This read-only page exposes only fixed audit envelope fields.
    const required=exporting?adminAccess.auditExport:adminAccess.audit;
    const [rows]=await db.execute<RowDataPacket[]>(`SELECT a.audit_id,a.actor_id,a.action_code,a.resource_type,
      DATE_FORMAT(a.created_at,'%Y-%m-%dT%H:%i:%s.') AS at_base,
      LPAD(FLOOR(MICROSECOND(a.created_at)/1000),3,'0') AS millis FROM audit_log a
      WHERE EXISTS(SELECT 1 FROM users u WHERE u.user_id=? AND u.enabled=1
        AND (SELECT COUNT(DISTINCT g.permission_code) FROM role_grants g WHERE g.user_id=u.user_id AND g.revoked_at IS NULL${grantDeadline('g',this.timedGrants)}
          AND g.scope_type='SYSTEM' AND g.scope_id='SYSTEM' AND g.permission_code IN (${required.map(()=>'?').join(',')}))=?)
      ${actorId?'AND a.actor_id=?':''} ${action?'AND a.action_code=?':''}
      ${position?'AND (a.created_at<? OR a.created_at=? AND a.audit_id<?)':''}
      ORDER BY a.created_at DESC,a.audit_id DESC LIMIT ?`,[p.userId,...required,required.length,...(actorId?[actorId]:[]),...(action?[action]:[]),
      ...(position?[position.at,position.at,position.id]:[]),limit+1]);
    const events=rows.slice(0,limit).map(r=>({auditId:String(r.audit_id),actorId:String(r.actor_id),
      action:String(r.action_code),resourceType:String(r.resource_type),createdAt:String(r.at_base)+String(r.millis)}));
    const last=events.at(-1);
    return {events,next:rows.length>limit&&last?cursor(last.createdAt,last.auditId):null};
  }
  async exportPage(p:Principal,input:AuditQuery){
    authorizeSystemAdmin(p,'auditExport');
    const db=await this.pool.getConnection();
    try{
      await db.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
      await db.beginTransaction();
      const currentAccess=()=>assertSystemAdminInTransaction(db,p.userId,'auditExport',this.timedGrants);
      await currentAccess();
      const result=await this.query(p,input,db,true);
      const exportId=randomUUID();
      await db.execute(`INSERT INTO audit_log(audit_id,actor_id,action_code,resource_type,resource_id,details_json)
        VALUES(?,?,'audit.export','AUDIT_EXPORT',?,?)`,[exportId,p.userId,exportId,JSON.stringify({count:result.events.length,
        action:input.action??null,actorId:input.actorId??null,continued:input.before!==undefined})]);
      await currentAccess();
      await db.commit();
      return result;
    }catch(error){await db.rollback();throw error;}
    finally{db.release();}
  }
}
