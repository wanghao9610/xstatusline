import fs from 'node:fs';
import path from 'node:path';
import type { NormalizedStatusContext } from '../core/types.js';
import { boundedSpawn } from '../utils/bounded-spawn.js';
import {
  acquireProcLock,
  registerProcLockChild,
  releaseProcLock,
  type ProcLockHandle,
} from '../utils/proc-lock.js';
import { type CacheEntry, getDefaultCacheDir, readCacheEntry, writeCache } from './cache.js';
import { resolveWorkspaceCwdAsync, shouldPreferProbedVcs } from './git.js';

export interface JjCommandResult {
  ok: boolean;
  stdout: string;
  stderr?: string;
  transientError?: boolean;
  abandonedChildPids?: number[];
}

export type JjCommandExecutor = (
  command: string,
  args: string[],
  options: {
    cwd: string;
    timeoutMs: number;
    env: NodeJS.ProcessEnv;
    onSpawn?: (pid: number) => void;
    onAbandon?: (pid: number) => void;
  },
) => Promise<JjCommandResult>;

export interface JjMtimeFingerprint {
  jjRoot: string;
  opHeadsMtimeMs: number | null;
  checkoutMtimeMs?: number | null;
}

export interface JjEnrichOptions {
  /** CLI timeout in ms (default: 1_500). */
  timeoutMs?: number;
  /**
   * Optional soft timeout in ms for long-lived daemons (e.g. Codex MCP).
   * When a cold/expired `jj` probe exceeds this budget, returns stale cached data
   * (or `null` / unchanged status if cold) immediately while the deduplicated probe
   * finishes in the background and populates the cache for subsequent polls.
   */
  softTimeoutMs?: number;
  /** Cache TTL in ms (default: 2_000). Set to `0` to bypass caching. */
  cacheTtlMs?: number;
  /**
   * Optional cache TTL in seconds (overrides `cacheTtlMs` when provided).
   * Unlike `cacheTtlMs: 0` (which bypasses caching), `cacheTtlSeconds: 0` falls back to
   * the default 2_000ms TTL.
   */
  cacheTtlSeconds?: number;
  cacheDir?: string;
  now?: number;
  /** Environment override for deterministic tests. */
  env?: NodeJS.ProcessEnv;
  /** Injectable command executor for deterministic unit tests. */
  execCommand?: JjCommandExecutor;
  /** Optional pre-resolved workspace directory to avoid redundant `resolveWorkspaceCwdAsync` stats. */
  resolvedCwd?: string;
  /** Optional pre-resolved `.jj` root directory (`null` means known absent). */
  detectedRoot?: string | null;
  /** Optional observer invoked when `softTimeoutMs` expires during discovery or subprocess probing. */
  onSoftTimeout?: () => void;
}

export interface JjProbeResult {
  repoRoot?: string;
  worktree?: string;
  jjChangeId?: string;
  jjDescription?: string;
  jjBookmarks?: string[];
  branch?: string;
  dirty: boolean;
  insertions?: number;
  deletions?: number;
}

export interface ParsedJjLog {
  jjChangeId?: string;
  jjBookmarks?: string[];
  workspaces: string[];
  empty?: boolean;
  jjDescription?: string;
}

export interface ParsedJjDiffStat {
  filesChanged: number;
  insertions: number;
  deletions: number;
  hasChanges: boolean;
}

interface CachedJjProbe {
  ok: boolean;
  data?: JjProbeResult;
  fingerprint?: JjMtimeFingerprint | null;
  degraded?: boolean;
  positiveFetchedAt?: number;
  consecutiveTimeouts?: number;
  backoffUntil?: number;
}

interface InternalJjProbeOutcome {
  result: JjProbeResult | null;
  degraded: boolean;
}

interface InFlightJjProbe {
  fingerprint: JjMtimeFingerprint | null;
  promise: Promise<InternalJjProbeOutcome>;
}

export const JJ_READONLY_ARGS = [
  '--ignore-working-copy',
  '--no-pager',
  '--color',
  'never',
] as const;

export const JJ_LOG_TEMPLATE =
  '"change_id:" ++ change_id.short(8) ++ "\\n" ++ ' +
  '"bookmarks:" ++ local_bookmarks.map(|b| b.name()).join(",") ++ "\\n" ++ ' +
  '"workspaces:" ++ working_copies ++ "\\n" ++ ' +
  '"empty:" ++ empty ++ "\\n" ++ ' +
  '"description:" ++ description.first_line() ++ "\\n"';

export const JJ_BACKOFF_SCHEDULE_MS = [15_000, 30_000, 60_000, 120_000, 300_000] as const;

export function computeJjBackoffMs(consecutiveTimeouts: number): number {
  if (!Number.isFinite(consecutiveTimeouts) || consecutiveTimeouts < 1) {
    return 0;
  }
  const index = Math.min(Math.floor(consecutiveTimeouts) - 1, JJ_BACKOFF_SCHEDULE_MS.length - 1);
  return JJ_BACKOFF_SCHEDULE_MS[index] ?? JJ_BACKOFF_SCHEDULE_MS[JJ_BACKOFF_SCHEDULE_MS.length - 1];
}

