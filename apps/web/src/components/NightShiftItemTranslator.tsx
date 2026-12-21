import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import {
  ArrowRight,
  Check,
  ChevronDown,
  CircleAlert,
  Languages,
  Loader2,
  Pin,
  RefreshCw,
  Sparkles,
  Wand2,
  X,
} from "lucide-react";
import type {
  NightShiftItem,
  NightShiftItemExplanation,
  NightShiftItemRewriteProposal,
} from "../types";

export interface NightShiftItemTranslatorProps {
  item: NightShiftItem;
  canRewrite: boolean;
  explanation?: NightShiftItemExplanation;
  explaining: boolean;
  explainError?: string;
  onExplain: (force?: boolean) => Promise<void>;
  onRewrite: (request: string) => Promise<NightShiftItemRewriteProposal>;
  onApplyRewrite: (proposal: NightShiftItemRewriteProposal) => Promise<boolean>;
}

type PopoverTab = "read" | "rewrite";

function quickPreviewText(prompt: string): string {
  return prompt.replace(/\s+/g, " ").trim().slice(0, 120);
}

const POPOVER_WIDTH = 440;

export function NightShiftItemTranslator({
  item,
  canRewrite,
  explanation,
  explaining,
  explainError,
  onExplain,
  onRewrite,
  onApplyRewrite,
}: NightShiftItemTranslatorProps) {
  const [hovered, setHovered] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [position, setPosition] = useState<CSSProperties | null>(null);
  const [tab, setTab] = useState<PopoverTab>("read");
  const [requestText, setRequestText] = useState("");
  const [rewriting, setRewriting] = useState(false);
  const [rewriteError, setRewriteError] = useState<string | null>(null);
  const [proposal, setProposal] = useState<NightShiftItemRewriteProposal | null>(null);
  const [applying, setApplying] = useState(false);

  const rootRef = useRef<HTMLDivElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const closeTimerRef = useRef<number | null>(null);
  const open = pinned || hovered;

  const clearTimers = () => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  };

  useEffect(() => () => clearTimers(), []);

  useEffect(() => {
    if (!canRewrite && tab === "rewrite") {
      setTab("read");
      setProposal(null);
    }
  }, [canRewrite, tab]);

  useEffect(() => {
    if (!pinned) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (!rootRef.current?.contains(target) && !popoverRef.current?.contains(target)) {
        setPinned(false);
        setHovered(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setPinned(false);
        setHovered(false);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [pinned]);

  // The popover lives in document.body with position: fixed, so it is placed against the viewport and
  // can never be clipped by the scrolling thread view or overflow past either screen edge.
  const computePlacement = () => {
    const rect = rootRef.current?.getBoundingClientRect();
    if (!rect) return;
    const margin = 12;
    const gap = 8;
    const width = Math.min(POPOVER_WIDTH, window.innerWidth - margin * 2);
    const left = Math.min(Math.max(margin, rect.right - width), window.innerWidth - width - margin);
    const spaceBelow = window.innerHeight - rect.bottom - gap - margin;
    const spaceAbove = rect.top - gap - margin;
    const openUp = spaceBelow < 320 && spaceAbove > spaceBelow;
    const maxHeight = Math.max(160, Math.floor(openUp ? spaceAbove : spaceBelow));
    setPosition(
      openUp
        ? { left, width, maxHeight, bottom: window.innerHeight - rect.top + gap }
        : { left, width, maxHeight, top: rect.bottom + gap },
    );
  };

  useLayoutEffect(() => {
    if (!open) return;
    computePlacement();
    const reposition = () => computePlacement();
    window.addEventListener("resize", reposition);
    window.addEventListener("scroll", reposition, true);
    return () => {
      window.removeEventListener("resize", reposition);
      window.removeEventListener("scroll", reposition, true);
    };
  }, [open]);

  const handleEnter = () => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    computePlacement();
    setHovered(true);
  };

  const handleLeave = () => {
    if (pinned) return;
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      setHovered(false);
    }, 220);
  };

  const handleTogglePin = () => {
    computePlacement();
    if (pinned) {
      setPinned(false);
      setHovered(false);
      return;
    }
    setPinned(true);
    setHovered(true);
  };

  const openRewriteTab = () => {
    if (!canRewrite) return;
    setPinned(true);
    setHovered(true);
    setTab("rewrite");
    setRewriteError(null);
  };

  const generateRewrite = async () => {
    const trimmed = requestText.trim();
    if (!trimmed || rewriting) return;
    setRewriting(true);
    setRewriteError(null);
    try {
      const next = await onRewrite(trimmed);
      setProposal(next);
    } catch (error) {
      setRewriteError(error instanceof Error ? error.message : String(error));
    } finally {
      setRewriting(false);
    }
  };

  const confirmApply = async () => {
    if (!proposal || applying) return;
    setApplying(true);
    try {
      const ok = await onApplyRewrite(proposal);
      if (ok) {
        setProposal(null);
        setRequestText("");
        setTab("read");
        setPinned(false);
        setHovered(false);
      }
    } finally {
      setApplying(false);
    }
  };

  const titleChanged = Boolean(proposal && proposal.title.trim() !== item.title.trim());

  return (
    <div
      className="ns-tr-anchor"
      ref={rootRef}
      onMouseEnter={handleEnter}
      onMouseLeave={handleLeave}
    >
      <button
        type="button"
        className="ns-tr-trigger"
        data-cached={Boolean(explanation) || undefined}
        data-open={open || undefined}
        data-pinned={pinned || undefined}
        aria-expanded={open}
        aria-label={"双向大白话翻译 " + item.title}
        title={
          explanation
            ? "悬停查看已缓存的大白话；点击固定小窗" + (canRewrite ? "并按大白话改写" : "")
            : "悬停打开小窗，点击小窗内按钮再调用 Neon Medium 翻译" + (canRewrite ? "或改写" : "")
        }
        onClick={handleTogglePin}
      >
        {explaining ? <Loader2 size={11} className="spin" /> : <Languages size={11} />}
        <span>{canRewrite ? "双向翻译" : "大白话"}</span>
        {explanation && <span className="ns-tr-cached-dot" aria-hidden="true" />}
      </button>

      {open &&
        position &&
        createPortal(
        <div
          ref={popoverRef}
          className="ns-tr-popover"
          style={position}
          onMouseEnter={handleEnter}
          onMouseLeave={handleLeave}
          role="dialog"
          aria-label="Neon Medium 双向大白话翻译器"
        >
          <header className="ns-tr-head">
            <span className="ns-tr-title">
              <Sparkles size={12} />
              <span>Neon Medium 双向翻译</span>
              {explanation?.cached && <span className="ns-tr-tag">已缓存</span>}
            </span>
            <div className="ns-tr-head-right">
              {canRewrite && (
                <div className="usage-seg" role="tablist" aria-label="翻译方向">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={tab === "read"}
                    className="usage-seg-btn"
                    data-active={tab === "read" || undefined}
                    onClick={() => {
                      setPinned(true);
                      setTab("read");
                    }}
                  >
                    看大白话
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={tab === "rewrite"}
                    className="usage-seg-btn"
                    data-active={tab === "rewrite" || undefined}
                    onClick={openRewriteTab}
                  >
                    按大白话改写
                  </button>
                </div>
              )}
              {pinned ? (
                <button
                  type="button"
                  className="icon-btn ns-tr-close"
                  onClick={() => {
                    setPinned(false);
                    setHovered(false);
                  }}
                  title="关闭小窗"
                  aria-label="关闭双向翻译小窗"
                >
                  <X size={13} />
                </button>
              ) : (
                <button
                  type="button"
                  className="icon-btn ns-tr-close"
                  onClick={() => setPinned(true)}
                  title="固定此小窗"
                  aria-label="固定双向翻译小窗"
                >
                  <Pin size={12} />
                </button>
              )}
            </div>
          </header>

          {tab === "read" ? (
            <div className="ns-tr-body">
              {explaining && !explanation ? (
                <div className="ns-tr-loading">
                  <Loader2 size={14} className="spin" />
                  <span>Neon Medium 正在把这条技术任务翻译成人话...</span>
                </div>
              ) : explainError && !explanation ? (
                <div className="ns-tr-error-box">
                  <div className="banner rose compact">
                    <CircleAlert size={13} />
                    <span>{explainError}</span>
                  </div>
                  <button
                    type="button"
                    className="btn ghost small"
                    onClick={() => void onExplain(true)}
                    disabled={explaining}
                  >
                    <RefreshCw size={11} />
                    重试翻译
                  </button>
                </div>
              ) : explanation ? (
                <>
                  <div className="ns-tr-lead">{explanation.oneLiner}</div>
                  {explanation.userImpact.length > 0 && (
                    <div className="ns-tr-section">
                      <span className="ns-tr-label">改完后你能看到什么变化</span>
                      <ul className="ns-tr-list">
                        {explanation.userImpact.map((point, index) => (
                          <li key={index}>{point}</li>
                        ))}
                      </ul>
                    </div>
                  )}
                  <div className="ns-tr-section">
                    <span className="ns-tr-label">怎么算做完</span>
                    <p className="ns-tr-text">{explanation.acceptancePlain}</p>
                  </div>
                  {explanation.caution && (
                    <div className="ns-tr-caution">
                      <CircleAlert size={12} />
                      <span>{explanation.caution}</span>
                    </div>
                  )}
                  <footer className="ns-tr-foot">
                    <button
                      type="button"
                      className="btn ghost small"
                      onClick={() => void onExplain(true)}
                      disabled={explaining}
                    >
                      {explaining ? <Loader2 size={11} className="spin" /> : <RefreshCw size={11} />}
                      重新翻译
                    </button>
                    {canRewrite ? (
                      <button
                        type="button"
                        className="btn primary small"
                        onClick={openRewriteTab}
                      >
                        <Wand2 size={11} />
                        用大白话提修改意见
                        <ArrowRight size={11} />
                      </button>
                    ) : (
                      <span className="muted-text">当前状态仅支持只读解读</span>
                    )}
                  </footer>
                </>
              ) : (
                <div className="ns-tr-untranslated">
                  <p className="ns-tr-preview">{quickPreviewText(item.prompt)}</p>
                  <div className="ns-tr-foot">
                    <button
                      type="button"
                      className="btn primary small"
                      onClick={() => {
                        setPinned(true);
                        void onExplain(false);
                      }}
                      disabled={explaining}
                    >
                      <Sparkles size={11} />
                      由 Neon Medium 翻译成大白话
                    </button>
                    {canRewrite && (
                      <button type="button" className="btn ghost small" onClick={openRewriteTab}>
                        <Wand2 size={11} />
                        直接改写
                      </button>
                    )}
                  </div>
                </div>
              )}
            </div>
          ) : (
            <div className="ns-tr-body">
              <label className="ns-tr-label" htmlFor={"ns-rw-" + item.id}>
                直接用大白话描述你想怎么调整这条子任务
              </label>
              <textarea
                id={"ns-rw-" + item.id}
                className="textarea compact ns-tr-textarea"
                rows={3}
                value={requestText}
                onChange={event => setRequestText(event.target.value)}
                onKeyDown={event => {
                  if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
                    event.preventDefault();
                    void generateRewrite();
                  }
                }}
                placeholder="例如：别改动原有接口兼容，把按钮文案改亲切一点，并补一条边界测试"
                disabled={rewriting || applying}
              />

              {rewriteError && (
                <div className="banner rose compact">
                  <CircleAlert size={13} />
                  <span>{rewriteError}</span>
                </div>
              )}

              {!proposal ? (
                <div className="ns-tr-foot">
                  <span className="muted-text">生成后先给你核对，确认才会替换</span>
                  <button
                    type="button"
                    className="btn primary small"
                    onClick={() => void generateRewrite()}
                    disabled={rewriting || !requestText.trim()}
                  >
                    {rewriting ? <Loader2 size={12} className="spin" /> : <Wand2 size={12} />}
                    {rewriting ? "正在生成改写稿..." : "生成专业改写稿"}
                  </button>
                </div>
              ) : (
                <div className="ns-tr-proposal">
                  <div className="ns-tr-proposal-head">
                    <span className="ns-tr-label">改写提案（确认后替换）</span>
                    <span className="ns-tr-tag">待确认</span>
                  </div>
                  <p className="ns-tr-lead compact">{proposal.plainPreview}</p>
                  {proposal.changeSummary.length > 0 && (
                    <ul className="ns-tr-list">
                      {proposal.changeSummary.map((change, index) => (
                        <li key={index}>{change}</li>
                      ))}
                    </ul>
                  )}
                  {titleChanged && (
                    <div className="ns-tr-title-diff">
                      <span className="ns-tr-label">建议新标题</span>
                      <span className="ns-tr-new-title">{proposal.title}</span>
                    </div>
                  )}
                  <div className="ns-tr-prompt-box scroll-y">{proposal.prompt}</div>
                  <details className="ns-tr-orig">
                    <summary>
                      对照原版提示词
                      <ChevronDown size={11} />
                    </summary>
                    <div className="ns-tr-prompt-box is-orig scroll-y">{item.prompt}</div>
                  </details>
                  <footer className="ns-tr-foot">
                    <button
                      type="button"
                      className="btn ghost small"
                      onClick={() => setProposal(null)}
                      disabled={applying}
                    >
                      继续微调
                    </button>
                    <button
                      type="button"
                      className="btn primary small"
                      onClick={() => void confirmApply()}
                      disabled={applying}
                    >
                      {applying ? <Loader2 size={12} className="spin" /> : <Check size={12} />}
                      确认替换到子任务
                    </button>
                  </footer>
                </div>
              )}
            </div>
          )}
        </div>,
          document.body,
        )}
    </div>
  );
}
