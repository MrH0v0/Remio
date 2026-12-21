import { lstatSync, statSync } from "node:fs";
import path from "node:path";

export interface DetectedPythonVenv {
  venvDir: string;
  binDir: string;
  pythonPath: string;
  env: Record<string, string>;
}

export function detectProjectPythonVenv(projectPath: string, baseEnv: NodeJS.ProcessEnv = process.env): DetectedPythonVenv | null {
  const windows = process.platform === "win32";
  const venvDir = path.join(path.resolve(projectPath), ".venv");
  const binDir = path.join(venvDir, windows ? "Scripts" : "bin");
  if (!lstatSync(venvDir, { throwIfNoEntry: false })?.isDirectory() ||
      !lstatSync(binDir, { throwIfNoEntry: false })?.isDirectory()) return null;

  const names = windows ? ["python.exe"] : ["python", "python3"];
  const pythonPath = names.map(name => path.join(binDir, name))
    .find(file => (windows ? lstatSync : statSync)(file, { throwIfNoEntry: false })?.isFile());
  if (!pythonPath) return null;

  const keys = Object.keys(baseEnv);
  const pathKey = keys.find(key => key.toLowerCase() === "path") ?? "PATH";
  const venvKey = (windows && keys.find(key => key.toUpperCase() === "VIRTUAL_ENV")) || "VIRTUAL_ENV";
  const currentPath = baseEnv[pathKey] ?? "";
  const first = currentPath.split(path.delimiter, 1)[0].replace(/^"(.*)"$/, "$1");
  const alreadyFirst = path.isAbsolute(first) && path.relative(binDir, first) === "";
  const searchPath = alreadyFirst ? currentPath : [binDir, currentPath].filter(Boolean).join(path.delimiter);
  const env = { [venvKey]: venvDir, [pathKey]: searchPath };
  return { venvDir, binDir, pythonPath, env };
}
