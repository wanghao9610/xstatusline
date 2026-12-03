import type { NumberFormatKind, WidgetConfig } from '../config/schema.js';
import type { QuotaBucket, WidgetContext, WidgetDefinition } from '../core/types.js';
import { computeExtraUsageDailyBudget } from '../enrichers/claude-usage.js';
import {
  FIVE_HOUR_MIN_ELAPSED_MS,
  WEEKLY_MIN_ELAPSED_MS,
  computeWeeklyLimitEtaMs,
  type FiveHourForecastResult,
} from '../enrichers/usage-history.js';
import {
  buildWidgetSegment,
  formatResetCountdown,
  isEffectiveRawValue,
  pickThresholdColor,
  resolveTimestampMs,
  resolveWidgetGlyph,
  withIcon,
} from './helpers.js';
import { formatMetricNumber } from './number-format.js';

const FIVE_HOURS_SECONDS = 18_000;
const SEVEN_DAYS_SECONDS = 604_800;

const fiveHourForecastByBucket = new WeakMap<QuotaBucket, FiveHourForecastResult>();

/**
 * Attach a precomputed rolling 5-hour forecast result onto a `QuotaBucket` instance
 * without mutating its JSON-serialized telemetry shape.
 */
export function setFiveHourForecast(bucket: QuotaBucket, forecast: FiveHourForecastResult): void {
  fiveHourForecastByBucket.set(bucket, forecast);
}

function parseFiveHourForecast(value: unknown): FiveHourForecastResult | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  const rec = value as Record<string, unknown>;
  const projectedUsedPercent =
    typeof rec.projectedUsedPercent === 'number' &&
    Number.isFinite(rec.projectedUsedPercent) &&
    rec.projectedUsedPercent >= 0
      ? rec.projectedUsedPercent
      : undefined;
  const limitEtaMs =
    typeof rec.limitEtaMs === 'number' && Number.isFinite(rec.limitEtaMs) && rec.limitEtaMs > 0
      ? rec.limitEtaMs
      : undefined;
  if (projectedUsedPercent === undefined && limitEtaMs === undefined) {
    return undefined;
  }
  return {
    ...(projectedUsedPercent !== undefined ? { projectedUsedPercent } : {}),
    ...(limitEtaMs !== undefined ? { limitEtaMs } : {}),
  };
}

/**
 * Retrieve an optional precomputed 5-hour rolling forecast from widget metadata,
 * pipeline WeakMap attachment, or a runtime `fiveHourForecast` field on the bucket.
 */
export function getFiveHourForecast(
  bucket: QuotaBucket | undefined,
  widgetConfig?: Pick<WidgetConfig, 'metadata'>,
): FiveHourForecastResult | undefined {
  const fromMeta = parseFiveHourForecast(widgetConfig?.metadata?.fiveHourForecast);
  if (fromMeta) {
    return fromMeta;
  }
  if (!bucket) {
    return undefined;
  }
  const fromMap = fiveHourForecastByBucket.get(bucket);
  if (fromMap && (fromMap.projectedUsedPercent !== undefined || fromMap.limitEtaMs !== undefined)) {
    return fromMap;
  }
  return parseFiveHourForecast(
    (bucket as QuotaBucket & { fiveHourForecast?: unknown }).fiveHourForecast,
  );
}

const QUOTA_BAR_CHARS: Record<string, { filled: string; empty: string }> = {
  blocks: { filled: '█', empty: '░' },
  line: { filled: '━', empty: '─' },
  braille: { filled: '⣿', empty: '⣀' },
  ascii: { filled: '#', empty: '-' },
  dots: { filled: '●', empty: '○' },
};

const DEFAULT_BUCKET_KEYS = new Set([
  'default',
  'primary',
  'five_hour',
  'fivehour',
  '5h',
  'weekly',
  'seven_day',
  'sevenday',
  '7d',
]);

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function hasCustomNumberFormat(
  kind: NumberFormatKind,
  widgetConfig: Pick<WidgetConfig, 'numberFormat'>,
  ctx: Pick<WidgetContext, 'config'>,
): boolean {
  return Boolean(widgetConfig.numberFormat || ctx.config.numberFormat?.[kind]);
}

function formatPercent(
  value: number,
  widgetConfig: Pick<WidgetConfig, 'numberFormat'>,
  ctx: Pick<WidgetContext, 'config'>,
): string {
  if (hasCustomNumberFormat('percent', widgetConfig, ctx)) {
    return formatMetricNumber(value, 'percent', widgetConfig, ctx.config);
  }
  return `${Math.round(value)}%`;
}

function currencyToSymbol(currency: string | undefined): string {
  switch (currency?.trim().toUpperCase()) {
    case 'EUR':
      return '€';
    case 'GBP':
      return '£';
    case 'JPY':
    case 'CNY':
      return '¥';
    default:
      return '$';
  }
}

function computeElapsedPercent(
  bucket: QuotaBucket,
  defaultWindowSeconds: number,
  now: number,
): number | null {
  const windowSeconds =
    bucket.windowSeconds !== undefined && bucket.windowSeconds > 0
      ? bucket.windowSeconds
      : defaultWindowSeconds;
  const targetMs = resolveTimestampMs(bucket.resetsAt);
  if (targetMs === null || targetMs <= now || windowSeconds <= 0) {
    return null;
  }
  const remSec = Math.max(0, (targetMs - now) / 1000);
  return clamp((1 - remSec / windowSeconds) * 100, 0, 100);
}

