import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  getDefaultCacheDir,
  getTempFallbackCacheDir,
  hashCacheKey,
  isSecureCacheDir,
} from '../enrichers/cache.js';

export const DEFAULT_PROC_LOCK_LEASE_MS = 15_000;
export const DEFAULT_PROC_LOCK_MAX_ORPHAN_LEASE_MS = 120_000;
export const DEFAULT_PROC_LOCK_INIT_GRACE_MS = 500;
const DEFAULT_ORPHAN_RELEASE_LEASE_MS = 60_000;
const MAX_FUTURE_CLOCK_SKEW_MS = 60_000;
const MAX_MTIME_FUTURE_JITTER_MS = 1_000;

export interface ProcLockPayload {
  token: string;
  workerPid: number;
  startedAt: number;
  leaseUntil: number;
  childPids: number[];
}

export interface ProcLockHandle {
  lockPath: string;
  token: string;
  workerPid: number;
  startedAt: number;
  leaseUntil: number;
  childPids: number[];
}

export interface AcquireProcLockOptions {
  cacheDir?: string;
  env?: NodeJS.ProcessEnv;
  now?: number;
  leaseMs?: number;
  maxOrphanLeaseMs?: number;
  expectedChildCommands?: readonly string[];
  workerPid?: number;
  initGraceMs?: number;
}

export type AcquireProcLockResult =
  | { status: 'acquired'; handle: ProcLockHandle }
  | { status: 'busy'; lock: ProcLockPayload | null }
  | { status: 'error' };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function getErrnoCode(err: unknown): string | undefined {
  if (isRecord(err) && typeof err.code === 'string') {
    return err.code;
  }
  return undefined;
}

function resolveNow(raw: number | undefined): number {
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : Date.now();
}

function resolveNonNegativeMs(raw: number | undefined, fallback: number): number {
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? raw : fallback;
}

function resolveWorkerPid(raw: number | undefined): number {
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 0) {
    return raw;
  }
  return process.pid;
}

function normalizeChildPids(pids: readonly unknown[]): number[] {
  const seen = new Set<number>();
  const normalized: number[] = [];
  for (const pid of pids) {
    if (typeof pid === 'number' && Number.isInteger(pid) && pid > 0 && !seen.has(pid)) {
      seen.add(pid);
      normalized.push(pid);
    }
  }
  return normalized;
}

function sanitizeNamespace(namespace: string): string {
  return namespace.replace(/[^a-zA-Z0-9_-]/g, '_') || 'lock';
}

function formatLockPathInDir(namespace: string, key: string, dir: string): string {
  return path.join(dir, `${sanitizeNamespace(namespace)}-${hashCacheKey(key)}.lock`);
}

function ensureWritableLockDir(options?: {
  cacheDir?: string;
  env?: NodeJS.ProcessEnv;
}): string | null {
  if (options?.cacheDir) {
    try {
      fs.mkdirSync(options.cacheDir, { recursive: true, mode: 0o700 });
      return isSecureCacheDir(options.cacheDir, { requirePrivateMode: false })
        ? options.cacheDir
        : null;
    } catch {
      return null;
    }
  }

  const primary = getDefaultCacheDir(options?.env);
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
          // Ignore chmod errors on filesystems without POSIX mode bits.
        }
      }
      return primary;
    }
  } catch {
    // Fall back to strictly verified private temp directory.
  }

  const fallback = getTempFallbackCacheDir(options?.env);
  try {
    fs.mkdirSync(fallback, { recursive: true, mode: 0o700 });
    if (isSecureCacheDir(fallback, { requirePrivateMode: true })) {
      return fallback;
    }
  } catch {
    // Never throw when lock directory is unavailable or insecure.
  }

  return null;
}

function resolveCandidateLockPaths(
  namespace: string,
  key: string,
  options?: { cacheDir?: string; env?: NodeJS.ProcessEnv },
): string[] {
  if (options?.cacheDir) {
    if (!isSecureCacheDir(options.cacheDir, { requirePrivateMode: false })) {
      return [];
    }
    return [formatLockPathInDir(namespace, key, options.cacheDir)];
  }

  const paths: string[] = [];
  const primary = getDefaultCacheDir(options?.env);
  if (isSecureCacheDir(primary, { requirePrivateMode: false })) {
    paths.push(formatLockPathInDir(namespace, key, primary));
  }

  const fallback = getTempFallbackCacheDir(options?.env);
  if (fallback !== primary && isSecureCacheDir(fallback, { requirePrivateMode: true })) {
    paths.push(formatLockPathInDir(namespace, key, fallback));
  }

  return paths;
}

