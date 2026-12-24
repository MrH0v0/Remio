export type CouncilStatus = "running" | "completed" | "failed";
export type CouncilAgentRole = "scout" | "skeptic";

export interface CouncilEntry {
  agent: "gemini-neon" | "codex-astra";
  role: CouncilAgentRole;
  round: 1 | 2;
  content: string;
  falsifiableCheck?: string;
  elapsedMs?: number;
  error?: string | null;
}

export interface CouncilFeedback {
  decisionImpact: "changed" | "unchanged";
  readingValue: "worthwhile" | "too_verbose";
  note?: string;
  updatedAt: string;
}

export interface CouncilRecord {
  id: string;
  projectId: string;
  title: string;
  question: string;
  status: CouncilStatus;
  evidenceSummary: string;
  round1: CouncilEntry[];
  round2: CouncilEntry[];
  synthesis: string | null;
  promotedThreadId?: string | null;
  promotedNightShiftId?: string | null;
  feedback?: CouncilFeedback | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
}

export interface CreateCouncilInput {
  projectPath: string;
  question: string;
  title?: string;
  createDirIfMissing?: boolean;
  initGitIfMissing?: boolean;
}

export interface PromoteCouncilInput {
  kind: "thread" | "night_shift";
  title?: string;
  prompt?: string;
  modelPreference?: ModelPreference;
}

export type AgentId =
  | "gemini-neon"
  | "gemini-carbon"
  | "codex-astra"
  | "codex-astra-xhigh"
  | "codex-astra-max"
  | "codex-sol"
  | "claude-opus"
  | "claude-fable";

export type WorkerAgentId = Exclude<AgentId, "gemini-neon">;

export type ReviewAgentId = "gemini-neon" | "codex-astra-max";

export type WorkspaceMode = "worktree" | "local";

export type ExecutionMode = "approve-plan" | "auto";

export type ModelPreference = "auto" | AgentId;

export type ThreadStatus =
  | "queued"
  | "planning"
  | "awaiting_approval"
  | "executing"
  | "supervising"
  | "blocked_on_human"
  | "verifying"
  | "reviewing"
  | "ready_to_merge"
  | "merged"
  | "discarded"
  | "failed";

export interface Mandate {
  summary: string;
  goals: string[];
  targetFiles: string[];
  workerAgent: WorkerAgentId;
  handoffAgent?: WorkerAgentId;
  handoffPrompt?: string;
  needsCarbonScan?: boolean;
  nonGoals: string[];
  doneChecks: string[];
  verifyCommand?: string;
  requiresBrowserProof?: boolean;
}

export interface SiteSnapshot {
  capturedAt: string;
  round: number;
  workerAgent: AgentId;
  workerOutputTail: string;
  isGitRepo: boolean;
  branch: string | null;
  gitStatusShort: string;
  diffStat: string;
  diffPatchPreview: string;
  changedFiles: string[];
  verifyCommand: string | null;
  verifyExitCode: number | null;
  verifyOutputTail: string;
}

export interface HumanQuestion {
  title: string;
  text: string;
  options: string[];
  verifyChoiceIndex?: number;
}

export type SupervisorAction =
  | "continue"
  | "steer"
  | "switch_agent"
  | "ask_human"
  | "proceed_verify";

export interface SupervisorDecision {
  action: SupervisorAction;
  reason: string;
  nextPrompt?: string;
  nextAgent?: WorkerAgentId;
  humanQuestion?: HumanQuestion;
}

export interface ReviewFinding {
  level: "blocking" | "suggestion";
  verifyCheckIndex?: number;
  file?: string;
  title: string;
  detail: string;
}

export interface ProofArtifact {
  kind: "log" | "screenshot" | "report";
  label: string;
  path: string;
  createdAt: string;
}

export interface DoneCheckResult {
  index: number;
  check?: string;
  passed: boolean;
  evidence: string;
  proofRefs?: string[];
}

export interface ReviewResult {
  passed: boolean;
  humanSummary: string;
  findings: ReviewFinding[];
  doneCheckResults?: DoneCheckResult[];
  retryPrompt?: string;
}

export interface WorktreeFileDiff {
  path: string;
  status: "added" | "modified" | "deleted" | "renamed" | "untracked";
  additions: number;
  deletions: number;
  patch: string;
}

