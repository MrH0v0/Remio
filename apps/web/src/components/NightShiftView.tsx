import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  BadgeCheck,
  CircleAlert,
  Clock,
  ExternalLink,
  FileText,
  GitBranch,
  GitMerge,
  Languages,
  Loader2,
  Moon,
  PanelLeft,
  PanelRight,
  Pause,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  SkipForward,
  Trash2,
  X,
} from "lucide-react";
import type {
  MergeResult,
  ModelPreference,
  NightShiftItem,
  NightShiftItemExplanation,
  NightShiftItemRewriteProposal,
  NightShiftItemStatus,
  NightShiftRecord,
  PostMergeNotice,
  ThreadStatus,
  UpdateNightShiftInput,
} from "../types";
import { api } from "../api";
import { countSerialFallbackItems, formatTouchedAreasInput, parseTouchedAreasInput } from "../nightshift-areas";
import { NightShiftItemTranslator } from "./NightShiftItemTranslator";
import { useConfirm } from "./ConfirmDialog";
import {
  MODEL_OPTIONS,
  canDiscardNightShift,
  canEditNightShiftItems,
  canMergeNightShift,
  formatClock,
  formatShortDate,
  isActiveStatus,
  modelLabel,
  nightShiftItemMeta,
  nightShiftItemModelLabel,
  nightShiftProgress,
  nightShiftStatusMeta,
  relativeTime,
  reviewAgentLabel,
  statusMeta,
} from "../shared";

export interface NightShiftViewProps {
  shift: NightShiftRecord;
  inspectorOpen: boolean;
  onUpdated: (shift: NightShiftRecord) => void;
  onRename: (id: string, title: string) => void | Promise<void>;
  onDelete: (id: string) => void | Promise<void>;
  onOpenThread: (threadId: string) => void;
  onError: (message: string) => void;
  onToggleInspector: () => void;
  onOpenSidebar: () => void;
}

type ItemPatch = NonNullable<UpdateNightShiftInput["items"]>[number];

interface ItemDraft {
  title: string;
  prompt: string;
  touchedAreas: string;
  modelPreference: ModelPreference;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function toPatch(item: NightShiftItem): ItemPatch {
  return {
    id: item.id,
    dependsOn: item.dependsOn,
    touchedAreas: item.touchedAreas,
    title: item.title,
    prompt: item.prompt,
    modelPreference: item.modelPreference,
    status: item.status,
  };
}

function formatDateTime(iso: string | null): string {
  if (!iso) return "";
  return formatShortDate(iso) + " " + formatClock(iso);
}

/* ---------- Zero-dependency Markdown renderer ---------- */

function renderInline(text: string, keyBase: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const pattern = /(`[^`]+`|\*\*[^*]+\*\*)/g;
  let last = 0;
  let match: RegExpExecArray | null;
  let index = 0;
  while ((match = pattern.exec(text))) {
    if (match.index > last) nodes.push(text.slice(last, match.index));
    const token = match[0];
    const key = keyBase + "-" + index++;
    if (token.startsWith("`")) nodes.push(<code key={key} className="mono">{token.slice(1, -1)}</code>);
    else nodes.push(<strong key={key}>{token.slice(2, -2)}</strong>);
    last = match.index + token.length;
  }
  if (last < text.length) nodes.push(text.slice(last));
  return nodes;
}

