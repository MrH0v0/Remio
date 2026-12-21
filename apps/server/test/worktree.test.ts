import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { createThreadWorktree, detectRepo, discardThreadWorktree, getWorktreeDiff, initProjectDir, mergeThreadWorktree } from "../src/worktree.ts";

function fixture(t: TestContext) {
  const dir = mkdtempSync(path.join(tmpdir(), "remio 工作区 "));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, "repo");
}

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true }).trimEnd();
}

test("initialization detects nested repos and preserves existing history", t => {
  const dir = fixture(t);
  const absent = { isGitRepo: false, repoRoot: null, currentBranch: null };
  assert.deepEqual(detectRepo(dir), absent);
  assert.deepEqual(initProjectDir(dir, false), absent);
  git(dir, "init", "-b", "main");
  assert.equal(detectRepo(dir).currentBranch, "main");
  assert.throws(() => createThreadWorktree(dir, "a"), /base commit/);
  const info = initProjectDir(dir, true);
  assert.deepEqual(info, { isGitRepo: true, repoRoot: dir, currentBranch: "main" });
  mkdirSync(path.join(dir, "sub"));
  assert.deepEqual(initProjectDir(path.join(dir, "sub"), true), info);
  assert.equal(git(dir, "rev-list", "--count", "HEAD"), "1");
  assert.equal(git(dir, "log", "-1", "--format=%s"), "chore: init Remio workspace");
});

test("two active worktrees isolate edits and share idempotent Git excludes", t => {
  const dir = fixture(t);
  initProjectDir(dir, true);
  writeFileSync(path.join(dir, ".gitignore"), "*.log\n");
  git(dir, "add", ".gitignore");
  git(dir, "commit", "-m", "ignore logs");
  const a = createThreadWorktree(dir, "../TASK 1", "UI / Draft");
  const b = createThreadWorktree(dir, "task-2");
  assert.equal(a.branchName, "remio/task-1-ui-draft");
  assert.equal(a.worktreePath, path.join(dir, ".remio-worktrees", "task-1"));
  for (const wt of [a, b]) {
    assert.equal(wt.baseBranch, "main");
    assert.equal(git(wt.worktreePath, "branch", "--show-current"), wt.branchName);
  }
  writeFileSync(path.join(a.worktreePath, "only-a"), "a");
  assert.equal(existsSync(path.join(b.worktreePath, "only-a")), false);
  assert.equal(git(dir, "status", "--porcelain"), "");
  assert.equal(readFileSync(path.join(dir, ".gitignore"), "utf8"), "*.log\n");
  const lines = readFileSync(path.join(dir, ".git/info/exclude"), "utf8").split(/\r?\n/);
  for (const entry of [".remio/", ".remio-worktrees/"]) assert.equal(lines.filter(l => l === entry).length, 1);
});

test("diff summarizes committed, staged, unstaged and untracked changes without altering index", t => {
  const dir = fixture(t);
  initProjectDir(dir, true);
  writeFileSync(path.join(dir, "tracked"), "old\n");
  git(dir, "add", ".");
  git(dir, "commit", "-m", "base");
  const { worktreePath: wt } = createThreadWorktree(dir, "diff");
  // Advance baseBranch after branching; thread diff must only show thread changes (merge-base), never base additions as deletions.
  writeFileSync(path.join(dir, "newer-on-main.md"), "added later on main\n");
  git(dir, "add", "newer-on-main.md");
  git(dir, "commit", "-m", "advance main");
  writeFileSync(path.join(wt, "committed"), "one\n");
  git(wt, "add", ".");
  git(wt, "commit", "-m", "part one");
  writeFileSync(path.join(wt, "staged"), "two\n");
  git(wt, "add", "staged");
  writeFileSync(path.join(wt, "tracked"), "replacement\n");
  writeFileSync(path.join(wt, "新 file"), "界".repeat(18000) + "\n");
  mkdirSync(path.join(wt, ".remio"));
  writeFileSync(path.join(wt, ".remio", "private"), "metadata");
  const before = git(wt, "status", "--porcelain");
  const summary = getWorktreeDiff(wt, "main");
  assert.deepEqual(Object.fromEntries(summary.files.map(f => [f.path, f.status])), {
    committed: "added", staged: "added", tracked: "modified", "新 file": "untracked",
  });
  assert.equal(summary.totalAdditions, 4);
  assert.equal(summary.totalDeletions, 1);
  assert.match(summary.files.find(f => f.path === "tracked")!.patch, /\+replacement/);
  const patch = summary.files.find(f => f.status === "untracked")!.patch;
  assert.match(patch, /新 file/);
  assert.match(patch, /\.\.\. \[truncated\]$/);
  assert.ok(Buffer.byteLength(patch) <= 32768);
  assert.equal(git(wt, "status", "--porcelain"), before);
});

