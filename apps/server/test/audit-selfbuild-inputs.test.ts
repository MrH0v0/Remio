import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { inspectSelfMerge } from "../src/post-merge.ts";
import { createThreadWorktree, getHeadCommit, git, initProjectDir, mergeThreadWorktree } from "../src/worktree.ts";

function mergeFiles(t: TestContext, files: string[]) {
  const root = mkdtempSync(path.join(tmpdir(), "remio-selfbuild-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
  initProjectDir(root, true);
  mkdirSync(path.join(root, "apps/web/src"), { recursive: true });
  writeFileSync(path.join(root, "apps/web/src/main.ts"), "");
  writeFileSync(path.join(root, "package.json"), '{"name":"remio"}');
  git(root, "add", ".");
  git(root, "commit", "-m", "base");

  const { worktreePath, branchName, baseBranch } = createThreadWorktree(root, "change");
  for (const file of files) {
    const target = path.join(worktreePath, file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, "updated");
  }
  const merge = mergeThreadWorktree(root, worktreePath, branchName, baseBranch, "update inputs");
  assert.equal(merge.merged, true, merge.message);
  assert.notEqual(merge.commitHash, merge.previousHead);
  return { root, merge };
}

for (const file of [
  "apps/web/index.html", "apps/web/stage.html", "apps/web/vite.config.ts", "apps/web/package.json",
  "apps/web/package-lock.json", "apps/web/tsconfig.json", "apps/web/public/icons/app.svg",
]) {
  test(`merging only ${file} rebuilds the web app once`, async t => {
    const { root, merge } = mergeFiles(t, [file]);
    const build = t.mock.fn(async (_root: string) => {});
    const notice = await inspectSelfMerge(root, merge, build);
    assert.equal(build.mock.callCount(), 1);
    assert.deepEqual(build.mock.calls[0].arguments, [root]);
    assert.equal(notice?.webRebuilt, true);
  });
}

test("multiple web inputs in one merge trigger a single build", async t => {
  const { root, merge } = mergeFiles(t, ["apps/web/index.html", "apps/web/tsconfig.json", "apps/web/src/main.ts"]);
  const build = t.mock.fn(async () => {});
  const notice = await inspectSelfMerge(root, merge, build);
  assert.equal(build.mock.callCount(), 1);
  assert.equal(notice?.webRebuilt, true);
});

test("docs, tests and generated web files do not trigger a build", async t => {
  const { root, merge } = mergeFiles(t, [
    "docs/web.md", "apps/web/README.md", "apps/web/test/render.test.ts", "apps/web/dist/index.html",
  ]);
  const build = t.mock.fn(async () => {});
  assert.equal(await inspectSelfMerge(root, merge, build), undefined);
  assert.equal(build.mock.callCount(), 0);
});

test("a build failure leaves the merge commit and its files in place", async t => {
  const file = "apps/web/index.html";
  const { root, merge } = mergeFiles(t, [file]);
  const build = t.mock.fn(async () => { throw new Error("vite build failed"); });
  const notice = await inspectSelfMerge(root, merge, build);
  assert.equal(build.mock.callCount(), 1);
  assert.equal(notice?.webBuildError, "vite build failed");
  assert.equal(notice.webRebuilt, undefined);
  assert.match(notice.message, /合并已完成.*前端构建失败.*vite build failed/);
  assert.equal(getHeadCommit(root), merge.commitHash);
  assert.equal(readFileSync(path.join(root, file), "utf8"), "updated");
});
