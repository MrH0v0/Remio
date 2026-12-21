import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { formatNightShiftThreadTitle, NightShiftController } from "../src/night-shift.ts";
import { RemioOrchestrator } from "../src/orchestrator.ts";
import type { StageRunRequest } from "../src/orchestrator.ts";
import { createRemioServer } from "../src/server.ts";
import { RemioStore } from "../src/store.ts";
import { git, initProjectDir } from "../src/worktree.ts";

function setup(t: TestContext, respond: (req: StageRunRequest) => unknown) {
  const root = mkdtempSync(path.join(tmpdir(), "remio-ns-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const projectPath = path.join(root, "repo");
  initProjectDir(projectPath, true);
  writeFileSync(path.join(projectPath, "README.md"), "base\n");
  git(projectPath, "add", ".");
  git(projectPath, "commit", "-m", "initial");

  const store = new RemioStore(path.join(root, "state.json"));
  const runner = {
    async runStage(req: StageRunRequest) {
      const value = respond(req);
      if (typeof value === "string") return { outputText: value };
      writeFileSync(req.outputFilePath, JSON.stringify(value));
      return { outputText: "ok" };
    },
    async cleanupThread() {},
  };
  const orchestrator = new RemioOrchestrator({ store, runner });
  const nightShift = new NightShiftController({ store, orchestrator, runner });
  return { root, projectPath, store, orchestrator, nightShift };
}

test("Night Shift decomposes epic, runs sequential PRs onto isolated integration branch while base is dirty, writes report and merges cleanly", async t => {
  const { projectPath, nightShift } = setup(t, req => {
    if (req.threadId.startsWith("ns-")) {
      return {
        title: "过夜模块双连修",
        items: [
          { title: "补齐模块 A", prompt: "create file-a.txt", modelPreference: "codex-astra" },
          { title: "补齐模块 B", prompt: "create file-b.txt based on file-a.txt", modelPreference: "codex-sol" },
        ],
      };
    }
    if (req.stage === "plan") {
      const target = req.prompt.includes("file-b.txt") ? "file-b.txt" : "file-a.txt";
      return { summary: "Write " + target, goals: ["write " + target], targetFiles: [target], workerAgent: "codex-sol", nonGoals: [], doneChecks: ["exists"],
        verifyCommand: 'node -e "require(\'node:fs\').accessSync(\'' + target + '\')"' };
    }
    if (req.stage === "execute") {
      if (req.prompt.includes("file-b.txt")) {
        // Item 2 must already see Item 1's merged file from the integration branch!
        assert.equal(readFileSync(path.join(req.workdir, "file-a.txt"), "utf8").trim(), "alpha");
        writeFileSync(path.join(req.workdir, "file-b.txt"), "beta\n");
      } else {
        writeFileSync(path.join(req.workdir, "file-a.txt"), "alpha\n");
      }
      return "done";
    }
    if (req.stage === "supervise") return { action: "proceed_verify", reason: "ok" };
    if (req.stage === "review") return { passed: true, humanSummary: "验收通过", findings: [],
      doneCheckResults: [{ index: 0, check: "exists", passed: true, evidence: "fs.accessSync 验收命令退出码 0" }] };
    return "";
  });

  // Dirty tracked file in base repo must NOT prevent Night Shift from running all night on its integration branch!
  writeFileSync(path.join(projectPath, "README.md"), "user uncommitted draft\n");

  const created = await nightShift.createNightShift({
    projectPath,
    goal: "把模块 A 和模块 B 连夜补齐",
    autoStart: true,
    maxItems: 4,
    maxHours: 8,
  });
  const finished = await nightShift.waitForIdle(created.id);
  assert.equal(finished.status, "completed");
  assert.equal(finished.title, "过夜模块双连修");
  assert.equal(finished.items.length, 2);
  assert.deepEqual(finished.items.map(i => i.status), ["completed", "completed"]);
  assert.ok(finished.reportPath && existsSync(finished.reportPath));
  const report = readFileSync(finished.reportPath!, "utf8");
  assert.match(report, /Night Shift 早安战报/);
  assert.match(report, /补齐模块 A/);
  assert.match(report, /补齐模块 B/);

  // Main repo still untouched with user's draft!
  assert.equal(readFileSync(path.join(projectPath, "README.md"), "utf8"), "user uncommitted draft\n");
  assert.equal(existsSync(path.join(projectPath, "file-a.txt")), false);

  // Combined diff against baseBranch shows both files.
  const diff = nightShift.getNightShiftDiff(finished.id);
  assert.deepEqual(diff?.files.map(f => f.path).sort(), ["file-a.txt", "file-b.txt"]);

  // Clean base repo, then merge entire overnight integration branch into main in one click.
  git(projectPath, "checkout", "--", "README.md");
  const { nightShift: mergedShift, merge } = await nightShift.mergeNightShift(finished.id);
  assert.equal(merge.merged, true);
  assert.equal(mergedShift.status, "merged");
  assert.equal(readFileSync(path.join(projectPath, "file-a.txt"), "utf8").trim(), "alpha");
  assert.equal(readFileSync(path.join(projectPath, "file-b.txt"), "utf8").trim(), "beta");
  assert.equal(existsSync(finished.integrationWorkdir), false);
});

test("Night Shift circuit breaker pauses after consecutive failures and supports manual edit, resume, and startup recovery", async t => {
  let failExecutions = true;
  const { projectPath, store, nightShift } = setup(t, req => {
    if (req.stage === "plan") {
      return { summary: "task", goals: ["g"], targetFiles: ["out.txt"], workerAgent: "codex-sol", nonGoals: [], doneChecks: ["ok"],
        verifyCommand: 'node -e "require(\'node:fs\').accessSync(\'out.txt\')"' };
    }
    if (req.stage === "execute") {
      if (failExecutions) throw new Error("simulated worker failure");
      writeFileSync(path.join(req.workdir, "out.txt"), "recovered\n");
      return "ok";
    }
    if (req.stage === "supervise") return { action: "proceed_verify", reason: "ok" };
    if (req.stage === "review") return { passed: true, humanSummary: "通过", findings: [],
      doneCheckResults: [{ index: 0, check: "ok", passed: true, evidence: "out.txt" }] };
    return "";
  });

  const shift = await nightShift.createNightShift({
    projectPath,
    title: "熔断验证",
    goal: "测试熔断",
    items: [
      { title: "任务 1", prompt: "do 1" },
      { title: "任务 2", prompt: "do 2" },
      { title: "任务 3", prompt: "do 3" },
    ],
    autoStart: true,
    maxConsecutiveFailures: 2,
  });

  const paused = await nightShift.waitForIdle(shift.id);
  assert.equal(paused.status, "paused");
  assert.match(paused.pauseReason ?? "", /熔断/);
  assert.deepEqual(paused.items.map(i => i.status), ["failed", "failed", "pending"]);

  // Reset failed item 1 back to pending, skip item 2, fix worker, and resume!
  failExecutions = false;
  nightShift.updateNightShift(shift.id, {
    title: "熔断后重跑",
    items: [
      { id: paused.items[0].id, title: "任务 1（重试）", prompt: "do 1", status: "pending" },
      { id: paused.items[1].id, title: "任务 2", prompt: "do 2", status: "skipped" },
      { id: paused.items[2].id, title: "任务 3", prompt: "do 3", status: "pending" },
    ],
  });
  await nightShift.startNightShift(shift.id);
  const done = await nightShift.waitForIdle(shift.id);
  assert.equal(done.status, "completed");
  assert.equal(done.title, "熔断后重跑");
  assert.deepEqual(done.items.map(i => i.status), ["completed", "skipped", "completed"]);

  // Simulate server restart while a shift was running.
  store.updateNightShift(shift.id, {
    status: "running",
    items: done.items.map((item, idx) => (idx === 0 ? { ...item, status: "running" } : item)),
  });
  nightShift.recoverOnStartup();
  const recovered = store.getNightShift(shift.id)!;
  assert.equal(recovered.status, "paused");
  assert.equal(recovered.items[0].status, "pending");
  assert.match(recovered.pauseReason ?? "", /重启/);
});

test("Night Shift REST API creates, updates, reports, and deletes shifts cleanly", async t => {
  const { projectPath, store, orchestrator, nightShift } = setup(t, () => ({}));
  const server = createRemioServer({ store, orchestrator, nightShift });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;

  const createdRes = await fetch(base + "/api/night-shifts", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      projectPath,
      title: "手动队列测试",
      goal: "手工拆好的过夜队列",
      autoStart: false,
      items: [{ title: "第一步", prompt: "step 1" }],
    }),
  });
  assert.equal(createdRes.status, 201);
  const { nightShift: created } = await createdRes.json();
  assert.equal(created.status, "awaiting_approval");

  const listRes = await fetch(base + "/api/night-shifts");
  assert.equal((await listRes.json()).nightShifts.length, 1);

  const patchRes = await fetch(base + "/api/night-shifts/" + created.id, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ title: "改名后的过夜队列" }),
  });
  assert.equal(patchRes.status, 200);
  assert.equal((await patchRes.json()).nightShift.title, "改名后的过夜队列");

  const delRes = await fetch(base + "/api/night-shifts/" + created.id, { method: "DELETE" });
  assert.equal(delRes.status, 200);
  assert.equal((await (await fetch(base + "/api/night-shifts")).json()).nightShifts.length, 0);
  assert.equal(existsSync(created.integrationWorkdir), false);
});