function renderQuotaBar(
  usedPercent: number,
  widgetConfig: Pick<WidgetConfig, 'style' | 'width' | 'invertFill' | 'showTimeCursor'>,
  elapsedPercent: number | null,
): string {
  const styleKey = widgetConfig.style ?? 'blocks';
  const defaultWidth = styleKey === 'line' ? 16 : 5;
  const barWidth = Math.max(3, Math.min(40, widgetConfig.width ?? defaultWidth));
  const chars = QUOTA_BAR_CHARS[styleKey] ?? QUOTA_BAR_CHARS.blocks;
  const clampedUsed = clamp(usedPercent, 0, 100);
  const fillPct = widgetConfig.invertFill === true ? 100 - clampedUsed : clampedUsed;
  const filled = Math.round((fillPct / 100) * barWidth);

  const cells: string[] = [];
  for (let i = 0; i < barWidth; i += 1) {
    cells.push(i < filled ? chars.filled : chars.empty);
  }

  if (widgetConfig.showTimeCursor === true && elapsedPercent !== null) {
    const cursorPct =
      widgetConfig.invertFill === true
        ? clamp(100 - elapsedPercent, 0, 100)
        : clamp(elapsedPercent, 0, 100);
    const cursorIdx = clamp(Math.round((cursorPct / 100) * (barWidth - 1)), 0, barWidth - 1);
    cells[cursorIdx] = '▏';
  }

  return cells.join('');
}

function formatQuotaDuration(ms: number, hoursOnly: boolean): string {
  if (!Number.isFinite(ms) || ms <= 0) {
    return '0m';
  }
  if (ms < 60_000) {
    return '<1m';
  }
  const totalMinutes = Math.ceil(ms / 60_000);
  if (totalMinutes < 60) {
    return `${totalMinutes}m`;
  }
  const totalHours = Math.floor(totalMinutes / 60);
  const remMinutes = totalMinutes % 60;
  if (hoursOnly || totalHours < 24) {
    return remMinutes > 0
      ? `${totalHours}h${String(remMinutes).padStart(2, '0')}m`
      : `${totalHours}h`;
  }
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return remHours > 0 ? `${days}d${remHours}h` : `${days}d`;
}

function formatResetDateTime(
  targetMs: number,
  now: number,
  options: {
    includeDate: boolean;
    timeFormat?: '12h' | '24h';
    timezone?: string;
    locale?: string;
  },
): string {
  const hour12 = options.timeFormat === '12h';
  const showDatePart = options.includeDate || Math.abs(targetMs - now) >= 20 * 3_600_000;
  const fmtOptions: Intl.DateTimeFormatOptions = {
    ...(showDatePart ? { month: 'short', day: 'numeric' } : {}),
    hour: hour12 ? 'numeric' : '2-digit',
    minute: '2-digit',
    hour12,
    ...(hour12 ? {} : { hourCycle: 'h23' }),
    ...(options.timezone ? { timeZone: options.timezone } : {}),
  };

  try {
    return new Intl.DateTimeFormat(options.locale || undefined, fmtOptions).format(
      new Date(targetMs),
    );
  } catch {
    try {
      const fallbackOpts: Intl.DateTimeFormatOptions = {
        ...(showDatePart ? { month: 'short', day: 'numeric' } : {}),
        hour: hour12 ? 'numeric' : '2-digit',
        minute: '2-digit',
        hour12,
        ...(hour12 ? {} : { hourCycle: 'h23' }),
      };
      return new Intl.DateTimeFormat(undefined, fallbackOpts).format(new Date(targetMs));
    } catch {
      const d = new Date(targetMs);
      return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
    }
  }
}

