import path from 'node:path';
import type { NormalizedStatusContext } from '../core/types.js';

export type ModelFamily = 'claude' | 'gpt' | 'gemini';

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function asNonNegNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

export function asPosNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

export interface TokenCacheSemantics {
  /** Whether `tokens.cachedRead`/`tokens.cachedWrite` hold turn-only or full-session totals. */
  cacheScope?: 'turn' | 'session';
  /** True when `tokens.input` already includes cached read/write tokens (Codex, inclusive Grok, Gemini usageMetadata, OpenAI prompt_tokens). */
  inputIncludesCache?: boolean;
  /** True when `tokens.turnInput` already includes `turnCachedRead`/`turnCachedWrite`. */
  turnInputIncludesCache?: boolean;
  /** Exact canonical total-input denominator for session cache metrics when it differs from `tokens.input`. */
  sessionCacheTotalInput?: number;
  /**
   * Whether `tokens.input`/`output`/`total` are full-session totals or only describe the current
   * context (last API call, e.g. Claude Code 2.1.x `context_window.total_*_tokens`). `'context'`
   * lets `enrichTranscript` replace them with full-session transcript sums when token widgets need it.
   */
  totalsScope?: 'context' | 'session';
}

const tokenCacheSemanticsMap = new WeakMap<
  NonNullable<NormalizedStatusContext['tokens']>,
  TokenCacheSemantics
>();

/**
 * Attach non-enumerable `TokenCacheSemantics` metadata to a `NormalizedStatusContext['tokens']`
 * object via a `WeakMap` so downstream widgets know cache scope and input denominator semantics
 * without polluting serialized JSON output.
 */
export function setTokenCacheSemantics(
  tokens: NonNullable<NormalizedStatusContext['tokens']> | undefined,
  semantics: TokenCacheSemantics,
): void {
  if (tokens) {
    tokenCacheSemanticsMap.set(tokens, semantics);
  }
}

/**
 * Retrieve the `TokenCacheSemantics` metadata attached to a `NormalizedStatusContext['tokens']`
 * object, or `undefined` when no scope/denominator metadata was recorded.
 */
export function getTokenCacheSemantics(
  tokens: NonNullable<NormalizedStatusContext['tokens']> | undefined,
): TokenCacheSemantics | undefined {
  return tokens ? tokenCacheSemanticsMap.get(tokens) : undefined;
}

export interface AnthropicCacheCreationDetails {
  total?: number;
  /** Observed TTL hint in seconds from nested ephemeral tiers (`3600` for 1h, `300` for 5m). */
  ttlHintSeconds?: number;
}

/**
 * Extract Anthropic-style cache write/creation tokens and optional ephemeral TTL hint from a usage
 * object, supporting both `cache_creation_input_tokens` and nested
 * `cache_creation.{ephemeral_5m_input_tokens, ephemeral_1h_input_tokens}`.
 */
export function extractAnthropicCacheCreationDetails(
  raw: Record<string, unknown> | undefined,
): AnthropicCacheCreationDetails {
  if (!raw) {
    return {};
  }
  const direct = asNonNegNumber(raw.cache_creation_input_tokens);
  let nested: number | undefined;
  let ttlHintSeconds: number | undefined;
  if (isRecord(raw.cache_creation)) {
    const e5m = asNonNegNumber(raw.cache_creation.ephemeral_5m_input_tokens);
    const e1h = asNonNegNumber(raw.cache_creation.ephemeral_1h_input_tokens);
    if (e5m !== undefined || e1h !== undefined) {
      nested = (e5m ?? 0) + (e1h ?? 0);
    }
    if ((e1h ?? 0) > 0) {
      ttlHintSeconds = 3_600;
    } else if ((e5m ?? 0) > 0) {
      ttlHintSeconds = 300;
    }
  }
  const total =
    direct !== undefined && nested !== undefined ? Math.max(direct, nested) : (direct ?? nested);
  return {
    ...(total !== undefined ? { total } : {}),
    ...(ttlHintSeconds !== undefined ? { ttlHintSeconds } : {}),
  };
}

