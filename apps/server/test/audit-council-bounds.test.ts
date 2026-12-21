import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { collectCouncilEvidence, CouncilController } from "../src/council.ts";
import type { StageRunner, StageRunRequest } from "../src/orchestrator.ts";
import { appendLesson } from "../src/project-memory.ts";
import { RemioStore } from "../src/store.ts";
import type { CouncilRecord } from "../src/types.ts";

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "remio-council-bounds-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, "项目 A");
  fs.mkdirSync(project);
  const state = path.join(root, "state.json");
  const store = new RemioStore(state);
  store.upsertProject({ id: "p", path: project, name: "A", createdAt: "", lastUsedAt: "", isGitRepo: false, defaultBranch: null });
  return { root, project, state, store };
}

function essay(req: StageRunRequest) {
  return req.round === 1 ? req.agent + " 提案\n可证伪观察：延迟为零"
    : "核心分歧：成本\n**认领盲区：**\n" + req.agent + " 遗漏延迟\n## 收敛建议\n先计时";
}

function controller(store: RemioStore, runStage: StageRunner["runStage"] = async req => ({ outputText: essay(req) })) {
  return new CouncilController({ store, runner: { runStage, cleanupThread: async () => {} },
    orchestrator: { createThread: () => assert.fail("unexpected thread") },
    nightShift: { createNightShift: () => assert.fail("unexpected night shift") } });
}

test("complete source scan ranks exact byte sizes and breaks ties by relative path", async t => {
  const { project, store } = fixture(t);
  fs.mkdirSync(path.join(project, "子"));
  for (const name of ["z.ts", "y.ts", "x.ts", "w.ts", "v.ts", "u.ts", "t.ts", "s.ts", "r.ts", "q.ts", "子/a.ts"]) {
    fs.writeFileSync(path.join(project, name), "一");
  }
  fs.writeFileSync(path.join(project, "子/b.ts"), "大小");
  fs.writeFileSync(path.join(project, "notes.txt"), "ignored".repeat(100));
  const summary = await collectCouncilEvidence(project, store, "p");
  assert.deepEqual(summary.split("\n\n")[2].split("\n"), ["最大源码文件（字节）", "6 子/b.ts",
    ...["q", "r", "s", "t", "u", "v", "w", "x", "y"].map(name => "3 " + name + ".ts")]);
});

test("wide source directory stops at the visit budget, including non-source entries", async t => {
  const { project, store } = fixture(t);
  for (let i = 0; i < 2048; i++) fs.writeFileSync(path.join(project, i + (i % 2 ? ".ts" : ".txt")), "");
  const stat = t.mock.method(fsp, "stat");
  // The OS determines directory order. Read the same prefix independently to check the exact stat budget.
  const first = [];
  for await (const entry of await fsp.opendir(project)) {
    first.push(entry.name);
    if (first.length === 31) break;
  }
  const start = performance.now();
  const summary = await collectCouncilEvidence(project, store, "p", { maxEntries: 31 });
  t.diagnostic("2048 个目录项，采样 31 项耗时 " + Math.round(performance.now() - start) + " ms");
  assert.match(summary, /已采样范围最大源码文件（字节，已访问 31 个目录项）/);
  const candidates = first.filter(name => name.endsWith(".ts"));
  assert.equal(stat.mock.callCount(), candidates.length);
  assert.deepEqual(summary.split("\n\n")[2].split("\n").slice(1), candidates.sort().slice(0, 10).map(name => "0 " + name));
});

test("cancelling a council during its first file stat issues no further stats or stage requests", async t => {
  const { project, store } = fixture(t);
  for (const name of ["a", "b", "c"]) fs.writeFileSync(path.join(project, name + ".ts"), "");
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const original = fsp.stat;
  const stat = t.mock.method(fsp, "stat", async (file: string) => {
    started.resolve();
    await release.promise;
    return original(file);
  });
  const runner = t.mock.fn(async (req: StageRunRequest) => ({ outputText: essay(req) }));
  const council = controller(store, runner);
  const { id } = council.createCouncil({ projectPath: project, question: "取消" });
  await started.promise;
  const cancelled = council.cancelCouncil(id);
  release.resolve();
  assert.match((await cancelled)!.error!, /取消/);
  assert.equal(stat.mock.callCount(), 1);
  assert.equal(runner.mock.callCount(), 0);
});

