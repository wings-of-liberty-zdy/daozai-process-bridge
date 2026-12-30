# 岛仔进程桥接器（v2.1.4 · 只读排行 + 按实例核对结束进程）

给岛仔插件「进程管理器」提供本机进程快照（`GET /procs`）和强制结束进程（`POST /kill`）的小型 HTTP 服务。只监听 `127.0.0.1:39778`，默认要求配对令牌。

**v2.1.4 只改分发与入门（协议、结束逻辑与 v2.1.1/v2.1.2 完全相同）**：
- 新增 `install.ps1`（jsDelivr 纯文本入口 `install.txt` 为同一内容）：**国内镜像一键安装**。在 Windows PowerShell 里运行 `irm https://cdn.jsdelivr.net/gh/wings-of-liberty-zdy/daozai-process-bridge@v2.1.4/install.txt | iex`：从 jsDelivr 取桥接器文件（关键文件钉 SHA-256）→ 有系统 Node 18+ 就用，没有就从 npmmirror 下载官方 Node v26.15.1 运行时（SHA-256 校验，失败回退 nodejs.org）只放进 `%LOCALAPPDATA%\DaozaiProcessBridge\runtime\node.exe` → 启动 → 问一次是否复制令牌。不访问 github.com、不需要管理员权限。
- 两个 zip 下载包照旧提供（文件名/内容更新为 v2.1.4）。

**v2.1.2 起改的入门体验（协议、结束逻辑与 v2.1.1 完全相同）**：
- 新增两个下载包：**轻量包** `daozai-process-bridge-v2.1.4.zip`（约 50 KB，给已有 Node.js 18+ 的电脑）与**带运行时的完整包** `daozai-process-bridge-v2.1.4-win-x64-with-node.zip`（约 39 MB，内含官方 Node.js v26.15.1 的 `runtime\node.exe` 与 LICENSE，**不用装 Node、不需要管理员权限**，解压双击 `quick-start.cmd` 就用）。
- `quick-start.cmd`：优先用包内 `runtime\node.exe`，没有才找系统 `node`；没装 Node 时仍然只在你输入 Y 后才用 winget 装，失败/取消明确报错。`quick-start.mjs` 启动后**主动问一次**「要把配对令牌复制到剪贴板吗？输入 Y 回车 = 复制；直接回车 = 不复制」——复制只在你明确回答 Y（或 `--copy`）时发生，默认不复制。
- 指引拆成两条：[有 Node 的指引](GUIDE-WITH-NODE.md)（3 步）/ [没有 Node 的指引](GUIDE-WITHOUT-NODE.md)（方案 A 带运行时包 或 方案 B 自己装一次 Node）。总说明见 [USAGE.md](USAGE.md)。

