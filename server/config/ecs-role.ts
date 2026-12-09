import {request as httpRequest} from 'node:http';
import {DomainError} from '../../contracts/errors.js';

export type EcsCredentials={accessKeyId:string;accessKeySecret:string;stsToken:string;expires:number};
export type MetadataRequest=(path:string,method:'GET'|'PUT',headers:Record<string,string>,max:number,signal:AbortSignal)=>Promise<string>;
const unavailable=()=>new DomainError('ECS_ROLE_UNAVAILABLE','运行角色临时凭据不可用',503);
export const ecsRoleName=(arn:unknown)=>typeof arn==='string'?/^acs:ram::\d{8,24}:role\/([a-zA-Z0-9-]{1,64})(?![\s\S])/.exec(arn)?.[1]:undefined;

const directMetadata:MetadataRequest=(path,method,headers,max,signal)=>new Promise((resolve,reject)=>{
  const req=httpRequest({host:'100.100.100.200',port:80,path:'/latest/'+path,method,headers,signal,agent:false},response=>{
    response.on('error',reject);
    if(response.statusCode!==200){response.destroy();reject(unavailable());return;}
    let size=0;const chunks:Buffer[]=[];
    response.on('data',(chunk:Buffer)=>{
      size+=chunk.length;
      if(size>max){response.destroy();reject(unavailable());}else chunks.push(chunk);
    });
    response.once('end',()=>resolve(Buffer.concat(chunks).toString('utf8')));
  });
  req.on('error',reject);req.end();
});

export function ecsRoleCredentials(metadata:MetadataRequest=directMetadata){
  let current:{role:string;value:EcsCredentials}|undefined,pending:Promise<EcsCredentials>|undefined,pendingRole:string|undefined;
  const part=(v:unknown,min:number):v is string=>typeof v==='string'&&v.length>=min&&v.length<=4096&&/^[!-~]+(?![\s\S])/.test(v);
  return async(role:string)=>{
    if(!/^[a-zA-Z0-9-]{1,64}(?![\s\S])/.test(role))throw unavailable();
    if(current?.role===role&&current.value.expires>Date.now()+120_000)return current.value;
    if(pending){if(pendingRole===role)return pending;throw unavailable();}
    pendingRole=role;
    pending=(async()=>{
      const signal=AbortSignal.timeout(4500);
      const token=await metadata('api/token','PUT',{'X-aliyun-ecs-metadata-token-ttl-seconds':'60'},2048,signal);
      if(!part(token,10)||token.length>2048)throw unavailable();
      const v=JSON.parse(await metadata('meta-data/ram/security-credentials/'+encodeURIComponent(role),'GET',
        {'X-aliyun-ecs-metadata-token':token},8192,signal));
      const expires=typeof v?.Expiration==='string'?Date.parse(v.Expiration):0;
      if(v?.Code!=='Success'||!part(v.AccessKeyId,6)||!part(v.AccessKeySecret,6)||!part(v.SecurityToken,6)||
        !Number.isFinite(expires)||expires<Date.now()+120_000)throw unavailable();
      const value={accessKeyId:v.AccessKeyId,accessKeySecret:v.AccessKeySecret,stsToken:v.SecurityToken,expires};
      current={role,value};return value;
    })();
    try{return await pending;}catch{throw unavailable();}
    finally{pending=undefined;pendingRole=undefined;}
  };
}
