import type { NumberFormatKind, WidgetConfig } from '../config/schema.js';
import type { PromptCacheMissCause, WidgetContext, WidgetDefinition } from '../core/types.js';
import {
  buildWidgetSegment,
  formatCompactNumber,
  formatResetCountdown,
  isEffectiveRawValue,
  isHarnessCompatible,
  resolveTimestampMs,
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

function formatRelativeAge(timestampMs: number, now: number): string {
  const ageMs = Math.max(0, now - timestampMs);
  if (ageMs < 5_000) {
    return 'just now';
  }
  if (ageMs < 60_000) {
    return `${Math.floor(ageMs / 1_000)}s ago`;
  }
  if (ageMs < 3_600_000) {
    return `${Math.floor(ageMs / 60_000)}m ago`;
  }
  if (ageMs < 86_400_000) {
    return `${Math.floor(ageMs / 3_600_000)}h ago`;
  }
  return `${Math.floor(ageMs / 86_400_000)}d ago`;
}

function formatToolsDelta(added?: number, removed?: number): string {
  const a =
    typeof added === 'number' && Number.isFinite(added) && added > 0 ? Math.round(added) : 0;
  const r =
    typeof removed === 'number' && Number.isFinite(removed) && removed > 0
      ? Math.round(removed)
      : 0;
  if (a > 0 && r > 0) {
    return ` (+${a}/-${r})`;
  }
  if (a > 0) {
    return ` (+${a})`;
  }
  if (r > 0) {
    return ` (-${r})`;
  }
  return '';
}

function formatSystemDelta(delta?: number): string {
  if (typeof delta !== 'number' || !Number.isFinite(delta) || delta === 0) {
    return '';
  }
  const rounded = Math.round(delta);
  return rounded > 0 ? ` (+${rounded}c)` : ` (${rounded}c)`;
}

function formatMissCause(cause: PromptCacheMissCause | undefined): string {
  if (!cause) {
    return '';
  }
  const rawCauses = Array.isArray(cause.causes)
    ? cause.causes.map((c) => c.trim()).filter(Boolean)
    : [];
  const parts: string[] = [];
  let toolsAnnotated = false;
  let systemAnnotated = false;

  for (const item of rawCauses) {
    const key = item.toLowerCase();
    if (key === 'tools_changed' || key === 'tools' || key === 'tools changed') {
      parts.push(`tools changed${formatToolsDelta(cause.toolsAdded, cause.toolsRemoved)}`);
      toolsAnnotated = true;
    } else if (
      key === 'system_changed' ||
      key === 'system_prompt_changed' ||
      key === 'system' ||
      key === 'system changed'
    ) {
      parts.push(`system changed${formatSystemDelta(cause.systemCharDelta)}`);
      systemAnnotated = true;
    } else if (key === 'ttl_expired' || key === 'ttl' || key === 'expired') {
      parts.push('TTL expired');
    } else if (key === 'model_changed' || key === 'model') {
      parts.push('model changed');
    } else if (key === 'thinking_changed' || key === 'thinking') {
      parts.push('thinking changed');
    } else {
      parts.push(item.replace(/_/g, ' '));
    }
  }

  if (!toolsAnnotated && formatToolsDelta(cause.toolsAdded, cause.toolsRemoved)) {
    parts.push(`tools changed${formatToolsDelta(cause.toolsAdded, cause.toolsRemoved)}`);
  }
  if (!systemAnnotated && formatSystemDelta(cause.systemCharDelta)) {
    parts.push(`system changed${formatSystemDelta(cause.systemCharDelta)}`);
  }

  return parts.join(', ');
}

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
    const formatted = formatTokens(count, widgetConfig, ctx);
    const raw = isEffectiveRawValue(widgetConfig, ctx);
    const text = raw ? formatted : `in ${formatted}`;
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
    const formatted = formatTokens(count, widgetConfig, ctx);
    const raw = isEffectiveRawValue(widgetConfig, ctx);
    const text = raw ? formatted : `out ${formatted}`;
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
    const formatted = formatTokens(total, widgetConfig, ctx);
    const raw = isEffectiveRawValue(widgetConfig, ctx);
    const defaultIcon = widgetConfig.showIcon !== false ? ctx.icons.cache : '';
    const glyph = resolveWidgetGlyph(widgetConfig, defaultIcon);
    const text = raw ? formatted : withIcon(glyph, formatted);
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

    const formatted = formatTokens(total, widgetConfig, ctx);
    const raw = isEffectiveRawValue(widgetConfig, ctx);
    const glyph = resolveWidgetGlyph(widgetConfig, ctx.icons.tokens);
    const text = raw ? formatted : withIcon(glyph, formatted);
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
    const numStr = hasCustomNumberFormat('speed', widgetConfig, ctx)
      ? formatMetricNumber(effectiveValue, 'speed', widgetConfig, ctx.config)
      : effectiveValue.toFixed(precision);
    const raw = isEffectiveRawValue(widgetConfig, ctx);
    let text: string;
    if (raw) {
      text = numStr;
    } else {
      const unit = widgetConfig.style === 'compact' ? 't/s' : 'tok/s';
      const core = `${numStr} ${unit}`;
      const defaultIcon = widgetConfig.showIcon !== false ? ctx.icons.speed : '';
      const glyph = resolveWidgetGlyph(widgetConfig, defaultIcon);
      text = withIcon(glyph, core);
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
    const rawPct = Math.min(100, Math.max(0, effectiveRatio * 100));
    const pct = Math.round(rawPct);
    const isZero = !hasRatio || pct <= 0;
    if (widgetConfig.hideWhenZero === true && isZero) {
      return null;
    }

    const pctStr = formatPercent(rawPct, widgetConfig, ctx);
    const defaultFg = isZero ? 'muted' : pct >= 75 ? 'success' : pct >= 40 ? 'warn' : 'danger';
    const pc = ctx.status.promptCache;
    const isExpired = pc?.expiresAt !== undefined && pc.expiresAt <= ctx.now;
    const isCold = isZero || pc?.warm === false || isExpired;
    const raw = isEffectiveRawValue(widgetConfig, ctx);

    let text: string;
    if (raw) {
      text = pctStr;
    } else {
      const showIcon = widgetConfig.showIcon !== false;
      const iconStyle = ctx.icons.style;
      const defaultIcon = !showIcon
        ? ''
        : iconStyle === 'text'
          ? 'cache'
          : iconStyle === 'none'
            ? ''
            : isCold
              ? ctx.icons.cacheCold
              : ctx.icons.cacheWarm;
      const glyph = resolveWidgetGlyph(widgetConfig, defaultIcon);

      const parts: string[] = [withIcon(glyph, pctStr)];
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
    const ttlLabel = pc?.ttlLabel?.trim() || undefined;
    const hasTimer = Boolean(
      pc && (pc.warm !== undefined || pc.expiresAt !== undefined || ttlLabel !== undefined),
    );
    const raw = isEffectiveRawValue(widgetConfig, ctx);

    if (!hasTimer) {
      if (
        widgetConfig.hideWhenZero === true ||
        !isHarnessCompatible(this.compat, ctx.status.harness.id)
      ) {
        return null;
      }
      const core = 'cold';
      const defaultColdIcon =
        ctx.icons.style === 'text' && ctx.icons.cacheCold.toLowerCase() === 'cold'
          ? ''
          : ctx.icons.cacheCold;
      const glyph = resolveWidgetGlyph(widgetConfig, defaultColdIcon);
      const text = raw ? core : withIcon(glyph, core);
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
      const liveCountdown = formatResetCountdown(pc!.expiresAt, ctx.now);
      const fallbackTtl =
        ttlLabel ?? (pc!.ttlSeconds ? `${Math.max(1, Math.round(pc!.ttlSeconds / 60))}m` : 'warm');
      const countdown =
        liveCountdown !== null
          ? widgetConfig.showTtl === true && ttlLabel && liveCountdown !== ttlLabel
            ? `${liveCountdown}/${ttlLabel}`
            : liveCountdown
          : fallbackTtl;
      const remainingMs = pc!.expiresAt !== undefined ? pc!.expiresAt - ctx.now : undefined;
      defaultFg = remainingMs !== undefined && remainingMs < 60_000 ? 'warn' : 'success';
      const defaultWarmIcon =
        ctx.icons.style === 'text' && ctx.icons.cacheWarm.toLowerCase() === countdown.toLowerCase()
          ? ''
          : ctx.icons.cacheWarm;
      const glyph = resolveWidgetGlyph(widgetConfig, defaultWarmIcon);
      text = raw ? countdown : withIcon(glyph, countdown);
    } else {
      const recacheSuffix =
        widgetConfig.showRecacheCost === true &&
        typeof pc!.recacheTokensIfCold === 'number' &&
        pc!.recacheTokensIfCold > 0
          ? ` ~${formatTokens(pc!.recacheTokensIfCold, widgetConfig, ctx)}`
          : '';
      const core = `cold${recacheSuffix}`;
      defaultFg = 'muted';
      defaultDim = true;
      const defaultColdIcon =
        ctx.icons.style === 'text' && ctx.icons.cacheCold.toLowerCase() === 'cold'
          ? ''
          : ctx.icons.cacheCold;
      const glyph = resolveWidgetGlyph(widgetConfig, defaultColdIcon);
      text = raw ? core : withIcon(glyph, core);
    }

    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg,
      defaultDim,
      meta: { codexColor: 'status-metadata', warm: isWarm, ttlLabel },
    });
  },
};

