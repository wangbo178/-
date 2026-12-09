import {createHash} from 'node:crypto';
import {fromPreTrained} from '@lenml/tokenizer-qwen2_5';
import {isUuid} from '../../contracts/meeting-events.js';
import {knowledgeParserVersion,knowledgeTokenizer,maxChunkTokens,maxChunksPerDocument,maxParsedTextBytes,
  type DocumentBlock,type KnowledgeChunk,type KnowledgeLocator,type ParsedKnowledge} from '../../contracts/knowledge-documents.js';
import {documentFailure} from './document-blocks.js';
import {knowledgeChunkId} from './document-id.js';

let encoder:ReturnType<typeof fromPreTrained>|undefined;
const tokenCount=(value:string)=>(encoder??=fromPreTrained()).encode(value,{add_special_tokens:false}).length;
const sha=(value:string)=>createHash('sha256').update(value).digest('hex');
const target=600,overlap=80,maxChars=4000,maxLocators=160;
const sentence=new Intl.Segmenter('zh',{granularity:'sentence'});


// Retokenize candidate slices at Unicode boundaries. This avoids slicing through
// multi-token UTF-8 characters and keeps the actual emitted text within the cap.
function boundary(chars:string[],budget:number,tail=false){
  let low=1,high=chars.length,best=0;
  while(low<=high){
    const middle=(low+high)>>1;
    const candidate=(tail?chars.slice(-middle):chars.slice(0,middle)).join('');
    if(tokenCount(candidate)<=budget){best=middle;low=middle+1;}else high=middle-1;
  }
  return best;
}
function* split(value:string,budget:number):Generator<string>{
  if(value.length<=maxChars&&tokenCount(value)<=budget){yield value;return;}
  for(const {segment} of sentence.segment(value)){
    if(!segment.trim())continue;
    let current:string[]=[];
    const emit=function*(){
      while(current.length){
        const cut=boundary(current,budget);
        if(!cut)throw documentFailure('DOCUMENT_SEGMENT_LIMIT');
        const piece=current.slice(0,cut).join('').trim();
        current=current.slice(cut);
        if(piece)yield piece;
      }
    };
    for(const char of segment){
      current.push(char);
      if(current.length===maxChars)yield* emit();
    }
    yield* emit();
  }
}
function compact(locators:KnowledgeLocator[]){
  const out:KnowledgeLocator[]=[];
  for(const loc of locators){
    const current=out.at(-1);
    if(current&&current.kind===loc.kind&&loc.start<=current.end+1){
      if((current.kind==='page'&&loc.kind==='page'&&current.page===loc.page)||
        (current.kind==='table'&&loc.kind==='table'&&current.table===loc.table&&current.header===loc.header)||
        current.kind==='lines'||current.kind==='paragraph'){
        current.end=Math.max(current.end,loc.end);
        if(current.kind==='table'&&loc.kind==='table'&&loc.lineEnd!==undefined)current.lineEnd=loc.lineEnd;
        continue;
      }
    }
    out.push({...loc});
  }
  return out;
}
function section(block:DocumentBlock){
  const loc=block.locator;
  return JSON.stringify([block.titlePath,loc.kind,loc.kind==='page'?loc.page:loc.kind==='table'?loc.table:null]);
}
type Unit={text:string;locator:KnowledgeLocator};
export function chunkDocument(blocks:DocumentBlock[],versionId:string):ParsedKnowledge{
  if(!isUuid(versionId))throw documentFailure('DOCUMENT_VERSION_INVALID');
  const normalized=createHash('sha256');
  const chunks:KnowledgeChunk[]=[];
  let group='',titlePath:string[]=[],header='',units:Unit[]=[],context:Unit[]=[],outBytes=0;
  const output=()=>[header,...context.map(u=>u.text),...units.map(u=>u.text)].filter(Boolean).join('\n');
  const flush=(reuse:boolean)=>{
    if(!units.length){context=[];return;}
    const text=output(),tokens=tokenCount(text),ordinal=chunks.length+1,contentHash=sha(text);
    const locators=compact([...context,...units].map(u=>u.locator));
    outBytes+=Buffer.byteLength(text);
    if(tokens<1||tokens>maxChunkTokens||ordinal>maxChunksPerDocument||outBytes>maxParsedTextBytes*1.8)
      throw documentFailure('DOCUMENT_SEGMENT_LIMIT');
    chunks.push({chunkId:knowledgeChunkId(versionId,ordinal,contentHash),ordinal,text,contentHash,tokenCount:tokens,titlePath,locators});
    // Repeat up to 80 tokens from the previous tail, preserving every source span.
    // Table chunks repeat their header rather than the previous rows.
    context=[];
    if(reuse&&!header){
      let remaining=overlap;
      for(let i=units.length-1;i>=0&&remaining>0&&context.length<16;i--){
        const unit=units[i]!,chars=Array.from(unit.text).slice(-maxChars);
        const length=boundary(chars,remaining,true);
        if(!length)break;
        const text=chars.slice(-length).join('').trim();
        if(text){context.unshift({text,locator:unit.locator});remaining-=tokenCount(text)+1;}
        if(length<chars.length)break;
      }
    }
    units=[];
  };
  for(const block of blocks){
    normalized.update(JSON.stringify([block.titlePath,block.headerText??null,block.text])+'\n');
    const key=section(block);
    if(key!==group){
      flush(false);group=key;titlePath=block.titlePath;header=block.headerText??'';
    }
    const headerTokens=header?tokenCount(header)+2:0;
    if(headerTokens>=target/2)throw documentFailure('DOCUMENT_TABLE_HEADER_LIMIT');
    for(const text of split(block.text,target-headerTokens)){
      const append=()=>tokenCount(output()+'\n'+text);
      if(units.length&&(units.length+context.length>=maxLocators||append()>target))flush(true);
      if(context.length&&append()>maxChunkTokens)context=[];
      units.push({text,locator:block.locator});
    }
  }
  flush(false);
  if(!chunks.length)throw documentFailure('DOCUMENT_NO_TEXT');
  return {normalizedHash:normalized.digest('hex'),parserVersion:knowledgeParserVersion,tokenizer:knowledgeTokenizer,chunks};
}
