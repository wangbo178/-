import {useEffect,useRef,useState} from 'react';
import {Alert,Button,Card,Collapse,Input,Popconfirm,Select,Space,Table,Tag,Typography} from 'antd';
import {maxSkillArchiveBytes,type SkillIndex} from '../../contracts/skill-packages.js';

type Head={id:string;version:string|null;revision:string;tenantIds:string[]};
type Version={version:string;state:string;packageSha256:string;index:SkillIndex};
type PackageView={id:string;activeVersion:string|null;revision:string;tenantIds:string[];versions:Version[]};
const base='/v1/admin/skills';
const labels:Record<string,string>={'read-references':'读取包内参考资料','read-assets':'包内图像资源','execute-python':'需要隔离 Python 执行器'};

export function SkillPackagesView({rpc,writable}:{rpc:<T>(path:string,init?:RequestInit)=>Promise<T>;writable:boolean}){
  const [families,setFamilies]=useState<Head[]>([]),[detail,setDetail]=useState<PackageView>(),[id,setId]=useState('');
  const [version,setVersion]=useState(''),[tenants,setTenants]=useState(''),[error,setError]=useState(''),[notice,setNotice]=useState('');
  const [busy,setBusy]=useState(false),[file,setFile]=useState<File>();
  const upload=useRef<HTMLInputElement>(null),request=useRef<AbortController|undefined>(undefined);
  useEffect(()=>{
    const work=new AbortController();setFamilies([]);setDetail(undefined);setId('');
    setBusy(false);setError('');setNotice('');
    void rpc<{skills:Head[]}>(base,{signal:work.signal}).then(r=>{if(!work.signal.aborted)setFamilies(r.skills);})
      .catch(e=>{if(!work.signal.aborted)setError(e instanceof Error?e.message:'无法读取 Skill 包');});
    return ()=>{work.abort();request.current?.abort();};
  },[rpc]);
  async function read(id:string,signal:AbortSignal){
    const next=await rpc<PackageView>(`${base}/${id}`,{signal});if(signal.aborted)return;
    setDetail(next);setTenants(next.tenantIds.join(', '));setVersion(next.activeVersion??next.versions.find(v=>v.state==='INSTALLED')?.version??'');
  }
  async function run(fn:(signal:AbortSignal)=>Promise<void>){
    if(request.current)return;
    const work=new AbortController();request.current=work;setBusy(true);setError('');setNotice('');
    try{await fn(work.signal);}catch(e){if(!work.signal.aborted)setError(e instanceof Error?e.message:'Skill 操作失败');}
    finally{if(request.current===work){request.current=undefined;if(!work.signal.aborted)setBusy(false);}}
  }
  async function refresh(signal:AbortSignal,newId:string){
    const view=await rpc<{skills:Head[]}>(base,{signal});if(signal.aborted)return;
    setFamilies(view.skills);setId(newId);if(newId)await read(newId,signal);
  }
  const chosen=detail?.versions.find(v=>v.version===version);
  const tenantIds=tenants.split(/[\s,，]+/).filter(Boolean);
  const canSave=writable&&!busy&&!!chosen&&chosen.state==='INSTALLED'&&tenantIds.length>0&&tenantIds.length<=32&&
    new Set(tenantIds).size===tenantIds.length&&tenantIds.every(t=>/^[A-Za-z0-9_-]{1,64}$/.test(t)&&t.toUpperCase()!=='SYSTEM');
  async function activate(enable:boolean){
    if(!writable||!detail||enable&&(!canSave||!chosen))return;
    await run(async signal=>{
      await rpc(`${base}/${detail.id}/activation`,{method:'PUT',signal,body:JSON.stringify({expectedRevision:detail.revision,
        ...(enable?{version:chosen!.version,tenantIds,packageSha256:chosen!.packageSha256}:{version:null,tenantIds:[]})})});
      await refresh(signal,detail.id);setNotice(enable?'已为所选租户启用该版本':'已停用该 Skill');
    });
  }
  return <>
    <div className="page-heading"><Typography.Title level={2}>Skill 包</Typography.Title>
      <Typography.Text type="secondary">导入并检查内容、权限和依赖，再为指定租户启用一个版本。</Typography.Text></div>
    {error&&<Alert className="notice" type="error" showIcon message={error}/>}
    {notice&&<Alert className="notice" type="success" showIcon message={notice}/>}
    {writable&&<Card title="导入 ZIP 包" className="editor-card">
      <Space wrap><input ref={upload} aria-label="Skill ZIP 包" type="file" accept=".zip,application/zip" disabled={busy}
        onChange={e=>setFile(e.target.files?.[0])}/>
        <Button type="primary" disabled={busy||!file||file.size>maxSkillArchiveBytes} onClick={()=>void run(async signal=>{
          const result=await rpc<{id:string;version:string}>(base+'/import',{method:'POST',signal,headers:{'content-type':'application/zip'},body:file!});
          await refresh(signal,result.id);setVersion(result.version);setFile(undefined);if(upload.current)upload.current.value='';
          setNotice('导入通过，该版本尚未启用。');
        })}>校验并导入</Button></Space>
      {file&&file.size>maxSkillArchiveBytes&&<Alert className="notice" type="warning" message="ZIP 包不能超过 2 MiB"/>}
    </Card>}
    <Card title="已安装的包" className="editor-card notice" extra={<Button disabled={busy} onClick={()=>void run(signal=>refresh(signal,id))}>刷新</Button>}>
      <Select aria-label="选择 Skill" value={id||undefined} disabled={busy} placeholder="选择 Skill" style={{minWidth:240}}
        options={families.map(item=>({value:item.id,label:`${item.id} · ${item.version??'停用'}`}))}
        onChange={value=>{setId(value);setDetail(undefined);void run(signal=>read(value,signal));}}/>
      {detail&&<div className="notice"><Space wrap><Tag>{detail.activeVersion?`启用 ${detail.activeVersion}`:'已停用'}</Tag>
        <Typography.Text>租户：{detail.tenantIds.join('、')||'无'}</Typography.Text></Space>
        <Table rowKey="version" size="small" pagination={{pageSize:6}} dataSource={detail.versions} columns={[
          {title:'版本',dataIndex:'version'},{title:'状态',render:(_,v)=>v.version===detail.activeVersion?'已启用':v.state==='INSTALLED'?'已安装':'待完成导入'},
          {title:'权限',render:(_,v)=>v.index.manifest.permissions.map(p=><Tag key={p}>{labels[p]}</Tag>)},
          {title:'依赖',render:(_,v)=>v.index.dependencies.length},
          {title:'查看',render:(_,v)=><Button type="link" onClick={()=>setVersion(v.version)} disabled={busy}>检查 {v.version}</Button>},
        ]}/>
        {chosen&&<Collapse items={[{key:chosen.version,label:`${chosen.index.manifest.title} · ${chosen.version} 内容及依赖`,children:<>
          <Typography.Paragraph>{chosen.index.manifest.description}</Typography.Paragraph>
          <Typography.Paragraph code copyable>{chosen.packageSha256}</Typography.Paragraph>
          <Input.TextArea readOnly aria-label="Skill 文件及依赖清单" rows={6} value={JSON.stringify({files:chosen.index.files,dependencies:chosen.index.dependencies},null,2)}/>
        </>}]}/>}
        {writable&&<Space wrap className="notice"><Input value={tenants} onChange={e=>setTenants(e.target.value)} disabled={busy}
          aria-label="可用租户" placeholder="输入租户 ID，用逗号分隔"/>
          <Popconfirm title={`为所选租户启用 ${version}？`} description="也可以选择旧版本完成回退。" okText="启用" cancelText="取消" onConfirm={()=>activate(true)}>
            <Button type="primary" disabled={!canSave}>启用所选版本</Button></Popconfirm>
          <Popconfirm title="停用此 Skill？" okText="停用" cancelText="取消" onConfirm={()=>activate(false)}>
            <Button danger disabled={busy||!detail.activeVersion}>停用</Button></Popconfirm>
        </Space>}
      </div>}
    </Card>
  </>;
}
