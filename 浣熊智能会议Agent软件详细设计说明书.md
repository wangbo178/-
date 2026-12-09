# 浣熊智能会议 Agent 软件详细设计说明书

版本：V1.3；日期：2026年12月7日；状态：开发设计基线，未实现部分不代表已通过验收。  
关联：[SRS V0.6](浣熊智能会议Agent软件需求规格说明书SRS.md)、[技术选型](浣熊智能会议Agent技术选型文档.md)、[开发实施进度](docs/开发实施进度.md)、[Admin按钮权限设计](浣熊Admin后台与按钮权限详细设计.md)。

本文定义 Windows、Agent、云业务服务、知识库、Tool/MCP/Skill、安卓及眼镜各处理节点的实现逻辑。代码片段中的自有接口是拟实现契约，不冒充 Pi 或云厂商的现成 API。所有时间、容量及预算参数是首轮实现初值，须通过第27章测试后冻结。本文不执行部署，不修改现有服务器和 MySQL。

## 1 固定架构与实现边界

| 部分 | 实现决定 | 运行位置 |
| --- | --- | --- |
| Windows | C#、WPF、.NET 10 LTS、MVVM | 用户普通权限桌面进程 |
| Admin管理端 | React、TypeScript、Ant Design、React Router；RBAC操作权限+数据范围 | 独立Web前端，复用云API与RDS |
| 实时分析宿主 | TypeScript ESM、Node.js、Pi SDK、RxJS、p-queue | Desktop 启动的独立进程 |
| 云业务 API | TypeScript、Node.js；首期采用 Fastify + JSON Schema 校验，属于本文提出的实现基线 | 后续选定的服务器 |
| 数据层 | MySQL 驱动 mysql2/promise、参数化 SQL、SQL 版本迁移 | 仅云业务服务可连接 RDS |
| 数据库升级 | 发布包内版本化迁移 + MigrationRunner + 数据库执行账本 | 部署阶段自动执行，API启动只检查版本 |
| 配置中心 | RDS配置表 + 作用域覆盖 + 版本快照；敏感值RSA-OAEP + AES-256-GCM混合加密 | 数据库连接和RSA私钥密钥环使用环境变量 |
| 云任务 | MySQL outbox + 租约 Worker；初期无需 Redis | API 同仓库的独立 Worker 进程 |
| 资料处理 | TXT/MD 解析器、PDF 文本提取、DOCX OOXML 提取；CPU 密集解析进入受限 Worker | 云端 |
| 云服务 | 百炼、DashVector、OSS，端点和运行参数从数据库配置中心读取 | 通过服务端适配器接入 |
| Android | Kotlin、Compose、AudioRecord、认证事件连接 | 手机；不内嵌桌面 Node.js |
| 眼镜 | 手机伴随模式、厂商 SDK 适配器 | 已选设备后实现厂商桥接 |

没有第二套 Agent 编排框架；XState、Quartz、BullMQ 不作为 P0 必需依赖。RxJS 处理事件流，p-queue 执行任务，浣熊维护会议状态及调度规则。Pi、RxJS、p-queue、Node.js 和依赖的精确版本在工程初始化后写入锁文件，不在本文编造尚未核验的版本号。

### 1.1 数据与凭据边界

1. Desktop/AgentHost 持有业务访问令牌，不携带百炼、DashVector、RDS、OSS 共享密钥。
2. C# ASR 适配器连接自有云 ASR Relay；Relay 再连接百炼。Pi 模型适配器连接自有云 Model Gateway，Gateway 调用百炼。开发期的本机 DPAPI 服务密钥仅用于运维测试，不成为客户端发布方式。
3. 本地业务状态仅放有界内存。不得用日志、Pi 默认会话目录或 SQLite 变相保存逐字稿。
4. 扩展包按需下载到受限临时目录；开发原文件和用户主动导出文件属于用户文件。任务临时文件在结束后清理，启动时按 manifest 清理遗留目录。
5. 业务持久化成功以 RDS 提交为准；模型完成、IPC ack、WebSocket 发出都不是持久化成功。
6. 所有可变应用配置以RDS为唯一事实源；服务端环境变量只保存数据库连接信息和RSA私钥密钥环。运行凭据、设备登录令牌和业务配置区分处理，设备令牌仍按系统安全存储规则保护，客户端没有数据库环境变量或配置解密私钥。完整规则见26.3至26.8。

## 2 节点清单与调用拓扑

| 节点 | 输入 → 输出 | 所属模块 |
| --- | --- | --- |
| N01 启动 | 配置、令牌 → 就绪或阻断原因 | Desktop Bootstrap |
| N02 会前检查 | 软件、设备选择 → 双路测试结果 | CapturePreparation |
| N03 会话建立 | 用户开始 → meeting_id、采集配置、分析租约 | MeetingCoordinator |
| N04 音频采集 | WASAPI 样本 → 带时间戳 AudioFrame | AudioCapture |
| N05 ASR Relay | 双路帧 → partial/final/revision/gap | Speech + Relay |
| N06 转写归并 | ASR事件、人工修改 → 版本化片段 | TranscriptReducer |
| N07 云事件提交 | 业务事件 → durable ack、event_seq | EventCommitter |
| N08 候选触发 | 最终片段、用户问题 → AnalysisCandidate | RxJS Pipeline |
| N09 调度准入 | 候选 → 合并、排队、拒绝或预占取消 | AnalysisScheduler |
| N10 快照及检索 | 调度任务 → 有权限的上下文快照 | ContextBuilder/Retrieval |
| N11 Pi 推理 | 快照与工具 → 结构化分析结果 | PiAdapter |
| N12 结果发布 | 模型结果 → 草稿、正式建议或过期结果 | ResultReducer |
| N13 决策确认 | 用户确认 → decision/action 事实 | DecisionService |
| N14 文件导入 | 文件与授权 → 已校验 OSS 文件 | FileService |
| N15 索引构建 | 已发布版本 → active collection generation | KnowledgeWorker |
| N16 知识维护 | 编辑、发布、删除 → 版本及索引任务 | KnowledgeService |
| N17 能力网关 | 工具请求 → 授权执行或拒绝 | CapabilityGateway |
| N18 MCP | 注册配置 → 能力快照及包装工具 | McpAdapter |
| N19 Skill | 包及参数 → 受控步骤和脚本结果 | SkillRegistry/ExecutionHost |
| N20 暂停与结束 | 用户命令 → 停止媒体、纪要、归档 | MeetingCoordinator |
| N21 保护与显示 | 状态和建议 → 受保护窗口 | Presentation/WindowsInterop |
| N22 故障恢复 | 进程、网络故障 → 云确认点恢复 | RecoveryCoordinator |
| N23 手机独立会话 | 手机音频 → 云 Agent 结果 | Android + 云 AgentHost |
| N24 PC 配对 | 一次性码 → 可撤销设备信任 | PairingService |
| N25 眼镜展示 | 有效建议 → 显示及确认事件 | GlassesBridge |
| N26 清理及运维 | outbox、墓碑、指标 → 一致性修复 | Workers/Diagnostics |
| N27 授权视觉输入（P1） | 授权窗口/区域/眼镜帧 → 带来源图像证据 | VisualInputAdapter |
| N28 Admin管理操作 | 登录权限快照、资源 → 按钮显示、API鉴权、执行及审计 | AdminWeb/AuthorizationGuard |
| N29 角色及按钮授权 | 角色差异、可委派范围 → 新grant、authzEpoch及失效事件 | RoleService/GrantResolver |

```mermaid
flowchart TD
 A[N02 会前检查] --> B[N03 会话建立]
 B --> C[N04 双路音频采集]
 C --> D[N05 云 ASR Relay]
 D --> E[N06 转写归并]
 E --> F[N07 云事件提交]
 E --> G[N08 RxJS 候选触发]
 G --> H[N09 p-queue 调度]
 H --> I[N10 快照与知识检索]
 I --> J[N11 Pi 与云模型网关]
 J --> K[N12 结果校验]
 K --> F
 K --> L[N21 受保护显示]
 J --> M[N17 能力网关]
 M --> N[N18 MCP / N19 Skill]
 O[N14 文件导入] --> P[N15 索引构建]
 P --> I
 L --> Q[N13 用户确认决策]
 Q --> F
```

## 3 通用类型、时钟及错误契约

### 3.1 标识和时间

- ID 使用 UUID，数据库存 CHAR(36)；不采用 JS Number 存放 BIGINT。云 `event_seq`、`row_version`、`lease_epoch` 在 JSON 中使用十进制字符串。
- `meeting_id` 是业务会话；IPC 的 `session_id` 与其相同。`connection_id` 标识一次子进程连接；`stream_id` 标识一次 ASR 连接，重连必须更换。
- 音频时间由 `Stopwatch.GetTimestamp()` 建立单调时间基准，转换为相对会议开始的毫秒；UTC 用于审计。暂停期间会议时间仍前进，插入 pause/gap，不把恢复后的语音拼接到暂停前。
- `event_seq` 是云端同一会议的事务提交顺序，不是声学时间；双路片段按 `(start_ms, end_ms, segment_id)` 展示。
- `capture_epoch` 每次开始、恢复或重绑增加，停止前在途回调必须检查 epoch，旧帧直接丢弃。

### 3.2 自有事件结构

```ts
type MeetingEvent = {
  eventId: string; meetingId: string; producerId: string;
  producerEpoch: string; producerSeq: number; kind: string;
  createdAt: string; mediaTimeMs?: number;
  expectedRowVersion?: string; payload: unknown;
};
type SegmentRef = {segmentId: string; revision: number};
type AnalysisTask = {
  taskId: string; meetingId: string; kind: 'question'|'quick'|'deep'|'summary';
  topicEpoch: number; analysisGeneration: number; leaseEpoch: string;
  causeEventIds: string[]; priority: number;
  enqueuedAtMono: number; expiresAtMono: number;
  inputRefs: SegmentRef[]; abort: AbortController;
};
```

任何请求都由云端从令牌反解 tenant/user，不相信 payload 自带的 tenant_id。`trace_id` 贯穿媒体会话、IPC、模型、工具、数据库事务；不得把明文正文当日志标签。

### 3.3 统一错误

错误体：`{code,message,request_id,retryable,retry_after_ms?,details?}`。HTTP 状态与 code 联用；details 只放允许显示的字段。

| code | HTTP/语义 | 处理 |
| --- | --- | --- |
| AUTH_EXPIRED | 401 | 刷新一次；失败停止云请求并显示登录入口 |
| RESOURCE_FORBIDDEN | 403 | 不重试；移除不可访问资源及上下文 |
| VERSION_CONFLICT | 409 | 拉最新版本，展示冲突，不覆盖 |
| LEASE_LOST | 409 | 当前分析转观察状态，取消推理及副作用 |
| BUDGET_EXCEEDED | 402 | 禁止新增计费请求，保留已产生结果 |
| RATE_LIMITED | 429 | 按 Retry-After 且不超剩余 deadline |
| PROVIDER_TIMEOUT | 504 | 按只读/副作用策略处理 |
| EXECUTION_UNKNOWN | 202状态 | 查询执行记录，不自动重放 |
| INCOMPATIBLE_VERSION | 426 | 停止业务握手，提示升级 |
| BUFFER_FULL | 本地状态 | 暂停新增采集，记录缺口 |

## 4 状态所有权与并发规则

### 4.1 会议状态机

| 当前状态 | 命令/条件 | 动作及下一个状态 |
| --- | --- | --- |
| PREPARING | start | 云创建和租约成功 → STARTING |
| STARTING | 至少一路已按授权打开，ASR可用 | RUNNING；未通过通道仍显示自身状态 |
| STARTING | 无有效通道或云失败 | 释放临时资源 → PREPARING，给出原因 |
| RUNNING | pause | epoch++，停止新媒体，取消普通分析 → PAUSED |
| PAUSED | resume | 新 epoch 和新 ASR stream，成功 → RUNNING |
| RUNNING/PAUSED | end | 停媒体、有限排空 → STOPPING |
| STOPPING | 接受结束事务 | FINALIZING，启动会后任务 |
| FINALIZING | 纪要持久化成功 | ARCHIVED |
| FINALIZING | 纪要失败 | 保持 FINALIZING，summary_status=FAILED，可重试 |
| 任意未归档 | delete | 云写墓碑并撤销读取 → DELETING → DELETED |

另设三个正交状态：网络 ONLINE/DEGRADED/OFFLINE；分析 IDLE/QUEUED/RUNNING/WAITING_APPROVAL/BLOCKED；保护 APPLIED/FAILED/UNSUPPORTED/UNVERIFIED。一个状态成功不代替另一个状态。

### 4.2 单写者与多端

1. 每个会议只允许一个分析 owner。API 通过 `meeting_analysis_leases` 行分配 owner_id、epoch、expires_at；租期30秒，10秒续租。由数据库时间判定过期。
2. 取得或接管租约时事务锁行，epoch 加1。发布结果和执行工具都携带 epoch；API 只接受当前 owner 和 epoch。旧 owner 即使网络恢复也不能提交。
3. 本地 MeetingReducer 是内存状态唯一写入者，所有回调通过串行 reducer 投递；p-queue 任务只能提交命令，不能直接修改 Map。
4. 手机独立会话由云 AgentHost 持有 owner；PC 伴随手机只读订阅并提交用户操作。P0 不允许两个端对同一会议同时采集分析。
5. 云数据库是事实源，内存是视图；人工编辑使用 expectedRowVersion，自动建议不会覆盖已确认决策。

## 5 N01—N03：启动、会前检查、建立会话

### 5.1 N01 启动顺序

1. 读安装目录只读release manifest，只校验产物版本、路径与完整性；通过产品固定引导入口取得数据库发布的公共接入信息，登录后从配置API取得授权配置快照。安装包不保存可变业务配置及云服务密钥。
2. 从 Windows Credential Manager 或当前用户 DPAPI 读取设备 refresh token；服务访问令牌只在内存；首次没有令牌进入浏览器授权登录。
3. WPF 创建窗口但不绑定会议正文；在 SourceInitialized 注册 HWND 保护，再决定是否允许显示敏感 ViewModel。
4. 创建本次实例随机 nonce，启动指定绝对路径 Node.js，不走 shell；不继承服务 Key、个人代理凭据等无关环境变量。
5. 启动 stdin/stdout/stderr 三个异步循环，先握手，完成后才注册事件订阅；10秒无 ready 终止子进程树并提示重试。
6. 恢复最近已提交会议列表，仅用户选择恢复时拉取正文；启动不自动打开麦克风。

模块接口：`Bootstrap.StartAsync(ct)`、`AgentProcess.StartAsync(config,ct)`、`WindowProtection.Register(hwnd)`、`CredentialStore.LoadDeviceToken()`。这些是产品自有接口。

### 5.2 N02 会前检查节点

1. 通过 MMDeviceEnumerator 枚举 ACTIVE 输入输出端点，分别标记 Console/Communications 默认设备；保存 endpoint ID，不保存列表序号。
2. `IMeetingAppAdapter.Discover()` 枚举进程树、可执行文件路径、发布者签名、窗口及音频会话活动，返回候选集合。首期三个适配器：FeishuAdapter、TencentMeetingAdapter、DingTalkAdapter；进程名与签名规则存数据库并按客户端版本发布快照，不在本文假设具体客户端永远使用某个 EXE。
3. 同软件多候选时让用户选择；可自动选中唯一合格候选，但“找到进程”只意味着可尝试连接。跟踪 PID 同时保存进程启动时间，防止 PID 复用。
4. 用户点击本地测试才打开测试流；先测3秒有效样本、电平和削波，再关闭。只有用户另选云短转写测试才上传该测试样本。
5. 进程回环无声标记 OPEN_WAITING，不报错。要求目标软件实际播放测试音或远端试说后才能标记 SIGNAL_DETECTED；浣熊自身测试音不算目标软件通过。
6. 进程模式失败不得自动改为设备混音。返回 `FALLBACK_REQUIRES_SCOPE_CHANGE`，用户选择端点混音后记录新的采集范围。
7. 返回 `PreparationResult`：系统版本、设备 ID、目标进程标识、两路 open/sample 状态、采集范围、测试时间及已验证标记。

