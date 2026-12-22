import type { NumberFormatKind, WidgetConfig } from '../config/schema.js';
import type { WidgetContext, WidgetDefinition } from '../core/types.js';
import {
  DEFAULT_COST_RATE_DANGER_USD,
  DEFAULT_COST_RATE_WARN_USD,
  DEFAULT_PROJECT_COST_DANGER_USD,
  DEFAULT_PROJECT_COST_WARN_USD,
  DEFAULT_SESSION_COST_DANGER_USD,
  DEFAULT_SESSION_COST_WARN_USD,
  resolveCostCurrency,
  resolveCostThresholdColor,
} from './currency.js';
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
    'Cumulative session cost in USD or CNY (with ~ prefix when estimated and optional subagent cost)',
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
      cost?.totalUsd === undefined;
    if (isAgyEnterpriseWithoutCost) {
      return null;
    }

    const rawUsd = cost?.totalUsd;
    const hasUsd = rawUsd !== undefined && Number.isFinite(rawUsd);
    if (!hasUsd && !isHarnessCompatible(this.compat, ctx.status.harness.id)) {
      return null;
    }
    const usd = rawUsd !== undefined && Number.isFinite(rawUsd) ? Math.max(0, rawUsd) : 0;
    const isZero = !hasUsd || usd <= 0;
    if (widgetConfig.hideWhenZero === true && isZero) {
      return null;
    }

    const { currency, symbol, multiplier } = resolveCostCurrency(widgetConfig, 'USD');
    const amount = usd * multiplier;
    const precision = widgetConfig.precision ?? 2;
    const estPrefix = cost?.estimated === true ? '~' : '';
    const useCustomFmt = hasCustomNumberFormat('cost', widgetConfig, ctx);
    const amountStr = useCustomFmt
      ? formatMetricNumber(amount, 'cost', widgetConfig, ctx.config, { currencySymbol: symbol })
      : `${symbol}${amount.toFixed(precision)}`;
    const formatted = `${estPrefix}${amountStr}`;
    const subagentSuffix =
      widgetConfig.showSubagent === true &&
      typeof cost?.subagentUsd === 'number' &&
      Number.isFinite(cost.subagentUsd) &&
      cost.subagentUsd > 0
        ? ` +${
            useCustomFmt
              ? formatMetricNumber(
                  cost.subagentUsd * multiplier,
                  'cost',
                  widgetConfig,
                  ctx.config,
                  {
                    currencySymbol: symbol,
                  },
                )
              : `${symbol}${(cost.subagentUsd * multiplier).toFixed(precision)}`
          } sub`
        : '';

    const raw = isEffectiveRawValue(widgetConfig, ctx);
    let text: string;
    if (raw) {
      text = formatted;
    } else if (widgetConfig.glyph !== undefined) {
      text = withIcon(widgetConfig.glyph, `${formatted}${subagentSuffix}`);
    } else if (ctx.icons.cost && ctx.icons.cost !== '$') {
      const costIcon =
        currency === 'CNY' && ctx.icons.cost === '\uF155' ? '\uF157' : ctx.icons.cost;
      text = `${costIcon}${formatted}${subagentSuffix}`;
    } else {
      text = `${formatted}${subagentSuffix}`;
    }

    const defaultFg = isZero
      ? 'muted'
      : resolveCostThresholdColor(amount, widgetConfig, {
          warnUsd: DEFAULT_SESSION_COST_WARN_USD,
          dangerUsd: DEFAULT_SESSION_COST_DANGER_USD,
          multiplier,
        });

    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg,
      defaultDim: isZero ? true : undefined,
      meta: { codexColor: 'status-usage', estimated: cost?.estimated === true, currency },
    });
  },
};

