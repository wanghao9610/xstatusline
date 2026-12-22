import type { NumberFormatKind, WidgetConfig } from '../config/schema.js';
import type { WidgetContext, WidgetDefinition } from '../core/types.js';
import {
  buildWidgetSegment,
  isEffectiveRawValue,
  isHarnessCompatible,
  resolveWidgetGlyph,
  withIcon,
} from './helpers.js';
import { formatMetricNumber } from './number-format.js';
import { apiDurationWidget } from './session.js';

function hasCustomNumberFormat(
  kind: NumberFormatKind,
  widgetConfig: Pick<WidgetConfig, 'numberFormat'>,
  ctx: Pick<WidgetContext, 'config'>,
): boolean {
  return Boolean(widgetConfig.numberFormat || ctx.config.numberFormat?.[kind]);
}

export const sessionCostWidget: WidgetDefinition = {
  type: 'session-cost',
  name: 'Session Cost',
  description:
    'Cumulative session USD cost (with ~ prefix when estimated and optional subagent cost)',
  category: 'cost-quota',
  icon: '💰',
  defaultPriority: 72,
  compat: { claude: 'native', agy: 'native', grok: 'native', codex: 'native', pi: 'native' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: { precision: 2, showSubagent: false },
  render(widgetConfig, ctx) {
    const cost = ctx.status.cost;
    const isAgyEnterpriseWithoutCost =
      ctx.status.harness.id === 'agy' &&
      Boolean(ctx.status.harness.planTier?.toLowerCase().includes('enterprise')) &&
      cost === undefined;
    if (isAgyEnterpriseWithoutCost) {
      return null;
    }

    const rawUsd = cost?.totalUsd;
    const hasUsd = rawUsd !== undefined && Number.isFinite(rawUsd);
    if (!hasUsd && !isHarnessCompatible(this.compat, ctx.status.harness.id)) {
      return null;
    }
    const usd = hasUsd ? Math.max(0, rawUsd) : 0;
    const isZero = !hasUsd || usd <= 0;
    if (widgetConfig.hideWhenZero === true && isZero) {
      return null;
    }

    const precision = widgetConfig.precision ?? 2;
    const estPrefix = cost?.estimated === true ? '~' : '';
    const useCustomFmt = hasCustomNumberFormat('cost', widgetConfig, ctx);
    const amountStr = useCustomFmt
      ? formatMetricNumber(usd, 'cost', widgetConfig, ctx.config)
      : `$${usd.toFixed(precision)}`;
    const formatted = `${estPrefix}${amountStr}`;
    const subagentSuffix =
      widgetConfig.showSubagent === true &&
      typeof cost?.subagentUsd === 'number' &&
      Number.isFinite(cost.subagentUsd) &&
      cost.subagentUsd > 0
        ? ` +${
            useCustomFmt
              ? formatMetricNumber(cost.subagentUsd, 'cost', widgetConfig, ctx.config)
              : `$${cost.subagentUsd.toFixed(precision)}`
          } sub`
        : '';

    const raw = isEffectiveRawValue(widgetConfig, ctx);
    let text: string;
    if (raw) {
      text = formatted;
    } else if (widgetConfig.glyph !== undefined) {
      text = withIcon(widgetConfig.glyph, `${formatted}${subagentSuffix}`);
    } else if (ctx.icons.cost && ctx.icons.cost !== '$') {
      text = `${ctx.icons.cost}${formatted}${subagentSuffix}`;
    } else {
      text = `${formatted}${subagentSuffix}`;
    }

    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg: isZero ? 'muted' : 'widgets.cost',
      defaultDim: isZero ? true : undefined,
      meta: { codexColor: 'status-usage', estimated: cost?.estimated === true },
    });
  },
};

