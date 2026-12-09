import type {FastifyInstance,FastifyReply,FastifyRequest} from 'fastify';
import type {AuthService} from '../authz/auth-service.js';
import type {KnowledgeIndex} from './index-jobs.js';
import {DomainError} from '../../contracts/errors.js';
import type {IndexRequest} from '../../contracts/knowledge-index.js';

const uuid={type:'string',format:'uuid'};
const param=(s:string)=>({type:'object',required:[s],properties:{[s]:uuid}});
const body={type:'object',additionalProperties:false,required:['commandId','versionId','expectedVersion','normalizedHash','approved'],
  properties:{commandId:uuid,versionId:uuid,expectedVersion:{type:'integer',minimum:1,maximum:2147483647},
    normalizedHash:{type:'string',pattern:'^[a-f0-9]{64}$'},approved:{const:true}}};
export function registerKnowledgeIndex(app:FastifyInstance,auth:AuthService,index:KnowledgeIndex){
  const principal=(request:FastifyRequest)=>{
    const bearer=/^Bearer ([A-Za-z0-9_-]{32,128})$/.exec(request.headers.authorization??'')?.[1];
    if(!bearer)throw new DomainError('UNAUTHENTICATED','请先登录',401);
    return auth.authenticate(bearer);
  };
  const decline=(reply:FastifyReply,error:unknown)=>error instanceof DomainError
    ?reply.code(error.statusCode).send({code:error.code,message:error.message})
    :reply.code(503).send({code:'INDEX_UNAVAILABLE',message:'索引服务暂不可用'});
  for(const action of ['publish','retry-index'] as const)
    app.post<{Params:{documentId:string};Body:IndexRequest}>('/v1/knowledge/documents/:documentId(^[0-9a-f-]{36})::'+action,
      {schema:{params:param('documentId'),body}},async(request,reply)=>{
        try{return reply.code(202).send(await index.publish(await principal(request),request.params.documentId,request.body,action==='retry-index'));}
        catch(error){return decline(reply,error);}
      });
  app.get<{Params:{versionId:string}}>('/v1/knowledge/versions/:versionId/index',{schema:{params:param('versionId')}},
    async(request,reply)=>{
      try{return await index.status(await principal(request),request.params.versionId);}
      catch(error){return decline(reply,error);}
    });
}
