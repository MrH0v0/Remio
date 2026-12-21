import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, get } from "node:http";
import type { IncomingMessage, RequestOptions, Server } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Readable } from "node:stream";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { detectBrowserExecutable } from "../src/stage/cdp.ts";
import { createStageHttpHandler } from "../src/stage/http-handler.ts";
import { createStageRuntime } from "../src/stage/runtime.ts";
import type {
  AuditIssueGroup, MultiPageAuditReport, PageStyleFingerprint, StageCapabilities, StagePane, StageSession,
  StageSyncMode, StageTarget, StageViewport, StyleDriftItem, VisualPinComment,
} from "../src/stage/types.ts";
import { listenForFetch } from "./http-listener.ts";

type Framing = "newline" | "content-length";
type RpcMessage = { jsonrpc: "2.0"; id?: number; method: string; params?: object };
type RpcResponse = { jsonrpc: "2.0"; id: number | null; result?: unknown; error?: { code: number; message: string } };
type Content = { type: string; text?: string; mimeType?: string; data?: string };
type SessionSummary = Pick<StageSession, "id" | "title" | "updatedAt">;
type Status = {
  mode: "attached" | "standalone"; url: string; stageUrl: string; capabilities: StageCapabilities;
  sessionId: string | null; targetId: string | null; targets: StageTarget[]; panes: StagePane[]; openPinCount: number;
  activeSession: SessionSummary | null; sessions: SessionSummary[];
};
type Attachment = { sessionId: string; targetId: string; proxyUrl: string; target: StageTarget; stageUrl: string };
type Pin = VisualPinComment & { route: string; viewport: StageViewport; cropPath: string | null; cropScreenshotPath: string | null };
type AuditPage = Pick<PageStyleFingerprint, "paneId" | "url" | "title" | "passed"> & Record<"errors" | "overflow" | "a11y", AuditIssueGroup>;
type Audit = {
  baselinePaneId: string; pages: AuditPage[]; passed: boolean; artifactDir: string; reportPath: string; contactSheetPath: string;
  styleDriftCount: number; styleDrifts: StyleDriftItem[]; drift: { totalCount: number; samples: StyleDriftItem[] };
};

const script = fileURLToPath(new URL("../../../scripts/remio-stage-mcp.ts", import.meta.url));
const loopback = "127.0.0.1";
const frameLimit = 1024 * 1024;
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const tools = [
  "stage_status", "stage_attach_target", "stage_set_panes", "stage_audit",
  "stage_capture", "stage_get_pins", "stage_resolve_pin",
];

function frame(body: string, framing: Framing) {
  if (framing === "newline") return Buffer.from(body + "\n");
  return Buffer.from("Content-Length: " + Buffer.byteLength(body) + "\r\n\r\n" + body);
}

async function* responses(stdout: Readable, framing: Framing) {
  let pending = Buffer.alloc(0);
  for await (const chunk of stdout) {
    pending = Buffer.concat([pending, chunk]);
    while (pending.length > 0) {
      let body: Buffer;
      if (framing === "newline") {
        const lineEnd = pending.indexOf(10);
        if (lineEnd < 0) break;
        body = pending.subarray(0, lineEnd);
        pending = pending.subarray(lineEnd + 1);
      } else {
        const headerEnd = pending.indexOf("\r\n\r\n");
        if (headerEnd < 0) break;
        const header = pending.toString("ascii", 0, headerEnd);
        const length = /^Content-Length: (\d+)(?:\r\n[A-Za-z0-9-]+: [^\r\n]+)*$/i.exec(header);
        assert.ok(length, `Invalid stdout frame header: ${header.slice(0, 160)}`);
        const bodyStart = headerEnd + 4;
        const bodyEnd = bodyStart + Number(length[1]);
        if (bodyEnd > pending.length) break;
        body = pending.subarray(bodyStart, bodyEnd);
        pending = pending.subarray(bodyEnd);
      }
      const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)) as RpcResponse;
      assert.equal(parsed.jsonrpc, "2.0");
      assert.ok(parsed.id === null || typeof parsed.id === "number");
      assert.notEqual("result" in parsed, "error" in parsed);
      yield parsed;
    }
  }
  assert.equal(pending.length, 0, `Unframed stdout: ${pending.toString("utf8", 0, 160)}`);
}

async function within<T>(operation: Promise<T>, milliseconds: number, describe: () => string) {
  const timer = new AbortController();
  try {
    return await Promise.race([
      operation,
      delay(milliseconds, undefined, { signal: timer.signal, ref: false }).then(() => assert.fail(describe())),
    ]);
  } finally {
    timer.abort();
  }
}

function resources(t: TestContext) {
  const scope = new AsyncDisposableStack();
  t.after(() => scope.disposeAsync());
  const dir = mkdtempSync(path.join(tmpdir(), "remio-stage-mcp-"));
  scope.defer(() => rmSync(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 }));
  async function listen(server: Server) {
    scope.defer(async () => {
      if (!server.listening) return;
      const closed = new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      server.closeAllConnections();
      await closed;
    });
    return listenForFetch(server, t.signal);
  }
  return { scope, dir, listen };
}

function launch(scope: AsyncDisposableStack, ...args: string[]) {
  const child = spawn(process.execPath, [script, ...args], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", chunk => { stderr = (stderr + chunk).slice(-4000); });
  const exited = once(child, "close");
  void exited.catch(() => {});
  // A rejected oversized frame can close the pipe while its payload is still being written.
  child.stdin.on("error", () => {});
  scope.defer(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await within(exited, 5_000, () => "Stage MCP process did not close after cleanup");
  });
  const exit = async () => {
    assert.deepEqual(await within(exited, 10_000, () => "Stage MCP did not exit. stderr: " + stderr), [0, null], stderr);
  };
  return { child, exit, stderr: () => stderr };
}

