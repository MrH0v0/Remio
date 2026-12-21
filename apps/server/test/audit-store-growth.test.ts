import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { RemioStore } from "../src/store.ts";
import type { ThreadRecord, TimelineEvent } from "../src/types.ts";

const at = "2026-12-01T00:00:00.000Z";

function event(index: number): TimelineEvent {
  return { id: String(index).padStart(4, "0"), at, stage: "executing", kind: "info", actor: "worker", title: "进度", summary: "等长记录" };
}

function thread(id: string): ThreadRecord {
  return {
    id, projectId: "project", title: id, prompt: "", workspaceMode: "worktree", executionMode: "auto",
    modelPreference: "auto", status: "executing", workdir: "", branchName: null, baseBranch: null,
    activeAgent: null, autoloopRuleName: null, pendingCardId: null, mandate: null, carbonNotes: null,
    rounds: 1, maxRounds: 3, lastSnapshot: null, lastReview: null, proofArtifacts: [], timeline: [],
    createdAt: at, updatedAt: at, error: null,
  };
}

function fixture(t: TestContext, archived = 0) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "remio 状态增长 "));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "state.json");
  const archives = Array.from({ length: archived }, (_, i) => ({
    ...thread("archive-" + i), status: "merged", timeline: Array.from({ length: 10 }, (_, j) => event(j)),
  }));
  // Legacy snapshots have no watermark, councils or night shifts.
  fs.writeFileSync(file, "\uFEFF" + JSON.stringify({ projects: [], threads: [...archives, thread("active")] }));
  return { dir, file, log: file + ".ndjson", archives, store: new RemioStore(file) };
}

test("1,000 equal events have the same journal write cost with 10 or 300 archived threads", t => {
  const append = t.mock.method(fs, "appendFileSync");
  const rename = t.mock.method(fs, "renameSync");
  function measure(archived: number) {
    const { store, file, log, archives } = fixture(t, archived);
    const expected = Array.from({ length: 1000 }, (_, i) => event(i));
    const start = performance.now();
    const checkpoints: number[] = [];
    let previousCount = rename.mock.callCount();
    for (const [i, entry] of expected.entries()) {
      store.appendTimeline("active", entry);
      if (rename.mock.callCount() > previousCount) {
        checkpoints.push(i + 1);
        previousCount = rename.mock.callCount();
      }
    }
    const sizes = append.mock.calls.filter(call => call.arguments[0] === log)
      .map(call => Buffer.byteLength(call.arguments[1] as Buffer));
    const total = sizes.reduce((sum, length) => sum + length, 0);
    t.diagnostic(`${archived} archives: ${total} appended bytes, ${checkpoints.length} checkpoints, ${Math.round(performance.now() - start)} ms`);
    assert.deepEqual(checkpoints, [256, 512, 768]);
    assert.equal(sizes.length, 1000 - checkpoints.length);
    // Only the decimal sequence number grows between the first and last records.
    assert.ok(Math.max(...sizes) - Math.min(...sizes) <= 3);
    assert.ok(Math.max(...sizes) < 512);
    const restored = new RemioStore(file);
    assert.deepEqual(restored.getThread("active")?.timeline, expected);
    assert.deepEqual(restored.listThreads().filter(t => t.id !== "active"), archives);
    return sizes;
  }
  assert.deepEqual(measure(10), measure(300));
});

test("byte-budget checkpoint recovers on either side of the snapshot rename", t => {
  const { file, log, store } = fixture(t);
  const a = { ...event(1), detail: "a".repeat(600 * 1024) };
  const b = { ...event(2), detail: "b".repeat(600 * 1024) };
  store.appendTimeline("active", a);
  const oldLog = fs.readFileSync(log);
  const observed: string[][] = [];
  store.subscribe(() => observed.push(new RemioStore(file).getThread("active")!.timeline.map(e => e.id)));

  const fail = t.mock.method(fs, "renameSync", () => { throw new Error("snapshot replacement failed"); });
  assert.throws(() => store.appendTimeline("active", b), /snapshot replacement failed/);
  assert.deepEqual(store.getThread("active")?.timeline, [a]);
  assert.deepEqual(new RemioStore(file).getThread("active")?.timeline, [a]);
  assert.deepEqual(fs.readFileSync(log), oldLog);
  assert.deepEqual(observed, []);
  fail.mock.restore();

  // Keep the exact old journal on disk, as if the process exited immediately after rename.
  const remove = fs.rmSync;
  const lock = t.mock.method(fs, "rmSync", (target: fs.PathLike, options?: fs.RmOptions) => {
    if (target === log) throw new Error("old journal locked");
    remove(target, options);
  });
  store.appendTimeline("active", b);
  assert.deepEqual(observed, [[a.id, b.id]]);
  assert.deepEqual(fs.readFileSync(log), oldLog);
  lock.mock.restore();
  const restored = new RemioStore(file);
  assert.deepEqual(restored.getThread("active")?.timeline, [a, b]);
  restored.appendTimeline("active", event(3));
  assert.deepEqual(new RemioStore(file).getThread("active")?.timeline, [a, b, event(3)]);
});

