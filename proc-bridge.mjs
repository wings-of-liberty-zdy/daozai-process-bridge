#!/usr/bin/env node
// 岛仔「进程管理器」本机桥接器（只读 + 强制结束进程版）
// 职责：给岛仔插件提供本机进程快照（GET /procs）、健康检查（GET /health）和强制结束进程（POST /kill）。
// 只监听 127.0.0.1；/procs 默认要求 Bearer 配对令牌，/kill 始终要求 Bearer 令牌；/health 不要求令牌（只返回实例信息，不含进程数据）。
// 宿主在清单声明 loopbackBearer: true 后，会用 Windows 凭据管理器保存的配对令牌给 GET 和 POST 注入 Authorization。
// v2.1.0：写路径改成按「PID + 进程名 + 创建时间」逐个实例核对（kill-executor.ps1），不再有按名字批量 /IM，也不再用 /T。
import { createServer, request as httpRequest } from "node:http";
import { spawn, execFile } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  appendFileSync, existsSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = join(HERE, "config.json");
const TOKEN_PATH = join(HERE, "token.txt");
const LOG_PATH = join(HERE, "proc-bridge.log");
const PID_PATH = join(HERE, "proc-bridge.pid");
const STOP_PATH = join(HERE, "stop.request");
const COLLECTOR_PATH = join(HERE, "collector.ps1");

const DEFAULTS = {
  port: 39778,
  maxProcs: 600,
  refreshMs: 1500,
  // 默认要求配对令牌：进程清单属于本机隐私数据，回环地址不等于调用者已授权。
  // 写版本里 /kill 不管这里是什么都要求令牌。
  requireToken: true,
  // 默认不允许结束岛仔自身。
  allowKillDaozai: false,
  // 结束请求里允许的最大目标数（与插件端一致）。
  maxKillTargets: 64,
};

const PROTECTED = new Set([
  "idle", "system", "system idle process", "registry", "memory compression",
  "secure system", "csrss", "wininit", "winlogon", "services", "lsass", "smss",
  "sihost", "fontdrvhost", "audiodg", "dwm", "wudfhost", "spoolsv", "msmpeng",
  // 写版本额外保护：这些进程一旦结束会掉网、丢桌面或影响安全服务
  "svchost", "explorer", "lsaiso", "lsm", "samss", "sppsvc",
  "securityhealthservice", "msmpsvc", "mpdefendercoreservice", "nissrv",
]);

const argv = process.argv.slice(2);

function argValue(name) {
  const index = argv.indexOf(name);
  if (index >= 0 && argv[index + 1] && /^\d+$/.test(argv[index + 1])) return Number(argv[index + 1]);
  const eq = argv.find((item) => item.startsWith(name + "="));
  if (eq) {
    const value = eq.slice(name.length + 1);
    if (/^\d+$/.test(value)) return Number(value);
  }
  return null;
}

function loadConfig() {
  try {
    if (!existsSync(CONFIG_PATH)) return { ...DEFAULTS };
    return { ...DEFAULTS, ...JSON.parse(readFileSync(CONFIG_PATH, "utf8")) };
  } catch {
    return { ...DEFAULTS };
  }
}

const CONFIG = loadConfig();
const portOverride = argValue("--port");
if (portOverride && portOverride > 0 && portOverride < 65536) CONFIG.port = portOverride;

const INSTANCE_ID = randomBytes(8).toString("hex");
const STARTED_AT = Date.now();
const LOG_MAX = 512 * 1024;
const SNAPSHOT_TIMEOUT_MS = 4000;
const MAX_PENDING = 4;

function log(message) {
  const line = `${new Date().toISOString()} ${message}\n`;
  try {
    if (existsSync(LOG_PATH) && statSync(LOG_PATH).size > LOG_MAX) {
      renameSync(LOG_PATH, `${LOG_PATH}.1`);
    }
    appendFileSync(LOG_PATH, line);
  } catch {
    /* 日志写不了也不能影响主流程 */
  }
  if (argv.includes("--verbose")) process.stdout.write(line);
}

const TOKEN_FORMAT = /^dz2-[0-9a-f]{32}$/;

