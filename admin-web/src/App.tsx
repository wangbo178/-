import {useCallback,useEffect,useMemo,useRef,useState} from 'react';
import {Alert, Button, Card, Divider, Form, Input, Layout, List, Menu, message, Popconfirm, Select, Space, Table, Tag, Typography} from 'antd';
import type {MenuProps} from 'antd';
import {ApiOutlined, SafetyCertificateOutlined, SettingOutlined, UserOutlined} from '@ant-design/icons';
import {CustomRoles} from './CustomRoles';
import {PermissionGate} from './PermissionGate';
import {KeyStatusView} from './KeyStatusView';
import {ProviderCredentialsView} from './ProviderCredentialsView';
import {BudgetView} from './BudgetView';
import {DeviceSessionsView} from './DeviceSessionsView';
import {ManagedDevicesView} from './ManagedDevicesView';
import {TenantConfigView} from './TenantConfigView';
import {McpView} from './McpView';
import {SkillPackagesView} from './SkillPackagesView';
import {allowsAdmin,type AdminPage} from '../../contracts/admin-access.js';

type Grant={permissionCode:string;scope:{type:string;kbIds?:string[]}};
type Principal={userId:string;tenantId:string;enabled:boolean;grants:Grant[];deviceSessionsAvailable?:boolean;scopedConfigAvailable?:boolean;
  mcpAdminAvailable?:boolean;skillPackagesAvailable?:boolean};
type Tokens={accessToken:string;refreshToken:string;expiresIn:number};
type AdminUser={userId:string;email:string;tenantId:string;enabled:boolean;authzEpoch:string};
type Permission={code:string;label:string;scopes:string[]};
type Scope='SYSTEM'|'TENANT'|'SELF'|'ASSIGNED_KBS';
type UserGrant={permissionCode:string;scopeType:Scope;scopeId:string;kbIds?:string[];grantedBy:string;createdAt:string};
type RoleTemplate={id:string;label:string;permissions:string[];unavailable:string[]};
type Library={kbId:string;name:string};
const scopeLabel:Record<Scope,string>={SYSTEM:'系统',TENANT:'租户',SELF:'个人',ASSIGNED_KBS:'指定知识库'};
type Release={releaseId:string;createdBy:string;createdAt:string;publishedAt:string|null};
type ConfigPreview={currentReleaseId:string|null;changedKeys:string[];unchangedKeys:string[];secretKeys:string[]};
type AuditEvent={auditId:string;actorId:string;action:string;resourceType:string;createdAt:string};
type AuditPage={events:AuditEvent[];next:string|null};
class ApiError extends Error{
  constructor(readonly status:number,message:string){super(message);}
}
const {Header,Sider,Content}=Layout;
const {Title,Text,Paragraph}=Typography;
const pages=[
  {key:'overview',icon:<ApiOutlined />,label:'系统概览'},
  {key:'access',icon:<UserOutlined />,label:'权限管理'},
  {key:'devices',label:'用户登录设备'},
  {key:'config',icon:<SettingOutlined />,label:'系统配置'},
  {key:'audit',label:'审计记录'},
  {key:'keyStatus',label:'加密密钥状态'},
  {key:'credentials',label:'供应商凭据'},
  {key:'mcp',label:'远程工具'},
  {key:'skills',label:'Skill 包'},
  {key:'budget',label:'预算与用量'},
] satisfies Array<{key:AdminPage;icon?:React.ReactNode;label:string}>;
function currentPage():AdminPage|undefined{
  const hash=window.location.hash;
  return hash===''||hash==='#/'?'overview':pages.find(page=>hash==='#/'+page.key)?.key;
}

async function api<T>(path:string,token?:string,init:RequestInit={}):Promise<T>{
  const headers=new Headers(init.headers);
  if(init.body&&!headers.has('content-type'))headers.set('content-type','application/json');
  if(token)headers.set('authorization',`Bearer ${token}`);
  const response=await fetch(path,{...init,headers});
  const body=response.status===204?undefined:await response.json().catch(()=>undefined);
  if(!response.ok)throw new ApiError(response.status,body?.message??body?.code??`请求失败 (${response.status})`);
  return body as T;
}

