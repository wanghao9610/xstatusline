import fs from 'node:fs';
import {
  colorLevelToNumber,
  type ColorLevel,
  type StatuslineConfig,
  type WidgetType,
} from '../config/schema.js';
import { loadConfigSafe, resolveConfigForHarness } from '../config/store.js';
import { getMockStatusContext } from '../adapters/fixtures.js';
import { parsePayload } from '../adapters/registry.js';
import { getDefaultCacheDir } from '../enrichers/cache.js';
import { enrichClaudeSkills } from '../enrichers/claude-hooks.js';
import { enrichClaudeSettings, readClaudeLocalAccountEmail } from '../enrichers/claude-settings.js';
import { enrichClaudeStatus } from '../enrichers/claude-status.js';
import { CLAUDE_USAGE_IDLE_REFRESH_MS, enrichClaudeUsage } from '../enrichers/claude-usage.js';
import { enrichGit, resolveWorkspaceCwd } from '../enrichers/git.js';
import { enrichGrokSpeed, enrichGrokUsage } from '../enrichers/grok-usage.js';
import { detectJjRoot, enrichJj } from '../enrichers/jj.js';
import { enrichReview } from '../enrichers/review.js';
import { enrichStartupCache, peekStartupCacheQuotas } from '../enrichers/startup-cache.js';
import { enrichTranscript } from '../enrichers/transcript.js';
import { recordAndForecastFiveHourBlock } from '../enrichers/usage-history.js';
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
  NormalizedStatusContext,
  PrimaryHarnessId,
  RenderPipelineOptions,
  ResolvedStatuslineConfig,
  WidgetContext,
} from './types.js';

const VCS_WIDGET_TYPES: readonly WidgetType[] = [
  'git-branch',
  'git-changes',
  'git-sha',
  'git-worktree',
  'git-remote',
  'git-fork',
  'git-ci-status',
  'pr-status',
  'vcs-revision',
  'git-root-dir',
];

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

function isClaudeTranscriptIdle(transcriptPath: string | undefined, now: number): boolean {
  if (!transcriptPath || transcriptPath.trim().length === 0) {
    return false;
  }
  try {
    const stat = fs.statSync(transcriptPath);
    if (!stat.isFile()) {
      return false;
    }
    return now - stat.mtimeMs > CLAUDE_USAGE_IDLE_REFRESH_MS;
  } catch {
    return false;
  }
}

function isMissingNeededClaudeRateLimit(
  status: NormalizedStatusContext,
  config: ResolvedStatuslineConfig,
  activeWidgets: Set<WidgetType>,
  startupCachedQuotas?: { hasFiveHour: boolean; hasWeekly: boolean },
): boolean {
  const hasFiveHour = Boolean(status.quotas?.fiveHour || startupCachedQuotas?.hasFiveHour);
  const hasWeekly = Boolean(status.quotas?.weekly || startupCachedQuotas?.hasWeekly);

  if (activeWidgets.has('rate-limit-5h') && !hasFiveHour) {
    return true;
  }
  if (activeWidgets.has('rate-limit-weekly') && !hasWeekly) {
    return true;
  }
  for (const line of config.lines) {
    for (const widget of line) {
      if (widget.type !== 'quota-timer') {
        continue;
      }
      const win = widget.window ?? '5h';
      if (win === '5h' && !hasFiveHour) {
        return true;
      }
      if (win === 'weekly' && !hasWeekly) {
        return true;
      }
    }
  }
  return false;
}

function shouldEnrichClaudeUsage(
  status: NormalizedStatusContext,
  config: ResolvedStatuslineConfig,
  activeWidgets: Set<WidgetType>,
  now: number,
  cacheDir?: string,
): boolean {
  if (status.harness.id !== 'claude') {
    return false;
  }
  if (activeWidgets.has('extra-usage') || activeWidgets.has('model-quota')) {
    return true;
  }
  for (const line of config.lines) {
    for (const widget of line) {
      if (widget.type === 'quota-timer' && widget.window === 'fable') {
        return true;
      }
    }
  }
  const hasRateLimitWidget =
    activeWidgets.has('rate-limit-5h') ||
    activeWidgets.has('rate-limit-weekly') ||
    activeWidgets.has('quota-timer');
  if (!hasRateLimitWidget) {
    return false;
  }
  if (isClaudeTranscriptIdle(status.session.transcriptPath, now)) {
    return true;
  }
  if (isMissingNeededClaudeRateLimit(status, config, activeWidgets)) {
    const startupCached = peekStartupCacheQuotas(status, { now, cacheDir });
    return isMissingNeededClaudeRateLimit(status, config, activeWidgets, startupCached);
  }
  return false;
}

async function enrichVcs(
  status: NormalizedStatusContext,
  options: { now?: number; cacheDir?: string; cacheTtlSeconds?: number; gitSoftTimeoutMs?: number },
): Promise<NormalizedStatusContext> {
  const cwd = resolveWorkspaceCwd(status.workspace);
  const isJjRepo = status.vcs?.type === 'jj' || Boolean(cwd && detectJjRoot(cwd));
  if (isJjRepo) {
    const jjEnriched = await enrichJj(status, options);
    if (jjEnriched.vcs?.type === 'jj') {
      return jjEnriched;
    }
  }
  return enrichGit(status, {
    ...(options.now !== undefined ? { now: options.now } : {}),
    cacheDir: options.cacheDir,
    cacheTtlSeconds: options.cacheTtlSeconds,
    ...(options.gitSoftTimeoutMs !== undefined ? { softTimeoutMs: options.gitSoftTimeoutMs } : {}),
  });
}

