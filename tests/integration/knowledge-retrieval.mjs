import assert from 'node:assert/strict';
import {generateKeyPairSync,randomBytes,randomUUID,createHash} from 'node:crypto';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {fileURLToPath} from 'node:url';
import mysql from 'mysql2/promise';
import {createApp} from '../../server/api/app.ts';
import {AuthService} from '../../server/authz/auth-service.ts';
import {BudgetService} from '../../server/data/budget-service.ts';
import {MigrationRunner} from '../../server/data/migration-runner.ts';
import {MysqlMigrationConnection} from '../../server/data/mysql-migration-connection.ts';
import {migrations} from '../../server/data/migrations.ts';
import {KnowledgeRetrieval} from '../../server/knowledge/retrieval.ts';
import {registerKnowledgeRetrieval} from '../../server/knowledge/retrieval-routes.ts';
import {vectorIdentity} from '../../server/knowledge/index-jobs.ts';
import {vectorFilter} from '../../server/knowledge/index-provider.ts';
import {evidenceIdentity} from '../../server/knowledge/evidence-proof.ts';
import {PrivateKeyRing} from '../../server/config/crypto.ts';
import {ModelGateway} from '../../server/model/gateway.ts';
import {AnalysisLeases} from '../../server/data/analysis-leases.ts';
import {DomainError} from '../../contracts/errors.ts';
import {Insights} from '../../server/data/insights.ts';
import {EventCommitter} from '../../server/data/event-committer.ts';
import {KnowledgeLifecycle} from '../../server/knowledge/lifecycle.ts';
import {KnowledgeCleanupWorker} from '../../server/knowledge/lifecycle-worker.ts';