export interface DiffReviewComment {
  file: string;
  line: number;
  side: "new" | "old";
  codeSnippet?: string;
  comment: string;
}

export interface WorktreeDiffSummary {
  baseBranch: string;
  headBranch: string;
  files: WorktreeFileDiff[];
  totalAdditions: number;
  totalDeletions: number;
}

export interface InterventionContext {
  worktreePath?: string;
  branchName?: string;
  changedFiles?: string[];
  reason?: string;
  recoveryCommand?: string;
}

export interface HubStatus {
  state: string;
  runId?: number;
  retryCount?: number;
  message?: string;
  updatedAt: string;
}

export interface PostMergeNotice {
  webRebuilt?: boolean;
  webBuildError?: string;
  serverRestartRequired?: boolean;
  message: string;
}

export type ResumeTarget = "auto" | "verifying" | "executing";

export type DirtyMergeStrategy = "reject" | "stash_pop" | "precommit";

export interface MergePreflightResult {
  isDirty: boolean;
  dirtyTrackedFiles: string[];
  untrackedFiles: string[];
  currentBranch: string | null;
  baseBranch: string;
  branchName: string;
  overlappingFiles: string[];
  externallyMerged: boolean;
  canMergeDirectly: boolean;
  canAutoStashMerge: boolean;
  canPreCommitMerge: boolean;
  message: string;
}

export type TimelineKind =
  | "info"
  | "mandate"
  | "worker_round"
  | "supervisor"
  | "verify"
  | "review"
  | "human_card"
  | "error";

export interface TimelineEvent {
  postMergeNotice?: PostMergeNotice;
  interventionContext?: InterventionContext;
  id: string;
  at: string;
  stage: ThreadStatus;
  kind: TimelineKind;
  actor: string;
  title: string;
  summary: string;
  detail?: string;
  autoloopRunId?: number;
  autoloopCardId?: number;
}

export interface ProjectRecord {
  id: string;
  name: string;
  path: string;
  isGitRepo: boolean;
  defaultBranch: string | null;
  createdAt: string;
  lastUsedAt: string;
}

export interface PendingDecisionCard {
  interventionContext?: InterventionContext;
  cardId: number;
  kind: "approval" | "human_question" | "merge_confirm";
  options: string[];
  missingVerifyCommand?: boolean;
  resumeStage?: "planning" | "executing" | "supervising" | "reviewing";
  createdAt: string;
}

export interface CostAlertRecord {
  at: string;
  runId?: number;
  agent: WorkerAgentId;
  kind: "budget_soft_limit" | "cache_drop";
  estimatedUsd?: number;
  cacheHitPct?: number;
  cacheWriteTokens?: number;
  message: string;
}

export interface ThreadRecord {
  id: string;
  projectId: string;
  title: string;
  prompt: string;
  workspaceMode: WorkspaceMode;
  mainWorkspaceWarning?: string | null;
  externallyMerged?: boolean;
  executionMode: ExecutionMode;
  modelPreference: ModelPreference;
  reviewAgent?: ReviewAgentId;
  status: ThreadStatus;
  interruptedStage?: "queued" | "planning" | "executing" | "supervising" | "verifying" | "reviewing";
  nightShiftId?: string;
  nightShiftItemId?: string;
  workdir: string;
  referenceDirs?: string[];
  branchName: string | null;
  baseBranch: string | null;
  activeAgent: AgentId | null;
  handoffCompleted?: boolean;
  costAlerts?: CostAlertRecord[];
  neonSessionReady?: boolean;
  autoloopRuleName: string | null;
  hubStatus?: HubStatus | null;
  pendingCardId: number | null;
  pendingDecision?: PendingDecisionCard | null;
  mandate: Mandate | null;
  carbonNotes: string | null;
  rounds: number;
  maxRounds: number;
  lastSnapshot: SiteSnapshot | null;
  lastReview: ReviewResult | null;
  proofArtifacts: ProofArtifact[];
  timeline: TimelineEvent[];
  createdAt: string;
  updatedAt: string;
  error: string | null;
}

