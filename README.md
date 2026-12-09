# 浣熊

Windows 会议助手，使用 C# / WPF / .NET 10、TypeScript / Node.js / Pi。实时双轨转写、建议和会后纪要已接线，真实会议及云供应商账单仍需验收。

首次启动、管理员账号初始化及功能验收见[浣熊整体运行手册](docs/整体运行手册.md)。

新检出仓库不会包含任何真实云资源清单。首次导入自己的隔离云环境时，以 [cloud-resources.example.json](config/cloud-resources.example.json) 为模板填写本地 `config/cloud-resources.dev.json`。OSS 权限模板见 [ram-oss-policy.example.json](config/ram-oss-policy.example.json)。

桌面默认使用 `Ctrl+Shift+F8` 紧急隐藏，按同一组合键恢复。登录后可更换快捷键，并选择隐藏时是否继续已开启的采集。辅助视图支持置顶和调字号；窗口策略在恢复前重新检查，实际屏幕共享和录屏效果仍按软件及采集模式验收。

## 本地开发

要求：Windows、.NET SDK 10.0.301、Node.js 22.23.2或兼容版本、npm。

```powershell
npm ci
npm start
```

后续在仓库根目录执行 **`npm start`** 即可启动桌面程序：它先编译TypeScript宿主，再通过dotnet构建并启动WPF。首次安装依赖只需执行一次`npm ci`，依赖锁变化后再执行。

在桌面界面点击“连接Agent宿主”，程序会启动Node子进程并校验NDJSON握手。它不会打开麦克风、上传音频或调用模型。开发态从PATH定位Node；发行版随包Node、产物路径与签名校验待交付阶段实现。

如已启动 API，可在桌面使用持有本人会议读取和写入权限的账号登录。确认云保存后创建一条记录，或打开最近记录。手动备注发送后会先显示待保存，云端确认后才进入列表。断线时待发内容只保存在当前进程的有界队列；重开应用只恢复已提交内容。空库首次初始化的管理员自带本人的会议读写权限。连接 v7 数据库的 API 时，可暂停、恢复、结束并生成纪要。归档后可选择章节预览 Markdown 或行动项 JSON，再选择保存位置。

桌面右侧可扫描设备和会议软件，选择后点击“开始本地检测”。进程模式只检测所选进程树；手动勾选兼容模式后才检测所选输出设备的混音。“已打开，未检测到声音”表示可以请远端说话或让目标会议播放后重试。检测在本机进行，不上传或保存音频。进程回环要求 Windows build 20348 或更新版本。

实时转写需要服务端启用并给租户配置额度。打开一条云端会议记录后，可在桌面另行确认同意并开启。正式字幕随会议记录保存；本地自检使用替身，真实百炼验收的条件见[实施进度](docs/开发实施进度.md)。`npm run test:asr:mysql -- 34373` 可在独立本机 MySQL 上验证桌面双轨、字幕回放和计费事务。

模型网关启用后可在桌面向会议提问。它使用云端已保存的近期转写，回答显示为带引用的草稿。源片段修订后，需重新提问。用 `npm run test:model:mysql -- 34373` 可验证桌面问答、租约和计费；该自检使用模型替身。

在会议记录里点击“开启主动建议”，新保存的转写可能触发分析并使用额度。草稿可用时点击“确认保存建议”；保存后它和其他会议事件一起显示。旧会议记录不会在重新打开时自动触发模型。用 `npm run test:insight:mysql -- 34373` 可联调 Pi、IPC、模型替身和建议持久化。

需要比较方案或梳理事项时，输入重点并提交深度分析。保存深度分析后，分别选择候选决策或行动项，编辑后确认；它们会作为独立的会议事件保存。用 `npm run test:deep:mysql -- 34373` 可在独立本机 MySQL 上验证这条链路。

独立运行宿主：`npm run agent`。stdout只输出协议，stdin输入一行一个JSON。协议定义在[contracts/protocol.ts](contracts/protocol.ts)。

桌面跨进程自检（启动、握手、清理并退出）：

```powershell
npm run smoke
```

