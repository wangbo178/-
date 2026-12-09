export interface MeetingEventInput{
  eventId:string;meetingId:string;producerId:string;producerEpoch:string;producerSeq:string;
  kind:string;payload:Record<string,unknown>;
}
export interface MeetingEvent extends Omit<MeetingEventInput,'meetingId'>{
  eventSeq:string;createdAt:string;
}
export interface EventAck{eventId:string;eventSeq:string}
export interface EventPage{events:MeetingEvent[];lastEventSeq:string;rowVersion:string;status:string}
export interface BatchReceipt{batchId:string;acks:EventAck[]}
export interface ProducerCursor{producerId:string;producerEpoch:string;lastProducerSeq:string}
export interface TranscriptSegment{segmentId:string;revision:number;source:string;startMs:number;endMs:number;text:string;eventSeq:string}
export interface TranscriptPage{segments:TranscriptSegment[];nextAfterSegmentId:string|null}
export interface MeetingHeader{meetingId:string;title:string;status:string;lastEventSeq:string;startedAt:string;rowVersion:string;lifecycleAvailable:boolean}
export const lifecycleActions=['pause','resume','end','retry-summary'] as const;
export type LifecycleAction=typeof lifecycleActions[number];
export interface LifecycleInput{commandId:string;expectedRowVersion:string}
export interface LifecycleAck extends EventAck{status:string;rowVersion:string}
export const meetingConsentVersion='cloud-event-storage-v1';
export const uint64Max=18_446_744_073_709_551_615n;
export const uint64Pattern='^(0|[1-9][0-9]{0,19})$';
const uint64Regex=new RegExp(uint64Pattern);
export function isUint64(value:unknown):value is string{
  return typeof value==='string'&&uint64Regex.test(value)&&BigInt(value)<=uint64Max;
}
export function isUuid(value:unknown):value is string{
  return typeof value==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
}
