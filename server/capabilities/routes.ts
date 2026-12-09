import type {FastifyInstance,FastifyReply} from 'fastify';
import {DomainError} from '../../contracts/errors.js';
import type {CapabilityProposal} from '../../contracts/capabilities.js';
import {uint64Pattern} from '../../contracts/meeting-events.js';
import type {CapabilityExecutions} from './executions.js';

const id={type:'string',format:'uuid'};
const shape=(properties:object)=>({type:'object',additionalProperties:false,required:Object.keys(properties),properties});
const base='/v1/meetings/:meetingId/tool-executions';
const token=(bearer:string|undefined)=>{
  const token=/^Bearer ([A-Za-z0-9_-]{32,128})$/.exec(bearer??'')?.[1];
  if(!token)throw new DomainError('UNAUTHENTICATED','请先登录',401);
  return token;
};
const fail=(reply:FastifyReply,error:unknown)=>error instanceof DomainError?
  reply.code(error.statusCode).send({code:error.code,message:error.message}):
  reply.code(503).send({code:'CAPABILITY_UNAVAILABLE',message:'工具操作暂不可用'});

export function registerCapabilityExecutions(app:FastifyInstance,service:CapabilityExecutions){
  const onlyMeeting=shape({meetingId:id}),params=shape({meetingId:id,executionId:id});
  const shutdown=new AbortController();
  app.addHook('preClose',async()=>shutdown.abort());
  app.get<{Params:{meetingId:string}}>('/v1/meetings/:meetingId/remote-tools',{schema:{params:onlyMeeting}},async(req,reply)=>{
    try{return await service.tools(token(req.headers.authorization),req.params.meetingId);}
    catch(error){return fail(reply,error);}
  });
  app.post<{Params:{meetingId:string};Body:CapabilityProposal}>(base,{bodyLimit:70*1024,
    schema:{params:onlyMeeting,body:shape({executionId:id,taskId:id,ownerId:id,epoch:{type:'string',pattern:uint64Pattern},
      name:{type:'string',minLength:1,maxLength:160},input:{type:'object',additionalProperties:true}})}},async(req,reply)=>{
    try{return await service.propose(token(req.headers.authorization),req.params.meetingId,req.body);}
    catch(error){return fail(reply,error);}
  });
  type P={meetingId:string;executionId:string};
  app.get<{Params:{meetingId:string}}>(base,{schema:{params:onlyMeeting}},async(req,reply)=>{
    try{return await service.list(token(req.headers.authorization),req.params.meetingId);}
    catch(error){return fail(reply,error);}
  });
  app.get<{Params:P}>(base+'/:executionId',{schema:{params}},async(req,reply)=>{
    try{return await service.get(token(req.headers.authorization),req.params.meetingId,req.params.executionId);}
    catch(error){return fail(reply,error);}
  });
  app.post<{Params:P;Body:{digest:string;approved:boolean}}>(base+'/:executionId/decision',{preValidation:async(req)=>{
    if(typeof req.body?.approved!=='boolean')throw new DomainError('CAPABILITY_COMMAND_INVALID','请选择批准或拒绝');
  },schema:{params,
    body:shape({digest:{type:'string',pattern:'^[a-f0-9]{64}$'},approved:{type:'boolean'}})}},async(req,reply)=>{
    try{return await service.decide(token(req.headers.authorization),req.params.meetingId,req.params.executionId,req.body.digest,req.body.approved);}
    catch(error){return fail(reply,error);}
  });
  for(const action of ['dispatch','cancel','reconcile'] as const)app.post<{Params:P}>(base+'/:executionId/'+action,
    {schema:{params},bodyLimit:1024},async(req,reply)=>{
      const lifetime=new AbortController(),stop=()=>lifetime.abort();
      req.raw.on('aborted',stop);reply.raw.on('close',stop);
      try{return await service[action](token(req.headers.authorization),req.params.meetingId,req.params.executionId,
        AbortSignal.any([lifetime.signal,shutdown.signal]));}
      catch(error){return fail(reply,error);}
      finally{req.raw.off('aborted',stop);reply.raw.off('close',stop);}
    });
}
