import type { StatuslineConfig, WidgetConfig, WidgetType } from '../config/schema.js';
import type { RenderedSegment } from '../render/ir.js';
import type { IconSet, ThemePalette } from '../render/themes.js';

export const HARNESS_IDS = ['claude', 'agy', 'grok', 'codex', 'pi', 'generic'] as const;
export type HarnessId = (typeof HARNESS_IDS)[number];

export const PRIMARY_HARNESS_IDS = ['claude', 'agy', 'grok', 'codex', 'pi'] as const;
export type PrimaryHarnessId = (typeof PRIMARY_HARNESS_IDS)[number];

export type HarnessProtocol = 'stdin-ansi' | 'mcp-ui-tree';
export type HarnessCommandMode = 'global' | 'npx' | 'local';

export interface QuotaBucket {
  label?: string;
  /** Usage percentage (typically 0..100, though Codex overage limits may exceed 100). */
  usedPercent: number;
  /** Optional remaining percentage 0..100. */
  remainingPercent?: number;
  /** Reset timestamp (epoch ms) or formatted reset string. */
  resetsAt?: number | string;
  /** Rolling quota window length in seconds (e.g. 18000 for 5h, 604800 for 7d). */
  windowSeconds?: number;
  /** Remaining discrete credit/quota amount (e.g. AGY `remaining_amount`). */
  remainingAmount?: number;
  /** Spent amount in USD (or `currency`) for spend-limit / on-demand buckets. */
  usedUsd?: number;
  /** Configured spending cap in USD (or `currency`). */
  limitUsd?: number;
  /** Optional ISO currency code (e.g. `'USD'`, `'EUR'`). */
  currency?: string;
  /** Optional quota billing period descriptor (e.g. `'monthly'`, `'daily'`). */
  period?: string;
}

export interface BankedResetsInfo {
  totalRemaining: number;
  claimableCount: number;
  /** Soonest expiration timestamp (epoch ms). */
  soonestExpireAt?: number;
}

export interface CreditsInfo {
  remaining?: number;
  used?: number;
}

export interface PromptCacheMissCause {
  causes: string[];
  toolsAdded?: number;
  toolsRemoved?: number;
  systemCharDelta?: number;
}

export interface PromptCacheInfo {
  /**
   * Cache hit ratio in [0, 1], computed using each harness's canonical denominator:
   * - Claude: native `prompt_cache.hit_ratio` when provided, otherwise additive (`cacheRead / (input + cacheRead + cacheWrite)`)
   * - AGY: additive (`cacheRead / (input + cacheRead + cacheWrite)`), or inclusive for Gemini/OpenAI schemas
   * - Codex: inclusive (`cacheRead / max(total_input_tokens, cacheRead + cacheWrite)`)
   * - Grok: additive (`input_tokens` uncached per `25-status-line.md`) unless explicit OpenAI/xAI inclusive keys or legacy inclusive `session_input_tokens` relationships are present
   * - Generic: native `prompt_cache.hit_ratio`, inclusive for OpenAI/xAI/Gemini schemas, or additive otherwise
   */
  hitRatio?: number;
  warm?: boolean;
  ttlSeconds?: number;
  /** Human-readable TTL label reported by host (e.g. `'5m'`, `'1h'`). */
  ttlLabel?: string;
  /** Expiration timestamp (epoch ms). */
  expiresAt?: number;
  requests?: number;
  misses?: number;
  recacheTokensIfCold?: number;
  expectedRebuilds?: number;
  cacheWriteTokens?: number;
  missRecacheTokens?: number;
  /** Epoch ms timestamp of the most recent prompt cache miss. */
  lastMissAt?: number;
  lastMissCause?: PromptCacheMissCause;
  missCauses?: Record<string, number>;
}

export interface TokenSpeedInfo {
  outputTokPerSec?: number;
  inputTokPerSec?: number;
  totalTokPerSec?: number;
  source?: 'api-duration' | 'transcript' | 'mcp-delta' | 'session-delta';
}

export interface SubagentSummary {
  name: string;
  role?: string;
  model?: string;
  status: string;
}

export interface AgentsInfo {
  /** Active named agent/persona (retained for JSON debug output & future widgets). */
  activeName?: string;
  subagents?: SubagentSummary[];
  /** Active background task count (retained for JSON debug output & future widgets). */
  backgroundTasks?: number;
  /** Session artifact count (retained for JSON debug output & future widgets). */
  artifacts?: number;
}