const DEFAULT_TIMEOUT_MS = 1_500;
const DEFAULT_CACHE_TTL_MS = 2_000;
const MAX_NEGATIVE_CACHE_TTL_MS = 3_000;
const STALE_JJ_FALLBACK_MAX_AGE_MS = 10 * 60_000;
const MAX_BACKWARD_CLOCK_SKEW_MS = 60_000;
const MAX_IN_FLIGHT_JJ_PROBES = 64;
const MAX_BUFFER_BYTES = 256 * 1024;
const MAX_JJ_REPO_POINTER_BYTES = 8192;
const MAX_WALK_UP_DEPTH = 64;

const inFlightJjProbes = new Map<string, InFlightJjProbe>();

function statMtimeMs(filePath: string): number | null {
  try {
    return fs.statSync(filePath).mtimeMs;
  } catch {
    return null;
  }
}

async function statMtimeMsAsync(filePath: string): Promise<number | null> {
  try {
    return (await fs.promises.stat(filePath)).mtimeMs;
  } catch {
    return null;
  }
}

function resolveJjRepoDir(jjRoot: string): string | null {
  const repoPath = path.join(jjRoot, '.jj', 'repo');
  try {
    const stat = fs.statSync(repoPath);
    if (stat.isDirectory()) {
      return repoPath;
    }
    if (stat.isFile() && stat.size > 0 && stat.size <= MAX_JJ_REPO_POINTER_BYTES) {
      const rawTarget = fs.readFileSync(repoPath, 'utf8').trim();
      if (!rawTarget || rawTarget.includes('\0')) {
        return null;
      }
      const resolved = path.isAbsolute(rawTarget)
        ? path.normalize(rawTarget)
        : path.resolve(path.join(jjRoot, '.jj'), rawTarget);
      if (fs.statSync(resolved).isDirectory()) {
        return resolved;
      }
    }
  } catch {
    // ignore missing or unreadable `.jj/repo`
  }
  return null;
}

async function resolveJjRepoDirAsync(jjRoot: string): Promise<string | null> {
  const repoPath = path.join(jjRoot, '.jj', 'repo');
  try {
    const stat = await fs.promises.stat(repoPath);
    if (stat.isDirectory()) {
      return repoPath;
    }
    if (stat.isFile() && stat.size > 0 && stat.size <= MAX_JJ_REPO_POINTER_BYTES) {
      const rawTarget = (await fs.promises.readFile(repoPath, 'utf8')).trim();
      if (!rawTarget || rawTarget.includes('\0')) {
        return null;
      }
      const resolved = path.isAbsolute(rawTarget)
        ? path.normalize(rawTarget)
        : path.resolve(path.join(jjRoot, '.jj'), rawTarget);
      if ((await fs.promises.stat(resolved)).isDirectory()) {
        return resolved;
      }
    }
  } catch {
    // ignore missing or unreadable `.jj/repo`
  }
  return null;
}

/**
 * Snapshot `.jj/repo/op_heads/heads` (handling both primary and secondary JJ workspaces)
 * and `.jj/working_copy/checkout` mtimes for zero-subprocess early cache invalidation.
 */
export function readJjMtimeFingerprint(jjRoot: string | null): JjMtimeFingerprint | null {
  if (!jjRoot) {
    return null;
  }
  const jjRepoDir = resolveJjRepoDir(jjRoot);
  return {
    jjRoot,
    opHeadsMtimeMs: jjRepoDir ? statMtimeMs(path.join(jjRepoDir, 'op_heads', 'heads')) : null,
    checkoutMtimeMs: statMtimeMs(path.join(jjRoot, '.jj', 'working_copy', 'checkout')),
  };
}

/**
 * Async variant of `readJjMtimeFingerprint` using `fs.promises.*` so stalled
 * network/FUSE filesystems cannot block the Node.js event loop.
 */
export async function readJjMtimeFingerprintAsync(
  jjRoot: string | null,
): Promise<JjMtimeFingerprint | null> {
  if (!jjRoot) {
    return null;
  }
  const [jjRepoDir, checkoutMtimeMs] = await Promise.all([
    resolveJjRepoDirAsync(jjRoot),
    statMtimeMsAsync(path.join(jjRoot, '.jj', 'working_copy', 'checkout')),
  ]);
  const opHeadsMtimeMs = jjRepoDir
    ? await statMtimeMsAsync(path.join(jjRepoDir, 'op_heads', 'heads'))
    : null;
  return {
    jjRoot,
    opHeadsMtimeMs,
    checkoutMtimeMs,
  };
}

function jjFingerprintsMatch(
  cached: JjMtimeFingerprint | null | undefined,
  current: JjMtimeFingerprint | null,
): boolean {
  if (cached === undefined) {
    return false;
  }
  if (cached === null && current === null) {
    return true;
  }
  if (cached === null || current === null) {
    return false;
  }
  return (
    cached.jjRoot === current.jjRoot &&
    cached.opHeadsMtimeMs === current.opHeadsMtimeMs &&
    (cached.checkoutMtimeMs ?? null) === (current.checkoutMtimeMs ?? null)
  );
}

/**
 * Walk upward from `cwd` looking for a `.jj` directory without spawning any process.
 * Returns the repository/workspace root directory containing `.jj`, or `null` if absent.
 */
export function detectJjRoot(cwd: string): string | null {
  if (!cwd || typeof cwd !== 'string') {
    return null;
  }
  const trimmed = cwd.trim();
  if (!trimmed) {
    return null;
  }

  let current = path.resolve(trimmed);
  for (let depth = 0; depth < MAX_WALK_UP_DEPTH; depth += 1) {
    const dotJj = path.join(current, '.jj');
    try {
      const stat = fs.statSync(dotJj);
      if (stat.isDirectory()) {
        return current;
      }
    } catch {
      // keep walking upward
    }
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }
  return null;
}

