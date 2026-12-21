import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { AutoloopClient } from "../src/autoloop-client.ts";
import { AutoloopStageRunner, RemioOrchestrator } from "../src/orchestrator.ts";
import type { StageRunRequest } from "../src/orchestrator.ts";
import { captureSiteSnapshot } from "../src/snapshot.ts";
import { RemioStore } from "../src/store.ts";
import type { ActiveStageRun, Mandate, SiteSnapshot } from "../src/types.ts";
import { initProjectDir } from "../src/worktree.ts";
import { listenForFetch } from "./http-listener.ts";

function tempDir(t: TestContext) {
  const dir = mkdtempSync(path.join(tmpdir(), "remio-receipt-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const blank = "\uFEFF \t\r\n";
const report = "改动摘要\r\n实测结果\r\n回滚方案\r\n";

test("attachStage prefers the full execute receipt and falls back to the HTTP summary for unusable files", async t => {
  const dir = tempDir(t);
  const summary = "完成";
  const run: ActiveStageRun = { stage: "execute", agent: "codex-astra", eventId: 9, ruleName: "remio:test:codex-astra",
    round: 1, startedAt: new Date().toISOString(), outputFilePath: path.join(dir, "execute-round-1.txt") };
  let outcomes = 0;
  const hub = createServer((req, res) => {
    if (req.url === "/v1/events/9") {
      outcomes++;
      res.end(JSON.stringify({ runs: [{ run: 42, rule: run.ruleName, state: "done", summary }] }));
    } else if (req.url === "/v1/state") res.end('{"seq":1}');
    else if (req.url?.startsWith("/v1/stream")) res.end();
    else res.writeHead(404).end();
  });
  const url = await listenForFetch(hub);
  t.after(() => { hub.closeAllConnections(); hub.close(); });
  const client = new AutoloopClient({ url, ownerKey: "mock", sourceKey: "mock", sourceName: "local" });
  const runner = new AutoloopStageRunner({ client });
  const full = "首行\r\n" + "实测记录\r\n".repeat(800) + report;
  for (const [content, expected] of [["\uFEFF" + full, full], ["", summary], [blank, summary]]) {
    writeFileSync(run.outputFilePath, content);
    assert.deepEqual(await runner.attachStage(run), { autoloopRunId: 42, outputText: expected });
  }
  assert.equal((await runner.attachStage({ ...run, outputFilePath: dir })).outputText, summary);
  assert.equal(outcomes, 4);
});

test("snapshots omit missing, empty, BOM-whitespace and non-file receipts without losing the summary", t => {
  const workdir = tempDir(t);
  const file = path.join(workdir, "回执 文件.txt");
  const empty = path.join(workdir, "empty.txt");
  const whitespace = path.join(workdir, "blank.txt");
  writeFileSync(empty, "");
  writeFileSync(whitespace, blank);
  for (const candidate of [file, workdir, empty, whitespace]) {
    const snapshot = captureSiteSnapshot({ workdir, round: 1, workerAgent: "codex-astra", workerOutput: "摘要",
      workerOutputFile: candidate });
    assert.ok(!("workerOutputFile" in snapshot));
    assert.equal(snapshot.workerOutputTail, "摘要");
  }
  const full = "正文".repeat(2200) + report;
  writeFileSync(file, "\uFEFF" + full);
  const saved = captureSiteSnapshot({ workdir, round: 1, workerAgent: "codex-astra", workerOutput: "摘要", workerOutputFile: file });
  assert.equal(saved.workerOutputTail, full.slice(-4000));
  assert.equal(readFileSync(path.resolve(workdir, saved.workerOutputFile!), "utf8"), "\uFEFF" + full);
});

test("execute stage instructs worker to write full receipt file and propagates workerOutputFile to supervise and review", async t => {
  const dir = tempDir(t);
  const projectPath = path.join(dir, "project");
  initProjectDir(projectPath, true);
  const store = new RemioStore(path.join(dir, "state.json"));
  const calls: StageRunRequest[] = [];
  let superviseSnapshot: SiteSnapshot | null = null;
  let reviewSnapshot: SiteSnapshot | null = null;

  const fullReport = [
    "未执行真实外部模型 API 联网烟测（本轮全部为离线单测）。",
    "改动摘要：更新 output.txt 并通过离线校验。",
    "回归风险：低；回滚方案：git revert。",
  ].join("\n");

  const mandate: Mandate = {
    summary: "写入完整交付回执",
    goals: ["生成 output.txt"],
    targetFiles: ["output.txt"],
    workerAgent: "codex-astra",
    nonGoals: [],
    doneChecks: ["output.txt 已更新"],
    verifyCommand: "node --version",
  };

  const orchestrator = new RemioOrchestrator({
    store,
    verifyFastPath: false,
    runner: {
      async runStage(req) {
        calls.push(req);
        if (req.stage === "plan") {
          return { outputText: JSON.stringify(mandate) };
        }
        if (req.stage === "execute") {
          assert.ok(req.outputFilePath.endsWith(path.join(".remio", "outputs", "execute-round-1.txt")));
          assert.ok(req.prompt.includes(req.outputFilePath), "execute prompt must tell worker the exact receipt outputFilePath");
          writeFileSync(path.join(req.workdir, "output.txt"), "ok\n", "utf8");
          writeFileSync(req.outputFilePath, fullReport, "utf8");
          return { outputText: readFileSync(req.outputFilePath, "utf8") };
        }
        if (req.stage === "supervise") {
          const input = JSON.parse(readFileSync(path.join(req.workdir, ".remio", "inputs", "supervise-round-1.json"), "utf8")) as {
            snapshot: SiteSnapshot;
          };
          superviseSnapshot = input.snapshot;
          return { outputText: JSON.stringify({ action: "proceed_verify", reason: "ok" }) };
        }
        if (req.stage === "review") {
          const input = JSON.parse(readFileSync(path.join(req.workdir, ".remio", "inputs", "review-round-1.json"), "utf8")) as {
            snapshot: SiteSnapshot;
          };
          reviewSnapshot = input.snapshot;
          return {
            outputText: JSON.stringify({
              passed: true,
              humanSummary: "全部达标",
              findings: [],
              doneCheckResults: [{ index: 0, check: mandate.doneChecks[0], passed: true, evidence: "output.txt 已写入" }],
            }),
          };
        }
        throw new Error("Unexpected stage " + req.stage);
      },
      async cleanupThread() {},
    },
  });

  const { id } = await orchestrator.createThread({ projectPath, prompt: "更新 output.txt", executionMode: "auto" });
  const done = await orchestrator.waitForIdle(id);
  assert.equal(done.status, "ready_to_merge", done.error ?? undefined);
  assert.ok(superviseSnapshot);
  assert.ok(reviewSnapshot);
  assert.equal((superviseSnapshot as SiteSnapshot).workerOutputFile, ".remio/outputs/execute-round-1.txt");
  assert.equal((superviseSnapshot as SiteSnapshot).workerOutputTail, fullReport);
  assert.equal((reviewSnapshot as SiteSnapshot).workerOutputFile, ".remio/outputs/execute-round-1.txt");
  assert.equal((reviewSnapshot as SiteSnapshot).workerOutputTail, fullReport);
});

const plan: Mandate = { summary: "接棒", goals: [], targetFiles: [], workerAgent: "claude-opus", handoffAgent: "codex-astra",
  nonGoals: [], doneChecks: [], verifyCommand: "node --version" };

async function fixture(t: TestContext, execute?: (req: StageRunRequest) => string, worktree = false) {
  const dir = tempDir(t);
  const projectPath = path.join(dir, "测试 项目");
  if (worktree) initProjectDir(projectPath, true);
  else mkdirSync(projectPath);
  const store = new RemioStore(path.join(dir, "state.json"));
  const calls: StageRunRequest[] = [];
  const orchestrator = new RemioOrchestrator({ store, verifyFastPath: false, runner: {
    async runStage(req) {
      calls.push(req);
      if (req.stage === "execute" && execute) return { outputText: execute(req) };
      if (req.stage === "plan") return { outputText: JSON.stringify(plan) };
      if (req.stage === "supervise") return { outputText: JSON.stringify({ action: "proceed_verify", reason: "ok" }) };
      if (req.stage === "review") return { outputText: JSON.stringify({ passed: true, humanSummary: "ok", findings: [], doneCheckResults: [] }) };
      throw new Error("Unexpected stage " + req.stage);
    },
    async cleanupThread() {},
  } });
  const { id, workdir } = await orchestrator.createThread({ projectPath, prompt: "接棒", executionMode: "approve-plan" });
  assert.equal((await orchestrator.waitForIdle(id)).status, "awaiting_approval");
  const input = (stage: "supervise" | "review", round: number): SiteSnapshot =>
    JSON.parse(readFileSync(path.join(workdir, ".remio", "inputs", stage + "-round-" + round + ".json"), "utf8")).snapshot;
  return { id, workdir, orchestrator, store, calls, input };
}

for (const second of [report, undefined, blank]) {
  test("handoff keeps the first receipt separate when the second is " + (second === report ? "written" : second ? "blank" : "missing"), async t => {
    const first = "首段骨架\n已完成";
    const { orchestrator, id, workdir, calls, input } = await fixture(t, req => {
      const content = req.agent === plan.workerAgent ? first : second;
      if (content !== undefined) writeFileSync(req.outputFilePath, content);
      return content?.trim() ? content : "接棒摘要";
    });
    await orchestrator.approvePlan(id);
    const done = await orchestrator.waitForIdle(id);
    assert.equal(done.status, "ready_to_merge", done.error ?? "");
    const workers = calls.filter(req => req.stage === "execute");
    const firstPath = ".remio/outputs/execute-round-1-claude-opus.txt";
    const secondPath = ".remio/outputs/execute-round-1.txt";
    assert.deepEqual(workers.map(req => [req.agent, req.outputFilePath]), [
      [plan.workerAgent, path.join(workdir, firstPath)], [plan.handoffAgent, path.join(workdir, secondPath)],
    ]);
    assert.equal(readFileSync(workers[0].outputFilePath, "utf8"), first);
    assert.ok(workers[1].prompt.includes(first));
    const skeleton = JSON.parse(readFileSync(path.join(workdir, ".remio", "snapshots", plan.workerAgent, "round-1.json"), "utf8"));
    assert.equal(skeleton.workerOutputFile, firstPath);
    for (const snapshot of [input("supervise", 1), input("review", 1), done.lastSnapshot!]) {
      assert.equal(snapshot.workerAgent, plan.handoffAgent);
      assert.equal(snapshot.workerOutputFile, second === report ? secondPath : undefined);
      assert.equal(snapshot.workerOutputTail, second === report ? report : "接棒摘要");
    }
  });
}

const plain = ".remio/outputs/execute-round-2.txt";
const suffixed = ".remio/outputs/execute-round-2-claude-opus.txt";
const custom = ".remio/outputs/交付 回执.txt";
const old = ".remio/outputs/execute-round-1.txt";

for (const scenario of [
  { stage: "supervising", prior: custom, expected: custom },
  { stage: "supervising", prior: custom, empty: custom, expected: plain },
  { stage: "supervising", prior: plain, empty: plain, expected: undefined },
  { stage: "supervising", prior: null, expected: suffixed },
  { stage: "verifying", prior: null, expected: plain },
  { stage: "verifying", prior: null, empty: plain, expected: suffixed },
  { stage: "verifying", prior: old, expected: undefined },
  { stage: "verifying", prior: suffixed, expected: undefined },
] as const) {
  const { stage, prior, expected } = scenario;
  test("resume " + stage + " from " + prior + " selects " + expected, async t => {
    const worktree = stage === "verifying" && !prior;
    const { orchestrator, id, workdir, store, calls, input } = await fixture(t, undefined, worktree);
    const agent = expected === suffixed ? plan.workerAgent : "codex-astra";
    const wrongWorker = prior === suffixed;
    const stale = prior === old || wrongWorker;
    const lastSnapshot = prior && {
      ...captureSiteSnapshot({ workdir, round: prior === old ? 1 : 2, workerAgent: wrongWorker ? plan.workerAgent : agent,
        workerOutput: stale ? "不应复用的旧摘要" : "单句摘要", runVerify: false }),
      workerOutputFile: prior,
    };
    if (prior) writeFileSync(path.join(workdir, prior), "旧回执");
    if (scenario.empty) writeFileSync(path.join(workdir, scenario.empty), blank);
    if (expected) writeFileSync(path.join(workdir, expected), "\uFEFF" + report);
    store.updateThread(id, { status: stage, rounds: 2, handoffCompleted: agent === plan.handoffAgent, activeAgent: agent, lastSnapshot });
    await orchestrator.resumeThread(id);
    const done = await orchestrator.waitForIdle(id);
    assert.equal(done.status, "ready_to_merge", done.error ?? "");
    assert.equal(done.workspaceMode, worktree ? "worktree" : "local");
    assert.deepEqual(calls.map(req => req.stage), stage === "supervising" ? ["plan", "supervise", "review"] : ["plan", "review"]);
    const snapshots = [input("review", 2), done.lastSnapshot!];
    if (stage === "supervising") snapshots.push(input("supervise", 2));
    for (const snapshot of snapshots) {
      assert.equal(snapshot.workerAgent, agent);
      assert.equal(snapshot.workerOutputFile, expected);
      assert.equal(snapshot.workerOutputTail, expected ? report : stale ? "" : "单句摘要");
    }
    assert.equal(done.lastSnapshot?.verifyExitCode, 0);
  });
}

test("prompt templates decouple delivery report formatting from blocking checks and require constant grep alignment", () => {
  const read = (name: string) => readFileSync(new URL("../../../prompts/" + name + ".md", import.meta.url), "utf8");
  const router = read("neon-router");
  const guardrails = read("codex-guardrails");
  const supervisor = read("neon-supervisor");
  const reviewer = read("neon-reviewer");

  assert.match(router, /严禁把.*交付汇报格式.*写成阻断检查项/);
  assert.match(router, /全局检索对齐仓内同类常量/);
  assert.match(guardrails, /execute-round-N\.txt/);
  assert.match(guardrails, /全局检索核对仓内同类常量/);
  assert.match(supervisor, /workerOutputFile/);
  assert.match(supervisor, /严禁仅为补写报告文案反复.*switch_agent/);
  assert.match(reviewer, /workerOutputFile/);
  assert.match(reviewer, /纯交付文案格式.*严禁作为.*blocking/);
  assert.match(reviewer, /全局检索核对仓内同类常量/);
  for (const content of [router, guardrails, supervisor, reviewer]) {
    assert.ok(!content.includes("\u00B7"), "Prompt templates must not contain U+00B7");
  }
});