function MarkdownBlock({ source }: { source: string }) {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const blocks: ReactNode[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const key = "b" + i;
    if (/^```/.test(line)) {
      const body: string[] = [];
      i++;
      while (i < lines.length && !/^```/.test(lines[i])) body.push(lines[i++]);
      i++;
      blocks.push(
        <pre key={key} className="md-code mono">
          {body.join("\n")}
        </pre>,
      );
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      const level = Math.min(heading[1].length, 4);
      blocks.push(
        <div key={key} className={"md-h md-h" + level}>
          {renderInline(heading[2], key)}
        </div>,
      );
      i++;
      continue;
    }
    if (/^\s*([-*_])\s*\1\s*\1[\s\-*_]*$/.test(line)) {
      blocks.push(<hr key={key} className="md-hr" />);
      i++;
      continue;
    }
    if (/^\s*[-*+]\s+/.test(line) || /^\s*\d+[.)]\s+/.test(line)) {
      const ordered = /^\s*\d+[.)]\s+/.test(line);
      const top = ordered ? /^\s?\d+[.)]\s+/ : /^\s?[-*+]\s+/;
      const nested = /^\s{2,}(?:[-*+]|\d+[.)])\s+/;
      const items: { text: string; subs: string[] }[] = [
        { text: line.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, ""), subs: [] },
      ];
      i++;
      while (i < lines.length) {
        const current = lines[i];
        if (top.test(current)) {
          items.push({ text: current.replace(top, ""), subs: [] });
          i++;
        } else if (nested.test(current)) {
          items[items.length - 1].subs.push(current.replace(nested, ""));
          i++;
        } else if (!current.trim()) {
          // Blank lines between items keep the list (and its numbering) continuous.
          let next = i + 1;
          while (next < lines.length && !lines[next].trim()) next++;
          if (next < lines.length && (top.test(lines[next]) || nested.test(lines[next]))) i = next;
          else break;
        } else {
          break;
        }
      }
      const children = items.map((item, n) => (
        <li key={key + "-" + n}>
          {renderInline(item.text, key + "-" + n)}
          {item.subs.length > 0 && (
            <ul className="md-list">
              {item.subs.map((sub, m) => (
                <li key={key + "-" + n + "-" + m}>{renderInline(sub, key + "-" + n + "-" + m)}</li>
              ))}
            </ul>
          )}
        </li>
      ));
      blocks.push(
        ordered ? (
          <ol key={key} className="md-list">
            {children}
          </ol>
        ) : (
          <ul key={key} className="md-list">
            {children}
          </ul>
        ),
      );
      continue;
    }
    if (/^>\s?/.test(line)) {
      const quote: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) quote.push(lines[i++].replace(/^>\s?/, ""));
      blocks.push(
        <blockquote key={key} className="md-quote">
          {renderInline(quote.join(" "), key)}
        </blockquote>,
      );
      continue;
    }
    if (!line.trim()) {
      i++;
      continue;
    }
    const paragraph: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^(#{1,6}\s|```|>\s?|\s*[-*+]\s+|\s*\d+[.)]\s+)/.test(lines[i])
    ) {
      paragraph.push(lines[i++]);
    }
    if (paragraph.length === 0) {
      paragraph.push(line);
      i++;
    }
    blocks.push(
      <p key={key} className="md-p">
        {renderInline(paragraph.join("\n"), key)}
      </p>,
    );
  }
  return <div className="md">{blocks}</div>;
}

/* ---------- Item editor ---------- */

function ItemEditor({
  initial,
  defaultModel,
  busy,
  submitLabel,
  onSubmit,
  onCancel,
}: {
  initial: ItemDraft;
  defaultModel: ModelPreference;
  busy: boolean;
  submitLabel: string;
  onSubmit: (draft: ItemDraft) => void;
  onCancel: () => void;
}) {
  const [draft, setDraft] = useState(initial);
  return (
    <div className="ns-item-editor">
      <div className="ns-draft-line">
        <input
          className="input"
          value={draft.title}
          onChange={event => setDraft({ ...draft, title: event.target.value })}
          placeholder="标题（可选，默认取提示词首行）"
          maxLength={80}
          aria-label="子任务标题"
        />
        <select
          className="select"
          value={draft.modelPreference}
          onChange={event => setDraft({ ...draft, modelPreference: event.target.value as ModelPreference })}
          aria-label="子任务模型"
        >
          {MODEL_OPTIONS.map(option => (
            <option key={option.value} value={option.value}>
              {option.value === "auto" ? nightShiftItemModelLabel("auto", defaultModel) : option.label}
            </option>
          ))}
        </select>
      </div>
      <textarea
        className="textarea compact"
        value={draft.prompt}
        onChange={event => setDraft({ ...draft, prompt: event.target.value })}
        placeholder="这一步要交付什么，验收标准是什么"
        rows={3}
        aria-label="子任务提示词"
        autoFocus
      />
      <textarea
        className="textarea compact mono"
        value={draft.touchedAreas}
        onChange={event => setDraft({ ...draft, touchedAreas: event.target.value })}
        placeholder="独占文件域（可选，逗号或换行分隔相对路径，如 apps/a.ts, tests/a.test.ts；留空则保守 1 路串行）"
        rows={2}
        aria-label="子任务独占文件域"
      />
      <div className="ns-item-editor-actions">
        <button type="button" className="btn ghost small" onClick={onCancel} disabled={busy}>
          取消
        </button>
        <button
          type="button"
          className="btn primary small"
          onClick={() => onSubmit(draft)}
          disabled={busy || !draft.prompt.trim()}
        >
          {busy && <Loader2 size={12} className="spin" />}
          {submitLabel}
        </button>
      </div>
    </div>
  );
}

/* ---------- Main view ---------- */

