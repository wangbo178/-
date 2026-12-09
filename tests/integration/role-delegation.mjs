import assert from 'node:assert/strict';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {setTimeout as sleep} from 'node:timers/promises';
import mysql from 'mysql2/promise';
import {createApp} from '../../server/api/app.ts';
import {AuthService} from '../../server/authz/auth-service.ts';
import {can} from '../../server/authz/permissions.ts';
import {CustomRoles} from '../../server/authz/custom-roles.ts';
import {registerCustomRoles} from '../../server/authz/custom-role-routes.ts';
import {assertSchemaCompatible} from '../../server/data/schema-compatibility.ts';
import {KnowledgeLifecycle} from '../../server/knowledge/lifecycle.ts';
import {verifyMeetingGrants} from '../../server/data/meeting-writes.ts';
import {AdminAudit} from '../../server/authz/admin-audit.ts';
import {ConfigPublisher} from '../../server/data/config-publisher.ts';
import {migrations} from '../../server/data/migrations.ts';
import {MigrationRunner} from '../../server/data/migration-runner.ts';
import {MysqlMigrationConnection} from '../../server/data/mysql-migration-connection.ts';
import {seedPermissionCatalog} from '../../server/data/permission-seed.ts';

const port=Number(process.argv[2]);
if(!Number.isInteger(port)||port<1024||port>65535)throw new Error('Provide a disposable local MySQL port.');
const browser=process.argv[3]==='--browser',browserPort=Number(process.argv[4]);
if(browser&&(!Number.isInteger(browserPort)||browserPort<1024||browserPort>65535))throw new Error('Provide a loopback browser port.');
const config={host:'127.0.0.1',port,user:'root'},database='raccoon_roles_'+randomBytes(6).toString('hex');
const root=await mysql.createConnection(config);
let created=false,pool,app;
try{
  await root.query('CREATE DATABASE ??',[database]);created=true;
  pool=mysql.createPool({...config,database,connectionLimit:6});
  const db=await pool.getConnection();
  try{
    const runner=new MigrationRunner(new MysqlMigrationConnection(db),database);
    await runner.apply(migrations.filter(x=>x.version<=13),true);
    assert.equal(await assertSchemaCompatible(pool),13);
    await runner.apply(migrations.filter(x=>x.version<=14));
    assert.equal(await assertSchemaCompatible(pool),14);
    await runner.apply(migrations.filter(x=>x.version<=15));
    await runner.verify(migrations.filter(x=>x.version<=15));
    assert.equal(await assertSchemaCompatible(pool),15);
  }
  finally{db.release();}
  await seedPermissionCatalog(pool);
  const auth=new AuthService(pool,true),roles=new CustomRoles(pool,true,true,true),tenant='test-roles';
  app=createApp(async()=>true,auth,undefined,undefined,roles,undefined,undefined,undefined,new AdminAudit(pool,true));
  registerCustomRoles(app,roles);
  const actor=async(name,org=tenant)=>{
    const email=name+'@raccoon.test',password=browser&&['admin','reader'].includes(name)?'Only-Loopback-Test-Admin-2026!':randomBytes(20).toString('hex');
    const id=await auth.createUser(email,password,org,randomUUID());
    return {id,org,login:()=>auth.login(email,password)};
  };
  const admin=await actor('admin'),target=await actor('target'),peer=await actor('peer'),cross=await actor('cross','unrelated');
  async function grant(user,code,scope='SYSTEM',id='SYSTEM'){
    const g=randomUUID();
    await pool.execute(`INSERT INTO role_grants(grant_id,user_id,permission_code,scope_type,scope_id,granted_by)
      VALUES(?,?,?,?,?,?)`,[g,user.id,code,scope,id,admin.id]);
    return g;
  }
  const system=['admin.console.enter','admin.roles.manage','config.read','config.publish'];
  for(const code of system)await grant(admin,code);
  await grant(admin,'knowledge.read','SELF',admin.id);
  const lib=async(of,name)=>{
    const id=randomUUID();
    await pool.execute('INSERT INTO knowledge_libraries(kb_id,tenant_id,owner_id,name) VALUES(?,?,?,?)',[id,of.org,of.id,name]);
    return id;
  };
  const mine=await lib(admin,'own'),second=await lib(admin,'second'),hidden=await lib(peer,'hidden'),other=await lib(cross,'foreign');
  const cmd={userId:target.id,permissionCode:'knowledge.read',scope:'ASSIGNED_KBS'};
  const token=await admin.login(),before=await target.login();
  const req=(method,url,payload,accessToken=token.accessToken)=>app.inject({method,url,
    headers:{authorization:'Bearer '+accessToken},...(payload?{payload}:{})});
  const scoped=(kbIds,over={})=>req('POST','/v1/admin/grants',{...cmd,kbIds,...over});
  const me=t=>req('GET','/v1/auth/me',undefined,t);
  const options=(id=target.id,permissionCode='knowledge.read')=>req('GET',
    `/v1/admin/grants/assignable-libraries?userId=${id}&permissionCode=${permissionCode}`);
  const epoch=async of=>(await pool.execute('SELECT CAST(authz_epoch AS CHAR) n FROM users WHERE user_id=?',[of.id]))[0][0].n;
  const initial=await epoch(target);
  assert.equal((await options(target.id,'knowledge.manage')).json().libraries.length,0);
  assert.deepEqual(new Set((await options()).json().libraries.map(x=>x.kbId)),new Set([mine,second]));
  assert.deepEqual((await options(cross.id)).json().libraries,[]);
  assert.equal((await scoped([mine,hidden])).statusCode,403);
  assert.equal((await scoped([other])).statusCode,403);
  assert.equal((await scoped([mine],{userId:cross.id})).statusCode,403);
  assert.equal((await scoped([])).statusCode,400);
  assert.equal((await scoped([mine,mine])).statusCode,400);
  assert.equal((await req('POST','/v1/admin/grants',{...cmd,scope:'TENANT'})).statusCode,403);
  assert.equal(await epoch(target),initial);
  assert.equal((await me(before.accessToken)).statusCode,200);
  const simultaneous=await Promise.all([scoped([mine,second]),scoped([mine,second])]);
  assert.deepEqual(simultaneous.map(x=>x.statusCode),[204,204]);
  assert.equal(await epoch(target),String(BigInt(initial)+1n));
  assert.equal((await me(before.accessToken)).statusCode,401);
  let current=await target.login();
  const principal=await auth.authenticate(current.accessToken);
  assert.ok(can(principal,'knowledge.read',{tenantId:tenant,ownerId:admin.id,kbId:mine}));
  assert.ok(!can(principal,'knowledge.read',{tenantId:tenant,ownerId:peer.id,kbId:hidden}));
  await grant(target,'knowledge.read','ASSIGNED_KBS',hidden);
  await grant(cross,'knowledge.read','ASSIGNED_KBS',other);
  const grantList=id=>req('GET',`/v1/admin/users/${id}/grants`);
  assert.doesNotMatch((await grantList(target.id)).body,new RegExp(hidden));
  assert.doesNotMatch((await grantList(cross.id)).body,new RegExp(other));
  // Legacy CSV scopes still work, and revoking one ID must preserve the other ID.
  await pool.execute(`DELETE FROM role_grants WHERE user_id=? AND permission_code='knowledge.read'`,[target.id]);
  await grant(target,'knowledge.read','ASSIGNED_KBS',mine+','+second);
  const revoked=await req('POST','/v1/admin/grants/revoke',{...cmd,kbIds:[mine]});
  assert.equal(revoked.statusCode,204,revoked.body);
  assert.equal((await me(current.accessToken)).statusCode,401);
  current=await target.login();
  assert.deepEqual((await me(current.accessToken)).json().grants.filter(x=>x.permissionCode==='knowledge.read').flatMap(x=>x.scope.kbIds),[second]);
  assert.equal((await req('POST','/v1/admin/grants/revoke',{userId:admin.id,permissionCode:'admin.roles.manage'})).json().code,'LAST_ADMIN_REQUIRED');
  const template=(id,e)=>req('POST',`/v1/admin/users/${target.id}/role-template`,{templateId:id,expectedEpoch:e});
  assert.ok((await req('GET','/v1/admin/role-templates')).json().templates.find(t=>t.id==='AUDITOR').unavailable.includes('audit.read'));
  const prev=await epoch(target);
  assert.equal((await template('AUDITOR',prev)).statusCode,403);
  assert.equal(await epoch(target),prev);
  assert.equal((await template('SYSTEM_ADMIN',initial)).statusCode,409);
  assert.equal((await template('SYSTEM_ADMIN',prev)).json().authzEpoch,String(BigInt(prev)+1n));
  assert.equal((await me(current.accessToken)).statusCode,401);
  current=await target.login();
  const assigned=(await me(current.accessToken)).json().grants;
  assert.ok(system.every(code=>assigned.some(g=>g.permissionCode===code&&g.scope.type==='SYSTEM')));
  async function assertEvents(){
    const [rows]=await pool.query(`SELECT event_type,COUNT(*) n FROM event_outbox WHERE aggregate_id=? GROUP BY event_type`,[target.id]);
    assert.deepEqual(rows.map(x=>[x.event_type,x.n]),[['AUTHZ_CHANGED',3]]);
  }
  await assertEvents();
  assert.equal((await req('GET','/v1/admin/audit')).statusCode,403);
  await grant(admin,'audit.read');
  const snapshot=await auth.authenticate(token.accessToken);
  const subject=randomUUID();
  await pool.execute(`INSERT INTO audit_log(audit_id,actor_id,action_code,resource_type,resource_id,details_json)
    VALUES(?,?,'role.revoke','USER',?,JSON_OBJECT('test','redaction-probe'))`,[randomUUID(),admin.id,subject]);
  const auditPath='/v1/admin/audit?limit=1&action=role.revoke';
  const auditPage=await req('GET',auditPath);
  assert.equal(auditPage.statusCode,200,auditPage.body);
  assert.doesNotMatch(auditPage.body,new RegExp(subject+'|redaction-probe'));
  assert.deepEqual(Object.keys(auditPage.json().events[0]).sort(),['action','actorId','auditId','createdAt','resourceType']);
  const next=auditPage.json().next;
  assert.ok(next);const older=await req('GET',auditPath+'&before='+next);
  assert.equal(older.statusCode,200,older.body);
  assert.notEqual(older.json().events[0].auditId,auditPage.json().events[0].auditId);
  assert.equal((await req('GET',auditPath+'&before=bogus')).statusCode,400);
  const exportUrl='/v1/admin/audit/export',exportFilter={action:'role.revoke',limit:1};
  assert.equal((await req('POST',exportUrl,exportFilter)).statusCode,403);
  const exportGrant=await grant(admin,'audit.export');
  const exporterSnapshot=await auth.authenticate(token.accessToken);
  const exported=await req('POST',exportUrl,exportFilter);
  assert.equal(exported.statusCode,200,exported.body);
  assert.match(exported.headers['content-disposition'],/attachment/);
  assert.deepEqual(exported.json(),auditPage.json());
  assert.doesNotMatch(exported.body,new RegExp(subject+'|redaction-probe'));
  await pool.execute('UPDATE role_grants SET revoked_at=UTC_TIMESTAMP(3) WHERE grant_id=?',[exportGrant]);
  await assert.rejects(new AdminAudit(pool,true).exportPage(exporterSnapshot,exportFilter),{code:'PERMISSION_DENIED'});
  assert.equal((await req('POST',exportUrl,exportFilter)).statusCode,403);
  const [exportAudit]=await pool.execute("SELECT details_json FROM audit_log WHERE action_code='audit.export'");
  assert.equal(exportAudit.length,1);
  assert.equal((typeof exportAudit[0].details_json==='string'?JSON.parse(exportAudit[0].details_json):exportAudit[0].details_json).count,1);
  const base='/v1/admin/roles',rules=kbIds=>[{permissionCode:'knowledge.read',scope:'ASSIGNED_KBS',kbIds}];
  const make=(name,grants=rules([mine]),scope='TENANT')=>req('POST',base,{name,scope,grants});
  assert.equal((await make('Invalid',rules([mine,hidden]))).statusCode,403);
  const newRole=await make('Device reader');assert.equal(newRole.statusCode,201,newRole.body);
  const role=newRole.json(),url=base+'/'+role.roleId;
  assert.equal((await make('Device reader')).statusCode,409);
  const update=(version,allow,name='Device reader')=>req('PUT',url,{name,rowVersion:version,grants:rules(allow)});
  const binding=(uid,r,version,authzEpoch,bound)=>req('PUT',`/v1/admin/users/${uid}/roles/${r}`,{roleVersion:version,authzEpoch,bound});
  const attach=await binding(target.id,role.roleId,'1',await epoch(target),true);
  assert.equal(attach.statusCode,200,attach.body);
  assert.equal((await me(current.accessToken)).statusCode,401);
  assert.equal((await binding(cross.id,role.roleId,'1',await epoch(cross),true)).statusCode,403);
  assert.equal((await req('DELETE',url+'?rowVersion=1')).json().code,'ROLE_IN_USE');
  const updates=await Promise.all([update('1',[second]),update('1',[mine],'Updated name')]);
  assert.deepEqual(updates.map(x=>x.statusCode).sort(),[200,409]);
  const saved=updates.find(x=>x.statusCode===200).json();
  const selected=saved.grants[0].kbIds[0];
  assert.equal(saved.version,'2');
  assert.equal((await binding(target.id,role.roleId,'1',await epoch(target),false)).statusCode,409);
  // A direct grant can coexist with projections from several roles. Their origins stay separate.
  assert.equal((await scoped([selected])).statusCode,204);
  const twice=(await make('Second reader',rules([selected]))).json();
  assert.equal((await binding(target.id,twice.roleId,'1',await epoch(target),true)).statusCode,200);
  assert.equal((await req('POST','/v1/admin/grants/revoke',{...cmd,kbIds:[selected]})).statusCode,204);
  const effective=async()=>can(await auth.authenticate((await target.login()).accessToken),'knowledge.read',{tenantId:tenant,ownerId:admin.id,kbId:selected});
  assert.equal(await effective(),true);
  const fixed=(await req('GET',`/v1/admin/users/${target.id}/roles`)).json().roles;
  assert.deepEqual(new Set(fixed.map(x=>x.roleId)),new Set([role.roleId,twice.roleId]));
  assert.equal((await binding(target.id,role.roleId,'2',await epoch(target),false)).statusCode,200);
  assert.equal(await effective(),true);
  assert.equal((await req('DELETE',url+'?rowVersion=2')).statusCode,204);
  assert.equal((await scoped([selected])).statusCode,204);
  assert.equal((await binding(target.id,twice.roleId,'1',await epoch(target),false)).statusCode,200);
  assert.equal(await effective(),true);
  assert.equal((await req('POST','/v1/admin/grants/revoke',{...cmd,kbIds:[selected]})).statusCode,204);
  assert.equal(await effective(),false);
  // A newly issued role grant never turns a stale delegated authority into a write.
  await pool.execute("UPDATE role_grants SET revoked_at=UTC_TIMESTAMP(3) WHERE user_id=? AND permission_code='knowledge.read' AND scope_type='SELF'",[admin.id]);
  assert.equal((await binding(target.id,twice.roleId,'1',await epoch(target),true)).statusCode,403);
  await grant(admin,'knowledge.read','SELF',admin.id);
  const editor=await actor('editor');
  for(const code of system)await grant(editor,code);
  const adminRole=(await make('Elevated',system.map(permissionCode=>({permissionCode,scope:'SYSTEM'})),'SYSTEM')).json();
  assert.equal((await binding(admin.id,adminRole.roleId,'1',await epoch(admin),true)).statusCode,200);
  const editorToken=(await editor.login()).accessToken;
  const revokeAdmin=uid=>req('POST','/v1/admin/grants/revoke',{userId:uid,permissionCode:'admin.roles.manage'},editorToken);
  assert.equal((await revokeAdmin(admin.id)).statusCode,204,'projected admin survives removing the direct copy');
  assert.equal((await revokeAdmin(target.id)).statusCode,204);
  assert.equal((await revokeAdmin(editor.id)).statusCode,204);
  const finalAccess=(await admin.login()).accessToken,ultimateEpoch=await epoch(admin);
  const removeLast=await req('PUT',`/v1/admin/users/${admin.id}/roles/${adminRole.roleId}`,
    {roleVersion:'1',authzEpoch:ultimateEpoch,bound:false},finalAccess);
  assert.equal(removeLast.json().code,'LAST_ADMIN_REQUIRED');
  const weaken=await req('PUT',base+'/'+adminRole.roleId,{name:'Elevated',rowVersion:'1',
    grants:system.filter(code=>code!=='admin.roles.manage').map(permissionCode=>({permissionCode,scope:'SYSTEM'}))},finalAccess);
  assert.equal(weaken.json().code,'LAST_ADMIN_REQUIRED');
  assert.equal(await epoch(admin),ultimateEpoch);
  assert.equal((await me(finalAccess)).statusCode,200);
  const now=()=>req('GET',base,undefined,finalAccess);
  assert.equal((await now()).json().timedBindings,true);
  const temp=await actor('temporary');
  await grant(admin,'knowledge.manage','SELF',admin.id);
  await grant(admin,'meeting.read','TENANT',tenant);
  await grant(temp,'admin.console.enter');
  await grant(temp,'admin.roles.manage');
  const makeRole=(name,grants,scope='TENANT')=>req('POST',base,{name,scope,grants},finalAccess);
  const temporaryRole=(await makeRole('Temporary maintenance',[
    {permissionCode:'knowledge.manage',scope:'ASSIGNED_KBS',kbIds:[mine]},
    {permissionCode:'meeting.read',scope:'SELF'}
  ])).json();
  assert.ok(temporaryRole.roleId,JSON.stringify(temporaryRole));
  const temporaryId=temporaryRole.roleId,endpoint=`/v1/admin/users/${temp.id}/roles/${temporaryId}`;
  const schedule=(expiry,authzEpoch)=>req('PUT',endpoint,{roleVersion:'1',authzEpoch,bound:true,expiresAt:expiry},finalAccess);
  const today=Date.now();
  assert.equal((await schedule(new Date(today-1000).toISOString(),await epoch(temp))).json().code,'ROLE_EXPIRY_INVALID');
  assert.equal((await schedule(new Date(today+31*86400000).toISOString(),await epoch(temp))).json().code,'ROLE_EXPIRY_INVALID');
  const horizon=new Date(today+120000).toISOString(),issued=await schedule(horizon,await epoch(temp));
  assert.equal(issued.statusCode,200,issued.body);
  assert.equal(issued.json().expiresAt,horizon);
  const listed=await req('GET',`/v1/admin/users/${temp.id}/roles`,undefined,finalAccess);
  assert.equal(listed.json().roles[0].expiresAt,horizon);
  const a=await temp.login();
  assert.ok(a.expiresIn>0&&a.expiresIn<=120);
  const b=await auth.refresh(a.refreshToken);
  assert.ok(b.expiresIn>0&&b.expiresIn<=120);
  const stalePrincipal=await auth.authenticate(b.accessToken),lifecycle=new KnowledgeLifecycle(pool,true);
  assert.ok((await lifecycle.libraries(stalePrincipal)).some(k=>k.kbId===mine));
  await assert.rejects(roles.grant(stalePrincipal,{userId:peer.id,permissionCode:'knowledge.manage',scope:'ASSIGNED_KBS',kbIds:[mine]}),
    {code:'PERMISSION_DENIED'},'a live temporary grant may be used but not delegated');
  const tokenHash=createHash('sha256').update(b.accessToken).digest();
  const [deadlines]=await pool.execute(`SELECT s.expires_at=e.expires_at same_deadline FROM auth_sessions s
    JOIN admin_role_deadlines e ON e.user_id=s.user_id WHERE s.access_token_hash=? AND e.role_id=?`,[tokenHash,temporaryId]);
  assert.equal(deadlines[0].same_deadline,1);
  // Exercise both a session bounded by the deadline and a previously admitted request
  // without letting the cleanup worker revoke either projection or session.
  await pool.execute('UPDATE admin_role_deadlines SET expires_at=UTC_TIMESTAMP(3) WHERE role_id=? AND user_id=?',[temporaryId,temp.id]);
  assert.equal((await lifecycle.libraries(stalePrincipal)).some(k=>k.kbId===mine),false);
  const expiredAccount=await auth.authenticate(b.accessToken);
  assert.ok(!expiredAccount.grants.some(g=>g.permissionCode==='knowledge.manage'));
  await pool.execute('UPDATE auth_sessions SET expires_at=UTC_TIMESTAMP(3) WHERE access_token_hash=?',[tokenHash]);
  assert.equal((await me(b.accessToken)).statusCode,401);
  const meetingConn=await pool.getConnection();
  try{
    await meetingConn.beginTransaction();
    await assert.rejects(verifyMeetingGrants(meetingConn,stalePrincipal,['meeting.read'],true),{code:'PERMISSION_DENIED'});
    await meetingConn.rollback();
  }finally{meetingConn.release();}
  const [activeProjections]=await pool.execute(`SELECT COUNT(*) n FROM role_grants g JOIN admin_role_projections x ON x.grant_id=g.grant_id
    WHERE x.role_id=? AND x.user_id=? AND g.revoked_at IS NULL`,[temporaryId,temp.id]);
  assert.equal(activeProjections[0].n,2);
  assert.equal((await req('GET',`/v1/admin/users/${temp.id}/roles`,undefined,finalAccess)).json().roles.length,0);
  const expiryEpoch=await epoch(temp);
  const worker=await Promise.all([roles.expireOne(),roles.expireOne()]);
  assert.deepEqual(worker.sort(),[false,true]);
  assert.equal(await epoch(temp),String(BigInt(expiryEpoch)+1n));
  assert.equal((await me(b.accessToken)).statusCode,401);
  const [expiryEvents]=await pool.execute("SELECT COUNT(*) n FROM audit_log WHERE resource_id=? AND action_code='role.binding.expired'",[temp.id]);
  assert.equal(expiryEvents[0].n,1);
  assert.equal((await req('POST','/v1/admin/grants/revoke',{userId:temp.id,permissionCode:'admin.roles.manage'},finalAccess)).statusCode,204);
  const sole=await req('PUT',`/v1/admin/users/${admin.id}/roles/${adminRole.roleId}`,{roleVersion:'1',authzEpoch:ultimateEpoch,bound:true,
    expiresAt:new Date(today+120000).toISOString()},finalAccess);
  assert.equal(sole.json().code,'LAST_ADMIN_REQUIRED');
  const publisher=new ConfigPublisher(pool,true);
  const configActor=await actor('acting-config'),configRole=(await makeRole('Temporary configuration publisher',
    ['admin.console.enter','config.read','config.publish'].map(permissionCode=>({permissionCode,scope:'SYSTEM'})),'SYSTEM')).json();
  assert.ok(configRole.roleId);
  assert.equal((await req('PUT',`/v1/admin/users/${configActor.id}/roles/${configRole.roleId}`,{roleVersion:'1',
    authzEpoch:await epoch(configActor),bound:true,expiresAt:new Date(Date.now()+120000).toISOString()},finalAccess)).statusCode,200);
  const configToken=await configActor.login();
  const admittedConfigActor=await auth.authenticate(configToken.accessToken);
  assert.ok(admittedConfigActor.grants.some(x=>x.permissionCode==='config.publish'));
  await pool.execute("INSERT INTO config_definitions(config_key,value_type,is_secret,apply_mode,validation_json) VALUES('label','string',0,'HOT','{}')");
  const release=await publisher.publishSystem({label:'Local permissions check'},admittedConfigActor.userId,null);
  await pool.execute('UPDATE admin_role_deadlines SET expires_at=UTC_TIMESTAMP(3) WHERE role_id=? AND user_id=?',[configRole.roleId,configActor.id]);
  await assert.rejects(publisher.publishSystem({label:'Must not publish'},admittedConfigActor.userId,release.releaseId),{code:'PERMISSION_DENIED'});
  assert.equal((await publisher.releases()).length,1);
  if(browser){
    const reader=await actor('reader');
    for(const code of ['admin.console.enter','config.read'])await grant(reader,code);
    await grant(admin,'audit.export');
    const rootDir=new URL('../../admin-web/dist/',import.meta.url);
    // Browser smoke serves the real built Admin and test API on one loopback origin.
    // Start a separate instance because Fastify has finalized routes after inject().
    const ui=createApp(async()=>true,auth,undefined,publisher,roles,undefined,undefined,undefined,new AdminAudit(pool,true));
    registerCustomRoles(ui,roles);
    ui.get('/',async(_,reply)=>reply.type('text/html; charset=utf-8').send(await readFile(new URL('index.html',rootDir))));
    ui.get('/assets/:file',async(req,reply)=>{
      const name=req.params.file;
      if(!/^[a-z0-9_-]+\.(css|js|svg)$/i.test(name))return reply.code(404).send();
      const asset=await readFile(fileURLToPath(new URL('assets/'+name,rootDir)));
      return reply.type(name.endsWith('.js')?'application/javascript':name.endsWith('.svg')?'image/svg+xml':'text/css').send(asset);
    });
    const stop=new AbortController();
    ui.post('/smoke-finished',async(_,reply)=>{setTimeout(()=>stop.abort(),100);return reply.code(204).send();});
    try{
      const url=await ui.listen({port:browserPort,host:'127.0.0.1'});
      console.log('Local browser fixture: '+url);
      await sleep(180000,undefined,{signal:stop.signal}).catch(e=>{if(e.name!=='AbortError')throw e;});
    }finally{await ui.close();}
  }
  // Proof that mutators and system audit re-check authority even after authentication.
  await pool.execute(`UPDATE role_grants SET revoked_at=UTC_TIMESTAMP(3) WHERE user_id=?
    AND permission_code IN ('knowledge.read','audit.read')`,[admin.id]);
  await assert.rejects(roles.grant(snapshot,{...cmd,kbIds:[mine]}),{code:'PERMISSION_DENIED'});
  assert.deepEqual(await new AdminAudit(pool).page(snapshot,{}),{events:[],next:null});
  console.log('MySQL roles and audit: v14→v15, editable roles, exact expiry, SQL admission without worker, permanent last admin, and audited concurrent reaping passed.');
}finally{
  await app?.close();await pool?.end();
  if(created)await root.query('DROP DATABASE ??',[database]);
  await root.end();
}
