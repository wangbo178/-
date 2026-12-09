import {createHash} from 'node:crypto';
import {addAbortSignal} from 'node:stream';
import {crc32} from 'node:zlib';
import yauzl from 'yauzl';
import {DomainError} from '../../contracts/errors.js';
import {maxSkillArchiveBytes,maxSkillContextBytes,maxSkillExpandedBytes,skillHashPattern,skillIdPattern,skillPermissions,skillVersionPattern,
  type SkillDependency,type SkillFile,type SkillIndex,type SkillManifest} from '../../contracts/skill-packages.js';

export const skillId=new RegExp(skillIdPattern),skillVersion=new RegExp(skillVersionPattern),skillHash=new RegExp(skillHashPattern);
const malformed=()=>new DomainError('SKILL_ARCHIVE_INVALID','Skill 压缩包或清单不符合要求',422);
const lowerPath=/^[a-z0-9][a-z0-9_-]*(?:\.[a-z0-9_-]+)*$/;
const device=/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9]|clock\$)(?:\.|$)/i;
const limits={manifest:16*1024,instruction:24*1024,reference:24*1024,asset:512*1024,script:128*1024,lock:16*1024};
const fields=['id','version','title','description','platform','triggers','references','assets','permissions','entry','dependencyLockSha256'];
const order=(a:string,b:string)=>a<b?-1:a>b?1:0;
const object=(v:unknown):v is Record<string,unknown>=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const test=(v:unknown,r:RegExp):v is string=>typeof v==='string'&&r.test(v);
const digest=(v:Uint8Array|string)=>createHash('sha256').update(v).digest('hex');
const list=(v:unknown,cap:number,check:(x:unknown)=>boolean):v is string[]=>Array.isArray(v)&&v.length<=cap&&v.every(check)&&new Set(v).size===v.length;
const label=(v:unknown,max:number):v is string=>typeof v==='string'&&v.trim()===v&&v.length>0&&v.length<=max&&!/[\p{Cc}\p{Cf}]/u.test(v);
const reading=(name:string)=>name.startsWith('references/')&&(/\.(md|txt)$/).test(name);
const asset=(name:string)=>name.startsWith('assets/')&&(/\.(png|jpg|jpeg|webp)$/).test(name);
const text=(bytes:Uint8Array)=>{
  const s=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes);
  if(s.charCodeAt(0)===0xfeff||/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(s))throw malformed();
  return s;
};

export function validSkillPath(value:unknown):value is string{
  if(typeof value!=='string'||value.length>160)return false;
  if(value==='SKILL.md')return true;
  return value.split('/').every(part=>part.length<=64&&lowerPath.test(part)&&!device.test(part));
}
function fileKind(path:string):SkillFile['kind']|undefined{
  if(path==='manifest.json')return 'manifest';
  if(path==='SKILL.md')return 'instruction';
  if(path==='dependencies.lock')return 'lock';
  if(reading(path))return 'reference';
  if(asset(path))return 'asset';
  if(path.startsWith('scripts/')&&path.endsWith('.py'))return 'script';
  return undefined;
}

function json(data:Buffer){return JSON.parse(text(data)) as unknown;}
function manifest(data:Buffer):SkillManifest{
  const m=json(data);
  if(!object(m)||Object.keys(m).some(k=>!fields.includes(k))||!test(m.id,skillId)||!test(m.version,skillVersion)||
    !label(m.title,80)||!label(m.description,240)||m.platform!=='any'&&m.platform!=='windows'||
    !list(m.triggers,12,t=>label(t,48))||!list(m.references,12,t=>validSkillPath(t)&&reading(t))||
    !list(m.assets,12,t=>validSkillPath(t)&&asset(t))||!list(m.permissions,3,t=>skillPermissions.some(p=>p===t)))throw malformed();
  const python=m.entry!==undefined;
  if(python?(!validSkillPath(m.entry)||fileKind(m.entry)!=='script'||!test(m.dependencyLockSha256,skillHash)||m.platform!=='windows'):
    m.dependencyLockSha256!==undefined)throw malformed();
  const permissions=[...(m.permissions as SkillManifest['permissions'])].sort(order);
  if(permissions.includes('execute-python')!==python||permissions.includes('read-references')!==(m.references.length>0)||
    permissions.includes('read-assets')!==(m.assets.length>0))throw malformed();
  return {id:m.id,version:m.version,title:m.title,description:m.description,platform:m.platform,triggers:[...m.triggers].sort(order),
    references:[...m.references].sort(order),assets:[...m.assets].sort(order),permissions,
    ...(python?{entry:m.entry as string,dependencyLockSha256:m.dependencyLockSha256 as string}:{})};
}
export function skillDependencies(v:unknown):SkillDependency[]{
  if(!Array.isArray(v)||v.length>32)throw malformed();
  const names=new Set<string>();
  return v.map(d=>{
    if(!object(d)||Object.keys(d).length!==3||!test(d.name,/^[a-z0-9][a-z0-9-]{0,63}$/)||
      !test(d.version,/^(0|[1-9]\d{0,7})(?:\.(?:0|[1-9]\d{0,7})){1,3}$/)||!test(d.sha256,skillHash)||names.has(d.name))throw malformed();
    names.add(d.name);return {name:d.name,version:d.version,sha256:d.sha256};
  }).sort((a,b)=>order(a.name,b.name));
}
export function skillPackageDigest(manifest:SkillManifest,files:readonly SkillFile[],dependencies:readonly SkillDependency[]){
  // Physical ZIP differences such as entry ordering or timestamps are not a new release.
  return digest(JSON.stringify([manifest,files.filter(f=>f.kind!=='manifest').map(f=>[f.path,f.kind,f.size,f.sha256]),dependencies]));
}

