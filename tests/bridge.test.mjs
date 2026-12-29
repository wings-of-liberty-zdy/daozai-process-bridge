// 桥接器 v2.1 集成测试：令牌迁移、/health 免令牌、/procs 实例与 startedAt、
// /kill 逐个实例核对（保护、自身、名字不符、创建时间不符都整体拒绝）、含子进程的逐实例结束、
// 同名不同实例互不影响、/procs 截断不影响执行器全量核对、采集器 503→恢复、停止与过期 PID 安全。
// 纯离线：临时目录 + 随机空闲端口，绝不碰本机 39778 的桥接器；结束测试只用测试自己派生的 node 子进程。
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
const TOKEN_FORMAT = /^dz2-[0-9a-f]{32}$/;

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

function postJson(port, path, body, headers = {}) {
  return new Promise((resolve) => {
    const payload = typeof body === "string" ? body : JSON.stringify(body);
    const req = http.request({
      host: "127.0.0.1", port, path, method: "POST", timeout: 8000,
      headers: { "Content-Type": "application/json", ...headers },
    }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { text += chunk; });
      res.on("end", () => {
        let json = null;
        try { json = JSON.parse(text); } catch { /* 保留文本 */ }
        resolve({ status: res.statusCode, body: text, json });
      });
    });
    req.on("error", (error) => resolve({ status: 0, body: "", error: error.message }));
    req.on("timeout", () => { req.destroy(); resolve({ status: 0, body: "", error: "timeout" }); });
    req.end(payload);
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

async function waitHealth(port, timeoutMs = 15000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const reply = await request(port, "/health");
    if (reply.status === 200 && reply.json && reply.json.ok) return reply.json;
    await delay(200);
  }
  return null;
}

async function findProc(port, auth, pid, timeoutMs = 9000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const reply = await request(port, "/procs", auth);
    if (reply.status === 200 && reply.json) {
      const found = (reply.json.procs || []).find((p) => p.pid === pid);
      if (found) return found;
    }
    await delay(300);
  }
  return null;
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return Boolean(error && error.code === "EPERM"); }
}

function prepareDir(files) {
  const dir = mkdtempSync(join(tmpdir(), "daozai-bridge-test-"));
  for (const name of ["proc-bridge.mjs", "collector.ps1", "kill-executor.ps1"]) copyFileSync(join(ROOT, name), join(dir, name));
  for (const [name, content] of Object.entries(files || {})) writeFileSync(join(dir, name), content, "utf8");
  return dir;
}

