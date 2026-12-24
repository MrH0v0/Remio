import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { renameWithRetry } from "./files.ts";
import type { RemioStore, StoreChangeEvent } from "./store.ts";
import type {
  CouncilStatus,
  NightShiftStatus,
  ThreadStatus,
  VoiceCueEvent,
  VoiceSettings,
  VoiceSlotId,
  VoiceSlotMeta,
  VoiceSlotState,
  VoicesStateResponse,
} from "./types.ts";

export const VOICE_SLOTS: readonly VoiceSlotMeta[] = [
  {
    id: "task_ready",
    label: "任务完成待合并",
    description: "单任务通过验收与红队复审，进入待合并状态",
    suggestedScript: "任务已完成，请确认合并。",
    defaultFilename: "task_ready.mp3",
  },
  {
    id: "plan_approval",
    label: "方案待审批",
    description: "单任务或过夜队列完成规划，等待你确认后开干",
    suggestedScript: "计划已生成，请审批。",
    defaultFilename: "plan_approval.mp3",
  },
  {
    id: "human_needed",
    label: "需人工介入",
    description: "单任务卡住或缺少关键信息，等待你回答卡片或补充验收命令",
    suggestedScript: "任务需要你的确认。",
    defaultFilename: "human_needed.mp3",
  },
  {
    id: "task_failed",
    label: "任务 / 刺探失败",
    description: "单任务异常失败（不含手动取消）或只读刺探失败",
    suggestedScript: "任务执行失败，请查看详情。",
    defaultFilename: "task_failed.mp3",
  },
  {
    id: "nightshift_completed",
    label: "过夜长跑完成",
    description: "过夜队列全部执行结束，晨间战报已生成",
    suggestedScript: "过夜任务已完成，请查看报告。",
    defaultFilename: "nightshift_completed.mp3",
  },
  {
    id: "nightshift_paused",
    label: "过夜长跑熔断 / 异常",
    description: "过夜队列触发熔断、超时暂停（不含手动暂停）或异常失败",
    suggestedScript: "过夜任务已暂停，请检查。",
    defaultFilename: "nightshift_paused.mp3",
  },
  {
    id: "council_completed",
    label: "只读刺探完成",
    description: "双模型只读刺探完成，综合建议已输出",
    suggestedScript: "只读分析已完成。",
    defaultFilename: "council_completed.mp3",
  },
] as const;

const SLOT_IDS = new Set<string>(VOICE_SLOTS.map(slot => slot.id));

export const SUPPORTED_AUDIO_EXTENSIONS = [".mp3", ".wav", ".ogg", ".m4a", ".webm"] as const;

const AUDIO_MIME_BY_EXT: Record<string, string> = {
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".m4a": "audio/mp4",
  ".webm": "audio/webm",
};

const AUDIO_EXT_BY_MIME: Record<string, string> = {
  "audio/mpeg": ".mp3",
  "audio/mp3": ".mp3",
  "audio/wav": ".wav",
  "audio/wave": ".wav",
  "audio/x-wav": ".wav",
  "audio/ogg": ".ogg",
  "audio/mp4": ".m4a",
  "audio/x-m4a": ".m4a",
  "audio/m4a": ".m4a",
  "audio/webm": ".webm",
};

export const MAX_VOICE_UPLOAD_BYTES = 10 * 1024 * 1024;

export const DEFAULT_VOICE_SETTINGS: VoiceSettings = {
  enabled: true,
  volume: 0.85,
  fallbackTone: true,
  hostFallback: true,
  disabledSlots: [],
};

export function isVoiceSlotId(value: string): value is VoiceSlotId {
  return SLOT_IDS.has(value);
}

export function resolveUploadExtension(filename?: string, contentType?: string): string | null {
  if (filename) {
    const ext = path.extname(filename.trim()).toLowerCase();
    if (ext in AUDIO_MIME_BY_EXT) return ext;
  }
  if (contentType) {
    const bare = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
    if (bare in AUDIO_EXT_BY_MIME) return AUDIO_EXT_BY_MIME[bare];
  }
  return null;
}

export interface ResolvedVoiceFile {
  filePath: string;
  filename: string;
  ext: string;
  mime: string;
  sizeBytes: number;
  mtimeMs: number;
  updatedAt: string;
}

export interface VoiceManagerOptions {
  dir?: string;
  playHostFile?: (filePath: string, volume: number) => void;
}