/**
 * Async variant of `detectJjRoot` using `fs.promises.stat` so stalled
 * network/FUSE filesystems cannot block the Node.js event loop.
 */
export async function detectJjRootAsync(cwd: string): Promise<string | null> {
  if (!cwd || typeof cwd !== 'string') {
    return null;
  }
  const trimmed = cwd.trim();
  if (!trimmed) {
    return null;
  }

  let current = path.resolve(trimmed);
  for (let depth = 0; depth < MAX_WALK_UP_DEPTH; depth += 1) {
    const dotJj = path.join(current, '.jj');
    try {
      const stat = await fs.promises.stat(dotJj);
      if (stat.isDirectory()) {
        return current;
      }
    } catch {
      // keep walking upward
    }
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }
  return null;
}

/**
 * Parse labeled `jj log -r @ --no-graph -T <JJ_LOG_TEMPLATE>` output.
 */
export function parseJjLogOutput(stdout: string): ParsedJjLog | null {
  if (!stdout || !stdout.trim()) {
    return null;
  }

  let jjChangeId: string | undefined;
  let jjBookmarks: string[] | undefined;
  let workspaces: string[] = [];
  let empty: boolean | undefined;
  let jjDescription: string | undefined;
  let matchedAnyField = false;

  for (const rawLine of stdout.split(/\r?\n/)) {
    const colonIdx = rawLine.indexOf(':');
    if (colonIdx <= 0) {
      continue;
    }
    const key = rawLine.slice(0, colonIdx).trim().toLowerCase();
    const rawValue = rawLine.slice(colonIdx + 1);
    const value = rawValue.trim();

    switch (key) {
      case 'change_id': {
        matchedAnyField = true;
        if (value) {
          jjChangeId = value;
        }
        break;
      }
      case 'bookmarks': {
        matchedAnyField = true;
        if (value) {
          const seen = new Set<string>();
          const parsed: string[] = [];
          for (const token of value.split(/[,\s]+/)) {
            const cleaned = token.trim().replace(/\*+$/, '');
            if (cleaned && !seen.has(cleaned)) {
              seen.add(cleaned);
              parsed.push(cleaned);
            }
          }
          if (parsed.length > 0) {
            jjBookmarks = parsed;
          }
        }
        break;
      }
      case 'workspaces': {
        matchedAnyField = true;
        if (value) {
          const seen = new Set<string>();
          const parsed: string[] = [];
          for (const token of value.split(/\s+/)) {
            const cleaned = token.trim().replace(/@+$/, '');
            if (cleaned && !seen.has(cleaned)) {
              seen.add(cleaned);
              parsed.push(cleaned);
            }
          }
          workspaces = parsed;
        }
        break;
      }
      case 'empty': {
        matchedAnyField = true;
        const lower = value.toLowerCase();
        if (lower === 'true') {
          empty = true;
        } else if (lower === 'false') {
          empty = false;
        }
        break;
      }
      case 'description': {
        matchedAnyField = true;
        if (value) {
          jjDescription = value;
        }
        break;
      }
      default:
        break;
    }
  }

  if (!matchedAnyField) {
    return null;
  }

  return {
    ...(jjChangeId ? { jjChangeId } : {}),
    ...(jjBookmarks ? { jjBookmarks } : {}),
    workspaces,
    ...(empty !== undefined ? { empty } : {}),
    ...(jjDescription ? { jjDescription } : {}),
  };
}

/**
 * Parse `jj diff --stat` summary line into `{ filesChanged, insertions, deletions, hasChanges }`.
 */
export function parseJjDiffStat(stdout: string): ParsedJjDiffStat {
  const trimmed = stdout.trim();
  if (!trimmed) {
    return { filesChanged: 0, insertions: 0, deletions: 0, hasChanges: false };
  }

  const lines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const summaryLine = lines[lines.length - 1] ?? '';

  const filesMatch = /(\d+)\s+files?\s+changed\b/i.exec(summaryLine);
  const insMatch = /(\d+)\s+insertions?\(\+\)/i.exec(summaryLine);
  const delMatch = /(\d+)\s+deletions?\(-\)/i.exec(summaryLine);

  const filesChanged = filesMatch ? Number.parseInt(filesMatch[1], 10) : 0;
  const insertions = insMatch ? Number.parseInt(insMatch[1], 10) : 0;
  const deletions = delMatch ? Number.parseInt(delMatch[1], 10) : 0;

  const safeFiles = Number.isFinite(filesChanged) ? filesChanged : 0;
  const safeIns = Number.isFinite(insertions) ? insertions : 0;
  const safeDel = Number.isFinite(deletions) ? deletions : 0;

  return {
    filesChanged: safeFiles,
    insertions: safeIns,
    deletions: safeDel,
    hasChanges: safeFiles > 0 || safeIns > 0 || safeDel > 0,
  };
}

