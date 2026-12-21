import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { physicalPath, readUtf8, renameWithRetry, within } from "./files.ts";
import type { CouncilRecord, NightShiftRecord, ProjectRecord, ProofArtifact, ThreadRecord, TimelineEvent, VoiceCueEvent } from "./types.ts";

export type StoreChangeEvent =
  | { type: "project.updated"; project: ProjectRecord }
  | { type: "thread.updated"; thread: ThreadRecord }
  | { type: "thread.deleted"; threadId: string }
  | { type: "council_updated"; council: CouncilRecord }
  | { type: "council_deleted"; councilId: string }
  | { type: "nightshift.updated"; nightShift: NightShiftRecord }
  | { type: "nightshift.deleted"; nightShiftId: string }
  | { type: "autoloop.updated"; reason?: string }
  | { type: "voice.cue"; cue: VoiceCueEvent };

export type StoreListener = (event: StoreChangeEvent) => void;

interface State {
  projects: ProjectRecord[];
  threads: Map<string, ThreadRecord>;
  councils: CouncilRecord[];
  nightShifts: NightShiftRecord[];
}

const journalByteLimit = 1024 * 1024;
const journalRecordLimit = 256;

type ThreadChange =
  | { op: "save"; id: string; thread: ThreadRecord }
  | { op: "delete"; id: string }
  | { op: "patch"; id: string; patch: Partial<ThreadRecord>; clear: (keyof ThreadRecord)[] }
  | { op: "timeline"; id: string; event: TimelineEvent; updatedAt?: string }
  | { op: "proof"; id: string; artifact: ProofArtifact; updatedAt: string };

function changedThread(current: ThreadRecord | undefined, change: ThreadChange): ThreadRecord | undefined {
  if (change.op === "save") return change.thread;
  if (!current) throw new Error("Unknown thread: " + change.id);
  switch (change.op) {
    case "delete": return undefined;
    case "patch": {
      const thread = { ...current, ...change.patch };
      for (const key of change.clear) delete thread[key];
      return thread;
    }
    case "timeline": return { ...current, timeline: [...current.timeline, change.event], updatedAt: change.updatedAt ?? current.updatedAt };
    case "proof": return { ...current, proofArtifacts: [...current.proofArtifacts, change.artifact], updatedAt: change.updatedAt };
    default: throw new Error("Unknown thread journal operation");
  }
}

function replaceThread(threads: Map<string, ThreadRecord>, id: string, thread: ThreadRecord | undefined) {
  threads.delete(id);
  if (thread) threads.set(id, thread);
}

function replace<T extends { id: string }>(items: T[], value: T): T[] {
  return [...items.filter(item => item.id !== value.id), structuredClone(value)];
}

export class RemioStore {
  private readonly configuredPath: string;
  private readonly externalPaths: string[];
  private storePath: string;
  private state: State;
  private sequence: number;
  private journalBytes = 0;
  private journalRecords = 0;
  private journalNeedsTrim = false;
  private readonly listeners = new Set<StoreListener>();

  constructor(storePath?: string) {
    this.configuredPath = path.resolve(storePath ?? path.join(process.cwd(), "data", "remio-state.json"));
    // Each installation resumes its own snapshot, even if the legacy file never existed.
    const identity = path.join(physicalPath(path.dirname(this.configuredPath)), path.basename(this.configuredPath));
    const key = createHash("sha256").update(process.platform === "win32" ? identity.toLowerCase() : identity).digest("hex");
    this.externalPaths = [path.join(os.homedir(), ".remio"), path.join(os.tmpdir(), "remio")]
      .map(root => path.join(root, "stores", key, "remio-state.json"));
    this.storePath = this.externalPaths.find(file => fs.existsSync(file)) ?? this.configuredPath;
    const raw = fs.existsSync(this.storePath) ? JSON.parse(readUtf8(this.storePath)) : {};
    this.state = {
      projects: Array.isArray(raw.projects) ? raw.projects : [],
      threads: new Map(Array.isArray(raw.threads) ? raw.threads.map((thread: ThreadRecord) => [thread.id, thread]) : []),
      councils: Array.isArray(raw.councils) ? raw.councils : [],
      nightShifts: Array.isArray(raw.nightShifts) ? raw.nightShifts : [],
    };
    this.sequence = raw.journalSequence ?? 0;
    this.replayJournal();
    if (storePath === undefined) this.keepStateOutside(process.cwd());
  }

  private get journalPath() { return this.storePath + ".ndjson"; }

  private replayJournal() {
    if (!fs.existsSync(this.journalPath)) return;
    const bytes = fs.readFileSync(this.journalPath);
    const watermark = this.sequence;
    // Only a newline commits a record. Use byte offsets even for a torn UTF-8 character.
    let start = 0;
    for (let end = bytes.indexOf(10); end !== -1; end = bytes.indexOf(10, start)) {
      const entry: ThreadChange & { seq: number } = JSON.parse(bytes.toString("utf8", start, end));
      start = end + 1;
      if (!Number.isSafeInteger(entry.seq) || entry.seq <= 0) throw new Error("Invalid thread journal sequence");
      if (entry.seq <= watermark) continue;
      if (entry.seq !== this.sequence + 1) throw new Error("Gap in thread journal at sequence " + entry.seq);
      const thread = changedThread(this.state.threads.get(entry.id), entry);
      replaceThread(this.state.threads, entry.id, thread);
      this.sequence = entry.seq;
      this.journalRecords++;
    }
    this.journalBytes = this.journalRecords ? start : 0;
    this.journalNeedsTrim = this.journalBytes !== bytes.length;
  }

