import type {
  AgentId,
  DiffReviewComment,
  ModelPreference,
  NightShiftItemStatus,
  NightShiftRecord,
  NightShiftStatus,
  ReviewAgentId,
  ReviewFinding,
  ThreadRecord,
  ThreadStatus,
  TimelineEvent,
} from "./types";

export type InspectorTab = "diff" | "proofs" | "autoloop";
export type SidebarFilter = "action" | "active" | "all";

const AGENT_LABELS: Record<AgentId, string> = {
  "gemini-neon": "Neon",
  "gemini-carbon": "Carbon",
  "codex-astra": "Astra",
  "codex-astra-xhigh": "Astra XHigh",
  "codex-astra-max": "Astra Max",
  "codex-sol": "Sol",
  "claude-opus": "Opus 5.5",
  "claude-fable": "Fable 5.2",
};

export function agentLabel(agent: AgentId | null | undefined): string {
  return agent ? AGENT_LABELS[agent] ?? agent : "未分配";
}

export function agentInitial(agent: AgentId | null | undefined): string {
  switch (agent) {
    case "gemini-neon":
      return "N";
    case "gemini-carbon":
      return "C";
    case "codex-astra":
    case "codex-astra-xhigh":
    case "codex-astra-max":
      return "A";
    case "codex-sol":
      return "S";
    case "claude-opus":
      return "O";
    case "claude-fable":
      return "F";
    default:
      return "?";
  }
}

export type Tone = "active" | "waiting" | "ready" | "archived" | "error" | "muted";

export interface StatusMeta {
  label: string;
  tone: Tone;
  spinning: boolean;
}

const STATUS_META: Record<ThreadStatus, StatusMeta> = {
  queued: { label: "排队中", tone: "active", spinning: true },
  planning: { label: "Neon 规划中", tone: "active", spinning: true },
  awaiting_approval: { label: "待你批准计划", tone: "waiting", spinning: false },
  executing: { label: "Worker 施工中", tone: "active", spinning: true },
  supervising: { label: "督工检查中", tone: "active", spinning: true },
  blocked_on_human: { label: "等待你的答复", tone: "waiting", spinning: false },
  verifying: { label: "pstack 验收中", tone: "active", spinning: true },
  reviewing: { label: "红队审查中", tone: "active", spinning: true },
  ready_to_merge: { label: "待合并", tone: "ready", spinning: false },
  merged: { label: "已合并", tone: "archived", spinning: false },
  discarded: { label: "已丢弃", tone: "muted", spinning: false },
  failed: { label: "失败", tone: "error", spinning: false },
};

export function statusMeta(status: ThreadStatus, activeAgent?: AgentId | null): StatusMeta {
  if (status === "planning" && activeAgent === "gemini-carbon") {
    return { label: "Carbon 预扫描中", tone: "active", spinning: true };
  }
  return STATUS_META[status] ?? { label: status, tone: "muted", spinning: false };
}

const NIGHT_SHIFT_STATUS_META: Record<NightShiftStatus, StatusMeta> = {
  planning: { label: "Neon 拆解中", tone: "active", spinning: true },
  awaiting_approval: { label: "待你审队列", tone: "waiting", spinning: false },
  running: { label: "过夜运行中", tone: "active", spinning: true },
  paused: { label: "已暂停", tone: "waiting", spinning: false },
  completed: { label: "已跑完待合并", tone: "ready", spinning: false },
  merged: { label: "已合并", tone: "archived", spinning: false },
  discarded: { label: "已丢弃", tone: "muted", spinning: false },
  failed: { label: "失败", tone: "error", spinning: false },
};

export function nightShiftStatusMeta(status: NightShiftStatus): StatusMeta {
  return NIGHT_SHIFT_STATUS_META[status] ?? { label: status, tone: "muted", spinning: false };
}

