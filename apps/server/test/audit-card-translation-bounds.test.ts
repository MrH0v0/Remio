import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { getEventListeners } from "node:events";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { promisify } from "node:util";
import { CardTranslator, defaultNeonInvoke } from "../src/card-translator.ts";

function fixture(t: TestContext) {
  const dir = mkdtempSync(path.join(tmpdir(), "remio 翻译 "));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("progress frames larger than the reader heap are discarded and split UTF-8 survives the final unterminated line", async t => {
  const dir = fixture(t);
  const cli = path.join(dir, "fake.mjs");
  const ack = path.join(dir, "ack");
  writeFileSync(cli, String.raw`
    import { once } from "node:events";
    import { existsSync } from "node:fs";
    import { setTimeout } from "node:timers/promises";
    const frame = JSON.stringify({event: "progress", detail: "x".repeat(8192)}) + "\r\n";
    for (let i = 0; i < 8192; i++) {
      if (!process.stdout.write(frame)) await once(process.stdout, "drain");
    }
    const final = Buffer.from(JSON.stringify({event: "result", result: {response: "中文最终正文"}}));
    const split = final.indexOf(Buffer.from("中")) + 1;
    process.stdout.write(final.subarray(0, split));
    // Wait until the reader has received the first byte of the character.
    const deadline = Date.now() + 10_000;
    while (!existsSync(process.argv[2])) {
      if (Date.now() > deadline) throw new Error("reader did not acknowledge split character");
      await setTimeout(5);
    }
    process.stdout.write(final.subarray(split));
  `);
  const translator = new URL("../src/card-translator.ts", import.meta.url).href;
  const reader = `
    import { defaultNeonInvoke } from ${JSON.stringify(translator)};
    import { spawn } from "node:child_process";
    import { writeFileSync } from "node:fs";
    const [cli, ack] = process.argv.slice(1);
    const result = await defaultNeonInvoke("card", "test", undefined, {
      spawnCli() {
        const child = spawn(process.execPath, [cli, ack], {stdio: ["ignore", "pipe", "pipe"], windowsHide: true});
        child.stdout.on("data", chunk => {
          if (chunk.includes(Buffer.from("中")[0])) writeFileSync(ack, "");
        });
        return child;
      }
    });
    process.stdout.write(result);
  `;
  const { stdout, stderr } = await promisify(execFile)(process.execPath,
    ["--max-old-space-size=32", "--input-type=module", "-e", reader, cli, ack],
    { timeout: 20_000, windowsHide: true });
  assert.equal(stdout, "中文最终正文");
  assert.equal(stderr, "");
});

const delta = (text: string) => JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", text_delta: text } });
const result = (text: string) => JSON.stringify({ event: "result", result: { response: text } });

for (const [name, output, error] of [
  ["unterminated line", "界".repeat(43), /单行超出大小上限/],
  ["accumulated deltas", [delta("界".repeat(8)), delta("界".repeat(8))].join("\r\n") + "\n", /翻译结果超出大小上限/],
  ["final response", result("界".repeat(11)) + "\n", /翻译结果超出大小上限/],
] as const) {
  test(name + " over budget stops the live CLI and releases its resources", async t => {
    const cli = path.join(fixture(t), "oversize.cjs");
    writeFileSync(cli, "process.stdout.write(" + JSON.stringify(output) + ");setTimeout(() => process.exit(97), 15000);");
    const child = spawn(process.execPath, [cli], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
    const controller = new AbortController();
    const timers = t.mock.method(globalThis, "setTimeout");
    const clears = t.mock.method(globalThis, "clearTimeout");
    const start = Date.now();
    await assert.rejects(defaultNeonInvoke("", "test", controller.signal, {
      spawnCli: () => child, maxLineBytes: 128, maxResultBytes: 32,
    }), error);
    assert.ok(Date.now() - start < 10_000);
    assert.ok(child.killed && (child.exitCode !== null || child.signalCode !== null));
    assert.ok(child.stdout.destroyed && child.stderr.destroyed);
    assert.equal(child.stdout.listenerCount("data") + child.stderr.listenerCount("data"), 0);
    assert.equal(child.listenerCount("error") + child.listenerCount("close"), 0);
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
    const timer = timers.mock.calls.find(call => call.arguments[1] === 45_000)?.result;
    assert.ok(timer && clears.mock.calls.some(call => call.arguments[0] === timer));
  });
}

test("delta fallback, authoritative final result and stderr tail preserve CLI outcomes", async t => {
  const cli = path.join(fixture(t), "output.cjs");
  writeFileSync(cli, String.raw`
    process.stdout.write(process.argv[2]);
    process.stderr.write("OLD".repeat(3000) + "结束标记");
    process.exitCode = Number(process.argv[3]);
  `);
  const run = (stdout: string, code = 0) => defaultNeonInvoke("", "", undefined, {
    spawnCli: () => spawn(process.execPath, [cli, stdout, String(code)], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true }),
  });
  assert.equal(await run(delta("开始") + "\r\n" + delta("结束")), "开始结束");
  assert.equal(await run(delta("旧") + "\n" + result("新")), "新");
  await assert.rejects(run("private progress", 1), (err: Error) => {
    assert.ok(err.message.length <= 240 && err.message.endsWith("结束标记"));
    assert.doesNotMatch(err.message, /private progress/);
    return true;
  });
});

const input = (id: number) => ({ cardId: id, text: "卡片 " + id });
const key = (id: number) => id + ":" + createHash("sha256").update("\n" + input(id).text).digest("hex").slice(0, 16);
const summary = '引号"与换行\n' + "译".repeat(40);
const entry = (createdAt?: string) => ({ plainSummary: summary, actionHint: "", model: "test", createdAt });

for (const limit of ["count", "bytes"]) {
  test("oversized legacy cache and new writes respect the " + limit + " budget", async t => {
    const dir = fixture(t);
    const cachePath = path.join(dir, "card.json");
    const other = path.join(dir, "nightshift-item-translations.json");
    writeFileSync(other, "独立缓存\r\n");
    const legacy: Record<string, ReturnType<typeof entry>> = {};
    // Newest first on disk. Missing and invalid dates also have to leave first.
    for (let id = 10000; id >= 1; id--) legacy[key(id)] = entry(new Date(id * 1000).toISOString());
    legacy[key(-1)] = entry();
    legacy[key(-2)] = entry("unknown");
    writeFileSync(cachePath, JSON.stringify(legacy, null, 2));
    const newest = [10000, 9999, 9998].map(key);
    const threeBytes = Buffer.byteLength(JSON.stringify(Object.fromEntries(newest.map(k => [k, legacy[k]]))));
    const options = {
      cachePath, model: "test", invoke: async () => JSON.stringify(entry()),
      maxCacheEntries: limit === "count" ? 3 : 10002,
      maxCacheBytes: limit === "bytes" ? threeBytes : 1024 * 1024,
    };
    const translator = new CardTranslator(options);
    const disk = () => JSON.parse(readFileSync(cachePath, "utf8"));
    assert.deepEqual(Object.keys(disk()), newest);
    assert.deepEqual(Object.keys(translator["cache"]), newest);
    assert.ok((await translator.explain(input(9998))).cached);
    for (let id = 10001; id <= 10020; id++) {
      assert.equal((await translator.explain(input(id))).cached, false);
      assert.ok(Object.keys(translator["cache"]).length <= 3);
      assert.ok(statSync(cachePath).size <= options.maxCacheBytes);
    }
    const restarted = new CardTranslator(options);
    assert.ok((await restarted.explain(input(10020))).cached);
    assert.equal((await restarted.explain(input(10000))).cached, false);
    assert.equal(readFileSync(other, "utf8"), "独立缓存\r\n");
  });
}
