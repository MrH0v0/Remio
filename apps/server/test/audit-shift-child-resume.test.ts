import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { NightShiftController } from "../src/night-shift.ts";
import { RemioOrchestrator, type StageRunRequest } from "../src/orchestrator.ts";
import { RemioStore } from "../src/store.ts";
import { git, initProjectDir } from "../src/worktree.ts";

async function fixture(t: TestContext, stop: "question" | "failure" = "question") {
  const root = mkdtempSync(path.join(tmpdir(), "remio-child-resume-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const projectPath = path.join(root, "repo");
  initProjectDir(projectPath, true);
  const store = new RemioStore(path.join(root, "state.json"));
  const calls: StageRunRequest[] = [];
  let failNextExecution = stop === "failure";
  const runner = {
    async runStage(req: StageRunRequest) {
      calls.push(req);
      const item = store.getThread(req.threadId)!.nightShiftItemId!;
      const file = item + ".txt";
      const first = item === "up" && req.round === 1;
      if (req.stage === "plan") return { outputText: JSON.stringify({
        summary: item, goals: [item], targetFiles: [file], workerAgent: "codex-sol", nonGoals: [],
        doneChecks: ["file exists"], verifyCommand: `node -e "const fs=require('fs');fs.accessSync('${file}');fs.appendFileSync('.remio/checks','v')"`,
      }) };
      if (req.stage === "execute") {
        if (item === "up" && failNextExecution) {
          failNextExecution = false;
          throw new Error("worker interrupted");
        }
        if (first && stop === "question") return { outputText: "Waiting for the requested format" };
        writeFileSync(path.join(req.workdir, file), item + " round " + req.round + "\n");
        if (item === "up" && !first) {
          git(req.workdir, "add", "--", file);
          git(req.workdir, "commit", "-m", "finish upstream");
        }
        return { outputText: "done" };
      }
      if (req.stage === "supervise" && first && stop === "question") return { outputText: JSON.stringify({
        action: "ask_human", reason: "need a choice", humanQuestion: { title: "Format?", text: "Choose a format", options: ["text"] },
      }) };
      const result = req.stage === "supervise" ? { action: "proceed_verify", reason: "ok" } : {
        passed: true, humanSummary: item, findings: [], doneCheckResults: [{ index: 0, check: "file exists", passed: true, evidence: file }],
      };
      return { outputText: JSON.stringify(result) };
    },
    async cleanupThread() {},
  };
  const orchestrator = new RemioOrchestrator({ store, runner });
  const queue = new NightShiftController({ store, orchestrator, runner });
  const { id } = await queue.createNightShift({ projectPath, goal: "resume", items: [
    { id: "up", prompt: "write upstream" }, { id: "down", prompt: "write downstream", dependsOn: ["up"] },
  ] });
  const shift = await queue.waitForIdle(id);
  assert.deepEqual(shift.items.map(item => item.status), ["failed", "skipped"]);
  const childId = shift.items[0].threadId!;
  assert.equal(store.getThread(childId)?.status, stop === "question" ? "blocked_on_human" : "failed");
  return { projectPath, store, queue, orchestrator, calls, shift, childId };
}

test("retry preserves the queue and thread while the child is executing or the orchestrator still owns a run", async t => {
  const { queue, shift, store, orchestrator, childId } = await fixture(t);
  const create = t.mock.method(orchestrator, "createThread");
  for (const status of ["queued", "planning", "executing", "supervising", "verifying", "reviewing"] as const) {
    store.updateThread(childId, { status });
    await assert.rejects(queue.retryNightShiftItem(shift.id, "up", { reuseThread: false }), /子线程正在处理/);
    assert.deepEqual(store.getNightShift(shift.id), shift);
  }
  store.updateThread(childId, { status: "ready_to_merge" });
  t.mock.method(orchestrator, "isActive", (id: string) => id === childId);
  await assert.rejects(queue.retryNightShiftItem(shift.id, "up"), /子线程正在处理/);
  assert.deepEqual(store.getNightShift(shift.id), shift);
  assert.equal(create.mock.callCount(), 0);
});

test("retry keeps a blocked child's human question and skipped dependent intact", async t => {
  const { queue, shift, store, orchestrator, childId } = await fixture(t);
  const child = store.getThread(childId);
  const create = t.mock.method(orchestrator, "createThread");
  await assert.rejects(queue.retryNightShiftItem(shift.id, "up", { reuseThread: false }), /子线程.*人工答复/);
  assert.deepEqual(store.getNightShift(shift.id), shift);
  assert.deepEqual(store.getThread(childId), child);
  assert.equal(create.mock.callCount(), 0);
});

for (const advance of [false, true]) {
  test("retry merges the answered child without running its worker again, integration advanced=" + advance, async t => {
    const { projectPath, queue, shift, store, orchestrator, calls, childId } = await fixture(t);
    await orchestrator.answerHumanBlock(childId, { choice: 0 });
    const child = await orchestrator.waitForIdle(childId);
    assert.equal(child.status, "ready_to_merge", child.error ?? "");
    const original = git(child.workdir, "rev-parse", "HEAD").trim();
    const content = git(child.workdir, "show", original + ":up.txt");
    const checks = readFileSync(path.join(child.workdir, ".remio", "checks"), "utf8");
    if (advance) git(shift.integrationWorkdir, "commit", "--allow-empty", "-m", "independent change");
    const integrationTip = git(shift.integrationWorkdir, "rev-parse", "HEAD").trim();
    const resume = t.mock.method(orchestrator, "resumeThread");
    const create = t.mock.method(orchestrator, "createThread");
    const before = calls.length;
    await queue.retryNightShiftItem(shift.id, "up");
    const result = await queue.waitForIdle(shift.id);
    assert.deepEqual(result.items.map(item => item.status), ["completed", "completed"], result.items[0].error ?? "");
    assert.equal(result.items[0].threadId, childId);
    assert.equal(store.getThread(childId)?.status, "merged");
    assert.equal(resume.mock.callCount(), 0);
    assert.deepEqual(create.mock.calls.map(call => call.arguments[0].nightShiftItemId), ["down"]);
    assert.ok(calls.slice(before).every(call => call.threadId !== childId));
    assert.equal(git(result.integrationWorkdir, "show", "HEAD:up.txt"), content);
    assert.equal(git(result.integrationWorkdir, "show", "HEAD:down.txt").trim(), "down round 1");
    const mergedChild = git(result.integrationWorkdir, "rev-parse", result.items[0].commitHash + "^2").trim();
    if (advance) {
      assert.equal(git(result.integrationWorkdir, "rev-parse", mergedChild + "^").trim(), integrationTip);
    } else {
      assert.equal(mergedChild, original);
    }
    assert.equal(readFileSync(path.join(projectPath, ".remio", "threads", childId, "checks"), "utf8"), checks + (advance ? "v" : ""));
  });
}

test("failed worker retry resumes the original thread at its checkpoint", async t => {
  const { queue, shift, orchestrator, calls, childId } = await fixture(t, "failure");
  const resume = t.mock.method(orchestrator, "resumeThread");
  const before = calls.length;
  await queue.retryNightShiftItem(shift.id, "up", { targetStage: "executing" });
  const result = await queue.waitForIdle(shift.id);
  assert.deepEqual(result.items.map(item => item.status), ["completed", "completed"], result.items[0].error ?? "");
  assert.equal(result.items[0].threadId, childId);
  assert.deepEqual(resume.mock.calls.map(call => call.arguments), [[childId, { allowRestart: true, targetStage: "executing" }]]);
  const stages = calls.slice(before).filter(call => call.threadId === childId).map(call => call.stage);
  assert.equal(stages[0], "execute");
  assert.ok(stages.includes("review"));
  assert.ok(!stages.includes("plan"));
});
