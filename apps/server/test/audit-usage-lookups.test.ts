import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { AutoloopClient } from "../src/autoloop-client.ts";
import { RemioStore } from "../src/store.ts";
import { buildUsageAnalyticsFromSnapshots, collectUsageAnalytics } from "../src/usage-analytics.ts";

const at = "2026-12-01T02:00:00Z";

function run(id: number, rule: string, agent = "codex-astra") {
  return { id, rule, agent, finishedAt: at, usage: { input: 8, cached: 2, output: 2, cost: agent === "gemini-neon" ? 2 : 1 } };
}

function fixture(t: TestContext, name: string) {
  const dir = mkdtempSync(path.join(tmpdir(), "remio-usage-lookups-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "state.json");
  writeFileSync(file, JSON.stringify({
    projects: [{ id: "project", name }],
    threads: ["alpha", "beta"].map(id => ({ id, title: id, projectId: "project", nightShiftId: "shift-123" })),
    nightShifts: [{ id: "shift-123", title: "晚班", projectId: "project", updatedAt: at }],
  }));
  const store = new RemioStore(file);
  const threads = t.mock.method(store, "getThread");
  const projects = t.mock.method(store, "getProject");
  const shifts = t.mock.method(store, "getNightShift");
  const lists = t.mock.method(store, "listNightShifts");
  const runs = Array.from({ length: 1000 }, (_, id) => {
    const agent = id % 2 === 0 ? "gemini-neon" : "codex-astra";
    return run(id, "remio:alpha:" + agent, agent);
  });
  const snapshot = { seq: 1, cards: [], agents: [], now: at, timezone: "UTC", runs };
  return { store, snapshot, rulesPath: path.join(dir, "rules.json"), threads, projects, shifts, lists };
}

test("a report shares task lookups across agents and windows and refreshes attribution on the next request", t => {
  for (const mixed of [false, true]) {
    const name = mixed ? "新项目名" : "原项目名";
    const { store, snapshot, rulesPath, threads, projects, shifts, lists } = fixture(t, name);
    if (mixed) {
      const extraRules = ["remio:beta:a", "remio:beta:b", "remio:beta:c", "remio:ns-shift:a",
        "remio:ns-shift-1:b", "remio:deleted:a", "remio:deleted:b", " normal "];
      for (const rule of extraRules) snapshot.runs.push(run(snapshot.runs.length, rule));
    }

    const start = performance.now();
    const { windows } = buildUsageAnalyticsFromSnapshots([snapshot], { store, rulesPath });
    t.diagnostic(`${snapshot.runs.length} runs in ${Math.round(performance.now() - start)} ms`);
    assert.deepEqual(threads.mock.calls.map(c => c.arguments[0]), mixed ? ["alpha", "beta", "deleted"] : ["alpha"]);
    assert.deepEqual(projects.mock.calls.map(c => c.arguments[0]), ["project"]);
    assert.deepEqual(shifts.mock.calls.map(c => c.arguments[0]), ["shift-123"]);
    assert.equal(lists.mock.callCount(), mixed ? 1 : 0);

    assert.deepEqual(windows.today, windows.all);
    assert.deepEqual(windows.week, windows.all);
    const { summary, byProvider, byAgent, topTasks } = windows.all;
    const extra = mixed ? 8 : 0;
    assert.equal(summary.runs, 1000 + extra);
    assert.equal(summary.apiCostUsd, 1500 + extra);
    assert.equal(summary.totalTokens, 11000 + 10 * extra);
    assert.deepEqual(byProvider.map(p => [p.provider, p.apiCostUsd, p.totalTokens]), [
      ["google", 1000, 6000], ["openai", 500 + extra, 5000 + 10 * extra],
    ]);
    assert.deepEqual(byAgent.map(a => [a.agentId, a.apiCostUsd, a.totalTokens]), [
      ["gemini-neon", 1000, 6000], ["codex-astra", 500 + extra, 5000 + 10 * extra],
    ]);
    const additionalTasks = mixed ? [
      ["thread:beta", "beta", name + " / 晚班", "beta", 3, 3, 30],
      ["ns:shift-123", "过夜拆解：晚班", name, null, 2, 2, 20],
      ["remio:deleted", "历史任务 deleted", "已清理记录", null, 2, 2, 20],
      ["rule:normal", "normal", "中台规则", null, 1, 1, 10],
    ] : [];
    assert.deepEqual(topTasks.map(row => [row.key, row.title, row.subtitle, row.threadId, row.runs, row.apiCostUsd, row.totalTokens]), [
      ["thread:alpha", "alpha", name + " / 晚班", "alpha", 1000, 1500, 11000], ...additionalTasks,
    ]);
  }
});

test("default collection stops at ten pages and counts overlapping run IDs once without a store", async t => {
  const client = new AutoloopClient({ url: "http://127.0.0.1", ownerKey: "owner", sourceKey: "source", sourceName: "local" });
  const pages = t.mock.method(client, "getState", async (before = 0) => ({
    seq: 1, cards: [], agents: [], now: at, timezone: "UTC", hasMore: true, nextBefore: before + 1,
    runs: [run(before, "remio:alpha:a"), run(before + 1, "remio:alpha:a")],
  }));
  const report = await collectUsageAnalytics(client, { rulesPath: "" });
  assert.deepEqual(pages.mock.calls.map(c => c.arguments[0]), [undefined, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.equal(report.truncatedHistory, true);
  assert.equal(report.totalRunsAnalyzed, 11);
  assert.deepEqual(report.windows.all.topTasks, [{
    key: "rule:remio:alpha:a", title: "remio:alpha:a", subtitle: "中台规则", threadId: null,
    runs: 11, totalTokens: 110, apiCostUsd: 11, costShare: 1,
  }]);
});
