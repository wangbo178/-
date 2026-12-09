import mysql from 'mysql2/promise';import {createHash} from 'node:crypto';
import {databaseConnection} from '../config/bootstrap.js';import {MysqlMigrationConnection} from './mysql-migration-connection.js';
import {MigrationRunner} from './migration-runner.js';import {migrations} from './migrations.js';import {DomainError} from '../../contracts/errors.js';

let pool:mysql.Pool|undefined;let connection:mysql.PoolConnection|undefined;
try{
  const args=process.argv.slice(2),maintenance=args.at(-1)==='--maintenance';
  if(maintenance)args.pop();
  const [mode,versionText,checksum,...extra]=args;
  const version=Number(versionText);
  if(extra.length||(mode==='--through'?maintenance||checksum!==undefined||!migrations.some(m=>m.version===version)||
    !/^[1-9]\d*$/.test(versionText??''):mode==='--reconcile'? !/^[1-9]\d*$/.test(versionText??'')||
    !Number.isSafeInteger(version)||!/^[0-9a-f]{64}$/.test(checksum??''):
    ![undefined,'--plan','--verify'].includes(mode)||versionText!==undefined||checksum!==undefined||
      maintenance&&mode!==undefined))
    throw new DomainError('INVALID_MIGRATION_MODE','用法：npm run db:reconcile -- <版本> <计划中的校验值>');
  // 独立迁移进程使用DB_*注入专用迁移身份；不在普通API中运行。
  const config=databaseConnection();pool=mysql.createPool({...config,connectionLimit:1});connection=await pool.getConnection();
  const db=new MysqlMigrationConnection(connection);
  const name='raccoon:migrate:'+createHash('sha256').update(config.database).digest('hex').slice(0,32);
  const runner=new MigrationRunner(db,name);
  if(mode==='--plan')process.stdout.write(JSON.stringify({status:'plan',items:await runner.plan(migrations)})+'\n');
  else if(mode==='--verify')process.stdout.write(JSON.stringify({status:'verified',...(await runner.verify(migrations))})+'\n');
  else if(mode==='--reconcile'){await runner.reconcile(migrations,version,checksum!,maintenance);
    process.stdout.write(JSON.stringify({status:'migration_reconciled',version})+'\n');}
  else if(mode==='--through'){await runner.apply(migrations.filter(m=>m.version<=version));
    process.stdout.write(JSON.stringify({status:'migration_complete',version})+'\n');}
  else if(mode===undefined){await runner.apply(migrations,maintenance);process.stdout.write(JSON.stringify({status:'migration_complete',version:migrations.at(-1)?.version})+'\n');}
}catch(e){process.stderr.write(JSON.stringify({code:e instanceof DomainError?e.code:'MIGRATION_FAILED'})+'\n');process.exitCode=1;}
finally{connection?.release();await pool?.end();}
