import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { AutoloopClient } from "../src/autoloop-client.ts";
import { NativeDecisionBridge } from "../src/decision-bridge.ts";
import { NightShiftController } from "../src/night-shift.ts";
import { AutoloopStageRunner, RemioOrchestrator } from "../src/orchestrator.ts";
import type { StageRunner } from "../src/orchestrator.ts";
import { createRemioServer } from "../src/server.ts";
import type { RemioServerDependencies } from "../src/server.ts";
import { RemioStore } from "../src/store.ts";
import type { ActiveStageRun, Mandate, ThreadRecord } from "../src/types.ts";
import { createThreadWorktree, discardThreadWorktree, git, initProjectDir } from "../src/worktree.ts";

const mandate: Mandate = { summary: "test change", goals: [], nonGoals: [], targetFiles: [], doneChecks: [],
  workerAgent: "codex-sol", verifyCommand: 'node -e "process.exit(0)"' };
const review = JSON.stringify({ passed: true, findings: [], humanSummary: "reviewed" });

function fixture(t: TestContext) {
  const dir = mkdtempSync(path.join(tmpdir(), "remio 续接 "));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 }));
  const file = path.join(dir, "state.json");
  const store = new RemioStore(file);
  const client = new AutoloopClient({ url: "http://127.0.0.1", sourceName: "test", sourceKey: "test-source", ownerKey: "test-owner" });
  const thread: ThreadRecord = { id: "a", projectId: "p", title: "a", prompt: "a", workdir: dir,
    workspaceMode: "local", executionMode: "auto", modelPreference: "auto", status: "executing", branchName: null,
    baseBranch: null, activeAgent: "codex-sol", autoloopRuleName: null, pendingCardId: null, mandate, carbonNotes: null,
    rounds: 1, maxRounds: 2, lastSnapshot: null, lastReview: null, proofArtifacts: [], timeline: [], createdAt: "", updatedAt: "", error: null };
  const run: ActiveStageRun = { stage: "execute", round: 1, agent: "codex-sol", eventId: 14,
    ruleName: "remio:a:codex-sol", outputFilePath: path.join(dir, "output.txt"), startedAt: new Date().toISOString() };
  return { dir, file, store, client, thread, run };
}

async function serverFor(t: TestContext, deps: RemioServerDependencies) {
  const server = createRemioServer(deps);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  return async (route: string, body: object) => {
    const res = await fetch(base + route, { method: "POST", headers: { "Content-Type": "application/json", Connection: "close" }, body: JSON.stringify(body) });
    const data = await res.json();
    assert.equal(res.status, 200, JSON.stringify(data));
    return data;
  };
}

test("fresh dispatch persists its event before polling and cancellation clears both live fields", async t => {
  const { store, file, client, dir } = fixture(t);
  const rulesPath = path.join(dir, "rules.json");
  writeFileSync(rulesPath, JSON.stringify({ agents: { "gemini-neon": {} }, rules: [] }));
  const runner = new AutoloopStageRunner({ client, pollIntervalMs: 5, syncOptions: { rulesPath } });
  const emit = t.mock.method(client, "emitEvent", async () => ({ event: 19, seq: 300 }));
  t.mock.method(client, "getState", async () => ({ seq: 305 }));
  t.mock.method(client, "streamFacts", async function* () {});
  const polling = Promise.withResolvers<void>();
  t.mock.method(client, "getEventOutcome", async () => {
    polling.resolve();
    return { runs: [{ run: 41, state: "claimed" }] };
  });
  const cancel = t.mock.method(client, "cancelRun", async () => ({}));
  const states: string[] = [];
  store.subscribe(event => {
    if (event.type === "thread.updated" && event.thread.hubStatus) states.push(event.thread.hubStatus.state);
  });
  const orchestrator = new RemioOrchestrator({ store, runner });
  const thread = await orchestrator.createThread({ projectPath: dir, prompt: "plan", workspaceMode: "local" });
  await Promise.race([polling.promise, orchestrator.waitForIdle(thread.id).then(done => assert.fail(done.error ?? "no poll"))]);
  const active = new RemioStore(file).getThread(thread.id)!.activeStageRun!;
  assert.equal(active.eventId, 19);
  assert.equal(active.ruleName, "remio:" + thread.id + ":gemini-neon");
  assert.equal(active.stage, "plan");
  const stopped = await orchestrator.cancelThread(thread.id);
  assert.deepEqual(states.slice(0, 2), ["queued", "claimed"]);
  assert.equal(emit.mock.callCount(), 1);
  assert.equal(cancel.mock.calls[0].arguments[0], 41);
  assert.equal(stopped.activeStageRun, null);
  assert.equal(stopped.hubStatus, null);
});

