#!/usr/bin/env node
// 岛仔「进程管理器」本机桥接器（只读版）
// 职责：给岛仔插件提供本机进程只读快照（GET /procs）和健康检查（GET /health）。
// 只监听 127.0.0.1；不提供任何修改、结束进程的接口。
import { createServer } from "node:http";
import { spawn, execFile, execFileSync } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  appendFileSync, existsSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = join(HERE, "config.json");
const TOKEN_PATH = join(HERE, "token.txt");
const LOG_PATH = join(HERE, "proc-bridge.log");
const PID_PATH = join(HERE, "proc-bridge.pid");
const STOP_PATH = join(HERE, "stop.request");

const DEFAULTS = {
  port: 39778,
  maxProcs: 600,
  refreshMs: 1500,
  // false：回环地址上不校验令牌（默认，插件授权零配置）。
  // true：要求 Authorization: Bearer <token.txt>。
  requireToken: false,
};

const PROTECTED = new Set([
  "idle", "system", "system idle process", "registry", "memory compression",
  "secure system", "csrss", "wininit", "winlogon", "services", "lsass", "smss",
  "sihost", "fontdrvhost", "audiodg", "dwm", "wudfhost", "spoolsv", "msmpeng",
]);

function loadConfig() {
  try {
    if (!existsSync(CONFIG_PATH)) return { ...DEFAULTS };
    return { ...DEFAULTS, ...JSON.parse(readFileSync(CONFIG_PATH, "utf8")) };
  } catch {
    return { ...DEFAULTS };
  }
}

const CONFIG = loadConfig();
const LOG_MAX = 512 * 1024;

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
  if (process.argv.includes("--verbose")) process.stdout.write(line);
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

const stats = { procs: 0, lastProcsAt: 0 };

function authorized(header) {
  const match = /^Bearer\s+(\S+)$/i.exec(String(header || "").trim());
  if (!match) return false;
  const got = Buffer.from(match[1]);
  const want = Buffer.from(TOKEN);
  return got.length === want.length && timingSafeEqual(got, want);
}

// ── 进程快照采集：常驻 PowerShell 子进程，一次一行 JSON ─────────────────────
let collector = null;
let queue = [];
let askChain = Promise.resolve();
let snapshot = null;
let snapshotAt = 0;

function startCollector() {
  const ps = join(process.env.SystemRoot || "C:\\Windows",
    "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const child = spawn(ps, [
    "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
    "-File", join(HERE, "collector.ps1"),
  ], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });

  let buffer = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      const resolve = queue.shift();
      if (!resolve) continue;
      try {
        resolve(JSON.parse(line));
      } catch (error) {
        log(`采集结果不是 JSON: ${error.message}`);
        resolve(null);
      }
    }
  });
  const failed = (reason) => {
    if (collector !== child) return;
    collector = null;
    const waiting = queue;
    queue = [];
    for (const resolve of waiting) resolve(null);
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
  return new Promise((resolve) => {
    if (!collector) {
      resolve(null);
      return;
    }
    const wrapped = (value) => {
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      const index = queue.indexOf(wrapped);
      if (index >= 0) queue.splice(index, 1);
      resolve(null);
    }, 4000);
    queue.push(wrapped);
    try {
      collector.stdin.write("snap\n");
    } catch (error) {
      const index = queue.indexOf(wrapped);
      if (index >= 0) queue.splice(index, 1);
      clearTimeout(timer);
      resolve(null);
      log(`写采集器 stdin 失败: ${error.message}`);
    }
  });
}

function takeSnapshot() {
  askChain = askChain.then(async () => {
    const value = await askCollector();
    if (value) {
      snapshot = trim(value);
      snapshotAt = Date.now();
    }
    return snapshot;
  });
  return askChain;
}