export function NightShiftView({
  shift,
  inspectorOpen,
  onUpdated,
  onRename,
  onDelete,
  onOpenThread,
  onError,
  onToggleInspector,
  onOpenSidebar,
}: NightShiftViewProps) {
  const confirm = useConfirm();
  const meta = nightShiftStatusMeta(shift.status);
  const progress = nightShiftProgress(shift);
  const editable = canEditNightShiftItems(shift.status);
  const mergeable = canMergeNightShift(shift);
  const discardable = canDiscardNightShift(shift.status);
  const closed = shift.status === "merged" || shift.status === "discarded";
  const running = shift.status === "running" || shift.status === "planning";
  const hasPending = shift.items.some(item => item.status === "pending");

  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState(shift.title);
  const titleInputRef = useRef<HTMLInputElement>(null);
  const titleSettledRef = useRef(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [editingItemId, setEditingItemId] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [commitMessage, setCommitMessage] = useState("");
  const [mergeResult, setMergeResult] = useState<MergeResult | null>(null);
  const [postMergeNotice, setPostMergeNotice] = useState<PostMergeNotice | null>(shift.postMergeNotice ?? null);
  const [report, setReport] = useState<{ text: string; path: string | null } | null>(null);
  const [reportLoading, setReportLoading] = useState(false);
  const [reportError, setReportError] = useState<string | null>(null);
  const reportRequest = useRef(0);
  const [translations, setTranslations] = useState<Record<string, NightShiftItemExplanation>>({});
  const [translatingIds, setTranslatingIds] = useState<Record<string, boolean>>({});
  const [translateErrors, setTranslateErrors] = useState<Record<string, string>>({});
  const [batchTranslating, setBatchTranslating] = useState(false);
  const [childStatuses, setChildStatuses] = useState<Record<string, ThreadStatus>>({});
  const itemsSignature = shift.items.map(item => item.id + ":" + item.title + ":" + item.prompt.length).join("|");

  useEffect(() => {
    const ids = shift.items.flatMap(item => item.status === "failed" && item.threadId ? [item.threadId] : []);
    if (!ids.length) return;
    let cancelled = false;
    void Promise.allSettled(ids.map(id => api.thread(id))).then(results => {
      if (cancelled) return;
      setChildStatuses(previous => {
        const next: Record<string, ThreadStatus> = {};
        results.forEach((result, index) => {
          const id = ids[index];
          const status = result.status === "fulfilled" ? result.value.thread.status : previous[id];
          if (status) next[id] = status;
        });
        return next;
      });
    });
    return () => { cancelled = true; };
  }, [shift]);

  useEffect(() => {
    if (!editingTitle) setTitleDraft(shift.title);
  }, [shift.title, editingTitle]);

  useEffect(() => {
    if (shift.postMergeNotice) setPostMergeNotice(shift.postMergeNotice);
  }, [shift.postMergeNotice]);

  useEffect(() => {
    if (editingTitle) {
      titleSettledRef.current = false;
      titleInputRef.current?.focus();
      titleInputRef.current?.select();
    }
  }, [editingTitle]);

  useEffect(() => {
    if (!editable) {
      setEditingItemId(null);
      setAdding(false);
    }
  }, [editable]);

  const loadReport = useCallback(async () => {
    const request = ++reportRequest.current;
    setReportLoading(true);
    setReportError(null);
    try {
      const result = await api.nightShiftReport(shift.id);
      if (request !== reportRequest.current) return;
      setReport({ text: result.report, path: result.reportPath });
    } catch (error) {
      if (request !== reportRequest.current) return;
      setReportError(errorMessage(error));
    } finally {
      if (request === reportRequest.current) setReportLoading(false);
    }
  }, [shift.id]);

  useEffect(() => {
    if (shift.reportPath || shift.morningSummary) void loadReport();
    return () => {
      reportRequest.current += 1;
      setReportLoading(false);
    };
  }, [shift.reportPath, shift.morningSummary, shift.status, loadReport]);

  useEffect(() => {
    let cancelled = false;
    void api
      .nightShiftTranslations(shift.id)
      .then(result => {
        if (!cancelled) setTranslations(result.translations);
      })
      .catch(() => {
        /* Cached translations are optional on load. */
      });
    return () => {
      cancelled = true;
    };
  }, [shift.id, itemsSignature]);

  const explainItem = useCallback(
    async (item: NightShiftItem, force = false) => {
      setTranslatingIds(previous => ({ ...previous, [item.id]: true }));
      setTranslateErrors(previous => {
        const next = { ...previous };
        delete next[item.id];
        return next;
      });
      try {
        const result = await api.explainNightShiftItem(shift.id, item.id, force);
        setTranslations(previous => ({ ...previous, [item.id]: result.explanation }));
      } catch (error) {
        const message = errorMessage(error);
        setTranslateErrors(previous => ({ ...previous, [item.id]: message }));
      } finally {
        setTranslatingIds(previous => ({ ...previous, [item.id]: false }));
      }
    },
    [shift.id],
  );

  const explainAllUncached = async () => {
    if (batchTranslating) return;
    const targets = shift.items.filter(item => !translations[item.id]);
    if (targets.length === 0) return;
    setBatchTranslating(true);
    try {
      for (const item of targets) {
        await explainItem(item, false);
      }
    } finally {
      setBatchTranslating(false);
    }
  };

  const rewriteItem = useCallback(
    async (item: NightShiftItem, request: string): Promise<NightShiftItemRewriteProposal> => {
      const result = await api.rewriteNightShiftItem(shift.id, item.id, request);
      return result.proposal;
    },
    [shift.id],
  );

  const commitTitle = () => {
    if (titleSettledRef.current) return;
    titleSettledRef.current = true;
    const trimmed = titleDraft.trim();
    setEditingTitle(false);
    if (trimmed && trimmed !== shift.title) void onRename(shift.id, trimmed);
  };

  const cancelTitleEdit = () => {
    titleSettledRef.current = true;
    setTitleDraft(shift.title);
    setEditingTitle(false);
  };

  const run = async (key: string, action: () => Promise<NightShiftRecord>) => {
    if (busy) return;
    setBusy(key);
    try {
      onUpdated(await action());
      return true;
    } catch (error) {
      onError(errorMessage(error));
      return false;
    } finally {
      setBusy(null);
    }
  };

  const start = () => run("start", async () => (await api.startNightShift(shift.id)).nightShift);
  const pause = () => run("pause", async () => (await api.pauseNightShift(shift.id)).nightShift);

  const discard = async () => {
    const ok = await confirm({
      title: "丢弃过夜集成分支？",
      message: "队列中所有已提交但未合并的改动都会丢失，无法恢复。",
      confirmLabel: "丢弃分支",
    });
    if (!ok) return;
    void run("discard", async () => (await api.discardNightShift(shift.id)).nightShift);
  };

  const merge = async () => {
    if (busy) return;
    setBusy("merge");
    try {
      const result = await api.mergeNightShift(shift.id, commitMessage.trim() || undefined);
      setMergeResult(result.merge);
      setPostMergeNotice(result.postMergeNotice ?? result.nightShift.postMergeNotice ?? null);
      onUpdated(result.nightShift);
      if (result.merge.merged) setCommitMessage("");
    } catch (error) {
      onError(errorMessage(error));
    } finally {
      setBusy(null);
    }
  };

  const remove = async () => {
    if (busy) return;
    setBusy("delete");
    try {
      await onDelete(shift.id);
    } finally {
      setBusy(null);
    }
  };

  const saveItems = (key: string, items: ItemPatch[]) =>
    run(key, async () => (await api.updateNightShift(shift.id, { items })).nightShift);

  const setItemStatus = (item: NightShiftItem, status: NightShiftItemStatus) =>
    void saveItems(
      "item-" + item.id,
      shift.items.map(entry => (entry.id === item.id ? { ...toPatch(entry), status } : toPatch(entry))),
    );

  const retryItemNow = (item: NightShiftItem) =>
    void run(
      "retry-" + item.id,
      async () =>
        (
          await api.retryNightShiftItem(shift.id, item.id, {
            reuseThread: true,
            targetStage: item.retryTargetStage,
          })
        ).nightShift,
    );

  const reconcileItemNow = (item: NightShiftItem) =>
    void run(
      "reconcile-" + item.id,
      async () => (await api.reconcileNightShiftItem(shift.id, item.id)).nightShift,
    );

  const removeItem = async (item: NightShiftItem) => {
    const ok = await confirm({
      title: "从队列中移除「" + item.title + "」？",
      message: "这条子任务尚未执行，移除后需要重新添加。",
      confirmLabel: "移除",
    });
    if (!ok) return;
    void saveItems("item-" + item.id, shift.items.filter(entry => entry.id !== item.id).map(toPatch));
  };

  const saveEdit = async (item: NightShiftItem, draft: ItemDraft) => {
    const ok = await saveItems(
      "item-" + item.id,
      shift.items.map(entry =>
        entry.id === item.id
          ? {
              ...toPatch(entry),
              title: draft.title.trim(),
              prompt: draft.prompt.trim(),
              touchedAreas: parseTouchedAreasInput(draft.touchedAreas),
              modelPreference: draft.modelPreference,
            }
          : toPatch(entry),
      ),
    );
    if (ok) {
      setEditingItemId(null);
      setTranslations(previous => {
        const next = { ...previous };
        delete next[item.id];
        return next;
      });
    }
    return Boolean(ok);
  };

  const applyRewrite = async (item: NightShiftItem, proposal: NightShiftItemRewriteProposal) => {
    return saveEdit(item, {
      title: proposal.title,
      prompt: proposal.prompt,
      touchedAreas: formatTouchedAreasInput(item.touchedAreas),
      modelPreference: item.modelPreference,
    });
  };

  const addItem = async (draft: ItemDraft) => {
    const touchedAreas = parseTouchedAreasInput(draft.touchedAreas);
    const ok = await saveItems("add", [
      ...shift.items.map(toPatch),
      {
        title: draft.title.trim() || undefined,
        prompt: draft.prompt.trim(),
        touchedAreas: touchedAreas.length > 0 ? touchedAreas : undefined,
        modelPreference: draft.modelPreference,
        status: "pending",
      },
    ]);
    if (ok) setAdding(false);
  };

  const counts: Record<NightShiftItemStatus, number> = {
    pending: 0,
    running: 0,
    completed: 0,
    merge_conflict: 0,
    failed: 0,
    skipped: 0,
  };
  for (const item of shift.items) counts[item.status] += 1;
  const segment = (count: number) => (progress.total > 0 ? (count / progress.total) * 100 + "%" : "0%");

  return (
    <div className="thread-view ns-view">
      <header className="thread-header">
        <div className="thread-header-top">
          <button type="button" className="icon-btn only-narrow" onClick={onOpenSidebar} aria-label="打开侧栏">
            <PanelLeft size={16} />
          </button>
          <div className="thread-heading">
            <div className="thread-heading-line">
              <Moon size={15} className="ns-title-icon" />
              {editingTitle ? (
                <input
                  ref={titleInputRef}
                  type="text"
                  className="thread-title-input"
                  value={titleDraft}
                  maxLength={120}
                  aria-label="编辑过夜批次名称"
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
                  <h1 className="thread-title" onDoubleClick={() => setEditingTitle(true)} title="双击重命名过夜批次">
                    {shift.title}
                  </h1>
                  <button
                    type="button"
                    className="icon-btn title-edit-btn"
                    onClick={() => setEditingTitle(true)}
                    title="重命名过夜批次"
                    aria-label="重命名过夜批次"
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
              <span className="badge mono" title={shift.integrationWorkdir}>
                <GitBranch size={11} />
                {shift.baseBranch + " -> " + shift.integrationBranch}
              </span>
              <span className="badge">默认执行 {modelLabel(shift.modelPreference)}</span>
              <span className="badge">红队 {reviewAgentLabel(shift.reviewAgent)}</span>
              <span className="badge">并发上限 {shift.maxConcurrency ?? 2} 路</span>
              <span className="badge mono">
                <Clock size={11} />
                上限 {shift.maxHours} 小时
                {shift.deadlineAt && "，截止 " + formatDateTime(shift.deadlineAt)}
              </span>
              <span className="badge mono">
                熔断 {shift.consecutiveFailures} / {shift.maxConsecutiveFailures}
              </span>
            </div>
          </div>
          <div className="thread-actions">
            {running ? (
              <button type="button" className="btn ghost" onClick={() => void pause()} disabled={busy !== null}>
                {busy === "pause" ? <Loader2 size={12} className="spin" /> : <Pause size={12} />}
                暂停过夜
              </button>
            ) : (
              !closed && (
                <button
                  type="button"
                  className="btn primary"
                  onClick={() => void start()}
                  disabled={busy !== null || (shift.items.length > 0 && !hasPending)}
                  title={shift.items.length > 0 && !hasPending ? "队列中没有待执行的子任务" : undefined}
                >
                  {busy === "start" ? <Loader2 size={12} className="spin" /> : <Play size={12} />}
                  {shift.status === "awaiting_approval" ? "开始过夜" : "继续过夜"}
                </button>
              )
            )}
            <button
              type="button"
              className="btn ghost danger-ghost"
              onClick={() => void remove()}
              disabled={busy !== null}
              title="删除这条过夜记录"
            >
              {busy === "delete" ? <Loader2 size={12} className="spin" /> : <Trash2 size={12} />}
              删除记录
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
        <div className="ns-progress">
          <div className="ns-progress-bar" role="progressbar" aria-valuemin={0} aria-valuemax={progress.total} aria-valuenow={progress.done}>
            <span className="ns-seg" data-tone="ready" style={{ width: segment(counts.completed) }} />
            <span className="ns-seg" data-tone="active" style={{ width: segment(counts.running) }} />
            <span className="ns-seg" data-tone="waiting" style={{ width: segment(counts.merge_conflict) }} />
            <span className="ns-seg" data-tone="error" style={{ width: segment(counts.failed) }} />
            <span className="ns-seg" data-tone="muted" style={{ width: segment(counts.skipped) }} />
          </div>
          <span className="ns-progress-text mono">
            {progress.total > 0 && (
              <strong className="ns-progress-pct">{Math.round((progress.done / progress.total) * 100)}%</strong>
            )}
            {progress.done}/{progress.total} 完成
            {counts.merge_conflict > 0 && "，" + counts.merge_conflict + " 待合并冲突"}
            {counts.failed > 0 && "，" + counts.failed + " 失败"}
            {counts.skipped > 0 && "，" + counts.skipped + " 跳过"}
          </span>
        </div>
      </header>

      <div className="thread-body">
        <section className="prompt-block">
          <span className="prompt-label">过夜总目标</span>
          <p className="prompt-text">{shift.goal}</p>
          <div className="prompt-meta">
            <span className="badge">{shift.autoStart ? "拆完立刻开跑" : "先审队列再开跑"}</span>
            <span className="badge">最多 {shift.maxItems} 项</span>
            {shift.startedAt && <span className="badge mono">开跑于 {formatDateTime(shift.startedAt)}</span>}
            {shift.finishedAt && <span className="badge mono">结束于 {formatDateTime(shift.finishedAt)}</span>}
          </div>
        </section>

        {shift.status === "awaiting_approval" && (
          <div className="banner neutral" role="status">
            <CircleAlert size={14} />
            <span>队列已就绪，等你审阅。可以增删改子任务，确认后点「开始过夜」。</span>
          </div>
        )}
        {shift.pauseReason && (
          <div className="banner amber" role="status">
            <Pause size={14} />
            <span>
              {shift.status === "paused" ? "已暂停：" : "停止原因："}
              {shift.pauseReason}
              {shift.consecutiveFailures > 0 &&
                "（连续失败 " + shift.consecutiveFailures + " / " + shift.maxConsecutiveFailures + "）"}
            </span>
          </div>
        )}
        {shift.error && (
          <div className="banner rose" role="alert">
            <CircleAlert size={14} />
            <span>{shift.error}</span>
          </div>
        )}

        <section className="card">
          <header className="card-head">
            <span className="card-title">
              <Moon size={14} />
              子任务队列
            </span>
            <span className="muted-text mono">{shift.items.length} 项</span>
            <span className="toolbar-spacer" />
            {shift.items.length > 0 && shift.items.some(item => !translations[item.id]) && (
              <button
                type="button"
                className="btn ghost small"
                onClick={() => void explainAllUncached()}
                disabled={batchTranslating}
                title="由 Neon Medium 批量翻译所有尚未缓存的子任务，之后悬停即可零延迟看大白话"
              >
                {batchTranslating ? <Loader2 size={12} className="spin" /> : <Languages size={12} />}
                {batchTranslating ? "翻译中..." : "全队列转大白话"}
              </button>
            )}
            {editable && !adding && (
              <button
                type="button"
                className="btn ghost small"
                onClick={() => {
                  setEditingItemId(null);
                  setAdding(true);
                }}
              >
                <Plus size={12} />
                新增子任务
              </button>
            )}
          </header>

          {!closed && (() => {
            const missingAreas = countSerialFallbackItems(shift.items, shift.maxConcurrency);
            return missingAreas > 0 ? (
              <div className="banner amber compact" role="status">
                <CircleAlert size={13} />
                <span>
                  当前设为 {shift.maxConcurrency ?? 2} 路并发，但有 {missingAreas} 条未完成子任务缺少文件域，调度器会自动退化为 1 路串行。点击「编辑」补齐互不重叠的相对路径即可并发。
                </span>
              </div>
            ) : null;
          })()}

          {shift.items.length === 0 && !adding ? (
            <p className="muted-text">
              {shift.status === "planning" ? "Neon 正在把总目标拆成子任务队列" : "队列为空"}
            </p>
          ) : (
            <ol className="ns-items">
              {shift.items.map((item, index) => {
                const childStatus = item.status === "failed" && item.threadId ? childStatuses[item.threadId] : undefined;
                const processing = childStatus !== undefined && isActiveStatus(childStatus);
                const waitingForAnswer = childStatus === "blocked_on_human";
                const ready = childStatus === "ready_to_merge";
                const childLabel = processing ? "子线程处理中" : waitingForAnswer ? "待子线程答复" : ready ? "子线程已就绪" : undefined;
                const itemMeta = childLabel && childStatus ? statusMeta(childStatus) : nightShiftItemMeta(item.status);
                const itemBusy = busy === "item-" + item.id;
                const retryBusy = busy === "retry-" + item.id;
                const reconcileBusy = busy === "reconcile-" + item.id;
                const current = item.status === "running" && running;
                return (
                  <li className="ns-item" key={item.id} data-status={childLabel ? childStatus : item.status} data-current={current || undefined}>
                    <span className="ns-index mono">{index + 1}</span>
                    <div className="ns-item-body">
                      {editingItemId === item.id ? (
                        <ItemEditor
                          initial={{
                            title: item.title,
                            prompt: item.prompt,
                            touchedAreas: formatTouchedAreasInput(item.touchedAreas),
                            modelPreference: item.modelPreference,
                          }}
                          defaultModel={shift.modelPreference}
                          busy={itemBusy}
                          submitLabel="保存"
                          onSubmit={draft => void saveEdit(item, draft)}
                          onCancel={() => setEditingItemId(null)}
                        />
                      ) : (
                        <>
                          <div className="ns-item-head">
                            <span className="ns-item-title">{item.title}</span>
                            <NightShiftItemTranslator
                              item={item}
                              canRewrite={editable && (item.status === "pending" || item.status === "failed")}
                              explanation={translations[item.id]}
                              explaining={Boolean(translatingIds[item.id])}
                              explainError={translateErrors[item.id]}
                              onExplain={force => explainItem(item, force)}
                              onRewrite={request => rewriteItem(item, request)}
                              onApplyRewrite={proposal => applyRewrite(item, proposal)}
                            />
                            <span className="status-chip" data-tone={itemMeta.tone}>
                              <span
                                className="status-dot small"
                                data-tone={itemMeta.tone}
                                data-spinning={itemMeta.spinning || undefined}
                              />
                              {childLabel ?? itemMeta.label}
                            </span>
                          </div>
                          <div className="ns-item-meta">
                            <span className="badge">{nightShiftItemModelLabel(item.modelPreference, shift.modelPreference)}</span>
                            {item.dependsOn?.map(dep => <span className="badge ns-area" key={"dep-" + dep}>依赖 {dep}</span>)}
                            {item.touchedAreas?.map(area => <span className="badge ns-area mono" key={"area-" + area}>文件域 {area}</span>)}
                            {item.commitHash && (
                              <code className="badge mono" title={item.commitHash}>
                                {item.commitHash.slice(0, 8)}
                              </code>
                            )}
                            {item.finishedAt && <span className="muted-text mono">{relativeTime(item.finishedAt)}</span>}
                          </div>
                          {item.prompt !== item.title && <p className="ns-item-prompt">{item.prompt}</p>}
                          {item.summary && <p className="ns-item-summary">{item.summary}</p>}
                          {item.status === "merge_conflict" && (
                            <p className="muted-text">
                              代码已通过验收与红队复审，分支与工作树已完整保留；点击下方「一键发起收口合并」即可把保留分支安全并入集成分支。
                            </p>
                          )}
                          {item.error && <p className={childLabel || item.status === "merge_conflict" ? "muted-text" : "ns-item-error"}>
                            {childLabel ? "上次队列执行：" : item.status === "merge_conflict" ? "冲突/拦截详情：" : ""}{item.error}
                          </p>}
                          <div className="ns-item-actions">
                            {item.threadId && (
                              <button
                                type="button"
                                className="btn ghost small"
                                onClick={() => onOpenThread(item.threadId!)}
                              >
                                <ExternalLink size={12} />
                                查看子线程
                              </button>
                            )}
                            {editable && item.status === "merge_conflict" && (
                              <>
                                <button
                                  type="button"
                                  className="btn primary small"
                                  onClick={() => reconcileItemNow(item)}
                                  disabled={busy !== null}
                                  title="基于最新集成分支创建收口合并任务，合并保留分支并复跑验收与复审"
                                >
                                  {reconcileBusy ? <Loader2 size={12} className="spin" /> : <GitMerge size={12} />}
                                  一键发起收口合并
                                </button>
                                <button
                                  type="button"
                                  className="btn ghost small"
                                  onClick={() => setItemStatus(item, "skipped")}
                                  disabled={busy !== null}
                                >
                                  <SkipForward size={12} />
                                  跳过
                                </button>
                              </>
                            )}
                            {editable && item.status === "failed" && (
                              <>
                                <button
                                  type="button"
                                  className="btn primary small"
                                  onClick={() => retryItemNow(item)}
                                  disabled={busy !== null || processing || waitingForAnswer}
                                  title={waitingForAnswer ? "请点击「查看子线程」完成人工答复" : processing ? "请点击「查看子线程」查看进度"
                                    : ready ? "将已验收的子线程合入集成分支，并继续执行下游子任务" : "复用原 worktree 从断点续跑，并解冻依赖它的已跳过子任务"}
                                >
                                  {retryBusy ? <Loader2 size={12} className="spin" /> : ready ? <GitMerge size={12} /> : <RotateCcw size={12} />}
                                  {ready ? "合入已就绪子线程并解冻下游" : "断点续跑并解冻下游"}
                                </button>
                                <button
                                  type="button"
                                  className="btn ghost small"
                                  onClick={() => setItemStatus(item, "pending")}
                                  disabled={busy !== null || Boolean(childLabel)}
                                  title="仅重置为待执行，方便继续编辑后再统一开跑"
                                >
                                  {itemBusy ? <Loader2 size={12} className="spin" /> : null}
                                  仅重置
                                </button>
                                <button
                                  type="button"
                                  className="btn ghost small"
                                  onClick={() => {
                                    setAdding(false);
                                    setEditingItemId(item.id);
                                  }}
                                  disabled={busy !== null}
                                >
                                  <Pencil size={12} />
                                  编辑
                                </button>
                                <button
                                  type="button"
                                  className="btn ghost small"
                                  onClick={() => setItemStatus(item, "skipped")}
                                  disabled={busy !== null}
                                >
                                  <SkipForward size={12} />
                                  跳过
                                </button>
                              </>
                            )}
                            {editable && item.status === "skipped" && (
                              <button type="button" className="btn ghost small" disabled={busy !== null}
                                onClick={() => setItemStatus(item, "pending")}>重置为待执行</button>
                            )}
                            {editable && item.status === "pending" && (
                              <>
                                <button
                                  type="button"
                                  className="btn ghost small"
                                  onClick={() => {
                                    setAdding(false);
                                    setEditingItemId(item.id);
                                  }}
                                  disabled={busy !== null}
                                >
                                  <Pencil size={12} />
                                  编辑
                                </button>
                                <button
                                  type="button"
                                  className="btn ghost small danger-ghost"
                                  onClick={() => void removeItem(item)}
                                  disabled={busy !== null}
                                >
                                  {itemBusy ? <Loader2 size={12} className="spin" /> : <X size={12} />}
                                  移除
                                </button>
                              </>
                            )}
                          </div>
                        </>
                      )}
                    </div>
                  </li>
                );
              })}
              {adding && (
                <li className="ns-item" data-status="pending">
                  <span className="ns-index mono">{shift.items.length + 1}</span>
                  <div className="ns-item-body">
                    <ItemEditor
                      initial={{ title: "", prompt: "", touchedAreas: "", modelPreference: "auto" }}
                      defaultModel={shift.modelPreference}
                      busy={busy === "add"}
                      submitLabel="加入队列"
                      onSubmit={draft => void addItem(draft)}
                      onCancel={() => setAdding(false)}
                    />
                  </div>
                </li>
              )}
            </ol>
          )}
        </section>

        {!closed && (
          <section className="card">
            <header className="card-head">
              <span className="card-title">
                <GitMerge size={14} />
                过夜分支收尾
              </span>
            </header>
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
            {mergeable ? (
              <div className="ns-merge">
                <input
                  className="input"
                  value={commitMessage}
                  onChange={event => setCommitMessage(event.target.value)}
                  placeholder={"合并提交信息（可选，默认 Night Shift: " + shift.title + "）"}
                  aria-label="合并提交信息"
                />
                <div className="merge-actions">
                  <button type="button" className="btn primary" onClick={() => void merge()} disabled={busy !== null}>
                    {busy === "merge" ? <Loader2 size={13} className="spin" /> : <GitMerge size={13} />}
                    一键合并过夜分支到主分支
                  </button>
                  <button
                    type="button"
                    className="btn ghost danger-ghost"
                    onClick={() => void discard()}
                    disabled={busy !== null}
                  >
                    {busy === "discard" ? <Loader2 size={13} className="spin" /> : <Trash2 size={13} />}
                    丢弃过夜分支
                  </button>
                </div>
              </div>
            ) : discardable ? (
              <div className="ns-merge">
                <p className="muted-text">
                  {shift.status === "awaiting_approval"
                    ? "队列尚未开跑，请先核对子任务后点击上方「开始过夜」；至少完成 1 项子任务后才可合并。"
                    : "当前尚无已完成的子任务可合并，可先重试失败项或直接丢弃过夜分支。"}
                </p>
                <div className="merge-actions">
                  <button
                    type="button"
                    className="btn ghost danger-ghost"
                    onClick={() => void discard()}
                    disabled={busy !== null}
                  >
                    {busy === "discard" ? <Loader2 size={13} className="spin" /> : <Trash2 size={13} />}
                    丢弃过夜分支
                  </button>
                </div>
              </div>
            ) : (
              <p className="muted-text">队列运行中，暂停或跑完后可以合并或丢弃过夜分支。</p>
            )}
          </section>
        )}
        {mergeResult?.merged && (
          <div className="banner emerald">
            <BadgeCheck size={14} />
            <span>
              {mergeResult.message}
              {mergeResult.commitHash && <code className="mono"> {mergeResult.commitHash.slice(0, 8)}</code>}
            </span>
          </div>
        )}

        {postMergeNotice && (
          <div className="banner emerald post-merge-card" role="status">
            <BadgeCheck size={14} />
            <div className="banner-body">
              <span>{postMergeNotice.message}</span>
              {postMergeNotice.webBuildError && (
                <span className="merge-notice-error">{postMergeNotice.webBuildError}</span>
              )}
              <div className="banner-actions">
                {postMergeNotice.webRebuilt && (
                  <button type="button" className="btn primary small" onClick={() => window.location.reload()}>
                    立即刷新页面
                  </button>
                )}
                {postMergeNotice.serverRestartRequired && (
                  <span className="muted-text">后端已合入，重启服务后生效。</span>
                )}
              </div>
            </div>
          </div>
        )}

        <section className="card ns-report">
          <header className="card-head">
            <span className="card-title">
              <FileText size={14} />
              早安战报
            </span>
            <span className="toolbar-spacer" />
            <button
              type="button"
              className="icon-btn"
              onClick={() => void loadReport()}
              disabled={reportLoading}
              title="刷新战报"
              aria-label="刷新战报"
            >
              <RefreshCw size={13} className={reportLoading ? "spin" : undefined} />
            </button>
          </header>
          {shift.morningSummary && <p className="ns-summary">{shift.morningSummary}</p>}
          {reportError && (
            <div className="banner rose compact">
              <CircleAlert size={13} />
              <span>{reportError}</span>
            </div>
          )}
          {report?.text ? (
            <>
              <div className="ns-report-body scroll-y">
                <MarkdownBlock source={report.text} />
              </div>
              {report.path && <p className="ns-report-path mono" title={report.path}>{report.path}</p>}
            </>
          ) : (
            !shift.morningSummary && (
              <p className="muted-text">队列跑完或熔断后生成战报，届时会出现在这里。</p>
            )
          )}
        </section>
      </div>
    </div>
  );
}