const NIGHT_SHIFT_ITEM_META: Record<NightShiftItemStatus, StatusMeta> = {
  pending: { label: "待执行", tone: "muted", spinning: false },
  running: { label: "执行中", tone: "active", spinning: true },
  completed: { label: "已完成", tone: "ready", spinning: false },
  merge_conflict: { label: "待合并冲突", tone: "waiting", spinning: false },
  failed: { label: "失败", tone: "error", spinning: false },
  skipped: { label: "已跳过", tone: "muted", spinning: false },
};

export function nightShiftItemMeta(status: NightShiftItemStatus): StatusMeta {
  return NIGHT_SHIFT_ITEM_META[status] ?? { label: status, tone: "muted", spinning: false };
}

export function nightShiftProgress(shift: NightShiftRecord): { done: number; total: number } {
  const done = shift.items.filter(item => item.status === "completed").length;
  return { done, total: shift.items.length };
}

/** Item list is editable while the queue is not running and not closed (mirrors server updateNightShift). */
export function canEditNightShiftItems(status: NightShiftStatus): boolean {
  return status === "awaiting_approval" || status === "paused" || status === "completed" || status === "failed";
}

export function canMergeNightShift(shift: NightShiftRecord): boolean {
  const hasCompleted = shift.items.some(item => item.status === "completed");
  return hasCompleted && (shift.status === "paused" || shift.status === "completed" || shift.status === "failed");
}

export function canDiscardNightShift(status: NightShiftStatus): boolean {
  return status === "awaiting_approval" || status === "paused" || status === "completed" || status === "failed";
}

export function nightShiftItemModelLabel(itemModel: ModelPreference, defaultModel: ModelPreference): string {
  if (itemModel !== "auto") return agentLabel(itemModel);
  if (defaultModel === "auto") return "自动路由（Astra 全栈）";
  return "跟随默认（" + agentLabel(defaultModel) + "）";
}

export const MODEL_OPTIONS: { value: ModelPreference; label: string }[] = [
  { value: "auto", label: "自动路由（Astra 全栈）" },
  { value: "codex-astra", label: "Astra" },
  { value: "codex-astra-xhigh", label: "Astra XHigh" },
  { value: "codex-astra-max", label: "Astra Max" },
  { value: "codex-sol", label: "Sol" },
  { value: "gemini-carbon", label: "Carbon" },
  { value: "claude-opus", label: "Opus 5.5（手动备用）" },
  { value: "claude-fable", label: "Fable 5.2（手动备用）" },
];

export const REVIEW_AGENT_OPTIONS: { value: ReviewAgentId; label: string }[] = [
  { value: "gemini-neon", label: "Neon（默认）" },
  { value: "codex-astra-max", label: "Astra Max（深度对抗）" },
];

export function reviewAgentLabel(agent?: ReviewAgentId | null): string {
  return agent ? agentLabel(agent) : "Neon";
}

/** Platform modifier label for keyboard hints (Ctrl on Windows/Linux, ⌘ on macOS). */
export const MOD_KEY =
  typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent) ? "⌘" : "Ctrl";

export function modelLabel(model: ModelPreference): string {
  return model === "auto" ? "自动路由" : agentLabel(model);
}

export function isActiveStatus(status: ThreadStatus): boolean {
  return ["queued", "planning", "executing", "supervising", "verifying", "reviewing"].includes(status);
}

export function needsHumanAttention(status: ThreadStatus): boolean {
  return status === "awaiting_approval" || status === "blocked_on_human";
}

export function needsActionAttention(status: ThreadStatus): boolean {
  return needsHumanAttention(status) || status === "ready_to_merge";
}

export function nightShiftNeedsAction(status: NightShiftStatus): boolean {
  return status === "awaiting_approval" || status === "paused" || status === "completed" || status === "failed";
}

/** First letter or digit of a project name (skips leading symbols), uppercased for Latin scripts. */
export function projectInitial(name: string): string {
  const match = /[\p{L}\p{N}]/u.exec(name);
  if (match) return match[0].toUpperCase();
  return Array.from(name.trim())[0] ?? "#";
}

