import {randomUUID} from 'node:crypto';
import type {Pool,PoolConnection,RowDataPacket} from 'mysql2/promise';
import {DomainError} from '../../contracts/errors.js';
import {allInsightRefs,insightDigest,insightValue,sourceDigest,type Insight,type InsightRef,type InsightSource} from '../../contracts/insights.js';
import {isUint64,isUuid} from '../../contracts/meeting-events.js';
import type {ModelRequest} from '../../contracts/model-gateway.js';
import type {Principal} from '../authz/permissions.js';
import {lockMeeting,append} from './meeting-writes.js';
import {authorize} from '../authz/permissions.js';
import type {EvidenceStamp,KnowledgeRetrieval} from '../knowledge/retrieval.js';
import {ensureTranscriptProjection,prepareTranscriptProjection,readProjectedSources} from './transcript-projection.js';

const json=(data:unknown)=>typeof data==='string'?JSON.parse(data) as unknown:data;
const stale=()=>new DomainError('INSIGHT_STALE','建议的引用已变更，请重新分析',409);
type SavedSource=InsightSource&{eventSeq:string};
export type ConfirmItem={commandId:string;insightId:string;insightVersion:string;expectedRowVersion:'0';itemIndex:number;
  text:string;ownerText?:string|null;dueText?:string|null};
