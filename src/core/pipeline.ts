import {
  colorLevelToNumber,
  type ColorLevel,
  type StatuslineConfig,
  type WidgetType,
} from '../config/schema.js';
import { loadConfigSafe, resolveConfigForHarness } from '../config/store.js';
import { getMockStatusContext } from '../adapters/fixtures.js';
import { parsePayload } from '../adapters/registry.js';
import { enrichGit } from '../enrichers/git.js';
import { enrichGrokSpeed, enrichGrokUsage } from '../enrichers/grok-usage.js';
import { enrichReview } from '../enrichers/review.js';
import { enrichStartupCache } from '../enrichers/startup-cache.js';
import { enrichTranscript } from '../enrichers/transcript.js';
import { renderAnsi } from '../render/ansi.js';
import {
  renderCodexTreePreviewAnsi,
  renderCodexUiTree,
  type CodexUiTree,
} from '../render/codex-ui.js';
import type { RenderedLine } from '../render/ir.js';
import { renderPlain } from '../render/plain.js';
import { getIconSet, getTheme } from '../render/themes.js';
import { evaluateLines } from '../widgets/registry.js';
import type {
  NormalizedStatusContext,
  PrimaryHarnessId,
  RenderPipelineOptions,
  ResolvedStatuslineConfig,
  WidgetContext,
} from './types.js';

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

  const lines = await evaluateLines(resolvedConfig.lines, widgetCtx);
  const ansi = renderAnsi(lines, resolvedConfig, status);
  const plain = renderPlain(lines, resolvedConfig);
  const codexTree =
    status.harness.id === 'codex' ? renderCodexUiTree(lines, resolvedConfig, status) : undefined;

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
 * Enrich (Git + Transcript + lazy Grok usage in parallel, then Grok session speed,
 * Startup telemetry cache, and lazy PR/MR review ONLY when `pr-status` is active) ->
 * Evaluate widgets -> Render ANSI / Plain / Codex UI Tree.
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
    const loaded = loadConfigSafe();
    rawConfig = loaded.config;
    if (loaded.hasError && loaded.warnings.length > 0) {
      loadedWarnings = loaded.warnings;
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
    const needTurns = activeWidgets.has('turn-count');
    const needSpeed = activeWidgets.has('token-speed') || activeWidgets.has('api-duration');
    const needSessionCache = activeWidgets.has('cache-rate');
    const needGrokUsage =
      status.harness.id === 'grok' &&
      (activeWidgets.has('rate-limit-5h') || activeWidgets.has('rate-limit-weekly'));

    const [gitOutcome, transcriptOutcome, grokOutcome] = await Promise.allSettled([
      enrichGit(status, { now, cacheDir: options?.cacheDir }),
      enrichTranscript(status, { needTurns, needSpeed, needSessionCache }),
      needGrokUsage ? enrichGrokUsage(status, { now }) : Promise.resolve(status),
    ]);

    if (gitOutcome.status === 'fulfilled') {
      status = {
        ...status,
        vcs: gitOutcome.value.vcs,
      };
    }

    if (transcriptOutcome.status === 'fulfilled') {
      status = {
        ...status,
        session: transcriptOutcome.value.session,
        tokens: transcriptOutcome.value.tokens,
        ...(transcriptOutcome.value.promptCache
          ? { promptCache: transcriptOutcome.value.promptCache }
          : {}),
        ...(transcriptOutcome.value.speed ? { speed: transcriptOutcome.value.speed } : {}),
        contextWindow: transcriptOutcome.value.contextWindow,
      };
    }

    if (grokOutcome.status === 'fulfilled' && grokOutcome.value.quotas) {
      status = {
        ...status,
        quotas: grokOutcome.value.quotas,
      };
    }

    if (status.harness.id === 'grok' && !status.speed && activeWidgets.has('token-speed')) {
      status = enrichGrokSpeed(status, { now, cacheDir: options?.cacheDir });
    }

    status = await enrichStartupCache(status, { now, cacheDir: options?.cacheDir });

    // Lazily invoke PR/MR review enricher ONLY when `pr-status` is active and PR is not already native
    if (activeWidgets.has('pr-status') && !status.vcs?.pr) {
      status = await enrichReview(status, { now, cacheDir: options?.cacheDir });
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
