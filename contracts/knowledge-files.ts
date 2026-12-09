export const knowledgeTypes=['text/plain','text/markdown','application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document'] as const;
export type KnowledgeType=typeof knowledgeTypes[number];
export const maxKnowledgeFileBytes=50*1024*1024;
export const knowledgePartBytes=8*1024*1024;
export const uploadSeconds=300;
export const sha256Pattern='^[0-9a-f]{64}$';
export type UploadIntent={commandId:string;kbId:string;name:string;size:number;sha256:string;mime:KnowledgeType;allowDuplicate?:boolean};
export type UploadedPart={number:number;size:number;sha256:string;etag:string};
export type KnowledgeFileState='CREATED'|'UPLOADING'|'VERIFYING'|'AVAILABLE'|'REJECTED'|'EXPIRED'|'DELETED';
