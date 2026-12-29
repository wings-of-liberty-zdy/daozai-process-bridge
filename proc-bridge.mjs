#!/usr/bin/env node
// 岛仔「进程管理器」本机桥接器（只读 + 强制结束进程版）
// 职责：给岛仔插件提供本机进程快照（GET /procs）、健康检查（GET /health）和强制结束进程（POST /kill）。
// 只监听 127.0.0.1；/procs 与 /health 默认要求 Bearer 配对令牌，/kill 始终要求 Bearer 令牌。
// 宿主在清单声明 loopbackBearer: true 后，会用 Windows 凭据管理器保存的配对令牌给 GET 和 POST 注入 Authorization。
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
  // 结束进程：/T 连同子进程一起结束；默认不允许结束岛仔自身。
  killTree: true,
  allowKillDaozai: false,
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

function loadToken() {
  try {
    const raw = readFileSync(TOKEN_PATH, "utf8").trim();
    if (raw.length >= 16) return raw;
  } catch {
    /* 下面生成 */
  }
  const token = randomBytes(16).toString("hex");
  writeFileSync(TOKEN_PATH, `${token}\n`, "utf8");
  log("已生成新的配对令牌 token.txt");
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
function normalizeName(name) {
  return String(name || "").toLowerCase().replace(/\.exe$/, "");
}

function taskkill(pid) {
  const args = ["/F", ...(CONFIG.killTree ? ["/T"] : []), "/PID", String(pid)];
  return new Promise((resolve) => {
    execFile("taskkill.exe", args, { windowsHide: true }, (error, stdout, stderr) => {
      const text = `${stdout || ""}${stderr || ""}`.trim();
      if (error) resolve({ ok: false, message: text || error.message });
      else resolve({ ok: true, message: text });
    });
  });
}

function taskkillName(imageName) {
  const args = ["/F", ...(CONFIG.killTree ? ["/T"] : []), "/IM", String(imageName)];
  return new Promise((resolve) => {
    execFile("taskkill.exe", args, { windowsHide: true }, (error, stdout, stderr) => {
      const text = `${stdout || ""}${stderr || ""}`.trim();
      if (error) resolve({ ok: false, message: text || error.message });
      else resolve({ ok: true, message: text });
    });
  });
}

async function handleKill(body) {
  if (!body || typeof body !== "object") return { status: 400, body: { ok: false, message: "请求体必须是 JSON 对象" } };
  const expectName = normalizeName(body.name);
  const requested = Array.isArray(body.pids) ? body.pids : [body.pid];
  const pids = [];
  for (const value of requested) {
    const pid = Number(value);
    if (Number.isInteger(pid) && pid > 0 && !pids.includes(pid)) pids.push(pid);
  }
  if (!pids.length) return { status: 400, body: { ok: false, message: "PID 无效" } };
  if (pids.length > 64) return { status: 400, body: { ok: false, message: "一次最多结束 64 个进程" } };

  // 只拿最近 refreshMs 内的快照做 PID→进程名核对；拿不到就不杀。
  const data = await freshSnapshot(CONFIG.refreshMs);
  if (!data) {
    return { status: 503, body: { ok: false, message: "进程数据暂不可用，未结束任何进程" } };
  }
  const t0 = Date.now();
  const known = new Map();
  const byName = new Map();
  for (const proc of data.procs || []) {
    const pid = Number(proc.pid);
    const name = String(proc.name);
    known.set(pid, name);
    const key = normalizeName(name);
    if (!byName.has(key)) byName.set(key, []);
    byName.get(key).push(pid);
  }

  // 请求的 PID 恰好等于该名字下的全部进程时，用一次 taskkill /IM 结束（几百毫秒，赶在宿主 3 秒预算内）
  let sameSet = false;
  let imageName = "";
  if (expectName) {
    const group = byName.get(expectName) || [];
    if (group.length === pids.length && pids.every((pid) => group.includes(pid))) {
      sameSet = true;
      const live = String(known.get(pids[0]) || expectName);
      imageName = /\.exe$/i.test(live) ? live : live + ".exe";
    }
  }

  if (sameSet && imageName) {
    const tBulk = Date.now();
    const bulk = await taskkillName(imageName);
    log(`kill name=${expectName} bulk=${bulk.ok} image=${imageName} bulkMs=${Date.now() - tBulk} snapMs=${tBulk - t0} pids=${pids.join(",")}`);
    if (bulk.ok) {
      stats.kills += pids.length;
      stats.lastKillAt = Date.now();
      return {
        status: 200,
        body: {
          ok: true,
          name: body.name || expectName,
          killed: pids.length,
          total: pids.length,
          message: `已结束 ${body.name || expectName}（${pids.length} 个进程）`,
          results: pids.map((pid) => ({ pid, ok: true, message: "已结束" })),
        },
      };
    }
  }

  // 否则逐个 taskkill 并发执行
  const results = await Promise.all(pids.map(async (pid) => {
    if (pid === process.pid || pid === process.ppid) {
      return { pid, ok: false, message: "不能结束桥接器自己" };
    }
    if (pid <= 4) {
      return { pid, ok: false, message: "系统进程不能结束" };
    }
    const liveName = known.get(pid);
    if (!liveName) {
      return { pid, ok: true, message: "已结束" };
    }
    const name = normalizeName(liveName);
    if (PROTECTED.has(name)) {
      return { pid, name: liveName, ok: false, message: `受保护的系统进程：${liveName}` };
    }
    if (name === "daozai" && !CONFIG.allowKillDaozai) {
      return { pid, name: liveName, ok: false, message: "岛仔自身不能从这里结束" };
    }
    if (expectName && name !== expectName) {
      return { pid, name: liveName, ok: false, message: `PID ${pid} 现在是 ${liveName}` };
    }
    const killed = await taskkill(pid);
    if (killed.ok) {
      stats.kills += 1;
      stats.lastKillAt = Date.now();
      return { pid, name: liveName, ok: true, message: "已结束" };
    }
    // 已经自己退出的也算达成目标
    const gone = /找不到|没有运行|not found|no running/i.test(killed.message || "");
    if (gone) return { pid, name: liveName, ok: true, message: "已结束" };
    return { pid, name: liveName, ok: false, message: killed.message };
  }));

  let done = results.filter((item) => item.ok).length;
  let total = results.length;
  const name = body.name ? String(body.name) : "进程";

  // 树杀：只发了根 PID，/T 会带走子进程；数量按整组报
  const group = Array.isArray(body.group)
    ? body.group.map((value) => Number(value)).filter((pid) => Number.isInteger(pid) && pid > 0)
    : [];
  if (group.length > results.length && done === results.length) {
    done = group.length;
    total = group.length;
  } else if (group.length > results.length) {
    total = group.length;
  }

  const message = done === total
    ? `已结束 ${name}（${done} 个进程）`
    : `已结束 ${name} ${done}/${total} 个进程`;
  log(`kill name=${name} ok=${done}/${total} perPidMs=${Date.now() - t0} pids=${pids.join(",")} group=${group.length}`);
  return {
    status: 200,
    body: { ok: done > 0, name, killed: done, total, message, results },
  };
}

async function handleKillRequest(req, res) {
  const contentType = String(req.headers["content-type"] || "").toLowerCase();
  if (!contentType.startsWith("application/json")) {
    send(res, 415, { ok: false, message: "只接受 application/json" });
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
      send(res, 413, { ok: false, message: "请求体超过 8 KiB" });
      return;
    }
    let body = null;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      send(res, 400, { ok: false, message: "请求不是有效 JSON" });
      return;
    }
    try {
      const result = await handleKill(body);
      send(res, result.status, result.body);
    } catch (error) {
      log(`kill 处理异常：${error && error.message ? error.message : error}`);
      send(res, 500, { ok: false, message: "结束进程时出错，未确认结果" });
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
  // /kill 始终要求令牌；读接口在 requireToken 时要求。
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
    send(res, 200, data);
    return;
  }
  send(res, 200, {
    ok: true,
    version: 3,
    write: true,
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

function probeHealth(port, timeoutMs = 1200) {
  return new Promise((resolve) => {
    const headers = {};
    if (CONFIG.requireToken) headers.Authorization = `Bearer ${TOKEN}`;
    const req = httpRequest({ host: "127.0.0.1", port, path: "/health", method: "GET", headers, timeout: timeoutMs }, (res) => {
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
  return reply.json.ok === true && reply.json.pid === info.pid && reply.json.instance === info.instance;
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
