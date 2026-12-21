import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { promisify } from "node:util";
import { runInNewContext } from "node:vm";
import { captureFromBrowser, detectBrowserExecutable } from "../src/visual-proof.ts";

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAAXNSR0IArs4c6QAAAARnQU1BAACxjwv8YQUAAAAJcEhZcwAADsMAAA7DAcdvqGQAAAALSURBVBhXY2AAAgAABQABqtXIUQAAAABJRU5ErkJggg==", "base64");
const pngHeader = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const url = "http://127.0.0.1/example";

async function tempDir(t: TestContext) {
  const dir = await mkdtemp(path.join(tmpdir(), "remio visual proof "));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

function jsonFile(dir: string, file: string) {
  return readFile(path.join(dir, file), "utf8").then(JSON.parse);
}

interface Scenario { events?: [string, object][]; width?: number; text?: string }

// Serve CDP discovery and the subset of RFC 6455 used by Node's native client.
async function mockBrowser(t: TestContext, scenario: Scenario) {
  const server = createServer((req, res) => {
    assert.equal(req.url, "/json/list");
    res.end(JSON.stringify([{ type: "page", webSocketDebuggerUrl: `ws://127.0.0.1:${port}/page` }]));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  server.on("upgrade", (req, socket) => {
    const accept = createHash("sha1").update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    function send(message: object) {
      const payload = Buffer.from(JSON.stringify(message));
      const header = payload.length < 126 ? Buffer.from([0x81, payload.length]) : Buffer.from([0x81, 126, payload.length >> 8, payload.length & 255]);
      socket.write(Buffer.concat([header, payload]));
    }
    let buffer = Buffer.alloc(0);
    socket.on("data", chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 2) {
        if ((buffer[0] & 15) === 8) { socket.end(Buffer.from([0x88, 0])); return; }
        let length = buffer[1] & 127, offset = 2;
        if (length === 126) {
          if (buffer.length < 4) return;
          length = buffer.readUInt16BE(2);
          offset = 4;
        }
        if (buffer.length < offset + 4 + length) return;
        const mask = buffer.subarray(offset, offset + 4);
        const body = buffer.subarray(offset + 4, offset + 4 + length);
        for (let i = 0; i < length; i++) body[i] ^= mask[i % 4];
        buffer = buffer.subarray(offset + 4 + length);
        const { id, method, params } = JSON.parse(body.toString());
        let result = {};
        if (method === "Page.navigate") {
          assert.equal(params.url, url);
          for (const [method, params] of scenario.events ?? []) send({ method, params });
          // Fast pages may signal load before the navigation response arrives.
          send({ method: "Page.lifecycleEvent", params: { name: "load", loaderId: "test-loader" } });
          result = { loaderId: "test-loader" };
        } else if (method === "Runtime.evaluate") {
          const document = { title: "Test page", documentElement: { clientWidth: 1440, scrollWidth: 1440 },
            body: { scrollWidth: scenario.width ?? 1440, innerText: scenario.text ?? "Ready" },
            querySelector: (selector: string) => selector === "#ready" };
          result = { result: { value: runInNewContext(params.expression, { document, location: { href: url } }) } };
        } else if (method === "Page.captureScreenshot") {
          assert.equal(params.format, "png");
          result = { data: png.toString("base64") };
        }
        send({ id, result });
      }
    });
  });
  return port;
}

async function capture(t: TestContext, scenario: Scenario = {}, allowMiddleDot = false) {
  const outDir = await tempDir(t);
  const port = await mockBrowser(t, scenario);
  const report = await captureFromBrowser(port, { url, outDir, waitSelector: "#ready", waitMs: 0, allowMiddleDot });
  assert.deepEqual(await jsonFile(outDir, "visual-proof-report.json"), report);
  return { outDir, report };
}

test("writes PNG and P2-1 screenshot/report artifacts for the active round", async t => {
  const { outDir, report } = await capture(t);
  assert.equal(report.passed, true);
  assert.deepEqual(report.diagnostics, []);
  assert.deepEqual(report.viewport, { width: 1440, height: 900 });
  assert.deepEqual(report.page, { title: "Test page", url, clientWidth: 1440, scrollWidth: 1440, middleDot: false });
  const manifest = await jsonFile(outDir, "manifest.json");
  assert.equal(manifest.round, Number(process.env.REMIO_ROUND ?? 1));
  assert.deepEqual(manifest.artifacts.map((a: { kind: string; path: string }) => [a.kind, a.path]),
    [["screenshot", report.screenshot], ["report", "visual-proof-report.json"]]);
  const image = await readFile(path.join(outDir, report.screenshot));
  assert.deepEqual(image.subarray(0, 8), pngHeader);
  assert.deepEqual(image, png);
});

test("console errors fail the proof", async t => {
  const { report } = await capture(t, { events: [["Runtime.consoleAPICalled", { type: "error", args: [{ value: "broken UI" }] }]] });
  assert.equal(report.passed, false);
  assert.deepEqual(report.diagnostics, ["console: broken UI"]);
});

test("HTTP 500 fails the proof", async t => {
  const { report } = await capture(t, { events: [["Network.responseReceived", { response: { status: 500, url: url + "/api" } }]] });
  assert.equal(report.passed, false);
  assert.deepEqual(report.networkErrors, ["HTTP 500 " + url + "/api"]);
});

test("exceptions, log errors and failed requests are recorded individually", async t => {
  const { report } = await capture(t, { events: [
    ["Runtime.exceptionThrown", { exceptionDetails: { text: "Uncaught", exception: { description: "ReferenceError: missing" } } }],
    ["Log.entryAdded", { entry: { level: "error", text: "invalid resource" } }],
    ["Network.requestWillBeSent", { requestId: "1", request: { url } }],
    ["Network.loadingFailed", { requestId: "1", errorText: "net::ERR_CONNECTION_RESET" }],
  ] });
  assert.equal(report.passed, false);
  assert.deepEqual(report.diagnostics, ["exception: ReferenceError: missing", "log: invalid resource", "network: net::ERR_CONNECTION_RESET " + url]);
});

test("horizontal overflow fails the proof", async t => {
  const { report } = await capture(t, { width: 1500 });
  assert.equal(report.passed, false);
  assert.equal(report.overflow, true);
  assert.match(report.diagnostics[0], /1500px exceeds 1440px/);
});

test("U+00B7 fails unless explicitly allowed", async t => {
  for (const allowed of [false, true]) {
    const { report } = await capture(t, { text: "a\u00b7b" }, allowed);
    assert.equal(report.page.middleDot, true);
    assert.equal(report.passed, allowed);
    if (!allowed) assert.match(report.diagnostics[0], /U\+00B7/);
  }
});

test("CLI boots a local page, captures a real mobile viewport and stops the server", { skip: !detectBrowserExecutable() }, async t => {
  const dir = await tempDir(t);
  const service = path.join(dir, "临时页面.cjs");
  const readyFile = path.join(dir, "port.txt");
  await writeFile(service, `
    const {createServer} = require("node:http"), fs = require("node:fs");
    const server = createServer((req, res) => {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end('<!doctype html><meta name="viewport" content="width=device-width"><link rel="icon" href="data:,"><title>Local proof</title><main id="ready">ready&#183;</main>');
    });
    server.listen(Number(process.argv[2]), "127.0.0.1", () => fs.writeFileSync(process.argv[3], String(server.address().port)));
  `);
  const reservation = createServer();
  reservation.listen(0, "127.0.0.1");
  await once(reservation, "listening");
  const { port } = reservation.address() as AddressInfo;
  await new Promise<void>(resolve => reservation.close(() => resolve()));
  const pageUrl = `http://127.0.0.1:${port}/`;
  const cli = path.resolve("scripts/remio-visual-proof.ts");
  await promisify(execFile)(process.execPath, [cli, "--url", pageUrl, "--ready-url", pageUrl + "ready",
    "--boot", `"${process.execPath}" "${service}" ${port} "${readyFile}"`, "--viewport", "390x844",
    "--wait-selector", "#ready", "--wait-ms", "50", "--allow-middle-dot"], {
    env: { ...process.env, REMIO_PROOF_DIR: dir, REMIO_ROUND: "3" }, windowsHide: true, timeout: 60_000,
  });
  assert.equal(await readFile(readyFile, "utf8"), String(port));
  await assert.rejects(fetch(pageUrl, { signal: AbortSignal.timeout(1000) }));
  const report = await jsonFile(dir, "visual-proof-report.json");
  assert.equal(report.page.title, "Local proof");
  assert.equal(report.page.middleDot, true);
  assert.equal(report.passed, true);
  assert.equal(report.page.clientWidth, 390);
  assert.equal((await jsonFile(dir, "manifest.json")).round, 3);
  const image = await readFile(path.join(dir, report.screenshot));
  assert.deepEqual(image.subarray(0, 8), pngHeader);
  assert.deepEqual([image.readUInt32BE(16), image.readUInt32BE(20)], [390, 844]);
});
