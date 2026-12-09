import type {PoolConnection,ResultSetHeader,RowDataPacket} from 'mysql2/promise';
import type {Migration,MigrationConnection} from './migration-runner.js';
import {DomainError} from '../../contracts/errors.js';

// 一个实例固定持有同一主写连接，禁止执行期间归还连接池。
export class MysqlMigrationConnection implements MigrationConnection {
  private tables=new Set<string>();
  constructor(private readonly connection:PoolConnection){}
  async bootstrap(createIfMissing=true):Promise<void>{
    if(createIfMissing){
      await this.connection.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version BIGINT PRIMARY KEY,name VARCHAR(128) NOT NULL,checksum CHAR(64) NOT NULL,
      status VARCHAR(40) NOT NULL,started_at DATETIME(3) NOT NULL,finished_at DATETIME(3) NULL) ENGINE=InnoDB`);
      await this.connection.query(`CREATE TABLE IF NOT EXISTS schema_migration_steps (
      version BIGINT NOT NULL,step_id VARCHAR(128) NOT NULL,recovered BOOLEAN NOT NULL,
      finished_at DATETIME(3) NOT NULL,PRIMARY KEY(version,step_id)) ENGINE=InnoDB`);
      await this.connection.query(`CREATE TABLE IF NOT EXISTS schema_control (
      control_id TINYINT UNSIGNED NOT NULL PRIMARY KEY,schema_version BIGINT NOT NULL DEFAULT 0,
      release_id CHAR(36) NULL,updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)) ENGINE=InnoDB`);
      await this.connection.query(`CREATE TABLE IF NOT EXISTS schema_migration_step_attempts (
      version BIGINT NOT NULL,step_id VARCHAR(128) NOT NULL,step_checksum CHAR(64) NOT NULL,
      started_at DATETIME(3) NOT NULL,PRIMARY KEY(version,step_id)) ENGINE=InnoDB`);
      await this.connection.query(`INSERT INTO schema_control(control_id,schema_version) VALUES(1,0)
        ON DUPLICATE KEY UPDATE control_id=control_id`);
    }
    const [rows]=await this.connection.query<RowDataPacket[]>(`SELECT TABLE_NAME AS name,ENGINE AS engine FROM information_schema.tables
      WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN ('schema_migrations','schema_migration_steps','schema_control','schema_migration_step_attempts')`);
    this.tables=new Set(rows.map(r=>String(r.name)));
    if(rows.some(r=>r.engine!=='InnoDB')||(this.tables.size>0&&
      ['schema_migrations','schema_migration_steps','schema_control'].some(table=>!this.tables.has(table))))
      throw new DomainError('MIGRATION_LEDGER_INVALID','迁移账本缺失或不支持事务');
  }
  async query(sql:string,params:(string|number|boolean|null)[]=[]){return this.connection.execute(sql,params);}
  async acquireLock(name:string,timeoutSeconds:number){
    const [rows]=await this.connection.execute<RowDataPacket[]>('SELECT GET_LOCK(?,?) AS acquired',[name,timeoutSeconds]);
    return rows[0]?.acquired===1;
  }
  async releaseLock(name:string){await this.connection.execute('SELECT RELEASE_LOCK(?)',[name]);}
  async history(){
    if(!this.tables.has('schema_migrations'))return [];
    const [rows]=await this.connection.query<RowDataPacket[]>('SELECT version,checksum,status FROM schema_migrations ORDER BY version');
    return rows.map(r=>({version:Number(r.version),checksum:String(r.checksum),status:String(r.status)}));
  }
  async started(m:Migration,checksum:string){await this.connection.execute(
    "INSERT INTO schema_migrations(version,name,checksum,status,started_at) VALUES(?,?,?,'RUNNING',UTC_TIMESTAMP(3))",[m.version,m.name,checksum]);}
  async stepHistory(version:number){
    if(!this.tables.has('schema_migration_steps'))return [];
    const [finished]=await this.connection.execute<RowDataPacket[]>(
      'SELECT step_id,recovered FROM schema_migration_steps WHERE version=?',[version]);
    const [attempts]=this.tables.has('schema_migration_step_attempts')?await this.connection.execute<RowDataPacket[]>(
      'SELECT step_id,step_checksum FROM schema_migration_step_attempts WHERE version=?',[version]):[[]];
    const receipts=new Map<string,{id:string;status:'STARTED'|'SUCCEEDED'|'RECOVERED';checksum:string|null}>();
    for(const row of attempts)receipts.set(row.step_id,{id:row.step_id,status:'STARTED',checksum:row.step_checksum});
    for(const row of finished)receipts.set(row.step_id,{id:row.step_id,status:row.recovered?'RECOVERED':'SUCCEEDED',
      checksum:receipts.get(row.step_id)?.checksum??null});
    return [...receipts.values()];
  }
  async stepStarted(version:number,stepId:string,checksum:string){
    await this.connection.execute(`INSERT INTO schema_migration_step_attempts(version,step_id,step_checksum,started_at)
      VALUES(?,?,?,UTC_TIMESTAMP(3)) ON DUPLICATE KEY UPDATE started_at=UTC_TIMESTAMP(3)`,[version,stepId,checksum]);
  }
  async stepCompleted(version:number,stepId:string,recovered:boolean){await this.connection.execute(
    'INSERT INTO schema_migration_steps(version,step_id,recovered,finished_at) VALUES(?,?,?,UTC_TIMESTAMP(3))',[version,stepId,recovered]);}
  async completed(version:number){
    await this.connection.beginTransaction();
    try{
      const [migration]=await this.connection.execute<ResultSetHeader>(`UPDATE schema_migrations
        SET status='SUCCEEDED',finished_at=UTC_TIMESTAMP(3) WHERE version=? AND status IN ('RUNNING','NEEDS_RECONCILIATION')`,[version]);
      const [control]=await this.connection.execute<ResultSetHeader>(
        'UPDATE schema_control SET schema_version=?,release_id=UUID() WHERE control_id=1 AND schema_version<?',[version,version]);
      if(migration.affectedRows!==1||control.affectedRows!==1)
        throw new DomainError('SCHEMA_CONTROL_MISMATCH','无法推进完整数据库版本');
      await this.connection.commit();
    }catch(error){try{await this.connection.rollback();}catch{/* preserve the original failure */}throw error;}
  }
  async controlVersion(){
    if(!this.tables.has('schema_control'))return 0;
    const [rows]=await this.connection.query<RowDataPacket[]>('SELECT schema_version FROM schema_control WHERE control_id=1');
    return rows.length===1?Number(rows[0]!.schema_version):null;
  }
  async failed(version:number){await this.connection.execute(`UPDATE schema_migrations SET status='NEEDS_RECONCILIATION'
    WHERE version=? AND status IN ('RUNNING','NEEDS_RECONCILIATION')`,[version]);}
  async tableStructure(table:string){
    const [tables]=await this.connection.execute<RowDataPacket[]>(`SELECT ENGINE AS engine,TABLE_COLLATION AS collation
      FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name=?`,[table]);
    if(!tables.length)return undefined;
    const [columns]=await this.connection.execute<RowDataPacket[]>(`SELECT COLUMN_NAME AS name,COLUMN_TYPE AS type,IS_NULLABLE AS nullable,
      COLUMN_DEFAULT AS defaultValue,EXTRA AS extra,CHARACTER_SET_NAME AS charset FROM information_schema.columns
      WHERE table_schema=DATABASE() AND table_name=?`,[table]);
    const [indexes]=await this.connection.execute<RowDataPacket[]>(`SELECT INDEX_NAME AS name,NON_UNIQUE AS nonUnique,
      COLUMN_NAME AS columnName,SUB_PART AS prefixLength,COLLATION AS direction,INDEX_TYPE AS indexType,IS_VISIBLE AS visible
      FROM information_schema.statistics WHERE table_schema=DATABASE() AND table_name=? ORDER BY INDEX_NAME,SEQ_IN_INDEX`,[table]);
    return {table:tables[0]!,columns,indexes};
  }
}
