import { setTimeout as delay } from "node:timers/promises";
import type { AutoloopClient } from "./autoloop-client.ts";
import { feishuOwner, safeFeishuText } from "./feishu-commander.ts";
import type { MergeResult } from "./worktree.ts";
import type { RemioStore } from "./store.ts";
import type { AgentId, InterventionContext, NightShiftRecord, PendingDecisionCard, ThreadRecord } from "./types.ts";
import { buildHumanInterventionContext, formatHumanInterventionContext } from "./worktree-hygiene.ts";
import { REMIO_DECISION_TASK_NAME } from "./workspace-sync.ts";

export interface HumanBlockCardPayload {
  interventionContext?: InterventionContext;
  title: string;
  summary: string;
  detail?: string;
  options?: string[];
  missingVerifyCommand?: boolean;
  resumeStage?: PendingDecisionCard["resumeStage"];
}

export interface CleanupOrphanCardsOptions {
  includeAsk?: boolean;
  reason?: string;
}

export interface DecisionCardBridge {
  publishMergeConfirmCard(thread: ThreadRecord): Promise<number | null>;
  publishApprovalCard(thread: ThreadRecord): Promise<number | null>;
  publishHumanBlockCard(thread: ThreadRecord, payload: HumanBlockCardPayload): Promise<number | null>;
  resolveThreadCard(thread: ThreadRecord, reason: string): Promise<void>;
  cleanupOrphanCards?(thread: ThreadRecord, options?: CleanupOrphanCardsOptions): Promise<void>;
  notifyThreadOutcome(thread: ThreadRecord): Promise<number | null>;
  notifyNightShiftOutcome(shift: NightShiftRecord): Promise<number | null>;
  start(): void;
  stop(): Promise<void>;
}

export interface DecisionActionHandler {
  mergeThread(id: string): Promise<{ merge: MergeResult }>;
  approvePlan(id: string, revisionNote?: string): Promise<ThreadRecord>;
  answerHumanBlock(id: string, answer: { choice?: number; text?: string; verifyCommand?: string }): Promise<ThreadRecord>;
  cancelThread(id: string): Promise<ThreadRecord>;
}

export interface NativeDecisionBridgeOptions {
  store: RemioStore;
  client: AutoloopClient | null;
  handler?: DecisionActionHandler;
  taskName?: string;
  reconnectDelayMs?: number;
  reconcileIntervalMs?: number;
  feishuConfigDir?: string;
  logger?: Pick<Console, "warn">;
}

const AGENT_NAMES: Record<AgentId, string> = {
  "gemini-neon": "Gemini 4 Neon",
  "gemini-carbon": "Gemini 4 Carbon",
  "codex-astra": "GPT-6.3 Astra",
  "codex-astra-xhigh": "GPT-6.3 Astra XHigh",
  "codex-astra-max": "GPT-6.3 Astra Max",
  "codex-sol": "GPT-6.2 Sol",
  "claude-opus": "Claude Opus 5.5",
  "claude-fable": "Claude Fable 5.2",
};

const APPROVAL_OPTIONS = ["批准并自动执行", "取消此任务"];
const MERGE_OPTIONS = ["确认合并到主分支", "取消合并"];
const MISSING_VERIFY_OPTIONS = ["稍后在电脑端补充命令", "取消此任务"];
const DEFAULT_HUMAN_OPTIONS = ["继续自动续推（+3 轮）", "切换到 Carbon 接手", "取消此任务"];

function stripMiddleDot(text: string): string {
  return text.replace(/\u00b7/g, " / ");
}

function canReceiveDecision(thread: ThreadRecord): boolean {
  return thread.status === "awaiting_approval" || thread.status === "blocked_on_human"
    || (thread.status === "ready_to_merge" && thread.pendingDecision?.kind === "merge_confirm");
}

function fitChars(text: string, limit: number): string {
  const clean = stripMiddleDot(text).trim();
  const chars = Array.from(clean);
  if (chars.length <= limit) return clean;
  return chars.slice(0, Math.max(1, limit - 1)).join("") + "…";
}

function sanitizeTellKey(raw: string): string {
  const normalized = raw
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .slice(0, 64);
  return normalized || "remio-notice";
}

