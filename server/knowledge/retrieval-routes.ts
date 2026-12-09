import type {FastifyInstance,FastifyReply,FastifyRequest} from 'fastify';
import {DomainError} from '../../contracts/errors.js';
import type {RetrievalRequest} from '../../contracts/knowledge-retrieval.js';
import type {AuthService} from '../authz/auth-service.js';
import type {KnowledgeRetrieval} from './retrieval.js';

export function registerKnowledgeRetrieval(app:FastifyInstance,auth:AuthService,retrieval:KnowledgeRetrieval){
  const authorized=(r:FastifyRequest)=>{
    const token=/^Bearer ([A-Za-z0-9_-]{32,128})$/.exec(r.headers.authorization??'')?.[1];
    if(!token)throw new DomainError('UNAUTHENTICATED','请先登录',401);
    return auth.authenticate(token);
  };
  const fail=(reply:FastifyReply,e:unknown)=>e instanceof DomainError
    ?reply.code(e.statusCode).send({code:e.code,message:e.message})
    :reply.code(503).send({code:'RETRIEVAL_UNAVAILABLE',message:'知识库检索暂不可用'});
  app.get('/v1/retrieval/libraries',async(r,reply)=>{
    try{return {libraries:(await retrieval.libraries(await authorized(r))).map(k=>({kbId:k.kbId,name:k.name}))};}
    catch(error){return fail(reply,error);}
  });
  app.post<{Body:RetrievalRequest}>('/v1/retrieval/search',{schema:{body:{type:'object',required:['query','kbIds'],
    additionalProperties:false,properties:{query:{type:'string',minLength:1,maxLength:400},
      kbIds:{type:'array',maxItems:20,uniqueItems:true,items:{type:'string',format:'uuid'}},semantic:{type:'boolean'}}}}},
  async(r,reply)=>{
    const request=new AbortController(),stop=()=>request.abort();
    reply.raw.once('close',stop);
    try{return await retrieval.search(await authorized(r),r.body,request.signal,()=>authorized(r));}
    catch(error){if(!reply.raw.destroyed)return fail(reply,error);}
    finally{reply.raw.off('close',stop);}
  });
  app.post<{Body:{evidenceToken:string}}>('/v1/retrieval/evidence',{schema:{body:{type:'object',required:['evidenceToken'],
    additionalProperties:false,properties:{evidenceToken:{type:'string',minLength:1,maxLength:2300}}}}},
  async(r,reply)=>{
    try{return await retrieval.resolve(await authorized(r),r.body.evidenceToken);}
    catch(error){return fail(reply,error);}
  });
}
