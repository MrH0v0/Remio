// Stage wire types mirror apps/server/src/stage/types.ts. The Stage app stays decoupled from the main UI modules.

export type StageLayoutMode = "canvas" | "grid" | "row" | "column";
export type StageColorScheme = "system" | "light" | "dark";
export type StageVisionFilter = "none" | "grayscale" | "protanopia" | "deuteranopia" | "tritanopia" | "achromatopsia";

export interface StageSyncMode {
  syncNavigation: boolean;
  syncInteraction: boolean;
}

export interface StageViewport {
  width: number;
  height: number;
  mobile?: boolean;
  deviceScaleFactor?: number;
}

export interface StageBox extends StageViewport {
  x: number;
  y: number;
}

export interface StagePane {
  id: string;
  targetId: string;
  route?: string;
  isGoldenBaseline?: boolean;
  title: string;
  viewport: StageViewport;
  x: number;
  y: number;
  colorScheme: StageColorScheme;
  visionFilter: StageVisionFilter;
}

export interface StageReferenceCard {
  id: string;
  filename: string;
  contentType: string;
  size: number;
}

export interface VisualPinComment {
  id: string;
  paneId: string;
  bbox: StageBox;
  cssSelector: string;
  elementText: string;
  computedStyles: Record<string, string>;
  sourceHint?: string;
  comment: string;
  status?: "open" | "resolved";
  cropArtifact?: string;
}

export interface StageTarget {
  id: string;
  upstreamUrl: string;
  title: string;
  proxyUrl?: string;
}

export interface StageSession {
  id: string;
  title: string;
  threadId?: string;
  layoutMode: StageLayoutMode;
  syncMode: StageSyncMode;
  createdAt: string;
  updatedAt: string;
  targets: StageTarget[];
  panes: StagePane[];
  pins: VisualPinComment[];
  references: StageReferenceCard[];
}

export interface PageStyleFingerprint {
  url: string;
  colors: string[];
  fontFamilies: string[];
  fontSizes: string[];
  spacings: string[];
}

export interface StyleDriftItem {
  url: string;
  property: string;
  expected: string;
  actual: string;
}

export interface MultiPageAuditReport {
  baselinePaneId?: string;
  pages: PageStyleFingerprint[];
  drift: StyleDriftItem[];
  artifacts: string[];
}

export interface StageCapabilities {
  host: "remio" | "standalone";
  canReviseThread: boolean;
  canLockConstitution: boolean;
  canManageWorktree: boolean;
}

export type StageEventType = `${"session" | "target" | "pane" | "pin" | "reference"}.${"created" | "updated" | "deleted"}`;

export interface StageEvent {
  type: StageEventType;
  sessionId: string;
  id: string;
}

// Client-only state.

export interface DevicePreset {
  id: string;
  label: string;
  width: number;
  height: number;
}

export const DEVICE_PRESETS: readonly DevicePreset[] = [
  { id: "desktop", label: "Desktop", width: 1440, height: 900 },
  { id: "laptop", label: "Laptop", width: 1280, height: 800 },
  { id: "tablet", label: "Tablet", width: 768, height: 1024 },
  { id: "mobile", label: "Mobile", width: 390, height: 844 },
];

export type ProbeErrorKind = "console" | "error" | "unhandledrejection" | "fetch" | "xhr";

export interface ProbeErrorSample {
  kind: ProbeErrorKind;
  status?: number;
  at: number;
}

/** Errors grouped by kind. Totals stay exact while samples are capped per kind. */
export interface PaneTelemetry {
  total: number;
  byKind: Partial<Record<ProbeErrorKind, { count: number; samples: ProbeErrorSample[] }>>;
}

export interface PinDraft {
  paneId: string;
  bbox: StageBox;
  cssSelector: string;
  elementText: string;
  computedStyles: Record<string, string>;
  sourceHint?: string;
}

export type AuditState =
  | { status: "idle" }
  | { status: "running" }
  | { status: "unavailable"; message: string }
  | { status: "error"; message: string }
  | { status: "ready"; report: MultiPageAuditReport; at: number };
