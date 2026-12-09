import {createHash} from 'node:crypto';
import {DomainError} from '../../contracts/errors.js';
import {indexBatchSize,vectorFieldNames,type VectorFields} from '../../contracts/knowledge-index.js';
import type {ConfigRepository,ConfigSnapshot} from '../data/config-repository.js';
import type {PrivateKeyRing} from '../config/crypto.js';
import {billingAuditTag} from '../config/bailian-audit.js';

export type IndexProfile={id:string;model:string;dimensions:number;embeddingUrl:string;workspace:string;
  vectorOrigin:string;collection:string;rate:bigint;embeddingKey:SecretRef;vectorKey:SecretRef};
type SecretRef={id:string;version:number};
export type VectorIdentity={id:string;fields:VectorFields};
export type VectorDocument=VectorIdentity&{vector:number[]};
export type VectorScope={tenantId:string;kbId:string;generation:string;profileId:string};
export type RerankProfile={model:'qwen3-rerank';url:string;rate:bigint;secret:SecretRef;workspace:string};
export interface SemanticProvider extends IndexProvider{
  search(profile:IndexProfile,vector:number[],scopes:VectorScope[],signal:AbortSignal):Promise<VectorIdentity[]>;
  rankProfile(profile:IndexProfile):Promise<RerankProfile>;
  rerank(profile:RerankProfile,query:string,texts:string[],signal:AbortSignal,reservationId?:string):Promise<{scores:number[];tokens:number}>;
}
export interface IndexProvider{
  profile():Promise<IndexProfile>;
  cleanupProfile?():Promise<IndexProfile>;
  profileFor?(id:string,cleanup?:boolean):Promise<IndexProfile>;
  releaseProfile?(releaseId:string):Promise<IndexProfile>;
  embed(profile:IndexProfile,input:string[],signal:AbortSignal,reservationId?:string):Promise<{vectors:number[][];tokens:number}>;
  fetch(profile:IndexProfile,ids:string[],signal:AbortSignal):Promise<VectorDocument[]>;
  upsert(profile:IndexProfile,docs:VectorDocument[],signal:AbortSignal):Promise<void>;
  remove(profile:IndexProfile,ids:string[],signal:AbortSignal):Promise<void>;
}
export class IndexProviderError extends DomainError{
  constructor(code:string,readonly retry:boolean,readonly retryAfter=0){
    super(code,'知识库索引服务暂不可用',retry?503:422);
  }
}
export async function pinnedProfile(provider:IndexProvider,id:string,cleanup=false){
  const p=await (provider.profileFor?.(id,cleanup)??(cleanup?provider.cleanupProfile?.():undefined)??provider.profile());
  if(p.id!==id)throw new DomainError('INDEX_PROFILE_CHANGED','找不到该代索引使用的配置',422);
  return p;
}
const configError=()=>new DomainError('INDEX_PROFILE_INVALID','索引模型或集合配置无效',503);
const malformed=()=>new IndexProviderError('INDEX_PROVIDER_PROTOCOL',false);
const record=(v:unknown):Record<string,unknown>|undefined=>v&&typeof v==='object'&&!Array.isArray(v)?v as Record<string,unknown>:undefined;
const amount=(v:unknown):v is number=>Number.isInteger(v)&&Number(v)>0;
function ref(value:unknown):SecretRef{
  const o=record(value);
  if(typeof o?.secretId!=='string'||!/^[A-Za-z0-9-]{1,64}$/.test(o.secretId)||!amount(o.secretVersion))throw configError();
  return {id:o.secretId,version:o.secretVersion};
}
export function indexProfile({values:v}:ConfigSnapshot,forCleanup=false):IndexProfile{
  if(!forCleanup&&v['knowledge.index.enabled']!==true)throw new DomainError('INDEX_DISABLED','系统尚未启用知识库索引',503);
  const workspace=v['bailian.workspaceId'],region=v['bailian.region'],collection=v['dashvector.collection'],
    model=v['models.embedding'],dim=v['models.embeddingDimensions'],rate=v['knowledge.embeddingMicrosPerMillion'],
    base=v['bailian.baseUrl'],url=v['dashvector.endpoint'],vectorRegion=v['dashvector.region'];
  if(typeof workspace!=='string'||!/^ws-[a-z0-9-]+$/.test(workspace)||!['cn-beijing','ap-southeast-1'].includes(String(region))||
    model!=='text-embedding-v4'||!amount(dim)||![64,128,256,512,768,1024,1536,2048].includes(dim)||v['dashvector.dimensions']!==dim||
    !forCleanup&&(!amount(rate)||rate>1_000_000_000)||v['dashvector.metric']!=='cosine'||typeof collection!=='string'||
    !/^[A-Za-z][A-Za-z0-9_-]{0,62}$/.test(collection)||typeof vectorRegion!=='string'||!/^[a-z]{2}-[a-z0-9-]+$/.test(vectorRegion)||
    typeof base!=='string'||typeof url!=='string')throw configError();
  const embedding=URL.parse(base),vector=URL.parse(url);
  if(!embedding||embedding.protocol!=='https:'||embedding.host!==workspace+'.'+region+'.maas.aliyuncs.com'||embedding.username||embedding.password||
    !vector||vector.protocol!=='https:'||vector.username||vector.password||vector.pathname!=='/'||vector.search||vector.hash||
    !vector.host.endsWith('.dashvector.'+vectorRegion+'.aliyuncs.com')||!/^vrs-[a-z0-9-]+$/.test(vector.host.split('.')[0]!)||
    vector.host.split('.').length!==5)throw configError();
  const embeddingUrl=embedding.origin+'/compatible-mode/v1/embeddings';
  const id=createHash('sha256').update(JSON.stringify([embeddingUrl,model,dim,vector.origin,collection,'cosine'])).digest('hex');
  return {id,model,dimensions:dim,embeddingUrl,workspace,vectorOrigin:vector.origin,collection,rate:forCleanup?0n:BigInt(Number(rate)),
    embeddingKey:ref(v['bailian.apiKey']),vectorKey:ref(v['dashvector.apiKey'])};
}

