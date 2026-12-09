import {useRef,useState,useEffect} from 'react';
import {Alert,Button,Card,Form,Input,List,Popconfirm,Space,Tag,Typography} from 'antd';
import {allowsAdmin} from '../../contracts/admin-access.js';
import type {ManagedDeviceSessions} from '../../contracts/auth-devices.js';

const clients={windows:'Windows 桌面',admin:'管理后台',other:'其他登录端'};
const base='/v1/admin/devices';
const format=(date:string)=>new Date(date).toLocaleString('zh-CN');

export function ManagedDevicesView({permissions,rpc}:{permissions:ReadonlySet<string>;rpc:<T>(path:string,init?:RequestInit)=>Promise<T>}){
  const [result,setResult]=useState<ManagedDeviceSessions>();
  const [error,setError]=useState(''),[busy,setBusy]=useState(false),[notice,setNotice]=useState('');
  const [revoking,setRevoking]=useState<string>();
  const lookup=useRef<AbortController|undefined>(undefined);
  useEffect(()=>()=>lookup.current?.abort(),[]);
  async function search({email}:{email:string}){
    if(revoking)return;
    lookup.current?.abort();
    const request=new AbortController();lookup.current=request;
    setResult(undefined);setError('');setNotice('');setBusy(true);
    try{
      const next=await rpc<ManagedDeviceSessions>(base+'/lookup',{method:'POST',body:JSON.stringify({email:email.trim()}),signal:request.signal});
      if(!request.signal.aborted)setResult(next);
    }catch(e){if(!request.signal.aborted)setError(e instanceof Error?e.message:'查询登录设备失败');}
    finally{if(!request.signal.aborted)setBusy(false);}
  }
  async function revoke(deviceId:string){
    if(!result||busy||revoking||!allowsAdmin(permissions,'deviceRevoke'))return;
    const owner=result.account.userId;
    setRevoking(deviceId);setError('');setNotice('');
    try{
      await rpc(`${base}/${owner}/${deviceId}`,{method:'DELETE'});
      setResult(current=>current?.account.userId===owner?{...current,devices:current.devices.filter(d=>d.deviceId!==deviceId)}:current);
      setNotice('已撤销该设备的登录');
    }catch(e){setError(e instanceof Error?e.message:'撤销登录失败');}
    finally{setRevoking(undefined);}
  }
  return <>
    <div className="page-heading"><Typography.Title level={2}>用户登录设备</Typography.Title>
      <Typography.Text type="secondary">输入账号的完整邮箱，查看有效的设备会话。</Typography.Text></div>
    <Card className="editor-card">
      <Form<{email:string}> layout="inline" onFinish={search}>
        <Form.Item name="email" label="账号邮箱" rules={[{required:true,message:'请输入完整邮箱'}]}>
          <Input type="email" maxLength={320} disabled={!!revoking} />
        </Form.Item>
        <Button type="primary" htmlType="submit" loading={busy} disabled={!!revoking}>查询设备</Button>
      </Form>
      {error&&<Alert className="notice" type="error" showIcon message={error}/>}
      {notice&&<Alert className="notice" type="success" showIcon message={notice}/>}
      {result&&<List className="notice" header={<Space wrap><Typography.Text strong>{result.account.email}</Typography.Text>
        <Tag>租户 {result.account.tenantId}</Tag>{!result.account.enabled&&<Tag>账号已停用</Tag>}</Space>}
        dataSource={result.devices} rowKey="deviceId" locale={{emptyText:'没有有效的登录设备'}} renderItem={item=><List.Item
          actions={!item.current&&allowsAdmin(permissions,'deviceRevoke')?[<Popconfirm key="revoke" title="撤销此设备的登录？"
            description={`${result.account.email} 在此设备上需要重新登录。`} okText="撤销登录" cancelText="取消" onConfirm={()=>revoke(item.deviceId)}>
            <Button danger loading={revoking===item.deviceId} disabled={!!revoking}>撤销</Button>
          </Popconfirm>]:[]}>
          <List.Item.Meta title={<Space>{clients[item.client]}{item.current&&<Tag color="blue">当前设备</Tag>}</Space>}
            description={`登录 ${format(item.createdAt)} · 最近续期 ${format(item.lastRenewedAt)} · 到期 ${format(item.expiresAt)}`}/>
        </List.Item>}/>}
    </Card>
  </>;
}
