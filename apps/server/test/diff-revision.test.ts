import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { NativeDecisionBridge } from "../src/decision-bridge.ts";
import { findingToDiffComment, RemioOrchestrator } from "../src/orchestrator.ts";
import type { StageRunRequest } from "../src/orchestrator.ts";
import { createRemioServer } from "../src/server.ts";
import { RemioStore } from "../src/store.ts";
import type { DiffReviewComment, ReviewFinding, ThreadRecord } from "../src/types.ts";

const comments: DiffReviewComment[] = [
  { file: "新增 文件.ts", line: 7, side: "new", codeSnippet: "  return value;", comment: "请处理空值" },
  { file: "old.ts", line: 12, side: "old", codeSnippet: "cache.clear();", comment: "保留旧缓存" },
];
const summaryNote = "请同步更新调用方";
const verifyCommand = 'node -e "console.log(process.env.REMIO_ROUND)" && node -e "console.log(12345)"';
const findings: ReviewFinding[] = [
  { level: "suggestion", file: " .\\apps\\server\\alpha.ts:7 ", title: "检查空值", detail: "补上输入校验" },
  { level: "suggestion", file: "apps/server/alpha.ts:7-10", title: "补写测试", detail: "补写测试覆盖异常输入" },
  { level: "suggestion", file: ".", title: "复用实现", detail: "可复用 apps/web/beta.ts:19 的实现" },
  { level: "suggestion", file: " ./README.md ", title: "更新文档", detail: "" },
  { level: "suggestion", title: "", detail: "  " },
];

async function fixture(t: TestContext, initialFindings: ReviewFinding[] = [], reviewNotification?: Promise<void>) {
  const root = mkdtempSync(path.join(tmpdir(), "remio diff revision "));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = new RemioStore(path.join(root, "state.json"));
  const calls: StageRunRequest[] = [];
  const notificationReady = Promise.withResolvers<ThreadRecord>();
  const decisionBridge = reviewNotification ? new NativeDecisionBridge({ store, client: null }) : undefined;
  if (decisionBridge) {
    t.mock.method(decisionBridge, "notifyThreadOutcome", async (thread: ThreadRecord) => {
      notificationReady.resolve(thread);
      await reviewNotification;
      return null;
    });
  }
  const orchestrator = new RemioOrchestrator({ store, decisionBridge, defaultMaxRounds: 2, runner: {
    async runStage(req) {
      calls.push(req);
      switch (req.stage) {
        case "plan": return { outputText: JSON.stringify({ summary: "修改代码", goals: [], nonGoals: [], doneChecks: [], targetFiles: [],
          workerAgent: "codex-sol", verifyCommand }) };
        case "execute":
          writeFileSync(path.join(req.workdir, "result.txt"), String(req.round));
          return { outputText: "已修改" };
        case "supervise": return { outputText: JSON.stringify({ action: "proceed_verify", reason: "执行验收" }) };
        case "review": return { outputText: JSON.stringify({
          passed: true, findings: req.round === 1 ? initialFindings : [], humanSummary: "已核对",
        }) };
        default: throw new Error("意外阶段 " + req.stage);
      }
    },
    async cleanupThread() {},
  } });
  const { id } = await orchestrator.createThread({ projectPath: path.join(root, "项目"), prompt: "修改代码", createDirIfMissing: true,
    initGitIfMissing: true, workspaceMode: "worktree", executionMode: "auto" });
  const idle = orchestrator.waitForIdle(id);
  const ready = decisionBridge ? await Promise.race([notificationReady.promise, idle]) : await idle;
  assert.equal(ready.status, "ready_to_merge", ready.error ?? undefined);
  return { id, store, orchestrator, ready, calls };
}

async function revisionEndpoint(t: TestContext, { id, store, orchestrator }: Awaited<ReturnType<typeof fixture>>) {
  const server = createRemioServer({ store, orchestrator });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/api/threads/" + id;
  const post = (payload: unknown) => fetch(url + "/revise", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
  });
  return { url, post };
}

function assertRevisionPayload(thread: ThreadRecord, payload: { comments: DiffReviewComment[]; summaryNote?: string }) {
  const event = thread.timeline.findLast(e => e.title === "Diff 行级批注打回");
  assert.ok(event?.detail);
  assert.deepEqual(JSON.parse(event.detail), payload);
  return event.detail;
}

