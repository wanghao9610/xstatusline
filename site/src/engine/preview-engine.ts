import { getMockStatusContext } from '@xsl/adapters/fixtures.js';
import { createDefaultConfig, DEFAULT_CONFIG } from '@xsl/config/defaults.js';
import {
  NUMBER_FORMAT_KINDS,
  StatuslineConfigSchema,
  WIDGET_TYPES,
  type CacheSettings,
  type GlobalNumberFormat,
  type HarnessOverrideConfig,
  type LineConfig,
  type StatuslineConfig,
  type WidgetConfig,
  type WidgetType,
} from '@xsl/config/schema.js';
import {
  PRIMARY_HARNESS_IDS,
  type HarnessId,
  type NormalizedStatusContext,
  type PrimaryHarnessId,
  type ResolvedStatuslineConfig,
  type WidgetCategory,
  type WidgetCompatLevel,
  type WidgetCompatMap,
  type WidgetContext,
  type WidgetDefinition,
} from '@xsl/core/types.js';
import {
  buildGradientSpans,
  isGradientSpec,
  parseGradientSpec,
  sampleGradientHex,
  sampleGradientOklabHex,
  STATUSLINE_GRADIENT_PRESETS,
  STATUSLINE_GRADIENT_PRESET_NAMES,
  type StatuslineGradientPresetName,
} from '@xsl/render/gradient.js';
import {
  normalizeRenderedLine,
  type RenderedLine,
  type RenderedSegment,
} from '@xsl/render/ir.js';
import {
  getIconSet,
  getTheme,
  ICON_STYLES,
  POWERLINE_GLYPHS,
  POWERLINE_STYLES,
  resolveSemanticColor,
  THEME_IDS,
  THEMES,
  type IconStyle,
  type PowerlineStyle,
  type ThemeId,
  type ThemePalette,
} from '@xsl/render/themes.js';
import { displayWidth, stripAnsiCodes, truncateAnsi } from '@xsl/render/width.js';
import {
  evaluateLines,
  getWidgetDefinition,
  listWidgetDefinitions,
} from '@xsl/widgets/registry.js';

export type HarnessTabId = PrimaryHarnessId;
export type WidthPreset = 'auto' | 120 | 80 | 60;

export interface EvaluatedPreview {
  harness: PrimaryHarnessId;
  config: ResolvedStatuslineConfig;
  theme: ThemePalette;
  lines: RenderedLine[];
  effectiveWidth: number;
  protocol: 'stdin-ansi' | 'mcp-ui-tree';
  configPath: string;
}

const HARNESS_META: Record<
  PrimaryHarnessId,
  { protocol: 'stdin-ansi' | 'mcp-ui-tree'; configPath: string }
> = {
  claude: {
    protocol: 'stdin-ansi',
    configPath: '~/.claude/settings.json',
  },
  agy: {
    protocol: 'stdin-ansi',
    configPath: '~/.gemini/antigravity-cli/settings.json',
  },
  grok: {
    protocol: 'stdin-ansi',
    configPath: '~/.grok/config.toml',
  },
  codex: {
    protocol: 'mcp-ui-tree',
    configPath: '~/.codex/config.toml',
  },
  pi: {
    protocol: 'stdin-ansi',
    configPath: '~/.pi/agent/extensions/xstatusline.ts',
  },
};

function mergeGlobalNumberFormat(
  base: GlobalNumberFormat | undefined,
  override: GlobalNumberFormat | undefined,
): GlobalNumberFormat | undefined {
  if (!base && !override) {
    return undefined;
  }
  const merged: GlobalNumberFormat = {};
  for (const kind of NUMBER_FORMAT_KINDS) {
    const baseEntry = base?.[kind];
    const overrideEntry = override?.[kind];
    if (baseEntry || overrideEntry) {
      merged[kind] = {
        ...baseEntry,
        ...overrideEntry,
      };
    }
  }
  return Object.keys(merged).length > 0 ? merged : undefined;
}

function mergeCacheSettings(
  base: CacheSettings | undefined,
  override: CacheSettings | undefined,
): CacheSettings | undefined {
  if (!base && !override) {
    return undefined;
  }
  return {
    ...base,
    ...override,
  };
}

/**
 * Pure browser mirror of `resolveConfigForHarness` from `src/config/store.ts`
 * (zero `node:fs` dependencies). Deep-merges `config.overrides?.[harness]` onto the global
 * config without mutating `config`.
 */
