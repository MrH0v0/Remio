import { execFileSync } from "node:child_process";
import { appendFileSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, rmSync, unlinkSync } from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { DirtyMergeStrategy, MergePreflightResult, WorktreeDiffSummary, WorktreeFileDiff } from "./types.ts";
import { formatCommitTitle, git, gitBaseArgs, normalizeLineEndingDrift, worktreeExcludes as excludes } from "./worktree-hygiene.ts";
export { git };

export interface RepoInfo {
  isGitRepo: boolean;
  repoRoot: string | null;
  currentBranch: string | null;
}

export interface CreatedWorktree {
  worktreePath: string;
  branchName: string;
  baseBranch: string;
}

export interface MergeResult {
  merged: boolean;
  commitHash: string | null;
  conflictFiles: string[];
  message: string;
  normalizedFiles?: string[];
  previousHead?: string | null;
}

function probe(cwd: string, ...args: string[]): string | null {
  try {
    return git(cwd, ...args).trimEnd();
  } catch (error) {
    if ((error as { status?: number }).status) return null;
    throw error;
  }
}

export function getHeadCommit(cwd: string): string | null {
  return probe(cwd, "rev-parse", "--verify", "--quiet", "HEAD");
}

export function detectRepo(dirPath: string): RepoInfo {
  const root = existsSync(dirPath) && probe(dirPath, "rev-parse", "--show-toplevel");
  if (!root) return { isGitRepo: false, repoRoot: null, currentBranch: null };
  return {
    isGitRepo: true, repoRoot: path.resolve(root),
    currentBranch: probe(dirPath, "symbolic-ref", "--quiet", "--short", "HEAD"),
  };
}

function identity(cwd: string): string[] {
  const missing: string[] = [];
  for (const [key, value] of [["user.name", "Remio"], ["user.email", "remio@local"]]) {
    if (!probe(cwd, "config", "--get", key)) missing.push(key + "=" + value);
  }
  return missing;
}

export function initProjectDir(dirPath: string, initGit: boolean): RepoInfo {
  mkdirSync(dirPath, { recursive: true });
  const repo = detectRepo(dirPath);
  if (!initGit) return repo;
  if (!repo.isGitRepo && probe(dirPath, "init", "-b", "main") === null) git(dirPath, "init");
  for (const setting of identity(dirPath)) git(dirPath, "config", "--local", ...setting.split("="));
  if (!probe(dirPath, "rev-parse", "--verify", "HEAD")) {
    git(dirPath, "commit", "--only", "--allow-empty", "-m", "chore: init Remio workspace");
  }
  return detectRepo(dirPath);
}

function token(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 60).replace(/^-|-$/g, "");
}

export function createThreadWorktree(repoRoot: string, threadId: string, slug?: string, fromBranch?: string): CreatedWorktree {
  if (!probe(repoRoot, "rev-parse", "--verify", "HEAD")) throw new Error("请先创建初始提交（base commit），再创建工作树。");
  const baseBranch = fromBranch?.trim() || probe(repoRoot, "symbolic-ref", "--quiet", "--short", "HEAD");
  if (!baseBranch) throw new Error("主工作区处于游离 HEAD，请先切换到基准分支再创建工作树。");
  if (fromBranch?.trim() && probe(repoRoot, "show-ref", "--verify", "--quiet", "refs/heads/" + baseBranch) === null) {
    throw new Error("指定的基准分支不存在：" + baseBranch);
  }
  const common = git(repoRoot, "rev-parse", "--git-common-dir").trimEnd();
  const info = path.resolve(repoRoot, common, "info");
  mkdirSync(info, { recursive: true });
  const exclude = path.join(info, "exclude");
  const contents = existsSync(exclude) ? readFileSync(exclude, "utf8") : "";
  const lines = contents.split(/\r?\n/);
  const missing = [".remio-worktrees/", ".remio/"].filter(line => !lines.includes(line));
  if (missing.length) {
    const separator = contents && !contents.endsWith("\n") ? "\n" : "";
    appendFileSync(exclude, separator + missing.join("\n") + "\n");
  }
  const rawId = token(threadId) || "thread";
  const id = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(rawId) ? "thread-" + rawId : rawId;
  const branchName = "remio/" + [id, token(slug ?? "")].filter(Boolean).join("-");
  const worktreePath = path.join(repoRoot, ".remio-worktrees", id);
  git(repoRoot, "worktree", "add", "-b", branchName, path.resolve(worktreePath), baseBranch);
  git(repoRoot, "config", "--local", "branch." + branchName + ".remioStart", getHeadCommit(worktreePath)!);
  return { worktreePath, branchName, baseBranch };
}