test("a torn UTF-8 tail is discarded before retry; complete corrupt or missing records are reported", t => {
  const { file, log, store } = fixture(t);
  store.appendTimeline("active", event(1));
  const first = fs.readFileSync(log);
  fs.appendFileSync(log, Buffer.from('{"seq":2,"title":"中').subarray(0, -1));
  const restored = new RemioStore(file);
  assert.deepEqual(restored.getThread("active")?.timeline, [event(1)]);
  restored.appendTimeline("active", event(2));
  assert.deepEqual(new RemioStore(file).getThread("active")?.timeline, [event(1), event(2)]);
  const second = fs.readFileSync(log).subarray(first.length);
  fs.appendFileSync(log, "{broken}\n");
  assert.throws(() => new RemioStore(file), SyntaxError);
  fs.writeFileSync(log, second);
  assert.throws(() => new RemioStore(file), /sequence/);
});

test("a partial append failure leaves memory, subscribers and restart at the prior commit", t => {
  const { file, store } = fixture(t);
  store.appendTimeline("active", event(1));
  const before = store.getThread("active");
  const seen: string[] = [];
  store.subscribe(e => seen.push(e.type));
  const append = fs.appendFileSync;
  const fail = t.mock.method(fs, "appendFileSync", (file: fs.PathLike, data: Buffer) => {
    append(file, data.subarray(0, 16));
    throw new Error("disk full");
  });
  assert.throws(() => store.updateThread("active", { title: "unsaved" }), /disk full/);
  assert.deepEqual(seen, []);
  assert.deepEqual(store.getThread("active"), before);
  assert.deepEqual(new RemioStore(file).getThread("active"), before);
  fail.mock.restore();
  store.updateThread("active", { title: "saved" });
  assert.deepEqual(seen, ["thread.updated"]);
  assert.deepEqual(new RemioStore(file).getThread("active"), store.getThread("active"));
});

test("BOM snapshot plus save, clear, proof and delete replay with isolated inputs and results", t => {
  const { store, file, log } = fixture(t);
  assert.deepEqual(store.getThread("active"), thread("active"));
  assert.deepEqual(store.listCouncils(), []);
  assert.deepEqual(store.listNightShifts(), []);
  const input = thread("new");
  input.interruptedStage = "reviewing";
  input.timeline.push({ ...event(1), detail: "old timeline marker" });
  const saved = store.saveThread(input);
  input.timeline.length = 0;
  saved.timeline.length = 0;
  store.subscribe(e => { if (e.type === "thread.updated") e.thread.timeline.length = 0; });
  store.updateThread("new", { interruptedStage: undefined });
  const proof = { kind: "report" as const, label: "first proof", path: "out.txt", createdAt: at };
  store.addProofArtifact("new", proof);
  store.addProofArtifact("new", { ...proof, label: "second proof" });
  const lines = fs.readFileSync(log, "utf8").trimEnd().split("\n");
  assert.equal(lines.length, 4);
  assert.ok(lines.slice(1).every(line => !line.includes("old timeline marker")));
  assert.ok(!lines[3].includes("first proof"));
  const reopened = new RemioStore(file);
  const recovered = reopened.getThread("new")!;
  assert.deepEqual(recovered, store.getThread("new"));
  assert.equal(recovered.interruptedStage, undefined);
  assert.equal(recovered.timeline[0].detail, "old timeline marker");
  assert.deepEqual(recovered.proofArtifacts.map(p => p.label), ["first proof", "second proof"]);
  assert.deepEqual(reopened.deleteThread("new"), recovered);
  assert.equal(new RemioStore(file).getThread("new"), undefined);
});

test("migration checkpoints source journal and subsequent writes follow the external snapshot", t => {
  const { dir, file, log } = fixture(t);
  const home = path.join(dir, "external");
  t.mock.method(os, "homedir", () => home);
  const project = path.join(dir, "project");
  fs.mkdirSync(project);
  const source = path.join(project, path.basename(file));
  fs.copyFileSync(file, source);
  const store = new RemioStore(source);
  store.appendTimeline("active", event(1));
  const oldLog = fs.readFileSync(path.join(project, path.basename(log)));
  const oldBase = fs.readFileSync(source);
  const fail = t.mock.method(fs, "renameSync", () => { throw new Error("cannot move snapshot"); });
  assert.throws(() => store.keepStateOutside(project), /cannot move snapshot/);
  assert.deepEqual(new RemioStore(source).getThread("active")?.timeline, [event(1)]);
  fail.mock.restore();
  store.keepStateOutside(project);
  assert.deepEqual(new RemioStore(source).getThread("active")?.timeline, [event(1)]);
  store.appendTimeline("active", event(2));
  assert.deepEqual(new RemioStore(source).getThread("active")?.timeline, [event(1), event(2)]);
  assert.deepEqual(fs.readFileSync(source), oldBase);
  assert.deepEqual(fs.readFileSync(path.join(project, path.basename(log))), oldLog);
});
