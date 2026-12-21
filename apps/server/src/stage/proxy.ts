import { createHash } from 'node:crypto';
import { createServer, request as requestHttp } from 'node:http';
import type { IncomingMessage, OutgoingHttpHeaders, Server, ServerResponse } from 'node:http';
import { request as requestHttps } from 'node:https';
import { connect as connectTcp } from 'node:net';
import type { LookupFunction, Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { connect as connectTls } from 'node:tls';
import { STAGE_PROBE } from './probe.ts';

const loopbackAuthority = 'https?://(?:127\\.0\\.0\\.1|localhost|\\[::1\\])(?::[0-9]+)?';
const loopbackUrl = new RegExp(`^${loopbackAuthority}(?=[/?#]|$)`, 'i');
const loopbackOrigin = new RegExp(`^${loopbackAuthority}$`, 'i');
const invalidUrlCharacters = /[\\\s\u0000-\u001f\u007f]/u;
const maxHtmlBytes = 2 * 1024 * 1024;
const probeTag = Buffer.from(`<script>${STAGE_PROBE}</script>`);
const probeHash = `'sha256-${createHash('sha256').update(STAGE_PROBE).digest('base64')}'`;
const hopHeaders = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade',
]);

export function validateUpstreamUrl(value: string): URL {
  if (!loopbackUrl.test(value) || invalidUrlCharacters.test(value)) {
    throw new Error('Stage upstream must be an HTTP or HTTPS URL on 127.0.0.1, localhost, or [::1].');
  }
  return new URL(value);
}

// Resolve localhost without consulting hosts files or DNS. Either loopback
// family can be used by the development server.
const lookupLocalhost: LookupFunction = (_hostname, options, callback) => {
  const addresses = [{ address: '127.0.0.1', family: 4 }, { address: '::1', family: 6 }];
  if (options.all) callback(null, addresses);
  else if (options.family === 6) callback(null, '::1', 6);
  else callback(null, '127.0.0.1', 4);
};

function upstreamSocketOptions(upstream: URL) {
  return {
    host: upstream.hostname === '[::1]' ? '::1' : upstream.hostname,
    port: Number(upstream.port || (upstream.protocol === 'https:' ? '443' : '80')),
    lookup: lookupLocalhost,
    autoSelectFamily: true,
  };
}

function copyHeaders(source: IncomingMessage): OutgoingHttpHeaders {
  const hop = source.headers.connection?.toLowerCase().split(',').map((token) => token.trim()) ?? [];
  return Object.fromEntries(Object.entries(source.headers).filter(([name]) => (
    !hopHeaders.has(name) && !hop.includes(name)
  )));
}

function requestHeaders(source: IncomingMessage, upstream: URL, proxyOrigin: string): OutgoingHttpHeaders {
  const headers = copyHeaders(source);
  delete headers['accept-encoding'];
  headers.host = upstream.host;
  if (headers.origin === proxyOrigin) headers.origin = upstream.origin;
  return headers;
}

function requestAllowed(request: IncomingMessage, proxyOrigin: string): boolean {
  const { host, origin, referer, 'sec-fetch-site': fetchSite } = request.headers;
  if (host !== proxyOrigin.slice('http://'.length) || request.headersDistinct.host?.length !== 1) return false;
  if (origin !== undefined && (!loopbackOrigin.test(origin) || !URL.canParse(origin))) return false;
  if (referer !== undefined && (!loopbackUrl.test(referer) || invalidUrlCharacters.test(referer) || !URL.canParse(referer))) {
    return false;
  }
  return fetchSite?.toLowerCase() !== 'cross-site' || origin !== undefined || referer !== undefined;
}

