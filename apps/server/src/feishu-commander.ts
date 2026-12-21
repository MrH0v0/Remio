import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import timers from "node:timers/promises";
import { promisify } from "node:util";
import type { AutoloopClient } from "./autoloop-client.ts";
import { sanitizeCardText } from "./card-translator.ts";
import type { CouncilController } from "./council.ts";
import type { DecisionCardBridge } from "./decision-bridge.ts";
import {
  buildCouncilReportCard,
  buildHelpCard,
  buildNightShiftReportCard,
  buildProjectsCard,
  buildStatusCard,
  buildUsageCard,
  markdownReply,
  sanitizeFeishuPayload,
  type FeishuMessagePayload,
} from "./feishu-format.ts";
import { readUtf8, renameWithRetry } from "./files.ts";
import type { NightShiftController } from "./night-shift.ts";
import type { RemioOrchestrator } from "./orchestrator.ts";
import type { RemioStore } from "./store.ts";
import type { CouncilRecord, ProjectRecord } from "./types.ts";
import { collectUsageAnalytics } from "./usage-analytics.ts";

export type { FeishuMessagePayload } from "./feishu-format.ts";

const EVENT = "im.message.receive_v1";
const REPLAY_WINDOW_MS = 120_000;
const MAX_RECEIPTS = 500;
type CommandReceipt = { expiresAt: number } & (
  | { status: "processing" }
  | { status: "completed"; targetId: string; reply: string }
);
type Receipts = Record<string, CommandReceipt>;

function saveReceipts(file: string, receipts: Receipts) {
  mkdirSync(path.dirname(file), { recursive: true });
  const temp = file + ".tmp";
  writeFileSync(temp, JSON.stringify(receipts), "utf8");
  renameWithRetry(temp, file);
}