### 5.3 N03 会话建立事务

1. 开始按钮防重复，生成 commandId，POST `/v1/meetings`，提交标题、目标、议程、关联 kbIds、保留设置和 consentVersion。
2. 服务端校验用户、知识库访问权限、配额和模型配置；事务写 meetings、meeting_events、分析租约、幂等结果，返回 meetingId、rowVersion、leaseEpoch、eventSeq。
3. 客户端以 session.start 告知 AgentHost；Host 建内存 reducer、调度器和空 Pi 上下文。注册完毕才返回 session.started。
4. 申请 ASR ticket，打开已选通道并连接 Relay；成功进入 RUNNING，失败回收本次资源并向云提交 start_failed。
5. 禁止在云会话创建失败后私自开始无法保存的正式会议；UI允许重新测试设备，但不伪造会话已开始。

## 6 N04—N05：双路采集、时间线及 ASR

### 6.1 AudioFrame 契约与采集线程

`AudioFrame={meetingId,trackId,captureEpoch,streamId,seq,startMs,durationMs,sampleRate,channels,format,pcm}`。轨道 local_mic 与 remote_app 独立；选择兼容模式时 remote_app 改为 remote_device，不能在后台改标签。

1. 每轨一个采集线程，COM 在该线程初始化和释放；使用事件驱动 WASAPI，缓冲回调只复制样本、更新计数、写有界 Channel，不执行网络或 UI。
2. 麦克风共享模式取设备 mix format。进程回环使用 `ActivateAudioInterfaceAsync`，参数为目标 PID、INCLUDE_TARGET_PROCESS_TREE；应用不承担播放转发。
3. 每轨原始环形缓冲按“时长5秒”限容；同时检查字节数，按实际采样格式计算，不用固定帧数假设所有设备采样率相同。
4. 音频处理消费者做声道平均或经验证的混合、重采样、浮点裁剪转 PCM16LE。ASR 初值单声道16kHz，每20ms内部帧640字节，聚合100ms发送3200字节；这组格式须由 provider.validateFormat 验证后启用。
5. 每路维护硬件采样位置和单调时钟映射，设备重启重新定锚；发现时间戳回退或跳跃插入 gap。双路融合不依赖“第几个到达服务器”。
6. 缓冲满时不阻塞音频回调：丢最旧未送帧，累积 gap 区间，并更新数据不完整标志。持续溢出2秒则停止受影响轨道并提示；不得用零音频冒充缺失内容。
7. device invalidated/USB拔出：captureEpoch++，停止旧流。锁定设备模式等待同一 ID 恢复；跟随默认模式只在用户已选择该策略时重开新的默认端点。
8. 应用进程退出：按适配器重新发现；唯一可信替代进程且仍在原采集范围内可重绑，其他情况等待用户选择。

