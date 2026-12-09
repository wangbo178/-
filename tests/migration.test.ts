import {test} from 'node:test';import assert from 'node:assert/strict';
import {MigrationRunner,migrationChecksum,type Migration,type MigrationConnection} from '../server/data/migration-runner.js';
class DatabaseDouble implements MigrationConnection {
  locked=false;lockAvailable=true;column=false;queries=0;state:{version:number;checksum:string;status:string}[]=[];
  version=0;disconnectAfterDdl=false;
  steps=new Map<string,{id:string;status:'STARTED'|'SUCCEEDED'|'RECOVERED';checksum:string}>();
  async query(){this.queries++;this.column=true;if(this.disconnectAfterDdl){this.disconnectAfterDdl=false;throw new Error('lost response');}}
  async acquireLock(){if(!this.lockAvailable)return false;this.locked=true;return true;}
  async releaseLock(){this.locked=false;}
  async history(){return this.state;}
  async stepHistory(){return [...this.steps.values()];}
  async started(m:Migration,checksum:string){this.state.push({version:m.version,checksum,status:'RUNNING'});}
  async stepStarted(_version:number,id:string,checksum:string){this.steps.set(id,{id,checksum,status:'STARTED'});}
  async stepCompleted(_version:number,id:string,recovered:boolean){this.steps.get(id)!.status=recovered?'RECOVERED':'SUCCEEDED';}
  async completed(v:number){this.state.find(m=>m.version===v)!.status='SUCCEEDED';this.version=v;}
  async failed(v:number){this.state.find(m=>m.version===v)!.status='NEEDS_RECONCILIATION';}
  async controlVersion(){return this.version;}
}
const migration:Migration={version:1,name:'add_language',steps:[{id:'language',sql:'ALTER TABLE meetings ADD COLUMN language_code VARCHAR(35) NULL',reconcilable:true,
  async inspect(db){return (db as DatabaseDouble).column?'APPLIED':'ABSENT';}}]};
test('重复迁移不重复加列；执行后验证结构并释放迁移锁',async()=>{
  const db=new DatabaseDouble();const runner=new MigrationRunner(db,'test');
  await runner.apply([migration]);await runner.apply([migration]);assert.equal(db.queries,1);assert.equal(db.locked,false);
});
test('已执行checksum修改或实际结构漂移阻断',async()=>{
  const db=new DatabaseDouble();const runner=new MigrationRunner(db,'test');await runner.apply([migration]);
  await assert.rejects(runner.apply([{...migration,name:'edited'}]),/脚本已变化/);
  db.column=false;await assert.rejects(runner.apply([migration]),/结构与账本不一致/);assert.equal(db.queries,1);
});
test('未知DDL状态不自动重发；锁竞争时不执行SQL',async()=>{
  const db=new DatabaseDouble();db.state=[{version:1,checksum:migrationChecksum(migration),status:'RUNNING'}];
  await assert.rejects(new MigrationRunner(db,'test').apply([migration]),/恢复核对/);assert.equal(db.queries,0);
  db.state=[];db.lockAvailable=false;await assert.rejects(new MigrationRunner(db,'test').apply([migration]),/其他部署/);
});
test('DDL 已成功但响应丢失：只补回执和完整版本；不再次执行',async()=>{
  const db=new DatabaseDouble();db.disconnectAfterDdl=true;
  const runner=new MigrationRunner(db,'test');
  await assert.rejects(runner.apply([migration]),/lost response/);
  assert.equal(db.version,0);
  const [plan]=await runner.plan([migration]);
  assert.equal(plan?.steps[0]?.receipt,'STARTED');
  await assert.rejects(runner.reconcile([migration],1,'wrong'),/校验值/);
  await runner.reconcile([migration],1,plan!.checksum);
  assert.equal(db.queries,1);
  assert.equal(db.steps.get('language')?.status,'RECOVERED');
  assert.deepEqual(await runner.verify([migration]),{applied:1,pending:0});
});
test('形状符合但没有开始回执的结构不能接管',async()=>{
  const db=new DatabaseDouble();db.column=true;
  const checksum=migrationChecksum(migration);
  db.state=[{version:1,checksum,status:'RUNNING'}];
  const runner=new MigrationRunner(db,'test');
  await assert.rejects(runner.reconcile([migration],1,checksum),/恢复核对/);
  assert.equal(db.queries,0);
  assert.equal(db.version,0);
  assert.equal(db.locked,false);
});
