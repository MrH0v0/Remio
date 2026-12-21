import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  BadgeCheck,
  Check,
  CircleAlert,
  CircleDashed,
  Copy,
  FileDiff,
  FileText,
  GitBranch,
  GitMerge,
  Image as ImageIcon,
  Loader2,
  Moon,
  RefreshCw,
  ShieldCheck,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import type {
  AutoloopCardAnswer,
  AutoloopStateResponse,
  CardExplanation,
  DiffReviewComment,
  MergeResult,
  NightShiftRecord,
  ProjectRecord,
  ThreadRecord,
  UsageAnalyticsResponse,
  WorktreeDiffSummary,
} from "../types";
import { api, proofUrl } from "../api";
import {
  agentLabel,
  canMergeNightShift,
  diffCommentKey,
  formatClock,
  recommendedOptionIndex,
  relativeTime,
  type InspectorTab,
} from "../shared";
import { humanizeCard, readAgents, readCards, readChannels } from "../autoloop";
import { DiffViewer } from "./DiffViewer";
import { UsageDashboard } from "./UsageDashboard";
import { MergeWorkflowPanel } from "./MergeWorkflowPanel";
import { useConfirm } from "./ConfirmDialog";

export interface InspectorDrawerProps {
  thread: ThreadRecord | null;
  nightShift: NightShiftRecord | null;
  parentNightShift: NightShiftRecord | null;
  threads?: ThreadRecord[];
  projects?: ProjectRecord[];
  open: boolean;
  tab: InspectorTab;
  onChangeTab: (tab: InspectorTab) => void;
  onClose: () => void;
  onThreadUpdated: (thread: ThreadRecord) => void;
  onNightShiftUpdated: (nightShift: NightShiftRecord) => void;
  onOpenThread?: (threadId: string) => void;
  onError: (message: string) => void;
  reviewComments?: DiffReviewComment[];
  focusedDiffFile?: { threadId: string; path: string; seq: number } | null;
  focusedCard?: { cardId: number | null; seq: number } | null;
  onChangeReviewComments?: (threadId: string, updater: (previous: DiffReviewComment[]) => DiffReviewComment[]) => void;
  autoloop: AutoloopStateResponse | null;
  autoloopLoading: boolean;
  usage: UsageAnalyticsResponse | null;
  usageLoading: boolean;
  onRefreshAutoloop: () => void;
  onCardSettled?: (cardId: number) => void;
  onAnswerCard?: (cardId: number, payload: AutoloopCardAnswer) => Promise<void>;
  settledCardIds?: Set<number>;
}

const FILE_STATUS_LETTER: Record<string, string> = {
  added: "A",
  modified: "M",
  deleted: "D",
  renamed: "R",
  untracked: "?",
};

const FILE_STATUS_LABEL: Record<string, string> = {
  added: "新增",
  modified: "修改",
  deleted: "删除",
  renamed: "重命名",
  untracked: "未跟踪",
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function EmptyState({ icon, title, hint }: { icon: React.ReactNode; title: string; hint?: string }) {
  return (
    <div className="empty-state">
      <span className="empty-icon">{icon}</span>
      <span className="empty-title">{title}</span>
      {hint && <span className="empty-hint">{hint}</span>}
    </div>
  );
}

type ProofView =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "image"; url: string }
  | { status: "text"; content: string }
  | { status: "error"; error: string };

type DiffTarget = { kind: "thread" | "nightShift"; id: string };

function ThreadDiffReview({
  threadId,
  file,
  comments,
  onChangeComments,
  onSelectFile,
  onThreadUpdated,
  onError,
}: {
  threadId: string;
  file: WorktreeDiffSummary["files"][number];
  comments: DiffReviewComment[];
  onChangeComments: (updater: (previous: DiffReviewComment[]) => DiffReviewComment[]) => void;
  onSelectFile: (filePath: string) => void;
  onThreadUpdated: InspectorDrawerProps["onThreadUpdated"];
  onError: InspectorDrawerProps["onError"];
}) {
  const [summaryNote, setSummaryNote] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [resetCount, setResetCount] = useState(0);
  function clear() {
    onChangeComments(() => []);
    setSummaryNote("");
    setResetCount(n => n + 1);
  }
  async function submit() {
    setSubmitting(true);
    try {
      const { thread } = await api.reviseThread(threadId, { comments, summaryNote: summaryNote.trim() || undefined });
      clear();
      onThreadUpdated(thread);
    } catch (error) {
      onError(errorMessage(error));
    } finally {
      setSubmitting(false);
    }
  }
  return (
    <fieldset className="diff-review" disabled={submitting} aria-label="Diff 行级批注">
      <DiffViewer key={resetCount + ":" + file.path} patch={file.patch} review={{
        file: file.path, comments,
        onSave: item => onChangeComments(previous => {
          const key = diffCommentKey(item);
          const index = previous.findIndex(c => diffCommentKey(c) === key);
          return index < 0 ? [...previous, item] : previous.map((c, i) => i === index ? item : c);
        }),
        onDelete: item => onChangeComments(previous => {
          const key = diffCommentKey(item);
          return previous.filter(c => diffCommentKey(c) !== key);
        }),
      }} />
      <div className="revision-panel">
        <strong aria-live="polite">已添加 {comments.length} 条行级批注</strong>
        {comments.length > 0 && (
          <ul className="revision-list">
            {comments.map(item => {
              const key = diffCommentKey(item);
              return (
                <li className="revision-item" key={key}>
                  <div className="revision-item-head">
                    <button
                      type="button"
                      className="revision-item-loc mono"
                      onClick={() => onSelectFile(item.file)}
                      title={"定位到 " + item.file + " 第 " + item.line + " 行"}
                    >
                      {item.file}:L{item.line}
                    </button>
                    <button
                      type="button"
                      className="icon-btn revision-item-remove"
                      onClick={() => onChangeComments(previous => previous.filter(c => diffCommentKey(c) !== key))}
                      aria-label={"移除批注 " + item.file + " 第 " + item.line + " 行"}
                      title="移除此条批注"
                    >
                      <X size={11} />
                    </button>
                  </div>
                  <p className="revision-item-text">{item.comment}</p>
                </li>
              );
            })}
          </ul>
        )}
        <label className="field-label" htmlFor="revision-note">总备注（可选）</label>
        <textarea id="revision-note" className="input" rows={2} value={summaryNote} onChange={e => setSummaryNote(e.target.value)} />
        <div className="merge-actions">
          <button type="button" className="btn primary" disabled={!comments.length} onClick={() => void submit()}>
            {submitting ? "正在打回..." : "打回 Worker 定向精修"}
          </button>
          <button type="button" className="btn ghost" onClick={clear}>清空</button>
          <span className="revision-hint">打回后会重跑 Worker 施工、验收与红队审查。</span>
        </div>
      </div>
    </fieldset>
  );
}

