import {DomainError} from '../../contracts/errors.js';
import type {PoolConnection,RowDataPacket} from 'mysql2/promise';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import {adminAccess,allowsAdmin,type AdminCapability} from '../../contracts/admin-access.js';
import type {AuthService} from './auth-service.js';
import {authorize,type Principal} from './permissions.js';
import {grantDeadline} from './active-grants.js';

declare module 'fastify'{
  interface FastifyContextConfig{adminCapability?:AdminCapability}
}

const adminRequest=new WeakMap<FastifyRequest,Principal>();
const isAdminRoute=(url:string)=>url==='/v1/admin'||url.startsWith('/v1/admin/');
const validCapability=(key:unknown):key is AdminCapability=>typeof key==='string'&&Object.hasOwn(adminAccess,key);

export function installAdminGuard(app:FastifyInstance,auth:AuthService|undefined){
  app.addHook('onRoute',route=>{
    if(isAdminRoute(route.url)&&!validCapability(route.config?.adminCapability))
      throw new Error(`Admin route requires a permission declaration: ${route.method} ${route.url}`);
  });
  app.addHook('preHandler',async(request,reply)=>{
    if(!isAdminRoute(request.routeOptions.url??''))return;
    const capability=request.routeOptions.config.adminCapability;
    if(!auth||!validCapability(capability))return reply.code(403).send({code:'PERMISSION_DENIED'});
    try{adminRequest.set(request,await authenticateAdmin(auth,request.headers.authorization,capability));}
    catch(error){
      if(error instanceof DomainError)return reply.code(error.statusCode).send({code:error.code,message:error.message});
      return reply.code(503).send({code:'AUTH_UNAVAILABLE',message:'暂时无法确认管理权限'});
    }
  });
}

export function adminPrincipal(request:FastifyRequest){
  const principal=adminRequest.get(request);
  if(!principal)throw new DomainError('PERMISSION_DENIED','没有执行该操作的权限',403);
  return principal;
}

export function authorizeSystemAdmin(principal:Principal,capability:AdminCapability):void{
  authorize(principal,adminAccess[capability],{tenantId:'SYSTEM',ownerId:'SYSTEM'});
}

export async function authenticateAdmin(auth:AuthService,header:string|undefined,capability:AdminCapability){
  const token=/^Bearer ([A-Za-z0-9_-]{32,128})$/.exec(header??'')?.[1];
  if(!token)throw new DomainError('UNAUTHENTICATED','请先登录',401);
  const principal=await auth.authenticate(token);
  authorizeSystemAdmin(principal,capability);
  return principal;
}

export async function assertSystemAdminInTransaction(db:PoolConnection,userId:string,capability:AdminCapability,timed:boolean){
  const [user]=await db.execute<RowDataPacket[]>('SELECT enabled FROM users WHERE user_id=? FOR SHARE',[userId]);
  const required=adminAccess[capability];
  const [grants]=await db.execute<RowDataPacket[]>(`SELECT g.permission_code FROM role_grants g
    WHERE g.user_id=? AND g.revoked_at IS NULL AND g.scope_type='SYSTEM' AND g.scope_id='SYSTEM'
    AND g.permission_code IN (${required.map(()=>'?').join(',')})${grantDeadline('g',timed)} FOR SHARE`,[userId,...required]);
  if(!user[0]?.enabled||!allowsAdmin(new Set(grants.map(g=>String(g.permission_code))),capability))
    throw new DomainError('PERMISSION_DENIED','没有执行该操作的权限',403);
}
