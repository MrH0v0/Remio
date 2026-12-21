import { mkdirSync, realpathSync, renameSync, rmSync, writeFileSync, lstatSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";

export function physicalPath(file: string): string {
  const absolute = path.resolve(file);
  if (path.dirname(absolute) === absolute || lstatSync(absolute, { throwIfNoEntry: false })) return realpathSync.native(absolute);
  return path.join(physicalPath(path.dirname(absolute)), path.basename(absolute));
}

export function within(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}

export function renameWithRetry(source: string, destination: string): void {
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(source, destination);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (process.platform !== "win32" || attempt >= 3 || !["EPERM", "EBUSY", "EACCES"].includes(code)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * (attempt + 1));
    }
  }
}

export function writeJsonAtomic(file: string, value: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const temp = file + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(temp, JSON.stringify(value), { encoding: "utf8", flag: "wx", flush: true });
    renameWithRetry(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
}
