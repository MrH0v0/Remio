import { existsSync } from "node:fs";
import type { AutoloopClient, AutoloopStateSnapshot } from "./autoloop-client.ts";
import { readUtf8 } from "./files.ts";
import type { CostAlertRecord } from "./types.ts";
import type { RemioStore } from "./store.ts";
import { defaultRulesPath } from "./workspace-sync.ts";

export type ProviderId = "openai" | "google" | "anthropic" | "other";

export interface ModelPricing {
  modelKey: string;
  displayName: string;
  provider: ProviderId;
  inputPerM: number;
  cachedPerM: number;
  outputPerM: number;
  inputIncludesCached: boolean;
  pricingNote: string;
}

export interface AgentMeta {
  id: string;
  name: string;
  use: string;
  model: string;
  online: boolean;
}

export interface UsageSummaryMetrics {
  runs: number;
  uncachedInputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cacheHitRate: number;
  apiCostUsd: number;
  directApiCostUsd: number;
  subscriptionApiValueUsd: number;
  avgCostPerRunUsd: number;
}

export interface ProviderUsageRow {
  provider: ProviderId;
  label: string;
  runs: number;
  uncachedInputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cacheHitRate: number;
  apiCostUsd: number;
  directApiCostUsd: number;
  subscriptionApiValueUsd: number;
  costShare: number;
  billingChannel: "API 实报" | "订阅等价" | "混合口径";
}

export interface AgentUsageRow {
  agentId: string;
  label: string;
  model: string;
  provider: ProviderId;
  providerLabel: string;
  online: boolean;
  runs: number;
  uncachedInputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cacheHitRate: number;
  apiCostUsd: number;
  costShare: number;
  avgCostPerRunUsd: number;
  costSource: "reported" | "estimated" | "mixed";
  pricing: {
    inputPerM: number;
    cachedPerM: number;
    outputPerM: number;
  };
}

export interface DailyUsagePoint {
  date: string;
  label: string;
  runs: number;
  totalTokens: number;
  apiCostUsd: number;
  byProvider: Record<ProviderId, number>;
}

export interface TopTaskUsageRow {
  key: string;
  title: string;
  subtitle: string;
  threadId: string | null;
  runs: number;
  totalTokens: number;
  apiCostUsd: number;
  costShare: number;
}

export interface UsageWindowReport {
  summary: UsageSummaryMetrics;
  byProvider: ProviderUsageRow[];
  byAgent: AgentUsageRow[];
  topTasks: TopTaskUsageRow[];
}

export interface PricingCatalogEntry {
  agentId: string;
  label: string;
  model: string;
  provider: ProviderId;
  providerLabel: string;
  inputPerM: number;
  cachedPerM: number;
  outputPerM: number;
  pricingNote: string;
}

export interface UsageAnalyticsResponse {
  connected: boolean;
  generatedAt: string;
  timezone: string;
  totalRunsAnalyzed: number;
  truncatedHistory: boolean;
  windows: {
    today: UsageWindowReport;
    week: UsageWindowReport;
    all: UsageWindowReport;
  };
  daily: DailyUsagePoint[];
  pricingCatalog: PricingCatalogEntry[];
  error?: string;
}

export const PROVIDER_LABELS: Record<ProviderId, string> = {
  openai: "OpenAI (GPT)",
  google: "Google (Gemini)",
  anthropic: "Anthropic (Claude)",
  other: "其他模型",
};

