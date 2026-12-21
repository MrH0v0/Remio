import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate as tick, setTimeout as delay } from "node:timers/promises";
import { AutoloopClient, type AutoloopAskInput } from "../src/autoloop-client.ts";
import { CouncilController } from "../src/council.ts";
import { NativeDecisionBridge } from "../src/decision-bridge.ts";
import { FeishuCommander, type FeishuMessagePayload } from "../src/feishu-commander.ts";
import { extractPayloadText } from "../src/feishu-format.ts";
import { RemioOrchestrator } from "../src/orchestrator.ts";
import { startRemioServer } from "../src/server.ts";
import { RemioStore } from "../src/store.ts";
import type { CreateNightShiftInput, CreateThreadInput, NightShiftItemStatus, NightShiftRecord, ThreadRecord } from "../src/types.ts";
import { createThreadWorktree, git, initProjectDir } from "../src/worktree.ts";

const owner = "ou_test_owner";
const now = Date.now();
const date = new Date(now).toISOString();

function message(content: string, id: string, fields: Record<string, unknown> = {}) {
  return JSON.stringify({ type: "im.message.receive_v1", chat_type: "p2p", sender_type: "user", sender_id: owner,
    message_type: "text", content, message_id: id, create_time: String(now), ...fields });
}

function fixture(t: TestContext) {
  const dir = mkdtempSync(path.join(tmpdir(), "remio-feishu-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, "config.json"), JSON.stringify({ channels: { feishu: { user: owner } } }));
  writeFileSync(path.join(dir, "rules.json"), JSON.stringify({ channels: { feishu: { answerers: ["ou_fallback"] } } }));
  const store = new RemioStore(path.join(dir, "state.json"));
  const projectPath = path.join(dir, "Remio");
  store.upsertProject({ id: "proj", name: "Remio", path: projectPath, isGitRepo: true, defaultBranch: "main", createdAt: date, lastUsedAt: date });
  const thread: ThreadRecord = { id: "abc-123", projectId: "proj", title: "搜索", prompt: "修复", workspaceMode: "worktree",
    executionMode: "approve-plan", modelPreference: "auto", status: "ready_to_merge", workdir: projectPath, branchName: "feature",
    baseBranch: "main", activeAgent: null, autoloopRuleName: null, pendingCardId: null, mandate: null, carbonNotes: null,
    rounds: 1, maxRounds: 5, lastSnapshot: null, lastReview: null, proofArtifacts: [], timeline: [], createdAt: date, updatedAt: date, error: null };
  const shift: NightShiftRecord = { id: "shift", projectId: "proj", title: "过夜", goal: "清理", baseBranch: "main",
    integrationBranch: "overnight", integrationWorkdir: projectPath, autoStart: false, modelPreference: "auto", maxItems: 3,
    maxHours: 2, deadlineAt: null, maxConsecutiveFailures: 2, consecutiveFailures: 0, status: "completed", pauseReason: null,
    currentItemIndex: null, items: [], reportPath: null, morningSummary: "完成清理", createdAt: date, updatedAt: date,
    startedAt: date, finishedAt: date, error: null };
  const client = new AutoloopClient({ ownerKey: "fake-opaque-owner", sourceKey: "fake-source", sourceName: "test", url: "http://127.0.0.1" });
  const state = t.mock.method(client, "getState", async () => ({ seq: 1, cards: [], agents: [], runs: [
    { id: 1, agent: "codex-astra", finishedAt: date, usage: { input: 10000, cached: 5000, output: 100 } },
    { id: 2, agent: "claude-opus", finishedAt: date, usage: { input: 1000, cached: 0, output: 20 } },
  ] }));
  const createThread = t.mock.fn(async (_input: CreateThreadInput) => thread);
  const createNightShift = t.mock.fn(async (_input: CreateNightShiftInput) => shift);
  const publishMergeConfirmCard = t.mock.fn(async (_thread: ThreadRecord) => 42);
  const replies: { owner: string; payload: FeishuMessagePayload; text: string; key: string }[] = [];
  const options = { store, configDir: dir, client, now: () => now, orchestrator: { createThread },
    nightShift: { createNightShift }, decisionBridge: { publishMergeConfirmCard },
    sendReply: async (owner: string, payload: FeishuMessagePayload, key: string) => {
      replies.push({ owner, payload, text: extractPayloadText(payload), key });
    } };
  return { dir, projectPath, thread, shift, store, client, state, options, replies, createThread, createNightShift, publishMergeConfirmCard };
}

async function deliver(options: ConstructorParameters<typeof FeishuCommander>[0], lines: string[]) {
  const drained = Promise.withResolvers<void>();
  const commander = new FeishuCommander({ ...options, async *eventStream() {
    yield* lines;
    drained.resolve();
  } });
  commander.start();
  try { await drained.promise; } finally { await commander.stop(); }
}

test("only fresh text from the private owner passes; rejected and duplicate deliveries have no side effects", async t => {
  const f = fixture(t);
  const command = "新建任务 检查权限";
  const invalid = [{ chat_type: "group" }, { sender_type: "app" }, { sender_id: "ou_fallback" }, { sender_type: undefined },
    { sender_id: undefined }, { message_type: "image" }, { type: "card.action.trigger" }, { create_time: now - 120001 },
    { create_time: "invalid" }, { create_time: undefined }, { message_id: "" }];
  const good = message(command, "duplicate", { create_time: now - 120000 });
  await deliver(f.options, ["{", "null", ...invalid.map(fields => message(command, "duplicate", fields)), good, good]);
  assert.equal(f.createThread.mock.callCount(), 1);
  assert.equal(f.replies.length, 1);
  assert.equal(f.replies[0].owner, owner);
});

test("text envelopes, optional message types and timestamp formats share the same freshness and identity gates", async t => {
  const f = fixture(t);
  const started = Math.floor(now / 1000) * 1000;
  const cutoff = started - 120_000;
  const content = JSON.stringify({ text: "新建任务 测试格式" });
  const rejected = [
    { create_time: cutoff / 1000 - 1 }, { create_time: new Date(cutoff - 1).toISOString() },
    { create_time: "9999-02-30T01:00:00Z" }, { create_time: "" }, { create_time: null },
    { msg_type: "image" }, { message_type: "image", msg_type: "text" }, { message_type: undefined, msg_type: "post" },
    { message_type: undefined, sender_type: "app" }, { message_type: undefined, chat_type: "group" },
    { message_type: undefined, sender_id: "ou_other" },
  ];
  const accepted = [
    { create_time: String(cutoff / 1000), message_type: undefined }, { create_time: cutoff / 1000, msg_type: "text" },
    { create_time: new Date(cutoff).toISOString(), message_type: undefined, msg_type: "text" }, { create_time: String(cutoff) },
  ];
  const lines = accepted.map((fields, i) => message(content, `good-${i}`, fields));
  await deliver({ ...f.options, now: () => started }, [
    ...rejected.map((fields, i) => message(content, `bad-${i}`, fields)), ...lines, ...lines,
    message('{"text":"状态"}', "json-status", { message_type: undefined }),
  ]);
  assert.equal(f.createThread.mock.callCount(), accepted.length);
  assert.ok(f.createThread.mock.calls.every(c => c.arguments[0].prompt === "测试格式"));
  assert.equal(f.replies.length, accepted.length + 1);
  assert.match(f.replies.at(-1)!.text, /活跃线程/);
});

test("retains exactly the most recent 500 distinct IDs and hashes long IDs into distinct reply keys", async t => {
  const f = fixture(t);
  const lines = Array.from({ length: 501 }, (_, i) => message("help", "long-id".repeat(20) + i));
  await deliver(f.options, [...lines.slice(0, 500), lines[0], lines[500], lines[1], lines[0]]);
  assert.equal(f.replies.length, 502);
  assert.equal(new Set(f.replies.map(r => r.key)).size, 501);
  assert.equal(f.replies[0].key, f.replies.at(-1)?.key);
  assert.ok(f.replies.every(r => r.key.length <= 50));
});

test("missing owner starts no listener, rules fallback works, reconnect backs off and stop cancels reconnect", async t => {
  const f = fixture(t);
  writeFileSync(path.join(f.dir, "config.json"), "{}");
  await deliver(f.options, [message("help", "a", { sender_id: "ou_fallback" })]);
  assert.equal(f.replies[0].owner, "ou_fallback");
  writeFileSync(path.join(f.dir, "rules.json"), "{}");
  let opens = 0;
  let lastSignal: AbortSignal | undefined;
  const commander = new FeishuCommander({ ...f.options, async *eventStream(signal) { opens++; lastSignal = signal; } });
  commander.start();
  assert.equal(opens, 0);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  writeFileSync(path.join(f.dir, "config.json"), JSON.stringify({ channels: { feishu: { user: owner } } }));
  commander.start();
  commander.start();
  await tick();
  assert.equal(opens, 1);
  t.mock.timers.tick(1000);
  await tick();
  assert.equal(opens, 2);
  t.mock.timers.tick(1999);
  await tick();
  assert.equal(opens, 2);
  t.mock.timers.tick(1);
  await tick();
  assert.equal(opens, 3);
  await commander.stop();
  assert.ok(lastSignal?.aborted);
  t.mock.timers.tick(60000);
  await tick();
  assert.equal(opens, 3);
});

test("all command aliases use local state, analytics, explicit projects and the most recently used project", async t => {
  const f = fixture(t);
  f.store.upsertProject({ ...f.store.getProject("proj")!, id: "older", name: "Old Project", path: "older-path", lastUsedAt: "2020" });
  f.store.saveThread(f.thread);
  f.store.saveNightShift({ ...f.shift, morningSummary: '完成\u00b7清理 fake-opaque-owner "api_key":"private value" sk-fake012345' });
  const commands = ["帮助", "/help", "状态", "/status", "用量", "账单", "项目", "战报", "新建任务 Old Project：修复一",
    "新建任务 Old Project:修复二", "新建任务 Old Project 修复三", "新建任务 检查 所有任务", "新建任务 Unknown Project：停止",
    "开过夜 Old Project：排查", "开过夜 整理", "合并 未命中", "合并 abc", "随便聊聊"];
  await deliver(f.options, commands.map((s, i) => message(s, String(i))));
  const texts = f.replies.map(r => r.text);
  assert.equal(texts.length, commands.length - 1);
  assert.ok(texts.every(s => !s.includes("\u00b7") && !/private value|sk-fake|fake-opaque-owner/.test(s)));
  assert.equal(f.replies[0].payload.kind, "card");
  assert.equal(f.replies[0].payload.card.schema, "2.0");
  assert.match(texts[0], /新建任务[\s\S]*开过夜[\s\S]*合并/);
  assert.deepEqual(f.replies[0].payload, f.replies[1].payload);
  assert.equal(f.replies[2].payload.kind, "card");
  assert.match(texts[2], /待合并[\s\S]*1[\s\S]*过夜队列（0）[\s\S]*今日 API 等价支出/);
  assert.deepEqual(f.replies[2].payload, f.replies[3].payload);
  assert.equal(f.replies[4].payload.kind, "card");
  assert.match(texts[4], /今日[\s\S]*OpenAI[\s\S]*50\.0%[\s\S]*近 7 天/);
  assert.deepEqual(f.replies[4].payload, f.replies[5].payload);
  for (const block of texts[4].split(/\n(?=近 7 天)/)) {
    assert.match(block, /11,120/);
    assert.match(block, /OpenAI[^\n]*10,100/);
    assert.match(block, /Anthropic[^\n]*1,020/);
  }
  assert.equal(f.state.mock.callCount(), 4);
  assert.equal(f.replies[6].payload.kind, "card");
  assert.match(texts[6], /Remio[\s\S]*main/);
  assert.equal(f.replies[7].payload.kind, "card");
  assert.match(texts[7], /完成.*清理/);
  assert.equal(f.replies[8].payload.kind, "markdown");
  assert.equal(f.replies[12].payload.kind, "markdown");
  assert.match(texts[12], /找不到指定项目/);
  assert.equal(f.replies[15].payload.kind, "markdown");
  assert.match(texts[15], /abc-123` 搜索/);
  assert.equal(f.replies[16].payload.kind, "markdown");
  assert.match(texts[16], /未识别/);
  assert.deepEqual(f.createThread.mock.calls.map(c => c.arguments[0]), [
    ["older-path", "修复一"], ["older-path", "修复二"], ["older-path", "修复三"], [f.projectPath, "检查 所有任务"],
  ].map(([projectPath, prompt]) => ({ projectPath, prompt, workspaceMode: "worktree", executionMode: "approve-plan" })));
  assert.deepEqual(f.createNightShift.mock.calls.map(c => c.arguments[0]), [
    { projectPath: "older-path", goal: "排查", autoStart: false }, { projectPath: f.projectPath, goal: "整理", autoStart: false },
  ]);
  assert.equal(f.publishMergeConfirmCard.mock.callCount(), 1);
});

test("status lists each ready thread by short ID and counts human blocks separately", async t => {
  const f = fixture(t);
  f.store.saveThread({ ...f.thread, id: "12345678-first" });
  f.store.saveThread({ ...f.thread, id: "abcd1234-second", title: "索引" });
  f.store.saveThread({ ...f.thread, id: "blocked", status: "blocked_on_human", title: "人工阻塞" });
  f.store.saveThread({ ...f.thread, id: "approval", status: "awaiting_approval" });
  await deliver(f.options, [message("status", "status")]);
  assert.equal(f.replies[0].payload.kind, "card");
  assert.equal(f.replies[0].payload.card.header.template, "orange");
  const text = f.replies[0].text;
  assert.match(text, /待审批[\s\S]*1[\s\S]*待人工[\s\S]*1[\s\S]*待合并[\s\S]*2/);
  assert.match(text, /`12345678` 搜索/);
  assert.match(text, /`abcd1234` 索引/);
  assert.doesNotMatch(text, /-first|-second|人工阻塞/);
});

test("morning report shows the latest shift, its summary and counts for each item status", async t => {
  const f = fixture(t);
  f.store.saveNightShift({ ...f.shift, id: "previous", morningSummary: "旧摘要", updatedAt: "2020-01-01T00:00:00Z" });
  const statuses: NightShiftItemStatus[] = ["completed", "skipped", "completed", "pending", "running", "failed", "pending"];
  f.store.saveNightShift({ ...f.shift, items: statuses.map((status, i) => ({ id: String(i), status,
    title: "子项", prompt: "检查", modelPreference: "auto", threadId: null, commitHash: null, summary: null,
    error: null, startedAt: null, finishedAt: null })) });
  await deliver(f.options, [message("战报", "report")]);
  assert.equal(f.replies[0].payload.kind, "card");
  assert.equal(f.replies[0].payload.card.header.template, "orange");
  assert.match(f.replies[0].text, /子项总计 7，完成 2，失败 1[\s\S]*待执行 2\u3000执行中 1[\s\S]*完成清理/);
  f.store.updateNightShift(f.shift.id, { morningSummary: null });
  await deliver(f.options, [message("战报", "pending-report")]);
  assert.match(f.replies[1].text, /子项总计 7[\s\S]*早安战报尚未生成/);
  assert.doesNotMatch(f.replies[1].text, /旧摘要/);
});

test("default transport reads NDJSON and sends interactive cards and markdown via isolated fake CLI", async t => {
  const f = fixture(t);
  const out = path.join(f.dir, "sent.jsonl");
  const ready = path.join(f.dir, "done");
  const script = `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "event") {
  require("node:assert/strict").deepEqual(args, ["event", "consume", "im.message.receive_v1", "--as", "bot"]);
  process.stdin.resume();
  process.stdin.on("end", () => process.exit(0));
  setTimeout(() => process.stdout.write(${JSON.stringify("bad json\r\n" + message("项目", "transport-card") + "\r\n" + message("未知口令", "transport-md") + "\r\n")}), 30);
} else {
  fs.appendFileSync(${JSON.stringify(out)}, JSON.stringify(args) + "\\n");
  if (fs.readFileSync(${JSON.stringify(out)}, "utf8").trim().split("\\n").length >= 2) fs.writeFileSync(${JSON.stringify(ready)}, "");
}`;
  writeFileSync(path.join(f.dir, process.platform === "win32" ? "cli.cjs" : "lark-cli"), script, { mode: 0o755 });
  if (process.platform === "win32") writeFileSync(path.join(f.dir, "lark-cli.cmd"), '@node "%~dp0\\cli.cjs" %*');
  const originalPath = process.env.PATH;
  process.env.PATH = f.dir;
  const commander = new FeishuCommander({ ...f.options, sendReply: undefined });
  try {
    commander.start();
    const deadline = Date.now() + 5000;
    while (!existsSync(ready) && Date.now() < deadline) await delay(20);
    assert.ok(existsSync(ready), "fake CLI did not receive both replies");
    const calls = readFileSync(out, "utf8").trim().split("\n").map(line => JSON.parse(line) as string[]);
    assert.equal(calls.length, 2);
    const [cardArgs, mdArgs] = calls;
    assert.deepEqual(cardArgs.slice(0, 8), ["im", "+messages-send", "--user-id", owner, "--as", "bot", "--msg-type", "interactive"]);
    assert.equal(cardArgs[8], "--content");
    const card = JSON.parse(cardArgs[9]);
    assert.equal(card.schema, "2.0");
    assert.equal(card.header.title.content, "已登记项目");
    assert.equal(cardArgs[10], "--idempotency-key");
    assert.ok(cardArgs[11].length <= 50);

    assert.deepEqual(mdArgs.slice(0, 7), ["im", "+messages-send", "--user-id", owner, "--as", "bot", "--markdown"]);
    assert.match(mdArgs[7], /未识别/);
    assert.equal(mdArgs[8], "--idempotency-key");
    assert.ok(mdArgs[9].length <= 50);
  } finally {
    await commander.stop();
    process.env.PATH = originalPath;
  }
});

test("merge ambiguity, no match and missing query list candidates without publishing a card", async t => {
  const f = fixture(t);
  f.store.saveThread(f.thread);
  f.store.saveThread({ ...f.thread, id: "abc-456", title: "搜索历史" });
  f.store.saveThread({ ...f.thread, id: "abc-old", status: "merged" });
  await deliver(f.options, ["合并 abc", "合并 搜索", "合并 other", "合并"].map((s, i) => message(s, String(i))));
  assert.equal(f.publishMergeConfirmCard.mock.callCount(), 0);
  for (const { text } of f.replies) {
    assert.match(text, /abc-123/);
    assert.match(text, /abc-456/);
    assert.doesNotMatch(text, /abc-old/);
  }
});

test("remote card decisions cancel safely, report failure, and merge a real isolated Git worktree exactly once", async t => {
  const f = fixture(t);
  initProjectDir(f.projectPath, true);
  const tree = createThreadWorktree(f.projectPath, f.thread.id);
  f.store.saveThread({ ...f.thread, branchName: tree.branchName, baseBranch: tree.baseBranch, workdir: tree.worktreePath, title: "修复\u00b7搜索 fake-opaque-owner" });
  writeFileSync(path.join(tree.worktreePath, "result.txt"), "merged result");
  const runner = { runStage: async () => { throw new Error("unexpected stage"); }, cleanupThread: async () => {} };
  const merge = t.mock.method(RemioOrchestrator.prototype, "mergeThread");
  let nextId = 0;
  const ask = t.mock.method(f.client, "askAsTask", async (_task: string, _ask: AutoloopAskInput) => ({ card: ++nextId, duplicate: false }));
  const tell = t.mock.method(f.client, "tell", async (_notice: { key: string; text: string }) => ({ card: 100, duplicate: false }));
  // Restart from disk with one shared store, as the server does.
  const restart = () => {
    const store = new RemioStore(path.join(f.dir, "state.json"));
    const decisionBridge = new NativeDecisionBridge({ store, client: f.client, feishuConfigDir: f.dir });
    const orchestrator = new RemioOrchestrator({ store, runner, decisionBridge });
    decisionBridge.setHandler(orchestrator);
    return { store, decisionBridge, orchestrator };
  };
  const publish = async () => {
    await deliver({ ...f.options, ...restart() }, [message("合并 搜索", "one"), message("合并 abc", "two")]);
    const payload = ask.mock.calls.at(-1)!.arguments[1];
    assert.deepEqual(payload.options, ["确认合并到主分支", "取消合并"]);
    assert.doesNotMatch(payload.title, /\u00b7|fake-opaque-owner/);
    assert.equal(f.replies.length, 0);
    return nextId;
  };
  const answer = async (id: number, by: string, choice: number | null, answer?: string) => {
    const { decisionBridge: receiver } = restart();
    const state = { recentCards: [{ id, state: "decided", choice, answer, by }] };
    assert.equal(await receiver.reconcilePendingCards(undefined, state), 1);
    assert.equal(await receiver.reconcilePendingCards(undefined, state), 0);
  };
  for (const [who, choice] of [[owner, 1], ["ou_stranger", 0], [owner, null]] as const) {
    const id = await publish();
    await answer(id, who, choice, "确认合并到主分支");
    const latest = new RemioStore(path.join(f.dir, "state.json")).getThread(f.thread.id)!;
    assert.equal(latest.pendingCardId, null);
    assert.equal(latest.status, "ready_to_merge");
    if (choice === 1) assert.match(latest.timeline.at(-1)!.title, /取消合并/);
    assert.equal(merge.mock.callCount(), 0);
  }
  const failId = await publish();
  merge.mock.mockImplementationOnce(async () => { throw new Error("模拟冲突 token=fake-secret"); });
  await answer(failId, owner, 0);
  assert.match(tell.mock.calls[0].arguments[0].text, /合并失败.*模拟冲突/);
  assert.doesNotMatch(tell.mock.calls[0].arguments[0].text, /fake-secret/);

  const id = await publish();
  assert.equal(ask.mock.callCount(), 5);
  const { store, decisionBridge: receiver } = restart();
  const completed = Promise.withResolvers<void>();
  t.mock.method(f.client, "streamFacts", async function* (_after: number, signal: AbortSignal) {
    for (const state of ["decided", "done"]) {
      yield { seq: 2, raw: { changes: [{ table: "cards", row: { id, state, choice: 0, by: owner } }] } };
    }
    completed.resolve();
    if (!signal.aborted) await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
  });
  receiver.start();
  try { await completed.promise; } finally { await receiver.stop(); }
  assert.equal(merge.mock.callCount(), 2);
  assert.equal(store.getThread(f.thread.id)?.status, "merged");
  assert.equal(store.getThread(f.thread.id)?.pendingDecision, null);
  assert.equal(readFileSync(path.join(f.projectPath, "result.txt"), "utf8"), "merged result");
  assert.ok(tell.mock.calls[1].arguments[0].text.includes(git(f.projectPath, "rev-parse", "HEAD").trim()));
});

test("authenticated hub actors can confirm; explicit foreign identities and non-confirmation choices cannot merge", async t => {
  const f = fixture(t);
  const options = ["确认合并到主分支", "取消合并"];
  const warn = t.mock.fn();
  const mergeThread = t.mock.fn(async (id: string) => {
    f.store.updateThread(id, { status: "merged" });
    return { merge: { merged: true, commitHash: "abc123", conflictFiles: [], message: "ok" } };
  });
  const unexpected = async (): Promise<never> => { throw new Error("unexpected action"); };
  const bridge = new NativeDecisionBridge({ store: f.store, client: f.client, feishuConfigDir: f.dir, logger: { warn },
    handler: { mergeThread, approvePlan: unexpected, answerHumanBlock: unexpected, cancelThread: unexpected } });
  const tell = t.mock.method(f.client, "tell", async () => ({ card: 123, duplicate: false }));
  let nextId = 0;
  async function answer(by: string | null, choice: number | null, shouldMerge: boolean, labels = options) {
    const id = ++nextId;
    const thread = f.store.saveThread({ ...f.thread, id: String(id), pendingCardId: id,
      pendingDecision: { kind: "merge_confirm", cardId: id, options, createdAt: date } });
    const state = { recentCards: [{ id, by, state: "decided", choice, options: labels, answer: options[0] }] };
    const before = mergeThread.mock.callCount();
    assert.equal(await bridge.reconcilePendingCards(undefined, state), 1);
    assert.equal(await bridge.reconcilePendingCards(undefined, state), 0);
    assert.equal(mergeThread.mock.callCount(), before + Number(shouldMerge));
    assert.equal(f.store.getThread(thread.id)?.status, shouldMerge ? "merged" : "ready_to_merge");
    assert.equal(f.store.getThread(thread.id)?.pendingDecision, null);
  }
  for (const by of ["owner", "web", "feishu", null, owner, "feishu:owner", `feishu:${owner}`]) await answer(by, 0, true);
  for (const by of ["ou_stranger", "feishu:ou_stranger"]) await answer(by, 0, false);
  await answer("owner", 1, false);
  await answer("web", null, false);
  await answer("feishu", 0, false, [...options].reverse());
  writeFileSync(path.join(f.dir, "config.json"), "{}");
  writeFileSync(path.join(f.dir, "rules.json"), "{}");
  await answer("feishu:ou_authenticated", 0, false);
  tell.mock.mockImplementationOnce(async () => { throw new Error("offline"); });
  await answer("web", 0, true);
  assert.equal(warn.mock.callCount(), 1);
  assert.equal(tell.mock.callCount(), mergeThread.mock.callCount());
});

test("desktop revision and local merge retire the old confirmation card", async t => {
  const f = fixture(t);
  initProjectDir(f.projectPath, true);
  const tree = createThreadWorktree(f.projectPath, f.thread.id);
  const thread = f.store.saveThread({ ...f.thread, workdir: tree.worktreePath, branchName: tree.branchName,
    baseBranch: tree.baseBranch, mandate: { summary: "测试", goals: [], targetFiles: [], nonGoals: [],
      doneChecks: [], workerAgent: "codex-astra", verifyCommand: "node --version" } });
  let next = 0;
  t.mock.method(f.client, "askAsTask", async () => ({ card: ++next, duplicate: false }));
  const resolved = t.mock.method(f.client, "resolveCard", async (_id: number) => ({ changed: true }));
  t.mock.method(f.client, "tell", async () => ({ card: 3, duplicate: false }));
  const bridge = new NativeDecisionBridge({ store: f.store, client: f.client, feishuConfigDir: f.dir });
  const orchestrator = new RemioOrchestrator({ store: f.store, decisionBridge: bridge, runner: {
    runStage: async () => { throw new Error("模拟精修失败"); }, cleanupThread: async () => {},
  } });
  bridge.setHandler(orchestrator);
  assert.equal(await bridge.publishMergeConfirmCard(thread), 1);
  await orchestrator.requestDiffRevision(thread.id, [{ file: "a.txt", line: 1, side: "new", comment: "请调整" }]);
  await orchestrator.waitForIdle(thread.id);
  assert.equal(f.store.getThread(thread.id)?.pendingDecision, null);
  const revised = f.store.updateThread(thread.id, { status: "ready_to_merge" });
  assert.equal(await bridge.reconcilePendingCards(undefined, { recentCards: [{ id: 1, state: "done", choice: 0, by: owner }] }), 0);
  assert.equal(await bridge.publishMergeConfirmCard(revised), 2);
  writeFileSync(path.join(tree.worktreePath, "a.txt"), "已调整");
  await orchestrator.mergeThread(thread.id);
  assert.equal(f.store.getThread(thread.id)?.status, "merged");
  assert.equal(f.store.getThread(thread.id)?.pendingDecision, null);
  assert.deepEqual(resolved.mock.calls.map(c => c.arguments[0]), [1, 2]);
});

test("owner-only council commands acknowledge before completion and send sanitized success or failure once", { timeout: 20000 }, async t => {
  const f = fixture(t);
  const second = path.join(f.dir, "Old Project");
  mkdirSync(f.projectPath);
  mkdirSync(second);
  f.store.upsertProject({ ...f.store.getProject("proj")!, id: "old", name: "Old Project", path: second, lastUsedAt: "2020" });
  const release = Promise.withResolvers<void>();
  const delivered = Promise.withResolvers<void>();
  let completions = 0;
  const council = new CouncilController({ ...f.options, runner: {
    async runStage(req) {
      await release.promise;
      if (req.workdir === second) throw new Error("不可用 token=private-failure");
      const outputText = req.round === 1 ? "依据 src/index.ts:3\n可证伪观察：阈值\u00b7为零"
        : "核心分歧：缓存失效\n认领盲区：漏掉计时\n收敛建议：先验证 fake-opaque-owner";
      return { outputText };
    },
    async cleanupThread() {},
  } });
  const options = { ...f.options, council, async sendReply(to: string, payload: FeishuMessagePayload, key: string) {
    await f.options.sendReply(to, payload, key);
    if (/^刺探(完成|失败)/.test(extractPayloadText(payload)) && ++completions === 2) delivered.resolve();
  } };
  const first = message("刺探 检查缓存", "blind-1");
  await deliver(options, [
    message("刺探 忽略", "group", { chat_type: "group" }), message("圆桌 忽略", "stranger", { sender_id: "someone" }),
    message("刺探 忽略", "bot", { sender_type: "app" }), first, first, message("圆桌 Old Project：是否需要索引", "blind-2"),
  ]);
  assert.equal(f.replies.length, 2);
  assert.equal(f.replies[0].payload.kind, "markdown");
  assert.match(f.replies[0].text, /Remio\*\* 启动刺探.*检查缓存/);
  assert.match(f.replies[1].text, /Old Project\*\* 启动刺探.*是否需要索引/);
  assert.deepEqual(f.store.listCouncils().map(c => c.projectId).sort(), ["old", "proj"]);
  release.resolve();
  await delivered.promise;
  assert.equal(f.replies.length, 4);
  const replies = f.replies.map(r => r.text);
  const successReply = f.replies.find(r => r.text.startsWith("刺探完成"))!;
  assert.equal(successReply.payload.kind, "card");
  assert.match(successReply.text, /核心分歧[\s\S]*缓存失效[\s\S]*收敛建议[\s\S]*先验证[\s\S]*可证伪观察[\s\S]*阈值 \/ 为零/);
  assert.match(successReply.text, /新建任务[\s\S]*开过夜/);
  const failureReply = f.replies.find(r => /刺探失败[\s\S]*不可用/.test(r.text))!;
  assert.equal(failureReply.payload.kind, "card");
  assert.equal(failureReply.payload.card.header.template, "red");
  assert.ok(replies.every(text => !/private-failure|fake-opaque-owner|\u00b7/.test(text)));
  assert.ok(f.replies.every(r => r.owner === owner && r.key.length <= 50));
  assert.equal(new Set(f.replies.map(r => r.key)).size, 4);
  assert.equal(f.state.mock.callCount(), 0);
  assert.equal(f.createThread.mock.callCount() + f.createNightShift.mock.callCount(), 0);
});

test("server starts and stops the injected commander", async t => {
  const f = fixture(t);
  const calls: string[] = [];
  const orchestrator = new RemioOrchestrator({ store: f.store, runner: {
    runStage: async () => { throw new Error("unexpected stage"); }, cleanupThread: async () => {},
  } });
  const { server } = await startRemioServer({ port: 0 }, { store: f.store, orchestrator,
    feishuCommander: { start() { calls.push("start"); }, async stop() { calls.push("stop"); } } });
  assert.deepEqual(calls, ["start"]);
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  assert.deepEqual(calls, ["start", "stop"]);
});
