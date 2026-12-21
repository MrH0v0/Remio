import { randomUUID } from "node:crypto";
import { createReadStream, mkdirSync, rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { capturePinCrop, captureStagePage, resolveStageRoute } from "./cdp-audit.ts";
import { validateUpstreamUrl } from "./proxy.ts";
import type { StageRuntime } from "./runtime.ts";
import { MAX_REFERENCE_BYTES, StageError } from "./session-store.ts";
import type { StagePane, StageSession, VisualPinComment } from "./types.ts";

type Fields = Record<string, unknown>;
const defaultViewport = { width: 1280, height: 720 };

function object(value: unknown): Fields {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new StageError(400, "Expected an object");
  return value as Fields;
}

function string(value: unknown, field: string) {
  if (typeof value !== "string") throw new StageError(400, "Invalid " + field);
  return value;
}

function number(value: unknown, field: string, min = -Infinity) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min) throw new StageError(400, "Invalid " + field);
  return value;
}

function boolean(value: unknown, field: string) {
  if (typeof value !== "boolean") throw new StageError(400, "Invalid " + field);
  return value;
}

function oneOf<T extends string>(value: unknown, values: readonly T[]): T {
  if (!values.includes(value as T)) throw new StageError(400, "Expected " + values.join(", "));
  return value as T;
}

function sessionFields(body: Fields, current?: StageSession) {
  const sync = body.syncMode === undefined ? {} : object(body.syncMode);
  const syncMode = { ...current?.syncMode, ...sync };
  for (const key of ["syncNavigation", "syncInteraction"] as const) {
    if (key in syncMode && typeof syncMode[key] !== "boolean") throw new StageError(400, "Invalid " + key);
  }
  return {
    title: string(body.title ?? current?.title ?? "Stage", "title"),
    threadId: body.threadId === undefined ? current?.threadId : string(body.threadId, "threadId"),
    layoutMode: oneOf(body.layoutMode ?? current?.layoutMode ?? "canvas", ["canvas", "row", "grid", "column"] as const),
    syncMode: { syncNavigation: syncMode.syncNavigation ?? false, syncInteraction: syncMode.syncInteraction ?? false },
  };
}

function paneFields(session: StageSession, body: Fields, current?: StagePane): StagePane {
  const view = body.viewport === undefined ? {} : object(body.viewport);
  const mobile = view.mobile ?? current?.viewport.mobile;
  const scale = view.deviceScaleFactor ?? current?.viewport.deviceScaleFactor;
  const route = body.route === undefined ? current?.route : string(body.route, "route");
  const isGoldenBaseline = body.isGoldenBaseline === undefined ? current?.isGoldenBaseline : boolean(body.isGoldenBaseline, "isGoldenBaseline");
  const targetId = string(body.targetId ?? current?.targetId, "targetId");
  if (mobile !== undefined && typeof mobile !== "boolean") throw new StageError(400, "Invalid mobile");
  resolveStageRoute(find(session.targets, targetId).upstreamUrl, route);
  return {
    id: current?.id ?? randomUUID(), targetId,
    ...(route === undefined ? {} : { route }),
    ...(isGoldenBaseline === undefined ? {} : { isGoldenBaseline }),
    title: string(body.title ?? current?.title ?? "Pane", "title"),
    viewport: {
      width: number(view.width ?? current?.viewport.width ?? defaultViewport.width, "width", 1),
      height: number(view.height ?? current?.viewport.height ?? defaultViewport.height, "height", 1),
      ...(mobile === undefined ? {} : { mobile }),
      ...(scale === undefined ? {} : { deviceScaleFactor: number(scale, "deviceScaleFactor", Number.EPSILON) }),
    },
    x: number(body.x ?? current?.x ?? 0, "x"), y: number(body.y ?? current?.y ?? 0, "y"),
    colorScheme: oneOf(body.colorScheme ?? current?.colorScheme ?? "system", ["system", "dark", "light"] as const),
    visionFilter: oneOf(body.visionFilter ?? current?.visionFilter ?? "none",
      ["none", "grayscale", "protanopia", "deuteranopia", "tritanopia", "achromatopsia"] as const),
  };
}

function samePinLocation(a: Pick<VisualPinComment, "paneId" | "bbox">, b: VisualPinComment) {
  return a.paneId === b.paneId && a.bbox.x === b.bbox.x && a.bbox.y === b.bbox.y &&
    a.bbox.width === b.bbox.width && a.bbox.height === b.bbox.height;
}

