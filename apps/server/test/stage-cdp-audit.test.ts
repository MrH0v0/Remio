import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { inflateSync } from "node:zlib";
import { capturePinCrop, CdpSession, createStageHttpHandler, createStageRuntime, detectBrowserExecutable, pinCropBounds, runMultiPageAudit } from "../src/stage/index.ts";
import type { MultiPageAuditReport, PageStyleFingerprint, StagePane, StageSession, StageTarget } from "../src/stage/index.ts";
import { listenForFetch } from "./http-listener.ts";

const loopback = "127.0.0.1";
const desktop = { width: 320, height: 220 };
const mobile = { ...desktop, mobile: true, deviceScaleFactor: 2 };
const baselineColor = 0x144182;
const driftDarkColor = 0x661e31;
const consoleFlood = 24;
const browser = detectBrowserExecutable();
const realBrowserTest = { skip: browser ? false : "No local Chromium browser executable found", timeout: 90_000 };

function html(title: string, headingsAndBody: string, style = "", head = "") {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
    <title>${title}</title><link rel="icon" href="data:,">
    <meta name="description" content="${title} description">
    <meta property="og:title" content="${title} preview">
    <style>
      html { background: white; color: black; font: 16px system-ui; }
      body { margin: 0; min-height: 100vh; }
      h1, h2, h3, p { margin: 0; padding: 8px 12px; }
      ${style}
    </style>${head}</head><body>${headingsAndBody}</body></html>`;
}

const baseline = html("Baseline", `<h1>Base<span> line</span></h1><h2>Details</h2><p>Stable page.</p><p hidden>a&#183;b</p>
    <label for="lookup">Lookup</label><input id="lookup"><button aria-labelledby="help"></button><span hidden id="help">Help</span>`,
  `html { background: #${baselineColor.toString(16)}; color: white; }`);
const pages = new Map([
  ["/baseline", baseline],
  ["/drift", html("Drift", `<h1>Drift</h1><h2>Details</h2><p>Changed design.</p>
    <script>
      const { clientWidth } = document.documentElement;
      const dark = matchMedia("(prefers-color-scheme: dark)").matches;
      document.title = "Drift / " + clientWidth + " / DPR " + devicePixelRatio + " / " + (dark ? "dark" : "light");
    </script>`, `
    html { background: #1b5139; color: white; font-family: Georgia, serif; }
    @media (prefers-color-scheme: dark) { html { background: #${driftDarkColor.toString(16)}; } }
    h1 { font-size: 36px; padding: 16px; }`, '<meta name="viewport" content="width=360, initial-scale=1">')],
  ["/overflow", html("Overflow", '<h2>Overflow</h2><div style="width:760px;height:48px">Too wide</div>')],
  ["/issues", html("Issues", `<h1>Issues</h1><h3>Skipped heading</h3>
    <p style="color:#ccc">Low contrast text</p><p>Visible a&#183;b</p>
    <p style="color:#888;font-size:24px">Readable large text</p>
    <p style="color:#aaa;font-size:24px">Faint large text</p>
    <p style="opacity:0.25">Faint opaque-group text</p>
    <img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7">
    <button type="button"></button><input id="unlabelled"><label for="">Unused label</label><input>
    <img alt="Missing fixture asset" src="/missing-resource">
    <img alt="Interrupted fixture asset" src="/connection-drop">
    <script>
      for (let i = 0; i < ${consoleFlood}; i++) console.error("Stage fixture console " + i + " " + "x".repeat(600));
      throw new Error("Stage fixture runtime exception");
    </script>
    ${"<div></div>".repeat(5_000)}<p>a&#183;b beyond the scan budget</p>`)],
  ["/pin", baseline],
  ["/pin-fractional", html("Fractional crop", "<h1>Pin</h1>", "body { width: 360.5px; height: 287.5px; }",
    '<meta name="viewport" content="width=device-width, initial-scale=1, minimum-scale=1, maximum-scale=1">')],
]);

function testResources(t: TestContext) {
  // A failing node:test after hook skips subsequent hooks. Dispose every listener
  // and runtime first, and still surface any cleanup error to the runner.
  const cleanup = new AsyncDisposableStack();
  t.after(() => cleanup.disposeAsync());
  const dir = mkdtempSync(path.join(tmpdir(), "remio-stage-cdp-test-"));
  cleanup.defer(() => rmSync(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 }));
  async function listen(server: Server) {
    cleanup.defer(async () => {
      if (!server.listening) return;
      const closed = new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      server.closeAllConnections();
      await closed;
    });
    return listenForFetch(server, t.signal);
  }
  return { dir, cleanup, listen };
}

async function fixture(t: TestContext) {
  const scope = testResources(t);
  // Observe only browsers launched by this test process. Edge and its background
  // services keep their normal OS temp directory; the fixture owns only its data.
  const launches: { profile: string; child: ChildProcess }[] = [];
  const spawns = channel("child_process");
  function observe(message: unknown) {
    const { process: child } = message as { process: ChildProcess };
    child.once("spawn", () => {
      if (!browser || path.relative(browser, child.spawnfile) !== "") return;
      const arg = child.spawnargs.find(value => value.startsWith("--user-data-dir="));
      if (arg) launches.push({ profile: arg.slice("--user-data-dir=".length), child });
    });
  }
  spawns.subscribe(observe);
  scope.cleanup.defer(() => { spawns.unsubscribe(observe); });
  const observations: { route: string; profiles: string[] }[] = [];
  let activePages = 0;
  let peakPages = 0;
  let started = 0;
  const initialPair = Promise.withResolvers<void>();
  const fixtureServer = createServer((req, res) => {
    const route = new URL(req.url ?? "/", `http://${loopback}`).pathname;
    if (route === "/connection-drop") {
      res.writeHead(200, { "content-type": "image/png", "content-length": 100, connection: "close" });
      res.end("short");
      return;
    }
    const page = pages.get(route);
    if (page === undefined) {
      res.writeHead(404).end("Fixture resource not found");
      return;
    }
    const live = launches.map(launch => launch.profile).filter(dir => existsSync(path.join(dir, "DevToolsActivePort")));
    observations.push({ route, profiles: live });
    const send = () => {
      if (!res.destroyed) res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(page);
    };
    if (route === "/pin" || route === "/pin-fractional") {
      send();
      return;
    }
    started++;
    activePages++;
    peakPages = Math.max(peakPages, activePages);
    res.once("close", () => { activePages--; });
    if (started === 1) {
      const fallback = setTimeout(initialPair.resolve, 5_000).unref();
      void initialPair.promise.then(() => clearTimeout(fallback));
    } else if (started === 2) {
      initialPair.resolve();
    }
    // Let two workers rendezvous, then keep their navigations overlapping long enough to observe any extras.
    void initialPair.promise.then(() => setTimeout(send, 350).unref());
  });
  return { ...scope, origin: await scope.listen(fixtureServer), launches, observations, peakPages: () => peakPages };
}

async function post<T>(t: TestContext, url: string, input: object, status: number): Promise<T> {
  const response = await fetch(url, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input), signal: t.signal,
  });
  const body = await response.text();
  assert.equal(response.status, status, body.slice(0, 512));
  return JSON.parse(body) as T;
}

