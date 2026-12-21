import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { readUtf8 } from "./files.ts";
import type { PostMergeNotice } from "./types.ts";
import { git } from "./worktree.ts";
import type { MergeResult } from "./worktree.ts";

const webBuildFiles = new Set([
  "apps/web/index.html",
  "apps/web/stage.html",
  "apps/web/vite.config.ts",
  "apps/web/package.json",
  "apps/web/package-lock.json",
  "apps/web/tsconfig.json",
]);

async function buildWeb(root: string) {
  const options = { cwd: root, windowsHide: true, timeout: 180_000 };
  if (process.platform === "win32") {
    const cli = process.env.npm_execpath ?? path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
    await promisify(execFile)(process.execPath, [cli, "run", "build:web"], options);
  } else {
    await promisify(execFile)("npm", ["run", "build:web"], options);
  }
}

export async function inspectSelfMerge(root: string, merge: MergeResult, build = buildWeb): Promise<PostMergeNotice | undefined> {
  if (!merge.merged || !merge.previousHead || !merge.commitHash || merge.previousHead === merge.commitHash ||
      !existsSync(path.join(root, "apps", "web", "src"))) return;
  let files: string[];
  try {
    if (JSON.parse(readUtf8(path.join(root, "package.json"))).name !== "remio") return;
    files = git(root, "diff", "--name-only", "--no-renames", "-z", merge.previousHead, merge.commitHash, "--").split("\0");
  } catch { return; }
  const notice: PostMergeNotice = { message: "" };
  const messages: string[] = [];
  if (files.some(file => file.startsWith("apps/web/src/") || file.startsWith("apps/web/public/") || webBuildFiles.has(file))) {
    try {
      await build(root);
      notice.webRebuilt = true;
      messages.push("已重新构建 Remio 前端");
    } catch (error) {
      notice.webBuildError = error instanceof Error ? error.message : String(error);
      messages.push("合并已完成，前端构建失败：" + notice.webBuildError);
    }
  }
  if (files.some(file => file.startsWith("apps/server/src/"))) {
    notice.serverRestartRequired = true;
    messages.push("需重启 Remio 服务以应用后端变更");
  }
  if (messages.length) return { ...notice, message: messages.join("。") };
}
