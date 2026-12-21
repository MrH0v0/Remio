import type { PageStyleFingerprint, StyleDriftItem } from "./types.ts";

function normalizeCss(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, " ");
}

function normalizeFontFamily(value: string): string {
  const families = value.match(/(?:[^,"']|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')+/g) ?? [];
  return families.map((family) => {
    const name = normalizeCss(family).replace(/^(["'])(.*)\1$/, (_match, _quote, inner: string) => {
      return inner.replace(/\\([\\'"])/g, "$1");
    });
    return /[,"'\\]/.test(name) ? JSON.stringify(name) : name;
  }).filter(Boolean).join(", ");
}

function toHexByte(value: number): string {
  return Math.round(Math.max(0, Math.min(255, value))).toString(16).padStart(2, "0");
}

function normalizeColor(value: string): string | undefined {
  const color = normalizeCss(value);
  if (color === "transparent") return undefined;

  const hex = color.match(/^#([\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})$/)?.[1];
  let bytes = hex && (hex.length <= 4 ? Array.from(hex, (digit) => digit + digit).join("") : hex);
  const rgb = color.match(/^rgba?\(([^)]+)\)$/)?.[1].trim().split(/[\s,/]+/);
  if (rgb && (rgb.length === 3 || rgb.length === 4)) {
    const channels = rgb.map((part, index) => {
      if (part.endsWith("%")) return Number(part.slice(0, -1)) * 255 / 100;
      return Number(part) * (index === 3 ? 255 : 1);
    });
    if (channels.every(Number.isFinite)) bytes = channels.map(toHexByte).join("");
  }
  if (!bytes) return color;

  const alpha = bytes.slice(6);
  if (alpha === "00") return undefined;
  return "#" + (alpha === "ff" ? bytes.slice(0, 6) : bytes);
}

const colorDimensions = [
  { key: "backgroundColors", label: "背景色", normalize: normalizeColor },
  { key: "textColors", label: "文字色", normalize: normalizeColor },
  { key: "accentColors", label: "强调色", normalize: normalizeColor },
] as const;
const legacyColors = { key: "colors", label: "颜色", normalize: normalizeColor } as const;
const otherDimensions = [
  { key: "fontFamilies", label: "字体", normalize: normalizeFontFamily },
  { key: "fontSizes", label: "字号", normalize: normalizeCss },
  { key: "borderRadii", label: "圆角", normalize: normalizeCss },
  { key: "boxShadows", label: "阴影", normalize: normalizeCss },
  { key: "spacings", label: "容器内边距", normalize: normalizeCss },
] as const;
const allDimensions = [legacyColors, ...colorDimensions, ...otherDimensions];
type Dimension = typeof allDimensions[number];

function normalizeTokens(values: string[], normalize: Dimension["normalize"]) {
  const observed = new Map<string, number>();
  let sampleCount = 0;
  let maxCount = 0;
  for (const value of values) {
    const token = normalize(value);
    if (!token) continue;
    const count = (observed.get(token) ?? 0) + 1;
    observed.set(token, count);
    sampleCount++;
    maxCount = Math.max(maxCount, count);
  }

  // Keep the most frequent value when sampling is sparse. An all-equal set
  // carries no frequency signal, including an already compacted fingerprint.
  const minimumCount = Math.min(Math.max(2, Math.ceil(sampleCount * 0.05)), maxCount);
  const frequent = [...observed].filter(([, count]) => count >= minimumCount).map(([token]) => token).sort();
  const dominant = maxCount >= 2 && maxCount >= sampleCount * 2 / 3
    ? frequent.find(token => observed.get(token) === maxCount) : undefined;
  return { observed, frequent, dominant };
}

function hasColorRoles(page: PageStyleFingerprint): boolean {
  return colorDimensions.some(({ key }) => page[key] !== undefined);
}

function valuesFor(page: PageStyleFingerprint, key: Dimension["key"]): string[] | undefined {
  if (key === "colors" && page.colors.length === 0) {
    return colorDimensions.flatMap((dimension) => page[dimension.key] ?? []);
  }
  return page[key];
}

export function compactStyleFingerprint(page: PageStyleFingerprint): PageStyleFingerprint {
  const compact = { ...page };
  for (const { key, normalize } of allDimensions) {
    const values = page[key];
    if (values) compact[key] = normalizeTokens(values, normalize).frequent;
  }
  return compact;
}

function tokenSample(tokens: string[]) {
  const text = tokens.slice(0, 8).join(" / ").replaceAll(String.fromCharCode(0xb7), "[U+00B7]");
  return tokens.length > 8 || text.length > 96 ? text.slice(0, 96) + "…（共 " + tokens.length + " 项）" : text;
}

export function compareToStyleBaseline(baseline: PageStyleFingerprint) {
  const prepared = new Map<Dimension["key"], ReturnType<typeof normalizeTokens>>();
  for (const { key, normalize } of allDimensions) {
    const values = valuesFor(baseline, key);
    if (values) prepared.set(key, normalizeTokens(values, normalize));
  }
  return (page: PageStyleFingerprint): StyleDriftItem[] => {
    const drift: StyleDriftItem[] = [];
    const colors = hasColorRoles(baseline) && hasColorRoles(page) ? colorDimensions : [legacyColors];
    for (const { key, label, normalize } of [...colors, ...otherDimensions]) {
      const expected = prepared.get(key);
      const actualValues = valuesFor(page, key);
      if (!expected || !actualValues) continue;
      const actual = normalizeTokens(actualValues, normalize);
      const removed = expected.frequent.filter(token => !actual.observed.has(token));
      const added = actual.frequent.filter(token => !expected.observed.has(token));
      // The previous dominant color may survive on a single element after a theme change.
      const shifted = normalize === normalizeColor && expected.dominant && actual.dominant && expected.dominant !== actual.dominant;
      if (!removed.length && !added.length && !shifted) continue;
      const expectedValue = tokenSample(removed.length ? removed : shifted ? [expected.dominant!] : []);
      const actualValue = tokenSample(added.length ? added : shifted ? [actual.dominant!] : []);
      drift.push({
        url: page.url,
        paneId: page.paneId,
        property: key,
        expected: expectedValue,
        actual: actualValue,
        summary: label + "与基准不同（基准 " + (expectedValue || "无") + "，当前 " + (actualValue || "无") + "）。",
      });
    }
    return drift;
  };
}

export function detectStyleDrift(pages: PageStyleFingerprint[], baselinePaneId?: string): StyleDriftItem[] {
  const index = baselinePaneId === undefined ? 0 : pages.findIndex(page => page.paneId === baselinePaneId);
  if (index === -1) throw new Error("找不到基准画板 " + baselinePaneId);
  if (!pages.length) return [];
  const compare = compareToStyleBaseline(pages[index]);
  return pages.flatMap((page, i) => i === index ? [] : compare(page));
}

function markdownCode(value: string): string {
  const content = value.replace(/[\r\n]+/g, " ");
  let fence = "`";
  for (const run of content.match(/`+/g) ?? []) {
    if (run.length >= fence.length) fence = run + "`";
  }
  return fence.length > 1 ? fence + " " + content + " " + fence : fence + content + fence;
}

export function formatBaselineTokensMarkdown(fingerprint: PageStyleFingerprint): string {
  const lines = ["# 基准设计 Token", "", "页面 " + markdownCode(fingerprint.url)];
  if (fingerprint.paneId !== undefined) lines.push("", "画板 " + markdownCode(fingerprint.paneId));
  const colors = hasColorRoles(fingerprint) ? colorDimensions : [legacyColors];
  for (const { key, label, normalize } of [...colors, ...otherDimensions]) {
    const values = valuesFor(fingerprint, key);
    if (!values) continue;
    const { frequent } = normalizeTokens(values, normalize);
    lines.push("", "## " + label, "");
    lines.push(...(frequent.length === 0 ? ["- 无"] : frequent.map((token) => "- " + markdownCode(token))));
  }
  return lines.join("\n").replaceAll(String.fromCharCode(0xb7), "[U+00B7]") + "\n";
}