test("detached HEAD blocks worktree creation and merge before changing either checkout", t => {
  const dir = fixture(t);
  initProjectDir(dir, true);
  const tree = createThreadWorktree(dir, "detached");
  git(dir, "checkout", "--detach");
  assert.equal(detectRepo(dir).currentBranch, null);
  assert.throws(() => createThreadWorktree(dir, "other"), /游离 HEAD/);
  writeFileSync(path.join(tree.worktreePath, "成果"), "work");
  const before = git(tree.worktreePath, "status", "--porcelain");
  const result = mergeThreadWorktree(dir, tree.worktreePath, tree.branchName, tree.baseBranch, "merge");
  assert.equal(result.merged, false);
  assert.match(result.message, /游离 HEAD/);
  assert.equal(git(tree.worktreePath, "status", "--porcelain"), before);
  assert.equal(detectRepo(dir).currentBranch, null);
  git(dir, "switch", tree.baseBranch);
  git(tree.worktreePath, "checkout", "--detach");
  const detachedTask = mergeThreadWorktree(dir, tree.worktreePath, tree.branchName, tree.baseBranch, "merge");
  assert.equal(detachedTask.merged, false);
  assert.match(detachedTask.message, /任务工作树.*游离 HEAD/);
  assert.equal(git(tree.worktreePath, "status", "--porcelain"), before);
});

test("merge protects tracked edits and colliding untracked files, while preserving unrelated untracked files", t => {
  const dir = fixture(t);
  initProjectDir(dir, true);
  writeFileSync(path.join(dir, "tracked.txt"), "v1\n");
  git(dir, "add", "tracked.txt");
  git(dir, "commit", "-m", "add tracked");
  const { worktreePath: wt, branchName, baseBranch } = createThreadWorktree(dir, "merge");
  writeFileSync(path.join(wt, "result"), "done");
  const merge = () => mergeThreadWorktree(dir, wt, branchName, baseBranch, "finish");

  // 1. Tracked modification in base blocks merge and names the file.
  writeFileSync(path.join(dir, "tracked.txt"), "dirty\n");
  const refusedTracked = merge();
  assert.equal(refusedTracked.merged, false);
  assert.match(refusedTracked.message, /tracked\.txt/);
  assert.equal(readFileSync(path.join(dir, "tracked.txt"), "utf8"), "dirty\n");
  git(dir, "checkout", "--", "tracked.txt");

  // 2. Colliding untracked file in base blocks merge and preserves the file.
  writeFileSync(path.join(dir, "result"), "keep-local");
  const refusedCollide = merge();
  assert.equal(refusedCollide.merged, false);
  assert.deepEqual(refusedCollide.conflictFiles, ["result"]);
  assert.equal(readFileSync(path.join(dir, "result"), "utf8"), "keep-local");
  rmSync(path.join(dir, "result"));

  // 3. Unrelated untracked file in base is preserved untouched during merge.
  writeFileSync(path.join(dir, "user-scratch"), "keep");
  const merged = merge();
  assert.equal(merged.merged, true);
  assert.equal(merged.commitHash, git(dir, "rev-parse", "HEAD"));
  assert.equal(git(dir, "log", "-1", "--format=%P").split(" ").length, 2);
  assert.equal(readFileSync(path.join(dir, "result"), "utf8"), "done");
  assert.equal(readFileSync(path.join(dir, "user-scratch"), "utf8"), "keep");
  assert.equal(existsSync(wt), false);
  assert.equal(git(dir, "branch", "--list", branchName), "");
});

test("merge skips an empty commit when a staged edit was reverted on disk", t => {
  const dir = fixture(t);
  initProjectDir(dir, true);
  writeFileSync(path.join(dir, "tracked"), "base");
  git(dir, "add", ".");
  git(dir, "commit", "-m", "base");
  const before = git(dir, "rev-parse", "HEAD");
  const { worktreePath: wt, branchName, baseBranch } = createThreadWorktree(dir, "reverted");
  writeFileSync(path.join(wt, "tracked"), "partial");
  git(wt, "add", "tracked");
  writeFileSync(path.join(wt, "tracked"), "base");
  const result = mergeThreadWorktree(dir, wt, branchName, baseBranch, "finish");
  assert.equal(result.merged, true);
  assert.equal(result.commitHash, before);
  assert.equal(readFileSync(path.join(dir, "tracked"), "utf8"), "base");
});

test("conflicting merge aborts cleanly and discard is repeatable", t => {
  const dir = fixture(t);
  initProjectDir(dir, true);
  const { worktreePath: wt, branchName, baseBranch } = createThreadWorktree(dir, "conflict");
  writeFileSync(path.join(dir, "same"), "main");
  git(dir, "add", ".");
  git(dir, "commit", "-m", "main change");
  const before = git(dir, "rev-parse", "HEAD");
  writeFileSync(path.join(wt, "same"), "thread");
  const result = mergeThreadWorktree(dir, wt, branchName, baseBranch, "thread change");
  assert.equal(result.merged, false);
  assert.deepEqual(result.conflictFiles, ["same"]);
  assert.equal(git(dir, "rev-parse", "HEAD"), before);
  assert.equal(git(dir, "status", "--porcelain"), "");
  assert.equal(existsSync(path.join(dir, ".git/MERGE_HEAD")), false);
  assert.equal(readFileSync(path.join(dir, "same"), "utf8"), "main");
  writeFileSync(path.join(wt, "more"), "temp");
  discardThreadWorktree(dir, wt, branchName);
  discardThreadWorktree(dir, wt, branchName);
  assert.equal(existsSync(wt), false);
  assert.equal(git(dir, "branch", "--list", branchName), "");
});
