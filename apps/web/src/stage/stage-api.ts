import type {
  MultiPageAuditReport,
  PaneTelemetry,
  PinDraft,
  ProbeErrorKind,
  StageColorScheme,
  StageCapabilities,
  StageEvent,
  StageEventType,
  StageLayoutMode,
  StagePane,
  StageReferenceCard,
  StageSession,
  StageSyncMode,
  StageTarget,
  VisualPinComment,
} from "./stage-types.ts";

const BASE = "/api/stage";

export class StageApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = init?.body && typeof init.body === "string" ? { "Content-Type": "application/json" } : undefined;
  const res = await fetch(BASE + path, { ...init, headers: { ...headers, ...init?.headers } });
  const text = await res.text();
  const data = text ? (JSON.parse(text) as unknown) : {};
  if (!res.ok) {
    const message = (data as { error?: string }).error ?? `Stage request failed (${res.status})`;
    throw new StageApiError(res.status, message);
  }
  return data as T;
}

const json = (method: string, body: unknown): RequestInit => ({ method, body: JSON.stringify(body) });
const sessionPath = (id: string) => "/sessions/" + encodeURIComponent(id);

export const stageApi = {
  capabilities: () => request<StageCapabilities>("/capabilities"),
  listSessions: () => request<{ sessions: StageSession[] }>("/sessions").then(r => r.sessions),
  /** Opening a session starts its loopback proxies and returns live proxy URLs. */
  getSession: (id: string) => request<{ session: StageSession }>(sessionPath(id)).then(r => r.session),
  createSession: (body: { title?: string; threadId?: string; layoutMode?: StageLayoutMode; syncMode?: Partial<StageSyncMode> }) =>
    request<{ session: StageSession }>("/sessions", json("POST", body)).then(r => r.session),
  updateSession: (id: string, body: { title?: string; layoutMode?: StageLayoutMode; syncMode?: Partial<StageSyncMode> }) =>
    request<{ session: StageSession }>(sessionPath(id), json("PATCH", body)).then(r => r.session),
  deleteSession: (id: string) => request<{ deleted: boolean }>(sessionPath(id), { method: "DELETE" }),

  addTarget: (sessionId: string, upstreamUrl: string, title = "") =>
    request<{ target: StageTarget }>(sessionPath(sessionId) + "/targets", json("POST", { upstreamUrl, title })).then(r => r.target),
  removeTarget: (sessionId: string, targetId: string) =>
    request<{ deleted: boolean }>(sessionPath(sessionId) + "/targets/" + encodeURIComponent(targetId), { method: "DELETE" }),

  createPane: (sessionId: string, body: Partial<Omit<StagePane, "id">> & { targetId: string }) =>
    request<{ pane: StagePane }>(sessionPath(sessionId) + "/panes", json("POST", body)).then(r => r.pane),
  listPanes: (id: string) => request<{ panes: StagePane[] }>(sessionPath(id) + "/panes").then(r => r.panes),
  getPane: (id: string, paneId: string) => request<{ pane: StagePane }>(sessionPath(id) + "/panes/" + encodeURIComponent(paneId)).then(r => r.pane),
  updatePane: (sessionId: string, paneId: string, body: Partial<Omit<StagePane, "id">>) =>
    request<{ pane: StagePane }>(sessionPath(sessionId) + "/panes/" + encodeURIComponent(paneId), json("PATCH", body)).then(r => r.pane),
  deletePane: (sessionId: string, paneId: string) =>
    request<{ deleted: boolean }>(sessionPath(sessionId) + "/panes/" + encodeURIComponent(paneId), { method: "DELETE" }),

  createPin: (sessionId: string, body: Omit<VisualPinComment, "id">) =>
    request<{ pin: VisualPinComment }>(sessionPath(sessionId) + "/pins", json("POST", body)).then(r => r.pin),
  listPins: (id: string) => request<{ pins: VisualPinComment[] }>(sessionPath(id) + "/pins").then(r => r.pins),
  getPin: (id: string, pinId: string) => request<{ pin: VisualPinComment }>(sessionPath(id) + "/pins/" + encodeURIComponent(pinId)).then(r => r.pin),
  updatePin: (id: string, pinId: string, body: Partial<Omit<VisualPinComment, "id">>) =>
    request<{ pin: VisualPinComment }>(sessionPath(id) + "/pins/" + encodeURIComponent(pinId), json("PATCH", body)).then(r => r.pin),
  deletePin: (sessionId: string, pinId: string) =>
    request<{ deleted: boolean }>(sessionPath(sessionId) + "/pins/" + encodeURIComponent(pinId), { method: "DELETE" }),

  uploadReference: (sessionId: string, file: File) =>
    request<{ reference: StageReferenceCard }>(
      sessionPath(sessionId) + "/references?filename=" + encodeURIComponent(file.name),
      { method: "POST", body: file, headers: { "Content-Type": file.type || "application/octet-stream" } },
    ).then(r => r.reference),
  deleteReference: (sessionId: string, refId: string) =>
    request<{ deleted: boolean }>(sessionPath(sessionId) + "/references/" + encodeURIComponent(refId), { method: "DELETE" }),
  referenceUrl: (sessionId: string, refId: string) => BASE + sessionPath(sessionId) + "/references/" + encodeURIComponent(refId),

  runAudit: (sessionId: string, input: Record<string, unknown> = {}) =>
    request<{ report: MultiPageAuditReport }>(sessionPath(sessionId) + "/audit", json("POST", input)).then(r => r.report),
  artifactUrl: (sessionId: string, name: string) => BASE + sessionPath(sessionId) + "/artifacts/" + encodeURIComponent(name),
};