test("startup attaches to a live event, persists hub retries and claims, then verifies its worker result", async t => {
  const { dir, file, store, client, thread, run } = fixture(t);
  store.saveThread({ ...thread, activeStageRun: run });
  const runner = new AutoloopStageRunner({ client, pollIntervalMs: 5, retryBaseDelayMs: 1, syncOptions: { rulesPath: path.join(dir, "rules.json") } });
  const states: string[] = [];
  store.subscribe(event => { if (event.type === "thread.updated" && event.thread.hubStatus) states.push(event.thread.hubStatus.state); });
  const claimed = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const emits = t.mock.method(client, "emitEvent", () => { throw new Error("duplicate event"); });
  t.mock.method(client, "getState", async () => ({ seq: 812, agents: [], runs: [], cards: [] }));
  const stream = t.mock.method(client, "streamFacts", async function* () {});
  let polls = 0;
  t.mock.method(client, "getEventOutcome", async (id: number) => {
    assert.equal(id, 14);
    polls++;
    if (polls === 1) throw new TypeError("fetch failed");
    if (polls === 2) return { runs: [] };
    if (polls === 3) return { runs: [{ run: 27, state: "queued", attempts: 2, error: "temporarily busy" }] };
    if (polls === 4) return { runs: [{ run: 27, state: "claimed", attempts: 2 }] };
    claimed.resolve();
    await finish.promise;
    return { runs: [{ run: 27, state: "done", summary: "worker result" }] };
  });
  const stages: string[] = [];
  t.mock.method(runner, "runStage", async (req: { stage: string }) => { stages.push(req.stage); return { outputText: review }; });
  const prune = t.mock.method(runner, "pruneOrphanRules", () => {});
  const orchestrator = new RemioOrchestrator({ store, runner });
  orchestrator.recoverOnStartup();
  await claimed.promise;
  const disk = new RemioStore(file).getThread("a")!;
  assert.equal(disk.activeStageRun?.eventId, 14);
  assert.equal(disk.activeStageRun?.runId, 27);
  assert.equal(disk.hubStatus?.state, "claimed");
  assert.equal(disk.hubStatus.retryCount, 2);
  assert.deepEqual(states, ["retrying", "queued", "retrying", "claimed"]);
  assert.deepEqual(prune.mock.calls[0].arguments[0], new Set(["a"]));
  assert.equal(stream.mock.calls[0].arguments[0], 812);
  orchestrator.recoverOnStartup();
  finish.resolve();
  const done = await orchestrator.waitForIdle("a");
  assert.equal(emits.mock.callCount(), 0);
  assert.deepEqual(stages, ["review"]);
  assert.equal(done.status, "ready_to_merge", done.error ?? "");
  assert.equal(done.activeStageRun, null);
  assert.equal(done.hubStatus, null);
  assert.ok(done.timeline.some(event => event.title === "服务重启后已自动续接中台任务"));
  assert.equal(done.lastSnapshot?.workerOutputTail, "worker result");
});

test("reattach consumes an already completed plan file, and hub failures become restart interruptions", async t => {
  const { store, thread, run, client } = fixture(t);
  const plan = { ...run, stage: "plan" as const, agent: "gemini-neon" as const };
  writeFileSync(plan.outputFilePath, JSON.stringify(mandate));
  store.saveThread({ ...thread, status: "planning", executionMode: "approve-plan", mandate: null, activeStageRun: plan });
  for (const [index, status] of ["failed", "cancelled", "offline"].entries()) {
    store.saveThread({ ...thread, id: status, activeStageRun: { ...run, eventId: index + 31 } });
  }
  const cleaned: string[] = [];
  const runner = new AutoloopStageRunner({ client, transientRetries: 0 });
  t.mock.method(client, "getState", async () => ({ seq: 71 }));
  t.mock.method(client, "streamFacts", async function* () {});
  t.mock.method(client, "getEventOutcome", async (id: number) => {
    if (id === 33) throw new TypeError("fetch failed");
    return { runs: [{ run: id, state: id === 14 ? "done" : id === 31 ? "failed" : "cancelled" }] };
  });
  t.mock.method(runner, "pruneOrphanRules", () => {});
  t.mock.method(runner, "cleanupThread", async (id: string) => { cleaned.push(id); });
  const orchestrator = new RemioOrchestrator({ store, runner });
  orchestrator.recoverOnStartup();
  const done = await orchestrator.waitForIdle(thread.id);
  assert.equal(done.status, "awaiting_approval");
  assert.deepEqual(done.mandate, mandate);
  for (const id of ["failed", "cancelled", "offline"]) {
    const failed = await orchestrator.waitForIdle(id);
    assert.equal(failed.status, "failed");
    assert.equal(failed.interruptedStage, "executing");
    assert.match(failed.error!, /服务重启/);
    assert.equal(failed.activeStageRun, null);
    assert.equal(failed.hubStatus, null);
  }
  assert.deepEqual(cleaned.sort(), ["cancelled", "failed", "offline"]);
});

