import {createHash} from 'node:crypto';
import {Ajv,type ValidateFunction} from 'ajv';
import {DomainError} from '../../contracts/errors.js';
import {capabilityEffects,type CapabilityManifest,type CapabilitySource} from '../../contracts/capabilities.js';

export type CapabilityJson=null|boolean|number|string|CapabilityJson[]|{[key:string]:CapabilityJson};
type Json=CapabilityJson;
const names=/^[a-z0-9][a-z0-9._-]{0,63}$/;
const namespacePart=/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const hashPattern=/^[0-9a-f]{64}$/;
const maxInputBytes=64*1024,maxSchemaBytes=24*1024;
const forbidden=new Set(['__proto__','constructor','prototype']);
const fields=['id','version','entry','sideEffect','inputSchema','outputSchema','timeoutMs','maxOutputBytes','networkAllowlist',
  'fileScopes','credentialRefs','platform','artifactHash'];
const manifestInvalid=()=>new DomainError('CAPABILITY_MANIFEST_INVALID','工具清单无效',400);
const policyDenied=()=>new DomainError('CAPABILITY_RELEASE_UNTRUSTED','工具版本未经批准',403);
const hash=(value:string)=>createHash('sha256').update(value).digest('hex');
export const capabilityFingerprint=(value:unknown)=>hash(canonical(value,64*1024));

function canonical(value:unknown,maxBytes:number):string{
  let size=0,nodes=0;
  function add(fragment:string){size+=Buffer.byteLength(fragment);if(size>maxBytes)throw manifestInvalid();return fragment;}
  function visit(at:unknown,depth:number):string{
    if(++nodes>8192||depth>24)throw manifestInvalid();
    if(at===null||typeof at==='string'||typeof at==='boolean'){
      if(typeof at==='string'&&at.length>maxBytes)throw manifestInvalid();
      return add(JSON.stringify(at));
    }
    if(typeof at==='number'&&Number.isFinite(at)&&(!Number.isInteger(at)||Number.isSafeInteger(at)))return add(JSON.stringify(at));
    if(typeof at!=='object'||at===null)throw manifestInvalid();
    if(Array.isArray(at)){
      if(at.length>8192||Object.keys(at).length!==at.length)throw manifestInvalid();
      return add('[')+Array.from({length:at.length},(_,i)=>{
        const d=Object.getOwnPropertyDescriptor(at,i);
        if(!d||!('value' in d))throw manifestInvalid();
        return (i?add(','):'')+visit(d.value,depth+1);
      }).join('')+add(']');
    }
    const proto=Object.getPrototypeOf(at);
    if(proto!==Object.prototype&&proto!==null)throw manifestInvalid();
    if(Object.getOwnPropertySymbols(at).length)throw manifestInvalid();
    const keys=Object.keys(at).sort();
    if(keys.length>8192)throw manifestInvalid();
    return add('{')+keys.map((key,i)=>{
      const d=Object.getOwnPropertyDescriptor(at,key);
      if(forbidden.has(key)||!d||!('value' in d)||key.length>maxBytes)throw manifestInvalid();
      return (i?add(','):'')+add(JSON.stringify(key))+add(':')+visit(d.value,depth+1);
    }).join('')+add('}');
  }
  return visit(value,0);
}

const object=(value:unknown):value is Record<string,unknown>=>typeof value==='object'&&value!==null&&!Array.isArray(value);
const matches=(value:unknown,pattern:RegExp):value is string=>typeof value==='string'&&pattern.test(value);
const whole=(value:unknown,min:number,max:number)=>typeof value==='number'&&Number.isInteger(value)&&min<=value&&value<=max;
const uniqueList=(value:unknown,valid:(item:unknown)=>boolean):value is string[]=>Array.isArray(value)&&value.length<=16&&
  value.every(valid)&&new Set(value).size===value.length;
const host=(value:unknown)=>typeof value==='string'&&value.length<=253&&
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.[a-z]{2,63}$/.test(value);

// Keep third-party schema evaluation bounded: structural schemas only, no regex, code, remote fetch, or recursion.
const common=['type','description','title','enum','const'];
const shapeFields={object:['properties','required','additionalProperties','minProperties','maxProperties'],
  array:['items','minItems','maxItems'],string:['minLength','maxLength'],number:['minimum','maximum','exclusiveMinimum','exclusiveMaximum'],
  integer:['minimum','maximum','exclusiveMinimum','exclusiveMaximum'],boolean:[],null:[]};
function validateShape(value:unknown,depth=0):asserts value is Readonly<Record<string,unknown>>{
  if(!object(value)||depth>8||typeof value.type!=='string'||!Object.hasOwn(shapeFields,value.type))throw manifestInvalid();
  const type=value.type as keyof typeof shapeFields;
  if(Object.keys(value).some(k=>!common.includes(k)&&!(shapeFields[type] as string[]).includes(k)))throw manifestInvalid();
  if(value.enum!==undefined&&(!Array.isArray(value.enum)||value.enum.length>32||value.enum.some(v=>object(v)||Array.isArray(v))))throw manifestInvalid();
  if(object(value.const)||Array.isArray(value.const))throw manifestInvalid();
  if(type==='object'){
    if(value.additionalProperties!==false||!object(value.properties)||Object.keys(value.properties).length>64)throw manifestInvalid();
    for(const [key,child] of Object.entries(value.properties)){
      if(!/^[A-Za-z_][A-Za-z0-9_.-]{0,95}$/.test(key))throw manifestInvalid();
      validateShape(child,depth+1);
    }
  }
  if(type==='array')validateShape(value.items,depth+1);
}

