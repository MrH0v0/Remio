export type StageLayoutMode = "canvas" | "grid" | "row" | "column";
export interface StageSyncMode {
  syncNavigation: boolean;
  syncInteraction: boolean;
}
export type StageColorScheme = "system" | "light" | "dark";
export type StageVisionFilter = "none" | "grayscale" | "protanopia" | "deuteranopia" | "tritanopia" | "achromatopsia";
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
  /** PNG basename written by the Stage server. */
  cropArtifact?: string;
}
export interface StageTarget {
  id: string;
  upstreamUrl: string;
  title: string;
  /** Only present while the owning runtime is serving this target. */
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
export interface AuditIssueGroup {
  totalCount: number;
  samples: string[];
}
export interface PageStyleFingerprint {
  paneId?: string;
  title?: string;
  screenshot?: string;
  viewport?: StageViewport;
  passed?: boolean;
  issues?: Record<string, AuditIssueGroup>;
  headings?: { level: number; text: string }[];
  meta?: Record<string, string>;
  nodesVisited?: number;
  truncated?: boolean;
  backgroundColors?: string[];
  textColors?: string[];
  accentColors?: string[];
  borderRadii?: string[];
  boxShadows?: string[];
  url: string;
  colors: string[];
  fontFamilies: string[];
  fontSizes: string[];
  spacings: string[];
}
export interface StyleDriftItem {
  paneId?: string;
  summary?: string;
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
export interface StageHostAdapter {
  reviseThread?(threadId: string, instruction: string): Promise<void>;
  lockConstitution?(threadId: string, text: string): Promise<void>;
  manageWorktree?(threadId: string): Promise<void>;
}
export interface StageAuditContext {
  session: StageSession;
  artifactDir: string;
  input: Record<string, unknown>;
}
export type StageAuditRunner = (context: StageAuditContext) => Promise<MultiPageAuditReport>;
export interface StageEvent {
  type: `${"session" | "target" | "pane" | "pin" | "reference"}.${"created" | "updated" | "deleted"}`;
  sessionId: string;
  id: string;
}
