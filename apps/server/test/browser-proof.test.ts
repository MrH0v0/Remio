import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { RemioOrchestrator } from "../src/orchestrator.ts";
import type { StageRunRequest } from "../src/orchestrator.ts";
import { createRemioServer } from "../src/server.ts";
import { RemioStore } from "../src/store.ts";
import type { ThreadRecord } from "../src/types.ts";

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAAXNSR0IArs4c6QAAAARnQU1BAACxjwv8YQUAAAAJcEhZcwAADsMAAA7DAcdvqGQAAAALSURBVBhXY2AAAgAABQABqtXIUQAAAABJRU5ErkJggg==", "base64");
const jpegBase64 = "/9j/4AAQSkZJRgABAgAAAQABAAD//gAQTGF2YzYyLjI4LjEwMAD/2wBDAAgEBAQEBAUFBQUFBQYGBgYGBgYGBgYGBgYHBwcICAgHBwcGBgcHCAgICAkJCQgICAgJCQoKCgwMCwsODg4RERT/xABLAAEBAAAAAAAAAAAAAAAAAAAACAEBAAAAAAAAAAAAAAAAAAAAABABAAAAAAAAAAAAAAAAAAAAABEBAAAAAAAAAAAAAAAAAAAAAP/AABEIAAIAAgMBIgACEQADEQD/2gAMAwEAAhEDEQA/AJ/AB//Z";

async function runVerification(t: TestContext, script: string, options: {
  git?: boolean; maxRounds?: number; reviewRefs?: () => string[];
} = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "remio browser proof "));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const projectPath = path.join(root, "项目");
  const store = new RemioStore(path.join(root, "state.json"));
  const calls: StageRunRequest[] = [];
  const statuses: string[] = [];
  store.subscribe(event => {
    if (event.type === "thread.updated") statuses.push(event.thread.status);
  });
  const orchestrator = new RemioOrchestrator({ store, defaultMaxRounds: options.maxRounds ?? 1, runner: {
    async runStage(req) {
      calls.push(req);
      switch (req.stage) {
        case "plan": return { outputText: JSON.stringify({ summary: "浏览器验收", goals: [], targetFiles: [], nonGoals: [],
          workerAgent: "codex-sol", doneChecks: options.reviewRefs ? ["页面布局"] : [], requiresBrowserProof: true, verifyCommand: "node verify.cjs" }) };
        case "execute": {
          // This pre-existing screenshot must be removed before the command runs.
          const dir = path.join(req.workdir, ".remio", "proofs", "round-" + req.round);
          mkdirSync(dir, { recursive: true });
          writeFileSync(path.join(dir, "old.png"), png);
          writeFileSync(path.join(req.workdir, "verify.cjs"), [
            "const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');",
            "const {REMIO_PROOF_DIR: dir, REMIO_PROOF_MANIFEST: manifest, REMIO_ROUND, REMIO_THREAD_ID} = process.env;",
            "const round = Number(REMIO_ROUND);",
            "assert.equal(round, " + req.round + ");",
            "assert.equal(REMIO_THREAD_ID, " + JSON.stringify(req.threadId) + ");",
            "assert.equal(dir, path.resolve('.remio', 'proofs', 'round-' + round));",
            "assert.equal(manifest, path.join(dir, 'manifest.json'));",
            "assert.deepEqual(fs.readdirSync(dir), []);",
            "const png = Buffer.from('" + png.toString("base64") + "', 'base64');",
            "const write = (name, data) => fs.writeFileSync(path.join(dir, name), data);",
            "const list = (artifacts, version = round) => fs.writeFileSync(manifest, JSON.stringify({round: version, artifacts}));",
            script,
          ].join("\n"));
          return { outputText: "准备验收" };
        }
        case "supervise": return { outputText: JSON.stringify({ action: "proceed_verify", reason: "完成" }) };
        case "review": return { outputText: JSON.stringify({ passed: true, findings: [], humanSummary: "已核对",
          doneCheckResults: options.reviewRefs && [{ index: 0, check: "页面布局", passed: true, evidence: "对照截图", proofRefs: options.reviewRefs() }] }) };
        default: throw new Error("Unexpected stage " + req.stage);
      }
    },
    async cleanupThread() {},
  } });
  const initial = await orchestrator.createThread({ projectPath, prompt: "浏览器验收", executionMode: "auto",
    createDirIfMissing: true, initGitIfMissing: options.git });
  const thread = await orchestrator.waitForIdle(initial.id);
  return { thread, projectPath, store, orchestrator, statuses, calls };
}

function reviewPacket(thread: ThreadRecord) {
  return JSON.parse(readFileSync(path.join(thread.workdir, ".remio", "inputs", "review-round-" + thread.rounds + ".json"), "utf8"));
}

