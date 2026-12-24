import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Dispatch, SetStateAction } from "react";
import { BadgeCheck, CircleAlert, CircleCheck, X } from "lucide-react";
import { Sidebar } from "./components/Sidebar";
import { ComposerView } from "./components/ComposerView";
import { CouncilView } from "./components/CouncilView";
import { ThreadView } from "./components/ThreadView";
import { InspectorDrawer } from "./components/InspectorDrawer";
import { NightShiftComposer } from "./components/NightShiftComposer";
import { NightShiftView } from "./components/NightShiftView";
import { ConfirmProvider, useConfirm } from "./components/ConfirmDialog";
import { VoiceSettingsModal } from "./components/VoiceSettingsModal";
import { api, connectEvents } from "./api";
import { attachVoiceUnlockListeners, enqueueVoiceCue } from "./voice";
import type {
  AutoloopCardAnswer,
  HumanBlockAnswer,
  AutoloopStateResponse,
  CreateNightShiftInput,
  CreateCouncilInput,
  CouncilRecord,
  PromoteCouncilInput,
  CreateThreadInput,
  DiffReviewComment,
  HealthResponse,
  NightShiftRecord,
  ProjectRecord,
  ResumeTarget,
  ReviewFinding,
  ThreadRecord,
  UsageAnalyticsResponse,
  VoiceSettings,
  VoiceSlotId,
  VoicesStateResponse,
} from "./types";
import { managedCardIds } from "./thread-decisions.ts";
import { humanizeCard, readCards } from "./autoloop";
import { diffCommentKey, findingToDiffComment, type InspectorTab, type SidebarFilter } from "./shared";

const EMPTY_REVIEW_COMMENTS: DiffReviewComment[] = [];

type Theme = "dark" | "light";
type Toast = { id: number; message: string; tone: "error" | "success" };
type MainView =
  | { kind: "composer" }
  | { kind: "councilComposer" }
  | { kind: "council"; id: string }
  | { kind: "thread"; id: string }
  | { kind: "nightComposer" }
  | { kind: "nightShift"; id: string };

function upsertById<T extends { id: string }>(list: T[], item: T): T[] {
  const index = list.findIndex(entry => entry.id === item.id);
  if (index === -1) return [item, ...list];
  const next = [...list];
  next[index] = item;
  return next;
}

export function reconcileEntitySnapshot<T extends { id: string }>(
  snapshot: T[], pending: ReadonlyMap<string, T | null>,
): T[] {
  if (!pending.size) return snapshot;
  const byId = new Map(snapshot.map(item => [item.id, item]));
  for (const [id, item] of pending) {
    if (item === null) byId.delete(id);
    else byId.set(id, item);
  }
  return [...byId.values()];
}

type Setter<T> = Dispatch<SetStateAction<T>>;
type ReportError = (error: unknown) => void;

function createRequestChannel<T, R>(
  read: () => Promise<T>, apply: (value: T) => R, setLoading?: (loading: boolean) => void,
) {
  let generation = 0;
  return {
    async refresh(onError?: ReportError, showLoading = false) {
      const request = ++generation;
      if (showLoading) setLoading?.(true);
      try {
        const value = await read();
        if (request === generation) return apply(value);
      } catch (error) {
        if (request === generation) onError?.(error);
      } finally {
        if (request === generation) setLoading?.(false);
      }
    },
    cancelPending() {
      generation++;
      setLoading?.(false);
    },
  };
}

function createEntityChannel<T extends { id: string }>(
  read: () => Promise<T[]>, setList: Setter<T[]>, checkSelection?: (missing: (id: string) => boolean) => void,
) {
  let pending: Map<string, T | null> | null = null;
  const request = createRequestChannel(read, snapshot => {
    const list = reconcileEntitySnapshot(snapshot, pending!);
    pending = null;
    setList(list);
    checkSelection?.(id => !list.some(item => item.id === id));
    return { snapshot, list };
  });
  return {
    refresh(onError?: ReportError) {
      pending = new Map();
      return request.refresh(error => {
        pending = null;
        onError?.(error);
      });
    },
    upsert(item: T) {
      pending?.set(item.id, item);
      setList(previous => upsertById(previous, item));
    },
    remove(ids: string | string[]) {
      const removed = new Set(typeof ids === "string" ? [ids] : ids);
      for (const id of removed) pending?.set(id, null);
      setList(previous => previous.filter(item => !removed.has(item.id)));
      checkSelection?.(id => removed.has(id));
    },
    cancelPending() {
      request.cancelPending();
      pending = null;
    },
  };
}

type SyncApi = Pick<typeof api,
  "projects" | "threads" | "listNightShifts" | "listCouncils" | "health" | "autoloopState" | "usageAnalytics"
>;