export const costRateWidget: WidgetDefinition = {
  type: 'cost-rate',
  name: 'Cost Burn Rate',
  description: 'Session spend burn rate in USD/hour (clock or active API duration basis)',
  category: 'cost-quota',
  icon: '📈',
  defaultPriority: 48,
  compat: { claude: 'native', agy: 'enriched', grok: 'native', codex: 'enriched', pi: 'native' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: { precision: 2, basis: 'clock' },
  render(widgetConfig, ctx) {
    const isAgyEnterpriseWithoutCost =
      ctx.status.harness.id === 'agy' &&
      Boolean(ctx.status.harness.planTier?.toLowerCase().includes('enterprise')) &&
      ctx.status.cost === undefined;
    if (isAgyEnterpriseWithoutCost) {
      return null;
    }

    const basis = widgetConfig.basis === 'api' ? 'api' : 'clock';
    const usd = ctx.status.cost?.totalUsd;
    const durationMs =
      basis === 'api' ? ctx.status.session.apiDurationMs : ctx.status.session.durationMs;
    const hasRate =
      usd !== undefined &&
      Number.isFinite(usd) &&
      durationMs !== undefined &&
      Number.isFinite(durationMs) &&
      durationMs >= 10_000;

    // `basis: 'api'` divides by `session.apiDurationMs`, so its zero-rate baseline follows
    // `api-duration` compat (hidden on Codex, which never reports active API time).
    const baselineCompat = basis === 'api' ? apiDurationWidget.compat : this.compat;
    if (!hasRate && !isHarnessCompatible(baselineCompat, ctx.status.harness.id)) {
      return null;
    }

    const perHour = hasRate ? Math.max(0, usd / (durationMs / 3_600_000)) : 0;
    const isZero = !hasRate || perHour <= 0;
    if (widgetConfig.hideWhenZero === true && isZero) {
      return null;
    }

    const precision = widgetConfig.precision ?? 2;
    const useCustomFmt = hasCustomNumberFormat('cost', widgetConfig, ctx);
    const raw = isEffectiveRawValue(widgetConfig, ctx);
    let text: string;
    if (useCustomFmt) {
      text = raw
        ? formatMetricNumber(perHour, 'cost', widgetConfig, ctx.config, { currencySymbol: '' })
        : `${formatMetricNumber(perHour, 'cost', widgetConfig, ctx.config)}/hr`;
    } else {
      const numStr = perHour.toFixed(precision);
      text = raw ? numStr : `$${numStr}/hr`;
    }

    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg: isZero ? 'muted' : 'widgets.cost',
      defaultDim: isZero ? true : undefined,
      meta: { codexColor: 'status-usage', basis },
    });
  },
};

export const linesChangedWidget: WidgetDefinition = {
  type: 'lines-changed',
  name: 'Lines Changed',
  description: 'Session code lines added and removed (+ins -del)',
  category: 'cost-quota',
  icon: '📝',
  defaultPriority: 50,
  compat: { claude: 'native', agy: 'hidden', grok: 'hidden', codex: 'hidden', pi: 'hidden' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  render(widgetConfig, ctx) {
    const rawAdded = ctx.status.cost?.linesAdded;
    const rawRemoved = ctx.status.cost?.linesRemoved;
    const added =
      rawAdded !== undefined && Number.isFinite(rawAdded) ? Math.max(0, rawAdded) : undefined;
    const removed =
      rawRemoved !== undefined && Number.isFinite(rawRemoved) ? Math.max(0, rawRemoved) : undefined;
    if (added === undefined && removed === undefined) {
      return null;
    }
    const addNum = added ?? 0;
    const remNum = removed ?? 0;
    if (addNum === 0 && remNum === 0) {
      return null;
    }

    const parts: string[] = [];
    if (addNum > 0 || added !== undefined) parts.push(`+${addNum}`);
    if (remNum > 0 || removed !== undefined) parts.push(`-${remNum}`);
    const core = parts.join(' ');
    const raw = isEffectiveRawValue(widgetConfig, ctx);
    const defaultIcon = widgetConfig.showIcon === true ? ctx.icons.linesChanged : '';
    const glyph = resolveWidgetGlyph(widgetConfig, defaultIcon);
    const text = raw ? core : withIcon(glyph, core);

    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg: addNum === 0 && remNum > 0 ? 'widgets.gitRemoved' : 'widgets.gitAdded',
      meta: { codexColor: 'status-metadata' },
    });
  },
};

export const COST_WIDGETS: WidgetDefinition[] = [
  sessionCostWidget,
  costRateWidget,
  linesChangedWidget,
];
