import {
  computeAdditiveCacheHitRatio,
  computeInclusiveCacheHitRatio,
  getTokenCacheSemantics,
} from '../adapters/shared.js';
import type { NumberFormatKind, WidgetConfig } from '../config/schema.js';
import { selectSpeed } from '../core/throughput.js';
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

function toNonNeg(value: number | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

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
  return value > 0 && value < 0.5 ? '<1%' : `${Math.round(value)}%`;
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

/** Compute each displayed input and total from counters of the same scope.
 * Adapter inputs can be uncached while the host total is cache-inclusive. */
function tokenCounts(ctx: WidgetContext, turn: boolean) {
  const t = ctx.status.tokens;
  if (!t) return {};
  const semantics = getTokenCacheSemantics(t);
  const input = toNonNeg(turn ? t.turnInput : t.input);
  const output = toNonNeg(turn ? t.turnOutput : t.output);
  const read = toNonNeg(turn ? t.turnCachedRead : t.cachedRead);
  const write = toNonNeg(turn ? t.turnCachedWrite : t.cachedWrite);
  const total = turn ? undefined : toNonNeg(t.total);
  const fromTotal =
    total !== undefined && output !== undefined && total >= output + (input ?? 0)
      ? total - output
      : undefined;
  const cache =
    !turn && semantics?.cacheScope === 'turn' && semantics.totalsScope === 'session'
      ? 0
      : (read ?? 0) + (write ?? 0);
  const inclusive =
    (turn ? semantics?.turnInputIncludesCache : semantics?.inputIncludesCache) ??
    (ctx.status.harness.id === 'codex' ||
      (ctx.status.harness.id === 'grok' && (input ?? 0) >= cache));
  const fullInput = inclusive ? Math.max(input ?? 0, cache) : (input ?? 0) + cache;
  const hasInput = input !== undefined || read !== undefined || write !== undefined;
  const displayedInput =
    !turn && semantics
      ? (fromTotal ??
        (semantics.cacheScope === 'session' ? semantics.sessionCacheTotalInput : undefined) ??
        (hasInput ? fullInput : undefined))
      : turn && hasInput
        ? fullInput
        : input;
  return {
    input: displayedInput,
    output,
    total: total ?? (hasInput || output !== undefined ? fullInput + (output ?? 0) : undefined),
  };
}

export const tokensInputWidget: WidgetDefinition = {
  type: 'tokens-input',
  name: 'Input Tokens',
  description: 'Cumulative or current input token count',
  category: 'context',
  icon: '📥',
  defaultPriority: 45,
  compat: { claude: 'native', agy: 'native', grok: 'native', codex: 'native', pi: 'native' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  render(widgetConfig, ctx) {
    const rawCount = tokenCounts(ctx, widgetConfig.scope === 'turn').input;
    const hasCount = rawCount !== undefined && Number.isFinite(rawCount);
    if (!hasCount && !isHarnessCompatible(this.compat, ctx.status.harness.id)) {
      return null;
    }
    const count = hasCount ? Math.max(0, rawCount) : 0;
    const isZero = !hasCount || count <= 0;
    if (widgetConfig.hideWhenZero === true && isZero) {
      return null;
    }
    const formatted =
      !hasCount && widgetConfig.scope === 'turn' ? '—' : formatTokens(count, widgetConfig, ctx);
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
  compat: { claude: 'native', agy: 'native', grok: 'native', codex: 'native', pi: 'native' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  render(widgetConfig, ctx) {
    const rawCount = tokenCounts(ctx, widgetConfig.scope === 'turn').output;
    const hasCount = rawCount !== undefined && Number.isFinite(rawCount);
    if (!hasCount && !isHarnessCompatible(this.compat, ctx.status.harness.id)) {
      return null;
    }
    const count = hasCount ? Math.max(0, rawCount) : 0;
    const isZero = !hasCount || count <= 0;
    if (widgetConfig.hideWhenZero === true && isZero) {
      return null;
    }
    const formatted =
      !hasCount && widgetConfig.scope === 'turn' ? '—' : formatTokens(count, widgetConfig, ctx);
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
  compat: { claude: 'native', agy: 'native', grok: 'native', codex: 'native', pi: 'native' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: { showIcon: true },
  render(widgetConfig, ctx) {
    const t = ctx.status.tokens;
    const turn = widgetConfig.scope === 'turn';
    const read = toNonNeg(turn ? t?.turnCachedRead : t?.cachedRead);
    const directWrite = toNonNeg(turn ? t?.turnCachedWrite : t?.cachedWrite);
    const nativeCacheWrite = turn ? undefined : toNonNeg(ctx.status.promptCache?.cacheWriteTokens);
    const semantics = getTokenCacheSemantics(t);
    // Avoid mixing turn-scoped `cachedRead` with session-cumulative `promptCache.cacheWriteTokens`.
    const isTurnOnlyCachedRead =
      read !== undefined &&
      directWrite === undefined &&
      (semantics?.cacheScope === 'turn' ||
        (semantics?.cacheScope === undefined &&
          (ctx.status.harness.id === 'claude' || ctx.status.harness.id === 'agy') &&
          t?.turnCachedRead !== undefined &&
          read === toNonNeg(t.turnCachedRead)));
    const write = directWrite ?? (isTurnOnlyCachedRead ? undefined : nativeCacheWrite);
    const hasCached =
      widgetConfig.mode === 'read'
        ? read !== undefined
        : widgetConfig.mode === 'write'
          ? write !== undefined
          : read !== undefined || write !== undefined;
    if (!hasCached && !isHarnessCompatible(this.compat, ctx.status.harness.id)) {
      return null;
    }
    const total =
      (widgetConfig.mode === 'write' ? 0 : (read ?? 0)) +
      (widgetConfig.mode === 'read' ? 0 : (write ?? 0));
    const isZero = !hasCached || total <= 0;
    if (widgetConfig.hideWhenZero === true && isZero) {
      return null;
    }
    const formatted =
      !hasCached && widgetConfig.scope === 'turn' ? '—' : formatTokens(total, widgetConfig, ctx);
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
  compat: { claude: 'native', agy: 'native', grok: 'native', codex: 'native', pi: 'native' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  render(widgetConfig, ctx) {
    const rawTotal = tokenCounts(ctx, widgetConfig.scope === 'turn').total;
    const hasTotal = rawTotal !== undefined && Number.isFinite(rawTotal);
    if (!hasTotal && !isHarnessCompatible(this.compat, ctx.status.harness.id)) {
      return null;
    }
    const total = rawTotal !== undefined && Number.isFinite(rawTotal) ? Math.max(0, rawTotal) : 0;
    const isZero = !hasTotal || total <= 0;
    if (widgetConfig.hideWhenZero === true && isZero) {
      return null;
    }

    const formatted =
      !hasTotal && widgetConfig.scope === 'turn' ? '—' : formatTokens(total, widgetConfig, ctx);
    const raw = isEffectiveRawValue(widgetConfig, ctx);
    const defaultIcon =
      widgetConfig.showIcon === true && ctx.icons.style !== 'text' ? ctx.icons.tokens : '';
    const glyph = resolveWidgetGlyph(widgetConfig, defaultIcon);
    const text = raw ? formatted : withIcon(glyph, `tot ${formatted}`);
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
  compat: { claude: 'enriched', agy: 'enriched', grok: 'native', codex: 'enriched', pi: 'native' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: { mode: 'output', style: 'default', precision: 1, showIcon: true },
  render(widgetConfig, ctx) {
    const measurement = widgetConfig.measurement ?? 'decode';
    const selected = selectSpeed(ctx.status.speed, measurement, widgetConfig.windowSeconds);
    const speed = selected?.speed;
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
    const marker = hasSpeed && widgetConfig.showEstimate && selected?.estimated ? '~' : '';
    const numStr =
      !hasSpeed && (widgetConfig.measurement || widgetConfig.showEstimate)
        ? '—'
        : hasCustomNumberFormat('speed', widgetConfig, ctx)
          ? formatMetricNumber(effectiveValue, 'speed', widgetConfig, ctx.config)
          : effectiveValue.toFixed(precision);
    const raw = isEffectiveRawValue(widgetConfig, ctx);
    let text: string;
    if (raw) {
      text = marker + numStr;
    } else {
      const unit = widgetConfig.style === 'compact' ? 't/s' : 'tok/s';
      const core = `${marker}${numStr} ${unit}`;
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
  compat: { claude: 'native', agy: 'native', grok: 'native', codex: 'native', pi: 'native' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: { scope: 'session', showTtl: true, showMisses: false, showIcon: true },
  render(widgetConfig, ctx) {
    const scope = widgetConfig.scope === 'turn' ? 'turn' : 'session';
    const t = ctx.status.tokens;
    const semantics = getTokenCacheSemantics(t);
    let hitRatio: number | undefined;
    if (scope === 'turn') {
      const input = toNonNeg(t?.turnInput);
      const read = toNonNeg(t?.turnCachedRead);
      const write = toNonNeg(t?.turnCachedWrite);
      if (read !== undefined || write !== undefined) {
        const inclusive =
          semantics?.turnInputIncludesCache ??
          (ctx.status.harness.id === 'codex' ||
            (ctx.status.harness.id === 'grok' && (input ?? 0) >= (read ?? 0) + (write ?? 0)));
        hitRatio = inclusive
          ? computeInclusiveCacheHitRatio(input, read, write)
          : computeAdditiveCacheHitRatio(input, read, write);
      }
    } else {
      // Use the exact same matched token totals as cache-io(read). Keep native
      // telemetry intact for clients that need the host's own ratio.
      if (
        semantics?.cacheScope === 'session' &&
        semantics.sessionCacheTotalInput !== undefined &&
        t?.cachedRead !== undefined
      ) {
        hitRatio = computeInclusiveCacheHitRatio(
          semantics.sessionCacheTotalInput,
          t.cachedRead,
          t.cachedWrite,
        );
      }
      hitRatio ??= ctx.status.promptCache?.hitRatio;
    }

    const hasRatio = hitRatio !== undefined && Number.isFinite(hitRatio);
    if (!hasRatio && !isHarnessCompatible(this.compat, ctx.status.harness.id)) {
      return null;
    }

    const effectiveRatio = hitRatio !== undefined && Number.isFinite(hitRatio) ? hitRatio : 0;
    const rawPct = Math.min(100, Math.max(0, effectiveRatio * 100));
    const pct = Math.round(rawPct);
    const isZero = !hasRatio || rawPct <= 0;
    if (widgetConfig.hideWhenZero === true && isZero) {
      return null;
    }

    const incomplete =
      !hasRatio &&
      (scope === 'turn'
        ? ctx.status.promptCache?.hitRatio !== undefined ||
          (t?.cachedRead ?? 0) > 0 ||
          t?.turnCachedRead !== undefined ||
          t?.turnCachedWrite !== undefined
        : (t?.cachedRead ?? 0) > 0);
    const pctStr = incomplete ? '—' : formatPercent(rawPct, widgetConfig, ctx);
    const defaultFg = isZero ? 'muted' : pct >= 75 ? 'success' : pct >= 40 ? 'warn' : 'danger';
    const pc = ctx.status.promptCache;
    const isHot = pc?.warm === true && pc.ttlLabel?.trim().toUpperCase() === 'HOT';
    const expiresAtMs = resolveTimestampMs(pc?.expiresAt);
    const isExpired = !isHot && expiresAtMs !== null && expiresAtMs <= ctx.now;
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
        (isHot || expiresAtMs !== null || pc.warm === false)
      ) {
        if (isHot) {
          parts.push('(HOT)');
        } else if (pc.warm === false) {
          if (showColdTag) {
            parts.push('(cold)');
          }
        } else if (expiresAtMs !== null) {
          const countdown = formatResetCountdown(expiresAtMs, ctx.now);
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
      meta: { codexColor: 'status-usage', ...(incomplete ? {} : { hitPercent: pct }) },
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
  compat: { claude: 'native', agy: 'hidden', grok: 'hidden', codex: 'hidden', pi: 'native' },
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

    const isHot = pc!.warm === true && ttlLabel?.toUpperCase() === 'HOT';
    const expiresAtMs = resolveTimestampMs(pc!.expiresAt);
    const isExpired = !isHot && expiresAtMs !== null && expiresAtMs <= ctx.now;
    const isWarm = isHot || (pc!.warm === true ? !isExpired : pc!.warm === undefined && !isExpired);
    if (!isWarm && widgetConfig.hideWhenZero === true) {
      return null;
    }

    let text: string;
    let defaultFg: string;
    let defaultDim: boolean | undefined;

    if (isWarm) {
      const liveCountdown =
        !isHot && expiresAtMs !== null ? formatResetCountdown(expiresAtMs, ctx.now) : null;
      const fallbackTtl =
        ttlLabel ?? (pc!.ttlSeconds ? `${Math.max(1, Math.round(pc!.ttlSeconds / 60))}m` : 'warm');
      const countdown = isHot
        ? 'HOT'
        : liveCountdown !== null
          ? widgetConfig.showTtl === true && ttlLabel && liveCountdown !== ttlLabel
            ? `${liveCountdown}/${ttlLabel}`
            : liveCountdown
          : fallbackTtl;
      const remainingMs = !isHot && expiresAtMs !== null ? expiresAtMs - ctx.now : undefined;
      defaultFg = remainingMs !== undefined && remainingMs < 60_000 ? 'warn' : 'success';
      const defaultWarmIcon =
        ctx.icons.style === 'text' &&
        (isHot || ctx.icons.cacheWarm.toLowerCase() === countdown.toLowerCase())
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
  compat: { claude: 'native', agy: 'native', grok: 'native', codex: 'native', pi: 'native' },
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
    const harnessId = ctx.status.harness.id;
    const semantics = getTokenCacheSemantics(t);

    const turnRead = toNonNeg(t?.turnCachedRead);
    const turnWrite = toNonNeg(t?.turnCachedWrite);
    const turnInput = toNonNeg(t?.turnInput);
    const sessionRead = toNonNeg(t?.cachedRead);
    const sessionWrite = toNonNeg(t?.cachedWrite);
    const sessionInput = toNonNeg(t?.input);
    const nativeCacheWrite = toNonNeg(ctx.status.promptCache?.cacheWriteTokens);

    const hasTurnCache = turnRead !== undefined || turnWrite !== undefined;
    const hasSessionCache = sessionRead !== undefined || sessionWrite !== undefined;
    // Use explicit adapter/enricher cache-scope metadata when available; fall back to
    // equality check for synthetic contexts so turn-only cache counts are never divided
    // by cumulative session `t.input`.
    const isTurnOnlySessionCache =
      scope === 'session' &&
      hasSessionCache &&
      (semantics?.cacheScope !== undefined
        ? semantics.cacheScope === 'turn'
        : (harnessId === 'claude' || harnessId === 'agy') &&
          turnInput !== undefined &&
          sessionRead === turnRead &&
          sessionWrite === turnWrite);

    const useNativeSessionWriteOnly =
      scope === 'session' &&
      mode === 'write' &&
      nativeCacheWrite !== undefined &&
      (sessionWrite === undefined || (isTurnOnlySessionCache && nativeCacheWrite !== turnWrite));

    const fellBackToTurnInSession =
      scope === 'session' && !hasSessionCache && hasTurnCache && !useNativeSessionWriteOnly;
    const effectiveIsTurnOnlySession = isTurnOnlySessionCache || fellBackToTurnInSession;

    const usedNativeWriteFallback =
      scope === 'session' &&
      nativeCacheWrite !== undefined &&
      (useNativeSessionWriteOnly ||
        (hasSessionCache ? !isTurnOnlySessionCache && sessionWrite === undefined : !hasTurnCache));

    // Never mix turn-level and session-level read/write counters when one side is omitted:
    // if the requested scope has at least one cache counter, keep both read & write in that scope.
    const readVal =
      scope === 'turn'
        ? hasTurnCache
          ? turnRead
          : sessionRead
        : hasSessionCache
          ? sessionRead
          : turnRead;
    const writeVal =
      scope === 'turn'
        ? hasTurnCache
          ? turnWrite
          : sessionWrite
        : useNativeSessionWriteOnly
          ? nativeCacheWrite
          : hasSessionCache
            ? isTurnOnlySessionCache
              ? sessionWrite
              : (sessionWrite ?? nativeCacheWrite)
            : hasTurnCache
              ? turnWrite
              : nativeCacheWrite;

    const effectiveScope: 'turn' | 'session' =
      scope === 'turn'
        ? hasTurnCache
          ? 'turn'
          : 'session'
        : effectiveIsTurnOnlySession
          ? 'turn'
          : 'session';

    const rawBaseInput =
      effectiveScope === 'turn'
        ? hasTurnCache
          ? turnInput
          : (turnInput ?? sessionInput)
        : (sessionInput ?? turnInput);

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
    if (!hasData && !isHarnessCompatible(this.compat, harnessId)) {
      return null;
    }

    const readStr = formatTokens(r, widgetConfig, ctx);
    const writeStr = formatTokens(w, widgetConfig, ctx);

    // Avoid fabricating a mismatched share % when displaying session-level `promptCache.cacheWriteTokens`
    // without a matching session-level `cachedRead` total (covers both `mode: 'write'` and `mode: 'both'`).
    const canComputeShare =
      !usedNativeWriteFallback || (!isTurnOnlySessionCache && sessionRead !== undefined);

    let shareDenom = 0;
    if (canComputeShare) {
      if (
        effectiveScope === 'session' &&
        semantics?.sessionCacheTotalInput !== undefined &&
        semantics.sessionCacheTotalInput > 0
      ) {
        shareDenom = Math.max(semantics.sessionCacheTotalInput, r + w);
      } else if (rawBaseInput !== undefined) {
        const baseInput = rawBaseInput;
        const isInclusive =
          effectiveScope === 'turn'
            ? (semantics?.turnInputIncludesCache ??
              (harnessId === 'codex' || (harnessId === 'grok' && baseInput >= r + w)))
            : (semantics?.inputIncludesCache ??
              (harnessId === 'codex' || (harnessId === 'grok' && baseInput >= r + w)));
        shareDenom = isInclusive ? Math.max(baseInput, r + w) : baseInput + r + w;
      }
    }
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
  compat: { claude: 'native', agy: 'hidden', grok: 'hidden', codex: 'hidden', pi: 'native' },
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
      if (coldTokens === undefined && !compatible) {
        return null;
      }
      const val = coldTokens ?? 0;
      isZero = coldTokens === undefined || val <= 0;
      if (hideWhenZero && isZero) {
        return null;
      }
      const fmt = formatTokens(val, widgetConfig, ctx);
      rawCore = fmt;
      core = `if cold ~${fmt}`;
      defaultFg = isZero ? 'muted' : 'warn';
    } else if (mode === 'summary') {
      const hasAny =
        misses !== undefined ||
        requests !== undefined ||
        missTokens !== undefined ||
        coldTokens !== undefined;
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
  compat: { claude: 'native', agy: 'hidden', grok: 'hidden', codex: 'hidden', pi: 'native' },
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