function loadToken() {
  let raw = "";
  try { raw = readFileSync(TOKEN_PATH, "utf8").trim(); } catch { /* 下面生成 */ }
  if (TOKEN_FORMAT.test(raw)) return raw;
  if (raw) {
    // v1.x 只读版的 32 位旧令牌曾出现在授权 URL 里（可能已曝光）；写版本不能沿用它作为写入令牌，直接作废重发。
    log("token.txt 里是旧版只读令牌（不是 dz2- 写入版令牌）：已作废并生成新的写入版令牌，请在岛仔重新授权");
  }
  const token = `dz2-${randomBytes(16).toString("hex")}`;
  writeFileSync(TOKEN_PATH, `${token}\n`, "utf8");
  if (!raw) log("已生成新的配对令牌 token.txt");
  return token;
}

const TOKEN = loadToken();

const stats = { procs: 0, kills: 0, lastProcsAt: 0, lastKillAt: 0 };

function tokenEquals(value) {
  const got = Buffer.from(String(value || ""));
  const want = Buffer.from(TOKEN);
  return got.length === want.length && timingSafeEqual(got, want);
}

function authorized(header) {
  const match = /^Bearer\s+(\S+)$/i.exec(String(header || "").trim());
  return Boolean(match) && tokenEquals(match[1]);
}

// ── 采集请求队列：超时的请求留在队里占位，迟到的旧帧被丢弃，不会错配给下一个请求 ──
export class PendingQueue {
  constructor(timeoutMs = 4000, limit = 4) {
    this.timeoutMs = timeoutMs;
    this.limit = limit;
    this.items = [];
  }

  get size() {
    return this.items.length;
  }

  // 队列满时不登记、返回 null；调用方只有在拿到 Promise 时才能向采集器发送请求
  wait() {
    if (this.items.length >= this.limit) return null;
    return new Promise((resolve) => {
      const item = { resolve, done: false, timer: null };
      item.timer = setTimeout(() => {
        item.done = true;
        resolve(null);
      }, this.timeoutMs);
      if (item.timer.unref) item.timer.unref();
      this.items.push(item);
    });
  }

  // 收到一帧：按先进先出分配。若最老的请求已超时，这一帧属于它，直接丢弃。
  push(value) {
    const item = this.items.shift();
    if (!item) return false;
    if (item.done) return false;
    clearTimeout(item.timer);
    item.done = true;
    item.resolve(value);
    return true;
  }

  // 采集器退出：所有等着的请求立刻拿到 null
  failAll() {
    for (const item of this.items) {
      if (!item.done) {
        clearTimeout(item.timer);
        item.done = true;
        item.resolve(null);
      }
    }
    this.items = [];
  }
}

// 只有成功在队列里占到位才写 "snap"；占不到就不发，避免没有等待者的回复在以后错配。
export function askCollectorFrame(queue, write) {
  const pending = queue.wait();
  if (!pending) return Promise.resolve(null);
  try {
    write("snap\n");
  } catch (error) {
    queue.failAll();
    return Promise.resolve(null);
  }
  return pending;
}

// ── 进程快照采集：常驻 PowerShell 子进程，一次一行 JSON ─────────────────────
let collector = null;
let collectorGen = 0;
let inflight = null;
const queue = new PendingQueue(SNAPSHOT_TIMEOUT_MS, MAX_PENDING);
let snapshot = null;
let snapshotAt = 0;

