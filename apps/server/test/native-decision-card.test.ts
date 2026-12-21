import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { AutoloopClient } from "../src/autoloop-client.ts";
import { NativeDecisionBridge } from "../src/decision-bridge.ts";
import { NightShiftController } from "../src/night-shift.ts";
import { RemioOrchestrator } from "../src/orchestrator.ts";
import type { StageRunner, StageRunRequest, StageRunResult } from "../src/orchestrator.ts";
import { RemioStore } from "../src/store.ts";
import type { Mandate, ReviewResult, SupervisorDecision } from "../src/types.ts";
import { buildUsageAnalyticsFromSnapshots } from "../src/usage-analytics.ts";
import { ensureRemioBridgeTask, REMIO_BRIDGE_AGENT_ID, REMIO_DECISION_TASK_NAME } from "../src/workspace-sync.ts";

const OWNER_KEY = "owner-secret-key";
const SOURCE_KEY = "source-secret-key";
const WORKER_KEY = "worker-secret-key";

interface MockCard {
  id: number;
  kind: "ask" | "notice";
  state: "open" | "decided" | "done" | "closed";
  title: string;
  text: string;
  options: string[];
  choice: number | null;
  answer: string | null;
  by: string | null;
  result: string | null;
  key?: string;
}

class FakeHub {
  seq = 1;
  cards: MockCard[] = [];
  resolves: { id: number; reason: string }[] = [];
  tells: { key: string; text: string }[] = [];
  asks: { task: string; ask: Record<string, unknown> }[] = [];
  offline = false;
  private facts: { seq: number; frame: string }[] = [];
  private streams = new Set<ServerResponse>();
  private server = createServer(async (req, res) => {
    if (this.offline) {
      res.writeHead(503, { "content-type": "application/json" }).end(JSON.stringify({ error: "hub offline" }));
      return;
    }
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const auth = req.headers.authorization;
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString("utf8");
    const body = raw ? JSON.parse(raw) : {};

    if (req.method === "GET" && url.pathname === "/v1/state") {
      if (auth !== `Bearer ${OWNER_KEY}`) return void res.writeHead(401).end("{}");
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        seq: this.seq,
        agents: [],
        runs: [],
        cards: this.cards.filter(card => card.state === "open"),
        recentCards: this.cards.filter(card => card.state !== "open"),
      }));
      return;
    }

    if (req.method === "GET" && url.pathname === "/v1/stream") {
      if (auth !== `Bearer ${OWNER_KEY}`) return void res.writeHead(401).end("{}");
      const after = Number(url.searchParams.get("after") ?? "0");
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
      res.write(": connected\n\n");
      for (const item of this.facts) {
        if (item.seq > after) res.write(item.frame);
      }
      this.streams.add(res);
      req.once("close", () => this.streams.delete(res));
      return;
    }

    if (req.method === "POST" && url.pathname === "/v1/tell") {
      if (auth === `Bearer ${WORKER_KEY}` && body.ask) {
        this.asks.push({ task: body.task, ask: body.ask });
        const id = this.cards.length + 1;
        this.cards.push({
          id,
          kind: "ask",
          state: "open",
          title: body.ask.title,
          text: body.ask.text,
          options: body.ask.options,
          choice: null,
          answer: null,
          by: null,
          result: null,
          key: body.ask.key,
        });
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ card: id, duplicate: false }));
        return;
      }
      if (auth === `Bearer ${SOURCE_KEY}` && body.key && body.text) {
        this.tells.push({ key: body.key, text: body.text });
        const id = this.cards.length + 1;
        this.cards.push({
          id,
          kind: "notice",
          state: "closed",
          title: "本机",
          text: body.text,
          options: [],
          choice: null,
          answer: null,
          by: null,
          result: null,
          key: body.key,
        });
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ card: id, duplicate: false }));
        return;
      }
      res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: "bad auth" }));
      return;
    }

    const resolveMatch = /^\/v1\/cards\/(\d+)\/resolve$/.exec(url.pathname);
    if (req.method === "POST" && resolveMatch) {
      if (auth !== `Bearer ${OWNER_KEY}`) return void res.writeHead(401).end("{}");
      const id = Number(resolveMatch[1]);
      const card = this.cards.find(item => item.id === id);
      if (card && card.state === "open") {
        card.state = "closed";
        card.result = body.reason;
      }
      this.resolves.push({ id, reason: body.reason });
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ changed: true }));
      return;
    }

    res.writeHead(404).end("{}");
  });

  async start(t: TestContext): Promise<AutoloopClient> {
    await new Promise<void>(resolve => this.server.listen(0, "127.0.0.1", resolve));
    t.after(async () => {
      for (const stream of this.streams) stream.end();
      this.streams.clear();
      const closed = new Promise<void>(resolve => this.server.close(() => resolve()));
      this.server.closeAllConnections();
      await closed;
    });
    const port = (this.server.address() as AddressInfo).port;
    return new AutoloopClient({
      url: `http://127.0.0.1:${port}`,
      ownerKey: OWNER_KEY,
      sourceKey: SOURCE_KEY,
      sourceName: "local",
      workerKey: WORKER_KEY,
      workerName: "imac",
    });
  }

  emitCardAnswer(id: number, answer: { choice?: number | null; text?: string | null; by?: string; state?: "decided" | "done" }) {
    const card = this.cards.find(item => item.id === id);
    assert.ok(card, `card ${id} should exist`);
    card.state = answer.state ?? "decided";
    card.choice = answer.choice ?? null;
    card.answer = answer.text ?? null;
    card.by = answer.by ?? "ou_tester";
    this.seq += 1;
    // Simulate autoloop fact stream row where options is a JSON string (matching SQLite row shape).
    const fact = {
      seq: this.seq,
      type: "answer",
      changes: [
        {
          table: "cards",
          key: String(card.id),
          row: { ...card, options: JSON.stringify(card.options) },
        },
      ],
    };
    const frame = `id: ${this.seq}\nevent: fact\ndata: ${JSON.stringify(fact)}\n\n`;
    this.facts.push({ seq: this.seq, frame });
    for (const stream of this.streams) stream.write(frame);
  }
}

