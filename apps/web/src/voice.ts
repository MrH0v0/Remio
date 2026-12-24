import type { VoiceCueEvent, VoiceSettings, VoiceSlotId } from "./types";

const LAST_CUE_STORAGE_KEY = "remio.voice.lastCue";

interface ToneStep {
  freq: number;
  durationMs: number;
  gapMs?: number;
  wave?: OscillatorType;
}

const FALLBACK_TONES: Record<VoiceSlotId, readonly ToneStep[]> = {
  task_ready: [
    { freq: 523.25, durationMs: 110, gapMs: 25, wave: "triangle" },
    { freq: 659.25, durationMs: 110, gapMs: 25, wave: "triangle" },
    { freq: 783.99, durationMs: 190, wave: "triangle" },
  ],
  plan_approval: [
    { freq: 587.33, durationMs: 120, gapMs: 35, wave: "sine" },
    { freq: 880, durationMs: 180, wave: "sine" },
  ],
  human_needed: [
    { freq: 880, durationMs: 110, gapMs: 75, wave: "triangle" },
    { freq: 880, durationMs: 140, wave: "triangle" },
  ],
  task_failed: [
    { freq: 392, durationMs: 150, gapMs: 40, wave: "sine" },
    { freq: 293.66, durationMs: 230, wave: "sine" },
  ],
  nightshift_completed: [
    { freq: 523.25, durationMs: 100, gapMs: 25, wave: "triangle" },
    { freq: 659.25, durationMs: 100, gapMs: 25, wave: "triangle" },
    { freq: 783.99, durationMs: 110, gapMs: 25, wave: "triangle" },
    { freq: 1046.5, durationMs: 220, wave: "triangle" },
  ],
  nightshift_paused: [
    { freq: 440, durationMs: 130, gapMs: 35, wave: "sine" },
    { freq: 349.23, durationMs: 130, gapMs: 35, wave: "sine" },
    { freq: 293.66, durationMs: 220, wave: "sine" },
  ],
  council_completed: [
    { freq: 659.25, durationMs: 120, gapMs: 35, wave: "sine" },
    { freq: 987.77, durationMs: 190, wave: "sine" },
  ],
};

let sharedAudioContext: AudioContext | null = null;
let activeAudio: HTMLAudioElement | null = null;
let queueChain: Promise<void> = Promise.resolve();
const seenCueIds = new Set<string>();

function getAudioContext(): AudioContext | null {
  if (typeof window === "undefined") return null;
  const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return null;
  if (!sharedAudioContext) sharedAudioContext = new Ctor();
  return sharedAudioContext;
}

export function attachVoiceUnlockListeners(): () => void {
  if (typeof window === "undefined") return () => {};
  const unlock = () => {
    const ctx = getAudioContext();
    if (ctx && ctx.state === "suspended") {
      void ctx.resume().catch(() => {});
    }
  };
  window.addEventListener("pointerdown", unlock, { passive: true });
  window.addEventListener("keydown", unlock, { passive: true });
  return () => {
    window.removeEventListener("pointerdown", unlock);
    window.removeEventListener("keydown", unlock);
  };
}

export function stopActiveVoice(): void {
  if (activeAudio) {
    try {
      activeAudio.pause();
      activeAudio.currentTime = 0;
    } catch {
      /* ignore */
    }
    activeAudio = null;
  }
}

