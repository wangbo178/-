import type {Readable} from 'node:stream';
import type {UploadedPart} from '../../contracts/knowledge-files.js';

/** Only the backend has storage credentials; clients use an authenticated upload path. */
export interface KnowledgeObjects{
  readonly id:string;
  put(key:string,bytes:Buffer):Promise<void>;
  start(key:string):Promise<string>;
  putPart(key:string,uploadId:string,part:number,bytes:Buffer):Promise<string>;
  complete(key:string,uploadId:string,parts:readonly UploadedPart[]):Promise<void>;
  size(key:string):Promise<number|null>;
  read(key:string):Promise<Readable>;
  remove(key:string):Promise<void>;
  /** Deletes all addressable revisions of this exact object, including delete markers. */
  purge(key:string):Promise<void>;
  /** Also aborts uploads whose create response was lost before the ID was saved. */
  abortUploads(key:string):Promise<void>;
}
