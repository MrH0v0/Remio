import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { RemioOrchestrator } from "../src/orchestrator.ts";
import { startRemioServer } from "../src/server.ts";
import { RemioStore } from "../src/store.ts";
import { cleanupExternallyMergedWorktree, createThreadWorktree, git, initProjectDir, inspectMainWorkspaceStatus,
  mergeThreadWorktree, preflightMergeWorktree } from "../src/worktree.ts";
import type { DirtyMergeStrategy } from "../src/types.ts";

function repo(t: TestContext) {
  const dir = mkdtempSync(path.join(tmpdir(), "remio 合并 "));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, "repo");
  initProjectDir(root, true);
  git(root, "config", "core.autocrlf", "false");
  writeFileSync(path.join(root, "local"), "base");
  git(root, "add", "local");
  git(root, "commit", "-m", "base file");
  return root;
}

function fixture(t: TestContext) {
  const root = repo(t);
  const { worktreePath: wt, branchName: branch, baseBranch: base } = createThreadWorktree(root, "task");
  return { root, wt, branch, base,
    check: () => preflightMergeWorktree(root, wt, branch, base),
    merge: (dirtyStrategy?: DirtyMergeStrategy) => mergeThreadWorktree(root, wt, branch, base, "finish", { dirtyStrategy }),
    cleanup: () => cleanupExternallyMergedWorktree(root, wt, branch, base) };
}

for (const conflict of [false, true]) {
  test("stash_pop restores the exact index, working copy and prior stash after " + (conflict ? "merge conflict" : "merge"), t => {
    const { root, wt, check, merge } = fixture(t);
    const local = path.join(root, "local");
    writeFileSync(local, "unrelated old stash");
    git(root, "stash", "push", "-m", "previous");
    const priorStash = git(root, "stash", "list", "--format=%H");
    if (conflict) {
      writeFileSync(path.join(root, "incoming"), "on main");
      git(root, "add", "incoming");
      git(root, "commit", "-m", "advance main");
    }
    writeFileSync(local, "staged");
    git(root, "add", "local");
    writeFileSync(local, "working copy");
    writeFileSync(path.join(root, "scratch"), "untracked");
    writeFileSync(path.join(wt, "incoming"), "from task");
    const head = git(root, "rev-parse", "HEAD");
    assert.equal(check().canAutoStashMerge, true);
    const result = merge("stash_pop");
    assert.equal(result.merged, !conflict, result.message);
    assert.equal(git(root, "show", ":local"), "staged");
    assert.equal(readFileSync(local, "utf8"), "working copy");
    assert.equal(readFileSync(path.join(root, "scratch"), "utf8"), "untracked");
    assert.equal(git(root, "stash", "list", "--format=%H"), priorStash);
    if (conflict) {
      assert.deepEqual(result.conflictFiles, ["incoming"]);
      assert.equal(git(root, "rev-parse", "HEAD"), head);
      assert.equal(existsSync(path.join(root, ".git", "MERGE_HEAD")), false);
    }
  });
}

test("overlap blocks stash and reject, precommit protects untracked collisions", t => {
  const { root, wt, check, merge } = fixture(t);
  writeFileSync(path.join(root, "local"), "local work");
  git(wt, "mv", "local", "renamed");
  let result = check();
  assert.deepEqual(result.overlappingFiles, ["local"]);
  assert.equal(result.canMergeDirectly, false);
  assert.equal(result.canAutoStashMerge, false);
  assert.equal(result.canPreCommitMerge, true);
  const before = git(root, "rev-parse", "HEAD");
  assert.match(merge().message, /重叠.*local/);
  assert.equal(merge("stash_pop").merged, false);
  writeFileSync(path.join(root, "renamed"), "keep");
  result = check();
  assert.equal(result.canPreCommitMerge, false);
  assert.equal(merge("precommit").merged, false);
  assert.equal(git(root, "rev-parse", "HEAD"), before);
  assert.equal(git(root, "stash", "list"), "");
  assert.equal(readFileSync(path.join(root, "renamed"), "utf8"), "keep");
});