test("findingToDiffComment picks the most specific safe line number", () => {
  const cases: [file: string, detail: string, expectedFile: string, expectedLine: number][] = [
    ["./src/a.ts:12-15", "a.ts:16 L17 第18行 :19", "src/a.ts", 12],
    ["src/worker[1].ts", "other.ts:6 L7 第8行 worker[1].ts:9", "src/worker[1].ts", 9],
    ["src/a.ts", "other.ts:6 第8行 L7", "src/a.ts", 7],
    ["src/a.ts", "other.ts:6 第 8 行", "src/a.ts", 8],
    ["src/a.ts", "other.ts:6-10", "src/a.ts", 6],
    ["src/a.ts:0", "", "src/a.ts", 1],
    ["src/a.ts:9007199254740991", "", "src/a.ts", Number.MAX_SAFE_INTEGER],
    ["src/a.ts:9007199254740992", "", "src/a.ts", 1],
    ["", "见 src/a.ts:9007199254740992", "src/a.ts", 1],
    ["src/a.ts", "L9007199254740992", "src/a.ts", 1],
    ["src/a.ts", "第9007199254740992行", "src/a.ts", 1],
    ["src/a.ts", "other.ts:9007199254740992", "src/a.ts", 1],
  ];
  for (const [file, detail, expectedFile, expectedLine] of cases) {
    const comment = findingToDiffComment({ level: "suggestion", file, title: "审查建议", detail });
    assert.equal(comment.file, expectedFile, file);
    assert.equal(comment.line, expectedLine, detail || file);
    assert.equal(comment.side, "new");
  }
});

test("rejects invalid line comments and non-ready threads before scheduling any work", async t => {
  const { id, store, orchestrator, ready, calls } = await fixture(t);
  const before = calls.length;
  const invalid: [unknown, RegExp][] = [
    [null, /至少/], [[], /至少/], [[null], /文件/], [[{ ...comments[0], file: "  " }], /文件/],
    [[{ ...comments[0], comment: "\t" }], /内容/], [[{ ...comments[0], line: 0 }], /正整数/],
    [[{ ...comments[0], line: 1.5 }], /正整数/], [[{ ...comments[0], side: "both" }], /批注侧/],
    [[{ ...comments[0], codeSnippet: null }], /代码摘录/],
  ];
  for (const [value, error] of invalid) {
    await assert.rejects(orchestrator.requestDiffRevision(id, value as DiffReviewComment[]), error);
  }
  await assert.rejects(orchestrator.requestDiffRevision(id, comments, 42 as unknown as string), /总备注/);
  assert.deepEqual(store.getThread(id), ready);
  for (const status of ["executing", "blocked_on_human", "merged"] as const) {
    store.updateThread(id, { status });
    await assert.rejects(orchestrator.requestDiffRevision(id, comments), /待合并/);
  }
  assert.equal(calls.length, before);
});

test("cross-file comments resume the original worker and rerun supervision, verification and review", async t => {
  const { id, ready, orchestrator, calls } = await fixture(t);
  const accepted = await orchestrator.requestDiffRevision(id, comments, summaryNote);
  assert.equal(accepted.status, "executing");
  assert.ok(accepted.maxRounds >= ready.maxRounds + 2);
  const revised = await orchestrator.waitForIdle(id);
  assert.equal(revised.status, "ready_to_merge", revised.error ?? undefined);
  const stages = calls.filter(req => req.round === 2);
  assert.deepEqual(stages.map(req => req.stage), ["execute", "supervise", "review"]);
  const worker = stages[0];
  assert.equal(worker.agent, ready.lastSnapshot?.workerAgent);
  assert.equal(worker.threadId, id);
  assert.equal(worker.resume, true);
  const event = revised.timeline.find(e => e.title === "Diff 行级批注打回")!;
  assert.equal(event.kind, "info");
  assert.equal(event.actor, "human");
  assert.match(event.summary, /2 条/);
  for (const c of comments) assert.ok(event.summary.includes(c.file));
  assert.deepEqual(JSON.parse(event.detail!), { comments, summaryNote });
  assert.ok(worker.prompt.includes(event.detail!));
  assert.equal(revised.lastSnapshot?.verifyCommand, verifyCommand);
  assert.equal(revised.lastSnapshot.verifyExitCode, 0);
  assert.match(revised.lastSnapshot.verifyOutputTail, /2\s+12345/);
  assert.deepEqual(revised.timeline.slice(revised.timeline.indexOf(event) + 1).map(e => e.kind), ["worker_round", "supervisor", "verify", "review"]);
  assert.equal(revised.lastReview?.passed, true);
});

