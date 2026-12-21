import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, watch, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { NightShiftController, areasOverlap } from "../src/night-shift.ts";
import { RemioOrchestrator } from "../src/orchestrator.ts";
import type { StageRunRequest } from "../src/orchestrator.ts";
import { createRemioServer } from "../src/server.ts";
import { RemioStore } from "../src/store.ts";
import type { NightShiftItemDraft } from "../src/types.ts";
import { git, initProjectDir } from "../src/worktree.ts";

interface FixtureOptions {
  execute?: (id: string, req: StageRunRequest, signal: AbortSignal) => Promise<void> | void;
  verify?: string;
  plan?: NightShiftItemDraft[];
}

function fixture(t: TestContext, options: FixtureOptions = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "remio-dag-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const projectPath = path.join(root, "repo");
  initProjectDir(projectPath, true);
  writeFileSync(path.join(projectPath, "verify.cjs"), [
    'const fs = require("node:fs");',
    'fs.appendFileSync(".remio/checks", fs.readdirSync(".").filter(f => f.endsWith(".txt")).sort().join(",") + "\\n");',
    'if (!fs.existsSync(process.argv[2] + ".txt")) process.exit(1);',
    options.verify ?? "",
  ].join("\n"));
  git(projectPath, "add", "verify.cjs");
  git(projectPath, "commit", "-m", "add verification");
  const store = new RemioStore(path.join(root, "state.json"));
  let active = 0;
  let peak = 0;
  const repairs: string[] = [];
  const runner = {
    async runStage(req: StageRunRequest, signal: AbortSignal = new AbortController().signal) {
      if (req.threadId.startsWith("ns-")) return { outputText: JSON.stringify({ items: options.plan }) };
      const id = store.getThread(req.threadId)!.nightShiftItemId!;
      if (req.stage === "plan") return { outputText: JSON.stringify({
        summary: id, goals: [id], targetFiles: [id + ".txt"], workerAgent: "codex-sol", nonGoals: [],
        doneChecks: ["output exists"], verifyCommand: "node verify.cjs " + id,
      }) };
      if (req.stage === "execute") {
        if (req.round > 1) repairs.push(id);
        peak = Math.max(peak, ++active);
        try {
          await tick();
          if (req.round === 1) writeFileSync(path.join(req.workdir, id + ".txt"), id);
          await options.execute?.(id, req, signal);
        } finally { active--; }
        return { outputText: "done" };
      }
      const result = req.stage === "review"
        ? { passed: true, humanSummary: "review" + String.fromCharCode(183) + "passed", findings: [],
            doneCheckResults: [{ index: 0, check: "output exists", passed: true, evidence: "verify.cjs" }] }
        : { action: "proceed_verify", reason: "ok" };
      return { outputText: JSON.stringify(result) };
    },
    async cleanupThread() {},
  };
  const orchestrator = new RemioOrchestrator({ store, runner });
  const nightShift = new NightShiftController({ store, orchestrator, runner });
  const start = (items: NightShiftItemDraft[]) => nightShift.createNightShift({ projectPath, goal: "DAG", items });
  return { store, nightShift, orchestrator, start, projectPath, repairs, peak: () => peak };
}

const item = (id: string, touchedAreas?: string[], dependsOn?: string[]): NightShiftItemDraft =>
  ({ id, prompt: "deliver " + id, touchedAreas, dependsOn });

test("independent worktrees overlap, serialize merges and verify the rebased tree with the original gate", async t => {
  const fx = fixture(t);
  const merge = fx.orchestrator.mergeThread.bind(fx.orchestrator);
  let merging = 0;
  fx.orchestrator.mergeThread = async (...args) => {
    assert.equal(++merging, 1);
    try { await tick(); return await merge(...args); } finally { merging--; }
  };
  const created = await fx.start([item("a", ["a.txt"]), item("b", ["b.txt"])]);
  const shift = await fx.nightShift.waitForIdle(created.id);
  assert.equal(fx.peak(), 2);
  assert.equal(shift.peakConcurrency, 2);
  assert.deepEqual(shift.items.map(i => i.error), [null, null]);
  assert.deepEqual(shift.items.map(i => i.status), ["completed", "completed"]);
  const checks = shift.items.map(i => readFileSync(path.join(fx.projectPath, ".remio", "threads", i.threadId!, "checks"), "utf8").trim().split("\n"));
  assert.deepEqual(checks.map(c => c.length).sort(), [1, 2]);
  assert.equal(checks.find(c => c.length === 2)![1], "a.txt,b.txt");
  // The second merge's worker parent must descend from the first integration commit.
  git(shift.integrationWorkdir, "merge-base", "--is-ancestor", "HEAD^1", "HEAD^2");
  for (const text of [readFileSync(shift.reportPath!, "utf8"), shift.morningSummary!]) {
    for (const metric of ["过夜效率体检", "一轮通过率 100%", "总耗时", "并发上限 2 路", "实际最高 2 路", "完成 2 / 失败 0 / 跳过 0"]) {
      assert.ok(text.includes(metric), text);
    }
    assert.ok(!text.includes(String.fromCharCode(183)));
  }
});

