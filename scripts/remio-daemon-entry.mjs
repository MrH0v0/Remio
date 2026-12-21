import { fork } from "node:child_process";
import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";

const root = path.resolve(import.meta.dirname, "..");
const logs = path.join(homedir(), ".remio", "logs");
mkdirSync(logs, { recursive: true });
const logFile = path.join(logs, "remio-server.log");
const maxBytes = 5 * 1024 * 1024;
let logBytes = statSync(logFile, { throwIfNoEntry: false })?.size ?? 0;

function log(stream, line) {
  const record = `${new Date().toISOString()} [${stream}] ${line}\n`;
  const bytes = Buffer.byteLength(record);
  if (logBytes > 0 && logBytes + bytes > maxBytes) {
    renameSync(logFile, path.join(logs, "remio-server.1.log"));
    logBytes = 0;
  }
  appendFileSync(logFile, record);
  logBytes += bytes;
}

// The server CLI binds to 127.0.0.1 and accepts --port.
const server = fork(path.join(root, "apps/server/src/server.ts"), process.argv.slice(2), {
  cwd: root, windowsHide: true, silent: true,
});
server.stdin.end();
for (const stream of ["stdout", "stderr"]) {
  createInterface({ input: server[stream], crlfDelay: Infinity }).on("line", line => log(stream, line));
}
server.on("error", error => log("stderr", error.message));
server.on("close", code => { process.exitCode = code ?? 1; });
