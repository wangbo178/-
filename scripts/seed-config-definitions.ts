import mysql from 'mysql2/promise';
import {databaseConnection} from '../server/config/bootstrap.js';
import {seedConfigDefinitions} from '../server/data/config-definitions.js';
let pool:mysql.Pool|undefined;
try{
  pool=mysql.createPool({...databaseConnection(),connectionLimit:1});
  const inserted=await seedConfigDefinitions(pool);
  process.stdout.write(JSON.stringify({status:'seeded',inserted})+'\n');
}catch{
  process.stderr.write(JSON.stringify({code:'CONFIG_DEFINITION_SEED_FAILED'})+'\n');process.exitCode=1;
}finally{await pool?.end();}
