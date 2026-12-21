import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { createStageHttpHandler, createStageRuntime } from "../../server/src/stage/index.ts";
import {
  boundsOf,
  clampZoom,
  emptyTelemetry,
  fitTransform,
  layoutItems,
  originOf,
  paneSrc,
  parseStageLaunch,
  readPaneProbe,
  readProbeMessage,
  recordProbeError,
  shouldRelaySync,
  stageApi,
  StageApiError,
  subscribeStageEvents,
  zoomAt,
} from "../src/stage/stage-api.ts";

const webRoot = fileURLToPath(new URL("../", import.meta.url));
const sourceRoot = join(webRoot, "src");
const stageRoot = join(sourceRoot, "stage");
const distRoot = join(webRoot, "dist");

function within(directory, path) {
  const local = relative(directory, path);
  return local !== ".." && !local.startsWith(".." + sep) && !isAbsolute(local);
}

function sourceImports(path, source) {
  if (/\.[cm]?[jt]sx?$/.test(path)) {
    return ts.preProcessFile(source, true, true).importedFiles.map(entry => entry.fileName);
  }
  return [...source.matchAll(/@import\s+(?:url\(\s*)?["']([^"']+)["']/g)].map(match => match[1]);
}

function resolveLocalImport(path, specifier) {
  const localPath = specifier.startsWith("/")
    ? join(webRoot, specifier)
    : resolve(dirname(path), specifier);
  if (existsSync(localPath) && statSync(localPath).isFile()) return realpathSync(localPath);
  const lookup = ts.resolveModuleName(localPath, path, {
    moduleResolution: ts.ModuleResolutionKind.Bundler,
  }, ts.sys);
  const resolved = lookup.resolvedModule?.resolvedFileName;
  assert.ok(resolved, `${relative(webRoot, path)} has an unresolved local import ${specifier}`);
  return realpathSync(resolved);
}

test("Stage is isolated from the main source tree and both HTML entries mount their own app", () => {
  const files = readdirSync(sourceRoot, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile() && /\.(?:[cm]?[jt]sx?|css|html)$/.test(entry.name));
  for (const entry of files) {
    const path = join(entry.parentPath, entry.name);
    const source = readFileSync(path, "utf8");
    assert.ok(!source.includes("\u00B7"), relative(webRoot, path));
    if (extname(path) === ".html") continue;
    for (const specifier of sourceImports(path, source)) {
      if (!/^(?:\.{1,2}\/|\/(?!\/))/.test(specifier)) continue;
      const dependency = resolveLocalImport(path, specifier);
      assert.equal(
        within(stageRoot, dependency), within(stageRoot, path),
        `${relative(webRoot, path)} crosses the Stage boundary via ${specifier}`,
      );
    }
  }
  for (const [name, script, root] of [
    ["index.html", "/src/main.tsx", "root"],
    ["stage.html", "/src/stage/main.tsx", "stage-root"],
  ]) {
    const html = readFileSync(join(webRoot, name), "utf8");
    assert.ok(!html.includes("\u00B7"), name);
    assert.deepEqual([...html.matchAll(/<script\b[^>]*\bsrc="([^"]+)"/g)].map(match => match[1]), [script]);
    assert.ok(html.includes(`id="${root}"`), name);
  }
});

test("web build emits separate Stage and main bundles", () => {
  const entries = ["index.html", "stage.html"].map(name => {
    const path = join(distRoot, name);
    assert.ok(existsSync(path), `Missing ${name} in dist. Run npm run build:web before this test.`);
    const html = readFileSync(path, "utf8");
    const scripts = [...html.matchAll(/<script\b[^>]*\bsrc="([^"]+)"/g)].map(match => match[1]);
    const styles = [...html.matchAll(/<link\b[^>]*\brel="stylesheet"[^>]*\bhref="([^"]+)"/g)].map(match => match[1]);
    assert.equal(scripts.length, 1, name);
    assert.ok(styles.length > 0, name);
    for (const asset of [...scripts, ...styles]) {
      assert.ok(asset.startsWith("/assets/"), asset);
      assert.ok(statSync(join(distRoot, asset)).isFile(), asset);
    }
    return { html, script: scripts[0], styles };
  });
  const [main, stage] = entries;
  assert.notEqual(stage.script, main.script);
  assert.ok(!main.html.includes(stage.script));
  assert.ok(!stage.html.includes(main.script));
  assert.ok(stage.styles.some(style => !main.html.includes(style)));
  assert.ok(readFileSync(join(distRoot, stage.script), "utf8").includes("stage-root"));
  assert.ok(!readFileSync(join(distRoot, main.script), "utf8").includes("stage-root"));
});

test("Stage launch URLs decode identifiers and prefer an explicit session", () => {
  assert.deepEqual(parseStageLaunch("/stage", ""), {
    sessionId: undefined, threadId: undefined, projectId: undefined,
  });
  assert.deepEqual(parseStageLaunch("/stage", "?thread=thread%2F1&project=project+one"), {
    sessionId: undefined, threadId: "thread/1", projectId: "project one",
  });
  assert.equal(parseStageLaunch("/stage/session%20one/", "").sessionId, "session one");
  assert.equal(parseStageLaunch("/stage", "?session=session%2Ftwo").sessionId, "session/two");
  assert.equal(parseStageLaunch("/stage/old", "?session=new").sessionId, "new");
  assert.equal(parseStageLaunch("/stage/session/child", "").sessionId, undefined);
});

test("probe envelopes require the matching loopback origin and valid payload", () => {
  const loopback = "http://127.0.0.1:4100";
  const sync = { stage: 1, type: "sync", kind: "pushState", path: "/details#/view" };
  const error = { stage: 1, type: "error", kind: "fetch", status: 503 };
  const pin = {
    stage: 1, type: "pin", bbox: { x: 12, y: 20, width: 90, height: 28 },
    cssSelector: "#heading", elementText: "Heading", computedStyles: { color: "red" },
  };
  for (const origin of [loopback, "http://localhost:4100", "https://[::1]:4100"]) {
    for (const data of [sync, error, pin]) {
      assert.deepEqual(readProbeMessage(origin, origin, data), data);
    }
  }
  assert.equal(readProbeMessage(loopback, undefined, sync), undefined);
  assert.equal(readProbeMessage(loopback, "http://127.0.0.1:4101", sync), undefined);
  for (const origin of ["https://example.test", "http://localhost.example.test", "null"]) {
    assert.equal(readProbeMessage(origin, origin, sync), undefined);
  }
  for (const data of [
    null, "sync", { ...sync, stage: 2 }, { ...sync, type: "unknown" },
    { ...sync, path: "//example.test/details" }, { ...sync, kind: "scroll", x: NaN, y: 0 },
    { ...sync, kind: "input", cssSelector: "#mode" },
    { ...error, kind: "unknown" }, { ...pin, bbox: { ...pin.bbox, width: -1 } },
    { ...pin, bbox: { ...pin.bbox, x: Infinity } },
  ]) {
    assert.equal(readProbeMessage(loopback, loopback, data), undefined);
  }
});

test("probe source identity and target origin bind messages to live panes", () => {
  const firstWindow = {};
  const secondWindow = {};
  const thirdWindow = {};
  const panes = [
    { id: "first", targetId: "one" },
    { id: "second", targetId: "one" },
    { id: "third", targetId: "two" },
  ];
  const firstOrigin = "http://127.0.0.1:4100";
  const secondOrigin = "http://127.0.0.1:4101";
  const session = {
    panes,
    targets: [
      { id: "one", proxyUrl: firstOrigin + "/" },
      { id: "two", proxyUrl: secondOrigin + "/" },
    ],
  };
  const frames = new Map([
    ["first", { contentWindow: firstWindow }],
    ["second", { contentWindow: secondWindow }],
    ["third", { contentWindow: thirdWindow }],
    ["detached", { contentWindow: null }],
  ]);
  const data = { stage: 1, type: "error", kind: "console" };
  assert.deepEqual(readPaneProbe({ source: firstWindow, origin: firstOrigin, data }, frames, session), { pane: panes[0], message: data });
  assert.deepEqual(readPaneProbe({ source: secondWindow, origin: firstOrigin, data }, frames, session), { pane: panes[1], message: data });
  assert.deepEqual(readPaneProbe({ source: thirdWindow, origin: secondOrigin, data }, frames, session), { pane: panes[2], message: data });
  assert.equal(readPaneProbe({ source: thirdWindow, origin: firstOrigin, data }, frames, session), undefined);
  assert.equal(readPaneProbe({ source: {}, origin: firstOrigin, data }, frames, session), undefined);
  assert.equal(readPaneProbe({ source: null, origin: firstOrigin, data }, frames, session), undefined);
  frames.delete("first");
  assert.equal(readPaneProbe({ source: firstWindow, origin: firstOrigin, data }, frames, session), undefined);
});

test("each navigation and interaction kind obeys only its own sync switch", () => {
  const origin = "http://127.0.0.1:4100";
  const navigation = [
    { kind: "pushState", path: "/details" },
    { kind: "replaceState", path: "/details#/view" },
  ];
  const interaction = [
    { kind: "scroll", x: 0, y: 32 },
    { kind: "click", cssSelector: "#menu" },
    { kind: "input", cssSelector: "#name", value: "Demo" },
    { kind: "change", cssSelector: "#mode", value: "on", checked: true },
  ];
  for (const fields of [...navigation, ...interaction]) {
    const data = { stage: 1, type: "sync", ...fields };
    assert.deepEqual(readProbeMessage(origin, origin, data), data, fields.kind);
  }
  for (const syncNavigation of [false, true]) {
    for (const syncInteraction of [false, true]) {
      const sync = { syncNavigation, syncInteraction };
      for (const { kind } of navigation) {
        assert.equal(shouldRelaySync(kind, sync), syncNavigation, kind);
      }
      for (const { kind } of interaction) {
        assert.equal(shouldRelaySync(kind, sync), syncInteraction, kind);
      }
      assert.equal(shouldRelaySync("unknown", sync), false);
    }
  }
});

test("pane routes stay on the target proxy", () => {
  const proxy = "http://127.0.0.1:4100/start";
  assert.equal(originOf(proxy), "http://127.0.0.1:4100");
  assert.equal(originOf("invalid"), undefined);
  assert.equal(paneSrc(undefined, "/details"), undefined);
  assert.equal(paneSrc(proxy, undefined), proxy);
  assert.equal(paneSrc(proxy, "details?a=1#top"), "http://127.0.0.1:4100/details?a=1#top");
  assert.equal(paneSrc(proxy, "//example.test/details"), proxy);
});

test("telemetry counts all five error kinds and caps each sample list independently", () => {
  const kinds = ["console", "error", "unhandledrejection", "fetch", "xhr"];
  const empty = emptyTelemetry();
  const expected = {};
  let telemetry = empty;
  for (const [index, kind] of kinds.entries()) {
    const count = 7 + index;
    const status = kind === "fetch" || kind === "xhr" ? 503 : undefined;
    const samples = [];
    for (let n = 0; n < count; n++) {
      const at = index * 100 + n;
      telemetry = recordProbeError(telemetry, kind, status, at);
      if (n < 5) samples.push({ kind, status, at });
    }
    expected[kind] = { count, samples };
  }
  assert.deepEqual(empty, { total: 0, byKind: {} });
  assert.deepEqual(telemetry, { total: 45, byKind: expected });
});

const items = [
  { id: "a", x: -100, y: -50, width: 100, height: 50 },
  { id: "b", x: 80, y: 30, width: 60, height: 100 },
  { id: "c", x: 100, y: 60, width: 200, height: 40 },
];

test("zoom clamps to its limits and keeps the cursor's world point stationary", () => {
  const transform = { x: 10, y: -10, zoom: 1 };
  const cursor = { x: 50, y: 70 };
  assert.equal(clampZoom(-1), 0.05);
  assert.equal(clampZoom(8), 4);
  assert.equal(clampZoom(0.6), 0.6);
  assert.deepEqual(zoomAt(transform, cursor.x, cursor.y, 2), { x: -30, y: -90, zoom: 2 });
  for (const [factor, expectedZoom] of [[0.001, 0.05], [100, 4]]) {
    const zoomed = zoomAt(transform, cursor.x, cursor.y, factor);
    assert.equal(zoomed.zoom, expectedZoom);
    assert.equal((cursor.x - zoomed.x) / zoomed.zoom, cursor.x - transform.x);
    assert.equal((cursor.y - zoomed.y) / zoomed.zoom, cursor.y - transform.y);
  }
});

test("fit centers canvas bounds within padding and does not enlarge small canvases", () => {
  assert.equal(boundsOf([]), undefined);
  assert.deepEqual(boundsOf(items), { x: -100, y: -50, width: 400, height: 180 });
  assert.deepEqual(fitTransform(items, 224, 160, 12), { x: 62, y: 60, zoom: 0.5 });
  assert.deepEqual(fitTransform(items, 800, 400), { x: 300, y: 160, zoom: 1 });
  assert.deepEqual(fitTransform([], 800, 400), { x: 48, y: 48, zoom: 1 });
  assert.deepEqual(fitTransform(items, 0, 400), { x: 48, y: 48, zoom: 1 });
  const distant = [{ ...items[0], x: 0 }, { ...items[1], x: 50000 }];
  const fitted = fitTransform(distant, 800, 400);
  assert.ok(fitted.zoom < 0.05);
  assert.ok(fitted.x >= 47.99 && fitted.x + (50000 + distant[1].width) * fitted.zoom <= 752.01);
  assert.equal(zoomAt(fitted, 100, 80, 1.1).zoom, fitted.zoom * 1.1);
});

test("grid advances by tallest pane and row and column use item sizes and gaps", () => {
  const positions = mode => layoutItems(items, mode).map(({ id, x, y }) => [id, x, y]);
  assert.deepEqual(positions("canvas"), [["a", -100, -50], ["b", 80, 30], ["c", 100, 60]]);
  assert.deepEqual(positions("grid"), [["a", 0, 0], ["b", 164, 0], ["c", 0, 164]]);
  assert.deepEqual(positions("row"), [["a", 0, 0], ["b", 164, 0], ["c", 288, 0]]);
  assert.deepEqual(positions("column"), [["a", 0, 0], ["b", 0, 114], ["c", 0, 278]]);
  assert.deepEqual(layoutItems([], "grid"), []);
});

test("SSE registers all 15 named events, reports reconnect and closes on cleanup", t => {
  const instances = [];
  class TestEventSource extends EventTarget {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSED = 2;
    readyState = TestEventSource.CONNECTING;
    subscriptions = [];
    closeCalls = 0;

    constructor(url) {
      super();
      this.url = url;
      instances.push(this);
    }

    addEventListener(type, listener, options) {
      this.subscriptions.push(type);
      super.addEventListener(type, listener, options);
    }

    close() {
      this.closeCalls++;
      this.readyState = TestEventSource.CLOSED;
    }
  }
  const original = Object.getOwnPropertyDescriptor(globalThis, "EventSource");
  Object.defineProperty(globalThis, "EventSource", { configurable: true, value: TestEventSource });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "EventSource", original);
    else delete globalThis.EventSource;
  });
  const received = [];
  const statuses = [];
  const unsubscribe = subscribeStageEvents(event => received.push(event), state => statuses.push(state));
  assert.equal(instances.length, 1);
  const [source] = instances;
  assert.equal(source.url, "/api/stage/events");
  const eventTypes = [
    "session.created", "session.updated", "session.deleted",
    "target.created", "target.updated", "target.deleted",
    "pane.created", "pane.updated", "pane.deleted",
    "pin.created", "pin.updated", "pin.deleted",
    "reference.created", "reference.updated", "reference.deleted",
  ];
  assert.deepEqual([...source.subscriptions].sort(), [...eventTypes].sort());
  source.readyState = TestEventSource.OPEN;
  source.onopen();
  const events = eventTypes.map((type, index) => ({ type, sessionId: "session", id: String(index) }));
  for (const event of events) {
    source.dispatchEvent(new MessageEvent(event.type, { data: JSON.stringify(event) }));
  }
  source.dispatchEvent(new MessageEvent("pane.created", { data: "invalid JSON" }));
  assert.deepEqual(received, events);
  source.readyState = TestEventSource.CONNECTING;
  source.onerror();
  source.readyState = TestEventSource.OPEN;
  source.onopen();
  assert.deepEqual(statuses, [true, false, true]);
  const reconnected = { type: "pane.updated", sessionId: "session", id: "after-reconnect" };
  source.dispatchEvent(new MessageEvent(reconnected.type, { data: JSON.stringify(reconnected) }));
  assert.deepEqual(received, [...events, reconnected]);
  unsubscribe();
  assert.equal(source.closeCalls, 1);
  assert.equal(source.readyState, TestEventSource.CLOSED);
});