function client(scope: AsyncDisposableStack, framing: Framing, ...args: string[]) {
  const { child, exit, stderr } = launch(scope, ...args);
  const stream = responses(child.stdout, framing);
  let id = 0;
  const encode = (message: RpcMessage) => frame(JSON.stringify(message), framing);
  async function read() {
    const next = await within(stream.next(), 45_000, () => "Stage MCP response timed out. stderr: " + stderr());
    assert.equal(next.done, false, "Stage MCP stdout closed without the expected response. stderr: " + stderr());
    return next.value;
  }
  async function write(data: Buffer) {
    await new Promise<void>((resolve, reject) => child.stdin.write(data, error => error ? reject(error) : resolve()));
  }
  async function request(method: string, params?: object, splitAt?: string) {
    const requestId = ++id;
    const data = encode({ jsonrpc: "2.0", id: requestId, method, params });
    if (splitAt) {
      const char = data.indexOf(splitAt);
      assert.ok(char >= 0 && Buffer.byteLength(splitAt) > 1);
      await write(data.subarray(0, char + 1));
      await delay(15);
      await write(data.subarray(char + 1));
    } else {
      await write(data);
    }
    const response = await read();
    assert.equal(response.id, requestId, method);
    return response;
  }
  async function call<T>(name: string, args: object = {}, splitAt?: string) {
    const response = await request("tools/call", { name, arguments: args }, splitAt);
    assert.equal(response.error, undefined, name + ": " + JSON.stringify(response.error));
    const result = response.result as { structuredContent?: T; content: Content[]; isError?: boolean };
    assert.notEqual(result.isError, true, name + ": " + JSON.stringify(result.content));
    assert.ok(result.structuredContent && typeof result.structuredContent === "object", name);
    assert.ok(result.content.some(item => item.type === "text" && item.text), name);
    return { value: result.structuredContent, content: result.content };
  }
  async function handshake() {
    const initializeId = ++id;
    const pingId = ++id;
    const initialization = encode({
      jsonrpc: "2.0", id: initializeId, method: "initialize",
      params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "Stage test", version: "1.0.0" } },
    });
    // Split inside the header or JSON, then put two more frames in the same pipe write.
    await write(initialization.subarray(0, 5));
    await delay(15);
    await write(Buffer.concat([
      initialization.subarray(5),
      encode({ jsonrpc: "2.0", method: "notifications/initialized" }),
      encode({ jsonrpc: "2.0", id: pingId, method: "ping" }),
    ]));
    const initialized = await read();
    assert.equal(initialized.id, initializeId);
    assert.equal(initialized.error, undefined);
    const result = initialized.result as { protocolVersion: string; capabilities: { tools?: object }; serverInfo: { name: string } };
    assert.equal(result.protocolVersion, "2024-11-05");
    assert.ok(result.capabilities.tools);
    assert.match(result.serverInfo.name, /stage/i);
    assert.deepEqual(await read(), { jsonrpc: "2.0", id: pingId, result: {} });
    const list = await request("tools/list");
    assert.equal(list.error, undefined);
    const listed = (list.result as { tools: { name: string; description: string; inputSchema: { type: string } }[] }).tools;
    assert.deepEqual(listed.map(tool => tool.name).sort(), [...tools].sort());
    for (const tool of listed) {
      assert.ok(tool.description.trim(), tool.name);
      assert.equal(tool.inputSchema.type, "object", tool.name);
    }
  }
  async function finish(endInput = true) {
    if (endInput) child.stdin.end();
    const next = await within(stream.next(), 10_000, () => "Stage MCP stdout did not close. stderr: " + stderr());
    assert.equal(next.done, true, `Unexpected stdout frame: ${JSON.stringify(next.value)}`);
    await exit();
  }
  return { child, write, read, request, call, handshake, finish };
}

function expectError(response: RpcResponse, code: number, id?: null) {
  if (id === null) assert.equal(response.id, id);
  assert.equal(response.error?.code, code);
  assert.ok(response.error?.message);
}

function png(file: string, dir: string, dimensions?: [number, number]) {
  assert.ok(path.isAbsolute(file), file);
  const relative = path.relative(dir, file);
  assert.ok(relative && !path.isAbsolute(relative) && relative.split(path.sep)[0] !== "..", file);
  const data = readFileSync(file);
  assert.deepEqual(data.subarray(0, 8), pngSignature);
  assert.equal(data.toString("ascii", 12, 16), "IHDR");
  if (dimensions) assert.deepEqual([data.readUInt32BE(16), data.readUInt32BE(20)], dimensions);
  return data;
}

function httpText(url: string | RequestOptions, signal: AbortSignal) {
  return new Promise<{ status: number | undefined; contentType: string | undefined; text: string }>((resolve, reject) => {
    const options = typeof url === "string" ? new URL(url) : url;
    const read = (response: IncomingMessage) => {
      void (async () => {
        let text = "";
        for await (const chunk of response.setEncoding("utf8")) text += chunk;
        return { status: response.statusCode, contentType: response.headers["content-type"], text };
      })().then(resolve, reject);
    };
    const request = options instanceof URL ? get(options, { signal }, read) : get({ ...options, signal }, read);
    request.once("error", reject);
  });
}

async function body(url: string, signal: AbortSignal) {
  const response = await httpText(url, signal);
  assert.equal(response.status, 200, response.text);
  return response.text;
}

function assertPortReleased(url: string) {
  const port = Number(new URL(url).port);
  assert.ok(port > 0);
  const socket = connect({ port, host: loopback });
  return new Promise<void>((resolve, reject) => {
    socket.setTimeout(3_000, () => socket.destroy(new Error("Released port probe timed out: " + url)));
    socket.once("connect", () => socket.destroy(new Error("Port is still listening: " + url)));
    socket.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ECONNREFUSED") resolve();
      else reject(error);
    });
  });
}

