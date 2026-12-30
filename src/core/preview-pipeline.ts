import { colorLevelToNumber, type ColorLevel } from '../config/constants.js';
import { resolveConfigForHarness } from '../config/fast-load.js';
import type { StatuslineConfig } from '../config/schema.js';
import { loadConfigSafe } from '../config/store.js';
import { getMockStatusContext } from '../adapters/fixtures.js';
import { renderCodexTreePreviewAnsi, type CodexUiTree } from '../render/codex-ui.js';
import type { RenderedLine } from '../render/ir.js';
import { renderFromContext } from './pipeline.js';
import type { NormalizedStatusContext, PrimaryHarnessId } from './types.js';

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
