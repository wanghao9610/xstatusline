import crypto from 'node:crypto';
import {
  deriveContextWindow,
  detectModelFamily,
  getContextWindowMeta,
  getQuotaWindowMeta,
} from '../adapters/shared.js';
import type { NormalizedStatusContext, QuotaBucket } from '../core/types.js';
import { deepEqual } from '../installers/json-editor.js';
import { readCacheEntry, writeCache } from './cache.js';

const STARTUP_CACHE_NAMESPACE = 'startup';
const DEFAULT_STARTUP_CACHE_TTL_MS = 900_000; // 15 minutes
const MIN_HEARTBEAT_REWRITE_MS = 60_000;
const SAME_RESET_WINDOW_JITTER_MS = 2 * 60 * 1_000; // ±2 minutes
const SAME_WINDOW_REGRESSION_GUARD_MS = 3 * 60 * 1_000; // 3 minutes
const LOWER_DROP_CONFIRM_MS = 2 * 60 * 1_000; // 2 minutes
const PENDING_DROP_EPSILON = 0.05;
const MAX_CACHED_MODELS = 10;
const MAX_QUOTA_SCOPES = 8;
const ELIGIBLE_HARNESSES = new Set(['claude', 'agy', 'codex']);
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isSafeObjectKey(key: string | undefined): key is string {
  return typeof key === 'string' && key.length > 0 && !FORBIDDEN_KEYS.has(key);
}

export interface StartupCacheOptions {
  cacheDir?: string;
  now?: number;
  ttlMs?: number;
}

interface PendingQuotaDrop {
  usedPercent: number;
  /** Reset timestamp (epoch ms) of the pending lower reading. */
  resetsAtMs: number;
  /** Epoch ms when this lower-value sequence was first observed (never extended while waiting). */
  firstSeenAt: number;
  /** Optional hashed session ID that initiated the lower-value sequence. */
  sessionHash?: string;
}

interface PendingQuotaOmission {
  /** Epoch ms when this same-window sibling omission was first observed (never extended while waiting). */
  firstSeenAt: number;
  /** Optional hashed session ID that initiated the omission sequence. */
  sessionHash?: string;
}

interface CachedQuotaPair {
  fiveHour?: QuotaBucket;
  weekly?: QuotaBucket;
  /** Epoch ms when `fiveHour` was last observed live (prevents Turn-0/cross-scope writes extending TTL). */
  fiveHourUpdatedAt?: number;
  /** Epoch ms when `weekly` was last observed live (prevents Turn-0/cross-scope writes extending TTL). */
  weeklyUpdatedAt?: number;
  /** Tracks a recent same-window lower `fiveHour` reading to distinguish real drops from stale panes. */
  fiveHourPendingDrop?: PendingQuotaDrop;
  /** Tracks a recent same-window lower `weekly` reading to distinguish real drops from stale panes. */
  weeklyPendingDrop?: PendingQuotaDrop;
  /** Tracks a recent unchanged-sibling omission of `fiveHour` to prevent idle panes wiping it. */
  fiveHourPendingOmission?: PendingQuotaOmission;
  /** Tracks a recent unchanged-sibling omission of `weekly` to prevent idle panes wiping it. */
  weeklyPendingOmission?: PendingQuotaOmission;
}

interface StartupCacheRecord {
  /** Legacy/account-default quota cache (Claude/Codex, or AGY when model family is unknown). */
  quotas?: CachedQuotaPair;
  /** Per-scope quota cache (prevents AGY cross-model-family or cross-account quota bleed). */
  quotasByScope?: Record<string, CachedQuotaPair>;
  maxTokensByModel?: Record<string, number>;
}

function hashIdentifier(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) {
    return undefined;
  }
  return crypto.createHash('sha256').update(trimmed).digest('hex').slice(0, 8);
}

function getQuotaScopeKey(status: NormalizedStatusContext): string {
  const email = status.harness.accountEmail?.trim().toLowerCase();
  const acctSuffix = email ? `:${hashIdentifier(email)}` : '';
  if (status.harness.id === 'agy') {
    const family =
      detectModelFamily([status.model?.id, status.model?.displayName].filter(Boolean).join(' ')) ??
      'default';
    return `${family}${acctSuffix}`;
  }
  return `default${acctSuffix}`;
}

