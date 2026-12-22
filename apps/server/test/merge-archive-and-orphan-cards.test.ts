import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { AutoloopClient } from "../src/autoloop-client.ts";
import { NativeDecisionBridge } from "../src/decision-bridge.ts";
import { archiveWorktreeMetadata, RemioOrchestrator } from "../src/orchestrator.ts";
import type { StageRunRequest } from "../src/orchestrator.ts";
import { RemioStore } from "../src/store.ts";
import type { Mandate, SupervisorDecision } from "../src/types.ts";
import { git, initProjectDir } from "../src/worktree.ts";

const mandate: Mandate = {
  summary: "Add feature.txt",
  goals: ["write feature.txt"],
  targetFiles: ["feature.txt"],
  workerAgent: "codex-sol",
  nonGoals: [],
  doneChecks: ["feature.txt exists"],
  verifyCommand: 'node -e "process.exit(0)"',
};
const proceed: SupervisorDecision = { action: "proceed_verify", reason: "done" };
const passReview = {
  passed: true,
  humanSummary: "ok",
  findings: [],
  doneCheckResults: [{ index: 0, check: "feature.txt exists", passed: true, evidence: "feature.txt" }],
};

function temp(t: TestContext): string {
  const dir = mkdtempSync(path.join(tmpdir(), "remio-win-stab-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function errnoError(code: string, message: string): NodeJS.ErrnoException {
  const error = new Error(message) as NodeJS.ErrnoException;
  error.code = code;
  return error;
}

test("archiveWorktreeMetadata falls back to recursive copy on EPERM/EBUSY/EACCES and rethrows other errors", t => {
  const root = temp(t);
  for (const code of ["EPERM", "EBUSY", "EACCES"] as const) {
    const metadata = path.join(root, `src-${code}`, ".remio");
    const archive = path.join(root, `dst-${code}`, "thread-1");
    mkdirSync(path.join(metadata, "proofs", "round-1"), { recursive: true });
    writeFileSync(path.join(metadata, "proofs", "round-1", "report.txt"), `ok-${code}`);

    const mode = archiveWorktreeMetadata(metadata, archive, {
      rename() { throw errnoError(code, `${code}: operation not permitted`); },
    });
    assert.equal(mode, "copied");
    assert.equal(readFileSync(path.join(archive, "proofs", "round-1", "report.txt"), "utf8"), `ok-${code}`);
  }

  const badSrc = path.join(root, "src-enoent", ".remio");
  const badDst = path.join(root, "dst-enoent", "thread-2");
  mkdirSync(badSrc, { recursive: true });
  assert.throws(
    () => archiveWorktreeMetadata(badSrc, badDst, {
      rename() { throw errnoError("ENOENT", "missing"); },
    }),
    /missing/,
  );
  assert.equal(existsSync(badDst), false);

  // Partial archive is cleaned up when fallback copy throws.
  const copyFailDst = path.join(root, "dst-copy-fail", "thread-3");
  assert.throws(
    () => archiveWorktreeMetadata(badSrc, copyFailDst, {
      rename() { throw errnoError("EPERM", "locked"); },
      copy(_src, dst) {
        mkdirSync(dst, { recursive: true });
        writeFileSync(path.join(dst, "partial.txt"), "half");
        throw new Error("disk full");
      },
    }),
    /disk full/,
  );
  assert.equal(existsSync(copyFailDst), false);
});

test("mergeThread and syncExternalMerge succeed via copy fallback when .remio rename and cleanup hit EPERM", { timeout: 60_000 }, async t => {
  const root = temp(t);
  const projectPath = path.join(root, "repo");
  initProjectDir(projectPath, true);
  const store = new RemioStore(path.join(root, "state.json"));
  const warnings: string[] = [];
  const client = new AutoloopClient({ url: "http://127.0.0.1", ownerKey: "test", sourceKey: "test", sourceName: "local" });
  const bridge = new NativeDecisionBridge({ store, client });
  let cards: { id: number; kind: string; rule: string; state: string }[] = [];
  const resolved: number[] = [];
  t.mock.method(client, "getState", async () => ({ cards }));
  t.mock.method(client, "resolveCard", async (id: number) => {
    resolved.push(id);
    cards = cards.filter(card => card.id !== id);
    return { changed: true };
  });
  t.mock.method(bridge, "notifyThreadOutcome", async () => null);
  let locked = true;

  const orchestrator = new RemioOrchestrator({
    store,
    decisionBridge: bridge,
    archiveMetadataOps: {
      rename(from, to) {
        if (locked) throw errnoError("EPERM", "EPERM: operation not permitted, rename");
        renameSync(from, to);
      },
      remove(target) {
        if (target.includes(".remio-worktrees")) {
          throw errnoError("EBUSY", "EBUSY: resource busy or locked");
        }
        rmSync(target, { recursive: true, force: true });
      },
      warn(message) { warnings.push(message); },
    },
    runner: {
      async runStage(req: StageRunRequest) {
        if (req.stage === "plan") {
          writeFileSync(req.outputFilePath, JSON.stringify(mandate));
          return { outputText: "planned" };
        }
        if (req.stage === "execute") {
          writeFileSync(path.join(req.workdir, "feature.txt"), "hello-" + req.threadId.slice(0, 8));
          return { outputText: "done" };
        }
        if (req.stage === "supervise") {
          writeFileSync(req.outputFilePath, JSON.stringify(proceed));
          return { outputText: "proceed" };
        }
        writeFileSync(req.outputFilePath, JSON.stringify(passReview));
        return { outputText: "passed" };
      },
      async cleanupThread() {},
    },
  });

  // 1) Regular merge: first rejected because main has an overlapping untracked file -> copied archive rolls back cleanly,
  //    original .remio remains intact, then retry succeeds with proofArtifacts archived and .remio excluded from Git.
  const first = await orchestrator.createThread({ projectPath, prompt: "add feature", executionMode: "auto" });
  const ready = await orchestrator.waitForIdle(first.id);
  assert.equal(ready.status, "ready_to_merge", ready.error ?? undefined);
  const archiveDir = path.resolve(projectPath, ".remio", "threads", first.id);

  const stale = path.join(archiveDir, "previous.txt");
  mkdirSync(archiveDir, { recursive: true });
  writeFileSync(stale, "preserve");
  const original = readFileSync(ready.proofArtifacts[0].path);
  for (locked of [false, true]) {
    await assert.rejects(orchestrator.mergeThread(first.id, "fail", {
      get dirtyStrategy(): never { throw new Error("merge aborted after parking"); },
    }), /merge aborted after parking/);
    assert.deepEqual(readFileSync(ready.proofArtifacts[0].path), original);
    assert.equal(readFileSync(stale, "utf8"), "preserve");
    assert.deepEqual(readdirSync(path.dirname(archiveDir)), [first.id]);
  }
  store.updateThread(first.id, { pendingCardId: 31 });
  cards = ["ask", "notice"].map((kind, i) => ({ id: i + 32, kind, rule: "remio:" + first.id + ":review", state: "open" }));
  writeFileSync(path.join(projectPath, "feature.txt"), "conflict");
  const refused = await orchestrator.mergeThread(first.id);
  assert.equal(refused.merge.merged, false);
  assert.deepEqual(readdirSync(path.dirname(archiveDir)), [first.id]);
  assert.equal(readFileSync(stale, "utf8"), "preserve");
  assert.deepEqual(resolved, []);
  assert.equal(existsSync(path.join(ready.workdir, ".remio")), true);

  rmSync(path.join(projectPath, "feature.txt"));
  const merged = await orchestrator.mergeThread(first.id, "Merge feature under EPERM");
  assert.equal(merged.merge.merged, true, merged.merge.message);
  assert.equal(merged.thread.status, "merged");
  assert.equal(readFileSync(path.join(projectPath, "feature.txt"), "utf8"), "hello-" + first.id.slice(0, 8));
  assert.equal(git(projectPath, "ls-files", ".remio").trim(), "");
  assert.equal(existsSync(merged.thread.proofArtifacts[0].path), true);
  assert.ok(merged.thread.proofArtifacts[0].path.startsWith(archiveDir + "-"));
  assert.deepEqual(readFileSync(merged.thread.proofArtifacts[0].path), original);
  assert.equal(readFileSync(stale, "utf8"), "preserve");
  assert.equal(merged.thread.pendingCardId, null);
  assert.deepEqual(resolved, [31, 32, 33]);
  assert.equal(git(projectPath, "status", "--porcelain", "--", ".remio").trim(), "");

  // 2) External merge sync: rename & rmSync on worktree .remio both fail with EPERM/EBUSY -> sync still succeeds with warning.
  const second = await orchestrator.createThread({ projectPath, prompt: "external merge", executionMode: "auto" });
  const ready2 = await orchestrator.waitForIdle(second.id);
  assert.equal(ready2.status, "ready_to_merge", ready2.error ?? undefined);
  git(ready2.workdir, "add", "feature.txt");
  git(ready2.workdir, "commit", "-m", "external worktree commit");
  git(projectPath, "merge", "--no-ff", "-m", "external merge commit", ready2.branchName!);

  const prev = store.updateThread(second.id, { pendingCardId: 34, pendingDecision: {
    cardId: 34, kind: "human_question", options: [], createdAt: new Date().toISOString(),
  } });
  cards = ["ask", "notice"].map((kind, i) => ({ id: i + 35, kind, rule: "remio:" + second.id + ":plan", state: "open" }));
  const warningsBefore = warnings.length;
  const synced = await orchestrator.syncExternalMerge(second.id, { cleanupWorktree: false });
  assert.equal(synced.status, "merged");
  assert.equal(synced.externallyMerged, true);
  assert.equal(synced.updatedAt, prev.updatedAt);
  assert.equal(synced.pendingCardId, null);
  assert.equal(synced.pendingDecision, null);
  assert.deepEqual(resolved.slice(3), [34, 35, 36]);
  assert.equal(existsSync(synced.proofArtifacts[0].path), true);
  assert.ok(warnings.length > warningsBefore);
  assert.match(warnings.at(-1) ?? "", /不阻断合并/);
});

test("deleteThread, discardThread, and cancelThread resolve orphan ask and notice cards while resumeThread preserves ask cards", async t => {
  const root = temp(t);
  const projectPath = path.join(root, "repo");
  initProjectDir(projectPath, true);
  const store = new RemioStore(path.join(root, "state.json"));

  type HubCard = { id: number; kind: "ask" | "notice"; state: "open" | "closed"; rule?: string; key?: string };
  const cards: HubCard[] = [];
  const resolved: { id: number; reason: string }[] = [];

  const hub = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    res.setHeader("Content-Type", "application/json");
    if (req.method === "GET" && url.pathname === "/v1/state") {
      res.end(JSON.stringify({ seq: 1, agents: [], runs: [], cards: cards.filter(c => c.state === "open") }));
      return;
    }
    if (req.method === "POST" && url.pathname === "/v1/tell") {
      res.end(JSON.stringify({ card: 500, duplicate: false }));
      return;
    }
    const match = /^\/v1\/cards\/(\d+)\/resolve$/.exec(url.pathname);
    if (req.method === "POST" && match) {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const body = raw ? JSON.parse(raw) : {};
      const id = Number(match[1]);
      const card = cards.find(c => c.id === id);
      if (card) card.state = "closed";
      resolved.push({ id, reason: String(body.reason ?? "") });
      res.end(JSON.stringify({ changed: true }));
      return;
    }
    res.writeHead(404).end("{}");
  });
  hub.listen(0, "127.0.0.1");
  await once(hub, "listening");
  t.after(() => { hub.closeAllConnections(); hub.close(); });

  const client = new AutoloopClient({
    url: "http://127.0.0.1:" + (hub.address() as AddressInfo).port,
    ownerKey: "owner",
    sourceKey: "source",
    sourceName: "local",
    workerKey: "worker",
    workerName: "imac",
  });
  const bridge = new NativeDecisionBridge({ store, client });

  let failPlan = true;
  const orchestrator = new RemioOrchestrator({
    store,
    decisionBridge: bridge,
    runner: {
      async runStage(req) {
        if (req.stage === "plan") {
          if (failPlan) throw new Error("plan failed after ask");
          writeFileSync(req.outputFilePath, JSON.stringify(mandate));
          return { outputText: "ok" };
        }
        return { outputText: "ok" };
      },
      async cleanupThread() {},
    },
  });

  // Unrelated thread card must never be touched.
  cards.push({ id: 999, kind: "ask", state: "open", rule: "remio:other-thread:gemini-neon" });

  // 1) deleteThread closes rule-scoped ask (#88), rule-scoped notice (#89), and bridge-key ask (#90).
  const tDel = await orchestrator.createThread({ projectPath, prompt: "delete me", executionMode: "approve-plan" });
  await orchestrator.waitForIdle(tDel.id);
  cards.push(
    { id: 88, kind: "ask", state: "open", rule: `remio:${tDel.id}:gemini-neon` },
    { id: 89, kind: "notice", state: "open", rule: `remio:${tDel.id}:gemini-neon` },
    { id: 90, kind: "ask", state: "open", rule: "remio:decision", key: `remio:human:${tDel.id}:r0:e2` },
  );
  await orchestrator.deleteThread(tDel.id);
  assert.deepEqual(resolved.map(r => r.id).sort((a, b) => a - b), [88, 89, 90]);
  assert.equal(cards.find(c => c.id === 999)?.state, "open");

  // 2) discardThread closes orphan ask (#91).
  const tDiscard = await orchestrator.createThread({ projectPath, prompt: "discard me", executionMode: "approve-plan" });
  await orchestrator.waitForIdle(tDiscard.id);
  cards.push({ id: 91, kind: "ask", state: "open", rule: `remio:${tDiscard.id}:codex-astra` });
  await orchestrator.discardThread(tDiscard.id);
  assert.equal(cards.find(c => c.id === 91)?.state, "closed");
  assert.equal(cards.find(c => c.id === 999)?.state, "open");

  // 3) cancelThread closes orphan ask (#92).
  const tCancel = await orchestrator.createThread({ projectPath, prompt: "cancel me", executionMode: "approve-plan" });
  await orchestrator.waitForIdle(tCancel.id);
  cards.push({ id: 92, kind: "ask", state: "open", rule: `remio:${tCancel.id}:gemini-neon` });
  await orchestrator.cancelThread(tCancel.id);
  assert.equal(cards.find(c => c.id === 92)?.state, "closed");

  // 4) resumeThread closes only notice (#93) and keeps open ask (#94) untouched.
  const tResume = await orchestrator.createThread({ projectPath, prompt: "resume me", executionMode: "approve-plan" });
  await orchestrator.waitForIdle(tResume.id);
  cards.push(
    { id: 93, kind: "notice", state: "open", rule: `remio:${tResume.id}:gemini-neon` },
    { id: 94, kind: "ask", state: "open", rule: `remio:${tResume.id}:gemini-neon` },
  );
  failPlan = false;
  await orchestrator.resumeThread(tResume.id, { allowRestart: true });
  await orchestrator.waitForIdle(tResume.id);
  assert.equal(cards.find(c => c.id === 93)?.state, "closed");
  assert.equal(cards.find(c => c.id === 94)?.state, "open");
  assert.equal(cards.find(c => c.id === 999)?.state, "open");
});

