import {randomUUID} from 'node:crypto';
import type {Pool,PoolConnection,RowDataPacket} from 'mysql2/promise';
import type {CapabilityManifest} from '../../contracts/capabilities.js';
import {DomainError} from '../../contracts/errors.js';
import {mcpServersSetting,mcpSettings,type McpApproval,type McpCredential,type McpServerSetting} from '../config/mcp-settings.js';
import type {ConfigSnapshot} from '../data/config-repository.js';
import type {CapabilityAdapter,CapabilityRuntime} from './executions.js';
import {McpSession,type McpDiscoveredTool} from './mcp-protocol.js';
import {RemoteMcpConnection,mcpFingerprint} from './mcp-connection.js';
import {httpsMcpTransport,mcpError,type McpTransport,type McpBearer} from './mcp-http.js';
import {CapabilityRegistry,capabilityFingerprint,describeCapability,type CapabilityJson} from './registry.js';

type TransportFactory=(url:string,bearer?:McpBearer)=>McpTransport;
type Peer={server:McpServerSetting;releaseId:string;settingsHash:string;link:RemoteMcpConnection;cache:Map<string,CapabilityRuntime>};
const unavailable=()=>new DomainError('MCP_NOT_READY','远程服务未启用或清单需要重新审核',503);
const mismatch=()=>new DomainError('CAPABILITY_COMMAND_CONFLICT','远程工具版本或清单已变化，请重新审批',409);
const schemaDialects=new Set(['https://json-schema.org/draft/2020-12/schema','https://json-schema.org/draft/2020-12/schema#','http://json-schema.org/draft-07/schema#']);
const textOutput={type:'object',properties:{text:{type:'string',maxLength:128*1024}},required:['text'],additionalProperties:false};
const maxCatalog=320*1024;
const pack=(tool:McpDiscoveredTool)=>{
  try{return {...tool,fingerprint:mcpFingerprint(tool)};}
  catch{return {name:tool.name,description:tool.description,requiresTask:tool.requiresTask,fingerprint:null};}
};
function catalog(tools:ReadonlyMap<string,McpDiscoveredTool>){
  const packed=[...tools.values()].map(pack).sort((a,b)=>a.name.localeCompare(b.name,'en'));
  const hash=capabilityFingerprint(packed.map(x=>[x.name,x.fingerprint]));
  let remaining=maxCatalog;
  const toolsJson=JSON.stringify(packed.map(x=>{
    const size=Buffer.byteLength(JSON.stringify(x));remaining-=size;
    if(remaining>=0)return x;
    return {name:x.name,description:x.description,fingerprint:x.fingerprint,requiresTask:x.requiresTask,schemaOmitted:true};
  }));
  return {hash,toolsJson};
}

function executionSchema(raw:Record<string,unknown>,depth=0):Record<string,unknown>{
  if(depth>8)throw unavailable();
  const node={...raw};
  if(Object.hasOwn(node,'$schema')){
    if(typeof node.$schema!=='string'||!schemaDialects.has(node.$schema))throw unavailable();
    delete node.$schema;
  }
  if(node.type==='object'&&node.additionalProperties===undefined)node.additionalProperties=false;
  if(node.type==='object'&&node.properties===undefined)node.properties={};
  const nested=(x:unknown):x is Record<string,unknown>=>!!x&&typeof x==='object'&&!Array.isArray(x);
  if(node.type==='object'&&nested(node.properties))node.properties=Object.fromEntries(Object.entries(node.properties)
    .map(([k,v])=>[k,nested(v)?executionSchema(v,depth+1):v]));
  if(node.type==='array'&&nested(node.items))node.items=executionSchema(node.items,depth+1);
  return node;
}

async function release(db:Pool|PoolConnection,expected:string,lock:boolean){
  const [rows]=await db.execute<RowDataPacket[]>(`SELECT release_id FROM system_config_snapshots WHERE scope_id='SYSTEM' AND active=1${lock?' FOR SHARE':''}`);
  if(rows[0]?.release_id!==expected)throw mismatch();
}

export class McpManager{
  private current:McpServerSetting[]=[];
  private releaseId:string|undefined;
  private readonly peers=new Map<string,Peer>();
  private readonly closing=new Set<Promise<void>>();
  private readonly probing=new Set<string>();
  private readonly nextProbe=new Map<string,number>();
  private closed=false;
  constructor(private readonly pool:Pool,private readonly snapshot:()=>Promise<ConfigSnapshot>,private readonly storedKeys:ReadonlyMap<string,McpCredential>,
    private readonly transport:TransportFactory=httpsMcpTransport,private readonly locks:Pool=pool){}

