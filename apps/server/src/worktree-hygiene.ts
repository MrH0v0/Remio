import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { InterventionContext, ThreadRecord } from "./types.ts";

export const worktreeExcludes = [":(exclude,top).remio", ":(exclude,top).remio-worktrees"];

export const gitBaseArgs = process.platform === "win32"
  ? ["-c", "core.quotepath=false", "-c", "core.longpaths=true"]
  : ["-c", "core.quotepath=false"];

export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", [...gitBaseArgs, ...args], {
    cwd, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 256 * 1024 * 1024,
  });
}

export function formatCommitTitle(rawTitle: string, fallback = "更新任务工作树"): string {
  const pairs: Record<string, string> = { "(": ")", "（": "）", "[": "]", "【": "】", "{": "}", "《": "》", "「": "」" };
  const closers = new Set(Object.values(pairs));
  for (const raw of [rawTitle, fallback]) {
    const title = raw.replace(/\s+/gu, " ").replace(/\u00b7/gu, "/").trim();
    const stack: string[] = [];
    let clause = 0;
    let word = 0;
    for (const { segment, index } of new Intl.Segmenter("zh", { granularity: "word" }).segment(title)) {
      const end = index + segment.length;
      if (end > 72 || !segment.isWellFormed()) break;
      if (Object.hasOwn(pairs, segment)) stack.push(pairs[segment]);
      if (closers.has(segment) && stack.includes(segment) && stack.pop() !== segment) break;
      if (!stack.length) {
        word = end;
        if (/^[。！？；，,;.!?]$/u.test(segment)) clause = index;
        if (end === title.length) return title;
      }
    }
    const short = title.slice(0, clause >= 8 ? clause : word).trimEnd().replace(/[：:,，、;；-]+$/u, "").trimEnd();
    if (short) return short;
  }
  return "更新任务工作树";
}

function lineEnding(data: Buffer) {
  const text = data.toString("latin1");
  if (/[\x00-\x08\x0e-\x1f]|\r(?!\n)/u.test(text) || !text.includes("\n")) return;
  if (!text.includes("\r")) return "\n";
  if (!/(?<!\r)\n/u.test(text)) return "\r\n";
}

function processLineEndingDrift(cwd: string, baseBranch: string, normalize: boolean): string[] {
  const paths = ["--", ".", ...worktreeExcludes];
  const stats = git(cwd, "diff", "--no-renames", "--numstat", "-z", "HEAD", ...paths);
  const dirtyText = new Set(stats.split("\0").flatMap(row => {
    const match = /^\d+\t\d+\t([\s\S]+)$/u.exec(row);
    return match ? [match[1]] : [];
  }));
  if (!dirtyText.size) return [];
  const base = git(cwd, "merge-base", baseBranch, "HEAD").trim();
  const entries = git(cwd, "diff", "--raw", "--no-abbrev", "--no-renames", "--diff-filter=M", "-z", base, ...paths).split("\0");
  const drift: string[] = [];
  for (let i = 0; i + 1 < entries.length; i += 2) {
    const file = entries[i + 1];
    if (!dirtyText.has(file) || !entries[i].startsWith(":100")) continue;
    const location = path.join(cwd, file);
    if (!lstatSync(location).isFile()) continue;
    const current = readFileSync(location);
    const style = lineEnding(current);
    if (!style) continue;
    const blob = entries[i].split(" ")[2];
    const original = execFileSync("git", [...gitBaseArgs, "cat-file", "blob", blob], { cwd, windowsHide: true, maxBuffer: 256 * 1024 * 1024 });
    const expected = lineEnding(original);
    if (!expected || expected === style) continue;
    drift.push(file);
    // latin1 maps each byte to one code unit, preserving BOMs and legacy text encodings.
    if (normalize) writeFileSync(location, current.toString("latin1").replace(/\r?\n/gu, expected), "latin1");
  }
  return drift;
}

export function detectLineEndingDrift(worktreePath: string, baseBranch: string): string[] {
  return processLineEndingDrift(worktreePath, baseBranch, false);
}

