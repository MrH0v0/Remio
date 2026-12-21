import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { RemioOrchestrator } from "../src/orchestrator.ts";
import type { StageRunRequest } from "../src/orchestrator.ts";
import { appendLesson, clearLessons, formatStableMemoryPrefix, harvestMergeLesson, harvestReviewRejectionLessons,
  readProjectMemory, removeLesson, saveConstitution } from "../src/project-memory.ts";
import type { LessonInput } from "../src/project-memory.ts";
import { startRemioServer } from "../src/server.ts";
import { RemioStore } from "../src/store.ts";
import type { Mandate, ReviewResult } from "../src/types.ts";
import { initProjectDir } from "../src/worktree.ts";

function temporaryDirectory(t: TestContext) {
  const dir = mkdtempSync(path.join(tmpdir(), "remio memory-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const convention: LessonInput = { source: "manual", category: "convention", summary: "路径使用 UTF-8" };

test("constitution respects the UTF-8 byte boundary on save and after an external edit", t => {
  const dir = temporaryDirectory(t);
  const file = path.join(dir, ".remio", "constitution.md");
  assert.deepEqual(readProjectMemory(dir), { constitution: "", lessons: [] });
  assert.ok(!existsSync(path.dirname(file)));
  const exact = "中".repeat(2729) + "x😀";
  assert.equal(Buffer.byteLength(exact), 8192);
  saveConstitution(dir, exact + "多");
  assert.equal(statSync(file).size, 8192);
  assert.equal(readProjectMemory(dir).constitution, exact);
  for (const character of ["字", "😀"]) {
    const start = "x".repeat(8191);
    saveConstitution(dir, start + character);
    assert.equal(readFileSync(file, "utf8"), start);
    writeFileSync(file, start + character + "y");
    assert.equal(readProjectMemory(dir).constitution, start);
  }
});

test("JSONL retains the latest 30 distinct lessons, including refreshed duplicates", t => {
  const dir = temporaryDirectory(t);
  const first = appendLesson(dir, { ...convention, files: ["b", "a", "b"] });
  for (let i = 1; i <= 29; i++) appendLesson(dir, { ...convention, summary: String(i) });
  const refreshed = appendLesson(dir, { ...convention, summary: " " + convention.summary, files: ["a", "b"] });
  assert.deepEqual(refreshed, first);
  appendLesson(dir, { ...convention, summary: "30" });
  const file = path.join(dir, ".remio", "lessons.jsonl");
  const records = readFileSync(file, "utf8").trimEnd().split("\n").map(line => JSON.parse(line));
  assert.equal(records.length, 30);
  assert.equal(records[0].summary, "2");
  assert.deepEqual(records.at(-2), first);
  appendFileSync(file, "invalid\r\n{}\r\n" + JSON.stringify(first) + "\r\n");
  assert.deepEqual(readProjectMemory(dir).lessons.map(l => l.summary), [...records.filter(l => l.id !== first.id).map(l => l.summary), first.summary]);
  removeLesson(dir, first.id);
  assert.equal(readProjectMemory(dir).lessons.length, 29);
  clearLessons(dir);
  assert.equal(readFileSync(file, "utf8"), "");
});

test("stable prefix includes complete rules and lessons without record IDs or timestamps", () => {
  const lesson = { ...convention, id: "record-1", createdAt: "2026-01-01T00:00:00Z", files: ["a.ts"] };
  const memory = { constitution: "使用原生模块", lessons: [lesson] };
  const prefix = formatStableMemoryPrefix(memory);
  assert.equal(formatStableMemoryPrefix({ constitution: " ", lessons: [] }), "");
  assert.ok(prefix.indexOf(memory.constitution) < prefix.indexOf(lesson.summary));
  assert.match(prefix, /使用原生模块/);
  assert.match(prefix, /a\.ts/);
  assert.ok(!prefix.includes(lesson.createdAt) && !prefix.includes(lesson.id));
  assert.equal(formatStableMemoryPrefix({ ...memory, lessons: [{ ...lesson, id: "other", createdAt: "tomorrow" }] }), prefix);
});

const failedReview: ReviewResult = { passed: false, humanSummary: "需要修正", findings: [
  { level: "blocking", title: "缺少列", detail: "报告必须包含总数", file: "result.txt" },
  { level: "suggestion", title: "调整顺序", detail: "供参考" },
], doneCheckResults: [] };
const passedReview: ReviewResult = { passed: true, humanSummary: "完成", findings: [], doneCheckResults: [] };
const mandate: Mandate = { summary: "Write result", goals: [], targetFiles: ["result.txt"], workerAgent: "codex-sol",
  verifyCommand: "node --version", nonGoals: [], doneChecks: [] };

test("pure harvesters use successful verification and only rejected blocking findings", () => {
  const snapshot = { changedFiles: ["result.txt"], verifyExitCode: 0, verifyCommand: "node --version" };
  const verified = harvestMergeLesson(snapshot);
  assert.equal(verified?.verifyCommand, snapshot.verifyCommand);
  assert.deepEqual(verified?.files, snapshot.changedFiles);
  assert.equal(verified?.source, "merge");
  assert.equal(verified?.category, "verify");
  assert.equal(harvestMergeLesson({ ...snapshot, verifyExitCode: 1 }), undefined);
  assert.equal(harvestMergeLesson(null), undefined);
  const expected = [{ source: "review_rejection", category: "pitfall", summary: "缺少列：报告必须包含总数", files: ["result.txt"] }];
  assert.deepEqual(harvestReviewRejectionLessons(failedReview), expected);
  assert.deepEqual(harvestReviewRejectionLessons({ ...failedReview, passed: true }), []);
  assert.deepEqual(harvestReviewRejectionLessons({ ...failedReview, findings: failedReview.findings.slice(1) }), []);
  assert.deepEqual(harvestReviewRejectionLessons({
    ...failedReview,
    findings: [
      ...failedReview.findings,
      { level: "blocking", title: "审查未通过", detail: "doneChecks[3] 未通过" },
      { level: "blocking", title: "缺失交付汇报", detail: "快照仅有一句总结", file: ".remio/snapshots/round-1.json" },
      { level: "blocking", title: "摘要过短", detail: "第 5 行 workerOutputTail 仅为单句总结" },
    ],
  }), expected);
});

test("rejection lessons exclude internal artifacts and report complaints, including absolute Windows paths", () => {
  const files = [".remio", "./.remio/", ".\\.remio\\outputs\\receipt.txt", "/tmp/项目/.remio",
    "C:\\项目\\.remio-worktrees\\task\\.remio\\snapshots\\round-2.json", "/workspace/.remio/inputs/review.json"];
  assert.deepEqual(harvestReviewRejectionLessons({ ...failedReview, findings: [
    ...files.map(file => ({ level: "blocking" as const, title: "内部产物", detail: "缺少行", file })),
    { level: "blocking", title: " 审查未通过 ", detail: "doneChecks[1] 未通过" },
    { level: "blocking", title: "缺少完整交付汇报", detail: "workerOutputTail 只写了一行" },
    { level: "blocking", title: "快照摘要过短", detail: "workerOutputTail 仅有一句话", file: "SiteSnapshot" },
    { level: "blocking", title: "回执不完整", detail: "workerOutputTail 未列出回滚方案", file: " " },
    { level: "blocking", title: "交付说明缺少测试结果", detail: "workerOutputTail 未说明通过数量" },
  ] }), []);
});

test("rejection lessons preserve source findings and actual workerOutputTail defects without a file", () => {
  const source = ["apps/server/src/snapshot.ts", "apps/server/src/orchestrator.ts",
    "C:\\项目\\.remio-worktrees\\task\\apps\\server\\src\\snapshot.ts", "/workspace/.remio-worktrees/task/src/report.py"];
  const title = "交付汇报被错误覆盖";
  const detail = "workerOutputTail 仅有一句摘要时错误清除了完整回执路径";
  const defects = [
    { title: "恢复后串轮", detail: "workerOutputTail 使用了上一轮的摘要，导致错误放行" },
    { title: "截断逻辑错误", detail: "workerOutputTail 在 UTF-16 代理对中间切分" },
    { title: "交付回执泄漏", detail: "序列化 workerOutputTail 时未脱敏，导致凭据进入前端" },
    { title: "恢复时抛异常", detail: "workerOutputTail 只有一句话时，读取第二行会访问 undefined" },
  ];
  const lessons = harvestReviewRejectionLessons({ ...failedReview, findings: [
    ...source.map(file => ({ level: "blocking" as const, title, detail, file })),
    ...defects.map(defect => ({ level: "blocking" as const, ...defect })),
  ] });
  assert.deepEqual(lessons.map(l => [l.files, l.summary]), [
    ...source.map(file => [[file], title + "：" + detail]),
    ...defects.map(defect => [undefined, defect.title + "：" + defect.detail]),
  ]);
});

function fixture(t: TestContext, review: (req: StageRunRequest) => ReviewResult, plan = mandate) {
  const dir = temporaryDirectory(t);
  const projectPath = path.join(dir, "测试 项目");
  initProjectDir(projectPath, true);
  const store = new RemioStore(path.join(dir, "state.json"));
  const calls: StageRunRequest[] = [];
  const orchestrator = new RemioOrchestrator({ store, defaultMaxRounds: 2, runner: {
    async runStage(req) {
      calls.push(req);
      switch (req.stage) {
        case "plan": return { outputText: JSON.stringify(plan) };
        case "execute":
          writeFileSync(path.join(req.workdir, "result.txt"), String(req.round));
          return { outputText: "Wrote result" };
        case "review": return { outputText: JSON.stringify(review(req)) };
        case "supervise": return { outputText: JSON.stringify({ action: "proceed_verify", reason: "verify" }) };
        default: throw new Error("Unexpected stage " + req.stage);
      }
    },
    async cleanupThread() {},
  } });
  return { calls, store, orchestrator, projectPath };
}

function template(name: string) {
  return readFileSync(new URL("../../../prompts/" + name + ".md", import.meta.url), "utf8");
}
const templates = { plan: template("neon-router"), execute: template("codex-guardrails"),
  review: [template("neon-reviewer"), template("pstack-verify")].join("\n") };

test("all three stages see main-project memory before dynamic inputs and retries see the new lesson", async t => {
  const { calls, projectPath, orchestrator } = fixture(t, req => req.round === 1 ? failedReview : passedReview,
    { ...mandate, goals: ["x".repeat(14000)] });
  saveConstitution(projectPath, "使用项目主目录的规则");
  appendLesson(projectPath, convention);
  const prefix = formatStableMemoryPrefix(readProjectMemory(projectPath));
  const { id, workdir } = await orchestrator.createThread({ projectPath, prompt: "x".repeat(14000), executionMode: "auto" });
  const ready = await orchestrator.waitForIdle(id);
  assert.equal(ready.status, "ready_to_merge", ready.error ?? undefined);
  const afterRejection = readProjectMemory(projectPath);
  assert.deepEqual(afterRejection.lessons.map(l => l.source), ["manual", "review_rejection"]);
  const stages = calls.filter(req => req.stage === "plan" || req.stage === "execute" || req.stage === "review");
  assert.deepEqual(stages.map(req => req.stage), ["plan", "execute", "review", "execute", "review"]);
  for (const req of stages) {
    const start = templates[req.stage as keyof typeof templates] + "\n" + (req.round === 1 ? prefix : formatStableMemoryPrefix(afterRejection)) + "\n";
    assert.ok(req.prompt.startsWith(start), req.stage);
    assert.match(req.prompt.slice(start.length), /^Read /);
    assert.ok(req.prompt.length < 12000);
  }
  assert.ok(!existsSync(path.join(workdir, ".remio", "lessons.jsonl")));
  writeFileSync(path.join(projectPath, "result.txt"), "conflict");
  assert.equal((await orchestrator.mergeThread(id)).merge.merged, false);
  assert.deepEqual(readProjectMemory(projectPath), afterRejection);
  rmSync(path.join(projectPath, "result.txt"));
  assert.equal((await orchestrator.mergeThread(id)).thread.status, "merged");
  assert.equal(readProjectMemory(projectPath).lessons.at(-1)?.verifyCommand, mandate.verifyCommand);
  assert.ok(!existsSync(workdir));
});

test("empty memory preserves stage openings and memory write failures do not block review recovery or merge", async t => {
  const { calls, projectPath, orchestrator } = fixture(t, req => {
    if (req.round === 2) return passedReview;
    mkdirSync(path.join(projectPath, ".remio", "lessons.jsonl"), { recursive: true });
    return failedReview;
  });
  const { id } = await orchestrator.createThread({ projectPath, prompt: "work", executionMode: "auto" });
  const ready = await orchestrator.waitForIdle(id);
  assert.equal(ready.status, "ready_to_merge", ready.error ?? undefined);
  const dynamic = { plan: '{"prompt":"work"}', execute: JSON.stringify(mandate), review: "Read the Mandate" };
  for (const stage of ["plan", "execute", "review"] as const) {
    assert.ok(calls.find(req => req.stage === stage)?.prompt.startsWith(templates[stage] + "\n" + dynamic[stage]));
  }
  assert.equal((await orchestrator.mergeThread(id)).thread.status, "merged");
  assert.ok(statSync(path.join(projectPath, ".remio", "lessons.jsonl")).isDirectory());
});

test("loopback memory API supports validated edits, latest preview, missing projects and PUT preflight", async t => {
  const { projectPath, store, orchestrator } = fixture(t, () => passedReview);
  const now = new Date().toISOString();
  store.upsertProject({ id: "project", name: "项目", path: projectPath, isGitRepo: true, defaultBranch: "main", createdAt: now, lastUsedAt: now });
  const { server, url } = await startRemioServer({ port: 0 }, { store, orchestrator });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const endpoint = url + "/api/projects/project/memory";
  const put = (body: unknown) => fetch(endpoint, { method: "PUT", body: JSON.stringify(body) });
  const get = () => fetch(endpoint).then(r => r.json());
  const empty = { constitution: "", lessons: [], prefixPreview: "" };
  assert.deepEqual(await get(), empty);
  for (const method of ["GET", "PUT"]) assert.equal((await fetch(endpoint.replace("/project/", "/missing/"), { method })).status, 404);
  const preflight = await fetch(endpoint, { method: "OPTIONS", headers: { Origin: url } });
  assert.equal(preflight.status, 204);
  assert.match(preflight.headers.get("Access-Control-Allow-Methods")!, /\bPUT\b/);
  const added = await put({ constitution: "规则", addLesson: { category: "verify", summary: "运行测试", verifyCommand: "npm test", files: ["test.ts"] } });
  assert.equal(added.status, 200);
  const saved = await added.json();
  assert.equal(saved.constitution, "规则");
  assert.equal(saved.lessons[0].source, "manual");
  assert.equal(saved.prefixPreview, formatStableMemoryPrefix(readProjectMemory(projectPath)));
  assert.deepEqual(await get(), saved);
  for (const body of [{}, { constitution: 4 }, { addLesson: null }, { addLesson: { ...convention, source: "merge" } },
    { addLesson: { ...convention, category: "other" } }, { addLesson: { ...convention, files: [3] } },
    { constitution: "invalid update", addLesson: { ...convention, summary: " " } }, { removeLessonId: "" },
    { clearLessons: false }, { clearLessons: true, removeLessonId: saved.lessons[0].id }]) {
    assert.equal((await put(body)).status, 400);
  }
  assert.deepEqual(await get(), saved);
  const removed = await (await put({ removeLessonId: saved.lessons[0].id })).json();
  assert.deepEqual(removed.lessons, []);
  assert.equal(removed.constitution, "规则");
  assert.equal((await put({ addLesson: convention })).status, 200);
  assert.deepEqual(await (await put({ clearLessons: true, constitution: "" })).json(), empty);
  assert.deepEqual(await get(), empty);
});