const referencePng = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGOomfP/PwAGxgMX0BPvPAAAAABJRU5ErkJggg==",
  "base64",
);

async function listenLocal(t, server) {
  t.after(async () => {
    if (!server.listening) return;
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  });
  const listening = once(server, "listening", { signal: t.signal });
  server.listen(0, "127.0.0.1");
  await listening;
  return "http://127.0.0.1:" + server.address().port;
}

async function serveStage(t, auditRunner) {
  const tempRoot = realpathSync(tmpdir());
  const dataDir = mkdtempSync(join(tempRoot, "remio-stage-web-"));
  assert.equal(dirname(realpathSync(dataDir)), tempRoot);
  const runtime = createStageRuntime({ dataDir, auditRunner });
  t.after(async () => {
    try {
      await runtime.dispose();
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
  const server = createServer(createStageHttpHandler(runtime));
  const origin = await listenLocal(t, server);
  const nodeFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (input, options) => {
    const url = typeof input === "string" && input.startsWith("/") ? new URL(input, origin) : input;
    return nodeFetch(url, options);
  });
  return server;
}

test("Stage client's session, pane, pin and reference routes interoperate with the local runtime", { timeout: 10_000 }, async t => {
  const upstream = await listenLocal(t, createServer((request, response) => {
    response.writeHead(200, { "content-type": "text/plain" });
    response.end("Preview " + request.url);
  }));
  await serveStage(t, null);
  assert.equal((await stageApi.capabilities()).host, "standalone");
  assert.deepEqual(await stageApi.listSessions(), []);
  const sessionInput = { title: "Design review", threadId: "thread / 1", layoutMode: "canvas" };
  const session = await stageApi.createSession(sessionInput);
  assert.ok(session.id);
  assert.deepEqual(await stageApi.listSessions(), [session]);
  const { id } = session;
  const update = { layoutMode: "grid", syncMode: { syncNavigation: true } };
  const updatedSession = await stageApi.updateSession(id, update);
  assert.equal(updatedSession.threadId, sessionInput.threadId);
  assert.equal(updatedSession.title, sessionInput.title);
  assert.equal(updatedSession.layoutMode, update.layoutMode);
  assert.deepEqual(updatedSession.syncMode, { syncNavigation: true, syncInteraction: false });

  const upstreamUrl = upstream + "/preview";
  const target = await stageApi.addTarget(id, upstreamUrl, "Local preview");
  assert.ok(target.id);
  assert.equal(target.upstreamUrl, upstreamUrl);
  assert.notEqual(target.proxyUrl, upstreamUrl);
  assert.equal(new URL(target.proxyUrl).hostname, "127.0.0.1");
  assert.deepEqual((await stageApi.getSession(id)).targets, [target]);
  const preview = await fetch(target.proxyUrl);
  assert.equal(preview.status, 200);
  assert.equal(await preview.text(), "Preview /preview");

  const paneInput = {
    targetId: target.id, title: "Mobile", route: "/preview", isGoldenBaseline: true, viewport: { width: 390, height: 844 }, x: 16, y: 24,
  };
  const pane = await stageApi.createPane(id, paneInput);
  assert.ok(pane.id);
  assert.deepEqual(pane, { ...paneInput, id: pane.id, colorScheme: "system", visionFilter: "none" });
  const position = { x: -100.5, y: 188.25 };
  assert.deepEqual(await stageApi.updatePane(id, pane.id, position), { ...pane, ...position });
  const display = { route: "/settings", colorScheme: "dark", visionFilter: "grayscale", viewport: { width: 540, height: 720 } };
  const updatedPane = { ...pane, ...position, ...display };
  assert.deepEqual(await stageApi.updatePane(id, pane.id, display), updatedPane);
  assert.deepEqual(await stageApi.getPane(id, pane.id), updatedPane);
  assert.deepEqual(await stageApi.listPanes(id), [updatedPane]);

  const secondPane = await stageApi.createPane(id, {
    targetId: target.id, title: "Desktop", route: "/dashboard", isGoldenBaseline: true, viewport: { width: 1280, height: 800 },
  });
  const afterSecond = await stageApi.listPanes(id);
  assert.equal(afterSecond.find(item => item.id === pane.id)?.isGoldenBaseline, undefined);
  assert.equal(afterSecond.find(item => item.id === secondPane.id)?.isGoldenBaseline, true);
  assert.deepEqual(await stageApi.deletePane(id, secondPane.id), { deleted: true });

  const imageFile = new File([referencePng], "设计参考 #1.png", { type: "image/png" });
  const reference = await stageApi.uploadReference(id, imageFile);
  assert.ok(reference.id);
  assert.deepEqual(reference, {
    id: reference.id, filename: imageFile.name, contentType: imageFile.type, size: referencePng.length,
  });
  const image = await fetch(stageApi.referenceUrl(id, reference.id));
  assert.equal(image.status, 200);
  assert.equal(image.headers.get("content-type"), imageFile.type);
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), referencePng);
  assert.deepEqual((await stageApi.getSession(id)).references, [reference]);

  const pinInput = {
    paneId: pane.id, bbox: { x: 12, y: 20, width: 120, height: 32 }, cssSelector: "#heading",
    elementText: "Preview heading", computedStyles: { color: "#fff", fontSize: "20px" },
    sourceHint: "Preview.tsx:5:3", comment: "Review heading",
  };
  const pin = await stageApi.createPin(id, pinInput);
  assert.ok(pin.id);
  assert.deepEqual(pin, { ...pinInput, id: pin.id, status: "open" });
  const updatedPin = { ...pin, comment: "Increase contrast", status: "resolved" };
  assert.deepEqual(await stageApi.updatePin(id, pin.id, { comment: updatedPin.comment, status: "resolved" }), updatedPin);
  assert.deepEqual(await stageApi.getPin(id, pin.id), updatedPin);
  assert.deepEqual(await stageApi.listPins(id), [updatedPin]);
  assert.deepEqual(await stageApi.deletePin(id, pin.id), { deleted: true });
  await assert.rejects(stageApi.getPin(id, pin.id), { status: 404 });
  assert.deepEqual(await stageApi.listPins(id), []);

  await assert.rejects(stageApi.runAudit(id), error => (
    error instanceof StageApiError && error.status === 501 && /audit runner is not installed/i.test(error.message)
  ));
  assert.deepEqual(await stageApi.deleteSession(id), { deleted: true });
  assert.deepEqual(await stageApi.listSessions(), []);
  await assert.rejects(fetch(target.proxyUrl), TypeError);
});

