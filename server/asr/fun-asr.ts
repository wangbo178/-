import {createHash,randomUUID} from 'node:crypto';
import WebSocket,{type RawData} from 'ws';
import {DomainError} from '../../contracts/errors.js';
import {maxAsrSegmentMs,type AsrBinding,type TranscriptUpdate} from '../../contracts/asr.js';
import type {ConfigRepository} from '../data/config-repository.js';
import type {PrivateKeyRing} from '../config/crypto.js';

export type ProviderResult={utteranceId:string;final:boolean;beginMs:number;endMs:number|null;text:string};
export interface AsrProvider{
  ready:Promise<void>;finished:Promise<{durationSeconds:number|null}>;
  providerRequestId?:string;
  send(pcm:Buffer):Promise<void>;finish():Promise<void>;close():void;
}
export type OpenProvider=(profile:AsrProfile, onResult:(value:ProviderResult)=>void)=>AsrProvider;
export type AsrProfile={url:string;model:string;workspace:string;secretId:string;secretVersion:number;rateMicros:bigint};
type Json=Record<string,unknown>;
export function record(x:unknown):Json|undefined{
  return x!==null&&typeof x==='object'&&!Array.isArray(x)?x as Json:undefined;
}
export function readProfile(values:Readonly<Json>):AsrProfile{
  if(values['asr.enabled']!==true)throw new DomainError('ASR_DISABLED','实时转写尚未启用',503);
  const hostUrl=values['bailian.nativeBaseUrl'],workspace=values['bailian.workspaceId'],region=values['bailian.region'];
  const model=values['models.asr'],rate=values['asr.rateMicrosPerSecond'],ref=record(values['bailian.apiKey']);
  if(typeof hostUrl!=='string'||typeof workspace!=='string'||!/^ws-[a-z0-9-]+$/.test(workspace)||
    (region!=='cn-beijing'&&region!=='ap-southeast-1')||model!=='fun-asr-realtime'||
    typeof rate!=='number'||!Number.isSafeInteger(rate)||rate<=0||rate>1_000_000||
    typeof ref?.secretId!=='string'||typeof ref.secretVersion!=='number'||!Number.isSafeInteger(ref.secretVersion))
    throw new DomainError('ASR_PROFILE_INVALID','实时转写配置不完整',503);
  const url=URL.parse(hostUrl);
  if(!url||url.protocol!=='https:'||url.host!==workspace+'.'+region+'.maas.aliyuncs.com'||url.username||url.password)
    throw new DomainError('ASR_PROFILE_INVALID','不允许的百炼实时端点',503);
  return {url:'wss://'+url.host+'/api-ws/v1/inference',workspace,model,secretId:ref.secretId,
    secretVersion:ref.secretVersion,rateMicros:BigInt(rate)};
}
const socketError=(code='ASR_UPSTREAM_UNAVAILABLE')=>new DomainError(code,'实时转写服务不可用',503);
export async function loadProvider(repo:ConfigRepository,ring:PrivateKeyRing,profile:AsrProfile):Promise<OpenProvider>{
  const plaintext=await repo.systemSecret('bailian.apiKey',profile.secretId,profile.secretVersion,ring,'https://'+new URL(profile.url).host);
  let token:string;
  try{
    token=plaintext.toString('utf8').trim();
    if(!/^[A-Za-z0-9._-]{8,512}$/.test(token))throw socketError('ASR_UPSTREAM_CREDENTIAL');
  }finally{plaintext.fill(0);}
  return (p,result)=>openFunAsr(p,token,result);
}
export function openFunAsr(profile:AsrProfile,token:string,onResult:(value:ProviderResult)=>void):AsrProvider{
  const upstream=new WebSocket(profile.url,{headers:{Authorization:'Bearer '+token,'X-DashScope-WorkSpace':profile.workspace},
    handshakeTimeout:7500,perMessageDeflate:false,maxPayload:128*1024,followRedirects:false});
  const task=randomUUID();
  let activate!:()=>void,failStart!:(error:Error)=>void,done!:(usage:{durationSeconds:number|null})=>void,failEnd!:(e:Error)=>void;
  const ready=new Promise<void>((ok,fail)=>{activate=ok;failStart=fail;});
  const finished=new Promise<{durationSeconds:number|null}>((ok,fail)=>{done=ok;failEnd=fail;});
  void ready.catch(()=>{});void finished.catch(()=>{});
  let stage:'starting'|'open'|'finishing'|'closed'='starting',durationSeconds:number|null=null;
  const alarm=setTimeout(()=>fail(socketError('ASR_UPSTREAM_TIMEOUT')),10_000);alarm.unref();
  function fail(error:Error){
    if(stage==='closed')return;stage='closed';clearTimeout(alarm);failStart(error);failEnd(error);
    upstream.terminate();
  }
  function send(value:string|Buffer){
    return new Promise<void>((ok,reject)=>{
      if(upstream.readyState!==WebSocket.OPEN||upstream.bufferedAmount>128*1024)return reject(socketError());
      upstream.send(value,error=>error?reject(socketError()):ok());
    });
  }
  const command=(action:string,payload:Json)=>JSON.stringify({header:{action,task_id:task,streaming:'duplex'},payload});
  upstream.once('open',()=>void send(command('run-task',{task_group:'audio',task:'asr',function:'recognition',
    model:profile.model,parameters:{sample_rate:16000,format:'pcm'},input:{}})).catch(fail));
  upstream.on('message',(data:RawData,isBinary)=>{
    try{
      if(isBinary)throw socketError('ASR_UPSTREAM_PROTOCOL');
      const message=record(JSON.parse(data.toString())),h=record(message?.header),p=record(message?.payload);
      if(h?.task_id!==task)throw socketError('ASR_UPSTREAM_PROTOCOL');
      if(h.event==='task-started'&&stage==='starting'){stage='open';clearTimeout(alarm);activate();return;}
      if(h.event==='task-failed'){
        const code=String(h.error_code??'');
        throw socketError(/quota|limit|throttl/i.test(code)?'ASR_UPSTREAM_LIMIT':/auth|access|forbid|api.?key/i.test(code)?'ASR_UPSTREAM_CREDENTIAL':'ASR_UPSTREAM_TASK_FAILED');
      }
      if(h.event==='task-finished'&&stage==='finishing'){stage='closed';done({durationSeconds});upstream.close();return;}
      if(h.event!=='result-generated'||(stage!=='open'&&stage!=='finishing'))return;
      const usage=record(p?.usage)?.duration;
      if(typeof usage==='number'&&Number.isSafeInteger(usage)&&usage>=0&&usage<86_400)durationSeconds=Math.max(durationSeconds??0,usage);
      const sentence=record(record(p?.output)?.sentence);
      if(!sentence||sentence.heartbeat===true||typeof sentence.text!=='string'||!sentence.text.trim())return;
      const start=sentence.begin_time,end=sentence.end_time,id=sentence.sentence_id;
      if(typeof start!=='number'||!Number.isSafeInteger(start)||start<0||start>maxAsrSegmentMs||
        (end!==null&&end!==undefined&&(typeof end!=='number'||!Number.isSafeInteger(end)||end<start||end>maxAsrSegmentMs))||
        typeof id!=='number'||!Number.isSafeInteger(id)||id<1||sentence.text.length>32000)throw socketError('ASR_UPSTREAM_PROTOCOL');
      onResult({utteranceId:String(id),final:sentence.sentence_end===true,beginMs:start,endMs:typeof end==='number'?end:null,text:sentence.text});
    }catch(error){fail(error instanceof DomainError?error:socketError('ASR_UPSTREAM_PROTOCOL'));}
  });
  upstream.on('error',()=>fail(socketError()));
  upstream.on('unexpected-response',(_request,response)=>{
    const status=response.statusCode??0;response.destroy();
    fail(socketError(status===401||status===403?'ASR_UPSTREAM_CREDENTIAL':status===429?'ASR_UPSTREAM_LIMIT':'ASR_UPSTREAM_UNAVAILABLE'));
  });
  upstream.on('close',()=>fail(socketError()));
  return {ready,finished,send,providerRequestId:task,async finish(){
    if(stage!=='open')throw socketError('ASR_UPSTREAM_PROTOCOL');
    stage='finishing';await send(command('finish-task',{input:{}}));
  },close(){fail(socketError());}};
}

