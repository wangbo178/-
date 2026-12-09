import {randomUUID} from 'node:crypto';
import {mcpError,type McpResponse,type McpTransport} from './mcp-http.js';

export const mcpVersions=['2025-11-25','2025-06-18','2025-03-26'] as const;
export type McpVersion=typeof mcpVersions[number];
type JsonObject=Record<string,unknown>;
export type McpDiscoveredTool={name:string;description:string;inputSchema:JsonObject;outputSchema?:JsonObject;requiresTask:boolean};
const maxReply=320*1024,maxStream=2*1024*1024;
const protocol=()=>mcpError('MCP_PROTOCOL_INVALID','远程工具服务返回了无效协议数据');
const object=(value:unknown):JsonObject|undefined=>value&&typeof value==='object'&&!Array.isArray(value)?value as JsonObject:undefined;
const media=(r:McpResponse)=>r.header('content-type')?.split(';')[0]?.trim().toLowerCase();
export const validRemoteToolName=(value:unknown):value is string=>typeof value==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(value);

function decode(value:string):JsonObject{
  try{const data=object(JSON.parse(value));if(data)return data;}catch{/* Report only the protocol error. */}
  throw protocol();
}

async function readJson(r:McpResponse,signal:AbortSignal){
  const decoder=new TextDecoder('utf-8',{fatal:true});let bytes=0,text='';
  try{for await(const chunk of r.body){
    signal.throwIfAborted();bytes+=chunk.byteLength;if(bytes>maxReply)throw protocol();text+=decoder.decode(chunk,{stream:true});
  }return decode(text+decoder.decode());}catch{signal.throwIfAborted();throw protocol();}
}

async function* events(r:McpResponse,signal:AbortSignal,limit:number,onRetry?:(ms:number)=>void){
  const d=new TextDecoder('utf-8',{fatal:true});let bytes=0,carry='',size=0;const data:string[]=[];
  function line(raw:string){
    if(raw.length>maxReply)throw protocol();
    if(raw===''){
      const full=data.length?data.join('\n'):undefined;data.length=0;size=0;return full;
    }
    if(raw==='data'||raw.startsWith('data:')){
      const value=raw.slice(5).replace(/^ /,'');size+=Buffer.byteLength(value)+1;
      if(size>maxReply||data.length>=4096)throw protocol();data.push(value);
    }
    if(/^retry: ?\d{1,12}$/.test(raw))onRetry?.(Number(raw.slice(6)));
    return undefined;
  }
  try{
    for await(const chunk of r.body){
      signal.throwIfAborted();bytes+=chunk.byteLength;if(bytes>limit)throw protocol();carry+=d.decode(chunk,{stream:true});
      let m:RegExpExecArray|null;const lines=/\r\n|\r(?!$)|\n/g;let at=0;
      while((m=lines.exec(carry))!==null){
        const full=line(carry.slice(at,m.index));at=lines.lastIndex;if(full)yield decode(full);
      }
      carry=carry.slice(at);if(carry.length>maxReply)throw protocol();
    }
    carry+=d.decode();
    if(carry.endsWith('\r')){const full=line(carry.slice(0,-1));if(full)yield decode(full);carry='';}
    if(carry||data.length)throw protocol();
  }catch{signal.throwIfAborted();throw protocol();}
}

export class McpSession{
  private sessionId:string|undefined;
  private version:McpVersion|undefined;
  private wantsEvents=false;
  private watcherSupported=true;
  private retryMs=1000;
  constructor(private readonly transport:McpTransport,private readonly listChanged:()=>void){}
  get protocolVersion(){return this.version;}
  get canWatch(){return this.wantsEvents&&this.watcherSupported&&!!this.version;}
  get watcherRetryMs(){return this.retryMs;}