test("POST revise validates the request and returns the thread through the complete revision cycle", async t => {
  const context = await fixture(t);
  const { id, store, orchestrator } = context;
  const { url, post } = await revisionEndpoint(t, context);
  for (const payload of [null, {}, { comments: [] }, { comments: [{}] }, { comments, summaryNote: 5 }]) {
    const response = await post(payload);
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /请求体|批注|总备注/);
  }
  const response = await post({ comments });
  assert.equal(response.status, 200);
  const { thread } = await response.json();
  assert.equal(thread.id, id);
  assert.equal(thread.status, "executing");
  await orchestrator.waitForIdle(id);
  const updated = (await (await fetch(url)).json()).thread;
  assert.equal(updated.status, "ready_to_merge");
  assert.equal(updated.lastSnapshot.round, 2);
  assert.equal(updated.lastSnapshot.verifyExitCode, 0);
  assert.equal(updated.lastReview.passed, true);
  store.updateThread(id, { status: "merged" });
  const denied = await post({ comments });
  assert.equal(denied.status, 400);
  assert.match((await denied.json()).error, /待合并/);
});

test("POST revise with only finding indices preserves request order and reruns verification and review", async t => {
  const context = await fixture(t, findings);
  const { id, orchestrator, calls } = context;
  const { post } = await revisionEndpoint(t, context);
  const order = [2, 1, 4, 0, 3];
  const findingIndices = Array.from({ length: 40_000 }, (_, index) => order[index % order.length]);
  const response = await post({ findingIndices });
  assert.equal(response.status, 200);
  const { thread } = await response.json();
  assert.equal(thread.id, id);
  assert.equal(thread.status, "executing");

  const revised = await orchestrator.waitForIdle(id);
  assert.equal(revised.status, "ready_to_merge", revised.error ?? undefined);
  const detail = assertRevisionPayload(revised, { comments: [
    { file: "apps/web/beta.ts", line: 19, side: "new", comment: "复用实现：可复用 apps/web/beta.ts:19 的实现" },
    { file: "apps/server/alpha.ts", line: 7, side: "new", comment: "补写测试覆盖异常输入" },
    { file: ".", line: 1, side: "new", comment: "请按红队审查建议优化此位置" },
    { file: "apps/server/alpha.ts", line: 7, side: "new", comment: "检查空值：补上输入校验" },
    { file: "README.md", line: 1, side: "new", comment: "更新文档" },
  ] });
  const stages = calls.filter(req => req.round === 2);
  assert.deepEqual(stages.map(req => req.stage), ["execute", "supervise", "review"]);
  assert.ok(stages[0].prompt.includes(detail));
  assert.equal(revised.lastSnapshot?.round, 2);
  assert.equal(revised.lastSnapshot.verifyExitCode, 0);
  assert.match(revised.lastSnapshot.verifyOutputTail, /2\s+12345/);
  assert.equal(revised.lastReview?.passed, true);
  assert.deepEqual(revised.lastReview.findings, []);
});

test("explicit comments take precedence over indexed findings only on the same diff side", async t => {
  const { id, ready, orchestrator } = await fixture(t, findings);
  const explicitComments: DiffReviewComment[] = [
    { file: "apps/server/alpha.ts", line: 7, side: "new", codeSnippet: "return value;", comment: "人工指定的修订" },
    { file: "apps/web/beta.ts", line: 19, side: "old", comment: "保留原有逻辑" },
  ];
  const findingIndices = [1, 0, 2, 2];
  const explicitBefore = structuredClone(explicitComments);
  const indicesBefore = [...findingIndices];
  const findingsBefore = structuredClone(ready.lastReview?.findings);

  const accepted = await orchestrator.requestDiffRevision(id, explicitComments, summaryNote, findingIndices);
  assert.equal(accepted.status, "executing");
  assert.deepEqual(accepted.lastReview?.findings, findingsBefore);
  const revised = await orchestrator.waitForIdle(id);
  assert.equal(revised.status, "ready_to_merge", revised.error ?? undefined);
  assertRevisionPayload(revised, { comments: [
    ...explicitBefore,
    { file: "apps/web/beta.ts", line: 19, side: "new", comment: "复用实现：可复用 apps/web/beta.ts:19 的实现" },
  ], summaryNote });
  assert.deepEqual(explicitComments, explicitBefore);
  assert.deepEqual(findingIndices, indicesBefore);
});