/**
 * Extract Anthropic-style cache write/creation tokens from a usage object, supporting both
 * `cache_creation_input_tokens` and nested `cache_creation.{ephemeral_5m_input_tokens, ephemeral_1h_input_tokens}`.
 */
export function extractAnthropicCacheCreationTokens(
  raw: Record<string, unknown> | undefined,
): number | undefined {
  return extractAnthropicCacheCreationDetails(raw).total;
}

/** Some hosts reuse additive field names for inclusive input. Require
 * matching totals from the very same usage record before inferring this. */
export function totalIncludesCache(
  total: number | undefined,
  input: number | undefined,
  output: number | undefined,
  read: number | undefined,
  write: number | undefined,
): boolean {
  const cached = (read ?? 0) + (write ?? 0);
  return (
    input !== undefined &&
    output !== undefined &&
    cached > 0 &&
    input >= cached &&
    total === input + output
  );
}

/**
 * Compute additive prompt-cache hit ratio: `cachedRead / (input + cachedRead + cachedWrite)`.
 * Returns `undefined` when neither `cachedRead` nor `cachedWrite` was reported or denominator is 0.
 */
export function computeAdditiveCacheHitRatio(
  input: number | undefined,
  cachedRead: number | undefined,
  cachedWrite: number | undefined,
): number | undefined {
  if (cachedRead === undefined && cachedWrite === undefined) {
    return undefined;
  }
  // An omitted count does not establish zero uncached input.
  if (input === undefined && (cachedRead ?? 0) > 0) return undefined;
  const r = Math.max(0, cachedRead ?? 0);
  const w = Math.max(0, cachedWrite ?? 0);
  const inp = Math.max(0, input ?? 0);
  const denom = inp + r + w;
  if (denom <= 0) {
    return undefined;
  }
  return clamp(r / denom, 0, 1);
}

/**
 * Compute inclusive prompt-cache hit ratio: `cachedRead / max(totalInput, cachedRead + cachedWrite)`.
 * Returns `undefined` when neither `cachedRead` nor `cachedWrite` was reported or denominator is 0.
 */
export function computeInclusiveCacheHitRatio(
  totalInput: number | undefined,
  cachedRead: number | undefined,
  cachedWrite: number | undefined,
): number | undefined {
  if (cachedRead === undefined && cachedWrite === undefined) {
    return undefined;
  }
  // An omitted count does not establish zero uncached input.
  if (totalInput === undefined && (cachedRead ?? 0) > 0) return undefined;
  const r = Math.max(0, cachedRead ?? 0);
  const w = Math.max(0, cachedWrite ?? 0);
  const tot = Math.max(0, totalInput ?? 0);
  const denom = Math.max(tot, r + w);
  if (denom <= 0) {
    return undefined;
  }
  return clamp(r / denom, 0, 1);
}

/**
 * Resolve the canonical total-input denominator for Grok prompt-cache metrics.
 *
 * Official Grok CLI contract (`25-status-line.md`):
 * - `context_window.session_input_tokens` is the inclusive session input total.
 * - `context_window.session_usage.{input_tokens, cache_read_input_tokens, cache_creation_input_tokens}`
 *   are additive (disjoint) buckets that sum back to `session_input_tokens`.
 *
 * Backwards-compatibility guards:
 * - Explicit OpenAI/xAI inclusive keys (`prompt_tokens`, `cached_prompt_text_tokens`,
 *   `cached_input_tokens`, `*_tokens_details.cached_tokens`) always resolve as inclusive.
 * - Legacy fixtures where `session_input_tokens === session_usage.input_tokens` while
 *   `session_usage.input_tokens >= cacheSum` continue to resolve as inclusive.
 * - When `session_usage.input_tokens` is absent and `session_input_tokens >= cacheSum`,
 *   `session_input_tokens` is already the inclusive total.
 */