test("resume API verifies directly, cleans only orphan notices, and prune is project scoped and skips active threads", async t => {
  const { store, client, thread } = fixture(t);
  const stages: string[] = [];
  const runner: StageRunner = { async runStage(req) { stages.push(req.stage); return { outputText: review }; }, async cleanupThread() {} };
  const cards = [
    { id: 1, state: "open", kind: "notice", rule: "remio:a:codex-sol" },
    { id: 2, state: "open", kind: "ask", rule: "remio:a:gemini-neon" },
    { id: 3, state: "open", kind: "notice", rule: "remio:ab:gemini-neon" },
    { id: 4, state: "done", kind: "notice", rule: "remio:a:codex-sol" },
    { id: 5, state: "open", kind: "notice", rule: "remio:a:plan" },
  ];
  t.mock.method(client, "getState", async () => ({ cards }));
  const resolved: number[] = [];
  t.mock.method(client, "resolveCard", async (id: number) => { resolved.push(id); return { changed: true }; });
  const bridge = new NativeDecisionBridge({ store, client });
  t.mock.method(bridge, "notifyThreadOutcome", async () => null);
  const orchestrator = new RemioOrchestrator({ store, runner, decisionBridge: bridge });
  store.saveThread({ ...thread, status: "failed", pendingCardId: 5 });
  const post = await serverFor(t, { store, orchestrator });
  await post("/api/threads/a/resume", { targetStage: "verifying" });
  assert.equal((await orchestrator.waitForIdle("a")).status, "ready_to_merge");
  assert.deepEqual(stages, ["review"]);
  assert.deepEqual(resolved, [1]);
  store.saveThread({ ...thread, id: "remove", status: "failed" });
  store.saveThread({ ...thread, id: "other", projectId: "other", status: "failed" });
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  t.mock.method(runner, "runStage", async () => { started.resolve(); await finish.promise; return { outputText: review }; });
  store.saveThread({ ...thread, id: "live", status: "failed" });
  await orchestrator.resumeThread("live", { targetStage: "verifying" });
  await started.promise;
  // A failure can already be visible while the pipeline is finishing its notification.
  store.updateThread("live", { status: "failed" });
  assert.deepEqual(await post("/api/threads/prune-failed", { projectId: "p" }), { removedCount: 1, removedIds: ["remove"] });
  assert.ok(store.getThread("other"));
  assert.ok(store.getThread("live"));
  assert.ok(store.getThread("a"));
  finish.resolve();
  await orchestrator.waitForIdle("live");
});

function selfRepo(t: TestContext) {
  const { dir, store, thread } = fixture(t);
  const root = path.join(dir, "Remio 项目");
  initProjectDir(root, true);
  mkdirSync(path.join(root, "apps/web/src"), { recursive: true });
  mkdirSync(path.join(root, "apps/server/src"), { recursive: true });
  writeFileSync(path.join(root, "package.json"), '{"name":"remio"}');
  for (const part of ["web", "server"]) writeFileSync(path.join(root, "apps", part, "src/base.txt"), "base");
  git(root, "add", ".");
  git(root, "commit", "-m", "base");
  return { root, store, thread };
}

