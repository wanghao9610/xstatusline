import { loadConfigHotPathAsync, resolveConfigForHarness } from '../config/fast-load.js';
import type { StatuslineConfig, WidgetType } from '../config/schema.js';
import { getContextWindowMeta } from '../adapters/shared.js';
import type * as AgyOrchestratorModule from '../enrichers/agy-orchestrator.js';
import type * as ClaudeSettingsModule from '../enrichers/claude-settings.js';
import type * as ClaudeStatusModule from '../enrichers/claude-status.js';
import type * as CodexSubagentsModule from '../enrichers/codex-subagents.js';
import type * as GitModule from '../enrichers/git.js';
import type * as GrokUsageModule from '../enrichers/grok-usage.js';
import type * as JjModule from '../enrichers/jj.js';
import type * as ProjectCostModule from '../enrichers/project-cost.js';
import type * as ReviewModule from '../enrichers/review.js';
import type * as TranscriptModule from '../enrichers/transcript.js';
import { getDefaultCacheDir } from '../enrichers/cache.js';
import { prependConfigWarningSegment, renderAnsi } from '../render/ansi.js';
import type { CodexUiTree } from '../render/codex-ui.js';
import type { RenderedLine } from '../render/ir.js';
import { renderPlain } from '../render/plain.js';
import { getIconSet, getTheme } from '../render/themes.js';
import { probeTmuxPaneWidthAsync } from '../render/width.js';
import { setFiveHourForecast } from '../widgets/quota.js';
import { evaluateLines } from '../widgets/registry.js';
import type {
  GitExecutionMode,
  GitProbeRequirements,
  GitUntrackedMode,
  HarnessAdapter,
  HarnessId,
  NormalizedStatusContext,
  RenderPipelineOptions,
  ResolvedStatuslineConfig,
  WidgetContext,
} from './types.js';

export const DEFAULT_RENDER_HARD_TIMEOUT_MS = 3500;
export const RENDER_HARD_TIMEOUT_ENV_VAR = 'XSTATUSLINE_HARD_TIMEOUT_MS';
export const HARD_BUDGET_SKIP_THRESHOLD_MS = 50;
export const HARD_BUDGET_RENDER_HEADROOM_MS = 150;
export const HARD_BUDGET_UPDATE_MIN_REMAINING_MS = 500;

const AGY_ORCHESTRATOR_NAME_RE = /\borchestrator\b/i;

const CLAUDE_SETTINGS_WIDGET_TYPES: readonly WidgetType[] = [
  'sandbox',
  'voice-status',
  'remote-control',
  'account',
  'context-usable',
];

export interface PipelineResult {
  status: NormalizedStatusContext;
  config: ResolvedStatuslineConfig;
  lines: RenderedLine[];
  ansi: string;
  codexTree?: CodexUiTree;
  plain: string;
  durationMs: number;
  configWarnings?: string[];
  hasAbandonedChildren?: boolean;
}

export interface RenderBudgetInput {
  renderSoftTimeoutMs?: number;
  gitSoftTimeoutMs?: number;
  defaultSoftTimeoutMs?: number;
  renderHardTimeoutMs?: number;
  processElapsedMs?: number;
  env?: NodeJS.ProcessEnv;
}

export interface ComputedRenderBudget {
  /** Effective hard wall-clock budget (ms), or `undefined` when disabled / not active. */
  hardTimeoutMs?: number;
  /** Remaining hard budget (ms) at computation time (`hardTimeoutMs - processElapsedMs`). */
  remainingHardMs?: number;
  /** True when `remainingHardMs <= 50` so enrichers, tmux probes, and disk writes must be skipped. */
  hardBudgetExhausted: boolean;
  /** Effective overall soft timeout budget (ms) after applying hard-budget headroom clamping. */
  renderSoftTimeoutMs?: number;
  /** Effective git soft timeout budget (ms) after applying hard-budget headroom clamping. */
  gitSoftTimeoutMs?: number;
}

/**
 * Parse the global hard wall-clock budget (ms) for one-shot CLI renders.
 *
 * Precedence:
 * 1. Explicit `explicitMs`: `0` disables (`undefined`), positive finite number wins.
 * 2. `XSTATUSLINE_HARD_TIMEOUT_MS` env var: `'0'` disables (`undefined`), positive integer
 *    string wins, invalid/non-integer values fall back to `DEFAULT_RENDER_HARD_TIMEOUT_MS` (3500).
 * 3. Default `DEFAULT_RENDER_HARD_TIMEOUT_MS` (3500).
 */
export function resolveRenderHardTimeoutMs(
  explicitMs?: number,
  env: NodeJS.ProcessEnv = process.env,
): number | undefined {
  if (explicitMs !== undefined) {
    if (explicitMs === 0) {
      return undefined;
    }
    if (typeof explicitMs === 'number' && Number.isFinite(explicitMs) && explicitMs > 0) {
      return Math.floor(explicitMs);
    }
  }

  const raw = env[RENDER_HARD_TIMEOUT_ENV_VAR];
  if (raw !== undefined) {
    const trimmed = raw.trim();
    if (trimmed.length > 0) {
      if (/^\d+$/.test(trimmed)) {
        const parsed = Number(trimmed);
        if (parsed === 0) {
          return undefined;
        }
        if (Number.isSafeInteger(parsed) && parsed > 0) {
          return parsed;
        }
      }
      return DEFAULT_RENDER_HARD_TIMEOUT_MS;
    }
  }

  return DEFAULT_RENDER_HARD_TIMEOUT_MS;
}

function normalizePositiveBudget(value: number | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.max(1, Math.floor(value))
    : undefined;
}

/**
 * Compute effective soft/hard timeout budgets from caller options, optional process uptime
 * (`processElapsedMs`, passed ONLY from CLI entry or tests — never read from `process.uptime()`
 * directly), and `XSTATUSLINE_HARD_TIMEOUT_MS`.
 */
export function computeRenderBudget(input: RenderBudgetInput = {}): ComputedRenderBudget {
  const effectiveEnv = input.env ?? process.env;
  const requestedSoftMs =
    normalizePositiveBudget(input.renderSoftTimeoutMs) ??
    normalizePositiveBudget(input.gitSoftTimeoutMs) ??
    normalizePositiveBudget(input.defaultSoftTimeoutMs);
  const requestedGitSoftMs =
    normalizePositiveBudget(input.gitSoftTimeoutMs) ??
    normalizePositiveBudget(input.renderSoftTimeoutMs) ??
    normalizePositiveBudget(input.defaultSoftTimeoutMs);

  const hasProcessElapsed =
    typeof input.processElapsedMs === 'number' && Number.isFinite(input.processElapsedMs);
  const hasExplicitHard = input.renderHardTimeoutMs !== undefined;
  const envRaw = effectiveEnv[RENDER_HARD_TIMEOUT_ENV_VAR];
  const hasEnvHard = typeof envRaw === 'string' && envRaw.trim().length > 0;

  if (!hasProcessElapsed && !hasExplicitHard && !hasEnvHard) {
    return {
      hardBudgetExhausted: false,
      ...(requestedSoftMs !== undefined ? { renderSoftTimeoutMs: requestedSoftMs } : {}),
      ...(requestedGitSoftMs !== undefined ? { gitSoftTimeoutMs: requestedGitSoftMs } : {}),
    };
  }

  const hardTimeoutMs = resolveRenderHardTimeoutMs(input.renderHardTimeoutMs, effectiveEnv);
  if (hardTimeoutMs === undefined) {
    return {
      hardBudgetExhausted: false,
      ...(requestedSoftMs !== undefined ? { renderSoftTimeoutMs: requestedSoftMs } : {}),
      ...(requestedGitSoftMs !== undefined ? { gitSoftTimeoutMs: requestedGitSoftMs } : {}),
    };
  }

  const elapsedMs = hasProcessElapsed ? Math.max(0, input.processElapsedMs!) : 0;
  const remainingHardMs = hardTimeoutMs - elapsedMs;
  if (remainingHardMs <= HARD_BUDGET_SKIP_THRESHOLD_MS) {
    return {
      hardTimeoutMs,
      remainingHardMs,
      hardBudgetExhausted: true,
    };
  }

  const maxSoftMs = Math.max(1, Math.floor(remainingHardMs - HARD_BUDGET_RENDER_HEADROOM_MS));
  const clampedSoftMs =
    requestedSoftMs !== undefined ? Math.min(requestedSoftMs, maxSoftMs) : maxSoftMs;
  const clampedGitSoftMs =
    requestedGitSoftMs !== undefined ? Math.min(requestedGitSoftMs, maxSoftMs) : undefined;

  return {
    hardTimeoutMs,
    remainingHardMs,
    hardBudgetExhausted: false,
    renderSoftTimeoutMs: clampedSoftMs,
    ...(clampedGitSoftMs !== undefined ? { gitSoftTimeoutMs: clampedGitSoftMs } : {}),
  };
}