function isTransientJjError(err: unknown, stderr: string = ''): boolean {
  const rec =
    err && typeof err === 'object'
      ? (err as {
          killed?: unknown;
          signal?: unknown;
          code?: unknown;
          name?: unknown;
          message?: unknown;
          timedOut?: unknown;
          aborted?: unknown;
          maxBufferExceeded?: unknown;
        })
      : undefined;

  if (rec) {
    if (rec.code === 'ENOENT') {
      return false;
    }
    if (
      rec.killed === true ||
      rec.timedOut === true ||
      rec.aborted === true ||
      rec.maxBufferExceeded === true
    ) {
      return true;
    }
    if (rec.signal === 'SIGTERM' || rec.signal === 'SIGKILL') {
      return true;
    }
    if (
      rec.code === 'ETIMEDOUT' ||
      rec.code === 'ABORT_ERR' ||
      rec.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ||
      rec.code === 'EAGAIN' ||
      rec.code === 'EMFILE' ||
      rec.code === 'ENFILE' ||
      rec.code === 'ENOMEM'
    ) {
      return true;
    }
    if (rec.name === 'TimeoutError' || rec.name === 'AbortError') {
      return true;
    }
  }

  const text = `${stderr} ${typeof rec?.message === 'string' ? rec.message : ''}`;
  if (/\bENOENT\b|not found/i.test(text)) {
    return false;
  }
  return /timed?\s*out|maxBuffer|\bETIMEDOUT\b|lock|busy|temporarily unavailable/i.test(text);
}

async function defaultExecCommand(
  command: string,
  args: string[],
  options: {
    cwd: string;
    timeoutMs: number;
    env: NodeJS.ProcessEnv;
    onSpawn?: (pid: number) => void;
    onAbandon?: (pid: number) => void;
  },
): Promise<JjCommandResult> {
  const res = await boundedSpawn(command, args, {
    cwd: options.cwd,
    env: options.env,
    timeoutMs: options.timeoutMs,
    maxBufferBytes: MAX_BUFFER_BYTES,
    onSpawn: options.onSpawn,
    onAbandon: options.onAbandon,
  });

  if (res.ok) {
    return { ok: true, stdout: res.stdout };
  }

  const stderr = res.stderr || res.spawnError?.message || '';
  const transientError =
    res.timedOut ||
    res.aborted ||
    res.maxBufferExceeded ||
    res.signal === 'SIGTERM' ||
    res.signal === 'SIGKILL' ||
    isTransientJjError(res.spawnError, res.stderr);

  return {
    ok: false,
    stdout: '',
    ...(stderr ? { stderr } : {}),
    ...(transientError ? { transientError: true } : {}),
    ...(res.abandonedChildPids.length > 0 ? { abandonedChildPids: res.abandonedChildPids } : {}),
  };
}

async function runJj(
  subArgs: string[],
  exec: JjCommandExecutor,
  options: {
    cwd: string;
    timeoutMs: number;
    env: NodeJS.ProcessEnv;
    onSpawn?: (pid: number) => void;
    onAbandon?: (pid: number) => void;
  },
): Promise<JjCommandResult> {
  try {
    return await exec('jj', [...JJ_READONLY_ARGS, ...subArgs], options);
  } catch (err) {
    const stderr =
      err && typeof err === 'object' && typeof (err as { stderr?: unknown }).stderr === 'string'
        ? (err as { stderr: string }).stderr
        : '';
    const abandonedChildPids =
      err &&
      typeof err === 'object' &&
      Array.isArray((err as { abandonedChildPids?: unknown }).abandonedChildPids)
        ? (err as { abandonedChildPids: unknown[] }).abandonedChildPids.filter(
            (pid): pid is number => typeof pid === 'number' && Number.isInteger(pid) && pid > 0,
          )
        : [];
    return {
      ok: false,
      stdout: '',
      ...(stderr ? { stderr } : {}),
      ...(isTransientJjError(err, stderr) ? { transientError: true } : {}),
      ...(abandonedChildPids.length > 0 ? { abandonedChildPids } : {}),
    };
  }
}

function resolveJjCacheTtlMs(options?: JjEnrichOptions): number {
  if (
    options?.cacheTtlSeconds !== undefined &&
    Number.isFinite(options.cacheTtlSeconds) &&
    options.cacheTtlSeconds >= 0
  ) {
    return options.cacheTtlSeconds === 0
      ? DEFAULT_CACHE_TTL_MS
      : Math.max(1, Math.round(options.cacheTtlSeconds * 1000));
  }
  if (options?.cacheTtlMs !== undefined && Number.isFinite(options.cacheTtlMs)) {
    return options.cacheTtlMs;
  }
  return DEFAULT_CACHE_TTL_MS;
}

function pickWorkspaceName(workspaces: string[], repoRoot: string | undefined): string | undefined {
  if (workspaces.length === 0) {
    return undefined;
  }
  if (workspaces.length === 1) {
    return workspaces[0];
  }
  if (repoRoot) {
    const base = path.basename(repoRoot);
    const matching = workspaces.find((ws) => ws === base);
    if (matching) {
      return matching;
    }
  }
  return workspaces[0];
}

function resolveEffectiveJjCacheDir(options?: JjEnrichOptions): string | undefined {
  const explicit = options?.cacheDir?.trim();
  if (explicit) {
    return path.resolve(explicit);
  }
  if (options?.env && options.env !== process.env) {
    const envCacheDir = getDefaultCacheDir(options.env);
    if (envCacheDir !== getDefaultCacheDir(process.env)) {
      return envCacheDir;
    }
  }
  return undefined;
}

function readJjCacheEntry(
  cacheKey: string,
  cacheTtlMs: number,
  options?: JjEnrichOptions,
  nowOverride?: number,
): CacheEntry<CachedJjProbe> | null {
  if (cacheTtlMs <= 0) {
    return null;
  }
  const now = nowOverride ?? options?.now ?? Date.now();
  return readCacheEntry<CachedJjProbe>(
    'jj',
    cacheKey,
    Math.max(cacheTtlMs, STALE_JJ_FALLBACK_MAX_AGE_MS),
    {
      cacheDir: resolveEffectiveJjCacheDir(options),
      now,
      allowExpired: true,
    },
  );
}

