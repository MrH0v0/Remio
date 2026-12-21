import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { NightShiftController } from "../src/night-shift.ts";
import { RemioOrchestrator } from "../src/orchestrator.ts";
import type { StageRunRequest } from "../src/orchestrator.ts";
import { RemioStore } from "../src/store.ts";
import { git, initProjectDir } from "../src/worktree.ts";

function fixture(t: TestContext, onExecute?: (item: string, signal: AbortSignal) => Promise<void>) {
  const root = mkdtempSync(path.join(tmpdir(), "remio-shift-audit-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const projectPath = path.join(root, "repo");
  initProjectDir(projectPath, true);
  function connect() {
    const store = new RemioStore(path.join(root, "state.json"));
    const runner = {
      async runStage(req: StageRunRequest, signal: AbortSignal = new AbortController().signal) {
        const item = store.getThread(req.threadId)!.nightShiftItemId!;
        const file = item + ".txt";
        if (req.stage === "plan") return { outputText: JSON.stringify({
          summary: item, goals: [item], targetFiles: [file], workerAgent: "codex-sol", nonGoals: [],
          doneChecks: ["file exists"], verifyCommand: `node -e "require('fs').accessSync('${file}')"`,
        }) };
        if (req.stage === "execute") {
          await onExecute?.(item, signal);
          signal.throwIfAborted();
          writeFileSync(path.join(req.workdir, file), item + "\n");
          return { outputText: "done" };
        }
        const result = req.stage === "review"
          ? { passed: true, humanSummary: item, findings: [],
              doneCheckResults: [{ index: 0, check: "file exists", passed: true, evidence: file }] }
          : { action: "proceed_verify", reason: "ok" };
        return { outputText: JSON.stringify(result) };
      },
      async cleanupThread() {},
    };
    const orchestrator = new RemioOrchestrator({ store, runner });
    const queue = new NightShiftController({ store, orchestrator, runner });
    return { store, queue, orchestrator };
  }
  return { root, projectPath, connect, ...connect() };
}

test("restart reconciles the original integration merge even after HEAD moves, then releases its dependent", async t => {
  const fx = fixture(t);
  const created = await fx.queue.createNightShift({ projectPath: fx.projectPath, goal: "recover", items: [{ id: "a", prompt: "write a" }] });
  const done = await fx.queue.waitForIdle(created.id);
  const item = done.items[0];
  assert.equal(item.status, "completed", item.error ?? "");
  const merge = git(done.integrationWorkdir, "rev-parse", "HEAD").trim();
  git(done.integrationWorkdir, "commit", "--allow-empty", "-m", "later unrelated change");
  const tip = git(done.integrationWorkdir, "rev-parse", "HEAD").trim();
  const interrupted = { ...item, status: "running" as const, commitHash: null, finishedAt: null, summary: null };
  fx.store.updateNightShift(done.id, { status: "running", items: [interrupted] });
  const { queue, store, orchestrator } = fx.connect();
  const create = t.mock.method(orchestrator, "createThread");
  queue.recoverOnStartup();
  assert.equal(store.getNightShift(done.id)!.items[0].threadId, item.threadId);
  await queue.startNightShift(done.id);
  const recovered = await queue.waitForIdle(done.id);
  assert.equal(recovered.items[0].status, "completed");
  assert.equal(recovered.items[0].commitHash, merge);
  assert.equal(create.mock.callCount(), 0);
  assert.equal(git(done.integrationWorkdir, "rev-parse", "HEAD").trim(), tip);

  // Retry after an interrupted parent had already marked downstream work skipped.
  store.updateNightShift(done.id, { status: "paused", items: [
    { ...interrupted, status: "failed" },
    { ...created.items[0], id: "b", prompt: "write b", status: "skipped", dependsOn: ["a"], threadId: null },
  ] });
  await queue.retryNightShiftItem(done.id, item.id, { reuseThread: false });
  const retried = await queue.waitForIdle(done.id);
  assert.deepEqual(retried.items.map(i => i.status), ["completed", "completed"]);
  assert.equal(retried.items[0].commitHash, merge);
  assert.deepEqual(create.mock.calls.map(call => call.arguments[0].nightShiftItemId), ["b"]);

  // The record still names the correct target, but its original merge no longer belongs to target history.
  git(done.integrationWorkdir, "reset", "--hard", merge + "^1");
  store.updateNightShift(done.id, { status: "running", items: [interrupted] });
  queue.recoverOnStartup();
  for (const resume of [() => queue.startNightShift(done.id), () => queue.retryNightShiftItem(done.id, item.id, { reuseThread: false })]) {
    await resume();
    const paused = await queue.waitForIdle(done.id);
    assert.equal(paused.status, "paused");
    assert.match(paused.pauseReason!, /复查/);
    assert.match(paused.items[0].error!, /集成分支/);
    assert.equal(paused.items[0].threadId, item.threadId);
    assert.equal(paused.items[0].status, "pending");
    assert.equal(paused.items[0].commitHash, null);
    assert.equal(create.mock.callCount(), 1);
  }
});

test("deadline reports pending work while all slots are occupied, then allows completion and manual pause", async t => {
  const release = Promise.withResolvers<void>();
  const allExecuting = Promise.withResolvers<void>();
  const entered = new Set<string>();
  const fx = fixture(t, async (item, signal) => {
    entered.add(item);
    if (entered.size === 4) allExecuting.resolve();
    if (item === "a") await release.promise;
    else await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
  });
  const created = await fx.queue.createNightShift({ projectPath: fx.projectPath, goal: "deadline", maxConcurrency: 4,
    maxHours: 1, autoStart: false,
    items: ["a", "b", "c", "d", "e", "f"].map(id => ({ id, prompt: id, touchedAreas: [id] })) });
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  await fx.queue.startNightShift(created.id);
  await allExecuting.promise;
  t.mock.timers.tick(3600_000);
  await tick();
  const expired = fx.store.getNightShift(created.id)!;
  assert.match(expired.pauseReason ?? "", /时间上限/);
  assert.deepEqual(expired.items.map(item => item.status), ["running", "running", "running", "running", "pending", "pending"]);
  assert.match(readFileSync(expired.reportPath!, "utf8"), /待跑 2 项/);
  // Restore real timers before running the child's verifier.
  t.mock.timers.reset();
  const accounted = Promise.withResolvers<void>();
  const unsubscribe = fx.store.subscribe(event => {
    if (event.type === "nightshift.updated" && event.nightShift.items[0].status === "completed") accounted.resolve();
  });
  t.after(unsubscribe);
  release.resolve();
  await accounted.promise;
  const paused = await fx.queue.pauseNightShift(created.id);
  assert.equal(paused.status, "paused");
  assert.match(paused.pauseReason!, /手动暂停/);
  assert.deepEqual(paused.items.map(i => i.status), ["completed", "pending", "pending", "pending", "pending", "pending"]);
  assert.deepEqual([...entered].sort(), ["a", "b", "c", "d"]);
});

test("morning report counts a large worktree in one numstat diff and preserves the real index", async t => {
  const fx = fixture(t);
  const oldName = "旧 文件.txt";
  writeFileSync(path.join(fx.projectPath, oldName), "keep\n");
  writeFileSync(path.join(fx.projectPath, "edit.txt"), "old\n");
  git(fx.projectPath, "add", ".");
  git(fx.projectPath, "commit", "-m", "base files");
  const shift = await fx.queue.createNightShift({ projectPath: fx.projectPath, goal: "stats", autoStart: false, items: [{ prompt: "report" }] });
  const cwd = shift.integrationWorkdir;
  git(cwd, "mv", oldName, "新 文件.txt");
  writeFileSync(path.join(cwd, "edit.txt"), "changed\nextra\n");
  const bulk = path.join(cwd, "bulk");
  mkdirSync(bulk);
  for (let i = 0; i < 500; i++) writeFileSync(path.join(bulk, i + ".txt"), i + "\n");
  git(cwd, "add", "bulk");
  writeFileSync(path.join(cwd, "未跟踪 文本.txt"), "one\ntwo");
  writeFileSync(path.join(cwd, "binary.bin"), Buffer.from([0, 255, 10]));
  for (const hidden of [".remio", ".remio-worktrees"]) {
    mkdirSync(path.join(cwd, hidden), { recursive: true });
    writeFileSync(path.join(cwd, hidden, "ignore"), "ignore\n");
  }
  const before = git(cwd, "ls-files", "--stage");
  fx.store.updateNightShift(shift.id, { status: "running" });
  const trace = path.join(fx.root, "git-trace.json");
  const oldTrace = process.env.GIT_TRACE2_EVENT;
  try {
    process.env.GIT_TRACE2_EVENT = trace;
    await fx.queue.pauseNightShift(shift.id);
  } finally {
    if (oldTrace === undefined) delete process.env.GIT_TRACE2_EVENT;
    else process.env.GIT_TRACE2_EVENT = oldTrace;
  }
  assert.match(fx.store.getNightShift(shift.id)!.morningSummary!, /累计改动 504 个文件（\+504 \/ -1）/);
  assert.equal(git(cwd, "ls-files", "--stage"), before);
  const diffs = readFileSync(trace, "utf8").trim().split(/\r?\n/).map(line => JSON.parse(line))
    .filter(event => event.event === "start" && event.argv.includes("diff"));
  assert.equal(diffs.length, 1);
  assert.ok(diffs[0].argv.includes("--numstat") && diffs[0].argv.includes("-z"));
});
