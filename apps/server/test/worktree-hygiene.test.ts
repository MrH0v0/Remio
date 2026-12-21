import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { AutoloopClient } from "../src/autoloop-client.ts";
import { NativeDecisionBridge } from "../src/decision-bridge.ts";
import { RemioOrchestrator } from "../src/orchestrator.ts";
import { RemioStore } from "../src/store.ts";
import { createThreadWorktree, git, initProjectDir, mergeThreadWorktree } from "../src/worktree.ts";
import { buildHumanInterventionContext, detectLineEndingDrift, formatCommitTitle, normalizeLineEndingDrift } from "../src/worktree-hygiene.ts";

function repo(t: TestContext) {
  const dir = mkdtempSync(path.join(tmpdir(), "remio 工作树's "));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  initProjectDir(dir, true);
  git(dir, "config", "core.autocrlf", "false");
  return dir;
}

test("commit subjects preserve whole words, graphemes and bracketed phrases", () => {
  assert.equal(formatCommitTitle("  修复\n 任务  分组 "), "修复 任务 分组");
  assert.equal(formatCommitTitle(" ", "备用标题"), "备用标题");
  assert.equal(formatCommitTitle("修复同步（" + "nested text ".repeat(20) + "）"), "修复同步");
  assert.equal(formatCommitTitle("修复工作树同步逻辑。" + "更多细节".repeat(30)), "修复工作树同步逻辑");
  assert.equal(formatCommitTitle("Fix " + "x".repeat(80)), "Fix");
  const emoji = "👩🏽‍💻";
  const subject = formatCommitTitle(emoji.repeat(25));
  assert.ok(subject.isWellFormed() && subject.length <= 72 && subject.length > 0);
  assert.equal(subject, emoji.repeat(subject.length / emoji.length));
});

test("numbered commit subjects retain their text before and beyond the length limit", () => {
  assert.equal(formatCommitTitle("1) 修复侧边栏样式"), "1) 修复侧边栏样式");
  assert.equal(formatCommitTitle("[1) 修复侧边栏样式]"), "[1) 修复侧边栏样式]");
  const title = "1. 修复侧边栏样式" + "分组".repeat(40);
  const short = formatCommitTitle(title);
  assert.ok(short.startsWith("1. 修复侧边栏样式") && title.startsWith(short) && short.length <= 72);
  assert.equal(formatCommitTitle("12345678。" + "详情".repeat(50)), "12345678");
  assert.ok(formatCommitTitle("1234567。" + "详情".repeat(50)).startsWith("1234567。详情"));
});

test("whole-file drift normalization preserves edits, binary data, mixed styles and new files", t => {
  const dir = repo(t);
  const originals: Record<string, string> = {
    "中文 lf.txt": "\ufeffone\ntwo\n", "crlf.txt": "old\r\n", mixed: "one\r\ntwo\n", partial: "old\n",
    binary: "head\0\n", marked: "data\n", ".gitattributes": "marked binary\n",
  };
  for (const [file, data] of Object.entries(originals)) writeFileSync(path.join(dir, file), data);
  writeFileSync(path.join(dir, "legacy.txt"), Buffer.from([0xc4, 0xe3, 0x0a]));
  git(dir, "add", ".");
  git(dir, "commit", "-m", "baseline");
  const tree = createThreadWorktree(dir, "styles");
  const cwd = tree.worktreePath;
  const edits = { "中文 lf.txt": "\ufeffone\r\n新行", "crlf.txt": "new\n", mixed: "a\nb\n",
    partial: "a\r\nb\n", binary: "head\0\r\n", marked: "data\r\n", untracked: "new\r\n" };
  for (const [file, data] of Object.entries(edits)) writeFileSync(path.join(cwd, file), data);
  writeFileSync(path.join(cwd, "legacy.txt"), Buffer.from([0xba, 0xc3, 0x0d, 0x0a]));
  git(cwd, "add", "crlf.txt");
  const expected = ["crlf.txt", "legacy.txt", "中文 lf.txt"];
  assert.deepEqual(detectLineEndingDrift(cwd, tree.baseBranch), expected);
  assert.equal(readFileSync(path.join(cwd, "crlf.txt"), "utf8"), edits["crlf.txt"]);
  assert.deepEqual(normalizeLineEndingDrift(cwd, tree.baseBranch), expected);
  assert.deepEqual(readFileSync(path.join(cwd, "legacy.txt")), Buffer.from([0xba, 0xc3, 0x0a]));
  assert.deepEqual(detectLineEndingDrift(cwd, tree.baseBranch), []);
  for (const [file, data] of Object.entries({ ...edits, "中文 lf.txt": "\ufeffone\n新行", "crlf.txt": "new\r\n" })) {
    assert.equal(readFileSync(path.join(cwd, file), "utf8"), data);
  }
  writeFileSync(path.join(cwd, "crlf.txt"), "new again\n");
  const result = mergeThreadWorktree(dir, cwd, tree.branchName, tree.baseBranch, "修正工作树文件行尾。" + "详细说明".repeat(25));
  assert.ok(result.merged, result.message);
  assert.deepEqual(result.normalizedFiles, ["crlf.txt"]);
  assert.equal(git(dir, "show", "HEAD:crlf.txt"), "new again\r\n");
  assert.equal(git(dir, "log", "-1", "--format=%s", "HEAD^2").trim(), "修正工作树文件行尾");
  assert.equal(git(dir, "log", "-1", "--format=%s").trim(), "合并任务 修正工作树文件行尾");
});