const MODEL_PRICING_LIST: { match: RegExp; pricing: ModelPricing }[] = [
  {
    match: /gpt-6\.3-astra|codex-astra/i,
    pricing: {
      modelKey: "gpt-6.3-astra",
      displayName: "GPT-6.3 Astra",
      provider: "openai",
      inputPerM: 8.0,
      cachedPerM: 0.4,
      outputPerM: 40.0,
      inputIncludesCached: true,
      pricingNote: "OpenAI 官方 API 标价（标准档）",
    },
  },
  {
    match: /gpt-6\.2-astra/i,
    pricing: {
      modelKey: "gpt-6.2-astra",
      displayName: "GPT-6.2 Astra",
      provider: "openai",
      inputPerM: 8.0,
      cachedPerM: 0.4,
      outputPerM: 40.0,
      inputIncludesCached: true,
      pricingNote: "OpenAI 官方 API 标价（标准档）",
    },
  },
  {
    match: /gpt-6\.2-sol|codex-sol/i,
    pricing: {
      modelKey: "gpt-6.2-sol",
      displayName: "GPT-6.2 Sol",
      provider: "openai",
      inputPerM: 2.0,
      cachedPerM: 0.1,
      outputPerM: 10.0,
      inputIncludesCached: true,
      pricingNote: "OpenAI 官方 API 标价（标准档）",
    },
  },
  {
    match: /gemini-4-neon|gemini-neon/i,
    pricing: {
      modelKey: "gemini-4-neon",
      displayName: "Gemini 4 Neon",
      provider: "google",
      inputPerM: 3.0,
      cachedPerM: 0.15,
      outputPerM: 15.0,
      inputIncludesCached: false,
      pricingNote: "Google Gemini 官方 API 标价",
    },
  },
  {
    match: /gemini-4-carbon|gemini-carbon/i,
    pricing: {
      modelKey: "gemini-4-carbon",
      displayName: "Gemini 4 Carbon",
      provider: "google",
      inputPerM: 4.0,
      cachedPerM: 0.2,
      outputPerM: 20.0,
      inputIncludesCached: false,
      pricingNote: "Google Gemini 官方 API 标价（2026-12 标准档）",
    },
  },
  {
    match: /claude-fable-5-2|claude-fable/i,
    pricing: {
      modelKey: "claude-fable-5-2",
      displayName: "Claude Fable 5.2",
      provider: "anthropic",
      inputPerM: 8.0,
      cachedPerM: 0.2,
      outputPerM: 40.0,
      inputIncludesCached: true,
      pricingNote: "Anthropic 官方 API 标价（优先采用实报费用）",
    },
  },
  {
    match: /claude-opus-5-5|claude-opus/i,
    pricing: {
      modelKey: "claude-opus-5-5",
      displayName: "Claude Opus 5.5",
      provider: "anthropic",
      inputPerM: 4.0,
      cachedPerM: 0.2,
      outputPerM: 20.0,
      inputIncludesCached: true,
      pricingNote: "Anthropic 官方 API 标价（优先采用实报费用）",
    },
  },
  {
    match: /claude-sonnet/i,
    pricing: {
      modelKey: "claude-sonnet-5-5",
      displayName: "Claude Sonnet 5.5",
      provider: "anthropic",
      inputPerM: 2.0,
      cachedPerM: 0.1,
      outputPerM: 10.0,
      inputIncludesCached: true,
      pricingNote: "Anthropic 官方 API 标价",
    },
  },
];

const DEFAULT_AGENT_LABELS: Record<string, string> = {
  "gemini-neon": "Gemini 4 Neon",
  "gemini-carbon": "Gemini 4 Carbon",
  "codex-astra": "GPT-6.3 Astra",
  "codex-astra-xhigh": "GPT-6.3 Astra (xhigh)",
  "codex-astra-max": "GPT-6.3 Astra (max)",
  "codex-sol": "GPT-6.2 Sol",
  "claude-opus": "Claude Opus 5.5",
  "claude-fable": "Claude Fable 5.2",
};

const FALLBACK_PRICING: ModelPricing = {
  modelKey: "unknown",
  displayName: "未知模型",
  provider: "other",
  inputPerM: 3.0,
  cachedPerM: 0.15,
  outputPerM: 15.0,
  inputIncludesCached: true,
  pricingNote: "通用估算标价",
};