function pngSize(png: Buffer) {
  assert.deepEqual(png.subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  assert.equal(png.toString("ascii", 12, 16), "IHDR");
  return [png.readUInt32BE(16), png.readUInt32BE(20)];
}

function paeth(left: number, up: number, corner: number) {
  const estimate = left + up - corner;
  const leftDistance = Math.abs(estimate - left);
  const upDistance = Math.abs(estimate - up);
  const cornerDistance = Math.abs(estimate - corner);
  if (leftDistance <= upDistance && leftDistance <= cornerDistance) return left;
  return upDistance <= cornerDistance ? up : corner;
}

function countColors(png: Buffer, expected: readonly number[]) {
  const [width, height] = pngSize(png);
  assert.equal(png[24], 8);
  assert.ok(png[25] === 2 || png[25] === 6, "Expected an RGB or RGBA screenshot");
  assert.equal(png[28], 0, "Expected a non-interlaced screenshot");
  const bytesPerPixel = png[25] === 2 ? 3 : 4;
  const chunks: Buffer[] = [];
  for (let offset = 8; offset + 12 <= png.length;) {
    const length = png.readUInt32BE(offset);
    if (png.toString("ascii", offset + 4, offset + 8) === "IDAT") chunks.push(png.subarray(offset + 8, offset + 8 + length));
    offset += 12 + length;
  }
  const stride = width * bytesPerPixel;
  const pixels = inflateSync(Buffer.concat(chunks));
  assert.equal(pixels.length, height * (stride + 1));
  const counts = new Map(expected.map(color => [color, 0]));
  let previous = Buffer.alloc(stride);
  let current = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const start = y * (stride + 1);
    const filter = pixels[start];
    assert.ok(filter <= 4);
    for (let x = 0; x < stride; x++) {
      const left = x >= bytesPerPixel ? current[x - bytesPerPixel] : 0;
      const up = previous[x];
      const corner = x >= bytesPerPixel ? previous[x - bytesPerPixel] : 0;
      let predictor = 0;
      switch (filter) {
        case 1: predictor = left; break;
        case 2: predictor = up; break;
        case 3: predictor = (left + up) >> 1; break;
        case 4: predictor = paeth(left, up, corner); break;
      }
      current[x] = (pixels[start + x + 1] + predictor) & 0xff;
    }
    for (let x = 0; x < stride; x += bytesPerPixel) {
      const color = current.readUIntBE(x, 3);
      const count = counts.get(color);
      if (count !== undefined) counts.set(color, count + 1);
    }
    [previous, current] = [current, previous];
  }
  return counts;
}