export interface CreateThreadInput {
  projectPath: string;
  createDirIfMissing?: boolean;
  initGitIfMissing?: boolean;
  title?: string;
  prompt: string;
  workspaceMode?: WorkspaceMode;
  executionMode?: ExecutionMode;
  modelPreference?: ModelPreference;
  reviewAgent?: ReviewAgentId;
  referenceDirs?: string[];
}

export interface AutoloopHealth {
  connected: boolean;
  commit?: string;
  error?: string;
}

export interface HealthResponse {
  ok: boolean;
  name: string;
  autoloop: AutoloopHealth;
}

export interface AutoloopStateSnapshot {
  seq: number;
  totals?: Record<string, unknown>;
  cards: Record<string, unknown>[];
  recentCards?: Record<string, unknown>[];
  agents: Record<string, unknown>[];
  channels?: Record<string, unknown>[];
  runs: Record<string, unknown>[];
  spending?: Record<string, unknown>;
  now?: string;
  timezone?: string;
}

export interface AutoloopStateResponse {
  connected: boolean;
  state?: AutoloopStateSnapshot;
  error?: string;
}

export interface MergeResult {
  merged: boolean;
  commitHash: string | null;
  conflictFiles: string[];
  message: string;
}

export interface MergeResponse {
  thread: ThreadRecord;
  merge: MergeResult;
  postMergeNotice?: PostMergeNotice;
}

export interface PruneFailedResult {
  removedCount: number;
  removedIds: string[];
}

export type AutoloopCardAnswer = { choice?: number; text?: string };
export type HumanBlockAnswer = AutoloopCardAnswer & { referenceDirs?: string[]; verifyCommand?: string };

export interface CardExplanation {
  plainSummary: string;
  actionHint: string;
  plainOptions?: string[];
  recommendedOption?: number | null;
  recommendedReason?: string;
  model: string;
  cached: boolean;
}

export type NightShiftStatus =
  | "planning"
  | "awaiting_approval"
  | "running"
  | "paused"
  | "completed"
  | "merged"
  | "discarded"
  | "failed";

export type NightShiftItemStatus = "pending" | "running" | "completed" | "merge_conflict" | "failed" | "skipped";

