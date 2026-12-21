import { homedir } from "node:os";
import path from "node:path";
import { readUtf8 } from "./files.ts";

export interface AutoloopConnectionConfig {
  url: string;
  ownerKey: string;
  sourceKey: string;
  sourceName: string;
  workerKey?: string;
  workerName?: string;
}

export interface AutoloopAskInput {
  title: string;
  text: string;
  options: string[];
  recommend?: number;
  about?: string;
  key?: string;
}

export interface AutoloopTellResult {
  card: number;
  duplicate: boolean;
}

export interface AutoloopEventInput {
  id: string;
  type: string;
  subject?: string;
  summary?: string;
  detail?: string;
  link?: string;
  hops?: number;
}

export interface AutoloopFactEvent {
  seq: number;
  raw: Record<string, unknown>;
}

export interface AutoloopHealth {
  ok: boolean;
  commit: string;
}

export interface AutoloopStateSnapshot {
  seq: number;
  totals?: Record<string, unknown>;
  cards: Record<string, unknown>[];
  recentCards?: Record<string, unknown>[];
  agents: Record<string, unknown>[];
  runs: Record<string, unknown>[];
  spending?: Record<string, unknown>;
  now?: string;
  timezone?: string;
  [key: string]: unknown;
}

export function autoloopHome(): string {
  return process.env.AGENT_AUTOLOOP_HOME || path.join(homedir(), ".agent-autoloop");
}

export function loadAutoloopConfig(
  configPath = path.join(autoloopHome(), "config.json"),
): AutoloopConnectionConfig {
  const contents = readUtf8(configPath);
  let config;
  try {
    config = JSON.parse(contents);
  } catch {
    // JSON.parse errors may quote the credentials in the input.
    throw new Error("Invalid JSON in autoloop config");
  }
  if (typeof config?.url !== "string" || !config.url ||
      typeof config.owner !== "string" || !config.owner ||
      typeof config.source?.key !== "string" || !config.source.key) {
    throw new Error("Autoloop config requires url, owner and source.key");
  }
  const sourceName = config.source.name ?? "local";
  if (typeof sourceName !== "string") throw new Error("Invalid source.name in autoloop config");
  const url = URL.parse(config.url);
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("自动化中台 URL 无效，请填写 HTTP 或 HTTPS 服务地址");
  }
  const workerKey = typeof config.worker?.key === "string" && config.worker.key ? config.worker.key : undefined;
  const workerName = typeof config.worker?.name === "string" && config.worker.name ? config.worker.name : undefined;
  return {
    url: url.href.replace(/\/+$/, ""),
    ownerKey: config.owner,
    sourceKey: config.source.key,
    sourceName,
    ...(workerKey ? { workerKey } : {}),
    ...(workerName ? { workerName } : {}),
  };
}

function parseFact(frame: string, redactValue: (key: string, value: unknown) => unknown): AutoloopFactEvent | undefined {
  const data = frame.split(/\r?\n/)
    .filter(line => line.startsWith("data:"))
    .map(line => line.slice(5).replace(/^ /, ""))
    .join("\n");
  if (!data) return;
  try {
    const raw = JSON.parse(data, redactValue);
    if (typeof raw?.seq === "number") return { seq: raw.seq, raw };
  } catch {
    // A malformed frame does not invalidate later events on the same stream.
  }
}

function capped(value: string | undefined, limit: number): string | undefined {
  if (value === undefined) return;
  return Array.from(value.trim()).slice(0, limit).join("");
}

export class AutoloopClient {
  private readonly config: AutoloopConnectionConfig;
  private readonly timeoutMs: number;
  private readonly secrets: RegExp;

  constructor(config: AutoloopConnectionConfig, timeoutMs = 10_000) {
    this.config = config;
    this.timeoutMs = timeoutMs;
    const variants = [config.ownerKey, config.sourceKey, config.workerKey].filter((key): key is string => Boolean(key)).flatMap(key =>
      [key, encodeURIComponent(key), new URLSearchParams([["", key]]).toString().slice(1)]);
    const patterns = [...new Set(variants)].sort((a, b) => b.length - a.length).map(value =>
      value.replace(/[.*+?^\$\{\}()|[\]\\]/g, "\\$&").replace(/%[\da-f]{2}/gi,
        byte => byte.replace(/[a-f]/gi, digit => "[" + digit.toUpperCase() + digit.toLowerCase() + "]")));
    this.secrets = new RegExp(patterns.join("|") || "(?!)", "g");
  }

