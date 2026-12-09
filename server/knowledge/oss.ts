import {createHash} from 'node:crypto';
import {Readable} from 'node:stream';
import OSS from 'ali-oss';
import {DomainError} from '../../contracts/errors.js';
import type {KnowledgeObjects} from './object-store.js';
import type {UploadedPart} from '../../contracts/knowledge-files.js';
import {ecsRoleCredentials,ecsRoleName,type MetadataRequest} from '../config/ecs-role.js';

type Values=Readonly<Record<string,unknown>>;
const unavailable=()=>new DomainError('KNOWLEDGE_STORAGE_UNAVAILABLE','知识库 OSS 暂不可用',503);
function profile(values:Values){
  const region=values['oss.region'],bucket=values['oss.bucket'],endpoint=values['oss.endpoint'],arn=values['oss.runtimeRoleArn'];
  const role=ecsRoleName(arn);
  if(values['oss.runtimeIdentityReady']!==true||values['oss.authMode']!=='ecs-ram-role'||!role||
    typeof region!=='string'||!/^[a-z]{2}-[a-z0-9-]{2,24}$/.test(region)||typeof bucket!=='string'||
    !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket)||typeof endpoint!=='string')throw unavailable();
  const url=URL.parse(endpoint);
  if(!url||url.protocol!=='https:'||url.username||url.password||url.search||url.hash||url.pathname!=='/'||
    ![`oss-${region}.aliyuncs.com`,`oss-${region}-internal.aliyuncs.com`].includes(url.host))throw unavailable();
  return {id:createHash('sha256').update(JSON.stringify([region,bucket])).digest('hex'),
    region:'oss-'+region,bucket,endpoint:url.origin,role};
}
export function ossObjects(values:()=>Promise<Values>,metadata?:MetadataRequest){
  const acquire=ecsRoleCredentials(metadata);
  const credentials=(role:string)=>acquire(role).catch(()=>{throw unavailable();});
  return async():Promise<KnowledgeObjects>=>{
    const p=profile(await values()),c=await credentials(p.role);
    const client=new OSS({region:p.region,bucket:p.bucket,endpoint:p.endpoint,secure:true,authorizationV4:true,
      accessKeyId:c.accessKeyId,accessKeySecret:c.accessKeySecret,stsToken:c.stsToken,timeout:25_000,
      refreshSTSTokenInterval:60_000,refreshSTSToken:()=>credentials(p.role)});
    return new OssObjects(p.id,p.bucket,client);
  };
}

const status=(error:unknown)=>error&&typeof error==='object'&&'status' in error?error.status:undefined;
const headers={'Content-Type':'application/octet-stream','x-oss-server-side-encryption':'AES256'};
class OssObjects implements KnowledgeObjects{
  constructor(readonly id:string,private readonly bucket:string,private readonly client:OSS){}
  async put(key:string,bytes:Buffer){await this.client.put(key,bytes,{mime:'application/octet-stream',headers:{...headers}});}
  async start(key:string){
    const result=await this.client.initMultipartUpload(key,{headers:{...headers}});
    if(!/^[A-Za-z0-9._~+\/-]{1,256}$/.test(result.uploadId))throw unavailable();
    return result.uploadId;
  }
  async putPart(key:string,uploadId:string,part:number,bytes:Buffer){
    const result=await this.client.uploadPart(key,uploadId,part,bytes,0,bytes.length);
    if(!/^"?[0-9A-Fa-f]{32}"?$/.test(result.etag))throw unavailable();
    return result.etag;
  }
  async complete(key:string,uploadId:string,parts:readonly UploadedPart[]){
    await this.client.completeMultipartUpload(key,uploadId,parts.map(p=>({number:p.number,etag:p.etag})));
  }
  async size(key:string){
    try{
      const head=await this.client.head(key);
      const value=Number((head.res.headers as Record<string,unknown>)['content-length']);
      if(!Number.isSafeInteger(value)||value<0)throw unavailable();
      return value;
    }catch(error){if(status(error)===404)return null;throw error;}
  }
  async read(key:string){
    const {stream}=await this.client.getStream(key);
    if(!(stream instanceof Readable))throw unavailable();
    return stream;
  }
  async remove(key:string){
    try{await this.client.delete(key);}
    catch(error){if(status(error)!==404)throw error;}
  }
  async purge(key:string){
    // The SDK exposes history methods that are missing in its current declaration package.
    await purgeOssObject(this.client as unknown as OssHistory,this.bucket,key,()=>this.remove(key));
  }
  async abortUploads(key:string){
    // Use the exact generated key as a prefix and compare equality before aborting.
    // Listing from the start is safe while deleting entries and bounds one attempt.
    for(let i=0;i<4;i++){
      const page=await this.client.listUploads({prefix:key,'max-uploads':50});
      let aborted=0;
      for(const upload of page.uploads){
        if(upload.name!==key)continue;
        try{await this.client.abortMultipartUpload(key,upload.uploadId);}
        catch(error){if(status(error)!==404)throw error;}
        aborted++;
      }
      if(!page.isTruncated)return;
      if(!aborted)throw unavailable();
    }
    throw unavailable();
  }
}

type ObjectVersion={name:string;versionId:string};
type OssHistory={
  getBucketVersioning(bucket:string):Promise<{versionStatus?:string}>;
  getBucketVersions(query:{prefix:string;maxKeys:number}):Promise<{objects:ObjectVersion[];deleteMarker:ObjectVersion[];isTruncated:boolean}>;
  delete(name:string,options:{versionId:string}):Promise<unknown>;
};
export async function purgeOssObject(client:OssHistory,bucket:string,key:string,removeCurrent:()=>Promise<void>){
  const {versionStatus}=await client.getBucketVersioning(bucket);
  if(versionStatus===undefined)return removeCurrent();
  if(versionStatus!=='Enabled'&&versionStatus!=='Suspended')throw unavailable();
  async function page(){
    const {objects,deleteMarker,isTruncated}=await client.getBucketVersions({prefix:key,maxKeys:12});
    const exact=[...objects,...deleteMarker].filter(v=>v.name===key);
    if(exact.some(v=>typeof v.versionId!=='string'||!/^[\x21-\x7e]{1,1024}$/.test(v.versionId))||
      !exact.length&&isTruncated)throw unavailable();
    return [...new Set(exact.map(v=>v.versionId))];
  }
  for(const versionId of await page()){
    try{await client.delete(key,{versionId});}catch(error){if(status(error)!==404)throw error;}
  }
  if((await page()).length)throw unavailable();
}
