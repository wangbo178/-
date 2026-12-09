import {AgentHost} from './host.js';
import {MAX_MESSAGE_BYTES} from '../../contracts/protocol.js';
let pending=Buffer.alloc(0);let output=Promise.resolve();
const host=new AgentHost(message=>{
  output=output.then(()=>new Promise<void>((resolve,reject)=>{
    process.stdout.write(JSON.stringify(message)+'\n',error=>error?reject(error):resolve());
  })).catch(()=>{process.exitCode=1;process.stdin.destroy();});
});
const heartbeat=setInterval(()=>host.heartbeat(),5000);heartbeat.unref();
process.stdin.on('data',(chunk:Buffer)=>{
  pending=Buffer.concat([pending,chunk]);
  let end:number;
  while((end=pending.indexOf(10))>=0){
    if(end>MAX_MESSAGE_BYTES){process.exitCode=1;process.stdin.destroy();return;}
    const line=pending.subarray(0,end).toString('utf8').replace(/\r$/,'');pending=pending.subarray(end+1);
    if(line)host.handle(line);
  }
  if(pending.length>MAX_MESSAGE_BYTES){process.exitCode=1;process.stdin.destroy();}
});
process.stdin.on('end',()=>{clearInterval(heartbeat);host.dispose();if(pending.length)process.exitCode=1;});
process.stdin.on('error',()=>{clearInterval(heartbeat);host.dispose();process.exitCode=1;});
