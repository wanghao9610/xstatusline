import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { expandHome } from '../config/defaults.js';
import type { ExtraUsageInfo, NormalizedStatusContext, QuotaBucket } from '../core/types.js';
import { getDefaultCacheDir, hashCacheKey, isSecureCacheDir } from './cache.js';
import { getClaudeConfigDir } from './claude-settings.js';
import {
  fetchWithProxySupport,
  readBoundedJsonResponse,
  type HttpProxyFetchFn,
} from './http-proxy.js';

const execFileAsync = promisify(execFile);

export const CLAUDE_USAGE_API_URL = 'https://api.anthropic.com/api/oauth/usage';
export const CLAUDE_USAGE_SUBDIR = 'claude-usage';
export const CLAUDE_KEYCHAIN_BASE_SERVICE = 'Claude Code-credentials';
export const CLAUDE_USAGE_CACHE_TTL_MS = 3 * 60_000;
export const CLAUDE_USAGE_IDLE_REFRESH_MS = 3 * 60_000;
export const CLAUDE_USAGE_TIMEOUT_MS = 5_000;
export const CLAUDE_USAGE_KEYCHAIN_TIMEOUT_MS = 5_000;
export const CLAUDE_USAGE_NO_CRED_BACKOFF_MS = 30_000;
export const CLAUDE_USAGE_ERROR_BACKOFF_MS = 60_000;
export const CLAUDE_USAGE_MAX_BACKOFF_MS = 3_600_000;
export const CLAUDE_USAGE_MAX_FUTURE_SKEW_MS = 180_000;

const FIVE_HOUR_WINDOW_SECONDS = 18_000;
const SEVEN_DAY_WINDOW_SECONDS = 604_800;
const MAX_CACHE_FILE_BYTES = 512 * 1024;
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export type KeychainLookupFn = (serviceName: string) => Promise<string | null> | string | null;
export type ReadFileTextFn = (filePath: string) => Promise<string | null> | string | null;

export interface ClaudeOAuthCredentials {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
}

export interface ParsedClaudeUsageData {
  fiveHour?: QuotaBucket;
  weekly?: QuotaBucket;
  modelQuotas?: Record<string, QuotaBucket>;
  extraUsage?: ExtraUsageInfo;
}

export interface DailyUsageBaselineEntry {
  date: string;
  month: string;
  startOfDayUsd: number;
  lastTotalUsd: number;
  updatedAt: number;
}

export interface ClaudeUsageEnrichOptions {
  cacheDir?: string;
  claudeConfigDir?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  now?: number;
  allowNetwork?: boolean;
  timeoutMs?: number;
  cacheTtlMs?: number;
  /** Override elapsed idle duration in milliseconds (refreshes native 5h/weekly when > 3 min). */
  idleMs?: number;
  /** Alternative to `idleMs`: epoch ms of last session activity. */
  lastActivityAt?: number;
  /** Force refreshing native `fiveHour`/`weekly` even when already present on `status.quotas`. */
  forceRefreshRateLimits?: boolean;
  /** Override `process.platform` for deterministic cross-platform credential lookup testing. */
  platform?: NodeJS.Platform;
  /** Injectable macOS Keychain lookup for isolated tests. */
  keychainLookup?: KeychainLookupFn;
  /** Injectable file reader for `.credentials.json` in isolated tests. */
  readFile?: ReadFileTextFn;
  /** Injectable fetch implementation for isolated tests. */
  fetchImpl?: HttpProxyFetchFn;
}

interface UsageCacheEnvelope {
  fetchedAt: number;
  loginFingerprint: string;
  data: ParsedClaudeUsageData;
}

interface UsageBackoffEnvelope {
  createdAt: number;
  until: number;
  reason: string;
  loginFingerprint?: string;
}

