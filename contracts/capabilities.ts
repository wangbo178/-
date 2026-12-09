export const capabilityEffects=['READ','WRITE_REVERSIBLE','WRITE_EXTERNAL','EXEC_CODE'] as const;
export type CapabilityEffect=typeof capabilityEffects[number];
export type CapabilitySource={kind:'tool'}|{kind:'mcp';serverId:string}|{kind:'skill'};
export type CapabilityPlatform='server'|'windows';

export interface CapabilityManifest{
  id:string;version:string;entry:string;sideEffect:CapabilityEffect;
  inputSchema:Readonly<Record<string,unknown>>;outputSchema:Readonly<Record<string,unknown>>;
  timeoutMs:number;maxOutputBytes:number;networkAllowlist:readonly string[];
  fileScopes:readonly string[];credentialRefs:readonly string[];platform:CapabilityPlatform;artifactHash:string;
}

export const executionStates=['WAITING_APPROVAL','PREPARED','DISPATCHED','CANCEL_REQUESTED','SUCCEEDED','FAILED','UNKNOWN',
  'INVALID_RESULT','REJECTED','EXPIRED','CANCELLED_SAFE'] as const;
export type CapabilityExecutionState=typeof executionStates[number];
export interface CapabilityProposal{
  executionId:string;taskId:string;ownerId:string;epoch:string;name:string;input:Record<string,unknown>;
}
export interface CapabilityImpact{target:string;description:string;maxCostMicros:string}
