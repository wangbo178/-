import mysql from 'mysql2/promise';
import {databaseConnection} from '../server/config/bootstrap.js';
import {seedPermissionCatalog} from '../server/data/permission-seed.js';
let pool:mysql.Pool|undefined;
try{pool=mysql.createPool({...databaseConnection(),connectionLimit:1});process.stdout.write(JSON.stringify({status:'seeded',inserted:await seedPermissionCatalog(pool)})+'\n');}
catch{process.stderr.write(JSON.stringify({code:'PERMISSION_CATALOG_SEED_FAILED'})+'\n');process.exitCode=1;}
finally{await pool?.end();}