export function App(){
  const [tokens,setTokens]=useState<Tokens>();const [principal,setPrincipal]=useState<Principal>();
  const [showDevices,setShowDevices]=useState(false);
  const [section,setSection]=useState(currentPage);const [draft,setDraft]=useState('');const [busy,setBusy]=useState(false);
  const [releaseId,setReleaseId]=useState('');
  const [releases,setReleases]=useState<Release[]>([]);const [rollbackId,setRollbackId]=useState('');
  const [preview,setPreview]=useState<ConfigPreview>();
  const [users,setUsers]=useState<AdminUser[]>([]);const [catalog,setCatalog]=useState<Permission[]>([]);
  const [selectedUserId,setSelectedUserId]=useState('');const [selectedPermission,setSelectedPermission]=useState('');
  const selectedUser=useRef(selectedUserId);
  selectedUser.current=selectedUserId;
  const [grantScope,setGrantScope]=useState<Scope>('SYSTEM');const [userGrants,setUserGrants]=useState<UserGrant[]>([]);
  const [libraries,setLibraries]=useState<Library[]>([]);const [kbIds,setKbIds]=useState<string[]>([]);
  const [templates,setTemplates]=useState<RoleTemplate[]>([]);const [templateId,setTemplateId]=useState('');
  const [notify,contextHolder]=message.useMessage();
  const roleRpc=useCallback(async<T,>(path:string,init?:RequestInit)=>{
    try{return await api<T>(path,tokens?.accessToken,init);}
    catch(error){
      if(!init?.signal?.aborted&&error instanceof ApiError&&error.status===401){
        setTokens(undefined);setPrincipal(undefined);
      }
      throw error;
    }
  },[tokens?.accessToken]);
  const permissions=useMemo(()=>new Set(principal?.grants.filter(g=>g.scope.type==='SYSTEM').map(g=>g.permissionCode)??[]),[principal]);
  const canEnter=allowsAdmin(permissions,'overview');
  useEffect(()=>{if(!canEnter||!principal?.deviceSessionsAvailable)setShowDevices(false);},[canEnter,principal?.deviceSessionsAvailable]);
  const canManage=allowsAdmin(permissions,'access');
  const canReadConfig=allowsAdmin(permissions,'config');const canPublish=allowsAdmin(permissions,'configWrite');
  const onMenuClick=(info:{key:string})=>{window.location.hash='/'+info.key;};
  useEffect(()=>{
    const sync=()=>setSection(currentPage());
    window.addEventListener('hashchange',sync);sync();
    return()=>window.removeEventListener('hashchange',sync);
  },[]);
  useEffect(()=>{
    if(!tokens||!canReadConfig){setDraft('');setReleaseId('');setReleases([]);setRollbackId('');setPreview(undefined);}
    else if(!canPublish){setRollbackId('');setPreview(undefined);}
  },[tokens?true:false,canReadConfig,canPublish]);
  const target=users.find(u=>u.userId===selectedUserId),template=templates.find(t=>t.id===templateId);
  const scopes=(catalog.find(p=>p.code===selectedPermission)?.scopes??[]).filter((s):s is Scope=>Object.hasOwn(scopeLabel,s));
  const mayDelegate=(code:string,scope:Scope)=>{
    if(scope==='SYSTEM')return permissions.has(code);
    if(!target||target.tenantId!==principal?.tenantId||target.tenantId==='SYSTEM')return false;
    if(scope==='ASSIGNED_KBS')return principal.grants.some(g=>g.permissionCode===code&&g.scope.type!=='SYSTEM');
    return principal.grants.some(g=>g.permissionCode===code&&(g.scope.type==='TENANT'||
      scope==='SELF'&&target.userId===principal.userId&&g.scope.type==='SELF'));
  };
  useEffect(()=>{
    if(!tokens||!canManage){setUsers([]);setCatalog([]);setUserGrants([]);setLibraries([]);setKbIds([]);setTemplates([]);
      setSelectedUserId('');setSelectedPermission('');setTemplateId('');setGrantScope('SYSTEM');}
  },[tokens?true:false,canManage]);

  useEffect(()=>{
    if(!tokens)return;
    let cancelled=false;
    const refresh=async()=>{
      try{
        const renewed=await api<Tokens>('/v1/auth/refresh',undefined,{method:'POST',body:JSON.stringify({refreshToken:tokens.refreshToken})});
        if(cancelled)return;
        const user=await api<Principal>('/v1/auth/me',renewed.accessToken);
        if(!cancelled){setPrincipal(user);setTokens(renewed);}
      }catch{if(!cancelled){setTokens(undefined);setPrincipal(undefined);}}
    };
    const timer=window.setTimeout(refresh,(tokens.expiresIn>180?tokens.expiresIn-120:Math.max(2,tokens.expiresIn))*1000);
    return()=>{cancelled=true;window.clearTimeout(timer);};
  },[tokens]);

  useEffect(()=>{
    if(section!=='config'||!tokens||!canReadConfig)return;
    let cancelled=false;
    Promise.all([api<{releaseId:string;values:Record<string,unknown>}>('/v1/admin/config',tokens.accessToken),
      api<{releases:Release[]}>('/v1/admin/config/releases',tokens.accessToken)])
      .then(([result,history])=>{if(!cancelled){setReleaseId(result.releaseId);setDraft(JSON.stringify(result.values,null,2));setReleases(history.releases);setPreview(undefined);}})
      .catch(error=>{if(!cancelled)notify.error(error instanceof Error?error.message:'配置读取失败');});
    return()=>{cancelled=true;};
  },[section,tokens,notify,canReadConfig]);

  useEffect(()=>{
    if(section!=='access'||!tokens||!canManage)return;
    let cancelled=false;
    Promise.all([api<{users:AdminUser[]}>('/v1/admin/users',tokens.accessToken),api<{permissions:Permission[]}>('/v1/admin/permissions',tokens.accessToken),
      api<{templates:RoleTemplate[]}>('/v1/admin/role-templates',tokens.accessToken)])
      .then(([userResult,permissionResult,available])=>{if(cancelled)return;setUsers(userResult.users);setCatalog(permissionResult.permissions);
        setTemplates(available.templates);setSelectedUserId(id=>id||userResult.users[0]?.userId||'');
        setSelectedPermission(code=>code||permissionResult.permissions[0]?.code||'');})
      .catch(error=>{if(!cancelled)notify.error(error instanceof Error?error.message:'授权信息读取失败');});
    return()=>{cancelled=true;};
  },[section,tokens,notify,canManage]);

  useEffect(()=>{
    if(section!=='access'||!tokens||!selectedUserId||!canManage)return;
    let cancelled=false;
    setUserGrants([]);
    api<{grants:UserGrant[]}>(`/v1/admin/users/${selectedUserId}/grants`,tokens.accessToken)
      .then(result=>{if(!cancelled)setUserGrants(result.grants);})
      .catch(error=>{if(!cancelled)notify.error(error instanceof Error?error.message:'授权列表读取失败');});
    return()=>{cancelled=true;};
  },[section,tokens,selectedUserId,notify,canManage]);

  useEffect(()=>{
    setLibraries([]);setKbIds([]);
    if(section!=='access'||!tokens||!selectedUserId||!canManage||grantScope!=='ASSIGNED_KBS'||
      !['knowledge.read','knowledge.manage'].includes(selectedPermission))return;
    let cancelled=false;
    const query=new URLSearchParams({userId:selectedUserId,permissionCode:selectedPermission});
    api<{libraries:Library[]}>('/v1/admin/grants/assignable-libraries?'+query,tokens.accessToken)
      .then(result=>{if(!cancelled)setLibraries(result.libraries);})
      .catch(error=>{if(!cancelled)notify.error(error instanceof Error?error.message:'可委派知识库读取失败');});
    return()=>{cancelled=true;};
  },[section,tokens,selectedUserId,selectedPermission,grantScope,canManage,notify]);

  async function login(values:{email:string;password:string}){
    setBusy(true);
    try{
      const issued=await api<Tokens>('/v1/auth/login',undefined,{method:'POST',body:JSON.stringify({...values,client:'admin'})});
      const user=await api<Principal>('/v1/auth/me',issued.accessToken);setTokens(issued);setPrincipal(user);
      if(!user.grants.some(g=>g.permissionCode==='admin.console.enter'&&g.scope.type==='SYSTEM')){
        setTokens(undefined);setPrincipal(undefined);throw new Error('当前账号没有系统管理后台权限');
      }
    }catch(error){notify.error(error instanceof Error?error.message:'登录失败');}
    finally{setBusy(false);}
  }

  async function logout(){
    if(tokens)await api('/v1/auth/logout',tokens.accessToken,{method:'POST',body:JSON.stringify({refreshToken:tokens.refreshToken})}).catch(()=>undefined);
    setTokens(undefined);setPrincipal(undefined);
  }

  async function publish(){
    if(!tokens||!canPublish||!preview||!releaseId)return;
    setBusy(true);
    try{
      const values=JSON.parse(draft) as Record<string,unknown>;
      if(!values||typeof values!=='object'||Array.isArray(values))throw new Error('草稿必须是JSON对象');
      const result=await api<{releaseId:string;keys:string[]}>('/v1/admin/config/publish',tokens.accessToken,
        {method:'POST',body:JSON.stringify({values,expectedReleaseId:preview.currentReleaseId})});
      notify.success(`配置已发布：${result.releaseId}`);await reloadConfig(tokens.accessToken);
    }catch(error){notify.error(error instanceof Error?error.message:'配置发布失败');}
    finally{setPreview(undefined);setBusy(false);}
  }

  async function previewDraft(){
    if(!tokens||!canPublish||!releaseId)return;
    setBusy(true);setPreview(undefined);
    try{const values=JSON.parse(draft) as Record<string,unknown>;
      if(!values||typeof values!=='object'||Array.isArray(values))throw new Error('草稿必须是JSON对象');
      setPreview(await api<ConfigPreview>('/v1/admin/config/preview',tokens.accessToken,
        {method:'POST',body:JSON.stringify({values,expectedReleaseId:releaseId})}));
    }catch(error){notify.error(error instanceof Error?error.message:'配置预览失败');}
    finally{setBusy(false);}
  }

  async function reloadConfig(accessToken:string){
    const [current,history]=await Promise.all([api<{releaseId:string;values:Record<string,unknown>}>('/v1/admin/config',accessToken),
      api<{releases:Release[]}>('/v1/admin/config/releases',accessToken)]);
    setReleaseId(current.releaseId);setReleases(history.releases);setDraft(JSON.stringify(current.values,null,2));setPreview(undefined);setRollbackId('');
  }

  async function discardDraft(){
    if(!tokens)return;setBusy(true);
    try{await reloadConfig(tokens.accessToken);}
    catch(error){notify.error(error instanceof Error?error.message:'配置读取失败');}
    finally{setBusy(false);}
  }

  async function rollback(){
    if(!tokens||!canPublish||!releaseId||!rollbackId)return;setBusy(true);
    try{const result=await api<{releaseId:string}>('/v1/admin/config/releases/'+rollbackId+'/rollback',tokens.accessToken,
      {method:'POST',body:JSON.stringify({expectedReleaseId:releaseId})});
      notify.success(`已从历史版本恢复，新版本：${result.releaseId}`);await reloadConfig(tokens.accessToken);
    }catch(error){notify.error(error instanceof Error?error.message:'配置回退失败');}
    finally{setBusy(false);}
  }

  async function refreshGrants(token:string,userId:string){
    const [access,accounts]=await Promise.all([api<{grants:UserGrant[]}>(`/v1/admin/users/${userId}/grants`,token),
      api<{users:AdminUser[]}>('/v1/admin/users',token)]);
    if(selectedUser.current===userId)setUserGrants(access.grants);
    setUsers(accounts.users);
  }
  async function changeGrant(action:'grant'|'revoke',permissionCode:string,scope:Scope,selected?:string[]){
    if(!tokens||!selectedUserId||!canManage)return;setBusy(true);
    try{
      await api(`/v1/admin/grants${action==='revoke'?'/revoke':''}`,tokens.accessToken,
        {method:'POST',body:JSON.stringify({userId:selectedUserId,permissionCode,scope,...(scope==='ASSIGNED_KBS'?{kbIds:selected??kbIds}:{})})});
      await refreshGrants(tokens.accessToken,selectedUserId);notify.success(action==='grant'?'授权已更新':'授权已撤销');
    }catch(error){handleAccessError(error,'授权操作失败');}
    finally{setBusy(false);}
  }
  async function applyTemplate(){
    if(!tokens||!target||!template||template.unavailable.length||!canManage)return;
    setBusy(true);
    try{
      await api(`/v1/admin/users/${target.userId}/role-template`,tokens.accessToken,
        {method:'POST',body:JSON.stringify({templateId:template.id,expectedEpoch:target.authzEpoch})});
      await refreshGrants(tokens.accessToken,target.userId);notify.success('已应用角色模板');
    }catch(error){handleAccessError(error,'角色模板操作失败');}
    finally{setBusy(false);}
  }
  function handleAccessError(error:unknown,label:string){
    if(error instanceof ApiError&&error.status===401){setTokens(undefined);setPrincipal(undefined);}
    notify.error(error instanceof Error?error.message:label);
  }

  if(!tokens||!principal)return <main className="login-shell">{contextHolder}<Card className="login-card" variant="borderless">
    <div className="brand-mark"><SafetyCertificateOutlined /></div><Title level={2}>浣熊管理后台</Title>
    <Paragraph type="secondary">使用已授权的管理员账号登录</Paragraph>
    <Form layout="vertical" onFinish={login} requiredMark={false}>
      <Form.Item name="email" label="邮箱" rules={[{required:true,type:'email',message:'请输入有效邮箱'}]}><Input prefix={<UserOutlined />} autoComplete="username" size="large" /></Form.Item>
      <Form.Item name="password" label="密码" rules={[{required:true,message:'请输入密码'}]}><Input.Password autoComplete="current-password" size="large" /></Form.Item>
      <Button type="primary" htmlType="submit" size="large" block loading={busy}>登录</Button>
    </Form>
  </Card></main>;

  if(!canEnter)return <main className="login-shell">{contextHolder}<Card className="login-card"><Alert type="error" showIcon message="没有系统管理权限" /><Button className="logout-button" onClick={logout}>退出登录</Button></Card></main>;
  const mayOpen=(page:AdminPage)=>allowsAdmin(permissions,page)&&(page!=='devices'||principal.deviceSessionsAvailable===true)&&
    (page!=='mcp'||principal.mcpAdminAvailable===true)&&(page!=='skills'||principal.skillPackagesAvailable===true);
  const menu:MenuProps['items']=pages.filter(({key})=>mayOpen(key));
  return <Layout className="app-shell">{contextHolder}<Sider width={232} theme="light" className="app-sider">
    <div className="side-brand"><span className="brand-mark small"><SafetyCertificateOutlined /></span><span>浣熊 <Text type="secondary">ADMIN</Text></span></div>
    <Menu mode="inline" selectedKeys={section?[section]:[]} items={menu} onClick={onMenuClick} />
    <div className="side-foot"><Text type="secondary">受权限控制的管理工作区</Text></div>
  </Sider><Layout><Header className="app-header"><Space><span className="status-dot" />管理服务已连接</Space>
    <Space><Tag color="blue">管理员</Tag><Text>{principal.userId}</Text>
      {principal.deviceSessionsAvailable&&<Button type="text" onClick={()=>setShowDevices(true)}>登录设备</Button>}
      <Button type="text" onClick={logout}>退出</Button></Space>
    {showDevices&&principal.deviceSessionsAvailable&&<DeviceSessionsView close={()=>setShowDevices(false)} rpc={roleRpc}/>}
  </Header><Content className="app-content">
    {!section?<Alert type="warning" showIcon message="页面不存在" />:!mayOpen(section)?
      <Alert type="error" showIcon message="没有访问该页面的权限" />:section==='overview'?<>
      <div className="page-heading"><Title level={2}>系统概览</Title><Text type="secondary">管理权限与服务状态</Text></div>
      <div className="card-grid"><Card><Text type="secondary">当前账号</Text><Title level={4}>{principal.userId}</Title><Text>租户 {principal.tenantId}</Text></Card>
        <Card><Text type="secondary">已授予系统权限</Text><Title level={4}>{permissions.size}</Title><div>{[...permissions].map(p=><Tag key={p}>{p}</Tag>)}</div></Card>
      </div><Alert className="notice" type="info" showIcon message="配置发布将创建新版本" description="敏感凭据只通过加密引用管理，发布响应不会返回配置值。" />
    </>:section==='audit'?<AuditView token={tokens.accessToken} permissions={permissions} onError={handleAccessError}/>:
    section==='keyStatus'?<KeyStatusView rpc={roleRpc} permissions={permissions}/>:
    section==='credentials'?<ProviderCredentialsView rpc={roleRpc} permissions={permissions}/>:
    section==='mcp'?<McpView rpc={roleRpc} writable={allowsAdmin(permissions,'mcpWrite')}/>:
    section==='skills'?<SkillPackagesView rpc={roleRpc} writable={allowsAdmin(permissions,'skillsWrite')}/>:
    section==='devices'?<ManagedDevicesView rpc={roleRpc} permissions={permissions}/>:
    section==='budget'?<BudgetView rpc={roleRpc} permissions={permissions} initialTenant={principal.tenantId}/>:section==='config'?<>
      <div className="page-heading"><Title level={2}>系统配置</Title><Text type="secondary">当前版本 {releaseId||'读取中'} · secret配置已从编辑视图隐藏</Text></div>
      <Card className="editor-card"><PermissionGate permissions={permissions} capability="configWrite">
        <Alert type="warning" showIcon message="发布会切换当前配置版本" description="部分配置需重启服务后生效。提交时会保留隐藏的凭据引用。" />
        <Space wrap className="rollback-controls"><Select aria-label="历史配置版本" value={rollbackId||undefined} onChange={setRollbackId}
          placeholder="选择历史版本" style={{minWidth:300}} options={releases.filter(r=>r.releaseId!==releaseId).map(r=>({value:r.releaseId,label:`${r.createdAt} · ${r.releaseId}`}))} />
          <Popconfirm title="将普通配置恢复为所选历史版本？" description="系统会创建一个新的版本，并保留当前的凭据引用。" onConfirm={()=>void rollback()}>
            <Button disabled={!rollbackId||busy} loading={busy}>回退到所选版本</Button>
          </Popconfirm>
        </Space></PermissionGate>
        <Input.TextArea value={draft} readOnly={!canPublish||busy||!releaseId} onChange={event=>{setDraft(event.target.value);setPreview(undefined);}} spellCheck={false} autoSize={{minRows:12,maxRows:24}}
          placeholder={'{\n  "models.chat": "model-name"\n}'} className="json-editor" />
        {preview&&<Alert className="notice" type="success" showIcon message={`预览通过 · 基于版本 ${preview.currentReleaseId??'空配置'}`}
          description={<Space direction="vertical"><Text>将变更：{preview.changedKeys.length?preview.changedKeys.join('、'):'无'}</Text>
            <Text>敏感项引用（值不展示）：{preview.secretKeys.length?preview.secretKeys.join('、'):'无'}</Text></Space>} />}
        <div className="editor-actions"><Popconfirm title="重新读取会替换当前草稿，继续？" onConfirm={()=>void discardDraft()}>
          <Button disabled={busy}>重新读取</Button></Popconfirm><PermissionGate permissions={permissions} capability="configWrite">
          <Button onClick={()=>void previewDraft()} loading={busy} disabled={!releaseId||!draft.trim()}>校验并预览</Button>
          <Button type="primary" loading={busy} onClick={()=>void publish()} disabled={!preview||preview.changedKeys.length===0}>发布配置</Button></PermissionGate></div>
      </Card>
      {principal.scopedConfigAvailable&&<TenantConfigView rpc={roleRpc} writable={canPublish}/>}
    </>:<>
      <div className="page-heading"><Title level={2}>权限管理</Title><Text type="secondary">系统管理员只能授予自己持有的权限；权限变更会立即使旧会话失效</Text></div>
      <Card className="editor-card"><Space wrap size="middle" className="grant-controls">
        <Select aria-label="选择用户" disabled={busy} value={selectedUserId||undefined} onChange={setSelectedUserId} options={users.map(u=>({value:u.userId,label:`${u.email} · ${u.tenantId}`}))} style={{minWidth:260}} placeholder="选择用户" />
        <Select aria-label="选择权限" showSearch virtual={false} optionFilterProp="label" value={selectedPermission||undefined}
          onChange={code=>{const available=(catalog.find(p=>p.code===code)?.scopes??[]) as Scope[];
            setSelectedPermission(code);setGrantScope(available.find(s=>mayDelegate(code,s))??available[0]??'SYSTEM');}}
          options={catalog.map(p=>({value:p.code,label:`${p.label} (${p.code})`}))} style={{minWidth:260}} placeholder="选择权限" />
        <Select aria-label="授权范围" value={grantScope} onChange={value=>setGrantScope(value)}
          options={scopes.map(value=>({value,label:scopeLabel[value],disabled:!mayDelegate(selectedPermission,value)}))} />
        {grantScope==='ASSIGNED_KBS'&&<Select mode="multiple" maxCount={20} value={kbIds} onChange={setKbIds} aria-label="选择知识库"
          placeholder="选择可委派知识库" style={{minWidth:220}} options={libraries.map(lib=>({value:lib.kbId,label:lib.name}))} />}
        <Button type="primary" disabled={!selectedPermission||!target?.enabled||!scopes.includes(grantScope)||
          !mayDelegate(selectedPermission,grantScope)||grantScope==='ASSIGNED_KBS'&&!kbIds.length}
          loading={busy} onClick={()=>void changeGrant('grant',selectedPermission,grantScope)}>授予权限</Button>
      </Space>
      {target&&<><Divider /><Space wrap>
        <Select aria-label="选择角色模板" placeholder="选择角色模板" style={{minWidth:200}} value={templateId||undefined}
          onChange={setTemplateId} options={templates.map(t=>({value:t.id,label:t.label}))}/>
        <Popconfirm title="将模板中的权限授予所选用户？" onConfirm={()=>void applyTemplate()}>
          <Button loading={busy} disabled={!target.enabled||!template||template.unavailable.length>0}>应用模板</Button>
        </Popconfirm>
        {template&&<div>{template.permissions.map(code=><Tag key={code} color={template.unavailable.includes(code)?'red':'blue'}>{code}</Tag>)}</div>}
      </Space></>}
      {selectedUserId&&<><Divider /><List size="small" header={<Text strong>当前授权</Text>} locale={{emptyText:'该用户没有授权'}} dataSource={userGrants}
        renderItem={grant=><List.Item actions={[<Popconfirm key="revoke" title="撤销这项权限？" onConfirm={()=>void changeGrant('revoke',grant.permissionCode,grant.scopeType,grant.kbIds)}><Button danger type="link" loading={busy} disabled={!mayDelegate(grant.permissionCode,grant.scopeType)}>撤销</Button></Popconfirm>] }>
          <Space><Text>{catalog.find(p=>p.code===grant.permissionCode)?.label??grant.permissionCode}</Text><Tag>{grant.permissionCode}</Tag><Tag color="blue">{grant.scopeType}</Tag><Text type="secondary">{grant.scopeId}</Text></Space>
        </List.Item>} /></>}
      </Card>
      <CustomRoles rpc={roleRpc} catalog={catalog} actorId={principal.userId} target={target}
        onRefreshUser={id=>refreshGrants(tokens.accessToken,id)}
        mayUseScope={(code,scope)=>scope==='SYSTEM'?permissions.has(code):principal.tenantId!=='SYSTEM'&&
          principal.grants.some(g=>g.permissionCode===code&&(g.scope.type==='TENANT'||scope==='ASSIGNED_KBS'&&
            (g.scope.type==='SELF'||g.scope.type==='ASSIGNED_KBS')))}/>
    </>}
  </Content></Layout></Layout>;
}

