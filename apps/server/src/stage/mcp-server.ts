import path from "node:path";
import { validateUpstreamUrl } from "./proxy.ts";
import { safeName } from "./session-store.ts";
import { startStandaloneStageServer } from "./standalone.ts";
import type { StandaloneStageOptions } from "./standalone.ts";
import type { AuditIssueGroup, MultiPageAuditReport, StageCapabilities, StagePane, StageSession, StageSyncMode, StageTarget, VisualPinComment } from "./types.ts";

type Fields = Record<string, unknown>;
const isObject = (v: unknown): v is Fields => typeof v === "object" && v !== null && !Array.isArray(v);
const string = { type: "string" };
const boolean = { type: "boolean" };
const integer = (minimum: number, maximum?: number) => ({ type: "integer", minimum, maximum });
const choices = (...values: string[]) => ({ type: "string", enum: values });
const object = (properties: Fields, required: string[] = []) => ({ type: "object", properties, required, additionalProperties: false });
const sessionId = { type: "string", description: "Defaults to the session of the most recently attached target." };
const presets = {
  desktop: { width: 1440, height: 900, mobile: false, deviceScaleFactor: 1 },
  laptop: { width: 1280, height: 800, mobile: false, deviceScaleFactor: 1 },
  tablet: { width: 768, height: 1024, mobile: true, deviceScaleFactor: 1 },
  mobile: { width: 390, height: 844, mobile: true, deviceScaleFactor: 1 },
};
const paneSchema = object({
  id: { type: "string", description: "Existing pane ID to retain or update. Omit to create a pane." },
  targetId: { type: "string", description: "Defaults to the current target for new panes." },
  route: string, title: string, isGoldenBaseline: boolean, colorScheme: choices("system", "light", "dark"),
  viewport: { oneOf: [choices(...Object.keys(presets)), object({
    width: integer(1, 16384), height: integer(1, 16384), mobile: boolean,
    deviceScaleFactor: { type: "number", exclusiveMinimum: 0 },
  }, ["width", "height"])] },
});
const tool = (name: string, description: string, inputSchema: ReturnType<typeof object>) => ({ name, description, inputSchema });
const tools = [
  tool("stage_status", "Show live targets, panes and open pin count. Defaults to the last attached session or the most recently updated host session.", object({ sessionId: string })),
  tool("stage_attach_target", "Attach a local HTTP(S) site. The first call creates a session if needed.", object({ sessionId, upstreamUrl: string, title: string }, ["upstreamUrl"])),
  tool("stage_set_panes", "Replace the ordered set of panes in one operation. Omitted panes and their pins are removed.", object({
    sessionId, panes: { type: "array", items: paneSchema, maxItems: 64 }, syncNavigation: boolean,
  }, ["panes"])),
  tool("stage_capture", "Capture the contact sheet or a single pane/route as a PNG. Returns an absolute local path.", object({
    sessionId, paneId: string, route: string, targetId: string, includeImage: { type: "boolean", default: false },
  })),
  tool("stage_audit", "Audit all panes. Return exact issue and drift counts, bounded samples and the full report location.", object({
    sessionId, baselinePaneId: string, concurrency: integer(1, 8),
  })),
  tool("stage_get_pins", "Read annotations and local crop paths. Open pins are the default. Use nextOffset for more.", object({
    sessionId, status: choices("open", "resolved", "all"), offset: integer(0), limit: integer(1, 16),
  })),
  tool("stage_resolve_pin", "Resolve or reopen a pin without changing its annotation.", object({
    sessionId, pinId: string, status: choices("open", "resolved"),
  }, ["pinId"])),
];

class RpcError extends Error {
  code: number;
  constructor(code: number, message: string) { super(message); this.code = code; }
}
const invalid = (field: string) => new RpcError(-32602, "Invalid " + field);

// Enforce the small schema vocabulary used by the seven tools before any mutation.
function matches(value: unknown, schema: Fields): boolean {
  if (Array.isArray(schema.oneOf)) return schema.oneOf.some(option => matches(value, option));
  if (Array.isArray(schema.enum)) return schema.enum.includes(value);
  if (schema.type === "object") {
    if (!isObject(value)) return false;
    const properties = schema.properties as Fields;
    return (schema.required as string[]).every(key => Object.hasOwn(value, key)) &&
      Object.entries(value).every(([key, v]) => Object.hasOwn(properties, key) && matches(v, properties[key] as Fields));
  }
  if (schema.type === "array") return Array.isArray(value) && value.length <= Number(schema.maxItems) && value.every(item => matches(item, schema.items as Fields));
  if (schema.type === "integer" || schema.type === "number") return typeof value === "number" && Number.isFinite(value) &&
    (schema.type === "number" || Number.isSafeInteger(value)) && value >= Number(schema.minimum ?? -Infinity) &&
    value <= Number(schema.maximum ?? Infinity) && value > Number(schema.exclusiveMinimum ?? -Infinity);
  return typeof value === schema.type;
}

