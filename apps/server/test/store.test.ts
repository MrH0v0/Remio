import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { RemioStore } from "../src/store.ts";

test("BOM state survives transient Windows locks and failed replacements stay atomic", t => {
  const dir = fs.mkdtempSync(path.join(tmpdir(), "remio 状态 "));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "state.json");
  fs.writeFileSync(file, "\uFEFF" + JSON.stringify({ projects: [], threads: [] }));
  const store = new RemioStore(file);
  const project = { id: "p", name: "项目", path: dir, isGitRepo: false, defaultBranch: null, createdAt: "", lastUsedAt: "" };
  const rename = fs.renameSync;
  let codes = process.platform === "win32" ? ["EPERM", "EBUSY", "EACCES"] : [];
  const calls = t.mock.method(fs, "renameSync", (from: string, to: string) => {
    const code = codes.shift();
    if (code) throw Object.assign(new Error(code), { code });
    rename(from, to);
  });
  store.upsertProject(project);
  assert.deepEqual(new RemioStore(file).listProjects(), [project]);
  if (process.platform === "win32") {
    assert.equal(calls.mock.callCount(), 4);
    codes = Array(5).fill("EBUSY");
    assert.throws(() => store.upsertProject({ ...project, name: "未保存" }), /EBUSY/);
    assert.equal(codes.length, 1);
  }
  codes = ["ENOENT", "EPERM"];
  assert.throws(() => store.upsertProject({ ...project, name: "未保存" }), /ENOENT/);
  assert.deepEqual(codes, ["EPERM"]);
  assert.deepEqual(store.listProjects(), [project]);
  assert.deepEqual(new RemioStore(file).listProjects(), [project]);
  assert.deepEqual(fs.readdirSync(dir), ["state.json"]);
});
