import { normalizeMergeMode } from '../config/constants.js';
import type { WidgetConfig } from '../config/schema.js';
import type { HarnessId, WidgetContext, WidgetDefinition } from '../core/types.js';
import { createWidgetSegment, type RenderedSegment, type SegmentDimMode } from '../render/ir.js';
import { displayWidth, truncateAnsi } from '../render/width.js';

/**
 * Check whether a widget is compatible with the active harness (i.e. NOT `'hidden'`).
 * Used when deciding whether to render a turn-0 zero-baseline fallback on missing telemetry.
 */
export function isHarnessCompatible(
  compat: WidgetDefinition['compat'],
  harnessId: HarnessId,
): boolean {
  if (harnessId === 'generic') {
    return Object.values(compat).every((level) => level !== 'hidden');
  }
  return compat[harnessId] !== 'hidden';
}

/**
 * Return true when raw-value rendering is active via either per-widget `rawValue`
 * or global `minimalistMode`.
 */
export function isEffectiveRawValue(
  widgetConfig: Pick<WidgetConfig, 'rawValue'>,
  ctx: Pick<WidgetContext, 'config'>,
): boolean {
  return widgetConfig.rawValue === true || ctx.config.minimalistMode === true;
}

/**
 * Resolve the effective widget glyph, letting `widgetConfig.glyph` override or suppress (`''`)
 * the theme's default icon.
 */
export function resolveWidgetGlyph(
  widgetConfig: Pick<WidgetConfig, 'glyph'>,
  defaultIcon: string,
): string {
  return widgetConfig.glyph !== undefined ? widgetConfig.glyph : defaultIcon;
}

/**
 * Prefix an icon onto text if icon is non-empty.
 */
export function withIcon(icon: string, text: string, joiner = ' '): string {
  if (!icon) {
    return text;
  }
  return `${icon}${joiner}${text}`;
}

/**
 * Build a styled widget `RenderedSegment` applying common config overrides
 * (`fg`, `bg`, `bold`, `dim`, `label`, `glyph`, `merge`, `excludeFromAutoAlign`,
 * `minimalistMode`, `priority`, `maxLength`).
 */
export function buildWidgetSegment(
  widgetConfig: WidgetConfig,
  ctx: WidgetContext,
  options: {
    text: string;
    /** Optional raw-value text used when `rawValue` or `minimalistMode` is active. */
    rawText?: string;
    /** Optional default icon for the widget, replaced or suppressed by `widgetConfig.glyph`. */
    icon?: string;
    /** Joiner inserted between resolved icon/glyph and `text` (defaults to `' '`). */
    iconJoiner?: string;
    defaultPriority: number;
    defaultFg?: string;
    defaultBg?: string;
    defaultBold?: boolean;
    defaultDim?: SegmentDimMode;
    rawAnsi?: boolean;
    linkUrl?: string;
    minWidth?: number;
    excludeFromAutoAlign?: boolean;
    runsColored?: boolean;
    meta?: Record<string, unknown>;
  },
): RenderedSegment | null {
  const effectiveRawValue = isEffectiveRawValue(widgetConfig, ctx);
  let text = effectiveRawValue && options.rawText !== undefined ? options.rawText : options.text;
  if (!text) {
    return null;
  }

  if (!effectiveRawValue) {
    const joiner = options.iconJoiner ?? ' ';
    if (options.icon !== undefined) {
      const glyph = resolveWidgetGlyph(widgetConfig, options.icon);
      text = withIcon(glyph, text, joiner);
    } else if (
      widgetConfig.glyph !== undefined &&
      widgetConfig.glyph.length > 0 &&
      !text.startsWith(widgetConfig.glyph)
    ) {
      text = withIcon(widgetConfig.glyph, text, joiner);
    }
  }

  if (widgetConfig.label && widgetConfig.label.length > 0 && !effectiveRawValue) {
    const prefix = widgetConfig.label;
    text = /\s$/.test(prefix) ? `${prefix}${text}` : `${prefix} ${text}`;
  }

  if (widgetConfig.maxLength && widgetConfig.maxLength > 0) {
    if (displayWidth(text) > widgetConfig.maxLength) {
      text = truncateAnsi(text, widgetConfig.maxLength);
    }
  }

  const mergeMode = normalizeMergeMode(widgetConfig.merge);

  // Precedence: explicit widget fg > globalFg override (skipped on self-colored badges
  // unless globalBg is also overridden so badge contrast stays legible) > widget default fg.
  const effectiveDefaultFg =
    options.defaultBg && !ctx.config.globalBg
      ? options.defaultFg
      : (ctx.config.globalFg ?? options.defaultFg);

  return createWidgetSegment({
    id: widgetConfig.id,
    widgetType: widgetConfig.type,
    text,
    rawAnsi: options.rawAnsi,
    fg: widgetConfig.fg ?? effectiveDefaultFg,
    bg: widgetConfig.bg ?? options.defaultBg,
    bold: widgetConfig.bold ?? options.defaultBold ?? (ctx.config.globalBold ? true : undefined),
    dim: widgetConfig.dim ?? options.defaultDim,
    linkUrl: options.linkUrl,
    mergeWithNext: mergeMode !== 'off',
    mergeNoPad: mergeMode === 'merge-no-pad',
    excludeFromAutoAlign: widgetConfig.excludeFromAutoAlign ?? options.excludeFromAutoAlign,
    runsColored: options.runsColored,
    priority: widgetConfig.priority ?? options.defaultPriority,
    minWidth: options.minWidth,
    meta: options.meta,
  });
}

