import type {FastifyInstance} from 'fastify';
import {DomainError} from '../../contracts/errors.js';
import baseline from '../../contracts/windows-audio-discovery.json' with {type:'json'};
import type {AuthService} from '../authz/auth-service.js';
import type {ConfigSnapshot} from '../data/config-repository.js';

export const audioDiscoverySetting='audio.discoveryWindowsV1';
type Rule={executables:string[];publishers:string[]};
const invalid=()=>new DomainError('CONFIG_VALIDATION_FAILED','会议软件规则包含未知适配器、无效进程名或未批准的发布者');
const object=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
const ids=Object.keys(baseline) as (keyof typeof baseline)[];
export function audioDiscoveryRules(value:unknown):Record<string,Rule>{
  if(value===null||value===undefined)return Object.fromEntries(ids.map(id=>[id,{
    executables:[...baseline[id].executables],publishers:[...baseline[id].publishers]}]));
  if(!object(value)||Object.keys(value).some(id=>!Object.hasOwn(baseline,id)))throw invalid();
  const used=new Set<string>();
  return Object.fromEntries(ids.filter(id=>Object.hasOwn(value,id)).map(id=>{
    const rule=value[id];
    if(!object(rule)||Object.keys(rule).length!==2||!Object.hasOwn(rule,'executables')||!Object.hasOwn(rule,'publishers'))throw invalid();
    const {executables,publishers}=rule;
    if(!Array.isArray(executables)||executables.length<1||executables.length>8||executables.some(e=>typeof e!=='string'||
      !/^[A-Za-z0-9_-]{1,48}(?![\s\S])/.test(e))||!Array.isArray(publishers)||publishers.length<1||
      publishers.some(p=>!baseline[id].publishers.includes(p))||new Set(publishers).size!==publishers.length)throw invalid();
    for(const e of executables){const name=e.toLowerCase();if(used.has(name))throw invalid();used.add(name);}
    return [id,{executables:[...executables],publishers:[...publishers]}];
  }));
}

export function registerAudioDiscovery(app:FastifyInstance,auth:AuthService,snapshot:()=>Promise<ConfigSnapshot>){
  app.get<{Querystring:{revision:number}}>('/v1/config/windows-audio-discovery',{
    schema:{querystring:{type:'object',additionalProperties:false,required:['revision'],properties:{revision:{type:'integer',minimum:1,maximum:1000}}}}
  },async(request,reply)=>{
    const token=/^Bearer ([A-Za-z0-9_-]{32,128})$/.exec(request.headers.authorization??'')?.[1];
    if(!token)return reply.code(401).send({code:'UNAUTHENTICATED'});
    try{await auth.authenticate(token);}
    catch(error){if(error instanceof DomainError)return reply.code(error.statusCode).send({code:error.code});return reply.code(503).send({code:'AUTH_UNAVAILABLE'});}
    if(request.query.revision!==1)return reply.code(422).send({code:'AUDIO_DISCOVERY_REVISION_UNSUPPORTED'});
    try{
      const active=await snapshot();
      return {revision:1,releaseId:active.releaseId,apps:audioDiscoveryRules(active.values[audioDiscoverySetting])};
    }catch{return reply.code(503).send({code:'AUDIO_DISCOVERY_UNAVAILABLE'});}
  });
}
