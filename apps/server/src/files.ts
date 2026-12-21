import fs from "node:fs";
import path from "node:path";

// Resolve an existing parent as well, since the data directory may be created on the first run.
export function physicalPath(file: string): string {
  const parent = path.dirname(file);
  if (parent === file || fs.existsSync(file)) return fs.realpathSync.native(file);
  return path.join(physicalPath(parent), path.basename(file));
}

export function within(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}

export function readUtf8(file: string): string {
  return fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
}

// Antivirus and indexers can briefly hold a Windows destination open.
export function renameWithRetry(source: string, destination: string): void {
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(source, destination);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (process.platform !== "win32" || attempt >= 3 || !["EPERM", "EBUSY", "EACCES"].includes(code ?? "")) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * (attempt + 1));
    }
  }
}