v2.1.1 按写权限审核意见重做：
- **不再有按名字批量（`/IM`）**，也不再用 `/T` 隐式带上子进程。`/kill` 只接受逐个目标 `{pid, name, startedAt}`。
- **逐实例核对**：`kill-executor.ps1` 在同一次 PowerShell 运行里全量枚举进程（不受 `/procs` 截断影响）→ 对每个目标核对保护规则与实例身份（PID + 进程名 + 创建时间）→ **任何一个不合格就整体拒绝、什么也不结束** → 全部通过后打开该实例的 OS 句柄（`Process.Handle`），用同一个对象再核对名字与创建时间，再对**这个句柄** `TerminateProcess` + `WaitForSingleObject(2000)` 确认退出（不用 `Process.Kill()`，PID 被复用也打不到别的实例）。
- **创建时间必须完全相等**（v2.1.1）：采集器和执行器都用 `Process.StartTime` 的 `ToUnixTimeMilliseconds()`（同源、同为毫秒截断），不再有 0.8 秒容差；任何差异或读不到都拒绝。
- **快照时间不是身份**（v2.1.1）：宿主每个动作前可能重新 GET `/procs`，`at` / CPU / 内存数字会变；插件只按「桥接器实例 + 组成员与每个实例的 pid/name/startedAt」核对目标，仅这些数字更新不会取消选中或待确认。
- **只信执行器回执**（v2.1.1）：提交后没收到回执（含离线等待）超时 8 秒 → 结果未知并清掉 submitting，**不会**用可能被 `maxProcs` 截断的 `/procs` 去推断「已结束」；回执必须 `verified:true` 且 `results` 的 PID 与本次 `targets` 完全一致才当作成功/部分/失败。
- **回执只来自实际结果**：`state` 为 `done` / `partial` / `failed` / `rejected` / `unknown`；`killed` / `total` 来自逐目标结果，不再信任请求端的任何数量。
- **令牌迁移**：写入版令牌是 `dz2-<32位十六进制>`。旧只读版（v1.0.2）留下的 32 位旧令牌曾出现在授权 URL 里，升级后**自动作废并生成新的写入版令牌**，必须在岛仔里用新令牌重新授权（旧读授权不会变成写授权）。
- `/health` 不再要求令牌（不含进程数据），供快捷启动先核对实例身份；`/procs` 仍需令牌，且多了 `instance`（桥接器实例 ID）；每个进程多了 `startedAt`（创建时间，Unix 毫秒）。
- `quick-start` 不再自动把令牌复制到剪贴板：默认只提示从 `token.txt` 手动复制；确实要复制由用户明确运行 `node quick-start.mjs --copy`。健康探测不带令牌，并先核对 `/health` 的 `pid + instance` 与 `proc-bridge.pid` 一致才认为在运行。

## 两条上手路线

| 你的电脑 | 下载哪个包 | 看哪份指引 |
| --- | --- | --- |
| 已有 Node.js 18+（`node -v` ≥ v18） | 轻量包 `daozai-process-bridge-v2.1.4.zip` | [GUIDE-WITH-NODE.md](GUIDE-WITH-NODE.md) |
| 没有 Node / 不确定 / 不想装 | 带运行时完整包 `daozai-process-bridge-v2.1.4-win-x64-with-node.zip`（内含 `runtime\node.exe`，免安装） | [GUIDE-WITHOUT-NODE.md](GUIDE-WITHOUT-NODE.md) |

两条路线在「桥接器跑起来」之后完全一样：`quick-start.cmd` 显示「✔ 桥接器已在后台启动」→ 问是否复制令牌时输入 `Y` 回车（或回车后从 `token.txt` 手动复制）→ 岛仔 → 设置 → 插件 → 已安装 → 进程管理器（控制版）→ 授权数据源：地址 `http://127.0.0.1:39778/procs` + 粘贴 `dz2-…` → 保存 → 展开状态页 → 点应用一行（只选中）→「结束所选」→ 30 秒内「确认」。

总说明见 [`USAGE.md`](USAGE.md)。要停止桥接器：双击 `stop-bridge.cmd`。

## 运行要求

- Windows 10 / 11
- 轻量包需要 Node.js 18 或更高版本；带运行时完整包已内含官方 Node.js v26.15.1 win-x64 的 `node.exe`，不用另装
- 采集与执行器用系统自带的 Windows PowerShell 5.1，无需管理员权限，也不改动执行策略

## 启动与停止

在本目录打开 PowerShell：

```powershell
node proc-bridge.mjs            # 前台运行，Ctrl+C 退出
wscript start-bridge.vbs        # 无窗口后台运行
node quick-start.mjs            # 一键：后台启动 + 确认健康 + 打印令牌位置；会问是否复制令牌（默认不复制，输入 Y 才复制）
node quick-start.mjs --copy     # 同上，并由你明确要求把令牌复制进剪贴板（不再询问）
node proc-bridge.mjs --token    # 打印配对令牌（token.txt 的内容）
node proc-bridge.mjs --status   # 查看是否在运行、pid、实例 ID、端口和日志路径
node proc-bridge.mjs --stop     # 停止（只在 /health 握手确认身份后发送停止请求）
node proc-bridge.mjs --once     # 采一次快照并打印占用前 12 的进程
```

