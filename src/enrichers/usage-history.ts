import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { detectModelFamily } from '../adapters/shared.js';
import { expandHome } from '../config/defaults.js';
import type { HarnessId, NormalizedStatusContext, QuotaBucket } from '../core/types.js';
import { getDefaultCacheDir, hashCacheKey, isSecureCacheDir } from './cache.js';
import { getClaudeProfileHash } from './claude-settings.js';

export const USAGE_HISTORY_SUBDIR = 'usage-history';
export const USAGE_HISTORY_WINDOW_MS = 30 * 60_000;
export const FIVE_HOUR_WINDOW_MS = 5 * 3_600_000;
export const FIVE_HOUR_MIN_ELAPSED_MS = 10 * 60_000;
export const SEVEN_DAY_WINDOW_MS = 7 * 24 * 3_600_000;
export const WEEKLY_MIN_ELAPSED_MS = 24 * 3_600_000;
export const USAGE_HISTORY_MIN_SAMPLE_INTERVAL_MS = 15_000;
const MIN_ROLLING_SPAN_MS = 60_000;
const RESET_JITTER_TOLERANCE_MS = 120_000;
const MAX_FUTURE_SKEW_MS = 180_000;
const MAX_SAMPLES = 128;
const MAX_HISTORY_FILE_BYTES = 256 * 1024;
const SAFE_PROFILE_HASH_RE = /^[a-zA-Z0-9_-]{1,64}$/;

export interface UsageHistoryOptions {
  cacheDir?: string;
  claudeConfigDir?: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  now?: number;
  /** Optional pre-computed profile hash override. */
  profileHash?: string;
  /** Optional harness scope (e.g. `'claude'`, `'codex'`, `'agy'`, `'grok'`). */
  harnessId?: HarnessId;
  /** Optional harness profile name (e.g. Codex `config.profile`). */
  profile?: string;
  /** Optional account email (hashed via SHA-256; never written plaintext to filenames). */
  accountEmail?: string;
  /** Optional model-family or quota bucket scope (e.g. AGY `'gemini'` vs `'claude'`). */
  bucketScope?: string;
}

export interface UsageHistorySample {
  ts: number;
  usedPercent: number;
  resetsAt: number;
}

export interface FiveHourForecastResult {
  projectedUsedPercent?: number;
  limitEtaMs?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function resolveTimestampMs(value: number | string | undefined): number | undefined {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) {
      return undefined;
    }
    return value < 1_000_000_000_000 ? Math.round(value * 1_000) : Math.round(value);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) {
      return undefined;
    }
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const numeric = Number(trimmed);
      if (!Number.isFinite(numeric) || numeric <= 0) {
        return undefined;
      }
      return numeric < 1_000_000_000_000 ? Math.round(numeric * 1_000) : Math.round(numeric);
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : undefined;
  }
  return undefined;
}

function resolveHomeDir(env?: NodeJS.ProcessEnv, homeDir?: string): string {
  if (homeDir && homeDir.trim().length > 0) {
    return path.resolve(homeDir.trim());
  }
  const effectiveEnv = env ?? process.env;
  const envHome = effectiveEnv.HOME?.trim();
  if (envHome) {
    return path.resolve(envHome);
  }
  return path.resolve(os.homedir());
}

function resolveEnvScopedConfigDir(
  envVarName: 'CODEX_HOME' | 'GROK_HOME',
  defaultSubdir: string,
  options?: Pick<UsageHistoryOptions, 'env' | 'homeDir'>,
): string {
  const effectiveEnv = options?.env ?? process.env;
  const resolvedHome = resolveHomeDir(options?.env, options?.homeDir);
  const rawOverride =
    options?.env !== undefined || options?.homeDir === undefined
      ? effectiveEnv[envVarName]?.trim()
      : undefined;
  if (rawOverride) {
    return path.resolve(expandHome(rawOverride, resolvedHome));
  }
  return path.join(resolvedHome, defaultSubdir);
}