function pinFields(body: Fields, current?: VisualPinComment): VisualPinComment {
  const box = object(body.bbox ?? current?.bbox);
  const styles = object(body.computedStyles ?? current?.computedStyles ?? {});
  const computedStyles = Object.fromEntries(Object.entries(styles).map(([key, value]) => [key, string(value, key)]));
  const paneId = string(body.paneId ?? current?.paneId, "paneId");
  const bbox = { x: number(box.x, "x"), y: number(box.y, "y"), width: number(box.width, "width", 0), height: number(box.height, "height", 0) };
  return {
    id: current?.id ?? randomUUID(), paneId, bbox,
    cssSelector: string(body.cssSelector ?? current?.cssSelector ?? "", "cssSelector"),
    elementText: string(body.elementText ?? current?.elementText ?? "", "elementText"), computedStyles,
    sourceHint: body.sourceHint == null ? current?.sourceHint : string(body.sourceHint, "sourceHint"),
    comment: string(body.comment ?? current?.comment ?? "", "comment"),
    status: oneOf(body.status === undefined ? current?.status ?? "open" : body.status, ["open", "resolved"] as const),
    cropArtifact: current && samePinLocation({ paneId, bbox }, current) ? current.cropArtifact : undefined,
  };
}

async function read(req: IncomingMessage, limit: number) {
  let size = 0;
  const chunks: Buffer[] = [];
  if (Number(req.headers["content-length"]) > limit) throw new StageError(413, "Request body too large");
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) throw new StageError(413, "Request body too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

async function readObject(req: IncomingMessage, limit = 256 * 1024) {
  const data = await read(req, limit);
  try {
    return object(data.length ? JSON.parse(data.toString("utf8")) : {});
  } catch {
    throw new StageError(400, "Expected a JSON object");
  }
}

function json(res: ServerResponse, code: number, value: unknown) {
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(value));
}