test("桥接器 v2.1：令牌迁移、鉴权、实例核对结束、截断/恢复/停止", async (t) => {
  const port = await freePort();
  const dir = prepareDir({ "config.json": JSON.stringify({ port, maxProcs: 600, refreshMs: 1500, requireToken: true, allowKillDaozai: false }) });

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
  let extraBridge = null;
  let extraDir = null;

  try {
    startBridge();
    for (let i = 0; i < 40 && !existsSync(join(dir, "token.txt")); i += 1) await delay(100);
    const info = await waitHealth(port);
    assert.ok(info, `桥接器应能启动：${logs}`);

    await t.test("令牌是 dz2- 写入版格式；/health 免令牌且不含进程数据；/procs、/kill 仍需令牌", async () => {
      assert.match(token(), TOKEN_FORMAT);
      const auth = { Authorization: `Bearer ${token()}` };
      // /health 不带令牌可用，只含实例信息，不含进程列表 / 进程名
      const health = await request(port, "/health");
      assert.equal(health.status, 200);
      assert.equal(health.json.writeProtocol, 2);
      assert.equal(health.json.procs, undefined);
      assert.equal(JSON.stringify(health.json).includes("vivaldi"), false);
      // /procs 不带令牌 → 401；错令牌 → 401
      assert.equal((await request(port, "/procs")).status, 401);
      assert.equal((await request(port, "/procs", { Authorization: "Bearer dz2-00000000000000000000000000000000" })).status, 401);
      assert.equal((await request(port, "/procs", auth)).status, 200);
      // /kill 不带令牌 → 401
      assert.equal((await postJson(port, "/kill", { targets: [{ pid: 1, name: "x", startedAt: 1 }] })).status, 401);
      // 旧式 32hex 令牌（dz2- 之前）一律 401
      assert.equal((await request(port, "/procs", { Authorization: "Bearer 0123456789abcdef0123456789abcdef" })).status, 401);
      // Host / 浏览器来源 / 固定路径 / 查询串
      assert.equal((await request(port, "/health", { Host: "evil.example" })).status, 403);
      assert.equal((await request(port, "/health", { Origin: "http://evil.example" })).status, 403);
      assert.equal((await request(port, "/procs?token=" + token(), auth)).status, 400);
      assert.equal((await request(port, "/", auth)).status, 404);
      assert.equal((await request(port, "/kill", auth)).status, 405);
      assert.equal((await postJson(port, "/procs", {}, auth)).status, 405);
      assert.equal((await postJson(port, "/kill", { targets: [] }, { ...auth, Origin: "http://evil.example" })).status, 403);
      assert.equal((await postJson(port, "/kill", { targets: [] }, { ...auth, Host: "evil.example" })).status, 403);
    });

    await t.test("/procs 带实例 ID 与每个进程的 startedAt", async () => {
      const auth = { Authorization: `Bearer ${token()}` };
      const reply = await request(port, "/procs", auth);
      assert.equal(reply.status, 200);
      assert.equal(reply.json.instance, info.instance);
      assert.equal(typeof reply.json.at, "number");
      assert.equal(typeof reply.json.cpuReady, "boolean");
      const withStart = (reply.json.procs || []).filter((p) => typeof p.startedAt === "number" && p.startedAt > 0);
      assert.ok(withStart.length > 20, "应有大量进程带 startedAt");
      assert.ok((reply.json.procs || []).every((p) => typeof p.startedAt === "number"));
    });

    await t.test("POST /kill 的输入校验", async () => {
      const auth = { Authorization: `Bearer ${token()}` };
      const t1 = { pid: 1, name: "node", startedAt: 1700000000000 };
      assert.equal((await postJson(port, "/kill", { targets: [t1] }, { ...auth, "Content-Type": "text/plain" })).status, 415);
      assert.equal((await postJson(port, "/kill", "{not json", auth)).status, 400);
      const big = JSON.stringify({ name: "node", targets: [t1], pad: "x".repeat(9000) });
      assert.equal((await postJson(port, "/kill", big, auth)).status, 413);
      assert.equal((await postJson(port, "/kill", {}, auth)).status, 400);
      assert.equal((await postJson(port, "/kill", { targets: [] }, auth)).status, 400);
      const many = Array.from({ length: 65 }, (_, i) => ({ pid: i + 10, name: "node", startedAt: 1 }));
      assert.equal((await postJson(port, "/kill", { targets: many }, auth)).status, 400);
      // 缺 startedAt / pid 非法 / 重复 PID → 400
      assert.equal((await postJson(port, "/kill", { targets: [{ pid: 10, name: "node" }] }, auth)).status, 400);
      assert.equal((await postJson(port, "/kill", { targets: [{ pid: 0, name: "node", startedAt: 1 }] }, auth)).status, 400);
      assert.equal((await postJson(port, "/kill", { targets: [t1, t1] }, auth)).status, 400);
      // 老协议的 {name,pids} 不再被接受
      assert.equal((await postJson(port, "/kill", { name: "node", pids: [123] }, auth)).status, 400);
      assert.equal((await postJson(port, "/nope", {}, auth)).status, 404);
    });

    await t.test("POST /kill：保护项、自身、名字不符、实例不符都整体拒绝，不结束任何进程", async () => {
      const auth = { Authorization: `Bearer ${token()}` };
      const procs = (await request(port, "/procs", auth)).json.procs;
      const byPid = new Map(procs.map((p) => [p.pid, p]));
      // 桥接器自身
      const own = byPid.get(info.pid) || { pid: info.pid, name: "node", startedAt: 1 };
      let reply = await postJson(port, "/kill", { targets: [{ pid: info.pid, name: own.name, startedAt: own.startedAt }] }, auth);
      assert.equal(reply.status, 200);
      assert.equal(reply.json.state, "rejected");
      assert.equal(reply.json.ok, false);
      assert.equal(reply.json.verified, true);
      assert.match(reply.json.message, /桥接器自己/);
      assert.equal((await request(port, "/health")).status, 200, "桥接器应仍存活");
      // 受保护系统进程
      const guarded = procs.find((p) => p.protected && p.pid > 4 && p.name.toLowerCase() !== "daozai");
      assert.ok(guarded, "应能找到一个受保护进程");
      reply = await postJson(port, "/kill", { targets: [{ pid: guarded.pid, name: guarded.name, startedAt: guarded.startedAt }] }, auth);
      assert.equal(reply.json.state, "rejected");
      assert.match(reply.json.message, /受保护/);
      assert.equal(alive(guarded.pid), true, "受保护进程应仍存活");
      // PID 4（System）
      reply = await postJson(port, "/kill", { targets: [{ pid: 4, name: "system", startedAt: 1 }] }, auth);
      assert.equal(reply.json.state, "rejected");
      assert.match(reply.json.message, /系统进程不能结束/);

      // 自造 node 子进程：名字不符 / startedAt 不符 → 拒绝且它仍存活；正确身份时同一批请求里只要有一个错就整体拒绝
      const fake = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
      try {
        const proc = await findProc(port, auth, fake.pid);
        assert.ok(proc && proc.startedAt > 0, "快照里应能看到自造的测试进程并带 startedAt");
        reply = await postJson(port, "/kill", { targets: [{ pid: fake.pid, name: "notepad", startedAt: proc.startedAt }] }, auth);
        assert.equal(reply.json.state, "rejected");
        assert.match(reply.json.message, /进程名已变化/);
        reply = await postJson(port, "/kill", { targets: [{ pid: fake.pid, name: "node", startedAt: proc.startedAt + 5000 }] }, auth);
        assert.equal(reply.json.state, "rejected");
        assert.match(reply.json.message, /实例已变化/);
        // 创建时间必须完全相等：以前 800ms 容差会放进来的 +50ms 差异也要拒绝
        reply = await postJson(port, "/kill", { targets: [{ pid: fake.pid, name: "node", startedAt: proc.startedAt + 50 }] }, auth);
        assert.equal(reply.json.state, "rejected");
        assert.match(reply.json.message, /实例已变化/);
        reply = await postJson(port, "/kill", { targets: [{ pid: fake.pid, name: "node", startedAt: proc.startedAt - 1 }] }, auth);
        assert.equal(reply.json.state, "rejected");
        // 一个正确 + 一个错误（受保护）→ 整体拒绝，正确的那个也不能被杀
        reply = await postJson(port, "/kill", {
          name: "node",
          targets: [
            { pid: fake.pid, name: "node", startedAt: proc.startedAt },
            { pid: guarded.pid, name: guarded.name, startedAt: guarded.startedAt },
          ],
        }, auth);
        assert.equal(reply.json.state, "rejected");
        assert.equal(reply.json.killed, 0);
        await delay(800);
        assert.equal(alive(fake.pid), true, "整体拒绝时测试进程必须仍存活");
      } finally {
        try { fake.kill(); } catch { /* 忽略 */ }
      }
    });

    await t.test("POST /kill：逐个结束自造进程及子进程；同名未列出的实例不受影响", async () => {
      const auth = { Authorization: `Bearer ${token()}` };
      // 父进程再派生一个子进程
      const parentSrc = [
        'const { spawn } = require("node:child_process");',
        'spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });',
        'setInterval(() => {}, 1000);',
      ].join("\n");
      const parent = spawn(process.execPath, ["-e", parentSrc], { stdio: "ignore" });
      let child = null;
      let parentProc = null;
      try {
        parentProc = await findProc(port, auth, parent.pid);
        assert.ok(parentProc, "父进程应出现在快照里");
        const until = Date.now() + 9000;
        while (Date.now() < until && !child) {
          const list = (await request(port, "/procs", auth)).json.procs;
          child = list.find((p) => p.ppid === parent.pid && p.pid !== parent.pid) || null;
          if (!child) await delay(300);
        }
        assert.ok(child, "应能在快照里找到子进程（ppid = 父 PID）");
        assert.ok(child.startedAt > 0);

        const reply = await postJson(port, "/kill", {
          name: "node",
          targets: [
            { pid: parent.pid, name: parentProc.name, startedAt: parentProc.startedAt },
            { pid: child.pid, name: child.name, startedAt: child.startedAt },
          ],
        }, auth);
        assert.equal(reply.status, 200);
        assert.equal(reply.json.state, "done", JSON.stringify(reply.json));
        assert.equal(reply.json.killed, 2);
        assert.equal(reply.json.total, 2);
        assert.equal(reply.json.verified, true);
        assert.match(reply.json.message, /已结束 node（2 个进程）/);
        assert.equal(await waitExit(parent, 5000), true, "父进程应被结束");
        await delay(500);
        let childAlive = true;
        try { process.kill(child.pid, 0); } catch { childAlive = false; }
        assert.equal(childAlive, false, "子进程应被逐个核对后结束（没有用 /T）");
      } finally {
        try { parent.kill(); } catch { /* 忽略 */ }
        if (child) { try { process.kill(child.pid); } catch { /* 忽略 */ } }
      }

      // 两个同名 node 实例 A、B：只列 A → 只结束 A，B 必须还活着
      const a = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
      const b = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
      try {
        const pa = await findProc(port, auth, a.pid);
        const pb = await findProc(port, auth, b.pid);
        assert.ok(pa && pb);
        const reply = await postJson(port, "/kill", { name: "node", targets: [{ pid: a.pid, name: pa.name, startedAt: pa.startedAt }] }, auth);
        assert.equal(reply.json.state, "done");
        assert.equal(reply.json.killed, 1);
        assert.equal(await waitExit(a, 5000), true);
        await delay(600);
        assert.equal(alive(b.pid), true, "同名但未列出的实例不能被结束");
        const replyB = await postJson(port, "/kill", { name: "node", targets: [{ pid: b.pid, name: pb.name, startedAt: pb.startedAt }] }, auth);
        assert.equal(replyB.json.state, "done");
      } finally {
        try { a.kill(); b.kill(); } catch { /* 忽略 */ }
      }
    });

    await t.test("采集器挂掉后 /procs 返回 503，不是旧快照；重启后恢复 200", async () => {
      const auth = { Authorization: `Bearer ${token()}` };
      const log = readFileSync(join(dir, "proc-bridge.log"), "utf8");
      const found = [...log.matchAll(/采集器已启动 pid=(\d+)/g)];
      assert.ok(found.length > 0, "日志应有采集器 pid");
      process.kill(Number(found[found.length - 1][1]));
      await delay(1800);
      const down = await request(port, "/procs", auth);
      assert.equal(down.status, 503);
      assert.equal(down.json && down.json.code, "collector_unavailable");
      let recovered = null;
      const until = Date.now() + 15000;
      while (Date.now() < until) {
        const again = await request(port, "/procs", auth);
        if (again.status === 200) { recovered = again.json; break; }
        await delay(500);
      }
      assert.ok(recovered, "采集器自动重启后 /procs 应恢复 200");
    });

    await t.test("/procs 被 maxProcs 截断时，执行器仍用全量枚举核对并结束（不受截断清单影响）", async () => {
      // 先在主桥接器（maxProcs 600，不截断）拿到自造进程的实例身份
      const auth = { Authorization: `Bearer ${token()}` };
      const fake = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
      try {
        const proc = await findProc(port, auth, fake.pid);
        assert.ok(proc, "主桥接器快照应能看到自造进程");

        // 第二个桥接器：maxProcs=2，/procs 一定被截断
        extraDir = prepareDir({ "config.json": JSON.stringify({ port: await freePort(), maxProcs: 2, refreshMs: 1500, requireToken: true, allowKillDaozai: false }) });
        const extraPort = JSON.parse(readFileSync(join(extraDir, "config.json"), "utf8")).port;
        extraBridge = spawn(process.execPath, ["proc-bridge.mjs"], { cwd: extraDir, stdio: "ignore" });
        const extraInfo = await waitHealth(extraPort);
        assert.ok(extraInfo, "第二个桥接器应启动");
        const extraToken = readFileSync(join(extraDir, "token.txt"), "utf8").trim();
        const extraAuth = { Authorization: `Bearer ${extraToken}` };
        // 等第一个快照出来
        let truncated = null;
        for (let i = 0; i < 30; i += 1) {
          const r = await request(extraPort, "/procs", extraAuth);
          if (r.status === 200 && r.json.procs.length) { truncated = r.json; break; }
          await delay(300);
        }
        assert.ok(truncated, "/procs 应返回 200");
        assert.equal(truncated.procs.length, 2, "/procs 应被 maxProcs=2 截断");
        assert.equal(truncated.procs.some((p) => p.pid === fake.pid), false, "被截断的 /procs 里看不到自造进程");
        // 但 /kill 仍能核对并结束它（执行器自己全量枚举 Get-Process，不用被截断的清单）
        const reply = await postJson(extraPort, "/kill", { name: "node", targets: [{ pid: fake.pid, name: "node", startedAt: proc.startedAt }] }, extraAuth);
        assert.equal(reply.status, 200);
        assert.equal(reply.json.state, "done", JSON.stringify(reply.json));
        assert.equal(await waitExit(fake, 5000), true);
      } finally {
        try { fake.kill(); } catch { /* 忽略 */ }
        try { extraBridge?.kill(); } catch { /* 忽略 */ }
      }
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
      const info2 = await waitHealth(port);
      assert.ok(info2, "重启后应健康");
      assert.notEqual(info2.instance, info.instance, "重启后实例 ID 应变化");
      assert.equal((await runCli(["--status"], dir)).stdout.includes('"running": true'), true);

      const fake = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
      await delay(600);
      writeFileSync(join(dir, "proc-bridge.pid"), JSON.stringify({ pid: fake.pid, instance: "deadbeefdeadbeef", port, startedAt: 1 }));
      const refused = await runCli(["--stop"], dir);
      assert.equal(refused.code, 1, "身份无法证明时应拒绝停止");
      assert.match(refused.stderr, /没有结束任何进程/);
      await delay(1200);
      assert.equal(alive(fake.pid), true, "另一个 Node 应用必须还活着");
      assert.equal((await request(port, "/health")).status, 200, "真正的桥接器也必须还活着");
      const st = JSON.parse((await runCli(["--status"], dir)).stdout);
      assert.equal(st.running, false, "pid 文件被改错时 status 应报 running:false");

      writeFileSync(join(dir, "proc-bridge.pid"), JSON.stringify({ pid: info2.pid, instance: info2.instance, port, startedAt: info2.startedAt }));
      const stopped = await runCli(["--stop"], dir);
      assert.equal(stopped.code, 0, stopped.stderr + stopped.stdout);
      assert.equal(await waitExit(bridge, 8000), true);
      assert.equal(alive(fake.pid), true, "另一个 Node 应用仍然活着");
      fake.kill();
    });

    await t.test("只做合作式停止：握手成功但对方不退出时，--stop 超时退出 1 且不强制结束它", async () => {
      const fakeScript = [
        'import http from "node:http";',
        'const port = Number(process.argv[2]);',
        'const instance = "fake-instance-0001";',
        'const server = http.createServer((req, res) => {',
        '  if (req.url === "/health") {',
        '    res.writeHead(200, { "Content-Type": "application/json" });',
        '    res.end(JSON.stringify({ ok: true, app: "daozai-process-bridge", pid: process.pid, instance }));',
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
        assert.equal(alive(fake.pid), true, "超时后也不能强制结束进程");
        assert.equal((await request(port, "/health")).status, 200, "假实例应仍存活");
      } finally {
        try { fake.kill(); } catch { /* 忽略 */ }
        try { writeFileSync(join(dir, "stop.request"), ""); } catch { /* 忽略 */ }
      }
    });
  } finally {
    try { bridge?.kill(); } catch { /* 忽略 */ }
    try { extraBridge?.kill(); } catch { /* 忽略 */ }
    await delay(500);
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ }
    if (extraDir) { try { rmSync(extraDir, { recursive: true, force: true }); } catch { /* 忽略 */ } }
  }
});

