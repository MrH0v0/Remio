import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import {
  CircleCheck,
  CircleAlert,
  Contrast,
  Eye,
  EyeOff,
  GripVertical,
  Moon,
  RotateCw,
  ScanLine,
  Star,
  Sun,
  Trash2,
} from "lucide-react";
import { isLoopbackOrigin, paneSrc, probeConfig, originOf } from "./stage-api.ts";
import { DEVICE_PRESETS } from "./stage-types.ts";
import type { PaneTelemetry, StageColorScheme, StagePane, StageSyncMode, StageTarget, StageVisionFilter } from "./stage-types.ts";

export const PANE_HEADER_HEIGHT = 72;

const VISION_LABELS: Record<StageVisionFilter, string> = {
  none: "正常视觉",
  protanopia: "红色盲",
  deuteranopia: "绿色盲",
  tritanopia: "蓝色盲",
  achromatopsia: "全色盲",
  grayscale: "灰度",
};

const SCHEME_NEXT: Record<StageColorScheme, StageColorScheme> = { system: "dark", dark: "light", light: "system" };
const SCHEME_LABEL: Record<StageColorScheme, string> = { system: "跟随页面", dark: "暗黑", light: "浅色" };

export function paneFilter(vision: StageVisionFilter, blur: boolean) {
  const parts: string[] = [];
  if (vision === "grayscale" || vision === "achromatopsia") parts.push("grayscale(1)");
  else if (vision !== "none") parts.push(`url(#stage-filter-${vision})`);
  if (blur) parts.push("blur(2.5px)");
  return parts.length ? parts.join(" ") : undefined;
}

export interface PaneFrameProps {
  pane: StagePane;
  target?: StageTarget;
  route: string;
  displayedRoute?: string;
  golden: boolean;
  overflow: boolean;
  blur: boolean;
  pinMode: boolean;
  sync: StageSyncMode;
  telemetry: PaneTelemetry;
  overlay?: ReactNode;
  registerFrame: (paneId: string, frame: HTMLIFrameElement | null) => void;
  onUpdate: (patch: Partial<Omit<StagePane, "id">>) => void;
  onRoute: (route: string) => void;
  onToggleGolden: () => void;
  onToggleOverflow: () => void;
  onToggleBlur: () => void;
  onReload: () => void;
  onDelete: () => void;
}