export const PROJECT_SWATCH_COUNT = 8;

/** Deterministic Studio palette slot for a project (FNV-1a over a stable key). */
export function projectSwatch(key: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) % PROJECT_SWATCH_COUNT;
}

export function relativeTime(iso: string | null | undefined): string {
  if (!iso) return "";
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return "";
  const seconds = Math.max(0, Math.round((Date.now() - then) / 1000));
  if (seconds < 45) return "刚刚";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return minutes + " 分钟前";
  const hours = Math.round(minutes / 60);
  if (hours < 24) return hours + " 小时前";
  const days = Math.round(hours / 24);
  if (days < 7) return days + " 天前";
  return formatShortDate(iso);
}

export function formatShortDate(iso: string | null | undefined): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return String(date.getMonth() + 1).padStart(2, "0") + "-" + String(date.getDate()).padStart(2, "0");
}

export function formatClock(iso: string | null | undefined): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return String(date.getHours()).padStart(2, "0") + ":" + String(date.getMinutes()).padStart(2, "0");
}

export function compactNumber(value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "0";
  if (Math.abs(value) >= 1_000_000) return (value / 1_000_000).toFixed(value >= 10_000_000 ? 0 : 1) + "M";
  if (Math.abs(value) >= 1_000) return (value / 1_000).toFixed(value >= 10_000 ? 0 : 1) + "K";
  return String(Math.round(value));
}

