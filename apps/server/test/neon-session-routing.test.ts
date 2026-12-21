import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { AutoloopClient } from "../src/autoloop-client.ts";
import { AutoloopStageRunner, RemioOrchestrator } from "../src/orchestrator.ts";
import type { OrchestratorOptions, StageRunRequest } from "../src/orchestrator.ts";
import { RemioStore } from "../src/store.ts";
import type { AgentId, Mandate } from "../src/types.ts";

const mandate: Mandate = { summary: "记录轮次", goals: ["记录轮次"], targetFiles: ["round.txt"], workerAgent: "codex-astra",
  nonGoals: [], doneChecks: ["轮次文件存在"], verifyCommand: 'node -e "require(\'node:fs\').accessSync(\'round.txt\')"' };
const template = (name: string) => readFileSync(new URL("../../../prompts/" + name + ".md", import.meta.url), "utf8");

function temp(t: TestContext) {
  const dir = mkdtempSync(path.join(tmpdir(), "remio neon "));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fixture(t: TestContext, respond: (req: StageRunRequest) => unknown,
  options: Pick<OrchestratorOptions, "verifyFastPath" | "supervisorAgent" | "reviewAgent"> = {}) {
  const projectPath = temp(t);
  const storePath = path.join(projectPath, "state.json");
  const store = new RemioStore(storePath);
  const calls: StageRunRequest[] = [];
  const cleaned: [string, AgentId | undefined][] = [];
  const runner = {
    async runStage(req: StageRunRequest) {
      calls.push(req);
      return { outputText: JSON.stringify(respond(req)) };
    },
    async cleanupThread(id: string, agent?: AgentId) { cleaned.push([id, agent]); },
  };
  return { projectPath, storePath, store, calls, cleaned, runner, orchestrator: new RemioOrchestrator({ store, runner, ...options }) };
}

test("Neon keeps its own session through plan revision, worker switch, review rejection and retry", async t => {
  const { projectPath, orchestrator, calls, cleaned } = fixture(t, req => {
    switch (req.stage) {
      case "plan": return mandate;
      case "execute":
        writeFileSync(path.join(req.workdir, "round.txt"), String(req.round));
        return "updated round.txt";
      case "supervise": return req.round === 1 ? { action: "switch_agent", nextAgent: "codex-sol", reason: "整理夹具" }
        : { action: "proceed_verify", reason: "验收" };
      case "review": return { passed: req.round === 3, humanSummary: "检查轮次", findings: [], retryPrompt: "再更新一次轮次",
        doneCheckResults: [{ index: 0, check: "轮次文件存在", passed: true, evidence: "round.txt" }] };
      default: throw new Error("Unexpected stage " + req.stage);
    }
  }, { verifyFastPath: false, supervisorAgent: "gemini-neon", reviewAgent: "gemini-neon" });
  const { id } = await orchestrator.createThread({ projectPath, prompt: "记录当前轮次" });
  assert.equal((await orchestrator.waitForIdle(id)).status, "awaiting_approval");
  await orchestrator.approvePlan(id, "保留轮次文件");
  assert.equal((await orchestrator.waitForIdle(id)).status, "awaiting_approval");
  assert.ok(calls[1].prompt.includes("保留轮次文件"));
  await orchestrator.approvePlan(id);
  const ready = await orchestrator.waitForIdle(id);
  assert.equal(ready.status, "ready_to_merge", ready.error ?? undefined);
  assert.deepEqual(calls.map(r => [r.stage, r.round, r.agent, r.resume]), [
    ["plan", 1, "gemini-neon", false], ["plan", 1, "gemini-neon", true],
    ["execute", 1, "codex-astra", false], ["supervise", 1, "gemini-neon", true],
    ["execute", 2, "codex-sol", false], ["supervise", 2, "gemini-neon", true], ["review", 2, "gemini-neon", true],
    ["execute", 3, "codex-sol", true], ["supervise", 3, "gemini-neon", true], ["review", 3, "gemini-neon", true],
  ]);
  assert.deepEqual(cleaned, [[id, "codex-astra"]]);
  for (const req of calls.filter(r => r.agent === "gemini-neon")) {
    const prefix = req.stage === "plan" ? template("neon-router") : req.stage === "supervise" ? template("neon-supervisor")
      : [template("neon-reviewer"), template("pstack-verify")].join("\n");
    assert.ok(req.prompt.startsWith(prefix));
    if (req.stage !== "plan") assert.ok(req.prompt.includes(path.join(".remio", "inputs", req.stage + "-round-" + req.round + ".json")));
  }
  assert.equal(ready.neonSessionReady, true);
  assert.equal((await orchestrator.discardThread(id)).neonSessionReady, false);
});

test("loopback hub routes stages to isolated rules and cleans only the specified scope", async t => {
  const workdir = temp(t);
  const rulesPath = path.join(workdir, "rules.json");
  const agents = { "gemini-neon": {}, "codex-astra": {}, "gemini-carbon": {} };
  writeFileSync(rulesPath, JSON.stringify({ agents, rules: [{ name: "user-rule" }] }));
  type Rule = { name: string; group?: string; parallel?: number; resume?: boolean; when?: { types: string[] } };
  const rules = (): Rule[] => JSON.parse(readFileSync(rulesPath, "utf8")).rules;
  const names = () => rules().map(r => r.name);
  const events: string[] = [];
  const subjects: (string | undefined)[] = [];
  let routed: string[] = [];
  const hub = createServer(async (req, res) => {
    if (req.url === "/v1/events") {
      let body = "";
      for await (const chunk of req) body += chunk;
      const { type, subject } = JSON.parse(body);
      events.push(type);
      subjects.push(subject);
      routed = rules().filter(r => r.when?.types.includes(type)).map(r => r.name);
      res.end(JSON.stringify({ event: events.length, routed }));
    } else if (req.url === "/v1/events/" + events.length) {
      res.end(JSON.stringify({ runs: routed.map(rule => ({ run: events.length, state: "done", rule })) }));
    } else {
      res.writeHead(404).end();
    }
  });
  hub.listen(0, "127.0.0.1");
  await once(hub, "listening");
  t.after(() => { hub.closeAllConnections(); hub.close(); });
  const client = new AutoloopClient({ url: "http://127.0.0.1:" + (hub.address() as AddressInfo).port,
    ownerKey: "mock-owner", sourceKey: "mock-source", sourceName: "local" });
  const runner = new AutoloopStageRunner({ client, syncOptions: { rulesPath } });
  const run = (threadId: string, stage: StageRunRequest["stage"], agent: AgentId, resume = false) =>
    runner.runStage({ threadId, stage, agent, resume, workdir, prompt: stage, round: 1, outputFilePath: path.join(workdir, "output") });
  const neon = "remio:task:gemini-neon";
  const planner = "remio:ns-12345678:gemini-neon";
  await run("ns-12345678", "plan", "gemini-neon");
  await run("task", "plan", "gemini-neon");
  assert.equal(rules().find(r => r.name === neon)?.resume, false);
  await run("task", "carbon_scan", "gemini-carbon");
  await run("task", "execute", "codex-astra");
  await run("task", "supervise", "gemini-neon", true);
  await run("task", "review", "gemini-neon", true);
  assert.deepEqual(rules().slice(1).map(r => [r.name, r.group, r.parallel, r.resume]), [
    [planner, "remio-fast", 4, false], [neon, "remio-fast", 4, true],
    ["remio:task:carbon_scan", "remio-workers", 4, false], ["remio:task:codex-astra", "remio-workers", 4, false],
  ]);
  assert.deepEqual(subjects, ["ns-12345678", "task", "task", "task", "task", "task"]);
  assert.deepEqual(events.map(e => e.split(".").at(-1)), ["plan", "plan", "carbon_scan", "execute", "supervise", "review"]);
  const tokens = events.map(e => /^remio\.([a-f0-9]+)\./.exec(e)![1]);
  assert.deepEqual(tokens.slice(4), [tokens[1], tokens[1]]);
  assert.equal(new Set(tokens.slice(0, 4)).size, 4);
  await runner.cleanupThread("task", "codex-astra");
  assert.deepEqual(names(), ["user-rule", planner, neon, "remio:task:carbon_scan"]);
  await runner.cleanupThread("task");
  assert.deepEqual(names(), ["user-rule", planner]);
  await runner.cleanupThread("ns-12345678");
  assert.deepEqual(names(), ["user-rule"]);
});

test("a failed revised plan resets the persisted session after rule cleanup", async t => {
  const { projectPath, storePath, orchestrator, cleaned } = fixture(t, req => {
    if (req.resume) throw new Error("revised plan failed");
    return mandate;
  });
  const { id } = await orchestrator.createThread({ projectPath, prompt: "方案" });
  assert.equal((await orchestrator.waitForIdle(id)).neonSessionReady, true);
  await orchestrator.approvePlan(id, "修订");
  const failed = await orchestrator.waitForIdle(id);
  assert.equal(failed.status, "failed");
  assert.match(failed.error!, /revised plan failed/);
  assert.deepEqual(cleaned, [[id, undefined]]);
  assert.equal(new RemioStore(storePath).getThread(id)?.neonSessionReady, false);
});

test("startup recovery rebuilds the interrupted session once and reuses it for revisions", async t => {
  const { projectPath, store, storePath, runner, orchestrator, calls } = fixture(t, () => mandate);
  const prompt = "长需求".repeat(5000);
  const { id } = await orchestrator.createThread({ projectPath, prompt });
  assert.equal((await orchestrator.waitForIdle(id)).neonSessionReady, true);
  store.updateThread(id, { status: "planning" });
  const disk = new RemioStore(storePath);
  const restarted = new RemioOrchestrator({ store: disk, runner });
  restarted.recoverOnStartup();
  assert.equal(disk.getThread(id)?.neonSessionReady, false);
  await restarted.resumeThread(id);
  assert.equal((await restarted.waitForIdle(id)).neonSessionReady, true);
  await restarted.approvePlan(id, "保留长需求");
  assert.equal((await restarted.waitForIdle(id)).status, "awaiting_approval");
  assert.deepEqual(calls.map(r => r.resume), [false, false, true]);
  const input = path.join(projectPath, ".remio", "inputs", "plan-round-1.json");
  assert.deepEqual(JSON.parse(readFileSync(input, "utf8")), { prompt, previousMandate: mandate, revision: "保留长需求" });
  for (const call of calls) {
    assert.ok(call.prompt.startsWith(template("neon-router")));
    assert.ok(call.prompt.includes(input));
    assert.ok(call.prompt.length < 12_000);
  }
  assert.equal((await restarted.cancelThread(id)).neonSessionReady, false);
});

test("router assigns new visual UI to Astra XHigh/Max, routine work to Astra or Sol, and disables auto Claude", () => {
  const router = template("neon-router");
  assert.ok(!router.includes("\u00b7"));
  const policies = {
    "codex-astra": ["默认", "后端", "API", "重构", "单元测试", "集成测试", "代码", "架构审视", "缺陷修复", "已有前端", "接口", "状态", "小幅样式"],
    "codex-astra-xhigh": ["从零新建", "高审美前端页面", "全新视觉设计", "并发状态机", "底层算法", "根因排查", "深度审视"],
    "codex-astra-max": ["极端高审美", "超高难度前端交互", "codex-astra-xhigh", "连续失败"],
    "codex-sol": ["机械", "重命名", "补类型", "文档", "Mock", "测试夹具", "胶水脚本"],
    "gemini-carbon": ["巨型老仓库", "跨数十文件重构"],
    "claude-opus": ["默认禁用", "严禁自动指派", "明确点名"],
  };
  for (const [agent, terms] of Object.entries(policies)) {
    const line = router.split(/\r?\n/).find(line => line.trimStart().startsWith("- `" + agent + "`"));
    assert.ok(line, agent);
    for (const term of terms) assert.ok(line.includes(term), agent + " 缺少 " + term);
  }
  const planner = template("neon-nightshift-planner");
  assert.ok(!planner.includes("\u00b7"));
  assert.match(planner, /codex-astra-xhigh/);
  assert.match(planner, /codex-astra-max/);
  assert.match(planner, /严禁自动选用.*claude-opus/);
  const supervisor = template("neon-supervisor");
  assert.ok(!supervisor.includes("\u00b7"));
  assert.match(supervisor, /codex-astra-xhigh.*codex-astra-max/);
  assert.match(supervisor, /严禁擅自切到.*claude-opus/);
});
