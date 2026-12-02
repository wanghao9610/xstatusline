import type { WidgetDefinition } from '../core/types.js';
import {
  buildWidgetSegment,
  formatCompactNumber,
  formatResetCountdown,
  isHarnessCompatible,
  withIcon,
} from './helpers.js';

export const tokensInputWidget: WidgetDefinition = {
  type: 'tokens-input',
  name: 'Input Tokens',
  description: 'Cumulative or current input token count',
  category: 'context',
  icon: '📥',
  defaultPriority: 45,
  compat: { claude: 'native', agy: 'native', grok: 'native', codex: 'native' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  render(widgetConfig, ctx) {
    const rawCount = ctx.status.tokens?.input;
    const hasCount = rawCount !== undefined && Number.isFinite(rawCount);
    if (!hasCount && !isHarnessCompatible(this.compat, ctx.status.harness.id)) {
      return null;
    }
    const count = hasCount ? Math.max(0, rawCount) : 0;
    const isZero = !hasCount || count <= 0;
    if (widgetConfig.hideWhenZero === true && isZero) {
      return null;
    }
    const formatted = formatCompactNumber(count);
    const text = widgetConfig.rawValue ? formatted : `in ${formatted}`;
    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg: isZero ? 'muted' : 'widgets.tokens',
      defaultDim: isZero ? true : undefined,
      meta: { codexColor: 'status-usage' },
    });
  },
};

export const tokensOutputWidget: WidgetDefinition = {
  type: 'tokens-output',
  name: 'Output Tokens',
  description: 'Cumulative or current output token count',
  category: 'context',
  icon: '📤',
  defaultPriority: 45,
  compat: { claude: 'native', agy: 'native', grok: 'native', codex: 'native' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  render(widgetConfig, ctx) {
    const rawCount = ctx.status.tokens?.output;
    const hasCount = rawCount !== undefined && Number.isFinite(rawCount);
    if (!hasCount && !isHarnessCompatible(this.compat, ctx.status.harness.id)) {
      return null;
    }
    const count = hasCount ? Math.max(0, rawCount) : 0;
    const isZero = !hasCount || count <= 0;
    if (widgetConfig.hideWhenZero === true && isZero) {
      return null;
    }
    const formatted = formatCompactNumber(count);
    const text = widgetConfig.rawValue ? formatted : `out ${formatted}`;
    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg: isZero ? 'muted' : 'widgets.tokens',
      defaultDim: isZero ? true : undefined,
      meta: { codexColor: 'status-usage' },
    });
  },
};

export const tokensCachedWidget: WidgetDefinition = {
  type: 'tokens-cached',
  name: 'Cached Tokens',
  description: 'Prompt cache read/write token count',
  category: 'context',
  icon: '💾',
  defaultPriority: 40,
  compat: { claude: 'native', agy: 'native', grok: 'native', codex: 'native' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: { showIcon: true },
  render(widgetConfig, ctx) {
    const rawRead = ctx.status.tokens?.cachedRead;
    const rawWrite = ctx.status.tokens?.cachedWrite;
    const read = rawRead !== undefined && Number.isFinite(rawRead) ? rawRead : undefined;
    const write = rawWrite !== undefined && Number.isFinite(rawWrite) ? rawWrite : undefined;
    const hasCached = read !== undefined || write !== undefined;
    if (!hasCached && !isHarnessCompatible(this.compat, ctx.status.harness.id)) {
      return null;
    }
    const total = hasCached ? Math.max(0, (read ?? 0) + (write ?? 0)) : 0;
    const isZero = !hasCached || total <= 0;
    if (widgetConfig.hideWhenZero === true && isZero) {
      return null;
    }
    const formatted = formatCompactNumber(total);
    let text: string;
    if (widgetConfig.rawValue) {
      text = formatted;
    } else {
      text = widgetConfig.showIcon !== false ? withIcon(ctx.icons.cache, formatted) : formatted;
    }
    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg: isZero ? 'muted' : 'widgets.tokens',
      defaultDim: isZero ? true : undefined,
      meta: { codexColor: 'status-usage' },
    });
  },
};