test("relative path prefixes, missing areas and old records enforce exclusive scheduling", async t => {
  assert.equal(areasOverlap(["./apps\\web/"], ["apps/web/src/**"]), true);
  assert.equal(areasOverlap(["src/app"], ["src/application"]), false);
  assert.equal(areasOverlap(["**/*.ts"], ["apps"]), true);
  assert.equal(areasOverlap(undefined, ["apps"]), true);
  const fx = fixture(t);
  const created = await fx.nightShift.createNightShift({ projectPath: fx.projectPath, goal: "serial", autoStart: false,
    items: [item("a", ["src"]), item("b", ["./src/lib/"]), item("c")] });
  const { maxConcurrency: _limit, peakConcurrency: _peak, ...legacy } = created;
  delete legacy.items[2].touchedAreas;
  fx.store.saveNightShift(legacy);
  await fx.nightShift.startNightShift(created.id);
  const shift = await fx.nightShift.waitForIdle(created.id);
  assert.deepEqual(shift.items.map(i => i.status), ["completed", "completed", "completed"]);
  assert.equal(fx.peak(), 1);
  assert.equal(shift.peakConcurrency, 1);
});

test("failed dependencies prune transitively and cycles and missing dependencies terminate", async t => {
  const fx = fixture(t, { execute() { throw new Error("upstream failed"); } });
  const created = await fx.start([item("c", ["c"], ["b"]), item("b", ["b"], ["a"]), item("a", ["a"]),
    item("missing", ["missing"], ["unknown"]), item("cycle", ["cycle"], ["cycle"])]);
  const shift = await fx.nightShift.waitForIdle(created.id);
  assert.deepEqual(shift.items.map(i => i.status), ["skipped", "skipped", "failed", "skipped", "skipped"]);
  assert.match(shift.items[0].error!, /上游依赖 b/);
  assert.match(shift.items[1].error!, /上游依赖 a/);
  assert.match(shift.items[3].error!, /unknown/);
  assert.match(shift.items[4].error!, /依赖环/);
  assert.equal(fx.store.listThreads().length, 1);
});

test("a rebase conflict is aborted before one repair attempt and preserves the verified child as merge_conflict", async t => {
  let observedCleanAbort = false;
  const fx = fixture(t, { execute(id, req) {
    if (req.round === 1) {
      writeFileSync(path.join(req.workdir, "shared.txt"), id);
    } else {
      assert.match(req.prompt, /shared\.txt/);
      assert.match(req.prompt, new RegExp("node verify.cjs " + id));
      for (const state of ["rebase-merge", "rebase-apply"]) {
        assert.equal(existsSync(path.resolve(req.workdir, git(req.workdir, "rev-parse", "--git-path", state).trim())), false);
      }
      assert.equal(git(req.workdir, "status", "--porcelain"), "");
      observedCleanAbort = true;
    }
  } });
  const created = await fx.start([item("a", ["a"]), item("b", ["b"])]);
  const shift = await fx.nightShift.waitForIdle(created.id);
  const conflicted = shift.items.find(i => i.status === "merge_conflict")!;
  assert.ok(conflicted, JSON.stringify(shift.items));
  assert.ok(observedCleanAbort, JSON.stringify(shift.items));
  assert.deepEqual(fx.repairs, [conflicted.id]);
  assert.match(conflicted.error!, /一次集成修复.*shared\.txt/);
  assert.equal(shift.consecutiveFailures, 0);
  const preserved = fx.store.getThread(conflicted.threadId!)!;
  assert.equal(preserved.status, "ready_to_merge");
  assert.equal(existsSync(preserved.workdir), true);
  assert.ok(git(fx.projectPath, "branch", "--list", preserved.branchName!).trim().length > 0);
  assert.equal(existsSync(path.join(shift.integrationWorkdir, conflicted.id + ".txt")), false);
  assert.match(shift.morningSummary!, /待合并冲突 1 项（分支已保留）/);
});

test("integration verification failure is repaired once and rechecked before merging", async t => {
  const fx = fixture(t, {
    verify: 'if (fs.existsSync("a.txt") && fs.existsSync("b.txt") && !fs.existsSync("fixed")) process.exit(19);',
    execute(_id, req) {
      if (req.round > 1) {
        assert.match(req.prompt, /集成复验退出码 19/);
        writeFileSync(path.join(req.workdir, "fixed"), "compatible");
      }
    },
  });
  const created = await fx.start([item("a", ["a"]), item("b", ["b"])]);
  const shift = await fx.nightShift.waitForIdle(created.id);
  assert.deepEqual(shift.items.map(i => i.error), [null, null]);
  assert.equal(fx.repairs.length, 1);
  assert.equal(existsSync(path.join(shift.integrationWorkdir, "fixed")), true);
  assert.match(shift.morningSummary!, /一轮通过率 50%/);
});

