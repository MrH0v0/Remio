import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { detectProjectPythonVenv } from "../src/python-venv.ts";
import { captureSiteSnapshot } from "../src/snapshot.ts";

const windows = process.platform === "win32";
const binName = windows ? "Scripts" : "bin";
const pythonName = windows ? "python.exe" : "python";

function tempProject(t: TestContext): string {
  const project = mkdtempSync(path.join(tmpdir(), "remio 中文项目 "));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  return project;
}

function createVenv(project: string) {
  const venvDir = path.join(project, ".venv");
  const binDir = path.join(venvDir, binName);
  const pythonPath = path.join(binDir, pythonName);
  mkdirSync(binDir, { recursive: true });
  writeFileSync(pythonPath, "", { mode: 0o755 });
  return { venvDir, binDir, pythonPath };
}

test("detects a virtual environment only in the given project", t => {
  const project = tempProject(t);
  const nestedProject = path.join(project, "nested");
  mkdirSync(nestedProject);
  assert.equal(detectProjectPythonVenv(project, {}), null);

  createVenv(project);
  assert.ok(detectProjectPythonVenv(project, {}));
  assert.equal(detectProjectPythonVenv(nestedProject, {}), null);
});

test("prepends the virtual environment and preserves the existing PATH key and suffix", t => {
  const project = tempProject(t);
  const { venvDir, binDir, pythonPath } = createVenv(project);
  const key = windows ? "Path" : "PATH";
  const suffix = [path.join(project, "first tools"), path.join(project, "second tools")].join(path.delimiter);
  const baseEnv = { [key]: suffix };
  const result = detectProjectPythonVenv(project, baseEnv);

  assert.ok(result);
  assert.equal(result.venvDir, venvDir);
  assert.equal(result.binDir, binDir);
  assert.equal(result.pythonPath, pythonPath);
  assert.equal(result.env.VIRTUAL_ENV, venvDir);
  assert.equal(result.env[key], binDir + path.delimiter + suffix);
  if (windows) assert.equal(Object.hasOwn(result.env, "PATH"), false);
  assert.deepEqual(baseEnv, { [key]: suffix });
  assert.equal(detectProjectPythonVenv(project, {})?.env.PATH, binDir);
});

test("does not prepend a duplicate of a quoted, equivalent PATH entry", t => {
  const project = tempProject(t);
  const { binDir } = createVenv(project);
  const alternate = (windows ? binDir.toUpperCase() : binDir) + path.sep + "." + path.sep;
  const suffix = path.join(project, "other tools");
  const existingPath = `"${alternate}"${path.delimiter}${suffix}`;
  const result = detectProjectPythonVenv(project, { PATH: existingPath });

  assert.ok(result);
  assert.equal(result.env.PATH, existingPath);
  assert.deepEqual(detectProjectPythonVenv(project, result.env), result);
});

test("falls back to python3 only when bin/python is absent", { skip: windows }, t => {
  const project = tempProject(t);
  const { binDir, pythonPath } = createVenv(project);
  const python3 = path.join(binDir, "python3");
  writeFileSync(python3, "", { mode: 0o755 });

  assert.equal(detectProjectPythonVenv(project, {})?.pythonPath, pythonPath);
  rmSync(pythonPath);
  assert.equal(detectProjectPythonVenv(project, {})?.pythonPath, python3);
  rmSync(python3);
  assert.equal(detectProjectPythonVenv(project, {}), null);
});

test("rejects links at .venv and its executable directory", t => {
  const project = tempProject(t);
  const externalProject = tempProject(t);
  const external = createVenv(externalProject);
  const venvDir = path.join(project, ".venv");
  const linkType = windows ? "junction" : "dir";
  symlinkSync(external.venvDir, venvDir, linkType);
  assert.equal(detectProjectPythonVenv(project, {}), null);

  rmSync(venvDir);
  mkdirSync(venvDir);
  symlinkSync(external.binDir, path.join(venvDir, binName), linkType);
  assert.equal(detectProjectPythonVenv(project, {}), null);
});

test("accepts a valid symlinked interpreter and ignores a broken symlink in a real bin directory", { skip: windows }, t => {
  const project = tempProject(t);
  const { pythonPath } = createVenv(project);
  const realInterpreter = path.join(project, "interpreter");
  writeFileSync(realInterpreter, "", { mode: 0o755 });
  rmSync(pythonPath);
  symlinkSync(realInterpreter, pythonPath);
  assert.equal(detectProjectPythonVenv(project, {})?.pythonPath, pythonPath);

  rmSync(realInterpreter);
  assert.equal(detectProjectPythonVenv(project, {}), null);
});

test("passes the virtual environment to the snapshot verification command", t => {
  const workdir = tempProject(t);
  const { venvDir, binDir } = createVenv(workdir);
  writeFileSync(path.join(workdir, "verify.mjs"), `
    import path from "node:path";
    console.log(JSON.stringify({
      venvDir: process.env.VIRTUAL_ENV,
      binDir: process.env.PATH.split(path.delimiter)[0],
    }));
  `);
  const verifyEnv = detectProjectPythonVenv(workdir)?.env;
  assert.ok(verifyEnv);
  const verifyCommand = windows
    ? `& '${process.execPath.replaceAll("'", "''")}' verify.mjs`
    : `'${process.execPath.replaceAll("'", "'\\''")}' verify.mjs`;
  const snapshot = captureSiteSnapshot({
    workdir, round: 1, workerAgent: "codex-sol", workerOutput: "",
    verifyCommand, verifyEnv, timeoutMs: 10_000,
  });

  assert.equal(snapshot.verifyExitCode, 0, snapshot.verifyOutputTail);
  assert.deepEqual(JSON.parse(snapshot.verifyOutputTail), { venvDir, binDir });
});