function formatBucketKeyLabel(key: string): string {
  const cleaned = key
    .replace(/^seven_day_/i, '')
    .replace(/^five_hour_/i, '')
    .replace(/^weekly_/i, '')
    .replace(/[_-]+/g, ' ')
    .trim();
  if (!cleaned) {
    return key;
  }
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

function selectModelQuotaBucket(
  modelQuotas: Record<string, QuotaBucket>,
  requestedBucket: string | undefined,
  activeModelId: string | undefined,
  activeModelName: string | undefined,
): [string, QuotaBucket] | null {
  const entries = Object.entries(modelQuotas).filter(
    ([, bucket]) => bucket && Number.isFinite(bucket.usedPercent),
  );
  if (entries.length === 0) {
    return null;
  }

  const req = requestedBucket?.trim();
  if (req && req.toLowerCase() !== 'auto') {
    if (modelQuotas[req] && Number.isFinite(modelQuotas[req].usedPercent)) {
      return [req, modelQuotas[req]];
    }
    const reqLower = req.toLowerCase();
    const exactCi = entries.find(([k]) => k.toLowerCase() === reqLower);
    if (exactCi) {
      return exactCi;
    }
    const partial = entries.find(
      ([k, b]) =>
        k.toLowerCase().includes(reqLower) || Boolean(b.label?.toLowerCase().includes(reqLower)),
    );
    return partial ?? null;
  }

  // Auto-selection:
  // 1. Match active model tokens against non-default buckets
  const nonDefault = entries.filter(([k]) => !DEFAULT_BUCKET_KEYS.has(k.toLowerCase()));
  const pool = nonDefault.length > 0 ? nonDefault : entries;
  const activeHint = `${activeModelId ?? ''} ${activeModelName ?? ''}`.toLowerCase();
  if (activeHint.trim().length > 0) {
    const matchedActive = pool.find(([k, b]) => {
      const normalizedKey = k
        .toLowerCase()
        .replace(/^seven_day_/, '')
        .replace(/^five_hour_/, '');
      const labelLower = b.label?.toLowerCase() ?? '';
      return (
        (normalizedKey.length >= 3 && activeHint.includes(normalizedKey)) ||
        (labelLower.length >= 3 && activeHint.includes(labelLower))
      );
    });
    if (matchedActive) {
      return matchedActive;
    }
  }

  // 2. Prefer well-known model-scoped buckets (sonnet, opus, fable)
  for (const preferred of ['sonnet', 'opus', 'fable']) {
    const match = pool.find(
      ([k, b]) =>
        k.toLowerCase().includes(preferred) || Boolean(b.label?.toLowerCase().includes(preferred)),
    );
    if (match) {
      return match;
    }
  }

  // 3. Fallback to first non-default bucket (or first entry)
  return pool[0] ?? null;
}

function renderQuotaWidget(
  widgetConfig: WidgetConfig,
  ctx: WidgetContext,
  bucket: QuotaBucket | undefined,
  defaultLabel: string,
  defaultWindowSeconds: number,
  defaultPriority: number,
) {
  if (!bucket || !Number.isFinite(bucket.usedPercent)) {
    return null;
  }

  const used = Math.max(0, bucket.usedPercent);
  const remaining =
    bucket.remainingPercent !== undefined && Number.isFinite(bucket.remainingPercent)
      ? Math.max(0, bucket.remainingPercent)
      : Math.max(0, 100 - used);
  const mode = (widgetConfig.mode ?? widgetConfig.direction) === 'remaining' ? 'remaining' : 'used';
  const displayValue = mode === 'remaining' ? remaining : used;
  const displayPctStr = formatPercent(displayValue, widgetConfig, ctx);

  const warnAt = widgetConfig.warnAt ?? 70;
  const dangerAt = widgetConfig.dangerAt ?? 90;
  let color = pickThresholdColor(used, warnAt, dangerAt, 'widgets.quota');

  const label = bucket.label?.trim() || defaultLabel;
  const showReset = widgetConfig.showReset !== false;
  const countdown = showReset ? formatResetCountdown(bucket.resetsAt, ctx.now) : null;

  const showPace = widgetConfig.showPace === true;
  const showForecast = widgetConfig.showForecast === true;
  const showLimitEta = widgetConfig.showLimitEta === true;
  const elapsedPct =
    showPace || showForecast || (widgetConfig.showBar && widgetConfig.showTimeCursor === true)
      ? computeElapsedPercent(bucket, defaultWindowSeconds, ctx.now)
      : null;

  let paceMarker: string | undefined;
  let forecastStr: string | undefined;
  let limitEtaStr: string | undefined;
  const fiveHourForecast =
    defaultWindowSeconds === FIVE_HOURS_SECONDS && (showForecast || showLimitEta)
      ? getFiveHourForecast(bucket, widgetConfig)
      : undefined;

  if ((showPace || showForecast) && elapsedPct !== null) {
    if (showPace) {
      const delta = used - elapsedPct;
      if (delta >= 15) {
        paceMarker = '⇡';
        if (color === 'widgets.quota') {
          color = 'warn';
        }
      } else if (delta <= -15) {
        paceMarker = '⇣';
        if (color === 'widgets.quota') {
          color = 'success';
        }
      } else {
        paceMarker = '=';
      }
    }
    if (showForecast) {
      if (fiveHourForecast?.projectedUsedPercent !== undefined) {
        forecastStr = `→${Math.round(fiveHourForecast.projectedUsedPercent)}%`;
      } else if (elapsedPct >= 5) {
        forecastStr = `→${Math.round((used / elapsedPct) * 100)}%`;
      }
    }
  } else if (showForecast && fiveHourForecast?.projectedUsedPercent !== undefined) {
    forecastStr = `→${Math.round(fiveHourForecast.projectedUsedPercent)}%`;
  }

  if (showLimitEta) {
    const etaMs =
      defaultWindowSeconds === FIVE_HOURS_SECONDS
        ? fiveHourForecast?.limitEtaMs
        : computeWeeklyLimitEtaMs(bucket, ctx.now);
    if (etaMs !== undefined && etaMs > 0) {
      limitEtaStr = `limit in ${formatQuotaDuration(etaMs, widgetConfig.hoursOnly === true)}`;
    }
  }

  const raw = isEffectiveRawValue(widgetConfig, ctx);
  let text: string;
  if (raw) {
    text = displayPctStr;
  } else {
    const parts: string[] = [label];
    if (widgetConfig.showBar) {
      parts.push(renderQuotaBar(used, widgetConfig, elapsedPct));
    }
    parts.push(mode === 'remaining' ? `${displayPctStr} left` : displayPctStr);
    if (paceMarker) {
      parts.push(paceMarker);
    }
    if (forecastStr) {
      parts.push(forecastStr);
    }
    if (limitEtaStr) {
      parts.push(limitEtaStr);
    }
    if (countdown) {
      parts.push(`(${countdown})`);
    }
    text = parts.join(' ');
  }

  return buildWidgetSegment(widgetConfig, ctx, {
    text,
    defaultPriority,
    defaultFg: color,
    meta: { codexColor: 'status-limit', usedPercent: used, resetsAt: bucket.resetsAt },
  });
}

export const rateLimit5hWidget: WidgetDefinition = {
  type: 'rate-limit-5h',
  name: 'Rate Limit (5h)',
  description: '5-hour rolling quota / rate limit usage, pace, forecast, and reset countdown',
  category: 'cost-quota',
  icon: '⏳',
  defaultPriority: 80,
  compat: { claude: 'native', agy: 'native', grok: 'hidden', codex: 'native' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: {
    mode: 'used',
    showReset: true,
    showPace: false,
    showForecast: false,
    warnAt: 70,
    dangerAt: 90,
    showBar: false,
    invertFill: false,
    showTimeCursor: false,
  },
  render(widgetConfig, ctx) {
    return renderQuotaWidget(
      widgetConfig,
      ctx,
      ctx.status.quotas?.fiveHour,
      '5h',
      FIVE_HOURS_SECONDS,
      this.defaultPriority,
    );
  },
};

export const rateLimitWeeklyWidget: WidgetDefinition = {
  type: 'rate-limit-weekly',
  name: 'Rate Limit (Weekly)',
  description: 'Weekly quota / 7-day rate limit usage, pace, forecast, and reset countdown',
  category: 'cost-quota',
  icon: '📅',
  defaultPriority: 62,
  compat: { claude: 'native', agy: 'native', grok: 'enriched', codex: 'native' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: {
    mode: 'used',
    showReset: true,
    showPace: false,
    showForecast: false,
    warnAt: 70,
    dangerAt: 90,
    showBar: false,
    invertFill: false,
    showTimeCursor: false,
  },
  render(widgetConfig, ctx) {
    return renderQuotaWidget(
      widgetConfig,
      ctx,
      ctx.status.quotas?.weekly,
      '7d',
      SEVEN_DAYS_SECONDS,
      this.defaultPriority,
    );
  },
};

export const spendLimitWidget: WidgetDefinition = {
  type: 'spend-limit',
  name: 'Spend Limit / Overage',
  description: 'Spending cap or on-demand overage usage percentage and USD amount (Claude / Grok)',
  category: 'cost-quota',
  icon: '💳',
  defaultPriority: 58,
  compat: { claude: 'native', agy: 'hidden', grok: 'enriched', codex: 'hidden' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: {
    mode: 'both',
    direction: 'used',
    showBar: false,
    showReset: false,
    warnAt: 70,
    dangerAt: 90,
  },
  render(widgetConfig, ctx) {
    const extra = ctx.status.quotas?.extra;
    const bucket = extra?.spend_limit ?? extra?.['on-demand'];
    if (!bucket) {
      return null;
    }

    const hasUsedPct = Number.isFinite(bucket.usedPercent);
    const hasUsedUsd = typeof bucket.usedUsd === 'number' && Number.isFinite(bucket.usedUsd);
    const hasLimitUsd =
      typeof bucket.limitUsd === 'number' &&
      Number.isFinite(bucket.limitUsd) &&
      bucket.limitUsd > 0;
    const hasAmounts = hasUsedUsd && hasLimitUsd;
    if (!hasUsedPct && !hasUsedUsd) {
      return null;
    }

    const usedPct = hasUsedPct
      ? Math.max(0, bucket.usedPercent)
      : hasAmounts
        ? Math.max(0, (bucket.usedUsd! / bucket.limitUsd!) * 100)
        : 0;
    if (widgetConfig.hideWhenZero === true && usedPct <= 0 && (bucket.usedUsd ?? 0) <= 0) {
      return null;
    }
    const remainingPct =
      bucket.remainingPercent !== undefined && Number.isFinite(bucket.remainingPercent)
        ? Math.max(0, bucket.remainingPercent)
        : Math.max(0, 100 - usedPct);

    const direction = widgetConfig.direction === 'remaining' ? 'remaining' : 'used';
    const mode =
      widgetConfig.mode === 'usage' || widgetConfig.mode === 'amount' ? widgetConfig.mode : 'both';

    const displayPct = direction === 'remaining' ? remainingPct : usedPct;
    const pctStr = formatPercent(displayPct, widgetConfig, ctx);
    const currencySymbol = currencyToSymbol(bucket.currency);

    let amountStr: string | undefined;
    if (hasAmounts) {
      const usedUsd = Math.max(0, bucket.usedUsd!);
      const limitUsd = bucket.limitUsd!;
      const valueUsd = direction === 'remaining' ? Math.max(0, limitUsd - usedUsd) : usedUsd;
      const fmtVal = formatMetricNumber(valueUsd, 'cost', widgetConfig, ctx.config, {
        currencySymbol,
      });
      const fmtLimit = formatMetricNumber(limitUsd, 'cost', widgetConfig, ctx.config, {
        currencySymbol,
      });
      amountStr = direction === 'remaining' ? `${fmtVal} left` : `${fmtVal}/${fmtLimit}`;
    } else if (hasUsedUsd) {
      amountStr = formatMetricNumber(
        Math.max(0, bucket.usedUsd!),
        'cost',
        widgetConfig,
        ctx.config,
        {
          currencySymbol,
        },
      );
    }

    let coreValue: string;
    if (mode === 'usage') {
      coreValue = direction === 'remaining' ? `${pctStr} left` : pctStr;
    } else if (mode === 'amount') {
      coreValue = amountStr ?? (direction === 'remaining' ? `${pctStr} left` : pctStr);
    } else {
      coreValue = amountStr
        ? `${amountStr} (${pctStr})`
        : direction === 'remaining'
          ? `${pctStr} left`
          : pctStr;
    }

    const raw = isEffectiveRawValue(widgetConfig, ctx);
    let text: string;
    if (raw) {
      text =
        mode === 'usage'
          ? pctStr
          : mode === 'amount'
            ? (amountStr ?? pctStr)
            : amountStr
              ? `${amountStr} (${pctStr})`
              : pctStr;
    } else {
      const parts: string[] = [];
      if (widgetConfig.showBar === true) {
        const elapsedPct =
          widgetConfig.showTimeCursor === true
            ? computeElapsedPercent(bucket, SEVEN_DAYS_SECONDS, ctx.now)
            : null;
        parts.push(renderQuotaBar(usedPct, widgetConfig, elapsedPct));
      }
      parts.push(coreValue);
      if (widgetConfig.showReset === true) {
        const countdown = formatResetCountdown(bucket.resetsAt, ctx.now);
        if (countdown) {
          parts.push(`(${countdown})`);
        }
      }
      const glyph = resolveWidgetGlyph(widgetConfig, ctx.icons.spendLimit);
      text = withIcon(glyph, parts.join(' '));
    }

    const color = pickThresholdColor(
      usedPct,
      widgetConfig.warnAt ?? 70,
      widgetConfig.dangerAt ?? 90,
      'widgets.quota',
    );

    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg: color,
      meta: {
        codexColor: 'status-limit',
        usedPercent: usedPct,
        usedUsd: bucket.usedUsd,
        limitUsd: bucket.limitUsd,
        resetsAt: bucket.resetsAt,
      },
    });
  },
};

export const extraUsageWidget: WidgetDefinition = {
  type: 'extra-usage',
  name: 'Extra Usage (OAuth)',
  description: 'Claude OAuth extra-usage spend, cap, daily spend, and daily budget',
  category: 'cost-quota',
  icon: '💳',
  defaultPriority: 56,
  compat: { claude: 'enriched', agy: 'hidden', grok: 'hidden', codex: 'hidden' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: {
    metric: 'utilization',
    direction: 'used',
    weekdaysOnly: false,
    showBar: false,
    showReset: false,
    warnAt: 70,
    dangerAt: 90,
  },
  render(widgetConfig, ctx) {
    const eu = ctx.status.quotas?.extraUsage;
    if (!eu || eu.enabled !== true) {
      return null;
    }

    const currencySymbol = currencyToSymbol(eu.currency);
    const usedUsd =
      typeof eu.usedUsd === 'number' && Number.isFinite(eu.usedUsd)
        ? Math.max(0, eu.usedUsd)
        : undefined;
    const limitUsd =
      typeof eu.limitUsd === 'number' && Number.isFinite(eu.limitUsd) && eu.limitUsd > 0
        ? eu.limitUsd
        : undefined;
    const remainingUsd =
      typeof eu.remainingUsd === 'number' && Number.isFinite(eu.remainingUsd)
        ? Math.max(0, eu.remainingUsd)
        : usedUsd !== undefined && limitUsd !== undefined
          ? Math.max(0, limitUsd - usedUsd)
          : undefined;
    const usedPct =
      typeof eu.utilization === 'number' && Number.isFinite(eu.utilization)
        ? Math.max(0, eu.utilization)
        : usedUsd !== undefined && limitUsd !== undefined
          ? Math.max(0, (usedUsd / limitUsd) * 100)
          : undefined;
    const remainingPct = usedPct !== undefined ? Math.max(0, 100 - usedPct) : undefined;
    const todayUsd =
      typeof eu.todayUsd === 'number' && Number.isFinite(eu.todayUsd)
        ? Math.max(0, eu.todayUsd)
        : undefined;

    const weekdaysOnly = widgetConfig.weekdaysOnly === true;
    const dailyBudgetUsd = weekdaysOnly
      ? remainingUsd !== undefined
        ? computeExtraUsageDailyBudget(remainingUsd, ctx.now, { weekdaysOnly: true })
        : typeof eu.dailyBudgetUsd === 'number' && Number.isFinite(eu.dailyBudgetUsd)
          ? Math.max(0, eu.dailyBudgetUsd)
          : undefined
      : typeof eu.dailyBudgetUsd === 'number' && Number.isFinite(eu.dailyBudgetUsd)
        ? Math.max(0, eu.dailyBudgetUsd)
        : remainingUsd !== undefined
          ? computeExtraUsageDailyBudget(remainingUsd, ctx.now, { weekdaysOnly: false })
          : undefined;

    const metric =
      widgetConfig.metric === 'used' ||
      widgetConfig.metric === 'remaining' ||
      widgetConfig.metric === 'limit' ||
      widgetConfig.metric === 'today' ||
      widgetConfig.metric === 'daily-budget' ||
      widgetConfig.metric === 'summary'
        ? widgetConfig.metric
        : 'utilization';
    const direction = widgetConfig.direction === 'remaining' ? 'remaining' : 'used';

    if (widgetConfig.hideWhenZero === true) {
      if (metric === 'today' && (todayUsd ?? 0) <= 0) {
        return null;
      }
      if (metric === 'daily-budget' && (dailyBudgetUsd ?? 0) <= 0) {
        return null;
      }
      if (
        metric !== 'today' &&
        metric !== 'daily-budget' &&
        (usedPct ?? 0) <= 0 &&
        (usedUsd ?? 0) <= 0
      ) {
        return null;
      }
    }

    const fmtCost = (value: number): string =>
      formatMetricNumber(value, 'cost', widgetConfig, ctx.config, { currencySymbol });

    let rawCore: string;
    let displayCore: string;

    if (metric === 'used') {
      if (usedUsd === undefined) {
        return null;
      }
      const fmt = fmtCost(usedUsd);
      rawCore = fmt;
      displayCore = `extra ${fmt}`;
    } else if (metric === 'remaining') {
      if (remainingUsd === undefined) {
        return null;
      }
      const fmt = fmtCost(remainingUsd);
      rawCore = fmt;
      displayCore = `extra ${fmt} left`;
    } else if (metric === 'limit') {
      if (limitUsd === undefined) {
        return null;
      }
      const fmt = fmtCost(limitUsd);
      rawCore = fmt;
      displayCore = `cap ${fmt}`;
    } else if (metric === 'today') {
      if (todayUsd === undefined) {
        return null;
      }
      const fmt = fmtCost(todayUsd);
      rawCore = fmt;
      displayCore = `today ${fmt}`;
    } else if (metric === 'daily-budget') {
      if (dailyBudgetUsd === undefined) {
        return null;
      }
      const fmt = fmtCost(dailyBudgetUsd);
      rawCore = fmt;
      displayCore = weekdaysOnly ? `${fmt}/wd` : `${fmt}/day`;
    } else if (metric === 'summary') {
      if (usedUsd !== undefined && limitUsd !== undefined) {
        if (direction === 'remaining') {
          const remVal = remainingUsd ?? Math.max(0, limitUsd - usedUsd);
          const pctPart =
            remainingPct !== undefined
              ? ` (${formatPercent(remainingPct, widgetConfig, ctx)})`
              : '';
          rawCore = `${fmtCost(remVal)} left${pctPart}`;
        } else {
          const pctPart =
            usedPct !== undefined ? ` (${formatPercent(usedPct, widgetConfig, ctx)})` : '';
          rawCore = `${fmtCost(usedUsd)}/${fmtCost(limitUsd)}${pctPart}`;
        }
        displayCore =
          todayUsd !== undefined && todayUsd > 0
            ? `${rawCore} · ${fmtCost(todayUsd)} today`
            : rawCore;
      } else if (usedPct !== undefined) {
        const pctStr = formatPercent(
          direction === 'remaining' ? remainingPct! : usedPct,
          widgetConfig,
          ctx,
        );
        rawCore = pctStr;
        displayCore = direction === 'remaining' ? `extra ${pctStr} left` : `extra ${pctStr}`;
      } else {
        return null;
      }
    } else {
      // 'utilization'
      if (usedPct === undefined) {
        return null;
      }
      const displayPct = direction === 'remaining' ? remainingPct! : usedPct;
      const pctStr = formatPercent(displayPct, widgetConfig, ctx);
      rawCore = pctStr;
      displayCore = direction === 'remaining' ? `extra ${pctStr} left` : `extra ${pctStr}`;
    }

    const raw = isEffectiveRawValue(widgetConfig, ctx);
    let text: string;
    if (raw) {
      text = rawCore;
    } else {
      const parts: string[] = [];
      if (widgetConfig.showBar === true && usedPct !== undefined) {
        parts.push(renderQuotaBar(usedPct, widgetConfig, null));
      }
      parts.push(displayCore);
      if (widgetConfig.showReset === true && eu.resetsAt !== undefined) {
        const countdown = formatResetCountdown(eu.resetsAt, ctx.now);
        if (countdown) {
          parts.push(`(${countdown})`);
        }
      }
      const glyph = resolveWidgetGlyph(widgetConfig, ctx.icons.spendLimit);
      text = withIcon(glyph, parts.join(' '));
    }

    const color =
      usedPct !== undefined
        ? pickThresholdColor(
            usedPct,
            widgetConfig.warnAt ?? 70,
            widgetConfig.dangerAt ?? 90,
            'widgets.quota',
          )
        : 'widgets.quota';

    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg: color,
      meta: {
        codexColor: 'status-limit',
        metric,
        utilization: usedPct,
        usedUsd,
        limitUsd,
        remainingUsd,
        todayUsd,
        dailyBudgetUsd,
        weekdaysOnly,
      },
    });
  },
};

export const modelQuotaWidget: WidgetDefinition = {
  type: 'model-quota',
  name: 'Model-Scoped Quota',
  description: 'Per-model or named quota bucket usage (Claude Sonnet/Opus, AGY, Codex)',
  category: 'cost-quota',
  icon: '🎯',
  defaultPriority: 56,
  compat: { claude: 'enriched', agy: 'native', grok: 'hidden', codex: 'native' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: {
    bucket: 'auto',
    direction: 'used',
    showReset: true,
    showBar: false,
    warnAt: 70,
    dangerAt: 90,
  },
  render(widgetConfig, ctx) {
    const modelQuotas = ctx.status.quotas?.modelQuotas;
    if (!modelQuotas) {
      return null;
    }

    const selected = selectModelQuotaBucket(
      modelQuotas,
      widgetConfig.bucket,
      ctx.status.model?.id,
      ctx.status.model?.displayName,
    );
    if (!selected) {
      return null;
    }

    const [bucketKey, bucket] = selected;
    const used = Math.max(0, bucket.usedPercent);
    const remaining =
      bucket.remainingPercent !== undefined && Number.isFinite(bucket.remainingPercent)
        ? Math.max(0, bucket.remainingPercent)
        : Math.max(0, 100 - used);
    const direction =
      (widgetConfig.direction ?? widgetConfig.mode) === 'remaining' ? 'remaining' : 'used';
    const pctStr = formatPercent(direction === 'remaining' ? remaining : used, widgetConfig, ctx);

    const displayLabel = bucket.label?.trim() || formatBucketKeyLabel(bucketKey);
    const showReset = widgetConfig.showReset !== false;
    const countdown = showReset ? formatResetCountdown(bucket.resetsAt, ctx.now) : null;
    const raw = isEffectiveRawValue(widgetConfig, ctx);

    let text: string;
    if (raw) {
      text = pctStr;
    } else {
      const parts: string[] = [displayLabel];
      if (widgetConfig.showBar === true) {
        const elapsedPct =
          widgetConfig.showTimeCursor === true
            ? computeElapsedPercent(bucket, SEVEN_DAYS_SECONDS, ctx.now)
            : null;
        parts.push(renderQuotaBar(used, widgetConfig, elapsedPct));
      }
      parts.push(direction === 'remaining' ? `${pctStr} left` : pctStr);
      if (countdown) {
        parts.push(`(${countdown})`);
      }
      text = parts.join(' ');
    }

    const color = pickThresholdColor(
      used,
      widgetConfig.warnAt ?? 70,
      widgetConfig.dangerAt ?? 90,
      'widgets.quota',
    );

    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg: color,
      meta: {
        codexColor: 'status-limit',
        bucket: bucketKey,
        usedPercent: used,
        resetsAt: bucket.resetsAt,
      },
    });
  },
};

