import { randomUUID } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { readUtf8, renameWithRetry } from "./files.ts";
import type { ReviewResult, SiteSnapshot } from "./types.ts";

export interface LessonInput {
  source: "merge" | "review_rejection" | "manual";
  category: "verify" | "pitfall" | "convention";
  summary: string;
  verifyCommand?: string;
  files?: string[];
}

export interface Lesson extends LessonInput {
  id: string;
  createdAt: string;
}

export interface ProjectMemory {
  constitution: string;
  lessons: Lesson[];
}

const constitutionLimit = 8192;
const lessonLimit = 30;

function memoryFile(projectPath: string, name: string) {
  return path.join(projectPath, ".remio", name);
}

function writeMemoryFile(file: string, content: string | Buffer) {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(tmp, content);
    renameWithRetry(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
}

export function saveConstitution(projectPath: string, constitution: string) {
  const bytes = Buffer.alloc(constitutionLimit);
  const length = bytes.write(constitution.replace(/^\uFEFF/, ""), "utf8");
  writeMemoryFile(memoryFile(projectPath, "constitution.md"), bytes.subarray(0, length));
}

function readConstitution(projectPath: string) {
  const file = memoryFile(projectPath, "constitution.md");
  if (!existsSync(file)) return "";
  const fd = openSync(file, "r");
  try {
    const bytes = Buffer.alloc(constitutionLimit);
    const length = readSync(fd, bytes, 0, bytes.length, 0);
    // A manual edit may straddle the byte limit. Omit the incomplete code point.
    return new StringDecoder("utf8").write(bytes.subarray(0, length)).replace(/^\uFEFF/, "");
  } finally {
    closeSync(fd);
  }
}

export function isLessonInput(value: unknown): value is LessonInput {
  if (!value || typeof value !== "object") return false;
  const v = value as Partial<LessonInput>;
  return (v.source === "merge" || v.source === "review_rejection" || v.source === "manual") &&
    (v.category === "verify" || v.category === "pitfall" || v.category === "convention") &&
    typeof v.summary === "string" && !!v.summary.trim() &&
    (v.verifyCommand === undefined || (typeof v.verifyCommand === "string" && !!v.verifyCommand.trim())) &&
    (v.files === undefined || (Array.isArray(v.files) && v.files.every(f => typeof f === "string" && f.trim())));
}

function normalize(input: LessonInput): LessonInput {
  return { source: input.source, category: input.category, summary: input.summary.trim(),
    ...(input.verifyCommand && { verifyCommand: input.verifyCommand.trim() }),
    ...(input.files?.length && { files: [...new Set(input.files.map(f => f.trim()))].sort() }) };
}

function readLessons(projectPath: string): Lesson[] {
  const file = memoryFile(projectPath, "lessons.jsonl");
  if (!existsSync(file)) return [];
  const recent = new Map<string, Lesson>();
  for (const line of readUtf8(file).split(/\r?\n/)) {
    if (!line.trim()) continue;
    let item;
    try { item = JSON.parse(line); } catch { continue; }
    const { id, createdAt } = item ?? {};
    if (typeof id !== "string" || !id || typeof createdAt !== "string" || !isLessonInput(item)) continue;
    const lesson = normalize(item);
    const key = JSON.stringify(lesson);
    recent.delete(key);
    recent.set(key, { id, createdAt, ...lesson });
  }
  return [...recent.values()].slice(-lessonLimit);
}

export function readProjectMemory(projectPath: string): ProjectMemory {
  return { constitution: readConstitution(projectPath), lessons: readLessons(projectPath) };
}

function writeLessons(projectPath: string, lessons: Lesson[]) {
  writeMemoryFile(memoryFile(projectPath, "lessons.jsonl"), lessons.map(l => JSON.stringify(l) + "\n").join(""));
}

export function appendLesson(projectPath: string, input: LessonInput) {
  if (!isLessonInput(input)) throw new Error("Invalid lesson");
  const lesson = normalize(input);
  const key = JSON.stringify(lesson);
  const existing = readLessons(projectPath);
  const previous = existing.find(l => JSON.stringify(normalize(l)) === key);
  const entry = previous ?? { id: randomUUID(), createdAt: new Date().toISOString(), ...lesson };
  writeLessons(projectPath, [...existing.filter(l => l !== previous), entry].slice(-lessonLimit));
  return entry;
}

export function removeLesson(projectPath: string, id: string) {
  writeLessons(projectPath, readLessons(projectPath).filter(l => l.id !== id));
}

export function clearLessons(projectPath: string) {
  writeLessons(projectPath, []);
}

export function formatStableMemoryPrefix(memory: ProjectMemory): string {
  const sections: string[] = [];
  if (memory.constitution.trim()) sections.push("## 工程宪法\n" + memory.constitution);
  // Reserve room for the static templates and dynamic input path on Windows.
  // Prefer recent, complete entries so a clipped command is never presented as executable.
  let remaining = 8800 - memory.constitution.length;
  const lines: string[] = [];
  for (const lesson of memory.lessons.toReversed()) {
    const line = JSON.stringify(normalize(lesson));
    if (line.length + 1 > remaining) continue;
    lines.unshift(line);
    remaining -= line.length + 1;
  }
  if (memory.lessons.length) {
    if (lines.length < memory.lessons.length) lines.push("其余经验超出提示词长度预算。");
    sections.push("## 历史经验\n" + lines.join("\n"));
  }
  return sections.length ? "# 项目记忆\n" + sections.join("\n\n") : "";
}

export function harvestMergeLesson(snapshot: Pick<SiteSnapshot, "verifyCommand" | "verifyExitCode" | "changedFiles"> | null): LessonInput | undefined {
  if (snapshot?.verifyExitCode !== 0 || !snapshot.verifyCommand?.trim()) return;
  return normalize({ source: "merge", category: "verify", summary: "合并前已通过此验收命令。",
    verifyCommand: snapshot.verifyCommand, files: snapshot.changedFiles });
}

function isMetaReviewFinding(title: string, summary: string, file: string): boolean {
  if (title === "审查未通过") return true;
  const normalizedFile = file.replace(/\\/g, "/");
  if (/(?:^|\/)\.remio(?:\/|$)/i.test(normalizedFile)) return true;
  // A concrete project file or a defect in the field itself is actionable.
  if (path.posix.extname(normalizedFile) || !/\bworkerOutputTail\b/.test(summary)) return false;
  if (title && !/交付|汇报|报告|回执|快照|摘要|总结|说明|workerOutputTail/.test(title)) return false;
  return /(?:摘要|总结|汇报|报告|回执|交付说明)\s*(?:过短|太短|不全|不完整|缺失|缺少|格式不符)/.test(summary) ||
    /(?:缺少|缺失|未提供)(?:完整)?(?:交付)?(?:汇报|报告|回执|说明)/.test(summary) ||
    /(?:仅|只)(?:有|为|是|包含|写了)?(?:单|一)[句行]|workerOutputTail\s*(?:过短|太短)/.test(summary);
}

export function harvestReviewRejectionLessons(review: ReviewResult): LessonInput[] {
  if (review.passed) return [];
  const lessons: LessonInput[] = [];
  for (const f of review.findings) {
    if (f.level !== "blocking") continue;
    const title = typeof f.title === "string" ? f.title.trim() : "";
    const detail = typeof f.detail === "string" ? f.detail.trim() : "";
    const summary = [title, detail].filter(Boolean).join("：");
    if (!summary) continue;
    const file = typeof f.file === "string" ? f.file.trim() : "";
    if (isMetaReviewFinding(title, summary, file)) continue;
    lessons.push(normalize({
      source: "review_rejection", category: "pitfall", summary,
      files: file ? [file] : undefined,
    }));
  }
  return lessons;
}
