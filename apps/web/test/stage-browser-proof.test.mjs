import assert from "node:assert/strict";
import { once } from "node:events";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { RemioOrchestrator } from "../../server/src/orchestrator.ts";
import { createRemioServer } from "../../server/src/server.ts";
import { createStageRuntime } from "../../server/src/stage/index.ts";
import { RemioStore } from "../../server/src/store.ts";
import { runVisualProof } from "../../server/src/visual-proof.ts";

const staticDir = fileURLToPath(new URL("../dist/", import.meta.url));
const pageViewport = { width: 1440, height: 900 };
const paneViewport = { width: 1024, height: 640 };

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `http://127.0.0.1:${server.address().port}`;
}

async function close(server) {
  if (!server?.listening) return;
  const closed = once(server, "close");
  server.close();
  server.closeAllConnections();
  await closed;
}

async function post(origin, route, body) {
  const response = await fetch(origin + "/api/stage/" + route, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  const raw = await response.text();
  assert.equal(response.status, 201, `${route}: ${raw}`);
  return JSON.parse(raw);
}

function fixturePage(parentOrigin) {
  return `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='8' fill='%233e55dc'/%3E%3C/svg%3E">
<title>Release overview</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; background: #f2f5ff; color: #161d39; font: 16px/1.55 system-ui, sans-serif; }
  main { width: min(100%, 780px); margin: auto; padding: clamp(20px, 6vw, 64px); }
  header { background: #253699; color: #fff; border-radius: 20px; padding: clamp(20px, 5vw, 46px); }
  header p { color: #dfe6ff; }
  h1 { font-size: clamp(28px, 5vw, 52px); line-height: 1.1; margin: 0; }
  ul { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 150px), 1fr)); gap: 12px; list-style: none; padding: 0; }
  li { border: 1px solid #dce3fb; border-radius: 14px; background: #fff; padding: 16px; }
  strong { display: block; color: #293cb4; font-size: 23px; }
</style>
<body>
<main>
  <header><h1>Release overview</h1><p>Preview build is ready for review.</p></header>
  <ul><li><strong>12</strong> checks passed</li><li><strong>3</strong> pages updated</li><li><strong>0</strong> open issues</li></ul>
</main>
<script>
  let reported = false;
  window.addEventListener("message", ({ source, origin, data }) => {
    if (reported || source !== parent || origin !== ${JSON.stringify(parentOrigin)} ||
        data?.stage !== 1 || data.type !== "config" || document.readyState !== "complete" ||
        window.__REMIO_STAGE_PROBE__ !== 1) return;
    reported = true;
    requestAnimationFrame(() => requestAnimationFrame(() => {
      const root = document.documentElement;
      const receipt = new URLSearchParams({
        colorScheme: root.style.colorScheme,
        width: innerWidth,
        height: innerHeight,
        overflow: Math.max(root.scrollWidth, document.body.scrollWidth) > root.clientWidth,
        middleDot: (document.title + document.body.innerText).includes(String.fromCharCode(0xb7)),
      });
      void fetch("/frame-ready?" + receipt);
    }));
  });
</script>
</body></html>`;
}

test("built Remio Stage renders a live pane with clean browser diagnostics", async t => {
  await access(path.join(staticDir, "stage.html"));
  const root = await mkdtemp(path.join(tmpdir(), "remio-stage-browser-"));
  const outDir = path.resolve(process.env.REMIO_PROOF_DIR || ".remio/visual-proof");
  const store = new RemioStore(path.join(root, "remio-state.json"));
  const stage = createStageRuntime({ dataDir: root, capabilities: { host: "remio" } });
  const orchestrator = new RemioOrchestrator({ store, runner: {
    async runStage() { throw new Error("Unexpected Remio task"); },
    async cleanupThread() {},
  } });
  const remio = createRemioServer({ store, orchestrator, stage, staticDir });
  let upstream;
  t.after(async () => {
    try { await Promise.all([close(remio), close(upstream), stage.dispose()]); }
    finally { await rm(root, { recursive: true, force: true }); }
  });

  const origin = await listen(remio);
  let frameDestination;
  let frameReceipt;
  let paneEndpoint;
  const readyTitle = "Desktop preview (connected)";
  upstream = createServer(async (request, response) => {
    const url = new URL(request.url, "http://127.0.0.1");
    if (url.pathname === "/preview") {
      frameDestination = request.headers["sec-fetch-dest"];
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(fixturePage(origin));
    } else if (url.pathname === "/frame-ready") {
      frameReceipt = Object.fromEntries(url.searchParams);
      // A real external edit must reach the mounted workbench over its named SSE stream.
      // Waiting for the new title also ensures the capture follows the iframe's paint receipt.
      try {
        const updated = await fetch(paneEndpoint, {
          method: "PATCH", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ title: readyTitle }), signal: AbortSignal.timeout(10_000),
        });
        await updated.text();
        response.writeHead(updated.ok ? 204 : 502).end();
      } catch {
        response.writeHead(502).end();
      }
    } else {
      response.writeHead(404).end();
    }
  });
  const upstreamOrigin = await listen(upstream);
  const { session } = await post(origin, "sessions", { title: "Release review" });
  const sessionPath = `sessions/${session.id}`;
  const { target } = await post(origin, `${sessionPath}/targets`, {
    title: "Local preview", upstreamUrl: upstreamOrigin + "/preview",
  });
  const { pane } = await post(origin, `${sessionPath}/panes`, {
    targetId: target.id, title: "Desktop preview", viewport: paneViewport, colorScheme: "light",
  });
  paneEndpoint = `${origin}/api/stage/${sessionPath}/panes/${pane.id}`;
  const iframeSelector = `iframe[title=${JSON.stringify(readyTitle)}][src=${JSON.stringify(target.proxyUrl)}]`;
  const report = await runVisualProof({
    url: `${origin}/stage?session=${encodeURIComponent(session.id)}`,
    outDir,
    viewport: pageViewport,
    waitSelector: `.stage-app:has(.stage-conn[data-connected="true"]) .stage-pane:has(.stage-telemetry[data-tone="ok"]) ${iframeSelector}`,
    waitMs: 750,
  });

  assert.deepEqual(report.diagnostics, []);
  assert.equal(report.passed, true);
  assert.deepEqual(report.errorCounts, Object.fromEntries(["console", "exception", "log", "network"].map(source => [source, {
    totalCount: 0, omittedCount: 0, truncatedCount: 0,
  }])));
  assert.equal(report.page.title, "Remio Stage - Visual Workbench");
  assert.equal(report.page.url, `${origin}/stage/${session.id}`);
  assert.equal(report.page.clientWidth, pageViewport.width);
  assert.equal(report.overflow, false);
  assert.equal(report.page.middleDot, false);
  assert.equal(frameDestination, "iframe");
  assert.deepEqual(frameReceipt, {
    colorScheme: "light", width: String(paneViewport.width), height: String(paneViewport.height),
    overflow: "false", middleDot: "false",
  }, "the proxied iframe rendered its document and received the Stage probe config");

  const reportName = "visual-proof-report.json";
  assert.deepEqual(JSON.parse(await readFile(path.join(outDir, reportName), "utf8")), report);
  const manifest = JSON.parse(await readFile(path.join(outDir, "manifest.json"), "utf8"));
  assert.equal(manifest.round, Number(process.env.REMIO_ROUND ?? 1));
  assert.deepEqual(manifest.artifacts.map(({ kind, path: file }) => [kind, file]), [
    ["screenshot", report.screenshot], ["report", reportName],
  ]);
  const png = await readFile(path.join(outDir, report.screenshot));
  assert.deepEqual(png.subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  assert.equal(png.readUInt32BE(16), pageViewport.width);
  assert.equal(png.readUInt32BE(20), pageViewport.height);
});
