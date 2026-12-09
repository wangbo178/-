import assert from 'node:assert/strict';
import {randomUUID,randomBytes,createHash} from 'node:crypto';
import mysql from 'mysql2/promise';
import {AuthService} from '../../server/authz/auth-service.ts';
import {createApp} from '../../server/api/app.ts';
import {MigrationRunner} from '../../server/data/migration-runner.ts';
import {MysqlMigrationConnection} from '../../server/data/mysql-migration-connection.ts';
import {migrations} from '../../server/data/migrations.ts';
import {assertSchemaCompatible} from '../../server/data/schema-compatibility.ts';
import {BudgetService} from '../../server/data/budget-service.ts';
import {KnowledgeGenerations} from '../../server/knowledge/generation-rebuild.ts';
import {registerKnowledgeGenerations} from '../../server/knowledge/generation-routes.ts';
import {KnowledgeIndex,vectorIdentity} from '../../server/knowledge/index-jobs.ts';
import {KnowledgeRetrieval} from '../../server/knowledge/retrieval.ts';
import {KnowledgeLifecycle} from '../../server/knowledge/lifecycle.ts';
import {KnowledgeCleanupWorker} from '../../server/knowledge/lifecycle-worker.ts';
import {IndexProviderError} from '../../server/knowledge/index-provider.ts';
import {KnowledgeIndexReconcile} from '../../server/knowledge/index-reconcile.ts';

