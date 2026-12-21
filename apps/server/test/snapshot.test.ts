import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { captureSiteSnapshot, defaultVerifyTimeoutMs, resolveVerifyTimeoutMs } from "../src/snapshot.ts";
import { initProjectDir } from "../src/worktree.ts";

function options(t: TestContext) {
  const workdir = mkdtempSync(path.join(tmpdir(), "remio snapshot "));
  t.after(() => rmSync(workdir, { recursive: true, force: true }));
  return { workdir, round: 2, workerAgent: "codex-sol" as const, workerOutput: "prefix" + "a".repeat(4000) };
}

test("non-git snapshot keeps worker tail and persists the returned data", t => {
  const opts = options(t);
  const snapshot = captureSiteSnapshot(opts);
  assert.equal(snapshot.isGitRepo, false);
  assert.equal(snapshot.branch, null);
  assert.deepEqual(snapshot.changedFiles, []);
  assert.equal(snapshot.diffPatchPreview, "");
  assert.equal(snapshot.gitStatusShort, "");
  assert.equal(snapshot.diffStat, "");
  assert.equal(snapshot.verifyExitCode, null);
  assert.equal(snapshot.workerOutputTail, "a".repeat(4000));
  const dir = path.join(opts.workdir, ".remio/snapshots");
  assert.deepEqual(readdirSync(dir), ["round-2.json"]);
  assert.deepEqual(JSON.parse(readFileSync(path.join(dir, "round-2.json"), "utf8")), snapshot);
});

test("git snapshot reports staged, modified and individual untracked paths", t => {
  const opts = options(t);
  const dir = opts.workdir;
  initProjectDir(dir, true);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", windowsHide: true });
  writeFileSync(path.join(dir, "tracked"), "old\n");
  git("add", ".");
  git("commit", "-m", "base");
  writeFileSync(path.join(dir, "tracked"), "x".repeat(7000));
  writeFileSync(path.join(dir, "中文"), "new");
  writeFileSync(path.join(dir, "staged"), "new");
  git("add", "staged");
  mkdirSync(path.join(dir, "nested"));
  writeFileSync(path.join(dir, "nested/中文 file"), "new");
  captureSiteSnapshot(opts);
  const snap = captureSiteSnapshot(opts);
  assert.equal(snap.branch, "main");
  assert.equal(snap.isGitRepo, true);
  assert.deepEqual(snap.changedFiles.sort(), ["nested/中文 file", "staged", "tracked", "中文"]);
  assert.match(snap.gitStatusShort, /\?\? 中文/);
  assert.match(snap.gitStatusShort, / M tracked/);
  assert.match(snap.diffStat, /tracked/);
  assert.equal(snap.diffPatchPreview.length, 6000);
  assert.match(snap.diffPatchPreview, /-old/);
});

test("verification preserves stdout and stderr order, last 60 lines and exit status", t => {
  const opts = options(t);
  const verifyCommand = process.platform === "win32"
    ? "1..75 | ForEach-Object { [Console]::WriteLine($_) }; [Console]::Error.WriteLine('err'); [Console]::WriteLine('last'); exit 7"
    : "i=1; while [ $i -le 75 ]; do echo $i; i=$((i+1)); done; echo err >&2; echo last; exit 7";
  const snap = captureSiteSnapshot({ ...opts, verifyCommand, persistDir: opts.workdir });
  assert.equal(snap.verifyExitCode, 7);
  const lines = snap.verifyOutputTail.split("\n");
  assert.equal(lines.length, 60);
  assert.equal(lines[0], "18");
  assert.deepEqual(lines.slice(-2), ["err", "last"]);
  assert.deepEqual(JSON.parse(readFileSync(path.join(opts.workdir, "round-2.json"), "utf8")), snap);
});