/** A device-sized artboard: compact header, editable route bar and a live iframe of the proxied page. */
export function PaneFrame(props: PaneFrameProps) {
  const { pane, target, route, displayedRoute = route, golden, overflow, blur, pinMode, sync, telemetry, overlay, registerFrame } = props;
  const frameRef = useRef<HTMLIFrameElement>(null);
  const loadedSrc = useRef<string | undefined>(undefined);
  const [reloadKey, setReloadKey] = useState(0);
  const [routeDraft, setRouteDraft] = useState(displayedRoute);
  useEffect(() => setRouteDraft(displayedRoute), [displayedRoute]);

  const src = paneSrc(target?.proxyUrl, route);
  const origin = originOf(target?.proxyUrl);
  const config = useMemo(
    () => probeConfig({ sync, pin: pinMode, overflow, colorScheme: pane.colorScheme }),
    [sync, pinMode, overflow, pane.colorScheme],
  );

  const bindFrame = useCallback((frame: HTMLIFrameElement | null) => {
    frameRef.current = frame;
    loadedSrc.current = undefined;
    registerFrame(pane.id, frame);
  }, [pane.id, registerFrame]);
  const postConfig = useCallback(() => {
    const win = frameRef.current?.contentWindow;
    if (win && src && loadedSrc.current === src && origin && isLoopbackOrigin(origin)) win.postMessage(config, origin);
  }, [src, origin, config]);
  useEffect(postConfig, [postConfig]);

  const preset = DEVICE_PRESETS.find(entry => entry.width === pane.viewport.width && entry.height === pane.viewport.height);
  const filter = paneFilter(pane.visionFilter, blur);

  return (
    <article className="stage-pane" data-golden={golden || undefined} data-pin-mode={pinMode || undefined}>
      <header className="stage-pane-head" data-drag-handle style={{ height: PANE_HEADER_HEIGHT }}>
        <div className="stage-pane-row">
          <GripVertical size={13} className="stage-grip" />
          <button
            type="button"
            className="stage-icon-btn small stage-golden"
            data-active={golden || undefined}
            onClick={props.onToggleGolden}
            title={golden ? "取消 Golden 基准" : "设为 Golden 基准"}
            aria-label={golden ? "取消 Golden 基准" : "设为 Golden 基准"}
          >
            <Star size={13} />
          </button>
          <span className="stage-pane-title ellipsis" title={target?.upstreamUrl}>{pane.title}</span>
          <span className="stage-pane-size mono">
            {pane.viewport.width}×{pane.viewport.height}
          </span>
          <TelemetryBadge telemetry={telemetry} />
          <button
            type="button"
            className="stage-icon-btn small"
            onClick={() => {
              setReloadKey(key => key + 1);
              props.onReload();
            }}
            title="刷新此画板"
            aria-label="刷新此画板"
          >
            <RotateCw size={12} />
          </button>
          <button type="button" className="stage-icon-btn small danger" onClick={props.onDelete} title="移除画板" aria-label="移除画板">
            <Trash2 size={12} />
          </button>
        </div>
        <div className="stage-pane-row">
          <form
            className="stage-route"
            onSubmit={event => {
              event.preventDefault();
              const next = routeDraft.trim() || "/";
              const path = next.startsWith("/") ? next : "/" + next;
              props.onRoute(path);
            }}
          >
            <span className="stage-route-origin mono">{origin ? new URL(origin).host : "未连接"}</span>
            <input
              className="mono"
              value={routeDraft}
              onChange={event => setRouteDraft(event.target.value)}
              onBlur={() => setRouteDraft(displayedRoute)}
              spellCheck={false}
              aria-label="画板路由"
            />
          </form>
          <select
            className="stage-mini-select"
            value={preset?.id ?? ""}
            onChange={event => {
              const next = DEVICE_PRESETS.find(entry => entry.id === event.target.value);
              if (next) props.onUpdate({ viewport: { width: next.width, height: next.height } });
            }}
            title="视口预设"
            aria-label="视口预设"
          >
            {!preset && <option value="">自定义</option>}
            {DEVICE_PRESETS.map(entry => (
              <option key={entry.id} value={entry.id}>
                {entry.label}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="stage-icon-btn small"
            data-active={pane.colorScheme !== "system" || undefined}
            onClick={() => props.onUpdate({ colorScheme: SCHEME_NEXT[pane.colorScheme] })}
            title={"配色：" + SCHEME_LABEL[pane.colorScheme]}
            aria-label={"配色：" + SCHEME_LABEL[pane.colorScheme]}
          >
            {pane.colorScheme === "dark" ? <Moon size={12} /> : pane.colorScheme === "light" ? <Sun size={12} /> : <Contrast size={12} />}
          </button>
          <button
            type="button"
            className="stage-icon-btn small"
            data-active={overflow || undefined}
            data-tone="danger"
            onClick={props.onToggleOverflow}
            title={overflow ? "关闭水平溢出红框" : "开启水平溢出红框"}
            aria-label="水平溢出红框"
          >
            <ScanLine size={12} />
          </button>
          <select
            className="stage-mini-select"
            value={pane.visionFilter}
            data-active={pane.visionFilter !== "none" || undefined}
            onChange={event => props.onUpdate({ visionFilter: event.target.value as StageVisionFilter })}
            title="色觉模拟"
            aria-label="色觉模拟"
          >
            {(Object.keys(VISION_LABELS) as StageVisionFilter[]).map(key => (
              <option key={key} value={key}>
                {VISION_LABELS[key]}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="stage-icon-btn small"
            data-active={blur || undefined}
            onClick={props.onToggleBlur}
            title={blur ? "关闭低视力模糊" : "开启低视力模糊"}
            aria-label="低视力模糊"
          >
            {blur ? <EyeOff size={12} /> : <Eye size={12} />}
          </button>
        </div>
      </header>
      <div className="stage-pane-viewport" style={{ width: pane.viewport.width, height: pane.viewport.height }}>
        {src ? (
          <iframe
            key={src + "#" + reloadKey}
            ref={bindFrame}
            src={src}
            title={pane.title}
            width={pane.viewport.width}
            height={pane.viewport.height}
            style={{ filter }}
            onLoad={() => {
              loadedSrc.current = src;
              postConfig();
            }}
          />
        ) : (
          <div className="stage-pane-offline">
            <CircleAlert size={18} />
            <span>{target ? "代理正在启动…" : "目标已移除"}</span>
          </div>
        )}
        {overlay}
      </div>
    </article>
  );
}

function TelemetryBadge({ telemetry }: { telemetry: PaneTelemetry }) {
  if (!telemetry.total) {
    return (
      <span className="stage-telemetry" data-tone="ok" title="未捕获 Console 错误或 4xx/5xx 请求">
        <CircleCheck size={11} />0
      </span>
    );
  }
  const lines = Object.entries(telemetry.byKind).map(([kind, bucket]) => {
    const statuses = bucket.samples.map(sample => sample.status).filter(Boolean);
    return `${kind}: ${bucket.count}` + (statuses.length ? `（样本 ${statuses.join(", ")}）` : "");
  });
  return (
    <span className="stage-telemetry" data-tone="danger" title={`共 ${telemetry.total} 条\n` + lines.join("\n")}>
      <CircleAlert size={11} />
      {telemetry.total > 999 ? "999+" : telemetry.total}
    </span>
  );
}
