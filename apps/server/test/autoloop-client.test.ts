import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { AutoloopClient, loadAutoloopConfig } from "../src/autoloop-client.ts";

const ownerKey = "test-owner-token";
const sourceKey = "test-source-token";

const FETCH_BAD_PORTS = new Set([1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95,
  101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513, 514,
  515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045,
  4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6697, 10080]);

async function mockHub(t: TestContext, handle: RequestListener, keys = { ownerKey, sourceKey }, timeoutMs?: number) {
  let server!: ReturnType<typeof createServer>;
  let port = 0;
  for (let i = 0; i < 10; i++) {
    const candidate = createServer(handle);
    await new Promise<void>((resolve, reject) => {
      candidate.once("error", reject);
      candidate.listen(0, "127.0.0.1", resolve);
    });
    port = (candidate.address() as AddressInfo).port;
    if (!FETCH_BAD_PORTS.has(port)) { server = candidate; break; }
    await new Promise<void>(resolve => candidate.close(() => resolve()));
  }
  t.after(() => {
    const closed = new Promise<void>(resolve => server.close(() => resolve()));
    server.closeAllConnections();
    return closed;
  });
  const url = `http://127.0.0.1:${port}`;
  return new AutoloopClient({ url, ...keys, sourceName: "local" }, timeoutMs);
}

test("config maps credentials, normalizes URL and defaults the source name", t => {
  const dir = mkdtempSync(path.join(tmpdir(), "remio config "));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "config.json");
  for (const name of [undefined, "workspace"]) {
    writeFileSync(file, "\uFEFF" + JSON.stringify({ url: "http://127.0.0.1:3350///", owner: ownerKey, source: { key: sourceKey, name } }));
    assert.deepEqual(loadAutoloopConfig(file), { url: "http://127.0.0.1:3350", ownerKey, sourceKey, sourceName: name ?? "local" });
  }
  writeFileSync(file, ownerKey);
  assert.throws(() => loadAutoloopConfig(file), { message: "Invalid JSON in autoloop config" });
  for (const url of ["invalid-" + ownerKey, "file:///tmp", "http://user:" + sourceKey + "@localhost"]) {
    writeFileSync(file, JSON.stringify({ url, owner: ownerKey, source: { key: sourceKey } }));
    assert.throws(() => loadAutoloopConfig(file), { message: "自动化中台 URL 无效，请填写 HTTP 或 HTTPS 服务地址" });
  }
});

test("JSON endpoints use the specified methods, credentials, paths and payloads", async t => {
  const calls: unknown[] = [];
  const state = { seq: 2, agents: [], runs: [], cards: [] };
  const health = { ok: true, commit: "abc" };
  const replies = [health, state, state, { why: "triggered" }, { ok: true }, { answered: true },
    { changed: true }, { event: 7 }, { runs: [] }, { run: 8 }, { run: 9 }, { event: 10 }];
  const client = await mockHub(t, async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const result = replies[calls.length];
    calls.push([req.method, req.url, req.headers.authorization, req.headers["content-type"], body ? JSON.parse(body) : undefined]);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(result));
  });
  const summary = "😀".repeat(200);
  const detail = "🌍".repeat(4000);
  const event = {
    id: "e", type: "remio.thread-1_plan", subject: "repo/#1:bot@me",
    summary: " " + summary + "x ", detail: " " + detail + "x ", link: "https://example.org", hops: 0, extra: "omit",
  };
  const results = [
    await client.healthz(), await client.getState(), await client.getState(0), await client.getRunWhy(4),
    await client.cancelRun(4), await client.answerCard(5, { choice: 1, text: "好" }), await client.resolveCard(5, "done"),
    await client.emitEvent(event), await client.getEventOutcome(7),
    await client.triggerRule("remio:同步/a", { subject: "#1", reason: "start" }), await client.triggerRule("daily"),
    await client.emitEvent({ id: "f", type: "done" }),
  ];
  assert.deepEqual(results, replies);
  const owner = `Bearer ${ownerKey}`;
  const source = `Bearer ${sourceKey}`;
  const json = "application/json";
  assert.deepEqual(calls, [
    ["GET", "/healthz", undefined, undefined, undefined],
    ["GET", "/v1/state", owner, undefined, undefined],
    ["GET", "/v1/state?before=0", owner, undefined, undefined],
    ["GET", "/v1/runs/4/why", owner, undefined, undefined],
    ["POST", "/v1/runs/4/cancel", owner, json, {}],
    ["POST", "/v1/cards/5/answer", owner, json, { choice: 1, text: "好" }],
    ["POST", "/v1/cards/5/resolve", owner, json, { reason: "done" }],
    ["POST", "/v1/events", source, json, {
      id: event.id, type: event.type, subject: event.subject, summary, detail, link: event.link, hops: 0,
    }],
    ["GET", "/v1/events/7", source, undefined, undefined],
    ["POST", "/v1/rules/remio%3A%E5%90%8C%E6%AD%A5%2Fa/run", owner, json, { subject: "#1", reason: "start" }],
    ["POST", "/v1/rules/daily/run", owner, json, {}],
    ["POST", "/v1/events", source, json, { id: "f", type: "done" }],
  ]);
});

test("invalid events are rejected before contacting the hub", async t => {
  let requests = 0;
  const client = await mockHub(t, (_req, res) => { requests++; res.end("{}"); });
  for (const type of ["", "2event", "UPPER", "a".repeat(65)]) {
    await assert.rejects(client.emitEvent({ id: "e", type }), /event type/i);
  }
  await assert.rejects(client.emitEvent({ id: "e", type: "valid", subject: "#bad subject" }), /event subject/i);
  assert.equal(requests, 0);
});

