import {randomUUID} from 'node:crypto';
import type {Pool,PoolConnection,RowDataPacket} from 'mysql2/promise';
import {DomainError} from '../../contracts/errors.js';
import {defaultDesktopPreferences,privacyHideActions,privacyShortcuts,type DesktopPreferences,
  type DesktopPreferencesInput} from '../../contracts/desktop-preferences.js';
import type {Principal} from '../authz/permissions.js';

const key='desktop.privacy';
const unavailable=()=>new DomainError('UNAUTHENTICATED','登录已失效',401);

export class DesktopPreferencesStore{
  constructor(private readonly pool:Pool){}
  private async current(db:Pool|PoolConnection,p:Principal):Promise<DesktopPreferences>{
    if(!p.enabled)throw unavailable();
    const [rows]=await db.execute<RowDataPacket[]>(`SELECT r.value_json,r.revision_no FROM users u LEFT JOIN config_revisions r
      ON r.scope_type='USER' AND r.scope_id=u.user_id AND r.config_key=?
      WHERE u.user_id=? AND u.tenant_id=? AND u.enabled=1 ORDER BY r.revision_no DESC LIMIT 1`,[key,p.userId,p.tenantId]);
    if(!rows[0])throw unavailable();
    if(rows[0].revision_no===null)return {...defaultDesktopPreferences};
    const value=typeof rows[0].value_json==='string'?JSON.parse(rows[0].value_json):rows[0].value_json;
    if(!value||!privacyShortcuts.includes(value.shortcut)||!privacyHideActions.includes(value.onHide))
      throw new DomainError('DESKTOP_PREFERENCES_INVALID','桌面偏好配置不可用',503);
    return {shortcut:value.shortcut,onHide:value.onHide,version:Number(rows[0].revision_no)};
  }
  read(p:Principal){return this.current(this.pool,p);}
  async save(p:Principal,input:DesktopPreferencesInput):Promise<DesktopPreferences>{
    if(!privacyShortcuts.includes(input.shortcut)||!privacyHideActions.includes(input.onHide)||
      !Number.isInteger(input.expectedVersion)||input.expectedVersion<0||input.expectedVersion>=2_147_483_647)
      throw new DomainError('DESKTOP_PREFERENCES_INVALID','桌面偏好无效',400);
    const c=await this.pool.getConnection();
    try{
      await c.beginTransaction();
      const [users]=await c.execute<RowDataPacket[]>(`SELECT enabled FROM users WHERE user_id=? AND tenant_id=? FOR UPDATE`,
        [p.userId,p.tenantId]);
      if(!users[0]?.enabled)throw unavailable();
      const current=await this.current(c,p);
      const unchanged=input.shortcut===current.shortcut&&input.onHide===current.onHide;
      if(input.expectedVersion!==current.version&&!(unchanged&&input.expectedVersion+1===current.version))
        throw new DomainError('DESKTOP_PREFERENCES_CONFLICT','桌面偏好已更新，请重新读取',409);
      if(unchanged){await c.commit();return current;}
      const value={shortcut:input.shortcut,onHide:input.onHide};
      const version=current.version+1;
      await c.execute(`INSERT INTO config_revisions(revision_id,scope_type,scope_id,config_key,value_json,revision_no,status,created_by)
        VALUES(?,'USER',?,?,?,?, 'PUBLISHED',?)`,[randomUUID(),p.userId,key,JSON.stringify(value),version,p.userId]);
      await c.execute(`INSERT INTO audit_log(audit_id,actor_id,action_code,resource_type,resource_id,details_json)
        VALUES(?,?,'desktop.preferences.save','USER',?,?)`,[randomUUID(),p.userId,p.userId,JSON.stringify({key,version})]);
      await c.commit();
      return {...value,version};
    }catch(error){await c.rollback();throw error;}finally{c.release();}
  }
}