async function legacySources(db:Pick<Pool|PoolConnection,'query'>,meetingId:string,refs:readonly InsightRef[]){
  const [rows]=await db.query<RowDataPacket[]>(`SELECT payload_json,CAST(event_seq AS CHAR) AS seq FROM (
      SELECT payload_json,event_seq, ROW_NUMBER() OVER (PARTITION BY JSON_UNQUOTE(JSON_EXTRACT(payload_json,'$.segment_id'))
        ORDER BY CAST(JSON_UNQUOTE(JSON_EXTRACT(payload_json,'$.revision')) AS UNSIGNED) DESC, event_seq DESC) AS rn
      FROM meeting_events WHERE meeting_id=? AND kind IN ('transcript.final','transcript.revision') AND
        JSON_UNQUOTE(JSON_EXTRACT(payload_json,'$.segment_id')) IN (?)
    ) AS latest WHERE rn=1`,[meetingId,refs.map(r=>r.id)]);
  return rows;
}
function resolvedSources(rows:RowDataPacket[],refs:readonly InsightRef[]):SavedSource[]{
  const byId=new Map(rows.map(row=>{
    const p=json(row.payload_json) as Record<string,unknown>;
    return [p.segment_id,{payload:p,seq:String(row.seq)}] as const;
  }));
  return refs.map(ref=>{
    const hit=byId.get(ref.id),p=hit?.payload;
    if(!p||p.revision!==ref.revision||typeof p.source!=='string'||typeof p.text!=='string'||
      typeof p.start_ms!=='number'||typeof p.end_ms!=='number')throw stale();
    return {...ref,source:p.source,text:p.text,startMs:p.start_ms,endMs:p.end_ms,eventSeq:hit!.seq};
  });
}
export class Insights{
  constructor(private readonly pool:Pool,private readonly knowledge?:Pick<KnowledgeRetrieval,'verifyAnalysis'>,private readonly timedGrants=false,
    private readonly syncProjection=false){}
  private async sources(meetingId:string,refs:readonly InsightRef[],locked?:PoolConnection){
    if(!refs.length||refs.length>24||new Set(refs.map(r=>r.id)).size!==refs.length||
      refs.some(r=>!isUuid(r.id)||!Number.isSafeInteger(r.revision)||r.revision<1))throw stale();
    const db=locked??this.pool;
    if(!this.syncProjection)return resolvedSources(await legacySources(db,meetingId,refs),refs);
    if(locked)await ensureTranscriptProjection(locked,meetingId);
    else await prepareTranscriptProjection(this.pool,meetingId);
    return resolvedSources(await readProjectedSources(db,meetingId,refs.map(r=>r.id)),refs);
  }
  load(meetingId:string,refs:readonly InsightRef[]){return this.sources(meetingId,refs);}
  async receipt(p:Principal,r:ModelRequest,draft:Insight,context:readonly InsightSource[],knowledge:readonly EvidenceStamp[]=[]){
    if(draft.kind==='none')return;
    if(!allInsightRefs(draft).every(ref=>context.some(s=>s.id===ref.id&&s.revision===ref.revision)))throw stale();
    if(knowledge.length){
      const latest=await this.sources(r.meetingId,context);
      if(latest.some((item,i)=>sourceDigest(item)!==sourceDigest(context[i]!)))throw stale();
      await this.recheck(p,knowledge);
    }
    await this.pool.execute(`INSERT INTO audit_log(audit_id,actor_id,action_code,resource_type,resource_id,details_json)
      VALUES(?,?,'analysis.draft.ready','MODEL_TASK',?,?)`,[randomUUID(),p.userId,r.taskId,
      JSON.stringify({meetingId:r.meetingId,ownerId:r.ownerId,epoch:r.epoch,digest:insightDigest(draft),
        sources:context.map(s=>({id:s.id,revision:s.revision,digest:sourceDigest(s)})),...(knowledge.length?{knowledge}:{})})]);
  }
  private async recheck(p:Principal,stamps:unknown,transaction?:PoolConnection){
    if(!Array.isArray(stamps)||!stamps.length||stamps.length>3||!this.knowledge)throw stale();
    return this.knowledge.verifyAnalysis(p,stamps,transaction);
  }
  async knowledgeView(p:Principal,meetingId:string,taskId:string,checkOnly=false){
    if(!isUuid(meetingId)||!isUuid(taskId))throw stale();
    const [meeting]=await this.pool.execute<RowDataPacket[]>(`SELECT owner_id,tenant_id FROM meetings WHERE meeting_id=?
      AND owner_id=? AND tenant_id=?`,[meetingId,p.userId,p.tenantId]);
    if(!meeting.length)throw new DomainError('MEETING_NOT_FOUND','会议不存在',404);
    authorize(p,['meeting.read'],{ownerId:p.userId,tenantId:p.tenantId});
    const [events]=await this.pool.execute<RowDataPacket[]>(`SELECT payload_json FROM meeting_events WHERE meeting_id=?
      AND event_id=? AND kind='insight.knowledge_saved'`,[meetingId,taskId]);
    if(events[0]){
      const [privateRows]=await this.pool.execute<RowDataPacket[]>(`SELECT draft_json,sources_json FROM knowledge_insight_results
        WHERE task_id=? AND meeting_id=? AND actor_id=?`,[taskId,meetingId,p.userId]);
      if(!privateRows[0])throw stale();
      const draft=insightValue(json(privateRows[0].draft_json));
      const evidence=await this.recheck(p,json(privateRows[0].sources_json));
      const referenced=[...new Map(allInsightRefs(draft).map(x=>[x.id,x])).values()];
      await this.sources(meetingId,referenced);
      if(checkOnly)return {active:true};
      const [confirmations]=await this.pool.execute<RowDataPacket[]>(`SELECT payload_json FROM knowledge_insight_confirmations
        WHERE task_id=? ORDER BY item_index LIMIT 6`,[taskId]);
      await this.recheck(p,json(privateRows[0].sources_json));
      return {draft,sources:draft.kind==='deep'?evidence.filter(e=>draft.knowledgeRefs?.includes(e.chunkId)):[],
        confirmed:confirmations.map(x=>json(x.payload_json))};
    }
    const [drafts]=await this.pool.execute<RowDataPacket[]>(`SELECT details_json FROM audit_log WHERE actor_id=? AND action_code='analysis.draft.ready'
      AND resource_type='MODEL_TASK' AND resource_id=? AND JSON_UNQUOTE(JSON_EXTRACT(details_json,'$.meetingId'))=?
      AND created_at>=TIMESTAMPADD(MINUTE,-10,CURRENT_TIMESTAMP(3))`,[p.userId,taskId,meetingId]);
    if(drafts.length!==1)throw stale();
    const proof=json(drafts[0]!.details_json) as {knowledge:unknown;sources?:Array<InsightRef&{digest:string}>};
    const evidence=await this.recheck(p,proof.knowledge);
    if(!Array.isArray(proof.sources))throw stale();
    const latest=await this.sources(meetingId,proof.sources);
    if(latest.some((item,i)=>sourceDigest(item)!==proof.sources![i]!.digest))throw stale();
    return checkOnly?{active:true}:{sources:evidence};
  }
  async publish(p:Principal,meetingId:string,input:{taskId:string;ownerId:string;epoch:string;draft:unknown}){
    const {taskId,ownerId,epoch}=input, draft=insightValue(input.draft),digest=insightDigest(draft);
    if(!isUuid(meetingId)||!isUuid(taskId)||!isUuid(ownerId)||!isUint64(epoch)||epoch==='0'||draft.kind==='none')
      throw new DomainError('INVALID_INSIGHT','无效的建议发布请求',422);
    const c=await this.pool.getConnection();
    try{
      await c.beginTransaction();
      const meeting=await lockMeeting(c,p,meetingId,this.timedGrants);
      const [replay]=await c.execute<RowDataPacket[]>(`SELECT kind,CAST(event_seq AS CHAR) AS seq,payload_json FROM meeting_events WHERE meeting_id=? AND event_id=?`,
        [meetingId,taskId]);
      if(replay.length){
        const secured=replay[0]!.kind==='insight.knowledge_saved';
        let saved=json(replay[0]!.payload_json);
        if(secured){
          const [rows]=await c.execute<RowDataPacket[]>(`SELECT draft_json,sources_json FROM knowledge_insight_results
            WHERE task_id=? AND meeting_id=? AND actor_id=?`,[taskId,meetingId,p.userId]);
          if(!rows[0])throw stale();
          await this.recheck(p,json(rows[0].sources_json),c);
          saved=json(rows[0].draft_json);
        }
        if(!secured&&replay[0]!.kind!=='insight.published'||insightDigest(insightValue(saved))!==digest)
          throw new DomainError('IDEMPOTENCY_CONFLICT','分析任务已被其他结果使用',409);
        await c.commit();return {eventId:taskId,eventSeq:String(replay[0]!.seq)};
      }
      if(meeting.status!=='ACTIVE')throw new DomainError('MEETING_NOT_ACTIVE','会议未运行',409);
      const [leases]=await c.execute<RowDataPacket[]>(`SELECT 1 FROM analysis_leases WHERE meeting_id=? AND owner_device_id=?
        AND lease_epoch=CAST(? AS UNSIGNED) AND lease_until>UTC_TIMESTAMP(3) FOR UPDATE`,[meetingId,ownerId,epoch]);
      if(!leases.length)throw new DomainError('LEASE_FENCED','旧租约无法保存建议',409);
      const [receipts]=await c.execute<RowDataPacket[]>(`SELECT details_json FROM audit_log WHERE actor_id=? AND action_code='analysis.draft.ready'
        AND resource_type='MODEL_TASK' AND resource_id=? AND JSON_UNQUOTE(JSON_EXTRACT(details_json,'$.meetingId'))=?
        AND created_at>=TIMESTAMPADD(MINUTE,-10,CURRENT_TIMESTAMP(3))`,[p.userId,taskId,meetingId]);
      const proof=receipts.length===1?json(receipts[0]!.details_json) as Record<string,unknown>:undefined;
      if(!proof||proof.meetingId!==meetingId||proof.ownerId!==ownerId||proof.epoch!==epoch||proof.digest!==digest)
        throw new DomainError('INSIGHT_RECEIPT_MISMATCH','没有匹配的模型结果回执',409);
      // Event appends also take the meeting lock; referenced revisions cannot change
      // between this query and the insertion of the official suggestion.
      if(!Array.isArray(proof.sources))throw stale();
      const expected=proof.sources as (InsightRef&{digest:string})[];
      const latest=await this.sources(meetingId,expected,c);
      if(latest.some((row,i)=>sourceDigest(row)!==expected[i]!.digest))throw stale();
      const restricted=Object.hasOwn(proof,'knowledge');
      if(restricted){
        const refs=await this.recheck(p,proof.knowledge,c);
        await c.execute(`INSERT INTO knowledge_insight_results(task_id,meeting_id,actor_id,draft_json,sources_json) VALUES(?,?,?,?,?)`,
          [taskId,meetingId,p.userId,JSON.stringify(draft),JSON.stringify(proof.knowledge)]);
        await c.query(`INSERT INTO knowledge_insight_documents(task_id,document_id) VALUES ?`,
          [[...new Set(refs.map(x=>x.documentId))].map(documentId=>[taskId,documentId])]);
      }
      if(!restricted&&draft.kind==='deep'&&draft.knowledgeRefs?.length)throw stale();
      const ack=await append(c,meetingId,String(meeting.seq),taskId,restricted?'insight.knowledge_saved':'insight.published',
        restricted?{knowledgeRestricted:true}:draft);
      await c.execute(`INSERT INTO audit_log(audit_id,actor_id,action_code,resource_type,resource_id,details_json)
        VALUES(?,?,'analysis.insight.publish','MEETING',?,?)`,[randomUUID(),p.userId,meetingId,
        JSON.stringify({taskId,eventSeq:ack.eventSeq,refCount:draft.refs.length,sources:expected})]);
      await c.commit();return ack;
    }catch(error){await c.rollback();throw error;}finally{c.release();}
  }
  async confirm(p:Principal,meetingId:string,kind:'decision'|'action',input:ConfirmItem){
    const {commandId,insightId,insightVersion,itemIndex}=input;
    const text=typeof input.text==='string'?input.text.trim():'';
    if(!isUuid(meetingId)||!isUuid(commandId)||!isUuid(insightId)||!isUint64(insightVersion)||insightVersion==='0'||
      input.expectedRowVersion!=='0'||!Number.isInteger(itemIndex)||itemIndex<0||itemIndex>=6||!text||text.length>600)
      throw new DomainError('INVALID_CONFIRMATION','确认参数无效',422);
    const optional=(v:unknown)=>{
      if(v===null||v===undefined)return null;
      if(typeof v!=='string'||v.length>120)throw new DomainError('INVALID_CONFIRMATION','负责人或截止时间无效',422);
      return v.trim()||null;
    };
    if(kind==='decision'&&(input.ownerText!==undefined||input.dueText!==undefined))
      throw new DomainError('INVALID_CONFIRMATION','决策不接受负责人或截止时间',422);
    const changed=kind==='action'?{ownerText:optional(input.ownerText),dueText:optional(input.dueText)}:{};
    const eventKind=kind+'.confirmed';
    const c=await this.pool.getConnection();
    try{
      await c.beginTransaction();
      const meeting=await lockMeeting(c,p,meetingId,this.timedGrants);
      const [original]=await c.execute<RowDataPacket[]>(`SELECT kind,payload_json,CAST(event_seq AS CHAR) AS seq
        FROM meeting_events WHERE meeting_id=? AND event_id=?`,[meetingId,commandId]);
      const fields={insightId,insightVersion,itemIndex,text,...changed};
      if(original.length){
        const secure=original[0]!.kind===kind+'.knowledge_confirmed';
        let old=json(original[0]!.payload_json) as Record<string,unknown>;
        if(secure){
          const [prior]=await c.execute<RowDataPacket[]>(`SELECT x.payload_json,k.sources_json
            FROM knowledge_insight_confirmations x JOIN knowledge_insight_results k ON k.task_id=x.task_id
            WHERE x.command_id=? AND k.meeting_id=? AND k.actor_id=?`,[commandId,meetingId,p.userId]);
          if(!prior[0])throw stale();
          await this.recheck(p,json(prior[0].sources_json),c);
          old=json(prior[0].payload_json) as Record<string,unknown>;
        }
        if(!secure&&original[0]!.kind!==eventKind||Object.entries(fields).some(([key,value])=>old[key]!==value))
          throw new DomainError('IDEMPOTENCY_CONFLICT','该确认命令已被其他内容使用',409);
        await c.commit();return {eventId:commandId,eventSeq:String(original[0]!.seq)};
      }
      if(!['ACTIVE','PAUSED','ENDED'].includes(meeting.status))throw new DomainError('MEETING_NOT_ACTIVE','会议暂不可确认事项',409);
      const [published]=await c.execute<RowDataPacket[]>(`SELECT payload_json,kind FROM meeting_events WHERE meeting_id=? AND event_id=?
        AND event_seq=CAST(? AS UNSIGNED) AND kind IN ('insight.published','insight.knowledge_saved')`,[meetingId,insightId,insightVersion]);
      if(!published.length)throw stale();
      const protectedResult=published[0]!.kind==='insight.knowledge_saved';
      let draftBody=json(published[0]!.payload_json);
      if(protectedResult){
        const [privateRows]=await c.execute<RowDataPacket[]>(`SELECT draft_json,sources_json FROM knowledge_insight_results
          WHERE task_id=? AND meeting_id=? AND actor_id=?`,[insightId,meetingId,p.userId]);
        if(!privateRows[0])throw stale();
        await this.recheck(p,json(privateRows[0].sources_json),c);
        draftBody=json(privateRows[0].draft_json);
      }
      const draft=insightValue(draftBody);
      const item=draft.kind==='deep'?draft.items[itemIndex]:undefined;
      if(!item||item.kind!==kind)throw new DomainError('ITEM_NOT_FOUND','没有找到该候选事项',404);
      const [existing]=await c.execute<RowDataPacket[]>(`SELECT 1 FROM meeting_events WHERE meeting_id=? AND kind IN (?,?)
        AND JSON_UNQUOTE(JSON_EXTRACT(payload_json,'$.insightId'))=? AND
          CAST(JSON_UNQUOTE(JSON_EXTRACT(payload_json,'$.itemIndex')) AS UNSIGNED)=? LIMIT 1`,
        [meetingId,eventKind,kind+'.knowledge_confirmed',insightId,itemIndex]);
      if(existing.length)throw new DomainError('ITEM_ALREADY_CONFIRMED','该事项已经确认',409);
      const [audit]=await c.execute<RowDataPacket[]>(`SELECT details_json FROM audit_log WHERE resource_type='MEETING' AND resource_id=?
        AND action_code='analysis.insight.publish' AND JSON_UNQUOTE(JSON_EXTRACT(details_json,'$.taskId'))=?`,[meetingId,insightId]);
      const proof=audit.length===1?json(audit[0]!.details_json) as {sources?:Array<InsightRef&{digest:string}>}:undefined;
      const snapshot=await this.sources(meetingId,item.refs,c);
      if(!snapshot.every(s=>proof?.sources?.some(r=>r.id===s.id&&r.revision===s.revision&&r.digest===sourceDigest(s))))throw stale();
      const [clock]=await c.query<RowDataPacket[]>(`SELECT DATE_FORMAT(UTC_TIMESTAMP(3),'%Y-%m-%dT%H:%i:%s.%fZ') AS now`);
      const payload={...fields,rowVersion:'1',confirmedBy:p.userId,confirmedAt:String(clock[0]!.now),
        refs:snapshot.map(s=>({id:s.id,revision:s.revision,eventSeq:s.eventSeq}))};
      if(protectedResult)await c.execute(`INSERT INTO knowledge_insight_confirmations(command_id,task_id,item_index,payload_json)
        VALUES(?,?,?,?)`,[commandId,insightId,itemIndex,JSON.stringify(payload)]);
      const ack=await append(c,meetingId,String(meeting.seq),commandId,protectedResult?kind+'.knowledge_confirmed':eventKind,
        protectedResult?{knowledgeRestricted:true,insightId,insightVersion,itemIndex}:payload);
      await c.execute(`INSERT INTO audit_log(audit_id,actor_id,action_code,resource_type,resource_id,details_json)
        VALUES(?,?,?,'MEETING',?,?)`,[randomUUID(),p.userId,'analysis.'+eventKind,meetingId,
        JSON.stringify({commandId,insightId,itemIndex,eventSeq:ack.eventSeq})]);
      await c.commit();return ack;
    }catch(error){await c.rollback();throw error;}finally{c.release();}
  }
}
