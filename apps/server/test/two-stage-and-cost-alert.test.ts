import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test, type TestContext } from "node:test";
import { AutoloopClient } from "../src/autoloop-client.ts";
import { AutoloopStageRunner, RemioOrchestrator } from "../src/orchestrator.ts";
import type { StageRunner, StageRunRequest } from "../src/orchestrator.ts";
import { RemioStore } from "../src/store.ts";
import type { ActiveStageRun, AgentId, Mandate } from "../src/types.ts";
import { analyzePaidRunCost } from "../src/usage-analytics.ts";
import { getHeadCommit, git, initProjectDir } from "../src/worktree.ts";

const previousSoftLimit = process.env.REMIO_PAID_SOFT_WARN_USD;
beforeEach(() => { delete process.env.REMIO_PAID_SOFT_WARN_USD; });
afterEach(() => {
  if (previousSoftLimit === undefined) delete process.env.REMIO_PAID_SOFT_WARN_USD;
  else process.env.REMIO_PAID_SOFT_WARN_USD = previousSoftLimit;
});

const mandate: Mandate = {
  summary: "接入界面", goals: ["连接组件"], targetFiles: ["wired"], workerAgent: "claude-opus", nonGoals: [],
  doneChecks: ["接口已接通"],
  verifyCommand: `node -e "require('fs').appendFileSync('.remio/gates','v'); if (!require('fs').existsSync('wired')) process.exit(1)"`,
};
const proceed = { action: "proceed_verify", reason: "接线完毕" };
const review = { passed: true, findings: [], humanSummary: "接线已验收",
  doneCheckResults: [{ index: 0, check: mandate.doneChecks[0], passed: true, evidence: "wired" }] };

