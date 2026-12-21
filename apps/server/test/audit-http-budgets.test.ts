import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { IncomingMessage, request, ServerResponse } from "node:http";
import { Socket } from "node:net";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { RemioOrchestrator } from "../src/orchestrator.ts";
import { createRemioServer } from "../src/server.ts";
import { RemioStore } from "../src/store.ts";
import type { StoreListener } from "../src/store.ts";

function fixture(t: TestContext) {
  const root = mkdtempSync(path.join(tmpdir(), "remio-http-budgets-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = new RemioStore(path.join(root, "state.json"));
  const orchestrator = new RemioOrchestrator({ store, runner: {
    async runStage() { throw Error("Unexpected stage"); }, async cleanupThread() {},
  } });
  return { store, orchestrator, server: createRemioServer({ store, orchestrator }) };
}

function localMessage(method: string, url: string) {
  const req = new IncomingMessage(new Socket());
  req.method = method;
  req.url = url;
  req.headers.host = "127.0.0.1";
  return req;
}

for (const mode of ["drain", "frames", "bytes", "timeout"]) {
  test("SSE backpressure: " + mode, t => {
    const { server, store } = fixture(t);
    t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
    let releases = 0;
    const subscribe = store.subscribe.bind(store);
    t.mock.method(store, "subscribe", (listener: StoreListener) => {
      const unsubscribe = subscribe(listener);
      return () => { releases++; unsubscribe(); };
    });
    function connect(accept: (count: number) => boolean) {
      const req = localMessage("GET", "/api/events");
      const res = new ServerResponse(req);
      const frames: string[] = [];
      t.mock.method(res, "write", (frame: string) => {
        frames.push(frame);
        return accept(frames.length);
      });
      const destroy = t.mock.method(res, "destroy");
      server.emit("request", req, res);
      return { res, frames, destroy };
    }
    // Exercise both a blocked greeting and a large accepted event that crosses the high-water mark.
    const slow = connect(count => mode === "drain" ? ![1, 3, 4].includes(count) : count !== 1);
    const fast = connect(() => true);
    const publish = (reason: string) => store.notifyAutoloopUpdated(reason);
    if (mode === "drain") {
      publish("first");
      assert.equal(slow.frames.length, 1);
      slow.res.emit("drain");
      assert.deepEqual(slow.frames, fast.frames);
      publish("大".repeat(350_000));
      publish("second");
      publish("third");
      assert.equal(slow.frames.length, 3);
      slow.res.emit("drain");
      assert.equal(slow.frames.length, 4);
      publish("fourth");
      slow.res.emit("drain");
      publish("fifth");
      assert.deepEqual(slow.frames, fast.frames);
      t.mock.timers.tick(15_000);
      assert.equal(slow.destroy.mock.callCount(), 0);
      slow.res.emit("close");
    } else {
      if (mode === "frames") {
        for (let i = 0; i < 64; i++) publish(String(i));
        assert.equal(releases, 0);
        publish("overflow");
      } else if (mode === "bytes") {
        publish("中".repeat(180_000));
        assert.equal(releases, 0);
        publish("文".repeat(180_000));
      } else {
        t.mock.timers.tick(14_999);
        assert.equal(releases, 0);
        t.mock.timers.tick(1);
      }
      assert.equal(slow.destroy.mock.callCount(), 1);
      assert.equal(slow.frames.length, 1);
      assert.equal(slow.res.listenerCount("drain"), 0);
      slow.res.emit("close");
      t.mock.timers.tick(15_000);
      assert.equal(slow.destroy.mock.callCount(), 1);
    }
    const delivered = slow.frames.length;
    publish("latest");
    assert.equal(releases, 1);
    assert.equal(slow.frames.length, delivered);
    assert.match(fast.frames.at(-1)!, /"reason":"latest"/);
    fast.res.emit("close");
    assert.equal(releases, 2);
  });
}

const controlLimit = 16 * 1024;
const pruneRoute = "/api/threads/prune-failed";

test("JSON reads split UTF-8 at the byte boundary and stops pulling on overflow", async t => {
  const { server, orchestrator } = fixture(t);
  const prune = t.mock.method(orchestrator, "pruneFailedThreads");
  const id = "中文";
  const json = Buffer.from(JSON.stringify({ projectId: id }));
  const body = Buffer.concat([json, Buffer.alloc(controlLimit - json.length, 32)]);
  const split = json.indexOf(id) + 1;
  for (const mode of ["boundary", "header", "chunks"]) {
    const req = localMessage("POST", pruneRoute);
    if (mode === "header") req.headers["content-length"] = String(controlLimit + 1);
    let pulls = 0;
    t.mock.method(req, "iterator", async function* () {
      pulls++; yield body.subarray(0, split);
      pulls++; yield body.subarray(split);
      if (mode !== "boundary") {
        pulls++; yield Buffer.from(" ");
        assert.fail("read past the first over-budget chunk");
      }
    });
    const res = new ServerResponse(req);
    const ended = Promise.withResolvers<string>();
    t.mock.method(res, "end", (raw: string) => ended.resolve(raw));
    server.emit("request", req, res);
    const reply = JSON.parse(await ended.promise);
    if (mode === "boundary") {
      assert.equal(res.statusCode, 200);
      assert.equal(prune.mock.calls[0].arguments[0], id);
      assert.equal(pulls, 2);
    } else {
      assert.equal(res.statusCode, 413);
      assert.match(reply.error, /16384 字节/);
      assert.equal(pulls, mode === "header" ? 0 : 3);
    }
    assert.equal(prune.mock.callCount(), 1);
  }
});

test("loopback HTTP returns a JSON 413 before the upload finishes", { timeout: 10_000 }, async t => {
  const { server, orchestrator } = fixture(t);
  const prune = t.mock.method(orchestrator, "pruneFailedThreads");
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const port = (server.address() as AddressInfo).port;
  for (const declared of [true, false]) {
    const req = request({ host: "127.0.0.1", port, method: "POST", path: pruneRoute,
      headers: declared ? { "Content-Length": controlLimit + 1 } : { "Transfer-Encoding": "chunked" },
    });
    try {
      const response = once(req, "response");
      if (declared) req.flushHeaders();
      else {
        req.write(Buffer.alloc(controlLimit, 32));
        req.write("x");
      }
      const [res] = await response as [IncomingMessage];
      assert.equal(res.statusCode, 413);
      assert.match(res.headers["content-type"]!, /^application\/json/);
      let raw = "";
      for await (const part of res) raw += part;
      assert.deepEqual(JSON.parse(raw), { error: "JSON 请求体超过 16384 字节上限" });
      assert.equal(prune.mock.callCount(), 0);
    } finally { req.destroy(); }
  }
});