export function prettyJson(text: string | undefined): string {
  if (!text) return "";
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

export function parseDetail<T>(text: string | undefined): T | null {
  if (!text) return null;
  try {
    const value = JSON.parse(text) as T;
    return value && typeof value === "object" ? value : null;
  } catch {
    return null;
  }
}

export interface PipelineStage {
  label: string;
  state: "done" | "active" | "waiting" | "failed";
}

const STAGE_LABELS = ["Neon 规划", "Worker 施工", "督工检查", "pstack 验收", "红队审查"];

function timelineProgress(thread: ThreadRecord): number {
  const kinds = new Set(thread.timeline.map(event => event.kind));
  let done = 0;
  if (thread.mandate || kinds.has("mandate")) done = 1;
  if (kinds.has("worker_round")) done = 2;
  if (kinds.has("supervisor")) done = 3;
  if (thread.lastSnapshot?.verifyExitCode !== null && thread.lastSnapshot?.verifyExitCode !== undefined) done = 4;
  if (kinds.has("verify")) done = Math.max(done, 4);
  if (thread.lastReview || kinds.has("review")) done = 5;
  return done;
}

export function pipelineStages(thread: ThreadRecord): PipelineStage[] {
  const status = thread.status;
  let done = 0;
  let active = -1;
  let failed = -1;

  switch (status) {
    case "queued":
    case "planning":
      active = 0;
      break;
    case "awaiting_approval":
      done = 1;
      break;
    case "executing":
      done = 1;
      active = 1;
      break;
    case "supervising":
      done = 2;
      active = 2;
      break;
    case "blocked_on_human":
      done = timelineProgress(thread);
      break;
    case "verifying":
      done = 3;
      active = 3;
      break;
    case "reviewing":
      done = 4;
      active = 4;
      break;
    case "ready_to_merge":
    case "merged":
      done = 5;
      break;
    case "discarded":
      done = timelineProgress(thread);
      break;
    case "failed": {
      done = timelineProgress(thread);
      failed = Math.min(done, 4);
      break;
    }
    default:
      break;
  }

  return STAGE_LABELS.map((label, index) => {
    if (failed >= 0 && index === failed) return { label, state: "failed" };
    if (index < done) return { label, state: "done" };
    if (index === active) return { label, state: "active" };
    return { label, state: "waiting" };
  });
}

const SUPERVISOR_LABELS: Record<string, string> = {
  continue: "催干继续",
  steer: "现场纠偏",
  switch_agent: "临场换将",
  ask_human: "升级问人",
  proceed_verify: "放行验收",
};

export function supervisorLabel(action: string | null | undefined): string {
  return action ? SUPERVISOR_LABELS[action] ?? action : "督工决策";
}

export function supervisorTone(action: string | null | undefined): string {
  switch (action) {
    case "continue":
      return "active";
    case "steer":
      return "waiting";
    case "switch_agent":
      return "error";
    case "ask_human":
      return "waiting";
    case "proceed_verify":
      return "ready";
    default:
      return "muted";
  }
}

export const REVIEW_LEVEL_LABELS: Record<string, string> = {
  blocking: "阻塞项",
  suggestion: "建议项",
};

export interface HumanQuestionShape {
  title: string;
  text: string;
  options: string[];
}

export function humanQuestionOf(event: TimelineEvent | null): HumanQuestionShape | null {
  if (!event) return null;
  const parsed = parseDetail<Partial<HumanQuestionShape>>(event.detail);
  if (parsed && (parsed.title || parsed.text || parsed.options)) {
    return {
      title: parsed.title ?? event.title,
      text: parsed.text ?? event.summary,
      options: Array.isArray(parsed.options) ? parsed.options.filter((item): item is string => typeof item === "string") : [],
    };
  }
  return { title: event.title, text: event.summary, options: [] };
}

export function latestHumanCard(thread: ThreadRecord): TimelineEvent | null {
  for (let i = thread.timeline.length - 1; i >= 0; i--) {
    if (thread.timeline[i].kind === "human_card") return thread.timeline[i];
  }
  return null;
}

export function recommendedOptionIndex(
  options: readonly string[],
  explanation?: { recommendedOption?: number | null } | null,
): number | null {
  if (
    typeof explanation?.recommendedOption === "number" &&
    Number.isInteger(explanation.recommendedOption) &&
    explanation.recommendedOption >= 0 &&
    explanation.recommendedOption < options.length
  ) {
    return explanation.recommendedOption;
  }
  const explicit = options.findIndex(option => /[（(]\s*(?:推荐|Recommended)\s*[）)]/i.test(option));
  return explicit >= 0 ? explicit : null;
}

export function diffCommentKey(item: Pick<DiffReviewComment, "file" | "line" | "side">): string {
  return item.file + ":" + item.line + ":" + item.side;
}

/** Convert a Neon red-team ReviewFinding into a structured DiffReviewComment with extracted file path and line number. */
export function findingToDiffComment(finding: ReviewFinding): DiffReviewComment {
  const rawFile = (finding.file ?? "").trim().replace(/\\/g, "/").replace(/^\.\//, "");
  let file = rawFile;
  let line = 1;

  const fileLineMatch = /^(.+?):(\d+)(?:-\d+)?$/.exec(rawFile);
  if (fileLineMatch) {
    file = fileLineMatch[1].trim();
    line = Math.max(1, Number(fileLineMatch[2]) || 1);
  }

  const detail = (finding.detail ?? "").trim();
  if (!file || file === ".") {
    const embeddedPath = /([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+):(\d+)/.exec(detail);
    if (embeddedPath) {
      file = embeddedPath[1];
      line = Math.max(1, Number(embeddedPath[2]) || 1);
    } else {
      file = file || ".";
    }
  } else if (!fileLineMatch) {
    const escapedBase = (file.split("/").pop() ?? file).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const specificLine =
      new RegExp(escapedBase + ":(\\d+)").exec(detail) ??
      /\bL(\d+)\b/.exec(detail) ??
      /第\s*(\d+)\s*行/.exec(detail) ??
      /:(\d+)(?:-\d+)?\b/.exec(detail);
    if (specificLine) {
      line = Math.max(1, Number(specificLine[1]) || 1);
    }
  }

  const title = (finding.title ?? "").trim();
  const comment =
    title && detail && !detail.includes(title)
      ? title + "：" + detail
      : detail || title || "请按红队审查建议优化此位置";

  return { file, line, side: "new", comment };
}