test("verification caps successful output, preserves quoted multi-statement commands, supports && chaining, and reports timeout", t => {
  const opts = options(t);
  const success = captureSiteSnapshot({ ...opts, verifyCommand: 'node -e "const n = 5000; console.log(\'x\'.repeat(n))"' });
  assert.equal(success.verifyExitCode, 0);
  assert.equal(success.verifyOutputTail, "x".repeat(4000));
  const chainOk = captureSiteSnapshot({ ...opts, verifyCommand: 'node -e "console.log(\'a && b\')" && node -e "console.log(\'second\')"' });
  assert.equal(chainOk.verifyExitCode, 0);
  assert.equal(chainOk.verifyOutputTail, "a && b\nsecond");
  const chainStop = captureSiteSnapshot({ ...opts, verifyCommand: 'node -e "process.exit(3)" && node -e "console.log(\'never\')"' });
  assert.equal(chainStop.verifyExitCode, 3);
  assert.doesNotMatch(chainStop.verifyOutputTail, /never/);
  const timeout = captureSiteSnapshot({ ...opts, timeoutMs: 100, verifyCommand: process.platform === "win32" ? "Start-Sleep 3" : "exec sleep 3" });
  assert.equal(timeout.verifyExitCode, 124);
  assert.match(timeout.verifyOutputTail, /验证命令超时/);
  assert.ok(timeout.verifyOutputTail.length <= 4000);
});

test("verification retains complete UTF-8 and surrogate pairs in a long Chinese tail", t => {
  const opts = options(t);
  const command = process.platform === "win32" ? "[Console]::Write(('测' * 15001) + '😀' + ('界' * 3999))"
    : 'node -e "process.stdout.write(\'测\'.repeat(15001) + \'😀\' + \'界\'.repeat(3999))"';
  const snap = captureSiteSnapshot({ ...opts, verifyCommand: command });
  assert.equal(snap.verifyExitCode, 0);
  assert.equal(snap.verifyOutputTail, "界".repeat(3999));
});

test("verification preserves earlier && segment output, shell state, and per-segment exit codes on overflow", t => {
  const opts = options(t);
  mkdirSync(path.join(opts.workdir, "sub"));
  const ok = captureSiteSnapshot({
    ...opts,
    verifyCommand: 'cd sub && node -e "console.log(\'gate-one-ok:\' + require(\'node:path\').basename(process.cwd()))" && node -e "for (let i = 1; i <= 80; i++) console.log(\'line-\' + i)"',
  });
  assert.equal(ok.verifyExitCode, 0);
  assert.ok(ok.verifyOutputTail.length <= 4000);
  assert.match(ok.verifyOutputTail, /\[2\/3\] \(exit 0\)[\s\S]*gate-one-ok:sub/);
  assert.match(ok.verifyOutputTail, /\[3\/3\] \(exit 0\)[\s\S]*line-80/);

  const failed = captureSiteSnapshot({
    ...opts,
    verifyCommand: 'node -e "console.log(\'precheck-ok\')" && node -e "for (let i = 1; i <= 75; i++) console.log(\'fail-\' + i); process.exit(5)" && node -e "console.log(\'never\')"',
  });
  assert.equal(failed.verifyExitCode, 5);
  assert.ok(failed.verifyOutputTail.length <= 4000);
  assert.match(failed.verifyOutputTail, /\[1\/3\] \(exit 0\)[\s\S]*precheck-ok/);
  assert.match(failed.verifyOutputTail, /\[2\/3\] \(exit 5\)[\s\S]*fail-75/);
  assert.doesNotMatch(failed.verifyOutputTail, /never/);
});

test("resolveVerifyTimeoutMs defaults to 30 minutes and honors REMIO_VERIFY_TIMEOUT_MS and explicit overrides", () => {
  assert.equal(defaultVerifyTimeoutMs, 1_800_000);
  assert.equal(resolveVerifyTimeoutMs(undefined, {}), 1_800_000);
  assert.equal(resolveVerifyTimeoutMs(undefined, { REMIO_VERIFY_TIMEOUT_MS: "900000" }), 900_000);
  assert.equal(resolveVerifyTimeoutMs(undefined, { REMIO_VERIFY_TIMEOUT_MS: " 2400000 " }), 2_400_000);
  assert.equal(resolveVerifyTimeoutMs(undefined, { REMIO_VERIFY_TIMEOUT_MS: "0" }), 1_800_000);
  assert.equal(resolveVerifyTimeoutMs(undefined, { REMIO_VERIFY_TIMEOUT_MS: "-100" }), 1_800_000);
  assert.equal(resolveVerifyTimeoutMs(undefined, { REMIO_VERIFY_TIMEOUT_MS: "invalid" }), 1_800_000);
  assert.equal(resolveVerifyTimeoutMs(12_000, { REMIO_VERIFY_TIMEOUT_MS: "900000" }), 12_000);
});
