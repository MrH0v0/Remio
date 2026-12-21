import assert from "node:assert/strict";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { AutoloopClient } from "../src/autoloop-client.ts";

const client = new AutoloopClient({
  url: "http://127.0.0.1", ownerKey: "test-owner", sourceKey: "test-source", sourceName: "local",
});

function serve(t: TestContext, chunks: Iterable<Uint8Array>, idle = false) {
  const iterator = chunks[Symbol.iterator]();
  const stats = { pulls: 0, cancels: 0 };
  const waiting = Promise.withResolvers<void>();
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      stats.pulls++;
      const next = iterator.next();
      if (!next.done) controller.enqueue(next.value);
      else if (idle) waiting.resolve();
      else controller.close();
    },
    cancel() { stats.cancels++; },
  }, { highWaterMark: 0 });
  t.mock.method(globalThis, "fetch", async () => new Response(body));
  return { body, stats, waiting: waiting.promise };
}

async function collect(limit: number) {
  const facts = [];
  for await (const fact of client.streamFacts(0, undefined, limit)) facts.push(fact);
  return facts;
}

function frame(seq: number, text = "") {
  return Buffer.from("data: " + JSON.stringify({ seq, text }));
}

test("exact-budget UTF-8 frames survive bytewise splits, mixed delimiters and EOF", async t => {
  const text = "中文😀 test-owner";
  const delimiters = ["\r\n\r\n", "\n\r\n", "\r\n\n", "\n\n", ""];
  const bytes = Buffer.concat(delimiters.flatMap((delimiter, seq) => [frame(seq, text), Buffer.from(delimiter)]));
  const { body } = serve(t, Array.from(bytes, (_, i) => bytes.subarray(i, i + 1)));
  const facts = await collect(frame(0, text).length);
  assert.deepEqual(facts, delimiters.map((_, seq) => ({ seq, raw: { seq, text: "中文😀 [redacted]" } })));
  assert.equal(body.locked, false);
});

for (const ending of ["", "\r\n\r\n"]) {
  test(`one oversized ${ending ? "terminated" : "unfinished"} frame stops after earlier frames in the same chunk`, async t => {
    const valid = frame(1, "中");
    const over = frame(3, "中文");
    const limit = over.length - 1;
    const chunk = Buffer.concat([valid, Buffer.from("\n\n"), frame(2), Buffer.from("\r\n\r\n"),
      over, Buffer.from(ending)]);
    const { body, stats } = serve(t, [chunk, frame(4)]);
    const facts = await collect(limit);
    assert.deepEqual(facts.map(fact => fact.seq), [1, 2]);
    assert.deepEqual(stats, { pulls: 1, cancels: 1 });
    assert.equal(body.locked, false);
  });
}

test("a possible delimiter over the limit is charged to the payload when it remains incomplete at EOF", async t => {
  const valid = frame(1);
  const { body } = serve(t, [valid, Buffer.from("\r\n\r")]);
  assert.deepEqual(await collect(valid.length), []);
  assert.equal(body.locked, false);
});

test("abort settles a pending in-memory read and releases its lock", { timeout: 5000 }, async t => {
  const { body, stats, waiting } = serve(t, [Buffer.from('data: {"seq":1}\n\npartial')], true);
  const controller = new AbortController();
  const stream = client.streamFacts(0, controller.signal);
  assert.equal((await stream.next()).value.seq, 1);
  const pending = stream.next();
  await waiting;
  controller.abort();
  assert.equal((await pending).done, true);
  assert.equal(stats.cancels, 1);
  assert.equal(body.locked, false);
});

test("fragmented near-limit frame visits each input byte once with one bounded decode", async t => {
  const count = 32_768;
  const fragment = Buffer.from("abcdefgh");
  const prefix = Buffer.from('data: {"seq":9,"text":"');
  const suffix = Buffer.from('"}\r\n\r\n');
  const limit = prefix.length + count * fragment.length + suffix.length - 4;
  let visits = 0;
  const iterate = fragment[Symbol.iterator].bind(fragment);
  Object.defineProperty(fragment, Symbol.iterator, { value: function* () {
    for (const byte of iterate()) {
      visits++;
      yield byte;
    }
  } });
  function* chunks() {
    yield prefix;
    for (let i = 0; i < count; i++) yield fragment;
    yield suffix;
  }
  const { body } = serve(t, chunks());
  const decode = TextDecoder.prototype.decode;
  let decodedBytes = 0;
  let peakCapacity = 0;
  t.mock.method(TextDecoder.prototype, "decode", function (this: TextDecoder, ...args: Parameters<typeof decode>) {
    const input = args[0];
    if (ArrayBuffer.isView(input)) {
      decodedBytes += input.byteLength;
      peakCapacity = Math.max(peakCapacity, input.buffer.byteLength);
    }
    return decode.apply(this, args);
  });
  const start = performance.now();
  const facts = await collect(limit);
  const elapsed = performance.now() - start;
  assert.deepEqual(facts.map(f => f.seq), [9]);
  assert.equal(facts[0].raw.text, "abcdefgh".repeat(count));
  assert.equal(visits, count * fragment.length);
  assert.ok(decodedBytes >= limit && decodedBytes <= limit + 4);
  assert.ok(peakCapacity >= limit && peakCapacity <= limit + 4);
  assert.ok(elapsed < 5000, `fragmented frame took ${elapsed} ms`);
  assert.equal(body.locked, false);
});
