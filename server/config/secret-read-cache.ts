import {DomainError} from '../../contracts/errors.js';
import {isUint64} from '../../contracts/meeting-events.js';
import {performance} from 'node:perf_hooks';

type Entry={stamp:string;bytes:Buffer;expiresAt:number;timeout:ReturnType<typeof setTimeout>};
const unavailable=()=>new DomainError('SECRET_NOT_AVAILABLE','敏感配置不可用',503);

export class SecretReadCache{
  private readonly entries=new Map<string,Entry>();
  private epoch=0n;
  private closed=false;
  constructor(private readonly ttl=8_000,private readonly capacity=16){}
  observe(value:unknown){
    if(!isUint64(value))throw unavailable();
    const next=BigInt(value);
    if(next<this.epoch)throw unavailable();
    if(next>this.epoch){this.clear();this.epoch=next;}
  }
  has(key:string){return !this.closed&&this.entries.has(key);}
  read(key:string,stamp:string){
    const value=this.entries.get(key);
    if(!value)return undefined;
    if(value.stamp!==stamp||value.expiresAt<=performance.now()){this.remove(key);return undefined;}
    return Buffer.from(value.bytes);
  }
  save(key:string,stamp:string,bytes:Buffer){
    if(this.closed||bytes.length>1024)return;
    this.remove(key);
    if(this.entries.size>=this.capacity)this.remove(this.entries.keys().next().value!);
    const timer=setTimeout(()=>this.remove(key),this.ttl).unref();
    this.entries.set(key,{stamp,bytes:Buffer.from(bytes),expiresAt:performance.now()+this.ttl,timeout:timer});
  }
  remove(key:string){
    const value=this.entries.get(key);
    if(!value)return;
    clearTimeout(value.timeout);value.bytes.fill(0);this.entries.delete(key);
  }
  clear(){for(const key of this.entries.keys())this.remove(key);}
  close(){this.closed=true;this.clear();}
}
