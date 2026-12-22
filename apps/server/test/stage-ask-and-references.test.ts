import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { Readable } from "node:stream";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { AutoloopClient } from "../src/autoloop-client.ts";
import {
  AutoloopStageRunner,
  extractAutoloopAsk,
  extractJsonResult,
  normalizeReferenceDirs,
  RemioOrchestrator,
} from "../src/orchestrator.ts";
import type { StageRunRequest, StageRunResult } from "../src/orchestrator.ts";
import { NativeDecisionBridge } from "../src/decision-bridge.ts";
import { humanBlockAnswer, managedCardIds, parseReferenceDirs } from "../../web/src/thread-decisions.ts";
import { createRemioServer } from "../src/server.ts";
import { RemioStore } from "../src/store.ts";
import type { Mandate, SupervisorDecision } from "../src/types.ts";
import { initProjectDir } from "../src/worktree.ts";
import { listenForFetch } from "./http-listener.ts";

const baseMandate: Mandate = {
  summary: "Implement V5 entry",
  goals: ["deliver landing"],
  targetFiles: ["result.txt"],
  workerAgent: "codex-sol",
  nonGoals: [],
  doneChecks: ["result.txt exists"],
  verifyCommand: 'node -e "process.exit(0)"',
};
const proceed: SupervisorDecision = { action: "proceed_verify", reason: "Ready to verify" };
const passReview = {
  passed: true,
  humanSummary: "All checks passed",
  findings: [],
  doneCheckResults: [{ index: 0, check: "result.txt exists", passed: true, evidence: "result.txt" }],
};