function resolveProfileHash(options?: UsageHistoryOptions): string {
  const explicitHash = options?.profileHash?.trim();
  if (explicitHash) {
    return SAFE_PROFILE_HASH_RE.test(explicitHash) ? explicitHash : hashCacheKey(explicitHash);
  }

  const harnessId = options?.harnessId;
  const profile = options?.profile?.trim().toLowerCase() || undefined;
  const accountEmail = options?.accountEmail?.trim().toLowerCase() || undefined;
  const bucketScope = options?.bucketScope?.trim().toLowerCase() || undefined;

  // Preserve exact backward-compatible filename for direct unscoped calls and default Claude
  // profiles without account/profile/bucket differentiation.
  if (
    (!harnessId || harnessId === 'claude') &&
    profile === undefined &&
    accountEmail === undefined &&
    bucketScope === undefined
  ) {
    return getClaudeProfileHash({
      env: options?.env,
      homeDir: options?.homeDir,
      claudeConfigDir: options?.claudeConfigDir,
    });
  }

  const effectiveHarness = harnessId ?? 'claude';
  const parts: string[] = [`harness:${effectiveHarness}`];

  if (effectiveHarness === 'claude') {
    parts.push(
      `config:${getClaudeProfileHash({
        env: options?.env,
        homeDir: options?.homeDir,
        claudeConfigDir: options?.claudeConfigDir,
      })}`,
    );
  } else if (effectiveHarness === 'codex') {
    parts.push(
      `config:${hashCacheKey(resolveEnvScopedConfigDir('CODEX_HOME', '.codex', options))}`,
    );
  } else if (effectiveHarness === 'grok') {
    parts.push(`config:${hashCacheKey(resolveEnvScopedConfigDir('GROK_HOME', '.grok', options))}`);
  } else {
    parts.push(`home:${hashCacheKey(resolveHomeDir(options?.env, options?.homeDir))}`);
  }

  if (profile) {
    parts.push(`profile:${profile}`);
  }
  if (accountEmail) {
    parts.push(`account:${hashCacheKey(accountEmail)}`);
  }
  if (bucketScope) {
    parts.push(`bucket:${bucketScope}`);
  }

  return hashCacheKey(parts.join('|'));
}

function resolveStatusBucketScope(
  status: Pick<NormalizedStatusContext, 'harness' | 'model' | 'quotas'>,
): string | undefined {
  if (status.harness.id === 'claude') {
    return undefined;
  }
  const bucketLabel = status.quotas?.fiveHour?.label?.trim().toLowerCase();
  const nonGenericLabel = bucketLabel && bucketLabel !== '5h' ? bucketLabel : undefined;

  if (status.harness.id === 'agy') {
    const modelText = [status.model?.id, status.model?.displayName].filter(Boolean).join(' ');
    return (
      detectModelFamily(modelText) ??
      detectModelFamily(status.quotas?.fiveHour?.label) ??
      nonGenericLabel
    );
  }

  return nonGenericLabel;
}

/**
 * Derive a deterministic, privacy-safe 24-hex-character history profile hash scoped by
 * harness, profile/config directory, account email (hashed), and model family / quota bucket.
 */
export function getUsageHistoryProfileHash(
  status: Pick<NormalizedStatusContext, 'harness' | 'model' | 'quotas'>,
  options?: Pick<UsageHistoryOptions, 'claudeConfigDir' | 'env' | 'homeDir'>,
): string {
  return resolveProfileHash({
    ...options,
    harnessId: status.harness.id,
    profile: status.harness.profile,
    accountEmail: status.harness.accountEmail,
    bucketScope: resolveStatusBucketScope(status),
  });
}

function resolveHistoryFilePath(options?: UsageHistoryOptions): string {
  const baseDir =
    options?.cacheDir && options.cacheDir.trim().length > 0
      ? path.resolve(options.cacheDir.trim())
      : getDefaultCacheDir(options?.env ?? process.env);
  const profileHash = resolveProfileHash(options);
  return path.join(baseDir, USAGE_HISTORY_SUBDIR, `session-usage-history-${profileHash}.json`);
}

/**
 * Expose the resolved per-profile rolling usage history file path.
 */
export function getUsageHistoryFilePath(options?: UsageHistoryOptions): string {
  return resolveHistoryFilePath(options);
}

function readUsageHistorySamples(filePath: string): UsageHistorySample[] {
  try {
    const dir = path.dirname(filePath);
    if (!isSecureCacheDir(dir, { requirePrivateMode: false })) {
      return [];
    }
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_HISTORY_FILE_BYTES) {
      return [];
    }
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    const list = Array.isArray(parsed)
      ? parsed
      : isRecord(parsed) && Array.isArray(parsed.samples)
        ? parsed.samples
        : [];

    const samples: UsageHistorySample[] = [];
    for (const entry of list) {
      if (!isRecord(entry)) {
        continue;
      }
      const ts = typeof entry.ts === 'number' ? entry.ts : Number.NaN;
      const usedPercent = typeof entry.usedPercent === 'number' ? entry.usedPercent : Number.NaN;
      const resetsAt = typeof entry.resetsAt === 'number' ? entry.resetsAt : Number.NaN;
      if (
        Number.isFinite(ts) &&
        ts > 0 &&
        Number.isFinite(usedPercent) &&
        usedPercent >= 0 &&
        Number.isFinite(resetsAt) &&
        resetsAt > 0
      ) {
        samples.push({ ts, usedPercent, resetsAt });
      }
    }
    return samples;
  } catch {
    return [];
  }
}

