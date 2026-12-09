import {isIP,SocketAddress} from 'node:net';
import {DomainError} from '../../contracts/errors.js';

function ip(value:string){
  const family=isIP(value);
  if(!family||value.includes('%'))return undefined;
  if(family===4)return value;
  const addr=new SocketAddress({family:'ipv6',address:value}).address;
  return addr.startsWith('::ffff:')?addr.slice(7):addr;
}

export function trustedLoginProxyIps(value:unknown):ReadonlySet<string>{
  if(value===null||value===undefined||value==='')return new Set();
  if(typeof value!=='string'||value.length>768)throw badSetting();
  const parts=value.split(',');
  if(parts.length>16)throw badSetting();
  const ips=new Set<string>();
  for(const part of parts){const address=ip(part.trim());if(!address||ips.has(address))throw badSetting();ips.add(address);}
  return ips;
}
export const trustedLoginProxySetting='server.trustedLoginProxyIps';
const badSetting=()=>new DomainError('CONFIG_VALIDATION_FAILED','登录代理仅支持最多 16 个不同的明确 IP 地址');

export function loginClientIp(peer:string,forwarded:unknown,trusted:ReadonlySet<string>){
  const address=ip(peer)??'unknown';
  if(!trusted.has(address))return address;
  // The trusted proxy must replace, rather than append to, the incoming X-Forwarded-For header.
  const client=typeof forwarded==='string'&&forwarded.length<=64?ip(forwarded.trim()):undefined;
  if(!client)throw new DomainError('LOGIN_SOURCE_UNAVAILABLE','无法确认登录请求来源',503);
  return client;
}
