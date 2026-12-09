import {useEffect,useState} from 'react';
import {Alert,Button,Card,Divider,Input,List,Popconfirm,Select,Space,Tag,Typography} from 'antd';

type Scope='SYSTEM'|'TENANT'|'SELF'|'ASSIGNED_KBS';
type Permission={code:string;label:string;scopes:string[]};
type Account={userId:string;email:string;tenantId:string;enabled:boolean;authzEpoch:string};
type RoleGrant={permissionCode:string;scope:Scope;kbIds?:string[]};
type Role={roleId:string;name:string;version:string;scope:'SYSTEM'|'TENANT';members?:number;expiresAt?:string|null};
type RoleDetail=Role&{grants:RoleGrant[]};
type Library={kbId:string;name:string};
type Rpc=<T>(path:string,init?:RequestInit)=>Promise<T>;
type Draft={name:string;scope:Role['scope'];grants:RoleGrant[];roleId?:string;version?:string};
const empty=():Draft=>({name:'',scope:'TENANT',grants:[]});
const labels:Record<Scope,string>={SYSTEM:'系统',TENANT:'租户',SELF:'个人',ASSIGNED_KBS:'指定知识库'};
const path='/v1/admin/roles';
const json=(method:string,value:unknown):RequestInit=>({method,body:JSON.stringify(value)});