function writeUsageHistorySamplesAtomic(filePath: string, samples: UsageHistorySample[]): void {
  const dir = path.dirname(filePath);
  const rand = crypto.randomBytes(6).toString('hex');
  const tmpPath = path.join(dir, `.session-usage-history.${process.pid}.${rand}.tmp`);

  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') {
      try {
        const dirStat = fs.lstatSync(dir);
        if (dirStat.isDirectory() && !dirStat.isSymbolicLink() && (dirStat.mode & 0o077) !== 0) {
          fs.chmodSync(dir, 0o700);
        }
      } catch {
        // ignore chmod errors
      }
    }
    if (!isSecureCacheDir(dir, { requirePrivateMode: false })) {
      return;
    }
    try {
      const existing = fs.lstatSync(filePath);
      if (existing.isSymbolicLink() || existing.isDirectory()) {
        return;
      }
    } catch {
      // target does not exist yet
    }

    fs.writeFileSync(tmpPath, JSON.stringify({ samples }), {
      encoding: 'utf8',
      mode: 0o600,
      flag: 'wx',
    });
    fs.renameSync(tmpPath, filePath);
  } catch {
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
    } catch {
      // ignore cleanup failures
    }
  }
}

/**
 * Record the current 5-hour quota sample into the profile's 30-minute rolling history
 * (`<cacheDir>/usage-history/session-usage-history-<hash>.json`) and compute end-of-block
 * projected utilization and time-to-limit ETA.
 *
 * Forecast rules:
 * - Requires the 5-hour block to be at least 10 minutes old.
 * - Omits forecast and ETA when `usedPercent >= 100`.
 * - Omits `limitEtaMs` when the projected limit occurs at or after the block reset.
 */