数据库和配置就绪后，用 `npm run dev` 依次构建并启动 API、Admin 和桌面。Admin 地址为 `http://127.0.0.1:5173`；关闭桌面或按 Ctrl+C 会关闭本次启动的服务。用 `npm run dev -- --no-desktop` 只启动 API 和 Admin；用 `npm run dev -- --smoke` 自动验证服务就绪、Admin 代理和桌面到 Agent 的握手，然后退出。启动器不会执行数据库迁移，要求开发 API 绑定 `127.0.0.1`。

`npm start` 仍可单独启动桌面，在桌面中点击连接 Agent；也可分别运行 `npm run server`、`npm run admin:dev` 或 `npm run agent`。

云数据库v3/v4/v5/v6迁移已应用到本项目`wx`库，28项SYSTEM配置定义及原有11项权限目录已seed；`npm run db:plan`只读查看计划，`npm run db:verify`核验迁移账本与真实结构。部署新后台时用 `npm run permissions:seed` 补种审计导出和密钥管理权限，补种只注册权限，不会给现有账号授权。空用户库的一次性管理员初始化入口为`npm run auth:bootstrap-admin`；可以明确选授审计、RSA 密钥及供应商凭据权限。该脚本会拒绝已有用户的数据库，本轮未在共享库执行。

## 当前实现

| 组件 | 状态 |
| --- | --- |
| WPF开发界面 | 可构建、可启动并连接AgentHost；窗口显示亲和性调用已封装，实际共享保护未验收 |
| IPC | AJV信封校验、随机握手、序号检查、最大消息、接收确认及心跳 |
| 转写Reducer | final去重、乱序版本、冲突检测、人工修订保护、内存上限及暂停 |
| 主动分析内核 | RxJS 候选分窗、冷却、独立深度队列、版本与引用检查；认证模型网关接入费用预留与结算 |
| 会议生命周期 | 暂停、恢复、结束、固定快照纪要、失败补跑及认证导出；v7 启用，独立 MySQL 联调通过 |
| Pi SDK | 锁定1.8.0，显式内存会话、空工具目录、禁止项目指令/扩展发现；无真实模型调用 |
| 敏感配置加密 | RSA-OAEP SHA256 + AES-256-GCM、AAD和DEK重封；开发密钥环仅在Windows用户环境变量，两个云Key已加密写入RDS并验证解密 |
| 权限内核 | 默认拒绝、操作和数据范围在同一grant内判断、跨租户拒绝；角色管理及授权epoch待接入 |
| 数据库迁移 | 专用连接MySQL锁、checksum、前后置检查、历史状态核对阻断；v1/v2已在指定RDS执行并验证重复执行 |
| 云API | 活性/就绪检查、数据库版本门禁、认证、Admin配置和权限，以及会议事件追加/补拉接口 |

## 数据库与配置约束

仅服务端读`DB_HOST/DB_PORT/DB_NAME/DB_USER/DB_PASSWORD/DB_TLS_MODE/DB_TLS_CA`，私钥密钥环用`CONFIG_RSA_PRIVATE_KEYRING_B64`。其余可变运行配置从数据库读取，不能通过项目中的资源记录JSON或其他环境变量覆盖。

`npm run server` 要求数据库及系统配置快照已就绪，且 schema 为完整的 v6–v29。v7 起启用会议生命周期与后台纪要，v8 起提供知识库文件接口，v9 起支持解析和草稿预览，v10 起支持审批发布及后台索引，v11 起支持知识库停用、重新启用、删除和恢复重放，v12 起支持整库切换、回退及向量对账。v13 新增可选的中文全文检索和受知识库权限保护的深度分析，v14 提供可编辑角色及用户绑定，v15 支持最长 30 天的临时角色绑定，v16 支持 RSA 密钥轮换及重封续跑，v17 支持供应商凭据候选、验证、启用和本地撤销，v18 增加预算管理、费用回执对账及用量导出，v19 增加独立复核及账目更正，v20 增加默认关闭的百炼审计用量查询，v21 增加最新转写投影、批次回执及独立同步查询，v22 支持 ASR 票据跨 API 实例兑换，v23 增加共享登录限流，v24 支持查看和撤销本账号的登录设备，v25 增加租户和个人配置覆盖，v26 增加凭据短期缓存和跨实例失效，v27 增加工具审批与执行记录，v28 增加远程 MCP 目录及审批接入，v29 增加 Skill 包校验、版本启用和按租户加载。迁移后重启 API；运行身份需读迁移账本并具备相应业务表读写权限，无需 DDL 权限。从 v24 之前升级的旧会话需重新登录。现有共享 `wx` 仍为 v6。