export const quotaTimerWidget: WidgetDefinition = {
  type: 'quota-timer',
  name: 'Quota Timer & Forecast',
  description: 'Quota window countdown, elapsed time, reset clock, limit ETA, and forecast',
  category: 'cost-quota',
  icon: '⏱',
  defaultPriority: 54,
  compat: { claude: 'native', agy: 'native', grok: 'enriched', codex: 'native' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: {
    window: '5h',
    metric: 'reset',
    showDate: false,
    timeFormat: '24h',
    hoursOnly: false,
    showBar: false,
    invertFill: false,
  },
  render(widgetConfig, ctx) {
    const windowKey =
      widgetConfig.window === 'weekly' || widgetConfig.window === 'fable'
        ? widgetConfig.window
        : '5h';
    const metric =
      widgetConfig.metric === 'elapsed' ||
      widgetConfig.metric === 'limit-eta' ||
      widgetConfig.metric === 'forecast'
        ? widgetConfig.metric
        : 'reset';

    let bucket: QuotaBucket | undefined;
    let defaultWindowSeconds: number;
    let defaultTag: string;

    if (windowKey === 'weekly') {
      bucket = ctx.status.quotas?.weekly;
      defaultWindowSeconds = SEVEN_DAYS_SECONDS;
      defaultTag = '7d';
    } else if (windowKey === 'fable') {
      bucket = ctx.status.quotas?.modelQuotas?.fable ?? ctx.status.quotas?.extra?.fable;
      defaultWindowSeconds = SEVEN_DAYS_SECONDS;
      defaultTag = 'fable';
    } else {
      bucket = ctx.status.quotas?.fiveHour;
      defaultWindowSeconds = FIVE_HOURS_SECONDS;
      defaultTag = '5h';
    }

    if (!bucket) {
      return null;
    }

    const windowSeconds =
      bucket.windowSeconds !== undefined && bucket.windowSeconds > 0
        ? bucket.windowSeconds
        : defaultWindowSeconds;
    const windowMs = windowSeconds * 1_000;
    const targetMs = resolveTimestampMs(bucket.resetsAt);
    const remainingMs = targetMs !== null ? Math.max(0, targetMs - ctx.now) : null;
    const elapsedMs = remainingMs !== null ? clamp(windowMs - remainingMs, 0, windowMs) : null;
    const elapsedPct =
      elapsedMs !== null && windowMs > 0 ? clamp((elapsedMs / windowMs) * 100, 0, 100) : null;

    const hoursOnly = widgetConfig.hoursOnly === true;
    const tag = bucket.label?.trim() || defaultTag;
    let rawValueText: string;
    let displayCore: string;
    let defaultFg = 'widgets.quota';
    let resolvedLimitEtaMs: number | undefined;
    let resolvedProjectedPct: number | undefined;

    if (metric === 'elapsed') {
      if (elapsedMs === null) {
        return null;
      }
      rawValueText = formatQuotaDuration(elapsedMs, hoursOnly);
      displayCore = `${rawValueText} elapsed`;
    } else if (metric === 'limit-eta') {
      if (
        !Number.isFinite(bucket.usedPercent) ||
        bucket.usedPercent <= 0 ||
        remainingMs === null ||
        remainingMs <= 0
      ) {
        return null;
      }
      if (bucket.usedPercent >= 100) {
        rawValueText = 'limit reached';
        displayCore = 'limit reached';
        defaultFg = 'danger';
      } else if (windowKey === '5h') {
        const forecast = getFiveHourForecast(bucket, widgetConfig);
        if (forecast) {
          if (forecast.limitEtaMs !== undefined && forecast.limitEtaMs > 0) {
            resolvedLimitEtaMs = forecast.limitEtaMs;
            const etaStr = formatQuotaDuration(forecast.limitEtaMs, hoursOnly);
            rawValueText = etaStr;
            displayCore = `limit in ${etaStr}`;
            defaultFg = forecast.limitEtaMs < 1_800_000 ? 'danger' : 'warn';
          } else if (forecast.projectedUsedPercent !== undefined) {
            rawValueText = 'safe';
            displayCore = 'safe';
            defaultFg = 'success';
          } else {
            return null;
          }
        } else {
          if (elapsedMs === null || elapsedMs < FIVE_HOUR_MIN_ELAPSED_MS) {
            return null;
          }
          const remainingCapacity = 100 - bucket.usedPercent;
          const etaMs = (remainingCapacity / bucket.usedPercent) * elapsedMs;
          if (etaMs >= remainingMs) {
            rawValueText = 'safe';
            displayCore = 'safe';
            defaultFg = 'success';
          } else {
            resolvedLimitEtaMs = Math.round(etaMs);
            const etaStr = formatQuotaDuration(etaMs, hoursOnly);
            rawValueText = etaStr;
            displayCore = `limit in ${etaStr}`;
            defaultFg = etaMs < 1_800_000 ? 'danger' : 'warn';
          }
        }
      } else {
        const weeklyEtaMs = computeWeeklyLimitEtaMs(bucket, ctx.now);
        if (weeklyEtaMs !== undefined) {
          resolvedLimitEtaMs = weeklyEtaMs;
          const etaStr = formatQuotaDuration(weeklyEtaMs, hoursOnly);
          rawValueText = etaStr;
          displayCore = `limit in ${etaStr}`;
          defaultFg = weeklyEtaMs < 1_800_000 ? 'danger' : 'warn';
        } else if (elapsedMs === null || elapsedMs < WEEKLY_MIN_ELAPSED_MS) {
          return null;
        } else {
          rawValueText = 'safe';
          displayCore = 'safe';
          defaultFg = 'success';
        }
      }
    } else if (metric === 'forecast') {
      if (!Number.isFinite(bucket.usedPercent) || remainingMs === null || remainingMs <= 0) {
        return null;
      }
      let projectedPct: number | undefined;
      if (windowKey === '5h') {
        const forecast = getFiveHourForecast(bucket, widgetConfig);
        if (forecast?.projectedUsedPercent !== undefined) {
          projectedPct = forecast.projectedUsedPercent;
        } else if (
          elapsedMs !== null &&
          elapsedMs >= FIVE_HOUR_MIN_ELAPSED_MS &&
          elapsedPct !== null &&
          elapsedPct >= 1
        ) {
          projectedPct = (bucket.usedPercent / elapsedPct) * 100;
        }
      } else if (elapsedPct !== null && elapsedPct >= 1) {
        projectedPct = (bucket.usedPercent / elapsedPct) * 100;
      }
      if (projectedPct === undefined) {
        return null;
      }
      resolvedProjectedPct = projectedPct;
      const pctStr = formatPercent(projectedPct, widgetConfig, ctx);
      rawValueText = pctStr;
      displayCore = `→${pctStr}`;
      defaultFg = projectedPct >= 100 ? 'danger' : projectedPct >= 80 ? 'warn' : 'success';
    } else {
      // 'reset'
      if (targetMs === null) {
        if (typeof bucket.resetsAt === 'string' && bucket.resetsAt.trim().length > 0) {
          rawValueText = bucket.resetsAt.trim();
          displayCore = rawValueText;
        } else {
          return null;
        }
      } else if (widgetConfig.showDate === true) {
        rawValueText = formatResetDateTime(targetMs, ctx.now, {
          includeDate: windowKey !== '5h',
          timeFormat: widgetConfig.timeFormat,
          timezone: widgetConfig.timezone,
          locale: widgetConfig.locale,
        });
        displayCore = rawValueText;
      } else {
        rawValueText =
          remainingMs !== null && remainingMs <= 0
            ? 'now'
            : formatQuotaDuration(remainingMs ?? 0, hoursOnly);
        displayCore = rawValueText;
      }
    }

    const raw = isEffectiveRawValue(widgetConfig, ctx);
    let text: string;
    if (raw) {
      text = rawValueText;
    } else {
      const parts: string[] = [tag];
      if (widgetConfig.showBar === true && elapsedPct !== null) {
        parts.push(renderQuotaBar(elapsedPct, widgetConfig, null));
      }
      parts.push(displayCore);
      const glyph = resolveWidgetGlyph(widgetConfig, ctx.icons.quota);
      text = withIcon(glyph, parts.join(' '));
    }

    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg,
      meta: {
        codexColor: 'status-limit',
        window: windowKey,
        metric,
        resetsAt: bucket.resetsAt,
        ...(resolvedLimitEtaMs !== undefined ? { limitEtaMs: resolvedLimitEtaMs } : {}),
        ...(resolvedProjectedPct !== undefined
          ? { projectedUsedPercent: resolvedProjectedPct }
          : {}),
      },
    });
  },
};

