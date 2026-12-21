import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Check, ChevronRight, CircleAlert, Crosshair, FileSearch, Loader2, MessageSquarePlus, RotateCcw, Trash2, X } from "lucide-react";
import type { AuditState, PinDraft, StagePane, VisualPinComment } from "./stage-types.ts";

export interface NumberedPin {
  pin: VisualPinComment;
  index: number;
  resolved: boolean;
}

export interface PinOverlayProps {
  pins: readonly NumberedPin[];
  draft?: PinDraft;
  activePinId?: string;
  onSelect: (pinId: string) => void;
  onSubmit: (comment: string) => Promise<void>;
  onCancel: () => void;
}

/** Numbered markers and the draft bubble, positioned in the pane viewport's CSS pixel space. */
export function PinOverlay({ pins, draft, activePinId, onSelect, onSubmit, onCancel }: PinOverlayProps) {
  return (
    <div className="stage-pin-layer">
      {pins.map(({ pin, index, resolved }) => (
        <button
          key={pin.id}
          type="button"
          className="stage-pin-marker"
          data-resolved={resolved || undefined}
          data-active={pin.id === activePinId || undefined}
          style={{ left: `clamp(11px, ${pin.bbox.x}px, 100% - 11px)`, top: `clamp(11px, ${pin.bbox.y}px, 100% - 11px)` }}
          onClick={() => onSelect(pin.id)}
          title={pin.comment || pin.cssSelector}
        >
          {index}
        </button>
      ))}
      {pins
        .filter(({ pin }) => pin.id === activePinId)
        .map(({ pin }) => (
          <div
            key={"box-" + pin.id}
            className="stage-pin-box"
            style={{ left: pin.bbox.x, top: pin.bbox.y, width: pin.bbox.width, height: pin.bbox.height }}
          />
        ))}
      {draft && <PinBubble draft={draft} onSubmit={onSubmit} onCancel={onCancel} />}
    </div>
  );
}

function PinBubble({ draft, onSubmit, onCancel }: { draft: PinDraft; onSubmit: (comment: string) => Promise<void>; onCancel: () => void }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const bubbleRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const bubble = bubbleRef.current;
    const layer = bubble?.parentElement;
    if (!bubble || !layer) return;
    const place = () => {
      const below = draft.bbox.y + draft.bbox.height + 8;
      const lastTop = layer.clientHeight - bubble.offsetHeight;
      const top = below <= lastTop ? below : draft.bbox.y - bubble.offsetHeight - 8;
      bubble.style.top = Math.max(0, Math.min(lastTop, top)) + "px";
      bubble.style.left = Math.max(0, Math.min(layer.clientWidth - bubble.offsetWidth, draft.bbox.x)) + "px";
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(layer);
    observer.observe(bubble);
    setText("");
    inputRef.current?.focus({ preventScroll: true });
    return () => observer.disconnect();
  }, [draft]);

  const submit = async () => {
    if (!text.trim() || busy) return;
    setBusy(true);
    try {
      await onSubmit(text.trim());
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <div className="stage-pin-box is-draft" style={{ left: draft.bbox.x, top: draft.bbox.y, width: draft.bbox.width, height: draft.bbox.height }} />
      <div
        ref={bubbleRef}
        className="stage-pin-bubble"
        style={{ maxWidth: "100%", maxHeight: "100%", overflow: "auto" }}
        onPointerDown={event => event.stopPropagation()}
      >
        <div className="stage-pin-bubble-head">
          <MessageSquarePlus size={13} />
          <span className="mono ellipsis" title={draft.cssSelector}>{draft.cssSelector || "选区"}</span>
          <button type="button" className="stage-icon-btn small" onClick={onCancel} aria-label="取消批注">
            <X size={12} />
          </button>
        </div>
        <textarea
          ref={inputRef}
          rows={3}
          value={text}
          placeholder="描述需要修改的视觉问题…"
          onChange={event => setText(event.target.value)}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) void submit();
            if (event.key === "Escape") onCancel();
          }}
        />
        <div className="stage-pin-bubble-foot">
          <span className="stage-kbd">Ctrl+Enter</span>
          <button type="button" className="stage-btn primary small" disabled={!text.trim() || busy} onClick={() => void submit()}>
            {busy ? <Loader2 size={12} className="spin" /> : <Check size={12} />}
            保存批注
          </button>
        </div>
      </div>
    </>
  );
}

