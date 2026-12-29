#!/usr/bin/env node
// 一键启动：没有在运行就后台启动桥接器，等它就绪，把配对令牌复制到剪贴板，打印接下来要填的两样东西。
// 用法：双击 quick-start.cmd（或 node quick-start.mjs [--port 39778]）
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { request as httpRequest } from "node:http";

const HERE = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const portIndex = argv.indexOf("--port");
let port = 39778;
try {
  const config = JSON.parse(readFileSync(join(HERE, "config.json"), "utf8"));
  if (Number.isInteger(config.port) && config.port > 0) port = config.port;
} catch { /* 用默认端口 */ }
if (portIndex >= 0 && /^\d+$/.test(argv[portIndex + 1] || "")) port = Number(argv[portIndex + 1]);

const URL_PROCS = `http://127.0.0.1:${port}/procs`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function readToken() {
  try {
    const raw = readFileSync(join(HERE, "token.txt"), "utf8").trim();
    return raw.length >= 16 ? raw : "";
  } catch {
    return "";
  }
}

function probe(token) {
  return new Promise((resolve) => {
    const req = httpRequest({
      host: "127.0.0.1", port, path: "/health", method: "GET", timeout: 1200,
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { body += chunk; });
      res.on("end", () => {
        try {
          const json = JSON.parse(body);
          resolve(res.statusCode === 200 && json.ok ? json : null);
        } catch { resolve(null); }
      });
    });
    req.on("error", () => resolve(null));
    req.on("timeout", () => { req.destroy(); resolve(null); });
    req.end();
  });
}

async function main() {
  let token = readToken();
  let info = token ? await probe(token) : null;
  let started = false;

  if (!info) {
    // 后台启动桥接器（不弹窗口）。已经有别的桥接器在跑时，新进程会自己退出，下面等到原来的健康检查即可。
    const args = [join(HERE, "proc-bridge.mjs")];
    if (portIndex >= 0) args.push("--port", String(port));
    const child = spawn(process.execPath, args, { cwd: HERE, detached: true, stdio: "ignore", windowsHide: true });
    child.unref();
    started = true;
    for (let i = 0; i < 80 && !info; i += 1) {
      await sleep(250);
      token = readToken();
      if (token) info = await probe(token);
    }
  }

  if (!info) {
    console.error("桥接器没能在 20 秒内启动。请查看本目录的 proc-bridge.log，或直接运行 node proc-bridge.mjs 看报错。");
    process.exit(1);
  }

  let copied = false;
  if (token) {
    const clip = spawnSync("clip.exe", { input: token });
    copied = !clip.error && clip.status === 0;
  }

  console.log("");
  console.log(started ? "✔ 桥接器已在后台启动" : "✔ 桥接器已经在运行");
  console.log(`  接口：${URL_PROCS}`);
  if (copied) console.log("✔ 配对令牌已复制到剪贴板（就是 token.txt 里的那串）");
  else console.log("! 没能自动复制令牌，请打开本目录的 token.txt 手动复制（或运行 node proc-bridge.mjs --token）");

  console.log("");
  console.log("接下来在岛仔里做（只需一次）：");
  console.log("  1. 安装并启用插件「进程管理器」");
  console.log("  2. 设置 → 插件 → 已安装 → 进程管理器 → 授权数据源");
  console.log(`     地址：${URL_PROCS}`);
  console.log("     配对令牌：点一下输入框，Ctrl+V 粘贴（刚才已复制）");
  console.log("  3. 点保存 / 授权，展开岛仔就能看到排行");
  console.log("");
  console.log("要结束应用：在状态页点应用那一行 → 点「确认」。");
  console.log("停止桥接器：双击 stop-bridge.cmd（或 node proc-bridge.mjs --stop）。");
}

main().catch((error) => {
  console.error("出了点问题：", error && error.message ? error.message : error);
  process.exit(1);
});
