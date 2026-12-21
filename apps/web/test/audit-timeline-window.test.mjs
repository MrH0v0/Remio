import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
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
const { filterTimeline, timelineWindow, earlierTimelineStart, toggleTimelineDetail, TIMELINE_PAGE_SIZE, ThreadView } =
  await import("../src/components/ThreadView.tsx");
const { ConfirmProvider } = await import("../src/components/ConfirmDialog.tsx");
hooks.deregister();

const kinds = ["info", "mandate", "worker_round", "verify", "review", "human_card", "supervisor", "error", "info", "info"];
const slots = { all: [0, 2, 3, 6, 7, 8, 9], key: [1, 2, 3, 4, 5, 6, 7, 8] };

function history(prefix) {
  return Object.freeze(Array.from({ length: 5_000 }, (_, i) => {
    const slot = i % kinds.length;
    return Object.freeze({
      id: prefix + i, at: new Date(i * 1000).toISOString(), kind: kinds[slot], actor: "remio",
      title: slot === 2 ? "合入分支" : slot === 6 ? "合并分支" : "进度",
      summary: "记录 " + prefix + i, detail: "details",
      postMergeNotice: slot === 8 ? { message: "更新完成" } : undefined,
    });
  }));
}

for (const mode of ["all", "key"]) {
  test(mode + " filters once and pages all 5,000 interleaved records in source order", () => {
    const source = history("a");
    let reads = 0;
    const counted = new Proxy(source, {
      get(target, key, receiver) {
        if (typeof key === "string" && /^\d+$/.test(key)) reads++;
        return Reflect.get(target, key, receiver);
      },
    });
    const filtered = filterTimeline(counted, mode);
    const expected = source.filter((_, i) => slots[mode].includes(i % 10));
    assert.deepEqual(filtered, expected);
    assert.equal(reads, source.length);
    let page = timelineWindow(filtered, null);
    assert.deepEqual(page.visible, expected.slice(-TIMELINE_PAGE_SIZE));
    while (page.start > 0) {
      const previous = page;
      page = timelineWindow(filtered, earlierTimelineStart(previous.start));
      assert.equal(previous.start - page.start, Math.min(TIMELINE_PAGE_SIZE, previous.start));
      assert.deepEqual(page.visible, expected.slice(page.start));
    }
    assert.deepEqual(page.visible, expected);
    assert.equal(reads, source.length);
  });

  test(mode + " keeps the old first row, details and new tail together after an append", () => {
    const source = history("b");
    const filtered = filterTimeline(source, mode);
    const first = timelineWindow(filtered, null);
    // Cover both reading the initial window and having explicitly loaded an earlier page.
    for (const anchor of [first.start, earlierTimelineStart(first.start)]) {
      const before = timelineWindow(filtered, anchor);
      const id = before.visible[0].id;
      const previous = new Set();
      const expanded = toggleTimelineDetail(previous, id);
      const extra = { ...source[3], id: "new" };
      const updated = filterTimeline([...source, extra], mode);
      const after = timelineWindow(updated, anchor);
      assert.deepEqual(after.visible, [...before.visible, extra]);
      assert.deepEqual(after.visible.filter(row => expanded.has(row.id)), [before.visible[0]]);
      assert.equal(previous.size, 0);
      assert.equal(toggleTimelineDetail(expanded, id).size, 0);
      assert.deepEqual([...expanded], [id]);
      assert.deepEqual(timelineWindow(updated, null).visible, updated.slice(-TIMELINE_PAGE_SIZE));
    }
  });
}

test("independent threads with overlapping IDs own their windows and expanded details", () => {
  const a = filterTimeline(history("same"), "all");
  const b = filterTimeline(history("same"), "all");
  const page = timelineWindow(a, earlierTimelineStart(timelineWindow(a, null).start));
  const other = timelineWindow(b, null);
  const id = page.visible.at(-1).id;
  const aDetails = toggleTimelineDetail(new Set(), id);
  const bDetails = toggleTimelineDetail(new Set(), other.visible[0].id);
  assert.equal(other.visible.length, TIMELINE_PAGE_SIZE);
  assert.equal(other.visible.at(-1).id, id);
  assert.notEqual(other.visible.at(-1), page.visible.at(-1));
  assert.equal(bDetails.has(id), false);
  assert.equal(aDetails.has(other.visible[0].id), false);
  assert.equal(aDetails.has(id), true);
  assert.deepEqual(timelineWindow([], null), { start: 0, visible: [] });
});

test("ThreadView initially renders only recent cards, with the exact total and remaining count", () => {
  const thread = { id: "a", status: "executing", title: "Timeline", workdir: "project", timeline: history("row") };
  const html = renderToStaticMarkup(createElement(ConfirmProvider, null, createElement(ThreadView, { thread })));
  assert.equal((html.match(/class="feed-event"/g) ?? []).length, TIMELINE_PAGE_SIZE);
  assert.ok(html.includes("3500 条事件"));
  assert.ok(html.includes("加载更早记录（剩余 " + (3500 - TIMELINE_PAGE_SIZE) + " 条）"));
  assert.ok(html.includes("记录 row4999"));
  assert.ok(!html.includes("记录 row0<"));
});
