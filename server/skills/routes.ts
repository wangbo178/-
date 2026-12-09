import type {FastifyInstance,FastifyReply} from 'fastify';
import {DomainError} from '../../contracts/errors.js';
import {maxSkillArchiveBytes,skillHashPattern,skillIdPattern,skillVersionPattern} from '../../contracts/skill-packages.js';
import {uint64Pattern} from '../../contracts/meeting-events.js';
import {adminPrincipal} from '../authz/admin-guard.js';
import type {AuthService} from '../authz/auth-service.js';
import type {SkillPackages} from './packages.js';

const admin='/v1/admin/skills';
const skill={type:'object',additionalProperties:false,required:['id'],properties:{id:{type:'string',pattern:skillIdPattern}}};
const fail=(reply:FastifyReply,e:unknown)=>e instanceof DomainError?reply.code(e.statusCode).send({code:e.code,message:e.message}):
  reply.code(503).send({code:'SKILL_UNAVAILABLE',message:'Skill 暂不可用'});
const bearer=(header:string|undefined)=>{
  const token=/^Bearer ([A-Za-z0-9_-]{32,128})$/.exec(header??'')?.[1];
  if(!token)throw new DomainError('UNAUTHENTICATED','请先登录',401);
  return token;
};

export function registerSkillPackages(app:FastifyInstance,auth:AuthService,service:SkillPackages){
  app.addContentTypeParser('application/zip',{parseAs:'buffer',bodyLimit:maxSkillArchiveBytes},(_req,body,done)=>done(null,body));
  const shutdown=new AbortController();app.addHook('preClose',async()=>shutdown.abort());
  let importing=0;
  app.get(admin,{config:{adminCapability:'skills'}},async(req,reply)=>{
    try{return await service.adminList(adminPrincipal(req));}catch(e){return fail(reply,e);}
  });
  app.get<{Params:{id:string}}>(admin+'/:id',{config:{adminCapability:'skills'},schema:{params:skill}},async(req,reply)=>{
    try{return await service.adminVersions(adminPrincipal(req),req.params.id);}catch(e){return fail(reply,e);}
  });
  app.post<{Body:Buffer}>(admin+'/import',{config:{adminCapability:'skillsWrite'},bodyLimit:maxSkillArchiveBytes},async(req,reply)=>{
    if(!Buffer.isBuffer(req.body))return fail(reply,new DomainError('SKILL_ARCHIVE_INVALID','请上传 ZIP 包',415));
    if(importing>=2){req.body.fill(0);return fail(reply,new DomainError('SKILL_IMPORT_BUSY','同时导入的请求过多，请稍后再试',429));}
    importing++;
    const work=new AbortController(),stop=()=>work.abort();req.raw.on('aborted',stop);reply.raw.on('close',stop);
    try{return await service.import(adminPrincipal(req),req.body,AbortSignal.any([work.signal,shutdown.signal]));}
    catch(e){return fail(reply,e);}finally{importing--;req.raw.off('aborted',stop);reply.raw.off('close',stop);req.body.fill(0);}
  });
  type Activation={version:string|null;expectedRevision:string;tenantIds:string[];packageSha256?:string};
  app.put<{Params:{id:string};Body:Activation}>(admin+'/:id/activation',{config:{adminCapability:'skillsWrite'},bodyLimit:4096,
    schema:{params:skill,body:{type:'object',additionalProperties:false,required:['version','expectedRevision','tenantIds'],properties:{
      version:{anyOf:[{type:'string',pattern:skillVersionPattern},{type:'null'}]},expectedRevision:{type:'string',pattern:uint64Pattern},
      tenantIds:{type:'array',uniqueItems:true,maxItems:32,items:{type:'string',pattern:'^[A-Za-z0-9_-]{1,64}$'}},
      packageSha256:{type:'string',pattern:skillHashPattern}}}}},async(req,reply)=>{
    const {version,expectedRevision,tenantIds,packageSha256}=req.body;
    try{return await service.activate(adminPrincipal(req),req.params.id,version,expectedRevision,tenantIds,packageSha256);}catch(e){return fail(reply,e);}
  });
  app.get<{Params:{meetingId:string};Querystring:{trigger?:string}}>('/v1/meetings/:meetingId/skills',{
    schema:{params:{type:'object',required:['meetingId'],properties:{meetingId:{type:'string',format:'uuid'}}},
      querystring:{type:'object',properties:{trigger:{type:'string',minLength:1,maxLength:48}},additionalProperties:false}}},async(req,reply)=>{
    try{return await service.list(await auth.authenticate(bearer(req.headers.authorization)),req.params.meetingId,req.query.trigger);}
    catch(e){return fail(reply,e);}
  });
}
