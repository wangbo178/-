import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createServer} from 'node:net';
import {Readable} from 'node:stream';
import {fileVerifier,loopbackClam} from '../server/knowledge/verify-file.js';
import {ossObjects,purgeOssObject} from '../server/knowledge/oss.js';

test('OSS 清理按精确对象名删除所有历史版本和标记，并验证剩余记录',async()=>{
  const name='tenants/mock/files/sample/original',versions=new Map([['null',name],['old',name],['marker',name],['other',name+'-neighbor']]);
  let sticky=true,currentRemoves=0;
  const client={
    getBucketVersioning:async()=>({versionStatus:'Suspended'}),
    getBucketVersions:async({prefix}:{prefix:string})=>{
      assert.equal(prefix,name);
      const entries=[...versions].map(([versionId,name])=>({versionId,name}));
      return {objects:entries.filter(x=>x.versionId!=='marker'),deleteMarker:entries.filter(x=>x.versionId==='marker'),isTruncated:false};
    },
    delete:async(key:string,{versionId}:{versionId:string})=>{
      assert.equal(key,name);assert.notEqual(versionId,'other');
      if(versionId!=='old'||!sticky)versions.delete(versionId);
    }
  };
  const unversioned=async()=>{currentRemoves++;};
  await assert.rejects(purgeOssObject(client,'mock-bucket',name,unversioned),{code:'KNOWLEDGE_STORAGE_UNAVAILABLE'});
  sticky=false;
  await purgeOssObject(client,'mock-bucket',name,unversioned);
  assert.deepEqual([...versions.keys()],['other']);
  assert.equal(currentRemoves,0);
  await purgeOssObject({...client,getBucketVersioning:async()=>({})},'mock-bucket',name,unversioned);
  assert.equal(currentRemoves,1);
});
import {zip} from './fixtures/documents.js';

const docx='application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const signal=new AbortController().signal;
const sha=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
test('文件校验按实际内容拒绝伪装 PDF、无效 UTF-8、DOCX 高压缩比及路径穿越',async()=>{
  let scanned=0;
  const verify=fileVerifier(async()=>{scanned++;return 'clean';});
  const run=(b:Buffer,mime:'text/plain'|'application/pdf'|typeof docx)=>verify(Readable.from([b.subarray(0,5),b.subarray(5)]),
    {size:b.length,sha256:sha(b),mime},signal);
  const standard:[string,Buffer][]=[['[Content_Types].xml',Buffer.from('<Types/>')],['word/document.xml',Buffer.from('<document/>')]];
  await run(zip(standard),docx);
  await run(Buffer.from('可验证的文本'),'text/plain');
  await assert.rejects(run(Buffer.from('不是真 PDF'),'application/pdf'),{code:'FILE_CONTENT_INVALID'});
  await assert.rejects(run(Buffer.from([0xc3,0x28]),'text/plain'),{code:'FILE_CONTENT_INVALID'});
  await assert.rejects(run(zip([...standard,['word/media/big.xml',Buffer.alloc(64000,65)]]),docx),{code:'FILE_CONTENT_INVALID'});
  await assert.rejects(run(zip([...standard,['../outside',Buffer.from('synthetic')]]),docx),{code:'FILE_CONTENT_INVALID'});
  assert.equal(scanned,2);
});

test('ClamD 流只发送固定帧，清洁、命中及不完整回执分别处理',async()=>{
  let mode:'ok'|'found'|'broken'='ok';
  const sample=Buffer.alloc(65539,65);
  const server=createServer(socket=>{
    let chunks:Buffer[]=[],pending=Buffer.alloc(0),reading=false;
    socket.on('data',chunk=>{
      pending=Buffer.concat([pending,chunk]);
      if(!reading){
        if(pending.length<10)return;
        assert.equal(pending.subarray(0,10).toString(),'zINSTREAM\0');
        pending=pending.subarray(10);reading=true;
      }
      while(pending.length>=4){
        const size=pending.readUInt32BE(0);
        if(size===0){
          assert.deepEqual(Buffer.concat(chunks),sample);chunks=[];
          const verdict=mode==='ok'?'stream: OK\0':mode==='found'?'stream: synthetic-test FOUND\0':'stream: OK';
          socket.end(verdict);return;
        }
        assert.ok(size<=65536);
        if(pending.length<4+size)return;
        chunks.push(pending.subarray(4,4+size));pending=pending.subarray(4+size);
      }
    });
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  try{
    const addr=server.address();assert.ok(addr&&typeof addr==='object');
    const scan=loopbackClam(addr.port);
    assert.equal(await scan(sample,signal),'clean');
    mode='found';assert.equal(await scan(sample,signal),'infected');
    mode='broken';await assert.rejects(scan(sample,signal),{code:'SCAN_UNAVAILABLE'});
  }finally{await new Promise<void>(resolve=>server.close(()=>resolve()));}
});

test('OSS 配置仅接受区域对应 HTTPS 端点，使用固定角色元数据并缓存短期凭据',async()=>{
  let endpoint='https://outside.example';
  const config=async()=>({'oss.bucket':'isolated-test','oss.region':'cn-shanghai','oss.endpoint':endpoint,
    'oss.runtimeRoleArn':'acs:ram::1234567890123456:role/test','oss.runtimeIdentityReady':true,'oss.authMode':'ecs-ram-role'});
  const called:string[]=[];
  const resolve=ossObjects(config,async(path,method,headers)=>{
    called.push(method+' '+path);
    if(method==='PUT'){
      assert.equal(path,'api/token');
      assert.equal(headers['X-aliyun-ecs-metadata-token-ttl-seconds'],'60');return 'test-token-only';
    }
    assert.equal(headers['X-aliyun-ecs-metadata-token'],'test-token-only');
    return JSON.stringify({Code:'Success',AccessKeyId:'fake-id',AccessKeySecret:'fake-key',
      SecurityToken:'fake-token',Expiration:new Date(Date.now()+60*60_000).toISOString()});
  });
  await assert.rejects(resolve(),{code:'KNOWLEDGE_STORAGE_UNAVAILABLE'});
  assert.deepEqual(called,[]);
  endpoint='https://oss-cn-shanghai.aliyuncs.com';
  const [left,right]=await Promise.all([resolve(),resolve()]);
  assert.equal(left.id,right.id);
  assert.deepEqual(called,['PUT api/token','GET meta-data/ram/security-credentials/test']);
});