export const tokensTotalWidget: WidgetDefinition = {
  type: 'tokens-total',
  name: 'Total Tokens',
  description: 'Total session tokens across input, output, and cache',
  category: 'context',
  icon: '🔢',
  defaultPriority: 50,
  compat: { claude: 'native', agy: 'native', grok: 'native', codex: 'native' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  render(widgetConfig, ctx) {
    const t = ctx.status.tokens;
    let rawTotal = t?.total;
    if (rawTotal === undefined && t) {
      const parts = [t.input, t.output, t.cachedRead, t.cachedWrite].filter(
        (v): v is number => typeof v === 'number' && Number.isFinite(v),
      );
      if (parts.length > 0) {
        rawTotal = parts.reduce((acc, v) => acc + v, 0);
      }
    }

    const hasTotal = rawTotal !== undefined && Number.isFinite(rawTotal);
    if (!hasTotal && !isHarnessCompatible(this.compat, ctx.status.harness.id)) {
      return null;
    }
    const total = rawTotal !== undefined && Number.isFinite(rawTotal) ? Math.max(0, rawTotal) : 0;
    const isZero = !hasTotal || total <= 0;
    if (widgetConfig.hideWhenZero === true && isZero) {
      return null;
    }

    const formatted = formatCompactNumber(total);
    const text = widgetConfig.rawValue ? formatted : withIcon(ctx.icons.tokens, formatted);
    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg: isZero ? 'muted' : 'widgets.tokens',
      defaultDim: isZero ? true : undefined,
      meta: { codexColor: 'status-usage' },
    });
  },
};

export const tokenSpeedWidget: WidgetDefinition = {
  type: 'token-speed',
  name: 'Token Speed',
  description: 'Token throughput in tok/s (output, input, or total)',
  category: 'context',
  icon: '⚡',
  defaultPriority: 58,
  compat: { claude: 'native', agy: 'enriched', grok: 'native', codex: 'enriched' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: { mode: 'output', style: 'default', precision: 1, showIcon: true },
  render(widgetConfig, ctx) {
    const speed = ctx.status.speed;
    const mode = widgetConfig.mode ?? 'output';
    const rawValue = speed
      ? mode === 'input'
        ? speed.inputTokPerSec
        : mode === 'total'
          ? speed.totalTokPerSec
          : speed.outputTokPerSec
      : undefined;

    const hasSpeed = rawValue !== undefined && Number.isFinite(rawValue) && rawValue > 0;
    if (!hasSpeed) {
      if (
        widgetConfig.hideWhenZero === true ||
        !isHarnessCompatible(this.compat, ctx.status.harness.id)
      ) {
        return null;
      }
    }

    const effectiveValue = hasSpeed ? rawValue : 0;
    const precision = widgetConfig.precision ?? 1;
    const numStr = effectiveValue.toFixed(precision);
    let text: string;
    if (widgetConfig.rawValue) {
      text = numStr;
    } else {
      const unit = widgetConfig.style === 'compact' ? 't/s' : 'tok/s';
      const core = `${numStr} ${unit}`;
      text = widgetConfig.showIcon !== false ? withIcon(ctx.icons.speed, core) : core;
    }

    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg: hasSpeed ? 'widgets.tokens' : 'muted',
      defaultDim: hasSpeed ? undefined : true,
      meta: { codexColor: 'status-usage', source: speed?.source },
    });
  },
};

export const cacheRateWidget: WidgetDefinition = {
  type: 'cache-rate',
  name: 'Cache Hit Rate',
  description: 'Prompt cache hit percentage with optional TTL countdown and misses',
  category: 'context',
  icon: '🔥',
  defaultPriority: 54,
  compat: { claude: 'native', agy: 'native', grok: 'native', codex: 'native' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: { scope: 'session', showTtl: true, showMisses: false, showIcon: true },
  render(widgetConfig, ctx) {
    const scope = widgetConfig.scope === 'turn' ? 'turn' : 'session';
    let hitRatio: number | undefined;

    if (scope === 'turn') {
      const t = ctx.status.tokens;
      if (t?.turnCachedRead !== undefined) {
        const denom = (t.turnInput ?? 0) + t.turnCachedRead + (t.turnCachedWrite ?? 0);
        if (denom > 0) {
          hitRatio = Math.min(1, Math.max(0, t.turnCachedRead / denom));
        }
      }
    }

    if (hitRatio === undefined) {
      hitRatio = ctx.status.promptCache?.hitRatio;
    }

    const hasRatio = hitRatio !== undefined && Number.isFinite(hitRatio);
    if (!hasRatio && !isHarnessCompatible(this.compat, ctx.status.harness.id)) {
      return null;
    }

    const effectiveRatio = hitRatio !== undefined && Number.isFinite(hitRatio) ? hitRatio : 0;
    const pct = Math.round(Math.min(100, Math.max(0, effectiveRatio * 100)));
    const isZero = !hasRatio || pct <= 0;
    if (widgetConfig.hideWhenZero === true && isZero) {
      return null;
    }

    const defaultFg = isZero ? 'muted' : pct >= 75 ? 'success' : pct >= 40 ? 'warn' : 'danger';
    const pc = ctx.status.promptCache;
    const isExpired = pc?.expiresAt !== undefined && pc.expiresAt <= ctx.now;
    const isCold = isZero || pc?.warm === false || isExpired;

    let text: string;
    if (widgetConfig.rawValue) {
      text = `${pct}%`;
    } else {
      const showIcon = widgetConfig.showIcon !== false;
      const iconStyle = ctx.icons.style;
      const icon = !showIcon
        ? ''
        : iconStyle === 'text'
          ? 'cache'
          : iconStyle === 'none'
            ? ''
            : isCold
              ? ctx.icons.cacheCold
              : ctx.icons.cacheWarm;

      const parts: string[] = [withIcon(icon, `${pct}%`)];
      const showColdTag = !showIcon || iconStyle === 'text' || iconStyle === 'none';

      if (
        hasRatio &&
        widgetConfig.showTtl !== false &&
        pc &&
        (pc.expiresAt !== undefined || pc.warm === false)
      ) {
        if (pc.warm === false) {
          if (showColdTag) {
            parts.push('(cold)');
          }
        } else if (pc.expiresAt !== undefined) {
          const countdown = formatResetCountdown(pc.expiresAt, ctx.now);
          if (countdown && countdown !== 'now') {
            parts.push(`(${countdown})`);
          } else if (showColdTag) {
            parts.push('(cold)');
          }
        }
      }
      if (
        hasRatio &&
        widgetConfig.showMisses === true &&
        typeof pc?.misses === 'number' &&
        pc.misses > 0
      ) {
        parts.push(`${pc.misses}m`);
      }
      text = parts.join(' ');
    }

    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg,
      defaultDim: isZero ? true : undefined,
      meta: { codexColor: 'status-usage', hitPercent: pct },
    });
  },
};

