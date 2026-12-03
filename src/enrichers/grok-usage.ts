import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { expandHome } from '../config/defaults.js';
import type { NormalizedStatusContext, QuotaBucket, TokenSpeedInfo } from '../core/types.js';
import { readCache, writeCache } from './cache.js';
import { fetchWithProxySupport, readBoundedJsonResponse } from './http-proxy.js';

export { resolveProxyUrlForTarget } from './http-proxy.js';

const execFileAsync = promisify(execFile);

export const GROK_BILLING_URL = 'https://cli-chat-proxy.grok.com/v1/billing?format=credits';
export const GROK_OIDC_SCOPE = 'https://auth.x.ai::b1a00492-073a-47ea-816f-4c329264a828';
export const GROK_LEGACY_SCOPE = 'https://accounts.x.ai/sign-in';
export const GROK_USAGE_CACHE_TTL_S = 300;
export const GROK_ERROR_RETRY_BACKOFF_S = 60;
export const GROK_SHORT_CYCLE_THRESHOLD_MS = 6 * 3_600_000;
export const GROK_DEFAULT_FETCH_TIMEOUT_MS = 8_500;
const GROK_CLI_SUBPROCESS_GUARD_ENV = 'XSTATUSLINE_GROK_USAGE_SUBPROCESS';

export const GROK_SPEED_CACHE_NAMESPACE = 'grok-speed';
export const GROK_SPEED_CACHE_TTL_MS = 10 * 60 * 1_000;
const GROK_SPEED_EMA_ALPHA = 0.4;
const GROK_SPEED_MIN_DELTA_MS = 500;
const GROK_SPEED_MAX_DELTA_MS = 300_000;
const GROK_SPEED_SHORT_SESSION_MAX_MS = 120_000;

export interface GrokUsageCachePayload {
  fetched_at?: number;
  attempted_at?: number;
  used_pct?: number;
  cycle_end?: string;
  period?: string;
  plan?: string;
  od_used?: number;
  od_limit?: number;
  source?: 'cli' | 'billing-api';
  error?: string;
}

export type GrokFetchFn = (input: string, init?: RequestInit) => Promise<Response>;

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
  /** Allow invoking `grok usage --json` CLI when available (defaults to `true` unless `fetchImpl` is explicitly injected without `cliRunner`). */
  allowCli?: boolean;
  /** Network/CLI fetch timeout budget in milliseconds (default 8500ms, safely under Grok CLI's 10s limit). */
  timeoutMs?: number;
  /** Injectable fetch implementation for deterministic unit testing. */
  fetchImpl?: GrokFetchFn;
  /** Injectable CLI runner for deterministic unit testing of `grok usage --json`. */
  cliRunner?: GrokCliRunner;
}

export interface GrokSpeedEnrichOptions {
  cacheDir?: string;
  now?: number;
  alpha?: number;
  minDeltaMs?: number;
  maxDeltaMs?: number;
}

