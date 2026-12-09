import {addAbortSignal,type Readable} from 'node:stream';
import type {FastifyInstance,FastifyRequest,FastifyReply} from 'fastify';
import {DomainError} from '../../contracts/errors.js';
import {knowledgeTypes,knowledgePartBytes,maxKnowledgeFileBytes,sha256Pattern,type UploadIntent} from '../../contracts/knowledge-files.js';
import type {AuthService} from '../authz/auth-service.js';
import type {KnowledgeFiles} from './files.js';

const uuid={type:'string',format:'uuid'};
const fileParams={type:'object',required:['fileId'],properties:{fileId:uuid}};
const fileError=(reply:FastifyReply,error:unknown)=>error instanceof DomainError
  ?reply.code(error.statusCode).send({code:error.code,message:error.message})
  :reply.code(503).send({code:'KNOWLEDGE_UNAVAILABLE',message:'知识库文件服务暂不可用'});
export function registerKnowledge(app:FastifyInstance,auth:AuthService,files:KnowledgeFiles){
  const authenticate=(request:FastifyRequest)=>{
    const token=/^Bearer ([A-Za-z0-9_-]{32,128})$/.exec(request.headers.authorization??'')?.[1];
    if(!token)throw new DomainError('UNAUTHENTICATED','请先登录',401);
    return auth.authenticate(token);
  };
  let buffered=0;
  app.register(async scope=>{
    scope.addContentTypeParser('application/octet-stream',(_request,payload,done)=>done(null,payload));
    scope.get('/v1/knowledge/libraries',async(request,reply)=>{
      try{return {libraries:await files.libraries(await authenticate(request))};}
      catch(error){return fileError(reply,error);}
    });
    scope.post<{Body:{name:string}}>('/v1/knowledge/libraries',{schema:{body:{type:'object',additionalProperties:false,
      required:['name'],properties:{name:{type:'string',minLength:1,maxLength:120}}}}},async(request,reply)=>{
      try{return reply.code(201).send(await files.createLibrary(await authenticate(request),request.body.name));}
      catch(error){return fileError(reply,error);}
    });
    scope.get<{Params:{kbId:string}}>('/v1/knowledge/libraries/:kbId/files',{
      schema:{params:{type:'object',required:['kbId'],properties:{kbId:uuid}}}
    },async(request,reply)=>{
      try{return {files:await files.list(await authenticate(request),request.params.kbId)};}
      catch(error){return fileError(reply,error);}
    });
    scope.post<{Body:UploadIntent}>('/v1/files/upload-intents',{schema:{body:{type:'object',additionalProperties:false,
      required:['commandId','kbId','name','size','sha256','mime'],properties:{commandId:uuid,kbId:uuid,
        name:{type:'string',minLength:1,maxLength:200},size:{type:'integer',minimum:1,maximum:maxKnowledgeFileBytes},
        sha256:{type:'string',pattern:sha256Pattern},mime:{type:'string',enum:knowledgeTypes},allowDuplicate:{type:'boolean'}}}}},
    async(request,reply)=>{
      try{return await files.intent(await authenticate(request),request.body);}
      catch(error){return fileError(reply,error);}
    });
    scope.get<{Params:{fileId:string}}>('/v1/files/:fileId',{schema:{params:fileParams}},async(request,reply)=>{
      try{return await files.get(await authenticate(request),request.params.fileId);}
      catch(error){return fileError(reply,error);}
    });
    scope.post<{Params:{fileId:string}}>('/v1/files/:fileId(^[0-9a-f-]{36})::complete',{schema:{params:fileParams}},async(request,reply)=>{
      try{return await files.complete(await authenticate(request),request.params.fileId);}
      catch(error){return fileError(reply,error);}
    });
    scope.post<{Params:{fileId:string}}>('/v1/files/:fileId(^[0-9a-f-]{36})::renew-upload',{schema:{params:fileParams}},async(request,reply)=>{
      try{return await files.renew(await authenticate(request),request.params.fileId);}
      catch(error){return fileError(reply,error);}
    });
    scope.put<{Params:{fileId:string;part:string};Body:Readable}>('/v1/files/:fileId/parts/:part',{
      schema:{params:{type:'object',required:['fileId','part'],properties:{fileId:uuid,part:{type:'string',pattern:'^[1-7]$'}}}},
      bodyLimit:knowledgePartBytes
    },async(request,reply)=>{
      let allocated=false,bytes:Buffer|undefined,read=false;
      try{
        const length=request.headers['content-length'],ticket=request.headers['x-raccoon-upload'];
        if(request.headers['content-type']!=='application/octet-stream'||request.headers['content-encoding']||
          typeof length!=='string'||!/^\d{1,7}$/.test(length)||Number(length)<1||Number(length)>knowledgePartBytes||
          typeof ticket!=='string')throw new DomainError('UPLOAD_PART_INVALID','分片请求格式无效',400);
        const {fileId}=request.params,part=Number(request.params.part);
        const principal=await authenticate(request);
        await files.preflight(principal,fileId,part,ticket,Number(length));
        if(buffered>=4)throw new DomainError('UPLOAD_BUSY','上传服务繁忙，请稍后重试',429);
        allocated=true;buffered++;
        bytes=Buffer.alloc(Number(length));
        let offset=0;
        addAbortSignal(AbortSignal.timeout(60_000),request.body);
        for await(const value of request.body){
          const chunk=Buffer.isBuffer(value)?value:Buffer.from(value);
          if(offset+chunk.length>bytes.length)throw new DomainError('UPLOAD_PART_INVALID','分片大小不符',422);
          chunk.copy(bytes,offset);offset+=chunk.length;
        }
        read=true;
        if(offset!==bytes.length)throw new DomainError('UPLOAD_PART_INVALID','分片大小不符',422);
        // Revalidate after reading bytes; upload may have been closed or access revoked.
        return await files.put(await authenticate(request),fileId,part,ticket,bytes);
      }catch(error){
        if(!read)reply.header('connection','close');
        return fileError(reply,error);
      }finally{bytes?.fill(0);if(allocated)buffered--;}
    });
  });
}
