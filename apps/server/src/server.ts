import { createReadStream, existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { AutoloopClient, loadAutoloopConfig } from "./autoloop-client.ts";
import { CardTranslator } from "./card-translator.ts";
import { NativeDecisionBridge } from "./decision-bridge.ts";
import type { DecisionCardBridge } from "./decision-bridge.ts";
import { CouncilController } from "./council.ts";
import { FeishuCommander } from "./feishu-commander.ts";
import { NightShiftController } from "./night-shift.ts";
import { NightShiftTranslator } from "./nightshift-translator.ts";
import { AutoloopStageRunner, LocalWorkdirConflictError, RemioOrchestrator } from "./orchestrator.ts";
import { RemioStore } from "./store.ts";
import { appendLesson, clearLessons, formatStableMemoryPrefix, isLessonInput, readProjectMemory, removeLesson, saveConstitution } from "./project-memory.ts";
import type { CreateNightShiftInput, CreateThreadInput, NightShiftItemDraft, NightShiftItemStatus, PruneStaleSessionsOptions, ResumeTarget, ThreadRecord } from "./types.ts";
import { collectUsageAnalytics } from "./usage-analytics.ts";
import {
  MAX_VOICE_UPLOAD_BYTES,
  VoiceManager,
  attachVoiceCueWatcher,
  createWindowsHostVoicePlayer,
  isVoiceSlotId,
  resolveUploadExtension,
} from "./voices.ts";
import { createAutoloopValidator, ensureRemioBridgeTask } from "./workspace-sync.ts";
import { createStageHttpHandler, createStageRuntime } from "./stage/index.ts";
import type { StageRuntime } from "./stage/index.ts";

export interface RemioServerDependencies {
  stage?: StageRuntime;
  store: RemioStore;
  orchestrator: RemioOrchestrator;
  nightShift?: NightShiftController;
  council?: CouncilController;
  decisionBridge?: DecisionCardBridge;
  feishuCommander?: Pick<FeishuCommander, "start" | "stop"> | null;
  cardTranslator?: CardTranslator;
  nightShiftTranslator?: NightShiftTranslator;
  voices?: VoiceManager;
  autoloopClient?: AutoloopClient | null;
  rulesPath?: string;
  staticDir?: string;
}

function json(res: ServerResponse, code: number, body: unknown) {
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

const bodyBytes = { control: 16 * 1024, text: 256 * 1024, batch: 1024 * 1024 };
const sseQueueBytes = 1024 * 1024;
const sseQueueFrames = 64;
const sseDrainTimeoutMs = 15_000;

class BodyTooLargeError extends Error {
  constructor(limit: number) {
    super(`JSON 请求体超过 ${limit} 字节上限`);
  }
}

async function readRawBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  if (Number(req.headers["content-length"]) > limit) throw new BodyTooLargeError(limit);
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > limit) throw new BodyTooLargeError(limit);
    chunks.push(buffer);
  }
  return Buffer.concat(chunks, bytes);
}

async function readBody(req: IncomingMessage, limit = bodyBytes.control): Promise<Record<string, unknown>> {
  if (Number(req.headers["content-length"]) > limit) throw new BodyTooLargeError(limit);
  const chunks: Buffer[] = [];
  let bytes = 0;
  // Keep the socket writable for the 413 response when leaving the iterator early.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > limit) throw new BodyTooLargeError(limit);
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks, bytes).toString("utf8");
  const body = raw ? JSON.parse(raw) : {};
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("请求体必须为 JSON 对象");
  return body;
}

function resumeTarget(value: unknown): ResumeTarget | undefined {
  if (value === undefined || value === "auto" || value === "executing" || value === "verifying") return value;
  throw new Error("Invalid targetStage");
}

function retryOptions(body: Record<string, unknown>) {
  if (body.reuseThread !== undefined && typeof body.reuseThread !== "boolean") throw new Error("Invalid reuseThread");
  return { reuseThread: body.reuseThread, targetStage: resumeTarget(body.targetStage) };
}

const modelPreferences = ["auto", "gemini-carbon", "codex-astra", "codex-astra-xhigh", "codex-astra-max", "codex-sol", "claude-opus", "claude-fable"];
const reviewAgents = ["gemini-neon", "codex-astra-max"];

function validateModelPreference(value: unknown, field = "modelPreference") {
  if (value === undefined) return;
  if (value === "gemini-neon") throw new Error(field + ": gemini-neon 仅用于规划与审查，不能作为 Worker 执行模型");
  if (typeof value !== "string" || !modelPreferences.includes(value)) throw new Error("Invalid " + field);
}

function validateReviewAgent(value: unknown, field = "reviewAgent") {
  if (value === undefined) return;
  if (typeof value !== "string" || !reviewAgents.includes(value)) throw new Error("Invalid " + field);
}

function compactThread(thread: ThreadRecord) {
  const { lastSnapshot, previousSnapshot: _previous, timeline, ...rest } = thread;
  return {
    ...rest,
    lastSnapshot: lastSnapshot ? {
      ...lastSnapshot,
      workerOutputTail: "",
      diffPatchPreview: "",
      verifyOutputTail: "",
      fileFingerprints: undefined,
    } : null,
    timeline: [],
    timelineCount: timeline.length,
  };
}

function optionalStringList(value: unknown, label: string, max?: number): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.every(item => typeof item === "string")) throw new Error("Invalid " + label);
  return value.map(item => item.trim()).filter(Boolean).slice(0, max);
}

