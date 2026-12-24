import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { expandHome } from '../config/defaults.js';
import type { NormalizedStatusContext, QuotaBucket, TokenSpeedInfo } from '../core/types.js';
import { attachSpeedBatches, type SpeedBatch } from '../core/throughput.js';
import { readCache, writeCache } from './cache.js';

const execFileAsync = promisify(execFile);

export const GROK_USAGE_CACHE_TTL_S = 60;
export const GROK_ERROR_RETRY_BACKOFF_S = 60;
export const GROK_INFLIGHT_LOCK_TTL_S = 15;
export const GROK_SHORT_CYCLE_THRESHOLD_MS = 6 * 3_600_000;
export const GROK_DEFAULT_FETCH_TIMEOUT_MS = 8_500;
const GROK_CLI_SUBPROCESS_GUARD_ENV = 'XSTATUSLINE_GROK_USAGE_SUBPROCESS';
const GROK_INFLIGHT_LOCK_FILENAME = '.usage-fetch.lock';
const GROK_LOCK_MAX_FUTURE_SKEW_S = 60;

export const GROK_SPEED_CACHE_NAMESPACE = 'grok-speed';
export const GROK_SPEED_CACHE_TTL_MS = 10 * 60 * 1_000;
export const GROK_CLOCK_CACHE_NAMESPACE = 'grok-clock';
export const GROK_CLOCK_CACHE_TTL_MS = 24 * 60 * 60 * 1_000;
export const GROK_TURNS_CACHE_NAMESPACE = 'grok-turns';
export const GROK_TURNS_CACHE_TTL_MS = 24 * 60 * 60 * 1_000;
const GROK_TURNS_CACHE_VERSION = 1;
const GROK_PROMPT_HISTORY_MAX_BYTES = 4 * 1024 * 1024;
const GROK_COMPACTIONS_MAX_BYTES = 1024 * 1024;
const GROK_SESSION_TALLY_MAX_BYTES = 64 * 1024;
const GROK_MIN_COMPACTION_BASELINE_TOKENS = 1_000;
const GROK_COMPACTION_DROP_RATIO = 0.4; // >40% context drop
const GROK_GLITCH_MIN_RETAIN_RATIO = 0.01; // ignore <1% transient/side-call glitches
const GROK_GLITCH_MAX_TOKENS = 2_000; // cap glitch ceiling so 900k-2M post-compaction turns (e.g. 5k-8k) aren't dismissed as glitches
const GROK_LOCAL_SLASH_COMMAND_RE = /^\/[a-zA-Z][a-zA-Z0-9_-]*(?:\s|$)/;
const GROK_CLOCK_HEARTBEAT_MS = 5 * 60 * 1_000;
const GROK_CLOCK_DRIFT_REWRITE_MS = 500;
const GROK_CLOCK_CACHE_VERSION = 1;
const GROK_SPEED_CACHE_VERSION = 2;
const GROK_SPEED_EMA_ALPHA = 0.4;
const GROK_SPEED_MIN_DELTA_MS = 500;
const GROK_SPEED_MAX_DELTA_MS = 300_000;
const GROK_SPEED_MAX_TURN_DELTA_MS = 30 * 60 * 1_000;
const GROK_SPEED_ENDED_TURN_GRACE_MS = 15_000;
const GROK_SPEED_SHORT_SESSION_MAX_MS = 120_000;
const GROK_SPEED_MAX_ESTIMATE_OUT_TPS = 500;
const GROK_SPEED_MAX_PLAUSIBLE_OUT_TPS = 1_500;

export interface GrokUsageCachePayload {
  fetched_at?: number;
  attempted_at?: number;
  used_pct?: number;
  cycle_end?: string;
  period?: string;
  plan?: string;
  od_used?: number;
  od_limit?: number;
  source?: 'cli';
  error?: string;
}

export type GrokCliRunner = (
  binaryPath: string,
  args: string[],
  options: { timeoutMs: number; env: NodeJS.ProcessEnv },
) => Promise<{ stdout: string; stderr?: string; exitCode: number }>;

export interface GrokUsageEnrichOptions {
  /** Override Grok home directory (default `$GROK_HOME` or `~/.grok`). */
  grokHomeDir?: string;
  /** Override user home directory when resolving `~/.grok` (ignores `$GROK_HOME`). */
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  now?: number;
  /** Allow inline quota refresh when cache is missing, error-only (past backoff), or on `refresh_interval`. */
  allowNetwork?: boolean;
  /** Allow invoking the official `grok usage --json` CLI when available (defaults to `true`). */
  allowCli?: boolean;
  /** CLI fetch timeout budget in milliseconds (default 8500ms, safely under Grok CLI's 10s limit). */
  timeoutMs?: number;
  /** Injectable CLI runner for deterministic unit testing of `grok usage --json`. */
  cliRunner?: GrokCliRunner;
}

export interface GrokSpeedEnrichOptions {
  toolIntervals?: readonly [number, number][];
  cacheDir?: string;
  now?: number;
  alpha?: number;
  minDeltaMs?: number;
  maxDeltaMs?: number;
}

interface GrokSpeedCacheEntry {
  model?: string;
  batches?: SpeedBatch[];
  v?: number;
  ts: number;
  lastBurstTs?: number;
  lastTokenChangeTs?: number;
  outputTokens: number;
  inputTokens: number;
  activeTurnStartedAtMs?: number;
  activePromptId?: string;
  endedTurnStartedAtMs?: number;
  endedTurnAtMs?: number;
  apiDurationMs?: number;
  lastOutputTokPerSec?: number;
  lastInputTokPerSec?: number;
  lastTotalTokPerSec?: number;
  isEstimate?: boolean;
}

