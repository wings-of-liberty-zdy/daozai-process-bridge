// 桥接器集成测试：权限校验、快照 503 → 恢复、正常停止、过期 PID 指向别的 Node 应用时不误杀。
// 在临时目录复制一份桥接器运行，使用随机空闲端口，不碰本机正在用的 39778。
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { spawn, execFile } from "node:child_process";
import { mkdtempSync, copyFileSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

function request(port, path, headers = {}) {
  return new Promise((resolve) => {
    const req = http.request({ host: "127.0.0.1", port, path, method: "GET", headers, timeout: 6000 }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { body += chunk; });
      res.on("end", () => {
        let json = null;
        try { json = JSON.parse(body); } catch { /* 保留文本 */ }
        resolve({ status: res.statusCode, body, json });
      });
    });
    req.on("error", (error) => resolve({ status: 0, body: "", error: error.message }));
    req.on("timeout", () => { req.destroy(); resolve({ status: 0, body: "", error: "timeout" }); });
    req.end();
  });
}

function runCli(args, cwd) {
  return new Promise((resolve) => {
    execFile(process.execPath, ["proc-bridge.mjs", ...args], { cwd, timeout: 20000 }, (error, stdout, stderr) => {
      resolve({ code: error && typeof error.code === "number" ? error.code : error ? 1 : 0, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

function waitExit(child, timeoutMs) {
  if (child.exitCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    child.once("exit", () => { clearTimeout(timer); resolve(true); });
  });
}

async function waitHealth(port, token, timeoutMs = 15000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const reply = await request(port, "/health", { Authorization: `Bearer ${token}` });
    if (reply.status === 200 && reply.json && reply.json.ok) return reply.json;
    await delay(200);
  }
  return null;
}

test("桥接器：鉴权、快照恢复、停止与过期 PID 安全", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "daozai-bridge-test-"));
  for (const name of ["proc-bridge.mjs", "collector.ps1"]) copyFileSync(join(ROOT, name), join(dir, name));
  const port = await freePort();
  writeFileSync(join(dir, "config.json"), JSON.stringify({ port, maxProcs: 600, refreshMs: 1500, requireToken: true }));

  let bridge = null;
  let logs = "";
  const startBridge = () => {
    bridge = spawn(process.execPath, ["proc-bridge.mjs"], { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
    bridge.stdout.setEncoding("utf8");
    bridge.stderr.setEncoding("utf8");
    bridge.stdout.on("data", (chunk) => { logs += chunk; });
    bridge.stderr.on("data", (chunk) => { logs += chunk; });
    return bridge;
  };
  const token = () => readFileSync(join(dir, "token.txt"), "utf8").trim();
  const pidFile = () => JSON.parse(readFileSync(join(dir, "proc-bridge.pid"), "utf8"));

  try {
    startBridge();
    // token.txt 在启动时生成
    let info = null;
    for (let i = 0; i < 40 && !existsSync(join(dir, "token.txt")); i += 1) await delay(100);
    info = await waitHealth(port, token());
    assert.ok(info, `桥接器应能启动：${logs}`);

    await t.test("未授权、错误 Host、浏览器来源、非固定路径都被拒绝", async () => {
      const auth = { Authorization: `Bearer ${token()}` };
      assert.equal((await request(port, "/health")).status, 401);
      assert.equal((await request(port, "/procs")).status, 401);
      assert.equal((await request(port, "/procs", { Authorization: "Bearer wrong-token-0000000000" })).status, 401);
      assert.equal((await request(port, "/health", { ...auth, Host: "evil.example" })).status, 403);
      assert.equal((await request(port, "/health", { ...auth, Host: `evil.example:${port}` })).status, 403);
      assert.equal((await request(port, "/health", { ...auth, Origin: "http://evil.example" })).status, 403);
      assert.equal((await request(port, "/health", { ...auth, "Sec-Fetch-Site": "cross-site" })).status, 403);
      assert.equal((await request(port, "/", auth)).status, 404);
      assert.equal((await request(port, "/procs?x=1", auth)).status, 400);
      assert.equal((await request(port, "/procs/x", auth)).status, 404);
      // 正确的 Host（127.0.0.1:端口）能用
      assert.equal((await request(port, "/health", { ...auth, Host: `127.0.0.1:${port}` })).status, 200);
      // 只读插件用查询参数带令牌：不带 Authorization 也能读
      assert.equal((await request(port, `/procs?token=${token()}`)).status, 200);
      assert.equal((await request(port, "/procs?token=wrong-token-000000000000")).status, 401);
      assert.equal((await request(port, "/procs?token=wrong&x=1")).status, 400);
      // 非 GET 拒绝
      const post = await new Promise((resolve) => {
        const req = http.request({ host: "127.0.0.1", port, path: "/procs", method: "POST", headers: auth }, (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode));
        });
        req.on("error", () => resolve(0));
        req.end("{}");
      });
      assert.equal(post, 405);
    });

    await t.test("/procs 返回带时间戳的快照，并带 cpuReady 标记", async () => {
      const reply = await request(port, "/procs", { Authorization: `Bearer ${token()}` });
      assert.equal(reply.status, 200);
      assert.equal(typeof reply.json.at, "number");
      assert.ok(Array.isArray(reply.json.procs) && reply.json.procs.length > 0);
      assert.ok(reply.json.mem && reply.json.mem.totalMB > 0);
      assert.equal(typeof reply.json.cpuReady, "boolean");
      assert.ok(Object.keys(reply.json).includes("cpu"));
    });

    await t.test("采集器挂掉后 /procs 返回 503，不是旧快照；重启后恢复 200", async () => {
      const log = readFileSync(join(dir, "proc-bridge.log"), "utf8");
      const found = [...log.matchAll(/采集器已启动 pid=(\d+)/g)];
      assert.ok(found.length > 0, "日志应有采集器 pid");
      const collectorPid = Number(found[found.length - 1][1]);
      process.kill(collectorPid);
      await delay(1800);
      const down = await request(port, "/procs", { Authorization: `Bearer ${token()}` });
      assert.equal(down.status, 503);
      assert.equal(down.json && down.json.code, "collector_unavailable");

      let recovered = null;
      const until = Date.now() + 15000;
      while (Date.now() < until) {
        const again = await request(port, "/procs", { Authorization: `Bearer ${token()}` });
        if (again.status === 200) { recovered = again.json; break; }
        await delay(500);
      }
      assert.ok(recovered, "采集器自动重启后 /procs 应恢复 200");
      assert.equal(typeof recovered.at, "number");
    });

    await t.test("正常停止：--stop 退出 0，桥接器进程退出，pid 文件删除", async () => {
      const result = await runCli(["--stop"], dir);
      assert.equal(result.code, 0, result.stderr + result.stdout);
      assert.equal(await waitExit(bridge, 8000), true, "桥接器应退出");
      assert.equal(existsSync(join(dir, "proc-bridge.pid")), false);
      assert.equal((await request(port, "/health")).status, 0);
    });

    await t.test("重启后实例 ID 变化；过期 pid 指向另一个 Node 应用时 --stop 不杀它", async () => {
      startBridge();
      const info2 = await waitHealth(port, token());
      assert.ok(info2, "重启后应健康");
      assert.notEqual(info2.instance, info.instance, "重启后实例 ID 应变化");
      assert.equal((await runCli(["--status"], dir)).stdout.includes('"running": true'), true);

      const fake = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
      await delay(600);
      // 模拟"重启后 PID 被另一个 Node 应用复用"：pid 文件里是假实例 + 假进程
      writeFileSync(join(dir, "proc-bridge.pid"), JSON.stringify({ pid: fake.pid, instance: "deadbeefdeadbeef", port, startedAt: 1 }));
      const refused = await runCli(["--stop"], dir);
      assert.equal(refused.code, 1, "身份无法证明时应拒绝停止");
      assert.match(refused.stderr, /没有结束任何进程/);
      await delay(1200);
      assert.doesNotThrow(() => process.kill(fake.pid, 0), "另一个 Node 应用必须还活着");
      assert.equal((await request(port, "/health", { Authorization: `Bearer ${token()}` })).status, 200, "真正的桥接器也必须还活着");
      const st = JSON.parse((await runCli(["--status"], dir)).stdout);
      assert.equal(st.running, false, "pid 文件被改错时 status 应报 running:false");

      // 恢复正确的 pid 文件后能正常停止
      writeFileSync(join(dir, "proc-bridge.pid"), JSON.stringify({ pid: info2.pid, instance: info2.instance, port, startedAt: info2.startedAt }));
      const stopped = await runCli(["--stop"], dir);
      assert.equal(stopped.code, 0, stopped.stderr + stopped.stdout);
      assert.equal(await waitExit(bridge, 8000), true);
      assert.doesNotThrow(() => process.kill(fake.pid, 0), "另一个 Node 应用仍然活着");
      fake.kill();
    });

    await t.test("只做合作式停止：握手成功但对方不退出时，--stop 超时退出 1 且不强制结束它", async () => {
      // 一个会应答 /health 握手、但故意不理会 stop.request 的假实例：验证 stop() 没有 PID 强杀分支
      const fakeScript = [
        'import http from "node:http";',
        'const port = Number(process.argv[2]);',
        'const instance = "fake-instance-0001";',
        'const server = http.createServer((req, res) => {',
        '  if (req.url === "/health") {',
        '    res.writeHead(200, { "Content-Type": "application/json" });',
        '    res.end(JSON.stringify({ ok: true, pid: process.pid, instance }));',
        '  } else { res.writeHead(404); res.end("{}"); }',
        '});',
        'server.listen(port, "127.0.0.1");',
      ].join("\n");
      writeFileSync(join(dir, "fake-health.mjs"), fakeScript);
      const fake = spawn(process.execPath, ["fake-health.mjs", String(port)], { cwd: dir, stdio: "ignore" });
      try {
        let ready = null;
        for (let i = 0; i < 50 && !ready; i += 1) {
          await delay(200);
          const reply = await request(port, "/health");
          if (reply.status === 200) ready = reply.json;
        }
        assert.ok(ready, "假实例应已就绪");
        writeFileSync(join(dir, "proc-bridge.pid"), JSON.stringify({ pid: fake.pid, instance: "fake-instance-0001", port, startedAt: Date.now() }));
        const result = await runCli(["--stop"], dir);
        assert.equal(result.code, 1, "对不响应的实例应退出 1");
        assert.match(result.stderr, /未强制结束|没有确认/);
        assert.doesNotThrow(() => process.kill(fake.pid, 0), "超时后也不能强制结束进程");
        assert.equal((await request(port, "/health")).status, 200, "假实例应仍存活");
      } finally {
        try { fake.kill(); } catch { /* 忽略 */ }
        try { writeFileSync(join(dir, "stop.request"), ""); } catch { /* 忽略 */ }
      }
    });
  } finally {
    try { bridge?.kill(); } catch { /* 忽略 */ }
    await delay(500);
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }
});
