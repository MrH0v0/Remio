import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { runInNewContext } from "node:vm";
import { captureFromBrowser } from "../src/visual-proof.ts";

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAAXNSR0IArs4c6QAAAARnQU1BAACxjwv8YQUAAAAJcEhZcwAADsMAAA7DAcdvqGQAAAALSURBVBhXY2AAAgAABQABqtXIUQAAAABJRU5ErkJggg==", "base64");
const url = "http://127.0.0.1/example";

async function tempDir(t: TestContext) {
  const dir = await mkdtemp(path.join(tmpdir(), "remio visual proof "));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

function jsonFile(dir: string, file: string) {
  return readFile(path.join(dir, file), "utf8").then(JSON.parse);
}

interface Scenario { events?: Iterable<[string, object]>; width?: number; text?: string }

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

type ProofEvent = [string, object];
function consoleError(value: string): ProofEvent {
  return ["Runtime.consoleAPICalled", { type: "error", args: [{ value }] }];
}

test("10,001 console errors keep the rare message and a compact failure report", async t => {
  function* events(): Generator<ProofEvent> {
    for (let i = 0; i < 10_000; i++) yield consoleError("repeat");
    yield consoleError("rare");
  }
  const { outDir, report } = await capture(t, { events: events() });
  assert.deepEqual(report.consoleErrors, ["repeat", "rare"]);
  assert.deepEqual(report.errorCounts.console, { totalCount: 10_001, omittedCount: 9999, truncatedCount: 0 });
  assert.equal(report.passed, false);
  assert.equal(report.diagnostics.length, 1);
  assert.doesNotMatch(report.diagnostics[0], /repeat|rare/);
  assert.ok((await readFile(path.join(outDir, "visual-proof-report.json"))).length < 4096);
  assert.deepEqual(await readFile(path.join(outDir, report.screenshot)), png);
  const manifest = await jsonFile(outDir, "manifest.json");
  assert.deepEqual(manifest.artifacts.map((a: { kind: string; path: string }) => [a.kind, a.path]),
    [["screenshot", report.screenshot], ["report", "visual-proof-report.json"]]);
});

test("distinct overlength log entries are capped independently of other sources", async t => {
  function* events(): Generator<ProofEvent> {
    for (let i = 0; i < 300; i++) {
      yield ["Log.entryAdded", { entry: { level: "error", text: i + ":" + "x".repeat(4096) } }];
    }
    yield consoleError("small");
    yield ["Runtime.exceptionThrown", { exceptionDetails: { text: "exception" } }];
    yield ["Network.loadingFailed", { requestId: "404", errorText: "missing" }];
  }
  const { outDir, report } = await capture(t, { events: events() });
  assert.equal(report.passed, false);
  assert.deepEqual(report.errorCounts.log, { totalCount: 300, omittedCount: 292, truncatedCount: 300 });
  assert.deepEqual(report.logErrors, Array.from({ length: 8 }, (_, i) => (i + ":").padEnd(512, "x")));
  assert.deepEqual([report.consoleErrors, report.exceptions, report.networkErrors],
    [["small"], ["exception"], ["missing 404"]]);
  for (const source of ["console", "exception", "network"] as const) {
    assert.deepEqual(report.errorCounts[source], { totalCount: 1, omittedCount: 0, truncatedCount: 0 });
  }
  assert.deepEqual(report.diagnostics, ["console: small", "exception: exception", "log: 300 errors (8 samples)", "network: missing 404"]);
  assert.ok((await readFile(path.join(outDir, "visual-proof-report.json"))).length < 8192);
});
