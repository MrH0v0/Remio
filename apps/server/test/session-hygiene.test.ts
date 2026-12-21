import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { NativeDecisionBridge } from "../src/decision-bridge.ts";
import { NightShiftController } from "../src/night-shift.ts";
import { RemioOrchestrator } from "../src/orchestrator.ts";
import type { StageRunner } from "../src/orchestrator.ts";
import { createRemioServer } from "../src/server.ts";
import { RemioStore } from "../src/store.ts";
import type { NightShiftItem, NightShiftRecord, ThreadRecord } from "../src/types.ts";
import { createThreadWorktree, git, initProjectDir } from "../src/worktree.ts";
import { listenForFetch } from "./http-listener.ts";

const old = "2020-02-01T00:00:00.123Z";
const prune = "/api/sessions/prune-stale";
const sync = "/api/threads/sync-external-merges";

function thread(id: string, status: ThreadRecord["status"] = "merged", patch: Partial<ThreadRecord> = {}): ThreadRecord {
  return { id, status, projectId: "p", title: id, prompt: id, workdir: "", workspaceMode: "local", executionMode: "auto",
    modelPreference: "auto", branchName: null, baseBranch: null, activeAgent: null, autoloopRuleName: null, pendingCardId: null,
    mandate: null, carbonNotes: null, rounds: 1, maxRounds: 2, lastSnapshot: null, lastReview: null,
    proofArtifacts: [], timeline: [], createdAt: old, updatedAt: old, error: null, ...patch };
}

function shift(id: string, status: NightShiftRecord["status"] = "merged", patch: Partial<NightShiftRecord> = {}): NightShiftRecord {
  return { id, status, projectId: "p", title: id, goal: id, baseBranch: "main", integrationBranch: "ns-" + id,
    integrationWorkdir: "", autoStart: false, modelPreference: "auto", maxItems: 6, maxHours: 8, deadlineAt: null,
    maxConsecutiveFailures: 2, consecutiveFailures: 0, pauseReason: null, currentItemIndex: null, items: [], reportPath: null,
    morningSummary: null, createdAt: old, updatedAt: old, startedAt: null, finishedAt: null, error: null, ...patch };
}

function item(threadId: string): NightShiftItem {
  return { id: "one", title: "one", prompt: "one", modelPreference: "auto", status: "completed", threadId, commitHash: null,
    summary: null, error: null, startedAt: null, finishedAt: null };
}