export const bankedResetsWidget: WidgetDefinition = {
  type: 'banked-resets',
  name: 'Banked Resets',
  description: 'Antigravity banked quota resets remaining and claimable count',
  category: 'cost-quota',
  icon: '🔁',
  defaultPriority: 55,
  compat: { claude: 'hidden', agy: 'native', grok: 'hidden', codex: 'hidden' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: { hideWhenZero: true, showExpiry: false },
  render(widgetConfig, ctx) {
    const br = ctx.status.quotas?.bankedResets;
    if (!br) {
      return null;
    }

    const hideWhenZero = widgetConfig.hideWhenZero !== false;
    if (hideWhenZero && br.totalRemaining <= 0 && br.claimableCount <= 0) {
      return null;
    }

    const raw = isEffectiveRawValue(widgetConfig, ctx);
    let text: string;
    if (raw) {
      text = String(br.totalRemaining);
    } else {
      const parts: string[] = [String(br.totalRemaining)];
      if (br.claimableCount > 0) {
        parts.push(`(${br.claimableCount} ready)`);
      }
      if (widgetConfig.showExpiry === true && br.soonestExpireAt !== undefined) {
        const exp = formatResetCountdown(br.soonestExpireAt, ctx.now);
        if (exp) {
          parts.push(`exp ${exp}`);
        }
      }
      const glyph = resolveWidgetGlyph(widgetConfig, ctx.icons.bankedResets);
      text = withIcon(glyph, parts.join(' '));
    }

    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg: br.claimableCount > 0 ? 'success' : 'widgets.quota',
      meta: { codexColor: 'status-limit' },
    });
  },
};

