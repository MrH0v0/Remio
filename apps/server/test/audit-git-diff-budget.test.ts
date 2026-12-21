import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import {
  cleanupExternallyMergedWorktree, createThreadWorktree, discardThreadWorktree, getWorktreeDiff, git,
  initProjectDir, mergeThreadWorktree, mergeWorktreeIntoTargetWorktree, preflightMergeWorktree,
} from "../src/worktree.ts";

function repository(t: TestContext) {
  const dir = mkdtempSync(path.join(tmpdir(), "remio F07 F26 "));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const root = path.join(dir, "仓库");
  initProjectDir(root, true);
  git(root, "config", "core.autocrlf", "false");
  return root;
}

function traceGit<T>(root: string, operation: () => T) {
  const trace = path.join(root, ".git", "audit-trace.jsonl");
  writeFileSync(trace, "");
  const saved = process.env.GIT_TRACE2_EVENT;
  process.env.GIT_TRACE2_EVENT = trace;
  try {
    const result = operation();
    const starts = readFileSync(trace, "utf8").trimEnd().split(/\r?\n/).map(line => JSON.parse(line))
      .filter(event => event.event === "start");
    return { result, commands: starts.map(event => event.argv as string[]) };
  } finally {
    if (saved === undefined) delete process.env.GIT_TRACE2_EVENT;
    else process.env.GIT_TRACE2_EVENT = saved;
  }
}

test("dirty preflight uses names only and 500 tracked changes share one stat and patch read", t => {
  const root = repository(t);
  const names = Array.from({ length: 500 }, (_, i) => "文件 " + String(i).padStart(3, "0"));
  const oldName = "01 原 文件", newName = "01 新 文件", removed = "02 删除", binary = "03 二进制";
  const untracked = "新增 路径";
  const original = Array.from({ length: 20 }, (_, i) => "original " + i + "\n").join("");
  writeFileSync(path.join(root, oldName), original);
  writeFileSync(path.join(root, removed), "delete\nme\n");
  writeFileSync(path.join(root, binary), Buffer.from([0, 1, 2]));
  for (const file of names) writeFileSync(path.join(root, file), "old " + file + "\n");
  git(root, "add", ".");
  git(root, "commit", "-m", "base files");
  const { worktreePath: wt, branchName, baseBranch } = createThreadWorktree(root, "diff-budget");
  const diff = () => getWorktreeDiff(wt, baseBranch);
  git(wt, "mv", oldName, newName);
  writeFileSync(path.join(wt, newName), original + "renamed\n");
  const small = traceGit(root, diff);
  rmSync(path.join(wt, removed));
  writeFileSync(path.join(wt, binary), Buffer.from([0, 3, 4]));
  writeFileSync(path.join(wt, untracked), "one\ntwo\nthree\n");
  for (const [i, file] of names.entries()) {
    writeFileSync(path.join(wt, file), file + "\n" + "界".repeat(i === 0 ? 16_000 : 320) + "\n");
  }
  for (const file of [oldName, newName, removed, untracked + "无关"]) writeFileSync(path.join(root, file), "local\n");
  mkdirSync(path.join(root, untracked));
  writeFileSync(path.join(root, untracked, "子文件"), "local\n");
  const started = performance.now();
  const preflight = traceGit(root, () => preflightMergeWorktree(root, wt, branchName, baseBranch));
  assert.deepEqual(preflight.result.overlappingFiles.sort(), [oldName, newName, removed, untracked + "/子文件"].sort());
  const preflightDiffs = preflight.commands.filter(args => args.includes("diff"));
  assert.equal(preflightDiffs.length, 1);
  assert.ok(preflightDiffs[0].includes("--name-status") && preflightDiffs[0].includes("-z") && preflightDiffs[0].includes("--find-renames"));
  assert.ok(preflight.commands.some(args => args.includes("ls-files") && args.includes("--others") && args.includes("-z")));
  const large = traceGit(root, diff);
  for (const scan of [small, large]) {
    const commands = scan.commands.filter(args => args.includes("diff") && !args.includes("--no-index"));
    assert.equal(commands.length, 3);
    assert.equal(commands.filter(args => args.includes("--numstat") && args.includes("-z") && args.includes("--find-renames")).length, 1);
    assert.equal(commands.filter(args => args.includes("--patch")).length, 1);
  }
  const { files, totalAdditions, totalDeletions } = large.result;
  const byPath = new Map(files.map(file => [file.path, file]));
  assert.equal(files.length, 504);
  for (const file of names) {
    const item = byPath.get(file)!;
    assert.deepEqual([item.status, item.additions, item.deletions], ["modified", 2, 1]);
  }
  for (const [name, status, additions, deletions] of [
    [newName, "renamed", 1, 0], [removed, "deleted", 0, 2], [binary, "modified", 0, 0], [untracked, "untracked", 3, 0],
  ] as const) {
    const item = byPath.get(name)!;
    assert.deepEqual([item.status, item.additions, item.deletions], [status, additions, deletions]);
  }
  assert.equal(totalAdditions, 1004);
  assert.equal(totalDeletions, 502);
  assert.equal(byPath.get(newName)!.previousPath, oldName);
  assert.match(byPath.get(newName)!.patch, /\+renamed\n$/);
  assert.match(byPath.get(binary)!.patch, /Binary files/);
  assert.match(byPath.get(removed)!.patch, /-delete\n-me\n$/);
  assert.match(byPath.get(names[0])!.patch, /\[truncated\]$/);
  assert.ok(files.some(file => file.patch === "[omitted]"));
  assert.ok(files.every(file => file.patch && Buffer.byteLength(file.patch) <= 32 * 1024 && !file.patch.includes("\uFFFD")));
  const bytes = files.reduce((sum, file) => sum + Buffer.byteLength(file.patch), 0);
  assert.ok(bytes <= 256 * 1024, "patch bytes with markers: " + bytes);
  t.diagnostic(`504 paths, 3 tracked diff calls, ${bytes} patch bytes, preflight and diff ${Math.round(performance.now() - started)} ms`);
});