`npm run db:migrate`是实际DDL命令，须在明确的浣熊业务库和迁移身份下执行。v1/v2建立配置快照、加密secret和加密profile，完整配置定义/修订及业务表在后续迁移新增。不要在其他业务库执行。

v13 首次构建全文索引会阻塞该表写入。先用 `npm run db:plan` 核对目标和维护标记；未安排维护窗口时可执行 `npm run db:migrate -- --through 12`。安排窗口后用 `npm run db:migrate -- --maintenance`，随后用 `npm run db:verify` 验证。全文查询另需通过目标环境验收，再发布 `knowledge.keyword.ngramEnabled=true`；部署说明见[实施进度](docs/开发实施进度.md)。

迁移中断后先运行 `npm run db:plan`，核对目标库、迁移版本、校验值、步骤结构和回执，并确认原DDL已在服务器结束。经部署运维核对后，以专用迁移身份执行 `npm run db:reconcile -- <版本> <计划中的校验值>`，然后执行 `npm run db:verify`。恢复命令只处理这一版：已有完整回执的步骤跳过；已匹配DDL后置条件且有对应开始回执的步骤只补成功记录；前置条件仍成立的安全步骤可以续跑。结构冲突或已存在却没有开始回执会继续阻断，由运维核对并走向前修复。不要手工改成功状态或绕过迁移锁。恢复演练见[实施进度](docs/开发实施进度.md)。

2026-12-07已连接指定的`wx`库（MySQL 8.0.36，初始化前为空），完成v2迁移和首次云配置入库。按用户要求`DB_TLS_MODE=disabled`；数据库信息及RSA 3072位开发私钥密钥环保存在当前Windows用户环境变量。模型、DashVector、OSS配置存数据库运行快照，两个云API Key使用混合加密保存。

若终端尚未加载新环境变量，在PowerShell执行以下语句后再运行服务：

```powershell
foreach ($name in @('DB_HOST','DB_NAME','DB_USER','DB_PASSWORD','DB_PORT','DB_TLS_MODE','DB_TLS_CA','CONFIG_RSA_PRIVATE_KEYRING_B64')) {
  $value = [Environment]::GetEnvironmentVariable($name, 'User')
  if ($null -ne $value) { [Environment]::SetEnvironmentVariable($name, $value, 'Process') }
}
npm run db:check
npm run config:check
npm run server
```

`config:check`只读核验快照、密钥指纹、secret解密及实际HTTP就绪检查，不打印密钥。服务监听地址由数据库设为`127.0.0.1:3210`。

初始化工具：`scripts/configure-local.ps1`交互输入密码并保存用户环境变量，保留已有密钥环；TLS默认verify，可显式传入`-TlsMode disabled`。`scripts/bootstrap-cloud-config.ps1`从资源记录及本机DPAPI凭据进行一次性导入，已有SYSTEM快照时拒绝覆盖。该工具不是完整Admin发布/回退流程，运行服务不读取资源JSON或DPAPI文件。迁移机器时必须注入同一密钥环才能解密已有数据。

OSS运行身份尚未绑定，尚无对象读写验收。百炼CLI目录标记`qwen-plus`将于2027-03-01下线，已记录迁移事项，尚未自动切换模型。

## 测试

`npm run verify`运行严格类型检查及Node测试。当前覆盖转写、调度、真实Pi会话隔离、加密、权限、迁移内核及HTTP/IPC。另可用 `npm run test:config:mysql -- 34373` 在指定端口的独立本机 MySQL 上验证登录、并发配置发布和回退；测试自行创建并清理随机测试库，要求该实例的测试 root 无密码。勿将生产库端口转发到此测试入口。实际 RDS 的备份恢复验收另见任务清单 B10。