export function commitWorktreeChanges(cwd: string, baseBranch: string, message: string, config = identity(cwd).flatMap(setting => ["-c", setting])): string[] {
  if (!git(cwd, "status", "--porcelain", "--untracked-files=all", "--", ".", ...excludes)) return [];
  const normalizedFiles = normalizeLineEndingDrift(cwd, baseBranch);
  // Passing an ignored directory to git add, even as a negative pathspec,
  // can fail. Feed Git only the changed paths, including untracked files.
  const paths = git(cwd, "ls-files", "--modified", "--others", "--exclude-standard", "--deduplicate", "-z", "--", ".", ...excludes);
  if (paths) execFileSync("git", [...gitBaseArgs, "--literal-pathspecs", "add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"], {
    cwd, input: paths, windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
  });
  if (git(cwd, "diff", "--cached", "--name-only", "--", ".", ...excludes)) {
    git(cwd, ...config, "commit", "--only", "-m", formatCommitTitle(message), "--", ".", ...excludes);
  }
  return normalizedFiles;
}

function mergeTitle(message: string): string {
  const subject = formatCommitTitle(message);
  const title = formatCommitTitle("合并任务 " + subject);
  return title === subject ? "合并工作树改动" : title;
}

export function rebaseWorktreeOntoBranch(worktreePath: string, targetBranch: string, commitMessage = "Night Shift changes") {
  const config = identity(worktreePath).flatMap(setting => ["-c", setting]);
  const normalizedFiles = commitWorktreeChanges(worktreePath, targetBranch, commitMessage, config);
  try {
    git(worktreePath, ...config, "rebase", "--no-autostash", "--no-update-refs", targetBranch);
    return { rebased: true, conflictFiles: [], message: "", normalizedFiles };
  } catch (error) {
    let conflictFiles: string[];
    try {
      conflictFiles = records(git(worktreePath, "diff", "--name-only", "--diff-filter=U", "-z"));
    } finally {
      const inRebase = ["rebase-merge", "rebase-apply"].some(name =>
        existsSync(path.resolve(worktreePath, git(worktreePath, "rev-parse", "--git-path", name).trimEnd())));
      if (inRebase) git(worktreePath, "rebase", "--abort");
    }
    return { rebased: false, conflictFiles, message: "rebase 失败：" + (conflictFiles.join("、") || String(error)), normalizedFiles };
  }
}

function records(output: string): string[] {
  return output.split("\0").slice(0, -1);
}

const diffArgs = ["diff", "--find-renames", "--no-ext-diff", "--no-color"];
const diffPaths = ["--", ".", ...excludes];
const noIndexArgs = ["diff", "--no-index", "--no-ext-diff", "--no-color"];
const filePatchBytes = 32 * 1024;
const totalPatchBytes = 256 * 1024;
const omitted = "[omitted]";
const truncated = "\n... [truncated]";

function comparisonBase(cwd: string, base: string): string {
  return git(cwd, "merge-base", base, "HEAD").trimEnd();
}

function trackedChanges(cwd: string, base: string) {
  const entries = records(git(cwd, ...diffArgs, "--name-status", "-z", base, ...diffPaths));
  const files: Pick<WorktreeFileDiff, "path" | "previousPath" | "status">[] = [];
  const statuses: Record<string, WorktreeFileDiff["status"]> = { A: "added", D: "deleted", R: "renamed" };
  for (let i = 0; i < entries.length;) {
    const kind = entries[i++][0];
    const previousPath = kind === "R" ? entries[i++] : undefined;
    files.push({ path: entries[i++], ...(previousPath && { previousPath }), status: statuses[kind] ?? "modified" });
  }
  return files;
}

function untrackedPaths(cwd: string): string[] {
  return records(git(cwd, "ls-files", "--others", "--exclude-standard", "-z", ...diffPaths));
}

export function listWorktreeChangedPaths(cwd: string, baseBranch: string): string[] {
  const base = comparisonBase(cwd, baseBranch);
  const paths = new Set<string>();
  for (const file of trackedChanges(cwd, base)) {
    paths.add(file.path);
    if (file.previousPath) paths.add(file.previousPath);
  }
  for (const file of untrackedPaths(cwd)) paths.add(file);
  return [...paths];
}

