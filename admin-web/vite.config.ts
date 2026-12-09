import {defineConfig} from 'vite';

const apiPort=Number(process.env.RACCOON_DEV_API_PORT??3210);
if(!Number.isInteger(apiPort)||apiPort<1||apiPort>65535)throw new Error('Invalid local API port');
const target=`http://127.0.0.1:${apiPort}`;
export default defineConfig({server:{host:'127.0.0.1',port:5173,strictPort:true,
  proxy:{'/v1':{target,changeOrigin:false},'/health':{target,changeOrigin:false}}}});
