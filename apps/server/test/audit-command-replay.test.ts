import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { FeishuCommander } from "../src/feishu-commander.ts";
import { extractPayloadText } from "../src/feishu-format.ts";
import { RemioStore } from "../src/store.ts";
import type { CouncilRecord, NightShiftRecord, ThreadRecord } from "../src/types.ts";

type Options = ConstructorParameters<typeof FeishuCommander>[0];
const owner = "ou_replay_test";
const start = Date.UTC(2026, 11, 3);
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const receiptKey = (sender: string, id: string) => sha256(JSON.stringify([sender, id]));

function event(content: string, id: string, sender = owner, created = start) {
  return JSON.stringify({ chat_type: "p2p", sender_type: "user", sender_id: sender,
    message_type: "text", content, message_id: id, create_time: created });
}

function fixture(t: TestContext) {
  const dir = mkdtempSync(path.join(tmpdir(), "remio-command-replay-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, "state.json");
  const store = new RemioStore(stateFile);
  const date = new Date(start).toISOString();
  store.upsertProject({ id: "p", name: "测试", path: dir, isGitRepo: true, defaultBranch: "main", createdAt: date, lastUsedAt: date });
  const file = path.join(dir, "feishu-command-receipts.json");
  const read = () => JSON.parse(readFileSync(file, "utf8"));
  const thread = t.mock.fn(async () => ({ id: "thread-1" }) as ThreadRecord);
  const shift = t.mock.fn(async () => ({ id: "shift-1" }) as NightShiftRecord);
  const council = t.mock.fn(() => ({ id: "council-1", title: "检查" }) as CouncilRecord);
  const replies: { to: string; text: string; key: string }[] = [];
  // Each delivery session constructs a fresh commander and reloads the business store.
  async function deliver(lines: string[], overrides: Partial<Options> = {}, sender = owner) {
    writeFileSync(path.join(dir, "config.json"), JSON.stringify({ channels: { feishu: { user: sender } } }));
    const drained = Promise.withResolvers<void>();
    const receiver = new FeishuCommander({
      store: new RemioStore(stateFile), configDir: dir, now: () => start,
      orchestrator: { createThread: thread }, nightShift: { createNightShift: shift }, council: { createCouncil: council },
      decisionBridge: { publishMergeConfirmCard: async () => null },
      sendReply: async (to, payload, key) => { replies.push({ to, text: extractPayloadText(payload), key }); },
      async *eventStream() { yield* lines; drained.resolve(); }, ...overrides,
    });
    receiver.start();
    try { await drained.promise; } finally { await receiver.stop(); }
  }
  return { dir, file, read, deliver, replies, thread, shift, council };
}

test("restarted commander replays the saved acknowledgements for each creation command", async t => {
  const f = fixture(t);
  const commands = ["新建任务", "开过夜", "刺探", "圆桌"];
  const ids = commands.map((_, index) => "message-" + index);
  const lines = commands.map((cmd, index) => event(cmd + " 测试：检查", ids[index]));
  await f.deliver(lines);
  const first = f.replies.slice();
  await f.deliver(lines, { council: undefined });
  assert.deepEqual([f.thread.mock.callCount(), f.shift.mock.callCount(), f.council.mock.callCount()], [1, 1, 2]);
  assert.equal(first.length, lines.length);
  assert.deepEqual(f.replies.slice(first.length), first);
  assert.deepEqual(first.map(r => r.key), ids.map(id => "remio-" + sha256(id).slice(0, 44)));
  const receipts = f.read();
  assert.deepEqual(ids.map((id, i) => {
    const record = receipts[receiptKey(owner, id)];
    assert.equal(record.status, "completed");
    assert.equal(record.reply, first[i].text);
    return record.targetId;
  }), ["thread-1", "shift-1", "council-1", "council-1"]);
});

test("both owner and message ID distinguish creations in the configured receipt directory", async t => {
  const f = fixture(t);
  const dataDir = path.join(f.dir, "receipts");
  await f.deliver([event("新建任务 检查", "same"), event("新建任务 检查", "other")], { dataDir });
  await f.deliver([event("新建任务 检查", "same", "ou_second")], { dataDir }, "ou_second");
  assert.equal(f.thread.mock.callCount(), 3);
  assert.equal(existsSync(f.file), false);
  const raw = readFileSync(path.join(dataDir, path.basename(f.file)), "utf8");
  assert.doesNotMatch(raw, /ou_replay_test|ou_second/);
  assert.deepEqual(Object.keys(JSON.parse(raw)).sort(),
    [receiptKey(owner, "same"), receiptKey(owner, "other"), receiptKey("ou_second", "same")].sort());
});

test("processing is durable before the callback and an interrupted creation requires inspection", async t => {
  const f = fixture(t);
  const line = event("新建任务 检查", "interrupted");
  const key = receiptKey(owner, "interrupted");
  let statusAtCreation: string | undefined;
  f.thread.mock.mockImplementationOnce(async () => {
    statusAtCreation = f.read()[key].status;
    throw new Error("模拟创建后中断");
  });
  await f.deliver([line]);
  assert.equal(statusAtCreation, "processing");
  await f.deliver([line]);
  assert.equal(f.thread.mock.callCount(), 1);
  assert.match(f.replies[1].text, /控制台.*核对/);
  assert.equal(f.replies[1].key, f.replies[0].key);
  assert.equal(f.read()[key].status, "processing");
});

test("queries and failed preconditions leave the receipt directory untouched", async t => {
  const f = fixture(t);
  const dataDir = path.join(f.dir, "receipts");
  const queries = ["帮助", "help", "项目", "战报", "状态", "status", "账单", "用量"].map((cmd, i) => event(cmd, "query" + i));
  await f.deliver([...queries, ...queries], { dataDir });
  await f.deliver(queries, { dataDir });
  assert.equal(f.replies.length, 2 * queries.length);
  assert.deepEqual(f.replies.slice(queries.length), f.replies.slice(0, queries.length));
  const line = event("刺探 测试：检查", "no-service");
  await f.deliver([line, event("新建任务 未知：检查", "no-project"), event("开过夜", "no-goal")], { dataDir, council: undefined });
  assert.ok(!existsSync(dataDir));
  await f.deliver([line], { dataDir });
  assert.equal(f.council.mock.callCount(), 1);
});

test("a full live receipt set preserves replay protection through the inclusive cutoff, then frees expired slots", async t => {
  const f = fixture(t);
  const first = event("新建任务 检查", "first");
  await f.deliver([first]);
  const receipts = f.read();
  const original = receipts[receiptKey(owner, "first")];
  for (let i = 1; i < 500; i++) receipts[receiptKey(owner, String(i))] = original;
  writeFileSync(f.file, JSON.stringify(receipts));

  const cutoff = start + 120_000;
  await f.deliver([event("新建任务 检查", "overflow", owner, cutoff), first, event("帮助", "query", owner, cutoff)], { now: () => cutoff });
  assert.match(f.replies[1].text, /未执行/);
  assert.deepEqual(f.replies[2], f.replies[0]);
  assert.match(f.replies[3].text, /查看口令/);
  assert.equal(f.thread.mock.callCount(), 1);
  assert.equal(Object.keys(f.read()).length, 500);
  await f.deliver([first, event("新建任务 检查", "fresh", owner, cutoff + 1)], { now: () => cutoff + 1 });
  assert.equal(f.thread.mock.callCount(), 2);
  assert.deepEqual(Object.keys(f.read()), [receiptKey(owner, "fresh")]);
});