function parseCardOptions(raw: unknown, fallback: string[]): string[] {
  if (Array.isArray(raw)) {
    const list = raw.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
    if (list.length) return list;
  }
  if (typeof raw === "string" && raw.trim().startsWith("[")) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        const list = parsed.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
        if (list.length) return list;
      }
    } catch {
      /* Fall back to stored options. */
    }
  }
  return fallback;
}

function normalizeAskOptions(raw: string[] | undefined, fallback: string[]): string[] {
  const cleaned = (raw ?? [])
    .map(item => fitChars(String(item ?? ""), 200))
    .filter(Boolean);
  const unique = [...new Set(cleaned)];
  if (unique.length >= 2) return unique.slice(0, 5);
  if (unique.length === 1) return [unique[0], "取消此任务"];
  return fallback;
}

function extractHumanQuestionOptions(detail?: string): { options?: string[]; cleanDetail?: string } {
  if (!detail?.trim()) return {};
  try {
    const parsed = JSON.parse(detail) as { options?: unknown; text?: unknown; title?: unknown };
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const options = Array.isArray(parsed.options)
        ? parsed.options.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
        : undefined;
      return { options, cleanDetail: undefined };
    }
  } catch {
    /* Plain-text detail. */
  }
  return { cleanDetail: detail.trim() };
}

interface RawHubCard {
  id: number;
  state: string;
  choice: number | null;
  answer: string | null;
  by: string | null;
  options: string[];
}

function parseHubCard(raw: unknown, fallbackOptions: string[]): RawHubCard | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const id = typeof record.id === "number" ? record.id : Number(record.id);
  if (!Number.isInteger(id) || id <= 0) return null;
  const state = typeof record.state === "string" ? record.state : "";
  const choice = typeof record.choice === "number" && Number.isInteger(record.choice) ? record.choice : null;
  const answer = typeof record.answer === "string" && record.answer.trim() ? record.answer.trim() : null;
  const by = typeof record.by === "string" && record.by.trim() ? record.by.trim() : null;
  const options = parseCardOptions(record.options, fallbackOptions);
  return { id, state, choice, answer, by, options };
}

export class NativeDecisionBridge implements DecisionCardBridge {
  private readonly store: RemioStore;
  private readonly client: AutoloopClient | null;
  private readonly taskName: string;
  private readonly feishuConfigDir?: string;
  private readonly reconnectDelayMs: number;
  private readonly reconcileIntervalMs: number;
  private readonly logger: Pick<Console, "warn">;
  private handler: DecisionActionHandler | null;

  private readonly handledCardIds = new Set<number>();
  private readonly inFlightCardIds = new Set<number>();
  private controller: AbortController | null = null;
  private loopDone: Promise<void> | null = null;
  private reconcileTimer: ReturnType<typeof setInterval> | null = null;
  private lastSeq = 0;

  constructor(options: NativeDecisionBridgeOptions) {
    this.store = options.store;
    this.client = options.client;
    this.handler = options.handler ?? null;
    this.taskName = options.taskName ?? REMIO_DECISION_TASK_NAME;
    this.feishuConfigDir = options.feishuConfigDir;
    this.reconnectDelayMs = options.reconnectDelayMs ?? 2000;
    this.reconcileIntervalMs = options.reconcileIntervalMs ?? 30_000;
    this.logger = options.logger ?? console;
  }

  setHandler(handler: DecisionActionHandler) {
    this.handler = handler;
  }

  private projectLabel(projectId: string): string {
    return this.store.getProject(projectId)?.name ?? "本地项目";
  }