// FileShare.Read lets Git inspect the file but denies deletion until the handle closes.
async function holdFile(file: string) {
  const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
    "$ErrorActionPreference='Stop'; $f=[IO.File]::Open($env:REMIO_HELD_FILE,'Open','Read','Read'); " +
    "try { [Console]::WriteLine('ready'); [Console]::ReadLine() | Out-Null } finally { $f.Dispose() }"],
  { windowsHide: true, env: { ...process.env, REMIO_HELD_FILE: file }, stdio: ["pipe", "pipe", "pipe"] });
  const closed = once(child, "close");
  try {
    const ready = await Promise.race([once(child.stdout, "data").then(([chunk]) => String(chunk).trim()), closed.then(() => "exited")]);
    assert.equal(ready, "ready", "acquire Windows file handle");
  } catch (error) {
    child.stdin.end();
    throw error;
  }
  return async () => {
    child.stdin.end("\n");
    const [code] = await closed;
    assert.equal(code, 0);
  };
}

for (const integration of [false, true]) {
  test("merged " + (integration ? "integration" : "main") + " worktree reports a held directory and retries cleanup independently", async t => {
    const root = repository(t);
    const target = integration ? createThreadWorktree(root, "integration") : { worktreePath: root, branchName: "main" };
    const tree = createThreadWorktree(root, "source", undefined, target.branchName);
    const peer = createThreadWorktree(root, "peer");
    writeFileSync(path.join(peer.worktreePath, "私有改动"), "keep");
    // A global prune would silently unregister this independent, temporarily unavailable checkout.
    const offline = createThreadWorktree(root, "offline");
    renameSync(offline.worktreePath, path.join(path.dirname(root), "offline"));
    writeFileSync(path.join(tree.worktreePath, "合入结果"), "merged");
    const held = path.join(tree.worktreePath, ".remio", "held");
    mkdirSync(path.dirname(held), { recursive: true });
    writeFileSync(held, "busy");
    let release: () => Promise<void>;
    if (process.platform === "win32") release = await holdFile(held);
    else {
      git(root, "worktree", "lock", "--reason", "in use", tree.worktreePath);
      release = async () => { git(root, "worktree", "unlock", tree.worktreePath); };
    }
    let commit: string;
    try {
      const result = integration
        ? mergeWorktreeIntoTargetWorktree(root, target.worktreePath, target.branchName, tree.worktreePath, tree.branchName, "merge")
        : mergeThreadWorktree(root, tree.worktreePath, tree.branchName, target.branchName, "merge");
      commit = git(target.worktreePath, "rev-parse", "HEAD").trimEnd();
      assert.equal(result.merged, true, result.message);
      assert.equal(result.commitHash, commit);
      assert.equal(git(root, "rev-parse", commit + "^2"), git(root, "rev-parse", tree.branchName));
      assert.ok(result.message.includes(tree.worktreePath) && result.message.includes(tree.branchName), result.message);
      assert.match(result.message, /清理未完成.*单独重试清理/);
      assert.ok(existsSync(held));
    } finally {
      await release();
    }
    assert.throws(() => discardThreadWorktree(root, peer.worktreePath, tree.branchName), /其他工作树/);
    if (!existsSync(path.join(tree.worktreePath, ".git"))) {
      const original = path.join(path.dirname(root), "原残留");
      renameSync(tree.worktreePath, original);
      mkdirSync(tree.worktreePath);
      const replacement = path.join(tree.worktreePath, "他人文件");
      writeFileSync(replacement, "keep");
      assert.throws(() => cleanupExternallyMergedWorktree(root, tree.worktreePath, tree.branchName, target.branchName), /未确认|无法确认/);
      assert.equal(readFileSync(replacement, "utf8"), "keep");
      renameSync(tree.worktreePath, path.join(path.dirname(root), "替换目录"));
      renameSync(original, tree.worktreePath);
    }
    const retry = traceGit(root, () => cleanupExternallyMergedWorktree(root, tree.worktreePath, tree.branchName, target.branchName));
    assert.ok(!retry.commands.some(args => args.includes("merge") || args.includes("prune")));
    assert.ok(!existsSync(tree.worktreePath));
    assert.equal(git(root, "branch", "--list", tree.branchName), "");
    assert.equal(git(target.worktreePath, "rev-parse", "HEAD").trimEnd(), commit);
    assert.equal(readFileSync(path.join(target.worktreePath, "合入结果"), "utf8"), "merged");
    assert.equal(readFileSync(path.join(peer.worktreePath, "私有改动"), "utf8"), "keep");
    const registrations = git(root, "worktree", "list", "--porcelain", "-z");
    assert.ok(registrations.includes("branch refs/heads/" + offline.branchName + "\0"));
    assert.ok(registrations.includes("branch refs/heads/" + peer.branchName + "\0"));
    assert.ok(!registrations.includes("branch refs/heads/" + tree.branchName + "\0"));
  });
}

