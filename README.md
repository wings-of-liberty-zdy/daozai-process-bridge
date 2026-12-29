# 岛仔进程桥接器（v2.0.1 · 只读排行 + 结束进程）

给岛仔插件「进程管理器」提供本机进程快照（`GET /procs`）和强制结束进程（`POST /kill`）的小型 HTTP 服务。只监听 `127.0.0.1:39778`，默认要求配对令牌。

v2.0.0 在只读版 v1.0.2（已通过审核并上架）的基础上加回「结束进程」；v1.0.2 的全部修复都保留：令牌默认开启、Host / 固定路径 / 浏览器来源校验、实例握手停止（无 PID 强杀）、采集队列 generation 隔离与在途请求合并、首次 CPU 不显示假 0%、快照失败返回 503。v2.0.1 只增加了 `quick-start.cmd` / `quick-start.mjs` / `stop-bridge.cmd` 和 `USAGE.md`（桥接器代码与 v2.0.0 相同）。

配套插件：`houdezaiwu.process-manager` 2.0.0（岛仔插件集市，写权限需单独审核）。

## 三步上手（推荐）

1. 解压后**双击 `quick-start.cmd`**：没有 Node.js 时会尝试用 winget 装 Node.js LTS；然后后台启动桥接器并把配对令牌复制到剪贴板。
2. 岛仔 → 设置 → 插件 → 已安装 → 进程管理器 → 授权数据源：地址 `http://127.0.0.1:39778/procs`，配对令牌 Ctrl+V 粘贴（或手动复制 `token.txt`）→ 保存。
3. 展开岛仔状态页：点应用一行 → 点「确认」结束；或输入序号 / 应用名 → 点「结束」→「确认」。

完整图文步骤见 [`USAGE.md`](USAGE.md)。要停止桥接器：双击 `stop-bridge.cmd`。

## 运行要求

- Windows 10 / 11
- Node.js 18 或更高版本（采集进程用系统自带的 Windows PowerShell 5.1，无需管理员权限，也不改动执行策略）

## 启动与停止

在本目录打开 PowerShell：

```powershell
node proc-bridge.mjs            # 前台运行，Ctrl+C 退出
wscript start-bridge.vbs        # 无窗口后台运行
node proc-bridge.mjs --token    # 打印配对令牌（token.txt 的内容）
node proc-bridge.mjs --status   # 查看是否在运行、pid、实例 ID、端口和日志路径
node proc-bridge.mjs --stop     # 停止（只在 /health 握手确认身份后发送停止请求）
node proc-bridge.mjs --once     # 采一次快照并打印占用前 12 的进程
```

也可以双击 `start-bridge.cmd`（前台窗口）或 `install-autostart.vbs`（创建登录自启快捷方式）。所有命令都支持 `--port <端口>` 覆盖 `config.json` 里的端口。

## 配对令牌（默认开启，/kill 始终要求）

进程清单属于本机隐私数据，结束进程更是写操作，所以默认要求令牌（`config.json` 的 `requireToken: true`）：

- 首次启动会在本目录生成 `token.txt`（32 位随机十六进制）。`node proc-bridge.mjs --token` 可打印它。
- `GET /procs`、`GET /health` 需带 `Authorization: Bearer <令牌>`；`POST /kill` **无论 `requireToken` 怎么设置都要求**正确的 Bearer 令牌。
- 配套插件声明了 `loopbackBearer: true`：用户在岛仔「授权数据源」填地址 `http://127.0.0.1:39778/procs` 和令牌，宿主把它存进 Windows 凭据管理器，给 GET 和 POST 自动注入 `Authorization`。
- 桥接器**不接受**把令牌放在 URL 查询参数里（带 `?` 的请求返回 400）。

## 接口

| 方法 | 路径 | 鉴权 | 说明 |
| --- | --- | --- | --- |
| GET | `/procs` | 需要（`requireToken: true` 时） | 进程快照 JSON，见下方字段表 |
| GET | `/health` | 同上 | `{ok, version, write, pid, instance, startedAt, uptimeSec, snapshotAt, snapshotAgeMs, port, collector, requireToken, stats}` |
| POST | `/kill` | **始终需要** | 结束进程，请求与回执见下 |

