import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Check,
  Copy,
  FolderOpen,
  Play,
  RefreshCw,
  Square,
  Trash2,
  Upload,
  Volume2,
  VolumeX,
  X,
} from "lucide-react";
import type { VoiceSettings, VoiceSlotId, VoiceSlotState, VoicesStateResponse } from "../types";
import { previewVoiceSlot, stopActiveVoice } from "../voice";

export interface VoiceSettingsModalProps {
  open: boolean;
  voices: VoicesStateResponse | null;
  loading: boolean;
  onClose: () => void;
  onRefresh: () => Promise<void>;
  onUpdateSettings: (patch: Partial<VoiceSettings>) => Promise<void>;
  onUploadAudio: (slotId: VoiceSlotId, file: File) => Promise<void>;
  onDeleteAudio: (slotId: VoiceSlotId) => Promise<void>;
  onPlayHostAudio?: (slotId: VoiceSlotId) => Promise<void>;
  onNotify: (message: string, tone?: "error" | "success") => void;
}

function formatBytes(bytes: number | null): string {
  if (bytes === null) return "";
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
  return (bytes / (1024 * 1024)).toFixed(2) + " MB";
}

export function VoiceSettingsModal({
  open,
  voices,
  loading,
  onClose,
  onRefresh,
  onUpdateSettings,
  onUploadAudio,
  onDeleteAudio,
  onPlayHostAudio,
  onNotify,
}: VoiceSettingsModalProps) {
  const [playingSlot, setPlayingSlot] = useState<VoiceSlotId | null>(null);
  const [busySlot, setBusySlot] = useState<VoiceSlotId | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [localVolume, setLocalVolume] = useState<number>(voices?.settings.volume ?? 0.85);
  const uploadInputRef = useRef<HTMLInputElement>(null);
  const pendingUploadSlotRef = useRef<VoiceSlotId | null>(null);

  useEffect(() => {
    if (voices) setLocalVolume(voices.settings.volume);
  }, [voices?.settings.volume]);

  useEffect(() => {
    if (!open) {
      stopActiveVoice();
      setPlayingSlot(null);
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, onClose]);

  if (!open) return null;

  const settings: VoiceSettings = voices?.settings ?? {
    enabled: true,
    volume: 0.85,
    fallbackTone: true,
    hostFallback: true,
    disabledSlots: [],
  };
  const slots = voices?.slots ?? [];
  const configuredCount = slots.filter(slot => slot.hasFile).length;

  const copyText = async (key: string, text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey(current => (current === key ? null : current)), 1600);
      onNotify("已复制" + label, "success");
    } catch {
      onNotify("复制失败，请手动选中复制");
    }
  };

  const handleToggleSlot = async (slot: VoiceSlotState) => {
    const disabled = new Set(settings.disabledSlots);
    if (slot.enabled) disabled.add(slot.id);
    else disabled.delete(slot.id);
    await onUpdateSettings({ disabledSlots: [...disabled] });
  };

  const handlePreview = async (slot: VoiceSlotState) => {
    if (playingSlot === slot.id) {
      stopActiveVoice();
      setPlayingSlot(null);
      return;
    }
    setPlayingSlot(slot.id);
    try {
      const result = await previewVoiceSlot(slot.id, slot.audioUrl, { ...settings, volume: localVolume });
      if (result.status === "blocked") {
        onNotify("浏览器拦截了播放，请再次点击试听");
      } else if (result.status === "error") {
        onNotify("试听播放失败，请检查音频文件格式是否完整");
      }
    } finally {
      setPlayingSlot(current => (current === slot.id ? null : current));
    }
  };

  const triggerUpload = (slotId: VoiceSlotId) => {
    pendingUploadSlotRef.current = slotId;
    if (uploadInputRef.current) {
      uploadInputRef.current.value = "";
      uploadInputRef.current.click();
    }
  };

  const handleFileChange = async (file: File | undefined) => {
    const slotId = pendingUploadSlotRef.current;
    pendingUploadSlotRef.current = null;
    if (!slotId || !file) return;
    setBusySlot(slotId);
    try {
      await onUploadAudio(slotId, file);
    } finally {
      setBusySlot(current => (current === slotId ? null : current));
    }
  };

  const handleDelete = async (slot: VoiceSlotState) => {
    setBusySlot(slot.id);
    try {
      if (playingSlot === slot.id) {
        stopActiveVoice();
        setPlayingSlot(null);
      }
      await onDeleteAudio(slot.id);
    } finally {
      setBusySlot(current => (current === slot.id ? null : current));
    }
  };

  return createPortal(
    <div className="confirm-backdrop" onMouseDown={onClose}>
      <div
        className="voice-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="voice-modal-title"
        onMouseDown={event => event.stopPropagation()}
      >
        <input
          ref={uploadInputRef}
          type="file"
          accept=".mp3,.wav,.ogg,.m4a,.webm,audio/*"
          className="sr-only"
          onChange={event => void handleFileChange(event.target.files?.[0])}
        />

        <header className="voice-modal-head">
          <div className="voice-modal-title-wrap">
            <span className="voice-modal-icon" data-muted={!settings.enabled || undefined}>
              {settings.enabled ? <Volume2 size={16} /> : <VolumeX size={16} />}
            </span>
            <div>
              <h2 id="voice-modal-title" className="voice-modal-title">
                中台提醒语音槽
              </h2>
              <p className="voice-modal-subtitle">
                已放入 {configuredCount} / {slots.length} 个自定义语音，支持 ElevenLabs 导出的 mp3 / wav / ogg / m4a
              </p>
            </div>
          </div>
          <div className="voice-modal-head-actions">
            <button
              type="button"
              className="icon-btn"
              onClick={() => void onRefresh()}
              disabled={loading}
              title="重新扫描语音目录"
              aria-label="重新扫描语音目录"
            >
              <RefreshCw size={14} className={loading ? "spin" : undefined} />
            </button>
            <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭语音设置">
              <X size={15} />
            </button>
          </div>
        </header>

        <div className="voice-modal-controls">
          <label className="voice-toggle-row">
            <input
              type="checkbox"
              checked={settings.enabled}
              onChange={event => void onUpdateSettings({ enabled: event.target.checked })}
            />
            <span>开启中台结束与审批提醒语音</span>
          </label>

          <div className="voice-volume-row">
            <span className="voice-volume-label">音量</span>
            <input
              type="range"
              min={0}
              max={100}
              step={5}
              value={Math.round(localVolume * 100)}
              aria-label="提醒语音音量"
              onChange={event => setLocalVolume(Number(event.target.value) / 100)}
              onMouseUp={() => void onUpdateSettings({ volume: localVolume })}
              onTouchEnd={() => void onUpdateSettings({ volume: localVolume })}
              onKeyUp={() => void onUpdateSettings({ volume: localVolume })}
            />
            <span className="voice-volume-value mono">{Math.round(localVolume * 100)}%</span>
          </div>

          <div className="voice-options-grid">
            <label className="voice-toggle-row compact">
              <input
                type="checkbox"
                checked={settings.fallbackTone}
                onChange={event => void onUpdateSettings({ fallbackTone: event.target.checked })}
              />
              <span>空槽时播内置轻提示音</span>
            </label>
            <label className="voice-toggle-row compact">
              <input
                type="checkbox"
                checked={settings.hostFallback}
                onChange={event => void onUpdateSettings({ hostFallback: event.target.checked })}
              />
              <span>由本机直接播报自定义语音（推荐，不受浏览器限制）</span>
            </label>
          </div>

          {voices?.directory && (
            <div className="voice-dir-bar">
              <FolderOpen size={13} className="voice-dir-icon" />
              <code className="voice-dir-path" title={voices.directory}>
                {voices.directory}
              </code>
              <button
                type="button"
                className="btn ghost small"
                onClick={() => void copyText("dir", voices.directory, "语音目录路径")}
              >
                {copiedKey === "dir" ? <Check size={12} /> : <Copy size={12} />}
                <span>复制目录</span>
              </button>
            </div>
          )}
        </div>

        <div className="voice-slot-list">
          {slots.map(slot => {
            const isPlaying = playingSlot === slot.id;
            const isBusy = busySlot === slot.id;
            const scriptCopyKey = "script:" + slot.id;
            const fileCopyKey = "file:" + slot.id;
            return (
              <div className="voice-slot-card" key={slot.id} data-disabled={!slot.enabled || undefined}>
                <div className="voice-slot-top">
                  <div className="voice-slot-heading">
                    <span className="voice-slot-label">{slot.label}</span>
                    <span className="voice-slot-badge" data-ready={slot.hasFile || undefined}>
                      {slot.hasFile ? "已就绪" : "待放入"}
                    </span>
                    <button
                      type="button"
                      className="voice-filename-chip mono"
                      title="点击复制槽位文件名"
                      onClick={() => void copyText(fileCopyKey, slot.filename ?? slot.defaultFilename, "槽位文件名")}
                    >
                      <span>{slot.filename ?? slot.defaultFilename}</span>
                      {slot.hasFile && slot.sizeBytes !== null && (
                        <span className="voice-file-size">{formatBytes(slot.sizeBytes)}</span>
                      )}
                      {copiedKey === fileCopyKey ? <Check size={11} /> : <Copy size={11} />}
                    </button>
                  </div>
                  <label className="voice-slot-switch" title={slot.enabled ? "禁用该场景语音" : "启用该场景语音"}>
                    <input
                      type="checkbox"
                      checked={slot.enabled}
                      onChange={() => void handleToggleSlot(slot)}
                    />
                    <span>{slot.enabled ? "启用" : "静音"}</span>
                  </label>
                </div>

                <p className="voice-slot-desc">{slot.description}</p>

                <div className="voice-slot-script">
                  <span className="voice-script-tag">参考台词</span>
                  <span className="voice-script-text">{slot.suggestedScript}</span>
                  <button
                    type="button"
                    className="voice-script-copy"
                    title="复制台词去 ElevenLabs 生成"
                    onClick={() => void copyText(scriptCopyKey, slot.suggestedScript, "参考台词")}
                  >
                    {copiedKey === scriptCopyKey ? <Check size={12} /> : <Copy size={12} />}
                    <span>复制</span>
                  </button>
                </div>

                <div className="voice-slot-actions">
                  <button
                    type="button"
                    className="btn ghost small"
                    onClick={() => void handlePreview(slot)}
                    disabled={isBusy}
                  >
                    {isPlaying ? <Square size={12} /> : <Play size={12} />}
                    <span>{isPlaying ? "停止" : slot.hasFile ? "试听语音" : "试听提示音"}</span>
                  </button>
                  {slot.hasFile && onPlayHostAudio && (
                    <button
                      type="button"
                      className="btn ghost small"
                      onClick={() => void onPlayHostAudio(slot.id)}
                      disabled={isBusy}
                      title="直接通过本机后台服务播报该语音，测试实际到点提醒效果"
                    >
                      <Volume2 size={12} />
                      <span>本机试播</span>
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn ghost small"
                    onClick={() => triggerUpload(slot.id)}
                    disabled={isBusy}
                  >
                    <Upload size={12} />
                    <span>{isBusy ? "处理中..." : slot.hasFile ? "替换音频" : "上传音频"}</span>
                  </button>
                  {slot.hasFile && (
                    <button
                      type="button"
                      className="btn ghost small danger-text"
                      onClick={() => void handleDelete(slot)}
                      disabled={isBusy}
                      title="删除该槽位自定义语音"
                    >
                      <Trash2 size={12} />
                      <span>清除</span>
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>

        <footer className="voice-modal-footer">
          <span className="confirm-hint">
            也可直接把 ElevenLabs 生成的音频按文件名丢进 voices 目录，无需重启即可生效
          </span>
          <button type="button" className="btn primary small" onClick={onClose}>
            完成
          </button>
        </footer>
      </div>
    </div>,
    document.body,
  );
}
