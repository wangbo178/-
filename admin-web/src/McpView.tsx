import {useEffect,useState} from 'react';
import {Alert,Button,Card,Collapse,Input,List,Popconfirm,Space,Tag,Typography} from 'antd';

type Tool={name:string;description:string;fingerprint:string|null;requiresTask:boolean;schemaOmitted?:boolean;inputSchema?:unknown;outputSchema?:unknown};
type Peer={id:string;url:string;enabled:boolean;status:string;errorCode:string|null;protocolVersion:string|null;discovered:number;policies:number;requiresCredential:boolean};
type View={releaseId:string;servers:Peer[];settings:object};
type Details={tools:Tool[];observedAt:string|null;stale:boolean};
const base='/v1/admin/mcp';
const states:Record<string,string>={DISABLED:'停用',CONNECTING:'正在连接',RECONNECTING:'正在重连',READY:'可用',DISCONNECTED:'已断开'};

export function McpView({rpc,writable}:{rpc:<T>(path:string,init?:RequestInit)=>Promise<T>;writable:boolean}){
  const [data,setData]=useState<View>(),[draft,setDraft]=useState(''),[draftBase,setDraftBase]=useState(''),
    [details,setDetails]=useState<{id:string;value:Details}>();
  const [busy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState('');
  const format=(v:unknown)=>JSON.stringify(v,null,2);
  const load=async(reset:boolean,signal?:AbortSignal)=>{
    const view=await rpc<View>(base,signal?{signal}:undefined);
    if(signal?.aborted)return;
    setData(view);if(reset){setDraft(format(view.settings));setDraftBase(view.releaseId);}
  };
  useEffect(()=>{
    const abort=new AbortController();setData(undefined);setDraft('');setDraftBase('');setDetails(undefined);
    void load(true,abort.signal).catch(e=>{if(!abort.signal.aborted)setError(String(e.message??e));});
    return ()=>abort.abort();
  },[rpc]);
  async function act(fn:()=>Promise<void>){
    if(busy)return;
    setBusy(true);setError('');setNotice('');
    try{await fn();}catch(e){setError(e instanceof Error?e.message:'操作失败');}finally{setBusy(false);}
  }
  const open=async(id:string)=>setDetails({id,value:await rpc<Details>(`${base}/${id}/tools`)});
  return <>
    <div className="page-heading"><Typography.Title level={2}>远程 MCP 工具</Typography.Title>
      <Typography.Text type="secondary">先登记地址并探测，再按工具确认清单、风险类别和可用租户。</Typography.Text></div>
    {error&&<Alert showIcon type="error" message={error} className="notice"/>}
    {notice&&<Alert showIcon type="success" message={notice} className="notice"/>}
    <Card className="editor-card" title="已登记的服务" extra={<Button disabled={busy} onClick={()=>void act(async()=>{
      await load(false);if(details)await open(details.id);
    })}>刷新状态</Button>}>
      <List dataSource={data?.servers??[]} rowKey="id" locale={{emptyText:'没有登记远程服务'}} renderItem={item=><List.Item actions={[
        <Button key="show" onClick={()=>void act(()=>open(item.id))} disabled={busy}>查看清单</Button>,
        <Button key="probe" onClick={()=>void act(async()=>{
          await rpc(`${base}/${item.id}/probe`,{method:'POST'});await load(false);await open(item.id);setNotice('已读取远端工具清单');
        })} disabled={busy}>探测</Button>,
        ...(item.status==='DISCONNECTED'?[<Button key="retry" onClick={()=>void act(async()=>{
          await rpc(`${base}/${item.id}/retry`,{method:'POST'});await load(false);
        })} disabled={busy}>重新连接</Button>]:[])
      ]}><List.Item.Meta title={<Space wrap>{item.id}<Tag>{states[item.status]??item.status}</Tag></Space>}
        description={<>{item.url} · 已发现 {item.discovered} 项 · 已配置 {item.policies} 项 {item.errorCode&&<>· {item.errorCode}</>}</>}/></List.Item>}/>
      {details&&<div className="notice"><Typography.Title level={5}>{details.id} 的工具</Typography.Title>
        {details.value.stale&&<Alert type="warning" showIcon message="当前发布版本暂无清单，请重新探测。"/>}
        <Typography.Text type="secondary">{details.value.observedAt??'尚未探测'}</Typography.Text>
        {details.value.tools.length?<Collapse items={details.value.tools.map(tool=>({key:tool.name,label:tool.name,children:<Space orientation="vertical" style={{width:'100%'}}>
          <Typography.Text>{tool.description||'无说明'}</Typography.Text>
          {tool.fingerprint&&<Typography.Text copyable code>{tool.fingerprint}</Typography.Text>}
          {tool.requiresTask&&<Tag>需要远端任务模式</Tag>}
          <Input.TextArea readOnly aria-label={`${tool.name} 的 Schema`} rows={5}
            value={tool.schemaOmitted?'清单过大；此处仅显示摘要。':format({input:tool.inputSchema,output:tool.outputSchema})}/>
        </Space>}))}/>:<div>没有发现工具。</div>}
      </div>}
    </Card>
    {writable&&data&&<Card className="editor-card notice" title="发布远程工具配置">
      <Alert type="info" showIcon message="这里填写凭据引用名称。令牌由部署环境注入。" className="notice"/>
      {draftBase!==data.releaseId&&<Alert type="warning" showIcon message="配置版本已更新，请重新读取后再发布。"/>}
      <Input.TextArea aria-label="远程工具配置 JSON" value={draft} onChange={e=>setDraft(e.target.value)} readOnly={busy}
        spellCheck={false} autoSize={{minRows:8,maxRows:22}} className="json-editor"/>
      <Space className="notice"><Button disabled={busy} onClick={()=>void act(()=>load(true))}>重新读取配置</Button>
        <Popconfirm title="发布远程工具配置？" description="启用后，仅匹配已审核清单摘要和租户范围的工具可申请执行。"
          okText="发布配置" cancelText="取消" onConfirm={()=>act(async()=>{
            await rpc(base,{method:'PUT',body:JSON.stringify({expectedReleaseId:draftBase,settings:JSON.parse(draft)})});
            await load(true);setDetails(undefined);setNotice('远程工具配置已发布');
          })}><Button type="primary" disabled={busy||draftBase!==data.releaseId}>发布配置</Button></Popconfirm></Space>
    </Card>}
  </>;
}