function loadReceipts(file: string): Receipts {
  try { return JSON.parse(readUtf8(file)); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
}
const HELP_CARD = buildHelpCard();

interface CommanderOptions {
  store: RemioStore;
  orchestrator: Pick<RemioOrchestrator, "createThread">;
  nightShift: Pick<NightShiftController, "createNightShift">;
  council?: Pick<CouncilController, "createCouncil">;
  decisionBridge: Pick<DecisionCardBridge, "publishMergeConfirmCard">;
  client?: AutoloopClient | null;
  configDir?: string;
  dataDir?: string;
  eventStream?: (signal: AbortSignal) => AsyncIterable<string>;
  sendReply?: (owner: string, payload: FeishuMessagePayload, key: string) => Promise<void>;
  now?: () => number;
}

export function safeFeishuText(text: string, client?: AutoloopClient | null): string {
  const clean = (client ? client.redact(text) : text).replace(/\u00b7/g, " / ");
  return sanitizeCardText(clean
    .replace(/((?:api[_-]?key|token|secret|password|owner[_-]?key)["']?\s*[:=]\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s"',;}]+)/gi, "$1[REDACTED]")
    .replace(/(https?:\/\/)[^/\s@]+@/gi, "$1[REDACTED]@")
    .replace(/\b(?:gh[pousr]_|github_pat_|xox[baprs]-)[\w-]+/g, "[REDACTED]"));
}

export function feishuOwner(dir = path.join(homedir(), ".agent-autoloop")): string | undefined {
  for (const file of ["config.json", "rules.json"]) {
    try {
      const channel = JSON.parse(readUtf8(path.join(dir, file)))?.channels?.feishu;
      const id = file === "config.json" ? channel?.user : Array.isArray(channel?.answerers) && channel.answerers[0];
      if (typeof id === "string" && id.trim()) return id.trim();
    } catch { /* The channel can be unconfigured. Never log config contents. */ }
  }
}

// Windows npm installs expose a .cmd shim. Execute its target directly so
// project titles and message bodies never pass through a command interpreter.
function larkCommand(args: string[]): [string, string[]] {
  if (process.platform !== "win32") return ["lark-cli", args];
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue;
    const exe = path.join(dir, "lark-cli.exe");
    if (existsSync(exe)) return [exe, args];
    const shim = path.join(dir, "lark-cli.cmd");
    if (!existsSync(shim)) continue;
    const target = /"%(?:dp0%|~dp0)\\([^"\r\n]+\.(?:[cm]?js|exe))"\s+%\*/i.exec(readUtf8(shim))?.[1];
    if (target) {
      const entry = path.resolve(dir, target);
      return /\.exe$/i.test(entry) ? [entry, args] : [process.execPath, [entry, ...args]];
    }
  }
  throw new Error("找不到 lark-cli 可执行文件");
}

async function* eventStream(signal: AbortSignal): AsyncGenerator<string> {
  const child = spawn(...larkCommand(["event", "consume", EVENT, "--as", "bot"]), {
    stdio: ["pipe", "pipe", "ignore"], windowsHide: true,
  });
  const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
  child.on("error", () => { /* Failed spawns also emit close. */ });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const stop = () => {
    child.stdin.end();
    child.kill("SIGTERM");
  };
  signal.addEventListener("abort", stop, { once: true });
  try {
    yield* lines;
  } finally {
    signal.removeEventListener("abort", stop);
    lines.close();
    if (child.exitCode === null && !child.killed) stop();
    await closed;
  }
}

async function sendReply(owner: string, payload: FeishuMessagePayload, key: string) {
  const args = payload.kind === "card"
    ? ["im", "+messages-send", "--user-id", owner, "--as", "bot", "--msg-type", "interactive", "--content", JSON.stringify(payload.card), "--idempotency-key", key]
    : ["im", "+messages-send", "--user-id", owner, "--as", "bot", "--markdown", payload.markdown, "--idempotency-key", key];
  await promisify(execFile)(...larkCommand(args), { windowsHide: true, timeout: 30_000 });
}

function projectAndGoal(body: string, projects: ProjectRecord[]) {
  const named = projects.filter(p => body.startsWith(p.name) && /^(?:\s|[:：]|$)/.test(body.slice(p.name.length)))
    .sort((a, b) => b.name.length - a.name.length);
  if (named.length && named[0].name === named[1]?.name) throw new Error("存在同名项目，请在电脑端选择");
  const project = named[0] ?? projects[0];
  if (!project) throw new Error("请先在 Remio 登记项目");
  if (!named.length && /^[^:：]+[:：]/.test(body)) throw new Error("找不到指定项目，请发送「项目」查看名称");
  const goal = body.slice(named[0]?.name.length ?? 0).trimStart().replace(/^[:：]\s*/, "").trim();
  if (!goal) throw new Error("请填写任务需求或过夜总目标");
  return { project, goal };
}

function messageTime(value: unknown): number {
  if (typeof value === "string") {
    const input = value.trim();
    if (!/^\d+$/.test(input)) {
      const day = /^(\d{4}-\d{2}-\d{2})(?:T|$)/i.exec(input)?.[1];
      if (!day || new Date(day).toJSON()?.slice(0, 10) !== day) return NaN;
      return Date.parse(input);
    }
    value = Number(input);
  }
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) return NaN;
  const ms = value < 1e12 ? value * 1000 : value;
  return new Date(ms).getTime();
}

export class FeishuCommander {
  private readonly options: CommanderOptions;
  private controller?: AbortController;
  private loop?: Promise<void>;
  private readonly seen = new Set<string>();

  constructor(options: CommanderOptions) { this.options = options; }

  start(): void {
    if (this.controller) return;
    const owner = feishuOwner(this.options.configDir);
    if (!owner) return;
    this.controller = new AbortController();
    this.loop = this.listen(owner, this.controller.signal, (this.options.now ?? Date.now)());
  }

  async stop(): Promise<void> {
    const controller = this.controller;
    controller?.abort();
    await this.loop;
    if (this.controller === controller) this.controller = undefined;
  }

  private async listen(owner: string, signal: AbortSignal, started: number) {
    let backoff = 1000;
    while (!signal.aborted) {
      try {
        for await (const line of (this.options.eventStream ?? eventStream)(signal)) {
          if (signal.aborted) break;
          backoff = 1000;
          await this.handle(line, owner, started);
        }
      } catch { /* A missing CLI or disconnected bus must not interrupt the server. */ }
      if (signal.aborted) break;
      await timers.setTimeout(backoff, undefined, { signal, ref: false }).catch(() => undefined);
      backoff = Math.min(backoff * 2, 60_000);
    }
  }