function stampPairFallbackTimestamps(
  pair: CachedQuotaPair | undefined,
  fallbackUpdatedAt: number | undefined,
): CachedQuotaPair | undefined {
  if (!pair || (!pair.fiveHour && !pair.weekly)) {
    return undefined;
  }
  const fiveHourUpdatedAt = pair.fiveHour
    ? (pair.fiveHourUpdatedAt ?? fallbackUpdatedAt)
    : undefined;
  const weeklyUpdatedAt = pair.weekly ? (pair.weeklyUpdatedAt ?? fallbackUpdatedAt) : undefined;
  return {
    ...(pair.fiveHour ? { fiveHour: pair.fiveHour } : {}),
    ...(pair.weekly ? { weekly: pair.weekly } : {}),
    ...(fiveHourUpdatedAt !== undefined ? { fiveHourUpdatedAt } : {}),
    ...(weeklyUpdatedAt !== undefined ? { weeklyUpdatedAt } : {}),
    ...(pair.fiveHour && pair.fiveHourPendingDrop
      ? { fiveHourPendingDrop: pair.fiveHourPendingDrop }
      : {}),
    ...(pair.weekly && pair.weeklyPendingDrop ? { weeklyPendingDrop: pair.weeklyPendingDrop } : {}),
    ...(pair.fiveHour && pair.fiveHourPendingOmission
      ? { fiveHourPendingOmission: pair.fiveHourPendingOmission }
      : {}),
    ...(pair.weekly && pair.weeklyPendingOmission
      ? { weeklyPendingOmission: pair.weeklyPendingOmission }
      : {}),
  };
}

function stripPairTimestamps(pair: CachedQuotaPair | undefined): CachedQuotaPair | undefined {
  if (!pair || (!pair.fiveHour && !pair.weekly)) {
    return undefined;
  }
  return {
    ...(pair.fiveHour ? { fiveHour: pair.fiveHour } : {}),
    ...(pair.weekly ? { weekly: pair.weekly } : {}),
    ...(pair.fiveHour && pair.fiveHourPendingDrop
      ? { fiveHourPendingDrop: pair.fiveHourPendingDrop }
      : {}),
    ...(pair.weekly && pair.weeklyPendingDrop ? { weeklyPendingDrop: pair.weeklyPendingDrop } : {}),
    ...(pair.fiveHour && pair.fiveHourPendingOmission
      ? { fiveHourPendingOmission: pair.fiveHourPendingOmission }
      : {}),
    ...(pair.weekly && pair.weeklyPendingOmission
      ? { weeklyPendingOmission: pair.weeklyPendingOmission }
      : {}),
  };
}

function stripRecordTimestamps(record: StartupCacheRecord): StartupCacheRecord {
  const quotas = stripPairTimestamps(record.quotas);
  let quotasByScope: Record<string, CachedQuotaPair> | undefined;
  if (record.quotasByScope) {
    const cleaned: Record<string, CachedQuotaPair> = {};
    for (const [k, v] of Object.entries(record.quotasByScope)) {
      if (!isSafeObjectKey(k)) {
        continue;
      }
      const stripped = stripPairTimestamps(v);
      if (stripped) {
        cleaned[k] = stripped;
      }
    }
    if (Object.keys(cleaned).length > 0) {
      quotasByScope = cleaned;
    }
  }
  return {
    ...(quotas ? { quotas } : {}),
    ...(quotasByScope ? { quotasByScope } : {}),
    ...(record.maxTokensByModel && Object.keys(record.maxTokensByModel).length > 0
      ? { maxTokensByModel: record.maxTokensByModel }
      : {}),
  };
}

function upsertScopedQuotas(
  existing: Record<string, CachedQuotaPair> | undefined,
  scopeKey: string,
  pair: CachedQuotaPair | undefined,
  fallbackUpdatedAt: number | undefined,
): Record<string, CachedQuotaPair> {
  const next: Record<string, CachedQuotaPair> = {};
  if (existing) {
    for (const [k, v] of Object.entries(existing)) {
      if (isSafeObjectKey(k) && k !== scopeKey) {
        const stamped = stampPairFallbackTimestamps(v, fallbackUpdatedAt);
        if (stamped) {
          next[k] = stamped;
        }
      }
    }
  }
  if (pair && isSafeObjectKey(scopeKey)) {
    next[scopeKey] = pair;
  }

  const keys = Object.keys(next);
  if (keys.length > MAX_QUOTA_SCOPES) {
    const overflow = keys.length - MAX_QUOTA_SCOPES;
    for (let i = 0; i < overflow; i += 1) {
      delete next[keys[i]!];
    }
  }
  return next;
}

function parseResetsAtMs(resetsAt: number | string | undefined): number | undefined {
  if (resetsAt === undefined || resetsAt === null) {
    return undefined;
  }
  if (typeof resetsAt === 'number') {
    if (!Number.isFinite(resetsAt) || resetsAt <= 0) {
      return undefined;
    }
    return resetsAt < 1_000_000_000_000 ? resetsAt * 1_000 : resetsAt;
  }
  const trimmed = resetsAt.trim();
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const numeric = Number(trimmed);
    if (!Number.isFinite(numeric) || numeric <= 0) {
      return undefined;
    }
    return numeric < 1_000_000_000_000 ? numeric * 1_000 : numeric;
  }
  if (/^\d{4}-\d{2}-\d{2}/.test(trimmed)) {
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return undefined;
}

