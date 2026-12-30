import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expandHome } from '../config/defaults.js';

export interface CacheOptions {
  cacheDir?: string;
  now?: number;
  /** Skip automatic directory pruning after writing (used on latency-critical hot paths). */
  skipPrune?: boolean;
}

export interface PruneCacheDirOptions {
  now?: number;
  graceMs?: number;
  /**
   * Whether to also sweep Node's `compile-cache` subdirectory.
   * Defaults to `true` for explicit `pruneCacheDir()` calls; automatic hot-path
   * `maybePruneCacheDir()` sets this to `false` so thousands of V8 compile-cache
   * files cannot stall a statusline render.
   */
  includeCompileCache?: boolean;
  /** Optional cap on total file entries inspected across pruned directories (unlimited when omitted). */
  maxEntries?: number;
  /** Optional monotonic `performance.now()` deadline to stop sweeping early. */
  deadlineMs?: number;
}

export interface ReadCacheEntryOptions extends CacheOptions {
  /**
   * When `true`, return an expired entry as long as its age does not exceed `ttlMs`
   * (ignoring `entry.expiresAt`). Useful for stale-while-revalidate and timeout fallbacks.
   */
  allowExpired?: boolean;
}

export interface CacheEntry<T> {
  createdAt: number;
  expiresAt: number;
  value: T;
}

/** Minimum interval between automatic cache-directory sweeps (tracked via `.prune-stamp`). */
export const CACHE_PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** Entries must be both expired and untouched for this long before a sweep deletes them. */
export const CACHE_PRUNE_GRACE_MS = 7 * 24 * 60 * 60 * 1000;
const STALE_TEMP_FILE_MS = 60 * 60 * 1000;
const PRUNE_STAMP_FILE = '.prune-stamp';
const CACHE_ENTRY_FILE_RE = /^[a-zA-Z0-9_-]+-[0-9a-f]{24}\.json$/;
// Leftover `writeCache` temp files, interrupted `updateProcLock` temps (`.locktmp-*`),
// and interrupted proc-lock reclaims (`*.lock.reclaim-*`).
const CACHE_TEMP_FILE_RE =
  /^(?:\.tmp-[^/\\]*\.tmp|\.locktmp-\d+-[0-9a-f]+|[a-zA-Z0-9_-]+-[0-9a-f]{24}\.lock\.reclaim-\d+-[0-9a-f]+)$/;
// Per-session subdirectories holding `<hash>.json` files (e.g. Claude skills activity).
const PRUNABLE_SESSION_SUBDIRS = ['skills'] as const;
const SESSION_FILE_RE = /^[0-9a-f]{24}\.json$/;
/** Subdirectory holding Node's V8 compile cache for the CLI (see `src/cli.ts`). */
export const COMPILE_CACHE_SUBDIR = 'compile-cache';
// Node never rewrites unchanged entries, so this only drops entries for old xsl/Node builds
// (and occasionally regenerates a live one in ~10ms).
const COMPILE_CACHE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const AUTO_PRUNE_MAX_ENTRIES = 256;
const AUTO_PRUNE_TIME_BUDGET_MS = 50;
const pruneCheckedDirs = new Set<string>();

/**
 * Per-user fallback cache path inside `os.tmpdir()`, used only when the user-private
 * XDG/home cache directory cannot be created or written. Always verified via `lstatSync`.
 */
export function getTempFallbackCacheDir(env: NodeJS.ProcessEnv = process.env): string {
  const uid = typeof process.getuid === 'function' ? String(process.getuid()) : undefined;
  const rawUser = uid ?? env.USERNAME ?? env.USER ?? 'user';
  const safeUser = rawUser.replace(/[^a-zA-Z0-9_-]/g, '_') || 'user';
  return path.join(os.tmpdir(), `xstatusline-cache-${safeUser}`);
}

/**
 * Resolve the user-private cache directory (`$XDG_CACHE_HOME/xstatusline` or
 * `~/.cache/xstatusline`), falling back to a per-user `os.tmpdir()` path only
 * when no home directory can be resolved.
 */
export function getDefaultCacheDir(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.HOME?.trim() || os.homedir();
  const xdgCache = env.XDG_CACHE_HOME?.trim();
  if (xdgCache) {
    return path.resolve(expandHome(xdgCache, home), 'xstatusline');
  }
  if (home) {
    return path.join(path.resolve(home), '.cache', 'xstatusline');
  }
  return getTempFallbackCacheDir(env);
}

/**
 * Verify that `dir` is a real directory (never a symlink) owned by the current user on POSIX,
 * and optionally strictly private (`(mode & 0o077) === 0`, required for shared temp dirs).
 */