test("POST revise accepts indexed findings with an empty explicit comment array", async t => {
  const context = await fixture(t, findings);
  const { id, orchestrator } = context;
  const { post } = await revisionEndpoint(t, context);
  const response = await post({ comments: [], findingIndices: [3], summaryNote });
  assert.equal(response.status, 200);
  const { thread } = await response.json();
  assert.equal(thread.status, "executing");
  const revised = await orchestrator.waitForIdle(id);
  assert.equal(revised.status, "ready_to_merge", revised.error ?? undefined);
  assertRevisionPayload(revised, { comments: [{ file: "README.md", line: 1, side: "new", comment: "更新文档" }], summaryNote });
});

test("POST revise rejects invalid finding indices before changing the thread or scheduling work", async t => {
  const context = await fixture(t, findings);
  const { id, store, orchestrator, ready, calls } = context;
  const { post } = await revisionEndpoint(t, context);
  const initialCalls = calls.length;
  const invalid: [unknown, RegExp][] = [
    [{}, /批注/],
    [{ comments: [] }, /批注/],
    [{ comments: null, findingIndices: [0] }, /批注数组/],
    [{ comments: [{}], findingIndices: [0] }, /批注文件/],
    [{ findingIndices: [0, findings.length] }, /索引|findingIndices/],
    [{ findingIndices: [-1] }, /索引|findingIndices/],
    [{ findingIndices: [0.5] }, /索引|findingIndices/],
    [{ findingIndices: [Number.MAX_SAFE_INTEGER + 1] }, /索引|findingIndices/],
    [{ findingIndices: ["0"] }, /索引|findingIndices/],
    [{ findingIndices: 0 }, /索引|findingIndices/],
    [{ findingIndices: null }, /索引|findingIndices/],
    [{ comments, findingIndices: [] }, /索引|findingIndices/],
    [{ findingIndices: [0], summaryNote: 5 }, /总备注/],
  ];
  for (const [payload, error] of invalid) {
    const response = await post(payload);
    assert.equal(response.status, 400, JSON.stringify(payload));
    assert.match((await response.json()).error, error);
    assert.deepEqual(store.getThread(id), ready);
    assert.equal(orchestrator.isActive(id), false);
    assert.equal(calls.length, initialCalls);
  }

  const withoutReview = store.updateThread(id, { lastReview: null });
  const response = await post({ findingIndices: [0] });
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /审查/);
  assert.deepEqual(store.getThread(id), withoutReview);
  assert.equal(orchestrator.isActive(id), false);
  assert.equal(calls.length, initialCalls);
});

test("indexed revision rechecks the latest findings after the previous review becomes idle", async t => {
  const notification = Promise.withResolvers<void>();
  const { id, store, orchestrator, ready, calls } = await fixture(t, findings, notification.promise);
  const review = ready.lastReview;
  const initialCalls = calls.length;
  try {
    assert.ok(review);
    assert.equal(orchestrator.isActive(id), true);
    const rejected = assert.rejects(orchestrator.requestDiffRevision(id, undefined, undefined, [4]), /索引超出范围/);
    const shortened = store.updateThread(id, { lastReview: { ...review, findings: review.findings.slice(0, 1) } });
    notification.resolve();
    await rejected;
    assert.deepEqual(store.getThread(id), shortened);
    assert.equal(orchestrator.isActive(id), false);
    assert.equal(calls.length, initialCalls);
  } finally {
    notification.resolve();
    await orchestrator.waitForIdle(id);
  }
});


test("findingToDiffComment ignores dotted host:port tokens when file is omitted", () => {
  const hostPort = findingToDiffComment({ level: "suggestion", title: "检查监听", detail: "127.0.0.1:3380 响应异常" });
  assert.equal(hostPort.file, ".");
  assert.equal(hostPort.line, 1);

  const fileRef = findingToDiffComment({ level: "suggestion", title: "检查路由", detail: "127.0.0.1:3380 请求见 server.ts:42" });
  assert.equal(fileRef.file, "server.ts");
  assert.equal(fileRef.line, 42);
});
