import {fork,spawn} from 'node:child_process';
import {once} from 'node:events';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';

const root=fileURLToPath(new URL('../',import.meta.url));
const project='desktop/Raccoon.Desktop/Raccoon.Desktop.csproj';
const desktop=join(root,'desktop','Raccoon.Desktop','bin','Debug','net10.0-windows','Raccoon.Desktop.exe');
const args=process.argv.slice(2);
if(args.length>1||(args.length===1&&!['--smoke','--no-desktop'].includes(args[0]))){
  console.error('用法：npm run dev -- [--no-desktop | --smoke]');
  process.exit(2);
}
const smoke=args[0]==='--smoke';
const skipDesktop=args[0]==='--no-desktop';
const abort=new AbortController();
const children=[];
let shuttingDown=false;
let cleanup;

const publicEnv=Object.fromEntries(Object.entries(process.env).filter(([name])=>
  /^(systemroot|windir|comspec|systemdrive|path|pathext|temp|tmp|programfiles(\(x86\))?|programdata|userprofile|appdata|localappdata|homedrive|homepath|dotnet_root|nuget_packages)$/i.test(name)));
const apiEnv={...publicEnv,...Object.fromEntries(Object.entries(process.env).filter(([name])=>
  /^(DB_(HOST|NAME|USER|PASSWORD|PORT|TLS_MODE|TLS_CA)|CONFIG_RSA_PRIVATE_KEYRING_B64)$/.test(name)))};
function track(child,name){
  const done=new Promise(resolve=>{
    child.once('error',error=>resolve({name,error}));
    child.once('exit',(code,signal)=>resolve({name,code,signal}));
  });
  const entry={child,name,done};
  children.push(entry);
  return entry;
}
function failure(result){
  return new Error(`${result.name} 已退出 (${result.error?.code??result.code??result.signal??'未知原因'})`);
}
async function successful(entry){
  const result=await entry.done;
  if(result.code!==0)throw failure(result);
}
async function waitForReady(entry,type){
  const signal=AbortSignal.any([abort.signal,AbortSignal.timeout(35_000)]);
  const [message]=await Promise.race([
    once(entry.child,'message',{signal}),
    entry.done.then(result=>{throw failure(result);}),
  ]);
  if(message?.type!==type)throw new Error(`${entry.name} 返回了无效的启动消息`);
  return message;
}
async function check(url,read){
  const signal=AbortSignal.any([abort.signal,AbortSignal.timeout(6000)]);
  const response=await fetch(url,{signal});
  if(!response.ok||!await read(response))throw new Error(`开发服务未就绪：${url} (HTTP ${response.status})`);
}
async function stop(entry){
  const {child,done}=entry;
  if(!child.pid||child.exitCode!==null||child.signalCode!==null)return;
  if(child.connected){try{child.disconnect();}catch{/* child already disconnected */}}
  else if(child.stdin){child.stdin.on('error',()=>{});child.stdin.end();}
  else child.kill();
  const timeoutToken=Symbol();
  if(await Promise.race([done,delay(5000,timeoutToken,{ref:false})])===timeoutToken&&child.exitCode===null&&child.signalCode===null){
    child.kill();
    await Promise.race([done,delay(1000,undefined,{ref:false})]);
  }
}
function stopAll(){
  if(cleanup)return cleanup;
  shuttingDown=true;
  abort.abort();
  cleanup=(async()=>{for(const entry of [...children].reverse())await stop(entry);})();
  return cleanup;
}
function signal(){
  if(!shuttingDown){process.exitCode=130;void stopAll();}
}
process.on('SIGINT',signal);
process.on('SIGTERM',signal);

try{
  if(process.platform!=='win32'&&!skipDesktop)throw new Error('桌面端需要 Windows；可用 --no-desktop 启动 API 和 Admin。');
  const ts=track(spawn(process.execPath,['node_modules/typescript/bin/tsc','-p','tsconfig.json'],
    {cwd:root,env:publicEnv,stdio:'inherit',windowsHide:true}),'TypeScript 构建');
  await successful(ts);abort.signal.throwIfAborted();
  if(!skipDesktop){
    const dotnet=track(spawn('dotnet',['build',project,'--nologo','--disable-build-servers'],
      {cwd:root,env:publicEnv,stdio:'inherit',windowsHide:true}),'桌面构建');
    await successful(dotnet);abort.signal.throwIfAborted();
  }
  const api=track(fork(join(root,'dist','server','api','main.js'),[],{cwd:root,env:apiEnv,windowsHide:true,
    stdio:['ignore','inherit','inherit','ipc']}),'API');
  const {port}=await waitForReady(api,'raccoon-api-ready');
  if(!Number.isInteger(port)||port<1||port>65535)throw new Error('API 返回了无效的监听端口');
  const apiUrl=`http://127.0.0.1:${port}`;
  const ready=async response=>(await response.json()).status==='ready';
  await check(apiUrl+'/health/ready',ready);abort.signal.throwIfAborted();
  const admin=track(fork(join(root,'scripts','dev-admin.mjs'),[],{cwd:root,windowsHide:true,
    env:{...publicEnv,RACCOON_DEV_API_PORT:String(port)},stdio:['ignore','inherit','inherit','ipc']}),'Admin');
  await waitForReady(admin,'raccoon-admin-ready');
  const adminUrl='http://127.0.0.1:5173';
  await check(adminUrl+'/health/ready',ready);
  await check(adminUrl+'/',async response=>response.headers.get('content-type')?.includes('text/html')===true);
  abort.signal.throwIfAborted();
  console.log(`API 已就绪：${apiUrl}；Admin：${adminUrl}`);

  const monitored=[api.done.then(result=>{throw failure(result);}),admin.done.then(result=>{throw failure(result);})];
  if(!skipDesktop){
    const ui=track(spawn(desktop,smoke?['--dev-supervised','--smoke-test']:['--dev-supervised'],
      {cwd:root,env:{...publicEnv,RACCOON_API_ORIGIN:apiUrl},stdio:['pipe','ignore','ignore'],windowsHide:smoke}),'桌面');
    const smokeTimeout=smoke?[delay(35_000,undefined,{ref:false}).then(()=>{throw new Error('桌面自检超时');})]:[];
    await Promise.race([successful(ui),...monitored,...smokeTimeout]);
    if(smoke)console.log('开发环境自检通过：API、Admin 代理、桌面窗口隐私与 Agent 断连恢复。');
  }else await Promise.race(monitored);
}catch(error){
  if(!shuttingDown){console.error(error instanceof Error?error.message:'开发环境启动失败');process.exitCode=1;}
}finally{
  await stopAll();
  process.removeListener('SIGINT',signal);
  process.removeListener('SIGTERM',signal);
}
