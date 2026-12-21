import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { NightShiftController } from "../src/night-shift.ts";
import { RemioOrchestrator } from "../src/orchestrator.ts";
import type { OrchestratorOptions, StageRunner, StageRunRequest } from "../src/orchestrator.ts";
import { RemioStore } from "../src/store.ts";
import type { ThreadRecord } from "../src/types.ts";
import { git, initProjectDir } from "../src/worktree.ts";

const success = 'node -e "process.exit(0)"';

function fixture(t: TestContext, verifyCommand?: string, options: Pick<OrchestratorOptions, "defaultMaxRounds" | "verifyTimeoutMs" | "verifyFastPath"> = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "remio verify gate "));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const projectPath = path.join(root, "项目");
  mkdirSync(projectPath);
  const storePath = path.join(root, "state.json");
  const store = new RemioStore(storePath);
  const statuses: string[] = [];
  store.subscribe(event => {
    if (event.type === "thread.updated") statuses.push(event.thread.status);
  });
  const calls: StageRunRequest[] = [];
  const runner: StageRunner = {
    async runStage(req) {
      calls.push(req);
      switch (req.stage) {
        case "plan": return { outputText: JSON.stringify({ summary: "验收", goals: [], targetFiles: [], workerAgent: "codex-sol",
          nonGoals: [], doneChecks: [], verifyCommand }) };
        case "execute":
          writeFileSync(path.join(req.workdir, "worker-round"), String(req.round));
          return { outputText: "Worker round " + req.round };
        case "supervise": return { outputText: JSON.stringify({ action: "proceed_verify", reason: "完成修改" }) };
        case "review": return { outputText: JSON.stringify({ passed: true, humanSummary: "完成", findings: [] }) };
        default: throw new Error("Unexpected stage: " + req.stage);
      }
    },
    async cleanupThread() {},
  };
  const orchestrator = new RemioOrchestrator({ store, runner, ...options });
  async function start() {
    const { id } = await orchestrator.createThread({ projectPath, prompt: "验收", executionMode: "auto" });
    return orchestrator.waitForIdle(id);
  }
  return { projectPath, storePath, store, calls, statuses, runner, orchestrator, start };
}

test("only Stage 3 runs the command once and records its proof before review", async t => {
  const verifyCommand = "node verify.mjs";
  const { start, projectPath, calls } = fixture(t, verifyCommand, { verifyFastPath: false });
  const storeModuleUrl = pathToFileURL(path.resolve(import.meta.dirname, "../src/store.ts")).href;
  writeFileSync(path.join(projectPath, "verify.mjs"), [
    "import fs from 'node:fs';",
    `import { RemioStore } from ${JSON.stringify(storeModuleUrl)};`,
    "const threads = new RemioStore('../state.json').listThreads();",
    "fs.appendFileSync('runs', threads[0].status + '\\n');",
  ].join("\n"));
  const thread = await start();
  assert.equal(thread.status, "ready_to_merge", thread.error ?? undefined);
  assert.equal(readFileSync(path.join(projectPath, "runs"), "utf8"), "verifying\n");
  const input = JSON.parse(readFileSync(path.join(projectPath, ".remio/inputs/supervise-round-1.json"), "utf8"));
  assert.match(input.verificationStatus, /Stage 3/);
  assert.equal(input.snapshot.verifyCommand, verifyCommand);
  assert.equal(input.snapshot.verifyExitCode, null);
  assert.equal(input.snapshot.verifyOutputTail, "");
  assert.equal(input.snapshot.workerOutputTail, "Worker round 1");
  assert.deepEqual(calls.map(c => c.stage), ["plan", "execute", "supervise", "review"]);
  assert.deepEqual(thread.timeline.filter(e => e.kind === "verify" || e.kind === "review").map(e => [e.kind, e.stage]),
    [["verify", "verifying"], ["review", "reviewing"]]);
  assert.equal(thread.proofArtifacts.length, 1);
  assert.equal(JSON.parse(readFileSync(thread.proofArtifacts[0].path, "utf8")).verifyExitCode, 0);
});

