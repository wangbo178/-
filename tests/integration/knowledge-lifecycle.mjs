import assert from 'node:assert/strict';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import mysql from 'mysql2/promise';
import {createApp} from '../../server/api/app.ts';
import {AuthService} from '../../server/authz/auth-service.ts';
import {BudgetService} from '../../server/data/budget-service.ts';
import {MigrationRunner} from '../../server/data/migration-runner.ts';
import {MysqlMigrationConnection} from '../../server/data/mysql-migration-connection.ts';
import {assertSchemaCompatible} from '../../server/data/schema-compatibility.ts';
import {migrations} from '../../server/data/migrations.ts';
import {KnowledgeLifecycle} from '../../server/knowledge/lifecycle.ts';
import {KnowledgeCleanupWorker} from '../../server/knowledge/lifecycle-worker.ts';
import {registerKnowledgeLifecycle} from '../../server/knowledge/lifecycle-routes.ts';
import {KnowledgeIndex,vectorIdentity} from '../../server/knowledge/index-jobs.ts';
import {IndexProviderError} from '../../server/knowledge/index-provider.ts';
import {KnowledgeFiles} from '../../server/knowledge/files.ts';
import {KnowledgeDocuments} from '../../server/knowledge/documents.ts';
import {KnowledgeRetrieval} from '../../server/knowledge/retrieval.ts';
import {exportTombstones,replayTombstones,requireTombstoneReplay} from '../../server/knowledge/restore.ts';