test("precommit leaves an untracked replacement at a staged deletion's path", t => {
  const { root, wt, merge } = fixture(t);
  git(root, "rm", "--cached", "local");
  writeFileSync(path.join(root, "local"), "untracked replacement");
  writeFileSync(path.join(wt, "incoming"), "task");
  const merged = merge("precommit");
  assert.equal(merged.merged, true, merged.message);
  assert.equal(git(root, "ls-tree", "HEAD^1", "local"), "");
  assert.equal(readFileSync(path.join(root, "local"), "utf8"), "untracked replacement");
  assert.deepEqual(inspectMainWorkspaceStatus(root).untrackedFiles, ["local"]);
});

test("managed merge preserves an already pending main workspace merge", t => {
  const { root, wt, check, merge } = fixture(t);
  git(root, "switch", "-c", "other");
  writeFileSync(path.join(root, "other"), "other work");
  git(root, "add", "other");
  git(root, "commit", "-m", "other");
  git(root, "switch", "main");
  git(root, "merge", "--no-ff", "--no-commit", "other");
  const pending = git(root, "rev-parse", "MERGE_HEAD");
  writeFileSync(path.join(wt, "incoming"), "task");
  assert.equal(check().canPreCommitMerge, false);
  assert.equal(merge("precommit").merged, false);
  assert.equal(git(root, "rev-parse", "MERGE_HEAD"), pending);
});

for (const mode of ["--ff-only", "--no-ff"]) {
  test("external " + mode + " merge requires a task commit and clean worktree", t => {
    const { root, wt, branch, check, cleanup } = fixture(t);
    assert.equal(check().externallyMerged, false);
    assert.throws(cleanup, /未确认/);
    git(root, "commit", "--allow-empty", "-m", "advance base");
    assert.equal(check().externallyMerged, false);
    if (mode === "--ff-only") git(wt, "rebase", "main");
    writeFileSync(path.join(wt, "result"), "task");
    git(wt, "add", "result");
    git(wt, "commit", "-m", "task change");
    assert.equal(check().externallyMerged, false);
    git(root, "merge", mode, "--no-edit", branch);
    assert.equal(check().externallyMerged, true);
    writeFileSync(path.join(wt, "new work"), "keep");
    assert.equal(check().externallyMerged, false);
    assert.throws(cleanup, /工作树/);
    assert.equal(readFileSync(path.join(wt, "new work"), "utf8"), "keep");
    rmSync(path.join(wt, "new work"));
    cleanup();
    assert.equal(existsSync(wt), false);
    assert.equal(git(root, "branch", "--list", branch), "");
    assert.equal(readFileSync(path.join(root, "result"), "utf8"), "task");
  });
}

test("stash restoration conflict reports the surviving stash after a successful merge", t => {
  const { root, wt, branch, merge } = fixture(t);
  writeFileSync(path.join(root, "local"), "my edits");
  writeFileSync(path.join(wt, "result"), "task");
  // A real post-merge hook changes the file only after preflight and merge.
  writeFileSync(path.join(root, ".git/hooks/post-merge"), "#!/bin/sh\nprintf 'hook edits' > local\n", { mode: 0o755 });
  const result = merge("stash_pop");
  assert.equal(result.merged, true, result.message);
  assert.ok(result.message.includes("remio: auto-stash before merge " + branch));
  assert.match(result.message, /stash@\{0\}/);
  assert.match(result.message, /git stash apply --index [0-9a-f]+/);
  assert.equal(git(root, "show", "stash@{0}:local"), "my edits");
});