export const cacheTimerWidget: WidgetDefinition = {
  type: 'cache-timer',
  name: 'Cache Warm/Cold Timer',
  description: 'Prompt cache warm countdown or cold recache indicator (Claude Code)',
  category: 'context',
  icon: '🧊',
  defaultPriority: 52,
  compat: { claude: 'native', agy: 'hidden', grok: 'hidden', codex: 'hidden' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: { showRecacheCost: false },
  render(widgetConfig, ctx) {
    const pc = ctx.status.promptCache;
    const hasTimer = Boolean(pc && (pc.warm !== undefined || pc.expiresAt !== undefined));
    if (!hasTimer) {
      if (
        widgetConfig.hideWhenZero === true ||
        !isHarnessCompatible(this.compat, ctx.status.harness.id)
      ) {
        return null;
      }
      const core = 'cold';
      const coldIcon =
        ctx.icons.style === 'text' && ctx.icons.cacheCold.toLowerCase() === 'cold'
          ? ''
          : ctx.icons.cacheCold;
      const text = widgetConfig.rawValue ? core : withIcon(coldIcon, core);
      return buildWidgetSegment(widgetConfig, ctx, {
        text,
        defaultPriority: this.defaultPriority,
        defaultFg: 'muted',
        defaultDim: true,
        meta: { codexColor: 'status-metadata', warm: false },
      });
    }

    const isExpired = pc!.expiresAt !== undefined && pc!.expiresAt <= ctx.now;
    const isWarm = pc!.warm === true ? !isExpired : pc!.warm === undefined && !isExpired;
    if (!isWarm && widgetConfig.hideWhenZero === true) {
      return null;
    }

    let text: string;
    let defaultFg: string;
    let defaultDim: boolean | undefined;

    if (isWarm) {
      const countdown =
        formatResetCountdown(pc!.expiresAt, ctx.now) ??
        (pc!.ttlSeconds ? `${Math.max(1, Math.round(pc!.ttlSeconds / 60))}m` : 'warm');
      const remainingMs = pc!.expiresAt !== undefined ? pc!.expiresAt - ctx.now : undefined;
      defaultFg = remainingMs !== undefined && remainingMs < 60_000 ? 'warn' : 'success';
      const warmIcon =
        ctx.icons.style === 'text' && ctx.icons.cacheWarm.toLowerCase() === countdown.toLowerCase()
          ? ''
          : ctx.icons.cacheWarm;
      text = widgetConfig.rawValue ? countdown : withIcon(warmIcon, countdown);
    } else {
      const recacheSuffix =
        widgetConfig.showRecacheCost === true &&
        typeof pc!.recacheTokensIfCold === 'number' &&
        pc!.recacheTokensIfCold > 0
          ? ` ~${formatCompactNumber(pc!.recacheTokensIfCold)}`
          : '';
      const core = `cold${recacheSuffix}`;
      defaultFg = 'muted';
      defaultDim = true;
      const coldIcon =
        ctx.icons.style === 'text' && ctx.icons.cacheCold.toLowerCase() === 'cold'
          ? ''
          : ctx.icons.cacheCold;
      text = widgetConfig.rawValue ? core : withIcon(coldIcon, core);
    }

    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg,
      defaultDim,
      meta: { codexColor: 'status-metadata', warm: isWarm },
    });
  },
};

export const TOKEN_WIDGETS: WidgetDefinition[] = [
  tokensInputWidget,
  tokensOutputWidget,
  tokensCachedWidget,
  tokensTotalWidget,
  tokenSpeedWidget,
  cacheRateWidget,
  cacheTimerWidget,
];