interface ReadUsageCacheResult {
  cache: GrokUsageCachePayload | null;
  exists: boolean;
  attemptAgeSec: number;
  dataAgeSec: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asTrimmedString(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  return undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function makeTimeoutError(): Error {
  const err = new Error('The operation was aborted due to timeout');
  err.name = 'TimeoutError';
  return err;
}

/**
 * Resolve the Grok CLI home directory, honoring `options.grokHomeDir`, `$GROK_HOME`
 * (when `options.homeDir` is not overridden), or `<home>/.grok`.
 */
export function resolveGrokHomeDir(options?: {
  grokHomeDir?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}): string {
  const home = options?.homeDir ? path.resolve(options.homeDir) : os.homedir();
  if (options?.grokHomeDir && options.grokHomeDir.trim().length > 0) {
    return path.resolve(expandHome(options.grokHomeDir.trim(), home));
  }
  const env = options?.env ?? process.env;
  if (!options?.homeDir) {
    const envGrokHome = env.GROK_HOME?.trim();
    if (envGrokHome) {
      return path.resolve(expandHome(envGrokHome, home));
    }
  }
  return path.join(home, '.grok');
}

function isNetworkAllowed(options?: GrokUsageEnrichOptions): boolean {
  if (options?.allowNetwork !== undefined) {
    return options.allowNetwork;
  }
  const env = options?.env ?? process.env;
  const flag = env.XSTATUSLINE_NO_NETWORK?.trim().toLowerCase();
  if (flag === '1' || flag === 'true' || flag === 'yes') {
    return false;
  }
  return true;
}

function extractGrokTrigger(rawPayload: unknown): 'state' | 'refresh_interval' {
  if (isRecord(rawPayload) && rawPayload.trigger === 'refresh_interval') {
    return 'refresh_interval';
  }
  return 'state';
}

function isExecutableFile(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) {
      return false;
    }
    if (process.platform !== 'win32') {
      fs.accessSync(filePath, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function resolveGrokBinary(grokHomeDir: string, options?: GrokUsageEnrichOptions): string | null {
  const env = options?.env ?? process.env;
  const home = options?.homeDir ? path.resolve(options.homeDir) : os.homedir();
  const isWindows = process.platform === 'win32';
  const extensions = isWindows
    ? (env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
    : [''];

  // 1. Prefer `grok` from PATH so user proxy wrappers (e.g. ~/.local/bin/grok) apply cleanly.
  const pathValue = env.PATH ?? '';
  if (pathValue) {
    for (const dir of pathValue.split(path.delimiter)) {
      if (!dir) continue;
      for (const ext of extensions) {
        const candidate = path.join(dir, `grok${ext}`);
        if (isExecutableFile(candidate)) {
          return candidate;
        }
      }
    }
  }

  // 2. Fallback to standard Grok CLI install locations even under stripped PATH.
  const fallbackDirs = [path.join(grokHomeDir, 'bin'), path.join(home, '.local', 'bin')];
  for (const dir of fallbackDirs) {
    for (const ext of extensions) {
      const candidate = path.join(dir, `grok${ext}`);
      if (isExecutableFile(candidate)) {
        return candidate;
      }
    }
  }

  return null;
}

async function defaultGrokCliRunner(
  binaryPath: string,
  args: string[],
  options: { timeoutMs: number; env: NodeJS.ProcessEnv },
): Promise<{ stdout: string; stderr?: string; exitCode: number }> {
  try {
    const { stdout, stderr } = await execFileAsync(binaryPath, args, {
      timeout: options.timeoutMs,
      maxBuffer: 256 * 1024,
      env: options.env,
      windowsHide: true,
    });
    return { stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), exitCode: 0 };
  } catch (error) {
    if (isRecord(error)) {
      const killed = error.killed === true;
      const signal = typeof error.signal === 'string' ? error.signal : undefined;
      const code = error.code;
      if (killed || signal === 'SIGTERM' || signal === 'SIGKILL' || code === 'ETIMEDOUT') {
        throw makeTimeoutError();
      }
      if (typeof code === 'number') {
        return {
          stdout: typeof error.stdout === 'string' ? error.stdout : '',
          stderr: typeof error.stderr === 'string' ? error.stderr : '',
          exitCode: code,
        };
      }
    }
    throw error;
  }
}

function normalizeIsoTimestamp(value: unknown): string | undefined {
  const str = asTrimmedString(value);
  if (str) {
    return str;
  }
  const num = asNumber(value);
  if (num !== undefined && num > 0) {
    const ms = num < 1_000_000_000_000 ? num * 1_000 : num;
    const d = new Date(ms);
    if (Number.isFinite(d.getTime())) {
      return d.toISOString();
    }
  }
  return undefined;
}

/**
 * Parse stdout from `grok usage --json` into the shared `.usage-cache.json` schema.
 */
export function parseGrokCliUsageResponse(
  rawStdout: string,
  nowMs: number,
): GrokUsageCachePayload | null {
  const trimmed = rawStdout.trim();
  if (!trimmed) {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    const firstBrace = trimmed.indexOf('{');
    const lastBrace = trimmed.lastIndexOf('}');
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      try {
        parsed = JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
      } catch {
        return null;
      }
    } else {
      return null;
    }
  }

  if (!isRecord(parsed)) {
    return null;
  }

  const statusVal = asTrimmedString(parsed.status);
  const rawUsedPct =
    asNumber(parsed.usedPercent) ??
    asNumber(parsed.used_pct) ??
    asNumber(parsed.creditUsagePercent);

  if (statusVal && statusVal.toLowerCase() !== 'ok' && rawUsedPct === undefined) {
    return null;
  }

  const usedPct = rawUsedPct !== undefined ? round1(Math.max(0, rawUsedPct)) : undefined;
  const cycleEnd =
    normalizeIsoTimestamp(parsed.resetsAt) ??
    normalizeIsoTimestamp(parsed.resets_at) ??
    normalizeIsoTimestamp(parsed.cycle_end);
  const period = asTrimmedString(parsed.period);
  const plan = asTrimmedString(parsed.plan);

  let odUsed: number | undefined;
  let odLimit: number | undefined;
  if (isRecord(parsed.payAsYouGo)) {
    const usedCents = asNumber(parsed.payAsYouGo.usedCents);
    const capCents = asNumber(parsed.payAsYouGo.capCents) ?? asNumber(parsed.payAsYouGo.limitCents);
    if (usedCents !== undefined) {
      odUsed = round2(Math.max(0, usedCents) / 100);
    } else {
      const usedDollars = asNumber(parsed.payAsYouGo.used);
      if (usedDollars !== undefined) {
        odUsed = round2(Math.max(0, usedDollars));
      }
    }
    if (capCents !== undefined && capCents > 0) {
      odLimit = round2(capCents / 100);
    } else {
      const limitDollars = asNumber(parsed.payAsYouGo.limit);
      if (limitDollars !== undefined && limitDollars > 0) {
        odLimit = round2(limitDollars);
      }
    }
  }

  if (usedPct === undefined && cycleEnd === undefined) {
    return null;
  }

  const nowSec = nowMs / 1_000;
  return {
    fetched_at: nowSec,
    attempted_at: nowSec,
    ...(usedPct !== undefined ? { used_pct: usedPct } : {}),
    ...(cycleEnd !== undefined ? { cycle_end: cycleEnd } : {}),
    ...(period !== undefined ? { period } : {}),
    ...(plan !== undefined ? { plan } : {}),
    ...(odUsed !== undefined ? { od_used: odUsed } : {}),
    ...(odLimit !== undefined ? { od_limit: odLimit } : {}),
    source: 'cli',
  };
}

function readGrokUsageCache(cachePath: string, nowMs: number): ReadUsageCacheResult {
  try {
    const raw = fs.readFileSync(cachePath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || Object.keys(parsed).length === 0) {
      return {
        cache: null,
        exists: false,
        attemptAgeSec: Number.POSITIVE_INFINITY,
        dataAgeSec: Number.POSITIVE_INFINITY,
      };
    }

    const sourceRaw = asTrimmedString(parsed.source);
    const source: 'cli' | undefined = sourceRaw === 'cli' ? 'cli' : undefined;

    const cache: GrokUsageCachePayload = {
      ...(asNumber(parsed.fetched_at) !== undefined
        ? { fetched_at: asNumber(parsed.fetched_at) }
        : {}),
      ...(asNumber(parsed.attempted_at) !== undefined
        ? { attempted_at: asNumber(parsed.attempted_at) }
        : {}),
      ...(asNumber(parsed.used_pct) !== undefined ? { used_pct: asNumber(parsed.used_pct) } : {}),
      ...(asTrimmedString(parsed.cycle_end) !== undefined
        ? { cycle_end: asTrimmedString(parsed.cycle_end) }
        : {}),
      ...(asTrimmedString(parsed.period) !== undefined
        ? { period: asTrimmedString(parsed.period) }
        : {}),
      ...(asTrimmedString(parsed.plan) !== undefined ? { plan: asTrimmedString(parsed.plan) } : {}),
      ...(asNumber(parsed.od_used) !== undefined ? { od_used: asNumber(parsed.od_used) } : {}),
      ...(asNumber(parsed.od_limit) !== undefined ? { od_limit: asNumber(parsed.od_limit) } : {}),
      ...(source !== undefined ? { source } : {}),
      ...(asTrimmedString(parsed.error) !== undefined
        ? { error: asTrimmedString(parsed.error) }
        : {}),
    };

    const nowSec = nowMs / 1_000;
    const attemptTs = cache.attempted_at ?? cache.fetched_at;
    const attemptAgeSec =
      attemptTs !== undefined ? Math.max(0, nowSec - attemptTs) : Number.POSITIVE_INFINITY;
    const dataAgeSec =
      cache.fetched_at !== undefined
        ? Math.max(0, nowSec - cache.fetched_at)
        : Number.POSITIVE_INFINITY;

    return {
      cache,
      exists: true,
      attemptAgeSec,
      dataAgeSec,
    };
  } catch {
    return {
      cache: null,
      exists: false,
      attemptAgeSec: Number.POSITIVE_INFINITY,
      dataAgeSec: Number.POSITIVE_INFINITY,
    };
  }
}

function writeGrokUsageCacheAtomic(cachePath: string, payload: GrokUsageCachePayload): void {
  const dir = path.dirname(cachePath);
  const rand = crypto.randomBytes(4).toString('hex');
  const tmpPath = path.join(dir, `.usage-cache.${process.pid}.${rand}.tmp`);

  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(tmpPath, JSON.stringify(payload), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, cachePath);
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

function sanitizeErrorCode(error: unknown): string {
  const rawName =
    error instanceof Error
      ? error.name
      : isRecord(error) && typeof error.name === 'string'
        ? error.name
        : undefined;
  if (rawName) {
    const cleaned = rawName.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32);
    if (cleaned.length > 0) {
      return cleaned;
    }
  }
  return 'FetchError';
}

function buildErrorCachePayload(
  prevCache: GrokUsageCachePayload | null,
  nowMs: number,
  errorCode: string,
): GrokUsageCachePayload {
  const base: GrokUsageCachePayload = prevCache ? { ...prevCache } : {};
  delete base.error;
  return {
    ...base,
    attempted_at: nowMs / 1_000,
    error: errorCode,
  };
}

interface GrokFetchLockHandle {
  lockPath: string;
  token: string;
}

function acquireGrokFetchLock(
  grokHomeDir: string,
  nowMs: number,
): GrokFetchLockHandle | 'busy' | null {
  const lockPath = path.join(grokHomeDir, GROK_INFLIGHT_LOCK_FILENAME);
  const nowSec = nowMs / 1_000;
  const token = `${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  const payload = JSON.stringify({ pid: process.pid, started_at: nowSec, token });

  const tryCreate = (): 'acquired' | 'exists' | 'error' => {
    try {
      fs.mkdirSync(grokHomeDir, { recursive: true });
      fs.writeFileSync(lockPath, payload, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      return 'acquired';
    } catch (error) {
      if (isRecord(error) && error.code === 'EEXIST') {
        return 'exists';
      }
      return 'error';
    }
  };

  const first = tryCreate();
  if (first === 'acquired') {
    return { lockPath, token };
  }
  if (first === 'error') {
    return null;
  }

  try {
    const raw = fs.readFileSync(lockPath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (isRecord(parsed)) {
      const startedAt = asNumber(parsed.started_at);
      if (
        startedAt !== undefined &&
        nowSec - startedAt >= -GROK_LOCK_MAX_FUTURE_SKEW_S &&
        nowSec - startedAt < GROK_INFLIGHT_LOCK_TTL_S
      ) {
        return 'busy';
      }
    }
  } catch {
    // Malformed or vanished lockfile — reclaim below.
  }

  try {
    fs.unlinkSync(lockPath);
  } catch {
    // Another process may have already removed/replaced it.
  }

  const retry = tryCreate();
  if (retry === 'acquired') {
    return { lockPath, token };
  }
  if (retry === 'exists') {
    return 'busy';
  }
  return null;
}

function releaseGrokFetchLock(handle: GrokFetchLockHandle | null): void {
  if (!handle) {
    return;
  }
  try {
    const raw = fs.readFileSync(handle.lockPath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (isRecord(parsed) && parsed.token === handle.token) {
      fs.unlinkSync(handle.lockPath);
    }
  } catch {
    // Already removed or replaced.
  }
}

async function fetchAndUpdateGrokUsageCache(
  grokHomeDir: string,
  cachePath: string,
  prevCache: GrokUsageCachePayload | null,
  nowMs: number,
  options?: GrokUsageEnrichOptions,
): Promise<GrokUsageCachePayload | null> {
  const env = options?.env ?? process.env;
  const totalTimeoutMs = Math.max(100, options?.timeoutMs ?? GROK_DEFAULT_FETCH_TIMEOUT_MS);

  const shouldTryCli =
    options?.cliRunner !== undefined
      ? options?.allowCli !== false
      : options?.allowCli !== false && env[GROK_CLI_SUBPROCESS_GUARD_ENV] !== '1';

  let cliAttempted = false;
  let cliErrorCode: string | undefined;

  if (shouldTryCli) {
    const grokBin = options?.cliRunner ? 'grok' : resolveGrokBinary(grokHomeDir, options);
    if (grokBin) {
      const lock = acquireGrokFetchLock(grokHomeDir, nowMs);
      if (lock === 'busy') {
        return prevCache;
      }
      cliAttempted = true;
      const runner = options?.cliRunner ?? defaultGrokCliRunner;

      try {
        const childEnv: NodeJS.ProcessEnv = {
          ...env,
          [GROK_CLI_SUBPROCESS_GUARD_ENV]: '1',
        };
        const res = await runner(grokBin, ['usage', '--json'], {
          timeoutMs: totalTimeoutMs,
          env: childEnv,
        });
        if (res.exitCode === 0) {
          const parsedCli = parseGrokCliUsageResponse(res.stdout, nowMs);
          if (parsedCli) {
            writeGrokUsageCacheAtomic(cachePath, parsedCli);
            return parsedCli;
          }
          cliErrorCode = 'CLI_ParseError';
        } else {
          cliErrorCode = `CLI_EXIT_${res.exitCode}`;
        }
      } catch (error) {
        cliErrorCode = sanitizeErrorCode(error);
      } finally {
        releaseGrokFetchLock(lock);
      }
    }
  }

  if (cliAttempted && cliErrorCode) {
    const errorPayload = buildErrorCachePayload(prevCache, nowMs, cliErrorCode);
    writeGrokUsageCacheAtomic(cachePath, errorPayload);
    return errorPayload;
  }

  return prevCache;
}

function parseCycleEndMs(cycleEnd: string | undefined): number | undefined {
  const trimmed = asTrimmedString(cycleEnd);
  if (!trimmed) {
    return undefined;
  }
  const parsedMs = Date.parse(trimmed);
  return Number.isFinite(parsedMs) && parsedMs > 0 ? parsedMs : undefined;
}

function isShortCyclePeriod(period: string | undefined): boolean | undefined {
  if (!period) {
    return undefined;
  }
  const normalized = period.trim().toLowerCase();
  if (!normalized) {
    return undefined;
  }
  if (/^(?:5h|five[_-]?hour|hourly|short)$/.test(normalized)) {
    return true;
  }
  return false;
}

/**
 * Map a cached `.usage-cache.json` payload into `NormalizedStatusContext['quotas']`,
 * routing short cycles (explicit `5h`/`hourly`/`short` or `<= 6h` remaining) to `fiveHour`
 * and longer cycles to `weekly` without overwriting existing buckets, and attaching any
 * positive pay-as-you-go usage or cap under `extra['on-demand']`.
 */
function buildGrokQuotasFromCache(
  cache: GrokUsageCachePayload | null,
  nowMs: number,
  existingQuotas?: NormalizedStatusContext['quotas'],
): NormalizedStatusContext['quotas'] {
  if (!cache) {
    return existingQuotas;
  }

  const usedPct = asNumber(cache.used_pct);
  const resetsAt = parseCycleEndMs(cache.cycle_end);

  let fiveHour: QuotaBucket | undefined = existingQuotas?.fiveHour;
  let weekly: QuotaBucket | undefined = existingQuotas?.weekly;
  let changed = false;

  if (usedPct !== undefined) {
    const usedPercent = Math.max(0, usedPct);
    const remainingPercent = clamp(round1(100 - usedPercent), 0, 100);
    const bucket: QuotaBucket = {
      label: 'plan',
      usedPercent,
      remainingPercent,
      ...(resetsAt !== undefined ? { resetsAt } : {}),
    };

    const explicitShort = isShortCyclePeriod(cache.period);
    const remainingMs = resetsAt !== undefined ? resetsAt - nowMs : undefined;
    const fetchRemainingMs =
      resetsAt !== undefined && cache.fetched_at !== undefined
        ? resetsAt - cache.fetched_at * 1_000
        : undefined;
    const effectiveRemainingMs =
      remainingMs !== undefined && remainingMs >= 0
        ? remainingMs
        : fetchRemainingMs !== undefined && fetchRemainingMs >= 0
          ? fetchRemainingMs
          : undefined;
    const isShortCycle =
      explicitShort !== undefined
        ? explicitShort
        : effectiveRemainingMs !== undefined &&
          effectiveRemainingMs <= GROK_SHORT_CYCLE_THRESHOLD_MS;

    if (isShortCycle) {
      if (!fiveHour) {
        fiveHour = bucket;
        changed = true;
      }
    } else if (!weekly) {
      weekly = bucket;
      changed = true;
    }
  }

  let extra: Record<string, QuotaBucket> | undefined = existingQuotas?.extra
    ? { ...existingQuotas.extra }
    : undefined;

  const odUsed = asNumber(cache.od_used);
  const odLimit = asNumber(cache.od_limit);
  const hasOdUsed = odUsed !== undefined && odUsed > 0;
  const hasOdLimit = odLimit !== undefined && odLimit > 0;
  if (hasOdUsed || hasOdLimit) {
    const effectiveOdUsed = round2(Math.max(0, odUsed ?? 0));
    let odBucket: QuotaBucket;
    if (hasOdLimit) {
      const normalizedLimit = round2(odLimit);
      const odUsedPercent = Math.max(0, round1((effectiveOdUsed / normalizedLimit) * 100));
      odBucket = {
        label: 'on-demand',
        usedPercent: odUsedPercent,
        remainingPercent: clamp(round1(100 - odUsedPercent), 0, 100),
        remainingAmount: round2(Math.max(0, normalizedLimit - effectiveOdUsed)),
        usedUsd: effectiveOdUsed,
        limitUsd: normalizedLimit,
        currency: 'USD',
        period: 'on-demand',
        ...(resetsAt !== undefined ? { resetsAt } : {}),
      };
    } else {
      odBucket = {
        label: 'on-demand',
        usedPercent: 0,
        usedUsd: effectiveOdUsed,
        currency: 'USD',
        period: 'on-demand',
        ...(resetsAt !== undefined ? { resetsAt } : {}),
      };
    }

    extra = { ...(extra ?? {}), 'on-demand': odBucket };
    changed = true;
  }

  if (!changed) {
    return existingQuotas;
  }

  return {
    ...existingQuotas,
    ...(fiveHour ? { fiveHour } : {}),
    ...(weekly ? { weekly } : {}),
    ...(extra ? { extra } : {}),
  };
}

/**
 * Enrich a Grok `NormalizedStatusContext` with plan quota telemetry from
 * `~/.grok/.usage-cache.json` (honoring `GROK_HOME` or `options.grokHomeDir`).
 *
 * Refresh policy:
 * - Fast path (~0.1ms): reads local `.usage-cache.json` only on `trigger === 'state'`
 *   whenever usable quota data (`used_pct`) is already cached.
 * - Inline refresh (max 8.5s total budget, swallowing all errors cleanly) ONLY when
 *   network is allowed, not within `GROK_ERROR_RETRY_BACKOFF_S` (60s) of a failed attempt,
 *   AND either:
 *   - `trigger === 'refresh_interval'` (skipping redundant multi-window refreshes if fresh
 *     usable data was fetched within `GROK_USAGE_CACHE_TTL_S - 5` seconds),
 *   - the cache file is missing, or
 *   - the cache file only contains an error (no `used_pct`) older than 60s.
 * - Exclusively invokes the official `grok usage --json` CLI (never reads `~/.grok/auth.json`
 *   or calls internal billing endpoints directly).
 */
export async function enrichGrokUsage(
  status: NormalizedStatusContext,
  options?: GrokUsageEnrichOptions,
): Promise<NormalizedStatusContext> {
  if (status.harness.id !== 'grok') {
    return status;
  }

  try {
    const nowMs = options?.now ?? Date.now();
    const grokHomeDir = resolveGrokHomeDir(options);
    const cachePath = path.join(grokHomeDir, '.usage-cache.json');

    const readResult = readGrokUsageCache(cachePath, nowMs);
    let effectiveCache = readResult.cache;

    const trigger = extractGrokTrigger(status.rawPayload);
    const hasUsableData = readResult.cache?.used_pct !== undefined;
    const parsedCycleEndMs = parseCycleEndMs(readResult.cache?.cycle_end);
    const fetchedAtMs =
      readResult.cache?.fetched_at !== undefined ? readResult.cache.fetched_at * 1_000 : undefined;
    const isCycleExpiredUnrefreshed =
      parsedCycleEndMs !== undefined &&
      parsedCycleEndMs <= nowMs &&
      (fetchedAtMs === undefined || fetchedAtMs < parsedCycleEndMs);
    const isFreshUsableCache =
      hasUsableData &&
      !isCycleExpiredUnrefreshed &&
      readResult.dataAgeSec < Math.max(0, GROK_USAGE_CACHE_TTL_S - 5);
    const isWithinErrorBackoff =
      readResult.exists &&
      Boolean(readResult.cache?.error) &&
      readResult.attemptAgeSec < GROK_ERROR_RETRY_BACKOFF_S;
    const shouldRetryErrorOnlyCache =
      readResult.exists && !hasUsableData && readResult.attemptAgeSec >= GROK_ERROR_RETRY_BACKOFF_S;
    const shouldRefreshInline =
      isNetworkAllowed(options) &&
      !isWithinErrorBackoff &&
      ((trigger === 'refresh_interval' && !isFreshUsableCache) ||
        !readResult.exists ||
        shouldRetryErrorOnlyCache);

    if (shouldRefreshInline) {
      effectiveCache = await fetchAndUpdateGrokUsageCache(
        grokHomeDir,
        cachePath,
        readResult.cache,
        nowMs,
        options,
      );
    }

    const quotas = buildGrokQuotasFromCache(effectiveCache, nowMs, status.quotas);
    const quotasChanged = Boolean(quotas && quotas !== status.quotas);
    const planTier = !status.harness.planTier ? asTrimmedString(effectiveCache?.plan) : undefined;

    if (!quotasChanged && !planTier) {
      return status;
    }

    return {
      ...status,
      ...(planTier ? { harness: { ...status.harness, planTier } } : {}),
      ...(quotasChanged && quotas ? { quotas } : {}),
    };
  } catch {
    return status;
  }
}

function isPlausibleOutputTokPerSec(value: number | undefined): value is number {
  return (
    value !== undefined &&
    Number.isFinite(value) &&
    value > 0 &&
    value <= GROK_SPEED_MAX_PLAUSIBLE_OUT_TPS
  );
}

function extractGrokTurnStartedAtMs(
  status: NormalizedStatusContext,
  now: number,
): number | undefined {
  if (isRecord(status.rawPayload) && isRecord(status.rawPayload.turn)) {
    if ('started_at_ms' in status.rawPayload.turn) {
      const rawStarted = asNumber(status.rawPayload.turn.started_at_ms);
      return rawStarted !== undefined && rawStarted > 0 ? Math.min(rawStarted, now) : undefined;
    }
  }
  const turnDur = status.session.turnDurationMs;
  if (turnDur !== undefined && Number.isFinite(turnDur) && turnDur >= 0) {
    return now - turnDur;
  }
  return undefined;
}

function estimateInitialGrokSpeed(
  status: NormalizedStatusContext,
  outputTokens: number,
  inputTokens: number,
  minDeltaMs: number,
  maxTurnDeltaMs: number,
): TokenSpeedInfo | undefined {
  const turnMs = status.session.turnDurationMs;
  if (turnMs !== undefined) {
    if (turnMs >= minDeltaMs && turnMs <= maxTurnDeltaMs) {
      const sec = turnMs / 1_000;
      const outputTokPerSec = round2(outputTokens / sec);
      if (outputTokPerSec > 0 && outputTokPerSec <= GROK_SPEED_MAX_ESTIMATE_OUT_TPS) {
        return {
          outputTokPerSec,
          inputTokPerSec: round2(inputTokens / sec),
          totalTokPerSec: round2((outputTokens + inputTokens) / sec),
          source: 'session-delta',
        };
      }
    }
    // Active turn is present, so never fall through to attach-relative `durationMs`.
    return undefined;
  }

  const durationMs = status.session.durationMs;
  if (
    durationMs !== undefined &&
    durationMs >= minDeltaMs &&
    durationMs <= GROK_SPEED_SHORT_SESSION_MAX_MS
  ) {
    const sec = durationMs / 1_000;
    const outputTokPerSec = round2(outputTokens / sec);
    if (outputTokPerSec > 0 && outputTokPerSec <= GROK_SPEED_MAX_ESTIMATE_OUT_TPS) {
      return {
        outputTokPerSec,
        inputTokPerSec: round2(inputTokens / sec),
        totalTokPerSec: round2((outputTokens + inputTokens) / sec),
        source: 'session-delta',
      };
    }
  }

  return undefined;
}

function toSpeedInfoFromCache(entry: GrokSpeedCacheEntry): TokenSpeedInfo | undefined {
  if (!isPlausibleOutputTokPerSec(entry.lastOutputTokPerSec)) {
    return undefined;
  }
  const speed: TokenSpeedInfo = {
    outputTokPerSec: round2(entry.lastOutputTokPerSec),
    ...(entry.lastInputTokPerSec !== undefined && Number.isFinite(entry.lastInputTokPerSec)
      ? { inputTokPerSec: round2(entry.lastInputTokPerSec) }
      : {}),
    ...(entry.lastTotalTokPerSec !== undefined && Number.isFinite(entry.lastTotalTokPerSec)
      ? { totalTokPerSec: round2(entry.lastTotalTokPerSec) }
      : {}),
    source: 'session-delta',
  };
  return Array.isArray(entry.batches) ? attachSpeedBatches(speed, entry.batches) : speed;
}

/**
 * Lightweight per-session EMA token throughput enricher for Grok CLI when
 * `cost.total_api_duration_ms` is absent, 0, or mismatched on a resumed session.
 *
 * Key invariants for Grok CLI's batch-updated `session_output_tokens`:
 * - Tracks `turn.started_at_ms` / `prompt_id` so mid-turn `dOut === 0` ticks and
 *   stale `refresh_interval` replays NEVER advance the delta baseline `ts` before
 *   the turn's batch usage flush arrives.
 * - Retains an `endedTurnStartedAtMs` grace window (15s) when `turn.started_at_ms`
 *   clears slightly before `usage.json` commits, preventing sub-second `dt` spikes.
 * - Tracks `outputTokens === 0` baselines during Turn 1 and guards cold-start
 *   estimates and delta outliers so resumed/multi-turn sessions never divide
 *   cumulative session tokens by a short turn or attach duration.
 */
export function enrichGrokSpeed(
  status: NormalizedStatusContext,
  options?: GrokSpeedEnrichOptions,
): NormalizedStatusContext {
  if (status.harness.id !== 'grok' || status.speed !== undefined) {
    return status;
  }

  try {
    const sessionId = status.session.id?.trim();
    if (!sessionId) {
      return status;
    }

    const rawOutput = status.tokens?.output;
    const outputTokens =
      rawOutput !== undefined && Number.isFinite(rawOutput) && rawOutput >= 0
        ? rawOutput
        : undefined;
    const inputTokens =
      status.tokens?.total !== undefined && outputTokens !== undefined
        ? Math.max(0, status.tokens.total - outputTokens)
        : status.tokens?.input !== undefined && Number.isFinite(status.tokens.input)
          ? Math.max(0, status.tokens.input)
          : 0;

    const now = options?.now ?? Date.now();
    const alpha = options?.alpha ?? GROK_SPEED_EMA_ALPHA;
    const minDeltaMs = options?.minDeltaMs ?? GROK_SPEED_MIN_DELTA_MS;
    const maxDeltaMs = options?.maxDeltaMs ?? GROK_SPEED_MAX_DELTA_MS;
    const maxTurnDeltaMs =
      options?.maxDeltaMs !== undefined ? maxDeltaMs : GROK_SPEED_MAX_TURN_DELTA_MS;
    const cacheOpts = { cacheDir: options?.cacheDir, now };

    const trigger = extractGrokTrigger(status.rawPayload);
    const turnStartedAtMs = extractGrokTurnStartedAtMs(status, now);
    const promptId = status.session.promptId;
    const isTurnActive = turnStartedAtMs !== undefined || Boolean(promptId);
    const apiDurationMs =
      status.session.apiDurationMs !== undefined &&
      Number.isFinite(status.session.apiDurationMs) &&
      status.session.apiDurationMs >= 0
        ? status.session.apiDurationMs
        : undefined;

    const model = status.model?.id ?? status.model?.displayName;
    const cached = readCache<GrokSpeedCacheEntry>(
      GROK_SPEED_CACHE_NAMESPACE,
      sessionId,
      GROK_SPEED_CACHE_TTL_MS,
      cacheOpts,
    );

    const prev = cached?.model && model && cached.model !== model ? null : cached;

    // Record zero-token Turn 1 baseline so the first batch usage flush gets a true turn delta
    // even if `turn.started_at_ms` clears just before `usage.json` commits.
    if (outputTokens === undefined || outputTokens === 0) {
      if ((outputTokens === 0 || isTurnActive) && trigger !== 'refresh_interval') {
        if (!prev || prev.outputTokens > 0 || now < prev.ts) {
          writeCache<GrokSpeedCacheEntry>(
            GROK_SPEED_CACHE_NAMESPACE,
            sessionId,
            {
              v: GROK_SPEED_CACHE_VERSION,
              model,
              ts: turnStartedAtMs ?? now,
              outputTokens: 0,
              inputTokens,
              ...(isTurnActive
                ? {
                    activeTurnStartedAtMs: turnStartedAtMs ?? now,
                    ...(promptId ? { activePromptId: promptId } : {}),
                  }
                : {}),
              ...(apiDurationMs !== undefined ? { apiDurationMs } : {}),
            },
            GROK_SPEED_CACHE_TTL_MS,
            cacheOpts,
          );
        } else if (isTurnActive) {
          const isSameTurn =
            (turnStartedAtMs !== undefined && prev.activeTurnStartedAtMs === turnStartedAtMs) ||
            (turnStartedAtMs === undefined &&
              promptId !== undefined &&
              prev.activePromptId === promptId &&
              prev.activeTurnStartedAtMs !== undefined);
          const nextActiveStart = isSameTurn
            ? prev.activeTurnStartedAtMs!
            : (turnStartedAtMs ?? now);
          writeCache<GrokSpeedCacheEntry>(
            GROK_SPEED_CACHE_NAMESPACE,
            sessionId,
            {
              v: GROK_SPEED_CACHE_VERSION,
              model,
              ts: isSameTurn ? prev.ts : nextActiveStart,
              outputTokens: 0,
              inputTokens: prev.inputTokens,
              activeTurnStartedAtMs: nextActiveStart,
              ...(promptId
                ? { activePromptId: promptId }
                : isSameTurn && prev.activePromptId
                  ? { activePromptId: prev.activePromptId }
                  : {}),
              apiDurationMs: prev.apiDurationMs ?? apiDurationMs,
            },
            GROK_SPEED_CACHE_TTL_MS,
            cacheOpts,
          );
        } else if (prev.activeTurnStartedAtMs !== undefined) {
          writeCache<GrokSpeedCacheEntry>(
            GROK_SPEED_CACHE_NAMESPACE,
            sessionId,
            {
              v: GROK_SPEED_CACHE_VERSION,
              model,
              ts: prev.activeTurnStartedAtMs,
              outputTokens: 0,
              inputTokens: prev.inputTokens,
              endedTurnStartedAtMs: prev.activeTurnStartedAtMs,
              endedTurnAtMs: now,
              apiDurationMs: prev.apiDurationMs ?? apiDurationMs,
            },
            GROK_SPEED_CACHE_TTL_MS,
            cacheOpts,
          );
        } else if (
          prev.endedTurnStartedAtMs !== undefined &&
          prev.endedTurnAtMs !== undefined &&
          now - prev.endedTurnAtMs <= GROK_SPEED_ENDED_TURN_GRACE_MS
        ) {
          // Wait for delayed Turn 1 usage flush without advancing `ts`.
        } else {
          writeCache<GrokSpeedCacheEntry>(
            GROK_SPEED_CACHE_NAMESPACE,
            sessionId,
            {
              v: GROK_SPEED_CACHE_VERSION,
              model,
              ts: now,
              outputTokens: 0,
              inputTokens,
              ...(apiDurationMs !== undefined ? { apiDurationMs } : {}),
            },
            GROK_SPEED_CACHE_TTL_MS,
            cacheOpts,
          );
        }
      }
      return status;
    }

    // Cold start, counter drop, or backwards clock skew.
    if (!prev || outputTokens < prev.outputTokens || now < prev.ts) {
      const isBackwardsClock = Boolean(prev && now < prev.ts);
      const initial =
        !isBackwardsClock && trigger !== 'refresh_interval'
          ? estimateInitialGrokSpeed(status, outputTokens, inputTokens, minDeltaMs, maxTurnDeltaMs)
          : undefined;
      writeCache<GrokSpeedCacheEntry>(
        GROK_SPEED_CACHE_NAMESPACE,
        sessionId,
        {
          v: GROK_SPEED_CACHE_VERSION,
          model,
          ts: isTurnActive && !initial ? (turnStartedAtMs ?? now) : now,
          outputTokens,
          inputTokens,
          ...(initial ? { lastTokenChangeTs: now } : {}),
          ...(isTurnActive
            ? {
                activeTurnStartedAtMs: turnStartedAtMs ?? now,
                ...(promptId ? { activePromptId: promptId } : {}),
              }
            : {}),
          ...(apiDurationMs !== undefined ? { apiDurationMs } : {}),
          ...(initial
            ? {
                lastBurstTs: now,
                lastOutputTokPerSec: initial.outputTokPerSec,
                lastInputTokPerSec: initial.inputTokPerSec,
                lastTotalTokPerSec: initial.totalTokPerSec,
                isEstimate: true,
              }
            : {}),
        },
        GROK_SPEED_CACHE_TTL_MS,
        cacheOpts,
      );
      return initial ? { ...status, speed: initial } : status;
    }

    const prevLastTokenChangeTs = prev.lastTokenChangeTs ?? prev.lastBurstTs;
    const dOut = outputTokens - prev.outputTokens;
    const dIn = Math.max(0, inputTokens - prev.inputTokens);
    const isLastFresh =
      isPlausibleOutputTokPerSec(prev.lastOutputTokPerSec) &&
      (prev.lastBurstTs === undefined || now - prev.lastBurstTs <= GROK_SPEED_CACHE_TTL_MS);
    const priorSpeed = isLastFresh ? toSpeedInfoFromCache(prev) : undefined;

    if (dOut > 0) {
      // Resolve authoritative turn start timestamp for this token increment:
      // 1. Live `turn.started_at_ms` in current payload
      // 2. Cached `activeTurnStartedAtMs` from mid-turn ticks
      // 3. Recently ended turn (`endedTurnStartedAtMs`) awaiting delayed `usage.json` flush
      let turnStart: number | undefined;
      let usedEndedTurn = false;
      if (turnStartedAtMs !== undefined) {
        turnStart = turnStartedAtMs;
      } else if (prev.activeTurnStartedAtMs !== undefined && prev.activeTurnStartedAtMs <= now) {
        turnStart = prev.activeTurnStartedAtMs;
      } else if (
        prev.endedTurnStartedAtMs !== undefined &&
        prev.endedTurnAtMs !== undefined &&
        prev.endedTurnStartedAtMs <= now &&
        now - prev.endedTurnAtMs <= GROK_SPEED_ENDED_TURN_GRACE_MS
      ) {
        turnStart = prev.endedTurnStartedAtMs;
        usedEndedTurn = true;
      }

      const hadTokenChangeInThisTurn =
        turnStart !== undefined &&
        prevLastTokenChangeTs !== undefined &&
        prevLastTokenChangeTs >= turnStart;

      let wallDt: number;
      if (usedEndedTurn && !hadTokenChangeInThisTurn && prev.endedTurnAtMs !== undefined) {
        const endedTurnDur = prev.endedTurnAtMs - turnStart!;
        wallDt = endedTurnDur > 0 ? endedTurnDur : now - turnStart!;
      } else {
        const effectiveStartTs =
          turnStart !== undefined && !hadTokenChangeInThisTurn ? turnStart : prev.ts;
        wallDt = now - effectiveStartTs;
      }

      let apiDt: number | undefined;
      if (apiDurationMs !== undefined) {
        if (prev.apiDurationMs !== undefined && apiDurationMs > prev.apiDurationMs) {
          apiDt = apiDurationMs - prev.apiDurationMs;
        } else if (
          prev.apiDurationMs === undefined &&
          apiDurationMs >= minDeltaMs &&
          wallDt > 0 &&
          apiDurationMs <= wallDt + 1_000
        ) {
          apiDt = apiDurationMs;
        }
      }

      const elapsedMs = wallDt;
      // Clip to this batch and merge overlap before subtracting tool time.
      // Never subtract from API time, which already excludes tool execution.
      if (options?.toolIntervals?.length && turnStart !== undefined) {
        const end = usedEndedTurn ? prev.endedTurnAtMs! : now;
        let cursor = end - wallDt;
        for (const [start, stop] of [...options.toolIntervals].sort((a, b) => a[0] - b[0])) {
          const until = Math.min(stop, end);
          wallDt -= Math.max(0, until - Math.max(cursor, start));
          cursor = Math.max(cursor, until);
        }
      }
      const finished = !isTurnActive && turnStart !== undefined;
      const dt = apiDt !== undefined && (apiDt >= minDeltaMs || finished) ? apiDt : wallDt;
      const effectiveMaxDeltaMs = turnStart !== undefined ? maxTurnDeltaMs : maxDeltaMs;

      if (dt > 0 && (dt >= minDeltaMs || finished) && dt <= effectiveMaxDeltaMs) {
        const sec = dt / 1_000;
        const instOut = dOut / sec;
        const instIn = dIn / sec;
        const instTotal = (dOut + dIn) / sec;

        const nextActiveTurnFields = isTurnActive
          ? {
              activeTurnStartedAtMs: turnStartedAtMs ?? prev.activeTurnStartedAtMs ?? now,
              ...(promptId
                ? { activePromptId: promptId }
                : prev.activePromptId
                  ? { activePromptId: prev.activePromptId }
                  : {}),
            }
          : {};

        // Defense-in-depth outlier guard: reject implausible batch-flush spikes (> 1500 out tok/s)
        // without poisoning the EMA or losing the updated token baseline.
        if (instOut > GROK_SPEED_MAX_PLAUSIBLE_OUT_TPS) {
          writeCache<GrokSpeedCacheEntry>(
            GROK_SPEED_CACHE_NAMESPACE,
            sessionId,
            {
              v: GROK_SPEED_CACHE_VERSION,
              model,
              ts: now,
              lastTokenChangeTs: now,
              outputTokens,
              inputTokens,
              ...nextActiveTurnFields,
              ...(apiDurationMs !== undefined ? { apiDurationMs } : {}),
              ...(priorSpeed
                ? {
                    lastBurstTs: prev.lastBurstTs,
                    batches: prev.batches,
                    lastOutputTokPerSec: prev.lastOutputTokPerSec,
                    lastInputTokPerSec: prev.lastInputTokPerSec,
                    lastTotalTokPerSec: prev.lastTotalTokPerSec,
                    isEstimate: prev.isEstimate,
                  }
                : {}),
            },
            GROK_SPEED_CACHE_TTL_MS,
            cacheOpts,
          );
          return priorSpeed ? { ...status, speed: priorSpeed } : status;
        }

        const hasMeasuredPrev =
          isLastFresh &&
          prev.isEstimate !== true &&
          (turnStart === undefined ||
            (prev.lastBurstTs !== undefined && prev.lastBurstTs >= turnStart));
        const emaOut = hasMeasuredPrev
          ? alpha * instOut + (1 - alpha) * prev.lastOutputTokPerSec!
          : instOut;
        const emaIn =
          hasMeasuredPrev && prev.lastInputTokPerSec !== undefined
            ? alpha * instIn + (1 - alpha) * prev.lastInputTokPerSec
            : instIn;
        const emaTotal =
          hasMeasuredPrev && prev.lastTotalTokPerSec !== undefined
            ? alpha * instTotal + (1 - alpha) * prev.lastTotalTokPerSec
            : instTotal;

        const batches: SpeedBatch[] = [
          ...(hasMeasuredPrev && Array.isArray(prev.batches) ? prev.batches.slice(-127) : []),
          { input: dIn, output: dOut, ms: dt, wallMs: elapsedMs, apiMs: apiDt },
        ];
        writeCache<GrokSpeedCacheEntry>(
          GROK_SPEED_CACHE_NAMESPACE,
          sessionId,
          {
            v: GROK_SPEED_CACHE_VERSION,
            model,
            ts: now,
            lastBurstTs: now,
            batches,
            lastTokenChangeTs: now,
            outputTokens,
            inputTokens,
            ...nextActiveTurnFields,
            ...(apiDurationMs !== undefined ? { apiDurationMs } : {}),
            lastOutputTokPerSec: emaOut,
            lastInputTokPerSec: emaIn,
            lastTotalTokPerSec: emaTotal,
            isEstimate: false,
          },
          GROK_SPEED_CACHE_TTL_MS,
          cacheOpts,
        );

        return {
          ...status,
          speed: attachSpeedBatches(
            {
              outputTokPerSec: round2(emaOut),
              inputTokPerSec: round2(emaIn),
              totalTokPerSec: round2(emaTotal),
              source: 'session-delta',
            },
            batches,
          ),
        };
      }

      if (dt > effectiveMaxDeltaMs) {
        // Stale gap: reset baseline cleanly (never divide cumulative session tokens by a short turn).
        writeCache<GrokSpeedCacheEntry>(
          GROK_SPEED_CACHE_NAMESPACE,
          sessionId,
          {
            v: GROK_SPEED_CACHE_VERSION,
            model,
            ts: now,
            lastTokenChangeTs: now,
            outputTokens,
            inputTokens,
            ...(isTurnActive
              ? {
                  activeTurnStartedAtMs: turnStartedAtMs ?? now,
                  ...(promptId ? { activePromptId: promptId } : {}),
                }
              : {}),
            ...(apiDurationMs !== undefined ? { apiDurationMs } : {}),
          },
          GROK_SPEED_CACHE_TTL_MS,
          cacheOpts,
        );
        return status;
      }

      // Sub-minDeltaMs burst: keep earlier baseline so tokens accumulate across rapid updates.
      return priorSpeed ? { ...status, speed: priorSpeed } : status;
    }

    // Output token count unchanged (`dOut === 0`):
    // 1. Stale `refresh_interval` timer replay: never advance `ts` or disturb active turn state.
    //    If a turn is actively in flight, keep its cache entry alive verbatim so long turns
    //    (> 10 min) do not lose `activeTurnStartedAtMs` before the turn finishes.
    if (trigger === 'refresh_interval') {
      if (prev.activeTurnStartedAtMs !== undefined) {
        writeCache<GrokSpeedCacheEntry>(
          GROK_SPEED_CACHE_NAMESPACE,
          sessionId,
          prev,
          GROK_SPEED_CACHE_TTL_MS,
          cacheOpts,
        );
      }
      return priorSpeed ? { ...status, speed: priorSpeed } : status;
    }

    const preservedSpeedFields = priorSpeed
      ? {
          lastBurstTs: prev.lastBurstTs,
          batches: prev.batches,
          lastOutputTokPerSec: prev.lastOutputTokPerSec,
          lastInputTokPerSec: prev.lastInputTokPerSec,
          lastTotalTokPerSec: prev.lastTotalTokPerSec,
          isEstimate: prev.isEstimate,
        }
      : {};
    const preservedTokenChangeField =
      prevLastTokenChangeTs !== undefined ? { lastTokenChangeTs: prevLastTokenChangeTs } : {};
    // API time can arrive before the usage ledger. Keep its baseline aligned with
    // the last output counter until the corresponding batch is available.
    const nextApiDurationField = { apiDurationMs: prev.apiDurationMs ?? apiDurationMs };

    // 2. Turn in flight (`dOut === 0`): anchor `ts` to the turn's start (for a new turn) or
    // keep `prev.ts` frozen (for mid-turn ticks on the same turn) so batch-flushed output
    // tokens at turn end are measured over the full turn duration rather than a sub-second tick gap.
    if (isTurnActive) {
      const isSameTurn =
        (turnStartedAtMs !== undefined && prev.activeTurnStartedAtMs === turnStartedAtMs) ||
        (turnStartedAtMs === undefined &&
          promptId !== undefined &&
          prev.activePromptId === promptId &&
          prev.activeTurnStartedAtMs !== undefined);
      const nextActiveStart = isSameTurn ? prev.activeTurnStartedAtMs! : (turnStartedAtMs ?? now);
      const nextTs = isSameTurn ? prev.ts : nextActiveStart;

      writeCache<GrokSpeedCacheEntry>(
        GROK_SPEED_CACHE_NAMESPACE,
        sessionId,
        {
          v: GROK_SPEED_CACHE_VERSION,
          model,
          ts: nextTs,
          outputTokens,
          inputTokens: prev.inputTokens,
          activeTurnStartedAtMs: nextActiveStart,
          ...(promptId
            ? { activePromptId: promptId }
            : isSameTurn && prev.activePromptId
              ? { activePromptId: prev.activePromptId }
              : {}),
          ...preservedTokenChangeField,
          ...nextApiDurationField,
          ...preservedSpeedFields,
        },
        GROK_SPEED_CACHE_TTL_MS,
        cacheOpts,
      );
      return priorSpeed ? { ...status, speed: priorSpeed } : status;
    }

    // 3. Active turn just cleared with `dOut === 0`: preserve the turn start across a 15s grace
    // window in case Grok's usage ledger (`usage.json`) flushes slightly after `turn.started_at_ms` clears.
    if (prev.activeTurnStartedAtMs !== undefined) {
      const hadTokenChangeInPrevTurn =
        prevLastTokenChangeTs !== undefined && prevLastTokenChangeTs >= prev.activeTurnStartedAtMs;
      writeCache<GrokSpeedCacheEntry>(
        GROK_SPEED_CACHE_NAMESPACE,
        sessionId,
        {
          v: GROK_SPEED_CACHE_VERSION,
          model,
          ts: hadTokenChangeInPrevTurn ? prev.ts : prev.activeTurnStartedAtMs,
          outputTokens,
          inputTokens: prev.inputTokens,
          ...(!hadTokenChangeInPrevTurn
            ? {
                endedTurnStartedAtMs: prev.activeTurnStartedAtMs,
                endedTurnAtMs: now,
              }
            : {}),
          ...preservedTokenChangeField,
          ...nextApiDurationField,
          ...preservedSpeedFields,
        },
        GROK_SPEED_CACHE_TTL_MS,
        cacheOpts,
      );
      return priorSpeed ? { ...status, speed: priorSpeed } : status;
    }

    if (
      prev.endedTurnStartedAtMs !== undefined &&
      prev.endedTurnAtMs !== undefined &&
      now - prev.endedTurnAtMs <= GROK_SPEED_ENDED_TURN_GRACE_MS
    ) {
      return priorSpeed ? { ...status, speed: priorSpeed } : status;
    }

    // 4. Truly idle between turns: advance baseline `ts: now` so idle wait time does not
    // dilute the next unanchored burst's `dt`, while preserving recent measured speed.
    writeCache<GrokSpeedCacheEntry>(
      GROK_SPEED_CACHE_NAMESPACE,
      sessionId,
      {
        v: GROK_SPEED_CACHE_VERSION,
        model,
        ts: now,
        outputTokens,
        inputTokens,
        ...preservedTokenChangeField,
        ...nextApiDurationField,
        ...preservedSpeedFields,
      },
      GROK_SPEED_CACHE_TTL_MS,
      cacheOpts,
    );
    return priorSpeed ? { ...status, speed: priorSpeed } : status;
  } catch {
    return status;
  }
}

export interface GrokClockEnrichOptions {
  now?: number;
  cacheDir?: string;
}

interface GrokClockCacheEntry {
  v: 1;
  attachedAtMs: number;
  lastRawDurationMs: number;
  lastStateTs: number;
  writtenAtMs: number;
}

/**
 * Advance Grok's `session.durationMs` on idle `trigger === 'refresh_interval'` timer runs.
 *
 * Grok CLI replays the last state-change JSON payload verbatim on `refresh_interval` fires,
 * so `cost.total_duration_ms` stays frozen at the last state change while idle. By anchoring
 * `attachedAtMs = now - total_duration_ms` on fresh state runs (and any `refresh_interval`
 * run carrying a riding state change where `total_duration_ms` changed), unchanged timer
 * replays smoothly advance `session-clock` with wall-clock time without disk writes on every
 * tick.
 */
export function enrichGrokSessionClock(
  status: NormalizedStatusContext,
  options?: GrokClockEnrichOptions,
): NormalizedStatusContext {
  if (status.harness.id !== 'grok') {
    return status;
  }

  const sessionId = status.session.id?.trim();
  const rawDurationMs = status.session.durationMs;
  if (
    !sessionId ||
    rawDurationMs === undefined ||
    !Number.isFinite(rawDurationMs) ||
    rawDurationMs < 0
  ) {
    return status;
  }

  const now = options?.now ?? Date.now();
  if (!Number.isFinite(now)) {
    return status;
  }

  const trigger = extractGrokTrigger(status.rawPayload);
  const cacheOpts = options?.cacheDir ? { cacheDir: options.cacheDir, now } : { now };

  try {
    const rawPrev = readCache<GrokClockCacheEntry>(
      GROK_CLOCK_CACHE_NAMESPACE,
      sessionId,
      GROK_CLOCK_CACHE_TTL_MS,
      cacheOpts,
    );
    const prev =
      rawPrev &&
      rawPrev.v === GROK_CLOCK_CACHE_VERSION &&
      typeof rawPrev.attachedAtMs === 'number' &&
      Number.isFinite(rawPrev.attachedAtMs) &&
      typeof rawPrev.lastRawDurationMs === 'number' &&
      Number.isFinite(rawPrev.lastRawDurationMs) &&
      typeof rawPrev.lastStateTs === 'number' &&
      Number.isFinite(rawPrev.lastStateTs)
        ? rawPrev
        : null;

    if (trigger === 'refresh_interval' && prev && prev.lastRawDurationMs === rawDurationMs) {
      if (now < prev.lastStateTs) {
        return status;
      }
      const liveDurationMs = Math.max(rawDurationMs, Math.round(now - prev.attachedAtMs));
      const writtenAtMs =
        typeof prev.writtenAtMs === 'number' && Number.isFinite(prev.writtenAtMs)
          ? prev.writtenAtMs
          : prev.lastStateTs;
      if (now - writtenAtMs >= GROK_CLOCK_HEARTBEAT_MS) {
        writeCache<GrokClockCacheEntry>(
          GROK_CLOCK_CACHE_NAMESPACE,
          sessionId,
          { ...prev, writtenAtMs: now },
          GROK_CLOCK_CACHE_TTL_MS,
          cacheOpts,
        );
      }
      if (liveDurationMs === rawDurationMs) {
        return status;
      }
      return {
        ...status,
        session: {
          ...status.session,
          durationMs: liveDurationMs,
        },
      };
    }

    const attachedAtMs = now - rawDurationMs;
    const prevWrittenAtMs =
      prev && typeof prev.writtenAtMs === 'number' && Number.isFinite(prev.writtenAtMs)
        ? prev.writtenAtMs
        : 0;
    const shouldWrite =
      !prev ||
      prev.lastRawDurationMs !== rawDurationMs ||
      Math.abs(attachedAtMs - prev.attachedAtMs) > GROK_CLOCK_DRIFT_REWRITE_MS ||
      now - prevWrittenAtMs >= GROK_CLOCK_HEARTBEAT_MS;

    if (shouldWrite) {
      writeCache<GrokClockCacheEntry>(
        GROK_CLOCK_CACHE_NAMESPACE,
        sessionId,
        {
          v: GROK_CLOCK_CACHE_VERSION,
          attachedAtMs,
          lastRawDurationMs: rawDurationMs,
          lastStateTs: now,
          writtenAtMs: now,
        },
        GROK_CLOCK_CACHE_TTL_MS,
        cacheOpts,
      );
    }

    return status;
  } catch {
    return status;
  }
}

export interface GrokTurnsEnrichOptions {
  /** Override Grok home directory (default `$GROK_HOME` or `~/.grok`). */
  grokHomeDir?: string;
  /** Override user home directory when resolving `~/.grok` (ignores `$GROK_HOME`). */
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  cacheDir?: string;
  now?: number;
  /** Populate `session.turnCount` when undefined (defaults to `true`). */
  needTurns?: boolean;
  /** Populate `session.compactionCount` when undefined (defaults to `true`). */
  needCompactions?: boolean;
}

interface GrokTurnsCacheEntry {
  v: number;
  turnCount: number;
  lastTurnStartedAtMs?: number;
  lastPromptId?: string;
  lastContextTokens?: number;
  heuristicCompactionCount?: number;
}

function isSafeSessionPathSegment(segment: string): boolean {
  return (
    segment.length > 0 &&
    segment !== '.' &&
    segment !== '..' &&
    path.basename(segment) === segment &&
    !segment.includes('/') &&
    !segment.includes('\\') &&
    !segment.includes('\0')
  );
}

function countGrokDiskCompactions(
  sessionId: string,
  workspaceDirs: string[],
  grokHomeDir: string,
): number {
  if (!isSafeSessionPathSegment(sessionId)) {
    return 0;
  }

  let compactionsLineCount = 0;
  const agentHostSessionDir = path.join(grokHomeDir, 'agent-host', 'sessions', sessionId);
  try {
    const compactionsPath = path.join(agentHostSessionDir, 'grok-compactions');
    const stat = fs.statSync(compactionsPath);
    if (stat.isFile() && stat.size > 0 && stat.size <= GROK_COMPACTIONS_MAX_BYTES) {
      const raw = fs.readFileSync(compactionsPath, 'utf8');
      for (const line of raw.split(/\r?\n/)) {
        if (line.trim().length > 0) {
          compactionsLineCount += 1;
        }
      }
    }
  } catch {
    // Missing or unreadable grok-compactions file
  }

  let tallyCompactions = 0;
  try {
    const tallyPath = path.join(agentHostSessionDir, 'grok-session-tally');
    const stat = fs.statSync(tallyPath);
    if (stat.isFile() && stat.size > 0 && stat.size <= GROK_SESSION_TALLY_MAX_BYTES) {
      const raw = fs.readFileSync(tallyPath, 'utf8');
      const parsed: unknown = JSON.parse(raw);
      if (isRecord(parsed)) {
        const count = asNumber(parsed.compactions);
        if (count !== undefined && count > 0) {
          tallyCompactions = Math.floor(count);
        }
      }
    }
  } catch {
    // Missing or malformed grok-session-tally file
  }

  let legacyCheckpointsCount = 0;
  const seenDirs = new Set<string>();
  for (const dir of workspaceDirs) {
    const trimmedDir = dir.trim();
    if (!trimmedDir) continue;
    const checkpointsDir = path.join(
      grokHomeDir,
      'sessions',
      encodeURIComponent(trimmedDir),
      sessionId,
      'compaction_checkpoints',
    );
    if (seenDirs.has(checkpointsDir)) continue;
    seenDirs.add(checkpointsDir);

    try {
      const entries = fs.readdirSync(checkpointsDir);
      let count = 0;
      for (const entry of entries) {
        if (entry.length > 0 && !entry.startsWith('.') && !entry.endsWith('.tmp')) {
          count += 1;
        }
      }
      if (count > legacyCheckpointsCount) {
        legacyCheckpointsCount = count;
      }
    } catch {
      // Missing or unreadable legacy compaction_checkpoints directory
    }
  }

  return Math.max(compactionsLineCount, tallyCompactions, legacyCheckpointsCount);
}

function countGrokPromptHistoryTurns(
  sessionId: string,
  workspaceDirs: string[],
  grokHomeDir: string,
): number {
  let maxCount = 0;
  const seenFiles = new Set<string>();

  for (const dir of workspaceDirs) {
    const trimmedDir = dir.trim();
    if (!trimmedDir) continue;
    const historyPath = path.join(
      grokHomeDir,
      'sessions',
      encodeURIComponent(trimmedDir),
      'prompt_history.jsonl',
    );
    if (seenFiles.has(historyPath)) continue;
    seenFiles.add(historyPath);

    try {
      const stat = fs.statSync(historyPath);
      if (!stat.isFile() || stat.size <= 0 || stat.size > GROK_PROMPT_HISTORY_MAX_BYTES) {
        continue;
      }
      const raw = fs.readFileSync(historyPath, 'utf8');
      if (!raw.includes(sessionId)) {
        continue;
      }
      let count = 0;
      for (const line of raw.split(/\r?\n/)) {
        if (!line || !line.includes(sessionId)) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          continue;
        }
        if (!isRecord(parsed) || parsed.session_id !== sessionId) {
          continue;
        }
        if (parsed.is_bash === true) {
          continue;
        }
        if (
          typeof parsed.prompt === 'string' &&
          GROK_LOCAL_SLASH_COMMAND_RE.test(parsed.prompt.trim())
        ) {
          continue;
        }
        count += 1;
      }
      if (count > maxCount) {
        maxCount = count;
      }
    } catch {
      // Ignore unreadable/missing history files
    }
  }

  return maxCount;
}

/**
 * Enrich Grok's `session.turnCount` and `session.compactionCount` when no transcript JSONL
 * file is available (e.g. unified / `agent-host` daemon mode).
 *
 * Turn count combines:
 * 1. Grok CLI's `$GROK_HOME/sessions/<encodeURIComponent(cwd)>/prompt_history.jsonl`,
 *    which records every user prompt with `session_id` (accurate even on resumed sessions).
 * 2. Stateful per-session tracking of unique `turn.started_at_ms` / `prompt_id` signals
 *    in the local cache so live turns count immediately even before history flushes or when
 *    `prompt_history.jsonl` is absent.
 *
 * Compaction count combines:
 * 1. On-disk Grok unified-mode compaction logs under `$GROK_HOME/agent-host/sessions/<sessionId>/`
 *    (`grok-compactions` line count and `grok-session-tally.compactions`), plus legacy
 *    `$GROK_HOME/sessions/<encodeURIComponent(cwd)>/<sessionId>/compaction_checkpoints/`.
 * 2. Stateful `>40%` context-drop detection on `contextWindow.usedTokens` (from `>= 1000`
 *    tokens, ignoring `<1%` transient glitches) cached alongside turn state, taking
 *    `Math.max(diskCompactions, heuristicCompactions)` to avoid double-counting.
 */
export function enrichGrokTurnCount(
  status: NormalizedStatusContext,
  options?: GrokTurnsEnrichOptions,
): NormalizedStatusContext {
  const needTurnEnrich = options?.needTurns !== false && status.session.turnCount === undefined;
  const needCompactionEnrich =
    options?.needCompactions !== false && status.session.compactionCount === undefined;

  if (status.harness.id !== 'grok' || (!needTurnEnrich && !needCompactionEnrich)) {
    return status;
  }

  const sessionId = status.session.id?.trim();
  if (!sessionId) {
    return status;
  }

  const now = options?.now ?? Date.now();
  if (!Number.isFinite(now)) {
    return status;
  }

  const grokHomeDir = resolveGrokHomeDir(options);
  const workspaceDirs = [
    status.workspace.cwd,
    status.workspace.projectDir ?? '',
    status.workspace.repoRoot ?? '',
  ];
  const historyCount = needTurnEnrich
    ? countGrokPromptHistoryTurns(sessionId, workspaceDirs, grokHomeDir)
    : 0;
  const diskCompactions = needCompactionEnrich
    ? countGrokDiskCompactions(sessionId, workspaceDirs, grokHomeDir)
    : 0;

  const turnStartedAtMs = needTurnEnrich ? extractGrokTurnStartedAtMs(status, now) : undefined;
  const promptId = needTurnEnrich ? status.session.promptId : undefined;
  const cacheOpts = options?.cacheDir ? { cacheDir: options.cacheDir, now } : { now };

  try {
    const rawPrev = readCache<GrokTurnsCacheEntry>(
      GROK_TURNS_CACHE_NAMESPACE,
      sessionId,
      GROK_TURNS_CACHE_TTL_MS,
      cacheOpts,
    );
    const prev =
      rawPrev &&
      rawPrev.v === GROK_TURNS_CACHE_VERSION &&
      typeof rawPrev.turnCount === 'number' &&
      Number.isFinite(rawPrev.turnCount) &&
      rawPrev.turnCount >= 0
        ? rawPrev
        : null;

    let finalTurnCount = prev?.turnCount ?? 0;
    let nextLastTurnStartedAtMs = prev?.lastTurnStartedAtMs;
    let nextLastPromptId = prev?.lastPromptId;

    if (needTurnEnrich) {
      const isSameTurn =
        prev !== null &&
        ((turnStartedAtMs !== undefined && prev.lastTurnStartedAtMs === turnStartedAtMs) ||
          (promptId !== undefined && prev.lastPromptId === promptId));
      const hasTurnSignal = turnStartedAtMs !== undefined || promptId !== undefined;
      const isNewTurn = hasTurnSignal && !isSameTurn;

      const trackedCount = (prev?.turnCount ?? 0) + (isNewTurn ? 1 : 0);
      finalTurnCount = Math.max(historyCount, trackedCount);
      nextLastTurnStartedAtMs = turnStartedAtMs ?? prev?.lastTurnStartedAtMs;
      nextLastPromptId = promptId ?? prev?.lastPromptId;
    }

    const prevLastContextTokens =
      prev &&
      typeof prev.lastContextTokens === 'number' &&
      Number.isFinite(prev.lastContextTokens) &&
      prev.lastContextTokens > 0
        ? prev.lastContextTokens
        : undefined;
    const prevHeuristicCompactions =
      prev &&
      typeof prev.heuristicCompactionCount === 'number' &&
      Number.isFinite(prev.heuristicCompactionCount) &&
      prev.heuristicCompactionCount >= 0
        ? Math.floor(prev.heuristicCompactionCount)
        : 0;

    let nextLastContextTokens = prevLastContextTokens;
    let nextHeuristicCompactions = prevHeuristicCompactions;

    if (needCompactionEnrich) {
      const rawUsedTokens = status.contextWindow?.usedTokens;
      const usedTokens =
        typeof rawUsedTokens === 'number' && Number.isFinite(rawUsedTokens) && rawUsedTokens > 0
          ? rawUsedTokens
          : undefined;

      if (usedTokens !== undefined) {
        if (
          prevLastContextTokens !== undefined &&
          prevLastContextTokens >= GROK_MIN_COMPACTION_BASELINE_TOKENS
        ) {
          const glitchThreshold = Math.min(
            prevLastContextTokens * GROK_GLITCH_MIN_RETAIN_RATIO,
            GROK_GLITCH_MAX_TOKENS,
          );
          const isTinyGlitch = usedTokens < glitchThreshold;
          if (!isTinyGlitch) {
            const retainRatio = usedTokens / prevLastContextTokens;
            if (retainRatio < 1 - GROK_COMPACTION_DROP_RATIO) {
              nextHeuristicCompactions += 1;
            }
            nextLastContextTokens = usedTokens;
          }
        } else {
          nextLastContextTokens = usedTokens;
        }
      }
    }

    const finalCompactions = needCompactionEnrich
      ? Math.max(diskCompactions, nextHeuristicCompactions)
      : 0;

    const hasCacheableState =
      finalTurnCount > 0 || nextLastContextTokens !== undefined || nextHeuristicCompactions > 0;
    const shouldWrite =
      hasCacheableState &&
      (!prev ||
        prev.turnCount !== finalTurnCount ||
        prev.lastTurnStartedAtMs !== nextLastTurnStartedAtMs ||
        prev.lastPromptId !== nextLastPromptId ||
        prevLastContextTokens !== nextLastContextTokens ||
        prevHeuristicCompactions !== nextHeuristicCompactions);

    if (shouldWrite) {
      writeCache<GrokTurnsCacheEntry>(
        GROK_TURNS_CACHE_NAMESPACE,
        sessionId,
        {
          v: GROK_TURNS_CACHE_VERSION,
          turnCount: finalTurnCount,
          ...(nextLastTurnStartedAtMs !== undefined
            ? { lastTurnStartedAtMs: nextLastTurnStartedAtMs }
            : {}),
          ...(nextLastPromptId !== undefined ? { lastPromptId: nextLastPromptId } : {}),
          ...(nextLastContextTokens !== undefined
            ? { lastContextTokens: nextLastContextTokens }
            : {}),
          ...(nextHeuristicCompactions > 0
            ? { heuristicCompactionCount: nextHeuristicCompactions }
            : {}),
        },
        GROK_TURNS_CACHE_TTL_MS,
        cacheOpts,
      );
    }

    const setTurns = needTurnEnrich && finalTurnCount > 0;
    const setCompactions = needCompactionEnrich && finalCompactions > 0;
    if (!setTurns && !setCompactions) {
      return status;
    }

    return {
      ...status,
      session: {
        ...status.session,
        ...(setTurns ? { turnCount: finalTurnCount } : {}),
        ...(setCompactions ? { compactionCount: finalCompactions } : {}),
      },
    };
  } catch {
    const setTurns = needTurnEnrich && historyCount > 0;
    const setCompactions = needCompactionEnrich && diskCompactions > 0;
    if (setTurns || setCompactions) {
      return {
        ...status,
        session: {
          ...status.session,
          ...(setTurns ? { turnCount: historyCount } : {}),
          ...(setCompactions ? { compactionCount: diskCompactions } : {}),
        },
      };
    }
    return status;
  }
}
