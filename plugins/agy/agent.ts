import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";

type Access = "read" | "edit" | "full";
type Turn = {
  prompt: string;
  session: string;
  resume: string | null;
  cwd: string;
  model?: string;
  effort?: string;
  access: Access;
  program?: string;
  contextFile?: string;
  addDirs?: string[];
  folder: string;
};
type Usage = { input: number; output: number; cached?: number };
type Reading = {
  text?: string;
  session?: string;
  usage?: Usage;
  sessionUsage?: Usage;
  error?: string;
  finished?: boolean;
  started?: boolean;
};

type DeniedDetail = {
  tool: string;
  target?: string;
};

export const ADD_DIR_TAG_PREFIX = "remio:add-dir:";
export const MAX_REFERENCE_DIRS = 10;
const PERMISSION_DENIED_PATTERN = /permission check failed|denied permission|auto-denied|permission.*denied/i;
const TARGET_PARAM_KEYS = [
  "Path",
  "path",
  "AbsolutePath",
  "DirectoryPath",
  "TargetFile",
  "SearchPath",
  "CommandLine",
  "file_path",
  "dir_path",
  "url",
];

function findAgy(given?: string): string {
  if (given) return given;
  const candidates = [
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "agy", "bin", "agy.exe") : "",
    process.env.USERPROFILE ? path.join(process.env.USERPROFILE, ".local", "bin", "agy") : "",
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return "agy";
}

function tail(text: string, length = 300): string {
  const cut = text.trim().slice(-length);
  return /^[\udc00-\udfff]/.test(cut) ? cut.slice(1) : cut;
}

function capText(text: string, limit: number): string {
  const clean = text.trim();
  if (clean.length <= limit) return clean;
  const cut = clean.slice(0, Math.max(1, limit - 1));
  return (/[\ud800-\udbff]$/.test(cut) ? cut.slice(0, -1) : cut) + "…";
}

export function normalizeDirKey(dir: string): string {
  const resolved = path.resolve(dir);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

// The worker installs this adapter as a single file. Keep validation shared with the server here.
export function isLocalAbsolute(value: string): boolean {
  if (/[\0\r\n]/.test(value)) return false;
  return process.platform === "win32" ? /^[a-z]:[\\/]/i.test(value) : /^\/(?!\/)/.test(value);
}

export function referenceDirectory(resolved: string): string {
  const entry = lstatSync(resolved, { throwIfNoEntry: false });
  if (!entry) throw new Error("只读参考目录不存在：" + resolved);
  if (entry.isSymbolicLink() || path.relative(resolved, realpathSync.native(resolved))) {
    throw new Error("只读参考目录不能经过符号链接或目录联接：" + resolved);
  }
  if (!entry.isDirectory()) throw new Error("只读参考路径不是目录：" + resolved);
  return resolved;
}

function readContextAddDirs(contextFile?: string): string[] {
  if (!contextFile || !isLocalAbsolute(contextFile)) return [];
  try {
    if (!lstatSync(contextFile, { throwIfNoEntry: false })?.isFile() ||
        path.relative(contextFile, realpathSync.native(contextFile))) return [];
    const parsed = JSON.parse(readFileSync(contextFile, "utf8").replace(/^\uFEFF/, "")) as { tags?: unknown };
    if (!Array.isArray(parsed?.tags)) return [];
    const dirs: string[] = [];
    for (const tag of parsed.tags) {
      if (typeof tag !== "string" || !tag.startsWith(ADD_DIR_TAG_PREFIX)) continue;
      const candidate = tag.slice(ADD_DIR_TAG_PREFIX.length).trim();
      if (candidate) dirs.push(candidate);
    }
    return dirs;
  } catch {
    return [];
  }
}

function extraAddDirs(turn: Turn): string[] {
  const candidates = [
    ...(Array.isArray(turn.addDirs) ? turn.addDirs : []),
    ...readContextAddDirs(turn.contextFile),
  ];
  if (!candidates.length) return [];
  const seen = new Set<string>();
  for (const base of [turn.cwd, turn.folder]) {
    if (base) seen.add(normalizeDirKey(base));
  }
  const result: string[] = [];
  for (const raw of candidates) {
    if (result.length >= MAX_REFERENCE_DIRS) break;
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!isLocalAbsolute(trimmed)) continue;
    const key = normalizeDirKey(trimmed);
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      result.push(referenceDirectory(path.resolve(trimmed)));
    } catch {
      // Invalid or no longer accessible host paths must never become --add-dir arguments.
    }
  }
  return result;
}

