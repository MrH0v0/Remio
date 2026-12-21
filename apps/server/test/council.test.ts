import assert from "node:assert/strict";
import { once } from "node:events";
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import os, { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { AutoloopClient } from "../src/autoloop-client.ts";
import { buildCouncilSynthesis, CouncilController } from "../src/council.ts";
import { NightShiftController } from "../src/night-shift.ts";
import { AutoloopStageRunner, RemioOrchestrator, type StageRunner, type StageRunRequest } from "../src/orchestrator.ts";
import { appendLesson, saveConstitution } from "../src/project-memory.ts";
import { createRemioServer, startRemioServer } from "../src/server.ts";
import { RemioStore } from "../src/store.ts";
import type { CouncilRecord } from "../src/types.ts";
import { initProjectDir } from "../src/worktree.ts";

function essay(req: StageRunRequest) {
  return req.round === 1
    ? '"首轮提案" ' + req.agent + "\n依据 main.ts:1\n" + "先测量可复现的延迟。".repeat(51) + "\n## 可证伪观察\n\n" + req.agent + " 阈值为零"
    : "## 核心分歧\n第一处盲区\n第二处盲区\n**认领盲区：**遗漏了项目约束\n### 收敛建议\n" + req.agent + " 建议\u00b7先验证";
}

function fixture(t: TestContext, runStage: StageRunner["runStage"] = async req => ({ outputText: essay(req) })) {
  const root = mkdtempSync(path.join(tmpdir(), "remio-council-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const projectPath = path.join(root, "用户 项目");
  mkdirSync(projectPath);
  const stateFile = path.join(root, "state.json");
  writeFileSync(stateFile, '{"projects":[],"threads":[]}');
  const store = new RemioStore(stateFile);
  const runner = { runStage, cleanupThread: t.mock.fn(async (_id: string) => {}) };
  const orchestrator = new RemioOrchestrator({ store, runner });
  const nightShift = new NightShiftController({ store, orchestrator, runner });
  const done = Promise.withResolvers<CouncilRecord>();
  const council = new CouncilController({ store, runner, orchestrator, nightShift, onComplete: done.resolve });
  return { root, projectPath, stateFile, store, runner, orchestrator, nightShift, done, council };
}

function snapshot(dir: string) {
  return readdirSync(dir, { recursive: true, withFileTypes: true }).map(entry => {
    const full = path.join(entry.parentPath, entry.name);
    return [path.relative(dir, full), entry.isFile() ? readFileSync(full, "base64") : null];
  }).sort(([a], [b]) => (a ?? "").localeCompare(b ?? ""));
}

test("both blind rounds overlap, exchange only prior essays and leave the entire project intact", { timeout: 30000 }, async t => {
  const calls: StageRunRequest[] = [];
  const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const f = fixture(t, async req => {
    calls.push(req);
    const gate = gates[req.round - 1];
    if (calls.filter(r => r.round === req.round).length === 2) gate.resolve();
    await gate.promise;
    if (req.agent === "codex-astra") {
      await nextTurn();
      const peer = calls.find(call => call.agent !== req.agent && call.round === req.round)!;
      assert.ok(existsSync(peer.outputFilePath), "faster peer already wrote its own file");
      assert.notEqual(path.dirname(peer.outputFilePath), path.dirname(req.outputFilePath));
      assert.ok(!req.prompt.includes(peer.outputFilePath));
    }
    assert.ok(req.prompt.includes(req.outputFilePath));
    writeFileSync(req.outputFilePath, essay(req));
    return { outputText: "正文已写入" };
  });
  initProjectDir(f.projectPath, true);
  saveConstitution(f.projectPath, "只读项目约定");
  appendLesson(f.projectPath, { source: "manual", category: "pitfall", summary: "先核对输入" });
  for (let i = 0; i < 12; i++) writeFileSync(path.join(f.projectPath, "file" + i + ".ts"), "x".repeat(i + 1));
  for (const dir of ["dist", ".remio-worktrees", "node_modules"]) {
    mkdirSync(path.join(f.projectPath, dir));
    writeFileSync(path.join(f.projectPath, dir, "ignored.ts"), "x".repeat(1000));
  }
  const before = snapshot(f.projectPath);
  const record = f.council.createCouncil({ projectPath: f.projectPath, question: "改哪一处？" });
  assert.equal(record.status, "running");
  const final = await f.done.promise;
  assert.equal(final.status, "completed", final.error ?? undefined);
  assert.deepEqual(calls.map(c => [c.round, c.agent]), [[1, "gemini-neon"], [1, "codex-astra"], [2, "gemini-neon"], [2, "codex-astra"]]);
  assert.match(final.evidenceSummary, /只读项目约定/);
  assert.match(final.evidenceSummary, /先核对输入/);
  assert.match(final.evidenceSummary, /init Remio workspace/);
  assert.match(final.evidenceSummary, /12 file11\.ts\n11 file10\.ts/);
  assert.doesNotMatch(final.evidenceSummary, /ignored\.ts|file[01]\.ts/);
  for (const req of calls) {
    const role = req.agent === "gemini-neon" ? "scout" : "skeptic";
    assert.equal(req.threadId, record.id + "-" + role);
    assert.equal(req.workdir, f.projectPath);
    assert.equal(req.resume, false);
    assert.equal(path.dirname(path.dirname(req.outputFilePath)), path.join(f.projectPath, ".remio", "councils-tmp", record.id));
    assert.match(req.prompt, /禁止读取同轮对方产物/);
    assert.equal(existsSync(req.outputFilePath), false, "temp stage file inside projectPath must be cleaned up");
    const archived = path.join(f.root, "councils", record.id, role, "round-" + req.round + ".md");
    assert.equal(readFileSync(archived, "utf8"), essay(req).replace(/\u00b7/g, " / "));
    assert.ok(req.prompt.includes(final.evidenceSummary));
    for (const entry of final.round1) assert.equal(req.prompt.includes(entry.content), req.round === 2);
    assert.ok(final.round2.every(entry => !req.prompt.includes(entry.content)));
  }
  for (const req of calls) {
    assert.match(req.prompt, /600 至 900 字/);
    assert.match(req.prompt, /basename:line/);
    assert.match(req.prompt, /严禁调用 invoke_subagent/);
    assert.equal(req.prompt.includes("严禁调用 run_command"), req.agent === "gemini-neon");
    if (req.agent === "codex-astra") assert.match(req.prompt, /只读命令/);
  }
  assert.equal(new Set(calls.map(req => req.outputFilePath)).size, 4);
  assert.deepEqual(final.round1.map(e => e.falsifiableCheck), ["gemini-neon 阈值为零", "codex-astra 阈值为零"]);
  assert.deepEqual(final.round1.map(e => e.content), calls.slice(0, 2).map(req => essay(req)));
  assert.ok(final.round1.every(entry => entry.content.length > 500 && entry.content.length <= 600));
  assert.ok(final.synthesis?.includes("第一处盲区\n第二处盲区"));
  assert.match(final.synthesis!, /## 认领盲区[\s\S]*遗漏了项目约束/);
  assert.equal(buildCouncilSynthesis(final.round1, final.round2), final.synthesis);
  for (const agent of ["gemini-neon", "codex-astra"]) {
    assert.ok(final.synthesis?.includes(agent + " 建议 / 先验证"));
    assert.ok(final.synthesis?.includes(agent + " 阈值为零"));
  }
  assert.doesNotMatch(final.synthesis!, /\u00b7/);
  assert.deepEqual(snapshot(f.projectPath), before);
  assert.deepEqual(f.runner.cleanupThread.mock.calls.map(call => call.arguments), [[record.id + "-scout"], [record.id + "-skeptic"]]);
});

test("the production StageRunner creates only the requested output parent with a local fake hub", async t => {
  const f = fixture(t);
  const rulesPath = path.join(f.root, "rules.json");
  const agents = { "gemini-neon": { use: "agy", model: "neon", access: "edit" }, "codex-astra": { use: "codex", model: "astra", access: "edit" } };
  writeFileSync(rulesPath, JSON.stringify({ agents, rules: [] }));
  const client = new AutoloopClient({ url: "http://127.0.0.1", ownerKey: "mock", sourceKey: "mock", sourceName: "local" });
  t.mock.method(client, "emitEvent", async () => ({ event: 1 }));
  const runner = new AutoloopStageRunner({ client, syncOptions: { rulesPath } });
  t.mock.method(runner, "attachStage", async () => ({ outputText: "报告" }));
  const dir = path.join(f.root, "data", "councils", "id");
  for (const agent of ["gemini-neon", "codex-astra"] as const) {
    await runner.runStage({ threadId: "id", agent, stage: agent === "gemini-neon" ? "plan" : "review", round: 1, resume: false,
      prompt: "只读", workdir: f.projectPath, outputFilePath: path.join(dir, agent) });
    const live = JSON.parse(readFileSync(rulesPath, "utf8"));
    const rule = live.rules.at(-1);
    assert.equal(rule.to, agent);
    assert.deepEqual(live.agents, agents);
  }
  assert.deepEqual(readdirSync(f.projectPath), []);
  assert.ok(existsSync(dir));
  await runner.cleanupThread("id");
  assert.deepEqual(JSON.parse(readFileSync(rulesPath, "utf8")), { agents, rules: [] });
});

test("failed or cancelled calls drain both agents and clean once before completion or deletion", { timeout: 15000 }, async t => {
  for (const mode of ["failure", "cancel", "delete"]) {
    const started = Promise.withResolvers<void>();
    const fail = Promise.withResolvers<void>();
    let count = 0;
    let drained = 0;
    const f = fixture(t, async (req, signal) => {
      if (++count === 2) started.resolve();
      try {
        if (mode === "failure" && req.agent === "gemini-neon") {
          await fail.promise;
          throw new Error("首轮失败");
        }
        await once(signal!, "abort");
        throw signal!.reason;
      } finally { drained++; }
    });
    const record = f.council.createCouncil({ projectPath: f.projectPath, question: "测试中断" });
    await started.promise;
    if (mode === "delete") await f.council.deleteCouncil(record.id);
    else if (mode === "cancel") await f.council.cancelCouncil(record.id);
    else fail.resolve();
    const result = await f.done.promise;
    assert.equal(result.status, "failed");
    assert.match(result.error!, mode === "failure" ? /首轮失败/ : /已取消/);
    assert.equal(drained, 2);
    assert.equal(count, 2);
    assert.equal(f.runner.cleanupThread.mock.callCount(), 2);
    assert.equal(!!f.store.getCouncil(record.id), mode !== "delete");
    assert.equal(existsSync(path.join(f.root, "councils", record.id)), mode !== "delete");
    assert.equal(existsSync(path.join(f.projectPath, ".remio", "councils-tmp", record.id)), false);
  }
});

test("rejects missing workspaces without side effects, and fails incomplete agent output", async t => {
  const f = fixture(t, async () => ({ outputText: "一行摘要" }));
  const before = snapshot(f.root);
  const missing = path.join(f.root, "missing");
  assert.throws(() => f.council.createCouncil({ projectPath: missing, question: "?", createDirIfMissing: true }), /已有/);
  assert.throws(() => f.council.createCouncil({ projectPath: f.projectPath, question: "?", initGitIfMissing: true }), /Git/);
  assert.deepEqual(snapshot(f.root), before);
  f.council.createCouncil({ projectPath: f.projectPath, question: "?" });
  assert.equal((await f.done.promise).status, "failed");
});

for (const { seeded, homeInside } of [
  { seeded: true, homeInside: false }, { seeded: false, homeInside: false },
  { seeded: true, homeInside: true }, { seeded: false, homeInside: true },
]) {
  test("self-council preserves the entire repository across restart, seeded=" + seeded + ", homeInside=" + homeInside, async t => {
    const outputs: string[] = [];
    const f = fixture(t, async req => {
      outputs.push(req.outputFilePath);
      return { outputText: essay(req) };
    });
    initProjectDir(f.projectPath, true);
    const home = path.join(homeInside ? f.projectPath : f.root, "home");
    t.mock.method(os, "homedir", () => home);
    t.mock.method(os, "tmpdir", () => f.root);
    t.mock.method(process, "cwd", () => f.projectPath);
    const stateFile = path.join(f.projectPath, "data", "remio-state.json");
    const oldProject = { id: "old-project", name: "Remio", path: f.projectPath, createdAt: "2025", lastUsedAt: "2025",
      isGitRepo: true, defaultBranch: "main" };
    const oldThread = { id: "old-thread", projectId: oldProject.id, title: "历史任务", status: "merged", updatedAt: "2025" };
    if (seeded) {
      mkdirSync(path.dirname(stateFile));
      writeFileSync(stateFile, JSON.stringify({ projects: [oldProject], threads: [oldThread] }));
    }
    const before = snapshot(f.projectPath);
    const renames = t.mock.method(fs, "renameSync");
    // Exercise the default deployment and an explicitly configured in-repo state path.
    const openStore = () => homeInside ? new RemioStore(stateFile) : new RemioStore();
    const store = openStore();
    if (seeded) assert.deepEqual(store.getProject(oldProject.id), oldProject);
    const controller = new CouncilController({ ...f, store, onComplete: f.done.resolve });
    const { id } = controller.createCouncil({ projectPath: f.projectPath, question: "检查自身仓库" });
    const result = await f.done.promise;
    assert.equal(result.status, "completed", result.error ?? undefined);
    assert.ok(result.round1.every(e => e.content.startsWith('"首轮提案"')));
    if (seeded) assert.equal(result.projectId, oldProject.id);
    const externalRoot = homeInside ? path.join(f.root, "remio") : path.join(home, ".remio");
    const artifacts = path.join(externalRoot, "councils", id);
    assert.equal(outputs.length, 4);
    assert.ok(outputs.every(file => path.dirname(path.dirname(file)) === path.join(f.projectPath, ".remio", "councils-tmp", id) && !existsSync(file)));
    for (const role of ["scout", "skeptic"]) {
      for (const round of [1, 2]) {
        assert.ok(existsSync(path.join(artifacts, role, "round-" + round + ".md")));
      }
    }
    assert.deepEqual(snapshot(f.projectPath), before);

    store.saveCouncil({ ...result, id: "interrupted", status: "running", finishedAt: null, synthesis: null });
    const reloaded = openStore();
    const restarted = await startRemioServer({ port: 0 }, { store: reloaded,
      orchestrator: new RemioOrchestrator({ store: reloaded, runner: f.runner }),
      council: new CouncilController({ ...f, store: reloaded }) });
    t.after(() => restarted.server.close());
    const api = async (route: string, method = "GET") => {
      const response = await fetch(restarted.url + "/api/" + route, { method });
      assert.equal(response.status, 200);
      return response.json();
    };
    assert.deepEqual((await api("councils/" + id)).council, result);
    assert.equal((await api("councils/interrupted")).council.status, "failed");
    assert.equal((await api("projects")).projects[0].id, result.projectId);
    if (seeded) assert.deepEqual((await api("threads")).threads, [oldThread]);
    await api("councils/" + id, "DELETE");
    assert.ok(!existsSync(artifacts));
    const final = openStore();
    assert.equal(final.getCouncil(id), undefined);
    assert.equal(final.getCouncil("interrupted")?.status, "failed");
    assert.deepEqual(snapshot(f.projectPath), before);

    const writes = renames.mock.calls.map(call => call.arguments.map(String));
    assert.ok(writes.length > 0);
    for (const [tmp, destination] of writes) {
      assert.ok(destination.startsWith(path.join(externalRoot, "stores") + path.sep), destination);
      assert.equal(path.basename(destination), "remio-state.json");
      assert.equal(path.dirname(tmp), path.dirname(destination));
      assert.match(tmp, /\.tmp$/);
    }
  });
}

test("all council routes, SSE, persisted ROI feedback, promotion defaults and restart recovery", { timeout: 90000 }, async t => {
  const f = fixture(t, async req => {
    if (req.workdir === f.projectPath) return { outputText: essay(req) };
    return { outputText: JSON.stringify({ summary: "计划", goals: [], targetFiles: [], nonGoals: [], doneChecks: [],
      workerAgent: "codex-astra", items: [{ title: "核对", prompt: "核对约束" }] }) };
  });
  initProjectDir(f.projectPath, true);
  assert.deepEqual(f.store.listCouncils(), []);
  const server = createRemioServer(f);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/api/";
  async function api(method: string, route: string, expected: number, body?: unknown) {
    const response = await fetch(base + "councils" + route, { method, body: JSON.stringify(body) });
    const payload = await response.json();
    assert.equal(response.status, expected, method + " " + route + " " + (payload.error ?? ""));
    return payload;
  }
  const abort = new AbortController();
  t.after(() => abort.abort());
  const events = await fetch(base + "events", { signal: abort.signal });
  const reader = events.body!.getReader();
  const decoder = new TextDecoder();
  assert.match(decoder.decode((await reader.read()).value), /connected/);
  await api("POST", "", 400, {});
  for (const patch of [{ question: " " }, { title: 42 }, { createDirIfMissing: "yes" }]) {
    await api("POST", "", 400, { projectPath: f.projectPath, question: "why", ...patch });
  }
  const { council } = await api("POST", "", 201, { projectPath: f.projectPath, question: "如何取舍", title: "圆桌" });
  const route = "/" + council.id;
  const final = await f.done.promise;
  assert.equal(final.status, "completed", final.error ?? undefined);
  assert.deepEqual((await api("GET", route, 200)).council, final);
  assert.deepEqual((await api("GET", "?projectId=" + council.projectId, 200)).councils, [final]);
  assert.deepEqual((await api("GET", "?projectId=missing", 200)).councils, []);
  const roi = { decisionImpact: "changed", readingValue: "worthwhile", note: "省了一次返工" };
  for (const patch of [{ decisionImpact: "invalid" }, { readingValue: false }, { note: 2 }]) {
    await api("POST", route + "/feedback", 400, { ...roi, ...patch });
  }
  const feedback = (await api("POST", route + "/feedback", 200, roi)).council.feedback;
  assert.ok(Date.parse(feedback.updatedAt));
  assert.deepEqual(feedback, { ...roi, updatedAt: feedback.updatedAt });
  assert.deepEqual(new RemioStore(f.stateFile).getCouncil(final.id)?.feedback, feedback);
  for (const body of [{}, { kind: "bad" }, { kind: "thread", modelPreference: "bad" }, { kind: "thread", executionMode: "bad" }, { kind: "night_shift", executionMode: "auto" }, { kind: "night_shift", prompt: false }]) {
    await api("POST", route + "/promote", 400, body);
  }
  const autoSource = f.store.saveCouncil({ ...final, id: "auto-promote", promotedThreadId: null, promotedNightShiftId: null });
  const { thread: autoThread } = await api("POST", "/" + autoSource.id + "/promote", 201, { kind: "thread", executionMode: "auto" });
  assert.equal(autoThread.executionMode, "auto");
  await f.orchestrator.waitForIdle(autoThread.id);
  const { thread, council: promoted } = await api("POST", route + "/promote", 201, { kind: "thread" });
  assert.equal(promoted.promotedThreadId, thread.id);
  assert.equal(thread.workspaceMode, "worktree");
  assert.equal(thread.executionMode, "approve-plan");
  assert.ok(thread.prompt.includes(final.synthesis!) && thread.prompt.includes(final.question));
  await f.orchestrator.waitForIdle(thread.id);
  const { nightShift, council: both } = await api("POST", route + "/promote", 201,
    { kind: "night_shift", title: "按夜执行", prompt: "覆盖提案", modelPreference: "codex-astra" });
  assert.equal(both.promotedThreadId, thread.id);
  assert.equal(both.promotedNightShiftId, nightShift.id);
  assert.deepEqual([nightShift.title, nightShift.goal, nightShift.autoStart, nightShift.modelPreference], ["按夜执行", "覆盖提案", false, "codex-astra"]);
  await f.nightShift.waitForIdle(nightShift.id);
  await api("POST", route + "/promote", 400, { kind: "thread" });
  const reloaded = new RemioStore(f.stateFile);
  assert.equal(reloaded.getCouncil(final.id)?.promotedNightShiftId, nightShift.id);
  assert.equal(reloaded.getCouncil(final.id)?.promotedThreadId, thread.id);
  f.store.saveCouncil({ ...final, id: "interrupted", status: "running", synthesis: null, finishedAt: null });
  const restarted = await startRemioServer({ port: 0 }, f);
  t.after(() => restarted.server.close());
  assert.match(f.store.getCouncil("interrupted")!.error!, /服务重启/);
  assert.equal(f.store.getCouncil("interrupted")?.status, "failed");
  assert.equal(f.store.getCouncil(final.id)?.status, "completed");
  assert.deepEqual(await api("DELETE", route, 200), { ok: true });
  await api("GET", route, 404);
  await api("POST", route + "/feedback", 404, roi);
  assert.equal(new RemioStore(f.stateFile).getCouncil(final.id), undefined);
  assert.ok(!existsSync(path.join(f.root, "councils", final.id)));
  let frames = "";
  while (!frames.includes("event: council_deleted\n")) frames += decoder.decode((await reader.read()).value, { stream: true });
  assert.match(frames, /event: council_updated\ndata: /);
  assert.ok(frames.includes('"councilId":"' + final.id + '"'));
  abort.abort();
});