只接受这三个固定路径，不接受查询串；方法不对返回 405，未知路径 404。

### GET /procs 字段

| 字段 | 含义 |
| --- | --- |
| `at` | 快照时间（Unix 毫秒，采集器时钟） |
| `cores` | 逻辑处理器数 |
| `cpuReady` | 是否已经有可比较的 CPU 采样（第一次采样为 `false`，此时 `cpu` 为 `null`） |
| `cpu` | 全机 CPU 占用百分比；未就绪时为 `null`，不能当 0% |
| `mem.usedPct` / `mem.usedMB` / `mem.totalMB` | 物理内存使用；`totalMB` 为 0 表示无效 |
| `count` | 本次返回的进程数（默认最多 600 个，按内存降序截取） |
| `procs[].pid` / `ppid` / `name` / `memMB` / `cpuPct` / `protected` | PID、父 PID、进程名、工作集内存、单进程 CPU（读不到为 -1）、受保护标记 |

采样间隔 1.5 秒（`config.json` 的 `refreshMs`）。

### POST /kill

请求头：`Content-Type: application/json`、`Authorization: Bearer <令牌>`、`Host` 为本机回环地址加本端口；请求体不超过 8 KiB。

```json
{ "name": "vivaldi", "pids": [1234], "group": [1234, 1235, 1236] }
```

- `name`：要结束的应用名（不带 `.exe`，大小写不敏感）。必须与快照里这些 PID 当前的进程名一致，否则拒绝。
- `pids`：要结束的 PID 列表（1–64 个）。树杀时只放根 PID。
- `group`：可选，整组进程的 PID（只用于回执里的数量）。
- 回执：`{ok, name, killed, total, message, results:[{pid, name?, ok, message}]}`；`message` 形如 `已结束 vivaldi（12 个进程）`。部分失败时 `ok` 为 `done > 0`，`message` 为 `已结束 xxx 3/12 个进程`。

拒绝的情况（都不调用 taskkill）：PID 为 0 或 ≤ 4；`pid === 桥接器自身或其父进程`；快照 `protected` 为真的进程（`lsass`、`csrss`、`winlogon`、`svchost`、`explorer`、`MsMpEng`、安全服务等）；`daozai.exe`（`allowKillDaozai` 默认 `false`）；PID 当前进程名与 `name` 不符（防 PID 复用）；快照不可用（503）。

## 快照读不到新数据时

- `/procs` 最多等 4 秒采集器；拿不到新快照就返回 **503** `{ok:false, code:"collector_unavailable"}`，不会把旧快照当实时数据返回。
- 采集请求先进先出排队；超时请求的迟到回复被丢弃；**队列满时不再登记、也不向采集器发送 `snap`**；等待队列上限 4。
- 每次启动采集器有递增的 generation，旧子进程残留的 stdout / 事件一律忽略。
- 同一时刻只有一个在途采集请求（`inflight` 合并）。
- 采集器退出后 2 秒自动重启。
- 第一次采样 `cpuReady:false`、`cpu:null`、每进程 `cpuPct:-1`；第二次起才有真实 CPU 数值。

## 配置（`config.json`）

```json
{
  "port": 39778,
  "maxProcs": 600,
  "refreshMs": 1500,
  "requireToken": true,
  "killTree": true,
  "allowKillDaozai": false
}
```

- `port`：监听端口，默认 39778。
- `maxProcs`：最多返回多少个进程（按内存降序）。
- `refreshMs`：采集周期（毫秒），也是 `/kill` 核对进程名可用的快照最大年龄。
- `requireToken`：读接口是否要求令牌，默认 `true`；**`/kill` 始终要求令牌，不受这一项影响**。
- `killTree`：`true` 时 `taskkill` 带 `/T`，连同子进程一起结束（树杀）。
- `allowKillDaozai`：默认 `false`，不允许结束 `daozai.exe`。

## 权限与安全

