import assert from 'node:assert/strict';
import {test} from 'node:test';
import {setTimeout as wait} from 'node:timers/promises';
import {McpSession} from '../server/capabilities/mcp-protocol.js';
import {mcpEndpoint,selectMcpAddress,type McpRequest,type McpResponse,type McpTransport} from '../server/capabilities/mcp-http.js';
import {RemoteMcpConnection,mcpFingerprint} from '../server/capabilities/mcp-connection.js';
import {mcpDeploymentKeys,mcpSettings} from '../server/config/mcp-settings.js';

const signal=()=>AbortSignal.timeout(1500);
const reply=(status:number,data='',headers:Record<string,string>={'content-type':'application/json'}):McpResponse=>({
  status,header:name=>headers[name],body:(async function*(){const b=Buffer.from(data);for(let i=0;i<b.length;i+=4)yield b.subarray(i,i+4);})(),close(){}});
const schema={type:'object',properties:{text:{type:'string'}},required:['text']};
const tools=[{name:'first',description:'中文说明',inputSchema:schema},{name:'second',inputSchema:schema,outputSchema:schema}];
const fixture=(opts:{version?:string;cycle?:boolean;badReply?:boolean;watch?:boolean}={})=>{
  const seen:McpRequest[]=[],methods:string[]=[];
  const transport:McpTransport=async x=>{
    seen.push(x);
    if(x.method==='GET')return reply(200,'data: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\r\n\r\n',{'content-type':'text/event-stream'});
    if(x.method==='DELETE')return reply(204);
    const m=JSON.parse(x.body!);methods.push(m.method);
    const result=(value:object,id=m.id)=>JSON.stringify({jsonrpc:'2.0',id,result:value});
    if(m.method==='initialize')return reply(200,result({protocolVersion:opts.version??'2025-06-18',capabilities:{tools:{listChanged:opts.watch??false}}}),
      {'content-type':'application/json','mcp-session-id':'test-session'});
    assert.equal(x.headers['mcp-session-id'],'test-session');assert.equal(x.headers['mcp-protocol-version'],'2025-06-18');
    if(m.method==='notifications/initialized')return reply(202);
    if(m.method==='tools/list'){
      if(opts.cycle)return reply(200,result({tools:[],nextCursor:'loop'}));
      return m.params.cursor?reply(200,result({tools:[tools[1]]})):reply(200,`data: ${result({tools:[tools[0]],nextCursor:'next'})}\r\n\r\n`,
        {'content-type':'text/event-stream; charset=utf-8'});
    }
    return reply(200,result({structuredContent:{text:'完成'}},opts.badReply?'mismatched':m.id));
  };
  return {transport,seen,methods};
};

test('MCP URL and socket address checks allow only unambiguous public HTTPS endpoints',()=>{
  assert.equal(mcpEndpoint('https://tools.example.com/mcp').href,'https://tools.example.com/mcp');
  for(const endpoint of ['http://tools.example.com/mcp','https://tools.example.com:444','https://name@tools.example.com/mcp',
    'https://tools.example.com/mcp?token=secret','https://[::ffff:127.0.0.1]/','https://localhost/mcp','https://127.1/mcp','https://x.local/mcp'])
    assert.throws(()=>mcpEndpoint(endpoint),{code:'MCP_ENDPOINT_INVALID'});
  for(const address of ['127.0.0.1','169.254.169.254','100.64.0.1','192.0.2.1','0.0.0.0','10.0.0.1','::ffff:8.8.8.8','::1','fc00::1','2001:db8::42']){
    assert.throws(()=>selectMcpAddress([{address:'8.8.8.8',family:4},{address,family:address.includes(':')?6:4}]),{code:'MCP_ADDRESS_BLOCKED'});
  }
  assert.equal(selectMcpAddress([{address:'2606:4700:4700::1111',family:6}]).family,6);
  assert.deepEqual(mcpSettings({servers:[{id:'tools',url:'https://tools.example.com/mcp'}]})[0],
    {id:'tools',url:'https://tools.example.com/mcp',enabled:false,tools:[],tenantIds:[]});
  assert.throws(()=>mcpSettings({servers:[{id:'tools',url:'https://tools.example.com/mcp',bearer:'not-a-config-option'}]}),{code:'MCP_SETTINGS_INVALID'});
  const env=Buffer.from(JSON.stringify({test:{url:'https://tools.example.com/mcp',bearer:'synthetic-mcp-key'}})).toString('base64');
  assert.equal(mcpDeploymentKeys(env).get('test')?.read(),'synthetic-mcp-key');
});

test('MCP negotiates version and session, discovers through JSON and split SSE, and observes tool notifications',async()=>{
  const f=fixture({watch:true});let notices=0;
  const s=new McpSession(f.transport,()=>notices++);
  await s.initialize(signal());assert.equal(s.protocolVersion,'2025-06-18');
  assert.equal(f.seen[0]?.headers['mcp-session-id'],undefined);
  const catalog=await s.discover(signal());assert.equal(catalog.size,2);
  assert.equal(catalog.get('first')?.description,'中文说明');
  await s.watch(signal());assert.equal(notices,1);
  assert.deepEqual(await s.call('second',{text:'input'},signal()),{structuredContent:{text:'完成'}});
  await s.close(signal());assert.equal(f.seen.at(-1)?.method,'DELETE');
  assert.deepEqual(f.methods,['initialize','notifications/initialized','tools/list','tools/list','tools/call']);
});

test('MCP rejects unsupported versions, cursor loops and a response for a different request',async()=>{
  const bad=new McpSession(fixture({version:'1900-01-01'}).transport,()=>{});
  await assert.rejects(bad.initialize(signal()),{code:'MCP_VERSION_UNSUPPORTED'});
  const cycle=new McpSession(fixture({cycle:true}).transport,()=>{});
  await cycle.initialize(signal());await assert.rejects(cycle.discover(signal()),{code:'MCP_PROTOCOL_INVALID'});
  const wrong=new McpSession(fixture({badReply:true}).transport,()=>{});
  await wrong.initialize(signal());await assert.rejects(wrong.call('first',{},signal()),{code:'MCP_PROTOCOL_INVALID'});
});

async function until(condition:()=>boolean){for(let i=0;i<100;i++){if(condition())return;await wait(10);}assert.fail('MCP state was not reached');}
test('MCP reconnect budget ends and an interrupted outgoing operation is never replayed',async()=>{
  let inputs=0;const down=new RemoteMcpConnection(async()=>{inputs++;throw Error('unreachable');},[1,2,4,8,16]);
  try{down.start();await until(()=>down.state().status==='DISCONNECTED');assert.equal(inputs,6);
    down.retry();await until(()=>down.state().status==='DISCONNECTED'&&inputs>6);assert.equal(inputs,12);
  }finally{await down.close();}
  const f=fixture(),link=new RemoteMcpConnection(async request=>{
    if(request.body&&JSON.parse(request.body).method==='tools/call'){
      f.methods.push('lost tools/call');return reply(404);
    }
    return f.transport(request);
  },[1]);
  try{
    link.start();await until(()=>link.state().status==='READY');
    const item=link.activeTool('second')!;
    await assert.rejects(link.invoke('second',mcpFingerprint(item.tool),item.epoch,{text:'x'},signal(),async()=>{}),{code:'MCP_SESSION_LOST'});
    await until(()=>f.methods.filter(x=>x==='initialize').length===2&&link.state().status==='READY');
    assert.equal(f.methods.filter(x=>x==='lost tools/call').length,1);
  }finally{await link.close();}
});
