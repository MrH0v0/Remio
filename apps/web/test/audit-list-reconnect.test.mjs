import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const src = new URL("../src/", import.meta.url).href;
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.startsWith(src) && specifier.startsWith(".")) {
      for (const ext of [".ts", ".tsx"]) {
        const file = new URL(specifier + ext, context.parentURL);
        if (existsSync(file)) return next(file.href, context);
      }
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    if (!url.startsWith(src) || !/\.tsx?$/.test(url)) return next(url, context);
    const fileName = fileURLToPath(url);
    const { outputText } = ts.transpileModule(readFileSync(fileName, "utf8"), {
      fileName,
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.ReactJSX },
    });
    return { format: "module", source: outputText, shortCircuit: true };
  },
});
const { createAppSyncController, reconcileEntitySnapshot } = await import("../src/App.tsx");
hooks.deregister();

const lists = { projects: "projects", threads: "threads", nightShifts: "listNightShifts", councils: "listCouncils" };
const endpoints = [...Object.values(lists), "health", "autoloopState", "usageAnalytics"];

function harness() {
  const requests = {};
  const api = Object.fromEntries(endpoints.map(name => [name, () => {
    const request = Promise.withResolvers();
    requests[name] = request;
    return request.promise;
  }]));
  const state = {
    projects: [], threads: [], nightShifts: [], councils: [], view: { kind: "composer" },
    health: null, autoloop: null, usage: null, usageLoading: false, autoloopLoading: false,
  };
  const ui = {};
  for (const key of Object.keys(state)) {
    ui["set" + key[0].toUpperCase() + key.slice(1)] = value => {
      state[key] = typeof value === "function" ? value(state[key]) : value;
    };
  }
  const errors = [];
  const sync = createAppSyncController(api, { ...ui, pushToast: message => errors.push(message) });
  function loadAll(silent = false) {
    sync.loadAll(silent);
    return { ...requests }; // Capture this generation's deferred requests.
  }
  return { state, sync, requests, loadAll, errors };
}

function resolveLists(round, rows) {
  for (const [list, endpoint] of Object.entries(lists)) {
    round[endpoint].resolve({ [list]: rows.map(row => ({ ...row })) });
  }
}

const snapshot = [{ id: "change", version: 0 }, { id: "remove" }, { id: "untouched" }];

function publishChanges(sync) {
  for (const list of Object.keys(lists)) {
    sync[list].upsert({ id: "change", version: 1 });
    sync[list].upsert({ id: "created" });
    sync[list].remove("remove");
  }
}

function checkChanges(state) {
  for (const list of Object.keys(lists)) {
    assert.deepEqual(Object.fromEntries(state[list].map(row => [row.id, row])), {
      change: { id: "change", version: 1 }, created: { id: "created" }, untouched: { id: "untouched" },
    }, list);
  }
}

for (const phase of ["initial load", "reconnect"]) {
  for (const eventsFirst of [true, false]) {
    test(phase + (eventsFirst ? " merges events before list replies" : " retains events after list replies"), async () => {
      const h = harness();
      if (phase === "reconnect") {
        const first = h.loadAll();
        resolveLists(first, [{ id: "offline-delete" }]);
        first.health.resolve({ online: true });
        first.autoloopState.resolve({ connected: true });
        first.usageAnalytics.resolve({ cost: 0 });
        await flush();
      }
      const round = h.loadAll(phase === "reconnect");
      if (eventsFirst) publishChanges(h.sync);
      resolveLists(round, snapshot);
      await flush();
      if (!eventsFirst) {
        assert.deepEqual(h.state.threads, snapshot);
        publishChanges(h.sync);
      }
      checkChanges(h.state);
      round.health.resolve({ online: false });
      round.autoloopState.resolve({ connected: false });
      await flush();
      assert.deepEqual(h.state.health, { online: false });
      assert.deepEqual(h.state.autoloop, { connected: false });
      assert.deepEqual(h.state.usage, phase === "initial load" ? null : { cost: 0 });
      if (eventsFirst) round.usageAnalytics.reject(new Error("usage unavailable"));
      else round.usageAnalytics.resolve({ cost: 3 });
      await flush();
      checkChanges(h.state);
    });
  }
}

test("each business list, health and autoloop can settle before every other endpoint", async () => {
  for (const endpoint of endpoints.filter(name => name !== "usageAnalytics")) {
    const h = harness();
    const round = h.loadAll();
    const list = Object.keys(lists).find(key => lists[key] === endpoint);
    const value = list ? [{ id: endpoint }] : { result: endpoint };
    round[endpoint].resolve(list ? { [list]: value } : value);
    await flush();
    assert.deepEqual(h.state[list ?? (endpoint === "health" ? "health" : "autoloop")], value);
  }
});

test("overlapping reconnects ignore old successes, failures and cleanup of the new event buffer", async () => {
  const h = harness();
  const old = h.loadAll(true);
  const latest = h.loadAll(true);
  h.sync.councils.remove("gone");
  old.listCouncils.reject(new Error("stale council failure"));
  latest.threads.resolve({ threads: [{ id: "new" }] });
  latest.projects.reject(new Error("current projects failure"));
  latest.autoloopState.resolve({ connected: true });
  latest.health.resolve({ online: true });
  latest.usageAnalytics.resolve({ cost: 2 });
  await flush();
  old.projects.resolve({ projects: [{ id: "old" }] });
  old.threads.resolve({ threads: [{ id: "old" }] });
  old.listNightShifts.reject(new Error("stale shift failure"));
  old.autoloopState.reject(new Error("stale state failure"));
  old.health.resolve({ online: false });
  old.usageAnalytics.resolve({ cost: 1 });
  h.sync.nightShifts.upsert({ id: "live" });
  latest.listCouncils.resolve({ councils: [{ id: "gone" }] });
  latest.listNightShifts.resolve({ nightShifts: [] });
  await flush();
  assert.deepEqual(h.state.projects, []);
  assert.deepEqual(h.state.threads, [{ id: "new" }]);
  assert.deepEqual(h.state.nightShifts, [{ id: "live" }]);
  assert.deepEqual(h.state.councils, []);
  assert.deepEqual(h.state.health, { online: true });
  assert.deepEqual(h.state.autoloop, { connected: true });
  assert.deepEqual(h.state.usage, { cost: 2 });
  assert.deepEqual(h.errors, []);
});

