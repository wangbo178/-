import assert from 'node:assert/strict';
import {randomBytes,randomUUID,createHash} from 'node:crypto';
import {once} from 'node:events';
import mysql from 'mysql2/promise';
import {WebSocket} from 'ws';
import {createApp} from '../../server/api/app.ts';
import {AuthService} from '../../server/authz/auth-service.ts';
import {AsrRelay} from '../../server/asr/relay.ts';
import {MysqlAsrAccess} from '../../server/asr/access.ts';
import {MysqlAsrTickets} from '../../server/asr/tickets.ts';
import {asrConsent,asrFormat} from '../../contracts/asr.ts';
import {MeetingRecords} from '../../server/data/meeting-records.ts';
import {BudgetService} from '../../server/data/budget-service.ts';
import {MigrationRunner} from '../../server/data/migration-runner.ts';
import {MysqlMigrationConnection} from '../../server/data/mysql-migration-connection.ts';
import {migrations} from '../../server/data/migrations.ts';
import {assertSchemaCompatible} from '../../server/data/schema-compatibility.ts';

const port=Number(process.argv[2]);
const managed=process.argv.includes('--v24');
if(!Number.isInteger(port)||port<1024||port>65535)throw new Error('Provide a disposable local MySQL port.');
const params={host:'127.0.0.1',port,user:'root'};
const database='raccoon_asr_tickets_'+randomBytes(6).toString('hex'),root=await mysql.createConnection(params);
const pools=[],apps=[],peers=[];
let created=false;
const deadline=()=>({signal:AbortSignal.timeout(8000)});
try{
  await root.query('CREATE DATABASE ??',[database]);created=true;
  const makePool=()=>{const p=mysql.createPool({...params,database,connectionLimit:6});pools.push(p);return p;};
  const a=makePool(),b=makePool();
  const c=await a.getConnection();
  try{
    const runner=new MigrationRunner(new MysqlMigrationConnection(c),database);
    await runner.apply(migrations.filter(m=>m.version<=21),true);
    assert.equal(await assertSchemaCompatible(a),21);
    const manifest=migrations.filter(m=>m.version<=22);
    await runner.apply(manifest);
    assert.deepEqual(await runner.verify(manifest),{applied:22,pending:0});
    assert.equal(await assertSchemaCompatible(a),22);
    if(managed){await runner.apply(migrations.filter(m=>m.version<=24));assert.equal(await assertSchemaCompatible(a),24);}
  }finally{c.release();}
  const auth=new AuthService(a,true,managed),records=new MeetingRecords(a,true,true);
  const email='shared-asr@raccoon.test',secret=randomBytes(24).toString('hex'),tenant='asr-shared';
  const userId=await auth.createUser(email,secret,tenant,randomUUID());
  for(const code of ['meeting.read','meeting.event.write'])await a.execute(`INSERT INTO role_grants(grant_id,user_id,permission_code,scope_type,scope_id,granted_by)
    VALUES(?,?,?,'SELF',?,?)`,[randomUUID(),userId,code,userId,userId]);
  const login=await auth.login(email,secret),otherLogin=await auth.login(email,secret);
  const {principal,sessionId}=await auth.authenticateWithSession(login.accessToken);
  const meeting=await records.create(principal,{commandId:randomUUID(),title:'Shared ticket',consentVersion:'cloud-event-storage-v1'});
  await a.execute(`INSERT INTO budget_limits(tenant_id,period_start,period_end,limit_micros) VALUES(?,CURRENT_DATE(),CURRENT_DATE(),1000000)`,[tenant]);
  let providerCalls=0;
  const start=async p=>{
    const app=createApp(async()=>true),localAuth=new AuthService(p,true,managed),store=new MysqlAsrTickets(p);
    const info={profile:{workspace:'ws-local-test',url:'ws://127.0.0.1',model:'fun-asr-realtime',rateMicros:330n,secretId:'unused',secretVersion:1}};
    apps.push(app);
    new AsrRelay({authenticate:token=>localAuth.authenticate(token),access:new MysqlAsrAccess(p,makePool()),budget:new BudgetService(p,true,true,true),
      shared:{store,identify:token=>localAuth.authenticateWithSession(token),authenticate:id=>localAuth.authenticateSession(id)},
      profile:async()=>info.profile,provider:async()=>()=>{
        providerCalls++;
        let resolve;
        const finished=new Promise(done=>{resolve=done;});
        return {ready:Promise.resolve(),finished,async send(){assert.fail('No audio should be sent');},
          async finish(){resolve({durationSeconds:null});},close(){resolve({durationSeconds:null});}};
      }}).register(app);
    const url=(await app.listen({host:'127.0.0.1',port:0})).replace('http:','ws:')+'/v1/asr/relay';
    return {app,url,store,info};
  };
  const left=await start(a),right=await start(b);
  const issueRaw=(app,accessToken=login.accessToken,streamId=randomUUID())=>app.inject({method:'POST',url:`/v1/meetings/${meeting.meetingId}/asr-tickets`,
    headers:{authorization:'Bearer '+accessToken},payload:{trackId:'local_mic',streamId,captureEpoch:1,consentVersion:asrConsent}});
  const issue=async(app,token)=>{
    const streamId=randomUUID(),issued=await issueRaw(app,token,streamId);
    assert.equal(issued.statusCode,200,issued.body);
    assert.equal(issued.headers['cache-control'],'no-store');
    assert.equal(issued.json().expiresIn,60);
    return {...issued.json(),streamId};
  };
  const open=(url,ticket,headers={})=>{
    const peer=new WebSocket(url,{headers:{authorization:'Bearer '+ticket,...headers},handshakeTimeout:6500});peers.push(peer);
    return once(peer,'open',deadline()).then(()=>peer);
  };
  const sendOpen=async(peer,streamId)=>{
    const next=once(peer,'message',deadline());
    peer.send(JSON.stringify({type:'open',streamId,trackId:'local_mic',captureEpoch:1,format:asrFormat}));
    return JSON.parse((await next)[0].toString());
  };
  const hash=ticket=>createHash('sha256').update(ticket).digest();
  assert.equal((await issueRaw(left.app,sessionId)).statusCode,401);

  const raceTicket=await issue(left.app);
  const [stored]=await a.execute(`SELECT session_id,HEX(ticket_hash) AS ticket_hash,HEX(profile_hash) AS profile_hash FROM asr_tickets`);
  assert.equal(stored[0].session_id,sessionId);
  assert.equal(stored[0].ticket_hash,hash(raceTicket.ticket).toString('hex').toUpperCase());
  assert.match(stored[0].profile_hash,/^[0-9A-F]{64}$/);
  assert.equal(JSON.stringify(stored).includes(login.accessToken),false);
  await assert.rejects(open(right.url,raceTicket.ticket,{origin:'https://example.invalid'}),/401/);
  const race=await Promise.allSettled([open(left.url,raceTicket.ticket),open(right.url,raceTicket.ticket)]);
  const won=race.filter(x=>x.status==='fulfilled'),lost=race.filter(x=>x.status==='rejected');
  assert.equal(won.length,1);assert.equal(lost.length,1);assert.match(String(lost[0].reason),/401/);
  const closed=once(won[0].value,'close',deadline());won[0].value.close();await closed;
  await assert.rejects(open(right.url,raceTicket.ticket),/401/);

  const parallel=await Promise.all(Array.from({length:12},(_,i)=>issueRaw(i%2?left.app:right.app)));
  assert.equal(parallel.filter(r=>r.statusCode===200).length,8,parallel.map(r=>r.statusCode).join(','));
  assert.equal(parallel.filter(r=>r.statusCode===429).length,4);
  await a.execute('UPDATE asr_tickets SET expires_at=UTC_TIMESTAMP(3)');
  const expired=parallel.find(r=>r.statusCode===200).json().ticket;
  await assert.rejects(open(right.url,expired),/401/);
  await Promise.all([left.store.pruneExpired(),right.store.pruneExpired()]);
  assert.equal((await a.query('SELECT COUNT(*) AS n FROM asr_tickets'))[0][0].n,0);
  const unredeemed=Array.from({length:512},()=>[randomBytes(32),randomUUID(),randomUUID(),tenant,meeting.meetingId,randomUUID(),'local_mic',1,
    '0',randomBytes(32),new Date(Date.now()+60_000)]);
  await a.query(`INSERT INTO asr_tickets(ticket_hash,session_id,user_id,tenant_id,meeting_id,stream_id,track_id,capture_epoch,
    meeting_generation,profile_hash,expires_at) VALUES ?`,[unredeemed]);
  const full=await issueRaw(right.app);
  assert.equal(full.statusCode,429);assert.equal(full.json().code,'ASR_TICKET_LIMIT');
  await a.execute('UPDATE asr_tickets SET expires_at=UTC_TIMESTAMP(3)');

  const changed=await issue(left.app);
  right.info.profile={...right.info.profile,workspace:'ws-changed'};
  const wrongProfile=await open(right.url,changed.ticket);
  assert.deepEqual(await sendOpen(wrongProfile,changed.streamId),{type:'error',code:'ASR_PROFILE_CHANGED'});
  right.info.profile={...left.info.profile};
  const fenced=await issue(left.app);
  const paused=await records.transition(principal,meeting.meetingId,'pause',{commandId:randomUUID(),expectedRowVersion:meeting.rowVersion});
  await records.transition(principal,meeting.meetingId,'resume',{commandId:randomUUID(),expectedRowVersion:paused.rowVersion});
  assert.deepEqual(await sendOpen(await open(right.url,fenced.ticket),fenced.streamId),{type:'error',code:'ASR_CAPTURE_FENCED'});
  assert.equal(providerCalls,0);

  const revoked=await issue(left.app);
  const afterRestart=await issue(left.app,otherLogin.accessToken);
  await left.app.close();apps.splice(apps.indexOf(left.app),1);
  await auth.logout(login.accessToken);
  assert.deepEqual(await sendOpen(await open(right.url,revoked.ticket),revoked.streamId),{type:'error',code:'UNAUTHENTICATED'});
  assert.equal(providerCalls,0);
  assert.equal((await a.query('SELECT COUNT(*) AS n FROM budget_reservations'))[0][0].n,0);
  const active=await open(right.url,afterRestart.ticket);
  assert.equal((await sendOpen(active,afterRestart.streamId)).type,'ready');
  assert.equal(providerCalls,1);
  const stopped=once(active,'message',deadline());
  if(managed){
    const manager=await auth.login(email,secret,'admin'),device=(await auth.devices(manager.accessToken)).devices.find(d=>!d.current);
    await auth.revokeDevice(manager.accessToken,device.deviceId);
    await auth.authenticate(manager.accessToken);
  }else await auth.logout(otherLogin.accessToken);
  assert.deepEqual(JSON.parse((await stopped)[0].toString()),{type:'error',code:'UNAUTHENTICATED'});
  console.log('Shared ASR MySQL: v21→v22, two independent pools, single redemption, expiry, shared quota, issuer shutdown, configuration and session fencing passed.');
}finally{
  try{for(const peer of peers)if(peer.readyState!==WebSocket.CLOSED)peer.terminate();
    await Promise.all(apps.map(app=>app.close()));await Promise.all(pools.map(pool=>pool.end()));}
  finally{try{if(created)await root.query('DROP DATABASE ??',[database]);}finally{await root.end();}}
}
