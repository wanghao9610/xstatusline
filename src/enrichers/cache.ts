import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expandHome } from '../config/defaults.js';

export interface CacheOptions {
  cacheDir?: string;
  now?: number;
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
