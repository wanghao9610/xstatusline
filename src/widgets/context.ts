import type { NormalizedStatusContext, WidgetDefinition } from '../core/types.js';
import {
  buildWidgetSegment,
  formatCompactNumber,
  isHarnessCompatible,
  pickThresholdColor,
  withIcon,
} from './helpers.js';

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
  defaultOptions: { width: 10, style: 'blocks', warnAt: 70, dangerAt: 85, showPercentage: false },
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

    const width = Math.max(3, Math.min(40, widgetConfig.width ?? 10));
    const styleKey = widgetConfig.style ?? 'blocks';
    const chars = BAR_CHARS[styleKey] ?? BAR_CHARS.blocks;
    const clamped = Math.max(0, Math.min(100, usedPct));
    const filledCount = Math.round((clamped / 100) * width);
    const bar = chars.filled.repeat(filledCount) + chars.empty.repeat(width - filledCount);

    const warnAt = widgetConfig.warnAt ?? 70;
    const dangerAt = widgetConfig.dangerAt ?? 85;
    const color = isZero
      ? 'muted'
      : pickThresholdColor(usedPct, warnAt, dangerAt, 'widgets.context');

    const text = widgetConfig.showPercentage ? `${bar} ${Math.round(usedPct)}%` : bar;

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

    let text: string;
    if (mode === 'remaining') {
      const val = Math.round(remainingPct);
      text = widgetConfig.rawValue ? `${val}%` : `${val}% left`;
    } else {
      const val = Math.round(usedPct);
      text = `${val}%`;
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
    const rounded = Math.round(usablePct);
    const text = widgetConfig.rawValue ? `${rounded}%` : `usable ${rounded}%`;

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
      ? `${formatCompactNumber(used)}/${formatCompactNumber(cw!.maxTokens!)}`
      : formatCompactNumber(used);

    const text =
      widgetConfig.rawValue || widgetConfig.showIcon !== true
        ? core
        : withIcon(ctx.icons.context, core);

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

export const CONTEXT_WIDGETS: WidgetDefinition[] = [
  contextBarWidget,
  contextPercentageWidget,
  contextUsableWidget,
  contextLengthWidget,
];
