import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { NightShiftController } from "../src/night-shift.ts";
import { NightShiftTranslator } from "../src/nightshift-translator.ts";
import { RemioOrchestrator } from "../src/orchestrator.ts";
import { createRemioServer } from "../src/server.ts";
import { RemioStore } from "../src/store.ts";
import { git, initProjectDir } from "../src/worktree.ts";

function temp(t: TestContext) {
  const dir = mkdtempSync(path.join(tmpdir(), "remio-ns-tr-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("NightShiftTranslator explains with Neon Medium cache/redaction, rewrites without mutating state, and enforces edit gates over HTTP", async t => {
  const dir = temp(t);
  const projectPath = path.join(dir, "repo");
  initProjectDir(projectPath, true);
  writeFileSync(path.join(projectPath, "README.md"), "base\n");
  git(projectPath, "add", ".");
  git(projectPath, "commit", "-m", "initial");

  const cachePath = path.join(dir, "ns-translations.json");
  let explainCalls = 0;
  let rewriteCalls = 0;
  let seenExplainPrompt = "";
  let seenRewritePrompt = "";

  const translator = new NightShiftTranslator({
    cachePath,
    invoke: async (prompt, model) => {
      assert.equal(model, "gemini-4-neon-medium");
      if (prompt.includes("双向提示词改写助手")) {
        rewriteCalls++;
        seenRewritePrompt = prompt;
        return JSON.stringify({
          title: "补齐登录提示与兼容性",
          prompt: "【目标】保持原有旧接口完全兼容，并把报错提示改成简明中文。\n【验收】npm test 通过。",
          changeSummary: ["明确保留旧接口兼容", "将报错文案改为中文大白话\u00b7清晰提示"],
          plainPreview: "改完后不会破坏老接口，且出错提示会更易懂。",
        });
      }
      explainCalls++;
      seenExplainPrompt = prompt;
      await new Promise(resolve => setTimeout(resolve, 15));
      return JSON.stringify({
        oneLiner: "把验收阶段做成硬门禁\u00b7防止带错合入",
        userImpact: ["测试不过绝不会自动合并", "超时会给出明确原因"],
        acceptancePlain: "所有单元测试跑绿并且代码检查无报错才算做完。",
        caution: "不会修改前端页面。",
      });
    },
  });

  const store = new RemioStore(path.join(dir, "state.json"));
  const runner = { async runStage() { return { outputText: "" }; }, async cleanupThread() {} };
  const orchestrator = new RemioOrchestrator({ store, runner });
  const nightShift = new NightShiftController({ store, orchestrator, runner });
  const shift = await nightShift.createNightShift({
    projectPath,
    title: "夜间体验打磨",
    goal: "把核心流程打磨稳",
    autoStart: false,
    items: [
      { title: "硬门禁改造", prompt: "执行验收集，禁止泄露 sk-secret1234567890" },
    ],
  });
  const item = shift.items[0];

  const server = createRemioServer({ store, orchestrator, nightShift, nightShiftTranslator: translator });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;

  // Before any translation, cached lookup returns empty map at 0 tokens.
  const emptyMap = await fetch(base + "/api/night-shifts/" + shift.id + "/translations").then(r => r.json());
  assert.deepEqual(emptyMap.translations, {});

  // Concurrent explain requests coalesce into a single Neon Medium invocation.
  const [res1, res2] = await Promise.all([
    fetch(base + "/api/night-shifts/" + shift.id + "/items/" + item.id + "/explain", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    }),
    fetch(base + "/api/night-shifts/" + shift.id + "/items/" + item.id + "/explain", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    }),
  ]);
  assert.equal(res1.status, 200);
  assert.equal(res2.status, 200);
  const body1 = await res1.json();
  assert.equal(explainCalls, 1);
  assert.ok(!seenExplainPrompt.includes("sk-secret1234567890"));
  assert.ok(seenExplainPrompt.includes("[REDACTED]"));
  assert.ok(!body1.explanation.oneLiner.includes("\u00b7"));
  assert.equal(body1.explanation.userImpact.length, 2);
  assert.equal(existsSync(cachePath), true);
  assert.ok(readFileSync(cachePath, "utf8").includes("测试不过绝不会自动合并"));

  // Subsequent lookup hits disk cache directly.
  const cachedMap = await fetch(base + "/api/night-shifts/" + shift.id + "/translations").then(r => r.json());
  assert.equal(cachedMap.translations[item.id]?.cached, true);
  assert.equal(explainCalls, 1);

  // Rewrite returns a preview proposal WITHOUT mutating the Night Shift item yet.
  const rwRes = await fetch(base + "/api/night-shifts/" + shift.id + "/items/" + item.id + "/rewrite", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ request: "别动旧接口，报错改大白话" }),
  });
  assert.equal(rwRes.status, 200);
  const { proposal } = await rwRes.json();
  assert.equal(rewriteCalls, 1);
  assert.ok(seenRewritePrompt.includes("别动旧接口，报错改大白话"));
  assert.equal(proposal.title, "补齐登录提示与兼容性");
  assert.ok(!proposal.changeSummary.some((s: string) => s.includes("\u00b7")));
  // Item in store must remain untouched until user explicitly confirms via PATCH!
  assert.equal(store.getNightShift(shift.id)?.items[0].title, "硬门禁改造");

  // Completed items cannot be rewritten.
  store.updateNightShift(shift.id, {
    items: shift.items.map(entry => ({ ...entry, status: "completed" })),
  });
  const blockedRw = await fetch(base + "/api/night-shifts/" + shift.id + "/items/" + item.id + "/rewrite", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ request: "再改一下" }),
  });
  assert.equal(blockedRw.status, 400);
  assert.match((await blockedRw.json()).error, /已完成/);
});
