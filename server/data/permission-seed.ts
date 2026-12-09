import type {Pool,ResultSetHeader} from 'mysql2/promise';
import {permissionCatalog} from '../authz/permissions.js';

export async function seedPermissionCatalog(pool:Pool):Promise<number>{
  let inserted=0;
  for(const permission of permissionCatalog){
    const [result]=await pool.execute<ResultSetHeader>(`INSERT IGNORE INTO permission_catalog(permission_code,label,allowed_scopes_json)
      VALUES(?,?,?)`,[permission.code,permission.label,JSON.stringify(permission.scopes)]);
    inserted+=result.affectedRows;
  }
  return inserted;
}