所有命令都支持 `--port <端口>` 覆盖 `config.json` 里的端口。

## 配对令牌与迁移

- 首次启动会在本目录生成 `token.txt`，格式 `dz2-[0-9a-f]{32}`（写入版令牌）。
- `GET /procs` 在 `requireToken: true`（默认）时需带 `Authorization: Bearer <令牌>`；`POST /kill` **无论 `requireToken` 怎么设置都要求**正确的 Bearer 令牌。
- 宿主在清单声明 `loopbackBearer: true` 后，把用户在授权界面填的令牌存进 Windows 凭据管理器，给 GET 与 POST 注入 `Authorization`。
- **不接受查询参数令牌**（带 `?` 的请求 400）。
- **升级迁移**：若 `token.txt` 里是旧只读版留下的 32 位十六进制令牌（或任何不是 `dz2-…` 的内容），本版本启动时会作废它并生成新的写入版令牌（`proc-bridge.log` 有记录）。旧令牌在读、写接口都会 401。迁移步骤：
  1. 停止旧桥接器，用 v2.1.1 的文件替换（保留 `config.json` 里的 `port` 即可）；
  2. 启动桥接器（会自动生成新的 `dz2-…` 令牌）；
  3. 岛仔 → 设置 → 插件 → 已安装 → 进程管理器 → 授权数据源：地址填 `http://127.0.0.1:39778/procs`，配对令牌填新的 `token.txt` 内容 → 保存（旧的带 `?token=` 的读授权不能沿用）；
  4. 岛仔里升级插件到 2.0.0（会提示新增本机写权限）。

## 接口

| 方法 | 路径 | 鉴权 | 说明 |
| --- | --- | --- | --- |
| GET | `/procs` | 需要（`requireToken: true` 时） | 进程快照 JSON（含 `instance`、每个进程的 `startedAt`） |
| GET | `/health` | 不需要 | 只含实例信息：`{ok, app:"daozai-process-bridge", version, writeProtocol:2, pid, instance, startedAt, uptimeSec, snapshotAt, snapshotAgeMs, port, collector, requireToken, stats}`，不含任何进程数据 |
| POST | `/kill` | **始终需要** | 按实例逐个结束，见下 |

只接受这三个固定路径；不接受查询串；方法不对 405；未知路径 404；Host 必须是 `127.0.0.1:<端口>` / `localhost:<端口>` / `[::1]:<端口>`；带 `Origin` 或 `Sec-Fetch-Site` 一律 403。

### GET /procs 字段

| 字段 | 含义 |
| --- | --- |
| `at` | 快照时间（Unix 毫秒，采集器时钟） |
| `instance` | 桥接器实例 ID（每次启动随机；重启后会变） |
| `cores` / `cpuReady` / `cpu` | 逻辑核数；是否已有可比较的 CPU 采样；全机 CPU%（未就绪为 `null`） |
| `mem.usedPct/usedMB/totalMB` | 物理内存；`totalMB` 为 0 表示无效 |
| `count` | 返回的进程数（最多 `maxProcs` 个，按内存降序截取；**只用于显示，不用于结束核对**） |
| `procs[].pid/ppid/name/memMB/cpuPct/protected/startedAt` | PID、父 PID、进程名、内存、单进程 CPU（读不到 -1）、受保护标记、创建时间（Unix 毫秒；读不到为 0） |

### POST /kill（协议 2，v2.1.1 起）

请求头：`Content-Type: application/json`、`Authorization: Bearer <令牌>`；请求体 ≤ 8 KiB。

```json
{
  "name": "vivaldi",
  "targets": [
    { "pid": 1234, "name": "vivaldi", "startedAt": 1798400000000 },
    { "pid": 1235, "name": "vivaldi", "startedAt": 1798400001234 }
  ]
}
```

- `targets`：1–64 个，必须逐个列出**真正要结束的每一个实例**（包括子进程），`startedAt` 取自 `/procs` 的同一快照。
- `name`：仅用于回执文案，可省略。
- 旧协议 `{pids, group}` 不再接受（400）。