export interface SandboxInfo {
  enabled: boolean;
  allowNetwork?: boolean;
  profileName?: string;
  /** Host-reported filesystem isolation mode (e.g. Codex `permissions.file_system.type`). */
  fileSystemType?: string;
}

export interface PullRequestCiChecks {
  state: 'passing' | 'failing' | 'pending';
  failing: number;
  pending: number;
  success: number;
}

export interface PullRequestInfo {
  number: number;
  url: string;
  reviewState?: string;
  isDraft?: boolean;
  title?: string;
  kind?: 'pr' | 'mr';
  ciChecks?: PullRequestCiChecks;
}

export type ServiceStatusHistoryLevel = 'none' | 'minor' | 'major' | 'critical';

export interface ServiceStatusInfo {
  indicator: string;
  description?: string;
  history?: ServiceStatusHistoryLevel[];
  stale?: boolean;
}

export interface CompactionDetailsInfo {
  auto: number;
  manual: number;
  unknown: number;
  reclaimedTokens: number;
}

export interface SkillsActivityInfo {
  current?: string;
  totalCalls: number;
  recent: string[];
}

export interface ProjectCostInfo {
  /** Cumulative USD cost across all recorded sessions in this project (all harnesses). */
  totalUsd: number;
  /** Number of recorded sessions contributing to `totalUsd`. */
  sessionCount: number;
  /** Cumulative USD cost across recorded sessions for the active harness in this project. */
  harnessTotalUsd?: number;
  /** Number of recorded sessions contributing to `harnessTotalUsd`. */
  harnessSessionCount?: number;
  /** True when any session contributing to `totalUsd` was marked estimated. */
  estimated?: boolean;
  /** True when any session contributing to `harnessTotalUsd` was marked estimated. */
  harnessEstimated?: boolean;
}

export interface CodexSessionStateInfo {
  durationMs?: number;
  turnDurationMs?: number;
  turnCount?: number;
  compactionCount?: number;
}

export type GitUntrackedMode = 'auto' | 'normal' | 'no';

export interface GitProbeRequirements {
  head: boolean;
  status: boolean;
  diffStat: boolean;
  remotes: boolean;
  untracked: GitUntrackedMode;
}

export type GitExecutionMode = 'oneshot' | 'daemon';

