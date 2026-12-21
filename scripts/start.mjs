import { fork } from "node:child_process";
import { constants, copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { autoloopHome } from "../apps/server/src/autoloop-client.ts";
import { startRemioServer } from "../apps/server/src/server.ts";

// A standalone installation owns its own data, plugins and service lifecycle.
const external = process.env.AGENT_AUTOLOOP_HOME || process.env.AGENT_AUTOLOOP_RULES ||
  existsSync(path.join(autoloopHome(), "config.json"));
if (!external) {
  const home = path.join(homedir(), ".remio", "autoloop");
  process.env.AGENT_AUTOLOOP_HOME = home;
  const { CONFIG_FILE, writeConfig } = await import("../vendor/agent-autoloop/host/config.ts");
  if (!existsSync(CONFIG_FILE)) {
    const port = Number(process.env.REMIO_HUB_PORT || 3350);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("REMIO_HUB_PORT 无效");
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const listen = "127.0.0.1:" + port;
    const worker = "remio";
    const agent = (use, model, effort) => ({ name: [model, effort].filter(Boolean).join(" "), worker, use, model, effort, access: "edit" });
    const agents = {
      "gemini-neon": agent("agy", "gemini-4-neon-xhigh"),
      "gemini-carbon": agent("agy", "gemini-4-carbon-high"),
      "codex-astra": agent("codex", "gpt-6.3-astra", "high"),
      "codex-astra-xhigh": agent("codex", "gpt-6.3-astra", "xhigh"),
      "codex-astra-max": agent("codex", "gpt-6.3-astra", "max"),
      "codex-sol": agent("codex", "gpt-6.2-sol", "medium"),
      "claude-opus": agent("claude", "claude-opus-5-5", "high"),
      "claude-fable": agent("claude", "claude-fable-5-2", "high"),
    };
    const rules = { sources: { local: { name: "本机" } }, agents, rules: [] };
    const rulesPath = path.join(home, "rules.json");
    if (!existsSync(rulesPath)) writeFileSync(rulesPath, JSON.stringify(rules, null, 2) + "\n", { flag: "wx" });
    // Opening the hub database validates the initial rules before issuing keys.
    const { addKey, db } = await import("../vendor/agent-autoloop/host/runtime.ts");
    writeConfig({
      url: "http://" + listen, hub: { listen },
      worker: { name: worker, key: addKey("worker", worker) },
      source: { name: "local", key: addKey("source", "local") },
      owner: addKey("owner", "owner"),
    });
    db.close();
  }
  const plugin = path.join(home, "plugins", "agy", "agent.ts");
  if (!existsSync(plugin)) {
    mkdirSync(path.dirname(plugin), { recursive: true });
    copyFileSync(new URL("../plugins/agy/agent.ts", import.meta.url), plugin, constants.COPYFILE_EXCL);
  }
  const hub = fork(path.resolve(import.meta.dirname, "../vendor/agent-autoloop/bin/agent-autoloop.ts"), ["up"], { windowsHide: true });
  process.on("exit", () => hub.kill());
  hub.on("exit", code => console.error("[Remio] 内置中台已退出，退出码", code));
}

const { values } = parseArgs({ options: { port: { type: "string" } }, strict: false });
const { url } = await startRemioServer({ port: Number(values.port ?? process.env.REMIO_PORT) || 3380 });
console.log(url);