export function resolveGrokCacheDenominator(params: {
  sessionInputTokens?: number;
  sessionUsageInput?: number;
  cwInputTokens?: number;
  cachedRead: number;
  cachedWrite: number;
  explicitInclusive?: boolean;
}): number {
  const r = Math.max(0, params.cachedRead);
  const w = Math.max(0, params.cachedWrite);
  const cacheSum = r + w;
  const sessionIn =
    params.sessionInputTokens !== undefined ? Math.max(0, params.sessionInputTokens) : undefined;
  const usageIn =
    params.sessionUsageInput !== undefined ? Math.max(0, params.sessionUsageInput) : undefined;
  const cwIn = params.cwInputTokens !== undefined ? Math.max(0, params.cwInputTokens) : undefined;

  if (params.explicitInclusive) {
    return Math.max(sessionIn ?? 0, usageIn ?? 0, cwIn ?? 0, cacheSum);
  }

  if (usageIn !== undefined) {
    const additiveDenom = usageIn + cacheSum;
    const isLegacyInclusive =
      sessionIn !== undefined &&
      sessionIn > 0 &&
      sessionIn === usageIn &&
      usageIn >= cacheSum &&
      cacheSum > 0;
    if (isLegacyInclusive) {
      return Math.max(sessionIn, usageIn, cwIn ?? 0, cacheSum);
    }
    return Math.max(additiveDenom, sessionIn ?? 0, cwIn ?? 0);
  }

  if (sessionIn !== undefined && sessionIn >= cacheSum) {
    return Math.max(sessionIn, cwIn ?? 0, cacheSum);
  }

  const baseInput = sessionIn ?? cwIn ?? 0;
  return Math.max(baseInput + cacheSum, sessionIn ?? 0, cwIn ?? 0);
}

function formatNumericTtlLabel(seconds: number): string {
  if (seconds > 0 && seconds % 3_600 === 0) {
    return `${seconds / 3_600}h`;
  }
  if (seconds > 0 && seconds % 60 === 0) {
    return `${seconds / 60}m`;
  }
  return `${seconds}s`;
}

/**
 * Parse a prompt-cache TTL value (positive number of seconds or duration/label string such as
 * `"5m"`, `"1h"`, `"HOT"`). Rejects non-positive numeric durations (`<= 0` or `"0s"`).
 */
export function parsePromptCacheTtl(raw: unknown): { ttlSeconds?: number; ttlLabel?: string } {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) {
      return {};
    }
    if (trimmed.startsWith('-')) {
      const unsigned = trimmed.slice(1).trim();
      if (parseDurationSeconds(unsigned) !== undefined || /^\.\d+$/.test(unsigned)) {
        return {};
      }
    }
    const ttlSeconds = parseDurationSeconds(trimmed);
    if (ttlSeconds !== undefined && ttlSeconds <= 0) {
      return {};
    }
    return {
      ...(ttlSeconds !== undefined ? { ttlSeconds } : {}),
      ttlLabel: trimmed,
    };
  }
  if (typeof raw === 'number') {
    const ttlSeconds = parseDurationSeconds(raw);
    if (ttlSeconds === undefined || ttlSeconds <= 0) {
      return {};
    }
    return {
      ttlSeconds,
      ttlLabel: formatNumericTtlLabel(ttlSeconds),
    };
  }
  return {};
}

/**
 * Normalize a positive Unix epoch timestamp (seconds or ms, number or numeric string) or
 * ISO-8601 date string into integer epoch milliseconds.
 */
export function parseTimestampToEpochMs(raw: unknown): number | undefined {
  const fromNum = unixSecToEpochMs(raw);
  if (fromNum !== undefined) {
    return fromNum;
  }
  const str = asString(raw)?.trim();
  if (!str) {
    return undefined;
  }
  if (/^\d+(?:\.\d+)?$/.test(str)) {
    return unixSecToEpochMs(Number(str));
  }
  const parsedMs = Date.parse(str);
  return Number.isFinite(parsedMs) && parsedMs > 0 ? Math.round(parsedMs) : undefined;
}

export function asBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

export function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * Normalize a positive Unix epoch timestamp in either seconds (< 1e12) or milliseconds
 * into integer epoch milliseconds.
 */
