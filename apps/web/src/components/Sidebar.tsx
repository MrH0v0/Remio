import { memo, useEffect, useMemo, useRef, useState } from "react";
import type { DragEvent } from "react";
import {
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  ExternalLink,
  GitBranch,
  GitMerge,
  GripVertical,
  HardDrive,
  History,
  Layers,
  ListChecks,
  Moon,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Search,
  Sun,
  Telescope,
  Trash2,
  Volume2,
  VolumeX,
  X,
} from "lucide-react";
import type { AutoloopStateResponse, CouncilRecord, HealthResponse, NightShiftRecord, ProjectRecord, ThreadRecord } from "../types";
import {
  MOD_KEY,
  agentLabel,
  isActiveStatus,
  modelLabel,
  needsActionAttention,
  needsHumanAttention,
  nightShiftNeedsAction,
  nightShiftProgress,
  nightShiftStatusMeta,
  projectInitial,
  projectSwatch,
  relativeTime,
  statusMeta,
  type SidebarFilter,
} from "../shared";
import { humanizeCard, readAgents, readCards, runsToday } from "../autoloop";
import { RemioLogo } from "./RemioLogo";

export interface SidebarProps {
  councils: CouncilRecord[];
  selectedCouncilId?: string;
  onNewCouncil: () => void;
  onSelectCouncil: (id: string) => void;
  onDeleteCouncil: (record: CouncilRecord) => void;
  projects: ProjectRecord[];
  threads: ThreadRecord[];
  nightShifts: NightShiftRecord[];
  selectedThreadId: string | null;
  selectedNightShiftId: string | null;
  health: HealthResponse | null;
  autoloop: AutoloopStateResponse | null;
  connection: "online" | "reconnecting";
  filter?: SidebarFilter;
  onChangeFilter?: (value: SidebarFilter) => void;
  attentionOnly?: boolean;
  theme: "dark" | "light";
  open: boolean;
  onSetAttention?: (value: boolean) => void;
  onRequestOpen: () => void;
  onSelectThread: (id: string) => void;
  onRenameThread: (id: string, title: string) => void | Promise<void>;
  onDeleteThread: (id: string) => void | Promise<void>;
  onPruneOrphanAttempts: (shiftId: string, ids: string[]) => Promise<void>;
  onNewTask: (path?: string) => void;
  onSelectNightShift: (id: string) => void;
  onRenameNightShift: (id: string, title: string) => void | Promise<void>;
  onDeleteNightShift: (id: string) => void | Promise<void>;
  onNewNightShift: () => void;
  onOpenAutoloop: () => void;
  onOpenAutoloopCard?: (cardId: number | null, sourceThreadId: string | null) => void;
  sessionBusy: boolean;
  onSyncExternalMerges: () => void | Promise<void>;
  onPruneFailed: () => void | Promise<void>;
  onPruneMergedHistory: () => void | Promise<void>;
  onToggleTheme: () => void;
  voiceEnabled?: boolean;
  voiceConfiguredCount?: number;
  voiceTotalCount?: number;
  onOpenVoiceSettings: () => void;
}

function NightShiftRow({
  shift,
  selected,
  onSelect,
  onRename,
  onDelete,
}: {
  shift: NightShiftRecord;
  selected: boolean;
  onSelect: () => void;
  onRename: (title: string) => void;
  onDelete: () => void;
}) {
  const meta = nightShiftStatusMeta(shift.status);
  const progress = nightShiftProgress(shift);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(shift.title);
  const inputRef = useRef<HTMLInputElement>(null);
  const settledRef = useRef(false);

  useEffect(() => {
    if (!editing) setDraft(shift.title);
  }, [shift.title, editing]);

  useEffect(() => {
    if (editing) {
      settledRef.current = false;
      inputRef.current?.focus();
      inputRef.current?.select();
    }
  }, [editing]);

  const startEdit = () => {
    setDraft(shift.title);
    setEditing(true);
  };

  const commit = () => {
    if (settledRef.current) return;
    settledRef.current = true;
    const trimmed = draft.trim();
    setEditing(false);
    if (trimmed && trimmed !== shift.title) onRename(trimmed);
  };

  const cancel = () => {
    settledRef.current = true;
    setDraft(shift.title);
    setEditing(false);
  };

  return (
    <div className="thread-item" data-selected={selected || undefined} data-editing={editing || undefined}>
      {editing ? (
        <div className="thread-row ns-row is-editing" data-selected={selected || undefined}>
          <span className="status-dot" data-tone={meta.tone} data-spinning={meta.spinning || undefined} />
          <span className="thread-row-body">
            <input
              ref={inputRef}
              type="text"
              className="thread-rename-input"
              value={draft}
              maxLength={120}
              aria-label="编辑过夜批次名称"
              onChange={event => setDraft(event.target.value)}
              onBlur={commit}
              onKeyDown={event => {
                if (event.nativeEvent.isComposing) return;
                if (event.key === "Enter") {
                  event.preventDefault();
                  commit();
                } else if (event.key === "Escape") {
                  event.preventDefault();
                  cancel();
                }
              }}
            />
          </span>
        </div>
      ) : (
        <>
          <button
            type="button"
            className="thread-row ns-row"
            data-selected={selected || undefined}
            onClick={onSelect}
            onDoubleClick={event => {
              event.stopPropagation();
              startEdit();
            }}
            title={shift.title + "\n" + meta.label + "（双击可重命名）"}
          >
            <span className="status-dot" data-tone={meta.tone} data-spinning={meta.spinning || undefined} />
            <span className="thread-row-body">
              <span className="thread-row-title">{shift.title}</span>
              <span className="thread-row-meta">
                <span className="ns-progress-chip" data-tone={meta.tone}>
                  {progress.done}/{progress.total}
                </span>
                <span className="ns-row-status">{meta.label}</span>
                <span className="thread-row-time">{relativeTime(shift.updatedAt)}</span>
              </span>
            </span>
          </button>
          <span className="thread-row-actions">
            <button
              type="button"
              className="thread-action-btn"
              title="重命名过夜批次"
              aria-label={"重命名过夜批次 " + shift.title}
              onClick={event => {
                event.stopPropagation();
                startEdit();
              }}
            >
              <Pencil size={12} />
            </button>
            <button
              type="button"
              className="thread-action-btn danger"
              title="删除这条过夜记录"
              aria-label={"删除过夜批次 " + shift.title}
              onClick={event => {
                event.stopPropagation();
                onDelete();
              }}
            >
              <Trash2 size={12} />
            </button>
          </span>
        </>
      )}
    </div>
  );
}

function sortThreads(threads: ThreadRecord[]): ThreadRecord[] {
  return [...threads].sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
}

const threadBadges: Partial<Record<ThreadRecord["status"], string>> = {
  ready_to_merge: "待合并",
  awaiting_approval: "待批准",
  blocked_on_human: "待答复",
  failed: "失败",
};

