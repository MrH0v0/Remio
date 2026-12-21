import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { extractJsonResult, resolveReviewAgent } from "./orchestrator.ts";
import { inspectSelfMerge } from "./post-merge.ts";
import { detectProjectPythonVenv } from "./python-venv.ts";
import type { RemioOrchestrator, StageRunner } from "./orchestrator.ts";
import type { DecisionCardBridge } from "./decision-bridge.ts";
import type { RemioStore } from "./store.ts";
import { reverifyCommand } from "./snapshot.ts";
import { worktreeExcludes } from "./worktree-hygiene.ts";
import type {
  AgentId,
  CreateNightShiftInput,
  ModelPreference,
  NightShiftItem,
  NightShiftItemDraft,
  NightShiftRecord,
  ResumeTarget,
  ReviewAgentId,
  ThreadRecord,
  UpdateNightShiftInput,
} from "./types.ts";
import {
  commitWorktreeChanges, createThreadWorktree, detectRepo, discardThreadWorktree, git, getWorktreeDiff,
  getWorktreeStartCommit, initProjectDir, inspectMainWorkspaceStatus, listWorktreeChangedPaths,
  mergeThreadWorktree, pathsCollide, rebaseWorktreeOntoBranch, truncatePatch,
} from "./worktree.ts";

const VALID_MODELS = new Set<ModelPreference>([
  "auto",
  "gemini-carbon",
  "codex-astra",
  "codex-astra-xhigh",
  "codex-astra-max",
  "codex-sol",
  "claude-opus",
  "claude-fable",
]);

const VALID_REVIEW_AGENTS = new Set<ReviewAgentId>([
  "gemini-neon",
  "codex-astra-max",
]);

function normalizeReviewAgent(value: unknown): ReviewAgentId | undefined {
  return typeof value === "string" && VALID_REVIEW_AGENTS.has(value as ReviewAgentId)
    ? (value as ReviewAgentId)
    : undefined;
}

function normalizeModel(value: unknown, fallback: ModelPreference): ModelPreference {
  return typeof value === "string" && VALID_MODELS.has(value as ModelPreference) ? (value as ModelPreference) : fallback;
}

