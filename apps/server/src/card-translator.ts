import { spawn } from "node:child_process";
import type { ChildProcessByStdio } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { readUtf8, renameWithRetry } from "./files.ts";

export type DecisionExplainKind = "alert" | "ask" | "approval" | "human_block";

export interface CardExplanation {
  plainSummary: string;
  actionHint: string;
  plainOptions?: string[];
  recommendedOption?: number | null;
  recommendedReason?: string;
  model: string;
  cached: boolean;
}

export interface ExplainCardInput {
  cardId: number | string;
  title?: string;
  text: string;
  options?: string[];
  stageLabel?: string;
  decisionKind?: DecisionExplainKind;
  force?: boolean;
}

export type NeonInvokeFn = (prompt: string, model: string, signal?: AbortSignal) => Promise<string>;

const DEFAULT_MODEL = "gemini-4-neon-medium";

function findAgyBinary(): string {
  const candidates = [
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "agy", "bin", "agy.exe") : "",
    process.env.USERPROFILE ? path.join(process.env.USERPROFILE, ".local", "bin", "agy") : "",
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return "agy";
}

export function sanitizeCardText(raw: string): string {
  return raw
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[REDACTED]")
    .replace(/\b(sk-[A-Za-z0-9_-]{8,}|cr_[A-Za-z0-9_-]{8,})\b/g, "[REDACTED]")
    .replace(/((?:api[_-]?key|token|secret|password)\s*[:=]\s*["']?)[^\s"',;}{]+/gi, "$1[REDACTED]");
}

interface NeonInvokeOptions {
  spawnCli?: (args: string[]) => ChildProcessByStdio<null, Readable, Readable>;
  maxLineBytes?: number;
  maxResultBytes?: number;
}

export function defaultNeonInvoke(prompt: string, model: string, signal?: AbortSignal, options: NeonInvokeOptions = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error("翻译请求已取消"));
    const args = [
      "-p",
      prompt,
      "--output-format",
      "stream-json",
      "--disable-slash-commands",
      "--model",
      model,
      "--mode",
      "plan",
    ];
    const child = options.spawnCli?.(args) ?? spawn(findAgyBinary(), args, {
      cwd: process.cwd(),
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const maxLine = options.maxLineBytes ?? 1024 * 1024;
    const maxResult = options.maxResultBytes ?? 128 * 1024;
    const maxStderr = 4096;
    const decoder = new StringDecoder("utf8");
    let line = "";
    let lineBytes = 0;
    let streamedText = "";
    let streamedBytes = 0;
    let finalResponse = "";
    let resultError = "";
    let stderr = Buffer.alloc(0);
    let failure: Error | undefined;

    function stop(error: Error) {
      if (failure) return;
      failure = error;
      child.stdout.destroy();
      child.stderr.destroy();
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }

    function parseLine() {
      const text = line.trim();
      line = "";
      lineBytes = 0;
      if (!text.startsWith("{")) return;
      let msg;
      try { msg = JSON.parse(text); } catch { return; }
      const update = msg.step_update;
      if (msg.event === "step_update" && update?.step_type === "agent_response" && typeof update.text_delta === "string") {
        streamedBytes += Buffer.byteLength(update.text_delta);
        if (streamedBytes > maxResult) return stop(new Error("agy 翻译结果超出大小上限"));
        streamedText += update.text_delta;
      } else if (msg.event === "result" && msg.result) {
        const { response, status, error } = msg.result;
        if (typeof response === "string") {
          if (Buffer.byteLength(response) > maxResult) return stop(new Error("agy 翻译结果超出大小上限"));
          finalResponse = response;
        }
        if (status && status !== "SUCCESS") {
          const label = typeof status === "string" ? status : "未知状态";
          resultError = (typeof error === "string" ? error : "agy status " + label).slice(-240);
        }
      }
    }

    function onStdout(chunk: Buffer) {
      for (let start = 0; start < chunk.length && !failure;) {
        const newline = chunk.indexOf(10, start);
        const end = newline === -1 ? chunk.length : newline;
        lineBytes += end - start;
        if (lineBytes > maxLine) return stop(new Error("agy 输出单行超出大小上限"));
        // Include LF in the decoder so an incomplete UTF-8 sequence cannot span lines.
        const next = newline === -1 ? end : end + 1;
        line += decoder.write(chunk.subarray(start, next));
        if (newline !== -1) parseLine();
        start = next;
      }
    }
    function onStderr(chunk: Buffer) {
      const tail = chunk.subarray(-maxStderr);
      stderr = Buffer.concat([stderr.subarray(Math.max(0, stderr.length + tail.length - maxStderr)), tail]);
    }
    const onAbort = () => stop(new Error("翻译请求已取消"));
    const onError = (err: Error) => stop(new Error("无法调用 agy CLI：" + err.message));
    const timer = setTimeout(() => stop(new Error("Neon Medium 翻译超时")), 45_000).unref();
    signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout.on("data", onStdout);
    child.stderr.on("data", onStderr);
    child.on("error", onError);
    child.once("close", code => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      child.removeListener("error", onError);
      child.stdout.removeListener("data", onStdout);
      child.stderr.removeListener("data", onStderr);
      if (!failure) {
        line += decoder.end();
        parseLine();
      }
      if (failure) return reject(failure);
      if (resultError) return reject(new Error(resultError));
      const value = (finalResponse || streamedText).trim();
      if (code !== 0 && !value) return reject(new Error(stderr.toString().trim().slice(-240) || "agy 退出码 " + code));
      if (!value) return reject(new Error("Neon Medium 未返回翻译内容"));
      resolve(value);
    });
  });
}

interface ParsedExplanation {
  plainSummary: string;
  actionHint: string;
  plainOptions?: string[];
  recommendedOption?: number | null;
  recommendedReason?: string;
}

function scrubMiddleDot(value: string): string {
  return value.replace(/\u00b7/g, " / ");
}

function detectExplicitRecommended(options: string[]): number | null {
  const index = options.findIndex(option => /[（(]\s*(?:推荐|Recommended)\s*[）)]/i.test(option));
  return index >= 0 ? index : null;
}

function parseExplanationJson(raw: string, options: string[] = []): ParsedExplanation {
  const optionCount = options.length;
  const fallbackRec = optionCount > 0 ? detectExplicitRecommended(options) : null;
  const tryParse = (candidate: string): ParsedExplanation | null => {
    try {
      const parsed = JSON.parse(candidate) as Record<string, unknown>;
      const plainSummary = typeof parsed.plainSummary === "string" ? parsed.plainSummary.trim() : "";
      const actionHint = typeof parsed.actionHint === "string" ? parsed.actionHint.trim() : "";
      if (!plainSummary) return null;
      let plainOptions: string[] | undefined;
      if (optionCount > 0 && Array.isArray(parsed.plainOptions) && parsed.plainOptions.length === optionCount) {
        const cleaned = parsed.plainOptions.map(item => (typeof item === "string" ? scrubMiddleDot(item.trim()) : ""));
        if (cleaned.some(Boolean)) plainOptions = cleaned;
      }
      let recommendedOption: number | null | undefined;
      if (optionCount > 0) {
        const rec = parsed.recommendedOption;
        if (typeof rec === "number" && Number.isInteger(rec) && rec >= 0 && rec < optionCount) {
          recommendedOption = rec;
        } else if (rec === null) {
          recommendedOption = fallbackRec;
        } else {
          recommendedOption = fallbackRec;
        }
      }
      const recommendedReason = typeof parsed.recommendedReason === "string" && parsed.recommendedReason.trim()
        ? scrubMiddleDot(parsed.recommendedReason.trim())
        : undefined;
      return {
        plainSummary,
        actionHint,
        ...(plainOptions ? { plainOptions } : {}),
        ...(recommendedOption !== undefined ? { recommendedOption } : {}),
        ...(recommendedReason ? { recommendedReason } : {}),
      };
    } catch {
      /* Try next candidate. */
    }
    return null;
  };
  const trimmed = raw.trim();
  const direct = tryParse(trimmed);
  if (direct) return direct;
  const fences = [...trimmed.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)].map(match => match[1].trim()).reverse();
  for (const block of fences) {
    const found = tryParse(block);
    if (found) return found;
  }
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start !== -1 && end > start) {
    const sliced = tryParse(trimmed.slice(start, end + 1));
    if (sliced) return sliced;
  }
  return {
    plainSummary: trimmed.replace(/\s+/g, " ").slice(0, 260),
    actionHint: optionCount > 0 ? "请根据说明选择最合适的选项后提交。" : "排查后点击下方「已处理」即可继续重试。",
    ...(fallbackRec !== null ? { recommendedOption: fallbackRec } : {}),
  };
}

