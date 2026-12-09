import {useState} from 'react';
import {Alert,Button,Card,Input,InputNumber,Popconfirm,Select,Space,Table,Typography} from 'antd';
import {scopedConfigValues,type ScopedConfigView,type ScopedKey,type ScopedValues} from '../../contracts/scoped-config.js';

const fields=[
  {key:'modelGateway.enabled',label:'会议分析和纪要'},
  {key:'asr.enabled',label:'实时转写'},
  {key:'modelGateway.maxOutputTokens',label:'模型输出 Token 上限'},
  {key:'desktop.captionFontSize',label:'默认字幕字号'},
] satisfies {key:ScopedKey;label:string}[];
type Release={releaseId:string;publishedAt:string};
type Rpc=<T>(path:string,init?:RequestInit)=>Promise<T>;
const show=(value:unknown)=>typeof value==='boolean'?(value?'开启':'关闭'):String(value??'—');

export function TenantConfigView({rpc,writable}:{rpc:Rpc;writable:boolean}){
  const [tenant,setTenant]=useState(''),[selected,setSelected]=useState('');
  const [current,setCurrent]=useState<ScopedConfigView>(),[draft,setDraft]=useState<ScopedValues>({}),[preview,setPreview]=useState<ScopedConfigView>();
  const [releases,setReleases]=useState<Release[]>([]),[old,setOld]=useState<string>();
  const [pending,setPending]=useState(false),[feedback,setFeedback]=useState<{type:'error'|'success';message:string}>();
  const path=(id=selected)=>'/v1/admin/config/tenants/'+encodeURIComponent(id);
  const post=(suffix:string,body:unknown)=>rpc<ScopedConfigView>(path()+suffix,{method:'POST',body:JSON.stringify(body)});
  const work=async(fn:()=>Promise<void>)=>{
    if(pending)return;setPending(true);setFeedback(undefined);
    try{await fn();}catch(error){setFeedback({type:'error',message:error instanceof Error?error.message:'租户配置操作失败'});}
    finally{setPending(false);}
  };
  const accept=(id:string,value:ScopedConfigView,history:Release[])=>{
    setSelected(id);setCurrent(value);setDraft(value.overrides);setReleases(history);setOld(undefined);setPreview(undefined);
  };
  const load=()=>work(async()=>{
    const id=tenant.trim();
    const [value,history]=await Promise.all([rpc<ScopedConfigView>(path(id)),rpc<{releases:Release[]}>(path(id)+'/releases')]);
    accept(id,value,history.releases);
  });
  const edit=(key:ScopedKey,value:number|boolean|undefined)=>{
    setDraft(d=>{const next={...d};if(value===undefined)delete next[key];else next[key]=value;return next;});
    setPreview(undefined);setFeedback(undefined);
  };
  const prepared=()=>work(async()=>{if(!current||!writable)return;setPreview(await post('/preview',{values:draft,expected:current.versions}));});
  const publish=(source?:string)=>work(async()=>{
    if(!current||!writable||(!source&&!preview))return;
    const result=source?await post('/restore',{sourceReleaseId:source,expected:current.versions}):await post('/publish',{values:draft,expected:current.versions});
    accept(selected,result,releases);
    setFeedback({type:'success',message:source?'已恢复所选版本的覆盖':'租户配置已发布'});
    try{setReleases((await rpc<{releases:Release[]}>(path()+'/releases')).releases);}catch{/* The committed settings are already displayed. */}
  });
  return <Card title="租户配置" className="editor-card" style={{marginTop:16}}>
    <Space wrap><Input aria-label="租户标识" placeholder="输入租户标识" value={tenant} disabled={pending} onChange={e=>setTenant(e.target.value)}
      onPressEnter={()=>{if(/^[A-Za-z0-9_-]{1,64}$/.test(tenant.trim()))void load();}} />
      <Button onClick={()=>void load()} disabled={!/^[A-Za-z0-9_-]{1,64}$/.test(tenant.trim())} loading={pending}>读取租户配置</Button></Space>
    {feedback&&<Alert className="notice" showIcon {...feedback}/>}
    {current&&<><Typography.Paragraph className="notice">正在查看租户 {selected}。留空或选择「继承」会使用系统设置；功能和上限仍受系统限制。</Typography.Paragraph>
      <Table size="small" pagination={false} dataSource={fields} rowKey="key" columns={[
        {title:'设置',dataIndex:'label'},
        {title:'租户覆盖',render:(_,field)=>{
          const {key}=field,rule=scopedConfigValues[key];
          if(!writable)return Object.hasOwn(draft,key)?show(draft[key]):'继承';
          if(rule.kind==='boolean')return <Select aria-label={field.label} disabled={pending} style={{width:144}}
            value={draft[key]===undefined?'inherit':draft[key]?'true':'false'} options={[
              {value:'inherit',label:'继承'},{value:'false',label:'关闭'},{value:'true',label:'允许'}]}
            onChange={v=>edit(key,v==='inherit'?undefined:v==='true')}/>;
          return <InputNumber aria-label={field.label} disabled={pending} min={rule.min} max={rule.max} precision={0}
            placeholder="继承" value={typeof draft[key]==='number'?draft[key]:null} onChange={v=>edit(key,v??undefined)}/>;
        }},
        {title:preview?'发布后生效值':'当前生效值',render:(_,field)=>show((preview??current).effective[field.key])},
      ]}/>
      {writable&&<Space wrap className="editor-actions">
        <Button disabled={pending} onClick={()=>void prepared()}>预览租户配置</Button>
        <Button type="primary" disabled={!preview||pending} onClick={()=>void publish()}>发布租户配置</Button>
        <Select aria-label="租户历史版本" placeholder="选择租户历史版本" style={{width:220}} disabled={pending}
          value={old} onChange={setOld} options={releases.filter(r=>r.releaseId!==current.versions.tenant).map(r=>({value:r.releaseId,label:r.publishedAt}))}/>
        <Popconfirm title="恢复所选版本的租户覆盖？" onConfirm={()=>publish(old)} disabled={!old||pending}>
          <Button disabled={!old||pending}>回退租户配置</Button>
        </Popconfirm>
      </Space>}
    </>}
  </Card>;
}
