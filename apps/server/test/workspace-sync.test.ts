import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import {
  createAutoloopValidator, defaultRulesPath, listRemioRules, pruneRemioRules, removeRemioRule, upsertRemioRule,
} from "../src/workspace-sync.ts";
import type { RemioRuleSpec } from "../src/workspace-sync.ts";

function fixture(t: TestContext) {
  const dir = mkdtempSync(path.join(tmpdir(), "remio 规则 "));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const rulesPath = path.join(dir, "rules.json");
  const initial = {
    timezone: "Asia/Singapore", askFirst: ["确认"],
    sources: { local: { name: "Local" }, project: { name: "Project" } },
    agents: { "codex-sol": { name: "Sol", worker: "worker", use: "codex" } },
    channels: { inbox: { name: "Inbox" } }, defaultChannels: ["inbox"], elsewhere: [],
    rules: [{
      name: "user:remio:daily", when: { source: "local", types: ["daily"] }, to: "codex-sol",
      cwd: dir, prompt: "Daily report", tags: ["用户"],
    }],
  };
  writeFileSync(rulesPath, JSON.stringify(initial, null, 4).replaceAll("\n", "\r\n"));
  const spec: RemioRuleSpec = {
    name: "remio:thread-1", eventType: "remio.thread.one.plan", agent: "codex-sol", cwd: dir, prompt: "制定计划",
  };
  const read = () => JSON.parse(readFileSync(rulesPath, "utf8"));
  return { dir, rulesPath, options: { rulesPath }, initial, spec, read };
}

test("upsert preserves user settings and writes exactly the supported rule fields", t => {
  const { initial, options, spec, read } = fixture(t);
  assert.equal(defaultRulesPath(), path.join(homedir(), ".agent-autoloop", "rules.json"));
  assert.deepEqual(listRemioRules(options), []);
  const full = {
    ...spec, cwd: "./中文 workspace", resume: false, group: "threads", parallel: 2, maxActive: 1,
    tags: ["tag"], tell: "needed" as const, ignored: "extra",
  };
  upsertRemioRule(full, { ...options, sourceName: "project" });
  const expected = {
    name: spec.name, when: { source: "project", types: [spec.eventType] }, to: spec.agent,
    cwd: path.resolve(full.cwd), prompt: spec.prompt, resume: false, group: "threads",
    parallel: 2, maxActive: 1, tags: ["tag"], tell: "needed",
  };
  assert.deepEqual(listRemioRules(options), [expected]);
  assert.deepEqual(read(), { ...initial, rules: [...initial.rules, expected] });
  upsertRemioRule({ ...spec, prompt: "继续" }, options);
  const updated = {
    name: spec.name, when: { source: "local", types: [spec.eventType] }, to: spec.agent, cwd: spec.cwd, prompt: "继续",
  };
  assert.deepEqual(read(), { ...initial, rules: [...initial.rules, updated] });
});

test("user-owned rule names and unregistered agents are rejected without writes", t => {
  const { dir, initial, options, spec, rulesPath } = fixture(t);
  const original = readFileSync(rulesPath);
  const name = initial.rules[0].name;
  assert.throws(() => upsertRemioRule({ ...spec, name }, options), /remio:/);
  assert.throws(() => removeRemioRule(name, options), /remio:/);
  assert.throws(() => upsertRemioRule({ ...spec, agent: "claude-opus" }, options), /Unknown.*claude-opus/);
  assert.deepEqual(readFileSync(rulesPath), original);
  assert.deepEqual(readdirSync(dir), ["rules.json"]);
});