export interface CardTranslatorOptions {
  cachePath?: string;
  maxCacheEntries?: number;
  maxCacheBytes?: number;
  model?: string;
  invoke?: NeonInvokeFn;
}

interface CacheEntry {
  plainSummary: string;
  actionHint: string;
  plainOptions?: string[];
  recommendedOption?: number | null;
  recommendedReason?: string;
  model: string;
  createdAt: string;
}

export class CardTranslator {
  private readonly cachePath: string;
  private readonly model: string;
  private readonly invoke: NeonInvokeFn;
  private cache: Record<string, CacheEntry> = {};
  private readonly maxCacheEntries: number;
  private readonly maxCacheBytes: number;
  private readonly inFlight = new Map<string, Promise<CardExplanation>>();

  constructor(options: CardTranslatorOptions = {}) {
    this.cachePath = options.cachePath ?? path.join(process.cwd(), "data", "card-translations.json");
    this.model = options.model ?? DEFAULT_MODEL;
    this.invoke = options.invoke ?? defaultNeonInvoke;
    this.maxCacheEntries = Math.max(0, options.maxCacheEntries ?? 1024);
    this.maxCacheBytes = Math.max(2, options.maxCacheBytes ?? 2 * 1024 * 1024);
    this.loadCache();
  }

  private loadCache() {
    if (!existsSync(this.cachePath)) return;
    try {
      const parsed = JSON.parse(readUtf8(this.cachePath));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      this.cache = parsed;
      if (this.trimCache() || statSync(this.cachePath).size > this.maxCacheBytes) this.saveCache();
    } catch {
      /* A missing or unwritable cache should not prevent translation. */
    }
  }

