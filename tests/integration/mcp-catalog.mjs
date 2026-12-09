import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {setTimeout as sleep} from 'node:timers/promises';
import {EventEmitter,once} from 'node:events';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import mysql from 'mysql2/promise';
import {createApp} from '../../server/api/app.ts';
import {AuthService} from '../../server/authz/auth-service.ts';
import {AnalysisLeases} from '../../server/data/analysis-leases.ts';
import {ConfigPublisher} from '../../server/data/config-publisher.ts';
import {ConfigRepository} from '../../server/data/config-repository.ts';
import {meetingTaskExecutions} from '../../server/capabilities/meeting-tasks.ts';
import {McpManager} from '../../server/capabilities/mcp-manager.ts';
import {registerMcpAdmin} from '../../server/capabilities/mcp-routes.ts';
import {registerCapabilityExecutions} from '../../server/capabilities/routes.ts';
import {MigrationRunner} from '../../server/data/migration-runner.ts';
import {MysqlMigrationConnection} from '../../server/data/mysql-migration-connection.ts';
import {migrations} from '../../server/data/migrations.ts';
import {assertSchemaCompatible} from '../../server/data/schema-compatibility.ts';
import {seedPermissionCatalog} from '../../server/data/permission-seed.ts';

const port=Number(process.argv[2]),browser=process.argv[3]===undefined?undefined:Number(process.argv[3]);
const valid=n=>Number.isInteger(n)&&n>=1024&&n<=65535;
if(!valid(port)||browser!==undefined&&!valid(browser))throw new Error('Provide disposable loopback ports.');
const connection={host:'127.0.0.1',port,user:'root'},database='raccoon_mcp_'+randomBytes(6).toString('hex');
const root=await mysql.createConnection(connection),apps=[],pools=[];
let created=false;
try{
  await root.query('CREATE DATABASE ??',[database]);created=true;
  const pool=()=>{const p=mysql.createPool({...connection,database,connectionLimit:8});pools.push(p);return p;};
  const a=pool(),b=pool(),db=await a.getConnection();
  try{
    const runner=new MigrationRunner(new MysqlMigrationConnection(db),database);
    await runner.apply(migrations.filter(v=>v.version<=27),true);assert.equal(await assertSchemaCompatible(a),27);
    const v28=migrations.filter(v=>v.version<=28);
    await runner.apply(v28);assert.deepEqual(await runner.verify(v28),{applied:28,pending:0});
  }finally{db.release();}
  await seedPermissionCatalog(a);
  const auth=new AuthService(a,true,true),authB=new AuthService(b,true,true),pw=browser?'Local-Mcp-Fixture-Only!':randomBytes(20).toString('hex');
  const adminCodes=['admin.console.enter','extension.manage','config.read','config.publish'];
  const account=async(name,tenant,codes,scope)=>{
    const email=name+'@raccoon.test',id=await auth.createUser(email,pw,tenant,randomUUID());
    for(const code of codes)await a.execute(`INSERT INTO role_grants(grant_id,user_id,permission_code,scope_type,scope_id,granted_by)
      VALUES(?,?,?,?,?,?)`,[randomUUID(),id,code,scope,scope==='SYSTEM'?'SYSTEM':id,id]);
    return {id,token:(await auth.login(email,pw,'windows')).accessToken};
  };
  const admin=await account('mcp-admin','SYSTEM',adminCodes,'SYSTEM'),view=await account('mcp-view','SYSTEM',adminCodes.slice(0,2),'SYSTEM'),
    config=await account('mcp-config','SYSTEM',[adminCodes[0],...adminCodes.slice(2)],'SYSTEM'),
    owner=await account('mcp-owner','allowed',['meeting.read','extension.execute'],'SELF'),
    outsider=await account('mcp-outsider','other',['meeting.read','extension.execute'],'SELF');
  const initial=randomUUID(),key='extensions.mcpServers';
  await a.execute(`INSERT INTO system_config_snapshots(scope_id,release_id,values_json,active) VALUES('SYSTEM',?,'{}',1)`,[initial]);
  await a.execute(`INSERT INTO config_definitions(config_key,value_type,is_secret,apply_mode,validation_json)
    VALUES(?,'object',0,'HOT','{}')`,[key]);
  const watchers=new Map(),timeline=[],calls=[];
  const normal={type:'object',properties:{text:{type:'string',maxLength:50}},required:['text'],additionalProperties:false};
  let schema=normal,removed=false,loseNext=false;
  const response=(status,data,headers={'content-type':'application/json'})=>({status,header:k=>headers[k],
    body:(async function*(){yield Buffer.from(JSON.stringify(data));})(),close(){}});
  const transport=label=>(url,bearer)=>async req=>{
    assert.equal(url,'https://ops.example.com/mcp');
    assert.equal(await bearer(new URL(url),req.signal),'synthetic-mcp-secret');
    await assert.rejects(bearer(new URL('https://wrong.example.com/mcp'),req.signal),{code:'MCP_CREDENTIAL_NOT_AVAILABLE'});
    if(req.method==='GET'){
      const inbox=new EventEmitter();watchers.set(label,()=>inbox.emit('notify'));
      return {status:200,header:()=> 'text/event-stream',body:(async function*(){
        while(!req.signal.aborted){
          try{await once(inbox,'notify',{signal:req.signal});}catch{break;}
          yield Buffer.from('data: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\n\n');
        }
      })(),close(){}};
    }
    if(req.method==='DELETE')return response(204,null);
    const m=JSON.parse(req.body);timeline.push([label,m.method]);
    const ok=value=>response(200,{jsonrpc:'2.0',id:m.id,result:value});
    if(m.method==='initialize')return response(200,{jsonrpc:'2.0',id:m.id,result:{protocolVersion:'2025-11-25',capabilities:{tools:{listChanged:true}}}},
      {'mcp-session-id':'synthetic-session','content-type':'application/json'});
    assert.equal(req.headers['mcp-session-id'],'synthetic-session');
    if(m.method==='notifications/initialized')return response(202,null);
    if(m.method==='tools/list')return ok({tools:removed?[]:[{name:'lookup',description:'合成测试工具',inputSchema:schema,outputSchema:normal}]});
    assert.equal(m.method,'tools/call');calls.push(m.params);
    if(loseNext){loseNext=false;return response(404,null);}
    return ok({structuredContent:{text:m.params.arguments.text}});
  };
  const mount=(pool,auth,label)=>{
    const repo=new ConfigRepository(pool),mcp=new McpManager(pool,()=>repo.systemSnapshot(),new Map([['demo',{url:'https://ops.example.com/mcp',
      read:()=> 'synthetic-mcp-secret'}]]),transport(label));
    const publisher=new ConfigPublisher(pool,true,true,true),app=createApp(async()=>true,auth,undefined,publisher,
      undefined,undefined,undefined,undefined,undefined,{mcpAdminAvailable:true});
    apps.push(app);registerMcpAdmin(app,mcp,publisher);registerCapabilityExecutions(app,meetingTaskExecutions(pool,auth,undefined,
      mcp.resolve.bind(mcp),mcp.meetingTools.bind(mcp)));
    return {app,mcp};
  };
  const A=mount(a,auth,'a'),B=mount(b,authB,'b');
  const send=(app,method,url,actor=admin,payload)=>app.inject({method,url,headers:{authorization:'Bearer '+actor.token},payload});
  const body=async(p,status=200)=>{const r=await p;assert.equal(r.statusCode,status,r.body);return r.json();};
  const base='/v1/admin/mcp',server={id:'demo',url:'https://ops.example.com/mcp',credentialRef:'demo',enabled:false,tenantIds:['allowed'],tools:[]};
  const put=(data,expectedReleaseId,actor=admin)=>send(A.app,'PUT',base,actor,{expectedReleaseId,settings:{servers:[data]}});
  assert.equal((await put(server,initial,view)).statusCode,403);
  assert.equal((await send(A.app,'POST','/v1/admin/config/publish',config,{values:{[key]:{servers:[server]}},expectedReleaseId:initial})).statusCode,403);
  assert.equal((await body(put({...server,enabled:true},initial),409)).code,'MCP_REGISTER_DISABLED');
  let release=(await body(put(server,initial))).releaseId;
  assert.equal((await body(send(A.app,'GET',base,view))).servers[0].status,'DISABLED');
  const policy={name:'lookup',fingerprint:'a'.repeat(64),effect:'READ',costMicros:'0'};
  assert.equal((await body(put({...server,enabled:true,tools:[policy]},release),409)).code,'MCP_CATALOG_REVIEW_REQUIRED');
  assert.equal((await body(send(A.app,'POST',base+'/demo/probe',view))).discovered,1);assert.equal(calls.length,0);
  const observed=await body(send(A.app,'GET',base+'/demo/tools',view));
  assert.equal(observed.stale,false);assert.deepEqual(observed.tools[0].inputSchema,normal);
  policy.fingerprint=observed.tools[0].fingerprint;
  release=(await body(put({...server,enabled:true,tools:[policy]},release))).releaseId;
  const until=async(fn)=>{for(let i=0;i<160;i++){const x=await fn();if(x)return x;await sleep(30);}throw Error('Expected MCP state not reached');};
  const name='mcp/demo/lookup';
  await A.mcp.refresh();await B.mcp.refresh();
  await until(()=>A.mcp.resolve(name)&&B.mcp.resolve(name)&&watchers.has('a')&&watchers.has('b'));
  const meeting=async(actor,tenant)=>{
    const id=randomUUID(),device=randomUUID();await a.execute(`INSERT INTO meetings(meeting_id,tenant_id,owner_id,status,started_at)
      VALUES(?,?,?,'ACTIVE',UTC_TIMESTAMP(3))`,[id,tenant,actor.id]);const lease=await new AnalysisLeases(a).acquire(id,device,120);
    return {id,device,epoch:lease.epoch};
  };
  const good=await meeting(owner,'allowed'),bad=await meeting(outsider,'other');
  assert.equal((await body(send(A.app,'GET',`/v1/meetings/${good.id}/remote-tools`,owner))).tools[0].name,name);
  assert.deepEqual((await body(send(A.app,'GET',`/v1/meetings/${bad.id}/remote-tools`,outsider))).tools,[]);
  const path=(m)=>`/v1/meetings/${m.id}/tool-executions`;
  const proposal=(m)=>({executionId:randomUUID(),taskId:randomUUID(),ownerId:m.device,epoch:m.epoch,name,input:{text:'仅供测试'}});
  assert.equal((await send(A.app,'POST',path(bad),outsider,proposal(bad))).statusCode,503);
  const p=proposal(good),propose=async()=>body(send(A.app,'POST',path(good),owner,proposal(good)));
  const approve=(q,app=B.app)=>body(send(app,'POST',`${path(good)}/${q.executionId}/decision`,owner,{digest:q.digest,approved:true}));
  const dispatch=(q,app=B.app)=>send(app,'POST',`${path(good)}/${q.executionId}/dispatch`,owner);
  const q=await body(send(A.app,'POST',path(good),owner,p));await approve(q);
  const [x,y]=await Promise.all([body(dispatch(q)),body(dispatch(q,A.app))]);
  assert.equal(calls.length,1);assert.ok([x,y].some(item=>item.state==='SUCCEEDED'));assert.deepEqual(calls[0].arguments,p.input);
  const lost=await propose();await approve(lost);
  loseNext=true;
  assert.equal((await body(dispatch(lost))).state,'UNKNOWN');
  await until(()=>B.mcp.resolve(name));
  assert.equal((await body(dispatch(lost))).state,'UNKNOWN');assert.equal(calls.length,2);
  const old=await propose();await approve(old);
  schema={...normal,properties:{text:{type:'string',maxLength:51}}};watchers.get('a')(true);
  await until(async()=>{const x=await A.mcp.details('demo');return !x.stale&&x.tools[0]?.fingerprint!==policy.fingerprint;});
  assert.equal((await body(dispatch(old),409)).code,'CAPABILITY_COMMAND_CONFLICT');assert.equal(calls.length,2);
  // A removed tool that later returns with byte-identical schema does not revive the old approval.
  removed=true;watchers.get('b')(true);
  await until(async()=>{const x=await B.mcp.details('demo');return !x.stale&&x.tools.length===0;});
  removed=false;schema=normal;
  watchers.get('a')(true);watchers.get('b')(true);
  await until(()=>A.mcp.resolve(name)&&B.mcp.resolve(name));
  assert.equal((await dispatch(old)).statusCode,409);
  const noSlot=await propose();await approve(noSlot);
  const lock1=await a.getConnection(),lock2=await b.getConnection();
  try{
    await lock1.query("SELECT GET_LOCK('raccoon:mcp:demo:1',0)");await lock2.query("SELECT GET_LOCK('raccoon:mcp:demo:2',0)");
    assert.equal((await body(dispatch(noSlot))).state,'FAILED');assert.equal(calls.length,2);
  }finally{
    await lock1.query("SELECT RELEASE_LOCK('raccoon:mcp:demo:1')");await lock2.query("SELECT RELEASE_LOCK('raccoon:mcp:demo:2')");
    lock1.release();lock2.release();
  }
  const origin=await A.app.listen({host:'127.0.0.1',port:0});
  await new Promise((resolve,reject)=>{
    const project=fileURLToPath(new URL('Raccoon.SyncProbe/Raccoon.SyncProbe.csproj',import.meta.url));
    const process=spawn('dotnet',['run','--project',project,'--',origin,'--mcp',good.id,good.device,good.epoch],
      {stdio:['pipe','inherit','inherit'],signal:AbortSignal.timeout(50_000),windowsHide:true});
    process.once('error',reject);process.stdin.on('error',reject);
    process.once('exit',code=>code===0?resolve():reject(new Error('Desktop MCP fixture failed: '+code)));
    process.stdin.end(JSON.stringify({email:'mcp-owner@raccoon.test',password:pw})+'\n');
  });
  // Disable/re-enable is also a new policy observation. Use the active node with the old snapshot before refreshing it.
  const disable=(await body(put({...server,enabled:false,tools:[]},release))).releaseId;
  assert.equal((await dispatch(old)).statusCode,409);
  assert.equal((await body(send(A.app,'GET',base,view))).servers[0].status,'DISABLED');
  assert.equal((await body(send(A.app,'GET',base+'/demo/tools',view))).stale,true);
  assert.equal(calls.length,3);
  await B.mcp.refresh();
  const [[audit]]=await a.execute(`SELECT COUNT(*) AS n FROM audit_log WHERE resource_type='CONFIG_RELEASE' AND resource_id=?`,[disable]);
  assert.equal(audit.n,1);
  console.log('MySQL v27→v28: disabled registration, role gates, credential binding, tool review, tenant limits, cross-instance dispatch and changing catalog passed.');

  if(browser!==undefined){
    const done=new AbortController(),dir=new URL('../../admin-web/dist/',import.meta.url);
    const ui=mount(a,auth,'ui');
    ui.app.get('/',async(_,reply)=>reply.type('text/html').send(await readFile(new URL('index.html',dir))));
    ui.app.get('/assets/:file',async(r,reply)=>{
      if(!/^[a-z0-9_-]+\.(js|css|svg)$/i.test(r.params.file))return reply.code(404).send();
      return reply.type(r.params.file.endsWith('.js')?'application/javascript':r.params.file.endsWith('.css')?'text/css':'image/svg+xml')
        .send(await readFile(new URL('assets/'+r.params.file,dir)));
    });
    ui.app.get('/smoke-finished',async(_,reply)=>{
      const {settings,servers}=await ui.mcp.list();
      if(settings.servers[0]?.tools[0]?.fingerprint!==policy.fingerprint||!servers.some(s=>s.id==='demo'&&s.status==='READY'))
        return reply.code(409).send({verified:false});
      setTimeout(()=>done.abort(),100);return reply.code(204).send();
    });
    console.log('Local MCP browser fixture: '+await ui.app.listen({host:'127.0.0.1',port:browser}));
    await sleep(180_000,undefined,{signal:done.signal}).catch(()=>{});
    assert.ok(done.signal.aborted,'Chrome fixture was not completed');
  }
}finally{
  try{await Promise.all(apps.map(app=>app.close()));await Promise.all(pools.map(p=>p.end()));}
  finally{try{if(created)await root.query('DROP DATABASE ??',[database]);}finally{await root.end();}}
}
