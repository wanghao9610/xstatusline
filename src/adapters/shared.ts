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

export interface ContextWindowInput {
  usedTokens?: number;
  maxTokens?: number;
  usedPercent?: number;
  remainingPercent?: number;
  usableThreshold?: number;
}

/**
 * Derive consistent context-window metrics (`usedTokens`, `usedPercent`, `remainingPercent`,
 * `usablePercent`) regardless of which subset of raw fields the host harness emitted.
 */
export function deriveContextWindow(
  input: ContextWindowInput,
): NormalizedStatusContext['contextWindow'] {
  const maxTokens = input.maxTokens;
  let usedTokens = input.usedTokens;
  let usedPercent = input.usedPercent;
  let remainingPercent = input.remainingPercent;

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