export function CustomRoles({rpc,catalog,actorId,target,onRefreshUser,mayUseScope}:{
  rpc:Rpc;catalog:Permission[];actorId:string;target:Account|undefined;onRefreshUser:(id:string)=>Promise<void>;
  mayUseScope:(code:string,scope:Scope)=>boolean;
}){
  const [roles,setRoles]=useState<Role[]>();
  const [draft,setDraft]=useState<Draft>(empty);
  const [bindings,setBindings]=useState<{userId:string;roles:Role[]}|null>(null);
  const [code,setCode]=useState(''),[scope,setScope]=useState<Scope>('SELF'),[kbIds,setKbIds]=useState<string[]>([]);
  const [libraries,setLibraries]=useState<Library[]>([]),[busy,setBusy]=useState(false);
  const [revision,refresh]=useState(0),[error,setError]=useState(''),[notice,setNotice]=useState('');
  const [bindingId,setBindingId]=useState('');
  const [deadline,setDeadline]=useState(''),[timed,setTimed]=useState(false);
  const permissions=catalog.filter(p=>p.scopes.some(s=>draft.scope==='SYSTEM'?s==='SYSTEM':s!=='SYSTEM'));
  const scopes=(catalog.find(p=>p.code===code)?.scopes??[]).filter((s):s is Scope=>Object.hasOwn(labels,s)&&(draft.scope==='SYSTEM')===(s==='SYSTEM'));
  useEffect(()=>{
    const controller=new AbortController();
    rpc<{roles:Role[];timedBindings?:boolean}>(path,{signal:controller.signal}).then(v=>{
      if(!controller.signal.aborted){setRoles(v.roles);setTimed(v.timedBindings===true);}
    })
      .catch(e=>{if(!controller.signal.aborted){setRoles(undefined);setError(message(e));}});
    return()=>controller.abort();
  },[rpc,revision]);
  useEffect(()=>{
    setBindings(null);setBindingId('');setDeadline('');
    if(!target)return;
    const ctrl=new AbortController();
    rpc<{roles:Role[]}>(`/v1/admin/users/${target.userId}/roles`,{signal:ctrl.signal})
      .then(v=>{if(!ctrl.signal.aborted)setBindings({userId:target.userId,roles:v.roles});})
      .catch(()=>{});
    return()=>ctrl.abort();
  },[rpc,revision,target?.userId]);
  useEffect(()=>{
    setLibraries([]);setKbIds([]);
    if(scope!=='ASSIGNED_KBS'||!['knowledge.read','knowledge.manage'].includes(code))return;
    const ctrl=new AbortController();
    const query=new URLSearchParams({userId:actorId,permissionCode:code});
    rpc<{libraries:Library[]}>('/v1/admin/grants/assignable-libraries?'+query,{signal:ctrl.signal})
      .then(v=>{if(!ctrl.signal.aborted)setLibraries(v.libraries);}).catch(()=>{});
    return()=>ctrl.abort();
  },[rpc,code,scope,actorId]);
  const message=(e:unknown)=>e instanceof Error?e.message:'角色管理暂不可用';
  async function run(action:()=>Promise<void>){
    setBusy(true);setError('');setNotice('');
    try{await action();}catch(e){setError(message(e));}finally{setBusy(false);}
  }
  async function open(id:string){
    await run(async()=>{setDraft(await rpc<RoleDetail>(path+'/'+id));setCode('');setScope('SELF');});
  }
  async function save(){
    if(!draft.name.trim()||!draft.grants.length||busy)return;
    await run(async()=>{
      const body={name:draft.name.trim(),grants:draft.grants};
      const saved=draft.roleId?await rpc<RoleDetail>(path+'/'+draft.roleId,json('PUT',{...body,rowVersion:draft.version})):
        await rpc<RoleDetail>(path,json('POST',{...body,scope:draft.scope}));
      setDraft(saved);setNotice('角色已保存。');refresh(v=>v+1);
      if(target)await onRefreshUser(target.userId);
    });
  }
  async function remove(){
    if(!draft.roleId||!draft.version)return;
    await run(async()=>{
      await rpc(path+'/'+draft.roleId+'?'+new URLSearchParams({rowVersion:draft.version!}),{method:'DELETE'});
      setDraft(empty());setNotice('角色已删除。');refresh(v=>v+1);
    });
  }
  async function bind(role:Role,bound:boolean){
    if(!target)return;
    await run(async()=>{
      await rpc(`/v1/admin/users/${target.userId}/roles/${role.roleId}`,
        json('PUT',{roleVersion:role.version,authzEpoch:target.authzEpoch,bound,...(bound&&deadline?
          {expiresAt:new Date(deadline).toISOString()}:{})}));
      setNotice(bound?'角色已绑定。':'已解除角色绑定。');refresh(v=>v+1);
      await onRefreshUser(target.userId);
    });
  }
  const duplicate=draft.grants.some(g=>g.permissionCode===code&&g.scope===scope);
  const selected=roles?.find(r=>r.roleId===bindingId),bound=bindings?.userId===target?.userId?bindings?.roles:undefined;
  return <Card title="自定义角色" className="editor-card">
    {error&&<Alert type="warning" showIcon message={error}/>}
    {notice&&<Alert type="success" showIcon message={notice}/>}
    <Space wrap className="grant-controls">
      <Select aria-label="编辑角色" placeholder="选择要编辑的角色" style={{minWidth:230}} disabled={!roles||busy}
        value={draft.roleId} options={roles?.map(r=>({value:r.roleId,label:`${r.name} · ${labels[r.scope]} · ${r.members??0} 人`}))}
        onChange={id=>void open(id)}/>
      <Button disabled={!roles||busy} onClick={()=>{setDraft(empty());setCode('');setError('');setNotice('');}}>新角色</Button>
      <Button disabled={busy} onClick={()=>refresh(v=>v+1)}>刷新角色</Button>
    </Space>
    <Space wrap className="grant-controls">
      <Input aria-label="角色名称" maxLength={100} placeholder="角色名称" value={draft.name}
        onChange={e=>{const name=e.target.value;setDraft(d=>({...d,name}));}}/>
      <Select aria-label="角色所属范围" value={draft.scope} disabled={!!draft.roleId||busy}
        options={[{value:'TENANT',label:'本租户角色'},{value:'SYSTEM',label:'系统角色'}]}
        onChange={value=>{setCode('');setDraft(d=>({...d,scope:value,grants:[]}));}}/>
    </Space>
    <Space wrap className="grant-controls">
      <Select aria-label="角色权限" showSearch optionFilterProp="label" virtual={false} value={code||undefined} placeholder="选择权限"
        style={{minWidth:230}} options={permissions.map(p=>({value:p.code,label:p.label}))}
        onChange={value=>{setCode(value);const p=catalog.find(p=>p.code===value);
          setScope((p?.scopes.find(s=>(draft.scope==='SYSTEM')===(s==='SYSTEM')&&mayUseScope(value,s as Scope))??(draft.scope==='SYSTEM'?'SYSTEM':'SELF')) as Scope);}}/>
      <Select aria-label="角色权限范围" value={scope} style={{minWidth:135}}
        options={scopes.map(s=>({value:s,label:labels[s],disabled:!mayUseScope(code,s)}))} onChange={setScope}/>
      {scope==='ASSIGNED_KBS'&&<Select aria-label="角色的指定知识库" mode="multiple" maxCount={20} value={kbIds} onChange={setKbIds}
        placeholder="选择可委派知识库" options={libraries.map(k=>({value:k.kbId,label:k.name}))} style={{minWidth:235}}/>}
      <Button disabled={!roles||!scopes.includes(scope)||!mayUseScope(code,scope)||duplicate||draft.grants.length>=24||
        scope==='ASSIGNED_KBS'&&!kbIds.length} onClick={()=>setDraft(d=>({...d,grants:[...d.grants,
          {permissionCode:code,scope,...(scope==='ASSIGNED_KBS'?{kbIds:[...kbIds]}:{})}]}))}>添加到角色</Button>
    </Space>
    <List size="small" dataSource={draft.grants} renderItem={g=><List.Item actions={[
      <Button key="remove" type="link" disabled={busy} onClick={()=>setDraft(d=>({...d,grants:d.grants.filter(x=>x!==g)}))}>移除</Button>
    ]}><Space wrap><Tag>{g.permissionCode}</Tag><Tag>{labels[g.scope]}</Tag>{g.kbIds?.map(id=><span key={id}>{libraries.find(k=>k.kbId===id)?.name??id}</span>)}</Space></List.Item>}/>
    <Space wrap>
      <Popconfirm title="保存角色及所列权限？" description="改动后的权限会同步给已绑定用户。" onConfirm={()=>void save()}>
        <Button type="primary" disabled={!roles||!draft.name.trim()||!draft.grants.length} loading={busy}>保存角色</Button>
      </Popconfirm>
      {draft.roleId&&<Popconfirm title="删除该角色？" onConfirm={()=>void remove()}>
        <Button danger disabled={busy}>删除角色</Button>
      </Popconfirm>}
    </Space>
    {target&&bound&&<><Divider/>
      <Typography.Paragraph>所选用户：{target.email}</Typography.Paragraph>
      <Space wrap>
        <Select aria-label="待绑定角色" placeholder="选择角色" value={bindingId||undefined} onChange={setBindingId} style={{minWidth:220}}
          options={roles?.filter(r=>!bound.some(x=>x.roleId===r.roleId)).map(r=>({value:r.roleId,label:r.name}))}/>
        {timed&&<label>到期时间（本机时区，留空为长期） <Input type="datetime-local" value={deadline} onChange={e=>setDeadline(e.target.value)}
          aria-label="角色绑定到期时间" /></label>}
        <Popconfirm title="将所选角色绑定给此用户？" onConfirm={()=>selected&&void bind(selected,true)}>
          <Button disabled={!selected||!target.enabled||busy}>绑定角色</Button>
        </Popconfirm>
      </Space>
      <List size="small" header="已绑定角色" dataSource={bound} renderItem={r=><List.Item actions={[
        <Popconfirm key="unbind" title="解除这个角色绑定？" onConfirm={()=>void bind(r,false)}>
          <Button type="link" danger disabled={busy}>解除绑定</Button>
        </Popconfirm>
      ]}>{r.name}{r.expiresAt?` · ${new Date(r.expiresAt).toLocaleString()} 到期`:' · 长期'}</List.Item>}/>
    </>}
  </Card>;
}
