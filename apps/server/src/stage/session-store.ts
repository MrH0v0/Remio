import { randomUUID } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { physicalPath, within, writeJsonAtomic } from "./fs-utils.ts";
import type { StageEvent, StageReferenceCard, StageSession } from "./types.ts";

export const MAX_REFERENCE_BYTES = 8 * 1024 * 1024;
const imageTypes = new Map([[".png", "image/png"], [".jpg", "image/jpeg"], [".jpeg", "image/jpeg"], [".webp", "image/webp"]]);

export class StageError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function safeName(value: string) {
  if (!value || value.length > 240 || /[\\/:<>"|?*\x00-\x1f]|[. ]$/.test(value) ||
      /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(value)) {
    throw new StageError(400, "Invalid file name");
  }
  return value;
}

export class StageSessionStore {
  readonly dataDir: string;
  private sessions?: StageSession[];
  private listeners = new Set<(event: StageEvent) => void>();

  constructor(dataDir = path.resolve("data")) {
    this.dataDir = physicalPath(dataDir);
  }

  private local(...parts: string[]) {
    const file = path.join(this.dataDir, ...parts.map(safeName));
    const actual = physicalPath(file);
    if (!within(this.dataDir, actual) || path.relative(file, actual) !== "") throw new StageError(400, "Invalid storage path");
    return actual;
  }

  private rows() {
    if (!this.sessions) {
      const file = this.local("remio-stage.json");
      this.sessions = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")).sessions : [];
      if (!Array.isArray(this.sessions)) throw new Error("Invalid Stage session file");
    }
    return this.sessions;
  }

  list(): StageSession[] {
    return structuredClone(this.rows());
  }

  get(id: string): StageSession {
    const session = this.lookup(id);
    if (!session) throw new StageError(404, "Session not found");
    return session;
  }

  lookup(id: string): StageSession | undefined {
    return structuredClone(this.rows().find(row => row.id === id));
  }

  subscribe(listener: (event: StageEvent) => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private save(rows: StageSession[], event: StageEvent) {
    writeJsonAtomic(this.local("remio-stage.json"), { sessions: rows });
    this.sessions = rows;
    for (const listener of this.listeners) {
      try { listener(event); } catch { process.emitWarning("Stage change listener failed"); }
    }
  }

  create(fields: Pick<StageSession, "title" | "layoutMode" | "syncMode" | "threadId">) {
    const now = new Date().toISOString();
    const session: StageSession = {
      ...structuredClone(fields), id: randomUUID(), createdAt: now, updatedAt: now,
      targets: [], panes: [], pins: [], references: [],
    };
    this.save([...this.rows(), session], { type: "session.created", sessionId: session.id, id: session.id });
    return structuredClone(session);
  }

  update(sessionId: string, type: StageEvent["type"], id: string, edit: (draft: StageSession) => void) {
    const session = this.get(sessionId);
    edit(session);
    session.updatedAt = new Date().toISOString();
    this.save(this.rows().map(row => row.id === sessionId ? session : row), { type, sessionId, id });
    return structuredClone(session);
  }

  delete(id: string) {
    const session = this.get(id);
    const dir = this.local("stage", session.id);
    this.save(this.rows().filter(row => row.id !== id), { type: "session.deleted", sessionId: id, id });
    rmSync(dir, { recursive: true, force: true });
  }

  artifactDir(id: string) {
    this.get(id);
    return this.local("stage", id, "artifacts");
  }

  artifactFile(id: string, name: string) {
    this.get(id);
    return this.existing(this.local("stage", id, "artifacts", name));
  }

  private existing(file: string) {
    if (!statSync(file, { throwIfNoEntry: false })?.isFile()) throw new StageError(404, "File not found");
    return file;
  }

  private referencePath(sessionId: string, ref: StageReferenceCard) {
    return this.local("stage", sessionId, "references", ref.id + path.extname(ref.filename).toLowerCase());
  }

  addReference(sessionId: string, filename: string, data: Buffer) {
    this.get(sessionId);
    const contentType = imageTypes.get(path.extname(safeName(filename)).toLowerCase());
    if (!contentType) throw new StageError(400, "Expected PNG, JPEG or WebP");
    if (!data.length) throw new StageError(400, "Empty reference image");
    if (data.length > MAX_REFERENCE_BYTES) throw new StageError(413, "Reference image too large");
    const ref = { id: randomUUID(), filename, contentType, size: data.length };
    const file = this.referencePath(sessionId, ref);
    mkdirSync(path.dirname(file), { recursive: true });
    const fd = openSync(file, "wx");
    try {
      try { writeFileSync(fd, data); } finally { closeSync(fd); }
      this.update(sessionId, "reference.created", ref.id, session => { session.references.push(ref); });
    } catch (error) {
      rmSync(file, { force: true });
      throw error;
    }
    return ref;
  }

  referenceFile(sessionId: string, id: string) {
    const ref = this.get(sessionId).references.find(item => item.id === id);
    if (!ref) throw new StageError(404, "Reference not found");
    return { ref, file: this.existing(this.referencePath(sessionId, ref)) };
  }

  removeReference(sessionId: string, id: string) {
    const { file } = this.referenceFile(sessionId, id);
    this.update(sessionId, "reference.deleted", id, session => {
      session.references = session.references.filter(item => item.id !== id);
    });
    rmSync(file, { force: true });
  }
}