function idSegment(value: unknown, field: string) {
  if (typeof value !== "string" || !/^[a-zA-Z0-9_-]+$/.test(value)) throw invalid(field);
  return value;
}
type Connection = { mode: "standalone" | "attached"; url: string; capabilities: StageCapabilities; close?: () => Promise<void> };
type McpOptions = StandaloneStageOptions & { url?: string; standalone?: boolean };

async function connect(options: McpOptions, signal: AbortSignal): Promise<Connection> {
  if (!options.standalone) {
    const url = validateUpstreamUrl(options.url ?? process.env.REMIO_STAGE_URL ?? "http://127.0.0.1:3380").origin;
    try {
      const probe = await fetch(url + "/api/stage/capabilities", { redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(800)]) });
      if (probe.ok) {
        const capabilities = await probe.json() as StageCapabilities;
        if ((capabilities?.host === "remio" || capabilities?.host === "standalone") &&
            [capabilities.canReviseThread, capabilities.canLockConstitution, capabilities.canManageWorktree].every(v => typeof v === "boolean"))
          return { mode: "attached", url, capabilities };
      } else await probe.body?.cancel();
    } catch { signal.throwIfAborted(); }
  }
  signal.throwIfAborted();
  const host = await startStandaloneStageServer(options);
  return { mode: "standalone", url: host.url, capabilities: host.runtime.capabilities, close: host.close };
}

function pngPath(directory: string, name: string) {
  if (!path.isAbsolute(directory) || !safeName(name).toLowerCase().endsWith(".png")) throw new Error("Invalid Stage PNG artifact");
  return path.join(directory, name);
}
type Artifact = { artifactDir: string; artifact: string };
function addIssueGroup(total: AuditIssueGroup, group: AuditIssueGroup) {
  total.totalCount += group.totalCount;
  total.samples.push(...group.samples.slice(0, 3 - total.samples.length));
}

function summary(report: MultiPageAuditReport) {
  let issueCount = 0;
  const issueGroups: Record<string, AuditIssueGroup> = Object.create(null);
  const pages = report.pages.map(({ paneId, url, title, passed, issues = {}, truncated }) => {
    let pageIssueCount = 0;
    const errors: AuditIssueGroup = { totalCount: 0, samples: [] };
    const overflow: AuditIssueGroup = { totalCount: 0, samples: [] };
    const a11y: AuditIssueGroup = { totalCount: 0, samples: [] };
    for (const [kind, group] of Object.entries(issues)) {
      if (!group.totalCount) continue;
      const total = issueGroups[kind] ??= { totalCount: 0, samples: [] };
      addIssueGroup(total, group);
      if (["console", "exception", "network"].includes(kind)) addIssueGroup(errors, group);
      else if (kind === "overflow") addIssueGroup(overflow, group);
      else if (["contrast", "heading", "missingAlt", "unnamedControl", "missingLabel", "middleDot"].includes(kind)) addIssueGroup(a11y, group);
      pageIssueCount += group.totalCount;
    }
    issueCount += pageIssueCount;
    return { paneId, url, title, passed, truncated, issueCount: pageIssueCount, errors, overflow, a11y };
  });
  const styleDriftCount = report.drift.length, styleDrifts = report.drift.slice(0, 12);
  const passed = pages.length > 0 && pages.every(page => page.passed === true) && styleDriftCount === 0;
  return { baselinePaneId: report.baselinePaneId, passed, pageCount: pages.length, pages, issueCount, issues: issueGroups,
    styleDriftCount, styleDrifts, drift: { totalCount: styleDriftCount, samples: styleDrifts } };
}

function sessionSummary({ id, title, updatedAt }: StageSession) {
  return { id, title, updatedAt };
}
function result(data: object, image?: Buffer) {
  const content: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[] =
    [{ type: "text", text: JSON.stringify(data) }];
  if (image) content.push({ type: "image", data: image.toString("base64"), mimeType: "image/png" });
  return { content, structuredContent: data };
}

