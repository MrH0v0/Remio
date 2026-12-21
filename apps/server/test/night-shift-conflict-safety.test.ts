import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { NightShiftController } from "../src/night-shift.ts";
import { RemioOrchestrator } from "../src/orchestrator.ts";
import type { StageRunner, StageRunRequest } from "../src/orchestrator.ts";
import { createRemioServer } from "../src/server.ts";
import { RemioStore } from "../src/store.ts";
import type { NightShiftItemDraft } from "../src/types.ts";
import { commitWorktreeChanges, createThreadWorktree, discardThreadWorktree, git, initProjectDir } from "../src/worktree.ts";
import { gitBaseArgs } from "../src/worktree-hygiene.ts";

function setupRepo(t: TestContext) {
  const root = mkdtempSync(path.join(tmpdir(), "remio-ns-safety-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const projectPath = path.join(root, "repo");
  mkdirSync(projectPath);
  initProjectDir(projectPath, true);
  git(projectPath, "config", "user.name", "Test");
  git(projectPath, "config", "user.email", "test@example.com");
  mkdirSync(path.join(projectPath, "backend"), { recursive: true });
  writeFileSync(path.join(projectPath, "backend", "workflow.py"), "v0\n");
  writeFileSync(path.join(projectPath, "backend", "controller.py"), "c0\n");
  writeFileSync(path.join(projectPath, "shared.txt"), "base\n");
  writeFileSync(path.join(projectPath, "verify.cjs"), "process.exit(0);\n");
  git(projectPath, "add", ".");
  git(projectPath, "commit", "-m", "init");
  const store = new RemioStore(path.join(root, "state.json"));
  return { root, projectPath, store };
}

test("sibling touchedAreas fence injects forbidden zones and blocks cross-domain merge while preserving branch", async t => {
  const { projectPath, store } = setupRepo(t);
  const w1Gate = Promise.withResolvers<void>();
  const prompts = new Map<string, string>();
  const runner: StageRunner = {
    async runStage(req: StageRunRequest) {
      const thread = store.getThread(req.threadId)!;
      const itemId = thread.nightShiftItemId!;
      if (req.stage === "plan") {
        prompts.set(itemId, thread.prompt);
        return {
          outputText: JSON.stringify({
            summary: itemId, goals: [itemId], targetFiles: [], workerAgent: "codex-sol",
            nonGoals: [], doneChecks: ["ok"], verifyCommand: "node verify.cjs",
          }),
        };
      }
      if (req.stage === "execute") {
        if (itemId === "w2") {
          // Violate w1's exclusive touchedAreas and finish before w1.
          writeFileSync(path.join(req.workdir, "backend", "controller.py"), "c-from-w2\n");
          writeFileSync(path.join(req.workdir, "backend", "workflow.py"), "hijacked-by-w2\n");
        } else {
          await w1Gate.promise;
          writeFileSync(path.join(req.workdir, "backend", "workflow.py"), "clean-w1\n");
        }
        return { outputText: "done " + itemId };
      }
      if (req.stage === "review") {
        if (itemId === "w2") setTimeout(() => w1Gate.resolve(), 150);
        return {
          outputText: JSON.stringify({
            passed: true, humanSummary: "approved " + itemId,
            doneCheckResults: [{ index: 0, check: "ok", passed: true, evidence: "ok" }], findings: [],
          }),
        };
      }
      throw new Error("Unexpected stage: " + req.stage);
    },
    async cleanupThread() {},
  };
  const orchestrator = new RemioOrchestrator({ store, runner });
  const nightShift = new NightShiftController({ store, orchestrator, runner });
  const items: NightShiftItemDraft[] = [
    { id: "w1", title: "W1 Workflow", prompt: "Refactor workflow", touchedAreas: ["backend/workflow.py"] },
    { id: "w2", title: "W2 Controller", prompt: "Refactor controller", touchedAreas: ["backend/controller.py"] },
  ];
  const created = await nightShift.createNightShift({ projectPath, goal: "scope fence", autoStart: true, maxConcurrency: 2, items });
  const done = await nightShift.waitForIdle(created.id);

  // Construction fence injected sibling exclusive areas into both prompts.
  assert.match(prompts.get("w1")!, /backend\/controller\.py/);
  assert.match(prompts.get("w2")!, /backend\/workflow\.py/);

  const w1 = done.items.find(i => i.id === "w1")!;
  const w2 = done.items.find(i => i.id === "w2")!;
  assert.equal(w2.status, "merge_conflict");
  assert.match(w2.error!, /越界修改同批兄弟任务独占文件域.*backend\/workflow\.py.*w1/);
  assert.equal(done.consecutiveFailures, 0);

  // Preserved w2 branch and worktree are NOT discarded, and integrationBranch stays unpolluted so w1 succeeds cleanly.
  const w2Thread = store.getThread(w2.threadId!)!;
  assert.equal(w2Thread.status, "ready_to_merge");
  assert.equal(existsSync(w2Thread.workdir), true);
  assert.equal(w1.status, "completed");
  assert.equal(readFileSync(path.join(done.integrationWorkdir, "backend", "workflow.py"), "utf8").trim(), "clean-w1");
  assert.equal(readFileSync(path.join(done.integrationWorkdir, "backend", "controller.py"), "utf8").trim(), "c0");
});

test("reconcile-item REST endpoint creates reconciliation merge task, preserves branch on conflict, and unfreezes downstream", async t => {
  const { projectPath, store } = setupRepo(t);
  let reconcilePrompt = "";
  const runner: StageRunner = {
    async runStage(req: StageRunRequest) {
      const thread = store.getThread(req.threadId)!;
      const itemId = thread.nightShiftItemId!;
      const isReconcile = thread.title.startsWith("收口合并：");
      if (req.stage === "plan") {
        if (isReconcile) reconcilePrompt = thread.prompt;
        return {
          outputText: JSON.stringify({
            summary: thread.title, goals: [itemId], targetFiles: [], workerAgent: "codex-sol",
            nonGoals: [], doneChecks: ["ok"], verifyCommand: "node verify.cjs",
          }),
        };
      }
      if (req.stage === "execute") {
        if (isReconcile) {
          const match = /待收口保留分支：(\S+)/.exec(thread.prompt);
          assert.ok(match, "reconcile prompt must name preserved branch");
          // Simulate resolving conflict cleanly while preserving both integration and source branch work.
          try { git(req.workdir, "merge", "--no-ff", match[1]); } catch {
            writeFileSync(path.join(req.workdir, "shared.txt"), "a+b reconciled\n");
            git(req.workdir, "add", "shared.txt");
            git(req.workdir, "commit", "--no-edit");
          }
          return { outputText: "reconciled" };
        }
        if (req.round === 1) {
          writeFileSync(path.join(req.workdir, itemId + ".txt"), itemId + "\n");
          if (itemId === "a" || itemId === "b") {
            writeFileSync(path.join(req.workdir, "shared.txt"), itemId + "\n");
          }
        }
        return { outputText: "round " + req.round };
      }
      if (req.stage === "review") {
        return {
          outputText: JSON.stringify({
            passed: true, humanSummary: "reviewed " + thread.title,
            doneCheckResults: [{ index: 0, check: "ok", passed: true, evidence: "ok" }], findings: [],
          }),
        };
      }
      throw new Error("Unexpected stage: " + req.stage);
    },
    async cleanupThread() {},
  };
  const orchestrator = new RemioOrchestrator({ store, runner });
  const nightShift = new NightShiftController({ store, orchestrator, runner });
  const server = createRemioServer({ store, orchestrator, nightShift });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const port = (server.address() as AddressInfo).port;

  const created = await nightShift.createNightShift({
    projectPath, goal: "reconcile flow", autoStart: true, maxConcurrency: 2,
    items: [
      { id: "a", title: "Task A", prompt: "Build A", touchedAreas: ["a.txt"] },
      { id: "b", title: "Task B", prompt: "Build B", touchedAreas: ["b.txt"] },
      { id: "c", title: "Task C", prompt: "Depends on both", dependsOn: ["a", "b"], touchedAreas: ["c.txt"] },
    ],
  });
  const first = await nightShift.waitForIdle(created.id);
  const conflicted = first.items.find(i => i.status === "merge_conflict")!;
  assert.ok(conflicted, JSON.stringify(first.items));
  assert.equal(first.consecutiveFailures, 0);
  const dep = first.items.find(i => i.id === "c")!;
  assert.equal(dep.status, "skipped");
  assert.match(dep.error!, /待合并冲突/);
  const sourceThread = store.getThread(conflicted.threadId!)!;
  assert.equal(sourceThread.status, "ready_to_merge");
  assert.equal(existsSync(sourceThread.workdir), true);

  // Trigger one-click reconcile via REST API.
  const res = await fetch(`http://127.0.0.1:${port}/api/night-shifts/${created.id}/reconcile-item`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ itemId: conflicted.id }),
  });
  assert.equal(res.status, 200);
  const finalShift = await nightShift.waitForIdle(created.id);
  assert.deepEqual(finalShift.items.map(i => i.status), ["completed", "completed", "completed"]);
  assert.match(reconcilePrompt, new RegExp(sourceThread.branchName!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.equal(readFileSync(path.join(finalShift.integrationWorkdir, "shared.txt"), "utf8").trim(), "a+b reconciled");
  assert.equal(existsSync(path.join(finalShift.integrationWorkdir, "a.txt")), true);
  assert.equal(existsSync(path.join(finalShift.integrationWorkdir, "b.txt")), true);
  assert.equal(existsSync(path.join(finalShift.integrationWorkdir, "c.txt")), true);
  // Old preserved source worktree is cleaned up only AFTER reconciliation succeeds.
  assert.equal(existsSync(sourceThread.workdir), false);
});

test("Windows git invocations pass core.longpaths=true and cleanly remove deep >260-char worktrees", t => {
  if (process.platform === "win32") {
    assert.ok(gitBaseArgs.includes("core.longpaths=true"), "gitBaseArgs must enable core.longpaths on Windows");
  }
  const { projectPath } = setupRepo(t);
  const wt = createThreadWorktree(projectPath, "longpath-test", "deep");
  // Build a nested relative path whose full worktree path exceeds 270 characters.
  const deepDir = path.join(wt.worktreePath, "a".repeat(55), "b".repeat(55), "c".repeat(55), "d".repeat(55));
  mkdirSync(deepDir, { recursive: true });
  const deepFile = path.join(deepDir, "very-deep-nested-module-file.ts");
  assert.ok(deepFile.length > 265, "expected full path > 265 chars, got " + deepFile.length);
  writeFileSync(deepFile, "export const ok = true;\n");
  commitWorktreeChanges(wt.worktreePath, wt.baseBranch, "add deep path file");
  discardThreadWorktree(projectPath, wt.worktreePath, wt.branchName);
  assert.equal(existsSync(wt.worktreePath), false);
  assert.equal(git(projectPath, "branch", "--list", wt.branchName).trim(), "");
});