export function createAppSyncController(source: SyncApi, ui: {
  setProjects: Setter<ProjectRecord[]>;
  setThreads: Setter<ThreadRecord[]>;
  setNightShifts: Setter<NightShiftRecord[]>;
  setCouncils: Setter<CouncilRecord[]>;
  setView: Setter<MainView>;
  setHealth: (value: HealthResponse) => void;
  setAutoloop: (value: AutoloopStateResponse) => void;
  setAutoloopLoading: (value: boolean) => void;
  setUsage: (value: UsageAnalyticsResponse) => void;
  setUsageLoading: (value: boolean) => void;
  pushToast: (message: string) => void;
}) {
  const composer = { thread: "composer", nightShift: "nightComposer", council: "councilComposer" } as const;
  const checkSelection = (kind: keyof typeof composer) => (missing: (id: string) => boolean) => {
    ui.setView(view => view.kind === kind && missing(view.id) ? { kind: composer[kind] } : view);
  };
  const projects = createEntityChannel(async () => (await source.projects()).projects, ui.setProjects);
  const threads = createEntityChannel(async () => (await source.threads()).threads, ui.setThreads, checkSelection("thread"));
  const nightShifts = createEntityChannel(async () => (await source.listNightShifts()).nightShifts, ui.setNightShifts, checkSelection("nightShift"));
  const councils = createEntityChannel(async () => (await source.listCouncils()).councils, ui.setCouncils, checkSelection("council"));
  const health = createRequestChannel(source.health, ui.setHealth);
  const autoloop = createRequestChannel(source.autoloopState, ui.setAutoloop, ui.setAutoloopLoading);
  const usage = createRequestChannel(source.usageAnalytics, ui.setUsage, ui.setUsageLoading);
  const reportError = (error: unknown) => ui.pushToast(messageOf(error));
  const disconnected = (error: unknown) => ui.setAutoloop({ connected: false, error: messageOf(error) });

  return {
    projects, threads, nightShifts, councils,
    refreshCouncils: () => councils.refresh(reportError),
    loadAll(silent = false) {
      void projects.refresh();
      void threads.refresh();
      void nightShifts.refresh();
      void councils.refresh(reportError);
      void health.refresh(silent ? undefined : () => ui.pushToast("无法连接本地 Remio 服务，请确认 node apps/server/src/server.ts 已启动"));
      void autoloop.refresh();
      void usage.refresh();
    },
    refreshAutoloop(silent = false) {
      void autoloop.refresh(disconnected, !silent);
      void usage.refresh(undefined, !silent);
    },
    refreshAutoloopStateOnly: () => autoloop.refresh(disconnected),
    cancelPending() {
      for (const channel of [projects, threads, nightShifts, councils, health, autoloop, usage]) channel.cancelPending();
    },
  };
}

function readTheme(): Theme {
  try {
    const stored = window.localStorage.getItem("remio.theme");
    if (stored === "light" || stored === "dark") return stored;
  } catch {
    /* storage may be unavailable */
  }
  return "dark";
}

const NARROW_INSPECTOR = "(max-width: 1180px)";

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export default function App() {
  return (
    <ConfirmProvider>
      <Studio />
    </ConfirmProvider>
  );
}