function normalizeSettings(raw: unknown): VoiceSettings {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ...DEFAULT_VOICE_SETTINGS, disabledSlots: [] };
  const record = raw as Record<string, unknown>;
  const enabled = typeof record.enabled === "boolean" ? record.enabled : DEFAULT_VOICE_SETTINGS.enabled;
  const rawVolume = typeof record.volume === "number" && Number.isFinite(record.volume) ? record.volume : DEFAULT_VOICE_SETTINGS.volume;
  const volume = Math.min(1, Math.max(0, Math.round(rawVolume * 100) / 100));
  const fallbackTone = typeof record.fallbackTone === "boolean" ? record.fallbackTone : DEFAULT_VOICE_SETTINGS.fallbackTone;
  const hostFallback = typeof record.hostFallback === "boolean" ? record.hostFallback : DEFAULT_VOICE_SETTINGS.hostFallback;
  const disabledSlots = Array.isArray(record.disabledSlots)
    ? [...new Set(record.disabledSlots.filter((item): item is VoiceSlotId => typeof item === "string" && isVoiceSlotId(item)))]
    : [];
  return { enabled, volume, fallbackTone, hostFallback, disabledSlots };
}

export function createWindowsHostVoicePlayer(): (filePath: string, volume: number) => void {
  const script = [
    "Add-Type -AssemblyName PresentationCore",
    "$p = New-Object System.Windows.Media.MediaPlayer",
    "$p.Volume = [double]$env:REMIO_VOICE_VOLUME",
    "$p.Open([Uri]::new($env:REMIO_VOICE_FILE))",
    "$deadline = [DateTime]::UtcNow.AddSeconds(3)",
    "while (-not $p.NaturalDuration.HasTimeSpan -and [DateTime]::UtcNow -lt $deadline) { Start-Sleep -Milliseconds 50 }",
    "$p.Play()",
    "$ms = if ($p.NaturalDuration.HasTimeSpan) { [Math]::Min(20000, [int]$p.NaturalDuration.TimeSpan.TotalMilliseconds + 250) } else { 3000 }",
    "Start-Sleep -Milliseconds $ms",
    "$p.Close()",
  ].join("; ");

  let queue: Promise<void> = Promise.resolve();

  return (filePath: string, volume: number) => {
    if (process.platform !== "win32" || !existsSync(filePath)) return;
    const clamped = Math.min(1, Math.max(0, Number.isFinite(volume) ? volume : 0.85));
    const resolved = path.resolve(filePath);
    queue = queue.catch(() => {}).then(() => new Promise<void>(resolve => {
      const child = execFile(
        "powershell.exe",
        ["-NoLogo", "-NoProfile", "-WindowStyle", "Hidden", "-STA", "-Command", script],
        {
          windowsHide: true,
          timeout: 25_000,
          env: { ...process.env, REMIO_VOICE_FILE: resolved, REMIO_VOICE_VOLUME: String(clamped) },
        },
        (error, _stdout, stderr) => {
          if (error) {
            console.warn("[remio] 本机语音播报失败：", error.message, stderr?.trim() || "");
          }
          resolve();
        },
      );
      child.unref();
    }));
  };
}

export class VoiceManager {
  private readonly dir: string;
  private readonly playHostFile?: (filePath: string, volume: number) => void;

  constructor(options: VoiceManagerOptions = {}) {
    this.dir = path.resolve(options.dir ?? process.env.REMIO_VOICES_DIR ?? path.join(process.cwd(), "voices"));
    this.playHostFile = options.playHostFile;
  }

  getDirectory(): string {
    return this.dir;
  }

  private get settingsPath(): string {
    return path.join(this.dir, "settings.json");
  }

  getSettings(): VoiceSettings {
    if (!existsSync(this.settingsPath)) return { ...DEFAULT_VOICE_SETTINGS, disabledSlots: [] };
    try {
      return normalizeSettings(JSON.parse(readFileSync(this.settingsPath, "utf8")));
    } catch {
      return { ...DEFAULT_VOICE_SETTINGS, disabledSlots: [] };
    }
  }

