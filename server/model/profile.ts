import {DomainError} from '../../contracts/errors.js';
import type {ConfigRepository} from '../data/config-repository.js';
import type {PrivateKeyRing} from '../config/crypto.js';
import {record} from '../asr/fun-asr.js';

export type ModelProfile={releaseId:string;url:string;workspace:string;model:string;secretId:string;secretVersion:number;
  inputRate:bigint;outputRate:bigint;maxOutputTokens?:number};
export function modelProfile(releaseId:string,values:Readonly<Record<string,unknown>>):ModelProfile{
  if(values['modelGateway.enabled']!==true)throw new DomainError('MODEL_GATEWAY_DISABLED','系统尚未开启会议分析',503);
  const workspace=values['bailian.workspaceId'],region=values['bailian.region'],endpoint=values['bailian.baseUrl'],model=values['models.chat'];
  const ref=record(values['bailian.apiKey']),a=values['modelGateway.inputMicrosPerMillion'],b=values['modelGateway.outputMicrosPerMillion'];
  const max=values['modelGateway.maxOutputTokens'];
  const rate=(v:unknown):v is number=>typeof v==='number'&&Number.isSafeInteger(v)&&v>0&&v<=1_000_000_000;
  if(typeof workspace!=='string'||!/^ws-[a-z0-9-]+$/.test(workspace)||(region!=='cn-beijing'&&region!=='ap-southeast-1')||
    typeof endpoint!=='string'||typeof model!=='string'||!/^qwen[-a-z0-9.]{1,64}$/.test(model)||
    typeof ref?.secretId!=='string'||typeof ref.secretVersion!=='number'||!Number.isSafeInteger(ref.secretVersion)||ref.secretVersion<1||
    !rate(a)||!rate(b)||max!=null&&(!Number.isSafeInteger(max)||typeof max!=='number'||max<64||max>2048))
    throw new DomainError('MODEL_PROFILE_INVALID','会议分析配置不完整',503);
  const url=URL.parse(endpoint);
  if(!url||url.protocol!=='https:'||url.host!==workspace+'.'+region+'.maas.aliyuncs.com'||url.username||url.password)
    throw new DomainError('MODEL_PROFILE_INVALID','不允许的模型服务端点',503);
  return {releaseId,url:'https://'+url.host+'/compatible-mode/v1/chat/completions',workspace,model,
    secretId:ref.secretId,secretVersion:ref.secretVersion,inputRate:BigInt(a),outputRate:BigInt(b),...(typeof max==='number'?{maxOutputTokens:max}:{})};
}
export async function loadModelKey(repository:ConfigRepository,ring:PrivateKeyRing,profile:ModelProfile){
  const key=await repository.systemSecret('bailian.apiKey',profile.secretId,profile.secretVersion,ring,new URL(profile.url).origin);
  try{
    const value=key.toString('utf8').trim();
    if(!/^[A-Za-z0-9._-]{8,512}$/.test(value))throw new DomainError('MODEL_UPSTREAM_AUTH','模型服务凭据不可用',503);
    return value;
  }finally{key.fill(0);}
}
