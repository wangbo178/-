import {createAgentSession,DefaultResourceLoader,ModelRuntime,SessionManager,SettingsManager,
  type CreateAgentSessionOptions,type CreateModelRuntimeOptions} from '@earendil-works/pi-coding-agent';
import {DomainError} from '../../contracts/errors.js';

export async function createMemoryModelRuntime():Promise<ModelRuntime>{
  const credentials:NonNullable<CreateModelRuntimeOptions['credentials']>={
    async read(){return undefined;},async list(){return [];},
    async modify(){throw new DomainError('CREDENTIAL_WRITE_DISABLED','必须通过云配置服务管理凭据');},
    async delete(){throw new DomainError('CREDENTIAL_WRITE_DISABLED','必须通过云配置服务管理凭据');}
  };
  return ModelRuntime.create({credentials,modelsPath:null,allowModelNetwork:false,refreshOnCreate:false});
}
// 调用者必须显式传入已配置的Gateway模型；不默认选择个人模型/读取全局凭据。
export async function createIsolatedPiSession(options:{cwd:string;model:NonNullable<CreateAgentSessionOptions['model']>;runtime:ModelRuntime;systemPrompt:string}){
  const settings=SettingsManager.inMemory({compaction:{enabled:false},retry:{enabled:false}});
  const loader=new DefaultResourceLoader({cwd:options.cwd,agentDir:options.cwd,settingsManager:settings,
    noExtensions:true,noSkills:true,noPromptTemplates:true,noThemes:true,noContextFiles:true,systemPrompt:options.systemPrompt});
  await loader.reload();
  const result=await createAgentSession({cwd:options.cwd,agentDir:options.cwd,modelRuntime:options.runtime,
    model:options.model,thinkingLevel:'off',settingsManager:settings,sessionManager:SessionManager.inMemory(),
    resourceLoader:loader,tools:[],noTools:'all',customTools:[]});
  if(result.session.getActiveToolNames().length){result.session.dispose();throw new DomainError('UNSAFE_TOOL_CATALOG','Pi默认工具未完全禁用');}
  return result.session;
}
