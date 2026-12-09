import {fileURLToPath} from 'node:url';
import {dirname,join} from 'node:path';
import {readFile} from 'node:fs/promises';
import yauzl from 'yauzl';
import {SaxesParser,type SaxesTagNS} from 'saxes';
import DOMMatrix from '@thednp/dommatrix';
import {DomainError} from '../../contracts/errors.js';
import {maxParsedTextBytes,type DocumentBlock,type KnowledgeLocator} from '../../contracts/knowledge-documents.js';
import type {KnowledgeType} from '../../contracts/knowledge-files.js';

export const documentFailure=(code:string)=>new DomainError(code,'文档无法完成解析',422);
export function normalizeText(value:string){
  return value.replace(/\r\n?/g,'\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu,'')
    .normalize('NFC').trim();
}

class Blocks{
  readonly values:DocumentBlock[]=[];
  private readonly headings:string[]=[];
  private bytes=0;
  heading(level:number,text:string){
    this.headings.length=level-1;
    this.headings[level-1]=normalizeText(text).slice(0,160);
  }
  push(text:string,locator:KnowledgeLocator,headerText?:string){
    text=normalizeText(text);
    if(!text)return;
    const header=headerText===undefined?undefined:normalizeText(headerText);
    this.bytes+=Buffer.byteLength(text)+Buffer.byteLength(header??'');
    if(this.bytes>maxParsedTextBytes||this.values.length>=60_000)throw documentFailure('DOCUMENT_TEXT_LIMIT');
    this.values.push({text,locator,titlePath:this.headings.filter(Boolean),...(header?{headerText:header}:{})});
  }
}

function utf8(bytes:Uint8Array){
  try{return new TextDecoder('utf-8',{fatal:true}).decode(bytes);}
  catch{throw documentFailure('DOCUMENT_ENCODING_UTF8_REQUIRED');}
}
function tableCells(line:string){
  let value=line.trim();
  if(value.startsWith('|'))value=value.slice(1);
  if(value.endsWith('|')&&!value.endsWith('\\|'))value=value.slice(0,-1);
  return value.split(/(?<!\\)\|/).map(t=>t.trim().replace(/\\\|/g,'|'));
}
function textBlocks(bytes:Buffer,markdown:boolean,out:Blocks){
  const normalized=utf8(bytes).replace(/\r\n?/g,'\n');
  for(let n=1,at=normalized.indexOf('\n');at>=0;at=normalized.indexOf('\n',at+1))
    if(++n>250_000)throw documentFailure('DOCUMENT_TEXT_LIMIT');
  const lines=normalized.split('\n');
  let first=-1,table=0,fence:string|undefined;
  const flush=(i:number)=>{
    if(first>=0){out.push(lines.slice(first,i).join('\n'),{kind:'lines',start:first+1,end:i});first=-1;}
  };
  for(let i=0;i<lines.length;i++){
    const line=lines[i]!,next=lines[i+1];
    if(!markdown){if(!line.trim())flush(i);else if(first<0)first=i;continue;}
    const marker=/^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if(fence){
      if(marker&&marker[1]![0]===fence[0]&&marker[1]!.length>=fence.length&&!marker[2]!.trim()){
        flush(i+1);fence=undefined;
      }
      continue;
    }
    if(marker){flush(i);fence=marker[1]!;first=i;continue;}
    const atx=/^ {0,3}(#{1,6})[ \t]+(.+)$/.exec(line);
    if(atx){flush(i);out.heading(atx[1]!.length,atx[2]!.replace(/[ \t]+#+[ \t]*$/,''));
      out.push(line,{kind:'lines',start:i+1,end:i+1});continue;}
    if(line.trim()&&next&&/^ {0,3}(?:=+|-{2,})\s*$/.test(next)){
      flush(i);out.heading(next.trimStart().startsWith('=')?1:2,line);
      out.push(line,{kind:'lines',start:i+1,end:i+2});i++;continue;
    }
    if(next&&line.includes('|')&&next.includes('|')){
      const header=tableCells(line),rule=tableCells(next);
      if(header.length>1&&header.length===rule.length&&rule.every(c=>/^:?-{3,}:?$/.test(c))){
        flush(i);const start=i+1,caption=header.join(' | ');let row=1;
        table++;i+=2;
        for(;i<lines.length&&lines[i]!.includes('|')&&lines[i]!.trim();i++){
          const cells=tableCells(lines[i]!);
          const data=cells.map((value,col)=>`${header[col]||'列 '+(col+1)}：${value}`).join(' | ');
          out.push(data,{kind:'table',table,start:row,end:row,header:start,lineStart:i+1,lineEnd:i+1},caption);
          row++;
        }
        if(row===1)out.push(line,{kind:'lines',start,end:start+1});
        i--;continue;
      }
    }
    if(!line.trim())flush(i);else if(first<0)first=i;
  }
  flush(lines.length);
}

const wordNs=new Set(['http://schemas.openxmlformats.org/wordprocessingml/2006/main',
  'http://purl.oclc.org/ooxml/wordprocessingml/main']);
const valueAttr=(tag:SaxesTagNS)=>Object.values(tag.attributes).find(v=>wordNs.has(v.uri)&&v.local==='val')?.value;
type Row={cells:string[];header:boolean};
async function docxBlocks(bytes:Buffer,out:Blocks){
  const zip=await yauzl.fromBufferPromise(bytes,{lazyEntries:true,strictFileNames:true,validateEntrySizes:true});
  let xml:Buffer|undefined,expanded=0,count=0,types=false;
  const names=new Set<string>();
  try{
    if(zip.entryCount>10000)throw documentFailure('DOCUMENT_ARCHIVE_LIMIT');
    for await(const e of zip.eachEntry()){
      const normalized=e.fileName.toLowerCase();
      if(++count>10000||names.has(normalized)||e.isEncrypted()||![0,8].includes(e.compressionMethod))
        throw documentFailure('DOCUMENT_DOCX_INVALID');
      names.add(normalized);
      expanded+=e.uncompressedSize;
      if(expanded>500*1024*1024||e.uncompressedSize>100*Math.max(1,e.compressedSize))
        throw documentFailure('DOCUMENT_ARCHIVE_LIMIT');
      if(e.fileName==='[Content_Types].xml')types=true;
      if(e.fileName!=='word/document.xml')continue;
      if(e.uncompressedSize>16*1024*1024)throw documentFailure('DOCUMENT_TEXT_LIMIT');
      const chunks:Buffer[]=[];
      let length=0;
      for await(const piece of await zip.openReadStreamPromise(e)){
        const bytes=Buffer.from(piece);length+=bytes.length;
        if(length>16*1024*1024)throw documentFailure('DOCUMENT_TEXT_LIMIT');
        chunks.push(bytes);
      }
      xml=Buffer.concat(chunks);
    }
  }finally{zip.close();}
  if(!xml||!types)throw documentFailure('DOCUMENT_DOCX_INVALID');
  const parser=new SaxesParser({xmlns:true});
  const element:string[]=[];
  let paragraph=0,body=false,depth=0,deleted=0,text='',level=0,table=0;
  let rows:Row[]|undefined,row:Row|undefined,cell:string[]|undefined;
  const renderTable=()=>{
    if(!rows?.length)return;
    const hasHeader=rows.length>1&&rows[0]!.header;
    const headers=hasHeader?rows[0]!.cells:rows[0]!.cells.map((_,i)=>'列 '+(i+1));
    for(let i=hasHeader?1:0;i<rows.length;i++){
      const r=rows[i]!;
      out.push(r.cells.map((v,j)=>`${headers[j]||'列 '+(j+1)}：${v}`).join(' | '),
        {kind:'table',table,start:i+1,end:i+1,header:hasHeader?1:0},headers.join(' | '));
    }
  };
  parser.on('doctype',()=>{throw documentFailure('DOCUMENT_XML_DOCTYPE');});
  parser.on('error',()=>{throw documentFailure('DOCUMENT_DOCX_INVALID');});
  parser.on('opentag',tag=>{
    const local=wordNs.has(tag.uri)?tag.local:'';
    if(element.push(local)>128)throw documentFailure('DOCUMENT_DOCX_INVALID');
    if(local==='body')body=true;
    if(!body)return;
    if(local==='del'||local==='moveFrom')deleted++;
    if(deleted)return;
    if(local==='tbl'){
      if(++depth>1)throw documentFailure('DOCUMENT_DOCX_NESTED_TABLE');
      table++;rows=[];
    }else if(local==='tr'&&rows)row={cells:[],header:false};
    else if(local==='tblHeader'&&row&&valueAttr(tag)!=='false'&&valueAttr(tag)!=='0')row.header=true;
    else if(local==='tc'&&row)cell=[];
    else if(local==='p'){text='';level=0;paragraph++;}
    else if(local==='pStyle'){
      const match=/^Heading\s*([1-9])$/i.exec(valueAttr(tag)??'');if(match)level=Number(match[1]);
    }else if(local==='outlineLvl'){const n=Number(valueAttr(tag));if(Number.isInteger(n)&&n>=0&&n<9)level=n+1;}
    else if(local==='tab')text+='\t';
    else if(local==='br'||local==='cr')text+='\n';
    else if(local==='noBreakHyphen')text+='‑';
  });
  parser.on('text',value=>{
    if(body&&!deleted&&element.at(-1)==='t'){
      text+=value;
      if(text.length>maxParsedTextBytes)throw documentFailure('DOCUMENT_TEXT_LIMIT');
    }
  });
  parser.on('closetag',()=>{
    const local=element.pop();
    if(local==='del'||local==='moveFrom'){deleted--;return;}
    if(!body||deleted)return;
    if(local==='body'){body=false;return;}
    if(local==='p'){
      if(cell)cell.push(normalizeText(text));
      else{
        if(level&&normalizeText(text))out.heading(level,text);
        out.push(text,{kind:'paragraph',start:paragraph,end:paragraph});
      }
    }else if(local==='tc'&&row&&cell){row.cells.push(cell.filter(Boolean).join(' / '));cell=undefined;}
    else if(local==='tr'&&rows&&row){rows.push(row);row=undefined;}
    else if(local==='tbl'){renderTable();rows=undefined;depth--;}
  });
  parser.write(utf8(xml)).close();
}

async function pdfBlocks(bytes:Buffer,out:Blocks){
  // PDF.js initializes geometry even when only text extraction is used.
  // Use the pure JS matrix component; the isolated process disallows native addons.
  if(!Object.hasOwn(globalThis,'DOMMatrix'))Object.defineProperty(globalThis,'DOMMatrix',{value:DOMMatrix});
  const pdf=await import('pdfjs-dist/legacy/build/pdf.mjs');
  const entry=fileURLToPath(import.meta.resolve('pdfjs-dist/legacy/build/pdf.mjs'));
  const asset=(name:string)=>join(dirname(entry),'..','..',name).replace(/\\/g,'/')+'/';
  class LocalPdfAssets{
    async fetch({kind,filename}:{kind:string;filename:string}){
      const folder=kind==='cMapUrl'?'cmaps':kind==='standardFontDataUrl'?'standard_fonts':undefined;
      if(!folder||!/^[A-Za-z0-9][A-Za-z0-9._-]{0,125}$/.test(filename))
        throw documentFailure('DOCUMENT_PDF_INVALID');
      return new Uint8Array(await readFile(join(asset(folder),filename)));
    }
  }
  const task=pdf.getDocument({data:Uint8Array.from(bytes),disableFontFace:true,useSystemFonts:false,
    useWasm:false,enableXfa:false,stopAtErrors:true,useWorkerFetch:false,isOffscreenCanvasSupported:false,isImageDecoderSupported:false,
    cMapUrl:asset('cmaps'),standardFontDataUrl:asset('standard_fonts'),cMapPacked:true,
    BinaryDataFactory:LocalPdfAssets,verbosity:0});
  try{
    const doc=await task.promise;
    if(doc.numPages>2000)throw documentFailure('DOCUMENT_PAGE_LIMIT');
    for(let pageNo=1;pageNo<=doc.numPages;pageNo++){
      const page=await doc.getPage(pageNo),content=await page.getTextContent({disableNormalization:true});
      let line='',lastY:number|undefined,ordinal=0;
      const flush=()=>{if(line.trim())out.push(line,{kind:'page',page:pageNo,start:++ordinal,end:ordinal});line='';};
      for(const item of content.items){
        if(!('str' in item))continue;
        const y=item.transform[5] as number;
        if(lastY!==undefined&&Math.abs(y-lastY)>2)flush();
        line+=item.str;
        if(line.length>maxParsedTextBytes)throw documentFailure('DOCUMENT_TEXT_LIMIT');
        lastY=y;
        if(item.hasEOL)flush();
      }
      flush();page.cleanup();
    }
  }catch(error){
    if(error instanceof DomainError)throw error;
    if(error instanceof Error&&error.name==='PasswordException')throw documentFailure('DOCUMENT_ENCRYPTED');
    throw documentFailure('DOCUMENT_PDF_INVALID');
  }finally{await task.destroy();}
  if(!out.values.length)throw documentFailure('NEEDS_OCR');
}

export async function documentBlocks(bytes:Buffer,mime:KnowledgeType){
  const out=new Blocks();
  if(mime==='text/plain'||mime==='text/markdown')textBlocks(bytes,mime==='text/markdown',out);
  else if(mime==='application/pdf')await pdfBlocks(bytes,out);
  else{
    try{await docxBlocks(bytes,out);}
    catch(error){if(error instanceof DomainError)throw error;throw documentFailure('DOCUMENT_DOCX_INVALID');}
  }
  if(!out.values.length)throw documentFailure('DOCUMENT_NO_TEXT');
  return out.values;
}
