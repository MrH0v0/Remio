import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { CdpSession, cdpTimeoutMs, waitUntil, withHeadlessBrowser } from "./stage/cdp.ts";

export { CdpSession, detectBrowserExecutable } from "./stage/cdp.ts";

export interface VisualProofOptions {
  url: string;
  browserPath?: string;
  outDir?: string;
  viewport?: { width: number; height: number; mobile?: boolean };
  waitSelector?: string;
  waitMs?: number;
  allowMiddleDot?: boolean;
}

interface PageMetrics { title: string; url: string; clientWidth: number; scrollWidth: number; middleDot: boolean }
interface RemoteValue { value?: unknown; description?: string; unserializableValue?: string }
interface ExceptionDetails { text: string; exception?: RemoteValue }

async function evaluate<T>(session: CdpSession, expression: string): Promise<T> {
  const { result, exceptionDetails } = await session.send<{ result: { value: T }; exceptionDetails?: ExceptionDetails }>(
    "Runtime.evaluate", { expression, returnByValue: true });
  if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
  return result.value;
}

function writeJson(file: string, data: unknown) {
  return writeFile(file, JSON.stringify(data, null, 2).replaceAll("\u00b7", "\\u00b7") + "\n");
}

const sampleLimit = 8;
const messageLimit = 512;

function errorCollector() {
  const samples: string[] = [];
  const counts = { totalCount: 0, omittedCount: 0, truncatedCount: 0 };
  function record(message: string) {
    counts.totalCount++;
    // Count overlength events even when their sample is omitted.
    const truncated = message.length > messageLimit;
    if (truncated) counts.truncatedCount++;
    const sample = truncated ? message.slice(0, messageLimit) : message;
    if (samples.length === sampleLimit || samples.includes(sample)) {
      counts.omittedCount++;
    } else {
      // Copy the sample so a short prefix cannot retain the original CDP payload.
      samples.push(Buffer.from(sample, "utf16le").toString("utf16le"));
    }
  }
  return { samples, counts, record };
}