export function resolveConfigForHarnessBrowser(
  config: StatuslineConfig,
  harness: PrimaryHarnessId,
): ResolvedStatuslineConfig {
  const override: HarnessOverrideConfig | undefined = config.overrides?.[harness];

  let mergedPowerline = override?.powerline
    ? {
        ...config.powerline,
        ...override.powerline,
      }
    : { ...config.powerline };

  if (override?.powerline?.style && override.powerline.style !== config.powerline.style) {
    const prevGlyphs = POWERLINE_GLYPHS[config.powerline.style];
    const nextGlyphs = POWERLINE_GLYPHS[override.powerline.style];

    mergedPowerline = {
      ...mergedPowerline,
      ...(override.powerline.endCap === undefined && config.powerline.endCap === prevGlyphs.endCap
        ? { endCap: nextGlyphs.endCap }
        : {}),
      ...(override.powerline.startCap === undefined &&
      config.powerline.startCap === prevGlyphs.startCap
        ? { startCap: nextGlyphs.startCap }
        : {}),
    };
  }

  const mergedCodex =
    config.codex || override?.codex
      ? {
          mode: override?.codex?.mode ?? config.codex?.mode ?? 'mcp',
          maxItems: override?.codex?.maxItems ?? config.codex?.maxItems,
          compact: override?.codex?.compact ?? config.codex?.compact ?? false,
        }
      : undefined;

  const maxLines = override?.maxLines ?? config.maxLines;
  const sourceLines = override?.lines ?? config.lines;
  const clonedLines = structuredClone(sourceLines);
  const effectiveLines =
    typeof maxLines === 'number' && maxLines > 0 ? clonedLines.slice(0, maxLines) : clonedLines;

  return {
    version: config.version,
    theme: override?.theme ?? config.theme,
    colorLevel: override?.colorLevel ?? config.colorLevel,
    iconStyle: override?.iconStyle ?? config.iconStyle,
    defaultSeparator: override?.defaultSeparator ?? config.defaultSeparator,
    defaultPadding: override?.defaultPadding ?? config.defaultPadding,
    defaultPaddingSide: override?.defaultPaddingSide ?? config.defaultPaddingSide,
    flexMode: override?.flexMode ?? config.flexMode,
    truncateMode: override?.truncateMode ?? config.truncateMode,
    globalBold: override?.globalBold ?? config.globalBold,
    globalFg: override?.globalFg ?? config.globalFg,
    globalBg: override?.globalBg ?? config.globalBg,
    minimalistMode: override?.minimalistMode ?? config.minimalistMode,
    inheritSeparatorColors: override?.inheritSeparatorColors ?? config.inheritSeparatorColors,
    numberFormat: mergeGlobalNumberFormat(config.numberFormat, override?.numberFormat),
    cache: mergeCacheSettings(config.cache, override?.cache),
    ...(config.update ? { update: { ...config.update } } : {}),
    maxLines,
    powerline: mergedPowerline,
    codex: mergedCodex,
    lines: effectiveLines,
    activeHarness: harness,
  };
}

interface WidgetPill {
  kind: 'pill';
  items: RenderedSegment[];
  priority: number;
}

interface SepItem {
  kind: 'separator';
  segment: RenderedSegment;
}

interface FlexItem {
  kind: 'flex';
  segment: RenderedSegment;
}

type LineItem = WidgetPill | SepItem | FlexItem;

function groupSegmentsIntoItems(line: RenderedLine): LineItem[] {
  const normalized = normalizeRenderedLine(line);
  const items: LineItem[] = [];
  let i = 0;

  while (i < normalized.segments.length) {
    const seg = normalized.segments[i];
    if (seg.kind === 'separator') {
      items.push({ kind: 'separator', segment: seg });
      i += 1;
      continue;
    }
    if (seg.kind === 'flex') {
      items.push({ kind: 'flex', segment: seg });
      i += 1;
      continue;
    }

    const group: RenderedSegment[] = [seg];
    let maxPriority = seg.priority;
    while (group[group.length - 1].mergeWithNext && i + 1 < normalized.segments.length) {
      const next = normalized.segments[i + 1];
      if (next.kind !== 'widget') {
        break;
      }
      group.push(next);
      maxPriority = Math.max(maxPriority, next.priority);
      i += 1;
    }

    items.push({ kind: 'pill', items: group, priority: maxPriority });
    i += 1;
  }

  return items;
}

function itemsToLine(items: LineItem[]): RenderedLine {
  const segments: RenderedSegment[] = [];
  for (const item of items) {
    if (item.kind === 'pill') {
      for (const seg of item.items) {
        segments.push(seg);
      }
    } else {
      segments.push(item.segment);
    }
  }
  return normalizeRenderedLine({ segments });
}

