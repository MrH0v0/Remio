import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { AutoloopClient } from "../src/autoloop-client.ts";
import { NativeDecisionBridge, type DecisionActionHandler } from "../src/decision-bridge.ts";
import { RemioOrchestrator } from "../src/orchestrator.ts";
import { RemioStore } from "../src/store.ts";
import type { PendingDecisionCard, ThreadRecord } from "../src/types.ts";
import { createThreadWorktree, initProjectDir } from "../src/worktree.ts";

const options = {
  approval: ["批准并自动执行", "取消此任务"],
  human_question: ["继续", "取消此任务"],
  merge_confirm: ["确认合并到主分支", "取消合并"],
};
const waiting = {
  approval: "awaiting_approval",
  human_question: "blocked_on_human",
  merge_confirm: "ready_to_merge",
} as const;

function fixture(t: TestContext, kind: PendingDecisionCard["kind"]) {
  const dir = mkdtempSync(path.join(tmpdir(), "remio-decision-recovery-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const statePath = path.join(dir, "state.json");
  const client = new AutoloopClient({ url: "http://127.0.0.1", sourceName: "test", sourceKey: "fake", ownerKey: "fake" });
  t.mock.method(client, "getState", async () => ({ cards: [], agents: [], runs: [] }));
  const resolve = t.mock.method(client, "resolveCard", async () => ({ changed: true }));
  const tell = t.mock.method(client, "tell", async () => ({ card: 100, duplicate: false }));
  const unexpected = async (): Promise<never> => { throw new Error("unexpected card action"); };
  const handler: DecisionActionHandler = {
    approvePlan: unexpected, answerHumanBlock: unexpected, cancelThread: unexpected, mergeThread: unexpected,
  };
  function connect() {
    const store = new RemioStore(statePath);
    const bridge = new NativeDecisionBridge({ store, client, handler, feishuConfigDir: dir, logger: { warn: t.mock.fn() } });
    return { store, bridge };
  }
  const { store, bridge } = connect();
  const now = new Date().toISOString();
  const decision: PendingDecisionCard = { cardId: 1, kind, options: options[kind], createdAt: now };
  const thread: ThreadRecord = store.saveThread({
    id: "thread", projectId: "project", title: "测试任务", prompt: "等待决定", workspaceMode: "worktree",
    executionMode: "approve-plan", modelPreference: "auto", status: waiting[kind], workdir: dir,
    branchName: "feature", baseBranch: "main", activeAgent: null, autoloopRuleName: null,
    pendingCardId: 1, pendingDecision: decision, mandate: null, carbonNotes: null, rounds: 1,
    maxRounds: 3, lastSnapshot: null, lastReview: null, proofArtifacts: [], timeline: [],
    createdAt: now, updatedAt: now, error: null,
  });
  return { dir, statePath, store, bridge, connect, handler, thread, decision, resolve, tell };
}

function replay(bridge: NativeDecisionBridge, state: string, answer: Record<string, unknown> = {}) {
  return bridge.reconcilePendingCards(undefined, { recentCards: [{ id: 1, state, choice: 0, ...answer }] });
}

for (const kind of ["approval", "human_question"] as const) {
  test(`${kind} keeps the pending decision replayable after a failure before dispatch`, async t => {
    const f = fixture(t, kind);
    let { store, bridge } = f;
    let attempts = 0;
    let dispatches = 0;
    let nested = -1;
    let duringDispatch: PendingDecisionCard | null | undefined;
    const act = async (id: string) => {
      attempts++;
      await bridge.resolveThreadCard(store.getThread(id)!, "handler callback");
      if (attempts === 1) {
        duringDispatch = new RemioStore(f.statePath).getThread(id)?.pendingDecision;
        nested = await replay(bridge, "closed");
        if (kind === "human_question") store.updateThread(id, { pendingCardId: null, pendingDecision: null });
        throw new Error("dispatch unavailable");
      }
      dispatches++;
      return store.updateThread(id, { status: "executing" });
    };
    if (kind === "approval") f.handler.approvePlan = act;
    else f.handler.answerHumanBlock = act;

    assert.equal(await replay(bridge, "decided"), 0);
    assert.deepEqual(duringDispatch, f.decision);
    assert.equal(nested, 0);
    assert.equal(f.resolve.mock.callCount(), 0);
    const persisted = new RemioStore(f.statePath).getThread(f.thread.id)!;
    assert.equal(persisted.status, waiting[kind]);
    assert.equal(persisted.pendingCardId, 1);
    assert.deepEqual(persisted.pendingDecision, f.decision);
    // Exercise recovery both across a restart and in the same bridge.
    if (kind === "approval") ({ store, bridge } = f.connect());
    assert.equal(await replay(bridge, "done"), 1);
    assert.equal(await replay(bridge, "decided"), 0);
    assert.equal(store.getThread(f.thread.id)?.pendingCardId, null);
    assert.equal(store.getThread(f.thread.id)?.pendingDecision, null);
    assert.equal(attempts, 2);
    assert.equal(dispatches, 1);
  });
}

for (const outcome of ["advanced then failed", "new card then failed", "new card then succeeded"] as const) {
  test(`approval is consumed once when the handler reports ${outcome}`, async t => {
    const f = fixture(t, "approval");
    const next = outcome.startsWith("new card") ? { ...f.decision, cardId: 2 } : null;
    const approve = t.mock.fn(async (id: string) => {
      const updated = f.store.updateThread(id, next
        ? { pendingCardId: next.cardId, pendingDecision: next } : { status: "executing" });
      await f.bridge.resolveThreadCard(f.thread, "callback for the previous card");
      if (outcome.endsWith("failed")) throw new Error("notification failed after dispatch");
      return updated;
    });
    f.handler.approvePlan = approve;
    assert.equal(await replay(f.bridge, "decided"), 1);
    await f.bridge.resolveThreadCard(f.thread, "late callback for the previous card");
    const { store, bridge } = f.connect();
    assert.equal(await replay(bridge, "done"), 0);
    const current = store.getThread(f.thread.id)!;
    assert.equal(current.status, next ? "awaiting_approval" : "executing");
    assert.deepEqual(current.pendingDecision, next);
    assert.equal(current.pendingCardId, next?.cardId ?? null);
    assert.equal(approve.mock.callCount(), 1);
    assert.equal(f.resolve.mock.callCount(), 0);
  });
}

test("the local merge entry point remains available after an unverified Feishu answer", async t => {
  const f = fixture(t, "merge_confirm");
  const projectPath = path.join(f.dir, "project");
  initProjectDir(projectPath, true);
  const tree = createThreadWorktree(projectPath, f.thread.id);
  f.store.upsertProject({ id: f.thread.projectId, name: "本地项目", path: projectPath, isGitRepo: true,
    defaultBranch: tree.baseBranch, createdAt: f.thread.createdAt, lastUsedAt: f.thread.createdAt });
  f.store.updateThread(f.thread.id, { workdir: tree.worktreePath, branchName: tree.branchName, baseBranch: tree.baseBranch });
  writeFileSync(path.join(tree.worktreePath, "result.txt"), "local merge");
  const runner = { runStage: async (): Promise<never> => { throw new Error("unexpected worker"); }, cleanupThread: async () => {} };
  const orchestrator = new RemioOrchestrator({ store: f.store, runner, decisionBridge: f.bridge });
  f.bridge.setHandler(orchestrator);

  assert.equal(await replay(f.bridge, "decided", { by: "ou_test_owner" }), 1);
  assert.equal(f.store.getThread(f.thread.id)?.status, "ready_to_merge");
  const { merge } = await orchestrator.mergeThread(f.thread.id);
  assert.ok(merge.merged, merge.message);
  assert.equal(f.store.getThread(f.thread.id)?.status, "merged");
  assert.equal(readFileSync(path.join(projectPath, "result.txt"), "utf8"), "local merge");
});

test("deferring a missing verification command leaves the thread waiting for local input", async t => {
  const f = fixture(t, "human_question");
  f.store.updateThread(f.thread.id, { pendingDecision: {
    ...f.decision, missingVerifyCommand: true, options: ["稍后在电脑端补充命令", "取消此任务"],
  } });
  assert.equal(await replay(f.bridge, "decided"), 1);
  const current = f.store.getThread(f.thread.id)!;
  assert.equal(current.status, "blocked_on_human");
  assert.equal(current.pendingCardId, null);
  assert.equal(current.pendingDecision, null);
  assert.match(current.timeline.at(-1)!.summary, /电脑端补充验收命令/);
});

const owner = "ou_test_owner";
for (const [config, by, rejection] of [
  ["valid", `feishu:${owner}`, null],
  ["valid", "ou_other", /不一致/],
  ["valid", `${owner}, ou_other`, /不一致/],
  ["missing", owner, /无法.*读取/],
  ["unreadable", owner, /无法.*读取/],
  ["malformed", owner, /无法.*读取/],
  ["missing", "web", null],
  ["missing", null, null],
] as const) {
  test(`merge decision with ${config} owner configuration and sender ${by}`, async t => {
    const f = fixture(t, "merge_confirm");
    const configPath = path.join(f.dir, "config.json");
    if (config === "valid") writeFileSync(configPath, JSON.stringify({ channels: { feishu: { user: owner } } }));
    if (config === "malformed") writeFileSync(configPath, "{");
    if (config === "unreadable") mkdirSync(configPath);
    const merge = t.mock.fn(async (id: string) => {
      await f.bridge.resolveThreadCard(f.store.getThread(id)!, "merge callback");
      f.store.updateThread(id, { status: "merged" });
      return { merge: { merged: true, commitHash: "abc", conflictFiles: [], message: "ok" } };
    });
    f.handler.mergeThread = merge;

    assert.equal(await replay(f.bridge, "decided", { by }), 1);
    assert.equal(await replay(f.connect().bridge, "done", { by }), 0);
    const current = f.store.getThread(f.thread.id)!;
    assert.equal(current.pendingCardId, null);
    assert.equal(current.pendingDecision, null);
    assert.equal(current.status, rejection ? "ready_to_merge" : "merged");
    assert.equal(merge.mock.callCount(), rejection ? 0 : 1);
    assert.equal(f.tell.mock.callCount(), merge.mock.callCount());
    assert.equal(f.resolve.mock.callCount(), 0);
    if (rejection) {
      const event = current.timeline.at(-1)!;
      assert.equal(event.autoloopCardId, 1);
      assert.match(event.summary, rejection);
      assert.match(event.summary, /本地界面/);
    }
  });
}
