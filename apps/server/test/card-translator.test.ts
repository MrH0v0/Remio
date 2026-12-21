import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { CardTranslator } from "../src/card-translator.ts";
import { RemioOrchestrator } from "../src/orchestrator.ts";
import { createRemioServer } from "../src/server.ts";
import { RemioStore } from "../src/store.ts";

test("CardTranslator invokes Neon Medium once per unique card, redacts secrets, persists cache, and serves HTTP explain route", async t => {
  const dir = mkdtempSync(path.join(tmpdir(), "remio-card-tr-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cachePath = path.join(dir, "card-translations.json");

  let calls = 0;
  let seenPrompt = "";
  let seenModel = "";
  const invoke = async (prompt: string, model: string) => {
    calls++;
    seenPrompt = prompt;
    seenModel = model;
    await new Promise(resolve => setTimeout(resolve, 20));
    return '```json\n{"plainSummary":"上游返回未知协议错误，模型未完成本轮响应。","actionHint":"先确认代理稳定，再点下方已处理重试。"}\n```';
  };

  const translator = new CardTranslator({ cachePath, invoke });
  const input = {
    cardId: 4,
    title: "Night Shift 前端",
    stageLabel: "Claude Opus 5.5",
    text: "Unhandled upstream error with Bearer sk-secret-1234567890",
  };

  // Concurrent requests for the same card coalesce into a single Neon Medium invocation.
  const [first, second] = await Promise.all([translator.explain(input), translator.explain(input)]);
  assert.equal(calls, 1);
  assert.equal(seenModel, "gemini-4-neon-medium");
  assert.doesNotMatch(seenPrompt, /sk-secret-1234567890/);
  assert.match(seenPrompt, /\[REDACTED\]/);
  assert.equal(first.plainSummary, "上游返回未知协议错误，模型未完成本轮响应。");
  assert.equal(second.plainSummary, first.plainSummary);

  // Fresh translator instance loads disk cache without calling Neon again.
  const reloaded = new CardTranslator({ cachePath, invoke });
  const cached = await reloaded.explain(input);
  assert.equal(calls, 1);
  assert.equal(cached.cached, true);
  assert.equal(cached.model, "gemini-4-neon-medium");

  // Verify HTTP endpoint.
  const store = new RemioStore(path.join(dir, "state.json"));
  const orchestrator = new RemioOrchestrator({ store, runner: { async runStage() { throw new Error("unused"); }, async cleanupThread() {} } });
  const server = createRemioServer({ store, orchestrator, cardTranslator: reloaded });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;

  const res = await fetch(base + "/api/autoloop/cards/4/explain", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ title: input.title, text: input.text, stageLabel: input.stageLabel }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.explanation.cached, true);
  assert.equal(body.explanation.model, "gemini-4-neon-medium");
  assert.equal(calls, 1);
});

test("CardTranslator translates decision options with recommendation and serves /api/threads/:id/explain-decision", async t => {
  const dir = mkdtempSync(path.join(tmpdir(), "remio-decision-tr-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cachePath = path.join(dir, "card-translations.json");

  let calls = 0;
  let lastPrompt = "";
  const invoke = async (prompt: string) => {
    calls++;
    lastPrompt = prompt;
    if (prompt.includes("强制兜底测试")) {
      return "非 JSON 纯文本回复";
    }
    return JSON.stringify({
      plainSummary: "这一步要把画布拖拽改成更稳的坐标换算，不会破坏旧工作区。",
      actionHint: "直接批准开干即可，验收命令已经配齐。",
      plainOptions: ["立即按计划改动并跑测试（推荐\u00b7稳妥）", "先不改代码，补充意见让 Neon 重写计划"],
      recommendedOption: 0,
      recommendedReason: "改动范围清晰且已自带自动化测试，直接批准最省时间。",
    });
  };

  const translator = new CardTranslator({ cachePath, invoke });
  const explained = await translator.explain({
    cardId: 9,
    title: "策略选择",
    text: "是否启用新解析器？",
    options: ["启用新解析器", "保持旧解析器"],
    decisionKind: "ask",
  });
  assert.equal(calls, 1);
  assert.match(lastPrompt, /plainOptions/);
  assert.equal(explained.recommendedOption, 0);
  assert.deepEqual(explained.plainOptions, ["立即按计划改动并跑测试（推荐 / 稳妥）", "先不改代码，补充意见让 Neon 重写计划"]);
  assert.equal(explained.recommendedReason, "改动范围清晰且已自带自动化测试，直接批准最省时间。");

  // Reloading from disk preserves options and recommendation fields.
  const reloaded = new CardTranslator({ cachePath, invoke });
  const cached = await reloaded.explain({
    cardId: 9,
    title: "策略选择",
    text: "是否启用新解析器？",
    options: ["启用新解析器", "保持旧解析器"],
    decisionKind: "ask",
  });
  assert.equal(calls, 1);
  assert.equal(cached.cached, true);
  assert.equal(cached.recommendedOption, 0);
  assert.deepEqual(cached.plainOptions, explained.plainOptions);

  // Explicit （推荐） fallback works even when model output is plain text.
  const fallback = await reloaded.explain({
    cardId: 10,
    text: "强制兜底测试",
    options: ["重跑测试", "保留现有改动（推荐）"],
    decisionKind: "ask",
  });
  assert.equal(fallback.recommendedOption, 1);

  const store = new RemioStore(path.join(dir, "state.json"));
  const orchestrator = new RemioOrchestrator({ store, runner: { async runStage() { throw new Error("unused"); }, async cleanupThread() {} } });
  const baseThread = {
    projectId: "p1", title: "画布直操", prompt: "补全画布直操", workspaceMode: "worktree" as const,
    executionMode: "approve-plan" as const, modelPreference: "auto" as const, workdir: dir,
    branchName: "remio/t", baseBranch: "main", activeAgent: "codex-astra" as const,
    autoloopRuleName: null, pendingCardId: null, carbonNotes: null, rounds: 1, maxRounds: 6,
    lastSnapshot: null, lastReview: null, proofArtifacts: [], createdAt: "", updatedAt: "", error: null,
  };
  store.saveThread({
    ...baseThread,
    id: "t-approval",
    status: "awaiting_approval",
    mandate: {
      summary: "实现画布直操与浮条",
      goals: ["支持单击选中与拖拽"],
      targetFiles: ["frontend/src/Canvas.tsx"],
      workerAgent: "codex-astra",
      nonGoals: ["不改后端接口"],
      doneChecks: ["单元测试通过"],
      verifyCommand: "npm test",
    },
    timeline: [],
  });
  store.saveThread({
    ...baseThread,
    id: "t-human",
    status: "blocked_on_human",
    mandate: null,
    timeline: [{
      id: "e1", at: "", stage: "blocked_on_human", kind: "human_card", actor: "remio",
      title: "需要拍板", summary: "缺少字体",
      detail: JSON.stringify({ title: "字体缺失", text: "是否回退开源字体？", options: ["回退开源字体", "手动提供字体"] }),
    }],
  });
  store.saveThread({ ...baseThread, id: "t-running", status: "executing", mandate: null, timeline: [] });

  const server = createRemioServer({ store, orchestrator, cardTranslator: reloaded });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;

  const approvalRes = await fetch(base + "/api/threads/t-approval/explain-decision", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(approvalRes.status, 200);
  const approvalBody = await approvalRes.json();
  assert.equal(approvalBody.explanation.recommendedOption, 0);
  assert.equal(approvalBody.explanation.plainOptions.length, 2);

  const humanRes = await fetch(base + "/api/threads/t-human/explain-decision", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(humanRes.status, 200);
  const humanBody = await humanRes.json();
  assert.equal(humanBody.explanation.recommendedOption, 0);

  const runningRes = await fetch(base + "/api/threads/t-running/explain-decision", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(runningRes.status, 400);

  const badCardExplain = await fetch(base + "/api/autoloop/cards/9/explain", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text: "hello", options: [123] }),
  });
  assert.equal(badCardExplain.status, 400);
});