`npm run test:login-rate:mysql -- 34373` 验证 v22→v23、两个实例共享登录限流、受信代理、过期恢复和故障阻断。真实代理配置见[实施进度](docs/开发实施进度.md#共享登录限流b05)。

`npm run test:auth-devices:mysql -- 34373` 验证 v23→v24、旧会话失效、特定设备撤销、并发刷新、刷新令牌重放和 .NET 登录设备客户端，也验证 Admin 查询和撤销其他账号会话的独立权限。Admin 设备管理需先运行 `npm run permissions:seed` 并明确给系统管理员授权。

`npm run test:passwords:mysql -- 34373` 验证新密码使用 Argon2id、旧 scrypt 账号成功登录后升级，以及并发登录期间密码被替换时不会用旧密码发放令牌。依赖通过 `npm ci` 安装；所有 API 及管理员初始化工具升级到支持 Argon2id 的版本后再切换流量。

`npm run test:scoped-config:mysql -- 34373` 验证 v24→v25、分级配置、并发与撤权、实际下发到 ASR／会议模型／纪要的限制，以及桌面字幕字号的保存与继承。上线与授权见[实施进度](docs/开发实施进度.md#租户与个人配置b02)。

`npm run test:key-rotation:mysql -- 34373` 用合成密钥验证 v15→v16、混合新旧密钥读取、损坏回滚和断点续跑。实际部署步骤和旧密钥保留要求见 [RSA 密钥轮换手册](docs/RSA密钥轮换.md)。

`npm run test:provider-credentials:mysql -- 34373` 用供应商替身和独立 MySQL 验证 v16→v17、候选隔离、探测、配置版本冲突、启用和撤销。实际更换见[供应商凭据运维手册](docs/供应商凭据运维.md)。

为 `test:provider-credentials:mysql` 和 `test:key-rotation:mysql` 的端口参数加上 `--v26`，可验证缓存命中、两实例失效、撤销即时拒绝及重封事务回滚。

`npm run test:capabilities:mysql -- 34373` 验证 v26→v27、审批参数绑定、跨实例幂等、超时与结果核对、预算拦截及真实 .NET 客户端。上线授权及适配器限制见[实施进度](docs/开发实施进度.md#工具审批和执行e02)。

`npm run test:mcp:mysql -- 34373` 验证 v27→v28、远程目录审核、变更阻断、跨实例调用和 Windows 客户端。目标配置、凭据引用与运维见[远程 MCP 运维](docs/远程MCP运维.md)。

`npm run test:skills:mysql -- 34373` 验证 v28→v29、Skill 校验进程、私有存储读回、版本回退及 .NET 问答只读所选参考。部署与包格式见 [Skill 包运维](docs/Skill包运维.md)。

`npm run test:budget:mysql -- 34373` 用独立 MySQL 验证 v17→v18→v19、额度并发、未发送预留释放、回执防重、迟到用量争议、更正跨期归账和脱敏导出。管理与上线步骤见[预算和费用对账手册](docs/预算和费用对账.md)。

`npm run test:budget-audit:mysql -- 34373` 用独立 MySQL 和 SLS 替身验证 v19→v20、查询签名、证据精确匹配、并发租约、有限重试及待核对款项不会自动入账。

`npm run test:lifecycle:mysql -- 34373` 在同类隔离 MySQL 实例验证 v6→v7、幂等结束、过期执行权、失败补跑、用量与选段导出，模型响应使用本地替身。

`npm run test:files:mysql -- 34373` 使用独立 MySQL、真实 .NET HTTP 客户端和本地对象存储替身测试知识库上传、校验、续传、清理及权限。接入实际 OSS 和扫描服务的步骤见[实施进度](docs/开发实施进度.md)。

`npm run test:parser` 用合成样本验证四种文档格式、来源定位、token 上限和稳定片段 ID。`npm run test:documents:mysql -- 34373 --documents` 进一步验证 v9、草稿权限、任务接管和真实 .NET 预览。桌面需先将已校验的文件创建为草稿；它不会自动进入会议检索。

`npm run test:index:mysql -- 34373` 用独立 MySQL 和供应商替身测试 v10 发布、预算、失败重试、版本切换及旧向量清理。生产发布需管理员启用索引并配置费率，部署要求见[实施进度](docs/开发实施进度.md)。

`npm run test:retrieval:mysql -- 34373` 使用独立 MySQL、真实 .NET 客户端及本地供应商替身，验证授权关键词／向量检索、来源引用、重排降级与会议手动问答。精确关键词模式不调用云模型。

`npm run test:knowledge-lifecycle:mysql -- 34373` 在独立 MySQL 上验证 v10→v11、停用与重启用、删除期间的迟到写入、共享文件清理和隔离快照的墓碑重放。恢复命令和上线前的摘要校验见[实施进度](docs/开发实施进度.md)。

`npm run test:knowledge-generation:mysql -- 34373` 在独立 MySQL 和向量服务替身上验证 v11→v12、整库索引切换、回退窗口内追平、按代次清理及缺失向量对账。桌面「知识库 → 整库索引」可使用已发布的配置版本启动重建，流程见[实施进度](docs/开发实施进度.md)。

`npm run test:knowledge-fulltext:mysql -- 34373 --100k` 在独立 MySQL 构建全文索引，测量十万条已发布片段的授权关键词检索。去掉 `--100k` 可快速验证迁移、中文短语、编号和降级行为。深度分析选用知识库后的引用、保存和撤权测试在 `test:retrieval:mysql`。

`dotnet build Raccoon.slnx`构建桌面程序；`--smoke-test`验证真实WPF到Node子进程的握手和退出。依赖审计：`npm audit`。

`npm run test:sync:mysql -- 34373` 在独立本机 MySQL 上运行真实 API 和 .NET 同步探针，覆盖丢回执重试、分页、跨设备事件排序和本人访问范围。它使用无密码的本地测试 root 创建并清理随机测试库，不读取 `DB_*`。

`npm run test:sync-projection:mysql -- 34373` 验证 v20→v21、旧字幕构建最新投影、整批回滚和重试、分页及权限；同步、ASR 和建议探针加 `--v21` 可联调迁移后的版本。

`npm run test:asr-tickets:mysql -- 34373` 验证 v21→v22、跨实例单次兑换、共享上限、过期清理及重新授权。`npm run test:asr:mysql -- 34373 --v22` 使用真实桌面客户端和供应商替身验证新版双轨链路。

`dotnet run --project tests/integration/Raccoon.AudioProbe` 检查 PCM 帧与模拟重绑；添加 `-- --enumerate` 检查设备与已签名的会议进程。添加 `-- --process-loopback` 将通过默认输出播放约三秒的低幅合成音，并验证原生进程回环隔离；不打开麦克风。

`npm run test:config:mysql -- 34373 --desktop` 额外验证 .NET 登录后按版本获取活动会议软件规则。部署时用 `config:seed` 注册 `audio.discoveryWindowsV1`，规则格式及真机验收见[实施进度](docs/开发实施进度.md#会议软件识别规则m01)。

`npm run test:asr-rebind:mysql -- 34373` 用合成掉线联调真实桌面转写客户端及隔离 MySQL，验证旧流收尾、新流重连和会议缺口回放。真实 USB／蓝牙与会议应用的验收步骤见[实施进度](docs/开发实施进度.md#会议采集恢复m03)。

Pi的minimatch传递依赖覆盖到11.0.10，用于修复已识别的低危依赖问题；覆盖后已重新验证Pi会话创建。

## 设计与进度

- [开发实施进度](docs/开发实施进度.md)
- [开发任务清单](开发任务清单.md)
- [软件详细设计](浣熊智能会议Agent软件详细设计说明书.md)
- [Admin与按钮权限](浣熊Admin后台与按钮权限详细设计.md)
- [产品化可改善项](可改善.md)

下一批实施重点：云配置表与发布流程、认证及会议事件事务、租约/费用预留，再接入Windows双路采集、ASR Relay和模型网关。Admin前端、知识索引、Tool/MCP/Skill、安卓及眼镜按设计继续实施。
