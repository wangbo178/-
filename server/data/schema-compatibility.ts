import type {Pool,RowDataPacket} from 'mysql2/promise';
import {DomainError} from '../../contracts/errors.js';

// Set by the application release. Widen only after verifying compatibility.
export const supportedSchema={minimum:6,maximum:29} as const;

export async function assertSchemaCompatible(pool:Pool):Promise<number>{
  try{
    const [rows]=await pool.query<RowDataPacket[]>(`SELECT schema_version,
      EXISTS(SELECT 1 FROM schema_migrations WHERE version=schema_control.schema_version AND status='SUCCEEDED') AS recorded,
      EXISTS(SELECT 1 FROM schema_migrations WHERE status<>'SUCCEEDED' OR version>schema_control.schema_version) AS incomplete
      FROM schema_control WHERE control_id=1`);
    const row=rows[0];
    const version=Number(row?.schema_version);
    if(rows.length===1&&Number.isSafeInteger(version)&&version>=supportedSchema.minimum&&
      version<=supportedSchema.maximum&&Number(row?.recorded)===1&&Number(row?.incomplete)===0)return version;
  }catch(error){
    if((error as {code?:string}).code!=='ER_NO_SUCH_TABLE')throw error;
  }
  throw new DomainError('SCHEMA_INCOMPATIBLE','数据库版本不兼容或迁移尚未完成',503);
}