  private trimCache(): boolean {
    const entries = Object.entries(this.cache).map(([key, value]) => {
      const bytes = Buffer.byteLength(JSON.stringify(key)) + 1 + Buffer.byteLength(JSON.stringify(value));
      const timestamp = typeof value?.createdAt === "string" ? Date.parse(value.createdAt) : NaN;
      return { key, bytes, time: Number.isFinite(timestamp) ? timestamp : -Infinity };
    });
    let count = entries.length;
    // Compact JSON uses two braces and one comma between adjacent members.
    let bytes = entries.reduce((sum, entry) => sum + entry.bytes, 2 + Math.max(0, count - 1));
    if (count <= this.maxCacheEntries && bytes <= this.maxCacheBytes) return false;
    entries.sort((a, b) => a.time - b.time);
    for (const entry of entries) {
      delete this.cache[entry.key];
      count--;
      bytes -= entry.bytes + (count > 0 ? 1 : 0);
      if (count <= this.maxCacheEntries && bytes <= this.maxCacheBytes) break;
    }
    return true;
  }

  private saveCache() {
    const tmp = this.cachePath + "." + randomUUID() + ".tmp";
    mkdirSync(path.dirname(this.cachePath), { recursive: true });
    try {
      writeFileSync(tmp, JSON.stringify(this.cache), "utf8");
      renameWithRetry(tmp, this.cachePath);
    } finally {
      rmSync(tmp, { force: true });
    }
  }

