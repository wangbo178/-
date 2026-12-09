import type {FastifyInstance,FastifyReply,FastifyRequest} from 'fastify';
import {DomainError} from '../../contracts/errors.js';
import type {AuthService} from '../authz/auth-service.js';
import type {GenerationAction,GenerationStart,KnowledgeGenerations} from './generation-rebuild.js';

const id={type:'string',format:'uuid'};
const shape=(properties:object)=>({type:'object',additionalProperties:false,required:Object.keys(properties),properties});
const startBody={...shape({commandId:id,expectedGeneration:id,releaseId:id,approved:{const:true}}),
  properties:{commandId:id,expectedGeneration:id,releaseId:id,approved:{const:true},mirrorRollback:{type:'boolean'}}};
export function registerKnowledgeGenerations(app:FastifyInstance,auth:AuthService,service:KnowledgeGenerations){
  const principal=(r:FastifyRequest)=>{
    const token=/^Bearer ([A-Za-z0-9_-]{32,128})$/.exec(r.headers.authorization??'')?.[1];
    if(!token)throw new DomainError('UNAUTHENTICATED','请先登录',401);
    return auth.authenticate(token);
  };
  const failure=(reply:FastifyReply,e:unknown)=>e instanceof DomainError?reply.code(e.statusCode).send({code:e.code,message:e.message}):
    reply.code(503).send({code:'KNOWLEDGE_GENERATION_UNAVAILABLE',message:'整库索引服务暂不可用'});
  const base='/v1/knowledge/libraries/:kbId/generations',params=shape({kbId:id});
  app.get<{Params:{kbId:string}}>(base,{schema:{params}},async(r,reply)=>{
    try{return await service.status(await principal(r),r.params.kbId);}catch(e){return failure(reply,e);}
  });
  app.post<{Params:{kbId:string};Body:GenerationStart}>(base,{schema:{params,body:startBody}},
    async(r,reply)=>{
      try{return reply.code(202).send(await service.start(await principal(r),r.params.kbId,r.body));}catch(e){return failure(reply,e);}
    });
  app.post<{Params:{kbId:string;generation:string;action:GenerationAction}}>(base+'/:generation/:action',
    {schema:{params:shape({kbId:id,generation:id,action:{type:'string',enum:['activate','rollback','cancel','retry']}})}},async(r,reply)=>{
      try{return await service.action(await principal(r),r.params.kbId,r.params.generation,r.params.action);}catch(e){return failure(reply,e);}
    });
}
