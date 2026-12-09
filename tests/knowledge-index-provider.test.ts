import {test} from 'node:test';
import assert from 'node:assert/strict';
import {cloudIndexProvider,indexProfile} from '../server/knowledge/index-provider.js';
import type {ConfigRepository,ConfigSnapshot} from '../server/data/config-repository.js';
import type {PrivateKeyRing} from '../server/config/crypto.js';
import type {VectorFields} from '../contracts/knowledge-index.js';

const snapshot=():ConfigSnapshot=>({releaseId:'test-release',values:{
  'knowledge.index.enabled':true,'knowledge.embeddingMicrosPerMillion':12,'models.embedding':'text-embedding-v4',
  'models.embeddingDimensions':64,'bailian.region':'cn-beijing','bailian.workspaceId':'ws-test',
  'bailian.baseUrl':'https://ws-test.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
  'bailian.apiKey':{secretId:'first',secretVersion:1},
  'dashvector.region':'cn-shanghai','dashvector.endpoint':'https://vrs-test.dashvector.cn-shanghai.aliyuncs.com',
  'dashvector.collection':'kb_test','dashvector.dimensions':64,'dashvector.metric':'cosine',
  'dashvector.apiKey':{secretId:'second',secretVersion:1},
  'models.rerank':'qwen3-rerank','knowledge.rerankMicrosPerMillion':35
}});
test('索引配置固定工作空间和集合，禁止非服务地址，密钥轮换不改变索引身份',()=>{
  const original=snapshot();
  const base=indexProfile(original);
  const rotation={...original,values:{...original.values,'bailian.apiKey':{secretId:'another',secretVersion:2}}};
  assert.equal(indexProfile(rotation).id,base.id);
  assert.notEqual(indexProfile({...original,values:{...original.values,'dashvector.collection':'new_kb'}}).id,base.id);
  for(const values of [{'bailian.baseUrl':'https://other.example'},{'dashvector.endpoint':'https://bad.example'},
    {'dashvector.dimensions':128},{'dashvector.metric':'euclidean'}])
    assert.throws(()=>indexProfile({...original,values:{...original.values,...values}}),{code:'INDEX_PROFILE_INVALID'});
});