function isAgyOrchestratorModel(
  modelId: string | undefined,
  displayName: string | undefined,
): boolean {
  return Boolean(
    (modelId && AGY_ORCHESTRATOR_NAME_RE.test(modelId)) ||
    (displayName && AGY_ORCHESTRATOR_NAME_RE.test(displayName)),
  );
}

async function loadAdapterById(id: HarnessId): Promise<HarnessAdapter> {
  switch (id) {
    case 'agy':
      return (await import('../adapters/agy.js')).agyAdapter;
    case 'claude':
      return (await import('../adapters/claude.js')).claudeAdapter;
    case 'grok':
      return (await import('../adapters/grok.js')).grokAdapter;
    case 'codex':
      return (await import('../adapters/codex.js')).codexAdapter;
    case 'pi':
      return (await import('../adapters/pi.js')).piAdapter;
    default:
      return (await import('../adapters/generic.js')).genericAdapter;
  }
}

function collectActiveWidgetTypes(config: ResolvedStatuslineConfig): Set<WidgetType> {
  const types = new Set<WidgetType>();
  for (const line of config.lines) {
    for (const widget of line) {
      types.add(widget.type);
    }
  }
  return types;
}

function hasAnyWidget(active: Set<WidgetType>, candidates: readonly WidgetType[]): boolean {
  for (const type of candidates) {
    if (active.has(type)) {
      return true;
    }
  }
  return false;
}

function resolveMaxTokenSpeedWindowSeconds(config: ResolvedStatuslineConfig): number | undefined {
  let maxWindow = 0;
  for (const line of config.lines) {
    for (const widget of line) {
      if (
        widget.type === 'token-speed' &&
        typeof widget.windowSeconds === 'number' &&
        Number.isFinite(widget.windowSeconds) &&
        widget.windowSeconds > maxWindow
      ) {
        maxWindow = widget.windowSeconds;
      }
    }
  }
  return maxWindow > 0 ? maxWindow : undefined;
}

function resolveFallbackCacheTtlSeconds(config: ResolvedStatuslineConfig): number | undefined {
  for (const line of config.lines) {
    for (const widget of line) {
      if (
        (widget.type === 'cache-timer' || widget.type === 'cache-rate') &&
        typeof widget.fallbackTtl === 'number' &&
        Number.isFinite(widget.fallbackTtl) &&
        widget.fallbackTtl > 0
      ) {
        return widget.fallbackTtl;
      }
    }
  }
  return undefined;
}

