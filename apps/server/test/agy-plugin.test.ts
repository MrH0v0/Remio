import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import agy from "../../../plugins/agy/agent.ts";
import { normalizeReferenceDirs } from "../src/orchestrator.ts";

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(path.join(tmpdir(), "remio-agy-plugin-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("read surfaces denied_actions, step_update path and stderr for real 847-1 headless permission denial", () => {
  const deniedPath = "C:\\Projects\\DesignHandoff\\REMIO.md";
  const stdout = [
    JSON.stringify({ event: "init", conversation_id: "conv-headless-denied-001" }),
    JSON.stringify({
      event: "step_update",
      step_update: {
        conversation_id: "conv-headless-denied-001",
        state: "ERROR",
        tool_info: {
          name: "read_file",
          parameters: { Path: deniedPath },
          error: { message: `permission check failed for read_file "${deniedPath}"` },
        },
      },
    }),
    JSON.stringify({
      event: "result",
      result: {
        conversation_id: "conv-headless-denied-001",
        status: "SUCCESS",
        response: "",
        usage: { input_tokens: 22545, output_tokens: 1795, cache_read_tokens: 20004 },
        denied_actions: [{ action: "read_file", display_name: "ReadFile" }],
      },
    }),
  ].join("\n");
  const stderr =
    'jetski: no output produced — a tool required the "read_file" permission that headless mode cannot prompt for, so it was auto-denied.';

  const reading = agy.read(stdout, 0, stderr);
  assert.equal(reading.finished, true);
  assert.equal(reading.started, true);
  assert.equal(reading.session, "conv-headless-denied-001");
  assert.deepEqual(reading.sessionUsage, { input: 22545, output: 1795, cached: 20004 });
  assert.equal(reading.text, undefined);
  assert.ok(reading.error);
  assert.match(reading.error, /agy 无头模式权限被拒/);
  assert.match(reading.error, /read_file/);
  assert.ok(reading.error.includes(deniedPath));
  assert.match(reading.error, /referenceDirs/);
  assert.doesNotMatch(reading.error, /没有返回文字/);
  assert.ok(reading.error.length <= 460);
});

test("read handles denied_actions without step_update, stderr-only denials, and non-permission stderr", () => {
  const deniedOnly = agy.read(
    JSON.stringify({
      event: "result",
      result: {
        status: "SUCCESS",
        response: "",
        denied_actions: [{ action: "read_file", display_name: "ReadFile" }],
      },
    }),
    0,
    "",
  );
  assert.match(deniedOnly.error ?? "", /agy 无头模式权限被拒：read_file/);

  const stderrDenied = agy.read(
    JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "" } }),
    0,
    'jetski: a tool required the "list_dir" permission and was auto-denied',
  );
  assert.match(stderrDenied.error ?? "", /agy 无头模式权限被拒/);
  assert.match(stderrDenied.error ?? "", /auto-denied/);

  const genericStderr = agy.read(
    JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "" } }),
    0,
    "upstream model socket closed",
  );
  assert.equal(genericStderr.error, "agy 无输出：upstream model socket closed");

  const trulyEmpty = agy.read(
    JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "" } }),
    0,
    "",
  );
  assert.equal(trulyEmpty.error, "agy 结束了这一轮，但没有返回文字");
});

test("read preserves non-empty response even when an earlier tool call was denied (847-2 ask receipt)", () => {
  const askText = '无法读取外部交接包，请确认处理方式。\n```agent-autoloop\n{"ask":[{"title":"放开权限","text":"请补充目录","options":["已放开"]}]}\n```';
  const stdout = [
    JSON.stringify({
      event: "step_update",
      step_update: {
        state: "ERROR",
        tool_info: {
          name: "read_file",
          parameters: { Path: "C:\\external\\REMIO.md" },
          error: { message: 'permission check failed for read_file "C:\\external\\REMIO.md"' },
        },
      },
    }),
    JSON.stringify({
      event: "result",
      result: {
        conversation_id: "conv-847-2",
        status: "SUCCESS",
        response: askText,
        denied_actions: [{ action: "read_file", display_name: "ReadFile" }],
      },
    }),
  ].join("\n");

  const reading = agy.read(stdout, 0, "");
  assert.equal(reading.finished, true);
  assert.equal(reading.error, undefined);
  assert.equal(reading.text, askText);
  assert.equal(reading.session, "conv-847-2");
});