export interface NightShiftItem {
  retryTargetStage?: ResumeTarget;
  reconcileBranch?: string;
  reconcileSourceThreadId?: string;
  reconcileError?: string;
  id: string;
  dependsOn?: string[];
  touchedAreas?: string[];
  firstPass?: boolean;
  title: string;
  prompt: string;
  modelPreference: ModelPreference;
  status: NightShiftItemStatus;
  threadId: string | null;
  commitHash: string | null;
  summary: string | null;
  error: string | null;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface NightShiftRecord {
  postMergeNotice?: PostMergeNotice;
  id: string;
  projectId: string;
  title: string;
  goal: string;
  baseBranch: string;
  integrationBranch: string;
  integrationWorkdir: string;
  autoStart: boolean;
  modelPreference: ModelPreference;
  reviewAgent?: ReviewAgentId;
  maxItems: number;
  maxConcurrency?: number;
  peakConcurrency?: number;
  maxHours: number;
  deadlineAt: string | null;
  maxConsecutiveFailures: number;
  consecutiveFailures: number;
  status: NightShiftStatus;
  pauseReason: string | null;
  currentItemIndex: number | null;
  items: NightShiftItem[];
  reportPath: string | null;
  morningSummary: string | null;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  error: string | null;
}

export interface NightShiftItemDraft {
  id?: string;
  dependsOn?: string[];
  touchedAreas?: string[];
  title?: string;
  prompt: string;
  modelPreference?: ModelPreference;
}

export interface CreateNightShiftInput {
  projectPath: string;
  createDirIfMissing?: boolean;
  initGitIfMissing?: boolean;
  title?: string;
  goal: string;
  items?: NightShiftItemDraft[];
  autoStart?: boolean;
  modelPreference?: ModelPreference;
  reviewAgent?: ReviewAgentId;
  maxItems?: number;
  maxConcurrency?: number;
  peakConcurrency?: number;
  maxHours?: number;
  maxConsecutiveFailures?: number;
}

export interface UpdateNightShiftInput {
  maxConcurrency?: number;
  peakConcurrency?: number;
  title?: string;
  items?: (NightShiftItemDraft & { status?: NightShiftItemStatus })[];
  maxHours?: number;
  maxConsecutiveFailures?: number;
}

export interface NightShiftMergeResponse {
  nightShift: NightShiftRecord;
  merge: MergeResult;
  postMergeNotice?: PostMergeNotice;
}

export interface NightShiftReportResponse {
  report: string;
  reportPath: string | null;
}

export type ProviderId = "openai" | "google" | "anthropic" | "other";

export interface UsageSummaryMetrics {
  runs: number;
  uncachedInputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cacheHitRate: number;
  apiCostUsd: number;
  directApiCostUsd: number;
  subscriptionApiValueUsd: number;
  avgCostPerRunUsd: number;
}

export interface ProviderUsageRow {
  provider: ProviderId;
  label: string;
  runs: number;
  uncachedInputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cacheHitRate: number;
  apiCostUsd: number;
  directApiCostUsd: number;
  subscriptionApiValueUsd: number;
  costShare: number;
  billingChannel: "API 实报" | "订阅等价" | "混合口径";
}

export interface AgentUsageRow {
  agentId: string;
  label: string;
  model: string;
  provider: ProviderId;
  providerLabel: string;
  online: boolean;
  runs: number;
  uncachedInputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cacheHitRate: number;
  apiCostUsd: number;
  costShare: number;
  avgCostPerRunUsd: number;
  costSource: "reported" | "estimated" | "mixed";
  pricing: {
    inputPerM: number;
    cachedPerM: number;
    outputPerM: number;
  };
}

export interface DailyUsagePoint {
  date: string;
  label: string;
  runs: number;
  totalTokens: number;
  apiCostUsd: number;
  byProvider: Record<ProviderId, number>;
}

export interface TopTaskUsageRow {
  key: string;
  title: string;
  subtitle: string;
  threadId: string | null;
  runs: number;
  totalTokens: number;
  apiCostUsd: number;
  costShare: number;
}

export interface UsageWindowReport {
  summary: UsageSummaryMetrics;
  byProvider: ProviderUsageRow[];
  byAgent: AgentUsageRow[];
  topTasks: TopTaskUsageRow[];
}

export interface PricingCatalogEntry {
  agentId: string;
  label: string;
  model: string;
  provider: ProviderId;
  providerLabel: string;
  inputPerM: number;
  cachedPerM: number;
  outputPerM: number;
  pricingNote: string;
}

export interface UsageAnalyticsResponse {
  connected: boolean;
  generatedAt: string;
  timezone: string;
  totalRunsAnalyzed: number;
  truncatedHistory: boolean;
  windows: {
    today: UsageWindowReport;
    week: UsageWindowReport;
    all: UsageWindowReport;
  };
  daily: DailyUsagePoint[];
  pricingCatalog: PricingCatalogEntry[];
  error?: string;
}

export interface NightShiftItemExplanation {
  oneLiner: string;
  userImpact: string[];
  acceptancePlain: string;
  caution?: string;
  model: string;
  cached: boolean;
  promptHash: string;
}

export interface NightShiftItemRewriteProposal {
  title: string;
  prompt: string;
  changeSummary: string[];
  plainPreview: string;
  model: string;
}

export type VoiceSlotId =
  | "task_ready"
  | "plan_approval"
  | "human_needed"
  | "task_failed"
  | "nightshift_completed"
  | "nightshift_paused"
  | "council_completed";

export interface VoiceSettings {
  enabled: boolean;
  volume: number;
  fallbackTone: boolean;
  hostFallback: boolean;
  disabledSlots: VoiceSlotId[];
}

export interface VoiceSlotState {
  id: VoiceSlotId;
  label: string;
  description: string;
  suggestedScript: string;
  defaultFilename: string;
  enabled: boolean;
  hasFile: boolean;
  filename: string | null;
  sizeBytes: number | null;
  updatedAt: string | null;
  audioUrl: string | null;
}

export interface VoicesStateResponse {
  directory: string;
  supportedExtensions: string[];
  settings: VoiceSettings;
  slots: VoiceSlotState[];
}

export interface VoiceCueEvent {
  id: string;
  slot: VoiceSlotId;
  entityKind: "thread" | "night_shift" | "council";
  entityId: string;
  title: string;
  audioUrl: string | null;
  handledByHost?: boolean;
  at: string;
}
