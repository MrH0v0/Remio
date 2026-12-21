import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs, { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { AutoloopClient } from "../src/autoloop-client.ts";
import { AutoloopStageRunner, RemioOrchestrator, validateReviewResult } from "../src/orchestrator.ts";
import type { StageRunner, StageRunRequest } from "../src/orchestrator.ts";
import { createRemioServer } from "../src/server.ts";
import { RemioStore } from "../src/store.ts";
import type { ActiveStageRun, Mandate, ReviewResult } from "../src/types.ts";
import { git, initProjectDir } from "../src/worktree.ts";

function temp(t: TestContext) {
  const root = mkdtempSync(path.join(tmpdir(), "remio 验收 "));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return root;
}

function plan(verifyCommand = "node verify.cjs"): Mandate {
  return { summary: "输出报告", goals: [], nonGoals: [], targetFiles: ["report.txt"], workerAgent: "codex-sol",
    doneChecks: ["文件存在", "报告正确"], verifyCommand };
}

function review(): ReviewResult {
  return { passed: true, findings: [], humanSummary: "核对完成", doneCheckResults: [
    { index: 0, check: "文件存在", passed: true, evidence: "report.txt" },
    { index: 1, check: "报告正确", passed: true, evidence: "验收输出" },
  ] };
}

function fixture(t: TestContext, options: { script?: string; worktree?: boolean; verifyCommand?: string; timeoutMs?: number; mandate?: Mandate;
  onReview?: (req: StageRunRequest) => ReviewResult } = {}) {
  const root = temp(t);
  const projectPath = path.join(root, "测试 项目");
  mkdirSync(projectPath);
  writeFileSync(path.join(projectPath, "verify.cjs"), options.script ?? "console.log('checked')");
  if (options.worktree) {
    initProjectDir(projectPath, true);
    git(projectPath, "add", "verify.cjs");
    git(projectPath, "commit", "-m", "base");
  }
  const storePath = path.join(root, "state.json");
  const store = new RemioStore(storePath);
  const calls: StageRunRequest[] = [];
  const runner: StageRunner = {
    async runStage(req) {
      calls.push(req);
      switch (req.stage) {
        case "plan": return { outputText: JSON.stringify(options.mandate ?? plan(options.verifyCommand)) };
        case "execute":
          writeFileSync(path.join(req.workdir, "report.txt"), "good");
          return { outputText: "已生成报告".repeat(16000) };
        case "review": return { outputText: JSON.stringify(options.onReview ? options.onReview(req) : review()) };
        default: throw new Error("Unexpected stage " + req.stage);
      }
    },
    async cleanupThread() {},
  };
  const orchestrator = new RemioOrchestrator({ store, runner, defaultMaxRounds: 1, verifyTimeoutMs: options.timeoutMs });
  const start = () => orchestrator.createThread({ projectPath, prompt: "输出报告", executionMode: "auto" });
  return { projectPath, store, storePath, runner, calls, orchestrator, start };
}

async function waitForFile(file: string) {
  const deadline = Date.now() + 20_000;
  while (!existsSync(file)) {
    if (Date.now() >= deadline) assert.fail("验收未发出启动信号：" + file);
    await delay(25);
  }
}

test("F01 health and another thread respond before a blocking verification is released", async t => {
  const f = fixture(t, { script: `
    const fs = require('node:fs');
    fs.writeFileSync('.remio/started', process.env.REMIO_THREAD_ID);
    const end = Date.now() + 25000;
    while (!fs.existsSync('.remio/release')) {
      if (Date.now() >= end) process.exit(9);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
    console.log('released');
  ` });
  const other = await f.orchestrator.createThread({ projectPath: path.join(f.projectPath, "other"), prompt: "另一线程", createDirIfMissing: true });
  await f.orchestrator.waitForIdle(other.id);
  const server = createRemioServer({ store: f.store, orchestrator: f.orchestrator });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const thread = await f.start();
  try {
    await waitForFile(path.join(thread.workdir, ".remio/started"));
    const [health, otherThread] = await Promise.all(["/api/health", "/api/threads/" + other.id].map(async route => {
      const res = await fetch(address + route, { signal: AbortSignal.timeout(5000) });
      assert.equal(res.status, 200);
      return res.json();
    }));
    assert.equal(health.ok, true);
    assert.equal(otherThread.thread.status, "awaiting_approval");
    assert.equal(f.store.getThread(thread.id)?.status, "verifying");
    assert.equal(f.calls.filter(call => call.stage === "review").length, 0);
  } finally {
    writeFileSync(path.join(thread.workdir, ".remio/release"), "");
    await f.orchestrator.waitForIdle(thread.id);
  }
  const done = f.store.getThread(thread.id)!;
  assert.equal(done.status, "ready_to_merge", done.error ?? undefined);
  assert.equal(done.lastSnapshot?.verifyExitCode, 0);
  assert.equal(done.lastSnapshot.verifyOutputTail, "released");
});

for (const code of [7, 124]) {
  test("F01 records verification exit " + code + " without review", async t => {
    const f = fixture(t, code === 7 ? { script: "console.error('rejected');process.exit(7)" }
      : { verifyCommand: process.platform === "win32" ? "Start-Sleep -Seconds 8" : "exec sleep 8", timeoutMs: 100 });
    const done = await f.orchestrator.waitForIdle((await f.start()).id);
    assert.equal(done.status, "blocked_on_human", done.error ?? undefined);
    assert.equal(done.lastSnapshot?.verifyExitCode, code);
    assert.match(done.lastSnapshot.verifyOutputTail, code === 7 ? /rejected/ : /超时.*100/);
    assert.ok(!f.calls.some(call => call.stage === "review"));
  });
}

function running(pid: number) {
  try {
    process.kill(pid, 0);
    return process.platform === "win32" || !execFileSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).trim().startsWith("Z");
  } catch { return false; }
}

