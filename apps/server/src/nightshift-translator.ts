import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { defaultNeonInvoke, sanitizeCardText, type NeonInvokeFn } from "./card-translator.ts";
import { renameWithRetry } from "./files.ts";
import type { NightShiftRecord } from "./types.ts";

export interface NightShiftItemExplanation {
  oneLiner: string;
  userImpact: string[];
  acceptancePlain: string;
  caution?: string;
  model: string;
  cached: boolean;
  promptHash: string;
}

export interface ExplainNightShiftItemInput {
  shiftTitle?: string;
  shiftGoal?: string;
  itemTitle: string;
  itemPrompt: string;
  force?: boolean;
}

export interface RewriteNightShiftItemInput {
  shiftTitle?: string;
  shiftGoal?: string;
  itemTitle: string;
  itemPrompt: string;
  userRequest: string;
}

export interface NightShiftItemRewriteProposal {
  title: string;
  prompt: string;
  changeSummary: string[];
  plainPreview: string;
  model: string;
}

interface CacheEntry {
  oneLiner: string;
  userImpact: string[];
  acceptancePlain: string;
  caution?: string;
  model: string;
  createdAt: string;
}

export interface NightShiftTranslatorOptions {
  cachePath?: string;
  maxCacheEntries?: number;
  maxCacheBytes?: number;
  model?: string;
  invoke?: NeonInvokeFn;
}

const DEFAULT_MODEL = "gemini-4-neon-medium";
const DEFAULT_CACHE_ENTRIES = 1000;
const DEFAULT_CACHE_BYTES = 4 * 1024 * 1024;

function explanationFields(title: string, prompt: string, shiftTitle = "", shiftGoal = "") {
  return {
    title: sanitizeCardText(title.trim()),
    prompt: sanitizeCardText(prompt.trim()),
    shiftTitle: sanitizeCardText(shiftTitle.trim()),
    shiftGoal: sanitizeCardText(shiftGoal.trim()).slice(0, 800),
  };
}

function explanationHash(model: string, fields: ReturnType<typeof explanationFields>): string {
  return createHash("sha256").update(JSON.stringify([model, fields])).digest("hex");
}

function cleanPlain(text: string): string {
  return text.replace(/\u00b7/g, " / ").trim();
}

function cleanStringList(value: unknown, limit = 4): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
    .map(entry => cleanPlain(entry))
    .slice(0, limit);
}