export function unixSecToEpochMs(ts: unknown): number | undefined {
  const num = asNumber(ts);
  if (num === undefined || num <= 0) {
    return undefined;
  }
  return num < 1_000_000_000_000 ? Math.round(num * 1000) : Math.round(num);
}

/**
 * Resolve terminal color capability level (0..3) honoring explicit override, `NO_COLOR`,
 * `FORCE_COLOR`, and `TERM=dumb`. Defaults to `3` (truecolor) for piped statuslines
 * where host harnesses may strip `COLORTERM`.
 */
export function resolveColorLevel(
  override?: 0 | 1 | 2 | 3,
  env: NodeJS.ProcessEnv = process.env,
): 0 | 1 | 2 | 3 {
  if (override !== undefined) {
    return override;
  }
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== '') {
    return 0;
  }
  const forceColor = env.FORCE_COLOR?.trim();
  if (forceColor === '0') return 0;
  if (forceColor === '1') return 1;
  if (forceColor === '2') return 2;
  if (forceColor === '3') return 3;
  if (env.TERM?.toLowerCase() === 'dumb') {
    return 0;
  }
  return 3;
}

/**
 * Extract a concise worktree display name from a full filesystem path (POSIX or Windows).
 */
export function extractWorktreeBasename(rawPath: string | undefined): string | undefined {
  if (!rawPath) {
    return undefined;
  }
  const trimmed = rawPath.replace(/[/\\]+$/, '');
  if (!trimmed) {
    return rawPath;
  }
  const normalized = trimmed.replace(/\\/g, '/');
  const base = path.posix.basename(normalized);
  return base || trimmed;
}

/**
 * Classify a model identifier, display name, or quota key into a canonical model family.
 */
export function detectModelFamily(text: string | undefined): ModelFamily | undefined {
  if (!text) {
    return undefined;
  }
  const lower = text.toLowerCase();
  if (/(?:claude|anthropic|opus|sonnet|haiku)/.test(lower)) {
    return 'claude';
  }
  if (/(?:gpt|openai|chatgpt|codex|\bo[134](?:[-_\s.]|$))/.test(lower)) {
    return 'gpt';
  }
  if (
    /(?:gemini|(?:^|[^a-z0-9])(?:orchestrator|neon|carbon|hydrogen|helium|argon)(?:$|[^a-z0-9]))/.test(
      lower,
    )
  ) {
    return 'gemini';
  }
  return undefined;
}

export interface ContextWindowOverride {
  /** Explicit hard override from `XSTATUSLINE_CONTEXT_WINDOW_SIZE` / `CCSTATUSLINE_CONTEXT_WINDOW_SIZE`. */
  override?: number;
  /** Secondary fallback size from `XSTATUSLINE_CONTEXT_SIZE_FALLBACK` / `CCSTATUSLINE_CONTEXT_SIZE_FALLBACK`. */
  fallback?: number;
}

const CONTEXT_SIZE_RE = /^(\d+(?:[,_]\d+)*(?:\.\d+)?|\.\d+)\s*([kKmM])?$/;
const MODEL_CONTEXT_BRACKET_RE =
  /\[\s*(\d+(?:\.\d+)?)\s*([kKmM])(?:\s*(?:(?:context|ctx)(?:\s+window)?|tokens?|window))?\s*\]/i;
const MODEL_CONTEXT_PAREN_RE =
  /\(\s*(\d+(?:\.\d+)?)\s*([kKmM])(?:\s*(?:(?:context|ctx)(?:\s+window)?|tokens?|window))?\s*\)/i;
