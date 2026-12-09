import type {KnowledgeLocator} from './knowledge-documents.js';
export type RetrievalRequest={query:string;kbIds:string[];semantic?:boolean};
export type Evidence={
  kbId:string;chunkId:string;documentId:string;version:number;title:string;locator:KnowledgeLocator[];
  text:string;contentHash:string;score:number;scoreKind:'rrf'|'rerank';evidenceToken:string;
};
export type RetrievalResult={
  evidence:Evidence[];keywordMode:'exact_terms'|'fulltext_ngram';rerankApplied:boolean;missingStages:string[];
};
