import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

function printHelp() {
  const command = process.execPath;
  const args = [fileURLToPath(import.meta.url)];
  const entry = { command, args };
  const agy = JSON.stringify({ mcpServers: { "remio-stage": entry } }, null, 2);
  const claude = JSON.stringify({ mcpServers: { "remio-stage": { type: "stdio", ...entry } } }, null, 2);
  process.stdout.write(`Usage: node scripts/remio-stage-mcp.ts [options]

  --url <url>            Stage URL to try before starting standalone Stage
                         (default: REMIO_STAGE_URL or http://127.0.0.1:3380)
  --standalone          Always start standalone Stage
  --port <port>         Standalone loopback port (default: 0 for an available port)
  --data-dir <path>     Reuse saved sessions across runs (default: a private temporary directory per server)
  --static-dir <path>   Standalone directory containing stage.html
  --help                Show this help

Codex CLI (~/.codex/config.toml)

[mcp_servers.remio-stage]
command = ${JSON.stringify(command)}
args = ${JSON.stringify(args)}

Antigravity (AGY) (.agents/mcp_config.json or ~/.gemini/config/mcp_config.json)

${agy}

Claude Code (.mcp.json)

${claude}
`);
}

async function main() {
  const { values } = parseArgs({
    options: {
      url: { type: "string" },
      standalone: { type: "boolean" },
      port: { type: "string" },
      "data-dir": { type: "string" },
      "static-dir": { type: "string" },
      help: { type: "boolean" },
    },
  });
  if (values.help) return printHelp();

  for (const name of ["url", "data-dir", "static-dir"] as const) {
    if (values[name] === "") throw new Error(`--${name} requires a value`);
  }
  const port = values.port === undefined ? undefined : Number(values.port);
  if (values.port !== undefined && (!/^\d+$/.test(values.port) || Number(values.port) > 65535)) {
    throw new Error("--port must be an integer from 0 to 65535");
  }

  const { runStageMcpServer } = await import("../apps/server/src/stage/mcp-server.ts");
  await runStageMcpServer({
    url: values.url,
    standalone: values.standalone,
    port,
    dataDir: values["data-dir"],
    staticDir: values["static-dir"],
  });
}

try {
  await main();
} catch (error) {
  process.stderr.write(`remio-stage-mcp: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
