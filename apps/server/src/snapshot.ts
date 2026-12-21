import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { createHash, hash, randomUUID } from "node:crypto";
import { closeSync, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readlinkSync, readSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { readUtf8, renameWithRetry, within } from "./files.ts";
import { detectRepo, git } from "./worktree.ts";
import { gitBaseArgs } from "./worktree-hygiene.ts";
import type { AgentId, SiteSnapshot, SupervisorProgressSummary } from "./types.ts";

export const defaultVerifyTimeoutMs = 1_800_000;

export function resolveVerifyTimeoutMs(overrideMs?: number, env: NodeJS.ProcessEnv = process.env): number {
  if (typeof overrideMs === "number" && Number.isFinite(overrideMs) && overrideMs > 0) {
    return Math.round(overrideMs);
  }
  const raw = env.REMIO_VERIFY_TIMEOUT_MS?.trim();
  if (raw) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) return Math.round(parsed);
  }
  return defaultVerifyTimeoutMs;
}

export interface CaptureSnapshotOptions {
  workdir: string;
  round: number;
  workerAgent: AgentId;
  workerOutput: string;
  workerOutputFile?: string;
  verifyCommand?: string;
  verifyEnv?: Record<string, string>;
  runVerify?: boolean;
  timeoutMs?: number;
  persistDir?: string;
}

const verifyTailBytes = 32_000;
const verifyTailLines = 60;
const verifyTailChars = 4000;

interface ExecutedSegment {
  index: number;
  command: string;
  start: number;
  end: number;
  exitCode: number;
}

function splitTopLevelAnd(command: string, windows: boolean): string[] | null {
  const parts: string[] = [];
  let start = 0;
  let quote: "'" | '"' | null = null;
  let paren = 0;
  let brace = 0;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      if (windows) {
        if (quote === "'" && ch === "'" && command[i + 1] === "'") { i++; continue; }
        if (quote === '"' && ch === "`") { i++; continue; }
      } else if (quote === '"' && ch === "\\") {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if ((windows && ch === "`") || (!windows && ch === "\\")) { i++; continue; }
    if (ch === "'" || ch === '"') quote = ch;
    else if (ch === "(") paren++;
    else if (ch === ")") { if (--paren < 0) return null; }
    else if (ch === "{") brace++;
    else if (ch === "}") { if (--brace < 0) return null; }
    else if (paren === 0 && brace === 0 && ch === "|" && command[i + 1] === "|") return null;
    else if (paren === 0 && brace === 0 && ch === "&" && command[i + 1] === "&") {
      if (command[i + 2] === "&") return null;
      parts.push(command.slice(start, i).trim());
      start = i + 2;
      i++;
    }
  }
  if (quote !== null || paren !== 0 || brace !== 0 || parts.length === 0) return null;
  parts.push(command.slice(start).trim());
  return parts.every(Boolean) ? parts : null;
}

const psQuote = (value: string) => "'" + value.replaceAll("'", "''") + "'";
const shQuote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";

function buildSegmentedScript(parts: string[], outputPath: string, metaPath: string, windows: boolean): string {
  if (windows) {
    const setup = [
      "[Console]::OutputEncoding = $OutputEncoding = [Text.UTF8Encoding]::new($false)",
      "$__remioOut = " + psQuote(outputPath),
      "$__remioMeta = " + psQuote(metaPath),
      "function __remioRecord([int]$idx, [int]$code) { [Console]::Out.Flush(); [Console]::Error.Flush(); $__fs = [IO.File]::Open($__remioOut, 'Open', 'Read', [IO.FileShare]'ReadWrite, Delete'); try { [IO.File]::AppendAllText($__remioMeta, \"$idx $($__fs.Length) $code`n\") } finally { $__fs.Dispose() } }",
    ];
    const body = parts.map((part, index) => [
      "$global:LASTEXITCODE = 0",
      part,
      "$__remioCode = if (-not $? -or ($LASTEXITCODE -and $LASTEXITCODE -ne 0)) { if ($LASTEXITCODE) { $LASTEXITCODE } else { 1 } } else { 0 }",
      `__remioRecord ${index} $__remioCode`,
      "if ($__remioCode -ne 0) { exit $__remioCode }",
    ].join("\n"));
    return [...setup, ...body].join("\n");
  }
  const setup = [
    "__remio_out=" + shQuote(outputPath),
    "__remio_meta=" + shQuote(metaPath),
    '__remio_record() { __remio_end=$(wc -c < "$__remio_out"); printf \'%s %s %s\\n\' "$1" "${__remio_end##* }" "$2" >> "$__remio_meta"; }',
  ];
  const body = parts.map((part, index) => [
    part,
    "__remio_code=$?",
    `__remio_record ${index} "$__remio_code"`,
    'if [ "$__remio_code" -ne 0 ]; then exit "$__remio_code"; fi',
  ].join("\n"));
  return [...setup, ...body].join("\n");
}