export function resolveModelPricing(agentId: string, model?: string, adapter?: string): ModelPricing {
  const candidates = [model ?? "", agentId];
  for (const text of candidates) {
    if (!text) continue;
    for (const entry of MODEL_PRICING_LIST) {
      if (entry.match.test(text)) {
        const inputIncludesCached = adapter === "agy" ? false : entry.pricing.inputIncludesCached;
        return { ...entry.pricing, inputIncludesCached };
      }
    }
  }
  const byKey = (key: string) => MODEL_PRICING_LIST.find(entry => entry.pricing.modelKey === key)?.pricing ?? FALLBACK_PRICING;
  if (adapter === "agy" || /gemini/i.test(agentId + " " + (model ?? ""))) {
    return { ...byKey("gemini-4-neon"), inputIncludesCached: false };
  }
  if (adapter === "codex" || /codex|gpt/i.test(agentId + " " + (model ?? ""))) {
    return { ...byKey("gpt-6.3-astra"), inputIncludesCached: true };
  }
  if (adapter === "claude" || /claude/i.test(agentId + " " + (model ?? ""))) {
    return { ...byKey("claude-opus-5-5"), inputIncludesCached: true };
  }
  return FALLBACK_PRICING;
}

export interface NormalizedRunCost {
  id: number;
  agentId: string;
  rule: string;
  timestampMs: number;
  dateKey: string;
  pricing: ModelPricing;
  uncachedInputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  totalTokens: number;
  apiCostUsd: number;
  isDirectReported: boolean;
}

function safeNonNegative(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function roundUsd(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

export function isPaidAgent(agent: string): agent is "claude-opus" | "claude-fable" {
  return agent === "claude-opus" || agent === "claude-fable";
}

export function analyzePaidRunCost(agent: string, usage?: Record<string, unknown> | null, softLimitUsd?: number): CostAlertRecord[] {
  if (!isPaidAgent(agent) || !usage) return [];
  const input = safeNonNegative(usage.input ?? usage.input_tokens ?? usage.inputTokens);
  const output = safeNonNegative(usage.output ?? usage.output_tokens ?? usage.outputTokens);
  const writeField = usage.cache_write ?? usage.cache_creation_input_tokens ?? usage.cache_write_tokens ?? usage.cacheWriteTokens;
  const writes = safeNonNegative(writeField);
  const readField = usage.cache_read ?? usage.cache_read_input_tokens ?? usage.cache_read_tokens ?? usage.cacheReadTokens;
  const reads = safeNonNegative(readField ?? usage.cached);
  // The hub includes cache tokens in input/cached. Claude's split counters report fresh input separately.
  const aggregate = usage.input !== undefined && usage.cached !== undefined && readField === undefined && input >= reads + writes;
  const fresh = aggregate ? input - reads - writes : input;
  const totalInput = fresh + reads + writes;
  const pricing = resolveModelPricing(agent);
  const reported = safeNonNegative(usage.cost ?? usage.cost_usd ?? usage.total_cost_usd ?? usage.costUsd);
  const estimatedUsd = reported || ((fresh + 1.25 * writes) * pricing.inputPerM + reads * pricing.cachedPerM + output * pricing.outputPerM) / 1_000_000;
  const cacheHitPct = totalInput ? reads / totalInput * 100 : 0;
  const configured = softLimitUsd ?? Number(process.env.REMIO_PAID_SOFT_WARN_USD?.trim() || 3);
  const limit = Number.isFinite(configured) && configured >= 0 ? configured : 3;
  const alerts: CostAlertRecord[] = [];
  const metrics = { at: new Date().toISOString(), agent, estimatedUsd: roundUsd(estimatedUsd),
    ...(totalInput > 0 && { cacheHitPct }), ...(typeof writeField === "number" && { cacheWriteTokens: writes }) };
  if (estimatedUsd > 0 && estimatedUsd >= limit) {
    alerts.push({ ...metrics, kind: "budget_soft_limit", message: `本轮费用约 ${estimatedUsd.toFixed(2)} 美元，已达到 ${limit} 美元提醒线。` });
  }
  if (writes >= 100_000 && cacheHitPct < 20) {
    alerts.push({ ...metrics, kind: "cache_drop", message: `本轮缓存写入 ${writes} tokens，命中率 ${cacheHitPct.toFixed(2)}%。耗时超过 5 分钟的命令或中转站切换号池可能导致缓存重刷。` });
  }
  return alerts;
}

function dateKeyInTimezone(ms: number, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date(ms));
  } catch {
    return new Date(ms).toISOString().slice(0, 10);
  }
}

