export type KnowledgeLocator=
  |{kind:'lines';start:number;end:number}
  |{kind:'page';page:number;start:number;end:number}
  |{kind:'paragraph';start:number;end:number}
  |{kind:'table';table:number;start:number;end:number;header:number;lineStart?:number;lineEnd?:number};
export interface DocumentBlock{
  text:string;titlePath:string[];locator:KnowledgeLocator;
  headerText?:string;
}
export interface KnowledgeChunk{
  chunkId:string;ordinal:number;text:string;contentHash:string;tokenCount:number;
  titlePath:string[];locators:KnowledgeLocator[];
}
export interface ParsedKnowledge{
  normalizedHash:string;parserVersion:string;tokenizer:string;chunks:KnowledgeChunk[];
}
export const knowledgeParserVersion='raccoon-documents-1';
export const knowledgeTokenizer='qwen2.5-bpe/lenml-3.7.2';
export const maxChunksPerDocument=4000;
export const maxParsedTextBytes=6*1024*1024;
export const maxChunkTokens=800;
export const maxParserOutputBytes=16*1024*1024;