async function waitUntil(predicate: () => boolean, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error("Timed out waiting for condition");
}

function makeMandate(overrides: Partial<Mandate> = {}): Mandate {
  return {
    summary: "实现飞书卡片桥接",
    goals: ["发卡与收卡"],
    targetFiles: ["src/app.ts"],
    workerAgent: "codex-astra",
    nonGoals: [],
    doneChecks: ["命令退出码为 0"],
    verifyCommand: "node -e \"process.exit(0)\"",
    ...overrides,
  };
}

function makeReview(): ReviewResult {
  return {
    passed: true,
    humanSummary: "全部检查通过",
    findings: [],
    doneCheckResults: [{ index: 0, check: "命令退出码为 0", passed: true, evidence: "exit 0" }],
  };
}

function createScriptedRunner(handler: (request: StageRunRequest) => string): StageRunner & { calls: StageRunRequest[]; nextExecution(): Promise<unknown[]> } {
  const calls: StageRunRequest[] = [];
  const worker = new EventEmitter();
  return {
    calls,
    // Bound card delivery separately from the real verification command.
    nextExecution: () => once(worker, "execute", { signal: AbortSignal.timeout(4000) }),
    async runStage(request: StageRunRequest): Promise<StageRunResult> {
      calls.push(request);
      if (request.stage === "execute") worker.emit("execute");
      const output = handler(request);
      mkdirSync(path.dirname(request.outputFilePath), { recursive: true });
      writeFileSync(request.outputFilePath, output, "utf8");
      return { outputText: output, autoloopRunId: calls.length };
    },
    async cleanupThread() {},
  };
}