export function normalizeRunUsage(
  rawRun: Record<string, unknown>,
  agentMetaById: Map<string, AgentMeta>,
  timeZone: string,
): NormalizedRunCost | null {
  const id = typeof rawRun.id === "number" ? rawRun.id : -1;
  const agentId = typeof rawRun.agent === "string" && rawRun.agent.trim() ? rawRun.agent.trim() : "unknown";
  const rule = typeof rawRun.rule === "string" ? rawRun.rule : "";
  const usage = rawRun.usage && typeof rawRun.usage === "object" && !Array.isArray(rawRun.usage)
    ? (rawRun.usage as Record<string, unknown>)
    : null;
  if (!usage) return null;

  const rawInput = safeNonNegative(usage.input);
  const rawCached = safeNonNegative(usage.cached);
  const outputTokens = safeNonNegative(usage.output);
  const reportedCost = safeNonNegative(usage.cost);
  if (rawInput === 0 && rawCached === 0 && outputTokens === 0 && reportedCost === 0) return null;

  const meta = agentMetaById.get(agentId);
  const pricing = resolveModelPricing(agentId, meta?.model, meta?.use);

  let uncachedInputTokens: number;
  let cachedInputTokens: number;
  if (!pricing.inputIncludesCached || rawCached > rawInput) {
    // agy reports uncached input_tokens and cache_read_tokens separately.
    uncachedInputTokens = rawInput;
    cachedInputTokens = rawCached;
  } else {
    // Codex and Claude report total input including cached tokens.
    cachedInputTokens = rawCached;
    uncachedInputTokens = Math.max(0, rawInput - rawCached);
  }

  const totalTokens = uncachedInputTokens + cachedInputTokens + outputTokens;
  const estimatedCost =
    (uncachedInputTokens * pricing.inputPerM +
      cachedInputTokens * pricing.cachedPerM +
      outputTokens * pricing.outputPerM) /
    1_000_000;
  const isDirectReported = reportedCost > 0;
  const apiCostUsd = isDirectReported ? reportedCost : estimatedCost;

  const stamp =
    (typeof rawRun.finishedAt === "string" && rawRun.finishedAt) ||
    (typeof rawRun.createdAt === "string" && rawRun.createdAt) ||
    new Date().toISOString();
  const parsedMs = Date.parse(stamp);
  const timestampMs = Number.isFinite(parsedMs) ? parsedMs : Date.now();
  const dateKey = dateKeyInTimezone(timestampMs, timeZone);

  return {
    id,
    agentId,
    rule,
    timestampMs,
    dateKey,
    pricing,
    uncachedInputTokens,
    cachedInputTokens,
    outputTokens,
    totalTokens,
    apiCostUsd,
    isDirectReported,
  };
}

function readRulesAgentMeta(rulesPath = defaultRulesPath()): Map<string, AgentMeta> {
  const result = new Map<string, AgentMeta>();
  if (!existsSync(rulesPath)) return result;
  try {
    const parsed = JSON.parse(readUtf8(rulesPath)) as Record<string, unknown>;
    const agents = parsed.agents && typeof parsed.agents === "object" && !Array.isArray(parsed.agents)
      ? (parsed.agents as Record<string, Record<string, unknown>>)
      : {};
    for (const [id, entry] of Object.entries(agents)) {
      if (!entry || typeof entry !== "object") continue;
      result.set(id, {
        id,
        name: typeof entry.name === "string" && entry.name.trim() ? entry.name.trim() : (DEFAULT_AGENT_LABELS[id] ?? id),
        use: typeof entry.use === "string" ? entry.use : "",
        model: typeof entry.model === "string" ? entry.model : "",
        online: false,
      });
    }
  } catch {
    /* Ignore unreadable rules.json; state.agents still provides live metadata. */
  }
  return result;
}