async function stageMutation<T>(url: string, method: "POST" | "PATCH", args: object, signal: AbortSignal) {
  const response = await fetch(url, {
    method, headers: { "content-type": "application/json" }, body: JSON.stringify(args), signal,
  });
  const payload = await response.text();
  assert.equal(response.status, method === "POST" ? 201 : 200, payload);
  return JSON.parse(payload) as T;
}

async function addPin(sessionUrl: string, annotation: object, signal: AbortSignal) {
  return (await stageMutation<{ pin: VisualPinComment }>(sessionUrl + "/pins", "POST", annotation, signal)).pin;
}

function sessionSummary({ id, title, updatedAt }: SessionSummary): SessionSummary {
  return { id, title, updatedAt };
}

function assertSelectedStatus(status: Status, session: StageSession, openPinCount: number, targetId: string | null = null) {
  assert.equal(status.sessionId, session.id);
  assert.equal(status.targetId, targetId);
  assert.equal(status.stageUrl, status.url + "/stage/" + session.id);
  assert.ok(status.activeSession);
  assert.deepEqual(sessionSummary(status.activeSession), sessionSummary(session));
  assert.deepEqual(status.targets, session.targets);
  assert.deepEqual(status.panes, session.panes);
  assert.equal(status.openPinCount, openPinCount);
}

const auditIssueKinds = {
  errors: ["console", "exception", "network"],
  overflow: ["overflow"],
  a11y: ["contrast", "heading", "middleDot", "missingAlt", "unnamedControl", "missingLabel"],
} as const;

function assertAuditMatchesReport(audit: Audit, report: MultiPageAuditReport) {
  assert.equal(audit.baselinePaneId, report.baselinePaneId);
  assert.equal(audit.passed, report.pages.every(page => page.passed === true) && report.drift.length === 0);
  assert.equal(audit.styleDriftCount, report.drift.length);
  assert.deepEqual(audit.styleDrifts, report.drift.slice(0, 12));
  assert.deepEqual(audit.drift, { totalCount: report.drift.length, samples: audit.styleDrifts });
  assert.ok(path.isAbsolute(audit.contactSheetPath));
  assert.equal(audit.contactSheetPath, path.join(audit.artifactDir, "contact-sheet.png"));
  assert.equal(audit.reportPath, path.join(audit.artifactDir, "style-drift-report.json"));
  assert.deepEqual(audit.pages.map(page => page.paneId), report.pages.map(page => page.paneId));
  for (const [index, page] of audit.pages.entries()) {
    const raw = report.pages[index];
    assert.equal(page.url, raw.url);
    assert.equal(page.title, raw.title);
    if (raw.passed !== undefined) assert.equal(page.passed, raw.passed);
    for (const category of ["errors", "overflow", "a11y"] as const) {
      const kinds = auditIssueKinds[category];
      const groups = kinds.flatMap(kind => raw.issues?.[kind] ? [raw.issues[kind]] : []);
      const samples = groups.flatMap(group => group.samples);
      const summary = page[category];
      assert.equal(summary.totalCount, groups.reduce((total, group) => total + group.totalCount, 0), category);
      assert.equal(summary.samples.length, Math.min(3, samples.length), category);
      assert.equal(new Set(summary.samples).size, summary.samples.length, category);
      for (const sample of summary.samples) assert.ok(samples.includes(sample), category + " sample: " + sample);
    }
  }
}

test("Stage MCP --help prints client setup and exits without stdin EOF", { timeout: 15_000 }, async t => {
  const { scope } = resources(t);
  const { child, exit } = launch(scope, "--help");
  let stdout = "";
  child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
  await exit();
  for (const flag of ["--url", "--standalone", "--port", "--data-dir", "--static-dir"]) assert.ok(stdout.includes(flag), flag);
  const codex = /Codex CLI[^\n]*\s+\[mcp_servers\.remio-stage\]\s+command\s*=\s*("[^\n]+")\s+args\s*=\s*(\[[^\n]+\])/i.exec(stdout);
  assert.ok(codex, stdout);
  assert.equal(JSON.parse(codex[1]), process.execPath);
  assert.deepEqual(JSON.parse(codex[2]), [script]);
  for (const [title, type] of [["Antigravity", undefined], ["Claude Code", "stdio"]] as const) {
    const example = new RegExp(title + String.raw`[^\n]*\s+(\{[\s\S]*?\n\})`, "i").exec(stdout);
    assert.ok(example, stdout);
    const entry = JSON.parse(example[1]).mcpServers["remio-stage"];
    assert.equal(entry.command, process.execPath);
    assert.deepEqual(entry.args, [script]);
    if (type) assert.equal(entry.type, type);
  }
});

for (const framing of ["newline", "content-length"] as const) {
  test(`Stage MCP rejects oversized ${framing} bodies and closes cleanly`, { timeout: 30_000 }, async t => {
    const { scope, dir } = resources(t);
    const mcp = client(scope, framing, "--standalone", "--data-dir", dir);
    await mcp.handshake();
    await mcp.write(frame('{"jsonrpc":', framing));
    expectError(await mcp.read(), -32700, null);
    await mcp.write(frame("null", framing));
    expectError(await mcp.read(), -32600, null);
    expectError(await mcp.request("unrecognized/method"), -32601);
    expectError(await mcp.request("tools/call", { name: "unrecognized_tool", arguments: {} }), -32602);
    const nearLimit = { jsonrpc: "2.0", id: 98, method: "ping", params: { text: "" } };
    nearLimit.params.text = "界".repeat(Math.floor((frameLimit - Buffer.byteLength(JSON.stringify(nearLimit))) / 3));
    nearLimit.params.text += "x".repeat(frameLimit - Buffer.byteLength(JSON.stringify(nearLimit)));
    const serialized = JSON.stringify(nearLimit);
    assert.equal(Buffer.byteLength(serialized), frameLimit);
    const legal = framing === "newline" ? Buffer.from(serialized + "\r\n") : frame(serialized, framing);
    const halfway = Math.floor(legal.length / 2);
    await mcp.write(legal.subarray(0, halfway));
    await delay(15);
    await mcp.write(legal.subarray(halfway));
    assert.deepEqual(await mcp.read(), { jsonrpc: "2.0", id: 98, result: {} });
    const oversized = framing === "content-length"
      ? Buffer.from("Content-Length: " + (frameLimit + 1) + "\r\n\r\n")
      : frame(JSON.stringify({ jsonrpc: "2.0", id: 99, method: "ping", params: { text: "界".repeat(Math.floor(frameLimit / 3)) } }), framing);
    mcp.child.stdin.write(oversized);
    expectError(await mcp.read(), -32700, null);
    await mcp.finish(false);
  });
}