// A historical index pins data and model addresses, but a key can be replaced for the same resource.
function refreshCredentials(profile:IndexProfile,live:ConfigSnapshot):IndexProfile{
  const values=live.values,workspace=values['bailian.workspaceId'],region=values['bailian.region'];
  const url=typeof values['bailian.baseUrl']==='string'?URL.parse(values['bailian.baseUrl']):null;
  const vector=typeof values['dashvector.endpoint']==='string'?URL.parse(values['dashvector.endpoint']):null;
  const sameWorkspace=url?.protocol==='https:'&&url.host===workspace+'.'+region+'.maas.aliyuncs.com'&&
    !url.username&&!url.password&&workspace===profile.workspace&&url.origin+'/compatible-mode/v1/embeddings'===profile.embeddingUrl;
  const sameCollection=vector?.protocol==='https:'&&vector.origin===profile.vectorOrigin&&!vector.username&&!vector.password&&
    vector.pathname==='/'&&!vector.search&&!vector.hash&&values['dashvector.collection']===profile.collection;
  return {...profile,...(sameWorkspace?{embeddingKey:ref(values['bailian.apiKey'])}:{}),
    ...(sameCollection?{vectorKey:ref(values['dashvector.apiKey'])}:{})};
}

function retryAfter(raw:string|null){
  if(!raw)return 0;
  const seconds=/^\d+$/.test(raw)?Number(raw):Math.ceil((Date.parse(raw)-Date.now())/1000);
  return Number.isFinite(seconds)?Math.min(600,Math.max(0,seconds)):0;
}
async function http(fetcher:typeof fetch,url:string,headers:Record<string,string>,method:string,body:unknown,signal:AbortSignal){
  let r:Response;
  try{
    r=await fetcher(url,{method,headers,redirect:'error',signal:AbortSignal.any([signal,AbortSignal.timeout(25_000)]),
      ...(body===undefined?{}:{body:JSON.stringify(body)})});
  }catch(error){
    if(signal.aborted)throw signal.reason;
    throw new IndexProviderError('INDEX_PROVIDER_TRANSPORT',true);
  }
  if(!r.ok){
    await r.body?.cancel().catch(()=>{});
    throw new IndexProviderError(r.status===401||r.status===403?'INDEX_PROVIDER_AUTH':'INDEX_PROVIDER_HTTP',
      r.status===408||r.status===429||r.status>=500,retryAfter(r.headers.get('retry-after')));
  }
  if(!r.body)throw malformed();
  const reader=r.body.getReader(),decoder=new TextDecoder('utf-8',{fatal:true});
  let text='',length=0;
  try{
    for(;;){
      const part=await reader.read();if(part.done)break;
      length+=part.value.byteLength;if(length>4*1024*1024)throw malformed();
      text+=decoder.decode(part.value,{stream:true});
    }
    const data=record(JSON.parse(text+decoder.decode()));
    if(!data)throw malformed();
    return data;
  }catch(error){
    if(signal.aborted)throw signal.reason;
    if(error instanceof TypeError||error instanceof DOMException&&error.name==='TimeoutError')
      throw new IndexProviderError('INDEX_PROVIDER_TRANSPORT',true);
    throw malformed();
  }finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
}