test("manifest proofs are served byte-for-byte before and after worktree archival", async t => {
  const { thread, store, orchestrator, projectPath } = await runVerification(t, `
    write('page.png', png);
    write('page.jpeg', Buffer.from('${jpegBase64}', 'base64'));
    write('report.md', '# 浏览器报告');
    write('result.json', '{"passed":true}');
    write('browser.log', 'page loaded');
    list([
      {kind:'screenshot', path:'page.png', label:'页面'},
      {kind:'screenshot', path:path.join(dir,'page.png')},
      {kind:'screenshot', path:'page.jpeg'},
      {kind:'report', path:'report.md'}, {kind:'report', path:'result.json'}, {kind:'log', path:'browser.log'}
    ]);
  `, { git: true });
  assert.equal(thread.status, "ready_to_merge", thread.error ?? undefined);
  assert.deepEqual(reviewPacket(thread).proofArtifacts, thread.proofArtifacts);
  assert.deepEqual(reviewPacket(thread).proofIssues, []);
  assert.equal(thread.proofArtifacts.find(a => a.label === "页面")?.kind, "screenshot");
  const dir = path.join(thread.workdir, ".remio", "proofs", "round-1");
  const expected: [string, string, string, Buffer][] = [
    ["page.png", "screenshot", "image/png", png],
    ["page.jpeg", "screenshot", "image/jpeg", Buffer.from(jpegBase64, "base64")],
    ["report.md", "report", "text/markdown; charset=utf-8", Buffer.from("# 浏览器报告")],
    ["result.json", "report", "application/json; charset=utf-8", Buffer.from('{"passed":true}')],
    ["browser.log", "log", "text/plain; charset=utf-8", Buffer.from("page loaded")],
  ];
  assert.equal(thread.proofArtifacts.length, expected.length + 1);
  const server = createRemioServer({ store, orchestrator });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  async function checkResponses() {
    for (const [name, kind, mime, bytes] of expected) {
      const index = thread.proofArtifacts.findIndex(a => a.path === path.join(dir, name));
      assert.equal(thread.proofArtifacts[index]?.kind, kind, name);
      // The synchronous Git merge between batches can outlast an idle HTTP connection.
      const res = await fetch(base + "/api/threads/" + thread.id + "/proofs/" + index, { headers: { Connection: "close" } });
      assert.equal(res.status, 200, name);
      assert.equal(res.headers.get("content-type"), mime);
      assert.equal(res.headers.get("x-content-type-options"), "nosniff");
      assert.deepEqual(Buffer.from(await res.arrayBuffer()), bytes);
    }
  }
  await checkResponses();
  const merged = await orchestrator.mergeThread(thread.id);
  assert.equal(merged.thread.status, "merged", merged.merge.message);
  assert.equal(existsSync(thread.workdir), false);
  const metadata = path.join(thread.workdir, ".remio");
  const archive = path.join(projectPath, ".remio", "threads", thread.id);
  assert.deepEqual(merged.thread.proofArtifacts.map(a => a.path),
    thread.proofArtifacts.map(a => path.join(archive, path.relative(metadata, a.path))));
  await checkResponses();
});

test("automatic scanning registers only valid current files and reports rejected images", async t => {
  const { thread } = await runVerification(t, `
    fs.mkdirSync(path.join(dir, 'pages'));
    write('pages/page.webp', Buffer.from('UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoCAAIAAgA0JaQAA3AA/vv9UAA=', 'base64'));
    write('notes.log', 'notes');
    write('bad.png', 'invalid');
    write('ignored.bin', 'unused');
  `);
  assert.equal(thread.status, "ready_to_merge", thread.error ?? undefined);
  const packet = reviewPacket(thread);
  assert.deepEqual(packet.proofArtifacts, thread.proofArtifacts);
  assert.deepEqual(thread.proofArtifacts.map(a => [a.kind, path.basename(a.path)]).sort(),
    [["log", "round-1.json"], ["report", "notes.log"], ["screenshot", "page.webp"]]);
  assert.match(packet.proofIssues.join("\n"), /bad\.png.*图片文件头无效/);
});

const invalidCases = [
  ["missing file", "list([{kind:'screenshot',path:'missing.png'}]);", /missing\.png/],
  ["fake PNG", "write('bad.png','fake'); list([{kind:'screenshot',path:'bad.png'}]);", /图片文件头无效/],
  ["empty PNG", "write('empty.png','');", /非空常规文件/],
  ["out-of-directory path", "write('../outside.png',png); list([{kind:'screenshot',path:'../outside.png'}]);", /路径越界/],
  ["linked external directory", `
    const outside = path.resolve('outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside,'page.png'),png);
    fs.symlinkSync(outside,path.join(dir,'link'),'junction');
    list([{kind:'screenshot',path:'link/page.png'}]);
  `, /路径越界/],
  ["stale manifest", "write('page.png',png); list([{kind:'screenshot',path:'page.png'}],round-1);", /陈旧清单/],
  ["malformed manifest", "write('page.png',png); fs.writeFileSync(manifest,'{}');", /缺少 artifacts 数组/],
  ["report alone", "write('result.md','ok');", /缺少有效浏览器截图/],
] as const;