function buildThreadDecisionExplainInput(thread: ThreadRecord, force: boolean) {
  if (thread.status === "awaiting_approval" && thread.mandate) {
    const m = thread.mandate;
    const text = [
      "任务目标摘要：" + m.summary,
      m.goals.length ? "具体改动目标：\n" + m.goals.map(g => "- " + g).join("\n") : "",
      m.doneChecks.length ? "验收标准：\n" + m.doneChecks.map(c => "- " + c).join("\n") : "",
      m.targetFiles.length ? "预计涉及文件：" + m.targetFiles.slice(0, 12).join(", ") : "",
      m.verifyCommand ? "验收命令：" + m.verifyCommand : "未设置自动验收命令",
      m.nonGoals.length ? "本次不做：" + m.nonGoals.slice(0, 5).join("；") : "",
    ].filter(Boolean).join("\n");
    return {
      cardId: "thread-approval-" + thread.id,
      title: thread.title,
      text,
      options: ["批准开干", "按意见重规划"],
      stageLabel: "计划审批 / Worker " + m.workerAgent,
      decisionKind: "approval" as const,
      force,
    };
  }
  if (thread.status === "blocked_on_human") {
    const cardEvent = thread.timeline.findLast(event => event.kind === "human_card");
    let title = cardEvent?.title || thread.title;
    let bodyText = cardEvent?.summary || thread.error || "需要你确认后续方向";
    let options: string[] = [];
    if (cardEvent?.detail === "mandate.verifyCommand") {
      bodyText = "当前任务缺少自动验收命令，需要你在输入框填写一条本地可执行的验证命令（如 npm test 或 pytest）后继续验收。";
    } else if (cardEvent?.detail) {
      try {
        const parsed = JSON.parse(cardEvent.detail) as { title?: unknown; text?: unknown; options?: unknown };
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          if (typeof parsed.title === "string" && parsed.title.trim()) title = parsed.title.trim();
          if (typeof parsed.text === "string" && parsed.text.trim()) bodyText = parsed.text.trim();
          if (Array.isArray(parsed.options)) {
            options = parsed.options.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
          }
        }
      } catch {
        bodyText = [bodyText, cardEvent.detail].filter(Boolean).join("\n");
      }
    }
    const reason = thread.pendingDecision?.interventionContext?.reason ?? cardEvent?.interventionContext?.reason;
    const text = [
      bodyText,
      reason && !bodyText.includes(reason) ? "背景原因：" + reason : "",
      thread.mandate?.summary ? "原任务摘要：" + thread.mandate.summary : "",
    ].filter(Boolean).join("\n");
    return {
      cardId: "thread-human-" + thread.id,
      title,
      text,
      options: options.length ? options : undefined,
      stageLabel: "人工决策",
      decisionKind: "human_block" as const,
      force,
    };
  }
  throw new Error("当前线程不在待决策状态");
}

function createInput(body: Record<string, unknown>): CreateThreadInput {
  if (typeof body.projectPath !== "string" || typeof body.prompt !== "string") throw new Error("projectPath and prompt are required");
  for (const [key, values] of Object.entries({
    workspaceMode: ["worktree", "local"], executionMode: ["auto", "approve-plan"],
  })) {
    const value = body[key];
    if (value !== undefined && (typeof value !== "string" || !values.includes(value))) throw new Error("Invalid " + key);
  }
  validateModelPreference(body.modelPreference);
  validateReviewAgent(body.reviewAgent);
  for (const key of ["createDirIfMissing", "initGitIfMissing"]) {
    if (key in body && typeof body[key] !== "boolean") throw new Error("Invalid " + key);
  }
  if ("title" in body && typeof body.title !== "string") throw new Error("Invalid title");
  const referenceDirs = optionalStringList(body.referenceDirs, "referenceDirs");
  return { ...(body as unknown as CreateThreadInput), ...(referenceDirs !== undefined ? { referenceDirs } : {}) };
}

function optionalText(value: unknown) {
  if (value !== undefined && typeof value !== "string") throw new Error("Expected a string");
  return value;
}

function optionalNumber(value: unknown, label: string) {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Error("Invalid " + label);
  return value;
}

function sessionProjectId(body: Record<string, unknown>, query: URLSearchParams) {
  const ids = query.getAll("projectId");
  const projectId = body.projectId === undefined ? ids[0] : body.projectId;
  if (ids.length > 1 || (ids.length && ids[0] !== projectId) ||
      (projectId !== undefined && (typeof projectId !== "string" || !projectId.trim()))) {
    throw new Error("Invalid projectId");
  }
  return projectId;
}

function pruneOptions(body: Record<string, unknown>, query: URLSearchParams): PruneStaleSessionsOptions {
  const flags = ["includeMergedThreads", "includeMergedNightShifts", "includeFailedThreads", "dryRun"] as const;
  const allowed = ["projectId", "olderThanHours", ...flags];
  if (Object.keys(body).some(key => !allowed.includes(key)) || [...query.keys()].some(key => key !== "projectId")) {
    throw new Error("Invalid prune option");
  }
  const olderThanHours = optionalNumber(body.olderThanHours, "olderThanHours");
  if (olderThanHours !== undefined && olderThanHours < 0) throw new Error("Invalid olderThanHours");
  const options: PruneStaleSessionsOptions = { projectId: sessionProjectId(body, query), olderThanHours };
  for (const key of flags) {
    const value = body[key];
    if (value !== undefined && typeof value !== "boolean") throw new Error("Invalid " + key);
    options[key] = value;
  }
  return options;
}

