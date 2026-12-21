import { useRef, useState } from "react";
import {
  ChevronDown,
  Crosshair,
  FileSearch,
  Grid2x2,
  ImagePlus,
  Link2,
  Loader2,
  Monitor,
  MousePointerClick,
  PanelRight,
  Plus,
  Rows3,
  Route,
  Smartphone,
  Tablet,
  Laptop,
  Workflow,
} from "lucide-react";
import { REFERENCE_ACCEPT } from "./ReferenceCard.tsx";
import { DEVICE_PRESETS } from "./stage-types.ts";
import type { DevicePreset, StageCapabilities, StageLayoutMode, StageSession, StageSyncMode, StageTarget } from "./stage-types.ts";
import { RemioLogo } from "../components/RemioLogo.tsx";

const PRESET_ICONS = { desktop: Monitor, laptop: Laptop, tablet: Tablet, mobile: Smartphone } as const;

const LAYOUTS: { id: StageLayoutMode; label: string; icon: typeof Workflow }[] = [
  { id: "canvas", label: "自由画布", icon: Workflow },
  { id: "grid", label: "网格", icon: Grid2x2 },
  { id: "row", label: "横排", icon: Rows3 },
];

export interface StageToolbarProps {
  capabilities?: StageCapabilities;
  sessions: readonly StageSession[];
  session?: StageSession;
  connected: boolean;
  pinMode: boolean;
  inspectorOpen: boolean;
  auditRunning: boolean;
  onSelectSession: (id: string) => void;
  onCreateSession: () => void;
  onMountTarget: (upstreamUrl: string) => Promise<boolean | undefined>;
  onAddPane: (targetId: string, route: string, preset: DevicePreset) => void;
  onSync: (patch: Partial<StageSyncMode>) => void;
  onLayout: (layout: StageLayoutMode) => void;
  onTogglePin: () => void;
  onUpload: (files: File[]) => void;
  onAudit: () => void;
  onToggleInspector: () => void;
}

