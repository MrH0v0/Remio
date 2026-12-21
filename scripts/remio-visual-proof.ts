import { execFile, execFileSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { runVisualProof } from "../apps/server/src/visual-proof.ts";

function startService(command: string) {
  // Quotes group paths and arguments; backslashes in Windows paths stay literal.
  const words: string[] = [];
  let rest = command.trim();
  while (rest) {
    const word = /^(?:[^\s"']|"[^"]*"|'[^']*')+/.exec(rest);
    if (!word) throw new Error("Unmatched quote in --boot");
    words.push(word[0].replace(/"([^"]*)"|'([^']*)'/g, (_, double, single) => double ?? single));
    rest = rest.slice(word[0].length).trimStart();
  }
  const [file, ...args] = words;
  if (!file) throw new Error("--boot requires an executable");
  if (process.platform === "win32" && /^npm(?:\.cmd)?$/i.test(file)) {
    const npm = process.env.npm_execpath ?? path.join(path.dirname(process.execPath), "node_modules/npm/bin/npm-cli.js");
    return execFile(process.execPath, [npm, ...args], { windowsHide: true });
  }
  return execFile(file, args, { windowsHide: true });
}

async function waitForService(child: ChildProcess, readyUrl: string) {
  const url = new URL(readyUrl);
  let launchError: Error | undefined;
  child.on("error", error => { launchError = error; });
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (launchError) throw launchError;
    if (child.exitCode !== null || child.signalCode !== null) throw new Error(`Boot process exited before readiness (${child.exitCode ?? child.signalCode})`);
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(1000) });
      await response.body?.cancel();
      if (response.ok) return;
    } catch { /* The service may still be starting. */ }
    await delay(100);
  }
  throw new Error(`Service did not become ready at ${url}`);
}

function posixTree(rootPid: number) {
  const rows = execFileSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8" }).trim().split("\n");
  const processes = rows.map(row => row.trim().split(/\s+/).map(Number));
  const tree = [rootPid];
  for (const parent of tree) {
    for (const [pid, ppid] of processes) if (ppid === parent) tree.push(pid);
  }
  return tree.reverse();
}

async function stopService(child: ChildProcess) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === "win32") {
    const args = ["/PID", String(child.pid), "/T"];
    try { execFileSync("taskkill", args, { windowsHide: true, stdio: "ignore" }); } catch { /* A headless service usually needs /F. */ }
    await delay(250);
    if (child.exitCode === null && child.signalCode === null) {
      try { execFileSync("taskkill", [...args, "/F"], { windowsHide: true, stdio: "pipe" }); }
      catch (error) {
        child.kill();
        throw new Error(`Service tree cleanup failed: ${(error as Error).message}`);
      }
    }
    return;
  }
  const pids = posixTree(child.pid);
  for (const signal of ["SIGTERM", "SIGKILL"] as const) {
    for (const pid of pids) {
      try { process.kill(pid, signal); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
    }
    if (signal === "SIGTERM") await delay(500);
  }
}

async function main() {
  const { values } = parseArgs({ options: {
    url: { type: "string" }, boot: { type: "string" }, "ready-url": { type: "string" }, out: { type: "string" },
    viewport: { type: "string", default: "1440x900" }, "wait-selector": { type: "string" },
    "wait-ms": { type: "string" }, "allow-middle-dot": { type: "boolean" },
  } });
  if (!values.url) throw new Error("--url is required");
  const size = /^(\d+)x(\d+)$/i.exec(values.viewport);
  if (!size || !Number(size[1]) || !Number(size[2])) throw new Error("--viewport requires WIDTHxHEIGHT");
  const width = Number(size[1]), height = Number(size[2]);
  const waitMs = values["wait-ms"] === undefined ? undefined : Number(values["wait-ms"]);
  if (waitMs !== undefined && (!Number.isSafeInteger(waitMs) || waitMs < 0 || waitMs > 2_147_483_647)) throw new Error("--wait-ms requires a non-negative timer duration");
  let child: ChildProcess | undefined;
  let failure: unknown;
  let screenshot: string;
  try {
    if (values.boot) {
      child = startService(values.boot);
      await waitForService(child, values["ready-url"] ?? values.url);
    }
    const report = await runVisualProof({ url: values.url, outDir: values.out, viewport: { width, height, mobile: width <= 768 },
      waitSelector: values["wait-selector"], waitMs, allowMiddleDot: values["allow-middle-dot"] });
    if (!report.passed) throw new Error(report.diagnostics.join("\n"));
    screenshot = report.screenshot;
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    if (child) {
      try { await stopService(child); } catch (cleanup) {
        if (!failure) throw cleanup;
        throw new Error(`${(failure as Error).message}\n${(cleanup as Error).message}`);
      }
    }
  }
  console.log(`Visual proof passed: ${screenshot}, visual-proof-report.json`);
}

main().catch(error => {
  console.error(String(error.message ?? error).replaceAll("\u00b7", "\\u00b7"));
  process.exitCode = 1;
});