const MODEL_CONTEXT_EXPLICIT_RE =
  /(?:^|[\s_([/-])(\d+(?:\.\d+)?)\s*([kKmM])[\s_-]*(?:(?:context|ctx)(?:[\s_-]+window)?|tokens?|window)\b/i;

const PURE_DURATION_NUM_RE = /^\d+(?:\.\d+)?$/;
const DURATION_TOKEN_RE =
  /(\d+(?:\.\d+)?)\s*(ms|d(?:ays?)?|h(?:(?:ou)?rs?)?|m(?:in(?:ute)?s?)?|s(?:ec(?:ond)?s?)?)/gi;

const MIN_CONTEXT_WINDOW_TOKENS = 1_000;

function scaleTokenAmount(rawNumber: string, suffix?: string): number | undefined {
  const numeric = Number(rawNumber.replace(/[,_]/g, ''));
  if (!Number.isFinite(numeric) || numeric <= 0) {
    return undefined;
  }
  const lowerSuffix = suffix?.toLowerCase();
  const multiplier = lowerSuffix === 'm' ? 1_000_000 : lowerSuffix === 'k' ? 1_000 : 1;
  const rounded = Math.round(numeric * multiplier);
  if (
    !Number.isFinite(rounded) ||
    rounded < MIN_CONTEXT_WINDOW_TOKENS ||
    rounded > Number.MAX_SAFE_INTEGER
  ) {
    return undefined;
  }
  return rounded;
}

function parseContextTokenSize(raw: string | undefined): number | undefined {
  if (typeof raw !== 'string') {
    return undefined;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return undefined;
  }
  const match = CONTEXT_SIZE_RE.exec(trimmed);
  if (!match?.[1]) {
    return undefined;
  }
  return scaleTokenAmount(match[1], match[2]);
}

/**
 * Parse context-window size overrides and fallbacks from environment variables:
 * - `XSTATUSLINE_CONTEXT_WINDOW_SIZE` / `CCSTATUSLINE_CONTEXT_WINDOW_SIZE` (hard override)
 * - `XSTATUSLINE_CONTEXT_SIZE_FALLBACK` / `CCSTATUSLINE_CONTEXT_SIZE_FALLBACK` (fallback)
 *
 * Accepts whole/decimal numbers with optional comma/underscore separators and `k`/`M` suffixes
 * (rounded to whole tokens). Values that are invalid or `< 1000` tokens are ignored.
 */
export function parseContextWindowOverride(
  env: NodeJS.ProcessEnv = process.env,
): ContextWindowOverride {
  const override =
    parseContextTokenSize(env.XSTATUSLINE_CONTEXT_WINDOW_SIZE) ??
    parseContextTokenSize(env.CCSTATUSLINE_CONTEXT_WINDOW_SIZE);
  const fallback =
    parseContextTokenSize(env.XSTATUSLINE_CONTEXT_SIZE_FALLBACK) ??
    parseContextTokenSize(env.CCSTATUSLINE_CONTEXT_SIZE_FALLBACK);

  return {
    ...(override !== undefined ? { override } : {}),
    ...(fallback !== undefined ? { fallback } : {}),
  };
}

/**
 * Infer a context-window size hint embedded in a model ID or display name
 * (e.g. `claude-opus-4-6[1m]`, `Claude Opus 4.6 (1M context)`, `Model (200k)`).
 */
export function inferModelContextWindow(modelIdOrName: string | undefined): number | undefined {
  if (!modelIdOrName) {
    return undefined;
  }
  const patterns = [MODEL_CONTEXT_BRACKET_RE, MODEL_CONTEXT_PAREN_RE, MODEL_CONTEXT_EXPLICIT_RE];
  for (const pattern of patterns) {
    const match = pattern.exec(modelIdOrName);
    if (match?.[1] && match[2]) {
      const tokens = scaleTokenAmount(match[1], match[2]);
      if (tokens !== undefined) {
        return tokens;
      }
    }
  }
  return undefined;
}

/**
 * Parse a duration in seconds from either a non-negative finite number or a compact string
 * such as `"5m"` -> `300`, `"1h"` -> `3600`, `"300s"` -> `300`, or `"1h30m"` -> `5400`.
 */
export function parseDurationSeconds(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value >= 0 ? value : undefined;
  }
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return undefined;
  }
  if (PURE_DURATION_NUM_RE.test(trimmed)) {
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
  }

  let total = 0;
  let cursor = 0;
  let matched = false;
  DURATION_TOKEN_RE.lastIndex = 0;

  for (const match of trimmed.matchAll(DURATION_TOKEN_RE)) {
    const index = match.index ?? 0;
    if (trimmed.slice(cursor, index).trim().length > 0) {
      return undefined;
    }
    const amount = Number(match[1]);
    const unit = (match[2] ?? '').toLowerCase();
    if (!Number.isFinite(amount) || amount < 0) {
      return undefined;
    }
    if (unit === 'ms') {
      total += amount / 1_000;
    } else if (unit.startsWith('d')) {
      total += amount * 86_400;
    } else if (unit.startsWith('h')) {
      total += amount * 3_600;
    } else if (unit.startsWith('m')) {
      total += amount * 60;
    } else {
      total += amount;
    }
    cursor = index + match[0].length;
    matched = true;
  }

  if (!matched || trimmed.slice(cursor).trim().length > 0) {
    return undefined;
  }
  return Number.isFinite(total) ? Math.round(total * 1_000) / 1_000 : undefined;
}

