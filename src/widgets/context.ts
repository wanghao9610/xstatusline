import type { NumberFormatKind, WidgetConfig } from '../config/schema.js';
import type { NormalizedStatusContext, WidgetContext, WidgetDefinition } from '../core/types.js';
import {
  buildWidgetSegment,
  formatCompactNumber,
  isEffectiveRawValue,
  isHarnessCompatible,
  pickThresholdColor,
  resolveWidgetGlyph,
  withIcon,
} from './helpers.js';
import { formatMetricNumber } from './number-format.js';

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

function formatTokens(
  value: number,
  widgetConfig: Pick<WidgetConfig, 'numberFormat'>,
  ctx: Pick<WidgetContext, 'config'>,
): string {
  if (hasCustomNumberFormat('token', widgetConfig, ctx)) {
    return formatMetricNumber(value, 'token', widgetConfig, ctx.config);
  }
  return formatCompactNumber(value);
}

function resolveContextUsedPercent(status: NormalizedStatusContext): number | undefined {
  const cw = status.contextWindow;
  if (!cw) return undefined;
  if (typeof cw.usedPercent === 'number' && Number.isFinite(cw.usedPercent)) {
    return Math.max(0, cw.usedPercent);
  }
  if (typeof cw.remainingPercent === 'number' && Number.isFinite(cw.remainingPercent)) {
    return Math.max(0, 100 - cw.remainingPercent);
  }
  if (typeof cw.usedTokens === 'number' && typeof cw.maxTokens === 'number' && cw.maxTokens > 0) {
    return Math.max(0, (cw.usedTokens / cw.maxTokens) * 100);
  }
  return undefined;
}

const BAR_CHARS: Record<string, { filled: string; empty: string }> = {
  blocks: { filled: '█', empty: '░' },
  line: { filled: '━', empty: '─' },
  braille: { filled: '⣿', empty: '⣀' },
  ascii: { filled: '#', empty: '-' },
  dots: { filled: '●', empty: '○' },
};

export const contextBarWidget: WidgetDefinition = {
  type: 'context-bar',
  name: 'Context Progress Bar',
  description: 'Visual progress bar for context window usage with warn/danger thresholds',
  category: 'context',
  icon: '📊',
  defaultPriority: 82,
  compat: { claude: 'native', agy: 'native', grok: 'native', codex: 'native' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: {
    width: 10,
    style: 'blocks',
    warnAt: 70,
    dangerAt: 85,
    showPercentage: false,
    invertFill: false,
  },
  render(widgetConfig, ctx) {
    const rawPct = resolveContextUsedPercent(ctx.status);
    if (rawPct === undefined && !isHarnessCompatible(this.compat, ctx.status.harness.id)) {
      return null;
    }
    const usedPct = rawPct ?? 0;
    const isZero = rawPct === undefined || usedPct <= 0;
    if (widgetConfig.hideWhenZero === true && isZero) {
      return null;
    }

    const styleKey = widgetConfig.style ?? 'blocks';
    const defaultWidth = styleKey === 'line' ? 16 : 10;
    const width = Math.max(3, Math.min(40, widgetConfig.width ?? defaultWidth));
    const chars = BAR_CHARS[styleKey] ?? BAR_CHARS.blocks;
    const clamped = Math.max(0, Math.min(100, usedPct));
    const fillPct = widgetConfig.invertFill === true ? 100 - clamped : clamped;
    const filledCount = Math.round((fillPct / 100) * width);
    const bar = chars.filled.repeat(filledCount) + chars.empty.repeat(width - filledCount);

    const warnAt = widgetConfig.warnAt ?? 70;
    const dangerAt = widgetConfig.dangerAt ?? 85;
    const color = isZero
      ? 'muted'
      : pickThresholdColor(usedPct, warnAt, dangerAt, 'widgets.context');

    const text = widgetConfig.showPercentage
      ? `${bar} ${formatPercent(usedPct, widgetConfig, ctx)}`
      : bar;

    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg: color,
      defaultDim: isZero ? true : undefined,
      meta: { codexColor: 'status-progress', usedPercent: usedPct },
    });
  },
};