export function normalizeLineEndingDrift(worktreePath: string, baseBranch: string): string[] {
  return processLineEndingDrift(worktreePath, baseBranch, true);
}

// PowerShell treats typographic single quotes as delimiters too.
function quote(value: string): string {
  return "'" + value.replace(/['\u2018-\u201b]/gu, "'$&") + "'";
}

export function buildHumanInterventionContext(
  thread: Pick<ThreadRecord, "workdir" | "branchName" | "baseBranch" | "lastSnapshot">,
  decision: { reason?: string; summary?: string; title?: string },
): InterventionContext {
  const cwd = path.resolve(thread.workdir);
  const context: InterventionContext = {
    worktreePath: cwd, branchName: thread.branchName ?? undefined,
    reason: decision.reason || decision.summary || decision.title,
    changedFiles: thread.lastSnapshot?.changedFiles.slice(0, 15),
  };
  if (!existsSync(path.join(cwd, ".git"))) return context;
  const command = "git -C " + quote(cwd);
  try {
    const paths = ["--", ".", ...worktreeExcludes];
    const status = git(cwd, "status", "--porcelain=v1", "--no-renames", "-z", "-uall", ...paths);
    const dirty = status.split("\0").filter(Boolean).map(row => row.slice(3));
    const branch = git(cwd, "branch", "--show-current").trim();
    context.branchName = branch || undefined;
    context.changedFiles = dirty.slice(0, 15);
    context.recoveryCommand = command + " status --short --branch";
    const bundleDirs = [path.join(cwd, ".remio", "outputs"), cwd];
    const bundle = bundleDirs.flatMap(dir => existsSync(dir) ? readdirSync(dir, { withFileTypes: true })
      .filter(entry => entry.isFile() && entry.name.endsWith(".bundle")).map(entry => path.join(dir, entry.name)) : [])[0]
      ?? dirty.find(file => file.endsWith(".bundle") && existsSync(path.join(cwd, file)));
    if (bundle) {
      const filename = quote(path.resolve(cwd, bundle));
      const refs = git(cwd, "bundle", "list-heads", path.resolve(cwd, bundle)).trim().split("\n").map(row => row.trim().split(" ")[1]);
      const ref = refs.find(name => name === "refs/heads/" + branch) ?? refs.find(name => name === "HEAD")
        ?? (refs.length === 1 ? refs[0] : undefined);
      context.recoveryCommand = ref && branch && branch === thread.branchName ? command + " fetch -- " + filename + " " + quote(ref)
        + "\nif ($LASTEXITCODE -eq 0) { " + command + " merge --ff-only FETCH_HEAD }" : command + " bundle list-heads " + filename;
    } else if (dirty.length && branch && branch === thread.branchName) {
      // Remio worktrees already ignore their output directories. Limit the commit even if an output was staged manually.
      const pathspec = [".", ...worktreeExcludes].map(quote).join(" ");
      context.recoveryCommand = command + " add -A -- ."
        + "\nif ($LASTEXITCODE -eq 0) { " + command + " commit --only -m '保存任务改动' -- " + pathspec + " }";
    }
    if (thread.baseBranch) {
      const committed = git(cwd, "diff", "--name-only", "-z", thread.baseBranch + "...HEAD", ...paths);
      context.changedFiles = [...new Set([...dirty, ...committed.split("\0").filter(Boolean)])].slice(0, 15);
    }
  } catch {
    // A missing ref, unreadable checkout or invalid bundle must not prevent a human handoff.
  }
  return context;
}

export function formatHumanInterventionContext(context: InterventionContext): string {
  return [
    context.worktreePath && "工作目录：" + context.worktreePath,
    context.branchName && "分支：" + context.branchName,
    context.recoveryCommand && "恢复命令（PowerShell）：\n" + context.recoveryCommand,
    context.reason && "阻塞原因：" + context.reason,
    context.changedFiles && "改动文件：" + (context.changedFiles.join("、") || "无"),
  ].filter(Boolean).join("\n");
}