  async refresh(){
    const {releaseId,values}=await this.snapshot();
    if(this.closed||releaseId===this.releaseId)return;
    const desired=mcpSettings(values[mcpServersSetting]);
    // Publish the new desired set before starting network tasks, so the old set cannot send again.
    this.releaseId=releaseId;this.current=desired;
    for(const peer of this.peers.values())this.remove(peer);
    for(const server of desired){
      if(!server.enabled)continue;
      const settingsHash=capabilityFingerprint({server,releaseId});
      const peer:Peer={server,releaseId,settingsHash,cache:new Map(),
        link:new RemoteMcpConnection(this.transport(server.url,this.bearer(server)),undefined,15_000,
          tools=>this.record(server.id,releaseId,settingsHash,tools),()=>this.changed(server.id,releaseId,settingsHash))};
      this.peers.set(server.id,peer);peer.link.start();
    }
  }
  private remove(peer:Peer){
    this.peers.delete(peer.server.id);peer.cache.clear();
    const p=peer.link.close().finally(()=>this.closing.delete(p));this.closing.add(p);
  }
  private bearer(s:McpServerSetting):McpBearer|undefined{
    if(!s.credentialRef)return undefined;
    return async url=>{
      const key=this.storedKeys.get(s.credentialRef!);
      if(!key||key.url!==s.url||url.href!==s.url)throw mcpError('MCP_CREDENTIAL_NOT_AVAILABLE','远程凭据缺失或没有绑定此地址');
      return key.read();
    };
  }

  private async record(id:string,revision:string,settingsHash:string,tools:ReadonlyMap<string,McpDiscoveredTool>){
    const {hash,toolsJson}=catalog(tools),db=await this.pool.getConnection();
    try{
      await db.beginTransaction();
      await release(db,revision,true);
      await db.execute(`INSERT INTO mcp_catalog_heads(server_id,settings_hash,catalog_hash,epoch_id,tools_json,observed_at)
        VALUES(?,?,?,?,?,UTC_TIMESTAMP(3)) ON DUPLICATE KEY UPDATE
        epoch_id=IF(settings_hash<>? OR catalog_hash<>?, ?, epoch_id),settings_hash=?,catalog_hash=?,tools_json=?,observed_at=UTC_TIMESTAMP(3)`,
        [id,settingsHash,hash,randomUUID(),toolsJson,settingsHash,hash,randomUUID(),settingsHash,hash,toolsJson]);
      const [rows]=await db.execute<RowDataPacket[]>('SELECT epoch_id FROM mcp_catalog_heads WHERE server_id=?',[id]);
      const epoch=String(rows[0]?.epoch_id);await db.commit();return epoch;
    }catch(error){try{await db.rollback();}catch{db.destroy();}throw error;}finally{db.release();}
  }
  private async changed(id:string,revision:string,settingsHash:string){
    const db=await this.pool.getConnection();
    try{
      await db.beginTransaction();await release(db,revision,true);
      await db.execute(`UPDATE mcp_catalog_heads SET epoch_id=?,catalog_hash=?,observed_at=UTC_TIMESTAMP(3)-INTERVAL 1 DAY
        WHERE server_id=? AND settings_hash=?`,[randomUUID(),'0'.repeat(64),id,settingsHash]);
      await db.commit();
    }catch(error){try{await db.rollback();}catch{db.destroy();}throw error;}finally{db.release();}
  }
  private async assertActive(peer:Peer,epoch:string,db:Pool|PoolConnection,lock:boolean){
    if(this.closed||this.peers.get(peer.server.id)!==peer)throw mismatch();
    await release(db,peer.releaseId,lock);
    const [rows]=await db.execute<RowDataPacket[]>(`SELECT 1 FROM mcp_catalog_heads WHERE server_id=? AND settings_hash=? AND epoch_id=?${lock?' FOR SHARE':''}`,
      [peer.server.id,peer.settingsHash,epoch]);
    if(!rows.length)throw mismatch();
  }
  private async withSlot<T>(serverId:string,signal:AbortSignal,run:()=>Promise<T>):Promise<T>{
    const db=await this.locks.getConnection();let slot:string|undefined;
    try{
      signal.throwIfAborted();
      for(const n of [1,2]){
        const name=`raccoon:mcp:${serverId}:${n}`;
        const [rows]=await db.execute<RowDataPacket[]>('SELECT GET_LOCK(?,0) AS ok',[name]);
        if(Number(rows[0]?.ok)===1){slot=name;break;}
      }
      if(!slot)throw new DomainError('MCP_CALL_LIMIT','此远程服务的同时调用已达上限',429);
      signal.throwIfAborted();return await run();
    }finally{
      if(slot)try{await db.execute('SELECT RELEASE_LOCK(?)',[slot]);}catch{db.destroy();}
      db.release();
    }
  }

