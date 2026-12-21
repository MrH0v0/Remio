import assert from "node:assert/strict";
import test from "node:test";
import { compactStyleFingerprint, detectStyleDrift, formatBaselineTokensMarkdown } from "../src/stage/style-drift.ts";
import type { PageStyleFingerprint } from "../src/stage/types.ts";

function makeFingerprint(paneId: string, changes: Partial<PageStyleFingerprint> = {}): PageStyleFingerprint {
  return {
    paneId,
    url: "http://127.0.0.1:5000/dashboard",
    colors: ["#fff", "#111", "#26f"],
    backgroundColors: ["#fff"],
    textColors: ["#111"],
    accentColors: ["#26f"],
    fontFamilies: ['"Open Sans", Arial'],
    fontSizes: ["14px"],
    borderRadii: ["4px"],
    boxShadows: ["rgb(0, 0, 0) 0px 1px 2px"],
    spacings: ["8px 16px"],
    ...changes,
  };
}

test("detects all eight dimensions and distinguishes panes sharing a URL", () => {
  const baseline = makeFingerprint("overview");
  const actual = makeFingerprint("details", {
    backgroundColors: ["#eee"],
    textColors: ["#222"],
    accentColors: ["#f42"],
    fontFamilies: ["Inter, sans-serif"],
    fontSizes: ["16px"],
    borderRadii: ["8px"],
    boxShadows: ["rgb(0, 0, 0) 0px 2px 4px"],
    spacings: ["16px"],
  });
  const expectedTokens = [
    ["backgroundColors", "#ffffff", "#eeeeee"],
    ["textColors", "#111111", "#222222"],
    ["accentColors", "#2266ff", "#ff4422"],
    ["fontFamilies", "open sans, arial", "inter, sans-serif"],
    ["fontSizes", "14px", "16px"],
    ["borderRadii", "4px", "8px"],
    ["boxShadows", "rgb(0, 0, 0) 0px 1px 2px", "rgb(0, 0, 0) 0px 2px 4px"],
    ["spacings", "8px 16px", "16px"],
  ];
  const drift = detectStyleDrift([baseline, actual]);
  assert.deepEqual(drift.map(({ property, expected, actual }) => [property, expected, actual]), expectedTokens);
  assert.ok(drift.every((item) => item.paneId === "details" && item.url === baseline.url && item.summary?.includes("基准")));
  const reverse = detectStyleDrift([baseline, actual], "details");
  assert.deepEqual(reverse.map(({ property, expected, actual }) => [property, actual, expected]), expectedTokens);
  assert.ok(reverse.every((item) => item.paneId === "overview"));
  assert.throws(() => detectStyleDrift([baseline, actual], "missing"), /找不到基准画板 missing/);
  assert.throws(() => detectStyleDrift([], "missing"), /找不到基准画板/);
  assert.deepEqual(detectStyleDrift([]), []);
  const first = makeFingerprint("first", { backgroundColors: [...Array<string>(40).fill("#fff"), "#121212"] });
  const second = makeFingerprint("second", { backgroundColors: ["#fff", ...Array<string>(40).fill("#121212")] });
  assert.deepEqual(detectStyleDrift([first, second]).map(item => [item.property, item.expected, item.actual]),
    [["backgroundColors", "#ffffff", "#121212"]]);
});

test("normalizes color and font equivalents and ignores low-frequency noise", () => {
  const baseline = makeFingerprint("first", {
    backgroundColors: ["#FFF", "#ffffff", "rgba(255, 255, 255, 100%)", "transparent"],
    textColors: ["#1234", "#11223344", "rgba(1, 2, 3, 0)", "#abc0"],
    accentColors: ["#26f", "#2266ff", "#aabbcc", "#2266ffff"],
    fontFamilies: ['"OPEN SANS", Arial'],
  });
  const actual = makeFingerprint("second", {
    backgroundColors: ["rgb(100% 100% 100% / 100%)", "#fff", "#ffffffff", "rgba(95 42 22 / 0%)", "#123456"],
    textColors: ["rgb(17 34 51 / 26.6667%)", "#11223344", "#12345600"],
    accentColors: ["#aabbcc", "#abc", "rgb(34, 102, 255)", "rgba(34, 102, 255, 1)", "#123"],
    fontFamilies: [" 'open   sans' , ARIAL "],
  });
  assert.deepEqual(detectStyleDrift([baseline, actual]), []);
  const compact = compactStyleFingerprint(baseline);
  assert.deepEqual(compact.backgroundColors, ["#ffffff"]);
  assert.deepEqual(compact.textColors, ["#11223344"]);
  assert.deepEqual(compact.accentColors, ["#2266ff"]);
  assert.deepEqual(compactStyleFingerprint(compact), compact);
  assert.equal(baseline.backgroundColors?.length, 4);
  assert.deepEqual(compactStyleFingerprint(actual).accentColors, ["#2266ff", "#aabbcc"]);
  assert.deepEqual(compactStyleFingerprint(makeFingerprint("sparse", { spacings: ["8px", "4px"] })).spacings, ["4px", "8px"]);
  const quotedFont = compactStyleFingerprint(makeFingerprint("quoted", {
    fontFamilies: ['"Editor, \\"Sans\\"", sans-serif'],
  }));
  assert.deepEqual(quotedFont.fontFamilies, ['"editor, \\"sans\\"", sans-serif']);
  assert.deepEqual(compactStyleFingerprint(quotedFont), quotedFont);

  const markdown = formatBaselineTokensMarkdown(baseline);
  assert.match(markdown, /^# 基准设计 Token\n/);
  assert.ok(markdown.includes(baseline.url) && markdown.includes("first"));
  for (const heading of ["背景色", "文字色", "强调色", "字体", "字号", "圆角", "阴影", "容器内边距"]) {
    assert.ok(markdown.includes("## " + heading));
  }
  assert.match(markdown, /## 背景色\n\n- `#ffffff`\n/);
  assert.match(markdown, /## 字体\n\n- `open sans, arial`\n/);
  assert.doesNotMatch(markdown, /transparent|aabbcc|rgba/);
  assert.equal(formatBaselineTokensMarkdown(compact), markdown);
});

test("compares role-less fingerprints using legacy colors and spacings", () => {
  const baseline: PageStyleFingerprint = {
    url: "http://127.0.0.1:5000/legacy",
    colors: ["white", "#111", "#26f"],
    fontFamilies: ["Open Sans, Arial"],
    fontSizes: ["14px"],
    spacings: ["8px 16px"],
  };
  const actual = makeFingerprint("new", {
    colors: ["white", "#111", "#26f"],
    spacings: ["16px"],
  });
  assert.deepEqual(detectStyleDrift([baseline, actual]).map(({ property }) => property), ["spacings"]);
  assert.match(formatBaselineTokensMarkdown(baseline), /## 颜色\n\n- `#111111`/);
  const differentColors = { ...actual, colors: ["#fff", "#111", "#26f"] };
  assert.deepEqual(detectStyleDrift([baseline, differentColors]).map(({ property }) => property), ["colors", "spacings"]);
});
