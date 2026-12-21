import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { AutoloopClient } from "../src/autoloop-client.ts";
import { RemioOrchestrator } from "../src/orchestrator.ts";
import { createRemioServer } from "../src/server.ts";
import { RemioStore } from "../src/store.ts";
import { buildUsageAnalyticsFromSnapshots, collectUsageAnalytics, resolveModelPricing } from "../src/usage-analytics.ts";

function temp(t: TestContext) {
  const dir = mkdtempSync(path.join(tmpdir(), "remio-usage-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("usage analytics prices subscription runs at API rates, distinguishes agy vs codex cached input, and buckets today/week/all", t => {
  const dir = temp(t);
  const rulesPath = path.join(dir, "rules.json");
  writeFileSync(rulesPath, JSON.stringify({
    agents: {
      "gemini-neon": { name: "Neon", use: "agy", model: "gemini-4-neon-xhigh" },
      "codex-astra": { name: "Astra", use: "codex", model: "gpt-6.2-astra" },
      "claude-opus": { name: "Opus", use: "claude", model: "claude-opus-5-5[1M]" },
    },
    rules: [],
  }));

  const store = new RemioStore(path.join(dir, "state.json"));
  const project = store.upsertProject({
    id: "proj-1",
    name: "Remio",
    path: dir,
    isGitRepo: true,
    defaultBranch: "main",
    createdAt: "2026-11-29T00:00:00Z",
    lastUsedAt: "2026-12-01T00:00:00Z",
  });
  store.saveThread({
    id: "thread-abc",
    projectId: project.id,
    title: "核心状态机重构",
    prompt: "重构",
    workspaceMode: "worktree",
    executionMode: "auto",
    modelPreference: "auto",
    status: "merged",
    workdir: dir,
    branchName: "remio/abc",
    baseBranch: "main",
    activeAgent: "codex-astra",
    autoloopRuleName: null,
    pendingCardId: null,
    mandate: null,
    carbonNotes: null,
    rounds: 1,
    maxRounds: 6,
    lastSnapshot: null,
    lastReview: null,
    proofArtifacts: [],
    timeline: [],
    createdAt: "2026-11-30T16:00:00Z",
    updatedAt: "2026-11-30T18:00:00Z",
    error: null,
  });

  // Asia/Shanghai is UTC+8. nowMs = 2026-12-01 10:00:00+08:00 (02:00:00Z).
  const nowMs = Date.parse("2026-12-01T02:00:00Z");
  const report = buildUsageAnalyticsFromSnapshots([
    {
      seq: 10,
      timezone: "Asia/Shanghai",
      now: "2026-12-01T02:00:00Z",
      cards: [],
      agents: [
        { id: "gemini-neon", online: true, use: "agy" },
        { id: "codex-astra", online: true, use: "codex" },
        { id: "claude-opus", online: true, use: "claude" },
      ],
      runs: [
        // Today (2026-12-01 09:00+08): Gemini Neon (agy -> uncached=100k, cached=500k, output=20k)
        // Cost = 0.1*3 + 0.5*0.15 + 0.02*15 = 0.3 + 0.075 + 0.3 = $0.675
        {
          id: 3,
          rule: "remio:thread-abc:gemini-neon",
          agent: "gemini-neon",
          finishedAt: "2026-12-01T01:00:00Z",
          usage: { input: 100_000, cached: 500_000, output: 20_000 },
        },
        // Today (2026-12-01 08:30+08): Codex Astra (codex -> total input=1M, cached=900k => uncached=100k, output=10k)
        // Cost = 0.1*8 + 0.9*0.4 + 0.01*40 = 0.8 + 0.36 + 0.4 = $1.56
        {
          id: 2,
          rule: "remio:thread-abc:codex-astra",
          agent: "codex-astra",
          finishedAt: "2026-12-01T00:30:00Z",
          usage: { input: 1_000_000, cached: 900_000, output: 10_000 },
        },
        // 3 days ago (2026-11-28 20:00+08): Claude Opus with direct reported cost $2.50
        {
          id: 1,
          rule: "remio:other-thread:claude-opus",
          agent: "claude-opus",
          finishedAt: "2026-11-28T12:00:00Z",
          usage: { input: 500_000, cached: 400_000, output: 15_000, cost: 2.5 },
        },
        // 12 days ago (outside 7-day window, inside all): Codex Astra
        {
          id: 0,
          rule: "legacy-rule",
          agent: "codex-astra",
          finishedAt: "2026-11-18T12:00:00Z",
          usage: { input: 200_000, cached: 100_000, output: 5_000 },
        },
      ],
    },
  ], { store, rulesPath, nowMs });

  assert.equal(report.connected, true);
  assert.equal(report.totalRunsAnalyzed, 4);

  // Today: Neon ($0.675) + Astra ($1.56) = $2.235 — NEVER zeroed out for subscriptions!
  assert.equal(report.windows.today.summary.runs, 2);
  assert.equal(report.windows.today.summary.apiCostUsd, 2.235);
  assert.equal(report.windows.today.summary.subscriptionApiValueUsd, 2.235);
  assert.equal(report.windows.today.summary.directApiCostUsd, 0);
  // agy: 100k+500k+20k = 620k; codex: 100k+900k+10k = 1,010k => total 1,630k
  assert.equal(report.windows.today.summary.totalTokens, 1_630_000);
  assert.equal(report.windows.today.topTasks[0]?.title, "核心状态机重构");
  assert.equal(report.windows.today.topTasks[0]?.threadId, "thread-abc");

  // Week: Today ($2.235) + Claude 3 days ago ($2.50) = $4.735
  assert.equal(report.windows.week.summary.runs, 3);
  assert.equal(report.windows.week.summary.apiCostUsd, 4.735);
  assert.equal(report.windows.week.summary.directApiCostUsd, 2.5);
  assert.equal(report.windows.week.summary.subscriptionApiValueUsd, 2.235);
  assert.equal(report.windows.week.byProvider.length, 3);
  assert.equal(report.daily.length, 7);

  // All includes the 12-day-old run too (0.1*8 + 0.1*0.4 + 0.005*40 = $1.04) => $5.775
  assert.equal(report.windows.all.summary.runs, 4);
  assert.equal(report.windows.all.summary.apiCostUsd, 5.775);
});

test("collectUsageAnalytics paginates autoloop state and serves GET /api/usage", async t => {
  const dir = temp(t);
  const rulesPath = path.join(dir, "rules.json");
  writeFileSync(rulesPath, JSON.stringify({
    agents: { "gemini-neon": { name: "Neon", use: "agy", model: "gemini-4-neon-xhigh" } },
    rules: [],
  }));

  let pageCalls = 0;
  const hub = createServer((req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/v1/state") {
      pageCalls++;
      res.end(JSON.stringify({
        seq: 2,
        timezone: "Asia/Shanghai",
        now: "2026-12-01T02:00:00Z",
        hasMore: true,
        nextBefore: 10,
        cards: [],
        agents: [{ id: "gemini-neon", online: true, use: "agy" }],
        runs: [{ id: 10, agent: "gemini-neon", rule: "r1", finishedAt: "2026-12-01T01:00:00Z", usage: { input: 50_000, cached: 100_000, output: 10_000 } }],
      }));
      return;
    }
    if (req.url === "/v1/state?before=10") {
      pageCalls++;
      res.end(JSON.stringify({
        seq: 2,
        timezone: "Asia/Shanghai",
        now: "2026-12-01T02:00:00Z",
        hasMore: false,
        cards: [],
        agents: [{ id: "gemini-neon", online: true, use: "agy" }],
        runs: [{ id: 9, agent: "gemini-neon", rule: "r2", finishedAt: "2026-11-30T10:00:00Z", usage: { input: 50_000, cached: 100_000, output: 10_000 } }],
      }));
      return;
    }
    res.writeHead(404).end();
  });
  hub.listen(0, "127.0.0.1");
  await once(hub, "listening");
  t.after(() => { hub.closeAllConnections(); hub.close(); });

  const client = new AutoloopClient({
    url: "http://127.0.0.1:" + (hub.address() as AddressInfo).port,
    ownerKey: "owner",
    sourceKey: "source",
    sourceName: "local",
  });
  const direct = await collectUsageAnalytics(client, { rulesPath });
  assert.equal(pageCalls, 2);
  assert.equal(direct.totalRunsAnalyzed, 2);
  assert.ok(direct.windows.all.summary.apiCostUsd > 0);

  const store = new RemioStore(path.join(dir, "state.json"));
  const orchestrator = new RemioOrchestrator({
    store,
    runner: { async runStage() { return { outputText: "" }; }, async cleanupThread() {} },
  });
  const server = createRemioServer({ store, orchestrator, autoloopClient: client, rulesPath });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });

  const res = await fetch("http://127.0.0.1:" + (server.address() as AddressInfo).port + "/api/usage");
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.connected, true);
  assert.equal(body.totalRunsAnalyzed, 2);
});

