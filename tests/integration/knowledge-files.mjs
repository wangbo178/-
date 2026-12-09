import assert from 'node:assert/strict';
import {randomBytes,randomUUID,createHash} from 'node:crypto';
import {Readable} from 'node:stream';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {fileURLToPath} from 'node:url';
import mysql from 'mysql2/promise';
import {createApp} from '../../server/api/app.ts';
import {AuthService} from '../../server/authz/auth-service.ts';
import {MigrationRunner} from '../../server/data/migration-runner.ts';
import {migrations} from '../../server/data/migrations.ts';
import {MysqlMigrationConnection} from '../../server/data/mysql-migration-connection.ts';
import {assertSchemaCompatible} from '../../server/data/schema-compatibility.ts';
import {KnowledgeFiles} from '../../server/knowledge/files.ts';
import {registerKnowledge} from '../../server/knowledge/routes.ts';
import {fileVerifier} from '../../server/knowledge/verify-file.ts';
import {KnowledgeDocuments} from '../../server/knowledge/documents.ts';
import {registerKnowledgeDocuments} from '../../server/knowledge/document-routes.ts';
import {parseInWorker} from '../../server/knowledge/parser-process.ts';
import {pdf} from '../fixtures/documents.ts';
import {DomainError} from '../../contracts/errors.ts';
import {knowledgePartBytes as partBytes} from '../../contracts/knowledge-files.ts';