function mergeAgentMeta(
  stateAgents: Record<string, unknown>[] | undefined,
  rulesPath?: string,
): Map<string, AgentMeta> {
  const map = readRulesAgentMeta(rulesPath);
  for (const item of stateAgents ?? []) {
    if (!item || typeof item !== "object") continue;
    const id = typeof item.id === "string" && item.id.trim() ? item.id.trim() : "";
    if (!id) continue;
    const prev = map.get(id);
    map.set(id, {
      id,
      name:
        typeof item.name === "string" && item.name.trim()
          ? item.name.trim()
          : (prev?.name ?? DEFAULT_AGENT_LABELS[id] ?? id),
      use: typeof item.use === "string" && item.use.trim() ? item.use.trim() : (prev?.use ?? ""),
      model: typeof item.model === "string" && item.model.trim() ? item.model.trim() : (prev?.model ?? ""),
      online: item.online === true,
    });
  }
  return map;
}

type TaskInfo = Pick<TopTaskUsageRow, "key" | "title" | "subtitle" | "threadId">;

function createTaskLookup(store?: RemioStore) {
  const tasks = new Map<string, TaskInfo>();
  const projectNames = new Map<string, string | undefined>();
  const shiftTitles = new Map<string, string | undefined>();
  let shifts: { id: string; title: string; projectId: string }[] | undefined;

  function projectName(id: string) {
    if (!projectNames.has(id)) projectNames.set(id, store?.getProject(id)?.name);
    return projectNames.get(id);
  }

  function remioTask(refId: string, store: RemioStore): TaskInfo {
    if (refId.startsWith("ns-")) {
      const prefix = refId.slice(3);
      shifts ??= store.listNightShifts().map(({ id, title, projectId }) => ({ id, title, projectId }));
      const shift = shifts.find(item => item.id.startsWith(prefix));
      if (shift) {
        return {
          key: "ns:" + shift.id,
          title: "过夜拆解：" + shift.title,
          subtitle: projectName(shift.projectId) ?? "Night Shift",
          threadId: null,
        };
      }
    }
    const thread = store.getThread(refId);
    if (thread) {
      const shiftId = thread.nightShiftId;
      if (shiftId && !shiftTitles.has(shiftId)) shiftTitles.set(shiftId, store.getNightShift(shiftId)?.title);
      return {
        key: "thread:" + thread.id,
        title: (thread.title || thread.prompt).slice(0, 64),
        subtitle: [projectName(thread.projectId), shiftId && shiftTitles.get(shiftId)].filter(Boolean).join(" / ") || "独立任务",
        threadId: thread.id,
      };
    }
    return {
      key: "remio:" + refId,
      title: "历史任务 " + refId.slice(0, 8),
      subtitle: "已清理记录",
      threadId: null,
    };
  }
  return (rule: string): TaskInfo => {
    const cleanRule = rule.trim() || "未命名规则";
    const refId = store && /^remio:([^:]+):(.+)$/.exec(cleanRule)?.[1];
    const key = refId ? "remio:" + refId : "rule:" + cleanRule;
    const cached = tasks.get(key);
    if (cached) return cached;

    const info = refId && store ? remioTask(refId, store) : {
      key, title: cleanRule.slice(0, 64), subtitle: "中台规则", threadId: null,
    };
    tasks.set(key, info);
    return info;
  };
}