interface DailyBaselineFile {
  accounts: Record<string, DailyUsageBaselineEntry>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asTrimmedString(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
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

function isNoNetworkEnv(env: NodeJS.ProcessEnv): boolean {
  const flag = env.XSTATUSLINE_NO_NETWORK?.trim().toLowerCase();
  return flag === '1' || flag === 'true' || flag === 'yes';
}

function isNetworkAllowed(options?: ClaudeUsageEnrichOptions): boolean {
  if (options?.allowNetwork === false) {
    return false;
  }
  const env = options?.env ?? process.env;
  if (isNoNetworkEnv(env)) {
    return false;
  }
  return true;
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

function resolveClaudeDir(options?: ClaudeUsageEnrichOptions): string {
  const home = resolveHomeDir(options?.env, options?.homeDir);
  if (options?.claudeConfigDir && options.claudeConfigDir.trim().length > 0) {
    return path.resolve(expandHome(options.claudeConfigDir.trim(), home));
  }
  return getClaudeConfigDir(options?.env, options?.homeDir);
}

function resolveUsageDir(options?: ClaudeUsageEnrichOptions): string {
  const baseCacheDir =
    options?.cacheDir && options.cacheDir.trim().length > 0
      ? path.resolve(options.cacheDir.trim())
      : getDefaultCacheDir(options?.env ?? process.env);
  return path.join(baseCacheDir, CLAUDE_USAGE_SUBDIR);
}

/**
 * Compute the macOS Keychain service name for Claude Code OAuth credentials, honoring
 * `CLAUDE_SECURESTORAGE_CONFIG_DIR` ahead of `CLAUDE_CONFIG_DIR`.
 */
export function getClaudeKeychainServiceName(
  env?: NodeJS.ProcessEnv,
  homeDir?: string,
  claudeConfigDir?: string,
): string {
  const effectiveEnv = env ?? process.env;
  const resolvedHome = resolveHomeDir(env, homeDir);

  const secureStorageRaw =
    env !== undefined || homeDir === undefined
      ? effectiveEnv.CLAUDE_SECURESTORAGE_CONFIG_DIR?.trim()
      : undefined;
  const configDirRaw =
    claudeConfigDir?.trim() ||
    (env !== undefined || homeDir === undefined
      ? effectiveEnv.CLAUDE_CONFIG_DIR?.trim()
      : undefined);

  const customDir = secureStorageRaw || configDirRaw;
  if (!customDir) {
    return CLAUDE_KEYCHAIN_BASE_SERVICE;
  }
  const resolvedCustom = path.resolve(expandHome(customDir, resolvedHome));
  const shortHash = crypto.createHash('sha256').update(resolvedCustom).digest('hex').slice(0, 8);
  return `${CLAUDE_KEYCHAIN_BASE_SERVICE}-${shortHash}`;
}

/**
 * Compute a stable login fingerprint using `sha256(refreshToken)` (falling back to
 * `accessToken`) so OAuth access-token rotations preserve cached usage while account switches
 * immediately invalidate it.
 */
export function computeLoginFingerprint(creds: ClaudeOAuthCredentials): string {
  const seed = creds.refreshToken || creds.accessToken;
  return crypto.createHash('sha256').update(seed).digest('hex').slice(0, 24);
}

function decodeKeychainJsonText(rawText: string): unknown {
  const trimmed = rawText.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    // macOS `security find-generic-password -w` prints raw hex bytes when a stored secret
    // contains non-ASCII UTF-8 bytes or newlines (e.g. written via `-X`).
    if (trimmed.length >= 4 && trimmed.length % 2 === 0 && /^[0-9a-fA-F]+$/.test(trimmed)) {
      const decoded = Buffer.from(trimmed, 'hex').toString('utf8').trim();
      if (decoded.startsWith('{')) {
        return JSON.parse(decoded);
      }
    }
    throw new Error('Unparsable credentials JSON');
  }
}

function parseCredentialsJson(rawText: string | null | undefined): ClaudeOAuthCredentials | null {
  if (!rawText || rawText.trim().length === 0) {
    return null;
  }
  try {
    const parsed: unknown = decodeKeychainJsonText(rawText);
    if (!isRecord(parsed)) {
      return null;
    }

    const oauth = isRecord(parsed.claudeAiOauth)
      ? parsed.claudeAiOauth
      : isRecord(parsed.claude_ai_oauth)
        ? parsed.claude_ai_oauth
        : parsed;

    const accessToken = asTrimmedString(oauth.accessToken) ?? asTrimmedString(oauth.access_token);
    if (!accessToken) {
      return null;
    }

    const refreshToken =
      asTrimmedString(oauth.refreshToken) ?? asTrimmedString(oauth.refresh_token);
    const rawExpires = asNumber(oauth.expiresAt) ?? asNumber(oauth.expires_at);
    const expiresAt =
      rawExpires !== undefined && rawExpires > 0
        ? rawExpires < 1_000_000_000_000
          ? Math.round(rawExpires * 1_000)
          : Math.round(rawExpires)
        : undefined;

    return {
      accessToken,
      ...(refreshToken ? { refreshToken } : {}),
      ...(expiresAt !== undefined ? { expiresAt } : {}),
    };
  } catch {
    return null;
  }
}

async function defaultMacOsKeychainLookup(serviceName: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(
      'security',
      ['find-generic-password', '-s', serviceName, '-w'],
      {
        timeout: CLAUDE_USAGE_KEYCHAIN_TIMEOUT_MS,
        maxBuffer: 64 * 1024,
      },
    );
    const trimmed = stdout.trim();
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
}

function defaultReadFileText(filePath: string): string | null {
  try {
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_CACHE_FILE_BYTES) {
      return null;
    }
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

/**
 * Resolve Claude Code OAuth credentials:
 * - macOS (`darwin`): tries Keychain (`security find-generic-password` with 5s timeout) first,
 *   then falls back to `<claudeDir>/.credentials.json`.
 * - non-macOS: reads `<claudeDir>/.credentials.json` directly.
 */
export async function lookupClaudeCredentials(
  options?: ClaudeUsageEnrichOptions,
): Promise<ClaudeOAuthCredentials | null> {
  const platform = options?.platform ?? process.platform;
  const claudeDir = resolveClaudeDir(options);

  if (platform === 'darwin') {
    const serviceName = getClaudeKeychainServiceName(
      options?.env,
      options?.homeDir,
      options?.claudeConfigDir,
    );
    const lookup = options?.keychainLookup ?? defaultMacOsKeychainLookup;
    try {
      const keychainRaw = await lookup(serviceName);
      const fromKeychain = parseCredentialsJson(keychainRaw);
      if (fromKeychain) {
        return fromKeychain;
      }
    } catch {
      // Fall through to `.credentials.json`
    }
  }

  const credPath = path.join(claudeDir, '.credentials.json');
  const readFileFn = options?.readFile ?? defaultReadFileText;
  try {
    const fileRaw = await readFileFn(credPath);
    return parseCredentialsJson(fileRaw);
  } catch {
    return null;
  }
}

function parseResetTimestampMs(raw: unknown): number | undefined {
  const num = asNumber(raw);
  if (num !== undefined && num > 0) {
    return num < 1_000_000_000_000 ? Math.round(num * 1_000) : Math.round(num);
  }
  const str = asTrimmedString(raw);
  if (!str) {
    return undefined;
  }
  if (/^\d+(?:\.\d+)?$/.test(str)) {
    const parsedNum = Number(str);
    if (Number.isFinite(parsedNum) && parsedNum > 0) {
      return parsedNum < 1_000_000_000_000 ? Math.round(parsedNum * 1_000) : Math.round(parsedNum);
    }
    return undefined;
  }
  const parsed = Date.parse(str);
  return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : undefined;
}

function parseQuotaBucketEntry(
  raw: unknown,
  label: string,
  windowSeconds: number,
): QuotaBucket | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  const rawPct =
    asNumber(raw.utilization) ??
    asNumber(raw.used_percentage) ??
    asNumber(raw.used_percent) ??
    asNumber(raw.percent_precise) ??
    asNumber(raw.percent);
  if (rawPct === undefined || rawPct < 0) {
    return undefined;
  }
  const usedPercent = round1(rawPct);
  const resetsAt = parseResetTimestampMs(raw.resets_at ?? raw.resetsAt);

  return {
    label,
    usedPercent,
    remainingPercent: clamp(round1(100 - usedPercent), 0, 100),
    windowSeconds,
    ...(resetsAt !== undefined ? { resetsAt } : {}),
  };
}

function normalizeModelScopeKey(rawScope: string | undefined): string | undefined {
  if (!rawScope) {
    return undefined;
  }
  const cleaned = rawScope
    .trim()
    .toLowerCase()
    .replace(/^(?:weekly_scoped_|weekly_|seven_day_)/, '')
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!cleaned || UNSAFE_KEYS.has(cleaned) || cleaned === 'all' || cleaned === 'scoped') {
    return undefined;
  }
  if (cleaned.includes('sonnet')) return 'sonnet';
  if (cleaned.includes('opus')) return 'opus';
  if (cleaned.includes('fable')) return 'fable';
  return cleaned;
}

function parseExtraUsageBlock(raw: unknown): ExtraUsageInfo | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  const enabled = asBoolean(raw.is_enabled) ?? asBoolean(raw.enabled);
  const usedUsd =
    asNumber(raw.used_usd) !== undefined
      ? round2(Math.max(0, raw.used_usd as number))
      : asNumber(raw.used_cents) !== undefined
        ? round2(Math.max(0, (raw.used_cents as number) / 100))
        : asNumber(raw.used_credits) !== undefined
          ? round2(Math.max(0, (raw.used_credits as number) / 100))
          : undefined;