/**
 * Format token counts compactly (e.g., `842`, `12.5k`, `200k`, `1M`, `1.25M`, `1.5B`).
 */
export function formatCompactNumber(value: number): string {
  if (!Number.isFinite(value) || value < 0) {
    return '0';
  }
  if (value < 999.5) {
    return String(Math.round(value));
  }
  if (value < 999_500) {
    const k = value / 1_000;
    const formatted = k >= 100 ? Math.round(k).toString() : k.toFixed(1).replace(/\.0$/, '');
    return `${formatted}k`;
  }
  if (value < 999_500_000) {
    const m = value / 1_000_000;
    const formatted = m >= 100 ? Math.round(m).toString() : m.toFixed(2).replace(/\.?0+$/, '');
    return `${formatted}M`;
  }
  const b = value / 1_000_000_000;
  const formatted = b >= 100 ? Math.round(b).toString() : b.toFixed(2).replace(/\.?0+$/, '');
  return `${formatted}B`;
}

/**
 * Format duration milliseconds into human-readable string (`1.4s`, `45s`, `12m 34s`, `1h 05m`).
 */
export function formatDuration(ms: number, options?: { subsecond?: boolean }): string {
  if (!Number.isFinite(ms) || ms < 0) {
    return '';
  }
  if (options?.subsecond && ms < 60_000) {
    return `${(ms / 1_000).toFixed(1)}s`;
  }
  const totalSeconds = Math.floor(ms / 1_000);
  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }
  const hours = Math.floor(totalSeconds / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;
  if (hours === 0) {
    return `${minutes}m ${String(seconds).padStart(2, '0')}s`;
  }
  return `${hours}h ${String(minutes).padStart(2, '0')}m`;
}

/**
 * Resolve a Unix timestamp (seconds or epoch ms) or ISO-8601 date string into epoch ms.
 * Returns `null` for missing, non-positive, or non-date preformatted strings.
 */
export function resolveTimestampMs(value: number | string | undefined): number | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) {
      return null;
    }
    // Values under 1e12 are Unix seconds; larger values are epoch milliseconds.
    return value < 1_000_000_000_000 ? Math.round(value * 1_000) : Math.round(value);
  }
  const trimmed = value.trim();
  if (!trimmed || !/^\d{4}-\d{2}-\d{2}/.test(trimmed)) {
    return null;
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Format a quota reset timestamp (epoch ms, Unix seconds, RFC3339 string, or preformatted string)
 * into a compact countdown relative to `now` (e.g. `42m`, `2h15m`, `3d4h`).
 */
export function formatResetCountdown(
  resetsAt: number | string | undefined,
  now: number,
): string | null {
  if (resetsAt === undefined || resetsAt === null) {
    return null;
  }

  const targetMs = resolveTimestampMs(resetsAt);
  if (targetMs === null) {
    if (typeof resetsAt === 'string') {
      const trimmed = resetsAt.trim();
      return trimmed.length > 0 ? trimmed : null;
    }
    return null;
  }

  const diffMs = targetMs - now;
  if (diffMs <= 0) {
    return 'now';
  }
  if (diffMs < 60_000) {
    return '<1m';
  }
  const totalMinutes = Math.ceil(diffMs / 60_000);
  if (totalMinutes < 60) {
    return `${totalMinutes}m`;
  }
  const totalHours = Math.floor(totalMinutes / 60);
  const remMinutes = totalMinutes % 60;
  if (totalHours < 24) {
    return remMinutes > 0
      ? `${totalHours}h${String(remMinutes).padStart(2, '0')}m`
      : `${totalHours}h`;
  }
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return remHours > 0 ? `${days}d${remHours}h` : `${days}d`;
}

/**
 * Choose semantic color based on usage percentage thresholds.
 */
export function pickThresholdColor(
  percent: number,
  warnAt: number,
  dangerAt: number,
  normalColor: string,
): string {
  if (percent >= dangerAt) {
    return 'danger';
  }
  if (percent >= warnAt) {
    return 'warn';
  }
  return normalColor;
}