function extractJsonObject(raw: string): Record<string, unknown> | null {
  const tryParse = (candidate: string): Record<string, unknown> | null => {
    try {
      const parsed = JSON.parse(candidate);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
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
    return tryParse(trimmed.slice(start, end + 1));
  }
  return null;
}

function parseExplainOutput(raw: string): Omit<CacheEntry, "model" | "createdAt"> {
  const parsed = extractJsonObject(raw);
  if (parsed) {
    const oneLiner = typeof parsed.oneLiner === "string" ? cleanPlain(parsed.oneLiner) : "";
    const userImpact = cleanStringList(parsed.userImpact, 4);
    const acceptancePlain = typeof parsed.acceptancePlain === "string" ? cleanPlain(parsed.acceptancePlain) : "";
    const caution = typeof parsed.caution === "string" && parsed.caution.trim() ? cleanPlain(parsed.caution) : undefined;
    if (oneLiner) {
      return {
        oneLiner,
        userImpact: userImpact.length > 0 ? userImpact : [oneLiner],
        acceptancePlain: acceptancePlain || "按任务说明跑通对应检查与验收命令即算完成。",
        ...(caution ? { caution } : {}),
      };
    }
  }
  const fallback = cleanPlain(raw).replace(/\s+/g, " ").slice(0, 220);
  return {
    oneLiner: fallback || "已完成子任务大白话解读。",
    userImpact: fallback ? [fallback] : [],
    acceptancePlain: "按子任务验收命令通过为准。",
  };
}

function parseRewriteOutput(
  raw: string,
  fallbackTitle: string,
): Omit<NightShiftItemRewriteProposal, "model"> {
  const parsed = extractJsonObject(raw);
  if (!parsed || typeof parsed.prompt !== "string" || !parsed.prompt.trim()) {
    throw new Error("Neon Medium 未返回有效的改写提案，请重试或补充更具体的修改要求");
  }
  const title =
    typeof parsed.title === "string" && parsed.title.trim()
      ? cleanPlain(parsed.title).slice(0, 80)
      : cleanPlain(fallbackTitle).slice(0, 80);
  const prompt = cleanPlain(parsed.prompt);
  const changeSummary = cleanStringList(parsed.changeSummary, 5);
  const plainPreview =
    typeof parsed.plainPreview === "string" && parsed.plainPreview.trim()
      ? cleanPlain(parsed.plainPreview)
      : "已按你的要求更新该子任务的执行说明与验收标准。";
  return {
    title,
    prompt,
    changeSummary: changeSummary.length > 0 ? changeSummary : ["已将你的大白话修改意见整合进子任务提示词"],
    plainPreview,
  };
}

export class NightShiftTranslator {
  private readonly cachePath: string;
  private readonly model: string;
  private readonly invoke: NeonInvokeFn;
  private readonly maxCacheEntries: number;
  private readonly maxCacheBytes: number;
  private readonly cache: Record<string, CacheEntry>;
  private readonly inFlight = new Map<string, Promise<NightShiftItemExplanation>>();

  constructor(options: NightShiftTranslatorOptions = {}) {
    this.cachePath = options.cachePath ?? path.join(process.cwd(), "data", "nightshift-item-translations.json");
    this.model = options.model ?? DEFAULT_MODEL;
    this.invoke = options.invoke ?? defaultNeonInvoke;
    this.maxCacheEntries = options.maxCacheEntries ?? DEFAULT_CACHE_ENTRIES;
    this.maxCacheBytes = options.maxCacheBytes ?? DEFAULT_CACHE_BYTES;
    if (!Number.isSafeInteger(this.maxCacheEntries) || this.maxCacheEntries < 0 ||
        !Number.isSafeInteger(this.maxCacheBytes) || this.maxCacheBytes < 2) {
      throw new RangeError("缓存条数须为非负整数，字节上限须为至少 2 的整数");
    }
    this.cache = this.loadCache();
  }

  private loadCache(): Record<string, CacheEntry> {
    let cache: Record<string, CacheEntry>;
    let bytes: number;
    try {
      const raw = readFileSync(this.cachePath);
      bytes = raw.length;
      const parsed = JSON.parse(raw.toString("utf8").replace(/^\uFEFF/, ""));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
      cache = parsed;
    } catch {
      return {};
    }
    if (bytes > this.maxCacheBytes || Object.keys(cache).length > this.maxCacheEntries) {
      this.pruneCache(cache);
      this.saveCache(cache);
    }
    return cache;
  }

  private pruneCache(cache: Record<string, CacheEntry>) {
    const entries = Object.entries(cache).map(([key, entry]) => {
      const time = typeof entry?.createdAt === "string" ? Date.parse(entry.createdAt) : NaN;
      return { key, time: Number.isNaN(time) ? -Infinity : time };
    });
    // Stable sort preserves insertion order for ties. Walk newest first.
    entries.sort((a, b) => a.time - b.time);
    let bytes = 2; // Braces of the compact JSON object.
    let kept = 0;
    for (let i = entries.length - 1; i >= 0 && kept < this.maxCacheEntries; i--) {
      const { key } = entries[i];
      const size = Buffer.byteLength(JSON.stringify(key)) + 1 + Buffer.byteLength(JSON.stringify(cache[key]));
      const nextBytes = bytes + size + (kept ? 1 : 0);
      if (nextBytes > this.maxCacheBytes) break;
      bytes = nextBytes;
      kept++;
    }
    for (let i = 0; i < entries.length - kept; i++) delete cache[entries[i].key];
  }

  private saveCache(cache: Record<string, CacheEntry>) {
    const tmp = this.cachePath + "." + randomUUID() + ".tmp";
    mkdirSync(path.dirname(this.cachePath), { recursive: true });
    try {
      writeFileSync(tmp, JSON.stringify(cache), "utf8");
      renameWithRetry(tmp, this.cachePath);
    } finally {
      rmSync(tmp, { force: true });
    }
  }

  hashItem(title: string, prompt: string, shiftTitle = "", shiftGoal = ""): string {
    return explanationHash(this.model, explanationFields(title, prompt, shiftTitle, shiftGoal));
  }

  getCachedForShift(shift: NightShiftRecord): Record<string, NightShiftItemExplanation> {
    const result: Record<string, NightShiftItemExplanation> = {};
    for (const item of shift.items) {
      const promptHash = this.hashItem(item.title, item.prompt, shift.title, shift.goal);
      const hit = this.cache[promptHash];
      if (!hit) continue;
      result[item.id] = {
        oneLiner: hit.oneLiner,
        userImpact: hit.userImpact,
        acceptancePlain: hit.acceptancePlain,
        ...(hit.caution ? { caution: hit.caution } : {}),
        model: hit.model,
        cached: true,
        promptHash,
      };
    }
    return result;
  }

  async explainItem(input: ExplainNightShiftItemInput, signal?: AbortSignal): Promise<NightShiftItemExplanation> {
    const fields = explanationFields(input.itemTitle, input.itemPrompt, input.shiftTitle, input.shiftGoal);
    const { title: cleanTitle, prompt: cleanPrompt, shiftTitle: cleanShiftTitle, shiftGoal: cleanShiftGoal } = fields;
    if (!cleanPrompt) throw new Error("子任务内容为空，无需翻译");
    const promptHash = explanationHash(this.model, fields);

    if (!input.force && this.cache[promptHash]) {
      const hit = this.cache[promptHash];
      return {
        oneLiner: hit.oneLiner,
        userImpact: hit.userImpact,
        acceptancePlain: hit.acceptancePlain,
        ...(hit.caution ? { caution: hit.caution } : {}),
        model: hit.model,
        cached: true,
        promptHash,
      };
    }

    const pending = this.inFlight.get(promptHash);
    if (pending) return pending;

    const prompt = [
      "你是 Remio 过夜队列的「大白话翻译官」。请不要调用任何工具，直接把下面这条给 AI 工程师看的技术子任务提示词，翻译成产品老板/项目主人 5 秒就能听懂的简明中文大白话。",
      "要求：",
      "1. 不要堆砌代码类名、函数名或缩写，把技术动作翻译成「解决了什么痛点、改完后能看到什么效果」；",
      "2. 严格忠实于原文内容，不要编造原文没写的功能；",
      "3. 严禁使用中点符号（Unicode U+00B7）；",
      '4. 只输出纯 JSON：{"oneLiner": "一句话说清楚这一步是干嘛的（40字以内）", "userImpact": ["改完后的实际效果或变化1", "变化2"], "acceptancePlain": "大白话说明满足什么就算做好了", "caution": "可选：值得留意的风险或约束，没有可留空字符串"}。',
      "",
      cleanShiftTitle ? "所属过夜批次：" + cleanShiftTitle : "",
      cleanShiftGoal ? "过夜总目标参考：\n" + cleanShiftGoal : "",
      "子任务标题：" + cleanTitle,
      "子任务详细提示词：\n" + cleanPrompt.slice(0, 3500),
    ].filter(Boolean).join("\n");

    const job = (async (): Promise<NightShiftItemExplanation> => {
      const raw = await this.invoke(prompt, this.model, signal);
      const parsed = parseExplainOutput(raw);
      // A forced refresh is a new write even when timestamps tie.
      delete this.cache[promptHash];
      this.cache[promptHash] = {
        ...parsed,
        model: this.model,
        createdAt: new Date().toISOString(),
      };
      this.pruneCache(this.cache);
      try { this.saveCache(this.cache); } catch { /* Cache write failure should not block response. */ }
      return {
        ...parsed,
        model: this.model,
        cached: false,
        promptHash,
      };
    })();

    this.inFlight.set(promptHash, job);
    try {
      return await job;
    } finally {
      if (this.inFlight.get(promptHash) === job) this.inFlight.delete(promptHash);
    }
  }

  async rewriteItem(input: RewriteNightShiftItemInput, signal?: AbortSignal): Promise<NightShiftItemRewriteProposal> {
    const cleanTitle = sanitizeCardText(input.itemTitle.trim());
    const cleanPrompt = sanitizeCardText(input.itemPrompt.trim());
    const cleanRequest = sanitizeCardText(input.userRequest.trim());
    if (!cleanPrompt) throw new Error("原子任务提示词为空");
    if (!cleanRequest) throw new Error("请先输入你的大白话修改诉求");

    const cleanShiftTitle = sanitizeCardText(input.shiftTitle?.trim() ?? "");
    const cleanShiftGoal = sanitizeCardText(input.shiftGoal?.trim() ?? "").slice(0, 1000);
    const prompt = [
      "你是 Remio 过夜队列的「双向提示词改写助手」。请不要调用任何工具，直接把用户的「大白话修改诉求」精准融合进原技术子任务提示词里，输出一份可直接交给 Worker 执行的专业改写稿，供用户确认后替换。",
      "要求：",
      "1. 保留原提示词的结构风格、已有目标文件路径、约束边界与验收命令，除非用户的修改诉求明确要求变更或增删；",
      "2. 把用户的口语诉求准确转成清晰、无歧义、可验收的工程要求，不要偷工减料也不要过度发散；",
      "3. changeSummary 用 2 到 4 条大白话说明「相比原版具体改了哪几点」，方便用户快速核对；",
      "4. 严禁使用中点符号（Unicode U+00B7）；",
      '5. 只输出纯 JSON：{"title": "改写后的子任务标题（若无需改标题则沿用原标题）", "prompt": "改写后的完整专业子任务提示词", "changeSummary": ["白话改动点1", "白话改动点2"], "plainPreview": "一句话大白话概括改写后这个子任务要干什么"}。',
      "",
      cleanShiftTitle ? "所属过夜批次：" + cleanShiftTitle : "",
      cleanShiftGoal ? "过夜总目标上下文：\n" + cleanShiftGoal : "",
      "原任务标题：" + cleanTitle,
      "原任务提示词：\n" + cleanPrompt.slice(0, 4000),
      "",
      "用户的大白话修改诉求：\n" + cleanRequest.slice(0, 1500),
    ].filter(Boolean).join("\n");

    const raw = await this.invoke(prompt, this.model, signal);
    const parsed = parseRewriteOutput(raw, cleanTitle);
    return {
      ...parsed,
      model: this.model,
    };
  }
}
