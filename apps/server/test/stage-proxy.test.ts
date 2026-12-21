import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer, get } from "node:http";
import type { IncomingMessage, RequestListener } from "node:http";
import { createConnection } from "node:net";
import type { AddressInfo, Socket } from "node:net";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { STAGE_PROBE } from "../src/stage/probe.ts";
import { StageProxyManager } from "../src/stage/proxy.ts";

const loopback = "127.0.0.1";
const networkTest = { timeout: 10_000 };

async function fixture(t: TestContext, onRequest?: RequestListener) {
  const proxy = new StageProxyManager();
  const upstream = createServer(onRequest);
  const sockets = new Set<Socket>();
  upstream.on("connection", socket => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await Promise.all([
      proxy.disposeAll(),
      new Promise<void>((resolve, reject) => upstream.close(error => error ? reject(error) : resolve())),
    ]);
  });

  upstream.listen(0, loopback);
  await once(upstream, "listening", { signal: t.signal });
  const address = upstream.address() as AddressInfo;
  return { proxy, upstream, upstreamUrl: `http://${loopback}:${address.port}` };
}

async function request(t: TestContext, target: string, path: string, headers: Record<string, string> = {}) {
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    get(new URL(path, target), {
      agent: false,
      headers: { "accept-encoding": "gzip, br", ...headers },
      signal: t.signal,
    }, resolve).once("error", reject);
  });
  const chunks: Buffer[] = [];
  for await (const chunk of response) chunks.push(chunk);
  return { status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks) };
}

async function connect(t: TestContext, endpoint: string) {
  const url = new URL(endpoint);
  assert.equal(url.hostname, loopback);
  const socket = createConnection({ host: loopback, port: Number(url.port) });
  t.after(() => { socket.destroy(); });
  await once(socket, "connect", { signal: t.signal });
  return socket;
}

async function assertPortClosed(t: TestContext, endpoint: string) {
  await assert.rejects(connect(t, endpoint), { code: "ECONNREFUSED" });
}

async function readBytes(t: TestContext, socket: Socket, length: number): Promise<Buffer> {
  for (;;) {
    const chunk = socket.read(length) as Buffer | null;
    if (chunk !== null) return chunk;
    assert.equal(socket.readableEnded, false, `Socket closed before reading ${length} bytes`);
    await once(socket, "readable", { signal: t.signal });
  }
}

test("Stage only starts proxies for explicit HTTP(S) loopback hosts", networkTest, async t => {
  const proxy = new StageProxyManager();
  t.after(() => proxy.disposeAll());
  for (const upstream of [
    "http://192.0.2.1:9",
    "http://localhost.example:9",
    "http://0.0.0.0:9",
    "http://127.0.0.2:9",
    "http://127.1:9",
    "http://2130706433:9",
    "http://0x7f000001:9",
    "http://0177.0.0.1:9",
    "http://[::ffff:127.0.0.1]:9",
    "http://user:test@127.0.0.1:9",
    "file:///127.0.0.1",
    "ws://localhost:9",
  ]) {
    await assert.rejects(async () => proxy.start("invalid", upstream), upstream);
  }
  const upstreams = ["http://127.0.0.1:9", "http://localhost:9", "https://[::1]:9"];
  const targets = await Promise.all(upstreams.map((url, index) => proxy.start(`valid-${index}`, url)));
  assert.equal(new Set(targets).size, upstreams.length);
  for (const target of targets) assert.match(target, /^http:\/\/127\.0\.0\.1:[1-9]\d*\/?$/);
});

test("cross-site iframe subresources require a loopback origin or referer", networkTest, async t => {
  const forwarded: string[] = [];
  const { proxy, upstreamUrl } = await fixture(t, (req, res) => {
    forwarded.push(req.url!);
    res.end(req.url);
  });
  const target = await proxy.start("preview", upstreamUrl);
  const referer = new URL("/preview", target).href;
  for (const [asset, mode] of [["/style.css", "no-cors"], ["/module.js", "cors"]]) {
    const metadata = { "sec-fetch-site": "cross-site", "sec-fetch-mode": mode };
    const local = await request(t, target, asset, { ...metadata, referer });
    assert.equal(local.status, 200);
    assert.equal(local.body.toString(), asset);
    assert.equal((await request(t, target, asset, { ...metadata, referer: "https://example.org/" })).status, 403);
    assert.equal((await request(t, target, asset, metadata)).status, 403);
  }
  assert.deepEqual(forwarded, ["/style.css", "/module.js"]);
});

