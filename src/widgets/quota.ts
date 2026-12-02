import type { QuotaBucket, WidgetContext, WidgetDefinition } from '../core/types.js';
import type { WidgetConfig } from '../config/schema.js';
import {
  buildWidgetSegment,
  formatResetCountdown,
  pickThresholdColor,
  resolveTimestampMs,
  withIcon,
} from './helpers.js';

const FIVE_HOURS_SECONDS = 18_000;
const SEVEN_DAYS_SECONDS = 604_800;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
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
  const mode = widgetConfig.mode === 'remaining' ? 'remaining' : 'used';
  const displayPct = Math.round(mode === 'remaining' ? remaining : used);

  const warnAt = widgetConfig.warnAt ?? 70;
  const dangerAt = widgetConfig.dangerAt ?? 90;
  let color = pickThresholdColor(used, warnAt, dangerAt, 'widgets.quota');

  const label = bucket.label?.trim() || defaultLabel;
  const showReset = widgetConfig.showReset !== false;
  const countdown = showReset ? formatResetCountdown(bucket.resetsAt, ctx.now) : null;

  const showPace = widgetConfig.showPace === true;
  const showForecast = widgetConfig.showForecast === true;

  let paceMarker: string | undefined;
  let forecastStr: string | undefined;

  if (showPace || showForecast) {
    const windowSeconds =
      bucket.windowSeconds !== undefined && bucket.windowSeconds > 0
        ? bucket.windowSeconds
        : defaultWindowSeconds;
    const targetMs = resolveTimestampMs(bucket.resetsAt);
    // Only compute pace/forecast while the quota window is still active (unexpired).
    if (targetMs !== null && targetMs > ctx.now && windowSeconds > 0) {
      const remSec = Math.max(0, (targetMs - ctx.now) / 1000);
      const elapsedPct = clamp((1 - remSec / windowSeconds) * 100, 0, 100);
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
      if (showForecast && elapsedPct >= 5) {
        forecastStr = `→${Math.round((used / elapsedPct) * 100)}%`;
      }
    }
  }

  let text: string;
  if (widgetConfig.rawValue) {
    text = `${displayPct}%`;
  } else {
    const parts: string[] = [label];
    if (widgetConfig.showBar) {
      const barWidth = 5;
      const filled = Math.round((Math.min(100, used) / 100) * barWidth);
      parts.push('█'.repeat(filled) + '░'.repeat(barWidth - filled));
    }
    parts.push(mode === 'remaining' ? `${displayPct}% left` : `${displayPct}%`);
    if (paceMarker) {
      parts.push(paceMarker);
    }
    if (forecastStr) {
      parts.push(forecastStr);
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

    let text: string;
    if (widgetConfig.rawValue) {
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
      text = withIcon(ctx.icons.bankedResets, parts.join(' '));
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
    const icon = ctx.icons.credits && ctx.icons.credits !== 'cr' ? ctx.icons.credits : '';
    const text = widgetConfig.rawValue
      ? numStr
      : widgetConfig.showIcon === true
        ? withIcon(icon, core)
        : core;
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
  bankedResetsWidget,
  aiCreditsWidget,
];