test("hub errors report status and reason without exposing credentials", async t => {
  const client = await mockHub(t, (req, res) => {
    if (req.url === "/healthz") {
      res.writeHead(503).end("unavailable " + ownerKey);
    } else {
      res.writeHead(403).end(JSON.stringify({ error: `access denied: ${ownerKey}, ${sourceKey}` }));
    }
  });
  function forbidden(error: Error) {
    assert.match(error.message, /403.*access denied/);
    assert.ok(!error.message.includes(ownerKey) && !error.message.includes(sourceKey));
    return true;
  }
  await assert.rejects(client.getEventOutcome(1), forbidden);
  await assert.rejects(client.streamFacts(0).next(), forbidden);
  await assert.rejects(client.healthz(), { message: "Autoloop HTTP 503 Service Unavailable" });
});

test("stream decodes split UTF-8, mixed delimiters and multiple frames through EOF", async t => {
  let request;
  let finish!: () => void;
  const client = await mockHub(t, (req, res) => {
    request = [req.method, req.url, req.headers.authorization, req.headers.accept];
    res.writeHead(200, { "content-type": "text/event-stream" });
    const first = 'id: 2\nevent: fact\ndata: {"seq":2}\n\n';
    const next = Buffer.from('id: 3\r\nevent: fact\r\ndata: {"seq":3,\r\ndata: "text":"中文"}\r\n\r\n');
    const split = next.indexOf("中") + 1;
    res.write(Buffer.concat([Buffer.from(first), next.subarray(0, split)]));
    finish = () => res.end(Buffer.concat([next.subarray(split), Buffer.from(
      ': keepalive\n\ndata: broken\n\ndata: {"seq":4}\n\ndata: {"seq":5}',
    )]));
  });
  const facts = client.streamFacts(1);
  assert.deepEqual(await facts.next(), { done: false, value: { seq: 2, raw: { seq: 2 } } });
  finish();
  const remaining = [];
  for await (const fact of facts) remaining.push(fact);
  assert.deepEqual(remaining, [
    { seq: 3, raw: { seq: 3, text: "中文" } }, { seq: 4, raw: { seq: 4 } }, { seq: 5, raw: { seq: 5 } },
  ]);
  assert.deepEqual(request, ["GET", "/v1/stream?after=1", `Bearer ${ownerKey}`, "text/event-stream"]);
});

test("aborting an idle stream ends a pending read and closes the connection", { timeout: 5000 }, async t => {
  const closed = Promise.withResolvers<void>();
  const client = await mockHub(t, (_req, res) => {
    res.on("close", closed.resolve);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write('data: {"seq":1}\n\n');
  });
  const controller = new AbortController();
  const stream = client.streamFacts(0, controller.signal);
  assert.equal((await stream.next()).value.seq, 1);
  const pending = stream.next();
  controller.abort();
  assert.equal((await pending).done, true);
  await closed.promise;
  assert.equal((await client.streamFacts(1, controller.signal).next()).done, true);
});

test("JSON reads time out mid-body and propagate caller abort through a pending request", { timeout: 5000 }, async t => {
  const cancel = new AbortController();
  const closed = Promise.withResolvers<void>();
  const client = await mockHub(t, (req, res) => {
    if (req.url === "/v1/state") {
      res.once("close", closed.resolve);
      cancel.abort(new Error("用户取消 " + ownerKey));
    } else {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.write("{");
    }
  }, { ownerKey, sourceKey }, 250);
  await assert.rejects(client.healthz(), { name: "TimeoutError" });
  await assert.rejects(client.getState(undefined, cancel.signal), { message: "用户取消 [redacted]" });
  await closed.promise;
});

test("HTTP, worker, transport and stream errors redact encoded keys and bearer credentials", async t => {
  const keys = { ownerKey: "owner:@/+", sourceKey: "src$&/?" };
  const secretText = [keys.ownerKey, keys.sourceKey, encodeURIComponent(keys.ownerKey), encodeURIComponent(keys.sourceKey),
    encodeURIComponent(keys.ownerKey).replace("%2F", "%2f"), "Bearer foreign.token-123", "Bearer%20foreign.token-123"].join(" ");
  const client = await mockHub(t, (req, res) => {
    if (req.url === "/v1/events/2") return res.end(JSON.stringify({ runs: [{ state: "failed", error: secretText }] }));
    res.writeHead(403).end(JSON.stringify({ error: secretText }));
  }, keys);
  function check(error: Error) {
    assert.match(error.message, /\[redacted\]/);
    assert.doesNotMatch(error.message, /owner|src|foreign/);
    assert.equal(error.cause, undefined);
    return true;
  }
  await assert.rejects(client.getState(), check);
  await assert.rejects(client.streamFacts(0).next(), check);
  assert.doesNotMatch(JSON.stringify(await client.getEventOutcome(2)), /owner|src|foreign/);
  const transport = t.mock.method(globalThis, "fetch", async () => { throw new Error(secretText, { cause: keys.ownerKey }); });
  await assert.rejects(client.getState(), check);
  await assert.rejects(client.streamFacts(0).next(), check);
  transport.mock.restore();
  t.mock.method(globalThis, "fetch", async () => new Response(new ReadableStream({
    pull() { throw new Error("原始断流 " + secretText); },
  })));
  const cancel = t.mock.method(ReadableStreamDefaultReader.prototype, "cancel", async () => { throw Error("secondary failure"); });
  await assert.rejects(client.streamFacts(0).next(), (error: Error) => {
    assert.match(error.message, /原始断流/);
    return check(error);
  });
  assert.equal(cancel.mock.callCount(), 1);
});