test("daemon installer previews the hidden launcher, port and log destination", { skip: process.platform !== "win32" }, () => {
  const output = execFileSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File",
    "scripts/install-remio-daemon.ps1", "-DryRun", "-Port", "43381"], { encoding: "utf8", windowsHide: true });
  assert.match(output, /RemioServer.*127\.0\.0\.1:43381/);
  assert.match(output, /Working directory: .+/);
  assert.match(output, /wscript\.exe \/\/B \/\/Nologo \/\/E:JScript "[^"]+remio-daemon-runner\.js" "[^"]+node\.exe" "[^"]+remio-daemon-entry\.mjs" --port 43381/i);
  assert.match(output, /Log: [^\r\n]+\\\.remio\\logs\\remio-server\.log/);
});

test("deleting a night shift removes attempts and worktrees and detaches merged history", async t => {
  const { root, store, thread } = selfRepo(t);
  const runner: StageRunner = { async runStage() { throw new Error("unexpected dispatch"); }, async cleanupThread() {} };
  const orchestrator = new RemioOrchestrator({ store, runner });
  const controller = new NightShiftController({ store, runner, orchestrator });
  const shift = await controller.createNightShift({ projectPath: root, goal: "cleanup", autoStart: false, items: [{ id: "one", prompt: "work" }] });
  const child = { ...thread, projectId: shift.projectId, nightShiftId: shift.id, nightShiftItemId: "one" };
  const worktrees = ["failed", "discarded"].map(status => createThreadWorktree(root, status));
  for (const [i, status] of (["failed", "discarded"] as const).entries()) {
    const { worktreePath, branchName, baseBranch } = worktrees[i];
    store.saveThread({ ...child, id: status, status, workdir: worktreePath, workspaceMode: "worktree", branchName, baseBranch });
  }
  store.saveThread({ ...child, id: "success", status: "merged" });
  store.updateNightShift(shift.id, { items: [{ ...shift.items[0], threadId: "success" }] });
  store.saveThread({ ...child, id: "unrelated", status: "failed", nightShiftId: "other" });
  await controller.deleteNightShift(shift.id);
  assert.equal(store.getNightShift(shift.id), undefined);
  for (const tree of worktrees) {
    assert.equal(existsSync(tree.worktreePath), false);
    assert.equal(git(root, "branch", "--list", tree.branchName).trim(), "");
  }
  assert.deepEqual(store.listThreads().map(t => t.id).sort(), ["success", "unrelated"]);
  const saved = store.getThread("success")!;
  assert.equal(saved.status, "merged");
  assert.equal(saved.nightShiftId, undefined);
  assert.equal(saved.nightShiftItemId, undefined);
  assert.equal(store.getThread("unrelated")?.nightShiftId, "other");
});

test("a failed self-build preserves the thread merge and records a backend restart notice", async t => {
  const { root, store } = selfRepo(t);
  const runner: StageRunner = { async runStage(req) {
    if (req.stage === "plan") return { outputText: JSON.stringify(mandate) };
    if (req.stage === "review") return { outputText: review };
    for (const part of ["web", "server"]) writeFileSync(path.join(req.workdir, "apps", part, "src/base.txt"), "changed");
    return { outputText: "changed" };
  }, async cleanupThread() {} };
  const builds: string[] = [];
  const orchestrator = new RemioOrchestrator({ store, runner, async buildWeb(dir) { builds.push(dir); throw new Error("build failed"); } });
  const { id } = await orchestrator.createThread({ projectPath: root, prompt: "update Remio", executionMode: "auto" });
  assert.equal((await orchestrator.waitForIdle(id)).status, "ready_to_merge");
  const result = await orchestrator.mergeThread(id);
  assert.equal(result.merge.merged, true);
  assert.equal(result.thread.status, "merged");
  assert.equal(result.postMergeNotice?.webBuildError, "build failed");
  assert.equal(result.postMergeNotice.serverRestartRequired, true);
  assert.deepEqual(result.thread.timeline.at(-1)?.postMergeNotice, result.postMergeNotice);
  assert.equal(readFileSync(path.join(root, "apps/web/src/base.txt"), "utf8"), "changed");
  assert.deepEqual(builds, [root]);
});