test("pause aborts both executing workers and cleans all child branches and worktrees", async t => {
  const both = Promise.withResolvers<void>();
  const entered: string[] = [];
  const aborted: string[] = [];
  const fx = fixture(t, { async execute(id, _req, signal) {
    entered.push(id);
    if (entered.length === 2) both.resolve();
    await once(signal, "abort");
    aborted.push(id);
  } });
  const created = await fx.start([item("a", ["a"]), item("b", ["b"]), item("c", ["c"])]);
  await both.promise;
  const shift = await fx.nightShift.pauseNightShift(created.id);
  assert.deepEqual(aborted.sort(), ["a", "b"]);
  assert.equal(shift.status, "paused");
  assert.deepEqual(shift.items.map(i => i.status), ["pending", "pending", "pending"]);
  assert.ok(fx.store.listThreads().every(child => child.status === "discarded" && !existsSync(child.workdir)));
  assert.equal(git(fx.projectPath, "branch", "--list", "remio/*").trim(), "+ " + shift.integrationBranch);
});

test("pause during integration verification prevents the verified child from merging", async t => {
  const fx = fixture(t, { verify: `
    if (fs.existsSync("a.txt") && fs.existsSync("b.txt")) {
      fs.writeFileSync("../../gate-entered", "");
      const timer = setInterval(() => { if (fs.existsSync("../../release")) clearInterval(timer); }, 25);
      setTimeout(() => process.exit(1), 10000).unref();
    }` });
  const entered = Promise.withResolvers<void>();
  const watcher = watch(fx.projectPath, (_event, file) => { if (file === "gate-entered") entered.resolve(); });
  t.after(() => watcher.close());
  const created = await fx.start([item("a", ["a"]), item("b", ["b"])]);
  await Promise.race([entered.promise, fx.nightShift.waitForIdle(created.id).then(() => {
    throw new Error("The integration gate finished before pause");
  })]);
  const pausing = fx.nightShift.pauseNightShift(created.id);
  writeFileSync(path.join(fx.projectPath, "release"), "");
  const shift = await pausing;
  assert.equal(shift.status, "paused");
  assert.deepEqual(shift.items.map(i => i.status).sort(), ["completed", "pending"]);
  assert.ok(fx.store.listThreads().every(child => !existsSync(child.workdir)));
});

test("planner and REST edits retain normalized DAG metadata and reject invalid limits and lists", async t => {
  const fx = fixture(t, { plan: [item("later", ["./src\\ui/"], [" earlier ", "earlier"]), item("earlier", ["core/"])] });
  const server = createRemioServer({ store: fx.store, orchestrator: fx.orchestrator, nightShift: fx.nightShift });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/api/night-shifts";
  const send = (url: string, method: string, body: object) => fetch(url, { method,
    headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const input = { projectPath: fx.projectPath, goal: "plan", autoStart: false };
  assert.equal((await send(base, "POST", { ...input, maxConcurrency: 5 })).status, 400);
  const res = await send(base, "POST", { ...input, maxConcurrency: 4 });
  assert.equal(res.status, 201);
  const { nightShift: created } = await res.json();
  const shift = await fx.nightShift.waitForIdle(created.id);
  assert.equal(shift.maxConcurrency, 4);
  assert.deepEqual(shift.items[0].dependsOn, ["earlier"]);
  assert.deepEqual(shift.items[0].touchedAreas, ["src/ui"]);
  const url = base + "/" + shift.id;
  assert.equal((await send(url, "PATCH", { maxConcurrency: 1.5 })).status, 400);
  assert.equal((await send(url, "PATCH", { items: [{ prompt: "test", dependsOn: "earlier" }] })).status, 400);
  const patched = await send(url, "PATCH", { maxConcurrency: 1, items: shift.items.map(i => ({ id: i.id, prompt: i.prompt })) });
  assert.equal(patched.status, 200);
  assert.deepEqual((await patched.json()).nightShift.items[0].dependsOn, ["earlier"]);
  await fx.nightShift.startNightShift(shift.id);
  const done = await fx.nightShift.waitForIdle(shift.id);
  assert.deepEqual(done.items.map(i => i.status), ["completed", "completed"]);
  assert.deepEqual(readFileSync(path.join(fx.projectPath, ".remio", "threads", done.items[0].threadId!, "checks"), "utf8").trim(), "earlier.txt,later.txt");
});
