import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { LocalWorkdirConflictError, normalizeLocalWorkdirKey, RemioOrchestrator } from "../src/orchestrator.ts";
import type { StageRunRequest } from "../src/orchestrator.ts";
import { startRemioServer } from "../src/server.ts";
import { RemioStore } from "../src/store.ts";
import type { ThreadRecord } from "../src/types.ts";
import { initProjectDir } from "../src/worktree.ts";

function fixture(t: TestContext, verifyFastPath = true) {
  const dir = mkdtempSync(path.join(tmpdir(), "remio local-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const projectPath = path.join(dir, "本地 Project");
  mkdirSync(projectPath);
  const store = new RemioStore(path.join(dir, "state.json"));
  const calls: StageRunRequest[] = [];
  const orchestrator = new RemioOrchestrator({ store, verifyFastPath, runner: {
    async runStage(req) {
      calls.push(req);
      let outputText = "完成";
      if (req.stage === "plan") outputText = JSON.stringify({ summary: req.threadId, goals: [], targetFiles: [],
        workerAgent: "codex-sol", nonGoals: [], doneChecks: [], verifyCommand: 'node -e "process.exit(0)"' });
      if (req.stage === "supervise") outputText = JSON.stringify({
        action: store.getThread(req.threadId)?.prompt === "需要人工" ? "ask_human" : "proceed_verify", reason: "检查结果" });
      if (req.stage === "review") outputText = JSON.stringify({ passed: true, findings: [], humanSummary: "完成" });
      writeFileSync(req.outputFilePath, outputText);
      return { outputText };
    },
    async cleanupThread() {},
  } });
  return { dir, projectPath, store, calls, orchestrator };
}

function checkConflict(message: string, owner: Pick<ThreadRecord, "id" | "title" | "status">) {
  for (const part of ["占用", owner.title, owner.id, owner.status]) assert.ok(message.includes(part), message);
}

test("equivalent local paths share one plan and reserve before store notifications", async t => {
  const { dir, projectPath, orchestrator, calls, store } = fixture(t);
  const alias = path.join(dir, "alias");
  symlinkSync(projectPath, alias, process.platform === "win32" ? "junction" : "dir");
  const root = path.parse(projectPath).root;
  assert.equal(normalizeLocalWorkdirKey(root), process.platform === "win32" ? root.toLowerCase() : root);
  const missing = path.join(projectPath, "Missing");
  assert.equal(normalizeLocalWorkdirKey(missing + path.sep), process.platform === "win32" ? missing.toLowerCase() : missing);

  const create = (p: string) => orchestrator.createThread({ projectPath: p, title: "写入者", prompt: "规划" });
  let reentrant: Promise<ThreadRecord> | undefined;
  const unsubscribe = store.subscribe(event => {
    if (event.type === "project.updated") {
      unsubscribe();
      reentrant = create(alias);
    }
  });
  const paths = [projectPath + path.sep, projectPath + path.sep + "child" + path.sep + "..", alias];
  if (process.platform === "win32") paths.push(projectPath.toUpperCase());
  const [owner] = await Promise.all([create(projectPath), ...paths.map(p =>
    assert.rejects(create(p), LocalWorkdirConflictError))]);
  assert.ok(reentrant);
  await assert.rejects(reentrant, (err: unknown) => {
    assert.ok(err instanceof LocalWorkdirConflictError);
    checkConflict(err.message, owner);
    return true;
  });
  const waiting = await orchestrator.waitForIdle(owner.id);
  assert.equal(waiting.status, "awaiting_approval");
  await assert.rejects(create(alias), (err: unknown) => {
    assert.ok(err instanceof LocalWorkdirConflictError);
    checkConflict(err.message, waiting);
    return true;
  });
  assert.deepEqual(store.listThreads().map(thread => thread.id), [owner.id]);
  assert.deepEqual(calls.map(req => [req.threadId, req.stage]), [[owner.id, "plan"]]);
  const outputs = path.join(projectPath, ".remio", "outputs");
  assert.deepEqual(readdirSync(outputs), ["plan-round-1.json"]);
  assert.equal(JSON.parse(readFileSync(path.join(outputs, "plan-round-1.json"), "utf8")).summary, owner.id);
});

test("approval and human blocks retain ownership until cancellation, discard, deletion or completion", async t => {
  const { projectPath, orchestrator } = fixture(t, false);
  const create = async (prompt: string, executionMode: "approve-plan" | "auto") => {
    const { id } = await orchestrator.createThread({ projectPath, prompt, executionMode });
    return orchestrator.waitForIdle(id);
  };
  const waiting = await create("等待审批", "approve-plan");
  assert.equal(waiting.status, "awaiting_approval");
  await assert.rejects(create("冲突", "auto"), LocalWorkdirConflictError);
  await orchestrator.cancelThread(waiting.id);
  const blocked = await create("需要人工", "auto");
  assert.equal(blocked.status, "blocked_on_human");
  await assert.rejects(create("冲突", "auto"), LocalWorkdirConflictError);
  await orchestrator.discardThread(blocked.id);
  const pending = await create("可以删除", "approve-plan");
  assert.equal(pending.status, "awaiting_approval");
  await orchestrator.deleteThread(pending.id);
  assert.equal((await create("可以完成", "auto")).status, "ready_to_merge");
  assert.equal((await create("再次完成", "auto")).status, "ready_to_merge");
});

test("interrupted local thread resumes once after the current owner releases the directory", async t => {
  const { projectPath, store, orchestrator, calls } = fixture(t);
  const interrupted = await orchestrator.createThread({ projectPath, prompt: "中断任务" });
  await orchestrator.waitForIdle(interrupted.id);
  store.updateThread(interrupted.id, { status: "planning" });
  orchestrator.recoverOnStartup();
  const before = store.getThread(interrupted.id)!;
  assert.equal(before.status, "failed");
  assert.equal(before.interruptedStage, "planning");

  const owner = await orchestrator.createThread({ projectPath, prompt: "当前任务" });
  const waiting = await orchestrator.waitForIdle(owner.id);
  const count = calls.length;
  await assert.rejects(orchestrator.resumeThread(interrupted.id), (err: unknown) => {
    assert.ok(err instanceof LocalWorkdirConflictError);
    checkConflict(err.message, waiting);
    return true;
  });
  assert.deepEqual(store.getThread(interrupted.id), before);
  assert.equal(calls.length, count);
  await orchestrator.cancelThread(owner.id);
  await Promise.all([orchestrator.resumeThread(interrupted.id), orchestrator.resumeThread(interrupted.id)]);
  assert.equal((await orchestrator.waitForIdle(interrupted.id)).status, "awaiting_approval");
  assert.deepEqual(calls.slice(count).map(req => [req.threadId, req.stage]), [[interrupted.id, "plan"]]);
});

test("separate local directories and two worktrees of one repository can run concurrently", async t => {
  const { dir, projectPath, orchestrator } = fixture(t);
  const second = path.join(dir, "second");
  mkdirSync(second);
  const repo = path.join(dir, "repo");
  initProjectDir(repo, true);
  const threads = await Promise.all([projectPath, second, repo, repo].map(p =>
    orchestrator.createThread({ projectPath: p, prompt: "规划" })));
  assert.deepEqual(threads.map(thread => thread.workspaceMode), ["local", "local", "worktree", "worktree"]);
  assert.equal(new Set(threads.map(thread => thread.workdir)).size, 4);
  for (const thread of threads) assert.equal((await orchestrator.waitForIdle(thread.id)).status, "awaiting_approval");
});

test("POST /api/threads distinguishes directory conflicts from invalid requests", async t => {
  const { projectPath, store, orchestrator } = fixture(t);
  const { server, url } = await startRemioServer({ port: 0 }, { store, orchestrator });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const post = (prompt: string) => fetch(url + "/api/threads", { method: "POST",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify({ projectPath, prompt }) });
  const created = await post("占用本地目录");
  assert.equal(created.status, 201);
  const owner = await orchestrator.waitForIdle((await created.json()).thread.id);
  const conflict = await post("冲突请求");
  assert.equal(conflict.status, 409);
  const body = await conflict.json();
  assert.deepEqual(Object.keys(body), ["error"]);
  checkConflict(body.error, owner);
  assert.equal((await post("")).status, 400);
});