test("command mounts validated host-authenticated remio:add-dir tags and addDirs without duplicates", t => {
  const root = tempDir(t);
  const cwd = path.join(root, "worktree");
  const folder = path.join(root, "run-folder");
  const refA = path.join(root, "handoff bundle");
  const refB = path.join(root, "参考资料");
  const regularFile = path.join(root, "note.txt");
  const missingDir = path.join(root, "does-not-exist");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(folder, { recursive: true });
  mkdirSync(refA, { recursive: true });
  mkdirSync(refB, { recursive: true });
  writeFileSync(regularFile, "not a dir");

  const extraDirs = Array.from({ length: 12 }, (_, index) => {
    const dir = path.join(root, `extra-${index}`);
    mkdirSync(dir, { recursive: true });
    return dir;
  });

  const contextFile = path.join(folder, "context.json");
  writeFileSync(
    contextFile,
    JSON.stringify({
      tags: [
        "remio",
        "thread-1",
        "remio:add-dir:" + refA,
        "remio:add-dir:" + (process.platform === "win32" ? refA.toUpperCase() : refA),
        "remio:add-dir:" + cwd,
        "remio:add-dir:" + folder,
        "remio:add-dir:" + regularFile,
        "remio:add-dir:" + missingDir,
        "remio:add-dir:relative/path",
        ...extraDirs.map(dir => "remio:add-dir:" + dir),
      ],
    }),
  );

  const args = agy.command({
    prompt: "plan",
    session: "s1",
    resume: null,
    cwd,
    folder,
    access: "edit",
    program: "agy-bin",
    contextFile,
    addDirs: [refB, refA],
  });

  const mounted: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--add-dir" && args[i + 1]) mounted.push(args[i + 1]);
  }
  assert.equal(mounted[0], cwd);
  assert.equal(mounted[1], folder);
  const extras = mounted.slice(2);
  assert.equal(extras.length, 10);
  assert.equal(extras[0], path.resolve(refB));
  assert.equal(extras[1], path.resolve(refA));
  assert.equal(extras.includes(path.resolve(regularFile)), false);
  assert.equal(extras.includes(path.resolve(missingDir)), false);
});

test("abnormal termination preserves step errors, stderr and bounded diagnostics without swallowing streamed answers", () => {
  const denied = JSON.stringify({ event: "step_update", step_update: {
    state: "ERROR", tool_info: { name: "read_file", error: { message: 'permission check failed for read_file "C:\\资料 目录\\说明.md"' } },
  } });
  assert.equal(agy.read(denied, null, "").finished, undefined);
  const error = agy.read(denied, 1, "process stopped").error!;
  assert.match(error, /agy 无头模式权限被拒/);
  assert.ok(error.includes("C:\\资料 目录\\说明.md"));
  assert.match(error, /process stopped/);
  const long = agy.read(JSON.stringify({ event: "result", result: {
    status: "ERROR", denied_actions: Array.from({ length: 300 }, (_, i) => ({ action: "read_file", path: i + "📝".repeat(100) })),
  } }), 1, "").error!;
  assert.ok(long.length <= 460 && long.isWellFormed());
  assert.match(long, /300 项/);
  assert.match(long, /referenceDirs/);
  const delta = JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", text_delta: "仍有正文" } });
  const result = JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "  " } });
  assert.equal(agy.read([denied, delta, result].join("\r\n"), 0, "auto-denied").text, "仍有正文");
  assert.equal(agy.read("", 1, "disk error").error, "disk error");
});

test("explicit and context directories both reject drive-relative, rooted, UNC and device paths before mounting", t => {
  const folder = tempDir(t);
  const contextFile = path.join(folder, "context.json");
  const cwd = path.join(folder, "cwd");
  const real = path.join(folder, "资料 A");
  mkdirSync(cwd);
  mkdirSync(real);
  const unsafe = [".", "C:.", "\\\\server\\share", "//server/share", "\\\\?\\" + real, "\\\\.\\" + real];
  if (process.platform === "win32") unsafe.push(real.slice(2), process.cwd().slice(0, 2) + ".");
  writeFileSync(contextFile, JSON.stringify({ tags: [...unsafe, real].map(dir => "remio:add-dir:" + dir) }));
  const argv = agy.command({ prompt: "read", cwd, folder, contextFile, access: "read", session: "a", resume: null,
    program: "agy", addDirs: [...unsafe, cwd, folder] });
  assert.deepEqual(argv.filter((_, i) => argv[i - 1] === "--add-dir"), [cwd, folder, real]);
});

test("a link in a reference path or the context file cannot redirect a grant", t => {
  const root = tempDir(t);
  const folder = path.join(root, "folder");
  const linked = path.join(root, "link", "nested");
  const safe = path.join(root, "safe");
  const contextFile = path.join(folder, "context.json");
  mkdirSync(folder);
  mkdirSync(linked, { recursive: true });
  mkdirSync(safe);
  writeFileSync(contextFile, JSON.stringify({ tags: ["remio:add-dir:" + safe] }));
  // Simulate a changed physical parent even in restricted workers without junction privileges.
  const native = realpathSync.native;
  t.mock.method(realpathSync, "native", (dir: string) =>
    dir === linked || dir === contextFile ? path.join(root, "elsewhere", path.basename(dir)) : native(dir));
  assert.throws(() => normalizeReferenceDirs([linked]), /链接|联接/);
  const argv = agy.command({ prompt: "read", cwd: root, folder, contextFile, access: "read", session: "a",
    resume: null, program: "agy", addDirs: [linked] });
  assert.deepEqual(argv.filter((_, i) => argv[i - 1] === "--add-dir"), [root, folder]);
});
