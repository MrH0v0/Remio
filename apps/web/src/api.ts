import type {
  CouncilRecord,
  CouncilFeedback,
  CreateCouncilInput,
  PromoteCouncilInput,
  AutoloopCardAnswer,
  HumanBlockAnswer,
  AutoloopStateResponse,
  CardExplanation,
  CreateNightShiftInput,
  CreateThreadInput,
  DiffReviewComment,
  DirtyMergeStrategy,
  HealthResponse,
  MergePreflightResult,
  MergeResponse,
  NightShiftItemExplanation,
  NightShiftItemRewriteProposal,
  NightShiftMergeResponse,
  NightShiftRecord,
  NightShiftReportResponse,
  PruneFailedResult,
  ProjectRecord,
  ResumeTarget,
  ThreadRecord,
  UpdateNightShiftInput,
  UsageAnalyticsResponse,
  VoiceCueEvent,
  VoiceSettings,
  VoiceSlotId,
  VoicesStateResponse,
  WorktreeDiffSummary,
} from "./types";

export interface SyncExternalMergesResult {
  syncedIds: string[];
  skippedIds: string[];
  errors: { threadId: string; message: string; count?: number; otherThreadIds?: string[] }[];
}

export interface PruneStaleSessionsInput {
  projectId?: string;
  olderThanHours?: number;
  includeMergedThreads?: boolean;
  includeMergedNightShifts?: boolean;
  includeFailedThreads?: boolean;
  dryRun?: boolean;
}

export interface PruneStaleSessionsResult {
  dryRun: boolean;
  removedThreadIds: string[];
  removedNightShiftIds: string[];
  skippedCount: number;
}

function sessionProjectId(projectId?: string) {
  return typeof projectId === "string" ? projectId.trim() || undefined : undefined;
}

function nightShiftPath(id: string, action?: string): string {
  return "/api/night-shifts/" + encodeURIComponent(id) + (action ? "/" + action : "");
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    ...init,
    headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) },
  });
  const raw = await response.text();
  let body: unknown = null;
  if (raw) {
    try {
      body = JSON.parse(raw);
    } catch {
      body = raw;
    }
  }
  if (!response.ok) {
    const message =
      body && typeof body === "object" && "error" in body && typeof body.error === "string"
        ? body.error
        : "请求失败（HTTP " + response.status + "）";
    throw new Error(message);
  }
  return body as T;
}

function post<T>(path: string, payload: unknown = {}): Promise<T> {
  return request<T>(path, { method: "POST", body: JSON.stringify(payload) });
}

