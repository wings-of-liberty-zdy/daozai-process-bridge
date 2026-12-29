// 采集请求队列的单元测试：顺序、超时丢弃旧帧、退出清空、积压上限。
import test from "node:test";
import assert from "node:assert/strict";
import { PendingQueue, askCollectorFrame } from "../proc-bridge.mjs";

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

test("队列满时 wait() 直接返回 null（未登记），不无限堆积", async () => {
  const queue = new PendingQueue(5000, 2);
  const a = queue.wait();
  const b = queue.wait();
  const c = queue.wait();
  assert.equal(c, null);
  assert.equal(queue.size, 2);
  queue.failAll();
  assert.equal(await a, null);
  assert.equal(await b, null);
});

test("回归：满队列 → 前 4 次超时占位 → 迟到回复被丢弃 → 恢复后第 7 次拿到的是自己的帧", async () => {
  const queue = new PendingQueue(40, 4);
  const waiters = [queue.wait(), queue.wait(), queue.wait(), queue.wait()];
  // 第 5、6 次请求在队列满时到达：不登记，返回 null
  assert.equal(queue.wait(), null);
  assert.equal(queue.wait(), null);
  assert.equal(queue.size, 4);

  await delay(80); // 前 4 个都超时（done，但仍留在队里占位）
  assert.deepEqual(await Promise.all(waiters), [null, null, null, null]);

  // 前 4 个请求的迟到回复依次到达：都属于已超时的请求，丢弃并排空占位
  for (let i = 0; i < 4; i += 1) assert.equal(queue.push({ late: i }), false);
  assert.equal(queue.size, 0);

  // 恢复后的第 7 次请求登记成功，等到的就是它自己的帧
  const seventh = queue.wait();
  assert.ok(seventh, "排空后应能重新登记");
  assert.equal(queue.push({ id: 7 }), true);
  assert.deepEqual(await seventh, { id: 7 });
});

test("回归：askCollectorFrame 只在成功登记后才写 snap，满队列不写", async () => {
  const queue = new PendingQueue(40, 1);
  const lines = [];
  const first = queue.wait(); // 占满队列
  const refused = askCollectorFrame(queue, (line) => lines.push(line));
  assert.equal(await refused, null);
  assert.deepEqual(lines, [], "队列满时不能向采集器发送 snap");

  await delay(70); // first 超时
  assert.equal(queue.push({ late: "first" }), false); // 它的迟到帧被丢弃，占位排空

  const accepted = askCollectorFrame(queue, (line) => lines.push(line));
  assert.deepEqual(lines, ["snap\n"], "有空位才发送");
  assert.equal(queue.push({ id: "next" }), true);
  assert.deepEqual(await accepted, { id: "next" });
});

test("写采集器 stdin 失败时，等待者立刻拿到 null，队列清空", async () => {
  const queue = new PendingQueue(5000, 2);
  const pending = askCollectorFrame(queue, () => { throw new Error("stdin closed"); });
  assert.equal(await pending, null);
  assert.equal(queue.size, 0);
});
