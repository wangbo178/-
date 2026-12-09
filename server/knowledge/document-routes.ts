import type {FastifyInstance,FastifyReply,FastifyRequest} from 'fastify';
import {DomainError} from '../../contracts/errors.js';
import type {AuthService} from '../authz/auth-service.js';
import type {KnowledgeDocuments} from './documents.js';

const id={type:'string',format:'uuid'};
const params=(key:string)=>({type:'object',required:[key],properties:{[key]:id}});
const properties={kbId:id,fileId:id,commandId:id,title:{type:'string',minLength:1,maxLength:200}};
const fields=Object.keys(properties);
type Input={kbId:string;fileId:string;commandId:string;title:string};
export function registerKnowledgeDocuments(app:FastifyInstance,auth:AuthService,documents:KnowledgeDocuments){
  const principal=(r:FastifyRequest)=>{
    const token=/^Bearer ([A-Za-z0-9_-]{32,128})$/.exec(r.headers.authorization??'')?.[1];
    if(!token)throw new DomainError('UNAUTHENTICATED','请先登录',401);
    return auth.authenticate(token);
  };
  const error=(r:FastifyReply,e:unknown)=>e instanceof DomainError
    ?r.code(e.statusCode).send({code:e.code,message:e.message})
    :r.code(503).send({code:'DOCUMENT_UNAVAILABLE',message:'文档服务暂不可用'});
  app.post<{Body:Input}>('/v1/knowledge/documents',{schema:{body:{type:'object',additionalProperties:false,required:fields,properties}}},
    async(r,reply)=>{
      try{return await documents.create(await principal(r),r.body);}
      catch(e){return error(reply,e);}
    });
  app.post<{Params:{documentId:string};Body:Input&{expectedVersion:number}}>('/v1/knowledge/documents/:documentId/versions',{
    schema:{params:params('documentId'),body:{type:'object',additionalProperties:false,required:[...fields,'expectedVersion'],
      properties:{...properties,expectedVersion:{type:'integer',minimum:1,maximum:2147483646}}}}
  },async(r,reply)=>{
    try{return await documents.create(await principal(r),r.body,{documentId:r.params.documentId,expectedVersion:r.body.expectedVersion});}
    catch(e){return error(reply,e);}
  });
  app.get<{Params:{kbId:string}}>('/v1/knowledge/libraries/:kbId/documents',{schema:{params:params('kbId')}},async(r,reply)=>{
    try{return {documents:await documents.list(await principal(r),r.params.kbId)};}
    catch(e){return error(reply,e);}
  });
  app.get<{Params:{versionId:string};Querystring:{after?:number}}>('/v1/knowledge/versions/:versionId/preview',{
    schema:{params:params('versionId'),querystring:{type:'object',additionalProperties:false,properties:{
      after:{type:'integer',minimum:0,maximum:4000}}}}
  },async(r,reply)=>{
    try{return await documents.preview(await principal(r),r.params.versionId,r.query.after??0);}
    catch(e){return error(reply,e);}
  });
}