function readTailSlice(fd: number, start: number, end: number, maxBytes = verifyTailBytes): { text: string; truncated: boolean } {
  const length = Math.max(0, end - start);
  const count = Math.min(length, maxBytes);
  const bytes = Buffer.alloc(count);
  if (count > 0) readSync(fd, bytes, 0, count, end - count);
  let offset = 0;
  while (length > count && offset < count && (bytes[offset] & 0xc0) === 0x80) offset++;
  return { text: bytes.toString("utf8", offset).replace(/\r?\n$/, ""), truncated: length > count };
}

function allocateBudgets(sizes: number[], total: number): number[] {
  const budgets = sizes.map(() => 0);
  const order = sizes.map((size, index) => ({ size, index })).sort((a, b) => a.size - b.size);
  let remaining = Math.max(0, total);
  for (let i = 0; i < order.length; i++) {
    const share = Math.floor(remaining / (order.length - i));
    const granted = Math.min(order[i].size, share);
    budgets[order[i].index] = granted;
    remaining -= granted;
  }
  return budgets;
}

function readExecutedSegments(metaPath: string, parts: string[], totalBytes: number, exitCode: number): ExecutedSegment[] {
  const segments: ExecutedSegment[] = [];
  let cursor = 0;
  if (existsSync(metaPath)) {
    for (const line of readFileSync(metaPath, "utf8").split(/\r?\n/)) {
      if (!line.trim()) continue;
      const [rawIndex, rawEnd, rawCode] = line.trim().split(/\s+/);
      const index = Number(rawIndex);
      const end = Number(rawEnd);
      const code = Number(rawCode);
      if (!Number.isInteger(index) || index !== segments.length || index >= parts.length || !Number.isFinite(end) || !Number.isInteger(code)) {
        return [];
      }
      const boundedEnd = Math.max(cursor, Math.min(totalBytes, end));
      segments.push({ index, command: parts[index], start: cursor, end: boundedEnd, exitCode: code });
      cursor = boundedEnd;
    }
  }
  const lastExit = segments.at(-1)?.exitCode;
  if (segments.length < parts.length && ((exitCode !== 0 && (lastExit === undefined || lastExit === 0)) || totalBytes > cursor)) {
    segments.push({ index: segments.length, command: parts[segments.length], start: cursor, end: totalBytes, exitCode });
  }
  return segments;
}

function formatSegmentedTail(fd: number, segments: ExecutedSegment[], totalParts: number, timeoutNote: string): string {
  const headers = segments.map(seg => {
    const collapsed = seg.command.replace(/\s+/g, " ");
    const preview = collapsed.length > 80 ? collapsed.slice(0, 77) + "..." : collapsed;
    return `[${seg.index + 1}/${totalParts}] (exit ${seg.exitCode}) ${preview}`;
  });
  const rawLines = segments.map(seg => {
    const { text } = readTailSlice(fd, seg.start, seg.end);
    return text ? text.split(/\r?\n/) : ["(无输出)"];
  });
  const lineBudgets = allocateBudgets(rawLines.map(lines => lines.length), Math.max(segments.length, verifyTailLines - segments.length));
  const bodies = rawLines.map((lines, i) => lines.slice(-Math.max(1, lineBudgets[i])).join("\n"));
  const overhead = headers.reduce((sum, header) => sum + header.length + 1, 0) + (segments.length - 1) + (timeoutNote ? timeoutNote.length + 1 : 0);
  const charBudgets = allocateBudgets(bodies.map(body => body.length), verifyTailChars - overhead);
  const blocks = segments.map((_, i) => headers[i] + "\n" + (charBudgets[i] > 0 ? bodies[i].slice(-charBudgets[i]).replace(/^[\uDC00-\uDFFF]/, "") : ""));
  if (timeoutNote) blocks.push(timeoutNote);
  return blocks.join("\n").slice(-verifyTailChars).replace(/^[\uDC00-\uDFFF]/, "");
}