export const projectCostWidget: WidgetDefinition = {
  type: 'project-cost',
  name: 'Project Cost',
  description:
    'Cumulative project cost across all sessions in USD or CNY (all harnesses or active harness only)',
  category: 'cost-quota',
  icon: '💼',
  defaultPriority: 68,
  compat: {
    claude: 'enriched',
    agy: 'enriched',
    grok: 'enriched',
    codex: 'enriched',
    pi: 'enriched',
  },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: { precision: 2, scope: 'all', showCounts: false, showIcon: true },
  render(widgetConfig, ctx) {
    const scope = widgetConfig.scope === 'harness' ? 'harness' : 'all';
    const cost = ctx.status.cost;
    const project = cost?.project;

    const isAgyEnterprise =
      ctx.status.harness.id === 'agy' &&
      Boolean(ctx.status.harness.planTier?.toLowerCase().includes('enterprise'));
    if (
      isAgyEnterprise &&
      (cost === undefined ||
        (scope === 'harness' &&
          cost.totalUsd === undefined &&
          (project?.harnessTotalUsd ?? 0) <= 0))
    ) {
      return null;
    }

    let rawUsd: number | undefined;
    let sessionCount = 0;
    let estimated = false;

    if (project !== undefined) {
      if (scope === 'harness') {
        if (project.harnessTotalUsd !== undefined) {
          rawUsd = project.harnessTotalUsd;
          sessionCount = project.harnessSessionCount ?? 0;
          estimated = project.harnessEstimated === true;
        } else {
          rawUsd = project.totalUsd;
          sessionCount = project.sessionCount;
          estimated = project.estimated === true;
        }
      } else {
        rawUsd = project.totalUsd;
        sessionCount = project.sessionCount;
        estimated = project.estimated === true;
      }
    } else if (cost?.totalUsd !== undefined && Number.isFinite(cost.totalUsd)) {
      rawUsd = Math.max(0, cost.totalUsd);
      sessionCount = rawUsd > 0 ? 1 : 0;
      estimated = cost.estimated === true;
    }

    const hasUsd = rawUsd !== undefined && Number.isFinite(rawUsd);
    if (!hasUsd && !isHarnessCompatible(this.compat, ctx.status.harness.id)) {
      return null;
    }
    const usd = rawUsd !== undefined && Number.isFinite(rawUsd) ? Math.max(0, rawUsd) : 0;
    const isZero = !hasUsd || usd <= 0;
    if (widgetConfig.hideWhenZero === true && isZero) {
      return null;
    }

    const { currency, symbol, multiplier } = resolveCostCurrency(widgetConfig, 'USD');
    const amount = usd * multiplier;
    const precision = widgetConfig.precision ?? 2;
    const estPrefix = estimated && !isZero ? '~' : '';
    const useCustomFmt = hasCustomNumberFormat('cost', widgetConfig, ctx);
    const amountStr = useCustomFmt
      ? formatMetricNumber(amount, 'cost', widgetConfig, ctx.config, { currencySymbol: symbol })
      : `${symbol}${amount.toFixed(precision)}`;
    const formatted = `${estPrefix}${amountStr}`;
    const countSuffix =
      widgetConfig.showCounts === true && sessionCount > 0 ? ` (${sessionCount})` : '';

    const raw = isEffectiveRawValue(widgetConfig, ctx);
    const defaultIcon = widgetConfig.showIcon !== false ? ctx.icons.projectCost : '';
    const glyph = resolveWidgetGlyph(widgetConfig, defaultIcon);
    const text = raw ? formatted : withIcon(glyph, `${formatted}${countSuffix}`);

    const defaultFg = isZero
      ? 'muted'
      : resolveCostThresholdColor(amount, widgetConfig, {
          warnUsd: DEFAULT_PROJECT_COST_WARN_USD,
          dangerUsd: DEFAULT_PROJECT_COST_DANGER_USD,
          multiplier,
        });

    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg,
      defaultDim: isZero ? true : undefined,
      meta: {
        codexColor: 'status-usage',
        estimated,
        currency,
        scope,
        sessionCount,
      },
    });
  },
};

export const costRateWidget: WidgetDefinition = {
  type: 'cost-rate',
  name: 'Cost Burn Rate',
  description:
    'Session spend burn rate in USD/hour or CNY/hour (clock or active API duration basis)',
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
      ctx.status.cost?.totalUsd === undefined;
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

    const perHourUsd = hasRate ? Math.max(0, usd / (durationMs / 3_600_000)) : 0;
    const isZero = !hasRate || perHourUsd <= 0;
    if (widgetConfig.hideWhenZero === true && isZero) {
      return null;
    }

    const { currency, symbol, multiplier } = resolveCostCurrency(widgetConfig, 'USD');
    const perHour = perHourUsd * multiplier;
    const precision = widgetConfig.precision ?? 2;
    const useCustomFmt = hasCustomNumberFormat('cost', widgetConfig, ctx);
    const raw = isEffectiveRawValue(widgetConfig, ctx);
    let text: string;
    if (useCustomFmt) {
      text = raw
        ? formatMetricNumber(perHour, 'cost', widgetConfig, ctx.config, { currencySymbol: '' })
        : `${formatMetricNumber(perHour, 'cost', widgetConfig, ctx.config, { currencySymbol: symbol })}/hr`;
    } else {
      const numStr = perHour.toFixed(precision);
      text = raw ? numStr : `${symbol}${numStr}/hr`;
    }

    const defaultFg = isZero
      ? 'muted'
      : resolveCostThresholdColor(perHour, widgetConfig, {
          warnUsd: DEFAULT_COST_RATE_WARN_USD,
          dangerUsd: DEFAULT_COST_RATE_DANGER_USD,
          multiplier,
        });

    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg,
      defaultDim: isZero ? true : undefined,
      meta: { codexColor: 'status-usage', basis, currency },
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
  projectCostWidget,
  costRateWidget,
  linesChangedWidget,
];