interface GrokSpeedCacheEntry {
  ts: number;
  lastBurstTs?: number;
  outputTokens: number;
  inputTokens: number;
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

function asString(value: unknown): string | undefined {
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

function isLoopbackHost(hostname: string): boolean {
  const clean = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return clean === 'localhost' || clean === '127.0.0.1' || clean === '::1';
}

function resolveGrokBillingUrl(env: NodeJS.ProcessEnv): string {
  const override = env.GROK_CLI_CHAT_PROXY_BASE_URL?.trim();
  if (override) {
    try {
      const parsed = new URL(override);
      if (
        parsed.protocol === 'https:' ||
        (parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname))
      ) {
        const base = override.replace(/\/+$/, '');
        return `${base}/billing?format=credits`;
      }
    } catch {
      // fall through to default endpoint
    }
  }
  return GROK_BILLING_URL;
}

function loadGrokAuthToken(authPath: string): string | null {
  try {
    const raw = fs.readFileSync(authPath, 'utf8');
    const data: unknown = JSON.parse(raw);
    if (!isRecord(data)) {
      return null;
    }

    for (const scope of [GROK_OIDC_SCOPE, GROK_LEGACY_SCOPE]) {
      const entry = data[scope];
      if (isRecord(entry)) {
        const key = asString(entry.key);
        if (key) {
          return key;
        }
      }
    }

    for (const entry of Object.values(data)) {
      if (isRecord(entry)) {
        const key = asString(entry.key);
        if (key) {
          return key;
        }
      }
    }

    return null;
  } catch {
    return null;
  }
}

/**
 * Check JWT `exp` claim against `nowMs`. Opaque or claim-less tokens are treated as fresh
 * (mirroring Grok CLI token freshness checks).
 */
export function isGrokTokenFresh(token: string, nowMs: number = Date.now()): boolean {
  try {
    const parts = token.split('.');
    if (parts.length < 2 || !parts[1]) {
      return true;
    }
    const decoded = Buffer.from(parts[1], 'base64url').toString('utf8');
    const claims: unknown = JSON.parse(decoded);
    if (!isRecord(claims)) {
      return true;
    }
    const exp = asNumber(claims.exp);
    if (exp === undefined) {
      return true;
    }
    return exp > nowMs / 1_000;
  } catch {
    return true;
  }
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
  const str = asString(value);
  if (str) {
    return str;
  }
  const num = asNumber(value);
  if (num !== undefined && num > 0) {
    const ms = num < 10_000_000_000 ? num * 1_000 : num;
    const iso = new Date(ms).toISOString();
    return iso;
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

  const statusVal = asString(parsed.status);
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
  const period = asString(parsed.period);
  const plan = asString(parsed.plan);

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

    const sourceRaw = asString(parsed.source);
    const source: 'cli' | 'billing-api' | undefined =
      sourceRaw === 'cli' || sourceRaw === 'billing-api' ? sourceRaw : undefined;

    const cache: GrokUsageCachePayload = {
      ...(asNumber(parsed.fetched_at) !== undefined
        ? { fetched_at: asNumber(parsed.fetched_at) }
        : {}),
      ...(asNumber(parsed.attempted_at) !== undefined
        ? { attempted_at: asNumber(parsed.attempted_at) }
        : {}),
      ...(asNumber(parsed.used_pct) !== undefined ? { used_pct: asNumber(parsed.used_pct) } : {}),
      ...(asString(parsed.cycle_end) !== undefined
        ? { cycle_end: asString(parsed.cycle_end) }
        : {}),
      ...(asString(parsed.period) !== undefined ? { period: asString(parsed.period) } : {}),
      ...(asString(parsed.plan) !== undefined ? { plan: asString(parsed.plan) } : {}),
      ...(asNumber(parsed.od_used) !== undefined ? { od_used: asNumber(parsed.od_used) } : {}),
      ...(asNumber(parsed.od_limit) !== undefined ? { od_limit: asNumber(parsed.od_limit) } : {}),
      ...(source !== undefined ? { source } : {}),
      ...(asString(parsed.error) !== undefined ? { error: asString(parsed.error) } : {}),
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

function parseGrokBillingResponse(billing: unknown, nowMs: number): GrokUsageCachePayload {
  const root = isRecord(billing) ? billing : {};
  const cfg = isRecord(root.config) ? root.config : root;
  const period = isRecord(cfg.currentPeriod) ? cfg.currentPeriod : undefined;
  const odUsedObj = isRecord(cfg.onDemandUsed) ? cfg.onDemandUsed : undefined;
  const odCapObj = isRecord(cfg.onDemandCap) ? cfg.onDemandCap : undefined;

  const nowSec = nowMs / 1_000;
  const usedPct = asNumber(cfg.creditUsagePercent);
  const cycleEnd = asString(period?.end) ?? asString(cfg.billingPeriodEnd);
  const plan = asString(cfg.plan) ?? asString(cfg.planName) ?? asString(root.plan);
  const odUsed = asNumber(odUsedObj?.val) ?? asNumber(cfg.onDemandUsed);
  const odLimit = asNumber(odCapObj?.val) ?? asNumber(cfg.onDemandCap);

  return {
    fetched_at: nowSec,
    attempted_at: nowSec,
    ...(usedPct !== undefined ? { used_pct: usedPct } : {}),
    ...(cycleEnd !== undefined ? { cycle_end: cycleEnd } : {}),
    ...(plan !== undefined ? { plan } : {}),
    ...(odUsed !== undefined ? { od_used: odUsed } : {}),
    ...(odLimit !== undefined ? { od_limit: odLimit } : {}),
    source: 'billing-api',
  };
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

async function fetchAndUpdateGrokUsageCache(
  grokHomeDir: string,
  cachePath: string,
  prevCache: GrokUsageCachePayload | null,
  nowMs: number,
  options?: GrokUsageEnrichOptions,
): Promise<GrokUsageCachePayload | null> {
  const env = options?.env ?? process.env;
  const totalTimeoutMs = Math.max(100, options?.timeoutMs ?? GROK_DEFAULT_FETCH_TIMEOUT_MS);
  const startMs = performance.now();
  const remainingMs = (): number =>
    Math.max(0, Math.floor(totalTimeoutMs - (performance.now() - startMs)));

  const authPath = path.join(grokHomeDir, 'auth.json');
  const token = loadGrokAuthToken(authPath);
  const hasFreshToken = Boolean(token && isGrokTokenFresh(token, nowMs));

  const shouldTryCli =
    options?.cliRunner !== undefined
      ? options?.allowCli !== false
      : options?.allowCli !== false &&
        options?.fetchImpl === undefined &&
        env[GROK_CLI_SUBPROCESS_GUARD_ENV] !== '1';

  let cliAttempted = false;
  let cliErrorCode: string | undefined;

  if (shouldTryCli) {
    const grokBin = options?.cliRunner ? 'grok' : resolveGrokBinary(grokHomeDir, options);
    if (grokBin) {
      cliAttempted = true;
      const runner = options?.cliRunner ?? defaultGrokCliRunner;
      // Reserve 1.2s for HTTP billing fallback if a fresh auth token exists; otherwise grant full budget.
      const cliBudgetMs = hasFreshToken
        ? Math.max(100, Math.min(remainingMs(), Math.max(500, totalTimeoutMs - 1_200)))
        : Math.max(100, remainingMs());

      try {
        const childEnv: NodeJS.ProcessEnv = {
          ...env,
          [GROK_CLI_SUBPROCESS_GUARD_ENV]: '1',
        };
        const res = await runner(grokBin, ['usage', '--json'], {
          timeoutMs: cliBudgetMs,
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
      }
    }
  }

  // Fallback (or direct path when `fetchImpl` is injected): billing HTTP API with proxy support.
  const httpBudgetMs = remainingMs();
  if (hasFreshToken && token && httpBudgetMs >= 100) {
    const billingUrl = resolveGrokBillingUrl(env);
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
      'User-Agent': 'grok-cli-statusline',
    };

    try {
      const response = options?.fetchImpl
        ? await options.fetchImpl(billingUrl, {
            headers,
            signal: AbortSignal.timeout(httpBudgetMs),
          })
        : await fetchWithProxySupport(billingUrl, headers, httpBudgetMs, env);

      if (!response.ok) {
        const errorPayload = buildErrorCachePayload(prevCache, nowMs, `HTTP_${response.status}`);
        writeGrokUsageCacheAtomic(cachePath, errorPayload);
        return errorPayload;
      }

      const billing: unknown = await readBoundedJsonResponse(response);
      const nextPayload = parseGrokBillingResponse(billing, nowMs);
      writeGrokUsageCacheAtomic(cachePath, nextPayload);
      return nextPayload;
    } catch (error) {
      const errorPayload = buildErrorCachePayload(prevCache, nowMs, sanitizeErrorCode(error));
      writeGrokUsageCacheAtomic(cachePath, errorPayload);
      return errorPayload;
    }
  }

  if (cliAttempted && cliErrorCode) {
    const errorPayload = buildErrorCachePayload(prevCache, nowMs, cliErrorCode);
    writeGrokUsageCacheAtomic(cachePath, errorPayload);
    return errorPayload;
  }

  return prevCache;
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

function buildGrokQuotasFromCache(
  cache: GrokUsageCachePayload | null,
  nowMs: number,
  existingQuotas?: NormalizedStatusContext['quotas'],
): NormalizedStatusContext['quotas'] {
  if (!cache) {
    return existingQuotas;
  }

  const usedPct = asNumber(cache.used_pct);
  const cycleEndRaw = asString(cache.cycle_end);
  let resetsAt: number | undefined;
  if (cycleEndRaw) {
    const parsedMs = Date.parse(cycleEndRaw);
    if (Number.isFinite(parsedMs) && parsedMs > 0) {
      resetsAt = parsedMs;
    }
  }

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
    const isShortCycle =
      explicitShort !== undefined
        ? explicitShort
        : remainingMs !== undefined &&
          remainingMs >= 0 &&
          remainingMs <= GROK_SHORT_CYCLE_THRESHOLD_MS;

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
 *   network is allowed AND either:
 *   - `trigger === 'refresh_interval'` (skipping redundant multi-window refreshes if fresh
 *     usable data was fetched within `GROK_USAGE_CACHE_TTL_S - 5` seconds),
 *   - the cache file is missing, or
 *   - the cache file only contains an error (no `used_pct`) older than 60s.
 * - Prefers official `grok usage --json` (handles Grok 2.x daemon/OAuth auth & proxy),
 *   falling back to proxy-aware direct billing HTTP fetch (`HTTPS_PROXY`/`HTTP_PROXY`/
 *   `ALL_PROXY`/macOS `scutil --proxy`).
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
    const isFreshUsableCache =
      hasUsableData && readResult.dataAgeSec < Math.max(0, GROK_USAGE_CACHE_TTL_S - 5);
    const shouldRetryErrorOnlyCache =
      readResult.exists && !hasUsableData && readResult.attemptAgeSec >= GROK_ERROR_RETRY_BACKOFF_S;
    const shouldRefreshInline =
      isNetworkAllowed(options) &&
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
    const planTier = !status.harness.planTier ? asString(effectiveCache?.plan) : undefined;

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

function estimateInitialGrokSpeed(
  status: NormalizedStatusContext,
  outputTokens: number,
  inputTokens: number,
  minDeltaMs: number,
  maxDeltaMs: number,
): TokenSpeedInfo | undefined {
  const turnMs = status.session.turnDurationMs;
  if (turnMs !== undefined && turnMs >= minDeltaMs && turnMs <= maxDeltaMs) {
    const sec = turnMs / 1_000;
    return {
      outputTokPerSec: round2(outputTokens / sec),
      inputTokPerSec: round2(inputTokens / sec),
      totalTokPerSec: round2((outputTokens + inputTokens) / sec),
      source: 'session-delta',
    };
  }

  const durationMs = status.session.durationMs;
  if (
    durationMs !== undefined &&
    durationMs >= minDeltaMs &&
    durationMs <= GROK_SPEED_SHORT_SESSION_MAX_MS
  ) {
    const sec = durationMs / 1_000;
    return {
      outputTokPerSec: round2(outputTokens / sec),
      inputTokPerSec: round2(inputTokens / sec),
      totalTokPerSec: round2((outputTokens + inputTokens) / sec),
      source: 'session-delta',
    };
  }

  return undefined;
}

function toSpeedInfoFromCache(entry: GrokSpeedCacheEntry): TokenSpeedInfo | undefined {
  if (
    entry.lastOutputTokPerSec === undefined ||
    !Number.isFinite(entry.lastOutputTokPerSec) ||
    entry.lastOutputTokPerSec <= 0
  ) {
    return undefined;
  }
  return {
    outputTokPerSec: round2(entry.lastOutputTokPerSec),
    ...(entry.lastInputTokPerSec !== undefined && Number.isFinite(entry.lastInputTokPerSec)
      ? { inputTokPerSec: round2(entry.lastInputTokPerSec) }
      : {}),
    ...(entry.lastTotalTokPerSec !== undefined && Number.isFinite(entry.lastTotalTokPerSec)
      ? { totalTokPerSec: round2(entry.lastTotalTokPerSec) }
      : {}),
    source: 'session-delta',
  };
}

/**
 * Lightweight per-session EMA token throughput enricher for Grok CLI when
 * `cost.total_api_duration_ms` is absent or 0. Stores a tiny per-session state file
 * in the atomic TTL cache (`10 min` TTL), preserves last measured speed between turns,
 * and gracefully estimates initial speed from active turn or short session duration.
 */
export function enrichGrokSpeed(
  status: NormalizedStatusContext,
  options?: GrokSpeedEnrichOptions,
): NormalizedStatusContext {
  if (status.harness.id !== 'grok' || status.speed !== undefined) {
    return status;
  }

  try {
    const outputTokens = status.tokens?.output;
    const sessionId = status.session.id?.trim();
    if (
      outputTokens === undefined ||
      !Number.isFinite(outputTokens) ||
      outputTokens <= 0 ||
      !sessionId
    ) {
      return status;
    }

    const inputTokens =
      status.tokens?.input !== undefined && Number.isFinite(status.tokens.input)
        ? Math.max(0, status.tokens.input)
        : 0;

    const now = options?.now ?? Date.now();
    const alpha = options?.alpha ?? GROK_SPEED_EMA_ALPHA;
    const minDeltaMs = options?.minDeltaMs ?? GROK_SPEED_MIN_DELTA_MS;
    const maxDeltaMs = options?.maxDeltaMs ?? GROK_SPEED_MAX_DELTA_MS;
    const cacheOpts = { cacheDir: options?.cacheDir, now };

    const prev = readCache<GrokSpeedCacheEntry>(
      GROK_SPEED_CACHE_NAMESPACE,
      sessionId,
      GROK_SPEED_CACHE_TTL_MS,
      cacheOpts,
    );

    if (!prev || outputTokens < prev.outputTokens || now < prev.ts) {
      const initial = estimateInitialGrokSpeed(
        status,
        outputTokens,
        inputTokens,
        minDeltaMs,
        maxDeltaMs,
      );
      writeCache<GrokSpeedCacheEntry>(
        GROK_SPEED_CACHE_NAMESPACE,
        sessionId,
        {
          ts: now,
          outputTokens,
          inputTokens,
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

    const dt = now - prev.ts;
    const dOut = outputTokens - prev.outputTokens;
    const dIn = Math.max(0, inputTokens - prev.inputTokens);

    if (dOut > 0) {
      if (dt >= minDeltaMs && dt <= maxDeltaMs) {
        const sec = dt / 1_000;
        const instOut = dOut / sec;
        const instIn = dIn / sec;
        const instTotal = (dOut + dIn) / sec;

        const hasMeasuredPrev = prev.lastOutputTokPerSec !== undefined && prev.isEstimate !== true;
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

        writeCache<GrokSpeedCacheEntry>(
          GROK_SPEED_CACHE_NAMESPACE,
          sessionId,
          {
            ts: now,
            lastBurstTs: now,
            outputTokens,
            inputTokens,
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
          speed: {
            outputTokPerSec: round2(emaOut),
            inputTokPerSec: round2(emaIn),
            totalTokPerSec: round2(emaTotal),
            source: 'session-delta',
          },
        };
      }

      if (dt > maxDeltaMs) {
        const initial = estimateInitialGrokSpeed(
          status,
          outputTokens,
          inputTokens,
          minDeltaMs,
          maxDeltaMs,
        );
        writeCache<GrokSpeedCacheEntry>(
          GROK_SPEED_CACHE_NAMESPACE,
          sessionId,
          {
            ts: now,
            outputTokens,
            inputTokens,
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

      // Sub-minDeltaMs burst: keep earlier baseline so tokens accumulate across rapid updates
      const priorSpeed = toSpeedInfoFromCache(prev);
      if (priorSpeed) {
        return { ...status, speed: priorSpeed };
      }
      const initial = estimateInitialGrokSpeed(
        status,
        outputTokens,
        inputTokens,
        minDeltaMs,
        maxDeltaMs,
      );
      return initial ? { ...status, speed: initial } : status;
    }

    // Output token count unchanged: advance idle baseline (`ts: now`) so idle wait time
    // between turns does not dilute the next active burst's `dt`, while preserving recent speed.
    const isLastFresh =
      prev.lastOutputTokPerSec !== undefined &&
      prev.lastOutputTokPerSec > 0 &&
      (prev.lastBurstTs === undefined || now - prev.lastBurstTs <= GROK_SPEED_CACHE_TTL_MS);

    if (isLastFresh) {
      writeCache<GrokSpeedCacheEntry>(
        GROK_SPEED_CACHE_NAMESPACE,
        sessionId,
        {
          ts: now,
          lastBurstTs: prev.lastBurstTs,
          outputTokens,
          inputTokens,
          lastOutputTokPerSec: prev.lastOutputTokPerSec,
          lastInputTokPerSec: prev.lastInputTokPerSec,
          lastTotalTokPerSec: prev.lastTotalTokPerSec,
          isEstimate: prev.isEstimate,
        },
        GROK_SPEED_CACHE_TTL_MS,
        cacheOpts,
      );
      const preserved = toSpeedInfoFromCache(prev);
      return preserved ? { ...status, speed: preserved } : status;
    }

    const fallback = estimateInitialGrokSpeed(
      status,
      outputTokens,
      inputTokens,
      minDeltaMs,
      maxDeltaMs,
    );
    writeCache<GrokSpeedCacheEntry>(
      GROK_SPEED_CACHE_NAMESPACE,
      sessionId,
      {
        ts: now,
        outputTokens,
        inputTokens,
        ...(fallback
          ? {
              lastBurstTs: now,
              lastOutputTokPerSec: fallback.outputTokPerSec,
              lastInputTokPerSec: fallback.inputTokPerSec,
              lastTotalTokPerSec: fallback.totalTokPerSec,
              isEstimate: true,
            }
          : {}),
      },
      GROK_SPEED_CACHE_TTL_MS,
      cacheOpts,
    );
    return fallback ? { ...status, speed: fallback } : status;
  } catch {
    return status;
  }
}