function createTempDir(t: TestContext, prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createTempGitRepo(t: TestContext): string {
  const repo = createTempDir(t, "remio-card-git-");
  execFileSync("git", ["init", "-b", "main"], { cwd: repo, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Remio Test"], { cwd: repo, stdio: "ignore" });
  writeFileSync(path.join(repo, "README.md"), "# demo\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: repo, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repo, stdio: "ignore" });
  return repo;
}

test("approval and human_block each create native cards, remote answers resume exactly once, and completion notifies hub", async t => {
  const hub = new FakeHub();
  const client = await hub.start(t);
  const workdir = createTempDir(t, "remio-card-local-");
  const statePath = path.join(createTempDir(t, "remio-card-store-"), "state.json");
  const store = new RemioStore(statePath);

  let superviseCalls = 0;
  const runner = createScriptedRunner(req => {
    if (req.stage === "plan") return JSON.stringify(makeMandate());
    if (req.stage === "execute") return "worker finished";
    if (req.stage === "supervise") {
      superviseCalls += 1;
      const decision: SupervisorDecision = superviseCalls === 1
        ? {
            action: "ask_human",
            reason: "需要确认方案",
            humanQuestion: { title: "确认数据库迁移策略", text: "请选择是否自动迁移", options: ["自动迁移", "仅输出 SQL"] },
          }
        : { action: "proceed_verify", reason: "继续验收" };
      return JSON.stringify(decision);
    }
    return JSON.stringify(makeReview());
  });

  const bridge = new NativeDecisionBridge({ store, client, reconnectDelayMs: 50, reconcileIntervalMs: 60_000 });
  const orchestrator = new RemioOrchestrator({ store, runner, decisionBridge: bridge, verifyFastPath: false });
  bridge.setHandler(orchestrator);
  bridge.start();
  t.after(() => bridge.stop());

  const created = await orchestrator.createThread({
    projectPath: workdir,
    title: "测试飞书审批闭环",
    prompt: "完成飞书审批闭环",
    workspaceMode: "local",
    executionMode: "approve-plan",
  });
  const waitingApproval = await orchestrator.waitForIdle(created.id);
  assert.equal(waitingApproval.status, "awaiting_approval");
  assert.equal(waitingApproval.pendingCardId, 1);
  assert.equal(waitingApproval.pendingDecision?.kind, "approval");
  assert.equal(hub.asks.length, 1);
  assert.equal(hub.asks[0].task, REMIO_DECISION_TASK_NAME);

  // Send duplicate remote approval facts; only ONE execute round should launch before human block.
  const approvedRun = runner.nextExecution();
  hub.emitCardAnswer(1, { choice: 0, state: "decided" });
  hub.emitCardAnswer(1, { choice: 0, state: "done" });
  await Promise.all([approvedRun, bridge.reconcilePendingCards()]);
  const blocked = await orchestrator.waitForIdle(created.id);
  assert.equal(blocked.status, "blocked_on_human", blocked.error ?? undefined);
  assert.equal(blocked.pendingCardId, 2);
  assert.equal(blocked.pendingDecision?.kind, "human_question");
  assert.deepEqual(blocked.pendingDecision?.options, ["自动迁移", "仅输出 SQL"]);
  assert.equal(hub.asks.length, 2);
  assert.equal(runner.calls.filter(c => c.stage === "execute").length, 1);

  // Answer human block remotely via Feishu card #2 (with duplicate event too).
  const answeredRun = runner.nextExecution();
  hub.emitCardAnswer(2, { choice: 1, state: "decided" });
  hub.emitCardAnswer(2, { choice: 1, state: "done" });

  await answeredRun;
  const done = await orchestrator.waitForIdle(created.id);
  assert.equal(done.status, "ready_to_merge", done.error ?? undefined);
  assert.equal(done.pendingCardId, null);
  assert.equal(runner.calls.filter(c => c.stage === "execute").length, 2);
  assert.equal(hub.tells.length, 1);
  assert.match(hub.tells[0].text, /任务完成待合并/);
});

test("restart recovery reads persisted card mapping and resumes an approval answered while offline once", async t => {
  const hub = new FakeHub();
  const client = await hub.start(t);
  const workdir = createTempDir(t, "remio-card-restart-");
  const statePath = path.join(createTempDir(t, "remio-card-restart-store-"), "state.json");

  const store1 = new RemioStore(statePath);
  const runner1 = createScriptedRunner(req => {
    if (req.stage === "plan") return JSON.stringify(makeMandate());
    throw new Error("should not execute before restart");
  });
  const bridge1 = new NativeDecisionBridge({ store: store1, client });
  const orch1 = new RemioOrchestrator({ store: store1, runner: runner1, decisionBridge: bridge1 });
  bridge1.setHandler(orch1);

  const thread = await orch1.createThread({
    projectPath: workdir,
    title: "重启恢复映射测试",
    prompt: "验证重启后恢复远端审批",
    workspaceMode: "local",
    executionMode: "approve-plan",
  });
  const awaiting = await orch1.waitForIdle(thread.id);
  assert.equal(awaiting.pendingCardId, 1);

  // Simulate user answering in Feishu while Remio is down (no active SSE stream).
  hub.emitCardAnswer(1, { choice: 0, state: "done" });

  // Boot fresh store + orchestrator + bridge from disk.
  const store2 = new RemioStore(statePath);
  const runner2 = createScriptedRunner(req => {
    if (req.stage === "execute") return "resumed after restart";
    if (req.stage === "supervise") return JSON.stringify({ action: "proceed_verify", reason: "ok" });
    return JSON.stringify(makeReview());
  });
  const bridge2 = new NativeDecisionBridge({ store: store2, client, reconnectDelayMs: 50, reconcileIntervalMs: 60_000 });
  const orch2 = new RemioOrchestrator({ store: store2, runner: runner2, decisionBridge: bridge2 });
  bridge2.setHandler(orch2);
  orch2.recoverOnStartup();
  const recoveredRun = runner2.nextExecution();
  bridge2.start();
  t.after(() => bridge2.stop());

  await recoveredRun;
  const done = await orch2.waitForIdle(thread.id);
  assert.equal(done.status, "ready_to_merge", done.error ?? undefined);
  await bridge2.reconcilePendingCards();
  assert.equal(runner2.calls.filter(c => c.stage === "execute").length, 1);
  assert.equal(store2.getThread(thread.id)?.pendingCardId, null);
});

test("local decision resolves native card on hub and remote free-text triggers replanning", async t => {
  const hub = new FakeHub();
  const client = await hub.start(t);
  const workdir = createTempDir(t, "remio-card-localfirst-");
  const statePath = path.join(createTempDir(t, "remio-card-localfirst-store-"), "state.json");
  const store = new RemioStore(statePath);

  let planCount = 0;
  const runner = createScriptedRunner(req => {
    if (req.stage === "plan") {
      planCount += 1;
      return JSON.stringify(makeMandate({ summary: `第 ${planCount} 版计划` }));
    }
    if (req.stage === "execute") return "done";
    if (req.stage === "supervise") return JSON.stringify({ action: "proceed_verify", reason: "ok" });
    return JSON.stringify(makeReview());
  });

  const bridge = new NativeDecisionBridge({ store, client, reconnectDelayMs: 50 });
  const orchestrator = new RemioOrchestrator({ store, runner, decisionBridge: bridge });
  bridge.setHandler(orchestrator);
  bridge.start();
  t.after(() => bridge.stop());

  const created = await orchestrator.createThread({
    projectPath: workdir,
    title: "本地结卡与远端修订测试",
    prompt: "测试修订与本地先答",
    workspaceMode: "local",
    executionMode: "approve-plan",
  });
  await orchestrator.waitForIdle(created.id);
  assert.equal(store.getThread(created.id)?.pendingCardId, 1);

  // Remote free-text revision feedback on card #1 -> replans and publishes card #2.
  hub.emitCardAnswer(1, { choice: null, text: "请把范围缩小到后端文件", state: "decided" });
  await waitUntil(() => store.getThread(created.id)?.pendingCardId === 2);
  assert.equal(planCount, 2);

  // Now approve locally in Web UI -> resolves card #2 on hub immediately.
  await orchestrator.approvePlan(created.id);
  const finished = await orchestrator.waitForIdle(created.id);
  assert.equal(finished.status, "ready_to_merge");
  assert.equal(finished.pendingCardId, null);
  assert.equal(hub.resolves.some(item => item.id === 2), true);
  assert.equal(hub.cards.find(card => card.id === 2)?.state, "closed");
});

test("disconnected hub degrades gracefully while keeping local approval functional", async t => {
  const hub = new FakeHub();
  const client = await hub.start(t);
  hub.offline = true;
  const workdir = createTempDir(t, "remio-card-offline-");
  const statePath = path.join(createTempDir(t, "remio-card-offline-store-"), "state.json");
  const store = new RemioStore(statePath);

  const runner = createScriptedRunner(req => {
    if (req.stage === "plan") return JSON.stringify(makeMandate());
    if (req.stage === "execute") return "ok";
    if (req.stage === "supervise") return JSON.stringify({ action: "proceed_verify", reason: "ok" });
    return JSON.stringify(makeReview());
  });

  const warnings: string[] = [];
  const bridge = new NativeDecisionBridge({ store, client, logger: { warn: (...args) => warnings.push(args.join(" ")) } });
  const orchestrator = new RemioOrchestrator({ store, runner, decisionBridge: bridge });

  const created = await orchestrator.createThread({
    projectPath: workdir,
    title: "离线降级测试",
    prompt: "断连时仍可本地审批",
    workspaceMode: "local",
    executionMode: "approve-plan",
  });
  const awaiting = await orchestrator.waitForIdle(created.id);
  assert.equal(awaiting.status, "awaiting_approval");
  assert.equal(awaiting.pendingCardId, null);
  assert.ok(warnings.length >= 1);

  await orchestrator.approvePlan(created.id);
  const finished = await orchestrator.waitForIdle(created.id);
  assert.equal(finished.status, "ready_to_merge");
});

test("Night Shift sends one morning report tell notification without per-child spam, bridge task sync is idempotent, and usage excludes remio-bridge", async t => {
  const hub = new FakeHub();
  const client = await hub.start(t);
  const repo = createTempGitRepo(t);
  const statePath = path.join(createTempDir(t, "remio-ns-tell-store-"), "state.json");
  const store = new RemioStore(statePath);

  const runner = createScriptedRunner(req => {
    if (req.stage === "plan") return JSON.stringify(makeMandate());
    if (req.stage === "execute") {
      writeFileSync(path.join(req.workdir, "item.txt"), req.threadId + "\n", "utf8");
      return "wrote item.txt";
    }
    if (req.stage === "supervise") return JSON.stringify({ action: "proceed_verify", reason: "ok" });
    return JSON.stringify(makeReview());
  });

  const bridge = new NativeDecisionBridge({ store, client });
  const orchestrator = new RemioOrchestrator({ store, runner, decisionBridge: bridge });
  const nightShift = new NightShiftController({ store, orchestrator, runner, decisionBridge: bridge });

  const shift = await nightShift.createNightShift({
    projectPath: repo,
    title: "飞书战报测试队列",
    goal: "测试过夜战报推送",
    autoStart: true,
    items: [{ title: "子项\u00b7一", prompt: "修改文件" }],
  });
  const finished = await nightShift.waitForIdle(shift.id);
  assert.equal(finished.status, "completed");
  assert.equal(hub.tells.length, 1);
  assert.match(hub.tells[0].text, /过夜队列完成/);
  assert.match(hub.tells[0].text, /飞书战报测试队列/);
  assert.match(hub.tells[0].text, /过夜效率体检.*一轮通过率/);
  assert.ok(!hub.tells[0].text.includes("\u00b7"));

  // Test ensureRemioBridgeTask idempotency & usage catalog filtering.
  const rulesDir = createTempDir(t, "remio-bridge-rules-");
  const rulesPath = path.join(rulesDir, "rules.json");
  writeFileSync(rulesPath, JSON.stringify({
    timezone: "Asia/Shanghai",
    sources: { local: { name: "本机" } },
    agents: { "codex-astra": { name: "Astra", worker: "imac", use: "codex", model: "gpt-6.2-astra", access: "edit" } },
    channels: {},
    rules: [],
    elsewhere: [],
  }, null, 2), "utf8");

  const first = ensureRemioBridgeTask({ rulesPath, cwd: rulesDir });
  assert.equal(first.changed, true);
  assert.equal(first.agentId, REMIO_BRIDGE_AGENT_ID);
  assert.equal(first.taskName, REMIO_DECISION_TASK_NAME);
  const second = ensureRemioBridgeTask({ rulesPath, cwd: rulesDir });
  assert.equal(second.changed, false);

  const analytics = buildUsageAnalyticsFromSnapshots([{ seq: 1, agents: [], cards: [], runs: [] }], { rulesPath });
  assert.equal(analytics.pricingCatalog.some(entry => entry.agentId === REMIO_BRIDGE_AGENT_ID), false);
  assert.equal(analytics.pricingCatalog.some(entry => entry.agentId === "codex-astra"), true);
});