function startCollector() {
  const gen = collectorGen + 1;
  collectorGen = gen;
  // 用 -EncodedCommand 传内联脚本，不写 -ExecutionPolicy Bypass：执行策略只拦脚本文件，
  // 内联命令在默认权限下也能运行（脚本正文仍保存在同目录 collector.ps1 里便于阅读）。
  let encoded = "";
  try {
    encoded = Buffer.from(readFileSync(COLLECTOR_PATH, "utf8"), "utf16le").toString("base64");
  } catch (error) {
    log(`读不到 collector.ps1: ${error.message}`);
    return;
  }
  const ps = join(process.env.SystemRoot || "C:\\Windows",
    "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const child = spawn(ps, ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], {
    stdio: ["pipe", "pipe", "ignore"],
    windowsHide: true,
  });

  let buffer = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    // 旧采集器退场后残留的 stdout 直接丢掉，不能进入新 generation 的队列
    if (gen !== collectorGen) return;
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      let value = null;
      try {
        value = JSON.parse(line);
      } catch (error) {
        log(`采集结果不是 JSON: ${error.message}`);
        value = null;
      }
      queue.push(value);
    }
  });
  const failed = (reason) => {
    if (gen !== collectorGen) return;
    collectorGen += 1; // 让这个子进程以后的所有输出/事件失效
    collector = null;
    queue.failAll();
    log(`采集器退出（${reason}），2 秒后重启`);
    setTimeout(() => {
      if (!collector) startCollector();
    }, 2000).unref();
  };
  child.on("exit", (code) => failed(`exit ${code}`));
  child.on("error", (error) => failed(error.message));
  collector = child;
  log(`采集器已启动 pid=${child.pid}`);
}

function askCollector() {
  const child = collector;
  if (!child) return Promise.resolve(null);
  const pending = askCollectorFrame(queue, (line) => child.stdin.write(line));
  return pending;
}

