# Windows 隔离执行

`scripts/test-appcontainer.ps1 -PythonExe <信任的本机 Python 完整路径>` 会复制一份不含第三方 `site-packages` 的临时运行时，构建 ExecutionHost，执行内置探针，然后清理临时目录。现有 Python 安装不参与写入。ExecutionHost 目前没有接受用户代码的命令行入口。

ExecutionHost 给每次探针创建独立 AppContainer 配置，限制继承句柄，使用显式环境，先挂起启动，核对 AppContainer 令牌和 Job 成员资格后，才允许子进程运行。Job 限制为一个进程、256 MiB 内存，并限制 CPU 时间、墙钟、stdout 和 stderr。关闭、超限或取消都会终止任务。Windows 本机实测任务目录可写、目录外的测试文件不可读、运行时不可写、无法连接已监听的回环服务或创建子进程。

资源 Broker 的局部命名管道仅允许宿主和本次 AppContainer，Windows 同时拒绝远端连接。宿主预先建立客户端连接，只继承这一句柄。消息包含任务 ID、随机凭据、资源句柄和明确操作；本机 Python 已验证只有授权读取与一次授权写入成功。带路径、错任务、错凭据、错句柄或重放写入都被拒绝。Broker 当前只处理探针中的受控内存对象，不提供任意路径、网络或凭据访问。

待完成：发布并验证受信 Python 与离线依赖制品；将审核通过的 Skill 脚本及授权资源经 E02 绑定到执行；记录完成和清理可恢复状态；在干净 Windows 及目标安装包上复验。任何一项不满足时，第三方脚本执行保持关闭。Win32 参考：[进程启动属性](https://learn.microsoft.com/windows/win32/api/processthreadsapi/nf-processthreadsapi-updateprocthreadattribute)、[Job Object 分配](https://learn.microsoft.com/windows/win32/api/jobapi2/nf-jobapi2-assignprocesstojobobject)。