test("each mutation validates a unique same-directory candidate and rolls back on failure", t => {
  const { dir, rulesPath, options, initial, spec, read } = fixture(t);
  const original = readFileSync(rulesPath);
  const candidates = new Set<string>();
  const failure = new Error("validation failed");
  function rejecting(expectedNames: string[], before: Buffer) {
    return {
      ...options,
      validateCommand(file: string) {
        assert.equal(path.dirname(file), dir);
        assert.match(path.basename(file), /^rules\.json\.[\da-f-]{36}\.tmp$/i);
        assert.ok(!candidates.has(file));
        candidates.add(file);
        const candidate = JSON.parse(readFileSync(file, "utf8"));
        assert.deepEqual(candidate.rules.map((rule: { name: string }) => rule.name), expectedNames);
        assert.deepEqual(readFileSync(rulesPath), before);
        throw failure;
      },
    };
  }
  const names = initial.rules.map(rule => rule.name);
  assert.throws(() => upsertRemioRule(spec, rejecting([...names, spec.name], original)), err => err === failure);
  assert.deepEqual(readFileSync(rulesPath), original);
  upsertRemioRule(spec, options);
  const withRule = readFileSync(rulesPath);
  assert.throws(() => removeRemioRule(spec.name, rejecting(names, withRule)), err => err === failure);
  assert.throws(() => pruneRemioRules([], rejecting(names, withRule)), err => err === failure);
  assert.deepEqual(readFileSync(rulesPath), withRule);
  assert.equal(read().rules.length, 2);
  assert.deepEqual(readdirSync(dir), ["rules.json"]);
});

test("remove and prune keep user rules and active Remio threads", t => {
  const { initial, options, spec, read } = fixture(t);
  const names = ["remio:discard", "remio:active", "remio:stale", "remio:old"];
  for (const name of names) upsertRemioRule({ ...spec, name }, options);
  const active = listRemioRules(options)[1];
  assert.equal(removeRemioRule(names[0], options), true);
  assert.equal(removeRemioRule(names[0], options), false);
  assert.deepEqual(listRemioRules(options).map(rule => rule.name), names.slice(1));
  assert.deepEqual(pruneRemioRules(new Set([names[1]]), options), names.slice(2));
  assert.deepEqual(pruneRemioRules([names[1]], options), []);
  assert.deepEqual(read(), { ...initial, rules: [...initial.rules, active] });
});

test("validator passes a temporary candidate, reports UTF-8 stderr and bounds runtime", t => {
  const { dir, rulesPath, options, spec } = fixture(t);
  const cli = path.join(dir, "校验.mjs");
  writeFileSync(cli, `import { readFileSync } from "node:fs";
    const [command, file] = process.argv.slice(2);
    const workspace = JSON.parse(readFileSync(file, "utf8"));
    if (command !== "check" || workspace.rules.some(rule => !workspace.sources[rule.when.source])) {
      console.error("未知来源"); process.exit(1);
    }`);
  const validateCommand = createAutoloopValidator(cli);
  upsertRemioRule(spec, { ...options, validateCommand });
  validateCommand(rulesPath);
  const before = readFileSync(rulesPath);
  assert.throws(() => upsertRemioRule(spec, { ...options, sourceName: "missing", validateCommand }), /Command failed.*未知来源/);
  writeFileSync(cli, "setInterval(() => {}, 1000)");
  assert.throws(() => upsertRemioRule(spec, { ...options, validateCommand: createAutoloopValidator(cli, 100) }), /Command failed.*超时/);
  assert.deepEqual(readFileSync(rulesPath), before);
  assert.deepEqual(readdirSync(dir).sort(), ["rules.json", "校验.mjs"]);
});

const installedCli = path.join(homedir(), ".agent-autoloop", "app", "bin", "agent-autoloop.ts");
test("installed autoloop CLI validates the temporary workspace before replacement", {
  skip: !existsSync(installedCli) && "local autoloop CLI is not installed",
}, t => verifyWorkspace(t, installedCli));

test("bundled autoloop CLI validates the temporary workspace before replacement", t => verifyWorkspace(t));

function verifyWorkspace(t: TestContext, cli?: string) {
  const { dir, rulesPath, options, spec } = fixture(t);
  const previous = process.env.AGENT_AUTOLOOP_HOME;
  process.env.AGENT_AUTOLOOP_HOME = dir;
  t.after(() => {
    if (previous === undefined) delete process.env.AGENT_AUTOLOOP_HOME;
    else process.env.AGENT_AUTOLOOP_HOME = previous;
  });
  assert.equal(defaultRulesPath(), rulesPath);
  const validateCommand = createAutoloopValidator(cli);
  upsertRemioRule(spec, { ...options, validateCommand });
  validateCommand(rulesPath);
  const before = readFileSync(rulesPath);
  assert.throws(() => upsertRemioRule(spec, { ...options, sourceName: "missing", validateCommand }), /Command failed/);
  assert.deepEqual(readFileSync(rulesPath), before);
  assert.deepEqual(readdirSync(dir), ["rules.json"]);
}