  private headers(json=false){return {'accept':json?'application/json, text/event-stream':'text/event-stream',
    ...(json?{'content-type':'application/json'}:{}),...(this.version?{'mcp-protocol-version':this.version}:{}),
    ...(this.sessionId?{'mcp-session-id':this.sessionId}:{})};}
  private notification(o:JsonObject){
    if(o.jsonrpc!=='2.0')throw protocol();
    if(Object.hasOwn(o,'id')||typeof o.method!=='string')throw protocol();
    if(o.method==='notifications/tools/list_changed')this.listChanged();
    // No roots, sampling or client-side actions are advertised or forwarded.
  }
  private status(r:McpResponse){
    if(r.status===404&&this.sessionId)throw mcpError('MCP_SESSION_LOST');
    if(r.status===401||r.status===403)throw mcpError('MCP_AUTH_REQUIRED','远端认证未配置或权限不足');
    if(r.status!==200)throw mcpError('MCP_HTTP_FAILED');
  }
  private async rpc(method:string,params:JsonObject,signal:AbortSignal){
    const id=randomUUID(),r=await this.transport({method:'POST',headers:this.headers(true),
      body:JSON.stringify({jsonrpc:'2.0',id,method,params}),signal});
    try{
      this.status(r);
      const unpack=(o:JsonObject)=>{
        if(o.jsonrpc!=='2.0'||o.id!==id||Object.hasOwn(o,'method'))throw protocol();
        if(Object.hasOwn(o,'error'))throw mcpError('MCP_RPC_REJECTED');
        const result=object(o.result);if(!result)throw protocol();return result;
      };
      if(media(r)==='application/json')return {result:unpack(await readJson(r,signal)),session:r.header('mcp-session-id')};
      if(media(r)==='text/event-stream'){
        for await(const message of events(r,signal,maxReply,ms=>{this.retryMs=Math.min(16_000,Math.max(1000,ms));})){
          if(Object.hasOwn(message,'id'))return {result:unpack(message),session:r.header('mcp-session-id')};
          this.notification(message);
        }
      }
      throw protocol();
    }finally{r.close();}
  }
  async initialize(signal:AbortSignal){
    if(this.version)throw protocol();
    const {result,session}=await this.rpc('initialize',{protocolVersion:mcpVersions[0],capabilities:{},
      clientInfo:{name:'Raccoon Meeting Agent',version:'0.1.0'}},signal);
    const version=mcpVersions.find(item=>item===result.protocolVersion);
    if(!version)throw mcpError('MCP_VERSION_UNSUPPORTED','远程工具服务使用了不支持的协议版本');
    const tools=object(object(result.capabilities)?.tools);
    if(!tools)throw mcpError('MCP_TOOLS_UNAVAILABLE','远程服务没有声明工具能力');
    if(session!==undefined&&!/^[\x21-\x2b\x2d-\x7e]{1,256}$/.test(session))throw protocol();
    this.version=version;this.sessionId=session;this.wantsEvents=tools.listChanged===true;
    const r=await this.transport({method:'POST',signal,headers:this.headers(true),
      body:JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'})});
    try{if(r.status!==202){this.status(r);throw protocol();}}finally{r.close();}
  }

  async discover(signal:AbortSignal){
    if(!this.version)throw protocol();
    const tools=new Map<string,McpDiscoveredTool>(),seen=new Set<string>();
    let cursor:string|undefined;
    for(let i=0;i<8;i++){
      const {result}=await this.rpc('tools/list',cursor?{cursor}:{},signal);
      if(!Array.isArray(result.tools)||result.tools.length>128)throw protocol();
      for(const value of result.tools){
        const t=object(value),name=t?.name,input=object(t?.inputSchema),output=object(t?.outputSchema);
        if(!validRemoteToolName(name)||tools.has(name)||!input||t?.outputSchema!==undefined&&!output||tools.size===128)throw protocol();
        const description=typeof t?.description==='string'?[...t.description.slice(0,1600)]
          .filter(c=>!/\p{Cc}|\p{Cf}/u.test(c)||c==='\n').join('').slice(0,800)!:'';
        tools.set(name,{name,description,inputSchema:input,...(output?{outputSchema:output}:{}),
          requiresTask:object(t?.execution)?.taskSupport==='required'});
      }
      if(result.nextCursor===undefined)return tools;
      const next=result.nextCursor;
      if(typeof next!=='string'||!next.length||next.length>1024||seen.has(next))throw protocol();
      seen.add(next);cursor=next;
    }
    throw protocol();
  }
  async call(name:string,args:JsonObject,signal:AbortSignal){
    if(!this.version||!validRemoteToolName(name))throw protocol();
    return (await this.rpc('tools/call',{name,arguments:args},signal)).result;
  }

  async watch(signal:AbortSignal){
    if(!this.canWatch)return;
    const r=await this.transport({method:'GET',headers:this.headers(),signal});
    try{
      if(r.status===405){this.watcherSupported=false;return;}
      this.status(r);
      if(media(r)!=='text/event-stream')throw protocol();
      for await(const message of events(r,signal,maxStream,ms=>{this.retryMs=Math.min(16_000,Math.max(1000,ms));}))this.notification(message);
    }finally{r.close();}
  }
  async close(signal:AbortSignal){
    if(!this.sessionId)return;
    const r=await this.transport({method:'DELETE',headers:this.headers(),signal});r.close();
  }
}