async function freshSnapshot(maxAgeMs, force = false) {
  if (!force && snapshot && Date.now() - snapshotAt <= maxAgeMs) return snapshot;
  const value = await takeSnapshot();
  return value;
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

const server = createServer(async (req, res) => {
  const url = new URL(req.url || "/", "http://127.0.0.1");
  // 浏览器发起的跨站请求一定带 Origin / Sec-Fetch-Site，这里直接挡掉，
  // 避免网页借本机回环读取这份进程清单。
  if (req.headers.origin || req.headers["sec-fetch-site"]) {
    send(res, 403, { ok: false, message: "不接受浏览器来源的请求" });
    return;
  }
  if (CONFIG.requireToken && !authorized(req.headers.authorization)) {
    send(res, 401, { ok: false, message: "需要 Bearer 令牌（看 token.txt）" });
    return;
  }
  if (req.method === "GET" && (url.pathname === "/procs" || url.pathname === "/")) {
    const data = await freshSnapshot(CONFIG.refreshMs);
    if (!data) {
      send(res, 503, { ok: false, message: "进程采集暂不可用" });
      return;
    }
    stats.procs += 1;
    stats.lastProcsAt = Date.now();
    send(res, 200, data);
    return;
  }
  if (req.method === "GET" && url.pathname === "/health") {
    send(res, 200, {
      ok: true,
      version: 1,
      uptimeSec: Math.round(process.uptime()),
      snapshotAt,
      port: CONFIG.port,
      collector: Boolean(collector),
      stats,
    });
    return;
  }
  send(res, 404, { ok: false, message: "未知接口" });
});

// ── 启动 / 停止 ─────────────────────────────────────────────────────────────
function readPid() {
  try {
    const pid = Number(readFileSync(PID_PATH, "utf8").trim());
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// 重启后 PID 会被别的程序复用（出现过 pid 文件里的 36408 变成了 conhost），
// 必须确认这个 PID 现在真的是 node 进程，才能当成"桥接器已在运行"。
function processNameOf(pid) {
  try {
    const out = execFileSync("tasklist.exe", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], {
      windowsHide: true,
      encoding: "utf8",
      timeout: 4000,
    });
    const line = String(out).split(/\r?\n/).find((row) => row.trim().startsWith('"'));
    if (!line) return "";
    const cell = line.split(",")[0] || "";
    return cell.replace(/^"|"$/g, "").trim().toLowerCase();
  } catch {
    return "";
  }
}

function isBridge(pid) {
  return alive(pid) && processNameOf(pid) === "node.exe";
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
  console.log(`进程 ${data.count} 个 · CPU ${data.cpu}% · 内存 ${data.mem.usedPct}% (${data.mem.usedMB}/${data.mem.totalMB} MB)`);
  console.log(top.join("\n"));
  collector?.stdin.write("quit\n");
  collector?.kill();
  process.exit(0);
}

function stop() {
  const pid = readPid();
  if (!pid || !isBridge(pid)) {
    console.log("桥接器没在运行");
    if (pid) { try { unlinkSync(PID_PATH); } catch { /* 忽略 */ } }
    return;
  }
  writeFileSync(STOP_PATH, String(Date.now()), "utf8");
  const until = Date.now() + 4000;
  const tick = () => {
    if (!alive(pid)) {
      console.log(`桥接器已退出 pid=${pid}`);
      try { unlinkSync(PID_PATH); } catch { /* 忽略 */ }
      return;
    }
    if (Date.now() > until) {
      try { process.kill(pid); } catch { /* 忽略 */ }
      try { unlinkSync(STOP_PATH); } catch { /* 忽略 */ }
      console.log(`已强制结束 pid=${pid}`);
      return;
    }
    setTimeout(tick, 200);
  };
  setTimeout(tick, 200);
}

function status() {
  const pid = readPid();
  const running = Boolean(pid && isBridge(pid));
  console.log(JSON.stringify({
    running,
    pid: running ? pid : null,
    port: CONFIG.port,
    token: TOKEN_PATH,
    log: LOG_PATH,
  }, null, 2));
}

async function serve() {
  const existing = readPid();
  if (existing && existing !== process.pid && isBridge(existing)) {
    console.error(`桥接器已在运行 pid=${existing}，先执行 node proc-bridge.mjs --stop`);
    process.exit(1);
  }
  if (existing && existing !== process.pid) {
    log(`清理过期 pid 文件：${existing}（现在是 ${processNameOf(existing) || "已退出"}）`);
  }
  writeFileSync(PID_PATH, String(process.pid), "utf8");
  startCollector();

  const shutdown = (reason) => {
    log(`退出：${reason}`);
    try { unlinkSync(PID_PATH); } catch { /* 忽略 */ }
    try { collector?.stdin.write("quit\n"); } catch { /* 忽略 */ }
    collector?.kill();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1200).unref();
  };

  server.on("error", (error) => {
    log(`监听失败：${error.message}`);
    console.error(`监听 127.0.0.1:${CONFIG.port} 失败：${error.message}`);
    try { unlinkSync(PID_PATH); } catch { /* 忽略 */ }
    process.exit(1);
  });
  server.listen(CONFIG.port, "127.0.0.1", () => {
    log(`桥接器监听 http://127.0.0.1:${CONFIG.port}/ pid=${process.pid}`);
    console.log(`桥接器已启动：http://127.0.0.1:${CONFIG.port}/procs`);
  });

  await freshSnapshot(CONFIG.refreshMs, true);
  const timer = setInterval(() => {
    if (existsSync(STOP_PATH)) {
      try { unlinkSync(STOP_PATH); } catch { /* 忽略 */ }
      shutdown("收到 stop.request");
      return;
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

const argv = process.argv.slice(2);
if (argv.includes("--once")) await once();
else if (argv.includes("--stop")) stop();
else if (argv.includes("--status")) status();
else if (argv.includes("--token")) console.log(TOKEN);
else await serve();