  async publishMergeConfirmCard(thread: ThreadRecord): Promise<number | null> {
    const latest = this.store.getThread(thread.id);
    if (!this.client || latest?.status !== "ready_to_merge" || latest.nightShiftId) return null;
    if (latest.pendingDecision?.kind === "merge_confirm") return latest.pendingDecision.cardId;
    const options = [...MERGE_OPTIONS];
    const { card } = await this.client.askAsTask(this.taskName, {
      title: fitChars(safeFeishuText(`[合并确认] ${latest.title}`, this.client), 200),
      text: fitChars(safeFeishuText(`${this.projectLabel(latest.projectId)}\n线程 ${latest.id}\n${latest.branchName} -> ${latest.baseBranch}`, this.client), 4000),
      options,
      about: `Remio 线程 ${latest.id} 合并确认`,
      key: `remio:merge:${latest.id}:${latest.updatedAt}`,
    });
    const current = this.store.getThread(latest.id);
    if (current?.status !== "ready_to_merge" || current.rounds !== latest.rounds) {
      await this.client.resolveCard(card, "线程已离开待合并状态");
      return null;
    }
    this.store.updateThread(latest.id, { pendingCardId: card,
      pendingDecision: { cardId: card, kind: "merge_confirm", options, createdAt: new Date().toISOString() } });
    this.store.notifyAutoloopUpdated("card_published");
    return card;
  }

  async publishApprovalCard(thread: ThreadRecord): Promise<number | null> {
    if (!this.client || thread.nightShiftId || !thread.mandate) return null;
    const mandate = thread.mandate;
    const projectName = this.projectLabel(thread.projectId);
    const workerLabel = AGENT_NAMES[mandate.workerAgent] ?? mandate.workerAgent;
    const revisionIndex = Math.max(1, thread.timeline.filter(item => item.kind === "mandate").length);
    const targetFiles = mandate.targetFiles.slice(0, 6).map(file => "`" + file + "`").join("、");
    const checks = mandate.doneChecks.slice(0, 5).map((item, idx) => `${idx + 1}. ${item}`).join("\n");

    const lines = [
      `**项目**：${projectName}`,
      `**执行模型**：${workerLabel}`,
      `**计划摘要**：${mandate.summary}`,
      targetFiles ? `**目标文件**：${targetFiles}${mandate.targetFiles.length > 6 ? ` 等共 ${mandate.targetFiles.length} 个` : ""}` : "",
      mandate.verifyCommand ? `**验收命令**：\`${mandate.verifyCommand}\`` : "**验收命令**：待补充",
      checks ? `**验收清单**：\n${checks}` : "",
      "",
      "点下方按钮可直接批准或取消；如需修改计划，在底部输入框填写修改意见后点「提交文字」。",
    ].filter(Boolean);

    const options = [...APPROVAL_OPTIONS];
    const key = fitChars(`remio:approve:${thread.id}:r${revisionIndex}`, 100);
    try {
      const created = await this.client.askAsTask(this.taskName, {
        title: fitChars(`[计划审批] ${thread.title}`, 200),
        text: fitChars(lines.join("\n"), 4000),
        options,
        recommend: 0,
        about: `Remio 线程 ${thread.id} 计划审批`,
        key,
      });
      const cardId = created.card;
      const latest = this.store.getThread(thread.id);
      if (!latest || latest.status !== "awaiting_approval") {
        await this.client.resolveCard(cardId, "线程状态已变更，无需审批").catch(() => undefined);
        return null;
      }
      const decision: PendingDecisionCard = {
        cardId,
        kind: "approval",
        options,
        createdAt: new Date().toISOString(),
      };
      this.store.updateThread(thread.id, { pendingCardId: cardId, pendingDecision: decision });
      this.store.notifyAutoloopUpdated("card_published");
      return cardId;
    } catch (error) {
      this.logger.warn("[remio] 推送计划审批卡片到中台失败（已保留本地审批卡片）：", error instanceof Error ? error.message : String(error));
      return null;
    }
  }

