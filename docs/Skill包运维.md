# Skill 包运维

在隔离环境迁移并核验 v29。给 API 账号授予 `skill_packages` 和 `skill_package_versions` 的 `SELECT`、`INSERT`、`UPDATE`，并允许 ECS 角色读写私有 OSS 下的 `skills/packages/`。沿用知识库的 OSS 配置和本机 ClamAV 配置 `knowledge.clamdPort`。后台查看需 SYSTEM `extension.manage` 及 `admin.console.enter`；导入、启用、回退或停用还需 `config.read` 和 `config.publish`。桌面使用者须是会议所有者，持有 `meeting.read`、`extension.execute`，且属于开放的租户。

ZIP 根目录放 `manifest.json` 和 `SKILL.md`。以下是只含参考文件的最小清单：

```json
{
  "id": "meeting-style",
  "version": "1.0.0",
  "title": "会议格式参考",
  "description": "提供统一的说明格式",
  "platform": "any",
  "triggers": ["会议格式"],
  "references": ["references/example.md"],
  "assets": [],
  "permissions": ["read-references"]
}
```

参考文件只接受 UTF-8 Markdown 或纯文本；声明的静态资产只允许 PNG、JPEG 或 WebP。ZIP 最大 2 MiB、展开总量最大 6 MiB，拒绝链接、越界路径、重名、隐藏内容、加密文件和压缩比异常。导入成功后在后台查看摘要与清单，选择版本，填写测试租户，确认启用。回退时选择以前核验过的版本并发布；停用会撤销读取。上次导入若停在「待完成导入」，用原始 ZIP 重试，不要重打包覆盖同一版本。

可选 Python 包仅允许 `platform: "windows"`、`scripts/*.py` 入口和 `execute-python` 声明。`dependencies.lock` 是 `{ "name": "包名", "version": "版本", "sha256": "离线制品 SHA-256" }` 数组，清单 `dependencyLockSha256` 必须与锁文件实际字节一致。部署端用 `SKILL_OFFLINE_DEPENDENCIES_B64` 注入经过审核的同格式 JSON 数组（UTF-8 后 Base64，默认空）。发现未批准的精确版本或哈希会拒绝导入和读取。当前不安装依赖、不运行 Python，也不提供从包任意读取资产或脚本的接口；这些功能需 E05 的隔离执行器与 Broker。

桌面问答仅发送显式选择中的 Skill 说明和勾选的参考文件。格式说明不会覆盖模型的证据、输出格式或权限规则。模型结果提交前复核授权；停用后恢复也不会恢复已经失效的问答。

`npm run test:skills:mysql -- 34373` 用隔离 MySQL、私有存储替身、扫描替身、模型替身和 .NET 客户端完成验证。Chrome 实测上传、导入后保持停用、按租户启用。目标环境仍需配置私有桶和角色、ClamAV、已批准的合成测试包、问答测试账号及模型额度，在实际部署上验证读写和撤权；共享 `wx` 未迁移。