export function isSecureCacheDir(dir: string, options?: { requirePrivateMode?: boolean }): boolean {
  try {
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      return false;
    }
    if (process.platform !== 'win32' && typeof process.getuid === 'function') {
      if (stat.uid !== process.getuid()) {
        return false;
      }
      if (options?.requirePrivateMode && (stat.mode & 0o077) !== 0) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

function ensureWritableCacheDir(explicitDir?: string): string | null {
  if (explicitDir) {
    try {
      fs.mkdirSync(explicitDir, { recursive: true, mode: 0o700 });
      return isSecureCacheDir(explicitDir, { requirePrivateMode: false }) ? explicitDir : null;
    } catch {
      return null;
    }
  }

  const primary = getDefaultCacheDir();
  try {
    fs.mkdirSync(primary, { recursive: true, mode: 0o700 });
    if (isSecureCacheDir(primary, { requirePrivateMode: false })) {
      if (process.platform !== 'win32') {
        try {
          const stat = fs.lstatSync(primary);
          if ((stat.mode & 0o077) !== 0) {
            fs.chmodSync(primary, 0o700);
          }
        } catch {
          // Ignore chmod errors on filesystems that do not support POSIX modes.
        }
      }
      return primary;
    }
  } catch {
    // Fall back to strictly verified private temp cache directory.
  }

  const fallback = getTempFallbackCacheDir();
  try {
    fs.mkdirSync(fallback, { recursive: true, mode: 0o700 });
    if (isSecureCacheDir(fallback, { requirePrivateMode: true })) {
      return fallback;
    }
  } catch {
    // Never throw when cache directory is unavailable or insecure.
  }
  return null;
}

export function hashCacheKey(key: string): string {
  return crypto.createHash('sha256').update(key).digest('hex').slice(0, 24);
}

function getCacheFilePath(namespace: string, key: string, cacheDir: string): string {
  const safeNs = namespace.replace(/[^a-zA-Z0-9_-]/g, '_');
  return path.join(cacheDir, `${safeNs}-${hashCacheKey(key)}.json`);
}

function readCacheEntryFromDir<T>(
  dir: string,
  namespace: string,
  key: string,
  ttlMs: number,
  now: number,
  requirePrivateMode: boolean,
  allowExpired: boolean = false,
): CacheEntry<T> | null {
  if (!isSecureCacheDir(dir, { requirePrivateMode })) {
    return null;
  }
  const filePath = getCacheFilePath(namespace, key, dir);
  try {
    const fstat = fs.lstatSync(filePath);
    if (!fstat.isFile() || fstat.isSymbolicLink()) {
      return null;
    }
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<CacheEntry<T>>;
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      typeof parsed.createdAt !== 'number' ||
      typeof parsed.expiresAt !== 'number' ||
      !('value' in parsed)
    ) {
      return null;
    }
    if ((!allowExpired && now > parsed.expiresAt) || now - parsed.createdAt > ttlMs) {
      return null;
    }
    return {
      createdAt: parsed.createdAt,
      expiresAt: parsed.expiresAt,
      value: parsed.value as T,
    };
  } catch {
    return null;
  }
}

/**
 * Read a valid (unexpired) cache entry along with its creation/expiration timestamps.
 */
export function readCacheEntry<T>(
  namespace: string,
  key: string,
  ttlMs: number,
  options?: ReadCacheEntryOptions,
): CacheEntry<T> | null {
  if (ttlMs <= 0) {
    return null;
  }
  const now = options?.now ?? Date.now();
  const allowExpired = options?.allowExpired === true;

  if (options?.cacheDir) {
    return readCacheEntryFromDir<T>(
      options.cacheDir,
      namespace,
      key,
      ttlMs,
      now,
      false,
      allowExpired,
    );
  }

  const primary = getDefaultCacheDir();
  const fromPrimary = readCacheEntryFromDir<T>(
    primary,
    namespace,
    key,
    ttlMs,
    now,
    false,
    allowExpired,
  );
  if (fromPrimary !== null) {
    return fromPrimary;
  }

  const fallback = getTempFallbackCacheDir();
  if (fallback !== primary) {
    return readCacheEntryFromDir<T>(fallback, namespace, key, ttlMs, now, true, allowExpired);
  }
  return null;
}

export function readCache<T>(
  namespace: string,
  key: string,
  ttlMs: number,
  options?: CacheOptions,
): T | null {
  const entry = readCacheEntry<T>(namespace, key, ttlMs, options);
  return entry ? entry.value : null;
}

export function writeCache<T>(
  namespace: string,
  key: string,
  value: T,
  ttlMs: number,
  options?: CacheOptions,
): boolean {
  if (ttlMs <= 0) {
    return false;
  }
  const dir = ensureWritableCacheDir(options?.cacheDir);
  if (!dir) {
    return false;
  }
  const targetPath = getCacheFilePath(namespace, key, dir);
  const now = options?.now ?? Date.now();
  const envelope: CacheEntry<T> = {
    createdAt: now,
    expiresAt: now + ttlMs,
    value,
  };

  const rand = crypto.randomBytes(6).toString('hex');
  // Use `.tmp` extension (not `.json`) so concurrent `clearCache()` never unlinks an in-flight write.
  const tempPath = path.join(dir, `.tmp-${process.pid}-${now}-${rand}.tmp`);

  try {
    fs.writeFileSync(tempPath, JSON.stringify(envelope), {
      encoding: 'utf8',
      mode: 0o600,
      flag: 'wx',
    });
    fs.renameSync(tempPath, targetPath);
    if (options?.skipPrune !== true) {
      maybePruneCacheDir(dir);
    }
    return true;
  } catch {
    try {
      if (fs.existsSync(tempPath)) {
        fs.unlinkSync(tempPath);
      }
    } catch {
      // ignore cleanup failures
    }
    return false;
  }
}

function clearCacheInDir(
  dir: string,
  namespace: string | undefined,
  requirePrivateMode: boolean,
): void {
  try {
    if (!isSecureCacheDir(dir, { requirePrivateMode })) {
      return;
    }
    const prefix = namespace ? `${namespace.replace(/[^a-zA-Z0-9_-]/g, '_')}-` : undefined;
    for (const entry of fs.readdirSync(dir)) {
      if (!entry.endsWith('.json')) {
        continue;
      }
      if (prefix && !entry.startsWith(prefix)) {
        continue;
      }
      try {
        fs.unlinkSync(path.join(dir, entry));
      } catch {
        // ignore individual delete errors
      }
    }
  } catch {
    // never throw
  }
}

export function clearCache(namespace?: string, options?: { cacheDir?: string }): void {
  if (options?.cacheDir) {
    clearCacheInDir(options.cacheDir, namespace, false);
    return;
  }
  const primary = getDefaultCacheDir();
  clearCacheInDir(primary, namespace, false);
  const fallback = getTempFallbackCacheDir();
  if (fallback !== primary) {
    clearCacheInDir(fallback, namespace, true);
  }
}

function statIfRegularFile(filePath: string): fs.Stats | null {
  try {
    const stat = fs.lstatSync(filePath);
    return stat.isFile() && !stat.isSymbolicLink() ? stat : null;
  } catch {
    return null;
  }
}

function tryUnlink(filePath: string): boolean {
  try {
    fs.unlinkSync(filePath);
    return true;
  } catch {
    return false;
  }
}

function isPrunableCacheEntry(filePath: string, now: number, graceMs: number): boolean {
  const stat = statIfRegularFile(filePath);
  if (!stat || now - stat.mtimeMs <= graceMs) {
    return false;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Partial<CacheEntry<unknown>>;
    if (typeof parsed === 'object' && parsed !== null && typeof parsed.expiresAt === 'number') {
      return now - parsed.expiresAt > graceMs;
    }
  } catch {
    // Corrupt or partially written entries fall through to the mtime check above.
  }
  return true;
}

interface PruneBudget {
  inspected: number;
  readonly maxEntries?: number;
  readonly deadlineMs?: number;
}

function isPruneBudgetExhausted(budget: PruneBudget): boolean {
  if (budget.maxEntries !== undefined && budget.inspected >= budget.maxEntries) {
    return true;
  }
  if (budget.deadlineMs !== undefined && performance.now() >= budget.deadlineMs) {
    return true;
  }
  return false;
}

/**
 * Delete cache entries in `dir` that are both expired and untouched for longer than `graceMs`,
 * leftover `.tmp-*.tmp` / `.locktmp-*` / `*.lock.reclaim-*` temp files older than an hour,
 * per-session `skills/<hash>.json` files untouched for longer than `graceMs`, and (when
 * `includeCompileCache !== false`) stale Node compile-cache entries. Never touches `.lock`
 * files, `update-state.json`, or other non-entry files, and never throws. Returns the number
 * of removed files.
 */
export function pruneCacheDir(dir: string, options?: PruneCacheDirOptions): number {
  if (!isSecureCacheDir(dir, { requirePrivateMode: false })) {
    return 0;
  }
  const now = options?.now ?? Date.now();
  const graceMs = Math.max(0, options?.graceMs ?? CACHE_PRUNE_GRACE_MS);
  const includeCompileCache = options?.includeCompileCache !== false;
  const budget: PruneBudget = {
    inspected: 0,
    ...(options?.maxEntries !== undefined &&
    Number.isFinite(options.maxEntries) &&
    options.maxEntries >= 0
      ? { maxEntries: Math.floor(options.maxEntries) }
      : {}),
    ...(options?.deadlineMs !== undefined && Number.isFinite(options.deadlineMs)
      ? { deadlineMs: options.deadlineMs }
      : {}),
  };
  if (isPruneBudgetExhausted(budget)) {
    return 0;
  }
  let removed = 0;

  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return 0;
  }
  for (const name of names) {
    if (CACHE_ENTRY_FILE_RE.test(name)) {
      if (isPruneBudgetExhausted(budget)) {
        return removed;
      }
      budget.inspected += 1;
      const filePath = path.join(dir, name);
      if (isPrunableCacheEntry(filePath, now, graceMs) && tryUnlink(filePath)) {
        removed += 1;
      }
    } else if (CACHE_TEMP_FILE_RE.test(name)) {
      if (isPruneBudgetExhausted(budget)) {
        return removed;
      }
      budget.inspected += 1;
      const filePath = path.join(dir, name);
      const stat = statIfRegularFile(filePath);
      if (stat && now - stat.mtimeMs > STALE_TEMP_FILE_MS && tryUnlink(filePath)) {
        removed += 1;
      }
    }
  }

  for (const subdirName of PRUNABLE_SESSION_SUBDIRS) {
    if (isPruneBudgetExhausted(budget)) {
      return removed;
    }
    const subdir = path.join(dir, subdirName);
    if (!isSecureCacheDir(subdir, { requirePrivateMode: false })) {
      continue;
    }
    let subNames: string[];
    try {
      subNames = fs.readdirSync(subdir);
    } catch {
      continue;
    }
    for (const name of subNames) {
      if (!SESSION_FILE_RE.test(name)) {
        continue;
      }
      if (isPruneBudgetExhausted(budget)) {
        return removed;
      }
      budget.inspected += 1;
      const filePath = path.join(subdir, name);
      const stat = statIfRegularFile(filePath);
      if (stat && now - stat.mtimeMs > graceMs && tryUnlink(filePath)) {
        removed += 1;
      }
    }
  }

  if (includeCompileCache && !isPruneBudgetExhausted(budget)) {
    removed += pruneCompileCacheDir(path.join(dir, COMPILE_CACHE_SUBDIR), now, budget);
  }
  return removed;
}

