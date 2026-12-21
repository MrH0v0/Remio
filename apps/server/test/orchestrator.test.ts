import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { AutoloopClient } from "../src/autoloop-client.ts";
import { AutoloopStageRunner, extractJsonResult, RemioOrchestrator } from "../src/orchestrator.ts";
import { startRemioServer } from "../src/server.ts";
import type { StageRunRequest } from "../src/orchestrator.ts";
import { RemioStore } from "../src/store.ts";
import type { Mandate, SiteSnapshot, SupervisorDecision } from "../src/types.ts";
import { git, initProjectDir } from "../src/worktree.ts";

const mandate: Mandate = { summary: "Create result.txt", goals: ["write result"], targetFiles: ["result.txt"], workerAgent: "codex-sol",
  nonGoals: [], doneChecks: ["file exists"], verifyCommand: 'node -e "process.exit(0)"' };
const proceed: SupervisorDecision = { action: "proceed_verify", reason: "Inspect the result" };
const doneCheckResults = [{ index: 0, check: "file exists", passed: true, evidence: "result.txt" }];

function temp(t: TestContext) {
  const dir = mkdtempSync(path.join(tmpdir(), "remio b3-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  return dir;
}

function fixture(t: TestContext, respond: (req: StageRunRequest) => unknown, maxRounds = 6, verifyFastPath = true) {
  const dir = temp(t);
  const projectPath = path.join(dir, "项目");
  initProjectDir(projectPath, true);
  const storePath = path.join(dir, "state", "remio.json");
  const store = new RemioStore(storePath);
  const calls: StageRunRequest[] = [];
  const cleaned: string[] = [];
  const orchestrator = new RemioOrchestrator({ store, defaultMaxRounds: maxRounds, verifyFastPath, runner: {
    async runStage(req) {
      calls.push(req);
      const result = respond(req);
      if (typeof result === "string") return { outputText: result };
      writeFileSync(req.outputFilePath, JSON.stringify(result));
      return { outputText: "See output file" };
    },
    async cleanupThread(id) { cleaned.push(id); },
  } });
  return { store, storePath, calls, cleaned, orchestrator, projectPath };
}

test("approval suspends, worker resumes, verification and merge use real files", async t => {
  const { orchestrator, calls, store, storePath, cleaned, projectPath } = fixture(t, req => {
    switch (req.stage) {
      case "plan": return { ...mandate, needsCarbonScan: true, verifyCommand: process.platform === "win32"
        ? "if (!(Test-Path result.txt)) { exit 1 }" : "test -f result.txt" };
      case "carbon_scan": return "Repository scan notes";
      case "execute":
        assert.match(req.prompt, /Repository scan notes/);
        if (req.round === 2) writeFileSync(path.join(req.workdir, "result.txt"), "verified");
        return "worker " + req.round;
      case "supervise": return req.round === 1 ? { action: "continue", reason: "Write the file" } : proceed;
      case "review": return { passed: true, humanSummary: "Verified", findings: [], doneCheckResults };
    }
  });
  const initial = await orchestrator.createThread({ projectPath, prompt: "Implement", modelPreference: "codex-astra" });
  const id = initial.id;
  assert.equal(initial.status, "queued");
  assert.equal((await orchestrator.waitForIdle(id)).status, "awaiting_approval");
  await orchestrator.approvePlan(id, "keep the output short");
  await orchestrator.waitForIdle(id);
  assert.match(calls.at(-1)!.prompt, /keep the output short/);
  assert.deepEqual(calls.map(r => r.stage), ["plan", "carbon_scan", "plan"]);
  await orchestrator.approvePlan(id);
  const ready = await orchestrator.waitForIdle(id);
  assert.equal(ready.status, "ready_to_merge", ready.error ?? undefined);
  assert.deepEqual(calls.filter(r => r.stage === "execute").map(r => [r.agent, r.resume]), [["codex-astra", false], ["codex-astra", true]]);
  assert.equal(JSON.parse(readFileSync(path.join(initial.workdir, ".remio/snapshots/round-1.json"), "utf8")).verifyExitCode, null);
  assert.equal(JSON.parse(readFileSync(ready.proofArtifacts[0].path, "utf8")).verifyExitCode, 0);
  assert.deepEqual(new RemioStore(storePath).getThread(id), JSON.parse(JSON.stringify(ready)));
  assert.equal(orchestrator.getThreadDiff(id)?.files[0].path, "result.txt");
  writeFileSync(path.join(projectPath, "result.txt"), "user edit");
  const refused = await orchestrator.mergeThread(id);
  assert.equal(refused.merge.merged, false);
  assert.equal(refused.thread.status, "ready_to_merge");
  assert.equal(refused.thread.neonSessionReady, true);
  assert.equal(existsSync(refused.thread.proofArtifacts[0].path), true);
  rmSync(path.join(projectPath, "result.txt"));
  if (process.platform === "win32") {
    store.updateThread(id, { workdir: ready.workdir.toUpperCase() });
  }
  const merged = await orchestrator.mergeThread(id, "Add verified result");
  assert.equal(merged.merge.merged, true);
  assert.equal(merged.thread.status, "merged");
  assert.equal(merged.thread.neonSessionReady, false);
  assert.equal(JSON.parse(readFileSync(merged.thread.proofArtifacts[0].path, "utf8")).verifyExitCode, 0);
  assert.equal(git(projectPath, "branch", "--show-current").trim(), "main");
  assert.equal(readFileSync(path.join(projectPath, "result.txt"), "utf8"), "verified");
  assert.equal(existsSync(initial.workdir), false);
  assert.deepEqual(cleaned, [id]);
});

test("steering, switching sessions and answering a human card", async t => {
  const decisions = [
    { action: "steer", nextPrompt: "limit the edit" }, { action: "switch_agent", nextAgent: "claude-opus" },
    { action: "ask_human", humanQuestion: { title: "Output?", text: "Choose a format", options: ["JSON"] } }, proceed,
  ];
  const { orchestrator, projectPath, calls, cleaned } = fixture(t, req => {
    if (req.stage === "plan") return mandate;
    if (req.stage === "supervise") return { reason: "next step", ...decisions[req.round - 1] };
    if (req.stage === "review") return { passed: true, findings: [], humanSummary: "done", doneCheckResults };
    return "edited";
  });
  const { id } = await orchestrator.createThread({ projectPath, prompt: "work", executionMode: "auto" });
  const blocked = await orchestrator.waitForIdle(id);
  assert.equal(blocked.status, "blocked_on_human");
  assert.deepEqual(cleaned, [id]);
  assert.equal(blocked.timeline.at(-1)?.summary, "Choose a format");
  await orchestrator.answerHumanBlock(id, { choice: 0, text: "use JSON" });
  assert.equal((await orchestrator.waitForIdle(id)).status, "ready_to_merge");
  const workers = calls.filter(r => r.stage === "execute");
  assert.deepEqual(workers.map(w => [w.agent, w.resume]), [["codex-sol", false], ["codex-sol", true], ["claude-opus", false], ["claude-opus", true]]);
  assert.match(workers[1].prompt, /limit the edit/);
  assert.match(workers[3].prompt, /use JSON/);
});

test("review retry preserves session, round cap suspends until explicit extension", async t => {
  const { orchestrator, projectPath, calls } = fixture(t, req => {
    if (req.stage === "plan") return mandate;
    if (req.stage === "execute") {
      writeFileSync(path.join(req.workdir, "result.txt"), req.round === 1 ? "partial" : "fixed");
      return "updated";
    }
    if (req.stage === "supervise") return req.round === 2 ? { action: "continue", reason: "one more check" } : proceed;
    return { passed: req.round > 1, retryPrompt: "fix the output", humanSummary: "review", findings: [], doneCheckResults };
  }, 2);
  const { id } = await orchestrator.createThread({ projectPath, prompt: "work", executionMode: "auto" });
  const blocked = await orchestrator.waitForIdle(id);
  assert.equal(blocked.status, "blocked_on_human");
  assert.equal(blocked.rounds, 2);
  const retry = calls.find(r => r.stage === "execute" && r.round === 2)!;
  assert.equal(retry.resume, true);
  assert.match(retry.prompt, /fix the output/);
  await orchestrator.answerHumanBlock(id, { text: "continue" });
  const ready = await orchestrator.waitForIdle(id);
  assert.equal(ready.status, "ready_to_merge");
  assert.equal(ready.maxRounds, 5);
  assert.equal(ready.lastReview?.passed, true);
  assert.equal(readFileSync(path.join(ready.workdir, "result.txt"), "utf8"), "fixed");
});

test("stage runner routes distinct rules, observes hub facts, polls and cancels", { timeout: 15000 }, async t => {
  const workdir = temp(t);
  const rulesPath = path.join(workdir, "rules.json");
  writeFileSync(rulesPath, JSON.stringify({ agents: { "gemini-neon": {}, "codex-sol": {} }, rules: [{ name: "other" }] }));
  const outputFilePath = path.join(workdir, "output.json");
  const rules = () => JSON.parse(readFileSync(rulesPath, "utf8")).rules;
  let emitted = 0;
  let streamCount = 0;
  let outcomes = 0;
  let cancel = false;
  const abort = new AbortController();
  let ruleName = "";
  const hub = createServer(async (req, res) => {
    if (req.url?.startsWith("/v1/stream")) {
      streamCount++;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write("data: {\"seq\":1}\n\n");
      return;
    }
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/v1/events") {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const { type } = JSON.parse(raw);
      assert.match(type, /^[a-z][a-z0-9_.-]{0,63}$/);
      const matched = rules().filter((r: { when?: { types: string[] } }) => r.when?.types.includes(type));
      assert.equal(matched.length, 1);
      ruleName = matched[0].name;
      assert.equal(existsSync(outputFilePath), false);
      outcomes = 0;
      res.end(JSON.stringify({ event: ++emitted }));
    } else if (req.url === "/v1/events/" + emitted) {
      const done = ++outcomes >= 3 && emitted < 3;
      if (done) writeFileSync(outputFilePath, emitted === 2 ? "\uFEFF \r\n" : '{"ok":true}');
      res.end(JSON.stringify({ runs: [{ run: 42, state: done ? "done" : "running", rule: ruleName, summary: "finished" }] }));
      if (emitted === 3) abort.abort();
    } else if (req.url === "/v1/runs/42/cancel") {
      cancel = true;
      res.end('{"ok":true}');
    } else { res.writeHead(404); res.end(); }
  });
  hub.listen(0, "127.0.0.1");
  await once(hub, "listening");
  t.after(() => { hub.closeAllConnections(); hub.close(); });
  const client = new AutoloopClient({ url: "http://127.0.0.1:" + (hub.address() as AddressInfo).port, ownerKey: "mock", sourceKey: "mock", sourceName: "local" });
  const runner = new AutoloopStageRunner({ client, syncOptions: { rulesPath }, pollIntervalMs: 20 });
  const request: StageRunRequest = { threadId: "thread-1", stage: "plan", round: 1, agent: "gemini-neon", workdir, prompt: "test", resume: false, outputFilePath };
  await runner.runStage(request);
  assert.deepEqual(extractJsonResult(outputFilePath, ""), { ok: true });
  const execute: StageRunRequest = { ...request, stage: "execute", agent: "codex-sol" };
  assert.deepEqual(await runner.runStage(execute), { autoloopRunId: 42, outputText: "finished" });
  assert.deepEqual(rules().slice(1).map((r: { name: string; group: string; parallel: number }) => [r.name, r.group, r.parallel]),
    [["remio:thread-1:gemini-neon", "remio-fast", 4], ["remio:thread-1:codex-sol", "remio-workers", 4]]);
  assert.ok(streamCount >= 2);
  await assert.rejects(runner.runStage(execute, abort.signal), /abort/i);
  assert.equal(cancel, true);
  await runner.cleanupThread("thread-1", "codex-sol");
  assert.deepEqual(rules().map((rule: { name: string }) => rule.name), ["other", "remio:thread-1:gemini-neon"]);
  await runner.cleanupThread("thread-1");
  assert.deepEqual(rules(), [{ name: "other" }]);
});

test("aborting a hung outcome poll stops waiting even if remote cancellation fails", { timeout: 5000 }, async t => {
  const dir = temp(t);
  const rulesPath = path.join(dir, "rules.json");
  writeFileSync(rulesPath, JSON.stringify({ agents: { "codex-sol": {} }, rules: [] }));
  const polling = Promise.withResolvers<void>();
  let polls = 0;
  let cancellations = 0;
  const hub = createServer((req, res) => {
    if (req.url === "/v1/events") return res.end('{"event":1}');
    if (req.url === "/v1/events/1") {
      if (++polls === 1) { polling.resolve(); return; }
      return res.end('{"runs":[{"run":7,"state":"running"}]}');
    }
    if (req.url === "/v1/runs/7/cancel") {
      cancellations++;
      return res.writeHead(503).end('{"error":"offline"}');
    }
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(": connected\n\n");
  });
  hub.listen(0, "127.0.0.1");
  await once(hub, "listening");
  t.after(() => { hub.closeAllConnections(); hub.close(); });
  const url = "http://127.0.0.1:" + (hub.address() as AddressInfo).port;
  const client = new AutoloopClient({ url, ownerKey: "mock", sourceKey: "mock", sourceName: "local" });
  const runner = new AutoloopStageRunner({ client, syncOptions: { rulesPath }, pollIntervalMs: 60_000 });
  const abort = new AbortController();
  const pending = runner.runStage({ threadId: "a", stage: "execute", agent: "codex-sol", workdir: dir, round: 1,
    prompt: "work", resume: false, outputFilePath: path.join(dir, "output") }, abort.signal);
  await polling.promise;
  const reason = new Error("本地取消");
  abort.abort(reason);
  await assert.rejects(pending, error => error === reason);
  assert.equal(cancellations, 1);
});

test("review context spills to .remio/inputs under Windows CLI limits and resumeThread recovers reviewing threads", async t => {
  let failReviewOnce = true;
  const { orchestrator, store, projectPath, calls } = fixture(t, req => {
    if (req.stage === "plan") return mandate;
    if (req.stage === "execute") {
      writeFileSync(path.join(req.workdir, "big.txt"), "line\n".repeat(4000));
      return "wrote big file";
    }
    if (req.stage === "supervise") {
      assert.ok(req.prompt.length < 12_000);
      assert.ok(existsSync(path.join(req.workdir, ".remio/inputs/supervise-round-1.json")));
      return proceed;
    }
    if (req.stage === "review") {
      assert.ok(req.prompt.length < 12_000, "review prompt must stay under Windows CLI length limits");
      const input = JSON.parse(readFileSync(path.join(req.workdir, ".remio/inputs/review-round-1.json"), "utf8"));
      assert.equal(input.diff.files[0].path, "big.txt");
      if (failReviewOnce) {
        failReviewOnce = false;
        throw new Error("simulated restart during review");
      }
      return { passed: true, humanSummary: "Recovered cleanly", findings: [], doneCheckResults: [{ ...doneCheckResults[0], evidence: "big.txt" }] };
    }
    return "";
  }, 6, false);
  const { id } = await orchestrator.createThread({ projectPath, prompt: "big change", executionMode: "auto" });
  const failed = await orchestrator.waitForIdle(id);
  assert.equal(failed.status, "failed");
  // Simulate a thread left in `reviewing` across a server restart.
  store.updateThread(id, { status: "reviewing", error: null });
  const beforeCount = calls.length;
  await orchestrator.resumeThread(id);
  const recovered = await orchestrator.waitForIdle(id);
  assert.equal(recovered.status, "ready_to_merge");
  assert.deepEqual(calls.slice(beforeCount).map(c => c.stage), ["review"]);
});

test("startup persists each interrupted stage, prunes once, and resumes the saved round", async t => {
  const dir = temp(t);
  function workdir(name: string) {
    const subdir = path.join(dir, name);
    mkdirSync(subdir);
    return subdir;
  }
  const storePath = path.join(dir, "state.json");
  const store = new RemioStore(storePath);
  const rulesPath = path.join(dir, "rules.json");
  let writes = 0;
  const runner = new AutoloopStageRunner({ client: null, syncOptions: { rulesPath, validateCommand() { writes++; } } });
  const gate = Promise.withResolvers<void>();
  const calls: StageRunRequest[] = [];
  t.mock.method(runner, "runStage", async (req: StageRunRequest) => {
    calls.push(req);
    if (req.stage === "plan") {
      if (req.prompt.includes("hold-active-thread")) await gate.promise;
      return { outputText: JSON.stringify(mandate) };
    }
    if (req.stage === "execute") return { outputText: "worker evidence" };
    if (req.stage === "supervise") return { outputText: JSON.stringify(proceed) };
    return { outputText: JSON.stringify({ passed: true, findings: [], humanSummary: "完成", doneCheckResults }) };
  });
  const orchestrator = new RemioOrchestrator({ store, runner });
  const live = await orchestrator.createThread({ projectPath: workdir("live"), prompt: "hold-active-thread" });
  const snapshot: SiteSnapshot = { round: 2, capturedAt: "", workerAgent: "codex-sol", workerOutputTail: "已完成第二轮",
    isGitRepo: false, branch: null, changedFiles: [], diffPatchPreview: "", diffStat: "", gitStatusShort: "",
    verifyCommand: null, verifyExitCode: null, verifyOutputTail: "" };
  const stages = ["queued", "planning", "executing", "supervising", "verifying", "reviewing"] as const;
  for (const status of stages) store.saveThread({ ...live, id: status, workdir: workdir(status), prompt: "恢复", status, mandate,
    rounds: 2, maxRounds: 2, lastSnapshot: ["supervising", "reviewing"].includes(status) ? snapshot : null });
  for (const status of ["failed", "merged", "discarded", "blocked_on_human", "awaiting_approval", "ready_to_merge"] as const) {
    store.saveThread({ ...live, id: status, status, workdir: workdir(status) });
  }
  store.saveThread({ ...live, id: "missing", status: "executing", workdir: path.join(dir, "不存在") });
  store.saveThread({ ...live, id: "wrong-tree", status: "reviewing", workspaceMode: "worktree" });
  store.saveThread({ ...live, id: "no-mandate", workdir: workdir("no-mandate"), status: "supervising", prompt: "重新规划", mandate: null });
  const keep = [live.id, "blocked_on_human", "awaiting_approval", "ready_to_merge"];
  const ruleNames = (id: string) => ["remio:" + id + ":gemini-neon", "remio:" + id + ":codex-sol"];
  const user = { name: "daily-remio:用户" };
  const names = [...keep, ...stages, "missing", "wrong-tree", "no-mandate", "failed", "merged", "discarded", "deleted"].flatMap(ruleNames);
  writeFileSync(rulesPath, "\uFEFF" + JSON.stringify({ agents: {}, rules: [user, ...names.map(name => ({ name }))] }));
  const { server, url } = await startRemioServer({ port: 0 }, { store, orchestrator });
  t.after(() => { server.closeAllConnections(); server.close(); });
  assert.equal((await fetch(url + "/api/threads/executing").then(r => r.json())).thread.status, "failed");
  assert.deepEqual(JSON.parse(readFileSync(rulesPath, "utf8")).rules, [user, ...keep.flatMap(ruleNames).map(name => ({ name }))]);
  assert.equal(store.getThread(live.id)?.status, "planning");
  orchestrator.recoverOnStartup();
  assert.equal(writes, 1);
  gate.resolve();
  await orchestrator.waitForIdle(live.id);
  const disk = new RemioStore(storePath);
  for (const stage of stages) {
    const interrupted = disk.getThread(stage)!;
    assert.equal(interrupted.status, "failed");
    assert.equal(interrupted.interruptedStage, stage);
    assert.match(interrupted.error!, /服务重启/);
    assert.deepEqual(interrupted.timeline.map(e => [e.kind, e.stage]), [["error", stage]]);
    const before = calls.length;
    await Promise.all([orchestrator.resumeThread(stage), orchestrator.resumeThread(stage)]);
    const resumed = await orchestrator.waitForIdle(stage);
    const planning = stage === "queued" || stage === "planning";
    assert.equal(resumed.status, planning ? "awaiting_approval" : "ready_to_merge", resumed.error ?? undefined);
    assert.equal(resumed.error, null);
    assert.equal(resumed.interruptedStage, undefined);
    assert.equal(resumed.rounds, 2);
    const expected = planning ? ["plan"] : stage === "executing" ? ["execute", "supervise", "review"]
      : stage === "supervising" ? ["supervise", "review"] : ["review"];
    assert.deepEqual(calls.slice(before).map(req => req.stage), expected);
    if (stage === "supervising") assert.equal(resumed.lastSnapshot?.workerOutputTail, snapshot.workerOutputTail);
  }
  for (const [id, message] of [["missing", /工作目录/], ["wrong-tree", /工作树/]] as const) {
    assert.match(store.getThread(id)!.error!, message);
    await assert.rejects(orchestrator.resumeThread(id), message);
  }
  await orchestrator.resumeThread("no-mandate");
  assert.equal((await orchestrator.waitForIdle("no-mandate")).status, "awaiting_approval");
  await assert.rejects(orchestrator.resumeThread("failed"), /无法恢复/);
});

test("cancel wins against late work, failures clean rules, and deletion tolerates a late rejection", async t => {
  const dir = temp(t);
  const store = new RemioStore(path.join(dir, "state.json"));
  const rulesPath = path.join(dir, "rules.json");
  const runner = new AutoloopStageRunner({ client: null, syncOptions: { rulesPath } });
  let worker = Promise.withResolvers<{ outputText: string }>();
  const other = [{ name: "user-rule" }, { name: "remio:other:execute" }];
  const transitions: string[] = [];
  const runs = t.mock.method(runner, "runStage", (req: StageRunRequest, signal: AbortSignal) => {
    signal.addEventListener("abort", () => transitions.push("abort"), { once: true });
    writeFileSync(rulesPath, JSON.stringify({ agents: {}, rules: [...other, { name: "remio:" + req.threadId + ":gemini-neon" }] }));
    return worker.promise;
  });
  const orchestrator = new RemioOrchestrator({ store, runner });
  let reentered = false;
  store.subscribe(event => {
    if (event.type !== "thread.updated") return;
    if (event.thread.status === "failed") transitions.push("failed");
    if (event.thread.status === "planning" && !reentered) {
      reentered = true;
      void orchestrator.resumeThread(event.thread.id);
    }
  });
  const create = () => orchestrator.createThread({ projectPath: dir, prompt: "work" });
  const thread = await create();
  assert.equal(runs.mock.callCount(), 1);
  const cancel = orchestrator.cancelThread(thread.id);
  worker.resolve({ outputText: JSON.stringify(mandate) });
  const cancelled = await cancel;
  assert.equal(cancelled.status, "failed");
  assert.match(cancelled.error!, /取消/);
  assert.equal(cancelled.mandate, null);
  assert.deepEqual(transitions, ["abort", "failed"]);
  await assert.rejects(orchestrator.resumeThread(thread.id), /无法恢复/);
  const remaining = () => JSON.parse(readFileSync(rulesPath, "utf8")).rules;
  assert.deepEqual(remaining(), other);
  worker = Promise.withResolvers();
  const failed = await create();
  worker.reject(new Error("校验失败"));
  const saved = await orchestrator.waitForIdle(failed.id);
  assert.equal(saved.status, "failed");
  assert.equal(saved.timeline.at(-1)?.kind, "error");
  assert.match(saved.timeline.at(-1)!.summary, /校验失败/);
  assert.deepEqual(remaining(), other);
  worker = Promise.withResolvers();
  const deleted = await create();
  const idle = orchestrator.waitForIdle(deleted.id);
  store.deleteThread(deleted.id);
  worker.reject(new Error("late rejection"));
  await assert.rejects(idle, /Unknown thread/);
  assert.equal(store.getThread(deleted.id), undefined);
  assert.deepEqual(remaining(), other);
});

test("stage JSON accepts BOM, wrapped files and fallback summaries only for empty or missing files", t => {
  const file = path.join(temp(t), "结果.json");
  const json = '{"summary":"完成"}';
  const wrap = "\uFEFF```json\r\n" + json + "\r\n```";
  const expected = JSON.parse(json);
  assert.deepEqual(extractJsonResult(file, "总结\n" + wrap), expected);
  for (const contents of ["\uFEFF" + json, wrap, "", "\uFEFF  \r\n"]) {
    writeFileSync(file, contents);
    assert.deepEqual(extractJsonResult(file, "总结 " + json), expected);
  }
  writeFileSync(file, "{broken}");
  assert.throws(() => extractJsonResult(file, json), /Invalid or missing JSON/);
});

test("stage runner retries transient loopback failures on emit and outcome polling", { timeout: 10000 }, async t => {
  const dir = temp(t);
  const rulesPath = path.join(dir, "rules.json");
  writeFileSync(rulesPath, JSON.stringify({ agents: { "gemini-neon": {} }, rules: [] }));
  const outputFilePath = path.join(dir, "plan.json");
  const emitIds: string[] = [];
  let emitAttempts = 0;
  let pollAttempts = 0;
  const hub = createServer(async (req, res) => {
    if (req.url?.startsWith("/v1/stream")) {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(": connected\n\n");
      return;
    }
    if (req.url === "/v1/events") {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      emitIds.push(JSON.parse(raw).id);
      if (++emitAttempts === 1) {
        req.socket.destroy();
        return;
      }
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ event: 9 }));
      return;
    }
    if (req.url === "/v1/events/9") {
      pollAttempts++;
      if (pollAttempts === 1) {
        req.socket.destroy();
        return;
      }
      if (pollAttempts === 2) {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end('{"error":"temporary overload"}');
        return;
      }
      writeFileSync(outputFilePath, '{"summary":"ok"}');
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ runs: [{ run: 52, rule: "remio:t-retry:gemini-neon", state: "done", summary: "ok" }] }));
      return;
    }
    res.writeHead(404).end();
  });
  hub.listen(0, "127.0.0.1");
  await once(hub, "listening");
  t.after(() => { hub.closeAllConnections(); hub.close(); });
  const client = new AutoloopClient({ url: "http://127.0.0.1:" + (hub.address() as AddressInfo).port, ownerKey: "owner-secret", sourceKey: "source-secret", sourceName: "local" });
  const runner = new AutoloopStageRunner({ client, syncOptions: { rulesPath }, pollIntervalMs: 10, transientRetries: 3, retryBaseDelayMs: 5 });
  const result = await runner.runStage({
    threadId: "t-retry", stage: "plan", round: 1, agent: "gemini-neon", workdir: dir, prompt: "plan", resume: false, outputFilePath,
  });
  assert.equal(result.autoloopRunId, 52);
  assert.equal(emitAttempts, 2);
  assert.equal(emitIds[0], emitIds[1]);
  assert.equal(pollAttempts, 3);
});

