# 浣熊智能会议 Agent 技术选型文档

版本：V1.7  
日期：2026年12月7日  
状态：技术方案评审稿  
关联需求：浣熊智能会议Agent软件需求规格说明书SRS.md V0.6  
适用对象：产品、架构、Windows、Agent、安卓、测试与交付人员

浣熊采用 C# 与 WPF 构建 Windows 客户端，采用 TypeScript、Node.js 与 Pi SDK 构建本地 Agent 核心。Windows 直接采集会议应用播放的音频，单独采集麦克风，声音仍由会议软件输出到用户原来的扬声器或耳机。首期不要求安装虚拟声卡或外置采集器。

本文用于确定技术职责、模块边界、接口、部署方式与验证门槛。已确定 Pi、C#、WPF、非向量业务数据上云、复用现有阿里云 RDS MySQL，以及阿里云 OSS 文件存储。云向量库推荐 DashVector，文本向量模型推荐百炼 text-embedding-v4，初始1024维，可选 qwen3-rerank 重排序。具体地域、规格、模型及服务参数须经原型和兼容测试后冻结。当前尚无产品实现或实测报告，选型依据不等同于兼容性与性能验收通过。

## 1 选型结论

| 层次 | 选择 | 状态 | 主要职责 |
| --- | --- | --- | --- |
| Windows 界面 | C#、WPF、XAML、MVVM | 已确定 | 主窗口、辅助悬浮窗、设置、知识与扩展管理 |
| Admin管理端 | React、TypeScript、Ant Design、React Router | 已确定建设方向，依赖版本待锁定 | 配置、用户角色、知识扩展运维、用量审计；按钮权限与API鉴权一致 |
| .NET 运行时 | .NET 10 LTS，使用受支持补丁 | 已确定 | Windows 客户端及原生系统能力封装 |
| Windows 原生接入 | Win32 与 COM 互操作 | 已确定方向 | 音频端点、进程回环、窗口保护、快捷键与托盘 |
| Agent 宿主 | TypeScript、Node.js、Pi SDK | 已确定 | 模型调用、上下文、工具调用、Skill 与会话 |
| 主动分析 | RxJS + p-queue，配合会议业务规则 | 已确定组合，具体参数待原型验证 | 分段触发、冷却、优先级、取消、去重与预算 |
| 本地进程通信 | 重定向 stdin/stdout，NDJSON 消息协议 | 首期建议 | C# 客户端与自研 Pi 宿主通信 |
| 语音转写 | 独立 ASR 接口，在线流式优先验证 | 服务商待选 | 双路转写、时间戳、修订与断线处理 |
| 云业务存储 | 现有阿里云 RDS MySQL | 已确定，实例版本及容量待核对 | 全部非向量业务数据，包括会议、转写、知识正文与版本、权限、配置、执行和审核记录 |
| 数据库版本管理 | SQL版本迁移、执行账本、专用MigrationRunner | 已确定方向，待实现 | 部署自动加字段/表/索引，校验checksum、串行迁移、失败恢复与旧版本兼容 |
| 配置与敏感值 | RDS版本化配置中心、RSA-OAEP + AES-256-GCM混合加密 | 已确定方案，待实现验证 | 数据库连接与RSA私钥密钥环放环境变量；其余可变配置入库，敏感值加密及轮换 |
| 云文件存储 | 阿里云 OSS 私有 Bucket | 已确定，地域与策略待冻结 | 原始文档、附件、启用保存的录音录像、归档与扩展包 |
| 云业务 API | TypeScript 与 Node.js 业务服务 | 必需，部署规格待选 | 鉴权、权限、RDS访问、OSS授权和云检索编排 |
| 云向量检索 | 阿里云 DashVector | 推荐首选，实例与地域待验证 | 云端向量增删改查、元数据过滤与索引 |
| 文本向量模型 | 阿里云百炼 text-embedding-v4，初始1024维 | 推荐基线 | 文档片段和查询文本向量化 |
| 检索重排序 | 阿里云百炼 qwen3-rerank | 可选增强 | 对候选片段重新排序，提高相关性 |
| 关键词检索 | RDS MySQL全文索引，中文ngram优先验证 | 推荐候选，按现有实例验证 | 云端精确术语、编号与关键词召回；规模扩大再评估搜索服务 |
| 扩展执行 | 统一能力网关与独立隔离执行器 | 必须补齐 | Tool、MCP、脚本的权限、审批、预算及审计 |
| 安卓客户端 | Kotlin 与 Jetpack Compose | 建议基线 | 手机会话、配对、提示、设备与权限管理 |
| 眼镜 | 厂商 SDK 适配层 | 设备待选 | 显示与交互，首期优先手机伴随形态 |
| Windows 发布 | 签名 MSIX、自包含 .NET 发布、随包 Node.js | 待安装原型验证 | 安装、升级、离线依赖与卸载 |

首期定位是本地采集与 Agent 加云业务数据平台。云业务 API 自首期即提供，不再采用客户端直接连接云数据库的原型路径。全部非向量业务记录统一在云端持久化，本地只保留运行时内存、程序依赖和必要的设备凭据；不默认建立业务磁盘缓存。安卓和眼镜复用认证 API，不复用 WPF 界面代码。

Admin作为独立Web前端复用同一云API和RDS，不另建绕过业务授权的数据接口。采用RBAC操作权限与数据范围绑定的判定方式，permission_code细化至每项按钮；前端控制显示，服务端逐请求及执行事务复核。角色只能委派其允许范围内的授权，变更通过authz_epoch失效传播。详细清单见[Admin后台与按钮权限详细设计](浣熊Admin后台与按钮权限详细设计.md)。

## 2 决策依据与替代方案

### 2.1 使用 Pi 作为 Agent 底座

Pi SDK 提供 TypeScript 内嵌方式、会话、工具、资源加载与流式事件接口，可用于自研应用宿主。其会话可持久化并支持上下文压缩，适合复用基础 Agent 循环，而将会议业务状态独立管理。[Pi SDK 文档](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/sdk.md)

选用 Pi SDK，不通过模拟键盘操作 Pi 终端界面，也不通过解析终端文本驱动产品。自研 AgentHost 封装 SDK，向客户端提供稳定协议，避免 UI 直接依赖 Pi 内部事件和文件格式。

不同时引入 LangGraph 或其他第二套主编排底座。未来若确实需要跨机器持久工作流，再以单独架构决策评估；普通会议状态机、冷却与任务队列由业务代码实现。

### 2.2 Windows 使用 C# 与 WPF

