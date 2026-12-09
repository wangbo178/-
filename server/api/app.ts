import Fastify,{type FastifyReply} from 'fastify';
import type {AuthService} from '../authz/auth-service.js';
import {DomainError} from '../../contracts/errors.js';
import {clientMeetingKinds,type EventCommitter} from '../data/event-committer.js';
import {uint64Pattern,meetingConsentVersion,lifecycleActions,type MeetingEventInput,type LifecycleInput} from '../../contracts/meeting-events.js';
import {summarySections,type SummaryJobs,type SummarySection} from '../data/summary-jobs.js';
import type {CreateMeeting,MeetingRecords} from '../data/meeting-records.js';
import type {ConfigPublisher} from '../data/config-publisher.js';
import {adminPrincipal,installAdminGuard} from '../authz/admin-guard.js';
import type {GrantRequest,RoleService} from '../authz/role-service.js';
import {LoginRateLimiter,loginLimitUnavailable,type LoginLimiter,type LoginPermit} from '../authz/login-rate-limiter.js';
import {loginClientIp} from '../authz/login-client-ip.js';
import {privacyHideActions,privacyShortcuts,type DesktopPreferencesInput} from '../../contracts/desktop-preferences.js';
import type {DesktopPreferencesStore} from '../data/desktop-preferences.js';
import type {AdminAudit,AuditQuery} from '../authz/admin-audit.js';
import {loginClients,type LoginClient} from '../../contracts/auth-devices.js';
import {can} from '../authz/permissions.js';
type AppOptions={limiter?:LoginLimiter;trustedProxies?:ReadonlySet<string>;scopedConfigAvailable?:boolean;audioDiscoveryAvailable?:boolean;
  capabilityExecutionsAvailable?:boolean;mcpAdminAvailable?:boolean;skillPackagesAvailable?:boolean};
const deviceAdminError=(reply:FastifyReply,error:unknown)=>error instanceof DomainError?
  reply.code(error.statusCode).send({code:error.code,message:error.message}):
  reply.code(503).send({code:'DEVICE_ADMIN_UNAVAILABLE',message:'暂时无法管理登录设备'});
