import {createHash,createHmac} from 'node:crypto';
import {gunzipSync} from 'node:zlib';
import {DomainError} from '../../contracts/errors.js';
import {billableNamePattern} from '../../contracts/admin-budget.js';
import {isUuid} from '../../contracts/meeting-events.js';
import {ecsRoleCredentials,ecsRoleName,type EcsCredentials} from './ecs-role.js';

type Values=Readonly<Record<string,unknown>>;
export type SlsAuditTarget={host:string;logstore:string;role:string;workspace:string};
export type AuditLookup={reservationId:string;workspace:string;model:string;dispatched:number};
export type AuditObservation={requestId:string;input:number;output:number};
const unavailable=()=>new DomainError('BILLING_AUDIT_SOURCE_UNAVAILABLE','供应商审计用量来源暂不可用',503);
const workspacePattern=/^ws-[a-z0-9-]{1,120}(?![\s\S])/;
const namePattern=/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9](?![\s\S])/;
const requestPattern=new RegExp(billableNamePattern);
export const billingAuditTag=(reservationId:string)=>'raccoon-meter-'+reservationId;
export function billingAuditTarget(v:Values):SlsAuditTarget|undefined{
  if(v['billing.audit.enabled']!==true)return undefined;
  const region=v['billing.audit.region'],project=v['billing.audit.project'],logstore=v['billing.audit.logstore'];
  const role=ecsRoleName(v['billing.audit.runtimeRoleArn']),workspace=v['bailian.workspaceId'];
  if(typeof region!=='string'||!/^[a-z]{2}-[a-z0-9-]{2,24}(?![\s\S])/.test(region)||typeof project!=='string'||!namePattern.test(project)||
    typeof logstore!=='string'||!namePattern.test(logstore)||!role||typeof workspace!=='string'||!workspacePattern.test(workspace))throw unavailable();
  return {host:`${project}.${region}.log.aliyuncs.com`,logstore,role,workspace};
}

// SLS REST V1 authentication for the GetLogsV2 POST. No URL query parameters are sent.
export function signedLogsHeaders(path:string,body:string,date:string,secret:EcsCredentials){
  const md5=createHash('md5').update(body).digest('hex').toUpperCase(),type='application/json';
  const custom={'x-acs-security-token':secret.stsToken,'x-log-apiversion':'0.6.0','x-log-bodyrawsize':String(Buffer.byteLength(body)),
    'x-log-signaturemethod':'hmac-sha1'};
  const sorted=Object.entries(custom).sort(([a],[b])=>a<b?-1:a>b?1:0).map(([k,v])=>`${k}:${v}`);
  const message=['POST',md5,type,date,...sorted,path].join('\n');
  const auth=createHmac('sha1',secret.accessKeySecret).update(message).digest('base64');
  return {...custom,'content-md5':md5,'content-type':type,date,authorization:`LOG ${secret.accessKeyId}:${auth}`};
}
const object=(v:unknown)=>v&&typeof v==='object'&&!Array.isArray(v)?v as Record<string,unknown>:undefined;
const units=(v:unknown)=>{
  if(typeof v!=='number'&&(typeof v!=='string'||!/^\d{1,9}$/.test(v)))return undefined;
  const n=Number(v);return Number.isSafeInteger(n)&&n>=0&&n<=10_000_000?n:undefined;
};
function observation(body:unknown,tag:string,lookup:AuditLookup):AuditObservation|undefined{
  const root=object(body),meta=object(root?.meta);
  if(meta?.progress==='Incomplete')return undefined;
  if(meta?.progress!=='Complete'||!Array.isArray(root?.data)||root.data.length>4)throw unavailable();
  if(root.data.length!==1)return undefined; // Never pick a duplicate or approximate match.
  const row=object(root.data[0]),input=units(row?.input_units),output=units(row?.output_units),total=units(row?.total_units);
  const id=row?.request_id,time=typeof row?.started_ms==='string'&&/^\d{10,14}$/.test(row.started_ms)?Number(row.started_ms):row?.started_ms;
  if(!row||row.trace_tag!==tag||row.workspace_id!==lookup.workspace||row.model!==lookup.model||row.source!=='model'||
    !['0','200'].includes(String(row.status_code))||typeof time!=='number'||!Number.isSafeInteger(time)||
    time<(lookup.dispatched-120)*1000||time>=(lookup.dispatched+600)*1000||
    typeof id!=='string'||!requestPattern.test(id)||input===undefined||output===undefined||total!==input+output)return undefined;
  return {requestId:id,input,output};
}

export function slsAuditReader(credentials=ecsRoleCredentials(),fetcher:typeof fetch=fetch){
  return async(target:SlsAuditTarget,lookup:AuditLookup,signal:AbortSignal)=>{
    if(!isUuid(lookup.reservationId)||lookup.workspace!==target.workspace||!workspacePattern.test(lookup.workspace)||
      !requestPattern.test(lookup.model)||!Number.isSafeInteger(lookup.dispatched)||lookup.dispatched<120)throw unavailable();
    const tag=billingAuditTag(lookup.reservationId),path='/logstores/'+target.logstore+'/logs';
    const end=Math.min(lookup.dispatched+600,Math.floor(Date.now()/1000)+1);
    if(end<=lookup.dispatched-120)throw unavailable();
    const body=JSON.stringify({from:lookup.dispatched-120,to:end,query:
      `extras.custom_data: "${tag}" and workspace_id: "${lookup.workspace}" | select request_id, model, workspace_id, source, status_code, `+
      `"extras.custom_data" as trace_tag, start_unix_timestamp as started_ms, "usage.input_tokens" as input_units, `+
      `"usage.output_tokens" as output_units, "usage.total_tokens" as total_units limit 4`,line:0,offset:0});
    const secret=await credentials(target.role);
    signal.throwIfAborted();
    try{
      const res=await fetcher(`https://${target.host}${path}`,{method:'POST',redirect:'error',signal:AbortSignal.any([signal,AbortSignal.timeout(8000)]),
        headers:{...signedLogsHeaders(path,body,new Date().toUTCString(),secret),'accept-encoding':'gzip'},body});
      if(!res.ok||!res.body){await res.body?.cancel().catch(()=>{});throw unavailable();}
      const reader=res.body.getReader();let length=0;const parts:Uint8Array[]=[];
      try{
        for(;;){const row=await reader.read();if(row.done)break;
          length+=row.value.length;if(length>65536)throw unavailable();parts.push(row.value);}
        const raw=Buffer.concat(parts);
        // Fetch may already have decoded standard Content-Encoding. SLS can also return a gzip body with its own header.
        const decoded=raw[0]===0x1f&&raw[1]===0x8b?gunzipSync(raw,{maxOutputLength:65536}):raw;
        return observation(JSON.parse(decoded.toString('utf8')),tag,lookup);
      }finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
    }catch{throw unavailable();}
  };
}