function fixture(t: TestContext) {
  const dir = mkdtempSync(path.join(tmpdir(), "remio 会话 "));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 }));
  const file = path.join(dir, "state.json");
  const store = new RemioStore(file);
  const runner: StageRunner = { async runStage() { throw new Error("Unexpected dispatch"); }, async cleanupThread() {} };
  const decisionBridge = new NativeDecisionBridge({ store, client: null });
  const orchestrator = new RemioOrchestrator({ store, runner, decisionBridge });
  const nightShift = new NightShiftController({ store, orchestrator, runner });
  async function listen() {
    const server = createRemioServer({ store, orchestrator, nightShift });
    const url = await listenForFetch(server);
    t.after(() => { server.closeAllConnections(); server.close(); });
    return async (route: string, body?: unknown, expected = 200) => {
      const res = await fetch(url + route, { method: route.startsWith("/api/night-shifts/") ? "DELETE" : "POST",
        headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const result = await res.json();
      assert.equal(res.status, expected, route + " " + JSON.stringify(result));
      return result;
    };
  }
  return { dir, file, store, runner, decisionBridge, orchestrator, nightShift, listen };
}

test("silent patch and timeline preserve timestamps in memory and in the journal without clearing updatedAt", t => {
  const { file, store } = fixture(t);
  store.saveThread(thread("a", "merged", { nightShiftId: "s" }));
  const silent = { touchUpdatedAt: false };
  const patched = store.updateThread("a", { nightShiftId: undefined, updatedAt: undefined, title: "silent" }, silent);
  assert.equal(patched.updatedAt, old);
  assert.ok(!("nightShiftId" in patched));
  const event = { stage: "merged", kind: "info", actor: "remio", title: "test", summary: "done" } as const;
  const recorded = store.appendTimeline("a", event, silent);
  assert.equal(recorded.updatedAt, old);
  assert.ok(Date.parse(recorded.timeline[0].at) > Date.parse(old));
  const entries = readFileSync(file + ".ndjson", "utf8").trim().split(/\r?\n/).map(line => JSON.parse(line));
  assert.deepEqual(entries.map(e => e.op), ["save", "patch", "timeline"]);
  assert.deepEqual(entries[1].clear, ["nightShiftId"]);
  assert.ok(!("updatedAt" in entries[2]));
  assert.deepEqual(new RemioStore(file).getThread("a"), recorded);
  assert.notEqual(store.updateThread("a", { title: "normal" }).updatedAt, old);
  store.saveThread(thread("b"));
  assert.notEqual(store.appendTimeline("b", event).updatedAt, old);
});

test("deleting a queue always cleans idle failed and discarded attempts and optionally deletes merged history", async t => {
  const { file, store, nightShift, orchestrator, listen } = fixture(t);
  const request = await listen();
  const remove = t.mock.method(orchestrator, "deleteThread");
  t.mock.method(orchestrator, "isActive", (id: string) => id.endsWith("-busy"));
  const activeStageRun = { stage: "execute", round: 1, agent: "codex-sol", eventId: 1,
    ruleName: "test", outputFilePath: "output.txt", startedAt: old } as const;
  for (const [i, flag] of ["direct", "opt-in", "", "?deleteChildren=0", "?deleteChildren=false", "?deleteChildren=1", "?deleteChildren=true"].entries()) {
    const id = "shift" + i;
    const child = { nightShiftId: id, nightShiftItemId: "one" };
    remove.mock.resetCalls();
    store.saveNightShift(shift(id));
    store.saveThread(thread(id, "merged", child));
    store.saveThread(thread(id + "-failed", "failed", child));
    store.saveThread(thread(id + "-discarded", "discarded", child));
    store.saveThread(thread(id + "-attached", "merged", { ...child, activeStageRun }));
    for (const status of ["merged", "failed", "discarded"] as const) {
      store.saveThread(thread(id + "-" + status + "-busy", status, child));
    }
    store.saveThread(thread(id + "-ready", "ready_to_merge", child));
    store.saveThread(thread(id + "-running", "executing", child));
    store.saveThread(thread(id + "-other", "merged", { nightShiftId: "other" }));
    const cascade = flag === "opt-in" || flag.endsWith("=1") || flag.endsWith("=true");
    if (flag === "direct") await nightShift.deleteNightShift(id);
    else if (flag === "opt-in") await nightShift.deleteNightShift(id, { deleteMergedChildren: true });
    else await request("/api/night-shifts/" + id + flag);
    const restored = new RemioStore(file);
    assert.equal(restored.getNightShift(id), undefined);
    const expected = [id + "-failed", id + "-discarded"];
    if (cascade) expected.push(id);
    assert.deepEqual(remove.mock.calls.map(call => call.arguments[0]).sort(), expected.sort(), flag);
    for (const removed of expected) {
      assert.equal(store.getThread(removed), undefined);
      assert.equal(restored.getThread(removed), undefined);
    }
    assert.deepEqual(restored.getThread(id + "-attached"), thread(id + "-attached", "merged", { activeStageRun }));
    for (const status of ["merged", "failed", "discarded"] as const) {
      const busy = id + "-" + status + "-busy";
      assert.deepEqual(restored.getThread(busy), thread(busy, status, child));
    }
    assert.ok(restored.getThread(id + "-running"));
    assert.ok(restored.getThread(id + "-ready"));
    assert.equal(restored.getThread(id + "-other")?.nightShiftId, "other");
    if (!cascade) {
      assert.deepEqual(store.getThread(id), thread(id));
      assert.deepEqual(restored.getThread(id), thread(id));
    }
  }
});

test("DELETE with deleteChildren=1 removes failed and discarded worktrees and their branches", async t => {
  const { dir, store, listen } = fixture(t);
  const root = path.join(dir, "过夜项目");
  initProjectDir(root, true);
  store.upsertProject({ id: "p", name: "git", path: root, isGitRepo: true, defaultBranch: "main", createdAt: old, lastUsedAt: old });
  store.saveNightShift(shift("s"));
  const attempts = (["failed", "discarded"] as const).map(status => {
    const { worktreePath, branchName, baseBranch } = createThreadWorktree(root, status);
    return store.saveThread(thread(status, status, { nightShiftId: "s", nightShiftItemId: "one",
      workspaceMode: "worktree", workdir: worktreePath, branchName, baseBranch }));
  });
  const request = await listen();
  await request("/api/night-shifts/s?deleteChildren=1");
  assert.equal(store.getNightShift("s"), undefined);
  for (const attempt of attempts) {
    assert.equal(store.getThread(attempt.id), undefined);
    assert.equal(existsSync(attempt.workdir), false);
    assert.equal(git(root, "branch", "--list", attempt.branchName!), "");
  }
});

test("external sync isolates orphan project errors and checks real branch ancestry and worktree dirtiness", async t => {
  const { dir, file, store, orchestrator, runner, listen } = fixture(t);
  const root = path.join(dir, "git 项目");
  initProjectDir(root, true);
  store.upsertProject({ id: "p", name: "git", path: root, isGitRepo: true, defaultBranch: "main", createdAt: old, lastUsedAt: old });
  const request = await listen();
  const cleaned = t.mock.method(runner, "cleanupThread");
  const check = t.mock.method(orchestrator, "preflightMerge");
  const worktree = { workspaceMode: "worktree", branchName: "missing", baseBranch: "main" } as const;
  store.saveThread(thread("orphan", "ready_to_merge", { ...worktree, projectId: "gone" }));
  store.saveThread(thread("failed", "failed", worktree));
  store.saveThread(thread("local", "ready_to_merge"));
  store.saveThread(thread("busy", "ready_to_merge", worktree));
  t.mock.method(orchestrator, "isActive", (id: string) => id === "busy");
  function task(id: string, merged: boolean) {
    const { worktreePath, branchName, baseBranch } = createThreadWorktree(root, id);
    writeFileSync(path.join(worktreePath, id), id);
    git(worktreePath, "add", id);
    git(worktreePath, "commit", "-m", id);
    if (merged) git(root, "merge", "--ff-only", branchName);
    return store.saveThread(thread(id, "ready_to_merge", { workspaceMode: "worktree", workdir: worktreePath, branchName,
      baseBranch, pendingCardId: 42, pendingDecision: { cardId: 42, kind: "merge_confirm", createdAt: old, options: [] } }));
  }
  const first = task("first", true);
  const report = await orchestrator.syncExternalMerges();
  assert.deepEqual(report.syncedIds, ["first"]);
  assert.deepEqual(report.skippedIds, []);
  assert.deepEqual(report.errors.map(e => e.threadId), ["orphan"]);
  assert.match(report.errors[0].message, /项目/);
  assert.deepEqual(check.mock.calls.map(c => c.arguments[0]), ["orphan", "first"]);
  const clean = task("clean", true);
  const dirty = task("dirty", true);
  writeFileSync(path.join(dirty.workdir, "local.txt"), "keep");
  const pending = task("pending", false);
  assert.deepEqual(await request(sync, { projectId: "other" }), { syncedIds: [], skippedIds: [], errors: [] });
  assert.deepEqual(await request(sync + "?projectId=p"), { syncedIds: ["clean"], skippedIds: ["dirty", "pending"], errors: [] });
  assert.deepEqual(cleaned.mock.calls.map(c => c.arguments[0]), ["first", "clean"]);
  assert.equal(readFileSync(path.join(dirty.workdir, "local.txt"), "utf8"), "keep");
  assert.ok(existsSync(pending.workdir));
  assert.deepEqual(store.getThread("pending"), pending);
  assert.deepEqual(store.getThread("dirty"), dirty);
  const restored = new RemioStore(file);
  for (const original of [first, clean]) {
    const saved = store.getThread(original.id)!;
    assert.equal(saved.status, "merged");
    assert.equal(saved.externallyMerged, true);
    assert.equal(saved.updatedAt, old);
    assert.equal(saved.pendingCardId, null);
    assert.equal(saved.pendingDecision, null);
    assert.equal(saved.timeline.at(-1)?.title, "Merged");
    assert.deepEqual(restored.getThread(original.id), saved);
    assert.ok(!existsSync(original.workdir));
    assert.equal(git(root, "branch", "--list", original.branchName!), "");
  }
});

test("batch sync groups repeated diagnostics without losing thread ids or counts", async t => {
  const { store, orchestrator } = fixture(t);
  const ids = Array.from({ length: 40 }, (_, i) => "missing-" + i);
  for (const id of ids) {
    store.saveThread(thread(id, "ready_to_merge", { workspaceMode: "worktree", branchName: id, baseBranch: "main" }));
  }
  const { errors } = await orchestrator.syncExternalMerges();
  assert.equal(errors.length, 1);
  assert.equal(errors[0].count, ids.length);
  assert.deepEqual([errors[0].threadId, ...errors[0].otherThreadIds!], ids);
});

test("invalid filters and ambiguous deletion options fail before any mutation", async t => {
  const { store, listen } = fixture(t);
  store.saveNightShift(shift("s"));
  store.saveThread(thread("a", "merged", { nightShiftId: "s" }));
  const request = await listen();
  const events: string[] = [];
  store.subscribe(event => events.push(event.type));
  for (const route of [sync, prune]) {
    for (const projectId of [null, 0, false, " ", []]) await request(route, { projectId }, 400);
    for (const query of ["?projectId=", "?projectId=p&projectId=q"]) await request(route + query, {}, 400);
    await request(route + "?projectId=p", { projectId: "q" }, 400);
  }
  for (const body of [null, [], { olderThanHours: -0.1 }, { olderThanHours: null }, { olderThanHours: "2" },
    { includeMergedThreads: 1 }, { includeMergedNightShifts: null }, { includeFailedThreads: "true" }, { dryRun: 0 }, { dryrun: true }]) {
    await request(prune, body, 400);
  }
  await request(prune + "?dryRun=true", {}, 400);
  for (const value of ["", "yes", "2", "TRUE", "1&deleteChildren=0"]) {
    await request("/api/night-shifts/s?deleteChildren=" + value, undefined, 400);
  }
  assert.deepEqual(events, []);
  assert.ok(store.getNightShift("s"));
  assert.ok(store.getThread("a"));
});

test("stale preview and execution agree, protect invalid ages and preserve retained child timestamps and councils", async t => {
  const { file, store, runner, listen } = fixture(t);
  const recent = new Date().toISOString();
  const council = store.saveCouncil({ id: "c", projectId: "p", title: "c", question: "q", status: "completed", evidenceSummary: "",
    round1: [], round2: [], synthesis: null, error: null, createdAt: old, updatedAt: old, finishedAt: old });
  for (const [id, updatedAt] of [["new", recent], ["invalid", "invalid"], ["missing", undefined]] as const) {
    store.saveNightShift(shift(id, "merged", { updatedAt }));
    store.saveThread(thread(id, "merged", { updatedAt }));
  }
  store.saveNightShift(shift("old", "merged", { items: [item("child")] }));
  store.saveNightShift(shift("discarded", "discarded"));
  store.saveNightShift(shift("other", "merged", { projectId: "q" }));
  store.saveThread(thread("other", "merged", { projectId: "q" }));
  store.saveThread(thread("merged"));
  store.saveThread(thread("discarded", "discarded"));
  store.saveThread(thread("child", "merged", { nightShiftId: "old" }));
  store.saveThread(thread("retained", "failed", { nightShiftId: "old", nightShiftItemId: "one" }));
  const request = await listen();
  const cleaned = t.mock.method(runner, "cleanupThread");
  const options = { projectId: "p", olderThanHours: 0.5 };
  const db = [file, file + ".ndjson"].map(name => readFileSync(name));
  const preview = await request(prune, { ...options, dryRun: true });
  assert.deepEqual(preview, { dryRun: true, removedThreadIds: ["merged", "discarded", "child"],
    removedNightShiftIds: ["old", "discarded"], skippedCount: 7 });
  assert.deepEqual([file, file + ".ndjson"].map(name => readFileSync(name)), db);
  assert.equal(cleaned.mock.callCount(), 0);
  assert.deepEqual(await request(prune, options), { ...preview, dryRun: false });
  const restored = new RemioStore(file);
  assert.deepEqual(restored.getThread("retained"), thread("retained", "failed"));
  assert.deepEqual(restored.getCouncil("c"), council);
  for (const id of ["other", "new", "invalid", "missing"]) {
    assert.ok(restored.getThread(id));
    assert.ok(restored.getNightShift(id));
  }
  for (const id of preview.removedThreadIds) assert.equal(restored.getThread(id), undefined);
  for (const id of preview.removedNightShiftIds) assert.equal(restored.getNightShift(id), undefined);
  const failedOnly = { includeMergedThreads: false, includeMergedNightShifts: false, includeFailedThreads: true };
  assert.deepEqual(await request(prune + "?projectId=p", failedOnly), { dryRun: false, removedThreadIds: ["retained"],
    removedNightShiftIds: [], skippedCount: 6 });
  assert.equal(store.getThread("retained"), undefined);
  assert.deepEqual(store.getCouncil("c"), council);
});

test("prune protects every unfinished state, active queues and children referenced in either direction", async t => {
  const { store, nightShift, orchestrator, listen } = fixture(t);
  for (const status of ["queued", "planning", "awaiting_approval", "executing", "supervising", "blocked_on_human",
    "verifying", "reviewing", "ready_to_merge"] as const) {
    store.saveNightShift(shift("owner-" + status));
    store.saveThread(thread(status, status, { nightShiftId: "owner-" + status }));
  }
  for (const status of ["planning", "awaiting_approval", "running", "paused", "completed", "failed"] as const) {
    store.saveNightShift(shift(status, status));
    for (const state of ["merged", "discarded", "failed"] as const) {
      store.saveThread(thread(status + "-" + state, state, { nightShiftId: status }));
    }
  }
  store.saveNightShift(shift("busy"));
  store.saveThread(thread("child", "merged", { nightShiftId: "busy" }));
  store.saveNightShift(shift("open", "paused", { items: [item("attempt")] }));
  store.saveThread(thread("attempt"));
  store.saveNightShift(shift("linked", "merged", { items: [item("planning")] }));
  store.saveNightShift(shift("parent"));
  store.saveThread(thread("active", "merged", { nightShiftId: "parent" }));
  store.saveThread(thread("orphan", "merged", { nightShiftId: "missing" }));
  t.mock.method(nightShift, "isActive", (id: string) => id === "busy");
  t.mock.method(orchestrator, "isActive", (id: string) => id === "active");
  const request = await listen();
  const before = [store.listThreads(), store.listNightShifts()];
  assert.deepEqual(await request(prune, { includeFailedThreads: true }), { dryRun: false, removedThreadIds: [],
    removedNightShiftIds: [], skippedCount: before[0].length + before[1].length });
  assert.deepEqual([store.listThreads(), store.listNightShifts()], before);
  await request("/api/night-shifts/parent?deleteChildren=1");
  assert.ok(store.getThread("active"));
});

test("a cancellation in flight blocks both bulk actions and protects its queue", async t => {
  const { store, decisionBridge, orchestrator } = fixture(t);
  store.saveNightShift(shift("s"));
  store.saveThread(thread("a", "ready_to_merge", { nightShiftId: "s", workspaceMode: "worktree" }));
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  t.mock.method(decisionBridge, "resolveThreadCard", async () => { entered.resolve(); await finish.promise; });
  const pending = orchestrator.cancelThread("a");
  await entered.promise;
  try {
    assert.deepEqual(await orchestrator.syncExternalMerges(), { syncedIds: [], skippedIds: [], errors: [] });
    store.updateThread("a", { status: "failed" });
    assert.deepEqual(await orchestrator.pruneStaleSessions({ includeFailedThreads: true }),
      { dryRun: false, removedThreadIds: [], removedNightShiftIds: [], skippedCount: 2 });
  } finally {
    finish.resolve();
    await pending;
  }
});

test("prune rechecks changes made while cleaning the previous thread and honors the independent queue switch", async t => {
  const { store, orchestrator, runner } = fixture(t);
  store.saveNightShift(shift("s"));
  store.saveThread(thread("first"));
  store.saveThread(thread("next", "merged", { nightShiftId: "s" }));
  t.mock.method(runner, "cleanupThread", async () => { store.updateThread("next", { status: "reviewing" }); });
  assert.deepEqual(await orchestrator.pruneStaleSessions(), {
    dryRun: false, removedThreadIds: ["first"], removedNightShiftIds: [], skippedCount: 2,
  });
  assert.ok(store.getNightShift("s"));
  store.saveThread(thread("next", "merged", { nightShiftId: "s", nightShiftItemId: "one" }));
  assert.deepEqual(await orchestrator.pruneStaleSessions({ includeMergedThreads: false }), {
    dryRun: false, removedThreadIds: [], removedNightShiftIds: ["s"], skippedCount: 1,
  });
  assert.deepEqual(store.getThread("next"), thread("next"));
});

test("large previews scan summaries once without per-child queue lookups", async t => {
  const { file } = fixture(t);
  const count = 10_000;
  const nightShifts = Array.from({ length: count }, (_, i) => shift(String(i), "merged", { items: [item(String(i))] }));
  const threads = nightShifts.map((s, i) => thread(s.id, i % 2 ? "merged" : "ready_to_merge", { nightShiftId: s.id }));
  writeFileSync(file, JSON.stringify({ threads, nightShifts }));
  const store = new RemioStore(file);
  const runner: StageRunner = { async runStage() { throw new Error("Unexpected dispatch"); }, async cleanupThread() {} };
  const orchestrator = new RemioOrchestrator({ store, runner });
  const summaries = t.mock.method(store, "threadSummaries");
  const shifts = t.mock.method(store, "nightShiftSummaries");
  const lookups = t.mock.method(store, "getNightShift");
  const start = performance.now();
  const preview = await orchestrator.pruneStaleSessions({ dryRun: true });
  t.diagnostic("20,000 records in " + (performance.now() - start).toFixed(1) + " ms");
  assert.equal(preview.removedThreadIds.length, count / 2);
  assert.deepEqual(preview.removedNightShiftIds, preview.removedThreadIds);
  assert.equal(preview.skippedCount, count);
  assert.deepEqual([summaries.mock.callCount(), shifts.mock.callCount(), lookups.mock.callCount()], [1, 1, 0]);
});