// Takes ownership of a fresh, isolated browser with one initial page.
export async function captureFromBrowser(port: number, options: VisualProofOptions) {
  const endpoint = `http://127.0.0.1:${port}`;
  const response = await fetch(endpoint + "/json/list", { signal: AbortSignal.timeout(cdpTimeoutMs) });
  if (!response.ok) throw new Error(`CDP discovery returned HTTP ${response.status}`);
  const targets: { type: string; webSocketDebuggerUrl: string }[] = await response.json();
  const target = targets.find(page => page.type === "page");
  if (!target) throw new Error("CDP discovery found no page");
  const session = await CdpSession.connect(target.webSocketDebuggerUrl);
  try {
    const viewport = options.viewport ?? { width: 1440, height: 900 };
    const errors = { console: errorCollector(), exception: errorCollector(), log: errorCollector(), network: errorCollector() };
    session.on("Runtime.consoleAPICalled", ({ type, args }) => {
      if (type === "error" || type === "assert") errors.console.record((args as RemoteValue[]).map(arg =>
        String(arg.value ?? arg.description ?? arg.unserializableValue ?? "null")).join(" "));
    });
    session.on("Runtime.exceptionThrown", ({ exceptionDetails }: { exceptionDetails: ExceptionDetails }) => {
      errors.exception.record(exceptionDetails.exception?.description ?? exceptionDetails.text);
    });
    session.on("Log.entryAdded", ({ entry }) => { if (entry.level === "error") errors.log.record(entry.text); });
    session.on("Network.responseReceived", ({ response }) => {
      if (response.status >= 400) errors.network.record(`HTTP ${response.status} ${response.url}`);
    });
    const requests = new Map<string, string>();
    session.on("Network.requestWillBeSent", ({ requestId, request }) => requests.set(requestId, request.url));
    session.on("Network.loadingFinished", ({ requestId }) => requests.delete(requestId));
    session.on("Network.loadingFailed", ({ requestId, errorText }) => {
      errors.network.record(`${errorText} ${requests.get(requestId) ?? requestId}`);
      requests.delete(requestId);
    });
    const loaded = new Set<string>();
    session.on("Page.lifecycleEvent", ({ name, loaderId }) => { if (name === "load") loaded.add(loaderId); });
    await Promise.all(["Page", "Network", "Runtime", "Log"].map(domain => session.send(domain + ".enable")));
    await session.send("Page.setLifecycleEventsEnabled", { enabled: true });
    await session.send("Emulation.setDeviceMetricsOverride", { ...viewport, mobile: viewport.mobile ?? false, deviceScaleFactor: 1 });
    const navigation = await session.send<{ loaderId?: string; errorText?: string }>("Page.navigate", { url: options.url });
    const diagnostics: string[] = [];
    if (navigation.errorText) diagnostics.push(`Navigation: ${navigation.errorText} ${options.url}`);
    else {
      try {
        if (navigation.loaderId) await waitUntil(() => loaded.has(navigation.loaderId!), "page load");
        if (options.waitSelector) await waitUntil(() => evaluate<boolean>(session,
          `Boolean(document.querySelector(${JSON.stringify(options.waitSelector)}))`), options.waitSelector);
      } catch (error) { diagnostics.push((error as Error).message); }
    }
    await delay(options.waitMs ?? 200);
    const page = await evaluate<PageMetrics>(session, `({
      title: document.title, url: location.href,
      clientWidth: document.documentElement.clientWidth,
      scrollWidth: Math.max(document.documentElement.scrollWidth, document.body?.scrollWidth ?? 0),
      middleDot: (document.title + (document.body?.innerText ?? "")).includes(String.fromCharCode(0xb7))
    })`);
    const { data } = await session.send<{ data: string }>("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
    const out = path.resolve(options.outDir ?? process.env.REMIO_PROOF_DIR ?? ".remio/visual-proof");
    await mkdir(out, { recursive: true });
    const screenshot = `page-${viewport.width}x${viewport.height}.png`;
    await writeFile(path.join(out, screenshot), Buffer.from(data, "base64"));
    const pageReady = diagnostics.length === 0;
    let totalErrors = 0;
    for (const [source, { samples, counts }] of Object.entries(errors)) {
      totalErrors += counts.totalCount;
      if (counts.totalCount === 1 && !counts.truncatedCount) diagnostics.push(`${source}: ${samples[0]}`);
      else if (counts.totalCount) diagnostics.push(`${source}: ${counts.totalCount} errors (${samples.length} samples)`);
    }
    const overflow = page.scrollWidth > page.clientWidth;
    if (overflow) diagnostics.push(`Horizontal overflow: ${page.scrollWidth}px exceeds ${page.clientWidth}px`);
    if (page.middleDot && !options.allowMiddleDot) diagnostics.push("U+00B7 found in page title or visible text");
    const round = Number(process.env.REMIO_ROUND ?? 1);
    const report = { round, passed: pageReady && totalErrors === 0 && !overflow && (!page.middleDot || !!options.allowMiddleDot), requestedUrl: options.url, viewport, page, screenshot,
      consoleErrors: errors.console.samples, exceptions: errors.exception.samples,
      logErrors: errors.log.samples, networkErrors: errors.network.samples,
      errorCounts: { console: errors.console.counts, exception: errors.exception.counts, log: errors.log.counts, network: errors.network.counts },
      overflow, allowMiddleDot: options.allowMiddleDot ?? false, diagnostics };
    const reportName = "visual-proof-report.json";
    await writeJson(path.join(out, reportName), report);
    await writeJson(path.join(out, "manifest.json"), { round, artifacts: [
      { kind: "screenshot", path: screenshot, label: `Page ${viewport.width}x${viewport.height}` },
      { kind: "report", path: reportName, label: "Visual proof assertions" },
    ] });
    return report;
  } finally {
    // Chromium may close the connection before acknowledging Browser.close.
    await session.send("Browser.close").catch(() => {});
    session.close();
  }
}

export async function runVisualProof(options: VisualProofOptions) {
  return withHeadlessBrowser(options.browserPath, port => captureFromBrowser(port, options));
}