export const STAGE_EVENT_TYPES: readonly StageEventType[] = (["session", "target", "pane", "pin", "reference"] as const).flatMap(
  entity => (["created", "updated", "deleted"] as const).map(action => `${entity}.${action}` as const),
);

/** Subscribes to every named Stage SSE event. Returns an unsubscribe function. */
export function subscribeStageEvents(onEvent: (event: StageEvent) => void, onStatus?: (connected: boolean) => void) {
  const source = new EventSource(BASE + "/events");
  const handler = (message: MessageEvent<string>) => {
    try {
      onEvent(JSON.parse(message.data) as StageEvent);
    } catch {
      // Ignore malformed frames; heartbeats are comments and never reach here.
    }
  };
  for (const type of STAGE_EVENT_TYPES) source.addEventListener(type, handler as EventListener);
  source.onopen = () => onStatus?.(true);
  source.onerror = () => onStatus?.(source.readyState === EventSource.OPEN);
  return () => source.close();
}

export interface StageLaunch {
  sessionId?: string;
  threadId?: string;
  projectId?: string;
}

/** Reads ?session=, ?thread=&project= and /stage/<sessionId>. */
export function parseStageLaunch(pathname: string, search: string): StageLaunch {
  const params = new URLSearchParams(search);
  const fromPath = /^\/stage\/([^/]+)\/?$/.exec(pathname)?.[1];
  const sessionId = params.get("session") ?? (fromPath ? decodeURIComponent(fromPath) : undefined);
  return {
    sessionId: sessionId || undefined,
    threadId: params.get("thread") || undefined,
    projectId: params.get("project") || undefined,
  };
}

// ---------------------------------------------------------------------------
// S1 probe protocol. Pure helpers kept in this .ts module so Node tests can import them.

export type ProbeMessage =
  | { stage: 1; type: "sync"; kind: string; path?: string; cssSelector?: string; x?: number; y?: number; value?: string; checked?: boolean }
  | { stage: 1; type: "error"; kind: ProbeErrorKind; status?: number }
  | ({ stage: 1; type: "pin" } & Omit<PinDraft, "paneId">);

const LOOPBACK_ORIGIN = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/;

