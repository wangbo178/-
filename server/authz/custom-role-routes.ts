import type {FastifyInstance,FastifyReply} from 'fastify';
import {DomainError} from '../../contracts/errors.js';
import {uint64Pattern} from '../../contracts/meeting-events.js';
import type {CustomRoles,RoleBinding,RoleDraft,RoleUpdate} from './custom-roles.js';
import {adminPrincipal} from './admin-guard.js';

const id={type:'string',format:'uuid'};
const epoch={type:'string',pattern:uint64Pattern};
const name={type:'string',minLength:1,maxLength:100};
const shape=(properties:object,required=Object.keys(properties))=>({type:'object',additionalProperties:false,required,properties});
const grants={type:'array',minItems:1,maxItems:24,items:shape({
  permissionCode:{type:'string',minLength:1,maxLength:128},scope:{type:'string',enum:['SYSTEM','TENANT','SELF','ASSIGNED_KBS']},
  kbIds:{type:'array',minItems:1,maxItems:20,uniqueItems:true,items:id}
},['permissionCode','scope'])};
export function registerCustomRoles(app:FastifyInstance,roles:CustomRoles){
  const config={adminCapability:'access'} as const;
  const error=(reply:FastifyReply,e:unknown)=>e instanceof DomainError?reply.code(e.statusCode).send({code:e.code,message:e.message}):
    reply.code(503).send({code:'ROLE_UNAVAILABLE',message:'角色服务暂不可用'});
  const base='/v1/admin/roles',params=shape({roleId:id});
  app.get(base,{config},async(r,reply)=>{
    try{return {roles:await roles.list(adminPrincipal(r)),timedBindings:roles.timedBindings};}catch(e){return error(reply,e);}
  });
  app.post<{Body:RoleDraft}>(base,{config,schema:{body:shape({name,scope:{type:'string',enum:['SYSTEM','TENANT']},grants})}},async(r,reply)=>{
    try{return reply.code(201).send(await roles.create(adminPrincipal(r),r.body));}catch(e){return error(reply,e);}
  });
  app.get<{Params:{roleId:string}}>(base+'/:roleId',{config,schema:{params}},async(r,reply)=>{
    try{return await roles.detail(adminPrincipal(r),r.params.roleId);}catch(e){return error(reply,e);}
  });
  app.put<{Params:{roleId:string};Body:RoleUpdate}>(base+'/:roleId',{config,schema:{params,body:shape({name,rowVersion:epoch,grants})}},async(r,reply)=>{
    try{return await roles.update(adminPrincipal(r),r.params.roleId,r.body);}catch(e){return error(reply,e);}
  });
  app.delete<{Params:{roleId:string};Querystring:{rowVersion:string}}>(base+'/:roleId',
    {config,schema:{params,querystring:shape({rowVersion:epoch})}},async(r,reply)=>{
      try{await roles.remove(adminPrincipal(r),r.params.roleId,r.query.rowVersion);return reply.code(204).send();}
      catch(e){return error(reply,e);}
    });
  app.get<{Params:{userId:string}}>('/v1/admin/users/:userId/roles',{config,schema:{params:shape({userId:id})}},async(r,reply)=>{
    try{return {roles:await roles.boundRoles(adminPrincipal(r),r.params.userId)};}catch(e){return error(reply,e);}
  });
  app.put<{Params:{userId:string;roleId:string};Body:RoleBinding}>('/v1/admin/users/:userId/roles/:roleId',
    {config,schema:{params:shape({userId:id,roleId:id}),body:shape({roleVersion:epoch,authzEpoch:epoch,bound:{type:'boolean'},
      expiresAt:{type:['string','null'],format:'date-time'}},['roleVersion','authzEpoch','bound'])}},async(r,reply)=>{
      try{return await roles.bind(adminPrincipal(r),r.params.userId,r.params.roleId,r.body);}catch(e){return error(reply,e);}
    });
}