const port=Number(process.argv[2]);
if(!Number.isInteger(port)||port<1024||port>65535)throw new Error('Provide a disposable local MySQL port.');
const db={host:'127.0.0.1',port,user:'root'},database='raccoon_files_'+randomBytes(6).toString('hex');
const root=await mysql.createConnection(db),hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const documentsEnabled=process.argv.includes('--documents');
let created=false,pool,locks,app;
try{
  await root.query('CREATE DATABASE ??',[database]);created=true;
  pool=mysql.createPool({...db,database,connectionLimit:6});
  locks=mysql.createPool({...db,database,connectionLimit:6,waitForConnections:false});
  const connection=await pool.getConnection();
  try{
    const runner=new MigrationRunner(new MysqlMigrationConnection(connection),database);
    await runner.apply(migrations.filter(m=>m.version<=7));
    assert.equal(await assertSchemaCompatible(pool),7);
    await runner.apply(migrations.filter(m=>m.version<=8));
    assert.equal(await assertSchemaCompatible(pool),8);
    await runner.verify(migrations.filter(m=>m.version<=8));
    if(documentsEnabled){
      const drafts=migrations.filter(m=>m.version<=9);
      await runner.apply(drafts);assert.equal(await assertSchemaCompatible(pool),9);await runner.verify(drafts);
    }
  }finally{connection.release();}
  const sealed=new Map(),multiparts=new Map();
  let failClear=false,failComplete=false,scan='clean',starts=0,puts=0;
  const store={id:hash('fake'),
    async put(key,bytes){puts++;sealed.set(key,Buffer.from(bytes));},
    async start(key){starts++;const id=randomUUID();multiparts.set(id,{key,data:new Map()});return id;},
    async putPart(key,id,part,bytes){
      const pending=multiparts.get(id);assert.equal(pending.key,key);
      pending.data.set(part,Buffer.from(bytes));return hash(bytes);
    },
    async complete(key,id,parts){
      const pending=multiparts.get(id);assert.equal(pending.key,key);
      sealed.set(key,Buffer.concat(parts.map(p=>pending.data.get(p.number))));
      multiparts.delete(id);
      if(failComplete){failComplete=false;throw new Error('commit response lost');}
    },
    async size(key){return sealed.get(key)?.length??null;},
    async read(key){return Readable.from([sealed.get(key)]);},
    async remove(key){if(failClear)throw new Error('fake unavailable');sealed.delete(key);},
    async abortUploads(key){for(const [id,entry] of multiparts)if(entry.key===key)multiparts.delete(id);}
  };
  const auth=new AuthService(pool),files=new KnowledgeFiles(pool,locks,async()=>store,fileVerifier(async()=>{
    if(scan==='off')throw new DomainError('SCAN_UNAVAILABLE','scanner unavailable',503);
    return scan;
  }));
  app=createApp(async()=>true,auth);
  registerKnowledge(app,auth,files);
  const documents=new KnowledgeDocuments(pool,files,parseInWorker);
  if(documentsEnabled)registerKnowledgeDocuments(app,auth,documents);
  const base=await app.listen({host:'127.0.0.1',port:0});
  const caller=async(name,tenant,manage=true)=>{
    const secret=randomBytes(16).toString('hex'),email=name+'@raccoon.test';
    const user=await auth.createUser(email,secret,tenant,randomUUID());
    if(manage)await pool.execute(`INSERT INTO role_grants(grant_id,user_id,permission_code,scope_type,scope_id,granted_by)
      VALUES(?,?,'knowledge.manage','SELF',?,?)`,[randomUUID(),user,user,user]);
    return {id:user,access:(await auth.login(email,secret)).accessToken,...(name==='owner'?{probe:{email,password:secret}}:{})};
  };
  const owner=await caller('owner','test-tenant'),peer=await caller('peer','test-tenant'),
    foreign=await caller('foreign','different-tenant'),denied=await caller('denied','test-tenant',false);
  const invoke=async(method,path,data,who=owner,extra={})=>{
    const binary=Buffer.isBuffer(data);
    const headers={...(who?{authorization:'Bearer '+who.access}:{}),
      ...(binary?{'content-type':'application/octet-stream'}:data?{'content-type':'application/json'}:{}),...extra};
    const res=await fetch(base+path,{method,headers,body:binary?data:data===undefined?undefined:JSON.stringify(data),signal:AbortSignal.timeout(8000)});
    return {status:res.status,result:await res.json()};
  };
  const create='/v1/knowledge/libraries';
  assert.equal((await invoke('POST',create,{name:'拒绝'},denied)).status,403);
  const {kbId}= (await invoke('POST',create,{name:'资料库'})).result;
  assert.ok(kbId);
  assert.deepEqual((await invoke('GET',create,undefined,peer)).result,{libraries:[]});
  const endpoint='/v1/files/upload-intents';
  const data=bytes=>({commandId:randomUUID(),kbId,name:'会议材料.txt',size:bytes.length,sha256:hash(bytes),mime:'text/plain'});
  const bytes=Buffer.from('测试：仅合成内容。');
  const form=data(bytes);
  assert.equal((await invoke('POST',endpoint,form,foreign)).status,404);
  assert.equal((await invoke('POST',endpoint,form,peer)).status,403);
  const createdFile=(await invoke('POST',endpoint,form)).result;
  assert.equal(createdFile.state,'CREATED');
  const path=f=>'/v1/files/'+f.fileId;
  const send=(f,index,bytes,who=owner)=>invoke('PUT',path(f)+'/parts/'+index,bytes,who,{'x-raccoon-upload':f.uploadTicket});
  const complete=f=>invoke('POST',path(f)+':complete');
  const state=async f=>(await invoke('GET',path(f))).result;
  assert.equal((await invoke('GET',path(createdFile),undefined,peer)).status,404);
  assert.equal((await send(createdFile,1,bytes,foreign)).status,404);
  assert.equal((await send(createdFile,2,bytes)).status,422);
  assert.equal((await send(createdFile,1,Buffer.from('short'))).status,422);
  assert.equal((await complete(createdFile)).result.code,'UPLOAD_INCOMPLETE');
  const renewed=(await invoke('POST',endpoint,form)).result;
  assert.equal(renewed.fileId,createdFile.fileId);
  assert.notEqual(renewed.uploadTicket,createdFile.uploadTicket);
  assert.equal((await send(createdFile,1,bytes)).status,403);
  assert.equal((await send(renewed,1,bytes)).status,200);
  assert.equal((await send(renewed,1,bytes)).status,200);
  assert.equal(puts,1);
  assert.equal((await send(renewed,1,Buffer.alloc(bytes.length,65))).result.code,'UPLOAD_PART_CONFLICT');
  assert.equal((await complete(renewed)).result.state,'VERIFYING');
  assert.equal((await complete(renewed)).result.state,'VERIFYING');
  assert.equal((await send(renewed,1,bytes)).status,409);
  scan='off';
  const signal=new AbortController().signal;
  assert.equal(await files.runOne(signal),true);
  assert.equal((await state(renewed)).errorCode,'SCAN_UNAVAILABLE');
  assert.equal((await state(renewed)).state,'VERIFYING');
  assert.equal(await files.runOne(signal),false);
  const now=f=>pool.execute('UPDATE knowledge_files SET next_check_at=UTC_TIMESTAMP(3) WHERE file_id=?',[f.fileId]);
  await now(renewed);scan='clean';
  await files.runOne(signal);
  assert.equal((await state(renewed)).state,'AVAILABLE');
  assert.equal((await complete(renewed)).result.state,'AVAILABLE');
  assert.deepEqual((await invoke('POST',endpoint,{...form,commandId:randomUUID()})).result,{duplicateFileId:renewed.fileId});

  if(documentsEnabled){
    const endpoint='/v1/knowledge/documents';
    const documentInput={kbId,fileId:renewed.fileId,title:'测试草稿',commandId:randomUUID()};
    assert.equal((await invoke('POST',endpoint,documentInput,foreign)).status,404);
    assert.equal((await invoke('POST',endpoint,documentInput,peer)).status,403);
    const [firstReplay,secondReplay]=await Promise.all([invoke('POST',endpoint,documentInput),invoke('POST',endpoint,documentInput)]);
    assert.equal(firstReplay.status,200,JSON.stringify(firstReplay.result));
    assert.deepEqual(firstReplay,secondReplay);
    const draft=firstReplay.result;
    assert.equal(draft.state,'DRAFT');assert.equal(draft.parseStatus,'PENDING');assert.equal(draft.activeVersion,null);
    const draftPreview='/v1/knowledge/versions/'+draft.versionId+'/preview';
    assert.deepEqual((await invoke('GET',draftPreview)).result.chunks,[]);
    assert.equal((await invoke('GET',draftPreview,undefined,foreign)).status,404);
    assert.equal((await invoke('GET',draftPreview,undefined,peer)).status,403);
    const readyPromise=Promise.withResolvers(),release=Promise.withResolvers();
    const paused=new KnowledgeDocuments(pool,files,async(...args)=>{
      const result=await parseInWorker(...args);
      readyPromise.resolve(result);
      await release.promise;
      return result;
    });
    const old=paused.runOne(signal);void old.catch(()=>{});
    try{
      const parsed=await Promise.race([readyPromise.promise,old.then(()=>{throw Error('Parser did not produce test data');})]);
      await pool.execute('UPDATE knowledge_document_versions SET lease_until=UTC_TIMESTAMP(3) WHERE version_id=?',[draft.versionId]);
      assert.equal(await documents.runOne(signal),true);
      const rows=(await invoke('GET',draftPreview)).result;
      assert.equal(rows.parseStatus,'PARSED');
      assert.equal(rows.state,'DRAFT');assert.equal(rows.activeVersion,null);
      assert.deepEqual(rows.chunks,parsed.chunks);
      assert.deepEqual((await invoke('GET',draftPreview+'?after=1')).result.chunks,[]);
    }finally{release.resolve();await old;}
    const [tally]=await pool.execute('SELECT COUNT(*) count FROM knowledge_chunks WHERE version_id=?',[draft.versionId]);
    assert.equal(tally[0].count,1);
    const scannerOnly=pdf(['q 0 0 100 100 re f Q']);
    const source=await invoke('POST','/v1/files/upload-intents',{...data(scannerOnly),name:'scanned.pdf',mime:'application/pdf'});
    const image=source.result;
    assert.equal((await send(image,1,scannerOnly)).status,200);
    assert.equal((await invoke('POST',endpoint,{...documentInput,commandId:randomUUID(),fileId:image.fileId})).result.code,'DOCUMENT_FILE_UNAVAILABLE');
    await complete(image);await files.runOne(signal);
    assert.equal((await state(image)).state,'AVAILABLE');
    const newPath=endpoint+'/'+draft.documentId+'/versions';
    const nextReq={...documentInput,fileId:image.fileId,commandId:randomUUID(),expectedVersion:1};
    const second=(await invoke('POST',newPath,nextReq)).result;
    assert.equal(second.version,2);
    assert.equal((await invoke('POST',newPath,{...nextReq,commandId:randomUUID()})).result.code,'DOCUMENT_VERSION_CONFLICT');
    assert.equal(await documents.runOne(signal),true);
    const failed=(await invoke('GET','/v1/knowledge/versions/'+second.versionId+'/preview')).result;
    assert.equal(failed.parseStatus,'NEEDS_OCR');
    assert.deepEqual(failed.chunks,[]);
    assert.equal((await invoke('GET',draftPreview)).result.parseStatus,'PARSED');
    const libraryDocuments=(await invoke('GET',create+'/'+kbId+'/documents')).result.documents;
    assert.equal(libraryDocuments[0].latestVersion,2);
    assert.equal(libraryDocuments[0].activeVersion,null);
    await sealed.delete([...sealed.keys()].find(k=>sealed.get(k).equals(scannerOnly)));
    console.log('MySQL documents: v8→v9, verified file binding, concurrent idempotency, expired worker fencing, previews and OCR state passed.');
  }

  const large=Buffer.alloc(partBytes+11,65);
  const multi=(await invoke('POST',endpoint,data(large))).result;
  assert.equal((await send(multi,2,large.subarray(partBytes))).status,200);
  assert.equal((await send(multi,1,large.subarray(0,partBytes))).status,200);
  assert.equal(starts,1);
  assert.equal((await complete(multi)).status,200);
  failComplete=true;await files.runOne(signal);
  assert.equal((await state(multi)).state,'VERIFYING');
  await now(multi);await files.runOne(signal);
  assert.equal((await state(multi)).state,'AVAILABLE');

  const mismatch=(await invoke('POST',endpoint,{...data(bytes),sha256:'a'.repeat(64)})).result;
  assert.equal((await send(mismatch,1,bytes)).status,200);
  await complete(mismatch);await files.runOne(signal);
  assert.equal((await state(mismatch)).errorCode,'FILE_HASH_MISMATCH');
  failClear=true;await files.runOne(signal);
  assert.equal((await state(mismatch)).cleanupState,'RETRY');
  failClear=false;await now(mismatch);await files.runOne(signal);
  assert.equal((await state(mismatch)).cleanupState,'DONE');

  const abandoned=(await invoke('POST',endpoint,{...data(large),sha256:hash('other')})).result;
  assert.equal((await send(abandoned,1,large.subarray(0,partBytes))).status,200);
  const [rows]=await pool.execute('SELECT object_key FROM knowledge_files WHERE file_id=?',[abandoned.fileId]);
  await store.start(rows[0].object_key);
  assert.equal(multiparts.size,2);
  await pool.execute('UPDATE knowledge_files SET expires_at=UTC_TIMESTAMP(3) WHERE file_id=?',[abandoned.fileId]);
  await files.runOne(signal);
  assert.equal((await state(abandoned)).state,'EXPIRED');
  assert.equal((await state(abandoned)).cleanupState,'DONE');
  assert.equal(multiparts.size,0);
  assert.equal(sealed.size,2);
  const deniedContent=Buffer.from('文件授权撤销样本');
  const revoking=(await invoke('POST',endpoint,data(deniedContent))).result;
  assert.equal((await send(revoking,1,deniedContent)).status,200);
  assert.equal((await complete(revoking)).result.state,'VERIFYING');
  await pool.execute("UPDATE role_grants SET revoked_at=UTC_TIMESTAMP(3) WHERE user_id=? AND permission_code='knowledge.manage'",[owner.id]);
  await files.runOne(signal);
  const [revoked]=await pool.execute('SELECT status,error_code FROM knowledge_files WHERE file_id=?',[revoking.fileId]);
  assert.equal(revoked[0].status,'REJECTED');
  assert.equal(revoked[0].error_code,'FILE_ACCESS_REVOKED');
  await files.runOne(signal);
  await pool.execute("UPDATE role_grants SET revoked_at=NULL WHERE user_id=? AND permission_code='knowledge.manage'",[owner.id]);
  await pool.execute('UPDATE knowledge_libraries SET quota_bytes=1 WHERE kb_id=?',[kbId]);
  assert.equal((await invoke('POST',endpoint,data(Buffer.from('more')))).result.code,'KNOWLEDGE_STORAGE_QUOTA');
  const probe=fileURLToPath(new URL('Raccoon.SyncProbe/Raccoon.SyncProbe.csproj',import.meta.url));
  const child=spawn('dotnet',['run','--project',probe,'--',base,'--knowledge',...(documentsEnabled?['--documents']:[])],
    {stdio:['pipe','inherit','inherit'],windowsHide:true});
  const exit=once(child,'exit',{signal:AbortSignal.timeout(45000)});
  child.stdin.end(JSON.stringify(owner.probe)+'\n');
  const controller=new AbortController();
  const work=(async()=>{
    while(!controller.signal.aborted){await files.runOne(controller.signal).catch(e=>{if(!controller.signal.aborted)throw e;});
      if(documentsEnabled&&!controller.signal.aborted)await documents.runOne(controller.signal).catch(e=>{if(!controller.signal.aborted)throw e;});
      await new Promise(resolve=>setTimeout(resolve,100));}
  })();
  try{assert.equal((await exit)[0],0);}
  finally{if(child.exitCode===null)child.kill();controller.abort();await work;}
  console.log('MySQL files: v7→v8, ACL, quotas, single/multipart, lost receipt, SHA-256, scan gate, duplicate and cleanup passed.');
}finally{
  try{await app?.close();await Promise.all([pool?.end(),locks?.end()]);}
  finally{try{if(created)await root.query('DROP DATABASE ??',[database]);}finally{await root.end();}}
}
