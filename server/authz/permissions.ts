import {DomainError} from '../../contracts/errors.js';

export type DataScope={type:'SYSTEM'}|{type:'SELF'}|{type:'TENANT'}|{type:'ASSIGNED_KBS';kbIds:readonly string[]};
export interface Grant {permissionCode:string;scope:DataScope}
export interface Principal {userId:string;tenantId:string;grants:readonly Grant[];enabled:boolean}
export interface Resource {tenantId:string;ownerId:string;kbId?:string}
export const permissionCatalog=Object.freeze([
  {code:'admin.console.enter',label:'进入管理后台',scopes:['SYSTEM']},
  {code:'admin.roles.manage',label:'管理授权',scopes:['SYSTEM']},
  {code:'identity.device.read',label:'查看账号登录设备',scopes:['SYSTEM']},
  {code:'identity.device.session_revoke',label:'撤销账号登录设备会话',scopes:['SYSTEM']},
  {code:'config.read',label:'读取系统配置',scopes:['SYSTEM']},
  {code:'config.publish',label:'发布系统配置',scopes:['SYSTEM']},
  {code:'config.tenant.read',label:'查看本租户配置覆盖',scopes:['TENANT']},
  {code:'config.tenant.publish',label:'发布本租户配置覆盖',scopes:['TENANT']},
  {code:'meeting.read',label:'查看会议',scopes:['SELF','TENANT']},
  {code:'meeting.event.write',label:'提交会议事件',scopes:['SELF']},
  {code:'knowledge.read',label:'检索知识',scopes:['SELF','TENANT','ASSIGNED_KBS']},
  {code:'knowledge.manage',label:'维护知识库',scopes:['SELF','TENANT','ASSIGNED_KBS']},
  {code:'extension.manage',label:'管理扩展',scopes:['SYSTEM','TENANT']},
  {code:'extension.execute',label:'在有权管理的会议中批准工具执行',scopes:['SELF','TENANT']},
  {code:'budget.read',label:'查看费用预算',scopes:['SYSTEM','TENANT']},
  {code:'budget.update',label:'修改租户预算额度',scopes:['SYSTEM']},
  {code:'budget.reconcile',label:'登记供应商费用核对结果',scopes:['SYSTEM']},
  {code:'budget.correct',label:'审核费用争议并登记调整',scopes:['SYSTEM']},
  {code:'budget.export',label:'导出脱敏用量',scopes:['SYSTEM']},
  {code:'audit.read',label:'查看审计记录',scopes:['SYSTEM','TENANT']},
  {code:'audit.export',label:'导出脱敏审计',scopes:['SYSTEM']},
  {code:'credential.metadata.read',label:'查看凭据和加密状态',scopes:['SYSTEM']},
  {code:'credential.key.rotate',label:'轮换凭据加密密钥',scopes:['SYSTEM']},
  {code:'credential.secret.replace',label:'录入供应商候选凭据',scopes:['SYSTEM']},
  {code:'credential.secret.test',label:'测试供应商候选凭据',scopes:['SYSTEM']},
  {code:'credential.secret.rotate',label:'启用已验证的供应商凭据',scopes:['SYSTEM']},
  {code:'credential.secret.revoke',label:'撤销本地供应商凭据',scopes:['SYSTEM']}
] as const);
export function can(principal:Principal,code:string,resource:Resource):boolean{
  if(!principal.enabled)return false;
  if(resource.tenantId==='SYSTEM')return principal.grants.some(g=>g.permissionCode===code&&g.scope.type==='SYSTEM');
  if(principal.tenantId!==resource.tenantId)return false;
  return principal.grants.some(grant=>grant.permissionCode===code&&(
    grant.scope.type==='TENANT'||
    grant.scope.type==='SELF'&&resource.ownerId===principal.userId||
    grant.scope.type==='ASSIGNED_KBS'&&resource.kbId!==undefined&&grant.scope.kbIds.includes(resource.kbId)));
}
export function authorize(principal:Principal,codes:readonly string[],resource:Resource):void{
  if(!codes.length||!codes.every(code=>can(principal,code,resource)))
    throw new DomainError('PERMISSION_DENIED','没有执行该操作的权限',403);
}
export function authorizeAdmin(principal:Principal,codes:readonly string[],resource:Resource):void{
  authorize(principal,['admin.console.enter',...codes],resource);
}
