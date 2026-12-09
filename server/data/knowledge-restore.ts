import {open} from 'node:fs/promises';
import mysql from 'mysql2/promise';
import {DomainError} from '../../contracts/errors.js';
import {databaseConnection} from '../config/bootstrap.js';
import {exportTombstones,replayTombstones} from '../knowledge/restore.js';
import {assertSchemaCompatible} from './schema-compatibility.js';

let pool:mysql.Pool|undefined;
try{
  const [mode,path,digest,target,...rest]=process.argv.slice(2);
  if(rest.length||!path||mode==='export'&&(digest!==undefined||target!==undefined)||
    mode==='replay'&&(!digest||!target)||mode!=='export'&&mode!=='replay')
    throw new DomainError('KNOWLEDGE_RESTORE_USAGE','用法：export <文件> 或 replay <文件> <期望摘要> <隔离库名>');
  pool=mysql.createPool({...databaseConnection(),connectionLimit:2});
  if(await assertSchemaCompatible(pool)<11)throw new DomainError('KNOWLEDGE_RESTORE_SCHEMA','恢复目标至少需要 v11');
  if(mode==='export'){
    const journal=await exportTombstones(pool);
    const f=await open(path,'wx',0o600);
    try{await f.writeFile(journal.bytes);await f.sync();}finally{await f.close();}
    process.stdout.write(JSON.stringify({status:'exported',digest:journal.digest,entries:journal.entries})+'\n');
  }else{
    const f=await open(path,'r');
    let bytes:Buffer;
    try{
      const stat=await f.stat();
      if(!stat.isFile()||stat.size>35_000_000)throw new DomainError('KNOWLEDGE_RESTORE_INVALID','墓碑恢复文件无效');
      bytes=await f.readFile();
    }finally{await f.close();}
    const entries=await replayTombstones(pool,bytes,digest!,target!);
    process.stdout.write(JSON.stringify({status:'replayed',entries})+'\n');
  }
}catch(e){process.stderr.write(JSON.stringify({code:e instanceof DomainError?e.code:'KNOWLEDGE_RESTORE_FAILED'})+'\n');process.exitCode=1;}
finally{await pool?.end();}