function buildWindowReport(
  runs: NormalizedRunCost[],
  agentMetaById: Map<string, AgentMeta>,
  lookupTask: (rule: string) => TaskInfo,
): UsageWindowReport {
  let uncachedInputTokens = 0;
  let cachedInputTokens = 0;
  let outputTokens = 0;
  let apiCostUsd = 0;
  let directApiCostUsd = 0;
  let subscriptionApiValueUsd = 0;

  const providerMap = new Map<
    ProviderId,
    {
      runs: number;
      uncachedInputTokens: number;
      cachedInputTokens: number;
      outputTokens: number;
      apiCostUsd: number;
      directApiCostUsd: number;
      subscriptionApiValueUsd: number;
      hasReported: boolean;
      hasEstimated: boolean;
    }
  >();

  const agentMap = new Map<
    string,
    {
      pricing: ModelPricing;
      runs: number;
      uncachedInputTokens: number;
      cachedInputTokens: number;
      outputTokens: number;
      apiCostUsd: number;
      hasReported: boolean;
      hasEstimated: boolean;
    }
  >();

  const taskMap = new Map<
    string,
    { title: string; subtitle: string; threadId: string | null; runs: number; totalTokens: number; apiCostUsd: number }
  >();

  for (const run of runs) {
    uncachedInputTokens += run.uncachedInputTokens;
    cachedInputTokens += run.cachedInputTokens;
    outputTokens += run.outputTokens;
    apiCostUsd += run.apiCostUsd;
    if (run.isDirectReported) directApiCostUsd += run.apiCostUsd;
    else subscriptionApiValueUsd += run.apiCostUsd;

    const pKey = run.pricing.provider;
    const pAcc = providerMap.get(pKey) ?? {
      runs: 0,
      uncachedInputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      apiCostUsd: 0,
      directApiCostUsd: 0,
      subscriptionApiValueUsd: 0,
      hasReported: false,
      hasEstimated: false,
    };
    pAcc.runs += 1;
    pAcc.uncachedInputTokens += run.uncachedInputTokens;
    pAcc.cachedInputTokens += run.cachedInputTokens;
    pAcc.outputTokens += run.outputTokens;
    pAcc.apiCostUsd += run.apiCostUsd;
    if (run.isDirectReported) {
      pAcc.directApiCostUsd += run.apiCostUsd;
      pAcc.hasReported = true;
    } else {
      pAcc.subscriptionApiValueUsd += run.apiCostUsd;
      pAcc.hasEstimated = true;
    }
    providerMap.set(pKey, pAcc);

    const aAcc = agentMap.get(run.agentId) ?? {
      pricing: run.pricing,
      runs: 0,
      uncachedInputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      apiCostUsd: 0,
      hasReported: false,
      hasEstimated: false,
    };
    aAcc.runs += 1;
    aAcc.uncachedInputTokens += run.uncachedInputTokens;
    aAcc.cachedInputTokens += run.cachedInputTokens;
    aAcc.outputTokens += run.outputTokens;
    aAcc.apiCostUsd += run.apiCostUsd;
    if (run.isDirectReported) aAcc.hasReported = true;
    else aAcc.hasEstimated = true;
    agentMap.set(run.agentId, aAcc);

    const taskInfo = lookupTask(run.rule);
    const tAcc = taskMap.get(taskInfo.key) ?? {
      title: taskInfo.title,
      subtitle: taskInfo.subtitle,
      threadId: taskInfo.threadId,
      runs: 0,
      totalTokens: 0,
      apiCostUsd: 0,
    };
    tAcc.runs += 1;
    tAcc.totalTokens += run.totalTokens;
    tAcc.apiCostUsd += run.apiCostUsd;
    taskMap.set(taskInfo.key, tAcc);
  }

  const totalInput = uncachedInputTokens + cachedInputTokens;
  const totalTokens = totalInput + outputTokens;
  const cacheHitRate = totalInput > 0 ? cachedInputTokens / totalInput : 0;

  const byProvider: ProviderUsageRow[] = [...providerMap.entries()]
    .map(([provider, acc]) => {
      const pInput = acc.uncachedInputTokens + acc.cachedInputTokens;
      const pTotal = pInput + acc.outputTokens;
      const billingChannel: ProviderUsageRow["billingChannel"] =
        acc.hasReported && acc.hasEstimated ? "混合口径" : acc.hasReported ? "API 实报" : "订阅等价";
      return {
        provider,
        label: PROVIDER_LABELS[provider],
        runs: acc.runs,
        uncachedInputTokens: acc.uncachedInputTokens,
        cachedInputTokens: acc.cachedInputTokens,
        outputTokens: acc.outputTokens,
        totalTokens: pTotal,
        cacheHitRate: pInput > 0 ? acc.cachedInputTokens / pInput : 0,
        apiCostUsd: roundUsd(acc.apiCostUsd),
        directApiCostUsd: roundUsd(acc.directApiCostUsd),
        subscriptionApiValueUsd: roundUsd(acc.subscriptionApiValueUsd),
        costShare: apiCostUsd > 0 ? acc.apiCostUsd / apiCostUsd : 0,
        billingChannel,
      };
    })
    .sort((a, b) => b.apiCostUsd - a.apiCostUsd || b.totalTokens - a.totalTokens);

  const byAgent: AgentUsageRow[] = [...agentMap.entries()]
    .map(([agentId, acc]) => {
      const meta = agentMetaById.get(agentId);
      const aInput = acc.uncachedInputTokens + acc.cachedInputTokens;
      const aTotal = aInput + acc.outputTokens;
      const costSource: AgentUsageRow["costSource"] =
        acc.hasReported && acc.hasEstimated ? "mixed" : acc.hasReported ? "reported" : "estimated";
      return {
        agentId,
        label: DEFAULT_AGENT_LABELS[agentId] ?? meta?.name ?? agentId,
        model: meta?.model || acc.pricing.modelKey,
        provider: acc.pricing.provider,
        providerLabel: PROVIDER_LABELS[acc.pricing.provider],
        online: meta?.online ?? false,
        runs: acc.runs,
        uncachedInputTokens: acc.uncachedInputTokens,
        cachedInputTokens: acc.cachedInputTokens,
        outputTokens: acc.outputTokens,
        totalTokens: aTotal,
        cacheHitRate: aInput > 0 ? acc.cachedInputTokens / aInput : 0,
        apiCostUsd: roundUsd(acc.apiCostUsd),
        costShare: apiCostUsd > 0 ? acc.apiCostUsd / apiCostUsd : 0,
        avgCostPerRunUsd: acc.runs > 0 ? roundUsd(acc.apiCostUsd / acc.runs) : 0,
        costSource,
        pricing: {
          inputPerM: acc.pricing.inputPerM,
          cachedPerM: acc.pricing.cachedPerM,
          outputPerM: acc.pricing.outputPerM,
        },
      };
    })
    .sort((a, b) => b.apiCostUsd - a.apiCostUsd || b.totalTokens - a.totalTokens);

  const topTasks: TopTaskUsageRow[] = [...taskMap.entries()]
    .map(([key, acc]) => ({
      key,
      title: acc.title,
      subtitle: acc.subtitle,
      threadId: acc.threadId,
      runs: acc.runs,
      totalTokens: acc.totalTokens,
      apiCostUsd: roundUsd(acc.apiCostUsd),
      costShare: apiCostUsd > 0 ? acc.apiCostUsd / apiCostUsd : 0,
    }))
    .sort((a, b) => b.apiCostUsd - a.apiCostUsd || b.totalTokens - a.totalTokens)
    .slice(0, 6);

  return {
    summary: {
      runs: runs.length,
      uncachedInputTokens,
      cachedInputTokens,
      outputTokens,
      totalTokens,
      cacheHitRate,
      apiCostUsd: roundUsd(apiCostUsd),
      directApiCostUsd: roundUsd(directApiCostUsd),
      subscriptionApiValueUsd: roundUsd(subscriptionApiValueUsd),
      avgCostPerRunUsd: runs.length > 0 ? roundUsd(apiCostUsd / runs.length) : 0,
    },
    byProvider,
    byAgent,
    topTasks,
  };
}