const port=Number(process.argv[2]);
if(!Number.isInteger(port)||port<1024||port>65535)throw new Error('Provide a disposable local MySQL port.');
const options={host:'127.0.0.1',port,user:'root'},database='raccoon_retrieval_'+randomBytes(6).toString('hex');
const root=await mysql.createConnection(options);
let created=false,pool,app;
const hash=text=>createHash('sha256').update(text).digest('hex');
try{
  await root.query('CREATE DATABASE ??',[database]);created=true;
  pool=mysql.createPool({...options,database,connectionLimit:6});
  const c=await pool.getConnection();
  try{await new MigrationRunner(new MysqlMigrationConnection(c),database).apply(migrations,true);}
  finally{c.release();}
  const {privateKey}=generateKeyPairSync('rsa',{modulusLength:2048,privateKeyEncoding:{type:'pkcs8',format:'pem'},
    publicKeyEncoding:{type:'spki',format:'pem'}});
  const ring=new PrivateKeyRing({test:privateKey});
  const proof=evidenceIdentity({execute:async()=>[[{active_key_id:'test',public_key_fingerprint:ring.fingerprint('test')}]]},
    {systemSnapshot:async()=>({values:{'encryption.activeProfileId':'test'}})},ring);
  const tenant='retrieval-test',profileId=hash('profile'),auth=new AuthService(pool,true),budget=new BudgetService(pool);
  const actor=async(email,tenant)=>{
    const secret=randomBytes(24).toString('hex');
    const id=await auth.createUser(email,secret,tenant,randomUUID());
    await pool.execute(`INSERT INTO role_grants(grant_id,user_id,permission_code,scope_type,scope_id,granted_by)
      VALUES(?,?,'knowledge.read','SELF',?,?)`,[randomUUID(),id,id,id]);
    return {id,headers:{authorization:'Bearer '+(await auth.login(email,secret)).accessToken},probe:{email,password:secret}};
  };
  const owner=await actor('owner@example.test',tenant),foreign=await actor('foreign@example.test','other-tenant'),
    other=await actor('other@example.test',tenant);
  const library=async(id,org)=>{
    const kb=randomUUID(),generation=randomUUID();
    await pool.execute('INSERT INTO knowledge_libraries(kb_id,tenant_id,owner_id,name) VALUES(?,?,?,?)',[kb,org,id,'测试资料']);
    await pool.execute('INSERT INTO knowledge_index_catalog(kb_id,profile_id,generation) VALUES(?,?,?)',[kb,profileId,generation]);
    return {kb,generation,org,id};
  };
  const mine=await library(owner.id,tenant),theirs=await library(other.id,tenant),external=await library(foreign.id,'other-tenant');
  const documents=async(k,body,{active=1,version=1}={})=>{
    const doc=randomUUID(),file=randomUUID(),v=randomUUID(),chunk=randomUUID();
    await pool.execute(`INSERT INTO knowledge_documents(document_id,kb_id,tenant_id,owner_id,title,latest_version,active_version)
      VALUES(?,?,?,?,?,?,?)`,[doc,k.kb,k.org,k.id,'设备保修',Math.max(active??0,version),active]);
    await pool.execute(`INSERT INTO knowledge_files(file_id,kb_id,tenant_id,owner_id,command_id,file_name,size_bytes,sha256,mime,
      storage_id,object_key,status,expires_at,parts_json) VALUES(?,?,?,?,?,'test.txt',8,?,'text/plain',?,?,'AVAILABLE',UTC_TIMESTAMP(3),'[]')`,
    [file,k.kb,k.org,k.id,randomUUID(),hash(body),hash('storage'),randomUUID()]);
    await pool.execute(`INSERT INTO knowledge_document_versions(version_id,document_id,version_no,file_id,created_by,command_id,state,
      parse_status,normalized_hash,chunk_count,next_check_at) VALUES(?,?,?,?,?,?,'READY','PARSED',?,1,UTC_TIMESTAMP(3))`,
    [v,doc,version,file,k.id,randomUUID(),hash(body)]);
    await pool.execute(`INSERT INTO knowledge_index_jobs(job_id,document_id,version_id,profile_id,generation,approved_by,status,
      completed_chunks,chunk_count,next_check_at,job_deadline) VALUES(?,?,?,?,?,?,'SUCCEEDED',1,1,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3))`,
    [randomUUID(),doc,v,profileId,k.generation,k.id]);
    await pool.execute(`INSERT INTO knowledge_chunks(version_id,ordinal,chunk_id,content_hash,token_count,text_body,title_path,locators)
      VALUES(?,1,?,?,10,?,'[]',?)`,[v,chunk,hash(body),body,JSON.stringify([{kind:'lines',start:3,end:4}])]);
    return {doc,chunk,identity:vectorIdentity({document_id:doc,kb_id:k.kb,tenant_id:k.org},version,chunk,profileId,k.generation)};
  };
  const a=await documents(mine,'编号 XT-2026 绝缘设备，保修三年。');
  const b=await documents(mine,'保险条款：售后服务延续36个月。');
  const stale=await documents(mine,'XT-2026 不应返回旧版。',{active:2});
  const unpublished=await documents(mine,'XT-2026 未发布的草稿。',{active:null});
  const hidden=await documents(theirs,'XT-2026 同租户越权文本。');
  const cross=await documents(external,'XT-2026 跨租户越权文本。');
  let calls=0,mode='normal',rankInput=[];
  const provider={
    profile:async()=>({id:profileId,model:'text-embedding-v4',dimensions:3,rate:1000000n}),
    embed:async()=>{calls++;return {vectors:[[0.25,0.5,0.75]],tokens:9};},
    async search(p,_vec,scopes){
      assert.ok(scopes.every(s=>s.kbId===mine.kb||mode==='assigned'&&s.kbId===theirs.kb));
      assert.match(vectorFilter(scopes,p.id),new RegExp(mine.generation));
      return [stale.identity,unpublished.identity,hidden.identity,cross.identity,b.identity,a.identity,a.identity];
    },
    rankProfile:async()=>({model:'qwen3-rerank',rate:1000000n}),
    async rerank(_p,_query,texts,signal){
      rankInput=texts;
      if(mode==='timeout')await new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
      if(mode==='revoke')await pool.execute('UPDATE users SET authz_epoch=authz_epoch+1 WHERE user_id=?',[owner.id]);
      return {scores:texts.map(t=>t.includes('保险')?0.95:0.1),tokens:30};
    }
  };
  await pool.execute(`INSERT INTO budget_limits(tenant_id,period_start,period_end,limit_micros)
    VALUES(?,CURRENT_DATE(),CURRENT_DATE(),1000000)`,[tenant]);
  const service=new KnowledgeRetrieval(pool,budget,provider,proof,900,true,true,undefined,true);
  app=createApp(async()=>true,auth);registerKnowledgeRetrieval(app,auth,service);
  const meeting=randomUUID(),leases=new AnalysisLeases(pool),insights=new Insights(pool,service,true),segment=randomUUID();
  await pool.execute("INSERT INTO meetings(meeting_id,tenant_id,owner_id,status,started_at,last_event_seq) VALUES(?,?,?,'ACTIVE',UTC_TIMESTAMP(3),1)",
    [meeting,tenant,owner.id]);
  await pool.execute(`INSERT INTO meeting_events(meeting_id,event_seq,event_id,producer_id,producer_epoch,producer_seq,kind,payload_json,created_at)
    VALUES(?,1,?,?,1,1,'transcript.final',?,UTC_TIMESTAMP(3))`,[meeting,randomUUID(),meeting,JSON.stringify({
      segment_id:segment,revision:1,source:'remote',text:'需要核对设备的售后期限',start_ms:10,end_ms:100})]);
  for(const code of ['meeting.read','meeting.event.write','knowledge.manage'])await pool.execute(`INSERT INTO role_grants
    (grant_id,user_id,permission_code,scope_type,scope_id,granted_by) VALUES(?,?,?,'SELF',?,?)`,[randomUUID(),owner.id,code,owner.id,owner.id]);
  let modelMode='normal',modelCalls=0;
  new ModelGateway({auth:t=>auth.authenticate(t),check:async(p,id)=>{
    if(p.userId!==owner.id||id!==meeting)throw new DomainError('MEETING_NOT_FOUND','会议不存在',404);
  },claim:async()=>async()=>{},leases,budget,knowledge:service,deepKnowledge:service,
  sources:insights.load.bind(insights),receipt:insights.receipt.bind(insights),publish:insights.publish.bind(insights),
  confirm:insights.confirm.bind(insights),savedKnowledge:insights.knowledgeView.bind(insights),
  profile:async()=>({model:'qwen-test',workspace:'ws-test',releaseId:'test',url:'http://127.0.0.1',secretId:'unused',
    secretVersion:1,inputRate:1000n,outputRate:1000n}),key:async()=>'fake-key',
  fetch:async(_url,init)=>{
    modelCalls++;
    const context=JSON.parse(init.body).messages[1].content;
    assert.match(context,/三年/);
    assert.doesNotMatch(context,/越权|旧版|evidenceToken/);
    const modelInput=JSON.parse(context.split('\n').at(-1));
    const isDeep=Object.hasOwn(modelInput,'focus');
    const ids=[modelMode.includes('bogus')?randomUUID():a.chunk];
    if(modelMode.includes('stale'))await pool.execute("UPDATE knowledge_libraries SET status='DISABLED' WHERE kb_id=?",[mine.kb]);
    const refs=[{id:segment,revision:1}];
    const text=JSON.stringify(isDeep?{kind:'deep',text:'保修三年（私有背景）',refs,
      items:[{kind:'decision',text:'核对三年保修',refs,alternatives:[]}],knowledgeRefs:ids}:{text:'保修三年',refs:[],knowledgeRefs:ids});
    const stream=[{choices:[{index:0,delta:{content:text}}]},{choices:[{index:0,delta:{},finish_reason:'stop'}]},
      {choices:[],usage:{prompt_tokens:30,completion_tokens:10,total_tokens:40}},'[DONE]'];
    return new Response(stream.map(x=>'data: '+(typeof x==='string'?x:JSON.stringify(x))+'\n\n').join(''),
      {headers:{'content-type':'text/event-stream'}});
  }}).register(app);
  const search=(ids,semantic=true,actor=owner)=>app.inject({method:'POST',url:'/v1/retrieval/search',headers:actor.headers,
    payload:{query:'XT-2026 保修',kbIds:ids,semantic}});
  const open=(token,actor=owner)=>app.inject({method:'POST',url:'/v1/retrieval/evidence',headers:actor.headers,payload:{evidenceToken:token}});
  assert.equal((await search([])).json().evidence.length,0);
  assert.equal((await search([theirs.kb,external.kb])).json().evidence.length,0);
  assert.equal(calls,0,'no cloud calls without authorized scope');
  assert.throws(()=>vectorFilter([{tenantId:"test' OR 1=1",kbId:mine.kb,generation:mine.generation,profileId}],profileId));
  const exact=(await search([mine.kb],false)).json();
  assert.equal(exact.keywordMode,'exact_terms');
  assert.deepEqual(exact.evidence.map(x=>x.chunkId),[a.chunk]);
  const merged=await search([mine.kb,theirs.kb,external.kb]);
  assert.equal(merged.statusCode,200,merged.body);
  assert.equal(merged.json().rerankApplied,true);
  assert.deepEqual(merged.json().evidence.map(x=>x.chunkId),[b.chunk,a.chunk]);
  assert.ok(rankInput.length===2&&rankInput.every(t=>!t.includes('越权')&&!t.includes('旧版')&&!t.includes('草稿')));
  const token=merged.json().evidence[0].evidenceToken;
  assert.equal((await open(token)).json().chunkId,b.chunk);
  assert.equal((await open(token,other)).statusCode,409);
  assert.equal((await open(token.slice(0,8)+'a'+token.slice(9))).statusCode,409);
  const [ledger]=await pool.execute('SELECT SUM(input_units) units FROM usage_ledger WHERE tenant_id=?',[tenant]);
  assert.equal(Number(ledger[0].units),39);
  const origin=await app.listen({host:'127.0.0.1',port:0});
  const project=fileURLToPath(new URL('Raccoon.SyncProbe/Raccoon.SyncProbe.csproj',import.meta.url));
  const child=spawn('dotnet',['run','--project',project,'--',origin,'--retrieval',meeting,segment],
    {stdio:['pipe','inherit','inherit'],windowsHide:true});
  const exit=once(child,'exit',{signal:AbortSignal.timeout(45000)});
  child.stdin.end(JSON.stringify(owner.probe)+'\n');
  try{assert.equal((await exit)[0],0);}
  finally{if(child.exitCode===null)child.kill();}
  assert.equal(modelCalls,2);

  const ownerId=randomUUID(),lease=await leases.acquire(meeting,ownerId);
  const model=proof=>fetch(origin+'/v1/model/chat/completions',{method:'POST',headers:{...owner.headers,'content-type':'application/json'},
    body:JSON.stringify({meetingId:meeting,ownerId,epoch:lease.epoch,taskId:randomUUID(),messages:[{role:'user',content:'设备保修？'}],
      stream:true,knowledgeEvidence:[proof]}),signal:AbortSignal.timeout(5000)});
  const part=merged.json().evidence.find(x=>x.chunkId===a.chunk).evidenceToken;
  assert.equal((await model('wrong-evidence-token')).status,409);
  assert.equal(modelCalls,2);
  modelMode='bogus';const invalidAnswer=await (await model(part)).text();
  assert.match(invalidAnswer,/INVALID_EVIDENCE/);
  assert.doesNotMatch(invalidAnswer,/保修三年/,'invalid cited answer is never streamed');
  modelMode='stale';const changedAnswer=await (await model(part)).text();
  assert.match(changedAnswer,/EVIDENCE_STALE/);
  assert.doesNotMatch(changedAnswer,/保修三年/,'revoked evidence prevents delivery');
  await pool.execute("UPDATE knowledge_libraries SET status='ACTIVE' WHERE kb_id=?",[mine.kb]);
  await leases.release(meeting,ownerId,lease.epoch);
  mode='timeout';
  const fallback=(await search([mine.kb])).json();
  assert.deepEqual(fallback.evidence.map(x=>x.chunkId),[a.chunk,b.chunk]);
  assert.equal(fallback.rerankApplied,false);
  assert.ok(fallback.missingStages.includes('rerank'));
  await pool.execute(`INSERT INTO role_grants(grant_id,user_id,permission_code,scope_type,scope_id,granted_by)
    VALUES(?,?,'knowledge.read','ASSIGNED_KBS',?,?)`,[randomUUID(),owner.id,theirs.kb,other.id]);
  mode='assigned';
  const shared=(await search([mine.kb,theirs.kb,external.kb])).json();
  assert.ok(shared.evidence.some(x=>x.chunkId===hidden.chunk),'assigned KB grants access within the tenant');
  assert.ok(!shared.evidence.some(x=>x.chunkId===cross.chunk));
  const sharedToken=shared.evidence.find(x=>x.chunkId===hidden.chunk).evidenceToken;
  await pool.execute("UPDATE role_grants SET revoked_at=UTC_TIMESTAMP(3) WHERE user_id=? AND scope_type='ASSIGNED_KBS'",[owner.id]);
  assert.equal((await open(sharedToken)).statusCode,409);
  await pool.execute("UPDATE knowledge_libraries SET status='DISABLED' WHERE kb_id=?",[mine.kb]);
  assert.equal((await open(token)).statusCode,409);
  assert.equal((await search([mine.kb])).json().evidence.length,0);
  await pool.execute("UPDATE knowledge_libraries SET status='ACTIVE' WHERE kb_id=?",[mine.kb]);
  mode='normal';
  const deepLease=await leases.acquire(meeting,ownerId);
  const deepTask=(taskId,kb=mine.kb)=>app.inject({method:'POST',url:'/v1/model/chat/completions',headers:owner.headers,
    payload:{meetingId:meeting,ownerId,epoch:deepLease.epoch,taskId,stream:true,purpose:'deep',focus:'XT-2026 保修',
      messages:[{role:'user',content:'分析'}],sourceRefs:[{id:segment,revision:1}],knowledgeKbId:kb}});
  assert.equal((await deepTask(randomUUID(),external.kb)).statusCode,403);
  modelMode='deep-bogus';
  const deepBogus=await deepTask(randomUUID());
  assert.match(deepBogus.body,/INVALID_EVIDENCE/);
  assert.doesNotMatch(deepBogus.body,/私有背景/);
  modelMode='deep-stale';
  const midRevocation=await deepTask(randomUUID());
  assert.match(midRevocation.body,/EVIDENCE_STALE/);
  assert.doesNotMatch(midRevocation.body,/私有背景/);
  await pool.execute("UPDATE knowledge_libraries SET status='ACTIVE' WHERE kb_id=?",[mine.kb]);
  modelMode='deep-ok';
  const task=randomUUID(),modelResult=await deepTask(task);
  const asJson=modelResult.body.split('\n').filter(s=>s.startsWith('data: {')).map(s=>JSON.parse(s.slice(6)));
  const result=asJson.find(x=>x.choices?.[0]?.delta?.content)?.choices[0].delta.content;
  assert.ok(result,modelResult.body);
  const draft=JSON.parse(result);
  assert.deepEqual(draft.knowledgeRefs,[a.chunk]);
  const privatePath='/v1/meetings/'+meeting+'/insights/'+task+'/knowledge';
  const view=(suffix='')=>app.inject({method:'GET',url:privatePath+suffix,headers:owner.headers});
  const pub=()=>app.inject({method:'POST',url:'/v1/meetings/'+meeting+'/insights',headers:owner.headers,
    payload:{ownerId,epoch:deepLease.epoch,taskId:task,draft}});
  assert.deepEqual((await view('?check=true')).json(),{active:true});
  const saved=await pub();assert.equal(saved.statusCode,200,saved.body);
  assert.deepEqual((await pub()).json(),saved.json());
  assert.equal((await view()).json().draft.text,draft.text);
  assert.deepEqual((await view()).json().sources.map(x=>x.chunkId),[a.chunk]);
  const commandId=randomUUID();
  const confirm=()=>app.inject({method:'POST',url:'/v1/meetings/'+meeting+'/decisions:confirm',headers:owner.headers,
    payload:{commandId,insightId:task,insightVersion:saved.json().eventSeq,itemIndex:0,expectedRowVersion:'0',text:'私有确认内容'}});
  const confirmed=await confirm();assert.equal(confirmed.statusCode,200,confirmed.body);
  assert.deepEqual((await confirm()).json(),confirmed.json());
  assert.equal((await view()).json().confirmed[0].text,'私有确认内容');
  const p=await auth.authenticate(owner.headers.authorization.slice(7)),events=new EventCommitter(pool);
  const sync=await events.readAfter(p,meeting,'0');
  assert.doesNotMatch(JSON.stringify(sync),/私有背景|私有确认内容/);
  assert.equal(sync.events.find(x=>x.eventId===task).kind,'insight.knowledge_saved');
  const lifecycle=new KnowledgeLifecycle(pool);
  await lifecycle.mutate(p,'LIBRARY',mine.kb,'disable',{expectedVersion:'1',commandId:randomUUID()});
  assert.equal((await view()).json().code,'EVIDENCE_STALE');
  assert.equal((await pub()).statusCode,409);
  assert.equal((await confirm()).statusCode,409);
  await lifecycle.mutate(p,'LIBRARY',mine.kb,'resume',{expectedVersion:'2',commandId:randomUUID()});
  assert.equal((await view()).statusCode,409,'reactivation must not restore access to the old derived result');
  const {cleanupId}=await lifecycle.mutate(p,'DOCUMENT',a.doc,'delete',{expectedVersion:'1',commandId:randomUUID()});
  const cleanup=new KnowledgeCleanupWorker(pool,pool,{...provider,fetch:async()=>[]},true,true);
  for(let i=0;i<10;i++){
    const [remaining]=await pool.execute('SELECT task_id FROM knowledge_insight_results WHERE task_id=?',[task]);
    if(!remaining.length)break;
    await pool.execute('UPDATE knowledge_tombstones SET next_at=UTC_TIMESTAMP(3) WHERE cleanup_id=?',[cleanupId]);
    assert.equal(await cleanup.runOne(new AbortController().signal),true);
  }
  assert.equal((await pool.execute('SELECT COUNT(*) n FROM knowledge_insight_results'))[0][0].n,0);
  assert.equal((await pool.execute('SELECT COUNT(*) n FROM knowledge_insight_confirmations'))[0][0].n,0);
  await leases.release(meeting,ownerId,deepLease.epoch);
  // Keep a second active candidate so the final epoch-race regression still reaches rerank.
  await documents(mine,'XT-2026 续期。');
  mode='revoke';
  assert.equal((await search([mine.kb])).statusCode,401);
  console.log('Retrieval MySQL: ACL, stale and cross-tenant vector rejection, keyword, RRF, rerank usage and timeout, signed references and revocation passed.');
  console.log('Deep analysis MySQL: knowledge opt-in, in-flight revocation, forged citations, protected saving, confirmation, and deletion passed.');
}finally{
  try{await app?.close();await pool?.end();}
  finally{try{if(created)await root.query('DROP DATABASE ??',[database]);}finally{await root.end();}}
}