function measurePillInnerWidth(pill: WidgetPill): number {
  let width = 0;
  for (let i = 0; i < pill.items.length; i += 1) {
    const seg = pill.items[i];
    width += displayWidth(stripAnsiCodes(seg.text));
    if (i < pill.items.length - 1 && !seg.mergeNoPad) {
      width += 1;
    }
  }
  return width;
}

function resolvePaddingWidths(config: ResolvedStatuslineConfig): {
  leftPadWidth: number;
  rightPadWidth: number;
} {
  const pad = config.defaultPadding ?? ' ';
  if (!pad) {
    return { leftPadWidth: 0, rightPadWidth: 0 };
  }
  const padW = displayWidth(pad);
  const side = config.defaultPaddingSide ?? 'both';
  return {
    leftPadWidth: side === 'right' ? 0 : padW,
    rightPadWidth: side === 'left' ? 0 : padW,
  };
}

function measureLineItemsWidth(items: LineItem[], config: ResolvedStatuslineConfig): number {
  if (items.length === 0) {
    return 0;
  }
  const usePowerline = config.powerline.enabled && config.colorLevel !== 'none';
  const { leftPadWidth, rightPadWidth } = resolvePaddingWidths(config);
  const runs: LineItem[][] = [[]];
  for (const item of items) {
    if (item.kind === 'flex') {
      runs.push([]);
    } else {
      runs[runs.length - 1].push(item);
    }
  }

  let total = 0;
  const glyphs = POWERLINE_GLYPHS[config.powerline.style];
  const useGlyphs = config.powerline.style !== 'none';
  const startCap =
    config.powerline.startCap !== undefined ? config.powerline.startCap : glyphs.startCap;
  const endCap = config.powerline.endCap !== undefined ? config.powerline.endCap : glyphs.endCap;
  const defaultSepWidth = config.defaultSeparator ? displayWidth(config.defaultSeparator) : 0;

  for (const run of runs) {
    if (run.length === 0) {
      continue;
    }
    if (usePowerline) {
      const pills = run.filter((item): item is WidgetPill => item.kind === 'pill');
      if (pills.length === 0) {
        continue;
      }
      if (useGlyphs && startCap) {
        total += Math.max(1, displayWidth(startCap));
      }
      for (let i = 0; i < pills.length; i += 1) {
        total += leftPadWidth + measurePillInnerWidth(pills[i]) + rightPadWidth;
        if (i < pills.length - 1 && useGlyphs) {
          total += 1;
        }
      }
      if (useGlyphs && endCap) {
        total += Math.max(1, displayWidth(endCap));
      }
    } else {
      for (let i = 0; i < run.length; i += 1) {
        const item = run[i];
        if (item.kind === 'separator') {
          total += displayWidth(stripAnsiCodes(item.segment.text));
          continue;
        }
        if (item.kind === 'pill') {
          const explicitBg = item.items.find((s) => s.bg)?.bg ?? config.globalBg;
          total += measurePillInnerWidth(item);
          if (explicitBg && config.colorLevel !== 'none') {
            total += leftPadWidth + rightPadWidth;
          }
          const next = run[i + 1];
          if (next && next.kind === 'pill' && defaultSepWidth > 0) {
            total += defaultSepWidth;
          }
        }
      }
    }
  }

  const gapCount = runs.length - 1;
  if (gapCount > 0) {
    const hasLeadingEmpty = runs[0].length === 0;
    total += hasLeadingEmpty ? gapCount - 1 : gapCount;
  }

  return total;
}

function dropLowestPriorityPill(items: LineItem[]): LineItem[] | null {
  let lowestIndex = -1;
  let lowestPriority = Infinity;
  let pillCount = 0;

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (item.kind === 'pill') {
      pillCount += 1;
      // Tie-breaker: drop rightmost lowest-priority pill first (matches src/render/ansi.ts)
      if (item.priority <= lowestPriority) {
        lowestPriority = item.priority;
        lowestIndex = i;
      }
    }
  }

  if (pillCount <= 1 || lowestIndex === -1) {
    return null;
  }

  const reduced = items.filter((_, idx) => idx !== lowestIndex);
  return groupSegmentsIntoItems(itemsToLine(reduced));
}