/**
 * Compute the `.lock` file path for a given `(namespace, key)` inside the cache directory.
 * Uses `.lock` so `clearCache()` (which only deletes `.json` files) does not remove active locks.
 */
export function getProcLockPath(
  namespace: string,
  key: string,
  options?: { cacheDir?: string; env?: NodeJS.ProcessEnv },
): string {
  const dir = options?.cacheDir ?? getDefaultCacheDir(options?.env);
  return formatLockPathInDir(namespace, key, dir);
}

/**
 * Check whether a positive OS PID currently exists via `process.kill(pid, 0)`.
 * Treats `EPERM` as alive and `ESRCH` or invalid PIDs as dead.
 */
export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return getErrnoCode(err) === 'EPERM';
  }
}

/**
 * Check whether an abandoned child PID is still alive and (on Linux) matches one of
 * `expectedCommands` via `/proc/<pid>/cmdline` to mitigate PID reuse.
 */
export function isExpectedChildAlive(pid: number, expectedCommands?: readonly string[]): boolean {
  if (!isPidAlive(pid)) {
    return false;
  }

  if (process.platform !== 'linux') {
    return true;
  }

  let raw: string;
  try {
    raw = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8');
  } catch (err) {
    const code = getErrnoCode(err);
    if (code === 'ENOENT' || code === 'ESRCH') {
      return false;
    }
    if (code === 'EACCES' || code === 'EPERM') {
      return true;
    }
    return true;
  }

  const normalizedExpected = (expectedCommands ?? [])
    .map((cmd) => cmd.trim().toLowerCase())
    .filter((cmd) => cmd.length > 0);
  if (normalizedExpected.length === 0) {
    return true;
  }

  const args = raw.split('\0').filter((segment) => segment.length > 0);
  if (args.length === 0) {
    return true;
  }

  for (const arg of args) {
    const lowerArg = arg.toLowerCase();
    const base = path.posix.basename(arg.replace(/\\/g, '/')).toLowerCase();
    for (const expected of normalizedExpected) {
      if (
        lowerArg === expected ||
        base === expected ||
        base.startsWith(`${expected}-`) ||
        base.startsWith(`${expected}.`)
      ) {
        return true;
      }
    }
  }

  return false;
}

/**
 * Read and validate a lock payload from `lockPath`. Rejects symlinks, directories,
 * and malformed payloads.
 */
export function readProcLock(lockPath: string): ProcLockPayload | null {
  try {
    const stat = fs.lstatSync(lockPath);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      return null;
    }
    const raw = fs.readFileSync(lockPath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) {
      return null;
    }

    const token = typeof parsed.token === 'string' && parsed.token.length > 0 ? parsed.token : null;
    const workerPid =
      typeof parsed.workerPid === 'number' &&
      Number.isInteger(parsed.workerPid) &&
      parsed.workerPid >= 0
        ? parsed.workerPid
        : null;
    const startedAt =
      typeof parsed.startedAt === 'number' && Number.isFinite(parsed.startedAt)
        ? parsed.startedAt
        : null;
    const leaseUntil =
      typeof parsed.leaseUntil === 'number' && Number.isFinite(parsed.leaseUntil)
        ? parsed.leaseUntil
        : null;
    const childPids = Array.isArray(parsed.childPids) ? normalizeChildPids(parsed.childPids) : null;

    if (
      token === null ||
      workerPid === null ||
      startedAt === null ||
      leaseUntil === null ||
      childPids === null
    ) {
      return null;
    }

    return {
      token,
      workerPid,
      startedAt,
      leaseUntil,
      childPids,
    };
  } catch {
    return null;
  }
}

interface LockInspection {
  exists: boolean;
  busy: boolean;
  invalidNode: boolean;
  lock: ProcLockPayload | null;
}