test("Stage MCP falls back when the supplied HTTP endpoint is not a Stage host", { timeout: 30_000 }, async t => {
  const { scope, dir, listen } = resources(t);
  const upstream = await listen(createServer((_req, res) => res.writeHead(404).end("Fixture")));
  const mcp = client(scope, "newline", "--url", upstream, "--data-dir", dir, "--static-dir", path.join(dir, "missing"));
  await mcp.handshake();
  const { value: status } = await mcp.call<Status>("stage_status");
  assert.equal(status.mode, "standalone");
  assert.notEqual(status.url, upstream);
  assert.equal(new URL(status.url).hostname, loopback);
  const fallback = await body(status.stageUrl, t.signal);
  assert.match(fallback, /<html|<!doctype html/i);
  assert.match(fallback, /stage/i);
  await mcp.finish();
  await assertPortReleased(status.url);
});

test("Stage MCP standalone serves the supplied canvas build and rejects encoded paths", { timeout: 30_000 }, async t => {
  const { scope, dir } = resources(t);
  const staticDir = path.join(dir, "stage build");
  const html = '<!doctype html><title>Stage build fixture</title><link rel="stylesheet" href="/assets/stage.css"><script type="module" src="/assets/stage.js"></script>';
  const css = ':root { color: #263858; }\n';
  const js = 'export const stageBuild = "fixture";\n';
  const privateMarker = "fixture outside the build directory";
  mkdirSync(path.join(staticDir, "assets"), { recursive: true });
  writeFileSync(path.join(staticDir, "stage.html"), html);
  writeFileSync(path.join(staticDir, "assets", "stage.css"), css);
  writeFileSync(path.join(staticDir, "assets", "stage.js"), js);
  writeFileSync(path.join(dir, "private.txt"), privateMarker);

  const mcp = client(scope, "newline", "--standalone", "--data-dir", path.join(dir, "data"), "--static-dir", staticDir);
  await mcp.handshake();
  const { value: status } = await mcp.call<Status>("stage_status");
  assert.equal(status.mode, "standalone");
  for (const route of ["/", "/stage", "/stage.html", "/stage/canvas-session"]) {
    const response = await httpText(status.url + route, t.signal);
    assert.equal(response.status, 200, route);
    assert.match(response.contentType ?? "", /^text\/html\b/i, route);
    assert.equal(response.text, html, route);
  }
  for (const [route, mimeType, content] of [
    ["/assets/stage.css", /^text\/css\b/i, css],
    ["/assets/stage.js", /^(?:text|application)\/javascript\b/i, js],
  ] as const) {
    const response = await httpText(status.url + route, t.signal);
    assert.equal(response.status, 200, route);
    assert.match(response.contentType ?? "", mimeType, route);
    assert.equal(response.text, content, route);
  }
  // Send the raw request paths so a URL parser cannot normalize the encoded segments first.
  for (const route of ["/stage/%2e%2e/private.txt", "/assets/%2e%2e%2f%2e%2e%2fprivate.txt", "/%2e%2e%5cprivate.txt"]) {
    const response = await httpText({ hostname: loopback, port: new URL(status.url).port, path: route }, t.signal);
    assert.ok(response.status === 400 || response.status === 404, route + ": " + response.status);
    assert.doesNotMatch(response.text, /fixture outside the build directory|Stage build fixture|stage build[\\/]/i, route);
  }
  await mcp.finish();
  await assertPortReleased(status.url);
});