test("HTTP proxy strips frame restrictions, clears cookie attributes and rewrites upstream redirects", networkTest, async t => {
  const observedRequests: Array<IncomingMessage["headers"]> = [];
  const { proxy, upstreamUrl } = await fixture(t, (req, res) => {
    observedRequests.push(req.headers);
    res.writeHead(302, {
      "content-security-policy": "default-src 'self'; FrAmE-AnCeStOrS 'none'; img-src data:",
      "x-frame-options": "DENY",
      "set-cookie": [
        "session=demo; Path=/; Secure; HttpOnly; Domain=localhost; SameSite=Lax",
        "secure=value; domain=127.0.0.1; Path=/ui; sEcUrE",
      ],
      location: req.url === "/external"
        ? "https://example.com/other"
        : `http://${loopback}:${req.socket.localPort}/next?tab=1#section`,
    });
    res.end();
  });
  const target = await proxy.start("headers", upstreamUrl);
  const internal = await request(t, target, "/redirect");
  const external = await request(t, target, "/external");
  assert.equal(internal.status, 302);
  assert.equal(internal.headers.location, new URL("/next?tab=1#section", target).href);
  assert.equal(external.status, 302);
  assert.equal(external.headers.location, "https://example.com/other");
  assert.equal(internal.headers["x-frame-options"], undefined);
  const csp = internal.headers["content-security-policy"];
  assert.ok(typeof csp === "string");
  assert.doesNotMatch(csp, /frame-ancestors/i);
  assert.match(csp, /(?:^|;)\s*default-src 'self'(?=\s|;|$)/);
  assert.match(csp, /(?:^|;)\s*img-src data:(?=\s|;|$)/);
  assert.deepEqual(internal.headers["set-cookie"], [
    "session=demo; Path=/; HttpOnly; SameSite=Lax",
    "secure=value; Path=/ui",
  ]);
  assert.deepEqual(observedRequests.map(headers => headers["accept-encoding"]), [undefined, undefined]);
});

test("HTTP proxy injects the bounded probe at the final body close or EOF and leaves binary bytes intact", networkTest, async t => {
  assert.ok(Buffer.byteLength(STAGE_PROBE, "utf8") > 0);
  assert.ok(Buffer.byteLength(STAGE_PROBE, "utf8") <= 4096);
  const pages = new Map([
    ["/closing-body", "<html><body>预览<!-- </body> -->内容</BoDy></html>"],
    ["/no-body-close", "<main>预览😀</main>"],
  ]);
  const binary = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0xff, 0x00, 0x80]);
  const { proxy, upstreamUrl } = await fixture(t, (req, res) => {
    const html = pages.get(req.url ?? "");
    const body = html === undefined ? binary : Buffer.from(html, "utf8");
    res.writeHead(200, {
      "content-type": html === undefined ? "image/png" : "text/html; charset=utf-8",
      "content-length": body.length,
      ...(html === undefined ? {} : {
        "content-security-policy": "default-src 'self'; script-src 'none'; frame-ancestors 'none'",
      }),
    });
    res.end(body);
  });
  const target = await proxy.start("content", upstreamUrl);
  const hash = createHash("sha256").update(STAGE_PROBE, "utf8").digest("base64");
  for (const [path, html] of pages) {
    const response = await request(t, target, path);
    assert.equal(response.status, 200);
    const output = response.body.toString("utf8");
    const close = html.toLowerCase().lastIndexOf("</body>");
    const insertion = close === -1 ? html.length : close;
    const suffix = html.slice(insertion);
    assert.equal(output.slice(0, insertion), html.slice(0, insertion));
    assert.ok(output.endsWith(suffix));
    const injected = output.slice(insertion, output.length - suffix.length).trim();
    assert.equal(/^<script\b[^>]*>([\s\S]*)<\/script>$/i.exec(injected)?.[1], STAGE_PROBE);
    assert.equal(response.headers["content-length"], String(Buffer.byteLength(output, "utf8")));
    assert.deepEqual(response.body, Buffer.from(output, "utf8"));
    const csp = response.headers["content-security-policy"];
    assert.ok(typeof csp === "string");
    const directives = csp.split(";").map(directive => directive.trim());
    assert.ok(directives.includes("script-src 'none'"));
    assert.equal(directives.find(directive => directive.startsWith("script-src-elem ")), `script-src-elem 'sha256-${hash}'`);
  }
  const image = await request(t, target, "/image.png");
  assert.equal(image.status, 200);
  assert.equal(image.headers["content-type"], "image/png");
  assert.equal(image.headers["content-length"], String(binary.length));
  assert.deepEqual(image.body, binary);
});