function interrupted(store: RemioStore, id: string) {
  store.saveCouncil({ id, projectId: "p", question: "?", title: id, status: "running", evidenceSummary: "", round1: [],
    round2: [], error: null, synthesis: null, createdAt: "", updatedAt: "", finishedAt: null });
}

function temp(project: string, id: string) { return path.join(project, ".remio", "councils-tmp", id); }

function writeDraft(session: string) {
  const dir = path.join(session, "scout");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "round-1.md");
  fs.writeFileSync(file, "草稿");
  return file;
}

test("startup reclaims the interrupted directory while an active writer and user files survive", async t => {
  const { project, state, store } = fixture(t);
  interrupted(store, "stale");
  writeDraft(temp(project, "stale"));
  const userFile = path.join(project, ".remio", "councils-tmp", "用户资料");
  const bytes = Buffer.from([0, 128, 255]);
  fs.writeFileSync(userFile, bytes);
  const reopened = new RemioStore(state);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const council = controller(reopened, async req => {
    fs.writeFileSync(req.outputFilePath, essay(req));
    started.resolve();
    await release.promise;
    return { outputText: "" };
  });
  const done = Promise.withResolvers<CouncilRecord>();
  const live = council.createCouncil({ projectPath: project, question: "继续" }, done.resolve);
  await started.promise;
  try {
    council.recoverOnStartup();
    assert.equal(fs.existsSync(temp(project, "stale")), false);
    assert.match(reopened.getCouncil("stale")!.error!, /服务重启/);
    assert.equal(reopened.getCouncil(live.id)?.status, "running");
    assert.match(fs.readFileSync(path.join(temp(project, live.id), "scout", "round-1.md"), "utf8"), /提案/);
    assert.deepEqual(fs.readFileSync(userFile), bytes);
  } finally { release.resolve(); }
  assert.equal((await done.promise).status, "completed");
  assert.deepEqual(fs.readFileSync(userFile), bytes);
});

test("locked drafts remain visible and retryable across recovery and deletion", async t => {
  const { project, state, store } = fixture(t);
  interrupted(store, "locked");
  const session = temp(project, "locked");
  const file = writeDraft(session);
  const original = fs.rmSync;
  const lock = t.mock.method(fs, "rmSync", (...args: Parameters<typeof original>) => {
    if (args[0] === file) throw Object.assign(new Error("EBUSY: draft is locked"), { code: "EBUSY" });
    return original(...args);
  });
  const reopened = new RemioStore(state);
  const council = controller(reopened);
  council.recoverOnStartup();
  assert.match(reopened.getCouncil("locked")!.error!, /服务重启[\s\S]*EBUSY/);
  await assert.rejects(council.deleteCouncil("locked"), /EBUSY/);
  assert.equal(fs.readFileSync(file, "utf8"), "草稿");
  assert.equal(reopened.getCouncil("locked")!.error!.match(/EBUSY/g)?.length, 1);
  lock.mock.restore();
  const next = new RemioStore(state);
  controller(next).recoverOnStartup();
  assert.equal(fs.existsSync(session), false);
  assert.match(next.getCouncil("locked")!.error!, /服务重启/);
  assert.doesNotMatch(next.getCouncil("locked")!.error!, /EBUSY/);
  writeDraft(session);
  await controller(next).deleteCouncil("locked");
  assert.equal(next.getCouncil("locked"), undefined);
  assert.equal(fs.existsSync(session), false);
  assert.ok(fs.statSync(path.join(project, ".remio")).isDirectory());
});

test("recovery rejects traversal and linked temp parents and preserves the referenced file", async t => {
  const { root, project, store } = fixture(t);
  const outside = path.join(root, "external");
  const file = writeDraft(path.join(outside, "victim"));
  fs.mkdirSync(path.join(project, ".remio"));
  fs.symlinkSync(outside, path.dirname(temp(project, "victim")), process.platform === "win32" ? "junction" : "dir");
  for (const id of ["../external", "victim"]) interrupted(store, id);
  const council = controller(store);
  council.recoverOnStartup();
  for (const id of ["../external", "victim"]) {
    assert.match(store.getCouncil(id)!.error!, /清理失败/);
    await assert.rejects(council.deleteCouncil(id), /清理失败/);
    assert.equal(fs.readFileSync(file, "utf8"), "草稿");
  }
});