function issue(page: PageStyleFingerprint, category: string) {
  const result = page.issues?.[category];
  assert.ok(result, `Missing ${category} issue group for ${page.title}`);
  return result;
}

function verifyProfiles(upstream: Awaited<ReturnType<typeof fixture>>, count: number) {
  const observations = upstream.observations.splice(0);
  const launches = upstream.launches.splice(0);
  assert.equal(observations.length, count);
  assert.equal(launches.length, 1, "Expected one browser launch for the operation");
  const { profile, child } = launches[0];
  for (const observation of observations) assert.deepEqual(observation.profiles, [profile], observation.route);
  assert.ok(child.exitCode !== null || child.signalCode !== null, "Browser still running");
  assert.equal(existsSync(profile), false, `Browser profile remained: ${profile}`);
}

test("HTTP fixtures bind fetchable loopback ports even when the first candidate is occupied", async t => {
  const scope = testResources(t);
  const first = await scope.listen(createServer((_req, res) => res.end("first")));
  const server = createServer((_req, res) => res.end("second"));
  const bind = server.listen.bind(server);
  const occupiedPort = Number(new URL(first).port);
  let attempts = 0;
  t.mock.method(server, "listen", (port: number, host: string) => {
    assert.ok(port >= 49152 && port <= 65535);
    assert.equal(host, loopback);
    return bind(++attempts === 1 ? occupiedPort : port, host);
  });
  const second = await scope.listen(server);
  assert.ok(attempts >= 2);
  assert.notEqual(first, second);
  for (const [origin, expected] of [[first, "first"], [second, "second"]]) {
    assert.equal(await (await fetch(origin, { signal: t.signal })).text(), expected);
  }
});

