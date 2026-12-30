# 进程管理器（控制版）· 使用说明（桥接器 v2.1.4）

适用：岛仔插件「进程管理器（控制版）」1.0.0（ID `houdezaiwu.process-manager-control`）+ 桥接器 v2.1.4。Windows 10 / 11。

## 最省事：不想去 GitHub → 在 PowerShell 里粘贴一行（国内镜像）

按 `Win + X` → 选「终端」或「Windows PowerShell」，粘贴下面这一行并回车（普通用户权限即可）：

```powershell
irm https://cdn.jsdelivr.net/gh/wings-of-liberty-zdy/daozai-process-bridge@v2.1.4/install.txt | iex
```

它会自动完成：

1. 从 **jsDelivr**（国内可达的 GitHub CDN 镜像）把桥接器文件下载到 `%LOCALAPPDATA%\DaozaiProcessBridge`（关键代码文件逐个校验 SHA-256）；
2. 你电脑已有 Node.js 18+ 就直接用；没有就从 **npmmirror 国内镜像**下载官方 Node.js v26.15.1 运行时（约 39 MB，校验 SHA-256；失败才回退 nodejs.org），只放到桥接器目录的 `runtime\node.exe`，**不装进系统、不改 PATH、不需要管理员权限**；
3. 在后台启动桥接器并确认就绪，然后问你要不要把配对令牌复制到剪贴板（输入 `Y` 回车 = 复制；直接回车 = 不复制）；
4. 最后告诉你回岛仔做什么：设置 → 插件 → 已安装 → 进程管理器（控制版）→ 授权数据源（地址默认 `http://127.0.0.1:39778/procs`）→ 配对令牌栏 `Ctrl + V` → 保存。

全程**不经过 github.com**，不用手动下载/解压/找令牌。以后重启电脑：再运行一次这条命令，或双击 `%LOCALAPPDATA%\DaozaiProcessBridge\quick-start.cmd`。

> 安装脚本内容开源于本仓库 `install.ps1`（`install.ps1`；网页入口 `install.txt` 是同一份内容，jsDelivr 以纯文本 utf-8 提供，`irm ... | iex` 不会乱码），关键文件的 SHA-256 钉在脚本里；不放心可以先在浏览器打开上面的链接看内容。

---

## 第一步：看你的电脑有没有 Node.js

在键盘上按 `Win + R`，输入 `cmd` 回车，在黑窗口里输入 `node -v` 回车：

- 看到 `v18` 或更高（如 `v20.x`、`v22.x`、`v26.x`）→ 走 **[有 Node 的指引](GUIDE-WITH-NODE.md)**（下载 50 KB 轻量包，约 3 分钟）。
- 提示「不是内部或外部命令」、版本低于 18、或你不确定 → 走 **[没有 Node 的指引](GUIDE-WITHOUT-NODE.md)**。推荐下载 **带运行时的完整包**（约 39 MB）：不用安装 Node、不需要管理员权限，解压后双击 `quick-start.cmd` 即可。

> Node.js 只是电脑上桥接器的运行环境，**岛仔插件本身不需要 Node**。一个端口的桥接器只能服务一版插件：控制版用 v2.1.4（或 v2.1.1）；只读版「进程管理器」1.0.0 用 v1.0.2，不要混用。

## 流程一眼看懂（两条路线只是「第 1 步怎么把桥接器跑起来」不同）

1. **岛仔装插件**：设置 → 插件 → 市场 → 搜「进程管理器（控制版）」→ 安装 → 启用 → 同意「本机写操作」权限。
2. **跑桥接器**：解压下载的包 → 双击 `quick-start.cmd`（自动选 Node：包内 `runtime\node.exe` 优先，其次系统 Node ≥18）→ 看到「✔ 桥接器已在后台启动」。
3. **拿令牌**：窗口问「要把配对令牌复制到剪贴板吗？」→ 输入 `Y` 回车；或直接回车后用记事本打开同目录 `token.txt` 复制 `dz2-…` 那一串。
4. **岛仔授权**：设置 → 插件 → 已安装 → 进程管理器（控制版）→ 授权数据源 → 地址默认 `http://127.0.0.1:39778/procs`（不要带 `?token=`）→ 配对令牌栏 `Ctrl + V` 粘贴 → 保存。
5. **用**：展开岛仔 → 点应用一行（只选中）→「结束所选」→ 30 秒内「确认」。

**安全性说明**：令牌默认不复制到剪贴板；只有你输入 `Y`（或运行 `node quick-start.mjs --copy`）才会复制。它等价于本机写权限，别截图、别分享，用完可按 `Win + V` 清除剪贴板历史。

## 结束应用时会发生什么