test("Night Shift auto-numbers child threads, blocks premature merge, and supports one-click retry-item", async t => {
  assert.equal(formatNightShiftThreadTitle(0, "补齐模块 A"), "01 补齐模块 A");
  assert.equal(formatNightShiftThreadTitle(5, "06 已有编号"), "06 已有编号");
  let failFirstRun = true;
  const { projectPath, store, orchestrator, nightShift } = setup(t, req => {
    if (req.stage === "plan") {
      return { summary: "write", goals: ["write"], targetFiles: ["out.txt"], workerAgent: "codex-sol", nonGoals: [], doneChecks: ["ok"],
        verifyCommand: 'node -e "require(\'node:fs\').accessSync(\'out.txt\')"' };
    }
    if (req.stage === "execute") {
      if (failFirstRun) {
        failFirstRun = false;
        throw new Error("transient execution failure");
      }
      writeFileSync(path.join(req.workdir, "out.txt"), "done\n");
      return "done";
    }
    if (req.stage === "supervise") return { action: "proceed_verify", reason: "ok" };
    if (req.stage === "review") return { passed: true, humanSummary: "通过", findings: [],
      doneCheckResults: [{ index: 0, check: "ok", passed: true, evidence: "out.txt" }] };
    return "";
  });

  const server = createRemioServer({ store, orchestrator, nightShift });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;

  // The queue runs synchronous Git work between POSTs. Use a fresh socket for
  // each action so a pooled connection cannot expire while the event loop is busy.
  server.maxRequestsPerSocket = 1;
  const created = await nightShift.createNightShift({
    projectPath,
    title: "体验升级验证",
    goal: "测试编号与一键重试",
    autoStart: false,
    items: [
      { title: "补齐模块 A", prompt: "do A" },
      { title: "02 补齐模块 B", prompt: "do B" },
    ],
  });

  // Merge must be rejected before starting (awaiting_approval / 0 completed).
  const earlyMerge = await fetch(base + "/api/night-shifts/" + created.id + "/merge", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
  assert.equal(earlyMerge.status, 400);
  assert.match((await earlyMerge.json()).error, /尚未开始/);

  await nightShift.startNightShift(created.id);
  const firstPass = await nightShift.waitForIdle(created.id);
  assert.equal(firstPass.status, "completed");
  assert.deepEqual(firstPass.items.map(i => i.status), ["failed", "completed"]);
  const failedAttemptId = firstPass.items[0].threadId!;
  assert.equal(store.getThread(failedAttemptId)?.title, "01 补齐模块 A");
  assert.equal(store.getThread(firstPass.items[1].threadId!)?.title, "02 补齐模块 B");
  assert.ok(!firstPass.morningSummary?.includes("：，"));

  // One-click retry-item resets item 0 and immediately restarts the queue.
  const retryRes = await fetch(base + "/api/night-shifts/" + created.id + "/retry-item", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ itemId: firstPass.items[0].id }),
  });
  assert.equal(retryRes.status, 200);
  assert.equal((await retryRes.json()).nightShift.id, created.id);
  const secondPass = await nightShift.waitForIdle(created.id);
  assert.equal(secondPass.status, "completed");
  assert.deepEqual(secondPass.items.map(i => i.status), ["completed", "completed"]);
  assert.equal(secondPass.items[0].threadId, failedAttemptId);
  assert.equal(store.getThread(secondPass.items[0].threadId!)?.title, "01 补齐模块 A");

  const mergedRes = await fetch(base + "/api/night-shifts/" + created.id + "/merge", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
  assert.equal(mergedRes.status, 200);
  assert.equal((await mergedRes.json()).merge.merged, true);
});