function inspectExistingLock(
  lockPath: string,
  options: {
    now: number;
    maxOrphanLeaseMs: number;
    initGraceMs: number;
    expectedChildCommands?: readonly string[];
  },
): LockInspection {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(lockPath);
  } catch (err) {
    if (getErrnoCode(err) === 'ENOENT') {
      return { exists: false, busy: false, invalidNode: false, lock: null };
    }
    return { exists: true, busy: false, invalidNode: true, lock: null };
  }

  if (!stat.isFile() || stat.isSymbolicLink()) {
    return { exists: true, busy: false, invalidNode: true, lock: null };
  }

  const existing = readProcLock(lockPath);
  if (!existing) {
    if (options.initGraceMs > 0) {
      const mtimeAgeMs = options.now - stat.mtimeMs;
      if (mtimeAgeMs >= -MAX_MTIME_FUTURE_JITTER_MS && mtimeAgeMs < options.initGraceMs) {
        return { exists: true, busy: true, invalidNode: false, lock: null };
      }
    }
    return { exists: true, busy: false, invalidNode: false, lock: null };
  }

  const elapsedSinceStart = options.now - existing.startedAt;
  if (
    elapsedSinceStart >= options.maxOrphanLeaseMs ||
    elapsedSinceStart < -MAX_FUTURE_CLOCK_SKEW_MS
  ) {
    return { exists: true, busy: false, invalidNode: false, lock: existing };
  }

  const leaseRemaining = existing.leaseUntil - options.now;
  const workerBusy =
    leaseRemaining > 0 &&
    leaseRemaining <= options.maxOrphanLeaseMs + MAX_FUTURE_CLOCK_SKEW_MS &&
    existing.workerPid > 0 &&
    isPidAlive(existing.workerPid);

  if (workerBusy) {
    return { exists: true, busy: true, invalidNode: false, lock: existing };
  }

  const childBusy = existing.childPids.some((pid) =>
    isExpectedChildAlive(pid, options.expectedChildCommands),
  );
  if (childBusy) {
    return { exists: true, busy: true, invalidNode: false, lock: existing };
  }

  return { exists: true, busy: false, invalidNode: false, lock: existing };
}

/**
 * Inspect whether an active cross-process lock currently guards `(namespace, key)` without
 * creating directories or modifying lock files.
 */
export function isProcLockBusy(
  namespace: string,
  key: string,
  options?: AcquireProcLockOptions,
): boolean {
  const now = resolveNow(options?.now);
  const maxOrphanLeaseMs = resolveNonNegativeMs(
    options?.maxOrphanLeaseMs,
    DEFAULT_PROC_LOCK_MAX_ORPHAN_LEASE_MS,
  );
  const initGraceMs = resolveNonNegativeMs(options?.initGraceMs, DEFAULT_PROC_LOCK_INIT_GRACE_MS);

  const candidates = resolveCandidateLockPaths(namespace, key, options);
  for (const lockPath of candidates) {
    const inspection = inspectExistingLock(lockPath, {
      now,
      maxOrphanLeaseMs,
      initGraceMs,
      expectedChildCommands: options?.expectedChildCommands,
    });
    if (inspection.busy) {
      return true;
    }
  }
  return false;
}

/**
 * Atomically acquire a cross-process single-flight lock via `O_CREAT | O_EXCL` (`flag: 'wx'`).
 * Reclaims stale locks only when both the owning worker and any tracked child processes are dead
 * (or when `maxOrphanLeaseMs` has elapsed).
 */
