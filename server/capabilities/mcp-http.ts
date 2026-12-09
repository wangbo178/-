import {lookup} from 'node:dns/promises';
import {request} from 'node:https';
import type {IncomingMessage} from 'node:http';
import {isIP} from 'node:net';
import ipaddr from 'ipaddr.js';
import {DomainError} from '../../contracts/errors.js';

export type McpRequest={method:'POST'|'GET'|'DELETE';headers:Readonly<Record<string,string>>;body?:string;signal:AbortSignal};
export type McpResponse={status:number;header(name:string):string|undefined;body:AsyncIterable<Uint8Array>;close():void};
export type McpTransport=(input:McpRequest)=>Promise<McpResponse>;
export type McpBearer=(url:URL,signal:AbortSignal)=>Promise<string|undefined>;
type Address={address:string;family:number};
export const mcpError=(code:string,message='远程工具服务暂不可用')=>new DomainError(code,message,502);

export function mcpEndpoint(raw:unknown){
  const bad=()=>new DomainError('MCP_ENDPOINT_INVALID','远程工具地址须是明确的公网 HTTPS 服务',400);
  if(typeof raw!=='string'||raw.length>512||raw.trim()!==raw||/[\\\s\p{Cc}]/u.test(raw))throw bad();
  let u:URL;try{u=new URL(raw);}catch{throw bad();}
  if(u.protocol!=='https:'||u.username||u.password||u.port||u.search||u.hash||u.hostname.length>188||isIP(u.hostname)||
    !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(u.hostname)||
    /(?:^|\.)(?:localhost|local|internal|invalid|test|example|onion|lan)$/.test(u.hostname))throw bad();
  return u;
}

export function selectMcpAddress(addresses:readonly Address[]):Address{
  if(!addresses.length||addresses.length>32||addresses.some(({address,family})=>{
    try{
      const ip=ipaddr.parse(address),version=isIP(address);
      if(!version||family!==version||ip.range()!=='unicast')return true;
      // Public IPv6 is currently allocated within 2000::/3. Reject mapped, reserved and transition addresses.
      return ip instanceof ipaddr.IPv6&&!ip.match(ipaddr.IPv6.parse('2000::'),3);
    }catch{return true;}
  }))throw mcpError('MCP_ADDRESS_BLOCKED','远程工具的地址不符合公网访问策略');
  return addresses[0]!;
}
async function withAbort<T>(operation:Promise<T>,signal:AbortSignal){
  let stop:()=>void=()=>{};
  try{
    const aborted=new Promise<never>((_,reject)=>{stop=()=>reject(signal.reason);signal.addEventListener('abort',stop,{once:true});});
    return await Promise.race([operation,aborted]);
  }finally{signal.removeEventListener('abort',stop);}
}

/** DNS resolution and the TLS socket use the same checked address, while preserving hostname/SNI validation. */
export function httpsMcpTransport(raw:string,readBearer?:McpBearer):McpTransport{
  const target=mcpEndpoint(raw);
  return async input=>{
    const {signal}=input;
    signal.throwIfAborted();
    const address=selectMcpAddress(await withAbort(lookup(target.hostname,{all:true}),signal));
    signal.throwIfAborted();
    const bearer=await readBearer?.(new URL(target.href),signal);
    if(bearer!==undefined&&!/^[A-Za-z0-9._~+/-]{8,2048}={0,3}$/.test(bearer))throw mcpError('MCP_CREDENTIAL_INVALID');
    signal.throwIfAborted();
    return await new Promise<McpResponse>((resolve,reject)=>{
      const fail=()=>reject(mcpError('MCP_TRANSPORT_FAILED'));
      const req=request(target,{method:input.method,headers:{...input.headers,'accept-encoding':'identity',
        ...(input.body!==undefined?{'content-length':String(Buffer.byteLength(input.body))}:{}),...(bearer?{authorization:'Bearer '+bearer}:{})},
        signal,agent:false,servername:target.hostname,rejectUnauthorized:true,family:address.family,
        lookup:(_hostname,_options,callback)=>callback(null,address.address,address.family),maxHeaderSize:16*1024},(res:IncomingMessage)=>{
        const status=res.statusCode??0,encoding=res.headers['content-encoding'];
        if(status>=300&&status<400||encoding&&encoding!=='identity'){
          res.destroy();reject(mcpError('MCP_TRANSPORT_POLICY'));return;
        }
        resolve({status,header:name=>{
          const raw=res.headers[name.toLowerCase()];return typeof raw==='string'?raw:undefined;
        },body:res,close:()=>res.destroy()});
      });
      req.once('error',fail);
      req.end(input.body);
    });
  };
}
