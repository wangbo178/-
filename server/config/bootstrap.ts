import {PrivateKeyRing} from './crypto.js';
import {DomainError} from '../../contracts/errors.js';
import {mcpDeploymentKeys} from './mcp-settings.js';
import {skillDependencies} from '../skills/archive.js';

export const loadMcpCredentialBindings=(env:NodeJS.ProcessEnv=process.env)=>mcpDeploymentKeys(env.MCP_BEARER_BINDINGS_B64);
export function loadSkillDependencyAllowlist(env:NodeJS.ProcessEnv=process.env){
  const raw=env.SKILL_OFFLINE_DEPENDENCIES_B64;
  if(raw===undefined)return [];
  try{
    if(raw.length>24*1024)throw new Error();
    return skillDependencies(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.from(raw,'base64'))));
  }catch{throw new DomainError('SKILL_DEPENDENCIES_CONFIG_INVALID','Skill 离线依赖目录无效',503);}
}

// 唯一环境变量读取入口。其他配置只能由ConfigRepository从RDS读取。
export function databaseConnection(env:NodeJS.ProcessEnv=process.env){
  const required=['DB_HOST','DB_NAME','DB_USER','DB_PASSWORD'] as const;
  for(const key of required)if(!env[key])throw new DomainError('DATABASE_NOT_CONFIGURED','请配置数据库连接信息');
  const port=Number(env.DB_PORT??3306);
  if(!Number.isSafeInteger(port)||port<1||port>65535)throw new DomainError('INVALID_DB_PORT','数据库端口无效');
  const tls=env.DB_TLS_MODE??'verify';
  if(!['verify','disabled'].includes(tls))throw new DomainError('INVALID_DB_TLS','数据库TLS模式无效');
  return {host:env.DB_HOST!,database:env.DB_NAME!,user:env.DB_USER!,password:env.DB_PASSWORD!,port,
    ...(tls==='verify'?{ssl:{rejectUnauthorized:true,...(env.DB_TLS_CA?{ca:env.DB_TLS_CA}:{})}}:{})};
}
export function loadPrivateKeyRing(env:NodeJS.ProcessEnv=process.env):PrivateKeyRing{
  const raw=env.CONFIG_RSA_PRIVATE_KEYRING_B64;
  if(!raw)throw new DomainError('KEY_NOT_AVAILABLE','未配置私钥密钥环');
  try{
    const obj:unknown=JSON.parse(Buffer.from(raw,'base64').toString('utf8'));
    if(!obj||typeof obj!=='object'||Array.isArray(obj)||!Object.values(obj).every(v=>typeof v==='string'))throw new Error();
    return new PrivateKeyRing(obj as Record<string,string>);
  }catch{throw new DomainError('INVALID_KEYRING','私钥密钥环格式无效');}
}
export function requiredRestoreDigest(env:NodeJS.ProcessEnv=process.env){
  return env.DB_KNOWLEDGE_RESTORE_DIGEST;
}
