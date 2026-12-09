import {useEffect,useState} from 'react';
import {Alert,Button,Card,Checkbox,Descriptions,Select,Space,Typography} from 'antd';
import {PermissionGate} from './PermissionGate';
import type {KeyStatus,StartKeyRotation} from '../../contracts/encryption-profiles.js';

type Props={rpc:<T>(path:string,init?:RequestInit)=>Promise<T>;permissions:ReadonlySet<string>};
const statusLabel:Record<string,string>={RUNNING:'正在迁移',COMPLETED:'已完成'};

export function KeyStatusView({rpc,permissions}:Props){
  const [status,setStatus]=useState<KeyStatus>(),[error,setError]=useState(''),[busy,setBusy]=useState(false);
  const [selected,setSelected]=useState<string>(),[confirmed,setConfirmed]=useState(false);
  const [retry,setRetry]=useState<StartKeyRotation>(),[reload,setReload]=useState(0);
  const [uncertain,setUncertain]=useState(false);
  const running=status?.rotation?.status==='RUNNING';
  useEffect(()=>{
    const controller=new AbortController();
    const read=()=>rpc<KeyStatus>('/v1/admin/security/key-status',{signal:controller.signal}).then(value=>{
      if(!controller.signal.aborted){setStatus(value);if(!uncertain)setError('');}
    }).catch(e=>{
      if(!controller.signal.aborted){setStatus(undefined);setError(e instanceof Error?e.message:'无法读取加密状态');}
    });
    void read();
    const timer=running?window.setInterval(()=>void read(),3000):undefined;
    return()=>{controller.abort();if(timer!==undefined)clearInterval(timer);};
  },[rpc,reload,running,uncertain]);
  const candidates=status?.loadedKeys.filter(key=>key.eligible)??[];
  const key=candidates.find(x=>x.keyId===selected);
  async function submit(){
    if(!status?.profile?.available||!key||!confirmed||busy||running)return;
    const request=retry?.keyId===key.keyId&&retry.fingerprint===key.fingerprint&&retry.expectedReleaseId===status.releaseId?
      retry:{commandId:crypto.randomUUID(),expectedReleaseId:status.releaseId,keyId:key.keyId,fingerprint:key.fingerprint,
        confirmedFleet:true} satisfies StartKeyRotation;
    setRetry(request);setBusy(true);setError('');setUncertain(false);
    try{
      await rpc('/v1/admin/security/key-rotation',{method:'POST',body:JSON.stringify(request)});
      setConfirmed(false);setSelected(undefined);setRetry(undefined);setReload(n=>n+1);
    }catch(e){setUncertain(true);setError(e instanceof Error?e.message:'提交结果未知，请刷新确认');setReload(n=>n+1);}
    finally{setBusy(false);}
  }
  return <>
    <div className="page-heading"><Typography.Title level={2}>加密密钥状态</Typography.Title>
      <Typography.Text type="secondary">查看正在使用的 RSA 密钥及重封进度。此页不显示私钥或供应商凭据。</Typography.Text></div>
    <Card className="editor-card"><Space direction="vertical" size="middle" style={{width:'100%'}}>
      <Button disabled={busy} onClick={()=>{setUncertain(false);setReload(n=>n+1);}}>刷新状态</Button>
      {error&&<Alert type="error" showIcon message={error} />}
      {status?.rotation?.lastErrorCode&&<Alert type="warning" showIcon message="本批次无法重封，已保留已完成的进度。请联系部署负责人检查加密记录。" />}
      {status&&<Descriptions bordered size="small" column={1} items={[
        {key:'id',label:'当前密钥',children:status.profile?.keyId??'未配置'},
        {key:'fp',label:'公钥 SHA-256 指纹',children:status.profile?.fingerprint??'—'},
        {key:'available',label:'当前实例密钥',children:status.profile?.available?'已加载且指纹匹配':'不可用'},
        {key:'progress',label:'轮换进度',children:status.rotation?
          `${statusLabel[status.rotation.status]??'未知'} · ${status.rotation.rewrapped} 条`:'暂无任务'},
        ...(running?[{key:'source',label:'旧密钥',children:`${status.rotation?.fromKeyId} · ${status.rotation?.sourceKeyAvailable?'已加载':'不可用'}`}]:[]),
      ]}/>}
      <PermissionGate permissions={permissions} capability="keyRotation">
        {status?.profile?.available&&!running&&<Space direction="vertical">
          <Select aria-label="新密钥" value={selected} placeholder="选择已加载的新密钥" disabled={busy} style={{minWidth:240}}
            options={candidates.map(x=>({label:x.keyId,value:x.keyId}))} onChange={id=>{setSelected(id);setConfirmed(false);}}/>
          {key&&<Typography.Text>新公钥指纹：{key.fingerprint}</Typography.Text>}
          <Checkbox disabled={busy||!key} checked={confirmed} onChange={e=>setConfirmed(e.target.checked)}>
            已确认所有运行实例同时加载了新旧密钥，且新公钥指纹一致
          </Checkbox>
          <Button type="primary" disabled={!key||!confirmed} loading={busy} onClick={()=>void submit()}>开始重封</Button>
        </Space>}
      </PermissionGate>
    </Space></Card>
  </>;
}
