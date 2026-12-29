#!/usr/bin/env node
// 一键启动：没有在运行就后台启动桥接器并等到它就绪；打印令牌位置与接下来要填的内容。
// 默认不会把写入版令牌放进剪贴板；要复制请由用户明确加 --copy。
// 健康探测不带令牌，并先核对 /health 返回的实例与 proc-bridge.pid 一致，不会把令牌发给未知服务。
// 用法：双击 quick-start.cmd（或 node quick-start.mjs [--port 39778] [--copy]）
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { request as httpRequest } from "node:http";

const HERE = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const portIndex = argv.indexOf("--port");
const wantCopy = argv.includes("--copy");
let port = 39778;
try {
  const config = JSON.parse(readFileSync(join(HERE, "config.json"), "utf8"));
  if (Number.isInteger(config.port) && config.port > 0) port = config.port;
} catch { /* 用默认端口 */ }
if (portIndex >= 0 && /^\d+$/.test(argv[portIndex + 1] || "")) port = Number(argv[portIndex + 1]);

const URL_PROCS = `http://127.0.0.1:${port}/procs`;
const PID_PATH = join(HERE, "proc-bridge.pid");
const TOKEN_PATH = join(HERE, "token.txt");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function readPidFile() {
  try {
    const info = JSON.parse(readFileSync(PID_PATH, "utf8"));
    if (info && Number.isInteger(info.pid) && typeof info.instance === "string" && info.instance) return info;
  } catch { /* 没有或不是 JSON */ }
  return null;
}

function readToken() {
  try {
    const raw = readFileSync(TOKEN_PATH, "utf8").trim();
    return raw.length >= 16 ? raw : "";
  } catch {
    return "";
  }
}

// 只探测 /health（不需要令牌），返回 JSON 或 null
function probe() {
  return new Promise((resolve) => {
    const req = httpRequest({ host: "127.0.0.1", port, path: "/health", method: "GET", timeout: 1200 }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { body += chunk; });
      res.on("end", () => {
        try {
          const json = JSON.parse(body);
          resolve(res.statusCode === 200 && json && json.ok && json.app === "daozai-process-bridge" ? json : null);
        } catch { resolve(null); }
      });
    });
    req.on("error", () => resolve(null));
    req.on("timeout", () => { req.destroy(); resolve(null); });
    req.end();
  });
}

// 只有 /health 返回的 pid + instance 都和本目录的 proc-bridge.pid 一致，才认为「本目录的桥接器在运行」
async function probeExpected() {
  const info = readPidFile();
  if (!info) return null;
  const health = await probe();
  if (!health || health.pid !== info.pid || health.instance !== info.instance) return null;
  return health;
}

async function main() {
  let health = await probeExpected();
  let started = false;
  if (!health) {
    const other = await probe();
    if (other) {
      console.error("端口 " + port + " 上有别的桥接器在响应，但不是本目录启动的实例（proc-bridge.pid 对不上）。");
      console.error("不会向它发送令牌。请先停掉占用端口的程序，或改端口：node proc-bridge.mjs --port 39779");
      process.exit(1);
    }
    const args = [join(HERE, "proc-bridge.mjs")];
    if (portIndex >= 0) args.push("--port", String(port));
    const child = spawn(process.execPath, args, { cwd: HERE, detached: true, stdio: "ignore", windowsHide: true });
    child.unref();
    started = true;
    for (let i = 0; i < 80 && !health; i += 1) {
      await sleep(250);
      health = await probeExpected();
    }
  }

  if (!health) {
    console.error("桥接器没能在 20 秒内启动。请查看本目录的 proc-bridge.log，或直接运行 node proc-bridge.mjs 看报错。");
    process.exit(1);
  }

  const token = readToken();
  console.log("");
  console.log(started ? "✔ 桥接器已在后台启动" : "✔ 桥接器已经在运行");
  console.log(`  接口：${URL_PROCS}`);
  console.log("");
  console.log("接下来在岛仔里做（只需一次）：");
  console.log("  1. 安装并启用插件「进程管理器」");
  console.log("  2. 设置 → 插件 → 已安装 → 进程管理器 → 授权数据源");
  console.log(`     地址：${URL_PROCS}`);
  console.log("     配对令牌：从本目录的 token.txt 里复制（用记事本打开，全选复制那一串）");
  console.log("  3. 点保存 / 授权，展开岛仔就能看到排行");
  console.log("");
  console.log("注意：配对令牌可以用来结束本机进程，请不要截图或发给别人。");
  console.log("");
  console.log("停止桥接器：双击 stop-bridge.cmd（或 node proc-bridge.mjs --stop）。");

  // 是否把令牌放进剪贴板：只由用户明确选择（--copy 参数，或在窗口里回答 Y）。
  // 剪贴板历史 / 同步 / 岛仔剪贴板可能保留它，所以默认不复制。
  let doCopy = wantCopy;
  if (!doCopy && token && (process.stdin.isTTY === true || process.env.DAOZAI_ASK_COPY === "1")) {
    const { createInterface } = await import("node:readline/promises");
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    let answer = "";
    try {
      answer = await rl.question("要把配对令牌复制到剪贴板吗？输入 Y 再回车 = 复制；直接回车 = 不复制（令牌留在 token.txt）: ");
    } catch { answer = ""; }
    rl.close();
    doCopy = /^(y|yes|是)$/i.test(String(answer).trim());
  }

  if (doCopy) {
    if (!token) {
      console.log("");
      console.log("! 没有找到 token.txt，先把桥接器启动一次再试。");
      process.exit(1);
    }
    const clip = spawnSync("clip.exe", { input: token });
    if (clip.error || clip.status !== 0) {
      console.log("");
      console.log("! 复制失败，请手动打开 token.txt 复制。");
      process.exit(1);
    }
    console.log("");
    console.log("已把配对令牌复制到剪贴板：去岛仔「授权数据源」的配对令牌栏按 Ctrl+V 粘贴，然后保存。");
    console.log("用完可以清除剪贴板（Win+V 可删历史）。");
  } else if (!wantCopy) {
    console.log("");
    console.log("没有复制到剪贴板：请用记事本打开本目录的 token.txt 复制那一串，或之后运行 node quick-start.mjs --copy。");
  }
}

main().catch((error) => {
  console.error("出了点问题：", error && error.message ? error.message : error);
  process.exit(1);
});