  redact(message: string) {
    return message.replace(this.secrets, "[redacted]").replace(/\bBearer(?:[ \t]+|%20|\+)+[^\s"',;<>]+/gi, "Bearer [redacted]");
  }

  // Outcome and fact payloads may contain worker errors destined for the timeline.
  private readonly redactValue = (_key: string, value: unknown) => typeof value === "string" ? this.redact(value) : value;

  private safeError(error: unknown) {
    const safe = new Error(this.redact(error instanceof Error ? error.message : String(error)));
    if (error instanceof Error) safe.name = this.redact(error.name);
    return safe;
  }

  private async request(route: string, auth?: "ownerKey" | "sourceKey" | "workerKey", init: RequestInit = {}) {
    const headers = new Headers(init.headers);
    if (auth) {
      const token = this.config[auth];
      if (!token) throw new Error(`Missing autoloop ${auth}`);
      headers.set("Authorization", `Bearer ${token}`);
    }
    const response = await fetch(this.config.url.replace(/\/+$/, "") + route, { ...init, headers });
    if (!response.ok) {
      const body = await response.json().catch(() => null);
      init.signal?.throwIfAborted();
      const message = typeof body?.error === "string" ? body.error : response.statusText;
      throw new Error(`Autoloop HTTP ${response.status} ${message}`.trimEnd());
    }
    return response;
  }

  private async json<T>(route: string, auth?: "ownerKey" | "sourceKey" | "workerKey", body?: object, signal?: AbortSignal): Promise<T> {
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      const response = await this.request(route, auth, body === undefined ? { signal: deadline } : {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: deadline,
      });
      const text = await response.text();
      try {
        return JSON.parse(text, this.redactValue);
      } catch { throw new Error("Invalid JSON in autoloop response"); }
    } catch (error) {
      if (timeout.aborted && deadline.reason === timeout.reason) throw new DOMException("自动化中台请求超时", "TimeoutError");
      throw this.safeError(deadline.aborted ? deadline.reason : error);
    }
  }

  healthz(signal?: AbortSignal): Promise<AutoloopHealth> {
    return this.json("/healthz", undefined, undefined, signal);
  }

  getState(before?: number, signal?: AbortSignal): Promise<AutoloopStateSnapshot> {
    return this.json("/v1/state" + (before === undefined ? "" : `?before=${before}`), "ownerKey", undefined, signal);
  }

  getRunWhy(runId: number, signal?: AbortSignal): Promise<Record<string, unknown>> {
    return this.json(`/v1/runs/${runId}/why`, "ownerKey", undefined, signal);
  }

  cancelRun(runId: number, signal?: AbortSignal): Promise<{ ok: boolean }> {
    return this.json(`/v1/runs/${runId}/cancel`, "ownerKey", {}, signal);
  }

  answerCard(cardId: number, payload: { choice?: number; text?: string }, signal?: AbortSignal): Promise<Record<string, unknown>> {
    return this.json(`/v1/cards/${cardId}/answer`, "ownerKey", payload, signal);
  }

  resolveCard(cardId: number, reason: string, signal?: AbortSignal): Promise<{ changed: boolean }> {
    return this.json(`/v1/cards/${cardId}/resolve`, "ownerKey", { reason }, signal);
  }

  tell(payload: { key: string; text: string }, signal?: AbortSignal): Promise<AutoloopTellResult> {
    const key = payload.key.trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(key)) throw new Error("Invalid tell key");
    const text = capped(payload.text, 20_000);
    if (!text) throw new Error("Invalid tell text");
    return this.json("/v1/tell", "sourceKey", { key, text }, signal);
  }