- 点行只是**选中**；「结束所选」把当时看到的那组实例（每个 PID 的进程名 + 创建时间 + 桥接器实例 ID）锁定为待确认；30 秒内「确认」时再核对（授权有效、桥接器实例未变、成员与每个实例的 PID / 名字 / 创建时间未变；仅采样时间 / CPU / 内存数字更新不算变化），任何一项不符就取消且**不提交**。
- 提交后只认执行器回执：成功 / 部分失败（如 10/12）/ 被拒绝或失败（附原因）/ 结果未知。**结果未知不会自动重发**，刷新看进程是否还在。没有回执时不会拿可能被截断的进程清单去推断「已结束」。
- 进程树合并会核对父子创建时间（父 `startedAt > 0`、子 `startedAt > 0` 且父 ≤ 子才合并；缺创建时间不合并、不能成为目标），防止 Windows 上 PPID 指向被重用的 PID 而把无关旧进程并进来。
- 受保护的系统进程（`svchost`、`explorer`、安全服务等）默认隐藏、不能结束；组里只要有一个受保护成员整组不能结束；`daozai.exe`、桥接器自身及其父进程也不能结束。
- 桥接器侧：`/kill` 只接受逐个 `{pid, name, startedAt}`（1–64 个，无 `/IM`、无 `/T`），`kill-executor.ps1` 在**同一次** PowerShell 运行里全量枚举 → 逐个核对保护名单 / 名字 / 创建时间（毫秒值完全相等）→ **任一不合格整体拒绝** → 全过后打开各自 OS 句柄（`Process.Handle`）同一对象再核对，再 `TerminateProcess(该句柄)` + `WaitForSingleObject(2000)`，数量只来自逐目标实际结果。技术细节见 [README.md](README.md)。

## 从只读版（旧「进程管理器」1.0.0）换到控制版

1. 岛仔 → 设置 → 插件 → 已安装 → 停用或卸载只读版「进程管理器」。
2. 停掉旧桥接器（`node proc-bridge.mjs --stop` 或关闭它的窗口）。
3. 解压 v2.1.4 的包并双击 `quick-start.cmd`。旧只读令牌（32 位十六进制）会被自动作废并生成新的 `dz2-…` 写入版令牌（`proc-bridge.log` 有记录）；旧令牌读、写都 401。
4. 安装控制版并同意本机写权限，按上面第 4 步授权：地址 `http://127.0.0.1:39778/procs`（不带 `?token=`）+ 新 `dz2-…` 令牌。

只读版 1.0.0 与桥接器 v1.0.2 继续留在集市，不受影响；只读版与新桥接器 v2.1.4 不兼容（旧 `?token=` 地址会 400），所以要用控制版就二选一。

## 日常

| 要做的事 | 怎么做 |
| --- | --- |
| 重启电脑后继续用 | 双击 `quick-start.cmd`（一秒左右显示已在运行）；想自动启动先运行一次 `install-autostart.vbs`（登录自启） |
| 停止桥接器 | 双击 `stop-bridge.cmd`（或 `node proc-bridge.mjs --stop`） |
| 查看状态 | `node proc-bridge.mjs --status`（或 `runtime\node.exe proc-bridge.mjs --status`） |
| 只复制令牌到剪贴板（明确选择） | `node quick-start.mjs --copy`（或 `runtime\node.exe quick-start.mjs --copy`）；也可以在 `quick-start.cmd` 的提问里输入 Y |
| 端口被占用 | `node proc-bridge.mjs --port 39779` 启动，岛仔授权地址改成 `http://127.0.0.1:39779/procs`，令牌取 `node proc-bridge.mjs --port 39779 --token`（同一目录的 `token.txt`） |
| 换令牌 | 停止桥接器 → 删除 `token.txt` → 重跑 `quick-start.cmd` → 重新在岛仔粘贴新令牌 |
| 查看桥接器日志 | 同目录 `proc-bridge.log` |

> 带运行时完整包的用户：把上面命令里的 `node` 换成 `runtime\node.exe` 即可（`quick-start.cmd` 会自动用包内运行时，不用手敲）。

## 自检

- `quick-start.cmd` 显示「✔ 桥接器已在后台启动」或「已经在运行」。
- 浏览器打开 `http://127.0.0.1:39778/health` 应返回含 `"app":"daozai-process-bridge"`、`"writeProtocol":2` 的 JSON（不需要令牌，也不含进程数据）。
- 岛仔显示「进程数据暂不可用」：桥接器没在跑，或令牌不对（回授权数据源重新粘贴）。
- 岛仔显示「桥接器版本过旧」：需要 v2.1.1 或 v2.1.4。
- 岛仔显示「快照已过期」：桥接器在跑但采集器很久没出新数据，看 `proc-bridge.log`。

## 隐私

配对令牌由岛仔存进 Windows 凭据管理器，不出现在授权地址里；但**它是能结束本机进程的写入令牌**：不要截图、不要发给别人，也不要随手放进剪贴板（`quick-start` 默认不复制，只有你按 Y 或 `--copy` 才复制）。

## 问题反馈

<https://github.com/wings-of-liberty-zdy/daozai-process-bridge/issues>，或在岛仔插件详情页点「反馈问题」。