const WIDTH_KEY = "remio.inspectorWidth";
const MIN_WIDTH = 340;
const MAX_WIDTH = 860;
const DEFAULT_WIDTH = 460;

/** Single source of truth for the inspector width range: leave room for the sidebar and a usable main column. */
function clampWidth(value: number): number {
  const max = Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, window.innerWidth - 560));
  return Math.round(Math.min(max, Math.max(MIN_WIDTH, value)));
}

function readWidth(): number {
  try {
    const stored = Number(window.localStorage.getItem(WIDTH_KEY));
    if (Number.isFinite(stored) && stored > 0) return clampWidth(stored);
  } catch {
    /* storage may be unavailable */
  }
  return DEFAULT_WIDTH;
}

function saveWidth(value: number) {
  try {
    window.localStorage.setItem(WIDTH_KEY, String(value));
  } catch {
    /* ignore */
  }
}

/** Drag handle on the inspector's left edge; width persists across reloads. */
function useResizableWidth() {
  const [width, setWidth] = useState(readWidth);
  const [dragging, setDragging] = useState(false);

  useEffect(() => {
    const onResize = () => setWidth(previous => clampWidth(previous));
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const startDrag = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = width;
    let latest = startWidth;
    setDragging(true);
    const onMove = (move: PointerEvent) => {
      latest = clampWidth(startWidth + (startX - move.clientX));
      setWidth(latest);
    };
    const onUp = () => {
      setDragging(false);
      saveWidth(latest);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  };

  const nudge = (delta: number) => {
    setWidth(previous => {
      const next = clampWidth(previous + delta);
      saveWidth(next);
      return next;
    });
  };

  const reset = () => {
    const next = clampWidth(DEFAULT_WIDTH);
    setWidth(next);
    saveWidth(next);
  };

  return { width, dragging, startDrag, nudge, reset };
}

function CopyPathButton({ path }: { path: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1400);
    return () => window.clearTimeout(timer);
  }, [copied]);
  return (
    <button
      type="button"
      className="icon-btn diff-copy-btn"
      title={copied ? "已复制" : "复制文件路径"}
      aria-label={copied ? "已复制文件路径" : "复制文件路径"}
      onClick={() =>
        void navigator.clipboard
          .writeText(path)
          .then(() => setCopied(true))
          .catch(() => undefined)
      }
    >
      {copied ? <Check size={12} className="copy-ok" /> : <Copy size={12} />}
    </button>
  );
}

