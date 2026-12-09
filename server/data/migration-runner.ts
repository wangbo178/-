import {createHash} from 'node:crypto';
import {DomainError} from '../../contracts/errors.js';

export type StepState='ABSENT'|'APPLIED'|'CONFLICT';
export interface MigrationStep {id:string;sql:string;verification?:string;reconcilable?:boolean;inspect(db:MigrationConnection):Promise<StepState>}
export interface Migration {version:number;name:string;steps:readonly MigrationStep[];maintenance?:true}
type StepReceipt={id:string;status:'STARTED'|'SUCCEEDED'|'RECOVERED';checksum:string|null};
export interface MigrationConnection {
  query(sql:string,params?:(string|number|boolean|null)[]):Promise<unknown>;
  acquireLock(name:string,timeoutSeconds:number):Promise<boolean>;
  releaseLock(name:string):Promise<void>;
  bootstrap?(createIfMissing:boolean):Promise<void>;
  history():Promise<{version:number;checksum:string;status:string}[]>;
  stepHistory(version:number):Promise<StepReceipt[]>;
  started(migration:Migration,checksum:string):Promise<void>;
  stepStarted(version:number,stepId:string,checksum:string):Promise<void>;
  stepCompleted(version:number,stepId:string,recovered:boolean):Promise<void>;
  completed(version:number):Promise<void>;
  failed(version:number):Promise<void>;
  controlVersion():Promise<number|null>;
}
export interface MigrationPlanItem{version:number;name:string;checksum:string;state:string;maintenance?:true;
  steps:readonly {id:string;state:StepState;receipt:StepReceipt['status']|null}[]}
export function migrationChecksum(m:Migration):string{
  return createHash('sha256').update(JSON.stringify([m.version,m.name,m.steps.map(s=>[s.id,s.sql,s.verification??''])])).digest('hex');
}
function stepChecksum(checksum:string,stepId:string):string{
  return createHash('sha256').update(JSON.stringify([checksum,stepId])).digest('hex');
}
function reconciliationRequired():never{
  throw new DomainError('MIGRATION_RECONCILIATION_REQUIRED','迁移需要恢复核对');
}
function drift():never{
  throw new DomainError('SCHEMA_DRIFT','实际数据库结构与账本不一致');
}
function maintenanceRequired():never{
  throw new DomainError('MIGRATION_REQUIRES_WINDOW','迁移包含会阻塞写入的索引操作，请在维护窗口执行');
}