function extractTargetFromStep(step: Record<string, any>, errorMessage: string): string | undefined {
  const params = step?.tool_info?.parameters;
  if (params && typeof params === "object" && !Array.isArray(params)) {
    for (const key of TARGET_PARAM_KEYS) {
      const value = params[key];
      if (typeof value === "string" && value.trim()) return value.trim();
    }
  }
  const quoted = /permission check failed for [^\s"]+\s+"([^"]+)"/i.exec(errorMessage);
  if (quoted?.[1]) return quoted[1].replace(/\\\\/g, "\\").trim();
  const paren = /denied permission for [^\s(]+\(([^)\r\n]+)\)/i.exec(errorMessage);
  if (paren?.[1]) return paren[1].trim();
  return undefined;
}

function normalizeDeniedActions(raw: unknown): DeniedDetail[] {
  if (!Array.isArray(raw)) return [];
  const items: DeniedDetail[] = [];
  for (const entry of raw) {
    if (typeof entry === "string" && entry.trim()) {
      items.push({ tool: entry.trim() });
      continue;
    }
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    const tool = [record.action, record.display_name, record.name]
      .find((value): value is string => typeof value === "string" && value.trim().length > 0)?.trim();
    if (!tool) continue;
    const target = [record.target, record.path, record.resource]
      .find((value): value is string => typeof value === "string" && value.trim().length > 0)?.trim();
    items.push({ tool, ...(target ? { target } : {}) });
  }
  return items;
}

function formatPermissionDeniedError(deniedActions: DeniedDetail[], deniedSteps: DeniedDetail[], stderr: string): string {
  const merged: DeniedDetail[] = [];
  const coveredTools = new Set<string>();
  const seen = new Set<string>();
  const push = (item: DeniedDetail) => {
    const key = item.tool.toLowerCase() + "::" + (item.target ?? "").toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    coveredTools.add(item.tool.toLowerCase());
    merged.push(item);
  };
  for (const step of deniedSteps) push(step);
  for (const action of deniedActions) {
    if (!action.target && coveredTools.has(action.tool.toLowerCase())) continue;
    push(action);
  }
  const summary = merged.slice(0, 3)
    .map(item => item.target ? item.tool + "（" + capText(item.target, 160) + "）" : item.tool)
    .join("、");
  const prefix = "agy 无头模式权限被拒：";
  const suffix = (merged.length > 3 ? " 等 " + merged.length + " 项" : "") +
    "。工作区外路径未授权，请在任务 referenceDirs 中添加该只读目录，或将参考资料放入工作区 .remio/inputs/。";
  const detail = [summary, tail(stderr, 220)].filter(Boolean).join("。");
  return prefix + capText(detail || "工具调用被自动拒绝", 460 - prefix.length - suffix.length) + suffix;
}

export default {
  command(turn: Turn): string[] {
    const modeArgs =
      turn.access === "full"
        ? ["--dangerously-skip-permissions"]
        : turn.access === "read"
          ? ["--mode", "plan"]
          : ["--mode", "accept-edits"];
    const extraDirs = extraAddDirs(turn);
    return [
      findAgy(turn.program),
      "-p",
      turn.prompt,
      "--output-format",
      "stream-json",
      "--disable-slash-commands",
      ...(turn.model ? ["--model", turn.model] : []),
      ...(turn.effort ? ["--effort", turn.effort] : []),
      ...(turn.resume ? ["--resume", turn.resume] : []),
      ...modeArgs,
      ...(turn.cwd ? ["--add-dir", turn.cwd] : []),
      ...(turn.folder ? ["--add-dir", turn.folder] : []),
      ...extraDirs.flatMap(dir => ["--add-dir", dir]),
    ];
  },

  read(stdout: string, code: number | null, stderr: string): Reading {
    let session: string | undefined;
    let started = false;
    let result: any;
    let streamedText = "";
    const deniedSteps: DeniedDetail[] = [];

    for (const line of stdout.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("{")) continue;
      try {
        const msg = JSON.parse(trimmed);
        if (msg?.event === "init") {
          started = true;
          if (typeof msg.conversation_id === "string" && msg.conversation_id) {
            session = msg.conversation_id;
          }
        } else if (msg?.event === "step_update") {
          started = true;
          const step = msg.step_update;
          const id = step?.conversation_id;
          if (typeof id === "string" && id) session = id;
          if (step?.step_type === "agent_response" && typeof step?.text_delta === "string") {
            streamedText += step.text_delta;
          }
          if (step?.state === "ERROR") {
            const errorMessage = [step.tool_info?.error?.message, step.tool_info?.error, step.error?.message, step.error]
              .find(value => typeof value === "string" && value.trim());
            if (errorMessage && PERMISSION_DENIED_PATTERN.test(errorMessage)) {
              const tool =
                typeof step?.tool_info?.name === "string" && step.tool_info.name.trim()
                  ? step.tool_info.name.trim()
                  : typeof step?.tool_name === "string" && step.tool_name.trim()
                    ? step.tool_name.trim()
                    : "tool";
              const target = extractTargetFromStep(step, errorMessage);
              deniedSteps.push({ tool, ...(target ? { target } : {}) });
            }
          }
        } else if (msg?.event === "result" && msg.result) {
          started = true;
          result = msg.result;
          if (typeof result.conversation_id === "string" && result.conversation_id) {
            session = result.conversation_id;
          }
        }
      } catch {
        // Ignore partial or non-JSON lines while streaming.
      }
    }

    const known: Reading = {
      ...(session ? { session } : {}),
      ...(started ? { started } : {}),
    };

    if (code === null) return known;

    if (result) {
      // agy --resume reports cumulative conversation totals in result.usage, so report as sessionUsage
      // and let agent-autoloop's worker/usage.ts compute the exact per-turn delta.
      const sessionUsage: Usage | undefined = result.usage
        ? {
            input: Number(result.usage.input_tokens ?? 0),
            output: Number(result.usage.output_tokens ?? 0),
            cached: Number(result.usage.cache_read_tokens ?? 0),
          }
        : undefined;
      const text = String(result.response ?? "").trim() || streamedText.trim();
      const deniedActions = normalizeDeniedActions(result.denied_actions);
      const hasPermissionDenial =
        deniedActions.length > 0 || deniedSteps.length > 0 || PERMISSION_DENIED_PATTERN.test(stderr);

      if (result.status !== "SUCCESS" || code !== 0) {
        const error = hasPermissionDenial
          ? formatPermissionDeniedError(deniedActions, deniedSteps, stderr)
          : tail(String(result.error || text || stderr || `agy 状态 ${result.status ?? code}`));
        return {
          ...known,
          ...(sessionUsage ? { sessionUsage } : {}),
          finished: true,
          error,
        };
      }
      if (!text) {
        const error = hasPermissionDenial
          ? formatPermissionDeniedError(deniedActions, deniedSteps, stderr)
          : stderr.trim()
            ? `agy 无输出：${tail(stderr, 300)}`
            : "agy 结束了这一轮，但没有返回文字";
        return { ...known, ...(sessionUsage ? { sessionUsage } : {}), finished: true, error };
      }
      return { ...known, ...(sessionUsage ? { sessionUsage } : {}), text, finished: true };
    }

    return {
      ...known,
      finished: true,
      error: deniedSteps.length > 0 || PERMISSION_DENIED_PATTERN.test(stderr)
        ? formatPermissionDeniedError([], deniedSteps, stderr)
        : tail(stderr || stdout) || `agy 退出码 ${code}`,
    };
  },

  check(given?: string): string | null {
    try {
      const program = findAgy(given);
      execFileSync(program, ["--version"], { encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "pipe"] });
      return null;
    } catch (error) {
      return `Antigravity CLI (agy) 不可用：${(error as Error).message.split("\n")[0]}`;
    }
  },
};
