export const scopedConfigValues={
  'modelGateway.enabled':{kind:'boolean',merge:'and',user:false,baseline:false},
  'asr.enabled':{kind:'boolean',merge:'and',user:false,baseline:false},
  'modelGateway.maxOutputTokens':{kind:'integer',merge:'min',user:true,baseline:2048,min:64,max:2048},
  'desktop.captionFontSize':{kind:'integer',merge:'replace',user:true,baseline:18,min:12,max:36}
} as const;
export type ScopedKey=keyof typeof scopedConfigValues;
export type ConfigScope='tenant'|'user';
export type ConfigVersions={system:string;tenant:string|null;user:string|null};
export type ScopedValues=Partial<Record<ScopedKey,number|boolean>>;
export type ScopedConfigView={versions:ConfigVersions;effective:ScopedValues;overrides:ScopedValues};