test("a lock during final cleanup preserves the archive and ownership of the newly created parent", async t => {
  const { root, project, state, store } = fixture(t);
  const done = Promise.withResolvers<CouncilRecord>();
  const council = controller(store, async req => {
    fs.writeFileSync(req.outputFilePath, essay(req));
    return { outputText: "" };
  });
  const { id } = council.createCouncil({ projectPath: project, question: "核对" }, done.resolve);
  const lockedFile = path.join(temp(project, id), "skeptic", "round-2.md");
  const original = fs.rmSync;
  const lock = t.mock.method(fs, "rmSync", (...args: Parameters<typeof original>) => {
    if (args[0] === lockedFile) throw Object.assign(new Error("EPERM: draft is locked"), { code: "EPERM" });
    return original(...args);
  });
  const result = await done.promise;
  assert.equal(result.status, "failed");
  assert.match(result.error!, /清理失败.*EPERM/);
  const draft = fs.readFileSync(lockedFile);
  lock.mock.restore();
  controller(new RemioStore(state)).recoverOnStartup();
  assert.equal(fs.existsSync(path.join(project, ".remio")), false);
  assert.deepEqual(fs.readFileSync(path.join(root, "councils", id, "skeptic", "round-2.md")), draft);
});

for (const [agent, round, output, missing] of [
  ["codex-astra", 2, "核心分歧：成本\n收敛建议：计时", "认领盲区"],
  ["gemini-neon", 2, "核心分歧：延迟\n**认领盲区：**\n  \n## 收敛建议\n计时", "认领盲区"],
  ["codex-astra", 1, "只有提案", "可证伪观察"],
  ["gemini-neon", 1, "  ", "正文"],
] as const) {
  test(agent + " round " + round + " names the missing " + missing, async t => {
    const { project, store } = fixture(t);
    const done = Promise.withResolvers<CouncilRecord>();
    controller(store, async req => ({ outputText: req.agent === agent && req.round === round ? output : essay(req) }))
      .createCouncil({ projectPath: project, question: "核对" }, done.resolve);
    const record = await done.promise;
    assert.equal(record.status, "failed");
    assert.equal(record.synthesis, null);
    assert.match(record.error!, new RegExp((agent === "codex-astra" ? "工程方" : "机会方") + "第 " + round + " 轮.*" + missing));
  });
}

test("complete reviews archive both original rounds outside the project", async t => {
  const { root, project, store } = fixture(t);
  const done = Promise.withResolvers<CouncilRecord>();
  controller(store).createCouncil({ projectPath: project, question: "核对" }, done.resolve);
  const record = await done.promise;
  assert.equal(record.status, "completed", record.error ?? undefined);
  assert.equal(record.round1.length, 2);
  assert.equal(record.round2.length, 2);
  for (const entry of [...record.round1, ...record.round2]) {
    const file = path.join(root, "councils", record.id, entry.role, "round-" + entry.round + ".md");
    assert.equal(fs.readFileSync(file, "utf8"), entry.content);
  }
  assert.match(record.synthesis!, /## 认领盲区[\s\S]*遗漏延迟/);
  assert.equal(fs.existsSync(path.join(project, ".remio")), false);
});

test("collectCouncilEvidence includes verifyCommand and deduplicates repeated merge summaries", async t => {
  const { project, store } = fixture(t);
  appendLesson(project, { source: "merge", category: "verify", summary: "合并前已通过此验收命令。", verifyCommand: "pytest -q", files: ["a.py"] });
  appendLesson(project, { source: "review_rejection", category: "pitfall", summary: "禁止吞掉空哈希" });
  appendLesson(project, { source: "merge", category: "verify", summary: "合并前已通过此验收命令。", verifyCommand: "pytest -q", files: ["b.py"] });
  appendLesson(project, { source: "merge", category: "verify", summary: "合并前已通过此验收命令。", verifyCommand: "python verify.py && pytest -q", files: ["c.py"] });
  const summary = await collectCouncilEvidence(project, store, "p");
  const lessonsSection = summary.split("\n\n").find(block => block.startsWith("近期经验\n"))!;
  assert.deepEqual(lessonsSection.split("\n").slice(1), [
    "禁止吞掉空哈希",
    "合并前已通过此验收命令。 | pytest -q",
    "合并前已通过此验收命令。 | python verify.py && pytest -q",
  ]);
});