export function createApp(readiness:()=>Promise<boolean>,auth?:AuthService,events?:EventCommitter,configPublisher?:ConfigPublisher,roles?:RoleService,meetings?:MeetingRecords,summaries?:SummaryJobs,desktopPreferences?:DesktopPreferencesStore,audit?:AdminAudit,options:AppOptions={}){
  const app=Fastify({logger:false,bodyLimit:512*1024});
  installAdminGuard(app,auth);
  app.addHook('onRequest',async(request,reply)=>{
    if(request.url.startsWith('/v1/'))reply.header('cache-control','no-store');
  });
  const loginLimiter=options.limiter??new LoginRateLimiter(),trustedProxies=options.trustedProxies??new Set<string>();
  let pendingLogins=0;
  app.get('/health/live',async()=>({status:'alive',version:'0.1.0'}));
  app.get('/health/ready',async(_,reply)=>{
    let ready=false;try{ready=await readiness();}catch{/* 不暴露DB错误或凭据 */}
    return reply.code(ready?200:503).send({status:ready?'ready':'not_ready'});
  });
  if(auth){
    app.post<{Body:{email:string;password:string;client?:LoginClient}}>('/v1/auth/login',{schema:{body:{type:'object',additionalProperties:false,required:['email','password'],properties:{email:{type:'string',maxLength:320},password:{type:'string',minLength:1,maxLength:1024},client:{type:'string',enum:loginClients}}}}},async(request,reply)=>{
      const unavailable=()=>{const error=loginLimitUnavailable();return reply.code(error.statusCode).send({code:error.code,message:error.message});};
      if(pendingLogins>=32){reply.header('retry-after','1');return unavailable();}
      pendingLogins++;
      try{
        let attempt:LoginPermit;
        try{attempt=await loginLimiter.reserve(loginClientIp(request.ip,request.headers['x-forwarded-for'],trustedProxies),request.body.email);}
        catch(error){
          if(error instanceof DomainError&&error.code==='LOGIN_SOURCE_UNAVAILABLE')
            return reply.code(error.statusCode).send({code:error.code,message:error.message});
          return unavailable();
        }
        if(!attempt.allowed){reply.header('retry-after',String(attempt.retryAfterSeconds));return reply.code(429).send({code:'LOGIN_RATE_LIMITED',message:'登录尝试过多，请稍后重试'});}
        try{
          const result=await auth.login(request.body.email,request.body.password,request.body.client);
          try{await attempt.succeed();}catch{/* An unreleased charge expires with the original window. */}
          return result;
        }catch(error){
          if(error instanceof DomainError)return reply.code(error.statusCode).send({code:error.code,message:error.message});
          return unavailable();
        }
      }finally{pendingLogins--;}
    });
    app.post<{Body:{refreshToken:string}}>('/v1/auth/refresh',{schema:{body:{type:'object',additionalProperties:false,required:['refreshToken'],properties:{refreshToken:{type:'string',minLength:32,maxLength:128}}}}},async(request,reply)=>{
      try{return await auth.refresh(request.body.refreshToken);}
      catch(error){if(error instanceof DomainError)return reply.code(error.statusCode).send({code:error.code,message:error.message});throw error;}
    });
    app.get('/v1/auth/me',async(request,reply)=>{
      const bearer=request.headers.authorization;
      if(!bearer?.startsWith('Bearer '))return reply.code(401).send({code:'UNAUTHENTICATED'});
      try{const principal=await auth.authenticate(bearer.slice(7));
        const canExecute=options.capabilityExecutionsAvailable&&['meeting.read','meeting.event.write','extension.execute']
          .every(code=>can(principal,code,{tenantId:principal.tenantId,ownerId:principal.userId}));
        return {...principal,...(auth.managedDevices?{deviceSessionsAvailable:true}:{}),...(canExecute?{capabilityExecutionsAvailable:true}:{}),
        ...(options.mcpAdminAvailable?{mcpAdminAvailable:true}:{}),
        ...(options.skillPackagesAvailable?{skillPackagesAvailable:true}:{}),
        ...(options.scopedConfigAvailable?{scopedConfigAvailable:true}:{}),...(options.audioDiscoveryAvailable?{audioDiscoveryAvailable:true}:{})};}
      catch(error){if(error instanceof DomainError)return reply.code(error.statusCode).send({code:error.code,message:error.message});throw error;}
    });
    if(auth.managedDevices){
      app.post<{Body:{email:string}}>('/v1/admin/devices/lookup',{config:{adminCapability:'devices'},bodyLimit:2048,
        schema:{body:{type:'object',additionalProperties:false,required:['email'],properties:{email:{type:'string',minLength:1,maxLength:320}}}}},
      async(request,reply)=>{
        try{return await auth.managedDeviceList(request.headers.authorization!.slice(7),request.body.email);}
        catch(error){return deviceAdminError(reply,error);}
      });
      app.delete<{Params:{userId:string;deviceId:string}}>('/v1/admin/devices/:userId/:deviceId',{config:{adminCapability:'deviceRevoke'},
        schema:{params:{type:'object',required:['userId','deviceId'],properties:{userId:{type:'string',format:'uuid'},deviceId:{type:'string',format:'uuid'}}}}},
      async(request,reply)=>{
        try{await auth.revokeManagedDevice(request.headers.authorization!.slice(7),request.params.userId,request.params.deviceId);return reply.code(204).send();}
        catch(error){return deviceAdminError(reply,error);}
      });
      app.get('/v1/auth/devices',async(request,reply)=>{
        const bearer=request.headers.authorization;
        if(!bearer?.startsWith('Bearer '))return reply.code(401).send({code:'UNAUTHENTICATED'});
        try{return await auth.devices(bearer.slice(7));}
        catch(error){if(error instanceof DomainError)return reply.code(error.statusCode).send({code:error.code,message:error.message});throw error;}
      });
      app.delete<{Params:{deviceId:string}}>('/v1/auth/devices/:deviceId',{schema:{params:{type:'object',required:['deviceId'],
        properties:{deviceId:{type:'string',format:'uuid'}}}}},async(request,reply)=>{
        const bearer=request.headers.authorization;
        if(!bearer?.startsWith('Bearer '))return reply.code(401).send({code:'UNAUTHENTICATED'});
        try{await auth.revokeDevice(bearer.slice(7),request.params.deviceId);return reply.code(204).send();}
        catch(error){if(error instanceof DomainError)return reply.code(error.statusCode).send({code:error.code,message:error.message});throw error;}
      });
    }
    if(desktopPreferences){
      app.get('/v1/me/desktop-preferences',async(request,reply)=>{
        const bearer=request.headers.authorization;
        if(!bearer?.startsWith('Bearer '))return reply.code(401).send({code:'UNAUTHENTICATED'});
        try{return await desktopPreferences.read(await auth.authenticate(bearer.slice(7)));}
        catch(error){if(error instanceof DomainError)return reply.code(error.statusCode).send({code:error.code,message:error.message});throw error;}
      });
      app.put<{Body:DesktopPreferencesInput}>('/v1/me/desktop-preferences',{schema:{body:{
        type:'object',additionalProperties:false,required:['shortcut','onHide','expectedVersion'],properties:{
          shortcut:{type:'string',enum:privacyShortcuts},onHide:{type:'string',enum:privacyHideActions},
          expectedVersion:{type:'integer',minimum:0,maximum:2147483646}}}
      }},async(request,reply)=>{
        const bearer=request.headers.authorization;
        if(!bearer?.startsWith('Bearer '))return reply.code(401).send({code:'UNAUTHENTICATED'});
        try{return await desktopPreferences.save(await auth.authenticate(bearer.slice(7)),request.body);}
        catch(error){if(error instanceof DomainError)return reply.code(error.statusCode).send({code:error.code,message:error.message});throw error;}
      });
    }
    if(configPublisher){
      const expectedReleaseId={anyOf:[{type:'string',format:'uuid'},{type:'null'}]};
      const versionedDraft={type:'object',additionalProperties:false,required:['values','expectedReleaseId'],
        properties:{values:{type:'object',additionalProperties:true},expectedReleaseId}};
      app.get('/v1/admin/config/releases',{config:{adminCapability:'config'}},async(_,reply)=>{
        try{return {releases:await configPublisher.releases()};}
        catch(error){if(error instanceof DomainError)return reply.code(error.statusCode).send({code:error.code,message:error.message});throw error;}
      });
      app.get('/v1/admin/config',{config:{adminCapability:'config'}},async(_,reply)=>{
        try{return await configPublisher.readView();}
        catch(error){if(error instanceof DomainError)return reply.code(error.statusCode).send({code:error.code,message:error.message});throw error;}
      });
      app.post<{Body:{values:Record<string,unknown>;expectedReleaseId:string|null}}>('/v1/admin/config/publish',{
        config:{adminCapability:'configWrite'},schema:{body:versionedDraft}
      },async(request,reply)=>{
        try{
          const principal=adminPrincipal(request);
          return await configPublisher.publishSystem(request.body.values,principal.userId,request.body.expectedReleaseId);
        }catch(error){if(error instanceof DomainError)return reply.code(error.statusCode).send({code:error.code,message:error.message});throw error;}
      });
      app.post<{Body:{values:Record<string,unknown>;expectedReleaseId:string|null}}>('/v1/admin/config/preview',{
        config:{adminCapability:'configWrite'},schema:{body:versionedDraft}
      },async(request,reply)=>{
        try{
          return await configPublisher.previewSystem(request.body.values,request.body.expectedReleaseId);
        }catch(error){if(error instanceof DomainError)return reply.code(error.statusCode).send({code:error.code,message:error.message});throw error;}
      });
      app.post<{Params:{releaseId:string};Body:{expectedReleaseId:string|null}}>('/v1/admin/config/releases/:releaseId/rollback',{
        config:{adminCapability:'configWrite'},schema:{params:{type:'object',required:['releaseId'],properties:{releaseId:{type:'string',format:'uuid'}}},
          body:{type:'object',additionalProperties:false,required:['expectedReleaseId'],properties:{expectedReleaseId}}}
      },async(request,reply)=>{
        try{const principal=adminPrincipal(request);
          return await configPublisher.restoreSystem(request.params.releaseId,principal.userId,request.body.expectedReleaseId);}
        catch(error){if(error instanceof DomainError)return reply.code(error.statusCode).send({code:error.code,message:error.message});throw error;}
      });
    }
    if(audit){
      const filters={type:'object',additionalProperties:false,properties:{actorId:{type:'string',format:'uuid'},
        action:{type:'string',minLength:1,maxLength:128},before:{type:'string',minLength:1,maxLength:100},
        limit:{type:'integer',minimum:1,maximum:50}}};
      app.get<{Querystring:AuditQuery}>('/v1/admin/audit',{config:{adminCapability:'audit'},schema:{querystring:filters}},async(request,reply)=>{
        try{return await audit.page(adminPrincipal(request),request.query);}
        catch(error){if(error instanceof DomainError)return reply.code(error.statusCode).send({code:error.code,message:error.message});throw error;}
      });
      app.post<{Body:AuditQuery}>('/v1/admin/audit/export',{config:{adminCapability:'auditExport'},schema:{body:filters}},async(request,reply)=>{
        try{
          const contents=await audit.exportPage(adminPrincipal(request),request.body);
          return reply.header('content-disposition','attachment; filename="raccoon-audit.json"').send(contents);
        }catch(error){if(error instanceof DomainError)return reply.code(error.statusCode).send({code:error.code,message:error.message});throw error;}
      });
    }
    if(roles){
      app.get('/v1/admin/permissions',{config:{adminCapability:'access'}},async(_,reply)=>{
        try{return {permissions:await roles.permissions()};}
        catch(error){if(error instanceof DomainError)return reply.code(error.statusCode).send({code:error.code,message:error.message});throw error;}
      });
      app.get('/v1/admin/users',{config:{adminCapability:'access'}},async(_,reply)=>{
        try{return {users:await roles.users()};}
        catch(error){if(error instanceof DomainError)return reply.code(error.statusCode).send({code:error.code,message:error.message});throw error;}
      });
      app.get<{Params:{userId:string}}>('/v1/admin/users/:userId/grants',{
        config:{adminCapability:'access'},schema:{params:{type:'object',required:['userId'],properties:{userId:{type:'string',format:'uuid'}}}}
      },async(request,reply)=>{
        try{const principal=adminPrincipal(request);
          return {grants:await roles.grantsForUser(principal,request.params.userId)};}
        catch(error){if(error instanceof DomainError)return reply.code(error.statusCode).send({code:error.code,message:error.message});throw error;}
      });
      app.get('/v1/admin/role-templates',{config:{adminCapability:'access'}},async(request,reply)=>{
        try{const principal=adminPrincipal(request);
          return {templates:await roles.templateList(principal)};}
        catch(error){if(error instanceof DomainError)return reply.code(error.statusCode).send({code:error.code,message:error.message});throw error;}
      });
      app.post<{Params:{userId:string};Body:{templateId:string;expectedEpoch:string}}>('/v1/admin/users/:userId/role-template',{
        config:{adminCapability:'access'},schema:{params:{type:'object',required:['userId'],properties:{userId:{type:'string',format:'uuid'}}},
          body:{type:'object',additionalProperties:false,required:['templateId','expectedEpoch'],
            properties:{templateId:{type:'string',enum:['SYSTEM_ADMIN','OPS','AUDITOR']},expectedEpoch:{type:'string',pattern:uint64Pattern}}}}
      },async(request,reply)=>{
        try{const principal=adminPrincipal(request);
          return await roles.applyTemplate(principal,request.params.userId,request.body.templateId,request.body.expectedEpoch);}
        catch(error){if(error instanceof DomainError)return reply.code(error.statusCode).send({code:error.code,message:error.message});throw error;}
      });
      app.get<{Querystring:{userId:string;permissionCode:string}}>('/v1/admin/grants/assignable-libraries',{
        config:{adminCapability:'access'},schema:{querystring:{type:'object',additionalProperties:false,required:['userId','permissionCode'],
          properties:{userId:{type:'string',format:'uuid'},permissionCode:{type:'string',enum:['knowledge.read','knowledge.manage']}}}}
      },async(request,reply)=>{
        try{const principal=adminPrincipal(request);
          return {libraries:await roles.assignableLibraries(principal,request.query.userId,request.query.permissionCode)};}
        catch(error){if(error instanceof DomainError)return reply.code(error.statusCode).send({code:error.code,message:error.message});throw error;}
      });
      for(const action of ['grant','revoke'] as const)app.post<{Body:GrantRequest}>('/v1/admin/grants'+(action==='revoke'?'/revoke':''),{
        config:{adminCapability:'access'},schema:{body:{type:'object',additionalProperties:false,required:['userId','permissionCode'],
          properties:{userId:{type:'string',format:'uuid'},permissionCode:{type:'string',pattern:'^[a-z][a-z0-9._-]{1,127}$'},
            scope:{type:'string',enum:['SYSTEM','TENANT','SELF','ASSIGNED_KBS']},
            kbIds:{type:'array',minItems:1,maxItems:20,uniqueItems:true,items:{type:'string',format:'uuid'}}}}}
      },async(request,reply)=>{
        try{const principal=adminPrincipal(request);
          await roles[action](principal,request.body);return reply.code(204).send();}
        catch(error){if(error instanceof DomainError)return reply.code(error.statusCode).send({code:error.code,message:error.message});throw error;}
      });
    }
    app.post<{Body?:{refreshToken?:string}}>('/v1/auth/logout',async(request,reply)=>{
      const bearer=request.headers.authorization;
      if(!bearer?.startsWith('Bearer '))return reply.code(401).send({code:'UNAUTHENTICATED'});
      try{await auth.logout(bearer.slice(7),request.body?.refreshToken);return reply.code(204).send();}
      catch(error){if(error instanceof DomainError)return reply.code(error.statusCode).send({code:error.code,message:error.message});throw error;}
    });
    if(meetings){
      for(const action of lifecycleActions){
        app.post<{Params:{meetingId:string};Body:LifecycleInput}>(`/v1/meetings/:meetingId(^[0-9a-f-]{36})::${action}`,{
          schema:{params:{type:'object',required:['meetingId'],properties:{meetingId:{type:'string',format:'uuid'}}},
            body:{type:'object',additionalProperties:false,required:['commandId','expectedRowVersion'],properties:{
              commandId:{type:'string',format:'uuid'},expectedRowVersion:{type:'string',pattern:uint64Pattern}}}}
        },async(request,reply)=>{
          const bearer=request.headers.authorization;
          if(!bearer?.startsWith('Bearer '))return reply.code(401).send({code:'UNAUTHENTICATED'});
          try{return await meetings.transition(await auth.authenticate(bearer.slice(7)),request.params.meetingId,action,request.body);}
          catch(error){if(error instanceof DomainError)return reply.code(error.statusCode).send({code:error.code,message:error.message});throw error;}
        });
      }
      app.post<{Body:CreateMeeting}>('/v1/meetings',{schema:{body:{type:'object',additionalProperties:false,
        required:['commandId','title','consentVersion'],properties:{commandId:{type:'string',format:'uuid'},
          title:{type:'string',minLength:1,maxLength:120},consentVersion:{type:'string',const:meetingConsentVersion}}}}},async(request,reply)=>{
        const bearer=request.headers.authorization;
        if(!bearer?.startsWith('Bearer '))return reply.code(401).send({code:'UNAUTHENTICATED'});
        try{return await meetings.create(await auth.authenticate(bearer.slice(7)),request.body);}
        catch(error){if(error instanceof DomainError)return reply.code(error.statusCode).send({code:error.code,message:error.message});throw error;}
      });
      app.get('/v1/meetings',async(request,reply)=>{
        const bearer=request.headers.authorization;
        if(!bearer?.startsWith('Bearer '))return reply.code(401).send({code:'UNAUTHENTICATED'});
        try{return {meetings:await meetings.list(await auth.authenticate(bearer.slice(7)))};}
        catch(error){if(error instanceof DomainError)return reply.code(error.statusCode).send({code:error.code,message:error.message});throw error;}
      });
    }
    if(summaries){
      const params={type:'object',required:['meetingId'],properties:{meetingId:{type:'string',format:'uuid'}}};
      app.get<{Params:{meetingId:string}}>('/v1/meetings/:meetingId/summary',{schema:{params}},async(request,reply)=>{
        const bearer=request.headers.authorization;
        if(!bearer?.startsWith('Bearer '))return reply.code(401).send({code:'UNAUTHENTICATED'});
        reply.header('Cache-Control','no-store');
        try{return await summaries.view(await auth.authenticate(bearer.slice(7)),request.params.meetingId);}
        catch(error){if(error instanceof DomainError)return reply.code(error.statusCode).send({code:error.code,message:error.message});throw error;}
      });
      app.post<{Params:{meetingId:string};Body:{format:'markdown'|'json';sections:SummarySection[]}}>('/v1/meetings/:meetingId/summary/export-preview',{
        schema:{params,body:{type:'object',additionalProperties:false,required:['format','sections'],properties:{
          format:{type:'string',enum:['markdown','json']},sections:{type:'array',minItems:1,maxItems:4,uniqueItems:true,
            items:{type:'string',enum:summarySections}}}}}
      },async(request,reply)=>{
        const bearer=request.headers.authorization;
        if(!bearer?.startsWith('Bearer '))return reply.code(401).send({code:'UNAUTHENTICATED'});
        reply.header('Cache-Control','no-store');
        try{return await summaries.preview(await auth.authenticate(bearer.slice(7)),request.params.meetingId,request.body.format,request.body.sections);}
        catch(error){if(error instanceof DomainError)return reply.code(error.statusCode).send({code:error.code,message:error.message});throw error;}
      });
    }
    if(events){
      const meetingIdParam={type:'string',format:'uuid'};
      const eventAuth=auth;
      const syncRead=<P extends {meetingId:string},Q>(path:string,schema:object,read:(p:Awaited<ReturnType<typeof eventAuth.authenticate>>,params:P,query:Q)=>Promise<unknown>)=>{
        app.get<{Params:P;Querystring:Q}>(`/v1/meetings/:meetingId/${path}`,{schema},async(request,reply)=>{
          const bearer=request.headers.authorization;
          if(!bearer?.startsWith('Bearer '))return reply.code(401).send({code:'UNAUTHENTICATED'});
          reply.header('Cache-Control','no-store');
          try{return await read(await eventAuth.authenticate(bearer.slice(7)),request.params as P,request.query as Q);}
          catch(error){if(error instanceof DomainError)return reply.code(error.statusCode).send({code:error.code,message:error.message});throw error;}
        });
      };
      const paramsFor=(key:string)=>({type:'object',required:['meetingId',key],properties:{meetingId:meetingIdParam,[key]:meetingIdParam}});
      syncRead<{meetingId:string;producerId:string},{epoch:string}>('producers/:producerId/cursor',{
        params:paramsFor('producerId'),querystring:{type:'object',required:['epoch'],additionalProperties:false,
          properties:{epoch:{type:'string',pattern:uint64Pattern}}}
      },(p,params,q)=>events.cursor(p,params.meetingId,params.producerId,q.epoch));
      syncRead<{meetingId:string;eventId:string},unknown>('event-receipts/:eventId',{params:paramsFor('eventId')},
        (p,params)=>events.receipt(p,params.meetingId,params.eventId));
      if(events.syncProjection){
        syncRead<{meetingId:string;batchId:string},unknown>('batch-receipts/:batchId',{params:paramsFor('batchId')},
          (p,params)=>events.batchReceipt(p,params.meetingId,params.batchId));
        syncRead<{meetingId:string},{afterSegmentId?:string;limit?:number}>('transcript',{
          params:{type:'object',required:['meetingId'],properties:{meetingId:meetingIdParam}},
          querystring:{type:'object',additionalProperties:false,properties:{afterSegmentId:{type:'string',maxLength:128},
            limit:{type:'integer',minimum:1,maximum:16}}}
        },(p,params,q)=>events.transcript(p,params.meetingId,q.afterSegmentId??'',q.limit??8));
      }
      app.get<{Params:{meetingId:string};Querystring:{afterSeq?:string;after?:string;limit?:string}}>('/v1/meetings/:meetingId/events',{
        schema:{params:{type:'object',required:['meetingId'],properties:{meetingId:{type:'string',format:'uuid'}}},
          querystring:{type:'object',additionalProperties:false,properties:{afterSeq:{type:'string',pattern:uint64Pattern},
            after:{type:'string',pattern:uint64Pattern},limit:{type:'string',pattern:'^\\d{1,3}$'}}}}
      },async(request,reply)=>{
        const bearer=request.headers.authorization;
        if(!bearer?.startsWith('Bearer '))return reply.code(401).send({code:'UNAUTHENTICATED'});
        try{
          const principal=await auth.authenticate(bearer.slice(7));
          const {afterSeq,after,limit}=request.query;
          if(afterSeq!==undefined&&after!==undefined&&afterSeq!==after)throw new DomainError('INVALID_EVENT_CURSOR','补拉游标不一致');
          return await events.readAfter(principal,request.params.meetingId,afterSeq??after??'0',limit===undefined?32:Number(limit));
        }catch(error){if(error instanceof DomainError)return reply.code(error.statusCode).send({code:error.code,message:error.message});throw error;}
      });
      app.post<{Params:{meetingId:string};Body:{batchId:string;events:MeetingEventInput[]}}>('/v1/meetings/:meetingId/events::append',{
        schema:{params:{type:'object',required:['meetingId'],properties:{meetingId:{type:'string',format:'uuid'}}},
          body:{type:'object',additionalProperties:false,required:['batchId','events'],properties:{
            batchId:{type:'string',format:'uuid'},events:{type:'array',minItems:1,maxItems:100,items:{
            type:'object',additionalProperties:false,required:['eventId','meetingId','producerId','producerEpoch','producerSeq','kind','payload'],properties:{
              eventId:{type:'string',format:'uuid'},meetingId:{type:'string',format:'uuid'},producerId:{type:'string',format:'uuid'},
              producerEpoch:{type:'string',pattern:uint64Pattern},producerSeq:{type:'string',pattern:uint64Pattern},
              kind:{type:'string',enum:clientMeetingKinds},payload:{type:'object'}
            }}}}}}
      },async(request,reply)=>{
        const bearer=request.headers.authorization;
        if(!bearer?.startsWith('Bearer '))return reply.code(401).send({code:'UNAUTHENTICATED'});
        try{
          if(request.body.events.some(e=>e.meetingId!==request.params.meetingId)||request.body.batchId!==request.body.events[0]?.eventId)
            throw new DomainError('INVALID_EVENT_BATCH','会议或批次标识不匹配');
          const principal=await auth.authenticate(bearer.slice(7));return await events.commitBatch(principal,request.body.events,request.body.batchId);
        }catch(error){if(error instanceof DomainError)return reply.code(error.statusCode).send({code:error.code,message:error.message});throw error;}
      });
    }
  }
  // Business routes remain unavailable until their authorization and audit guards are wired.
  return app;
}
