import {DomainError} from '../../contracts/errors.js';
import type {CredentialKey} from '../../contracts/provider-credentials.js';

type Values=Readonly<Record<string,unknown>>;
type Target={origin:string;collection?:string;workspace?:string};
const invalid=()=>new DomainError('CREDENTIAL_TARGET_INVALID','当前供应商地址或资源配置无效',422);
export function providerTarget(key:CredentialKey,v:Values):Target{
  if(key==='bailian.apiKey'){
    const workspace=v['bailian.workspaceId'],region=v['bailian.region'];
    const url=typeof v['bailian.baseUrl']==='string'?URL.parse(v['bailian.baseUrl']):null;
    if(typeof workspace!=='string'||!/^ws-[a-z0-9-]+$/.test(workspace)||!['cn-beijing','ap-southeast-1'].includes(String(region))||
      !url||url.protocol!=='https:'||url.host!==workspace+'.'+region+'.maas.aliyuncs.com'||url.username||url.password)throw invalid();
    return {origin:url.origin,workspace};
  }
  const url=typeof v['dashvector.endpoint']==='string'?URL.parse(v['dashvector.endpoint']):null;
  const region=v['dashvector.region'],collection=v['dashvector.collection'];
  if(!url||url.protocol!=='https:'||url.username||url.password||url.pathname!=='/'||url.search||url.hash||
    typeof region!=='string'||!/^[a-z]{2}-[a-z0-9-]+$/.test(region)||url.host.split('.').length!==5||
    !/^vrs-[a-z0-9-]+$/.test(url.host.split('.')[0]!)||!url.host.endsWith('.dashvector.'+region+'.aliyuncs.com')||
    typeof collection!=='string'||!/^[A-Za-z][A-Za-z0-9_-]{0,62}$/.test(collection))throw invalid();
  return {origin:url.origin,collection};
}
const object=(v:unknown)=>v&&typeof v==='object'&&!Array.isArray(v)?v as Record<string,unknown>:undefined;
const failed=()=>new DomainError('CREDENTIAL_PROBE_FAILED','供应商未确认该凭据可以读取当前资源',422);

export function providerProbe(fetcher:typeof fetch=fetch){
  return async(key:CredentialKey,values:Values,secret:Buffer)=>{
    const target=providerTarget(key,values),token=secret.toString('ascii');
    const model=values['models.chat'];
    const args=new URLSearchParams({page_no:'1',page_size:'1'});
    if(typeof model==='string'&&/^qwen[-a-z0-9.]{1,64}$/.test(model))args.set('model',model);
    const relative=key==='bailian.apiKey'?'/api/v1/models?'+args:'/v1/collections/'+encodeURIComponent(target.collection!);
    const headers:Record<string,string>=key==='bailian.apiKey'?{authorization:'Bearer '+token,'X-DashScope-WorkSpace':target.workspace!}:
      {'dashvector-auth-token':token};
    try{
      const reply=await fetcher(target.origin+relative,{method:'GET',headers,redirect:'error',signal:AbortSignal.timeout(8000)});
      if(!reply.ok||!reply.body){await reply.body?.cancel().catch(()=>{});throw failed();}
      const reader=reply.body.getReader();let size=0;const parts:Uint8Array[]=[];
      try{
        for(;;){const next=await reader.read();if(next.done)break;
          size+=next.value.length;if(size>262144)throw failed();parts.push(next.value);}
        const result=object(JSON.parse(Buffer.concat(parts).toString('utf8'))),out=object(result?.output);
        if(key==='bailian.apiKey'){
          if(result?.success!==true||!Array.isArray(out?.models)||!out.models.length||
            args.has('model')&&!out.models.some(item=>object(item)?.model===model))throw failed();
        }else if(result?.code!==0||out?.name!==target.collection)throw failed();
      }finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
    }catch{throw failed();}
  };
}