- 只绑定 `127.0.0.1`，不监听外网网卡。
- 默认要求配对令牌，比较使用常量时间；不接受查询参数形式的令牌。
- 校验 `Host` 必须是 `127.0.0.1:<端口>`、`localhost:<端口>` 或 `[::1]:<端口>`，防 DNS 重绑定。
- 只接受固定的 `GET /procs`、`GET /health`、`POST /kill`；拒绝任何带 `Origin` 或 `Sec-Fetch-Site` 头的请求（浏览器来源）；`/kill` 只接受 `application/json` 且请求体 ≤ 8 KiB。
- 结束进程前核对 PID→进程名（快照年龄 ≤ `refreshMs`），保护名单之外还拒绝岛仔、桥接器自身及其父进程；批量 `/IM` 只在请求 PID 集合恰为该名字全部进程时使用。
- 不联网、不上传任何数据；所有数据只在内存和本机回环里。日志只记 `kill name=… ok=… pids=…` 和启动/退出事件。

### 停止与身份确认

`proc-bridge.pid` 是 JSON：`{pid, instance, port, startedAt}`。`--status`、`--stop` 和启动时的重复实例检查都会先请求 `/health`，只有返回的 `pid` 和 `instance` 与 pid 文件一致才认为「这是我们的桥接器」；身份无法证明时 `--stop` 不会发停止请求。

`--stop` 只做合作式停止：握手成功后写入带实例 ID 的 `stop.request`，由桥接器自己退出；最多等 5 秒，超时只回报「未确认桥接器退出，未强制结束任何进程」并退出 1。**源码里没有 PID 强杀分支**（`process.kill` 只用于 `process.kill(pid, 0)` 存在性检查）。

## 测试

```powershell
node --test tests/*.test.mjs
```

共 **19 个用例**（纯离线、临时目录 + 随机端口，不碰本机 39778 上正在用的桥接器，也不碰任何真实应用；结束测试只用测试自己派生的 `node -e` 子进程和 `dzapp-pmtest.exe`（复制自 `PING.EXE`））：

- `tests/pending-queue.test.mjs`（7）：排队、超时迟到帧丢弃、队列满不登记、满队列 → 迟到回覆 → 恢复、`askCollectorFrame` 满队列不写 `snap`、写失败释放、采集器退出清空；
- `tests/collector.test.mjs`（1）：首次 `cpuReady=false`/`cpu=null`，第二次起有数字；
- `tests/bridge.test.mjs`（11）：
  - 无令牌/错令牌 401、错误 Host 403、浏览器来源 403（含 POST）、非固定路径 404、查询串 400、`POST /procs` 405、`GET /kill` 405；
  - `/procs` 200 → 采集器被杀后 503 → 自动恢复 200；正常 `--stop`、重启后实例 ID 变化、过期 PID 指向另一个 Node 应用时 `--stop` 拒绝且该应用存活、握手成功但对方不理会 `stop.request` 时 `--stop` 超时退出 1 且不强杀；
  - `POST /kill` 鉴权与输入校验（无令牌 401、错误内容类型 415、坏 JSON 400、>8 KiB 413、空 PID / 65 个 PID 400）；
  - 拒绝桥接器自身、受保护系统进程、名字不符的 PID（都不调用 taskkill，进程仍存活）；
  - 结束自造的 `node -e` 测试进程（按根 PID）；按名称批量结束两个自造的 `dzapp-pmtest.exe`（`/IM` 路径）。

## 常见问题

| 看到的情况 | 处理 |
| --- | --- |
| 岛仔授权框里要填什么 | 地址 `http://127.0.0.1:39778/procs`；配对令牌填 `node proc-bridge.mjs --token` 打印的内容（也在 `token.txt` 里） |
| 插件显示「进程数据暂不可用」 | 桥接器没跑，或令牌不对（重新授权），或采集器暂时没出数据（看 `proc-bridge.log`） |
| 插件显示「快照已过期」 | 桥接器在跑但采集器长时间没出新数据 |
| 结束失败「PID 现在是 xxx」 | 该 PID 已被别的进程复用，桥接器拒绝执行；刷新后重新选中应用 |
| 结束回执超时 | 桥接器可能还在执行；待确认状态会保留，下一次刷新按进程是否还在判定 |
| 改了端口 | 在岛仔「授权数据源」里填新地址（`node proc-bridge.mjs --port <端口> --token` 取令牌） |

## 许可

MIT，见 `LICENSE`。