  private async handle(line: string, owner: string, started: number) {
    let e;
    try { e = JSON.parse(line); } catch { return; }
    if (!e || (e.type !== undefined && e.type !== EVENT) || e.chat_type !== "p2p"
      || e.sender_type !== "user" || e.sender_id !== owner
      || (e.message_type !== undefined && e.message_type !== "text")
      || (e.msg_type !== undefined && e.msg_type !== "text")
      || typeof e.content !== "string" || typeof e.message_id !== "string" || !e.message_id.trim()) return;
    const created = messageTime(e.create_time);
    const identity = JSON.stringify([owner, e.message_id]);
    if (!Number.isFinite(created) || created < started - REPLAY_WINDOW_MS || this.seen.has(identity)) return;
    let content = e.content.trim();
    if (content.startsWith("{")) {
      try {
        const payload = JSON.parse(content);
        if (typeof payload.text !== "string") return;
        content = payload.text.trim();
      } catch { return; }
    }
    if (this.seen.size === 500) this.seen.delete(this.seen.values().next().value!);
    this.seen.add(identity);
    const id: string = e.message_id;
    const acknowledged = Promise.withResolvers<void>();
    const completed = async (council: CouncilRecord) => {
      await acknowledged.promise;
      await this.reply(owner, buildCouncilReportCard(council), id, true);
    };
    let reply: FeishuMessagePayload | null;
    try {
      reply = await this.route(content, identity, created, completed);
    } catch (error) {
      reply = markdownReply(error instanceof Error ? error.message : "指令执行失败");
    }
    try {
      if (reply !== null) await this.reply(owner, reply, id);
    } finally { acknowledged.resolve(); }
  }

  private async reply(owner: string, reply: FeishuMessagePayload, id: string, completion = false) {
    const hash = createHash("sha256").update(id);
    if (completion) hash.update("\0council-complete");
    const key = "remio-" + hash.digest("hex").slice(0, 44);
    try {
      const sanitized = sanitizeFeishuPayload(reply, text => safeFeishuText(text, this.options.client));
      await (this.options.sendReply ?? sendReply)(owner, sanitized, key);
    } catch { console.warn("[remio] 飞书指令回执发送失败"); }
  }

  private async route(text: string, identity: string, created: number, completed: (council: CouncilRecord) => Promise<void>): Promise<FeishuMessagePayload | null> {
    const { store } = this.options;
    const [cmd] = text.split(/\s+/u, 1);
    const body = text.slice(cmd.length).trim();
    const normalized = cmd.replace(/^\/+/, "").toLowerCase();
    switch (normalized) {
      case "帮助": case "help": return HELP_CARD;
      case "项目": case "projects": {
        const projects = store.listProjects();
        return projects.length ? buildProjectsCard(projects) : markdownReply("暂无项目，请先在 Remio 桌面端登记项目。");
      }
      case "战报": case "report": {
        const [shift] = store.listNightShifts();
        return shift ? buildNightShiftReportCard(shift) : markdownReply("暂无过夜战报。");
      }
      case "状态": case "status": {
        const threads = store.listThreads();
        const active = threads.filter(t => ["queued", "planning", "executing", "supervising", "verifying", "reviewing"].includes(t.status));
        const shifts = store.listNightShifts().filter(s => ["planning", "awaiting_approval", "running", "paused"].includes(s.status));
        const usage = await this.usage();
        const ready = threads.filter(t => t.status === "ready_to_merge");
        const blocked = threads.filter(t => t.status === "blocked_on_human");
        const awaitingApproval = threads.filter(t => t.status === "awaiting_approval");
        return buildStatusCard({
          activeCount: active.length,
          awaitingApprovalCount: awaitingApproval.length,
          blockedCount: blocked.length,
          readyThreads: ready,
          activeShifts: shifts,
          todayCostUsd: usage?.connected ? usage.windows.today.summary.apiCostUsd : null,
        });
      }
      case "账单": case "用量": case "bill": case "usage": {
        const usage = await this.usage();
        return usage?.connected
          ? buildUsageCard(usage.windows.today, usage.windows.week)
          : markdownReply("账单暂不可用，中台未连接。");
      }
      case "刺探": case "圆桌": case "新建任务": case "开过夜": {
        const result = await this.createOnce(normalized, body, identity, created, completed);
        return result === null ? null : markdownReply(result);
      }
      case "合并": {
        const ready = store.listThreads().filter(t => t.status === "ready_to_merge" && !t.nightShiftId && t.workspaceMode === "worktree");
        const query = body.toLowerCase();
        const matches = ready.filter(t => t.id.toLowerCase().startsWith(query) || t.title.toLowerCase().includes(query));
        if (query && matches.length === 1) {
          const card = await this.options.decisionBridge.publishMergeConfirmCard(matches[0]);
          return card ? null : markdownReply("无法发送合并确认卡，请检查线程状态和中台连接。");
        }
        const candidates = matches.length ? matches : ready;
        const prompt = !query ? "请指定待合并线程的 ID 前缀或标题关键词："
          : matches.length ? "匹配多个待合并线程，请补充 ID：" : "没有匹配的待合并线程，当前候选如下：";
        return markdownReply([
          `**${prompt}**`,
          ...(candidates.length ? candidates.map(t => `- \`${t.id}\` ${t.title}`) : ["暂无待合并线程"]),
        ].join("\n"));
      }
      default: return markdownReply("未识别的指令，请发送 `帮助` 或 `/help` 查看可用口令。");
    }
  }