function ThreadRow({
  thread,
  selected,
  nested = false,
  muted = false,
  indexBadge,
  draggable = false,
  onSelect,
  onRename,
  onDelete,
}: {
  thread: ThreadRecord;
  selected: boolean;
  nested?: boolean;
  muted?: boolean;
  indexBadge?: string;
  draggable?: boolean;
  onSelect: () => void;
  onRename: (title: string) => void;
  onDelete: () => void;
}) {
  const meta = statusMeta(thread.status, thread.activeAgent);
  const badge = threadBadges[thread.status];
  const agent = thread.activeAgent;
  const model = agent ? agentLabel(agent) : modelLabel(thread.modelPreference);
  const mode = thread.workspaceMode === "worktree" ? "Worktree 隔离" : "本地直改";
  const currentTitle = thread.title || thread.prompt;
  const showIndexBadge = Boolean(indexBadge && !/^\d{2,3}(?:[\s._、:-]+|$)/.test(currentTitle.trim()));
  const rowClassName = "thread-row" + (nested ? " is-nested" : "") + (muted ? " is-muted" : "");
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(currentTitle);
  const inputRef = useRef<HTMLInputElement>(null);
  const settledRef = useRef(false);

  useEffect(() => {
    if (!editing) setDraft(currentTitle);
  }, [currentTitle, editing]);

  useEffect(() => {
    if (editing) {
      settledRef.current = false;
      inputRef.current?.focus();
      inputRef.current?.select();
    }
  }, [editing]);

  const startEdit = () => {
    setDraft(currentTitle);
    setEditing(true);
  };

  const commit = () => {
    if (settledRef.current) return;
    settledRef.current = true;
    const trimmed = draft.trim();
    setEditing(false);
    if (trimmed && trimmed !== currentTitle) onRename(trimmed);
  };

  const cancel = () => {
    settledRef.current = true;
    setDraft(currentTitle);
    setEditing(false);
  };

  return (
    <div
      className="thread-item"
      data-selected={selected || undefined}
      data-editing={editing || undefined}
      draggable={draggable && !editing ? true : undefined}
    >
      {editing ? (
        <div className={rowClassName + " is-editing"} data-selected={selected || undefined} data-tone={meta.tone}>
          <span className="status-dot" data-tone={meta.tone} data-spinning={meta.spinning || undefined} />
          <span className="thread-row-body">
            <input
              ref={inputRef}
              type="text"
              className="thread-rename-input"
              value={draft}
              maxLength={120}
              aria-label="编辑对话名称"
              onChange={event => setDraft(event.target.value)}
              onBlur={commit}
              onKeyDown={event => {
                if (event.nativeEvent.isComposing) return;
                if (event.key === "Enter") {
                  event.preventDefault();
                  commit();
                } else if (event.key === "Escape") {
                  event.preventDefault();
                  cancel();
                }
              }}
            />
          </span>
        </div>
      ) : (
        <>
          <button
            type="button"
            className={rowClassName}
            data-selected={selected || undefined}
            data-tone={meta.tone}
            onClick={onSelect}
            onDoubleClick={event => {
              event.stopPropagation();
              startEdit();
            }}
            title={currentTitle + "\n" + meta.label + " / " + model + " / " + mode + "（双击可重命名）"}
          >
            <span className="status-dot" data-tone={meta.tone} data-spinning={meta.spinning || undefined} />
            <span className="thread-row-body">
              <span className="thread-row-title">
                {showIndexBadge && <span className="thread-index-badge mono">{indexBadge}</span>}
                {currentTitle}
              </span>
              <span className="thread-row-meta">
                {badge && <span className="status-chip" data-tone={meta.tone}>{badge}</span>}
                {agent && <span className="agent-chip">{model}</span>}
                <span className="mode-ico" title={mode}>
                  {thread.workspaceMode === "worktree" ? <GitBranch size={11} /> : <HardDrive size={11} />}
                </span>
                <span className="thread-row-time">{relativeTime(thread.updatedAt)}</span>
              </span>
            </span>
          </button>
          <span className="thread-row-actions">
            <button
              type="button"
              className="thread-action-btn"
              title="重命名对话"
              aria-label={"重命名任务 " + currentTitle}
              onClick={event => {
                event.stopPropagation();
                startEdit();
              }}
            >
              <Pencil size={12} />
            </button>
            <button
              type="button"
              className="thread-action-btn danger"
              title="删除这条任务记录"
              aria-label={"删除任务 " + currentTitle}
              onClick={event => {
                event.stopPropagation();
                onDelete();
              }}
            >
              <Trash2 size={12} />
            </button>
          </span>
        </>
      )}
    </div>
  );
}

type ProjectShiftFolder = {
  kind: "nightShift";
  shiftId: string;
  shift: NightShiftRecord | null;
  primary: { thread: ThreadRecord; itemIndex: number | null }[];
  history: ThreadRecord[];
  allThreads: ThreadRecord[];
  sortTime: number;
};

type ProjectStandaloneEntry = {
  kind: "thread";
  thread: ThreadRecord;
  sortTime: number;
};

type ProjectEntry = ProjectShiftFolder | ProjectStandaloneEntry;

type SearchResult =
  | { kind: "thread"; record: ThreadRecord }
  | { kind: "nightShift"; record: NightShiftRecord }
  | { kind: "council"; record: CouncilRecord };

const SEARCH_LIMIT = 60;
const SEARCH_TYPES = [["all", "全部"], ["thread", "任务"], ["nightShift", "过夜"], ["council", "刺探"]] as const;
const councilLabels = { running: "运行中", completed: "已完成", failed: "失败" };

function indexResult(result: SearchResult, project: string) {
  const { kind, record } = result;
  const title = kind === "thread" ? record.title || record.prompt : record.title;
  const status = kind === "thread" ? statusMeta(record.status, record.activeAgent).label
    : kind === "nightShift" ? nightShiftStatusMeta(record.status).label : councilLabels[record.status];
  const details = kind === "thread"
    ? [record.title ? record.prompt : null, record.mandate?.summary, record.mandate?.targetFiles?.join("\n"),
      record.branchName, record.id.slice(0, 8)]
    : kind === "nightShift" ? [record.goal, record.integrationBranch] : [record.question];
  const text = [title, project, status, ...details].join("\n").toLowerCase();
  return { result, title, project, status, details, text };
}

function highlightText(text: string, pattern: RegExp) {
  // Keep even large prompts and file lists to a short window around the match.
  const match = text.search(pattern);
  if (match < 0) return text.slice(0, 120);
  const start = Math.max(0, match - 12);
  const snippet = (start ? "…" : "") + text.slice(start, start + 120) + (text.length > start + 120 ? "…" : "");
  return snippet.split(pattern).map((part, index) => index % 2 ? <mark key={index}>{part}</mark> : part);
}

// Moving the keyboard cursor only changes the surrounding option, not its highlighted text.
const SearchResultContent = memo(function SearchResultContent({
  item, pattern,
}: {
  item: ReturnType<typeof indexResult>;
  pattern: RegExp;
}) {
  const { result, title, project, status, details } = item;
  const { kind, record } = result;
  const threadMeta = kind === "thread" ? statusMeta(record.status, record.activeAgent) : null;
  const progress = kind === "nightShift" ? nightShiftProgress(record) : null;
  const meta = progress ? "过夜队列 / " + project + " / " + progress.done + "/" + progress.total + " / " + status
    : kind === "council" ? "盲写刺探 / " + project + " / " + status
    : project + " / " + status + " / " + relativeTime(record.updatedAt);
  const detail = details.find(value => value && value !== title && pattern.test(value));
  return (
    <>
      {threadMeta ? (
        <span className="status-dot search-result-icon" data-tone={threadMeta.tone}
          data-spinning={threadMeta.spinning || undefined} />
      ) : kind === "nightShift" ? (
        <Moon size={12} className="search-result-icon ns" />
      ) : (
        <Telescope size={13} className="search-result-icon council" />
      )}
      <span className="search-result-body">
        <span className="search-result-title">{highlightText(title, pattern)}</span>
        {detail && <span className="search-result-detail">{highlightText(detail, pattern)}</span>}
        <span className="search-result-meta">{highlightText(meta, pattern)}</span>
      </span>
    </>
  );
});