test("源码回归：/health 探测（stop/status/启动检查）不发送 Bearer，probeInstance 核对 app 字段", async () => {
  const src = readFileSync(join(ROOT, "proc-bridge.mjs"), "utf8");
  const start = src.indexOf("function probeHealth(");
  const end = src.indexOf("async function probeInstance(");
  assert.ok(start > 0 && end > start, "应能找到 probeHealth / probeInstance");
  const block = src.slice(start, end);
  assert.equal(/Authorization|Bearer|TOKEN/.test(block), false, "probeHealth 不应带任何令牌");
  const inst = src.slice(end, end + 500);
  assert.match(inst, /json\.app === "daozai-process-bridge"/);
});

test("旧配对迁移：v1.x 只读版留下的 32hex 旧令牌不会被沿用为写入令牌", async () => {
  const port = await freePort();
  const legacy = "0123456789abcdef0123456789abcdef";
  const dir = prepareDir({
    "config.json": JSON.stringify({ port, maxProcs: 600, refreshMs: 1500, requireToken: true, allowKillDaozai: false }),
    "token.txt": legacy + "\n",
  });
  let bridge = null;
  try {
    bridge = spawn(process.execPath, ["proc-bridge.mjs"], { cwd: dir, stdio: "ignore" });
    const info = await waitHealth(port);
    assert.ok(info, "桥接器应启动");
    const token = readFileSync(join(dir, "token.txt"), "utf8").trim();
    assert.match(token, TOKEN_FORMAT, "旧令牌应被替换为 dz2- 写入版令牌");
    assert.notEqual(token, legacy);
    // 旧令牌两边都不认
    assert.equal((await request(port, "/procs", { Authorization: `Bearer ${legacy}` })).status, 401);
    assert.equal((await postJson(port, "/kill", { targets: [{ pid: 1, name: "x", startedAt: 1 }] }, { Authorization: `Bearer ${legacy}` })).status, 401);
    // 新令牌可用
    assert.equal((await request(port, "/procs", { Authorization: `Bearer ${token}` })).status, 200);
    const log = readFileSync(join(dir, "proc-bridge.log"), "utf8");
    assert.match(log, /旧版只读令牌/);
  } finally {
    try { bridge?.kill(); } catch { /* 忽略 */ }
    await delay(300);
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }
});
