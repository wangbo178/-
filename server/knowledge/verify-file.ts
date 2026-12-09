import {createHash} from 'node:crypto';
import {Socket} from 'node:net';
import type {Readable} from 'node:stream';
import {addAbortSignal} from 'node:stream';
import {crc32} from 'node:zlib';
import yauzl from 'yauzl';
import {DomainError} from '../../contracts/errors.js';
import {maxKnowledgeFileBytes,type KnowledgeType} from '../../contracts/knowledge-files.js';

type Expected={size:number;sha256:string;mime:KnowledgeType};
export type FileVerifier=(source:Readable,expected:Expected,signal:AbortSignal)=>Promise<void>;
export type MalwareScanner=(bytes:Buffer,signal:AbortSignal)=>Promise<'clean'|'infected'>;
const invalid=()=>new DomainError('FILE_CONTENT_INVALID','实际内容与支持的文档类型不符',422);
const noScan=()=>new DomainError('SCAN_UNAVAILABLE','文件安全扫描暂不可用',503);

export function fileVerifier(scanner:MalwareScanner):FileVerifier{
  return async(source,expected,parent)=>{
    const signal=AbortSignal.any([parent,AbortSignal.timeout(45_000)]);
    if(!Number.isInteger(expected.size)||expected.size<1||expected.size>maxKnowledgeFileBytes){source.destroy();throw invalid();}
    const bytes=Buffer.alloc(expected.size);
    const sha=createHash('sha256');
    let length=0;
    try{
      addAbortSignal(signal,source);
      for await(const value of source){
        const chunk=Buffer.isBuffer(value)?value:Buffer.from(value);
        if(length+chunk.length>bytes.length)throw invalid();
        chunk.copy(bytes,length);
        length+=chunk.length;
        sha.update(chunk);
      }
      if(length!==expected.size||sha.digest('hex')!==expected.sha256)
        throw new DomainError('FILE_HASH_MISMATCH','文件 SHA-256 校验失败',422);
      await content(bytes,expected.mime,signal);
      const verdict=await scanner(bytes,signal);
      if(verdict==='infected')throw new DomainError('FILE_MALWARE','文件未通过安全扫描',422);
      if(verdict!=='clean')throw noScan();
    }finally{source.destroy();bytes.fill(0);}
  };
}

async function content(bytes:Buffer,mime:KnowledgeType,signal:AbortSignal){
  if(mime==='application/pdf'){
    if(!/^%PDF-(?:1\.[0-7]|2\.0)[\r\n]/.test(bytes.subarray(0,16).toString('latin1'))||
      !/%%EOF[\t\r\n ]*$/.test(bytes.subarray(-2048).toString('latin1')))throw invalid();
  }else if(mime==='application/vnd.openxmlformats-officedocument.wordprocessingml.document'){
    if(!bytes.subarray(0,4).equals(Buffer.from([0x50,0x4b,0x03,0x04])))throw invalid();
    await inspectZip(bytes,signal);
  }else{
    if(bytes.subarray(0,5).toString('latin1')==='%PDF-')throw invalid();
    const decoder=new TextDecoder('utf-8',{fatal:true});
    try{
      for(let start=0;start<bytes.length;start+=65536){
        signal.throwIfAborted();
        if(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/u.test(decoder.decode(bytes.subarray(start,start+65536),{stream:true})))
          throw invalid();
      }
      decoder.decode();
    }catch(error){if(signal.aborted)throw error;throw invalid();}
  }
}
async function inspectZip(bytes:Buffer,signal:AbortSignal){
  const zip=await yauzl.fromBufferPromise(bytes,{lazyEntries:true,strictFileNames:true,validateEntrySizes:true}).catch(()=>{throw invalid();});
  let expanded=0,entries=0;
  const names=new Set<string>();
  try{
    if(zip.entryCount>10000)throw invalid();
    for await(const entry of zip.eachEntry()){
      signal.throwIfAborted();
      const name=entry.fileName.toLowerCase();
      if(++entries>10000||names.has(name)||name.length>512||
        entry.isEncrypted()||![0,8].includes(entry.compressionMethod)||
        name.endsWith('vbaproject.bin')||name==='encryptedpackage'||name.startsWith('word/embeddings/'))throw invalid();
      expanded+=entry.uncompressedSize;
      if(expanded>500*1024*1024||entry.uncompressedSize>100*Math.max(entry.compressedSize,1))throw invalid();
      names.add(name);
      if(name.endsWith('/')){
        if(entry.uncompressedSize!==0)throw invalid();
        continue;
      }
      const body=addAbortSignal(signal,await zip.openReadStreamPromise(entry));
      let seen=0,checksum=0;
      for await(const value of body){
        const chunk=Buffer.isBuffer(value)?value:Buffer.from(value);
        seen+=chunk.length;
        if(seen>entry.uncompressedSize)throw invalid();
        checksum=crc32(chunk,checksum);
      }
      if(seen!==entry.uncompressedSize||checksum!==entry.crc32)throw invalid();
    }
    if(!names.has('[content_types].xml')||!names.has('word/document.xml'))throw invalid();
  }catch(error){if(signal.aborted)throw error;throw invalid();}
  finally{zip.close();}
}

/** ClamAV INSTREAM. Use loopback only; no document paths, URLs or shell execution. */
export function loopbackClam(port:number):MalwareScanner{
  if(!Number.isInteger(port)||port<1024||port>65535)throw noScan();
  return async(bytes,parent)=>{
    const signal=AbortSignal.any([parent,AbortSignal.timeout(30_000)]);
    const socket=new Socket();
    let reply='',finishedSending=false;
    const connected=new Promise<void>((ok,bad)=>{socket.once('connect',ok);socket.once('error',bad);});
    const response=new Promise<'clean'|'infected'>((ok,bad)=>{
      socket.once('error',bad);
      socket.once('close',()=>bad(noScan()));
      socket.on('data',chunk=>{
        reply+=chunk.toString('utf8');
        if(reply.length>1024){bad(noScan());socket.destroy();return;}
        const end=reply.indexOf('\0');
        if(end<0)return;
        if(!finishedSending){bad(noScan());socket.destroy();return;}
        const line=reply.slice(0,end);
        if(line==='stream: OK')ok('clean');
        else if(/^stream: [^\r\n]+ FOUND$/.test(line))ok('infected');
        else bad(noScan());
      });
    });
    void response.catch(()=>{});
    const abort=()=>socket.destroy(noScan());
    signal.addEventListener('abort',abort,{once:true});
    const send=(value:Buffer)=>new Promise<void>((ok,bad)=>{
      if(socket.destroyed){bad(noScan());return;}
      socket.write(value,error=>error?bad(error):ok());
    });
    try{
      signal.throwIfAborted();
      socket.connect(port,'127.0.0.1');
      await connected;
      await send(Buffer.from('zINSTREAM\0'));
      for(let i=0;i<bytes.length;i+=65536){
        signal.throwIfAborted();
        const part=bytes.subarray(i,i+65536),length=Buffer.alloc(4);
        length.writeUInt32BE(part.length);
        await send(length);
        await send(part);
      }
      finishedSending=true;
      await send(Buffer.alloc(4));
      return await response;
    }catch{throw noScan();}
    finally{signal.removeEventListener('abort',abort);socket.destroy();}
  };
}
