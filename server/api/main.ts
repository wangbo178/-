import mysql from 'mysql2/promise';
import {databaseConnection,loadMcpCredentialBindings,loadPrivateKeyRing,loadSkillDependencyAllowlist,requiredRestoreDigest} from '../config/bootstrap.js';
import {ConfigRepository} from '../data/config-repository.js';
import {SecretReadCache} from '../config/secret-read-cache.js';
import {ScopedConfig} from '../data/scoped-config.js';
import {registerScopedConfig} from '../config/scoped-routes.js';
import {registerAudioDiscovery} from '../config/audio-discovery.js';
import {createApp} from './app.js';
import {DomainError} from '../../contracts/errors.js';
import {AuthService} from '../authz/auth-service.js';
import {MysqlLoginRateLimiter} from '../authz/mysql-login-rate-limiter.js';
import {trustedLoginProxyIps,trustedLoginProxySetting} from '../authz/login-client-ip.js';
import {EventCommitter} from '../data/event-committer.js';
import {MeetingRecords} from '../data/meeting-records.js';
import {ConfigPublisher} from '../data/config-publisher.js';
import {KeyRotation} from '../data/key-rotation.js';
import {registerKeyRotation} from '../authz/key-rotation-routes.js';
import {ProviderCredentials} from '../data/provider-credentials.js';
import {registerProviderCredentials} from '../authz/provider-credential-routes.js';
import {RoleService} from '../authz/role-service.js';
import {AdminAudit} from '../authz/admin-audit.js';
import {CustomRoles} from '../authz/custom-roles.js';
import {registerCustomRoles} from '../authz/custom-role-routes.js';
import {assertSchemaCompatible} from '../data/schema-compatibility.js';
import {MysqlAsrAccess,claimMeetingAnalysis} from '../asr/access.js';
import {AsrRelay} from '../asr/relay.js';
import {MysqlAsrTickets} from '../asr/tickets.js';
import {BudgetService} from '../data/budget-service.js';
import {AdminBudget} from '../data/admin-budget.js';
import {BudgetAuditWorker} from '../data/budget-audit-worker.js';
import {registerAdminBudget} from '../authz/admin-budget-routes.js';
import {AnalysisLeases} from '../data/analysis-leases.js';
import {meetingTaskExecutions} from '../capabilities/meeting-tasks.js';
import {registerCapabilityExecutions} from '../capabilities/routes.js';
import {McpManager} from '../capabilities/mcp-manager.js';
import {registerMcpAdmin} from '../capabilities/mcp-routes.js';
import {SkillPackages} from '../skills/packages.js';
import {registerSkillPackages} from '../skills/routes.js';
import {loadProvider,readProfile} from '../asr/fun-asr.js';
import {ModelGateway} from '../model/gateway.js';
import {loadModelKey,modelProfile} from '../model/profile.js';
import {Insights} from '../data/insights.js';
import {SummaryJobs} from '../data/summary-jobs.js';
import {SummaryWorker,summaryProvider} from '../model/summary-worker.js';
import {DesktopPreferencesStore} from '../data/desktop-preferences.js';
import {setTimeout as sleep} from 'node:timers/promises';
import {KnowledgeFiles} from '../knowledge/files.js';
import {ossObjects} from '../knowledge/oss.js';
import {fileVerifier,loopbackClam} from '../knowledge/verify-file.js';
import {registerKnowledge} from '../knowledge/routes.js';
import {KnowledgeDocuments} from '../knowledge/documents.js';
import {parseInWorker} from '../knowledge/parser-process.js';
import {registerKnowledgeDocuments} from '../knowledge/document-routes.js';
import {KnowledgeIndex} from '../knowledge/index-jobs.js';
import {cloudIndexProvider} from '../knowledge/index-provider.js';
import {registerKnowledgeIndex} from '../knowledge/index-routes.js';
import {hasNgramBigram,KnowledgeRetrieval} from '../knowledge/retrieval.js';
import {evidenceIdentity} from '../knowledge/evidence-proof.js';
import {registerKnowledgeRetrieval} from '../knowledge/retrieval-routes.js';
import {KnowledgeLifecycle} from '../knowledge/lifecycle.js';
import {KnowledgeCleanupWorker} from '../knowledge/lifecycle-worker.js';
import {registerKnowledgeLifecycle} from '../knowledge/lifecycle-routes.js';
import {requireTombstoneReplay} from '../knowledge/restore.js';
import {KnowledgeGenerations} from '../knowledge/generation-rebuild.js';
import {registerKnowledgeGenerations} from '../knowledge/generation-routes.js';
import {KnowledgeIndexReconcile} from '../knowledge/index-reconcile.js';
let fileLocks:mysql.Pool|undefined,vectorLocks:mysql.Pool|undefined;
let pool:mysql.Pool|undefined,asrLocks:mysql.Pool|undefined;
try{
  const db=databaseConnection(),ring=loadPrivateKeyRing();
  pool=mysql.createPool({...db,connectionLimit:5,connectTimeout:8000});
  const schema=await assertSchemaCompatible(pool);
  const restoreDigest=requiredRestoreDigest();
  if(restoreDigest!==undefined){
    if(schema<11)throw new DomainError('KNOWLEDGE_RESTORE_REQUIRED','上线前先迁移并重放知识库删除记录',503);
    await requireTombstoneReplay(pool,restoreDigest);
  }
  const credentialCache=schema>=26?new SecretReadCache():undefined;
  const repository=new ConfigRepository(pool,schema>=16,schema>=17,credentialCache);const snapshot=await repository.systemSnapshot();
  await repository.refreshCredentialCache();
  const port=snapshot.values['server.port'];const host=snapshot.values['server.host'];
  if(typeof port!=='number'||!Number.isSafeInteger(port)||port<1||port>65535||typeof host!=='string')
    throw new DomainError('CONFIG_NOT_READY','数据库缺少有效的服务监听配置');
  if(process.send&&host!=='127.0.0.1')
    throw new DomainError('DEV_API_NOT_LOOPBACK','开发启动器要求数据库中的 server.host 为 127.0.0.1');
  const activePool=pool;
  const timed=schema>=15;
  const scoped=schema>=25?new ScopedConfig(pool,timed):undefined;
  const configFor=(tenantId:string,userId?:string)=>scoped?scoped.snapshot(tenantId,userId):repository.systemSnapshot();
  const auth=new AuthService(pool,timed,schema>=24);
  const loginLimiter=schema>=23?new MysqlLoginRateLimiter(pool):undefined;
  const trustedProxies=trustedLoginProxyIps(snapshot.values[trustedLoginProxySetting]);
  const roles=schema>=14?new CustomRoles(pool,true,true,timed):new RoleService(pool,schema>=8);
  asrLocks=mysql.createPool({...db,connectionLimit:6,waitForConnections:false,connectTimeout:8000});
  const locks=asrLocks,access=new MysqlAsrAccess(pool,locks),budget=new BudgetService(pool,schema>=18,schema>=19,schema>=20);
  const adminBudget=schema>=18?new AdminBudget(pool,schema>=19,schema>=20):undefined;
  const budgetAudit=schema>=20?new BudgetAuditWorker(pool,async()=>(await repository.systemSnapshot()).values):undefined;
  const summaries=schema>=7?new SummaryJobs(pool,timed):undefined;
  const profile=async({tenantId,userId}:{tenantId:string;userId?:string})=>{
    const snapshot=await configFor(tenantId,userId),p=modelProfile(snapshot.releaseId,snapshot.values);
    await repository.assertSystemSecretActive('bailian.apiKey',p.secretId,p.secretVersion,ring,new URL(p.url).origin);
    return p;
  };
  const key=(p:Awaited<ReturnType<typeof profile>>)=>loadModelKey(repository,ring,p);
  const keyRotation=schema>=16?new KeyRotation(pool,ring,!!credentialCache):undefined;
  const publisher=new ConfigPublisher(pool,timed,!!credentialCache,schema>=28);
  const app=createApp(async()=>{await assertSchemaCompatible(activePool);await repository.systemSnapshot();await keyRotation?.assertKeyringReady();return true;},
    auth,new EventCommitter(pool,timed,schema>=21),publisher,roles,new MeetingRecords(pool,Boolean(summaries),timed),summaries,
    new DesktopPreferencesStore(pool),new AdminAudit(pool,timed),{...(loginLimiter?{limiter:loginLimiter}:{}),trustedProxies,scopedConfigAvailable:!!scoped,
      audioDiscoveryAvailable:true,capabilityExecutionsAvailable:schema>=27,mcpAdminAvailable:schema>=28,skillPackagesAvailable:schema>=29});
  if(roles instanceof CustomRoles)registerCustomRoles(app,roles);
  if(scoped)registerScopedConfig(app,auth,scoped);
  registerAudioDiscovery(app,auth,()=>repository.systemSnapshot());
  if(keyRotation)registerKeyRotation(app,keyRotation);
  if(schema>=17)registerProviderCredentials(app,new ProviderCredentials(pool,repository,ring,undefined,!!credentialCache));
  if(adminBudget)registerAdminBudget(app,adminBudget);
  let files:KnowledgeFiles|undefined,documents:KnowledgeDocuments|undefined,knowledgeIndex:KnowledgeIndex|undefined,
    retrieval:KnowledgeRetrieval|undefined,cleanup:KnowledgeCleanupWorker|undefined,generations:KnowledgeGenerations|undefined,
    reconciliation:KnowledgeIndexReconcile|undefined;
  if(schema>=8){
    fileLocks=mysql.createPool({...db,connectionLimit:6,waitForConnections:false,connectTimeout:8000});
    const config=async()=>(await repository.systemSnapshot()).values;
    const objects=ossObjects(config);
    files=new KnowledgeFiles(pool,fileLocks,objects,async(source,expected,signal)=>{
      // Always destroy the unopened stream if configuration or scanner is unavailable.
      const observe=()=>{};
      source.on('error',observe);
      try{
        const port=(await config())['knowledge.clamdPort'];
        if(typeof port!=='number')throw new DomainError('SCAN_UNAVAILABLE','文件安全扫描尚未配置',503);
        await fileVerifier(loopbackClam(port))(source,expected,signal);
      }finally{source.destroy();}
    },timed);
    registerKnowledge(app,auth,files);
    if(schema>=9){
      documents=new KnowledgeDocuments(pool,files,parseInWorker,timed);
      registerKnowledgeDocuments(app,auth,documents);
    }
    if(schema>=10){
      const provider=cloudIndexProvider(repository,ring);
      vectorLocks=mysql.createPool({...db,connectionLimit:3,waitForConnections:false,connectTimeout:8000});
      knowledgeIndex=new KnowledgeIndex(pool,budget,provider,vectorLocks,schema>=12,timed);
      registerKnowledgeIndex(app,auth,knowledgeIndex);
      const ngram=schema>=13&&await hasNgramBigram(pool).catch(()=>false);
      retrieval=new KnowledgeRetrieval(pool,budget,provider,evidenceIdentity(pool,repository,ring),2000,schema>=11,schema>=12,
        ngram?async()=>(await repository.systemSnapshot()).values['knowledge.keyword.ngramEnabled']===true:undefined,timed);
      registerKnowledgeRetrieval(app,auth,retrieval);
      if(schema>=11){
        cleanup=new KnowledgeCleanupWorker(pool,vectorLocks,provider,schema>=12,schema>=13);
        registerKnowledgeLifecycle(app,auth,new KnowledgeLifecycle(pool,timed));
      }
      if(schema>=12){
        generations=new KnowledgeGenerations(pool,vectorLocks,budget,provider,timed);
        registerKnowledgeGenerations(app,auth,generations);
        reconciliation=new KnowledgeIndexReconcile(pool,provider);
      }
    }
  }
  const asrTickets=schema>=22?new MysqlAsrTickets(pool):undefined;
  new AsrRelay({authenticate:token=>auth.authenticate(token),access,budget,
    ...(asrTickets?{shared:{store:asrTickets,identify:token=>auth.authenticateWithSession(token),authenticate:id=>auth.authenticateSession(id)}}:{}),
    profile:async(p)=>{
      const profile=readProfile((await configFor(p.tenantId,p.userId)).values);
      await repository.assertSystemSecretActive('bailian.apiKey',profile.secretId,profile.secretVersion,ring,'https://'+new URL(profile.url).host);
      return profile;
    },
    provider:profile=>loadProvider(repository,ring,profile)}).register(app);
  const protectedKnowledge=schema>=13?retrieval:undefined;
  const insights=new Insights(pool,protectedKnowledge,timed,schema>=21);
  const skillPackages=schema>=29?new SkillPackages(pool,locks,ossObjects(async()=>(await repository.systemSnapshot()).values),
    async(bytes,signal)=>{
      const port=(await repository.systemSnapshot()).values['knowledge.clamdPort'];
      if(typeof port!=='number')throw new DomainError('SCAN_UNAVAILABLE','文件安全扫描尚未配置',503);
      return loopbackClam(port)(bytes,signal);
    },loadSkillDependencyAllowlist()):undefined;
  if(skillPackages)registerSkillPackages(app,auth,skillPackages);
  const mcp=schema>=28?new McpManager(pool,()=>repository.systemSnapshot(),loadMcpCredentialBindings(),undefined,locks):undefined;
  if(mcp){await mcp.refresh();registerMcpAdmin(app,mcp,publisher);}
  const capabilityExecutions=schema>=27?meetingTaskExecutions(pool,auth,budget,mcp?.resolve.bind(mcp),mcp?.meetingTools.bind(mcp)):undefined;
  if(capabilityExecutions)registerCapabilityExecutions(app,capabilityExecutions);
  new ModelGateway({auth:token=>auth.authenticate(token),check:(principal,meeting)=>access.check(principal,meeting),
    leases:new AnalysisLeases(pool),claim:(meeting,lane,user)=>claimMeetingAnalysis(locks,meeting,lane,user),budget,
    sources:(meeting,refs)=>insights.load(meeting,refs),
    receipt:(principal,request,draft,sources,knowledge)=>insights.receipt(principal,request,draft,sources,knowledge),
    publish:(principal,meeting,input)=>insights.publish(principal,meeting,input),
    confirm:(principal,meeting,kind,input)=>insights.confirm(principal,meeting,kind,input),
    profile,key,...(skillPackages?{skill:skillPackages.pin.bind(skillPackages)}:{}),...(retrieval?{knowledge:retrieval}:{}),...(protectedKnowledge?{deepKnowledge:protectedKnowledge,
      savedKnowledge:insights.knowledgeView.bind(insights)}:{})}).register(app);
  await app.listen({port,host});
  const summaryLifetime=new AbortController();
  const mcpWork=mcp?(async()=>{
    while(!summaryLifetime.signal.aborted){
      try{await mcp.refresh();}catch{if(!summaryLifetime.signal.aborted)process.stderr.write('{"code":"MCP_SETTINGS_REFRESH_RETRY"}\n');}
      await sleep(2000,undefined,{signal:summaryLifetime.signal}).catch(()=>{});
    }
  })():undefined;
  const capabilityWork=capabilityExecutions?(async()=>{
    while(!summaryLifetime.signal.aborted){
      try{for(let i=0;i<8&&!summaryLifetime.signal.aborted;i++)if(await capabilityExecutions.sweep()<16)break;}
      catch{if(!summaryLifetime.signal.aborted)process.stderr.write('{"code":"CAPABILITY_EXPIRY_SWEEP_RETRY"}\n');}
      await sleep(10_000,undefined,{signal:summaryLifetime.signal}).catch(()=>{});
    }
  })():undefined;
  const credentialCacheWork=credentialCache?(async()=>{
    while(!summaryLifetime.signal.aborted){
      try{await repository.refreshCredentialCache();}
      catch{if(!summaryLifetime.signal.aborted)process.stderr.write('{"code":"CREDENTIAL_CACHE_REFRESH_RETRY"}\n');}
      await sleep(2000,undefined,{signal:summaryLifetime.signal}).catch(()=>{});
    }
  })():undefined;
  const loginLimitWork=loginLimiter?(async()=>{
    while(!summaryLifetime.signal.aborted){
      try{for(let i=0;i<8&&!summaryLifetime.signal.aborted;i++)if(await loginLimiter.pruneExpired()<256)break;}
      catch{if(!summaryLifetime.signal.aborted)process.stderr.write('{"code":"LOGIN_RATE_SWEEP_RETRY"}\n');}
      await sleep(15_000,undefined,{signal:summaryLifetime.signal}).catch(()=>{});
    }
  })():undefined;
  const asrTicketWork=asrTickets?(async()=>{
    while(!summaryLifetime.signal.aborted){
      try{await asrTickets.pruneExpired();}
      catch{if(!summaryLifetime.signal.aborted)process.stderr.write('{"code":"ASR_TICKET_SWEEP_RETRY"}\n');}
      await sleep(30_000,undefined,{signal:summaryLifetime.signal}).catch(()=>{});
    }
  })():undefined;
  const budgetAuditWork=budgetAudit?(async()=>{
    while(!summaryLifetime.signal.aborted){
      try{await budgetAudit.runOne(summaryLifetime.signal);}
      catch{if(!summaryLifetime.signal.aborted)process.stderr.write('{"code":"BUDGET_AUDIT_LOOKUP_RETRY"}\n');}
      await sleep(30000,undefined,{signal:summaryLifetime.signal}).catch(()=>{});
    }
  })():undefined;
  const budgetWork=adminBudget?(async()=>{
    while(!summaryLifetime.signal.aborted){
      try{if(await adminBudget.runBatch()>0)continue;}
      catch{if(!summaryLifetime.signal.aborted)process.stderr.write('{"code":"BUDGET_RECONCILIATION_RETRY"}\n');}
      await sleep(15000,undefined,{signal:summaryLifetime.signal}).catch(()=>{});
    }
  })():undefined;
  const rotationWork=keyRotation?(async()=>{
    while(!summaryLifetime.signal.aborted){
      try{if(await keyRotation.runOne())continue;}
      catch{if(!summaryLifetime.signal.aborted)process.stderr.write('{"code":"KEY_ROTATION_WORKER_RETRY"}\n');}
      await sleep(5000,undefined,{signal:summaryLifetime.signal}).catch(()=>{});
    }
  })():undefined;
  const roleExpiryWork=roles instanceof CustomRoles&&timed?(async()=>{
    while(!summaryLifetime.signal.aborted){
      try{if(await roles.expireOne())continue;}
      catch{if(!summaryLifetime.signal.aborted)process.stderr.write('{"code":"ROLE_EXPIRY_RETRY"}\n');}
      await sleep(5000,undefined,{signal:summaryLifetime.signal}).catch(()=>{});
    }
  })():undefined;
  const summaryWork=summaries?new SummaryWorker(summaries,summaryProvider({profile:job=>profile({tenantId:job.tenantId,userId:job.ownerId}),key,budget}),
    scoped?async job=>{if(!(await scoped.effective(job.tenantId,job.ownerId))['modelGateway.enabled'])
      throw new DomainError('MODEL_GATEWAY_DISABLED','当前范围未开启会议分析',503);}:undefined).run(summaryLifetime.signal):undefined;
  const fileWork=files?(async()=>{
    while(!summaryLifetime.signal.aborted){
      try{if(await files.runOne(summaryLifetime.signal))continue;}
      catch{if(!summaryLifetime.signal.aborted)process.stderr.write('{"code":"KNOWLEDGE_FILE_WORKER_RETRY"}\n');}
      await sleep(2000,undefined,{signal:summaryLifetime.signal}).catch(()=>{});
    }
  })():undefined;
  const documentWork=documents?(async()=>{
    while(!summaryLifetime.signal.aborted){
      try{if(await documents.runOne(summaryLifetime.signal))continue;}
      catch{if(!summaryLifetime.signal.aborted)process.stderr.write('{"code":"KNOWLEDGE_DOCUMENT_WORKER_RETRY"}\n');}
      await sleep(1500,undefined,{signal:summaryLifetime.signal}).catch(()=>{});
    }
  })():undefined;
  const indexWork=knowledgeIndex?(async()=>{
    while(!summaryLifetime.signal.aborted){
      try{
        const worked=await knowledgeIndex.runOne(summaryLifetime.signal);
        const cleaned=!summaryLifetime.signal.aborted&&await knowledgeIndex.cleanupOne(summaryLifetime.signal);
        if(worked||cleaned)continue;
      }
      catch{if(!summaryLifetime.signal.aborted)process.stderr.write('{"code":"KNOWLEDGE_INDEX_WORKER_RETRY"}\n');}
      await sleep(1500,undefined,{signal:summaryLifetime.signal}).catch(()=>{});
    }
  })():undefined;
  const cleanupWork=cleanup?(async()=>{
    while(!summaryLifetime.signal.aborted){
      try{if(await cleanup.runOne(summaryLifetime.signal))continue;}
      catch{if(!summaryLifetime.signal.aborted)process.stderr.write('{"code":"KNOWLEDGE_CLEANUP_WORKER_RETRY"}\n');}
      await sleep(1500,undefined,{signal:summaryLifetime.signal}).catch(()=>{});
    }
  })():undefined;
  const generationWork=generations?(async()=>{
    while(!summaryLifetime.signal.aborted){
      try{if(await generations.runOne(summaryLifetime.signal))continue;}
      catch{if(!summaryLifetime.signal.aborted)process.stderr.write('{"code":"KNOWLEDGE_GENERATION_WORKER_RETRY"}\n');}
      await sleep(1500,undefined,{signal:summaryLifetime.signal}).catch(()=>{});
    }
  })():undefined;
  const reconcileWork=reconciliation?(async()=>{
    while(!summaryLifetime.signal.aborted){
      try{await reconciliation.runOne(summaryLifetime.signal);}
      catch{if(!summaryLifetime.signal.aborted)process.stderr.write('{"code":"KNOWLEDGE_INDEX_RECONCILE_RETRY"}\n');}
      await sleep(15_000,undefined,{signal:summaryLifetime.signal}).catch(()=>{});
    }
  })():undefined;
  let stopping=false;
  const stop=async()=>{
    if(stopping)return;stopping=true;
    summaryLifetime.abort();
    credentialCache?.close();
    try{await app.close();await Promise.all([mcpWork,capabilityWork,credentialCacheWork,loginLimitWork,asrTicketWork,budgetAuditWork,budgetWork,rotationWork,roleExpiryWork,summaryWork,fileWork,documentWork,indexWork,cleanupWork,generationWork,reconcileWork]);await Promise.all([pool?.end(),asrLocks?.end(),fileLocks?.end(),vectorLocks?.end()]);}finally{if(process.connected)process.disconnect();}
  };
  process.once('SIGINT',()=>void stop());process.once('SIGTERM',()=>void stop());
  if(process.send){
    process.once('disconnect',()=>void stop());
    if(process.connected)process.send({type:'raccoon-api-ready',port});
    else await stop();
  }
}catch(e){await Promise.allSettled([pool?.end(),asrLocks?.end(),fileLocks?.end(),vectorLocks?.end()]);if(process.connected)process.disconnect();process.stderr.write(JSON.stringify({code:e instanceof DomainError?e.code:'STARTUP_FAILED'})+'\n');process.exitCode=1;}