export function isLoopbackOrigin(origin: string) {
  return LOOPBACK_ORIGIN.test(origin);
}

export function originOf(url: string | undefined) {
  if (!url) return undefined;
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
}

/** Accepts a message only when it comes from the expected loopback proxy origin and has the probe envelope. */
export function readProbeMessage(origin: string, expectedOrigin: string | undefined, data: unknown): ProbeMessage | undefined {
  if (!expectedOrigin || origin !== expectedOrigin || !isLoopbackOrigin(origin)) return undefined;
  if (!data || typeof data !== "object") return undefined;
  const message = data as ProbeMessage;
  if (message.stage !== 1) return undefined;
  if (message.type === "error") {
    if (!["console", "error", "unhandledrejection", "xhr", "fetch"].includes(message.kind)) return undefined;
    if (message.status !== undefined && !Number.isInteger(message.status)) return undefined;
  } else if (message.type === "pin") {
    const { bbox, computedStyles } = message;
    if (!bbox || ![bbox.x, bbox.y, bbox.width, bbox.height].every(Number.isFinite) || bbox.width < 0 || bbox.height < 0 ||
        !computedStyles || typeof computedStyles !== "object" || Array.isArray(computedStyles) ||
        !Object.values(computedStyles).every(v => typeof v === "string") ||
        typeof message.cssSelector !== "string" || typeof message.elementText !== "string" ||
        (message.sourceHint !== undefined && typeof message.sourceHint !== "string")) return undefined;
  } else if (message.type === "sync") {
    if (NAVIGATION_KINDS.has(message.kind)) {
      if (typeof message.path !== "string" || !message.path.startsWith("/") ||
          paneSrc(origin, message.path) !== new URL(origin).origin + message.path) return undefined;
    } else if (message.kind === "scroll") {
      if (!Number.isFinite(message.x) || !Number.isFinite(message.y)) return undefined;
    } else if (!INTERACTION_KINDS.has(message.kind) || typeof message.cssSelector !== "string" ||
        (message.kind !== "click" && typeof message.value !== "string")) return undefined;
  } else return undefined;
  return message;
}

export function readPaneProbe(event: Pick<MessageEvent, "origin" | "source" | "data">,
  frames: ReadonlyMap<string, HTMLIFrameElement>, session: StageSession) {
  if (!event.source || !isLoopbackOrigin(event.origin)) return undefined;
  for (const [id, frame] of frames) {
    if (frame.contentWindow !== event.source) continue;
    const pane = session.panes.find(item => item.id === id);
    const target = pane && session.targets.find(item => item.id === pane.targetId);
    const message = readProbeMessage(event.origin, originOf(target?.proxyUrl), event.data);
    return pane && message ? { pane, message } : undefined;
  }
}

const NAVIGATION_KINDS = new Set(["pushState", "replaceState"]);
const INTERACTION_KINDS = new Set(["scroll", "click", "input", "change"]);

/** Whether a sync envelope should be relayed to sibling panes under the current independent switches. */
export function shouldRelaySync(kind: string, sync: StageSyncMode) {
  if (NAVIGATION_KINDS.has(kind)) return sync.syncNavigation;
  if (INTERACTION_KINDS.has(kind)) return sync.syncInteraction;
  return false;
}

export function probeConfig(options: { sync: StageSyncMode; pin: boolean; overflow: boolean; colorScheme: StageColorScheme }) {
  return {
    stage: 1 as const,
    type: "config" as const,
    syncNavigation: options.sync.syncNavigation,
    syncInteraction: options.sync.syncInteraction,
    pin: options.pin,
    overflow: options.overflow,
    colorScheme: options.colorScheme === "system" ? "" : options.colorScheme,
  };
}

export const TELEMETRY_SAMPLES_PER_KIND = 5;

export function emptyTelemetry(): PaneTelemetry {
  return { total: 0, byKind: {} };
}