export function buildUsageAnalyticsFromSnapshots(
  snapshots: AutoloopStateSnapshot[],
  options: { store?: RemioStore; rulesPath?: string; nowMs?: number; truncatedHistory?: boolean } = {},
): UsageAnalyticsResponse {
  const first = snapshots[0];
  const timeZone = (typeof first?.timezone === "string" && first.timezone.trim()) || "Asia/Shanghai";
  const nowMs = options.nowMs ?? (typeof first?.now === "string" && Number.isFinite(Date.parse(first.now)) ? Date.parse(first.now) : Date.now());
  const agentMetaById = mergeAgentMeta(first?.agents, options.rulesPath);

  const seenRunIds = new Set<number>();
  const normalized: NormalizedRunCost[] = [];
  for (const snap of snapshots) {
    for (const rawRun of snap.runs ?? []) {
      const id = typeof rawRun.id === "number" ? rawRun.id : null;
      if (id !== null) {
        if (seenRunIds.has(id)) continue;
        seenRunIds.add(id);
      }
      const item = normalizeRunUsage(rawRun, agentMetaById, timeZone);
      if (item) normalized.push(item);
    }
  }

  const recentDates: string[] = [];
  for (let offset = 6; offset >= 0; offset--) {
    const dayKey = dateKeyInTimezone(nowMs - offset * 86_400_000, timeZone);
    if (!recentDates.includes(dayKey)) recentDates.push(dayKey);
  }
  const todayKey = recentDates[recentDates.length - 1] ?? dateKeyInTimezone(nowMs, timeZone);
  const weekSet = new Set(recentDates);

  const todayRuns = normalized.filter(run => run.dateKey === todayKey);
  const weekRuns = normalized.filter(run => weekSet.has(run.dateKey));

  const dailyMap = new Map<string, DailyUsagePoint>();
  for (const date of recentDates) {
    dailyMap.set(date, {
      date,
      label: date.slice(5),
      runs: 0,
      totalTokens: 0,
      apiCostUsd: 0,
      byProvider: { openai: 0, google: 0, anthropic: 0, other: 0 },
    });
  }
  for (const run of weekRuns) {
    const point = dailyMap.get(run.dateKey);
    if (!point) continue;
    point.runs += 1;
    point.totalTokens += run.totalTokens;
    point.apiCostUsd = roundUsd(point.apiCostUsd + run.apiCostUsd);
    point.byProvider[run.pricing.provider] = roundUsd(point.byProvider[run.pricing.provider] + run.apiCostUsd);
  }

  const pricingCatalog: PricingCatalogEntry[] = [...agentMetaById.values()]
    .filter(meta => meta.id !== "remio-bridge" && meta.use !== "command")
    .map(meta => {
    const pricing = resolveModelPricing(meta.id, meta.model, meta.use);
    return {
      agentId: meta.id,
      label: DEFAULT_AGENT_LABELS[meta.id] ?? meta.name,
      model: meta.model || pricing.modelKey,
      provider: pricing.provider,
      providerLabel: PROVIDER_LABELS[pricing.provider],
      inputPerM: pricing.inputPerM,
      cachedPerM: pricing.cachedPerM,
      outputPerM: pricing.outputPerM,
      pricingNote: pricing.pricingNote,
    };
  });

  const lookupTask = createTaskLookup(options.store);
  return {
    connected: true,
    generatedAt: new Date(nowMs).toISOString(),
    timezone: timeZone,
    totalRunsAnalyzed: normalized.length,
    truncatedHistory: Boolean(options.truncatedHistory),
    windows: {
      today: buildWindowReport(todayRuns, agentMetaById, lookupTask),
      week: buildWindowReport(weekRuns, agentMetaById, lookupTask),
      all: buildWindowReport(normalized, agentMetaById, lookupTask),
    },
    daily: [...dailyMap.values()],
    pricingCatalog,
  };
}

