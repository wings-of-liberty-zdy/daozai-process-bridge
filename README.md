# 岛仔进程桥接器（只读版）

给岛仔插件「进程管理器」提供本机进程快照的小型 HTTP 服务。只监听 `127.0.0.1:39778`，只读，不提供结束或修改任何进程的接口。

配套插件：`houdezaiwu.process-manager`（岛仔插件集市）。插件从本机回环地址读取这份快照并显示应用排行。

## 运行要求

- Windows 10 / 11
- Node.js 18 或更高版本（采集进程用系统自带的 Windows PowerShell 5.1，无需额外安装）

## 启动与停止

在本目录打开 PowerShell：

```powershell
node proc-bridge.mjs            # 前台运行，Ctrl+C 退出
wscript start-bridge.vbs        # 无窗口后台运行
node proc-bridge.mjs --status   # 查看是否在运行、端口和日志路径
node proc-bridge.mjs --stop     # 停止
node proc-bridge.mjs --once     # 采一次快照并打印占用前 12 的进程，用来验证能不能用
```

也可以双击 `start-bridge.cmd`（前台窗口）或 `install-autostart.vbs`（创建登录自启快捷方式，放在当前用户的「启动」文件夹，名字 `DaozaiProcessBridge.lnk`）。

## 接口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/procs` | 进程快照 JSON，见下方字段表 |
| GET | `/health` | `{ok, version, uptimeSec, snapshotAt, port, collector, stats}` |

没有其它接口。`POST /kill` 在只读版中不存在，返回 404。

`/procs` 字段：

| 字段 | 含义 |
| --- | --- |
| `at` | 快照时间（Unix 毫秒） |
| `cores` | 逻辑处理器数 |
| `cpu` | 全机 CPU 占用百分比（自上次采样的增量） |
| `mem.usedPct` / `mem.usedMB` / `mem.totalMB` | 物理内存使用 |
| `count` | 本次返回的进程数（默认最多 600 个，按内存降序截取） |
| `procs[].pid` | 进程 ID |
| `procs[].ppid` | 父进程 ID（每 5 秒刷新一次） |
| `procs[].name` | 进程名（不含 `.exe`） |
| `procs[].memMB` | 工作集内存（MB） |
| `procs[].cpuPct` | 单个进程的 CPU 占用百分比；读不到为 `-1` |
| `procs[].protected` | 系统关键进程或系统空闲进程等受保护标记 |

采样间隔 1.5 秒（`config.json` 的 `refreshMs`）。CPU 百分比是两次采样之间的增量除以时间与核心数，属于瞬时值。

## 配置（`config.json`）

```json
{
  "port": 39778,
  "maxProcs": 600,
  "refreshMs": 1500,
  "requireToken": false
}
```

- `port`：监听端口，默认 39778。改端口后需要在岛仔插件详情里重新授权对应的回环地址（如 `http://127.0.0.1:39779/procs`）。
- `maxProcs`：最多返回多少个进程（按内存降序）。
- `refreshMs`：采集周期（毫秒）。
- `requireToken`：`true` 时要求请求带 `Authorization: Bearer <token.txt 内容>`（插件清单还需声明 `loopbackBearer` 才会出现令牌输入栏；本插件默认 `false`，不需要令牌）。

## 权限与安全

- 只绑定 `127.0.0.1`，不监听外网网卡。
- 拒绝任何带 `Origin` 或 `Sec-Fetch-Site` 头的请求（防止网页通过回环地址读取进程清单）。
- 不联网、不上传任何数据；所有数据只在内存和本机回环里。
- 默认不需要令牌（`config.json` 已说明）。首次启动会在本目录生成 `token.txt`，即使不校验也会生成，用于以后开启 `requireToken`。

## 常见问题

| 看到的情况 | 处理 |
| --- | --- |
| 插件显示「数据源失联」 | 桥接器没在跑，或端口被改了。`node proc-bridge.mjs --status` 看一下，再 `wscript start-bridge.vbs` 启动 |
| `--status` 说在运行但端口连不上 | 重启后 PID 被别的程序复用了（Windows 常见）。本版本会核对进程名是不是 `node.exe`，不会误判；老版本删掉 `proc-bridge.pid` 再启动 |
| 采集器一直起不来 | 检查 Windows PowerShell 5.1 是否可用：`powershell -NoProfile -Command "Get-Process | Select-Object -First 1"` |
| 改了端口 | 在岛仔「设置 → 插件 → 已安装 → 进程管理器 → 授权数据源」里填新地址 `http://127.0.0.1:<端口>/procs` |

## 许可

MIT，见 `LICENSE`。
