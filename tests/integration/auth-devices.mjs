import assert from 'node:assert/strict';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {setTimeout as sleep} from 'node:timers/promises';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import mysql from 'mysql2/promise';
import {createApp} from '../../server/api/app.ts';
import {AuthService} from '../../server/authz/auth-service.ts';
import {MysqlLoginRateLimiter} from '../../server/authz/mysql-login-rate-limiter.ts';
import {MigrationRunner} from '../../server/data/migration-runner.ts';
import {MysqlMigrationConnection} from '../../server/data/mysql-migration-connection.ts';
import {migrations} from '../../server/data/migrations.ts';
import {assertSchemaCompatible} from '../../server/data/schema-compatibility.ts';
import {seedPermissionCatalog} from '../../server/data/permission-seed.ts';

const port=Number(process.argv[2]),browserPort=process.argv[3]===undefined?undefined:Number(process.argv[3]);
const adminBrowser=process.argv.includes('--admin-browser');
const usable=p=>Number.isInteger(p)&&p>=1024&&p<=65535;
if(!usable(port)||browserPort!==undefined&&!usable(browserPort))throw new Error('Provide disposable local ports.');
const params={host:'127.0.0.1',port,user:'root'};
const database='raccoon_auth_devices_'+randomBytes(6).toString('hex'),root=await mysql.createConnection(params);
const pools=[],apps=[];
let created=false;
try{
  await root.query('CREATE DATABASE ??',[database]);created=true;
  const pool=()=>{const p=mysql.createPool({...params,database,connectionLimit:6});pools.push(p);return p;};
  const a=pool(),b=pool();
  const migrate=async(version,maintenance=false)=>{
    const c=await a.getConnection();
    try{
      const runner=new MigrationRunner(new MysqlMigrationConnection(c),database),manifest=migrations.filter(m=>m.version<=version);
      await runner.apply(manifest,maintenance);
      assert.deepEqual(await runner.verify(manifest),{applied:version,pending:0});
    }finally{c.release();}
  };
  await migrate(23,true);
  const legacy=new AuthService(a,true),email='device-owner@raccoon.test',outsiderEmail='outsider@raccoon.test',pw=randomBytes(24).toString('hex');
  const owner=await legacy.createUser(email,pw,'device-test',randomUUID());
  await legacy.createUser(outsiderEmail,pw,'other-device-test',randomUUID());
  const old=await legacy.login(email,pw);
  await migrate(24);
  assert.equal(await assertSchemaCompatible(a),24);
  const auth=new AuthService(a,true,true);
  await seedPermissionCatalog(a);
  const grant=async(user,code,scope='SYSTEM',scopeId='SYSTEM')=>{
    const id=randomUUID();
    await a.execute(`INSERT INTO role_grants(grant_id,user_id,permission_code,scope_type,scope_id,granted_by)
      VALUES(?,?,?,?,?,?)`,[id,user,code,scope,scopeId,user]);
    return id;
  };
  const create=db=>{
    const app=createApp(async()=>true,new AuthService(db,true,true),undefined,undefined,undefined,undefined,undefined,undefined,undefined,
      {limiter:new MysqlLoginRateLimiter(db)});
    apps.push(app);return app;
  };
  const left=create(a),right=create(b);
  const manage=(app,method,path,token,payload)=>app.inject({method,url:'/v1/admin/devices/'+path,
    headers:token?{authorization:'Bearer '+token}:{},payload});
  const lookup=(app,token,email)=>manage(app,'POST','lookup',token,{email});
  const adminRevoke=(app,token,userId,deviceId)=>manage(app,'DELETE',userId+'/'+deviceId,token);
  const req=(app,method,url,token,payload)=>app.inject({method,url:'/v1/auth/'+url,headers:token?{authorization:'Bearer '+token}:{},payload});
  const refresh=(app,refreshToken)=>req(app,'POST','refresh',undefined,{refreshToken});
  const me=(app,token)=>req(app,'GET','me',token);
  const list=(app,token)=>req(app,'GET','devices',token);
  const revoke=(app,token,id)=>req(app,'DELETE','devices/'+id,token);
  const login=async(app,email,client)=>{
    const response=await req(app,'POST','login',undefined,{email,password:pw,client});
    assert.equal(response.statusCode,200,response.body);return response.json();
  };
  assert.equal((await me(left,old.accessToken)).statusCode,401);
  assert.equal((await refresh(right,old.refreshToken)).json().code,'DEVICE_SESSION_REVOKED');
  assert.equal((await list(right)).statusCode,401);
  const windows=await login(left,email,'windows'),admin=await login(right,email,'admin'),foreign=await login(right,outsiderEmail,'windows');
  assert.equal((await me(left,admin.accessToken)).json().deviceSessionsAvailable,true);
  const view=(await list(right,admin.accessToken)).json().devices;
  const adminDevice=view.find(x=>x.current),winDevice=view.find(x=>x.client==='windows');
  assert.equal(adminDevice.client,'admin');assert.equal(winDevice.current,false);assert.equal(view.length,2);
  assert.deepEqual(Object.keys(winDevice).sort(),['client','createdAt','current','deviceId','expiresAt','lastRenewedAt']);
  assert.ok(Number.isFinite(Date.parse(winDevice.createdAt))&&Date.parse(winDevice.expiresAt)>Date.parse(winDevice.createdAt));
  assert.equal((await revoke(left,foreign.accessToken,winDevice.deviceId)).statusCode,404);
  assert.equal((await revoke(left,admin.accessToken,adminDevice.deviceId)).json().code,'DEVICE_SESSION_CURRENT');
  assert.equal((await me(left,winDevice.deviceId)).statusCode,401);

  const refreshWin=await refresh(right,windows.refreshToken);assert.equal(refreshWin.statusCode,200);
  const rotated=refreshWin.json();
  const {sessionId,deviceId}=await auth.authenticateWithSession(rotated.accessToken);
  assert.equal(deviceId,winDevice.deviceId);
  await auth.authenticateSession(sessionId); // Used by ASR reauthorization; the id itself cannot be sent as a bearer.
  assert.equal((await me(left,sessionId)).statusCode,401);
  assert.equal((await revoke(right,admin.accessToken,deviceId)).statusCode,204);
  assert.equal((await revoke(left,admin.accessToken,deviceId)).statusCode,204);
  for(const token of [windows.accessToken,rotated.accessToken])assert.equal((await me(left,token)).statusCode,401);
  await assert.rejects(auth.authenticateSession(sessionId),{code:'UNAUTHENTICATED'});
  assert.equal((await refresh(right,rotated.refreshToken)).json().code,'DEVICE_SESSION_REVOKED');
  assert.equal((await me(right,admin.accessToken)).statusCode,200);
  const readerEmail='device-reader@raccoon.test',operatorEmail='device-operator@raccoon.test';
  const readerId=await auth.createUser(readerEmail,pw,'SYSTEM',owner),operatorId=await auth.createUser(operatorEmail,pw,'SYSTEM',owner);
  for(const id of [readerId,operatorId]){await grant(id,'admin.console.enter');await grant(id,'identity.device.read');}
  const revokeGrant=await grant(operatorId,'identity.device.session_revoke');
  const reader=await login(left,readerEmail,'admin'),operator=await login(left,operatorEmail,'admin');
  const [target]=((await list(right,foreign.accessToken)).json().devices);
  const foreignId=(await auth.authenticate(foreign.accessToken)).userId;
  assert.equal((await lookup(right,undefined,outsiderEmail)).statusCode,401);
  assert.equal((await lookup(right,admin.accessToken,outsiderEmail)).statusCode,403);
  assert.equal((await lookup(right,reader.accessToken,'unknown@raccoon.test')).statusCode,404);
  const inspected=await lookup(right,reader.accessToken,outsiderEmail.toUpperCase());
  assert.equal(inspected.statusCode,200,inspected.body);
  assert.deepEqual(inspected.json(),{account:{userId:foreignId,email:outsiderEmail,tenantId:'other-device-test',enabled:true},
    devices:[{...target,current:false}]});
  assert.equal((await adminRevoke(right,reader.accessToken,foreignId,target.deviceId)).statusCode,403);
  assert.equal((await adminRevoke(right,operator.accessToken,owner,target.deviceId)).statusCode,404);
  const ownOperator=(await auth.authenticateWithSession(operator.accessToken)).deviceId;
  assert.equal((await adminRevoke(right,operator.accessToken,operatorId,ownOperator.toUpperCase())).json().code,'DEVICE_SESSION_CURRENT');
  await a.execute('UPDATE role_grants SET revoked_at=UTC_TIMESTAMP(3) WHERE grant_id=?',[revokeGrant]);
  assert.equal((await adminRevoke(right,operator.accessToken,foreignId,target.deviceId)).statusCode,403);
  await assert.rejects(auth.revokeManagedDevice(operator.accessToken,foreignId,target.deviceId),{code:'PERMISSION_DENIED'});
  await grant(operatorId,'identity.device.session_revoke');
  const [foreignRefresh,externalRevoke]=await Promise.all([refresh(left,foreign.refreshToken),adminRevoke(right,operator.accessToken,foreignId,target.deviceId)]);
  assert.equal(externalRevoke.statusCode,204,externalRevoke.body);
  assert.ok([200,401].includes(foreignRefresh.statusCode),foreignRefresh.body);
  if(foreignRefresh.statusCode===200)assert.equal((await me(left,foreignRefresh.json().accessToken)).statusCode,401);
  assert.equal((await me(left,foreign.accessToken)).statusCode,401);
  assert.equal((await adminRevoke(left,operator.accessToken,foreignId,target.deviceId)).statusCode,204);
  assert.deepEqual((await lookup(left,reader.accessToken,outsiderEmail)).json().devices,[]);
  const [adminAudit]=await a.execute(`SELECT actor_id,details_json FROM audit_log WHERE action_code='auth.device.revoke' AND resource_id=?`,[target.deviceId]);
  assert.deepEqual(adminAudit,[{actor_id:operatorId,details_json:{reason:'admin',targetUserId:foreignId}}]);
  assert.equal((await list(left,admin.accessToken)).json().devices.length,1);

  const replay=await login(left,email,'windows'),next=await refresh(right,replay.refreshToken);
  assert.equal(next.statusCode,200);
  assert.equal((await refresh(left,replay.refreshToken)).json().code,'REFRESH_REUSE_DETECTED');
  assert.equal((await me(right,next.json().accessToken)).statusCode,401);
  assert.equal((await me(right,admin.accessToken)).statusCode,200);

  const racing=await login(left,email,'windows'),racingId=(await list(right,racing.accessToken)).json().devices.find(d=>d.current).deviceId;
  const [racingRefresh,deleted]=await Promise.all([refresh(left,racing.refreshToken),revoke(right,admin.accessToken,racingId)]);
  assert.equal(deleted.statusCode,204);
  assert.ok([200,401].includes(racingRefresh.statusCode),racingRefresh.body);
  if(racingRefresh.statusCode===200)assert.equal((await me(right,racingRefresh.json().accessToken)).statusCode,401);

  const loggedOut=await login(left,email,'windows');
  await a.execute('UPDATE auth_sessions SET expires_at=UTC_TIMESTAMP(3) WHERE access_token_hash=?',
    [createHash('sha256').update(loggedOut.accessToken).digest()]);
  await req(right,'POST','logout',loggedOut.accessToken,{refreshToken:admin.refreshToken});
  assert.equal((await list(left,admin.accessToken)).json().devices.length,2);
  assert.equal((await req(right,'POST','logout',loggedOut.accessToken,{refreshToken:loggedOut.refreshToken})).statusCode,204);
  assert.equal((await refresh(left,loggedOut.refreshToken)).statusCode,401);
  assert.equal((await refresh(right,admin.refreshToken)).statusCode,200);
  const [audit]=await a.execute(`SELECT resource_id,JSON_UNQUOTE(JSON_EXTRACT(details_json,'$.reason')) AS cause FROM audit_log
    WHERE actor_id=? AND action_code='auth.device.revoke'`,[owner]);
  assert.equal(audit.filter(r=>r.resource_id===deviceId&&r.cause==='user').length,1);
  assert.deepEqual(audit.map(r=>r.cause).sort(),['logout','refresh_replay','user','user']);
  const sqlUtc=ms=>new Date(ms).toISOString().slice(0,-1).replace('T',' ');
  const existing=Array.from({length:31},(_,i)=>[randomUUID(),owner,'other',sqlUtc(Date.now()-60_000*(32-i)),
    sqlUtc(Date.now()-60_000*(32-i)),sqlUtc(Date.now()+60_000)]);
  await a.query('INSERT INTO auth_devices(device_id,user_id,client_kind,created_at,renewed_at,expires_at) VALUES ?',[existing]);
  const full=await login(left,email,'windows');
  const fullList=(await list(right,full.accessToken)).json().devices;
  assert.equal(fullList.length,32);assert.equal(fullList.some(d=>d.deviceId===existing[0][0]),false);
  assert.equal((await me(right,admin.accessToken)).statusCode,200);
  const desktopEmail='device-client@raccoon.test';
  await auth.createUser(desktopEmail,pw,'device-test',owner);
  const origin=await right.listen({host:'127.0.0.1',port:0});
  await new Promise((resolve,reject)=>{
    const project=fileURLToPath(new URL('Raccoon.SyncProbe/Raccoon.SyncProbe.csproj',import.meta.url));
    const child=spawn('dotnet',['run','--project',project,'--',origin,'--devices'],{
      stdio:['pipe','inherit','inherit'],signal:AbortSignal.timeout(45_000),windowsHide:true});
    child.once('error',reject);child.stdin.on('error',reject);
    child.once('exit',code=>code===0?resolve():reject(new Error('Desktop device probe failed: '+code)));
    child.stdin.end(JSON.stringify({email:desktopEmail,password:pw})+'\n');
  });
  console.log('MySQL managed devices: v23→v24, ownership, rotation, replay containment, cross-instance revocation and logout passed.');
  console.log('Admin device sessions: read-only permissions, owner binding, authorized revoke, cross-instance refresh race, and idempotent audit passed.');

  if(browserPort!==undefined){
    const fixture='devices-smoke@raccoon.test',fixturePassword=['local','browser','fixture','device'].join('-');
    const user=await auth.createUser(fixture,fixturePassword,'SYSTEM',randomUUID());
    await grant(user,'admin.console.enter');
    let pc;
    if(adminBrowser){
      const targetEmail='devices-target@raccoon.test';
      await auth.createUser(targetEmail,fixturePassword,'target-tenant',user);
      await grant(user,'identity.device.read');await grant(user,'identity.device.session_revoke');
      const viewer='devices-viewer@raccoon.test',viewerId=await auth.createUser(viewer,fixturePassword,'SYSTEM',user);
      await grant(viewerId,'admin.console.enter');await grant(viewerId,'identity.device.read');
      pc=await auth.login(targetEmail,fixturePassword,'windows');
    }else pc=await auth.login(fixture,fixturePassword,'windows');
    const dir=new URL('../../admin-web/dist/',import.meta.url);
    const done=new AbortController(),ui=create(a);
    ui.get('/',async(_,reply)=>reply.type('text/html').send(await readFile(new URL('index.html',dir))));
    ui.get('/assets/:file',async(r,reply)=>{
      if(!/^[a-z0-9_-]+\.(js|css|svg)$/i.test(r.params.file))return reply.code(404).send();
      return reply.type(r.params.file.endsWith('.js')?'application/javascript':r.params.file.endsWith('.css')?'text/css':'image/svg+xml')
        .send(await readFile(new URL('assets/'+r.params.file,dir)));
    });
    ui.get('/smoke-finished',async(_,reply)=>{
      try{await auth.authenticate(pc.accessToken);return reply.code(409).send({verified:false});}
      catch(e){if(e.code!=='UNAUTHENTICATED')throw e;}
      setTimeout(()=>done.abort(),100);return reply.code(204).send();
    });
    console.log('Device UI fixture: '+await ui.listen({host:'127.0.0.1',port:browserPort}));
    await sleep(150_000,undefined,{signal:done.signal}).catch(()=>{});
    assert.ok(done.signal.aborted,'Browser did not complete the revoke flow');
  }
}finally{
  try{await Promise.all(apps.map(app=>app.close()));await Promise.all(pools.map(p=>p.end()));}
  finally{try{if(created)await root.query('DROP DATABASE ??',[database]);}finally{await root.end();}}
}