function checkImage(path:string,bytes:Buffer){
  const ok=path.endsWith('.png')?bytes.length>=24&&bytes.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex')):
    path.endsWith('.webp')?bytes.length>=20&&bytes.toString('ascii',0,4)==='RIFF'&&bytes.toString('ascii',8,12)==='WEBP'&&bytes.readUInt32LE(4)+8===bytes.length:
    bytes.length>=8&&bytes.readUInt16BE(0)===0xffd8&&bytes.readUInt16BE(bytes.length-2)===0xffd9;
  if(!ok)throw malformed();
}

export async function inspectSkillArchive(raw:Buffer,signal:AbortSignal,refs?:readonly string[]):Promise<{index:SkillIndex;selection?:{instruction:string;references:{path:string;text:string}[]}}> {
  if(raw.length<22||raw.length>maxSkillArchiveBytes||raw.readUInt32LE(0)!==0x04034b50)throw malformed();
  const archive=await yauzl.fromBufferPromise(raw,{lazyEntries:true,strictFileNames:true,validateEntrySizes:true}).catch(()=>{throw malformed();});
  const contents=new Map<string,Buffer>(),files:SkillFile[]=[],seen=new Set<string>();
  const ranges:{start:number;end:number}[]=[];
  let size=0;
  try{
    if(archive.entryCount<2||archive.entryCount>64)throw malformed();
    for await(const e of archive.eachEntry()){
      signal.throwIfAborted();
      const directory=e.fileName.endsWith('/'),name=directory?e.fileName.slice(0,-1):e.fileName,fold=name.toLowerCase();
      const unix=(e.externalFileAttributes>>>16)&0xf000,flags=e.externalFileAttributes&0xffff;
      if(!validSkillPath(name)||seen.has(fold)||e.isEncrypted()||![0,8].includes(e.compressionMethod)||
        (unix!==0&&unix!==(directory?0x4000:0x8000))||(flags&0x400)!==0||(!directory&&(flags&0x10)!==0))throw malformed();
      seen.add(fold);
      const local=await archive.readLocalFileHeaderPromise(e);
      if(!local.fileName.equals(e.fileNameRaw)||!local.fileName.equals(Buffer.from(e.fileName,'ascii'))||local.generalPurposeBitFlag!==e.generalPurposeBitFlag||
        local.compressionMethod!==e.compressionMethod)throw malformed();
      const span={start:e.relativeOffsetOfLocalHeader,end:local.fileDataStart+e.compressedSize};
      if(ranges.some(r=>span.start<r.end&&r.start<span.end))throw malformed();ranges.push(span);
      if(directory){
        if(e.uncompressedSize!==0||!['references','assets','scripts'].includes(name.split('/')[0]!))throw malformed();
        continue;
      }
      const kind=fileKind(name);
      if(!kind||e.uncompressedSize<1||e.uncompressedSize>limits[kind]||e.uncompressedSize>100*Math.max(1,e.compressedSize)||
        (size+=e.uncompressedSize)>maxSkillExpandedBytes)throw malformed();
      const data=Buffer.alloc(e.uncompressedSize);contents.set(name,data);
      const stream=addAbortSignal(signal,await archive.openReadStreamPromise(e));
      let offset=0,crc=0;
      for await(const part of stream){const b=Buffer.isBuffer(part)?part:Buffer.from(part);
        if(offset+b.length>data.length)throw malformed();b.copy(data,offset);offset+=b.length;crc=crc32(b,crc);}
      if(offset!==data.length||e.crc32!==crc)throw malformed();
      if(kind==='asset')checkImage(name,data);else text(data);
      files.push({path:name,kind,size:data.length,sha256:digest(data)});
    }
    const entry=contents.get('manifest.json'),instructions=contents.get('SKILL.md');
    if(!entry||!instructions||!text(instructions).trim())throw malformed();
    const m=manifest(entry),lock=contents.get('dependencies.lock');
    if(m.entry?(!contents.has(m.entry)||!lock||digest(lock)!==m.dependencyLockSha256):lock!==undefined||files.some(f=>f.kind==='script'))throw malformed();
    const deps=lock?skillDependencies(json(lock)):[];
    if(m.references.some(path=>!contents.has(path))||m.assets.some(path=>!contents.has(path))||
      files.some(f=>f.kind==='reference'&&!m.references.includes(f.path)||f.kind==='asset'&&!m.assets.includes(f.path)))throw malformed();
    for(const name of seen){
      const parts=name.split('/');parts.pop();
      while(parts.length){if(contents.has(parts.join('/')))throw malformed();parts.pop();}
    }
    files.sort((a,b)=>order(a.path,b.path));
    const index={manifest:m,files,dependencies:deps,packageSha256:skillPackageDigest(m,files,deps),archiveSha256:digest(raw)};
    if(!refs)return {index};
    if(!list(refs,6,p=>typeof p==='string'&&m.references.includes(p)))throw new DomainError('SKILL_RESOURCE_NOT_ALLOWED','所选资料不在此版本的允许清单中',403);
    const references=refs.map(path=>({path,text:text(contents.get(path)!)}));
    if(instructions.length+refs.reduce((n,x)=>n+contents.get(x)!.length,0)>maxSkillContextBytes)
      throw new DomainError('SKILL_CONTEXT_LIMIT','所选资料超过一次加载上限',413);
    return {index,selection:{instruction:text(instructions),references}};
  }catch(error){if(signal.aborted)throw signal.reason;throw error instanceof DomainError?error:malformed();}
  finally{archive.close();for(const data of contents.values())data.fill(0);}
}
