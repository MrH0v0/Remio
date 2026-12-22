import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { ArrowRight, ChevronDown, FolderGit2, FolderOpen, Loader2, PanelLeft, ShieldCheck, SlidersHorizontal, Terminal } from "lucide-react";
import type { CreateCouncilInput, CreateThreadInput, ExecutionMode, ModelPreference, ProjectRecord, ReviewAgentId, WorkspaceMode } from "../types";
import { parseReferenceDirs } from "../thread-decisions.ts";
import { MOD_KEY, MODEL_OPTIONS, REVIEW_AGENT_OPTIONS } from "../shared";

export interface ComposerViewProps {
  councilMode: boolean;
  onModeChange: (council: boolean) => void;
  onCouncil: (input: CreateCouncilInput) => Promise<void>;
  projects: ProjectRecord[];
  initialPath: string;
  onSubmit: (input: CreateThreadInput) => Promise<void>;
  onOpenSidebar: () => void;
}

export function Segmented({
  value,
  options,
  onChange,
  ariaLabel,
}: {
  value: string;
  options: { value: string; label: string; title?: string }[];
  onChange: (value: string) => void;
  ariaLabel: string;
}) {
  return (
    <div className="segmented" role="group" aria-label={ariaLabel}>
      {options.map(option => (
        <button
          key={option.value}
          type="button"
          data-active={option.value === value || undefined}
          aria-pressed={option.value === value}
          title={option.title}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

export function KbdHint({ label }: { label: string }) {
  return (
    <span className="kbd-hint">
      <kbd>{MOD_KEY}</kbd>
      <kbd>Enter</kbd>
      <span>{label}</span>
    </span>
  );
}

/** Project directory picker shared by the single-task and Night Shift composers. */
export function ProjectPathField({
  id,
  inputRef,
  projects,
  path,
  onPathChange,
  createDirIfMissing,
  onCreateDirChange,
  initGitIfMissing,
  onInitGitChange,
  readOnlyProject = false,
}: {
  readOnlyProject?: boolean;
  id: string;
  inputRef: RefObject<HTMLInputElement | null>;
  projects: ProjectRecord[];
  path: string;
  onPathChange: (path: string) => void;
  createDirIfMissing: boolean;
  onCreateDirChange: (value: boolean) => void;
  initGitIfMissing: boolean;
  onInitGitChange: (value: boolean) => void;
}) {
  const recentProjects = useMemo(
    () =>
      [...projects]
        .sort((a, b) => new Date(b.lastUsedAt).getTime() - new Date(a.lastUsedAt).getTime())
        .slice(0, 6),
    [projects],
  );

  return (
    <div className="composer-field">
      <label className="field-label" htmlFor={id}>
        本地项目目录
      </label>
      <div className="input-shell">
        <FolderOpen size={15} className="input-icon" />
        <input
          id={id}
          ref={inputRef}
          className="input mono"
          value={path}
          onChange={event => onPathChange(event.target.value)}
          placeholder="C:\Projects\MyApp"
          spellCheck={false}
          autoComplete="off"
        />
      </div>
      {recentProjects.length > 0 && (
        <div className="chip-row" role="group" aria-label="最近项目">
          <span className="chip-row-label">最近</span>
          {recentProjects.map(project => (
            <button
              key={project.id}
              type="button"
              className="path-chip-select"
              data-active={project.path === path.trim() || undefined}
              aria-pressed={project.path === path.trim()}
              title={project.path}
              onClick={() => onPathChange(project.path)}
            >
              <FolderGit2 size={12} />
              <span className="ellipsis">{project.name}</span>
            </button>
          ))}
        </div>
      )}
      {!readOnlyProject && <div className="check-row">
        <label className="check">
          <input type="checkbox" checked={createDirIfMissing} onChange={event => onCreateDirChange(event.target.checked)} />
          <span>目录不存在时自动新建</span>
        </label>
        <label className="check">
          <input type="checkbox" checked={initGitIfMissing} onChange={event => onInitGitChange(event.target.checked)} />
          <span>非 Git 目录自动初始化 Git</span>
        </label>
      </div>}
    </div>
  );
}

export function ComposerView({ projects, initialPath, onSubmit, onOpenSidebar, councilMode, onModeChange, onCouncil }: ComposerViewProps) {
  const [path, setPath] = useState(initialPath);
  const [title, setTitle] = useState("");
  const [prompt, setPrompt] = useState("");
  const [referenceDirsText, setReferenceDirsText] = useState("");
  const [workspaceMode, setWorkspaceMode] = useState<WorkspaceMode>("worktree");
  const [executionMode, setExecutionMode] = useState<ExecutionMode>("approve-plan");
  const [modelPreference, setModelPreference] = useState<ModelPreference>("auto");
  const [reviewAgent, setReviewAgent] = useState<ReviewAgentId>("gemini-neon");
  const [createDirIfMissing, setCreateDirIfMissing] = useState(true);
  const [initGitIfMissing, setInitGitIfMissing] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pathRef = useRef<HTMLInputElement>(null);
  const promptRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    setPath(initialPath);
    if (initialPath) promptRef.current?.focus();
  }, [initialPath]);

  const submit = async () => {
    if (submitting) return;
    const projectPath = path.trim();
    const promptText = prompt.trim();
    if (!promptText) {
      setError(councilMode ? "请填写刺探问题" : "请用一句话描述你要交付的结果");
      promptRef.current?.focus();
      return;
    }
    if (!projectPath) {
      setError("请填写本地项目目录");
      pathRef.current?.focus();
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      if (councilMode) {
        await onCouncil({ projectPath, question: promptText, title: title.trim() || undefined });
      } else {
        const referenceDirs = workspaceMode === "worktree" ? parseReferenceDirs(referenceDirsText) : [];
        await onSubmit({
          projectPath,
          createDirIfMissing,
          initGitIfMissing,
          title: title.trim() || undefined,
          prompt: promptText,
          workspaceMode,
          executionMode,
          modelPreference,
          reviewAgent,
          ...(referenceDirs.length > 0 && { referenceDirs }),
        });
      }
      setTitle("");
      setPrompt("");
      setReferenceDirsText("");
    } catch (submitError) {
      setError(submitError instanceof Error ? submitError.message : String(submitError));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="composer scroll-y">
      <div className="mobile-bar">
        <button type="button" className="icon-btn" onClick={onOpenSidebar} aria-label="打开侧栏">
          <PanelLeft size={16} />
        </button>
        <span>{councilMode ? "新建盲写刺探" : "新建任务"}</span>
      </div>

      <div className="composer-inner">
        <header className="composer-head">
          <div className="council-mode"><Segmented ariaLabel="发起方式" value={councilMode ? "council" : "thread"}
            options={[{ value: "thread", label: "直接立项" }, { value: "council", label: "先盲写刺探" }]}
            onChange={value => { if (!submitting) { onModeChange(value === "council"); setError(null); } }} /></div>
          <span className="eyebrow">本地多模型协作</span>
          <h1>{councilMode ? "盲写刺探" : "一句话交给小队，跑完整个交付"}</h1>
          <p>{councilMode ? "全程只读不碰代码 / Gemini Neon 与 GPT Astra 背靠背盲写加 1 轮互怼 / 包月额度"
            : "Neon 拆解计划，Worker 落地代码，pstack 验收证据，红队做最后审查。每一步你都可以介入。"}</p>
        </header>

        <form
          className="composer-surface"
          onSubmit={event => {
            event.preventDefault();
            void submit();
          }}
          onKeyDown={event => {
            if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
              event.preventDefault();
              void submit();
            }
          }}
        >
          <div className="composer-stage">
            <input
              id="composer-title"
              className="stage-title"
              value={title}
              onChange={event => setTitle(event.target.value)}
              placeholder={councilMode ? "刺探标题（可选）" : "任务标题（可选）"}
              aria-label={councilMode ? "刺探标题（可选）" : "任务标题（可选）"}
              maxLength={120}
            />
            <textarea
              id="composer-prompt"
              ref={promptRef}
              className="stage-prompt"
              value={prompt}
              onChange={event => setPrompt(event.target.value)}
              placeholder={councilMode ? "你想让两位模型独立判断哪个项目问题？" : "描述目标、约束和验收标准，例如：给设置页补上深浅色切换，npm test 必须通过。"}
              aria-label={councilMode ? "刺探问题" : "需求描述"}
              rows={7}
              autoFocus
            />
            <div className="stage-foot">
              <span className="field-hint">
                <Terminal size={12} />
                <span>{councilMode ? "写下待决定的问题和你关心的取舍" : "写清验收命令或期望结果，pstack 会据此核对证据"}</span>
              </span>
              <KbdHint label="发起" />
            </div>
          </div>

          <ProjectPathField
            id="composer-path"
            readOnlyProject={councilMode}
            inputRef={pathRef}
            projects={projects}
            path={path}
            onPathChange={setPath}
            createDirIfMissing={createDirIfMissing}
            onCreateDirChange={setCreateDirIfMissing}
            initGitIfMissing={initGitIfMissing}
            onInitGitChange={setInitGitIfMissing}
          />

          {!councilMode && workspaceMode === "worktree" && (
            <div className="composer-field">
              <details className="non-goals" style={{ marginTop: 0, paddingTop: 0, borderTop: 0 }}>
                <summary>
                  <span>只读参考目录（可选，用于 Worktree 查阅仓外设计交接包或只读资料）</span>
                  <ChevronDown size={12} />
                </summary>
                <textarea
                  id="composer-reference-dirs"
                  disabled={submitting}
                  className="textarea compact mono"
                  value={referenceDirsText}
                  onChange={event => setReferenceDirsText(event.target.value)}
                  placeholder={"每行一个本机绝对目录路径，例如：\nC:\\Projects\\DesignHandoff"}
                  aria-label="只读参考目录"
                  rows={2}
                  spellCheck={false}
                />
              </details>
            </div>
          )}

          <div className="composer-controls">
            {!councilMode && <>
            <div className="control-group">
              <span className="control-label">工作区</span>
              <Segmented
                ariaLabel="工作区模式"
                value={workspaceMode}
                onChange={value => setWorkspaceMode(value as WorkspaceMode)}
                options={[
                  { value: "worktree", label: "Worktree 隔离", title: "在独立 worktree 中改动，合并前不碰主分支" },
                  { value: "local", label: "本地直改", title: "直接在当前目录改动" },
                ]}
              />
            </div>
            <div className="control-group">
              <span className="control-label">执行策略</span>
              <Segmented
                ariaLabel="执行策略"
                value={executionMode}
                onChange={value => setExecutionMode(value as ExecutionMode)}
                options={[
                  { value: "approve-plan", label: "先审计划", title: "Neon 出计划后等你批准" },
                  { value: "auto", label: "全自动托管", title: "批准计划环节自动跳过" },
                ]}
              />
            </div>
            <div className="control-group">
              <span className="control-label">
                <SlidersHorizontal size={11} />
                模型
              </span>
              <select
                className="select"
                value={modelPreference}
                onChange={event => setModelPreference(event.target.value as ModelPreference)}
                aria-label="模型路由"
                title="选择 Worker 执行模型；规划由 Neon 担任，红队审查可在右侧单独切换"
              >
                {MODEL_OPTIONS.map(option => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </div>
            <div className="control-group">
              <span className="control-label">
                <ShieldCheck size={11} />
                红队审查
              </span>
              <select
                className="select"
                value={reviewAgent}
                onChange={event => setReviewAgent(event.target.value as ReviewAgentId)}
                aria-label="红队审查模型"
                title="默认 Neon 复用规划会话审校（收敛快）；需要高压深度排查时可切换 Astra Max"
              >
                {REVIEW_AGENT_OPTIONS.map(option => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </div>
            </>}
            <button type="submit" className="btn primary composer-submit" disabled={submitting}>
              {submitting ? <Loader2 size={14} className="spin" /> : <ArrowRight size={14} />}
              {submitting ? "正在发起" : councilMode ? "发起刺探" : "发起任务"}
            </button>
          </div>

          {error && (
            <div className="inline-error" role="alert">
              {error}
            </div>
          )}
        </form>

        {!councilMode && <p className="composer-foot">
          Worktree 模式下每个任务独占分支，验收通过后一键合并；本地直改会直接写进当前目录。
        </p>}
      </div>
    </div>
  );
}