async function playFallbackTone(slot: VoiceSlotId, volume: number): Promise<"played" | "blocked" | "unsupported"> {
  const ctx = getAudioContext();
  if (!ctx) return "unsupported";
  if (ctx.state === "suspended") {
    try {
      await ctx.resume();
    } catch {
      return "blocked";
    }
  }
  if (ctx.state !== "running") return "blocked";

  const steps = FALLBACK_TONES[slot];
  const gainLevel = Math.min(0.28, Math.max(0.02, volume * 0.22));
  let offsetSec = ctx.currentTime + 0.01;
  for (const step of steps) {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = step.wave ?? "sine";
    osc.frequency.setValueAtTime(step.freq, offsetSec);
    const durSec = step.durationMs / 1000;
    gain.gain.setValueAtTime(0.0001, offsetSec);
    gain.gain.exponentialRampToValueAtTime(gainLevel, offsetSec + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.0001, offsetSec + durSec);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(offsetSec);
    osc.stop(offsetSec + durSec + 0.02);
    offsetSec += durSec + (step.gapMs ?? 0) / 1000;
  }
  const totalMs = Math.ceil((offsetSec - ctx.currentTime) * 1000) + 40;
  await new Promise(resolve => window.setTimeout(resolve, totalMs));
  return "played";
}

async function playAudioFile(url: string, volume: number): Promise<"played" | "blocked" | "error"> {
  if (typeof Audio === "undefined") return "error";
  stopActiveVoice();
  const audio = new Audio(url);
  audio.volume = Math.min(1, Math.max(0, volume));
  activeAudio = audio;
  try {
    await audio.play();
  } catch (error) {
    if (activeAudio === audio) activeAudio = null;
    if (error instanceof DOMException && error.name === "NotAllowedError") return "blocked";
    return "error";
  }
  await new Promise<void>(resolve => {
    const timer = window.setTimeout(finish, 30_000);
    function finish() {
      window.clearTimeout(timer);
      if (activeAudio === audio) activeAudio = null;
      audio.removeEventListener("ended", finish);
      audio.removeEventListener("error", finish);
      audio.removeEventListener("pause", finish);
      resolve();
    }
    audio.addEventListener("ended", finish);
    audio.addEventListener("error", finish);
    audio.addEventListener("pause", finish);
  });
  return "played";
}

async function claimCueId(cueId: string): Promise<boolean> {
  if (seenCueIds.has(cueId)) return false;
  seenCueIds.add(cueId);
  if (seenCueIds.size > 100) {
    const oldest = seenCueIds.values().next().value;
    if (oldest) seenCueIds.delete(oldest);
  }
  if (typeof document !== "undefined" && document.visibilityState !== "visible") {
    // Let a visible tab win playback first when multiple Remio tabs are open.
    await new Promise(resolve => window.setTimeout(resolve, 90));
  }
  try {
    if (window.localStorage.getItem(LAST_CUE_STORAGE_KEY) === cueId) return false;
    window.localStorage.setItem(LAST_CUE_STORAGE_KEY, cueId);
  } catch {
    /* ignore storage errors */
  }
  return true;
}

export async function previewVoiceSlot(
  slot: VoiceSlotId,
  audioUrl: string | null,
  settings: VoiceSettings,
): Promise<{ status: "played" | "blocked" | "error"; mode: "file" | "tone" }> {
  stopActiveVoice();
  if (audioUrl) {
    const result = await playAudioFile(audioUrl, settings.volume);
    if (result === "played" || result === "blocked") return { status: result, mode: "file" };
  }
  const tone = await playFallbackTone(slot, settings.volume);
  return { status: tone === "played" ? "played" : tone === "blocked" ? "blocked" : "error", mode: "tone" };
}

export function enqueueVoiceCue(
  cue: VoiceCueEvent,
  settings: VoiceSettings,
  onAutoplayBlocked?: (cue: VoiceCueEvent) => void,
): void {
  if (cue.handledByHost) return;
  if (!settings.enabled || settings.disabledSlots.includes(cue.slot)) return;
  queueChain = queueChain.catch(() => {}).then(async () => {
    const claimed = await claimCueId(cue.id);
    if (!claimed) return;
    if (cue.audioUrl) {
      const result = await playAudioFile(cue.audioUrl, settings.volume);
      if (result === "blocked") onAutoplayBlocked?.(cue);
      if (result !== "error") return;
    }
    if (settings.fallbackTone) {
      const tone = await playFallbackTone(cue.slot, settings.volume);
      if (tone === "blocked") onAutoplayBlocked?.(cue);
    }
  });
}