function stageTools(connection: Connection, signal: AbortSignal) {
  const { url, mode, capabilities } = connection;
  let activeSession: string | undefined, activeTarget: string | undefined;
  async function request(route: string, method = "GET", body?: object) {
    const response = await fetch(url + "/api/stage/" + route, { method, redirect: "error", signal,
      headers: body ? { "Content-Type": "application/json" } : undefined, body: body && JSON.stringify(body) });
    if (!response.ok) {
      const detail = await response.json().catch(() => ({})) as Fields;
      throw new Error(typeof detail.error === "string" ? detail.error : "Stage HTTP " + response.status);
    }
    return response;
  }
  async function json<T>(route: string, method?: string, body?: object): Promise<T> {
    return (await request(route, method, body)).json() as Promise<T>;
  }
  return async (name: string, args: Fields) => {
    const spec = tools.find(item => item.name === name);
    if (!spec) throw new RpcError(-32602, "Unknown tool: " + name);
    if (!matches(args, spec.inputSchema)) throw invalid("arguments for " + name);
    const requested = args.sessionId === undefined ? activeSession : idSegment(args.sessionId, "sessionId");
    if (name === "stage_status") {
      const sessions = (await json<{ sessions: StageSession[] }>("sessions")).sessions.map(sessionSummary);
      let latest: ReturnType<typeof sessionSummary> | undefined;
      for (const session of sessions) {
        if (!latest || session.updatedAt > latest.updatedAt) latest = session;
      }
      const id = args.sessionId !== undefined ? requested : (sessions.find(session => session.id === activeSession) ?? latest)?.id;
      const session = id ? (await json<{ session: StageSession }>("sessions/" + idSegment(id, "sessionId"))).session : undefined;
      const targets = session?.targets ?? [];
      const targetId = session?.id === activeSession && targets.some(target => target.id === activeTarget) ? activeTarget : null;
      return result({ mode, url, capabilities, stageUrl: session ? url + "/stage/" + encodeURIComponent(session.id) : url + "/stage",
        sessionId: session?.id ?? null, targetId, activeSession: session ? sessionSummary(session) : null,
        sessions, targets, panes: session?.panes ?? [],
        openPinCount: session?.pins.reduce((count, pin) => count + Number((pin.status ?? "open") === "open"), 0) ?? 0 });
    }
    if (name === "stage_attach_target") {
      const upstreamUrl = validateUpstreamUrl(args.upstreamUrl as string).href;
      const sessionId = requested ?? (await json<{ session: StageSession }>("sessions", "POST", { title: "MCP Stage" })).session.id;
      const { target } = await json<{ target: StageTarget }>("sessions/" + idSegment(sessionId, "sessionId") + "/targets", "POST", { upstreamUrl, title: args.title });
      activeSession = sessionId;
      activeTarget = target.id;
      return result({ sessionId, targetId: target.id, proxyUrl: target.proxyUrl, target, stageUrl: url + "/stage/" + encodeURIComponent(sessionId) });
    }
    if (!requested) throw new Error("Attach a target or supply a Stage sessionId first.");
    const route = "sessions/" + idSegment(requested, "sessionId");
    if (name === "stage_set_panes") {
      const panes = (args.panes as Fields[]).map(pane => ({
        ...pane, targetId: pane.targetId ?? (!pane.id && requested === activeSession ? activeTarget : undefined),
        viewport: typeof pane.viewport === "string" ? presets[pane.viewport as keyof typeof presets] : pane.viewport,
      }));
      return result(await json<{ panes: StagePane[]; syncMode: StageSyncMode }>(route + "/panes", "PUT", { panes, syncNavigation: args.syncNavigation }));
    }
    if (name === "stage_audit") {
      const { report, artifactDir } = await json<{ report: MultiPageAuditReport; artifactDir: string }>(route + "/audit", "POST",
        { baselinePaneId: args.baselinePaneId, concurrency: args.concurrency });
      return result({ ...summary(report), artifactDir, contactSheetPath: pngPath(artifactDir, "contact-sheet.png"),
        reportPath: path.join(artifactDir, "style-drift-report.json") });
    }
    if (name === "stage_capture") {
      const { artifactDir, artifact } = await json<Artifact>(route + "/capture", "POST", { paneId: args.paneId, route: args.route, targetId: args.targetId });
      const file = pngPath(artifactDir, artifact);
      // The HTTP host owns artifact storage. Never read a filesystem path supplied by that host.
      const image = args.includeImage === true ? Buffer.from(await (await request(route + "/artifacts/" + encodeURIComponent(artifact))).arrayBuffer()) : undefined;
      return result({ path: file }, image);
    }
    if (name === "stage_resolve_pin") {
      return result(await json<{ pin: VisualPinComment }>(route + "/pins/" + idSegment(args.pinId, "pinId"), "PATCH", { status: args.status ?? "resolved" }));
    }
    const query = new URLSearchParams({ status: String(args.status ?? "open"), offset: String(args.offset ?? 0), limit: String(args.limit ?? 8) });
    const { pins, artifactDir, totalCount, nextOffset } = await json<{
      pins: VisualPinComment[]; artifactDir: string; totalCount: number; nextOffset: number | null;
    }>(route + "/pins?" + query);
    if (!pins.length) return result({ pins, totalCount, nextOffset });
    const { panes } = await json<{ panes: StagePane[] }>(route + "/panes");
    let byPane = new Map(panes.map(pane => [pane.id, pane]));
    const upstreams = new Map<string, string>();
    if (pins.some(pin => byPane.get(pin.paneId)?.route === undefined)) {
      // Older panes use the target URL. Only the session detail includes targets.
      const { session } = await json<{ session: StageSession }>(route);
      byPane = new Map(session.panes.map(pane => [pane.id, pane]));
      for (const target of session.targets) upstreams.set(target.id, target.upstreamUrl);
    }
    const page = [];
    for (const pin of pins) {
      const pane = byPane.get(pin.paneId);
      if (!pane) throw new Error("Pin pane no longer exists: " + pin.paneId);
      let pinRoute = pane.route;
      if (pinRoute === undefined) {
        const upstream = upstreams.get(pane.targetId);
        if (!upstream) throw new Error("Pin target no longer exists: " + pane.targetId);
        const { pathname, search, hash } = new URL(upstream);
        pinRoute = pathname + search + hash;
      }
      let cropPath: string | null = null, cropError: string | undefined;
      try {
        const artifact = pin.cropArtifact ?? (await json<Artifact>(route + "/pins/" + idSegment(pin.id, "pinId") + "/crop", "POST", {})).artifact;
        cropPath = pngPath(artifactDir, artifact);
      } catch (e) {
        signal.throwIfAborted();
        cropError = e instanceof Error ? e.message : String(e);
      }
      page.push({ ...pin, status: pin.status ?? "open", sourceHint: pin.sourceHint ?? null,
        route: pinRoute, viewport: pane.viewport, cropScreenshotPath: cropPath, cropPath, cropError });
    }
    return result({ pins: page, totalCount, nextOffset });
  };
}

