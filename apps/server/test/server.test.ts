import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { RemioOrchestrator } from "../src/orchestrator.ts";
import { createRemioServer } from "../src/server.ts";
import { RemioStore } from "../src/store.ts";
import type { StoreListener } from "../src/store.ts";
import { listenForFetch } from "./http-listener.ts";

// Parallel Windows suites share Git and PowerShell process startup time across both worktree lifecycles.
test("local JSON API, live store events, static files and worktree lifecycle", { timeout: process.platform === "win32" ? 120_000 : 30_000 }, async t => {
  const root = mkdtempSync(path.join(tmpdir(), "remio-api-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const store = new RemioStore(path.join(root, "state.json"));
  const orchestrator = new RemioOrchestrator({ store, runner: {
    async runStage(req) {
      switch (req.stage) {
        case "plan": return { outputText: JSON.stringify({ summary: "Create file", goals: [], targetFiles: [], nonGoals: [], doneChecks: [], workerAgent: "codex-sol" }) };
        case "execute":
          writeFileSync(path.join(req.workdir, "result.txt"), "done");
          return { outputText: "done" };
        case "supervise": return { outputText: JSON.stringify({ action: "proceed_verify", reason: "done" }) };
        case "review": return { outputText: JSON.stringify({ passed: true, humanSummary: "ok", findings: [] }) };
        default: throw new Error("Unexpected stage");
      }
    },
    async cleanupThread() {},
  } });
  const staticDir = path.join(root, "dist");
  mkdirSync(staticDir);
  writeFileSync(path.join(staticDir, "index.html"), "<main>Remio</main>");
  const server = createRemioServer({ store, orchestrator, staticDir });
  const base = await listenForFetch(server);
  t.after(() => { server.closeAllConnections(); server.close(); });
  async function api(route: string, body?: object, status = 200) {
    const res = await fetch(base + "/api/" + route, body === undefined ? {} : { method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json" } });
    assert.equal(res.status, status, route);
    assert.equal(res.headers.get("content-type"), "application/json; charset=utf-8");
    assert.equal(res.headers.get("cache-control"), "no-store");
    return res.json();
  }
  const health = await api("health");
  assert.equal(health.ok, true);
  assert.equal(health.name, "Remio");
  assert.equal(health.autoloop.connected, false);
  assert.equal((await api("autoloop/state")).connected, false);
  assert.equal(await (await fetch(base)).text(), "<main>Remio</main>");
  const cors = await fetch(base + "/api/projects", { headers: { Origin: "http://localhost:5173" } });
  assert.equal(cors.headers.get("access-control-allow-origin"), "http://localhost:5173");
  const abort = new AbortController();
  t.after(() => abort.abort());
  const events = await fetch(base + "/api/events", { signal: abort.signal });
  assert.equal(events.headers.get("content-type"), "text/event-stream");
  const reader = events.body!.getReader();
  const decoder = new TextDecoder();
  assert.equal(decoder.decode((await reader.read()).value), ": connected\n\n");
  const input = { projectPath: path.join(root, "repo"), createDirIfMissing: true, initGitIfMissing: true, prompt: "Create file" };
  const { thread } = await api("threads", input, 201);
  let frames = "";
  while (!frames.includes("event: thread.updated\ndata:") || !frames.endsWith("\n\n")) {
    const chunk = await reader.read();
    assert.equal(chunk.done, false);
    frames += decoder.decode(chunk.value, { stream: true });
  }
  const threadEvent = frames.split("\n\n").find(frame => frame.startsWith("event: thread.updated"))!;
  assert.equal(JSON.parse(threadEvent.split("\ndata: ")[1]).thread.id, thread.id);
  abort.abort();
  const route = "threads/" + thread.id;
  assert.equal(thread.status, "queued");
  await orchestrator.waitForIdle(thread.id);
  assert.equal((await api(route)).thread.status, "awaiting_approval");
  assert.equal((await api("projects")).projects[0].id, thread.projectId);
  assert.equal((await api("threads?projectId=" + thread.projectId)).threads[0].id, thread.id);
  assert.deepEqual((await api("threads?projectId=missing")).threads, []);
  await api(route + "/approve", {});
  assert.equal((await orchestrator.waitForIdle(thread.id)).status, "blocked_on_human");
  await api(route + "/answer", { verifyCommand: 42 }, 400);
  await api(route + "/answer", { verifyCommand: 'node -e "require(\'node:fs\').accessSync(\'result.txt\')"' });
  const ready = await orchestrator.waitForIdle(thread.id);
  assert.equal(ready.status, "ready_to_merge", ready.error ?? undefined);
  assert.equal(ready.rounds, 1);
  assert.equal((await api(route + "/diff")).diff.files[0].path, "result.txt");
  await api(route + "/approve", {}, 400);
  const merged = await api(route + "/merge", { commitMessage: "Finish" });
  assert.equal(merged.merge.merged, true);
  assert.equal(readFileSync(path.join(input.projectPath, "result.txt"), "utf8"), "done");
  const second = (await api("threads", input, 201)).thread;
  await orchestrator.waitForIdle(second.id);
  assert.equal((await api("threads/" + second.id + "/discard", {})).thread.status, "discarded");
  assert.equal(existsSync(second.workdir), false);
  const renamed = await fetch(base + "/api/threads/" + second.id, {
    method: "PATCH",
    body: JSON.stringify({ title: "自定义任务标题" }),
    headers: { "Content-Type": "application/json" },
  });
  assert.equal(renamed.status, 200);
  assert.equal((await renamed.json()).thread.title, "自定义任务标题");
  const badRename = await fetch(base + "/api/threads/" + second.id, {
    method: "PATCH",
    body: JSON.stringify({ title: "   " }),
    headers: { "Content-Type": "application/json" },
  });
  assert.equal(badRename.status, 400);
  const deleted = await fetch(base + "/api/threads/" + second.id, { method: "DELETE" });
  assert.equal(deleted.status, 200);
  assert.equal((await deleted.json()).deleted, true);
  assert.equal((await api("threads/" + second.id, undefined, 404)).error, "Thread not found");
  await api("threads/missing", undefined, 404);
  await api("threads", {}, 400);
  await api("unknown", undefined, 404);
  assert.deepEqual((await fetch(base + "/api/threads", { method: "POST", body: "{" }).then(r => r.json())).error, "请求 JSON 格式无效");
  assert.equal((await fetch(base + "/..%2fstate.json")).status, 404);
});

test("SSE releases its listener once on disconnect, end, write failure and response error", { timeout: 10000 }, async t => {
  const root = mkdtempSync(path.join(tmpdir(), "remio-sse-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = new RemioStore(path.join(root, "state.json"));
  const orchestrator = new RemioOrchestrator({ store, runner: { async runStage() { throw Error(); }, async cleanupThread() {} } });
  const server = createRemioServer({ store, orchestrator });
  const subscribe = store.subscribe.bind(store);
  let released = Promise.withResolvers<void>();
  let unsubscribeCount = 0;
  t.mock.method(store, "subscribe", (listener: StoreListener) => {
    const unsubscribe = subscribe(listener);
    return () => { unsubscribe(); unsubscribeCount++; released.resolve(); };
  });
  let response = Promise.withResolvers<ServerResponse>();
  server.prependListener("request", (_req, res) => response.resolve(res));
  const intervals = t.mock.method(globalThis, "setInterval");
  const url = await listenForFetch(server);
  t.after(() => { server.closeAllConnections(); server.close(); });
  const publish = () => store.upsertProject({ id: "p", name: "", path: root, isGitRepo: false, defaultBranch: null, createdAt: "", lastUsedAt: "" });
  for (const mode of ["abort", "end", "write", "error"]) {
    const before = unsubscribeCount;
    response = Promise.withResolvers();
    released = Promise.withResolvers();
    const controller = new AbortController();
    const client = await fetch(url + "/api/events", { signal: controller.signal });
    await client.body!.getReader().read();
    const res = await response.promise;
    assert.equal(intervals.mock.calls.at(-1)!.result!.hasRef(), false);
    if (mode === "abort") controller.abort();
    if (mode === "end") { res.end(); publish(); }
    if (mode === "write") { t.mock.method(res, "write", () => { throw Error("broken pipe"); }); publish(); }
    if (mode === "error") res.emit("error", Error("socket error"));
    await released.promise;
    controller.abort();
    publish();
    assert.equal(unsubscribeCount, before + 1, mode);
  }
  // A JSON serialization error after writeHead must close just this response.
  const broken: Record<string, unknown> = {};
  broken.self = broken;
  t.mock.method(store, "listProjects", () => [broken]);
  await assert.rejects(fetch(url + "/api/projects").then(r => r.text()));
  assert.equal((await fetch(url + "/api/health")).status, 200);
});

test("rejects gemini-neon as worker modelPreference and serves trimmed ?compact=1 thread view", async t => {
  const root = mkdtempSync(path.join(tmpdir(), "remio-compact-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const store = new RemioStore(path.join(root, "state.json"));
  const orchestrator = new RemioOrchestrator({ store, runner: { async runStage() { throw Error(); }, async cleanupThread() {} } });
  const stubCouncil = { promoteCouncil: async () => assert.fail("unexpected promote") } as unknown as Parameters<typeof createRemioServer>[0]["council"];
  const stubShift = { createNightShift: async () => assert.fail("unexpected shift") } as unknown as Parameters<typeof createRemioServer>[0]["nightShift"];
  store.saveCouncil({
    id: "c1", projectId: "p1", title: "t", question: "q", status: "completed",
    evidenceSummary: "", round1: [], round2: [], synthesis: "s", error: null,
    createdAt: "", updatedAt: "", finishedAt: "",
  });
  const snap = {
    capturedAt: "2026-12-11T00:00:00.000Z", round: 1, workerAgent: "codex-astra" as const,
    workerOutputTail: "w".repeat(3000), isGitRepo: true, branch: "remio/t1", headCommit: "abc",
    fileFingerprints: { "a.ts": "deadbeef" }, gitStatusShort: " M a.ts", diffStat: "1 file changed",
    diffPatchPreview: "d".repeat(5000), changedFiles: ["a.ts"], verifyCommand: "npm test",
    verifyExitCode: 0, verifyOutputTail: "v".repeat(3000),
  };
  store.saveThread({
    id: "t1", projectId: "p1", title: "Compact", prompt: "Prompt", workspaceMode: "worktree",
    executionMode: "auto", modelPreference: "auto", status: "ready_to_merge",
    workdir: root, branchName: "remio/t1", baseBranch: "main", activeAgent: "codex-astra",
    autoloopRuleName: null, pendingCardId: null, mandate: null, carbonNotes: null,
    rounds: 1, maxRounds: 6, lastSnapshot: snap, previousSnapshot: snap, lastReview: null,
    proofArtifacts: [], timeline: [
      { id: "e1", at: "2026-12-11T00:00:00.000Z", stage: "planning", kind: "info", actor: "remio", title: "1", summary: "x".repeat(2000) },
      { id: "e2", at: "2026-12-11T00:01:00.000Z", stage: "reviewing", kind: "info", actor: "remio", title: "2", summary: "y".repeat(2000) },
    ], createdAt: "", updatedAt: "", error: null,
  });
  const server = createRemioServer({ store, orchestrator, council: stubCouncil, nightShift: stubShift });
  const base = await listenForFetch(server);
  t.after(() => { server.closeAllConnections(); server.close(); });
  for (const [route, body] of [
    ["/api/threads", { projectPath: root, prompt: "hi", modelPreference: "gemini-neon" }],
    ["/api/night-shifts", { projectPath: root, goal: "hi", modelPreference: "gemini-neon" }],
    ["/api/night-shifts", { projectPath: root, items: [{ prompt: "hi", modelPreference: "gemini-neon" }] }],
    ["/api/councils/c1/promote", { kind: "thread", modelPreference: "gemini-neon" }],
  ] as const) {
    const res = await fetch(base + route, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    assert.equal(res.status, 400, route);
    assert.match((await res.json()).error, /仅用于规划与审查/);
  }
  const fullText = await (await fetch(base + "/api/threads/t1")).text();
  const compactText = await (await fetch(base + "/api/threads/t1?compact=1")).text();
  assert.ok(compactText.length < fullText.length / 4);
  const compact = JSON.parse(compactText).thread;
  assert.equal(compact.workdir, root);
  assert.equal(compact.branchName, "remio/t1");
  assert.deepEqual(compact.timeline, []);
  assert.equal(compact.timelineCount, 2);
  assert.equal(compact.previousSnapshot, undefined);
  assert.equal(compact.lastSnapshot.verifyExitCode, 0);
  assert.deepEqual(compact.lastSnapshot.changedFiles, ["a.ts"]);
  assert.equal(compact.lastSnapshot.diffPatchPreview, "");
  assert.equal(compact.lastSnapshot.workerOutputTail, "");
  assert.equal(compact.lastSnapshot.verifyOutputTail, "");
  assert.equal(compact.lastSnapshot.fileFingerprints, undefined);
});