export function StageToolbar(props: StageToolbarProps) {
  const { capabilities, sessions, session, connected, pinMode, inspectorOpen, auditRunning } = props;
  const [url, setUrl] = useState("");
  const [mounting, setMounting] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const hasSession = Boolean(session);

  const mount = async () => {
    const value = url.trim();
    if (!value || mounting) return;
    setMounting(true);
    try {
      if (await props.onMountTarget(value)) setUrl("");
    } finally {
      setMounting(false);
    }
  };

  return (
    <header className="stage-toolbar">
      <div className="stage-toolbar-group">
        <span className="stage-brand" aria-hidden="true">
          <span className="stage-brand-mark">
            <RemioLogo size={22} />
          </span>
          <span className="stage-brand-name">Stage</span>
        </span>
        <span className="stage-conn" data-connected={connected || undefined} title={connected ? "实时同步已连接" : "实时同步未连接"} />
        <label className="stage-select" title="切换 Stage 会话">
          <select value={session?.id ?? ""} onChange={event => event.target.value && props.onSelectSession(event.target.value)} aria-label="Stage 会话">
            {!session && <option value="">选择会话</option>}
            {sessions.map(entry => (
              <option key={entry.id} value={entry.id}>
                {entry.title}
              </option>
            ))}
          </select>
          <ChevronDown size={12} />
        </label>
        <button type="button" className="stage-icon-btn" onClick={props.onCreateSession} title="新建会话" aria-label="新建会话">
          <Plus size={14} />
        </button>
      </div>

      <form
        className="stage-toolbar-group stage-mount"
        onSubmit={event => {
          event.preventDefault();
          void mount();
        }}
      >
        <Link2 size={13} className="stage-mount-icon" />
        <input
          className="mono"
          value={url}
          onChange={event => setUrl(event.target.value)}
          placeholder="http://127.0.0.1:5173/"
          spellCheck={false}
          disabled={!hasSession}
          aria-label="回环上游地址"
        />
        <button type="submit" className="stage-btn small" disabled={!hasSession || !url.trim() || mounting}>
          {mounting ? <Loader2 size={12} className="spin" /> : <Plus size={12} />}
          挂载
        </button>
      </form>

      <AddPaneMenu targets={session?.targets ?? []} onAdd={props.onAddPane} />

      <span className="stage-toolbar-divider" />

      <div className="stage-toolbar-group">
        <button
          type="button"
          className="stage-toggle"
          data-active={session?.syncMode.syncNavigation || undefined}
          disabled={!hasSession}
          onClick={() => session && props.onSync({ syncNavigation: !session.syncMode.syncNavigation })}
          title={session?.syncMode.syncNavigation ? "同路由多断点同步：开启" : "多路由解耦：各画板独立导航"}
        >
          <Route size={13} />
          {session?.syncMode.syncNavigation ? "路由同步" : "路由解耦"}
        </button>
        <button
          type="button"
          className="stage-toggle"
          data-active={session?.syncMode.syncInteraction || undefined}
          disabled={!hasSession}
          onClick={() => session && props.onSync({ syncInteraction: !session.syncMode.syncInteraction })}
          title="交互镜像：滚动、点击与输入在画板间同步"
        >
          <MousePointerClick size={13} />
          交互镜像
        </button>
      </div>

      <div className="stage-segmented" role="radiogroup" aria-label="布局">
        {LAYOUTS.map(({ id, label, icon: Icon }) => (
          <button
            key={id}
            type="button"
            role="radio"
            aria-checked={session?.layoutMode === id}
            data-active={session?.layoutMode === id || undefined}
            disabled={!hasSession}
            onClick={() => props.onLayout(id)}
            title={label}
            aria-label={label}
          >
            <Icon size={13} />
          </button>
        ))}
      </div>

      <span className="stage-toolbar-divider" />

      <div className="stage-toolbar-group">
        <button
          type="button"
          className="stage-toggle"
          data-active={pinMode || undefined}
          data-tone="accent"
          disabled={!hasSession}
          onClick={props.onTogglePin}
          title="批注模式（C）"
        >
          <Crosshair size={13} />
          批注
          <span className="stage-kbd">C</span>
        </button>
        <button type="button" className="stage-btn ghost" disabled={!hasSession} onClick={() => fileRef.current?.click()} title="上传基准参考图（PNG/JPG/WebP）">
          <ImagePlus size={13} />
          参考图
        </button>
        <input
          ref={fileRef}
          type="file"
          accept={REFERENCE_ACCEPT}
          multiple
          hidden
          onChange={event => {
            if (event.target.files?.length) props.onUpload([...event.target.files]);
            event.target.value = "";
          }}
        />
        <button type="button" className="stage-btn ghost" disabled={!hasSession || auditRunning} onClick={props.onAudit} title="全景审计与风格比对">
          {auditRunning ? <Loader2 size={13} className="spin" /> : <FileSearch size={13} />}
          审计
        </button>
      </div>

      <div className="stage-toolbar-spacer" />

      {capabilities?.host === "remio" && (
        <span
          className="stage-host-chip"
          title={
            "宿主：Remio" +
            (session?.threadId ? "\n关联任务：" + session.threadId : "") +
            "\n修订回传：" + (capabilities.canReviseThread ? "可用" : "未开放") +
            "\n宪法锁定：" + (capabilities.canLockConstitution ? "可用" : "未开放") +
            "\nWorktree 管理：" + (capabilities.canManageWorktree ? "可用" : "未开放")
          }
        >
          Remio 宿主
          {capabilities.canReviseThread && <span> / 修订回传</span>}
          {capabilities.canLockConstitution && <span> / 宪法锁定</span>}
          {capabilities.canManageWorktree && <span> / 工作树</span>}
        </span>
      )}

      <button
        type="button"
        className="stage-icon-btn"
        data-active={inspectorOpen || undefined}
        disabled={!hasSession}
        onClick={props.onToggleInspector}
        title={inspectorOpen ? "收起检查抽屉" : "展开检查抽屉"}
        aria-label={inspectorOpen ? "收起检查抽屉" : "展开检查抽屉"}
      >
        <PanelRight size={15} />
      </button>
    </header>
  );
}

function AddPaneMenu({ targets, onAdd }: { targets: readonly StageTarget[]; onAdd: StageToolbarProps["onAddPane"] }) {
  const [open, setOpen] = useState(false);
  const [targetId, setTargetId] = useState("");
  const [route, setRoute] = useState("/");
  const selected = targets.find(target => target.id === targetId) ?? targets[0];

  return (
    <div className="stage-popover-anchor">
      <button
        type="button"
        className="stage-btn primary"
        disabled={!targets.length}
        onClick={() => setOpen(value => !value)}
        aria-expanded={open}
        title={targets.length ? "新增路由画板" : "先挂载一个回环上游地址"}
      >
        <Plus size={13} />
        画板
        <ChevronDown size={12} />
      </button>
      {open && selected && (
        <div className="stage-popover" onKeyDown={event => event.key === "Escape" && setOpen(false)}>
          {targets.length > 1 && (
            <label className="stage-field">
              <span>目标</span>
              <select value={selected.id} onChange={event => setTargetId(event.target.value)}>
                {targets.map(target => (
                  <option key={target.id} value={target.id}>
                    {target.title || target.upstreamUrl}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label className="stage-field">
            <span>路由</span>
            <input className="mono" value={route} onChange={event => setRoute(event.target.value)} spellCheck={false} />
          </label>
          <div className="stage-preset-grid">
            {DEVICE_PRESETS.map(preset => {
              const Icon = PRESET_ICONS[preset.id as keyof typeof PRESET_ICONS] ?? Monitor;
              return (
                <button
                  key={preset.id}
                  type="button"
                  className="stage-preset"
                  onClick={() => {
                    onAdd(selected.id, route.trim() || "/", preset);
                    setOpen(false);
                  }}
                >
                  <Icon size={16} />
                  <strong>{preset.label}</strong>
                  <span className="mono">
                    {preset.width}×{preset.height}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
