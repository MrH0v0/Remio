import { useState } from "react";
import { PanelLeft, Trash2 } from "lucide-react";
import { api } from "../api";
import type { CouncilEntry, CouncilFeedback, CouncilRecord, PromoteCouncilInput } from "../types";

type Feedback = Omit<CouncilFeedback, "updatedAt">;
type Draft = Partial<Pick<Feedback, "decisionImpact" | "readingValue">>;

interface CouncilViewProps {
  record: CouncilRecord;
  projectName: string;
  onOpenSidebar: () => void;
  onDelete: () => void;
  onUpdated: (record: CouncilRecord) => void;
  onPromote: (kind: PromoteCouncilInput["kind"]) => Promise<void>;
  onThread: (id: string) => void;
  onNightShift: (id: string) => void;
}

function progress(record: CouncilRecord) {
  if (record.status === "failed") return "刺探失败";
  if (record.status === "completed") return "已完成";
  if (record.round2.length) return "正在生成收敛摘要";
  if (record.round1.length) return "第 2 轮互怼";
  if (record.evidenceSummary) return "第 1 轮盲写";
  return "正在采样项目证据";
}

function Round({ title, entries, running }: { title: string; entries: CouncilEntry[]; running: boolean }) {
  return <section>
    <h2>{title}</h2>
    <div className="council-columns">
      {(["scout", "skeptic"] as const).map(role => {
        const entry = entries.find(item => item.role === role);
        return <article className="council-card" key={role}>
          <h3>{role === "scout" ? "Gemini Neon" : "GPT Astra"}</h3>
          <small>{role === "scout" ? "机会 / 架构派" : "工程现实 / 挑刺派"}</small>
          <p className="council-text">{entry?.content || (running ? "等待本轮结果" : "本轮暂无结果")}</p>
          {entry?.error && <p role="alert">{entry.error}</p>}
          {entry?.falsifiableCheck && <aside className="council-check">
            <strong>可证伪观察</strong><p className="council-text">{entry.falsifiableCheck}</p>
          </aside>}
        </article>;
      })}
    </div>
  </section>;
}

function FeedbackBar({ record, onUpdated }: Pick<CouncilViewProps, "record" | "onUpdated">) {
  const key = "remio.councilFeedback." + record.id;
  const [draft, setDraft] = useState<Draft>(() => {
    try { return JSON.parse(sessionStorage.getItem(key) || "{}") ?? {}; }
    catch { return {}; }
  });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const current = { ...record.feedback, ...draft };
  async function choose(change: Draft) {
    const next = { ...current, ...change };
    const selection = { decisionImpact: next.decisionImpact, readingValue: next.readingValue };
    setDraft(selection);
    try { sessionStorage.setItem(key, JSON.stringify(selection)); } catch { /* retain the in-memory draft */ }
    setError("");
    if (!next.decisionImpact || !next.readingValue) return;
    setSaving(true);
    try {
      const result = await api.submitCouncilFeedback(record.id, {
        decisionImpact: next.decisionImpact, readingValue: next.readingValue, note: record.feedback?.note,
      });
      onUpdated(result.council);
      setDraft({});
      try { sessionStorage.removeItem(key); } catch { /* storage may be unavailable */ }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally { setSaving(false); }
  }
  const saved = record.feedback && current.decisionImpact === record.feedback.decisionImpact && current.readingValue === record.feedback.readingValue;
  return <section className="council-card">
    <h2>2 秒 ROI 自评</h2>
    <fieldset disabled={saving} className="council-rating">
      <legend>是否改写决定</legend>
      {(["changed", "unchanged"] as const).map(value => <button className="btn small" key={value}
        aria-pressed={current.decisionImpact === value} onClick={() => void choose({ decisionImpact: value })}>
        {value === "changed" ? "改写了我的决定" : "没改变决定"}
      </button>)}
    </fieldset>
    <fieldset disabled={saving} className="council-rating">
      <legend>阅读性价比</legend>
      {(["worthwhile", "too_verbose"] as const).map(value => <button className="btn small" key={value}
        aria-pressed={current.readingValue === value} onClick={() => void choose({ readingValue: value })}>
        {value === "worthwhile" ? "值回阅读时间" : "太啰嗦"}
      </button>)}
    </fieldset>
    <small role="status">{saving ? "正在保存" : error ? "" : saved ? "已保存" : "选齐两项后自动保存"}</small>
    {error && <p role="alert">{error} <button className="btn small" onClick={() => void choose({})}>重新保存</button></p>}
  </section>;
}

export function CouncilView({ record, projectName, onOpenSidebar, onDelete, onPromote, onThread, onNightShift, onUpdated }: CouncilViewProps) {
  const [promoting, setPromoting] = useState(false);
  const [error, setError] = useState("");
  async function promote(kind: PromoteCouncilInput["kind"]) {
    setPromoting(true);
    setError("");
    try { await onPromote(kind); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setPromoting(false); }
  }
  const ready = record.status === "completed";
  return <div className="council-view scroll-y">
    <div className="mobile-bar"><button className="icon-btn" onClick={onOpenSidebar} aria-label="打开侧栏"><PanelLeft size={16} /></button>盲写刺探</div>
    <div className="council-sheet">
      <header>
        <div className="council-meta"><span>{projectName}</span><span role="status">{progress(record)}</span>
          <button className="icon-btn" onClick={onDelete} aria-label="删除刺探" title="删除刺探"><Trash2 size={15} /></button>
        </div>
        <h1>{record.title}</h1><p className="council-text">{record.question}</p>
        {record.error && <p role="alert" className="inline-error">{record.error}</p>}
      </header>
      <details className="council-card"><summary>0-Token 事实底稿</summary>
        <p className="council-text">{record.evidenceSummary || "暂无证据底稿"}</p>
      </details>
      <Round title="第 1 轮 背靠背盲写" entries={record.round1} running={record.status === "running"} />
      <Round title="第 2 轮 交叉互怼" entries={record.round2} running={record.status === "running"} />
      <section className="council-card">
        <h2>收敛摘要</h2><p className="council-text">{record.synthesis || (record.status === "running" ? "两轮结束后生成" : "暂无摘要")}</p>
        <div className="council-actions">
          {record.promotedThreadId ? <button className="btn" onClick={() => onThread(record.promotedThreadId!)}>查看已转单任务</button> :
            <button className="btn primary" disabled={!ready || promoting} onClick={() => void promote("thread")}>一键转为单任务（待批计划）</button>}
          {record.promotedNightShiftId ? <button className="btn" onClick={() => onNightShift(record.promotedNightShiftId!)}>查看已转过夜队列</button> :
            <button className="btn" disabled={!ready || promoting} onClick={() => void promote("night_shift")}>一键转为过夜队列（待审启动）</button>}
        </div>
        {error && <p role="alert">{error}</p>}
      </section>
      <FeedbackBar record={record} onUpdated={onUpdated} />
    </div>
  </div>;
}