const port=Number(process.argv[2]);
if(!Number.isInteger(port)||port<1024||port>65535)throw new Error('Provide a disposable local MySQL port.');
const options={host:'127.0.0.1',port,user:'root'},database='raccoon_cleanup_'+randomBytes(6).toString('hex');
const snapshot=database+'_restore';
const root=await mysql.createConnection(options);
const hash=s=>createHash('sha256').update(s).digest('hex');
const pass=()=>Promise.withResolvers();
let created=false,restored=false,pool,locks,app,isolated;
try{
  await root.query('CREATE DATABASE ??',[database]);created=true;
  pool=mysql.createPool({...options,database,connectionLimit:6});
  locks=mysql.createPool({...options,database,connectionLimit:4});
  const c=await pool.getConnection();
  try{
    const runner=new MigrationRunner(new MysqlMigrationConnection(c),database);
    await runner.apply(migrations.filter(m=>m.version<=10));
    assert.equal(await assertSchemaCompatible(pool),10);
    await runner.apply(migrations.filter(m=>m.version<=11));
    await runner.verify(migrations.filter(m=>m.version<=11));
    assert.equal(await assertSchemaCompatible(pool),11);
  }finally{c.release();}
  const auth=new AuthService(pool),budget=new BudgetService(pool);
  const tenant='cleanup-test',kb=randomUUID(),generation=randomUUID(),profileId=hash('profile'),storageId=hash('storage');
  const actor=async(name,org,scope='SELF')=>{
    const secret=randomBytes(20).toString('hex'),email=name+'@raccoon.test';
    const id=await auth.createUser(email,secret,org,randomUUID());
    const grantId=randomUUID();
    for(const [g,code] of [[grantId,'knowledge.manage'],[randomUUID(),'knowledge.read']])
      await pool.execute(`INSERT INTO role_grants(grant_id,user_id,permission_code,scope_type,scope_id,granted_by)
        VALUES(?,?,?,?,?,?)`,[g,id,code,scope,scope==='SELF'?id:scope==='TENANT'?org:kb,id]);
    const token=(await auth.login(email,secret)).accessToken;
    return {id,grantId,principal:await auth.authenticate(token),headers:{authorization:'Bearer '+token}};
  };
  const owner=await actor('owner',tenant),peer=await actor('peer',tenant),other=await actor('other','different','TENANT'),
    assigned=await actor('assigned',tenant,'ASSIGNED_KBS');
  await pool.execute('INSERT INTO knowledge_libraries(kb_id,tenant_id,owner_id,name) VALUES(?,?,?,?)',[kb,tenant,owner.id,'cleanup']);
  await pool.execute('INSERT INTO knowledge_index_catalog(kb_id,profile_id,generation) VALUES(?,?,?)',[kb,profileId,generation]);
  await pool.execute('INSERT INTO budget_limits(tenant_id,period_start,period_end,limit_micros) VALUES(?,CURRENT_DATE(),CURRENT_DATE(),1000000)',[tenant]);
  const signals=new AbortController().signal, objects=new Map(),vectors=new Map(),multipart=new Set();
  const addFile=async(status='AVAILABLE')=>{
    const id=randomUUID(),key='tenants/'+hash(tenant)+'/files/'+id+'/original';
    await pool.execute(`INSERT INTO knowledge_files(file_id,kb_id,tenant_id,owner_id,command_id,file_name,size_bytes,sha256,mime,
      storage_id,object_key,status,expires_at,parts_json) VALUES(?,?,?,?,?,'sample.txt',7,?,'text/plain',?,?,?,
        DATE_ADD(UTC_TIMESTAMP(3),INTERVAL 1 DAY),'[]')`,[id,kb,tenant,owner.id,randomUUID(),hash('source'),storageId,key,status]);
    objects.set(key,7);
    return {id,key};
  };
  const doc=async(file,indexed=false)=>{
    const id=randomUUID(),version=randomUUID(),chunk=randomUUID(),body='example keyword';
    await pool.execute(`INSERT INTO knowledge_documents(document_id,kb_id,tenant_id,owner_id,title,latest_version,active_version)
      VALUES(?,?,?,?,?,1,?)`,[id,kb,tenant,owner.id,'document',indexed?1:null]);
    await pool.execute(`INSERT INTO knowledge_document_versions(version_id,document_id,version_no,file_id,created_by,command_id,state,
      parse_status,normalized_hash,chunk_count) VALUES(?,?,1,?,?,?,?, 'PARSED',?,1)`,
    [version,id,file.id,owner.id,randomUUID(),indexed?'READY':'DRAFT',hash(body)]);
    await pool.execute(`INSERT INTO knowledge_chunks(version_id,ordinal,chunk_id,content_hash,token_count,text_body,title_path,locators)
      VALUES(?,1,?,?,10,?,'[]','[]')`,[version,chunk,hash(body),body]);
    const identity={...vectorIdentity({document_id:id,kb_id:kb,tenant_id:tenant},1,chunk,profileId,generation),vector:[1,2,3]};
    if(indexed){
      vectors.set(identity.id,identity);
      await pool.execute(`INSERT INTO knowledge_index_jobs(job_id,document_id,version_id,profile_id,generation,approved_by,status,
        completed_chunks,chunk_count,next_check_at,job_deadline) VALUES(?,?,?,?,?,?,'SUCCEEDED',1,1,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3))`,
      [randomUUID(),id,version,profileId,generation,owner.id]);
    }
    return {id,version,chunk,identity,normalizedHash:hash(body)};
  };
  const shared=await addFile(),active=await doc(shared,true),pending=await doc(shared);
  const orphan=await addFile('UPLOADING');multipart.add(orphan.key);
  await root.query('CREATE DATABASE ??',[snapshot]);restored=true;
  isolated=mysql.createPool({...options,database:snapshot,connectionLimit:2});
  const restoreConnection=await isolated.getConnection();
  try{await new MigrationRunner(new MysqlMigrationConnection(restoreConnection),snapshot).apply(migrations.filter(m=>m.version<=11));}
  finally{restoreConnection.release();}
  for(const table of ['users','role_grants','knowledge_libraries','knowledge_index_catalog','knowledge_files','knowledge_documents',
    'knowledge_document_versions','knowledge_chunks','knowledge_index_jobs'])
    await root.query('INSERT INTO ??.?? SELECT * FROM ??.??',[snapshot,table,database,table]);
  let blockUpsert,blockFetch,failRemove=false,ignoreRemove=false,failObject=false;
  const profile={id:profileId,model:'text-embedding-v4',dimensions:3,rate:1_000_000n};
  const provider={profile:async()=>profile,cleanupProfile:async()=>profile,
    async embed(_p,text){return {vectors:text.map(()=>[1,2,3]),tokens:12};},
    async fetch(_p,ids){
      if(blockFetch){const {enter,leave}=blockFetch;blockFetch=undefined;enter.resolve();await leave.promise;}
      return ids.flatMap(id=>vectors.has(id)?[vectors.get(id)]:[]);
    },
    async upsert(_p,docs){
      if(blockUpsert){const {enter,leave}=blockUpsert;blockUpsert=undefined;enter.resolve();await leave.promise;}
      for(const d of docs)vectors.set(d.id,d);
    },
    async remove(_p,ids){
      if(failRemove){failRemove=false;throw new IndexProviderError('INDEX_THROTTLED',true,50);}
      if(ignoreRemove){ignoreRemove=false;return;}
      for(const id of ids)vectors.delete(id);
    }
  };
  const storage={id:storageId,size:async k=>objects.get(k)??null,abortUploads:async k=>{multipart.delete(k);},
    purge:async k=>{if(failObject){failObject=false;throw new Error('mock object unavailable');}objects.delete(k);}};
  const files=new KnowledgeFiles(pool,locks,async()=>storage,async()=>{throw new Error('unexpected verifier');});
  const documents=new KnowledgeDocuments(pool,files,async()=>{throw new Error('unexpected parser');});
  const index=new KnowledgeIndex(pool,budget,provider,locks),lifecycle=new KnowledgeLifecycle(pool);
  const worker=new KnowledgeCleanupWorker(pool,locks,provider);
  // Keep the RSA implementation in the retrieval fixture; a repository substitute here checks the signed payload contract.
  const proof=async()=>({seal:JSON.stringify,open:JSON.parse});
  const retrieval=new KnowledgeRetrieval(pool,budget,provider,proof,3000,true);
  const search=()=>retrieval.search(owner.principal,{query:'keyword',kbIds:[kb],semantic:false},signals);
  app=createApp(async()=>true,auth);registerKnowledgeLifecycle(app,auth,lifecycle);
  const req=(method,url,who=owner,payload)=>app.inject({method,url,headers:who.headers,...(payload?{payload}:{})});
  const lib='/v1/knowledge/libraries/'+kb+'/lifecycle/';
  const deleteDoc=d=>'/v1/knowledge/documents/'+d.id+'/lifecycle/delete';
  const input=(expectedVersion='1')=>({commandId:randomUUID(),expectedVersion});
  const state=async id=>(await pool.execute('SELECT * FROM knowledge_tombstones WHERE cleanup_id=?',[id]))[0][0];
  const tick=async id=>{
    await pool.execute("UPDATE knowledge_tombstones SET next_at=UTC_TIMESTAMP(3) WHERE cleanup_id=? AND status IN ('PENDING','RETRY')",[id]);
    assert.equal(await worker.runOne(signals),true);
    return state(id);
  };
  const until=async(id,fn)=>{
    for(let i=0;i<35;i++){const t=await state(id);if(fn(t))return t;await tick(id);}
    throw new Error('cleanup did not converge: '+JSON.stringify(await state(id)));
  };
  const cleanupList=who=>req('GET','/v1/knowledge/cleanup',who);
  const old=(await search()).evidence[0].evidenceToken;
  assert.equal((await req('POST',lib+'disable',other,input())).statusCode,404);
  assert.equal((await req('POST',lib+'disable',peer,input())).statusCode,404);
  assert.equal((await req('POST',lib+'disable',owner,input('2'))).statusCode,409);
  const off=input(),responses=await Promise.all([req('POST',lib+'disable',assigned,off),req('POST',lib+'disable',assigned,off)]);
  assert.deepEqual(responses.map(r=>r.statusCode),[200,200]);assert.deepEqual(responses[0].json(),responses[1].json());
  assert.equal((await req('POST',lib+'resume',assigned,off)).json().code,'IDEMPOTENCY_CONFLICT');
  assert.equal((await req('GET','/v1/knowledge/manage/libraries',owner)).json().libraries[0].state,'DISABLED');
  assert.equal((await search()).evidence.length,0);
  await assert.rejects(retrieval.resolve(owner.principal,old),{code:'EVIDENCE_STALE'});
  await assert.rejects(documents.preview(owner.principal,active.version,0),{code:'DOCUMENT_NOT_FOUND'});
  await pool.execute('UPDATE role_grants SET revoked_at=UTC_TIMESTAMP(3) WHERE grant_id=?',[assigned.grantId]);
  await assert.rejects(lifecycle.mutate(assigned.principal,'LIBRARY',kb,'resume',input('2')),{code:'KNOWLEDGE_RESOURCE_NOT_FOUND'});
  assert.equal((await req('POST',lib+'resume',owner,input('2'))).json().rowVersion,'3');
  assert.equal((await search()).evidence.length,1);
  await assert.rejects(retrieval.resolve(owner.principal,old),{code:'EVIDENCE_STALE'});
  assert.equal((await retrieval.resolve(owner.principal,(await search()).evidence[0].evidenceToken)).documentId,active.id);
  await index.publish(owner.principal,pending.id,{versionId:pending.version,expectedVersion:1,
    normalizedHash:pending.normalizedHash,approved:true,commandId:randomUUID()});
  const hold={enter:pass(),leave:pass()};blockUpsert=hold;
  const running=index.runOne(signals);
  try{
    await Promise.race([hold.enter.promise,running.then(()=>{throw new Error('index stopped before upsert');})]);
    const d=await req('POST',deleteDoc(pending),owner,input());
    assert.equal(d.statusCode,200,d.body);
    const id=d.json().cleanupId;
    assert.equal((await tick(id)).error_code,'INDEX_VECTOR_LOCK_BUSY');
    hold.leave.resolve();
    await running;
    assert.ok(vectors.has(pending.identity.id));
    // Simulate an expired cleanup lease during provider read. The stale worker must not remove anything.
    const pause={enter:pass(),leave:pass()};blockFetch=pause;
    const stale=tick(id);
    try{
      await Promise.race([pause.enter.promise,stale.then(()=>{throw new Error('worker stopped before fetch');})]);
      await pool.execute('UPDATE knowledge_tombstones SET lease_until=UTC_TIMESTAMP(3) WHERE cleanup_id=?',[id]);
    }finally{pause.leave.resolve();await stale;}
    assert.ok(vectors.has(pending.identity.id));
    failRemove=true;
    assert.equal((await tick(id)).error_code,'INDEX_THROTTLED');
    ignoreRemove=true;
    assert.equal((await tick(id)).error_code,'KNOWLEDGE_VECTOR_REMAINS');
    await until(id,t=>t.position_json.sweep===1&&t.position_json.version===undefined);
    // Emulate a late vendor write showing up after the first verified deletion.
    vectors.set(pending.identity.id,pending.identity);
    await until(id,t=>t.status==='DONE');
    assert.ok(!vectors.has(pending.identity.id)&&objects.has(shared.key)&&vectors.has(active.identity.id));
    assert.equal((await pool.execute('SELECT COUNT(*) n FROM knowledge_chunks WHERE version_id=?',[pending.version]))[0][0].n,0);
  }finally{hold.leave.resolve();await running;}
  assert.deepEqual((await cleanupList(other)).json().jobs,[]);
  const whole=await req('POST',lib+'delete',owner,input('3'));
  assert.equal(whole.statusCode,200,whole.body);
  const parent=whole.json().cleanupId;
  assert.equal((await search()).evidence.length,0);
  assert.equal((await req('POST',lib+'resume',owner,input('4'))).statusCode,409);
  await tick(parent);
  const child=(await cleanupList(owner)).json().jobs.find(j=>j.resourceId===active.id).cleanupId;
  await pool.execute("UPDATE knowledge_tombstones SET next_at=DATE_ADD(UTC_TIMESTAMP(3),INTERVAL 1 DAY) WHERE cleanup_id=?",[parent]);
  vectors.set(active.identity.id,{...active.identity,fields:{...active.identity.fields,tenant_id:'different'}});
  assert.equal((await tick(child)).status,'FAILED');
  assert.equal((await tick(parent)).error_code,'KNOWLEDGE_CHILD_CLEANUP_FAILED');
  assert.equal((await req('POST','/v1/knowledge/cleanup/'+child+'/retry',other)).statusCode,404);
  vectors.set(active.identity.id,active.identity);
  assert.equal((await req('POST','/v1/knowledge/cleanup/'+child+'/retry',owner)).statusCode,200);
  await until(child,t=>t.phase==='FILES');
  await tick(child);
  failObject=true;await files.runOne(signals);
  assert.equal((await tick(child)).error_code,'KNOWLEDGE_OBJECT_CLEANUP_RETRY');
  async function runObject(id){
    for(let i=0;i<2;i++){
      await pool.execute('UPDATE knowledge_files SET next_check_at=UTC_TIMESTAMP(3) WHERE file_id=?',[id]);
      assert.equal(await files.runOne(signals),true);
    }
  }
  await runObject(shared.id);
  await until(child,t=>t.status==='DONE');
  assert.equal(objects.has(shared.key),false);
  assert.equal((await req('POST','/v1/knowledge/cleanup/'+parent+'/retry',owner)).statusCode,200);
  await until(parent,t=>t.phase==='FILES');
  await tick(parent);
  await runObject(orphan.id);
  await until(parent,t=>t.status==='DONE');
  assert.equal(objects.size,0);assert.equal(vectors.size,0);assert.equal(multipart.size,0);
  assert.equal((await req('GET','/v1/knowledge/manage/libraries',owner)).json().libraries.length,0);
  for(const table of ['audit_log','event_outbox']){
    const [rows]=await pool.query('SELECT COUNT(*) AS n FROM ?? WHERE '+(table==='audit_log'?'action_code':'event_type')+
      ' LIKE ?', [table,'knowledge.cleanup.completed']);
    assert.equal(rows[0].n,3);
  }
  const recovery=new KnowledgeRetrieval(isolated,new BudgetService(isolated),provider,proof,3000,true);
  const restoredSearch=()=>recovery.search(owner.principal,{query:'keyword',kbIds:[kb],semantic:false},signals);
  assert.equal((await restoredSearch()).evidence.length,1);
  const journal=await exportTombstones(pool);
  assert.equal(journal.entries,3);
  await assert.rejects(requireTombstoneReplay(isolated,journal.digest),{code:'KNOWLEDGE_RESTORE_REQUIRED'});
  await assert.rejects(replayTombstones(isolated,Buffer.concat([journal.bytes,Buffer.from(' ')]),journal.digest,snapshot),
    {code:'KNOWLEDGE_RESTORE_INVALID'});
  await assert.rejects(replayTombstones(pool,journal.bytes,journal.digest,database),{code:'KNOWLEDGE_RESTORE_INVALID'});
  assert.equal(await replayTombstones(isolated,journal.bytes,journal.digest,snapshot),3);
  assert.equal(await replayTombstones(isolated,journal.bytes,journal.digest,snapshot),3);
  await requireTombstoneReplay(isolated,journal.digest);
  assert.equal((await restoredSearch()).evidence.length,0);
  const [restoredJobs]=await isolated.query('SELECT COUNT(*) n FROM knowledge_tombstones');
  assert.equal(restoredJobs[0].n,3);
  console.log('MySQL knowledge lifecycle: v10→v11, scoped commands, stale evidence, late writes, lease fencing, retry, shared objects and library purge passed.');
  console.log('MySQL knowledge restore: isolated snapshot, recovery receipt, digest mismatch, source refusal and replay without resurrection passed.');
}finally{
  await app?.close();
  await locks?.end();await pool?.end();await isolated?.end();
  if(restored)await root.query('DROP DATABASE ??',[snapshot]);
  if(created)await root.query('DROP DATABASE ??',[database]);
  await root.end();
}