function fitLineToWidth(
  line: RenderedLine,
  config: ResolvedStatuslineConfig,
  maxWidth: number,
): RenderedLine {
  let items = groupSegmentsIntoItems(line);
  if (items.length === 0 || config.truncateMode === 'none') {
    return normalizeRenderedLine(line);
  }

  if (
    (config.truncateMode === 'drop' || config.truncateMode === 'smart') &&
    measureLineItemsWidth(items, config) > maxWidth
  ) {
    while (measureLineItemsWidth(items, config) > maxWidth) {
      const nextItems = dropLowestPriorityPill(items);
      if (!nextItems) {
        break;
      }
      items = nextItems;
    }
  }

  const fittedLine = itemsToLine(items);

  // Soft-truncate remaining text if a single pill still overflows `maxWidth`.
  if (measureLineItemsWidth(items, config) > maxWidth && fittedLine.segments.length > 0) {
    const excess = measureLineItemsWidth(items, config) - maxWidth;
    const targetSeg = fittedLine.segments[fittedLine.segments.length - 1];
    if (targetSeg && targetSeg.kind === 'widget') {
      const currentW = displayWidth(stripAnsiCodes(targetSeg.text));
      const nextW = Math.max(4, currentW - excess);
      if (nextW < currentW) {
        fittedLine.segments[fittedLine.segments.length - 1] = {
          ...targetSeg,
          text: truncateAnsi(targetSeg.text, nextW),
        };
      }
    }
  }

  return fittedLine;
}

/**
 * Evaluate a `StatuslineConfig` for a single primary harness using the real `xstatusline`
 * fixture payloads, widget registry, themes, icons, and priority-based width fitting.
 */
export async function evaluateHarnessPreview(
  config: StatuslineConfig,
  harness: PrimaryHarnessId,
  width: WidthPreset,
): Promise<EvaluatedPreview> {
  const now = Date.now();
  const resolved = resolveConfigForHarnessBrowser(config, harness);
  const effectiveWidth = width === 'auto' ? 120 : width;
  const status = getMockStatusContext(harness, {
    terminalWidth: effectiveWidth,
    env: {},
    now,
  });
  const theme = getTheme(resolved.theme);
  const icons = getIconSet(resolved.iconStyle);

  const widgetCtx: WidgetContext = {
    status,
    config: resolved,
    theme,
    icons,
    now,
    allowCustomCommands: false,
  };

  const evaluated = await evaluateLines(resolved.lines, widgetCtx);
  const fittedLines =
    width === 'auto'
      ? evaluated
      : evaluated
          .map((line) => fitLineToWidth(line, resolved, effectiveWidth))
          .filter((line) => line.segments.length > 0);

  const meta = HARNESS_META[harness];
  return {
    harness,
    config: resolved,
    theme,
    lines: fittedLines,
    effectiveWidth,
    protocol: meta.protocol,
    configPath: meta.configPath,
  };
}

/**
 * Evaluate a `StatuslineConfig` concurrently across all 5 primary harnesses
 * (`claude`, `agy`, `grok`, `codex`, `pi`) for Compare Mode.
 */
export async function evaluateAllHarnessesPreview(
  config: StatuslineConfig,
  width: WidthPreset,
): Promise<EvaluatedPreview[]> {
  return Promise.all(
    PRIMARY_HARNESS_IDS.map((harness) => evaluateHarnessPreview(config, harness, width)),
  );
}

function patchSampleContextForWidget(
  status: NormalizedStatusContext,
  widgetType: WidgetType,
  harness: PrimaryHarnessId,
): NormalizedStatusContext {
  const cloned = structuredClone(status);

  if (widgetType === 'output-style' && harness === 'claude') {
    cloned.session.outputStyle = 'concise';
  }
  if (widgetType === 'exceeds-200k' && (harness === 'claude' || harness === 'agy' || harness === 'pi')) {
    cloned.session.exceeds200k = true;
  }
  if (widgetType === 'fast-mode' && (harness === 'claude' || harness === 'codex')) {
    cloned.session.fastMode = true;
  }
  if (widgetType === 'pending-input' && (harness === 'agy' || harness === 'pi')) {
    cloned.session.pendingInputCount = 2;
  }
  if (widgetType === 'tool-confirmation' && (harness === 'agy' || harness === 'pi')) {
    cloned.session.toolConfirmationPending = true;
  }
  if (widgetType === 'sandbox' && harness === 'claude' && !cloned.sandbox) {
    cloned.sandbox = { enabled: true, allowNetwork: false };
  }
  if (widgetType === 'account' && harness === 'claude' && !cloned.harness.planTier) {
    cloned.harness.planTier = 'Max';
  }
  // Grok routes short `grok usage` plan cycles into `quotas.fiveHour`.
  if (widgetType === 'rate-limit-5h' && harness === 'grok' && !cloned.quotas?.fiveHour) {
    cloned.quotas = {
      ...cloned.quotas,
      fiveHour: {
        label: 'plan',
        usedPercent: 41,
        remainingPercent: 59,
        resetsAt: Date.now() + 2.5 * 3_600_000,
      },
    };
  }
  if (widgetType === 'git-worktree' && cloned.vcs && !cloned.vcs.worktree) {
    cloned.vcs.worktree = 'feat-statusline';
    cloned.vcs.worktreeMode = true;
  }

  return cloned;
}