test("Stage MCP attached status discovers and refreshes independent host sessions", { timeout: 30_000 }, async t => {
  const { scope, dir, listen } = resources(t);
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-01-01T00:00:00.000Z") });
  const upstream = await listen(createServer((_req, res) => res.end("Fixture")));
  const runtime = createStageRuntime({ dataDir: dir, capabilities: { host: "remio", canReviseThread: true } });
  scope.defer(() => runtime.dispose());
  const host = await listen(createServer(createStageHttpHandler(runtime)));
  const sessionsUrl = host + "/api/stage/sessions";
  const emptyClient = client(scope, "newline", "--url", host);
  await emptyClient.handshake();
  assert.deepEqual((await emptyClient.call<Status>("stage_status")).value, {
    mode: "attached", url: host, stageUrl: host + "/stage", capabilities: runtime.capabilities,
    sessionId: null, targetId: null, targets: [], panes: [], openPinCount: 0, activeSession: null, sessions: [],
  });
  await emptyClient.finish();

  async function seedSession(title: string, route: string, viewport: StageViewport) {
    const { session } = await stageMutation<{ session: StageSession }>(sessionsUrl, "POST", { title }, t.signal);
    const url = sessionsUrl + "/" + session.id;
    const { target } = await stageMutation<{ target: StageTarget }>(url + "/targets", "POST", {
      upstreamUrl: upstream + route, title: title + " target",
    }, t.signal);
    const { pane } = await stageMutation<{ pane: StagePane }>(url + "/panes", "POST", {
      targetId: target.id, viewport, title: title + " pane",
    }, t.signal);
    return { id: session.id, url, pane };
  }
  const first = await seedSession("Design drafts", "/draft", { width: 480, height: 680 });
  t.mock.timers.tick(1_000);
  const second = await seedSession("Published design", "/published", { width: 800, height: 600 });
  const bbox = { x: 12, y: 12, width: 8, height: 8 };
  await addPin(second.url, { paneId: second.pane.id, bbox, status: "resolved" }, t.signal);
  t.mock.timers.tick(1_000);
  const legacy = await addPin(first.url, { paneId: first.pane.id, bbox }, t.signal);
  runtime.store.update(first.id, "pin.updated", legacy.id, draft => { delete draft.pins[0].status; });
  await addPin(first.url, { paneId: first.pane.id, bbox, status: "resolved" }, t.signal);
  await addPin(first.url, { paneId: first.pane.id, bbox, status: "open" }, t.signal);
  const snapshot = async (url: string) => (JSON.parse(await body(url, t.signal)) as { session: StageSession }).session;
  const [firstSession, secondSession] = await Promise.all([snapshot(first.url), snapshot(second.url)]);
  assert.ok(firstSession.createdAt < secondSession.createdAt && firstSession.updatedAt > secondSession.updatedAt);

  const mcp = client(scope, "newline", "--url", host);
  await mcp.handshake();
  const status = async (sessionId?: string) => (await mcp.call<Status>("stage_status", sessionId ? { sessionId } : {})).value;
  const discovered = await status();
  assert.equal(discovered.mode, "attached");
  assert.equal(discovered.url, host);
  assert.deepEqual(discovered.capabilities, runtime.capabilities);
  assertSelectedStatus(discovered, firstSession, 2);
  assert.deepEqual(discovered.sessions.map(sessionSummary).sort((a, b) => a.title.localeCompare(b.title)),
    [firstSession, secondSession].map(sessionSummary));
  assertSelectedStatus(await status(second.id), secondSession, 0);
  assertSelectedStatus(await status(), firstSession, 2);

  t.mock.timers.tick(1_000);
  await stageMutation(second.url, "PATCH", { title: "Updated published design" }, t.signal);
  await stageMutation(second.url + "/panes/" + second.pane.id, "PATCH", { route: "/published?revision=2" }, t.signal);
  await addPin(second.url, { paneId: second.pane.id, bbox }, t.signal);
  const refreshed = await snapshot(second.url);
  const selected = await status();
  assertSelectedStatus(selected, refreshed, 1);
  const listed = selected.sessions.find(session => session.id === second.id);
  assert.ok(listed);
  assert.deepEqual(sessionSummary(listed), sessionSummary(refreshed));
  assertSelectedStatus(await status(first.id), firstSession, 2);

  const { value: attached } = await mcp.call<Attachment>("stage_attach_target", { sessionId: first.id, upstreamUrl: upstream });
  t.mock.timers.tick(1_000);
  const { session: newest } = await stageMutation<{ session: StageSession }>(second.url, "PATCH", { title: "Newest host session" }, t.signal);
  const attachedSession = await snapshot(first.url);
  assertSelectedStatus(await status(), attachedSession, 2, attached.targetId);
  assertSelectedStatus(await status(second.id), newest, 1);
  assertSelectedStatus(await status(), attachedSession, 2, attached.targetId);
  await mcp.finish();
});