/** Delete Node compile-cache files (`<build-id>/<hash>`) untouched for 30 days. Never throws. */
function pruneCompileCacheDir(compileCacheDir: string, now: number, budget?: PruneBudget): number {
  if (!isSecureCacheDir(compileCacheDir, { requirePrivateMode: false })) {
    return 0;
  }
  let removed = 0;
  let buildDirs: string[];
  try {
    buildDirs = fs.readdirSync(compileCacheDir);
  } catch {
    return 0;
  }
  for (const buildDirName of buildDirs) {
    if (budget && isPruneBudgetExhausted(budget)) {
      break;
    }
    const buildDir = path.join(compileCacheDir, buildDirName);
    if (!isSecureCacheDir(buildDir, { requirePrivateMode: false })) {
      continue;
    }
    let entries: string[];
    try {
      entries = fs.readdirSync(buildDir);
    } catch {
      continue;
    }
    let remaining = entries.length;
    let stoppedEarly = false;
    for (const name of entries) {
      if (budget && isPruneBudgetExhausted(budget)) {
        stoppedEarly = true;
        break;
      }
      if (budget) {
        budget.inspected += 1;
      }
      const filePath = path.join(buildDir, name);
      const stat = statIfRegularFile(filePath);
      if (stat && now - stat.mtimeMs > COMPILE_CACHE_MAX_AGE_MS && tryUnlink(filePath)) {
        removed += 1;
        remaining -= 1;
      }
    }
    if (!stoppedEarly && remaining === 0) {
      try {
        fs.rmdirSync(buildDir);
      } catch {
        // Another process may be writing into it.
      }
    }
    if (stoppedEarly) {
      break;
    }
  }
  return removed;
}

/**
 * Sweep `dir` at most once per process and once per `CACHE_PRUNE_INTERVAL_MS` across processes
 * (stamped before sweeping so concurrent renders never stampede). Skips `compile-cache` and
 * bounds inspected entries and wall time so hot-path render writes never stall. Never throws.
 */
function maybePruneCacheDir(dir: string): void {
  if (pruneCheckedDirs.has(dir)) {
    return;
  }
  pruneCheckedDirs.add(dir);
  const now = Date.now();
  const stampPath = path.join(dir, PRUNE_STAMP_FILE);
  const stamp = statIfRegularFile(stampPath);
  if (stamp && stamp.mtimeMs <= now && now - stamp.mtimeMs < CACHE_PRUNE_INTERVAL_MS) {
    return;
  }
  try {
    fs.writeFileSync(stampPath, `${now}\n`, { encoding: 'utf8', mode: 0o600 });
  } catch {
    return;
  }
  pruneCacheDir(dir, {
    now,
    includeCompileCache: false,
    maxEntries: AUTO_PRUNE_MAX_ENTRIES,
    deadlineMs: performance.now() + AUTO_PRUNE_TIME_BUDGET_MS,
  });
}