function parseManifest(raw:unknown):CapabilityManifest{
  const m:unknown=JSON.parse(canonical(raw,2*maxSchemaBytes+8192));
  if(!object(m)||fields.length!==Object.keys(m).length||!fields.every(key=>Object.hasOwn(m,key))||
    !matches(m.id,names)||!matches(m.version,/^(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})$/)||
    !matches(m.entry,namespacePart)||!capabilityEffects.some(v=>v===m.sideEffect)||
    !whole(m.timeoutMs,100,60_000)||!whole(m.maxOutputBytes,1,256*1024)||
    !(m.platform==='server'||m.platform==='windows')||!matches(m.artifactHash,hashPattern)||
    !uniqueList(m.networkAllowlist,host)||
    !uniqueList(m.fileScopes,v=>matches(v,names))||!uniqueList(m.credentialRefs,v=>matches(v,names)))throw manifestInvalid();
  validateShape(m.inputSchema);validateShape(m.outputSchema);
  if(m.inputSchema.type!=='object')throw manifestInvalid();
  canonical(m.inputSchema,maxSchemaBytes);canonical(m.outputSchema,maxSchemaBytes);
  return m as unknown as CapabilityManifest;
}

function toolName(source:CapabilitySource,m:CapabilityManifest){
  if(source.kind==='tool')return `tool/${m.id}@${m.version}`;
  if(source.kind==='mcp'&&matches(source.serverId,names))return `mcp/${source.serverId}/${m.entry}`;
  if(source.kind==='skill')return `skill/${m.id}/${m.entry}`;
  throw manifestInvalid();
}

function describe(source:CapabilitySource,raw:unknown){
  const manifest=parseManifest(raw),name=toolName(source,manifest);
  const schemaHash=hash(canonical([manifest.inputSchema,manifest.outputSchema],2*maxSchemaBytes+3));
  const releaseHash=hash(canonical({name,manifest},2*maxSchemaBytes+8192));
  return {name,manifest,schemaHash,releaseHash};
}

// For release review. Approval comes from the trusted deployment policy, never from this return value alone.
export function describeCapability(source:CapabilitySource,manifest:unknown){return describe(source,manifest);}

type Entry=ReturnType<typeof describe>&{input:ValidateFunction;output:ValidateFunction};
export class CapabilityRegistry{
  private readonly entries=new Map<string,Entry>();
  private readonly approvals:ReadonlyMap<string,string>;
  private readonly knownRefs:ReadonlySet<string>;
  constructor(approvedReleases:ReadonlyMap<string,string>,knownCredentialRefs:ReadonlySet<string>){
    this.approvals=new Map(approvedReleases);this.knownRefs=new Set(knownCredentialRefs);
  }
  register(source:CapabilitySource,raw:unknown){
    const d=describe(source,raw);
    if(this.approvals.get(d.name)!==d.releaseHash||d.manifest.credentialRefs.some(ref=>!this.knownRefs.has(ref)))throw policyDenied();
    if(this.entries.has(d.name))throw new DomainError('CAPABILITY_NAME_CONFLICT','工具名称已注册',409);
    if(this.entries.size>=128)throw new DomainError('CAPABILITY_REGISTRY_FULL','工具注册数量已达上限',409);
    const ajv=new Ajv({strict:true,ownProperties:true});
    try{this.entries.set(d.name,{...d,input:ajv.compile(d.manifest.inputSchema),output:ajv.compile(d.manifest.outputSchema)});}
    catch{throw manifestInvalid();}
    return {name:d.name,schemaHash:d.schemaHash,releaseHash:d.releaseHash};
  }
  private entry(name:string){
    const e=this.entries.get(name);if(!e)throw new DomainError('CAPABILITY_NOT_FOUND','工具不可用',404);return e;
  }
  // Untrusted model code receives only schema and identity; it cannot see credential references or configure the runtime.
  publicDescriptor(name:string){
    const e=this.entry(name);
    return structuredClone({name,schemaHash:e.schemaHash,inputSchema:e.manifest.inputSchema,sideEffect:e.manifest.sideEffect});
  }
  runtimePolicy(name:string){
    const {manifest,releaseHash,schemaHash}=this.entry(name);
    return {releaseHash,schemaHash,sideEffect:manifest.sideEffect,timeoutMs:manifest.timeoutMs,maxOutputBytes:manifest.maxOutputBytes};
  }
  // Called by trusted server code after authorization. Only a name bound to the approved release can be resolved.
  requireCredentialReference(name:string,releaseHash:string,reference:string){
    const e=this.entry(name);
    if(e.releaseHash!==releaseHash||!e.manifest.credentialRefs.includes(reference))throw policyDenied();
    return reference;
  }
  validateInput(name:string,raw:unknown):{value:Json;inputHash:string;releaseHash:string;schemaHash:string}{
    const e=this.entry(name);
    const invalid=()=>new DomainError('CAPABILITY_INPUT_INVALID','工具参数无效',400);
    let encoded:string;try{encoded=canonical(raw,maxInputBytes);}catch{throw invalid();}
    const value=JSON.parse(encoded) as Json;
    if(!e.input(value))throw invalid();
    return {value,inputHash:hash(encoded),releaseHash:e.releaseHash,schemaHash:e.schemaHash};
  }
  validateOutput(name:string,encoded:Uint8Array):Json{
    const e=this.entry(name);
    const invalid=()=>new DomainError('CAPABILITY_OUTPUT_INVALID','工具结果无效',502);
    if(encoded.byteLength>e.manifest.maxOutputBytes)throw invalid();
    let value:Json;
    try{value=JSON.parse(canonical(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(encoded)),e.manifest.maxOutputBytes)) as Json;}
    catch{throw invalid();}
    if(!e.output(value))throw invalid();
    return value;
  }
}