test("a locked branch ref leaves only branch cleanup to retry", t => {
  const root = repository(t);
  const tree = createThreadWorktree(root, "ref-lock");
  writeFileSync(path.join(tree.worktreePath, "成果"), "done");
  git(tree.worktreePath, "add", ".");
  git(tree.worktreePath, "commit", "-m", "task");
  const lock = path.join(root, ".git", "refs", "heads", tree.branchName + ".lock");
  writeFileSync(lock, "busy");
  const result = mergeThreadWorktree(root, tree.worktreePath, tree.branchName, tree.baseBranch, "merge");
  assert.equal(result.merged, true);
  assert.equal(result.commitHash, git(root, "rev-parse", "HEAD").trimEnd());
  assert.ok(result.message.includes(tree.branchName) && result.message.includes(tree.worktreePath));
  assert.match(result.message, /清理未完成/);
  assert.equal(existsSync(tree.worktreePath), false);
  assert.ok(git(root, "branch", "--list", tree.branchName).includes(tree.branchName));
  rmSync(lock);
  cleanupExternallyMergedWorktree(root, tree.worktreePath, tree.branchName, tree.baseBranch);
  assert.equal(git(root, "branch", "--list", tree.branchName), "");
  assert.equal(result.commitHash, git(root, "rev-parse", "HEAD").trimEnd());
});
