import {Ajv} from 'ajv';
import {DomainError} from './errors.js';

export const PROTOCOL_VERSION = '1.0';
export const MAX_MESSAGE_BYTES = 1024 * 1024;
export interface Envelope {
  protocol_version: string; type: string; request_id: string;
  session_id: string; connection_id: string; sequence: number;
  payload: Record<string, unknown>;
}
const ajv = new Ajv({allErrors: true, strict: true});
const validate = ajv.compile({
  type:'object', additionalProperties:false,
  required:['protocol_version','type','request_id','session_id','connection_id','sequence','payload'],
  properties:{
    protocol_version:{type:'string',pattern:'^1\\.[0-9]+$'},
    type:{type:'string',minLength:1,maxLength:80},
    request_id:{type:'string',minLength:1,maxLength:128},
    session_id:{type:'string',maxLength:128},connection_id:{type:'string',minLength:1,maxLength:128},
    sequence:{type:'integer',minimum:1,maximum:Number.MAX_SAFE_INTEGER},payload:{type:'object'}
  }
});
export function decodeEnvelope(line: string): Envelope {
  if (Buffer.byteLength(line)>MAX_MESSAGE_BYTES) throw new DomainError('MESSAGE_TOO_LARGE','IPC消息超限');
  let value: unknown;
  try {value=JSON.parse(line);} catch {throw new DomainError('INVALID_JSON','IPC消息不是有效JSON');}
  if (!validate(value)) throw new DomainError('INVALID_ENVELOPE','IPC消息不符合协议');
  return value as Envelope;
}
export function textField(p:Record<string,unknown>, name:string, max=32000): string {
  const value=p[name];
  if (typeof value!=='string'||!value.trim()||value.length>max) throw new DomainError('INVALID_INPUT',`字段${name}无效`);
  return value;
}