function AuditView({token,permissions,onError}:{token:string;permissions:ReadonlySet<string>;onError:(e:unknown,label:string)=>void}){
  const [action,setAction]=useState(''),[actorId,setActorId]=useState('');
  const [filter,setFilter]=useState<{action:string;actorId:string}>({action:'',actorId:''});
  const [before,setBefore]=useState<string>(),[page,setPage]=useState<AuditPage>(),[busy,setBusy]=useState(false);
  const [revision,refresh]=useState(0);
  const [exporting,setExporting]=useState(false);
  const pendingExport=useRef<AbortController|undefined>(undefined);
  useEffect(()=>{
    setExporting(false);
    return()=>{pendingExport.current?.abort();pendingExport.current=undefined;};
  },[token]);
  async function exportPage(){
    if(!allowsAdmin(permissions,'auditExport')||pendingExport.current)return;
    const controller=new AbortController();pendingExport.current=controller;setExporting(true);
    try{
      const result=await api<AuditPage>('/v1/admin/audit/export',token,{method:'POST',signal:controller.signal,body:JSON.stringify({
        ...(filter.actorId?{actorId:filter.actorId}:{}),...(filter.action?{action:filter.action}:{}),...(before?{before}:{}),
      })});
      if(controller.signal.aborted)return;
      const url=URL.createObjectURL(new Blob([JSON.stringify(result,null,2)],{type:'application/json'}));
      const link=document.createElement('a');link.href=url;link.download='raccoon-audit.json';link.click();
      setTimeout(()=>URL.revokeObjectURL(url),1000);
    }catch(error){if(!controller.signal.aborted)onError(error,'审计导出失败');}
    finally{if(pendingExport.current===controller){pendingExport.current=undefined;setExporting(false);}}
  }
  useEffect(()=>{
    const controller=new AbortController(),query=new URLSearchParams();
    if(filter.action)query.set('action',filter.action);
    if(filter.actorId)query.set('actorId',filter.actorId);
    if(before)query.set('before',before);
    setBusy(true);setPage(undefined);
    api<AuditPage>('/v1/admin/audit?'+query,token,{signal:controller.signal}).then(value=>{
      if(!controller.signal.aborted)setPage(value);
    }).catch(error=>{if(!controller.signal.aborted)onError(error,'审计读取失败');})
      .finally(()=>{if(!controller.signal.aborted)setBusy(false);});
    return()=>controller.abort();
  },[token,filter,before,revision]);
  return <>
    <div className="page-heading"><Title level={2}>审计记录</Title><Text type="secondary">查看操作时间、操作者和操作类型。只展示审计摘要。</Text></div>
    <Card className="editor-card">
      <Space wrap>
        <Input aria-label="筛选操作" placeholder="操作，例如 role.grant" maxLength={128} value={action} onChange={e=>setAction(e.target.value)}/>
        <Input aria-label="筛选操作者" placeholder="操作者 ID" maxLength={36} value={actorId} onChange={e=>setActorId(e.target.value)}/>
        <Button onClick={()=>{setBefore(undefined);setFilter({action:action.trim(),actorId:actorId.trim()});}}>筛选</Button>
        <Button disabled={busy} onClick={()=>{setBefore(undefined);refresh(r=>r+1);}}>刷新</Button>
        <PermissionGate permissions={permissions} capability="auditExport">
          <Button disabled={busy||!page?.events.length} loading={exporting} onClick={()=>void exportPage()}>导出本页摘要</Button>
        </PermissionGate>
      </Space>
      <Table size="small" rowKey="auditId" dataSource={page?.events??[]} loading={busy} pagination={false} scroll={{x:640}}
        columns={[{title:'数据库时间',dataIndex:'createdAt'},{title:'操作',dataIndex:'action'},
          {title:'操作者',dataIndex:'actorId'},{title:'资源类型',dataIndex:'resourceType'}]}/>
      <Button disabled={!page?.next||busy} onClick={()=>setBefore(page?.next??undefined)}>下一页</Button>
    </Card>
  </>;
}