test("card refresh, manual refresh and background usage own their state and loading flags", async () => {
  const h = harness();
  h.sync.refreshAutoloop();
  const manual = { ...h.requests };
  assert.equal(h.state.autoloopLoading, true);
  assert.equal(h.state.usageLoading, true);
  const cards = h.sync.refreshAutoloopStateOnly();
  manual.autoloopState.reject(new Error("stale manual failure"));
  await flush();
  assert.equal(h.state.autoloopLoading, true);
  assert.equal(h.state.autoloop, null);
  h.requests.autoloopState.resolve({ connected: true });
  await cards;
  assert.equal(h.state.autoloopLoading, false);
  assert.equal(h.state.usageLoading, true);
  assert.deepEqual(h.state.autoloop, { connected: true });
  h.sync.refreshAutoloop(true);
  manual.usageAnalytics.resolve({ cost: 1 });
  await flush();
  assert.equal(h.state.usageLoading, true);
  assert.equal(h.state.usage, null);
  h.requests.usageAnalytics.reject(new Error("usage offline"));
  h.requests.autoloopState.reject(new Error("hub offline"));
  await flush();
  assert.equal(h.state.usageLoading, false);
  assert.deepEqual(h.state.autoloop, { connected: false, error: "hub offline" });
});

for (const [list, kind, fallback] of [
  ["threads", "thread", "composer"], ["nightShifts", "nightShift", "nightComposer"], ["councils", "council", "councilComposer"],
]) {
  test(kind + " selection survives in-flight creation and falls back on local or offline deletion", async () => {
    const h = harness();
    const first = h.loadAll();
    h.sync[list].upsert({ id: "selected" });
    h.state.view = { kind, id: "selected" };
    resolveLists(first, []);
    await flush();
    assert.deepEqual(h.state.view, { kind, id: "selected" });
    const reconnect = h.loadAll(true);
    reconnect[lists[list]].reject(new Error("list unavailable"));
    await flush();
    assert.deepEqual(h.state.view, { kind, id: "selected" });
    resolveLists(h.loadAll(true), []);
    await flush();
    assert.deepEqual(h.state.view, { kind: fallback });
    const next = h.loadAll(true);
    h.sync[list].upsert({ id: "another" });
    h.state.view = { kind, id: "another" };
    h.sync[list].remove(["unselected", "another"]);
    assert.deepEqual(h.state.view, { kind: fallback });
    resolveLists(next, [{ id: "another" }]);
    await flush();
    assert.deepEqual(h.state[list], []);
  });
}

test("StrictMode cleanup invalidates every channel and leaves independent instances and remounts usable", async () => {
  const a = harness();
  const b = harness();
  const abandoned = a.loadAll();
  const independent = b.loadAll();
  a.sync.threads.remove("shared-id");
  b.sync.threads.upsert({ id: "shared-id", version: 2 });
  a.sync.cancelPending();
  const remount = a.loadAll();
  abandoned.projects.resolve({ projects: [{ id: "stale" }] });
  abandoned.threads.resolve({ threads: [] });
  abandoned.listNightShifts.resolve({ nightShifts: [{ id: "stale" }] });
  abandoned.listCouncils.reject(new Error("stale council failure"));
  abandoned.health.reject(new Error("stale health failure"));
  abandoned.autoloopState.resolve({ connected: true });
  abandoned.usageAnalytics.resolve({ cost: 1 });
  await flush();
  assert.deepEqual(a.state.projects, []);
  assert.deepEqual(a.state.nightShifts, []);
  assert.equal(a.state.autoloop, null);
  assert.equal(a.state.usage, null);
  assert.deepEqual(a.errors, []);
  resolveLists(remount, [{ id: "shared-id", version: 1 }]);
  resolveLists(independent, [{ id: "only-b" }]);
  await flush();
  assert.deepEqual(a.state.threads, [{ id: "shared-id", version: 1 }]);
  assert.deepEqual(b.state.threads, [{ id: "only-b" }, { id: "shared-id", version: 2 }]);
});

test("large snapshot merges within a linear id-read budget and keeps the inputs intact", () => {
  const size = 50_000;
  let reads = 0;
  const snapshot = Array.from({ length: size }, (_, i) => ({ get id() { reads++; return String(i); } }));
  const changes = new Map(snapshot.map((_, i) => [String(i), null]));
  for (let i = size; i < 2 * size; i++) changes.set(String(i), { id: String(i) });
  const merged = reconcileEntitySnapshot(snapshot, changes);
  assert.ok(reads <= 3 * size, "snapshot id reads: " + reads);
  assert.equal(merged.length, size);
  assert.equal(merged[0].id, String(size));
  assert.equal(merged.at(-1).id, String(2 * size - 1));
  assert.equal(snapshot[0].id, "0");
  assert.equal(changes.size, 2 * size);
});