function isValidPendingQuotaDrop(
  pending: PendingQuotaDrop | undefined,
  now: number,
): pending is PendingQuotaDrop {
  return (
    pending !== undefined &&
    typeof pending === 'object' &&
    pending !== null &&
    Number.isFinite(pending.usedPercent) &&
    pending.usedPercent > 0 &&
    Number.isFinite(pending.resetsAtMs) &&
    pending.resetsAtMs > 0 &&
    Number.isFinite(pending.firstSeenAt) &&
    pending.firstSeenAt <= now &&
    (pending.sessionHash === undefined || typeof pending.sessionHash === 'string')
  );
}

function isValidPendingQuotaOmission(
  pending: PendingQuotaOmission | undefined,
  now: number,
): pending is PendingQuotaOmission {
  return (
    pending !== undefined &&
    typeof pending === 'object' &&
    pending !== null &&
    Number.isFinite(pending.firstSeenAt) &&
    pending.firstSeenAt > 0 &&
    pending.firstSeenAt <= now &&
    (pending.sessionHash === undefined || typeof pending.sessionHash === 'string')
  );
}

/**
 * Prevent an idle session holding stale in-memory quota utilization from downgrading a fresher
 * higher `usedPercent` written by an active sibling session within the same `resetsAt` window
 * (±2m jitter), or from overwriting an unexpired cached window with an already-expired one.
 * Allows real lower readings (e.g. banked reset / quota compensation / plan expansion with small
 * non-zero usage accrued) without locking for the full 15-minute TTL:
 * - Immediate bypass for new `resetsAt` windows, missing/invalid `resetsAt`, or `usedPercent <= 0`.
 * - Immediate bypass once the cached higher value is older than `SAME_WINDOW_REGRESSION_GUARD_MS`.
 * - Immediate confirmation when the same session reports strictly increasing usage above the
 *   pending lower baseline (beyond float/rounding jitter).
 * - Confirmation after `LOWER_DROP_CONFIRM_MS` of sustained lower readings.
 */
function shouldPreferCachedQuota(
  live: QuotaBucket | undefined,
  cached: QuotaBucket | undefined,
  cachedUpdatedAt: number | undefined,
  prevPending: PendingQuotaDrop | undefined,
  sessionHash: string | undefined,
  now: number,
  ttlMs: number,
): { preferCached: boolean; nextPending?: PendingQuotaDrop } {
  if (!live || !cached) {
    return { preferCached: false };
  }
  if (!Number.isFinite(live.usedPercent) || !Number.isFinite(cached.usedPercent)) {
    return { preferCached: false };
  }
  if (cachedUpdatedAt === undefined || !Number.isFinite(cachedUpdatedAt) || cachedUpdatedAt > now) {
    return { preferCached: false };
  }
  const guardWindowMs = Math.min(SAME_WINDOW_REGRESSION_GUARD_MS, ttlMs);
  const liveResetsAtMs = parseResetsAtMs(live.resetsAt);
  const cachedResetsAtMs = parseResetsAtMs(cached.resetsAt);
  if (
    liveResetsAtMs !== undefined &&
    liveResetsAtMs <= now &&
    cachedResetsAtMs !== undefined &&
    cachedResetsAtMs > now
  ) {
    const preservedPending =
      isValidPendingQuotaDrop(prevPending, now) &&
      Math.abs(prevPending.resetsAtMs - cachedResetsAtMs) <= SAME_RESET_WINDOW_JITTER_MS &&
      now - prevPending.firstSeenAt < guardWindowMs
        ? prevPending
        : undefined;
    return {
      preferCached: true,
      ...(preservedPending ? { nextPending: preservedPending } : {}),
    };
  }
  if (live.usedPercent <= 0) {
    return { preferCached: false };
  }
  if (
    liveResetsAtMs === undefined ||
    cachedResetsAtMs === undefined ||
    Math.abs(liveResetsAtMs - cachedResetsAtMs) > SAME_RESET_WINDOW_JITTER_MS
  ) {
    return { preferCached: false };
  }
  if (cached.usedPercent <= live.usedPercent) {
    return { preferCached: false };
  }

  if (now - cachedUpdatedAt >= guardWindowMs) {
    return { preferCached: false };
  }

  const confirmWindowMs = Math.min(LOWER_DROP_CONFIRM_MS, guardWindowMs);
  const activePending =
    isValidPendingQuotaDrop(prevPending, now) &&
    Math.abs(prevPending.resetsAtMs - liveResetsAtMs) <= SAME_RESET_WINDOW_JITTER_MS &&
    now - prevPending.firstSeenAt < guardWindowMs
      ? prevPending
      : undefined;

  if (!activePending) {
    return {
      preferCached: true,
      nextPending: {
        usedPercent: live.usedPercent,
        resetsAtMs: liveResetsAtMs,
        firstSeenAt: now,
        ...(sessionHash !== undefined ? { sessionHash } : {}),
      },
    };
  }

  if (
    sessionHash !== undefined &&
    activePending.sessionHash === sessionHash &&
    live.usedPercent > activePending.usedPercent + PENDING_DROP_EPSILON
  ) {
    return { preferCached: false };
  }

  if (now - activePending.firstSeenAt >= confirmWindowMs) {
    return { preferCached: false };
  }

  if (
    sessionHash !== undefined &&
    activePending.sessionHash === sessionHash &&
    live.usedPercent < activePending.usedPercent - PENDING_DROP_EPSILON
  ) {
    return {
      preferCached: true,
      nextPending: {
        ...activePending,
        usedPercent: live.usedPercent,
      },
    };
  }

  return {
    preferCached: true,
    nextPending: activePending,
  };
}