function vector(v:unknown,dimension:number):v is number[]{
  return Array.isArray(v)&&v.length===dimension&&v.every(x=>typeof x==='number'&&Number.isFinite(x)&&Math.abs(x)<=3.4e38)&&v.some(x=>x!==0);
}
function fields(v:unknown):v is VectorFields{
  const object=record(v);
  return !!object&&vectorFieldNames.every(name=>typeof object[name]==='string'&&String(object[name]).length<=128);
}
export function vectorFilter(scopes:VectorScope[],profileId:string){
  const tenant=scopes[0]?.tenantId;
  if(!tenant||!/^[A-Za-z0-9_-]{1,64}$/.test(tenant)||scopes.length>20||
    !/^[0-9a-f]{64}$/.test(profileId))throw configError();
  const id=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  const pairs=scopes.map(s=>{
    if(s.tenantId!==tenant||s.profileId!==profileId||!id.test(s.kbId)||!id.test(s.generation))throw configError();
    return `(kb_id = '${s.kbId}' AND index_generation = '${s.generation}')`;
  });
  return `tenant_id = '${tenant}' AND embedding_profile_id = '${profileId}' AND (${pairs.join(' OR ')})`;
}

export function cloudIndexProvider(repo:ConfigRepository,ring:PrivateKeyRing,fetcher:typeof fetch=fetch):SemanticProvider{
  const key=async(name:string,secret:SecretRef,origin:string)=>{
    const bytes=await repo.systemSecret(name,secret.id,secret.version,ring,origin);
    try{
      const value=bytes.toString('utf8').trim();
      if(!/^[A-Za-z0-9._-]{8,512}$/.test(value))throw new IndexProviderError('INDEX_PROVIDER_AUTH',false);
      return value;
    }finally{bytes.fill(0);}
  };
  const bearer=(secret:string)=>({authorization:'Bearer '+secret,'content-type':'application/json'});
  const trace=(id:string|undefined)=>id?{'X-DashScope-Custom-Data':billingAuditTag(id)}:{};
  const collection=(p:IndexProfile)=>p.vectorOrigin+'/v1/collections/'+encodeURIComponent(p.collection)+'/docs';
  const dash=async(p:IndexProfile,url:string,method:string,body:unknown,signal:AbortSignal)=>{
    const value=await http(fetcher,url,{'dashvector-auth-token':await key('dashvector.apiKey',p.vectorKey,p.vectorOrigin),
      'content-type':'application/json'},method,body,signal);
    await repo.assertSystemSecretActive('dashvector.apiKey',p.vectorKey.id,p.vectorKey.version,ring,p.vectorOrigin);
    if(value.code!==0){
      if(typeof value.code!=='number')throw malformed();
      throw new IndexProviderError('INDEX_VECTOR_REJECTED',false);
    }
    return value;
  };
  return {
    async profile(){return indexProfile(await repo.systemSnapshot());},
    async cleanupProfile(){return indexProfile(await repo.systemSnapshot(),true);},
    async releaseProfile(id){
      const live=await repo.systemSnapshot();
      if(live.values['knowledge.index.enabled']!==true)
        throw new DomainError('INDEX_DISABLED','系统尚未启用知识库索引',503);
      return refreshCredentials(indexProfile(await repo.systemRelease(id)),live);
    },
    async profileFor(id,cleanup=false){
      const current=await repo.systemSnapshot();
      if(!cleanup&&current.values['knowledge.index.enabled']!==true)
        throw new DomainError('INDEX_DISABLED','系统尚未启用知识库索引',503);
      const candidate=(s:ConfigSnapshot)=>{
        try{const p=indexProfile(s,cleanup);return p.id===id?p:undefined;}catch(error){
          if(!(error instanceof DomainError))throw error;
          return undefined;
        }
      };
      const live=candidate(current);if(live)return live;
      for await(const v of repo.systemReleaseHistory()){
        const p=candidate(v);if(p)return refreshCredentials(p,current);
      }
      throw configError();
    },
    async embed(p,input,signal,reservationId){
      if(!input.length||input.length>indexBatchSize||input.some(t=>!t||Buffer.byteLength(t)>16_000))throw malformed();
      const origin=new URL(p.embeddingUrl).origin;
      const data=await http(fetcher,p.embeddingUrl,{...bearer(await key('bailian.apiKey',p.embeddingKey,origin)),
        'X-DashScope-WorkSpace':p.workspace,...trace(reservationId)},'POST',{model:p.model,input,dimensions:p.dimensions,encoding_format:'float'},signal);
      await repo.assertSystemSecretActive('bailian.apiKey',p.embeddingKey.id,p.embeddingKey.version,ring,origin);
      const tokens=record(data.usage)?.total_tokens;
      if(!amount(tokens)||tokens>input.length*8192)throw malformed();
      if(data.model!==p.model||!Array.isArray(data.data)||data.data.length!==input.length)throw malformed();
      const vectors:number[][]=[];
      for(const entry of data.data){
        const row=record(entry),i=row?.index;
        if(!row||typeof i!=='number'||!Number.isInteger(i)||i<0||i>=input.length||vectors[i]||!vector(row.embedding,p.dimensions))
          throw malformed();
        vectors[i]=row.embedding;
      }
      return {vectors,tokens};
    },
    async fetch(p,ids,signal){
      const args=new URLSearchParams({ids:ids.join(','),partition:'default'});
      const result=await dash(p,collection(p)+'?'+args,'GET',undefined,signal);
      const output=record(result.output??{});
      if(!output)throw malformed();
      const docs:VectorDocument[]=[];
      for(const [id,value] of Object.entries(output)){
        const doc=record(value);
        if(!ids.includes(id)||doc?.id!==id||!vector(doc.vector,p.dimensions)||!fields(doc.fields))throw malformed();
        docs.push({id,vector:doc.vector,fields:doc.fields});
      }
      return docs;
    },
    async upsert(p,docs,signal){
      await dash(p,collection(p)+'/upsert','POST',{partition:'default',docs},signal);
    },
    async remove(p,ids,signal){
      await dash(p,collection(p),'DELETE',{partition:'default',ids,delete_all:false},signal);
    },
    async search(p,input,scopes,signal){
      if(!vector(input,p.dimensions)||!scopes.length)throw malformed();
      const result=await dash(p,p.vectorOrigin+'/v1/collections/'+encodeURIComponent(p.collection)+'/query','POST',{
        partition:'default',vector:input,topk:20,filter:vectorFilter(scopes,p.id),include_vector:false,output_fields:vectorFieldNames},signal);
      const output=result.output??[];
      if(!Array.isArray(output)||output.length>20)throw malformed();
      return output.map(value=>{
        const row=record(value);
        if(typeof row?.id!=='string'||!/^[0-9a-f]{64}$/.test(row.id)||!fields(row.fields))throw malformed();
        return {id:row.id,fields:row.fields};
      });
    },
    async rankProfile(_p){
      const latest=await repo.systemSnapshot(),current=indexProfile(latest);
      const rate=latest.values['knowledge.rerankMicrosPerMillion'];
      if(latest.values['models.rerank']!=='qwen3-rerank'||!amount(rate)||rate>1_000_000_000)
        throw new DomainError('RERANK_NOT_CONFIGURED','重排未配置',503);
      return {model:'qwen3-rerank',url:new URL(current.embeddingUrl).origin+'/api/v1/services/rerank/text-rerank/text-rerank',
        secret:current.embeddingKey,workspace:current.workspace,rate:BigInt(rate)};
    },
    async rerank(p,query,texts,signal,reservationId){
      if(!texts.length||texts.length>20||Buffer.byteLength(query)>1600||texts.some(t=>!t||Buffer.byteLength(t)>12000))throw malformed();
      const origin=new URL(p.url).origin;
      const result=await http(fetcher,p.url,{...bearer(await key('bailian.apiKey',p.secret,origin)),'X-DashScope-WorkSpace':p.workspace,...trace(reservationId)},
        'POST',{model:p.model,input:{query,documents:texts},parameters:{top_n:texts.length,return_documents:false}},signal);
      await repo.assertSystemSecretActive('bailian.apiKey',p.secret.id,p.secret.version,ring,origin);
      const entries=record(result.output)?.results,tokens=record(result.usage)?.total_tokens;
      if(!amount(tokens)||tokens>120000||!Array.isArray(entries)||entries.length!==texts.length)throw malformed();
      const scores:number[]=[];
      for(const entry of entries){
        const row=record(entry),i=row?.index,n=row?.relevance_score;
        if(typeof i!=='number'||!Number.isInteger(i)||i<0||i>=texts.length||scores[i]!==undefined||
          typeof n!=='number'||!Number.isFinite(n)||n<0||n>1)throw malformed();
        scores[i]=n;
      }
      return {scores,tokens};
    },
  };
}
