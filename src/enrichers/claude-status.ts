import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  NormalizedStatusContext,
  ServiceStatusHistoryLevel,
  ServiceStatusInfo,
} from '../core/types.js';
import { getDefaultCacheDir, isSecureCacheDir } from './cache.js';
import {
  fetchWithProxySupport,
  readBoundedJsonResponse,
  type HttpProxyFetchFn,
} from './http-proxy.js';

export const CLAUDE_STATUS_SUMMARY_URL = 'https://status.claude.com/api/v2/summary.json';
export const CLAUDE_STATUS_INCIDENTS_URL = 'https://status.claude.com/api/v2/incidents.json';
export const CLAUDE_STATUS_CACHE_TTL_MS = 5 * 60 * 1_000;
export const CLAUDE_STATUS_STALE_TTL_MS = 60 * 60 * 1_000;
export const CLAUDE_STATUS_ERROR_BACKOFF_MS = 60 * 1_000;
export const CLAUDE_STATUS_TIMEOUT_MS = 5_000;
export const CLAUDE_STATUS_HISTORY_BUCKETS = 8;
export const CLAUDE_STATUS_BUCKET_MS = 6 * 3_600_000;
const MAX_FUTURE_SKEW_MS = 180_000;
const MAX_CACHE_FILE_BYTES = 512 * 1024;
const CACHE_FILENAME = 'claude-status.json';

export interface ClaudeStatusEnrichOptions {
  cacheDir?: string;
  env?: NodeJS.ProcessEnv;
  now?: number;
  allowNetwork?: boolean;
  timeoutMs?: number;
  fetchImpl?: HttpProxyFetchFn;
}

interface ClaudeStatusCacheEntry {
  fetchedAt?: number;
  lastAttemptAt?: number;
  indicator?: string;
  description?: string;
  history?: ServiceStatusHistoryLevel[];
}

interface ClaudeStatusDataEntry {
  fetchedAt: number;
  indicator: string;
  description?: string;
  history: ServiceStatusHistoryLevel[];
}

interface ParsedClaudeStatusCache {
  data?: ClaudeStatusDataEntry;
  lastAttemptAt?: number;
}

const IMPACT_SEVERITY: Record<ServiceStatusHistoryLevel, number> = {
  none: 0,
  minor: 1,
  major: 2,
  critical: 3,
};

const SEVERITY_TO_LEVEL: readonly ServiceStatusHistoryLevel[] = [
  'none',
  'minor',
  'major',
  'critical',
];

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

function isHistoryLevel(value: unknown): value is ServiceStatusHistoryLevel {
  return value === 'none' || value === 'minor' || value === 'major' || value === 'critical';
}

function normalizeIncidentImpact(raw: unknown): ServiceStatusHistoryLevel {
  const lowered = asTrimmedString(raw)?.toLowerCase();
  if (lowered === 'critical') return 'critical';
  if (lowered === 'major') return 'major';
  if (lowered === 'minor') return 'minor';
  return 'none';
}

function isNoNetworkEnv(env: NodeJS.ProcessEnv): boolean {
  const flag = env.XSTATUSLINE_NO_NETWORK?.trim().toLowerCase();
  return flag === '1' || flag === 'true' || flag === 'yes';
}

function isNetworkAllowed(options?: ClaudeStatusEnrichOptions): boolean {
  if (options?.allowNetwork !== undefined) {
    return options.allowNetwork;
  }
  const env = options?.env ?? process.env;
  if (isNoNetworkEnv(env)) {
    return false;
  }
  return true;
}

function parseTimestampMs(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw < 1_000_000_000_000 ? Math.round(raw * 1_000) : Math.round(raw);
  }
  const str = asTrimmedString(raw);
  if (!str) {
    return undefined;
  }
  const parsed = Date.parse(str);
  return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : undefined;
}

/**
 * Compute 8 contiguous six-hour severity buckets over `[now - 48h, now]` (oldest to newest),
 * taking the worst overlapping incident impact (`none | minor | major | critical`) per bucket.
 */