export interface NormalizedStatusContext {
  harness: {
    id: HarnessId;
    displayName: string;
    version?: string;
    planTier?: string;
    accountEmail?: string;
    profile?: string;
    serviceStatus?: ServiceStatusInfo;
  };
  session: {
    id?: string;
    name?: string;
    promptId?: string;
    agentState?: 'idle' | 'thinking' | 'working' | 'tool_use' | string;
    effort?: string;
    fastMode?: boolean;
    vimMode?: string;
    durationMs?: number;
    turnDurationMs?: number;
    transcriptPath?: string;
    apiDurationMs?: number;
    outputStyle?: string;
    thinkingEnabled?: boolean;
    cycleMode?: string;
    approvalReviewer?: string;
    voiceEnabled?: boolean;
    remoteControlEnabled?: boolean;
    toolConfirmationPending?: boolean;
    /** Queued user input count from host harness (retained for JSON output & future widgets). */
    pendingInputCount?: number;
    turnCount?: number;
    compactionCount?: number;
    compactionDetails?: CompactionDetailsInfo;
    skills?: SkillsActivityInfo;
    /** Host-reported 200k-token threshold flag (retained for JSON output & future widgets). */
    exceeds200k?: boolean;
  };
  model?: {
    id?: string;
    displayName: string;
    reasoningEffort?: string;
    provider?: string;
    accessProgram?: string;
  };
  contextWindow?: {
    usedTokens?: number;
    maxTokens?: number;
    usedPercent?: number;
    remainingPercent?: number;
    usablePercent?: number;
  };
  tokens?: {
    input?: number;
    output?: number;
    /**
     * Prompt cache read tokens. Scope varies by payload and enrichment:
     * turn-scoped from `current_usage`/`last` when only turn metrics are present, or
     * session-cumulative when reported natively (Grok/Codex) or upgraded by `enrichTranscript`
     * on Claude/AGY. Inspect `getTokenCacheSemantics(tokens)` for authoritative scope metadata.
     */
    cachedRead?: number;
    /**
     * Prompt cache write/creation tokens. Scope varies by payload and enrichment:
     * turn-scoped from `current_usage`/`last` when only turn metrics are present, or
     * session-cumulative when reported natively (Grok/Codex) or upgraded by `enrichTranscript`
     * on Claude/AGY. Inspect `getTokenCacheSemantics(tokens)` for authoritative scope metadata.
     */
    cachedWrite?: number;
    total?: number;
    turnInput?: number;
    turnOutput?: number;
    turnCachedRead?: number;
    turnCachedWrite?: number;
  };
  promptCache?: PromptCacheInfo;
  speed?: TokenSpeedInfo;
  cost?: {
    totalUsd?: number;
    linesAdded?: number;
    linesRemoved?: number;
    subagentUsd?: number;
    /** Part of `totalUsd` copied from a parent session by a fork, already spent there. */
    inheritedUsd?: number;
    estimated?: boolean;
    project?: ProjectCostInfo;
  };
  quotas?: {
    fiveHour?: QuotaBucket;
    weekly?: QuotaBucket;
    /** Additional named buckets (e.g. `spend_limit`, `on-demand`, per-model limits; retained for JSON output & future widgets). */
    extra?: Record<string, QuotaBucket>;
    modelQuotas?: Record<string, QuotaBucket>;
    bankedResets?: BankedResetsInfo;
    credits?: CreditsInfo;
  };
  agents?: AgentsInfo;
  sandbox?: SandboxInfo;
  workspace: {
    cwd: string;
    projectDir?: string;
    addedDirs?: string[];
    repoRoot?: string;
  };
  vcs?: {
    type: 'git' | 'jj' | 'hg';
    branch?: string;
    worktree?: string;
    worktreeMode?: boolean;
    worktreeBranch?: string;
    originalBranch?: string;
    dirty?: boolean;
    staged?: number;
    unstaged?: number;
    untracked?: number;
    ahead?: number;
    behind?: number;
    insertions?: number;
    deletions?: number;
    sha?: string;
    conflicts?: number;
    /**
     * Set when git status could not be probed and no stale positive cache exists,
     * so `git-changes` suppresses output instead of falsely displaying clean `✓`.
     */
    statusUnavailable?: boolean;
    remoteHost?: string;
    remoteOwner?: string;
    remoteRepo?: string;
    upstreamHost?: string;
    upstreamOwner?: string;
    upstreamRepo?: string;
    isFork?: boolean;
    jjChangeId?: string;
    jjDescription?: string;
    jjBookmarks?: string[];
    pr?: PullRequestInfo;
  };
  terminal: {
    width: number;
    colorLevel: 0 | 1 | 2 | 3;
    /**
     * Optional transparent left margin (in terminal columns) prepended to each rendered
     * ANSI line when a host CLI draws custom statusline output flush at column 0
     * (e.g. Antigravity CLI). `width` already excludes both left and right outer margins.
     */
    insetLeft?: number;
  };
  rawPayload: unknown;
}

export interface AdapterParseOptions {
  terminalWidth?: number;
  colorLevel?: 0 | 1 | 2 | 3;
  /** Epoch ms timestamp for deterministic duration/reset parsing. */
  now?: number;
  /** Optional environment override for deterministic color/width resolution in tests. */
  env?: NodeJS.ProcessEnv;
  /**
   * Optional pre-probed async tmux pane width (`undefined` = not pre-probed,
   * `null` = pre-probed and unavailable/timed out, `number` = pane column count).
   */
  preProbedTmuxWidth?: number | null;
}

export interface HarnessAdapter {
  id: HarnessId;
  displayName: string;
  shortCode: string;
  protocol: HarnessProtocol;
  /** Return confidence score in [0, 1] indicating whether `payload` came from this harness. */
  detect(payload: unknown): number;
  /** Parse raw harness payload into canonical `NormalizedStatusContext`. */
  parse(payload: unknown, options?: AdapterParseOptions): NormalizedStatusContext;
}

export type WidgetCompatLevel = 'native' | 'enriched' | 'hidden';

export type WidgetCategory =
  'harness' | 'context' | 'cost-quota' | 'workspace-git' | 'layout-custom';

export type WidgetCompatMap = Record<PrimaryHarnessId, WidgetCompatLevel>;

export interface ResolvedStatuslineConfig extends Omit<StatuslineConfig, 'overrides'> {
  activeHarness: HarnessId;
}

export interface WidgetContext {
  status: NormalizedStatusContext;
  config: ResolvedStatuslineConfig;
  theme: ThemePalette;
  icons: IconSet;
  /** Epoch ms timestamp for deterministic countdown/duration formatting. */
  now: number;
  /**
   * Whether `custom-command` widgets may execute shell commands.
   * Defaults to `true` when omitted; set `false` in preview/TUI/doctor so shared
   * configs and live TUI edits render static placeholders without spawning shells.
   */
  allowCustomCommands?: boolean;
  /**
   * Isolated cache directory for widget-level caches (e.g. `custom-command` output TTL cache).
   * Omitted means the default user cache directory.
   */
  cacheDir?: string;
}