test("night retry thaws the DAG, verifies the original tree against an advanced integration base, and builds only on final merge", async t => {
  const { root, store } = selfRepo(t);
  const builds: string[] = [];
  const buildWeb = async (dir: string) => { builds.push(dir); };
  let failedOnce = false;
  const runner: StageRunner = { async runStage(req) {
    if (req.stage === "plan") return { outputText: JSON.stringify({ ...mandate,
      verifyCommand: 'node -e "require(\'node:fs\').appendFileSync(\'.remio/verifications\', \'v\')"' }) };
    if (req.stage === "review") return { outputText: review };
    const itemId = store.getThread(req.threadId)!.nightShiftItemId!;
    writeFileSync(path.join(req.workdir, "apps", itemId === "other" ? "server" : "web", "src", itemId), "work");
    if (itemId === "up") {
      assert.equal(failedOnce, false, "the retry must start at verification");
      failedOnce = true;
      throw new Error("interrupted after writing");
    }
    return { outputText: "work" };
  }, async cleanupThread() {} };
  const orchestrator = new RemioOrchestrator({ runner, store, buildWeb });
  const nightShift = new NightShiftController({ runner, store, orchestrator, buildWeb });
  const shift = await nightShift.createNightShift({ projectPath: root, goal: "dependency retry", maxConcurrency: 1, autoStart: true,
    items: [{ id: "up", prompt: "up" }, { id: "mid", dependsOn: ["up"], prompt: "mid" },
      { id: "tail", dependsOn: ["mid"], prompt: "tail" }, { id: "other", prompt: "other" },
      { id: "unrelated", dependsOn: ["missing"], prompt: "unrelated" }] });
  const first = await nightShift.waitForIdle(shift.id);
  assert.deepEqual(first.items.map(i => i.status), ["failed", "skipped", "skipped", "completed", "skipped"]);
  const id = first.items[0].threadId!;
  const post = await serverFor(t, { store, orchestrator, nightShift });
  await post("/api/night-shifts/" + shift.id + "/items/up/retry", { targetStage: "verifying" });
  const second = await nightShift.waitForIdle(shift.id);
  assert.deepEqual(second.items.map(i => i.status), ["completed", "completed", "completed", "completed", "skipped"]);
  assert.equal(second.items[0].threadId, id);
  assert.equal(readFileSync(path.join(root, ".remio/threads", id, "verifications"), "utf8"), "vv");
  assert.deepEqual(builds, []);
  const merged = await nightShift.mergeNightShift(shift.id);
  assert.equal(merged.merge.merged, true);
  assert.equal(merged.postMergeNotice?.webRebuilt, true);
  assert.equal(merged.postMergeNotice.serverRestartRequired, true);
  assert.deepEqual(merged.nightShift.postMergeNotice, merged.postMergeNotice);
  assert.ok(existsSync(path.join(root, "apps/web/src/tail")));
  assert.deepEqual(builds, [root]);
});

test("night retry creates fresh children when reuse is disabled or the original tree has gone", async t => {
  const { root, store } = selfRepo(t);
  let failing = true;
  const runner: StageRunner = { async runStage(req) {
    if (req.stage === "plan") return { outputText: JSON.stringify(mandate) };
    if (req.stage === "review") return { outputText: review };
    if (failing) throw new Error("interrupted");
    writeFileSync(path.join(req.workdir, req.threadId + ".txt"), "ok");
    return { outputText: "ok" };
  }, async cleanupThread() {} };
  const orchestrator = new RemioOrchestrator({ store, runner });
  const nightShift = new NightShiftController({ store, runner, orchestrator });
  const { id } = await nightShift.createNightShift({ projectPath: root, goal: "fresh retries", autoStart: true, maxConsecutiveFailures: 5,
    items: [{ id: "fresh", prompt: "fresh" }, { id: "missing", prompt: "missing" }] });
  const failed = await nightShift.waitForIdle(id);
  const [fresh, missing] = failed.items;
  assert.deepEqual(failed.items.map(item => item.status), ["failed", "failed"]);
  const lost = store.getThread(missing.threadId!)!;
  discardThreadWorktree(root, lost.workdir, lost.branchName!);
  failing = false;
  await nightShift.retryNightShiftItem(id, fresh.id, { reuseThread: false });
  await nightShift.waitForIdle(id);
  await nightShift.retryNightShiftItem(id, missing.id);
  const done = await nightShift.waitForIdle(id);
  assert.deepEqual(done.items.map(item => item.status), ["completed", "completed"]);
  assert.notEqual(done.items[0].threadId, fresh.threadId);
  assert.notEqual(done.items[1].threadId, missing.threadId);
  assert.equal(store.getThread(fresh.threadId!)?.status, "failed");
});