export const cacheIoWidget: WidgetDefinition = {
  type: 'cache-io',
  name: 'Cache Read / Write',
  description: 'Prompt cache read and write token volume with optional input share percentage',
  category: 'context',
  icon: '💾',
  defaultPriority: 44,
  compat: { claude: 'native', agy: 'native', grok: 'native', codex: 'native' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: {
    mode: 'both',
    scope: 'turn',
    showShare: true,
    hideWhenZero: true,
    showIcon: true,
  },
  render(widgetConfig, ctx) {
    const scope = widgetConfig.scope === 'session' ? 'session' : 'turn';
    const mode =
      widgetConfig.mode === 'read' || widgetConfig.mode === 'write' ? widgetConfig.mode : 'both';
    const t = ctx.status.tokens;

    const rawRead =
      scope === 'turn'
        ? (t?.turnCachedRead ?? t?.cachedRead)
        : (t?.cachedRead ?? t?.turnCachedRead);
    const rawWrite =
      scope === 'turn'
        ? (t?.turnCachedWrite ?? t?.cachedWrite)
        : (t?.cachedWrite ?? ctx.status.promptCache?.cacheWriteTokens ?? t?.turnCachedWrite);
    const rawBaseInput = scope === 'turn' ? (t?.turnInput ?? t?.input) : (t?.input ?? t?.turnInput);

    const readVal =
      typeof rawRead === 'number' && Number.isFinite(rawRead) ? Math.max(0, rawRead) : undefined;
    const writeVal =
      typeof rawWrite === 'number' && Number.isFinite(rawWrite) ? Math.max(0, rawWrite) : undefined;

    const hasData =
      mode === 'read'
        ? readVal !== undefined
        : mode === 'write'
          ? writeVal !== undefined
          : readVal !== undefined || writeVal !== undefined;

    const r = readVal ?? 0;
    const w = writeVal ?? 0;
    const relevantTotal = mode === 'read' ? r : mode === 'write' ? w : r + w;
    const isZero = !hasData || relevantTotal <= 0;
    const hideWhenZero = widgetConfig.hideWhenZero !== false;

    if (hideWhenZero && isZero) {
      return null;
    }
    if (!hasData && !isHarnessCompatible(this.compat, ctx.status.harness.id)) {
      return null;
    }

    const readStr = formatTokens(r, widgetConfig, ctx);
    const writeStr = formatTokens(w, widgetConfig, ctx);

    const baseInput =
      typeof rawBaseInput === 'number' && Number.isFinite(rawBaseInput)
        ? Math.max(0, rawBaseInput)
        : 0;
    const isInclusive =
      ctx.status.harness.id === 'codex' || (ctx.status.harness.id === 'grok' && baseInput >= r + w);
    const shareDenom = isInclusive ? Math.max(baseInput, r + w) : baseInput + r + w;
    const sharePct =
      !isZero && shareDenom > 0 ? Math.min(100, (relevantTotal / shareDenom) * 100) : undefined;

    const raw = isEffectiveRawValue(widgetConfig, ctx);
    let text: string;
    if (raw) {
      text = mode === 'read' ? readStr : mode === 'write' ? writeStr : `${readStr}/${writeStr}`;
    } else {
      const body =
        mode === 'read'
          ? `R:${readStr}`
          : mode === 'write'
            ? `W:${writeStr}`
            : `R:${readStr} W:${writeStr}`;
      const shareSuffix =
        widgetConfig.showShare !== false && sharePct !== undefined && sharePct > 0
          ? ` (${formatPercent(sharePct, widgetConfig, ctx)})`
          : '';
      const defaultIcon = widgetConfig.showIcon !== false ? ctx.icons.cache : '';
      const glyph = resolveWidgetGlyph(widgetConfig, defaultIcon);
      text = withIcon(glyph, `${body}${shareSuffix}`);
    }

    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg: isZero ? 'muted' : 'widgets.tokens',
      defaultDim: isZero ? true : undefined,
      meta: { codexColor: 'status-usage', read: r, write: w, scope, mode },
    });
  },
};

