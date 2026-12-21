import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { AutoloopClient } from "../src/autoloop-client.ts";
import type { AutoloopEventInput } from "../src/autoloop-client.ts";
import { AutoloopStageRunner, DEFAULT_REVIEW_AGENT, RemioOrchestrator, resolveReviewAgent } from "../src/orchestrator.ts";
import type { OrchestratorOptions } from "../src/orchestrator.ts";
import { RemioStore } from "../src/store.ts";
import type { ReviewAgentId } from "../src/types.ts";
import { git, initProjectDir } from "../src/worktree.ts";

interface Rule {
  name: string;
  group: string;
  to: string;
  when: { types: string[] };
  resume: boolean;
}

function fixture(t: TestContext, options: Pick<OrchestratorOptions, "verifyFastPath" | "supervisorAgent" | "reviewAgent"> & {
  gitRepo?: boolean;
  worker?: (dir: string, round: number) => string;
  verifyCommand?: string;
} = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "remio fast path "));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const projectPath = path.join(root, "项目");
  initProjectDir(projectPath, options.gitRepo ?? false);
  const store = new RemioStore(path.join(root, "state.json"));
  const rulesPath = path.join(root, "rules.json");
  writeFileSync(rulesPath, JSON.stringify({ agents: { "gemini-neon": {}, "codex-astra": {}, "codex-astra-max": {}, "codex-sol": {} }, rules: [] }));
  const rules = (): Rule[] => JSON.parse(readFileSync(rulesPath, "utf8")).rules;
  const calls: (Rule & { stage: string })[] = [];
  const client = new AutoloopClient({ url: "http://127.0.0.1", ownerKey: "mock", sourceKey: "mock", sourceName: "local" });
  t.mock.method(client, "streamFacts", async function* () {});
  t.mock.method(client, "emitEvent", async (event: AutoloopEventInput) => {
    const matches = rules().filter(rule => rule.when.types.includes(event.type));
    assert.equal(matches.length, 1);
    calls.push({ ...matches[0], stage: event.summary! });
    return { event: calls.length, routed: [matches[0].name] };
  });
  let round = 0;
  t.mock.method(client, "getEventOutcome", async (id: number) => {
    const call = calls[id - 1];
    let summary: string;
    switch (call.stage) {
      case "plan":
        summary = JSON.stringify({ summary: "交付", goals: [], doneChecks: [], targetFiles: [], nonGoals: [], workerAgent: "codex-astra",
          verifyCommand: options.verifyCommand ?? 'node -e "process.exit(0)"' });
        break;
      case "execute":
        round++;
        summary = options.worker?.(projectPath, round) ?? "完成";
        break;
      case "supervise": summary = JSON.stringify({ action: "proceed_verify", reason: "运行验收" }); break;
      case "review": summary = JSON.stringify({ passed: true, findings: [], humanSummary: "验收完成" }); break;
      default: throw new Error("Unexpected stage " + call.stage);
    }
    return { runs: [{ run: id, rule: call.name, state: "done", summary }] };
  });
  const runner = new AutoloopStageRunner({ client, syncOptions: { rulesPath } });
  const orchestrator = new RemioOrchestrator({ store, runner, verifyFastPath: options.verifyFastPath, supervisorAgent: options.supervisorAgent, reviewAgent: options.reviewAgent });
  async function start(reviewAgent?: ReviewAgentId) {
    const { id } = await orchestrator.createThread({ projectPath, prompt: "交付", workspaceMode: "local", executionMode: "auto", reviewAgent });
    return orchestrator.waitForIdle(id);
  }
  return { projectPath, store, runner, start, calls, rules };
}

for (const scenario of ["untracked Git file", "clean Git commit", "non-Git output"]) {
  test("first round goes directly to verification and reuses Neon's plan session: " + scenario, async t => {
    const { start, calls } = fixture(t, { gitRepo: scenario !== "non-Git output", worker(dir) {
      if (scenario === "non-Git output") return "交付完成";
      writeFileSync(path.join(dir, "result.txt"), "ok");
      if (scenario === "clean Git commit") {
        git(dir, "add", "result.txt");
        git(dir, "commit", "-m", "deliver result");
      }
      return "";
    } });
    const thread = await start();
    assert.equal(thread.status, "ready_to_merge", thread.error ?? undefined);
    assert.equal(thread.rounds, 1);
    assert.equal(thread.lastSnapshot?.verifyExitCode, 0);
    assert.equal(thread.lastReview?.passed, true);
    if (scenario === "clean Git commit") assert.deepEqual(thread.lastSnapshot?.changedFiles, []);
    assert.deepEqual(calls.map(c => [c.stage, c.to, c.resume]), [
      ["plan", "gemini-neon", false], ["execute", "codex-astra", false], ["review", "gemini-neon", true],
    ]);
    assert.equal(calls[0].name, "remio:" + thread.id + ":gemini-neon");
    assert.equal(calls[2].name, calls[0].name);
    const events = thread.timeline.filter(e => e.title === "快车道直通验收");
    assert.equal(events.length, 1);
    assert.deepEqual([events[0].kind, events[0].actor, events[0].autoloopRunId], ["info", "remio", undefined]);
    assert.ok(!existsSync(path.join(thread.workdir, ".remio/inputs/supervise-round-1.json")));
  });
}