function buildSampleWidgetConfig(
  def: WidgetDefinition,
  harness: PrimaryHarnessId,
): WidgetConfig {
  const base: WidgetConfig = {
    id: `sample-${def.type}`,
    type: def.type,
    ...(def.defaultOptions ?? {}),
  };

  switch (def.type) {
    case 'custom-text':
      return { ...base, text: '✨ xsl' };
    case 'custom-command':
      return { ...base, command: 'git rev-parse --short HEAD', timeoutMs: 1000 };
    case 'link':
      return {
        ...base,
        url: 'https://github.com/wanghao9610/xstatusline',
        text: 'xstatusline',
        showIcon: true,
      };
    case 'separator':
      return { ...base, character: ' │ ' };
    case 'quota-timer':
      return harness === 'grok' ? { ...base, window: 'weekly' } : base;
    default:
      return base;
  }
}

/**
 * Render a single realistic sample segment for any of the 76 built-in widgets against a
 * specific harness, theme, and icon style (powers the 76-Widget Explorer Live Inspector).
 */
export async function renderSingleWidgetSample(
  widgetType: WidgetType,
  harness: PrimaryHarnessId,
  themeId: ThemeId,
  iconStyle: IconStyle,
): Promise<RenderedSegment | null> {
  const def = getWidgetDefinition(widgetType);
  if (!def) {
    return null;
  }
  if (def.compat[harness] === 'hidden') {
    return null;
  }

  if (widgetType === 'flex-separator') {
    return {
      id: 'sample-flex-separator',
      kind: 'flex',
      widgetType: 'flex-separator',
      text: '⇄ flex',
      fg: 'separator',
      dim: true,
      priority: def.defaultPriority,
    };
  }

  const now = Date.now();
  const baseConfig = createDefaultConfig();
  baseConfig.theme = themeId;
  baseConfig.iconStyle = iconStyle;

  const resolved = resolveConfigForHarnessBrowser(baseConfig, harness);
  resolved.theme = themeId;
  resolved.iconStyle = iconStyle;

  const baseStatus = getMockStatusContext(harness, { terminalWidth: 120, env: {}, now });
  const status = patchSampleContextForWidget(baseStatus, widgetType, harness);
  const theme = getTheme(themeId);
  const icons = getIconSet(iconStyle);

  const ctx: WidgetContext = {
    status,
    config: resolved,
    theme,
    icons,
    now,
    allowCustomCommands: false,
  };

  const widgetConfig = buildSampleWidgetConfig(def, harness);
  return await def.render(widgetConfig, ctx);
}

export {
  buildGradientSpans,
  createDefaultConfig,
  DEFAULT_CONFIG,
  displayWidth,
  getIconSet,
  getMockStatusContext,
  getTheme,
  getWidgetDefinition,
  ICON_STYLES,
  isGradientSpec,
  listWidgetDefinitions,
  normalizeRenderedLine,
  parseGradientSpec,
  POWERLINE_GLYPHS,
  POWERLINE_STYLES,
  PRIMARY_HARNESS_IDS,
  resolveSemanticColor,
  sampleGradientHex,
  sampleGradientOklabHex,
  STATUSLINE_GRADIENT_PRESETS,
  STATUSLINE_GRADIENT_PRESET_NAMES,
  StatuslineConfigSchema,
  stripAnsiCodes,
  THEME_IDS,
  THEMES,
  WIDGET_TYPES,
};

export type {
  HarnessId,
  IconStyle,
  LineConfig,
  PowerlineStyle,
  PrimaryHarnessId,
  RenderedLine,
  RenderedSegment,
  ResolvedStatuslineConfig,
  StatuslineConfig,
  StatuslineGradientPresetName,
  ThemeId,
  ThemePalette,
  WidgetCategory,
  WidgetCompatLevel,
  WidgetCompatMap,
  WidgetConfig,
  WidgetDefinition,
  WidgetType,
};
