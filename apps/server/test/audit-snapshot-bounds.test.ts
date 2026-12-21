import assert from "node:assert/strict";
import { hash } from "node:crypto";
import { closeSync, mkdirSync, mkdtempSync, openSync, readlinkSync, rmSync, symlinkSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { captureSiteSnapshot, compareSiteSnapshots } from "../src/snapshot.ts";
import { git, initProjectDir } from "../src/worktree.ts";

function repository(t: TestContext) {
  const dir = mkdtempSync(path.join(tmpdir(), "Remio 快照 "));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const root = path.join(dir, "测试 仓库");
  initProjectDir(root, true);
  git(root, "config", "core.autocrlf", "false");
  let round = 0;
  return { dir, root, capture: () => captureSiteSnapshot({
    workdir: root, round: ++round, workerAgent: "codex-astra", workerOutput: "",
  }) };
}

test("snapshot fingerprints detect a one-byte tail edit and retain deleted paths", t => {
  const { root, capture } = repository(t);
  const removed = "已删除", name = "大文件.bin", file = path.join(root, name);
  writeFileSync(path.join(root, removed), "base");
  git(root, "add", ".");
  git(root, "commit", "-m", "base");
  unlinkSync(path.join(root, removed));
  const bytes = Buffer.alloc(16 * 1024 * 1024 + 1, 0x72);
  writeFileSync(file, bytes);
  const first = capture();
  assert.equal(first.fileFingerprints?.[name], hash("sha256", bytes));
  assert.equal(first.fileFingerprints?.[removed], "DELETED");
  assert.equal(compareSiteSnapshots(first, capture()).status, "no_progress");
  bytes[bytes.length - 1]++;
  const fd = openSync(file, "r+");
  try {
    writeSync(fd, bytes, bytes.length - 1, 1, bytes.length - 1);
  } finally {
    closeSync(fd);
  }
  const second = capture();
  assert.equal(second.fileFingerprints?.[name], hash("sha256", bytes));
  const comparison = compareSiteSnapshots(first, second);
  assert.deepEqual(comparison.modifiedFiles, [name]);
  assert.deepEqual(comparison.unchangedFiles, [removed]);
});

test("snapshot fingerprints hash the link destination", t => {
  const { dir, root, capture } = repository(t);
  const link = path.join(root, "link");
  writeFileSync(link, "base");
  git(root, "add", "link");
  git(root, "commit", "-m", "track link path");
  unlinkSync(link);
  for (const target of ["one", "two"]) mkdirSync(path.join(dir, target));
  const type = process.platform === "win32" ? "junction" : "dir";
  symlinkSync(path.join(dir, "one"), link, type);
  const first = capture();
  assert.equal(first.fileFingerprints?.link, hash("sha256", readlinkSync(link, { encoding: "buffer" })));
  unlinkSync(link);
  symlinkSync(path.join(dir, "two"), link, type);
  assert.deepEqual(compareSiteSnapshots(first, capture()).modifiedFiles, ["link"]);
});

test("small patches are exact and a multi-megabyte patch keeps complete file evidence", t => {
  const { root, capture } = repository(t);
  const names = ["a 中文", "b 后续"];
  for (const name of names) writeFileSync(path.join(root, name), "base\n");
  git(root, "add", ".");
  git(root, "commit", "-m", "base");
  const file = path.join(root, names[0]);
  writeFileSync(file, "开始\n");
  const small = git(root, "diff", "--no-color");
  assert.equal(capture().diffPatchPreview, small);
  const marker = "\n[已截断，预览末尾之后的全部差异未展示]";
  const prefixLength = small.indexOf("+开始") + 1;
  assert.ok(prefixLength > 0);
  const prefix = "界".repeat(6000 - marker.length - prefixLength - 1);
  const content = prefix + "😀" + "界".repeat(800_000) + "\n";
  writeFileSync(file, content);
  writeFileSync(path.join(root, names[1]), "末尾\n");
  const start = performance.now();
  const snap = capture();
  t.diagnostic(`multi-megabyte diff captured in ${Math.round(performance.now() - start)} ms`);
  assert.ok(snap.diffPatchPreview.startsWith("diff --git"));
  assert.ok(snap.diffPatchPreview.endsWith("+" + prefix + marker));
  assert.ok(snap.diffPatchPreview.length <= 6000);
  assert.doesNotMatch(snap.diffPatchPreview, /\uFFFD/);
  assert.deepEqual(snap.changedFiles, names);
  for (const name of names) {
    assert.ok(snap.gitStatusShort.includes(name));
    assert.ok(snap.diffStat.includes(name));
  }
  assert.deepEqual(snap.fileFingerprints, {
    [names[0]]: hash("sha256", content), [names[1]]: hash("sha256", "末尾\n"),
  });
});
