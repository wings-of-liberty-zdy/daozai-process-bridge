// 采集器（collector.ps1）第一次与第二次采样的区别：首次没有 CPU 差值，不能把 0% 当真实读数。
// 用与桥接器相同的 -EncodedCommand 方式启动（不带 -ExecutionPolicy Bypass）。
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

test("collector：首次采样 cpuReady=false / cpu=null，第二次才有数字", async () => {
  const src = readFileSync(join(ROOT, "collector.ps1"), "utf8");
  const encoded = Buffer.from(src, "utf16le").toString("base64");
  const ps = join(process.env.SystemRoot || "C:\\Windows",
    "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const child = spawn(ps, ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], {
    stdio: ["pipe", "pipe", "inherit"],
    windowsHide: true,
  });
  child.stdout.setEncoding("utf8");
  let buffer = "";
  const lines = [];
  let wake = null;
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (line) {
        lines.push(line);
        if (wake) { const fn = wake; wake = null; fn(); }
      }
    }
  });
  const readLine = (index) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`collector 超时；已收 ${lines.length} 行`)), 40000);
    const check = () => {
      if (lines.length > index) {
        clearTimeout(timer);
        resolve(JSON.parse(lines[index]));
      } else {
        wake = check;
      }
    };
    check();
  });

  try {
    child.stdin.write("snap\n");
    const first = await readLine(0);
    assert.equal(first.cpuReady, false, "第一次采样不应标记 cpuReady");
    assert.equal(first.cpu, null, "第一次采样的 cpu 不能是 0");
    assert.ok(Array.isArray(first.procs) && first.procs.length > 0);
    assert.ok(first.mem.totalMB > 0, "内存应该是有效读数");
    assert.ok(first.procs.every((p) => p.cpuPct < 0), "第一次每个进程的 CPU 增量应为 -1");
    assert.ok(first.procs.every((p) => typeof p.startedAt === "number"), "每个进程应带 startedAt 字段");
    assert.ok(first.procs.filter((p) => p.startedAt > 0).length > 20, "大多数进程应有正的创建时间（Unix 毫秒）");

    child.stdin.write("snap\n");
    const second = await readLine(1);
    assert.equal(second.cpuReady, true);
    assert.equal(typeof second.cpu, "number");
    assert.ok(second.cpu >= 0 && second.cpu <= 100);
    assert.ok(second.at >= first.at);
  } finally {
    try { child.stdin.write("quit\n"); } catch { /* 忽略 */ }
    child.kill();
  }
});