function updateProjectMemory(projectPath: string, body: Record<string, unknown>) {
  const keys = Object.keys(body);
  const operations = ["addLesson", "removeLessonId", "clearLessons"];
  if (!keys.length || keys.some(key => key !== "constitution" && !operations.includes(key)) ||
      operations.filter(key => key in body).length > 1) throw new Error("Invalid memory update");
  const constitution = optionalText(body.constitution);
  if ("addLesson" in body) {
    const value = body.addLesson;
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid addLesson");
    const lesson = { source: "manual", ...value };
    if (lesson.source !== "manual" || !isLessonInput(lesson)) throw new Error("Invalid manual lesson");
    appendLesson(projectPath, lesson);
  } else if ("removeLessonId" in body) {
    const id = optionalText(body.removeLessonId)?.trim();
    if (!id) throw new Error("Invalid removeLessonId");
    removeLesson(projectPath, id);
  } else if ("clearLessons" in body) {
    if (body.clearLessons !== true) throw new Error("Expected clearLessons to be true");
    clearLessons(projectPath);
  }
  if (constitution !== undefined) saveConstitution(projectPath, constitution);
}

function nightShiftItems(value: unknown): (NightShiftItemDraft & { status?: NightShiftItemStatus })[] | undefined {
  if (value === undefined) return;
  if (!Array.isArray(value)) throw new Error("Invalid items");
  for (const item of value) {
    if (!item || typeof item.prompt !== "string") throw new Error("Invalid item prompt");
    for (const key of ["title", "id"]) {
      if (item[key] !== undefined && typeof item[key] !== "string") throw new Error("Invalid item " + key);
    }
    for (const key of ["dependsOn", "touchedAreas"]) {
      if (item[key] !== undefined && !(Array.isArray(item[key]) && item[key].every((s: unknown) => typeof s === "string"))) {
        throw new Error("Invalid item " + key);
      }
    }
    validateModelPreference(item.modelPreference, "item modelPreference");
  }
  return value;
}

function createNightShiftInput(body: Record<string, unknown>): CreateNightShiftInput {
  if (typeof body.projectPath !== "string") throw new Error("projectPath is required");
  if ("goal" in body && typeof body.goal !== "string") throw new Error("Invalid goal");
  if ("title" in body && typeof body.title !== "string") throw new Error("Invalid title");
  if ("autoStart" in body && typeof body.autoStart !== "boolean") throw new Error("Invalid autoStart");
  for (const key of ["createDirIfMissing", "initGitIfMissing"]) {
    if (key in body && typeof body[key] !== "boolean") throw new Error("Invalid " + key);
  }
  validateModelPreference(body.modelPreference);
  validateReviewAgent(body.reviewAgent);
  optionalNumber(body.maxItems, "maxItems");
  optionalNumber(body.maxHours, "maxHours");
  optionalNumber(body.maxConsecutiveFailures, "maxConsecutiveFailures");
  return {
    projectPath: body.projectPath,
    createDirIfMissing: body.createDirIfMissing as boolean | undefined,
    initGitIfMissing: body.initGitIfMissing as boolean | undefined,
    title: body.title as string | undefined,
    goal: (body.goal as string | undefined) ?? "",
    items: nightShiftItems(body.items),
    maxConcurrency: optionalNumber(body.maxConcurrency, "maxConcurrency"),
    peakConcurrency: optionalNumber(body.peakConcurrency, "peakConcurrency"),
    autoStart: body.autoStart as boolean | undefined,
    modelPreference: body.modelPreference as CreateNightShiftInput["modelPreference"],
    reviewAgent: body.reviewAgent as CreateNightShiftInput["reviewAgent"],
    maxItems: body.maxItems as number | undefined,
    maxHours: body.maxHours as number | undefined,
    maxConsecutiveFailures: body.maxConsecutiveFailures as number | undefined,
  };
}

function answer(body: Record<string, unknown>) {
  const choice = body.choice;
  if (choice !== undefined && (typeof choice !== "number" || !Number.isInteger(choice))) throw new Error("Invalid choice");
  return { choice, text: optionalText(body.text) };
}

function sanitized(value: unknown) {
  return JSON.parse(JSON.stringify(value, (key, item) =>
    /(?:key|secret|password|credential|authorization|^owner$|^link$|(?:auth|access|refresh|bearer|api|session|card)?_?token$)/i.test(key) ? undefined : item));
}

function serveStatic(res: ServerResponse, dir: string, pathname: string) {
  const root = realpathSync(dir);
  const requested = decodeURIComponent(pathname);
  const file = path.resolve(root, "." + (requested === "/" ? "/index.html" : requested));
  const inside = (target: string) => {
    const relative = path.relative(root, target);
    return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
  };
  if (!inside(file) || !existsSync(file)) return false;
  const actual = realpathSync(file);
  if (!inside(actual) || !statSync(actual).isFile()) return false;
  const mime: Record<string, string> = { ".html": "text/html; charset=utf-8", ".css": "text/css", ".js": "text/javascript", ".svg": "image/svg+xml",
    ".json": "application/json", ".png": "image/png", ".woff2": "font/woff2", ".ico": "image/x-icon" };
  res.writeHead(200, { "Content-Type": mime[path.extname(actual)] ?? "application/octet-stream" });
  createReadStream(actual).on("error", () => res.destroy()).pipe(res);
  return true;
}

