import {
  colorLevelToNumber,
  type ColorLevel,
  type StatuslineConfig,
  type WidgetType,
} from '../config/schema.js';
import { loadConfigSafe, resolveConfigForHarness } from '../config/store.js';
import { getMockStatusContext } from '../adapters/fixtures.js';
import { parsePayload } from '../adapters/registry.js';
import { getContextWindowMeta } from '../adapters/shared.js';
import { trackApiSpeed } from '../enrichers/api-speed.js';
import { getDefaultCacheDir } from '../enrichers/cache.js';
import { enrichClaudeSkills } from '../enrichers/claude-hooks.js';
import {
  enrichClaudeSessionRegistryName,
  enrichClaudeSettings,
  readClaudeLocalGlobalConfig,
} from '../enrichers/claude-settings.js';
import {
  enrichCodexRolloutCompactions,
  enrichCodexSubagentTokens,
} from '../enrichers/codex-subagents.js';
import { readCodexSpeed } from '../enrichers/codex-speed.js';
import { enrichGit, resolveWorkspaceCwd } from '../enrichers/git.js';
import {
  enrichGrokSessionClock,
  enrichGrokSpeed,
  enrichGrokTurnCount,
  enrichGrokUsage,
} from '../enrichers/grok-usage.js';
import { detectJjRoot, enrichJj } from '../enrichers/jj.js';
import { enrichProjectCost } from '../enrichers/project-cost.js';
import { enrichReview } from '../enrichers/review.js';
import { enrichStartupCache } from '../enrichers/startup-cache.js';
import {
  enrichAgySessionClock,
  enrichAgySessionName,
  enrichTranscript,
} from '../enrichers/transcript.js';
import {
  getUsageHistoryProfileHash,
  recordAndForecastFiveHourBlock,
} from '../enrichers/usage-history.js';
import { prependConfigWarningSegment, renderAnsi } from '../render/ansi.js';
import {
  renderCodexTreePreviewAnsi,
  renderCodexUiTree,
  type CodexUiTree,
} from '../render/codex-ui.js';
import type { RenderedLine } from '../render/ir.js';
import { renderPlain } from '../render/plain.js';
import { getIconSet, getTheme } from '../render/themes.js';
import { setFiveHourForecast } from '../widgets/quota.js';
import { evaluateLines } from '../widgets/registry.js';
import type {
  GitExecutionMode,
  GitProbeRequirements,
  GitUntrackedMode,
  NormalizedStatusContext,
  PrimaryHarnessId,
  RenderPipelineOptions,
  ResolvedStatuslineConfig,
  WidgetContext,
} from './types.js';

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

export interface PreviewRenderOptions {
  config?: StatuslineConfig;
  terminalWidth?: number;
  /** Optional color capability override (e.g. `'none'` under `NO_COLOR`); defaults to truecolor (`3`). */
  colorLevel?: ColorLevel;
  now?: number;
  /**
   * Allow executing `custom-command` shell widgets during preview.
   * Defaults to `false` so live TUI editing and previewing shared configs never spawn shells.
   */
  allowCustomCommands?: boolean;
}

