import type {FastifyInstance,FastifyReply,FastifyRequest} from 'fastify';
import {DomainError} from '../../contracts/errors.js';
import type {LibraryAction,MutationInput} from '../../contracts/knowledge-lifecycle.js';
import type {AuthService} from '../authz/auth-service.js';
import type {KnowledgeLifecycle} from './lifecycle.js';

const id={type:'string',format:'uuid'};
const params=(properties:object)=>({type:'object',additionalProperties:false,required:Object.keys(properties),properties});
const body=params({commandId:id,expectedVersion:{type:'string',pattern:'^[1-9][0-9]{0,19}$'}});
export function registerKnowledgeLifecycle(app:FastifyInstance,auth:AuthService,lifecycle:KnowledgeLifecycle){
  const principal=(r:FastifyRequest)=>{
    const token=/^Bearer ([A-Za-z0-9_-]{32,128})$/.exec(r.headers.authorization??'')?.[1];
    if(!token)throw new DomainError('UNAUTHENTICATED','请先登录',401);
    return auth.authenticate(token);
  };
  const error=(r:FastifyReply,e:unknown)=>e instanceof DomainError?r.code(e.statusCode).send({code:e.code,message:e.message}):
    r.code(503).send({code:'KNOWLEDGE_LIFECYCLE_UNAVAILABLE',message:'知识库管理暂不可用'});
  app.get('/v1/knowledge/manage/libraries',async(r,reply)=>{
    try{return {libraries:await lifecycle.libraries(await principal(r))};}catch(e){return error(reply,e);}
  });
  app.post<{Params:{kbId:string;action:LibraryAction};Body:MutationInput}>('/v1/knowledge/libraries/:kbId/lifecycle/:action',
    {schema:{params:params({kbId:id,action:{type:'string',enum:['disable','resume','delete']}}),body}},async(r,reply)=>{
      try{return await lifecycle.mutate(await principal(r),'LIBRARY',r.params.kbId,r.params.action,r.body);}catch(e){return error(reply,e);}
    });
  app.post<{Params:{documentId:string};Body:MutationInput}>('/v1/knowledge/documents/:documentId/lifecycle/delete',
    {schema:{params:params({documentId:id}),body}},async(r,reply)=>{
      try{return await lifecycle.mutate(await principal(r),'DOCUMENT',r.params.documentId,'delete',r.body);}catch(e){return error(reply,e);}
    });
  app.get<{Querystring:{kbId?:string}}>('/v1/knowledge/cleanup',{
    schema:{querystring:{type:'object',additionalProperties:false,properties:{kbId:id}}}
  },async(r,reply)=>{
    try{return {jobs:await lifecycle.cleanup(await principal(r),r.query.kbId)};}catch(e){return error(reply,e);}
  });
  app.post<{Params:{cleanupId:string}}>('/v1/knowledge/cleanup/:cleanupId/retry',{schema:{params:params({cleanupId:id})}},async(r,reply)=>{
    try{return await lifecycle.retry(await principal(r),r.params.cleanupId);}catch(e){return error(reply,e);}
  });
}