test("chunked HTML above the injection buffer limit passes through intact", networkTest, async t => {
  const prefix = Buffer.alloc(2 * 1024 * 1024, 0x61);
  prefix.write("<body>");
  const suffix = Buffer.from("预览</body>", "utf8");
  const original = Buffer.concat([prefix, suffix]);
  const { proxy, upstreamUrl } = await fixture(t, (_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.write(prefix);
    res.end(suffix);
  });
  const target = await proxy.start("large-html", upstreamUrl);
  const response = await request(t, target, "/oversize");
  assert.equal(response.status, 200);
  assert.equal(response.body.length, original.length);
  assert.ok(response.body.equals(original), "Oversize HTML bytes changed during streaming");
});

test("WebSocket proxy forwards the actual handshake and frames and stop closes both sockets", networkTest, async t => {
  const { proxy, upstream, upstreamUrl } = await fixture(t);
  const target = await proxy.start("socket", upstreamUrl);
  const client = await connect(t, target);

  const key = Buffer.from("stage-proxy-test", "ascii").toString("base64");
  const request = Buffer.from([
    "GET /hmr?version=1 HTTP/1.1",
    `Host: ${new URL(target).host}`,
    "Connection: Upgrade",
    "Upgrade: websocket",
    `Sec-WebSocket-Key: ${key}`,
    "Sec-WebSocket-Version: 13",
    "", "",
  ].join("\r\n"));
  // FIN text frames of one byte. Client payloads are masked as required by WebSocket.
  const firstClientFrame = Buffer.from([0x81, 0x81, 1, 2, 3, 4, 0x41 ^ 1]);
  const nextClientFrame = Buffer.from([0x81, 0x81, 4, 3, 2, 1, 0x42 ^ 4]);
  const firstServerFrame = Buffer.from([0x81, 1, 0x61]);
  const nextServerFrame = Buffer.from([0x81, 1, 0x62]);

  const upgraded = once(upstream, "upgrade", { signal: t.signal });
  client.write(Buffer.concat([request, firstClientFrame]));
  const [upstreamRequest, peer, head] = await upgraded as [IncomingMessage, Socket, Buffer];
  assert.equal(upstreamRequest.url, "/hmr?version=1");
  assert.equal(upstreamRequest.headers.upgrade, "websocket");
  assert.equal(upstreamRequest.headers["sec-websocket-key"], key);
  assert.equal(upstreamRequest.headers["sec-websocket-version"], "13");
  if (head.length) peer.unshift(head);

  const accept = createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
  const handshake = Buffer.from([
    "HTTP/1.1 101 Switching Protocols",
    "Connection: Upgrade",
    "Upgrade: websocket",
    `Sec-WebSocket-Accept: ${accept}`,
    "", "",
  ].join("\r\n"));
  peer.write(Buffer.concat([handshake, firstServerFrame]));
  assert.deepEqual(await readBytes(t, client, handshake.length), handshake);
  assert.deepEqual(await readBytes(t, client, firstServerFrame.length), firstServerFrame);
  assert.deepEqual(await readBytes(t, peer, firstClientFrame.length), firstClientFrame);

  client.write(nextClientFrame);
  assert.deepEqual(await readBytes(t, peer, nextClientFrame.length), nextClientFrame);
  peer.write(nextServerFrame);
  assert.deepEqual(await readBytes(t, client, nextServerFrame.length), nextServerFrame);

  // Node leaves the write side of upgraded HTTP sockets open after the peer's FIN.
  peer.once("end", () => peer.end());
  client.resume();
  peer.resume();
  await Promise.all([
    once(client, "close", { signal: t.signal }),
    once(peer, "close", { signal: t.signal }),
    proxy.stop("socket"),
  ]);
  await assertPortClosed(t, target);
});

test("disposeAll closes pending HTTP traffic and every target listener", networkTest, async t => {
  const { proxy, upstream, upstreamUrl } = await fixture(t);
  const active = await proxy.start("active", upstreamUrl);
  const idle = await proxy.start("idle", upstreamUrl);
  const client = await connect(t, active);
  const received = once(upstream, "request", { signal: t.signal });
  client.write(`GET /pending HTTP/1.1\r\nHost: ${new URL(active).host}\r\n\r\n`);
  const [pending] = await received as [IncomingMessage];
  assert.equal(pending.url, "/pending");

  client.resume();
  await Promise.all([
    once(client, "close", { signal: t.signal }),
    once(pending.socket, "close", { signal: t.signal }),
    proxy.disposeAll(),
  ]);
  await Promise.all([assertPortClosed(t, active), assertPortClosed(t, idle)]);
});