  const limitUsd =
    asNumber(raw.limit_usd) !== undefined
      ? round2(Math.max(0, raw.limit_usd as number))
      : asNumber(raw.monthly_limit_usd) !== undefined
        ? round2(Math.max(0, raw.monthly_limit_usd as number))
        : asNumber(raw.limit_cents) !== undefined
          ? round2(Math.max(0, (raw.limit_cents as number) / 100))
          : asNumber(raw.monthly_limit) !== undefined
            ? round2(Math.max(0, (raw.monthly_limit as number) / 100))
            : undefined;

  const remainingUsd =
    asNumber(raw.remaining_usd) !== undefined
      ? round2(Math.max(0, raw.remaining_usd as number))
      : asNumber(raw.remaining_credits) !== undefined
        ? round2(Math.max(0, (raw.remaining_credits as number) / 100))
        : usedUsd !== undefined && limitUsd !== undefined
          ? round2(Math.max(0, limitUsd - usedUsd))
          : undefined;

  const rawUtil = asNumber(raw.utilization) ?? asNumber(raw.used_percentage);
  const utilization =
    rawUtil !== undefined
      ? round1(Math.max(0, rawUtil))
      : usedUsd !== undefined && limitUsd !== undefined && limitUsd > 0
        ? round1((usedUsd / limitUsd) * 100)
        : undefined;

  if (
    enabled === undefined &&
    usedUsd === undefined &&
    limitUsd === undefined &&
    utilization === undefined
  ) {
    return undefined;
  }

  const currency = asTrimmedString(raw.currency)?.toUpperCase() ?? 'USD';
  const resetsAt = parseResetTimestampMs(raw.resets_at ?? raw.resetsAt);

  return {
    enabled: enabled ?? true,
    ...(utilization !== undefined ? { utilization } : {}),
    ...(usedUsd !== undefined ? { usedUsd } : {}),
    ...(limitUsd !== undefined ? { limitUsd } : {}),
    ...(remainingUsd !== undefined ? { remainingUsd } : {}),
    currency,
    ...(resetsAt !== undefined ? { resetsAt } : {}),
  };
}

/**
 * Parse an Anthropic `/api/oauth/usage` response supporting both legacy flat buckets
 * (`five_hour`, `seven_day`, `seven_day_sonnet`, `seven_day_opus`, `seven_day_fable`, `extra_usage`)
 * and newer `limits[]` arrays (`session`, `weekly_all`, `weekly_scoped` for sonnet/opus/fable).
 */