export const cacheMissesWidget: WidgetDefinition = {
  type: 'cache-misses',
  name: 'Cache Misses',
  description: 'Prompt cache miss counts, recache tokens, and cold rebuild cost (Claude Code)',
  category: 'context',
  icon: '🧊',
  defaultPriority: 40,
  compat: { claude: 'native', agy: 'hidden', grok: 'hidden', codex: 'hidden' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: { mode: 'ratio', hideWhenZero: false },
  render(widgetConfig, ctx) {
    const pc = ctx.status.promptCache;
    const mode =
      widgetConfig.mode === 'tokens' ||
      widgetConfig.mode === 'if-cold' ||
      widgetConfig.mode === 'summary'
        ? widgetConfig.mode
        : 'ratio';
    const hideWhenZero = widgetConfig.hideWhenZero === true;
    const raw = isEffectiveRawValue(widgetConfig, ctx);
    const compatible = isHarnessCompatible(this.compat, ctx.status.harness.id);

    const misses =
      typeof pc?.misses === 'number' && Number.isFinite(pc.misses)
        ? Math.max(0, Math.round(pc.misses))
        : undefined;
    const requests =
      typeof pc?.requests === 'number' && Number.isFinite(pc.requests)
        ? Math.max(0, Math.round(pc.requests))
        : undefined;
    const missTokens =
      typeof pc?.missRecacheTokens === 'number' && Number.isFinite(pc.missRecacheTokens)
        ? Math.max(0, pc.missRecacheTokens)
        : undefined;
    const coldTokens =
      typeof pc?.recacheTokensIfCold === 'number' && Number.isFinite(pc.recacheTokensIfCold)
        ? Math.max(0, pc.recacheTokensIfCold)
        : undefined;

    let core: string;
    let rawCore: string;
    let isZero: boolean;
    let defaultFg: string;

    if (mode === 'tokens') {
      if (missTokens === undefined && !compatible) {
        return null;
      }
      const val = missTokens ?? 0;
      isZero = missTokens === undefined || val <= 0;
      if (hideWhenZero && isZero) {
        return null;
      }
      const fmt = formatTokens(val, widgetConfig, ctx);
      rawCore = fmt;
      core = `miss ${fmt}`;
      defaultFg = isZero ? 'muted' : 'warn';
    } else if (mode === 'if-cold') {
      if (coldTokens === undefined) {
        return null;
      }
      isZero = coldTokens <= 0;
      if (hideWhenZero && isZero) {
        return null;
      }
      const fmt = formatTokens(coldTokens, widgetConfig, ctx);
      rawCore = fmt;
      core = `if cold ~${fmt}`;
      defaultFg = isZero ? 'muted' : 'warn';
    } else if (mode === 'summary') {
      const hasAny = misses !== undefined || missTokens !== undefined || coldTokens !== undefined;
      if (!hasAny && !compatible) {
        return null;
      }
      const m = misses ?? 0;
      isZero = m <= 0 && (missTokens ?? 0) <= 0;
      if (hideWhenZero && isZero) {
        return null;
      }
      const parts: string[] = [];
      if (requests !== undefined && requests > 0) {
        parts.push(`miss ${m}/${requests}`);
        rawCore = `${m}/${requests}`;
      } else {
        parts.push(`${m} ${m === 1 ? 'miss' : 'misses'}`);
        rawCore = String(m);
      }
      if (missTokens !== undefined && missTokens > 0) {
        parts.push(`(${formatTokens(missTokens, widgetConfig, ctx)})`);
      }
      if (coldTokens !== undefined && coldTokens > 0) {
        parts.push(`cold ~${formatTokens(coldTokens, widgetConfig, ctx)}`);
      }
      core = parts.join(' ');
      defaultFg = isZero ? 'muted' : m >= 5 ? 'danger' : 'warn';
    } else {
      // 'ratio'
      const hasRatioData = misses !== undefined || requests !== undefined;
      if (!hasRatioData && !compatible) {
        return null;
      }
      const m = misses ?? 0;
      isZero = !hasRatioData || m <= 0;
      if (hideWhenZero && isZero) {
        return null;
      }
      if (requests !== undefined && requests > 0) {
        rawCore = `${m}/${requests}`;
        core = `miss ${m}/${requests}`;
      } else {
        rawCore = String(m);
        core = `${m} ${m === 1 ? 'miss' : 'misses'}`;
      }
      defaultFg = isZero ? 'muted' : m >= 5 ? 'danger' : 'warn';
    }

    const defaultIcon = widgetConfig.showIcon === true ? ctx.icons.cacheCold : '';
    const glyph = resolveWidgetGlyph(widgetConfig, defaultIcon);
    const text = raw ? rawCore : withIcon(glyph, core);

    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg,
      defaultDim: isZero ? true : undefined,
      meta: {
        codexColor: 'status-usage',
        mode,
        misses,
        requests,
        missRecacheTokens: missTokens,
        recacheTokensIfCold: coldTokens,
      },
    });
  },
};

