import type {Pool,ResultSetHeader} from 'mysql2/promise';
import {scopedConfigValues} from '../../contracts/scoped-config.js';
import {audioDiscoverySetting} from '../config/audio-discovery.js';
import {mcpServersSetting} from '../config/mcp-settings.js';

interface Definition{key:string;type:'string'|'number'|'boolean'|'object';secret?:boolean;apply:'HOT'|'RESTART';required?:boolean;min?:number;max?:number}
const definitions:readonly Definition[]=[
  {key:'server.host',type:'string',apply:'RESTART',required:true,min:1,max:255},
  {key:'server.port',type:'number',apply:'RESTART',required:true,min:1,max:65535},
  {key:'server.trustedLoginProxyIps',type:'string',apply:'RESTART',max:768},
  {key:'bailian.region',type:'string',apply:'HOT',required:true,min:1,max:64},
  {key:'bailian.workspaceId',type:'string',apply:'HOT',required:true,min:1,max:128},
  {key:'bailian.baseUrl',type:'string',apply:'HOT',required:true,min:8,max:512},
  {key:'bailian.nativeBaseUrl',type:'string',apply:'HOT',required:true,min:8,max:512},
  {key:'bailian.apiKey',type:'string',secret:true,apply:'HOT',required:true},
  {key:'models.chat',type:'string',apply:'HOT',required:true,min:1,max:128},
  {key:'modelGateway.enabled',type:'boolean',apply:'HOT'},
  {key:'modelGateway.maxOutputTokens',type:'number',apply:'HOT',min:scopedConfigValues['modelGateway.maxOutputTokens'].min,max:scopedConfigValues['modelGateway.maxOutputTokens'].max},
  {key:'desktop.captionFontSize',type:'number',apply:'HOT',min:scopedConfigValues['desktop.captionFontSize'].min,max:scopedConfigValues['desktop.captionFontSize'].max},
  {key:audioDiscoverySetting,type:'object',apply:'HOT'},
  {key:mcpServersSetting,type:'object',apply:'HOT'},
  {key:'modelGateway.inputMicrosPerMillion',type:'number',apply:'HOT',min:1,max:1000000000},
  {key:'modelGateway.outputMicrosPerMillion',type:'number',apply:'HOT',min:1,max:1000000000},
  {key:'models.embedding',type:'string',apply:'HOT',required:true,min:1,max:128},
  {key:'models.embeddingDimensions',type:'number',apply:'HOT',required:true,min:1,max:65536},
  {key:'models.rerank',type:'string',apply:'HOT',required:true,min:1,max:128},
  {key:'models.asr',type:'string',apply:'HOT',required:true,min:1,max:128},
  {key:'asr.enabled',type:'boolean',apply:'HOT'},
  {key:'asr.rateMicrosPerSecond',type:'number',apply:'HOT',min:1,max:1000000},
  {key:'models.chatUpcomingOfflineAt',type:'string',apply:'HOT',required:false,max:64},
  {key:'asr.audioCallVerified',type:'boolean',apply:'HOT',required:true},
  {key:'dashvector.region',type:'string',apply:'HOT',required:true,min:1,max:64},
  {key:'dashvector.endpoint',type:'string',apply:'HOT',required:true,min:8,max:512},
  {key:'dashvector.collection',type:'string',apply:'HOT',required:true,min:1,max:128},
  {key:'dashvector.dimensions',type:'number',apply:'HOT',required:true,min:1,max:65536},
  {key:'dashvector.metric',type:'string',apply:'HOT',required:true,min:1,max:32},
  {key:'dashvector.apiKey',type:'string',secret:true,apply:'HOT',required:true},
  {key:'oss.region',type:'string',apply:'HOT',required:true,min:1,max:64},
  {key:'oss.bucket',type:'string',apply:'HOT',required:true,min:3,max:128},
  {key:'oss.endpoint',type:'string',apply:'HOT',required:true,min:8,max:512},
  {key:'oss.authMode',type:'string',apply:'HOT',required:true,min:1,max:32},
  {key:'oss.runtimeRoleArn',type:'string',apply:'HOT',required:true,min:1,max:256},
  {key:'oss.runtimeIdentityReady',type:'boolean',apply:'HOT',required:true},
  {key:'oss.objectIoVerified',type:'boolean',apply:'HOT',required:true},
  {key:'knowledge.clamdPort',type:'number',apply:'HOT',min:1024,max:65535},
  {key:'knowledge.index.enabled',type:'boolean',apply:'HOT'},
  {key:'knowledge.keyword.ngramEnabled',type:'boolean',apply:'HOT'},
  {key:'knowledge.embeddingMicrosPerMillion',type:'number',apply:'HOT',min:1,max:1000000000},
  {key:'knowledge.rerankMicrosPerMillion',type:'number',apply:'HOT',min:1,max:1000000000},
  {key:'billing.audit.enabled',type:'boolean',apply:'HOT'},
  {key:'billing.audit.region',type:'string',apply:'HOT',max:32},
  {key:'billing.audit.project',type:'string',apply:'HOT',max:63},
  {key:'billing.audit.logstore',type:'string',apply:'HOT',max:63},
  {key:'billing.audit.runtimeRoleArn',type:'string',apply:'HOT',max:160},
  {key:'encryption.activeProfileId',type:'string',apply:'RESTART',required:true,min:1,max:64}
];

/** Add only missing definitions; release upgrades never overwrite operator-managed schema metadata. */
export async function seedConfigDefinitions(pool:Pool):Promise<number>{
  let inserted=0;
  for(const d of definitions){
    const validation={required:d.required??false,...(d.min!==undefined?{min:d.min}:{}),...(d.max!==undefined?{max:d.max}:{})};
    const [result]=await pool.execute<ResultSetHeader>(`INSERT IGNORE INTO config_definitions
      (config_key,value_type,is_secret,apply_mode,default_json,validation_json,description,definition_version,enabled)
      VALUES(?,?,?,?,NULL,?,?,1,1)`,[d.key,d.type,d.secret?1:0,d.apply,JSON.stringify(validation),`浣熊运行配置：${d.key}`]);
    inserted+=result.affectedRows;
  }
  return inserted;
}
