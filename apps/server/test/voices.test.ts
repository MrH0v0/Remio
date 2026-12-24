import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { RemioOrchestrator } from "../src/orchestrator.ts";
import { createRemioServer } from "../src/server.ts";
import { RemioStore } from "../src/store.ts";
import type { CouncilRecord, NightShiftRecord, ThreadRecord, VoiceCueEvent } from "../src/types.ts";
import { VOICE_SLOTS, VoiceManager, attachVoiceCueWatcher } from "../src/voices.ts";

function makeThread(overrides: Partial<ThreadRecord> = {}): ThreadRecord {
  const now = new Date().toISOString();
  return {
    id: overrides.id ?? "t-1",
    projectId: "p-1",
    title: "测试任务",
    prompt: "完成任务",
    workspaceMode: "worktree",
    executionMode: "approve-plan",
    modelPreference: "auto",
    status: "queued",
    workdir: "C:/tmp/repo",
    branchName: "remio/t-1",
    baseBranch: "main",
    activeAgent: null,
    autoloopRuleName: null,
    pendingCardId: null,
    mandate: null,
    carbonNotes: null,
    rounds: 0,
    maxRounds: 4,
    lastSnapshot: null,
    lastReview: null,
    proofArtifacts: [],
    timeline: [],
    createdAt: now,
    updatedAt: now,
    error: null,
    ...overrides,
  };
}

function makeNightShift(overrides: Partial<NightShiftRecord> = {}): NightShiftRecord {
  const now = new Date().toISOString();
  return {
    id: overrides.id ?? "ns-1",
    projectId: "p-1",
    title: "过夜批次",
    goal: "批量重构",
    baseBranch: "main",
    integrationBranch: "remio/ns-1",
    integrationWorkdir: "C:/tmp/ns-1",
    autoStart: false,
    modelPreference: "auto",
    maxItems: 5,
    maxHours: 6,
    deadlineAt: null,
    maxConsecutiveFailures: 2,
    consecutiveFailures: 0,
    status: "planning",
    pauseReason: null,
    currentItemIndex: null,
    items: [],
    reportPath: null,
    morningSummary: null,
    createdAt: now,
    updatedAt: now,
    startedAt: null,
    finishedAt: null,
    error: null,
    ...overrides,
  };
}

function makeCouncil(overrides: Partial<CouncilRecord> = {}): CouncilRecord {
  const now = new Date().toISOString();
  return {
    id: overrides.id ?? "c-1",
    projectId: "p-1",
    title: "架构刺探",
    question: "要不要拆分模块",
    status: "running",
    evidenceSummary: "",
    round1: [],
    round2: [],
    synthesis: null,
    error: null,
    createdAt: now,
    updatedAt: now,
    finishedAt: null,
    ...overrides,
  };
}