async function renderFromContext(
  status: NormalizedStatusContext,
  resolvedConfig: ResolvedStatuslineConfig,
  now: number,
  startMs: number,
  allowCustomCommands?: boolean,
  configWarnings?: string[],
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
  };
}

/**
 * Full statusline rendering pipeline:
 * Load config -> Parse payload -> Resolve per-harness overrides ->
 * Lazily enrich ONLY active widget dependencies (JJ/Git, Transcript, Grok usage/speed,
 * Claude settings/status/skills/OAuth usage, Startup telemetry cache, 5h forecast history,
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
    const { durationMs, turnDurationMs, turnCount } = options.codexSessionState;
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

    if (mergeDurationMs || mergeTurnDurationMs || mergeTurnCount) {
      status = {
        ...status,
        session: {
          ...status.session,
          ...(mergeDurationMs ? { durationMs } : {}),
          ...(mergeTurnDurationMs ? { turnDurationMs } : {}),
          ...(mergeTurnCount ? { turnCount } : {}),
        },
      };
    }
  }

  const resolvedConfig = resolveConfigForHarness(rawConfig, status.harness.id);
  const activeWidgets = collectActiveWidgetTypes(resolvedConfig);

  if (!options?.skipEnrichers) {
    const explicitCacheDir = options?.cacheDir?.trim() || undefined;
    const effectiveCacheDir =
      explicitCacheDir ??
      (options?.env && options.env !== process.env ? getDefaultCacheDir(options.env) : undefined);
    const needVcs = hasAnyWidget(activeWidgets, VCS_WIDGET_TYPES);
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
    const needSessionCacheVolumes = hasCacheIoSession || activeWidgets.has('tokens-cached');
    const needSessionCache = hasCacheRateSession || needSessionCacheVolumes;
    const needCacheAnchor =
      status.harness.id === 'claude' && (activeWidgets.has('cache-timer') || hasCacheRateWithTtl);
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
    const claudeSettingsOpts = options?.env ? { env: options.env } : undefined;
    // Resolve local Claude account email before peeking the startup cache so
    // `peekStartupCacheQuotas` queries the same email-scoped key that `enrichStartupCache`
    // writes/hydrates (`enrichClaudeSettings` still runs after `enrichTranscript` and
    // `enrichStartupCache` so `contextWindow.usablePercent` uses hydrated totals/maxTokens).
    if (needClaudeSettings && !status.harness.accountEmail) {
      const localEmail = readClaudeLocalAccountEmail(claudeSettingsOpts);
      if (localEmail) {
        status = {
          ...status,
          harness: { ...status.harness, accountEmail: localEmail },
        };
      }
    }
    const needClaudeUsage = shouldEnrichClaudeUsage(
      status,
      resolvedConfig,
      activeWidgets,
      now,
      effectiveCacheDir,
    );

    const [vcsOutcome, transcriptOutcome, grokOutcome, claudeStatusOutcome, claudeUsageOutcome] =
      await Promise.allSettled([
        needVcs
          ? enrichVcs(status, {
              ...(options?.now !== undefined ? { now: options.now } : {}),
              cacheDir: effectiveCacheDir,
              cacheTtlSeconds: resolvedConfig.cache?.gitTtlSeconds,
              ...(options?.gitSoftTimeoutMs !== undefined
                ? { gitSoftTimeoutMs: options.gitSoftTimeoutMs }
                : {}),
            })
          : Promise.resolve(status),
        enrichTranscript(status, {
          needTurns,
          needCompactions,
          needSpeed,
          ...(speedWindowSeconds !== undefined ? { speedWindowSeconds } : {}),
          needSessionCache,
          needSessionCacheVolumes,
          needCacheAnchor,
          ...(fallbackCacheTtlSeconds !== undefined ? { fallbackCacheTtlSeconds } : {}),
          ...(effectiveCacheDir !== undefined ? { cacheDir: effectiveCacheDir } : {}),
          now,
        }),
        needGrokUsage ? enrichGrokUsage(status, { now }) : Promise.resolve(status),
        needClaudeStatus
          ? enrichClaudeStatus(status, { now, cacheDir: effectiveCacheDir })
          : Promise.resolve(status),
        needClaudeUsage
          ? enrichClaudeUsage(status, {
              now,
              cacheDir: effectiveCacheDir,
              ...(options?.env ? { env: options.env } : {}),
            })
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

    if (claudeUsageOutcome.status === 'fulfilled' && claudeUsageOutcome.value.quotas) {
      status = {
        ...status,
        quotas: claudeUsageOutcome.value.quotas,
      };
    }

    if (status.harness.id === 'claude' && activeWidgets.has('skills')) {
      status = enrichClaudeSkills(status, {
        now,
        cacheDir: effectiveCacheDir,
        ...(options?.env ? { env: options.env } : {}),
      });
    }

    if (status.harness.id === 'grok' && !status.speed && activeWidgets.has('token-speed')) {
      status = enrichGrokSpeed(status, { now, cacheDir: effectiveCacheDir });
    }

    status = await enrichStartupCache(status, { now, cacheDir: effectiveCacheDir });

    if (needClaudeSettings) {
      status = enrichClaudeSettings(status, { ...claudeSettingsOpts, skipAccountEmail: true });
    }

    if (status.quotas?.fiveHour && needsFiveHourForecast(resolvedConfig)) {
      const forecast = recordAndForecastFiveHourBlock(status.quotas.fiveHour, {
        now,
        cacheDir: effectiveCacheDir,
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
      status = await enrichReview(status, {
        now,
        cacheDir: effectiveCacheDir,
        needCiChecks,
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
