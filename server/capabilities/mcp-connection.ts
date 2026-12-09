import {setTimeout as sleep} from 'node:timers/promises';
import {DomainError} from '../../contracts/errors.js';
import {McpSession,type McpDiscoveredTool} from './mcp-protocol.js';
import {mcpError,type McpTransport} from './mcp-http.js';
import {capabilityFingerprint} from './registry.js';

export const mcpBackoffMs=[1000,2000,4000,8000,16_000] as const;
type Snapshot={tools:Map<string,McpDiscoveredTool>;observedAt:string;sequence:number;epoch:string};
type Status='CONNECTING'|'READY'|'RECONNECTING'|'DISCONNECTED'|'DISABLED';
export const mcpFingerprint=(tool:McpDiscoveredTool)=>capabilityFingerprint(tool);
const deadline=(ms:number,signal:AbortSignal)=>AbortSignal.any([AbortSignal.timeout(ms),signal]);
const code=(cause:unknown)=>cause instanceof DomainError&&cause.code.startsWith('MCP_')?cause.code:'MCP_CONNECTION_FAILED';
const unavailable=()=>new DomainError('MCP_NOT_READY','远程工具尚未连通或清单需要重新确认',503);

export class RemoteMcpConnection{
  private lifetime=new AbortController();
  private status:Status='CONNECTING';
  private detail:string|null=null;
  private session:McpSession|undefined;
  private snapshot:Snapshot|undefined;
  private lastObserved:Snapshot|undefined;
  private generation=0;
  private calls=0;
  private refresh:Promise<Snapshot>|undefined;
  private work:Promise<void>|undefined;
  private connectedWork:AbortController|undefined;
  private wakeCatalog:(()=>void)|undefined;
  private barrier:Promise<void>=Promise.resolve();
  private notifying=false;
  constructor(private readonly transport:McpTransport,private readonly backoff:readonly number[]=mcpBackoffMs,
    private readonly pollMs=15_000,private readonly observe:(tools:ReadonlyMap<string,McpDiscoveredTool>)=>Promise<string>=async()=> 'local',
    private readonly notify:()=>Promise<void>=async()=>{}){}

  start(){
    if(this.work||this.lifetime.signal.aborted)return;
    const p=this.loop().finally(()=>{if(this.work===p)this.work=undefined;});this.work=p;
  }
  retry(){if(this.status==='DISCONNECTED')this.start();}
  state(){return {status:this.status,errorCode:this.detail,protocolVersion:this.session?.protocolVersion??null,
    observedAt:this.lastObserved?.observedAt??null,tools:[...(this.lastObserved?.tools.values()??[])].map(tool=>{
      try{return {...tool,fingerprint:mcpFingerprint(tool)};}
      catch{return {name:tool.name,description:tool.description,requiresTask:tool.requiresTask,fingerprint:null};}
    })};}
  activeTool(name:string){return this.status==='READY'&&this.snapshot?.tools.get(name)?
    {tool:this.snapshot.tools.get(name)!,epoch:this.snapshot.epoch}:undefined;}

  private invalidate(){
    this.generation++;this.snapshot=undefined;
    this.wakeCatalog?.();
  }
  private discover(session:McpSession){
    if(this.refresh)return this.refresh;
    const sequence=this.generation,w=this.connectedWork;
    if(!w)return Promise.reject(unavailable());
    const p=(async()=>{
      await this.barrier;
      const tools=await session.discover(deadline(10_000,w.signal));
      if(sequence!==this.generation||this.session!==session||w.signal.aborted)throw mcpError('MCP_CATALOG_CHANGED');
      const epoch=await this.observe(tools);
      if(sequence!==this.generation||this.session!==session||w.signal.aborted)throw mcpError('MCP_CATALOG_CHANGED');
      const snapshot={tools,observedAt:new Date().toISOString(),sequence,epoch};
      this.snapshot=this.lastObserved=snapshot;return snapshot;
    })().finally(()=>{if(this.refresh===p)this.refresh=undefined;});
    this.refresh=p;return p;
  }

