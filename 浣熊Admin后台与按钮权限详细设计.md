# 浣熊 Admin 后台与按钮权限详细设计

版本：V1.0；日期：2026年12月7日；状态：已确认建设方向，待实现。  
关联：[软件详细设计](浣熊智能会议Agent软件详细设计说明书.md)、[SRS](浣熊智能会议Agent软件需求规格说明书SRS.md)。

## 1 实现结论

新增独立Web Admin，采用React、TypeScript、Ant Design、React Router，构建产物由同源Web入口发布；复用Fastify云API、RDS、配置中心、审计及混合加密模块。精确依赖版本在工程初始化时锁定。后台只经API访问数据，不包含数据库连接信息、RSA私钥或云服务Key。

权限模型采用：菜单可见权限 + 页面读取权限 + 操作按钮权限 + 数据范围 + 字段规则 + 资源状态。每个实际业务操作都有独立permission_code，服务端验证与前端按钮使用同一code。授权失败默认拒绝；逐请求校验依据[OWASP授权指导](https://cheatsheetseries.owasp.org/cheatsheets/Authorization_Cheat_Sheet.html)。下文的权限清单和算法为浣熊自有设计。

按钮级权限指“允许执行哪种操作”，不是把按钮DOM ID存进角色，也不是只隐藏按钮。表格行操作、批量操作、快捷键、上下文菜单和详情页的相同操作复用同一业务code。

## 2 菜单、页面及按钮清单

命名格式`admin.<module>.<resource>.<action>`，字符串稳定不可改名复用。菜单类型MENU，页面查询PAGE，写操作或业务动作ACTION。菜单授予不自动授予子按钮；角色树全选在保存时展开成明确code列表，后续新增按钮不自动获得权限。

表中每个action后缀对应一个独立code，例如config.release.activate的完整code为`admin.config.release.activate`。不同动作不能合并成笼统manage。

后台入口使用`admin.console.enter`，所有Admin接口除登录流程外同时要求该入口权限。菜单code固定为`admin.<module>.menu`，例如`admin.knowledge.menu`；菜单只控制导航呈现，进入具体页面仍需对应read权限。`/v1/admin/me/authorization`在身份认证和入口校验后返回授权快照，不要求调用者预先知道自己的按钮列表。

| 模块 | 页面/读取权限 | 独立按钮权限（均加admin.前缀） | 对应行为 |
| --- | --- | --- | --- |
| 概览 | dashboard.read | dashboard.refresh | 读取统计、刷新；正文不进入概览 |
| 用户 | identity.user.read | identity.user.create / update / enable / disable / session_revoke / roles_assign | 创建、编辑资料、启用、禁用、撤会话、绑定角色分别授权 |
| 角色 | identity.role.read | identity.role.create / update / enable / disable / delete / permissions_assign / scopes_assign | 管理角色定义、启停、按钮授权及数据范围 |
| 权限目录 | identity.permission.read | 无运行时任意新增code按钮 | 展示代码定义、来源版本及绑定路由 |
| 设备 | identity.device.read | identity.device.unbind / session_revoke | 解绑设备、撤销设备登录会话 |
| 配置 | config.value.read | config.release.create / validate / activate / rollback | 建草稿、校验、发布、回退独立；无权发布者可只建草稿 |
| 敏感凭据 | credential.metadata.read | credential.secret.replace / test / rotate / revoke | 仅读取配置状态及版本；替换、测试、轮换、撤销分别控制 |
| 模型与云连接 | provider.connection.read | provider.connection.update / test / enable / disable | 编辑模型/端点/Bucket/Collection引用、测试、启停 |
| 知识库 | knowledge.kb.read | knowledge.kb.create / update / enable / disable / delete / acl_assign | 容器元数据管理与访问授权 |
| 知识文档 | knowledge.document.read | knowledge.document.import / content_read / edit / publish / rollback / reindex / delete / export | 文档状态、正文读取、导入、发布、重建和导出分离 |
| 扩展 | extension.package.read | extension.package.import / review / enable / disable / rollback / uninstall / permissions_assign / test | Tool/MCP/Skill按extension_type和作用域过滤，紧急停用独立权限 |
| 会议 | meeting.metadata.read | meeting.content.read / export / analysis_stop / delete | 查看会话元数据不自动允许读逐字稿或导出 |
| 后台任务 | operation.job.read | operation.job.retry / cancel | 重试仅限安全可重试任务；UNKNOWN写入不能靠retry重发 |
| 工具执行 | operation.execution.read | operation.execution.reconcile | 只读查询外部执行结果并核对；不是重新发送操作 |
| 用量与预算 | billing.usage.read | billing.usage.export / budget.update | 用量导出与预算编辑分离 |
| 审计 | audit.event.read | audit.event.export | 脱敏审计读取和导出独立 |
| 数据库迁移 | database.migration.read | 无任意SQL/一键DDL按钮 | 只读版本、执行步骤、失败原因；迁移仍由部署Runner执行 |
| 加密密钥状态 | security.key.metadata.read | 无私钥查看/下载按钮 | 只显示keyId、指纹、加载状态及重封进度 |

表中read类本身也是权限，例如会议页面需metadata.read，正文按钮还需content.read。服务端具体接口按所需权限检查，页面不可见不等于接口自动安全。纯前端折叠、关闭弹层等无业务影响按钮不单建授权项；其底层数据仍由读取权限控制。

敏感配置表单同时更改provider端点和secret时，要求同时具备provider.connection.update与credential.secret.replace；只具备前者时API拒绝secret字段，不因共用保存按钮绕过。首次启用provider还要具备enable及config.release.activate，后端依据实际变更集算requiredPermissions，前端不能自行少报。

## 3 数据权限范围

操作权限与数据范围必须在同一角色授予内成立。某角色只允许“发布本人文档”，另一角色允许“读全租户元数据”，不能合并成“发布全租户文档”。

数据范围使用类型化对象：SELF、ASSIGNED_KBS、ASSIGNED_RESOURCES、TENANT；平台运维跨租户使用独立PLATFORM作用域，不能把tenant_id为空解释成全部租户。禁止前端提交任意SQL作为范围。

```json
{
  "permissionCode": "admin.knowledge.document.publish",
  "scope": {"type": "ASSIGNED_KBS", "kbIds": ["kb-demo-id"]}
}
```

1. SELF比对资源owner_user_id，不以可编辑创建人文本判断。
2. ASSIGNED_KBS先验证kbId归属及有效性，再生成查询条件；空kbIds代表无数据，绝非不加过滤。
3. TENANT仍限制令牌当前租户，并受resource_acl、删除状态和组织强制策略限制。
4. PLATFORM仅用于平台配置、服务状态等明确平台资源；访问租户会议正文仍需显式内容权限、目标范围及访问审计，不因系统管理员身份自动读全部内容。
5. 批量操作默认全有或全拒：先核对每个ID的数据范围与版本；一条无权则整个请求403且不产生部分副作用。异步大批任务也必须逐项复核，权限变化后停止后续项。
6. 列表、总数、聚合、详情、导出、下载、实时订阅都使用同一data scope；不能只过滤表格行，却让总数/导出泄漏其他范围。

## 4 RBAC表结构与授权版本

| 表 | 字段与约束 |
| --- | --- |
| admin_permissions | permission_code PK、type、module、parent_code、description、risk、introduced_release、enabled；代码seed维护，后台不可随意编造操作code |
| admin_roles | id、tenant_id或platform_scope、name、status、is_reserved、row_version；角色名在作用域唯一 |
| admin_role_grants | role_id、permission_code、scope_type、scope_payload、grant_version；每项操作与其scope一并保存 |
| admin_user_roles | user_id、role_id、tenant_id、expires_at、assigned_by；复合唯一并检查同租户约束 |
| admin_role_delegations | granter_role、allowed_permission、scope_ceiling；限定管理员可授予他人的权限与范围 |
| admin_authz_control | scope_id PK、authz_epoch、updated_at；授权变动事务锁行递增 |
| admin_permission_bindings | permission_code、route_id、action_id、released_version；由受信发布manifest维护接口映射 |
| admin_authz_audit | actor、target、before/after grant摘要、reason、request_id、outcome；不记录secret明文 |

P0通过角色分配权限，不提供任意用户直授权和角色继承，避免难以追溯的多套合并语义。一个用户可绑定多个角色，逐个grant评估操作与范围；后续加入显式deny时必须独立版本设计，不在本版混用allow/deny。

schema_migrations负责建以上表；权限seed按code补充缺失目录，默认不授予新code，不覆盖自定义角色选择。页面/按钮code来自程序发布契约，实际角色授权、菜单启用状态和数据范围均在RDS，遵循统一配置中心规则。

## 5 服务端鉴权完整顺序

自有接口：`authorize(principal, permissionCodes, resourceContext, authzEpoch)`；权限来源必须是服务端路由及业务规则，不是客户端提交的permissionCodes。

1. 验证Admin认证会话、账号和租户状态。普通用户登录成功不自动具有Admin入口权限。
2. 取admin_authz_control当前epoch，加载对应版本的角色grant。缓存键包含scopeId/userId/epoch；每次请求先核验数据库epoch，不能只信客户端缓存。
3. 从route metadata得到静态requiredPermissions，再按变更字段算附加权限，例如替换secret、发布、修改ACL。
4. 获取资源的可信tenant/owner/kbId/state/rowVersion；调用方传ID只用于定位，不能信任调用方自报owner或tenant。
5. 对每项required permission，找存在同一grant允许该操作且包含资源范围；再与资源ACL、组织策略、租约、审批和预算求交。未命中默认403。
6. 对更新/删除/授权事务，锁对应authz_control行并重新核验epoch及grant，再做条件更新和审计。并发撤权和操作以该事务锁串行化，不让已过期缓存继续写。
7. 请求包含未知或无权字段直接拒绝并指出可安全显示的字段名，不静默保存其余字段制造误解。
8. 对外部调用，事务内创建PREPARED；真正DISPATCHED前复核当前权限及审批，再发送。撤权不能撤销已经实际发出的副作用，需保留UNKNOWN/查询核对状态。
9. 按字段规则过滤响应；凭据管理权限也不返回secret明文，会议元数据权限不返回正文。
10. 返回403使用PERMISSION_DENIED、requestId及允许显示的操作名称，审计拒绝原因；跨租户资源对调用者返回一致的不可访问响应，不暴露资源存在性。

每个admin非公开接口必须有路由权限声明。CI枚举路由，缺声明即失败；新增API不能因忘记middleware默认开放。异步Worker使用绑定的发起者/批准范围重新鉴权，服务身份不是绕过发起者范围的理由。

## 6 前端按钮、路由和会话

### 6.1 权限加载

登录后GET `/v1/admin/me/authorization`，返回userId、scopeId、authzEpoch、menuTree、粗粒度permissionCodes及受限scope摘要。前端将其放内存PermissionStore；粗粒度code只控制显示，某一行是否可操作由资源范围检查及服务端`allowedActions`进一步限制。

详情或列表响应可附 `allowedActions:[permissionCode...]`，由同一后端授权引擎计算；它是显示提示，不是下一次请求的授权凭证，点击时服务端仍重查。

```tsx
// 自有组件契约，待工程实现。
<PermissionGate code="admin.knowledge.document.publish"
                allowedActions={row.allowedActions}>
  <Button onClick={() => publish(row.id, row.rowVersion)}>发布</Button>
</PermissionGate>
```

- 未授予操作：按钮不渲染，不发其预加载请求；禁止仅用CSS隐藏但仍执行请求。
- 有操作权限、但资源状态不允许：按钮禁用并显示“索引处理中”等原因，不把业务状态误报成无权限。
- 页面路由守卫检查PAGE权限；403显示无权限页，不能只靠菜单隐藏防止直接输入URL访问。
- 编辑对话框读取权限和写权限分开；没有secret.replace不显示可编辑密钥输入，但仍可显示configured状态。
- 批量按钮按所选全部行allowedActions判断；选中项变化重新计算，不复用旧闭包下的授权状态。

### 6.2 Admin登录与防请求伪造

复用既有opaque会话体系；浏览器Admin采用Secure、HttpOnly、SameSite受控cookie，不将refresh token放localStorage。写请求校验CSRF token及Origin，跨域名单和会话策略存数据库。页面刷新从认证接口恢复权限，不从本地持久化角色信息恢复信任。

收到401先清理敏感视图，按认证流程恢复；收到403刷新权限版本并保留未提交输入的内存草稿，不自动重发写入。多次点击使用幂等键，按钮loading只是用户体验，不能代替服务端幂等。

## 7 角色配置、授权边界与防越权

首期模板：SYSTEM_ADMIN、OPS、AUDITOR；模板都是可查看的明确grant集合，不用`*`隐式授予所有将来新增按钮。SYSTEM_ADMIN默认管理系统设置及授权，但会议/知识正文访问单独分配；OPS按运维操作分配，AUDITOR仅脱敏读取和显式导出。

角色授权流程：

1. 管理员打开角色，读取当前grant、rowVersion及自己的delegable权限和scope ceiling。
2. 权限树按模块→页面→操作显示。勾选某按钮只增加该code；界面可提示所需页面读取权限，必须明确加入保存变更，不在后台静默扩大。
3. 提交角色完整差异和expectedRowVersion；云锁authz_control及角色行，重新检查操作者permissions_assign/scopes_assign。
4. 对每项新增/扩大的grant检查可委派范围，而非只检查操作者是否有这个按钮。不能把自己无权委派的权限赋给新角色再赋给自己。
5. 禁止租户管理员创建PLATFORM grant、修改保留平台角色或把账号移动到其他租户。角色绑定只能选择调用者被允许管理的目标用户。
6. 删除角色前检查用户绑定；有绑定返回ROLE_IN_USE，先显式迁移用户。禁用最后一个有效系统管理员的操作在事务中拒绝，防止并发各删一个造成无人可管理。
7. 写role grants、授权审计、authz_epoch++和AUTHZ_CHANGED outbox同一事务提交，返回新epoch。

初始管理员通过受控部署bootstrap创建，不通过公开注册获取。紧急恢复使用受审计运维命令修复授权，不提供隐藏万能HTTP接口。

## 8 权限变更传播与失效

AUTHZ_CHANGED通知所有API、Worker和Admin客户端。前端清空PermissionStore、关闭失去权限的页面/弹层、重取菜单；列表allowedActions全部失效。通知只提高响应速度，每次服务端请求仍以数据库当前epoch为准。

Admin WebSocket订阅在建立时校验读取权限，在每批推送前或授权epoch变化时复核；撤正文权限后立即停推正文，不能让已经打开的实时连接继续收到内容。长导出/批量任务开始及每批次都检查grant，失效即终止后续读取并将未发布下载对象作废。

各服务发现数据库不可用、不能确认授权版本时拒绝新的管理读写，不能拿无限期缓存继续授权。已DISPATCHED外部动作按执行账本核对，不谎报撤销成功。权限快照只在内存，禁止把授权配置另存浏览器本地文件作为事实源。

## 9 后台API及按钮绑定示例

| 方法与路径 | 必需permission code | 数据/状态附加检查 |
| --- | --- | --- |
| GET /v1/admin/users | admin.identity.user.read | 当前租户+可管理用户范围 |
| POST /v1/admin/users/{id}:disable | admin.identity.user.disable | 非最后管理员；同作用域 |
| PUT /v1/admin/users/{id}/roles | admin.identity.user.roles_assign | 目标用户范围+每角色可委派限制 |
| PUT /v1/admin/roles/{id}/grants | admin.identity.role.permissions_assign；范围变化还需scopes_assign | grant逐项验证scope ceiling+版本CAS |
| POST /v1/admin/config/releases | admin.config.release.create；secret变更还需credential.secret.replace | 配置作用域、schema、密钥profile |
| POST /v1/admin/config/releases/{id}:activate | admin.config.release.activate | draft有效、引用secret可用、变更范围复核 |
| POST /v1/admin/config/releases/{id}:rollback | admin.config.release.rollback | 不降配置版本，生成新release |
| POST /v1/admin/secrets/{id}:rotate | admin.credential.secret.rotate | secret用途及provider范围；不返回明文 |
| POST /v1/admin/knowledge/documents/{id}:reindex | admin.knowledge.document.reindex | kb授权、非删除、预算、幂等 |
| GET /v1/admin/meetings/{id}/transcript | admin.meeting.content.read | 指定会议范围及访问审计 |
| POST /v1/admin/meetings/{id}:export | admin.meeting.content.read + admin.meeting.export | 同一资源范围，生成受限下载 |
| POST /v1/admin/extensions/{id}:disable | admin.extension.package.disable | 所在租户/设备范围，取消新调用 |
| POST /v1/admin/jobs/{id}:retry | admin.operation.job.retry | 安全可重试类型，UNKNOWN副作用拒绝 |
| POST /v1/admin/executions/{id}:reconcile | admin.operation.execution.reconcile | 只读外部状态核对，不重复写入 |
| GET /v1/admin/database/migrations | admin.database.migration.read | 仅账本及脱敏错误，不返回连接串 |
| GET /v1/admin/security/key-status | admin.security.key.metadata.read | 只返回keyId/指纹/状态，不返回私钥及env |

既有非admin业务API不能成为绕路入口：继续应用其业务所有权/ACL/操作权限；管理人员仅有运维角色时，不能通过普通`/v1/meetings/{id}`绕过正文限制。管理接口复用Service层中的同一资源校验函数。

## 10 Admin节点与实现流程

N28 Admin：登录 → 校验Admin入口 → 加载权限epoch → 构建菜单路由 → 加载授权范围数据 → 显示allowedActions按钮 → 提交操作 → 服务端校验及事务 → 返回新rowVersion → 刷新列表/审计。任一步失败都保留明确状态，不把HTTP200但业务拒绝显示为成功。

N29 授权管理：读取角色/目录/可委派范围 → 编辑差异 → 检查CAS/越权/最后管理员 → 原子写grant和epoch → 广播失效 → 各端重查。权限目录随版本seed更新，数据库版本Runner负责新增表，不由权限页面任意建表。

工程目录新增`admin-web/src/{pages,components/PermissionGate,auth,permissions,api}`；后端新增`server/api/admin`、`server/authz/{PermissionRegistry,GrantResolver,DataScopeBuilder,AuthorizationGuard}`。前后端从contracts/admin-permissions目录生成类型常量，真实授权只在数据库；数据库seed与路由manifest在CI校验code一致。

## 11 验收用例

| 编号 | 输入 | 必须结果 |
| --- | --- | --- |
| A01 | 只给用户read不给disable | 可看用户列表，无禁用按钮；直接调disable API也403 |
| A02 | 有菜单但无页面/按钮 | 菜单不构成授权，直接URL/API拒绝 |
| A03 | 只有config草稿创建，无activate | 可存草稿，不能发布，直接调activate拒绝 |
| A04 | 只有provider.update，提交secret字段 | 拒绝密钥变更，不静默写入 |
| A05 | 角色A可发布SELF、角色B可读TENANT | 不能发布别人的文档，操作和scope不可交叉拼接 |
| A06 | 换tenantId/kbId/meetingId，或批量夹入越权ID | 列表/详情/计数/导出/批量全部不泄漏且无部分写入 |
| A07 | 管理员授自己不可委派的权限 | 事务拒绝，角色及epoch无错误部分修改 |
| A08 | 两个管理员同时停用最后两个管理员 | 串行检查保证至少保留一个有效管理主体 |
| A09 | 页面打开后撤销按钮权限 | 前端刷新；旧页面点击/旧token请求服务端仍拒绝 |
| A10 | 已打开正文订阅/长导出时撤权 | 停后续推送和导出批次，下载对象失效 |
| A11 | 新版本增加按钮code | seed加入目录，既有角色默认无该操作，不能因模块全选历史记录自动获得 |
| A12 | 浏览器请求伪造、重放和双击 | CSRF/Origin拒绝不合法来源，合法重试由幂等处理一次 |
| A13 | AUDITOR查看凭据或数据库状态 | 只显示授权脱敏元数据，无明文Key、RSA私钥或连接串 |
| A14 | 新admin路由漏权限声明 | CI失败；运行时默认拒绝 |
| A15 | 数据库不可用且旧缓存还在 | 新管理操作拒绝，不使用无限期旧grant授权 |

本文仅新增设计和验收标准，不代表Admin、数据库权限表或前端按钮组件已经实现。
