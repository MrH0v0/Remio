import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { RemioOrchestrator, validateReviewResult } from "../src/orchestrator.ts";
import { RemioStore } from "../src/store.ts";
import type { Mandate, ReviewResult } from "../src/types.ts";

const mandate: Mandate = {
  summary: "核验报告", goals: [], targetFiles: [], nonGoals: [], workerAgent: "codex-sol",
  doneChecks: ["生成报告", "统计总数为 2"], verifyCommand: 'node -e "process.exit(0)"',
};
const [first, second] = mandate.doneChecks.map((check, index) => ({
  index, check, passed: true, evidence: index === 0 ? "report.json" : "report.json 中 total 为 2",
}));
const valid: ReviewResult = {
  passed: true, humanSummary: "核验完成", findings: [
    { level: "suggestion", title: "格式", detail: "建议补换行" }],
  doneCheckResults: [first, second],
};

function temp(t: TestContext) {
  const root = mkdtempSync(path.join(tmpdir(), "remio review "));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

async function runReview(t: TestContext, review: unknown, maxRounds = 1, supplement?: unknown) {
  const projectPath = temp(t);
  const store = new RemioStore(path.join(projectPath, "state.json"));
  const statuses: string[] = [];
  const workerPrompts: string[] = [];
  const supplements: string[] = [];
  store.subscribe(event => {
    if (event.type === "thread.updated") statuses.push(event.thread.status);
  });
  const orchestrator = new RemioOrchestrator({ store, defaultMaxRounds: maxRounds, runner: {
    async runStage(req) {
      switch (req.stage) {
        case "plan": return { outputText: JSON.stringify(mandate) };
        case "execute":
          workerPrompts.push(req.prompt);
          writeFileSync(path.join(req.workdir, "report.json"), '{"total":2}');
          return { outputText: "生成报告" };
        case "supervise": return { outputText: JSON.stringify({ action: "proceed_verify", reason: "核验报告" }) };
        case "review":
          if (path.basename(req.outputFilePath).startsWith("review-check-")) {
            supplements.push(req.agent);
            return { outputText: JSON.stringify(supplement) };
          }
          return { outputText: JSON.stringify(req.round === 1 || !supplement ? review : valid) };
        default: throw new Error("Unexpected stage: " + req.stage);
      }
    },
    async cleanupThread() {},
  } });
  const { id } = await orchestrator.createThread({ projectPath, prompt: "生成报告", executionMode: "auto" });
  return { thread: await orchestrator.waitForIdle(id), statuses, workerPrompts, supplements };
}

const firstLabel = "doneChecks[0]「生成报告」";
const secondLabel = "doneChecks[1]「统计总数为 2」";
const refusals = [
  { name: "missing", patch: { doneCheckResults: [first] }, expected: [secondLabel, "缺少核验结果"] },
  { name: "duplicate", patch: { doneCheckResults: [first, first] }, expected: [firstLabel, "索引重复", secondLabel] },
  { name: "out of range", patch: { doneCheckResults: [first, { ...second, index: 2 }] }, expected: ["index 2", secondLabel] },
  { name: "missing evidence", patch: { doneCheckResults: [first, { ...second, evidence: undefined }] }, expected: [secondLabel, "evidence"] },
  { name: "blank evidence", patch: { doneCheckResults: [first, { ...second, evidence: " \t" }] }, expected: [secondLabel, "evidence"] },
  { name: "failed check", patch: { doneCheckResults: [first, { ...second, passed: false }] }, expected: [secondLabel, "未通过"] },
  { name: "failed review with failed check", patch: { passed: false, doneCheckResults: [first, { ...second, passed: false }] }, expected: [secondLabel] },
  { name: "blank blocker detail", patch: { passed: false, findings: [{ level: "blocking", title: "计数", detail: " " }],
    doneCheckResults: [first, { ...second, passed: false }] }, expected: [secondLabel, "未通过"] },
  { name: "blocking finding", patch: { findings: [{ level: "blocking", title: "重复计数", detail: "报告含重复记录" }] },
    expected: ["blocking", "重复计数", "报告含重复记录"] },
  { name: "malformed top level", patch: { passed: "true", findings: null }, expected: ["passed", "findings"] },
];

for (const { name, patch, expected } of refusals) {
  test("review gate rejects " + name + " and reports it to the worker and human", async t => {
    const { thread, statuses, workerPrompts } = await runReview(t, { ...valid, ...patch, retryPrompt: "复核报告" }, 2);
    assert.equal(thread.status, "blocked_on_human", thread.error ?? undefined);
    assert.ok(!statuses.includes("ready_to_merge"));
    const review = thread.lastReview!;
    assert.equal(review.passed, false);
    assert.ok(review.retryPrompt?.includes("复核报告"));
    const events = thread.timeline.filter(e => e.kind === "review");
    assert.equal(events.length, 2);
    for (const event of events) assert.deepEqual(JSON.parse(event.detail!), review);
    assert.equal(thread.timeline.at(-1)?.kind, "human_card");
    const blocking = review.findings.filter(f => f.level === "blocking").map(f => f.detail).join("\n");
    for (const text of expected) {
      for (const feedback of [blocking, review.retryPrompt!, workerPrompts[1], thread.timeline.at(-1)!.summary]) {
        assert.ok(feedback.includes(text), `Missing ${text} in ${feedback}`);
      }
    }
  });
}

test("the next worker receives each blocker once, without suggestions or duplicate check failures", async t => {
  const missing = { level: "blocking", file: "export.ts", title: "文件未生成", detail: "输入空列表应生成空报告，实际没有文件。" };
  const count = { level: "blocking", title: "重复计数", detail: "输入两条不同记录，预期总数 2，实际为 3。" };
  const findings = [missing, ...valid.findings, count];
  const doneCheckResults = [first, second].map(c => ({ ...c, passed: false, evidence: c.index ? count.detail : missing.detail }));
  const { thread, workerPrompts } = await runReview(t, { ...valid, passed: false, findings, doneCheckResults,
    humanSummary: "两处错误", retryPrompt: "修复上述问题，顺便补换行" }, 2);
  assert.equal(thread.status, "blocked_on_human", thread.error ?? undefined);
  assert.deepEqual(thread.lastReview!.findings, findings);
  assert.deepEqual(thread.lastReview!.doneCheckResults, doneCheckResults);
  assert.equal(workerPrompts.length, 2);
  // The stable project memory before the mandate also contains prior rejection lessons.
  const [, instruction] = workerPrompts[1].split(JSON.stringify(mandate));
  assert.ok(instruction.includes(thread.lastReview!.retryPrompt!));
  for (const prompt of [thread.lastReview!.retryPrompt!, instruction]) {
    assert.ok(prompt.includes(missing.file));
    for (const f of [missing, count]) {
      assert.ok(prompt.includes(f.title));
      assert.equal(prompt.split(f.detail).length, 2);
    }
    assert.doesNotMatch(prompt, /补换行|上述问题|审查未通过/);
  }
});

test("a blocker cannot hide another failed check from the next worker", async t => {
  const blocker = { level: "blocking", title: "文件位置错误", detail: "只生成了 tmp/report.json" };
  const { workerPrompts, thread } = await runReview(t, { ...valid, passed: false,
    findings: [blocker, ...valid.findings], retryPrompt: "修复路径，顺便补换行",
    doneCheckResults: [{ ...first, passed: false, evidence: blocker.detail },
      { ...second, passed: false, evidence: "临时报告统计为 3" }] }, 2);
  assert.equal(workerPrompts.length, 2, thread.error ?? thread.status);
  for (const text of [workerPrompts[1], thread.lastReview!.retryPrompt!]) {
    assert.ok(text.includes(blocker.detail));
    assert.ok(text.includes(second.check));
    assert.match(text, /临时报告统计为 3/);
    assert.doesNotMatch(text, /补换行/);
  }
});

test("a detailed rejection still reports missing evidence and missing checks", async t => {
  const blocker = { level: "blocking", title: "计数", detail: "两条记录被算成三条" };
  const { thread, workerPrompts } = await runReview(t, { ...valid, passed: false, findings: [blocker],
    doneCheckResults: [{ ...second, passed: false, evidence: " " }] }, 2);
  assert.equal(thread.status, "blocked_on_human");
  assert.ok(workerPrompts[1].includes(blocker.detail));
  assert.ok(workerPrompts[1].includes(firstLabel + "缺少核验结果"));
  assert.ok(workerPrompts[1].includes(secondLabel + " 缺少非空 evidence"));
});

test("complete review with evidence and a suggestion reaches ready_to_merge", async t => {
  const { thread, supplements } = await runReview(t, valid);
  assert.equal(thread.status, "ready_to_merge", thread.error ?? undefined);
  assert.deepEqual(thread.lastReview, valid);
  assert.deepEqual(supplements, []);
});

const pending = { ...valid, findings: [...valid.findings,
  { level: "suggestion", title: "空白行", detail: "插入空白行后总数可能偏大", verifyCheckIndex: 1 },
  { level: "suggestion", title: "文件名", detail: "中文文件名能否生成报告", verifyCheckIndex: 0 }] };
const results = [{ index: 0, passed: true, evidence: "空白行已过滤，实际总数为 2" },
  { index: 1, passed: true, evidence: "中文名报告已生成" }];

test("batch only marked suggestions once and release when verified", async t => {
  const { thread, supplements, workerPrompts } = await runReview(t, pending, 1, { results });
  assert.equal(thread.status, "ready_to_merge", thread.error ?? undefined);
  assert.deepEqual(supplements, ["codex-astra-max"]);
  assert.equal(workerPrompts.length, 1);
  assert.deepEqual(thread.lastReview!.findings[0], valid.findings[0]);
  assert.match(thread.lastReview!.doneCheckResults![1].evidence, /空白行已过滤/);
  assert.ok(thread.lastReview!.findings.every(f => f.verifyCheckIndex === undefined));
});

test("a confirmed counterexample rejects only its check and reaches the next worker", async t => {
  const failure = { ...results[0], passed: false, evidence: "插入空白行后总数为 3，预期为 2" };
  const { thread, supplements, workerPrompts } = await runReview(t, pending, 2, { results: [failure, results[1]] });
  assert.equal(thread.status, "ready_to_merge", thread.error ?? undefined);
  assert.deepEqual(supplements, ["codex-astra-max"]);
  assert.equal(workerPrompts.length, 2);
  assert.ok(workerPrompts[1].includes(failure.evidence));
  const firstReview: ReviewResult = JSON.parse(thread.timeline.find(e => e.kind === "review")!.detail!);
  assert.equal(firstReview.passed, false);
  assert.deepEqual(firstReview.doneCheckResults!.map(c => c.passed), [true, false]);
  assert.deepEqual(firstReview.findings.map(f => f.level), ["suggestion", "blocking", "suggestion"]);
});

test("a rejection goes straight to rework even with an explicit probe", async t => {
  const { supplements, thread } = await runReview(t, { ...pending, passed: false, findings: [
    pending.findings[1], { level: "blocking", title: "报告缺失", detail: "找不到文件" }] });
  assert.equal(thread.lastReview!.passed, false);
  assert.deepEqual(supplements, []);
});

test("inconclusive or mismatched confirmations stop in review without a worker or approval", async t => {
  for (const bad of [[], [results[0], results[0]], [results[0], { ...results[1], passed: null }],
    [results[0], { ...results[1], evidence: " " }], [{ ...results[0], verifyCheckIndex: 0 }, results[1]]]) {
    const { thread, workerPrompts, supplements, statuses } = await runReview(t, pending, 2, { results: bad });
    assert.equal(thread.interruptedStage, "reviewing");
    assert.equal(workerPrompts.length, 1);
    assert.equal(supplements.length, 1);
    assert.ok(!statuses.includes("ready_to_merge"));
  }
  const { thread, supplements } = await runReview(t, { ...pending, findings: [{ ...pending.findings[1], verifyCheckIndex: 2 }] });
  assert.equal(thread.interruptedStage, "reviewing");
  assert.deepEqual(supplements, []);
});

test("review keeps the user's original outcome and corrections, and carries only unresolved blockers across worktree verification", async t => {
  const root = temp(t);
  const store = new RemioStore(path.join(root, "state.json"));
  const prompt = "保留卡片数量，禁止从参考图带入业务数字";
  const revision = "也要检查模板只有标题的情况";
  const blocker = { level: "blocking", title: "业务数字串入", detail: "摘要缺项时仍保留 42 台" };
  const orchestrator = new RemioOrchestrator({ store, runner: {
    async runStage(req) {
      if (req.stage === "plan") return { outputText: JSON.stringify(mandate) };
      if (req.stage === "execute") {
        writeFileSync(path.join(req.workdir, "report.json"), JSON.stringify({ round: req.round }));
        return { outputText: "已更新" };
      }
      if (req.stage === "supervise") return { outputText: JSON.stringify({ action: "proceed_verify", reason: "复验" }) };
      return { outputText: JSON.stringify(req.round === 1
        ? { ...valid, passed: false, findings: [blocker, ...valid.findings], retryPrompt: "检查短数量" } : valid) };
    },
    async cleanupThread() {},
  } });
  const { id, workdir } = await orchestrator.createThread({ projectPath: path.join(root, "workspace"), prompt,
    createDirIfMissing: true, initGitIfMissing: true, workspaceMode: "worktree", executionMode: "approve-plan" });
  await orchestrator.waitForIdle(id);
  await orchestrator.approvePlan(id, revision);
  await orchestrator.waitForIdle(id);
  await orchestrator.approvePlan(id);
  const done = await orchestrator.waitForIdle(id);
  assert.equal(done.status, "ready_to_merge", done.error ?? undefined);
  const input = (name: string) => JSON.parse(readFileSync(path.join(workdir, ".remio", "inputs", name + ".json"), "utf8"));
  assert.deepEqual(input("review-round-1").previousBlockingFindings, []);
  assert.deepEqual(input("supervise-round-2").previousBlockingFindings, [blocker]);
  assert.deepEqual(input("review-round-2").previousBlockingFindings, [blocker]);
  assert.equal(input("review-round-2").originalRequest, prompt);
  assert.deepEqual(input("review-round-2").userUpdates, [revision]);
  assert.equal(done.rounds, 2);
});

test("browser evidence must cite a registered screenshot, not a CSS inference, a log or another round", () => {
  const visual = { ...mandate, requiresBrowserProof: true };
  const files = [{ path: "narrow/dark.png", kind: "screenshot" }, { path: "ui.log", kind: "log" }] as const;
  const check = (proofRefs?: string[]) => validateReviewResult(visual, { ...valid, doneCheckResults: [
    first, { ...second, evidence: "检查 CSS", proofRefs },
  ] }, files);
  for (const refs of [undefined, [], ["ui.log"], ["dark.png"], ["../round-1/narrow/dark.png"],
    ["narrow/dark.png", "missing.png"], [null] as unknown as string[]]) {
    assert.ok(check(refs).proofError, JSON.stringify(refs));
  }
  assert.equal(check(["narrow\\dark.png"]).ok, true);
  assert.equal(validateReviewResult(mandate, valid).ok, true);
});

test("a legacy visual assertion needs its own citation, while an explicit waiver and nonvisual checks stay valid", () => {
  const layout = "浅色主题与深色主题在窄屏均不得遮挡标题";
  const legacy = { ...mandate, doneChecks: [first.check, layout] };
  const files = [{ path: "dark.png", kind: "screenshot" }] as const;
  const staticOnly = { ...valid, doneCheckResults: [
    { ...first, proofRefs: ["dark.png"] }, { ...second, check: layout, evidence: "静态阅读样式" },
  ] };
  assert.equal(validateReviewResult(legacy, staticOnly, files).ok, false);
  assert.equal(validateReviewResult({ ...legacy, requiresBrowserProof: false }, staticOnly, files).ok, true);
  for (const text of ["窄屏下不遮挡标题，仅静态检查，无需浏览器", "文件过大不会截断输出", "存储深色主题选择"]) {
    assert.equal(validateReviewResult({ ...legacy, doneChecks: [first.check, text] }, {
      ...valid, doneCheckResults: [first, { ...second, check: text }],
    }).ok, true);
  }
});

test("legacy screenshot citations match whole current paths only and cannot override an explicit bad reference", () => {
  const files = [{ path: "wide/page.png", kind: "screenshot" }] as const;
  const check = (evidence: string, proofRefs?: string[]) => validateReviewResult({ ...mandate, requiresBrowserProof: true },
    { ...valid, doneCheckResults: [first, { ...second, evidence, proofRefs }] }, files, 3).ok;
  assert.equal(check("实查 wide/page.png，未遮挡"), true);
  assert.equal(check("截图 round-3\\wide\\page.png"), true);
  for (const stale of ["round-2/wide/page.png", "other/wide/page.png", "../wide/page.png", "page.png", "wide/page.png.bak"]) {
    assert.equal(check(stale), false, stale);
  }
  assert.equal(check("wide/page.png", ["not-real.png"]), false);
});

test("validator handles malformed JSON values and the empty checklist protocol", () => {
  for (const result of [null, {}, { findings: [null] }, { findings: [42] }, { doneCheckResults: null },
    { doneCheckResults: undefined }, { doneCheckResults: [null, second] }, { doneCheckResults: [{ ...first, index: 0.5 }, second] },
    { doneCheckResults: [{ ...first, passed: "true" }, second] }]) {
    const review = result && Object.keys(result).length ? { ...valid, ...result } : result;
    assert.equal(validateReviewResult(mandate, review as ReviewResult).ok, false);
  }
  const empty = { ...mandate, doneChecks: [] };
  for (const doneCheckResults of [undefined, []]) {
    assert.deepEqual(validateReviewResult(empty, { ...valid, doneCheckResults }), { ok: true, issues: [], failedChecks: [] });
  }
  assert.equal(validateReviewResult(empty, valid).ok, false);
});

test("RemioStore reads historic thread reviews without doneCheckResults", t => {
  const statePath = path.join(temp(t), "remio-state.json");
  const lastReview = { passed: true, humanSummary: "历史验收", findings: [] };
  const thread = { id: "historic", status: "ready_to_merge", mandate, lastReview };
  writeFileSync(statePath, JSON.stringify({ threads: [thread] }));
  assert.deepEqual(new RemioStore(statePath).getThread(thread.id), thread);
});
