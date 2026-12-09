import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import mysql from 'mysql2/promise';
import {createApp} from '../../server/api/app.ts';
import {AuthService} from '../../server/authz/auth-service.ts';
import {loginBuckets,loginLimits} from '../../server/authz/login-rate-limiter.ts';
import {MysqlLoginRateLimiter} from '../../server/authz/mysql-login-rate-limiter.ts';
import {trustedLoginProxyIps} from '../../server/authz/login-client-ip.ts';
import {MigrationRunner} from '../../server/data/migration-runner.ts';
import {MysqlMigrationConnection} from '../../server/data/mysql-migration-connection.ts';
import {migrations} from '../../server/data/migrations.ts';
import {assertSchemaCompatible} from '../../server/data/schema-compatibility.ts';

const port=Number(process.argv[2]);
if(!Number.isInteger(port)||port<1024||port>65535)throw new Error('Provide a disposable local MySQL port.');
const params={host:'127.0.0.1',port,user:'root'};
const database='raccoon_login_limit_'+randomBytes(6).toString('hex'),root=await mysql.createConnection(params);
const pools=[],apps=[];
let created=false;
try{
  await root.query('CREATE DATABASE ??',[database]);created=true;
  const pool=(offset)=>{
    const p=mysql.createPool({...params,database,connectionLimit:6});
    p.on('connection',conn=>conn.query('SET time_zone = '+mysql.escape(offset)));pools.push(p);return p;
  };
  const a=pool('+08:00'),b=pool('-07:00');
  const c=await a.getConnection();
  try{
    const runner=new MigrationRunner(new MysqlMigrationConnection(c),database);
    await runner.apply(migrations.filter(m=>m.version<=22),true);
    assert.equal(await assertSchemaCompatible(a),22);
    const manifest=migrations.filter(m=>m.version<=23);
    await runner.apply(manifest);
    assert.deepEqual(await runner.verify(manifest),{applied:23,pending:0});
    assert.equal(await assertSchemaCompatible(b),23);
  }finally{c.release();}
  const auth=new AuthService(a,true),secret=randomBytes(24).toString('hex'),wrong='incorrect-synthetic-password';
  const email='shared@raccoon.test',valid='valid@raccoon.test';
  for(const identity of [email,valid])await auth.createUser(identity,secret,'shared-login-test',randomUUID());
  const leftLimiter=new MysqlLoginRateLimiter(a),rightLimiter=new MysqlLoginRateLimiter(b);
  const trusted='192.0.2.10',trustedProxies=trustedLoginProxyIps(trusted+', ::ffff:192.0.2.11');
  assert.throws(()=>trustedLoginProxyIps('0.0.0.0/0'),{code:'CONFIG_VALIDATION_FAILED'});
  assert.throws(()=>trustedLoginProxyIps('192.0.2.10, ::ffff:192.0.2.10'),{code:'CONFIG_VALIDATION_FAILED'});
  const create=(db,limiter,auth=new AuthService(db,true))=>{
    const app=createApp(async()=>true,auth,undefined,undefined,undefined,undefined,undefined,undefined,undefined,{limiter,trustedProxies});
    apps.push(app);return app;
  };
  const left=create(a,leftLimiter),right=create(b,rightLimiter);
  const handle=(app,identity,remoteAddress,forwarded,password=wrong)=>app.inject({method:'POST',url:'/v1/auth/login',remoteAddress,
    payload:{email:identity,password},headers:forwarded?{'x-forwarded-for':forwarded}:{}});
  const equalFailure=await handle(left,'missing@raccoon.test','198.51.100.1');
  assert.equal(equalFailure.statusCode,401);
  assert.equal(equalFailure.json().code,'INVALID_CREDENTIALS');
  const alias=await handle(left,'shàred@raccoon.test','198.51.100.2',undefined,secret);
  assert.equal(alias.statusCode,401);assert.deepEqual(alias.json(),equalFailure.json());

  // Same account and multiple login nodes/IPs still share 8 slots, including work already pending.
  const burst=await Promise.all(Array.from({length:18},(_,i)=>handle(i%2?left:right,i%3===0?' SHARED@RACCOON.TEST ':email,
    `198.51.100.${40+i}`)));
  assert.equal(burst.filter(r=>r.statusCode===401).length,8,burst.map(r=>r.statusCode).join(','));
  assert.equal(burst.filter(r=>r.statusCode===429).length,10);
  assert.ok(burst.filter(r=>r.statusCode===429).every(r=>+r.headers['retry-after']>=1&&+r.headers['retry-after']<=900));
  const key=loginBuckets('198.51.100.100',email).find(x=>x.limit===loginLimits.account).key;
  const [rows]=await a.execute(`SELECT pending_json, TIMESTAMPDIFF(SECOND,UTC_TIMESTAMP(3),expires_at) AS lifetime FROM login_rate_buckets WHERE bucket_hash=?`,[key]);
  assert.equal(rows[0].pending_json.length,8);
  assert.ok(rows[0].lifetime>=895&&rows[0].lifetime<=900,JSON.stringify(rows));
  const [count]=await a.query('SELECT COUNT(*) AS n FROM login_rate_buckets');
  assert.equal(count[0].n,13); // 2 preflight pairs, then 8 allowed IPs plus one account. Denied IPs are not stored.
  const recreated=create(b,new MysqlLoginRateLimiter(b));
  assert.equal((await handle(recreated,email,'198.51.100.110',undefined,secret)).statusCode,429);
  // Expire only the account and confirm both lookup and indexed sweeper use the UTC window.
  const stale=rows[0].pending_json.map(x=>({...x,expires:1}));
  await a.execute(`UPDATE login_rate_buckets SET pending_json=?,expires_at='1970-01-01 00:00:00.001' WHERE bucket_hash=?`,[JSON.stringify(stale),key]);
  assert.equal(await rightLimiter.pruneExpired(),1);
  const recovery=await handle(recreated,' SHARED@RACCOON.TEST ','198.51.100.110',undefined,secret);
  assert.equal(recovery.statusCode,200,recovery.body);
  assert.equal((await a.execute('SELECT bucket_hash FROM login_rate_buckets WHERE bucket_hash=?',[key]))[0].length,0);

  const ipFlood=await Promise.all(Array.from({length:24},(_,i)=>handle(i%2?left:right,`ip${i}@raccoon.test`,
    i%2?'::ffff:198.51.100.120':'198.51.100.120',`203.0.113.${50+i}`)));
  assert.equal(ipFlood.filter(r=>r.statusCode===401).length,20);
  assert.equal(ipFlood.filter(r=>r.statusCode===429).length,4);
  assert.equal((await handle(right,valid,'198.51.100.120','203.0.113.99',secret)).statusCode,429);
  assert.equal((await handle(right,valid,trusted,'203.0.113.99',secret)).statusCode,200);
  assert.equal((await handle(right,valid,trusted,'198.51.100.120',secret)).statusCode,429);
  for(const brokenHeader of ['198.51.100.120, 203.0.113.99',undefined]){
    const unavailable=await handle(right,valid,trusted,brokenHeader,secret);
    assert.equal(unavailable.statusCode,503);assert.equal(unavailable.json().code,'LOGIN_SOURCE_UNAVAILABLE');
  }

  // A good password removes only its own charge, including when other attempts are already reserved.
  const source='203.0.113.110';
  const otherPermit=await leftLimiter.reserve(source,valid);
  assert.equal(otherPermit.allowed,true);
  assert.equal((await handle(right,valid,trusted,source,secret)).statusCode,200);
  const account=loginBuckets(source,valid).find(x=>x.limit===loginLimits.account).key;
  assert.equal((await a.execute('SELECT pending_json FROM login_rate_buckets WHERE bucket_hash=?',[account]))[0][0].pending_json.length,1);
  await otherPermit.succeed();await otherPermit.succeed();
  assert.equal((await a.execute('SELECT pending_json FROM login_rate_buckets WHERE bucket_hash=?',[account]))[0].length,0);

  const broken=pool('+00:00'),brokenLimiter=new MysqlLoginRateLimiter(broken);
  const failure=create(a,brokenLimiter,auth);
  await broken.end();pools.splice(pools.indexOf(broken),1);
  const denied=await handle(failure,valid,'198.51.100.130',undefined,secret);
  assert.equal(denied.statusCode,503);assert.equal(denied.json().code,'LOGIN_RATE_UNAVAILABLE');
  assert.equal(denied.body.includes('accessToken'),false);
  console.log('Shared login limiter: v22→v23, account and IP concurrency, proxy boundaries, UTC expiry, exact success release, and fail-closed storage passed.');
}finally{
  try{await Promise.all(apps.map(x=>x.close()));await Promise.all(pools.map(x=>x.end()));}
  finally{try{if(created)await root.query('DROP DATABASE ??',[database]);}finally{await root.end();}}
}