export function parseClaudeUsageApiResponse(payload: unknown): ParsedClaudeUsageData | null {
  if (!isRecord(payload)) {
    return null;
  }

  let fiveHour: QuotaBucket | undefined;
  let weekly: QuotaBucket | undefined;
  const modelQuotas: Record<string, QuotaBucket> = {};

  // 1. Newer `limits[]` array format takes precedence when present.
  if (Array.isArray(payload.limits)) {
    for (const entry of payload.limits) {
      if (!isRecord(entry)) {
        continue;
      }
      const rawType = (
        asTrimmedString(entry.type) ??
        asTrimmedString(entry.kind) ??
        asTrimmedString(entry.limit_type) ??
        asTrimmedString(entry.id) ??
        ''
      ).toLowerCase();

      if (rawType === 'session' || rawType === 'five_hour' || rawType === '5h') {
        const parsed = parseQuotaBucketEntry(entry, '5h', FIVE_HOUR_WINDOW_SECONDS);
        if (parsed) {
          fiveHour = parsed;
        }
      } else if (
        rawType === 'weekly_all' ||
        rawType === 'seven_day' ||
        rawType === 'weekly' ||
        rawType === '7d'
      ) {
        const parsed = parseQuotaBucketEntry(entry, '7d', SEVEN_DAY_WINDOW_SECONDS);
        if (parsed) {
          weekly = parsed;
        }
      } else if (
        rawType === 'weekly_scoped' ||
        rawType.startsWith('weekly_') ||
        rawType.startsWith('seven_day_')
      ) {
        const scopeObj = isRecord(entry.scope) ? entry.scope : undefined;
        const scopeModelObj = isRecord(scopeObj?.model)
          ? scopeObj.model
          : isRecord(entry.model)
            ? entry.model
            : undefined;
        const scopeCandidate =
          asTrimmedString(entry.scope) ??
          asTrimmedString(scopeModelObj?.display_name) ??
          asTrimmedString(scopeModelObj?.name) ??
          asTrimmedString(scopeModelObj?.id) ??
          asTrimmedString(scopeObj?.display_name) ??
          asTrimmedString(scopeObj?.name) ??
          asTrimmedString(scopeObj?.id) ??
          asTrimmedString(entry.model) ??
          asTrimmedString(entry.model_family) ??
          asTrimmedString(entry.bucket) ??
          asTrimmedString(entry.name) ??
          (rawType !== 'weekly_scoped' ? rawType : undefined);
        const scopeKey = normalizeModelScopeKey(scopeCandidate);
        if (scopeKey) {
          const parsed = parseQuotaBucketEntry(entry, scopeKey, SEVEN_DAY_WINDOW_SECONDS);
          if (parsed) {
            modelQuotas[scopeKey] = parsed;
          }
        }
      }
    }
  }

  // 2. Legacy flat buckets fill any fields not provided by `limits[]`.
  if (!fiveHour) {
    fiveHour = parseQuotaBucketEntry(payload.five_hour, '5h', FIVE_HOUR_WINDOW_SECONDS);
  }
  if (!weekly) {
    weekly = parseQuotaBucketEntry(payload.seven_day, '7d', SEVEN_DAY_WINDOW_SECONDS);
  }

  const legacyScoped: ReadonlyArray<readonly [string, string]> = [
    ['seven_day_sonnet', 'sonnet'],
    ['seven_day_opus', 'opus'],
    ['seven_day_fable', 'fable'],
  ];
  for (const [rawKey, targetKey] of legacyScoped) {
    if (!modelQuotas[targetKey]) {
      const parsed = parseQuotaBucketEntry(payload[rawKey], targetKey, SEVEN_DAY_WINDOW_SECONDS);
      if (parsed) {
        modelQuotas[targetKey] = parsed;
      }
    }
  }

  const extraUsage = parseExtraUsageBlock(payload.extra_usage);
  const hasModelQuotas = Object.keys(modelQuotas).length > 0;

  if (!fiveHour && !weekly && !hasModelQuotas && !extraUsage) {
    return null;
  }

  return {
    ...(fiveHour ? { fiveHour } : {}),
    ...(weekly ? { weekly } : {}),
    ...(hasModelQuotas ? { modelQuotas } : {}),
    ...(extraUsage ? { extraUsage } : {}),
  };
}