function extractStalePositiveJjEntry(
  entry: CacheEntry<CachedJjProbe> | null,
  currentFingerprint: JjMtimeFingerprint | null,
  now: number,
): { data: JjProbeResult; positiveFetchedAt: number } | null {
  if (!entry?.value.ok || !entry.value.data) {
    return null;
  }
  if (currentFingerprint === null && entry.value.fingerprint) {
    return null;
  }
  const positiveFetchedAt = entry.value.positiveFetchedAt ?? entry.createdAt;
  if (now - positiveFetchedAt > STALE_JJ_FALLBACK_MAX_AGE_MS) {
    return null;
  }
  return {
    data: entry.value.data,
    positiveFetchedAt,
  };
}

function readStalePositiveJjCache(
  cacheKey: string,
  cacheTtlMs: number,
  currentFingerprint: JjMtimeFingerprint | null,
  options?: JjEnrichOptions,
): JjProbeResult | null {
  const now = options?.now ?? Date.now();
  const entry = readJjCacheEntry(cacheKey, cacheTtlMs, options, now);
  return extractStalePositiveJjEntry(entry, currentFingerprint, now)?.data ?? null;
}

function evaluateJjDiskCache(
  cacheKey: string,
  cacheTtlMs: number,
  currentFingerprint: JjMtimeFingerprint | null,
  options: JjEnrichOptions | undefined,
  now: number,
): InternalJjProbeOutcome | null {
  if (cacheTtlMs <= 0) {
    return null;
  }
  const cachedEntry = readJjCacheEntry(cacheKey, cacheTtlMs, options, now);
  if (cachedEntry === null) {
    return null;
  }
  const cached = cachedEntry.value;
  const fingerprintMatches = jjFingerprintsMatch(cached.fingerprint, currentFingerprint);
  const notBackwardSkewed = now >= cachedEntry.createdAt - MAX_BACKWARD_CLOCK_SKEW_MS;

  if (cached.backoffUntil !== undefined && notBackwardSkewed && now < cached.backoffUntil) {
    if (fingerprintMatches) {
      return {
        result: cached.ok ? (cached.data ?? null) : null,
        degraded: cached.degraded === true || !cached.ok,
      };
    }
    // `.jj` fingerprint changed during backoff: break backoff early and allow a lock-protected probe.
    return null;
  }

  if (
    cached.backoffUntil === undefined &&
    fingerprintMatches &&
    notBackwardSkewed &&
    now <= cachedEntry.expiresAt &&
    now - cachedEntry.createdAt <= cacheTtlMs
  ) {
    return {
      result: cached.ok ? (cached.data ?? null) : null,
      degraded: cached.degraded === true,
    };
  }

  return null;
}