**核对（全部通过才执行；任何一个不通过 → 什么都不结束）**：`pid ≤ 4`；`pid` 是桥接器自身或其父进程；进程名在保护名单（`lsass`、`csrss`、`winlogon`、`svchost`、`explorer`、`MsMpEng` 和安全服务等）；`daozai.exe`；进程已不存在；进程名与 `name` 不符；创建时间缺失或与 `startedAt` 不相等（毫秒值必须完全相等，视为实例已变化）。核对使用执行器自己全量枚举的全部进程，不受 `/procs` 的 `maxProcs` 截断影响；枚举与结束都在同一次 PowerShell 运行里：打开 `Process.Handle` → 用同一对象再核对名字/创建时间 → 对该句柄 `TerminateProcess` → `WaitForSingleObject(2000)`。

回执（HTTP 200）：

```json
{ "ok": true, "state": "done", "verified": true, "killed": 2, "total": 2,
  "message": "已结束 vivaldi（2 个进程）",
  "results": [ { "pid": 1234, "name": "vivaldi", "ok": true, "outcome": "killed", "message": "已结束" } ] }
```

- `state`：`done`（全部确认结束）/ `partial`（部分结束）/ `failed`（一个也没结束，但结果已确认）/ `rejected`（核对不合格，未执行，`killed:0`）/ `unknown`（执行器超时或结果无法识别，`verified:false`）。
- 每个 `results[]` 的 `outcome`：`killed`、`already_gone`（核对前已退出/不存在，算达成）、`changed`、`unknown`、`failed`、`rejected`（附 `reason`）。
- `killed`/`total` 只来自逐目标结果；`unknown` 时桥接器不重试，调用方也不应自动重发。
- 同一时刻只允许一个结束请求在执行（并发请求 409）。

## 快照读不到新数据时

- `/procs` 最多等 4 秒采集器；拿不到新快照返回 **503** `{ok:false, code:"collector_unavailable"}`，不返回旧快照。
- 采集请求先进先出排队；超时请求的迟到回复被丢弃；队列满时不登记也不发送 `snap`（上限 4）。
- 每次启动采集器有递增的 generation，旧子进程残留输出忽略；同一时刻只有一个在途采集请求；采集器退出 2 秒后自动重启。
- 第一次采样 `cpuReady:false`、`cpu:null`、每进程 `cpuPct:-1`。

## 配置（`config.json`）

```json
{
  "port": 39778,
  "maxProcs": 600,
  "refreshMs": 1500,
  "requireToken": true,
  "allowKillDaozai": false
}
```

- `port`：监听端口，默认 39778。
- `maxProcs`：`/procs` 最多返回多少个进程（按内存降序）；不影响 `/kill` 的全量核对。
- `refreshMs`：采集周期（毫秒）。
- `requireToken`：读接口是否要求令牌，默认 `true`；**`/kill` 始终要求令牌**。
- `allowKillDaozai`：默认 `false`，不允许结束 `daozai.exe`。

## 权限与安全

- 只绑定 `127.0.0.1`；校验 Host 白名单；拒绝浏览器来源；固定路径；`/kill` 只收 JSON 且 ≤ 8 KiB。
- 令牌常量时间比较；`/health` 免令牌但不含进程数据；`/cookie`（无）、`/procs` 与 `/kill` 均需令牌。
- 结束进程：（见上）逐实例核对、整体拒绝、无 `/IM`、无 `/T`、用同一 OS 句柄核对后 `TerminateProcess`、数量来自实际结果；同一时刻只允许一个执行。
- 日志只记录 `kill state=… ok=… pids=…` 与启动/退出事件。
- 停止：`--stop` 只在 `/health` 的 `pid + instance` 与 `proc-bridge.pid` 一致时写入带实例 ID 的 `stop.request`（桥接器自己退出）；最多等 5 秒，超时只回报「未确认桥接器退出，未强制结束任何进程」并退出 1；源码没有 PID 强杀分支。