function temp(t: TestContext): string {
  const dir = mkdtempSync(path.join(tmpdir(), "remio-ask-ref-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const sample847AskReply = [
  "待你处理：读取仓外新版前端设计交接包受阻，尚未生成 plan-round-1.json。",
  "",
  "```agent-autoloop",
  JSON.stringify({
    ask: [
      {
        title: "请放开新版前端设计交接包的读取权限或放入当前任务目录",
        text: "无头环境读取仓外设计交接包被拒，请授权参考目录或选择按摘要起草。",
        options: [
          "已放入任务目录或放开只读权限，继续通读材料并生成规划",
          "不移动文件，先按当前任务摘要起草规划",
        ],
        recommend: 0,
        about: "已完成 worktree 现状盘点，仅差读取仓外 DesignHandoff。",
        key: "design-handoff-access",
      },
    ],
  }, null, 2),
  "```",
].join("\n");

test("extractJsonResult ignores agent-autoloop ask fence while extractAutoloopAsk parses it", t => {
  const root = temp(t);
  const missingPlan = path.join(root, "plan-round-1.json");
  assert.throws(
    () => extractJsonResult(missingPlan, sample847AskReply),
    /Invalid or missing JSON stage result/,
  );

  const ask = extractAutoloopAsk(sample847AskReply);
  assert.ok(ask);
  assert.equal(ask.title, "请放开新版前端设计交接包的读取权限或放入当前任务目录");
  assert.equal(ask.options.length, 2);
  assert.equal(ask.recommend, 0);
  assert.match(ask.about ?? "", /DesignHandoff/);
  assert.equal(ask.key, "design-handoff-access");

  const mixedReply = [
    "```json",
    JSON.stringify({ summary: "ok", goals: [] }),
    "```",
    "",
    "```agent-autoloop",
    JSON.stringify({ ask: [{ title: "ignored", text: "ignored" }] }),
    "```",
  ].join("\n");
  assert.deepEqual(extractJsonResult(missingPlan, mixedReply), { summary: "ok", goals: [] });
});

test("planning ask receipt parks thread in blocked_on_human and resumes planning with added referenceDirs", async t => {
  const root = temp(t);
  const projectPath = path.join(root, "repo");
  const refDir = path.join(root, "DesignHandoff");
  initProjectDir(projectPath, true);
  mkdirSync(refDir, { recursive: true });
  const store = new RemioStore(path.join(root, "state.json"));
  const calls: StageRunRequest[] = [];
  const cleaned: string[] = [];
  let planRuns = 0;

  const orchestrator = new RemioOrchestrator({
    store,
    verifyFastPath: false,
    runner: {
      async runStage(req) {
        calls.push(req);
        if (req.stage === "plan") {
          planRuns++;
          if (planRuns === 1) return { outputText: sample847AskReply };
          writeFileSync(req.outputFilePath, JSON.stringify(baseMandate));
          return { outputText: "plan ready" };
        }
        if (req.stage === "execute") {
          writeFileSync(path.join(req.workdir, "result.txt"), "ok");
          return { outputText: "implemented" };
        }
        if (req.stage === "supervise") {
          writeFileSync(req.outputFilePath, JSON.stringify(proceed));
          return { outputText: "proceed" };
        }
        writeFileSync(req.outputFilePath, JSON.stringify(passReview));
        return { outputText: "passed" };
      },
      async cleanupThread(id) { cleaned.push(id); },
    },
  });

  const created = await orchestrator.createThread({ projectPath, prompt: "V5 前端重整", executionMode: "approve-plan" });
  const blocked = await orchestrator.waitForIdle(created.id);
  assert.equal(blocked.status, "blocked_on_human", blocked.error ?? undefined);
  assert.equal(blocked.error, null);
  assert.deepEqual(cleaned, [created.id]);
  const humanEvent = blocked.timeline.findLast(event => event.kind === "human_card");
  assert.equal(humanEvent?.title, "请放开新版前端设计交接包的读取权限或放入当前任务目录");
  assert.equal(JSON.parse(humanEvent?.detail ?? "{}").resumeStage, "planning");

  await orchestrator.answerHumanBlock(created.id, { choice: 0, referenceDirs: [refDir] });
  const awaiting = await orchestrator.waitForIdle(created.id);
  assert.equal(awaiting.status, "awaiting_approval", awaiting.error ?? undefined);
  assert.deepEqual(awaiting.referenceDirs, [path.resolve(refDir)]);

  const secondPlan = calls.filter(call => call.stage === "plan")[1];
  assert.ok(secondPlan);
  assert.deepEqual(secondPlan.referenceDirs, [path.resolve(refDir)]);
  assert.match(secondPlan.prompt, /已授权只读参考目录/);
  assert.match(secondPlan.prompt, /DesignHandoff/);
  assert.match(secondPlan.prompt, /用户选择：已放入任务目录或放开只读权限/);

  await orchestrator.approvePlan(created.id);
  const ready = await orchestrator.waitForIdle(created.id);
  assert.equal(ready.status, "ready_to_merge", ready.error ?? undefined);
  const execCall = calls.find(call => call.stage === "execute");
  assert.deepEqual(execCall?.referenceDirs, [path.resolve(refDir)]);
});

test("review and supervise ask receipts park in blocked_on_human and resume the corresponding stage", async t => {
  const root = temp(t);
  const projectPath = path.join(root, "repo");
  initProjectDir(projectPath, true);
  const store = new RemioStore(path.join(root, "state.json"));
  let superviseRuns = 0;
  let reviewRuns = 0;
  const stages: string[] = [];

  const orchestrator = new RemioOrchestrator({
    store,
    verifyFastPath: false,
    runner: {
      async runStage(req) {
        stages.push(req.stage);
        if (req.stage === "plan") {
          writeFileSync(req.outputFilePath, JSON.stringify(baseMandate));
          return { outputText: "planned" };
        }
        if (req.stage === "execute") {
          writeFileSync(path.join(req.workdir, "result.txt"), "v1");
          return { outputText: "done" };
        }
        if (req.stage === "supervise") {
          superviseRuns++;
          if (superviseRuns === 1) {
            return {
              outputText: '```agent-autoloop\n' + JSON.stringify({
                ask: [{ title: "督工确认口径", text: "是否允许修改公开路由？", options: ["允许", "不允许"] }],
              }) + "\n```",
            };
          }
          writeFileSync(req.outputFilePath, JSON.stringify(proceed));
          return { outputText: "proceed" };
        }
        reviewRuns++;
        if (reviewRuns === 1) {
          return {
            outputText: '```agent-autoloop\n' + JSON.stringify({
              ask: [{ title: "红队确认基线", text: "请确认是否跳过历史截图比对", options: ["确认跳过"] }],
            }) + "\n```",
          };
        }
        writeFileSync(req.outputFilePath, JSON.stringify(passReview));
        return { outputText: "passed" };
      },
      async cleanupThread() {},
    },
  });

  const { id } = await orchestrator.createThread({ projectPath, prompt: "check stage ask", executionMode: "auto" });
  const afterSupervise = await orchestrator.waitForIdle(id);
  assert.equal(afterSupervise.status, "blocked_on_human");
  assert.equal(afterSupervise.timeline.findLast(e => e.kind === "human_card")?.title, "督工确认口径");

  await orchestrator.answerHumanBlock(id, { choice: 0 });
  const afterReviewAsk = await orchestrator.waitForIdle(id);
  assert.equal(afterReviewAsk.status, "blocked_on_human");
  assert.equal(afterReviewAsk.timeline.findLast(e => e.kind === "human_card")?.title, "红队确认基线");

  assert.deepEqual(stages, ["plan", "execute", "supervise", "supervise", "review"]);
  const supervisor = JSON.parse(readFileSync(path.join(afterReviewAsk.workdir, ".remio/inputs/supervise-round-1.json"), "utf8"));
  assert.equal(JSON.parse(supervisor.userUpdates.at(-1)).chosenOption, "允许");
  const executeCountBeforeReviewResume = stages.filter(stage => stage === "execute").length;
  await orchestrator.answerHumanBlock(id, { choice: 0, text: "确认跳过" });
  const ready = await orchestrator.waitForIdle(id);
  assert.equal(ready.status, "ready_to_merge", ready.error ?? undefined);
  // Resuming from a review ask re-enters review directly without forcing an extra worker execution round.
  assert.equal(stages.filter(stage => stage === "execute").length, executeCountBeforeReviewResume);
  assert.equal(reviewRuns, 2);
});

test("AutoloopStageRunner tags referenceDirs, adopts hub ask cards without duplicate publish, and stops deterministic permission retry loops", { timeout: 15_000 }, async t => {
  const root = temp(t);
  const projectPath = path.join(root, "repo");
  const refDir = path.join(root, "handoff");
  initProjectDir(projectPath, true);
  mkdirSync(refDir, { recursive: true });
  const rulesPath = path.join(root, "rules.json");
  writeFileSync(rulesPath, JSON.stringify({ agents: { "gemini-neon": {}, "codex-sol": {} }, rules: [] }));

  let mode: "permission_retry" | "hub_ask" | "plan_ok" = "permission_retry";
  let emitted = 0;
  let lastRule = "";
  const cancelledRuns: number[] = [];
  const hub = createServer(async (req, res) => {
    if (req.url?.startsWith("/v1/stream")) {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write('data: {"seq":1}\n\n');
      return;
    }
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/v1/events") {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const { type } = JSON.parse(raw);
      const rules = JSON.parse(readFileSync(rulesPath, "utf8")).rules as { name: string; when?: { types: string[] } }[];
      const matched = rules.find(rule => rule.when?.types.includes(type));
      assert.ok(matched);
      lastRule = matched.name;
      res.end(JSON.stringify({ event: ++emitted, routed: [lastRule], seq: emitted }));
      return;
    }
    if (req.url === "/v1/events/" + emitted) {
      if (mode === "permission_retry") {
        res.end(JSON.stringify({
          runs: [{
            run: 701,
            rule: lastRule,
            state: "queued",
            attempts: 1,
            error: "agy 无头模式权限被拒：read_file（C:\\external\\REMIO.md）。工作区外路径未授权，请在任务 referenceDirs 中添加该只读目录。",
          }],
        }));
        return;
      }
      if (mode === "hub_ask") {
        res.end(JSON.stringify({
          runs: [{
            run: 702,
            rule: lastRule,
            state: "done",
            summary: "待你处理：请放开新版前端设计交接包的读取权限或放入当前任务目录",
          }],
        }));
        return;
      }
      res.end(JSON.stringify({
        runs: [{ run: 703, rule: lastRule, state: "done", summary: JSON.stringify(baseMandate) }],
      }));
      return;
    }
    if (req.url === "/v1/runs/701/cancel") {
      cancelledRuns.push(701);
      res.end('{"ok":true}');
      return;
    }
    if (req.url?.startsWith("/v1/state")) {
      res.end(JSON.stringify({
        seq: 10,
        cards: mode === "hub_ask"
          ? [{
              id: 88,
              kind: "ask",
              state: "open",
              rule: lastRule,
              run_id: 702,
              title: "请放开新版前端设计交接包的读取权限",
              text: "读取外部交接包被拦截",
              options: ["已放开权限，继续规划", "先按摘要起草"],
              created_at: new Date().toISOString(),
            }]
          : [],
        runs: [],
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  hub.listen(0, "127.0.0.1");
  await once(hub, "listening");
  t.after(() => { hub.closeAllConnections(); hub.close(); });

  const client = new AutoloopClient({
    url: "http://127.0.0.1:" + (hub.address() as AddressInfo).port,
    ownerKey: "mock",
    sourceKey: "mock",
    sourceName: "local",
  });
  const runner = new AutoloopStageRunner({ client, syncOptions: { rulesPath }, pollIntervalMs: 20 });
  const store = new RemioStore(path.join(root, "state.json"));
  const publishedBlocks: string[] = [];
  const resolvedCards: number[] = [];
  const orchestrator = new RemioOrchestrator({
    store,
    runner,
    decisionBridge: {
      async publishApprovalCard() { return null; },
      async publishHumanBlockCard(_thread, payload) { publishedBlocks.push(payload.title); return null; },
      async publishMergeConfirmCard() { return null; },
      async resolveThreadCard(thread) {
        if (thread.pendingCardId !== null) resolvedCards.push(thread.pendingCardId);
        store.updateThread(thread.id, { pendingCardId: null, pendingDecision: null });
      },
      async notifyThreadOutcome() { return null; },
      async notifyNightShiftOutcome() { return null; },
      start() {},
      async stop() {},
    },
  });

  // 1) Deterministic permission denial on attempt 1 cancels queued retry and blocks immediately.
  const created = await orchestrator.createThread({ projectPath, prompt: "V5 前端", executionMode: "approve-plan" });
  const blockedOnDenial = await orchestrator.waitForIdle(created.id);
  assert.equal(blockedOnDenial.status, "blocked_on_human", blockedOnDenial.error ?? undefined);
  assert.deepEqual(cancelledRuns, [701]);
  assert.equal(publishedBlocks.length, 1);
  assert.match(publishedBlocks[0], /工作区外路径被拒/);
  assert.match(blockedOnDenial.timeline.findLast(e => e.kind === "human_card")?.summary ?? "", /agy 无头模式权限被拒：read_file/);

  // 2) Answering with referenceDirs tags rules.json with remio:add-dir:<dir>; hub ask card #88 is adopted without duplicate publish.
  mode = "hub_ask";
  await orchestrator.answerHumanBlock(created.id, { choice: 0, referenceDirs: [refDir] });
  const blockedOnHubCard = await orchestrator.waitForIdle(created.id);
  assert.equal(blockedOnHubCard.status, "blocked_on_human", blockedOnHubCard.error ?? undefined);
  assert.equal(blockedOnHubCard.pendingCardId, 88);
  assert.equal(blockedOnHubCard.pendingDecision?.resumeStage, "planning");
  assert.equal(publishedBlocks.length, 1);
  // Rules were cleaned up before parking so answering card #88 won't trigger a duplicate unmanaged autoloop run.
  const rulesAfterPark = JSON.parse(readFileSync(rulesPath, "utf8")).rules as { name: string }[];
  assert.equal(rulesAfterPark.some(rule => rule.name.startsWith("remio:" + created.id + ":")), false);

  // 3) Answering adopted hub card #88 resolves it and writes remio:add-dir:<refDir> tag on the next planning run.
  mode = "plan_ok";
  await orchestrator.answerHumanBlock(created.id, { choice: 0 });
  const awaiting = await orchestrator.waitForIdle(created.id);
  assert.equal(awaiting.status, "awaiting_approval", awaiting.error ?? undefined);
  assert.deepEqual(resolvedCards, [88]);
  const activeRule = (JSON.parse(readFileSync(rulesPath, "utf8")).rules as { name: string; tags?: string[] }[])
    .find(rule => rule.name.startsWith("remio:" + created.id + ":"));
  assert.ok(activeRule);
  assert.ok(activeRule.tags?.includes("remio:add-dir:" + path.resolve(refDir)));
});

test("HTTP API validates and persists referenceDirs on create, answer, and resume", async t => {
  const root = temp(t);
  const projectPath = path.join(root, "repo");
  const refA = path.join(root, "ref-a");
  const refB = path.join(root, "ref-b");
  const notDir = path.join(root, "plain.txt");
  initProjectDir(projectPath, true);
  mkdirSync(refA, { recursive: true });
  mkdirSync(refB, { recursive: true });
  writeFileSync(notDir, "hello");

  const store = new RemioStore(path.join(root, "state.json"));
  let failOnce = true;
  const seenRefDirs: (string[] | undefined)[] = [];
  const orchestrator = new RemioOrchestrator({
    store,
    verifyFastPath: false,
    runner: {
      async runStage(req): Promise<StageRunResult> {
        seenRefDirs.push(req.referenceDirs);
        if (failOnce) {
          failOnce = false;
          throw new Error("simulated stage failure");
        }
        return { outputText: JSON.stringify(baseMandate) };
      },
      async cleanupThread() {},
    },
  });
  const server = createRemioServer({ store, orchestrator });
  const base = await listenForFetch(server);
  t.after(() => { server.closeAllConnections(); server.close(); });

  const post = (route: string, body: object) =>
    fetch(base + "/api/" + route, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

  const refs = Array.from({ length: 11 }, (_, i) => path.join(root, "参考 " + i));
  for (const dir of refs) mkdirSync(dir);
  for (const referenceDirs of [["."], ["C:."], refs, [refA, 1]]) {
    assert.equal((await post("threads", { projectPath, prompt: "invalid", referenceDirs })).status, 400);
  }
  assert.equal(store.listThreads().length, 0);
  // Invalid referenceDirs rejected with 400
  const badRelative = await post("threads", { projectPath, prompt: "x", referenceDirs: ["relative/dir"] });
  assert.equal(badRelative.status, 400);
  const badFile = await post("threads", { projectPath, prompt: "x", referenceDirs: [notDir] });
  assert.equal(badFile.status, 400);
  const badMissing = await post("threads", { projectPath, prompt: "x", referenceDirs: [path.join(root, "missing")] });
  assert.equal(badMissing.status, 400);

  // Valid createThread with refA fails once, then resume adds refB
  const createdRes = await post("threads", { projectPath, prompt: "x", referenceDirs: [refA] });
  assert.equal(createdRes.status, 201);
  const { thread } = await createdRes.json();
  assert.deepEqual(thread.referenceDirs, [path.resolve(refA)]);
  const failed = await orchestrator.waitForIdle(thread.id);
  assert.equal(failed.status, "failed");

  const badResume = await post(`threads/${thread.id}/resume`, { referenceDirs: [notDir] });
  assert.equal(badResume.status, 400);

  assert.equal((await post(`threads/${thread.id}/resume`, { referenceDirs: refs })).status, 400);
  assert.deepEqual(store.getThread(thread.id)?.referenceDirs, [refA]);
  const resumedRes = await post(`threads/${thread.id}/resume`, { referenceDirs: [refB] });
  assert.equal(resumedRes.status, 200);
  const awaiting = await orchestrator.waitForIdle(thread.id);
  assert.equal(awaiting.status, "awaiting_approval", awaiting.error ?? undefined);
  assert.deepEqual(awaiting.referenceDirs, [path.resolve(refA), path.resolve(refB)]);
  assert.deepEqual(seenRefDirs[0], [path.resolve(refA)]);
  assert.deepEqual(seenRefDirs[1], [path.resolve(refA), path.resolve(refB)]);
  store.updateThread(thread.id, { status: "blocked_on_human", mandate: null });
  const route = `threads/${thread.id}/answer`;
  assert.equal((await post(route, { referenceDirs: refs })).status, 400);
  assert.equal((await post(route, { referenceDirs: ["."] })).status, 400);
  assert.deepEqual(store.getThread(thread.id)?.referenceDirs, [refA, refB]);
  const extra = refs.slice(0, 8);
  assert.equal((await post(route, { referenceDirs: [...Array(12).fill(refA), ...extra] })).status, 200);
  assert.deepEqual((await orchestrator.waitForIdle(thread.id)).referenceDirs, [refA, refB, ...extra]);
  assert.deepEqual(seenRefDirs[2], [refA, refB, ...extra]);
});

test("reference limits apply to distinct local absolute paths, including previously granted paths", t => {
  const root = temp(t);
  const refs = Array.from({ length: 11 }, (_, i) => path.join(root, "参考 " + i));
  refs.forEach(dir => mkdirSync(dir));
  assert.deepEqual(normalizeReferenceDirs([...Array(10000).fill(refs[0]), ...refs.slice(1, 10)]), refs.slice(0, 10));
  assert.throws(() => normalizeReferenceDirs(refs.slice(5), refs.slice(0, 5)), /最多配置 10/);
  for (const value of [".", "C:.", "\\\\server\\share", "//server/share", "\\\\?\\" + root, "x\ny"]) {
    assert.throws(() => normalizeReferenceDirs([value], [process.cwd()]), /本机绝对路径/);
  }
});

test("stage result files and summaries never parse a receipt as a verdict, even with CRLF or a truncated fence", t => {
  const file = path.join(temp(t), "stage.json");
  const receipt = sample847AskReply.replaceAll("\n", "\r\n").replace("agent-autoloop", "AGENT-AUTOLOOP  ");
  const result = { summary: "a ``` marker" };
  const stage = "\n```json\n" + JSON.stringify(result) + "\n```\n";
  for (const source of [receipt, receipt.slice(0, -3)]) {
    assert.throws(() => extractJsonResult(file, source), /Invalid or missing/);
    writeFileSync(file, "\uFEFF" + source);
    assert.throws(() => extractJsonResult(file, ""), /Invalid or missing/);
    writeFileSync(file, stage + source);
    assert.deepEqual(extractJsonResult(file, ""), result);
    rmSync(file);
  }
  assert.deepEqual(extractJsonResult(file, receipt + stage + receipt), result);
  assert.deepEqual(extractJsonResult(file, receipt + "\n" + JSON.stringify(result)), result);
});

test("web decisions require a command when missing, keep quoted paths intact and hide only managed cards", () => {
  const dirs = parseReferenceDirs(' "C:\\设计 资料" \r\n\nD:\\data\'');
  assert.deepEqual(dirs, ["C:\\设计 资料", "D:\\data'"]);
  assert.equal(humanBlockAnswer(null, "  ", [], false), null);
  assert.equal(humanBlockAnswer(null, "", dirs, true), null);
  assert.equal(humanBlockAnswer(0, "  ", dirs, true), null);
  assert.deepEqual(humanBlockAnswer(null, " npm test ", dirs, true), { verifyCommand: "npm test", referenceDirs: dirs });
  assert.deepEqual(humanBlockAnswer(null, "", dirs, false), { referenceDirs: dirs });
  assert.deepEqual(humanBlockAnswer(0, "", [], false), { choice: 0 });
  const blocked = { status: "blocked_on_human" as const, pendingCardId: 23,
    pendingDecision: { kind: "human_question" as const, cardId: 24, options: [], createdAt: "" },
    timeline: [21, 24].map(autoloopCardId => ({ kind: "human_card" as const, stage: "blocked_on_human" as const,
      id: String(autoloopCardId), title: "", at: "", summary: "", actor: "remio", autoloopCardId })) };
  assert.deepEqual([...managedCardIds(blocked)], [23, 24]);
  assert.deepEqual([...managedCardIds({ ...blocked, pendingDecision: null, pendingCardId: null })], [24]);
  assert.equal(managedCardIds({ ...blocked, status: "executing" }).size, 0);
  assert.deepEqual([...managedCardIds({ ...blocked, status: "ready_to_merge",
    pendingDecision: { ...blocked.pendingDecision, kind: "merge_confirm" } })], [23, 24]);
});

test("carbon, execute and targeted review asks resume the exact operation and reuse the same round", async t => {
  const root = temp(t);
  const store = new RemioStore(path.join(root, "state.json"));
  const stages: string[] = [];
  const orchestrator = new RemioOrchestrator({ store, defaultMaxRounds: 1, runner: {
    async runStage(req) {
      rmSync(req.outputFilePath, { force: true }); // AutoloopStageRunner clears the previous attempt before dispatch.
      const check = req.outputFilePath.endsWith("review-check-round-1.json");
      const stage = check ? "check" : req.stage;
      const first = !stages.includes(stage);
      stages.push(stage);
      if (stage === "plan") return { outputText: JSON.stringify({ ...baseMandate, needsCarbonScan: true }) };
      if (stage === "review") return { outputText: JSON.stringify({ ...passReview, findings: [
        { title: "check", level: "suggestion", detail: "verify file", verifyCheckIndex: 0 },
      ] }) };
      if (first) {
        writeFileSync(req.outputFilePath, sample847AskReply);
        return { outputText: "see file" };
      }
      if (check) {
        assert.match(readFileSync(path.join(root, ".remio/inputs/review-check-round-1.json"), "utf8"), /answer-check/);
        return { outputText: JSON.stringify({ results: [{ index: 0, passed: true, evidence: "verified" }] }) };
      }
      assert.ok(req.prompt.includes("answer-" + stage));
      return { outputText: "done" };
    },
    async cleanupThread() {},
  } });
  const { id } = await orchestrator.createThread({ projectPath: root, workspaceMode: "local", prompt: "test", executionMode: "auto" });
  for (const stage of ["carbon_scan", "execute", "check"]) {
    const waiting = await orchestrator.waitForIdle(id);
    assert.equal(waiting.status, "blocked_on_human", waiting.error ?? undefined);
    assert.equal(stages.at(-1), stage);
    await orchestrator.answerHumanBlock(id, { text: "answer-" + stage });
  }
  const ready = await orchestrator.waitForIdle(id);
  assert.equal(ready.status, "ready_to_merge", ready.error ?? undefined);
  assert.deepEqual(stages, ["plan", "carbon_scan", "carbon_scan", "execute", "execute", "review", "check", "check"]);
  assert.equal(ready.timeline.filter(e => e.kind === "verify").length, 1);
  assert.equal(ready.rounds, 1);
  assert.equal(ready.maxRounds, 1);
});

test("answers wait for card publication, reject concurrent submissions and cannot restart a cancelled thread", async t => {
  const root = temp(t);
  const store = new RemioStore(path.join(root, "state.json"));
  const bridge = new NativeDecisionBridge({ store, client: null });
  const publishing = Promise.withResolvers<void>();
  const publish = Promise.withResolvers<void>();
  t.mock.method(bridge, "publishHumanBlockCard", async (thread: { id: string }) => {
    publishing.resolve();
    await publish.promise;
    store.updateThread(thread.id, { pendingCardId: 48 });
    return 48;
  });
  const resolving = Promise.withResolvers<void>();
  const resolve = Promise.withResolvers<void>();
  t.mock.method(bridge, "resolveThreadCard", async (thread: { pendingCardId: number | null }, reason: string) => {
    if (reason.includes("答复")) {
      assert.equal(thread.pendingCardId, 48);
      resolving.resolve();
      await resolve.promise;
    }
  });
  let runs = 0;
  const orchestrator = new RemioOrchestrator({ store, decisionBridge: bridge, runner: {
    async runStage() { runs++; return { outputText: sample847AskReply }; },
    async cleanupThread() {},
  } });
  const { id } = await orchestrator.createThread({ projectPath: root, workspaceMode: "local", prompt: "ask" });
  await publishing.promise;
  const first = orchestrator.answerHumanBlock(id, { choice: 0 });
  await assert.rejects(orchestrator.answerHumanBlock(id, { choice: 1 }), /正在处理/);
  publish.resolve();
  await resolving.promise;
  await orchestrator.cancelThread(id);
  resolve.resolve();
  await assert.rejects(first, /线程状态/);
  const cancelled = await orchestrator.waitForIdle(id);
  assert.equal(cancelled.status, "failed");
  assert.equal(cancelled.pendingCardId, null);
  assert.equal(runs, 1);
  assert.equal(cancelled.timeline.filter(e => e.actor === "human").length, 0);
});

test("runner distinguishes failed denials, queued retries and cancellation, adopting only the current run's ask", async t => {
  const root = temp(t);
  const client = new AutoloopClient({ url: "http://127.0.0.1", ownerKey: "mock", sourceKey: "mock", sourceName: "local" });
  const runner = new AutoloopStageRunner({ client, pollIntervalMs: 1 });
  const run = { stage: "plan" as const, agent: "gemini-neon" as const, round: 1, eventId: 18, ruleName: "remio:t:plan",
    startedAt: new Date().toISOString(), outputFilePath: path.join(root, "out.json") };
  const card = { state: "open", kind: "ask", rule: run.ruleName, createdAt: run.startedAt, title: "hello", text: "question" };
  const cards = [
    { ...card, id: "7", run_id: "88", options: '["go"]' },
    { ...card, id: 8, run: "89" }, { ...card, id: 9, runId: 89 },
    { ...card, id: 10, createdAt: "invalid" }, { ...card, id: 11, createdAt: new Date(Date.parse(run.startedAt) - 1).toISOString() },
    { ...card, id: 12, rule: run.ruleName + "-other" }, { ...card, id: 13, state: "closed" }, { ...card, id: 14 },
  ];
  t.mock.method(client, "getState", async () => ({ seq: 1, cards }));
  t.mock.method(client, "streamFacts", async function* () {});
  const cancel = t.mock.method(client, "cancelRun", async () => ({ ok: true }));
  let state = "failed";
  let error = "agy 无头模式权限被拒：read_file";
  let attempts = 1;
  t.mock.method(client, "getEventOutcome", async () => ({ runs: [{ run: 88, state, error, attempts: attempts++ }] }));
  assert.match((await runner.attachStage(run)).askRequest!.text, /read_file/);
  assert.equal(cancel.mock.callCount(), 0);
  state = "cancelled";
  await assert.rejects(runner.attachStage(run), /read_file/);
  state = "queued";
  attempts = 0;
  assert.ok((await runner.attachStage(run)).askRequest);
  assert.equal(attempts, 2);
  assert.equal(cancel.mock.callCount(), 1);
  error = "permission denied writing a file";
  state = "failed";
  await assert.rejects(runner.attachStage(run), /permission denied/);
  state = "done";
  const adopted = await runner.attachStage(run);
  assert.equal(adopted.askRequest?.hubCardId, 7);
  assert.deepEqual(adopted.askRequest?.options, ["go"]);
  cards.shift();
  assert.equal((await runner.attachStage(run)).askRequest?.hubCardId, 14);
  cards.pop();
  assert.equal((await runner.attachStage(run)).askRequest, undefined);
});

test("the request handler rejects over-limit grants before create, answer or resume, without clearing the original decision", async t => {
  const root = temp(t);
  const refs = Array.from({ length: 11 }, (_, i) => path.join(root, "资料 " + i));
  refs.forEach(dir => mkdirSync(dir));
  const store = new RemioStore(path.join(root, "state.json"));
  const calls: StageRunRequest[] = [];
  const orchestrator = new RemioOrchestrator({ store, runner: {
    async runStage(req) {
      calls.push(req);
      if (calls.length === 1) throw new Error("retry");
      if (calls.length === 2) return { outputText: sample847AskReply };
      return { outputText: JSON.stringify(baseMandate) };
    }, async cleanupThread() {},
  } });
  const server = createRemioServer({ store, orchestrator });
  t.after(() => { server.close(); });
  function post(url: string, body: object) {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), {
      method: "POST", headers: { host: "127.0.0.1" }, url: "/api/threads" + url,
    });
    return new Promise<number>(resolve => {
      server.emit("request", req, { writeHead(code: number) { resolve(code); }, end() {} });
    });
  }
  const input = { projectPath: root, workspaceMode: "local", prompt: "ask" };
  assert.equal(await post("", { ...input, referenceDirs: refs }), 400);
  assert.equal(await post("", { ...input, referenceDirs: ["."] }), 400);
  assert.equal(await post("", { ...input, referenceDirs: [refs[0]] }), 201);
  const id = calls[0].threadId;
  assert.equal((await orchestrator.waitForIdle(id)).status, "failed");
  assert.equal(await post("/" + id + "/resume", { referenceDirs: refs }), 400);
  assert.equal(await post("/" + id + "/resume", { referenceDirs: [refs[1]] }), 200);
  const blocked = await orchestrator.waitForIdle(id);
  assert.equal(blocked.status, "blocked_on_human");
  assert.equal(await post("/" + id + "/answer", { referenceDirs: refs }), 400);
  assert.deepEqual(store.getThread(id), blocked);
  const extras = [...Array(12).fill(refs[1]), ...refs.slice(2, 10)];
  assert.equal(await post("/" + id + "/answer", { referenceDirs: extras }), 200);
  const ready = await orchestrator.waitForIdle(id);
  assert.equal(ready.status, "awaiting_approval");
  assert.deepEqual(ready.referenceDirs, refs.slice(0, 10));
  assert.deepEqual(calls.at(-1)?.referenceDirs, refs.slice(0, 10));
});

test("reattach parks every stage including review-check, clears only notices and adopts the open card once", async t => {
  const root = temp(t);
  const store = new RemioStore(path.join(root, "state.json"));
  const client = new AutoloopClient({ url: "http://127.0.0.1", ownerKey: "mock", sourceKey: "mock", sourceName: "local" });
  const bridge = new NativeDecisionBridge({ store, client });
  let rule = "";
  t.mock.method(client, "getState", async () => ({ cards: [
    { state: "open", id: 30, kind: "ask", rule }, { state: "open", id: 31, kind: "notice", rule },
  ] }));
  const closed: number[] = [];
  t.mock.method(client, "resolveCard", async (id: number) => { closed.push(id); return { changed: true }; });
  t.mock.method(bridge, "publishApprovalCard", async () => null);
  const publish = t.mock.method(bridge, "publishHumanBlockCard", async () => null);
  const orchestrator = new RemioOrchestrator({ store, decisionBridge: bridge, runner: {
    async runStage() { return { outputText: JSON.stringify(baseMandate) }; },
    async attachStage() { return { outputText: "", askRequest: { hubCardId: 30, title: "title", text: "?", options: [] } }; },
    async cleanupThread() {},
  } });
  const { id } = await orchestrator.createThread({ projectPath: root, workspaceMode: "local", prompt: "attach" });
  const base = await orchestrator.waitForIdle(id);
  for (const [name, status] of [["plan", "planning"], ["carbon_scan", "planning"], ["execute", "executing"],
    ["supervise", "supervising"], ["review", "reviewing"], ["review-check", "reviewing"]] as const) {
    const stage = name === "review-check" ? "review" : name;
    rule = "remio:" + id + ":" + stage;
    store.saveThread({ ...base, status, rounds: 1, activeStageRun: {
      stage, ruleName: rule, round: 1, agent: "codex-sol", eventId: 42,
      outputFilePath: path.join(root, name + "-round-1.json"), startedAt: new Date().toISOString(),
    } });
    closed.length = 0;
    orchestrator.recoverOnStartup();
    const parked = await orchestrator.waitForIdle(id);
    assert.equal(parked.status, "blocked_on_human", parked.error ?? name);
    assert.equal(parked.activeStageRun, null);
    assert.equal(parked.pendingDecision?.resumeStage, status);
    assert.equal(parked.pendingCardId, 30);
    assert.equal(JSON.parse(parked.timeline.at(-1)!.detail!).sourceStage, name);
    assert.deepEqual(closed, [31]);
  }
  assert.equal(publish.mock.callCount(), 0);
});

test("a delayed answer never clears a newer question on the same thread", async t => {
  const root = temp(t);
  const store = new RemioStore(path.join(root, "state.json"));
  const bridge = new NativeDecisionBridge({ store, client: null });
  const orchestrator = new RemioOrchestrator({ store, decisionBridge: bridge, runner: {
    async runStage() { return { outputText: "", askRequest: { hubCardId: 51, title: "first", text: "?", options: [] } }; },
    async cleanupThread() {},
  } });
  const { id } = await orchestrator.createThread({ projectPath: root, workspaceMode: "local", prompt: "ask" });
  const waiting = await orchestrator.waitForIdle(id);
  t.mock.method(bridge, "resolveThreadCard", async () => {
    store.updateThread(id, { pendingCardId: 52, pendingDecision: { ...waiting.pendingDecision!, cardId: 52 } });
  });
  await assert.rejects(orchestrator.answerHumanBlock(id, { text: "old response" }), /线程状态/);
  const current = await orchestrator.waitForIdle(id);
  assert.equal(current.status, "blocked_on_human");
  assert.equal(current.pendingDecision?.cardId, 52);
  assert.equal(current.pendingCardId, 52);
  assert.equal(current.timeline.filter(event => event.actor === "human").length, 0);
});

test("dispatch persists distinct reference tags into real rule files and the standalone adapter mounts the same set", async t => {
  const root = temp(t);
  const refs = Array.from({ length: 10 }, (_, i) => path.join(root, "中文 资料 " + i));
  refs.forEach(dir => mkdirSync(dir));
  const rulesPath = path.join(root, "rules.json");
  writeFileSync(rulesPath, JSON.stringify({ agents: { "gemini-neon": {} }, rules: [] }));
  const client = new AutoloopClient({ url: "http://127.0.0.1", sourceKey: "test", sourceName: "local", ownerKey: "test" });
  t.mock.method(client, "emitEvent", async () => ({ event: 1 }));
  t.mock.method(client, "getEventOutcome", async () => ({ runs: [{ run: 1, state: "done", summary: "ok" }] }));
  t.mock.method(client, "getState", async () => ({ cards: [] }));
  t.mock.method(client, "streamFacts", async function* () {});
  const runner = new AutoloopStageRunner({ client, syncOptions: { rulesPath } });
  const req = { stage: "plan" as const, agent: "gemini-neon" as const, threadId: "tag-test", round: 1, prompt: "plan",
    workdir: root, outputFilePath: path.join(root, "out.json"), resume: false };
  await runner.runStage({ ...req, referenceDirs: [refs[0], ...refs] });
  const [rule] = JSON.parse(readFileSync(rulesPath, "utf8")).rules;
  assert.deepEqual(rule.tags, ["remio", req.threadId, ...refs.map(dir => "remio:add-dir:" + dir)]);
  const folder = path.join(root, "worker");
  mkdirSync(folder);
  const contextFile = path.join(folder, "context.json");
  writeFileSync(contextFile, JSON.stringify({ tags: rule.tags }));
  const { default: agy } = await import("../../../plugins/agy/agent.ts");
  const argv = agy.command({ program: "agy", prompt: req.prompt, cwd: root, folder, contextFile,
    session: "test", resume: null, access: "read" });
  assert.deepEqual(argv.filter((_, i) => argv[i - 1] === "--add-dir"), [root, folder, ...refs]);
  await assert.rejects(runner.runStage({ ...req, referenceDirs: ["."] }), /绝对路径/);
  assert.deepEqual(JSON.parse(readFileSync(rulesPath, "utf8")).rules, [rule]);
});