function needsFiveHourForecast(config: ResolvedStatuslineConfig): boolean {
  for (const line of config.lines) {
    for (const widget of line) {
      if (
        widget.type === 'quota-timer' &&
        (widget.window === undefined || widget.window === '5h') &&
        (widget.metric === 'forecast' || widget.metric === 'limit-eta')
      ) {
        return true;
      }
      if (
        widget.type === 'rate-limit-5h' &&
        (widget.showForecast === true || widget.showLimitEta === true)
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Compute minimal on-demand Git probe requirements from the active widgets in `config.lines`.
 * Returns `null` when no VCS widgets are configured so git probing can be skipped completely.
 */
export function resolveGitProbeRequirements(
  config: ResolvedStatuslineConfig,
): GitProbeRequirements | null {
  let hasVcsWidget = false;
  let head = false;
  let status = false;
  let diffStat = false;
  let remotes = false;
  let untrackedRank = -1; // -1 = unset, 0 = 'no', 1 = 'auto', 2 = 'normal'

  for (const line of config.lines) {
    for (const w of line) {
      switch (w.type) {
        case 'git-branch':
          hasVcsWidget = true;
          head = true;
          if (w.clickable === true) {
            remotes = true;
          }
          break;
        case 'git-sha':
        case 'git-worktree':
        case 'git-root-dir':
        case 'vcs-revision':
          hasVcsWidget = true;
          head = true;
          break;
        case 'git-remote':
        case 'git-fork':
        case 'pr-status':
        case 'git-ci-status':
          hasVcsWidget = true;
          head = true;
          remotes = true;
          break;
        case 'git-changes': {
          hasVcsWidget = true;
          head = true;
          status = true;
          if (
            ((w.part === undefined || w.part === 'all') && w.showDiffStat !== false) ||
            w.part === 'insertions' ||
            w.part === 'deletions'
          ) {
            diffStat = true;
          }
          const mode: GitUntrackedMode =
            w.untrackedFiles === 'normal' ||
            w.untrackedFiles === 'no' ||
            w.untrackedFiles === 'auto'
              ? w.untrackedFiles
              : 'auto';
          const rank = mode === 'normal' ? 2 : mode === 'auto' ? 1 : 0;
          if (rank > untrackedRank) {
            untrackedRank = rank;
          }
          break;
        }
        default:
          break;
      }
    }
  }

  if (!hasVcsWidget) {
    return null;
  }

  const untracked: GitUntrackedMode =
    untrackedRank === 2 ? 'normal' : untrackedRank === 0 ? 'no' : 'auto';

  return {
    head,
    status,
    diffStat,
    remotes,
    untracked,
  };
}

async function raceWithDeadline<T>(
  work: Promise<T>,
  deadlineMs: number | undefined,
  fallback: T | (() => T),
  onTimeout?: () => void,
): Promise<{ value: T; timedOut: boolean }> {
  if (deadlineMs === undefined) {
    return { value: await work, timedOut: false };
  }
  const remainingMs = Math.floor(deadlineMs - performance.now());
  if (remainingMs <= 0) {
    work.catch(() => {});
    onTimeout?.();
    const value = typeof fallback === 'function' ? (fallback as () => T)() : fallback;
    return { value, timedOut: true };
  }
  work.catch(() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeoutOutcome = new Promise<{ timedOut: true }>((resolve) => {
      timer = setTimeout(() => resolve({ timedOut: true }), remainingMs);
      timer.unref?.();
    });
    const outcome = await Promise.race([
      work.then((value) => ({ timedOut: false as const, value })),
      timeoutOutcome,
    ]);
    if (!outcome.timedOut) {
      return { value: outcome.value, timedOut: false };
    }
    onTimeout?.();
    const value = typeof fallback === 'function' ? (fallback as () => T)() : fallback;
    return { value, timedOut: true };
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

async function enrichVcs(
  status: NormalizedStatusContext,
  options: {
    now?: number;
    cacheDir?: string;
    cacheTtlSeconds?: number;
    env?: NodeJS.ProcessEnv;
    softDeadlineMs?: number;
    hardDeadlineMs?: number;
    gitModule?: typeof GitModule;
    jjModule?: typeof JjModule;
    requirements?: GitProbeRequirements;
    executionMode?: GitExecutionMode;
    onAbandonedChildPids?: (pids: number[]) => void;
    onOneshotTimeout?: () => void;
    onVcsTimeout?: () => void;
  },
): Promise<NormalizedStatusContext> {
  if ((options.env ?? process.env).XSTATUSLINE_GIT_MODE?.trim().toLowerCase() === 'off') {
    return status;
  }

  let effectiveSoftDeadlineMs = options.softDeadlineMs;
  const remainingMs = (floor: number): number | undefined =>
    effectiveSoftDeadlineMs !== undefined
      ? Math.max(floor, Math.floor(effectiveSoftDeadlineMs - performance.now()))
      : undefined;

  let gitMod = options.gitModule;
  if (!gitMod) {
    // Local JS module import is bounded by the global hard deadline rather than the
    // workspace I/O soft budget so cold dynamic imports never skip `.git/HEAD` fallback.
    const importStartMs = performance.now();
    const gitModRace = await raceWithDeadline(
      import('../enrichers/git.js'),
      options.hardDeadlineMs,
      null,
      options.onVcsTimeout,
    );
    if (gitModRace.timedOut || !gitModRace.value) {
      return status;
    }
    if (effectiveSoftDeadlineMs !== undefined) {
      const importElapsedMs = Math.max(0, performance.now() - importStartMs);
      effectiveSoftDeadlineMs =
        options.hardDeadlineMs !== undefined
          ? Math.min(effectiveSoftDeadlineMs + importElapsedMs, options.hardDeadlineMs)
          : effectiveSoftDeadlineMs + importElapsedMs;
    }
    gitMod = gitModRace.value;
  }
  const { detectVcsLocationAsync, enrichGit, readLocalCachedGitStatus, resolveWorkspaceCwdAsync } =
    gitMod;

  const discoveryRace = await raceWithDeadline(
    (async () => {
      const cwd = await resolveWorkspaceCwdAsync(status.workspace);
      if (!cwd) {
        return { cwd: undefined, detected: null };
      }
      if (status.vcs?.type === 'jj') {
        return { cwd, detected: null };
      }
      const detected = await detectVcsLocationAsync(cwd);
      return { cwd, detected };
    })(),
    effectiveSoftDeadlineMs,
    null,
    options.onVcsTimeout,
  );

  if (discoveryRace.timedOut || !discoveryRace.value) {
    return readLocalCachedGitStatus(status, {
      cacheDir: options.cacheDir,
      env: options.env,
      now: options.now,
    });
  }

  const { cwd, detected } = discoveryRace.value;
  if (!cwd) {
    return status;
  }

  const loadJjMod = async (): Promise<typeof JjModule | null> => {
    if (options.jjModule) {
      return options.jjModule;
    }
    const importStartMs = performance.now();
    const jjModRace = await raceWithDeadline(
      import('../enrichers/jj.js'),
      options.hardDeadlineMs,
      null,
      options.onVcsTimeout,
    );
    if (jjModRace.timedOut || !jjModRace.value) {
      return null;
    }
    if (effectiveSoftDeadlineMs !== undefined) {
      const importElapsedMs = Math.max(0, performance.now() - importStartMs);
      effectiveSoftDeadlineMs =
        options.hardDeadlineMs !== undefined
          ? Math.min(effectiveSoftDeadlineMs + importElapsedMs, options.hardDeadlineMs)
          : effectiveSoftDeadlineMs + importElapsedMs;
    }
    return jjModRace.value;
  };

  if (status.vcs?.type === 'jj') {
    const jjMod = await loadJjMod();
    const jjEnriched = jjMod
      ? await jjMod.enrichJj(status, {
          ...(options.now !== undefined ? { now: options.now } : {}),
          cacheDir: options.cacheDir,
          cacheTtlSeconds: options.cacheTtlSeconds,
          ...(options.env ? { env: options.env } : {}),
          resolvedCwd: cwd,
          ...(effectiveSoftDeadlineMs !== undefined ? { softTimeoutMs: remainingMs(0) } : {}),
          ...(options.onVcsTimeout ? { onSoftTimeout: options.onVcsTimeout } : {}),
        })
      : status;
    if (jjEnriched.vcs?.type === 'jj') {
      return jjEnriched;
    }
    if (
      effectiveSoftDeadlineMs !== undefined &&
      Math.floor(effectiveSoftDeadlineMs - performance.now()) <= 5
    ) {
      return jjEnriched;
    }
    return enrichGit(status, {
      ...(options.now !== undefined ? { now: options.now } : {}),
      cacheDir: options.cacheDir,
      cacheTtlSeconds: options.cacheTtlSeconds,
      ...(options.env ? { env: options.env } : {}),
      resolvedCwd: cwd,
      ...(effectiveSoftDeadlineMs !== undefined ? { softTimeoutMs: remainingMs(1) } : {}),
      ...(options.requirements ? { requirements: options.requirements } : {}),
      ...(options.executionMode ? { executionMode: options.executionMode } : {}),
      ...(options.onAbandonedChildPids
        ? { onAbandonedChildPids: options.onAbandonedChildPids }
        : {}),
      ...(options.onOneshotTimeout ? { onOneshotTimeout: options.onOneshotTimeout } : {}),
    });
  }

  if (detected?.type === 'jj') {
    const jjMod = await loadJjMod();
    if (!jjMod) {
      return status;
    }
    const jjEnriched = await jjMod.enrichJj(status, {
      ...(options.now !== undefined ? { now: options.now } : {}),
      cacheDir: options.cacheDir,
      cacheTtlSeconds: options.cacheTtlSeconds,
      ...(options.env ? { env: options.env } : {}),
      resolvedCwd: cwd,
      detectedRoot: detected.jjRoot,
      ...(effectiveSoftDeadlineMs !== undefined ? { softTimeoutMs: remainingMs(0) } : {}),
      ...(options.onVcsTimeout ? { onSoftTimeout: options.onVcsTimeout } : {}),
    });
    if (jjEnriched.vcs?.type === 'jj') {
      return jjEnriched;
    }
    if (
      effectiveSoftDeadlineMs !== undefined &&
      Math.floor(effectiveSoftDeadlineMs - performance.now()) <= 5
    ) {
      return jjEnriched;
    }
  }

  return enrichGit(status, {
    ...(options.now !== undefined ? { now: options.now } : {}),
    cacheDir: options.cacheDir,
    cacheTtlSeconds: options.cacheTtlSeconds,
    ...(options.env ? { env: options.env } : {}),
    resolvedCwd: cwd,
    preResolvedLocation: detected?.type === 'git' ? detected.gitLocation : null,
    ...(effectiveSoftDeadlineMs !== undefined ? { softTimeoutMs: remainingMs(1) } : {}),
    ...(options.requirements ? { requirements: options.requirements } : {}),
    ...(options.executionMode ? { executionMode: options.executionMode } : {}),
    ...(options.onAbandonedChildPids ? { onAbandonedChildPids: options.onAbandonedChildPids } : {}),
    ...(options.onOneshotTimeout ? { onOneshotTimeout: options.onOneshotTimeout } : {}),
  });
}

export async function renderFromContext(
  status: NormalizedStatusContext,
  resolvedConfig: ResolvedStatuslineConfig,
  now: number,
  startMs: number,
  allowCustomCommands?: boolean,
  configWarnings?: string[],
  hasAbandonedChildren?: boolean,
  cacheDir?: string,
): Promise<PipelineResult> {
  const theme = getTheme(resolvedConfig.theme);
  const icons = getIconSet(resolvedConfig.iconStyle);

  const widgetCtx: WidgetContext = {
    status,
    config: resolvedConfig,
    theme,
    icons,
    now,
    ...(allowCustomCommands !== undefined ? { allowCustomCommands } : {}),
    ...(cacheDir !== undefined ? { cacheDir } : {}),
  };

  const renderOpts = configWarnings && configWarnings.length > 0 ? { configWarnings } : undefined;
  const lines = await evaluateLines(resolvedConfig.lines, widgetCtx);
  const ansi = renderAnsi(lines, resolvedConfig, status, renderOpts);
  const plain = renderPlain(
    renderOpts ? prependConfigWarningSegment(lines, configWarnings) : lines,
    resolvedConfig,
  );
  let codexTree: CodexUiTree | undefined;
  if (status.harness.id === 'codex') {
    const { renderCodexUiTree } = await import('../render/codex-ui.js');
    codexTree = renderCodexUiTree(lines, resolvedConfig, status, renderOpts);
  }

  const durationMs = Math.round((performance.now() - startMs) * 100) / 100;

  return {
    status,
    config: resolvedConfig,
    lines,
    ansi,
    ...(status.harness.id === 'codex' ? { codexTree } : {}),
    plain,
    durationMs,
    ...(configWarnings && configWarnings.length > 0 ? { configWarnings } : {}),
    ...(hasAbandonedChildren ? { hasAbandonedChildren: true } : {}),
  };
}

/**
 * Full statusline rendering pipeline:
 * Load config -> Parse payload -> Resolve per-harness overrides ->
 * Lazily enrich ONLY active widget dependencies (JJ/Git, Transcript, Grok usage/speed,
 * Claude settings/status/skills, Startup telemetry cache, 5h forecast history,
 * and PR/MR + CI review) -> Evaluate widgets -> Render ANSI / Plain / Codex UI Tree.
 */
export async function runPipeline(
  rawPayload: unknown,
  options?: RenderPipelineOptions,
): Promise<PipelineResult> {
  const startMs = performance.now();
  const now = options?.now ?? Date.now();
  const effectiveEnv = options?.env ?? process.env;

  const budget = computeRenderBudget({
    renderSoftTimeoutMs: options?.renderSoftTimeoutMs,
    gitSoftTimeoutMs: options?.gitSoftTimeoutMs,
    renderHardTimeoutMs: options?.renderHardTimeoutMs,
    processElapsedMs: options?.processElapsedMs,
    env: effectiveEnv,
  });

  // Global hard wall-clock deadline, anchored to pipeline entry (and CLI `processElapsedMs`).
  // Workspace/enricher I/O soft deadlines are anchored separately AFTER local config and JS
  // module loading so cold dynamic imports never consume the 300ms workspace soft budget.
  const hardDeadlineMs =
    budget.remainingHardMs !== undefined && !budget.hardBudgetExhausted
      ? startMs + Math.max(0, budget.remainingHardMs - HARD_BUDGET_SKIP_THRESHOLD_MS)
      : undefined;
  const isHardDeadlineExceeded = (): boolean =>
    budget.hardBudgetExhausted ||
    (hardDeadlineMs !== undefined && performance.now() >= hardDeadlineMs);
  const clampToHardDeadline = (deadlineMs: number | undefined): number | undefined => {
    if (deadlineMs === undefined) {
      return hardDeadlineMs;
    }
    return hardDeadlineMs !== undefined ? Math.min(deadlineMs, hardDeadlineMs) : deadlineMs;
  };

  let hasAbandonedChildren = budget.hardBudgetExhausted;
  const effectiveSkipEnrichers = Boolean(options?.skipEnrichers) || budget.hardBudgetExhausted;

  const explicitCacheDir = options?.cacheDir?.trim() || undefined;
  const envCacheDir =
    !explicitCacheDir && options?.env && options.env !== process.env
      ? getDefaultCacheDir(options.env)
      : undefined;
  const effectiveCacheDir =
    explicitCacheDir ??
    (envCacheDir && envCacheDir !== getDefaultCacheDir(process.env) ? envCacheDir : undefined);

  let rawConfig: StatuslineConfig;
  let loadedWarnings: string[] | undefined;
  if (options?.config) {
    rawConfig = options.config;
  } else {
    const loaded = await loadConfigHotPathAsync({
      ...(options?.env ? { env: options.env } : {}),
      ...(effectiveCacheDir !== undefined ? { cacheDir: effectiveCacheDir } : {}),
      now,
      ...(budget.hardBudgetExhausted || isHardDeadlineExceeded() ? { skipCacheWrite: true } : {}),
    });
    rawConfig = loaded.config;
    if (loaded.hasError) {
      loadedWarnings =
        loaded.warnings.length > 0 ? loaded.warnings : ['Configuration file failed to load'];
    }
  }
  const configWarnings =
    options?.configWarnings && options.configWarnings.length > 0
      ? options.configWarnings
      : loadedWarnings;

  let parsedRawPayload: unknown = rawPayload;
  if (typeof rawPayload === 'string') {
    const trimmed = rawPayload.trim();
    if (trimmed.length === 0) {
      parsedRawPayload = {};
    } else {
      try {
        parsedRawPayload = JSON.parse(trimmed);
      } catch {
        parsedRawPayload = {};
      }
    }
  }

  const detectedHarness: HarnessId =
    options?.harness ?? (await import('./detect.js')).detectHarnessFromPayload(parsedRawPayload);
  const preResolvedConfig = resolveConfigForHarness(rawConfig, detectedHarness);
  const adapter = await loadAdapterById(detectedHarness);

  let preProbedTmuxWidth: number | null | undefined;
  if (budget.hardBudgetExhausted || isHardDeadlineExceeded()) {
    // Hard budget already exhausted: suppress both async and sync tmux probing.
    preProbedTmuxWidth = null;
  } else if (detectedHarness === 'agy' && options?.terminalWidth === undefined) {
    const inTmux = Boolean(effectiveEnv.TMUX?.trim() && effectiveEnv.TMUX_PANE?.trim());
    if (inTmux) {
      const rawObj =
        typeof parsedRawPayload === 'object' &&
        parsedRawPayload !== null &&
        !Array.isArray(parsedRawPayload)
          ? (parsedRawPayload as Record<string, unknown>)
          : undefined;
      const rawWidth =
        rawObj && typeof rawObj.terminal_width === 'number' ? rawObj.terminal_width : undefined;
      const floored =
        rawWidth !== undefined && Number.isFinite(rawWidth) && Math.floor(rawWidth) > 0
          ? Math.floor(rawWidth)
          : undefined;
      if (floored === undefined || floored === 80) {
        const tmuxStartMs = performance.now();
        const tmuxDeadlineMs =
          budget.renderSoftTimeoutMs !== undefined
            ? clampToHardDeadline(tmuxStartMs + Math.min(250, budget.renderSoftTimeoutMs))
            : hardDeadlineMs;
        const tmuxTimeoutMs =
          tmuxDeadlineMs !== undefined
            ? Math.max(1, Math.min(250, Math.floor(tmuxDeadlineMs - tmuxStartMs)))
            : 250;
        const tmuxOutcome = await raceWithDeadline(
          probeTmuxPaneWidthAsync(effectiveEnv, {
            timeoutMs: tmuxTimeoutMs,
            cache: {
              ttlSeconds: preResolvedConfig.cache?.terminalWidthTtlSeconds,
              cacheDir: effectiveCacheDir,
              now,
            },
          }),
          tmuxDeadlineMs,
          undefined,
          () => {
            hasAbandonedChildren = true;
          },
        );
        preProbedTmuxWidth = tmuxOutcome.value ?? null;
      }
    }
  }

  let status = adapter.parse(parsedRawPayload, {
    terminalWidth: options?.terminalWidth,
    colorLevel: options?.colorLevel,
    ...(options?.env ? { env: options.env } : {}),
    ...(preProbedTmuxWidth !== undefined ? { preProbedTmuxWidth } : {}),
    now,
  });

  if (options?.speed && status.speed === undefined) {
    status = {
      ...status,
      speed: options.speed,
    };
  }

  if (options?.codexSessionState) {
    const { durationMs, turnDurationMs, turnCount, compactionCount } = options.codexSessionState;
    const mergeDurationMs =
      status.session.durationMs === undefined &&
      durationMs !== undefined &&
      Number.isFinite(durationMs) &&
      durationMs >= 0;
    const mergeTurnDurationMs =
      status.session.turnDurationMs === undefined &&
      turnDurationMs !== undefined &&
      Number.isFinite(turnDurationMs) &&
      turnDurationMs >= 0;
    const mergeTurnCount =
      status.session.turnCount === undefined &&
      turnCount !== undefined &&
      Number.isFinite(turnCount) &&
      turnCount >= 0;
    const mergeCompactionCount =
      status.session.compactionCount === undefined &&
      compactionCount !== undefined &&
      Number.isFinite(compactionCount) &&
      compactionCount >= 0;

    if (mergeDurationMs || mergeTurnDurationMs || mergeTurnCount || mergeCompactionCount) {
      status = {
        ...status,
        session: {
          ...status.session,
          ...(mergeDurationMs ? { durationMs } : {}),
          ...(mergeTurnDurationMs ? { turnDurationMs } : {}),
          ...(mergeTurnCount ? { turnCount } : {}),
          ...(mergeCompactionCount ? { compactionCount: Math.floor(compactionCount) } : {}),
        },
      };
    }
  }

  const resolvedConfig =
    status.harness.id === detectedHarness
      ? preResolvedConfig
      : resolveConfigForHarness(rawConfig, status.harness.id);
  const activeWidgets = collectActiveWidgetTypes(resolvedConfig);

  enrichPhase: if (!effectiveSkipEnrichers && !isHardDeadlineExceeded()) {
    const gitRequirements = resolveGitProbeRequirements(resolvedConfig);
    const gitModeOff = effectiveEnv.XSTATUSLINE_GIT_MODE?.trim().toLowerCase() === 'off';
    const needVcs = gitRequirements !== null && !gitModeOff;
    const needTurns = activeWidgets.has('turn-count');
    const needCompactions =
      activeWidgets.has('compaction-count') || activeWidgets.has('turn-count');
    const needSpeed = activeWidgets.has('token-speed') || activeWidgets.has('api-duration');
    const speedWindowSeconds = resolveMaxTokenSpeedWindowSeconds(resolvedConfig);
    const hasCacheRateSession = resolvedConfig.lines.some((line) =>
      line.some((w) => w.type === 'cache-rate' && w.scope !== 'turn'),
    );
    const hasCacheRateWithTtl = resolvedConfig.lines.some((line) =>
      line.some((w) => w.type === 'cache-rate' && w.showTtl !== false),
    );
    const hasCacheIoSession = resolvedConfig.lines.some((line) =>
      line.some((w) => w.type === 'cache-io' && w.scope === 'session'),
    );
    const wantsSession = (types: WidgetType[]) =>
      resolvedConfig.lines.some((line) =>
        line.some((w) => types.includes(w.type) && w.scope !== 'turn'),
      );
    const needSessionCacheVolumes = hasCacheIoSession || wantsSession(['tokens-cached']);
    const needSessionCache = hasCacheRateSession || needSessionCacheVolumes;
    const needSessionTokens = wantsSession(['tokens-input', 'tokens-output', 'tokens-total']);
    const needCacheAnchor =
      status.harness.id === 'claude' && (activeWidgets.has('cache-timer') || hasCacheRateWithTtl);
    const needSessionName = activeWidgets.has('session-name') && !status.session.name;
    const needEffortDisplay =
      activeWidgets.has('effort') ||
      activeWidgets.has('thinking') ||
      resolvedConfig.lines.some((line) =>
        line.some((w) => w.type === 'model' && w.showReasoning !== false),
      );
    const needAgyOrchestratorEffort =
      status.harness.id === 'agy' &&
      needEffortDisplay &&
      !status.session.effort &&
      !status.model?.reasoningEffort &&
      isAgyOrchestratorModel(status.model?.id, status.model?.displayName);
    const fallbackCacheTtlSeconds = resolveFallbackCacheTtlSeconds(resolvedConfig);
    const needGrokUsage =
      status.harness.id === 'grok' &&
      (activeWidgets.has('rate-limit-5h') ||
        activeWidgets.has('rate-limit-weekly') ||
        activeWidgets.has('spend-limit') ||
        activeWidgets.has('quota-timer') ||
        activeWidgets.has('account'));
    const needClaudeStatus = status.harness.id === 'claude' && activeWidgets.has('claude-status');
    const needClaudeSettings =
      status.harness.id === 'claude' && hasAnyWidget(activeWidgets, CLAUDE_SETTINGS_WIDGET_TYPES);
    const needProjectCost = activeWidgets.has('project-cost');
    const hasPositiveSessionCost =
      typeof status.cost?.totalUsd === 'number' &&
      Number.isFinite(status.cost.totalUsd) &&
      status.cost.totalUsd > 0;
    const needPrStatus = activeWidgets.has('pr-status');
    const needCiChecks = activeWidgets.has('git-ci-status');
    const needReview =
      (needPrStatus || needCiChecks) &&
      (!status.vcs?.pr || (needCiChecks && !status.vcs.pr.ciChecks));
    const claudeSettingsOpts =
      options?.env || effectiveCacheDir !== undefined
        ? {
            ...(options?.env ? { env: options.env } : {}),
            ...(effectiveCacheDir !== undefined ? { cacheDir: effectiveCacheDir } : {}),
          }
        : undefined;

    let gitModPromise: Promise<typeof GitModule> | undefined;
    const loadGit = () => (gitModPromise ??= import('../enrichers/git.js'));

    let jjModPromise: Promise<typeof JjModule> | undefined;
    const loadJj = () => (jjModPromise ??= import('../enrichers/jj.js'));

    let transcriptModPromise: Promise<typeof TranscriptModule> | undefined;
    const loadTranscript = () => (transcriptModPromise ??= import('../enrichers/transcript.js'));

    let claudeSettingsModPromise: Promise<typeof ClaudeSettingsModule> | undefined;
    const loadClaudeSettings = () =>
      (claudeSettingsModPromise ??= import('../enrichers/claude-settings.js'));

    let agyOrchestratorModPromise: Promise<typeof AgyOrchestratorModule> | undefined;
    const loadAgyOrchestrator = () =>
      (agyOrchestratorModPromise ??= import('../enrichers/agy-orchestrator.js'));

    let grokUsageModPromise: Promise<typeof GrokUsageModule> | undefined;
    const loadGrokUsage = () => (grokUsageModPromise ??= import('../enrichers/grok-usage.js'));

    let claudeStatusModPromise: Promise<typeof ClaudeStatusModule> | undefined;
    const loadClaudeStatus = () =>
      (claudeStatusModPromise ??= import('../enrichers/claude-status.js'));

    let codexSubagentsModPromise: Promise<typeof CodexSubagentsModule> | undefined;
    const loadCodexSubagents = () =>
      (codexSubagentsModPromise ??= import('../enrichers/codex-subagents.js'));

    let projectCostModPromise: Promise<typeof ProjectCostModule> | undefined;
    const loadProjectCost = () =>
      (projectCostModPromise ??= import('../enrichers/project-cost.js'));

    let reviewModPromise: Promise<typeof ReviewModule> | undefined;
    const loadReview = () => (reviewModPromise ??= import('../enrichers/review.js'));

    // Preload ONLY the local enricher JS chunks needed for this render BEFORE anchoring
    // the workspace/enricher I/O soft deadline. Local module loading is bounded by
    // `hardDeadlineMs`, never by the 300ms workspace soft budget.
    const preloadTasks: Promise<unknown>[] = [loadTranscript()];
    if (needVcs) {
      preloadTasks.push(loadGit());
      if (status.vcs?.type === 'jj') {
        preloadTasks.push(loadJj());
      }
    }
    if (needClaudeSettings) {
      preloadTasks.push(loadClaudeSettings());
    }
    if (needAgyOrchestratorEffort) {
      preloadTasks.push(loadAgyOrchestrator());
    }
    if (needGrokUsage) {
      preloadTasks.push(loadGrokUsage());
    }
    if (needClaudeStatus) {
      // Loaded on demand: `claude-status` pulls in `http`/`https`/`net`/`tls` (~30ms of
      // module loading) that the hot render path must not pay unless the widget is active.
      preloadTasks.push(loadClaudeStatus());
    }
    if (status.harness.id === 'codex' && (needSessionTokens || needCompactions)) {
      preloadTasks.push(loadCodexSubagents());
    }
    if (needProjectCost || hasPositiveSessionCost) {
      preloadTasks.push(loadProjectCost());
    }
    if (needReview) {
      preloadTasks.push(loadReview());
    }

    const preloadRace = await raceWithDeadline(
      Promise.allSettled(preloadTasks),
      hardDeadlineMs,
      null,
      () => {
        hasAbandonedChildren = true;
      },
    );

    if (preloadRace.timedOut || isHardDeadlineExceeded()) {
      hasAbandonedChildren = true;
      break enrichPhase;
    }

    const [
      transcriptMod,
      gitMod,
      jjMod,
      claudeSettingsMod,
      agyOrchestratorMod,
      grokUsageMod,
      claudeStatusMod,
      codexSubagentsMod,
      projectCostMod,
      reviewMod,
    ] = await Promise.all([
      transcriptModPromise ? transcriptModPromise.catch(() => undefined) : undefined,
      gitModPromise ? gitModPromise.catch(() => undefined) : undefined,
      jjModPromise ? jjModPromise.catch(() => undefined) : undefined,
      claudeSettingsModPromise ? claudeSettingsModPromise.catch(() => undefined) : undefined,
      agyOrchestratorModPromise ? agyOrchestratorModPromise.catch(() => undefined) : undefined,
      grokUsageModPromise ? grokUsageModPromise.catch(() => undefined) : undefined,
      claudeStatusModPromise ? claudeStatusModPromise.catch(() => undefined) : undefined,
      codexSubagentsModPromise ? codexSubagentsModPromise.catch(() => undefined) : undefined,
      projectCostModPromise ? projectCostModPromise.catch(() => undefined) : undefined,
      reviewModPromise ? reviewModPromise.catch(() => undefined) : undefined,
    ]);

    // Anchor workspace/enricher I/O soft deadlines right after local module loading,
    // clamped to `hardDeadlineMs` so the global hard wall-clock budget is always respected.
    const enrichStartMs = performance.now();
    const softDeadlineMs =
      budget.renderSoftTimeoutMs !== undefined
        ? clampToHardDeadline(enrichStartMs + budget.renderSoftTimeoutMs)
        : hardDeadlineMs;
    const gitSoftBudgetMs = budget.gitSoftTimeoutMs;
    const vcsSoftDeadlineMs =
      gitSoftBudgetMs !== undefined
        ? (() => {
            const gitTarget = clampToHardDeadline(enrichStartMs + gitSoftBudgetMs)!;
            return softDeadlineMs !== undefined ? Math.min(softDeadlineMs, gitTarget) : gitTarget;
          })()
        : softDeadlineMs;

    // Resolve local Claude `.claude.json` once before `enrichStartupCache` so startup-cache
    // lookups and writes use the email-scoped key and `enrichClaudeSettings` never re-reads
    // `.claude.json` (`enrichClaudeSettings` still runs after `enrichTranscript` and
    // `enrichStartupCache` so `contextWindow.usablePercent` uses hydrated totals/maxTokens).
    let legacyAutoCompactEnabled: boolean | null | undefined;
    if (
      needClaudeSettings &&
      !status.harness.accountEmail &&
      claudeSettingsMod &&
      !isHardDeadlineExceeded()
    ) {
      const localGlobal = claudeSettingsMod.readClaudeLocalGlobalConfig(claudeSettingsOpts);
      legacyAutoCompactEnabled = localGlobal.autoCompactEnabled ?? null;
      if (localGlobal.accountEmail) {
        status = {
          ...status,
          harness: { ...status.harness, accountEmail: localGlobal.accountEmail },
        };
      }
    }

    let agyOrchestratorSettingsRoles: AgyOrchestratorModule.ResolvedSettingsRoleEfforts | undefined;
    if (needAgyOrchestratorEffort && agyOrchestratorMod && !isHardDeadlineExceeded()) {
      const agySettingsOutcome = await raceWithDeadline(
        agyOrchestratorMod.readAgyOrchestratorSettingsAsync(
          options?.env ? { env: options.env } : undefined,
        ),
        softDeadlineMs,
        null,
      );
      agyOrchestratorSettingsRoles = agyOrchestratorMod.resolveSettingsRoleEfforts(
        agySettingsOutcome.value,
        status.model?.id,
        status.model?.displayName,
      );
    }
    const needAgyOrchestratorModels = Boolean(
      agyOrchestratorSettingsRoles &&
      (!agyOrchestratorSettingsRoles.plannerEffort || !agyOrchestratorSettingsRoles.executorEffort),
    );

    if (isHardDeadlineExceeded()) {
      hasAbandonedChildren = true;
      break enrichPhase;
    }

    const statusBeforeEnrich = status;
    const grokTools: [number, number][] = [];
    const agyPlannerModels: string[] = [];
    const effectiveTranscriptDeadlineMs =
      softDeadlineMs !== undefined && hardDeadlineMs !== undefined
        ? Math.min(softDeadlineMs, hardDeadlineMs)
        : (softDeadlineMs ?? hardDeadlineMs);
    const [vcsOutcome, transcriptOutcome, grokOutcome, claudeStatusOutcome] =
      await Promise.allSettled([
        needVcs
          ? enrichVcs(status, {
              ...(options?.now !== undefined ? { now: options.now } : {}),
              cacheDir: effectiveCacheDir,
              cacheTtlSeconds: resolvedConfig.cache?.gitTtlSeconds,
              ...(options?.env ? { env: options.env } : {}),
              ...(vcsSoftDeadlineMs !== undefined ? { softDeadlineMs: vcsSoftDeadlineMs } : {}),
              ...(hardDeadlineMs !== undefined ? { hardDeadlineMs } : {}),
              ...(gitMod ? { gitModule: gitMod } : {}),
              ...(jjMod ? { jjModule: jjMod } : {}),
              requirements: gitRequirements,
              ...(options?.gitExecutionMode ? { executionMode: options.gitExecutionMode } : {}),
              onAbandonedChildPids: (pids) => {
                if (pids.length > 0) {
                  hasAbandonedChildren = true;
                }
              },
              onOneshotTimeout: () => {
                hasAbandonedChildren = true;
              },
              onVcsTimeout: () => {
                hasAbandonedChildren = true;
              },
            })
          : Promise.resolve(status),
        transcriptMod
          ? raceWithDeadline(
              transcriptMod.enrichTranscript(status, {
                needTurns,
                needCompactions,
                needSpeed,
                ...(needSpeed && status.harness.id === 'grok' && !status.speed
                  ? {
                      onToolInterval: (start: number, end: number) => grokTools.push([start, end]),
                    }
                  : {}),
                ...(speedWindowSeconds !== undefined ? { speedWindowSeconds } : {}),
                needSessionCache,
                needSessionCacheVolumes,
                needSessionTokens,
                needCacheAnchor,
                needSessionName,
                ...(needAgyOrchestratorModels
                  ? {
                      needAgyOrchestratorModels: true,
                      onAgyPlannerModel: (model: string) => agyPlannerModels.push(model),
                    }
                  : {}),
                ...(fallbackCacheTtlSeconds !== undefined ? { fallbackCacheTtlSeconds } : {}),
                ...(effectiveCacheDir !== undefined ? { cacheDir: effectiveCacheDir } : {}),
                ...(options?.env ? { env: options.env } : {}),
                ...(effectiveTranscriptDeadlineMs !== undefined
                  ? { deadlineMs: effectiveTranscriptDeadlineMs }
                  : {}),
                now,
              }),
              effectiveTranscriptDeadlineMs,
              status,
              () => {
                hasAbandonedChildren = true;
              },
            ).then((res) => res.value)
          : Promise.resolve(status),
        needGrokUsage && grokUsageMod
          ? raceWithDeadline(
              grokUsageMod.enrichGrokUsage(status, {
                now,
                ...(options?.env ? { env: options.env } : {}),
              }),
              softDeadlineMs,
              status,
              () => {
                hasAbandonedChildren = true;
              },
            ).then((res) => res.value)
          : Promise.resolve(status),
        needClaudeStatus && claudeStatusMod
          ? raceWithDeadline(
              claudeStatusMod.enrichClaudeStatus(statusBeforeEnrich, {
                now,
                cacheDir: effectiveCacheDir,
                ...(options?.env ? { env: options.env } : {}),
              }),
              softDeadlineMs,
              status,
              () => {
                hasAbandonedChildren = true;
              },
            ).then((res) => res.value)
          : Promise.resolve(status),
      ]);

    if (vcsOutcome.status === 'fulfilled') {
      const vcsVal = vcsOutcome.value;
      if (vcsVal.vcs || vcsVal.workspace.repoRoot !== status.workspace.repoRoot) {
        status = {
          ...status,
          ...(vcsVal.vcs ? { vcs: vcsVal.vcs } : {}),
          ...(vcsVal.workspace.repoRoot && !status.workspace.repoRoot
            ? { workspace: { ...status.workspace, repoRoot: vcsVal.workspace.repoRoot } }
            : {}),
        };
      }
    }

    if (transcriptOutcome.status === 'fulfilled') {
      const trVal = transcriptOutcome.value;
      status = {
        ...status,
        session: trVal.session,
        tokens: trVal.tokens,
        ...(trVal.promptCache ? { promptCache: trVal.promptCache } : {}),
        ...(trVal.speed ? { speed: trVal.speed } : {}),
        contextWindow: trVal.contextWindow,
      };
    }

    if (grokOutcome.status === 'fulfilled') {
      const grokVal = grokOutcome.value;
      if (grokVal.quotas || grokVal.harness.planTier !== status.harness.planTier) {
        status = {
          ...status,
          ...(grokVal.harness.planTier && !status.harness.planTier
            ? { harness: { ...status.harness, planTier: grokVal.harness.planTier } }
            : {}),
          ...(grokVal.quotas ? { quotas: grokVal.quotas } : {}),
        };
      }
    }

    if (
      claudeStatusOutcome.status === 'fulfilled' &&
      claudeStatusOutcome.value.harness.serviceStatus
    ) {
      status = {
        ...status,
        harness: {
          ...status.harness,
          serviceStatus: claudeStatusOutcome.value.harness.serviceStatus,
        },
      };
    }

    if (agyOrchestratorSettingsRoles && agyOrchestratorMod) {
      status = agyOrchestratorMod.applyAgyOrchestratorEffort(
        status,
        agyOrchestratorSettingsRoles,
        agyPlannerModels,
      );
    }

    postRaceEnrichers: {
      if (isHardDeadlineExceeded()) {
        hasAbandonedChildren = true;
        break postRaceEnrichers;
      }

      if (activeWidgets.has('token-speed') && statusBeforeEnrich.speed === status.speed) {
        const { trackApiSpeed } = await import('../enrichers/api-speed.js');
        if (isHardDeadlineExceeded()) {
          hasAbandonedChildren = true;
          break postRaceEnrichers;
        }
        trackApiSpeed(statusBeforeEnrich, now, effectiveCacheDir);
      }

      // Match the parent thread's own counters before adding any descendant usage.
      if (
        status.harness.id === 'codex' &&
        activeWidgets.has('token-speed') &&
        status.session.id &&
        status.tokens?.output &&
        (!status.speed || status.speed.source === 'mcp-delta')
      ) {
        if (isHardDeadlineExceeded()) {
          hasAbandonedChildren = true;
          break postRaceEnrichers;
        }
        const remainingBeforeCodexSpeed =
          softDeadlineMs !== undefined ? Math.floor(softDeadlineMs - performance.now()) : undefined;
        if (remainingBeforeCodexSpeed === undefined || remainingBeforeCodexSpeed > 0) {
          const codexSpeedModRace = await raceWithDeadline(
            import('../enrichers/codex-speed.js'),
            hardDeadlineMs,
            null,
            () => {
              hasAbandonedChildren = true;
            },
          );
          if (codexSpeedModRace.timedOut || isHardDeadlineExceeded()) {
            hasAbandonedChildren = true;
            break postRaceEnrichers;
          }
          if (codexSpeedModRace.value) {
            const speedOutcome = await raceWithDeadline(
              codexSpeedModRace.value.readCodexSpeed(
                status.session.id!,
                status.tokens!.output!,
                now,
                options?.env,
                speedWindowSeconds,
              ),
              softDeadlineMs,
              undefined,
              () => {
                hasAbandonedChildren = true;
              },
            );
            if (speedOutcome.value) status = { ...status, speed: speedOutcome.value };
          }
        } else {
          hasAbandonedChildren = true;
        }
      }

      if (needSessionTokens && status.harness.id === 'codex' && codexSubagentsMod) {
        if (isHardDeadlineExceeded()) {
          hasAbandonedChildren = true;
          break postRaceEnrichers;
        }
        const remainingBeforeSubagents =
          softDeadlineMs !== undefined ? Math.floor(softDeadlineMs - performance.now()) : undefined;
        if (remainingBeforeSubagents === undefined || remainingBeforeSubagents > 0) {
          const subagentOutcome = await raceWithDeadline(
            codexSubagentsMod.enrichCodexSubagentTokens(status, {
              now,
              ...(effectiveCacheDir !== undefined ? { cacheDir: effectiveCacheDir } : {}),
              ...(options?.env ? { env: options.env } : {}),
            }),
            softDeadlineMs,
            status,
            () => {
              hasAbandonedChildren = true;
            },
          );
          status = subagentOutcome.value;
        } else {
          hasAbandonedChildren = true;
        }
      }

      if (needCompactions && status.harness.id === 'codex' && codexSubagentsMod) {
        if (isHardDeadlineExceeded()) {
          hasAbandonedChildren = true;
          break postRaceEnrichers;
        }
        const codexRolloutSoftTimeoutMs =
          softDeadlineMs !== undefined
            ? Math.max(0, Math.min(100, Math.floor(softDeadlineMs - performance.now())))
            : undefined;
        if (codexRolloutSoftTimeoutMs === undefined || codexRolloutSoftTimeoutMs > 5) {
          const rolloutOutcome = await raceWithDeadline(
            codexSubagentsMod.enrichCodexRolloutCompactions(status, {
              now,
              ...(effectiveCacheDir !== undefined ? { cacheDir: effectiveCacheDir } : {}),
              ...(options?.env ? { env: options.env } : {}),
              ...(codexRolloutSoftTimeoutMs !== undefined
                ? { softTimeoutMs: codexRolloutSoftTimeoutMs }
                : {}),
            }),
            softDeadlineMs,
            status,
            () => {
              hasAbandonedChildren = true;
            },
          );
          status = rolloutOutcome.value;
        }
      }

      if (activeWidgets.has('session-name') && !status.session.name) {
        if (isHardDeadlineExceeded()) {
          hasAbandonedChildren = true;
          break postRaceEnrichers;
        }
        if (status.harness.id === 'agy' && transcriptMod) {
          status = transcriptMod.enrichAgySessionName(
            status,
            options?.env ? { env: options.env } : undefined,
          );
        } else if (status.harness.id === 'claude') {
          const settingsMod = claudeSettingsMod ?? (await loadClaudeSettings());
          if (isHardDeadlineExceeded()) {
            hasAbandonedChildren = true;
            break postRaceEnrichers;
          }
          status = settingsMod.enrichClaudeSessionRegistryName(status, claudeSettingsOpts);
        }
      }

      if (status.harness.id === 'claude' && activeWidgets.has('skills')) {
        if (isHardDeadlineExceeded()) {
          hasAbandonedChildren = true;
          break postRaceEnrichers;
        }
        const { enrichClaudeSkills } = await import('../enrichers/claude-hooks.js');
        if (isHardDeadlineExceeded()) {
          hasAbandonedChildren = true;
          break postRaceEnrichers;
        }
        status = enrichClaudeSkills(status, {
          now,
          cacheDir: effectiveCacheDir,
          ...(options?.env ? { env: options.env } : {}),
        });
      }

      if (
        status.harness.id === 'grok' &&
        !statusBeforeEnrich.speed &&
        activeWidgets.has('token-speed')
      ) {
        if (isHardDeadlineExceeded()) {
          hasAbandonedChildren = true;
          break postRaceEnrichers;
        }
        const grokMod = grokUsageMod ?? (await loadGrokUsage());
        if (isHardDeadlineExceeded()) {
          hasAbandonedChildren = true;
          break postRaceEnrichers;
        }
        // Only the host supplies cumulative API time. A transcript-derived duration
        // may cover just the tail and cannot be differenced against the session ledger.
        const measured = grokMod.enrichGrokSpeed(statusBeforeEnrich, {
          now,
          cacheDir: effectiveCacheDir,
          toolIntervals: grokTools,
        });
        if (measured.speed && (!status.speed || grokTools.length > 0)) {
          status = { ...status, speed: measured.speed };
        }
      }

      if (
        status.harness.id === 'grok' &&
        ((needTurns && status.session.turnCount === undefined) ||
          (needCompactions && status.session.compactionCount === undefined))
      ) {
        if (isHardDeadlineExceeded()) {
          hasAbandonedChildren = true;
          break postRaceEnrichers;
        }
        const grokMod = grokUsageMod ?? (await loadGrokUsage());
        if (isHardDeadlineExceeded()) {
          hasAbandonedChildren = true;
          break postRaceEnrichers;
        }
        status = grokMod.enrichGrokTurnCount(status, {
          now,
          cacheDir: effectiveCacheDir,
          needTurns,
          needCompactions,
          ...(options?.env ? { env: options.env } : {}),
        });
      }

      const needSessionDuration =
        activeWidgets.has('session-clock') ||
        activeWidgets.has('api-duration') ||
        activeWidgets.has('cost-rate');
      if (needSessionDuration) {
        if (status.harness.id === 'grok') {
          if (isHardDeadlineExceeded()) {
            hasAbandonedChildren = true;
            break postRaceEnrichers;
          }
          const grokMod = grokUsageMod ?? (await loadGrokUsage());
          if (isHardDeadlineExceeded()) {
            hasAbandonedChildren = true;
            break postRaceEnrichers;
          }
          status = grokMod.enrichGrokSessionClock(status, { now, cacheDir: effectiveCacheDir });
        } else if (
          status.harness.id === 'agy' &&
          status.session.durationMs === undefined &&
          transcriptMod
        ) {
          if (isHardDeadlineExceeded()) {
            hasAbandonedChildren = true;
            break postRaceEnrichers;
          }
          status = transcriptMod.enrichAgySessionClock(status, {
            now,
            cacheDir: effectiveCacheDir,
          });
        }
      }

      if (
        status.harness.id === 'claude' ||
        status.harness.id === 'agy' ||
        status.harness.id === 'codex'
      ) {
        if (isHardDeadlineExceeded()) {
          hasAbandonedChildren = true;
          break postRaceEnrichers;
        }
        const { enrichStartupCache } = await import('../enrichers/startup-cache.js');
        if (isHardDeadlineExceeded()) {
          hasAbandonedChildren = true;
          break postRaceEnrichers;
        }
        status = await enrichStartupCache(status, { now, cacheDir: effectiveCacheDir });
      }

      if ((needProjectCost || hasPositiveSessionCost) && projectCostMod) {
        if (isHardDeadlineExceeded()) {
          hasAbandonedChildren = true;
          break postRaceEnrichers;
        }
        const vcsRepoRoot =
          vcsOutcome.status === 'fulfilled' ? vcsOutcome.value.workspace.repoRoot : undefined;
        const knownVcsRoot = vcsRepoRoot
          ? {
              repoRoot: vcsRepoRoot,
              vcsType: status.vcs?.type,
              isWorktree: Boolean(status.vcs?.worktree),
            }
          : undefined;
        const remainingBeforeCost =
          softDeadlineMs !== undefined ? Math.floor(softDeadlineMs - performance.now()) : undefined;
        if (remainingBeforeCost === undefined || remainingBeforeCost > 0) {
          const costOutcome = await raceWithDeadline(
            projectCostMod.enrichProjectCostAsync(status, {
              now,
              cacheDir: effectiveCacheDir,
              ...(options?.env ? { env: options.env } : {}),
              hydrate: needProjectCost,
              ...(knownVcsRoot ? { knownVcsRoot } : {}),
            }),
            softDeadlineMs,
            status,
            () => {
              hasAbandonedChildren = true;
            },
          );
          status = costOutcome.value;
        } else {
          hasAbandonedChildren = true;
        }
      }

      const needClaudeSyntheticContextFix =
        status.harness.id === 'claude' &&
        activeWidgets.has('context-length') &&
        getContextWindowMeta(status.contextWindow)?.usedTokensSynthetic === true;
      if (needClaudeSettings || needClaudeSyntheticContextFix) {
        if (isHardDeadlineExceeded()) {
          hasAbandonedChildren = true;
          break postRaceEnrichers;
        }
        const settingsMod = claudeSettingsMod ?? (await loadClaudeSettings());
        if (isHardDeadlineExceeded()) {
          hasAbandonedChildren = true;
          break postRaceEnrichers;
        }
        status = settingsMod.enrichClaudeSettings(status, {
          ...claudeSettingsOpts,
          skipAccountEmail: true,
          ...(legacyAutoCompactEnabled !== undefined ? { legacyAutoCompactEnabled } : {}),
        });
      }

      if (status.quotas?.fiveHour && needsFiveHourForecast(resolvedConfig)) {
        if (isHardDeadlineExceeded()) {
          hasAbandonedChildren = true;
          break postRaceEnrichers;
        }
        let claudeFallbackEmail: string | undefined;
        if (status.harness.id === 'claude' && !status.harness.accountEmail && !needClaudeSettings) {
          const settingsMod = claudeSettingsMod ?? (await loadClaudeSettings());
          if (isHardDeadlineExceeded()) {
            hasAbandonedChildren = true;
            break postRaceEnrichers;
          }
          claudeFallbackEmail =
            settingsMod.readClaudeLocalGlobalConfig(claudeSettingsOpts).accountEmail;
        }
        const { getUsageHistoryProfileHash, recordAndForecastFiveHourBlock } =
          await import('../enrichers/usage-history.js');
        if (isHardDeadlineExceeded()) {
          hasAbandonedChildren = true;
          break postRaceEnrichers;
        }
        const profileHash = getUsageHistoryProfileHash(
          claudeFallbackEmail
            ? { ...status, harness: { ...status.harness, accountEmail: claudeFallbackEmail } }
            : status,
          options?.env ? { env: options.env } : undefined,
        );
        const forecast = recordAndForecastFiveHourBlock(status.quotas.fiveHour, {
          now,
          cacheDir: effectiveCacheDir,
          profileHash,
          ...(options?.env ? { env: options.env } : {}),
        });
        setFiveHourForecast(status.quotas.fiveHour, forecast);
      }

      // Lazily invoke PR/MR review + CI enricher ONLY when `pr-status` or `git-ci-status` is active
      if (
        (needPrStatus || needCiChecks) &&
        (!status.vcs?.pr || (needCiChecks && !status.vcs.pr.ciChecks)) &&
        reviewMod
      ) {
        if (isHardDeadlineExceeded()) {
          hasAbandonedChildren = true;
          break postRaceEnrichers;
        }
        const reviewSoftTimeoutMs =
          softDeadlineMs !== undefined
            ? Math.max(0, Math.floor(softDeadlineMs - performance.now()))
            : undefined;
        if (reviewSoftTimeoutMs === undefined || reviewSoftTimeoutMs > 0) {
          const reviewOutcome = await raceWithDeadline(
            reviewMod.enrichReview(status, {
              ...(options?.now !== undefined ? { now: options.now } : {}),
              cacheDir: effectiveCacheDir,
              needCiChecks,
              ...(options?.env ? { env: options.env } : {}),
              ...(reviewSoftTimeoutMs !== undefined ? { softTimeoutMs: reviewSoftTimeoutMs } : {}),
              onSoftTimeout: () => {
                hasAbandonedChildren = true;
              },
            }),
            softDeadlineMs,
            status,
            () => {
              hasAbandonedChildren = true;
            },
          );
          status = reviewOutcome.value;
        } else {
          hasAbandonedChildren = true;
        }
      }
    }
  } else if (!effectiveSkipEnrichers && isHardDeadlineExceeded()) {
    hasAbandonedChildren = true;
  }

  const effectiveAllowCustomCommands = isHardDeadlineExceeded()
    ? false
    : options?.allowCustomCommands;

  return renderFromContext(
    status,
    resolvedConfig,
    now,
    startMs,
    effectiveAllowCustomCommands,
    configWarnings,
    hasAbandonedChildren,
    effectiveCacheDir,
  );
}
