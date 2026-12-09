import type {FastifyInstance,FastifyReply} from 'fastify';
import {DomainError} from '../../contracts/errors.js';
import {billableNamePattern,budgetCorrectionReasons,budgetDatePattern,receiptReferencePattern,tenantIdPattern,
  type BudgetCorrectionInput,type BudgetEvidenceInput,type BudgetLimitInput} from '../../contracts/admin-budget.js';
import {uint64Pattern} from '../../contracts/meeting-events.js';
import {adminPrincipal} from './admin-guard.js';
import {can} from './permissions.js';
import type {AdminBudget} from '../data/admin-budget.js';

const object=(properties:object)=>({type:'object',additionalProperties:false,required:Object.keys(properties),properties});
const params=object({tenantId:{type:'string',pattern:tenantIdPattern}}),date={type:'string',pattern:budgetDatePattern},
  amount={type:'string',pattern:uint64Pattern},name={type:'string',pattern:billableNamePattern};
const replyError=(reply:FastifyReply,e:unknown)=>e instanceof DomainError?reply.code(e.statusCode).send({code:e.code,message:e.message}):
  reply.code(503).send({code:'BUDGET_SERVICE_UNAVAILABLE',message:'预算服务暂不可用'});
const invalidBody=(reply:FastifyReply)=>reply.code(400).send({code:'INVALID_BILLING_INPUT',message:'金额、用量和版本须使用十进制字符串'});
type Tenant={tenantId:string};
type Export={start:string;end:string};

export function registerAdminBudget(app:FastifyInstance,service:AdminBudget){
  const base='/v1/admin/budget/:tenantId';
  app.get<{Params:Tenant}>(base,{config:{adminCapability:'budget'},schema:{params}},async(req,reply)=>{
    try{
      const actor=adminPrincipal(req),system={tenantId:'SYSTEM',ownerId:'SYSTEM'};
      return await service.overview(req.params.tenantId,can(actor,'budget.reconcile',system),can(actor,'budget.correct',system)?actor.userId:undefined);
    }
    catch(e){return replyError(reply,e);}
  });
  app.put<{Params:Tenant;Body:BudgetLimitInput}>(base+'/periods',{config:{adminCapability:'budgetWrite'},async preValidation(req,reply){
    if(typeof req.body?.limitMicros!=='string'||typeof req.body.enabled!=='boolean'||
      (req.body.expectedVersion!==null&&typeof req.body.expectedVersion!=='string'))return invalidBody(reply);
  },schema:{params,
    body:object({periodStart:date,periodEnd:date,limitMicros:amount,enabled:{type:'boolean'},expectedVersion:{anyOf:[{type:'null'},amount]}})}},async(req,reply)=>{
    try{return await service.putPeriod(adminPrincipal(req).userId,req.params.tenantId,req.body);}catch(e){return replyError(reply,e);}
  });
  app.post<{Params:Tenant;Body:BudgetEvidenceInput}>(base+'/reviews',{config:{adminCapability:'budgetReconcile'},async preValidation(req,reply){
    if(!req.body||[req.body.amountMicros,req.body.inputUnits,req.body.outputUnits].some(v=>typeof v!=='string'))return invalidBody(reply);
  },schema:{params,body:object({
    reservationId:{type:'string',format:'uuid'},provider:name,model:name,receiptRef:{type:'string',pattern:receiptReferencePattern},
    outcome:{type:'string',enum:['CHARGED','NOT_CHARGED']},amountMicros:amount,inputUnits:amount,outputUnits:amount})}},async(req,reply)=>{
    try{return await service.recordEvidence(adminPrincipal(req).userId,req.params.tenantId,req.body);}catch(e){return replyError(reply,e);}
  });
  if(service.correctionsEnabled)app.post<{Params:Tenant;Body:BudgetCorrectionInput}>(base+'/corrections',{
    config:{adminCapability:'budgetCorrect'},async preValidation(req,reply){
      if(!req.body||[req.body.expectedBookedMicros,req.body.expectedHeldMicros,req.body.correctedMicros].some(v=>typeof v!=='string'))
        return invalidBody(reply);
    },schema:{params,body:object({commandId:{type:'string',format:'uuid'},reservationId:{type:'string',format:'uuid'},
      expectedState:{type:'string',enum:['CONFLICT','DISPUTED']},expectedBookedMicros:amount,expectedHeldMicros:amount,correctedMicros:amount,
      receiptRef:{type:'string',pattern:receiptReferencePattern},reason:{type:'string',enum:budgetCorrectionReasons}})}
  },async(req,reply)=>{
    try{return await service.correct(adminPrincipal(req).userId,req.params.tenantId,req.body);}catch(e){return replyError(reply,e);}
  });
  app.post<{Params:Tenant;Body:Export}>(base+'/export',{config:{adminCapability:'budgetExport'},schema:{params,body:object({start:date,end:date})}},async(req,reply)=>{
    try{
      const out=await service.exportUsage(adminPrincipal(req).userId,req.params.tenantId,req.body.start,req.body.end);
      return reply.header('content-disposition','attachment; filename="raccoon-usage.json"').send(out);
    }catch(e){return replyError(reply,e);}
  });
}
