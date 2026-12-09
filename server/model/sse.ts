import {DomainError} from '../../contracts/errors.js';

/** Consume messages across both HTTP chunk and UTF-8 boundaries. */
export async function* sse(body:ReadableStream<Uint8Array>,signal:AbortSignal):AsyncGenerator<string>{
  const reader=body.getReader();
  const decoder=new TextDecoder('utf-8',{fatal:true});
  const maxBytes=2*1024*1024,maxEvent=128*1024;
  let bytes=0,carry='',event:string[]=[],eventSize=0;
  const stop=()=>void reader.cancel().catch(()=>{});
  signal.addEventListener('abort',stop,{once:true});
  function line(value:string):string|undefined{
    if(value.endsWith('\r'))value=value.slice(0,-1);
    if(value===''){
      const result=event.length?event.join('\n'):undefined;event=[];eventSize=0;return result;
    }
    if(value.startsWith(':'))return;
    if(value==='data'||value.startsWith('data:')){
      const field=value.slice(5);event.push(field.startsWith(' ')?field.slice(1):field);
      eventSize+=field.length;
      if(event.length>4096||eventSize>maxEvent)throw invalid();
    }
  }
  try{
    while(true){
      signal.throwIfAborted();
      const next=await reader.read();
      signal.throwIfAborted();
      if(next.done)break;
      bytes+=next.value.byteLength;
      if(bytes>maxBytes)throw invalid();
      carry+=decoder.decode(next.value,{stream:true});
      let end:number;
      while((end=carry.indexOf('\n'))!==-1){
        if(end>maxEvent)throw invalid();
        const item=line(carry.slice(0,end));carry=carry.slice(end+1);
        if(item!==undefined)yield item;
      }
      if(carry.length>maxEvent)throw invalid();
    }
    carry+=decoder.decode();
    if(carry||event.length)throw invalid();
  }catch(error){
    if(signal.aborted)throw signal.reason;
    throw error instanceof DomainError?error:invalid();
  }finally{
    signal.removeEventListener('abort',stop);
    try{await reader.cancel();}catch{/* the upstream may have aborted */}
    reader.releaseLock();
  }
}
function invalid(){return new DomainError('MODEL_UPSTREAM_PROTOCOL','模型流式响应无效',502);}
