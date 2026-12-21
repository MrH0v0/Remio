import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  BarChart3,
  ChevronDown,
  CircleAlert,
  ExternalLink,
  Loader2,
  Maximize2,
  X,
} from "lucide-react";
import type {
  ProviderId,
  UsageAnalyticsResponse,
  UsageWindowReport,
} from "../types";
import { compactNumber } from "../shared";

type UsageWindowKey = "today" | "week" | "all";
type UsageViewMode = "compact" | "detailed";

export interface UsageDashboardProps {
  usage: UsageAnalyticsResponse | null;
  loading: boolean;
  onOpenThread?: (threadId: string) => void;
}

const WINDOW_LABELS: { key: UsageWindowKey; label: string }[] = [
  { key: "today", label: "今日" },
  { key: "week", label: "近 7 天" },
  { key: "all", label: "全部" },
];

const PROVIDER_ORDER: ProviderId[] = ["openai", "google", "anthropic", "other"];

const PROVIDER_SHORT: Record<ProviderId, string> = {
  openai: "OpenAI (GPT)",
  google: "Google (Gemini)",
  anthropic: "Anthropic (Claude)",
  other: "其他",
};

function readStoredMode(): UsageViewMode {
  try {
    const raw = window.localStorage.getItem("remio.usage.mode");
    if (raw === "compact" || raw === "detailed") return raw;
  } catch {
    /* ignore */
  }
  return "compact";
}

function usd(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return "$0.00";
  if (value < 0.01) return "<$0.01";
  if (value >= 100) return "$" + value.toFixed(1);
  return "$" + value.toFixed(2);
}

function pct(ratio: number): string {
  if (!Number.isFinite(ratio) || ratio <= 0) return "0%";
  const value = ratio * 100;
  return value >= 10 || value === Math.round(value) ? Math.round(value) + "%" : value.toFixed(1) + "%";
}

function ProviderShareBar({ report }: { report: UsageWindowReport }) {
  const total = report.summary.apiCostUsd;
  if (total <= 0 || report.byProvider.length === 0) {
    return <div className="usage-share-bar is-empty" aria-hidden="true" />;
  }
  return (
    <div className="usage-share-bar" role="img" aria-label="各厂商 API 等价支出占比">
      {report.byProvider.map(row => {
        const width = Math.max(row.costShare * 100, row.apiCostUsd > 0 ? 2 : 0);
        return (
          <span
            key={row.provider}
            className="usage-share-seg"
            data-provider={row.provider}
            style={{ width: width + "%" }}
            title={row.label + "：" + usd(row.apiCostUsd) + "（" + pct(row.costShare) + "）"}
          />
        );
      })}
    </div>
  );
}