test("VoiceManager detects dropped files, replaces extensions cleanly, and persists settings", t => {
  const dir = mkdtempSync(path.join(tmpdir(), "remio-voices-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));

  const manager = new VoiceManager({ dir });
  const initial = manager.getState();
  assert.equal(initial.slots.length, VOICE_SLOTS.length);
  assert.equal(initial.slots.every(slot => !slot.hasFile && slot.enabled), true);
  assert.equal(initial.settings.enabled, true);

  // Drop an mp3 directly on disk as the user would from ElevenLabs.
  const dropped = path.join(dir, "task_ready.mp3");
  writeFileSync(dropped, Buffer.from("ID3-mock-mp3"));
  const afterDrop = manager.getState().slots.find(slot => slot.id === "task_ready")!;
  assert.equal(afterDrop.hasFile, true);
  assert.equal(afterDrop.filename, "task_ready.mp3");
  assert.ok(afterDrop.audioUrl?.startsWith("/api/voices/task_ready/audio?v="));

  // Uploading a wav for the same slot removes the stale mp3 so there is no ambiguity.
  const saved = manager.saveSlotAudio("task_ready", Buffer.from("RIFF-mock-wav"), ".wav");
  assert.equal(saved.filename, "task_ready.wav");
  assert.equal(existsSync(dropped), false);
  assert.equal(existsSync(path.join(dir, "task_ready.wav")), true);

  // Settings update persists across manager instances.
  manager.updateSettings({ volume: 0.6, fallbackTone: false, disabledSlots: ["plan_approval"] });
  const reloaded = new VoiceManager({ dir }).getState();
  assert.equal(reloaded.settings.volume, 0.6);
  assert.equal(reloaded.settings.fallbackTone, false);
  assert.deepEqual(reloaded.settings.disabledSlots, ["plan_approval"]);
  assert.equal(reloaded.slots.find(slot => slot.id === "plan_approval")?.enabled, false);

  const cleared = manager.deleteSlotAudio("task_ready");
  assert.equal(cleared.hasFile, false);
  assert.equal(cleared.audioUrl, null);
});

test("attachVoiceCueWatcher emits exact cues on transitions, ignores noise, and prefers host playback for configured slots", t => {
  const root = mkdtempSync(path.join(tmpdir(), "remio-voice-watch-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));

  const store = new RemioStore(path.join(root, "state.json"));
  // Seed pre-existing completed thread before attaching watcher; must not fire on boot.
  store.saveThread(makeThread({ id: "t-old", status: "ready_to_merge" }));

  const hostPlays: Array<{ filePath: string; volume: number }> = [];
  const voicesDir = path.join(root, "voices");
  const voices = new VoiceManager({
    dir: voicesDir,
    playHostFile: (filePath, volume) => hostPlays.push({ filePath, volume }),
  });
  voices.saveSlotAudio("task_ready", Buffer.from("ID3-ready"), ".mp3");

  let sseClients = 1;
  const cues: VoiceCueEvent[] = [];
  const unsubEvents = store.subscribe(event => {
    if (event.type === "voice.cue") cues.push(event.cue);
  });
  const detach = attachVoiceCueWatcher(store, voices, () => sseClients);
  t.after(() => {
    detach();
    unsubEvents();
  });

  // Renaming existing ready_to_merge thread must not re-fire.
  store.updateThread("t-old", { title: "改个名" });
  assert.equal(cues.length, 0);

  // Normal single thread lifecycle.
  store.saveThread(makeThread({ id: "t-live", status: "queued" }));
  store.updateThread("t-live", { status: "planning" });
  store.updateThread("t-live", { status: "awaiting_approval" });
  store.updateThread("t-live", { title: "审批前改名" });
  store.updateThread("t-live", { status: "executing" });
  store.updateThread("t-live", { status: "blocked_on_human" });
  store.updateThread("t-live", { status: "reviewing" });
  store.updateThread("t-live", { status: "ready_to_merge" });
  assert.deepEqual(
    cues.map(c => c.slot),
    ["plan_approval", "human_needed", "task_ready"],
  );
  assert.ok(cues[2].audioUrl?.startsWith("/api/voices/task_ready/audio?v="));
  // Configured slot plays directly on host even while SSE tab is connected, and marks handledByHost=true.
  assert.equal(cues[0].handledByHost, false);
  assert.equal(cues[2].handledByHost, true);
  assert.equal(hostPlays.length, 1);
  assert.equal(path.basename(hostPlays[0].filePath), "task_ready.mp3");

  // Manual cancel must NOT trigger task_failed; real failure MUST trigger task_failed.
  store.saveThread(makeThread({ id: "t-cancel", status: "executing" }));
  store.updateThread("t-cancel", { status: "failed", error: "用户已取消线程" });
  store.saveThread(makeThread({ id: "t-fail", status: "executing" }));
  store.updateThread("t-fail", { status: "failed", error: "验收失败" });
  assert.deepEqual(cues.map(c => c.slot).slice(-1), ["task_failed"]);

  // Child thread belonging to Night Shift must NOT trigger individual thread voices.
  store.saveThread(makeThread({ id: "t-child", nightShiftId: "ns-1", status: "executing" }));
  store.updateThread("t-child", { status: "ready_to_merge" });
  assert.equal(cues.filter(c => c.entityId === "t-child").length, 0);

  // Night shift lifecycle: manual pause ignored, circuit breaker pause & completion fire.
  store.saveNightShift(makeNightShift({ id: "ns-manual", status: "awaiting_approval" }));
  store.saveNightShift(makeNightShift({ id: "ns-1", status: "planning" }));
  store.updateNightShift("ns-1", { status: "awaiting_approval" });
  store.updateNightShift("ns-1", { status: "running" });
  store.updateNightShift("ns-1", { status: "paused", pauseReason: "已手动暂停" });
  store.updateNightShift("ns-1", { status: "running", pauseReason: null });
  store.updateNightShift("ns-1", { status: "paused", pauseReason: "连续失败达到熔断上限" });
  store.updateNightShift("ns-1", { status: "running", pauseReason: null });
  store.updateNightShift("ns-1", { status: "completed" });
  assert.deepEqual(
    cues.filter(c => c.entityKind === "night_shift").map(c => c.slot),
    ["plan_approval", "nightshift_paused", "nightshift_completed"],
  );

  // Council completed & failed.
  store.saveCouncil(makeCouncil({ id: "c-ok", status: "running" }));
  store.updateCouncil("c-ok", { status: "completed" });
  store.saveCouncil(makeCouncil({ id: "c-bad", status: "running" }));
  store.updateCouncil("c-bad", { status: "failed", error: "超时" });
  assert.deepEqual(
    cues.filter(c => c.entityKind === "council").map(c => c.slot),
    ["council_completed", "task_failed"],
  );

  // Disabling hostFallback leaves playback to browser and sets handledByHost=false.
  voices.updateSettings({ hostFallback: false });
  store.saveThread(makeThread({ id: "t-browser-only", status: "reviewing" }));
  store.updateThread("t-browser-only", { status: "ready_to_merge" });
  assert.equal(hostPlays.length, 1);
  assert.equal(cues.at(-1)?.handledByHost, false);

  // Re-enabling hostFallback plays again even with SSE disconnected.
  voices.updateSettings({ hostFallback: true });
  sseClients = 0;
  store.saveThread(makeThread({ id: "t-bg", status: "reviewing" }));
  store.updateThread("t-bg", { status: "ready_to_merge" });
  assert.equal(hostPlays.length, 2);
  assert.equal(path.basename(hostPlays[1].filePath), "task_ready.mp3");

  // Disabled global setting prevents host playback.
  voices.updateSettings({ enabled: false });
  store.saveThread(makeThread({ id: "t-muted", status: "reviewing" }));
  store.updateThread("t-muted", { status: "ready_to_merge" });
  assert.equal(hostPlays.length, 2);
});

test("HTTP /api/voices upload, fetch, settings update, delete, and SSE voice.cue stream", async t => {
  const root = mkdtempSync(path.join(tmpdir(), "remio-voice-http-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));

  const store = new RemioStore(path.join(root, "state.json"));
  const orchestrator = new RemioOrchestrator({
    store,
    runner: {
      async runStage() { return { outputText: "{}" }; },
      async cleanupThread() {},
    },
  });
  const hostPlays: Array<{ filePath: string; volume: number }> = [];
  const voices = new VoiceManager({
    dir: path.join(root, "voices"),
    playHostFile: (filePath, volume) => hostPlays.push({ filePath, volume }),
  });
  const server = createRemioServer({ store, orchestrator, voices });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;

  // Initial list
  const listRes = await fetch(base + "/api/voices");
  assert.equal(listRes.status, 200);
  const initial = await listRes.json() as { slots: Array<{ id: string; hasFile: boolean }> };
  assert.equal(initial.slots.length, 7);

  // 404 before upload
  assert.equal((await fetch(base + "/api/voices/task_ready/audio")).status, 404);
  assert.equal((await fetch(base + "/api/voices/unknown_slot/audio")).status, 404);

  // Upload mp3
  const payload = Buffer.from("ID3-elevenlabs-audio");
  const putRes = await fetch(base + "/api/voices/task_ready/audio", {
    method: "PUT",
    headers: { "Content-Type": "audio/mpeg", "X-Audio-Filename": encodeURIComponent("完成提醒.mp3") },
    body: payload,
  });
  assert.equal(putRes.status, 200);
  const putBody = await putRes.json() as { slot: { hasFile: boolean; filename: string } };
  assert.equal(putBody.slot.hasFile, true);
  assert.equal(putBody.slot.filename, "task_ready.mp3");

  // Stream uploaded audio back
  const audioRes = await fetch(base + "/api/voices/task_ready/audio");
  assert.equal(audioRes.status, 200);
  assert.equal(audioRes.headers.get("content-type"), "audio/mpeg");
  assert.equal(audioRes.headers.get("cache-control"), "no-store");
  assert.deepEqual(Buffer.from(await audioRes.arrayBuffer()), payload);

  // Reject unsupported extension
  const badRes = await fetch(base + "/api/voices/task_ready/audio", {
    method: "PUT",
    headers: { "Content-Type": "text/plain", "X-Audio-Filename": "notes.txt" },
    body: "nope",
  });
  assert.equal(badRes.status, 400);

  // Patch settings
  const patchRes = await fetch(base + "/api/voices/settings", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ volume: 0.7, hostFallback: false }),
  });
  assert.equal(patchRes.status, 200);
  const patched = await patchRes.json() as { settings: { volume: number; hostFallback: boolean } };
  assert.equal(patched.settings.volume, 0.7);
  assert.equal(patched.settings.hostFallback, false);

  // Explicit host play endpoint triggers playback even if hostFallback is disabled.
  const playRes = await fetch(base + "/api/voices/task_ready/play", { method: "POST" });
  assert.equal(playRes.status, 200);
  assert.equal(hostPlays.length, 1);
  assert.equal((await fetch(base + "/api/voices/plan_approval/play", { method: "POST" })).status, 400);

  // Verify live SSE emits voice.cue when thread enters ready_to_merge
  const abort = new AbortController();
  t.after(() => abort.abort());
  const sse = await fetch(base + "/api/events", { signal: abort.signal });
  const reader = sse.body!.getReader();
  const decoder = new TextDecoder();
  assert.equal(decoder.decode((await reader.read()).value), ": connected\n\n");

  store.saveThread(makeThread({ id: "t-sse", status: "reviewing", title: "SSE语音测试" }));
  store.updateThread("t-sse", { status: "ready_to_merge" });

  let frames = "";
  while (!frames.includes("event: voice.cue\ndata:") || !frames.endsWith("\n\n")) {
    const chunk = await reader.read();
    assert.equal(chunk.done, false);
    frames += decoder.decode(chunk.value, { stream: true });
  }
  const cueFrame = frames.split("\n\n").find(frame => frame.startsWith("event: voice.cue"))!;
  const parsed = JSON.parse(cueFrame.split("\ndata: ")[1]) as { cue: VoiceCueEvent };
  assert.equal(parsed.cue.slot, "task_ready");
  assert.equal(parsed.cue.entityId, "t-sse");
  assert.equal(parsed.cue.handledByHost, false);
  assert.ok(parsed.cue.audioUrl?.startsWith("/api/voices/task_ready/audio?v="));

  // Delete audio
  const delRes = await fetch(base + "/api/voices/task_ready/audio", { method: "DELETE" });
  assert.equal(delRes.status, 200);
  assert.equal((await fetch(base + "/api/voices/task_ready/audio")).status, 404);
});