const port=Number(process.argv[2]);
if(!Number.isInteger(port)||port<1024||port>65535)throw new Error('Provide a disposable local MySQL port.');
const options={host:'127.0.0.1',port,user:'root'},database='raccoon_generations_'+randomBytes(6).toString('hex');
const root=await mysql.createConnection(options),hash=x=>createHash('sha256').update(x).digest('hex');
let created=false,pool,locks,app;
try{
  await root.query('CREATE DATABASE ??',[database]);created=true;
  pool=mysql.createPool({...options,database,connectionLimit:6});
  locks=mysql.createPool({...options,database,connectionLimit:4});
  const c=await pool.getConnection();
  try{
    const runner=new MigrationRunner(new MysqlMigrationConnection(c),database);
    await runner.apply(migrations.filter(m=>m.version<=11));assert.equal(await assertSchemaCompatible(pool),11);
    const generationMigrations=migrations.filter(m=>m.version<=12);
    await runner.apply(generationMigrations);await runner.verify(generationMigrations);assert.equal(await assertSchemaCompatible(pool),12);
  }finally{c.release();}
  const auth=new AuthService(pool),budget=new BudgetService(pool),tenant='test-gen',kb=randomUUID(),sibling=randomUUID(),oldGen=randomUUID(),
    siblingGen=randomUUID(),targetRelease=randomUUID();
  const actor=async(name,org)=>{
    const secret=randomBytes(16).toString('hex'),email=name+'@raccoon.test';
    const id=await auth.createUser(email,secret,org,randomUUID());
    for(const code of ['knowledge.manage','knowledge.read'])
      await pool.execute(`INSERT INTO role_grants(grant_id,user_id,permission_code,scope_type,scope_id,granted_by)
        VALUES(?,?,?,'SELF',?,?)`,[randomUUID(),id,code,id,id]);
    const token=(await auth.login(email,secret)).accessToken;
    return {id,principal:await auth.authenticate(token),headers:{authorization:'Bearer '+token}};
  };
  const owner=await actor('owner',tenant),peer=await actor('peer',tenant),foreign=await actor('outside','other');
  await pool.execute('INSERT INTO budget_limits(tenant_id,period_start,period_end,limit_micros) VALUES(?,CURRENT_DATE(),CURRENT_DATE(),10000000)',[tenant]);
  const old={id:hash('old collection'),model:'text-embedding-v4',dimensions:2,rate:1_000_000n};
  const target={id:hash('new collection'),model:'text-embedding-v4',dimensions:3,rate:1_000_000n};
  for(const [id,g] of [[kb,oldGen],[sibling,siblingGen]]){
    await pool.execute('INSERT INTO knowledge_libraries(kb_id,tenant_id,owner_id,name) VALUES(?,?,?,?)',[id,tenant,owner.id,'example']);
    await pool.execute('INSERT INTO knowledge_index_catalog(kb_id,profile_id,generation) VALUES(?,?,?)',[id,old.id,g]);
  }
  const store=new Map(),searchScopes=[],embeds=[];
  let loseWrite=false,holdWrite;
  const vector=p=>Array.from({length:p.dimensions},(_,i)=>i+1);
  const provider={
    profile:async()=>target,
    profileFor:async id=>{assert.ok([old.id,target.id].includes(id));return id===old.id?old:target;},
    releaseProfile:async id=>{assert.equal(id,targetRelease);return target;},
    async embed(p,body){embeds.push(p.id);return {vectors:body.map(()=>vector(p)),tokens:body.length*3};},
    async fetch(p,ids){return ids.flatMap(id=>store.get(id)?.fields.embedding_profile_id===p.id?[store.get(id)]:[]);},
    async search(p,_v,scopes){
      assert.ok(scopes.every(s=>s.profileId===p.id));
      searchScopes.push(scopes);
      return [...store.values()].filter(v=>scopes.some(s=>s.kbId===v.fields.kb_id&&s.generation===v.fields.index_generation&&
        s.tenantId===v.fields.tenant_id&&s.profileId===v.fields.embedding_profile_id)).slice(0,20);
    },
    async upsert(p,docs){
      assert.ok(docs.every(d=>d.vector.length===p.dimensions));
      if(holdWrite){const h=holdWrite;holdWrite=undefined;h.started.resolve();await h.resume.promise;}
      for(const d of docs)store.set(d.id,d);
      if(loseWrite){loseWrite=false;throw new IndexProviderError('INDEX_PROVIDER_TRANSPORT',true,5);}
    },
    async remove(p,ids){
      for(const id of ids){assert.equal(store.get(id)?.fields.embedding_profile_id,p.id);store.delete(id);}
    }
  };
  const signals=new AbortController().signal;
  const append=async(k,g,{id=randomUUID(),n=1,ready=true,count=1}={})=>{
    const file=randomUUID(),version=randomUUID(),label='generation-test '+n,normalizedHash=hash(label);
    if(n===1)await pool.execute(`INSERT INTO knowledge_documents(document_id,kb_id,tenant_id,owner_id,title,latest_version,active_version)
      VALUES(?,?,?,?,?,1,?)`,[id,k,tenant,owner.id,label,ready?1:null]);
    else await pool.execute('UPDATE knowledge_documents SET latest_version=? WHERE document_id=?',[n,id]);
    await pool.execute(`INSERT INTO knowledge_files(file_id,kb_id,tenant_id,owner_id,command_id,file_name,size_bytes,sha256,mime,storage_id,
      object_key,status,expires_at,parts_json) VALUES(?,?,?,?,?,'test.txt',8,?,'text/plain',?,?,'AVAILABLE',UTC_TIMESTAMP(3),'[]')`,
      [file,k,tenant,owner.id,randomUUID(),hash('text'),hash('storage'),randomUUID()]);
    await pool.execute(`INSERT INTO knowledge_document_versions(version_id,document_id,version_no,file_id,created_by,command_id,state,
      parse_status,normalized_hash,chunk_count) VALUES(?,?,?,?,?,?,?,'PARSED',?,?)`,[version,id,n,file,owner.id,randomUUID(),ready?'READY':'DRAFT',normalizedHash,count]);
    if(ready)await pool.execute(`INSERT INTO knowledge_index_jobs(job_id,document_id,version_id,profile_id,generation,approved_by,status,
      completed_chunks,chunk_count,next_check_at,job_deadline) VALUES(?,?,?,?,?,?,'SUCCEEDED',?,?,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3))`,
      [randomUUID(),id,version,old.id,g,owner.id,count,count]);
    for(let i=1;i<=count;i++){
      const chunk=randomUUID();
      await pool.execute(`INSERT INTO knowledge_chunks(version_id,ordinal,chunk_id,content_hash,token_count,text_body,title_path,locators)
        VALUES(?,?,?,?,10,?,'[]','[]')`,[version,i,chunk,hash(label+i),label]);
      if(ready){
        const v=vectorIdentity({kb_id:k,tenant_id:tenant,document_id:id},n,chunk,old.id,g);
        store.set(v.id,{...v,vector:vector(old)});
      }
    }
    return {id,n,version,normalizedHash};
  };
  const a=await append(kb,oldGen,{count:12}),b=await append(sibling,siblingGen);
  const service=new KnowledgeGenerations(pool,locks,budget,provider);
  const index=new KnowledgeIndex(pool,budget,provider,locks,true),cleanup=new KnowledgeCleanupWorker(pool,locks,provider,true);
  const lifecycle=new KnowledgeLifecycle(pool),proof=async()=>({seal:JSON.stringify,open:JSON.parse});
  const searcher=new KnowledgeRetrieval(pool,budget,provider,proof,3000,true,true);
  const search=(kbIds=[kb],semantic=true)=>searcher.search(owner.principal,{kbIds,query:'generation-test',semantic},signals);
  app=createApp(async()=>true,auth);registerKnowledgeGenerations(app,auth,service);
  const path='/v1/knowledge/libraries/'+kb+'/generations',req=(method,url,who=owner,payload)=>
    app.inject({method,url,headers:who.headers,...(payload?{payload}:{})});
  const act=(id,op)=>req('POST',path+'/'+id+'/'+op);
  const start=(expectedGeneration=oldGen,mirrorRollback=false)=>({commandId:randomUUID(),approved:true,expectedGeneration,releaseId:targetRelease,mirrorRollback});
  const state=async id=>(await pool.execute('SELECT state,error_code FROM knowledge_generation_runs WHERE generation=?',[id]))[0][0];
  const drive=async id=>{
    await pool.execute('UPDATE knowledge_generation_runs SET next_at=UTC_TIMESTAMP(3) WHERE generation=?',[id]);
    assert.equal(await service.runOne(signals),true);
    return state(id);
  };
  async function until(id,wanted){
    for(let i=0;i<50;i++){
      const s=await state(id);
      if(s.state===wanted)return;
      assert.notEqual(s.state,'FAILED',JSON.stringify(s));await drive(id);
    }
    assert.fail('generation did not reach '+wanted);
  }
  const publish=d=>index.publish(owner.principal,d.id,{versionId:d.version,expectedVersion:d.n,
    normalizedHash:d.normalizedHash,commandId:randomUUID(),approved:true});
  const sources=()=>[...store.values()];
  const byGen=g=>sources().filter(v=>v.fields.index_generation===g);
  assert.equal((await req('GET',path,peer)).statusCode,404);
  assert.equal((await req('POST',path,foreign,start())).statusCode,404);
  const before=(await search()).evidence[0].evidenceToken;
  assert.equal(searchScopes.at(-1)[0].generation,oldGen);
  const input=start();
  const queued=await req('POST',path,owner,input);assert.equal(queued.statusCode,202,queued.body);
  const g=queued.json().generation;
  assert.equal((await req('POST',path,owner,input)).json().generation,g);
  assert.equal((await req('POST',path,owner,start())).statusCode,409);
  assert.equal((await act(g,'activate')).statusCode,409);
  loseWrite=true;
  assert.equal((await drive(g)).error_code,'INDEX_PROVIDER_TRANSPORT');
  const billAfterLost=embeds.length;
  await drive(g);assert.equal(embeds.length,billAfterLost);
  await until(g,'READY');
  assert.equal(byGen(g).length,12);
  assert.equal((await search()).evidence[0].documentId,a.id);
  assert.equal(searchScopes.at(-1)[0].generation,oldGen);
  // A late ordinary publication must finish and be mirrored before the switch.
  const second=await append(kb,oldGen,{id:a.id,n:2,ready:false});
  await publish(second);
  assert.equal((await act(g,'activate')).json().code,'KNOWLEDGE_GENERATION_CATCHUP');
  assert.equal(await index.runOne(signals),true);
  assert.equal((await act(g,'activate')).json().code,'KNOWLEDGE_GENERATION_CATCHUP');
  await drive(g);await until(g,'READY');
  // A deletion while the target provider is accepting the new vector must never publish it.
  const deleted=await append(kb,oldGen);
  const hold={started:Promise.withResolvers(),resume:Promise.withResolvers()};holdWrite=hold;
  const writing=drive(g);
  let remove;
  try{
    await Promise.race([hold.started.promise,writing.then(()=>{throw new Error('rebuild exited before upsert');})]);
    remove=await lifecycle.mutate(owner.principal,'DOCUMENT',deleted.id,'delete',{commandId:randomUUID(),expectedVersion:'1'});
    assert.equal(await cleanup.runOne(signals),true);
  }finally{hold.resume.resolve();await writing;}
  const seen=async id=>(await pool.execute('SELECT phase,status,error_code FROM knowledge_tombstones WHERE cleanup_id=?',[id]))[0][0];
  for(let i=0;i<22&&(await seen(remove.cleanupId)).phase!=='DERIVED';i++){
    await pool.execute('UPDATE knowledge_tombstones SET next_at=UTC_TIMESTAMP(3) WHERE cleanup_id=?',[remove.cleanupId]);
    assert.equal(await cleanup.runOne(signals),true);
    const current=await seen(remove.cleanupId);
    assert.notEqual(current.status,'FAILED',JSON.stringify(current));
  }
  assert.equal((await seen(remove.cleanupId)).phase,'DERIVED');
  assert.equal(sources().filter(x=>x.fields.document_id===deleted.id).length,0);
  await until(g,'READY');
  const sameVersion=(await search()).evidence[0].evidenceToken;
  const ready=(await act(g,'activate'));assert.equal(ready.statusCode,200,ready.body);
  assert.equal((await req('GET',path)).json().activeGeneration,g);
  const after=await search([kb,sibling]);
  assert.ok(after.evidence.some(e=>e.documentId===a.id)&&after.evidence.some(e=>e.documentId===b.id));
  assert.ok(searchScopes.slice(-2).some(s=>s[0].generation===g)&&searchScopes.slice(-2).some(s=>s[0].generation===siblingGen));
  assert.ok(after.evidence.filter(e=>e.documentId===a.id).every(x=>x.version===2));
  const cutToken=after.evidence.find(e=>e.documentId===a.id).evidenceToken;
  await assert.rejects(searcher.resolve(owner.principal,before),{code:'EVIDENCE_STALE'});
  const rollback=await act(g,'rollback');assert.equal(rollback.statusCode,200,rollback.body);
  assert.equal((await req('GET',path)).json().activeGeneration,oldGen);
  assert.equal((await search()).evidence[0].version,2);
  await assert.rejects(searcher.resolve(owner.principal,cutToken),{code:'EVIDENCE_STALE'});
  await assert.rejects(searcher.resolve(owner.principal,sameVersion),{code:'EVIDENCE_STALE'});
  await until(g,'DONE');
  assert.equal(byGen(g).length,0);
  assert.ok(byGen(oldGen).some(x=>x.fields.document_version==='2'));
  const later=(await req('POST',path,owner,start(oldGen,true))).json().generation;
  await until(later,'READY');
  assert.equal((await act(later,'activate')).statusCode,200);
  const third=await append(kb,oldGen,{id:a.id,n:3,ready:false});
  await publish(third);assert.equal(await index.runOne(signals),true);
  assert.equal((await act(later,'rollback')).json().code,'KNOWLEDGE_GENERATION_CATCHUP');
  await drive(later);
  assert.equal((await act(later,'rollback')).statusCode,200);
  assert.equal((await search()).evidence[0].version,3);
  await until(later,'DONE');
  assert.equal(byGen(later).length,0);
  const final=(await req('POST',path,owner,start())).json().generation;
  await until(final,'READY');
  assert.equal((await act(final,'activate')).statusCode,200);
  await pool.execute('UPDATE knowledge_generation_runs SET rollback_until=UTC_TIMESTAMP(3) WHERE generation=?',[final]);
  assert.equal((await act(final,'rollback')).statusCode,409);
  await until(final,'DONE');
  assert.equal(byGen(oldGen).length,0);
  assert.ok(byGen(final).some(x=>x.fields.document_version==='3'));
  assert.equal((await search()).evidence[0].version,3);
  assert.equal(byGen(siblingGen).length,1);
  const fourth=await append(kb,oldGen,{id:a.id,n:4,ready:false});
  await publish(fourth);assert.equal(await index.runOne(signals),true);
  for(let i=0;i<35;i++){
    const [jobs]=await pool.execute(`SELECT outbox_id FROM event_outbox WHERE event_type='document.index.cleanup'
      AND status='PENDING' AND aggregate_id=?`,[a.id]);
    if(!jobs.length)break;
    await pool.execute(`UPDATE event_outbox SET available_at=UTC_TIMESTAMP(3) WHERE event_type='document.index.cleanup'
      AND status='PENDING' AND aggregate_id=?`,[a.id]);
    assert.equal(await index.cleanupOne(signals),true);
  }
  assert.deepEqual(byGen(final).map(v=>v.fields.document_version),['4']);
  const [unfinished]=await pool.execute(`SELECT outbox_id FROM event_outbox WHERE event_type='document.index.cleanup' AND status<>'DONE'`);
  assert.equal(unfinished.length,0);
  const reconcile=new KnowledgeIndexReconcile(pool,provider);
  assert.equal(await reconcile.runOne(signals),true);
  assert.equal(await reconcile.runOne(signals),true);
  assert.equal((await req('GET',path)).json().reconciliation.status,'OK');
  const victim=byGen(final)[0];
  store.delete(victim.id);
  const calls=embeds.length;
  await pool.execute('UPDATE knowledge_generation_checks SET next_at=UTC_TIMESTAMP(3) WHERE kb_id=?',[kb]);
  assert.equal(await reconcile.runOne(signals),true);
  const report=(await req('GET',path)).json().reconciliation;
  assert.equal(report.status,'DRIFT');
  assert.equal(report.errorCode,'INDEX_RECONCILE_VECTORS');
  assert.equal(report.documentId,a.id);
  assert.equal(embeds.length,calls);
  assert.ok(!store.has(victim.id));
  const aborted=(await req('POST',path,owner,start(final))).json().generation;
  await drive(aborted);
  assert.equal(byGen(aborted).length,1);
  assert.equal((await act(aborted,'cancel')).statusCode,200);
  await until(aborted,'DONE');
  assert.equal(byGen(aborted).length,0);
  assert.equal((await req('GET',path)).json().activeGeneration,final);
  const repair=(await req('POST',path,owner,start(final))).json().generation;
  await until(repair,'READY');assert.equal((await act(repair,'activate')).statusCode,200);
  assert.equal((await req('GET',path)).json().reconciliation,null);
  assert.equal(await reconcile.runOne(signals),true);
  assert.equal((await req('GET',path)).json().reconciliation.status,'OK');
  console.log('MySQL knowledge generation: v11→v12, live catch-up, multi-profile RRF, deletion fencing, rollback, and exact retirement passed.');
  console.log('MySQL knowledge reconciliation: generation-bound samples and missing-vector reporting without embedding passed.');
}finally{
  await app?.close();await locks?.end();await pool?.end();
  if(created)await root.query('DROP DATABASE ??',[database]);
  await root.end();
}
