import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { CdpSession, waitUntil, withHeadlessBrowser } from "./cdp.ts";
import { renameWithRetry } from "./fs-utils.ts";
import { validateUpstreamUrl } from "./proxy.ts";
import { StageError } from "./session-store.ts";
import { compactStyleFingerprint, compareToStyleBaseline } from "./style-drift.ts";
import type { AuditIssueGroup, MultiPageAuditReport, PageStyleFingerprint, StageAuditContext, StageBox,
  StageColorScheme, StageViewport } from "./types.ts";

function recordIssue(group: AuditIssueGroup, message: string) {
  group.totalCount++;
  if (group.samples.length >= 8) return;
  const sample = message.slice(0, 256).replaceAll(String.fromCharCode(0xb7), "[U+00B7]").slice(0, 256);
  if (!group.samples.includes(sample)) group.samples.push(sample);
}

// Runs in an isolated world in the renderer. Walk at most 4096 nodes, with one
// reverse pass to collect descendant names without repeatedly scanning subtrees.
function inspectDocument(record: typeof recordIssue) {
  const issues: Record<string, AuditIssueGroup> = Object.fromEntries(
    ["overflow", "middleDot", "contrast", "heading", "missingAlt", "unnamedControl", "missingLabel"].map(
      key => [key, { totalCount: 0, samples: [] }]));
  const dot = String.fromCharCode(0xb7);
  const summary = (s: string) => s.slice(0, 256).replaceAll(dot, "[U+00B7]").trim().slice(0, 256);
  const issue = (key: string, message: string) => record(issues[key], message);
  const originalTitle = document.title;
  const title = summary(originalTitle);
  if (originalTitle.includes(dot)) issue("middleDot", "标题含 U+00B7");
  const root = document.documentElement;
  const scrollWidth = Math.max(root.scrollWidth, document.body?.scrollWidth ?? 0);
  if (scrollWidth > root.clientWidth) issue("overflow", scrollWidth + "px > " + root.clientWidth + "px");

  type RGB = [number, number, number];
  function parseColor(value: string) {
    if (!/^rgba?\(/i.test(value)) return;
    const channels = value.match(/[\d.]+/g)?.map(Number);
    if (channels && channels.length >= 3) return channels;
  }
  function composite(color: number[], base: RGB): RGB {
    const alpha = color[3] ?? 1;
    return [0, 1, 2].map(i => color[i] * alpha + base[i] * (1 - alpha)) as RGB;
  }
  function luminance(rgb: RGB) {
    const [r, g, b] = rgb.map(c => {
      const s = c / 255;
      return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }
  type Entry = { el: Element; parent?: Entry; hidden: boolean; visible: boolean;
    background?: RGB; opacity: number; offset: RGB; style: CSSStyleDeclaration;
    parts: (Entry | string)[]; name: string; ownText: boolean };
  const entries = new Map<Element, Entry>();
  const ids = new Map<string, Entry>();
  const labels = new Map<string, string>();
  const headings: { level: number; text: string }[] = [];
  const meta: Record<string, string> = {};
  const backgroundColors: string[] = [], textColors: string[] = [], accentColors: string[] = [];
  const fontFamilies: string[] = [], fontSizes: string[] = [], spacings: string[] = [];
  const borderRadii: string[] = [], boxShadows: string[] = [];
  // Resolve the browser's current Canvas color without mutating the audited DOM.
  const context = document.createElement("canvas").getContext("2d");
  if (context) context.fillStyle = "Canvas";
  const canvasHex = context?.fillStyle.toString().match(/^#([0-9a-f]{6})$/i)?.[1] ?? "ffffff";
  const canvas = [0, 2, 4].map(i => parseInt(canvasHex.slice(i, i + 2), 16)) as RGB;

  let nodesVisited = 0, textBudget = 1024 * 1024, truncated = false;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
  let node: Node | null = root;
  for (; node && nodesVisited < 4096; node = walker.nextNode()) {
    nodesVisited++;
    const parent = node.parentElement ? entries.get(node.parentElement) : undefined;
    if (!(node instanceof Element)) {
      if (!parent || ["script", "style", "noscript", "title"].includes(parent.el.localName)) continue;
      const text = node as Text;
      const length = Math.min(text.length, textBudget);
      if (length < text.length) truncated = true;
      textBudget -= length;
      const content = text.substringData(0, length).trim();
      if (!content) continue;
      if (parent.visible && content.includes(dot)) issue("middleDot", "可见文本含 U+00B7");
      parent.parts.push(summary(content));
      parent.ownText = true;
      continue;
    }
    const el = node, tag = el.localName;
    if (tag === "meta") {
      const key = (el.getAttribute("property") ?? el.getAttribute("name") ?? "").toLowerCase();
      if (/^(description|keywords|viewport|og:[\w:-]{1,64})$/.test(key)) meta[key] = summary(el.getAttribute("content") ?? "");
    }
    const style = getComputedStyle(el);
    const hidden = !!parent?.hidden || style.display === "none" || Number(style.opacity) === 0 ||
      (parent?.style.contentVisibility === "hidden");
    const visible = !hidden && style.visibility === "visible";
    const under = parent ? parent.background : canvas;
    let background = under;
    const fill = parseColor(style.backgroundColor);
    if (fill && (fill[3] ?? 1) === 1) background = fill.slice(0, 3) as RGB;
    else if (fill && background) background = composite(fill, background);
    if (style.backgroundImage !== "none") background = undefined;
    // Map opaque paint inside nested opacity groups to the displayed RGB.
    const parentOpacity = parent?.opacity ?? 1;
    const opacity = Number(style.opacity) * parentOpacity;
    const offset = parent?.offset ?? [0, 0, 0];
    const entry: Entry = { el, parent, style, hidden, visible, background, opacity,
      offset: opacity === parentOpacity || !under ? offset : offset.map((v, i) => v + under[i] * (parentOpacity - opacity)) as RGB,
      parts: [], name: "", ownText: false };
    entries.set(el, entry);
    if (el.getAttribute("aria-hidden") !== "true" && (visible || parent?.hidden)) parent?.parts.push(entry);
    if (el.id) ids.set(el.id, entry);
    if (!visible) continue;
    if (fill && (fill[3] ?? 1) > 0) backgroundColors.push(style.backgroundColor);
    if (tag === "a" || tag === "button" || el.getAttribute("role") === "button") {
      accentColors.push(tag === "a" || !fill || fill[3] === 0 ? style.color : style.backgroundColor);
    }
    if (style.accentColor && style.accentColor !== "auto") accentColors.push(style.accentColor);
    if (style.borderRadius && style.borderRadius !== "0px") borderRadii.push(summary(style.borderRadius));
    if (style.boxShadow !== "none") boxShadows.push(summary(style.boxShadow));
    if (["block", "flex", "grid", "inline-flex", "inline-grid", "flow-root", "inline-block"].includes(style.display) &&
        style.padding && style.padding !== "0px") spacings.push(summary(style.padding));
    if (tag === "img") {
      if (!el.hasAttribute("alt") && !["none", "presentation"].includes(el.getAttribute("role") ?? "")) issue("missingAlt", "img " + (el.getAttribute("src") ?? ""));
      entry.parts.push(summary(el.getAttribute("alt") ?? ""));
    }
  }
  truncated ||= node !== null;

  const ordered = [...entries.values()];
  for (let i = ordered.length - 1; i >= 0; i--) {
    const item = ordered[i];
    const { el, style, background } = item;
    let name = "";
    for (const part of item.parts) {
      const text = typeof part === "string" ? part : part.name;
      if (text) name = summary(name + " " + text);
      if (name.length >= 256) break;
    }
    item.name = summary(el.getAttribute("aria-label") || name);
    if (!item.visible) continue;
    const labelFor = el.localName === "label" ? el.getAttribute("for") : null;
    if (labelFor && name) labels.set(labelFor, name);
    if (!item.ownText) continue;
    textColors.push(style.color);
    fontFamilies.push(summary(style.fontFamily));
    fontSizes.push(style.fontSize);
    const color = parseColor(style.color);
    if (color && background) {
      const displayed = (paint: RGB) => luminance(paint.map((v, i) => item.offset[i] + v * item.opacity) as RGB);
      const fg = displayed(composite(color, background)), bg = displayed(background);
      const ratio = (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05);
      const px = parseFloat(style.fontSize);
      const large = px >= 24 || (px >= 56 / 3 && Number(style.fontWeight) >= 700);
      if (ratio < (large ? 3 : 4.5)) issue("contrast", ratio.toFixed(2) + ":1 " + name);
    }
  }
  const wrappingLabel = new Map<Entry, string>();
  let previousLevel = 0;
  for (const item of ordered) {
    if (!item.visible) continue;
    const { el, parent } = item, tag = el.localName, role = el.getAttribute("role");
    const label = tag === "label" ? item.name : parent && wrappingLabel.get(parent);
    if (label) wrappingLabel.set(item, label);
    if (/^h[1-6]$/.test(tag)) {
      const level = Number(tag[1]);
      headings.push({ level, text: item.name });
      if (previousLevel && level > previousLevel + 1) issue("heading", "h" + previousLevel + " 跳至 " + tag);
      previousLevel = level;
    }
    const field = el instanceof HTMLInputElement || el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement;
    const input = el instanceof HTMLInputElement ? el : undefined;
    const inputButton = input && ["button", "image", "reset", "submit"].includes(input.type);
    const action = tag === "button" || (tag === "a" && el.hasAttribute("href")) || role === "button" || role === "link" || inputButton;
    if (!action && !field) continue;
    const references = (el.getAttribute("aria-labelledby") ?? "").slice(0, 2048).trim().split(/\s+/);
    const named = el.getAttribute("aria-label")?.trim() || references.some(id => ids.get(id)?.name) ||
      el.getAttribute("title")?.trim() || labels.get(el.id) || label;
    if (action) {
      const native = inputButton && (input.type === "image" ? input.alt : input.value || ["reset", "submit"].includes(input.type));
      if (!named && !item.name && !native) issue("unnamedControl", tag + " 缺少可读名称");
    } else if (input?.type !== "hidden" && !named) issue("missingLabel", tag + " " + el.id);
  }
  if (!headings.some(h => h.level === 1)) issue("heading", "缺少 h1");
  if (backgroundColors.length === 0) backgroundColors.push("rgb(" + canvas.join(", ") + ")");
  return { title, issues, headings, meta, nodesVisited, truncated, backgroundColors, textColors, accentColors,
    fontFamilies, fontSizes, spacings, borderRadii, boxShadows, colors: [...backgroundColors, ...textColors, ...accentColors] };
}

function pageConnection(browser: CdpSession, sessionId: string) {
  const unsubscribe: (() => void)[] = [];
  return {
    send<T>(method: string, params: object = {}) { return browser.send<T>(method, params, sessionId); },
    on<T>(method: string, listener: (params: T) => void) {
      const scoped = (params: T, id?: string) => { if (id === sessionId) listener(params); };
      browser.on(method, scoped);
      unsubscribe.push(() => { browser.off(method, scoped); });
    },
    dispose() { for (const remove of unsubscribe) remove(); },
  };
}
type Page = ReturnType<typeof pageConnection>;

async function withTarget<T>(browser: CdpSession, run: (page: Page) => Promise<T>) {
  const { targetId } = await browser.send<{ targetId: string }>("Target.createTarget", { url: "about:blank" });
  let page: Page | undefined;
  try {
    const { sessionId } = await browser.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
    page = pageConnection(browser, sessionId);
    return await run(page);
  } finally {
    page?.dispose();
    await browser.send("Target.closeTarget", { targetId });
  }
}

async function withBrowser<T>(browserPath: string | undefined, run: (browser: CdpSession) => Promise<T>) {
  try {
    return await withHeadlessBrowser(browserPath, async (_port, ws) => {
      const browser = await CdpSession.connect(ws);
      try { return await run(browser); }
      finally {
        await browser.send("Browser.close").catch(() => {});
        browser.close();
      }
    });
  } catch (error) {
    if (error instanceof Error && error.message.includes("GPU process isn't usable"))
      throw new StageError(503, "本机浏览器的 GPU 进程未能启动，无法截图");
    if (error instanceof Error && error.message === "Timed out waiting for browser debugging port")
      throw new StageError(503, "本机浏览器调试端口启动超时，无法截图");
    if (error instanceof Error && error.message.startsWith("Edge/Chrome not found"))
      throw new StageError(503, error.message);
    throw error;
  }
}

// Each CDP request/source has a separate counter. Only in-flight URL samples
// are cached; a failed request still counts after its URL has been evicted.
function collectErrors(page: Page) {
  const groups = { console: { totalCount: 0, samples: [] }, exception: { totalCount: 0, samples: [] },
    network: { totalCount: 0, samples: [] } } satisfies Record<string, AuditIssueGroup>;
  type Arg = { value?: unknown; description?: string; unserializableValue?: string };
  page.on<{ type: string; args: Arg[] }>("Runtime.consoleAPICalled", ({ type, args }) => {
    if (type !== "error" && type !== "assert") return;
    let message = "";
    for (const arg of args.slice(0, 32)) {
      message += (message ? " " : "") + String(arg.description ?? arg.value ?? arg.unserializableValue ?? "null").slice(0, 256);
      if (message.length >= 256) break;
    }
    recordIssue(groups.console, message);
  });
  page.on<{ exceptionDetails: { text: string; exception?: Arg } }>("Runtime.exceptionThrown", ({ exceptionDetails: e }) =>
    recordIssue(groups.exception, e.exception?.description ?? e.text));
  page.on<{ response: { status: number; url: string } }>("Network.responseReceived", ({ response }) => {
    if (response.status >= 400) recordIssue(groups.network, "HTTP " + response.status + " " + response.url);
  });
  const pending = new Map<string, string>();
  page.on<{ requestId: string; request: { url: string } }>("Network.requestWillBeSent", ({ requestId, request }) => {
    if (pending.size < 1024) pending.set(requestId, request.url.slice(0, 256));
  });
  page.on<{ requestId: string }>("Network.loadingFinished", ({ requestId }) => pending.delete(requestId));
  page.on<{ requestId: string; errorText: string }>("Network.loadingFailed", ({ requestId, errorText }) => {
    recordIssue(groups.network, errorText + " " + (pending.get(requestId) ?? requestId));
    pending.delete(requestId);
  });
  return groups;
}

function checkViewport({ width, height, deviceScaleFactor = 1 }: StageViewport) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 ||
      !(deviceScaleFactor > 0) || !Number.isFinite(deviceScaleFactor) ||
      Math.max(width, height) * Math.max(1, deviceScaleFactor) > 16384 ||
      width * height * Math.max(1, deviceScaleFactor ** 2) > 32_000_000) {
    throw new StageError(400, "Viewport exceeds the screenshot bounds (16384px per side, 32 megapixels)");
  }
}

export function resolveStageRoute(upstreamUrl: string, route?: string): string {
  try {
    const upstream = validateUpstreamUrl(upstreamUrl);
    if (route === undefined) return upstream.href;
    if (typeof route === "string") {
      const url = new URL(route, upstream);
      if (url.origin === upstream.origin && !url.username && !url.password) return validateUpstreamUrl(url.href).href;
    }
  } catch {
    // Invalid upstream and route syntax share the same client-facing error.
  }
  throw new StageError(400, "Route must resolve to the loopback upstream origin without credentials");
}

type FrameTree = { frameTree: { frame: { id: string } } };
async function evaluate<T>(page: Page, expression: string, contextId?: number) {
  const result = await page.send<{ result: { value: T }; exceptionDetails?: { text: string; exception?: { description: string } } }>(
    "Runtime.evaluate", { expression, contextId, returnByValue: true, awaitPromise: true, timeout: 15000 });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
  return result.result.value;
}

async function navigate(page: Page, url: string, viewport: StageViewport, colorScheme: StageColorScheme) {
  await Promise.all(["Page", "Runtime", "Network"].map(domain => page.send(domain + ".enable")));
  await page.send("Emulation.setDeviceMetricsOverride", { ...viewport, deviceScaleFactor: viewport.deviceScaleFactor ?? 1, mobile: viewport.mobile ?? false });
  await page.send("Emulation.setEmulatedMedia", { features: colorScheme === "system" ? [] : [{ name: "prefers-color-scheme", value: colorScheme }] });
  const { frameTree } = await page.send<FrameTree>("Page.getFrameTree");
  const loaded = new Set<string>();
  page.on<{ name: string; frameId: string; loaderId: string }>("Page.lifecycleEvent", e => {
    if (e.frameId === frameTree.frame.id && e.name === "load") loaded.add(e.loaderId);
  });
  await page.send("Page.setLifecycleEventsEnabled", { enabled: true });
  const nav = await page.send<{ frameId: string; loaderId?: string; errorText?: string }>("Page.navigate", { url });
  const { loaderId } = nav;
  if (loaderId && !nav.errorText) await waitUntil(() => loaded.has(loaderId), "page load");
  const { executionContextId } = await page.send<{ executionContextId: number }>("Page.createIsolatedWorld", { frameId: nav.frameId });
  await evaluate(page, "document.fonts.ready.then(() => true)", executionContextId);
  return { contextId: executionContextId, error: nav.errorText };
}

type Shot = { data: string };
type Layout = { cssContentSize: StageBox; cssVisualViewport: { pageX: number; pageY: number; clientWidth: number; clientHeight: number } };
async function capturePage(page: Page, url: string, viewport: StageViewport, colorScheme: StageColorScheme, file: string) {
  const errors = collectErrors(page);
  const nav = await navigate(page, url, viewport, colorScheme);
  const result = await evaluate<ReturnType<typeof inspectDocument>>(page, "(" + inspectDocument.toString() + ")(" + recordIssue.toString() + ")", nav.contextId);
  const shot = await page.send<Shot>("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
  await writeFile(file, Buffer.from(shot.data, "base64"));
  const { cssVisualViewport: v } = await page.send<Layout>("Page.getLayoutMetrics");
  const scale = Math.min(1, 320 / v.clientWidth, 180 / v.clientHeight) / (viewport.deviceScaleFactor ?? 1);
  const thumb = await page.send<Shot>("Page.captureScreenshot", { format: "png", captureBeyondViewport: false,
    clip: { x: v.pageX, y: v.pageY, width: v.clientWidth, height: v.clientHeight, scale } });
  if (nav.error && !errors.network.totalCount) recordIssue(errors.network, nav.error + " " + url);
  const issues = { ...result.issues, ...errors };
  const passed = !result.truncated && Object.values(issues).every(group => !group.totalCount);
  return { page: { ...result, issues, passed, url, viewport, screenshot: path.basename(file) }, thumb: thumb.data };
}

function escapeHtml(text: string) {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

function sheetSize(count: number) {
  const columns = Math.ceil(Math.sqrt(count * 236 / 320));
  const viewport = { width: columns * 320, height: Math.ceil(count / columns) * 236 };
  checkViewport(viewport);
  return { columns, viewport };
}

async function writeContactSheet(browser: CdpSession, report: MultiPageAuditReport, thumbs: string[], file: string) {
  const { columns, viewport } = sheetSize(report.pages.length);
  const drift = new Map<string, number>();
  for (const item of report.drift) if (item.paneId) drift.set(item.paneId, (drift.get(item.paneId) ?? 0) + 1);
  const tiles = report.pages.map((p, i) => {
    const count = drift.get(p.paneId!) ?? 0;
    const route = new URL(p.url);
    return '<article><img src="data:image/png;base64,' + thumbs[i] + '"><div><b>' + escapeHtml(p.title || route.pathname) +
      '</b><span>' + escapeHtml(route.pathname + route.search + route.hash) + '</span></div><footer>' +
      p.viewport!.width + ' × ' + p.viewport!.height + '<strong class="' + (p.passed ? 'ok">Pass' : 'bad">Fail') +
      '</strong><em>漂移 ' + count + '</em></footer></article>';
  });
  const html = '<!doctype html><meta charset=utf-8><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; img-src data:">' +
    '<style>*{box-sizing:border-box}body{margin:0;display:grid;grid-template-columns:repeat(' + columns + ',320px);background:#e4e7eb;font:13px system-ui;color:#152337}' +
    'article{height:236px;overflow:hidden;background:white;border:1px solid #c8d0d9}img{display:block;width:100%;height:176px;object-fit:contain;background:#edf1f5}' +
    'div,footer{display:flex;align-items:center;gap:8px;padding:4px 8px}div{height:26px}b,span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}span{color:#526077}' +
    'strong,em{padding:1px 6px;border-radius:3px;font-style:normal}em{background:#edeafa}.ok{background:#d5f2dd}.bad{background:#ffdad5}</style>' + tiles.join("");
  await withTarget(browser, async page => {
    await page.send("Page.enable");
    await page.send("Emulation.setDeviceMetricsOverride", { ...viewport, mobile: false, deviceScaleFactor: 1 });
    const { frameTree } = await page.send<FrameTree>("Page.getFrameTree");
    await page.send("Page.setDocumentContent", { frameId: frameTree.frame.id, html });
    await evaluate(page, "Promise.all(Array.from(document.images, img => img.decode())).then(() => true)");
    const shot = await page.send<Shot>("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
    await writeFile(file, Buffer.from(shot.data, "base64"));
  });
}

export async function runMultiPageAudit(options: Omit<StageAuditContext, "input"> & {
  input?: StageAuditContext["input"]; baselinePaneId?: string; concurrency?: number; browserPath?: string;
}): Promise<MultiPageAuditReport> {
  const { session, artifactDir, input = {} } = options;
  if (!session.panes.length) throw new StageError(400, "Add at least one pane before running an audit");
  const baselinePaneId = options.baselinePaneId ?? input.baselinePaneId ??
    (session.panes.find(pane => pane.isGoldenBaseline === true) ?? session.panes[0]).id;
  if (typeof baselinePaneId !== "string" || !session.panes.some(p => p.id === baselinePaneId)) throw new StageError(400, "Unknown baselinePaneId");
  const concurrency = options.concurrency ?? input.concurrency ?? 3;
  if (typeof concurrency !== "number" || !Number.isInteger(concurrency) || concurrency < 1 || concurrency > 8)
    throw new StageError(400, "Audit concurrency must be an integer between 1 and 8");
  sheetSize(session.panes.length);
  const targets = new Map(session.targets.map(target => [target.id, target.upstreamUrl]));
  const urls = session.panes.map(p => {
    checkViewport(p.viewport);
    const url = targets.get(p.targetId);
    if (!url) throw new StageError(400, "Missing pane target");
    return resolveStageRoute(url, p.route);
  });
  await mkdir(artifactDir, { recursive: true });
  const dir = await mkdtemp(path.join(artifactDir, ".audit-"));
  try {
    const report = await withBrowser(options.browserPath, async browser => {
      const pages: PageStyleFingerprint[] = [], thumbs: string[] = [];
      const differences: MultiPageAuditReport["drift"][] = [];
      const baselineIndex = session.panes.findIndex(p => p.id === baselinePaneId);
      const order = [baselineIndex, ...session.panes.keys()].filter((index, i) => i === 0 || index !== baselineIndex);
      let compare: ReturnType<typeof compareToStyleBaseline>;
      for (let start = 0; start < order.length; start += concurrency) {
        const batch = await Promise.allSettled(order.slice(start, start + concurrency).map(index => {
          const pane = session.panes[index];
          return withTarget(browser, async page => {
            const { page: data, thumb } = await capturePage(page, urls[index], pane.viewport, pane.colorScheme, path.join(dir, "page-" + (index + 1) + ".png"));
            thumbs[index] = thumb;
            const title = data.title || pane.title.slice(0, 256).replaceAll(String.fromCharCode(0xb7), "[U+00B7]");
            return { index, fingerprint: { ...data, paneId: pane.id, title } };
          });
        }));
        for (const result of batch) {
          if (result.status === "rejected") throw result.reason;
          const { index, fingerprint } = result.value;
          if (index === baselineIndex) compare = compareToStyleBaseline(fingerprint);
          else differences[index] = compare!(fingerprint);
          pages[index] = compactStyleFingerprint(fingerprint);
        }
      }
      const report = { pages, drift: differences.flat(), baselinePaneId,
        artifacts: [...pages.map(p => p.screenshot!), "contact-sheet.png", "style-drift-report.json"] };
      await writeContactSheet(browser, report, thumbs, path.join(dir, "contact-sheet.png"));
      return report;
    });
    await writeFile(path.join(dir, "style-drift-report.json"), JSON.stringify(report, null, 2).replaceAll(String.fromCharCode(0xb7), "\\u00b7") + "\n");
    // Publish a completed batch together. A failed renderer leaves the previous report intact.
    for (const name of report.artifacts) renameWithRetry(path.join(dir, name), path.join(artifactDir, name));
    return report;
  } finally { await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
}

export function pinCropBounds(bbox: StageBox, contentSize: Pick<StageBox, "width" | "height">): StageBox {
  const x = Math.max(0, Math.floor(bbox.x - 48));
  const y = Math.max(0, Math.floor(bbox.y - 48));
  const right = Math.min(Math.floor(contentSize.width), Math.ceil(bbox.x + bbox.width + 48));
  const bottom = Math.min(Math.floor(contentSize.height), Math.ceil(bbox.y + bbox.height + 48));
  if (right <= x || bottom <= y) throw new StageError(400, "Pin is outside the page");
  return { x, y, width: right - x, height: bottom - y };
}

async function writeScreenshot(outputPath: string, shot: Shot) {
  const temp = outputPath + "." + randomUUID() + ".tmp";
  try {
    await writeFile(temp, Buffer.from(shot.data, "base64"), { flag: "wx" });
    renameWithRetry(temp, outputPath);
  } finally {
    await rm(temp, { force: true });
  }
}

type ScreenshotOptions = {
  url: string;
  viewport: StageViewport;
  outputPath: string;
  colorScheme?: StageColorScheme;
  browserPath?: string;
};

export async function captureStagePage(options: ScreenshotOptions): Promise<void> {
  const { viewport, outputPath } = options;
  const url = resolveStageRoute(options.url);
  checkViewport(viewport);
  await mkdir(path.dirname(outputPath), { recursive: true });
  const shot = await withBrowser(options.browserPath, browser => withTarget(browser, async page => {
    const nav = await navigate(page, url, viewport, options.colorScheme ?? "system");
    if (nav.error) throw new Error(nav.error);
    return page.send<Shot>("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
  }));
  await writeScreenshot(outputPath, shot);
}

export async function capturePinCrop(options: ScreenshotOptions & { bbox: StageBox }): Promise<StageBox> {
  const { viewport, bbox, outputPath } = options;
  const url = resolveStageRoute(options.url);
  checkViewport(viewport);
  if (![bbox.x, bbox.y, bbox.width, bbox.height].every(Number.isFinite) || bbox.width < 0 || bbox.height < 0)
    throw new StageError(400, "Invalid pin bounding box");
  await mkdir(path.dirname(outputPath), { recursive: true });
  const { shot, clip } = await withBrowser(options.browserPath, browser => withTarget(browser, async page => {
    const nav = await navigate(page, url, viewport, options.colorScheme ?? "system");
    if (nav.error) throw new Error(nav.error);
    const { cssContentSize: bounds } = await page.send<Layout>("Page.getLayoutMetrics");
    const clip = pinCropBounds(bbox, bounds);
    checkViewport({ width: clip.width, height: clip.height, deviceScaleFactor: viewport.deviceScaleFactor });
    const shot = await page.send<Shot>("Page.captureScreenshot", { format: "png", captureBeyondViewport: true, clip: { ...clip, scale: 1 } });
    return { shot, clip };
  }));
  await writeScreenshot(outputPath, shot);
  return clip;
}
