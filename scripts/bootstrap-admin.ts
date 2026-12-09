import mysql from 'mysql2/promise';
import type {RowDataPacket} from 'mysql2/promise';
import {randomUUID} from 'node:crypto';
import {databaseConnection} from '../server/config/bootstrap.js';
import {AuthService} from '../server/authz/auth-service.js';
import {normalizeEmail} from '../server/authz/login-rate-limiter.js';
import {adminAccess} from '../contracts/admin-access.js';

if(process.argv[2]!=='--confirm-bootstrap-admin'){
  process.stderr.write(JSON.stringify({code:'EXPLICIT_BOOTSTRAP_FLAG_REQUIRED'})+'\n');process.exitCode=2;
}else{
  let pool:mysql.Pool|undefined;const chunks:Buffer[]=[];let size=0;
  try{
    for await(const chunk of process.stdin){const b=Buffer.from(chunk);size+=b.length;if(size>8192)throw new Error('INPUT_TOO_LARGE');chunks.push(b);}
    const raw=Buffer.concat(chunks);const input=JSON.parse(raw.toString('utf8')) as {email?:unknown;tenantId?:unknown;password?:unknown;
      auditDelegation?:unknown;keyDelegation?:unknown;providerDelegation?:unknown;budgetDelegation?:unknown;deviceDelegation?:unknown;
      toolDelegation?:unknown};raw.fill(0);chunks.forEach(b=>b.fill(0));
    if(typeof input.email!=='string'||typeof input.tenantId!=='string'||typeof input.password!=='string'||
      [input.auditDelegation,input.keyDelegation,input.providerDelegation,input.budgetDelegation,input.deviceDelegation,input.toolDelegation]
        .some(flag=>flag!==undefined&&typeof flag!=='boolean'))throw new Error('INVALID_INPUT');
    const passwordHash=await AuthService.passwordHash(input.password);input.password='';
    pool=mysql.createPool({...databaseConnection(),connectionLimit:1});const connection=await pool.getConnection();let lockHeld=false;
    try{
      const [lockRows]=await connection.execute<RowDataPacket[]>(`SELECT GET_LOCK('raccoon:bootstrap:first-admin',10) AS acquired`);
      if(lockRows[0]?.acquired!==1)throw new Error('BOOTSTRAP_BUSY');lockHeld=true;
      await connection.beginTransaction();
      const [users]=await connection.execute<RowDataPacket[]>(`SELECT COUNT(*) AS count FROM users`);
      const [admins]=await connection.execute<RowDataPacket[]>(`SELECT COUNT(*) AS count FROM role_grants
        WHERE scope_type='SYSTEM' AND permission_code='admin.console.enter' AND revoked_at IS NULL`);
      if(Number(users[0]?.count)!==0||Number(admins[0]?.count)!==0)throw new Error('BOOTSTRAP_NOT_ALLOWED');
      const userId=randomUUID();const email=normalizeEmail(input.email);
      await connection.execute(`INSERT INTO users(user_id,email,password_hash,tenant_id) VALUES(?,?,?,?)`,[userId,email,passwordHash,input.tenantId]);
      const providerCodes=['credential.metadata.read','credential.secret.replace','credential.secret.test','credential.secret.rotate','credential.secret.revoke'];
      const budgetCodes=['budget.read','budget.update','budget.reconcile','budget.correct','budget.export'];
      const deviceCodes=adminAccess.deviceRevoke.slice(1);
      const systemCodes=new Set([...adminAccess.access,...adminAccess.configWrite,...(input.auditDelegation?adminAccess.auditExport:[]),
        ...(input.keyDelegation?adminAccess.keyRotation:[]),...(input.providerDelegation?providerCodes:[]),...(input.budgetDelegation?budgetCodes:[]),
        ...(input.deviceDelegation?deviceCodes:[])]);
      if(input.auditDelegation){
        const [auditCodes]=await connection.execute<RowDataPacket[]>(`SELECT permission_code FROM permission_catalog
          WHERE enabled=1 AND permission_code IN ('audit.read','audit.export') FOR SHARE`);
        if(auditCodes.length!==2)throw new Error('AUDIT_PERMISSION_CATALOG_NOT_READY');
      }
      if(input.keyDelegation){
        const [codes]=await connection.execute<RowDataPacket[]>(`SELECT permission_code FROM permission_catalog
          WHERE enabled=1 AND permission_code IN ('credential.metadata.read','credential.key.rotate') FOR SHARE`);
        if(codes.length!==2)throw new Error('KEY_PERMISSION_CATALOG_NOT_READY');
      }
      if(input.providerDelegation){
        const [codes]=await connection.execute<RowDataPacket[]>(`SELECT permission_code FROM permission_catalog
          WHERE enabled=1 AND permission_code IN (${providerCodes.map(()=>'?').join(',')}) FOR SHARE`,providerCodes);
        if(codes.length!==providerCodes.length)throw new Error('PROVIDER_PERMISSION_CATALOG_NOT_READY');
      }
      if(input.budgetDelegation){
        const [codes]=await connection.execute<RowDataPacket[]>(`SELECT permission_code FROM permission_catalog
          WHERE enabled=1 AND permission_code IN (${budgetCodes.map(()=>'?').join(',')}) FOR SHARE`,budgetCodes);
        if(codes.length!==budgetCodes.length)throw new Error('BUDGET_PERMISSION_CATALOG_NOT_READY');
      }
      if(input.deviceDelegation){
        const [codes]=await connection.execute<RowDataPacket[]>(`SELECT permission_code FROM permission_catalog
          WHERE enabled=1 AND permission_code IN (?,?) FOR SHARE`,deviceCodes);
        if(codes.length!==deviceCodes.length)throw new Error('DEVICE_PERMISSION_CATALOG_NOT_READY');
      }
      if(input.toolDelegation){
        const [codes]=await connection.execute<RowDataPacket[]>(`SELECT permission_code FROM permission_catalog WHERE enabled=1
          AND permission_code='extension.execute' AND JSON_CONTAINS(allowed_scopes_json, '"TENANT"') FOR SHARE`);
        if(!/^[A-Za-z0-9_-]{1,64}$/.test(input.tenantId)||input.tenantId.toUpperCase()==='SYSTEM'||codes.length!==1)
          throw new Error('TOOL_PERMISSION_CATALOG_NOT_READY');
      }
      const initialGrants=[...[...systemCodes].map(code=>[code,'SYSTEM','SYSTEM']),
        ...['meeting.read','meeting.event.write','knowledge.read','knowledge.manage'].map(code=>[code,'SELF',userId]),
        ...(input.toolDelegation?[['extension.execute','TENANT',input.tenantId]]:[])];
      for(const [permissionCode,scope,scopeId] of initialGrants)await connection.execute(`INSERT INTO role_grants
        (grant_id,user_id,permission_code,scope_type,scope_id,granted_by) VALUES(?,?,?,?,?,?)`,[randomUUID(),userId,permissionCode!,scope!,scopeId!,userId]);
      await connection.execute(`INSERT INTO audit_log(audit_id,actor_id,action_code,resource_type,resource_id,details_json)
        VALUES(?,?,'auth.bootstrap_admin','USER',?,JSON_OBJECT('permissions',?,'auditDelegation',?,'keyDelegation',?,'providerDelegation',?,'budgetDelegation',?,'deviceDelegation',?,'toolDelegation',?))`,
      [randomUUID(),userId,userId,initialGrants.length,Boolean(input.auditDelegation),Boolean(input.keyDelegation),Boolean(input.providerDelegation),
        Boolean(input.budgetDelegation),Boolean(input.deviceDelegation),Boolean(input.toolDelegation)]);
      await connection.commit();process.stdout.write(JSON.stringify({status:'admin_created',userId})+'\n');
    }catch(error){await connection.rollback();throw error;}finally{
      if(lockHeld)await connection.query(`SELECT RELEASE_LOCK('raccoon:bootstrap:first-admin')`).catch(()=>{});
      connection.release();
    }
  }catch(error){process.stderr.write(JSON.stringify({code:error instanceof Error&&['BOOTSTRAP_NOT_ALLOWED','AUDIT_PERMISSION_CATALOG_NOT_READY','KEY_PERMISSION_CATALOG_NOT_READY','PROVIDER_PERMISSION_CATALOG_NOT_READY','BUDGET_PERMISSION_CATALOG_NOT_READY','DEVICE_PERMISSION_CATALOG_NOT_READY','TOOL_PERMISSION_CATALOG_NOT_READY']
    .includes(error.message)?error.message:'ADMIN_BOOTSTRAP_FAILED'})+'\n');process.exitCode=1;}
  finally{chunks.forEach(b=>b.fill(0));await pool?.end();}
}