  async publishHumanBlockCard(thread: ThreadRecord, payload: HumanBlockCardPayload): Promise<number | null> {
    if (!this.client || thread.nightShiftId) return null;
    const projectName = this.projectLabel(thread.projectId);
    const parsedDetail = extractHumanQuestionOptions(payload.detail);
    const interventionContext = payload.interventionContext ?? buildHumanInterventionContext(thread, payload);
    const missingVerify = payload.missingVerifyCommand === true || payload.detail === "mandate.verifyCommand";
    const options = missingVerify
      ? [...MISSING_VERIFY_OPTIONS]
      : normalizeAskOptions(payload.options ?? parsedDetail.options, DEFAULT_HUMAN_OPTIONS);

    const lines = [
      `**项目**：${projectName}（第 ${thread.rounds} / ${thread.maxRounds} 轮）`,
      `**问题**：${fitChars(payload.title, 200)}`,
      formatHumanInterventionContext(interventionContext),
      payload.summary !== interventionContext.reason && payload.summary,
      !missingVerify && parsedDetail.cleanDetail && parsedDetail.cleanDetail !== payload.summary
        ? `**补充信息**：\n${fitChars(parsedDetail.cleanDetail, 1500)}`
        : "",
      "",
      missingVerify
        ? "请在下方输入框直接填写可在工作目录执行的验收命令，然后点「提交文字」。"
        : "请点选下方按钮，或在底部输入框填写自定义回复后点「提交文字」。",
    ].filter(Boolean);

    const key = fitChars(`remio:human:${thread.id}:r${thread.rounds}:e${thread.timeline.length}`, 100);
    try {
      const created = await this.client.askAsTask(this.taskName, {
        title: fitChars(`[人工介入] ${thread.title}`, 200),
        text: fitChars(safeFeishuText(lines.join("\n"), this.client), 4000),
        options,
        recommend: 0,
        about: `Remio 线程 ${thread.id} 人工介入`,
        key,
      });
      const cardId = created.card;
      const latest = this.store.getThread(thread.id);
      if (!latest || latest.status !== "blocked_on_human") {
        await this.client.resolveCard(cardId, "线程已解除阻塞").catch(() => undefined);
        return null;
      }
      const decision: PendingDecisionCard = {
        cardId,
        kind: "human_question",
        interventionContext,
        options,
        ...(missingVerify ? { missingVerifyCommand: true } : {}),
        ...(payload.resumeStage ? { resumeStage: payload.resumeStage } : {}),
        createdAt: new Date().toISOString(),
      };
      const timeline = latest.timeline.map((event, idx) =>
        idx === latest.timeline.length - 1 && event.kind === "human_card" && !event.autoloopCardId
          ? { ...event, autoloopCardId: cardId, interventionContext }
          : event,
      );
      this.store.updateThread(thread.id, { pendingCardId: cardId, pendingDecision: decision, timeline });
      this.store.notifyAutoloopUpdated("card_published");
      return cardId;
    } catch (error) {
      this.logger.warn("[remio] 推送人工提问卡片到中台失败（已保留本地卡片）：", error instanceof Error ? error.message : String(error));
      return null;
    }
  }

  private settleCard(threadId: string, cardId: number): void {
    const current = this.store.getThread(threadId);
    if (current && (current.pendingCardId === cardId || current.pendingDecision?.cardId === cardId)) {
      this.store.updateThread(threadId, {
        ...(current.pendingCardId === cardId ? { pendingCardId: null } : {}),
        ...(current.pendingDecision?.cardId === cardId ? { pendingDecision: null } : {}),
      });
    }
    this.handledCardIds.add(cardId);
  }

  async resolveThreadCard(thread: ThreadRecord, reason: string): Promise<void> {
    const latest = this.store.getThread(thread.id) ?? thread;
    const cardId = latest.pendingCardId ?? latest.pendingDecision?.cardId;
    const requestedId = thread.pendingCardId ?? thread.pendingDecision?.cardId ?? cardId;
    if (cardId == null || requestedId !== cardId || this.inFlightCardIds.has(cardId)) return;
    this.inFlightCardIds.add(cardId);
    try {
      this.settleCard(thread.id, cardId);
      if (!this.client) return;
      await this.client.resolveCard(cardId, fitChars(reason, 1000));
    } catch (error) {
      this.logger.warn(`[remio] 同步结案中台卡片 #${cardId} 失败（不影响本地状态）：`, error instanceof Error ? error.message : String(error));
    } finally {
      this.inFlightCardIds.delete(cardId);
      this.store.notifyAutoloopUpdated("card_resolved");
    }
  }