test("runtime failure saves interruptedStage for breakpoint resume and allowRestart recovers cancelled threads", async t => {
  let failReviewOnce = true;
  const { orchestrator, projectPath, calls } = fixture(t, req => {
    if (req.stage === "plan") return mandate;
    if (req.stage === "execute") {
      writeFileSync(path.join(req.workdir, "result.txt"), "ok");
      return "wrote";
    }
    if (req.stage === "supervise") return proceed;
    if (req.stage === "review") {
      if (failReviewOnce) {
        failReviewOnce = false;
        throw new Error("simulated review blip");
      }
      return { passed: true, humanSummary: "恢复后通过", findings: [], doneCheckResults };
    }
    return "";
  });
  const { id } = await orchestrator.createThread({ projectPath, prompt: "test recovery", executionMode: "auto" });
  const failed = await orchestrator.waitForIdle(id);
  assert.equal(failed.status, "failed");
  assert.equal(failed.interruptedStage, "reviewing");
  assert.equal(failed.timeline.at(-1)?.title, "线程执行失败");
  const before = calls.length;
  await orchestrator.resumeThread(id);
  const recovered = await orchestrator.waitForIdle(id);
  assert.equal(recovered.status, "ready_to_merge", recovered.error ?? undefined);
  assert.deepEqual(calls.slice(before).map(req => req.stage), ["review"]);

  const cancelled = await orchestrator.cancelThread(id);
  assert.equal(cancelled.status, "failed");
  assert.equal(cancelled.interruptedStage, undefined);
  await assert.rejects(orchestrator.resumeThread(id), /无法恢复/);
  await orchestrator.resumeThread(id, { allowRestart: true });
  const restarted = await orchestrator.waitForIdle(id);
  assert.equal(restarted.status, "ready_to_merge", restarted.error ?? undefined);
});

