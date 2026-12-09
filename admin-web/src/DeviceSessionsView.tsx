import {useEffect,useState} from 'react';
import {Alert,Button,List,Modal,Popconfirm,Space,Tag,Typography} from 'antd';
import type {DeviceSession} from '../../contracts/auth-devices.js';

const clientNames={windows:'Windows 桌面',admin:'管理后台',other:'其他登录端'};
const local=(date:string)=>new Date(date).toLocaleString('zh-CN');
export function DeviceSessionsView({close,rpc}:{close:()=>void;rpc:<T>(path:string,init?:RequestInit)=>Promise<T>}){
  const [devices,setDevices]=useState<DeviceSession[]>([]),[revision,reload]=useState(0),[failure,setFailure]=useState('');
  const [loading,setLoading]=useState(true),[revoking,setRevoking]=useState<string>();
  useEffect(()=>{
    const work=new AbortController();
    setFailure('');setLoading(true);
    void rpc<{devices:DeviceSession[]}>('/v1/auth/devices',{signal:work.signal}).then(r=>{
      if(!work.signal.aborted)setDevices(r.devices);
    }).catch(e=>{if(!work.signal.aborted)setFailure(e instanceof Error?e.message:'无法读取登录设备');})
      .finally(()=>{if(!work.signal.aborted)setLoading(false);});
    return()=>work.abort();
  },[revision,rpc]);
  async function revoke(id:string){
    if(loading||revoking)return;
    setRevoking(id);setFailure('');
    try{
      await rpc('/v1/auth/devices/'+id,{method:'DELETE'});
      setDevices(items=>items.filter(d=>d.deviceId!==id));
    }catch(e){setFailure(e instanceof Error?e.message:'无法撤销该登录');}
    finally{setRevoking(undefined);}
  }
  return <Modal open title="我的登录设备" onCancel={close} footer={<Space>
    <Button onClick={()=>reload(v=>v+1)} disabled={!!revoking} loading={loading}>刷新</Button><Button onClick={close}>关闭</Button>
  </Space>}>
    {failure&&<Alert showIcon type="error" message={failure}/>}
    <List loading={loading} dataSource={devices} rowKey="deviceId" locale={{emptyText:'无其他登录记录'}} renderItem={item=><List.Item
      actions={item.current?[]:[<Popconfirm key="revoke" title="撤销此设备的登录？" description="该设备将需要重新登录。"
        okText="撤销登录" cancelText="取消" onConfirm={()=>revoke(item.deviceId)}>
        <Button danger loading={revoking===item.deviceId} disabled={loading||!!revoking}>撤销</Button>
      </Popconfirm>]}>
      <List.Item.Meta title={<Space>{clientNames[item.client]}{item.current&&<Tag color="blue">当前设备</Tag>}</Space>}
        description={<Typography.Text type="secondary">登录 {local(item.createdAt)} · 最近续期 {local(item.lastRenewedAt)}</Typography.Text>}/>
    </List.Item>}/>
  </Modal>;
}