function DailyTrendChart({ usage }: { usage: UsageAnalyticsResponse }) {
  const maxCost = usage.daily.reduce((max, point) => Math.max(max, point.apiCostUsd), 0);
  return (
    <div className="usage-block">
      <div className="usage-block-head">
        <span className="usage-block-title">近 7 天 API 等价支出趋势</span>
        <div className="usage-legend">
          {(["openai", "google", "anthropic"] as ProviderId[]).map(provider => (
            <span className="usage-legend-item" key={provider}>
              <span className="provider-dot" data-provider={provider} />
              {PROVIDER_SHORT[provider]}
            </span>
          ))}
        </div>
      </div>
      <div className="usage-chart">
        {usage.daily.map(point => {
          const heightPct = maxCost > 0 ? (point.apiCostUsd / maxCost) * 100 : 0;
          const tip =
            point.date +
            "：" +
            usd(point.apiCostUsd) +
            "（" +
            point.runs +
            " 次运行 / " +
            compactNumber(point.totalTokens) +
            " tokens）";
          return (
            <div className="usage-chart-col" key={point.date} title={tip}>
              <span className="usage-chart-val mono">{point.apiCostUsd > 0 ? usd(point.apiCostUsd) : ""}</span>
              <div className="usage-chart-track">
                {point.apiCostUsd > 0 && (
                  <div className="usage-chart-bar" style={{ height: Math.max(6, heightPct) + "%" }}>
                    {PROVIDER_ORDER.map(provider => {
                      const part = point.byProvider[provider] ?? 0;
                      if (part <= 0) return null;
                      const segPct = (part / point.apiCostUsd) * 100;
                      return (
                        <span
                          key={provider}
                          className="usage-chart-seg"
                          data-provider={provider}
                          style={{ height: segPct + "%" }}
                        />
                      );
                    })}
                  </div>
                )}
              </div>
              <span className="usage-chart-day mono">{point.label}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function UsageBoardContent({
  usage,
  windowKey,
  mode,
  expanded,
  onOpenThread,
}: {
  usage: UsageAnalyticsResponse;
  windowKey: UsageWindowKey;
  mode: UsageViewMode;
  expanded: boolean;
  onOpenThread?: (threadId: string) => void;
}) {
  const report = usage.windows[windowKey];
  const todaySummary = usage.windows.today.summary;
  const { summary } = report;

  return (
    <div className={"usage-content" + (expanded ? " is-expanded" : "")}>
      <div className={"usage-kpi-grid" + (mode === "detailed" ? " is-detailed" : "")}>
        <div className="usage-kpi is-primary">
          <span className="usage-kpi-label">API 等价总支出</span>
          <span className="usage-kpi-value mono">{usd(summary.apiCostUsd)}</span>
          <span className="usage-kpi-sub mono">
            {windowKey === "today"
              ? "订阅承载 " + usd(summary.subscriptionApiValueUsd)
              : mode === "compact" && !expanded
                ? "今日 " + usd(todaySummary.apiCostUsd)
                : "今日 " + usd(todaySummary.apiCostUsd) + " / 均价 " + usd(summary.avgCostPerRunUsd)}
          </span>
        </div>

        {mode === "detailed" && (
          <div className="usage-kpi">
            <span className="usage-kpi-label">订阅承载 / API 直付</span>
            <span className="usage-kpi-value mono">{usd(summary.subscriptionApiValueUsd)}</span>
            <span className="usage-kpi-sub mono">中转直付 {usd(summary.directApiCostUsd)}</span>
          </div>
        )}

        <div className="usage-kpi">
          <span className="usage-kpi-label">总算力消耗</span>
          <span className="usage-kpi-value mono">{compactNumber(summary.totalTokens)}</span>
          <span className="usage-kpi-sub mono">
            {summary.runs} 次运行 / 输出 {compactNumber(summary.outputTokens)}
          </span>
        </div>

        <div className="usage-kpi">
          <span className="usage-kpi-label">缓存命中率</span>
          <span className="usage-kpi-value mono">{pct(summary.cacheHitRate)}</span>
          <span className="usage-kpi-sub mono">
            缓存 {compactNumber(summary.cachedInputTokens)} / 新增 {compactNumber(summary.uncachedInputTokens)}
          </span>
        </div>
      </div>

      {summary.runs === 0 ? (
        <p className="muted-text usage-empty">该时间范围内暂无运行用量记录。</p>
      ) : (
        <>
          <div className="usage-block">
            <div className="usage-block-head">
              <span className="usage-block-title">厂商支出分布（O / G / A）</span>
              <span className="muted-text mono">统一按 API 标价折算</span>
            </div>
            <ProviderShareBar report={report} />
            <div className="usage-table-wrap">
              <table className="usage-table">
                <thead>
                  <tr>
                    <th>厂商</th>
                    {mode === "detailed" && <th>渠道口径</th>}
                    <th className="num">次数</th>
                    {mode === "detailed" && <th className="num">未缓存输入</th>}
                    {mode === "detailed" && <th className="num">缓存(命中)</th>}
                    {mode === "detailed" && <th className="num">输出</th>}
                    {mode === "compact" && <th className="num">总 Token</th>}
                    <th className="num">API 支出</th>
                    <th className="num">占比</th>
                  </tr>
                </thead>
                <tbody>
                  {report.byProvider.map(row => (
                    <tr key={row.provider}>
                      <td>
                        <div className="usage-name-cell">
                          <span className="provider-dot" data-provider={row.provider} />
                          <span className="usage-name-main">{row.label}</span>
                          {mode === "compact" && (
                            <span className="usage-channel-tag">{row.billingChannel}</span>
                          )}
                        </div>
                      </td>
                      {mode === "detailed" && (
                        <td>
                          <span className="usage-channel-tag">{row.billingChannel}</span>
                        </td>
                      )}
                      <td className="num mono">{row.runs}</td>
                      {mode === "detailed" && <td className="num mono">{compactNumber(row.uncachedInputTokens)}</td>}
                      {mode === "detailed" && (
                        <td className="num mono">
                          {compactNumber(row.cachedInputTokens)} ({pct(row.cacheHitRate)})
                        </td>
                      )}
                      {mode === "detailed" && <td className="num mono">{compactNumber(row.outputTokens)}</td>}
                      {mode === "compact" && <td className="num mono">{compactNumber(row.totalTokens)}</td>}
                      <td className="num mono usage-cost-cell">{usd(row.apiCostUsd)}</td>
                      <td className="num mono">{pct(row.costShare)}</td>
                    </tr>
                  ))}
                </tbody>
                <tfoot>
                  <tr>
                    <td>合计</td>
                    {mode === "detailed" && <td />}
                    <td className="num mono">{summary.runs}</td>
                    {mode === "detailed" && <td className="num mono">{compactNumber(summary.uncachedInputTokens)}</td>}
                    {mode === "detailed" && (
                      <td className="num mono">
                        {compactNumber(summary.cachedInputTokens)} ({pct(summary.cacheHitRate)})
                      </td>
                    )}
                    {mode === "detailed" && <td className="num mono">{compactNumber(summary.outputTokens)}</td>}
                    {mode === "compact" && <td className="num mono">{compactNumber(summary.totalTokens)}</td>}
                    <td className="num mono usage-cost-cell">{usd(summary.apiCostUsd)}</td>
                    <td className="num mono">100%</td>
                  </tr>
                </tfoot>
              </table>
            </div>
          </div>

          {mode === "detailed" && (
            <>
              <DailyTrendChart usage={usage} />

              <div className="usage-block">
                <div className="usage-block-head">
                  <span className="usage-block-title">按模型槽位明细</span>
                  <span className="muted-text mono">{report.byAgent.length} 个活跃槽位</span>
                </div>
                <div className="usage-table-wrap">
                  <table className="usage-table">
                    <thead>
                      <tr>
                        <th>模型槽位</th>
                        <th className="num">次数</th>
                        <th className="num">未缓存输入</th>
                        <th className="num">缓存读取</th>
                        <th className="num">输出</th>
                        <th className="num">均价</th>
                        <th className="num">API 支出</th>
                      </tr>
                    </thead>
                    <tbody>
                      {report.byAgent.map(row => (
                        <tr key={row.agentId}>
                          <td>
                            <div className="usage-model-cell">
                              <span className="usage-name-cell">
                                <span className="provider-dot" data-provider={row.provider} />
                                <span className="usage-name-main">{row.label}</span>
                              </span>
                              <span className="usage-model-sub mono">{row.model}</span>
                              <span className="usage-inline-bar" aria-hidden="true">
                                <span
                                  className="usage-inline-fill"
                                  data-provider={row.provider}
                                  style={{ width: Math.max(3, row.costShare * 100) + "%" }}
                                />
                              </span>
                            </div>
                          </td>
                          <td className="num mono">{row.runs}</td>
                          <td className="num mono">{compactNumber(row.uncachedInputTokens)}</td>
                          <td className="num mono">
                            {compactNumber(row.cachedInputTokens)} ({pct(row.cacheHitRate)})
                          </td>
                          <td className="num mono">{compactNumber(row.outputTokens)}</td>
                          <td className="num mono">{usd(row.avgCostPerRunUsd)}</td>
                          <td className="num mono usage-cost-cell">
                            {usd(row.apiCostUsd)}
                            <span className="usage-share-note"> {pct(row.costShare)}</span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>

              {report.topTasks.length > 0 && (
                <div className="usage-block">
                  <div className="usage-block-head">
                    <span className="usage-block-title">高消耗任务排行（Top {report.topTasks.length}）</span>
                    <span className="muted-text mono">按 API 等价支出排序</span>
                  </div>
                  <div className="usage-task-list">
                    {report.topTasks.map((task, idx) => (
                      <div className="usage-task-row" key={task.key}>
                        <span className="usage-task-rank mono">{idx + 1}</span>
                        <div className="usage-task-body">
                          <div className="usage-task-head">
                            {task.threadId && onOpenThread ? (
                              <button
                                type="button"
                                className="usage-task-link"
                                onClick={() => onOpenThread(task.threadId!)}
                                title={task.title}
                              >
                                <span className="ellipsis">{task.title}</span>
                                <ExternalLink size={10} />
                              </button>
                            ) : (
                              <span className="usage-task-title ellipsis" title={task.title}>
                                {task.title}
                              </span>
                            )}
                            <span className="usage-cost-cell mono">{usd(task.apiCostUsd)}</span>
                          </div>
                          <div className="usage-task-meta">
                            <span>{task.subtitle}</span>
                            <span className="mono">
                              {task.runs} 次 / {compactNumber(task.totalTokens)} tokens / {pct(task.costShare)}
                            </span>
                          </div>
                          <div className="usage-inline-bar">
                            <span
                              className="usage-inline-fill"
                              style={{ width: Math.max(4, task.costShare * 100) + "%" }}
                            />
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {usage.pricingCatalog.length > 0 && (
                <details className="usage-pricing-details">
                  <summary>
                    <span>查看统一 API 计价口径表（USD / 1M Tokens）</span>
                    <ChevronDown size={12} />
                  </summary>
                  <div className="usage-table-wrap">
                    <table className="usage-table compact">
                      <thead>
                        <tr>
                          <th>槽位 / 模型</th>
                          <th className="num">输入</th>
                          <th className="num">缓存读</th>
                          <th className="num">输出</th>
                        </tr>
                      </thead>
                      <tbody>
                        {usage.pricingCatalog.map(item => (
                          <tr key={item.agentId} title={item.pricingNote}>
                            <td>
                              <span className="usage-name-cell">
                                <span className="provider-dot" data-provider={item.provider} />
                                <span>{item.label}</span>
                              </span>
                            </td>
                            <td className="num mono">${item.inputPerM.toFixed(2)}</td>
                            <td className="num mono">${item.cachedPerM.toFixed(2)}</td>
                            <td className="num mono">${item.outputPerM.toFixed(2)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </details>
              )}
            </>
          )}
        </>
      )}

      <p className="usage-footnote">
        所有订阅额度消耗（ChatGPT Pro / Google AI Pro）均统一按官方 API 标价折算，不按 0 计；Claude 实报费用优先取自接口账单。
      </p>
    </div>
  );
}

export function UsageDashboard({ usage, loading, onOpenThread }: UsageDashboardProps) {
  const [mode, setMode] = useState<UsageViewMode>(readStoredMode);
  const [windowKey, setWindowKey] = useState<UsageWindowKey>("week");
  const [modalOpen, setModalOpen] = useState(false);
  const modalCloseRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    try {
      window.localStorage.setItem("remio.usage.mode", mode);
    } catch {
      /* ignore */
    }
  }, [mode]);

  useEffect(() => {
    if (!modalOpen) return;
    modalCloseRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setModalOpen(false);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [modalOpen]);

  const openModal = () => {
    setMode("detailed");
    setModalOpen(true);
  };

  return (
    <section className="proof-section usage-dashboard">
      <div className="usage-header">
        <div className="usage-header-title">
          <BarChart3 size={13} className="usage-title-icon" />
          <span className="proof-title">用量与花费</span>
          <span className="usage-pill">API 计价</span>
        </div>
        <div className="usage-header-controls">
          <div className="usage-seg" role="group" aria-label="用量展示模式">
            <button
              type="button"
              className="usage-seg-btn"
              data-active={mode === "compact" || undefined}
              aria-pressed={mode === "compact"}
              onClick={() => setMode("compact")}
            >
              简约
            </button>
            <button
              type="button"
              className="usage-seg-btn"
              data-active={mode === "detailed" || undefined}
              aria-pressed={mode === "detailed"}
              onClick={() => setMode("detailed")}
            >
              详细
            </button>
          </div>
          <button
            type="button"
            className="icon-btn"
            onClick={openModal}
            title="打开 CEO 全览视图"
            aria-label="打开 CEO 全览视图"
            disabled={!usage?.connected}
          >
            <Maximize2 size={12} />
          </button>
        </div>
      </div>

      <div className="usage-window-bar" role="group" aria-label="统计周期">
        {WINDOW_LABELS.map(item => (
          <button
            key={item.key}
            type="button"
            className="usage-window-btn"
            data-active={windowKey === item.key || undefined}
            aria-pressed={windowKey === item.key}
            onClick={() => setWindowKey(item.key)}
          >
            {item.label}
          </button>
        ))}
        {usage && usage.connected && (
          <span className="usage-run-count mono">
            {usage.windows[windowKey].summary.runs} 次
          </span>
        )}
      </div>

      {loading && !usage ? (
        <div className="inspector-loading">
          <Loader2 size={14} className="spin" />
          <span>正在核算全量 API 支出</span>
        </div>
      ) : !usage || !usage.connected ? (
        <div className="banner neutral compact">
          <CircleAlert size={13} />
          <span>{usage?.error ?? "中台未连接，暂无法核算用量与花费"}</span>
        </div>
      ) : (
        <UsageBoardContent
          usage={usage}
          windowKey={windowKey}
          mode={mode}
          expanded={false}
          onOpenThread={onOpenThread}
        />
      )}

      {modalOpen &&
        usage?.connected &&
        createPortal(
          <div
            className="usage-modal-backdrop"
            role="dialog"
            aria-modal="true"
            aria-label="CEO 用量与花费总览"
            onClick={() => setModalOpen(false)}
          >
            <div className="usage-modal" onClick={event => event.stopPropagation()}>
              <header className="usage-modal-head">
                <div className="usage-header-title">
                  <BarChart3 size={15} className="usage-title-icon" />
                  <h2>CEO 用量与花费总览</h2>
                  <span className="usage-pill">统一 API 等价支出</span>
                </div>
                <div className="usage-modal-controls">
                  <div className="usage-seg" role="group" aria-label="统计周期">
                    {WINDOW_LABELS.map(item => (
                      <button
                        key={item.key}
                        type="button"
                        className="usage-seg-btn"
                        data-active={windowKey === item.key || undefined}
                        aria-pressed={windowKey === item.key}
                        onClick={() => setWindowKey(item.key)}
                      >
                        {item.label}
                      </button>
                    ))}
                  </div>
                  <div className="usage-seg" role="group" aria-label="视图模式">
                    <button
                      type="button"
                      className="usage-seg-btn"
                      data-active={mode === "compact" || undefined}
                      aria-pressed={mode === "compact"}
                      onClick={() => setMode("compact")}
                    >
                      简约
                    </button>
                    <button
                      type="button"
                      className="usage-seg-btn"
                      data-active={mode === "detailed" || undefined}
                      aria-pressed={mode === "detailed"}
                      onClick={() => setMode("detailed")}
                    >
                      详细
                    </button>
                  </div>
                  <button
                    type="button"
                    ref={modalCloseRef}
                    className="icon-btn"
                    onClick={() => setModalOpen(false)}
                    aria-label="关闭总览"
                  >
                    <X size={15} />
                  </button>
                </div>
              </header>
              <div className="usage-modal-body scroll-y">
                <UsageBoardContent
                  usage={usage}
                  windowKey={windowKey}
                  mode={mode}
                  expanded
                  onOpenThread={
                    onOpenThread
                      ? threadId => {
                          setModalOpen(false);
                          onOpenThread(threadId);
                        }
                      : undefined
                  }
                />
              </div>
            </div>
          </div>,
          document.body,
        )}
    </section>
  );
}