test("HTTP preflight, dirty strategies and external sync preserve evidence and close the merge decision", async t => {
  const root = repo(t);
  const store = new RemioStore(path.join(path.dirname(root), "store.json"));
  const cleaned: string[] = [];
  const orchestrator = new RemioOrchestrator({ store, runner: {
    async runStage() { return { outputText: JSON.stringify({ summary: "task", goals: ["edit"], targetFiles: [],
      nonGoals: [], workerAgent: "codex-sol", doneChecks: ["verify"] }) }; },
    async cleanupThread(id) { cleaned.push(id); },
  } });
  const { url, server } = await startRemioServer({ port: 0 }, { store, orchestrator });
  t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  function api(id: string, action: string, body?: Record<string, unknown>) {
    return fetch(url + "/api/threads/" + id + "/" + action, body && { method: "POST", body: JSON.stringify(body) });
  }
  const local = path.join(root, "local");
  writeFileSync(local, "dirty");
  writeFileSync(path.join(root, "scratch"), "keep me");
  mkdirSync(path.join(root, ".remio"), { recursive: true });
  writeFileSync(path.join(root, ".remio/internal"), "private");
  assert.deepEqual(inspectMainWorkspaceStatus(root), { isDirty: true, currentBranch: "main",
    dirtyTrackedFiles: ["local"], untrackedFiles: ["scratch"] });
  const first = await orchestrator.createThread({ projectPath: root, prompt: "first" });
  assert.match(first.mainWorkspaceWarning!, /local/);
  assert.ok(first.timeline.some(event => event.kind === "info" && event.summary === first.mainWorkspaceWarning));
  await orchestrator.waitForIdle(first.id);
  store.updateThread(first.id, { status: "ready_to_merge" });
  writeFileSync(path.join(first.workdir, "result"), "task");
  const pre = (await (await api(first.id, "merge-preflight")).json()).preflight;
  assert.deepEqual(pre.dirtyTrackedFiles, ["local"]);
  assert.deepEqual(pre.overlappingFiles, []);
  assert.equal(pre.canAutoStashMerge, true);
  assert.equal(pre.canMergeDirectly, false);
  for (const body of [{ dirtyStrategy: "other" }, { dirtyStrategy: null }, { dirtyStrategy: 1 }, { precommitMessage: 1 }]) {
    assert.equal((await api(first.id, "merge", body)).status, 400);
  }
  assert.equal((await api(first.id, "sync-merge", { cleanupWorktree: "false" })).status, 400);
  assert.equal((await api(first.id, "sync-merge", {})).status, 400);
  assert.equal((await (await api(first.id, "merge", {})).json()).merge.merged, false);
  const merged = await (await api(first.id, "merge", { dirtyStrategy: "precommit", precommitMessage: "save local edits" })).json();
  assert.equal(merged.merge.merged, true, merged.merge.message);
  assert.equal(git(root, "log", "-1", "--format=%s", "HEAD^1").trim(), "save local edits");
  assert.equal(git(root, "show", "HEAD^1:local"), "dirty");
  assert.equal(readFileSync(path.join(root, "scratch"), "utf8"), "keep me");
  assert.deepEqual(inspectMainWorkspaceStatus(root).untrackedFiles, ["scratch"]);

  const second = await orchestrator.createThread({ projectPath: root, prompt: "second" });
  assert.equal(second.mainWorkspaceWarning ?? null, null);
  await orchestrator.waitForIdle(second.id);
  const proof = path.join(second.workdir, ".remio", "proof.txt");
  writeFileSync(proof, "evidence");
  store.addProofArtifact(second.id, { path: proof, kind: "report", label: "proof" });
  store.updateThread(second.id, { status: "ready_to_merge", pendingCardId: 42, pendingDecision: {
    cardId: 42, kind: "merge_confirm", options: ["merge"], createdAt: new Date().toISOString() } });
  git(second.workdir, "commit", "--allow-empty", "-m", "verified task");
  git(root, "merge", "--ff-only", second.branchName!);
  assert.equal((await (await api(second.id, "merge-preflight")).json()).preflight.externallyMerged, true);
  const synced = (await (await api(second.id, "sync-merge", {})).json()).thread;
  assert.equal(synced.status, "merged");
  assert.equal(synced.externallyMerged, true);
  assert.equal(synced.pendingCardId, null);
  assert.equal(synced.pendingDecision, null);
  assert.equal(readFileSync(synced.proofArtifacts[0].path, "utf8"), "evidence");
  assert.equal(existsSync(second.workdir), true);
  writeFileSync(path.join(second.workdir, "later"), "keep");
  assert.equal((await api(second.id, "sync-merge", { cleanupWorktree: true })).status, 400);
  rmSync(path.join(second.workdir, "later"));
  assert.equal((await api(second.id, "sync-merge", { cleanupWorktree: true })).status, 200);
  assert.equal(existsSync(second.workdir), false);
  assert.equal(git(root, "branch", "--list", second.branchName!), "");
  assert.deepEqual(cleaned, [first.id, second.id]);
});
