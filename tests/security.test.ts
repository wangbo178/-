import {test} from 'node:test';import assert from 'node:assert/strict';import {generateKeyPairSync,randomBytes} from 'node:crypto';
import {PrivateKeyRing,encryptSecret,decryptSecret,rewrapSecret} from '../server/config/crypto.js';
import {can,authorizeAdmin,type Principal} from '../server/authz/permissions.js';
import {databaseConnection,loadPrivateKeyRing} from '../server/config/bootstrap.js';
function pem(){return generateKeyPairSync('rsa',{modulusLength:2048}).privateKey.export({type:'pkcs8',format:'pem'}).toString();}
const ring=new PrivateKeyRing({old:pem(),next:pem()});
const ctx={databaseScope:'test',scopeType:'TENANT',scopeId:'t1',configKey:'api.key',secretId:'secret1',secretVersion:1};
test('混合加密支持长配置，每次随机密文，认证后还原',()=>{
  const plain=randomBytes(5000);const a=encryptSecret(plain,ctx,'old',ring),b=encryptSecret(plain,ctx,'old',ring);
  assert.deepEqual(decryptSecret(a,ctx,ring),plain);assert.notDeepEqual(a.nonce,b.nonce);assert.notDeepEqual(a.ciphertext,b.ciphertext);
});
test('跨租户复制密文或篡改tag和DEK拒绝解密',()=>{
  const s=encryptSecret(Buffer.from('only for tenant1'),ctx,'old',ring);
  assert.throws(()=>decryptSecret(s,{...ctx,scopeId:'tenant2'},ring),/解密失败/);
  assert.throws(()=>decryptSecret({...s,authTag:Buffer.alloc(16)},ctx,ring),/解密失败/);
  assert.throws(()=>decryptSecret({...s,encryptedDek:randomBytes(256)},ctx,ring),/解密失败/);
});
test('RSA轮换只重封DEK，正文及tag不变，能用新私钥解密',()=>{
  const s=encryptSecret(Buffer.from('rotatable'),ctx,'old',ring);const next=rewrapSecret(s,'next',ring);
  assert.deepEqual(next.ciphertext,s.ciphertext);assert.deepEqual(next.authTag,s.authTag);
  assert.equal(decryptSecret(next,ctx,ring).toString(),'rotatable');
});
test('操作和数据范围不从不同grant交叉拼接，跨租户拒绝',()=>{
  const p:Principal={userId:'u1',tenantId:'t1',enabled:true,grants:[
    {permissionCode:'publish',scope:{type:'SELF'}},{permissionCode:'read',scope:{type:'TENANT'}}]};
  const other={tenantId:'t1',ownerId:'u2'};
  assert.equal(can(p,'read',other),true);assert.equal(can(p,'publish',other),false);
  assert.equal(can(p,'read',{tenantId:'t2',ownerId:'u1'}),false);
  assert.throws(()=>authorizeAdmin(p,['read'],other));
});
test('空知识库范围无权限，禁用用户无权限',()=>{
  const p:Principal={userId:'u',tenantId:'t',enabled:true,grants:[{permissionCode:'read',scope:{type:'ASSIGNED_KBS',kbIds:[]}}]};
  assert.equal(can(p,'read',{tenantId:'t',ownerId:'u',kbId:'any'}),false);
  assert.equal(can({...p,enabled:false},'read',{tenantId:'t',ownerId:'u'}),false);
});
test('缺DB和私钥时明确阻断，不使用源文件中的资源配置兜底',()=>{
  assert.throws(()=>databaseConnection({}),/数据库/);assert.throws(()=>loadPrivateKeyRing({}),/私钥/);
});
