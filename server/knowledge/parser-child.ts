import {createHash} from 'node:crypto';
import {registerHooks} from 'node:module';
import {once} from 'node:events';
import {DomainError} from '../../contracts/errors.js';
import {knowledgeTypes,maxKnowledgeFileBytes,type KnowledgeType} from '../../contracts/knowledge-files.js';
import {isUuid} from '../../contracts/meeting-events.js';
import {maxParserOutputBytes} from '../../contracts/knowledge-documents.js';

// Defense in depth in addition to Node's FS/subprocess/addon permissions.
const denied=new Set(['net','tls','http','https','http2','dgram','dns','dns/promises','child_process','cluster','worker_threads','wasi','inspector','inspector/promises']);
const assertAllowed=(id:string)=>{
  if(id==='@napi-rs/canvas'||denied.has(id.replace(/^node:/,'')))throw new Error('PARSER_UNSUPPORTED_RUNTIME_API');
};
registerHooks({resolve(specifier,ctx,next){assertAllowed(specifier);return next(specifier,ctx);}});
const builtin=process.getBuiltinModule.bind(process);
Object.defineProperty(process,'getBuiltinModule',{value:(id:string)=>{assertAllowed(id);return builtin(id);},writable:false});
Object.defineProperty(globalThis,'fetch',{value:undefined,writable:false});
Object.defineProperty(globalThis,'WebSocket',{value:undefined,writable:false});
// Third-party diagnostic messages may contain material from the document and
// must not enter either the application logs or the framing stream.
for(const level of ['log','info','warn','error','debug'] as const)console[level]=()=>{};
let written=0;
async function line(value:unknown){
  const s=JSON.stringify(value)+'\n';
  if((written+=Buffer.byteLength(s))>maxParserOutputBytes)throw new DomainError('DOCUMENT_SEGMENT_LIMIT','解析结果超过上限',422);
  if(!process.stdout.write(s))await once(process.stdout,'drain');
}
const invalid=()=>new DomainError('DOCUMENT_PARSER_INPUT','解析参数无效',422);
type Header={size:number;versionId:string;mime:KnowledgeType;sha256:string};
try{
  let header:Header|undefined,buffer:Buffer|undefined,offset=0,prefix=Buffer.alloc(0);
  for await(let chunk of process.stdin){
    if(!Buffer.isBuffer(chunk))chunk=Buffer.from(chunk);
    if(!header){
      const nl=chunk.indexOf(10);
      const line=nl<0?chunk:chunk.subarray(0,nl);
      if(prefix.length+line.length>512)throw invalid();
      prefix=Buffer.concat([prefix,line]);
      if(nl<0)continue;
      const v=JSON.parse(prefix.toString('utf8')) as Header;
      if(!v||!isUuid(v.versionId)||!knowledgeTypes.includes(v.mime)||!Number.isInteger(v.size)||v.size<1||v.size>maxKnowledgeFileBytes||
        !/^[a-f0-9]{64}$/.test(v.sha256))throw invalid();
      header=v;buffer=Buffer.alloc(v.size);chunk=chunk.subarray(nl+1);
    }
    if(offset+chunk.length>header.size)throw invalid();
    chunk.copy(buffer!,offset);offset+=chunk.length;
  }
  if(!header||!buffer||offset!==header.size)throw invalid();
  if(createHash('sha256').update(buffer).digest('hex')!==header.sha256)
    throw new DomainError('DOCUMENT_FILE_CHANGED','文档原件校验失败',422);
  const {documentBlocks}=await import('./document-blocks.js');
  const blocks=await documentBlocks(buffer,header.mime);
  buffer.fill(0);
  const {chunkDocument}=await import('./document-chunks.js');
  const {chunks,...meta}=chunkDocument(blocks,header.versionId);
  await line({type:'header',...meta,count:chunks.length});
  for(const chunk of chunks)await line({type:'chunk',...chunk});
  await line({type:'end'});
}catch(error){
  process.exitCode=1;
  if(written===0)await line({type:'failure',code:error instanceof DomainError?error.code:'DOCUMENT_PARSER_FAILED'});
}