export const api = {
  listCouncils: (projectId?: string) => request<{ councils: CouncilRecord[] }>(
    "/api/councils" + (projectId ? "?projectId=" + encodeURIComponent(projectId) : ""),
  ),
  createCouncil: (input: CreateCouncilInput) => post<{ council: CouncilRecord }>("/api/councils", input),
  getCouncil: (id: string) => request<{ council: CouncilRecord }>("/api/councils/" + encodeURIComponent(id)),
  deleteCouncil: (id: string) => request<{ ok: true }>("/api/councils/" + encodeURIComponent(id), { method: "DELETE" }),
  submitCouncilFeedback: (id: string, input: Omit<CouncilFeedback, "updatedAt">) =>
    post<{ council: CouncilRecord }>("/api/councils/" + encodeURIComponent(id) + "/feedback", input),
  promoteCouncil: (id: string, input: PromoteCouncilInput) =>
    post<{ council: CouncilRecord } & ({ thread: ThreadRecord } | { nightShift: NightShiftRecord })>(
      "/api/councils/" + encodeURIComponent(id) + "/promote", input,
    ),
  health: () => request<HealthResponse>("/api/health"),
  projects: () => request<{ projects: ProjectRecord[] }>("/api/projects"),
  threads: () => request<{ threads: ThreadRecord[] }>("/api/threads"),
  thread: (id: string) => request<{ thread: ThreadRecord }>("/api/threads/" + encodeURIComponent(id)),
  createThread: (input: CreateThreadInput) => post<{ thread: ThreadRecord }>("/api/threads", input),
  approve: (id: string, revisionNote?: string) =>
    post<{ thread: ThreadRecord }>("/api/threads/" + encodeURIComponent(id) + "/approve", { revisionNote }),
  answer: (id: string, payload: HumanBlockAnswer) =>
    post<{ thread: ThreadRecord }>("/api/threads/" + encodeURIComponent(id) + "/answer", payload),
  explainThreadDecision: (id: string, force = false) =>
    post<{ explanation: CardExplanation }>("/api/threads/" + encodeURIComponent(id) + "/explain-decision", { force }),
  resume: (id: string, options: { allowRestart?: boolean; targetStage?: ResumeTarget; referenceDirs?: string[] } = {}) =>
    post<{ thread: ThreadRecord }>("/api/threads/" + encodeURIComponent(id) + "/resume", options),
  cancel: (id: string) => post<{ thread: ThreadRecord }>("/api/threads/" + encodeURIComponent(id) + "/cancel"),
  diff: (id: string) =>
    request<{ diff: WorktreeDiffSummary | null }>("/api/threads/" + encodeURIComponent(id) + "/diff"),
  reviseThread: (id: string, payload: { comments: DiffReviewComment[]; summaryNote?: string }) =>
    post<{ thread: ThreadRecord }>("/api/threads/" + encodeURIComponent(id) + "/revise", payload),
  mergePreflight: (id: string) =>
    request<{ preflight: MergePreflightResult }>("/api/threads/" + encodeURIComponent(id) + "/merge-preflight"),
  syncMerge: (id: string, options: { cleanupWorktree?: boolean } = {}) =>
    post<{ thread: ThreadRecord }>("/api/threads/" + encodeURIComponent(id) + "/sync-merge", options),
  syncExternalMerges: (projectId?: string) =>
    post<SyncExternalMergesResult>("/api/threads/sync-external-merges", { projectId: sessionProjectId(projectId) }),
  pruneStaleSessions: (input: PruneStaleSessionsInput = {}) =>
    post<PruneStaleSessionsResult>("/api/sessions/prune-stale", {
      projectId: sessionProjectId(input.projectId),
      olderThanHours: input.olderThanHours,
      includeMergedThreads: input.includeMergedThreads,
      includeMergedNightShifts: input.includeMergedNightShifts,
      includeFailedThreads: input.includeFailedThreads,
      dryRun: input.dryRun,
    }),
  merge: (
    id: string,
    options: { commitMessage?: string; dirtyStrategy?: DirtyMergeStrategy; precommitMessage?: string } = {},
  ) => post<MergeResponse>("/api/threads/" + encodeURIComponent(id) + "/merge", options),
  pruneFailedThreads: (projectId?: string) =>
    post<PruneFailedResult>("/api/threads/prune-failed", projectId ? { projectId } : {}),
  discard: (id: string) => post<{ thread: ThreadRecord }>("/api/threads/" + encodeURIComponent(id) + "/discard"),
  renameThread: (id: string, title: string) =>
    request<{ thread: ThreadRecord }>("/api/threads/" + encodeURIComponent(id), {
      method: "PATCH",
      body: JSON.stringify({ title }),
    }),
  deleteThread: (id: string) =>
    request<{ deleted: boolean; id: string }>("/api/threads/" + encodeURIComponent(id), { method: "DELETE" }),
  autoloopState: () => request<AutoloopStateResponse>("/api/autoloop/state"),
  usageAnalytics: () => request<UsageAnalyticsResponse>("/api/usage"),
  voices: () => request<VoicesStateResponse>("/api/voices"),
  updateVoiceSettings: (patch: Partial<VoiceSettings>) =>
    request<VoicesStateResponse>("/api/voices/settings", {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  uploadVoiceAudio: async (slotId: VoiceSlotId, file: File): Promise<VoicesStateResponse> => {
    const response = await fetch("/api/voices/" + encodeURIComponent(slotId) + "/audio", {
      method: "PUT",
      headers: {
        "Content-Type": file.type || "application/octet-stream",
        "X-Audio-Filename": encodeURIComponent(file.name),
      },
      body: file,
    });
    const raw = await response.text();
    let body: unknown = null;
    if (raw) {
      try {
        body = JSON.parse(raw);
      } catch {
        body = raw;
      }
    }
    if (!response.ok) {
      const message =
        body && typeof body === "object" && "error" in body && typeof body.error === "string"
          ? body.error
          : "上传语音失败（HTTP " + response.status + "）";
      throw new Error(message);
    }
    return body as VoicesStateResponse;
  },
  deleteVoiceAudio: (slotId: VoiceSlotId) =>
    request<VoicesStateResponse>("/api/voices/" + encodeURIComponent(slotId) + "/audio", { method: "DELETE" }),
  playVoiceOnHost: (slotId: VoiceSlotId) =>
    post<{ played: boolean; slot: VoiceSlotId }>("/api/voices/" + encodeURIComponent(slotId) + "/play"),
  answerAutoloopCard: (cardId: number, payload: AutoloopCardAnswer) =>
    post<{ result: Record<string, unknown> }>("/api/autoloop/cards/" + cardId + "/answer", payload),
  explainAutoloopCard: (
    cardId: number,
    payload: {
      title?: string;
      text: string;
      options?: string[];
      stageLabel?: string;
      decisionKind?: "alert" | "ask";
      force?: boolean;
    },
  ) =>
    post<{ explanation: CardExplanation }>("/api/autoloop/cards/" + cardId + "/explain", payload),
  listNightShifts: () => request<{ nightShifts: NightShiftRecord[] }>("/api/night-shifts"),
  nightShift: (id: string) => request<{ nightShift: NightShiftRecord }>(nightShiftPath(id)),
  createNightShift: (input: CreateNightShiftInput) => post<{ nightShift: NightShiftRecord }>("/api/night-shifts", input),
  nightShiftDiff: (id: string) => request<{ diff: WorktreeDiffSummary | null }>(nightShiftPath(id, "diff")),
  nightShiftReport: (id: string) => request<NightShiftReportResponse>(nightShiftPath(id, "report")),
  updateNightShift: (id: string, input: UpdateNightShiftInput) =>
    request<{ nightShift: NightShiftRecord }>(nightShiftPath(id), { method: "PATCH", body: JSON.stringify(input) }),
  deleteNightShift: (id: string) => request<{ deleted: boolean; id: string }>(nightShiftPath(id), { method: "DELETE" }),
  startNightShift: (id: string) => post<{ nightShift: NightShiftRecord }>(nightShiftPath(id, "start")),
  pauseNightShift: (id: string) => post<{ nightShift: NightShiftRecord }>(nightShiftPath(id, "pause")),
  retryNightShiftItem: (id: string, itemId: string, options: { reuseThread?: boolean; targetStage?: ResumeTarget } = {}) =>
    post<{ nightShift: NightShiftRecord }>(nightShiftPath(id, "retry-item"), { itemId, ...options }),
  reconcileNightShiftItem: (id: string, itemId: string) =>
    post<{ nightShift: NightShiftRecord }>(nightShiftPath(id, "reconcile-item"), { itemId }),
  mergeNightShift: (id: string, commitMessage?: string) =>
    post<NightShiftMergeResponse>(nightShiftPath(id, "merge"), { commitMessage }),
  discardNightShift: (id: string) => post<{ nightShift: NightShiftRecord }>(nightShiftPath(id, "discard")),
  nightShiftTranslations: (id: string) =>
    request<{ translations: Record<string, NightShiftItemExplanation> }>(nightShiftPath(id, "translations")),
  explainNightShiftItem: (id: string, itemId: string, force = false) =>
    post<{ explanation: NightShiftItemExplanation }>(
      nightShiftPath(id, "items/" + encodeURIComponent(itemId) + "/explain"),
      { force },
    ),
  rewriteNightShiftItem: (id: string, itemId: string, text: string) =>
    post<{ proposal: NightShiftItemRewriteProposal }>(
      nightShiftPath(id, "items/" + encodeURIComponent(itemId) + "/rewrite"),
      { request: text },
    ),
};

export function proofUrl(threadId: string, index: number): string {
  return "/api/threads/" + encodeURIComponent(threadId) + "/proofs/" + index;
}

export interface EventsHandlers {
  onCouncil?: (record: CouncilRecord) => void;
  onCouncilDeleted?: (id: string) => void;
  onThread: (thread: ThreadRecord) => void;
  onThreadDeleted?: (threadId: string) => void;
  onProject: (project: ProjectRecord) => void;
  onNightShift?: (nightShift: NightShiftRecord) => void;
  onNightShiftDeleted?: (nightShiftId: string) => void;
  onAutoloopUpdated?: (reason?: string) => void;
  onVoiceCue?: (cue: VoiceCueEvent) => void;
  onStatus: (connected: boolean) => void;
}

export function connectEvents(handlers: EventsHandlers): () => void {
  const source = new EventSource("/api/events");
  source.addEventListener("council_updated", event => {
    const data = parseEventData<{ council?: CouncilRecord }>(event);
    if (data?.council) handlers.onCouncil?.(data.council);
  });
  source.addEventListener("council_deleted", event => {
    const data = parseEventData<{ councilId?: string }>(event);
    if (data?.councilId) handlers.onCouncilDeleted?.(data.councilId);
  });
  source.addEventListener("open", () => handlers.onStatus(true));
  source.addEventListener("thread.updated", event => {
    const data = parseEventData<{ thread?: ThreadRecord }>(event);
    if (data?.thread) handlers.onThread(data.thread);
  });
  source.addEventListener("thread.deleted", event => {
    const data = parseEventData<{ threadId?: string }>(event);
    if (data?.threadId) handlers.onThreadDeleted?.(data.threadId);
  });
  source.addEventListener("project.updated", event => {
    const data = parseEventData<{ project?: ProjectRecord }>(event);
    if (data?.project) handlers.onProject(data.project);
  });
  source.addEventListener("nightshift.updated", event => {
    const data = parseEventData<{ nightShift?: NightShiftRecord }>(event);
    if (data?.nightShift) handlers.onNightShift?.(data.nightShift);
  });
  source.addEventListener("nightshift.deleted", event => {
    const data = parseEventData<{ nightShiftId?: string }>(event);
    if (data?.nightShiftId) handlers.onNightShiftDeleted?.(data.nightShiftId);
  });
  source.addEventListener("autoloop.updated", event => {
    const data = parseEventData<{ reason?: string }>(event);
    handlers.onAutoloopUpdated?.(data?.reason);
  });
  source.addEventListener("voice.cue", event => {
    const data = parseEventData<{ cue?: VoiceCueEvent }>(event);
    if (data?.cue) handlers.onVoiceCue?.(data.cue);
  });
  source.addEventListener("error", () => handlers.onStatus(source.readyState === EventSource.OPEN));
  return () => source.close();
}

function parseEventData<T>(event: Event): T | null {
  const raw = (event as MessageEvent).data;
  if (typeof raw !== "string" || !raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}