export function computeClaudeStatusHistory(
  incidents: unknown,
  now: number,
): ServiceStatusHistoryLevel[] {
  const maxSeverity = new Array<number>(CLAUDE_STATUS_HISTORY_BUCKETS).fill(0);
  if (!Array.isArray(incidents) || !Number.isFinite(now)) {
    return maxSeverity.map(() => 'none');
  }

  const windowStart = now - CLAUDE_STATUS_HISTORY_BUCKETS * CLAUDE_STATUS_BUCKET_MS;

  for (const item of incidents) {
    if (!isRecord(item)) {
      continue;
    }
    const level = normalizeIncidentImpact(item.impact);
    const severity = IMPACT_SEVERITY[level];
    if (severity <= 0) {
      continue;
    }

    const startMs = parseTimestampMs(item.started_at) ?? parseTimestampMs(item.created_at);
    if (startMs === undefined) {
      continue;
    }

    const statusStr = asTrimmedString(item.status)?.toLowerCase();
    const resolvedMs = parseTimestampMs(item.resolved_at);
    let endMs: number;
    if (resolvedMs !== undefined) {
      endMs = resolvedMs;
    } else if (
      statusStr === 'resolved' ||
      statusStr === 'postmortem' ||
      statusStr === 'completed'
    ) {
      endMs = parseTimestampMs(item.updated_at) ?? startMs;
    } else {
      // Unresolved / ongoing incident extends through `now`.
      endMs = now;
    }

    if (endMs < startMs) {
      endMs = startMs;
    }

    if (endMs < windowStart || startMs > now) {
      continue;
    }

    for (let i = 0; i < CLAUDE_STATUS_HISTORY_BUCKETS; i += 1) {
      const bucketStart = windowStart + i * CLAUDE_STATUS_BUCKET_MS;
      const bucketEnd = bucketStart + CLAUDE_STATUS_BUCKET_MS;
      const isLastBucket = i === CLAUDE_STATUS_HISTORY_BUCKETS - 1;

      const overlaps =
        startMs === endMs
          ? startMs >= bucketStart && (isLastBucket ? startMs <= bucketEnd : startMs < bucketEnd)
          : startMs < bucketEnd && endMs > bucketStart;

      if (overlaps && severity > maxSeverity[i]!) {
        maxSeverity[i] = severity;
      }
    }
  }

  return maxSeverity.map((sev) => SEVERITY_TO_LEVEL[sev] ?? 'none');
}

function resolveCacheDir(options?: ClaudeStatusEnrichOptions): string {
  if (options?.cacheDir && options.cacheDir.trim().length > 0) {
    return path.resolve(options.cacheDir.trim());
  }
  return getDefaultCacheDir(options?.env ?? process.env);
}

function readStatusCache(cacheDir: string, now: number): ParsedClaudeStatusCache | null {
  try {
    if (!isSecureCacheDir(cacheDir, { requirePrivateMode: false })) {
      return null;
    }
    const filePath = path.join(cacheDir, CACHE_FILENAME);
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_CACHE_FILE_BYTES) {
      return null;
    }
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) {
      return null;
    }

    const rawLastAttemptAt =
      typeof parsed.lastAttemptAt === 'number' ? parsed.lastAttemptAt : Number.NaN;
    const lastAttemptAt =
      Number.isFinite(rawLastAttemptAt) &&
      rawLastAttemptAt > 0 &&
      rawLastAttemptAt <= now + MAX_FUTURE_SKEW_MS
        ? rawLastAttemptAt
        : undefined;

    let data: ClaudeStatusDataEntry | undefined;
    const fetchedAt = typeof parsed.fetchedAt === 'number' ? parsed.fetchedAt : Number.NaN;
    const indicator = asTrimmedString(parsed.indicator);
    if (
      Number.isFinite(fetchedAt) &&
      fetchedAt > 0 &&
      fetchedAt <= now + MAX_FUTURE_SKEW_MS &&
      indicator
    ) {
      const description = asTrimmedString(parsed.description);
      const history =
        Array.isArray(parsed.history) &&
        parsed.history.length === CLAUDE_STATUS_HISTORY_BUCKETS &&
        parsed.history.every(isHistoryLevel)
          ? parsed.history
          : new Array<ServiceStatusHistoryLevel>(CLAUDE_STATUS_HISTORY_BUCKETS).fill('none');
      data = {
        fetchedAt,
        indicator,
        ...(description ? { description } : {}),
        history,
      };
    }

    if (!data && lastAttemptAt === undefined) {
      return null;
    }

    return {
      ...(data ? { data } : {}),
      ...(lastAttemptAt !== undefined ? { lastAttemptAt } : {}),
    };
  } catch {
    return null;
  }
}

function writeStatusCacheAtomic(cacheDir: string, entry: ClaudeStatusCacheEntry): void {
  const rand = crypto.randomBytes(6).toString('hex');
  const tmpPath = path.join(cacheDir, `.claude-status.${process.pid}.${rand}.tmp`);
  const targetPath = path.join(cacheDir, CACHE_FILENAME);

  try {
    fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    if (!isSecureCacheDir(cacheDir, { requirePrivateMode: false })) {
      return;
    }
    try {
      const existing = fs.lstatSync(targetPath);
      if (existing.isSymbolicLink() || existing.isDirectory()) {
        return;
      }
    } catch {
      // target file does not exist yet
    }
    fs.writeFileSync(tmpPath, JSON.stringify(entry), {
      encoding: 'utf8',
      mode: 0o600,
      flag: 'wx',
    });
    fs.renameSync(tmpPath, targetPath);
  } catch {
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
    } catch {
      // ignore cleanup errors
    }
  }
}

async function fetchStatusJson(
  url: string,
  timeoutMs: number,
  options?: ClaudeStatusEnrichOptions,
): Promise<unknown> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'User-Agent': 'xstatusline',
  };
  const proxyEnv = options?.env ?? (options?.fetchImpl ? {} : process.env);
  const response = await fetchWithProxySupport(url, headers, timeoutMs, proxyEnv, {
    ...(options?.fetchImpl ? { directFetch: options.fetchImpl, useSystemProxy: false } : {}),
  });
  if (!response.ok) {
    throw new Error(`HTTP_${response.status}`);
  }
  return readBoundedJsonResponse(response);
}

