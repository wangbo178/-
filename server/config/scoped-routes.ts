import type {FastifyInstance,FastifyReply,FastifyRequest} from 'fastify';
import {DomainError} from '../../contracts/errors.js';
import type {ConfigVersions} from '../../contracts/scoped-config.js';
import type {AuthService} from '../authz/auth-service.js';
import {adminPrincipal} from '../authz/admin-guard.js';
import type {Principal} from '../authz/permissions.js';
import type {ScopedActor,ScopedConfig} from '../data/scoped-config.js';

const object=(properties:Record<string,unknown>,required=Object.keys(properties))=>({type:'object',properties,required,additionalProperties:false});
const uuid={type:'string',format:'uuid'},nullable={anyOf:[uuid,{type:'null'}]};
const expected=object({system:uuid,tenant:nullable,user:nullable});
const draft=object({values:{type:'object',maxProperties:4},expected});
const restore=object({sourceReleaseId:uuid,expected});
const tenantParam=object({tenantId:{type:'string',pattern:'^[A-Za-z0-9_-]{1,64}$'}});
const queries=object({});
type Draft={values:unknown;expected:ConfigVersions};
type Restore={sourceReleaseId:string;expected:ConfigVersions};

export function registerScopedConfig(app:FastifyInstance,auth:AuthService,store:ScopedConfig){
  const identify=async(r:FastifyRequest):Promise<ScopedActor>=>{
    const token=/^Bearer ([A-Za-z0-9_-]{32,128})$/.exec(r.headers.authorization??'')?.[1];
    if(!token)throw new DomainError('UNAUTHENTICATED','请先登录',401);
    const {sessionId,principal}=await auth.authenticateWithSession(token);return {...principal,sessionId};
  };
  const principal=(r:FastifyRequest,admin:boolean)=>admin?adminPrincipal(r):identify(r);
  const handle=async(reply:FastifyReply,fn:()=>Promise<unknown>)=>{
    try{return await fn();}
    catch(e){if(e instanceof DomainError)return reply.code(e.statusCode).send({code:e.code,message:e.message});
      return reply.code(503).send({code:'SCOPED_CONFIG_UNAVAILABLE',message:'配置暂不可用，请稍后重试'});}
  };
  app.get('/v1/config/bootstrap',{schema:{querystring:queries}},(r,reply)=>handle(reply,async()=>{
    const view=await store.read(await principal(r,false),'user');return {versions:view.versions,values:view.effective};
  }));
  for(const route of [{scope:'user',base:'/v1/config/user'},{scope:'tenant',base:'/v1/config/tenant'},
    {scope:'tenant',base:'/v1/admin/config/tenants/:tenantId',admin:true}] as const){
    const {scope,base}=route,admin='admin' in route;
    type Params={tenantId?:string};
    const schemas=admin?{params:tenantParam,querystring:queries}:{querystring:queries};
    const config=(write:boolean)=>admin?{adminCapability:write?'configWrite' as const:'config' as const}:{};
    const withActor=(r:FastifyRequest,reply:FastifyReply,fn:(p:Principal)=>Promise<unknown>)=>handle(reply,async()=>fn(await principal(r,admin)));
    const withWriter=(r:FastifyRequest,reply:FastifyReply,fn:(p:ScopedActor)=>Promise<unknown>)=>handle(reply,async()=>fn(await identify(r)));
    app.get<{Params:Params}>(base,{schema:schemas,config:config(false)},(r,reply)=>withActor(r,reply,p=>store.read(p,scope,r.params?.tenantId)));
    app.get<{Params:Params}>(base+'/releases',{schema:schemas,config:config(false)},(r,reply)=>withActor(r,reply,p=>store.history(p,scope,r.params?.tenantId)));
    for(const action of ['preview','publish'] as const){
      app.post<{Params:Params;Body:Draft}>(base+'/'+action,{schema:{...schemas,body:draft},config:config(true)},
        (r,reply)=>withWriter(r,reply,p=>store[action](p,scope,r.body,r.params?.tenantId)));
    }
    app.post<{Params:Params;Body:Restore}>(base+'/restore',{schema:{...schemas,body:restore},config:config(true)},
      (r,reply)=>withWriter(r,reply,p=>store.restore(p,scope,r.body.sourceReleaseId,r.body.expected,r.params?.tenantId)));
  }
}
