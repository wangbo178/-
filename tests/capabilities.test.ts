import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {CapabilityManifest,CapabilitySource} from '../contracts/capabilities.js';
import {CapabilityRegistry,describeCapability} from '../server/capabilities/registry.js';

const inputSchema={type:'object',properties:{query:{type:'string',minLength:1,maxLength:100},limit:{type:'integer',minimum:1,maximum:5}},
  required:['query'],additionalProperties:false};
const outputSchema={type:'object',properties:{text:{type:'string'}},required:['text'],additionalProperties:false};
const manifest:CapabilityManifest={id:'lookup',version:'1.0.0',entry:'lookup',sideEffect:'READ',inputSchema,outputSchema,
  timeoutMs:3000,maxOutputBytes:100,networkAllowlist:['lookup.example.com'],fileScopes:[],credentialRefs:['lookup.key'],
  platform:'server',artifactHash:'a'.repeat(64)};
const tool={kind:'tool'} as const,mcp={kind:'mcp',serverId:'approved'} as const,skill={kind:'skill'} as const;

function approve(...sources:CapabilitySource[]){
  return new Map(sources.map(s=>{const x=describeCapability(s,manifest);return [x.name,x.releaseHash];}));
}

test('only a reviewed release can register and namespaces prevent name collisions',()=>{
  const policy=approve(tool,mcp,skill);
  const registry=new CapabilityRegistry(policy,new Set(['lookup.key']));
  const altered={...manifest,sideEffect:'WRITE_EXTERNAL',networkAllowlist:['different.example.org']};
  assert.throws(()=>registry.register(tool,altered),{code:'CAPABILITY_RELEASE_UNTRUSTED'});
  assert.throws(()=>new CapabilityRegistry(policy,new Set()).register(tool,manifest),{code:'CAPABILITY_RELEASE_UNTRUSTED'});
  const copy=structuredClone(manifest);
  const tools=[registry.register(tool,copy),registry.register(mcp,manifest),registry.register(skill,manifest)];
  assert.deepEqual(tools.map(x=>x.name),['tool/lookup@1.0.0','mcp/approved/lookup','skill/lookup/lookup']);
  assert.throws(()=>registry.register(tool,manifest),{code:'CAPABILITY_NAME_CONFLICT'});
  const [{name,releaseHash}={}]=tools;
  assert.ok(name&&releaseHash);
  assert.equal(registry.requireCredentialReference(name,releaseHash,'lookup.key'),'lookup.key');
  assert.throws(()=>registry.requireCredentialReference(name,'b'.repeat(64),'lookup.key'),{code:'CAPABILITY_RELEASE_UNTRUSTED'});
  assert.throws(()=>registry.requireCredentialReference(name,releaseHash,'someone.elses.key'),{code:'CAPABILITY_RELEASE_UNTRUSTED'});
  const visible=registry.publicDescriptor(name);
  assert.doesNotMatch(JSON.stringify(visible),/credentialRefs|lookup\.key|networkAllowlist|artifactHash/);
  Object.assign(copy.inputSchema,{additionalProperties:true});
  Object.assign(visible.inputSchema,{additionalProperties:true});
  assert.throws(()=>registry.validateInput(name,{query:'a',extra:true}),{code:'CAPABILITY_INPUT_INVALID'});
});

test('tool schemas validate both directions without coercion or remote references',()=>{
  for(const bad of [{...manifest,entry:'../run'}, {...manifest,fileScopes:['../../documents']},
    {...manifest,inputSchema:{...inputSchema,$ref:'https://schemas.example.com/tool'}},
    {...manifest,inputSchema:{...inputSchema,properties:{query:{type:'string',pattern:'(a+)+'}}}},
    {...manifest,inputSchema:{...inputSchema,properties:{query:{type:'object',properties:{}}}}}]){
    assert.throws(()=>describeCapability(tool,bad),{code:'CAPABILITY_MANIFEST_INVALID'});
  }
  const registry=new CapabilityRegistry(approve(tool),new Set(['lookup.key'])),{name}=registry.register(tool,manifest);
  const a=registry.validateInput(name,{query:'sample',limit:2}),b=registry.validateInput(name,{limit:2,query:'sample'});
  assert.equal(a.inputHash,b.inputHash);
  assert.notEqual(a.inputHash,registry.validateInput(name,{query:'sample',limit:3}).inputHash);
  assert.throws(()=>registry.validateInput(name,{query:'sample',limit:'2'}),{code:'CAPABILITY_INPUT_INVALID'});
  assert.throws(()=>registry.validateInput(name,JSON.parse('{"query":"a","__proto__":{}}')),{code:'CAPABILITY_INPUT_INVALID'});
  assert.deepEqual(registry.validateOutput(name,Buffer.from('{"text":"ok"}')),{text:'ok'});
  assert.throws(()=>registry.validateOutput(name,Buffer.from([0xff])),{code:'CAPABILITY_OUTPUT_INVALID'});
  assert.throws(()=>registry.validateOutput(name,Buffer.from(JSON.stringify({text:'a'.repeat(100)}))),{code:'CAPABILITY_OUTPUT_INVALID'});
  assert.throws(()=>registry.validateOutput(name,Buffer.from('{"text":2}')),{code:'CAPABILITY_OUTPUT_INVALID'});
});
