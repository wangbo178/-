import assert from 'node:assert/strict';
import {randomUUID,randomBytes} from 'node:crypto';
import {mkdtemp,readFile,writeFile,unlink,rmdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {Readable} from 'node:stream';
import {setTimeout as sleep} from 'node:timers/promises';
import mysql from 'mysql2/promise';
import {createApp} from '../../server/api/app.ts';
import {AuthService} from '../../server/authz/auth-service.ts';
import {AnalysisLeases} from '../../server/data/analysis-leases.ts';
import {ModelGateway} from '../../server/model/gateway.ts';
import {SkillPackages} from '../../server/skills/packages.ts';
import {registerSkillPackages} from '../../server/skills/routes.ts';
import {inspectSkillInWorker} from '../../server/skills/archive-worker.ts';
import {MigrationRunner} from '../../server/data/migration-runner.ts';
import {MysqlMigrationConnection} from '../../server/data/mysql-migration-connection.ts';
import {migrations} from '../../server/data/migrations.ts';
import {assertSchemaCompatible} from '../../server/data/schema-compatibility.ts';
import {seedPermissionCatalog} from '../../server/data/permission-seed.ts';
import {fixtureDependency,skillZip} from '../fixtures/skill-packages.ts';

const port=Number(process.argv[2]),browser=process.argv[3]===undefined?null:Number(process.argv[3]);
const valid=n=>Number.isInteger(n)&&n>=1024&&n<=65535;
if(!valid(port)||browser!==null&&!valid(browser))throw new Error('Provide disposable loopback ports.');
const connection={host:'127.0.0.1',port,user:'root'},database='raccoon_skill_'+randomBytes(6).toString('hex');
const root=await mysql.createConnection(connection),apps=[],pools=[];
let created=false,browserDir,browserFile;
try{
  await root.query('CREATE DATABASE ??',[database]);created=true;
  const pool=()=>{const p=mysql.createPool({...connection,database,connectionLimit:8});pools.push(p);return p;};
  const a=pool(),b=pool(),db=await a.getConnection();
  try{
    const runner=new MigrationRunner(new MysqlMigrationConnection(db),database);
    await runner.apply(migrations.filter(v=>v.version<=28),true);assert.equal(await assertSchemaCompatible(a),28);
    await runner.apply(migrations);assert.deepEqual(await runner.verify(migrations),{applied:29,pending:0});
  }finally{db.release();}
  await seedPermissionCatalog(a);
  const auth=new AuthService(a,true,true),authB=new AuthService(b,true,true),pw=browser?'Local-Skill-Fixture-Only!':randomBytes(20).toString('hex');
  const account=async(name,tenant,codes,scope)=>{
    const email=name+'@raccoon.test',id=await auth.createUser(email,pw,tenant,randomUUID());
    for(const code of codes)await a.execute(`INSERT INTO role_grants(grant_id,user_id,permission_code,scope_type,scope_id,granted_by)
      VALUES(?,?,?,?,?,?)`,[randomUUID(),id,code,scope,scope==='SYSTEM'?'SYSTEM':id,id]);
    return {email,id,token:(await auth.login(email,pw,'windows')).accessToken};
  };
  const adminCodes=['admin.console.enter','extension.manage','config.read','config.publish'];
  const admin=await account('skill-admin','SYSTEM',adminCodes,'SYSTEM'),viewer=await account('skill-view','SYSTEM',adminCodes.slice(0,2),'SYSTEM');
  const owner=await account('skill-owner','allowed',['meeting.read','meeting.event.write','extension.execute'],'SELF');
  const outsider=await account('skill-outsider','other',['meeting.read','meeting.event.write','extension.execute'],'SELF');
  const objects=new Map();let failPut=false,infected=false;
  const store={id:'test-store',async put(key,bytes){objects.set(key,Buffer.from(bytes));if(failPut)throw Error('response lost');},
    async read(key){if(!objects.has(key))throw Error('object missing');return Readable.from([Buffer.from(objects.get(key))]);}};
  const mount=(pool,auth,deps=[fixtureDependency])=>{
    const service=new SkillPackages(pool,pool,async()=>store,async()=>infected?'infected':'clean',deps);
    const app=createApp(async()=>true,auth,undefined,undefined,undefined,undefined,undefined,undefined,undefined,{skillPackagesAvailable:true});
    apps.push(app);registerSkillPackages(app,auth,service);return {app,service,auth};
  };
  const A=mount(a,auth),B=mount(b,authB),noDependency=mount(b,authB,[]);
  const base='/v1/admin/skills',id='minute-format',f1=skillZip('1.0.0'),f2=skillZip('2.0.0',{python:true});
  const req=(app,method,url,actor=admin,payload,headers={})=>app.inject({method,url,payload,headers:{...headers,authorization:'Bearer '+actor.token}});
  const read=async(p,status=200)=>{const r=await p;assert.equal(r.statusCode,status,r.body);return r.json();};
  const importZip=(data,who=admin,app=A.app)=>req(app,'POST',base+'/import',who,Buffer.from(data),{'content-type':'application/zip'});
  const versions=(who=admin,app=B.app)=>read(req(app,'GET',`${base}/${id}`,who));
  const set=(version,sha,revision,tenantIds=['allowed'],app=B.app)=>req(app,'PUT',`${base}/${id}/activation`,admin,
    {version,expectedRevision:revision,tenantIds,...(sha?{packageSha256:sha}:{})});
  const inspect=await inspectSkillInWorker(f1,AbortSignal.timeout(4000),['references/example.md']);
  assert.equal(inspect.selection.references[0].text,'已选参考 1.0.0');
  assert.equal((await importZip(f1,viewer)).statusCode,403);
  assert.equal((await read(importZip(f2,admin,noDependency.app),409)).code,'SKILL_DEPENDENCY_NOT_READY');
  infected=true;assert.equal((await read(importZip(f1),422)).code,'SKILL_MALWARE');infected=false;
  assert.equal(objects.size,0);
  failPut=true;assert.equal((await read(importZip(f1),503)).code,'SKILL_STORAGE_UNAVAILABLE');failPut=false;
  assert.equal((await versions()).versions[0].state,'STAGING');
  const v1=await read(importZip(f1,admin,B.app));assert.equal(v1.state,'INSTALLED');
  assert.equal((await read(importZip(f1))).replayed,true);
  assert.equal((await read(importZip(skillZip('1.0.0',{instruction:'不同内容'})),409)).code,'SKILL_VERSION_CONFLICT');
  const v2=await read(importZip(f2));
  const listed=await versions(viewer);assert.equal(listed.activeVersion,null);assert.deepEqual(listed.versions[0].index.dependencies,[fixtureDependency]);
  assert.doesNotMatch(JSON.stringify(listed),/skills\/packages|object_key|不可传给模型/);
  const [[goodKey]]=await a.execute('SELECT object_key FROM skill_package_versions WHERE skill_id=? AND version=?',[id,'1.0.0']);
  const original=objects.get(goodKey.object_key);const corrupted=Buffer.from(original);corrupted[0]^=1;
  objects.set(goodKey.object_key,corrupted);
  assert.equal((await read(set('1.0.0',v1.packageSha256,'0'),503)).code,'SKILL_PACKAGE_CHANGED');
  objects.set(goodKey.object_key,original);
  const activate=await read(set('1.0.0',v1.packageSha256,'0'));assert.equal(activate.revision,'1');
  assert.equal((await read(set('2.0.0',v2.packageSha256,'1',['allowed'],noDependency.app),409)).code,'SKILL_DEPENDENCY_NOT_READY');
  const meeting=async(actor,tenant)=>{
    const id=randomUUID();await a.execute(`INSERT INTO meetings(meeting_id,tenant_id,owner_id,status,started_at)
      VALUES(?,?,?,'ACTIVE',UTC_TIMESTAMP(3))`,[id,tenant,actor.id]);return id;
  };
  const good=await meeting(owner,'allowed'),bad=await meeting(outsider,'other');
  const browse=(m,actor,trigger='')=>read(req(B.app,'GET',`/v1/meetings/${m}/skills${trigger}`,actor));
  assert.deepEqual((await browse(bad,outsider)).skills,[]);
  assert.deepEqual((await browse(good,owner,'?trigger=other')).skills,[]);
  assert.equal((await browse(good,owner,'?trigger='+encodeURIComponent('整理格式'))).skills[0].version,'1.0.0');
  const selection=(sha,refs=['references/example.md'])=>({id,packageSha256:sha,references:refs});
  const principal=await auth.authenticate(owner.token);
  const fixed=await B.service.pin(principal,good,selection(v1.packageSha256),AbortSignal.timeout(5000));
  assert.deepEqual(fixed.context.references,[{path:'references/example.md',text:'已选参考 1.0.0'}]);
  await assert.rejects(B.service.pin(principal,good,selection(v1.packageSha256,['scripts/main.py']),AbortSignal.timeout(5000)),{code:'SKILL_RESOURCE_NOT_ALLOWED'});
  const race=await Promise.all([set('2.0.0',v2.packageSha256,'1'),set('2.0.0',v2.packageSha256,'1',['other'],A.app)]);
  assert.deepEqual(race.map(x=>x.statusCode).sort(),[200,409]);
  if(race[0].statusCode!==200){
    await assert.rejects(fixed.recheck(principal),{code:'SKILL_NOT_FOUND'});
    await read(set('2.0.0',v2.packageSha256,'2'));
  }else await fixed.recheck(principal);
  await assert.rejects(B.service.pin(principal,good,selection(v1.packageSha256),AbortSignal.timeout(5000)),{code:'SKILL_VERSION_CONFLICT'});
  const active=(await versions()).revision;
  const restored=await read(set('1.0.0',v1.packageSha256,active));assert.equal(restored.version,'1.0.0');

  const C=mount(a,auth),lease=new AnalysisLeases(a),leaseOwner=randomUUID();
  const profile={releaseId:randomUUID(),url:'https://fixture.example.com/model',workspace:'synthetic',model:'synthetic',secretId:randomUUID(),
    secretVersion:1,inputRate:1n,outputRate:1n};
  let count=0,disableDuringStream=false,currentRevision=restored.revision;
  const line=x=>'data: '+(typeof x==='string'?x:JSON.stringify(x))+'\n\n';
  new ModelGateway({auth:t=>auth.authenticate(t),check:async(p,m)=>{assert.equal(p.userId,owner.id);assert.equal(m,good);},leases:lease,
    claim:async()=>async()=>{},profile:async()=>profile,key:async()=> 'synthetic',skill:C.service.pin.bind(C.service),
    budget:{reserve:async()=>({reservationId:randomUUID(),amountMicros:'1'}),markForReview:async()=>{},settle:async()=>{},release:async()=>{}},
    fetch:async(_,init)=>{
      count++;const payload=JSON.parse(init.body),msg=payload.messages.at(-1).content;
      assert.match(msg,/已选参考 1\.0\.0/);assert.match(msg,/整理格式示例 1\.0\.0/);
      assert.doesNotMatch(msg,/不可传给模型|scripts\/main|dependencies\.lock/);
      assert.equal(payload.tools,undefined);
      return new Response(new ReadableStream({async start(stream){
        stream.enqueue(Buffer.from(line({choices:[{index:0,delta:{content:'可见草稿'},finish_reason:null}]})));
        if(disableDuringStream){
          currentRevision=(await read(set(null,undefined,currentRevision,[]))).revision;
          currentRevision=(await read(set('1.0.0',v1.packageSha256,currentRevision))).revision;
        }
        stream.enqueue(Buffer.from(line({choices:[{index:0,delta:{},finish_reason:'stop'}]})+
          line({choices:[],usage:{prompt_tokens:10,completion_tokens:2,total_tokens:12}})+line('[DONE]')));
        stream.close();
      }}),{headers:{'content-type':'text/event-stream'}});
    }}).register(C.app);
  const epoch=(await lease.acquire(good,leaseOwner,120)).epoch;
  const ask=(changes={})=>req(C.app,'POST','/v1/model/chat/completions',owner,{meetingId:good,ownerId:leaseOwner,epoch,taskId:randomUUID(),stream:true,
    messages:[{role:'user',content:'组织会后要点'}],skill:selection(v1.packageSha256),...changes});
  assert.equal((await ask({skill:selection('a'.repeat(64))})).statusCode,409);assert.equal(count,0);
  const reply=await ask();assert.equal(reply.statusCode,200);assert.match(reply.body,/可见草稿/);assert.match(reply.body,/\[DONE\]/);
  disableDuringStream=true;
  const revoked=await ask();assert.equal(revoked.statusCode,200);assert.match(revoked.body,/SKILL_NOT_FOUND/);assert.doesNotMatch(revoked.body,/可见草稿|\[DONE\]/);
  disableDuringStream=false;
  await lease.renew(good,leaseOwner,epoch,120);
  const origin=await C.app.listen({host:'127.0.0.1',port:0});
  await new Promise((resolve,reject)=>{
    const project=fileURLToPath(new URL('Raccoon.SyncProbe/Raccoon.SyncProbe.csproj',import.meta.url));
    const child=spawn('dotnet',['run','--project',project,'--',origin,'--skill',good,leaseOwner,epoch],
      {stdio:['pipe','inherit','inherit'],signal:AbortSignal.timeout(50_000),windowsHide:true});
    child.once('error',reject);child.stdin.on('error',reject);
    child.once('exit',code=>code===0?resolve():reject(new Error('Desktop Skill fixture failed: '+code)));
    child.stdin.end(JSON.stringify({email:owner.email,password:pw})+'\n');
  });
  const [audits]=await a.execute(`SELECT details_json FROM audit_log WHERE resource_type='SKILL'`);
  assert.ok(audits.length>=6);assert.doesNotMatch(JSON.stringify(audits),/已选参考|SKILL\.md|\.zip/);
  console.log('MySQL v28→v29: sandbox parser, bounded package recovery, protected read, dependency lock, single switch, rollback, and revoked model result verified.');

  if(browser!==null){
    const ui=mount(a,auth),done=new AbortController(),dir=new URL('../../admin-web/dist/',import.meta.url);
    browserDir=await mkdtemp(join(tmpdir(),'raccoon-skill-ui-'));browserFile=join(browserDir,'skill.zip');
    await writeFile(browserFile,skillZip('1.0.0',{id:'browser-skill'}));
    ui.app.get('/',async(_,reply)=>reply.type('text/html').send(await readFile(new URL('index.html',dir))));
    ui.app.get('/assets/:file',async(r,reply)=>{
      if(!/^[a-z0-9_-]+\.(js|css|svg)$/i.test(r.params.file))return reply.code(404).send();
      return reply.type(r.params.file.endsWith('.js')?'application/javascript':r.params.file.endsWith('.css')?'text/css':'image/svg+xml')
        .send(await readFile(new URL('assets/'+r.params.file,dir)));
    });
    ui.app.get('/smoke-finished',async(_,reply)=>{
      const [[row]]=await a.execute("SELECT active_version FROM skill_packages WHERE skill_id='browser-skill'");
      if(row?.active_version!=='1.0.0')return reply.code(409).send({verified:false});
      setTimeout(()=>done.abort(),100);return reply.code(204).send();
    });
    console.log('Local Skill browser fixture: '+await ui.app.listen({host:'127.0.0.1',port:browser})+'\n'+browserFile);
    await sleep(170_000,undefined,{signal:done.signal}).catch(()=>{});
    assert.ok(done.signal.aborted,'Chrome fixture was not completed');
  }
}finally{
  try{await Promise.all(apps.map(app=>app.close()));await Promise.all(pools.map(p=>p.end()));}
  finally{try{if(created)await root.query('DROP DATABASE ??',[database]);}finally{await root.end();}
    if(browserFile)await unlink(browserFile);if(browserDir)await rmdir(browserDir);}
}