export interface StageInspectorProps {
  open: boolean;
  pins: readonly NumberedPin[];
  panes: readonly StagePane[];
  routes: Record<string, string>;
  pinRoutes?: Record<string, string>;
  activePinId?: string;
  audit: AuditState;
  artifactUrl: (name: string) => string;
  onToggle: () => void;
  onSelectPin: (pinId: string) => void;
  onResolvePin: (pinId: string, resolved: boolean) => void;
  onDeletePin: (pinId: string) => void;
  onRunAudit: () => void;
}

export function StageInspector(props: StageInspectorProps) {
  const { open, pins, panes, routes, pinRoutes, activePinId, audit, artifactUrl, onToggle, onSelectPin, onResolvePin, onDeletePin, onRunAudit } = props;
  const [tab, setTab] = useState<"pins" | "audit">("pins");
  const openCount = pins.filter(entry => !entry.resolved).length;
  useEffect(() => { if (audit.status === "running") setTab("audit"); }, [audit.status]);
  useEffect(() => { if (activePinId) setTab("pins"); }, [activePinId]);

  return (
    <aside className="stage-inspector" data-open={open || undefined} aria-label="检查抽屉">
      <button type="button" className="stage-inspector-tab-toggle" onClick={onToggle} title={open ? "收起检查抽屉" : "展开检查抽屉"}>
        <ChevronRight size={14} className={open ? "" : "flip"} />
      </button>
      {open && (
        <div className="stage-inspector-body">
          <div className="stage-tabs">
            <button type="button" data-active={tab === "pins" || undefined} onClick={() => setTab("pins")}>
              批注 <span className="stage-count">{openCount}/{pins.length}</span>
            </button>
            <button type="button" data-active={tab === "audit" || undefined} onClick={() => setTab("audit")}>
              审计报告
            </button>
          </div>
          {tab === "pins" ? (
            <div className="stage-inspector-scroll">
              {!pins.length && (
                <div className="stage-empty-note">
                  <Crosshair size={18} />
                  <p>按 C 进入批注模式，在任意画板中点击元素或拖拽框选即可落下坐标批注。</p>
                </div>
              )}
              {pins.map(({ pin, index, resolved }) => {
                const pane = panes.find(entry => entry.id === pin.paneId);
                const styles = Object.entries(pin.computedStyles).slice(0, 6);
                return (
                  <article
                    key={pin.id}
                    className="stage-pin-card"
                    data-active={pin.id === activePinId || undefined}
                    data-resolved={resolved || undefined}
                    onClick={() => onSelectPin(pin.id)}
                  >
                    <header>
                      <span className="stage-pin-index">{index}</span>
                      <span className="stage-pin-route mono ellipsis">
                        {pane?.title ?? "已移除画板"}
                        <em>{pinRoutes?.[pin.id] ?? routes[pin.paneId] ?? "/"}</em>
                      </span>
                      <button
                        type="button"
                        className="stage-icon-btn small"
                        title={resolved ? "重新打开" : "标记已解决"}
                        aria-label={resolved ? "重新打开" : "标记已解决"}
                        onClick={event => {
                          event.stopPropagation();
                          onResolvePin(pin.id, !resolved);
                        }}
                      >
                        {resolved ? <RotateCcw size={12} /> : <Check size={12} />}
                      </button>
                      <button
                        type="button"
                        className="stage-icon-btn small danger"
                        title="删除批注"
                        aria-label="删除批注"
                        onClick={event => {
                          event.stopPropagation();
                          onDeletePin(pin.id);
                        }}
                      >
                        <Trash2 size={12} />
                      </button>
                    </header>
                    <p className="stage-pin-comment">{pin.comment}</p>
                    <code className="stage-pin-selector" title={pin.cssSelector}>{pin.cssSelector}</code>
                    {(styles.length > 0 || pin.sourceHint) && (
                      <dl className="stage-pin-styles">
                        {styles.map(([key, value]) => (
                          <div key={key}>
                            <dt>{key}</dt>
                            <dd className="mono">
                              {/^(#|rgb|hsl)/.test(value) && <i className="stage-swatch" style={{ background: value }} />}
                              {value}
                            </dd>
                          </div>
                        ))}
                        {pin.sourceHint && (
                          <div>
                            <dt>source</dt>
                            <dd className="mono">{pin.sourceHint}</dd>
                          </div>
                        )}
                      </dl>
                    )}
                  </article>
                );
              })}
            </div>
          ) : (
            <AuditPanel audit={audit} artifactUrl={artifactUrl} onRunAudit={onRunAudit} />
          )}
        </div>
      )}
    </aside>
  );
}

const DRIFT_LIMIT = 20;

function AuditPanel({ audit, artifactUrl, onRunAudit }: { audit: AuditState; artifactUrl: (name: string) => string; onRunAudit: () => void }) {
  return (
    <div className="stage-inspector-scroll">
      <button type="button" className="stage-btn primary block" onClick={onRunAudit} disabled={audit.status === "running"}>
        {audit.status === "running" ? <Loader2 size={13} className="spin" /> : <FileSearch size={13} />}
        全景审计与风格比对
      </button>
      {audit.status === "idle" && <p className="stage-muted">尚未运行审计。审计会截取全部画板并比对颜色、字体与间距漂移。</p>}
      {audit.status === "unavailable" && (
        <div className="stage-callout" data-tone="warn">
          <CircleAlert size={14} />
          <span>审计引擎尚未就绪：{audit.message}</span>
        </div>
      )}
      {audit.status === "error" && (
        <div className="stage-callout" data-tone="danger">
          <CircleAlert size={14} />
          <span>{audit.message}</span>
        </div>
      )}
      {audit.status === "ready" && (
        <div className="stage-audit">
          <div className="stage-audit-stats">
            <div>
              <strong>{audit.report.pages.length}</strong>
              <span>页面</span>
            </div>
            <div data-tone={audit.report.drift.length ? "warn" : "ok"}>
              <strong>{audit.report.drift.length}</strong>
              <span>风格漂移</span>
            </div>
            <div>
              <strong>{audit.report.artifacts.length}</strong>
              <span>产物</span>
            </div>
          </div>
          {audit.report.drift.length > 0 && (
            <ul className="stage-drift-list">
              {audit.report.drift.slice(0, DRIFT_LIMIT).map((item, index) => (
                <li key={index}>
                  <span className="mono ellipsis">{item.url}</span>
                  <span className="stage-drift-prop mono">{item.property}</span>
                  <span className="stage-drift-values mono">
                    <s>{item.expected}</s> {item.actual}
                  </span>
                </li>
              ))}
              {audit.report.drift.length > DRIFT_LIMIT && (
                <li className="stage-muted">另有 {audit.report.drift.length - DRIFT_LIMIT} 项未展示</li>
              )}
            </ul>
          )}
          {audit.report.artifacts.some(name => /\.(png|jpe?g|webp)$/i.test(name)) && (
            <div className="stage-artifact-grid">
              {audit.report.artifacts
                .filter(name => /\.(png|jpe?g|webp)$/i.test(name))
                .map(name => (
                  <a key={name} href={artifactUrl(name)} target="_blank" rel="noreferrer" title={name}>
                    <img src={artifactUrl(name)} alt={name} loading="lazy" />
                  </a>
                ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
