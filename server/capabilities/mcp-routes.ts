import type {FastifyInstance,FastifyReply} from 'fastify';
import {DomainError} from '../../contracts/errors.js';
import {mcpServersSetting,mcpSettings} from '../config/mcp-settings.js';
import {adminPrincipal} from '../authz/admin-guard.js';
import type {ConfigPublisher} from '../data/config-publisher.js';
import type {McpManager} from './mcp-manager.js';

const base='/v1/admin/mcp';
const params={type:'object',additionalProperties:false,required:['id'],properties:{id:{type:'string',pattern:'^[a-z0-9][a-z0-9._-]{0,47}$'}}};
const failure=(reply:FastifyReply,error:unknown)=>error instanceof DomainError?reply.code(error.statusCode).send({code:error.code,message:error.message}):
  reply.code(503).send({code:'MCP_UNAVAILABLE',message:'远程工具管理暂不可用'});

export function registerMcpAdmin(app:FastifyInstance,mcp:McpManager,publisher:ConfigPublisher){
  const shutdown=new AbortController();app.addHook('preClose',async()=>{shutdown.abort();await mcp.close();});
  app.get(base,{config:{adminCapability:'mcp'}},async(_,reply)=>{
    try{return await mcp.list();}catch(error){return failure(reply,error);}
  });
  app.get<{Params:{id:string}}>(base+'/:id/tools',{config:{adminCapability:'mcp'},schema:{params}},async(req,reply)=>{
    try{return await mcp.details(req.params.id);}catch(error){return failure(reply,error);}
  });
  app.put<{Body:{expectedReleaseId:string;settings:object}}>(base,{config:{adminCapability:'mcpWrite'},bodyLimit:64*1024,
    schema:{body:{type:'object',additionalProperties:false,required:['expectedReleaseId','settings'],properties:{
      expectedReleaseId:{type:'string',format:'uuid'},settings:{type:'object',additionalProperties:true}}}}},async(req,reply)=>{
    try{
      const settings={servers:mcpSettings(req.body.settings)};
      return await publisher.publishSystem({[mcpServersSetting]:settings},adminPrincipal(req).userId,req.body.expectedReleaseId);
    }catch(error){return failure(reply,error);}
  });
  app.post<{Params:{id:string}}>(base+'/:id/probe',{config:{adminCapability:'mcp'},schema:{params},bodyLimit:1024},async(req,reply)=>{
    const lifetime=new AbortController(),stop=()=>lifetime.abort();req.raw.on('aborted',stop);reply.raw.on('close',stop);
    try{return await mcp.probe(req.params.id,AbortSignal.any([lifetime.signal,shutdown.signal]));}
    catch(error){return failure(reply,error);}finally{req.raw.off('aborted',stop);reply.raw.off('close',stop);}
  });
  app.post<{Params:{id:string}}>(base+'/:id/retry',{config:{adminCapability:'mcp'},schema:{params},bodyLimit:1024},async(req,reply)=>{
    try{await mcp.retry(req.params.id);return reply.code(204).send();}catch(error){return failure(reply,error);}
  });
}
