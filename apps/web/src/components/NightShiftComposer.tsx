import { useEffect, useRef, useState } from "react";
import { Loader2, Moon, PanelLeft, Plus, ShieldCheck, SlidersHorizontal, Trash2 } from "lucide-react";
import type { CreateNightShiftInput, ModelPreference, ProjectRecord, ReviewAgentId } from "../types";
import { countSerialFallbackItems, parseTouchedAreasInput } from "../nightshift-areas";
import { MODEL_OPTIONS, REVIEW_AGENT_OPTIONS, nightShiftItemModelLabel } from "../shared";
import { KbdHint, ProjectPathField, Segmented } from "./ComposerView";

export interface NightShiftComposerProps {
  projects: ProjectRecord[];
  initialPath: string;
  onSubmit: (input: CreateNightShiftInput) => Promise<void>;
  onOpenSidebar: () => void;
}

type QueueMode = "auto" | "manual";

function parseLimit(raw: string, fallback: number, min: number, max: number, integer: boolean): number {
  const value = Number(raw.trim());
  if (!raw.trim() || !Number.isFinite(value) || value <= 0) return fallback;
  const clamped = Math.min(max, Math.max(min, value));
  return integer ? Math.round(clamped) : clamped;
}

interface DraftRow {
  key: number;
  title: string;
  prompt: string;
  touchedAreas: string;
  modelPreference: ModelPreference;
}

