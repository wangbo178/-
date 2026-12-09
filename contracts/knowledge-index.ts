export const vectorFieldNames=['tenant_id','kb_id','document_id','document_version','chunk_id','embedding_profile_id','index_generation'] as const;
export type VectorFields=Record<typeof vectorFieldNames[number],string>;
export type IndexRequest={commandId:string;versionId:string;expectedVersion:number;normalizedHash:string;approved:true};
export type IndexAck={documentId:string;versionId:string;jobId:string;state:string;completedChunks:number;chunkCount:number;errorCode:string|null};
export const indexBatchSize=10;
