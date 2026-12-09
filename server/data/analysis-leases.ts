import type {Pool,RowDataPacket,ResultSetHeader} from 'mysql2/promise';
import {DomainError} from '../../contracts/errors.js';
import {isUint64,isUuid} from '../../contracts/meeting-events.js';

export class AnalysisLeases{
  constructor(private readonly pool:Pool){}
  async acquire(meetingId:string,deviceId:string,ttlSeconds=30):Promise<{epoch:string;leaseUntil:string}>{
    if(!isUuid(meetingId)||!isUuid(deviceId)||!Number.isInteger(ttlSeconds)||ttlSeconds<5||ttlSeconds>120)
      throw new DomainError('INVALID_LEASE','租约参数无效');
    const connection=await this.pool.getConnection();
    try{
      await connection.beginTransaction();
      // Serialize the first insertion against other claimants too.
      const [meetings]=await connection.execute<RowDataPacket[]>('SELECT status FROM meetings WHERE meeting_id=? FOR UPDATE',[meetingId]);
      if(meetings[0]?.status!=='ACTIVE')throw new DomainError('MEETING_NOT_ACTIVE','会议未运行',409);
      const [rows]=await connection.execute<RowDataPacket[]>(`SELECT owner_device_id,CAST(lease_epoch AS CHAR) AS lease_epoch,lease_until,
          lease_until<=UTC_TIMESTAMP(3) AS expired
        FROM analysis_leases WHERE meeting_id=? FOR UPDATE`,[meetingId]);
      const current=rows[0];let epoch:bigint;
      if(!current){
        epoch=1n;await connection.execute(`INSERT INTO analysis_leases(meeting_id,owner_device_id,lease_epoch,lease_until)
          VALUES(?,?,1,DATE_ADD(UTC_TIMESTAMP(3),INTERVAL ? SECOND))`,[meetingId,deviceId,ttlSeconds]);
      }else if(current.owner_device_id===deviceId&&!Boolean(current.expired)){
        epoch=BigInt(String(current.lease_epoch));
        await connection.execute(`UPDATE analysis_leases SET lease_until=DATE_ADD(UTC_TIMESTAMP(3),INTERVAL ? SECOND) WHERE meeting_id=?`,[ttlSeconds,meetingId]);
      }else if(Boolean(current.expired)){
        epoch=BigInt(String(current.lease_epoch))+1n;
        await connection.execute(`UPDATE analysis_leases SET owner_device_id=?,lease_epoch=?,lease_until=DATE_ADD(UTC_TIMESTAMP(3),INTERVAL ? SECOND) WHERE meeting_id=?`,
          [deviceId,epoch.toString(),ttlSeconds,meetingId]);
      }else throw new DomainError('LEASE_HELD','会议分析租约由其他设备持有',409);
      const [updated]=await connection.execute<RowDataPacket[]>(`SELECT DATE_FORMAT(lease_until,'%Y-%m-%dT%H:%i:%s.%fZ') AS lease_until
        FROM analysis_leases WHERE meeting_id=?`,[meetingId]);
      await connection.commit();return {epoch:epoch.toString(),leaseUntil:String(updated[0]!.lease_until)};
    }catch(error){await connection.rollback();throw error;}finally{connection.release();}
  }
  async renew(meetingId:string,deviceId:string,epoch:string,ttlSeconds=30):Promise<void>{
    if(!isUuid(meetingId)||!isUuid(deviceId)||!isUint64(epoch)||epoch==='0'||!Number.isInteger(ttlSeconds)||ttlSeconds<5||ttlSeconds>120)
      throw new DomainError('INVALID_LEASE','租约参数无效');
    const [result]=await this.pool.execute<ResultSetHeader>(`UPDATE analysis_leases SET lease_until=DATE_ADD(UTC_TIMESTAMP(3),INTERVAL ? SECOND)
      WHERE meeting_id=? AND owner_device_id=? AND lease_epoch=CAST(? AS UNSIGNED) AND lease_until>UTC_TIMESTAMP(3)`,[ttlSeconds,meetingId,deviceId,epoch]);
    if(result.affectedRows!==1)throw new DomainError('LEASE_LOST','分析租约已失效',409);
  }
  async assertOwner(meetingId:string,deviceId:string,epoch:string):Promise<void>{
    const [rows]=await this.pool.execute<RowDataPacket[]>(`SELECT 1 AS valid FROM analysis_leases WHERE meeting_id=? AND owner_device_id=?
      AND lease_epoch=CAST(? AS UNSIGNED) AND lease_until>UTC_TIMESTAMP(3)`,[meetingId,deviceId,epoch]);
    if(rows.length!==1)throw new DomainError('LEASE_FENCED','旧租约不能继续提交',409);
  }
  async release(meetingId:string,deviceId:string,epoch:string):Promise<void>{
    await this.pool.execute(`UPDATE analysis_leases SET lease_until=UTC_TIMESTAMP(3) WHERE meeting_id=? AND owner_device_id=?
      AND lease_epoch=CAST(? AS UNSIGNED)`,[meetingId,deviceId,epoch]);
  }
}