function getUtcMonthKey(epochMs: number): string {
  const d = new Date(epochMs);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

function getUtcDateKey(epochMs: number): string {
  const d = new Date(epochMs);
  return `${getUtcMonthKey(epochMs)}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

function isBucketExpired(bucket: QuotaBucket, now: number): boolean {
  const resetsAt = parseResetTimestampMs(bucket.resetsAt);
  return resetsAt !== undefined && resetsAt <= now;
}

/**
 * Discard any reset windows that have already elapsed by `now` (e.g. during stale fallback).
 */
export function pruneExpiredUsageWindows(
  data: ParsedClaudeUsageData,
  fetchedAt: number,
  now: number,
): ParsedClaudeUsageData | null {
  const fiveHour =
    data.fiveHour && !isBucketExpired(data.fiveHour, now) ? data.fiveHour : undefined;
  const weekly = data.weekly && !isBucketExpired(data.weekly, now) ? data.weekly : undefined;

  let modelQuotas: Record<string, QuotaBucket> | undefined;
  if (data.modelQuotas) {
    const kept: Record<string, QuotaBucket> = {};
    for (const [key, bucket] of Object.entries(data.modelQuotas)) {
      if (!UNSAFE_KEYS.has(key) && !isBucketExpired(bucket, now)) {
        kept[key] = bucket;
      }
    }
    if (Object.keys(kept).length > 0) {
      modelQuotas = kept;
    }
  }

  let extraUsage = data.extraUsage;
  if (extraUsage) {
    const extraResetsAt = parseResetTimestampMs(extraUsage.resetsAt);
    const expiredByReset = extraResetsAt !== undefined && extraResetsAt <= now;
    const expiredByMonth =
      extraResetsAt === undefined && getUtcMonthKey(fetchedAt) !== getUtcMonthKey(now);
    if (expiredByReset || expiredByMonth) {
      extraUsage = undefined;
    }
  }

  if (!fiveHour && !weekly && !modelQuotas && !extraUsage) {
    return null;
  }

  return {
    ...(fiveHour ? { fiveHour } : {}),
    ...(weekly ? { weekly } : {}),
    ...(modelQuotas ? { modelQuotas } : {}),
    ...(extraUsage ? { extraUsage } : {}),
  };
}

/**
 * Count UTC calendar days remaining in the current UTC month, inclusive of today.
 */
export function countRemainingUtcDaysInMonth(now: number): number {
  const d = new Date(now);
  const year = d.getUTCFullYear();
  const month = d.getUTCMonth();
  const day = d.getUTCDate();
  const daysInMonth = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return Math.max(1, daysInMonth - day + 1);
}

/**
 * Count UTC weekdays (Monday..Friday) remaining in the current UTC month, inclusive of today.
 */
export function countRemainingUtcWeekdaysInMonth(now: number): number {
  const d = new Date(now);
  const year = d.getUTCFullYear();
  const month = d.getUTCMonth();
  const startDay = d.getUTCDate();
  const daysInMonth = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();

  let weekdays = 0;
  for (let day = startDay; day <= daysInMonth; day += 1) {
    const dow = new Date(Date.UTC(year, month, day)).getUTCDay();
    if (dow >= 1 && dow <= 5) {
      weekdays += 1;
    }
  }
  return weekdays;
}

/**
 * Compute remaining daily extra-usage budget in USD across remaining UTC calendar days
 * (default) or remaining UTC weekdays (`weekdaysOnly: true`) in the current UTC month.
 */
export function computeExtraUsageDailyBudget(
  remainingUsd: number,
  now: number,
  options?: { weekdaysOnly?: boolean },
): number {
  if (!Number.isFinite(remainingUsd) || remainingUsd <= 0) {
    return 0;
  }
  const divisor = options?.weekdaysOnly
    ? Math.max(1, countRemainingUtcWeekdaysInMonth(now))
    : countRemainingUtcDaysInMonth(now);
  return round2(remainingUsd / divisor);
}

/**
 * Parse an HTTP `Retry-After` header (delta-seconds or HTTP-date) into clamped backoff ms.
 */
export function parseRetryAfterMs(
  headerValue: string | null | undefined,
  now: number,
): number | undefined {
  if (!headerValue) {
    return undefined;
  }
  const trimmed = headerValue.trim();
  if (!trimmed) {
    return undefined;
  }
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return clamp(Math.ceil(seconds * 1_000), 1_000, CLAUDE_USAGE_MAX_BACKOFF_MS);
    }
    return undefined;
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return clamp(dateMs - now, 1_000, CLAUDE_USAGE_MAX_BACKOFF_MS);
  }
  return undefined;
}

function readJsonFileSecure(filePath: string): unknown {
  try {
    const dir = path.dirname(filePath);
    if (!isSecureCacheDir(dir, { requirePrivateMode: false })) {
      return null;
    }
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_CACHE_FILE_BYTES) {
      return null;
    }
    const raw = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

function writeJsonFileAtomic(filePath: string, payload: unknown, tmpPrefix: string): void {
  const dir = path.dirname(filePath);
  const rand = crypto.randomBytes(6).toString('hex');
  const tmpPath = path.join(dir, `.${tmpPrefix}.${process.pid}.${rand}.tmp`);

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
      // file does not exist yet
    }
    fs.writeFileSync(tmpPath, JSON.stringify(payload), {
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

function unlinkSafe(filePath: string): void {
  try {
    const stat = fs.lstatSync(filePath);
    if (stat.isFile() && !stat.isSymbolicLink()) {
      fs.unlinkSync(filePath);
    }
  } catch {
    // ignore missing/unremovable file
  }
}

function sanitizeCachedQuotaBucket(raw: unknown): QuotaBucket | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  const usedPercent = asNumber(raw.usedPercent);
  if (usedPercent === undefined || usedPercent < 0) {
    return undefined;
  }
  const label = asTrimmedString(raw.label);
  const remainingPercent = asNumber(raw.remainingPercent);
  const resetsAt = parseResetTimestampMs(raw.resetsAt);
  const windowSeconds = asNumber(raw.windowSeconds);
  return {
    ...(label ? { label } : {}),
    usedPercent,
    ...(remainingPercent !== undefined ? { remainingPercent } : {}),
    ...(resetsAt !== undefined ? { resetsAt } : {}),
    ...(windowSeconds !== undefined && windowSeconds > 0 ? { windowSeconds } : {}),
  };
}

function sanitizeCachedExtraUsage(raw: unknown): ExtraUsageInfo | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  const enabled = asBoolean(raw.enabled);
  if (enabled === undefined) {
    return undefined;
  }
  const utilization = asNumber(raw.utilization);
  const usedUsd = asNumber(raw.usedUsd);
  const limitUsd = asNumber(raw.limitUsd);
  const remainingUsd = asNumber(raw.remainingUsd);
  const currency = asTrimmedString(raw.currency);
  const resetsAt = parseResetTimestampMs(raw.resetsAt);
  return {
    enabled,
    ...(utilization !== undefined ? { utilization } : {}),
    ...(usedUsd !== undefined ? { usedUsd } : {}),
    ...(limitUsd !== undefined ? { limitUsd } : {}),
    ...(remainingUsd !== undefined ? { remainingUsd } : {}),
    ...(currency ? { currency } : {}),
    ...(resetsAt !== undefined ? { resetsAt } : {}),
  };
}

function sanitizeCachedUsageData(raw: unknown): ParsedClaudeUsageData | null {
  if (!isRecord(raw)) {
    return null;
  }
  const fiveHour = sanitizeCachedQuotaBucket(raw.fiveHour);
  const weekly = sanitizeCachedQuotaBucket(raw.weekly);
  let modelQuotas: Record<string, QuotaBucket> | undefined;
  if (isRecord(raw.modelQuotas)) {
    const cleaned: Record<string, QuotaBucket> = {};
    for (const [key, value] of Object.entries(raw.modelQuotas)) {
      if (UNSAFE_KEYS.has(key)) {
        continue;
      }
      const bucket = sanitizeCachedQuotaBucket(value);
      if (bucket) {
        cleaned[key] = bucket;
      }
    }
    if (Object.keys(cleaned).length > 0) {
      modelQuotas = cleaned;
    }
  }
  const extraUsage = sanitizeCachedExtraUsage(raw.extraUsage);
  if (!fiveHour && !weekly && !modelQuotas && !extraUsage) {
    return null;
  }
  return {
    ...(fiveHour ? { fiveHour } : {}),
    ...(weekly ? { weekly } : {}),
    ...(modelQuotas ? { modelQuotas } : {}),
    ...(extraUsage ? { extraUsage } : {}),
  };
}

function readUsageCache(filePath: string, now: number): UsageCacheEnvelope | null {
  const parsed = readJsonFileSecure(filePath);
  if (!isRecord(parsed)) {
    return null;
  }
  const fetchedAt = asNumber(parsed.fetchedAt);
  const loginFingerprint = asTrimmedString(parsed.loginFingerprint);
  if (
    fetchedAt === undefined ||
    fetchedAt <= 0 ||
    fetchedAt > now + CLAUDE_USAGE_MAX_FUTURE_SKEW_MS ||
    !loginFingerprint
  ) {
    return null;
  }
  const data = sanitizeCachedUsageData(parsed.data);
  if (!data) {
    return null;
  }

  return {
    fetchedAt,
    loginFingerprint,
    data,
  };
}

function readUsageBackoff(filePath: string, now: number): UsageBackoffEnvelope | null {
  const parsed = readJsonFileSecure(filePath);
  if (!isRecord(parsed)) {
    return null;
  }
  const createdAt = asNumber(parsed.createdAt);
  const until = asNumber(parsed.until);
  const reason = asTrimmedString(parsed.reason);
  if (
    createdAt === undefined ||
    until === undefined ||
    !reason ||
    createdAt > now + CLAUDE_USAGE_MAX_FUTURE_SKEW_MS ||
    until > now + CLAUDE_USAGE_MAX_BACKOFF_MS + CLAUDE_USAGE_MAX_FUTURE_SKEW_MS
  ) {
    return null;
  }
  const loginFingerprint = asTrimmedString(parsed.loginFingerprint);
  return {
    createdAt,
    until,
    reason,
    ...(loginFingerprint ? { loginFingerprint } : {}),
  };
}

function readDailyBaselineFile(filePath: string): DailyBaselineFile {
  const parsed = readJsonFileSecure(filePath);
  if (!isRecord(parsed) || !isRecord(parsed.accounts)) {
    return { accounts: {} };
  }
  const accounts: Record<string, DailyUsageBaselineEntry> = {};
  for (const [key, value] of Object.entries(parsed.accounts)) {
    if (UNSAFE_KEYS.has(key) || !isRecord(value)) {
      continue;
    }
    const date = asTrimmedString(value.date);
    const month = asTrimmedString(value.month);
    const startOfDayUsd = asNumber(value.startOfDayUsd);
    const lastTotalUsd = asNumber(value.lastTotalUsd);
    const updatedAt = asNumber(value.updatedAt);
    if (
      date &&
      month &&
      startOfDayUsd !== undefined &&
      startOfDayUsd >= 0 &&
      lastTotalUsd !== undefined &&
      lastTotalUsd >= 0 &&
      updatedAt !== undefined
    ) {
      accounts[key] = {
        date,
        month,
        startOfDayUsd,
        lastTotalUsd,
        updatedAt,
      };
    }
  }
  return { accounts };
}

/**
 * Update and persist the UTC daily extra-usage baseline in `<usageDir>/daily.json`,
 * resetting to 0 on the 1st of the UTC month and carrying the previous day's last seen
 * total across UTC midnight, and return today's spend in USD.
 */
export function updateDailyExtraUsageBaseline(
  usageDir: string,
  accountKey: string,
  currentTotalUsd: number,
  now: number,
): number {
  const safeTotal = round2(Math.max(0, currentTotalUsd));
  const dailyPath = path.join(usageDir, 'daily.json');
  const file = readDailyBaselineFile(dailyPath);
  const rawPrev = !UNSAFE_KEYS.has(accountKey) ? file.accounts[accountKey] : undefined;
  const prev =
    rawPrev && rawPrev.updatedAt <= now + CLAUDE_USAGE_MAX_FUTURE_SKEW_MS ? rawPrev : undefined;

  const d = new Date(now);
  const currentDay = d.getUTCDate();
  const currentMonth = getUtcMonthKey(now);
  const currentDate = getUtcDateKey(now);

  let startOfDayUsd: number;
  if (!prev || prev.month !== currentMonth) {
    startOfDayUsd = currentDay === 1 ? 0 : safeTotal;
  } else if (prev.date !== currentDate) {
    if (prev.date < currentDate) {
      startOfDayUsd = Math.min(prev.lastTotalUsd, safeTotal);
    } else {
      startOfDayUsd = Math.min(prev.startOfDayUsd, safeTotal);
    }
  } else if (safeTotal < prev.startOfDayUsd) {
    startOfDayUsd = currentDay === 1 ? 0 : safeTotal;
  } else {
    startOfDayUsd = prev.startOfDayUsd;
  }

  const todayUsd = round2(Math.max(0, safeTotal - startOfDayUsd));

  if (!UNSAFE_KEYS.has(accountKey)) {
    file.accounts[accountKey] = {
      date: currentDate,
      month: currentMonth,
      startOfDayUsd,
      lastTotalUsd: safeTotal,
      updatedAt: now,
    };
    writeJsonFileAtomic(dailyPath, file, 'daily');
  }

  return todayUsd;
}

function readTranscriptIdleMs(transcriptPath: string | undefined, now: number): number | undefined {
  if (!transcriptPath || transcriptPath.trim().length === 0) {
    return undefined;
  }
  try {
    const stat = fs.statSync(transcriptPath);
    if (!stat.isFile()) {
      return undefined;
    }
    return Math.max(0, now - stat.mtimeMs);
  } catch {
    return undefined;
  }
}

interface FetchUsageResult {
  data?: ParsedClaudeUsageData;
  backoffMs?: number;
  backoffReason?: string;
}

async function fetchClaudeUsageApi(
  accessToken: string,
  now: number,
  options?: ClaudeUsageEnrichOptions,
): Promise<FetchUsageResult> {
  const timeoutMs = Math.max(100, Math.floor(options?.timeoutMs ?? CLAUDE_USAGE_TIMEOUT_MS));
  const headers: Record<string, string> = {
    Authorization: `Bearer ${accessToken}`,
    Accept: 'application/json',
    'anthropic-beta': 'oauth-2025-04-20',
    'User-Agent': 'xstatusline',
  };
  const proxyEnv = options?.env ?? (options?.fetchImpl ? {} : process.env);

  try {
    const response = await fetchWithProxySupport(
      CLAUDE_USAGE_API_URL,
      headers,
      timeoutMs,
      proxyEnv,
      {
        ...(options?.fetchImpl ? { directFetch: options.fetchImpl, useSystemProxy: false } : {}),
      },
    );

    if (response.status === 429) {
      const retryAfterMs =
        parseRetryAfterMs(response.headers?.get?.('retry-after'), now) ??
        CLAUDE_USAGE_ERROR_BACKOFF_MS;
      return { backoffMs: retryAfterMs, backoffReason: 'http-429' };
    }

    if (!response.ok) {
      return {
        backoffMs: CLAUDE_USAGE_ERROR_BACKOFF_MS,
        backoffReason: `http-${response.status}`,
      };
    }

    const body = await readBoundedJsonResponse(response);
    const parsed = parseClaudeUsageApiResponse(body);
    if (!parsed) {
      return { backoffMs: CLAUDE_USAGE_ERROR_BACKOFF_MS, backoffReason: 'parse-error' };
    }

    return { data: parsed };
  } catch {
    return { backoffMs: CLAUDE_USAGE_ERROR_BACKOFF_MS, backoffReason: 'network-error' };
  }
}

/**
 * Enrich a Claude `NormalizedStatusContext` with OAuth usage API telemetry:
 * - `status.quotas.extraUsage` (including UTC `todayUsd` and `dailyBudgetUsd`)
 * - `status.quotas.modelQuotas` (`sonnet`, `opus`, `fable`)
 * - `status.quotas.fiveHour` and `status.quotas.weekly` when missing or idle > 3 min.
 */
export async function enrichClaudeUsage(
  status: NormalizedStatusContext,
  options?: ClaudeUsageEnrichOptions,
): Promise<NormalizedStatusContext> {
  if (status.harness.id !== 'claude') {
    return status;
  }

  try {
    const now = options?.now ?? Date.now();
    const claudeDir = resolveClaudeDir(options);
    const profileHash = hashCacheKey(claudeDir);
    const usageDir = resolveUsageDir(options);
    const cachePath = path.join(usageDir, `usage-${profileHash}.json`);
    const backoffPath = path.join(usageDir, `backoff-${profileHash}.json`);
    const cacheTtlMs = Math.max(0, options?.cacheTtlMs ?? CLAUDE_USAGE_CACHE_TTL_MS);

    const existingBackoff = readUsageBackoff(backoffPath, now);
    if (
      existingBackoff &&
      existingBackoff.reason === 'no-credentials' &&
      now < existingBackoff.until
    ) {
      return status;
    }

    const creds = await lookupClaudeCredentials(options);
    if (!creds) {
      writeJsonFileAtomic(
        backoffPath,
        {
          createdAt: now,
          until: now + CLAUDE_USAGE_NO_CRED_BACKOFF_MS,
          reason: 'no-credentials',
        } satisfies UsageBackoffEnvelope,
        'backoff',
      );
      return status;
    }

    const loginFingerprint = computeLoginFingerprint(creds);
    const rawCached = readUsageCache(cachePath, now);
    const cached = rawCached && rawCached.loginFingerprint === loginFingerprint ? rawCached : null;

    const isFreshCache = cached !== null && now - cached.fetchedAt < cacheTtlMs;
    const isBackoffActive =
      existingBackoff !== null &&
      now < existingBackoff.until &&
      (!existingBackoff.loginFingerprint || existingBackoff.loginFingerprint === loginFingerprint);

    let effectiveData: ParsedClaudeUsageData | null = null;

    if (isFreshCache && cached) {
      effectiveData = pruneExpiredUsageWindows(cached.data, cached.fetchedAt, now);
    } else if (isNetworkAllowed(options) && !isBackoffActive) {
      const fetchResult = await fetchClaudeUsageApi(creds.accessToken, now, options);
      if (fetchResult.data) {
        unlinkSafe(backoffPath);
        writeJsonFileAtomic(
          cachePath,
          {
            fetchedAt: now,
            loginFingerprint,
            data: fetchResult.data,
          } satisfies UsageCacheEnvelope,
          'usage',
        );
        effectiveData = pruneExpiredUsageWindows(fetchResult.data, now, now);
      } else {
        writeJsonFileAtomic(
          backoffPath,
          {
            createdAt: now,
            until: now + (fetchResult.backoffMs ?? CLAUDE_USAGE_ERROR_BACKOFF_MS),
            reason: fetchResult.backoffReason ?? 'network-error',
            loginFingerprint,
          } satisfies UsageBackoffEnvelope,
          'backoff',
        );
        effectiveData = cached
          ? pruneExpiredUsageWindows(cached.data, cached.fetchedAt, now)
          : null;
      }
    } else if (cached) {
      effectiveData = pruneExpiredUsageWindows(cached.data, cached.fetchedAt, now);
    }

    if (!effectiveData) {
      return status;
    }

    const idleMs =
      options?.idleMs !== undefined
        ? options.idleMs
        : options?.lastActivityAt !== undefined
          ? Math.max(0, now - options.lastActivityAt)
          : readTranscriptIdleMs(status.session.transcriptPath, now);
    const shouldRefreshNativeLimits =
      options?.forceRefreshRateLimits === true ||
      (idleMs !== undefined && idleMs > CLAUDE_USAGE_IDLE_REFRESH_MS);

    const existingQuotas = status.quotas;
    let nextFiveHour = existingQuotas?.fiveHour;
    let nextWeekly = existingQuotas?.weekly;
    let nextModelQuotas = existingQuotas?.modelQuotas
      ? { ...existingQuotas.modelQuotas }
      : undefined;
    let nextExtraUsage = existingQuotas?.extraUsage;
    let changed = false;

    if (effectiveData.fiveHour && (!nextFiveHour || shouldRefreshNativeLimits)) {
      nextFiveHour = effectiveData.fiveHour;
      changed = true;
    }

    if (effectiveData.weekly && (!nextWeekly || shouldRefreshNativeLimits)) {
      nextWeekly = effectiveData.weekly;
      changed = true;
    }

    if (effectiveData.modelQuotas) {
      for (const [key, bucket] of Object.entries(effectiveData.modelQuotas)) {
        if (UNSAFE_KEYS.has(key)) {
          continue;
        }
        if (!nextModelQuotas?.[key] || shouldRefreshNativeLimits) {
          nextModelQuotas = { ...(nextModelQuotas ?? {}), [key]: bucket };
          changed = true;
        }
      }
    }

    if (effectiveData.extraUsage) {
      const eu = { ...effectiveData.extraUsage };
      if (eu.enabled && eu.usedUsd !== undefined) {
        eu.todayUsd = updateDailyExtraUsageBaseline(usageDir, loginFingerprint, eu.usedUsd, now);
      }
      if (eu.enabled && eu.remainingUsd !== undefined) {
        eu.dailyBudgetUsd = computeExtraUsageDailyBudget(eu.remainingUsd, now);
      }
      nextExtraUsage = eu;
      changed = true;
    }

    if (!changed) {
      return status;
    }

    return {
      ...status,
      quotas: {
        ...existingQuotas,
        ...(nextFiveHour ? { fiveHour: nextFiveHour } : {}),
        ...(nextWeekly ? { weekly: nextWeekly } : {}),
        ...(nextModelQuotas ? { modelQuotas: nextModelQuotas } : {}),
        ...(nextExtraUsage ? { extraUsage: nextExtraUsage } : {}),
      },
    };
  } catch {
    return status;
  }
}