async function canKillTree(t: TestContext) {
  if (process.platform !== "win32") return true;
  const probe = spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: ["pipe", "ignore", "ignore"], windowsHide: true });
  const closed = once(probe, "close");
  await once(probe, "spawn");
  try {
    execFileSync("taskkill.exe", ["/PID", String(probe.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    return true;
  } catch (error) {
    t.diagnostic("taskkill /T /F unavailable for a test-owned process (exit " + (error as { status?: number }).status + "). Checking drain before discard.");
    return false;
  } finally {
    probe.stdin.end();
    await closed;
  }
}

test("F01 discard waits for the verifier and its descendant before releasing the worktree", async t => {
  const canTerminate = await canKillTree(t);
  const finished = path.join(temp(t), "natural-exit");
  const helper = `
    const fs = require('node:fs');
    const deadline = Date.now() + 25000;
    const timer = setInterval(() => {
      if (fs.existsSync('.remio/release') || Date.now() >= deadline) {
        fs.writeFileSync(${JSON.stringify(finished)}, 'finished');
        clearInterval(timer);
      }
    }, 25);
  `;
  const f = fixture(t, { worktree: true, script: `
    const fs = require('node:fs');
    const child = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(helper)}], {stdio:'ignore'});
    child.once('spawn', () => {
      fs.writeFileSync('.remio/pids.tmp', JSON.stringify([process.pid, child.pid]));
      fs.renameSync('.remio/pids.tmp', '.remio/pids');
    });
  ` });
  const thread = await f.start();
  const file = path.join(thread.workdir, ".remio/pids");
  try {
    await waitForFile(file);
    const pids: number[] = JSON.parse(readFileSync(file, "utf8"));
    assert.ok(pids.every(running));
    const stopping = f.orchestrator.discardThread(thread.id);
    assert.ok(existsSync(thread.workdir));
    if (!canTerminate) {
      await delay(100);
      assert.ok(pids.every(running));
      writeFileSync(path.join(thread.workdir, ".remio/release"), "");
    }
    assert.equal((await stopping).status, "discarded");
    assert.equal(existsSync(finished), !canTerminate);
    assert.ok(!existsSync(thread.workdir));
    assert.ok(!pids.some(running));
    assert.ok(!f.calls.some(call => call.stage === "review"));
    assert.ok(!f.store.getThread(thread.id)!.timeline.some(event => event.kind === "verify" || event.kind === "review"));
  } finally {
    if (f.orchestrator.isActive(thread.id)) await f.orchestrator.cancelThread(thread.id);
  }
});

test("F02 reopened stores reject same-length edits and merge an independent unchanged worktree", async t => {
  for (const changed of [true, false]) {
    const f = fixture(t, { worktree: true });
    const thread = await f.orchestrator.waitForIdle((await f.start()).id);
    assert.equal(thread.status, "ready_to_merge", thread.error ?? undefined);
    const head = git(f.projectPath, "rev-parse", "HEAD");
    if (changed) writeFileSync(path.join(thread.workdir, "report.txt"), "evil");
    else {
      mkdirSync(path.join(thread.workdir, ".remio-worktrees"));
      writeFileSync(path.join(thread.workdir, ".remio-worktrees", "ignore"), "new");
      writeFileSync(path.join(thread.workdir, ".remio", "ignore"), "new");
    }
    const disk = new RemioStore(f.storePath);
    const reopened = new RemioOrchestrator({ store: disk, runner: f.runner });
    const result = await reopened.mergeThread(thread.id);
    assert.equal(result.merge.merged, !changed, result.merge.message);
    if (changed) {
      const rejected = new RemioStore(f.storePath).getThread(thread.id)!;
      assert.equal(rejected.status, "failed");
      assert.equal(rejected.interruptedStage, "verifying");
      assert.equal(rejected.lastReview, null);
      assert.equal(rejected.lastSnapshot, null);
      assert.deepEqual(rejected.proofArtifacts, []);
      assert.ok(existsSync(thread.workdir));
      assert.equal(git(f.projectPath, "rev-parse", "HEAD"), head);
      assert.ok(!existsSync(path.join(f.projectPath, "report.txt")));
      await reopened.resumeThread(thread.id);
      assert.equal((await reopened.waitForIdle(thread.id)).status, "ready_to_merge");
      assert.equal(f.calls.filter(c => c.stage === "execute").length, 1);
    } else {
      assert.equal(readFileSync(path.join(f.projectPath, "report.txt"), "utf8"), "good");
    }
  }
});

test("F02 review recovery verifies changed contents and never sends a stale snapshot to review", async t => {
  const f = fixture(t, { worktree: true, script: "process.exit(require('node:fs').readFileSync('report.txt','utf8') === 'good' ? 0 : 8)" });
  const thread = await f.orchestrator.waitForIdle((await f.start()).id);
  assert.equal(thread.status, "ready_to_merge");
  const disk = new RemioStore(f.storePath);
  disk.updateThread(thread.id, { status: "reviewing" });
  writeFileSync(path.join(thread.workdir, "report.txt"), "evil");
  const reopened = new RemioOrchestrator({ store: disk, runner: f.runner });
  reopened.recoverOnStartup();
  await reopened.resumeThread(thread.id);
  const done = await reopened.waitForIdle(thread.id);
  assert.equal(done.status, "blocked_on_human");
  assert.equal(done.lastReview, null);
  assert.equal(done.lastSnapshot?.verifyExitCode, 8);
  assert.equal(f.calls.filter(c => c.stage === "review").length, 1);
});

test("F02 merge rejects a swap of CRLF and LF that Git normalizes to the same text", async t => {
  const f = fixture(t, { worktree: true });
  const name = "lines.txt";
  writeFileSync(path.join(f.projectPath, ".gitattributes"), "lines.txt text eol=lf\n");
  writeFileSync(path.join(f.projectPath, name), "one\ntwo\n");
  git(f.projectPath, "add", ".gitattributes", name);
  git(f.projectPath, "commit", "-m", "track normalized text");
  const head = git(f.projectPath, "rev-parse", "HEAD");

  const thread = await f.orchestrator.createThread({ projectPath: f.projectPath, prompt: "核对原始字节" });
  assert.equal((await f.orchestrator.waitForIdle(thread.id)).status, "awaiting_approval");
  const file = path.join(thread.workdir, name);
  const approved = Buffer.from("one\r\ntwo\n");
  const edited = Buffer.from("one\ntwo\r\n");
  writeFileSync(file, approved);
  await f.orchestrator.approvePlan(thread.id);
  assert.equal((await f.orchestrator.waitForIdle(thread.id)).status, "ready_to_merge");
  assert.deepEqual(readFileSync(file), approved);
  assert.equal(edited.length, approved.length);
  writeFileSync(file, edited);
  assert.equal(git(thread.workdir, "diff", "--name-only", "--", name), "");
  assert.equal(git(thread.workdir, "rev-parse", "HEAD"), head);
  const disk = new RemioStore(f.storePath);
  const reopened = new RemioOrchestrator({ store: disk, runner: f.runner });
  const result = await reopened.mergeThread(thread.id);
  assert.equal(result.merge.merged, false);
  assert.equal(result.thread.status, "failed");
  assert.equal(result.thread.interruptedStage, "verifying");
  assert.deepEqual(readFileSync(file), edited);
  assert.equal(git(f.projectPath, "rev-parse", "HEAD"), head);

  await reopened.resumeThread(thread.id);
  const verified = await reopened.waitForIdle(thread.id);
  assert.equal(verified.status, "ready_to_merge");
  disk.updateThread(thread.id, { status: "reviewing" });
  writeFileSync(file, approved);
  await reopened.resumeThread(thread.id);
  const recovered = await reopened.waitForIdle(thread.id);
  assert.equal(recovered.status, "ready_to_merge");
  assert.equal(recovered.timeline.filter(e => e.kind === "verify").length,
    verified.timeline.filter(e => e.kind === "verify").length + 1);
});

test("F02 a cancellation during the merge fingerprint check preserves the worktree", async t => {
  const f = fixture(t, { worktree: true });
  const thread = await f.orchestrator.waitForIdle((await f.start()).id);
  assert.equal(thread.status, "ready_to_merge");
  const head = git(f.projectPath, "rev-parse", "HEAD");
  const pending = f.orchestrator.mergeThread(thread.id);
  await Promise.all([assert.rejects(pending, /线程状态已变更/), f.orchestrator.cancelThread(thread.id)]);
  assert.equal(f.store.getThread(thread.id)?.status, "failed");
  assert.ok(existsSync(thread.workdir));
  assert.equal(git(f.projectPath, "rev-parse", "HEAD"), head);
});

test("F02 verifies the index, HEAD, tracked bytes and the receipt at each approval", async t => {
  const f = fixture(t, { worktree: true });
  // Exercise unchanged tracked files as well as edits beyond the hash read buffer.
  const payload = "large.bin";
  const samples = path.join(f.projectPath, "samples");
  mkdirSync(samples);
  for (let i = 0; i < 256; i++) writeFileSync(path.join(samples, i + ".txt"), "sample");
  const size = 16 * 1024 * 1024;
  writeFileSync(path.join(f.projectPath, payload), Buffer.alloc(size));
  git(f.projectPath, "add", payload, "samples");
  git(f.projectPath, "commit", "-m", "tracked samples");
  const thread = await f.orchestrator.waitForIdle((await f.start()).id);
  const dir = thread.workdir;
  const opened = t.mock.method(fs, "openSync");
  syncBuiltinESMExports();
  t.after(() => { opened.mock.restore(); syncBuiltinESMExports(); });
  const payloadReads = () => opened.mock.calls.filter(({ arguments: [file, flags] }) =>
    file === path.join(dir, payload) && flags === "r").length;
  for (const change of [
    () => git(dir, "add", "report.txt"),
    () => git(dir, "commit", "--allow-empty", "-m", "next"),
    () => writeFileSync(path.join(dir, "verify.cjs"), "console.log('changed')"),
    () => {
      assert.equal(payloadReads(), 0, "receipt checks must not reopen the clean 16 MiB file");
      const fd = openSync(path.join(dir, payload), "r+");
      try { writeSync(fd, Buffer.from([1]), 0, 1, size - 1); } finally { closeSync(fd); }
    },
    () => rmSync(path.join(dir, ".remio", "worktree-receipt.json")),
  ]) {
    change();
    assert.equal((await f.orchestrator.mergeThread(thread.id)).merge.merged, false);
    await f.orchestrator.resumeThread(thread.id);
    assert.equal((await f.orchestrator.waitForIdle(thread.id)).status, "ready_to_merge");
  }
  assert.equal(payloadReads(), 0, "receipt checks must also keep changed-file reads outside the main process");
});

test("F02 edits during review cannot acquire an approval receipt", async t => {
  const f = fixture(t, { worktree: true, onReview(req) {
    writeFileSync(path.join(req.workdir, "report.txt"), "evil");
    return review();
  } });
  const done = await f.orchestrator.waitForIdle((await f.start()).id);
  assert.equal(done.status, "failed");
  assert.equal(done.interruptedStage, "verifying");
  assert.equal(done.lastReview, null);
});

test("F02 preserves legacy ready approvals and re-verifies legacy snapshots on recovery", async t => {
  for (const status of ["ready_to_merge", "reviewing"] as const) {
    const f = fixture(t, { worktree: true });
    const thread = await f.orchestrator.waitForIdle((await f.start()).id);
    assert.equal(thread.status, "ready_to_merge");
    const legacy = { ...thread, status };
    Reflect.deleteProperty(legacy, "worktreeReceipt");
    f.store.saveThread(legacy);
    rmSync(path.join(thread.workdir, ".remio", "worktree-receipt.json"));
    const disk = new RemioStore(f.storePath);
    const reopened = new RemioOrchestrator({ store: disk, runner: f.runner });
    if (status === "ready_to_merge") {
      assert.equal((await reopened.mergeThread(thread.id)).merge.merged, true);
    } else {
      reopened.recoverOnStartup();
      await reopened.resumeThread(thread.id);
      const ready = await reopened.waitForIdle(thread.id);
      assert.equal(ready.status, "ready_to_merge");
      assert.equal(ready.timeline.filter(event => event.kind === "verify").length, 2);
    }
  }
});

test("F08 validates each index against the independently supplied mandate text", () => {
  const mandate = plan();
  const passed = review();
  mandate.doneChecks[0] = " 文件存在 ";
  passed.doneCheckResults![1].check += "  ";
  assert.ok(validateReviewResult(mandate, passed).ok);
  const swapped = review();
  swapped.doneCheckResults![0].check = "报告正确";
  swapped.doneCheckResults![1].check = "文件存在";
  const missing = review();
  delete missing.doneCheckResults![1].check;
  const blank = review();
  blank.doneCheckResults![0].check = " \t ";
  for (const [result, indices] of [[swapped, [0, 1]], [missing, [1]], [blank, [0]]] as const) {
    const validation = validateReviewResult(mandate, result);
    assert.equal(validation.ok, false);
    assert.deepEqual(validation.failedChecks.map(s => s.match(/doneChecks\[(\d+)\]/)?.[1]), indices.map(String));
  }
  mandate.doneChecks[0] = "验收正文已更新";
  assert.match(validateReviewResult(mandate, passed).failedChecks[0], /doneChecks\[0\].*验收正文已更新/);
});

test("F08 blocks a new incomplete review while leaving a historical review readable", async t => {
  const historical = review();
  delete historical.doneCheckResults![0].check;
  const f = fixture(t, { onReview: () => structuredClone(historical) });
  const done = await f.orchestrator.waitForIdle((await f.start()).id);
  assert.equal(done.status, "blocked_on_human");
  assert.match(done.lastReview!.humanSummary, /doneChecks\[0\]/);
  f.store.updateThread(done.id, { lastReview: historical, status: "merged" });
  assert.deepEqual(new RemioStore(f.storePath).getThread(done.id)?.lastReview, historical);
});

test("F08 reports the exact mismatch count while bounding repeated findings", async t => {
  const mandate = plan();
  mandate.doneChecks = Array.from({ length: 1000 }, (_, i) => "检查 " + i);
  const invalid = review();
  invalid.doneCheckResults = Array.from({ length: 1000 }, (_, index) => ({ index, passed: true, evidence: "报告" }));
  const f = fixture(t, { mandate, onReview: () => invalid });
  const done = await f.orchestrator.waitForIdle((await f.start()).id);
  assert.equal(done.status, "blocked_on_human");
  assert.match(done.lastReview!.humanSummary, /共 1000 项/);
  assert.equal(done.lastReview!.findings.length, 21);
  assert.equal(validateReviewResult(mandate, invalid).failedChecks.length, 1000);
});

function hub(t: TestContext) {
  const dir = temp(t);
  const rulesPath = path.join(dir, "rules.json");
  writeFileSync(rulesPath, JSON.stringify({ agents: { "gemini-neon": {} }, rules: [] }));
  const client = new AutoloopClient({ url: "http://127.0.0.1", sourceName: "test", sourceKey: "test", ownerKey: "test" });
  t.mock.method(client, "getState", async () => ({ seq: 1 }));
  t.mock.method(client, "streamFacts", async function* () {});
  const emit = t.mock.method(client, "emitEvent", async () => ({ event: 57 }));
  let clock = Date.UTC(2026, 0, 1);
  const now = () => clock;
  const runner = new AutoloopStageRunner({ client, now, unclaimedRunTimeoutMs: 100, pollIntervalMs: 1,
    transientRetries: 2, retryBaseDelayMs: 1, syncOptions: { rulesPath } });
  const run: ActiveStageRun = { stage: "plan", round: 1, agent: "gemini-neon", eventId: 57, ruleName: "remio:t:gemini-neon",
    startedAt: new Date(clock).toISOString(), outputFilePath: path.join(dir, "out.json") };
  return { dir, client, emit, runner, run, advance(ms: number) { clock += ms; } };
}

test("F10 an unclaimed dispatch is recovered by its persisted event without emitting again", async t => {
  const h = hub(t);
  const storePath = path.join(h.dir, "state.json");
  const store = new RemioStore(storePath);
  let rule: string;
  let done = false;
  let polls = 0;
  t.mock.method(h.client, "getEventOutcome", async (event: number) => {
    assert.equal(event, 57);
    assert.ok(++polls <= 4);
    rule = store.listThreads()[0].activeStageRun!.ruleName;
    h.advance(50);
    return { routed: [rule], runs: done ? [{ run: 91, rule, state: "done", summary: JSON.stringify(plan()) }] : [] };
  });
  const orchestrator = new RemioOrchestrator({ store, runner: h.runner });
  const thread = await orchestrator.createThread({ projectPath: h.dir, prompt: "等待路由" });
  const failed = await orchestrator.waitForIdle(thread.id);
  assert.equal(failed.status, "failed");
  assert.equal(polls, 2);
  assert.ok(failed.error?.includes(rule!));
  assert.match(failed.error!, /57.*超时.*恢复/);
  const disk = new RemioStore(storePath);
  assert.equal(disk.getThread(thread.id)?.activeStageRun?.eventId, 57);
  const reopened = new RemioOrchestrator({ store: disk, runner: h.runner });
  reopened.recoverOnStartup();
  await reopened.resumeThread(thread.id);
  assert.equal((await reopened.waitForIdle(thread.id)).status, "failed");
  assert.equal(polls, 3);
  done = true;
  await reopened.resumeThread(thread.id);
  assert.equal((await reopened.waitForIdle(thread.id)).status, "awaiting_approval");
  assert.equal(h.emit.mock.callCount(), 1);
});

for (const startedAt of ["", "invalid date"]) {
  test("F10 an invalid start time receives one budget and persists its replacement: " + JSON.stringify(startedAt), async t => {
    const h = hub(t);
    const starts: string[] = [];
    let polls = 0;
    t.mock.method(h.client, "getEventOutcome", async () => {
      assert.ok(++polls <= 2);
      h.advance(50);
      return { routed: [h.run.ruleName], runs: [{ rule: "different-rule", run: 11, state: "claimed" }] };
    });
    await assert.rejects(h.runner.attachStage({ ...h.run, startedAt }, undefined, run => starts.push(run!.startedAt)), /57.*超时/);
    assert.deepEqual(starts, [h.run.startedAt]);
    assert.equal(polls, 2);
    assert.equal(h.emit.mock.callCount(), 0);
  });
}

test("F10 a nearly expired restored event can acquire a long run and retain its ID through a missing poll", async t => {
  const h = hub(t);
  h.advance(90);
  let polls = 0;
  const ids: (number | undefined)[] = [];
  t.mock.method(h.client, "getEventOutcome", async () => {
    assert.ok(++polls <= 4);
    h.advance(polls <= 2 ? 4 : 1000);
    if (polls === 1 || polls === 3) return { runs: [], routed: [h.run.ruleName] };
    return { runs: [{ run: 91, state: polls === 2 ? "claimed" : "done", summary: "完成" }] };
  });
  const result = await h.runner.attachStage(h.run, undefined, run => ids.push(run?.runId));
  assert.equal(result.autoloopRunId, 91);
  assert.deepEqual(ids, [undefined, 91, 91, 91]);
  assert.equal(h.emit.mock.callCount(), 0);
});

test("F10 repeated HTTP timeouts retain the separate transient retry limit", async t => {
  const h = hub(t);
  const retries: (number | undefined)[] = [];
  const poll = t.mock.method(h.client, "getEventOutcome", async () => {
    h.advance(1000);
    throw new DOMException("HTTP request timed out", "TimeoutError");
  });
  await assert.rejects(h.runner.attachStage(h.run, undefined, (_run, status) => retries.push(status.retryCount)), /HTTP request timed out/);
  assert.deepEqual(retries, [1, 2]);
  assert.equal(poll.mock.callCount(), 3);
  assert.equal(h.emit.mock.callCount(), 0);
});