export interface ContextWindowMeta {
  /** Explicit auto-compact / usable threshold percentage in (0, 100] reported by host harness. */
  usableThreshold?: number;
  /** Explicit auto-compact token limit (e.g. Codex `auto_compact_token_limit`) preserved for deferred maxTokens hydration. */
  autoCompactTokenLimit?: number;
  /** True when `usedTokens` was synthesized from `usedPercent * maxTokens` rather than from explicit tokens/`current_usage`. */
  usedTokensSynthetic?: boolean;
}

const contextWindowMetaMap = new WeakMap<
  NonNullable<NormalizedStatusContext['contextWindow']>,
  ContextWindowMeta
>();

/**
 * Attach non-enumerable `ContextWindowMeta` (`usableThreshold`, `autoCompactTokenLimit`,
 * `usedTokensSynthetic`) to a `NormalizedStatusContext['contextWindow']` object via a `WeakMap`
 * so downstream widgets and enrichers share context-window provenance without altering JSON output.
 */
export function setContextWindowMeta(
  cw: NonNullable<NormalizedStatusContext['contextWindow']> | undefined,
  meta: ContextWindowMeta,
): void {
  if (cw) {
    contextWindowMetaMap.set(cw, meta);
  }
}

/**
 * Retrieve the `ContextWindowMeta` attached to a `NormalizedStatusContext['contextWindow']`
 * object, or `undefined` when no provenance metadata was recorded.
 */
export function getContextWindowMeta(
  cw: NonNullable<NormalizedStatusContext['contextWindow']> | undefined,
): ContextWindowMeta | undefined {
  return cw ? contextWindowMetaMap.get(cw) : undefined;
}

export interface QuotaWindowMeta {
  /** True when the host explicitly marked the 5-hour window disabled (`disabled: true` / `enabled: false`). */
  fiveHourDisabled?: boolean;
  /** True when the host explicitly marked the weekly window disabled (`disabled: true` / `enabled: false`). */
  weeklyDisabled?: boolean;
}

const quotaWindowMetaMap = new WeakMap<
  NonNullable<NormalizedStatusContext['quotas']>,
  QuotaWindowMeta
>();

/**
 * Attach non-enumerable `QuotaWindowMeta` flags to a `NormalizedStatusContext['quotas']` object
 * via a `WeakMap` so downstream cache logic can distinguish explicit window disablement from
 * transient omission without altering serialized JSON output.
 */
export function setQuotaWindowMeta(
  quotas: NonNullable<NormalizedStatusContext['quotas']> | undefined,
  meta: QuotaWindowMeta,
): void {
  if (quotas) {
    quotaWindowMetaMap.set(quotas, meta);
  }
}

/**
 * Retrieve the `QuotaWindowMeta` attached to a `NormalizedStatusContext['quotas']` object,
 * or `undefined` when no explicit disable metadata was recorded.
 */
export function getQuotaWindowMeta(
  quotas: NonNullable<NormalizedStatusContext['quotas']> | undefined,
): QuotaWindowMeta | undefined {
  return quotas ? quotaWindowMetaMap.get(quotas) : undefined;
}