  updateSettings(patch: Record<string, unknown>): VoiceSettings {
    const current = this.getSettings();
    const next: Record<string, unknown> = { ...current };
    if ("enabled" in patch) {
      if (typeof patch.enabled !== "boolean") throw new Error("Invalid enabled");
      next.enabled = patch.enabled;
    }
    if ("volume" in patch) {
      if (typeof patch.volume !== "number" || !Number.isFinite(patch.volume) || patch.volume < 0 || patch.volume > 1) {
        throw new Error("Invalid volume");
      }
      next.volume = patch.volume;
    }
    if ("fallbackTone" in patch) {
      if (typeof patch.fallbackTone !== "boolean") throw new Error("Invalid fallbackTone");
      next.fallbackTone = patch.fallbackTone;
    }
    if ("hostFallback" in patch) {
      if (typeof patch.hostFallback !== "boolean") throw new Error("Invalid hostFallback");
      next.hostFallback = patch.hostFallback;
    }
    if ("disabledSlots" in patch) {
      if (!Array.isArray(patch.disabledSlots) || !patch.disabledSlots.every(item => typeof item === "string" && isVoiceSlotId(item))) {
        throw new Error("Invalid disabledSlots");
      }
      next.disabledSlots = patch.disabledSlots;
    }
    const normalized = normalizeSettings(next);
    mkdirSync(this.dir, { recursive: true });
    const temp = this.settingsPath + "." + process.pid + "." + randomUUID() + ".tmp";
    writeFileSync(temp, JSON.stringify(normalized, null, 2) + "\n", "utf8");
    renameWithRetry(temp, this.settingsPath);
    return normalized;
  }

  resolveSlotFile(slotId: string): ResolvedVoiceFile | null {
    if (!isVoiceSlotId(slotId)) return null;
    for (const ext of SUPPORTED_AUDIO_EXTENSIONS) {
      const filename = slotId + ext;
      const filePath = path.join(this.dir, filename);
      const stat = statSync(filePath, { throwIfNoEntry: false });
      if (stat?.isFile() && stat.size > 0) {
        return {
          filePath,
          filename,
          ext,
          mime: AUDIO_MIME_BY_EXT[ext],
          sizeBytes: stat.size,
          mtimeMs: stat.mtimeMs,
          updatedAt: stat.mtime.toISOString(),
        };
      }
    }
    return null;
  }

  getAudioUrl(slotId: VoiceSlotId): string | null {
    const file = this.resolveSlotFile(slotId);
    if (!file) return null;
    return "/api/voices/" + slotId + "/audio?v=" + Math.floor(file.mtimeMs);
  }

  listSlots(settings = this.getSettings()): VoiceSlotState[] {
    const disabled = new Set(settings.disabledSlots);
    return VOICE_SLOTS.map(meta => {
      const file = this.resolveSlotFile(meta.id);
      return {
        ...meta,
        enabled: !disabled.has(meta.id),
        hasFile: Boolean(file),
        filename: file?.filename ?? null,
        sizeBytes: file?.sizeBytes ?? null,
        updatedAt: file?.updatedAt ?? null,
        audioUrl: file ? "/api/voices/" + meta.id + "/audio?v=" + Math.floor(file.mtimeMs) : null,
      };
    });
  }

  getState(): VoicesStateResponse {
    const settings = this.getSettings();
    return {
      directory: this.dir,
      supportedExtensions: [...SUPPORTED_AUDIO_EXTENSIONS],
      settings,
      slots: this.listSlots(settings),
    };
  }

  saveSlotAudio(slotId: string, bytes: Buffer, ext: string): VoiceSlotState {
    if (!isVoiceSlotId(slotId)) throw new Error("未知语音槽：" + slotId);
    const normalizedExt = ext.toLowerCase();
    if (!(normalizedExt in AUDIO_MIME_BY_EXT)) {
      throw new Error("不支持的音频格式，请使用 " + SUPPORTED_AUDIO_EXTENSIONS.join(" / "));
    }
    if (!bytes.length) throw new Error("音频文件为空");
    if (bytes.length > MAX_VOICE_UPLOAD_BYTES) throw new Error("音频文件不能超过 10 MB");
    mkdirSync(this.dir, { recursive: true });
    for (const candidate of SUPPORTED_AUDIO_EXTENSIONS) {
      if (candidate !== normalizedExt) {
        rmSync(path.join(this.dir, slotId + candidate), { force: true });
      }
    }
    const target = path.join(this.dir, slotId + normalizedExt);
    const temp = target + "." + process.pid + "." + randomUUID() + ".tmp";
    writeFileSync(temp, bytes);
    renameWithRetry(temp, target);
    return this.listSlots().find(slot => slot.id === slotId)!;
  }

  deleteSlotAudio(slotId: string): VoiceSlotState {
    if (!isVoiceSlotId(slotId)) throw new Error("未知语音槽：" + slotId);
    for (const ext of SUPPORTED_AUDIO_EXTENSIONS) {
      rmSync(path.join(this.dir, slotId + ext), { force: true });
    }
    return this.listSlots().find(slot => slot.id === slotId)!;
  }