test("fixture cleanup releases its listeners after a cleanup error and preserves the browser temp environment", async t => {
  const systemTemp = tmpdir();
  const scope = await fixture(t);
  assert.equal(tmpdir(), systemTemp);
  const runtime = createStageRuntime({ dataDir: scope.dir });
  scope.cleanup.defer(() => runtime.dispose());
  const server = createServer(createStageHttpHandler(runtime));
  const origin = await scope.listen(server);
  const { session } = await post<{ session: StageSession }>(t, origin + "/api/stage/sessions", {}, 201);
  const target = await runtime.addTarget(session.id, scope.origin + "/pin", "Fixture");
  const preview = await fetch(target.proxyUrl, { signal: t.signal });
  assert.match(await preview.text(), /<title>Baseline<\/title>/);
  const failure = new Error("fixture resource is busy");
  scope.cleanup.defer(() => { throw failure; });
  await assert.rejects(scope.cleanup.disposeAsync(), failure);
  assert.equal(server.listening, false);
  assert.equal(existsSync(scope.dir), false);
  for (const url of [target.proxyUrl, scope.origin]) await assert.rejects(fetch(url, { signal: AbortSignal.timeout(1000) }));
});

test("Stage validates audit budgets and baseline before launch and supports explicit disable", async t => {
  const { dir, cleanup, listen } = testResources(t);
  const runtime = createStageRuntime({ dataDir: dir, auditRunner: null });
  cleanup.defer(() => runtime.dispose());
  const origin = await listen(createServer(createStageHttpHandler(runtime)));
  const collection = origin + "/api/stage/sessions";
  const { session } = await post<{ session: StageSession }>(t, collection, {}, 201);
  await post(t, collection + "/" + session.id + "/audit", {}, 501);
  const options = { session, artifactDir: path.join(dir, "artifacts") };
  await assert.rejects(runMultiPageAudit(options), { status: 400 });
  session.targets.push({ id: "local", title: "", upstreamUrl: "http://127.0.0.1/" });
  session.panes.push({ id: "a", targetId: "local", title: "a", viewport: desktop, colorScheme: "light", visionFilter: "none", x: 0, y: 0 });
  await assert.rejects(runMultiPageAudit({ ...options, input: { baselinePaneId: "missing" } }), { status: 400 });
  await assert.rejects(runMultiPageAudit({ ...options, input: { concurrency: 0 } }), { status: 400 });
  session.panes[0].viewport = { width: 8000, height: 8000, deviceScaleFactor: 2 };
  await assert.rejects(runMultiPageAudit(options), { status: 400 });
  assert.equal(existsSync(options.artifactDir), false);
});