function clampNumber(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

function concurrency(value: number | undefined, peak = false) {
  if (value === undefined) return peak ? 0 : 2;
  if (!Number.isInteger(value) || value < (peak ? 0 : 1) || value > 4) {
    throw new Error(peak ? "peakConcurrency 必须是 0 到 4 的整数" : "maxConcurrency 必须是 1 到 4 的整数");
  }
  return value;
}

function normalizedAreas(areas?: string[]): string[] {
  if (!Array.isArray(areas)) return [];
  const result = new Set<string>();
  for (const area of areas) {
    if (typeof area !== "string") return [];
    const raw = area.trim().replaceAll("\\", "/");
    if (!raw) continue;
    if (raw.startsWith("/") || /^[a-z]:/i.test(raw)) return [];
    // A glob reserves its static directory prefix. A repository-wide pattern is exclusive.
    const segments = raw.split("/");
    const wildcard = segments.findIndex(segment => /[*?\[\]{}]/.test(segment));
    const prefix = path.posix.normalize((wildcard < 0 ? segments : segments.slice(0, wildcard)).join("/")).replace(/\/+$/, "");
    if (!prefix || prefix === "." || prefix === ".." || prefix.startsWith("../")) return [];
    result.add(prefix);
  }
  return [...result];
}

export function areasOverlap(a?: string[], b?: string[]): boolean {
  const left = normalizedAreas(a);
  const right = normalizedAreas(b);
  return !left.length || !right.length || left.some(x => right.some(y => pathsCollide(x, y)));
}

function buildScopedItemPrompt(shift: NightShiftRecord, item: NightShiftItem, sourceVerifyCommand?: string): string {
  if (item.reconcileBranch) {
    return [
      "【收口合并任务】将已通过验收与红队复审的保留分支安全合入最新过夜集成分支。",
      "- 集成目标分支：" + shift.integrationBranch + "（当前工作树已基于该分支最新提交检出）",
      "- 待收口保留分支：" + item.reconcileBranch,
      ...(item.reconcileError ? ["- 上次自动合并拦截/冲突原因：" + item.reconcileError] : []),
      ...(sourceVerifyCommand ? ["- 原任务验收命令（解决冲突后须完整复跑通过）：" + sourceVerifyCommand] : []),
      "- 执行要求：先在当前工作树执行 `git merge --no-ff " + item.reconcileBranch + "` 合并保留分支，手工解决全部冲突并同时保留集成分支上已合入的兄弟任务成果与本任务验收成果，绝不吞掉任何一方改动。",
      "",
      "【原任务需求】",
      item.prompt,
    ].join("\n");
  }
  const ownAreas = normalizedAreas(item.touchedAreas);
  const siblings = shift.items
    .filter(other => other.id !== item.id && ["pending", "running", "merge_conflict"].includes(other.status))
    .map(other => ({ id: other.id, title: other.title, areas: normalizedAreas(other.touchedAreas) }))
    .filter(other => other.areas.length > 0);
  if (!ownAreas.length && !siblings.length) return item.prompt;
  const fence = [
    "【并发文件域隔离边界（Night Shift 自动注入）】",
    ...(ownAreas.length ? ["- 本子任务声明的文件域：" + ownAreas.join(", ")] : []),
    ...(siblings.length ? [
      "- 同批未完成兄弟任务独占禁改文件域（严禁触碰，合入前门禁会拦截越界改动）：",
      ...siblings.map(sibling => "  * " + sibling.id + "（" + sibling.title + "）：" + sibling.areas.join(", ")),
    ] : []),
  ];
  return item.prompt + "\n\n" + fence.join("\n");
}

function findSiblingScopeViolations(shift: NightShiftRecord, item: NightShiftItem, workdir: string, compareBase: string) {
  if (item.reconcileBranch) return [];
  const ownAreas = normalizedAreas(item.touchedAreas);
  const siblings = shift.items
    .filter(other => other.id !== item.id && ["pending", "running", "merge_conflict"].includes(other.status))
    .map(other => ({ id: other.id, areas: normalizedAreas(other.touchedAreas) }))
    .filter(other => other.areas.length > 0);
  if (!siblings.length) return [];
  const changed = listWorktreeChangedPaths(workdir, compareBase);
  const violations: { file: string; ownerId: string }[] = [];
  for (const file of changed) {
    if (ownAreas.some(area => pathsCollide(file, area))) continue;
    const owner = siblings.find(sibling => sibling.areas.some(area => pathsCollide(file, area)));
    if (owner) violations.push({ file, ownerId: owner.id });
  }
  return violations;
}

function dependencies(ids?: string[]) {
  if (ids !== undefined && (!Array.isArray(ids) || ids.some(id => typeof id !== "string"))) {
    throw new Error("dependsOn 必须是子任务 id 数组");
  }
  return [...new Set((ids ?? []).map(id => id.trim()).filter(Boolean))];
}

function belongsToItem(child: ThreadRecord, shift: NightShiftRecord, item: NightShiftItem) {
  return child.id === item.threadId && child.nightShiftId === shift.id && child.nightShiftItemId === item.id &&
    child.projectId === shift.projectId && child.workspaceMode === "worktree" && child.baseBranch === shift.integrationBranch;
}

function mergedItem(shift: NightShiftRecord, item: NightShiftItem, child?: ThreadRecord): NightShiftItem | undefined {
  if (child?.status !== "merged") return;
  const pending: NightShiftItem = { ...item, status: "pending", commitHash: null, finishedAt: null,
    error: "原线程已合入，尚无法确认对应的集成分支提交，已暂停等待复查。" };
  if (!belongsToItem(child, shift, item) || !child.branchName) return pending;
  const ref = "refs/heads/" + shift.integrationBranch;
  const receipt = child.timeline.findLast(event => event.stage === "merged" && event.actor === "remio" &&
    event.title === "Merged" && [`Merged into ${shift.integrationBranch}`, `已同步外部合入 ${shift.integrationBranch}`].includes(event.summary));
  try {
    // The source branch may already have been deleted. The target reflog names the source of a merge.
    const prefix = "merge " + child.branchName + ":";
    const log = git(shift.integrationWorkdir, "reflog", "show", "-1", "--fixed-strings", "--grep-reflog=" + prefix,
      "--format=%H%x00%gs", ref).trimEnd().split("\0");
    const commitHash = log[1]?.startsWith(prefix) ? log[0] : receipt ? item.commitHash : null;
    if (commitHash) git(shift.integrationWorkdir, "merge-base", "--is-ancestor", commitHash, ref);
    else if (!receipt) return pending;
    return { ...item, status: "completed", commitHash, error: null, summary: child.lastReview?.humanSummary ?? item.summary,
      finishedAt: receipt?.at ?? child.updatedAt };
  } catch {
    return pending;
  }
}

function morningNumstat(shift: NightShiftRecord) {
  const cwd = shift.integrationWorkdir;
  if (!existsSync(path.join(cwd, ".git"))) return null;
  try {
    const base = git(cwd, "merge-base", shift.baseBranch, "HEAD").trim();
    const paths = ["--", ".", ...worktreeExcludes];
    const diff = () => git(cwd, "diff", "--find-renames", "--no-ext-diff", "--numstat", "-z", base, ...paths);
    const untracked = git(cwd, "ls-files", "--others", "--exclude-standard", "-z", ...paths);
    let stats: string;
    if (!untracked) {
      stats = diff();
    } else {
      // Include untracked paths in the same rename/binary-aware diff without staging them in the user's index.
      const index = git(cwd, "rev-parse", "--path-format=absolute", "--git-path", "index").trimEnd();
      const dir = mkdtempSync(path.join(tmpdir(), "remio-report-"));
      const savedIndex = process.env.GIT_INDEX_FILE;
      try {
        const files = path.join(dir, "paths");
        writeFileSync(files, untracked);
        const copy = path.join(dir, "index");
        if (existsSync(index)) copyFileSync(index, copy);
        // All Git calls in this scope are synchronous.
        process.env.GIT_INDEX_FILE = copy;
        git(cwd, "--literal-pathspecs", "add", "--intent-to-add", "--pathspec-from-file=" + files, "--pathspec-file-nul");
        stats = diff();
      } finally {
        if (savedIndex === undefined) delete process.env.GIT_INDEX_FILE;
        else process.env.GIT_INDEX_FILE = savedIndex;
        rmSync(dir, { recursive: true, force: true });
      }
    }
    const rows = stats.split("\0");
    let files = 0, added = 0, deleted = 0;
    for (let i = 0; i < rows.length - 1; i++) {
      const row = rows[i];
      const first = row.indexOf("\t");
      const second = row.indexOf("\t", first + 1);
      files++;
      added += Number(row.slice(0, first)) || 0;
      deleted += Number(row.slice(first + 1, second)) || 0;
      if (second === row.length - 1) i += 2; // A rename has two following NUL-terminated paths.
    }
    return { files, added, deleted };
  } catch {
    return null;
  }
}

function checkUniqueIds(items: NightShiftItem[]) {
  if (new Set(items.map(item => item.id)).size !== items.length) throw new Error("子任务 id 不能重复");
  return items;
}

export function formatNightShiftThreadTitle(index: number, rawTitle: string): string {
  const trimmed = rawTitle.trim() || "子任务";
  const prefix = String(index + 1).padStart(2, "0");
  if (/^\d{2,3}(?:[\s._、:-]+|$)/.test(trimmed)) return trimmed.slice(0, 120);
  return (prefix + " " + trimmed).slice(0, 120);
}

function normalizeDraftItems(drafts: NightShiftItemDraft[], defaultModel: ModelPreference, maxItems: number): NightShiftItem[] {
  return checkUniqueIds(drafts
    .map((draft, index) => ({
      id: draft.id?.trim() || "item-" + (index + 1),
      dependsOn: dependencies(draft.dependsOn),
      touchedAreas: normalizedAreas(draft.touchedAreas),
      title: (draft.title?.trim() || draft.prompt.trim().split(/\r?\n/)[0] || "子任务").slice(0, 80),
      prompt: draft.prompt.trim(),
      modelPreference: normalizeModel(draft.modelPreference, defaultModel),
      status: "pending" as const,
      threadId: null,
      commitHash: null,
      summary: null,
      error: null,
      startedAt: null,
      finishedAt: null,
    }))
    .filter(item => item.prompt.length > 0)
    .slice(0, maxItems));
}

interface PlannerResult {
  title?: string;
  items?: NightShiftItemDraft[];
}

export function acceptIntegrationRepairReview(child: Pick<ThreadRecord, "workdir" | "branchName">,
  receipt: { head: string; outputFilePath: string; outputText: string }) {
  const review = extractJsonResult<{ passed?: unknown; humanSummary?: unknown; findings?: unknown }>(receipt.outputFilePath, receipt.outputText);
  if (typeof review?.humanSummary !== "string" || !review.humanSummary.trim() || !Array.isArray(review.findings)) {
    throw new Error("集成修复复审结果无效：需要非空 humanSummary 和 findings 数组");
  }
  if (review.passed !== true || review.findings.some(f => f?.severity === "blocking" || f?.level === "blocking")) {
    throw new Error("集成修复复审未通过：" + review.humanSummary);
  }
  const status = inspectMainWorkspaceStatus(child.workdir);
  if (status.isDirty || status.currentBranch !== child.branchName || git(child.workdir, "rev-parse", "HEAD").trim() !== receipt.head) {
    throw new Error("集成修复复审后工作树或 HEAD 已变更，已中止合入");
  }
  return review.humanSummary.trim();
}

interface ActiveShift {
  controller: AbortController;
  done: Promise<void>;
  children: Map<string, Promise<void>>;
  cancelled: Promise<void>;
  cancelChildren: () => void;
}

export interface NightShiftControllerOptions {
  buildWeb?: (root: string) => Promise<void>;
  store: RemioStore;
  orchestrator: RemioOrchestrator;
  runner: StageRunner;
  decisionBridge?: DecisionCardBridge;
  promptsDir?: string;
  reviewAgent?: AgentId;
}

export class NightShiftController {
  private readonly buildWeb?: NightShiftControllerOptions["buildWeb"];
  private readonly store: RemioStore;
  private readonly orchestrator: RemioOrchestrator;
  private readonly runner: StageRunner;
  private readonly decisionBridge?: DecisionCardBridge;
  private readonly promptsDir: string;
  private readonly reviewAgent: AgentId;
  private readonly active = new Map<string, ActiveShift>();

  constructor(options: NightShiftControllerOptions) {
    this.buildWeb = options.buildWeb;
    this.store = options.store;
    this.orchestrator = options.orchestrator;
    this.orchestrator.setNightShiftActivityCheck(id => this.isActive(id));
    this.runner = options.runner;
    this.decisionBridge = options.decisionBridge;
    this.promptsDir = options.promptsDir ?? path.resolve("prompts");
    this.reviewAgent = resolveReviewAgent(options.reviewAgent);
  }

  private shift(id: string): NightShiftRecord {
    const record = this.store.getNightShift(id);
    if (!record) throw new Error("未找到过夜队列：" + id);
    return record;
  }

  private template(name: string, fallback: string): string {
    const file = path.join(this.promptsDir, name + ".md");
    return existsSync(file) ? readFileSync(file, "utf8") : fallback;
  }

  private launch(id: string, work: (run: ActiveShift) => Promise<void>) {
    if (this.active.has(id)) return;
    const controller = new AbortController();
    const { promise, resolve } = Promise.withResolvers<void>();
    const cancel = Promise.withResolvers<void>();
    const entry: ActiveShift = { controller, done: promise, children: new Map(), cancelled: cancel.promise, cancelChildren: cancel.resolve };
    this.active.set(id, entry);
    resolve((async () => {
      try {
        await work(entry);
      } catch (error) {
        if (controller.signal.aborted) return;
        controller.abort();
        entry.cancelChildren();
        await Promise.allSettled(entry.children.values());
        const message = "过夜队列执行异常：" + (error instanceof Error ? error.message : String(error));
        const current = this.store.getNightShift(id);
        if (current) {
          this.store.updateNightShift(id, { status: "failed", error: message, currentItemIndex: null });
          this.writeMorningReport(id);
          const failed = this.store.getNightShift(id);
          if (failed) await this.decisionBridge?.notifyNightShiftOutcome(failed);
        }
      } finally {
        if (this.active.get(id) === entry) this.active.delete(id);
      }
    })());
  }

  isActive(id: string) {
    return this.active.has(id);
  }

  async waitForIdle(id: string): Promise<NightShiftRecord> {
    await this.active.get(id)?.done;
    return this.shift(id);
  }

  recoverOnStartup() {
    for (const shift of this.store.listNightShifts()) {
      if (this.active.has(shift.id)) continue;
      if (shift.status === "planning" || shift.status === "running") {
        let hasAttachedChild = false;
        const items = shift.items.map(item => {
          if (item.status !== "running") return item;
          const child = item.threadId ? this.store.getThread(item.threadId) : undefined;
          const attached = child && belongsToItem(child, shift, item) && this.orchestrator.isActive(child.id);
          hasAttachedChild ||= shift.status === "running" && Boolean(attached);
          const reconciled = mergedItem(shift, item, child);
          return { ...item, status: "pending" as const,
            error: reconciled?.error ?? (attached || reconciled ? null : "服务重启中断，已重置为待执行") };
        });
        if (hasAttachedChild) {
          this.store.updateNightShift(shift.id, {
            status: "running",
            pauseReason: null,
            currentItemIndex: null,
            items,
          });
          this.launch(shift.id, run => this.runLoop(shift.id, run));
        } else {
          this.store.updateNightShift(shift.id, {
            status: "paused",
            pauseReason: "服务重启导致过夜队列中断，可点击「继续过夜」从断点接着跑。",
            currentItemIndex: null,
            items,
          });
        }
      }
    }
  }

  async createNightShift(input: CreateNightShiftInput): Promise<NightShiftRecord> {
    if (!input.projectPath?.trim()) throw new Error("请填写项目目录");
    const hasManualItems = Array.isArray(input.items) && input.items.some(item => item.prompt?.trim());
    if (!input.goal?.trim() && !hasManualItems) throw new Error("请填写过夜总目标或至少一条子任务");
    const maxConcurrency = concurrency(input.maxConcurrency);
    const peakConcurrency = concurrency(input.peakConcurrency, true);
    const projectPath = path.resolve(input.projectPath);
    if (!existsSync(projectPath) && !input.createDirIfMissing) throw new Error("项目目录不存在");
    const repo = input.createDirIfMissing || input.initGitIfMissing
      ? initProjectDir(projectPath, !!input.initGitIfMissing)
      : detectRepo(projectPath);
    if (!repo.isGitRepo || !repo.repoRoot) {
      throw new Error("Night Shift 过夜模式需要 Git 仓库以启用独立集成分支隔离");
    }

    const old = this.store.listProjects().find(project => path.relative(project.path, projectPath) === "");
    const now = new Date().toISOString();
    const project = this.store.upsertProject({
      id: old?.id ?? randomUUID(),
      name: path.basename(projectPath),
      path: projectPath,
      isGitRepo: repo.isGitRepo,
      defaultBranch: repo.currentBranch,
      createdAt: old?.createdAt ?? now,
      lastUsedAt: now,
    });

    const id = randomUUID();
    const shortId = id.slice(0, 8);
    const modelPreference = normalizeModel(input.modelPreference, "auto");
    const reviewAgent = normalizeReviewAgent(input.reviewAgent);
    const maxItems = Math.round(clampNumber(input.maxItems, 6, 1, 15));
    const maxHours = clampNumber(input.maxHours, 8, 0.05, 24);
    const maxConsecutiveFailures = Math.round(clampNumber(input.maxConsecutiveFailures, 2, 1, 5));
    const autoStart = input.autoStart ?? true;
    const goal = input.goal?.trim() || "按自定义队列连续执行 " + (input.items?.length ?? 0) + " 项子任务";
    const title = input.title?.trim() || goal.split(/\r?\n/)[0].slice(0, 60) || "过夜长跑任务";

    const initialItems = hasManualItems ? normalizeDraftItems(input.items!, modelPreference, maxItems) : [];
    const tree = createThreadWorktree(repo.repoRoot, "ns-" + shortId, title);

    const record = this.store.saveNightShift({
      id,
      projectId: project.id,
      title,
      goal,
      baseBranch: tree.baseBranch,
      integrationBranch: tree.branchName,
      integrationWorkdir: tree.worktreePath,
      autoStart,
      modelPreference,
      ...(reviewAgent && { reviewAgent }),
      maxItems,
      maxConcurrency,
      peakConcurrency,
      maxHours,
      deadlineAt: null,
      maxConsecutiveFailures,
      consecutiveFailures: 0,
      status: hasManualItems ? (autoStart ? "running" : "awaiting_approval") : "planning",
      pauseReason: null,
      currentItemIndex: null,
      items: initialItems,
      reportPath: null,
      morningSummary: null,
      createdAt: now,
      updatedAt: now,
      startedAt: null,
      finishedAt: null,
      error: null,
    });

    if (hasManualItems) {
      if (autoStart) this.launch(id, run => this.runLoop(id, run));
    } else {
      this.launch(id, run => this.planQueue(id, run));
    }
    return record;
  }

  private async planQueue(id: string, run: ActiveShift) {
    const { signal } = run.controller;
    const shift = this.shift(id);
    const plannerThreadId = "ns-" + id.slice(0, 8);
    const outDir = path.join(shift.integrationWorkdir, ".remio", "outputs");
    mkdirSync(outDir, { recursive: true });
    const outputFilePath = path.join(outDir, "nightshift-plan.json");

    const prompt = [
      this.template("neon-nightshift-planner", "Return a JSON object with title and items[] for Night Shift."),
      "项目默认分支：" + shift.baseBranch,
      "最大子任务数（maxItems）：" + shift.maxItems,
      "并发上限：" + concurrency(shift.maxConcurrency),
      "过夜时间预算（小时）：" + shift.maxHours,
      "默认模型策略：" + shift.modelPreference,
      "用户过夜总目标：\n" + shift.goal,
      "Write the JSON result to " + outputFilePath,
    ].join("\n\n");

    try {
      const stageResult = await this.runner.runStage({
        threadId: plannerThreadId,
        stage: "plan",
        round: 1,
        agent: "gemini-neon",
        workdir: shift.integrationWorkdir,
        prompt,
        resume: false,
        outputFilePath,
      }, signal);
      signal.throwIfAborted();
      const parsed = extractJsonResult<PlannerResult>(outputFilePath, stageResult.outputText);
      const rawItems = Array.isArray(parsed.items) ? parsed.items : [];
      const drafts: NightShiftItemDraft[] = rawItems
        .filter(item => typeof item?.prompt === "string" && item.prompt.trim().length > 0)
        .map(item => ({
          id: typeof item.id === "string" ? item.id : undefined,
          dependsOn: item.dependsOn,
          touchedAreas: item.touchedAreas,
          title: typeof item.title === "string" ? item.title : undefined,
          prompt: item.prompt!.trim(),
          modelPreference: normalizeModel(item.modelPreference, shift.modelPreference),
        }));
      if (drafts.length === 0) throw new Error("Neon 规划未返回有效子任务列表");
      const items = normalizeDraftItems(drafts, shift.modelPreference, shift.maxItems);
      const nextTitle = parsed.title?.trim() && shift.title === shift.goal.split(/\r?\n/)[0].slice(0, 60)
        ? parsed.title.trim().slice(0, 80)
        : shift.title;
      const updated = this.store.updateNightShift(id, {
        title: nextTitle,
        items,
        status: shift.autoStart ? "running" : "awaiting_approval",
        error: null,
      });
      if (updated.autoStart) await this.runLoop(id, run);
    } finally {
      try { await this.runner.cleanupThread(plannerThreadId); } catch { /* Best-effort planner rule cleanup. */ }
    }
  }

  private pruneDependencies(id: string) {
    let shift = this.shift(id);
    for (;;) {
      const byId = new Map(shift.items.map(item => [item.id, item.status]));
      let changed = false;
      const items = shift.items.map(item => {
        if (item.status !== "pending") return item;
        const blocked = item.dependsOn?.find(dep => !byId.has(dep) || ["failed", "merge_conflict", "skipped"].includes(byId.get(dep)!));
        if (!blocked) return item;
        changed = true;
        const depStatus = byId.get(blocked);
        const reason = !byId.has(blocked) ? "不存在" : depStatus === "merge_conflict" ? "待合并冲突" : "未成功完成";
        return { ...item, status: "skipped" as const, error: "上游依赖 " + blocked + " " + reason, finishedAt: new Date().toISOString() };
      });
      if (!changed) return shift;
      shift = this.store.updateNightShift(id, { items });
    }
  }

  private async runLoop(id: string, run: ActiveShift) {
    let shift = this.shift(id);
    const startedAt = shift.startedAt ?? new Date().toISOString();
    const deadlineAt = shift.deadlineAt ?? new Date(Date.now() + shift.maxHours * 3600_000).toISOString();
    this.store.updateNightShift(id, { status: "running", startedAt, deadlineAt, pauseReason: null, error: null });
    const project = this.store.getProject(shift.projectId);
    if (!project) throw new Error("关联项目不存在");

    let tail = Promise.resolve();
    const enqueue = (merge: () => Promise<void>) => {
      const turn = tail.then(merge);
      tail = turn.catch(() => { /* Each owner records its own merge failure. */ });
      return turn;
    };
    let pauseReason: string | null = null;
    let timedOut = false;
    const deadline = Date.parse(deadlineAt);
    const deadlineReason = "已到达设定的过夜时间上限，剩余子任务留待下次继续。";
    while (!run.controller.signal.aborted) {
      shift = this.shift(id);
      for (const item of shift.items) {
        if (item.status !== "pending" || !item.threadId) continue;
        const result = mergedItem(shift, item, this.store.getThread(item.threadId));
        if (result) {
          this.patchItem(id, item.id, result);
          pauseReason ??= result.error;
        }
      }
      shift = pauseReason ? this.shift(id) : this.pruneDependencies(id);
      const pending = shift.items.filter(item => item.status === "pending");
      if (!pending.length && !run.children.size) break;
      if (!timedOut && Date.now() >= deadline) {
        timedOut = true;
        this.store.updateNightShift(id, { pauseReason: pauseReason ?? deadlineReason });
        this.writeMorningReport(id);
      }
      if (!pauseReason && shift.consecutiveFailures >= shift.maxConsecutiveFailures) {
        pauseReason = "连续 " + shift.consecutiveFailures + " 个子任务未通过验收，已自动熔断暂停以保护额度。";
      }
      if (!timedOut && !pauseReason) {
        const completed = new Set(shift.items.filter(item => item.status === "completed").map(item => item.id));
        const occupied = shift.items.filter(item => run.children.has(item.id));
        for (const item of pending) {
          if (Date.now() >= deadline) break;
          if (run.controller.signal.aborted || run.children.size >= concurrency(shift.maxConcurrency)) break;
          if (item.dependsOn?.some(dep => !completed.has(dep)) || occupied.some(other => areasOverlap(other.touchedAreas, item.touchedAreas))) continue;
          occupied.push(item);
          const index = shift.items.indexOf(item);
          const task = this.runItem(shift, project.path, item, index, run, enqueue)
            .finally(() => run.children.delete(item.id));
          run.children.set(item.id, task);
        }
        if (Date.now() >= deadline) continue;
      }
      if (run.children.size) {
        if (timedOut) {
          await Promise.race(run.children.values());
        } else {
          const wake = Promise.withResolvers<void>();
          const wakeScheduler = () => wake.resolve();
          const timer = setTimeout(wakeScheduler, Math.max(0, deadline - Date.now()));
          run.controller.signal.addEventListener("abort", wakeScheduler, { once: true });
          try {
            await Promise.race([...run.children.values(), wake.promise]);
          } finally {
            clearTimeout(timer);
            run.controller.signal.removeEventListener("abort", wakeScheduler);
          }
        }
        if (!run.controller.signal.aborted && this.shift(id).items.some(item => item.status === "pending" || item.status === "running")) {
          if (timedOut || Date.now() < deadline) this.writeMorningReport(id);
        }
      } else {
        if (!timedOut && !pauseReason) {
          // Missing and failed dependencies were pruned. Only cycles and their descendants remain.
          for (const item of pending) this.patchItem(id, item.id, {
            status: "skipped", error: "依赖环阻塞：" + item.dependsOn?.join("、"), finishedAt: new Date().toISOString(),
          });
        }
        break;
      }
    }
    await Promise.all(run.children.values());
    if (run.controller.signal.aborted) return;
    const status = pauseReason ? "paused" : "completed";
    if (timedOut && !pauseReason) pauseReason = deadlineReason;
    this.store.updateNightShift(id, {
      status, pauseReason, currentItemIndex: null, finishedAt: status === "completed" ? new Date().toISOString() : null,
    });
    this.writeMorningReport(id);
    await this.decisionBridge?.notifyNightShiftOutcome(this.shift(id));
  }

  private async runItem(
    shift: NightShiftRecord, projectPath: string, item: NightShiftItem, index: number, run: ActiveShift,
    enqueue: (merge: () => Promise<void>) => Promise<void>,
  ) {
    const { signal } = run.controller;
    let childId: string | undefined;
    let verifiedReady = false;
    let verifiedSummary: string | null = null;
    try {
      signal.throwIfAborted();
      const previous = item.threadId ? this.store.getThread(item.threadId) : undefined;
      const reconciled = mergedItem(shift, item, previous);
      if (reconciled) {
        this.patchItem(shift.id, item.id, reconciled);
        return;
      }
      this.patchItem(shift.id, item.id, { status: "running", startedAt: new Date().toISOString(), error: null });
      const owned = previous && belongsToItem(previous, shift, item) ? previous : undefined;
      // Startup recovery can reattach to a worker that is already running.
      const attached = owned && this.orchestrator.isActive(owned.id);
      if (previous && !attached) this.assertChildCanRetry(previous);
      const workspaceIssue = owned && this.orchestrator.workspaceError(owned);
      if (workspaceIssue && (attached || owned?.status === "ready_to_merge")) throw new Error(workspaceIssue);
      const childToResume = owned && !workspaceIssue && (attached || owned.status === "ready_to_merge" || owned.status === "failed")
        ? owned : undefined;
      // A retried child may predate other merges into the integration branch.
      const base = childToResume ? getWorktreeStartCommit(childToResume.workdir, childToResume.branchName!)
        : git(shift.integrationWorkdir, "rev-parse", shift.integrationBranch).trim();
      const sourceThread = item.reconcileSourceThreadId ? this.store.getThread(item.reconcileSourceThreadId) : undefined;
      const latestShift = this.shift(shift.id);
      const scopedPrompt = buildScopedItemPrompt(latestShift, item, sourceThread?.mandate?.verifyCommand);
      const threadTitle = item.reconcileBranch ? ("收口合并：" + item.title) : formatNightShiftThreadTitle(index, item.title);
      const child = childToResume ?? await this.orchestrator.createThread({
        projectPath, title: threadTitle, prompt: scopedPrompt,
        workspaceMode: "worktree", executionMode: "auto",
        modelPreference: item.modelPreference === "auto" ? shift.modelPreference : item.modelPreference,
        ...(shift.reviewAgent && { reviewAgent: shift.reviewAgent }),
        baseBranch: shift.integrationBranch, nightShiftId: shift.id, nightShiftItemId: item.id,
      });
      childId = child.id;
      this.patchItem(shift.id, item.id, { threadId: child.id });
      if (childToResume?.status === "failed" && !attached) {
        await this.orchestrator.resumeThread(child.id, { allowRestart: true, targetStage: item.retryTargetStage });
      }
      const final = await Promise.race([this.orchestrator.waitForIdle(child.id), run.cancelled]);
      signal.throwIfAborted();
      if (!final) return;
      if (final.status !== "ready_to_merge" || final.lastSnapshot?.verifyExitCode !== 0 || !final.lastReview?.passed) {
        const reason = final.status === "blocked_on_human" ? "子任务等待人工确认" : "子任务未通过验收（状态：" + final.status + "）";
        if (item.reconcileBranch && item.reconcileSourceThreadId) {
          // Keep the original verified branch linked and retryable when a reconciliation attempt stops early.
          this.patchItem(shift.id, item.id, {
            status: "merge_conflict", threadId: item.reconcileSourceThreadId, firstPass: false,
            error: "收口合并未完成（原验证分支仍保留）：" + (final.error ?? reason),
            summary: final.lastReview?.humanSummary ?? null, finishedAt: new Date().toISOString(),
          });
        } else {
          this.patchItem(shift.id, item.id, {
            status: "failed", firstPass: false, error: final.error ?? reason,
            summary: final.lastReview?.humanSummary ?? null, finishedAt: new Date().toISOString(),
          });
        }
        return;
      }
      verifiedReady = true;
      verifiedSummary = final.lastReview.humanSummary;
      await enqueue(async () => {
        signal.throwIfAborted();
        const assertScope = (compareBase: string) => {
          const violations = findSiblingScopeViolations(this.shift(shift.id), item, final.workdir, compareBase);
          if (!violations.length) return;
          const detail = violations.slice(0, 8).map(v => v.file + "（归属 " + v.ownerId + "）").join("、");
          const suffix = violations.length > 8 ? " 等共 " + violations.length + " 处" : "";
          throw new Error("越界修改同批兄弟任务独占文件域，已拦截自动合入并保留分支：" + detail + suffix);
        };
        assertScope(base ?? shift.integrationBranch);
        let repaired = false;
        if (base !== git(shift.integrationWorkdir, "rev-parse", shift.integrationBranch).trim()) {
          repaired = await this.rebaseAndVerify(shift, final, signal);
        }
        let summary = final.lastReview!.humanSummary;
        if (repaired) {
          assertScope(shift.integrationBranch);
          signal.throwIfAborted();
          const review = await this.reviewIntegrationRepair(shift, final, signal);
          summary = acceptIntegrationRepairReview(final, review);
        }
        signal.throwIfAborted();
        const { merge } = await this.orchestrator.mergeThread(child.id, item.title, shift.integrationWorkdir);
        if (!merge.merged) throw new Error([merge.message, ...merge.conflictFiles].join(" "));
        const oldSourceId = item.reconcileSourceThreadId;
        this.patchItem(shift.id, item.id, {
          status: "completed", commitHash: merge.commitHash, summary,
          reconcileBranch: undefined, reconcileSourceThreadId: undefined, reconcileError: undefined,
          firstPass: item.firstPass !== false && !item.reconcileBranch && final.rounds === 1 && !repaired,
          finishedAt: new Date().toISOString(),
        });
        if (oldSourceId && oldSourceId !== child.id) {
          try { await this.orchestrator.discardThread(oldSourceId); } catch { /* Best-effort cleanup after reconciliation succeeded. */ }
        }
      });
    } catch (error) {
      let message = error instanceof Error ? error.message : String(error);
      if (!signal.aborted && verifiedReady && childId) {
        // Never discard an already verified & red-team-approved branch on merge/rebase/scope conflict.
        this.patchItem(shift.id, item.id, {
          status: "merge_conflict", firstPass: false, summary: verifiedSummary,
          error: message, finishedAt: new Date().toISOString(),
        });
        return;
      }
      let discarded = true;
      if (childId) {
        try { await this.orchestrator.discardThread(childId); }
        catch (cleanup) {
          discarded = false;
          message += " / 子线程清理失败：" + String(cleanup);
        }
      }
      if (signal.aborted && discarded) {
        this.patchItem(shift.id, item.id, { status: "pending", finishedAt: null, error: "已暂停，等待继续" });
      } else if (item.reconcileBranch && item.reconcileSourceThreadId) {
        this.patchItem(shift.id, item.id, {
          status: "merge_conflict", threadId: item.reconcileSourceThreadId, firstPass: false,
          error: "收口合并中断（原验证分支仍保留）：" + message, finishedAt: new Date().toISOString(),
        });
      } else {
        this.patchItem(shift.id, item.id, { status: "failed", firstPass: false, error: message, finishedAt: new Date().toISOString() });
      }
    }
  }

  private async rebaseAndVerify(shift: NightShiftRecord, child: ThreadRecord, signal: AbortSignal) {
    const mandate = child.mandate;
    const verifyCommand = mandate?.verifyCommand?.trim();
    if (!mandate || !verifyCommand) throw new Error("子任务缺少原验收命令");
    const workdir = child.workdir;
    const agent = child.activeAgent ?? mandate.workerAgent;
    const check = async () => {
      signal.throwIfAborted();
      if (detectRepo(workdir).currentBranch !== child.branchName) throw new Error("子工作树未回到任务分支");
      const rebase = rebaseWorktreeOntoBranch(workdir, shift.integrationBranch, child.title);
      if (!rebase.rebased) return rebase.message;
      const proofDir = path.join(workdir, ".remio", "integration", "proofs");
      mkdirSync(proofDir, { recursive: true });
      const project = this.store.getProject(shift.projectId);
      const venvEnv = project && detectProjectPythonVenv(project.path)?.env;
      const snapshot = await reverifyCommand(verifyCommand, workdir, {
        ...venvEnv,
        REMIO_PROOF_DIR: proofDir, REMIO_PROOF_MANIFEST: path.join(proofDir, "manifest.json"),
        REMIO_ROUND: String(child.rounds), REMIO_THREAD_ID: child.id,
      }, signal);
      return snapshot.verifyExitCode === 0 ? null : "集成复验退出码 " + snapshot.verifyExitCode + "\n" + snapshot.verifyOutputTail;
    };
    const issue = await check();
    if (!issue) return false;
    const current = this.shift(shift.id);
    signal.throwIfAborted();
    if ((current.deadlineAt && Date.now() >= Date.parse(current.deadlineAt)) || current.consecutiveFailures >= current.maxConsecutiveFailures) {
      throw new Error(issue);
    }
    await this.runner.runStage({
      threadId: child.id, stage: "execute", round: child.rounds + 1, agent, workdir, resume: true,
      outputFilePath: path.join(workdir, ".remio", "outputs", "integration-repair.txt"),
      prompt: [
        "修复本子任务的集成问题，保留集成分支和本任务的修改。若有冲突，在当前任务分支完成 rebase 并解决冲突。",
        "集成目标分支：" + shift.integrationBranch, "原任务：" + JSON.stringify(mandate),
        "修复后将复跑原验收命令：" + verifyCommand, issue,
      ].join("\n"),
    }, signal);
    const remaining = await check();
    if (remaining) throw new Error("一次集成修复后仍未通过：" + remaining);
    return true;
  }

  private async reviewIntegrationRepair(shift: NightShiftRecord, child: ThreadRecord, signal: AbortSignal) {
    const { workdir, mandate } = child;
    const base = shift.integrationBranch;
    commitWorktreeChanges(workdir, base, child.title);
    const head = git(workdir, "rev-parse", "HEAD").trim();
    const recent = git(workdir, "log", "-n", "5", "--oneline", base).trimEnd();
    const diff = getWorktreeDiff(workdir, base);
    const patch = truncatePatch(diff.files.map(file => file.patch).join("\n"));
    const outputFilePath = path.join(workdir, ".remio", "outputs", "integration-repair-review.json");
    const result = await this.runner.runStage({
      threadId: child.id, stage: "review", round: child.rounds + 1, agent: shift.reviewAgent ?? this.reviewAgent, workdir, resume: false, outputFilePath,
      prompt: [
        "复审集成修复，核查冲突处理或修复是否吞掉集成分支上其他任务的修改，或破坏原任务契约。请只读检查所列提交。",
        "将标准 JSON { passed, humanSummary, findings } 写入 " + outputFilePath + "，阻断问题标记为 blocking。严禁输出 U+00B7 中点字符。",
        "原任务契约：" + JSON.stringify({ summary: mandate!.summary, goals: mandate!.goals, doneChecks: mandate!.doneChecks }),
        "集成目标分支 " + base + " 的近期提交：\n" + recent,
        "待合入 HEAD：" + head, "相对集成分支的 diff：\n" + patch,
      ].join("\n"),
    }, signal);
    return { head, outputFilePath, outputText: result.outputText };
  }

  private patchItem(shiftId: string, itemId: string, patch: Partial<NightShiftItem>) {
    const shift = this.shift(shiftId);
    const items = shift.items.map(item => (item.id === itemId ? { ...item, ...patch } : item));
    const running = items.filter(item => item.status === "running");
    this.store.updateNightShift(shiftId, {
      items, currentItemIndex: running.length ? items.indexOf(running[0]) : null,
      peakConcurrency: Math.max(shift.peakConcurrency ?? 0, running.length),
      consecutiveFailures: patch.status === "completed" ? 0 : shift.consecutiveFailures + Number(patch.status === "failed"),
    });
  }

  private writeMorningReport(id: string) {
    const shift = this.store.getNightShift(id);
    if (!shift) return;
    const project = this.store.getProject(shift.projectId);
    const root = project ? detectRepo(project.path).repoRoot : null;
    const completed = shift.items.filter(item => item.status === "completed");
    const conflicts = shift.items.filter(item => item.status === "merge_conflict");
    const failed = shift.items.filter(item => item.status === "failed");
    const pending = shift.items.filter(item => item.status === "pending");
    const skipped = shift.items.filter(item => item.status === "skipped");

    const diff = morningNumstat(shift);
    const durationMin = shift.startedAt
      ? Math.max(1, Math.round(((shift.finishedAt ? Date.parse(shift.finishedAt) : Date.now()) - Date.parse(shift.startedAt)) / 60_000))
      : 0;

    const summaryDetails = [
      "完成 " + completed.length + " 项",
      conflicts.length ? "待合并冲突 " + conflicts.length + " 项（分支已保留）" : "",
      failed.length ? "失败 " + failed.length + " 项" : "",
      pending.length ? "待跑 " + pending.length + " 项" : "",
      skipped.length ? "跳过 " + skipped.length + " 项" : "",
      diff ? "累计改动 " + diff.files + " 个文件（+" + diff.added + " / -" + diff.deleted + "）" : "",
    ].filter(Boolean);
    const summary = "共 " + shift.items.length + " 项子任务：" + summaryDetails.join("，") + "。";
    const attempted = completed.length + conflicts.length + failed.length;
    const firstPass = completed.filter(item =>
      item.firstPass ?? (item.threadId && this.store.getThread(item.threadId)?.rounds === 1)).length;
    const rate = attempted ? Math.round(firstPass * 100 / attempted) + "%（" + firstPass + "/" + attempted + "）" : "暂无已验收子任务";
    const countParts = [
      "完成 " + completed.length,
      ...(conflicts.length ? ["待合并冲突 " + conflicts.length] : []),
      "失败 " + failed.length,
      "跳过 " + skipped.length,
    ];
    const efficiency = [
      "一轮通过率 " + rate, "总耗时约 " + durationMin + " 分钟",
      "并发上限 " + concurrency(shift.maxConcurrency) + " 路，实际最高 " + (shift.peakConcurrency ?? (attempted ? 1 : 0)) + " 路",
      countParts.join(" / "),
    ].join("，");

    const lines = [
      "# Night Shift 早安战报：" + shift.title,
      "",
      "- **集成目标分支**：`" + shift.integrationBranch + "`（基准分支：`" + shift.baseBranch + "`）",
      "- **当前状态**：" + shift.status + (shift.pauseReason ? "（" + shift.pauseReason + "）" : ""),
      "- **执行统计**：" + summary,
      ...(shift.postMergeNotice ? ["- **合并生效提示**：" + shift.postMergeNotice.message] : []),
      "",
      "## 过夜效率体检",
      "",
      efficiency,
      "",
      "## 子任务交付清单",
      "",
      ...shift.items.map((item, idx) => {
        const mark = {
          completed: "[完成]",
          merge_conflict: "[待合并冲突]",
          failed: "[失败]",
          skipped: "[跳过]",
          running: "[执行中]",
          pending: "[待执行]",
        }[item.status];
        const hash = item.commitHash ? " `" + item.commitHash.slice(0, 7) + "`" : "";
        const note = item.status === "merge_conflict"
          ? [item.summary, item.error ? "保留分支待收口：" + item.error : ""].filter(Boolean).join(" / ")
          : (item.summary || item.error || "");
        return (idx + 1) + ". " + mark + " **" + item.title + "**" + hash + (note ? "\n   - " + note : "");
      }),
    ];

    let reportPath = shift.reportPath;
    if (root) {
      const dir = path.join(root, ".remio", "night-shifts", id);
      mkdirSync(dir, { recursive: true });
      reportPath = path.join(dir, "report.md");
      writeFileSync(reportPath, lines.join("\n").replaceAll("\u00b7", "/") + "\n", "utf8");
    }
    this.store.updateNightShift(id, { morningSummary: summary + "\n过夜效率体检：" + efficiency, reportPath });
  }

  async startNightShift(id: string): Promise<NightShiftRecord> {
    const shift = this.shift(id);
    if (this.active.has(id)) return shift;
    if (["merged", "discarded"].includes(shift.status)) throw new Error("该过夜队列已结束，无法继续运行");
    if (shift.items.length === 0) {
      this.store.updateNightShift(id, { status: "planning", error: null, pauseReason: null });
      this.launch(id, run => this.planQueue(id, run));
      return this.shift(id);
    }
    // Reset consecutive failure counter and extend deadline if resuming after a pause or completed timeout.
    const remainingPending = shift.items.some(item => item.status === "pending");
    if (!remainingPending) throw new Error("队列中没有待执行的子任务（可先新增或重置失败项）");
    const deadlineAt = new Date(Date.now() + shift.maxHours * 3600_000).toISOString();
    this.store.updateNightShift(id, {
      status: "running",
      consecutiveFailures: 0,
      pauseReason: null,
      error: null,
      finishedAt: null,
      deadlineAt,
    });
    this.launch(id, run => this.runLoop(id, run));
    return this.shift(id);
  }

  async pauseNightShift(id: string, cancelActive = true): Promise<NightShiftRecord> {
    const entry = this.active.get(id);
    if (entry) {
      entry.controller.abort();
      if (cancelActive) entry.cancelChildren();
      await entry.done;
    }
    if (["running", "planning"].includes(this.shift(id).status)) {
      this.store.updateNightShift(id, { status: "paused", pauseReason: "已手动暂停", currentItemIndex: null });
      this.writeMorningReport(id);
    }
    return this.shift(id);
  }

  updateNightShift(id: string, patch: UpdateNightShiftInput): NightShiftRecord {
    const shift = this.shift(id);
    const updates: Partial<NightShiftRecord> = {};
    if (patch.maxConcurrency !== undefined) updates.maxConcurrency = concurrency(patch.maxConcurrency);
    if (patch.peakConcurrency !== undefined) updates.peakConcurrency = concurrency(patch.peakConcurrency, true);
    if (patch.title !== undefined) {
      const trimmed = patch.title.trim();
      if (!trimmed) throw new Error("标题不能为空");
      updates.title = trimmed.slice(0, 120);
    }
    if (patch.maxHours !== undefined) updates.maxHours = clampNumber(patch.maxHours, shift.maxHours, 0.05, 24);
    if (patch.maxConsecutiveFailures !== undefined) {
      updates.maxConsecutiveFailures = Math.round(clampNumber(patch.maxConsecutiveFailures, shift.maxConsecutiveFailures, 1, 5));
    }
    if (patch.items !== undefined) {
      if (this.active.has(id) || shift.status === "running" || shift.status === "planning") {
        throw new Error("请先暂停过夜队列后再调整子任务列表");
      }
      if (["merged", "discarded"].includes(shift.status)) throw new Error("已结束的过夜队列不可修改列表");
      const existingById = new Map(shift.items.map(item => [item.id, item]));
      updates.items = checkUniqueIds(patch.items
        .filter(draft => draft.prompt?.trim())
        .map(draft => {
          const itemId = draft.id?.trim() || randomUUID();
          const prev = existingById.get(itemId);
          const nextStatus = draft.status ?? prev?.status ?? "pending";
          return {
            id: itemId,
            dependsOn: dependencies(draft.dependsOn ?? prev?.dependsOn),
            touchedAreas: normalizedAreas(draft.touchedAreas ?? prev?.touchedAreas),
            firstPass: prev?.firstPass,
            title: (draft.title?.trim() || draft.prompt.trim().split(/\r?\n/)[0]).slice(0, 80),
            prompt: draft.prompt.trim(),
            modelPreference: normalizeModel(draft.modelPreference, prev?.modelPreference ?? shift.modelPreference),
            status: nextStatus,
            threadId: nextStatus === "pending" && !(prev?.threadId && this.store.getThread(prev.threadId)?.status === "merged")
              ? null : (prev?.threadId ?? null),
            commitHash: nextStatus === "pending" ? null : (prev?.commitHash ?? null),
            summary: nextStatus === "pending" ? null : (prev?.summary ?? null),
            error: nextStatus === "pending" ? null : (prev?.error ?? null),
            startedAt: nextStatus === "pending" ? null : (prev?.startedAt ?? null),
            finishedAt: nextStatus === "pending" ? null : (prev?.finishedAt ?? null),
          };
        }));
    }
    return this.store.updateNightShift(id, updates);
  }

  getNightShiftDiff(id: string) {
    const shift = this.shift(id);
    if (!existsSync(path.join(shift.integrationWorkdir, ".git"))) return null;
    try {
      return getWorktreeDiff(shift.integrationWorkdir, shift.baseBranch);
    } catch {
      return null;
    }
  }

  private assertChildCanRetry(child: ThreadRecord) {
    if (child.status === "blocked_on_human") throw new Error("请先在子线程完成人工答复，再继续过夜子任务。");
    if (this.orchestrator.isActive(child.id) || ["queued", "planning", "executing", "supervising", "verifying", "reviewing"].includes(child.status)) {
      throw new Error("子线程正在处理中，请查看子线程进度，等待完成后再重试。");
    }
  }

  async retryNightShiftItem(id: string, itemId: string, options: { reuseThread?: boolean; targetStage?: ResumeTarget } = {}): Promise<NightShiftRecord> {
    const shift = this.shift(id);
    if (this.active.has(id) || shift.status === "running" || shift.status === "planning") {
      throw new Error("过夜队列正在运行中，请先暂停后再重试子任务");
    }
    if (["merged", "discarded"].includes(shift.status)) {
      throw new Error("该过夜队列已结束，无法重试子任务");
    }
    const target = shift.items.find(item => item.id === itemId);
    if (!target) throw new Error("未找到对应的过夜子任务");
    if (target.status === "completed") throw new Error("该子任务已完成，无需重试");
    const child = target.threadId ? this.store.getThread(target.threadId) : undefined;
    if (child) this.assertChildCanRetry(child);
    const reconciled = mergedItem(shift, target, child);
    if (reconciled?.status === "pending") {
      this.patchItem(id, itemId, reconciled);
      this.store.updateNightShift(id, { status: "paused", pauseReason: reconciled.error, finishedAt: null });
      this.writeMorningReport(id);
      return this.shift(id);
    }
    const downstream = new Set([itemId]);
    let count: number;
    do {
      count = downstream.size;
      for (const item of shift.items) {
        if (item.dependsOn?.some(dep => downstream.has(dep))) downstream.add(item.id);
      }
    } while (downstream.size > count);
    const reuse = options.reuseThread !== false && ((target.status === "failed" && child?.status === "failed") ||
      (child?.status === "ready_to_merge" && belongsToItem(child, shift, target)));
    const items = shift.items.map(item => {
      if (item.id === itemId) return reconciled ?? { ...item, status: "pending" as const, threadId: reuse ? target.threadId : null,
        retryTargetStage: options.targetStage, commitHash: null, summary: null, error: null, startedAt: null, finishedAt: null };
      if (downstream.has(item.id) && item.status === "skipped") return { ...item, status: "pending" as const, error: null, finishedAt: null };
      return item;
    });
    this.store.updateNightShift(id, { items, consecutiveFailures: 0 });
    if (reconciled && !items.some(item => item.status === "pending")) {
      this.launch(id, run => this.runLoop(id, run));
      return this.shift(id);
    }
    return this.startNightShift(id);
  }

  async reconcileConflictItem(id: string, itemId: string): Promise<NightShiftRecord> {
    const shift = this.shift(id);
    if (this.active.has(id) || shift.status === "running" || shift.status === "planning") {
      throw new Error("过夜队列正在运行中，请先暂停后再发起收口合并");
    }
    if (["merged", "discarded"].includes(shift.status)) {
      throw new Error("该过夜队列已结束，无法发起收口合并");
    }
    const target = shift.items.find(item => item.id === itemId);
    if (!target) throw new Error("未找到对应的过夜子任务");
    if (target.status === "completed") throw new Error("该子任务已完成，无需收口合并");
    const sourceThreadId = target.reconcileSourceThreadId ?? target.threadId;
    const source = sourceThreadId ? this.store.getThread(sourceThreadId) : undefined;
    if (!source || !source.branchName) throw new Error("未找到可收口的保留分支，无法发起收口合并");
    this.assertChildCanRetry(source);
    if (target.status !== "merge_conflict" && source.status !== "ready_to_merge") {
      throw new Error("仅支持对已通过验收的待合并冲突子任务发起收口合并");
    }
    if (existsSync(path.join(source.workdir, ".git"))) {
      commitWorktreeChanges(source.workdir, shift.integrationBranch, target.title);
    }
    const branchExists = git(shift.integrationWorkdir, "branch", "--list", source.branchName).trim().length > 0;
    if (!branchExists) throw new Error("保留分支 " + source.branchName + " 不存在，无法发起收口合并");
    const downstream = new Set([itemId]);
    let count: number;
    do {
      count = downstream.size;
      for (const item of shift.items) {
        if (item.dependsOn?.some(dep => downstream.has(dep))) downstream.add(item.id);
      }
    } while (downstream.size > count);
    const items = shift.items.map(item => {
      if (item.id === itemId) {
        return {
          ...item,
          status: "pending" as const,
          threadId: null,
          reconcileBranch: source.branchName!,
          reconcileSourceThreadId: source.id,
          reconcileError: target.reconcileError ?? target.error ?? undefined,
          commitHash: null,
          summary: null,
          error: null,
          startedAt: null,
          finishedAt: null,
        };
      }
      if (downstream.has(item.id) && item.status === "skipped") {
        return { ...item, status: "pending" as const, error: null, finishedAt: null };
      }
      return item;
    });
    this.store.updateNightShift(id, { items, consecutiveFailures: 0 });
    return this.startNightShift(id);
  }

  async mergeNightShift(id: string, commitMessage?: string) {
    const shift = this.shift(id);
    if (this.active.has(id) || shift.status === "running" || shift.status === "planning") {
      throw new Error("过夜队列仍在运行中，请先暂停或等待完成再合并");
    }
    if (shift.status === "merged" || shift.status === "discarded") {
      throw new Error("该过夜队列已关闭");
    }
    if (shift.status === "awaiting_approval") {
      throw new Error("过夜队列尚未开始运行，无法合并");
    }
    if (!shift.items.some(item => item.status === "completed")) {
      throw new Error("当前尚无已完成的子任务可合并");
    }
    const project = this.store.getProject(shift.projectId);
    const root = project ? detectRepo(project.path).repoRoot : null;
    if (!root) throw new Error("未找到关联 Git 主仓库");
    const merge = mergeThreadWorktree(
      root,
      shift.integrationWorkdir,
      shift.integrationBranch,
      shift.baseBranch,
      commitMessage?.trim() || ("Night Shift: " + shift.title),
    );
    let postMergeNotice;
    if (merge.merged) {
      this.store.updateNightShift(id, { status: "merged", finishedAt: shift.finishedAt ?? new Date().toISOString() });
      postMergeNotice = await inspectSelfMerge(root, merge, this.buildWeb);
      if (postMergeNotice) this.store.updateNightShift(id, { postMergeNotice });
      this.writeMorningReport(id);
    }
    return { nightShift: this.shift(id), merge, postMergeNotice };
  }

  async discardNightShift(id: string): Promise<NightShiftRecord> {
    const shift = this.shift(id);
    if (shift.status === "merged") throw new Error("已合并的过夜队列不可丢弃");
    await this.pauseNightShift(id, true);
    const project = this.store.getProject(shift.projectId);
    const root = project ? detectRepo(project.path).repoRoot : null;
    if (root) {
      discardThreadWorktree(root, shift.integrationWorkdir, shift.integrationBranch);
    }
    return this.store.updateNightShift(id, { status: "discarded", currentItemIndex: null });
  }

  async deleteNightShift(id: string, options: { deleteMergedChildren?: boolean } = {}) {
    const shift = this.shift(id);
    await this.pauseNightShift(id, true);
    if (shift.status !== "merged") {
      const project = this.store.getProject(shift.projectId);
      const root = project ? detectRepo(project.path).repoRoot : null;
      if (root) {
        try { discardThreadWorktree(root, shift.integrationWorkdir, shift.integrationBranch); } catch { /* Best-effort cleanup. */ }
      }
    }
    for (const child of this.store.threadSummaries(shift.projectId)) {
      if (child.nightShiftId !== id) continue;
      const thread = this.store.getThread(child.id);
      if (!thread || thread.nightShiftId !== id || thread.projectId !== shift.projectId || this.orchestrator.isBusy(thread.id)) continue;
      if (thread.status === "failed" || thread.status === "discarded") {
        await this.orchestrator.deleteThread(thread.id);
      } else if (thread.status === "merged") {
        if (options.deleteMergedChildren === true && !thread.activeStageRun) {
          await this.orchestrator.deleteThread(thread.id);
        } else {
          this.store.updateThread(thread.id, { nightShiftId: undefined, nightShiftItemId: undefined }, { touchUpdatedAt: false });
        }
      }
    }
    this.store.deleteNightShift(id);
    return { deleted: true, id };
  }
}