test("missing and blank commands block until answered, then verify the same round first", async t => {
  for (const missing of [undefined, " \t "]) {
    const { start, orchestrator, calls, statuses, projectPath } = fixture(t, missing);
    const blocked = await start();
    assert.equal(blocked.status, "blocked_on_human");
    assert.match(blocked.timeline.at(-1)!.summary, /可.*执行的验收命令/);
    assert.deepEqual(calls.map(c => c.stage), ["plan", "execute"]);
    assert.ok(!statuses.includes("reviewing") && !statuses.includes("ready_to_merge"));
    await assert.rejects(orchestrator.answerHumanBlock(blocked.id, { choice: 0, verifyCommand: " " }), /验收命令/);

    const verifyCommand = missing ? "node check-round.cjs" : success;
    writeFileSync(path.join(projectPath, "check-round.cjs"),
      "process.exit(require('node:fs').readFileSync('worker-round', 'utf8') === '2' ? 0 : 6)");
    await orchestrator.answerHumanBlock(blocked.id, missing
      ? { verifyCommand: "  ", text: verifyCommand } : { verifyCommand, text: "使用指定命令" });
    const ready = await orchestrator.waitForIdle(blocked.id);
    assert.equal(ready.status, "ready_to_merge", ready.error ?? undefined);
    assert.equal(ready.mandate?.verifyCommand, verifyCommand);
    assert.equal(ready.rounds, missing ? 2 : 1);
    assert.deepEqual(ready.proofArtifacts.map(a => JSON.parse(readFileSync(a.path, "utf8")).verifyExitCode), missing ? [6, 0] : [0]);
    assert.deepEqual(calls.filter(c => c.stage === "review").map(c => c.round), [ready.rounds]);
  }
});

test("nonzero exits return full diagnostics to the worker and block at the round limit", async t => {
  const verifyCommand = 'node -e "console.error(\'broken output\'); process.exit(7)"';
  const { start, calls, statuses } = fixture(t, verifyCommand, { defaultMaxRounds: 2 });
  const blocked = await start();
  assert.equal(blocked.status, "blocked_on_human", blocked.error ?? undefined);
  assert.deepEqual(calls.map(c => c.stage), ["plan", "execute", "execute", "supervise"]);
  assert.ok(!statuses.includes("reviewing") && !statuses.includes("ready_to_merge"));
  assert.deepEqual(blocked.proofArtifacts.map(a => {
    const snap = JSON.parse(readFileSync(a.path, "utf8"));
    return [snap.round, snap.verifyExitCode, snap.verifyOutputTail];
  }), [[1, 7, "broken output"], [2, 7, "broken output"]]);
  const events = blocked.timeline.filter(e => e.kind === "verify");
  assert.deepEqual(events.map(e => [e.stage, e.detail]), [["verifying", "broken output"], ["verifying", "broken output"]]);
  const retry = calls.find(c => c.stage === "execute" && c.round === 2)!;
  for (const prompt of [retry.prompt, blocked.timeline.at(-1)!.summary]) {
    assert.ok(prompt.includes(verifyCommand));
    assert.match(prompt, /退出码\s*7/);
    assert.ok(prompt.includes(blocked.lastSnapshot!.verifyOutputTail));
  }
});

test("timeouts retain exit 124 and wait for a retry or an explicit worker investigation", async t => {
  const verifyCommand = process.platform === "win32" ? "Start-Sleep -Seconds 10" : "exec sleep 10";
  const { start, calls, statuses, orchestrator } = fixture(t, verifyCommand, { verifyTimeoutMs: 100, defaultMaxRounds: 2 });
  const blocked = await start();
  assert.equal(blocked.status, "blocked_on_human", blocked.error ?? undefined);
  assert.equal(blocked.lastSnapshot?.verifyExitCode, 124);
  assert.equal(blocked.rounds, 1);
  assert.equal(calls.filter(c => c.stage === "execute").length, 1);
  await orchestrator.answerHumanBlock(blocked.id, { choice: 1 });
  const again = await orchestrator.waitForIdle(blocked.id);
  assert.deepEqual(again.proofArtifacts.map(a => JSON.parse(readFileSync(a.path, "utf8")).verifyExitCode), [124, 124]);
  assert.equal(again.timeline.filter(e => e.kind === "verify").length, 2);
  assert.ok(!calls.some(c => c.stage === "review"));
  assert.ok(!statuses.includes("reviewing") && !statuses.includes("ready_to_merge"));
  const retry = calls.find(c => c.stage === "execute" && c.round === 2)!;
  assert.ok(retry.prompt.includes(verifyCommand));
  assert.match(retry.prompt, /退出码\s*124.*超时/);
  assert.match(blocked.lastSnapshot.verifyOutputTail, /超时/);
  assert.ok(retry.prompt.includes(blocked.lastSnapshot.verifyOutputTail));
});

