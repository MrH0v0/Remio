import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDown,
  ArrowRight,
  BadgeCheck,
  Check,
  ChevronDown,
  CircleAlert,
  CircleDashed,
  Copy,
  ExternalLink,
  FileDiff,
  Folder,
  GitBranch,
  GitMerge,
  HardDrive,
  Layers,
  ListChecks,
  Loader2,
  MessageSquare,
  Moon,
  PanelLeft,
  PanelRight,
  Pencil,
  RotateCcw,
  ShieldCheck,
  Square,
  Target,
  Terminal,
  Trash2,
  TriangleAlert,
  X,
} from "lucide-react";
import type {
  AutoloopCardAnswer,
  HumanBlockAnswer,
  CardExplanation,
  DiffReviewComment,
  InterventionContext,
  NightShiftRecord,
  PostMergeNotice,
  ResumeTarget,
  ReviewFinding,
  SupervisorDecision,
  ThreadRecord,
  TimelineEvent,
} from "../types";
import type { CardView, HumanizedCard } from "../autoloop";
import type { InspectorTab } from "../shared";
import { humanBlockAnswer, parseReferenceDirs } from "../thread-decisions.ts";
import { api } from "../api";
import {
  agentLabel,
  canEditNightShiftItems,
  diffCommentKey,
  findingToDiffComment,
  formatClock,
  humanQuestionOf,
  isActiveStatus,
  latestHumanCard,
  parseDetail,
  pipelineStages,
  prettyJson,
  recommendedOptionIndex,
  reviewAgentLabel,
  statusMeta,
  supervisorLabel,
  supervisorTone,
} from "../shared";
import { useConfirm } from "./ConfirmDialog";
import { MergeWorkflowPanel } from "./MergeWorkflowPanel";

export interface RelatedCard {
  card: CardView;
  readable: HumanizedCard;
}

export interface ThreadViewProps {
  thread: ThreadRecord;
  parentNightShift?: NightShiftRecord | null;
  inspectorOpen: boolean;
  onApprove: (id: string, revisionNote?: string) => Promise<void>;
  onAnswer: (id: string, payload: HumanBlockAnswer) => Promise<void>;
  onResume: (id: string, options?: { allowRestart?: boolean; targetStage?: ResumeTarget; referenceDirs?: string[] }) => Promise<void>;
  onRetryNightShiftItem?: (shiftId: string, itemId: string) => Promise<void>;
  onOpenNightShift?: (shiftId: string) => void;
  onSelectThread?: (id: string) => void;
  onCancel: (id: string) => Promise<void>;
  onDiscard: (id: string) => Promise<void>;
  onRename: (id: string, title: string) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
  onToggleInspector: () => void;
  onOpenInspectorTab: (tab: InspectorTab) => void;
  onOpenSidebar: () => void;
  quotedComments?: DiffReviewComment[];
  onQuoteFindings?: (findings: ReviewFinding[]) => void;
  relatedCards?: RelatedCard[];
  onAnswerCard?: (cardId: number, payload: AutoloopCardAnswer) => Promise<void>;
  onThreadUpdated?: (thread: ThreadRecord) => void;
  onError?: (message: string) => void;
}

function actorLabel(actor: string): string {
  if (actor === "human") return "你";
  if (actor === "remio") return "Remio";
  if (actor.startsWith("gemini") || actor.startsWith("codex") || actor.startsWith("claude")) {
    return agentLabel(actor as Parameters<typeof agentLabel>[0]);
  }
  return actor;
}

function useCopy(value: string): [boolean, () => void] {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | null>(null);
  useEffect(() => () => {
    if (timer.current !== null) window.clearTimeout(timer.current);
  }, []);
  const copy = () => {
    void navigator.clipboard
      .writeText(value)
      .then(() => {
        setCopied(true);
        if (timer.current !== null) window.clearTimeout(timer.current);
        timer.current = window.setTimeout(() => setCopied(false), 1600);
      })
      .catch(() => undefined);
  };
  return [copied, copy];
}

function CopyValue({ value, label }: { value: string; label: string }) {
  const [copied, copy] = useCopy(value);
  return (
    <button type="button" className="copy-inline" onClick={copy} title={"复制" + label}>
      {copied ? <Check size={11} className="copy-ok" /> : <Copy size={11} />}
      {copied ? "已复制" : "复制"}
    </button>
  );
}

function InterventionBlock({ context }: { context: InterventionContext }) {
  const files = context.changedFiles ?? [];
  if (
    !context.worktreePath &&
    !context.branchName &&
    files.length === 0 &&
    !context.reason &&
    !context.recoveryCommand
  ) {
    return null;
  }
  return (
    <section className="card intervention-card" aria-label="人工介入详情">
      <header className="card-head">
        <span className="card-title">
          <Terminal size={14} />
          人工介入详情
        </span>
        <span className="badge">来自中台</span>
      </header>
      {context.reason && <p className="intervention-reason">{context.reason}</p>}
      <dl className="intervention-grid">
        {context.worktreePath && (
          <div className="intervention-row">
            <dt>Worktree 路径</dt>
            <dd>
              <code className="mono selectable">{context.worktreePath}</code>
              <CopyValue value={context.worktreePath} label="路径" />
            </dd>
          </div>
        )}
        {context.branchName && (
          <div className="intervention-row">
            <dt>分支</dt>
            <dd>
              <code className="mono selectable">{context.branchName}</code>
              <CopyValue value={context.branchName} label="分支名" />
            </dd>
          </div>
        )}
      </dl>
      {files.length > 0 && (
        <div className="intervention-files">
          <span className="intervention-files-label">改动文件（{files.length}）</span>
          <ul className="plain-list mono">
            {files.slice(0, 20).map(file => (
              <li key={file}>{file}</li>
            ))}
            {files.length > 20 && <li className="muted-text">还有 {files.length - 20} 个文件</li>}
          </ul>
        </div>
      )}
      {context.recoveryCommand && (
        <div className="intervention-command">
          <div className="intervention-command-head">
            <span>恢复命令</span>
            <CopyValue value={context.recoveryCommand} label="恢复命令" />
          </div>
          <pre className="mono scroll-y">{context.recoveryCommand}</pre>
        </div>
      )}
    </section>
  );
}

const HUB_STATE_LABELS: Record<string, string> = {
  queued: "排队中",
  waiting: "等待调度",
  running: "运行中",
  executing: "运行中",
  in_progress: "运行中",
  retrying: "重试中",
  retry: "重试中",
  succeeded: "已完成",
  success: "已完成",
  done: "已完成",
  failed: "失败",
  error: "失败",
  pending: "等待调度",
  idle: "空闲",
  blocked: "等待人工",
  paused: "已暂停",
  disconnected: "未连接",
};

function hubStateLabel(state: string): string {
  return HUB_STATE_LABELS[state.trim().toLowerCase()] ?? state;
}

function HubStatusBar({ thread }: { thread: ThreadRecord }) {
  const status = thread.hubStatus;
  if (!status) return null;
  return (
    <div className="hub-status" data-state={status.state}>
      <span className="hub-status-state">{hubStateLabel(status.state)}</span>
      {typeof status.retryCount === "number" && (
        <span className="hub-status-retry">重试 {status.retryCount} 次</span>
      )}
      {status.message && (
        <span className="hub-status-message" title={status.message}>
          {status.message}
        </span>
      )}
      <span className="hub-status-time mono">{formatClock(status.updatedAt)} 更新</span>
    </div>
  );
}

