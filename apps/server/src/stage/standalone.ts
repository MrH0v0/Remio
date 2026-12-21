import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { once } from "node:events";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { within } from "./fs-utils.ts";
import { createStageHttpHandler } from "./http-handler.ts";
import { createStageRuntime } from "./runtime.ts";
import { safeName } from "./session-store.ts";

export interface StandaloneStageOptions {
  port?: number;
  dataDir?: string;
  staticDir?: string;
}

const host = "127.0.0.1";
const defaultStaticDir = fileURLToPath(new URL("../../../web/dist/", import.meta.url));
const contentTypes: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json",
  ".map": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".wasm": "application/wasm",
};
const missingStage = `<!doctype html>
<html lang="en"><meta charset="utf-8"><title>Remio Stage</title>
<main><h1>Remio Stage UI is not built</h1>
<p>Run <code>npm run build:web</code> from the Remio repository, then reload this page.</p>
<p>To serve an existing build, start the server with <code>--static-dir</code> pointing to the directory containing <code>stage.html</code>.</p></main></html>`;

function staticParts(pathname: string) {
  if (!pathname.startsWith("/") || pathname.startsWith("//")) throw new Error("Invalid path");
  return pathname.split("/").filter(Boolean).map(part => {
    const name = safeName(decodeURIComponent(part));
    // Win32 also recognizes console devices and spaces before a device name's extension.
    const stem = name.split(".", 1)[0].trimEnd();
    if (/^(?:con(?:in\$|out\$)?|prn|aux|nul|clock\$|com[1-9\u00b9\u00b2\u00b3]|lpt[1-9\u00b9\u00b2\u00b3])$/i.test(stem)) {
      throw new Error("Invalid path");
    }
    return name;
  });
}

function textResponse(res: ServerResponse, status: number, message: string) {
  res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8" });
  res.end(message);
}

async function serveStage(req: IncomingMessage, res: ServerResponse, staticDir: string, pathname: string) {
  if (req.method !== "GET" && req.method !== "HEAD") return textResponse(res, 404, "Not found");
  if (!/^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(req.headers.host ?? "")) {
    return textResponse(res, 403, "Local request required");
  }

  let parts: string[];
  try { parts = staticParts(pathname); }
  catch { return textResponse(res, 400, "Invalid path"); }
  if (parts[0] === "api") return textResponse(res, 404, "Not found");
  const entry = parts.length === 0 || parts[0] === "stage";

  let actual: string;
  let size: number;
  try {
    const root = await realpath(staticDir);
    actual = await realpath(path.join(root, ...(entry ? ["stage.html"] : parts)));
    if (!within(root, actual)) return textResponse(res, 404, "Not found");
    const info = await stat(actual);
    if (!info.isFile()) return textResponse(res, 404, "Not found");
    size = info.size;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (entry && (code === "ENOENT" || code === "ENOTDIR")) {
      res.writeHead(200, { "Content-Type": contentTypes[".html"], "Cache-Control": "no-store" });
      return res.end(req.method === "HEAD" ? undefined : missingStage);
    }
    return textResponse(res, 404, "Not found");
  }

  const headers = {
    "Content-Type": contentTypes[entry ? ".html" : path.extname(actual).toLowerCase()] ?? "application/octet-stream",
    "Content-Length": size,
    "X-Content-Type-Options": "nosniff",
  };
  if (req.method === "HEAD") {
    res.writeHead(200, headers);
    return res.end();
  }
  if (res.destroyed) return;
  const stream = createReadStream(actual);
  res.once("close", () => stream.destroy());
  stream.once("error", () => {
    if (res.destroyed) return;
    if (res.headersSent) res.destroy();
    else textResponse(res, 404, "Not found");
  });
  stream.once("open", () => {
    if (res.destroyed) return;
    res.writeHead(200, headers);
    stream.pipe(res);
  });
}

export async function startStandaloneStageServer(options: StandaloneStageOptions = {}) {
  const staticDir = path.resolve(options.staticDir ?? defaultStaticDir);
  const runtime = createStageRuntime({
    // Each self-booted client owns its store. A slow Remio host may still be writing its own data directory.
    dataDir: options.dataDir ?? path.join(tmpdir(), "remio-stage-" + randomUUID()),
    capabilities: { host: "standalone", canReviseThread: false, canLockConstitution: false, canManageWorktree: false },
  });
  const handleStage = createStageHttpHandler(runtime);
  const server = createServer((req, res) => {
    const pathname = (req.url ?? "/").split("?", 1)[0];
    if (pathname === "/api/stage" || pathname.startsWith("/api/stage/")) return void handleStage(req, res);
    void serveStage(req, res, staticDir, pathname);
  });

  try {
    server.listen(options.port ?? 0, host);
    await once(server, "listening");
  } catch (error) {
    await runtime.dispose();
    throw error;
  }

  const { port } = server.address() as AddressInfo;
  const url = `http://${host}:${port}`;
  let closing: Promise<void> | undefined;
  function close(): Promise<void> {
    if (closing) return closing;
    const disposing = runtime.dispose();
    const httpClosed = new Promise<void>((resolve, reject) => {
      server.close(error => {
        if (error && (error as NodeJS.ErrnoException).code !== "ERR_SERVER_NOT_RUNNING") reject(error);
        else resolve();
      });
      server.closeAllConnections();
    });
    closing = Promise.all([disposing, httpClosed]).then(() => undefined);
    return closing;
  }

  return { server, url, stageUrl: `${url}/stage`, runtime, close };
}