type Framing = "line" | "header";
type Frame = { format: Framing; data: Buffer };
const maxBody = 1024 * 1024;
class FrameError extends Error {
  format: Framing;
  constructor(format: Framing, message: string) { super(message); this.format = format; }
}

// Scan new bytes for delimiters and decode only complete messages. Copy fragments
// into bounded storage so a slow sender cannot pin a stream buffer per byte.
async function* frames(input: AsyncIterable<Buffer>): AsyncGenerator<Frame> {
  let format: Framing = "line", headerBytes = 0;
  let length: number | undefined, remaining: number | undefined;
  let pending = Buffer.allocUnsafe(1024), size = 0;
  function append(bytes: Buffer) {
    if (!bytes.length) return;
    const end = size + bytes.length;
    const trailingCR = format === "line" && bytes.at(-1) === 13;
    if (end > maxBody + (trailingCR ? 1 : 0) || (format === "header" && remaining === undefined && end + headerBytes > 8192))
      throw new FrameError(format, "MCP frame exceeds size limit");
    if (end > pending.length) {
      const grown = Buffer.allocUnsafe(Math.min(maxBody + 1, Math.max(end, pending.length * 2)));
      pending.copy(grown, 0, 0, size);
      pending = grown;
    }
    bytes.copy(pending, size);
    size = end;
  }
  function take() {
    const data = pending.subarray(0, size);
    size = 0;
    return data;
  }
  for await (const bytes of input) {
    let at = 0;
    while (at < bytes.length) {
      if (remaining !== undefined) {
        const count = Math.min(remaining, bytes.length - at);
        append(bytes.subarray(at, at + count));
        at += count;
        remaining -= count;
        if (remaining === 0) {
          yield { format, data: take() };
          format = "line";
          length = remaining = undefined;
          headerBytes = 0;
        }
        continue;
      }
      const end = bytes.indexOf(10, at);
      append(bytes.subarray(at, end < 0 ? bytes.length : end));
      if (end < 0) break;
      at = end + 1;
      const line = take();
      const header = line.subarray(0, 32).toString("latin1");
      if (format === "line" && !/^Content-(Length|Type)\s*:/i.test(header)) {
        if (line.length && !(line.length === 1 && line[0] === 13)) yield { format, data: line };
        continue;
      }
      format = "header";
      headerBytes += line.length + 1;
      if (headerBytes > 8192) throw new FrameError(format, "MCP header too long");
      const value = line.toString("latin1").trim();
      if (!value) {
        if (length === undefined) throw new FrameError(format, "Missing Content-Length");
        if (length === 0) {
          yield { format, data: Buffer.alloc(0) };
          length = undefined;
          headerBytes = 0;
          format = "line";
        } else remaining = length;
      } else if (/^Content-Length\s*:/i.test(value)) {
        const match = /^Content-Length\s*:\s*(\d+)$/i.exec(value);
        if (!match || length !== undefined) throw new FrameError(format, "Invalid Content-Length");
        length = Number(match[1]);
        if (length > maxBody) throw new FrameError(format, "MCP body exceeds size limit");
      } else if (!/^[\w-]+:\s*.+$/.test(value)) throw new FrameError(format, "Invalid MCP header");
    }
  }
  if (format === "header") throw new FrameError(format, "Incomplete MCP frame");
  if (size) yield { format, data: take() };
}