export const contextPercentageWidget: WidgetDefinition = {
  type: 'context-percentage',
  name: 'Context Percentage',
  description: 'Context window used or remaining percentage with threshold colors',
  category: 'context',
  icon: '📈',
  defaultPriority: 85,
  compat: { claude: 'native', agy: 'native', grok: 'native', codex: 'native' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: { mode: 'used', warnAt: 70, dangerAt: 85 },
  render(widgetConfig, ctx) {
    const rawPct = resolveContextUsedPercent(ctx.status);
    if (rawPct === undefined && !isHarnessCompatible(this.compat, ctx.status.harness.id)) {
      return null;
    }
    const usedPct = rawPct ?? 0;
    const isZero = rawPct === undefined || usedPct <= 0;
    if (widgetConfig.hideWhenZero === true && isZero) {
      return null;
    }

    const mode = widgetConfig.mode === 'remaining' ? 'remaining' : 'used';
    const remainingPct =
      typeof ctx.status.contextWindow?.remainingPercent === 'number'
        ? Math.max(0, ctx.status.contextWindow.remainingPercent)
        : Math.max(0, 100 - usedPct);

    const warnAt = widgetConfig.warnAt ?? 70;
    const dangerAt = widgetConfig.dangerAt ?? 85;
    const color = isZero
      ? 'muted'
      : pickThresholdColor(usedPct, warnAt, dangerAt, 'widgets.context');

    const raw = isEffectiveRawValue(widgetConfig, ctx);
    let text: string;
    if (mode === 'remaining') {
      const val = formatPercent(remainingPct, widgetConfig, ctx);
      text = raw ? val : `${val} left`;
    } else {
      text = formatPercent(usedPct, widgetConfig, ctx);
    }

    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg: color,
      defaultDim: isZero ? true : undefined,
      meta: { codexColor: 'status-usage', usedPercent: usedPct },
    });
  },
};

export const contextUsableWidget: WidgetDefinition = {
  type: 'context-usable',
  name: 'Context Usable %',
  description: 'Context usage normalized against the auto-compact threshold (default 80%)',
  category: 'context',
  icon: '📉',
  defaultPriority: 78,
  compat: { claude: 'native', agy: 'native', grok: 'native', codex: 'native' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: { threshold: 80, warnAt: 70, dangerAt: 85 },
  render(widgetConfig, ctx) {
    const cw = ctx.status.contextWindow;
    let usablePct: number | undefined;

    if (widgetConfig.threshold !== undefined) {
      // Explicit user threshold takes precedence over adapter pre-computed usablePercent.
      const usedPct = resolveContextUsedPercent(ctx.status);
      if (usedPct !== undefined) {
        const threshold = Math.max(1, Math.min(100, widgetConfig.threshold));
        usablePct = Math.min(100, (usedPct / threshold) * 100);
      }
    } else if (typeof cw?.usablePercent === 'number' && Number.isFinite(cw.usablePercent)) {
      usablePct = Math.max(0, cw.usablePercent);
    } else {
      const usedPct = resolveContextUsedPercent(ctx.status);
      if (usedPct !== undefined) {
        usablePct = Math.min(100, (usedPct / 80) * 100);
      }
    }

    if (usablePct === undefined) {
      if (!isHarnessCompatible(this.compat, ctx.status.harness.id)) {
        return null;
      }
      usablePct = 0;
    }

    const isZero = usablePct <= 0;
    if (widgetConfig.hideWhenZero === true && isZero) {
      return null;
    }

    const warnAt = widgetConfig.warnAt ?? 70;
    const dangerAt = widgetConfig.dangerAt ?? 85;
    const color = isZero
      ? 'muted'
      : pickThresholdColor(usablePct, warnAt, dangerAt, 'widgets.context');
    const pctStr = formatPercent(usablePct, widgetConfig, ctx);
    const raw = isEffectiveRawValue(widgetConfig, ctx);
    const text = raw ? pctStr : `usable ${pctStr}`;

    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg: color,
      defaultDim: isZero ? true : undefined,
      meta: { codexColor: 'status-usage', usablePercent: usablePct },
    });
  },
};