function PostMergeNoticeLine({ notice }: { notice: PostMergeNotice }) {
  return (
    <div className="post-merge-notice">
      <ShieldCheck size={12} />
      <div className="post-merge-notice-body">
        <span>{notice.message}</span>
        {notice.webBuildError && <span className="merge-notice-error">{notice.webBuildError}</span>}
      </div>
      <div className="post-merge-notice-actions">
        {notice.webRebuilt && (
          <button type="button" className="btn ghost small" onClick={() => window.location.reload()}>
            立即刷新页面
          </button>
        )}
        {notice.serverRestartRequired && <span className="muted-text">重启服务后生效</span>}
      </div>
    </div>
  );
}

function Pipeline({ thread }: { thread: ThreadRecord }) {
  const stages = pipelineStages(thread);
  const attention = thread.status === "awaiting_approval" || thread.status === "blocked_on_human";
  return (
    <ol className="pipeline" data-attention={attention || undefined} aria-label="五阶段流水线">
      {stages.map((stage, index) => (
        <li
          className="pipeline-stage"
          data-state={stage.state}
          key={stage.label}
          aria-current={stage.state === "active" ? "step" : undefined}
        >
          <span className="pipeline-node" aria-hidden="true">
            {stage.state === "done" ? (
              <Check size={11} strokeWidth={3} />
            ) : stage.state === "active" ? (
              <Loader2 size={11} className="spin" />
            ) : stage.state === "failed" ? (
              <TriangleAlert size={11} />
            ) : (
              <span className="pipeline-index">{index + 1}</span>
            )}
          </span>
          <span className="pipeline-label">
            <span className="pipeline-index-text">{index + 1}.</span> {stage.label}
          </span>
        </li>
      ))}
    </ol>
  );
}

function DetailBlock({ summary, detail, expanded }: { summary: string; detail?: string; expanded: boolean }) {
  return (
    <>
      <p className={"event-summary" + (expanded ? " is-expanded" : "")}>{summary}</p>
      {expanded && detail && (
        <pre className="event-detail mono scroll-y">{prettyJson(detail)}</pre>
      )}
    </>
  );
}

type TimelineMode = "all" | "key";
export const TIMELINE_PAGE_SIZE = 50;

export function filterTimeline(events: readonly TimelineEvent[], mode: TimelineMode) {
  return mode === "all"
    ? events.filter(event => !["mandate", "review", "human_card"].includes(event.kind))
    : events.filter(event =>
        ["mandate", "verify", "review", "human_card", "error"].includes(event.kind) ||
        Boolean(event.postMergeNotice) || /合入|合并/.test(event.title),
      );
}

export function earlierTimelineStart(start: number) {
  return Math.max(0, start - TIMELINE_PAGE_SIZE);
}

export function timelineWindow(events: readonly TimelineEvent[], anchor: number | null) {
  // A fixed offset in this mode's append-only list keeps the first visible event in place.
  const latestStart = earlierTimelineStart(events.length);
  const start = anchor === null ? latestStart : Math.min(anchor, latestStart);
  return { start, visible: events.slice(start) };
}

export function toggleTimelineDetail(previous: ReadonlySet<string>, id: string) {
  const next = new Set(previous);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  return next;
}

function FeedEvent({
  event,
  expanded,
  onToggle,
}: {
  event: TimelineEvent;
  expanded: boolean;
  onToggle: () => void;
}) {
  const decision = event.kind === "supervisor" ? parseDetail<SupervisorDecision>(event.detail) : null;
  const action = decision?.action ?? (event.kind === "supervisor" ? event.title : null);
  const tone = event.kind === "supervisor" ? supervisorTone(action) : event.kind === "error" ? "error" : event.kind === "verify" ? "ready" : "active";
  const longSummary = event.summary.length > 280;
  const expandable = longSummary || Boolean(event.detail);
  return (
    <article className="feed-event" data-kind={event.kind} data-tone={tone}>
      <span className="feed-rail" aria-hidden="true">
        <span className="feed-dot" />
      </span>
      <div className="feed-card">
        <header className="feed-card-head">
          <span className="feed-actor">{actorLabel(event.actor)}</span>
          {event.kind === "supervisor" ? (
            <span className="supervisor-badge" data-tone={tone}>
              {supervisorLabel(action)}
            </span>
          ) : (
            <span className="feed-title">{event.title}</span>
          )}
          <span className="feed-time mono">{formatClock(event.at)}</span>
        </header>
        {decision?.nextAgent && (
          <div className="feed-note">
            <ArrowRight size={11} />
            <span>换将到 {agentLabel(decision.nextAgent)}</span>
          </div>
        )}
        <DetailBlock summary={event.summary} detail={event.detail} expanded={expanded} />
        {event.postMergeNotice && <PostMergeNoticeLine notice={event.postMergeNotice} />}
        {event.kind === "supervisor" && !expanded && decision?.reason && event.summary !== decision.reason && (
          <p className="event-sub">{decision.reason}</p>
        )}
        {expandable && (
          <button type="button" className="detail-toggle" onClick={onToggle} aria-expanded={expanded}>
            {expanded ? "收起详情" : "展开详情"}
            <ChevronDown size={12} className={expanded ? "flip" : undefined} />
          </button>
        )}
      </div>
    </article>
  );
}

function DecisionPlainPanel({
  explanation,
  loading,
  error,
  onRefresh,
  disabled,
}: {
  explanation?: CardExplanation;
  loading: boolean;
  error?: string;
  onRefresh: () => void;
  disabled?: boolean;
}) {
  if (!explanation && !loading && !error) {
    return (
      <div className="decision-plain-head">
        <button type="button" className="autoloop-explain-btn" onClick={onRefresh} disabled={disabled}>
          转成大白话并给推荐
        </button>
      </div>
    );
  }
  return (
    <div className="decision-plain-box" role="note" aria-label="大白话解读">
      <div className="decision-plain-head">
        <span className="decision-plain-label">
          <BadgeCheck size={12} />
          大白话解读
        </span>
        <button type="button" className="autoloop-explain-btn" onClick={onRefresh} disabled={loading || disabled}>
          {loading ? "解读中..." : explanation ? "重新解读" : "重试解读"}
        </button>
      </div>
      {loading && !explanation && (
        <div className="autoloop-ai-status">
          <Loader2 size={11} className="spin" />
          <span>Neon 正在转成人话并判断推荐选项...</span>
        </div>
      )}
      {explanation?.plainSummary && <p className="decision-plain-summary">{explanation.plainSummary}</p>}
      {explanation?.recommendedReason && (
        <p className="decision-plain-reason">推荐理由：{explanation.recommendedReason}</p>
      )}
      {explanation?.actionHint && explanation.actionHint !== explanation.recommendedReason && (
        <p className="decision-plain-hint">建议动作：{explanation.actionHint}</p>
      )}
      {error && !loading && <p className="muted-text">{error}</p>}
    </div>
  );
}