function Studio() {
  const confirm = useConfirm();
  const [theme, setTheme] = useState<Theme>(readTheme);
  const [projects, setProjects] = useState<ProjectRecord[]>([]);
  const [threads, setThreads] = useState<ThreadRecord[]>([]);
  const [councils, setCouncils] = useState<CouncilRecord[]>([]);
  const [nightShifts, setNightShifts] = useState<NightShiftRecord[]>([]);
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [autoloop, setAutoloop] = useState<AutoloopStateResponse | null>(null);
  const [autoloopLoading, setAutoloopLoading] = useState(false);
  const [usage, setUsage] = useState<UsageAnalyticsResponse | null>(null);
  const [usageLoading, setUsageLoading] = useState(false);
  const [voices, setVoices] = useState<VoicesStateResponse | null>(null);
  const [voicesLoading, setVoicesLoading] = useState(false);
  const [voiceModalOpen, setVoiceModalOpen] = useState(false);
  const voiceSettingsRef = useRef<VoiceSettings>({
    enabled: true,
    volume: 0.85,
    fallbackTone: true,
    hostFallback: true,
    disabledSlots: [],
  });
  const autoplayWarnedRef = useRef(false);
  const [connection, setConnection] = useState<"online" | "reconnecting">("reconnecting");
  const [view, setView] = useState<MainView>({ kind: "composer" });
  const selectedThreadId = view.kind === "thread" ? view.id : null;
  const selectedCouncil = view.kind === "council" ? councils.find(item => item.id === view.id) : null;
  const selectedNightShiftId = view.kind === "nightShift" ? view.id : null;
  const [composerPath, setComposerPath] = useState("");
  // The app opens on the composer, where the inspector starts collapsed. Detail pages open it by default
  // on wide screens; below 1180px it is an overlay drawer and stays closed until asked for.
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const detailInspectorRef = useRef<boolean | null>(!window.matchMedia(NARROW_INSPECTOR).matches);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>("diff");
  const [sidebarFilter, setSidebarFilter] = useState<SidebarFilter>("all");
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [sessionBusy, setSessionBusy] = useState(false);
  const sessionBusyRef = useRef(false);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const toastSeq = useRef(0);
  const [settledCardIds, setSettledCardIds] = useState<Set<number>>(() => new Set());
  const [dismissedMergeNotice, setDismissedMergeNotice] = useState<string | null>(null);
  const [diffCommentsByThread, setDiffCommentsByThread] = useState<Record<string, DiffReviewComment[]>>({});
  const [focusedDiffFile, setFocusedDiffFile] = useState<{ threadId: string; path: string; seq: number } | null>(null);
  const [focusedCard, setFocusedCard] = useState<{ cardId: number | null; seq: number } | null>(null);
  const focusSeq = useRef(0);
  const cardRefreshTimerRef = useRef<number | null>(null);

  const pushToast = useCallback((message: string, tone: "error" | "success" = "error") => {
    const id = ++toastSeq.current;
    setToasts(previous => [...previous.slice(-2), { id, message, tone }]);
    window.setTimeout(() => {
      setToasts(previous => previous.filter(toast => toast.id !== id));
    }, 6000);
  }, []);

  const sync = useMemo(() => createAppSyncController(api, {
    setProjects, setThreads, setNightShifts, setCouncils, setView, setHealth,
    setAutoloop, setAutoloopLoading, setUsage, setUsageLoading, pushToast,
  }), [pushToast]);
  const { loadAll, refreshAutoloop, refreshAutoloopStateOnly } = sync;
  const applyThread = sync.threads.upsert;
  const applyNightShift = sync.nightShifts.upsert;
  const applyCouncil = sync.councils.upsert;
  const removeCouncil = sync.councils.remove;

  const refreshVoices = useCallback(async (silent = false) => {
    setVoicesLoading(true);
    try {
      const next = await api.voices();
      voiceSettingsRef.current = next.settings;
      setVoices(next);
    } catch (error) {
      if (!silent) pushToast(messageOf(error));
    } finally {
      setVoicesLoading(false);
    }
  }, [pushToast]);

  const updateVoiceSettings = useCallback(async (patch: Partial<VoiceSettings>) => {
    try {
      const next = await api.updateVoiceSettings(patch);
      voiceSettingsRef.current = next.settings;
      setVoices(next);
    } catch (error) {
      pushToast(messageOf(error));
    }
  }, [pushToast]);

  const uploadVoiceAudio = useCallback(async (slotId: VoiceSlotId, file: File) => {
    try {
      const next = await api.uploadVoiceAudio(slotId, file);
      voiceSettingsRef.current = next.settings;
      setVoices(next);
      const slot = next.slots.find(item => item.id === slotId);
      pushToast("已保存「" + (slot?.label ?? slotId) + "」语音文件", "success");
    } catch (error) {
      pushToast(messageOf(error));
    }
  }, [pushToast]);

  const deleteVoiceAudio = useCallback(async (slotId: VoiceSlotId) => {
    try {
      const next = await api.deleteVoiceAudio(slotId);
      voiceSettingsRef.current = next.settings;
      setVoices(next);
      const slot = next.slots.find(item => item.id === slotId);
      pushToast("已清除「" + (slot?.label ?? slotId) + "」自定义语音", "success");
    } catch (error) {
      pushToast(messageOf(error));
    }
  }, [pushToast]);

  const playVoiceOnHost = useCallback(async (slotId: VoiceSlotId) => {
    try {
      await api.playVoiceOnHost(slotId);
    } catch (error) {
      pushToast(messageOf(error));
    }
  }, [pushToast]);

  useEffect(() => attachVoiceUnlockListeners(), []);

  useEffect(() => {
    void refreshVoices(true);
  }, [refreshVoices]);

  useEffect(() => {
    if (voiceModalOpen) void refreshVoices(true);
  }, [voiceModalOpen, refreshVoices]);

  const scheduleAutoloopCardRefresh = useCallback(() => {
    if (cardRefreshTimerRef.current !== null) {
      window.clearTimeout(cardRefreshTimerRef.current);
    }
    cardRefreshTimerRef.current = window.setTimeout(() => {
      cardRefreshTimerRef.current = null;
      void refreshAutoloopStateOnly();
    }, 120);
  }, [refreshAutoloopStateOnly]);

  useEffect(() => {
    return () => {
      if (cardRefreshTimerRef.current !== null) {
        window.clearTimeout(cardRefreshTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    let sawDisconnect = false;
    loadAll();
    const disconnect = connectEvents({
      onCouncil: applyCouncil,
      onCouncilDeleted: removeCouncil,
      onThread: thread => {
        applyThread(thread);
        if (
          thread.pendingCardId !== null ||
          thread.status === "awaiting_approval" ||
          thread.status === "blocked_on_human"
        ) {
          scheduleAutoloopCardRefresh();
        }
      },
      onThreadDeleted: sync.threads.remove,
      onProject: sync.projects.upsert,
      onNightShift: applyNightShift,
      onNightShiftDeleted: sync.nightShifts.remove,
      onAutoloopUpdated: () => scheduleAutoloopCardRefresh(),
      onVoiceCue: cue => {
        enqueueVoiceCue(cue, voiceSettingsRef.current, blockedCue => {
          if (blockedCue.audioUrl) {
            void api.playVoiceOnHost(blockedCue.slot).catch(() => {
              if (autoplayWarnedRef.current) return;
              autoplayWarnedRef.current = true;
              pushToast("浏览器拦截了自动语音播报，点任意位置或开启「由本机直接播报」即可");
            });
            return;
          }
          if (autoplayWarnedRef.current) return;
          autoplayWarnedRef.current = true;
          pushToast("浏览器拦截了自动语音播报，点任意位置或左上角喇叭即可解锁");
        });
      },
      onStatus: connected => {
        setConnection(connected ? "online" : "reconnecting");
        if (!connected) {
          sawDisconnect = true;
        } else if (sawDisconnect) {
          sawDisconnect = false;
          loadAll(true);
        } else {
          void sync.refreshCouncils();
        }
      },
    });
    return () => {
      disconnect();
      sync.cancelPending();
    };
  }, [sync, loadAll, scheduleAutoloopCardRefresh, applyThread, applyNightShift, applyCouncil, removeCouncil]);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    document.documentElement.style.colorScheme = theme;
    try {
      window.localStorage.setItem("remio.theme", theme);
    } catch {
      /* ignore */
    }
  }, [theme]);

  useEffect(() => {
    const timer = window.setInterval(() => void refreshAutoloop(true), 45000);
    return () => window.clearInterval(timer);
  }, [refreshAutoloop]);

  const selectedThread = useMemo(
    () => threads.find(thread => thread.id === selectedThreadId) ?? null,
    [threads, selectedThreadId],
  );

  const selectedNightShift = useMemo(
    () => nightShifts.find(shift => shift.id === selectedNightShiftId) ?? null,
    [nightShifts, selectedNightShiftId],
  );

  const selectedThreadNightShift = useMemo(
    () => (selectedThread?.nightShiftId ? nightShifts.find(shift => shift.id === selectedThread.nightShiftId) ?? null : null),
    [nightShifts, selectedThread],
  );

  const selectedThreadCards = useMemo(() => {
    if (!selectedThread) return [];
    const adoptedCardIds = managedCardIds(selectedThread);
    return readCards(autoloop?.state)
      .filter(card => card.id === null || (!settledCardIds.has(card.id) && !adoptedCardIds.has(card.id)))
      .map(card => ({ card, readable: humanizeCard(card, threads, projects) }))
      .filter(item => item.readable.sourceThreadId === selectedThread.id);
  }, [autoloop, threads, projects, selectedThread, settledCardIds]);

  const postMergeNotice = useMemo(() => {
    if (selectedThread) {
      for (let index = selectedThread.timeline.length - 1; index >= 0; index--) {
        const event = selectedThread.timeline[index];
        if (event.postMergeNotice) return event.postMergeNotice;
      }
      return null;
    }
    return selectedNightShift?.postMergeNotice ?? null;
  }, [selectedThread, selectedNightShift]);

  useEffect(() => {
    setDismissedMergeNotice(null);
  }, [selectedThreadId, selectedNightShiftId]);

  useEffect(() => {
    const active = new Set(
      readCards(autoloop?.state)
        .map(card => card.id)
        .filter((id): id is number => id !== null),
    );
    setSettledCardIds(previous => {
      if (previous.size === 0) return previous;
      let changed = false;
      const next = new Set<number>();
      for (const id of previous) {
        if (active.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : previous;
    });
  }, [autoloop]);

  const createThread = async (input: CreateThreadInput) => {
    try {
      const result = await api.createThread(input);
      applyThread(result.thread);
      setView({ kind: "thread", id: result.thread.id });
      setSidebarOpen(false);
      pushToast("任务已发起，Neon 正在规划", "success");
    } catch (error) {
      throw error;
    }
  };

  const createNightShift = async (input: CreateNightShiftInput) => {
    const result = await api.createNightShift(input);
    applyNightShift(result.nightShift);
    setView({ kind: "nightShift", id: result.nightShift.id });
    setSidebarOpen(false);
    pushToast(
      result.nightShift.status === "planning" ? "过夜批次已创建，Neon 正在拆解队列" : "过夜批次已创建",
      "success",
    );
  };

  const renameNightShift = async (id: string, title: string) => {
    const trimmed = title.trim();
    if (!trimmed) return;
    try {
      const result = await api.updateNightShift(id, { title: trimmed });
      applyNightShift(result.nightShift);
      pushToast("过夜批次名称已更新", "success");
    } catch (error) {
      pushToast(messageOf(error));
    }
  };

  const deleteNightShift = async (id: string) => {
    const target = nightShifts.find(item => item.id === id);
    const ok = await confirm({
      title: "删除过夜记录「" + (target?.title ?? "未命名") + "」？",
      message:
        target?.status === "merged"
          ? "已合并的任务保留在项目历史中。失败和已丢弃的尝试及其残留工作树会一并删除。"
          : "若仍在运行会先暂停。未合并的集成分支、失败和已丢弃的尝试及其残留工作树会一并删除，无法恢复。",
      confirmLabel: "删除记录",
    });
    if (!ok) return;
    try {
      await api.deleteNightShift(id);
      sync.nightShifts.remove(id);
      pushToast("过夜记录已删除", "success");
    } catch (error) {
      pushToast(messageOf(error));
    }
  };

  const approve = async (id: string, revisionNote?: string) => {
    try {
      const result = await api.approve(id, revisionNote);
      if (selectedThread?.id === id) managedCardIds(selectedThread).forEach(handleCardSettled);
      applyThread(result.thread);
    } catch (error) {
      pushToast(messageOf(error));
    }
  };

  const answer = async (id: string, payload: HumanBlockAnswer) => {
    const result = await api.answer(id, payload);
    if (selectedThread?.id === id) managedCardIds(selectedThread).forEach(handleCardSettled);
    applyThread(result.thread);
  };

  const resume = async (id: string, options: { allowRestart?: boolean; targetStage?: ResumeTarget; referenceDirs?: string[] } = {}) => {
    try {
      const result = await api.resume(id, options);
      applyThread(result.thread);
      pushToast(
        options.targetStage === "verifying"
          ? "已从当前代码直接进入验收"
          : options.allowRestart
            ? "任务已重新启动"
            : "已从中断阶段恢复执行",
        "success",
      );
    } catch (error) {
      pushToast(messageOf(error));
    }
  };

  const retryNightShiftItem = async (shiftId: string, itemId: string) => {
    try {
      const result = await api.retryNightShiftItem(shiftId, itemId, { reuseThread: true });
      applyNightShift(result.nightShift);
      setView({ kind: "nightShift", id: shiftId });
      setSidebarOpen(false);
      pushToast("已重置该子任务并重新启动过夜队列", "success");
    } catch (error) {
      pushToast(messageOf(error));
    }
  };

  const cancel = async (id: string) => {
    try {
      const result = await api.cancel(id);
      applyThread(result.thread);
    } catch (error) {
      pushToast(messageOf(error));
    }
  };

  const discard = async (id: string) => {
    try {
      const result = await api.discard(id);
      applyThread(result.thread);
      pushToast("任务已丢弃", "success");
    } catch (error) {
      pushToast(messageOf(error));
    }
  };

  const renameThread = async (id: string, title: string) => {
    const trimmed = title.trim();
    if (!trimmed) return;
    try {
      const result = await api.renameThread(id, trimmed);
      applyThread(result.thread);
      pushToast("对话名称已更新", "success");
    } catch (error) {
      pushToast(messageOf(error));
    }
  };

  const deleteThread = async (id: string) => {
    const target = threads.find(item => item.id === id);
    const ok = await confirm({
      title: "删除任务「" + (target?.title || target?.prompt || "未命名") + "」？",
      message:
        target?.status === "merged"
          ? "这条任务已合并，已合入主分支的代码不受影响。"
          : target?.status === "failed" || target?.status === "discarded"
            ? "这是一条历史记录，如有残留的 worktree 分支也会一并清理。"
            : "若仍在运行会先停止，未合并的 worktree 分支与改动会一并清理，无法恢复。",
      confirmLabel: "删除记录",
    });
    if (!ok) return;
    try {
      await api.deleteThread(id);
      sync.threads.remove(id);
      pushToast("任务记录已删除", "success");
    } catch (error) {
      pushToast(messageOf(error));
    }
  };

  const pruneOrphanAttempts = async (shiftId: string, ids: string[]) => {
    const ok = await confirm({
      title: "清理该批次的 " + ids.length + " 条历史尝试？",
      message: "将删除这些失败或已丢弃的任务记录及其残留工作树。",
      confirmLabel: "清理历史尝试",
    });
    if (!ok) return;
    try {
      const [shifts, current] = await Promise.all([
        sync.nightShifts.refresh(error => pushToast(messageOf(error))),
        api.threads(),
      ]);
      const isParent = (shift: NightShiftRecord) => shift.id === shiftId;
      if (!shifts || shifts.snapshot.some(isParent) || shifts.list.some(isParent)) return;
      const selected = new Set(ids);
      let removed = 0;
      for (const thread of current.threads) {
        if (!selected.has(thread.id) || thread.nightShiftId !== shiftId ||
            (thread.status !== "failed" && thread.status !== "discarded")) continue;
        await api.deleteThread(thread.id);
        sync.threads.remove(thread.id);
        removed++;
      }
      pushToast("已清理 " + removed + " 条历史尝试", "success");
    } catch (error) {
      pushToast(messageOf(error));
    }
  };

  const selectThread = (id: string) => {
    setView({ kind: "thread", id });
    setSidebarOpen(false);
  };

  const selectNightShift = (id: string) => {
    setView({ kind: "nightShift", id });
    setInspectorTab(current => (current === "proofs" ? "diff" : current));
    setSidebarOpen(false);
  };

  const startNewTask = (path?: string) => {
    setView({ kind: "composer" });
    if (path) setComposerPath(path);
    setSidebarOpen(false);
  };

  const startNightShift = () => {
    setView({ kind: "nightComposer" });
    setSidebarOpen(false);
  };

  const selectCouncil = (id: string) => {
    setView({ kind: "council", id });
    setSidebarOpen(false);
  };

  const createCouncil = async (input: CreateCouncilInput) => {
    const { council } = await api.createCouncil(input);
    applyCouncil(council);
    selectCouncil(council.id);
  };

  const promoteCouncil = async (id: string, kind: PromoteCouncilInput["kind"]) => {
    const result = await api.promoteCouncil(id, { kind });
    applyCouncil(result.council);
    if ("thread" in result) applyThread(result.thread);
    else applyNightShift(result.nightShift);
  };

  const deleteCouncil = async (record: CouncilRecord) => {
    if (!await confirm({ title: "删除刺探「" + record.title + "」？",
      message: "将删除本次记录与刺探输出，运行中的刺探会停止。", confirmLabel: "删除刺探" })) return;
    try {
      await api.deleteCouncil(record.id);
      removeCouncil(record.id);
    } catch (error) {
      pushToast(messageOf(error));
    }
  };

  const openInspectorTab = (tab: InspectorTab) => {
    setInspectorTab(tab);
    setInspectorOpen(true);
    setSidebarOpen(false);
    // An explicit open wins over the state saved when entering the composer.
    detailInspectorRef.current = null;
  };

  const handleCardSettled = useCallback((cardId: number) => {
    setSettledCardIds(previous => {
      if (previous.has(cardId)) return previous;
      const next = new Set(previous);
      next.add(cardId);
      return next;
    });
    setAutoloop(previous => {
      if (!previous?.state || !Array.isArray(previous.state.cards)) return previous;
      return {
        ...previous,
        state: {
          ...previous.state,
          cards: previous.state.cards.filter(raw => {
            if (!raw || typeof raw !== "object") return true;
            const rec = raw as Record<string, unknown>;
            const id = rec.id ?? rec.cardId ?? rec.card_id;
            return id !== cardId;
          }),
        },
      };
    });
  }, []);

  const answerAutoloopCard = useCallback(
    async (cardId: number, payload: AutoloopCardAnswer) => {
      await api.answerAutoloopCard(cardId, payload);
      handleCardSettled(cardId);
      void refreshAutoloopStateOnly();
    },
    [handleCardSettled, refreshAutoloopStateOnly],
  );

  const runSessionAction = async (action: () => Promise<void>) => {
    if (sessionBusyRef.current) return;
    sessionBusyRef.current = true;
    setSessionBusy(true);
    try {
      await action();
    } catch (error) {
      pushToast(messageOf(error) || "整理会话失败，请稍后重试");
    } finally {
      sessionBusyRef.current = false;
      setSessionBusy(false);
    }
  };

  const syncExternalMerges = () => runSessionAction(async () => {
    const { syncedIds, errors } = await api.syncExternalMerges();
    const synced = syncedIds.length;
    const errorCount = errors.reduce((total, error) => total + (error.count ?? 1), 0);
    // S1 records a successful sync only after cleaning up its worktree.
    const summary = "已同步 " + synced + " 个分支，释放 " + synced + " 个工作树";
    if (errorCount) {
      pushToast(summary + "，" + errorCount + " 个任务出错");
    } else {
      pushToast(synced ? summary : "没有可同步的外部合并，释放 0 个工作树", "success");
    }
    if (synced || errorCount) await sync.threads.refresh(error => pushToast(messageOf(error)));
  });

  const pruneFailedThreads = () => runSessionAction(async () => {
    const failedCount = threads.filter(thread => thread.status === "failed").length;
    if (!failedCount) return;
    const ok = await confirm({
      title: "清理 " + failedCount + " 条失败尝试？",
      message: "会删除失败任务的历史记录，并清理残留的 worktree。已合并、待合并和运行中的任务不受影响。",
      confirmLabel: "清理失败尝试",
    });
    if (!ok) return;
    const result = await api.pruneFailedThreads();
    sync.threads.remove(result.removedIds);
    pushToast("已清理 " + result.removedCount + " 条失败尝试", "success");
  });

  const pruneMergedHistory = () => runSessionAction(async () => {
    const options = { includeMergedThreads: true, includeMergedNightShifts: true, includeFailedThreads: false };
    const preview = await api.pruneStaleSessions({ ...options, dryRun: true });
    const threadCount = preview.removedThreadIds.length;
    const shiftCount = preview.removedNightShiftIds.length;
    const total = threadCount + shiftCount;
    if (!total) {
      pushToast("没有可清理的已合并或已丢弃记录", "success");
      return;
    }
    const ok = await confirm({
      title: "清理 " + total + " 条历史记录？",
      message: "将从所有项目中删除已合并或已丢弃的 " + threadCount + " 条任务记录和 " + shiftCount +
        " 个过夜批次，无法恢复。不会删除运行中或待合并的任务、失败尝试和盲写刺探记录。",
      confirmLabel: "清理已合并历史",
    });
    if (!ok) return;
    const result = await api.pruneStaleSessions({ ...options, dryRun: false });
    sync.threads.remove(result.removedThreadIds);
    sync.nightShifts.remove(result.removedNightShiftIds);
    pushToast("已清理 " + result.removedThreadIds.length + " 条任务记录和 " +
      result.removedNightShiftIds.length + " 个过夜批次", "success");
    const reportError = (error: unknown) => pushToast(messageOf(error));
    await Promise.all([sync.threads.refresh(reportError), sync.nightShifts.refresh(reportError)]);
  });

  const openAutoloopCard = useCallback((cardId: number | null, sourceThreadId: string | null) => {
    if (sourceThreadId) {
      setView({ kind: "thread", id: sourceThreadId });
    }
    setInspectorTab("autoloop");
    setInspectorOpen(true);
    setSidebarOpen(false);
    detailInspectorRef.current = null;
    setFocusedCard({ cardId, seq: ++focusSeq.current });
  }, []);

  const changeReviewComments = useCallback(
    (threadId: string, updater: (previous: DiffReviewComment[]) => DiffReviewComment[]) => {
      setDiffCommentsByThread(previous => {
        const current = previous[threadId] ?? EMPTY_REVIEW_COMMENTS;
        const next = updater(current);
        if (next.length === 0) {
          if (!(threadId in previous)) return previous;
          const copy = { ...previous };
          delete copy[threadId];
          return copy;
        }
        return { ...previous, [threadId]: next };
      });
    },
    [],
  );

  const quoteReviewFindings = useCallback(
    (threadId: string, findings: ReviewFinding[]) => {
      const converted = findings.map(findingToDiffComment);
      if (!converted.length) return;
      setDiffCommentsByThread(previous => {
        const list = [...(previous[threadId] ?? [])];
        for (const item of converted) {
          const key = diffCommentKey(item);
          const index = list.findIndex(existing => diffCommentKey(existing) === key);
          if (index < 0) list.push(item);
          else list[index] = item;
        }
        return { ...previous, [threadId]: list };
      });
      setInspectorTab("diff");
      setInspectorOpen(true);
      setSidebarOpen(false);
      detailInspectorRef.current = null;
      const targetFile = converted.find(item => item.file && item.file !== ".")?.file;
      if (targetFile) {
        setFocusedDiffFile({ threadId, path: targetFile, seq: ++focusSeq.current });
      }
      pushToast(
        converted.length === 1
          ? "已引用红队建议到右侧 Diff 批注"
          : "已引用 " + converted.length + " 条红队建议到右侧 Diff 批注",
        "success",
      );
    },
    [pushToast],
  );

  const openSidebar = useCallback(() => setSidebarOpen(true), []);

  // The composer pages start with the inspector collapsed to keep the stage focused; the user can still
  // open it explicitly there. Leaving the composer restores whatever state the detail pages had before.
  const onComposer = !selectedThread && !selectedNightShift;
  useEffect(() => {
    if (onComposer) {
      setInspectorOpen(previous => {
        if (detailInspectorRef.current === null) detailInspectorRef.current = previous;
        return false;
      });
    } else if (detailInspectorRef.current !== null) {
      setInspectorOpen(detailInspectorRef.current);
      detailInspectorRef.current = null;
    }
  }, [onComposer]);

  // Esc dismisses whichever overlay drawer is open on narrow screens.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (sidebarOpen) setSidebarOpen(false);
      else if (inspectorOpen && window.matchMedia(NARROW_INSPECTOR).matches) setInspectorOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [sidebarOpen, inspectorOpen]);

  return (
    <div className="app">
      <Sidebar
        projects={projects}
        threads={threads}
        nightShifts={nightShifts}
        councils={councils}
        selectedCouncilId={selectedCouncil?.id}
        onSelectCouncil={selectCouncil}
        onNewCouncil={() => { setView({ kind: "councilComposer" }); setSidebarOpen(false); }}
        onDeleteCouncil={deleteCouncil}
        selectedThreadId={selectedThreadId}
        selectedNightShiftId={selectedNightShiftId}
        health={health}
        autoloop={autoloop}
        connection={connection}
        filter={sidebarFilter}
        theme={theme}
        open={sidebarOpen}
        onChangeFilter={setSidebarFilter}
        onRequestOpen={openSidebar}
        onSelectThread={selectThread}
        onRenameThread={renameThread}
        onDeleteThread={deleteThread}
        onPruneOrphanAttempts={pruneOrphanAttempts}
        onNewTask={startNewTask}
        onSelectNightShift={selectNightShift}
        onRenameNightShift={renameNightShift}
        onDeleteNightShift={deleteNightShift}
        onNewNightShift={startNightShift}
        onOpenAutoloop={() => openInspectorTab("autoloop")}
        onOpenAutoloopCard={openAutoloopCard}
        sessionBusy={sessionBusy}
        onSyncExternalMerges={syncExternalMerges}
        onPruneFailed={pruneFailedThreads}
        onPruneMergedHistory={pruneMergedHistory}
        onToggleTheme={() => setTheme(previous => (previous === "dark" ? "light" : "dark"))}
        voiceEnabled={voices?.settings.enabled ?? true}
        voiceConfiguredCount={voices?.slots.filter(slot => slot.hasFile).length ?? 0}
        voiceTotalCount={voices?.slots.length ?? 7}
        onOpenVoiceSettings={() => setVoiceModalOpen(true)}
      />

      {sidebarOpen && (
        <button type="button" className="backdrop" aria-label="关闭侧栏" onClick={() => setSidebarOpen(false)} />
      )}

      <main className="main">
        {postMergeNotice && dismissedMergeNotice !== postMergeNotice.message && (
          <div className="banner emerald post-merge-banner" role="status">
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
                <button
                  type="button"
                  className="icon-btn"
                  aria-label="关闭合并提示"
                  onClick={() => setDismissedMergeNotice(postMergeNotice.message)}
                >
                  <X size={12} />
                </button>
              </div>
            </div>
          </div>
        )}
        {selectedThread ? (
          <ThreadView
            key={selectedThread.id}
            thread={selectedThread}
            parentNightShift={selectedThreadNightShift}
            inspectorOpen={inspectorOpen}
            onApprove={approve}
            onAnswer={answer}
            onResume={resume}
            onRetryNightShiftItem={retryNightShiftItem}
            onOpenNightShift={selectNightShift}
            onSelectThread={selectThread}
            onCancel={cancel}
            onDiscard={discard}
            onRename={renameThread}
            onDelete={deleteThread}
            onToggleInspector={() => setInspectorOpen(previous => !previous)}
            onOpenInspectorTab={openInspectorTab}
            onOpenSidebar={() => setSidebarOpen(true)}
            quotedComments={diffCommentsByThread[selectedThread.id] ?? EMPTY_REVIEW_COMMENTS}
            onQuoteFindings={findings => quoteReviewFindings(selectedThread.id, findings)}
            relatedCards={selectedThreadCards}
            onAnswerCard={answerAutoloopCard}
            onThreadUpdated={applyThread}
            onError={message => pushToast(message)}
          />
        ) : selectedCouncil ? (
          <CouncilView key={selectedCouncil.id} record={selectedCouncil}
            projectName={projects.find(project => project.id === selectedCouncil.projectId)?.name ?? selectedCouncil.projectId}
            onDelete={() => void deleteCouncil(selectedCouncil)} onUpdated={applyCouncil}
            onPromote={kind => promoteCouncil(selectedCouncil.id, kind)}
            onThread={selectThread} onNightShift={selectNightShift} onOpenSidebar={openSidebar} />
        ) : selectedNightShift ? (
          <NightShiftView
            key={selectedNightShift.id}
            shift={selectedNightShift}
            inspectorOpen={inspectorOpen}
            onUpdated={applyNightShift}
            onRename={renameNightShift}
            onDelete={deleteNightShift}
            onOpenThread={selectThread}
            onError={message => pushToast(message)}
            onToggleInspector={() => setInspectorOpen(previous => !previous)}
            onOpenSidebar={() => setSidebarOpen(true)}
          />
        ) : view.kind === "nightComposer" || view.kind === "nightShift" ? (
          <NightShiftComposer
            projects={projects}
            initialPath={composerPath}
            onSubmit={createNightShift}
            onOpenSidebar={() => setSidebarOpen(true)}
          />
        ) : (
          <ComposerView
            councilMode={view.kind === "councilComposer"}
            onModeChange={council => setView({ kind: council ? "councilComposer" : "composer" })}
            onCouncil={createCouncil}
            projects={projects}
            initialPath={composerPath}
            onSubmit={createThread}
            onOpenSidebar={() => setSidebarOpen(true)}
          />
        )}
      </main>

      <InspectorDrawer
        thread={selectedThread}
        nightShift={selectedNightShift}
        parentNightShift={selectedThreadNightShift}
        threads={threads}
        projects={projects}
        open={inspectorOpen}
        tab={inspectorTab}
        onChangeTab={setInspectorTab}
        onClose={() => setInspectorOpen(false)}
        onThreadUpdated={applyThread}
        onNightShiftUpdated={applyNightShift}
        onOpenThread={selectThread}
        onError={message => pushToast(message)}
        reviewComments={selectedThread ? (diffCommentsByThread[selectedThread.id] ?? EMPTY_REVIEW_COMMENTS) : EMPTY_REVIEW_COMMENTS}
        focusedDiffFile={selectedThread && focusedDiffFile?.threadId === selectedThread.id ? focusedDiffFile : null}
        focusedCard={focusedCard}
        onChangeReviewComments={changeReviewComments}
        autoloop={autoloop}
        autoloopLoading={autoloopLoading}
        usage={usage}
        usageLoading={usageLoading}
        onRefreshAutoloop={() => void refreshAutoloop()}
        onCardSettled={handleCardSettled}
        onAnswerCard={answerAutoloopCard}
        settledCardIds={settledCardIds}
      />

      {inspectorOpen && (
        <button
          type="button"
          className="inspector-backdrop"
          aria-label="关闭检查器"
          onClick={() => setInspectorOpen(false)}
        />
      )}

      <VoiceSettingsModal
        open={voiceModalOpen}
        voices={voices}
        loading={voicesLoading}
        onClose={() => setVoiceModalOpen(false)}
        onRefresh={() => refreshVoices(false)}
        onUpdateSettings={updateVoiceSettings}
        onUploadAudio={uploadVoiceAudio}
        onDeleteAudio={deleteVoiceAudio}
        onPlayHostAudio={playVoiceOnHost}
        onNotify={pushToast}
      />

      <div className="toast-stack" role="status" aria-live="polite">
        {toasts.map(toast => (
          <div className="toast" data-tone={toast.tone} key={toast.id}>
            <span className="toast-icon">
              {toast.tone === "error" ? <CircleAlert size={14} /> : <CircleCheck size={14} />}
            </span>
            <span className="toast-message">{toast.message}</span>
            <button
              type="button"
              className="toast-close"
              onClick={() => setToasts(previous => previous.filter(item => item.id !== toast.id))}
              aria-label="关闭提示"
            >
              <X size={13} />
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}