// 同时只保留一次采集请求：慢的时候后来的请求直接合并到同一个 Promise，不会在链上越积越多。
function takeSnapshot() {
  if (inflight) return inflight;
  inflight = (async () => {
    try {
      const value = await askCollector();
      if (!value) return null;
      snapshot = trim(value);
      snapshotAt = Date.now();
      return snapshot;
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

// 拿一份不超过 maxAgeMs 的快照；拿不到新的就返回 null，不再拿旧快照冒充实时数据。
async function freshSnapshot(maxAgeMs, force = false) {
  if (!force && snapshot && Date.now() - snapshotAt <= maxAgeMs) return snapshot;
  return takeSnapshot();
}

function trim(data) {
  const procs = Array.isArray(data.procs) ? data.procs : [];
  // 全量返回（默认上限 600 个，约 40 KB），插件才能按名字筛选任意进程。
  const sorted = [...procs].sort((a, b) => (b.memMB || 0) - (a.memMB || 0)).slice(0, CONFIG.maxProcs);
  const own = new Set([process.pid, process.ppid]);
  for (const proc of sorted) {
    const name = String(proc.name).toLowerCase();
    if (own.has(proc.pid)) proc.protected = true;
    if (PROTECTED.has(name)) proc.protected = true;
    if (name === "daozai" && !CONFIG.allowKillDaozai) proc.protected = true;
  }
  return { ...data, procs: sorted };
}

// ── 结束进程（POST /kill）────────────────────────────────────────────────────
// 目标以「PID + 进程名 + 创建时间」的实例身份逐个给出。没有按名字批量（/IM），也不使用 /T 隐式带上子进程。
// kill-executor.ps1 在同一次 PowerShell 运行里完成：
//   1) 枚举全部进程（不截断）；2) 逐个核对保护规则（PID≤4、受保护名单、daozai、桥接器自身/父进程）与实例身份
//      （名字一致 + 创建时间在容差内，否则视为已被复用/变化）；任何一个不合格 → 整体拒绝，不结束任何进程；
//   3) 对全部通过核对的目标，用它自己的 Process 对象（已打开的句柄）再核对一次名字与创建时间，然后 Kill()，
//      并 WaitForExit 确认是否真的退出。
// 回执里的 killed / total 只来自这些逐目标的实际结果，不信任请求端的任何数量。
const EXECUTOR_PATH = join(HERE, "kill-executor.ps1");
const EXECUTOR_TIMEOUT_MS = 2600;
const EXECUTOR_TOLERANCE_MS = 800; // 与 kill-executor.ps1 的 $TOLERANCE_MS 对应；这里只用于日志

const KILL_REASON_TEXT = {
  pid_small: "系统进程不能结束",
  self: "不能结束桥接器自己",
  protected: "受保护的系统进程",
  daozai: "岛仔自身不能从这里结束",
  missing: "目标进程已不存在（请刷新后重新选择）",
  name_mismatch: "PID 对应的进程名已变化",
  no_start_time: "读不到进程创建时间，无法确认实例身份",
  start_mismatch: "实例已变化（PID 已属于另一个进程）",
};

const KILL_OUTCOME_TEXT = {
  killed: "已结束",
  already_gone: "已不存在",
  changed: "实例已变化（PID 已属于另一个进程）",
  unknown: "已发出结束请求但没有确认退出",
  failed: "无法结束",
};

let killBusy = false;

function runKillExecutor(payload) {
  return new Promise((resolve) => {
    let code = "";
    try {
      code = Buffer.from(readFileSync(EXECUTOR_PATH, "utf8"), "utf16le").toString("base64");
    } catch (error) {
      resolve({ spawnError: `读不到 kill-executor.ps1: ${error.message}` });
      return;
    }
    const ps = join(process.env.SystemRoot || "C:\\Windows",
      "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    let child;
    try {
      child = spawn(ps, ["-NoProfile", "-NonInteractive", "-EncodedCommand", code], {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      resolve({ spawnError: error.message });
      return;
    }
    let out = "";
    let err = "";
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.kill(); } catch { /* 忽略 */ }
      resolve(value);
    };
    const timer = setTimeout(() => finish({ timedOut: true }), EXECUTOR_TIMEOUT_MS);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { out += chunk; });
    child.stderr.on("data", (chunk) => { err += chunk; });
    child.on("error", (error) => finish({ spawnError: error.message }));
    child.on("close", () => {
      const lines = out.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.startsWith("{"));
      if (!lines.length) {
        finish({ parseError: true, stderr: err.slice(0, 300) });
        return;
      }
      try {
        finish({ json: JSON.parse(lines[lines.length - 1]) });
      } catch {
        finish({ parseError: true });
      }
    });
    try {
      child.stdin.write(JSON.stringify(payload));
      child.stdin.end();
    } catch (error) {
      finish({ spawnError: error.message });
    }
  });
}

function validateTarget(value) {
  if (!value || typeof value !== "object") return null;
  const pid = Number(value.pid);
  const name = String(value.name == null ? "" : value.name).trim();
  const startedAt = Number(value.startedAt);
  if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) return null;
  if (!name || name.length > 120) return null;
  if (!Number.isFinite(startedAt) || startedAt <= 0) return null;
  return { pid, name, startedAt: Math.trunc(startedAt) };
}

async function handleKill(body) {
  if (!body || typeof body !== "object") {
    return { status: 400, body: { ok: false, state: "rejected", verified: true, killed: 0, total: 0, message: "请求体必须是 JSON 对象" } };
  }
  if (!Array.isArray(body.targets)) {
    return { status: 400, body: { ok: false, state: "rejected", verified: true, killed: 0, total: 0, message: "请求必须带 targets 数组" } };
  }
  const maxTargets = Math.min(64, Number(CONFIG.maxKillTargets) > 0 ? Number(CONFIG.maxKillTargets) : 64);
  if (body.targets.length < 1 || body.targets.length > maxTargets) {
    return { status: 400, body: { ok: false, state: "rejected", verified: true, killed: 0, total: body.targets.length, message: `targets 数量必须是 1–${maxTargets}` } };
  }
  const targets = [];
  const seen = new Set();
  for (const raw of body.targets) {
    const target = validateTarget(raw);
    if (!target) {
      return { status: 400, body: { ok: false, state: "rejected", verified: true, killed: 0, total: body.targets.length, message: "每个 target 需要整数 pid、非空 name 与毫秒 startedAt" } };
    }
    if (seen.has(target.pid)) {
      return { status: 400, body: { ok: false, state: "rejected", verified: true, killed: 0, total: body.targets.length, message: "targets 里有重复的 PID" } };
    }
    seen.add(target.pid);
    targets.push(target);
  }
  if (killBusy) {
    return { status: 409, body: { ok: false, state: "rejected", verified: true, killed: 0, total: targets.length, message: "已有结束请求正在执行，请稍后再试" } };
  }
  killBusy = true;
  const t0 = Date.now();
  try {
    const payload = {
      targets,
      protected: [...PROTECTED],
      bridgePid: process.pid,
      bridgePpid: process.ppid,
      allowDaozai: Boolean(CONFIG.allowKillDaozai),
    };
    const result = await runKillExecutor(payload);
    const elapsed = Date.now() - t0;

    if (result.timedOut || result.spawnError || result.parseError || !result.json) {
      const why = result.timedOut ? "执行器超时" : result.spawnError ? `执行器没起来：${result.spawnError}` : "执行器没有返回可识别的结果";
      log(`kill state=unknown why=${why} elapsedMs=${elapsed} targets=${targets.map((t) => t.pid).join(",")}`);
      return {
        status: 200,
        body: {
          ok: false, state: "unknown", verified: false, killed: 0, total: targets.length,
          message: "已提交结束请求，但没有拿到执行结果；结果未知，不会自动重试，请刷新查看",
          results: [],
        },
      };
    }

    const json = result.json;
    if (json.phase === "rejected") {
      const rejected = (Array.isArray(json.rejected) ? json.rejected : []).map((item) => ({
        pid: item.pid, name: item.name, ok: false, outcome: "rejected",
        reason: item.reason, message: KILL_REASON_TEXT[item.reason] || "未通过核对",
      }));
      const first = rejected[0];
      const message = first ? `未结束任何进程：${first.message}（PID ${first.pid}${first.name ? " " + first.name : ""}）` : "未结束任何进程：目标未通过核对";
      log(`kill state=rejected elapsedMs=${elapsed} targets=${targets.map((t) => t.pid).join(",")} reason=${first ? first.reason : ""}`);
      return { status: 200, body: { ok: false, state: "rejected", verified: true, killed: 0, total: targets.length, message, results: rejected } };
    }
    if (json.phase !== "executed" || !Array.isArray(json.results)) {
      log(`kill state=unknown why=unexpected-phase phase=${json.phase} elapsedMs=${elapsed}`);
      return {
        status: 200,
        body: { ok: false, state: "unknown", verified: false, killed: 0, total: targets.length, message: "执行器返回了无法识别的内容；结果未知，不会自动重试", results: [] },
      };
    }

    const byPid = new Map();
    for (const item of json.results) if (item && Number.isInteger(Number(item.pid))) byPid.set(Number(item.pid), item);
    let done = 0;
    let unknown = 0;
    const clean = [];
    for (const target of targets) {
      const item = byPid.get(target.pid);
      if (!item) {
        unknown += 1;
        clean.push({ pid: target.pid, name: target.name, ok: false, outcome: "unknown", message: "执行器没有返回这个目标的结果" });
        continue;
      }
      const ok = item.outcome === "killed" || item.outcome === "already_gone";
      if (ok) done += 1;
      else if (item.outcome === "unknown") unknown += 1;
      clean.push({
        pid: target.pid, name: target.name, ok, outcome: item.outcome,
        message: KILL_OUTCOME_TEXT[item.outcome] || String(item.detail || "未确认"),
        detail: item.detail ? String(item.detail).slice(0, 200) : undefined,
      });
    }
    const total = targets.length;
    const displayName = String(body.name || targets[0].name || "进程").slice(0, 80);
    let state;
    if (done === total) state = "done";
    else if (done > 0) state = "partial";
    else if (unknown > 0) state = "unknown";
    else state = "failed";
    let message;
    if (state === "done") message = `已结束 ${displayName}（${done} 个进程）`;
    else if (state === "partial") message = `已结束 ${displayName} ${done}/${total} 个进程`;
    else if (state === "unknown") message = `没有确认 ${displayName} 的进程结束；结果未知，请刷新查看`;
    else message = `没有结束 ${displayName} 的任何进程：${(clean.find((c) => !c.ok) || {}).message || "未确认"}`;
    if (done > 0) { stats.kills += done; stats.lastKillAt = Date.now(); }
    log(`kill state=${state} ok=${done}/${total} elapsedMs=${elapsed} pids=${targets.map((t) => t.pid).join(",")}`);
    return {
      status: 200,
      body: { ok: state === "done", state, verified: state !== "unknown", killed: done, total, message, results: clean },
    };
  } finally {
    killBusy = false;
  }
}

async function handleKillRequest(req, res) {
  const contentType = String(req.headers["content-type"] || "").toLowerCase();
  if (!contentType.startsWith("application/json")) {
    send(res, 415, { ok: false, state: "rejected", verified: true, killed: 0, total: 0, message: "只接受 application/json" });
    return;
  }
  const chunks = [];
  let size = 0;
  let tooBig = false;
  req.on("data", (chunk) => {
    size += chunk.length;
    if (size > 8192) { tooBig = true; return; }
    chunks.push(chunk);
  });
  req.on("error", () => {
    try { res.destroy(); } catch { /* 忽略 */ }
  });
  req.on("end", async () => {
    if (tooBig) {
      send(res, 413, { ok: false, state: "rejected", verified: true, killed: 0, total: 0, message: "请求体超过 8 KiB" });
      return;
    }
    let body = null;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      send(res, 400, { ok: false, state: "rejected", verified: true, killed: 0, total: 0, message: "请求不是有效 JSON" });
      return;
    }
    try {
      const result = await handleKill(body);
      send(res, result.status, result.body);
    } catch (error) {
      log(`kill 处理异常：${error && error.message ? error.message : error}`);
      send(res, 200, { ok: false, state: "unknown", verified: false, killed: 0, total: 0, message: "处理结束请求时出错，结果未知，不会自动重试" });
    }
  });
}

// ── HTTP ────────────────────────────────────────────────────────────────────
function send(res, status, payload) {
  const text = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(text),
    "Cache-Control": "no-store",
  });
  res.end(text);
}