  async cleanupOrphanCards(thread: ThreadRecord, options: CleanupOrphanCardsOptions = {}): Promise<void> {
    const client = this.client;
    if (!client) return;
    const includeAsk = options.includeAsk === true;
    const reason = fitChars(
      options.reason || (includeAsk ? "线程已结束，关联提问或提醒已自动关闭" : "线程已恢复或结束，历史提醒已过期"),
      1000,
    );
    const signal = AbortSignal.timeout(2000);
    try {
      const { cards } = await client.getState(undefined, signal);
      const prefix = "remio:" + thread.id + ":";
      const keyPrefixes = [
        "remio:approve:" + thread.id + ":",
        "remio:human:" + thread.id + ":",
        "remio:merge:" + thread.id + ":",
      ];
      const latest = this.store.getThread(thread.id) ?? thread;
      const stale = cards.filter(card => {
        if (card.state !== "open" || !Number.isSafeInteger(card.id) || Number(card.id) <= 0) return false;
        const cardId = Number(card.id);
        if (this.inFlightCardIds.has(cardId)) return false;
        if (!includeAsk && (cardId === latest.pendingCardId || cardId === latest.pendingDecision?.cardId)) return false;
        if (card.kind !== "notice" && !(includeAsk && card.kind === "ask")) return false;
        const rule = typeof card.rule === "string" ? card.rule : "";
        if (rule.startsWith(prefix)) return true;
        if (rule && rule !== "remio:decision" && rule !== this.taskName) return false;
        const key = typeof card.key === "string" ? card.key : "";
        if (key) return keyPrefixes.some(start => key.startsWith(start) || key.startsWith("elsewhere-ask:" + this.taskName + ":" + start));
        // The owner view omits the bridge key, but includes our exact task name and about field.
        return rule === this.taskName && ["计划审批", "人工介入", "合并确认"].some(label =>
          card.about === "Remio 线程 " + thread.id + " " + label);
      });
      if (!stale.length) return;
      await Promise.allSettled(stale.map(async card => {
        const cardId = Number(card.id);
        this.inFlightCardIds.add(cardId);
        try {
          await client.resolveCard(cardId, reason, signal);
          this.handledCardIds.add(cardId);
        } finally {
          this.inFlightCardIds.delete(cardId);
        }
      }));
      this.store.notifyAutoloopUpdated("card_resolved");
    } catch { /* The thread lifecycle can proceed while the hub is offline. */ }
  }

  async notifyThreadOutcome(thread: ThreadRecord): Promise<number | null> {
    if (!this.client || thread.nightShiftId) return null;
    if (thread.status !== "ready_to_merge" && thread.status !== "failed") return null;
    if (thread.status === "failed" && thread.error === "用户已取消线程") return null;

    const projectName = this.projectLabel(thread.projectId);
    const key = sanitizeTellKey(
      `remio-t-${thread.id.slice(0, 8)}-${thread.status === "ready_to_merge" ? "ready" : "failed"}-r${thread.rounds}`,
    );
    const lines = thread.status === "ready_to_merge"
      ? [
          `[任务完成待合并] ${thread.title}`,
          `项目：${projectName}`,
          thread.branchName ? `分支：${thread.branchName} -> ${thread.baseBranch ?? "main"}` : "",
          thread.lastReview?.humanSummary ? `审查结论：${fitChars(thread.lastReview.humanSummary, 800)}` : "",
          "可在 Remio Web 控制台查看 Diff 与验收证据后一键合并。",
        ]
      : [
          `[任务执行失败] ${thread.title}`,
          `项目：${projectName}`,
          thread.error ? `失败原因：${fitChars(thread.error, 800)}` : "",
          "可在 Remio Web 控制台从断点一键重试。",
        ];

    try {
      const sent = await this.client.tell({ key, text: fitChars(lines.filter(Boolean).join("\n"), 4000) });
      return sent.card;
    } catch (error) {
      this.logger.warn("[remio] 推送任务结果通知失败：", error instanceof Error ? error.message : String(error));
      return null;
    }
  }