async function executeJjProbe(
  cwd: string,
  cacheKey: string,
  detectedRoot: string | null,
  currentFingerprint: JjMtimeFingerprint | null,
  timeoutMs: number,
  cacheTtlMs: number,
  options?: JjEnrichOptions,
): Promise<InternalJjProbeOutcome> {
  const resolvedCacheDir = resolveEffectiveJjCacheDir(options);
  const startNow = options?.now ?? Date.now();
  const safeTimeoutMs =
    Number.isFinite(timeoutMs) && timeoutMs >= 0 ? timeoutMs : DEFAULT_TIMEOUT_MS;

  let lockHandle: ProcLockHandle | null = null;
  if (cacheTtlMs > 0) {
    const lockResult = acquireProcLock('jj', cacheKey, {
      cacheDir: resolvedCacheDir,
      env: options?.env,
      now: startNow,
      leaseMs: Math.max(15_000, safeTimeoutMs * 2),
      expectedChildCommands: ['jj'],
    });
    if (lockResult.status === 'busy') {
      return {
        result: readStalePositiveJjCache(cacheKey, cacheTtlMs, currentFingerprint, options),
        degraded: true,
      };
    }
    if (lockResult.status === 'acquired') {
      lockHandle = lockResult.handle;
    }
  }

  const activeLock = lockHandle;
  const abandonedChildPids = new Set<number>();

  try {
    // Double-check disk cache after acquiring the cross-process lock to close the TOCTOU window
    // where a peer process wrote fresh cache/backoff and released the lock right before we acquired it.
    if (activeLock && cacheTtlMs > 0) {
      const postLockHit = evaluateJjDiskCache(
        cacheKey,
        cacheTtlMs,
        currentFingerprint,
        options,
        options?.now ?? Date.now(),
      );
      if (postLockHit !== null) {
        return postLockHit;
      }
    }
    const exec = options?.execCommand ?? defaultExecCommand;
    const effectiveEnv: NodeJS.ProcessEnv = {
      ...(options?.env ?? process.env),
      NO_COLOR: '1',
      LC_ALL: 'C',
    };
    const cmdOpts = {
      cwd,
      timeoutMs,
      env: effectiveEnv,
      ...(activeLock
        ? {
            onSpawn: (pid: number) => {
              registerProcLockChild(activeLock, pid);
            },
          }
        : {}),
      onAbandon: (pid: number) => {
        abandonedChildPids.add(pid);
      },
    };

    const [logRes, diffRes, rootRes] = await Promise.all([
      runJj(['log', '-r', '@', '--no-graph', '-T', JJ_LOG_TEMPLATE], exec, cmdOpts),
      runJj(['diff', '--stat'], exec, cmdOpts),
      detectedRoot
        ? Promise.resolve<JjCommandResult>({ ok: true, stdout: detectedRoot })
        : runJj(['workspace', 'root'], exec, cmdOpts),
    ]);

    for (const res of [logRes, diffRes, rootRes]) {
      if (res.abandonedChildPids) {
        for (const pid of res.abandonedChildPids) {
          if (Number.isInteger(pid) && pid > 0) {
            abandonedChildPids.add(pid);
          }
        }
      }
    }

    const writeNow = options?.now ?? Date.now();
    const parsedLog = logRes.ok ? parseJjLogOutput(logRes.stdout) : null;
    const parsedDiff = diffRes.ok ? parseJjDiffStat(diffRes.stdout) : null;

    if (!parsedLog && !parsedDiff) {
      const isTransient =
        (!logRes.ok &&
          (logRes.transientError === true || isTransientJjError(undefined, logRes.stderr ?? ''))) ||
        (!diffRes.ok &&
          (diffRes.transientError === true || isTransientJjError(undefined, diffRes.stderr ?? '')));

      if (isTransient && cacheTtlMs > 0) {
        const prevEntry = readJjCacheEntry(cacheKey, cacheTtlMs, options, writeNow);
        const consecutiveTimeouts = (prevEntry?.value.consecutiveTimeouts ?? 0) + 1;
        const backoffMs = computeJjBackoffMs(consecutiveTimeouts);
        const cooldownMs = Math.max(cacheTtlMs, backoffMs);
        const stalePositive = extractStalePositiveJjEntry(prevEntry, currentFingerprint, writeNow);

        if (
          jjFingerprintsMatch(currentFingerprint, await readJjMtimeFingerprintAsync(detectedRoot))
        ) {
          writeCache<CachedJjProbe>(
            'jj',
            cacheKey,
            stalePositive
              ? {
                  ok: true,
                  data: stalePositive.data,
                  fingerprint: currentFingerprint,
                  degraded: true,
                  positiveFetchedAt: stalePositive.positiveFetchedAt,
                  consecutiveTimeouts,
                  backoffUntil: writeNow + cooldownMs,
                }
              : {
                  ok: false,
                  fingerprint: currentFingerprint,
                  degraded: true,
                  consecutiveTimeouts,
                  backoffUntil: writeNow + cooldownMs,
                },
            cooldownMs,
            {
              cacheDir: resolvedCacheDir,
              now: writeNow,
            },
          );
        }
        return { result: stalePositive?.data ?? null, degraded: true };
      }

      const negativeTtlMs = Math.min(cacheTtlMs, MAX_NEGATIVE_CACHE_TTL_MS);
      if (negativeTtlMs > 0) {
        writeCache<CachedJjProbe>(
          'jj',
          cacheKey,
          { ok: false, fingerprint: currentFingerprint },
          negativeTtlMs,
          {
            cacheDir: resolvedCacheDir,
            now: writeNow,
          },
        );
      }
      return { result: null, degraded: true };
    }

    const rawRoot = detectedRoot ?? (rootRes.ok ? rootRes.stdout.trim() : '');
    const repoRoot = rawRoot ? path.resolve(cwd, rawRoot) : undefined;
    const worktree = parsedLog ? pickWorkspaceName(parsedLog.workspaces, repoRoot) : undefined;
    const jjBookmarks = parsedLog?.jjBookmarks;
    const branch = jjBookmarks?.[0];
    const dirty = Boolean(parsedDiff?.hasChanges || parsedLog?.empty === false);
    const degraded = !parsedLog || !parsedDiff;

    const result: JjProbeResult = {
      ...(repoRoot ? { repoRoot } : {}),
      ...(worktree ? { worktree } : {}),
      ...(parsedLog?.jjChangeId ? { jjChangeId: parsedLog.jjChangeId } : {}),
      ...(parsedLog?.jjDescription ? { jjDescription: parsedLog.jjDescription } : {}),
      ...(jjBookmarks && jjBookmarks.length > 0 ? { jjBookmarks } : {}),
      ...(branch ? { branch } : {}),
      dirty,
      ...(parsedDiff ? { insertions: parsedDiff.insertions, deletions: parsedDiff.deletions } : {}),
    };

    if (
      cacheTtlMs > 0 &&
      jjFingerprintsMatch(currentFingerprint, await readJjMtimeFingerprintAsync(detectedRoot))
    ) {
      if (degraded) {
        const prevEntry = readJjCacheEntry(cacheKey, cacheTtlMs, options, writeNow);
        const consecutiveTimeouts = (prevEntry?.value.consecutiveTimeouts ?? 0) + 1;
        const backoffMs = computeJjBackoffMs(consecutiveTimeouts);
        const cooldownMs = Math.max(cacheTtlMs, backoffMs);
        writeCache<CachedJjProbe>(
          'jj',
          cacheKey,
          {
            ok: true,
            data: result,
            fingerprint: currentFingerprint,
            degraded: true,
            positiveFetchedAt: writeNow,
            consecutiveTimeouts,
            backoffUntil: writeNow + cooldownMs,
          },
          cooldownMs,
          {
            cacheDir: resolvedCacheDir,
            now: writeNow,
          },
        );
      } else {
        writeCache<CachedJjProbe>(
          'jj',
          cacheKey,
          {
            ok: true,
            data: result,
            fingerprint: currentFingerprint,
            positiveFetchedAt: writeNow,
            consecutiveTimeouts: 0,
          },
          cacheTtlMs,
          {
            cacheDir: resolvedCacheDir,
            now: writeNow,
          },
        );
      }
    }

    return { result, degraded };
  } finally {
    releaseProcLock(activeLock, {
      retainChildPids: [...abandonedChildPids],
      expectedChildCommands: ['jj'],
      now: options?.now ?? Date.now(),
    });
  }
}