  keepStateOutside(projectRoot: string) {
    const root = physicalPath(projectRoot);
    const inside = (file: string) => within(root, physicalPath(path.dirname(file))) || within(root, physicalPath(file));
    if (!inside(this.storePath)) return;
    // Failing a write must not silently create a second database from the old snapshot.
    if (this.storePath !== this.configuredPath && fs.existsSync(this.storePath)) throw new Error("目标目录包含正在使用的 Remio 外部状态库");
    const destination = this.externalPaths.find(file => !inside(file));
    if (!destination) throw new Error("没有位于目标项目外的 Remio 状态目录");
    // Publish all acknowledged changes at the new location before switching writers.
    this.writeSnapshot(destination, this.state, this.sequence);
    this.storePath = destination;
    this.journalBytes = 0;
    this.journalRecords = 0;
    this.journalNeedsTrim = false;
  }

  get dataDir() {
    // Council artifacts retain their configured root across a state migration.
    return path.dirname(this.configuredPath);
  }

  listCouncils(projectId?: string) {
    return structuredClone(this.state.councils.filter(c => projectId === undefined || c.projectId === projectId))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  getCouncil(id: string) {
    return structuredClone(this.state.councils.find(council => council.id === id));
  }

  saveCouncil(council: CouncilRecord) {
    this.commit({ ...this.state, councils: replace(this.state.councils, council) }, { type: "council_updated", council });
    return structuredClone(council);
  }

  updateCouncil(id: string, patch: Partial<CouncilRecord>) {
    const council = this.getCouncil(id);
    if (!council) throw new Error("Unknown council: " + id);
    return this.saveCouncil({ ...council, ...patch, id, updatedAt: new Date().toISOString() });
  }

  deleteCouncil(id: string) {
    const council = this.getCouncil(id);
    if (!council) throw new Error("Unknown council: " + id);
    this.commit({ ...this.state, councils: this.state.councils.filter(c => c.id !== id) }, { type: "council_deleted", councilId: id });
    return council;
  }

  private writeSnapshot(file: string, state: State, sequence: number) {
    const tmp = file + "." + randomUUID() + ".tmp";
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try {
      fs.writeFileSync(tmp, JSON.stringify({ ...state, threads: [...state.threads.values()], journalSequence: sequence }), "utf8");
      renameWithRetry(tmp, file);
    } catch (error) {
      fs.rmSync(tmp, { force: true });
      throw error;
    }
  }

  private checkpoint(state: State, sequence: number) {
    this.writeSnapshot(this.storePath, state, sequence);
    this.state = state;
    this.sequence = sequence;
    if (this.journalBytes || this.journalNeedsTrim) {
      // The rename committed the change. A locked old log is safe to replay or trim on the next write.
      this.journalNeedsTrim = true;
      try {
        fs.rmSync(this.journalPath, { force: true });
        this.journalNeedsTrim = false;
      } catch { /* The snapshot watermark covers every old record. */ }
    }
    this.journalBytes = 0;
    this.journalRecords = 0;
  }

  private commit(state: State, event: StoreChangeEvent) {
    this.checkpoint(state, this.sequence);
    this.notify(event);
  }

  private notify(event: StoreChangeEvent) {
    for (const listener of this.listeners) {
      try { listener(structuredClone(event)); } catch { /* Subscribers cannot roll back a saved change. */ }
    }
  }

  listProjects() {
    return structuredClone(this.state.projects).sort((a, b) => b.lastUsedAt.localeCompare(a.lastUsedAt));
  }

  getProject(id: string) {
    return structuredClone(this.state.projects.find(project => project.id === id));
  }

  upsertProject(project: ProjectRecord) {
    this.commit({ ...this.state, projects: replace(this.state.projects, project) }, { type: "project.updated", project });
    return structuredClone(project);
  }

  listThreads(projectId?: string) {
    return structuredClone([...this.state.threads.values()].filter(t => projectId === undefined || t.projectId === projectId))
      .sort((a, b) => String(b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));
  }

  // Bulk session operations need neither timeline/snapshot copies nor a recency sort.
  threadSummaries(projectId?: string) {
    const summaries = [];
    for (const thread of this.state.threads.values()) {
      if (projectId !== undefined && thread.projectId !== projectId) continue;
      const { id, status, updatedAt, nightShiftId, workspaceMode, activeStageRun } = thread;
      summaries.push({ id, projectId: thread.projectId, status, updatedAt, nightShiftId, workspaceMode, hasActiveRun: !!activeStageRun });
    }
    return summaries;
  }

  getThread(id: string) {
    return structuredClone(this.state.threads.get(id));
  }

  private writeThread(change: ThreadChange) {
    const previous = this.state.threads.get(change.id);
    const next = changedThread(previous, change);
    const seq = this.sequence + 1;
    const line = Buffer.from(JSON.stringify({ seq, ...change }) + "\n");
    if (this.journalRecords + 1 >= journalRecordLimit || this.journalBytes + line.length >= journalByteLimit) {
      const threads = new Map(this.state.threads);
      replaceThread(threads, change.id, next);
      this.checkpoint({ ...this.state, threads }, seq);
    } else {
      if (!fs.existsSync(this.storePath)) this.writeSnapshot(this.storePath, this.state, this.sequence);
      if (this.journalNeedsTrim && fs.existsSync(this.journalPath)) fs.truncateSync(this.journalPath, this.journalBytes);
      this.journalNeedsTrim = false;
      try {
        fs.appendFileSync(this.journalPath, line);
      } catch (error) {
        // A short write may have left a prefix. Remove it before a retry can append to it.
        this.journalNeedsTrim = true;
        if (fs.existsSync(this.journalPath)) fs.truncateSync(this.journalPath, this.journalBytes);
        throw error;
      }
      replaceThread(this.state.threads, change.id, next);
      this.sequence = seq;
      this.journalRecords++;
      this.journalBytes += line.length;
    }
    this.notify(next ? { type: "thread.updated", thread: next } : { type: "thread.deleted", threadId: change.id });
    return structuredClone((next ?? previous)!);
  }

  saveThread(thread: ThreadRecord) {
    return this.writeThread({ op: "save", id: thread.id, thread: structuredClone(thread) });
  }

  updateThread(id: string, patch: Partial<ThreadRecord>, options: { touchUpdatedAt?: boolean } = {}) {
    const values = { ...structuredClone(patch), id };
    if (options.touchUpdatedAt !== false) values.updatedAt = new Date().toISOString();
    else if (values.updatedAt === undefined) delete values.updatedAt;
    const clear = (Object.keys(values) as (keyof ThreadRecord)[]).filter(key => values[key] === undefined);
    return this.writeThread({ op: "patch", id, patch: values, clear });
  }

  deleteThread(id: string) {
    return this.writeThread({ op: "delete", id });
  }

  appendTimeline(id: string, event: Omit<TimelineEvent, "id" | "at"> & { id?: string; at?: string },
    options: { touchUpdatedAt?: boolean } = {}) {
    const now = new Date().toISOString();
    return this.writeThread({ op: "timeline", id, event: { ...structuredClone(event), id: event.id ?? randomUUID(), at: event.at ?? now },
      ...(options.touchUpdatedAt !== false && { updatedAt: now }) });
  }

  addProofArtifact(id: string, artifact: Omit<ProofArtifact, "createdAt"> & { createdAt?: string }) {
    const now = new Date().toISOString();
    return this.writeThread({ op: "proof", id, artifact: { ...structuredClone(artifact), createdAt: artifact.createdAt ?? now }, updatedAt: now });
  }

  listNightShifts(projectId?: string) {
    return structuredClone(this.state.nightShifts.filter(s => projectId === undefined || s.projectId === projectId))
      .sort((a, b) => String(b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));
  }

  nightShiftSummaries() {
    return this.state.nightShifts.map(({ id, projectId, status, updatedAt, items }) => ({
      id, projectId, status, updatedAt,
      threadIds: items.flatMap(item => [item.threadId, item.reconcileSourceThreadId]).filter(id => id != null),
    }));
  }

  getNightShift(id: string) {
    return structuredClone(this.state.nightShifts.find(shift => shift.id === id));
  }

  saveNightShift(nightShift: NightShiftRecord) {
    this.commit({ ...this.state, nightShifts: replace(this.state.nightShifts, nightShift) }, { type: "nightshift.updated", nightShift });
    return structuredClone(nightShift);
  }

  updateNightShift(id: string, patch: Partial<NightShiftRecord>) {
    const shift = this.getNightShift(id);
    if (!shift) throw new Error("Unknown night shift: " + id);
    return this.saveNightShift({ ...shift, ...patch, id, updatedAt: new Date().toISOString() });
  }

  deleteNightShift(id: string) {
    const shift = this.getNightShift(id);
    if (!shift) throw new Error("Unknown night shift: " + id);
    this.deleteNightShifts(new Set([id]));
    return shift;
  }

  deleteNightShifts(ids: ReadonlySet<string>) {
    if (!ids.size) return;
    const nightShifts = this.state.nightShifts.filter(shift => !ids.has(shift.id));
    this.checkpoint({ ...this.state, nightShifts }, this.sequence);
    for (const nightShiftId of ids) this.notify({ type: "nightshift.deleted", nightShiftId });
  }

  notifyAutoloopUpdated(reason?: string) {
    this.notify(reason ? { type: "autoloop.updated", reason } : { type: "autoloop.updated" });
  }

  notifyVoiceCue(cue: VoiceCueEvent) {
    this.notify({ type: "voice.cue", cue });
  }

  subscribe(listener: StoreListener) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
}
