import type {
  GlobalNumberFormat,
  NumberFormat,
  NumberFormatKind,
  NumberStyle,
  WidgetConfig,
} from '../config/schema.js';
import type { ResolvedStatuslineConfig } from '../core/types.js';

export type { GlobalNumberFormat, NumberFormat, NumberFormatKind, NumberStyle };

export interface ResolvedNumberFormat {
  style: NumberStyle;
  decimals: number;
}

export interface FormatMetricOptions {
  /** Currency symbol prepended for `'cost'` metrics (defaults to `'$'`). */
  currencySymbol?: string;
}

const BASELINE_FORMAT_BY_KIND: Record<NumberFormatKind, ResolvedNumberFormat> = {
  token: { style: 'compact', decimals: 1 },
  speed: { style: 'precise', decimals: 1 },
  percent: { style: 'whole', decimals: 0 },
  memory: { style: 'compact', decimals: 1 },
  cost: { style: 'precise', decimals: 2 },
};

const DEFAULT_PRECISE_DECIMALS: Record<NumberFormatKind, number> = {
  token: 1,
  speed: 1,
  percent: 1,
  memory: 1,
  cost: 2,
};

const DEFAULT_COMPACT_DECIMALS: Record<NumberFormatKind, number> = {
  token: 1,
  speed: 1,
  percent: 1,
  memory: 1,
  cost: 2,
};

const DEFAULT_STYLE_WITH_DECIMALS: Record<NumberFormatKind, NumberStyle> = {
  token: 'compact',
  speed: 'precise',
  percent: 'precise',
  memory: 'compact',
  cost: 'precise',
};

const TOKEN_UNITS = ['', 'k', 'M', 'B'] as const;
const MEMORY_UNITS = ['B', 'KB', 'MB', 'GB', 'TB'] as const;

function clampDecimals(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.max(0, Math.min(6, Math.trunc(value)));
}

function formatDecimalValue(value: number, style: NumberStyle, decimals: number): string {
  const safe = !Number.isFinite(value) || value <= 0 ? 0 : value;
  const effectiveDecimals = style === 'whole' ? 0 : clampDecimals(decimals);
  if (effectiveDecimals === 0) {
    return String(Math.round(safe));
  }
  const fixed = safe.toFixed(effectiveDecimals);
  if (style === 'precise') {
    return fixed;
  }
  return fixed.includes('.') ? fixed.replace(/\.?0+$/, '') : fixed;
}

function formatScaledMetric(
  value: number,
  units: readonly string[],
  base: number,
  style: NumberStyle,
  decimals: number,
): string {
  const safe = !Number.isFinite(value) || value <= 0 ? 0 : value;
  const effectiveDecimals = style === 'whole' ? 0 : clampDecimals(decimals);

  if (Math.round(safe) < base) {
    return `${Math.round(safe)}${units[0]}`;
  }

  let unitIdx = 1;
  let scaled = safe / base;

  while (unitIdx < units.length - 1) {
    const rounded = Number(scaled.toFixed(effectiveDecimals));
    if (rounded >= base) {
      scaled /= base;
      unitIdx += 1;
    } else {
      break;
    }
  }

  return `${formatDecimalValue(scaled, style, effectiveDecimals)}${units[unitIdx]}`;
}

/**
 * Resolve the effective numeric format (`style` and `decimals`) for a metric kind.
 *
 * Precedence:
 * 1. Global per-kind override (`config.numberFormat[kind]`)
 * 2. Widget override (`widgetConfig.numberFormat`, plus legacy `widgetConfig.precision` for `cost`/`speed`)
 * 3. Kind-specific baseline default
 */
export function resolveNumberFormat(
  kind: NumberFormatKind,
  widgetConfig?: Pick<WidgetConfig, 'numberFormat' | 'precision'>,
  config?: Pick<ResolvedStatuslineConfig, 'numberFormat'>,
): ResolvedNumberFormat {
  const globalFmt = config?.numberFormat?.[kind];
  const widgetFmt = widgetConfig?.numberFormat;

  const explicitStyle = globalFmt?.style ?? widgetFmt?.style;
  const legacyPrecision =
    (kind === 'cost' || kind === 'speed') &&
    typeof widgetConfig?.precision === 'number' &&
    Number.isFinite(widgetConfig.precision)
      ? widgetConfig.precision
      : undefined;
  const explicitDecimals = globalFmt?.decimals ?? widgetFmt?.decimals ?? legacyPrecision;

  if (explicitStyle === 'whole') {
    return { style: 'whole', decimals: 0 };
  }
  if (explicitStyle === 'precise') {
    return {
      style: 'precise',
      decimals: clampDecimals(explicitDecimals ?? DEFAULT_PRECISE_DECIMALS[kind]),
    };
  }
  if (explicitStyle === 'compact') {
    return {
      style: 'compact',
      decimals: clampDecimals(explicitDecimals ?? DEFAULT_COMPACT_DECIMALS[kind]),
    };
  }

  if (explicitDecimals !== undefined) {
    return {
      style: DEFAULT_STYLE_WITH_DECIMALS[kind],
      decimals: clampDecimals(explicitDecimals),
    };
  }

  return { ...BASELINE_FORMAT_BY_KIND[kind] };
}

/**
 * Format a numeric telemetry metric using resolved global/widget number formatting rules.
 */
export function formatMetricNumber(
  value: number,
  kind: NumberFormatKind,
  widgetConfig?: Pick<WidgetConfig, 'numberFormat' | 'precision'>,
  config?: Pick<ResolvedStatuslineConfig, 'numberFormat'>,
  options?: FormatMetricOptions,
): string {
  const resolved = resolveNumberFormat(kind, widgetConfig, config);

  switch (kind) {
    case 'token':
      return formatScaledMetric(value, TOKEN_UNITS, 1_000, resolved.style, resolved.decimals);
    case 'memory':
      return formatScaledMetric(value, MEMORY_UNITS, 1_024, resolved.style, resolved.decimals);
    case 'speed':
      return formatDecimalValue(value, resolved.style, resolved.decimals);
    case 'percent':
      return `${formatDecimalValue(value, resolved.style, resolved.decimals)}%`;
    case 'cost': {
      const symbol = options?.currencySymbol ?? '$';
      return `${symbol}${formatDecimalValue(value, resolved.style, resolved.decimals)}`;
    }
  }
}