export function InspectorDrawer({
  thread,
  nightShift,
  parentNightShift,
  threads = [],
  projects = [],
  open,
  tab,
  onChangeTab,
  onClose,
  onThreadUpdated,
  onNightShiftUpdated,
  onOpenThread,
  onError,
  reviewComments = [],
  focusedDiffFile = null,
  focusedCard = null,
  onChangeReviewComments,
  autoloop,
  autoloopLoading,
  usage,
  usageLoading,
  onRefreshAutoloop,
  onCardSettled,
  onAnswerCard,
  settledCardIds = new Set<number>(),
}: InspectorDrawerProps) {
  const confirm = useConfirm();
  const resize = useResizableWidth();
  const [loadedDiff, setLoadedDiff] = useState<{ target: DiffTarget; diff: WorktreeDiffSummary | null } | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [commitMessage, setCommitMessage] = useState("");
  const [merging, setMerging] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  const [mergeResult, setMergeResult] = useState<MergeResult | null>(null);
  const [proofIndex, setProofIndex] = useState<number | null>(null);
  const [proof, setProof] = useState<ProofView>({ status: "idle" });
  const [cardChoice, setCardChoice] = useState<Record<number, number>>({});
  const [cardText, setCardText] = useState<Record<number, string>>({});
  const [cardBusy, setCardBusy] = useState<number | null>(null);
  const [cardScope, setCardScope] = useState<"all" | "current">("all");
  const [aiExplain, setAiExplain] = useState<Record<string, CardExplanation>>({});
  const [aiLoading, setAiLoading] = useState<Record<string, boolean>>({});
  const aiRequestedRef = useRef<Set<string>>(new Set());
  const cardNodesRef = useRef<Map<number, HTMLDivElement>>(new Map());
  const diffRequest = useRef(0);

  const threadId = thread?.id ?? null;
  const nightShiftId = nightShift?.id ?? null;
  const updatedAt = nightShift?.updatedAt ?? thread?.updatedAt ?? null;
  const workspaceMode = thread?.workspaceMode ?? null;
  const currentAttemptId = parentNightShift?.items.find(item => item.id === thread?.nightShiftItemId)?.threadId;
  const superseded = currentAttemptId && currentAttemptId !== threadId;
  const archivedAttempt = thread?.nightShiftId && (superseded ||
    ((thread.status === "failed" || thread.status === "discarded") && (!parentNightShift || parentNightShift.status === "merged")));
  const diffKind: DiffTarget["kind"] | null = nightShiftId
    ? "nightShift"
    : threadId && workspaceMode === "worktree" && !archivedAttempt
      ? "thread"
      : null;
  const diffId = nightShiftId ?? threadId;
  const diff = loadedDiff && loadedDiff.target.kind === diffKind && loadedDiff.target.id === diffId ? loadedDiff.diff : null;
  const diffTarget: DiffTarget | null = diffKind && diffId ? { kind: diffKind, id: diffId } : null;
  const mergeReady = nightShift ? canMergeNightShift(nightShift) : thread?.status === "ready_to_merge";

  const loadDiff = useCallback(async (target: DiffTarget) => {
    const request = ++diffRequest.current;
    setDiffLoading(true);
    setDiffError(null);
    try {
      const result = target.kind === "nightShift" ? await api.nightShiftDiff(target.id) : await api.diff(target.id);
      if (request !== diffRequest.current) return;
      setLoadedDiff({ target, diff: result.diff });
      setSelectedPath(previous => {
        if (previous && result.diff?.files.some(file => file.path === previous)) return previous;
        return result.diff?.files[0]?.path ?? null;
      });
    } catch (error) {
      if (request !== diffRequest.current) return;
      setDiffError(errorMessage(error));
    } finally {
      if (request === diffRequest.current) setDiffLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!diffKind || !diffId) {
      diffRequest.current += 1;
      setLoadedDiff(null);
      setDiffLoading(false);
      setDiffError(null);
      setSelectedPath(null);
      return;
    }
    void loadDiff({ kind: diffKind, id: diffId });
  }, [diffKind, diffId, updatedAt, loadDiff]);

  useEffect(() => {
    setMergeResult(null);
    setCommitMessage("");
    setProofIndex(null);
    setProof({ status: "idle" });
  }, [threadId, nightShiftId]);

  const files = diff?.files ?? [];

  useEffect(() => {
    if (!focusedDiffFile || !files.length) return;
    const normalized = focusedDiffFile.path.replace(/\\/g, "/").replace(/^\.\//, "");
    const match =
      files.find(file => file.path === normalized) ??
      files.find(file => file.path.endsWith("/" + normalized) || normalized.endsWith("/" + file.path));
    if (match) setSelectedPath(match.path);
  }, [focusedDiffFile, files]);

  const selectedFile = useMemo(
    () => files.find(file => file.path === selectedPath) ?? files[0] ?? null,
    [files, selectedPath],
  );

  const agents = readAgents(autoloop?.state);
  const onlineCount = agents.filter(agent => agent.online).length;
  const channels = readChannels(autoloop?.state);
  const onlineChannelCount = channels.filter(channel => channel.online).length;
  const cards = useMemo(() => readCards(autoloop?.state), [autoloop]);
  const visibleCards = useMemo(
    () => cards.filter(card => card.id === null || !settledCardIds.has(card.id)),
    [cards, settledCardIds],
  );
  const cardItems = useMemo(() => {
    const items = visibleCards.map((card, index) => {
      const readable = humanizeCard(card, threads, projects);
      const isCurrentThread = Boolean(threadId && readable.sourceThreadId === threadId);
      return { card, index, readable, isCurrentThread };
    });
    return items.sort((a, b) => Number(b.isCurrentThread) - Number(a.isCurrentThread));
  }, [visibleCards, threads, projects, threadId]);
  const currentThreadCardCount = useMemo(
    () => cardItems.filter(item => item.isCurrentThread).length,
    [cardItems],
  );
  const hasOtherThreadCards = cardItems.length > currentThreadCardCount;
  const displayedCardItems =
    cardScope === "current" && threadId && currentThreadCardCount > 0
      ? cardItems.filter(item => item.isCurrentThread)
      : cardItems;

  useEffect(() => {
    if (!focusedCard || !open || tab !== "autoloop") return;
    if (focusedCard.cardId !== null) {
      setCardScope("all");
      const node = cardNodesRef.current.get(focusedCard.cardId);
      if (node) node.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }
  }, [focusedCard, open, tab, cardItems.length]);

  const openProof = async (index: number) => {
    if (!thread) return;
    const artifact = thread.proofArtifacts[index];
    if (!artifact) return;
    setProofIndex(index);
    const isImage = artifact.kind === "screenshot" || /\.(png|jpe?g|webp)$/i.test(artifact.path);
    if (isImage) {
      setProof({ status: "image", url: proofUrl(thread.id, index) });
      return;
    }
    setProof({ status: "loading" });
    try {
      const response = await fetch(proofUrl(thread.id, index));
      if (!response.ok) throw new Error("证据读取失败（HTTP " + response.status + "）");
      const text = await response.text();
      let content = text;
      if (/\.json$/i.test(artifact.path)) {
        try {
          content = JSON.stringify(JSON.parse(text), null, 2);
        } catch {
          content = text;
        }
      }
      setProof({ status: "text", content });
    } catch (error) {
      setProof({ status: "error", error: errorMessage(error) });
    }
  };

  const merge = async () => {
    if (!diffTarget || merging) return;
    setMerging(true);
    try {
      const message = commitMessage.trim() || undefined;
      let merged: MergeResult;
      if (diffTarget.kind === "nightShift") {
        const result = await api.mergeNightShift(diffTarget.id, message);
        merged = result.merge;
        onNightShiftUpdated(result.nightShift);
      } else {
        const result = await api.merge(diffTarget.id, { commitMessage: message });
        merged = result.merge;
        onThreadUpdated(result.thread);
      }
      setMergeResult(merged);
      if (merged.merged) {
        setSelectedPath(null);
        void loadDiff(diffTarget);
      }
    } catch (error) {
      onError(errorMessage(error));
    } finally {
      setMerging(false);
    }
  };

  const discard = async () => {
    if (!diffTarget || discarding) return;
    const ok = await confirm(
      diffTarget.kind === "nightShift"
        ? {
            title: "丢弃过夜集成分支？",
            message: "队列中所有已提交但未合并的改动都会丢失，无法恢复。",
            confirmLabel: "丢弃分支",
          }
        : {
            title: "丢弃这个 Worktree？",
            message: "未合并的改动会全部丢失，无法恢复。",
            confirmLabel: "丢弃 Worktree",
          },
    );
    if (!ok) return;
    setDiscarding(true);
    try {
      if (diffTarget.kind === "nightShift") {
        onNightShiftUpdated((await api.discardNightShift(diffTarget.id)).nightShift);
      } else {
        onThreadUpdated((await api.discard(diffTarget.id)).thread);
      }
    } catch (error) {
      onError(errorMessage(error));
    } finally {
      setDiscarding(false);
    }
  };

  const requestExplain = useCallback(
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
      aiRequestedRef.current.add(cacheKey);
      setAiLoading(previous => ({ ...previous, [cacheKey]: true }));
      try {
        const result = await api.explainAutoloopCard(cardId, {
          title,
          text,
          options: options.length > 0 ? options : undefined,
          stageLabel: stageLabel ?? undefined,
          decisionKind: kind === "ask" ? "ask" : "alert",
          force,
        });
        setAiExplain(previous => ({ ...previous, [cacheKey]: result.explanation }));
      } catch (error) {
        if (force) onError(errorMessage(error));
      } finally {
        setAiLoading(previous => ({ ...previous, [cacheKey]: false }));
      }
    },
    [onError],
  );

  useEffect(() => {
    if (!open || tab !== "autoloop") return;
    for (const card of visibleCards) {
      if (card.id === null || !card.text.trim()) continue;
      const readable = humanizeCard(card, threads, projects);
      if (!readable.needsAiFallback && card.kind !== "ask" && card.options.length === 0) continue;
      const cacheKey = card.id + ":" + card.text.slice(0, 64) + ":" + card.options.join("|").slice(0, 64);
      if (aiRequestedRef.current.has(cacheKey)) continue;
      void requestExplain(card.id, cacheKey, readable.title, card.text, card.options, readable.stageLabel, card.kind, false);
    }
  }, [open, tab, visibleCards, threads, projects, requestExplain]);

  const answerCard = async (cardId: number) => {
    if (cardBusy !== null) return;
    const choice = cardChoice[cardId];
    const text = (cardText[cardId] ?? "").trim();
    if (choice === undefined && !text) return;
    setCardBusy(cardId);
    try {
      if (onAnswerCard) {
        await onAnswerCard(cardId, { choice, text: text || undefined });
      } else {
        await api.answerAutoloopCard(cardId, { choice, text: text || undefined });
        // The app-level settled set hides the answered card immediately so it never flashes back while the hub settles.
        onCardSettled?.(cardId);
      }
      setCardText(previous => ({ ...previous, [cardId]: "" }));
      setCardChoice(previous => {
        const next = { ...previous };
        delete next[cardId];
        return next;
      });
      onRefreshAutoloop();
    } catch (error) {
      onError(errorMessage(error));
    } finally {
      setCardBusy(null);
    }
  };

  if (!open) return null;

  return (
    <aside
      className="inspector"
      aria-label="检查器"
      data-dragging={resize.dragging || undefined}
      style={{ "--inspector-width": resize.width + "px" } as React.CSSProperties}
    >
      <div
        className="inspector-resizer"
        role="separator"
        aria-orientation="vertical"
        aria-label="拖拽调整检查器宽度（双击恢复默认）"
        aria-valuemin={MIN_WIDTH}
        aria-valuemax={MAX_WIDTH}
        aria-valuenow={resize.width}
        tabIndex={0}
        title="拖拽调整宽度，双击恢复默认"
        onPointerDown={resize.startDrag}
        onDoubleClick={resize.reset}
        onKeyDown={event => {
          if (event.key === "ArrowLeft") {
            event.preventDefault();
            resize.nudge(24);
          } else if (event.key === "ArrowRight") {
            event.preventDefault();
            resize.nudge(-24);
          }
        }}
      />
      <div className="inspector-tabs" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={tab === "diff"}
          className="inspector-tab"
          data-active={tab === "diff" || undefined}
          onClick={() => onChangeTab("diff")}
        >
          <FileDiff size={13} />
          代码 Diff
          {diff && diff.files.length > 0 && <span className="tab-count">{diff.files.length}</span>}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "proofs"}
          className="inspector-tab"
          data-active={tab === "proofs" || undefined}
          onClick={() => onChangeTab("proofs")}
        >
          <ShieldCheck size={13} />
          验收证据
          {thread && thread.proofArtifacts.length > 0 && (
            <span className="tab-count">{thread.proofArtifacts.length}</span>
          )}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "autoloop"}
          className="inspector-tab"
          data-active={tab === "autoloop" || undefined}
          onClick={() => onChangeTab("autoloop")}
        >
          <Activity size={13} />
          中台状态
          {visibleCards.length > 0 && <span className="tab-count" data-tone="waiting">{visibleCards.length}</span>}
        </button>
        <button type="button" className="icon-btn inspector-close" onClick={onClose} aria-label="关闭检查器">
          <X size={14} />
        </button>
      </div>

      {tab === "diff" && (
        <div className="inspector-body">
          {!thread && !nightShift ? (
            <EmptyState icon={<FileDiff size={18} />} title="选择一个任务" hint="选中左侧任务后查看 Worktree 改动" />
          ) : archivedAttempt ? (
            <EmptyState icon={<FileDiff size={18} />} title="历史尝试分支已归档，无代码 Diff" />
          ) : !diffTarget ? (
            <EmptyState
              icon={<FileText size={18} />}
              title="本地直改模式没有 Worktree Diff"
              hint="改动直接写入项目目录，可在验收证据中查看快照"
            />
          ) : (
            <>
              {nightShift && (
                <div className="ns-inspector-note">
                  <Moon size={12} />
                  <span>过夜累计改动：{nightShift.title}</span>
                </div>
              )}
              <div className="diff-toolbar">
                {(() => {
                  const branchLabel = diff
                    ? diff.baseBranch + " -> " + diff.headBranch
                    : nightShift
                      ? nightShift.baseBranch + " -> " + nightShift.integrationBranch
                      : thread?.branchName ?? "Worktree";
                  return (
                    <span className="badge mono" title={branchLabel}>
                      <GitBranch size={11} />
                      <span className="ellipsis">{branchLabel}</span>
                    </span>
                  );
                })()}
                <span className="diff-stat add">+{diff?.totalAdditions ?? 0}</span>
                <span className="diff-stat del">-{diff?.totalDeletions ?? 0}</span>
                <span className="toolbar-spacer" />
                <button
                  type="button"
                  className="icon-btn"
                  onClick={() => void loadDiff(diffTarget)}
                  title="刷新 Diff"
                  aria-label="刷新 Diff"
                  disabled={diffLoading}
                >
                  <RefreshCw size={13} className={diffLoading ? "spin" : undefined} />
                </button>
              </div>

              {diffError && (
                <div className="banner rose compact">
                  <CircleAlert size={13} />
                  <span>{diffError}</span>
                </div>
              )}

              {mergeResult && !mergeResult.merged && (
                <div className="banner rose merge-banner">
                  <CircleAlert size={13} />
                  <div>
                    <strong>{mergeResult.message}</strong>
                    {mergeResult.conflictFiles.length > 0 && (
                      <ul className="conflict-list mono">
                        {mergeResult.conflictFiles.map(file => (
                          <li key={file}>{file}</li>
                        ))}
                      </ul>
                    )}
                  </div>
                </div>
              )}
              {mergeResult?.merged && (
                <div className="banner emerald merge-banner">
                  <BadgeCheck size={13} />
                  <span>
                    {mergeResult.message}
                    {mergeResult.commitHash && <code className="mono"> {mergeResult.commitHash.slice(0, 8)}</code>}
                  </span>
                </div>
              )}

              {diffLoading && !diff ? (
                <div className="inspector-loading">
                  <Loader2 size={15} className="spin" />
                  <span>正在读取改动</span>
                </div>
              ) : !diff || files.length === 0 ? (
                <EmptyState
                  icon={<FileText size={18} />}
                  title="暂无改动"
                  hint={
                    nightShift
                      ? "子任务提交到过夜集成分支后，这里会出现累计改动"
                      : "Worker 提交后这里会出现文件与 unified diff"
                  }
                />
              ) : (
                <>
                  <div className="diff-files scroll-y" role="listbox" aria-label="改动文件">
                    {files.map(file => (
                      <button
                        type="button"
                        key={file.path}
                        className="diff-file"
                        role="option"
                        aria-selected={file.path === selectedFile?.path}
                        data-active={file.path === selectedFile?.path || undefined}
                        onClick={() => setSelectedPath(file.path)}
                        title={file.path}
                      >
                        <span className="file-status" data-status={file.status} title={FILE_STATUS_LABEL[file.status]}>
                          {FILE_STATUS_LETTER[file.status] ?? "?"}
                        </span>
                        <span className="diff-file-path mono">{file.path}</span>
                        <span className="diff-file-stat mono">
                          <span className="add">+{file.additions}</span>
                          <span className="del">-{file.deletions}</span>
                        </span>
                      </button>
                    ))}
                  </div>

                  <div className="diff-file-head">
                    <span className="mono ellipsis" title={selectedFile?.path}>
                      {selectedFile?.path}
                    </span>
                    {selectedFile && <CopyPathButton path={selectedFile.path} />}
                    <span className="diff-file-head-stat mono">
                      <span className="add">+{selectedFile?.additions ?? 0}</span>
                      <span className="del">-{selectedFile?.deletions ?? 0}</span>
                    </span>
                    <span className="badge">
                      {FILE_STATUS_LABEL[selectedFile?.status ?? "modified"] ?? selectedFile?.status}
                    </span>
                  </div>
                  {diffKind === "thread" && thread?.status === "ready_to_merge" && selectedFile ? (
                    <ThreadDiffReview
                      key={thread.id + ":" + thread.rounds}
                      threadId={thread.id}
                      file={selectedFile}
                      comments={reviewComments}
                      onChangeComments={updater => onChangeReviewComments?.(thread.id, updater)}
                      onSelectFile={targetPath => {
                        const normalized = targetPath.replace(/\\/g, "/").replace(/^\.\//, "");
                        const match =
                          files.find(file => file.path === normalized) ??
                          files.find(file => file.path.endsWith("/" + normalized) || normalized.endsWith("/" + file.path));
                        if (match) setSelectedPath(match.path);
                      }}
                      onThreadUpdated={onThreadUpdated}
                      onError={onError}
                    />
                  ) : <DiffViewer patch={selectedFile?.patch ?? ""} />}
                </>
              )}

              {mergeReady && nightShift && (
                <div className="merge-panel">
                  <label className="field-label" htmlFor="merge-message">
                    合并提交信息（可选）
                  </label>
                  <input
                    id="merge-message"
                    className="input"
                    value={commitMessage}
                    onChange={event => setCommitMessage(event.target.value)}
                    placeholder={"Night Shift: " + nightShift.title}
                  />
                  <div className="merge-actions">
                    <button type="button" className="btn primary" onClick={() => void merge()} disabled={merging}>
                      {merging ? <Loader2 size={13} className="spin" /> : <GitMerge size={13} />}
                      合并过夜分支
                    </button>
                    <button
                      type="button"
                      className="btn ghost danger-ghost"
                      onClick={() => void discard()}
                      disabled={discarding}
                    >
                      {discarding ? <Loader2 size={13} className="spin" /> : <Trash2 size={13} />}
                      丢弃过夜分支
                    </button>
                  </div>
                </div>
              )}

              {mergeReady && !nightShift && thread && (
                <div className="merge-panel">
                  <MergeWorkflowPanel
                    key={thread.id}
                    thread={thread}
                    onThreadUpdated={onThreadUpdated}
                    onError={onError}
                    variant="inspector"
                  />
                  {thread.status === "ready_to_merge" && (
                    <div className="merge-actions">
                      <button
                        type="button"
                        className="btn ghost danger-ghost"
                        onClick={() => void discard()}
                        disabled={discarding}
                      >
                        {discarding ? <Loader2 size={13} className="spin" /> : <Trash2 size={13} />}
                        丢弃 Worktree
                      </button>
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      )}

      {tab === "proofs" && (
        <div className="inspector-body">
          {!thread ? (
            <EmptyState icon={<ShieldCheck size={18} />} title="选择一个任务" hint="验收证据会随任务快照一起出现" />
          ) : (
            <>
              {thread.lastSnapshot ? (
                <section className="proof-section">
                  <div className="proof-head">
                    <span className="proof-title">最近快照</span>
                    <span className="muted-text mono">{formatClock(thread.lastSnapshot.capturedAt)}</span>
                  </div>
                  <div className="snapshot-meta">
                    <span className="badge mono" title={thread.lastSnapshot.branch ?? undefined}>
                      <GitBranch size={11} />
                      <span className="ellipsis">{thread.lastSnapshot.branch ?? "无分支"}</span>
                    </span>
                    <span className="badge">第 {thread.lastSnapshot.round} 轮</span>
                    <span className="badge agent">{agentLabel(thread.lastSnapshot.workerAgent)}</span>
                  </div>
                  <div className="snapshot-verify">
                    <code className="mono">{thread.lastSnapshot.verifyCommand ?? "未配置验收命令"}</code>
                    {thread.lastSnapshot.verifyExitCode !== null ? (
                      <span
                        className="exit-badge"
                        data-ok={thread.lastSnapshot.verifyExitCode === 0 || undefined}
                      >
                        退出码 {thread.lastSnapshot.verifyExitCode}
                      </span>
                    ) : (
                      <span className="exit-badge" data-pending="true">
                        未运行
                      </span>
                    )}
                  </div>
                  {thread.lastSnapshot.changedFiles.length > 0 && (
                    <ul className="changed-files">
                      {thread.lastSnapshot.changedFiles.map(file => (
                        <li key={file} className="mono">
                          {file}
                        </li>
                      ))}
                    </ul>
                  )}
                  {thread.lastSnapshot.verifyOutputTail && (
                    <pre className="proof-output mono scroll-y">{thread.lastSnapshot.verifyOutputTail}</pre>
                  )}
                </section>
              ) : (
                <EmptyState icon={<Terminal size={18} />} title="还没有验收快照" hint="Worker 完成第一轮后生成" />
              )}

              <section className="proof-section">
                <div className="proof-head">
                  <span className="proof-title">证据文件</span>
                  <span className="muted-text mono">{thread.proofArtifacts.length}</span>
                </div>
                {thread.proofArtifacts.length === 0 ? (
                  <p className="muted-text">暂无证据文件</p>
                ) : (
                  <div className="proof-list">
                    {thread.proofArtifacts.map((artifact, index) => (
                      <button
                        type="button"
                        key={artifact.path + index}
                        className="proof-item"
                        data-active={proofIndex === index || undefined}
                        onClick={() => void openProof(index)}
                        title={artifact.path}
                      >
                        <span className="proof-kind">
                          {artifact.kind === "screenshot" ? <ImageIcon size={13} /> : <FileText size={13} />}
                        </span>
                        <span className="proof-item-body">
                          <span className="proof-label">{artifact.label}</span>
                          <span className="proof-meta mono">{relativeTime(artifact.createdAt)}</span>
                        </span>
                      </button>
                    ))}
                  </div>
                )}
              </section>

              {proofIndex !== null && proof.status !== "idle" && (
                <section className="proof-section proof-viewer-section">
                  <div className="proof-head">
                    <span className="proof-title">证据预览</span>
                    <button type="button" className="icon-btn" onClick={() => setProof({ status: "idle" })} aria-label="关闭预览">
                      <X size={12} />
                    </button>
                  </div>
                  {proof.status === "loading" && (
                    <div className="inspector-loading">
                      <Loader2 size={14} className="spin" />
                      <span>正在读取证据</span>
                    </div>
                  )}
                  {proof.status === "image" && (
                    <img className="proof-image" src={proof.url} alt={thread.proofArtifacts[proofIndex]?.label ?? "证据截图"} />
                  )}
                  {proof.status === "text" && <pre className="proof-output tall mono scroll-y">{proof.content}</pre>}
                  {proof.status === "error" && (
                    <div className="banner rose compact">
                      <CircleAlert size={13} />
                      <span>{proof.error}</span>
                    </div>
                  )}
                </section>
              )}
            </>
          )}
        </div>
      )}

      {tab === "autoloop" && (() => {
        const pendingCardsSection = (
          <section className="proof-section">
            <div className="proof-head">
              <span className="proof-title">待答卡片</span>
              {threadId && currentThreadCardCount > 0 && hasOtherThreadCards && (
                <div className="card-scope-toggle" role="group" aria-label="按对话筛选待答卡片">
                  <button
                    type="button"
                    className="card-scope-btn"
                    data-active={cardScope === "all" || undefined}
                    onClick={() => setCardScope("all")}
                  >
                    全部 ({cardItems.length})
                  </button>
                  <button
                    type="button"
                    className="card-scope-btn"
                    data-active={cardScope === "current" || undefined}
                    onClick={() => setCardScope("current")}
                  >
                    当前对话 ({currentThreadCardCount})
                  </button>
                </div>
              )}
              <span className="muted-text mono">{displayedCardItems.length}</span>
            </div>
            {displayedCardItems.length === 0 ? (
              <p className="muted-text">没有等待你回答的中台卡片</p>
            ) : (
              displayedCardItems.map(({ card, index, readable, isCurrentThread }) => {
                const key = card.id ?? -index;
                const choices = cardChoice[key] ?? null;
                const cacheKey = (card.id ?? -index) + ":" + card.text.slice(0, 64) + ":" + card.options.join("|").slice(0, 64);
                const explained = aiExplain[cacheKey];
                const explaining = Boolean(aiLoading[cacheKey]);
                const busy = card.id !== null && cardBusy === card.id;
                const summaryText = explained?.plainSummary || readable.plainSummary;
                const hintText = explained?.actionHint || readable.actionHint;
                const recommendedIdx = recommendedOptionIndex(card.options, explained);
                const rawDetail = explained ? card.text : readable.rawDetail;
                return (
                  <div
                    className="autoloop-card"
                    key={card.id ?? index}
                    data-current-thread={isCurrentThread || undefined}
                    data-focused={(focusedCard && card.id !== null && focusedCard.cardId === card.id) || undefined}
                    ref={node => {
                      if (card.id === null) return;
                      if (node) cardNodesRef.current.set(card.id, node);
                      else cardNodesRef.current.delete(card.id);
                    }}
                  >
                    <div className="autoloop-card-head">
                      <span className="autoloop-card-id mono">{card.id !== null ? "卡片 " + card.id : "未知卡片"}</span>
                      {threadId && (
                        <span className="badge" data-tone={isCurrentThread ? "current" : "other"}>
                          {isCurrentThread ? "当前对话" : "其他对话"}
                        </span>
                      )}
                      {readable.stageLabel && <span className="badge agent">{readable.stageLabel}</span>}
                      {readable.statusLabel && <span className="badge">{readable.statusLabel}</span>}
                      {explained && <span className="badge">Neon Medium 翻译</span>}
                    </div>
                    <div className="autoloop-card-source">
                      <span className="autoloop-card-source-label">来源</span>
                      {readable.sourceThreadId && onOpenThread ? (
                        <button
                          type="button"
                          className="autoloop-card-source-link"
                          onClick={() => onOpenThread(readable.sourceThreadId!)}
                          title={"跳转到线程：" + readable.sourceLabel}
                        >
                          {readable.sourceLabel}
                        </button>
                      ) : (
                        <span className="autoloop-card-source-text">{readable.sourceLabel}</span>
                      )}
                    </div>
                    <div className="autoloop-card-title">{readable.title}</div>
                    {explaining && (
                      <div className="autoloop-ai-status">
                        <Loader2 size={11} className="spin" />
                        <span>Neon 正在转成人话并生成推荐...</span>
                      </div>
                    )}
                    {summaryText && <p className="autoloop-card-text">{summaryText}</p>}
                    {explained?.recommendedReason && (
                      <p className="decision-plain-reason">推荐理由：{explained.recommendedReason}</p>
                    )}
                    {hintText && hintText !== explained?.recommendedReason && (
                      <p className="autoloop-card-hint">{hintText}</p>
                    )}
                    <div className="autoloop-card-tools">
                      {rawDetail && (
                        <details className="autoloop-raw">
                          <summary>查看原始中台信息</summary>
                          <pre className="autoloop-raw-body mono">{rawDetail}</pre>
                        </details>
                      )}
                      {card.id !== null && card.text.trim() && (
                        <button
                          type="button"
                          className="autoloop-explain-btn"
                          disabled={explaining || busy}
                          onClick={() =>
                            void requestExplain(
                              card.id!,
                              cacheKey,
                              readable.title,
                              card.text,
                              card.options,
                              readable.stageLabel,
                              card.kind,
                              Boolean(explained),
                            )
                          }
                        >
                          {explaining ? "解读中..." : explained ? "重新解读" : "转成大白话"}
                        </button>
                      )}
                    </div>
                    {card.options.length > 0 && (
                      <div className="decision-options">
                        {card.options.map((option, optionIndex) => {
                          const isRec = recommendedIdx === optionIndex;
                          const plainOption = explained?.plainOptions?.[optionIndex];
                          return (
                            <button
                              type="button"
                              key={optionIndex}
                              className="decision-option"
                              data-active={choices === optionIndex || undefined}
                              data-recommended={isRec || undefined}
                              onClick={() =>
                                setCardChoice(previous => {
                                  const next = { ...previous };
                                  if (next[key] === optionIndex) delete next[key];
                                  else next[key] = optionIndex;
                                  return next;
                                })
                              }
                              disabled={card.id === null || busy}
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
                    <div className="autoloop-answer">
                      <input
                        className="input"
                        value={cardText[key] ?? ""}
                        onChange={event =>
                          setCardText(previous => ({ ...previous, [key]: event.target.value }))
                        }
                        onKeyDown={event => {
                          if (event.key === "Enter" && card.id !== null && !busy) void answerCard(card.id);
                        }}
                        placeholder={card.id === null ? "这张卡片缺少 id，无法答复" : "补充文本答复"}
                        disabled={card.id === null || busy}
                      />
                      <button
                        type="button"
                        className="btn primary small"
                        onClick={() => card.id !== null && void answerCard(card.id)}
                        disabled={card.id === null || busy || (choices === null && !(cardText[key] ?? "").trim())}
                      >
                        {busy ? <Loader2 size={12} className="spin" /> : null}
                        {busy ? "提交中..." : "提交答复"}
                      </button>
                    </div>
                  </div>
                );
              })
            )}
          </section>
        );

        return (
          <div className="inspector-body">
            <div className="autoloop-head">
              <span className="status-chip" data-tone={autoloop?.connected ? "ready" : "error"}>
                <span className="status-dot small" data-tone={autoloop?.connected ? "ready" : "error"} />
                {autoloop?.connected ? "中台已连接" : "中台未连接"}
              </span>
              <span className="muted-text mono">
                {autoloop?.state ? "seq " + autoloop.state.seq : "无状态"}
              </span>
              <span className="toolbar-spacer" />
              <button
                type="button"
                className="icon-btn"
                onClick={onRefreshAutoloop}
                title="刷新中台状态"
                aria-label="刷新中台状态"
                disabled={autoloopLoading}
              >
                <RefreshCw size={13} className={autoloopLoading ? "spin" : undefined} />
              </button>
            </div>

            {autoloop && !autoloop.connected && autoloop.error && (
              <div className="banner rose compact">
                <CircleAlert size={13} />
                <span>{autoloop.error}</span>
              </div>
            )}

            {visibleCards.length > 0 && pendingCardsSection}

            <section className="proof-section">
              <div className="proof-head">
                <span className="proof-title">在线模型</span>
                <span className="muted-text mono">
                  {onlineCount} / {agents.length}
                </span>
              </div>
              {agents.length === 0 ? (
                <p className="muted-text">暂无已配置的 Agent</p>
              ) : (
                <div className="agent-grid">
                  {agents.map(agent => (
                    <div className="agent-tile" key={agent.key} data-online={agent.online || undefined}>
                      <span className="status-dot small" data-tone={agent.online ? "ready" : "muted"} />
                      <span className="agent-tile-name">{agent.name}</span>
                      <span className="agent-tile-state">{agent.online ? "在线" : "离线"}</span>
                    </div>
                  ))}
                </div>
              )}
            </section>

            {channels.length > 0 && (
              <section className="proof-section">
                <div className="proof-head">
                  <span className="proof-title">通知通道</span>
                  <span className="muted-text mono">
                    {onlineChannelCount} / {channels.length}
                  </span>
                </div>
                <div className="agent-grid">
                  {channels.map(channel => (
                    <div
                      className="agent-tile"
                      key={channel.key}
                      data-online={channel.online || undefined}
                      title={channel.lastError ?? undefined}
                    >
                      <span
                        className="status-dot small"
                        data-tone={channel.lastError ? "error" : channel.online ? "ready" : "muted"}
                      />
                      <span className="agent-tile-name">{channel.name}</span>
                      <span className="agent-tile-state">
                        {channel.lastError ? "投递异常" : channel.online ? "在线" : "离线"}
                      </span>
                    </div>
                  ))}
                </div>
              </section>
            )}

            <UsageDashboard usage={usage} loading={usageLoading} onOpenThread={onOpenThread} />

            {visibleCards.length === 0 && pendingCardsSection}

            {!autoloop && !autoloopLoading && (
              <EmptyState icon={<CircleDashed size={18} />} title="尚未读取中台状态" hint="点右上角刷新，或检查本地 agent-autoloop 配置" />
            )}
          </div>
        );
      })()}
    </aside>
  );
}
