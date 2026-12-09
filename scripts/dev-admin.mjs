import {createServer} from 'vite';

let admin;
let stopping=false;
async function stop(){
  if(stopping)return;stopping=true;
  try{await admin?.close();}
  finally{if(process.connected)process.disconnect();}
}
process.once('disconnect',()=>void stop());
process.once('SIGINT',()=>void stop());
process.once('SIGTERM',()=>void stop());

try{
  admin=await createServer({root:'admin-web',configFile:'admin-web/vite.config.ts'});
  await admin.listen();
  if(!process.connected)await admin.close();
  else process.send({type:'raccoon-admin-ready'});
}catch{
  process.exitCode=1;
  process.stderr.write('无法启动 Admin 开发服务，请检查本地 5173 端口和 Vite 配置。\n');
  await stop();
}