export function createRemioServer({
  store,
  orchestrator,
  nightShift,
  council,
  cardTranslator,
  nightShiftTranslator,
  voices,
  autoloopClient: client,
  rulesPath,
  staticDir,
  stage = createStageRuntime({ dataDir: store.dataDir, capabilities: { host: "remio" } }),
}: RemioServerDependencies): Server {
  const stageHandler = createStageHttpHandler(stage);
  let sseClientCount = 0;
  const detachVoiceWatcher = voices ? attachVoiceCueWatcher(store, voices, () => sseClientCount) : null;
  const server = createServer(async (req, res) => {
    try {
      if (!/^(?:localhost|127\.0\.0\.1)(?::\d+)?$/i.test(req.headers.host ?? "")) {
        return json(res, 403, { error: "Local host required" });
      }
      const origin = req.headers.origin;
      if (origin) {
        if (!/^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/.test(origin)) return json(res, 403, { error: "Origin denied" });
        res.setHeader("Access-Control-Allow-Origin", origin);
        res.setHeader("Vary", "Origin");
      }
      if (req.method === "OPTIONS") {
        res.writeHead(204, { "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS", "Access-Control-Allow-Headers": "Content-Type, X-Audio-Filename" });
        return res.end();
      }
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const route = url.pathname;
      if (route.startsWith("/api/stage/")) return await stageHandler(req, res);
      const get = req.method === "GET";
      const post = req.method === "POST";
      const patch = req.method === "PATCH";
      const del = req.method === "DELETE";
      if (get && route === "/api/health") {
        let autoloop;
        try {
          if (!client) throw new Error("Autoloop unavailable");
          const { ok, commit } = await client.healthz(AbortSignal.timeout(1500));
          autoloop = { connected: ok, commit };
        } catch (e) { autoloop = { connected: false, error: String(e) }; }
        return json(res, 200, { ok: true, name: "Remio", autoloop });
      }
      if (get && route === "/api/projects") return json(res, 200, { projects: store.listProjects() });
      const memoryRoute = /^\/api\/projects\/([^/]+)\/memory$/.exec(route);
      if (memoryRoute && (get || req.method === "PUT")) {
        const project = store.getProject(memoryRoute[1]);
        if (!project) return json(res, 404, { error: "Project not found" });
        if (!get) updateProjectMemory(project.path, await readBody(req, bodyBytes.text));
        const memory = readProjectMemory(project.path);
        return json(res, 200, { ...memory, prefixPreview: formatStableMemoryPrefix(memory) });
      }
      if (get && route === "/api/threads") return json(res, 200, { threads: store.listThreads(url.searchParams.get("projectId") ?? undefined) });
      if (post && route === "/api/threads") return json(res, 201, { thread: await orchestrator.createThread(createInput(await readBody(req, bodyBytes.text))) });
      if (post && route === "/api/threads/sync-external-merges") {
        const projectId = sessionProjectId(await readBody(req), url.searchParams);
        return json(res, 200, await orchestrator.syncExternalMerges(projectId));
      }
      if (post && route === "/api/sessions/prune-stale") {
        return json(res, 200, await orchestrator.pruneStaleSessions(pruneOptions(await readBody(req), url.searchParams)));
      }
      if (post && route === "/api/threads/prune-failed") {
        const body = await readBody(req);
        const projectId = body.projectId === undefined ? url.searchParams.get("projectId") ?? undefined : body.projectId;
        if (projectId !== undefined && (typeof projectId !== "string" || !projectId.trim())) throw new Error("Invalid projectId");
        return json(res, 200, await orchestrator.pruneFailedThreads(projectId));
      }
      if (get && route === "/api/councils") return json(res, 200, { councils: store.listCouncils(url.searchParams.get("projectId") ?? undefined) });
      if (post && route === "/api/councils") {
        if (!council) return json(res, 503, { error: "Council unavailable" });
        const body = await readBody(req, bodyBytes.text);
        if (typeof body.projectPath !== "string" || typeof body.question !== "string") throw new Error("projectPath and question are required");
        for (const key of ["createDirIfMissing", "initGitIfMissing"]) {
          if (key in body && typeof body[key] !== "boolean") throw new Error("Invalid " + key);
        }
        return json(res, 201, { council: council.createCouncil({ projectPath: body.projectPath, question: body.question,
          title: optionalText(body.title), createDirIfMissing: body.createDirIfMissing === true, initGitIfMissing: body.initGitIfMissing === true }) });
      }
      const councilRoute = /^\/api\/councils\/([^/]+)(?:\/(feedback|promote))?$/.exec(route);
      if (councilRoute) {
        const [, id, action] = councilRoute;
        const record = store.getCouncil(id);
        if (!record) return json(res, 404, { error: "Council not found" });
        if (get && !action) return json(res, 200, { council: record });
        if (post && action === "feedback") {
          const { decisionImpact, readingValue, note } = await readBody(req, bodyBytes.text);
          if (decisionImpact !== "changed" && decisionImpact !== "unchanged") throw new Error("Invalid decisionImpact");
          if (readingValue !== "worthwhile" && readingValue !== "too_verbose") throw new Error("Invalid readingValue");
          const feedback = { decisionImpact, readingValue, note: optionalText(note), updatedAt: new Date().toISOString() } as const;
          return json(res, 200, { council: store.updateCouncil(id, { feedback }) });
        }
        if (!council) return json(res, 503, { error: "Council unavailable" });
        if (del && !action) return json(res, 200, await council.deleteCouncil(id));
        if (post && action === "promote") {
          const { kind, title, prompt, modelPreference, executionMode } = await readBody(req, bodyBytes.text);
          if (kind !== "thread" && kind !== "night_shift") throw new Error("Invalid kind");
          validateModelPreference(modelPreference);
          if (executionMode !== undefined && (kind !== "thread" || (executionMode !== "approve-plan" && executionMode !== "auto"))) {
            throw new Error("Invalid executionMode");
          }
          return json(res, 201, await council.promoteCouncil(id, { kind, title: optionalText(title), prompt: optionalText(prompt),
            modelPreference: modelPreference as CreateThreadInput["modelPreference"], executionMode }));
        }
      }
      if (get && route === "/api/night-shifts") return json(res, 200, { nightShifts: store.listNightShifts(url.searchParams.get("projectId") ?? undefined) });
      if (post && route === "/api/night-shifts") {
        if (!nightShift) return json(res, 503, { error: "Night Shift unavailable" });
        return json(res, 201, { nightShift: await nightShift.createNightShift(createNightShiftInput(await readBody(req, bodyBytes.batch))) });
      }
      if (get && route === "/api/events") {
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive" });
        sseClientCount++;
        let closed = false;
        const pending: string[] = [];
        let queuedBytes = 0;
        let drainTimer: NodeJS.Timeout | undefined;
        const unsubscribe = store.subscribe(event => write("event: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n"));
        const timer = setInterval(() => write(": heartbeat\n\n"), 20000).unref();
        function close() {
          if (closed) return;
          closed = true;
          sseClientCount = Math.max(0, sseClientCount - 1);
          clearInterval(timer);
          clearTimeout(drainTimer);
          res.off("drain", drain);
          pending.length = 0;
          unsubscribe();
        }
        function disconnect() {
          close();
          res.destroy();
        }
        function write(frame: string) {
          if (closed || res.writableEnded || res.destroyed) return close();
          if (drainTimer) {
            queuedBytes += Buffer.byteLength(frame);
            if (pending.length >= sseQueueFrames || queuedBytes > sseQueueBytes) return disconnect();
            pending.push(frame);
            return;
          }
          try {
            // write(false) already accepted this frame. Only subsequent frames need queuing.
            if (!res.write(frame)) {
              drainTimer = setTimeout(disconnect, sseDrainTimeoutMs).unref();
              res.once("drain", drain);
            }
          } catch { disconnect(); }
        }
        function drain() {
          clearTimeout(drainTimer);
          drainTimer = undefined;
          while (pending.length && !drainTimer && !closed) {
            const frame = pending.shift()!;
            queuedBytes -= Buffer.byteLength(frame);
            write(frame);
          }
        }
        req.once("close", close);
        res.once("close", close);
        res.on("error", disconnect);
        write(": connected\n\n");
        return;
      }
      if (get && route === "/api/voices") {
        if (!voices) return json(res, 503, { error: "Voices unavailable" });
        return json(res, 200, voices.getState());
      }
      if (patch && route === "/api/voices/settings") {
        if (!voices) return json(res, 503, { error: "Voices unavailable" });
        voices.updateSettings(await readBody(req, bodyBytes.control));
        return json(res, 200, voices.getState());
      }
      const voiceAudioMatch = /^\/api\/voices\/([^/]+)\/audio$/.exec(route);
      if (voiceAudioMatch) {
        if (!voices) return json(res, 503, { error: "Voices unavailable" });
        const slotId = voiceAudioMatch[1];
        if (!isVoiceSlotId(slotId)) return json(res, 404, { error: "Voice slot not found" });
        if (get) {
          const file = voices.resolveSlotFile(slotId);
          if (!file) return json(res, 404, { error: "Voice audio not configured" });
          res.writeHead(200, {
            "Content-Type": file.mime,
            "Content-Length": String(file.sizeBytes),
            "X-Content-Type-Options": "nosniff",
            "Cache-Control": "no-store",
          });
          createReadStream(file.filePath).on("error", () => res.destroy()).pipe(res);
          return;
        }
        if (req.method === "PUT") {
          const rawHeader = req.headers["x-audio-filename"];
          const filename = typeof rawHeader === "string" ? decodeURIComponent(rawHeader) : undefined;
          const contentType = typeof req.headers["content-type"] === "string" ? req.headers["content-type"] : undefined;
          const ext = resolveUploadExtension(filename, contentType);
          if (!ext) throw new Error("不支持的音频格式，请上传 mp3 / wav / ogg / m4a / webm 文件");
          const bytes = await readRawBody(req, MAX_VOICE_UPLOAD_BYTES);
          const slot = voices.saveSlotAudio(slotId, bytes, ext);
          return json(res, 200, { slot, ...voices.getState() });
        }
        if (del) {
          const slot = voices.deleteSlotAudio(slotId);
          return json(res, 200, { slot, ...voices.getState() });
        }
      }
      const voicePlayMatch = /^\/api\/voices\/([^/]+)\/play$/.exec(route);
      if (post && voicePlayMatch) {
        if (!voices) return json(res, 503, { error: "Voices unavailable" });
        const slotId = voicePlayMatch[1];
        if (!isVoiceSlotId(slotId)) return json(res, 404, { error: "Voice slot not found" });
        const played = voices.playOnHost(slotId, { force: true });
        if (!played) return json(res, 400, { error: "当前槽位尚未配置自定义语音文件，或当前环境不支持本机播报" });
        return json(res, 200, { played: true, slot: slotId });
      }
      if (get && route === "/api/autoloop/state") {
        try {
          if (!client) throw new Error("Autoloop unavailable");
          return json(res, 200, { connected: true, state: sanitized(await client.getState()) });
        } catch (e) { return json(res, 200, { connected: false, error: String(e) }); }
      }
      if (get && route === "/api/usage") {
        try {
          return json(res, 200, await collectUsageAnalytics(client, { store, rulesPath }));
        } catch (e) {
          return json(res, 200, {
            ...(await collectUsageAnalytics(null, { store, rulesPath })),
            error: e instanceof Error ? e.message : String(e),
          });
        }
      }
      const card = /^\/api\/autoloop\/cards\/(\d+)\/(answer|explain)$/.exec(route);
      if (post && card) {
        const cardId = Number(card[1]);
        if (card[2] === "answer") {
          if (!client) return json(res, 503, { error: "Autoloop unavailable" });
          const result = sanitized(await client.answerCard(cardId, answer(await readBody(req, bodyBytes.text))));
          store.notifyAutoloopUpdated("card_answered");
          return json(res, 200, { result });
        }
        const translator = cardTranslator ?? new CardTranslator();
        const body = await readBody(req, bodyBytes.text);
        if (typeof body.text !== "string" || !body.text.trim()) throw new Error("text is required");
        const decisionKind = body.decisionKind;
        if (decisionKind !== undefined && decisionKind !== "alert" && decisionKind !== "ask") {
          throw new Error("Invalid decisionKind");
        }
        const explanation = await translator.explain({
          cardId,
          title: optionalText(body.title),
          text: body.text,
          options: optionalStringList(body.options, "options", 10),
          stageLabel: optionalText(body.stageLabel),
          decisionKind,
          force: body.force === true,
        });
        return json(res, 200, { explanation });
      }
      const proofMatch = /^\/api\/threads\/([^/]+)\/proofs\/(\d+)$/.exec(route);
      if (get && proofMatch) {
        const thread = store.getThread(proofMatch[1]);
        const artifact = thread?.proofArtifacts[Number(proofMatch[2])];
        if (!artifact || !existsSync(artifact.path) || !statSync(artifact.path).isFile()) return json(res, 404, { error: "Proof not found" });
        const mime: Record<string, string> = { ".json": "application/json; charset=utf-8", ".txt": "text/plain; charset=utf-8",
          ".log": "text/plain; charset=utf-8", ".md": "text/markdown; charset=utf-8", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp" };
        res.writeHead(200, { "Content-Type": mime[path.extname(artifact.path).toLowerCase()] ?? "application/octet-stream",
          "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store" });
        createReadStream(artifact.path).on("error", () => res.destroy()).pipe(res);
        return;
      }
      const nsItemMatch = /^\/api\/night-shifts\/([^/]+)\/items\/([^/]+)\/(explain|rewrite|retry)$/.exec(route);
      if (post && nsItemMatch) {
        const [, id, itemId, action] = nsItemMatch;
        const shift = store.getNightShift(id);
        if (!shift) return json(res, 404, { error: "Night shift not found" });
        const item = shift.items.find(entry => entry.id === itemId);
        if (!item) return json(res, 404, { error: "Night shift item not found" });
        const body = await readBody(req, action === "rewrite" ? bodyBytes.text : bodyBytes.control);
        if (action === "retry") {
          if (!nightShift) return json(res, 503, { error: "Night Shift unavailable" });
          return json(res, 200, { nightShift: await nightShift.retryNightShiftItem(id, itemId, retryOptions(body)) });
        }
        const translator = nightShiftTranslator ?? new NightShiftTranslator();
        if (action === "explain") {
          const explanation = await translator.explainItem({
            shiftTitle: shift.title,
            shiftGoal: shift.goal,
            itemTitle: item.title,
            itemPrompt: item.prompt,
            force: body.force === true,
          });
          return json(res, 200, { explanation });
        }
        if (["running", "planning", "merged", "discarded"].includes(shift.status)) {
          throw new Error("请先暂停过夜队列后再改写子任务内容");
        }
        if (item.status === "completed") {
          throw new Error("该子任务已完成，无法改写");
        }
        if (typeof body.request !== "string" || !body.request.trim()) {
          throw new Error("请填写你的大白话修改诉求");
        }
        const proposal = await translator.rewriteItem({
          shiftTitle: shift.title,
          shiftGoal: shift.goal,
          itemTitle: item.title,
          itemPrompt: item.prompt,
          userRequest: body.request,
        });
        return json(res, 200, { proposal });
      }
      const nsMatch = /^\/api\/night-shifts\/([^/]+)(?:\/([^/]+))?$/.exec(route);
      if (nsMatch) {
        const [, id, action] = nsMatch;
        const shift = store.getNightShift(id);
        if (!shift) return json(res, 404, { error: "Night shift not found" });
        if (get && !action) return json(res, 200, { nightShift: shift });
        if (get && action === "translations") {
          const translator = nightShiftTranslator ?? new NightShiftTranslator();
          return json(res, 200, { translations: translator.getCachedForShift(shift) });
        }
        if (!nightShift) return json(res, 503, { error: "Night Shift unavailable" });
        if (get && action === "diff") return json(res, 200, { diff: nightShift.getNightShiftDiff(id) });
        if (get && action === "report") {
          const report = shift.reportPath && existsSync(shift.reportPath) ? readFileSync(shift.reportPath, "utf8") : "";
          return json(res, 200, { report, reportPath: shift.reportPath });
        }
        if (patch && !action) {
          const body = await readBody(req, bodyBytes.batch);
          return json(res, 200, {
            nightShift: nightShift.updateNightShift(id, {
              title: optionalText(body.title),
              items: nightShiftItems(body.items),
              maxConcurrency: optionalNumber(body.maxConcurrency, "maxConcurrency"),
              peakConcurrency: optionalNumber(body.peakConcurrency, "peakConcurrency"),
              maxHours: optionalNumber(body.maxHours, "maxHours"),
              maxConsecutiveFailures: optionalNumber(body.maxConsecutiveFailures, "maxConsecutiveFailures"),
            }),
          });
        }
        if (del && !action) {
          const values = url.searchParams.getAll("deleteChildren");
          if (values.length > 1 || values.some(value => !["1", "true", "0", "false"].includes(value))) throw new Error("Invalid deleteChildren");
          const deleteMergedChildren = values[0] === "1" || values[0] === "true";
          return json(res, 200, await nightShift.deleteNightShift(id, { deleteMergedChildren }));
        }
        if (post) {
          const body = await readBody(req, action === "merge" ? bodyBytes.text : bodyBytes.control);
          switch (action) {
            case "start": return json(res, 200, { nightShift: await nightShift.startNightShift(id) });
            case "pause": return json(res, 200, { nightShift: await nightShift.pauseNightShift(id, body.cancelActive !== false) });
            case "retry-item": {
              if (typeof body.itemId !== "string" || !body.itemId.trim()) throw new Error("itemId is required");
              return json(res, 200, { nightShift: await nightShift.retryNightShiftItem(id, body.itemId.trim(), retryOptions(body)) });
            }
            case "reconcile-item": {
              if (typeof body.itemId !== "string" || !body.itemId.trim()) throw new Error("itemId is required");
              return json(res, 200, { nightShift: await nightShift.reconcileConflictItem(id, body.itemId.trim()) });
            }
            case "merge": return json(res, 200, await nightShift.mergeNightShift(id, optionalText(body.commitMessage)));
            case "discard": return json(res, 200, { nightShift: await nightShift.discardNightShift(id) });
          }
        }
      }
      const match = /^\/api\/threads\/([^/]+)(?:\/([^/]+))?$/.exec(route);
      if (match) {
        const [, id, action] = match;
        const thread = store.getThread(id);
        if (!thread) return json(res, 404, { error: "Thread not found" });
        if (get && !action) {
          const compact = url.searchParams.get("compact") === "1" || url.searchParams.get("compact") === "true";
          return json(res, 200, { thread: compact ? compactThread(thread) : thread });
        }
        if (patch && !action) {
          const body = await readBody(req);
          if (typeof body.title !== "string") throw new Error("title is required");
          return json(res, 200, { thread: orchestrator.renameThread(id, body.title) });
        }
        if (del && !action) return json(res, 200, await orchestrator.deleteThread(id));
        if (get && action === "diff") return json(res, 200, { diff: orchestrator.getThreadDiff(id) });
        if (get && action === "merge-preflight") return json(res, 200, { preflight: orchestrator.preflightMerge(id) });
        if (post) {
          const limit = action === "revise" ? bodyBytes.batch
            : ["approve", "answer", "merge"].includes(action) ? bodyBytes.text : bodyBytes.control;
          const body = await readBody(req, limit);
          switch (action) {
            case "revise": {
              if (body.comments === undefined && body.findingIndices === undefined) throw new Error("请提供行级批注或审查建议索引");
              if (body.comments !== undefined && !Array.isArray(body.comments)) throw new Error("请提供行级批注数组");
              if (body.findingIndices !== undefined && (!Array.isArray(body.findingIndices) || !body.findingIndices.length ||
                !body.findingIndices.every(index => Number.isSafeInteger(index) && index >= 0))) {
                throw new Error("审查建议索引必须为非空的非负安全整数数组");
              }
              if (body.summaryNote !== undefined && typeof body.summaryNote !== "string") throw new Error("总备注必须为字符串");
              return json(res, 200, { thread: await orchestrator.requestDiffRevision(id, body.comments, body.summaryNote, body.findingIndices) });
            }
            case "approve": return json(res, 200, { thread: await orchestrator.approvePlan(id, optionalText(body.revisionNote)) });
            case "answer": return json(res, 200, { thread: await orchestrator.answerHumanBlock(id, {
              ...answer(body), verifyCommand: optionalText(body.verifyCommand),
              referenceDirs: optionalStringList(body.referenceDirs, "referenceDirs"),
            }) });
            case "resume": return json(res, 200, { thread: await orchestrator.resumeThread(id, {
              allowRestart: body.allowRestart === true, targetStage: resumeTarget(body.targetStage),
              referenceDirs: optionalStringList(body.referenceDirs, "referenceDirs"),
            }) });
            case "cancel": return json(res, 200, { thread: await orchestrator.cancelThread(id) });
            case "merge": {
              const strategy = body.dirtyStrategy;
              if (strategy !== undefined && strategy !== "reject" && strategy !== "stash_pop" && strategy !== "precommit") {
                throw new Error("Invalid dirtyStrategy");
              }
              return json(res, 200, await orchestrator.mergeThread(id, optionalText(body.commitMessage), {
                dirtyStrategy: strategy, precommitMessage: optionalText(body.precommitMessage),
              }));
            }
            case "sync-merge": {
              const cleanupWorktree = body.cleanupWorktree;
              if (cleanupWorktree !== undefined && typeof cleanupWorktree !== "boolean") throw new Error("Invalid cleanupWorktree");
              return json(res, 200, { thread: await orchestrator.syncExternalMerge(id, { cleanupWorktree }) });
            }
            case "discard": return json(res, 200, { thread: await orchestrator.discardThread(id) });
            case "explain-decision": {
              const translator = cardTranslator ?? new CardTranslator();
              const explanation = await translator.explain(buildThreadDecisionExplainInput(thread, body.force === true));
              return json(res, 200, { explanation });
            }
          }
        }
      }
      if (get && (route === "/stage" || route.startsWith("/stage/")) && staticDir && existsSync(staticDir) && serveStatic(res, staticDir, "/stage.html")) return;
      if (get && !route.startsWith("/api/") && staticDir && existsSync(staticDir) && serveStatic(res, staticDir, route)) return;
      json(res, 404, { error: "Not found" });
    } catch (error) {
      if (res.headersSent || res.destroyed) {
        res.destroy();
        return;
      }
      if (error instanceof BodyTooLargeError) {
        res.setHeader("Connection", "close");
        return json(res, 413, { error: error.message });
      }
      const message = error instanceof SyntaxError ? "请求 JSON 格式无效" : error instanceof Error ? error.message : "请求处理失败";
      json(res, error instanceof LocalWorkdirConflictError ? 409 : 400, { error: message });
    }
  });
  // An open Stage SSE response would otherwise keep the server from emitting close.
  const close = server.close.bind(server);
  server.close = callback => {
    void stage.dispose();
    return close(callback);
  };
  server.once("close", () => { if (!stage.signal.aborted) void stage.dispose(); });
  if (detachVoiceWatcher) server.once("close", detachVoiceWatcher);
  return server;
}

function defaultDependencies(): RemioServerDependencies {
  let config;
  try { config = loadAutoloopConfig(); } catch { /* Health remains available without a hub. */ }
  const client = config ? new AutoloopClient(config, 20_000) : null;
  const validator = createAutoloopValidator();
  const syncOptions = { sourceName: config?.sourceName, validateCommand: validator };
  if (client) {
    try {
      ensureRemioBridgeTask({ ...syncOptions, workerName: config?.workerName, cwd: process.cwd() });
    } catch (error) {
      console.warn("[remio] 注册 Remio 决策卡片桥接任务失败（本地 Web 审批仍可用）：", error instanceof Error ? error.message : String(error));
    }
  }
  const runner = new AutoloopStageRunner({ client, syncOptions });
  const dataDir = process.env.REMIO_DATA_DIR;
  const store = new RemioStore(dataDir ? path.resolve(dataDir, "remio-state.json") : undefined);
  const decisionBridge = new NativeDecisionBridge({ store, client });
  const orchestrator = new RemioOrchestrator({ store, runner, decisionBridge });
  decisionBridge.setHandler(orchestrator);
  const nightShift = new NightShiftController({ store, orchestrator, runner, decisionBridge });
  const council = new CouncilController({ store, orchestrator, runner, nightShift });
  const feishuCommander = new FeishuCommander({ store, orchestrator, nightShift, council, decisionBridge, client });
  const cardTranslator = new CardTranslator();
  const nightShiftTranslator = new NightShiftTranslator();
  const voices = new VoiceManager({
    playHostFile: process.env.NODE_TEST_CONTEXT ? undefined : createWindowsHostVoicePlayer(),
  });
  return { store, orchestrator, nightShift, council, decisionBridge, feishuCommander, cardTranslator, nightShiftTranslator, voices, autoloopClient: client, staticDir: path.resolve("apps/web/dist") };
}

export async function startRemioServer(options: { port?: number; host?: string } = {}, dependencies?: RemioServerDependencies) {
  if (options.host && options.host !== "127.0.0.1") throw new Error("Remio binds to 127.0.0.1 only");
  const deps = dependencies ?? defaultDependencies();
  const server = createRemioServer(deps);
  server.once("close", () => {
    void deps.feishuCommander?.stop();
    void deps.decisionBridge?.stop();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 3380, "127.0.0.1", () => {
      server.off("error", reject);
      try {
        deps.orchestrator.recoverOnStartup();
        deps.nightShift?.recoverOnStartup();
        deps.council?.recoverOnStartup();
        deps.decisionBridge?.start();
        deps.feishuCommander?.start();
        resolve();
      } catch (error) { server.close(() => reject(error)); }
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing listening address");
  return { server, url: "http://127.0.0.1:" + address.port };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { port: { type: "string" } }, strict: false });
  const { url } = await startRemioServer({ port: Number(values.port ?? process.env.REMIO_PORT) || 3380, host: "127.0.0.1" });
  console.log(url);
}
