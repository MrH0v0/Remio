import { useCallback, useEffect, useRef, useState } from "react";
import {
  BadgeCheck,
  CircleAlert,
  GitMerge,
  Loader2,
  RefreshCw,
  ShieldCheck,
  TriangleAlert,
} from "lucide-react";
import type {
  DirtyMergeStrategy,
  MergePreflightResult,
  MergeResult,
  PostMergeNotice,
  ThreadRecord,
} from "../types";
import { api } from "../api";

export interface MergeWorkflowPanelProps {
  thread: ThreadRecord;
  onThreadUpdated: (thread: ThreadRecord) => void;
  onError: (message: string) => void;
  variant?: "main" | "inspector";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

type MergeAction = "direct" | DirtyMergeStrategy | "sync";

/**
 * Shared merge-preflight and merge controls. Used in the thread main view and in the inspector
 * so both surfaces show the same dirty-worktree guidance and post-merge notice.
 */
export function MergeWorkflowPanel({
  thread,
  onThreadUpdated,
  onError,
  variant = "main",
}: MergeWorkflowPanelProps) {
  const applicable =
    thread.workspaceMode === "worktree" &&
    (thread.status === "ready_to_merge" || (Boolean(thread.externallyMerged) && thread.status !== "merged"));
  const [preflight, setPreflight] = useState<MergePreflightResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [preflightError, setPreflightError] = useState<string | null>(null);
  const [busy, setBusy] = useState<MergeAction | null>(null);
  const [commitMessage, setCommitMessage] = useState("");
  const [mergeResult, setMergeResult] = useState<MergeResult | null>(null);
  const [notice, setNotice] = useState<PostMergeNotice | null>(null);
  const request = useRef(0);

  const load = useCallback(async () => {
    if (!applicable) return;
    const current = ++request.current;
    setLoading(true);
    setPreflightError(null);
    try {
      const result = await api.mergePreflight(thread.id);
      if (current !== request.current) return;
      setPreflight(result.preflight);
    } catch (error) {
      if (current !== request.current) return;
      setPreflightError(errorMessage(error));
    } finally {
      if (current === request.current) setLoading(false);
    }
  }, [thread.id, applicable]);

  useEffect(() => {
    setMergeResult(null);
    setNotice(null);
    setCommitMessage("");
    setPreflight(null);
    setPreflightError(null);
  }, [thread.id]);

  useEffect(() => {
    if (!applicable || thread.status !== "ready_to_merge") return;
    void load();
  }, [applicable, thread.status, thread.updatedAt, load]);

  if (!applicable && !notice && !mergeResult?.merged) return null;

  const externallyMerged = Boolean(thread.externallyMerged) || Boolean(preflight?.externallyMerged);
  const dirty = preflight?.isDirty ?? false;
  const dirtyFiles = preflight?.dirtyTrackedFiles ?? [];
  const overlapping = preflight?.overlappingFiles ?? [];
  const canDirect = !dirty && (preflight?.canMergeDirectly ?? thread.status === "ready_to_merge");

  const merge = async (action: MergeAction) => {
    if (busy) return;
    setBusy(action);
    setMergeResult(null);
    setNotice(null);
    try {
      const response = await api.merge(thread.id, {
        commitMessage: commitMessage.trim() || undefined,
        dirtyStrategy: action === "stash_pop" || action === "precommit" ? action : undefined,
      });
      setMergeResult(response.merge);
      setNotice(response.postMergeNotice ?? null);
      onThreadUpdated(response.thread);
      if (response.merge.merged) void load();
    } catch (error) {
      onError(errorMessage(error));
    } finally {
      setBusy(null);
    }
  };

  const sync = async () => {
    if (busy) return;
    setBusy("sync");
    try {
      const result = await api.syncMerge(thread.id, { cleanupWorktree: true });
      onThreadUpdated(result.thread);
    } catch (error) {
      onError(errorMessage(error));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className={"merge-workflow merge-workflow-" + variant}>
      <div className="merge-workflow-head">
        <span className="merge-workflow-title">
          <GitMerge size={13} />
          合并检查
        </span>
        {preflight && (
          <span
            className="badge mono"
            title={preflight.baseBranch + " <- " + preflight.branchName}
          >
            <span className="ellipsis">
              {preflight.baseBranch} {"<-"} {preflight.branchName}
            </span>
          </span>
        )}
        <span className="toolbar-spacer" />
        <button
          type="button"
          className="icon-btn"
          onClick={() => void load()}
          disabled={loading}
          title="重新检测主工作区与合入状态"
          aria-label="重新检测合并前置条件"
        >
          <RefreshCw size={13} className={loading ? "spin" : undefined} />
        </button>
      </div>

      {preflightError && (
        <div className="banner rose compact">
          <CircleAlert size={13} />
          <span>{preflightError}</span>
        </div>
      )}

      {externallyMerged && (
        <div className="banner amber merge-external">
          <TriangleAlert size={14} />
          <div className="banner-body">
            <span>
              已检测到外部合入：任务分支已经出现在主分支上，线程状态还没有同步。
              同步后会归档线程并清理残留的 Worktree。
            </span>
            <div className="banner-actions">
              <button type="button" className="btn primary small" onClick={() => void sync()} disabled={busy !== null}>
                {busy === "sync" ? <Loader2 size={12} className="spin" /> : <RefreshCw size={12} />}
                同步状态并清理残留 Worktree
              </button>
            </div>
          </div>
        </div>
      )}

      {!externallyMerged && loading && !preflight && (
        <div className="merge-loading">
          <Loader2 size={13} className="spin" />
          <span>正在检测主工作区与任务分支</span>
        </div>
      )}

      {!externallyMerged && preflight && (
        <>
          {dirty ? (
            <div className="merge-dirty">
              <div className="merge-dirty-head">
                <TriangleAlert size={13} />
                <span>主工作区有 {dirtyFiles.length} 个未提交的已跟踪改动</span>
              </div>
              <ul className="merge-dirty-files mono scroll-y">
                {dirtyFiles.slice(0, 12).map(file => (
                  <li key={file} title={file}>
                    {file}
                  </li>
                ))}
                {dirtyFiles.length > 12 && <li className="muted-text">还有 {dirtyFiles.length - 12} 个文件</li>}
              </ul>
              {preflight.untrackedFiles.length > 0 && (
                <p className="muted-text merge-untracked">
                  另有 {preflight.untrackedFiles.length} 个未跟踪文件，不会被自动处理。
                </p>
              )}
              {overlapping.length > 0 ? (
                <div className="merge-overlap" data-tone="warning">
                  <CircleAlert size={12} />
                  <span>
                    与任务改动重叠 {overlapping.length} 个文件：
                    <code className="mono">{overlapping.join("、")}</code>
                    暂存或提交后合并可能改变最终结果，请先确认。
                  </span>
                </div>
              ) : (
                <div className="merge-overlap" data-tone="safe">
                  <ShieldCheck size={12} />
                  <span>与任务改动无重叠，暂存或提交后合并是安全的。</span>
                </div>
              )}
              <label className="field-label" htmlFor={"merge-message-" + variant}>
                合并提交信息（可选）
              </label>
              <input
                id={"merge-message-" + variant}
                className="input"
                value={commitMessage}
                onChange={event => setCommitMessage(event.target.value)}
                placeholder={thread.title}
              />
              {!preflight.canAutoStashMerge && !preflight.canPreCommitMerge && (
                <p className="muted-text merge-note">{preflight.message}</p>
              )}
              <div className="merge-actions">
                <button
                  type="button"
                  className="btn primary"
                  onClick={() => void merge("stash_pop")}
                  disabled={busy !== null || !preflight.canAutoStashMerge}
                  title={
                    preflight.canAutoStashMerge
                      ? "自动暂存主工作区改动，合并后用 stash pop 恢复现场"
                      : "当前主工作区分支不满足自动暂存条件"
                  }
                >
                  {busy === "stash_pop" ? <Loader2 size={13} className="spin" /> : <GitMerge size={13} />}
                  自动暂存 {"->"} 合并 {"->"} 恢复现场
                </button>
                <button
                  type="button"
                  className="btn ghost"
                  onClick={() => void merge("precommit")}
                  disabled={busy !== null || !preflight.canPreCommitMerge}
                  title={
                    preflight.canPreCommitMerge
                      ? "先把主工作区已跟踪改动提交，再执行任务分支合并"
                      : "当前主工作区不满足先提交再合并的条件"
                  }
                >
                  {busy === "precommit" ? <Loader2 size={13} className="spin" /> : null}
                  将主工作区改动先提交再合并
                </button>
              </div>
            </div>
          ) : (
            <div className="merge-clean">
              <div className="merge-clean-line">
                <BadgeCheck size={13} />
                <span>主工作区干净，可以直接合并。</span>
              </div>
              {!canDirect && preflight.message && <p className="muted-text merge-note">{preflight.message}</p>}
              <div className="merge-clean-row">
                <input
                  className="input"
                  value={commitMessage}
                  onChange={event => setCommitMessage(event.target.value)}
                  placeholder={"合并提交信息（可选，默认 " + thread.title + "）"}
                  aria-label="合并提交信息"
                />
                <button
                  type="button"
                  className="btn primary"
                  onClick={() => void merge("direct")}
                  disabled={busy !== null || !canDirect}
                >
                  {busy === "direct" ? <Loader2 size={13} className="spin" /> : <GitMerge size={13} />}
                  一键合并到主分支
                </button>
              </div>
            </div>
          )}
        </>
      )}

      {mergeResult && !mergeResult.merged && (
        <div className="banner rose merge-banner">
          <CircleAlert size={13} />
          <div>
            <strong>{mergeResult.message}</strong>
            {mergeResult.conflictFiles.length > 0 && (
              <ul className="conflict-list mono">
                {mergeResult.conflictFiles.map(file => (
                  <li key={file}>{file}</li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}

      {mergeResult?.merged && (
        <div className="banner emerald merge-banner">
          <BadgeCheck size={13} />
          <span>
            {mergeResult.message}
            {mergeResult.commitHash && <code className="mono"> {mergeResult.commitHash.slice(0, 8)}</code>}
          </span>
        </div>
      )}

      {notice && (
        <div className="banner emerald merge-notice">
          <ShieldCheck size={13} />
          <div className="banner-body">
            <span>{notice.message}</span>
            {notice.webBuildError && <span className="merge-notice-error">{notice.webBuildError}</span>}
            <div className="banner-actions">
              {notice.webRebuilt && (
                <button type="button" className="btn primary small" onClick={() => window.location.reload()}>
                  立即刷新页面
                </button>
              )}
              {notice.serverRestartRequired && (
                <span className="muted-text">后端已合入，重启服务后生效。</span>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