test("Stage MCP replaces panes atomically and paginates legacy pins", { timeout: 30_000 }, async t => {
  const { scope, dir, listen } = resources(t);
  const upstream = await listen(createServer((_req, res) => res.end("Fixture")));
  const runtime = createStageRuntime({ dataDir: dir });
  scope.defer(() => runtime.dispose());
  const host = await listen(createServer(createStageHttpHandler(runtime)));
  const mcp = client(scope, "newline", "--url", host);
  await mcp.handshake();
  const { value: { sessionId, target, targetId, proxyUrl, stageUrl } } = await mcp.call<Attachment>(
    "stage_attach_target", { upstreamUrl: upstream },
  );
  assert.equal(targetId, target.id);
  assert.equal(proxyUrl, target.proxyUrl);
  assert.equal(stageUrl, host + "/stage/" + sessionId);
  const sessionUrl = host + "/api/stage/sessions/" + sessionId;
  const { value: initial } = await mcp.call<{ panes: StagePane[]; syncMode: StageSyncMode }>("stage_set_panes", {
    sessionId, syncNavigation: true, panes: [
      { targetId: target.id, title: "Keep", route: "/keep" }, { targetId: target.id, title: "Drop", route: "/drop" },
    ],
  });
  assert.equal(initial.panes.length, 2);
  const [keep, drop] = initial.panes;
  const box = { x: 12, y: 12, width: 8, height: 8 };
  const legacy = await addPin(sessionUrl, { paneId: keep.id, bbox: box, comment: "Legacy annotation" }, t.signal);
  const dropped = await addPin(sessionUrl, { paneId: drop.id, bbox: box, comment: "Removed with pane" }, t.signal);
  const artifactDir = runtime.store.artifactDir(sessionId);
  mkdirSync(artifactDir, { recursive: true });
  const existingCrop = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGMQcWz6DwADGwHXd+N/NgAAAABJRU5ErkJggg==", "base64");
  function seedSavedCrop(pinId: string, legacyRecord = false) {
    const cropArtifact = "pin-" + pinId + ".png";
    const cropPath = path.join(artifactDir, cropArtifact);
    writeFileSync(cropPath, existingCrop);
    runtime.store.update(sessionId, "pin.updated", pinId, draft => {
      const pin = draft.pins.find(pin => pin.id === pinId);
      assert.ok(pin);
      if (legacyRecord) delete pin.status;
      pin.cropArtifact = cropArtifact;
    });
    return cropPath;
  }
  // Simulate a saved crop from a session created before pins had a status field.
  const legacyCrop = seedSavedCrop(legacy.id, true);
  const snapshot = async () => (JSON.parse(await body(sessionUrl, t.signal)) as { session: StageSession }).session;
  const before = await snapshot();
  assert.deepEqual(before.pins.map(pin => [pin.id, pin.status]), [[legacy.id, undefined], [dropped.id, "open"]]);
  const rejected = await mcp.request("tools/call", { name: "stage_set_panes", arguments: {
    sessionId, syncNavigation: false, panes: [
      { id: keep.id, title: "Must not be applied" },
      { id: drop.id, route: host + "/outside" },
    ],
  } });
  assert.equal(rejected.error, undefined);
  const error = rejected.result as { isError?: boolean; content: Content[] };
  assert.equal(error.isError, true);
  assert.match(error.content[0].text ?? "", /route.*origin/i);
  assert.deepEqual(await snapshot(), before);

  const { value: updated } = await mcp.call<{ panes: StagePane[]; syncMode: StageSyncMode }>("stage_set_panes", {
    sessionId, syncNavigation: false, panes: [
      { id: keep.id, title: "Updated" }, { targetId: target.id, title: "Added", route: "/new" },
    ],
  });
  assert.equal(updated.syncMode.syncNavigation, false);
  assert.equal(updated.panes.length, 2);
  assert.deepEqual(updated.panes[0], { ...keep, title: "Updated" });
  const added = updated.panes[1];
  assert.ok(added.id && !initial.panes.some(pane => pane.id === added.id));
  assert.equal(added.route, "/new");
  const after = await snapshot();
  assert.deepEqual(after.panes, updated.panes);
  assert.deepEqual(after.pins, [before.pins[0]]);

  type PinPage = { pins: Pin[]; totalCount: number; nextOffset: number | null };
  const { value: open } = await mcp.call<PinPage>("stage_get_pins", { sessionId });
  assert.equal(open.totalCount, 1);
  assert.deepEqual(open.pins.map(pin => [pin.id, pin.status, pin.cropPath, pin.cropScreenshotPath, pin.route, pin.viewport]),
    [[legacy.id, "open", legacyCrop, legacyCrop, "/keep", keep.viewport]]);
  assert.deepEqual(png(legacyCrop, dir, [1, 1]), existingCrop);
  const other = await addPin(sessionUrl, { paneId: added.id, bbox: box, status: "resolved" }, t.signal);
  const otherCrop = seedSavedCrop(other.id);
  const { value: resolved } = await mcp.call<{ pin: VisualPinComment }>("stage_resolve_pin", { sessionId, pinId: legacy.id });
  assert.equal(resolved.pin.status, "resolved");
  assert.equal(resolved.pin.comment, legacy.comment);
  assert.equal((await mcp.call<PinPage>("stage_get_pins", { sessionId })).value.totalCount, 0);
  const filter = { sessionId, status: "resolved", limit: 1 };
  const { value: first } = await mcp.call<PinPage>("stage_get_pins", filter);
  assert.equal(first.totalCount, 2);
  assert.equal(first.nextOffset, 1);
  assert.deepEqual(first.pins.map(pin => [pin.id, pin.cropPath]), [[legacy.id, legacyCrop]]);
  const { value: second } = await mcp.call<PinPage>("stage_get_pins", { ...filter, offset: first.nextOffset });
  assert.equal(second.totalCount, 2);
  assert.equal(second.nextOffset, null);
  assert.deepEqual(second.pins.map(pin => [pin.id, pin.cropPath]), [[other.id, otherCrop]]);

  const upstreamRoute = "/entry?theme=light#intro";
  const { target: fallbackTarget } = await stageMutation<{ target: StageTarget }>(sessionUrl + "/targets", "POST", {
    upstreamUrl: upstream + upstreamRoute, title: "Target with an entry route",
  }, t.signal);
  // The Stage HTTP endpoint rejects this screenshot viewport before launching a browser.
  const viewport = { width: 16_385, height: 200 };
  const { pane: noRoute } = await stageMutation<{ pane: StagePane }>(sessionUrl + "/panes", "POST", {
    targetId: fallbackTarget.id, viewport,
  }, t.signal);
  assert.equal(noRoute.route, undefined);
  const uncropped = await addPin(sessionUrl, { paneId: noRoute.id, bbox: box }, t.signal);
  const { value: missingCrop } = await mcp.call<PinPage>("stage_get_pins", { sessionId });
  assert.equal(missingCrop.totalCount, 1);
  assert.deepEqual(missingCrop.pins.map(pin => [pin.id, pin.route, pin.viewport, pin.cropPath, pin.cropScreenshotPath]),
    [[uncropped.id, upstreamRoute, viewport, null, null]]);
  await mcp.finish();
});