test("resolveModelPricing maps gpt-6.3-astra, legacy gpt-6.2-astra, and provider fallbacks cleanly", () => {
  assert.equal(resolveModelPricing("codex-astra", "gpt-6.3-astra", "codex").modelKey, "gpt-6.3-astra");
  assert.equal(resolveModelPricing("codex-astra", undefined, "codex").modelKey, "gpt-6.3-astra");
  assert.equal(resolveModelPricing("codex-astra-max", "gpt-6.3-astra", "codex").modelKey, "gpt-6.3-astra");
  assert.equal(resolveModelPricing("codex-astra-max", undefined, "codex").modelKey, "gpt-6.3-astra");
  assert.equal(resolveModelPricing("codex-astra", "gpt-6.2-astra", "codex").modelKey, "gpt-6.2-astra");
  assert.equal(resolveModelPricing("codex-sol", "gpt-6.2-sol", "codex").modelKey, "gpt-6.2-sol");
  assert.equal(resolveModelPricing("custom-gemini", undefined, "agy").modelKey, "gemini-4-neon");
  assert.equal(resolveModelPricing("custom-codex", undefined, "codex").modelKey, "gpt-6.3-astra");
  assert.equal(resolveModelPricing("custom-claude", undefined, "claude").modelKey, "claude-opus-5-5");
});