test("Stage audit runs four real pages with bounded parallelism and serves their evidence", realBrowserTest, async t => {
  const upstream = await fixture(t);
  const runtime = createStageRuntime({ dataDir: path.join(upstream.dir, "data") });
  upstream.cleanup.defer(() => runtime.dispose());
  const origin = await upstream.listen(createServer(createStageHttpHandler(runtime)));
  const collection = origin + "/api/stage/sessions";
  const { session } = await post<{ session: StageSession }>(t, collection, { title: "Browser audit fixture" }, 201);
  const sessionUrl = collection + "/" + session.id;
  const fixtureRoutes = ["/baseline", "/drift", "/overflow", "/issues"];
  const panes = new Map<string, StagePane>();
  for (const route of fixtureRoutes) {
    const upstreamUrl = upstream.origin + route;
    const { target } = await post<{ target: StageTarget }>(t, sessionUrl + "/targets", { upstreamUrl }, 201);
    const isMobile = route === "/drift";
    const { pane } = await post<{ pane: StagePane }>(t, sessionUrl + "/panes", {
      targetId: target.id, viewport: isMobile ? mobile : desktop, colorScheme: isMobile ? "dark" : "light",
    }, 201);
    panes.set(route, pane);
  }
  assert.deepEqual(panes.get("/drift")?.viewport, mobile);
  const baselinePaneId = panes.get("/baseline")?.id;
  assert.ok(baselinePaneId);
  const { report } = await post<{ report: MultiPageAuditReport }>(t, sessionUrl + "/audit", {
    baselinePaneId, concurrency: 2,
  }, 200);
  assert.equal(report.baselinePaneId, baselinePaneId);
  assert.equal(upstream.peakPages(), 2);
  assert.deepEqual(upstream.observations.map(page => page.route).sort(), [...fixtureRoutes].sort());
  verifyProfiles(upstream, 4);
  assert.equal(report.pages.length, 4);

  const reportedPages = new Map<string, PageStyleFingerprint>();
  const artifactUrl = sessionUrl + "/artifacts/";
  const pngArtifact = async (filename: string) => {
    const response = await fetch(artifactUrl + encodeURIComponent(filename), { signal: t.signal });
    assert.equal(response.status, 200, filename);
    assert.equal(response.headers.get("content-type"), "image/png");
    return Buffer.from(await response.arrayBuffer());
  };
  for (const route of fixtureRoutes) {
    const pane = panes.get(route);
    assert.ok(pane);
    const page = report.pages.find(candidate => candidate.paneId === pane.id);
    assert.ok(page, route);
    assert.equal(page.url, upstream.origin + route);
    assert.deepEqual(page.viewport, pane.viewport);
    assert.ok(page.screenshot && report.artifacts.includes(page.screenshot));
    assert.ok((page.nodesVisited ?? 0) > 0 && (page.nodesVisited ?? Infinity) <= 4096);
    for (const group of Object.values(page.issues ?? {})) {
      assert.ok(group.samples.length <= 8 && group.samples.length <= group.totalCount);
      for (const sample of group.samples) assert.ok(sample.length <= 256);
    }
    const screenshot = await pngArtifact(page.screenshot);
    const scale = pane.viewport.deviceScaleFactor ?? 1;
    assert.deepEqual(pngSize(screenshot), [pane.viewport.width * scale, pane.viewport.height * scale], route);
    reportedPages.set(route, page);
  }

  const normal = reportedPages.get("/baseline")!;
  assert.equal(normal.title, "Baseline");
  assert.equal(normal.passed, true);
  assert.equal(normal.truncated, false);
  assert.deepEqual(normal.headings, [{ level: 1, text: "Base line" }, { level: 2, text: "Details" }]);
  assert.equal(normal.meta?.description, "Baseline description");
  assert.equal(normal.meta?.["og:title"], "Baseline preview");
  assert.equal(issue(normal, "middleDot").totalCount, 0);

  const drift = reportedPages.get("/drift")!;
  assert.equal(drift.title, "Drift / 360 / DPR 2 / dark");
  assert.equal(drift.passed, true);
  assert.ok(report.drift.some(entry =>
    (entry.paneId === drift.paneId || entry.url === drift.url) && entry.expected !== entry.actual
  ));
  const overflow = reportedPages.get("/overflow")!;
  assert.equal(overflow.passed, false);
  assert.ok(issue(overflow, "overflow").totalCount > 0);
  assert.ok(issue(overflow, "heading").samples.some(sample => sample.includes("缺少 h1")));

  const issues = reportedPages.get("/issues")!;
  assert.equal(issues.passed, false);
  assert.equal(issues.truncated, true);
  assert.equal(issues.nodesVisited, 4096);
  for (const category of ["contrast", "heading", "missingAlt", "unnamedControl", "missingLabel"]) {
    assert.ok(issue(issues, category).totalCount > 0, category);
  }
  assert.deepEqual(issues.headings, [{ level: 1, text: "Issues" }, { level: 3, text: "Skipped heading" }]);
  assert.equal(issue(issues, "middleDot").totalCount, 1);
  assert.equal(issue(issues, "contrast").totalCount, 3);
  assert.equal(issue(issues, "missingLabel").totalCount, 2);
  const logged = issue(issues, "console");
  assert.equal(logged.totalCount, consoleFlood);
  assert.equal(logged.samples.length, 8);
  assert.ok(logged.samples.some(sample => sample.includes("Stage fixture console ")));
  assert.ok(issue(issues, "exception").samples.some(sample => sample.includes("Stage fixture runtime exception")));
  const network = issue(issues, "network");
  assert.ok(network.totalCount >= 2);
  assert.ok(network.samples.some(sample => sample.includes("/missing-resource") && sample.includes("404")));
  assert.ok(network.samples.some(sample => sample.includes("/connection-drop") && /net::ERR_/i.test(sample)));

  assert.ok(report.artifacts.includes("contact-sheet.png"));
  const sheet = await pngArtifact("contact-sheet.png");
  const colors = countColors(sheet, [baselineColor, driftDarkColor]);
  for (const [color, count] of colors) assert.ok(count > 1_000, `Contact sheet lacks pane color #${color.toString(16)}`);

  assert.ok(report.artifacts.includes("style-drift-report.json"));
  const jsonArtifact = await fetch(artifactUrl + "style-drift-report.json", { signal: t.signal });
  assert.equal(jsonArtifact.status, 200);
  assert.equal(jsonArtifact.headers.get("content-type"), "application/json");
  assert.deepEqual(await jsonArtifact.json(), report);
  writeFileSync(path.join(runtime.store.artifactDir(session.id), "..", "outside.png"), sheet);
  for (const traversal of ["%2e%2e%2foutside.png", "%2e%2e%5coutside.png"]) {
    const blocked = await fetch(artifactUrl + traversal, { signal: t.signal });
    assert.equal(blocked.status, 400, traversal);
    assert.match(blocked.headers.get("content-type") ?? "", /^application\/json/);
    await blocked.text();
  }
});