function untrackedStat(cwd: string, file: string): string {
  try {
    return git(cwd, ...noIndexArgs, "--numstat", "--", "/dev/null", file);
  } catch (error) {
    const result = error as { status?: number; stdout: string };
    if (result.status === 1) return result.stdout;
    throw error;
  }
}

export function truncatePatch(patch: string, limit = filePatchBytes, partial = false): string {
  if (!partial && Buffer.byteLength(patch) <= limit) return patch;
  const prefix = Buffer.from(patch).subarray(0, limit - truncated.length);
  return new StringDecoder("utf8").write(prefix) + truncated;
}

// Bound the pipe itself: a single changed line can be much larger than the response.
function readPatch(cwd: string, args: string[], limit: number) {
  let bytes: Buffer;
  let partial = false;
  try {
    bytes = execFileSync("git", [...gitBaseArgs, ...args], {
      cwd, windowsHide: true, maxBuffer: limit, stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    const result = error as { code?: string; status?: number; stdout: Buffer };
    partial = result.code === "ENOBUFS";
    if (!partial && !(result.status === 1 && args.includes("--no-index"))) throw error;
    bytes = result.stdout;
  }
  const text = partial ? new StringDecoder("utf8").write(bytes.subarray(0, limit)) : bytes.toString("utf8");
  return { text, partial };
}

// Git still C-quotes control characters, quotes and backslashes with core.quotepath=false.
function patchHeaderPath(prefix: string, file: string): string {
  if (!/[\x00-\x1f\x7f"\\]/u.test(file)) return prefix + file;
  const escapes: Record<string, string> = { "\x07": "a", "\b": "b", "\t": "t", "\n": "n", "\v": "v", "\f": "f", "\r": "r", '"': '"', "\\": "\\" };
  return '"' + prefix + file.replace(/[\x00-\x1f\x7f"\\]/gu, ch =>
    "\\" + (escapes[ch] ?? ch.charCodeAt(0).toString(8).padStart(3, "0"))) + '"';
}

function loadTrackedPatches(cwd: string, base: string, files: WorktreeFileDiff[]) {
  const patches = new Map<WorktreeFileDiff, { text: string; partial: boolean }>();
  if (!files.length) return patches;
  const { text, partial } = readPatch(cwd, [...diffArgs, "--patch", "--src-prefix=a/", "--dst-prefix=b/",
    "--submodule=short", base, ...diffPaths], totalPatchBytes);
  const headers = [...text.matchAll(/(?:^|(?<=\n))diff --git [^\n]*/g)];
  // File order comes from the same Git comparison. A type change can produce two sections.
  let index = 0;
  for (let i = 0; i < headers.length && index < files.length; i++) {
    const header = headers[i];
    if (partial && header.index + header[0].length === text.length) break;
    let file = files[index];
    while (header[0] !== "diff --git " + patchHeaderPath("a/", file.previousPath ?? file.path) + " " + patchHeaderPath("b/", file.path)) {
      if (++index === files.length) return patches;
      file = files[index];
    }
    const section = text.slice(header.index, headers[i + 1]?.index);
    patches.set(file, { text: (patches.get(file)?.text ?? "") + section, partial: partial && i === headers.length - 1 });
    if (file.status !== "modified") index++;
  }
  return patches;
}

export function getWorktreeDiff(worktreePath: string, baseBranch: string): WorktreeDiffSummary {
  const compareBase = comparisonBase(worktreePath, baseBranch);
  const files = trackedChanges(worktreePath, compareBase).map(file => ({ ...file, additions: 0, deletions: 0, patch: "" }));
  const byPath = new Map(files.map(file => [file.path, file]));
  const stats = records(git(worktreePath, ...diffArgs, "--numstat", "-z", compareBase, ...diffPaths));
  for (let i = 0; i < stats.length;) {
    const [, added, deleted, name] = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/u.exec(stats[i++])!;
    // Renames have an empty name followed by two NUL-terminated paths.
    const file = byPath.get(name || stats[i + 1]);
    if (!name) i += 2;
    if (!file) continue; // A change can appear after the name scan.
    file.additions = Number(added) || 0;
    file.deletions = Number(deleted) || 0;
  }
  const trackedPatches = loadTrackedPatches(worktreePath, compareBase, files);
  for (const file of untrackedPaths(worktreePath)) {
    const [added, deleted] = untrackedStat(worktreePath, file).split("\t");
    files.push({ path: file, status: "untracked", additions: Number(added) || 0, deletions: Number(deleted) || 0, patch: "" });
  }
  // Reserve omission markers before assigning any preview bytes.
  const marker = files.length * omitted.length <= totalPatchBytes ? omitted : "~";
  const legend = marker === "~" ? "[omitted: ~ and empty patches also indicate omitted files]" : "";
  const markerBudget = totalPatchBytes - legend.length;
  let remaining = Math.max(0, markerBudget - files.length * marker.length);
  for (const [index, file] of files.entries()) {
    if (index === 0 && legend) {
      file.patch = legend;
      continue;
    }
    file.patch = index < markerBudget ? marker : "";
    const limit = Math.min(filePatchBytes, remaining + file.patch.length);
    if (limit <= truncated.length) continue;
    const preview = file.status === "untracked"
      ? readPatch(worktreePath, [...noIndexArgs, "--patch", "--", "/dev/null", file.path], limit)
      : trackedPatches.get(file);
    if (!preview) continue;
    file.patch = truncatePatch(preview.text, limit, preview.partial);
    remaining += marker.length - Buffer.byteLength(file.patch);
  }
  return {
    baseBranch, headBranch: git(worktreePath, "rev-parse", "--abbrev-ref", "HEAD").trimEnd(), files,
    totalAdditions: files.reduce((n, f) => n + f.additions, 0),
    totalDeletions: files.reduce((n, f) => n + f.deletions, 0),
  };
}

function pathKey(file: string): string {
  const normalized = file.replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

export function pathsCollide(a: string, b: string): boolean {
  const left = pathKey(a);
  const right = pathKey(b);
  return left === right || left.startsWith(right + "/") || right.startsWith(left + "/");
}

function* parents(key: string) {
  for (let slash = key.lastIndexOf("/"); slash >= 0; slash = key.lastIndexOf("/")) {
    key = key.slice(0, slash);
    yield key;
  }
}

function incomingCollisions(workdir: string, base: string, local: string[]): string[] {
  const incoming = new Set(untrackedPaths(workdir).map(pathKey));
  for (const file of trackedChanges(workdir, comparisonBase(workdir, base))) {
    incoming.add(pathKey(file.path));
    if (file.previousPath) incoming.add(pathKey(file.previousPath));
  }
  // Index both directions of pathsCollide's directory boundary once for the whole scan.
  const directories = new Set<string>();
  for (const key of incoming) for (const parent of parents(key)) directories.add(parent);
  return [...new Set(local)].filter(file => {
    const key = pathKey(file);
    if (incoming.has(key) || directories.has(key)) return true;
    for (const parent of parents(key)) if (incoming.has(parent)) return true;
    return false;
  });
}

function formatFileList(files: string[]): string {
  const preview = files.slice(0, 5).join("、");
  return files.length > 5 ? preview + " 等 " + files.length + " 项" : preview;
}

export function inspectMainWorkspaceStatus(repoRoot: string) {
  const entries = records(git(repoRoot, "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all", "--", ".", ...excludes));
  const dirtyTrackedFiles: string[] = [];
  const untrackedFiles: string[] = [];
  for (const entry of entries) {
    (entry.startsWith("?? ") ? untrackedFiles : dirtyTrackedFiles).push(entry.slice(3));
  }
  const currentBranch = probe(repoRoot, "symbolic-ref", "--quiet", "--short", "HEAD");
  return { isDirty: entries.length > 0, dirtyTrackedFiles, untrackedFiles, currentBranch };
}

function externallyMergedWorktree(root: string, workdir: string, branch: string, base: string): boolean {
  if (branch === base || !existsSync(path.join(workdir, ".git")) || !path.relative(root, workdir)) return false;
  const ref = "refs/heads/" + branch;
  const registered = registeredWorktrees(root).some(entry =>
    !path.relative(entry.location, workdir) && entry.fields.includes("branch " + ref));
  return registered && branchMergedSinceCreation(root, branch, base) && !unfinishedGitOperation(workdir) && !inspectMainWorkspaceStatus(workdir).isDirty;
}

function branchMergedSinceCreation(root: string, branch: string, base: string): boolean {
  const ref = "refs/heads/" + branch;
  if (branch === base || probe(root, "merge-base", "--is-ancestor", ref, "refs/heads/" + base) === null) return false;
  const tip = git(root, "rev-parse", ref).trimEnd();
  const start = getWorktreeStartCommit(root, branch);
  return !!start && start !== tip;
}

export function getWorktreeStartCommit(root: string, branch: string) {
  // Older worktrees can use Git's original branch creation entry.
  return probe(root, "config", "--get", "branch." + branch + ".remioStart")
    ?? git(root, "reflog", "show", "--format=%H %gs", "refs/heads/" + branch).split(/\r?\n/)
      .find(line => line.includes(" branch: Created from "))?.split(" ")[0];
}

function unfinishedGitOperation(workdir: string): boolean {
  const gitDir = git(workdir, "rev-parse", "--absolute-git-dir").trimEnd();
  return ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply", "sequencer"].some(name => existsSync(path.join(gitDir, name)))
    || !!git(workdir, "ls-files", "--unmerged", "--", ".", ...excludes);
}

export function cleanupExternallyMergedWorktree(repoRoot: string, worktreePath: string, branchName: string, baseBranch: string): void {
  const present = existsSync(worktreePath);
  if (!present && probe(repoRoot, "show-ref", "--verify", "--quiet", "refs/heads/" + branchName) === null) {
    removeWorktreeSafely(repoRoot, worktreePath, branchName);
    return;
  }
  let merged: boolean;
  if (!present) merged = branchMergedSinceCreation(repoRoot, branchName, baseBranch);
  else if (isCleanupRemainder(repoRoot, worktreePath, branchName)) {
    merged = probe(repoRoot, "merge-base", "--is-ancestor", "refs/heads/" + branchName, "refs/heads/" + baseBranch) !== null;
  } else {
    merged = externallyMergedWorktree(repoRoot, worktreePath, branchName, baseBranch);
  }
  if (!merged) {
    throw new Error("任务分支尚未确认外部合入，或工作树仍有未提交改动。");
  }
  cleanupMergedWorktree(repoRoot, worktreePath, branchName, baseBranch);
}

export function preflightMergeWorktree(repoRoot: string, worktreePath: string, branchName: string, baseBranch: string): MergePreflightResult {
  const main = inspectMainWorkspaceStatus(repoRoot);
  const taskBranch = existsSync(path.join(worktreePath, ".git")) && detectRepo(worktreePath).currentBranch;
  const overlappingFiles = main.isDirty && taskBranch === branchName
    ? incomingCollisions(worktreePath, baseBranch, [...main.dirtyTrackedFiles, ...main.untrackedFiles]) : [];
  const externallyMerged = taskBranch === branchName && externallyMergedWorktree(repoRoot, worktreePath, branchName, baseBranch);
  const dirty = main.dirtyTrackedFiles.length > 0;
  const overlaps = new Set(overlappingFiles);
  const untrackedConflicts = main.untrackedFiles.filter(file => overlaps.has(file));
  const onBase = main.currentBranch === baseBranch;
  let blocker = "";
  if (taskBranch !== branchName) blocker = "任务工作树不存在、处于游离 HEAD 或已切换分支，请先恢复 " + branchName;
  else if (externallyMerged) blocker = "任务分支已在外部合入，可同步线程状态。";
  else if (!main.currentBranch) blocker = "主工作区处于游离 HEAD，请先切回 " + baseBranch;
  else if (unfinishedGitOperation(repoRoot) || unfinishedGitOperation(worktreePath)) blocker = "请先完成工作区中正在进行的 Git 操作。";
  else if (!onBase && main.isDirty) blocker = "主工作区存在改动，请先切回 " + baseBranch;
  else if (untrackedConflicts.length) blocker = "主工作区存在与本次合并同名的未跟踪文件（" + formatFileList(untrackedConflicts) + "），请先移走或处理。";
  const overlap = overlappingFiles.length ? "重叠文件：" + formatFileList(overlappingFiles) : "与任务分支无文件重叠";
  const message = blocker || (dirty ? "主工作区存在未提交的已跟踪改动（" + formatFileList(main.dirtyTrackedFiles) + "）" : "可以直接合并。");
  return { ...main, baseBranch, branchName, overlappingFiles, externallyMerged,
    canMergeDirectly: !blocker && !dirty, canPreCommitMerge: !blocker && dirty && onBase,
    canAutoStashMerge: !blocker && dirty && onBase && !overlappingFiles.length,
    message: dirty ? message + " " + overlap : message };
}

export interface MergeOptions {
  dirtyStrategy?: DirtyMergeStrategy;
  precommitMessage?: string;
}

function precommitTrackedChanges(root: string, title: string, config: string[]) {
  // Carry staged additions and deletions into the commit. In particular, a new
  // untracked file may occupy a staged deletion's path. Leave it on disk.
  const index = path.resolve(root, git(root, "rev-parse", "--git-path", "index").trimEnd());
  const temp = mkdtempSync(path.join(path.dirname(index), "remio-precommit-"));
  const tempIndex = path.join(temp, "index");
  const env = { ...process.env, GIT_INDEX_FILE: tempIndex };
  function indexGit(...args: string[]) {
    execFileSync("git", [...gitBaseArgs, ...args], { cwd: root, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  }
  try {
    copyFileSync(index, tempIndex);
    indexGit("add", "-u");
    indexGit("reset", "-q", "HEAD", "--", ".remio", ".remio-worktrees");
    indexGit(...config, "commit", "-m", title);
    git(root, "reset", "-q", "HEAD", "--", ".", ...excludes);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

/** Remove Windows junctions / symlinks inside a worktree before git deletes it so linked targets (e.g. main node_modules) are never wiped. */
function unlinkWorktreeReparsePoints(dir: string, depth = 0): void {
  if (depth > 3) return;
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    if (entry.name === ".git") continue;
    const full = path.join(dir, entry.name);
    let stat;
    try { stat = lstatSync(full); } catch { continue; }
    if (stat.isSymbolicLink()) {
      try { unlinkSync(full); } catch { try { rmdirSync(full); } catch { /* Best-effort junction detach. */ } }
      continue;
    }
    if (stat.isDirectory() && entry.name !== "node_modules") {
      unlinkWorktreeReparsePoints(full, depth + 1);
    }
  }
}

function registeredWorktrees(root: string) {
  return git(root, "worktree", "list", "--porcelain", "-z").split("\0\0").filter(Boolean).map(entry => {
    const [location, ...fields] = entry.split("\0");
    return { location: path.resolve(location.slice("worktree ".length)), fields };
  });
}

function directoryIdentity(dir: string) {
  const stat = lstatSync(dir, { bigint: true });
  if (!stat.isDirectory()) throw new Error("工作树路径不再是原目录");
  return JSON.stringify([pathKey(path.resolve(dir)), String(stat.dev), String(stat.ino)]);
}

function isCleanupRemainder(root: string, dir: string, branch: string) {
  const saved = probe(root, "config", "--local", "--get", "branch." + branch + ".remioCleanup");
  return saved !== null && saved === directoryIdentity(dir) &&
    (!existsSync(path.join(dir, ".git")) || !detectRepo(dir).isGitRepo);
}

function removeWorktreeSafely(repoRoot: string, worktreePath: string, branchName: string): void {
  const resolved = path.resolve(worktreePath);
  const list = registeredWorktrees(repoRoot);
  const entry = list.find(item => !path.relative(item.location, resolved));
  const branchField = "branch refs/heads/" + branchName;
  const present = existsSync(resolved);
  if ((entry && (entry === list[0] || !entry.fields.includes(branchField))) || list.some(item => item !== entry &&
    (item.fields.includes(branchField) || pathKey(item.location).startsWith(pathKey(resolved) + "/")))) {
    throw new Error("路径或分支属于其他工作树");
  }
  const locked = entry?.fields.find(field => field === "locked" || field.startsWith("locked "));
  if (locked) throw new Error("Git 工作树已锁定：" + locked);
  if (entry) {
    const original = present ? directoryIdentity(resolved) : null;
    if (present && !isCleanupRemainder(repoRoot, resolved, branchName)) {
      const gitFile = path.join(resolved, ".git");
      if (!existsSync(gitFile) || !lstatSync(gitFile).isFile() || probe(resolved, "symbolic-ref", "--quiet", "HEAD") !== "refs/heads/" + branchName ||
        path.relative(git(repoRoot, "rev-parse", "--path-format=absolute", "--git-common-dir").trimEnd(),
          git(resolved, "rev-parse", "--path-format=absolute", "--git-common-dir").trimEnd())) {
        throw new Error("当前目录与任务工作树登记不符");
      }
      unlinkWorktreeReparsePoints(resolved);
    }
    try {
      git(repoRoot, "worktree", "remove", "--force", resolved);
    } finally {
      // Git for Windows can drop the registration even though a sharing violation
      // left the directory behind. Keep the branch and its exact directory identity for retry.
      if (original && existsSync(resolved)) git(repoRoot, "config", "--local", "branch." + branchName + ".remioCleanup", original);
    }
  } else if (present) {
    if (!isCleanupRemainder(repoRoot, resolved, branchName)) {
      throw new Error("无法确认残留目录属于本任务");
    }
    rmSync(resolved, { recursive: true, force: true });
  }
  if (existsSync(resolved)) throw new Error("任务工作树目录仍存在");
  if (entry && registeredWorktrees(repoRoot).some(item => !path.relative(item.location, resolved))) {
    throw new Error("Git 工作树登记仍存在");
  }
}

function cleanupMergedWorktree(root: string, workdir: string, branch: string, base: string) {
  if (branch === base) throw new Error("任务分支与目标分支相同");
  removeWorktreeSafely(root, workdir, branch);
  const ref = "refs/heads/" + branch;
  if (probe(root, "show-ref", "--verify", "--quiet", ref) === null) return;
  // Check against the integration target, which may be checked out in another worktree.
  git(root, "-c", "branch." + branch + ".remote=.", "-c", "branch." + branch + ".merge=refs/heads/" + base, "branch", "-d", branch);
  if (probe(root, "show-ref", "--verify", "--quiet", ref) !== null) throw new Error("任务分支仍存在");
}

function mergedMessage(root: string, workdir: string, branch: string, base: string): string {
  const message = "Merged into " + base;
  try {
    cleanupMergedWorktree(root, workdir, branch, base);
    return message;
  } catch (error) {
    const reason = error instanceof Error ? error.message.trim().slice(0, 600) : String(error);
    return message + "；清理未完成（工作树 " + path.resolve(workdir) + "，分支 " + branch +
      "）。解除占用或处理下列原因后可单独重试清理：" + reason;
  }
}

export function mergeThreadWorktree(repoRoot: string, worktreePath: string, branchName: string, baseBranch: string, commitMessage: string, options: MergeOptions = {}): MergeResult {
  if (!existsSync(path.join(worktreePath, ".git")) && branchMergedSinceCreation(repoRoot, branchName, baseBranch)) {
    const commitHash = git(repoRoot, "rev-parse", baseBranch).trimEnd();
    return { merged: true, commitHash, conflictFiles: [], message: mergedMessage(repoRoot, worktreePath, branchName, baseBranch) };
  }
  const check = preflightMergeWorktree(repoRoot, worktreePath, branchName, baseBranch);
  if (check.externallyMerged && check.currentBranch === baseBranch && !check.dirtyTrackedFiles.length) {
    const commitHash = getHeadCommit(repoRoot);
    return { merged: true, commitHash, conflictFiles: [], message: mergedMessage(repoRoot, worktreePath, branchName, baseBranch) };
  }
  const strategy = options.dirtyStrategy ?? "reject";
  const stash = strategy === "stash_pop" && check.canAutoStashMerge;
  const precommit = strategy === "precommit" && check.canPreCommitMerge;
  if (!check.canMergeDirectly && !stash && !precommit) {
    return { merged: false, commitHash: null, conflictFiles: check.overlappingFiles, message: check.message };
  }
  const config = identity(worktreePath).flatMap(setting => ["-c", setting]);
  const normalizedFiles = commitWorktreeChanges(worktreePath, baseBranch, commitMessage, config);
  if (check.currentBranch !== baseBranch) git(repoRoot, "checkout", baseBranch);
  if (precommit) {
    const title = options.precommitMessage?.trim() || formatCommitTitle("合并前保存主工作区改动 " + commitMessage);
    precommitTrackedChanges(repoRoot, title, config);
  }
  let stashHash: string | null = null;
  const stashName = "remio: auto-stash before merge " + branchName;
  if (stash) {
    const previous = probe(repoRoot, "rev-parse", "--verify", "refs/stash");
    git(repoRoot, ...config, "stash", "push", "-m", stashName);
    stashHash = probe(repoRoot, "rev-parse", "--verify", "refs/stash");
    if (!stashHash || stashHash === previous) throw new Error("Git 未能暂存主工作区改动。");
  }
  let failure: MergeResult | undefined;
  const previousHead = getHeadCommit(repoRoot);
  try {
    git(repoRoot, ...config, "merge", "--no-autostash", "--no-ff", "-m", mergeTitle(commitMessage), branchName);
  } catch (error) {
    const conflictFiles = records(git(repoRoot, "diff", "--name-only", "--diff-filter=U", "-z"));
    let message = "合并被 Git 安全拦截：" + String(error);
    if (probe(repoRoot, "rev-parse", "--verify", "MERGE_HEAD")) {
      git(repoRoot, "merge", "--abort");
      message = "合并发生冲突已自动中止，请在任务分支中处理冲突。";
    }
    failure = { merged: false, commitHash: null, conflictFiles, message, normalizedFiles };
  }
  let recovery = "";
  if (stashHash) {
    const saved = git(repoRoot, "stash", "list", "--format=%H %gd").split(/\r?\n/)
      .find(line => line.startsWith(stashHash + " "))?.split(" ")[1];
    try {
      if (!saved) throw new Error("找不到原暂存引用");
      git(repoRoot, "stash", "pop", "--index", saved);
    } catch {
      recovery = "；恢复暂存遇阻，请检查 git status。暂存 " + stashName + "（" + (saved ?? stashHash)
        + "），处理冲突后可按需恢复：git stash apply --index " + stashHash;
    }
  }
  if (failure) return { ...failure, message: failure.message + recovery };
  const commitHash = git(repoRoot, "rev-parse", "HEAD").trimEnd();
  return { merged: true, commitHash, previousHead, conflictFiles: [],
    message: mergedMessage(repoRoot, worktreePath, branchName, baseBranch) + recovery, normalizedFiles };
}

export function mergeWorktreeIntoTargetWorktree(
  repoRoot: string,
  targetWorktreePath: string,
  targetBranch: string,
  sourceWorktreePath: string,
  sourceBranch: string,
  commitMessage: string,
): MergeResult {
  const target = path.resolve(targetWorktreePath);
  if (!existsSync(path.join(target, ".git"))) {
    return { merged: false, commitHash: null, conflictFiles: [], message: "过夜集成工作树不存在：" + target };
  }
  const currentTarget = probe(target, "symbolic-ref", "--quiet", "--short", "HEAD");
  if (currentTarget !== targetBranch) {
    return { merged: false, commitHash: null, conflictFiles: [], message: "过夜集成工作树不在预期分支 " + targetBranch };
  }
  const hasSourceGit = existsSync(path.join(sourceWorktreePath, ".git"));
  if (hasSourceGit ? externallyMergedWorktree(repoRoot, sourceWorktreePath, sourceBranch, targetBranch)
    : probe(repoRoot, "merge-base", "--is-ancestor", sourceBranch, targetBranch) !== null) {
    return { merged: true, commitHash: git(target, "rev-parse", "HEAD").trimEnd(), conflictFiles: [],
      message: mergedMessage(repoRoot, sourceWorktreePath, sourceBranch, targetBranch) };
  }
  const config = identity(sourceWorktreePath).flatMap(setting => ["-c", setting]);
  const normalizedFiles = hasSourceGit ? commitWorktreeChanges(sourceWorktreePath, targetBranch, commitMessage, config) : [];
  try {
    git(target, ...config, "merge", "--no-ff", "-m", mergeTitle(commitMessage), sourceBranch);
  } catch (error) {
    if (!probe(target, "rev-parse", "--verify", "MERGE_HEAD")) {
      return { merged: false, commitHash: null, conflictFiles: [], message: "合入过夜集成分支被 Git 拦截：" + String(error), normalizedFiles };
    }
    const conflictFiles = records(git(target, "diff", "--name-only", "--diff-filter=U", "-z"));
    git(target, "merge", "--abort");
    return { merged: false, commitHash: null, conflictFiles, message: "合入过夜集成分支发生冲突，已自动中止。", normalizedFiles };
  }
  const commitHash = git(target, "rev-parse", "HEAD").trimEnd();
  return { merged: true, commitHash, conflictFiles: [], message: mergedMessage(repoRoot, sourceWorktreePath, sourceBranch, targetBranch), normalizedFiles };
}

export function discardThreadWorktree(repoRoot: string, worktreePath: string, branchName: string): void {
  removeWorktreeSafely(repoRoot, worktreePath, branchName);
  if (probe(repoRoot, "show-ref", "--verify", "--quiet", "refs/heads/" + branchName) !== null) {
    git(repoRoot, "branch", "-D", branchName);
  }
}