function mergeIncidentLists(primary: unknown, fallback: unknown): unknown[] {
  const merged: unknown[] = [];
  const seenIds = new Set<string>();

  const pushFrom = (list: unknown): void => {
    if (!Array.isArray(list)) {
      return;
    }
    for (const item of list) {
      if (!isRecord(item)) {
        continue;
      }
      const id = asTrimmedString(item.id);
      if (id) {
        if (seenIds.has(id)) {
          continue;
        }
        seenIds.add(id);
      }
      merged.push(item);
    }
  };

  pushFrom(primary);
  pushFrom(fallback);
  return merged;
}

async function fetchLiveClaudeStatus(
  now: number,
  options?: ClaudeStatusEnrichOptions,
): Promise<ClaudeStatusDataEntry | null> {
  const timeoutMs = Math.max(100, Math.floor(options?.timeoutMs ?? CLAUDE_STATUS_TIMEOUT_MS));

  const [summaryRes, incidentsRes] = await Promise.allSettled([
    fetchStatusJson(CLAUDE_STATUS_SUMMARY_URL, timeoutMs, options),
    fetchStatusJson(CLAUDE_STATUS_INCIDENTS_URL, timeoutMs, options),
  ]);

  if (summaryRes.status !== 'fulfilled' || !isRecord(summaryRes.value)) {
    return null;
  }

  const summary = summaryRes.value;
  const statusBlock = isRecord(summary.status) ? summary.status : undefined;
  const indicator = asTrimmedString(statusBlock?.indicator);
  if (!indicator) {
    return null;
  }

  const description = asTrimmedString(statusBlock?.description);
  const incidentsPayload =
    incidentsRes.status === 'fulfilled' && isRecord(incidentsRes.value)
      ? incidentsRes.value.incidents
      : undefined;
  const combinedIncidents = mergeIncidentLists(incidentsPayload, summary.incidents);
  const history = computeClaudeStatusHistory(combinedIncidents, now);

  return {
    fetchedAt: now,
    indicator,
    ...(description ? { description } : {}),
    history,
  };
}

function toServiceStatusInfo(entry: ClaudeStatusDataEntry, stale: boolean): ServiceStatusInfo {
  return {
    indicator: entry.indicator,
    ...(entry.description ? { description: entry.description } : {}),
    history: entry.history,
    stale,
  };
}

/**
 * Enrich a Claude `NormalizedStatusContext` with live/cached Claude service status and 48h
 * incident history (`status.harness.serviceStatus`) from `status.claude.com`.
 */
export async function enrichClaudeStatus(
  status: NormalizedStatusContext,
  options?: ClaudeStatusEnrichOptions,
): Promise<NormalizedStatusContext> {
  if (status.harness.id !== 'claude') {
    return status;
  }

  try {
    const now = options?.now ?? Date.now();
    const cacheDir = resolveCacheDir(options);
    const cached = readStatusCache(cacheDir, now);
    const cachedData = cached?.data;
    const cacheAgeMs = cachedData ? now - cachedData.fetchedAt : Number.POSITIVE_INFINITY;
    const isWithinErrorBackoff =
      cached?.lastAttemptAt !== undefined &&
      now - cached.lastAttemptAt < CLAUDE_STATUS_ERROR_BACKOFF_MS;

    let serviceStatus: ServiceStatusInfo;

    if (cachedData && cacheAgeMs < CLAUDE_STATUS_CACHE_TTL_MS) {
      serviceStatus = toServiceStatusInfo(cachedData, false);
    } else if (isNetworkAllowed(options) && !isWithinErrorBackoff) {
      const live = await fetchLiveClaudeStatus(now, options);
      if (live) {
        writeStatusCacheAtomic(cacheDir, live);
        serviceStatus = toServiceStatusInfo(live, false);
      } else {
        // Persist `lastAttemptAt` while preserving any valid cached data so rapid host
        // refreshes (e.g. Claude `refreshInterval: 5`) do not block 5s on every tick.
        const preservedData =
          cachedData && cacheAgeMs < CLAUDE_STATUS_STALE_TTL_MS ? cachedData : undefined;
        writeStatusCacheAtomic(cacheDir, {
          ...(preservedData ? preservedData : {}),
          lastAttemptAt: now,
        });
        if (preservedData) {
          serviceStatus = toServiceStatusInfo(preservedData, true);
        } else {
          serviceStatus = { indicator: '?' };
        }
      }
    } else if (cachedData && cacheAgeMs < CLAUDE_STATUS_STALE_TTL_MS) {
      serviceStatus = toServiceStatusInfo(cachedData, true);
    } else {
      serviceStatus = { indicator: '?' };
    }

    return {
      ...status,
      harness: {
        ...status.harness,
        serviceStatus,
      },
    };
  } catch {
    return {
      ...status,
      harness: {
        ...status.harness,
        serviceStatus: { indicator: '?' },
      },
    };
  }
}
