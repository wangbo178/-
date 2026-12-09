import {randomUUID} from 'node:crypto';
import {setTimeout as pause} from 'node:timers/promises';
import type {Pool,RowDataPacket} from 'mysql2/promise';
import {DomainError} from '../../contracts/errors.js';
import {isUuid} from '../../contracts/meeting-events.js';
import type {RetrievalRequest,RetrievalResult} from '../../contracts/knowledge-retrieval.js';
import type {KnowledgeLocator} from '../../contracts/knowledge-documents.js';
import {vectorFieldNames} from '../../contracts/knowledge-index.js';
import type {BudgetService} from '../data/budget-service.js';
import type {Principal} from '../authz/permissions.js';
import {grantDeadline} from '../authz/active-grants.js';
import {vectorIdentity} from './index-jobs.js';
import {pinnedProfile,type IndexProfile,type SemanticProvider,type VectorIdentity,type VectorScope} from './index-provider.js';
import {staleEvidence,type EvidenceBinding,type EvidenceProof} from './evidence-proof.js';

// Use database grants, rather than cached scopes, at every content boundary.
const joins=` JOIN users u ON u.user_id=? AND u.tenant_id=k.tenant_id AND u.enabled=1`;
const grant=(timed:boolean)=>` EXISTS(SELECT 1 FROM role_grants g WHERE g.user_id=u.user_id AND g.revoked_at IS NULL${grantDeadline('g',timed)}
  AND g.permission_code='knowledge.read' AND ((k.tenant_id='SYSTEM' AND g.scope_type='SYSTEM') OR
    (k.tenant_id<>'SYSTEM' AND ((g.scope_type='TENANT' AND g.scope_id=k.tenant_id) OR
      (g.scope_type='SELF' AND g.scope_id=u.user_id AND k.owner_id=u.user_id) OR
      (g.scope_type='ASSIGNED_KBS' AND FIND_IN_SET(k.kb_id,g.scope_id)>0)))))`;
const ready=` FROM knowledge_chunks ch JOIN knowledge_document_versions v ON v.version_id=ch.version_id AND v.state='READY'
  JOIN knowledge_index_jobs j ON j.version_id=v.version_id AND j.status='SUCCEEDED'
  JOIN knowledge_documents d ON d.document_id=v.document_id AND d.active_version=v.version_no AND d.status='ACTIVE'
  JOIN knowledge_libraries k ON k.kb_id=d.kb_id AND k.tenant_id=d.tenant_id AND k.status='ACTIVE'
  JOIN knowledge_files f ON f.file_id=v.file_id AND f.kb_id=k.kb_id AND f.tenant_id=k.tenant_id AND f.status='AVAILABLE'
  JOIN knowledge_index_catalog cat ON cat.kb_id=k.kb_id${joins}`;
const projection=`ch.chunk_id,ch.text_body,ch.content_hash,ch.locators,d.document_id,d.title,d.kb_id,d.tenant_id,
  CAST(u.authz_epoch AS CHAR) AS epoch,v.version_no,cat.profile_id,cat.generation`;
const stampProjection=projection.replace('ch.text_body,','').replace('ch.locators,','');
type Chunk=RowDataPacket&{chunk_id:string;text_body:string;content_hash:string;document_id:string;kb_id:string;tenant_id:string;
  epoch:string;title:string;version_no:number;locators:unknown;profile_id:string;generation:string;library_revision?:string};
