import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { NightShiftTranslator } from "../src/nightshift-translator.ts";
import type { NightShiftRecord } from "../src/types.ts";

function cacheFile(t: TestContext) {
  const dir = mkdtempSync(path.join(tmpdir(), "remio-item-context-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, "nightshift-item-translations.json");
}

function shift(id: string, title: string, goal: string): NightShiftRecord {
  return {
    id, title, goal, projectId: "project", baseBranch: "main", integrationBranch: id, integrationWorkdir: "",
    autoStart: false, modelPreference: "auto", maxItems: 10, maxHours: 1, deadlineAt: null,
    maxConsecutiveFailures: 1, consecutiveFailures: 0, status: "planning", pauseReason: null,
    currentItemIndex: null, reportPath: null, morningSummary: null, createdAt: "", updatedAt: "",
    startedAt: null, finishedAt: null, error: null,
    items: [{
      id: id + "-item", title: "任务", prompt: "相同的执行说明", modelPreference: "auto", status: "pending",
      threadId: null, commitHash: null, summary: null, error: null, startedAt: null, finishedAt: null,
    }],
  };
}

function inputFor(batch: NightShiftRecord) {
  return { shiftTitle: batch.title, shiftGoal: batch.goal, itemTitle: batch.items[0].title, itemPrompt: batch.items[0].prompt };
}

test("explanations isolate batch title, goal and model while coalescing identical work", async t => {
  const cachePath = cacheFile(t);
  const batches = [shift("A", "第一批", "修复登录"), shift("B", "第二批", "修复登录"), shift("C", "第一批", "修复导出")];
  const { itemTitle, itemPrompt } = inputFor(batches[0]);
  const legacyKey = createHash("sha256").update(itemTitle + "\n" + itemPrompt).digest("hex").slice(0, 20);
  writeFileSync(cachePath, JSON.stringify({ [legacyKey]: { oneLiner: "旧译文" } }));
  let calls = 0;
  const invoke = async (prompt: string, model: string) => {
    calls++;
    const title = /所属过夜批次：([^\n]+)/.exec(prompt)?.[1];
    const goal = /过夜总目标参考：\n([^\n]+)/.exec(prompt)?.[1];
    return JSON.stringify({ oneLiner: [title, goal, model].join("/") });
  };
  const translator = new NightShiftTranslator({ cachePath, invoke, model: "one" });
  const outputs = await Promise.all([...batches, batches[0]].map(batch => translator.explainItem(inputFor(batch))));
  assert.equal(calls, 3);
  assert.deepEqual(outputs[0], outputs[3]);
  for (const [i, batch] of batches.entries()) {
    assert.equal(outputs[i].oneLiner, [batch.title, batch.goal, "one"].join("/"));
    assert.equal(outputs[i].cached, false);
    const hit = { ...outputs[i], cached: true };
    assert.deepEqual(translator.getCachedForShift(batch), { [batch.items[0].id]: hit });
    assert.deepEqual(await translator.explainItem(inputFor(batch)), hit);
  }
  const second = new NightShiftTranslator({ cachePath, invoke, model: "two" });
  assert.deepEqual(second.getCachedForShift(batches[0]), {});
  const otherModel = await second.explainItem(inputFor(batches[0]));
  assert.equal(otherModel.oneLiner, "第一批/修复登录/two");
  assert.notEqual(otherModel.promptHash, outputs[0].promptHash);
  assert.equal(calls, 4);
  const restarted = new NightShiftTranslator({ cachePath, invoke, model: "one" });
  assert.deepEqual(await restarted.explainItem(inputFor(batches[0])), { ...outputs[0], cached: true });
  assert.equal(calls, 4);
});

test("hash fields have distinct boundaries and use the displayed redacted batch context", async t => {
  let calls = 0;
  const translator = new NightShiftTranslator({
    cachePath: cacheFile(t),
    invoke: async prompt => {
      calls++;
      assert.ok(prompt.includes("所属过夜批次：token=[REDACTED]"));
      assert.ok(prompt.includes("过夜总目标参考：\n" + "甲".repeat(800) + "\n"));
      return '{"oneLiner":"译文"}';
    },
  });
  const first = shift("A", " token=123456789 ", "  " + "甲".repeat(800) + "原");
  const equivalent = shift("B", "token=987654321", "甲".repeat(800) + "改 ");
  const result = await translator.explainItem(inputFor(first));
  assert.deepEqual(await translator.explainItem(inputFor(equivalent)), { ...result, cached: true });
  assert.equal(translator.getCachedForShift(equivalent)[equivalent.items[0].id].promptHash, result.promptHash);
  assert.equal(calls, 1);
  assert.notEqual(translator.hashItem("a\nb", "c"), translator.hashItem("a", "b\nc"));
  assert.equal(translator.hashItem("a", "b"), translator.hashItem("a", "b", "", ""));
});

test("startup and successive writes retain the newest entries within actual UTF-8 byte and count limits", async t => {
  const cachePath = cacheFile(t);
  const unrelatedPath = path.join(path.dirname(cachePath), "card-translations.json");
  const unrelated = Buffer.from(' { "other": "保留原样" }\r\n');
  writeFileSync(unrelatedPath, unrelated);
  const batches = Array.from({ length: 9 }, (_, i) => shift(String(i), "批次" + i, "目标"));
  const oneLiner = '中文"\\\n'.repeat(45);
  const model = "test-model";
  const keyer = new NightShiftTranslator({ cachePath, model });
  const keys = batches.map(b => keyer.hashItem(b.items[0].title, b.items[0].prompt, b.title, b.goal));
  const content = { oneLiner: oneLiner.trim(), userImpact: ["效果"], acceptancePlain: "完成", model };
  const entry = (year: number) => ({ ...content, createdAt: new Date(Date.UTC(year, 0)).toISOString() });
  const newest = { [keys[0]]: entry(2003), [keys[1]]: entry(2002) };
  const maxCacheBytes = Buffer.byteLength(JSON.stringify(newest));
  const old = { ...newest, [keys[2]]: entry(2001), [keys[3]]: content, [keys[4]]: { ...content, createdAt: "invalid" } };
  writeFileSync(cachePath, JSON.stringify(old, null, 2));
  let calls = 0;
  const options = {
    cachePath, model, maxCacheEntries: 3, maxCacheBytes,
    invoke: async () => { calls++; return JSON.stringify(content); },
  };
  const translator = new NightShiftTranslator(options);
  function checkCache(instance: NightShiftTranslator, expected: number[]) {
    const file = readFileSync(cachePath);
    assert.ok(file.length <= maxCacheBytes);
    const expectedKeys = expected.map(i => keys[i]).sort();
    assert.deepEqual(Object.keys(JSON.parse(file.toString())).sort(), expectedKeys);
    const memory = batches.flatMap(batch => Object.values(instance.getCachedForShift(batch)));
    assert.deepEqual(memory.map(hit => hit.promptHash).sort(), expectedKeys);
  }
  checkCache(translator, [0, 1]);
  for (let i = 5; i < batches.length; i++) {
    assert.equal((await translator.explainItem(inputFor(batches[i]))).cached, false);
    checkCache(translator, [i === 5 ? 0 : i - 1, i]);
  }
  const restarted = new NightShiftTranslator(options);
  assert.equal((await restarted.explainItem(inputFor(batches[8]))).cached, true);
  assert.equal((await restarted.explainItem(inputFor(batches[0]))).cached, false);
  assert.equal(calls, 5);
  checkCache(restarted, [8, 0]);
  assert.deepEqual(readFileSync(unrelatedPath), unrelated);
});

test("entry limit preserves the latest write and forced refresh when timestamps tie", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2025-01-01") });
  const cachePath = cacheFile(t);
  const options = { cachePath, maxCacheEntries: 2, invoke: async () => '{"oneLiner":"ok"}' };
  const translator = new NightShiftTranslator(options);
  const batches = ["A", "B", "C"].map(id => shift(id, id, "goal"));
  for (const i of [0, 1]) await translator.explainItem(inputFor(batches[i]));
  await translator.explainItem({ ...inputFor(batches[0]), force: true });
  await translator.explainItem(inputFor(batches[2]));
  const restarted = new NightShiftTranslator(options);
  assert.deepEqual(restarted.getCachedForShift(batches[1]), {});
  for (const i of [0, 2]) assert.equal((await restarted.explainItem(inputFor(batches[i]))).cached, true);
});

test("startup prunes a large legacy cache within the time budget", t => {
  const cachePath = cacheFile(t);
  const value = { oneLiner: "旧译文", userImpact: [], acceptancePlain: "ok", model: "test" };
  const old = Object.fromEntries(Array.from({ length: 20_000 }, (_, i) => [
    "legacy-" + i, { ...value, createdAt: new Date(i).toISOString() },
  ]));
  writeFileSync(cachePath, JSON.stringify(old));
  const start = performance.now();
  new NightShiftTranslator({ cachePath, maxCacheEntries: 8, maxCacheBytes: 2048 });
  const elapsed = performance.now() - start;
  assert.ok(elapsed < 5000, "large cache startup took " + elapsed + "ms");
  const file = readFileSync(cachePath);
  assert.ok(file.length <= 2048);
  assert.deepEqual(Object.keys(JSON.parse(file.toString())), Object.keys(old).slice(-8));
});
