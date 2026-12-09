import type {InsightRef} from './insights.js';
export const maxModelInputBytes=24*1024;
export const maxModelOutputTokens=1536;
export type ModelMessage={role:'user'|'assistant';content:string};
export type LeaseProof={ownerId:string;epoch:string};
export type ModelSkillSelection={id:string;packageSha256:string;references:string[]};
export type ModelRequest=LeaseProof&{meetingId:string;taskId:string;model?:string;messages:ModelMessage[];max_tokens?:number;stream:true;
  purpose?:'insight'|'deep';sourceRefs?:InsightRef[];focus?:string;knowledgeEvidence?:string[];knowledgeKbId?:string;skill?:ModelSkillSelection};
export type ModelUsage={prompt_tokens:number;completion_tokens:number;total_tokens:number};