  // The database's published policy supplies effect/budget; MCP annotations are untrusted.
  resolve(name:string):CapabilityRuntime|undefined{
    const match=/^mcp\/([a-z0-9._-]{1,48})\/([A-Za-z0-9_.-]{1,64})$/.exec(name);
    if(this.closed||!match)return undefined;
    const peer=this.peers.get(match[1]!),review=peer?.server.tools.find(x=>x.name===match[2]);
    const active=peer&&review&&peer.link.activeTool(review.name);
    if(!peer||!review||!active||active.tool.requiresTask)return undefined;
    const {tool,epoch}=active;
    if(mcpFingerprint(tool)!==review.fingerprint)return undefined;
    const cacheKey=`${epoch}/${name}`;
    const cached=peer.cache.get(cacheKey);if(cached)return cached;
    const m:CapabilityManifest={id:peer.server.id,entry:tool.name,version:'1.0.0',platform:'server',sideEffect:review.effect,
      timeoutMs:10_000,maxOutputBytes:256*1024,credentialRefs:peer.server.credentialRef?[peer.server.credentialRef]:[],
      networkAllowlist:[new URL(peer.server.url).hostname],fileScopes:[],
      artifactHash:capabilityFingerprint({epoch,releaseId:peer.releaseId,serverUrl:peer.server.url,review}),
      inputSchema:executionSchema(tool.inputSchema),outputSchema:tool.outputSchema?executionSchema(tool.outputSchema):textOutput};
    const source={kind:'mcp',serverId:peer.server.id} as const,reviewed=describeCapability(source,m);
    const registry=new CapabilityRegistry(new Map([[reviewed.name,reviewed.releaseHash]]),new Set(m.credentialRefs));
    registry.register(source,m);
    const adapter=this.adapter(peer,reviewed.releaseHash,review,epoch,!!tool.outputSchema);
    if(peer.cache.size>=16)peer.cache.clear();
    const entry={adapter,registry};peer.cache.set(cacheKey,entry);return entry;
  }
  private adapter(peer:Peer,releaseHash:string,review:McpApproval,epoch:string,structured:boolean):CapabilityAdapter{
    return {
      releaseHash,...(review.billing?{billing:review.billing}:{}),
      preview:(context,input)=>{
        if(!peer.server.tenantIds.includes(context.tenantId))throw unavailable();
        // If the preview cannot show every argument, do not let the user authorize an unseen value.
        const params=JSON.stringify(input);
        if(params.length>530)throw new DomainError('MCP_APPROVAL_INPUT_TOO_LARGE','参数无法完整显示在审批页',400);
        return {target:`${peer.server.id} · ${new URL(peer.server.url).hostname}`,description:`${review.name}：${params}`,
          maxCostMicros:review.costMicros};
      },
      allow:async (db,context)=>{
        if(!peer.server.tenantIds.includes(context.tenantId))throw unavailable();
        await this.assertActive(peer,epoch,db,true);
        const latest=peer.link.activeTool(review.name);
        if(!latest||latest.epoch!==epoch||mcpFingerprint(latest.tool)!==review.fingerprint)throw mismatch();
      },
      run:async(_,input,signal,limit)=>{
        let sent=false,result:Record<string,unknown>;
        try{result=await this.withSlot(peer.server.id,signal,()=>peer.link.invoke(review.name,review.fingerprint,epoch,
          input as Record<string,unknown>,signal,()=>this.assertActive(peer,epoch,this.pool,false),()=>{sent=true;}));}
        catch(error){if(!sent)return {state:'notApplied'};throw error;}
        if(result.isError!==undefined&&result.isError!==false)return {state:'unknown'};
        const plain=!structured&&Array.isArray(result.content)&&result.content.length<=32&&result.content.every(item=>
          item&&typeof item==='object'&&item.type==='text'&&typeof item.text==='string')?
          {text:result.content.map(item=>item.text).join('\n')}:null;
        const content=result.structuredContent;
        const bytes=Buffer.from(JSON.stringify(structured?content&&typeof content==='object'&&!Array.isArray(content)?content:null:plain));
        // A malformed reply is still a dispatched operation. It never authorizes a retry.
        return {state:'applied',bytes:bytes.length<=limit?bytes:Buffer.alloc(limit+1)};
      }
    };
  }