  shouldPlaySlot(slotId: VoiceSlotId, settings = this.getSettings()): boolean {
    return settings.enabled && !settings.disabledSlots.includes(slotId);
  }

  playOnHost(slotId: VoiceSlotId, options: { force?: boolean } = {}): boolean {
    if (!this.playHostFile) return false;
    const settings = this.getSettings();
    if (!options.force && (!settings.hostFallback || !this.shouldPlaySlot(slotId, settings))) return false;
    const file = this.resolveSlotFile(slotId);
    if (!file) return false;
    this.playHostFile(file.filePath, settings.volume);
    return true;
  }
}

export function attachVoiceCueWatcher(
  store: RemioStore,
  voices: VoiceManager,
  _getSseClientCount?: () => number,
): () => void {
  const threadStatuses = new Map<string, ThreadStatus>(
    store.listThreads().map(thread => [thread.id, thread.status]),
  );
  const nightShiftStatuses = new Map<string, NightShiftStatus>(
    store.listNightShifts().map(shift => [shift.id, shift.status]),
  );
  const councilStatuses = new Map<string, CouncilStatus>(
    store.listCouncils().map(council => [council.id, council.status]),
  );

  function emitCue(
    slot: VoiceSlotId,
    entityKind: VoiceCueEvent["entityKind"],
    entityId: string,
    title: string,
  ) {
    // Prefer host playback when enabled and a custom audio file exists so browser
    // autoplay policies and background tab throttling never silence local reminders.
    const handledByHost = voices.playOnHost(slot);
    const cue: VoiceCueEvent = {
      id: randomUUID(),
      slot,
      entityKind,
      entityId,
      title,
      audioUrl: voices.getAudioUrl(slot),
      handledByHost,
      at: new Date().toISOString(),
    };
    store.notifyVoiceCue(cue);
  }

  const handleEvent = (event: StoreChangeEvent) => {
    switch (event.type) {
      case "thread.deleted":
        threadStatuses.delete(event.threadId);
        return;
      case "nightshift.deleted":
        nightShiftStatuses.delete(event.nightShiftId);
        return;
      case "council_deleted":
        councilStatuses.delete(event.councilId);
        return;
      case "thread.updated": {
        const { thread } = event;
        const prev = threadStatuses.get(thread.id);
        threadStatuses.set(thread.id, thread.status);
        if (thread.nightShiftId || prev === thread.status) return;
        if (thread.status === "ready_to_merge") {
          emitCue("task_ready", "thread", thread.id, thread.title || thread.prompt);
        } else if (thread.status === "awaiting_approval" && prev !== undefined) {
          emitCue("plan_approval", "thread", thread.id, thread.title || thread.prompt);
        } else if (thread.status === "blocked_on_human") {
          emitCue("human_needed", "thread", thread.id, thread.title || thread.prompt);
        } else if (thread.status === "failed" && thread.error !== "用户已取消线程" && prev !== undefined) {
          emitCue("task_failed", "thread", thread.id, thread.title || thread.prompt);
        }
        return;
      }
      case "nightshift.updated": {
        const { nightShift } = event;
        const prev = nightShiftStatuses.get(nightShift.id);
        nightShiftStatuses.set(nightShift.id, nightShift.status);
        if (prev === nightShift.status) return;
        if (nightShift.status === "awaiting_approval" && prev === "planning") {
          emitCue("plan_approval", "night_shift", nightShift.id, nightShift.title);
        } else if (nightShift.status === "completed" && prev !== undefined) {
          emitCue("nightshift_completed", "night_shift", nightShift.id, nightShift.title);
        } else if (
          ((nightShift.status === "paused" && nightShift.pauseReason !== "已手动暂停") || nightShift.status === "failed") &&
          prev !== undefined
        ) {
          emitCue("nightshift_paused", "night_shift", nightShift.id, nightShift.title);
        }
        return;
      }
      case "council_updated": {
        const { council } = event;
        const prev = councilStatuses.get(council.id);
        councilStatuses.set(council.id, council.status);
        if (prev === council.status) return;
        if (council.status === "completed" && prev === "running") {
          emitCue("council_completed", "council", council.id, council.title);
        } else if (council.status === "failed" && prev === "running") {
          emitCue("task_failed", "council", council.id, council.title);
        }
        return;
      }
      default:
        return;
    }
  };

  return store.subscribe(handleEvent);
}