export function NightShiftComposer({ projects, initialPath, onSubmit, onOpenSidebar }: NightShiftComposerProps) {
  const [path, setPath] = useState(initialPath);
  const [title, setTitle] = useState("");
  const [goal, setGoal] = useState("");
  const [mode, setMode] = useState<QueueMode>("auto");
  const [rows, setRows] = useState<DraftRow[]>([{ key: 1, title: "", prompt: "", touchedAreas: "", modelPreference: "auto" }]);
  const [maxItems, setMaxItems] = useState("6");
  const [maxConcurrency, setMaxConcurrency] = useState(2);
  const [maxHours, setMaxHours] = useState("8");
  const [maxConsecutiveFailures, setMaxConsecutiveFailures] = useState("2");
  const [modelPreference, setModelPreference] = useState<ModelPreference>("auto");
  const [reviewAgent, setReviewAgent] = useState<ReviewAgentId>("gemini-neon");
  const [autoStart, setAutoStart] = useState(true);
  const [createDirIfMissing, setCreateDirIfMissing] = useState(true);
  const [initGitIfMissing, setInitGitIfMissing] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pathRef = useRef<HTMLInputElement>(null);
  const rowSeq = useRef(1);

  useEffect(() => {
    setPath(initialPath);
  }, [initialPath]);


  const updateRow = (key: number, patch: Partial<DraftRow>) => {
    setRows(previous => previous.map(row => (row.key === key ? { ...row, ...patch } : row)));
  };

  const addRow = () => {
    rowSeq.current += 1;
    setRows(previous => [...previous, { key: rowSeq.current, title: "", prompt: "", touchedAreas: "", modelPreference: "auto" }]);
  };

  const removeRow = (key: number) => {
    setRows(previous => (previous.length > 1 ? previous.filter(row => row.key !== key) : previous));
  };

  const submit = async () => {
    if (submitting) return;
    const projectPath = path.trim();
    const goalText = goal.trim();
    const items =
      mode === "manual"
        ? rows
            .filter(row => row.prompt.trim())
            .map(row => {
              const touchedAreas = parseTouchedAreasInput(row.touchedAreas);
              return {
                title: row.title.trim() || undefined,
                prompt: row.prompt.trim(),
                touchedAreas: touchedAreas.length > 0 ? touchedAreas : undefined,
                modelPreference: row.modelPreference === "auto" ? undefined : row.modelPreference,
              };
            })
        : [];
    if (!projectPath) {
      setError("请填写本地项目目录");
      pathRef.current?.focus();
      return;
    }
    if (mode === "auto" && !goalText) {
      setError("自动拆队列需要填写过夜总目标");
      return;
    }
    if (mode === "manual" && items.length === 0) {
      setError("请至少填写一条子任务的提示词");
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await onSubmit({
        projectPath,
        createDirIfMissing,
        initGitIfMissing,
        title: title.trim() || undefined,
        goal: goalText,
        items: items.length > 0 ? items : undefined,
        autoStart,
        modelPreference,
        reviewAgent,
        maxItems: parseLimit(maxItems, 6, 1, 15, true),
        maxConcurrency,
        maxHours: parseLimit(maxHours, 8, 0.05, 24, false),
        maxConsecutiveFailures: parseLimit(maxConsecutiveFailures, 2, 1, 5, true),
      });
      setTitle("");
      setGoal("");
      setRows([{ key: ++rowSeq.current, title: "", prompt: "", touchedAreas: "", modelPreference: "auto" }]);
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
        <span>新建过夜长跑</span>
      </div>

      <div className="composer-inner">
        <header className="composer-head">
          <span className="eyebrow ns-eyebrow">
            <Moon size={11} />
            NIGHT SHIFT 过夜长跑
          </span>
          <h1>睡前排好队列，醒来看早安战报</h1>
          <p>
            文件域独立的子任务可并行执行，验收后逐一合入过夜分支。早上审阅累计 Diff，一键合并或丢弃。
          </p>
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
            <div className="ns-field-head">
              <label className="field-label" htmlFor="ns-goal">
                过夜总目标{mode === "manual" ? "（可选）" : ""}
              </label>
              <Segmented
                ariaLabel="队列来源"
                value={mode}
                onChange={value => setMode(value as QueueMode)}
                options={[
                  { value: "auto", label: "Neon 自动拆队列", title: "只写总目标，由 Neon 拆成子任务清单" },
                  { value: "manual", label: "手动录入子任务清单", title: "逐条写好子任务，按顺序执行" },
                ]}
              />
            </div>
            <input
              id="ns-title"
              className="stage-title"
              value={title}
              onChange={event => setTitle(event.target.value)}
              placeholder="批次标题（可选），例如：今晚把设置页和导出功能都补齐"
              aria-label="批次标题（可选）"
              maxLength={120}
            />
            <textarea
              id="ns-goal"
              className="stage-prompt"
              value={goal}
              onChange={event => setGoal(event.target.value)}
              placeholder={
                mode === "auto"
                  ? "描述今晚要推进的整体目标、约束与验收标准，Neon 会拆成有序子任务。"
                  : "可选：整体背景说明，帮助每条子任务理解上下文。"
              }
              rows={mode === "auto" ? 6 : 3}
              autoFocus
            />
            <div className="stage-foot">
              <span className="field-hint">
                {mode === "auto" ? "Neon 会把总目标拆成有序子任务，执行前可审阅" : "填写互不重叠的文件域后可并行执行，留空将保守串行；失败可单独重试"}
              </span>
              <KbdHint label="发起" />
            </div>
          </div>

          {mode === "manual" && (
            <div className="composer-field">
              <span className="field-label">子任务清单（按顺序执行）</span>
              <ol className="ns-draft-list">
                {rows.map((row, index) => (
                  <li className="ns-draft" key={row.key}>
                    <span className="ns-index mono">{index + 1}</span>
                    <div className="ns-draft-body">
                      <div className="ns-draft-line">
                        <input
                          className="input"
                          value={row.title}
                          onChange={event => updateRow(row.key, { title: event.target.value })}
                          placeholder="标题（可选，默认取提示词首行）"
                          maxLength={80}
                          aria-label={"第 " + (index + 1) + " 条子任务标题"}
                        />
                        <select
                          className="select"
                          value={row.modelPreference}
                          onChange={event => updateRow(row.key, { modelPreference: event.target.value as ModelPreference })}
                          aria-label={"第 " + (index + 1) + " 条子任务模型"}
                        >
                          {MODEL_OPTIONS.map(option => (
                            <option key={option.value} value={option.value}>
                              {option.value === "auto" ? nightShiftItemModelLabel("auto", modelPreference) : option.label}
                            </option>
                          ))}
                        </select>
                        <button
                          type="button"
                          className="icon-btn"
                          onClick={() => removeRow(row.key)}
                          disabled={rows.length <= 1}
                          title="删除这条子任务"
                          aria-label={"删除第 " + (index + 1) + " 条子任务"}
                        >
                          <Trash2 size={13} />
                        </button>
                      </div>
                      <textarea
                        className="textarea compact"
                        value={row.prompt}
                        onChange={event => updateRow(row.key, { prompt: event.target.value })}
                        placeholder="这一步要交付什么，验收标准是什么"
                        rows={2}
                        aria-label={"第 " + (index + 1) + " 条子任务提示词"}
                      />
                      <textarea
                        className="textarea compact mono"
                        value={row.touchedAreas}
                        onChange={event => updateRow(row.key, { touchedAreas: event.target.value })}
                        placeholder="独占文件域（可选，逗号或换行分隔相对路径；留空则保守 1 路串行）"
                        rows={1}
                        aria-label={"第 " + (index + 1) + " 条子任务独占文件域"}
                      />
                    </div>
                  </li>
                ))}
              </ol>
              {(() => {
                const missingAreas = countSerialFallbackItems(
                  rows
                    .filter(row => row.prompt.trim())
                    .map(row => ({ touchedAreas: parseTouchedAreasInput(row.touchedAreas) })),
                  maxConcurrency,
                );
                return missingAreas > 0 ? (
                  <p className="field-hint">
                    已设 {maxConcurrency} 路并发，但有 {missingAreas} 条子任务未填文件域；留空的任务会自动退化为 1 路串行，补齐互不重叠的相对路径后即可并发。
                  </p>
                ) : null;
              })()}
              <button type="button" className="btn ghost small ns-add-btn" onClick={addRow}>
                <Plus size={12} />
                添加子任务
              </button>
            </div>
          )}

          <ProjectPathField
            id="ns-path"
            inputRef={pathRef}
            projects={projects}
            path={path}
            onPathChange={setPath}
            createDirIfMissing={createDirIfMissing}
            onCreateDirChange={setCreateDirIfMissing}
            initGitIfMissing={initGitIfMissing}
            onInitGitChange={setInitGitIfMissing}
          />

          <div className="composer-controls">
            <label className="control-group">
              <span className="control-label">并发上限（1-4 路）</span>
              <select className="select" value={maxConcurrency} onChange={event => setMaxConcurrency(Number(event.target.value))}>
                {[1, 2, 3, 4].map(limit => <option key={limit} value={limit}>{limit} 路</option>)}
              </select>
            </label>
            <div className="control-group">
              <span className="control-label">最多子任务</span>
              <input
                type="number"
                className="input ns-number"
                min={1}
                max={15}
                value={maxItems}
                onChange={event => setMaxItems(event.target.value)}
                aria-label="最多子任务数"
              />
            </div>
            <div className="control-group">
              <span className="control-label">时长上限（小时）</span>
              <input
                type="number"
                className="input ns-number"
                min={0.5}
                max={24}
                step={0.5}
                value={maxHours}
                onChange={event => setMaxHours(event.target.value)}
                aria-label="时长上限（小时）"
              />
            </div>
            <div className="control-group">
              <span className="control-label">连续失败熔断</span>
              <input
                type="number"
                className="input ns-number"
                min={1}
                max={5}
                value={maxConsecutiveFailures}
                onChange={event => setMaxConsecutiveFailures(event.target.value)}
                aria-label="连续失败熔断次数"
              />
            </div>
            <div className="control-group">
              <span className="control-label">
                <SlidersHorizontal size={11} />
                默认执行模型
              </span>
              <select
                className="select"
                value={modelPreference}
                onChange={event => setModelPreference(event.target.value as ModelPreference)}
                aria-label="默认执行模型"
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
                aria-label="过夜红队审查模型"
                title="默认 Neon 审校（收敛快）；需要高压深度对抗审查时可切至 Astra Max"
              >
                {REVIEW_AGENT_OPTIONS.map(option => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </div>
            <div className="control-group">
              <span className="control-label">执行策略</span>
              <Segmented
                ariaLabel="执行策略"
                value={autoStart ? "start" : "review"}
                onChange={value => setAutoStart(value === "start")}
                options={[
                  { value: "start", label: "拆完立刻过夜开跑", title: "队列就绪后直接开始执行" },
                  { value: "review", label: "先审队列再开跑", title: "队列就绪后等你确认再开始" },
                ]}
              />
            </div>
            <button type="submit" className="btn primary composer-submit" disabled={submitting}>
              {submitting ? <Loader2 size={14} className="spin" /> : <Moon size={14} />}
              {submitting ? "正在创建" : "发起过夜长跑"}
            </button>
          </div>

          <p className="ns-control-hint">
            默认执行模型仅用于未单独指定模型（或跟随默认）的子任务；队列拆解由 Neon 担任，督工默认由 Astra 担任，红队审查默认 Neon 并可按队列切换 Astra Max。
          </p>

          {error && (
            <div className="inline-error" role="alert">
              {error}
            </div>
          )}
        </form>

        <p className="composer-foot">
          Night Shift 需要 Git 仓库：所有子任务提交到独立集成分支，主分支在你合并之前保持不动。
        </p>
      </div>
    </div>
  );
}