export class TranscriptMapper{
  private readonly finals=new Map<string,{fingerprint:string;revision:number}>();
  private updateSeq=0;
  constructor(private readonly binding:AsrBinding){}
  map(result:ProviderResult,base:number,sent:number):TranscriptUpdate|undefined{
    const prior=this.finals.get(result.utteranceId);
    const final=result.final;
    if(prior&&!final)return undefined;
    const startMs=base+Math.min(sent,result.beginMs),endMs=base+Math.min(sent,result.endMs??sent);
    const fingerprint=JSON.stringify([result.text,startMs,endMs]);
    if(prior?.fingerprint===fingerprint)return undefined;
    const revision=final?(prior?.revision??0)+1:0;
    if(final)this.finals.set(result.utteranceId,{fingerprint,revision});
    // Namespace by stream and track; the previous provider connection can never
    // revise a segment in the replacement stream even if it reuses sentence IDs.
    const hash=createHash('sha1').update(Buffer.from(this.binding.meetingId.replaceAll('-',''),'hex'))
      .update([this.binding.trackId,this.binding.streamId,result.utteranceId].join(':')).digest('hex');
    const segmentId=[hash.slice(0,8),hash.slice(8,12),'5'+hash.slice(13,16),
      ((Number.parseInt(hash[16]!,16)&3)|8).toString(16)+hash.slice(17,20),hash.slice(20,32)].join('-');
    return {trackId:this.binding.trackId,streamId:this.binding.streamId,providerUtteranceId:result.utteranceId,
      updateSeq:++this.updateSeq,segmentId,revision,final,startMs,endMs,text:result.text};
  }
}