export class MigrationRunner {
  constructor(private readonly db:MigrationConnection,private readonly lockName:string){}
  private async locked<T>(write:boolean,fn:()=>Promise<T>):Promise<T>{
    if(!await this.db.acquireLock(this.lockName,30))throw new DomainError('MIGRATION_LOCKED','其他部署正在迁移');
    try{await this.db.bootstrap?.(write);return await fn();}
    finally{await this.db.releaseLock(this.lockName);}
  }
  private async ledger(migrations:readonly Migration[]){
    const ordered=[...migrations].sort((a,b)=>a.version-b.version);
    const versions=new Set(ordered.map(m=>m.version));
    if(versions.size!==migrations.length||ordered.some(m=>!Number.isSafeInteger(m.version)||m.version<1||m.steps.length===0||
      new Set(m.steps.map(s=>s.id)).size!==m.steps.length))
      throw new DomainError('INVALID_MIGRATION_MANIFEST','迁移清单无效');
    const history=await this.db.history();
    if(history.some(h=>!versions.has(h.version)))throw new DomainError('UNKNOWN_MIGRATION','数据库含未知版本');
    let unfinished=false;
    const entries=ordered.map(m=>{
      const old=history.find(h=>h.version===m.version);
      const checksum=migrationChecksum(m);
      if(old&&old.checksum!==checksum)throw new DomainError('CHECKSUM_MISMATCH','历史迁移脚本已变化');
      if(old&&unfinished)throw new DomainError('MIGRATION_HISTORY_GAP','迁移账本顺序异常');
      if(old?.status!=='SUCCEEDED')unfinished=true;
      return {m,checksum,state:old?.status??'PENDING',recorded:old!==undefined};
    });
    const expectedVersion=entries.filter(e=>e.state==='SUCCEEDED').at(-1)?.m.version??0;
    return {entries,expectedVersion};
  }
  private async inspect(m:Migration,checksum:string){
    const receipts=await this.db.stepHistory(m.version);
    for(const receipt of receipts){
      if(!m.steps.some(s=>s.id===receipt.id)||(receipt.checksum!==null&&receipt.checksum!==stepChecksum(checksum,receipt.id)))
        throw new DomainError('MIGRATION_STEP_MISMATCH','迁移步骤与账本不一致');
    }
    const steps=[];
    for(const step of m.steps){
      const state=await step.inspect(this.db);
      const receipt=receipts.find(r=>r.id===step.id)?.status??null;
      steps.push({step,state,receipt});
    }
    return steps;
  }
  async plan(migrations:readonly Migration[]):Promise<MigrationPlanItem[]>{
    return this.locked(false,async()=>{
      const {entries}=await this.ledger(migrations);
      const result:MigrationPlanItem[]=[];
      for(const {m,checksum,state} of entries){
        const steps=(await this.inspect(m,checksum)).map(s=>({id:s.step.id,state:s.state,receipt:s.receipt}));
        result.push({version:m.version,name:m.name,checksum,state,steps,...(m.maintenance?{maintenance:true}:{})});
      }
      return result;
    });
  }
  private async checkControl(expectedVersion:number){
    if(await this.db.controlVersion()!==expectedVersion)
      throw new DomainError('SCHEMA_CONTROL_MISMATCH','完整版本与迁移账本不一致');
  }
  private async verifyEntry(m:Migration,checksum:string){
    if((await this.inspect(m,checksum)).some(s=>s.state!=='APPLIED'||s.receipt===null||s.receipt==='STARTED'))drift();
  }
  async verify(migrations:readonly Migration[]):Promise<{applied:number;pending:number}>{
    return this.locked(false,async()=>{
      const {entries,expectedVersion}=await this.ledger(migrations);
      let applied=0,pending=0;
      for(const {m,checksum,state,recorded} of entries){
        if(state==='SUCCEEDED'){await this.verifyEntry(m,checksum);applied++;continue;}
        if(recorded)reconciliationRequired();
        if((await this.inspect(m,checksum)).some(s=>s.state!=='ABSENT'||s.receipt!==null))drift();
        pending++;
      }
      await this.checkControl(expectedVersion);
      return {applied,pending};
    });
  }
  private async executeStep(version:number,checksum:string,step:MigrationStep){
    if(await step.inspect(this.db)!=='ABSENT')drift();
    await this.db.stepStarted(version,step.id,stepChecksum(checksum,step.id));
    await this.db.query(step.sql);
    if(await step.inspect(this.db)!=='APPLIED')throw new DomainError('MIGRATION_VERIFY_FAILED','DDL后置条件未通过');
    await this.db.stepCompleted(version,step.id,false);
  }
  private async mutate(m:Migration,fn:()=>Promise<void>){
    try{await fn();await this.db.completed(m.version);}
    catch(error){
      // A disconnect may have happened after an implicit commit. Preserve the original
      // error; a conditional status update cannot demote a committed SUCCEEDED row.
      try{await this.db.failed(m.version);}catch{/* the next run observes RUNNING */}
      throw error;
    }
  }
  async apply(migrations:readonly Migration[],allowMaintenance=false):Promise<void>{
    return this.locked(true,async()=>{
      const {entries,expectedVersion}=await this.ledger(migrations);
      await this.checkControl(expectedVersion);
      for(const {m,checksum,state,recorded} of entries){
        if(state==='SUCCEEDED'){await this.verifyEntry(m,checksum);continue;}
        if(recorded)reconciliationRequired();
        if((await this.inspect(m,checksum)).some(s=>s.state!=='ABSENT'||s.receipt!==null))drift();
      }
      if(!allowMaintenance&&entries.some(x=>x.state!=='SUCCEEDED'&&x.m.maintenance))maintenanceRequired();
      for(const {m,checksum,state} of entries){
        if(state==='SUCCEEDED')continue;
        await this.db.started(m,checksum);
        await this.mutate(m,async()=>{
          for(const step of m.steps)await this.executeStep(m.version,checksum,step);
        });
      }
    });
  }
  async reconcile(migrations:readonly Migration[],version:number,confirmedChecksum:string,allowMaintenance=false):Promise<void>{
    return this.locked(true,async()=>{
      const {entries,expectedVersion}=await this.ledger(migrations);
      await this.checkControl(expectedVersion);
      const target=entries.find(e=>e.state!=='SUCCEEDED');
      if(!target||!target.recorded||target.m.version!==version||!['RUNNING','NEEDS_RECONCILIATION'].includes(target.state))
        reconciliationRequired();
      if(confirmedChecksum!==target.checksum)throw new DomainError('CHECKSUM_MISMATCH','请使用迁移计划中的校验值');
      for(const {m,checksum,state} of entries){
        if(state!=='SUCCEEDED')break;
        await this.verifyEntry(m,checksum);
      }
      const {m,checksum}=target;
      const steps=await this.inspect(m,checksum);
      let remaining=false;
      for(const s of steps){
        if(s.receipt==='SUCCEEDED'||s.receipt==='RECOVERED'){
          if(remaining||s.state!=='APPLIED')drift();
          continue;
        }
        if(!s.step.reconcilable||s.state==='CONFLICT'||(remaining&&s.receipt!==null)||
          (s.state==='APPLIED'&&s.receipt!=='STARTED'))reconciliationRequired();
        remaining=true;
      }
      if(!allowMaintenance&&m.maintenance&&steps.some(s=>s.state==='ABSENT'))maintenanceRequired();
      await this.mutate(m,async()=>{
        for(const {step,state,receipt} of steps){
          if(receipt==='SUCCEEDED'||receipt==='RECOVERED')continue;
          if(state==='APPLIED'){
            if(await step.inspect(this.db)!=='APPLIED')drift();
            await this.db.stepCompleted(m.version,step.id,true);
          }else await this.executeStep(m.version,checksum,step);
        }
      });
    });
  }
}