test("terminal cleanup uses exact thread boundaries, owner-view about and in-flight protection", async t => {
  const root = temp(t);
  const store = new RemioStore(path.join(root, "state.json"));
  const client = new AutoloopClient({ url: "http://127.0.0.1", ownerKey: "test", sourceKey: "test", sourceName: "local" });
  const bridge = new NativeDecisionBridge({ store, client });
  let cards: Record<string, unknown>[] = [];
  const resolved: number[] = [];
  const release = Promise.withResolvers<void>();
  const resolving = Promise.withResolvers<void>();
  t.mock.method(client, "getState", async () => ({ cards }));
  t.mock.method(client, "resolveCard", async (id: number) => {
    resolved.push(id);
    if (id === 30) { resolving.resolve(); await release.promise; }
    cards = cards.filter(card => card.id !== id);
    return { changed: true };
  });
  t.mock.method(bridge, "notifyThreadOutcome", async () => null);
  const orchestrator = new RemioOrchestrator({ store, decisionBridge: bridge, runner: {
    async runStage() { throw new Error("failed"); }, async cleanupThread() {},
  } });
  for (const close of ["cancelThread", "discardThread", "deleteThread"] as const) {
    const { id } = await orchestrator.createThread({ projectPath: root, workspaceMode: "local", prompt: "test" });
    await orchestrator.waitForIdle(id);
    const thread = store.updateThread(id, { pendingCardId: 30 });
    const ask = { state: "open", kind: "ask" };
    cards = [
      { ...ask, id: 30, rule: "remio:" + id + ":execute" },
      { ...ask, id: 31, rule: "remio:" + id + ":plan" },
      { ...ask, id: 32, rule: "remio:" + id + ":review", kind: "notice" },
      { ...ask, id: 33, rule: "Remio 决策", about: "Remio 线程 " + id + " 计划审批" },
      { ...ask, id: 34, key: "remio:human:" + id + ":r1" },
      { ...ask, id: 35, key: "remio:merge:" + id + ":r1" },
      { ...ask, id: 36, key: "remio:approve:" + id + ":r1" },
      { ...ask, id: 37, rule: "remio:" + id + "x:plan" },
      { ...ask, id: 38, key: "remio:approve:" + id + "x:r1" },
      { ...ask, id: 39, rule: "remio:another:plan", key: "remio:human:" + id + ":r1" },
      { ...ask, id: 40, rule: "Remio 决策", about: "Remio 线程 " + id + "x 计划审批" },
      { ...ask, id: 41, rule: "remio:" + id + ":plan", state: "closed" },
    ];
    resolved.length = 0;
    if (close === "cancelThread") {
      const inFlight = bridge.resolveThreadCard(thread, "pending");
      await resolving.promise;
      await orchestrator.cancelThread(id);
      release.resolve();
      await inFlight;
    } else await orchestrator[close](id);
    assert.deepEqual(resolved.sort((a, b) => a - b), [30, 31, 32, 33, 34, 35, 36]);
    assert.deepEqual(cards.map(c => c.id), [37, 38, 39, 40, 41]);
    assert.equal(store.getThread(id)?.pendingCardId ?? null, null);
  }
});