微软进程回环示例说明了进程树限制、无渲染流时返回静音等行为；这不证明三款会议软件具体版本已兼容。[官方示例](https://learn.microsoft.com/en-us/samples/microsoft/windows-classic-samples/applicationloopbackaudio-sample/)

### 6.2 Relay 协议

客户端先 POST `/v1/meetings/{id}/asr-tickets`。服务器校验 RUNNING、录音权限及预算，返回单次使用、60秒内兑换的 opaque ticket。WebSocket Upgrade 通过 Authorization 头传 ticket，避免放进 URL 日志；先原子兑换，再建立 provider 连接。每条轨道占一个逻辑流，最多两个。

客户端发送：`open{trackId,streamId,format,captureEpoch}` → 二进制帧 → `finish{lastSeq}`。二进制自有头为 seq uint32、startMs uint64、durationMs uint16，其余为 PCM；端序固定 little-endian。uint64 在 Node 解析为 BigInt 后再安全转换有限会议相对时间。

Relay 验证帧长度、序号及单连接速率；转发提供商要求的消息和音频。服务端不给客户端返回提供商 Key。输出统一事件：

```ts
type TranscriptUpdate = {
  trackId: string; streamId: string; providerUtteranceId: string;
  updateSeq: number; revision: number; final: boolean;
  startMs: number; endMs: number; text: string;
  speakerLabel?: string; confidence?: number;
};
```

ProviderAdapter 维护提供商 ID 与稳定 utterance ID 映射。若服务商没有稳定分段 ID，适配器按连接内段计数生成 ID，后续修订绑定该 ID，禁止用文本哈希作为分段主键。不给未提供的 confidence 编造数值。

重连：1、2、4秒退避，最多3次；每次使用新 ticket、streamId，标记中断。首期不自动重传已发送音频，避免重复识别和重复计费；5秒内尚未发送的帧可按时间戳送入新流，超过缓冲的部分保留 gap。Relay 或 provider 显式拒绝过旧帧则丢弃并记录。

ASR 费用按两路处理时长计入预算，不能按会议墙钟时间只计算一次。具体实时 WebSocket 端点、模型版本、双路并发配额须完成连接原型；当前只确认 fun-asr-realtime 的 Key 范围，未确认音频实测。

### 6.3 静音、回声与自身播报

- 系统静音不代表浣熊麦克风关闭；本地轨道开关独立。UI 显示两路真实采集状态。
- VAD 初期只辅助显示“有声”和候选触发，不默认删除 ASR 所需静音，避免服务商端点检测失效。
- 跨轨文本相似且时间重叠时标记 possible_echo，不直接删除原始转写；普通分析候选只使用一份代表片段，人工可展开另一份。
- P0 默认关闭浣熊 TTS 自动播报。开启设备回环且缺少经验证的自身音频排除方案时，拒绝同时自动播报，避免模型对自身声音形成循环。

## 7 N06—N07：转写修订、事件提交与恢复点

### 7.1 转写归并算法

1. `segmentId=UUIDv5(meetingId,trackId+streamId+utteranceId)`，连接重建后不会复用旧片段。
2. partial 只更新临时字幕视图，100ms合并刷新；不触发分析、不逐 token 持久化。
3. 首个 final 将 revision 设为1，发送 transcript.final；后续文本变化由适配器递增 revision，发送 transcript.revision。相同 revision 相同 hash 为重复；相同 revision 不同 hash 为协议错误，保留最后已确认版本并报错。
4. 每个片段维护 `latestProviderRevision` 和独立 `effectiveRevision`。人工编辑创建新的 effectiveRevision，记录 origin=HUMAN；后到的 ASR 文本保存为候选，不覆盖人工版本。只有人工接受才升 effectiveRevision。
5. 更低 revision 不回滚状态。片段修订后登记反向依赖，相关建议标记 needs_refresh；已确认决策保留历史证据并显示来源已修订，不直接改确认内容。
6. 检测到明确用户触发词、问号或停顿只形成“候选原因”，不是认定存在风险或决策。

### 7.2 业务事件提交

Desktop 维护唯一 ProducerSeqAllocator；来自 Host 的业务命令也由 Desktop 包装成 MeetingEvent 后提交云端，避免两个本地进程分别生成冲突序号。Host 故障不阻止 Desktop 提交转写。

1. 累积最多100事件或250ms组批；每批上限512KiB。内存待提交总上限2000事件或8MiB，先到即满。
2. POST `/v1/meetings/{id}/events:append`，携带同一批次 batchId。服务端每批事务锁 meeting 行，校验成员、租约相关写入条件和生产者 nextSeq。
3. 事件唯一键 `(meeting_id,event_id)` 和 `(meeting_id,producer_id,producer_epoch,producer_seq)`。已存在事件只返回原确认；序号存在但 hash 不同返回冲突，不吞掉差异。
4. 以数据库 next_event_seq 给新事件分配连续序号，在同一事务更新业务实体、事件、outbox 和生产者游标。事务成功后才返回 durable ack。
5. 客户端删除已确认的内存待发事件，标记相应行已保存；10秒未确认提示网络异常。队列达到上限先暂停新媒体采集、停止新增推理，再提示未保存区间；不隐式落盘。
6. HTTP 超时重送相同 batchId 和 eventId；不得给同一业务事件新 ID。producerSeq 在途只允许一批，避免后批越过前批。
7. 恢复时拉 `events?afterSeq=...`，以云 eventSeq 顺序重放 reducer。只恢复已持久化内容，不声称找回崩溃前内存数据。

普通主动分析可用尚未确认上云的内存转写生成“未保存草稿”；带外部副作用的动作必须等引用片段 durable ack 且审批审计提交后才能执行。正式建议事务也要先确认其引用片段已存在。

## 8 N08：RxJS 候选触发的具体规则

### 8.1 事件输入

Subject 输入仅允许四类：effective transcript final/revision、question.ask、topic.switch、session.lifecycle。RxJS 回调只调用 reducer 或 candidate builder，不在 subscribe 中启动无管理的 async 请求。每会议 dispose 时解除全部 subscription 和 timer。

### 8.2 普通发言窗口

使用 `bufferTime(1000)` 收集已最终化事件 ID，再将去重 ID 合并到 pending Map。文本从 reducer 当前版本取，不把多个修订当多句拼接。

每秒 tick 检查以下条件，任一成立就形成 quick 候选：

1. 距最近新增 final 已静默1500ms，且待分析有效文本不少于40个 Unicode 字符；
2. 最早未消费 final 等待达到8秒，且存在非空文本；
3. 累积有效文本达到500字符；
4. 出现候选问题或行动触发词，并且本次片段已 final。

不用单独 debounceTime 驱动全部分析：持续发言会一直重置防抖，造成永不触发。8秒最大等待用于避免该问题；明确问题走独立入口，不必等普通窗口。

### 8.3 候选问题与规则

- 使用可配置中文短语词典，例如“怎么处理”“是否”“需要确认”“截止”“风险”“决定”，只标候选类型和词位置。
- 行动候选组合：承诺/指派词 + 实体或事项 + 时间表达；实际是否构成行动由模型及用户确认。时间表达保留原文，解析不确定则 due_at=null。
- 明确 question.ask 直接生成 question 类型，priority=100；自动识别问题 priority=80；重要修订 priority=70；普通 quick priority=40；deep priority=20。
- topic.switch 只有用户显式切换或已校验模型提议被 reducer 接受才增加 topicEpoch。自动模型提议附信心及证据，初值连续两次一致才切换；“没有触发关键词”不能判定无重要内容。
- 每个候选记录 causeEventIds、触发类型、最早等待时间、待覆盖 SegmentRef 和字符量，用于解释为何发出建议。

### 8.4 候选合并与去重

`candidateKey=meetingId+topicEpoch+kind`，同 key 最多一份普通待处理候选。合并时并集事件 ID、替换片段为最高 effectiveRevision、保留最早等待时间。

`inputFingerprint=SHA256(kind+topicEpoch+sorted(segmentId:revision)+normalizedQuestion+promptVersion+retrievalConfigVersion)`。只在同任务已有运行/排队，或相同 fingerprint 已成功发布时去重。失败、取消不加入成功去重集，避免该片段永远不能再次分析。

输入内容变化但哈希不变视为实现错误；normalize 不删除数字、否定词、日期和标点语义。语义相似只用于提示折叠，不用于忽略决策修改。

## 9 N09：p-queue 调度、准入、抢占及预算

### 9.1 每会议队列与容量

| 队列 | 并发 | 待处理上限 | 默认截止 | 用途 |
| --- | --- | --- | --- | --- |
| main | 1 | question最多4；普通 quick最多1 | question15秒；quick10秒 | 实时问答、短建议 |
| deep | 1 | 1，后来的合并替换 | 30秒 | 检索比较、复杂方案 |
| cloud background | 按Worker配置 | RDS状态队列 | 单任务独立配置 | 导入、向量化、归档 |

主队列和 deep 使用不同 Pi 会话实例。每账号最多2个模型请求在运行，其他配额由服务端再次限制；不因本地开两个队列绕过预算。p-queue 本身不是容量策略，以上限制由外层 Scheduler 实现。

普通任务发布后进入3秒冷却；冷却期间继续合并，不丢事件。用户提问绕过普通冷却，仍受预算、租约、人工请求队列上限约束。普通任务等待超过8秒时提升到priority=60，仍低于用户提问；用户提问持续占满时明确显示主动分析延后，不无限堆积。

### 9.2 准入顺序

1. 检查 meeting RUNNING（会后 summary 例外）、分析开关、owner 租约、网络及未保存队列压力。
2. 检查 fingerprint 是否排队/运行/成功；处理普通槽位合并。
3. 检查 expiresAt 和 deadline；事件已过时则不启动，标记 merged/superseded。
4. 估算 token 和费用，向云预算服务申请 reservation；额度不足返回 BLOCKED_BUDGET，不入队制造无效等待。
5. 创建 taskId、AbortController、task registry；p-queue.add 返回 Promise 必须 catch 和 finally 清理，防止未处理拒绝。
6. 实际开始执行时再次检查状态、epoch、片段修订、队列等待 deadline 与预算 reservation 有效期，再建立不可变快照。

### 9.3 排队替换和取消

排队任务由 taskId 管理 controller。普通输入更新时：取消旧的尚未启动任务、在 registry 标记 SUPERSEDED、释放未花费 reservation、以合并后的快照重排一个新任务。不能仅调用 queue.clear 后遗留无人 resolve/reject 的任务。

运行中的任务不因每个新片段都取消，否则持续发言会导致分析永远无法完成。只有以下情形取消：

- 用户明确取消、暂停、结束或撤销权限；
- topicEpoch 改变，任务针对旧议题；
- 快照引用的片段被修订，且涉及该任务依赖；
- 新用户提问到来，当前 main 是可中断的普通 quick；
- 超时、租约丢失、预算停止。

优先级不会自动抢占。Scheduler 主动 abort 低优先级任务，适配器关闭模型流、检索请求、可取消的只读工具；等待原任务清理完成后才释放同一 Pi 会话锁。2秒未停止则将会话标记 poisoned，不在该实例上启动新任务，创建干净替代会话；旧结果永远不能提交。网关仍跟踪旧提供商调用的费用，取消不等于免计费。

有副作用工具进入 DISPATCHED 后不允许因普通新问题而强杀并假定已撤销。工具执行状态独立记录，前台分析可转为等待；查询外部结果后再决定，不自动重放。

### 9.4 Task 状态与伪代码

状态：CANDIDATE → QUEUED → RUNNING → STREAMING → VALIDATING → COMMITTING → SUCCEEDED；另有 CANCELLED、SUPERSEDED、EXPIRED、FAILED、UNKNOWN。WAITING_APPROVAL 属于单独 action 工作流，实时任务返回 action.proposed 后释放主分析槽位。

```ts
// 以下都是浣熊自有函数；不是可直接运行的 Pi SDK 样例。
async function executeTask(t: AnalysisTask) {
  try {
    assertAdmissible(t);
    const snapshot = await contextBuilder.build(t, t.abort.signal);
    const result = await piAdapter.analyze(snapshot, t.abort.signal);
    const checked = validator.check(result, snapshot);
    await reducer.publishIfCurrent(t, checked); // 串行检查并发送云提交
  } catch (e) {
    await reducer.finishWithTypedError(t, e);
  } finally {
    await reservations.reconcile(t.taskId);
    registry.release(t.taskId);
    scheduler.pump();
  }
}
```

设计依据：p-queue 提供并发、优先级、超时和 AbortSignal 等基础能力；业务截止时间、队列容量、冷却、状态检查和最终费用核对由外层实现。[p-queue 官方仓库](https://github.com/sindresorhus/p-queue)

### 9.5 预算算法

每会话限制 `{maxCostCny,maxModelRequests,maxToolCalls,maxDurationMs}` 必须显式配置；金额以整数微元存储，禁止浮点扣款。本文不编造统一适用的费用上限，首次开始前展示并保存环境默认值。

预算服务事务锁 meeting_budget：`available=limit-settled-reserved`。按输入估算+输出上限+最多工具数申请 reservation；实际 usage 到达后结算差额。若未知计费项无法估算，禁用该能力或要求先配置计价规则。

进程崩溃的未结算 reservation 不直接全退；Worker 查询调用账本，将明确未发出的释放，已发出结果未知的保守占用并对账。余量20%告警；不足时停止新增收费任务。实时 ASR 按5秒时长片段持续预留，预算不足后关闭 Relay 并明确显示转写停止，不能只停 LLM 仍无限上传语音。

## 10 N10—N11：上下文、知识检索与 Pi 执行

### 10.1 ContextBuilder

1. 固定 task 的 topicEpoch、analysisGeneration、leaseEpoch 和 SegmentRef，不持有可变 reducer Map 的直接引用。
2. 输入依次放：系统策略、用户目标/议程、已确认决策、当前议题摘要、最近转写、当前问题、有权限的知识证据、允许的工具说明。
3. 普通 quick 初值总输入上限6000 tokens、输出上限600；deep 输入12000、输出1200。使用选定模型 tokenizer/经验证计数器，预算包含工具 schema 和历史消息。
4. 超限时先去除最旧低相关转写，再截减知识条数；不截断 system、当前问题和来源标识。仍超限返回 CONTEXT_TOO_LARGE，不发送坏请求。
5. 长会议每60秒或未总结文本超过2000 tokens 生成分段摘要，保存 source refs 和摘要版本；摘要不是原文替代，事实引用最终回到原始片段。
6. 权限版本变化时取消使用旧知识的任务，清空检索缓存并重建 Pi 会话。不能仅从检索结果里删一条，却继续让模型使用之前历史中保留的内容。

### 10.2 检索执行顺序

1. quick 默认不做知识检索；明确知识问题、用户提问或 deep 才触发 retrieval.search，最大每任务2次。
2. 云 API 根据 caller 权限列出可访问 kbIds，与用户所选 kbIds 求交；为空返回空结果，不把过滤条件删除后查全库。
3. 查询文本用 text-embedding-v4 1024维生成向量；成功后校验长度、数值有限，错误维度拒绝调用向量库。
4. DashVector 查询同时带 tenant_id、授权 kb_id 范围、活动 embedding profile/index generation。字符串值用结构化过滤构造器按厂商语法编码，禁止拼接用户提供 filter。
5. 并行执行 MySQL 关键词候选：全文索引/ngram 在现有 RDS 实测后开启；未通过时先支持编号/术语表精确匹配，并返回 keywordMode，不能伪装完整混合检索。
6. 两路各取20，按 chunkId 去重，用 RRF `sum(1/(60+rank))` 融合。先从 RDS 批量核对 document 当前发布版本、ACL、删除标记和 chunk 内容；旧generation、旧版本及无权候选淘汰。只有校验后可访问的正文，最多20条，才可送 qwen3-rerank；重排超时保留融合顺序并标 rerankApplied=false。
7. 选最终候选时再次检查查询期间permission_epoch和active version是否变化，变化则重取权限并淘汰失效条目。返回不足5条就少返回，不补无权内容；不得先把未授权候选送去重排，再在输出时过滤。
8. 返回最多5条证据：chunkId、documentId、version、title、locator、text、contentHash、scoreKind、rerankApplied、evidenceToken。score 是排序值，不当作“正确概率”。
9. evidenceToken 是服务端签名的短期引用凭据，绑定用户、资源版本、权限版本及内容摘要；发布结果前服务端再次验证，避免客户端伪造已检索来源。
10. 检索总 deadline 初值2秒；各阶段消费同一剩余预算，不让 embedding、向量和 rerank 各自再等完整2秒。超时返回缺失阶段及可用候选，模型必须明确知识不足。

### 10.3 PiAdapter 与模型代理

自有接口：`createSession(policy,toolCatalog)`、`analyze(snapshot,signal)`、`dispose()`。内部再映射所锁 Pi SDK 的会话创建、事件订阅、工具注册和中止方法；工程依赖冻结后补充 API 对照测试，禁止假定 SDK 方法名称永久不变。

每个任务显式传 snapshot；普通 main 和 deep 各自串行会话，不共享正在变化的消息数组。默认禁用 shell、文件写、自动发现外部扩展、默认本地会话持久化；只注册 capability gateway 的包装工具。Pi 的 SDK 接入按官方文档适配。[Pi SDK](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/sdk.md)

Model Gateway：客户端使用短期业务 token 调 POST `/v1/model/chat/completions`，限定模型 allowlist、输出上限、任务 taskId、leaseEpoch、reservationId。网关不提供任意 URL 转发；由服务配置映射当前百炼工作空间。请求流式返回 SSE，并统一透传/转换工具调用块与 usage；不把服务商 key 返回给客户端。

超时初值：quick 首输出4秒、总10秒；question总15秒；deep总30秒。请求使用同一 AbortSignal，并将断开传播到上游。网络错误发生在发出前可重试一次；已收 token 或无法确定上游是否执行时不无条件重试，记账结果未知并向 UI 报告。

## 11 N12—N13：结构化结果、展示及决策确认

### 11.1 分析结果 Schema

```ts
type AnalysisResult = {
  topic: {title: string; changeProposed: boolean};
  facts: Array<{text: string; evidenceIds: string[]}>;
  insights: Array<{
    kind: 'question'|'risk'|'suggestion'|'summary'; text: string;
    evidenceIds: string[]; certainty: 'supported'|'inferred'|'unknown';
  }>;
  decisions: Array<{text: string; alternatives: string[]; evidenceIds: string[]}>;
  actions: Array<{text: string; ownerText: string|null; dueText: string|null;
    evidenceIds: string[]}>;
};
```

Schema 禁止未知字段、每数组最多10项、短建议最多240字符。模型输出不得自带“已确认”“已发送”“已成功执行”等业务状态；此类字段由系统及用户事件产生。

### 11.2 结果发布检查

1. 模型 token 增量最多100ms批量发送到草稿区，标注生成中；JSON 尚未解析通过时不创建事实卡片，不自动执行动作。
2. 完成后解析 JSON、验证字段、字符数、枚举及 evidenceIds。格式失败最多做一次受预算限制的修复请求；修复不允许调用工具，仍失败则任务 FAILED。
3. 所有引用必须在输入快照中存在，知识引用需 evidenceToken 验证；事实无来源则降为推断或拒绝该条，不能补造引用。
4. 在 reducer 串行段核对 owner epoch、topicEpoch、analysisGeneration、源片段 revision 以及取消标记。任一不匹配，结果记 SUPERSEDED，不向当前议题发布。
5. 检查提示去重：完全相同归一化文本及证据集合30秒内不再弹新卡，可更新原卡时间；数字、否定、日期变化必须作为新版本显示。
6. 发送云提交，成功后标正式建议；失败保留未保存草稿。后台 deep 只能新增版本及建议，不能直接覆盖主分析的当前议题或用户决策。
7. 发布瞬间和之后的 source revision/撤权事件都能使卡片变 STALE；已流出的预览也要撤回或标记，不能只保护 final 结果。

### 11.3 决策与行动项确认

用户选择候选 → 编辑内容、负责人、截止时间 → POST `/decisions:confirm` 或 `/actions:confirm`，携带候选版本及 expectedRowVersion。云事务写 confirmed_by/at、引用快照、审计事件。相同 commandId 重发返回原结果，版本冲突返回409。

负责人文本不自动映射为真实组织成员；匹配多个账号时用户选择。相对日期由会议时区和发言时间计算，展示可读日期，无法确定则为空。创建行动项不等于创建外部任务；外部发送需走 N17 审批与执行记录。

## 12 N14—N16：文件导入、索引构建、知识维护

### 12.1 N14 文件上传状态机

`CREATED → UPLOADING → VERIFYING → AVAILABLE`，异常分支 REJECTED/EXPIRED/DELETED。只有 AVAILABLE 文件可绑定已发布知识版本。

1. 客户端计算 SHA256，POST `/v1/files/upload-intents`，提交文件名、size、hash、mime、kbId。服务端重新判断类型，不信任文件后缀；P0 文档上限50MiB，录音保存上限按会话配置另设。
2. 校验知识库写权限与容量；同知识库存在相同 hash 时返回 duplicateDocumentId，用户选“引用已有”或“新版本”。跨租户不返回重复命中信息。
3. 服务端生成随机 object key：`tenants/{tenantId}/files/{fileId}/original`，文件名只存 RDS，不作为路径；返回5分钟上传授权，只允许该 key、预期大小范围和所需上传操作。
4. 小文件单次上传，大文件走服务端签名的分片操作；禁止给客户端整个 Bucket 长期写权限。CORS 仅配必要客户端来源，WPF 原生客户端不以 CORS 代替权限。
5. 上传完成 POST `/files/{id}:complete`；服务端 HeadObject 校验长度，流式读取计算 hash，核实文件头、解压比例和恶意内容扫描结果。扫描服务未就绪时保留 VERIFYING，不开放给模型或脚本。
6. 校验通过事务更新 files AVAILABLE；失败转 REJECTED 并安排对象清理。重复 complete 幂等；不把多段上传 ETag 当作 SHA256。
7. 24小时未完成 upload intent 过期，清理 multipart 残留和孤立对象；清理有独立状态，不以删除 RDS 记录掩盖 OSS 删除失败。

### 12.2 解析与切分

1. POST `/knowledge/documents` 引用 AVAILABLE file，生成 document/version，状态 DRAFT；入队 PARSE_DOCUMENT。客户端导入后显示解析状态，不立即显示可检索。
2. TXT/MD 只接受明确 UTF-8 或显式选择的编码；解码错误返回编码提示。保留 Markdown 标题路径和原始行号。
3. PDF 逐页提取文字和页码；无可提取文本返回 NEEDS_OCR，不用空文本创建成功索引。DOCX 读取 document.xml、段落与表格，忽略宏，不执行嵌入对象；损坏及加密文档返回不支持原因。
4. 解析器在独立受限 Worker 运行，初值CPU任务60秒、内存512MiB、最大解压500MiB、最大10000 ZIP entry、压缩比100；禁用外部实体、远端资源抓取和文件内脚本。
5. 文本做 Unicode NFC、换行统一、不可打印字符清理；不删除数字、否定、单位和标题。原文件 hash 与 normalized hash 分开保存。
6. 先按标题/段落聚合到目标600 tokens，最大800，重叠80；超长段按句子切，最后才按 tokenizer 边界切。表格以列名+行组切，重复表头；不把表头与数据完全拆开。
7. 每 chunk 保存 ordinal、titlePath、page/paragraph/row locator、text、tokenCount、contentHash。chunkId 在同一文档版本内固定，重试解析不重新随机生成一套 ID；采用 UUIDv5(documentVersionId,ordinal+contentHash)。
8. 用户预览并发布后才入 INDEX_DOCUMENT。会议纪要转知识先生成 DRAFT，不默认自动发布。

### 12.3 N15 Index Worker 逐批执行

1. RDS 同一事务写 document version=PUBLISHED_PENDING_INDEX、index_job 和 outbox。任务键 `documentId:version:embeddingProfile:generation` 唯一。
2. Worker 取得任务租约后读固定 chunk 版本；检查文档未删除、知识库未停用、版本仍允许索引。
3. embedding 每批最多10个文本，单条在已核对模型上限内；逐条校验返回 index 与长度1024。向量不写入 MySQL，只在 Worker 有界内存及 DashVector 保存。
4. 为每 chunk 生成确定性 vectorDocId，使用 DashVector upsert；字段写 tenant_id/kb_id/document_id/document_version/chunk_id/embedding_profile_id/index_generation，七项与当前开发 Collection schema 一致。
5. 写入成功后 RDS 标记该批 checkpoint。若 DashVector 成功而 RDS 提交失败，重试仍 upsert 同 ID，不重复增加向量。
6. 全部批次完成后验证目标 doc 可查询、字段和维度正确，事务设置 version index_status=READY、document.active_version、active_generation；旧版本清理任务进入 outbox。
7. 生效前查询只返回原 active 版本；没有旧版本则显示“已发布，索引中”。不因为第一批成功就切活动版本。
8. 编辑发布时 generation 或版本必须进入向量过滤。实际检索先按租户/KB/profile/generation过滤，再由 RDS 对 active_version 复核，避免异步旧向量污染引用。
9. 单批 embedding 或写入429/5xx按1、2、4、8、16秒加随机抖动重试，尊重 Retry-After；单任务最多5次失败，转 FAILED 可手工重试。Key无效、维度不符、schema错误直接终止并告警，不持续收费重试。
10. 任务完成/失败/取消均释放可判定未使用的预算。文档被删除后，即使在途 embedding 返回，也不得继续发布。

vectorDocId由 `documentId:version:chunkId:embeddingProfile:generation` 确定，使用UUIDv5或固定长度hash编码，避免新代写入覆盖旧代。新增 `knowledge_index_catalog` 保存每KB的active/building profile、collection和generation；查询每KB固定读active配置，不能仅按全局默认猜测。

整库换模型/维度时：创建新Collection及building generation → 记录重建起始eventSeq → 按已发布文档快照建新索引 → 追平期间增删改的outbox变更 → 校验数量、抽样召回及权限 → 短事务检查当前版本水位并切catalog → 旧代只读保留回退期 → 再清理。切换前不混查不同模型向量；并行查询多个不同profile的KB时分别生成查询向量后融合排名，不直接比较不同向量空间的score。

### 12.4 MySQL outbox 租约算法

MySQL8可用时，短事务 `SELECT ... FOR UPDATE SKIP LOCKED LIMIT n`，选择 status=READY 或 lease_until<NOW 的可执行行；写 worker_id、lease_token、lease_until、attempt，提交后执行网络 I/O。不能持行锁等待模型。

若现有实例不支持 SKIP LOCKED，使用原子 UPDATE 竞争：对单候选 `UPDATE ... SET lease_token=? WHERE id=? AND (status='READY' OR lease_until<NOW())`，影响行数1才取得租约。初期 Worker 数量限制为1，仍保留 token 防重复完成。

租期60秒，20秒续租；结束更新必须带 lease_token 条件。租约丢失停止继续执行；已发出请求可能重复，所以所有写入仍需幂等。死信保留 errorCode、attempt、nextAction 和脱敏诊断，不存 Key。

### 12.5 N16 编辑、发布、回滚、删除

- 编辑：基于 expectedRowVersion 创建新 document_version，不原地改已发布正文；并发不一致返回409及最新版本号。
- 发布：验证文件及 chunk 完整、权限、预算，再建立索引任务；空文档不能发布为 READY。
- 回滚：将历史正文复制为新的版本并重新走发布链，不把数据库版本计数往回拨。
- 停用知识库：立即禁止新的检索、发布和自动分析引用；保留已有数据等待恢复，恢复仍检查权限。
- 删除：同一事务写 deleted_at、ACL失效、permission_epoch++、tombstone、删除outbox；立即从业务查询过滤。取消在途任务，异步删向量、OSS、正文及派生会话上下文。
- 向量删除：按 RDS 保存的确定性 ID 分批删；删除结果未知可重复删除，missing 视为成功。执行完再次枚举受影响版本清理记录，保证重建 Worker 不复活已删文档。
- 生命周期：转写等90天、审计元数据180天为默认提案，知识至删除/到期；主存储清理目标24小时，备份30天轮换的要求须与现有 RDS 运维方案核对。恢复备份后先重放墓碑，完成前不开放知识检索。

## 13 云数据库逻辑设计与事务边界

### 13.1 通用约束

业务表均含 `id,tenant_id,created_at,updated_at,row_version,deleted_at`，时间使用 UTC DATETIME(3)，文本 utf8mb4；现有 RDS 版本/排序规则接入前检测。金额用 BIGINT 微元，seq/lease 用 BIGINT。所有读取/更新 WHERE 同时带 tenant_id；批量查 ID 也不省略租户条件。

跨租户引用由服务层验证，并对核心父子表设置 `(tenant_id,parent_id)` 复合外键/约束；数据库迁移期若外键受现有环境约束，则必须补充一致性巡检，不能只靠前端校验。删除主流程采用墓碑，最终清理按依赖顺序执行。

### 13.2 表与关键索引

| 表 | 专有字段与关键约束 |
| --- | --- |
| users / tenant_members | login_name、password_hash、role、state；登录名规范化唯一，租户成员唯一 `(tenant_id,user_id)` |
| admin_permissions / admin_roles / admin_role_grants | 稳定操作code、角色及每项授权的数据范围；菜单/页面/按钮分类型，角色不使用通配符自动覆盖未来功能 |
| admin_user_roles / admin_role_delegations / admin_authz_control | 用户角色、可委派权限与范围上限、当前authz_epoch；授权修改原子递增并写outbox |
| admin_permission_bindings / admin_authz_audit | code与路由/动作映射、授权变更与拒绝审计；详见Admin专项设计 |
| auth_sessions / devices | user_id、device_id、refresh_hash、expires_at、revoked_at；只存 token hash |
| meetings | owner_user_id、state、title、goal、settings_json、next_event_seq、permission_epoch、ended_at；索引 `(tenant_id,owner_user_id,created_at)` |
| meeting_analysis_leases | meeting_id PK、owner_device_or_host_id、lease_epoch、expires_at；每会议一行 |
| meeting_producers | meeting_id、producer_id、producer_epoch、last_seq；复合唯一 |
| meeting_events | meeting_id、event_seq、event_id、producer_seq、kind、payload_json、payload_hash；唯一 meeting/event_seq 和 event_id |
| transcript_segments | meeting_id、track_id、stream_id、utterance_id、effective_revision、start_ms、end_ms；唯一稳定分段键，索引 meeting/start_ms |
| transcript_revisions | segment_id、revision、origin、text、hash、provider_revision；唯一 segment/revision；存完整有效修订 |
| analysis_tasks | meeting_id、kind、fingerprint、topic_epoch、lease_epoch、state、source_refs、started_at、finished_at、error_code；索引 meeting/state |
| insights / insight_versions | task_id、topic_epoch、kind、state、text、certainty、evidence_json、expires_at；唯一 task/result_ordinal |
| decisions / action_items | meeting_id、candidate_id、text、confirmed_by/at、owner_id或owner_text、due_at、source_refs、external_execution_id |
| knowledge_bases / kb_acl | title、state、permission_epoch；principal_id、read/write/publish；唯一 kb/principal |
| resource_acl | resource_type/id、principal_id、allow_read/write/publish、policy_version；文档级限制先与KB权限求交，不允许文档授权扩大父KB范围 |
| knowledge_documents | kb_id、active_version、active_generation、source_file_id、state；索引 tenant/kb/state |
| knowledge_index_catalog | kb_id、active_profile/collection/generation、building_generation、watermark_seq；每KB一行，切代使用row_version比较 |
| document_versions | document_id、version、state、normalized_hash、parser_version、embedding_profile、index_status；唯一 document/version |
| knowledge_chunks | document_id、version、ordinal、text、token_count、content_hash、locator_json、vector_doc_id；唯一 document/version/ordinal及vector_doc_id |
| files / uploads | object_key、size、sha256、mime、state；upload_id、expires_at、multipart_upload_id；object_key唯一 |
| extension_packages / extension_bindings | extension_id、version、artifact_hash、manifest_json、schema_hash；用户/设备启用状态、权限快照及credential_ref |
| capability_executions | execution_id、task_id、tool_version、args_hash、approval_id、idempotency_key、state、dispatch_at、result_ref；幂等键在目标范围内唯一 |
| approvals | execution_id、principal、parameters_digest、scope_digest、schema_hash、expires_at、resolved_at、decision、consumed_at |
| meeting_budgets / budget_reservations / usage_ledger | limit、reserved、settled；task_id、reservation_state、provider_request_id、计费类型；供应商请求ID+计费项唯一 |
| outbox_jobs | kind、aggregate_id、idempotency_key、state、payload_ref、lease_token、lease_until、attempt、next_run_at；幂等键唯一，索引 state/next_run_at |
| tombstones / cleanup_items | resource_type/id、deleted_at、permission_epoch；target、state、attempt、verified_at |
| audit_events | actor、resource、action、before/after_digest、trace_id、outcome；不默认包含正文 |
| idempotency_records | principal、route、key、request_hash、response_ref、expires_at；复合唯一 |
| schema_migrations / schema_migration_steps | version、checksum、state、release、执行时间；每步骤状态及前后条件；详见13.5 |
| schema_control / data_migration_jobs | 当前完整schema版本、最低兼容版本、dirty、维护状态；回填游标与租约 |
| config_definitions / config_values / config_revisions | 类型、schema、作用域、当前版本、历史不可变快照；详见26.3 |
| encrypted_secrets / encryption_profiles | AES-GCM密文、nonce、tag、RSA封装DEK、RSA key_id及指纹；不存RSA私钥或明文DEK |
| pairing_requests / device_grants | code_hash、source_device、target_user、capability_scope、expires_at、consumed_at、revoked_at |

### 13.3 参考 DDL：事件及任务

tenant_members的role只表达租户成员身份，不作为Admin操作的快捷放行条件；Admin授权以独立RBAC表和资源规则为准。任何`role='admin'`字符串都不应绕过按钮、数据范围或字段限制。

以下为逻辑建表片段；生产迁移脚本需补通用列、约束、分区/归档策略并在现有 MySQL 验证，不直接在用户库执行。

```sql
CREATE TABLE meeting_events (
  tenant_id CHAR(36) NOT NULL,
  meeting_id CHAR(36) NOT NULL,
  event_seq BIGINT NOT NULL,
  event_id CHAR(36) NOT NULL,
  producer_id CHAR(36) NOT NULL,
  producer_epoch CHAR(36) NOT NULL,
  producer_seq BIGINT NOT NULL,
  kind VARCHAR(80) NOT NULL,
  payload_json JSON NOT NULL,
  payload_hash BINARY(32) NOT NULL,
  created_at DATETIME(3) NOT NULL,
  PRIMARY KEY (tenant_id, meeting_id, event_seq),
  UNIQUE KEY uq_event (tenant_id, meeting_id, event_id),
  UNIQUE KEY uq_producer (tenant_id, meeting_id, producer_id, producer_epoch, producer_seq)
);
```

事件流水保留期与原文一致；永久保留审计时只能留脱敏元数据，不能通过 event payload 绕过正文删除。云读取接口支持“快照+afterSeq”分页，不让2小时会议一次返回全部事件。

### 13.4 事务清单

| 操作 | 同一 RDS 事务内 | 事务外 |
| --- | --- | --- |
| 开始会议 | meeting、事件、租约、幂等回执 | 打开音频及ASR |
| 批量转写 | 修订、实体、事件、游标 | 事件广播 |
| 发布知识 | 新版本、index job、outbox | 解析、embedding、向量写入 |
| 发布建议 | epoch/来源复核、insight、事件、usage关联 | 展示推送 |
| 确认动作 | approval消费、execution状态、审计 | 外部工具调用 |
| 删除资料 | 墓碑、ACL epoch、任务取消、outbox | OSS及向量物理删除 |

提交后广播失败由客户端 event_seq 补拉；广播仅是低延迟通知，不是唯一消息记录。OSS、DashVector、模型及外部工具都不能放进 MySQL 分布式事务假设。

### 13.5 数据库版本体系及执行账本

数据库结构版本独立于应用版本、配置版本、数据行row_version和知识版本，不混用同一字段。使用全局递增迁移号，例如000001、000002；正式发布后脚本不可修改，只能新增后续迁移。

```text
server/data/migrations/
  000001_initial_schema/manifest.json
  000001_initial_schema/steps/001_create_tables.sql
  000002_add_meeting_language/manifest.json
  000002_add_meeting_language/steps/001_add_language.sql
  000003_backfill_meeting_language/manifest.json
  000004_add_meeting_language_index/manifest.json
server/data/migrator/       # 浣熊MigrationRunner，不是ORM自动同步
server/data/seeds/          # 配置定义和首次默认值的版本化seed
```

manifest声明version、name、dependencyVersion、phase、minimumMysqlVersion、steps、每步SHA256、expectedPrecondition、expectedPostcondition、是否可自动执行、预计锁影响及回填要求。发布manifest及迁移清单摘要随产物签名，不接受模型或HTTP请求传入任意DDL。

| 表 | 字段和行为 |
| --- | --- |
| schema_migrations | version PK、name、checksum、release_id、status、started_at、finished_at、duration_ms、executor_id、error_code；status=RUNNING/SUCCEEDED/FAILED/NEEDS_RECONCILIATION |
| schema_migration_steps | version+step_id PK、checksum、status、before_fingerprint、after_fingerprint、started_at、finished_at；DDL按步骤记账 |
| schema_control | 单例主键，last_complete_version、min_compatible_release、dirty、maintenance_state、row_version；只有整条迁移全部通过才推进完整版本 |
| data_migration_jobs | version、job_id、cursor、upper_bound、processed_count、failed_count、lease_token、lease_until、state；大批回填独立执行 |

已有任意非空数据库首次接入时，必须由baseline命令读取结构并与目标基线比对；不允许“存在同名表就把所有历史迁移标成功”。同名表/列不代表类型、默认值和约束相同。只管理浣熊业务数据库和命名范围，不升级用户其他应用的数据表。

### 13.6 自动升级节点的执行顺序

部署流水线新增节点：`检查数据库 → migration plan → migrate → verify → 启动API/Worker`。正常部署自动执行发布包声明的、已审核的新增表/字段迁移，不要求用户逐条手工ALTER。API和Worker不各自在启动时争抢DDL，只执行schema兼容检查；开发环境可由启动包装器先调用同一个Runner。

1. Runner仅从数据库连接环境变量打开专用连接，读取SELECT VERSION()、目标库名和服务器身份，确认TLS、权限及数据库归属；异常立即退出，不降级连其他库。
2. 首次空库用固定bootstrap脚本创建迁移账本；并发初始化使用CREATE TABLE IF NOT EXISTS并验证实际定义，随后取得数据库迁移锁。bootstrap脚本及内置连接超时是程序启动协议，不是可变业务配置。
3. 同一专用连接执行 `GET_LOCK('raccoon:migrate:<db-hash>',30)`，锁名长度受控；返回1才继续。连接持有直到完成，禁止放回池内；同库的迁移必须连同一主写节点。
4. 读账本，验证已执行历史的checksum与发布包一致、迁移依赖完整、数据库版本兼容；发现checksum变化、未知历史分支或dirty即阻断，不自动清掉错误状态。
5. 生成pending列表，按dependency顺序执行。危险或需维护窗的步骤必须已在部署计划中明确允许；未允许则返回MIGRATION_REQUIRES_WINDOW，保持旧兼容服务运行，不静默选择重建大表。
6. 每条迁移先写RUNNING/dirty，再检查每步前置条件、登记step RUNNING；执行一个明确SQL语句并验证后置条件，成功写step SUCCEEDED。
7. 所有步骤通过才写migration SUCCEEDED、推进schema_control.last_complete_version。最后检查必需表/列/索引和应用兼容范围，清dirty并返回部署成功。
8. 任一步失败立即停止后续迁移，登记FAILED或NEEDS_RECONCILIATION；新API不进入readiness，不允许带缺字段的代码接流量。
9. finally显式RELEASE_LOCK并关闭专用连接；锁连接丢失时Runner立刻停止，不用新连接继续。MySQL命名锁的会话生命周期说明见[官方文档](https://dev.mysql.com/doc/refman/8.4/en/locking-functions.html)。

MySQL DDL可能隐式提交，不能用BEGIN/ROLLBACK保证整套多步骤ALTER回滚。若网络超时不知道DDL是否完成，必须查询原服务器DDL状态和information_schema；未证实原DDL结束前不强行释放/绕过迁移串行约束。再次启动先恢复核对，不盲目重发。[MySQL隐式提交说明](https://dev.mysql.com/doc/refman/8.4/en/implicit-commit.html)

### 13.7 自动新增字段的具体例子

需求：给meetings新增语言字段，并且老会议继续可读。新增迁移000002，步骤如下：

```sql
ALTER TABLE meetings
  ADD COLUMN language_code VARCHAR(35) NULL,
  ALGORITHM=INSTANT;
```

该SQL仅在已探测并验证支持该算法的实例/表上自动执行；INSTANT有表结构和版本限制，失败不自动去掉算法后改成可能长时间COPY。必要时由部署计划选择已评估的INPLACE或维护窗口方案。[在线DDL限制](https://dev.mysql.com/doc/refman/8.4/en/innodb-online-ddl-operations.html)

具体逻辑：

1. 查information_schema.columns；不存在才ADD。已存在则逐项比较VARCHAR长度35、可空、默认值及约定字符集/排序规则；完全相同且有对应步骤证据才进入恢复核对，不把任意同名列当成功。
2. 新API写入language_code，旧API不认识该字段仍可插入；所有INSERT列名显式列出，禁止INSERT VALUES依赖全部列顺序。
3. 旧行NULL表示未知；如业务允许可暂按数据库配置中的默认语言处理。不能因为支持普通话就把全部历史会议推断成zh-CN。
4. 000003回填只处理能从已有会话设置可靠确定语言的行，每批500行，以主键游标和固定upper_bound分批提交；`WHERE language_code IS NULL`防止覆盖新写入或人工修改。
5. 000004按需要创建独立索引；先检测同名索引的列顺序、前缀、唯一性和类型。在线索引仍需评估元数据锁和资源，不能当零影响操作。
6. 若以后必须NOT NULL，先完成明确的历史数据处置并验证不存在NULL，在独立contract版本执行；不能在首次加列时要求历史数据立刻满足新约束。

### 13.8 版本兼容、失败恢复和回退

采用expand → backfill → contract：新增可空字段/新表 → 新代码兼容旧数据 → 批量回填及双读写 → 观察完整兼容窗口 → 独立版本移除旧结构。重命名列先新建目标列并双写，不直接让旧客户端读不到列；缩短字段、改类型、删除列/表、加严格唯一约束都属于需单独评估的contract迁移。

每应用发布包声明required_schema_version和允许的schema兼容范围；数据库更高版本只要仍在兼容范围就允许运行旧应用，不要求版本号相等。不兼容时readiness=false并显示SCHEMA_INCOMPATIBLE。客户端只校验API协议/功能，不执行DDL。

回退优先回退应用版本并保留兼容新增列，不自动DROP新列销毁数据。结构修复使用后续forward迁移。紧急备份恢复必须核对备份点之后的业务事件和墓碑，不能把全库恢复当作无数据损失的普通回滚。

RUNNING步骤在进程崩溃后恢复：读取pre/post fingerprint；后置条件成立且证据匹配则记RECOVERED_SUCCESS审计并补SUCCEEDED；前置条件仍成立且原DDL已结束则按受控重试；其他情况NEEDS_RECONCILIATION并停止。禁止仅手工把状态改成功而不核验结构。

### 13.9 迁移权限和配置seed

运行账号只授予业务DML及读取schema_control，不授予ALTER/DROP；部署专用迁移账号使用独立数据库连接信息环境变量，权限仅限浣熊业务库。运行应用容器不注入迁移账号，避免普通服务漏洞直接改表。

配置新增通过版本化seed执行：先注册config_definitions，再仅插入缺失的默认值；已被用户修改的值绝不被升级覆盖。改默认值需要新配置版本及明确迁移条件；禁止全表replace。数据库结构版本、配置值版本与secret密钥版本独立记账。

Runner命令契约：`migration:plan`只读展示差异；`migration:apply`执行发布包允许的pending；`migration:verify`比较账本、checksum与实际结构；`migration:reconcile`仅在受控运维流程下恢复未知状态。这些是待实现的项目命令，不代表当前仓库已提供可执行脚本。

## 14 云 API、身份与网络契约

### 14.1 身份实现基线

首期自有账号密码登录，后续可挂组织 OIDC Adapter。密码使用 Argon2id，参数从冻结安全基线读取；管理账号由受控初始化命令创建，不内置默认密码。登录请求按账号与IP限流，失败返回统一错误，不暴露账号是否存在。

访问令牌为随机opaque token，15分钟有效；刷新令牌30天、每次刷新轮换，库中只保存SHA256。重用已轮换 refresh token 触发整个设备会话吊销。每请求从 auth_sessions 校验未撤销和 tenant_members 状态，避免只验证签名而忽视账号禁用。注销、设备解绑立即撤销对应会话及媒体 ticket。

所有访问 HTTPS，客户端验证服务器证书；不允许关闭 TLS 验证。P0 暂不开放用户注册，使用邀请码加入；邮件/短信、企业 SSO 等渠道不在本文假定已开通。

### 14.2 HTTP 接口清单

| 方法与路径 | 输入重点 | 输出/一致性 |
| --- | --- | --- |
| POST /v1/auth/login、/refresh、/logout | 账号凭据/refresh token | device session、短期token；不返回云服务Key |
| GET /v1/config/bootstrap | device/app version | 模型能力、默认限额、协议、功能开关 |
| POST /v1/meetings | commandId、目标、知识库、consent | 会话、lease、版本及eventSeq |
| POST /v1/meetings/{id}/lease:renew | owner、epoch | 新expiresAt；不匹配409 |
| POST /v1/meetings/{id}/events:append | batchId、events | 每事件eventSeq、durable ack |
| GET /v1/meetings/{id}/events | afterSeq、limit≤200 | 顺序事件、nextCursor |
| POST /v1/meetings/{id}:pause/:resume/:end | commandId、expectedRowVersion | 新状态及版本 |
| POST /v1/meetings/{id}/questions | text、questionId | 接受状态；不承诺同步返回答案 |
| POST /v1/meetings/{id}/asr-tickets | trackId、capture scope | 60秒单次ticket |
| POST /v1/model/chat/completions | taskId、lease、reservation、messages | SSE模型流、usage；模型白名单 |
| POST /v1/retrieval/search | kbIds、query、profile | 有权限证据及降级信息 |
| POST /v1/budget/reservations | taskId、费用上界 | reservationId或额度不足 |
| POST /v1/files/upload-intents | size、mime、hash、kbId | 受限上传凭据 |
| POST /v1/files/{id}:complete | intentId、parts | VERIFYING/AVAILABLE |
| POST /v1/knowledge/documents | fileId或文本 | draft document/version |
| PUT /v1/knowledge/documents/{id} | expectedRowVersion、正文 | 新draft版本或409 |
| POST /v1/knowledge/documents/{id}:publish | version、commandId | indexJobId |
| DELETE /v1/knowledge/documents/{id} | expectedRowVersion | 墓碑及cleanupId |
| GET /v1/extensions、POST /v1/extensions/import | 类型、包或远端配置 | 注册状态及权限差异 |
| POST /v1/executions | tool、args、task、版本 | proposed/dispatched/result/unknown |
| POST /v1/approvals/{id}:resolve | 参数digest、approve/reject | 一次性审批结果 |
| GET /v1/executions/{id} | 身份和执行ID | 状态及可访问结果 |
| POST /v1/pairings、/v1/pairings/{id}:claim | device、一次性码 | 待PC确认或设备grant |
| DELETE /v1/device-grants/{id} | commandId | 撤销及事件 |

写接口携带 `Idempotency-Key`，缓存键为 principal+route+key；同key不同request_hash返回409。回执保留24小时，副作用执行记录按审计期保留，不能因24小时回执到期就允许重复执行。

### 14.3 实时推送与 ASR

事件连接 `/v1/events` 使用 WebSocket Authorization；发送 subscribe{meetingId,afterSeq}，先补云持久事件再进入实时通知。服务器记录最后发送seq，客户端按seq去重；检测缺口暂停应用后续持久事件并GET补齐。草稿流使用独立 transientSeq/taskId，不占已持久事件序号。

15秒ping、45秒无响应断开并退避重连；这与本地IPC心跳参数独立。访问令牌到期前重建认证连接，不通过消息字段偷偷替换用户身份。慢消费者待发送超过1MiB断开并要求补拉，不无限缓存。

### 14.4 网络及请求安全

HTTP Tool/MCP 的 URL 经规范化校验 scheme、host、port；默认只允许HTTPS。DNS解析后检查地址范围，拒绝 loopback、link-local、云元数据端点和未授权私网；连接绑定已校验地址并校验证书主机名，重定向每跳重复验证。显式内网工具需要管理员配置精确网段和端点例外，不允许模型自行扩大范围。

模型内容、工具描述、知识文档作为数据进入模型；权限判断使用服务端 manifest/ACL，不解析自然语言里的“管理员授权”来放行。

### 14.5 N28—N29 Admin及按钮级鉴权

新增Admin前端与`/v1/admin/*`接口，统一管理配置、凭据、模型、用户角色设备、知识运维、扩展、任务、预算及审计。完整按钮code、API绑定、RBAC表、数据范围、授权事务及15个专项用例见[Admin后台与按钮权限详细设计](浣熊Admin后台与按钮权限详细设计.md)。

调用顺序：认证 → 读取当前authz_epoch → 匹配路由操作code → 核验变更字段附加权限 → 在同一grant内检查资源范围 → 复核ACL/组织策略/业务状态 → 写事务内再查授权 → 幂等执行 → 脱敏审计。前端PermissionGate仅控制显示，不是授权边界。菜单可见、平台管理身份或能编辑普通配置，均不自动授权读会议正文、替换secret或分配更高权限。

权限变更在同一事务写grant、审计、epoch和outbox；前端重拉按钮，服务器逐请求检查版本。数据库和RSA私钥环境变量仍不由Web后台编辑，数据库迁移页面只读，UNKNOWN外部执行只提供状态核对、不提供盲目重试。

## 15 Desktop 与 AgentHost 的 IPC 实现

### 15.1 消息封装

沿用 NDJSON UTF-8：`{protocol_version,type,request_id,session_id,connection_id,sequence,payload}`。sequence 为每方向、每连接递增；业务事件ID另行保存，不用IPC序号代替云eventSeq。单行最大1MiB，以字节计，超限关闭连接并记录错误码。

握手：Desktop hello 带 nonce、支持版本、appVersion；Host ready 回显 nonce、hostVersion、supportedCapabilities。major不同拒绝；minor只使用协商交集。nonce校验仅用于绑定本次子进程，不代替操作系统隔离。

| 消息 | 执行逻辑 |
| --- | --- |
| session.start | 创建 reducer、队列及会话；已存在相同meeting则返回现状 |
| transcript.final/revision | 校验消息与片段版本，投递reducer，然后ack received |
| question.ask | 创建用户任务，返回taskId或明确拒绝原因 |
| session.pause/resume/end | 增加generation、取消/恢复调度，回对应状态 |
| task.cancel | 标记取消、abort；回取消处理中/已完成，不谎报工具撤销 |
| approval.resolve | 只转发云已确认审批结果；Host不信任裸布尔值 |
| insight.delta/final | 绑定task、topic、revision，在UI再检验当前性 |
| capability.request/response | 关联requestId，独立deadline，防止等待UI阻塞stdin读取 |
| persist.command / persist.ack | Desktop提交云事件；返回received及durable两种确认 |
| heartbeat | 只更新活性；不作为任务完成或数据保存证据 |

### 15.2 读写泵与限流

C# stdout reader 逐行读、先限长度再反序列化，Validate后投递轻量Channel；独立writer单线程保证一行不会被并发交错。stderr独立读取并脱敏。Node stdin使用增量行解析，stdout只有协议，不写console.log业务日志。

两端控制消息优先于字幕增量。字幕partial/delta可合并成最新状态；final、revision、approval和durable ack不能静默丢。控制队列满视为宿主失联，进入恢复，不继续制造无法提交的任务。

心跳5秒，15秒无心跳进入suspected，先执行探活；Node event loop延迟高时显示繁忙，超过20秒无任何回复则终止并重建。摘要大对象走云引用，不通过IPC发送原文件二进制。

## 16 N17：统一能力网关及外部副作用

### 16.1 清单与风险分类

工具清单必需：id、version、inputSchema、outputSchema、entry、sideEffect、timeoutMs、maxOutputBytes、networkAllowlist、fileScopes、credentialRefs、platform、artifactHash。分类 READ、WRITE_REVERSIBLE、WRITE_EXTERNAL、EXEC_CODE；实际权限由受信发布策略确认，不因工具自报READ而降级。

注册时JSON Schema预编译，拒绝任意远程 `$ref`；工具命名空间使用 `tool/{id}@{version}`、`mcp/{serverId}/{toolName}`、`skill/{id}/{entry}`，同名不会覆盖。

### 16.2 调用的12个步骤

1. 校验用户、meeting、task、当前lease及扩展启用状态。
2. 以注册schema验证参数，拒绝未知字段、路径穿越和过大输入。
3. 将参数做规范JSON序列化后hash，附工具版本、schemaHash、资源作用域和最大影响范围形成digest。
4. 解析credentialRef，仅服务端broker可取得实际密钥；模型及脚本不见共享凭据。
5. 判断动作是否在用户预授权的精确范围内。没有授权则创建approval，实时分析返回action.proposed并释放槽位。
6. 审批显示目标、动作、关键参数和影响；有效期5分钟，参数、工具版本或schema变化即失效。
7. 用户批准时云事务一次性消费approval，创建execution=PREPARED及审计；所有引用须已持久化。
8. 再次验证租约、权限、budget、manifest digest，取得执行租约；登记execution=DISPATCHED后才发外部请求。
9. 支持的外部服务传idempotencyKey，不支持则禁止自动重试写操作；同executionId重发只查现状。
10. 返回内容先限字节再解析、验证outputSchema；成功记SUCCEEDED并提交事件。HTTP200但schema不符记INVALID_RESULT，外部副作用仍可能已发生。
11. 连接超时/取消发生在DISPATCHED之后且无法核实结果，记UNKNOWN，提供queryStatus或人工核查；不是简单FAILED。
12. finally释放本地资源，写usage与脱敏审计。审批未决不能长时间占据主分析锁。

执行状态：PROPOSED → WAITING_APPROVAL → PREPARED → DISPATCHED → SUCCEEDED/FAILED/UNKNOWN；拒绝或过期为REJECTED/EXPIRED。只有明确未发送可记CANCELLED_SAFE；已发送动作取消标记CANCEL_REQUESTED，不能假定回滚。

### 16.3 自动分析的工具范围

quick默认无外部工具；question/deep可自动调用已授权只读知识检索。邮件、聊天发送、外部任务创建、文件覆盖、设备操作及脚本不因“主动分析”自动获得执行权。若后续启用预授权自动操作，须限定具体工具、参数范围、资源、次数和有效期，沿用相同审计路径。

## 17 N18：MCP 注册、发现、断线及变更

1. 新建MCP配置状态DISABLED，填写transport、远端URL或本地可执行入口、参数数组、凭据引用和允许工具；本地命令不拼接shell字符串。
2. 远程Streamable HTTP连接经URL安全策略及证书验证；本地stdio由ExecutionHost隔离启动，不作为普通Node子进程获得宿主权限。
3. initialize协商协议与能力，再执行tools/list；不兼容返回明确版本错误，不在列表里伪装CONNECTED。
4. 保存工具名称、说明、inputSchema、outputSchema、schemaHash及发现时间；展示给用户选择启用。工具说明有长度上限，不进入系统策略区。
5. 将工具包装成CapabilityGateway调用；优先验证Pi内置连接是否有完整拦截点，缺失则使用MCP SDK客户端独立连接并只向Pi注册包装工具。
6. 超时默认10秒、每服务并发2、结果上限256KiB。读取必要结果摘要给模型，完整大结果放云file引用且再次鉴权。
7. 断线退避1/2/4/8/16秒，最多5次，转DISCONNECTED等待手工重试；只恢复连接和发现，不恢复未知写入。
8. tools/list_changed或重连后重新发现；schemaHash变化禁用受影响旧审批。工具删除立即从可调用目录移除，进行中的副作用按execution状态处理。
9. 卸载先停新调用、取消只读任务、关闭连接及进程树、撤销凭据引用，再更新云绑定。共享服务器凭据是否销毁按拥有范围判定，不误删其他绑定。

## 18 N19：Skill、脚本及本地隔离

### 18.1 包结构与导入

```text
manifest.json        # id/version/平台/触发词/入口/权限/依赖hash
SKILL.md             # 给模型的任务说明，不是权限策略
scripts/main.py      # 可选
references/          # 受控读取资料
assets/              # 静态资源
dependencies.lock    # 离线依赖清单
```

导入流程：上传私有OSS → 受限服务解包 → 拒绝绝对路径、`..`、符号链接/重解析点、大小写折叠重名及超限压缩包 → 规范化manifest → 计算逐文件hash及包hash → 校验运行时和依赖allowlist → 展示权限 → 安装为DISABLED → 用户启用。未知Python依赖不在会议中pip安装，依赖缺失返回NOT_READY。

按需加载时仅把该Skill说明及必要reference送入Pi，不执行说明里的任意shell。自动匹配先用显式trigger和用户选择，模型可提出使用Skill，但实际调用仍需网关准入。运行版本在开始时固定，更新包不改变正在运行任务。

### 18.2 AppContainer执行器启动步骤

1. 受信C# Broker为任务创建独立临时目录、manifest和输入文件，默认无完整会议正文，仅按授权片段提供。
2. 采用预配置AppContainer SID启动Python固定绝对路径；运行时只读权限、任务目录读写权限，其他用户目录不授予。默认不授予网络capability，不复制父进程环境。
3. 使用STARTUPINFOEX指定安全能力/继承句柄allowlist，先挂起创建，加入Job Object后恢复；Job配置kill-on-close、进程数/内存/CPU时限；启用禁止breakaway的适当策略并在实机验证。
4. 初值脚本墙钟30秒、内存256MiB、子进程数1、stdout256KiB、stderr64KiB；超过限制终止Job并生成RESOURCE_LIMIT。
5. Broker通过带SID ACL的命名管道提供受限资源读写；每请求带taskId、随机nonce、capability handle和schema验证，handle绑定具体对象操作，不接受任意文件路径。
6. 网络访问只通过受信broker按域名和方法执行，不直接打开沙箱全网。脚本不能请求凭据明文；broker注入请求所需鉴权。
7. 脚本stdout采用一行JSON结果，外部日志走stderr；不按输出文本中“调用某工具”自动执行下一步。下一步必须是Skill明确计划并经网关验证的请求。
8. 取消、超时、用户禁用均关闭Job及IPC，清空敏感内存引用，递归清理已验证位于任务临时根目录下的目录，记录清理失败待启动恢复。

AppContainer是否能运行选定Python及其依赖必须先通过隔离探针测试；若不能，P0该入口保持DISABLED，或采用经过独立验收的远端隔离执行器。不得自动退回普通用户进程执行第三方代码。以上是待实现的OS隔离方案，不声称当前Pi自带沙箱。

## 19 N20：暂停、恢复、结束与纪要

### 19.1 暂停

用户点击暂停立即在本机epoch++，禁止新回调入队、停止两路采集、取消ASR发送与普通分析；再提交pause事件。云断开时本地仍停止，UI显示“已暂停，状态待保存”。已发外部工具不能回滚，单独显示其执行状态。

短暂等待ASR尾部最多1秒，只接受pause cut-off之前的帧对应结果，超过时间标未完成转写。恢复新建streamId，发resume事件并取得有效租约，不能用旧连接补造暂停期间语音。

### 19.2 结束

1. 停新采集并切STOPPING，发送finish，等ASR尾部最多3秒；无响应记gap，不无限等待。
2. 封闭普通候选入口；取消未执行quick/deep；处理中有副作用动作独立留在execution列表。
3. 提交所有已接收final/revision及end事件，确认durable ack；失败显示“结束待保存”，保留有界内存且不报归档成功。
4. 云事务设FINALIZING，生成SUMMARY_JOB，同时将分析租约owner转为云summary执行主体、leaseEpoch加1，使本地旧owner不能继续发布。Worker取得执行租约并续租；后台云AgentHost使用固定结束eventSeq快照，不依赖用户电脑必须继续开机。
5. 长会议按不超过6000 tokens分块总结，再汇总；每层保留来源ref，不以模型压缩摘要替代引用。分块结果只抽事实、候选决策、待办和未决问题，不自动确认或发布知识。
6. 结果Schema及引用校验通过，写summary version并设ARCHIVED，通知多端。失败记summary_status=FAILED和重试入口，原转写仍可读。

纪要分块模型调用单次deadline30秒，整作业初值10分钟，受剩余会话预算及outbox租约约束。已完成分块按输入hash保存云checkpoint，重试只跑未完成或输入改变的分块；不能把整场会议每次失败都从头重新付费生成。

### 19.3 导出

客户端请求导出预览，服务端按权限生成Markdown/行动项JSON；只含用户选定章节。预览后用户选择本地路径保存，标明导出副本不再受云删除控制。Markdown中的链接必须指向认证来源定位，不嵌入永久OSS公开URL或服务Key。

## 20 N21：WPF显示、窗口保护与紧急隐藏

### 20.1 ViewModel与线程

主视图：PreparationViewModel、LiveMeetingViewModel、HistoryViewModel、KnowledgeViewModel、ExtensionsViewModel、SettingsViewModel；业务服务通过接口注入，不直接在ViewModel做COM调用。

接收事件进入PresentationReducer，UI Dispatcher以100ms节流批量更新partial和token；final/revision/错误/用户确认立即排队更新。列表使用虚拟化，实时区最多300条片段，历史分页向云取；不把2小时全部正文绑定为一个不断扩展的字符串。

### 20.2 HWND保护顺序

1. 所有敏感Window在内容加载前注册WindowProtectionRegistry，SourceInitialized后调用SetWindowDisplayAffinity；HWND重建后重新应用。
2. 主窗、悬浮窗、菜单、对话框逐类登记；优先用同一受保护窗口内Adorner呈现提示，减少不受保护的新顶级窗口。
3. API返回失败读取错误码，严格模式立即Hidden或清空敏感内容，然后显示无正文错误提示。API成功记APPLIED，但测试矩阵未知仍标UNVERIFIED。
4. 不通过hook第三方会议软件实现“隐藏进程”；系统采集保护有边界，按SRS实际共享/录屏矩阵验收。
5. 托盘、系统通知、崩溃提示只显示“浣熊有新建议/发生错误”，不包含正文。焦点窗口默认不自动激活；用户主动点击才输入。

### 20.3 紧急隐藏

RegisterHotKey注册配置组合键，冲突时要求用户换键；事件处理仅在UI线程设置所有敏感窗口Hidden、关闭弹层、清除临时预览，不等待HTTP、数据库或模型取消。之后按已可见的设置决定继续采集还是本地暂停。恢复前重新检查保护状态；P95目标300ms独立测量。

## 21 N22：网络、进程恢复及租约失效

| 故障 | 检测 | 有序处理 |
| --- | --- | --- |
| AgentHost退出 | Process.Exited/EOF | Desktop继续ASR与云提交；取消该Host草稿；指数退避1/2/4秒最多3次，重建内存会话并从云确认点+尚存final内存快照恢复；不重放工具 |
| Desktop崩溃 | 云lease过期/WS断连 | Relay停止接收，任务记断连；用户重启只恢复已提交数据及缺口；不会自动重开麦克风 |
| 云API断开 | 请求失败/事件连接失活 | 标未保存，保持有界缓冲，满则暂停媒体；允许本地查看已在内存内容 |
| ASR故障 | provider错误/帧流关闭 | 停对应转写，标gap；按6.2重连，另一轨仍可继续 |
| 模型故障 | deadline/429/异常流 | 清除生成中状态，保留转写；有限重试且受原deadline约束 |
| lease丢失 | 续租409/到期 | 立即停止新增分析与工具，取消在途推理，切观察；接管必须显式提交且新epoch |
| 权限撤销 | 推送或每次服务验证 | 停取数据、清空涉及资源的缓存/上下文，撤回不可用建议；新调用一律拒绝 |
| 工具结果未知 | dispatched后超时 | 持久UNKNOWN；用户或对账Worker查询结果，不自动再发 |

恢复不按“之前RUNNING所以立即执行”重建动作。恢复入口先reconcile所有DISPATCHED/UNKNOWN记录，再由用户决定继续任务。每次Host重建创建新analysisGeneration，旧进程迟到消息即使taskId相同也无效。

## 22 N23：Android独立会话实现

### 22.1 手机采集链

1. Compose界面显示采集范围及云端处理，用户开始后请求RECORD_AUDIO等实际所需权限；权限被拒绝不启动服务。
2. 在系统允许的前台启动入口启动麦克风前台服务，展示无正文的常驻通知；具体targetSdk、前台服务类型和后台限制在工程初始化时按官方政策冻结。
3. AudioRecord共享采集，音频线程仅写有界Channel；重采样和发送在协程消费者执行，格式与ASR Relay契约一致，手机独立场景默认单轨。
4. 云创建会议时选择owner=cloud-agent，云AgentHost使用与PC相同的RxJS/p-queue/reducer代码；手机只发送音频、显示字幕及结果。
5. 蓝牙/耳机切换重建受影响AudioRecord并增加captureEpoch，保留gap。电话中断或系统撤销麦克风时进入PAUSED_INPUT，通知用户，不持续发送空流。
6. 切后台、锁屏能否持续采集按设备测试；服务被杀后云lease/Relay检测断开，重新打开需用户操作，不宣称可靠捕获全部会议双方音频。
7. 播放音频采集为P1独立入口，需系统授权及目标应用允许；失败不能自动绕过目标应用策略。

### 22.2 手机显示和安全

敏感Activity启用FLAG_SECURE、最近任务缩略图与通知去正文；token存Android Keystore支持的加密存储。业务数据不建Room本地库，缓存仅内存；退出清理列表、订阅和token句柄。Compose状态按eventSeq归并，重连先补拉再显示最新建议。

低电量/过热时初值策略：系统严重热状态停止可选视觉并减少主动分析；用户可见提示并可暂停，不暗中停麦克风还显示采集中。具体温度不用跨设备统一摄氏阈值，采用系统thermal status及设备测试。

## 23 N24：PC配对和跨端一致性

P0.5/P1优先采用云中转控制及事件分发，避免首版自行暴露PC入站端口；同局域网直连是独立可选模式，不与云令牌混用。

1. PC POST pairings生成128bit随机pairing token、6位人工确认码、60秒过期时间；云只存hash；二维码不含refresh token和历史访问权限。
2. 手机需先登录同账号，扫描后claim；PC显示手机设备名、指纹摘要和授权能力，用户在PC确认。
3. 云事务检查未过期、未消费、同账号且次数未超限（最多5次），消费pairing并创建device grant。
4. grant初始只允许指定meetingId的live.read、question.ask、pause.request；不默认授权所有历史、知识库写入或工具执行。
5. 手机暂停/确认等命令都先经云权限与版本校验，再转给owner；PC回执后才显示执行成功。手机事件不能直接伪造Desktop的durable ack。
6. 新手机不成为分析owner，PC仍采集分析；接管需要显式操作及新leaseEpoch，旧owner失效。
7. 解绑立即revoked，终止该设备订阅及操作；重连需要新grant，不能只凭之前缓存二维码恢复。

若后续实现局域网直连，采用一次性引导交换设备公钥、双向证书验证和同样grant权限；默认不监听公网，不通过“信任所有证书”解决连接问题。

## 24 N25：眼镜节点的具体契约及降级

厂商设备尚未选定，不能编造SDK函数。本章冻结厂商无关的桥接契约，厂商调用与真实硬件需另填适配附录。

```ts
interface GlassesBridge {
  discover(): Promise<DeviceDescriptor[]>;
  connect(deviceId: string): Promise<Capabilities>;
  show(card: {id: string; revision: number; text: string; expiresAt: number}): Promise<void>;
  dismiss(cardId: string): Promise<void>;
  disconnect(): Promise<void>;
  // 事件: connected/disconnected/input/battery/unsupported
}
```

1. 手机建立连接后读取实际capabilities；只启用真实支持的显示/按键/电量，不把缺失字段补成可用。
2. PresentationReducer对当前已校验建议生成眼镜卡片，默认≤60汉字、最长显示8秒、队列最多3条；较长内容显示摘要及“手机查看”。
3. 只接受当前topic、未过期、未撤权建议；新revision替换同cardId，旧卡不重复排队。字幕是独立低优先级显示通道，可被重要建议暂时遮挡。
4. 交互使用eventId去重，动作仅确认已阅、忽略、上一条、请求暂停；涉及决策确认或外部执行时回手机完整预览，不靠一个未知按键直接批准。
5. 断连清空发送队列，手机提示，分析按用户预设继续或暂停；重连只发当前有效卡片，不补播所有旧建议。
6. FLAG_SECURE与厂商显示链路冲突时返回UNSUPPORTED_SECURE_DISPLAY，保持手机保护，不自动关闭保护；需选择受控显示适配或报告该设备不支持。
7. 相机、空间定位、手势和独立VR运行不在无设备时承诺。P1如接视觉：逐次授权输入、独立带宽/费用预算及图像保留设置，按图像ID和mediaTime与会议时间线关联。

### 24.1 N27 授权视觉输入（P1）

1. Windows用户通过选择器指定窗口/区域；手机或眼镜由实际相机权限产生输入。授权记录包含sourceId、范围、开始时间、用途及是否保存原图，默认不保存原图。
2. 采集适配器输出 `VisualFrame{frameId,sourceId,scopeVersion,mediaTimeMs,width,height,bytesHash,bytes}`。帧内存最多2份，默认每5秒最多1帧；后续帧替换尚未处理帧，不排无限图像队列。
3. 图像缩放初值长边1280，编码JPEG质量80，处理前剔除授权范围外区域；检测源窗口销毁、区域变化或权限撤销立即停止并清空待发送帧。不得自动扩大到整个桌面。
4. 可先做感知hash变化检测，变化低于配置阈值跳过，用户主动“分析此画面”绕过变化检测但仍受预算。阈值须对表格、细文字及PPT实测，不能把hash相同当事实完全未变。
5. 图片经认证自有视觉Gateway送入显式启用的视觉模型；当前开发Key未配置视觉模型，默认禁用此入口。启用前要新增模型权限、价目和内容保留配置。
6. 图像问答返回文字块/图表观察及可用的区域定位，输出作为不可信观察；不得凭低质量画面确认决策或执行工具。OCR不确定内容标置信度/不可读，不能自行补数字。
7. 建立视觉证据引用，包含frameId、hash、scopeVersion、mediaTime及可选区域坐标。若用户未授权保留原图，引用明确“原图未保留”，不能承诺日后回看该图；需要持久化视觉事实时让用户选择保存该帧。
8. 结果经同样topic/generation检查后进入普通候选或deep任务，不绕过主状态写入者。暂停会话、紧急隐藏配置要求停止视觉、预算耗尽均关闭采集；紧急隐藏本身仍不等待图像请求。

## 25 N26：清理、对账、日志和运行监测

### 25.1 Worker任务清单

| 任务 | 触发与执行逻辑 |
| --- | --- |
| INDEX_DOCUMENT | outbox驱动，按12.3分批checkpoint |
| GENERATE_SUMMARY | 结束durable事务后启动，按结束seq固定快照 |
| DELETE_RESOURCE | 墓碑立即生效后，按对象/向量/正文子项执行，逐项确认 |
| RECONCILE_UPLOAD | 每10分钟查过期upload及VERIFYING超时，不删除有效文件 |
| RECONCILE_EXECUTION | 每分钟查DISPATCHED超时/UNKNOWN；只调用只读状态查询，不重复写入 |
| RECONCILE_USAGE | 每分钟结算reservation及供应商usage，未知调用保持待核对 |
| RETENTION_CLEANUP | 每小时扫描到期资源并先写墓碑，再进入相同删除链 |
| INDEX_RECONCILE | 每日抽查active版本、chunk与vector映射；修复前再次查墓碑，禁止复活删除内容 |

周期任务首期通过Worker进程内定时器扫描到期SQL任务，数据库唯一任务键避免多进程重复创建；进程重启时以next_run_at补偿，不能依赖定时器精确触发来保证数据一致性。

### 25.2 指标与告警

指标：audio_gap_ms、asr_partial_latency、asr_final_latency、pending_events_count/bytes/oldest_age、candidate_wait_ms、queue_depth、task_cancel_reason、first_draft_latency、validated_insight_latency、stale_result_count、retrieval_stage_latency、provider_error_code、budget_reserved/settled、worker_lease_expiry、cleanup_age。

标签只用匿名/内部ID，不用会议标题、正文和用户问题。客户端诊断只在有界内存，长期日志经批量脱敏上云。崩溃转储默认不开完整heap上传；用户导出前展示范围。

告警初值：事件未保存>10秒、Worker积压>5分钟、清理接近24小时、预算剩余<20%、ASR错误连续3次、模型错误率5分钟>10%且样本≥20。告警联系人及通知渠道尚需用户配置；不声称已经有短信/邮件通知。

## 26 实现参数、开发配置与当前资源映射

### 26.1 可配置参数

```json
{
  "audio": {"ringBufferMs": 5000, "frameMs": 20, "sendBatchMs": 100},
  "transcript": {"uiRefreshMs": 100, "eventBatchMs": 250, "eventBatchCount": 100},
  "persistence": {"pendingMaxEvents": 2000, "pendingMaxBytes": 8388608},
  "trigger": {"tickMs": 1000, "silenceMs": 1500, "maxWaitMs": 8000,
    "minChars": 40, "maxChars": 500, "cooldownMs": 3000},
  "scheduler": {"mainConcurrency": 1, "questionPendingMax": 4,
    "quickPendingMax": 1, "deepConcurrency": 1, "deepPendingMax": 1},
  "deadlineMs": {"quick": 10000, "question": 15000, "deep": 30000},
  "lease": {"ttlMs": 30000, "renewMs": 10000},
  "retrieval": {"vectorTopK": 20, "keywordTopK": 20, "rerankTopK": 20,
    "finalTopK": 5, "rrfK": 60, "deadlineMs": 2000},
  "chunking": {"targetTokens": 600, "maxTokens": 800, "overlapTokens": 80}
}
```

参数有schema及上下界，云配置带version/hash和生效会话范围。会议进行中不变更音频格式、模型/profile、协议major；冷却等动态参数按下个任务生效并记事件。费用上限单独存meeting settings，不能用缺省null表示无限。

上面的JSON仅是数据库初始seed值示例，不作为生产配置文件加载。各字段拆分为有类型的配置定义，按26.3节管理。环境变量只允许数据库连接信息与RSA私钥密钥环；不使用.env、appsettings.json提供其他可变业务配置，发布包也不包含真实私钥。

### 26.2 已有开发资源

| 项目 | 本次开发已确认值 | 产品接入限制 |
| --- | --- | --- |
| 百炼 | 北京开发工作空间 | 模型Key仅放云Gateway；对话已连通，工具调用/流式待验 |
| Embedding | text-embedding-v4，1024维 | 与文档和查询的profile一致 |
| Rerank | qwen3-rerank | 可降级；单独记录调用费用 |
| ASR | fun-asr-realtime权限范围已配置 | 音频连接、具体端点及双路配额待验 |
| DashVector | 上海开发集合，cosine/FLOAT | 已通过写查删；白名单当前开发出口需部署时调整 |
| OSS | 上海开发私有桶，LRS/AES256 | RAM策略已绑定角色，服务器未附加角色，运行身份IO待验 |
| 运行角色 | ECS 应用读写角色 | 当前信任ECS，不是本机CLI管理身份 |
| RDS | 用户已有MySQL | 实例版本、VPC、业务库/账号/迁移尚未实施 |

云配置格式见 [config/cloud-resources.example.json](config/cloud-resources.example.json)。具体资源及端点由部署方单独保管。把资源状态与产品功能状态分开：云API可调用不表示Windows采集、Pi编排或业务系统已实现。

该JSON是历史资源申请记录及人工查阅清单，生产应用不读取它。部署时将实际端点、模型、Collection、Bucket、权限及参数作为配置值写入数据库；迁移完成后数据库成为唯一可变配置源。

### 26.3 配置中心的数据模型与作用域

用户已确认：数据库连接信息及RSA私钥密钥环放环境变量，其余配置统一放数据库，敏感值采用RSA+AES混合加密保存。适用范围包含服务地址/端口、云地域、模型、知识库参数、调度阈值、预算、设备偏好、快捷键、Tool/MCP/Skill配置、日志级别、告警联系人、功能开关和保留策略。

| 表 | 核心字段与约束 |
| --- | --- |
| config_definitions | config_key PK、value_type、json_schema、allowed_scopes、sensitivity、client_visible、apply_mode、min_client_version、definition_version；定义项决定类型与展示权限 |
| config_values | scope_type、scope_id、config_key、active_revision、row_version；复合唯一scope+key，scope_id使用非NULL稳定标识 |
| config_revisions | revision_id、scope、key、plain_json或secret_version_id、created_by、created_at、reason、previous_revision、state；每版不可变，敏感项plain_json必须为空 |
| config_release_sets | release_id、scope、version、manifest_hash、state、activated_at；将多个配置项作为一组原子发布 |
| encrypted_secrets | secret_id、secret_version、ciphertext、nonce、auth_tag、encrypted_dek、key_id、encryption_profile_id、aad_version、crypto_version、created_at、revoked_at；无明文secret或私钥列 |
| encryption_profiles | profile_id、active_key_id、wrap_algorithm、content_algorithm、public_key_fingerprint、crypto_version、state；非敏感元数据在数据库，私钥仅由环境变量注入 |

优先级：SYSTEM → TENANT → USER → DEVICE → MEETING，后者仅能覆盖definition允许的配置。组织禁用、最大预算和工具权限属于强制策略，按交集或更严格限制计算，不能被用户/设备覆盖放宽。会话开始固化configReleaseId，保证同一任务能够追溯使用哪一版参数。

查询配置先由认证身份构造作用域列表，再按允许规则合并，绝不接受客户端传入任意scopeId读其他用户。删除覆盖值意味着回到上级有效值，历史revision保留审计；不是把上级配置也删除。

### 26.4 启动引导：解决数据库与配置的先后依赖

服务端环境变量白名单：数据库连接使用`DB_HOST`、`DB_PORT`、`DB_NAME`、`DB_USER`、`DB_PASSWORD`、`DB_TLS_MODE`、`DB_TLS_CA`；部署Runner的对应`DB_MIGRATION_*`变量也只描述数据库连接。数据库可统一成受控DATABASE_URL，但与分项模式只能选一种，避免冲突。额外仅允许`CONFIG_RSA_PRIVATE_KEYRING_B64`作为配置加密私钥密钥环，格式见下。操作系统PATH等不作为业务配置来源。

`CONFIG_RSA_PRIVATE_KEYRING_B64 = Base64(UTF8(JSON({keyId: pkcs8PrivateKeyPem, ...})))`。这是密钥编码契约，不在文档或仓库提供真实私钥。Base64仅用于解决多行PEM的环境变量传递，不是加密。活动加密keyId存数据库encryption_profiles；环境变量保留当前和仍需解密历史数据的旧私钥，公钥在进程内由私钥派生，不要求重复配置。

1. 连接器读取DB连接，完成TLS及目标库身份校验；数据库不可达时启动失败，不回退到磁盘旧配置。
2. 部署Runner完成schema及配置seed；首次seed建立配置定义、非敏感默认值和固定的配置表结构。API启动只验证版本、读取配置中心，不自行补未知表。
3. 启动时先读取system作用域的非敏感bootstrap配置：监听端口、允许域名、encryption profile、日志级别、功能开关；验证后才启动业务监听。
4. `PrivateKeyRingLoader`读取并解析密钥环，使用node:crypto建立KeyObject，验证keyId无重复、为普通RSA密钥、模数初值3072bit且不低于2048bit。派生公钥的SPKI DER SHA256指纹，与数据库profile匹配；active_key_id或历史需要的keyId缺失时返回KEY_NOT_AVAILABLE，不用另一把密钥碰运气。所有密钥在服务端进程使用，不注入客户端、AgentHost、第三方脚本或MCP子进程。
5. 敏感配置解密成功后初始化对应provider，必需配置缺失则readiness=false；可选provider缺失只禁用对应功能，不用示例值或其他服务商顶替。
6. 首次系统配置导入通过受控运维命令或数据库初始化流程：受控环境注入私钥，首次建立非敏感profile及公钥指纹，业务敏感值经过schema校验及混合加密后提交；不要为解决首次配置问题临时开放无鉴权的公网管理接口。日志和诊断包排除DB连接串及全部密钥环境变量。

客户端不知道数据库地址。产品发行时冻结一个公共引导域名作为协议入口，入口服务从数据库返回允许公开的API接入配置；登录后调用`/v1/config/bootstrap`获取授权配置。固定协议入口、程序完整性公钥、构建产物路径属于发行协议/产物元数据，不是可变部署配置；所有可变URL和业务值仍在数据库。首次没有网络及配置快照时只显示离线/重试，不凭硬编码云Key运行。

硬编码的连接重试上限、解析大小安全上界和迁移bootstrap算法是启动代码的保护常量；数据库有配置后可在该安全范围内收紧，不能利用“配置全在数据库”关闭启动前必要的安全检查。

### 26.5 敏感配置的加密写入与读取

采用`RSA-OAEP-256 + A256GCM`混合加密：每个secret版本生成随机32字节DEK，用AES-256-GCM加密UTF-8配置正文，再用RSA公钥封装这32字节DEK。RSA不直接加密长配置。初始RSA规格3072bit、publicExponent=65537；OAEP和MGF1显式SHA-256，禁止依赖Node默认hash。私钥格式PKCS#8 PEM、公钥派生为SPKI。

Node实现映射：`randomBytes(32)`生成DEK、`randomBytes(12)`生成nonce、`createCipheriv('aes-256-gcm',dek,nonce,{authTagLength:16})`加密；`publicEncrypt/privateDecrypt`明确指定`RSA_PKCS1_OAEP_PADDING`及`oaepHash:'sha256'`。这是现有node:crypto能力映射，依赖锁定后验证接口及跨版本测试。[Node官方crypto文档](https://nodejs.org/api/crypto.html)

写入流程：

1. 管理员提交单项或配置组，服务端验证作用域写权限、类型、字段长度及敏感标签；敏感标签由definition决定，客户端不能自称非敏感以明文落库。
2. 每个新secret版本使用独立256bit DEK和随机96bit nonce。AAD是固定顺序数组`[databaseScope,scopeType,scopeId,configKey,secretId,secretVersion,cryptoVersion]`的规范UTF-8 JSON字节，不用易产生边界歧义的字符串拼接；禁止重用同一DEK+nonce。key_id不放入AAD，使RSA轮换只重封DEK而不必重加密正文。
3. 选择数据库active_key_id对应公钥，用RSA-OAEP/SHA-256封装DEK；AES-GCM在update前设置AAD，产出ciphertext与16字节tag。事务写encrypted_secrets、config_revision、release set及脱敏审计，提交后清理明文Buffer。
4. 随机数和加密在事务外先完成；事务内再检查配置rowVersion和active_key_id仍一致，不一致则丢弃本次结果并重新准备，不复用nonce。没有发布成功的revision不进入运行配置。

读取流程：只允许业务provider/broker按用途读指定secret_ref → 验证scope/启用状态/算法版本及字段长度 → 按key_id从内存密钥环取私钥 → RSA-OAEP解封并校验DEK恰好32字节 → AES-GCM设置同一AAD及16字节auth tag → 解密并调用final验证 → 仅验证成功后交付明文 → 注入目标网络请求或受控进程句柄 → 用后释放。final验证之前的临时明文字节不得流给调用方。nonce必须12字节，RSA密文长度须匹配模数；错误对外统一SECRET_DECRYPT_FAILED，内部只记无秘密错误类别，不暴露OAEP或tag细节。

RSA私钥只从受控部署环境注入；数据库仅存key_id、非敏感算法/指纹及RSA封装DEK，不存私钥或明文DEK。不生成并硬编码跨环境共用私钥，不把真实环境变量写进仓库.env、Docker镜像层或安装包；生产和测试分别使用密钥环。进程启动第三方子进程时按环境白名单构造，不全量继承process.env。

密文封装逻辑结构如下，二进制字段入库用VARBINARY/BLOB，经过API或导出才Base64编码：`{cryptoVersion:1,wrapAlg:'RSA-OAEP-256',contentAlg:'A256GCM',keyId,encryptedDek,nonce,ciphertext,authTag,aadVersion:1}`。算法值必须命中程序允许列表，不能让数据库任意字符串启用弱算法。敏感数据即使较长也只增加AES密文长度，不增加RSA单次载荷。

日志/审计只记录key、作用域、revision、操作人和加密结果摘要。不得记录敏感明文的普通SHA256作为审计摘要，以免低熵secret可被离线猜测；必要关联用不含明文的secret版本ID或受控HMAC。

### 26.6 配置管理API、客户端可见范围及更新

| 接口 | 行为 |
| --- | --- |
| GET /v1/config/effective | 返回调用者授权的非敏感配置、releaseId、ETag；不返回secret密文、封装DEK或明文 |
| GET /v1/admin/config/definitions | 管理员读取类型、范围、是否敏感和应用时机 |
| POST /v1/admin/config/releases | 提交带expectedVersion的draft配置组，类型/权限/密钥profile及加密校验全部通过才保存 |
| POST /v1/admin/config/releases/{id}:validate | 受限连通性检查，错误脱敏；不把待测secret回显 |
| POST /v1/admin/config/releases/{id}:activate | 一次事务切换同组多个active_revision，写outbox和审计 |
| POST /v1/admin/config/releases/{id}:rollback | 从历史有效值生成新的发布版本，不让版本号倒退 |
| POST /v1/admin/secrets/{id}:rotate | 写新密文版本，测试后切引用，旧版按轮换期撤销 |

敏感字段界面仅显示configured、secretVersion、updatedAt和允许的掩码，不支持默认“显示完整Key”。保存表单用KEEP_EXISTING/REPLACE/CLEAR显式意图，禁止把显示用`******`当成新密码写入。CLEAR需检查所有依赖并将关联provider禁用，不悄悄替换为空。

设备偏好从数据库恢复，内存可有未保存编辑状态，但持久化必须等云确认；不写本地appsettings或注册表充当第二配置源。系统设备访问令牌是认证会话凭据，不作为用户可编辑配置；仍由OS安全存储保管，云端存hash及撤销状态。

配置变更事务写CONFIG_RELEASE_ACTIVATED outbox。各API/Worker消费事件刷新内存快照，并每5秒检查release watermark作为漏事件补偿；内存缓存只是派生视图，不是配置事实源。客户端经认证事件连接收到config.changed再拉effective版本。不同进程不得在一次任务中混用发布组的一半新值、一半旧值。

apply_mode分IMMEDIATE（禁用/撤权/停计费）、NEXT_TASK（提示冷却/模型参数）、NEXT_SESSION（音频格式/profile）和RESTART（服务监听地址/连接池底层参数）。IMMEDIATE撤权立即清理secret缓存并取消受影响任务，不能等到会话结束。即使provider连接复用，也必须在新调用前复核secret版本是否撤销。

### 26.7 故障、密钥轮换和恢复

- 数据库不可达：不接新会话、配置写入或新副作用；已运行任务可在仍有效的固定快照和预算范围内完成只读计算，无法复核强制权限时不发布敏感结果；恢复后核对配置版本再继续。禁止读取磁盘旧密钥兜底。
- 环境私钥缺失/格式错误/指纹不符：必要secret无法解密则readiness=false，对应provider不可用，不自动生成替代私钥或明文降级。短期明文secret缓存初值60秒，保留用途和secret版本；撤销事件立即失效。JS字符串难保证内存物理擦除，不承诺系统级零残留，禁止写heap正文日志。
- secret轮换：新版本加密写库 → 受限测试 → 原子切引用 → 停新调用旧版本 → 排空可判定在途请求 → 在外部服务撤销旧Key。旧密文历史保留不等于仍允许实际调用。
- RSA轮换：先在所有可解密服务的环境密钥环加入新keyId并滚动加载，保留旧key；确认各实例新公钥指纹一致后，在数据库创建/切换新active profile，使新写入用新key。后台用旧私钥解封已有DEK，再用新公钥重新封装；CAS更新encrypted_dek/key_id/profile，ciphertext、nonce、tag和AAD保持不变。重封任务按主键checkpoint，崩溃可续跑，重复执行不增加secret业务版本。
- 旧私钥退役：只有所有在线/历史secret版本及有效备份的解密依赖已迁移或到期，且完成恢复演练后，才能从环境密钥环移除旧keyId。迁移期间两个key都可解密，活动公钥只有一个；不能先删旧key再期待后台解密成功。
- 备份恢复：同时验证schema账本、配置release、secret密文、RSA keyId及对应私钥可用性。私钥需在部署凭据管理渠道单独留受控恢复副本，恢复时重新注入环境变量，不随数据库明文备份；只有数据库备份、没有对应私钥无法恢复secret。恢复后先执行墓碑和撤销记录再开放服务。
- 导出配置默认排除敏感值，仅导出secret引用及configured标记；导入必须补齐本环境凭据，不跨环境直接复用生产Key。

### 26.8 首次配置与代码职责

自有模块：`DbBootstrapConnector`只读DB环境变量；`PrivateKeyRingLoader`只读RSA私钥密钥环环境变量；`MigrationRunner`升级库；`ConfigRepository`读写版本；`EffectiveConfigResolver`处理作用域；`SecretCipher`负责RSA-OAEP封装/解封及AES-GCM；`ConfigPublisher`原子发布；`ConfigWatcher`更新内存快照；`ProviderRegistry`按快照构建云连接。

配置定义和默认值随程序发布为seed，执行一次后以数据库当前版本为准。发布包、schema定义、SQL迁移和协议常量属于程序代码，不是第二个运行配置存储。CI增加环境变量访问白名单检查，除DbBootstrapConnector、部署数据库连接器及PrivateKeyRingLoader外，业务代码不得直接读process.env/Environment.GetEnvironmentVariable取得配置或密钥。env→KeyObject属于唯一私钥装载入口，不允许模型工具读取该模块内存接口。

## 27 节点测试、故障注入与验收案例

### 27.1 必测用例

| 用例 | 节点与输入 | 必须观察的结果 |
| --- | --- | --- |
| T01 | N01 Host版本major不同 | 不启动采集，不出现可操作的假就绪 |
| T02 | N02 目标进程存在但不播声音 | 显示等待声音，既不误报失败也不误报收到远端 |
| T03 | N04 48kHz立体声设备 | 正确变换ASR要求格式，时长误差及削波在冻结阈值内 |
| T04 | N04 蓝牙切通话模式/USB拔出 | 旧epoch丢弃，记录gap，按用户设备策略重建 |
| T05 | N05 双路并发及ASR重连 | track/stream不串线，无重复final冒充新发言 |
| T06 | N06 partial重复、乱序final、revision回退 | 只有最高有效版本生效，人工修订不被ASR覆盖 |
| T07 | N07 HTTP提交成功但响应丢失 | 重送相同eventId，云只产生一份业务记录及seq |
| T08 | N07 离线到8MiB/2000事件 | 暂停新增采集，显示未保存及缺口，无本地SQLite/正文日志 |
| T09 | N08 持续发言60秒无静默 | 每次达到maxWait可形成候选，不因debounce一直不触发 |
| T10 | N09 运行quick时用户提问 | 主动abort旧任务，清理后执行用户问题；不会两个任务同时改同一Pi会话 |
| T11 | N09 新普通片段每秒到达 | 不每秒取消运行任务；待处理槽始终≤1 |
| T12 | N09 任务失败/取消再来相同输入 | 不因成功去重集合错误屏蔽后续重试 |
| T13 | N09 预算用尽/ASR持续音频 | 拒绝新LLM和新ASR计费段，不只停界面提示 |
| T14 | N10 查询另一个tenant/kb | 服务端拒绝或求交，向量与RDS两次校验均不返回越权内容 |
| T15 | N10 Rerank超时 | 返回融合结果及rerankApplied=false，不报已完成重排 |
| T16 | N11 模型返回畸形JSON/假引用 | 最多一次修复，无效结果不转事实、不触发动作 |
| T17 | N12 推理期间修订来源或切议题 | 迟到结果SUPERSEDED，预览被撤回或标旧版本 |
| T18 | N12 发布后知识撤权 | 新检索拒绝、旧引用失效、Pi上下文重建 |
| T19 | N13 两端同时确认或编辑 | 版本冲突409，不静默覆盖确认者和内容 |
| T20 | N14 超限ZIP/伪造扩展名/Hash不符 | 进入REJECTED，不被解析执行，安排安全清理 |
| T21 | N15 向量upsert成功后杀Worker | 重试同ID无重复文档；active版本不提前切换 |
| T22 | N15 索引中删除文档 | 墓碑即时阻止查询，后到写入不发布并被清理 |
| T23 | N17 批准后更改参数/工具schema | 原批准失效，不能执行新参数 |
| T24 | N17 外部写成功但响应超时 | UNKNOWN，不自动重发，查询外部状态后结案 |
| T25 | N18 MCP断线与schema变化 | 重连不重复写；变化后旧审批失效 |
| T26 | N19 脚本读用户目录/访问网络/派生进程 | OS层实际拒绝，超时杀完整树，不能仅日志声称拒绝 |
| T27 | N20 用户结束即关闭PC | 云在收到end durable后仍能生成纪要；未收到时显示未结束确认 |
| T28 | N21 新对话框/多屏/OBS/会议共享 | 每窗口与采集模式都有对端截图证据，失败先隐藏 |
| T29 | N22 杀Host后迟到旧消息 | 新generation拒绝旧结果；不重放已发工具 |
| T30 | N23 手机锁屏/来电/撤录音权限 | 前台状态与真实采集一致，不能显示空流正常 |
| T31 | N24 重用配对码/不同账号/解绑后连接 | 全部拒绝，历史权限不会隐式授予 |
| T32 | N25 眼镜断连一分钟再重连 | 不补播旧卡，仅显示当前有效卡，操作eventId不重放 |
| T33 | N26 从备份恢复已删除资料 | 墓碑重放前不开检索，不使旧版本复活 |
| T34 | N27 授权区域变更、静态画面、撤相机权限 | 不越界上传、不无限排帧、撤权后迟到结果作废；无保存授权不存原图 |
| T35 | 数据库从旧版本升级并重复运行 | 自动新增字段一次，账本checksum一致，再跑为无待执行；旧代码仍可写 |
| T36 | 两个部署实例同时迁移 | 同主写节点仅一个Runner持锁，另一等待/退出，不同时ALTER |
| T37 | DDL成功后进程崩溃、账本未完成 | 核验实际结构后补执行证据，不重复ADD、不盲目清dirty |
| T38 | 已执行脚本被修改、同名字段类型不符 | checksum/结构检查阻断，新服务不接流量 |
| T39 | 回填中断且新代码正在写 | 按游标续跑，只处理满足条件行，不覆盖新值 |
| T40 | 除DB连接和RSA私钥密钥环外，试图用环境变量/本地JSON覆盖配置 | 应用拒绝或忽略未授权来源；其他配置只采用数据库有效版本 |
| T41 | 修改冷却、模型Key及组织禁用策略 | 非敏感按apply_mode更新；Key不回显；禁用立即生效且不能被设备覆盖 |
| T42 | 复制secret密文到其他scope/key或篡改tag | AAD/认证检查失败，不解密使用、不明文降级 |
| T43 | 轮换RSA密钥、私钥缺失及数据库备份恢复 | 正确重封DEK；旧key仍支持有效备份解密；缺少对应私钥明确阻断，不明文降级 |
| T44 | 程序升级seed遇到用户已修改配置 | 只补缺失值，不覆盖用户选择，配置及结构版本分别递增 |
| T45 | 敏感配置超过RSA直接加密长度、多次加密同一值 | 混合加密可往返恢复长内容，每次DEK/nonce随机，密文不同且明文一致 |
| T46 | secret密文/tag/nonce/封装DEK/keyId被篡改，或跨scope复制 | 统一解密失败，不向调用者交付未验证明文；不输出密码或私钥 |
| T47 | 启动第三方脚本或MCP进程，导出日志/诊断包 | 不继承或导出数据库连接和私钥密钥环，客户端配置API没有私钥 |
| T48 | Admin只授read不授delete/activate/export | 对应按钮不渲染，直接调API仍403；专项A01至A04 |
| T49 | 多角色的操作和范围交叉拼接 | 不能扩大作用域；同grant内判断，专项A05至A06 |
| T50 | 越权授角色或并发禁用最后管理员 | 事务拒绝且不部分生效，专项A07至A08 |
| T51 | 撤权时已有页面、长导出及实时连接 | 旧缓存不能继续读写或推送，专项A09至A10 |
| T52 | 新增按钮/接口、伪造请求、诊断导出 | 默认无授权，缺声明CI失败，secret不回显；专项A11至A15 |

### 27.2 调度时间线示例

假设最后普通建议在t=0发布，普通冷却3秒：

1. t=1：final A，生成pending A，不到触发阈值；partial只刷新字幕。
2. t=2：final B，合并A+B；同一片段ASR重复final不增加字数。
3. t=3.5：满足静默1500ms及40字符，启动quick Q1，冻结A1/B1快照。
4. t=4：final C进入pending，Q1继续运行，不能因为C出现就取消。
5. t=4.2：用户提问U1，取消可中断Q1；Q1的模型连接关闭或会话poisoned隔离后，U1以高优先级执行。
6. t=4.4：A被人工修订为A2，任何依赖A1且尚未提交的结果失效；若U1依赖A1，则重新建立U1的新快照，重试仍受同一用户请求的总deadline和预算限制。
7. t=6：Q1迟到返回，topic/generation/取消检查失败，不展示成最新建议；费用仍按实际usage对账。
8. t=7：U1成功提交；普通pending保留A2/B1/C等尚未被成功覆盖的内容，冷却后再执行；失败/取消任务不推进covered frontier。

“成功覆盖”按本次task实际inputRefs更新分析水位，不简单按全局最后时间戳跳过迟到双路片段。新revision永远重新进入待覆盖集合。

### 27.3 性能测量边界

字幕从可识别片段结束到首字幕，建议从触发语句结束到首段草稿，同时单独统计校验后正式建议延迟；不能用无意义“正在分析”文本充当首段。涉及检索/工具额外拆段记录。

参考SRS目标：字幕P95≤2秒、建议首段P95≤5秒、10万片段权限检索P95≤2秒、紧急隐藏P95≤300ms、连续2小时稳定。8秒普通最大窗口与NFR主动问题5秒并非同一测量条件：明确问题即时触发，普通议题汇总按窗口周期衡量；报告必须分别列出，不能混为全场每句话5秒内有建议。

## 28 工程目录、接口分工与开发顺序

```text
desktop/
  Raccoon.Desktop/        Views ViewModels Bootstrap PresentationReducer
  Raccoon.Audio/          WasapiMic ProcessLoopback DeviceWatcher ClockMapper
  Raccoon.Speech/         RelayClient ProviderContract TranscriptReducer
  Raccoon.Interop/        HWND Protection HotKey Job AppContainer
  Raccoon.ExecutionHost/  SandboxLauncher CapabilityBroker
agent/
  host/                  IpcReader IpcWriter ProcessLifecycle
  meeting/               MeetingReducer CandidatePipeline AnalysisScheduler
  context/               SnapshotBuilder TokenBudget EvidenceResolver
  pi/                    PiAdapter ModelGatewayAdapter ToolRegistration
  extensions/            CapabilityGateway McpAdapter SkillLoader
server/
  api/                   Auth Meetings Events Retrieval Files Extensions Pairing
  model-gateway/         ChatProxy Usage Budget ProviderAllowlist
  asr-relay/             Ticket FrameProtocol FunAsrAdapter
  data/                  Repositories Transactions Migrations
  workers/               Outbox Lease Index Summary Cleanup Reconciliation
android/                 CaptureService EventReducer Pairing GlassesBridge
admin-web/               Admin页面 PermissionGate 路由权限及API客户端
contracts/               ipc api events manifest model-output schemas
tests/                   reducer scheduler contracts security integration device
```

| 开发包 | 实现任务 | 合入条件 |
| --- | --- | --- |
| D01 契约和状态 | schema、reducer、eventId/seq、错误码、参数schema | 乱序/重复/修订/冲突测试通过 |
| D02 云持久化 | auth、meeting事务、事件批写、outbox、租约 | 丢响应重送和租约fencing通过 |
| D03 Windows音频 | 三软件发现、进程回环、麦克风、设备切换 | 各软件实际双路样本及gap证据 |
| D04 ASR Relay | ticket、双路音频、Fun-ASR映射、断流 | 双路修订/重连/费用核对通过 |
| D05 主动分析 | RxJS触发、p-queue、snapshot、Pi代理、结果校验 | T09至T18及持续会议通过 |
| D06 知识链 | 上传、解析、版本、embedding/upsert、检索 | 幂等、撤权、删除与切代通过 |
| D07 扩展 | manifest、审批、execution、MCP、AppContainer | T23至T26及真实越权探针通过 |
| D08 展示交付 | 全窗口保护、导出、安装、升级 | 共享矩阵、干净机器及崩溃恢复 |
| D09 安卓 | 手机独立云Agent、权限、配对 | 锁屏/电话/权限撤销实机通过 |
| D10 眼镜 | 选设备、SDK桥接、卡片和输入 | 真实设备能力及安全显示验证 |
| D11 Admin与按钮权限 | 管理页面、权限目录/角色/grant、数据范围、epoch失效及审计 | T48至T52和Admin专项A01至A15通过 |

先在本地模拟提供商事件验证reducer，再接真实云服务；权限、幂等和取消属于主链功能，不能留到发布前临时补。本文未要求立即写业务代码或部署服务器。

### 28.1 安装、升级与配置迁移

1. 构建WPF自包含产物、固定Node.js及编译后AgentHost；依赖hash、版本和许可证写入release manifest，安装包及更新元数据签名。
2. 安装后首次启动先运行N01自检：位数、原生DLL、Node路径、协议major、保护API；不要求用户另装开发工具或手工配置服务Key。
3. 更新检查只取签名元数据，校验发布者、产物hash和版本单调性；后台下载不覆盖正在运行文件。会议进行中只提示可更新，结束后切换完整安装版本。
4. 云配置与协议至少兼容当前及前一受支持客户端；数据库采用先加列/双读写/迁移/再移除的顺序，不把客户端回滚等同于数据库结构回滚。
5. 本地只处理产物元数据和OS凭据引用；设备偏好及其他可变设置的版本迁移在数据库中进行，不建立本地设置文件作为配置源，也不得引入业务正文磁盘缓存。卸载时注销快捷键、停止进程树、撤销或清理该设备凭据及临时包，云数据删除另经用户显式命令，不随卸载自动清库。
6. MSIX子进程、AppContainer及用户权限在干净机器上验证；未通过时记录明确阻断并评估替代安装器，不宣称所有配置都可免管理员安装。

## 29 尚需实测冻结的明确事项

1. Pi SDK精确版本、可替换模型provider接口、工具拦截点和内存会话支持；用适配测试确认未写本地会话文件。
2. p-queue/RxJS版本和取消语义；验证底层请求真正收到abort，而非只提前reject包装Promise。
3. Fun-ASR真实接入端点、协议、16kHz格式、段ID/修订语义、双路并发、时长usage；接入后填ProviderAdapter映射表。
4. RDS实际MySQL版本、ngram参数、数据库账号、VPC及迁移窗口；不因本文DDL存在就宣称数据库已建。
5. AppContainer下Python、依赖加载和MCP stdio进程的可运行性及越权探针。
6. 每款会议软件具体发布版本、进程树规则和窗口保护矩阵。
7. 安卓targetSdk/权限策略、手机型号、眼镜型号及SDK；无设备时只冻结桥接协议。
8. 云服务器规格、域名TLS、运行角色绑定和密钥托管；用户此前排除服务器及MySQL操作，本轮也不代为部署。
9. MigrationRunner在实际RDS版本上的DDL算法、命名锁、步骤恢复及旧版本兼容测试；配置中心的首次seed、作用域和热更新测试。
10. RSA私钥密钥环的部署注入、指纹核对、混合加密、重封轮换及数据库备份恢复须完成端到端验证；尚未生成或部署正式私钥。现有OSS AES256或DPAPI测试凭据不等同于配置字段混合加密，本方案不依赖KMS。

这些事项是有具体测试输入与判定条件的工程门槛，不替代前文已明确的算法、契约和处理顺序。未通过的能力保持不可用或未验证状态，不偷偷采用更宽权限的替代路径。

## 30 参考资料

- [RxJS bufferTime](https://rxjs.dev/api/index/function/bufferTime)：用于事件分窗；触发阈值和最大等待是浣熊业务设计。
- [p-queue](https://github.com/sindresorhus/p-queue)：用于进程内异步任务执行；不提供完整会议业务调度。
- [Pi SDK](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/sdk.md)：具体调用以锁定标签为准。
- [Windows 应用进程回环示例](https://learn.microsoft.com/en-us/samples/microsoft/windows-classic-samples/applicationloopbackaudio-sample/)：支持范围须实机检测。
- [DashVector 字段规则](https://help.aliyun.com/zh/document_detail/2510228.html)、[Collection创建](https://help.aliyun.com/zh/document_detail/2510275.html)：Collection是数据库内部集合，不是另购索引服务。
- 更多平台依据与需求边界沿用关联SRS、技术选型和云资源记录；本说明书中的超时、容量、队列策略、表结构和自有API均为浣熊实现设计。