export function acquireProcLock(
  namespace: string,
  key: string,
  options?: AcquireProcLockOptions,
): AcquireProcLockResult {
  const dir = ensureWritableLockDir(options);
  if (!dir) {
    return { status: 'error' };
  }

  const lockPath = formatLockPathInDir(namespace, key, dir);
  const now = resolveNow(options?.now);
  const leaseMs = resolveNonNegativeMs(options?.leaseMs, DEFAULT_PROC_LOCK_LEASE_MS);
  const maxOrphanLeaseMs = resolveNonNegativeMs(
    options?.maxOrphanLeaseMs,
    DEFAULT_PROC_LOCK_MAX_ORPHAN_LEASE_MS,
  );
  const initGraceMs = resolveNonNegativeMs(options?.initGraceMs, DEFAULT_PROC_LOCK_INIT_GRACE_MS);
  const workerPid = resolveWorkerPid(options?.workerPid);
  const token = `${workerPid}-${crypto.randomBytes(8).toString('hex')}`;

  const payload: ProcLockPayload = {
    token,
    workerPid,
    startedAt: now,
    leaseUntil: now + leaseMs,
    childPids: [],
  };
  const serialized = JSON.stringify(payload);

  const tryCreate = (): 'acquired' | 'exists' | 'error' => {
    try {
      fs.writeFileSync(lockPath, serialized, {
        encoding: 'utf8',
        mode: 0o600,
        flag: 'wx',
      });
      return 'acquired';
    } catch (err) {
      if (getErrnoCode(err) === 'EEXIST') {
        return 'exists';
      }
      return 'error';
    }
  };

  const makeHandle = (): ProcLockHandle => ({
    lockPath,
    token: payload.token,
    workerPid: payload.workerPid,
    startedAt: payload.startedAt,
    leaseUntil: payload.leaseUntil,
    childPids: [],
  });

  const first = tryCreate();
  if (first === 'acquired') {
    return { status: 'acquired', handle: makeHandle() };
  }
  if (first === 'error') {
    return { status: 'error' };
  }

  const inspection = inspectExistingLock(lockPath, {
    now,
    maxOrphanLeaseMs,
    initGraceMs,
    expectedChildCommands: options?.expectedChildCommands,
  });

  if (inspection.invalidNode) {
    return { status: 'error' };
  }

  if (inspection.busy) {
    return { status: 'busy', lock: inspection.lock };
  }

  if (inspection.exists && !reclaimStaleProcLock(lockPath, inspection.lock?.token ?? null)) {
    return { status: 'busy', lock: readProcLock(lockPath) };
  }

  const retry = tryCreate();
  if (retry === 'acquired') {
    return { status: 'acquired', handle: makeHandle() };
  }
  if (retry === 'exists') {
    return { status: 'busy', lock: readProcLock(lockPath) };
  }
  return { status: 'error' };
}

/**
 * Remove a lock file previously inspected as stale (`expectedToken`, or `null` when it was
 * unreadable) without clobbering a fresh lock a racing process created in the meantime.
 * The file is first renamed to a private name, so only one reclaimer can take it; if the taken
 * file turns out to be a different (fresh) lock, it is linked back into place and `false` is
 * returned. Returns `true` when the stale lock is gone (or was already removed).
 */
