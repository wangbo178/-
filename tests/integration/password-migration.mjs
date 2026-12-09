import assert from 'node:assert/strict';
import {randomBytes,randomUUID,scryptSync} from 'node:crypto';
import mysql from 'mysql2/promise';
import {verify as argonVerify} from 'argon2';
import {createApp} from '../../server/api/app.ts';
import {AuthService} from '../../server/authz/auth-service.ts';
import {MysqlLoginRateLimiter} from '../../server/authz/mysql-login-rate-limiter.ts';
import {MigrationRunner} from '../../server/data/migration-runner.ts';
import {MysqlMigrationConnection} from '../../server/data/mysql-migration-connection.ts';
import {migrations} from '../../server/data/migrations.ts';

const port=Number(process.argv[2]);
if(!Number.isInteger(port)||port<1024||port>65535)throw new Error('Provide a disposable local MySQL port.');
const params={host:'127.0.0.1',port,user:'root'};
const database='raccoon_password_test_'+randomBytes(6).toString('hex'),root=await mysql.createConnection(params);
let created=false,a,b,left,right;
const makeLegacy=password=>{
  const salt=randomBytes(16);
  return `scrypt$${salt.toString('hex')}$${scryptSync(password,salt,64).toString('hex')}`;
};
const pattern=/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/;
try{
  await root.query('CREATE DATABASE ??',[database]);created=true;
  a=mysql.createPool({...params,database,connectionLimit:6});b=mysql.createPool({...params,database,connectionLimit:6});
  const c=await a.getConnection();
  try{await new MigrationRunner(new MysqlMigrationConnection(c),database).apply(migrations.filter(m=>m.version<=24),true);}
  finally{c.release();}
  const serviceA=new AuthService(a,true,true),serviceB=new AuthService(b,true,true),tenant='password-test';
  const app=(pool,auth)=>createApp(async()=>true,auth,undefined,undefined,undefined,undefined,undefined,undefined,undefined,
    {limiter:new MysqlLoginRateLimiter(pool)});
  left=app(a,serviceA);right=app(b,serviceB);
  const createLegacy=async(email,password)=>{
    const userId=randomUUID(),old=makeLegacy(password);
    await a.execute('INSERT INTO users(user_id,email,password_hash,tenant_id) VALUES(?,?,?,?)',[userId,email,old,tenant]);
    return {userId,old,email};
  };
  const login=(app,email,password)=>app.inject({method:'POST',url:'/v1/auth/login',payload:{email,password}});
  const dbHash=async userId=>(await a.execute('SELECT password_hash FROM users WHERE user_id=?',[userId]))[0][0].password_hash;
  const audit=async userId=>(await a.execute(`SELECT details_json FROM audit_log WHERE action_code='auth.password.rehashed' AND resource_id=?`,[userId]))[0];
  const countSessions=async userId=>(await a.execute('SELECT COUNT(*) AS n FROM auth_sessions WHERE user_id=?',[userId]))[0][0].n;
  const password='桌面混合字符🔑-'+randomBytes(24).toString('hex'),fresh='fresh-password@raccoon.test';
  const freshId=await serviceA.createUser(fresh,password,tenant,randomUUID());
  assert.match(await dbHash(freshId),pattern);
  assert.equal(await argonVerify(await dbHash(freshId),password),true);
  assert.notEqual(await dbHash(freshId),await AuthService.passwordHash(password));

  const legacy=await createLegacy('legacy-password@raccoon.test',password);
  const unknown=await login(left,'missing@raccoon.test','wrong');
  assert.equal(unknown.statusCode,401);
  assert.deepEqual((await login(right,legacy.email,'wrong')).json(),unknown.json());
  assert.equal(await dbHash(legacy.userId),legacy.old);
  assert.equal(await countSessions(legacy.userId),0);
  const result=await Promise.all([login(left,legacy.email,password),login(right,legacy.email,password)]);
  assert.deepEqual(result.map(r=>r.statusCode),[200,200],result.map(r=>r.body).join('\n'));
  const next=await dbHash(legacy.userId);
  assert.match(next,pattern);
  assert.equal(await argonVerify(next,password),true);
  const records=await audit(legacy.userId);
  assert.deepEqual(records.map(x=>x.details_json),[{algorithm:'argon2id'}]);
  assert.equal(await serviceB.authenticate(result[0].json().accessToken).then(x=>x.userId),legacy.userId);
  assert.equal((await login(right,legacy.email,password)).statusCode,200);
  assert.equal(await dbHash(legacy.userId),next);

  const malformed=await createLegacy('malformed-password@raccoon.test',password);
  await a.execute('UPDATE users SET password_hash=? WHERE user_id=?',[next.replace('m=19456','m=19455'),malformed.userId]);
  assert.deepEqual((await login(right,malformed.email,password)).json(),unknown.json());
  assert.equal(await countSessions(malformed.userId),0);

  const collision=await createLegacy('changed-password@raccoon.test',password),replacement='changed-'+randomUUID();
  const replacementHash=await AuthService.passwordHash(replacement);
  let readPrevious;
  const firstRead=new Promise(resolve=>{readPrevious=resolve;});
  const wrapped={
    async execute(sql,values){
      const result=await b.execute(sql,values);
      if(sql.includes('WHERE email=?')&&values[0]===collision.email)readPrevious();
      return result;
    },
    getConnection:()=>b.getConnection()
  };
  const writing=await a.getConnection();
  try{
    await writing.beginTransaction();
    await writing.execute('SELECT 1 FROM users WHERE user_id=? FOR UPDATE',[collision.userId]);
    const pending=new AuthService(wrapped,true,true).login(collision.email,password).then(()=>null,error=>error.code);
    await firstRead;
    await writing.execute('UPDATE users SET password_hash=? WHERE user_id=?',[replacementHash,collision.userId]);
    await writing.commit();
    assert.equal(await pending,'INVALID_CREDENTIALS');
  }finally{await writing.rollback();writing.release();}
  assert.equal(await dbHash(collision.userId),replacementHash);
  assert.equal(await countSessions(collision.userId),0);
  assert.equal((await audit(collision.userId)).length,0);
  assert.equal((await login(left,collision.email,replacement)).statusCode,200);
  console.log('MySQL password migration: Argon2id creation, legacy verification, one atomic rehash, concurrent login and password-change fencing passed.');
}finally{
  try{await Promise.all([left?.close(),right?.close()]);await Promise.all([a?.end(),b?.end()]);}
  finally{try{if(created)await root.query('DROP DATABASE ??',[database]);}finally{await root.end();}}
}