test("Stage MCP audit summarizes injected reports through attached HTTP and stdio without Chromium", { timeout: 30_000 }, async t => {
  const { scope, dir, listen } = resources(t);
  const upstream = await listen(createServer((_req, res) => res.end("Fixture")));
  const cases = [["classified issues", false], ["all pages passed", true], ["drift only", false], ["unchecked page", false]] as const;
  let current: typeof cases[number][0] = "classified issues";
  let rawReport: MultiPageAuditReport | undefined;
  const group = (label: string, totalCount: number): AuditIssueGroup => ({
    totalCount, samples: Array.from({ length: Math.min(totalCount, 8) }, (_, index) => label + " " + index),
  });
  const runtime = createStageRuntime({ dataDir: dir, auditRunner: async ({ session, input }) => {
    const [first, second] = session.panes;
    assert.equal(input.baselinePaneId, first.id);
    assert.equal(input.concurrency, 2);
    const pages: PageStyleFingerprint[] = session.panes.map(({ id, title, route }) => ({
      paneId: id, title, url: upstream + route, passed: true, colors: [], fontFamilies: [], fontSizes: [], spacings: [],
    }));
    if (current === "classified issues") {
      pages[0].passed = false;
      pages[0].issues = {
        console: group("first console", 75), exception: group("first exception", 117), network: group("first network", 2_500),
        overflow: group("first overflow", 230), middleDot: group("first punctuation", 140), contrast: group("first contrast", 320),
      };
      pages[1].passed = false;
      pages[1].issues = {
        console: group("second console", 2), heading: group("second heading", 17), missingAlt: group("second image", 280),
        unnamedControl: group("second control", 45), missingLabel: group("second label", 18),
      };
    }
    if (current === "unchecked page") delete pages[1].passed;
    const drift = current === "drift only" ? Array.from({ length: 19 }, (_, i) => ({
      paneId: second.id, url: pages[1].url, property: "fixture property " + i, expected: "baseline", actual: "changed",
    })) : [];
    rawReport = { baselinePaneId: first.id, pages, drift, artifacts: ["contact-sheet.png", "style-drift-report.json"] };
    return rawReport;
  } });
  scope.defer(() => runtime.dispose());
  const host = await listen(createServer(createStageHttpHandler(runtime)));
  const mcp = client(scope, "newline", "--url", host);
  await mcp.handshake();
  const { value: { sessionId, targetId } } = await mcp.call<Attachment>("stage_attach_target", { upstreamUrl: upstream });
  const { value: { panes } } = await mcp.call<{ panes: StagePane[] }>("stage_set_panes", {
    sessionId, panes: [{ targetId, route: "/first", title: "First page" }, { targetId, route: "/second", title: "Second page" }],
  });
  for (const [scenario, passed] of cases) {
    current = scenario;
    rawReport = undefined;
    const { value: audit } = await mcp.call<Audit>("stage_audit", { sessionId, baselinePaneId: panes[0].id, concurrency: 2 });
    assert.ok(rawReport, scenario);
    assert.equal(audit.passed, passed, scenario);
    assertAuditMatchesReport(audit, rawReport);
  }
  await mcp.finish();
});