export type EvidenceStamp=Omit<EvidenceBinding,'expires'>;
const segmenter=new Intl.Segmenter('zh',{granularity:'word'});
const money=(n:number,rate:bigint)=>(BigInt(n)*rate+999_999n)/1_000_000n;
type KeywordMode=RetrievalResult['keywordMode'];
const empty=(missingStages:string[]=[],keywordMode:KeywordMode='exact_terms'):RetrievalResult=>({evidence:[],keywordMode,rerankApplied:false,missingStages});
export function keywordTerms(query:string){
  const entries=[...query.matchAll(/[a-zA-Z0-9][a-zA-Z0-9._/-]{1,63}/g)].map(m=>m[0]);
  for(const {segment,isWordLike} of segmenter.segment(query))
    if(isWordLike&&/\p{Script=Han}/u.test(segment)&&segment.length>1&&segment.length<=32)entries.push(segment);
  if(!entries.length&&query.length<=64)entries.push(query);
  return [...new Set(entries)].slice(0,10);
}
export function ngramQuery(query:string){
  // Pass a data parameter and build the Boolean language from literal letter/number runs only.
  const terms=[...query.matchAll(/[\p{Letter}\p{Number}]{2,40}/gu)].map(m=>m[0]);
  if(!terms.length)return '';
  const groups=[...new Set(terms)].slice(0,16);
  return groups.map(word=>'"'+word+'"').join(' ');
}
const numberedTerm=/\b[A-Za-z][A-Za-z0-9]*(?:[-._/][A-Za-z0-9]+)+\b/;
export async function hasNgramBigram(pool:Pool){
  const [rows]=await pool.query<RowDataPacket[]>('SELECT @@GLOBAL.ngram_token_size AS width');
  return Number(rows[0]?.width)===2;
}
function resourceStamp(row:Chunk){
  return [row.epoch,row.document_id,row.kb_id,row.version_no,row.profile_id,row.generation,row.content_hash,row.library_revision].join(':');
}
function bound(p:Principal,r:Chunk):Omit<EvidenceBinding,'expires'>{
  return {userId:p.userId,tenantId:p.tenantId,epoch:r.epoch,chunkId:r.chunk_id,documentId:r.document_id,kbId:r.kb_id,
    version:r.version_no,hash:r.content_hash,generation:r.generation,profileId:r.profile_id,
    ...(r.library_revision===undefined?{}:{libraryRevision:r.library_revision})};
}
function contents(r:Chunk){
  return {kbId:r.kb_id,chunkId:r.chunk_id,documentId:r.document_id,version:r.version_no,title:r.title,
    locator:(typeof r.locators==='string'?JSON.parse(r.locators):r.locators) as KnowledgeLocator[],text:r.text_body,contentHash:r.content_hash};
}
export class KnowledgeRetrieval{
  private readonly running=new Set<string>();
  private fulltextInFlight=0;
  constructor(private readonly pool:Pool,private readonly budget:BudgetService,private readonly cloud:SemanticProvider,
    private readonly proof:EvidenceProof,private readonly deadlineMs=2000,private readonly lifecycle=false,private readonly generations=false,
    private readonly ngramEnabled?:()=>Promise<boolean>,private readonly timedGrants=false){}
  private get revisionJoin(){return this.lifecycle?' LEFT JOIN knowledge_library_control ctl ON ctl.kb_id=k.kb_id':'';}
  private get revisionColumn(){return this.lifecycle?', CAST(COALESCE(ctl.row_version,1) AS CHAR) AS library_revision':'';}
  private get activeGeneration(){
    const direct='(cat.profile_id=j.profile_id AND cat.generation=j.generation)';
    return this.generations?`(${direct} OR EXISTS(SELECT 1 FROM knowledge_generation_documents gd
      WHERE gd.generation=cat.generation AND gd.profile_id=cat.profile_id AND gd.version_id=v.version_id
      AND gd.document_id=d.document_id AND gd.state='COMPLETE' AND gd.completed_chunks=v.chunk_count))`:direct;
  }
  async libraries(p:Principal,requested?:string[]):Promise<Array<VectorScope&{name:string}>>{
    if(!p.enabled||requested?.length===0)return [];
    const [r]=await this.pool.query<RowDataPacket[]>(`SELECT k.kb_id,k.name,cat.profile_id,cat.generation
      FROM knowledge_libraries k JOIN knowledge_index_catalog cat ON cat.kb_id=k.kb_id ${joins}
      WHERE k.tenant_id=? AND k.status='ACTIVE' AND ${grant(this.timedGrants)}${requested?' AND k.kb_id IN (?)':''}
      ORDER BY k.kb_id LIMIT ${requested?20:50}`,[p.userId,p.tenantId,...(requested?[requested]:[])]);
    return r.map(k=>({tenantId:p.tenantId,kbId:k.kb_id,name:k.name,profileId:k.profile_id,generation:k.generation}));
  }
  private async keyword(p:Principal,kbIds:string[],query:string){
    const words=keywordTerms(query);if(!words.length)return [];
    const score=words.map(()=>`(LOCATE(CONVERT(? USING utf8mb4) COLLATE utf8mb4_0900_as_ci,
      ch.text_body COLLATE utf8mb4_0900_as_ci)>0)`).join('+');
    const [rows]=await this.pool.query<(Chunk&{matches_count:number})[]>(`SELECT /*+ MAX_EXECUTION_TIME(450) */ ${stampProjection}
      ${this.revisionColumn},(${score}) AS matches_count
      ${ready}${this.revisionJoin} WHERE k.tenant_id=? AND k.kb_id IN (?) AND ${grant(this.timedGrants)} AND ${this.activeGeneration}
      HAVING matches_count>0 LIMIT 64`,[...words,p.userId,p.tenantId,kbIds]);
    return rows.sort((a,b)=>b.matches_count-a.matches_count||a.chunk_id.localeCompare(b.chunk_id)).slice(0,20);
  }
  private async fulltext(p:Principal,kbIds:string[],query:string){
    const words=ngramQuery(query);
    if(!words)return [];
    const [rows]=await this.pool.query<(Chunk&{relevance:number})[]>(`SELECT /*+ MAX_EXECUTION_TIME(1050) JOIN_PREFIX(ch) */
      ${stampProjection}${this.revisionColumn},
      MATCH(ch.text_body) AGAINST (? IN BOOLEAN MODE) AS relevance
      ${ready}${this.revisionJoin} WHERE MATCH(ch.text_body) AGAINST (? IN BOOLEAN MODE)>0 AND k.tenant_id=?
      AND k.kb_id IN (?) AND ${grant(this.timedGrants)} AND ${this.activeGeneration}
      LIMIT 64`,[words,p.userId,words,p.tenantId,kbIds]);
    return rows.sort((a,b)=>b.relevance-a.relevance||a.chunk_id.localeCompare(b.chunk_id)).slice(0,20);
  }
  private async current(p:Principal,kbIds:string[],ids:string[],source:Pick<Pool,'query'>=this.pool,lock=false){
    if(!ids.length)return new Map<string,Chunk>();
    const [rows]=await source.query<Chunk[]>(`SELECT /*+ MAX_EXECUTION_TIME(300) */ ${projection}${this.revisionColumn} ${ready}${this.revisionJoin}
      WHERE k.tenant_id=? AND k.kb_id IN (?) AND ch.chunk_id IN (?) AND ${grant(this.timedGrants)} AND ${this.activeGeneration}${lock?' FOR SHARE':''}`,
      [p.userId,p.tenantId,kbIds,ids]);
    return new Map(rows.map(e=>[e.chunk_id,e]));
  }
  private async metered<T extends {tokens:number}>(p:Principal,model:string,workspace:string,input:string[],rate:bigint,
    authorizeSend:()=>Promise<void>,invoke:(reservationId:string)=>Promise<T>,signal:AbortSignal){
    signal.throwIfAborted();
    const token='retrieval:'+randomUUID();
    const reserve=await this.budget.reserve(p.tenantId,undefined,money(input.reduce((n,t)=>n+Buffer.byteLength(t)+512,0),rate),token,30);
    let sent=false;
    try{
      signal.throwIfAborted();
      await authorizeSend();
      signal.throwIfAborted();
      await this.budget.markForReview(reserve.reservationId,p.tenantId,{provider:'bailian',model,auditWorkspace:workspace});
      signal.throwIfAborted();
      sent=true;
      const result=await invoke(reserve.reservationId);
      if(!Number.isSafeInteger(result.tokens)||result.tokens<1||result.tokens>120000)throw new Error('RETRIEVAL_USAGE_INVALID');
      await this.budget.settle(p.tenantId,{reservationId:reserve.reservationId,provider:'bailian',model,inputUnits:BigInt(result.tokens),
        outputUnits:0n,amountMicros:money(result.tokens,rate),idempotencyKey:token});
      return result;
    }finally{if(!sent)await this.budget.releaseBeforeDispatch(reserve.reservationId,p.tenantId);}
  }
  async search(p:Principal,r:RetrievalRequest,signal:AbortSignal,guard:()=>Promise<Principal>=async()=>p):Promise<RetrievalResult>{
    const query=r.query.normalize('NFC').trim();
    if(!query||Buffer.byteLength(query)>1600||!Array.isArray(r.kbIds)||r.kbIds.length>20||!r.kbIds.every(isUuid))
      throw new DomainError('RETRIEVAL_INVALID','查询内容或知识库无效',400);
    const service=AbortSignal.any([signal,AbortSignal.timeout(this.deadlineMs)]);
    const compute=AbortSignal.any([service,AbortSignal.timeout(Math.max(1,this.deadlineMs-400))]);
    if(this.running.has(p.userId)||this.running.size>=8)throw new DomainError('RETRIEVAL_BUSY','检索正在处理中',429);
    this.running.add(p.userId);
    try{
      const scopes=await deadline(this.libraries(p,[...new Set(r.kbIds)]),service);
      if(!scopes)return empty(['deadline']);
      if(!scopes.length)return empty();
      const kbIds=scopes.map(s=>s.kbId),missing=new Set<string>();
      let keywordMode:KeywordMode='exact_terms';
      type Keyword={mode:KeywordMode;rows:Chunk[]};
      const exact=async():Promise<Keyword>=>{
        if(compute.aborted)return {mode:'exact_terms',rows:[]};
        try{return {mode:'exact_terms',rows:await this.keyword(p,kbIds,query)};}
        catch{missing.add('keyword');return {mode:'exact_terms',rows:[]};}
      };
      const keyword=(async():Promise<Keyword>=>{
        let enabled=false;
        try{enabled=!numberedTerm.test(query)&&!!ngramQuery(query)&&!!await this.ngramEnabled?.();}
        catch{missing.add('keyword_ngram');}
        if(!enabled||compute.aborted)return exact();
        if(this.fulltextInFlight>=8){missing.add('keyword_ngram_busy');return exact();}
        this.fulltextInFlight++;
        const stop=new AbortController();
        // Run exact terms as a fallback if a common ngram has a long posting list.
        const broad=this.fulltext(p,kbIds,query).then(rows=>({mode:'fulltext_ngram' as const,rows}),()=>{
          missing.add('keyword_ngram');return {mode:'fulltext_ngram' as const,rows:[]};
        }).finally(()=>{this.fulltextInFlight--;});
        const exactJob=Promise.race([pause(160,undefined,{signal:stop.signal}).catch(()=>{}),broad.then(()=>{})])
          .then(()=>stop.signal.aborted?{mode:'exact_terms' as const,rows:[]}:exact());
        try{
          const first=await Promise.race([broad,exactJob]);
          if(first.rows.length){
            if(first.mode==='exact_terms')missing.add('keyword_ngram_fallback');
            return first;
          }
          return first.mode==='fulltext_ngram'?await exactJob:await broad;
        }finally{stop.abort();}
      })();
      const profiles=new Map<string,IndexProfile>();
      const vectorHits=new Map<string,VectorIdentity[]>();
      let keywordRows:Chunk[]=[];
      const semantic=r.semantic!==false;
      const scopeMatches=(expected:VectorScope[],actual:VectorScope)=>expected.some(s=>s.kbId===actual.kbId&&
        s.generation===actual.generation&&s.profileId===actual.profileId);
      const groupIds=[...new Set(scopes.map(s=>s.profileId))];
      // Bound provider fan-out without excluding the remaining libraries from keyword search.
      if(semantic&&groupIds.length>4)missing.add('semantic_profile_limit');
      const budgetedVector=async(id:string)=>{
        let stage='embedding';
        try{
          compute.throwIfAborted();
          const profile=await pinnedProfile(this.cloud,id);
          profiles.set(id,profile);
          const allowed=scopes.filter(s=>s.profileId===id);
          const live=await guard();
          if(live.userId!==p.userId||live.tenantId!==p.tenantId)return;
          const eligible=(await this.libraries(live,allowed.map(a=>a.kbId))).filter(s=>scopeMatches(allowed,s));
          if(!eligible.length)return;
          const embedding=await this.metered(live,profile.model,profile.workspace,[query],profile.rate,
            async()=>{
              const again=await guard();
              if(again.userId!==p.userId||again.tenantId!==p.tenantId||
                !(await this.libraries(again,eligible.map(x=>x.kbId))).some(s=>scopeMatches(eligible,s)))throw staleEvidence();
            },id=>this.cloud.embed(profile,[query],compute,id),compute);
          stage='vector';
          const v=embedding.vectors[0];
          if(!v||v.length!==profile.dimensions||v.every(x=>x===0)||v.some(x=>!Number.isFinite(x)))throw new Error('RETRIEVAL_VECTOR_INVALID');
          const again=await guard();
          const stillAllowed=(await this.libraries(again,eligible.map(e=>e.kbId))).filter(x=>scopeMatches(eligible,x));
          if(!stillAllowed.length||again.userId!==p.userId||again.tenantId!==p.tenantId)return;
          vectorHits.set(id,await this.cloud.search(profile,v,stillAllowed,compute));
        }catch{missing.add(stage);}
      };
      const computeFinished=Promise.all([keyword.then(found=>{keywordMode=found.mode;keywordRows=found.rows;}),...(semantic?groupIds.slice(0,4).map(budgetedVector):[])]);
      await deadline(computeFinished,compute);
      if(compute.aborted&&!keywordRows.length)missing.add('keyword_deadline');
      if(compute.aborted&&semantic&&!vectorHits.size&&!missing.has('embedding')&&!missing.has('vector'))missing.add('embedding_or_vector');
      const currentUser=await deadline(guard(),service);
      if(!currentUser)return empty(['deadline']);
      if(currentUser.userId!==p.userId||currentUser.tenantId!==p.tenantId)return empty(['authorization']);
      const ids=[...new Set([...keywordRows.map(k=>k.chunk_id),...[...vectorHits.values()].flat().map(v=>v.fields.chunk_id).filter(isUuid)])];
      const verified=await deadline(this.current(currentUser,kbIds,ids),service);
      if(!verified)return empty(['deadline']);
      const rr=new Map<string,number>();
      const add=(id:string,rank:number)=>rr.set(id,(rr.get(id)??0)+1/(60+rank));
      keywordRows.forEach((hit,i)=>{
        const current=verified.get(hit.chunk_id);
        if(current&&resourceStamp(current)===resourceStamp(hit))add(hit.chunk_id,i+1);
      });
      const seen=new Set<string>();
      for(const [id,list] of vectorHits)list.forEach((hit,i)=>{
        const v=verified.get(hit.fields.chunk_id);
        if(!v||seen.has(v.chunk_id)||v.profile_id!==id)return;
        const expected=vectorIdentity(v,v.version_no,v.chunk_id,v.profile_id,v.generation);
        if(hit.id!==expected.id||!vectorFieldNames.every(k=>hit.fields[k]===expected.fields[k]))return;
        seen.add(v.chunk_id);add(v.chunk_id,i+1);
      });
      const fused=[...rr].sort((a,b)=>b[1]-a[1]||a[0].localeCompare(b[0])).slice(0,20);
      if(!fused.length)return empty([...missing],keywordMode);
      let ordered=fused,rerankApplied=false;
      const rankFrom=groupIds.map(id=>profiles.get(id)).find((p):p is IndexProfile=>p!==undefined);
      if(semantic&&fused.length>1&&rankFrom){
        const rank=async()=>{
          compute.throwIfAborted();
          const rankProfile=await this.cloud.rankProfile(rankFrom);
          const live=await guard();
          const allow=await this.current(live,kbIds,fused.map(([id])=>id));
          const eligible=fused.filter(([id])=>allow.has(id)&&resourceStamp(allow.get(id)!)===resourceStamp(verified.get(id)!));
          if(eligible.length<2)return eligible;
          const texts=eligible.map(([id])=>allow.get(id)!.text_body);
          const result=await this.metered(live,rankProfile.model,rankProfile.workspace,[query,...texts],rankProfile.rate,
            async()=>{
              const again=await guard();
              if(again.userId!==p.userId||again.tenantId!==p.tenantId)throw staleEvidence();
              const confirmed=await this.current(again,kbIds,eligible.map(([id])=>id));
              if(eligible.some(([id])=>!confirmed.has(id)||resourceStamp(confirmed.get(id)!)!==resourceStamp(allow.get(id)!)))
                throw staleEvidence();
            },id=>this.cloud.rerank(rankProfile,query,texts,compute,id),compute);
          if(result.scores.length!==eligible.length||result.scores.some(n=>!Number.isFinite(n)||n<0||n>1))
            throw new Error('RERANK_INVALID');
          return eligible.map(([id],i)=>[id,result.scores[i]!] as [string,number]).sort((a,b)=>b[1]-a[1]);
        };
        const ranked=await deadline(rank().catch(()=>undefined),compute);
        if(ranked){rerankApplied=ranked.length>1;ordered=ranked;}
        else missing.add('rerank');
      }
      const signer=await deadline(this.proof(),service),finalPrincipal=await deadline(guard(),service);
      if(!signer||!finalPrincipal)return empty(['deadline']);
      if(finalPrincipal.userId!==p.userId||finalPrincipal.tenantId!==p.tenantId)return empty(['authorization']);
      const fresh=await deadline(this.current(finalPrincipal,kbIds,ordered.map(([id])=>id)),service);
      if(!fresh)return empty(['deadline']);
      service.throwIfAborted();
      const evidence=ordered.flatMap(([id,score])=>{
        const row=fresh.get(id);
        if(!row||resourceStamp(row)!==resourceStamp(verified.get(id)!))return [];
        return [{...contents(row),score,scoreKind:rerankApplied?'rerank' as const:'rrf' as const,
          evidenceToken:signer.seal(bound(finalPrincipal,row))}];
      }).slice(0,5);
      return {evidence,keywordMode,rerankApplied,missingStages:[...missing]};
    }catch(error){
      if(service.aborted&&!signal.aborted)return empty(['deadline']);
      throw error;
    }finally{this.running.delete(p.userId);}
  }
  async resolveForAnalysis(p:Principal,token:string){
    const signer=await this.proof(),proof=signer.open(token);
    if(proof.userId!==p.userId||proof.tenantId!==p.tenantId)throw staleEvidence();
    const r=(await this.current(p,[proof.kbId],[proof.chunkId])).get(proof.chunkId);
    if(!r||!stampMatches(p,r,proof))throw staleEvidence();
    return {value:contents(r),stamp:bound(p,r)};
  }
  async resolve(p:Principal,token:string){
    return (await this.resolveForAnalysis(p,token)).value;
  }
  async verifyAnalysis(p:Principal,evidence:readonly EvidenceStamp[],transaction?:Pick<Pool,'query'>){
    if(evidence.length>3||evidence.some(x=>!x||x.userId!==p.userId||x.tenantId!==p.tenantId||!isUuid(x.chunkId)||!isUuid(x.kbId)))
      throw staleEvidence();
    const rows=await this.current(p,[...new Set(evidence.map(x=>x.kbId))],evidence.map(x=>x.chunkId),transaction??this.pool,!!transaction);
    if(evidence.some(x=>{const r=rows.get(x.chunkId);return !r||!stampMatches(p,r,x);}))throw staleEvidence();
    return evidence.map(x=>contents(rows.get(x.chunkId)!));
  }
}
function stampMatches(p:Principal,r:Chunk,stamp:EvidenceStamp){
  return p.userId===stamp.userId&&p.tenantId===stamp.tenantId&&r.chunk_id===stamp.chunkId&&r.kb_id===stamp.kbId&&
    r.epoch===stamp.epoch&&r.document_id===stamp.documentId&&r.version_no===stamp.version&&r.content_hash===stamp.hash&&
    r.generation===stamp.generation&&r.profile_id===stamp.profileId&&r.library_revision===stamp.libraryRevision;
}
async function deadline<T>(job:Promise<T>,signal:AbortSignal):Promise<T|undefined>{
  if(signal.aborted){void job.catch(()=>{});return undefined;}
  let stop:()=>void=()=>{};
  const aborted=new Promise<undefined>(resolve=>{stop=()=>resolve(undefined);signal.addEventListener('abort',stop,{once:true});});
  try{return await Promise.race([job,aborted]);}
  finally{signal.removeEventListener('abort',stop);}
}