  async explain(input: ExplainCardInput, signal?: AbortSignal): Promise<CardExplanation> {
    const cleanTitle = sanitizeCardText(input.title?.trim() ?? "");
    const cleanText = sanitizeCardText(input.text.trim());
    if (!cleanText) throw new Error("卡片内容为空，无需翻译");
    const cleanOptions = Array.isArray(input.options)
      ? input.options.map(option => sanitizeCardText(String(option ?? "").trim())).filter(Boolean).slice(0, 10)
      : [];
    const kind = input.decisionKind;
    const isDecision = cleanOptions.length > 0 || kind === "approval" || kind === "human_block" || kind === "ask";
    const hashPayload = cleanTitle + "\n" + cleanText
      + (kind && kind !== "alert" ? "\nkind:" + kind : "")
      + (cleanOptions.length ? "\n" + JSON.stringify(cleanOptions) : "");
    const hash = createHash("sha256").update(hashPayload).digest("hex").slice(0, 16);
    const key = input.cardId + ":" + hash;

    if (!input.force && this.cache[key]) {
      const hit = this.cache[key];
      return {
        plainSummary: hit.plainSummary,
        actionHint: hit.actionHint,
        ...(hit.plainOptions ? { plainOptions: hit.plainOptions } : {}),
        ...(hit.recommendedOption !== undefined ? { recommendedOption: hit.recommendedOption } : {}),
        ...(hit.recommendedReason ? { recommendedReason: hit.recommendedReason } : {}),
        model: hit.model,
        cached: true,
      };
    }

    const existing = this.inFlight.get(key);
    if (existing) return existing;

    const prompt = isDecision
      ? [
        "你是 Remio 本地多模型控制台的决策翻译官。面向非底层实现细节的拍板人，不调用任何工具，直接把下面这条待决策内容翻译成一眼就能看懂的简明中文大白话，并给出稳妥的推荐建议。",
        "要求：",
        "1. 严禁照抄晦涩英文报错、内部 UUID 或大段代码路径，用 1 到 2 句自然中文讲清楚「现在卡在什么决定 / 这件事会带来什么效果或风险」；",
        "2. 给出一句明确、可执行的 actionHint（拍板建议或注意事项）；",
        cleanOptions.length
          ? "3. 下面提供了 " + cleanOptions.length + " 个候选选项（从 0 开始编号），请输出等长数组 plainOptions，用 1 句大白话分别解释每个选项的含义与实际后果；同时选出最稳妥、性价比最高的选项编号填入 recommendedOption（0 到 " + (cleanOptions.length - 1) + " 的整数；仅当纯属主观偏好、无明显优劣时填 null），并用 1 句大白话写明 recommendedReason；"
          : "3. 如无需多选，给出清晰的操作指引即可；",
        "4. 严禁使用中点符号（Unicode U+00B7）；",
        cleanOptions.length
          ? '5. 只输出纯 JSON：{"plainSummary": "大白话摘要", "actionHint": "下一步建议", "plainOptions": ["选项0大白话", ...], "recommendedOption": 0, "recommendedReason": "一句话推荐理由"}。'
          : '5. 只输出纯 JSON：{"plainSummary": "大白话摘要", "actionHint": "下一步建议", "recommendedReason": "一句话判断依据"}。',
        "",
        cleanTitle ? "任务/标题：" + cleanTitle : "",
        input.stageLabel ? "所属阶段/模型：" + input.stageLabel : "",
        cleanOptions.length ? "候选选项：\n" + cleanOptions.map((option, index) => index + ". " + option).join("\n") : "",
        "原始内容：\n" + cleanText.slice(0, 2600),
      ].filter(Boolean).join("\n")
      : [
        "你是 Remio 本地多模型控制台的人话翻译官。请不要调用任何工具，直接把下面这条 agent-autoloop 待处理告警卡片翻译成普通开发者一眼就能看懂的简明中文大白话。",
        "要求：",
        "1. 严禁照抄晦涩英文报错或内部 UUID，用 1 到 2 句自然中文说清楚到底哪里卡住了；",
        "2. 给出一句明确、可执行的下一步操作建议（例如去哪个软件或配置做什么，处理完点「已处理」）；",
        "3. 严禁使用中点符号（Unicode U+00B7）；",
        '4. 只输出纯 JSON：{"plainSummary": "原因大白话", "actionHint": "可执行操作建议"}。',
        "",
        cleanTitle ? "任务/标题：" + cleanTitle : "",
        input.stageLabel ? "所属阶段/模型：" + input.stageLabel : "",
        "原始告警文本：\n" + cleanText.slice(0, 2000),
      ].filter(Boolean).join("\n");

    const promise = (async (): Promise<CardExplanation> => {
      const output = await this.invoke(prompt, this.model, signal);
      const parsed = parseExplanationJson(output, cleanOptions);
      const plainSummary = scrubMiddleDot(parsed.plainSummary);
      const actionHint = scrubMiddleDot(parsed.actionHint);
      const entry: CacheEntry = {
        plainSummary,
        actionHint,
        ...(parsed.plainOptions ? { plainOptions: parsed.plainOptions } : {}),
        ...(parsed.recommendedOption !== undefined ? { recommendedOption: parsed.recommendedOption } : {}),
        ...(parsed.recommendedReason ? { recommendedReason: parsed.recommendedReason } : {}),
        model: this.model,
        createdAt: new Date().toISOString(),
      };
      this.cache[key] = entry;
      this.trimCache();
      try { this.saveCache(); } catch { /* Cache write failure should not hide a valid translation. */ }
      return {
        plainSummary,
        actionHint,
        ...(entry.plainOptions ? { plainOptions: entry.plainOptions } : {}),
        ...(entry.recommendedOption !== undefined ? { recommendedOption: entry.recommendedOption } : {}),
        ...(entry.recommendedReason ? { recommendedReason: entry.recommendedReason } : {}),
        model: this.model,
        cached: false,
      };
    })();

    this.inFlight.set(key, promise);
    try {
      return await promise;
    } finally {
      if (this.inFlight.get(key) === promise) this.inFlight.delete(key);
    }
  }
}