function hostAllowed(req) {
  const host = String(req.headers.host || "").toLowerCase();
  const port = CONFIG.port;
  return host === `127.0.0.1:${port}` || host === `localhost:${port}` || host === `[::1]:${port}`;
}

const server = createServer(async (req, res) => {
  // 校验 Host：只接受本机回环地址 + 本端口，防 DNS 重绑定把请求带到别处。
  if (!hostAllowed(req)) {
    send(res, 403, { ok: false, message: "Host 不被接受" });
    return;
  }
  // 浏览器发起的跨站请求一定带 Origin / Sec-Fetch-Site，这里直接挡掉。
  if (req.headers.origin || req.headers["sec-fetch-site"]) {
    send(res, 403, { ok: false, message: "不接受浏览器来源的请求" });
    return;
  }
  // 固定路径、不接受查询串：GET /procs、GET /health、POST /kill
  const rawUrl = req.url || "";
  const pathName = rawUrl.split("?")[0];
  const hasQuery = rawUrl.includes("?");
  const procsPath = pathName === "/procs";
  const healthPath = pathName === "/health";
  const killPath = pathName === "/kill";
  if (!procsPath && !healthPath && !killPath) {
    send(res, 404, { ok: false, message: "未知接口" });
    return;
  }
  if ((procsPath || healthPath) && req.method !== "GET") {
    send(res, 405, { ok: false, message: "只读接口只接受 GET" });
    return;
  }
  if (killPath && req.method !== "POST") {
    send(res, 405, { ok: false, message: "/kill 只接受 POST" });
    return;
  }
  const isProcs = req.method === "GET" && procsPath;
  const isKill = req.method === "POST" && killPath;
  if (hasQuery) {
    send(res, 400, { ok: false, message: "不接受查询参数；令牌请用 Authorization: Bearer" });
    return;
  }
  if (healthPath && req.method === "GET") {
    // /health 只需要能确认「是本机这个桥接器实例」：不含进程数据，不要求令牌。
    send(res, 200, {
      ok: true,
      app: "daozai-process-bridge",
      version: 4,
      write: true,
      writeProtocol: 2,
      pid: process.pid,
      instance: INSTANCE_ID,
      startedAt: STARTED_AT,
      uptimeSec: Math.round(process.uptime()),
      snapshotAt,
      snapshotAgeMs: snapshot ? Date.now() - snapshotAt : null,
      port: CONFIG.port,
      collector: Boolean(collector),
      requireToken: CONFIG.requireToken,
      stats,
    });
    return;
  }
  // /kill 始终要求令牌；/procs 在 requireToken 时要求。
  if ((isKill || CONFIG.requireToken) && !authorized(req.headers.authorization)) {
    send(res, 401, { ok: false, message: "需要配对令牌（Authorization: Bearer，令牌在 token.txt）" });
    return;
  }
  if (isKill) {
    await handleKillRequest(req, res);
    return;
  }
  if (isProcs) {
    const data = await freshSnapshot(CONFIG.refreshMs);
    if (!data) {
      send(res, 503, { ok: false, code: "collector_unavailable", message: "采集器暂时没有返回数据" });
      return;
    }
    stats.procs += 1;
    stats.lastProcsAt = Date.now();
    send(res, 200, { ...data, instance: INSTANCE_ID });
    return;
  }
  send(res, 404, { ok: false, message: "未知接口" });
});

