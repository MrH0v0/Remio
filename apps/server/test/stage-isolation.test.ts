import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { Server, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { isBuiltin } from "node:module";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { createStageHttpHandler, createStageRuntime, MAX_REFERENCE_BYTES, STAGE_PROBE, StageSessionStore, writeJsonAtomic } from "../src/stage/index.ts";
import type { StageRuntime } from "../src/stage/index.ts";
import { createRemioServer } from "../src/server.ts";
import { RemioStore } from "../src/store.ts";
import { RemioOrchestrator } from "../src/orchestrator.ts";

test("Stage imports stay within the standalone module or use explicit Node built-ins", () => {
  const root = fileURLToPath(new URL("../src/stage/", import.meta.url));
  const files = readdirSync(root, { withFileTypes: true, recursive: true }).filter(entry => entry.isFile() && entry.name.endsWith(".ts"));
  assert.ok(files.length >= 8);
  for (const entry of files) {
    const file = path.join(entry.parentPath, entry.name);
    const source = readFileSync(file, "utf8");
    assert.ok(!source.includes("\u00b7"), file);
    for (const match of source.matchAll(/\b(?:from\s*|import\s*(?:\(\s*)?|require\s*\(\s*)["']([^"']+)["']/g)) {
      const specifier = match[1];
      if (specifier.startsWith("node:") && isBuiltin(specifier)) continue;
      assert.ok(specifier.startsWith("./") && specifier.endsWith(".ts") && !specifier.split("/").includes(".."), file + ": " + specifier);
      assert.ok(existsSync(path.resolve(path.dirname(file), specifier)), specifier);
    }
  }
});

function temp(t: TestContext) {
  const dir = mkdtempSync(path.join(tmpdir(), "remio-stage-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  return dir;
}

test("injected probe pairs only with its loopback parent and keeps form and navigation switches independent", () => {
  const listeners = new Map<string, (event: unknown) => void>();
  const sent: { type: string; kind: string; origin: string; value?: string }[] = [];
  const origin = "http://localhost:3380";
  const parent = { postMessage(data: typeof sent[number], origin: string) { sent.push({ ...data, origin }); } };
  const location = { pathname: "/one", hash: "" };
  const history = {
    pushState(_state: unknown, _title: string, path: string) { location.pathname = path; },
    replaceState(_state: unknown, _title: string, path: string) { location.pathname = path; },
  };
  class Box {
    style = { colorScheme: "" };
    cloneNode() { return new Box(); }
    append() {}
  }
  const root = new Box();
  const sandbox = {
    parent, history, location, window: { fetch: async () => ({ status: 200 }) },
    document: { documentElement: root, createElement: () => new Box() },
    XMLHttpRequest: class { send() {} }, console: { error() {} },
    addEventListener(name: string, listener: (event: unknown) => void) {
      assert.ok(!listeners.has(name), "duplicate probe listener: " + name);
      listeners.set(name, listener);
    },
  };
  runInNewContext(STAGE_PROBE, sandbox);
  runInNewContext(STAGE_PROBE, sandbox);
  const config = (source: object, from: string, navigation: boolean, interaction: boolean) => listeners.get("message")!({
    source, origin: from, data: { stage: 1, type: "config", colorScheme: "dark", syncNavigation: navigation, syncInteraction: interaction },
  });
  config({}, origin, true, true);
  config(parent, "https://example.org", true, true);
  assert.equal(root.style.colorScheme, "");
  config(parent, origin, true, false);
  assert.equal(root.style.colorScheme, "dark");
  const input = (type: string) => listeners.get("input")!({ isTrusted: true, target: { type, name: "", id: "", value: "hello" } });
  input("text");
  history.pushState(null, "", "/two");
  assert.deepEqual(sent.map(item => [item.type, item.kind, item.origin]), [["sync", "pushState", origin]]);
  config(parent, origin, false, true);
  history.replaceState(null, "", "/three");
  input("password");
  input("file");
  input("text");
  assert.deepEqual(sent.map(item => [item.kind, item.value]), [["pushState", undefined], ["input", "hello"]]);
});

const defaults = { title: "Canvas", layoutMode: "canvas" as const, syncMode: { syncInteraction: false, syncNavigation: true } };

test("Stage atomically saves sessions and references, and restores independent instances", t => {
  const dir = path.join(temp(t), "data");
  const first = new StageSessionStore(dir);
  assert.deepEqual(first.list(), []);
  assert.ok(!existsSync(dir));
  const session = first.create(defaults);
  const png = Buffer.from([137, 80, 78, 71]);
  const ref = first.addReference(session.id, "mock.PNG", png);
  for (const filename of ["bad.svg", "../outside.png", "..\\outside.png", "d:outside.png", "ref.png:extra.png"]) {
    assert.throws(() => first.addReference(session.id, filename, png));
  }
  assert.throws(() => first.addReference(session.id, "too-big.png", Buffer.alloc(MAX_REFERENCE_BYTES + 1)), { status: 413 });
  const second = new StageSessionStore(dir);
  assert.deepEqual(second.get(session.id), first.get(session.id));
  const original = second.referenceFile(session.id, ref.id);
  assert.deepEqual(readFileSync(original.file), png);
  second.removeReference(session.id, ref.id);
  assert.ok(!existsSync(original.file));
  assert.deepEqual(new StageSessionStore(dir).get(session.id).references, []);
  const blocked = path.join(dir, "directory");
  mkdirSync(blocked);
  assert.throws(() => writeJsonAtomic(blocked, { version: 2 }));
  assert.deepEqual(readdirSync(dir).filter(name => name.endsWith(".tmp")), []);
});

async function serve(t: TestContext, server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening", { signal: t.signal });
  t.after(async () => {
    if (!server.listening) return;
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  });
  return "http://127.0.0.1:" + (server.address() as AddressInfo).port;
}

async function host(t: TestContext, dataDir: string, stage?: StageRuntime, staticDir?: string) {
  const store = new RemioStore(path.join(dataDir, "remio-state.json"));
  const orchestrator = new RemioOrchestrator({ store, runner: {
    async runStage() { throw new Error("Unexpected Remio task"); },
    async cleanupThread() {},
  } });
  const server = createRemioServer({ stage, store, orchestrator, staticDir });
  const base = await serve(t, server);
  async function api(route: string, method = "GET", body?: object, status = 200) {
    const response = await fetch(base + "/api/stage/" + route, {
      method, body: body && JSON.stringify(body), headers: { "Content-Type": "application/json" }, signal: t.signal,
    });
    const result = await response.json();
    assert.equal(response.status, status, route + " " + JSON.stringify(result));
    return result;
  }
  return { server, base, api };
}

test("Stage disconnects a backed-up SSE client and continues serving other subscribers", { timeout: 10_000 }, async t => {
  const runtime = createStageRuntime({ dataDir: temp(t) });
  t.after(() => runtime.dispose());
  const handler = createStageHttpHandler(runtime);
  const streams: ServerResponse[] = [];
  const base = await serve(t, createServer((req, res) => { streams.push(res); void handler(req, res); }));
  const connect = async () => {
    const response = await fetch(base + "/api/stage/events", { signal: t.signal });
    const reader = response.body!.getReader();
    assert.equal(new TextDecoder().decode((await reader.read()).value), ": connected\n\n");
    return reader;
  };
  const slow = await connect();
  const live = await connect();
  // Hold the write queue above the documented budget without depending on OS socket buffer sizes.
  streams[0].cork();
  streams[0].write(":" + "x".repeat(64 * 1024) + "\n\n");
  const session = runtime.store.create(defaults);
  await assert.rejects(slow.read());
  assert.equal(streams[0].destroyed, true);
  assert.ok(new TextDecoder().decode((await live.read()).value).includes(session.id));
  await live.cancel();
});

test("Remio mounts Stage lazily, serves its nested entry point and closes live Stage streams and proxies", { timeout: 20_000 }, async t => {
  const dir = temp(t);
  const dataDir = path.join(dir, "state");
  writeFileSync(path.join(dir, "stage.html"), "<main>Stage</main>");
  const upstream = await serve(t, createServer((req, res) => res.end("preview")));
  const { server, base, api } = await host(t, dataDir, undefined, dir);
  assert.deepEqual(await api("capabilities"), { host: "remio", canReviseThread: false, canLockConstitution: false, canManageWorktree: false });
  assert.deepEqual(await api("sessions"), { sessions: [] });
  assert.ok(!existsSync(path.join(dataDir, "remio-stage.json")));
  for (const route of ["/stage", "/stage/canvas/abc"]) assert.equal(await (await fetch(base + route)).text(), "<main>Stage</main>");
  await api("missing", "GET", undefined, 404);
  const response = await fetch(base + "/api/stage/events", { signal: t.signal });
  assert.match(response.headers.get("content-type")!, /text\/event-stream/);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  assert.equal(decoder.decode((await reader.read()).value), ": connected\n\n");
  const { session } = await api("sessions", "POST", { title: "First" }, 201);
  let frames = "";
  while (!frames.includes("\n\n")) {
    const part = await reader.read();
    assert.equal(part.done, false);
    frames += decoder.decode(part.value, { stream: true });
  }
  assert.equal(frames.split("\n")[0], "event: session.created");
  assert.deepEqual(JSON.parse(frames.split("\ndata: ")[1]), { type: "session.created", sessionId: session.id, id: session.id });
  const route = "sessions/" + session.id;
  assert.match((await api(route + "/audit", "POST", {}, 400)).error, /pane/i);
  const { target } = await api(route + "/targets", "POST", { upstreamUrl: upstream + "/preview" }, 201);
  assert.equal(await (await fetch(target.proxyUrl)).text(), "preview");
  const closed = once(server, "close");
  server.close();
  while (!(await reader.read()).done) { /* Consume queued notifications until shutdown EOF. */ }
  await closed;
  await assert.rejects(fetch(target.proxyUrl));
  const restarted = await host(t, dataDir);
  const restored = (await restarted.api(route)).session;
  assert.equal(restored.targets[0].id, target.id);
  assert.equal(await (await fetch(restored.targets[0].proxyUrl)).text(), "preview");
  assert.ok(!readFileSync(path.join(dataDir, "remio-stage.json"), "utf8").includes("proxyUrl"));
});

test("Session and child routes validate bodies, cascade deletes, bound uploads and serve scoped audit output", { timeout: 20_000 }, async t => {
  const dir = temp(t);
  const runtime = createStageRuntime({ dataDir: dir, async auditRunner({ session, artifactDir, input }) {
    assert.equal(input.label, "offline");
    writeFileSync(path.join(artifactDir, "report.json"), JSON.stringify({ session: session.id }));
    return { pages: [], drift: [], artifacts: ["report.json"] };
  } });
  const { api, base } = await host(t, dir, runtime);
  const { session } = await api("sessions", "POST", {}, 201);
  const route = "sessions/" + session.id;
  assert.equal((await api(route, "PATCH", { title: "Updated", layoutMode: "row" })).session.title, "Updated");
  await api(route, "PATCH", { layoutMode: "unknown" }, 400);
  await api(route, "PATCH", { title: "x".repeat(270_000) }, 413);
  await api(route + "/targets", "POST", { upstreamUrl: "https://example.org/" }, 400);
  const { target } = await api(route + "/targets", "POST", { upstreamUrl: base }, 201);
  const { pane } = await api(route + "/panes", "POST", { targetId: target.id, viewport: { width: 375, height: 812 } }, 201);
  assert.deepEqual((await api(route + "/panes/" + pane.id, "PATCH", { colorScheme: "dark" })).pane.viewport, pane.viewport);
  const pins = route + "/pins";
  const pinBody = { paneId: pane.id, cssSelector: "main", bbox: { x: 1, y: 2, width: 10, height: 20 }, comment: "before" };
  const { pin } = await api(pins, "POST", pinBody, 201);
  assert.equal((await api(pins + "/" + pin.id, "PATCH", { comment: "after" })).pin.comment, "after");
  assert.equal((await api(pins + "/" + pin.id)).pin.cssSelector, "main");
  await api(pins + "/" + pin.id, "DELETE");
  await api(pins + "/" + pin.id, "GET", undefined, 404);
  await api(pins, "POST", pinBody, 201);
  await api(route + "/panes/" + pane.id, "DELETE");
  assert.deepEqual((await api(route)).session.pins, []);
  await api(route + "/panes", "POST", { targetId: target.id }, 201);
  await api(route + "/targets", "DELETE", { targetId: target.id });
  assert.deepEqual((await api(route)).session.panes, []);
  await assert.rejects(fetch(target.proxyUrl));
  const refs = route + "/references";
  await api(refs, "POST", { filename: "../image.jpg", dataBase64: "AQID" }, 400);
  const { reference } = await api(refs, "POST", { filename: "reference.jpg", dataBase64: "AQID" }, 201);
  const image = await fetch(base + "/api/stage/" + refs + "/" + reference.id);
  assert.equal(image.headers.get("content-type"), "image/jpeg");
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), Buffer.from([1, 2, 3]));
  await api(refs + "/" + reference.id, "DELETE");
  await api(refs + "/" + reference.id, "GET", undefined, 404);
  assert.deepEqual((await api(route + "/audit", "POST", { label: "offline" })).report.artifacts, ["report.json"]);
  assert.equal((await api(route + "/artifacts/report.json")).session, session.id);
  for (const file of ["..%2f..%2fremio-stage.json", "..%5coutside.json", "report.json%3aextra"]) {
    await api(route + "/artifacts/" + file, "GET", undefined, 400);
  }
  await api(route, "DELETE");
  await api(route, "GET", undefined, 404);
  assert.ok(!existsSync(path.join(dir, "stage", session.id)));
});

test("Golden baseline stays unique across pane create, patch and bulk replace", { timeout: 15_000 }, async t => {
  const dir = temp(t);
  const { api, base } = await host(t, dir);
  const { session } = await api("sessions", "POST", {}, 201);
  const route = "sessions/" + session.id;
  const { target } = await api(route + "/targets", "POST", { upstreamUrl: base }, 201);
  const first = (await api(route + "/panes", "POST", { targetId: target.id, route: "/a", isGoldenBaseline: true }, 201)).pane;
  const second = (await api(route + "/panes", "POST", { targetId: target.id, route: "/b", isGoldenBaseline: true }, 201)).pane;
  let panes = (await api(route + "/panes")).panes;
  assert.equal(panes.find((p: { id: string }) => p.id === first.id).isGoldenBaseline, undefined);
  assert.equal(panes.find((p: { id: string }) => p.id === second.id).isGoldenBaseline, true);

  await api(route + "/panes/" + first.id, "PATCH", { isGoldenBaseline: true });
  panes = (await api(route + "/panes")).panes;
  assert.equal(panes.find((p: { id: string }) => p.id === first.id).isGoldenBaseline, true);
  assert.equal(panes.find((p: { id: string }) => p.id === second.id).isGoldenBaseline, undefined);

  const replaced = (await api(route + "/panes", "PUT", {
    panes: [
      { id: first.id, targetId: target.id, route: "/a", isGoldenBaseline: true },
      { id: second.id, targetId: target.id, route: "/b", isGoldenBaseline: true },
    ],
  })).panes;
  assert.equal(replaced.filter((p: { isGoldenBaseline?: boolean }) => p.isGoldenBaseline === true).length, 1);
  assert.equal(replaced[1].isGoldenBaseline, true);
});