async function raceJjWithDeadline<T>(
  work: Promise<T>,
  deadlineMs: number | undefined,
): Promise<{ timedOut: false; value: T } | { timedOut: true }> {
  if (deadlineMs === undefined) {
    return { timedOut: false, value: await work };
  }
  const remainingMs = Math.floor(deadlineMs - performance.now());
  if (remainingMs <= 0) {
    work.catch(() => {});
    return { timedOut: true };
  }
  work.catch(() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeoutOutcome = new Promise<{ timedOut: true }>((resolve) => {
      timer = setTimeout(() => resolve({ timedOut: true }), remainingMs);
      timer.unref?.();
    });
    return await Promise.race([
      work.then((value) => ({ timedOut: false as const, value })),
      timeoutOutcome,
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

function readStalePositiveJjCacheLocal(
  cacheKey: string,
  cacheTtlMs: number,
  options?: JjEnrichOptions,
): JjProbeResult | null {
  if (cacheTtlMs <= 0) {
    return null;
  }
  const now = options?.now ?? Date.now();
  const entry = readJjCacheEntry(cacheKey, cacheTtlMs, options, now);
  if (!entry?.value.ok || !entry.value.data) {
    return null;
  }
  const positiveFetchedAt = entry.value.positiveFetchedAt ?? entry.createdAt;
  if (now - positiveFetchedAt > STALE_JJ_FALLBACK_MAX_AGE_MS) {
    return null;
  }
  return entry.value.data;
}

async function probeJjStatusInternal(
  cwd: string,
  options?: JjEnrichOptions & { detectedRoot?: string | null },
): Promise<InternalJjProbeOutcome> {
  if (!cwd) {
    return { result: null, degraded: false };
  }

  const probeStartMs = performance.now();
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const cacheTtlMs = resolveJjCacheTtlMs(options);
  const cacheKey = path.resolve(cwd);
  const softTimeoutMs =
    typeof options?.softTimeoutMs === 'number' &&
    Number.isFinite(options.softTimeoutMs) &&
    options.softTimeoutMs >= 0
      ? Math.floor(options.softTimeoutMs)
      : undefined;
  const probeDeadlineMs = softTimeoutMs !== undefined ? probeStartMs + softTimeoutMs : undefined;

  const discoveryPromise = (async () => {
    const detectedRoot =
      options?.detectedRoot !== undefined ? options.detectedRoot : await detectJjRootAsync(cwd);
    const currentFingerprint = await readJjMtimeFingerprintAsync(detectedRoot);
    return { detectedRoot, currentFingerprint };
  })();

  const discoveryOutcome = await raceJjWithDeadline(
    discoveryPromise,
    softTimeoutMs !== undefined && softTimeoutMs > 0 ? probeDeadlineMs : undefined,
  );
  if (discoveryOutcome.timedOut) {
    options?.onSoftTimeout?.();
    return {
      result: readStalePositiveJjCacheLocal(cacheKey, cacheTtlMs, options),
      degraded: true,
    };
  }

  const { detectedRoot, currentFingerprint } = discoveryOutcome.value;
  const now = options?.now ?? Date.now();

  const initialCacheHit = evaluateJjDiskCache(
    cacheKey,
    cacheTtlMs,
    currentFingerprint,
    options,
    now,
  );
  if (initialCacheHit !== null) {
    return initialCacheHit;
  }

  if (softTimeoutMs === undefined) {
    return executeJjProbe(
      cwd,
      cacheKey,
      detectedRoot,
      currentFingerprint,
      timeoutMs,
      cacheTtlMs,
      options,
    );
  }

  let probePromise: Promise<InternalJjProbeOutcome>;
  if (cacheTtlMs <= 0) {
    probePromise = executeJjProbe(
      cwd,
      cacheKey,
      detectedRoot,
      currentFingerprint,
      timeoutMs,
      cacheTtlMs,
      options,
    );
    probePromise.catch(() => {});
  } else {
    const effectiveCacheDir = options?.cacheDir
      ? path.resolve(options.cacheDir)
      : getDefaultCacheDir(options?.env);
    const softKey = `${effectiveCacheDir}::${cacheKey}`;
    const existing = inFlightJjProbes.get(softKey);
    if (existing && jjFingerprintsMatch(existing.fingerprint, currentFingerprint)) {
      probePromise = existing.promise;
    } else {
      probePromise = executeJjProbe(
        cwd,
        cacheKey,
        detectedRoot,
        currentFingerprint,
        timeoutMs,
        cacheTtlMs,
        options,
      );
      probePromise.catch(() => {});
      if (inFlightJjProbes.size >= MAX_IN_FLIGHT_JJ_PROBES) {
        const oldestKey = inFlightJjProbes.keys().next().value;
        if (oldestKey !== undefined) {
          inFlightJjProbes.delete(oldestKey);
        }
      }
      inFlightJjProbes.set(softKey, { fingerprint: currentFingerprint, promise: probePromise });
      const clearInFlight = (): void => {
        if (inFlightJjProbes.get(softKey)?.promise === probePromise) {
          inFlightJjProbes.delete(softKey);
        }
      };
      void probePromise.then(clearInFlight, clearInFlight);
    }
  }

  const remainingMs =
    probeDeadlineMs !== undefined ? Math.floor(probeDeadlineMs - performance.now()) : 0;
  if (remainingMs > 0) {
    const raced = await raceJjWithDeadline(probePromise, probeDeadlineMs);
    if (!raced.timedOut) {
      return raced.value;
    }
  }

  options?.onSoftTimeout?.();
  return {
    result:
      cacheTtlMs > 0
        ? readStalePositiveJjCache(cacheKey, cacheTtlMs, currentFingerprint, options)
        : null,
    degraded: true,
  };
}

/**
 * Probe Jujutsu (`jj`) working-copy metadata via read-only commands
 * (`--ignore-working-copy --no-pager --color never`), cached via `src/enrichers/cache.ts`
 * with `.jj/repo/op_heads/heads` mtime early invalidation.
 * When `softTimeoutMs` is set, returns stale cache (or `null` if cold) once the soft budget
 * elapses while the deduplicated probe finishes in the background to warm the cache.
 */
export async function probeJjStatus(
  cwd: string,
  options?: JjEnrichOptions & { detectedRoot?: string | null },
): Promise<JjProbeResult | null> {
  const outcome = await probeJjStatusInternal(cwd, options);
  return outcome.result;
}

/**
 * Lazily enrich Jujutsu (`jj`) repository metadata without mutating the working copy.
 * Returns immediately (~0ms, no subprocesses) when `status.vcs?.type !== 'jj'` and no `.jj`
 * directory exists above `status.workspace.cwd`. Prefers fresh non-degraded probed `branch`
 * and `dirty` over stale AGY/Grok host VCS payloads while preserving `workspace.repoRoot`.
 * Never throws.
 */
export async function enrichJj(
  status: NormalizedStatusContext,
  options?: JjEnrichOptions,
): Promise<NormalizedStatusContext> {
  try {
    const startMs = performance.now();
    const softTimeoutMs =
      typeof options?.softTimeoutMs === 'number' &&
      Number.isFinite(options.softTimeoutMs) &&
      options.softTimeoutMs >= 0
        ? Math.floor(options.softTimeoutMs)
        : undefined;
    const deadlineMs = softTimeoutMs !== undefined ? startMs + softTimeoutMs : undefined;

    let cwd: string | undefined;
    const discoveryDeadlineMs =
      softTimeoutMs !== undefined && softTimeoutMs > 0 ? deadlineMs : undefined;
    if (options?.resolvedCwd !== undefined) {
      cwd = options.resolvedCwd.trim() || undefined;
    } else {
      const cwdOutcome = await raceJjWithDeadline(
        resolveWorkspaceCwdAsync(status.workspace),
        discoveryDeadlineMs,
      );
      if (cwdOutcome.timedOut) {
        options?.onSoftTimeout?.();
        return status;
      }
      cwd = cwdOutcome.value;
    }
    if (!cwd) {
      return status;
    }

    let detectedRoot: string | null;
    if (options?.detectedRoot !== undefined) {
      detectedRoot = options.detectedRoot;
    } else {
      const rootOutcome = await raceJjWithDeadline(detectJjRootAsync(cwd), discoveryDeadlineMs);
      if (rootOutcome.timedOut) {
        options?.onSoftTimeout?.();
        return status;
      }
      detectedRoot = rootOutcome.value;
    }

    if (status.vcs?.type !== 'jj' && !detectedRoot) {
      return status;
    }

    const remainingSoftTimeoutMs =
      deadlineMs !== undefined
        ? Math.max(0, Math.floor(deadlineMs - performance.now()))
        : undefined;
    const { result: probed, degraded } = await probeJjStatusInternal(cwd, {
      ...options,
      detectedRoot,
      ...(remainingSoftTimeoutMs !== undefined ? { softTimeoutMs: remainingSoftTimeoutMs } : {}),
    });
    if (!probed) {
      return status;
    }

    const existing = status.vcs;
    const existingBranch = existing?.branch?.trim() ? existing.branch : undefined;
    const bookmarks =
      existing?.jjBookmarks && existing.jjBookmarks.length > 0
        ? existing.jjBookmarks
        : probed.jjBookmarks;
    const primaryBookmark = bookmarks?.[0] ?? probed.branch;
    const preferProbed = shouldPreferProbedVcs(status, degraded);

    return {
      ...status,
      workspace:
        !status.workspace.repoRoot && probed.repoRoot
          ? { ...status.workspace, repoRoot: probed.repoRoot }
          : status.workspace,
      vcs: {
        ...existing,
        type: 'jj',
        branch: preferProbed
          ? (primaryBookmark ?? existingBranch)
          : (existingBranch ?? primaryBookmark),
        worktree: existing?.worktree ?? probed.worktree,
        dirty: preferProbed ? probed.dirty : (existing?.dirty ?? probed.dirty),
        insertions: existing?.insertions ?? probed.insertions,
        deletions: existing?.deletions ?? probed.deletions,
        jjChangeId: existing?.jjChangeId ?? probed.jjChangeId,
        jjDescription: existing?.jjDescription ?? probed.jjDescription,
        jjBookmarks: bookmarks,
      },
    };
  } catch {
    return status;
  }
}