test("Stage client's installed audit runner returns HTTP 200 and readable artifacts", { timeout: 10_000 }, async t => {
  const calls = [];
  const report = { pages: [], drift: [], artifacts: ["report.json", "preview image.png"] };
  const server = await serveStage(t, async ({ session, artifactDir, input }) => {
    const result = { sessionId: session.id, input };
    calls.push(result);
    writeFileSync(join(artifactDir, report.artifacts[0]), JSON.stringify(result));
    writeFileSync(join(artifactDir, report.artifacts[1]), referencePng);
    return report;
  });
  const auditStatuses = [];
  server.on("request", (request, response) => {
    if (request.method === "POST" && request.url.endsWith("/audit")) {
      response.once("finish", () => auditStatuses.push(response.statusCode));
    }
  });
  const session = await stageApi.createSession({ title: "Audit fixture", threadId: "audit-thread" });
  const input = { label: "offline fixture", paths: ["/preview"] };
  const result = await stageApi.runAudit(session.id, input);
  assert.deepEqual(auditStatuses, [200]);
  assert.deepEqual(result, report);
  assert.deepEqual(calls, [{ sessionId: session.id, input }]);
  const metadata = await fetch(stageApi.artifactUrl(session.id, result.artifacts[0]));
  assert.equal(metadata.status, 200);
  assert.equal(metadata.headers.get("content-type"), "application/json");
  assert.deepEqual(await metadata.json(), calls[0]);
  const image = await fetch(stageApi.artifactUrl(session.id, result.artifacts[1]));
  assert.equal(image.status, 200);
  assert.equal(image.headers.get("content-type"), "image/png");
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), referencePng);
});
