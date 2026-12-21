import type { AutoloopStateSnapshot, ProjectRecord, ThreadRecord } from "./types.ts";

export interface AgentView {
  key: string;
  name: string;
  online: boolean;
  detail: string;
}

export interface ChannelView {
  key: string;
  id: string;
  name: string;
  online: boolean;
  lastError: string | null;
}

export interface SpendingView {
  tokens: number | null;
  cost: number | null;
  runs: number | null;
}

export interface CardView {
  id: number | null;
  title: string;
  text: string;
  options: string[];
  status: string;
  agent: string;
  rule: string;
  kind: string;
  about: string;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function number(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function pick(record: Record<string, unknown>, keys: string[]): unknown {
  for (const key of keys) {
    if (record[key] !== undefined && record[key] !== null) return record[key];
  }
  return undefined;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function onlineOf(agent: Record<string, unknown>): boolean {
  const flag = pick(agent, ["online", "connected", "available", "healthy"]);
  if (typeof flag === "boolean") return flag;
  const status = text(pick(agent, ["status", "state"]));
  if (status) return /online|ready|idle|busy|active|ok/i.test(status);
  const seen = pick(agent, ["lastSeen", "last_seen", "lastActiveAt", "heartbeatAt", "updatedAt"]);
  if (typeof seen === "string") {
    const at = new Date(seen).getTime();
    return Number.isFinite(at) && Date.now() - at < 10 * 60_000;
  }
  return false;
}

export function readAgents(state: AutoloopStateSnapshot | undefined): AgentView[] {
  if (!state || !Array.isArray(state.agents)) return [];
  return state.agents
    .filter(item => {
      const record = asRecord(item);
      const id = record ? text(pick(record, ["id", "agent"])) : null;
      return id !== "remio-bridge";
    })
    .map((item, index) => {
      const record = asRecord(item) ?? {};
      const name =
        text(pick(record, ["name", "agent", "id", "model", "label"])) ?? "Agent " + (index + 1);
      const status = text(pick(record, ["status", "state", "model"])) ?? "";
      return { key: name + "-" + index, name, online: onlineOf(record), detail: status };
    });
}

export function readChannels(state: AutoloopStateSnapshot | undefined): ChannelView[] {
  if (!state || !Array.isArray(state.channels)) return [];
  return state.channels.map((item, index) => {
    const record = asRecord(item) ?? {};
    const id = text(pick(record, ["id", "channel"])) ?? "channel-" + (index + 1);
    const name = text(pick(record, ["name", "label", "id"])) ?? id;
    const failure = asRecord(record.lastFailure);
    const lastError = failure ? text(failure.error) : null;
    return { key: id + "-" + index, id, name, online: onlineOf(record), lastError };
  });
}

function bucketValue(value: unknown, key: string): SpendingView {
  const record = asRecord(value);
  if (record) {
    const tokensDirect = number(pick(record, ["tokens", "totalTokens", "tokensTotal", "tokenCount"]));
    const input = number(pick(record, ["input", "inputTokens", "promptTokens", "tokensIn"]));
    const output = number(pick(record, ["output", "outputTokens", "completionTokens", "tokensOut"]));
    const cached = number(pick(record, ["cached", "cachedTokens"]));
    const usage = asRecord(record.usage);
    const usageTokens = usage
      ? (number(usage.input) ?? 0) + (number(usage.output) ?? 0)
      : null;
    const computedTokens =
      tokensDirect ??
      (input !== null || output !== null ? (input ?? 0) + (output ?? 0) : null) ??
      (usageTokens !== null && usageTokens > 0 ? usageTokens : null) ??
      (cached !== null && cached > 0 ? cached : null);
    return {
      tokens: computedTokens,
      cost: number(pick(record, ["cost", "costUsd", "usd", "spend", "amount", "totalCost"])),
      runs: number(pick(record, ["rounds", "runs", "calls", "requests", "invocations", "count", "doneToday", "done"])),
    };
  }
  const scalar = number(value);
  if (scalar === null) return { tokens: null, cost: null, runs: null };
  if (/token/i.test(key)) return { tokens: scalar, cost: null, runs: null };
  if (/run|round|call|request/i.test(key)) return { tokens: null, cost: null, runs: scalar };
  return { tokens: null, cost: scalar, runs: null };
}

export function readSpending(state: AutoloopStateSnapshot | undefined): { today: SpendingView; week: SpendingView } {
  const empty: SpendingView = { tokens: null, cost: null, runs: null };
  if (!state) return { today: empty, week: empty };
  const spending = asRecord(state.spending) ?? {};
  let today: SpendingView = empty;
  let week: SpendingView = empty;
  for (const [key, value] of Object.entries(spending)) {
    if (/today|24h|day$/i.test(key)) today = bucketValue(value, key);
    else if (/7d|week|seven|last7/i.test(key)) week = bucketValue(value, key);
  }
  const totalsRecord = asRecord(state.totals);
  if (totalsRecord) {
    const totals = bucketValue(totalsRecord, "totals");
    if (today.tokens === null) today = { ...today, tokens: totals.tokens };
    if (week.tokens === null) week = { ...week, tokens: totals.tokens };
  }
  return { today, week };
}

function cardOptions(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map(option => {
      if (typeof option === "string") return option;
      const record = asRecord(option);
      return record ? text(pick(record, ["label", "text", "title", "value", "name"])) : null;
    })
    .filter((option): option is string => Boolean(option));
}

const SETTLED_CARD_STATES = new Set(["decided", "answered", "done", "resolved", "closed", "cancelled", "expired"]);

export function readCards(state: AutoloopStateSnapshot | undefined): CardView[] {
  if (!state || !Array.isArray(state.cards)) return [];
  return state.cards
    .map(item => {
      const record = asRecord(item) ?? {};
      const id = number(pick(record, ["id", "cardId", "card_id"]));
      return {
        id,
        title: text(pick(record, ["title", "question", "summary", "name"])) ?? "待处理卡片",
        text: text(pick(record, ["text", "detail", "body", "message", "prompt"])) ?? "",
        options: cardOptions(pick(record, ["options", "choices", "actions"])),
        status: text(pick(record, ["status", "state"])) ?? "",
        agent: text(pick(record, ["agent", "assignee", "group"])) ?? "",
        rule: text(pick(record, ["rule", "source"])) ?? "",
        kind: text(pick(record, ["kind"])) ?? "",
        about: text(pick(record, ["about"])) ?? "",
      };
    })
    .filter(card => !SETTLED_CARD_STATES.has(card.status.trim().toLowerCase()));
}

export interface HumanizedCard {
  title: string;
  stageLabel: string | null;
  statusLabel: string;
  sourceLabel: string;
  sourceThreadId: string | null;
  plainSummary: string;
  actionHint: string | null;
  rawDetail: string | null;
  needsAiFallback: boolean;
}

const STAGE_LABELS: Record<string, string> = {
  plan: "Neon 规划",
  carbon_scan: "Carbon 预扫描",
  supervise: "督工检查",
  review: "红队审查",
  "gemini-neon": "Gemini 4 Neon",
  "gemini-carbon": "Gemini 4 Carbon",
  "codex-astra": "GPT-6.3 Astra",
  "codex-astra-xhigh": "GPT-6.3 Astra (xhigh)",
  "codex-astra-max": "GPT-6.3 Astra (max)",
  "codex-sol": "GPT-6.2 Sol",
  "claude-opus": "Claude Opus 5.5",
  "claude-fable": "Claude Fable 5.2",
};

const CARD_STATUS_LABELS: Record<string, string> = {
  open: "待处理",
  pending: "待处理",
  decided: "已作答",
  answered: "已处理",
  resolved: "已关闭",
  done: "已完成",
  closed: "已关闭",
};

function friendlyStatus(status: string): string {
  return CARD_STATUS_LABELS[status.toLowerCase()] ?? status;
}

function stripMarkdownBold(value: string): string {
  return value.replace(/\*\*([^*\n]+)\*\*/g, "$1");
}

function resolveCardSource(
  card: CardView,
  threads: ThreadRecord[],
  projects: ProjectRecord[],
): {
  matchedThread: ThreadRecord | null;
  stageFromRule: string | null;
  sourceLabel: string;
} {
  const projectById = new Map(projects.map(project => [project.id, project.name]));
  const ruleMatch =
    /^remio:([^:]+):(.+)$/.exec(card.rule.trim()) ??
    /^remio:([^:]+):(.+)$/.exec(card.title.trim());

  let matchedThread: ThreadRecord | null = null;
  let stageFromRule: string | null = null;
  if (ruleMatch) {
    const [, threadId, suffix] = ruleMatch;
    matchedThread = threads.find(item => item.id === threadId) ?? null;
    stageFromRule = STAGE_LABELS[suffix] ?? suffix;
  }
  if (!matchedThread && card.id !== null) {
    matchedThread = threads.find(item => item.pendingCardId === card.id) ?? null;
  }
  if (!matchedThread && card.about) {
    const aboutThread = /Remio\s*线程\s+([0-9a-f-]{8,36})/i.exec(card.about);
    if (aboutThread) {
      matchedThread = threads.find(item => item.id === aboutThread[1] || item.id.startsWith(aboutThread[1])) ?? null;
    }
  }
  if (!matchedThread && card.title) {
    const bracketTitle = /^\[(?:计划审批|人工介入|远程合并确认|合并确认)\]\s*(.+)$/.exec(card.title.trim());
    if (bracketTitle) {
      const target = bracketTitle[1].trim();
      matchedThread = threads.find(item => item.title.trim() === target) ?? null;
    }
  }

  if (matchedThread) {
    const projectName = projectById.get(matchedThread.projectId);
    const threadName = (matchedThread.title || matchedThread.prompt).slice(0, 48);
    const parts = [projectName, threadName].filter(Boolean);
    return {
      matchedThread,
      stageFromRule,
      sourceLabel: parts.join(" / "),
    };
  }

  if (ruleMatch) {
    const [, threadId] = ruleMatch;
    const label = threadId.startsWith("ns-") ? "过夜队列规划 " + threadId.slice(3, 11) : "任务 " + threadId.slice(0, 8);
    return { matchedThread: null, stageFromRule, sourceLabel: label };
  }

  const projectInBody = /\*{0,2}项目\*{0,2}[：:]\s*([^\n（(]+)/.exec(card.text)?.[1]?.trim();
  if (card.rule) {
    const label = projectInBody ? card.rule + " / " + projectInBody : card.rule;
    return { matchedThread: null, stageFromRule: null, sourceLabel: label };
  }
  if (projectInBody) {
    return { matchedThread: null, stageFromRule: null, sourceLabel: projectInBody };
  }
  return { matchedThread: null, stageFromRule: null, sourceLabel: "中台系统" };
}

export function humanizeCard(
  card: CardView,
  threads: ThreadRecord[] = [],
  projects: ProjectRecord[] = [],
): HumanizedCard {
  const { matchedThread, stageFromRule, sourceLabel } = resolveCardSource(card, threads, projects);
  let title = card.title;
  let stageLabel: string | null = stageFromRule ?? (card.agent ? (STAGE_LABELS[card.agent] ?? card.agent) : null);

  const remioTitleRule = /^remio:([^:]+):(.+)$/.exec(card.title.trim());
  if (remioTitleRule) {
    const [, threadId, suffix] = remioTitleRule;
    title = matchedThread ? (matchedThread.title || matchedThread.prompt).slice(0, 60) : "任务 " + threadId.slice(0, 8);
    stageLabel = STAGE_LABELS[suffix] ?? suffix;
  }

  const raw = card.text.trim();
  const cleanText = stripMarkdownBold(raw);
  const statusLabel = friendlyStatus(card.status);
  const base = {
    title,
    stageLabel,
    statusLabel,
    sourceLabel,
    sourceThreadId: matchedThread?.id ?? null,
  };
  if (!raw) {
    return { ...base, plainSummary: "", actionHint: null, rawDetail: null, needsAiFallback: false };
  }

  const retryCount = /连续\s*(\d+)\s*次/.exec(raw)?.[1];
  const nextRetry = /(\d{2}:\d{2})\s*会自动重试/.exec(raw)?.[1];
  const retryTail = nextRetry ? "（如果不手动处理，系统会在 " + nextRetry + " 自动再试一次）" : "";
  const countPrefix = retryCount ? "已连续失败 " + retryCount + " 次，" : "";

  // URL 里的代理主机名或 OAuth 路径不能单独说明故障原因。
  const diagnostic = raw.replace(/https?:\/\/[^\s"<>]+/gi, "");
  const rateLimitStatus = /\b(?:HTTP(?:\/\d+(?:\.\d+)?)?|status|code)[\s:=]+429\b|\b429\s+too many requests\b/i.test(diagnostic);
  const authFailure = /\b(?:401|403|unauthorized|forbidden)\b|invalid api.?key|token expired|分组已删除|not logged in|登录态(?:已)?过期|登录失效|登录过期|未登录/i.test(diagnostic);
  const transportFailure = /\b(?:EOF|ECONNRESET|ETIMEDOUT|ECONNREFUSED)\b|connection reset|timed out|context deadline exceeded|fetch failed|连不上/i.test(diagnostic);
  const networkFailure = transportFailure || (!authFailure && /TLS|timeout|network|proxy|超时/i.test(diagnostic));

  const isHumanAskCard =
    card.kind === "ask" &&
    !retryCount &&
    !authFailure && !transportFailure && !rateLimitStatus &&
    !(networkFailure && /fail|error|断连|失败|oauth2?\/|userinfo/i.test(raw)) &&
    !/连续\s*\d+\s*次自动处理|HTTP\s*(?:401|403)|api.?key|分组已删除|selected model|model_not_found/i.test(raw);
  if (isHumanAskCard) {
    return {
      ...base,
      plainSummary: cleanText,
      actionHint: null,
      rawDetail: null,
      needsAiFallback: false,
    };
  }

  const modelMatch =
    /selected model\s*\(([^)]+)\)/i.exec(raw) ??
    /model\s*["'`]([^"'`]+)["'`]\s*(?:is not available|not found|does not exist)/i.exec(raw);

  if (/not available for this group|not have access to it|selected model|model_not_found|does not exist/i.test(raw)) {
    const modelName = modelMatch?.[1];
    return {
      ...base,
      plainSummary:
        countPrefix +
        (modelName ? "模型 " + modelName + " 当前不可用或没有访问权限。" : "当前所选模型不可用或没有访问权限。") +
        "这通常是中转站当前分组未开启该模型，或 CC Switch 切到了不含该模型的密钥。",
      actionHint: "去中转站或 CC Switch 切回可用分组/密钥后，点下方「已处理」即可继续" + retryTail + "。",
      rawDetail: raw,
      needsAiFallback: false,
    };
  }

  const rateLimitMessage = /\brate[ _-]?limit(?:ed|ing)?(?:[ _-]exceeded)?\b|\btoo many requests\b|\bquota[ _-]exceeded\b|\binsufficient[ _-](?:quota|balance)\b|限流|(?:余额|额度)不足/i.test(diagnostic);
  if (rateLimitStatus || rateLimitMessage) {
    return {
      ...base,
      plainSummary: countPrefix + "模型接口返回限流或余额/额度不足，当前请求被上游拦截。",
      actionHint: "请检查中转余额、账号配额或切一个可用渠道，处理好后点「已处理」" + retryTail + "。",
      rawDetail: raw,
      needsAiFallback: false,
    };
  }

  if (networkFailure) {
    return {
      ...base,
      plainSummary: countPrefix + "代理或网络瞬态断连，当前步骤未能收到响应。",
      actionHint: "请检查代理与网络连接，恢复后点「已处理」重试" + retryTail + "。",
      rawDetail: raw,
      needsAiFallback: false,
    };
  }

  if (authFailure || /api.?key|oauth|登录态|重新登录|需要登录|auth login/i.test(raw)) {
    return {
      ...base,
      plainSummary: countPrefix + "模型鉴权失败，可能是 API Key 失效、所属分组被删除，或本机 CLI 登录态过期。",
      actionHint: "请重新检查密钥配置或完成登录，再点下方「已处理」继续" + retryTail + "。",
      rawDetail: raw,
      needsAiFallback: false,
    };
  }

  if (/命令行太长|32767/.test(raw)) {
    return {
      ...base,
      plainSummary: countPrefix + "传给子进程的提示词超出了 Windows 命令行长度上限。",
      actionHint: "需要精简提示词或改用文件传参后重新派发该步骤。",
      rawDetail: raw,
      needsAiFallback: false,
    };
  }

  if (/没有返回文字|empty response/i.test(raw)) {
    return {
      ...base,
      plainSummary: countPrefix + "模型本轮提前退出且没有输出内容，常见于上游临时波动或无头工具权限受限。",
      actionHint: "可直接点下方「已处理」触发重试，若反复出现可点开下方原始信息排查" + retryTail + "。",
      rawDetail: raw,
      needsAiFallback: false,
    };
  }

  if (/接单程序没连上/.test(raw)) {
    return {
      ...base,
      plainSummary: "本机 agent-autoloop 执行器暂时与中台断开连接，任务目前排队等待接单。",
      actionHint: "请确认中台服务正在运行，恢复连接后会自动接续处理。",
      rawDetail: raw,
      needsAiFallback: false,
    };
  }

  if (/连续\s*\d+\s*次自动处理没跑完/.test(raw)) {
    return {
      ...base,
      plainSummary: "该后台步骤" + countPrefix + "系统已暂缓执行等待你确认原因。",
      actionHint: "可展开下方原始信息核对具体报错，排除问题后点「已处理」继续" + retryTail + "。",
      rawDetail: raw,
      needsAiFallback: true,
    };
  }

  const looksTechnicalEnglish = /[A-Za-z]{4,}.*(?:error|fail|exception|fatal|invalid|denied|refused|code\s+\d+)/i.test(raw);
  return {
    ...base,
    plainSummary: cleanText,
    actionHint: null,
    rawDetail: looksTechnicalEnglish ? raw : null,
    needsAiFallback: looksTechnicalEnglish,
  };
}

export function runsToday(state: AutoloopStateSnapshot | undefined): number {
  if (!state || !Array.isArray(state.runs)) return 0;
  return state.runs.length;
}