for (const [name, script, diagnostic] of invalidCases) {
  test(name + " blocks required browser proof even when the verifier exits zero", async t => {
    const { thread, calls, statuses } = await runVerification(t, script);
    assert.equal(thread.status, "blocked_on_human", thread.error ?? undefined);
    assert.equal(thread.lastSnapshot?.verifyExitCode, 0, thread.lastSnapshot?.verifyOutputTail);
    assert.ok(!thread.proofArtifacts.some(a => a.kind === "screenshot"));
    const event = thread.timeline.find(e => e.kind === "verify");
    assert.equal(event?.stage, "verifying");
    assert.match(event.title, /缺少截图证据/);
    assert.match(event.detail!, diagnostic);
    assert.ok(!calls.some(c => c.stage === "review"));
    assert.ok(!statuses.includes("reviewing") && !statuses.includes("ready_to_merge"));
  });
}

test("a previous round's valid screenshot cannot satisfy a retry", async t => {
  const { thread, calls, statuses } = await runVerification(t, `
    if (round === 1) { write('page.png',png); process.exitCode = 1; }
  `, { maxRounds: 3 });
  assert.equal(thread.status, "blocked_on_human", thread.error ?? undefined);
  assert.equal(thread.lastSnapshot?.verifyExitCode, 0);
  assert.equal(thread.rounds, 3);
  assert.deepEqual(thread.proofArtifacts.filter(a => a.kind === "screenshot").map(a => path.basename(path.dirname(a.path))), ["round-1"]);
  assert.match(calls.find(c => c.stage === "execute" && c.round === 3)!.prompt, /缺少有效浏览器截图/);
  assert.match(calls.find(c => c.stage === "execute" && c.round === 3)!.prompt, /只检查验收脚本/);
  assert.match(thread.timeline.at(-1)!.summary, /缺少有效浏览器截图/);
  assert.ok(!statuses.includes("reviewing") && !statuses.includes("ready_to_merge"));
});

test("two missing screenshots request a corrected verifier instead of exhausting the worker budget", async t => {
  const { thread, calls, orchestrator, projectPath } = await runVerification(t, "write('log.txt', 'static');", { maxRounds: 6 });
  assert.equal(thread.status, "blocked_on_human");
  assert.equal(thread.rounds, 2);
  assert.match(thread.timeline.at(-1)!.title, /连续两次未产出截图/);
  writeFileSync(path.join(projectPath, "capture.cjs"), "require('node:fs').writeFileSync(require('node:path').join(process.env.REMIO_PROOF_DIR,'page.png'),Buffer.from('" + png.toString("base64") + "','base64'))");
  await orchestrator.answerHumanBlock(thread.id, { verifyCommand: "node verify.cjs && node capture.cjs" });
  const ready = await orchestrator.waitForIdle(thread.id);
  assert.equal(ready.status, "ready_to_merge", ready.error ?? undefined);
  assert.equal(calls.filter(c => c.stage === "execute").length, 2);
  assert.equal(calls.filter(c => c.stage === "review").length, 1);
});

test("resuming review rechecks its registered screenshot before admitting the reviewer", async t => {
  const { thread, store, orchestrator, statuses } = await runVerification(t, "write('page.png', png);");
  assert.equal(thread.status, "ready_to_merge");
  writeFileSync(thread.proofArtifacts.find(a => a.kind === "screenshot")!.path, "invalid");
  store.updateThread(thread.id, { status: "reviewing" });
  const start = statuses.length;
  await orchestrator.resumeThread(thread.id);
  const resumed = await orchestrator.waitForIdle(thread.id);
  assert.equal(resumed.status, "blocked_on_human");
  assert.match(resumed.timeline.at(-1)!.summary, /缺少有效浏览器截图/);
  assert.ok(!statuses.slice(start).some(status => status === "reviewing" || status === "ready_to_merge"));
});

test("a mistaken citation recovers at review without a second worker or verification", async t => {
  let refs = ["old.png"];
  const { thread, orchestrator, calls } = await runVerification(t, "write('page.png', png);", {
    maxRounds: 3, reviewRefs: () => refs,
  });
  assert.equal(thread.status, "failed");
  assert.equal(thread.interruptedStage, "reviewing");
  assert.match(thread.error!, /proofRefs/);
  refs = ["page.png"];
  await orchestrator.resumeThread(thread.id);
  const resumed = await orchestrator.waitForIdle(thread.id);
  assert.equal(resumed.status, "ready_to_merge", resumed.error ?? undefined);
  assert.equal(calls.filter(c => c.stage === "execute").length, 1);
  assert.equal(calls.filter(c => c.stage === "review").length, 2);
  assert.equal(resumed.timeline.filter(e => e.kind === "verify").length, 1);
});