export interface WidgetDefinition {
  type: WidgetType;
  name: string;
  description: string;
  category: WidgetCategory;
  /** Compact UI display icon shown in WidgetPicker / ItemsEditor. */
  icon: string;
  defaultPriority: number;
  compat: WidgetCompatMap;
  supportsRawValue?: boolean;
  supportsCustomLabel?: boolean;
  defaultOptions?: Partial<WidgetConfig>;
  render(
    widgetConfig: WidgetConfig,
    ctx: WidgetContext,
  ): RenderedSegment | null | Promise<RenderedSegment | null>;
}

export type HarnessInstallState =
  'installed' | 'not-configured' | 'custom-hook' | 'not-detected' | 'error';

export interface HarnessInstallStatus {
  harnessId: PrimaryHarnessId;
  displayName: string;
  detected: boolean;
  binaryPath?: string;
  version?: string;
  protocol: HarnessProtocol;
  configPath: string;
  configExists: boolean;
  state: HarnessInstallState;
  currentCommand?: string;
  mode?: 'mcp' | 'legacy';
  details?: string;
}

export interface InstallActionOptions {
  dryRun?: boolean;
  commandMode?: HarnessCommandMode;
  localBinPath?: string;
  force?: boolean;
  /** Override home directory (useful for isolated tests). */
  homeDir?: string;
  codexMode?: 'mcp' | 'legacy';
}

export interface InstallActionResult {
  harnessId: PrimaryHarnessId;
  action: 'install' | 'uninstall';
  success: boolean;
  changed: boolean;
  dryRun: boolean;
  configPath: string;
  backupPath?: string;
  diff: string;
  beforeContent?: string;
  afterContent?: string;
  message: string;
  warnings?: string[];
}

export interface RenderPipelineOptions {
  harness?: HarnessId;
  config?: StatuslineConfig;
  terminalWidth?: number;
  colorLevel?: 0 | 1 | 2 | 3;
  skipEnrichers?: boolean;
  now?: number;
  /** Optional isolated cache directory for enrichers (primarily for tests). */
  cacheDir?: string;
  /** Optional environment override for deterministic width/color/enricher resolution. */
  env?: NodeJS.ProcessEnv;
  /** Optional pre-computed token speed (e.g. stateful Codex MCP delta tracker). */
  speed?: TokenSpeedInfo;
  /** Optional pre-computed Codex MCP session timing/turn state. */
  codexSessionState?: CodexSessionStateInfo;
  /** Optional configuration load warnings surfaced by the renderer (e.g. corrupt config badge). */
  configWarnings?: string[];
  /**
   * Optional soft timeout (ms) for git probing in long-lived daemons (e.g. Codex MCP).
   * When a cold/expired git probe exceeds this budget, the pipeline returns stale cache or
   * `.git/HEAD` fallback immediately while the full git probe finishes in the background.
   */
  gitSoftTimeoutMs?: number;
  /**
   * Execution mode for git probing: `'oneshot'` for short-lived CLI render invocations
   * that abort & SIGKILL past `gitSoftTimeoutMs`, or `'daemon'` for long-lived servers
   * like Codex MCP that continue warming in-process.
   */
  gitExecutionMode?: GitExecutionMode;
  /** Whether `custom-command` widgets may execute shell commands (defaults to `true`). */
  allowCustomCommands?: boolean;
  /**
   * Optional overall soft timeout budget (ms) covering workspace I/O and all async enrichers
   * in the hot render path. When any enricher exceeds this deadline, the pipeline returns
   * degraded output and sets `hasAbandonedChildren = true` so the CLI can exit immediately.
   */
  renderSoftTimeoutMs?: number;
  /**
   * Optional global hard wall-clock budget (ms) for one-shot CLI renders.
   * `0` disables the hard budget. When omitted and `processElapsedMs` is provided,
   * falls back to `XSTATUSLINE_HARD_TIMEOUT_MS` (default `3500` ms).
   */
  renderHardTimeoutMs?: number;
  /**
   * Elapsed wall-clock time (ms) already consumed by the CLI process before entering
   * `runPipeline` (e.g. `Math.round(process.uptime() * 1000)` passed from the CLI entry).
   * Never sampled inside `runPipeline()` so long-lived Vitest workers and MCP servers
   * are unaffected.
   */
  processElapsedMs?: number;
}