for (const scenario of ["unchanged Git HEAD", "unborn Git HEAD", "empty non-Git output", "disabled fast path", "custom supervisor"]) {
  test("supervises the first round: " + scenario, async t => {
    const custom = scenario === "custom supervisor";
    const { start, projectPath, calls } = fixture(t, {
      gitRepo: scenario === "unchanged Git HEAD",
      worker: () => scenario === "empty non-Git output" || custom ? "  \t" : "完成",
      verifyFastPath: scenario === "disabled fast path" ? false : undefined,
      supervisorAgent: custom ? "codex-sol" : undefined,
    });
    if (scenario === "unborn Git HEAD") git(projectPath, "init");
    const thread = await start();
    assert.equal(thread.status, "ready_to_merge", thread.error ?? undefined);
    assert.deepEqual(calls.map(c => c.stage), ["plan", "execute", "supervise", "review"]);
    const actor = custom ? "codex-sol" : "codex-astra";
    assert.deepEqual(calls.map(c => c.to), ["gemini-neon", "codex-astra", actor, "gemini-neon"]);
    assert.equal(thread.timeline.find(e => e.kind === "supervisor")?.actor, actor);
    assert.ok(!thread.timeline.some(e => e.title === "快车道直通验收"));
  });
}

test("failed fast-path verification returns to an isolated Astra supervisor on round two", async t => {
  const { start, calls, rules, runner } = fixture(t, {
    verifyCommand: 'node -e "process.exit(Number(require(\'node:fs\').readFileSync(\'exit-code\', \'utf8\')))"',
    worker(dir, round) {
      writeFileSync(path.join(dir, "exit-code"), round === 1 ? "7" : "0");
      return "已写入";
    },
  });
  const thread = await start();
  assert.equal(thread.status, "ready_to_merge", thread.error ?? undefined);
  assert.equal(thread.rounds, 2);
  assert.deepEqual(thread.proofArtifacts.map(a => JSON.parse(readFileSync(a.path, "utf8")).verifyExitCode), [7, 0]);
  const prefix = "remio:" + thread.id + ":";
  assert.deepEqual(calls.map(c => [c.stage, c.name.slice(prefix.length), c.group, c.resume]), [
    ["plan", "gemini-neon", "remio-fast", false], ["execute", "codex-astra", "remio-workers", false],
    ["execute", "codex-astra", "remio-workers", true], ["supervise", "supervise", "remio-fast", false],
    ["review", "gemini-neon", "remio-fast", true],
  ]);
  assert.equal(calls[3].to, "codex-astra");
  assert.equal(thread.timeline.filter(e => e.title === "快车道直通验收").length, 1);
  await runner.cleanupThread(thread.id, "codex-astra");
  assert.deepEqual(rules().map(r => r.name), [prefix + "gemini-neon", prefix + "supervise"]);
});

test("resuming first-round supervision consumes the saved snapshot with fast path enabled", async t => {
  const { start, calls, store, runner } = fixture(t, { verifyFastPath: false });
  const thread = await start();
  const input = JSON.parse(readFileSync(path.join(thread.workdir, ".remio/inputs/supervise-round-1.json"), "utf8"));
  assert.ok(input.snapshot.workerOutputTail.trim());
  store.updateThread(thread.id, { status: "supervising", lastSnapshot: input.snapshot });
  const resumed = new RemioOrchestrator({ store, runner });
  const before = calls.length;
  await resumed.resumeThread(thread.id);
  const ready = await resumed.waitForIdle(thread.id);
  assert.equal(ready.status, "ready_to_merge", ready.error ?? undefined);
  assert.deepEqual(calls.slice(before).map(c => [c.stage, c.to]), [["supervise", "codex-astra"], ["review", "gemini-neon"]]);
  assert.ok(!ready.timeline.some(e => e.title === "快车道直通验收"));
});

test("resolveReviewAgent defaults to gemini-neon and thread reviewAgent can opt into codex-astra-max", async t => {
  assert.equal(DEFAULT_REVIEW_AGENT, "gemini-neon");
  assert.equal(resolveReviewAgent(undefined, {}), "gemini-neon");
  assert.equal(resolveReviewAgent(undefined, { REMIO_REVIEW_AGENT: "codex-astra-max" }), "codex-astra-max");
  assert.equal(resolveReviewAgent(undefined, { REMIO_REVIEW_AGENT: "invalid-agent" }), "gemini-neon");
  assert.equal(resolveReviewAgent("codex-astra-xhigh", { REMIO_REVIEW_AGENT: "codex-astra-max" }), "codex-astra-xhigh");

  const { start, calls, rules, runner } = fixture(t, { worker: () => "交付完成" });
  const thread = await start("codex-astra-max");
  assert.equal(thread.status, "ready_to_merge", thread.error ?? undefined);
  assert.equal(thread.reviewAgent, "codex-astra-max");
  assert.deepEqual(calls.map(c => [c.stage, c.to, c.resume]), [
    ["plan", "gemini-neon", false], ["execute", "codex-astra", false], ["review", "codex-astra-max", false],
  ]);
  const prefix = "remio:" + thread.id + ":";
  assert.equal(calls[2].name, prefix + "review");
  assert.equal(thread.timeline.find(e => e.kind === "review")?.actor, "codex-astra-max");
  await runner.cleanupThread(thread.id, "codex-astra");
  assert.deepEqual(rules().map(r => r.name), [prefix + "gemini-neon", prefix + "review"]);
});

test("reviewer requires short, traceable evidence and a bounded human summary", () => {
  const prompt = readFileSync(new URL("../../../prompts/neon-reviewer.md", import.meta.url), "utf8");
  assert.match(prompt, /输出精炼约束/);
  assert.match(prompt, /doneCheckResults\[\]\.evidence.*1 到 2 句.*仅引用文件路径、行号或关键命令结果/);
  assert.match(prompt, /humanSummary.*120 字以内/);
  assert.match(prompt, /严禁复述大段代码或冗长日志/);
  assert.doesNotMatch(prompt, /200 字|\u00b7/);
});
