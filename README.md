# 岛仔进程桥接器（只读版）

给岛仔插件「进程管理器」提供本机进程快照的小型 HTTP 服务。只监听 `127.0.0.1:39778`，只读，不提供结束或修改任何进程的接口。

配套插件：`houdezaiwu.process-manager`（岛仔插件集市）。插件从本机回环地址读取这份快照并显示应用排行。

## 运行要求

- Windows 10 / 11
- Node.js 18 或更高版本（采集进程用系统自带的 Windows PowerShell 5.1，无需管理员权限，也不改动执行策略）

## 启动与停止

在本目录打开 PowerShell：

```powershell
node proc-bridge.mjs            # 前台运行，Ctrl+C 退出
wscript start-bridge.vbs        # 无窗口后台运行
node proc-bridge.mjs --url      # 打印带令牌的授权地址，粘到岛仔「授权数据源」
node proc-bridge.mjs --status   # 查看是否在运行、pid、实例 ID、端口和日志路径
node proc-bridge.mjs --stop     # 停止（只在 /health 握手确认身份后才结束进程）
node proc-bridge.mjs --once     # 采一次快照并打印占用前 12 的进程，用来验证能不能用
```

也可以双击 `start-bridge.cmd`（前台窗口）或 `install-autostart.vbs`（创建登录自启快捷方式，放在当前用户的「启动」文件夹，名字 `DaozaiProcessBridge.lnk`）。`start-bridge.vbs` 只是用 `wscript.exe` 运行 `node`，不需要管理员权限，也不带 `-ExecutionPolicy Bypass`。

所有命令都支持 `--port <端口>` 覆盖 `config.json` 里的端口（例如 `node proc-bridge.mjs --port 39790`）。

## 配对令牌（默认开启）

进程清单属于本机隐私数据，回环地址不等于调用者已授权，所以默认要求令牌（`config.json` 的 `requireToken: true`）：

- 首次启动会在本目录生成 `token.txt`（32 位随机十六进制）。`node proc-bridge.mjs --token` 可打印它。
- 调用 `GET /procs` / `GET /health` 需带 `Authorization: Bearer <令牌>`。
- 只读插件拿不到宿主注入的 Bearer 头（宿主清单里 `loopbackBearer` 只能和 `source.write` 一起声明），所以也接受把令牌放在授权地址的查询参数里：`http://127.0.0.1:39778/procs?token=<令牌>`。`node proc-bridge.mjs --url` 会直接打印这条地址。`/procs` 只接受 `token` 这一个查询参数，其它参数返回 400。

## 接口

| 方法 | 路径 | 鉴权 | 说明 |
| --- | --- | --- | --- |
| GET | `/procs` | 需要 | 进程快照 JSON，见下方字段表 |
| GET | `/health` | 需要 | `{ok, version, pid, instance, startedAt, uptimeSec, snapshotAt, snapshotAgeMs, port, collector, requireToken, stats}` |

只接受这两个固定 GET 路径（不做前缀匹配）；`POST` 等非 GET 方法返回 405；`POST /kill` 在只读版中不存在。

`/procs` 字段：

| 字段 | 含义 |
| --- | --- |
| `at` | 快照时间（Unix 毫秒，采集器时钟） |
| `cores` | 逻辑处理器数 |
| `cpuReady` | 是否已经有可比较的 CPU 采样（第一次采样为 `false`，此时 `cpu` 为 `null`） |
| `cpu` | 全机 CPU 占用百分比（两次采样之间的增量）；未就绪时为 `null`，不能当 0% |
| `mem.usedPct` / `mem.usedMB` / `mem.totalMB` | 物理内存使用；`totalMB` 为 0 表示无效 |
| `count` | 本次返回的进程数（默认最多 600 个，按内存降序截取） |
| `procs[].pid` | 进程 ID |
| `procs[].ppid` | 父进程 ID（每 5 秒刷新一次） |
| `procs[].name` | 进程名（不含 `.exe`） |
| `procs[].memMB` | 工作集内存（MB） |
| `procs[].cpuPct` | 单个进程的 CPU 占用百分比；读不到为 `-1` |
| `procs[].protected` | 系统关键进程或系统空闲进程等受保护标记 |

采样间隔 1.5 秒（`config.json` 的 `refreshMs`）。

### 快照读不到新数据时

- `/procs` 最多等 4 秒采集器；拿不到新快照就返回 **503** `{ok:false, code:"collector_unavailable", message}`，**不会把旧快照当实时数据返回**。
- 采集请求按先后顺序排队；某次请求超时后，它迟到的回复会被丢弃，不会错配给下一个请求。等待队列最多 4 个，**队列满时不再登记、也不向采集器发送 `snap`**（不会再出现「没有等待者的请求」）。
- 每次启动采集器都有一个递增的 generation：子进程退出后，它残留的 stdout 和事件一律忽略，不会消费新采集器队列里的回复。
- 同一时刻只保留一个在途采集请求：慢的时候后来的调用直接合并到同一个 Promise，不再在后面排队积压。
- 采集器退出后 2 秒自动重启，恢复后 `/procs` 重新返回 200。
- 第一次采样 `cpuReady:false`、`cpu:null`，每个进程的 `cpuPct` 为 `-1`；第二次起才有真实的 CPU 数值。

## 配置（`config.json`）

```json
{
  "port": 39778,
  "maxProcs": 600,
  "refreshMs": 1500,
  "requireToken": true
}
```