  async notifyNightShiftOutcome(shift: NightShiftRecord): Promise<number | null> {
    if (!this.client) return null;
    if (shift.status !== "completed" && shift.status !== "failed" && shift.status !== "paused") return null;
    if (shift.status === "paused" && shift.pauseReason === "已手动暂停") return null;

    const projectName = this.projectLabel(shift.projectId);
    const completed = shift.items.filter(item => item.status === "completed").length;
    const failed = shift.items.filter(item => item.status === "failed").length;
    const pending = shift.items.filter(item => item.status === "pending").length;
    const statusLabel = shift.status === "completed" ? "过夜队列完成" : shift.status === "paused" ? "过夜队列已熔断暂停" : "过夜队列异常结束";

    const checklist = shift.items.slice(0, 12).map((item, idx) => {
      const mark = item.status === "completed" ? "[完成]" : item.status === "failed" ? "[失败]" : item.status === "skipped" ? "[跳过]" : "[待执行]";
      const note = item.error ? `（${fitChars(item.error, 80)}）` : "";
      return `${idx + 1}. ${mark} ${item.title}${note}`;
    });

    const lines = [
      `[${statusLabel}] ${shift.title}`,
      `项目：${projectName}`,
      `集成分支：${shift.integrationBranch}（基准：${shift.baseBranch}）`,
      shift.morningSummary ? `摘要：${shift.morningSummary}` : `统计：完成 ${completed} 项，失败 ${failed} 项，待跑 ${pending} 项。`,
      shift.pauseReason ? `说明：${shift.pauseReason}` : "",
      shift.error ? `异常：${fitChars(shift.error, 400)}` : "",
      "",
      ...checklist,
    ].filter(Boolean);

    const key = sanitizeTellKey(`remio-ns-${shift.id.slice(0, 8)}-${shift.status}-${completed}-${failed}-${pending}`);
    try {
      const sent = await this.client.tell({ key, text: fitChars(lines.join("\n").replaceAll("\u00b7", "/"), 4000) });
      return sent.card;
    } catch (error) {
      this.logger.warn("[remio] 推送过夜战报失败：", error instanceof Error ? error.message : String(error));
      return null;
    }
  }

  private findThreadByCardId(cardId: number): ThreadRecord | undefined {
    return this.store.listThreads().find(thread =>
      (thread.pendingCardId === cardId || thread.pendingDecision?.cardId === cardId) &&
      canReceiveDecision(thread),
    );
  }

  async reconcilePendingCards(signal?: AbortSignal, prefetchedState?: Record<string, unknown>): Promise<number> {
    if (!this.client) return 0;
    const waiting = this.store.listThreads().filter(thread =>
      (thread.pendingCardId !== null || thread.pendingDecision != null) &&
      canReceiveDecision(thread),
    );
    if (!waiting.length) return 0;

    let state = prefetchedState as Awaited<ReturnType<AutoloopClient["getState"]>> | undefined;
    if (!state) {
      try {
        state = await this.client.getState(undefined, signal);
      } catch {
        return 0;
      }
    }
    if (typeof state.seq === "number" && state.seq > this.lastSeq) this.lastSeq = state.seq;

    const allRawCards = [
      ...(Array.isArray(state.cards) ? state.cards : []),
      ...(Array.isArray(state.recentCards) ? state.recentCards : []),
    ];
    const cardById = new Map<number, Record<string, unknown>>();
    for (const raw of allRawCards) {
      if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        const id = Number((raw as Record<string, unknown>).id);
        if (Number.isInteger(id) && id > 0) cardById.set(id, raw as Record<string, unknown>);
      }
    }

