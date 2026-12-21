import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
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

export default {
  command(turn: Turn): string[] {
    const modeArgs =
      turn.access === "full"
        ? ["--dangerously-skip-permissions"]
        : turn.access === "read"
          ? ["--mode", "plan"]
          : ["--mode", "accept-edits"];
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
    ];
  },

  read(stdout: string, code: number | null, stderr: string): Reading {
    let session: string | undefined;
    let started = false;
    let result: any;
    let streamedText = "";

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
          const id = msg.step_update?.conversation_id;
          if (typeof id === "string" && id) session = id;
          if (msg.step_update?.step_type === "agent_response" && typeof msg.step_update?.text_delta === "string") {
            streamedText += msg.step_update.text_delta;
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
      const text = String(result.response || streamedText || "").trim();
      if (result.status !== "SUCCESS" || code !== 0) {
        return {
          ...known,
          ...(sessionUsage ? { sessionUsage } : {}),
          finished: true,
          error: tail(String(result.error || text || stderr || `agy 状态 ${result.status ?? code}`)),
        };
      }
      if (!text) {
        return { ...known, ...(sessionUsage ? { sessionUsage } : {}), finished: true, error: "agy 结束了这一轮，但没有返回文字" };
      }
      return { ...known, ...(sessionUsage ? { sessionUsage } : {}), text, finished: true };
    }

    return {
      ...known,
      finished: true,
      error: tail(stderr || stdout) || `agy 退出码 ${code}`,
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
