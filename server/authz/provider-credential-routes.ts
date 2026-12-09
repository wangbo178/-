import type {FastifyInstance,FastifyReply} from 'fastify';
import {DomainError} from '../../contracts/errors.js';
import {credentialKeys,providerCredentialValue,type CredentialKey} from '../../contracts/provider-credentials.js';
import type {ProviderCredentials} from '../data/provider-credentials.js';
import {adminPrincipal} from './admin-guard.js';

const id={type:'string',format:'uuid'};
const release={expectedReleaseId:id};
const shape=(properties:object)=>({type:'object',additionalProperties:false,required:Object.keys(properties),properties});
const configKey={type:'string',enum:credentialKeys};
const base='/v1/admin/credentials';
const safely=(reply:FastifyReply,e:unknown)=>e instanceof DomainError?reply.code(e.statusCode).send({code:e.code,message:e.message}):
  reply.code(503).send({code:'CREDENTIAL_UNAVAILABLE',message:'凭据管理暂不可用'});
type Stage={key:CredentialKey;candidateId:string;expectedReleaseId:string;value:string};
type Command={candidateId:string;expectedReleaseId:string};
type Revoke={key:CredentialKey;id:string;version:number;expectedReleaseId:string;confirmActive:boolean};

export function registerProviderCredentials(app:FastifyInstance,service:ProviderCredentials){
  app.get(base,{config:{adminCapability:'credentials'}},async(_,reply)=>{
    try{return await service.status();}catch(e){return safely(reply,e);}
  });
  app.post<{Body:Stage}>(base+'/candidates',{
    bodyLimit:4096,config:{adminCapability:'credentialReplace'},
    schema:{body:shape({key:configKey,candidateId:id,...release,value:{type:'string',pattern:providerCredentialValue.source}})}
  },async(req,reply)=>{
    const {key,candidateId,expectedReleaseId}=req.body;
    const bytes=Buffer.from(req.body.value,'utf8');req.body.value='';
    try{return reply.code(201).send(await service.stage(adminPrincipal(req).userId,key,candidateId,expectedReleaseId,bytes));}
    catch(e){return safely(reply,e);}finally{bytes.fill(0);}
  });
  app.post<{Body:Command}>(base+'/test',{
    bodyLimit:2048,config:{adminCapability:'credentialTest'},schema:{body:shape({candidateId:id,...release})}
  },async(req,reply)=>{
    try{return await service.test(adminPrincipal(req).userId,req.body.candidateId,req.body.expectedReleaseId);}catch(e){return safely(reply,e);}
  });
  app.post<{Body:Command}>(base+'/activate',{
    bodyLimit:2048,config:{adminCapability:'credentialActivate'},schema:{body:shape({candidateId:id,...release})}
  },async(req,reply)=>{
    try{return await service.activate(adminPrincipal(req).userId,req.body.candidateId,req.body.expectedReleaseId);}catch(e){return safely(reply,e);}
  });
  app.post<{Body:Revoke}>(base+'/revoke',{
    bodyLimit:2048,config:{adminCapability:'credentialRevoke'},
    schema:{body:shape({key:configKey,id,version:{type:'integer',minimum:1,maximum:2147483647},...release,confirmActive:{type:'boolean'}})}
  },async(req,reply)=>{
    const {key,id,version,expectedReleaseId,confirmActive}=req.body;
    try{return await service.revoke(adminPrincipal(req).userId,key,id,version,expectedReleaseId,confirmActive);}catch(e){return safely(reply,e);}
  });
}