// ── 启动 / 停止：实例身份靠 /health 的 instance 握手确认，确认不了就不结束任何进程 ──
function readPidFile() {
  try {
    const raw = readFileSync(PID_PATH, "utf8").trim();
    if (/^[0-9]+$/.test(raw)) return { pid: Number(raw), instance: null, port: CONFIG.port };
    const info = JSON.parse(raw);
    if (!info || !Number.isInteger(info.pid) || typeof info.instance !== "string") return null;
    return { pid: info.pid, instance: info.instance, port: Number.isInteger(info.port) ? info.port : CONFIG.port };
  } catch {
    return null;
  }
}

// /health 不需要令牌：启停/status 的实例核对也不发送 Bearer（先确认身份，Never send the token before it）。
function probeHealth(port, timeoutMs = 1200) {
  return new Promise((resolve) => {
    const req = httpRequest({ host: "127.0.0.1", port, path: "/health", method: "GET", timeout: timeoutMs }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        body += chunk;
        if (body.length > 4096) req.destroy();
      });
      res.on("end", () => {
        try {
          resolve({ status: res.statusCode, json: JSON.parse(body) });
        } catch {
          resolve({ status: res.statusCode, json: null });
        }
      });
    });
    req.on("error", () => resolve(null));
    req.on("timeout", () => {
      req.destroy();
      resolve(null);
    });
    req.end();
  });
}