test("Stage pin crops extend by 48px, clip at page boundaries and remove each browser profile", realBrowserTest, async t => {
  const upstream = await fixture(t);
  const cases = [
    { bbox: { x: -12, y: -7, width: 52, height: 37 }, clip: { x: 0, y: 0, width: 88, height: 78 } },
    { bbox: { x: 302, y: 202, width: 80, height: 50 }, clip: { x: 254, y: 154, width: 66, height: 66 } },
    { bbox: { x: 100, y: 80, width: 30, height: 20 }, clip: { x: 52, y: 32, width: 126, height: 116 } },
  ];
  for (const [index, { bbox, clip }] of cases.entries()) {
    const outputPath = path.join(upstream.dir, `pin-${index}.png`);
    assert.deepEqual(await capturePinCrop({
      url: upstream.origin + "/pin", viewport: desktop, colorScheme: "light", bbox, outputPath,
    }), clip);
    assert.deepEqual(pngSize(readFileSync(outputPath)), [clip.width, clip.height]);
    verifyProfiles(upstream, 1);
  }
});

test("Stage pin bounds stay inside fractional CDP content dimensions", () => {
  const bbox = { x: 350, y: 239, width: 8, height: 6 };
  assert.deepEqual(pinCropBounds(bbox, { width: 360.75, height: 247.5 }), { x: 302, y: 191, width: 58, height: 56 });
  assert.throws(() => pinCropBounds({ ...bbox, y: 296 }, { width: 360.75, height: 247.5 }), { status: 400 });
});

test("Stage crops the bottom right edge of a subpixel mobile page to a real PNG", realBrowserTest, async t => {
  const upstream = await fixture(t);
  const commands = t.mock.method(CdpSession.prototype, "send");
  const outputPath = path.join(upstream.dir, "pin-fractional.png");
  const clip = await capturePinCrop({
    url: upstream.origin + "/pin-fractional", viewport: mobile, bbox: { x: 354, y: 281, width: 4, height: 4 }, outputPath,
  });
  // Chromium versions can quantize the CSS extent in the protocol response.
  const metrics = commands.mock.calls.find(call => call.arguments[0] === "Page.getLayoutMetrics");
  assert.ok(metrics);
  const { cssContentSize } = await metrics.result as { cssContentSize: { width: number; height: number } };
  assert.ok(cssContentSize.width >= 360 && cssContentSize.width <= 361);
  assert.ok(cssContentSize.height >= 287 && cssContentSize.height <= 288);
  assert.deepEqual(clip, { x: 306, y: 233, width: Math.floor(cssContentSize.width) - 306, height: Math.floor(cssContentSize.height) - 233 });
  assert.deepEqual(pngSize(readFileSync(outputPath)), [clip.width * mobile.deviceScaleFactor, clip.height * mobile.deviceScaleFactor]);
  verifyProfiles(upstream, 1);
});