test("clean worktree with worker commits retains the original tip as second parent", t => {
  const dir = repo(t);
  const tree = createThreadWorktree(dir, "milestone");
  writeFileSync(path.join(tree.worktreePath, "done.txt"), "done\n");
  git(tree.worktreePath, "add", ".");
  git(tree.worktreePath, "commit", "-m", "worker milestone");
  const tip = git(tree.worktreePath, "rev-parse", "HEAD");
  assert.ok(mergeThreadWorktree(dir, tree.worktreePath, tree.branchName, tree.baseBranch, "finish").merged);
  assert.equal(git(dir, "rev-parse", "HEAD^2"), tip);
});

function runRecovery(command: string) {
  execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand",
    Buffer.from(command + "\nexit $LASTEXITCODE", "utf16le").toString("base64")], { windowsHide: true, stdio: "pipe" });
}

test("bundle recovery imports the advertised milestone into the task checkout", t => {
  const dir = repo(t);
  const tree = createThreadWorktree(dir, "bundle");
  const outputs = path.join(tree.worktreePath, ".remio", "outputs");
  mkdirSync(outputs, { recursive: true });
  git(dir, "commit", "--allow-empty", "-m", "milestone");
  const bundle = path.join(outputs, "任务's.bundle");
  git(dir, "bundle", "create", bundle, "HEAD");
  const context = buildHumanInterventionContext({ ...tree, workdir: tree.worktreePath, lastSnapshot: null }, { reason: "权限受限" });
  assert.ok(context.recoveryCommand);
  assert.ok(context.recoveryCommand.includes("fetch"));
  assert.ok(context.recoveryCommand.includes("任务''s.bundle"));
  if (process.platform === "win32") {
    runRecovery(context.recoveryCommand);
    assert.equal(git(tree.worktreePath, "rev-parse", "HEAD"), git(dir, "rev-parse", "HEAD"));
  }
});

test("ask_human keeps the same live recovery context on the timeline, decision and hub card", async t => {
  const dir = repo(t);
  const store = new RemioStore(path.join(dir, ".remio", "state.json"));
  const client = new AutoloopClient({ url: "http://127.0.0.1", sourceName: "test", ownerKey: "fake-owner", sourceKey: "fake-source" });
  let body = "";
  t.mock.method(client, "askAsTask", async (_task: string, ask: { text: string }) => {
    body = ask.text;
    return { card: 7, duplicate: false };
  });
  const orchestrator = new RemioOrchestrator({ store, verifyFastPath: false, decisionBridge: new NativeDecisionBridge({ store, client }), runner: {
    async runStage(req) {
      if (req.stage === "execute") {
        for (let i = 0; i < 18; i++) writeFileSync(path.join(req.workdir, "结果 " + i), "ok");
        return { outputText: "等待选择" };
      }
      const result = req.stage === "plan"
        ? { summary: "整理结果", goals: [], targetFiles: [], nonGoals: [], doneChecks: [], workerAgent: "codex-sol" }
        : { action: "ask_human", reason: "两种输出格式均可用", humanQuestion: { title: "格式", text: "选择哪种格式？", options: ["JSON", "CSV"] } };
      writeFileSync(req.outputFilePath, JSON.stringify(result));
      return { outputText: "see output" };
    },
    async cleanupThread() {},
  } });
  const { id } = await orchestrator.createThread({ projectPath: dir, prompt: "整理结果", executionMode: "auto" });
  const blocked = await orchestrator.waitForIdle(id);
  assert.equal(blocked.status, "blocked_on_human", blocked.error ?? undefined);
  const context = blocked.timeline.at(-1)?.interventionContext;
  assert.ok(context?.recoveryCommand);
  assert.deepEqual(blocked.pendingDecision?.interventionContext, context);
  assert.equal(context.worktreePath, blocked.workdir);
  assert.equal(context.branchName, blocked.branchName);
  assert.equal(context.reason, "两种输出格式均可用");
  assert.equal(context.changedFiles?.length, 15);
  for (const text of [blocked.workdir, context.reason, context.recoveryCommand, ...context.changedFiles]) assert.ok(body.includes(text));
  if (process.platform === "win32") {
    runRecovery(context.recoveryCommand);
    assert.equal(git(blocked.workdir, "ls-tree", "-r", "--name-only", "HEAD").trim().split("\n").length, 18);
  }
});

test("Wave 1A source and prompts exclude the middle dot separator", () => {
  const files = ["worktree-hygiene", "worktree", "types", "orchestrator", "decision-bridge"].map(name => "../src/" + name + ".ts");
  files.push("./worktree-hygiene.test.ts");
  for (const name of ["codex-guardrails", "neon-router", "neon-reviewer", "neon-supervisor"]) files.push("../../../prompts/" + name + ".md");
  for (const file of files) assert.ok(!readFileSync(new URL(file, import.meta.url), "utf8").includes("\u00b7"), file);
});