// 只有 /health 返回的 pid + instance 与 pid 文件一致，才证明这个端口后面是我们的桥接器。
async function probeInstance(info) {
  if (!info || !info.instance) return false;
  const reply = await probeHealth(info.port);
  if (!reply || reply.status !== 200 || !reply.json) return false;
  return reply.json.ok === true && reply.json.app === "daozai-process-bridge" && reply.json.pid === info.pid && reply.json.instance === info.instance;
}

function releasePidFile() {
  try {
    const info = readPidFile();
    if (!info || info.pid === process.pid) unlinkSync(PID_PATH);
  } catch {
    /* 忽略 */
  }
}

async function once() {
  startCollector();
  await takeSnapshot();
  await new Promise((resolve) => setTimeout(resolve, 400));
  const data = await takeSnapshot();
  if (!data) {
    console.error("采集失败");
    process.exit(1);
  }
  const top = data.procs
    .slice()
    .sort((a, b) => (b.memMB || 0) - (a.memMB || 0))
    .slice(0, 12)
    .map((p) => `${String(p.pid).padStart(6)}  ${String(p.name).padEnd(26)} ${String(p.memMB).padStart(8)} MB ${String(p.cpuPct).padStart(6)}%`);
  console.log(`进程 ${data.count} 个 · CPU ${data.cpuReady === false ? "—" : data.cpu + "%"} · 内存 ${data.mem.usedPct}% (${data.mem.usedMB}/${data.mem.totalMB} MB)`);
  console.log(top.join("\n"));
  collector?.stdin.write("quit\n");
  collector?.kill();
  process.exit(0);
}