  async invoke(name:string,fingerprint:string,epoch:string,args:Record<string,unknown>,signal:AbortSignal,
    recheck:()=>Promise<void>,sending:()=>void=()=>{}){
    const session=this.session,w=this.connectedWork;
    if(!session||!w||!this.activeTool(name)||this.calls>=2)throw unavailable();
    this.calls++;
    let result:Record<string,unknown>;
    try{
      const scoped=AbortSignal.any([signal,w.signal]);
      const fresh=await this.discover(session),tool=fresh.tools.get(name);
      if(!tool||fresh.epoch!==epoch||mcpFingerprint(tool)!==fingerprint)throw mcpError('MCP_CATALOG_CHANGED');
      await recheck();scoped.throwIfAborted();
      if(fresh.sequence!==this.generation||this.session!==session||this.snapshot?.epoch!==fresh.epoch)throw unavailable();
      sending();
      result=await session.call(name,args,scoped);
    }catch(error){
      // A failed call can have an external side effect. Reconnect discovery only, never the call.
      if((error as {code?:string})?.code==='MCP_SESSION_LOST'||(error as {code?:string})?.code==='MCP_TRANSPORT_FAILED'){
        this.invalidate();w.abort(error);
      }
      throw error;
    }finally{this.calls--;}
    return result;
  }

  private async catalogLoop(session:McpSession,w:AbortController){
    while(!w.signal.aborted){
      if(!this.snapshot){
        try{await this.discover(session);}catch(error){if((error as {code?:string})?.code!=='MCP_CATALOG_CHANGED')throw error;}
      }
      const wake=new AbortController();this.wakeCatalog=()=>wake.abort();
      await sleep(this.snapshot?this.pollMs:250,undefined,{signal:AbortSignal.any([w.signal,wake.signal])})
        .catch(error=>{if(!wake.signal.aborted)throw error;});
      this.wakeCatalog=undefined;
      if(this.snapshot&&Date.now()-Date.parse(this.snapshot.observedAt)>=this.pollMs){
        try{await this.discover(session);}catch(error){if((error as {code?:string})?.code!=='MCP_CATALOG_CHANGED')throw error;}
      }
    }
  }

  private async watchLoop(session:McpSession,w:AbortController){
    while(!w.signal.aborted&&session.canWatch){
      const window=AbortSignal.timeout(45_000);
      try{await session.watch(AbortSignal.any([window,w.signal]));}
      catch(error){if(!window.aborted||w.signal.aborted)throw error;}
      if(session.canWatch&&!w.signal.aborted){
        this.invalidate();await sleep(session.watcherRetryMs,undefined,{signal:w.signal});
        try{await this.discover(session);}catch(error){if((error as {code?:string})?.code!=='MCP_CATALOG_CHANGED')throw error;}
      }
    }
    // GET is optional. Regular catalog polling remains active after 405.
    while(!w.signal.aborted)await sleep(60_000,undefined,{signal:w.signal});
  }

  private async loop(){
    const lifetime=this.lifetime.signal;
    let failures=0;
    while(!lifetime.aborted){
      this.status=failures?'RECONNECTING':'CONNECTING';
      const w=this.connectedWork=new AbortController();
      const stop=()=>w.abort(lifetime.reason);lifetime.addEventListener('abort',stop,{once:true});
      const session=this.session=new McpSession(this.transport,()=>{
        if(this.session!==session||w.signal.aborted)return;
        this.invalidate();
        if(!this.notifying){
          this.notifying=true;
          this.barrier=this.notify().catch(error=>{w.abort(error);}).finally(()=>{this.notifying=false;});
        }
        // Clear the active catalogue immediately. Retry only a fresh complete tools/list, never an in-flight call.
      });
      let readySince=0;
      try{
        await session.initialize(deadline(10_000,w.signal));
        await this.discover(session);
        readySince=Date.now();this.status='READY';this.detail=null;
        await Promise.race([this.catalogLoop(session,w),this.watchLoop(session,w)]);
      }catch(error){if(!lifetime.aborted)this.detail=code(w.signal.aborted?w.signal.reason:error);}
      finally{
        w.abort();lifetime.removeEventListener('abort',stop);this.invalidate();this.session=undefined;this.refresh=undefined;this.connectedWork=undefined;
        await this.barrier;
        await session.close(AbortSignal.timeout(1000)).catch(()=>{});
      }
      if(lifetime.aborted)return;
      if(readySince&&Date.now()-readySince>=30_000)failures=0;
      const pause=this.backoff[failures++];
      if(pause===undefined){this.status='DISCONNECTED';return;}
      this.status='RECONNECTING';await sleep(pause,undefined,{signal:lifetime}).catch(()=>{});
    }
  }

  async close(){this.status='DISABLED';this.invalidate();this.lifetime.abort();await this.work;}
}
