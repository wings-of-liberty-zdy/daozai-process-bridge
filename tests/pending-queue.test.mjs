// 采集请求队列的单元测试：顺序、超时丢弃旧帧、退出清空、积压上限。
import test from "node:test";
import assert from "node:assert/strict";
import { PendingQueue } from "../proc-bridge.mjs";

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("两帧按先后顺序分配给两个等待者", async () => {
  const queue = new PendingQueue(200, 4);
  const first = queue.wait();
  const second = queue.wait();
  assert.equal(queue.push({ n: 1 }), true);
  assert.equal(queue.push({ n: 2 }), true);
  assert.deepEqual(await first, { n: 1 });
  assert.deepEqual(await second, { n: 2 });
  assert.equal(queue.size, 0);
});

test("超时后迟到的旧帧被丢弃，不会错配给下一个请求", async () => {
  const queue = new PendingQueue(60, 4);
  const first = queue.wait();
  await delay(110);
  assert.equal(await first, null);

  const second = queue.wait();
  let settled = false;
  second.then(() => { settled = true; });

  // 迟到的那一帧属于已经超时的第一个请求，必须丢弃
  assert.equal(queue.push({ n: "late-for-first" }), false);
  await delay(10);
  assert.equal(settled, false, "第二个请求不应拿到上一个请求的迟到帧");

  // 下一帧才是第二个请求的
  assert.equal(queue.push({ n: "for-second" }), true);
  assert.deepEqual(await second, { n: "for-second" });
});

test("采集器退出时等待中的请求立刻得到 null", async () => {
  const queue = new PendingQueue(5000, 4);
  const waiting = queue.wait();
  const started = Date.now();
  queue.failAll();
  assert.equal(await waiting, null);
  assert.ok(Date.now() - started < 500);
  assert.equal(queue.size, 0);
});

test("等待者超过上限时立刻返回 null，不无限堆积", async () => {
  const queue = new PendingQueue(5000, 2);
  const a = queue.wait();
  const b = queue.wait();
  const c = queue.wait();
  assert.equal(await c, null);
  assert.equal(queue.size, 2);
  queue.failAll();
  assert.equal(await a, null);
  assert.equal(await b, null);
});
