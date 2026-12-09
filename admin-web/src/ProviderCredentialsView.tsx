import {useCallback,useEffect,useState} from 'react';
import {Alert,Button,Card,Input,List,Popconfirm,Space,Tag,Typography} from 'antd';
import {PermissionGate} from './PermissionGate';
import {providerCredentialValue,type CredentialKey,type CredentialStatus} from '../../contracts/provider-credentials.js';

type Props={rpc:<T>(path:string,init?:RequestInit)=>Promise<T>;permissions:ReadonlySet<string>};
const base='/v1/admin/credentials';
const label={ACTIVE:'使用中',UNAVAILABLE:'目标不匹配',DRAFT:'待验证',VERIFIED:'已验证',STALE:'配置已变化，请重新录入',HISTORICAL:'历史版本',REVOKED:'已撤销'};
const providers:Record<CredentialKey,string>={'bailian.apiKey':'阿里云百炼','dashvector.apiKey':'DashVector'};

export function ProviderCredentialsView({rpc,permissions}:Props){
  const [status,setStatus]=useState<CredentialStatus>(),[error,setError]=useState(''),[busy,setBusy]=useState(false);
  const [values,setValues]=useState<Partial<Record<CredentialKey,string>>>({});
  const load=useCallback(async(signal?:AbortSignal)=>{
    try{const result=await rpc<CredentialStatus>(base,signal?{signal}:undefined);if(!signal?.aborted)setStatus(result);}
    catch(e){if(!signal?.aborted){setStatus(undefined);throw e;}}
  },[rpc]);
  useEffect(()=>{
    const c=new AbortController();
    void load(c.signal).catch(e=>setError(e instanceof Error?e.message:'无法读取凭据状态'));
    return()=>c.abort();
  },[load]);
  async function run(path?:string,payload?:object){
    if(busy)return;
    setBusy(true);setError('');
    try{if(path)await rpc(base+path,{method:'POST',body:JSON.stringify(payload)});await load();}
    catch(e){setError(e instanceof Error?e.message:'凭据操作失败，请刷新确认');}
    finally{setBusy(false);}
  }
  function stage(key:CredentialKey){
    const value=values[key]?.trim();
    if(!status||!value||!providerCredentialValue.test(value)||busy)return;
    setValues({...values,[key]:''});
    void run('/candidates',{key,candidateId:crypto.randomUUID(),expectedReleaseId:status.releaseId,value});
  }
  return <>
    <div className="page-heading"><Typography.Title level={2}>供应商凭据</Typography.Title>
      <Typography.Text type="secondary">录入、验证并启用新版本。后台只显示版本和状态。</Typography.Text></div>
    <Space direction="vertical" size="middle" style={{width:'100%'}}>
      <Button loading={busy} onClick={()=>void run()}>刷新凭据状态</Button>
      {error&&<Alert type="error" showIcon message={error} />}
      {status?.providers.map(({key,versions})=><Card key={key} title={providers[key]}>
        <PermissionGate permissions={permissions} capability="credentialReplace">
          <Space wrap><Input.Password aria-label={`${providers[key]} API Key`} autoComplete="new-password" maxLength={512}
            placeholder="输入待验证的 API Key" disabled={busy} value={values[key]??''} onChange={e=>setValues({...values,[key]:e.target.value})}/>
            <Button type="primary" disabled={busy||!providerCredentialValue.test(values[key]?.trim()??'')}
              onClick={()=>stage(key)}>保存候选</Button></Space>
        </PermissionGate>
        <List dataSource={versions} locale={{emptyText:'尚无凭据'}} renderItem={entry=>{
          const candidateId=entry.candidateId,expectedReleaseId=status.releaseId;
          const draft=entry.state==='DRAFT'||entry.state==='VERIFIED';
          return <List.Item actions={[
            <PermissionGate key="test" permissions={permissions} capability="credentialTest">{draft&&candidateId&&
              <Button disabled={busy} onClick={()=>void run('/test',{candidateId,expectedReleaseId})}>验证连通性</Button>}
            </PermissionGate>,
            <PermissionGate key="activate" permissions={permissions} capability="credentialActivate">{entry.state==='VERIFIED'&&candidateId&&
              <Popconfirm title="启用这个凭据版本？" description="新请求会使用新凭据，旧版本可在排空后撤销。"
                onConfirm={()=>run('/activate',{candidateId,expectedReleaseId})}><Button disabled={busy}>启用新版本</Button></Popconfirm>}
            </PermissionGate>,
            <PermissionGate key="revoke" permissions={permissions} capability="credentialRevoke">{entry.state!=='REVOKED'&&
              <Popconfirm title={entry.active?'撤销当前凭据会中断服务，继续？':'撤销这个凭据版本？'}
                description="仅在浣熊内撤销。供应商控制台的密钥需要单独处理。"
                onConfirm={()=>run('/revoke',{key,id:entry.id,version:entry.version,expectedReleaseId,confirmActive:entry.active})}>
                <Button danger disabled={busy}>撤销版本</Button>
              </Popconfirm>}
            </PermissionGate>,
          ]}><Space wrap>版本 {entry.version}<Tag color={entry.state==='ACTIVE'?'green':entry.state==='REVOKED'?'red':undefined}>
            {label[entry.state]}</Tag><Typography.Text type="secondary">{entry.createdAt}</Typography.Text></Space></List.Item>;
        }}/>
      </Card>)}
    </Space>
  </>;
}
