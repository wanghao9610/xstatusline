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
  if (/gemini/.test(lower)) {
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
  /\[\s*(\d+(?:\.\d+)?)\s*([kKmM])(?:\s*(?:context|ctx|tokens?))?\s*\]/;
const MODEL_CONTEXT_PAREN_RE =
  /\(\s*(\d+(?:\.\d+)?)\s*([kKmM])(?:\s*(?:context|ctx|tokens?))?\s*\)/;
const MODEL_CONTEXT_EXPLICIT_RE =
  /(?:^|[\s_-])(\d+(?:\.\d+)?)\s*([kKmM])[\s_-]*(?:context|ctx|tokens?)\b/i;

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

export interface ContextWindowInput {
  usedTokens?: number;
  maxTokens?: number;
  usedPercent?: number;
  remainingPercent?: number;
  usableThreshold?: number;
  /** Explicit hard override (e.g. env); recalculates percentages when `usedTokens` is known. */
  overrideMaxTokens?: number;
  /** Fallback size (e.g. model hint or env fallback) applied when payload omits `maxTokens`. */
  fallbackMaxTokens?: number;
}

/**
 * Derive consistent context-window metrics (`usedTokens`, `usedPercent`, `remainingPercent`,
 * `usablePercent`) regardless of which subset of raw fields the host harness emitted.
 */
export function deriveContextWindow(
  input: ContextWindowInput,
): NormalizedStatusContext['contextWindow'] {
  const payloadMaxTokens =
    input.maxTokens !== undefined && input.maxTokens > 0 ? input.maxTokens : undefined;
  const hasExplicitOverride =
    input.overrideMaxTokens !== undefined && input.overrideMaxTokens >= MIN_CONTEXT_WINDOW_TOKENS;
  const maxTokens = hasExplicitOverride
    ? input.overrideMaxTokens
    : (payloadMaxTokens ??
      (input.fallbackMaxTokens !== undefined && input.fallbackMaxTokens >= MIN_CONTEXT_WINDOW_TOKENS
        ? input.fallbackMaxTokens
        : undefined));

  let usedTokens = input.usedTokens;
  let usedPercent = hasExplicitOverride && usedTokens !== undefined ? undefined : input.usedPercent;
  let remainingPercent =
    hasExplicitOverride && usedTokens !== undefined ? undefined : input.remainingPercent;

  if (usedPercent === undefined && usedTokens !== undefined && maxTokens && maxTokens > 0) {
    usedPercent = Math.round((usedTokens / maxTokens) * 1000) / 10;
  }
  if (usedPercent === undefined && remainingPercent !== undefined) {
    usedPercent = clamp(round1(100 - remainingPercent), 0, 100);
  }
  if (remainingPercent === undefined && usedPercent !== undefined) {
    remainingPercent = clamp(round1(100 - usedPercent), 0, 100);
  }
  if (usedTokens === undefined && usedPercent !== undefined && maxTokens && maxTokens > 0) {
    usedTokens = Math.round((usedPercent / 100) * maxTokens);
  }

  const usableThreshold =
    input.usableThreshold !== undefined && input.usableThreshold > 0 ? input.usableThreshold : 80;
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

  return {
    usedTokens,
    maxTokens,
    usedPercent,
    remainingPercent,
    usablePercent,
  };
}