export interface PreviewRenderResult {
  ansi: string;
  codexTree?: CodexUiTree;
  plain: string;
  lines: RenderedLine[];
  status: NormalizedStatusContext;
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

async function enrichVcs(
  status: NormalizedStatusContext,
  options: {
    now?: number;
    cacheDir?: string;
    cacheTtlSeconds?: number;
    env?: NodeJS.ProcessEnv;
    softDeadlineMs?: number;
    requirements?: GitProbeRequirements;
    executionMode?: GitExecutionMode;
    onAbandonedChildPids?: (pids: number[]) => void;
    onOneshotTimeout?: () => void;
  },
): Promise<NormalizedStatusContext> {
  const cwd = resolveWorkspaceCwd(status.workspace);
  const isJjRepo = status.vcs?.type === 'jj' || Boolean(cwd && detectJjRoot(cwd));
  if (isJjRepo) {
    const jjSoftTimeoutMs =
      options.softDeadlineMs !== undefined
        ? Math.max(0, Math.floor(options.softDeadlineMs - performance.now()))
        : undefined;
    const jjEnriched = await enrichJj(status, {
      ...(options.now !== undefined ? { now: options.now } : {}),
      cacheDir: options.cacheDir,
      cacheTtlSeconds: options.cacheTtlSeconds,
      ...(options.env ? { env: options.env } : {}),
      ...(jjSoftTimeoutMs !== undefined ? { softTimeoutMs: jjSoftTimeoutMs } : {}),
    });
    if (jjEnriched.vcs?.type === 'jj') {
      return jjEnriched;
    }
    // If `enrichJj` exhausted the shared soft budget (background `jj` probe still warming),
    // avoid spawning redundant git subprocesses past the deadline.
    if (
      options.softDeadlineMs !== undefined &&
      Math.floor(options.softDeadlineMs - performance.now()) <= 5
    ) {
      return jjEnriched;
    }
  }
  const gitSoftTimeoutMs =
    options.softDeadlineMs !== undefined
      ? Math.max(1, Math.floor(options.softDeadlineMs - performance.now()))
      : undefined;
  return enrichGit(status, {
    ...(options.now !== undefined ? { now: options.now } : {}),
    cacheDir: options.cacheDir,
    cacheTtlSeconds: options.cacheTtlSeconds,
    ...(options.env ? { env: options.env } : {}),
    ...(gitSoftTimeoutMs !== undefined ? { softTimeoutMs: gitSoftTimeoutMs } : {}),
    ...(options.requirements ? { requirements: options.requirements } : {}),
    ...(options.executionMode ? { executionMode: options.executionMode } : {}),
    ...(options.onAbandonedChildPids ? { onAbandonedChildPids: options.onAbandonedChildPids } : {}),
    ...(options.onOneshotTimeout ? { onOneshotTimeout: options.onOneshotTimeout } : {}),
  });
}

async function renderFromContext(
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
  const codexTree =
    status.harness.id === 'codex'
      ? renderCodexUiTree(lines, resolvedConfig, status, renderOpts)
      : undefined;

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
  let rawConfig: StatuslineConfig;
  let loadedWarnings: string[] | undefined;
  if (options?.config) {
    rawConfig = options.config;
  } else {
    const loaded = loadConfigSafe(options?.env ? { env: options.env } : undefined);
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

  let status = parsePayload(rawPayload, {
    harness: options?.harness,
    terminalWidth: options?.terminalWidth,
    colorLevel: options?.colorLevel,
    ...(options?.env ? { env: options.env } : {}),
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

  const resolvedConfig = resolveConfigForHarness(rawConfig, status.harness.id);
  const activeWidgets = collectActiveWidgetTypes(resolvedConfig);
  let hasAbandonedChildren = false;
  const explicitCacheDir = options?.cacheDir?.trim() || undefined;
  const envCacheDir =
    !explicitCacheDir && options?.env && options.env !== process.env
      ? getDefaultCacheDir(options.env)
      : undefined;
  const effectiveCacheDir =
    explicitCacheDir ??
    (envCacheDir && envCacheDir !== getDefaultCacheDir(process.env) ? envCacheDir : undefined);

  if (!options?.skipEnrichers) {
    const softBudgetMs =
      typeof options?.gitSoftTimeoutMs === 'number' &&
      Number.isFinite(options.gitSoftTimeoutMs) &&
      options.gitSoftTimeoutMs > 0
        ? Math.max(1, Math.floor(options.gitSoftTimeoutMs))
        : undefined;
    const softDeadlineMs = softBudgetMs !== undefined ? startMs + softBudgetMs : undefined;
    const gitRequirements = resolveGitProbeRequirements(resolvedConfig);
    const needVcs = gitRequirements !== null;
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
    const claudeSettingsOpts =
      options?.env || effectiveCacheDir !== undefined
        ? {
            ...(options?.env ? { env: options.env } : {}),
            ...(effectiveCacheDir !== undefined ? { cacheDir: effectiveCacheDir } : {}),
          }
        : undefined;
    // Resolve local Claude `.claude.json` once before `enrichStartupCache` so startup-cache
    // lookups and writes use the email-scoped key and `enrichClaudeSettings` never re-reads
    // `.claude.json` (`enrichClaudeSettings` still runs after `enrichTranscript` and
    // `enrichStartupCache` so `contextWindow.usablePercent` uses hydrated totals/maxTokens).
    let legacyAutoCompactEnabled: boolean | null | undefined;
    if (needClaudeSettings && !status.harness.accountEmail) {
      const localGlobal = readClaudeLocalGlobalConfig(claudeSettingsOpts);
      legacyAutoCompactEnabled = localGlobal.autoCompactEnabled ?? null;
      if (localGlobal.accountEmail) {
        status = {
          ...status,
          harness: { ...status.harness, accountEmail: localGlobal.accountEmail },
        };
      }
    }

    const statusBeforeEnrich = status;
    const grokTools: [number, number][] = [];
    const [vcsOutcome, transcriptOutcome, grokOutcome, claudeStatusOutcome] =
      await Promise.allSettled([
        needVcs
          ? enrichVcs(status, {
              ...(options?.now !== undefined ? { now: options.now } : {}),
              cacheDir: effectiveCacheDir,
              cacheTtlSeconds: resolvedConfig.cache?.gitTtlSeconds,
              ...(options?.env ? { env: options.env } : {}),
              ...(softDeadlineMs !== undefined ? { softDeadlineMs } : {}),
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
            })
          : Promise.resolve(status),
        enrichTranscript(status, {
          needTurns,
          needCompactions,
          needSpeed,
          ...(needSpeed && status.harness.id === 'grok' && !status.speed
            ? { onToolInterval: (start: number, end: number) => grokTools.push([start, end]) }
            : {}),
          ...(speedWindowSeconds !== undefined ? { speedWindowSeconds } : {}),
          needSessionCache,
          needSessionCacheVolumes,
          needSessionTokens,
          needCacheAnchor,
          needSessionName,
          ...(fallbackCacheTtlSeconds !== undefined ? { fallbackCacheTtlSeconds } : {}),
          ...(effectiveCacheDir !== undefined ? { cacheDir: effectiveCacheDir } : {}),
          ...(options?.env ? { env: options.env } : {}),
          now,
        }),
        needGrokUsage
          ? enrichGrokUsage(status, {
              now,
              ...(options?.env ? { env: options.env } : {}),
            })
          : Promise.resolve(status),
        // Loaded on demand: `claude-status` pulls in `http`/`https`/`net`/`tls` (~30ms of
        // module loading) that the hot render path must not pay unless the widget is active.
        needClaudeStatus
          ? import('../enrichers/claude-status.js').then(({ enrichClaudeStatus }) =>
              enrichClaudeStatus(statusBeforeEnrich, {
                now,
                cacheDir: effectiveCacheDir,
                ...(options?.env ? { env: options.env } : {}),
              }),
            )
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

    if (activeWidgets.has('token-speed') && statusBeforeEnrich.speed === status.speed) {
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
      const speed = await readCodexSpeed(
        status.session.id,
        status.tokens.output,
        now,
        options?.env,
        speedWindowSeconds,
      );
      if (speed) status = { ...status, speed };
    }

    if (needSessionTokens && status.harness.id === 'codex') {
      status = await enrichCodexSubagentTokens(status, {
        now,
        ...(effectiveCacheDir !== undefined ? { cacheDir: effectiveCacheDir } : {}),
        ...(options?.env ? { env: options.env } : {}),
      });
    }

    if (needCompactions && status.harness.id === 'codex') {
      const codexRolloutSoftTimeoutMs =
        softDeadlineMs !== undefined
          ? Math.max(0, Math.min(100, Math.floor(softDeadlineMs - performance.now())))
          : undefined;
      if (codexRolloutSoftTimeoutMs === undefined || codexRolloutSoftTimeoutMs > 5) {
        status = await enrichCodexRolloutCompactions(status, {
          now,
          ...(effectiveCacheDir !== undefined ? { cacheDir: effectiveCacheDir } : {}),
          ...(options?.env ? { env: options.env } : {}),
          ...(codexRolloutSoftTimeoutMs !== undefined
            ? { softTimeoutMs: codexRolloutSoftTimeoutMs }
            : {}),
        });
      }
    }

    if (activeWidgets.has('session-name') && !status.session.name) {
      if (status.harness.id === 'agy') {
        status = enrichAgySessionName(status, options?.env ? { env: options.env } : undefined);
      } else if (status.harness.id === 'claude') {
        status = enrichClaudeSessionRegistryName(status, claudeSettingsOpts);
      }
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

    if (status.harness.id === 'claude' && activeWidgets.has('skills')) {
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
      // Only the host supplies cumulative API time. A transcript-derived duration
      // may cover just the tail and cannot be differenced against the session ledger.
      const measured = enrichGrokSpeed(statusBeforeEnrich, {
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
      status = enrichGrokTurnCount(status, {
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
        status = enrichGrokSessionClock(status, { now, cacheDir: effectiveCacheDir });
      } else if (status.harness.id === 'agy' && status.session.durationMs === undefined) {
        status = enrichAgySessionClock(status, { now, cacheDir: effectiveCacheDir });
      }
    }

    status = await enrichStartupCache(status, { now, cacheDir: effectiveCacheDir });

    const needProjectCost = activeWidgets.has('project-cost');
    const hasPositiveSessionCost =
      typeof status.cost?.totalUsd === 'number' &&
      Number.isFinite(status.cost.totalUsd) &&
      status.cost.totalUsd > 0;
    if (needProjectCost || hasPositiveSessionCost) {
      status = enrichProjectCost(status, {
        now,
        cacheDir: effectiveCacheDir,
        ...(options?.env ? { env: options.env } : {}),
        hydrate: needProjectCost,
      });
    }

    const needClaudeSyntheticContextFix =
      status.harness.id === 'claude' &&
      activeWidgets.has('context-length') &&
      getContextWindowMeta(status.contextWindow)?.usedTokensSynthetic === true;
    if (needClaudeSettings || needClaudeSyntheticContextFix) {
      status = enrichClaudeSettings(status, {
        ...claudeSettingsOpts,
        skipAccountEmail: true,
        ...(legacyAutoCompactEnabled !== undefined ? { legacyAutoCompactEnabled } : {}),
      });
    }

    if (status.quotas?.fiveHour && needsFiveHourForecast(resolvedConfig)) {
      const claudeFallbackEmail =
        status.harness.id === 'claude' && !status.harness.accountEmail && !needClaudeSettings
          ? readClaudeLocalGlobalConfig(claudeSettingsOpts).accountEmail
          : undefined;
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
    const needPrStatus = activeWidgets.has('pr-status');
    const needCiChecks = activeWidgets.has('git-ci-status');
    if (
      (needPrStatus || needCiChecks) &&
      (!status.vcs?.pr || (needCiChecks && !status.vcs.pr.ciChecks))
    ) {
      const reviewSoftTimeoutMs =
        softDeadlineMs !== undefined
          ? Math.max(0, Math.floor(softDeadlineMs - performance.now()))
          : undefined;
      status = await enrichReview(status, {
        ...(options?.now !== undefined ? { now: options.now } : {}),
        cacheDir: effectiveCacheDir,
        needCiChecks,
        ...(options?.env ? { env: options.env } : {}),
        ...(reviewSoftTimeoutMs !== undefined ? { softTimeoutMs: reviewSoftTimeoutMs } : {}),
      });
    }
  }

  return renderFromContext(
    status,
    resolvedConfig,
    now,
    startMs,
    options?.allowCustomCommands,
    configWarnings,
    hasAbandonedChildren,
    effectiveCacheDir,
  );
}

/**
 * Single source of truth for previewing any primary harness (shared by the Ink TUI
 * `StatusLinePreview` and the `xsl preview` CLI subcommand).
 * Uses rich mock telemetry with zero disk/git enrichment overhead (`skipEnrichers`),
 * disables `custom-command` shell execution by default, and renders Codex previews via
 * `renderCodexTreePreviewAnsi`.
 */
export async function renderPreviewForHarness(
  harnessId: PrimaryHarnessId,
  options?: PreviewRenderOptions,
): Promise<PreviewRenderResult> {
  const startMs = performance.now();
  const now = options?.now ?? Date.now();
  const rawConfig = options?.config ?? loadConfigSafe().config;

  const terminalColorLevel =
    options?.colorLevel !== undefined ? colorLevelToNumber(options.colorLevel) : 3;

  const status = getMockStatusContext(harnessId, {
    terminalWidth: options?.terminalWidth,
    colorLevel: terminalColorLevel,
    now,
  });

  const baseResolved = resolveConfigForHarness(rawConfig, status.harness.id);
  const resolvedConfig =
    options?.colorLevel !== undefined
      ? { ...baseResolved, colorLevel: options.colorLevel }
      : baseResolved;
  const result = await renderFromContext(
    status,
    resolvedConfig,
    now,
    startMs,
    options?.allowCustomCommands ?? false,
  );

  if (harnessId === 'codex') {
    const codexTree = result.codexTree ?? null;
    const effectiveColorLevel = Math.min(
      terminalColorLevel,
      colorLevelToNumber(resolvedConfig.colorLevel),
    );
    const codexAnsi = renderCodexTreePreviewAnsi(
      codexTree,
      status.terminal.width,
      effectiveColorLevel > 0,
    );
    return {
      ansi: codexAnsi,
      codexTree,
      plain: result.plain,
      lines: result.lines,
      status: result.status,
    };
  }

  return {
    ansi: result.ansi,
    plain: result.plain,
    lines: result.lines,
    status: result.status,
  };
}
