# 远程 MCP 工具运维

先在隔离环境迁移到 v28 并运行 `npm run db:verify`、`npm run config:seed`、`npm run permissions:seed`。给 API 数据库账号授予 `mcp_catalog_heads` 的 `SELECT`、`INSERT`、`UPDATE`，所有实例连接同一主库。后台查看和探测需要 SYSTEM 的 `admin.console.enter`、`extension.manage`；发布还需要 `config.read`、`config.publish`。运行工具的用户必须拥有会议并具有 `meeting.read` 和 `extension.execute`，且属于工具服务配置的租户。指定这些权限和初次委派时使用目标环境受控的授权流程。

1. 在后台「远程工具」登记服务：`{ "servers": [{ "id": "demo", "url": "https://tools.example.com/mcp", "enabled": false, "tenantIds": ["test-tenant"], "tools": [] }] }`。新服务、换地址或换凭据引用时必须先停用再探测。端点须为明确的 HTTPS 公网域名、默认端口，不含账号、查询参数或片段。连接会拒绝非公网 DNS 结果和重定向，并验证 TLS 证书。
2. 如果目标需要 Bearer，在每个 API 的受控环境中注入 `MCP_BEARER_BINDINGS_B64`：其内容是 UTF-8 JSON 的 Base64，如 `{ "demo-key": { "url": "https://tools.example.com/mcp", "bearer": "<由部署系统注入>" } }`。在服务配置只填 `credentialRef: "demo-key"`，引用必须与完整 URL 匹配。Base64 是编码格式；实际值应存在部署密钥存储，别将令牌放到配置发布、日志、代码或命令历史中。轮换后重启读取新值。
3. 探测只执行握手和目录发现。展开工具看输入、输出和摘要。只为实际需要的租户开放单项工具，在 `tools` 中填写 `name`、`fingerprint`、`effect`（`READ` 或 `WRITE_EXTERNAL`）及 `costMicros`（十进制字符串，例如 `"0"`）。付费工具另填 `billing: { "provider": "…", "product": "…" }`，并设不为零的最高预留费用。远端自报的风险提示不决定权限。确认后把 `enabled` 改为 `true` 并发布。
4. Windows 桌面打开测试会议，选择可用远端工具，填写合成参数并预览。预览展示完整参数、目标及费用上限。显式确认后只发送一次；看到结果不明时，按执行 ID、时间和已确认参数，请供应商通过工作区记录核对，费用另走现有对账。

协议协商支持 `2025-11-25`、`2025-06-18` 和 `2025-03-26` 的 Streamable HTTP。连接断开退避 1、2、4、8、16 秒，耗尽后可手工重试；通知触发刷新，服务不提供通知流时定期核对。当前每服务同数据库最多两个并行工具调用。输出最多 256 KiB；有输出 Schema 时验证结构化结果，否则仅接收文本内容。远端要求任务模式、超大目录中无法完整审核的项、递归及引用式 Schema 目前不支持。MCP 标准调用没有通用的事后结果查询方式，结果不明时保留记录，不自动重发。普通配置回退保留当前 MCP 配置；要停用服务，应明确发布停用或移除。被远端接受的请求无法通过本地停用撤回。

本地验证命令：`npm run test:mcp:mysql -- 34373`（独立 MySQL、两实例、合成 MCP 服务、真实 .NET 客户端）。Chrome 已验证后台探测、展开 Schema、确认发布并进入可用状态。实际验收需要获准的真实 MCP 端点、最小权限测试令牌和测试租户；收费工具还需测试额度及供应商账单。不要在共享 `wx` 进行验证。协议参考：[Streamable HTTP](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports) 和 [Tools](https://modelcontextprotocol.io/specification/2025-11-25/server/tools)。
