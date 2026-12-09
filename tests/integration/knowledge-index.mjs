import assert from 'node:assert/strict';
import {randomBytes,randomUUID,createHash} from 'node:crypto';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {fileURLToPath} from 'node:url';
import mysql from 'mysql2/promise';
import {AuthService} from '../../server/authz/auth-service.ts';
import {createApp} from '../../server/api/app.ts';
import {MigrationRunner} from '../../server/data/migration-runner.ts';
import {MysqlMigrationConnection} from '../../server/data/mysql-migration-connection.ts';
import {migrations} from '../../server/data/migrations.ts';
import {assertSchemaCompatible} from '../../server/data/schema-compatibility.ts';
import {BudgetService} from '../../server/data/budget-service.ts';
import {KnowledgeIndex} from '../../server/knowledge/index-jobs.ts';
import {IndexProviderError} from '../../server/knowledge/index-provider.ts';
import {registerKnowledgeIndex} from '../../server/knowledge/index-routes.ts';
import {DomainError} from '../../contracts/errors.ts';

const port=Number(process.argv[2]);
if(!Number.isInteger(port)||port<1024||port>65535)throw new Error('Provide a disposable local MySQL port.');
const options={host:'127.0.0.1',port,user:'root'},database='raccoon_index_'+randomBytes(6).toString('hex');
const root=await mysql.createConnection(options);
const digest=text=>createHash('sha256').update(text).digest('hex');
let created=false,pool,app;
try{
  await root.query('CREATE DATABASE ??',[database]);created=true;
  pool=mysql.createPool({...options,database,connectionLimit:6});
  const c=await pool.getConnection();
  try{
    const runner=new MigrationRunner(new MysqlMigrationConnection(c),database);
    await runner.apply(migrations.filter(m=>m.version<=9));
    assert.equal(await assertSchemaCompatible(pool),9);
    await runner.apply(migrations.filter(m=>m.version<=10));
    assert.equal(await assertSchemaCompatible(pool),10);
    await runner.verify(migrations.filter(m=>m.version<=10));
  }finally{c.release();}
  const vectors=new Map(),embedded=[],sizes=[],profileId=digest('profile');
  let mode='lost-receipt',disabled=false;
  let pauseFetch;
  const provider={
    async profile(){
      if(disabled)throw new DomainError('INDEX_DISABLED','test disabled',503);
      return {id:profileId,model:'text-embedding-v4',dimensions:3,rate:1_000_000n};
    },
    async fetch(_profile,ids){
      const committed=ids.filter(id=>vectors.has(id)).map(id=>vectors.get(id));
      if(pauseFetch){const pause=pauseFetch;pauseFetch=undefined;pause.enter.resolve();await pause.exit.promise;}
      return committed;
    },
    async embed(_profile,text){
      if(mode==='wrong-config')throw new IndexProviderError('INDEX_PROVIDER_AUTH',false);
      sizes.push(text.length);embedded.push(...text);
      return {vectors:text.map(()=>[0.25,0.5,0.75]),tokens:text.length*12};
    },
    async upsert(_profile,docs){
      for(const d of docs){assert.equal(d.fields.kb_id,kb);assert.equal(d.fields.tenant_id,tenant);vectors.set(d.id,d);}
      if(mode==='lost-receipt'){mode='ok';throw new IndexProviderError('INDEX_PROVIDER_TRANSPORT',true,20);}
    },
    async remove(_profile,ids){for(const id of ids)vectors.delete(id);}
  };
  const tenant='knowledge-index-test',auth=new AuthService(pool),budget=new BudgetService(pool);
  const tester=async(name,tenant)=>{
    const secret=randomBytes(16).toString('hex'),email=name+'@raccoon.test';
    const id=await auth.createUser(email,secret,tenant,randomUUID());
    await pool.execute(`INSERT INTO role_grants(grant_id,user_id,permission_code,scope_type,scope_id,granted_by)
      VALUES(?,?,'knowledge.manage','SELF',?,?)`,[randomUUID(),id,id,id]);
    return {id,headers:{authorization:'Bearer '+(await auth.login(email,secret)).accessToken},probe:{email,password:secret}};
  };
  const own=await tester('owner',tenant),peer=await tester('peer',tenant),foreign=await tester('foreign','other');
  const index=new KnowledgeIndex(pool,budget,provider);
  app=createApp(async()=>true,auth);registerKnowledgeIndex(app,auth,index);
  const kb=randomUUID(),doc=randomUUID();
  await pool.execute('INSERT INTO knowledge_libraries(kb_id,tenant_id,owner_id,name) VALUES(?,?,?,?)',[kb,tenant,own.id,'test']);
  await pool.execute(`INSERT INTO knowledge_documents(document_id,kb_id,tenant_id,owner_id,title,latest_version)
    VALUES(?,?,?,?,?,1)`,[doc,kb,tenant,own.id,'synthetic']);
  const draft=async(n,count)=>{
    const versionId=randomUUID(),sha=digest('draft '+n),fileId=randomUUID();
    await pool.execute(`INSERT INTO knowledge_files(file_id,kb_id,tenant_id,owner_id,command_id,file_name,size_bytes,sha256,
      mime,storage_id,object_key,status,expires_at,parts_json)
      VALUES(?,?,?,?,?,'test.txt',100,?,'text/plain',?,?,'AVAILABLE',UTC_TIMESTAMP(3),'[]')`,
    [fileId,kb,tenant,own.id,randomUUID(),digest('raw '+n),digest('local'),randomUUID()]);
    await pool.execute(`INSERT INTO knowledge_document_versions(version_id,document_id,version_no,file_id,created_by,command_id,
      state,parse_status,normalized_hash,chunk_count,next_check_at) VALUES(?,?,?,?,?,?,'DRAFT','PARSED',?,?,UTC_TIMESTAMP(3))`,
    [versionId,doc,n,fileId,own.id,randomUUID(),sha,count]);
    for(let i=1;i<=count;i++){
      const text=`版本 ${n} 的第 ${i} 个测试片段`;
      await pool.execute(`INSERT INTO knowledge_chunks(version_id,ordinal,chunk_id,content_hash,token_count,text_body,title_path,locators)
        VALUES(?,?,?,?,?,?, '[]','[]')`,[versionId,i,randomUUID(),digest(text),12,text]);
    }
    await pool.execute('UPDATE knowledge_documents SET latest_version=? WHERE document_id=?',[n,doc]);
    return {versionId,expectedVersion:n,normalizedHash:sha,approved:true,commandId:randomUUID()};
  };
  const request=(url,payload,actor=own)=>app.inject({method:'POST',url,headers:actor.headers,payload});
  const publish=(data,actor)=>request('/v1/knowledge/documents/'+doc+':publish',data,actor);
  const retry=data=>request('/v1/knowledge/documents/'+doc+':retry-index',data);
  const status=(v,actor=own)=>app.inject({method:'GET',url:'/v1/knowledge/versions/'+v.versionId+'/index',headers:actor.headers});
  const active=async()=>(await pool.execute('SELECT active_version FROM knowledge_documents WHERE document_id=?',[doc]))[0][0].active_version;
  const version1=await draft(1,11),signal=new AbortController().signal;
  assert.equal((await publish(version1,foreign)).statusCode,404);
  assert.equal((await publish(version1,peer)).statusCode,403);
  assert.equal((await publish({...version1,approved:false})).statusCode,400);
  assert.equal((await publish({...version1,normalizedHash:digest('stale')})).statusCode,409);
  assert.equal((await publish(version1)).json().code,'BUDGET_NOT_CONFIGURED');
  await pool.execute(`INSERT INTO budget_limits(tenant_id,period_start,period_end,limit_micros)
    VALUES(?,CURRENT_DATE(),CURRENT_DATE(),1000000)`,[tenant]);
  const [first,same]=await Promise.all([publish(version1),publish(version1)]);
  assert.equal(first.statusCode,202,first.body);
  assert.deepEqual(first.json(),same.json());
  const job=first.json().jobId;
  assert.equal((await status(version1,foreign)).statusCode,404);
  assert.equal(await active(),null);
  assert.equal(await index.runOne(signal),true);
  assert.equal(vectors.size,10);
  const pending=(await status(version1)).json();
  assert.equal(pending.completedChunks,0);
  assert.equal(pending.errorCode,'INDEX_PROVIDER_TRANSPORT');
  assert.equal(await index.runOne(signal),false,'provider Retry-After honoured');
  await pool.execute('UPDATE knowledge_index_jobs SET next_check_at=UTC_TIMESTAMP(3) WHERE job_id=?',[job]);
  await index.runOne(signal);
  assert.equal((await status(version1)).json().completedChunks,10);
  assert.equal(await active(),null);
  assert.deepEqual(sizes,[10],'readback reuses vectors after lost reply');
  mode='wrong-config';await index.runOne(signal);
  assert.equal((await status(version1)).json().state,'FAILED');
  assert.equal(await active(),null);
  assert.equal((await publish(version1)).json().state,'FAILED','original command replays the same job');
  const retryReq={...version1,commandId:randomUUID()};
  assert.equal((await retry(retryReq)).json().jobId,job);
  mode='ok';await index.runOne(signal);
  assert.equal((await status(version1)).json().state,'SUCCEEDED');
  assert.equal(await active(),1);
  assert.deepEqual(sizes,[10,1]);
  disabled=true;
  assert.equal((await publish(version1)).json().jobId,job);
  disabled=false;
  const version2=await draft(2,11),queued=await publish(version2);
  assert.equal(queued.statusCode,202,queued.body);
  assert.equal((await retry({...version1,commandId:randomUUID()})).statusCode,409);
  await index.runOne(signal);
  assert.equal(await active(),1,'old active version is visible while replacement builds');
  await index.runOne(signal);
  assert.equal(await active(),2);
  assert.equal(vectors.size,22,'versions have disjoint deterministic IDs');
  assert.deepEqual(sizes,[10,1,10,1]);
  assert.equal(await index.cleanupOne(signal),true);
  assert.equal(await index.cleanupOne(signal),true);
  assert.equal(await index.cleanupOne(signal),false);
  assert.equal(vectors.size,11);
  assert.ok([...vectors.values()].every(doc=>doc.fields.document_version==='2'));
  const [outbox]=await pool.query("SELECT event_type,payload_json FROM event_outbox WHERE event_type LIKE 'document.index.%'");
  assert.equal(outbox.filter(x=>x.event_type==='document.index.ready').length,2);
  assert.equal(outbox.filter(x=>x.event_type==='document.index.cleanup').length,1);
  const [billing]=await pool.query('SELECT COUNT(*) AS count,SUM(input_units) AS units FROM usage_ledger');
  assert.equal(billing[0].count,4);
  assert.equal(Number(billing[0].units),264);
  assert.equal(new Set(embedded).size,22);
  const version3=await draft(3,1),reclaim=(await publish(version3)).json();
  const pause={enter:Promise.withResolvers(),exit:Promise.withResolvers()};
  pauseFetch=pause;
  const older=index.runOne(signal);void older.catch(()=>{});
  try{
    await Promise.race([pause.enter.promise,older.then(()=>{throw Error('worker did not reach provider');})]);
    await pool.execute('UPDATE knowledge_index_jobs SET lease_until=UTC_TIMESTAMP(3) WHERE job_id=?',[reclaim.jobId]);
    await index.runOne(signal);
    assert.equal(await active(),3);
  }finally{pause.exit.resolve();await older;}
  assert.deepEqual(sizes,[10,1,10,1,1],'expired worker cannot reserve or index the same batch');
  const origin=await app.listen({host:'127.0.0.1',port:0});
  const project=fileURLToPath(new URL('Raccoon.SyncProbe/Raccoon.SyncProbe.csproj',import.meta.url));
  const child=spawn('dotnet',['run','--project',project,'--',origin,'--index-status',version3.versionId],
    {stdio:['pipe','inherit','inherit'],windowsHide:true});
  const exit=once(child,'exit',{signal:AbortSignal.timeout(45_000)});
  child.stdin.end(JSON.stringify(own.probe)+'\n');
  try{assert.equal((await exit)[0],0);}
  finally{if(child.exitCode===null)child.kill();}
  const version4=await draft(4,1);
  assert.equal((await publish(version4)).statusCode,202);
  await pool.execute(`UPDATE role_grants SET revoked_at=UTC_TIMESTAMP(3) WHERE user_id=? AND permission_code='knowledge.manage'`,[own.id]);
  assert.equal(await index.runOne(signal),true);
  const [revoked]=await pool.execute('SELECT status,error_code FROM knowledge_index_jobs WHERE version_id=?',[version4.versionId]);
  assert.deepEqual({...revoked[0]},{status:'FAILED',error_code:'INDEX_ACCESS_REVOKED'});
  assert.equal(await active(),3);
  assert.deepEqual(sizes,[10,1,10,1,1]);
  console.log('MySQL index: v9→v10, approval, budget, lease takeover, revocation, lost write reply, atomic activation and verified cleanup passed.');
}finally{
  try{await app?.close();await pool?.end();}
  finally{try{if(created)await root.query('DROP DATABASE ??',[database]);}finally{await root.end();}}
}