export const aiCreditsWidget: WidgetDefinition = {
  type: 'ai-credits',
  name: 'AI Credits',
  description: 'Remaining AI credits (AGY) or credits consumed (Codex)',
  category: 'cost-quota',
  icon: '💳',
  defaultPriority: 56,
  compat: { claude: 'hidden', agy: 'native', grok: 'hidden', codex: 'native' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: { lowThreshold: 20, hideWhenZero: false },
  render(widgetConfig, ctx) {
    const credits = ctx.status.quotas?.credits;
    if (!credits || (credits.remaining === undefined && credits.used === undefined)) {
      return null;
    }

    const isRemaining = credits.remaining !== undefined;
    const amount = isRemaining ? credits.remaining! : credits.used!;
    if (!Number.isFinite(amount)) {
      return null;
    }
    if (widgetConfig.hideWhenZero === true && amount <= 0) {
      return null;
    }

    const numStr = Number.isInteger(amount) ? String(amount) : amount.toFixed(1);
    const core = `${numStr} cr`;
    const defaultIcon =
      widgetConfig.showIcon === true && ctx.icons.credits && ctx.icons.credits !== 'cr'
        ? ctx.icons.credits
        : '';
    const glyph = resolveWidgetGlyph(widgetConfig, defaultIcon);
    const raw = isEffectiveRawValue(widgetConfig, ctx);
    const text = raw ? numStr : withIcon(glyph, core);
    const lowThreshold = widgetConfig.lowThreshold ?? 20;
    const defaultFg =
      isRemaining && amount <= lowThreshold ? (amount <= 0 ? 'danger' : 'warn') : 'widgets.quota';

    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg,
      meta: { codexColor: 'status-usage', remaining: credits.remaining, used: credits.used },
    });
  },
};

export const QUOTA_WIDGETS: WidgetDefinition[] = [
  rateLimit5hWidget,
  rateLimitWeeklyWidget,
  spendLimitWidget,
  extraUsageWidget,
  modelQuotaWidget,
  quotaTimerWidget,
  bankedResetsWidget,
  aiCreditsWidget,
];