test("AutoloopStageRunner starts streamFacts from latest hub seq instead of replaying from 0", async t => {
  const dir = temp(t);
  const rulesPath = path.join(dir, "rules.json");
  writeFileSync(rulesPath, JSON.stringify({ agents: { "gemini-neon": {} }, rules: [] }));
  const outputFilePath = path.join(dir, "out.json");
  const streamAfterValues: string[] = [];
  let outcomePolls = 0;
  const hub = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/v1/state") {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ seq: 7042, cards: [], agents: [], runs: [] }));
      return;
    }
    if (url.pathname === "/v1/stream") {
      streamAfterValues.push(url.searchParams.get("after") ?? "");
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write('data: {"seq":7043,"changes":[{"table":"cards","row":{"id":1}}]}\n\n');
      res.write('data: {"seq":7044,"changes":[{"table":"runs","row":{"id":61}}]}\n\n');
      res.end();
      return;
    }
    if (url.pathname === "/v1/events") {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ event: 99, routed: ["remio:t-seq:gemini-neon"] }));
      return;
    }
    if (url.pathname === "/v1/events/99") {
      outcomePolls++;
      res.setHeader("Content-Type", "application/json");
      if (outcomePolls < 2) {
        res.end(JSON.stringify({ runs: [{ run: 61, rule: "remio:t-seq:gemini-neon", state: "claimed" }] }));
      } else {
        writeFileSync(outputFilePath, '{"ok":true}');
        res.end(JSON.stringify({ runs: [{ run: 61, rule: "remio:t-seq:gemini-neon", state: "done", summary: "ok" }] }));
      }
      return;
    }
    res.writeHead(404).end();
  });
  hub.listen(0, "127.0.0.1");
  await once(hub, "listening");
  t.after(() => { hub.closeAllConnections(); hub.close(); });
  const client = new AutoloopClient({ url: "http://127.0.0.1:" + (hub.address() as AddressInfo).port, ownerKey: "owner-secret", sourceKey: "source-secret", sourceName: "local" });
  const runner = new AutoloopStageRunner({ client, syncOptions: { rulesPath }, pollIntervalMs: 30 });
  const result = await runner.runStage({
    threadId: "t-seq", stage: "plan", round: 1, agent: "gemini-neon", workdir: dir, prompt: "plan", resume: false, outputFilePath,
  });
  assert.equal(result.autoloopRunId, 61);
  assert.deepEqual(streamAfterValues, ["7042"]);
});