/**
 * Prevent an idle sibling session (whose own 5h/weekly window already expired or lags behind)
 * from immediately evicting a valid cached window when emitting a partial snapshot.
 * Immediately evicts on explicit disablement (`disabled: true` / `enabled: false`), a new or
 * mismatched sibling reset window, strictly higher/confirmed-lower sibling usage, or once the
 * omission persists past `LOWER_DROP_CONFIRM_MS` / `SAME_WINDOW_REGRESSION_GUARD_MS`.
 */
function shouldPreserveOmittedQuota(params: {
  live: QuotaBucket | undefined;
  cached: QuotaBucket | undefined;
  cachedUpdatedAt: number | undefined;
  liveSibling: QuotaBucket | undefined;
  cachedSibling: QuotaBucket | undefined;
  preferCachedSibling: boolean;
  explicitlyDisabled: boolean;
  prevPendingOmission: PendingQuotaOmission | undefined;
  sessionHash: string | undefined;
  now: number;
  ttlMs: number;
}): { preserveCached: boolean; nextPendingOmission?: PendingQuotaOmission } {
  const {
    live,
    cached,
    cachedUpdatedAt,
    liveSibling,
    cachedSibling,
    preferCachedSibling,
    explicitlyDisabled,
    prevPendingOmission,
    sessionHash,
    now,
    ttlMs,
  } = params;
  if (live !== undefined || !cached || !liveSibling || explicitlyDisabled) {
    return { preserveCached: false };
  }
  if (cachedUpdatedAt === undefined || !Number.isFinite(cachedUpdatedAt) || cachedUpdatedAt > now) {
    return { preserveCached: false };
  }

  const guardWindowMs = Math.min(SAME_WINDOW_REGRESSION_GUARD_MS, ttlMs);
  const activePending =
    isValidPendingQuotaOmission(prevPendingOmission, now) &&
    now - prevPendingOmission.firstSeenAt < guardWindowMs
      ? prevPendingOmission
      : undefined;

  if (preferCachedSibling) {
    return {
      preserveCached: true,
      ...(activePending ? { nextPendingOmission: activePending } : {}),
    };
  }

  if (!cachedSibling || !Number.isFinite(cachedSibling.usedPercent)) {
    return { preserveCached: false };
  }
  const liveSiblingResetsAtMs = parseResetsAtMs(liveSibling.resetsAt);
  const cachedSiblingResetsAtMs = parseResetsAtMs(cachedSibling.resetsAt);
  if (
    liveSiblingResetsAtMs === undefined ||
    cachedSiblingResetsAtMs === undefined ||
    Math.abs(liveSiblingResetsAtMs - cachedSiblingResetsAtMs) > SAME_RESET_WINDOW_JITTER_MS
  ) {
    return { preserveCached: false };
  }
  if (
    !Number.isFinite(liveSibling.usedPercent) ||
    Math.abs(liveSibling.usedPercent - cachedSibling.usedPercent) > PENDING_DROP_EPSILON
  ) {
    return { preserveCached: false };
  }

  if (now - cachedUpdatedAt >= guardWindowMs) {
    return { preserveCached: false };
  }

  const confirmWindowMs = Math.min(LOWER_DROP_CONFIRM_MS, guardWindowMs);
  if (!activePending) {
    return {
      preserveCached: true,
      nextPendingOmission: {
        firstSeenAt: now,
        ...(sessionHash !== undefined ? { sessionHash } : {}),
      },
    };
  }

  if (now - activePending.firstSeenAt >= confirmWindowMs) {
    return { preserveCached: false };
  }

  return {
    preserveCached: true,
    nextPendingOmission: activePending,
  };
}

function isBucketStillValid(
  bucket: QuotaBucket | undefined,
  now: number,
  updatedAt?: number,
  ttlMs?: number,
): bucket is QuotaBucket {
  if (!bucket || !Number.isFinite(bucket.usedPercent)) {
    return false;
  }
  if (
    updatedAt !== undefined &&
    ttlMs !== undefined &&
    (!Number.isFinite(updatedAt) || now - updatedAt > ttlMs)
  ) {
    return false;
  }
  const resetsAt = bucket.resetsAt;
  if (resetsAt === undefined || resetsAt === null) {
    return true;
  }
  if (typeof resetsAt === 'number') {
    if (!Number.isFinite(resetsAt) || resetsAt <= 0) {
      return false;
    }
    const targetMs = resetsAt < 1_000_000_000_000 ? resetsAt * 1_000 : resetsAt;
    return targetMs > now;
  }
  const trimmed = resetsAt.trim();
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const numeric = Number(trimmed);
    if (!Number.isFinite(numeric) || numeric <= 0) {
      return false;
    }
    const targetMs = numeric < 1_000_000_000_000 ? numeric * 1_000 : numeric;
    return targetMs > now;
  }
  if (/^\d{4}-\d{2}-\d{2}/.test(trimmed)) {
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed)) {
      return parsed > now;
    }
  }
  return true;
}