function streamFile(res: ServerResponse, file: string, contentType: string) {
  const stream = createReadStream(file);
  res.once("close", () => stream.destroy());
  stream.once("error", () => {
    if (!res.headersSent) json(res, 404, { error: "File unavailable" });
    else res.destroy();
  });
  stream.once("open", () => {
    res.writeHead(200, { "Content-Type": contentType, "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "sandbox; default-src 'none'", "Cache-Control": "no-store" });
    stream.pipe(res);
  });
}

function events(runtime: StageRuntime, res: ServerResponse) {
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", "X-Accel-Buffering": "no" });
  function write(frame: string) {
    // Notifications contain only IDs. Disconnect a slow consumer before its TCP queue exceeds 64 KiB.
    if (res.destroyed || res.writableEnded) return;
    if (res.writableLength + Buffer.byteLength(frame) > 64 * 1024) return res.destroy();
    try { res.write(frame); } catch { res.destroy(); }
  }
  const unsubscribe = runtime.store.subscribe(event => write("event: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n"));
  const heartbeat = setInterval(() => write(": heartbeat\n\n"), 15_000).unref();
  const shutdown = () => res.end();
  runtime.signal.addEventListener("abort", shutdown, { once: true });
  res.once("error", () => res.destroy());
  res.once("close", () => {
    clearInterval(heartbeat);
    unsubscribe();
    runtime.signal.removeEventListener("abort", shutdown);
  });
  write(": connected\n\n");
}

function find<T extends { id: string }>(list: T[], id: string) {
  const item = list.find(item => item.id === id);
  if (!item) throw new StageError(404, "Item not found");
  return item;
}

function decode(value: string) {
  try { return decodeURIComponent(value); } catch { throw new StageError(400, "Invalid URL encoding"); }
}

function enforceSingleGolden(panes: StagePane[], keepId?: string) {
  let winner = keepId;
  if (!winner) {
    for (let i = panes.length - 1; i >= 0; i--) {
      if (panes[i].isGoldenBaseline === true) {
        winner = panes[i].id;
        break;
      }
    }
  }
  if (!winner) return;
  for (const pane of panes) {
    if (pane.id !== winner && pane.isGoldenBaseline) delete pane.isGoldenBaseline;
  }
}

function replacePanes(session: StageSession, body: Fields) {
  if (!Array.isArray(body.panes) || body.panes.length > 64) throw new StageError(400, "Expected up to 64 panes");
  const ids = new Set<string>();
  const autoPlace: StagePane[] = [];
  let nextX = 0;
  const panes = body.panes.map(input => {
    const fields = object(input);
    const current = fields.id === undefined ? undefined : find(session.panes, string(fields.id, "id"));
    const pane = paneFields(session, fields, current);
    if (ids.has(pane.id)) throw new StageError(400, "Duplicate pane id");
    ids.add(pane.id);
    if (!current && fields.x === undefined) autoPlace.push(pane);
    else nextX = Math.max(nextX, pane.x + pane.viewport.width + 64);
    return pane;
  });
  for (const pane of autoPlace) {
    pane.x = nextX;
    nextX += pane.viewport.width + 64;
  }
  enforceSingleGolden(panes);
  if (body.syncNavigation !== undefined) session.syncMode.syncNavigation = boolean(body.syncNavigation, "syncNavigation");
  session.panes = panes;
  session.pins = session.pins.filter(pin => ids.has(pin.paneId));
}

function captureOptions(session: StageSession, body: Fields) {
  const route = body.route === undefined ? undefined : string(body.route, "route");
  const targetId = body.targetId === undefined ? undefined : string(body.targetId, "targetId");
  let pane: StagePane | undefined;
  if (body.paneId !== undefined) pane = find(session.panes, string(body.paneId, "paneId"));
  else {
    const targets = new Map(session.targets.map(target => [target.id, target]));
    for (const row of session.panes) {
      if (targetId !== undefined && row.targetId !== targetId) continue;
      const target = targets.get(row.targetId);
      if (!target) continue;
      try {
        const requested = resolveStageRoute(target.upstreamUrl, route);
        pane ??= row;
        if (requested === resolveStageRoute(target.upstreamUrl, row.route)) {
          pane = row;
          break;
        }
      } catch {
        // Keep looking for a pane on a matching upstream.
      }
    }
  }
  if (pane && targetId !== undefined && pane.targetId !== targetId) throw new StageError(400, "paneId does not belong to targetId");
  const selected = pane?.targetId ?? targetId;
  const target = selected !== undefined ? find(session.targets, selected) : session.targets.find(candidate => {
    try { resolveStageRoute(candidate.upstreamUrl, route); return true; }
    catch { return false; }
  });
  if (!target) throw new StageError(400, "Route must match an attached target's upstream origin");
  return {
    url: resolveStageRoute(target.upstreamUrl, route ?? pane?.route),
    viewport: pane?.viewport ?? defaultViewport, colorScheme: pane?.colorScheme,
  };
}

function withPinStatus(pin: VisualPinComment): VisualPinComment {
  return { ...pin, status: pin.status ?? "open" };
}

function queryInteger(value: string, field: string, min: number, max = Number.MAX_SAFE_INTEGER) {
  const parsed = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new StageError(400, "Invalid " + field);
  }
  return parsed;
}

function pinList(items: VisualPinComment[], artifactDir: string, query: URLSearchParams) {
  if (!query.has("status") && !query.has("limit") && !query.has("offset")) return { pins: items.map(withPinStatus), artifactDir };
  const status = oneOf(query.get("status") ?? "all", ["open", "resolved", "all"] as const);
  const offset = queryInteger(query.get("offset") ?? "0", "offset", 0);
  const limit = queryInteger(query.get("limit") ?? "8", "limit", 1, 16);
  const pins: VisualPinComment[] = [];
  let totalCount = 0;
  for (const pin of items) {
    if (status !== "all" && (pin.status ?? "open") !== status) continue;
    if (totalCount >= offset && pins.length < limit) pins.push(withPinStatus(pin));
    totalCount++;
  }
  const next = offset + pins.length;
  return { pins, artifactDir, totalCount, nextOffset: next < totalCount ? next : null };
}

export function createStageHttpHandler(runtime: StageRuntime) {
  const store = runtime.store;

  async function audit(sessionId: string, input: Fields) {
    store.get(sessionId);
    if (!runtime.auditRunner) throw new StageError(501, "Stage audit runner is not installed");
    const session = await runtime.getSession(sessionId);
    const routes = input.routes === undefined ? {} : object(input.routes);
    const targets = new Map(session.targets.map(target => [target.id, target]));
    for (const pane of session.panes) {
      if (Object.hasOwn(routes, pane.id)) pane.route = string(routes[pane.id], "route");
      const target = targets.get(pane.targetId);
      if (!target) throw new StageError(400, "Missing pane target");
      resolveStageRoute(target.upstreamUrl, pane.route);
    }
    const golden = session.panes.find(pane => pane.isGoldenBaseline === true);
    const baselinePaneId = input.baselinePaneId ?? input.goldenPaneId ?? golden?.id;
    if (baselinePaneId !== undefined) input = { ...input, baselinePaneId };
    const artifactDir = store.artifactDir(sessionId);
    mkdirSync(artifactDir, { recursive: true });
    return { report: await runtime.auditRunner({ session, artifactDir, input }), artifactDir };
  }

  return async function stageHandler(req: IncomingMessage, res: ServerResponse) {
    try {
      const local = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i;
      const origin = req.headers.origin;
      if (!local.test(req.headers.host ?? "") || (origin && !/^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(origin)) ||
          (!origin && req.headers["sec-fetch-site"] === "cross-site")) throw new StageError(403, "Local request required");
      if (runtime.signal.aborted) throw new StageError(503, "Stage runtime closed");
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const [api, stage, collection, sessionId, resource, id, action, ...extra] = url.pathname.slice(1).split("/").map(decode);
      const method = req.method;
      const missing = () => new StageError(404, "Stage route not found");
      if (api !== "api" || stage !== "stage" || extra.length) throw missing();
      if (action !== undefined && !(resource === "pins" && id && action === "crop" && method === "POST")) throw missing();
      if (method === "GET" && sessionId === undefined) {
        if (collection === "capabilities") return json(res, 200, runtime.capabilities);
        if (collection === "events") return events(runtime, res);
        if (collection === "sessions") return json(res, 200, { sessions: runtime.listSessions() });
      }
      if (collection !== "sessions") throw missing();
      if (!sessionId) {
        if (method === "POST" && resource === undefined) return json(res, 201, { session: store.create(sessionFields(await readObject(req))) });
        throw missing();
      }
      if (resource === undefined) {
        if (method === "GET") return json(res, 200, { session: await runtime.getSession(sessionId) });
        if (method === "PATCH") {
          const body = await readObject(req);
          store.update(sessionId, "session.updated", sessionId, draft => Object.assign(draft, sessionFields(body, draft)));
          return json(res, 200, { session: await runtime.getSession(sessionId) });
        }
        if (method === "DELETE") {
          await runtime.deleteSession(sessionId);
          return json(res, 200, { deleted: true });
        }
        throw missing();
      }
      if (resource === "targets") {
        if (method === "POST" && !id) {
          const body = await readObject(req);
          const upstreamUrl = string(body.upstreamUrl, "upstreamUrl");
          try { validateUpstreamUrl(upstreamUrl); } catch { throw new StageError(400, "Expected an HTTP(S) loopback upstream URL"); }
          const target = await runtime.addTarget(sessionId, upstreamUrl, string(body.title ?? "", "title"));
          return json(res, 201, { target });
        }
        if (method === "DELETE") {
          await runtime.removeTarget(sessionId, id ?? string((await readObject(req)).targetId, "targetId"));
          return json(res, 200, { deleted: true });
        }
      }
      if (resource === "panes" || resource === "pins") {
        if (action === "crop") {
          const session = store.get(sessionId);
          const pin = find(session.pins, id);
          const options = captureOptions(session, { paneId: pin.paneId });
          const artifactDir = store.artifactDir(sessionId);
          const artifact = "pin-" + randomUUID() + ".png";
          const outputPath = path.join(artifactDir, artifact);
          await capturePinCrop({ ...options, bbox: pin.bbox, outputPath });
          let updated: StageSession;
          try {
            updated = store.update(sessionId, "pin.updated", pin.id, draft => {
              const current = find(draft.pins, pin.id);
              if (!samePinLocation(current, pin) || !isDeepStrictEqual(captureOptions(draft, { paneId: current.paneId }), options)) {
                throw new StageError(409, "Pin location changed during capture");
              }
              current.cropArtifact = artifact;
            });
          } catch (error) {
            rmSync(outputPath, { force: true });
            throw error;
          }
          return json(res, 200, { pin: withPinStatus(find(updated.pins, pin.id)), artifactDir, artifact });
        }
        if (resource === "panes" && method === "PUT" && id === undefined) {
          const body = await readObject(req);
          const { panes, syncMode } = store.update(sessionId, "session.updated", sessionId, draft => replacePanes(draft, body));
          return json(res, 200, { panes, syncMode });
        }
        if (method === "GET") {
          const session = store.get(sessionId);
          if (resource === "panes") return json(res, 200, id ? { pane: find(session.panes, id) } : { panes: session.panes });
          return json(res, 200, id ? { pin: withPinStatus(find(session.pins, id)) } :
            pinList(session.pins, store.artifactDir(sessionId), url.searchParams));
        }
        if ((!id && method === "POST") || (id && method === "PATCH")) {
          const body = await readObject(req);
          const current = store.get(sessionId);
          if (resource === "panes") {
            const pane = paneFields(current, body, id ? find(current.panes, id) : undefined);
            store.update(sessionId, id ? "pane.updated" : "pane.created", pane.id, draft => {
              if (id) Object.assign(find(draft.panes, id), pane);
              else draft.panes.push(pane);
              if (pane.isGoldenBaseline === true) enforceSingleGolden(draft.panes, pane.id);
            });
            return json(res, id ? 200 : 201, { pane });
          }
          const pin = pinFields(body, id ? find(current.pins, id) : undefined);
          find(current.panes, pin.paneId);
          store.update(sessionId, id ? "pin.updated" : "pin.created", pin.id, draft => {
            if (id) Object.assign(find(draft.pins, id), pin);
            else draft.pins.push(pin);
          });
          return json(res, id ? 200 : 201, { pin });
        }
        if (method === "DELETE" && id) {
          store.update(sessionId, resource === "pins" ? "pin.deleted" : "pane.deleted", id, draft => {
            if (resource === "panes") {
              find(draft.panes, id);
              draft.panes = draft.panes.filter(pane => pane.id !== id);
              draft.pins = draft.pins.filter(pin => pin.paneId !== id);
            } else {
              find(draft.pins, id);
              draft.pins = draft.pins.filter(pin => pin.id !== id);
            }
          });
          return json(res, 200, { deleted: true });
        }
      }
      if (resource === "references") {
        if (method === "POST" && !id) {
          let filename: string, data: Buffer;
          if (req.headers["content-type"]?.split(";")[0] === "application/json") {
            const body = await readObject(req, 4 * Math.ceil(MAX_REFERENCE_BYTES / 3) + 2048);
            filename = string(body.filename, "filename");
            const encoded = string(body.dataBase64, "dataBase64");
            data = Buffer.from(encoded, "base64");
            if (data.toString("base64") !== encoded) throw new StageError(400, "Invalid base64 image");
          } else {
            filename = string(url.searchParams.get("filename"), "filename");
            data = await read(req, MAX_REFERENCE_BYTES);
          }
          return json(res, 201, { reference: store.addReference(sessionId, filename, data) });
        }
        if (id && method === "GET") {
          const { ref, file } = store.referenceFile(sessionId, id);
          return streamFile(res, file, ref.contentType);
        }
        if (id && method === "DELETE") {
          store.removeReference(sessionId, id);
          return json(res, 200, { deleted: true });
        }
      }
      if (resource === "audit" && method === "POST" && !id) {
        return json(res, 200, await audit(sessionId, await readObject(req)));
      }
      if (resource === "capture" && method === "POST" && id === undefined) {
        const body = await readObject(req);
        if (body.paneId === undefined && body.route === undefined) {
          const { artifactDir } = await audit(sessionId, {});
          const artifact = "contact-sheet.png";
          store.artifactFile(sessionId, artifact);
          return json(res, 200, { artifactDir, artifact });
        }
        const options = captureOptions(store.get(sessionId), body);
        const artifactDir = store.artifactDir(sessionId);
        const artifact = "capture-" + randomUUID() + ".png";
        await captureStagePage({ ...options, outputPath: path.join(artifactDir, artifact) });
        return json(res, 200, { artifactDir, artifact });
      }
      if (resource === "artifacts" && method === "GET" && id) {
        const file = store.artifactFile(sessionId, id);
        const mime: Record<string, string> = { ".png": "image/png", ".webp": "image/webp", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".json": "application/json" };
        return streamFile(res, file, mime[path.extname(file).toLowerCase()] ?? "application/octet-stream");
      }
      throw missing();
    } catch (error) {
      if (res.headersSent || res.destroyed) { res.destroy(); return; }
      const status = error instanceof StageError ? error.status : 500;
      if (status === 413) res.setHeader("Connection", "close");
      json(res, status, { error: error instanceof StageError ? error.message : "Stage request failed" });
    }
  };
}
