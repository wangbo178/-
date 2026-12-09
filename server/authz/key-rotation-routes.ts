import type {FastifyInstance,FastifyReply} from 'fastify';
import {DomainError} from '../../contracts/errors.js';
import type {StartKeyRotation} from '../../contracts/encryption-profiles.js';
import type {KeyRotation} from '../data/key-rotation.js';
import {adminPrincipal} from './admin-guard.js';

const id={type:'string',format:'uuid'};
const safeError=(reply:FastifyReply,e:unknown)=>e instanceof DomainError?
  reply.code(e.statusCode).send({code:e.code,message:e.message}):
  reply.code(503).send({code:'KEY_ROTATION_UNAVAILABLE',message:'密钥轮换服务暂不可用'});

export function registerKeyRotation(app:FastifyInstance,rotation:KeyRotation){
  app.get('/v1/admin/security/key-status',{config:{adminCapability:'keyStatus'}},async(_,reply)=>{
    try{return await rotation.status();}catch(e){return safeError(reply,e);}
  });
  app.post<{Body:StartKeyRotation}>('/v1/admin/security/key-rotation',{
    config:{adminCapability:'keyRotation'},schema:{body:{type:'object',additionalProperties:false,
      required:['commandId','expectedReleaseId','keyId','fingerprint','confirmedFleet'],properties:{commandId:id,expectedReleaseId:id,
        keyId:{type:'string',pattern:'^[A-Za-z0-9_-]{1,64}$'},fingerprint:{type:'string',pattern:'^[0-9a-f]{64}$'},
        confirmedFleet:{type:'boolean',const:true}}}}
  },async(req,reply)=>{
    try{return await rotation.start(adminPrincipal(req).userId,req.body);}catch(e){return safeError(reply,e);}
  });
}