export interface ContextWindowInput {
  usedTokens?: number;
  maxTokens?: number;
  usedPercent?: number;
  remainingPercent?: number;
  usableThreshold?: number;
  /** Explicit auto-compact token limit used to derive `usableThreshold` once `maxTokens` is known. */
  autoCompactTokenLimit?: number;
  /** Explicit hard override (e.g. env); recalculates percentages when `usedTokens` is known. */
  overrideMaxTokens?: number;
  /** Fallback size (e.g. model hint or env fallback) applied when payload omits `maxTokens`. */
  fallbackMaxTokens?: number;
  /**
   * True when `usedTokens` was summed from `current_usage` buckets rather than an explicit
   * `used_tokens`/`context_tokens` field, so an all-zero `current_usage` alongside positive
   * host-reported `usedPercent` (or uninitialized Go `0/0` floats) defers to host/transcript recovery.
   */
  usedTokensFromCurrentUsage?: boolean;
}

/**
 * Derive consistent context-window metrics (`usedTokens`, `usedPercent`, `remainingPercent`,
 * `usablePercent`) regardless of which subset of raw fields the host harness emitted.
 */
export function deriveContextWindow(
  input: ContextWindowInput,
): NormalizedStatusContext['contextWindow'] {
  const payloadMaxTokens =
    input.maxTokens !== undefined && Number.isFinite(input.maxTokens) && input.maxTokens > 0
      ? input.maxTokens
      : undefined;
  const hasExplicitOverride =
    input.overrideMaxTokens !== undefined &&
    Number.isFinite(input.overrideMaxTokens) &&
    input.overrideMaxTokens >= MIN_CONTEXT_WINDOW_TOKENS;
  const fallbackMaxTokens =
    input.fallbackMaxTokens !== undefined &&
    Number.isFinite(input.fallbackMaxTokens) &&
    input.fallbackMaxTokens >= MIN_CONTEXT_WINDOW_TOKENS
      ? input.fallbackMaxTokens
      : undefined;
  const maxTokens = hasExplicitOverride
    ? input.overrideMaxTokens
    : (payloadMaxTokens ?? fallbackMaxTokens);

  let usedTokens = asNonNegNumber(input.usedTokens);
  let rawUsedPercent = asNonNegNumber(input.usedPercent);
  let rawRemainingPercent: number | undefined;
  if (input.remainingPercent !== undefined && Number.isFinite(input.remainingPercent)) {
    if (input.remainingPercent >= 0 && input.remainingPercent <= 100) {
      rawRemainingPercent = input.remainingPercent;
    } else if (
      input.remainingPercent < 0 &&
      rawUsedPercent !== undefined &&
      rawUsedPercent >= 100
    ) {
      rawRemainingPercent = 0;
    }
  }

  // Simultaneous 0% used and 0% remaining is mathematically impossible and occurs when a host
  // serializes zero-initialized float fields (e.g. Go structs without `omitempty` on Turn 0).
  const wasZeroZeroPct = rawUsedPercent === 0 && rawRemainingPercent === 0;
  if (wasZeroZeroPct) {
    rawUsedPercent = undefined;
    rawRemainingPercent = undefined;
  } else if (
    rawUsedPercent !== undefined &&
    rawUsedPercent > 0 &&
    rawUsedPercent < 99 &&
    rawRemainingPercent === 0
  ) {
    // Single-side zero-initialized `remaining_percentage: 0` alongside non-saturated `used_percentage`
    // (`< 99` preserves integer-rounded `99.x%` used / `0%` remaining pairs).
    rawRemainingPercent = undefined;
  } else if (
    rawRemainingPercent !== undefined &&
    rawRemainingPercent > 0 &&
    rawRemainingPercent < 99 &&
    rawUsedPercent === 0
  ) {
    // Single-side zero-initialized `used_percentage: 0` alongside partial `remaining_percentage`
    // (`< 99` preserves integer-rounded `0%` used / `99.x%` remaining pairs).
    rawUsedPercent = undefined;
  }

  let usedPercent = rawUsedPercent;
  let remainingPercent = rawRemainingPercent;
  let usedTokensSynthetic = false;

  // Clear all-zero `current_usage` BEFORE override handling so an env override still recovers
  // `usedTokens` from `usedPercent * payloadMaxTokens` and uninitialized Go `0/0` structs with
  // zeroed `current_usage` allow transcript recovery on resumed Turn 0.
  if (
    usedTokens === 0 &&
    input.usedTokensFromCurrentUsage === true &&
    (wasZeroZeroPct ||
      (usedPercent !== undefined && usedPercent > 0) ||
      (remainingPercent !== undefined && remainingPercent < 100))
  ) {
    usedTokens = undefined;
  }

  if (hasExplicitOverride) {
    if (usedTokens === undefined && payloadMaxTokens !== undefined) {
      const basePct =
        usedPercent ??
        (remainingPercent !== undefined
          ? clamp(round1(100 - remainingPercent), 0, 100)
          : undefined);
      if (basePct !== undefined) {
        usedTokens = Math.round((basePct / 100) * payloadMaxTokens);
        usedTokensSynthetic = true;
      }
    }
    if (usedTokens !== undefined) {
      usedPercent = undefined;
      remainingPercent = undefined;
    }
  }

  // Prefer host-reported remainingPercent over usedTokens/maxTokens so host-adjusted
  // percentages (e.g. Codex baseline-adjusted remaining_percentage or Claude auto-compact window)
  // keep `usedPercent + remainingPercent === 100`.
  if (usedPercent === undefined && remainingPercent !== undefined) {
    usedPercent = clamp(round1(100 - remainingPercent), 0, 100);
  }
  if (usedPercent === undefined && usedTokens !== undefined && maxTokens && maxTokens > 0) {
    usedPercent = Math.round((usedTokens / maxTokens) * 1000) / 10;
  }
  if (remainingPercent === undefined && usedPercent !== undefined) {
    remainingPercent = clamp(round1(100 - usedPercent), 0, 100);
  }
  if (usedTokens === undefined && usedPercent !== undefined && maxTokens && maxTokens > 0) {
    usedTokens = Math.round((usedPercent / 100) * maxTokens);
    usedTokensSynthetic = true;
  }

  const explicitUsableThreshold =
    input.usableThreshold !== undefined &&
    Number.isFinite(input.usableThreshold) &&
    input.usableThreshold > 0 &&
    input.usableThreshold <= 100
      ? input.usableThreshold
      : undefined;
  const validAutoCompactTokenLimit = asPosNumber(input.autoCompactTokenLimit);
  const derivedTokenLimitThreshold =
    explicitUsableThreshold === undefined &&
    validAutoCompactTokenLimit !== undefined &&
    maxTokens !== undefined &&
    maxTokens > 0
      ? clamp(round1((validAutoCompactTokenLimit / maxTokens) * 100), 1, 100)
      : undefined;
  const effectiveExplicitThreshold = explicitUsableThreshold ?? derivedTokenLimitThreshold;
  const usableThreshold = effectiveExplicitThreshold ?? 80;
  const usablePercent =
    usedPercent !== undefined
      ? clamp(Math.round((usedPercent / usableThreshold) * 1000) / 10, 0, 100)
      : undefined;

  if (
    usedTokens === undefined &&
    maxTokens === undefined &&
    usedPercent === undefined &&
    remainingPercent === undefined
  ) {
    return undefined;
  }

  const result: NonNullable<NormalizedStatusContext['contextWindow']> = {
    usedTokens,
    maxTokens,
    usedPercent,
    remainingPercent,
    usablePercent,
  };
  if (
    effectiveExplicitThreshold !== undefined ||
    validAutoCompactTokenLimit !== undefined ||
    usedTokensSynthetic
  ) {
    setContextWindowMeta(result, {
      ...(effectiveExplicitThreshold !== undefined
        ? { usableThreshold: effectiveExplicitThreshold }
        : {}),
      ...(validAutoCompactTokenLimit !== undefined
        ? { autoCompactTokenLimit: validAutoCompactTokenLimit }
        : {}),
      ...(usedTokensSynthetic ? { usedTokensSynthetic: true } : {}),
    });
  }
  return result;
}