  async meetingTools(db:PoolConnection,tenantId:string){
    const items=[];
    for(const peer of this.peers.values()){
      if(!peer.server.tenantIds.includes(tenantId))continue;
      const epoch=peer.server.tools.map(review=>peer.link.activeTool(review.name)?.epoch).find(Boolean);
      if(!epoch)continue;
      try{await this.assertActive(peer,epoch,db,false);}catch(error){if(error instanceof DomainError)continue;throw error;}
      for(const review of peer.server.tools){
        const name=`mcp/${peer.server.id}/${review.name}`;
        try{
          const runtime=this.resolve(name);
          if(runtime)items.push({...runtime.registry.publicDescriptor(name),maxCostMicros:review.costMicros});
        }catch(error){if(!(error instanceof DomainError))throw error;}
      }
    }
    return items.slice(0,32);
  }

  async list(){
    await this.refresh();
    const [observed]=await this.pool.execute<RowDataPacket[]>(`SELECT server_id,settings_hash,JSON_LENGTH(tools_json) AS discovered,
      DATE_FORMAT(observed_at,'%Y-%m-%dT%H:%i:%s.%fZ') AS observed_at FROM mcp_catalog_heads`);
    const heads=new Map(observed.map(row=>[String(row.server_id),row]));
    return {releaseId:this.releaseId,settings:{servers:structuredClone(this.current)},servers:this.current.map(server=>{
      const {id,url,enabled,tools,credentialRef}=server;
      const {tools:items,...state}=this.peers.get(id)?.link.state()??{status:'DISABLED',errorCode:null,protocolVersion:null,observedAt:null,tools:[]};
      const head=heads.get(id),fresh=head?.settings_hash===capabilityFingerprint({server,releaseId:this.releaseId});
      return {id,url,enabled,requiresCredential:!!credentialRef,policies:tools.length,...state,
        observedAt:fresh?head?.observed_at:state.observedAt,discovered:fresh?Number(head?.discovered??0):items.length};
    })};
  }
  async details(id:string){
    await this.refresh();
    const server=this.current.find(x=>x.id===id);
    if(!server)throw new DomainError('MCP_SERVER_NOT_FOUND','没有登记该远程服务',404);
    const [rows]=await this.pool.execute<RowDataPacket[]>(`SELECT tools_json,settings_hash,DATE_FORMAT(observed_at,'%Y-%m-%dT%H:%i:%s.%fZ') AS observed_at
      FROM mcp_catalog_heads WHERE server_id=?`,[id]);
    const row=rows[0];
    return {observedAt:row?.observed_at??null,stale:row?.settings_hash!==capabilityFingerprint({server,releaseId:this.releaseId}),
      tools:row?.tools_json??[]};
  }
  async retry(id:string){await this.refresh();const peer=this.peers.get(id);if(!peer)throw unavailable();peer.link.retry();}
  // For reviewing a registered but disabled server: discovery only, with no session kept open.
  async probe(id:string,signal:AbortSignal){
    const {releaseId,values}=await this.snapshot(),server=mcpSettings(values[mcpServersSetting]).find(x=>x.id===id);
    if(!server)throw new DomainError('MCP_SERVER_NOT_FOUND','没有登记该远程服务',404);
    if(this.probing.size>=2||this.probing.has(id)||(this.nextProbe.get(id)??0)>Date.now())
      throw new DomainError('MCP_PROBE_RATE_LIMITED','探测正在进行或过于频繁',429);
    this.probing.add(id);this.nextProbe.set(id,Date.now()+10_000);
    let session:McpSession|undefined;
    try{
      session=new McpSession(this.transport(server.url,this.bearer(server)),()=>{});
      const deadline=AbortSignal.any([signal,AbortSignal.timeout(10_000)]);
      await session.initialize(deadline);const tools=await session.discover(deadline);
      const settingsHash=capabilityFingerprint({server,releaseId});
      await this.record(id,releaseId,settingsHash,tools);
      return {discovered:tools.size};
    }finally{await session?.close(AbortSignal.timeout(1000)).catch(()=>{});this.probing.delete(id);}
  }
  async close(){this.closed=true;for(const peer of this.peers.values())this.remove(peer);await Promise.all(this.closing);}
}