export function reclaimStaleProcLock(lockPath: string, expectedToken: string | null): boolean {
  const graveyardPath = `${lockPath}.reclaim-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  try {
    fs.renameSync(lockPath, graveyardPath);
  } catch (err) {
    // ENOENT: another reclaimer already removed it, so the slot is free to retry.
    return getErrnoCode(err) === 'ENOENT';
  }

  const taken = readProcLock(graveyardPath);
  const takenToken = taken?.token ?? null;
  if (takenToken !== expectedToken) {
    // A racing process replaced the stale lock with its own fresh lock: put it back.
    try {
      fs.linkSync(graveyardPath, lockPath);
    } catch {
      // A third process already created a new lock; its owner keeps it.
    }
    try {
      fs.unlinkSync(graveyardPath);
    } catch {
      // Ignore cleanup errors.
    }
    return false;
  }

  try {
    fs.unlinkSync(graveyardPath);
  } catch {
    // Ignore cleanup errors.
  }
  return true;
}

/**
 * Atomically update a lock file owned by `handle` using a private `.locktmp-*` file and
 * `renameSync`, mutating `handle` in place only on success. Verifies token ownership on disk.
 */
export function updateProcLock(
  handle: ProcLockHandle,
  patch: {
    workerPid?: number;
    leaseUntil?: number;
    childPids?: readonly number[];
  },
): boolean {
  const current = readProcLock(handle.lockPath);
  if (!current || current.token !== handle.token) {
    return false;
  }

  const nextWorkerPid =
    patch.workerPid !== undefined
      ? Number.isInteger(patch.workerPid) && patch.workerPid >= 0
        ? patch.workerPid
        : current.workerPid
      : current.workerPid;
  const nextLeaseUntil =
    patch.leaseUntil !== undefined && Number.isFinite(patch.leaseUntil)
      ? patch.leaseUntil
      : current.leaseUntil;
  const nextChildPids =
    patch.childPids !== undefined
      ? normalizeChildPids(patch.childPids)
      : normalizeChildPids(current.childPids);

  const nextPayload: ProcLockPayload = {
    token: handle.token,
    workerPid: nextWorkerPid,
    startedAt: current.startedAt,
    leaseUntil: nextLeaseUntil,
    childPids: nextChildPids,
  };

  const dir = path.dirname(handle.lockPath);
  const rand = crypto.randomBytes(6).toString('hex');
  const tempPath = path.join(dir, `.locktmp-${process.pid}-${rand}`);

  try {
    fs.writeFileSync(tempPath, JSON.stringify(nextPayload), {
      encoding: 'utf8',
      mode: 0o600,
      flag: 'wx',
    });

    const latest = readProcLock(handle.lockPath);
    if (!latest || latest.token !== handle.token) {
      try {
        fs.unlinkSync(tempPath);
      } catch {
        // ignore cleanup failure
      }
      return false;
    }

    fs.renameSync(tempPath, handle.lockPath);
    handle.workerPid = nextPayload.workerPid;
    handle.startedAt = nextPayload.startedAt;
    handle.leaseUntil = nextPayload.leaseUntil;
    handle.childPids = [...nextPayload.childPids];
    return true;
  } catch {
    try {
      if (fs.existsSync(tempPath)) {
        fs.unlinkSync(tempPath);
      }
    } catch {
      // ignore cleanup failure
    }
    return false;
  }
}

/**
 * Adopt an already-acquired lock by matching `token`, atomically updating `workerPid` and
 * refreshing `leaseUntil`. Returns the adopted handle or `null` on mismatch/missing lock.
 */
export function adoptProcLock(
  namespace: string,
  key: string,
  token: string,
  options?: AcquireProcLockOptions,
): ProcLockHandle | null {
  if (!token) {
    return null;
  }

  const now = resolveNow(options?.now);
  const leaseMs = resolveNonNegativeMs(options?.leaseMs, DEFAULT_PROC_LOCK_LEASE_MS);
  const workerPid = resolveWorkerPid(options?.workerPid);
  const candidates = resolveCandidateLockPaths(namespace, key, options);

  for (const lockPath of candidates) {
    const payload = readProcLock(lockPath);
    if (!payload || payload.token !== token) {
      continue;
    }

    const handle: ProcLockHandle = {
      lockPath,
      token: payload.token,
      workerPid: payload.workerPid,
      startedAt: payload.startedAt,
      leaseUntil: payload.leaseUntil,
      childPids: [...payload.childPids],
    };

    const updated = updateProcLock(handle, {
      workerPid,
      leaseUntil: now + leaseMs,
    });
    return updated ? handle : null;
  }

  return null;
}

/**
 * Deduplicate a positive integer child PID into `handle.childPids` and atomically persist it.
 */
export function registerProcLockChild(handle: ProcLockHandle, pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  const nextChildPids = handle.childPids.includes(pid)
    ? [...handle.childPids]
    : [...handle.childPids, pid];
  return updateProcLock(handle, { childPids: nextChildPids });
}

/**
 * Release a lock owned by `handle`.
 * If `options.retainChildPids` contains any still-alive expected children, keeps the lock file
 * on disk with `workerPid: 0` and an orphan lease instead of unlinking so concurrent callers do
 * not spawn duplicate work behind an abandoned child. Otherwise verifies token ownership and
 * unlinks the lock file.
 */
export function releaseProcLock(
  handle: ProcLockHandle | null,
  options?: {
    retainChildPids?: readonly number[];
    expectedChildCommands?: readonly string[];
    orphanLeaseMs?: number;
    now?: number;
  },
): void {
  if (!handle) {
    return;
  }

  const liveRetained = normalizeChildPids(options?.retainChildPids ?? []).filter((pid) =>
    isExpectedChildAlive(pid, options?.expectedChildCommands),
  );

  if (liveRetained.length > 0) {
    const now = resolveNow(options?.now);
    const orphanLeaseMs = resolveNonNegativeMs(
      options?.orphanLeaseMs,
      DEFAULT_ORPHAN_RELEASE_LEASE_MS,
    );
    updateProcLock(handle, {
      workerPid: 0,
      childPids: liveRetained,
      leaseUntil: now + orphanLeaseMs,
    });
    return;
  }

  try {
    const current = readProcLock(handle.lockPath);
    if (current && current.token === handle.token) {
      fs.unlinkSync(handle.lockPath);
    }
  } catch {
    // Already removed or replaced.
  }
}