function requestPath(request: IncomingMessage): string | undefined {
  const path = request.url;
  if (path?.startsWith('/') && !path.startsWith('//') && !/[\\#]/.test(path)) return path;
}

function rewriteCsp(value: string, inject: boolean): string {
  return value.split(',').map((policy) => {
    const directives = policy.split(';').map((directive) => directive.trim()).filter((directive) => (
      directive && !/^frame-ancestors(?:\s|$)/i.test(directive)
    ));
    if (inject) {
      const elementSource = directives.findIndex((directive) => /^script-src-elem(?:\s|$)/i.test(directive));
      const effective = directives[elementSource]
        ?? directives.find((directive) => /^script-src(?:\s|$)/i.test(directive))
        ?? directives.find((directive) => /^default-src(?:\s|$)/i.test(directive));
      if (effective !== undefined) {
        const sources = effective.split(/\s+/).slice(1).filter((source) => source.toLowerCase() !== "'none'");
        const unrestrictedInline = sources.some((source) => /^'unsafe-inline'$/i.test(source)) && !sources.some((source) => (
          /^'(?:nonce-|sha(?:256|384|512)-|strict-dynamic')/i.test(source)
        ));
        if (!unrestrictedInline) {
          const directive = ['script-src-elem', ...sources, probeHash].join(' ');
          if (elementSource >= 0) directives[elementSource] = directive;
          else directives.push(directive);
        }
      }
    }
    return directives.join('; ');
  }).filter(Boolean).join(', ');
}

function responseHeaders(
  source: IncomingMessage, upstream: URL, proxyOrigin: string, path: string, injected: boolean,
): OutgoingHttpHeaders {
  const headers = copyHeaders(source);
  delete headers['x-frame-options'];
  for (const name of ['content-security-policy', 'content-security-policy-report-only']) {
    if (headers[name] === undefined) continue;
    const policies = source.headersDistinct[name]!.map((value) => rewriteCsp(value, injected)).filter(Boolean);
    if (policies.length) headers[name] = policies;
    else delete headers[name];
  }
  if (Array.isArray(headers['set-cookie'])) {
    headers['set-cookie'] = headers['set-cookie'].map((cookie) => {
      const [pair, ...attributes] = cookie.split(';');
      return [pair, ...attributes.filter((attr) => !/^\s*(?:secure|domain)(?:\s*=|\s*$)/i.test(attr))].join(';');
    });
  }
  const status = source.statusCode ?? 502;
  if (status >= 300 && status < 400 && typeof headers.location === 'string') {
    try {
      const location = new URL(headers.location, `${upstream.origin}${path}`);
      if (location.origin === upstream.origin) {
        headers.location = `${proxyOrigin}${location.pathname}${location.search}${location.hash}`;
      }
    } catch {
      // Leave an invalid upstream redirect untouched.
    }
  }
  return headers;
}

async function relayResponse(
  source: IncomingMessage, response: ServerResponse, method: string | undefined,
  upstream: URL, proxyOrigin: string, path: string,
): Promise<void> {
  const status = source.statusCode ?? 502;
  const { 'content-type': mime, 'content-encoding': encoding, 'content-length': length } = source.headers;
  const canInject = method !== 'HEAD' && ![204, 205, 206, 304].includes(status)
    && /^text\/html(?:\s*;|\s*$)/i.test(mime ?? '')
    && (encoding === undefined || encoding.toLowerCase() === 'identity')
    && (length === undefined || Number(length) <= maxHtmlBytes);

  const chunks: Buffer[] = [];
  let size = 0;
  if (canInject) {
    let overflow: Buffer | undefined;
    for await (const chunk of source.iterator({ destroyOnReturn: false })) {
      if (size + chunk.length > maxHtmlBytes) {
        overflow = chunk;
        break;
      }
      chunks.push(chunk);
      size += chunk.length;
    }
    if (response.destroyed) return;
    if (!overflow) {
      const body = Buffer.concat(chunks, size);
      let position = size;
      for (const match of body.toString('latin1').matchAll(/<\/body>/gi)) position = match.index;
      const headers = responseHeaders(source, upstream, proxyOrigin, path, true);
      headers['content-length'] = size + probeTag.length;
      for (const name of ['accept-ranges', 'etag', 'content-md5', 'content-digest', 'digest']) delete headers[name];
      response.writeHead(status, headers);
      response.write(body.subarray(0, position));
      response.write(probeTag);
      response.end(body.subarray(position));
      return;
    }
    chunks.push(overflow);
  }
  if (response.destroyed) return;
  response.writeHead(status, responseHeaders(source, upstream, proxyOrigin, path, false));
  for (const chunk of chunks) response.write(chunk);
  source.pipe(response);
}

function relayHttp(
  incoming: IncomingMessage, response: ServerResponse, upstream: URL, proxyOrigin: string, path: string,
  track: (socket: Socket) => void,
): void {
  const request = upstream.protocol === 'https:' ? requestHttps : requestHttp;
  const headers = requestHeaders(incoming, upstream, proxyOrigin);
  if (incoming.headers['transfer-encoding'] !== undefined) headers['transfer-encoding'] = 'chunked';
  const outbound = request({
    ...upstreamSocketOptions(upstream), path, method: incoming.method,
    port: upstream.port || undefined, headers, agent: false,
  });
  const fail = () => {
    if (response.destroyed || response.writableEnded) return;
    if (response.headersSent) response.destroy();
    else response.writeHead(502).end('Stage upstream failed.');
  };
  response.once('close', () => {
    if (!response.writableFinished) outbound.destroy();
  });
  outbound.on('socket', track);
  outbound.on('error', fail);
  incoming.on('error', () => outbound.destroy());
  outbound.once('response', (upstreamResponse) => {
    upstreamResponse.on('error', fail);
    void relayResponse(upstreamResponse, response, incoming.method, upstream, proxyOrigin, path).catch(fail);
  });
  incoming.pipe(outbound);
}

function rejectUpgrade(socket: Duplex, status: string): void {
  socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

function relayUpgrade(
  incoming: IncomingMessage, socket: Duplex, head: Buffer, upstream: URL, proxyOrigin: string, path: string,
  track: (socket: Socket) => void,
): void {
  const options = upstreamSocketOptions(upstream);
  const secure = upstream.protocol === 'https:';
  const remote = secure
    ? connectTls({ ...options, servername: upstream.hostname === 'localhost' ? 'localhost' : undefined })
    : connectTcp(options);
  track(remote);
  socket.pause();
  let connected = false;
  socket.once('close', () => remote.destroy());
  socket.on('error', () => remote.destroy());
  remote.once('close', () => socket.end());
  remote.on('error', () => {
    if (connected) socket.destroy();
    else rejectUpgrade(socket, '502 Bad Gateway');
  });
  remote.once(secure ? 'secureConnect' : 'connect', () => {
    connected = true;
    const headers = requestHeaders(incoming, upstream, proxyOrigin);
    headers.connection = 'Upgrade';
    headers.upgrade = 'websocket';
    const lines = [`GET ${path} HTTP/1.1`];
    for (const [key, values] of Object.entries(headers)) {
      for (const value of Array.isArray(values) ? values : [values]) {
        if (value !== undefined) lines.push(`${key}: ${value}`);
      }
    }
    remote.write(`${lines.join('\r\n')}\r\n\r\n`, 'latin1');
    if (head.length) remote.write(head);
    socket.pipe(remote);
    remote.pipe(socket);
  });
}

interface ProxyEntry {
  upstream: URL;
  server: Server;
  sockets: Set<Socket>;
  ready: Promise<string>;
  closing?: Promise<void>;
}

function openProxy(upstream: URL): ProxyEntry {
  const sockets = new Set<Socket>();
  let proxyOrigin = '';
  const track = (socket: Socket) => {
    if (entry.closing) {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  };
  const server = createServer((request, response) => {
    const path = requestPath(request);
    if (!path) response.writeHead(400).end('Invalid Stage proxy request path.');
    else if (!requestAllowed(request, proxyOrigin)) response.writeHead(403).end('Forbidden Stage proxy request.');
    else relayHttp(request, response, upstream, proxyOrigin, path, track);
  });
  server.on('connection', track);
  server.on('upgrade', (request, socket, head) => {
    socket.on('error', () => socket.destroy());
    const path = requestPath(request);
    if (!path || request.method !== 'GET' || request.headers.upgrade?.toLowerCase() !== 'websocket') {
      rejectUpgrade(socket, '400 Bad Request');
    } else if (!requestAllowed(request, proxyOrigin)) {
      rejectUpgrade(socket, '403 Forbidden');
    } else {
      relayUpgrade(request, socket, head, upstream, proxyOrigin, path, track);
    }
  });
  const ready = new Promise<string>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string' || entry.closing) {
        reject(new Error('Stage proxy stopped before listening.'));
        return;
      }
      proxyOrigin = `http://127.0.0.1:${address.port}`;
      resolve(`${proxyOrigin}${upstream.pathname}${upstream.search}${upstream.hash}`);
    });
  });
  const entry: ProxyEntry = { upstream, server, sockets, ready };
  return entry;
}