function timeMs(iso: string | null | undefined): number {
  if (!iso) return 0;
  const value = Date.parse(iso);
  return Number.isNaN(value) ? 0 : value;
}

function isArchived(status: ThreadRecord["status"] | NightShiftRecord["status"] | undefined): boolean {
  return status === "merged" || status === "discarded";
}

function groupByProject<T extends { projectId: string }>(records: T[]): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const record of records) {
    const bucket = groups.get(record.projectId);
    if (bucket) bucket.push(record);
    else groups.set(record.projectId, [record]);
  }
  return groups;
}

function buildProjectEntries(
  projectThreads: ThreadRecord[],
  projectShifts: NightShiftRecord[],
): ProjectEntry[] {
  const entries: ProjectEntry[] = [];
  const byShift = new Map<string, { shift: NightShiftRecord | null; children: ThreadRecord[] }>();
  for (const shift of projectShifts) byShift.set(shift.id, { shift, children: [] });

  for (const thread of projectThreads) {
    if (thread.nightShiftId) {
      const bucket = byShift.get(thread.nightShiftId);
      if (bucket) bucket.children.push(thread);
      else byShift.set(thread.nightShiftId, { shift: null, children: [thread] });
    } else {
      entries.push({ kind: "thread", thread, sortTime: timeMs(thread.updatedAt) });
    }
  }

  for (const [shiftId, { shift, children: shiftThreads }] of byShift) {
    const primary: { thread: ThreadRecord; itemIndex: number | null }[] = [];
    const history: ThreadRecord[] = [];

    if (shift && shiftThreads.length > 0) {
      const itemIndexById = new Map(shift.items.map((item, idx) => [item.id, idx]));
      const activeThreadIds = new Set(
        shift.items.map(item => item.threadId).filter((id): id is string => Boolean(id)),
      );
      for (const thread of shiftThreads) {
        const itemIndex = thread.nightShiftItemId ? (itemIndexById.get(thread.nightShiftItemId) ?? null) : null;
        if (activeThreadIds.has(thread.id)) {
          primary.push({ thread, itemIndex });
        } else {
          history.push(thread);
        }
      }
      primary.sort((a, b) => {
        if (a.itemIndex !== null && b.itemIndex !== null && a.itemIndex !== b.itemIndex) {
          return a.itemIndex - b.itemIndex;
        }
        return timeMs(a.thread.createdAt) - timeMs(b.thread.createdAt);
      });
      history.sort((a, b) => timeMs(b.updatedAt) - timeMs(a.updatedAt));
    } else {
      for (const thread of [...shiftThreads].sort((a, b) => timeMs(a.createdAt) - timeMs(b.createdAt))) {
        primary.push({ thread, itemIndex: null });
      }
    }

    const latestChildTime = shiftThreads.reduce((max, thread) => Math.max(max, timeMs(thread.updatedAt)), 0);
    const sortTime = Math.max(timeMs(shift?.updatedAt), latestChildTime);
    entries.push({
      kind: "nightShift",
      shiftId,
      shift,
      primary,
      history,
      allThreads: shiftThreads,
      sortTime,
    });
  }

  entries.sort((a, b) => b.sortTime - a.sortTime);
  return entries;
}

const PINNED_KEY = "remio.pinnedProjects";
const COLLAPSED_KEY = "remio.collapsedProjects";
const ENTRY_ORDER_KEY = "remio.projectEntryOrder";
const ENTRY_DRAG_TYPE = "application/x-remio-entry";

function readStoredIds(key: string): string[] {
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem(key) ?? "[]");
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function readStoredEntryOrder(): Record<string, string[]> {
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem(ENTRY_ORDER_KEY) ?? "{}");
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    const result: Record<string, string[]> = {};
    for (const [projectId, keys] of Object.entries(value)) {
      if (Array.isArray(keys)) result[projectId] = keys.filter((item): item is string => typeof item === "string");
    }
    return result;
  } catch {
    return {};
  }
}

function writeStored(key: string, value: unknown) {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* storage may be unavailable */
  }
}

function entryKey(entry: ProjectEntry): string {
  return entry.kind === "thread" ? "t:" + entry.thread.id : "s:" + entry.shiftId;
}

/** Manually ordered entries keep their saved order; entries never sorted by hand stay on top in time order. */
function applyEntryOrder(entries: ProjectEntry[], saved: string[] | undefined): ProjectEntry[] {
  if (!saved?.length) return entries;
  const rank = new Map(saved.map((key, index) => [key, index]));
  const fresh = entries.filter(entry => !rank.has(entryKey(entry)));
  const known = entries
    .filter(entry => rank.has(entryKey(entry)))
    .sort((a, b) => (rank.get(entryKey(a)) ?? 0) - (rank.get(entryKey(b)) ?? 0));
  return [...fresh, ...known];
}

type DropPosition = "before" | "after";