    let handled = 0;
    for (const thread of waiting) {
      const cardId = thread.pendingCardId ?? thread.pendingDecision?.cardId ?? null;
      if (cardId === null) continue;
      const raw = cardById.get(cardId);
      if (!raw) continue;
      if (await this.handleCardRow(raw)) handled++;
    }
    return handled;
  }

  private async handleCardRow(raw: unknown): Promise<boolean> {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
    const rawId = Number((raw as Record<string, unknown>).id);
    if (!Number.isInteger(rawId) || rawId <= 0) return false;
    const thread = this.findThreadByCardId(rawId);
    if (!thread) return false;

    const fallbackOptions = thread.pendingDecision?.options
      ?? (thread.status === "awaiting_approval" ? APPROVAL_OPTIONS : DEFAULT_HUMAN_OPTIONS);
    const card = parseHubCard(raw, fallbackOptions);
    if (!card || this.inFlightCardIds.has(card.id) || this.handledCardIds.has(card.id)) return false;

    if (card.state === "closed") {
      this.settleCard(thread.id, card.id);
      return true;
    }
    if ((card.state !== "decided" && card.state !== "done") || !this.handler) return false;

    this.inFlightCardIds.add(card.id);
    try {
      if (!await this.dispatchDecision(thread, card, this.handler)) return false;
    } catch (error) {
      this.logger.warn(`[remio] 处理远端卡片 #${card.id} 答复失败：`, error instanceof Error ? error.message : String(error));
      const current = this.store.getThread(thread.id);
      if (current?.status === thread.status
          && (current.pendingCardId == null || current.pendingCardId === card.id)
          && (current.pendingDecision == null || current.pendingDecision.cardId === card.id)) {
        // A handler can clear its mapping before failing. Keep this wait replayable.
        if ((thread.pendingCardId != null && current.pendingCardId == null)
            || (thread.pendingDecision && !current.pendingDecision)) {
          this.store.updateThread(thread.id, {
            pendingCardId: current.pendingCardId ?? thread.pendingCardId,
            pendingDecision: current.pendingDecision ?? thread.pendingDecision,
          });
        }
        return false;
      }
      // The handler advanced the thread or published its next card before it failed.
    } finally {
      this.inFlightCardIds.delete(card.id);
    }
    this.settleCard(thread.id, card.id);
    return true;
  }

  private async dispatchDecision(latest: ThreadRecord, card: RawHubCard, handler: DecisionActionHandler): Promise<boolean> {
    const kind = latest.pendingDecision?.kind
      ?? (latest.status === "awaiting_approval" ? "approval" : "human_question");
    const missingVerify = latest.pendingDecision?.missingVerifyCommand === true
      || latest.timeline.findLast(event => event.kind === "human_card")?.detail === "mandate.verifyCommand";

    if ((kind === "approval" && latest.status !== "awaiting_approval") ||
        (kind === "human_question" && latest.status !== "blocked_on_human") ||
        (kind === "merge_confirm" && latest.status !== "ready_to_merge")) {
      return false;
    }

    const chosenLabel = card.choice !== null && card.choice >= 0 && card.choice < card.options.length
      ? card.options[card.choice]
      : null;
    const freeText = card.answer?.trim() || "";
    const who = card.by ? `（${card.by}）` : "";

    if (kind === "merge_confirm") {
      // The hub authenticates the answer. Check an explicit Feishu identity when present.
      const openIds = card.by?.match(/\bou_[a-zA-Z0-9_-]+/g) ?? [];
      let identityError: string | undefined;
      if (openIds.length) {
        const owner = feishuOwner(this.feishuConfigDir);
        if (!owner) identityError = "无法从本地配置读取飞书本人身份";
        else if (openIds.some(id => id !== owner)) identityError = "答复中的飞书身份与本地配置的本人身份不一致";
      }
      if (identityError || card.choice !== 0 || chosenLabel !== MERGE_OPTIONS[0]) {
        this.store.appendTimeline(latest.id, {
          stage: latest.status, kind: "info", actor: "human", autoloopCardId: card.id,
          title: identityError ? "已拦截飞书合并请求" : card.choice === 1 ? "已取消合并" : "未收到本人合并确认",
          summary: identityError ? `${identityError}。线程仍待合并，可在 Remio 本地界面继续处理。` : "线程保留待合并状态",
        });
        return true;
      }
      let result: string;
      try {
        const { merge } = await handler.mergeThread(latest.id);
        result = merge.merged ? `已合并，提交 ${merge.commitHash}` : `合并失败：${merge.message}`;
      } catch (error) {
        result = `合并失败：${error instanceof Error ? error.message : "执行合并时发生异常"}`;
      }
      try {
        await this.client!.tell({ key: `remio-merge-${card.id}`,
          text: fitChars(safeFeishuText(`${latest.title}\n${result}`, this.client), 4000) });
      } catch {
        this.logger.warn(`[remio] 合并结果通知发送失败，卡片 #${card.id}`);
      }
      return true;
    }

    if (kind === "approval") {
      if (card.choice === null && freeText) {
        this.store.appendTimeline(latest.id, {
          stage: latest.status,
          kind: "info",
          actor: "human",
          title: "收到飞书/中台计划修改意见",
          summary: freeText,
          autoloopCardId: card.id,
        });
        await handler.approvePlan(latest.id, freeText);
        return true;
      }
      if (card.choice === 1 || chosenLabel?.includes("取消")) {
        this.store.appendTimeline(latest.id, {
          stage: latest.status,
          kind: "info",
          actor: "human",
          title: "已在飞书/中台取消任务",
          summary: `通过卡片 #${card.id}${who}选择「${chosenLabel ?? "取消此任务"}」`,
          autoloopCardId: card.id,
        });
        await handler.cancelThread(latest.id);
        return true;
      }
      this.store.appendTimeline(latest.id, {
        stage: latest.status,
        kind: "info",
        actor: "human",
        title: "已在飞书/中台批准计划",
        summary: `通过卡片 #${card.id}${who}选择「${chosenLabel ?? "批准并自动执行"}」`,
        autoloopCardId: card.id,
      });
      await handler.approvePlan(latest.id);
      return true;
    }

    // Human block answer
    if (missingVerify) {
      if (freeText) {
        await handler.answerHumanBlock(latest.id, { verifyCommand: freeText, text: freeText });
        return true;
      }
      if (chosenLabel?.includes("取消")) {
        await handler.cancelThread(latest.id);
        return true;
      }
      this.store.appendTimeline(latest.id, {
        stage: latest.status,
        kind: "info",
        actor: "human",
        title: "飞书卡片已确认稍后处理",
        summary: `你通过卡片 #${card.id} 选择「${chosenLabel ?? "稍后在电脑端补充命令"}」，线程保持挂起等待电脑端补充验收命令。`,
        autoloopCardId: card.id,
      });
      return true;
    }

    if (chosenLabel === "取消此任务") {
      this.store.appendTimeline(latest.id, {
        stage: latest.status,
        kind: "info",
        actor: "human",
        title: "已在飞书/中台取消任务",
        summary: `通过卡片 #${card.id}${who}选择「取消此任务」`,
        autoloopCardId: card.id,
      });
      await handler.cancelThread(latest.id);
      return true;
    }

    const answerText = freeText || chosenLabel || "";
    if (card.choice === null && !answerText) return false;
    await handler.answerHumanBlock(latest.id, {
      ...(card.choice !== null ? { choice: card.choice } : {}),
      ...(answerText ? { text: answerText } : {}),
    });
    return true;
  }

  start(): void {
    if (!this.client || this.controller) return;
    const controller = new AbortController();
    this.controller = controller;
    this.reconcileTimer = setInterval(() => {
      void this.reconcilePendingCards(controller.signal);
    }, this.reconcileIntervalMs);
    this.reconcileTimer.unref?.();

    this.loopDone = (async () => {
      while (!controller.signal.aborted) {
        try {
          const state = await this.client!.getState(undefined, controller.signal);
          if (typeof state.seq === "number" && state.seq > this.lastSeq) this.lastSeq = state.seq;
          await this.reconcilePendingCards(controller.signal, state);
          for await (const fact of this.client!.streamFacts(this.lastSeq, controller.signal)) {
            if (fact.seq > this.lastSeq) this.lastSeq = fact.seq;
            const changes = Array.isArray(fact.raw.changes) ? fact.raw.changes : [];
            for (const change of changes) {
              if (!change || typeof change !== "object") continue;
              const entry = change as { table?: unknown; row?: unknown };
              if (entry.table === "cards" && entry.row) {
                await this.handleCardRow(entry.row);
                this.store.notifyAutoloopUpdated("cards");
              }
            }
          }
        } catch {
          /* Reconnect silently while hub restarts or is temporarily unreachable. */
        }
        if (controller.signal.aborted) break;
        await delay(this.reconnectDelayMs, undefined, { signal: controller.signal }).catch(() => undefined);
      }
    })();
  }

  async stop(): Promise<void> {
    if (this.reconcileTimer) {
      clearInterval(this.reconcileTimer);
      this.reconcileTimer = null;
    }
    const controller = this.controller;
    const loop = this.loopDone;
    this.controller = null;
    this.loopDone = null;
    controller?.abort();
    await loop;
  }
}