export class StageProxyManager {
  private readonly entries = new Map<string, ProxyEntry>();
  private disposing?: Promise<void>;

  async start(targetId: string, upstreamUrl: string): Promise<string> {
    const upstream = validateUpstreamUrl(upstreamUrl);
    if (this.disposing) throw new Error('Stage proxies are closing.');
    const existing = this.entries.get(targetId);
    if (existing) {
      if (existing.closing) throw new Error('Stage proxy is closing.');
      if (existing.upstream.href !== upstream.href) throw new Error('Stage target already has a different upstream.');
      return existing.ready;
    }
    const entry = openProxy(upstream);
    this.entries.set(targetId, entry);
    try {
      return await entry.ready;
    } catch (error) {
      if (!entry.closing) this.entries.delete(targetId);
      throw error;
    }
  }

  async stop(targetId: string): Promise<void> {
    const entry = this.entries.get(targetId);
    if (!entry) return;
    if (!entry.closing) {
      const closedSockets = Promise.all([...entry.sockets].map((socket) => new Promise<void>((resolve) => {
        socket.once('close', resolve);
        socket.destroy();
      })));
      const closedServer = entry.ready.catch(() => {}).then(() => new Promise<void>((resolve) => {
        entry.server.close(() => resolve());
      }));
      entry.closing = Promise.all([closedSockets, closedServer]).then(() => {
        this.entries.delete(targetId);
      });
    }
    await entry.closing;
  }

  async disposeAll(): Promise<void> {
    if (this.disposing) return this.disposing;
    this.disposing = Promise.all([...this.entries.keys()].map((id) => this.stop(id))).then(() => {});
    try {
      await this.disposing;
    } finally {
      this.disposing = undefined;
    }
  }
}
