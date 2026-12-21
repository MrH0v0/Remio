import assert from "node:assert/strict";
import { hash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { RemioOrchestrator } from "../src/orchestrator.ts";
import type { StageRunner } from "../src/orchestrator.ts";
import { captureSiteSnapshot, compareSiteSnapshots } from "../src/snapshot.ts";
import { RemioStore } from "../src/store.ts";
import { git, initProjectDir } from "../src/worktree.ts";

function temp(t: TestContext) {
  const dir = mkdtempSync(path.join(tmpdir(), "remio progress "));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function capture(workdir: string, round: number) {
  return captureSiteSnapshot({ workdir, round, workerAgent: "codex-sol", workerOutput: "Worker " + round });
}

test("supervisor inputs count unchanged rounds across a failed verification and a supervisor restart", async t => {
  const root = temp(t);
  const projectPath = path.join(root, "项目");
  initProjectDir(projectPath, true);
  const statePath = path.join(root, "state.json");
  const store = new RemioStore(statePath);
  const executed: number[] = [];
  const runner: StageRunner = {
    async runStage(req) {
      switch (req.stage) {
        case "plan": return { outputText: JSON.stringify({ summary: "完成修改", goals: [], targetFiles: [], workerAgent: "codex-sol",
          nonGoals: [], doneChecks: [], verifyCommand: 'node -e "process.exit(7)"' }) };
        case "execute":
          executed.push(req.round);
          if (req.round === 1) writeFileSync(path.join(req.workdir, "工作记录"), "fixed content");
          return { outputText: "Worker " + req.round };
        case "supervise": {
          const action = ["proceed_verify", "steer", "ask_human"][req.round - 1];
          return { outputText: JSON.stringify({ action, reason: "Inspect result" }) };
        }
        default: throw new Error("Unexpected stage " + req.stage);
      }
    },
    async cleanupThread() {},
  };
  const orchestrator = new RemioOrchestrator({ store, runner, verifyFastPath: false });
  const { id, workdir } = await orchestrator.createThread({ projectPath, workspaceMode: "local", prompt: "执行", executionMode: "auto" });
  const thread = await orchestrator.waitForIdle(id);
  assert.equal(thread.status, "blocked_on_human", thread.error ?? undefined);
  function input(round: number) {
    return JSON.parse(readFileSync(path.join(workdir, ".remio", "inputs", "supervise-round-" + round + ".json"), "utf8"));
  }
  const inputs = [1, 2, 3].map(input);
  assert.deepEqual(inputs.map(i => i.snapshot.workerOutputTail), ["Worker 1", "Worker 2", "Worker 3"]);
  assert.deepEqual(inputs.map(i => i.progressDiff.status), ["no_baseline", "no_progress", "no_progress"]);
  assert.deepEqual(inputs.map(i => i.progressDiff.consecutiveNoProgressRounds), [0, 1, 2]);
  assert.deepEqual(inputs.map(i => i.progressDiff.stagnatedTwoRounds), [false, false, true]);
  assert.equal(inputs[0].previousDecision, undefined);
  assert.equal(inputs[1].previousDecision.action, "proceed_verify");
  assert.deepEqual(inputs[2].previousDecision, { action: "steer", reason: "Inspect result" });
  assert.match(inputs[2].previousVerification.summary, /退出码 7/);
  assert.deepEqual(inputs.map(i => [i.progressDiff.previousRound, i.progressDiff.currentRound]), [[null, 1], [1, 2], [2, 3]]);
  assert.deepEqual(inputs.map(i => i.progressDiff.comparable), [false, true, true]);
  for (const i of inputs) assert.match(i.verificationStatus, /Stage 3/);
  const proof = JSON.parse(readFileSync(thread.proofArtifacts[0].path, "utf8"));
  assert.equal(proof.verifyExitCode, 7);
  assert.equal(inputs[1].snapshot.verifyExitCode, null);
  assert.equal(inputs[1].progressDiff.verifyComparable, false);
  assert.equal(inputs[1].progressDiff.verifyChanged, false);
  assert.deepEqual(thread.previousSnapshot, inputs[1].snapshot);
  assert.equal(thread.consecutiveNoProgressRounds, 2);

  store.updateThread(id, { status: "supervising" });
  const resumed = new RemioOrchestrator({ store: new RemioStore(statePath), runner });
  resumed.recoverOnStartup();
  await resumed.resumeThread(id);
  const recovered = await resumed.waitForIdle(id);
  assert.equal(recovered.status, "blocked_on_human", recovered.error ?? undefined);
  assert.deepEqual(input(3), inputs[2]);
  assert.deepEqual(executed, [1, 2, 3]);
  assert.deepEqual(recovered.previousSnapshot, thread.previousSnapshot);
  assert.equal(recovered.consecutiveNoProgressRounds, 2);
});

test("tracked edits with identical stats and binary untracked edits use byte fingerprints", t => {
  const dir = temp(t);
  git(dir, "init");
  assert.equal(capture(dir, 1).headCommit, null);
  initProjectDir(dir, true);
  const tracked = path.join(dir, "中文 file");
  const untracked = path.join(dir, "untracked.bin");
  writeFileSync(tracked, "base\n");
  git(dir, "add", "--", "中文 file");
  git(dir, "commit", "-m", "base");
  mkdirSync(path.join(dir, ".remio-worktrees"));
  writeFileSync(path.join(dir, ".remio-worktrees", "ignored"), "ignore");
  writeFileSync(tracked, "edit\n");
  writeFileSync(untracked, Buffer.from([0xff, 0]));
  const first = capture(dir, 2);
  assert.equal(first.headCommit, git(dir, "rev-parse", "HEAD").trim());
  assert.deepEqual(first.fileFingerprints, { "中文 file": hash("sha256", "edit\n"), "untracked.bin": hash("sha256", Buffer.from([0xff, 0])) });
  writeFileSync(tracked, "next\n");
  const second = capture(dir, 3);
  assert.equal(second.diffStat, first.diffStat);
  const trackedEdit = compareSiteSnapshots(first, second, 2);
  assert.equal(trackedEdit.status, "progressed");
  assert.equal(trackedEdit.consecutiveNoProgressRounds, 0);
  assert.deepEqual(trackedEdit.modifiedFiles, ["中文 file"]);
  assert.deepEqual(trackedEdit.unchangedFiles, ["untracked.bin"]);
  writeFileSync(untracked, Buffer.from([0xfe, 0]));
  const third = capture(dir, 4);
  const binaryEdit = compareSiteSnapshots(second, third);
  assert.equal(binaryEdit.status, "progressed");
  assert.deepEqual(binaryEdit.modifiedFiles, ["untracked.bin"]);
  git(dir, "commit", "--allow-empty", "-m", "new head");
  const committed = capture(dir, 5);
  assert.equal(compareSiteSnapshots(third, committed).headChanged, true);
  assert.equal(compareSiteSnapshots(third, committed).status, "progressed");
  rmSync(tracked);
  rmSync(untracked);
  writeFileSync(path.join(dir, "added"), "");
  const last = capture(dir, 6);
  assert.equal(last.fileFingerprints?.["中文 file"], "DELETED");
  const delta = compareSiteSnapshots(committed, last);
  assert.deepEqual(delta.addedFiles, ["added"]);
  assert.deepEqual(delta.removedFiles, ["untracked.bin"]);
  assert.deepEqual(delta.modifiedFiles, ["中文 file"]);
  const legacy = { ...committed };
  delete legacy.headCommit;
  delete legacy.fileFingerprints;
  assert.equal(compareSiteSnapshots(legacy, committed).status, "unknown");
});

test("non-Git rounds need comparable evidence, and each verification field can show progress", t => {
  const dir = temp(t);
  const first = capture(dir, 1);
  const second = capture(dir, 2);
  const unknown = compareSiteSnapshots(first, second, 2);
  assert.equal(unknown.status, "unknown");
  assert.equal(unknown.comparable, false);
  assert.equal(unknown.consecutiveNoProgressRounds, 0);
  const verified = { ...first, verifyCommand: "check", verifyExitCode: 1, verifyOutputTail: "failed" };
  const next = { ...verified, round: 2 };
  assert.equal(compareSiteSnapshots(verified, next).status, "no_progress");
  for (const change of [{ verifyCommand: "other" }, { verifyExitCode: 0 }, { verifyOutputTail: "different" }]) {
    const diff = compareSiteSnapshots(verified, { ...next, ...change });
    assert.equal(diff.status, "progressed");
    assert.equal(diff.verifyComparable, true);
    assert.equal(diff.verifyChanged, true);
  }
});
