import {DomainError} from '../../contracts/errors.js';
import {mcpEndpoint} from '../capabilities/mcp-http.js';
import {validRemoteToolName} from '../capabilities/mcp-protocol.js';

export const mcpServersSetting='extensions.mcpServers';
export type McpApproval={name:string;fingerprint:string;effect:'READ'|'WRITE_EXTERNAL';costMicros:string;billing?:{provider:string;product:string}};
export type McpServerSetting={id:string;url:string;enabled:boolean;credentialRef?:string;tools:McpApproval[];tenantIds:string[]};
const slug=/^[a-z0-9][a-z0-9._-]{0,47}$/;
const code=/^[A-Za-z0-9._:-]{1,64}$/;
const invalid=()=>new DomainError('MCP_SETTINGS_INVALID','远程 MCP 配置格式无效');
const object=(o:unknown):o is Record<string,unknown>=>!!o&&typeof o==='object'&&!Array.isArray(o);
const keys=(o:Record<string,unknown>,allowed:string[])=>Object.keys(o).every(k=>allowed.includes(k));
const text=(v:unknown,re:RegExp):v is string=>typeof v==='string'&&re.test(v);

export function mcpSettings(value:unknown):McpServerSetting[]{
  if(value===undefined)return [];
  if(!object(value)||!keys(value,['servers'])||!Array.isArray(value.servers)||value.servers.length>8)throw invalid();
  const ids=new Set<string>();
  return value.servers.map(s=>{
    if(!object(s)||!keys(s,['id','url','enabled','credentialRef','tools','tenantIds'])||!text(s.id,slug)||ids.has(s.id)||
      s.enabled!==undefined&&typeof s.enabled!=='boolean'||s.credentialRef!==undefined&&!text(s.credentialRef,slug)||
      s.tools!==undefined&&(!Array.isArray(s.tools)||s.tools.length>16)||s.tenantIds!==undefined&&(!Array.isArray(s.tenantIds)||
        s.tenantIds.length>32||s.tenantIds.some(id=>!text(id,/^[A-Za-z0-9_-]{1,64}$/)||id.toUpperCase()==='SYSTEM')||
        new Set(s.tenantIds).size!==s.tenantIds.length))throw invalid();
    ids.add(s.id);
    const names=new Set<string>(),tools=(s.tools as unknown[]|undefined??[]).map(t=>{
      if(!object(t)||!keys(t,['name','fingerprint','effect','costMicros','billing'])||!validRemoteToolName(t.name)||names.has(t.name)||
        !text(t.fingerprint,/^[0-9a-f]{64}$/)||t.effect!=='READ'&&t.effect!=='WRITE_EXTERNAL'||
        !text(t.costMicros,/^(0|[1-9]\d{0,14})$/))throw invalid();
      const b=t.billing;
      if(t.costMicros==='0'?b!==undefined:(!object(b)||!keys(b,['provider','product'])||!text(b.provider,code)||!text(b.product,code)))throw invalid();
      names.add(t.name);
      return {name:t.name,fingerprint:t.fingerprint,effect:t.effect,costMicros:t.costMicros,
        ...(object(b)?{billing:{provider:String(b.provider),product:String(b.product)}}:{})} as McpApproval;
    });
    return {id:s.id,url:mcpEndpoint(s.url).href,enabled:s.enabled===true,tools,tenantIds:[...(s.tenantIds as string[]|undefined??[])].sort(),
      ...(s.credentialRef?{credentialRef:s.credentialRef as string}:{})};
  });
}

export type McpCredential={url:string;read:()=>string};
export function mcpDeploymentKeys(encoded:string|undefined){
  if(encoded===undefined)return new Map<string,McpCredential>();
  if(encoded.length>32*1024)throw invalid();
  const bytes=Buffer.from(encoded,'base64');
  let data:unknown;try{data=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));}catch{throw invalid();}finally{bytes.fill(0);}
  if(!object(data)||Object.keys(data).length>8)throw invalid();
  const result=new Map<string,McpCredential>();
  for(const [ref,v] of Object.entries(data)){
    if(!text(ref,slug)||!object(v)||!keys(v,['url','bearer'])||!text(v.bearer,/^[A-Za-z0-9._~+/-]{8,2048}={0,3}$/))throw invalid();
    const bearer=v.bearer;result.set(ref,{url:mcpEndpoint(v.url).href,read:()=>bearer});
  }
  return result;
}
