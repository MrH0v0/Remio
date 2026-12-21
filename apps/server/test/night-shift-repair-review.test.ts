import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { acceptIntegrationRepairReview, NightShiftController } from "../src/night-shift.ts";
import { RemioOrchestrator } from "../src/orchestrator.ts";
import type { StageRunner, StageRunRequest } from "../src/orchestrator.ts";
import { RemioStore } from "../src/store.ts";
import { git, initProjectDir } from "../src/worktree.ts";

function tempDir(t: TestContext) {
  const root = mkdtempSync(path.join(tmpdir(), "remio-repair-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  return root;
}

test("concurrent queue skips clean rebases, reports accepted repairs and refuses destructive repairs", async t => {
  const root = tempDir(t);
  const repo = path.join(root, "repo");
  initProjectDir(repo, true);
  writeFileSync(path.join(repo, "verify.cjs"), [
    'const fs = require("node:fs");',
    'const id = process.argv[2];',
    'fs.accessSync(id + ".txt");',
    'if (id !== "clean" && fs.existsSync("peer.txt") && !fs.existsSync(id + ".fix")) process.exit(19);',
    'if (fs.existsSync(id + ".fix")) fs.writeFileSync(id + ".verified", "verified repair\\n");',
  ].join("\n"));
  git(repo, "add", "verify.cjs");
  git(repo, "commit", "-m", "add task verification");
  const store = new RemioStore(path.join(root, "state.json"));
  const repairs: string[] = [];
  const reviews: string[] = [];
  const oldSummary = "Initial review";
  const newSummary = "Repair preserves the peer delivery";
  const check = "The task file exists";
  let reviewedHead = "";
  let peerHead = "";
  const runner = {
    async runStage(req: StageRunRequest) {
      const child = store.getThread(req.threadId)!;
      const id = child.nightShiftItemId!;
      if (req.stage === "plan") return { outputText: JSON.stringify({
        summary: "Deliver " + id, goals: ["Create " + id + ".txt"], doneChecks: [check],
        targetFiles: [id + ".txt"], nonGoals: [], workerAgent: "codex-sol", verifyCommand: "node verify.cjs " + id,
      }) };
      if (req.stage === "execute") {
        if (req.round === 1) writeFileSync(path.join(req.workdir, id + ".txt"), id + "\n");
        else {
          repairs.push(id);
          writeFileSync(path.join(req.workdir, id + ".fix"), "integration fix\n");
          if (id === "reject") unlinkSync(path.join(req.workdir, "peer.txt"));
        }
        return { outputText: "done" };
      }
      if (req.stage === "supervise") return { outputText: JSON.stringify({ action: "proceed_verify", reason: "ok" }) };
      assert.equal(req.stage, "review");
      if (req.round === 1) {
        // Land a peer delivery after all three children fork, before any can merge.
        if (!peerHead) {
          assert.equal(store.listThreads().length, 3);
          const target = store.getNightShift(child.nightShiftId!)!.integrationWorkdir;
          writeFileSync(path.join(target, "peer.txt"), "peer delivery\n");
          git(target, "add", "peer.txt");
          git(target, "commit", "-m", "deliver peer change");
          peerHead = git(target, "rev-parse", "HEAD").trim();
        }
        return { outputText: JSON.stringify({ passed: true, humanSummary: oldSummary, findings: [],
          doneCheckResults: [{ index: 0, check, passed: true, evidence: "verify.cjs" }] }) };
      }
      reviews.push(id);
      const head = git(req.workdir, "rev-parse", "HEAD").trim();
      const recent = git(req.workdir, "log", "-n", "5", "--oneline", child.baseBranch!).trimEnd();
      assert.equal(req.round, child.rounds + 1);
      assert.equal(req.agent, "gemini-neon");
      assert.equal(req.resume, false);
      assert.equal(req.outputFilePath, path.join(child.workdir, ".remio", "outputs", "integration-repair-review.json"));
      for (const evidence of [head, recent, "Deliver " + id, "Create " + id + ".txt", check, "+integration fix", "+verified repair"]) {
        assert.ok(req.prompt.includes(evidence), "missing evidence: " + evidence);
      }
      assert.equal(git(req.workdir, "status", "--porcelain"), "");
      const lostPeer = !existsSync(path.join(req.workdir, "peer.txt"));
      if (lostPeer) assert.match(req.prompt, /^-peer delivery$/m);
      else reviewedHead = head;
      writeFileSync(req.outputFilePath, JSON.stringify({ passed: true,
        humanSummary: lostPeer ? "Sibling delivery removed" : newSummary,
        findings: lostPeer ? [{ severity: "blocking" }] : [],
      }));
      return { outputText: "see review file" };
    },
    async cleanupThread() {},
  };
  const orchestrator = new RemioOrchestrator({ store, runner });
  const controller = new NightShiftController({ store, runner, orchestrator });
  const created = await controller.createNightShift({
    projectPath: repo, goal: "Deliver three changes", maxConcurrency: 3,
    items: ["clean", "repair", "reject"].map(id => ({ id, prompt: "deliver " + id, touchedAreas: [id + ".txt"] })),
  });
  const shift = await controller.waitForIdle(created.id);
  assert.equal(shift.peakConcurrency, 3);
  const [clean, repair, reject] = shift.items;
  assert.deepEqual([clean.error, repair.error], [null, null]);
  assert.deepEqual(repairs.sort(), ["reject", "repair"]);
  assert.deepEqual(reviews.sort(), ["reject", "repair"]);
  assert.equal(clean.status, "completed");
  assert.equal(clean.summary, oldSummary);
  const target = shift.integrationWorkdir;
  git(target, "merge-base", "--is-ancestor", peerHead, clean.commitHash + "^2");
  assert.equal(repair.status, "completed");
  assert.equal(repair.summary, newSummary);
  assert.equal(git(target, "rev-parse", repair.commitHash + "^2").trim(), reviewedHead);
  const report = readFileSync(shift.reportPath!, "utf8");
  assert.ok(report.includes("**" + repair.title + "** `" + repair.commitHash!.slice(0, 7) + "`\n   - " + newSummary));
  assert.equal(reject.status, "merge_conflict");
  assert.equal(existsSync(store.getThread(reject.threadId!)!.workdir), true);
  assert.match(reject.error!, /复审未通过：Sibling delivery removed/);
  assert.equal(reject.commitHash, null);
  assert.equal(existsSync(path.join(target, "reject.txt")), false);
  assert.equal(readFileSync(path.join(target, "peer.txt"), "utf8").trim(), "peer delivery");
  assert.equal(git(target, "rev-list", "--first-parent", "--count", peerHead + "..HEAD").trim(), "2");
});

test("review receipts reject malformed results, both blocking fields and changes after review", t => {
  const workdir = tempDir(t);
  const { currentBranch: branchName } = initProjectDir(workdir, true);
  const head = git(workdir, "rev-parse", "HEAD").trim();
  const outputFilePath = path.join(workdir, "absent.json");
  const accept = (outputText: string) => acceptIntegrationRepairReview({ workdir, branchName }, { head, outputFilePath, outputText });
  const valid = { passed: true, humanSummary: "Reviewed", findings: [] };
  assert.throws(() => accept("invalid JSON"), /Invalid or missing JSON/);
  for (const patch of [{ passed: false }, { passed: "true" }, { findings: [{ severity: "blocking" }] }, { findings: [{ level: "blocking" }] }]) {
    assert.throws(() => accept(JSON.stringify({ ...valid, ...patch })), /复审未通过/);
  }
  for (const patch of [{ humanSummary: " " }, { humanSummary: 42 }, { findings: {} }]) {
    assert.throws(() => accept(JSON.stringify({ ...valid, ...patch })), /复审结果无效/);
  }
  const receipt = JSON.stringify(valid);
  assert.equal(accept(receipt), "Reviewed");
  writeFileSync(path.join(workdir, "late.txt"), "unreviewed\n");
  assert.throws(() => accept(receipt), /复审后工作树或 HEAD 已变更/);
  git(workdir, "add", "late.txt");
  git(workdir, "commit", "-m", "post-review change");
  assert.throws(() => accept(receipt), /复审后工作树或 HEAD 已变更/);
});

test("night shift optional reviewAgent propagates to child thread review", async t => {
  const dir = tempDir(t);
  const repo = path.join(dir, "repo");
  initProjectDir(repo, true);
  const store = new RemioStore(path.join(dir, "state.json"));
  const reviewAgents: string[] = [];
  const runner: StageRunner = {
    async runStage(req) {
      if (req.stage === "plan") {
        return { outputText: JSON.stringify({
          summary: "Deliver", goals: ["create file"], targetFiles: ["out.txt"],
          workerAgent: "codex-astra", nonGoals: [], doneChecks: ["out.txt exists"],
          verifyCommand: 'node -e "require(\'node:fs\').accessSync(\'out.txt\')"',
        }) };
      }
      if (req.stage === "execute") {
        writeFileSync(path.join(req.workdir, "out.txt"), "ok\n");
        return { outputText: "done" };
      }
      if (req.stage === "supervise") return { outputText: JSON.stringify({ action: "proceed_verify", reason: "ok" }) };
      assert.equal(req.stage, "review");
      reviewAgents.push(req.agent);
      return { outputText: JSON.stringify({
        passed: true, humanSummary: "reviewed by max", findings: [],
        doneCheckResults: [{ index: 0, check: "out.txt exists", passed: true, evidence: "out.txt" }],
      }) };
    },
    async cleanupThread() {},
  };
  const orchestrator = new RemioOrchestrator({ store, runner });
  const controller = new NightShiftController({ store, runner, orchestrator });
  const created = await controller.createNightShift({
    projectPath: repo, goal: "Use Astra Max reviewer", reviewAgent: "codex-astra-max",
    items: [{ id: "one", prompt: "create out.txt", touchedAreas: ["out.txt"] }],
  });
  const shift = await controller.waitForIdle(created.id);
  assert.equal(shift.status, "completed");
  assert.equal(shift.reviewAgent, "codex-astra-max");
  assert.equal(store.getThread(shift.items[0].threadId!)?.reviewAgent, "codex-astra-max");
  assert.deepEqual(reviewAgents, ["codex-astra-max"]);
});
