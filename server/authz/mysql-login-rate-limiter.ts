import {randomUUID} from 'node:crypto';
import type {Pool,PoolConnection,ResultSetHeader,RowDataPacket} from 'mysql2/promise';
import {isUuid} from '../../contracts/meeting-events.js';
import {activeCharges,loginBuckets,loginLimits,loginLimitUnavailable,retryFor,type Charge,type LoginLimiter,type LoginPermit} from './login-rate-limiter.js';

const epochSql="TIMESTAMPDIFF(MICROSECOND,'1970-01-01 00:00:00',UTC_TIMESTAMP(3)) DIV 1000";
const keySql='SELECT pending_json FROM login_rate_buckets WHERE bucket_hash=? FOR UPDATE';
function charges(value:unknown):Charge[]{
  const parsed:unknown=typeof value==='string'?JSON.parse(value):value;
  if(!Array.isArray(parsed)||parsed.length>loginLimits.ip||parsed.some(x=>!x||!isUuid(x.id)||
    !Number.isSafeInteger(x.expires)||x.expires<=0)||new Set(parsed.map(x=>x.id)).size!==parsed.length)throw loginLimitUnavailable();
  return parsed;
}
async function dbNow(c:PoolConnection){
  const [rows]=await c.execute<RowDataPacket[]>('SELECT '+epochSql+' AS now_ms');
  const value=Number(rows[0]?.now_ms);
  if(!Number.isSafeInteger(value)||value<=0)throw loginLimitUnavailable();
  return value;
}
async function save(c:PoolConnection,key:Buffer,items:Charge[]){
  if(!items.length){await c.execute('DELETE FROM login_rate_buckets WHERE bucket_hash=?',[key]);return;}
  const expiry=Math.max(...items.map(x=>x.expires));
  await c.execute(`UPDATE login_rate_buckets SET pending_json=?,expires_at=TIMESTAMPADD(MICROSECOND,?,'1970-01-01 00:00:00.000')
    WHERE bucket_hash=?`,[JSON.stringify(items),expiry*1000,key]);
}

export class MysqlLoginRateLimiter implements LoginLimiter{
  constructor(private readonly pool:Pool){}
  async reserve(ip:string,email:string):Promise<LoginPermit>{
    const buckets=loginBuckets(ip,email),id=randomUUID();
    const retryAfterSeconds=await this.transaction(async c=>{
      const locked:Charge[][]=[];
      // Sort both keys throughout reserve and success so shared buckets cannot invert the lock order.
      for(const {key} of buckets){
        await c.execute(`INSERT INTO login_rate_buckets(bucket_hash,pending_json,expires_at) VALUES(?,'[]',UTC_TIMESTAMP(3))
          ON DUPLICATE KEY UPDATE bucket_hash=bucket_hash`,[key]);
        const [rows]=await c.execute<RowDataPacket[]>(keySql,[key]);
        locked.push(charges(rows[0]!.pending_json));
      }
      const now=await dbNow(c),current=locked.map(v=>activeCharges(v,now));
      const retry=Math.max(...buckets.map((b,i)=>retryFor(current[i]!,b.limit,now)));
      if(retry)return retry;
      for(const [i,{key}] of buckets.entries())await save(c,key,[...current[i]!,{id,expires:now+loginLimits.windowMs}]);
      return 0;
    },retry=>retry===0);
    if(retryAfterSeconds)return {allowed:false,retryAfterSeconds};
    return {allowed:true,succeed:()=>this.transaction(async c=>{
      const now=await dbNow(c);
      for(const {key} of buckets){
        const [rows]=await c.execute<RowDataPacket[]>(keySql,[key]);
        if(rows[0])await save(c,key,activeCharges(charges(rows[0].pending_json),now).filter(x=>x.id!==id));
      }
    })};
  }
  async pruneExpired(){
    const [r]=await this.pool.execute<ResultSetHeader>(`DELETE FROM login_rate_buckets WHERE expires_at<=UTC_TIMESTAMP(3)
      ORDER BY expires_at LIMIT 256`);
    return r.affectedRows;
  }
  private async transaction<T>(fn:(c:PoolConnection)=>Promise<T>,commit=(value:T)=>true):Promise<T>{
    for(let tries=0;;tries++){
      const c=await this.pool.getConnection();
      try{
        await c.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
        await c.beginTransaction();
        const result=await fn(c);
        if(commit(result))await c.commit();else await c.rollback();
        return result;
      }catch(error){
        try{await c.rollback();}catch{c.destroy();}
        if(tries>=1||(error as {code?:string})?.code!=='ER_LOCK_DEADLOCK')throw error;
      }finally{c.release();}
    }
  }
}
