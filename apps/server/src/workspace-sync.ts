import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { autoloopHome } from "./autoloop-client.ts";
import path from "node:path";
import { readUtf8, renameWithRetry } from "./files.ts";
import type { AgentId } from "./types.ts";

export interface RemioRuleSpec {
  name: string;
  eventType: string;
  agent: AgentId;
  cwd: string;
  prompt: string;
  resume?: boolean;
  group?: string;
  parallel?: number;
  maxActive?: number;
  tags?: string[];
  tell?: "always" | "needed" | "never";
}

export interface WorkspaceSyncOptions {
  rulesPath?: string;
  sourceName?: string;
  validateCommand?: (candidatePath: string) => void;
}

type Rule = Record<string, unknown> & { name: string };
interface Workspace {
  agents: Record<string, Record<string, unknown>>;
  rules: Rule[];
  elsewhere?: Record<string, unknown>[];
}

export const REMIO_BRIDGE_AGENT_ID = "remio-bridge";
export const REMIO_DECISION_TASK_NAME = "Remio 决策";

export interface EnsureBridgeTaskOptions extends WorkspaceSyncOptions {
  workerName?: string;
  cwd?: string;
  ackScriptPath?: string;
  taskName?: string;
  agentId?: string;
}

export function ensureRemioBridgeTask(options: EnsureBridgeTaskOptions = {}): { changed: boolean; taskName: string; agentId: string } {
  const workspace = readWorkspace(options);
  const agentId = options.agentId ?? REMIO_BRIDGE_AGENT_ID;
  const taskName = options.taskName ?? REMIO_DECISION_TASK_NAME;
  const sourceName = options.sourceName ?? "local";
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const ackScript = path.resolve(options.ackScriptPath ?? path.join(cwd, "scripts", "autoloop-card-ack.mjs"));
  const firstWorker = Object.values(workspace.agents)
    .map(entry => (typeof entry?.worker === "string" ? entry.worker : ""))
    .find(Boolean);
  const worker = options.workerName?.trim() || firstWorker || "imac";

  const desiredAgent = {
    name: "Remio 卡片桥接（零 Token）",
    worker,
    use: "command",
    access: "read",
    command: [process.execPath, ackScript],
  };
  const desiredTask = {
    name: taskName,
    source: sourceName,
    to: agentId,
    cron: "0 0 1 1 *",
    where: "Remio 本地编排工作台",
    cwd,
  };

  let changed = false;
  if (JSON.stringify(workspace.agents[agentId]) !== JSON.stringify(desiredAgent)) {
    workspace.agents[agentId] = desiredAgent;
    changed = true;
  }
  const elsewhere = Array.isArray(workspace.elsewhere) ? workspace.elsewhere : [];
  const taskIndex = elsewhere.findIndex(entry => entry?.name === taskName);
  if (taskIndex === -1) {
    elsewhere.push(desiredTask);
    workspace.elsewhere = elsewhere;
    changed = true;
  } else if (JSON.stringify(elsewhere[taskIndex]) !== JSON.stringify(desiredTask)) {
    elsewhere[taskIndex] = desiredTask;
    workspace.elsewhere = elsewhere;
    changed = true;
  }

  if (changed) writeWorkspace(workspace, options);
  return { changed, taskName, agentId };
}

export function defaultRulesPath(): string {
  return process.env.AGENT_AUTOLOOP_RULES || path.join(autoloopHome(), "rules.json");
}

function readWorkspace(options: WorkspaceSyncOptions): Workspace {
  return JSON.parse(readUtf8(options.rulesPath ?? defaultRulesPath()));
}

function writeWorkspace(workspace: Workspace, options: WorkspaceSyncOptions): void {
  const target = options.rulesPath ?? defaultRulesPath();
  const candidate = `${target}.${randomUUID()}.tmp`;
  try {
    writeFileSync(candidate, JSON.stringify(workspace, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    options.validateCommand?.(candidate);
    renameWithRetry(candidate, target);
  } finally {
    rmSync(candidate, { force: true });
  }
}

function requireRemioName(name: string): void {
  if (!name.startsWith("remio:")) throw new Error('Rule name must start with "remio:"');
}

export function listRemioRules(options: WorkspaceSyncOptions = {}): Record<string, unknown>[] {
  return readWorkspace(options).rules.filter(rule => rule.name.startsWith("remio:"));
}

export function upsertRemioRule(spec: RemioRuleSpec, options: WorkspaceSyncOptions = {}): void {
  requireRemioName(spec.name);
  const workspace = readWorkspace(options);
  if (!Object.hasOwn(workspace.agents, spec.agent)) throw new Error(`Unknown autoloop agent: ${spec.agent}`);
  const rule: Rule = {
    name: spec.name,
    when: { source: options.sourceName ?? "local", types: [spec.eventType] },
    to: spec.agent,
    cwd: path.resolve(spec.cwd),
    prompt: spec.prompt,
    resume: spec.resume,
    group: spec.group,
    parallel: spec.parallel,
    maxActive: spec.maxActive,
    tags: spec.tags,
    tell: spec.tell,
  };
  const index = workspace.rules.findIndex(entry => entry.name === spec.name);
  if (index === -1) workspace.rules.push(rule);
  else workspace.rules[index] = rule;
  writeWorkspace(workspace, options);
}

export function removeRemioRule(ruleName: string, options: WorkspaceSyncOptions = {}): boolean {
  requireRemioName(ruleName);
  const workspace = readWorkspace(options);
  const index = workspace.rules.findIndex(entry => entry.name === ruleName);
  if (index === -1) return false;
  workspace.rules.splice(index, 1);
  writeWorkspace(workspace, options);
  return true;
}

export function pruneRemioRules(keepRuleNames: Iterable<string> | ((name: string) => boolean), options: WorkspaceSyncOptions = {}): string[] {
  const keep = typeof keepRuleNames === "function" ? keepRuleNames : new Set(keepRuleNames);
  let workspace;
  try { workspace = readWorkspace(options); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const removed: string[] = [];
  workspace.rules = workspace.rules.filter(({ name }) => {
    if (!name.startsWith("remio:") || (typeof keep === "function" ? keep(name) : keep.has(name))) return true;
    removed.push(name);
    return false;
  });
  if (removed.length) writeWorkspace(workspace, options);
  return removed;
}

function autoloopCli() {
  const installed = path.join(autoloopHome(), "app", "bin", "agent-autoloop.ts");
  return existsSync(installed) ? installed :
    path.resolve(import.meta.dirname, "../../../vendor/agent-autoloop/bin/agent-autoloop.ts");
}

export function createAutoloopValidator(
  cliPath = autoloopCli(),
  timeoutMs = 10_000,
): (candidatePath: string) => void {
  return candidatePath => {
    try {
      execFileSync(process.execPath, [cliPath, "check", candidatePath], { windowsHide: true, stdio: "pipe", encoding: "utf8", timeout: timeoutMs });
    } catch (error) {
      const result = error as NodeJS.ErrnoException & { stderr?: string };
      const reason = result.code === "ETIMEDOUT" ? "校验超时" : result.stderr?.trim() || result.code || "未知错误";
      throw new Error("Command failed：自动化规则校验失败，" + reason);
    }
  };
}