test('嵌入按索引重排，验证用量与维度；DashVector 写入、读回和清理使用相互隔离的密钥',async()=>{
  const values=snapshot(),issued:Buffer[]=[],calls:string[]=[];
  const repo={
    systemSnapshot:async()=>values,
    assertSystemSecretActive:async()=>{},
    async systemSecret(name:string,id:string){
      assert.equal(id,name==='bailian.apiKey'?'first':'second');
      const result=Buffer.from(name==='bailian.apiKey'?'synthetic-embed':'synthetic-vector');
      issued.push(result);return result;
    }
  } as unknown as ConfigRepository;
  const fields:VectorFields={tenant_id:'tenant',kb_id:'kb',document_id:'doc',document_version:'1',chunk_id:'chunk',
    embedding_profile_id:'profile',index_generation:'generation'};
  const id='a'.repeat(64),vector=Array(64).fill(0.25) as number[];
  let mode='ok',fetched=false;
  const provider=cloudIndexProvider(repo,{} as PrivateKeyRing,async(input,opts)=>{
    const url=new URL(String(input)),headers=new Headers(opts?.headers);
    assert.equal(opts?.redirect,'error');
    calls.push(opts?.method+' '+url.pathname);
    if(url.host.endsWith('.maas.aliyuncs.com')){
      assert.equal(headers.get('authorization'),'Bearer synthetic-embed');
      assert.equal(headers.get('dashvector-auth-token'),null);
      const payload=JSON.parse(String(opts?.body));
      assert.deepEqual(payload,{model:'text-embedding-v4',input:['first text','second text'],dimensions:64,encoding_format:'float'});
      if(mode==='429')return new Response('busy',{status:429,headers:{'retry-after':'7'}});
      return Response.json({model:'text-embedding-v4',usage:{total_tokens:9},
        data:[{index:1,embedding:vector},{index:0,embedding:mode==='bad'?[]:vector.map(x=>x*2)}]});
    }
    assert.equal(headers.get('dashvector-auth-token'),'synthetic-vector');
    assert.equal(headers.get('authorization'),null);
    if(opts?.method==='POST'){
      assert.deepEqual(JSON.parse(String(opts.body)),{partition:'default',docs:[{id,vector,fields}]});
      return Response.json({code:0});
    }
    if(opts?.method==='DELETE'){
      assert.deepEqual(JSON.parse(String(opts.body)),{partition:'default',ids:[id],delete_all:false});
      return Response.json({code:0});
    }
    assert.equal(url.searchParams.get('ids'),id);
    if(!fetched){fetched=true;return Response.json({code:0});}
    return Response.json({code:0,output:{[id]:{id,vector,fields}}});
  });
  const p=await provider.profile(),signal=new AbortController().signal;
  const embedding=await provider.embed(p,['first text','second text'],signal);
  assert.deepEqual(embedding,{vectors:[vector.map(x=>x*2),vector],tokens:9});
  assert.deepEqual(await provider.fetch(p,[id],signal),[]);
  await provider.upsert(p,[{id,vector,fields}],signal);
  assert.deepEqual(await provider.fetch(p,[id],signal),[{id,vector,fields}]);
  await provider.remove(p,[id],signal);
  assert.ok(issued.every(x=>x.every(b=>b===0)));
  mode='bad';await assert.rejects(provider.embed(p,['first text','second text'],signal),{code:'INDEX_PROVIDER_PROTOCOL',retry:false});
  mode='429';await assert.rejects(provider.embed(p,['first text','second text'],signal),{retry:true,retryAfter:7});
  assert.ok(calls.includes('POST /v1/collections/kb_test/docs/upsert'));
});
test('向量查询请求固定过滤字段，重排只读取索引和用量',async()=>{
  const config=snapshot();
  const repo={systemSnapshot:async()=>config,systemSecret:async()=>Buffer.from('synthetic-key'),assertSystemSecretActive:async()=>{}} as unknown as ConfigRepository;
  const ids={kbId:'11111111-1111-4111-8111-111111111111',generation:'22222222-2222-4222-8222-222222222222'};
  const p=indexProfile(config);
  const fields:VectorFields={tenant_id:'signed',kb_id:ids.kbId,document_id:'doc',document_version:'2',chunk_id:'chunk',
    embedding_profile_id:p.id,index_generation:ids.generation};
  const cloud=cloudIndexProvider(repo,{} as PrivateKeyRing,async(url,init)=>{
    const path=new URL(String(url)).pathname;
    const body=JSON.parse(String(init?.body));
    if(path.endsWith('/query')){
      assert.equal(body.include_vector,false);
      assert.equal(body.topk,20);
      assert.match(body.filter,/tenant_id = 'signed'/);
      assert.ok(body.filter.includes(ids.kbId)&&body.filter.includes(ids.generation)&&body.filter.includes(p.id));
      assert.deepEqual(body.output_fields,Object.keys(fields));
      return Response.json({code:0,output:[{id:'a'.repeat(64),fields}]});
    }
    assert.equal(path,'/api/v1/services/rerank/text-rerank/text-rerank');
    assert.deepEqual(body,{model:'qwen3-rerank',input:{query:'期限',documents:['第一段','第二段']},
      parameters:{top_n:2,return_documents:false}});
    return Response.json({output:{results:[{index:1,relevance_score:0.8},{index:0,relevance_score:0.5}]},usage:{total_tokens:72}});
  });
  const signal=new AbortController().signal;
  assert.deepEqual(await cloud.search(p,Array(64).fill(.25),[{tenantId:'signed',...ids,profileId:p.id}],signal),[{id:'a'.repeat(64),fields}]);
  assert.deepEqual(await cloud.rerank(await cloud.rankProfile(p),'期限',['第一段','第二段'],signal),{scores:[0.5,0.8],tokens:72});
});

test('旧集合按发布历史解析；关闭语义索引时只允许旧集合清理',async()=>{
  const previous=snapshot();
  const latest={releaseId:'latest',values:{...previous.values,'dashvector.collection':'target'}};
  let current:ConfigSnapshot=latest;
  const repo={systemSnapshot:async()=>current,systemRelease:async()=>previous,
    async *systemReleaseHistory(){yield previous;}} as unknown as ConfigRepository;
  const provider=cloudIndexProvider(repo,{} as PrivateKeyRing);
  const id=indexProfile(previous).id;
  assert.equal((await provider.profile()).collection,'target');
  assert.equal((await provider.profileFor!(id)).collection,'kb_test');
  assert.equal((await provider.releaseProfile!(previous.releaseId)).id,id);
  current={...latest,values:{...latest.values,'knowledge.index.enabled':false}};
  await assert.rejects(provider.profileFor!(id),{code:'INDEX_DISABLED'});
  assert.equal((await provider.profileFor!(id,true)).id,id);
});