function getModelCacheKey(status: NormalizedStatusContext): string | undefined {
  return status.model?.id?.trim() || status.model?.displayName?.trim() || undefined;
}

function lookupCachedMaxTokens(
  map: Record<string, number> | undefined,
  status: NormalizedStatusContext,
): number | undefined {
  if (!map) {
    return undefined;
  }
  const id = status.model?.id?.trim();
  if (
    isSafeObjectKey(id) &&
    Object.prototype.hasOwnProperty.call(map, id) &&
    typeof map[id] === 'number' &&
    Number.isFinite(map[id]) &&
    map[id] > 0
  ) {
    return map[id];
  }
  const name = status.model?.displayName?.trim();
  if (
    isSafeObjectKey(name) &&
    Object.prototype.hasOwnProperty.call(map, name) &&
    typeof map[name] === 'number' &&
    Number.isFinite(map[name]) &&
    map[name] > 0
  ) {
    return map[name];
  }
  return undefined;
}

function upsertModelMaxTokens(
  existing: Record<string, number> | undefined,
  modelKey: string,
  maxTokens: number,
): Record<string, number> {
  const next: Record<string, number> = {};
  if (existing) {
    for (const [k, v] of Object.entries(existing)) {
      if (
        isSafeObjectKey(k) &&
        k !== modelKey &&
        typeof v === 'number' &&
        Number.isFinite(v) &&
        v > 0
      ) {
        next[k] = v;
      }
    }
  }
  if (isSafeObjectKey(modelKey)) {
    next[modelKey] = maxTokens;
  }

  const keys = Object.keys(next);
  if (keys.length > MAX_CACHED_MODELS) {
    const overflow = keys.length - MAX_CACHED_MODELS;
    for (let i = 0; i < overflow; i += 1) {
      delete next[keys[i]!];
    }
  }
  return next;
}

/**
 * Read-only check for whether fresh, unexpired startup-cached quota buckets exist for the
 * active harness/scope. Never mutates disk and never throws.
 */
export function peekStartupCacheQuotas(
  status: NormalizedStatusContext,
  options?: StartupCacheOptions,
): { hasFiveHour: boolean; hasWeekly: boolean } {
  try {
    if (!ELIGIBLE_HARNESSES.has(status.harness.id)) {
      return { hasFiveHour: false, hasWeekly: false };
    }
    const now = options?.now ?? Date.now();
    const ttlMs = options?.ttlMs ?? DEFAULT_STARTUP_CACHE_TTL_MS;
    const cachedEntry = readCacheEntry<StartupCacheRecord>(
      STARTUP_CACHE_NAMESPACE,
      `startup-${status.harness.id}`,
      ttlMs,
      { cacheDir: options?.cacheDir, now },
    );
    if (!cachedEntry || !cachedEntry.value) {
      return { hasFiveHour: false, hasWeekly: false };
    }
    const cached = cachedEntry.value;
    const quotaScopeKey = getQuotaScopeKey(status);
    const scopedCachedQuotas =
      (cached.quotasByScope &&
      isSafeObjectKey(quotaScopeKey) &&
      Object.prototype.hasOwnProperty.call(cached.quotasByScope, quotaScopeKey)
        ? cached.quotasByScope[quotaScopeKey]
        : undefined) ?? (quotaScopeKey === 'default' ? cached.quotas : undefined);

    const fallbackUpdatedAt = cachedEntry.createdAt;
    return {
      hasFiveHour: isBucketStillValid(
        scopedCachedQuotas?.fiveHour,
        now,
        scopedCachedQuotas?.fiveHourUpdatedAt ?? fallbackUpdatedAt,
        ttlMs,
      ),
      hasWeekly: isBucketStillValid(
        scopedCachedQuotas?.weekly,
        now,
        scopedCachedQuotas?.weeklyUpdatedAt ?? fallbackUpdatedAt,
        ttlMs,
      ),
    };
  } catch {
    return { hasFiveHour: false, hasWeekly: false };
  }
}

/**
 * Persist and hydrate short-lived startup telemetry (quotas + per-model `contextWindow.maxTokens`)
 * for Claude Code, AGY, and Codex so turn-0 / startup frame 1 renders stable layout immediately
 * before async host quota and model metadata finish loading. Never overwrites live data and never throws.
 */