export const contextLengthWidget: WidgetDefinition = {
  type: 'context-length',
  name: 'Context Length',
  description: 'Used context tokens and maximum window size (e.g. 84.2k/200k)',
  category: 'context',
  icon: '📏',
  defaultPriority: 75,
  compat: { claude: 'native', agy: 'native', grok: 'native', codex: 'native' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: { showMax: true },
  render(widgetConfig, ctx) {
    const cw = ctx.status.contextWindow;
    const derivedUsedPct = resolveContextUsedPercent(ctx.status);

    let rawUsed = cw?.usedTokens;
    if (
      rawUsed === undefined &&
      derivedUsedPct !== undefined &&
      typeof cw?.maxTokens === 'number' &&
      cw.maxTokens > 0
    ) {
      rawUsed = Math.round((derivedUsedPct / 100) * cw.maxTokens);
    }

    if (rawUsed === undefined && !isHarnessCompatible(this.compat, ctx.status.harness.id)) {
      return null;
    }
    const used = rawUsed !== undefined && Number.isFinite(rawUsed) ? Math.max(0, rawUsed) : 0;
    const isZero = rawUsed === undefined || used <= 0;
    if (widgetConfig.hideWhenZero === true && isZero) {
      return null;
    }

    const showMax =
      widgetConfig.showMax !== false && typeof cw?.maxTokens === 'number' && cw.maxTokens > 0;
    const core = showMax
      ? `${formatTokens(used, widgetConfig, ctx)}/${formatTokens(cw!.maxTokens!, widgetConfig, ctx)}`
      : formatTokens(used, widgetConfig, ctx);

    const raw = isEffectiveRawValue(widgetConfig, ctx);
    const defaultIcon = widgetConfig.showIcon === true ? ctx.icons.context : '';
    const glyph = resolveWidgetGlyph(widgetConfig, defaultIcon);
    const text = raw ? core : withIcon(glyph, core);

    const usedPct = resolveContextUsedPercent(ctx.status) ?? 0;
    const color = isZero
      ? 'muted'
      : pickThresholdColor(
          usedPct,
          widgetConfig.warnAt ?? 70,
          widgetConfig.dangerAt ?? 85,
          'widgets.context',
        );

    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg: color,
      defaultDim: isZero ? true : undefined,
      meta: { codexColor: 'status-usage' },
    });
  },
};

export const contextWindowWidget: WidgetDefinition = {
  type: 'context-window',
  name: 'Context Window Size',
  description: 'Maximum context window token capacity (e.g. 200k, 1M)',
  category: 'context',
  icon: '📏',
  defaultPriority: 42,
  compat: { claude: 'native', agy: 'native', grok: 'native', codex: 'native' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: { showIcon: false },
  render(widgetConfig, ctx) {
    const maxTokens = ctx.status.contextWindow?.maxTokens;
    if (maxTokens === undefined || !Number.isFinite(maxTokens) || maxTokens <= 0) {
      return null;
    }

    const formatted = formatMetricNumber(maxTokens, 'token', widgetConfig, ctx.config);
    const raw = isEffectiveRawValue(widgetConfig, ctx);
    const defaultIcon = widgetConfig.showIcon === true ? ctx.icons.context : '';
    const glyph = resolveWidgetGlyph(widgetConfig, defaultIcon);
    const text = raw ? formatted : withIcon(glyph, formatted);

    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg: 'widgets.context',
      meta: { codexColor: 'status-metadata', maxTokens },
    });
  },
};

export const exceeds200kWidget: WidgetDefinition = {
  type: 'exceeds-200k',
  name: '>200k Alert',
  description: 'High-visibility alert badge when session context exceeds 200k tokens',
  category: 'context',
  icon: '🚨',
  defaultPriority: 90,
  compat: { claude: 'native', agy: 'native', grok: 'hidden', codex: 'hidden' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: { style: 'badge' },
  render(widgetConfig, ctx) {
    if (ctx.status.session.exceeds200k !== true) {
      return null;
    }

    const raw = isEffectiveRawValue(widgetConfig, ctx);
    const isBadge = widgetConfig.style !== 'text' && !raw;
    const defaultIcon = ctx.icons.style === 'text' ? '' : ctx.icons.exceeds200k;
    const glyph = resolveWidgetGlyph(widgetConfig, defaultIcon);
    const text = raw ? '>200k' : withIcon(glyph, '>200k');

    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg: isBadge ? ctx.theme.bg : 'danger',
      defaultBg: isBadge ? 'danger' : undefined,
      defaultBold: true,
      meta: { codexColor: 'status-state', exceeds200k: true },
    });
  },
};

export const CONTEXT_WIDGETS: WidgetDefinition[] = [
  contextBarWidget,
  contextPercentageWidget,
  contextUsableWidget,
  contextLengthWidget,
  contextWindowWidget,
  exceeds200kWidget,
];