test("the first browser startup failure stops at verification without ordering more product changes", async t => {
  const { start, calls } = fixture(t, 'node -e "console.error(\'Browser exited before CDP startup (1)\'); process.exit(1)"',
    { defaultMaxRounds: 6 });
  const stopped = await start();
  assert.equal(stopped.status, "failed");
  assert.equal(stopped.interruptedStage, "verifying");
  const workers = calls.filter(c => c.stage === "execute");
  assert.equal(workers.length, 1);
  assert.match(stopped.error!, /浏览器启动受阻/);
  assert.ok(!calls.some(c => c.stage === "review"));
});

const junction = "test_files.py:23: in test_link\n    _winapi.CreateJunction(str(a), str(b))\nE   PermissionError: [WinError 5]";

test("a blocked test fixture resumes the same round and still requires a fresh verification and review", async t => {
  const { start, projectPath, orchestrator, calls } = fixture(t, "node check.cjs");
  writeFileSync(path.join(projectPath, "check.cjs"),
    "if (!require('node:fs').existsSync('available')) {console.error(" + JSON.stringify(junction + "\n1 failed, 3 passed") + ");process.exit(1)}");
  const stopped = await start();
  assert.equal(stopped.interruptedStage, "verifying");
  assert.match(stopped.error!, /WinError 5/);
  writeFileSync(path.join(projectPath, "available"), "");
  await orchestrator.resumeThread(stopped.id);
  const ready = await orchestrator.waitForIdle(stopped.id);
  assert.equal(ready.status, "ready_to_merge", ready.error ?? undefined);
  assert.deepEqual(ready.timeline.filter(e => e.kind === "verify").map(e => e.summary.slice(-1)), ["1", "0"]);
  assert.deepEqual(calls.map(c => c.stage), ["plan", "execute", "review"]);
  assert.equal(ready.rounds, 1);
});

test("a failed performance assertion is a test failure, not a command timeout", async t => {
  const { start, projectPath, calls } = fixture(t, "node check.cjs", { defaultMaxRounds: 2 });
  writeFileSync(path.join(projectPath, "check.cjs"),
    "if (require('node:fs').readFileSync('worker-round', 'utf8') === '1') { console.error('assert perf_counter() - start < 6\\n1 failed'); process.exit(1) }");
  const ready = await start();
  assert.equal(ready.status, "ready_to_merge", ready.error ?? undefined);
  assert.equal(ready.timeline.filter(e => e.kind === "verify").length, 2);
  assert.match(calls.filter(c => c.stage === "execute")[1].prompt, /perf_counter/);
});

test("a product permission error or a mixed failure still reaches the worker", async t => {
  for (const message of ["PermissionError: [WinError 5]\n1 failed", junction + "\nE   assert False\n2 failed"]) {
    const { start, projectPath, calls } = fixture(t, "node check.cjs", { defaultMaxRounds: 2 });
    writeFileSync(path.join(projectPath, "check.cjs"), "console.error(" + JSON.stringify(message) + ");process.exit(1)");
    const stopped = await start();
    assert.equal(stopped.rounds, 2);
    assert.equal(stopped.status, "blocked_on_human");
    assert.match(calls.filter(c => c.stage === "execute")[1].prompt, /PermissionError/);
  }
});

test("only a matching supervisor choice verifies in place, even with a chat label or at the round limit", async t => {
  for (const answer of [{ choice: 1, text: "复验" }, { choice: 0 }, { text: "复验" }]) {
    const { start, calls, orchestrator, runner } = fixture(t, success, { defaultMaxRounds: 1, verifyFastPath: false });
    const run = runner.runStage.bind(runner);
    runner.runStage = async (req, signal, progress) => {
      if (req.stage !== "supervise" || req.round > 1) return run(req, signal, progress);
      return { outputText: JSON.stringify({ action: "ask_human", reason: "等待环境", humanQuestion: {
        title: "确认", text: "环境就绪？", options: ["排查", "复验"], verifyChoiceIndex: 1 } }) };
    };
    const blocked = await start();
    await orchestrator.answerHumanBlock(blocked.id, answer);
    const ready = await orchestrator.waitForIdle(blocked.id);
    assert.equal(ready.status, "ready_to_merge", ready.error ?? undefined);
    assert.equal(ready.rounds, answer.choice === 1 ? 1 : 2);
    assert.equal(calls.filter(c => c.stage === "execute").length, ready.rounds);
    if (answer.choice === 1) assert.equal(ready.maxRounds, 1);
  }
});