- `port`：监听端口，默认 39778。改端口后需要在岛仔插件详情里重新授权对应地址（`node proc-bridge.mjs --port 39779 --url` 会给出完整地址）。
- `maxProcs`：最多返回多少个进程（按内存降序）。
- `refreshMs`：采集周期（毫秒）。
- `requireToken`：默认 `true`。设为 `false` 可去掉令牌校验，但不建议在共享电脑上这样做。

## 权限与安全

- 只绑定 `127.0.0.1`，不监听外网网卡。
- 默认要求配对令牌（Bearer 头或 `?token=` 查询参数），比较使用常量时间。
- 校验 `Host` 必须是 `127.0.0.1:<端口>`、`localhost:<端口>` 或 `[::1]:<端口>`，防 DNS 重绑定。
- 只接受固定的 `GET /procs` 与 `GET /health`，`/procs` 只允许 `token` 这一个查询参数。
- 拒绝任何带 `Origin` 或 `Sec-Fetch-Site` 头的请求（浏览器来源）。
- 不联网、不上传任何数据；所有数据只在内存和本机回环里。

### 关于 `?token=` 的隐私提醒

宿主（岛仔 0.6.81）会把只读回环 URL 完整保存在授权记录里，设置弹窗和悬停提示会显示整条地址（含 `?token=`）。**它不是宿主的安全凭据栏位**（`loopbackBearer` 只能和 `source.write: loopback` 一起声明，只读插件用不了）：

- 令牌只在本机使用，**请不要截图、录屏或把授权地址发给别人**；
- 要更换令牌：停止桥接器 → 删除本目录的 `token.txt` → 重新启动（生成新令牌）→ 用 `node proc-bridge.mjs --url` 取新地址，回到岛仔「授权数据源」重新粘贴保存（旧地址随之失效）；
- 令牌不写入任何日志；桥接器也不记录请求 URL。

### 停止与身份确认

`proc-bridge.pid` 是 JSON：`{pid, instance, port, startedAt}`，其中 `instance` 是每次启动随机生成的实例 ID。`--status`、`--stop` 和启动时的重复实例检查都会先请求 `/health`，只有返回的 `pid` 和 `instance` 与 pid 文件一致才认为「这是我们的桥接器」：

- 重启后 PID 被别的 Node 应用复用、或 pid 文件被改错时，`--stop` 会说明「无法确认……没有结束任何进程」并以退出码 1 结束，**不会杀掉那个进程**；
- 停止请求（`stop.request`）里写着实例 ID，只认发给本实例的请求，旧实例残留的停止文件不会停掉新实例；
- **只做合作式停止，没有任何 PID 强杀分支**：发出停止请求后最多等 5 秒，桥接器自己退出即成功；超时只回报「未确认桥接器退出，未强制结束任何进程」并退出 1，由用户按 Ctrl+C 或用任务管理器处理。这样即使握手之后进程已退出、PID 被系统复用，也不会错误地结束别的进程。

## 测试

```powershell
node --test tests/*.test.mjs
```

共 15 个用例（纯离线、用临时目录 + 随机端口，不碰本机 39778 上正在用的桥接器）：

- `tests/pending-queue.test.mjs`：请求排队、超时后迟到旧帧被丢弃、采集器退出清空等待、队列满不登记；**回归：满队列 → 4 次超时占位 → 迟到回复被丢弃 → 恢复后第 7 次拿到自己的帧**；**回归：`askCollectorFrame` 只在成功登记后才写 `snap`，满队列不写**；写入失败立即释放等待者；
- `tests/collector.test.mjs`：第一次采样 `cpuReady=false`/`cpu=null`、第二次起有数字；
- `tests/bridge.test.mjs`：无令牌/错令牌 401、错误 Host 403、浏览器来源 403、非固定路径 404/400、`POST` 405、`?token=` 能读；`/procs` 正常 200 → 采集器被杀后 503（不是旧快照）→ 自动恢复 200（子程序退出回归）；`--stop` 正常停止；重启后实例 ID 变化；**过期 pid 指向另一个 Node 应用时 `--stop` 拒绝执行且该应用存活**；**握手成功但对方不理会 stop.request 时 `--stop` 5 秒后退出 1、不强制结束它（假实例仍存活）**。

## 常见问题

| 看到的情况 | 处理 |
| --- | --- |
| 插件显示「数据源失联」 | 桥接器没在跑，或端口被改了。`node proc-bridge.mjs --status` 看一下，再 `wscript start-bridge.vbs` 启动 |
| 岛仔授权框里只有地址输入框、没有令牌栏 | 正常。只读插件用不了宿主的 `loopbackBearer`，请把 `node proc-bridge.mjs --url` 打印的完整地址（含 `?token=`）粘贴进去 |
| 插件显示「进程数据暂不可用」 | 地址或令牌不对，或者采集器暂时没返回数据（看 `proc-bridge.log`）。`node proc-bridge.mjs --url` 重新复制地址 |
| 插件显示「快照已过期」 | 桥接器在跑但采集器长时间没出新数据，检查 PowerShell 是否被杀或卡住 |
| `--status` 说在运行但端口连不上 | 不会发生；`--status` 通过 `/health` 握手确认，不会再只凭 PID |
| 改了端口 | 在岛仔「设置 → 插件 → 已安装 → 进程管理器 → 授权数据源」里填 `node proc-bridge.mjs --port <端口> --url` 给出的地址 |
| 采集器一直起不来 | 检查 Windows PowerShell 5.1 是否可用：`powershell -NoProfile -Command "Get-Process | Select-Object -First 1"` |

## 许可

MIT，见 `LICENSE`。
