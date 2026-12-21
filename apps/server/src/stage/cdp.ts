import { execFile, execFileSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { accessSync, constants, statSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export function detectBrowserExecutable(overridePath?: string): string | undefined {
  const candidates = [overridePath, process.env.REMIO_BROWSER_PATH];
  if (process.platform === "win32") {
    const roots = [process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.LOCALAPPDATA].filter(Boolean) as string[];
    // Prefer Chrome over Edge on Windows: Edge --headless=new integrates with Windows 11
    // WindowTabManager and can leave stale ghost tabs in Alt+Tab if terminated abruptly.
    for (const root of roots) candidates.push(path.join(root, "Google/Chrome/Application/chrome.exe"));
    for (const root of roots) candidates.push(path.join(root, "Microsoft/Edge/Application/msedge.exe"));
  } else if (process.platform === "darwin") {
    for (const root of ["/Applications", path.join(homedir(), "Applications")]) {
      candidates.push(path.join(root, "Microsoft Edge.app/Contents/MacOS/Microsoft Edge"), path.join(root, "Google Chrome.app/Contents/MacOS/Google Chrome"));
    }
  } else {
    candidates.push("/usr/bin/microsoft-edge", "/usr/bin/microsoft-edge-stable", "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable",
      "/opt/google/chrome/chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/snap/bin/chromium");
  }
  return candidates.find(candidate => {
    if (!candidate) return false;
    try {
      accessSync(candidate, constants.X_OK);
      return statSync(candidate).isFile();
    } catch { return false; }
  });
}

export const cdpTimeoutMs = 30_000;
type Pending = { method: string; resolve: (value: unknown) => void; reject: (err: Error) => void; timer: NodeJS.Timeout };

export class CdpSession extends EventEmitter {
  private socket: WebSocket;
  private nextId = 0;
  private pending = new Map<number, Pending>();

  private constructor(socket: WebSocket) {
    super();
    this.socket = socket;
    socket.addEventListener("message", event => {
      const { id, result, error, method, params, sessionId } = JSON.parse(event.data);
      if (method) {
        this.emit(method, params, sessionId);
        return;
      }
      const request = this.pending.get(id);
      if (!request) return;
      clearTimeout(request.timer);
      this.pending.delete(id);
      if (error) request.reject(new Error(error.message));
      else request.resolve(result);
    });
    socket.addEventListener("close", () => this.clearPending());
    socket.addEventListener("error", () => this.clearPending());
  }

  static async connect(url: string) {
    const socket = new WebSocket(url);
    const session = new CdpSession(socket);
    const failed = new AbortController();
    const onError = () => failed.abort();
    socket.addEventListener("error", onError);
    try {
      await once(socket, "open", { signal: AbortSignal.any([failed.signal, AbortSignal.timeout(cdpTimeoutMs)]) });
    } catch (error) {
      session.close();
      throw new Error(`CDP connection failed: ${url}`, { cause: error });
    } finally { socket.removeEventListener("error", onError); }
    return session;
  }

  send<T = unknown>(method: string, params: object = {}, sessionId?: string): Promise<T> {
    return new Promise((resolve, reject) => {
      if (this.socket.readyState !== WebSocket.OPEN) throw new Error("CDP connection closed");
      const id = ++this.nextId;
      this.socket.send(JSON.stringify({ id, method, params, sessionId }));
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, cdpTimeoutMs);
      this.pending.set(id, { method, resolve: value => resolve(value as T), reject, timer });
    });
  }

  private clearPending() {
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      request.reject(new Error(`CDP connection closed during ${request.method}`));
    }
    this.pending.clear();
    this.removeAllListeners();
  }

  close() {
    this.clearPending();
    this.socket.close();
  }
}

export async function waitUntil(check: () => Promise<boolean> | boolean, description: string) {
  const deadline = Date.now() + cdpTimeoutMs;
  while (!(await check())) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${description}`);
    await delay(50);
  }
}

function hasExited(child: ChildProcess) {
  return child.exitCode !== null || child.signalCode !== null;
}

async function stopBrowser(child: ChildProcess | undefined) {
  if (!child?.pid || hasExited(child)) return;
  // Let Browser.close finish cleanly so Windows shell/window handles unregister before any forced kill.
  await once(child, "exit", { signal: AbortSignal.timeout(2_500) }).catch(() => {});
  if (hasExited(child)) return;

  const exited = once(child, "exit", { signal: AbortSignal.timeout(15_000) }).then(() => true, () => false);
  if (process.platform === "win32") {
    try {
      execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore", timeout: 10_000 });
    } catch {
      if (!hasExited(child)) child.kill();
    }
  } else child.kill("SIGTERM");
  if (!hasExited(child) && !(await exited)) throw new Error("Timed out waiting for browser to exit");
}

export async function withHeadlessBrowser<T>(
  browserPath: string | undefined,
  run: (port: number, browserWebSocketUrl: string) => Promise<T>,
): Promise<T> {
  const executable = detectBrowserExecutable(browserPath);
  if (!executable) throw new Error("Edge/Chrome not found. Set REMIO_BROWSER_PATH to its executable.");
  const profile = await mkdtemp(path.join(tmpdir(), "remio-visual-"));
  let child: ChildProcess | undefined;
  let browserFailure = "";
  try {
    const browser = execFile(executable, ["--headless=new", "--disable-gpu", "--window-size=1440,900",
      "--disable-features=msEdgeAltTab,EdgeAltTab", "--remote-debugging-address=127.0.0.1", "--remote-debugging-port=0",
      `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--disable-background-networking", "about:blank"], { windowsHide: true });
    child = browser;
    let launchError: Error | undefined;
    browser.on("error", error => { launchError = error; });
    browser.stderr?.on("data", (chunk: string) => {
      for (const line of chunk.split(/\r?\n/)) if (line.includes("FATAL:")) browserFailure = line.trim();
    });
    let port = 0;
    let browserWebSocketUrl = "";
    await waitUntil(async () => {
      if (launchError) throw launchError;
      if (hasExited(browser)) throw new Error(`Browser exited before CDP startup (${browser.exitCode ?? browser.signalCode})`);
      try {
        const [portLine, pathLine] = (await readFile(path.join(profile, "DevToolsActivePort"), "utf8")).split(/\r?\n/, 2);
        port = Number(portLine);
        const debuggerPath = pathLine?.trim();
        if (!Number.isInteger(port) || port < 1 || port > 65535 || !debuggerPath?.startsWith("/devtools/browser/")) return false;
        browserWebSocketUrl = `ws://127.0.0.1:${port}${debuggerPath}`;
        return true;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        // Chromium can briefly lock DevToolsActivePort while writing it on Windows.
        if (code === "ENOENT" || code === "EBUSY") return false;
        throw error;
      }
    }, "browser debugging port");
    return await run(port, browserWebSocketUrl);
  } catch (error) {
    if (browserFailure) throw new Error(`${(error as Error).message}\n${browserFailure}`, { cause: error });
    throw error;
  } finally {
    try {
      await stopBrowser(child);
    } finally {
      await rm(profile, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    }
  }
}