  private async createOnce(cmd: string, body: string, identity: string, created: number, completed: (council: CouncilRecord) => Promise<void>) {
    const { store, council, orchestrator, nightShift } = this.options;
    const file = path.join(this.options.dataDir ?? store.dataDir, "feishu-command-receipts.json");
    const now = (this.options.now ?? Date.now)();
    const receipts = loadReceipts(file);
    const expired = Object.keys(receipts).filter(key => receipts[key].expiresAt < now);
    if (expired.length) {
      for (const key of expired) delete receipts[key];
      saveReceipts(file, receipts);
    }
    const expiresAt = created + REPLAY_WINDOW_MS;
    if (expiresAt < now) return null;
    const key = createHash("sha256").update(identity).digest("hex");
    const prior = receipts[key];
    if (prior) return prior.status === "completed" ? prior.reply : "这条指令已开始处理，请先在 Remio 控制台核对创建结果。";

    const { project, goal } = projectAndGoal(body, store.listProjects());
    const isCouncil = cmd === "刺探" || cmd === "圆桌";
    if (isCouncil && !council) throw new Error("刺探服务未连接");
    if (Object.keys(receipts).length >= MAX_RECEIPTS) return "近期创建指令过多，本次未执行，请在两分钟后重新发送。";
    receipts[key] = { status: "processing", expiresAt };
    saveReceipts(file, receipts);

    let targetId: string;
    let reply: string;
    if (cmd === "新建任务") {
      const thread = await orchestrator.createThread({ projectPath: project.path, prompt: goal, workspaceMode: "worktree", executionMode: "approve-plan" });
      targetId = thread.id;
      reply = `已在 **${project.name}** 新建任务 \`${targetId}\`，规划完成后请审批。`;
    } else if (cmd === "开过夜") {
      const shift = await nightShift.createNightShift({ projectPath: project.path, goal, autoStart: false });
      targetId = shift.id;
      reply = `已在 **${project.name}** 创建过夜队列 \`${targetId}\`，请在规划完成后审核启动。`;
    } else {
      const record = council!.createCouncil({ projectPath: project.path, question: goal }, completed);
      targetId = record.id;
      reply = `已在 **${project.name}** 启动刺探「${record.title}」，完成后将回推结果。`;
    }

    // Another listener may have processed other messages while creation was pending.
    const current = loadReceipts(file);
    if (current[key]?.expiresAt === expiresAt) {
      current[key] = { status: "completed", expiresAt, targetId, reply: safeFeishuText(reply, this.options.client) };
      saveReceipts(file, current);
    }
    return reply;
  }

  private usage() {
    return collectUsageAnalytics(this.options.client, { store: this.options.store,
      rulesPath: this.options.configDir && path.join(this.options.configDir, "rules.json") }).catch(() => null);
  }
}
