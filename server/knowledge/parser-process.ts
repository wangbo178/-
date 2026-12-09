import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {addAbortSignal,type Readable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {DomainError} from '../../contracts/errors.js';
import {knowledgeParserVersion,knowledgeTokenizer,maxChunkTokens,maxChunksPerDocument,maxParserOutputBytes,
  type KnowledgeChunk,type KnowledgeLocator,type ParsedKnowledge} from '../../contracts/knowledge-documents.js';
import type {KnowledgeType} from '../../contracts/knowledge-files.js';
import {knowledgeChunkId} from './document-id.js';

type ParserRequest={versionId:string;size:number;sha256:string;mime:KnowledgeType};
export type ParseInWorker=(input:Readable,header:ParserRequest,parent:AbortSignal)=>Promise<ParsedKnowledge>;
const fail=(code='DOCUMENT_PARSER_OUTPUT',status=503)=>new DomainError(code,'文档解析未完成',status);
const hex=(value:unknown):value is string=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
const parseErrors=new Set(['DOCUMENT_ARCHIVE_LIMIT','DOCUMENT_DOCX_INVALID','DOCUMENT_DOCX_NESTED_TABLE','DOCUMENT_ENCODING_UTF8_REQUIRED',
  'DOCUMENT_ENCRYPTED','DOCUMENT_FILE_CHANGED','DOCUMENT_NO_TEXT','DOCUMENT_PAGE_LIMIT','DOCUMENT_PDF_INVALID','DOCUMENT_SEGMENT_LIMIT',
  'DOCUMENT_TABLE_HEADER_LIMIT','DOCUMENT_TEXT_LIMIT','DOCUMENT_XML_DOCTYPE','NEEDS_OCR']);
const sequence=(value:unknown):value is number=>Number.isSafeInteger(value)&&Number(value)>0&&Number(value)<=250000;
function location(v:unknown):v is KnowledgeLocator{
  if(!v||typeof v!=='object')return false;
  const x=v as Record<string,unknown>;
  if(!sequence(x.start)||!sequence(x.end)||x.end<x.start)return false;
  if(x.kind==='lines'||x.kind==='paragraph')return Object.keys(x).length===3;
  if(x.kind==='page')return sequence(x.page)&&Object.keys(x).length===4;
  return x.kind==='table'&&sequence(x.table)&&(x.header===0||sequence(x.header))&&
    (x.lineStart===undefined?x.lineEnd===undefined&&Object.keys(x).length===5:
      sequence(x.lineStart)&&sequence(x.lineEnd)&&x.lineEnd>=x.lineStart&&Object.keys(x).length===7);
}
const here=dirname(fileURLToPath(import.meta.url));
const projectRoot=existsSync(join(here,'..','..','package.json'))?join(here,'..','..'):join(here,'..','..','..');
const childEntry=join(projectRoot,'dist','server','knowledge','parser-child.js');

export const parseInWorker:ParseInWorker=async(input,header,parent)=>{
  const deadline=AbortSignal.any([parent,AbortSignal.timeout(60_000)]);
  if(!existsSync(childEntry)){input.destroy();throw fail('DOCUMENT_PARSER_NOT_BUILT');}
  deadline.throwIfAborted();
  const env:NodeJS.ProcessEnv={};
  for(const key of ['SystemRoot','WINDIR'])if(process.env[key])env[key]=process.env[key];
  const packageReads=['pdfjs-dist','saxes','xmlchars','yauzl','pend','@thednp/dommatrix',
    '@lenml/tokenizer-qwen2_5','@lenml/tokenizers'].map(name=>'node_modules/'+name);
  const args=['--permission','--disallow-code-generation-from-strings','--max-old-space-size=352',
    '--max-semi-space-size=8',...['dist/contracts','dist/server/knowledge','package.json',...packageReads]
      .map(item=>'--allow-fs-read='+join(projectRoot,item)),childEntry];
  const child=spawn(process.execPath,args,{cwd:projectRoot,env,stdio:['pipe','pipe','ignore'],windowsHide:true});
  const closed=new Promise<number|null>((resolve,reject)=>{child.once('error',reject);child.once('close',resolve);});
  void closed.catch(()=>{});
  let total=0,partial='',end=false,code:string|undefined,meta:{normalizedHash:string;count:number}|undefined;
  const chunks:KnowledgeChunk[]=[];
  function accept(s:string){
    if(end||code)throw fail();
    const v=JSON.parse(s);
    if(v?.type==='failure'&&!meta&&typeof v.code==='string'&&/^[A-Z_0-9]{1,64}$/.test(v.code)){code=v.code;return;}
    if(v?.type==='header'&&!meta&&hex(v.normalizedHash)&&v.parserVersion===knowledgeParserVersion&&v.tokenizer===knowledgeTokenizer&&
      Number.isInteger(v.count)&&v.count>0&&v.count<=maxChunksPerDocument){meta={normalizedHash:v.normalizedHash,count:v.count};return;}
    if(v?.type==='end'&&meta?.count===chunks.length){end=true;return;}
    if(!meta||v?.type!=='chunk'||v.ordinal!==chunks.length+1||v.ordinal>meta.count||typeof v.text!=='string'||!v.text.trim()||
      Buffer.byteLength(v.text)>16000||!hex(v.contentHash)||v.contentHash!==createHash('sha256').update(v.text).digest('hex')||
      v.chunkId!==knowledgeChunkId(header.versionId,v.ordinal,v.contentHash)||!Number.isInteger(v.tokenCount)||v.tokenCount<1||v.tokenCount>maxChunkTokens||
      !Array.isArray(v.titlePath)||v.titlePath.length>9||!v.titlePath.every((t:unknown)=>typeof t==='string'&&t.length<=160)||
      !Array.isArray(v.locators)||!v.locators.length||v.locators.length>161||!v.locators.every(location))throw fail();
    chunks.push({chunkId:v.chunkId,ordinal:v.ordinal,text:v.text,contentHash:v.contentHash,tokenCount:v.tokenCount,
      titlePath:v.titlePath,locators:v.locators});
  }
  const feed=pipeline((async function*(){
    yield Buffer.from(JSON.stringify(header)+'\n');yield* input;
  })(),child.stdin,{signal:deadline});
  void feed.catch(()=>{});
  const stop=()=>{child.kill();input.destroy();};
  deadline.addEventListener('abort',stop,{once:true});
  try{
    const decoder=new TextDecoder('utf-8',{fatal:true});
    for await(const data of addAbortSignal(deadline,child.stdout)){
      total+=data.length;
      if(total>maxParserOutputBytes)throw fail();
      partial+=decoder.decode(data,{stream:true});
      let index:number;
      while((index=partial.indexOf('\n'))>=0){accept(partial.slice(0,index));partial=partial.slice(index+1);}
      if(partial.length>65000)throw fail();
    }
    partial+=decoder.decode();
    const result=await closed;
    if(code)throw fail(code,parseErrors.has(code)?422:503);
    await feed;
    if(result!==0||!meta||!end||partial)throw fail('DOCUMENT_PARSER_FAILED');
    return {normalizedHash:meta.normalizedHash,parserVersion:knowledgeParserVersion,tokenizer:knowledgeTokenizer,chunks};
  }catch(error){
    if(parent.aborted)throw parent.reason;
    if(deadline.aborted)throw fail('DOCUMENT_PARSER_TIMEOUT');
    throw error instanceof DomainError?error:fail('DOCUMENT_PARSER_FAILED');
  }finally{
    deadline.removeEventListener('abort',stop);
    if(child.exitCode===null)child.kill();
    input.destroy();
    await Promise.allSettled([closed,feed]);
  }
};