export async function enrichStartupCache(
  status: NormalizedStatusContext,
  options?: StartupCacheOptions,
): Promise<NormalizedStatusContext> {
  try {
    if (!ELIGIBLE_HARNESSES.has(status.harness.id)) {
      return status;
    }

    const now = options?.now ?? Date.now();
    const ttlMs = options?.ttlMs ?? DEFAULT_STARTUP_CACHE_TTL_MS;
    const cacheOpts = { cacheDir: options?.cacheDir, now };
    const cacheKey = `startup-${status.harness.id}`;

    const cachedEntry = readCacheEntry<StartupCacheRecord>(
      STARTUP_CACHE_NAMESPACE,
      cacheKey,
      ttlMs,
      cacheOpts,
    );
    const cached = cachedEntry?.value ?? null;
    const modelKey = getModelCacheKey(status);
    const quotaScopeKey = getQuotaScopeKey(status);

    // Read cached quotas for the active model-family / account scope (falling back to
    // legacy top-level `cached.quotas` only when scope is `'default'`).
    const scopedCachedQuotas =
      (cached?.quotasByScope &&
      isSafeObjectKey(quotaScopeKey) &&
      Object.prototype.hasOwnProperty.call(cached.quotasByScope, quotaScopeKey)
        ? cached.quotasByScope[quotaScopeKey]
        : undefined) ?? (quotaScopeKey === 'default' ? cached?.quotas : undefined);

    const fallbackUpdatedAt = cachedEntry?.createdAt;
    const prevFiveHourUpdatedAt = scopedCachedQuotas?.fiveHourUpdatedAt ?? fallbackUpdatedAt;
    const prevWeeklyUpdatedAt = scopedCachedQuotas?.weeklyUpdatedAt ?? fallbackUpdatedAt;

    const validCachedFiveHour = isBucketStillValid(
      scopedCachedQuotas?.fiveHour,
      now,
      prevFiveHourUpdatedAt,
      ttlMs,
    )
      ? scopedCachedQuotas!.fiveHour
      : undefined;
    const validCachedWeekly = isBucketStillValid(
      scopedCachedQuotas?.weekly,
      now,
      prevWeeklyUpdatedAt,
      ttlMs,
    )
      ? scopedCachedQuotas!.weekly
      : undefined;

    const liveFiveHour = status.quotas?.fiveHour;
    const liveWeekly = status.quotas?.weekly;
    const hasLiveRollingQuota = liveFiveHour !== undefined || liveWeekly !== undefined;
    const quotaMeta = getQuotaWindowMeta(status.quotas);
    const sessionHash = hashIdentifier(status.session.id);
    const prevFiveHourPendingDrop = validCachedFiveHour
      ? scopedCachedQuotas?.fiveHourPendingDrop
      : undefined;
    const prevWeeklyPendingDrop = validCachedWeekly
      ? scopedCachedQuotas?.weeklyPendingDrop
      : undefined;
    const prevFiveHourPendingOmission = validCachedFiveHour
      ? scopedCachedQuotas?.fiveHourPendingOmission
      : undefined;
    const prevWeeklyPendingOmission = validCachedWeekly
      ? scopedCachedQuotas?.weeklyPendingOmission
      : undefined;
    const fiveHourDecision = shouldPreferCachedQuota(
      liveFiveHour,
      validCachedFiveHour,
      prevFiveHourUpdatedAt,
      prevFiveHourPendingDrop,
      sessionHash,
      now,
      ttlMs,
    );
    const weeklyDecision = shouldPreferCachedQuota(
      liveWeekly,
      validCachedWeekly,
      prevWeeklyUpdatedAt,
      prevWeeklyPendingDrop,
      sessionHash,
      now,
      ttlMs,
    );
    const preferCachedFiveHour = fiveHourDecision.preferCached;
    const preferCachedWeekly = weeklyDecision.preferCached;
    const fiveHourOmissionDecision = shouldPreserveOmittedQuota({
      live: liveFiveHour,
      cached: validCachedFiveHour,
      cachedUpdatedAt: prevFiveHourUpdatedAt,
      liveSibling: liveWeekly,
      cachedSibling: validCachedWeekly,
      preferCachedSibling: preferCachedWeekly,
      explicitlyDisabled: quotaMeta?.fiveHourDisabled === true,
      prevPendingOmission: prevFiveHourPendingOmission,
      sessionHash,
      now,
      ttlMs,
    });
    const weeklyOmissionDecision = shouldPreserveOmittedQuota({
      live: liveWeekly,
      cached: validCachedWeekly,
      cachedUpdatedAt: prevWeeklyUpdatedAt,
      liveSibling: liveFiveHour,
      cachedSibling: validCachedFiveHour,
      preferCachedSibling: preferCachedFiveHour,
      explicitlyDisabled: quotaMeta?.weeklyDisabled === true,
      prevPendingOmission: prevWeeklyPendingOmission,
      sessionHash,
      now,
      ttlMs,
    });
    const preserveCachedFiveHour = fiveHourOmissionDecision.preserveCached;
    const preserveCachedWeekly = weeklyOmissionDecision.preserveCached;
    const nextFiveHourPendingDrop =
      liveFiveHour !== undefined
        ? fiveHourDecision.nextPending
        : !hasLiveRollingQuota || preserveCachedFiveHour
          ? prevFiveHourPendingDrop
          : undefined;
    const nextWeeklyPendingDrop =
      liveWeekly !== undefined
        ? weeklyDecision.nextPending
        : !hasLiveRollingQuota || preserveCachedWeekly
          ? prevWeeklyPendingDrop
          : undefined;
    const nextFiveHourPendingOmission = hasLiveRollingQuota
      ? fiveHourOmissionDecision.nextPendingOmission
      : prevFiveHourPendingOmission;
    const nextWeeklyPendingOmission = hasLiveRollingQuota
      ? weeklyOmissionDecision.nextPendingOmission
      : prevWeeklyPendingOmission;
    const pendingStateChanged =
      !deepEqual(scopedCachedQuotas?.fiveHourPendingDrop, nextFiveHourPendingDrop) ||
      !deepEqual(scopedCachedQuotas?.weeklyPendingDrop, nextWeeklyPendingDrop) ||
      !deepEqual(scopedCachedQuotas?.fiveHourPendingOmission, nextFiveHourPendingOmission) ||
      !deepEqual(scopedCachedQuotas?.weeklyPendingOmission, nextWeeklyPendingOmission);
    const effectiveLiveFiveHour = preferCachedFiveHour ? undefined : liveFiveHour;
    const effectiveLiveWeekly = preferCachedWeekly ? undefined : liveWeekly;
    const dropsCachedQuota =
      hasLiveRollingQuota &&
      ((liveFiveHour === undefined &&
        validCachedFiveHour !== undefined &&
        !preserveCachedFiveHour) ||
        (liveWeekly === undefined && validCachedWeekly !== undefined && !preserveCachedWeekly));
    const liveMaxTokens =
      status.contextWindow?.maxTokens !== undefined &&
      Number.isFinite(status.contextWindow.maxTokens) &&
      status.contextWindow.maxTokens > 0
        ? status.contextWindow.maxTokens
        : undefined;

    // 1. Persist any fresh live quotas, pending drop/omission state, or model maxTokens (skipping
    //    redundant rewrites when structurally identical and recently written to avoid disk
    //    thrashing on 1Hz MCP polls). When an authoritative live rolling quota snapshot omits a
    //    sibling bucket (e.g. weekly-only subscriptions without a 5h limit), evict that stale
    //    sibling bucket from the scope cache instead of keeping it.
    if (
      effectiveLiveFiveHour ||
      effectiveLiveWeekly ||
      dropsCachedQuota ||
      pendingStateChanged ||
      (liveMaxTokens !== undefined && modelKey)
    ) {
      const mergedFiveHour = hasLiveRollingQuota
        ? (effectiveLiveFiveHour ??
          (preferCachedFiveHour || preserveCachedFiveHour ? validCachedFiveHour : undefined))
        : validCachedFiveHour;
      const mergedWeekly = hasLiveRollingQuota
        ? (effectiveLiveWeekly ??
          (preferCachedWeekly || preserveCachedWeekly ? validCachedWeekly : undefined))
        : validCachedWeekly;
      const nextFiveHourUpdatedAt = effectiveLiveFiveHour
        ? now
        : mergedFiveHour
          ? prevFiveHourUpdatedAt
          : undefined;
      const nextWeeklyUpdatedAt = effectiveLiveWeekly
        ? now
        : mergedWeekly
          ? prevWeeklyUpdatedAt
          : undefined;

      const mergedPair: CachedQuotaPair | undefined =
        mergedFiveHour || mergedWeekly
          ? {
              ...(mergedFiveHour ? { fiveHour: mergedFiveHour } : {}),
              ...(mergedWeekly ? { weekly: mergedWeekly } : {}),
              ...(nextFiveHourUpdatedAt !== undefined
                ? { fiveHourUpdatedAt: nextFiveHourUpdatedAt }
                : {}),
              ...(nextWeeklyUpdatedAt !== undefined
                ? { weeklyUpdatedAt: nextWeeklyUpdatedAt }
                : {}),
              ...(mergedFiveHour && nextFiveHourPendingDrop
                ? { fiveHourPendingDrop: nextFiveHourPendingDrop }
                : {}),
              ...(mergedWeekly && nextWeeklyPendingDrop
                ? { weeklyPendingDrop: nextWeeklyPendingDrop }
                : {}),
              ...(mergedFiveHour && nextFiveHourPendingOmission
                ? { fiveHourPendingOmission: nextFiveHourPendingOmission }
                : {}),
              ...(mergedWeekly && nextWeeklyPendingOmission
                ? { weeklyPendingOmission: nextWeeklyPendingOmission }
                : {}),
            }
          : undefined;

      const mergedQuotasByScope = upsertScopedQuotas(
        cached?.quotasByScope,
        quotaScopeKey,
        mergedPair,
        fallbackUpdatedAt,
      );

      const mergedMaxTokensByModel =
        liveMaxTokens !== undefined && modelKey
          ? upsertModelMaxTokens(cached?.maxTokensByModel, modelKey, liveMaxTokens)
          : cached?.maxTokensByModel;

      const preservedLegacyQuotas =
        quotaScopeKey === 'default'
          ? mergedPair
          : stampPairFallbackTimestamps(cached?.quotas, fallbackUpdatedAt);

      const recordToSave: StartupCacheRecord = {
        ...(preservedLegacyQuotas ? { quotas: preservedLegacyQuotas } : {}),
        ...(Object.keys(mergedQuotasByScope).length > 0
          ? { quotasByScope: mergedQuotasByScope }
          : {}),
        ...(mergedMaxTokensByModel && Object.keys(mergedMaxTokensByModel).length > 0
          ? { maxTokensByModel: mergedMaxTokensByModel }
          : {}),
      };

      const heartbeatIntervalMs = Math.min(MIN_HEARTBEAT_REWRITE_MS, ttlMs / 2);
      const needsLiveQuotaHeartbeat =
        (Boolean(effectiveLiveFiveHour) &&
          (prevFiveHourUpdatedAt === undefined ||
            now - prevFiveHourUpdatedAt >= heartbeatIntervalMs)) ||
        (Boolean(effectiveLiveWeekly) &&
          (prevWeeklyUpdatedAt === undefined || now - prevWeeklyUpdatedAt >= heartbeatIntervalMs));
      const shouldWrite =
        !cachedEntry ||
        !deepEqual(stripRecordTimestamps(cachedEntry.value), stripRecordTimestamps(recordToSave)) ||
        now - cachedEntry.createdAt >= heartbeatIntervalMs ||
        needsLiveQuotaHeartbeat;

      if (shouldWrite) {
        writeCache(STARTUP_CACHE_NAMESPACE, cacheKey, recordToSave, ttlMs, cacheOpts);
      }
    }

    if (!cached) {
      return status;
    }

    // 2. Hydrate missing Turn-0 quotas (or stale same-window lower-% / omitted sibling live
    //    quotas) from valid entries in the matching scope. Never resurrect an authoritatively
    //    omitted or explicitly disabled sibling bucket onto a live rolling quota snapshot.
    let nextQuotas = status.quotas;
    const hydratedFiveHour = hasLiveRollingQuota
      ? preferCachedFiveHour || preserveCachedFiveHour
        ? validCachedFiveHour
        : undefined
      : validCachedFiveHour;
    const hydratedWeekly = hasLiveRollingQuota
      ? preferCachedWeekly || preserveCachedWeekly
        ? validCachedWeekly
        : undefined
      : validCachedWeekly;

    if (hydratedFiveHour || hydratedWeekly) {
      nextQuotas = {
        ...(status.quotas ?? {}),
        ...(hydratedFiveHour ? { fiveHour: hydratedFiveHour } : {}),
        ...(hydratedWeekly ? { weekly: hydratedWeekly } : {}),
      };
    }

    // 3. Hydrate missing contextWindow.maxTokens for the active model
    let nextContextWindow = status.contextWindow;
    if (liveMaxTokens === undefined) {
      const cachedMaxTokens = lookupCachedMaxTokens(cached.maxTokensByModel, status);
      if (cachedMaxTokens !== undefined) {
        const existingCw = status.contextWindow;
        const existingMeta = getContextWindowMeta(existingCw);
        const staleZeroPct =
          existingCw?.usedTokens !== undefined &&
          existingCw.usedTokens > 0 &&
          existingCw.usedPercent === 0 &&
          (existingCw.remainingPercent === undefined ||
            existingCw.remainingPercent === 0 ||
            existingCw.remainingPercent === 100);
        const derivedCw = deriveContextWindow({
          usedTokens: existingCw?.usedTokens,
          maxTokens: cachedMaxTokens,
          usedPercent: staleZeroPct ? undefined : existingCw?.usedPercent,
          remainingPercent: staleZeroPct ? undefined : existingCw?.remainingPercent,
          usableThreshold: existingMeta?.usableThreshold,
          autoCompactTokenLimit: existingMeta?.autoCompactTokenLimit,
        });
        if (
          derivedCw &&
          !staleZeroPct &&
          existingMeta?.usableThreshold === undefined &&
          existingMeta?.autoCompactTokenLimit === undefined &&
          existingCw?.usablePercent !== undefined &&
          existingCw.usedPercent !== undefined
        ) {
          derivedCw.usablePercent = existingCw.usablePercent;
        }
        nextContextWindow = derivedCw;
      }
    }

    if (nextQuotas === status.quotas && nextContextWindow === status.contextWindow) {
      return status;
    }

    return {
      ...status,
      ...(nextQuotas !== undefined ? { quotas: nextQuotas } : {}),
      ...(nextContextWindow !== undefined ? { contextWindow: nextContextWindow } : {}),
    };
  } catch {
    return status;
  }
}