function temp(t: TestContext) {
  const dir = mkdtempSync(path.join(tmpdir(), "remio-移交-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fixture(t: TestContext, plan: Mandate, execute: StageRunner["runStage"], options: {
  git?: boolean; maxRounds?: number; supervise?: (req: StageRunRequest) => object; attachStage?: StageRunner["attachStage"];
} = {}) {
  const dir = temp(t);
  const projectPath = path.join(dir, "project");
  mkdirSync(projectPath);
  if (options.git) initProjectDir(projectPath, true);
  const store = new RemioStore(path.join(dir, "state.json"));
  const calls: StageRunRequest[] = [];
  const cleaned: [string, AgentId | undefined][] = [];
  const runner: StageRunner = {
    async runStage(req) {
      calls.push(req);
      if (req.stage === "execute") return execute(req);
      const response = req.stage === "plan" ? plan : req.stage === "supervise" ? options.supervise?.(req) ?? proceed : review;
      return { outputText: JSON.stringify(response) };
    },
    attachStage: options.attachStage,
    async cleanupThread(id, agent) { cleaned.push([id, agent]); },
  };
  const orchestrator = new RemioOrchestrator({ store, runner, defaultMaxRounds: options.maxRounds });
  return { projectPath, store, calls, cleaned, runner, orchestrator };
}

test("skeleton changes hand off once within a single round, then Astra completes the gate and review", async t => {
  const handoffPrompt = "按组件契约连接本地接口";
  const { orchestrator, projectPath, calls, cleaned } = fixture(t, { ...mandate, handoffAgent: "codex-astra", handoffPrompt }, async req => {
    if (req.agent === "claude-opus") {
      writeFileSync(path.join(req.workdir, "skeleton"), "component");
      return { outputText: "", autoloopRunId: 42, usage: { cost: 4, cache_write: 120_000 } };
    }
    assert.equal(req.agent, "codex-astra");
    assert.ok(req.prompt.includes(handoffPrompt));
    assert.match(req.prompt, /收敛收尾/);
    assert.equal(readFileSync(path.join(req.workdir, "skeleton"), "utf8"), "component");
    assert.ok(!existsSync(path.join(req.workdir, ".remio", "gates")));
    writeFileSync(path.join(req.workdir, "wired"), "connected");
    return { outputText: "业务已接入" };
  }, { git: true, maxRounds: 1 });
  const { id } = await orchestrator.createThread({ projectPath, prompt: "实现界面", executionMode: "auto" });
  const ready = await orchestrator.waitForIdle(id);
  assert.equal(ready.status, "ready_to_merge", ready.error ?? "");
  assert.deepEqual(calls.map(req => req.stage), ["plan", "execute", "execute", "review"]);
  assert.deepEqual(calls.filter(r => r.stage === "execute").map(r => [r.agent, r.resume]), [["claude-opus", false], ["codex-astra", false]]);
  assert.deepEqual(cleaned, [[id, "claude-opus"]]);
  assert.equal(ready.handoffCompleted, true);
  assert.equal(ready.activeAgent, "codex-astra");
  assert.equal(ready.timeline.filter(e => e.kind === "info" && e.title === "视觉骨架已完成，自动移交 codex-astra 接手业务逻辑与测试").length, 1);
  assert.deepEqual(ready.costAlerts?.map(a => [a.runId, a.kind]), [[42, "budget_soft_limit"], [42, "cache_drop"]]);
  assert.equal(ready.timeline.filter(e => e.kind === "info" && e.autoloopRunId === 42).length, 2);
  assert.equal(readFileSync(path.join(ready.workdir, ".remio", "gates"), "utf8"), "v");
  assert.equal(ready.lastSnapshot?.workerAgent, "codex-astra");
  assert.equal(ready.lastSnapshot?.verifyExitCode, 0);
  assert.equal(ready.lastReview?.passed, true);
});

test("an empty first attempt waits for output; a clean Git workspace with a worker summary can hand off", async t => {
  const { orchestrator, projectPath, calls } = fixture(t, { ...mandate, handoffAgent: "codex-astra" }, async req => {
    if (req.agent === "claude-opus") return { outputText: req.round === 1 ? "   " : "已完成组件清单" };
    assert.match(req.prompt, /请接手已有视觉骨架/);
    assert.match(req.prompt, /已完成组件清单/);
    writeFileSync(path.join(req.workdir, "wired"), "connected");
    return { outputText: "接线完成" };
  }, { git: true, supervise: req => req.round === 1 ? { action: "continue", reason: "等待视觉产出" } : proceed });
  const { id } = await orchestrator.createThread({ projectPath, prompt: "接入", executionMode: "auto" });
  const ready = await orchestrator.waitForIdle(id);
  assert.equal(ready.status, "ready_to_merge", ready.error ?? "");
  assert.deepEqual(calls.filter(r => r.stage === "execute").map(r => [r.agent, r.resume]), [
    ["claude-opus", false], ["claude-opus", true], ["codex-astra", false],
  ]);
  assert.equal(ready.timeline.filter(e => e.kind === "verify").length, 1);
});

for (const handoffAgent of [undefined, "claude-opus"] as const) {
  test(`single-worker flow with handoffAgent=${handoffAgent} keeps its session and receives a soft continuation hint`, async t => {
    const { orchestrator, projectPath, calls, cleaned } = fixture(t, { ...mandate, ...(handoffAgent && { handoffAgent }) }, async req => {
      if (req.round === 1) return { outputText: "", usage: { cost: 7 }, autoloopRunId: 11 };
      assert.match(req.prompt, /补全接线/);
      assert.match(req.prompt, /收敛收尾/);
      writeFileSync(path.join(req.workdir, "wired"), "connected");
      return { outputText: "完成" };
    }, { supervise: req => req.round === 1 ? { action: "continue", reason: "补全接线" } : proceed });
    const { id } = await orchestrator.createThread({ projectPath, prompt: "接入", executionMode: "auto" });
    const ready = await orchestrator.waitForIdle(id);
    assert.equal(ready.status, "ready_to_merge", ready.error ?? "");
    assert.deepEqual(calls.filter(r => r.stage === "execute").map(r => [r.agent, r.resume]), [["claude-opus", false], ["claude-opus", true]]);
    assert.deepEqual(cleaned, []);
    assert.equal(ready.handoffCompleted, undefined);
    assert.equal(ready.costAlerts?.length, 1);
  });
}

test("startup reattachment recognizes a commit-only skeleton and preserves its paid usage", async t => {
  const env = fixture(t, { ...mandate, handoffAgent: "codex-astra" }, async req => {
    assert.equal(req.agent, "codex-astra");
    assert.equal(req.resume, false);
    assert.match(req.prompt, /收敛收尾/);
    writeFileSync(path.join(req.workdir, "wired"), "connected");
    return { outputText: "已接入" };
  }, { git: true, attachStage: async () => ({ outputText: "", autoloopRunId: 31, usage: { cost: 8 } }) });
  const { id } = await env.orchestrator.createThread({ projectPath: env.projectPath, prompt: "接入" });
  const thread = await env.orchestrator.waitForIdle(id);
  const run: ActiveStageRun = { stage: "execute", agent: "claude-opus", round: 1, eventId: 15, startedAt: thread.updatedAt,
    outputFilePath: path.join(thread.workdir, ".remio", "outputs", "execute.txt"), ruleName: "remio:paid",
    headBeforeWorker: getHeadCommit(thread.workdir) };
  env.store.updateThread(id, { status: "executing", rounds: 1, activeStageRun: run });
  git(thread.workdir, "commit", "--allow-empty", "-m", "交付骨架");
  const restarted = new RemioOrchestrator({ store: env.store, runner: env.runner, verifyFastPath: false });
  restarted.recoverOnStartup();
  const ready = await restarted.waitForIdle(id);
  assert.equal(ready.status, "ready_to_merge", ready.error ?? "");
  assert.equal(ready.handoffCompleted, true);
  assert.deepEqual(ready.costAlerts?.map(a => a.runId), [31]);
  assert.deepEqual(env.cleaned, [[id, "claude-opus"]]);
});

test("cost estimates distinguish fresh input, cache reads, five-minute writes and reported charges", () => {
  const [budget, drop] = analyzePaidRunCost("claude-opus", { input: 75_000, output: 10_000, cache_write: 100_000, cache_read: 25_000 }, 1);
  assert.equal(budget.kind, "budget_soft_limit");
  assert.equal(budget.estimatedUsd, 1.005);
  assert.equal(drop.kind, "cache_drop");
  assert.equal(analyzePaidRunCost("claude-opus", { cost: 4 }, 3)[0].cacheWriteTokens, undefined);
  assert.equal(drop.cacheWriteTokens, 100_000);
  assert.equal(drop.cacheHitPct, 12.5);
  assert.match(drop.message, /5 分钟.*号池/);
  const raw = { input_tokens: 75_000, output_tokens: 10_000, cache_creation_input_tokens: 100_000, cache_read_input_tokens: 25_000 };
  assert.equal(analyzePaidRunCost("claude-opus", raw, 1)[0].estimatedUsd, budget.estimatedUsd);
  const hub = { input: 200_000, cached: 25_000, output: 10_000, cache_write: 100_000 };
  assert.equal(analyzePaidRunCost("claude-opus", hub, 1)[0].estimatedUsd, budget.estimatedUsd);
  assert.equal(analyzePaidRunCost("claude-fable", { ...raw, total_cost_usd: 3 }, 3)[0].estimatedUsd, 3);
  assert.deepEqual(analyzePaidRunCost("claude-opus", { cache_write: 99_999 }, 10), []);
  assert.deepEqual(analyzePaidRunCost("claude-fable", { cache_write: 100_000, cache_read: 25_000 }, 10), []);
  assert.deepEqual(analyzePaidRunCost("codex-astra", { ...raw, cost: 30 }, 1), []);
  assert.deepEqual(analyzePaidRunCost("claude-fable", undefined, 1), []);
});

test("default and environment spending thresholds include exact equality", () => {
  assert.deepEqual(analyzePaidRunCost("claude-opus", { cost: 2.9999 }), []);
  assert.equal(analyzePaidRunCost("claude-opus", { cost: 3 })[0].kind, "budget_soft_limit");
  process.env.REMIO_PAID_SOFT_WARN_USD = "4.5";
  assert.deepEqual(analyzePaidRunCost("claude-fable", { cost: 4.49 }), []);
  assert.equal(analyzePaidRunCost("claude-fable", { cost: 4.5 })[0].kind, "budget_soft_limit");
});

test("attachStage forwards only recorded usage and reads the matching run on older hubs", async t => {
  const client = new AutoloopClient({ url: "http://127.0.0.1", sourceName: "test", ownerKey: "fake", sourceKey: "fake" });
  const usage = { cost: 4.5, cache_write: 100_000 };
  let direct = true;
  let visible = true;
  t.mock.method(client, "getState", async (before?: number) => ({
    seq: 1, runs: before === 18 && visible ? [{ id: 16, usage: { cost: 99 } }, { id: 17, usage }] : [],
  }));
  t.mock.method(client, "streamFacts", async function* () {});
  t.mock.method(client, "getEventOutcome", async () => ({ runs: [{ run: 17, state: "done", summary: "完成", ...(direct && { usage }) }] }));
  const runner = new AutoloopStageRunner({ client });
  const run: ActiveStageRun = { stage: "execute", round: 1, agent: "claude-opus", eventId: 9, startedAt: "", ruleName: "remio:test:claude-opus",
    outputFilePath: path.join(temp(t), "output.txt") };
  const expected = { autoloopRunId: 17, outputText: "完成" };
  assert.deepEqual(await runner.attachStage(run), { ...expected, usage });
  direct = false;
  assert.deepEqual(await runner.attachStage(run), { ...expected, usage });
  visible = false;
  assert.deepEqual(await runner.attachStage(run), expected);
});