function processExists(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function stop() {
  const info = readPidFile();
  if (!info) {
    console.log("桥接器没在运行");
    return;
  }
  if (!(await probeInstance(info))) {
    console.error(`无法确认 pid=${info.pid} 是正在运行的桥接器（/health 实例握手不一致或没有响应），没有发送停止请求，也没有结束任何进程。`);
    console.error("如果这是残留的 pid 文件，可删除 proc-bridge.pid 后重新启动。");
    process.exitCode = 1;
    return;
  }
  // 只做合作式停止：写入带实例 ID 的停止请求，由桥接器自己退出。
  // 这里不调用 process.kill：握手之后、结束之前原进程可能已退出、PID 被系统复用，强杀可能杀错。
  writeFileSync(STOP_PATH, info.instance, "utf8");
  const until = Date.now() + 5000;
  while (Date.now() < until) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    if (!processExists(info.pid)) {
      console.log(`桥接器已停止 pid=${info.pid}`);
      return;
    }
  }
  console.error("已发出停止请求，但 5 秒内没有确认桥接器退出；未强制结束任何进程。");
  console.error("请查看 proc-bridge.log，或在运行它的窗口按 Ctrl+C，或用任务管理器手动结束该进程。");
  process.exitCode = 1;
}

async function status() {
  const info = readPidFile();
  const running = info ? await probeInstance(info) : false;
  console.log(JSON.stringify({
    running,
    pid: running ? info.pid : null,
    instance: running ? info.instance : null,
    port: CONFIG.port,
    token: TOKEN_PATH,
    log: LOG_PATH,
  }, null, 2));
}

async function serve() {
  const existing = readPidFile();
  if (existing && (await probeInstance(existing))) {
    console.error(`桥接器已在运行 pid=${existing.pid}，先执行 node proc-bridge.mjs --stop`);
    process.exit(1);
  }
  if (existing) {
    log(`清理过期 pid 文件：pid=${existing.pid}（健康检查未确认实例身份）`);
    try {
      unlinkSync(PID_PATH);
    } catch {
      /* 忽略 */
    }
  }
  writeFileSync(PID_PATH, JSON.stringify({
    pid: process.pid,
    instance: INSTANCE_ID,
    port: CONFIG.port,
    startedAt: STARTED_AT,
  }), "utf8");
  startCollector();

  const shutdown = (reason) => {
    log(`退出：${reason}`);
    releasePidFile();
    try {
      collector?.stdin.write("quit\n");
    } catch {
      /* 忽略 */
    }
    collector?.kill();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1200).unref();
  };

  server.on("error", (error) => {
    log(`监听失败：${error.message}`);
    console.error(`监听 127.0.0.1:${CONFIG.port} 失败：${error.message}`);
    releasePidFile();
    process.exit(1);
  });
  server.listen(CONFIG.port, "127.0.0.1", () => {
    log(`桥接器监听 http://127.0.0.1:${CONFIG.port}/ pid=${process.pid} instance=${INSTANCE_ID}`);
    console.log(`桥接器已启动：http://127.0.0.1:${CONFIG.port}/procs（配对令牌见 token.txt）`);
  });

  await freshSnapshot(CONFIG.refreshMs, true);
  const timer = setInterval(() => {
    if (existsSync(STOP_PATH)) {
      let payload = "";
      try {
        payload = readFileSync(STOP_PATH, "utf8").trim();
      } catch {
        /* 忽略 */
      }
      try {
        unlinkSync(STOP_PATH);
      } catch {
        /* 忽略 */
      }
      // 只认发给本实例的停止请求；旧实例残留的 stop.request 不能停掉新实例
      if (payload === INSTANCE_ID) {
        shutdown("收到 stop.request");
        return;
      }
    }
    freshSnapshot(0).catch(() => {});
  }, CONFIG.refreshMs);
  process.on("uncaughtException", (error) => {
    log(`未捕获异常：${error && error.stack ? error.stack : error}`);
    setTimeout(() => process.exit(1), 200);
  });
  process.on("unhandledRejection", (reason) => {
    log(`未处理的 Promise 拒绝：${reason && reason.stack ? reason.stack : reason}`);
  });
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  void timer;
}

const isEntry = (() => {
  try {
    return realpathSync(process.argv[1] || "") === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isEntry) {
  if (argv.includes("--once")) await once();
  else if (argv.includes("--stop")) await stop();
  else if (argv.includes("--status")) await status();
  else if (argv.includes("--token")) console.log(TOKEN);
  else await serve();
}