## 测试

```powershell
node --test tests/*.test.mjs
```

**21 个用例**（纯离线、临时目录 + 随机端口；不碰 39778，也不碰任何真实应用；结束测试只用测试自己派生的 `node` 子进程）：

- `tests/bridge.test.mjs`（13：主流程 10 个子测试 + 2 个独立顶层测试）：
  - 令牌格式 `dz2-…`；`/health` 免令牌且不含进程数据；`/procs`、`/kill` 无令牌/错令牌/旧式 32hex 令牌 401；Host / Origin / 查询串 / 方法 / 路径校验；
  - `/procs` 带 `instance` 与每个进程的 `startedAt`；
  - `/kill` 输入校验（非 JSON、坏 JSON、>8 KiB、缺 `targets`/`startedAt`、重复 PID、65 个、老协议 `{name,pids}` 均 400/413/415）；
  - 保护项（系统进程、桥接器自身、受保护进程）、名字不符、`startedAt` 不符（含 ±1ms / +50ms 差异也拒绝）：**整体拒绝、不结束任何进程**（含“一个正确 + 一个受保护 → 都不杀”）；
  - 源码回归：`probeHealth`（`--stop`/`--status`/启动检查用）不含任何 Bearer/TOKEN，`probeInstance` 核对 `app` 字段；
  - 逐实例结束自造父/子 `node` 进程（`killed:2`，没有 `/T`）；同名 A、B 只列 A → 只结束 A，B 仍存活；
  - **`/procs` 被 `maxProcs: 2` 截断时仍能核对并结束**（执行器全量枚举）；
  - 采集器被杀 → 503 → 自动恢复 200；
  - 正常 `--stop`、重启后实例 ID 变化、过期 pid 指向另一个 Node 应用时 `--stop` 拒绝且该应用存活、合作式停止超时退出 1 且不强制结束假实例；
  - **旧配对迁移**：`token.txt` 预置旧 32hex 令牌 → 启动后变成 `dz2-…`，旧令牌 /procs 与 /kill 都 401，新令牌可用，日志有记录。
- `tests/pending-queue.test.mjs`（7）：排队、超时迟到帧丢弃、队列满不登记、满队列 → 迟到回覆 → 恢复、`askCollectorFrame` 满队列不写 `snap`、写失败释放、采集器退出清空；
- `tests/collector.test.mjs`（1）：首次 `cpuReady=false`/`cpu=null`，第二次起有数字；每行带 `startedAt`。

## 常见问题

| 看到的情况 | 处理 |
| --- | --- |
| 岛仔授权框要填什么 | 地址 `http://127.0.0.1:39778/procs`；配对令牌填 `node proc-bridge.mjs --token` 打印的 `dz2-…`（在 `token.txt`） |
| 升级后旧令牌/旧地址不能用了 | v2.1.1 会作废旧只读令牌并生成新的 `dz2-…`，在岛仔重新授权新令牌（见「配对令牌与迁移」） |
| 插件显示「进程数据暂不可用」 | 桥接器没跑，或令牌不对（重新授权），或采集器暂时没出数据（看 `proc-bridge.log`） |
| 插件显示「桥接器版本过旧」 | 需要 v2.1.1+ 的桥接器（`/procs` 要有 `instance` 与 `startedAt`） |
| 点「确认」提示「目标已变化…已取消」 | 选择之后快照刷新/进程变了/桥接器重启：重选再确认（不会提交旧的结束请求） |
| 提示「实例已变化（PID 已属于另一个进程）」 | 目标在核对时已不是同一个实例，被拒绝；刷新后重新选择 |
| 结束回执超时/未知 | 桥接器可能还在执行；界面提示结果未知，**不会自动重发**；刷新查看进程是否已消失 |
| 改了端口 | `node proc-bridge.mjs --port 39779`，岛仔里地址改为 `http://127.0.0.1:39779/procs`，令牌不变 |

## 许可

MIT，见 `LICENSE`。