async function respond(format: Framing, value: object) {
  const body = JSON.stringify(value);
  const frame = format === "header" ? "Content-Length: " + Buffer.byteLength(body) + "\r\n\r\n" + body : body + "\n";
  await new Promise<void>((resolve, reject) => process.stdout.write(frame, error => error ? reject(error) : resolve()));
}
const failure = (id: unknown, code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } });
const versions = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

function dispatcher(callTool: ReturnType<typeof stageTools>) {
  const utf8 = new TextDecoder("utf-8", { fatal: true });
  return async (frame: Frame) => {
    let message: unknown;
    try { message = JSON.parse(utf8.decode(frame.data)); }
    catch { return failure(null, -32700, "Parse error"); }
    if (!isObject(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string")
      return failure(null, -32600, "Invalid Request");
    const { id, method, params } = message;
    if (!Object.hasOwn(message, "id")) return; // Notifications, including notifications/initialized, are one-way.
    if (typeof id !== "string" && !Number.isSafeInteger(id)) return failure(null, -32600, "Invalid request ID");
    try {
      if (params !== undefined && !isObject(params)) throw invalid("params");
      let reply: object;
      switch (method) {
        case "initialize": {
          const version = params?.protocolVersion;
          if (typeof version !== "string") throw invalid("protocolVersion");
          reply = { protocolVersion: versions.includes(version) ? version : versions[0],
            capabilities: { tools: {} }, serverInfo: { name: "remio-stage", version: "1.0.0" } };
          break;
        }
        case "ping": reply = {}; break;
        case "tools/list": reply = { tools }; break;
        case "tools/call":
          if (typeof params?.name !== "string" || (params.arguments !== undefined && !isObject(params.arguments))) throw invalid("tool call");
          try { reply = await callTool(params.name, params.arguments ?? {}); }
          catch (e) {
            if (e instanceof RpcError) throw e;
            reply = { isError: true, content: [{ type: "text", text: e instanceof Error ? e.message : String(e) }] };
          }
          break;
        default: throw new RpcError(-32601, "Method not found");
      }
      return { jsonrpc: "2.0", id, result: reply };
    } catch (e) {
      return e instanceof RpcError ? failure(id, e.code, e.message) : failure(id, -32603, "Internal error");
    }
  };
}

export async function runStageMcpServer(options: McpOptions = {}): Promise<void> {
  const shutdown = new AbortController();
  const stop = () => { shutdown.abort(); process.stdin.destroy(); };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  process.stdout.once("error", stop);
  let connection: Connection | undefined;
  try {
    connection = await connect(options, shutdown.signal);
    const dispatch = dispatcher(stageTools(connection, shutdown.signal));
    for await (const frame of frames(process.stdin)) {
      const reply = await dispatch(frame);
      if (shutdown.signal.aborted) break;
      if (reply) await respond(frame.format, reply);
    }
  } catch (e) {
    if (e instanceof FrameError) await respond(e.format, failure(null, -32700, e.message));
    else if (!shutdown.signal.aborted) throw e;
  } finally {
    shutdown.abort();
    process.stdin.destroy();
    try { await connection?.close?.(); } finally {
      process.off("SIGTERM", stop);
      process.off("SIGINT", stop);
      process.stdout.off("error", stop);
    }
  }
}
