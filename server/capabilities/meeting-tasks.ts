import type {Pool,RowDataPacket} from 'mysql2/promise';
import type {CapabilityManifest} from '../../contracts/capabilities.js';
import {DomainError} from '../../contracts/errors.js';
import type {AuthService} from '../authz/auth-service.js';
import {append,verifyMeetingGrants} from '../data/meeting-writes.js';
import type {BudgetService} from '../data/budget-service.js';
import {CapabilityExecutions,type CapabilityAdapter,type CapabilityRuntimeLookup,type CapabilityCatalog} from './executions.js';
import {CapabilityRegistry} from './registry.js';

export const meetingTaskName='tool/record-meeting-task@1.0.0';
export const meetingTaskManifest:CapabilityManifest={id:'record-meeting-task',entry:'record',version:'1.0.0',
  sideEffect:'WRITE_EXTERNAL',platform:'server',timeoutMs:5000,maxOutputBytes:512,networkAllowlist:[],fileScopes:[],credentialRefs:[],
  artifactHash:'8af71732251390139151cad33c479a6c9981359119191ad2712a8c284f516aed',
  inputSchema:{type:'object',properties:{text:{type:'string',minLength:1,maxLength:550}},required:['text'],additionalProperties:false},
  outputSchema:{type:'object',properties:{eventId:{type:'string',minLength:36,maxLength:36},eventSeq:{type:'string',minLength:1,maxLength:20}},
    required:['eventId','eventSeq'],additionalProperties:false}};
// Reviewed identity of the built-in manifest. No manifest or URL can be provided by a request.
const releaseHash='c76e41963fa228c10ad24702a3d6b7656b3b675fb7711753bc5ab44e1e3b341d';

export function meetingTaskExecutions(pool:Pool,auth:AuthService,budget?:BudgetService,remote?:CapabilityRuntimeLookup,remoteCatalog?:CapabilityCatalog){
  const registry=new CapabilityRegistry(new Map([[meetingTaskName,releaseHash]]),new Set());
  registry.register({kind:'tool'},meetingTaskManifest);
  const encode=(value:object)=>Buffer.from(JSON.stringify(value));
  const adapter:CapabilityAdapter={releaseHash,
    preview(_,input){
      const {text} = input as {text:string};
      if(!text.trim()||/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text))
        throw new DomainError('CAPABILITY_INPUT_INVALID','请输入有效的待办内容');
      return {target:'当前会议的云端备注',description:`添加一条待办：${text}`,maxCostMicros:'0'};
    },
    async allow(db,c,_,phase){
      if(phase!=='reconcile')await verifyMeetingGrants(db,{userId:c.actorId,tenantId:c.tenantId,enabled:true,grants:[]},['meeting.event.write'],true);
    },
    async run(c,input,signal){
      const db=await pool.getConnection();
      try{
        await db.beginTransaction();
        const [ms]=await db.execute<RowDataPacket[]>(`SELECT owner_id,tenant_id,status,CAST(last_event_seq AS CHAR) AS seq
          FROM meetings WHERE meeting_id=? FOR UPDATE`,[c.meetingId]);
        const meeting=ms[0];
        const [executions]=await db.execute<RowDataPacket[]>(`SELECT 1 FROM capability_executions e JOIN analysis_leases l ON l.meeting_id=e.meeting_id
          AND l.lease_epoch=e.lease_epoch AND l.owner_device_id=e.lease_owner_id AND l.lease_until>UTC_TIMESTAMP(3)
          JOIN auth_devices d ON d.device_id=e.device_id AND d.user_id=e.actor_id AND d.revoked_at IS NULL AND d.expires_at>UTC_TIMESTAMP(3)
          WHERE e.execution_id=? AND e.meeting_id=? AND e.actor_id=? AND e.state='DISPATCHED' AND e.work_until>UTC_TIMESTAMP(3) FOR UPDATE`,
          [c.executionId,c.meetingId,c.actorId]);
        if(signal.aborted||!meeting||meeting.owner_id!==c.actorId||meeting.tenant_id!==c.tenantId||meeting.status!=='ACTIVE'||!executions.length){
          await db.rollback();return {state:'notApplied'};
        }
        try{await adapter.allow(db,c,{target:'',description:'',maxCostMicros:'0'},'dispatch');}
        catch(error){if(!(error instanceof DomainError))throw error;await db.rollback();return {state:'notApplied'};}
        const [existing]=await db.execute<RowDataPacket[]>('SELECT 1 FROM meeting_events WHERE meeting_id=? AND event_id=?',[c.meetingId,c.executionId]);
        if(existing.length){await db.rollback();return {state:'unknown'};}
        const {eventSeq,eventId}=await append(db,c.meetingId,meeting.seq,c.executionId,'meeting.note',
          {text:'待办：'+(input as {text:string}).text,toolExecutionId:c.executionId});
        signal.throwIfAborted();await db.commit();return {state:'applied',bytes:encode({eventId,eventSeq})};
      }catch(error){try{await db.rollback();}catch{db.destroy();}throw error;}finally{db.release();}
    },
    async check(c,_,signal){
      signal.throwIfAborted();
      const [rows]=await pool.execute<RowDataPacket[]>(`SELECT CAST(event_seq AS CHAR) AS seq,producer_id,kind,
        JSON_UNQUOTE(JSON_EXTRACT(payload_json,'$.toolExecutionId')) AS tool_id FROM meeting_events WHERE meeting_id=? AND event_id=?`,
        [c.meetingId,c.executionId]);
      const row=rows[0];
      if(!row)return {executionId:c.executionId,state:'notApplied'};
      if(row.producer_id!==c.meetingId||row.kind!=='meeting.note'||row.tool_id!==c.executionId)return {executionId:c.executionId,state:'unknown'};
      return {executionId:c.executionId,state:'applied',bytes:encode({eventId:c.executionId,eventSeq:row.seq})};
    },
  };
  return new CapabilityExecutions(pool,auth,registry,new Map([[meetingTaskName,adapter]]),budget,remote,remoteCatalog);
}