export function recordAndForecastFiveHourBlock(
  fiveHour: QuotaBucket | undefined,
  options?: UsageHistoryOptions,
): FiveHourForecastResult {
  try {
    if (!fiveHour || !Number.isFinite(fiveHour.usedPercent) || fiveHour.usedPercent < 0) {
      return {};
    }

    const now = options?.now ?? Date.now();
    if (!Number.isFinite(now)) {
      return {};
    }

    const resetsAtMs = resolveTimestampMs(fiveHour.resetsAt);
    if (resetsAtMs === undefined) {
      return {};
    }

    const windowMs =
      fiveHour.windowSeconds !== undefined &&
      Number.isFinite(fiveHour.windowSeconds) &&
      fiveHour.windowSeconds > 0
        ? fiveHour.windowSeconds * 1_000
        : FIVE_HOUR_WINDOW_MS;
    const remainingMs = resetsAtMs - now;
    if (remainingMs <= 0) {
      return {};
    }

    const elapsedMs = Math.max(0, windowMs - remainingMs);
    const filePath = resolveHistoryFilePath(options);
    const prevSamples = readUsageHistorySamples(filePath);

    // Retain only samples belonging to the active 5h block within the rolling 30m window.
    const retained = prevSamples
      .filter(
        (sample) =>
          Math.abs(sample.resetsAt - resetsAtMs) <= RESET_JITTER_TOLERANCE_MS &&
          sample.ts >= now - USAGE_HISTORY_WINDOW_MS &&
          sample.ts <= now + MAX_FUTURE_SKEW_MS,
      )
      .sort((a, b) => a.ts - b.ts);

    let lastPastIdx = -1;
    for (let i = retained.length - 1; i >= 0; i -= 1) {
      if (retained[i]!.ts <= now) {
        lastPastIdx = i;
        break;
      }
    }
    const latestPast = lastPastIdx >= 0 ? retained[lastPastIdx] : undefined;

    // Throttle sample appends to at most once per `USAGE_HISTORY_MIN_SAMPLE_INTERVAL_MS` so
    // 1 Hz polling or active streaming bursts never evict the 30-minute rolling window or churn disk.
    // Forecasts still compute against live `fiveHour.usedPercent` and `now` on every call.
    let nextSamples = retained;
    let samplesChanged = retained.length !== prevSamples.length;

    if (latestPast === undefined) {
      nextSamples = [
        ...retained,
        { ts: now, usedPercent: fiveHour.usedPercent, resetsAt: resetsAtMs },
      ].sort((a, b) => a.ts - b.ts);
      samplesChanged = true;
    } else if (now === latestPast.ts) {
      if (latestPast.usedPercent !== fiveHour.usedPercent || latestPast.resetsAt !== resetsAtMs) {
        nextSamples = retained.map((sample, idx) =>
          idx === lastPastIdx
            ? { ts: now, usedPercent: fiveHour.usedPercent, resetsAt: resetsAtMs }
            : sample,
        );
        samplesChanged = true;
      }
    } else if (now - latestPast.ts >= USAGE_HISTORY_MIN_SAMPLE_INTERVAL_MS) {
      nextSamples = [
        ...retained,
        { ts: now, usedPercent: fiveHour.usedPercent, resetsAt: resetsAtMs },
      ].sort((a, b) => a.ts - b.ts);
      samplesChanged = true;
    }

    if (nextSamples.length > MAX_SAMPLES) {
      nextSamples = nextSamples.slice(-MAX_SAMPLES);
      samplesChanged = true;
    }

    if (samplesChanged) {
      writeUsageHistorySamplesAtomic(filePath, nextSamples);
    }

    if (fiveHour.usedPercent >= 100 || elapsedMs < FIVE_HOUR_MIN_ELAPSED_MS) {
      return {};
    }

    const pastSamples = nextSamples.filter((sample) => sample.ts <= now);
    const oldest = pastSamples[0];
    const spanMs = oldest ? now - oldest.ts : 0;
    const deltaPct = oldest ? fiveHour.usedPercent - oldest.usedPercent : 0;

    let ratePctPerMs: number;
    if (spanMs >= MIN_ROLLING_SPAN_MS && deltaPct >= 0) {
      ratePctPerMs = deltaPct / spanMs;
    } else {
      ratePctPerMs = fiveHour.usedPercent / elapsedMs;
    }

    const projectedUsedPercent =
      Math.round((fiveHour.usedPercent + ratePctPerMs * remainingMs) * 10) / 10;

    let limitEtaMs: number | undefined;
    if (ratePctPerMs > 0) {
      const rawEtaMs = (100 - fiveHour.usedPercent) / ratePctPerMs;
      if (Number.isFinite(rawEtaMs) && rawEtaMs > 0 && rawEtaMs < remainingMs) {
        limitEtaMs = Math.round(rawEtaMs);
      }
    }

    return {
      projectedUsedPercent,
      ...(limitEtaMs !== undefined ? { limitEtaMs } : {}),
    };
  } catch {
    return {};
  }
}

/**
 * Compute time-to-limit ETA in milliseconds for a 7-day weekly quota bucket.
 *
 * Requires at least 24 hours elapsed in the weekly window; returns `undefined` when
 * utilization is `<= 0` or `>= 100`, or when the projected limit falls at or after reset.
 */
export function computeWeeklyLimitEtaMs(
  bucket: QuotaBucket | undefined,
  now: number = Date.now(),
): number | undefined {
  if (
    !bucket ||
    !Number.isFinite(bucket.usedPercent) ||
    bucket.usedPercent <= 0 ||
    bucket.usedPercent >= 100 ||
    !Number.isFinite(now)
  ) {
    return undefined;
  }

  const resetsAtMs = resolveTimestampMs(bucket.resetsAt);
  if (resetsAtMs === undefined) {
    return undefined;
  }

  const windowMs =
    bucket.windowSeconds !== undefined &&
    Number.isFinite(bucket.windowSeconds) &&
    bucket.windowSeconds > 0
      ? bucket.windowSeconds * 1_000
      : SEVEN_DAY_WINDOW_MS;
  const remainingMs = resetsAtMs - now;
  if (remainingMs <= 0) {
    return undefined;
  }

  const elapsedMs = windowMs - remainingMs;
  if (elapsedMs < WEEKLY_MIN_ELAPSED_MS) {
    return undefined;
  }

  const ratePctPerMs = bucket.usedPercent / elapsedMs;
  if (ratePctPerMs <= 0) {
    return undefined;
  }

  const etaMs = (100 - bucket.usedPercent) / ratePctPerMs;
  if (!Number.isFinite(etaMs) || etaMs <= 0 || etaMs >= remainingMs) {
    return undefined;
  }

  return Math.round(etaMs);
}