test("review recovery reuses matching on-disk proof and verifies again when proof is stale or absent", async t => {
  const command = 'node -e "require(\'node:fs\').appendFileSync(\'runs\', \'v\')"';
  const { start, store, storePath, runner, projectPath, calls } = fixture(t, command);
  const initial = await start();
  assert.equal(initial.status, "ready_to_merge", initial.error ?? undefined);
  store.updateThread(initial.id, { status: "reviewing", lastReview: null });
  const disk = new RemioStore(storePath);
  const resumed = new RemioOrchestrator({ store: disk, runner });
  resumed.recoverOnStartup();
  assert.equal(disk.getThread(initial.id)?.interruptedStage, "reviewing");
  async function recover(expectedRuns: number) {
    const before = calls.length;
    await resumed.resumeThread(initial.id);
    const thread = await resumed.waitForIdle(initial.id);
    assert.equal(thread.status, "ready_to_merge", thread.error ?? undefined);
    assert.deepEqual(calls.slice(before).map(c => c.stage), ["review"]);
    assert.equal(readFileSync(path.join(projectPath, "runs"), "utf8"), "v".repeat(expectedRuns));
    assert.equal(thread.timeline.filter(e => e.kind === "verify").length, expectedRuns);
    return thread;
  }
  const reused = await recover(1);
  assert.deepEqual(reused.lastSnapshot, initial.lastSnapshot);
  disk.updateThread(initial.id, { status: "verifying" });
  await recover(2);
  disk.updateThread(initial.id, { status: "reviewing", mandate: { ...initial.mandate!, verifyCommand: command + ' && node -e "process.exit(0)"' } });
  await recover(3);
  disk.updateThread(initial.id, { status: "reviewing", rounds: 2 });
  const next = await recover(4);
  const proof = next.proofArtifacts.at(-1)!.path;
  writeFileSync(proof, JSON.stringify({ ...next.lastSnapshot, verifyExitCode: 1 }));
  disk.updateThread(initial.id, { status: "reviewing" });
  await recover(5);
  rmSync(proof);
  disk.updateThread(initial.id, { status: "reviewing" });
  await recover(6);
});

test("Night Shift refuses to merge each child missing readiness, successful verification or passed review", async t => {
  const { start, orchestrator, runner, store, projectPath } = fixture(t, success);
  const ready = await start();
  assert.equal(ready.status, "ready_to_merge", ready.error ?? undefined);
  const invalid: Partial<ThreadRecord>[] = [
    { status: "blocked_on_human" }, { lastSnapshot: null }, { lastSnapshot: { ...ready.lastSnapshot!, verifyExitCode: 7 } },
    { lastReview: null }, { lastReview: { ...ready.lastReview!, passed: false } },
  ];
  t.mock.method(orchestrator, "createThread", async () => ready);
  let childIndex = 0;
  t.mock.method(orchestrator, "waitForIdle", async () => ({ ...ready, ...invalid[childIndex++] }));
  const merge = t.mock.method(orchestrator, "mergeThread");
  initProjectDir(projectPath, true);
  const nightShift = new NightShiftController({ orchestrator, runner, store });
  const shift = await nightShift.createNightShift({ projectPath, goal: "验证合并门禁", maxConsecutiveFailures: invalid.length,
    items: invalid.map((_, i) => ({ prompt: "任务 " + i })) });
  const done = await nightShift.waitForIdle(shift.id);
  assert.deepEqual(done.items.map(i => i.status), invalid.map(() => "failed"));
  assert.equal(done.consecutiveFailures, invalid.length);
  assert.equal(merge.mock.callCount(), 0);
  assert.equal(git(projectPath, "rev-parse", done.integrationBranch), git(projectPath, "rev-parse", done.baseBranch));
});