/** Adds one probe error. Exact totals are kept; samples are capped per kind. */
export function recordProbeError(telemetry: PaneTelemetry, kind: ProbeErrorKind, status?: number, at = Date.now()): PaneTelemetry {
  const bucket = telemetry.byKind[kind] ?? { count: 0, samples: [] };
  const samples = bucket.samples.length < TELEMETRY_SAMPLES_PER_KIND ? [...bucket.samples, { kind, status, at }] : bucket.samples;
  return { total: telemetry.total + 1, byKind: { ...telemetry.byKind, [kind]: { count: bucket.count + 1, samples } } };
}

/** Builds the iframe URL for a pane route on top of the target's live proxy URL. */
export function paneSrc(proxyUrl: string | undefined, route: string | undefined) {
  if (!proxyUrl) return undefined;
  if (!route) return proxyUrl;
  const base = new URL(proxyUrl);
  const next = URL.parse(route.startsWith("/") ? route : "/" + route, base.origin);
  return next?.origin === base.origin ? next.href : proxyUrl;
}

// ---------------------------------------------------------------------------
// Canvas geometry.

export interface CanvasTransform {
  x: number;
  y: number;
  zoom: number;
}

export interface CanvasItemBox {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export const MIN_ZOOM = 0.05;
export const MAX_ZOOM = 4;

export const clampZoom = (zoom: number, minimum = MIN_ZOOM) => Math.min(MAX_ZOOM, Math.max(minimum, zoom));

/** Zooms by `factor` keeping the world point under the cursor (cx, cy in viewport pixels) fixed. */
export function zoomAt(t: CanvasTransform, cx: number, cy: number, factor: number): CanvasTransform {
  const zoom = clampZoom(t.zoom * factor, Math.min(MIN_ZOOM, t.zoom));
  const k = zoom / t.zoom;
  return { zoom, x: cx - (cx - t.x) * k, y: cy - (cy - t.y) * k };
}

export function boundsOf(items: readonly CanvasItemBox[]) {
  if (!items.length) return undefined;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const item of items) {
    minX = Math.min(minX, item.x);
    minY = Math.min(minY, item.y);
    maxX = Math.max(maxX, item.x + item.width);
    maxY = Math.max(maxY, item.y + item.height);
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

/** Fits every item inside a viewport of the given size with padding. Never zooms above 100%. */
export function fitTransform(items: readonly CanvasItemBox[], width: number, height: number, padding = 48): CanvasTransform {
  const box = boundsOf(items);
  if (!box || width <= 0 || height <= 0) return { x: padding, y: padding, zoom: 1 };
  // Fit includes distant panes even when their combined bounds need less than 5%.
  const zoom = Math.min(1, Math.max(1, width - padding * 2) / box.width, Math.max(1, height - padding * 2) / box.height);
  return {
    zoom,
    x: (width - box.width * zoom) / 2 - box.x * zoom,
    y: (height - box.height * zoom) / 2 - box.y * zoom,
  };
}

export const CANVAS_GAP = 64;

/** Positions items for the chosen layout. Canvas mode keeps stored coordinates. */
export function layoutItems(items: readonly CanvasItemBox[], mode: StageLayoutMode, gap = CANVAS_GAP): CanvasItemBox[] {
  if (mode === "canvas") return items.map(item => ({ ...item }));
  if (mode === "row" || mode === "column") {
    let cursor = 0;
    return items.map(item => {
      const placed = mode === "row" ? { ...item, x: cursor, y: 0 } : { ...item, x: 0, y: cursor };
      cursor += (mode === "row" ? item.width : item.height) + gap;
      return placed;
    });
  }
  const columns = Math.max(1, Math.ceil(Math.sqrt(items.length)));
  const out: CanvasItemBox[] = [];
  let y = 0;
  for (let start = 0; start < items.length; start += columns) {
    const row = items.slice(start, start + columns);
    let x = 0;
    for (const item of row) {
      out.push({ ...item, x, y });
      x += item.width + gap;
    }
    y += Math.max(...row.map(item => item.height)) + gap;
  }
  return out;
}