function verify(command: string, cwd: string, timeout: number, verifyEnv?: Record<string, string>, logDir?: string) {
  const dir = logDir ?? mkdtempSync(path.join(tmpdir(), "remio-verify-"));
  const outputPath = path.join(dir, "output");
  const metaPath = path.join(dir, "meta");
  const fd = openSync(outputPath, "w+");
  try {
    let verifyExitCode = 0;
    const windows = process.platform === "win32";
    const parts = splitTopLevelAnd(command, windows);
    const script = parts
      ? buildSegmentedScript(parts, outputPath, metaPath, windows)
      : windows
        ? "[Console]::OutputEncoding = $OutputEncoding = [Text.UTF8Encoding]::new($false); "
          + command + "\nif (-not $?) { if ($LASTEXITCODE) { exit $LASTEXITCODE }; exit 1 }"
        : command;
    const args = windows
      ? ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")]
      : ["-c", script];
    try {
      execFileSync(windows ? "powershell.exe" : "sh", args, {
        cwd, timeout, env: { ...process.env, ...verifyEnv }, windowsHide: true, stdio: ["ignore", fd, fd],
      });
    } catch (error) {
      const result = error as { code?: string; status?: number };
      verifyExitCode = result.code === "ETIMEDOUT" ? 124 : result.status ?? 1;
    }
    const size = fstatSync(fd).size;
    const { text: output, truncated } = readTailSlice(fd, 0, size);
    const lines = output ? output.split(/\r?\n/) : [];
    const timeoutNote = verifyExitCode === 124 ? "验证命令超时（" + timeout + " 毫秒）" : "";
    if (timeoutNote) lines.push(timeoutNote);
    const joined = lines.join("\n");
    if (parts && (truncated || lines.length > verifyTailLines || joined.length > verifyTailChars)) {
      const segments = readExecutedSegments(metaPath, parts, size, verifyExitCode);
      if (segments.length >= 2) {
        return { verifyExitCode, verifyOutputTail: formatSegmentedTail(fd, segments, parts.length, timeoutNote) };
      }
    }
    const verifyOutputTail = lines.slice(-verifyTailLines).join("\n").slice(-verifyTailChars).replace(/^[\uDC00-\uDFFF]/, "");
    return { verifyExitCode, verifyOutputTail };
  } finally {
    closeSync(fd);
    if (!logDir) rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
}

// Run the original gate in its own process so HTTP pause requests and other
// workers can progress while it runs. Only the bounded result travels over stdout.
export async function reverifyCommand(command: string, cwd: string, env: Record<string, string>, signal: AbortSignal) {
  signal.throwIfAborted();
  const dir = mkdtempSync(path.join(tmpdir(), "remio-reverify-"));
  const checking = promisify(execFile)(process.execPath, [import.meta.filename, "--verify", dir, command], {
    cwd, env: { ...process.env, ...env }, windowsHide: true, encoding: "utf8",
  });
  const stop = () => {
    const pid = checking.child.pid;
    if (!pid || checking.child.exitCode !== null) return;
    try {
      if (process.platform === "win32") {
        execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
      } else {
        const processes = execFileSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8" })
          .trim().split("\n").map(row => row.trim().split(/\s+/).map(Number));
        const tree = [pid];
        for (const parent of tree) tree.push(...processes.filter(([, ppid]) => ppid === parent).map(([child]) => child));
        for (const child of tree.reverse()) {
          try { process.kill(child, "SIGKILL"); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
        }
      }
    } catch {
      // When tree termination is denied, drain the bounded gate before removing its worktree.
    }
  };
  signal.addEventListener("abort", stop, { once: true });
  try {
    const { stdout } = await checking;
    signal.throwIfAborted();
    return JSON.parse(stdout) as { verifyExitCode: number; verifyOutputTail: string };
  } finally {
    signal.removeEventListener("abort", stop);
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename && process.argv[2] === "--verify") {
  process.stdout.write(JSON.stringify(verify(process.argv[4], process.cwd(), resolveVerifyTimeoutMs(), undefined, process.argv[3])));
}

function fingerprint(file: string, buffer: Buffer): string | undefined {
  try {
    const stat = lstatSync(file);
    if (stat.isSymbolicLink()) return hash("sha256", readlinkSync(file, { encoding: "buffer" }));
    if (stat.isFile()) {
      const fd = openSync(file, "r");
      try {
        const digest = createHash("sha256");
        let count: number;
        while ((count = readSync(fd, buffer, 0, buffer.length, null)) > 0) {
          digest.update(buffer.subarray(0, count));
        }
        return digest.digest("hex");
      } finally {
        closeSync(fd);
      }
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return "DELETED";
  }
}

function diffPatchPreview(cwd: string, paths: string[]): string {
  const limit = 6000;
  // Each UTF-16 code unit needs at most three UTF-8 bytes.
  const maxBuffer = 3 * limit;
  let patch: string;
  let partial = false;
  try {
    patch = execFileSync("git", [...gitBaseArgs, "diff", "--no-color", ...paths], {
      cwd, windowsHide: true, maxBuffer, stdio: ["ignore", "pipe", "pipe"],
    }).toString("utf8");
  } catch (error) {
    const result = error as NodeJS.ErrnoException & { stdout: Buffer };
    if (result.code !== "ENOBUFS") throw error;
    partial = true;
    patch = new StringDecoder("utf8").write(result.stdout.subarray(0, maxBuffer));
  }
  if (!partial && patch.length <= limit) return patch;
  const marker = "\n[已截断，预览末尾之后的全部差异未展示]";
  return patch.slice(0, limit - marker.length).replace(/[\uD800-\uDBFF]$/, "") + marker;
}

export function compareSiteSnapshots(previous: SiteSnapshot | null | undefined, current: SiteSnapshot, priorNoProgressCount = 0): SupervisorProgressSummary {
  const result: SupervisorProgressSummary = {
    status: "no_baseline", comparable: false, previousRound: previous?.round ?? null, currentRound: current.round,
    headChanged: false, addedFiles: [], removedFiles: [], modifiedFiles: [], unchangedFiles: [],
    verifyComparable: false, verifyChanged: false, consecutiveNoProgressRounds: 0, stagnatedTwoRounds: false,
    summary: "尚无上一轮快照。",
  };
  if (!previous) return result;

  const gitComparable = previous.isGitRepo && current.isGitRepo;
  result.headChanged = gitComparable && previous.headCommit !== undefined && current.headCommit !== undefined
    && previous.headCommit !== current.headCommit;
  const before = new Map(Object.entries(previous.fileFingerprints ?? {}));
  const after = new Map(Object.entries(current.fileFingerprints ?? {}));
  const fingerprintComparable = previous.fileFingerprints !== undefined && current.fileFingerprints !== undefined
    && (before.size > 0 || after.size > 0);
  let missingFingerprint = false;
  if (gitComparable || fingerprintComparable) {
    const oldFiles = new Set(gitComparable ? previous.changedFiles : before.keys());
    const newFiles = new Set(gitComparable ? current.changedFiles : after.keys());
    for (const file of [...new Set([...oldFiles, ...newFiles])].sort()) {
      if (!oldFiles.has(file)) result.addedFiles.push(file);
      else if (!newFiles.has(file)) result.removedFiles.push(file);
      else if (!before.has(file) || !after.has(file)) missingFingerprint = true;
      else if (before.get(file) !== after.get(file)) result.modifiedFiles.push(file);
      else result.unchangedFiles.push(file);
    }
  }
  result.verifyComparable = previous.verifyExitCode != null && current.verifyExitCode != null;
  result.verifyChanged = result.verifyComparable && (previous.verifyCommand !== current.verifyCommand
    || previous.verifyExitCode !== current.verifyExitCode || hash("sha256", previous.verifyOutputTail) !== hash("sha256", current.verifyOutputTail));
  if (result.headChanged || result.addedFiles.length || result.removedFiles.length || result.modifiedFiles.length || result.verifyChanged) {
    result.comparable = true;
    result.status = "progressed";
    result.summary = "提交头、变更文件或正式验收结果有变化。";
  } else if ((gitComparable || fingerprintComparable || result.verifyComparable) && !missingFingerprint) {
    result.comparable = true;
    result.status = "no_progress";
    result.consecutiveNoProgressRounds = priorNoProgressCount + 1;
    result.stagnatedTwoRounds = result.consecutiveNoProgressRounds >= 2;
    result.summary = "现场证据连续 " + result.consecutiveNoProgressRounds + " 轮无变化。";
  } else {
    result.status = "unknown";
    result.summary = "现场证据不足，无法判断本轮进展。";
  }
  return result;
}

export function readStageOutput(file: string): string | undefined {
  if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) return;
  const text = readUtf8(file);
  return text.trim() ? text : undefined;
}

export function workerOutputFields(workdir: string, workerOutput: string, ...candidates: (string | undefined)[]) {
  let workerOutputFile: string | undefined;
  for (const candidate of candidates) {
    if (!candidate) continue;
    const file = path.resolve(workdir, candidate);
    const text = readStageOutput(file);
    if (text === undefined) continue;
    workerOutput = text;
    workerOutputFile = within(workdir, file) ? path.relative(workdir, file).replace(/\\/g, "/") : file;
    break;
  }
  return { workerOutputTail: workerOutput.slice(-4000), ...(workerOutputFile && { workerOutputFile }) };
}

export function captureSiteSnapshot(options: CaptureSnapshotOptions): SiteSnapshot {
  const { workdir, round, workerAgent } = options;
  const repo = detectRepo(workdir);
  const verifyCommand = typeof options.verifyCommand === "string" && options.verifyCommand.trim() || null;
  const snapshot: SiteSnapshot = {
    capturedAt: new Date().toISOString(), round, workerAgent,
    ...workerOutputFields(workdir, options.workerOutput, options.workerOutputFile),
    isGitRepo: repo.isGitRepo, branch: repo.currentBranch, gitStatusShort: "", diffStat: "",
    changedFiles: [], diffPatchPreview: "", verifyCommand, verifyExitCode: null, verifyOutputTail: "",
  };
  if (repo.repoRoot) {
    const root = repo.repoRoot;
    try {
      snapshot.headCommit = git(root, "rev-parse", "--verify", "--quiet", "HEAD").trimEnd();
    } catch (error) {
      if ((error as { status?: number }).status !== 1) throw error;
      snapshot.headCommit = null;
    }
    const paths = ["--", ".", ":(exclude,top).remio", ":(exclude,top).remio-worktrees"];
    snapshot.gitStatusShort = git(root, "status", "--short", ...paths).trimEnd();
    const entries = git(root, "status", "--porcelain=v1", "-uall", "-z", ...paths).split("\0").slice(0, -1);
    const fingerprints = new Map<string, string>();
    const buffer = Buffer.allocUnsafe(64 * 1024);
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      const file = entry.slice(3);
      snapshot.changedFiles.push(file);
      const digest = fingerprint(path.join(root, file), buffer);
      if (digest !== undefined) fingerprints.set(file, digest);
      if (/[RC]/.test(entry.slice(0, 2))) i++;
    }
    snapshot.fileFingerprints = Object.fromEntries(fingerprints);
    snapshot.diffStat = git(root, "diff", "--stat", ...paths).trimEnd();
    snapshot.diffPatchPreview = diffPatchPreview(root, paths);
  }
  if (verifyCommand && options.runVerify !== false) Object.assign(snapshot, verify(verifyCommand, workdir, resolveVerifyTimeoutMs(options.timeoutMs), options.verifyEnv));
  const dir = options.persistDir ?? path.join(workdir, ".remio", "snapshots");
  mkdirSync(dir, { recursive: true });
  const destination = path.join(dir, "round-" + round + ".json");
  const tmp = destination + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(tmp, JSON.stringify(snapshot, null, 2), "utf8");
    renameWithRetry(tmp, destination);
  } finally {
    rmSync(tmp, { force: true });
  }
  return snapshot;
}
