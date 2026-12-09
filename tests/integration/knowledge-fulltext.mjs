import assert from 'node:assert/strict';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {performance} from 'node:perf_hooks';
import mysql from 'mysql2/promise';
import {createApp} from '../../server/api/app.ts';
import {AuthService} from '../../server/authz/auth-service.ts';
import {BudgetService} from '../../server/data/budget-service.ts';
import {MigrationRunner} from '../../server/data/migration-runner.ts';
import {MysqlMigrationConnection} from '../../server/data/mysql-migration-connection.ts';
import {assertSchemaCompatible} from '../../server/data/schema-compatibility.ts';
import {migrations} from '../../server/data/migrations.ts';
import {KnowledgeRetrieval,hasNgramBigram,ngramQuery} from '../../server/knowledge/retrieval.ts';
import {registerKnowledgeRetrieval} from '../../server/knowledge/retrieval-routes.ts';

const port=Number(process.argv[2]),large=process.argv.includes('--100k');
if(!Number.isInteger(port)||port<1024||port>65535)throw new Error('Provide a disposable local MySQL port.');
const options={host:'127.0.0.1',port,user:'root'},db='raccoon_ngram_'+randomBytes(6).toString('hex');
const root=await mysql.createConnection(options);
const hash=s=>createHash('sha256').update(s).digest('hex'),profile=hash('profile');
let pool,app,created=false;
try{
  await root.query('CREATE DATABASE ??',[db]);created=true;
  pool=mysql.createPool({...options,database:db,connectionLimit:10});
  const c=await pool.getConnection(),runner=new MigrationRunner(new MysqlMigrationConnection(c),db);
  try{
    await runner.apply(migrations.filter(x=>x.version<=12));
    assert.equal((await runner.plan(migrations)).find(m=>m.version===13).maintenance,true);
    await assert.rejects(runner.apply(migrations),{code:'MIGRATION_REQUIRES_WINDOW'});
    assert.equal(await assertSchemaCompatible(pool),12);
    assert.equal(await hasNgramBigram(pool),true);
    const auth=new AuthService(pool),primary='lexical-test',external='lexical-external',profiles={};
    async function actor(name,tenant){
      const password=randomBytes(20).toString('hex'),email=name+'@example.test';
      const id=await auth.createUser(email,password,tenant,randomUUID());
      await pool.execute(`INSERT INTO role_grants(grant_id,user_id,permission_code,scope_type,scope_id,granted_by)
        VALUES(?,?,'knowledge.read','SELF',?,?)`,[randomUUID(),id,id,id]);
      return {id,tenant,token:(await auth.login(email,password)).accessToken};
    }
    const people=await Promise.all(Array.from({length:large?4:1},(_,i)=>actor('reader'+i,primary)));
    const peer=await actor('peer',primary),outsider=await actor('external',external);
    for(const user of people)await pool.execute(`INSERT INTO role_grants(grant_id,user_id,permission_code,scope_type,scope_id,granted_by)
      VALUES(?,?,'knowledge.read','TENANT',?,?)`,[randomUUID(),user.id,primary,user.id]);
    const kb=async who=>{
      const id=randomUUID(),generation=randomUUID();
      await pool.execute('INSERT INTO knowledge_libraries(kb_id,tenant_id,owner_id,name) VALUES(?,?,?,?)',[id,who.tenant,who.id,'test']);
      await pool.execute('INSERT INTO knowledge_index_catalog(kb_id,profile_id,generation) VALUES(?,?,?)',[id,profile,generation]);
      profiles[id]=generation;return id;
    };
    const visible=await kb(people[0]),unauthorized=await kb(outsider),guarded=await kb(peer);
    const protectedId=await auth.createUser('restricted@example.test',randomBytes(20).toString('hex'),primary,randomUUID());
    const grant=async(scope,user,id)=>pool.execute(`INSERT INTO role_grants(grant_id,user_id,permission_code,scope_type,scope_id,granted_by)
      VALUES(?,?,'knowledge.read',?,?,?)`,[randomUUID(),user,scope,id,user]);
    await grant('ASSIGNED_KBS',protectedId,visible);
    const protectedReader={userId:protectedId,tenantId:primary,enabled:true,grants:[]};
    const size=large?500:20,total=large?202:8;
    let next=0;
    async function doc(id,who,opts={}){
      const d=randomUUID(),v=randomUUID(),f=randomUUID(),active=opts.draft?null:opts.stale?2:1;
      await pool.execute(`INSERT INTO knowledge_documents(document_id,kb_id,tenant_id,owner_id,title,latest_version,active_version)
        VALUES(?,?,?,?,?,?,?)`,[d,id,who.tenant,who.id,'巡检记录',opts.stale?2:1,active]);
      await pool.execute(`INSERT INTO knowledge_files(file_id,kb_id,tenant_id,owner_id,command_id,file_name,size_bytes,sha256,mime,storage_id,
        object_key,status,expires_at,parts_json) VALUES(?,?,?,?,?,'record.txt',10,?,'text/plain',?,?,'AVAILABLE',UTC_TIMESTAMP(3),'[]')`,
        [f,id,who.tenant,who.id,randomUUID(),hash('file'),hash('storage'),randomUUID()]);
      await pool.execute(`INSERT INTO knowledge_document_versions(version_id,document_id,version_no,file_id,created_by,command_id,
        state,parse_status,normalized_hash,chunk_count) VALUES(?,?,1,?,?,?,?,'PARSED',?,?)`,
        [v,d,f,who.id,randomUUID(),opts.draft?'DRAFT':'READY',hash('text'),size]);
      if(!opts.draft)
        await pool.execute(`INSERT INTO knowledge_index_jobs(job_id,document_id,version_id,profile_id,generation,approved_by,status,completed_chunks,
          chunk_count,next_check_at,job_deadline) VALUES(?,?,?,?,?,?,'SUCCEEDED',?,?,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3))`,
          [randomUUID(),d,v,profile,profiles[id],who.id,size,size]);
      const rows=[];
      for(let i=1;i<=size;i++){
        next++;
        const words=['温度传感器','震动隔离设备','管线巡检报告','电压保障','交接验证','设备例行巡检'];
        const body=opts.marker&&i===1?opts.marker:(next%47===0?'备用联锁回路 工单索引 ':'')+
          '设备例行巡检 '+words[next%words.length]+' '+String(next%701)+' '+('记录检测结果，系统稳定，反馈正常。').repeat(8);
        rows.push([v,i,randomUUID(),hash(body),130,body,'[]','[]']);
      }
      await pool.query('INSERT INTO knowledge_chunks(version_id,ordinal,chunk_id,content_hash,token_count,text_body,title_path,locators) VALUES ?',[rows]);
      return d;
    }
    const allowed=await doc(visible,people[0],{marker:'极光双塔联锁 MZ-4176 特别说明：苹。'});
    await doc(visible,people[0],{marker:'苹',draft:true});
    await doc(visible,people[0],{marker:'极光双塔联锁 隐藏旧版',stale:true});
    const hidden=await doc(guarded,peer,{marker:'极光双塔联锁 越权资料'});
    const cross=await doc(unauthorized,outsider,{marker:'极光双塔联锁 外部资料'});
    for(let i=5;i<total;i++)await (i%4===0?doc(visible,people[0]):i%4===1?doc(guarded,peer):doc(unauthorized,outsider));
    assert.equal(await assertSchemaCompatible(pool),12);
    const migrationStart=performance.now();
    const fulltextMigrations=migrations.filter(x=>x.version<=13);
    await runner.apply(fulltextMigrations,true);await runner.verify(fulltextMigrations);
    assert.equal(await assertSchemaCompatible(pool),13);
    const migrationMs=Math.round(performance.now()-migrationStart);
    const [count]=await pool.query('SELECT COUNT(*) AS n FROM knowledge_chunks');
    assert.equal(count[0].n,total*size);
    const [[published]]=await pool.query(`SELECT COUNT(*) AS n FROM knowledge_chunks ch
      JOIN knowledge_document_versions v ON v.version_id=ch.version_id AND v.state='READY'
      JOIN knowledge_documents d ON d.document_id=v.document_id AND d.active_version=v.version_no
      JOIN knowledge_index_jobs j ON j.version_id=v.version_id AND j.status='SUCCEEDED'`);
    if(large)assert.equal(published.n,100_000);
    const signal=new AbortController().signal;
    const proof=async()=>({seal:JSON.stringify,open:JSON.parse});
    let enabled=true;
    const paid=()=>{throw new Error('keyword-only fixture must not use providers');};
    const retrieval=new KnowledgeRetrieval(pool,new BudgetService(pool),{profile:paid},proof,2000,true,true,async()=>enabled);
    const perform=(query,user=protectedReader,kbIds=[visible,guarded,unauthorized])=>retrieval.search(user,{query,kbIds,semantic:false},signal);
    const search=await perform('极光双塔联锁');
    assert.equal(search.keywordMode,'fulltext_ngram',JSON.stringify(search.missingStages));
    assert.deepEqual(search.evidence.map(x=>x.documentId),[allowed]);
    const bare=await perform('苹');
    assert.equal(bare.keywordMode,'exact_terms');
    assert.deepEqual(bare.evidence.map(x=>x.documentId),[allowed]);
    assert.equal(ngramQuery('"+极光" -越权 * <词条>'),'"极光" "越权" "词条"');
    enabled=false;
    assert.equal((await perform('MZ-4176')).keywordMode,'exact_terms');
    enabled=true;
    assert.equal((await perform('MZ-4176')).keywordMode,'exact_terms');
    assert.equal((await perform('极光双塔联锁',protectedReader,[guarded,unauthorized])).evidence.length,0);
    app=createApp(async()=>true,auth);registerKnowledgeRetrieval(app,auth,retrieval);
    const latency=[],modeCount=new Map();
    if(large){
      const queries=['极光双塔联锁','备用联锁回路','温度传感器','震动隔离设备','管线巡检报告','电压保障','设备例行巡检'];
      // The dataset includes all three visibility scopes, and all API requests reauthenticate.
      for(let round=0;round<8;round++)await Promise.all(people.map(async(user,i)=>{
        const query=queries[(round+i)%queries.length],started=performance.now();
        const response=await app.inject({method:'POST',url:'/v1/retrieval/search',headers:{authorization:'Bearer '+user.token},
          payload:{query,kbIds:[visible,guarded,unauthorized],semantic:false}});
        latency.push(performance.now()-started);
        assert.equal(response.statusCode,200,response.body);
        const result=response.json();
        modeCount.set(result.keywordMode,(modeCount.get(result.keywordMode)??0)+1);
        assert.ok(result.evidence.length>0,`${query}: ${JSON.stringify(result)}`);
        assert.ok(result.evidence.every(x=>x.documentId!==cross&&x.kbId!==unauthorized));
      }));
      latency.sort((a,b)=>a-b);
      const p95=latency[Math.ceil(latency.length*.95)-1];
      assert.ok(p95<=2000,`p95 ${p95.toFixed(1)}ms exceeds the 2s target`);
      assert.ok((modeCount.get('fulltext_ngram')??0)>0,'benchmark never used the fulltext index');
      console.log(JSON.stringify({chunks:count[0].n,indexedPublishedChunks:published.n,concurrency:people.length,requests:latency.length,mode:Object.fromEntries(modeCount),
        p95Ms:Math.round(p95),maxMs:Math.round(latency.at(-1)),migrationMs}));
    }
    assert.notEqual(hidden,allowed);
    console.log('MySQL ngram: opt-in v13, authorized Chinese phrase and fallback checks passed.');
  }finally{c.release();}
}finally{
  await app?.close();await pool?.end();
  if(created)await root.query('DROP DATABASE ??',[db]);
  await root.end();
}