  askAsTask(task: string, ask: AutoloopAskInput, signal?: AbortSignal): Promise<AutoloopTellResult> {
    if (!this.config.workerKey) throw new Error("Autoloop worker key is required for interactive decision cards");
    const taskName = task.trim();
    if (!taskName) throw new Error("Task name is required");
    const title = capped(ask.title, 200);
    const text = capped(ask.text, 4000);
    const options = ask.options.map(option => capped(option, 200)).filter((option): option is string => Boolean(option));
    if (!title || !text || options.length < 2 || options.length > 5) {
      throw new Error("Invalid ask card payload");
    }
    const payload: Record<string, unknown> = { title, text, options };
    if (ask.recommend !== undefined && Number.isInteger(ask.recommend) && ask.recommend >= 0 && ask.recommend < options.length) {
      payload.recommend = ask.recommend;
    }
    if (ask.about !== undefined) payload.about = capped(ask.about, 4000);
    if (ask.key !== undefined) payload.key = capped(ask.key, 100);
    return this.json("/v1/tell", "workerKey", { task: taskName, ask: payload }, signal);
  }

  async emitEvent(event: AutoloopEventInput, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const { id, type, subject, summary, detail, link, hops } = event;
    if (!/^[a-z][a-z0-9_.-]{0,63}$/.test(type)) throw new Error("Invalid event type");
    if (subject !== undefined && !/^[A-Za-z0-9#._:\/@-]*$/.test(subject)) throw new Error("Invalid event subject");
    return this.json("/v1/events", "sourceKey", {
      id, type, subject, summary: capped(summary, 200), detail: capped(detail, 4000), link, hops,
    }, signal);
  }

  getEventOutcome(eventId: number, signal?: AbortSignal): Promise<Record<string, unknown>> {
    return this.json(`/v1/events/${eventId}`, "sourceKey", undefined, signal);
  }

  triggerRule(ruleName: string, payload: { subject?: string; reason?: string } = {}, signal?: AbortSignal): Promise<Record<string, unknown>> {
    return this.json(`/v1/rules/${encodeURIComponent(ruleName)}/run`, "ownerKey", payload, signal);
  }

  async *streamFacts(afterSeq: number, signal?: AbortSignal, maxFrameBytes = 256 * 1024): AsyncGenerator<AutoloopFactEvent> {
    if (!Number.isSafeInteger(maxFrameBytes) || maxFrameBytes < 0) throw new RangeError("Invalid fact frame byte limit");
    try {
      const response = await this.request(`/v1/stream?after=${afterSeq}`, "ownerKey", {
        headers: { Accept: "text/event-stream" }, signal,
      });
      if (!response.body) return;
      // The payload may be followed by a four-byte CRLF CRLF delimiter.
      const frame = new Uint8Array(maxFrameBytes + 4);
      const decoder = new TextDecoder("utf-8");
      let length = 0;
      let lineStart = 0;
      const reader = response.body.getReader();
      const cancel = () => reader.cancel().catch(() => { /* The reader may already be errored. */ });
      signal?.addEventListener("abort", cancel, { once: true });
      try {
        while (!signal?.aborted) {
          const { value, done } = await reader.read();
          if (signal?.aborted) return;
          if (done) {
            if (length > maxFrameBytes) return;
            const fact = parseFact(decoder.decode(frame.subarray(0, length)), this.redactValue);
            if (fact) yield fact;
            break;
          }
          for (const byte of value) {
            frame[length++] = byte;
            if (byte === 10) {
              const newlineStart = length - (length >= 2 && frame[length - 2] === 13 ? 2 : 1);
              if (lineStart > 0 && newlineStart === lineStart) {
                const fact = parseFact(decoder.decode(frame.subarray(0, length), { stream: true }), this.redactValue);
                length = lineStart = 0;
                if (fact) yield fact;
                if (signal?.aborted) return;
              } else {
                lineStart = length;
              }
            } else {
              // A trailing CR and the preceding line ending may still form the delimiter.
              const contentEnd = length - (byte === 13 ? 1 : 0);
              if (contentEnd !== lineStart && contentEnd > maxFrameBytes) return;
            }
          }
        }
      } finally {
        signal?.removeEventListener("abort", cancel);
        await cancel();
        reader.releaseLock();
      }
    } catch (error) {
      if (!signal?.aborted) throw this.safeError(error);
    }
  }
}