for (const [mode, framing] of [["standalone", "newline"], ["attached", "content-length"]] as const) {
  test(`Stage MCP runs all seven tools in ${mode} mode over ${framing} stdio`, {
    timeout: 120_000, skip: detectBrowserExecutable() ? false : "No local Chromium browser executable found",
  }, async t => {
    const { scope, dir, listen } = resources(t);
    const routes: string[] = [];
    const upstream = await listen(createServer((req, res) => {
      const route = req.url ?? "/";
      routes.push(route);
      const bright = route.startsWith("/golden");
      const title = bright ? "Golden page" : "Changed page";
      const css = bright ? "color:#16254a; background:#fcfcfc; font-family:serif" : "color:#ffffff; background:#29315f; font-family:monospace";
      const issues = route === "/changed?theme=dark" ? [
        '<script>console.error("stage-audit-console-fixture")</script>',
        '<div style="width: 760px; height: 1px"></div>',
        '<img width="16" height="16" src="data:image/svg+xml,%3Csvg%20xmlns=%22http://www.w3.org/2000/svg%22/%3E#stage-audit-missing-alt">',
      ].join("") : "";
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(
        `<!doctype html><html lang="en" style="${css}"><head><meta charset="utf-8"><title>${title}</title><link rel="icon" href="data:,"></head><body><h1 id="title">${title}</h1>${issues}</body></html>`,
      );
    }));
    const capabilities: StageCapabilities = {
      host: mode === "attached" ? "remio" : "standalone",
      canReviseThread: mode === "attached", canLockConstitution: false, canManageWorktree: false,
    };
    let host: string | undefined;
    if (mode === "attached") {
      const runtime = createStageRuntime({ dataDir: dir, capabilities });
      scope.defer(() => runtime.dispose());
      host = await listen(createServer(createStageHttpHandler(runtime)));
    }
    const mcp = client(scope, framing, ...(host ? ["--url", host] : ["--standalone", "--data-dir", dir]));
    await mcp.handshake();
    const { value: status } = await mcp.call<Status>("stage_status");
    assert.equal(status.mode, mode);
    assert.deepEqual(status.capabilities, capabilities);
    assert.equal(new URL(status.stageUrl).origin, status.url);
    assert.equal(new URL(status.url).hostname, loopback);
    if (host) assert.equal(status.url, host);

    const targetTitle = "预览 🧪 支持";
    const { value: { sessionId, target, targetId, proxyUrl, stageUrl } } = await mcp.call<Attachment>("stage_attach_target", {
      upstreamUrl: upstream, title: targetTitle,
    }, "🧪");
    assert.ok(sessionId);
    assert.ok(target.id && target.proxyUrl);
    assert.equal(targetId, target.id);
    assert.equal(proxyUrl, target.proxyUrl);
    assert.equal(stageUrl, status.url + "/stage/" + sessionId);
    assert.equal(target.title, targetTitle);
    assert.equal(new URL(target.upstreamUrl).origin, upstream);
    assert.equal(new URL(target.proxyUrl).hostname, loopback);
    assert.notEqual(new URL(target.proxyUrl).origin, upstream);
    assert.match(await body(target.proxyUrl, t.signal), /<title>Changed page<\/title>/);

    const viewport = { width: 320, height: 220, deviceScaleFactor: 2 };
    const { value: configuration } = await mcp.call<{ panes: StagePane[]; syncMode: StageSyncMode }>("stage_set_panes", {
      sessionId, syncNavigation: true, panes: [
        { targetId: target.id, route: "/changed?theme=dark", viewport, colorScheme: "dark", title: "Changed pane" },
        { targetId: target.id, route: "/golden", viewport: "mobile", isGoldenBaseline: true, title: "Golden pane" },
      ],
    });
    assert.equal(configuration.panes.length, 2);
    const changed = configuration.panes.find(pane => pane.title === "Changed pane");
    const golden = configuration.panes.find(pane => pane.title === "Golden pane");
    assert.ok(changed && golden && changed.id !== golden.id);
    assert.equal(changed.route, "/changed?theme=dark");
    assert.equal(changed.colorScheme, "dark");
    assert.deepEqual(changed.viewport, viewport);
    assert.equal(golden.route, "/golden");
    assert.equal(golden.isGoldenBaseline, true);
    assert.ok(golden.viewport.width < 500 && golden.viewport.height > 500);
    assert.equal(configuration.syncMode.syncNavigation, true);

    const { value: audit } = await mcp.call<Audit>("stage_audit", { sessionId, concurrency: 2 });
    assert.equal(audit.baselinePaneId, golden.id);
    assert.deepEqual(audit.pages.map(page => page.title).sort(), ["Changed page", "Golden page"]);
    assert.deepEqual(audit.pages.map(page => page.url).sort(), [upstream + "/changed?theme=dark", upstream + "/golden"]);
    assert.ok(audit.drift.totalCount >= audit.drift.samples.length && audit.drift.samples.length > 0);
    assert.ok(audit.drift.samples.some(sample => sample.paneId === changed.id && sample.expected !== sample.actual));
    const rawReport = JSON.parse(readFileSync(path.join(audit.artifactDir, "style-drift-report.json"), "utf8")) as MultiPageAuditReport;
    const changedPage = rawReport.pages.find(page => page.paneId === changed.id);
    const goldenPage = rawReport.pages.find(page => page.paneId === golden.id);
    assert.ok(changedPage?.issues);
    assert.equal(changedPage.passed, false);
    assert.equal(goldenPage?.passed, true);
    assert.deepEqual(changedPage.issues.console, { totalCount: 1, samples: ["stage-audit-console-fixture"] });
    assert.equal(changedPage.issues.overflow.totalCount, 1);
    assert.match(changedPage.issues.overflow.samples[0], /^\d+px > 320px$/);
    assert.equal(changedPage.issues.missingAlt.totalCount, 1);
    assert.match(changedPage.issues.missingAlt.samples[0], /stage-audit-missing-alt/);
    assert.equal(audit.passed, false);
    assertAuditMatchesReport(audit, rawReport);
    png(audit.contactSheetPath, dir);

    const contact = await mcp.call<{ path: string }>("stage_capture", { sessionId });
    assert.equal(path.basename(contact.value.path), "contact-sheet.png");
    png(contact.value.path, dir);
    assert.deepEqual(contact.content.map(item => item.type), ["text"]);
    const capture = await mcp.call<{ path: string }>("stage_capture", {
      sessionId, paneId: changed.id, route: "/capture?from=mcp", includeImage: true,
    });
    assert.ok(routes.includes("/capture?from=mcp"), routes.join(", "));
    const screenshot = png(capture.value.path, dir, [640, 440]);
    const image = capture.content.find(item => item.type === "image");
    assert.equal(image?.mimeType, "image/png");
    assert.ok(image?.data);
    assert.deepEqual(Buffer.from(image.data, "base64"), screenshot);

    const sessionUrl = status.url + "/api/stage/sessions/" + sessionId;
    const annotation = {
      paneId: changed.id, bbox: { x: 30, y: 30, width: 15, height: 12 }, cssSelector: "#title",
      elementText: "Changed page", computedStyles: { color: "rgb(255, 255, 255)" },
      sourceHint: "fixture.html:1", comment: "核对标题颜色",
    };
    // Pins originate in the Stage canvas. Seed a normal HTTP pin without a crop.
    const pin = await addPin(sessionUrl, annotation, t.signal);
    assert.ok(pin.id);

    const { value: open } = await mcp.call<{ pins: Pin[] }>("stage_get_pins", { sessionId });
    assert.equal(open.pins.length, 1);
    const { cropPath, cropScreenshotPath, route, viewport: pinViewport, status: pinStatus, id: pinId, ...fields } = open.pins[0];
    for (const [key, value] of Object.entries(annotation)) assert.deepEqual(fields[key as keyof typeof annotation], value, key);
    assert.equal(pinStatus, "open");
    assert.equal(pinId, pin.id);
    assert.ok(cropPath);
    assert.equal(cropScreenshotPath, cropPath);
    assert.equal(route, changed.route);
    assert.deepEqual(pinViewport, viewport);
    png(cropPath, dir, [186, 180]);

    const { value: resolved } = await mcp.call<{ pin: Pin }>("stage_resolve_pin", { sessionId, pinId });
    assert.equal(resolved.pin.id, pinId);
    assert.equal(resolved.pin.status, "resolved");
    assert.deepEqual((await mcp.call<{ pins: Pin[] }>("stage_get_pins", { sessionId })).value.pins, []);
    const { value: filtered } = await mcp.call<{ pins: Pin[] }>("stage_get_pins", { sessionId, status: "resolved" });
    assert.deepEqual(filtered.pins.map(pin => [pin.id, pin.status, pin.cropPath]), [[pinId, "resolved", cropPath]]);
    assert.equal((await mcp.call<{ pin: Pin }>("stage_resolve_pin", { sessionId, pinId, status: "open" })).value.pin.status, "open");

    await mcp.finish();
    if (mode === "standalone") {
      await Promise.all([assertPortReleased(status.url), assertPortReleased(target.proxyUrl)]);
    } else {
      const advertised = JSON.parse(await body(status.url + "/api/stage/capabilities", t.signal));
      assert.deepEqual(advertised, capabilities);
      assert.match(await body(target.proxyUrl, t.signal), /<title>Changed page<\/title>/);
    }
  });
}