function FindingRow({
  finding,
  quoted = false,
  onQuote,
}: {
  finding: ReviewFinding;
  quoted?: boolean;
  onQuote?: () => void;
}) {
  return (
    <li className="finding" data-level={finding.level}>
      <span className="finding-badge">
        {finding.level === "blocking" ? <CircleAlert size={12} /> : <CircleDashed size={12} />}
        {finding.level === "blocking" ? "阻塞" : "建议"}
      </span>
      <div className="finding-body">
        <div className="finding-title">
          <span>{finding.title}</span>
          {finding.file && <code className="finding-file mono">{finding.file}</code>}
          {onQuote && (
            <button
              type="button"
              className="finding-quote-btn"
              data-quoted={quoted || undefined}
              onClick={onQuote}
              title={quoted ? "已在右侧 Diff 批注中，点击定位文件" : "自动提取文件与行号并引用到右侧 Diff 批注"}
            >
              {quoted ? <Check size={11} /> : <MessageSquare size={11} />}
              {quoted ? "已引用" : "+ 引用到批注"}
            </button>
          )}
        </div>
        <p className="finding-detail">{finding.detail}</p>
      </div>
    </li>
  );
}

export function ThreadView({
  thread,
  parentNightShift = null,
  inspectorOpen,
  onApprove,
  onAnswer,
  onResume,
  onRetryNightShiftItem,
  onOpenNightShift,
  onSelectThread,
  onCancel,
  onDiscard,
  onRename,
  onDelete,
  onToggleInspector,
  onOpenInspectorTab,
  onOpenSidebar,
  quotedComments = [],
  onQuoteFindings,
  relatedCards = [],
  onAnswerCard,
  onThreadUpdated,
  onError,
}: ThreadViewProps) {
  const confirm = useConfirm();
  const [copied, copy] = useCopy(thread.workdir);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [revisionNote, setRevisionNote] = useState("");
  const [approving, setApproving] = useState<"approve" | "revise" | null>(null);
  const [answerChoice, setAnswerChoice] = useState<number | null>(null);
  const [answerText, setAnswerText] = useState("");
  const [answerReferenceDirs, setAnswerReferenceDirs] = useState("");
  const [refDirsOpen, setRefDirsOpen] = useState(false);
  const [answering, setAnswering] = useState(false);
  const [resuming, setResuming] = useState(false);
  const [retryingShiftItem, setRetryingShiftItem] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [directVerifyBusy, setDirectVerifyBusy] = useState(false);
  const [warningDismissed, setWarningDismissed] = useState(false);
  const [timelineMode, setTimelineMode] = useState<TimelineMode>("all");
  const [timelineAnchor, setTimelineAnchor] = useState<number | null>(null);
  const [readingAnchor, setReadingAnchor] = useState<number | null>(null);
  const filteredEvents = useMemo(() => filterTimeline(thread.timeline, timelineMode), [thread.timeline, timelineMode]);
  const anchor = timelineAnchor ?? readingAnchor;
  const { start, visible } = useMemo(() => timelineWindow(filteredEvents, anchor), [filteredEvents, anchor]);
  const [embeddedChoice, setEmbeddedChoice] = useState<Record<number, number>>({});
  const [embeddedText, setEmbeddedText] = useState<Record<number, string>>({});
  const [embeddedBusy, setEmbeddedBusy] = useState<number | null>(null);
  const [embeddedExplain, setEmbeddedExplain] = useState<Record<string, CardExplanation>>({});
  const [embeddedExplainLoading, setEmbeddedExplainLoading] = useState<Record<string, boolean>>({});
  const [embeddedExplainError, setEmbeddedExplainError] = useState<Record<string, string>>({});
  const embeddedRequestedRef = useRef<Set<string>>(new Set());
  const [decisionExplain, setDecisionExplain] = useState<Record<string, CardExplanation>>({});
  const [decisionExplainLoading, setDecisionExplainLoading] = useState<Record<string, boolean>>({});
  const [decisionExplainError, setDecisionExplainError] = useState<Record<string, string>>({});
  const decisionRequestedRef = useRef<Set<string>>(new Set());
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState(thread.title || thread.prompt);
  const titleInputRef = useRef<HTMLInputElement>(null);
  const titleSettledRef = useRef(false);

  const scrollRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);
  const [showJump, setShowJump] = useState(false);

  useEffect(() => {
    setRevisionNote("");
    setExpanded(new Set());
    setEditingTitle(false);
    setTitleDraft(thread.title || thread.prompt);
    setWarningDismissed(false);
    setTimelineMode("all");
    setTimelineAnchor(null);
    setReadingAnchor(null);
    setEmbeddedChoice({});
    setEmbeddedText({});
    setEmbeddedBusy(null);
    stickRef.current = true;
    setShowJump(false);
  }, [thread.id]);

  useEffect(() => {
    if (!editingTitle) setTitleDraft(thread.title || thread.prompt);
  }, [thread.title, thread.prompt, editingTitle]);

  useEffect(() => {
    if (editingTitle) {
      titleSettledRef.current = false;
      titleInputRef.current?.focus();
      titleInputRef.current?.select();
    }
  }, [editingTitle]);

  useEffect(() => {
    const element = scrollRef.current;
    if (element && stickRef.current) element.scrollTop = element.scrollHeight;
  }, [thread.timeline.length, thread.status]);

  const meta = statusMeta(thread.status, thread.activeAgent);
  const latestCardEvent = useMemo(() => latestHumanCard(thread), [thread.timeline]);
  const humanEvent = thread.status === "blocked_on_human" ? latestCardEvent : null;
  const question = humanQuestionOf(humanEvent);
  const missingVerify = thread.pendingDecision?.missingVerifyCommand === true || humanEvent?.detail === "mandate.verifyCommand";
  const showReferenceDirs = /权限|目录|交接|read_file|referenceDirs/i.test((question?.title ?? "") + "\n" + (question?.text ?? ""));
  useEffect(() => {
    setAnswerChoice(null);
    setAnswerText("");
    setAnswerReferenceDirs("");
    setRefDirsOpen(showReferenceDirs);
  }, [thread.id, humanEvent?.id, showReferenceDirs]);
  const decisionExplainKey =
    thread.status === "awaiting_approval" && thread.mandate
      ? thread.id + ":approval:" + thread.mandate.summary.slice(0, 80)
      : thread.status === "blocked_on_human"
        ? thread.id + ":human:" + (humanEvent?.id ?? thread.updatedAt)
        : null;

  const requestThreadDecisionExplain = useCallback(
    async (key: string, id: string, force = false) => {
      decisionRequestedRef.current.add(key);
      setDecisionExplainLoading(previous => ({ ...previous, [key]: true }));
      setDecisionExplainError(previous => {
        if (!(key in previous)) return previous;
        const next = { ...previous };
        delete next[key];
        return next;
      });
      try {
        const result = await api.explainThreadDecision(id, force);
        setDecisionExplain(previous => ({ ...previous, [key]: result.explanation }));
      } catch (error) {
        if (force) {
          setDecisionExplainError(previous => ({
            ...previous,
            [key]: error instanceof Error ? error.message : String(error),
          }));
        }
      } finally {
        setDecisionExplainLoading(previous => ({ ...previous, [key]: false }));
      }
    },
    [],
  );

  useEffect(() => {
    if (!decisionExplainKey) return;
    if (decisionRequestedRef.current.has(decisionExplainKey)) return;
    void requestThreadDecisionExplain(decisionExplainKey, thread.id, false);
  }, [decisionExplainKey, thread.id, requestThreadDecisionExplain]);

  const requestEmbeddedExplain = useCallback(
    async (
      cardId: number,
      cacheKey: string,
      title: string,
      text: string,
      options: string[],
      stageLabel: string | null,
      kind: string,
      force = false,
    ) => {
      if (!text.trim()) return;
      embeddedRequestedRef.current.add(cacheKey);
      setEmbeddedExplainLoading(previous => ({ ...previous, [cacheKey]: true }));
      setEmbeddedExplainError(previous => {
        if (!(cacheKey in previous)) return previous;
        const next = { ...previous };
        delete next[cacheKey];
        return next;
      });
      try {
        const result = await api.explainAutoloopCard(cardId, {
          title,
          text,
          options: options.length > 0 ? options : undefined,
          stageLabel: stageLabel ?? undefined,
          decisionKind: kind === "ask" ? "ask" : "alert",
          force,
        });
        setEmbeddedExplain(previous => ({ ...previous, [cacheKey]: result.explanation }));
      } catch (error) {
        if (force) {
          setEmbeddedExplainError(previous => ({
            ...previous,
            [cacheKey]: error instanceof Error ? error.message : String(error),
          }));
        }
      } finally {
        setEmbeddedExplainLoading(previous => ({ ...previous, [cacheKey]: false }));
      }
    },
    [],
  );

  useEffect(() => {
    for (const { card, readable } of relatedCards) {
      if (card.id === null || !card.text.trim()) continue;
      const cacheKey = card.id + ":" + card.text.slice(0, 64) + ":" + card.options.join("|").slice(0, 64);
      if (embeddedRequestedRef.current.has(cacheKey)) continue;
      void requestEmbeddedExplain(
        card.id,
        cacheKey,
        readable.title,
        card.text,
        card.options,
        readable.stageLabel,
        card.kind,
        false,
      );
    }
  }, [relatedCards, requestEmbeddedExplain]);

  const activeDecisionExplain = decisionExplainKey ? decisionExplain[decisionExplainKey] : undefined;
  const activeDecisionLoading = decisionExplainKey ? Boolean(decisionExplainLoading[decisionExplainKey]) : false;
  const activeDecisionError = decisionExplainKey ? decisionExplainError[decisionExplainKey] : undefined;
  const canStop = !["ready_to_merge", "merged", "discarded", "failed"].includes(thread.status);
  const isWorktree = thread.workspaceMode === "worktree";
  const parentItem =
    parentNightShift && thread.nightShiftItemId
      ? parentNightShift.items.find(item => item.id === thread.nightShiftItemId) ?? null
      : null;
  const supersededByThreadId =
    parentItem && parentItem.threadId && parentItem.threadId !== thread.id ? parentItem.threadId : null;
  const canRetryViaNightShift = Boolean(
    parentNightShift &&
      parentItem &&
      canEditNightShiftItems(parentNightShift.status) &&
      parentItem.status === "failed" &&
      !supersededByThreadId &&
      onRetryNightShiftItem,
  );
  const canResumeDirectly = thread.status === "failed" && !supersededByThreadId && !canRetryViaNightShift;
  const resumeLabel = thread.interruptedStage ? "从断点重试" : "重新运行";
  const canVerifyDirectly =
    thread.status === "failed" &&
    Boolean(thread.mandate) &&
    !supersededByThreadId &&
    (isWorktree || (thread.lastSnapshot?.changedFiles.length ?? 0) > 0);
  const interventionContext =
    thread.pendingDecision?.interventionContext ?? latestCardEvent?.interventionContext ?? null;
  const showIntervention =
    Boolean(interventionContext) && thread.status !== "merged" && thread.status !== "discarded";

  const toggleExpanded = (id: string) => {
    stickRef.current = false;
    setTimelineAnchor(start);
    setExpanded(previous => toggleTimelineDetail(previous, id));
  };

  const changeTimelineMode = (mode: TimelineMode) => {
    if (mode === timelineMode) return;
    setTimelineMode(mode);
    setTimelineAnchor(null);
    setReadingAnchor(null);
  };

  const approve = async (mode: "approve" | "revise") => {
    if (approving) return;
    setApproving(mode);
    try {
      await onApprove(thread.id, mode === "revise" ? revisionNote.trim() : undefined);
      setRevisionNote("");
    } finally {
      setApproving(null);
    }
  };

  const parsedAnswerReferenceDirs = useMemo(() => parseReferenceDirs(answerReferenceDirs), [answerReferenceDirs]);

  const answerPayload = humanBlockAnswer(answerChoice, answerText, parsedAnswerReferenceDirs, missingVerify);
  const answer = async () => {
    if (answering || !answerPayload) return;
    setAnswering(true);
    try {
      await onAnswer(thread.id, answerPayload);
      setAnswerChoice(null);
      setAnswerText("");
      setAnswerReferenceDirs("");
    } catch (error) {
      onError?.(error instanceof Error ? error.message : String(error));
    } finally {
      setAnswering(false);
    }
  };

  const cancel = async () => {
    if (cancelling) return;
    setCancelling(true);
    try {
      await onCancel(thread.id);
    } finally {
      setCancelling(false);
    }
  };

  const resume = async () => {
    if (resuming) return;
    setResuming(true);
    try {
      await onResume(thread.id, { allowRestart: !thread.interruptedStage });
    } finally {
      setResuming(false);
    }
  };

  const resumeToVerify = async () => {
    if (directVerifyBusy) return;
    setDirectVerifyBusy(true);
    try {
      await onResume(thread.id, { targetStage: "verifying" });
    } finally {
      setDirectVerifyBusy(false);
    }
  };

  const answerEmbeddedCard = async (cardId: number) => {
    if (!onAnswerCard || embeddedBusy !== null) return;
    const choice = embeddedChoice[cardId];
    const text = (embeddedText[cardId] ?? "").trim();
    if (choice === undefined && !text) return;
    setEmbeddedBusy(cardId);
    try {
      await onAnswerCard(cardId, { choice, text: text || undefined });
      setEmbeddedChoice(previous => {
        const next = { ...previous };
        delete next[cardId];
        return next;
      });
      setEmbeddedText(previous => ({ ...previous, [cardId]: "" }));
    } catch (error) {
      onError?.(error instanceof Error ? error.message : String(error));
    } finally {
      setEmbeddedBusy(null);
    }
  };

  const retryParentItem = async () => {
    if (!parentNightShift || !parentItem || !onRetryNightShiftItem || retryingShiftItem) return;
    setRetryingShiftItem(true);
    try {
      await onRetryNightShiftItem(parentNightShift.id, parentItem.id);
    } finally {
      setRetryingShiftItem(false);
    }
  };

  const discard = async () => {
    if (discarding) return;
    const ok = await confirm({
      title: "丢弃这个分支？",
      message: "未合并的改动会全部丢失，无法恢复。",
      confirmLabel: "丢弃分支",
    });
    if (!ok) return;
    setDiscarding(true);
    try {
      await onDiscard(thread.id);
    } finally {
      setDiscarding(false);
    }
  };

  const startTitleEdit = () => {
    setTitleDraft(thread.title || thread.prompt);
    setEditingTitle(true);
  };

  const commitTitle = () => {
    if (titleSettledRef.current) return;
    titleSettledRef.current = true;
    const trimmed = titleDraft.trim();
    const current = thread.title || thread.prompt;
    setEditingTitle(false);
    if (trimmed && trimmed !== current) void onRename(thread.id, trimmed);
  };

  const cancelTitleEdit = () => {
    titleSettledRef.current = true;
    setTitleDraft(thread.title || thread.prompt);
    setEditingTitle(false);
  };

  const remove = async () => {
    if (deleting) return;
    setDeleting(true);
    try {
      await onDelete(thread.id);
    } finally {
      setDeleting(false);
    }
  };

  const hasReviewDelivery = Boolean(thread.lastReview?.passed) &&
    (thread.lastReview?.findings.filter(finding => finding.level === "blocking").length ?? 0) === 0;
  const blockingCount = thread.lastReview?.findings.filter(finding => finding.level === "blocking").length ?? 0;
  const suggestionCount = (thread.lastReview?.findings.length ?? 0) - blockingCount;

  const jumpToLatest = () => {
    const element = scrollRef.current;
    if (!element) return;
    stickRef.current = true;
    element.scrollTo({ top: element.scrollHeight, behavior: "smooth" });
  };

  return (
    <div
      className="thread-view"
      ref={scrollRef}
      onScroll={() => {
        const element = scrollRef.current;
        if (!element) return;
        const distance = element.scrollHeight - element.scrollTop - element.clientHeight;
        stickRef.current = distance < 140;
        if (timelineAnchor === null) setReadingAnchor(stickRef.current ? null : start);
        setShowJump(distance > 360);
      }}
    >
      <header className="thread-header">
        <div className="thread-header-top">
          <button type="button" className="icon-btn only-narrow" onClick={onOpenSidebar} aria-label="打开侧栏">
            <PanelLeft size={16} />
          </button>
          <div className="thread-heading">
            <div className="thread-heading-line">
              {editingTitle ? (
                <input
                  ref={titleInputRef}
                  type="text"
                  className="thread-title-input"
                  value={titleDraft}
                  maxLength={120}
                  aria-label="编辑对话名称"
                  onChange={event => setTitleDraft(event.target.value)}
                  onBlur={commitTitle}
                  onKeyDown={event => {
                    if (event.nativeEvent.isComposing) return;
                    if (event.key === "Enter") {
                      event.preventDefault();
                      commitTitle();
                    } else if (event.key === "Escape") {
                      event.preventDefault();
                      cancelTitleEdit();
                    }
                  }}
                />
              ) : (
                <>
                  <h1 className="thread-title" onDoubleClick={startTitleEdit} title="双击重命名对话">
                    {thread.title || thread.prompt}
                  </h1>
                  <button
                    type="button"
                    className="icon-btn title-edit-btn"
                    onClick={startTitleEdit}
                    title="重命名对话"
                    aria-label="重命名对话"
                  >
                    <Pencil size={13} />
                  </button>
                </>
              )}
              <span className="status-chip" data-tone={meta.tone}>
                <span className="status-dot small" data-tone={meta.tone} data-spinning={meta.spinning || undefined} />
                {meta.label}
              </span>
            </div>
            <div className="thread-meta-row">
              <button type="button" className="path-chip" onClick={copy} title="点击复制完整路径">
                <Folder size={12} />
                <span className="mono ellipsis">{thread.workdir}</span>
                {copied ? <Check size={12} className="copy-ok" /> : <Copy size={12} />}
              </button>
              <span className="badge mono" title={thread.branchName ?? undefined}>
                {isWorktree ? <GitBranch size={11} /> : <HardDrive size={11} />}
                <span className="ellipsis">{thread.branchName ?? "Local"}</span>
              </span>
              {thread.activeAgent && <span className="badge agent">{agentLabel(thread.activeAgent)}</span>}
              <span className="badge mono">
                第 {thread.rounds} / {thread.maxRounds} 轮
              </span>
            </div>
          </div>
          <div className="thread-actions">
            {parentNightShift && onOpenNightShift && (
              <button
                type="button"
                className="btn ghost"
                onClick={() => onOpenNightShift(parentNightShift.id)}
                title={"回到所属过夜队列：" + parentNightShift.title}
              >
                <Moon size={12} />
                所属队列
              </button>
            )}
            {canRetryViaNightShift && (
              <button
                type="button"
                className="btn primary"
                onClick={() => void retryParentItem()}
                disabled={retryingShiftItem}
                title="重置该子任务并立即续跑过夜队列"
              >
                {retryingShiftItem ? <Loader2 size={12} className="spin" /> : <RotateCcw size={12} />}
                队列重试此项
              </button>
            )}
            {canResumeDirectly && (
              <button
                type="button"
                className="btn primary"
                onClick={() => void resume()}
                disabled={resuming}
                title={thread.interruptedStage ? "从中断阶段继续执行，保留已有进度" : "重新启动该任务"}
              >
                {resuming ? <Loader2 size={12} className="spin" /> : <RotateCcw size={12} />}
                {resumeLabel}
              </button>
            )}
            {canVerifyDirectly && (
              <button
                type="button"
                className="btn ghost"
                onClick={() => void resumeToVerify()}
                disabled={directVerifyBusy}
                title="不再重跑施工，直接拿当前 worktree 里的代码进入验收与红队审查"
              >
                {directVerifyBusy ? <Loader2 size={12} className="spin" /> : <ShieldCheck size={12} />}
                从当前代码直接验收
              </button>
            )}
            {canStop ? (
              <button type="button" className="btn ghost danger-ghost" onClick={() => void cancel()} disabled={cancelling}>
                {cancelling ? <Loader2 size={12} className="spin" /> : <Square size={11} />}
                停止
              </button>
            ) : (
              <button type="button" className="btn ghost danger-ghost" onClick={() => void remove()} disabled={deleting}>
                {deleting ? <Loader2 size={12} className="spin" /> : <Trash2 size={12} />}
                删除
              </button>
            )}
            <button
              type="button"
              className="btn ghost"
              onClick={() =>
                window.open(
                  "/stage?thread=" + encodeURIComponent(thread.id) + "&project=" + encodeURIComponent(thread.projectId),
                  "_blank",
                  "noopener",
                )
              }
              title="在新窗口打开该任务的 Stage 视觉工作台"
            >
              <Layers size={12} />
              Stage
            </button>
            <button
              type="button"
              className="icon-btn"
              data-active={inspectorOpen || undefined}
              onClick={onToggleInspector}
              title={inspectorOpen ? "收起检查器" : "打开检查器"}
              aria-label={inspectorOpen ? "收起检查器" : "打开检查器"}
            >
              <PanelRight size={16} />
            </button>
          </div>
        </div>
        <Pipeline thread={thread} />
      </header>

      <div className="thread-body">
        <section className="prompt-block">
          <span className="prompt-label">原始需求</span>
          <p className="prompt-text">{thread.prompt}</p>
          <div className="prompt-meta">
            <span className="badge">
              {isWorktree ? <GitBranch size={11} /> : <HardDrive size={11} />}
              {isWorktree ? "Worktree 隔离" : "本地直改"}
            </span>
            <span className="badge">
              {thread.executionMode === "approve-plan" ? <ShieldCheck size={11} /> : <Terminal size={11} />}
              {thread.executionMode === "approve-plan" ? "先审计划" : "全自动托管"}
            </span>
            <span className="badge">
              {thread.modelPreference === "auto" ? "自动路由" : "指定 " + agentLabel(thread.modelPreference)}
            </span>
            <span className="badge">红队 {reviewAgentLabel(thread.reviewAgent)}</span>
            {thread.referenceDirs && thread.referenceDirs.length > 0 && (
              <span className="badge mono" title={thread.referenceDirs.join("\n")}>
                只读参考目录 {thread.referenceDirs.length}
              </span>
            )}
          </div>
        </section>

        {thread.mainWorkspaceWarning && !warningDismissed && (
          <div className="banner amber compact workspace-warning" role="status">
            <TriangleAlert size={13} />
            <span className="workspace-warning-text">{thread.mainWorkspaceWarning}</span>
            <button
              type="button"
              className="icon-btn workspace-warning-close"
              onClick={() => setWarningDismissed(true)}
              aria-label="关闭主工作区提醒"
              title="关闭提醒"
            >
              <X size={12} />
            </button>
          </div>
        )}

        {isActiveStatus(thread.status) && <HubStatusBar thread={thread} />}

        {relatedCards.length > 0 && (
          <div className="embedded-card-list">
            {relatedCards.map(({ card, readable }, index) => {
              if (card.id === null) return null;
              const choice = embeddedChoice[card.id];
              const text = embeddedText[card.id] ?? "";
              const busy = embeddedBusy === card.id;
              const cacheKey = card.id + ":" + card.text.slice(0, 64) + ":" + card.options.join("|").slice(0, 64);
              const explained = embeddedExplain[cacheKey];
              const explaining = Boolean(embeddedExplainLoading[cacheKey]);
              const explainError = embeddedExplainError[cacheKey];
              const recommendedIdx = recommendedOptionIndex(card.options, explained);
              const rawBody = readable.plainSummary || card.text;
              return (
                <section
                  className="card decision-card embedded-decision-card"
                  data-attention="true"
                  key={card.id ?? index}
                >
                  <header className="card-head">
                    <span className="card-title">
                      <MessageSquare size={14} />
                      待你拍板
                    </span>
                    <span className="badge">中台卡片 #{card.id}</span>
                    {readable.stageLabel && <span className="badge agent">{readable.stageLabel}</span>}
                  </header>
                  <h3 className="decision-title">{readable.title}</h3>
                  <DecisionPlainPanel
                    explanation={explained}
                    loading={explaining}
                    error={explainError}
                    disabled={busy}
                    onRefresh={() =>
                      void requestEmbeddedExplain(
                        card.id!,
                        cacheKey,
                        readable.title,
                        card.text,
                        card.options,
                        readable.stageLabel,
                        card.kind,
                        true,
                      )
                    }
                  />
                  {rawBody && (
                    explained ? (
                      <details className="autoloop-raw decision-raw-details">
                        <summary>查看原始技术详情</summary>
                        <pre className="autoloop-raw-body mono">{card.text || rawBody}</pre>
                      </details>
                    ) : (
                      <p className="decision-text">{rawBody}</p>
                    )
                  )}
                  {card.options.length > 0 && (
                    <div className="decision-options">
                      {card.options.map((option, optionIndex) => {
                        const isRec = recommendedIdx === optionIndex;
                        const plainOption = explained?.plainOptions?.[optionIndex];
                        return (
                          <button
                            key={optionIndex}
                            type="button"
                            className="decision-option"
                            data-active={choice === optionIndex || undefined}
                            data-recommended={isRec || undefined}
                            onClick={() =>
                              setEmbeddedChoice(previous => {
                                const next = { ...previous };
                                if (next[card.id!] === optionIndex) delete next[card.id!];
                                else next[card.id!] = optionIndex;
                                return next;
                              })
                            }
                            disabled={busy}
                          >
                            <span className="decision-option-index">{optionIndex + 1}</span>
                            <span className="decision-option-body">
                              <span className="decision-option-head">
                                <span>{option}</span>
                                {isRec && <span className="recommend-badge">推荐</span>}
                              </span>
                              {plainOption && plainOption !== option && (
                                <span className="decision-option-plain">{plainOption}</span>
                              )}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                  <textarea
                    className="textarea compact"
                    value={text}
                    onChange={event => setEmbeddedText(previous => ({ ...previous, [card.id!]: event.target.value }))}
                    placeholder="补充说明或直接给出指令"
                    rows={3}
                    disabled={busy}
                  />
                  <div className="decision-actions">
                    <button
                      type="button"
                      className="btn primary"
                      onClick={() => void answerEmbeddedCard(card.id!)}
                      disabled={busy || (choice === undefined && !text.trim())}
                    >
                      {busy ? <Loader2 size={13} className="spin" /> : <ArrowRight size={13} />}
                      {busy ? "提交中..." : "提交答复并继续"}
                    </button>
                    <span className="muted-text">
                      {choice !== undefined ? "已选择第 " + (choice + 1) + " 项" : "选择一个选项，或直接写指令"}
                    </span>
                  </div>
                </section>
              );
            })}
          </div>
        )}

        {showIntervention && interventionContext && <InterventionBlock context={interventionContext} />}

        {Boolean(thread.costAlerts?.length) && (
          <div className="banner amber" role="note" aria-label="费用与缓存提醒">
            <CircleAlert size={14} />
            <div className="banner-body">
              {thread.costAlerts?.map((alert, index) => (
                <span key={index}>
                  <strong>{alert.kind === "cache_drop" ? "缓存提醒" : "费用提醒"}</strong> {alert.message}
                </span>
              ))}
            </div>
          </div>
        )}

        {supersededByThreadId && onSelectThread && (
          <div className="banner neutral banner-with-actions" role="status">
            <CircleAlert size={14} />
            <div className="banner-body">
              <span>该记录属于过夜子任务的历史尝试，该项已发起新的运行记录。</span>
              <div className="banner-actions">
                <button
                  type="button"
                  className="btn ghost small"
                  onClick={() => onSelectThread(supersededByThreadId)}
                >
                  <ExternalLink size={12} />
                  跳转到最新尝试
                </button>
                {parentNightShift && onOpenNightShift && (
                  <button
                    type="button"
                    className="btn ghost small"
                    onClick={() => onOpenNightShift(parentNightShift.id)}
                  >
                    <Moon size={12} />
                    查看过夜队列
                  </button>
                )}
              </div>
            </div>
          </div>
        )}

        {thread.error && (
          <div className="banner rose banner-with-actions" role="alert">
            <CircleAlert size={14} />
            <div className="banner-body">
              <span>{thread.error}</span>
              {(canRetryViaNightShift || canResumeDirectly || canVerifyDirectly) && (
                <div className="banner-actions">
                  {canRetryViaNightShift && (
                    <button
                      type="button"
                      className="btn primary small"
                      onClick={() => void retryParentItem()}
                      disabled={retryingShiftItem}
                    >
                      {retryingShiftItem ? <Loader2 size={12} className="spin" /> : <RotateCcw size={12} />}
                      回到过夜队列并立即重试
                    </button>
                  )}
                  {canResumeDirectly && (
                    <button
                      type="button"
                      className="btn primary small"
                      onClick={() => void resume()}
                      disabled={resuming}
                    >
                      {resuming ? <Loader2 size={12} className="spin" /> : <RotateCcw size={12} />}
                      {resumeLabel}
                    </button>
                  )}
                  {canVerifyDirectly && (
                    <button
                      type="button"
                      className="btn ghost small"
                      onClick={() => void resumeToVerify()}
                      disabled={directVerifyBusy}
                      title="不再重跑施工，直接拿当前 worktree 里的代码进入验收与红队审查"
                    >
                      {directVerifyBusy ? <Loader2 size={12} className="spin" /> : <ShieldCheck size={12} />}
                      从当前代码直接验收
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>
        )}

        {thread.mandate && (
          <section
            className="card mandate-card"
            data-attention={thread.status === "awaiting_approval" || undefined}
          >
            <header className="card-head">
              <span className="card-title">
                <ListChecks size={14} />
                执行计划
              </span>
              <span className="badge agent">Worker {agentLabel(thread.mandate.workerAgent)}</span>
            </header>
            <p className="mandate-summary">{thread.mandate.summary}</p>
            {thread.mandate.handoffAgent && (
              <div className="mandate-handoff">
                <span className="badge agent">视觉骨架 {"->"} 业务接线</span>
                <span>{agentLabel(thread.mandate.handoffAgent)}（{thread.handoffCompleted ? "已移交" : "待移交"}）</span>
              </div>
            )}

            <div className="mandate-columns">
              <div className="mandate-section">
                <h4>
                  <Target size={12} />
                  目标
                </h4>
                {thread.mandate.goals.length > 0 ? (
                  <ul className="plain-list">
                    {thread.mandate.goals.map((goal, index) => (
                      <li key={index}>{goal}</li>
                    ))}
                  </ul>
                ) : (
                  <p className="muted-text">未列出具体目标</p>
                )}
              </div>
              <div className="mandate-section">
                <h4>
                  <BadgeCheck size={12} />
                  完成标准
                </h4>
                {thread.mandate.doneChecks.length > 0 ? (
                  <ul className="check-list">
                    {thread.mandate.doneChecks.map((check, index) => (
                      <li key={index}>
                        <span className="check-box" aria-hidden="true">
                          <Check size={10} />
                        </span>
                        <span>{check}</span>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="muted-text">未声明完成标准</p>
                )}
              </div>
            </div>

            {thread.mandate.targetFiles.length > 0 && (
              <div className="tag-row">
                <span className="tag-row-label">目标文件</span>
                {thread.mandate.targetFiles.map(file => (
                  <code className="tag mono" key={file} title={file}>
                    {file}
                  </code>
                ))}
              </div>
            )}

            {thread.mandate.verifyCommand && (
              <div className="code-line">
                <Terminal size={13} />
                <code className="mono">{thread.mandate.verifyCommand}</code>
              </div>
            )}

            {thread.mandate.nonGoals.length > 0 && (
              <details className="non-goals">
                <summary>
                  非目标（{thread.mandate.nonGoals.length}）
                  <ChevronDown size={12} />
                </summary>
                <ul className="plain-list">
                  {thread.mandate.nonGoals.map((item, index) => (
                    <li key={index}>{item}</li>
                  ))}
                </ul>
              </details>
            )}

            {thread.status === "awaiting_approval" && (
              <div className="approval-footer">
                <div className="approval-head">
                  <CircleAlert size={14} />
                  <span>计划已就绪，批准后 Worker 才会开始改动代码</span>
                  {thread.pendingCardId !== null && (
                    <span className="badge agent">已同步飞书 卡片 #{thread.pendingCardId}</span>
                  )}
                </div>
                {decisionExplainKey && (
                  <DecisionPlainPanel
                    explanation={activeDecisionExplain}
                    loading={activeDecisionLoading}
                    error={activeDecisionError}
                    disabled={approving !== null}
                    onRefresh={() => void requestThreadDecisionExplain(decisionExplainKey, thread.id, true)}
                  />
                )}
                <div className="approval-row">
                  <input
                    className="input"
                    value={revisionNote}
                    onChange={event => setRevisionNote(event.target.value)}
                    placeholder="可选：写下修改意见，让 Neon 重新规划"
                    onKeyDown={event => {
                      if (event.key === "Enter" && revisionNote.trim()) void approve("revise");
                    }}
                  />
                  <button
                    type="button"
                    className="btn primary"
                    onClick={() => void approve("approve")}
                    disabled={approving !== null}
                  >
                    {approving === "approve" ? <Loader2 size={13} className="spin" /> : <ArrowRight size={13} />}
                    批准开干
                    {activeDecisionExplain?.recommendedOption === 0 && <span className="recommend-badge">推荐</span>}
                  </button>
                  <button
                    type="button"
                    className="btn ghost"
                    onClick={() => void approve("revise")}
                    disabled={approving !== null || !revisionNote.trim()}
                    title={revisionNote.trim() ? "按修改意见重新规划" : "先填写修改意见"}
                  >
                    {approving === "revise" ? <Loader2 size={13} className="spin" /> : null}
                    按意见重规划
                    {activeDecisionExplain?.recommendedOption === 1 && <span className="recommend-badge">推荐</span>}
                  </button>
                </div>
              </div>
            )}
          </section>
        )}

        {thread.status === "blocked_on_human" && (
          <section className="card decision-card" data-attention="true">
            <header className="card-head">
              <span className="card-title">
                <MessageSquare size={14} />
                需要你拍板
              </span>
              {thread.pendingCardId !== null && (
                <span className="badge agent">已同步飞书 卡片 #{thread.pendingCardId}</span>
              )}
              <span className="status-chip" data-tone="waiting">
                <CircleDashed size={11} />
                暂停中
              </span>
            </header>
            <h3 className="decision-title">{question?.title ?? "Neon 在等你给方向"}</h3>
            {decisionExplainKey && (
              <DecisionPlainPanel
                explanation={activeDecisionExplain}
                loading={activeDecisionLoading}
                error={activeDecisionError}
                disabled={answering}
                onRefresh={() => void requestThreadDecisionExplain(decisionExplainKey, thread.id, true)}
              />
            )}
            {question?.text && (
              activeDecisionExplain ? (
                <details className="autoloop-raw decision-raw-details">
                  <summary>查看原始技术详情</summary>
                  <pre className="autoloop-raw-body mono">{question.text}</pre>
                </details>
              ) : (
                <p className="decision-text">{question.text}</p>
              )
            )}
            {question && question.options.length > 0 && (() => {
              const recommendedIdx = recommendedOptionIndex(question.options, activeDecisionExplain);
              return (
                <div className="decision-options">
                  {question.options.map((option, index) => {
                    const isRec = recommendedIdx === index;
                    const plainOption = activeDecisionExplain?.plainOptions?.[index];
                    return (
                      <button
                        key={index}
                        type="button"
                        className="decision-option"
                        disabled={answering}
                        data-active={answerChoice === index || undefined}
                        data-recommended={isRec || undefined}
                        onClick={() => setAnswerChoice(previous => (previous === index ? null : index))}
                      >
                        <span className="decision-option-index">{index + 1}</span>
                        <span className="decision-option-body">
                          <span className="decision-option-head">
                            <span>{option}</span>
                            {isRec && <span className="recommend-badge">推荐</span>}
                          </span>
                          {plainOption && plainOption !== option && (
                            <span className="decision-option-plain">{plainOption}</span>
                          )}
                        </span>
                      </button>
                    );
                  })}
                </div>
              );
            })()}
            <textarea
              className="textarea compact"
              value={answerText}
              onChange={event => setAnswerText(event.target.value)}
              disabled={answering}
              placeholder={missingVerify ? "填写验收命令" : "补充说明或直接给出指令"}
              rows={3}
            />
            <details
              className="non-goals"
              open={refDirsOpen}
              onToggle={event => setRefDirsOpen(event.currentTarget.open)}
            >
              <summary>
                <span>补充只读参考目录（可选，每行一个本机绝对路径）</span>
                <ChevronDown size={12} />
              </summary>
              <textarea
                className="textarea compact mono"
                value={answerReferenceDirs}
                onChange={event => setAnswerReferenceDirs(event.target.value)}
                placeholder={"例如：C:\\Projects\\DesignHandoff"}
                aria-label="补充只读参考目录"
                rows={2}
                spellCheck={false}
                disabled={answering}
              />
              {thread.referenceDirs && thread.referenceDirs.length > 0 && (
                <p className="muted-text mono" style={{ marginTop: 6 }}>
                  当前已授权：{thread.referenceDirs.join(" ; ")}
                </p>
              )}
            </details>
            <div className="decision-actions">
              <button
                type="button"
                className="btn primary"
                onClick={() => void answer()}
                disabled={answering || !answerPayload}
              >
                {answering ? <Loader2 size={13} className="spin" /> : <ArrowRight size={13} />}
                提交答复并继续
              </button>
              <span className="muted-text">
                {missingVerify ? "请填写非空的验收命令" : answerChoice !== null
                  ? "已选择第 " + (answerChoice + 1) + " 项"
                  : parsedAnswerReferenceDirs.length > 0
                    ? "已填写 " + parsedAnswerReferenceDirs.length + " 个只读参考目录"
                    : "选择一个选项，或直接写指令"}
              </span>
            </div>
          </section>
        )}

        {thread.timeline.length > 0 && (
          <section className="feed">
            <div className="feed-head">
              <span>执行时间线</span>
              <div className="timeline-filter" role="group" aria-label="时间线范围">
                <button
                  type="button"
                  className="timeline-filter-btn"
                  data-active={timelineMode === "all" || undefined}
                  aria-pressed={timelineMode === "all"}
                  onClick={() => changeTimelineMode("all")}
                >
                  全部
                </button>
                <button
                  type="button"
                  className="timeline-filter-btn"
                  data-active={timelineMode === "key" || undefined}
                  aria-pressed={timelineMode === "key"}
                  onClick={() => changeTimelineMode("key")}
                  title="只保留计划、验收、审查、待答与错误等关键节点"
                >
                  仅看关键节点
                </button>
              </div>
              <span className="feed-count mono">{filteredEvents.length} 条事件</span>
            </div>
            {start > 0 && (
              <button type="button" className="btn ghost small" onClick={() => {
                stickRef.current = false;
                setTimelineAnchor(earlierTimelineStart(start));
              }}>
                加载更早记录（剩余 {start} 条）
              </button>
            )}
            {visible.length === 0 ? (
              <p className="muted-text timeline-empty">
                {timelineMode === "key" ? "还没有关键节点事件" : "还没有执行事件"}
              </p>
            ) : (
              visible.map(event => (
                <FeedEvent
                  key={event.id}
                  event={event}
                  expanded={expanded.has(event.id)}
                  onToggle={() => toggleExpanded(event.id)}
                />
              ))
            )}
          </section>
        )}

        {thread.lastReview && (
          <section
            className="card review-card"
            data-passed={thread.lastReview.passed || undefined}
            data-blocking={blockingCount > 0 || undefined}
          >
            <header className="card-head">
              <span className="card-title">
                <ShieldCheck size={14} />
                红队审查
              </span>
              <span className="status-chip" data-tone={thread.lastReview.passed ? "ready" : "error"}>
                {thread.lastReview.passed ? <BadgeCheck size={11} /> : <CircleAlert size={11} />}
                {thread.lastReview.passed ? "通过" : "存在阻塞"}
              </span>
            </header>
            {thread.lastReview.findings.length > 0 && (
              <div className="review-tally">
                {blockingCount > 0 && <span className="review-tally-item" data-level="blocking">阻塞 {blockingCount}</span>}
                {suggestionCount > 0 && (
                  <span className="review-tally-item" data-level="suggestion">建议 {suggestionCount}</span>
                )}
              </div>
            )}
            <p className="review-summary">{thread.lastReview.humanSummary}</p>
            {thread.lastReview.findings.length > 0 && (() => {
              const canQuote = thread.status === "ready_to_merge" && isWorktree && Boolean(onQuoteFindings);
              const quotedKeys = new Set(quotedComments.map(diffCommentKey));
              const sortedFindings = [...thread.lastReview.findings].sort((a, b) =>
                a.level === b.level ? 0 : a.level === "blocking" ? -1 : 1,
              );
              return (
                <ul className="finding-list">
                  {sortedFindings.map((finding, index) => {
                    const key = diffCommentKey(findingToDiffComment(finding));
                    return (
                      <FindingRow
                        key={index}
                        finding={finding}
                        quoted={quotedKeys.has(key)}
                        onQuote={canQuote ? () => onQuoteFindings?.([finding]) : undefined}
                      />
                    );
                  })}
                </ul>
              );
            })()}
            {thread.status === "ready_to_merge" && hasReviewDelivery && (
              <div className="review-delivery">
                <div className="review-delivery-copy">
                  <BadgeCheck size={15} />
                  <div>
                    <strong>已达交付标准，推荐直接合并</strong>
                    <span>阻塞项为 0，可直接合并；需要微调时仍可引用建议到 Diff 批注。</span>
                  </div>
                </div>
                <button type="button" className="btn primary delivery-btn" onClick={() => onOpenInspectorTab("diff")}>
                  <GitMerge size={13} />
                  直接去合并
                </button>
              </div>
            )}
            {thread.status === "ready_to_merge" && (
              <div className="review-actions">
                <button type="button" className="btn primary" onClick={() => onOpenInspectorTab("diff")}>
                  <FileDiff size={13} />
                  查看 Diff 并合并
                </button>
                {isWorktree && onQuoteFindings && thread.lastReview.findings.length > 0 && (
                  <button
                    type="button"
                    className="btn ghost"
                    onClick={() => onQuoteFindings(thread.lastReview!.findings)}
                    title="把红队审查列出的全部建议一键引用到右侧 Diff 批注列表"
                  >
                    <MessageSquare size={13} />
                    一键引用全部建议（{thread.lastReview.findings.length}）
                  </button>
                )}
                <button
                  type="button"
                  className="btn ghost danger-ghost"
                  onClick={() => void discard()}
                  disabled={discarding}
                >
                  {discarding ? <Loader2 size={13} className="spin" /> : <Trash2 size={13} />}
                  丢弃分支
                </button>
              </div>
            )}
          </section>
        )}

        {isWorktree &&
          (thread.status === "ready_to_merge" || (thread.externallyMerged && thread.status !== "merged")) &&
          onThreadUpdated && (
          <MergeWorkflowPanel
            thread={thread}
            onThreadUpdated={onThreadUpdated}
            onError={message => onError?.(message)}
          />
        )}

        {(thread.status === "merged" || thread.status === "discarded") && (
          <div className={"banner " + (thread.status === "merged" ? "emerald" : "neutral")}>
            {thread.status === "merged" ? <BadgeCheck size={14} /> : <Trash2 size={14} />}
            <span>
              {thread.status === "merged"
                ? "已合并到 " + (thread.baseBranch ?? "主分支") + "，分支已清理。"
                : "任务已丢弃，未合并的改动不再保留。"}
            </span>
          </div>
        )}

        <div className="thread-end" />
      </div>

      {showJump && (
        <button type="button" className="jump-latest" onClick={jumpToLatest} title="回到最新事件">
          <ArrowDown size={13} />
          回到最新
        </button>
      )}
    </div>
  );
}
