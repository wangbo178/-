import {createHash,randomUUID} from 'node:crypto';
import {DomainError} from '../../contracts/errors.js';

export const loginLimits={windowMs:15*60_000,ip:20,account:8} as const;
export type Charge={id:string;expires:number};
export type LoginPermit={allowed:false;retryAfterSeconds:number}|{allowed:true;succeed():Promise<void>};
export interface LoginLimiter{reserve(ip:string,email:string):Promise<LoginPermit>}
export const normalizeEmail=(email:string)=>email.trim().toLowerCase();
export function loginBuckets(ip:string,email:string){
  const hash=(kind:string,value:string)=>createHash('sha256').update(kind+'\0'+value).digest();
  return [{key:hash('ip',ip),limit:loginLimits.ip},{key:hash('account',normalizeEmail(email)),limit:loginLimits.account}]
    .sort((a,b)=>Buffer.compare(a.key,b.key));
}
export const activeCharges=(charges:Charge[],now:number)=>charges.filter(c=>c.expires>now);
export function retryFor(charges:Charge[],limit:number,now:number){
  if(charges.length<limit)return 0;
  const sorted=charges.map(c=>c.expires).sort((a,b)=>a-b);
  return Math.max(1,Math.ceil((sorted[sorted.length-limit]!-now)/1000));
}
export const loginLimitUnavailable=()=>new DomainError('LOGIN_RATE_UNAVAILABLE','登录暂不可用，请稍后重试',503);

/** Compatibility for installations before the shared limiter migration. */
export class LoginRateLimiter implements LoginLimiter{
  private readonly buckets=new Map<string,Charge[]>();
  private nextPrune=0;
  async reserve(ip:string,email:string):Promise<LoginPermit>{
    const now=Date.now();
    if(now>=this.nextPrune){
      this.nextPrune=now+30_000;
      for(const [key,charges] of this.buckets)if(!activeCharges(charges,now).length)this.buckets.delete(key);
    }
    const buckets=loginBuckets(ip,email).map(({key,limit})=>({key:key.toString('hex'),limit}));
    const current=buckets.map(({key,limit})=>({key,limit,charges:activeCharges(this.buckets.get(key)??[],now)}));
    const retry=Math.max(...current.map(b=>retryFor(b.charges,b.limit,now)));
    if(retry)return {allowed:false,retryAfterSeconds:retry};
    if(this.buckets.size+current.filter(b=>!this.buckets.has(b.key)).length>20_000)throw loginLimitUnavailable();
    const charge={id:randomUUID(),expires:now+loginLimits.windowMs};
    for(const b of current)this.buckets.set(b.key,[...b.charges,charge]);
    return {allowed:true,succeed:async()=>{
      for(const {key} of buckets){
        const left=this.buckets.get(key)?.filter(c=>c.id!==charge.id&&c.expires>Date.now());
        if(left?.length)this.buckets.set(key,left);else this.buckets.delete(key);
      }
    }};
  }
}