export function Sidebar({
  councils, selectedCouncilId, onNewCouncil, onSelectCouncil, onDeleteCouncil,
  projects,
  threads,
  nightShifts,
  selectedThreadId,
  selectedNightShiftId,
  health,
  autoloop,
  connection,
  filter: controlledFilter,
  onChangeFilter,
  attentionOnly,
  theme,
  open,
  onSetAttention,
  onRequestOpen,
  onSelectThread,
  onRenameThread,
  onDeleteThread,
  onPruneOrphanAttempts,
  onNewTask,
  onSelectNightShift,
  onRenameNightShift,
  onDeleteNightShift,
  onNewNightShift,
  onOpenAutoloop,
  onOpenAutoloopCard,
  sessionBusy,
  onSyncExternalMerges,
  onPruneFailed,
  onPruneMergedHistory,
  onToggleTheme,
  voiceEnabled = true,
  voiceConfiguredCount = 0,
  voiceTotalCount = 7,
  onOpenVoiceSettings,
}: SidebarProps) {
  // Legacy callers can only persist whether the action view is selected.
  const [legacyActive, setLegacyActive] = useState(false);
  const filter = controlledFilter ?? (attentionOnly ? "action" : legacyActive ? "active" : "all");
  const activeOnly = filter === "active";
  const showActions = filter === "action";
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set(readStoredIds(COLLAPSED_KEY)));
  const [pinned, setPinned] = useState<Set<string>>(() => new Set(readStoredIds(PINNED_KEY)));
  const [entryOrder, setEntryOrder] = useState<Record<string, string[]>>(readStoredEntryOrder);
  const [dragging, setDragging] = useState<{ projectId: string; key: string } | null>(null);
  const [dropTarget, setDropTarget] = useState<{ key: string; position: DropPosition } | null>(null);
  const [expandedArchives, setExpandedArchives] = useState<Record<string, boolean>>({});
  const [nightCollapsed, setNightCollapsed] = useState(false);
  const [folderOverrides, setFolderOverrides] = useState<Record<string, boolean>>({});
  const [historyOverrides, setHistoryOverrides] = useState<Record<string, boolean>>({});
  const [query, setQuery] = useState("");
  const [searchType, setSearchType] = useState<"all" | SearchResult["kind"]>("all");
  const [searchProject, setSearchProject] = useState("");
  const [activeResult, setActiveResult] = useState(0);
  const searchRef = useRef<HTMLInputElement>(null);
  const treeRef = useRef<HTMLDivElement>(null);

  const sortedNightShifts = useMemo(
    () => [...nightShifts].sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime()),
    [nightShifts],
  );
  const activeNightShifts = useMemo(
    () => sortedNightShifts.filter(shift => !isArchived(shift.status)),
    [sortedNightShifts],
  );
  const [councilCollapsed, setCouncilCollapsed] = useState(false);
  const visibleCouncils = useMemo(
    () => councils.filter(record => !activeOnly || record.status !== "completed")
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
    [councils, activeOnly],
  );

  const sortedProjects = useMemo(
    () => [...projects].sort((a, b) => new Date(b.lastUsedAt).getTime() - new Date(a.lastUsedAt).getTime()),
    [projects],
  );

  const actionThreads = useMemo(
    () => sortThreads(threads.filter(thread => needsActionAttention(thread.status))),
    [threads],
  );
  const actionGroups = useMemo(() => [
    { label: "待你审批或答复", rows: actionThreads.filter(thread => needsHumanAttention(thread.status)) },
    { label: "待合并任务", rows: actionThreads.filter(thread => thread.status === "ready_to_merge") },
  ], [actionThreads]);
  const actionShifts = useMemo(
    () => sortedNightShifts.filter(shift => nightShiftNeedsAction(shift.status)),
    [sortedNightShifts],
  );
  const standaloneCardEntries = useMemo(() => {
    const attentionIds = new Set(actionThreads.map(thread => thread.id));
    const shiftIds = new Set(actionShifts.flatMap(shift => [shift.id, shift.id.slice(0, 8)]));
    const seen = new Set(actionThreads.flatMap(thread => [thread.pendingCardId, thread.pendingDecision?.cardId]));
    return readCards(autoloop?.state).flatMap(card => {
      if (card.id !== null) {
        if (seen.has(card.id)) return [];
        seen.add(card.id);
      }
      const readable = humanizeCard(card, threads, projects);
      if (readable.sourceThreadId && attentionIds.has(readable.sourceThreadId)) return [];
      const shiftRule = /^remio:ns-([^:]+):/.exec(card.rule.trim()) ?? /^remio:ns-([^:]+):/.exec(card.title.trim());
      if (shiftRule && shiftIds.has(shiftRule[1])) return [];
      return [{ card, readable }];
    });
  }, [autoloop, actionThreads, actionShifts, threads, projects]);
  const attentionCount = actionThreads.length + actionShifts.length + standaloneCardEntries.length;

  const agents = readAgents(autoloop?.state);
  const onlineAgents = agents.filter(agent => agent.online).length;
  const todayRuns = runsToday(autoloop?.state);
  const [cleanupOpen, setCleanupOpen] = useState(false);
  const cleanupToggle = useRef<HTMLButtonElement>(null);
  const { readyCount, failedCount, archivedCount } = useMemo(() => {
    let readyCount = 0;
    let failedCount = 0;
    let archivedCount = 0;
    for (const thread of threads) {
      if (thread.status === "ready_to_merge" && thread.workspaceMode === "worktree") readyCount++;
      else if (thread.status === "failed") failedCount++;
      else if (isArchived(thread.status)) archivedCount++;
    }
    return { readyCount, failedCount, archivedCount };
  }, [threads]);
  const historyCount = archivedCount + nightShifts.length - activeNightShifts.length;
  const hasCandidates = readyCount + failedCount + historyCount > 0;
  const cleanupExpanded = cleanupOpen && hasCandidates;
  const cleanupActions = [
    { label: "同步外部已合并分支", icon: GitMerge, count: readyCount, onClick: onSyncExternalMerges,
      title: "检查所有项目的待合并工作树，同步已在外部合并的分支并释放工作树" },
    { label: "清理失败尝试", icon: Trash2, count: failedCount, onClick: onPruneFailed,
      title: "删除失败任务的历史记录，并清理残留 worktree" },
    { label: "清理已合并历史", icon: History, count: historyCount, onClick: onPruneMergedHistory,
      title: "预览所有项目中可清理的已合并或已丢弃任务与过夜批次" },
  ];

  useEffect(() => {
    if (!cleanupOpen) return;
    if (!hasCandidates || (!open && window.matchMedia("(max-width: 900px)").matches)) {
      setCleanupOpen(false);
      return;
    }
    const onEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      event.preventDefault();
      setCleanupOpen(false);
      cleanupToggle.current?.focus();
    };
    document.addEventListener("keydown", onEscape);
    return () => document.removeEventListener("keydown", onEscape);
  }, [cleanupOpen, hasCandidates, open]);

  const treeThreads = useMemo(() => {
    if (!activeOnly) return threads;
    const archivedShifts = new Set(nightShifts.filter(shift => isArchived(shift.status)).map(shift => shift.id));
    return threads.filter(thread => !isArchived(thread.status) && !(thread.nightShiftId && archivedShifts.has(thread.nightShiftId)));
  }, [activeOnly, threads, nightShifts]);
  const groups = useMemo(() => {
    const threadsByProject = groupByProject(treeThreads);
    const shiftsByProject = groupByProject(activeOnly ? activeNightShifts : nightShifts);
    return sortedProjects
      .map(project => {
        const projectThreads = threadsByProject.get(project.id) ?? [];
        const entries = buildProjectEntries(projectThreads, shiftsByProject.get(project.id) ?? []);
        const active: ProjectEntry[] = [];
        const archived: ProjectEntry[] = [];
        for (const entry of entries) {
          const status = entry.kind === "thread" ? entry.thread.status : entry.shift?.status;
          if (isArchived(status)) archived.push(entry);
          else active.push(entry);
        }
        return {
          project,
          pinned: pinned.has(project.id),
          total: projectThreads.length,
          activeCount: projectThreads.filter(thread => isActiveStatus(thread.status)).length,
          attentionCount: projectThreads.filter(thread => needsActionAttention(thread.status)).length,
          active: applyEntryOrder(active, entryOrder[project.id]),
          archived,
        };
      })
      .filter(group => group.active.length > 0 || group.archived.length > 0)
      .sort((a, b) => Number(b.pinned) - Number(a.pinned));
  }, [sortedProjects, treeThreads, activeOnly, activeNightShifts, nightShifts, pinned, entryOrder]);

  useEffect(() => writeStored(COLLAPSED_KEY, [...collapsed]), [collapsed]);
  useEffect(() => writeStored(PINNED_KEY, [...pinned]), [pinned]);
  useEffect(() => writeStored(ENTRY_ORDER_KEY, entryOrder), [entryOrder]);

  const expandProject = (projectId: string) => {
    setCollapsed(previous => {
      if (!previous.has(projectId)) return previous;
      const next = new Set(previous);
      next.delete(projectId);
      return next;
    });
  };

  const selectedThread = selectedThreadId ? threads.find(thread => thread.id === selectedThreadId) : undefined;
  const folderId = selectedThread?.nightShiftId;
  const shiftId = folderId ?? selectedNightShiftId;
  const selectedShift = shiftId ? nightShifts.find(shift => shift.id === shiftId) : undefined;
  const selectedArchived = isArchived(shiftId ? selectedShift?.status : selectedThread?.status);
  const selectedProjectId = selectedThread?.projectId ?? (selectedArchived ? selectedShift?.projectId : undefined);
  const inHistory = Boolean(folderId && selectedShift && !selectedShift.items.some(item => item.threadId === selectedThreadId));

  // React to navigation and archiving, without reopening a manual collapse on every refresh.
  useEffect(() => {
    if (!selectedProjectId) return;
    expandProject(selectedProjectId);
    if (selectedArchived) {
      setExpandedArchives(previous => previous[selectedProjectId] ? previous : { ...previous, [selectedProjectId]: true });
    }
    if (!folderId) return;
    setFolderOverrides(previous => previous[folderId] === false ? { ...previous, [folderId]: true } : previous);
    if (inHistory) {
      setHistoryOverrides(previous => previous[folderId] ? previous : { ...previous, [folderId]: true });
    }
  }, [selectedThreadId, selectedNightShiftId, selectedProjectId, selectedArchived, folderId, inHistory]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "k") {
        event.preventDefault();
        onRequestOpen();
        searchRef.current?.focus();
        searchRef.current?.select();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onRequestOpen]);

  const normalizedQuery = query.trim().toLowerCase();
  const searching = Boolean(normalizedQuery);
  const projectNameById = useMemo(() => new Map(projects.map(project => [project.id, project.name])), [projects]);
  const orphans = useMemo(
    () => sortThreads(treeThreads.filter(thread => !projectNameById.has(thread.projectId))),
    [treeThreads, projectNameById],
  );

  // One index for the current snapshot, released on clear. Tree filters never narrow search.
  const searchIndex = useMemo(() => {
    if (!searching) return [];
    const records: SearchResult[] = [];
    for (const record of threads) records.push({ kind: "thread", record });
    for (const record of nightShifts) records.push({ kind: "nightShift", record });
    for (const record of councils) records.push({ kind: "council", record });
    return records.sort((a, b) => b.record.updatedAt.localeCompare(a.record.updatedAt))
      .map(result => indexResult(result, projectNameById.get(result.record.projectId) ?? "未知项目"));
  }, [searching, threads, nightShifts, councils, projectNameById]);
  const terms = useMemo(() => [...new Set(normalizedQuery.split(/\s+/).filter(Boolean))], [normalizedQuery]);
  const highlightPattern = useMemo(() => {
    const words = terms.slice(0, 8).sort((a, b) => b.length - a.length)
      .map(word => word.slice(0, 96).replace(/[.*+?^$()|[\]{}\\]/g, "\\$&"));
    return new RegExp("(" + words.join("|") + ")", "iu");
  }, [terms]);
  const { results, total } = useMemo(() => {
    const results: typeof searchIndex = [];
    let total = 0;
    for (const item of searchIndex) {
      if (searchType !== "all" && item.result.kind !== searchType) continue;
      if (searchProject && item.result.record.projectId !== searchProject) continue;
      if (!terms.every(term => item.text.includes(term))) continue;
      total++;
      if (results.length < SEARCH_LIMIT) results.push(item);
    }
    return { results, total };
  }, [searchIndex, terms, searchType, searchProject]);
  const activeIndex = Math.min(activeResult, results.length - 1);

  useEffect(() => {
    setActiveResult(0);
    if (treeRef.current) treeRef.current.scrollTop = 0;
  }, [normalizedQuery, searchType, searchProject, filter]);

  useEffect(() => {
    if (!searching) setSearchType("all");
    if (!searching || projects.length < 2 || !projectNameById.has(searchProject)) setSearchProject("");
  }, [searching, projects.length, projectNameById, searchProject]);

  const changeFilter = (next: SidebarFilter) => {
    setQuery("");
    if (onChangeFilter) onChangeFilter(next);
    else {
      setLegacyActive(next === "active");
      onSetAttention?.(next === "action");
    }
  };

  const openResult = (result: SearchResult) => {
    if (result.kind === "thread") {
      expandProject(result.record.projectId);
      onSelectThread(result.record.id);
    } else if (result.kind === "nightShift") onSelectNightShift(result.record.id);
    else onSelectCouncil(result.record.id);
  };

  const toggleProject = (id: string) => {
    setCollapsed(previous => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const togglePin = (id: string) => {
    setPinned(previous => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const anyProjectOpen = groups.some(group => !collapsed.has(group.project.id));

  const toggleAllProjects = () => {
    setCollapsed(previous => {
      const next = new Set(previous);
      for (const group of groups) {
        if (anyProjectOpen) next.add(group.project.id);
        else next.delete(group.project.id);
      }
      return next;
    });
  };

  const startDrag = (event: DragEvent, projectId: string, key: string) => {
    // Only the row marked draggable starts a reorder, never text selection or nested children.
    if (!(event.target instanceof HTMLElement) || !event.target.draggable) return;
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData(ENTRY_DRAG_TYPE, key);
    setDragging({ projectId, key });
  };

  const endDrag = () => {
    setDragging(null);
    setDropTarget(null);
  };

  const dragOverEntry = (event: DragEvent, projectId: string, keys: string[], key: string) => {
    if (!dragging || dragging.projectId !== projectId) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    const rect = event.currentTarget.getBoundingClientRect();
    const position: DropPosition = event.clientY < rect.top + rect.height / 2 ? "before" : "after";
    const from = keys.indexOf(dragging.key);
    const to = keys.indexOf(key);
    const noop =
      from === to || (position === "before" && to === from + 1) || (position === "after" && to === from - 1);
    const next = noop ? null : { key, position };
    if (next?.key !== dropTarget?.key || next?.position !== dropTarget?.position) setDropTarget(next);
  };

  const dropEntry = (event: DragEvent, projectId: string, keys: string[]) => {
    if (!dragging || dragging.projectId !== projectId) return;
    event.preventDefault();
    const next = keys.filter(key => key !== dragging.key);
    const target = dropTarget ? next.indexOf(dropTarget.key) : -1;
    if (dropTarget && target >= 0) {
      next.splice(target + (dropTarget.position === "after" ? 1 : 0), 0, dragging.key);
      setEntryOrder(previous => ({ ...previous, [projectId]: next }));
    }
    endDrag();
  };

  const toggleShiftFolder = (shiftId: string, currentlyOpen: boolean) => {
    setFolderOverrides(previous => ({ ...previous, [shiftId]: !currentlyOpen }));
  };

  const toggleHistory = (shiftId: string, currentlyOpen: boolean) => {
    setHistoryOverrides(previous => ({ ...previous, [shiftId]: !currentlyOpen }));
  };

  const renderShiftRow = (shift: NightShiftRecord) => (
    <NightShiftRow
      key={shift.id}
      shift={shift}
      selected={shift.id === selectedNightShiftId}
      onSelect={() => onSelectNightShift(shift.id)}
      onRename={title => void onRenameNightShift(shift.id, title)}
      onDelete={() => void onDeleteNightShift(shift.id)}
    />
  );

  const renderProjectEntry = (entry: ProjectEntry, canReorder: boolean) => {
    if (entry.kind === "thread") {
      const thread = entry.thread;
      return (
        <ThreadRow
          thread={thread}
          selected={thread.id === selectedThreadId}
          draggable={canReorder}
          onSelect={() => onSelectThread(thread.id)}
          onRename={title => void onRenameThread(thread.id, title)}
          onDelete={() => void onDeleteThread(thread.id)}
        />
      );
    }
    const { shiftId, shift, primary, history, allThreads } = entry;
    const hasChildren = allThreads.length > 0;
    const containsSelected = allThreads.some(thread => thread.id === selectedThreadId);
    const defaultOpen = shift?.status === "running" || containsSelected;
    const isFolderOpen = hasChildren && (folderOverrides[shiftId] ?? defaultOpen);
    const historySelected = history.some(thread => thread.id === selectedThreadId);
    const isHistoryOpen = historyOverrides[shiftId] ?? (primary.length === 0 || historySelected);
    const shiftMeta = shift ? nightShiftStatusMeta(shift.status) : null;
    const progress = shift ? nightShiftProgress(shift) : null;
    const folderTitle = shift?.title ?? "已删除过夜批次";
    const orphanAttempts = shift ? [] : allThreads.filter(t => t.status === "failed" || t.status === "discarded");
    const badgeText = progress ? progress.done + "/" + progress.total : String(primary.length);
    const folderSelected = selectedNightShiftId === shiftId;

    return (
      <div className="ns-folder" data-open={isFolderOpen || undefined}>
        <div
          className="ns-folder-row"
          data-selected={folderSelected || undefined}
          draggable={canReorder || undefined}
        >
          <button
            type="button"
            className="ns-folder-toggle"
            onClick={() => hasChildren ? toggleShiftFolder(shiftId, isFolderOpen) : onSelectNightShift(shiftId)}
            aria-expanded={hasChildren ? isFolderOpen : undefined}
            aria-label={hasChildren ? undefined : "打开过夜总览 " + folderTitle}
            title={
              folderTitle +
              (shiftMeta ? "（" + shiftMeta.label + "）" : "") +
              (hasChildren ? "\n点击折叠或展开子任务记录" : "\n打开过夜总览与早安战报")
            }
          >
            {!hasChildren ? <ExternalLink size={12} /> : isFolderOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
            <Moon size={12} className="ns-folder-icon" />
            <span className="ns-folder-name">{folderTitle}</span>
            <span className="ns-progress-chip" data-tone={shiftMeta?.tone ?? "muted"}>
              {badgeText}
            </span>
          </button>
          {shift && hasChildren && (
            <button
              type="button"
              className="ns-folder-open-btn"
              title="打开过夜总览与早安战报"
              aria-label={"打开过夜总览 " + folderTitle}
              onClick={event => {
                event.stopPropagation();
                onSelectNightShift(shift.id);
              }}
            >
              <ExternalLink size={11} />
            </button>
          )}
          {orphanAttempts.length > 0 && (
            <button
              type="button"
              className="ns-folder-open-btn"
              title={"清理该批次的 " + orphanAttempts.length + " 条失败或已丢弃的尝试"}
              aria-label="清理已删除批次的历史尝试"
              onClick={() => void onPruneOrphanAttempts(shiftId, orphanAttempts.map(t => t.id))}
            >
              <Trash2 size={11} />
            </button>
          )}
        </div>
        {isFolderOpen && (
          <div className="ns-folder-children">
            {primary.map(({ thread, itemIndex }) => (
              <ThreadRow
                key={thread.id}
                thread={thread}
                selected={thread.id === selectedThreadId}
                nested
                indexBadge={itemIndex !== null ? String(itemIndex + 1).padStart(2, "0") : undefined}
                onSelect={() => onSelectThread(thread.id)}
                onRename={title => void onRenameThread(thread.id, title)}
                onDelete={() => void onDeleteThread(thread.id)}
              />
            ))}
            {history.length > 0 && (
              <div className="ns-history-block">
                <button
                  type="button"
                  className="ns-history-toggle"
                  onClick={() => toggleHistory(shiftId, isHistoryOpen)}
                  aria-expanded={isHistoryOpen}
                >
                  {isHistoryOpen ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                  <History size={11} />
                  <span>历史尝试 ({history.length})</span>
                </button>
                {isHistoryOpen && (
                  <div className="ns-history-list">
                    {history.map(thread => (
                      <ThreadRow
                        key={thread.id}
                        thread={thread}
                        selected={thread.id === selectedThreadId}
                        nested
                        muted
                        onSelect={() => onSelectThread(thread.id)}
                        onRename={title => void onRenameThread(thread.id, title)}
                        onDelete={() => void onDeleteThread(thread.id)}
                      />
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    );
  };

  const autoloopConnected = health?.autoloop.connected ?? false;
  const autoloopError = health?.autoloop.error ?? "";

  return (
    <aside className={"sidebar" + (open ? " is-open" : "")} aria-label="项目与任务">
      <div className="sidebar-brand">
        <span className="brand-mark" aria-hidden="true">
          <RemioLogo size={26} />
        </span>
        <span className="brand-text">
          <span className="brand-name">Remio</span>
          <span className="brand-tail">Agent Studio</span>
        </span>
        <span className="brand-actions">
          <span
            className="conn-dot"
            data-connected={autoloopConnected}
            title={
              autoloopConnected
                ? "agent-autoloop 中台已连接"
                : autoloopError
                  ? "中台未连接：" + autoloopError
                  : "中台连接状态未知"
            }
          />
          <button
            type="button"
            className="icon-btn voice-trigger-btn"
            data-muted={!voiceEnabled || undefined}
            onClick={onOpenVoiceSettings}
            title={
              (voiceEnabled ? "中台提醒语音已开启" : "中台提醒语音已静音") +
              "（自定义语音槽 " + voiceConfiguredCount + "/" + voiceTotalCount + "）"
            }
            aria-label="打开中台提醒语音槽设置"
          >
            {voiceEnabled ? <Volume2 size={15} /> : <VolumeX size={15} />}
          </button>
          <button
            type="button"
            className="icon-btn"
            onClick={() => window.open("/stage", "_blank", "noopener")}
            title="在新窗口打开 Stage 视觉工作台"
            aria-label="在新窗口打开 Stage 视觉工作台"
          >
            <Layers size={15} />
          </button>
          <button
            type="button"
            className="icon-btn"
            onClick={onToggleTheme}
            title={theme === "dark" ? "切换到浅色主题" : "切换到深色主题"}
            aria-label={theme === "dark" ? "切换到浅色主题" : "切换到深色主题"}
          >
            {theme === "dark" ? <Sun size={15} /> : <Moon size={15} />}
          </button>
        </span>
      </div>

      <div className="sidebar-primary">
        <button type="button" className="new-task-btn" onClick={() => onNewTask()}>
          <Plus size={15} strokeWidth={2.2} />
          <span>新建任务</span>
        </button>
        <button
          type="button"
          className="new-task-btn night-btn"
          onClick={onNewNightShift}
          title="Night Shift：把一串子任务排成过夜队列，早上起来看战报"
        >
          <Moon size={14} strokeWidth={2.2} />
          <span>过夜长跑</span>
        </button>
      </div>

      <div className="sidebar-search">
        <Search size={13} className="sidebar-search-icon" aria-hidden="true" />
        <input
          ref={searchRef}
          type="search"
          className="sidebar-search-input"
          value={query}
          placeholder="搜索任务、过夜、刺探"
          aria-label="搜索任务、过夜队列、盲写刺探与项目"
          role="combobox"
          aria-expanded={searching}
          aria-controls={searching ? "sidebar-results" : undefined}
          aria-activedescendant={activeIndex >= 0 ? "sidebar-result-" + activeIndex : undefined}
          spellCheck={false}
          onChange={event => setQuery(event.target.value)}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === "Escape") {
              event.preventDefault();
              if (query) setQuery("");
              else searchRef.current?.blur();
            } else if ((event.key === "ArrowDown" || event.key === "ArrowUp") && results.length) {
              event.preventDefault();
              const step = event.key === "ArrowDown" ? 1 : -1;
              const next = (activeIndex + step + results.length) % results.length;
              setActiveResult(next);
              document.getElementById("sidebar-result-" + next)?.scrollIntoView({ block: "nearest" });
            } else if (event.key === "Enter" && activeIndex >= 0) {
              event.preventDefault();
              openResult(results[activeIndex].result);
            }
          }}
        />
        {query ? (
          <button
            type="button"
            className="sidebar-search-clear"
            aria-label="清除搜索"
            onClick={() => {
              setQuery("");
              searchRef.current?.focus();
            }}
          >
            <X size={12} />
          </button>
        ) : (
          <span className="sidebar-search-kbd" aria-hidden="true">
            <kbd>{MOD_KEY}</kbd>
            <kbd>K</kbd>
          </span>
        )}
      </div>

      <div className="filter-bar" role="group" aria-label="任务筛选">
        <button
          type="button"
          className="filter-pill"
          data-active={showActions || undefined}
          data-warn={attentionCount > 0 || undefined}
          aria-pressed={showActions}
          onClick={() => changeFilter("action")}
          title="待审批、答复、合并的任务，待收口的过夜批次与中台待答卡片"
        >
          待处理
          <span className="filter-count">{attentionCount}</span>
        </button>
        <button type="button" className="filter-pill" data-active={activeOnly || undefined}
          aria-pressed={activeOnly} onClick={() => changeFilter("active")} title="运行中、待处理和失败的记录">
          活跃
        </button>
        <button type="button" className="filter-pill" data-active={filter === "all" || undefined}
          aria-pressed={filter === "all"} onClick={() => changeFilter("all")} title="全部记录，含已归档">
          全部
        </button>
      </div>

      <div className="sidebar-cleanup" aria-busy={sessionBusy}>
        <button
          type="button"
          ref={cleanupToggle}
          className="sidebar-cleanup-btn sidebar-cleanup-toggle"
          disabled={!hasCandidates}
          aria-expanded={cleanupExpanded}
          aria-controls={cleanupExpanded ? "session-actions" : undefined}
          onClick={() => setCleanupOpen(previous => !previous)}
        >
          <ListChecks size={14} />
          整理会话
          {sessionBusy && <span>处理中…</span>}
          {cleanupExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        </button>
        {cleanupExpanded && (
          <div id="session-actions" className="sidebar-cleanup-actions" role="group" aria-label="整理会话">
            {cleanupActions.map(({ label, icon: Icon, count, onClick, title }) => (
              <button
                type="button"
                key={label}
                className="sidebar-cleanup-btn"
                disabled={!count || sessionBusy}
                onClick={onClick}
                title={title}
              >
                <Icon size={13} />
                {label}
                <span className="sidebar-cleanup-count">{count}</span>
              </button>
            ))}
          </div>
        )}
      </div>

      <div className="tree scroll-y" id="sidebar-tree" ref={treeRef}>
        {searching ? (
          <>
            <div className="search-chips" role="group" aria-label="按类型筛选">
              {SEARCH_TYPES.map(([kind, label]) => (
                <button key={kind} type="button" className="search-chip" aria-pressed={searchType === kind}
                  onClick={() => { setSearchType(kind); searchRef.current?.focus(); }}>
                  {label}
                </button>
              ))}
            </div>
            {projects.length > 1 && (
              <div className="search-chips search-projects" role="group" aria-label="按项目筛选">
                <button type="button" className="search-chip" aria-pressed={!searchProject}
                  onClick={() => { setSearchProject(""); searchRef.current?.focus(); }}>
                  全部项目
                </button>
                {sortedProjects.map(project => (
                  <button key={project.id} type="button" className="search-chip" title={project.name}
                    aria-pressed={searchProject === project.id}
                    onClick={() => { setSearchProject(project.id); searchRef.current?.focus(); }}>
                    {project.name}
                  </button>
                ))}
              </div>
            )}
            <div className="tree-group-label" role="status">
              搜索结果 ({total}){total > results.length && " / 仅显示前 " + results.length + " 条"}
            </div>
            <div className="tree-group search-results" role="listbox" id="sidebar-results" aria-label="搜索结果">
              {results.map((item, index) => {
                const { kind, record } = item.result;
                const selected = kind === "thread" ? selectedThreadId : kind === "nightShift" ? selectedNightShiftId : selectedCouncilId;
                return (
                  <button
                    type="button"
                    role="option"
                    id={"sidebar-result-" + index}
                    aria-selected={index === activeIndex}
                    key={kind + "-" + record.id}
                    className="search-result"
                    data-active={index === activeIndex || undefined}
                    data-selected={record.id === selected || undefined}
                    onMouseMove={() => setActiveResult(index)}
                    onClick={() => openResult(item.result)}
                  >
                    <SearchResultContent item={item} pattern={highlightPattern} />
                  </button>
                );
              })}
            </div>
            {total > 0 ? (
              <div className="search-hint">
                <kbd>↑</kbd>
                <kbd>↓</kbd>
                <span>选择</span>
                <kbd>Enter</kbd>
                <span>打开</span>
                <kbd>Esc</kbd>
                <span>清除</span>
              </div>
            ) : (
              <div className="tree-empty">
                <span className="tree-empty-title">没有匹配「{query.trim()}」的记录</span>
                <span className="tree-empty-hint">试试切换筛选条件，或搜索项目、分支名和文件名</span>
              </div>
            )}
          </>
        ) : (
          <>
        {!showActions && activeNightShifts.length > 0 && (
          <div className="project ns-group">
            <div className="project-row">
              <button
                type="button"
                className="project-toggle"
                onClick={() => setNightCollapsed(previous => !previous)}
                title="过夜队列（Night Shift）"
              >
                {nightCollapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
                <Moon size={13} className="project-folder ns-group-icon" />
                <span className="project-name">过夜队列（Night Shift）</span>
                <span className="branch-badge">{activeNightShifts.length}</span>
              </button>
              <button
                type="button"
                className="row-action"
                title="新建过夜长跑"
                aria-label="新建过夜长跑"
                onClick={onNewNightShift}
              >
                <Plus size={13} />
              </button>
            </div>
            {!nightCollapsed && (
              <div className="project-threads">
                {activeNightShifts.map(renderShiftRow)}
              </div>
            )}
          </div>
        )}
        {!showActions && visibleCouncils.length > 0 && (
          <section className="council-group" aria-label="盲写刺探">
            <div className="council-row">
              <button className="council-selector" aria-expanded={!councilCollapsed} onClick={() => setCouncilCollapsed(!councilCollapsed)}>
                {councilCollapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
                盲写刺探 <small>{visibleCouncils.length}</small>
              </button>
              <button className="icon-btn" aria-label="新建盲写刺探" title="新建盲写刺探" onClick={onNewCouncil}><Plus size={13} /></button>
            </div>
            {!councilCollapsed && visibleCouncils.map(record => (
              <div key={record.id} className="council-row" data-selected={record.id === selectedCouncilId || undefined}>
                <button className="council-selector" title={record.title} aria-current={record.id === selectedCouncilId}
                  onClick={() => onSelectCouncil(record.id)}>
                  <span className="council-dot" data-status={record.status} role="img"
                    aria-label={councilLabels[record.status]} />
                  <span className="ellipsis">{record.title}</span>
                  {record.feedback && <small title={(record.feedback.decisionImpact === "changed" ? "改写决定" : "未改变决定") + " / " +
                    (record.feedback.readingValue === "worthwhile" ? "值回阅读时间" : "太啰嗦")}>ROI</small>}
                  <time dateTime={record.updatedAt}>{relativeTime(record.updatedAt)}</time>
                </button>
                <button className="icon-btn" aria-label={"删除刺探 " + record.title} onClick={() => onDeleteCouncil(record)}><Trash2 size={12} /></button>
              </div>
            ))}
          </section>
        )}
        {showActions ? (
          attentionCount > 0 ? (
            <>
              {actionGroups.map(({ label, rows }) => rows.length > 0 && (
                <div className="tree-group" key={label}>
                  <div className="tree-group-label">{label} ({rows.length})</div>
                  {rows.map(thread => (
                    <ThreadRow
                      key={thread.id}
                      thread={thread}
                      selected={thread.id === selectedThreadId}
                      onSelect={() => onSelectThread(thread.id)}
                      onRename={title => void onRenameThread(thread.id, title)}
                      onDelete={() => void onDeleteThread(thread.id)}
                    />
                  ))}
                </div>
              ))}
              {actionShifts.length > 0 && (
                <div className="tree-group">
                  <div className="tree-group-label">待收口过夜批次 ({actionShifts.length})</div>
                  {actionShifts.map(renderShiftRow)}
                </div>
              )}
              {standaloneCardEntries.length > 0 && (
                <div className="tree-group">
                  <div className="tree-group-label">中台待答卡片 ({standaloneCardEntries.length})</div>
                  {standaloneCardEntries.map(({ card, readable }, index) => (
                    <button
                      type="button"
                      key={card.id ?? "card-" + index}
                      className="attention-card-row"
                      onClick={() =>
                        onOpenAutoloopCard
                          ? onOpenAutoloopCard(card.id, readable.sourceThreadId)
                          : onOpenAutoloop()
                      }
                      title={readable.title + "\n来源：" + readable.sourceLabel}
                    >
                      <span className="status-dot" data-tone="waiting" />
                      <span className="attention-card-body">
                        <span className="attention-card-title">{readable.title}</span>
                        <span className="attention-card-source">{readable.sourceLabel}</span>
                      </span>
                      <ChevronRight size={13} className="attention-card-arrow" />
                    </button>
                  ))}
                </div>
              )}
            </>
          ) : (
            <div className="tree-empty">
              <span className="tree-empty-title">暂无待处理事项</span>
            </div>
          )
        ) : !groups.length && !orphans.length && !activeNightShifts.length && !visibleCouncils.length ? (
          <div className="tree-empty">
            <span className="tree-empty-title">{activeOnly ? "暂无活跃记录" : "还没有任务"}</span>
            <span className="tree-empty-hint">{activeOnly ? "切换到「全部」查看历史记录" : "点上方新建任务，交给多模型小队"}</span>
          </div>
        ) : (
          <>
            {groups.length > 0 && (
              <div className="project-tree-head">
                <span className="project-tree-label">项目</span>
                <span className="project-tree-count">{groups.length}</span>
                <button
                  type="button"
                  className="project-tree-toggle"
                  onClick={toggleAllProjects}
                  title={anyProjectOpen ? "折叠全部项目" : "展开全部项目"}
                >
                  {anyProjectOpen ? <ChevronsDownUp size={12} /> : <ChevronsUpDown size={12} />}
                  <span>{anyProjectOpen ? "全部折叠" : "全部展开"}</span>
                </button>
              </div>
            )}
            {groups.map(({ project, pinned: isPinned, total, activeCount, attentionCount, active, archived }) => {
              const isCollapsed = collapsed.has(project.id);
              const archiveOpen = expandedArchives[project.id] ?? false;
              const keys = active.map(entryKey);
              const canReorder = active.length > 1;
              return (
                <div className="project" key={project.id} data-pinned={isPinned || undefined}>
                  <div className="project-row" data-pinned={isPinned || undefined}>
                    <button
                      type="button"
                      className="project-toggle"
                      onClick={() => toggleProject(project.id)}
                      aria-expanded={!isCollapsed}
                      title={
                        project.path +
                        (project.isGitRepo && project.defaultBranch ? "\n默认分支 " + project.defaultBranch : "")
                      }
                    >
                      {isCollapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
                      <span className="project-badge" data-swatch={projectSwatch(project.name || project.id)} aria-hidden="true">
                        {projectInitial(project.name)}
                      </span>
                      <span className="project-name">{project.name}</span>
                      <span className="project-meta">
                        {attentionCount > 0 && (
                          <span className="project-stat" data-tone="waiting" title={attentionCount + " 个任务待处理"}>
                            {attentionCount}
                          </span>
                        )}
                        {activeCount > 0 && (
                          <span className="project-stat" data-tone="active" title={activeCount + " 个任务进行中"}>
                            {activeCount}
                          </span>
                        )}
                        {total > 0 && (
                          <span className="project-count" title={"共 " + total + " 个任务"}>
                            {total}
                          </span>
                        )}
                      </span>
                    </button>
                    <span className="project-actions">
                      <button
                        type="button"
                        className="row-action"
                        title={"在 " + project.path + " 新建任务"}
                        aria-label={"在 " + project.name + " 新建任务"}
                        onClick={() => onNewTask(project.path)}
                      >
                        <Plus size={13} />
                      </button>
                      <button
                        type="button"
                        className="row-action pin-action"
                        data-pinned={isPinned || undefined}
                        aria-pressed={isPinned}
                        title={isPinned ? "取消置顶" : "置顶项目"}
                        aria-label={(isPinned ? "取消置顶 " : "置顶项目 ") + project.name}
                        onClick={() => togglePin(project.id)}
                      >
                        <Pin size={12} className="pin-icon-on" />
                        {isPinned && <PinOff size={12} className="pin-icon-off" />}
                      </button>
                    </span>
                  </div>
                  {!isCollapsed && (
                    <div
                      className="project-threads"
                      onDragLeave={event => {
                        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropTarget(null);
                      }}
                    >
                      {active.map(entry => {
                        const key = entryKey(entry);
                        return (
                          <div
                            className="project-entry"
                            key={key}
                            data-kind={entry.kind}
                            data-dragging={dragging?.key === key || undefined}
                            data-drop={dropTarget?.key === key ? dropTarget.position : undefined}
                            onDragStart={canReorder ? event => startDrag(event, project.id, key) : undefined}
                            onDragOver={canReorder ? event => dragOverEntry(event, project.id, keys, key) : undefined}
                            onDrop={canReorder ? event => dropEntry(event, project.id, keys) : undefined}
                            onDragEnd={canReorder ? endDrag : undefined}
                          >
                            {canReorder && <GripVertical size={11} className="entry-grip" aria-hidden="true" />}
                            {renderProjectEntry(entry, canReorder)}
                          </div>
                        );
                      })}
                      {archived.length > 0 && (
                        <div className="project-archive">
                          <button
                            type="button"
                            className="archive-toggle"
                            aria-expanded={archiveOpen}
                            onClick={() => setExpandedArchives(previous => ({
                              ...previous, [project.id]: !previous[project.id],
                            }))}
                          >
                            {archiveOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                            已归档 ({archived.length})
                          </button>
                          {archiveOpen && archived.map(entry => (
                            <div className="project-entry" key={entryKey(entry)} data-kind={entry.kind}>
                              {renderProjectEntry(entry, false)}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </>
        )}
        {!showActions && orphans.length > 0 && (
          <div className="tree-group">
            <div className="tree-group-label">未归档</div>
            {orphans.map(thread => (
              <ThreadRow
                key={thread.id}
                thread={thread}
                selected={thread.id === selectedThreadId}
                onSelect={() => onSelectThread(thread.id)}
                onRename={title => void onRenameThread(thread.id, title)}
                onDelete={() => void onDeleteThread(thread.id)}
              />
            ))}
          </div>
        )}
          </>
        )}
      </div>

      <button type="button" className="status-strip" onClick={onOpenAutoloop} title="打开中台状态">
        <span className="status-strip-top">
          <span className="status-strip-dot" data-connected={autoloopConnected} />
          <span className="status-strip-main">
            {autoloopConnected ? onlineAgents + " 个模型在线" : "中台未连接"}
          </span>
          <span className="status-strip-link">
            中台
            <ChevronRight size={12} />
          </span>
        </span>
        <span className="status-strip-meta">
          <span>今日 {todayRuns} 次运行</span>
          <span className="status-strip-sep">/</span>
          <span data-tone={connection === "online" ? "ready" : "waiting"}>
            {connection === "online" ? "实时同步中" : "正在重连"}
          </span>
        </span>
      </button>
    </aside>
  );
}