export const lastCacheMissWidget: WidgetDefinition = {
  type: 'last-cache-miss',
  name: 'Last Cache Miss',
  description: 'Relative age and cause of the most recent prompt cache miss (Claude Code)',
  category: 'context',
  icon: '🧊',
  defaultPriority: 36,
  compat: { claude: 'native', agy: 'hidden', grok: 'hidden', codex: 'hidden' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: { showIcon: false },
  render(widgetConfig, ctx) {
    const pc = ctx.status.promptCache;
    if (!pc) {
      return null;
    }

    const missMs = resolveTimestampMs(pc.lastMissAt);
    const ageText = missMs !== null ? formatRelativeAge(missMs, ctx.now) : '';
    const causeText = formatMissCause(pc.lastMissCause);

    if (!ageText && !causeText) {
      return null;
    }

    const core = ageText && causeText ? `${ageText}, ${causeText}` : ageText || causeText;
    const raw = isEffectiveRawValue(widgetConfig, ctx);
    const defaultIcon = widgetConfig.showIcon === true ? ctx.icons.cacheCold : '';
    const glyph = resolveWidgetGlyph(widgetConfig, defaultIcon);
    const text = raw ? core : withIcon(glyph, core);

    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg: 'warn',
      meta: { codexColor: 'status-metadata', lastMissAt: pc.lastMissAt },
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
  cacheIoWidget,
  cacheMissesWidget,
  lastCacheMissWidget,
];