WPF 提供 XAML、数据绑定、布局、模板及窗口界面能力，且专用于 Windows。[微软 WPF 文档](https://learn.microsoft.com/en-us/dotnet/desktop/wpf/overview/)

本项目选择 WPF 的工程理由是：第一版重点为会议辅助窗口、快捷键、音频及系统集成；C# 负责业务和原生接口封装，团队只需维护一套 Windows 界面。现代外观通过样式与组件实现，UI 主题库在原型后选择，不作为架构前置依赖。

微软对新 Windows 应用推荐 WinUI 3，本项目仍基于已确定的 WPF 路线推进；这一选择是产品工程取舍，而非 WinUI 3 功能不足的结论。[微软桌面开发说明](https://learn.microsoft.com/windows/apps/get-started/windows-developer-faq)

Electron 或 Tauri 可作为未来技术重评对象，但首期不引入第二套桌面 UI 运行时。Windows 专用能力不因使用 Web UI 而消失，仍需原生模块与兼容验证。

### 2.3 使用直接音频采集

首选应用进程树回环，兼容路径为输出设备回环。虚拟声卡会引入音频路由、转发故障和额外安装维护，因此不作为首期标准链路；外置音频采集器为特殊部署选项。

## 3 运行环境与版本策略

Windows 首期以仍处于支持周期的 Windows 11 x64 为主测范围，具体系统版本在发布测试矩阵中冻结。Windows ARM64 单独验证 .NET、Node.js 及原生音频，不承诺 x64 测试通过即代表 ARM64 可用。云向量索引不再作为客户端原生扩展随包分发。

.NET 运行时已确定使用 .NET 10 LTS，并持续升级受支持补丁；具体补丁版本在构建与发布清单中锁定。[.NET 支持策略](https://dotnet.microsoft.com/en-us/platform/support/policy/dotnet-core)

Node.js 选择同时满足 Pi 所选版本与依赖要求的受支持 LTS。Pi、Node.js、TypeScript、MySQL 驱动和原生库均锁定精确版本，禁止发布构建依赖 floating latest。Pi 仓库旧地址已重定向至 earendil-works/pi；包名和 API 以选定发布标签为准，不混用旧文档中的导入名。现有 RDS 的 MySQL 版本、字符集、地域、VPC 与备份配置在接入前核对，不假设已经具备某个版本的全文能力。

维护统一版本清单，至少记录运行时、包版本、上游标签或提交、原生二进制架构、完整性摘要、许可证、已知限制与升级回归结果。主分支文档用于选型核对，不能替代发布版本兼容验证。

## 4 总体架构与职责

### 4.1 逻辑结构

```text
会议软件 ──正常播放──> 原有耳机或扬声器
    │
    └─进程回环─> Windows 音频模块 ─> ASR 适配器
实体麦克风 ────────> Windows 音频模块 ─> ASR 适配器
                                            │
                                      转写事件与修订
                                            │
C# WPF 客户端 <──版本化本地消息──> AgentHost 进程
  │                                  ├─会议调度与状态
  ├─主窗口与悬浮窗                   ├─Pi SDK 与模型适配
  ├─窗口内容保护                     ├─知识检索与版本 ─> 云知识服务
  ├─会话与权限交互                   └─统一能力网关
  └─系统能力代理                          ├─自定义 Tool
                                          ├─MCP 连接
                                          └─隔离执行器中的脚本
```

云业务 API 接收 Desktop 与 AgentHost 的 HTTPS 请求，统一处理身份、权限、幂等、业务数据及检索。它通过内网连接 RDS MySQL，通过受控身份访问私有 OSS，并调用 DashVector 与百炼。数据库密码和云服务共享密钥只存在于服务端，安装包不携带这些凭据。

```text
Windows C#客户端及本地Pi / 安卓客户端
               │ HTTPS 与认证事件连接
               ▼
        云业务API与后台任务
          ├─ RDS MySQL    非向量业务事实 权限 版本 审计
          ├─ OSS          文档 附件 媒体 归档
          ├─ DashVector   派生向量索引
          └─ 百炼         Embedding 与可选 Rerank
```

界面、音频线程、转写任务和 Agent 任务解耦。Agent 等待模型或执行工具时，音频采集和字幕继续运行。Agent 故障不修改会议软件的输出路由，因此不会仅因浣熊分析退出而切断会议声音。

### 4.2 进程安排

| 进程或模块 | 实现 | 权限与生命周期 |
| --- | --- | --- |
| Raccoon.Desktop | C# WPF | 当前普通用户，负责 UI、音频与 ASR 接入，启动和监督 AgentHost |
| Raccoon.AgentHost | TypeScript、Node.js、Pi | 普通用户下的受信产品代码，接收文本事件，管理内存会话并通过云API持久化 |
| Raccoon.Api 与 Worker | TypeScript、Node.js | 云端业务API与索引任务，共用受控数据访问层；初期单体部署，不要求微服务集群 |
| Raccoon.ExecutionHost | 隔离启动器与按需运行时 | 根据任务临时创建，以受限身份和能力运行第三方脚本或本地工具 |
| 可选 ASR Worker | 选定本地语音运行时 | 仅在离线语音路线验证后随包，独立处理媒体 |

首期音频模块可以位于 Desktop 进程中，但必须使用独立线程和有界队列。只有崩溃隔离或性能测量表明有必要时，才拆成额外媒体进程。默认不安装 Windows Service，不以管理员身份常驻。

## 5 Windows 客户端与系统操作

### 5.1 界面组织

使用 MVVM 分离视图、状态与业务。主窗口包括会前准备、实时会议、历史记录、知识库、Tool/MCP/Skill 管理与设置；辅助窗口只呈现当前字幕、短建议和必要状态。

实时结果通过异步事件更新 ViewModel，UI 线程不做模型请求、文件解析、索引和脚本执行。高频字幕增量合并刷新，避免每个 token 都触发完整布局。

### 5.2 原生接口封装

建立 WindowsInterop 层，封装窗口句柄、显示亲和性、全局快捷键、音频端点与进程信息。采用 C# P/Invoke 和 COM 互操作优先；对于复杂回环激活接口，只有在 C# 封装成本或可靠性验证不合适时才引入小型 C++ 桥接库，不先行重写整套原生层。

设备枚举、切换、流销毁与 COM 线程模型必须在音频原型中验证。不能假设任意通用音频库已经支持按进程回环；评估库时要检查其接口覆盖、维护状态与许可证，必要时自行封装微软接口。

### 5.3 Agent 可调用的 Windows 操作

Windows 操作通过显式能力代理暴露，如列举设备、选择输入、显示建议、隐藏窗口和打开用户选定的来源。UI 层不接受 Agent 传来的任意命令行、任意 P/Invoke 名称或通用鼠标键盘指令。

未来需要操作外部业务软件时，应作为独立 Tool，定义目标、参数、动作影响和审批规则；执行前由权限代理复核。主界面与会议采集的系统权限，不自动授予第三方脚本。

## 6 音频采集与语音处理

### 6.1 双路采集

| 通道 | 接口方向 | 内容与限制 |
| --- | --- | --- |
| local_mic | WASAPI 共享模式麦克风采集 | 本机声音；不等于会议应用处理后实际发出的上行音频 |
| remote_app | 应用进程树回环 | 目标进程及子进程渲染的声音，可能含该应用其他提示音 |
| remote_device | WASAPI 输出设备回环 | 用户明确选择的端点混音，可能含其他应用，仅作显式兼容模式 |

应用回环通过 ActivateAudioInterfaceAsync 及对应进程参数接入。微软示例明确支持包含或排除指定进程树，不绑定某个实体端点；目标没有渲染流时返回静音。[微软应用回环示例](https://learn.microsoft.com/en-us/samples/microsoft/windows-classic-samples/applicationloopbackaudio-sample/)

这不等于可以可靠推断所有软件内部路由。飞书、腾讯会议、钉钉应分别建立进程发现与重绑适配器；浏览器共享音频进程时，不承诺单标签页隔离。

设备回环采集选定输出端点的混音，具备共享模式等限制，不能将其宣传成只包含会议声音。[微软 WASAPI 回环说明](https://learn.microsoft.com/en-us/windows/win32/coreaudio/loopback-recording)

### 6.2 不改变播放链路

会议软件的扬声器仍设置为原耳机或默认实体声卡，浣熊只获取副本，不承担播放转发。浣熊不设置虚拟默认设备，不把远端音频写回会议麦克风。

麦克风由浣熊独立采集，会议软件静音不自动使这条通道停止。应提供独立本地轨道开关，明确显示采集状态；若将来接入静音同步，必须逐软件验证，不能通过界面猜测默默决定。

### 6.3 音频处理链

采集原始 PCM 后保留来源、单调时钟时间和序号，按选定 ASR 的要求进行重采样与声道转换。内部输入允许不同采样率，不假设所有声卡原生输出16 kHz。

每路使用有界环形缓冲与独立转写会话。建议初始缓冲上限5秒，最终值经弱网与 CPU 测试确定；溢出时记录缺口并提示，不无限占用内存。统一将媒体时间映射至会议时间线，识别重连和设备切换的中断。

两路分开转写后在时间线上融合，避免提前混音导致来源丢失。多人远端混音仍需额外说话人分离，不能仅凭 remote_app 通道确定真实身份。使用扬声器时，回声与重复转写需单独测试，首期建议耳机场景作为主要质量基线。

### 6.4 ASR 技术选择

采用可替换的 ITranscriptionProvider，第一轮验证在线流式 ASR。服务商选择以普通话、术语、双路并发、时间戳、最终修订、取消、费用及数据处理策略为依据，不在缺少测试时锁定厂商。

离线语音作为独立适配路线，需验证模型文件授权、包体积、设备资源和实测延迟。接口至少包含 Start、AudioFrame、Partial、Final、Revision、Error、Stop。除非配置允许，断网后不自动将缓存发送到其他服务商。

ASR 首期由 C# 端适配，避免将原始 PCM 通过文本 IPC 传给 Pi；AgentHost 仅接收转写及质量状态。未来若增加本地 ASR Worker，媒体改走受控二进制通道。

## 7 Pi 集成与主动会议分析

### 7.1 自研宿主

创建 Raccoon.AgentHost，使用 Pi SDK 建立会话、订阅事件、注册工具及管理取消。会话的工作目录、资源目录、提示、工具和凭据必须由浣熊显式配置，禁止默认发现用户全局开发配置或不受信任目录中的扩展。

替换编码助手定位的默认提示与工具集合，只暴露浣熊需要的业务工具。默认不开放通用 bash、任意文件修改或任意代码执行，脚本执行统一走能力网关。不要认为使用 SDK 等于已经关闭 CLI 默认能力，应在选定版本实测工具清单。

Pi 的会话数据属于模型上下文记录；会议逐字稿、修订、决策确认和行动项属于业务事实，必须在业务数据库独立保存，不能从压缩后的聊天历史恢复原始纪要。

Pi 首期使用内存会话存储，宿主通过适配层将已完成的会话事件、压缩及分支检查点写入云端 RDS；体积较大的会话归档放 OSS。恢复时通过所选 SDK 支持的会话导入或管理器接口重建，不能直接修改内部消息数组替代持久状态。默认关闭 Pi 本地会话文件，验证不向默认用户目录写出业务正文。

### 7.2 事件调度

采用 RxJS 处理转写事件、分窗与候选合并，采用 p-queue 实现进程内任务队列；浣熊实现触发规则、队列容量、冷却、任务过期、权限及预算。运行中的任务需要由宿主显式取消，队列优先级不自动抢占。具体节点、接口、状态与算法见[软件详细设计说明书](浣熊智能会议Agent软件详细设计说明书.md)第8至11章。

转写增量先用于字幕，最终片段和重要修订进入分析调度器。维护当前议题、事实、疑问、约束、已确认决策、行动项与引用。使用长度和时间窗约束上下文，而非每轮把整场逐字稿重新发送给模型。

首期每个会议只允许一个有序的主分析任务，使用有界队列；新增普通片段合并，明确问题和用户主动提问提升优先级。过时深度分析可取消，或将结果标为对应历史议题。不能将每个音频帧或每个字幕 token 直接转成一次模型调用。

快速任务用于问题识别、简短提醒和当前议题摘要；深入任务用于知识检索、方案比较及 Skill 执行。通过独立任务类别和预算分离，必要时采用独立 Pi 会话，避免深度任务阻塞实时任务，也不允许并发任务直接覆写同一份状态。

### 7.3 输出契约

建议输出结构至少包括 insight_id、kind、topic_id、text、evidence_refs、source_revision、expires_at 与 action_proposal。严格校验结构，展示层区分事实、推断和推荐。

执行建议与已确认决策分别建模。任何工具写入的授权必须绑定调用参数摘要；参数变化原审批失效。Token 和工具预算、最大轮数、超时与取消均由宿主强制执行，不能依靠系统提示控制。

## 8 本地进程通信

### 8.1 首期协议

C# 启动随包 Node.js 与编译后的 AgentHost，重定向标准输入、输出和错误。stdout 仅写一行一个 JSON 消息，使用 UTF-8；日志写 stderr，并由宿主脱敏收集。该协议是浣熊自定义宿主协议，不是对 Pi CLI RPC 的兼容承诺。

```json
{
  "protocol_version": "1.0",
  "type": "transcript.final",
  "request_id": "req-001",
  "session_id": "meeting-001",
  "sequence": 18,
  "payload": {
    "segment_id": "segment-008",
    "revision": 1,
    "source": "remote_app",
    "start_ms": 12400,
    "end_ms": 15700,
    "text": "我们需要确认下一阶段的交付时间。"
  }
}
```

| 方向 | 消息类别 |
| --- | --- |
| 客户端到宿主 | hello、session.start、transcript.final、transcript.revision、question.ask、task.cancel、approval.resolve、shutdown |
| 宿主到客户端 | ready、ack、insight.delta、insight.final、action.proposed、task.state、error、heartbeat |
| 双向能力调用 | request 与 response，明确关联 ID、权限上下文与超时 |

### 8.2 可靠性

首期建议握手超时10秒、心跳间隔5秒、连续15秒无心跳标为疑似失联；这些是初始配置，需避免正常繁忙导致误判。stdin 与 stdout 必须异步读写，避免日志、消息大小或反向请求造成死锁。

消息设上限，初始建议单条1 MiB；大文档使用经授权的文件引用或分块，不将文件正文和二进制无限嵌入消息。按 session_id 与 sequence 去重，并按 segment_id 与 revision 更新转写，不重复触发旧版本动作。

区分本地 IPC received ack 与云端 durable ack。只有云API确认 RDS 事务提交后才能显示已保存；以云端确认序号恢复，重复提交使用幂等键去重。客户端只在有界内存队列保留待提交事件，不写本地业务日志。云端索引与执行历史补发不得自动重放有副作用调用。

断网或 RDS 不可用时明确显示未保存；内存队列达到上限后暂停新增采集或分析，并提示缺口，不无限缓冲或隐式落盘。无本地持久缓存时，应用退出或崩溃可能丢失尚未上云的内容，这与离线持久恢复不能同时保证。SRS V0.3将恢复边界明确为云事务确认点，并新增断网验收。若未来需要离线磁盘缓存，须作为单独需求变更确认。

退出时先停止新任务、取消运行、提交已完成记录并关闭子进程。使用进程树生命周期控制防止孤儿进程；进程树控制负责清理，不等于权限沙箱。

后续增加独立后台进程时再考虑有 ACL 的命名管道；移动端接入使用另行设计的认证网络 API，不直接暴露本地 stdin/stdout 或 Pi 进程。

## 9 Tool MCP 与 Skill

### 9.1 统一能力网关

所有动作使用统一能力定义，包含标识、版本、输入输出 Schema、风险等级、权限范围、超时、并发、预算、幂等及凭据引用。网关处理 Schema 校验、授权、审批、执行、结果校验与审计。

Pi 只看见网关包装后的工具，不直接加载绕过网关的高权限执行入口。Tool 自报只读、MCP 注解和 Skill 的 allowed-tools 都是元数据，不能替代强制权限校验。

### 9.2 MCP

当前 Pi 文档支持 stdio 和 Streamable HTTP 连接；选定版本须验证传输、认证、工具暴露和生命周期。[Pi MCP 文档](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/mcp.md)

优先复用 Pi 的 MCP 连接能力，但须证明所有调用可经过网关的前置授权和结果审计。若所选 SDK 无法完整拦截，改由独立 MCP 客户端连接后注册包装工具，不能为省事直接绕过权限控制。保留工具命名空间与 Schema 快照，变化后重新校验审批。

本地 stdio 服务器本身可执行任意程序，安装、启动和运行权限应受执行器管理。远程 HTTP 服务设置域名范围、超时和凭据范围；不自动跟随到未经授权的目标。

### 9.3 Skill 与脚本

Skill 使用 SKILL.md 加 scripts、references、assets 的目录结构。Pi 支持按需读取技能说明与配套资源。[Pi Skills 文档](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/skills.md)

浣熊负责导入校验、目录穿越防护、版本摘要、权限声明、启停与回滚。首期脚本运行时建议 Python，运行时及依赖离线锁定；不在会议中临时执行不受控 pip 或 npm 安装。

第三方 Skill 的数据与说明可以进入受控资源目录，但其中的脚本不能在 AgentHost 权限下直接执行。第三方 TypeScript 扩展与 Skill 不是同一个安全等级：直接 import 的扩展与宿主共享权限，首期只允许产品内置或审核发布的可信扩展，不能将任意扩展包导入主进程。

### 9.4 隔离执行器

Pi 官方明确其默认没有沙箱，安全边界是运行用户，应由宿主提供隔离。[Pi 安全说明](https://github.com/earendil-works/pi/blob/main/SECURITY.md)

Windows 首选验证 AppContainer 隔离启动器，对文件和网络按能力授权；以 Job Object 控制资源和进程树，以工作目录和 ACL 控制任务文件。[微软 AppContainer 说明](https://learn.microsoft.com/en-us/windows/win32/secauthz/appcontainer-isolation)

AppContainer、Python 运行时、子进程和所需依赖的实际可运行性是 P0 技术门槛。网关审批在沙箱外完成，沙箱通过受限 broker 请求授权网络或文件操作。仅受限工作目录、Python venv、提示词或 Job Object 不能视为完成安全隔离。

未验证隔离前不得开放任意第三方本地脚本或 stdio 程序；可先以受控远程执行器验证功能，但这不意味着本地隔离需求已完成。不能以个人版或用户点击安装为由取消 SRS 中的隔离验收。

## 10 知识库与数据存储

### 10.1 存储归属

复用用户现有阿里云 RDS MySQL，作为非向量业务记录的唯一权威数据库；阿里云 OSS 保存大文件；DashVector 仅保存可重建的向量和必要索引元数据。本地 SQLite、FTS5 与向量数据库退出默认部署方案。

| 数据类别 | 持久化位置 | 处理方式 |
| --- | --- | --- |
| 用户、组织、设备配对及权限 | RDS MySQL | 按租户与资源范围授权 |
| 会议、转写片段及修订、摘要、建议、决策、行动项 | RDS MySQL | 结构化事实，保留来源和确认状态 |
| 知识正文、片段、版本、引用、标签及审核 | RDS MySQL | 可检索文本与事实版本；原文件另存OSS |
| Pi会话事件、模型配置、扩展配置、任务状态、审批与审计 | RDS MySQL | 会话归档和较大产物可转OSS，配置不含明文密钥 |
| 原始PDF、DOCX、图片、附件、启用保存的录音录像 | OSS私有Bucket | MySQL保存object key、版本、大小、哈希和归属，不将大文件放BLOB |
| Skill包、脚本包、模型产物及归档文件 | OSS | 包摘要、签名、权限及版本目录放MySQL；执行时按需受控下载 |
| 向量与索引过滤元数据 | DashVector | 与MySQL文档版本及索引代次关联，正文以RDS/OSS为准 |
| 长期诊断或日志归档 | OSS，必要索引与审计记录在RDS | 脱敏、保留期限、用户可见范围 |

“全部非向量数据上云”在本方案指业务数据的长期持久化位置：不创建本地业务数据库，不默认保存会话正文、知识全文或录音。程序二进制、运行依赖、操作系统凭据与瞬时内存不属于云业务库替代对象；设备刷新令牌由系统安全存储保护。导入原文件由用户原本持有，上传不自动删除其源文件；用户明确导出的本地副本由用户管理。

必须落盘的解析或脚本临时文件使用受控目录、限制权限和清理期限，清理策略涵盖异常退出。若要求业务明文严格零落盘，需要进一步限制依赖、禁用相应临时文件路径并评估系统页面文件及转储；当前不作操作系统级零残留保证。

云API是数据库唯一业务写入入口；Desktop、安卓和本地AgentHost不直接建立MySQL连接。服务端使用连接池、参数化SQL和版本化迁移，按现有实例建立独立业务数据库及最小权限账号，迁移账号与运行账号分离。默认字符集建议utf8mb4，具体排序规则按现有版本和业务测试冻结。

数据库结构使用独立递增迁移号，发布包内SQL及步骤checksum不可变；部署时自动运行MigrationRunner，成功后启动新API/Worker。新增字段先可空并兼容旧代码，大表回填分批checkpoint；DDL结果未知需核验，不假定MySQL可回滚全部ALTER。多实例迁移通过同一主写连接持有数据库锁串行执行。详见[详细设计第13.5至13.9节](浣熊智能会议Agent软件详细设计说明书.md)。

配置源统一为RDS：环境变量只保留数据库连接信息和RSA私钥密钥环；其他模型/云端点/调度/扩展/设备偏好/预算等可变配置均入库，客户端只经API获取可见配置。敏感值使用每版本随机AES-256-GCM数据密钥加密，再用RSA-OAEP（SHA-256）公钥封装数据密钥；私钥只在服务端环境变量，数据库只存业务密文、封装DEK、认证标签及密钥版本。配置支持版本化、原子发布、撤销和密钥轮换，不依赖KMS。历史资源JSON仅作执行记录，不作为应用配置源；详见详细设计第26.3至26.8节。

建议基础表域包括 users、devices、meetings、transcript_segments、insights、decisions、action_items、knowledge_documents、knowledge_versions、knowledge_chunks、agent_sessions、agent_events、extensions、approvals、tool_executions、files、audit_events 与 outbox_jobs。这里只确定实体职责，不将示例表名或数据库DDL视为已设计完成。

### 10.2 检索方案

采用云端向量检索与云端关键词召回。本地不部署检索索引；关键词优先验证现有 RDS MySQL 的全文索引，中文使用 ngram 方案作为候选，产品型号和编号配合结构化字段精确匹配。MySQL官方提供ngram全文解析器，但仍需核对现有RDS版本、参数及中文召回质量，不能将支持功能等同于满足检索目标。[MySQL ngram说明](https://dev.mysql.com/doc/refman/8.4/en/fulltext-search-ngram.html)

语义召回交给 DashVector，两个检索分支均在服务端执行权限过滤，再按片段标识去重并进行排名融合，不能直接相加原始分数。若现有RDS全文能力或负载不满足要求，再引入OpenSearch，不以全表LIKE扫描替代10万片段性能验收。

阿里云提供 DashVector 与百炼 Embedding 组合构建语义检索的官方方案。对浣熊而言，这一组合让 Pi 保持自主编排，知识索引独立作为云服务管理。[官方组合方案](https://help.aliyun.com/zh/document_detail/2510234.html)

| 阿里云方案 | 在浣熊中的定位 | 取舍 |
| --- | --- | --- |
| DashVector 与百炼 Embedding | 首选云向量方案 | 文档处理、权限、知识版本和关键词召回由浣熊控制 |
| OpenSearch 向量检索版与百炼 Embedding | 全云端混合检索替代方案 | 适合希望在云端统一管理文本与向量索引；需单独评估实例规格和查询配置 |
| 百炼托管知识库 | 希望托管切分与检索流程时另行评估 | 可减少自研，但知识生命周期、工具接口及版本控制仍需验证适配 |

OpenSearch 向量检索版支持文本与向量混合查询，也支持配置百炼向量模型；并非因为需要云向量库就必须同时部署 OpenSearch 和 DashVector，两者择一作为主要检索引擎。[混合查询说明](https://help.aliyun.com/zh/open-search/vector-search-edition/vector-text-hybrid-query)、[百炼模型接入](https://help.aliyun.com/zh/open-search/configure-model-studio-embedding)

### 10.3 Embedding 与 Rerank 模型

首选 text-embedding-v4，维度从1024开始验证。百炼将其列为纯文本搜索与 RAG 的推荐模型，支持多种维度。文档片段、会议纪要、内部术语和查询均按同一模型配置生成向量，不使用对话生成模型的回答代替 embedding。[百炼向量模型选择](https://help.aliyun.com/zh/model-studio/embedding-rerank-model)

当前同步 API 文档列出 text-embedding-v4 的单条8192 Token 上限及最多10条批输入；实现以选定地域和接口的限制为准，按 token 计数切分和组批，不把8192当作汉字数。[Embedding API](https://help.aliyun.com/zh/model-studio/text-embedding-synchronous-api)

新系列 qwen3.7-text-embedding 可作为对照候选，用相同中文会议评估集比较召回质量、延迟及费用后再决定是否替换；不因发布日期或上下文更长而自动迁移已有向量空间。初始 text-embedding-v4 配置是可执行的基线，不代表它在浣熊数据上已优于其他模型。

可选加入 qwen3-rerank，对召回片段二次排序。它与 embedding 分工不同：embedding 负责快速召回，rerank 负责候选排序；重排序接口不等同于向量生成接口。[百炼重排序 API](https://help.aliyun.com/zh/model-studio/text-rerank-api)

建议初始参数如下，均为待调优配置而非服务能力承诺。

| 参数 | 初始建议 |
| --- | --- |
| embedding_model | text-embedding-v4 |
| embedding_dimensions | 1024 |
| 相似度度量 | 优先评估 cosine，集合与查询配置一致 |
| 切分 | 优先按标题与段落，目标400至800 Token，重叠50至100 Token，按表格和语义边界调整 |
| 向量 TopK | 20 |
| 关键词 TopK | 20，通过云端MySQL全文或后续搜索引擎召回 |
| 重排候选 | 两路融合去重后最多20条 |
| 最终引用片段 | 5条起步，按相关性及模型上下文预算调整 |
| rerank_model | qwen3-rerank，可关闭 |

开启重排会增加一次网络与模型调用。实时短提醒可以只用召回，用户问答、方案比较和会后总结再开启重排；超时允许明确降级为未重排结果，不伪装成已完成重排。

### 10.4 云端接入与权限

云API增加 IEmbeddingProvider、IVectorStore 和 IReranker 适配边界，AgentHost只调用云业务检索接口，再作为普通受控Tool暴露给Pi，不要求将所有云接口包装成MCP。云服务使用HTTPS API或经验证SDK，不为调用云服务额外启动Python进程。

```text
导入  文档授权与解析 → 结构切分 → 百炼 Embedding → DashVector 写入
查询  议题或问题 → 权限范围 → 百炼 Embedding → DashVector 带过滤检索
      → 与关键词候选融合 → 可选百炼 Rerank → 原文与版本核查 → Pi 形成带引用建议
```

元数据至少包含 tenant_id、kb_id、document_id、document_version、chunk_id、embedding_profile_id 和 index_generation。查询过滤由服务端按认证身份构造，客户端或模型不能通过传入其他 tenant_id 扩大权限。返回内容前再次核对文档有效状态与权限，避免权限变更和异步删除期间的旧记录泄漏。元数据过滤能力本身不是身份认证。

从首期起由云业务服务代持RDS、DashVector、百炼和OSS访问凭据，客户端仅持有业务认证令牌。权限目录以RDS为准，不允许客户端决定tenant_id或执行任意SQL。服务端凭据通过受控密钥配置或云身份获取，不将明文密钥存入普通业务配置表。

优先根据现有RDS所在地域及VPC安排云API和OSS，确认可用性后再选择DashVector与百炼业务空间；无法同地域时实测链路、费用和数据流向。服务端优先使用RDS内网地址和必要白名单，配置TLS及证书校验，不为终端直连将数据库开放至任意公网IP。[RDS连接与网络说明](https://www.alibabacloud.com/help/en/rds/apsaradb-rds-for-mysql/view-and-change-the-internal-and-public-endpoints-and-port-numbers-of-an-apsaradb-rds-for-mysql-instance)

默认仍不上传原始会议音频。文档片段和查询会发送给 embedding 服务，重排还会发送候选正文；DashVector 中保存哪些正文或仅元数据须显式配置，并在上传前展示知识库处理范围。向量也按敏感数据管理，不能把“只传向量”视为匿名化保证。

### 10.5 云索引生命周期与降级

RDS中的权威正文、元数据与版本及OSS原始文件是事实源，向量库是可重建的派生索引。使用MySQL事务同时写入知识版本与outbox任务，再由后台Worker执行embedding和向量写入；不能假设MySQL、OSS与DashVector存在跨产品原子事务。Worker按幂等键和任务租约有限重试，记录失败与补偿状态，验收包括服务重启和重复投递。

Embedding 配置记录模型、维度、文本预处理版本及内容哈希。不同配置写入不同 collection 或索引代次；同为1024维也不能混用不同模型的向量。变更模型后先后台重建、验证引用与权限，再切换活动索引，保留可回退的旧配置与删除记录。

知识删除先建立业务墓碑并立即阻止检索返回，再异步删除 DashVector、关键词索引、缓存和派生数据，验证清理完成。备份与供应商侧保留范围在部署时明确，云端删除不等于所有客户端导出副本也被撤回。

DashVector或embedding不可用且MySQL仍可用时，可明确降级为云端关键词检索；RDS或业务API不可用时，知识检索与持久化不可用，不提供隐式本地全文副本。实时转写与内存中的会议分析可在其服务可用时有限继续，并明确未保存状态。检索总延迟分别记录embedding、云查询、MySQL原文加载和rerank，不把原SRS检索接口指标直接当作整条RAG链路延迟。

多端统一读取云API、RDS版本目录和授权OSS对象；已确认的云端业务事件通过增量序号同步。设备配对不复制数据库凭据，用户退出或撤权后停止事件订阅并清理内存视图。禁止旧终端以离线状态覆盖云端新版本。

### 10.6 成本与验证

DashVector 有实例型与 Serverless 等计费方式，Serverless 按读写请求单元及索引存储计费，不等于完全按 API 调用次数计费。开发期优先评估 Serverless；稳定高负载时比较实例型的月度成本和性能。[DashVector 计费说明](https://help.aliyun.com/zh/document_detail/2510232.html)

总成本分开统计：文档与查询 embedding、向量存储与读写、rerank、网关及原文服务。增量文档只对变化片段重新计算，缓存键包含模型、维度、预处理版本、权限范围和内容摘要。费用限额触发后暂停新增计费任务并提示，不能把旧知识结果标成实时更新。

开通规格、地域、最低费用与免费额度在部署时按购买页确认，本文不承诺固定月费，也不执行任何付费资源创建。

### 10.7 导入与维护

TXT 与 Markdown 优先实现；PDF 和 DOCX 由隔离解析适配器处理，输出原文结构与位置。具体解析库需验证中文、表格、页码、许可证及异常文档处理后冻结，扫描件 OCR 按 SRS 后续阶段交付。

检索前按资源权限限制候选范围，不能将无权片段先送入模型再过滤答案。知识修改创建新版本，会议归档产生待审草稿；删除立即在RDS设置业务墓碑，异步清理索引、OSS历史版本、缓存、Pi上下文与备份。仅删除当前对象或数据库一行不代表历史副本已清理。

### 10.8 凭据与敏感数据

云数据库、OSS及百炼服务凭据只在云端受控使用；设备认证令牌和仅供本机使用的第三方凭据可用Windows凭据存储或DPAPI保护。密钥不写入命令行、日志、Skill或模型提示词，MySQL配置表只保存凭据引用。用户个别本地Tool需要密钥时按最小范围注入，不下发共享云数据库凭据。

分别验证RDS连接加密、数据库与备份保护、OSS服务端加密、对象权限及密钥恢复，现有实例是否已启用相关能力须实查。云数据上云不等于自动获得所有加密能力，DPAPI也不能代替云端存储保护。

### 10.9 OSS文件管理

OSS作为文档、图片、音视频和文件归档的统一持久化位置，使用私有Bucket；RDS files目录记录object key、内容哈希、大小、类型、版本、所有者、上传与删除状态。OSS提供面向对象的API，不在数据库中保存永久公开下载地址。[OSS官方说明](https://help.aliyun.com/zh/oss/user-guide/what-is-oss)

客户端向云API申请限定对象、有效期和大小范围的上传授权，可直传OSS以减少业务服务中转；服务端验证对象存在、归属、大小与可验证哈希后才标记上传完成并创建解析任务。下载前逐次鉴权，使用短期授权链接或代理流式下载，不允许仅凭猜测object key访问。

文件先进入待校验状态，再进行解析和索引；未完成上传对象不能发布。录音录像默认仍不保存，仅在用户开启保留时上传OSS，并与转写引用及保留策略关联。业务数据上云不代表自动开启所有会议原始音视频的长期录制。

对取消上传、孤立对象、分片残留和历史版本设置清理任务。RDS与OSS状态不一致时由对账任务修复或进入人工核查。OSS生命周期、版本控制和备份保留需与SRS删除期限匹配，恢复RDS备份后重新应用删除墓碑。

## 11 窗口内容保护

WindowsInterop 对敏感窗口使用 SetWindowDisplayAffinity 与 WDA_EXCLUDEFROMCAPTURE，并在窗口句柄创建和重建后重新应用。主窗口、辅助窗、弹出层、对话框与通知分别纳入测试。

微软说明该能力不提供严格内容保护保证。产品只能承诺经过验证的截图、共享、录屏路径，不能承诺对管理员、驱动、物理摄像机或所有采集程序不可见。[微软接口说明](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-setwindowdisplayaffinity)

严格模式在保护设置失败时先隐藏敏感内容；API 成功仅表示设置成功，软件升级或采集模式未测时保持未验证状态。测试要检查远端共享画面和录制文件，不能只看本地截图按钮状态。

默认隐藏通知正文、敏感缩略预览和崩溃报告正文。辅助技术与可访问性接口的内容暴露须独立评估；保护屏幕内容并不等于隐藏进程或阻止所有跨进程读取。

## 12 安卓与眼镜技术路线

安卓版建议采用 Kotlin 与 Jetpack Compose，接入安卓原生权限、前台服务、音频设备和厂商 SDK。Compose 是安卓官方推荐的现代原生 UI 工具包。[官方说明](https://developer.android.com/compose)

首期提供两种接入：手机独立采集现场声音并调用受控远端 Agent 服务；或由 PC 完成会议采集与 Pi 分析，手机和眼镜展示结果。远端 Agent 服务须提供独立认证 API，不能要求手机直接运行桌面 Node.js 子进程。

移动端复用的是业务协议、Schema、知识与模型服务，不是 WPF 控件或 Windows 采集代码。同机会议音频受安卓并发输入及播放捕获策略限制，不能因采用外置声卡或前台服务而承诺取得双方音频。

PC 配对模式建议使用认证的 HTTPS 与 WebSocket，默认关闭网络监听；配对时明确设备身份，使用一次性配对凭据建立可撤销设备信任，并验证服务证书，不使用忽略 TLS 校验的实现。公网接入与中继单独设计，不将本地端口直接暴露公网。

眼镜选择一款手机伴随设备完成适配。显示、输入与连接由厂商 SDK 封装，独立 VR 头显另行验证。FLAG_SECURE 与眼镜显示链路可能冲突，必须采用专用受控显示方案或明确报告不支持，不自动关闭手机保护。

## 13 安装更新与可观测性

### 13.1 安装交付

优先验证签名 MSIX，打包 WPF 自包含发布产物、Node.js、编译后 AgentHost 和固定原生依赖。微软提供桌面应用 MSIX 打包方式，但项目还须验证子进程、权限、更新和数据目录行为。[微软打包文档](https://learn.microsoft.com/en-us/windows/msix/desktop/desktop-to-uwp-packaging-dot-net)

如果组织分发策略或打包限制不满足要求，再形成安装器替代决策；不要在未验证前宣称所有用户均可免管理员安装。第三方软件许可证、Node.js 及原生依赖通知随包交付，商业服务条款另行审查。

更新采用已签名且校验完整性的产物，会议中不强制重启。云API与数据库迁移采用兼容窗口，客户端握手检查协议版本；服务端回滚需兼容RDS结构或恢复经过验证的备份，不能仅替换旧EXE。用户不需要自行安装Node.js或配置开发环境。

### 13.2 日志与诊断

每条任务携带 meeting_id、request_id、task_id 和工具执行 ID，记录采集缺口、字幕延迟、分析延迟、取消、工具失败与预算。默认不写会议正文、密钥及完整工具结果。

长期运行日志与诊断归档上云，默认脱敏；客户端仅使用有界内存诊断缓冲，不默认写会话正文到本地日志。用户主动导出诊断包时先展示范围。Pi会话持久数据在RDS/OSS按业务保留策略管理，禁用默认本地会话落盘，崩溃转储不得未经处理上传业务正文或凭据。

## 14 工程结构与开发约束

```text
src/
  Raccoon.Desktop/          WPF 视图与客户端生命周期
  Raccoon.Application/      会话控制与客户端业务
  Raccoon.Windows/          Win32 COM 音频和保护接口
  Raccoon.Speech/           ASR 适配器与媒体时间线
  Raccoon.ExecutionHost/    隔离启动与系统能力代理
agent/
  host/                    Pi SDK 封装与事件入口
  meeting/                 主动分析调度与业务状态
  capabilities/            Tool MCP 和执行授权
  knowledge/               云检索API客户端与引用管理
server/
  api/                     云端认证与业务接口
  data/                    MySQL访问 迁移与事务
  storage/                 OSS上传下载授权与目录
  retrieval/               DashVector 百炼与全文召回
  workers/                 outbox 索引 清理与对账
contracts/                 消息 Schema 错误码与兼容样例
tests/                     协议 音频 扩展安全与端到端验证
docs/                      SRS 选型 ADR 与兼容报告
```

采用一个仓库管理 C# 与 TypeScript，使用 JSON Schema 定义跨进程契约并生成或验证两端模型。C# 可空引用与 TypeScript strict 开启；协议、存储及执行层不依赖 WPF 控件或 Pi 私有实现。

依赖恢复使用锁文件与固定运行时，原生二进制按架构校验。CI 在真实 Windows runner 上构建和执行协议、存储迁移与扩展权限测试；虚拟 CI 无法覆盖的音频硬件、蓝牙与共享保护纳入实机测试。

## 15 原型验证与发布门槛

| 验证项 | 对应 SRS | 必须获得的证据 |
| --- | --- | --- |
| C# 与 Pi 集成 | 接口契约、ANA-005、NFR-012 | 流式文本、请求关联、取消、宿主崩溃恢复、无孤儿进程 |
| 三款会议应用采集 | MTG-009、AUD-001至014 | 飞书腾讯会议钉钉具体版本的本地及远端双路样本、进程重绑、静音与设备切换结果 |
| 内容保护 | PRV-001至007 | 每种窗口及支持采集模式的实际共享或录制结果，失败降级可验证 |
| 主动分析 | ANA-001至008、NFR-001和002 | 2小时连续会议，字幕不中断，过时任务取消，提示去重，延迟分位数 |
| 知识库 | KB-001至009、NFR-003 | 中文查询、引用、云端修订、撤权与删除传播，10万片段带权限检索报告，Embedding和Rerank独立延迟及费用报告 |
| Tool MCP Skill | TOOL、MCP、SKL、SEC 对应条款 | 参数变化重新审批，结果未知不重放，越权和超限被拒绝，隔离环境有效 |
| 安装与存储保护 | SEC-003、NFR-011 | 干净机器安装，随包依赖可运行，升级回滚、加密及备份恢复通过 |
| 云数据一致性 | KB-008、SEC-001至003、NFR-011 | RDS事务与outbox、OSS上传对账、向量删除传播、重复投递、恢复后墓碑重放和跨租户访问测试通过 |
| 无本地业务持久化 | 数据上云决策、NFR-011的云确认边界 | Pi会话不默认写文件，无SQLite和全文副本；断网队列受限，崩溃后明确未提交区间，不误报保存成功 |
| 安卓与眼镜 | AND、XR 对应阶段条款 | 真实设备权限、前后台、配对、显示、断连和保护策略结果 |

性能目标沿用 SRS：字幕 P95不超过2秒、主动建议首段 P95不超过5秒、10万片段检索 P95不超过2秒、紧急隐藏 P95不超过300毫秒。应冻结设备、网络、模型、数据集和测量起止点，测试未达标时调整实现或形成正式范围变更，不能将这些数值写成现有能力。

## 16 实施顺序与待冻结项

### 16.1 实施顺序

1. 验证 WPF 辅助窗口、进程回环及双路麦克风，完成三款会议软件的首轮兼容矩阵。
2. 验证Pi SDK宿主、NDJSON、云API、现有RDS连接、Pi内存会话与云检查点、OSS上传授权及进程恢复。
3. 接入流式 ASR，实现字幕与事件调度，建立首个完整会议闭环。
4. 并行验证脚本隔离、MSIX 随包运行和敏感存储保护，避免将这些门槛留到发布前。
5. 接入知识混合检索、引用、Tool/MCP/Skill 和动作确认，完成性能与权限验收。
6. 完成历史记录、维护、诊断、升级和 Windows 正式支持清单。
7. 按 SRS 阶段推进安卓独立会话、PC 配对及首款眼镜；新增网络服务需单独冻结认证与部署方案。

### 16.2 待冻结项

| 项目 | 当前决定或候选 | 冻结条件 |
| --- | --- | --- |
| Pi 与 Node.js 版本 | 选定受支持发布标签与兼容 LTS | SDK Tool/MCP/Skill 集成回归通过 |
| ASR 服务及模型 | 流式在线优先，本地可替换 | 普通话、术语、延迟、费用与数据处理评估通过 |
| LLM | 通过独立适配配置 | 工具调用、结构化输出、会议质量与成本验证通过 |
| embedding 与 rerank | text-embedding-v4 1024维、可选qwen3-rerank | 中文召回、引用质量、地域、API、限流和端到端延迟通过；新模型作为对照评估 |
| Windows 音频封装 | C# COM 优先，小型 C++ 桥接可选 | 三款应用实测、设备切换与长时稳定性通过 |
| 云向量索引 | DashVector首选，OpenSearch向量检索版为替代 | 目标地域、规格费用、过滤、撤权删除、10万片段性能及索引代次切换通过 |
| 云业务服务与RDS | 首期即使用云API，复用现有RDS MySQL | 实例版本、地域VPC、账号、连接池、迁移、权限、容量和备份核对；禁止客户端直连 |
| 文件存储 | 阿里云OSS私有Bucket | 地域、授权上传下载、原文及媒体生命周期、历史版本删除与对账通过 |
| 客户端持久化 | 默认无本地业务库与会话文件 | 内存队列上限、云durable ack、断网和崩溃缺口展示通过；离线磁盘缓存需单独变更 |
| 文档解析库 | 每种格式独立适配 | 中文、定位、表格、安全与许可证验证通过 |
| 本地脚本隔离 | AppContainer 与资源控制组合 | Python/MCP 运行可行，越权文件、网络及子进程测试通过 |
| 存储加密 | 独立加密适配，凭据由系统保护 | 数据库、原文、会话、备份和密钥恢复完整验证 |
| 安装渠道 | 签名 MSIX 优先 | 目标组织策略与干净机器升级回归通过 |
| 安卓与眼镜型号 | Kotlin/Compose，首款厂商 SDK | 实机设备选定，输入输出与保护链路验证通过 |

本文确立 Pi 与 C# WPF 的分工，但不将尚未验证的 SDK、模型或原生库包装成已完成选型。后续用 ADR 记录技术变更，用兼容报告记录实测结果，用 SRS 追踪功能与验收；三者职责分别为实现决策、验证证据与产品要求。

## 17 参考资料

以下资料用于核对上游能力与平台边界，具体依赖以发布时锁定版本为准。

1. [Pi 项目](https://github.com/earendil-works/pi)
2. [Pi SDK](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/sdk.md)
3. [Pi MCP](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/mcp.md)
4. [Pi Skills](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/skills.md)
5. [Pi 安全边界](https://github.com/earendil-works/pi/blob/main/SECURITY.md)
6. [WPF](https://learn.microsoft.com/en-us/dotnet/desktop/wpf/overview/)
7. [.NET 支持策略](https://dotnet.microsoft.com/en-us/platform/support/policy/dotnet-core)
8. [Windows 桌面技术选择](https://learn.microsoft.com/windows/apps/get-started/windows-developer-faq)
9. [应用进程回环](https://learn.microsoft.com/en-us/samples/microsoft/windows-classic-samples/applicationloopbackaudio-sample/)
10. [WASAPI 输出回环](https://learn.microsoft.com/en-us/windows/win32/coreaudio/loopback-recording)
11. [窗口内容保护接口](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-setwindowdisplayaffinity)
12. [AppContainer](https://learn.microsoft.com/en-us/windows/win32/secauthz/appcontainer-isolation)
13. [MySQL ngram全文解析](https://dev.mysql.com/doc/refman/8.4/en/fulltext-search-ngram.html)
14. [DashVector 与百炼语义检索](https://help.aliyun.com/zh/document_detail/2510234.html)
15. [MSIX 桌面打包](https://learn.microsoft.com/en-us/windows/msix/desktop/desktop-to-uwp-packaging-dot-net)
16. [Jetpack Compose](https://developer.android.com/compose)
17. [百炼向量与重排序模型](https://help.aliyun.com/zh/model-studio/embedding-rerank-model)
18. [Embedding 同步 API](https://help.aliyun.com/zh/model-studio/text-embedding-synchronous-api)
19. [Rerank API](https://help.aliyun.com/zh/model-studio/text-rerank-api)
20. [DashVector 计费](https://help.aliyun.com/zh/document_detail/2510232.html)
21. [OpenSearch 文本向量混合查询](https://help.aliyun.com/zh/open-search/vector-search-edition/vector-text-hybrid-query)
22. [OpenSearch 对接百炼模型](https://help.aliyun.com/zh/open-search/configure-model-studio-embedding)
23. [RDS MySQL连接地址与网络](https://www.alibabacloud.com/help/en/rds/apsaradb-rds-for-mysql/view-and-change-the-internal-and-public-endpoints-and-port-numbers-of-an-apsaradb-rds-for-mysql-instance)
24. [阿里云OSS](https://help.aliyun.com/zh/oss/user-guide/what-is-oss)