export async function collectUsageAnalytics(
  client: AutoloopClient | null | undefined,
  options: { store?: RemioStore; rulesPath?: string; maxPages?: number; signal?: AbortSignal } = {},
): Promise<UsageAnalyticsResponse> {
  if (!client) {
    const lookupTask = createTaskLookup(options.store);
    return {
      connected: false,
      generatedAt: new Date().toISOString(),
      timezone: "Asia/Shanghai",
      totalRunsAnalyzed: 0,
      truncatedHistory: false,
      windows: {
        today: buildWindowReport([], new Map(), lookupTask),
        week: buildWindowReport([], new Map(), lookupTask),
        all: buildWindowReport([], new Map(), lookupTask),
      },
      daily: [],
      pricingCatalog: [],
      error: "自动化中台未连接",
    };
  }
  const maxPages = options.maxPages ?? 10;
  const snapshots: AutoloopStateSnapshot[] = [];
  let before: number | undefined;
  let truncatedHistory = false;
  for (let page = 0; page < maxPages; page++) {
    const snap = await client.getState(before, options.signal);
    snapshots.push(snap);
    const hasMore = snap.hasMore === true;
    const nextBefore = typeof snap.nextBefore === "number" ? snap.nextBefore : undefined;
    if (!hasMore || nextBefore === undefined || nextBefore === before) break;
    before = nextBefore;
    if (page === maxPages - 1) truncatedHistory = true;
  }
  return buildUsageAnalyticsFromSnapshots(snapshots, {
    store: options.store,
    rulesPath: options.rulesPath,
    truncatedHistory,
  });
}
