import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  GitExecutionMode,
  GitProbeRequirements,
  NormalizedStatusContext,
} from '../core/types.js';
import {
  BoundedSpawnError,
  DEFAULT_MAX_BUFFER_BYTES,
  boundedExecFile,
} from '../utils/bounded-spawn.js';
import {
  DEFAULT_PROC_LOCK_LEASE_MS,
  acquireProcLock,
  adoptProcLock,
  isExpectedChildAlive,
  registerProcLockChild,
  releaseProcLock,
  updateProcLock,
  type ProcLockHandle,
} from '../utils/proc-lock.js';
import { getDefaultCacheDir, readCacheEntry, writeCache } from './cache.js';

export interface GitCommandRunOptions {
  signal?: AbortSignal;
  onSpawn?: (pid: number) => void;
  onAbandon?: (pid: number) => void;
  env?: NodeJS.ProcessEnv;
}

export type GitCommandRunner = (
  args: string[],
  cwd: string,
  timeoutMs: number,
  options?: GitCommandRunOptions,
) => Promise<string>;

export type GitMode = 'auto' | 'head-only' | 'off';

export interface GitMtimeFingerprint {
  gitDir: string;
  headMtimeMs: number | null;
  indexMtimeMs: number | null;
  refMtimeMs?: number | null;
  fetchHeadMtimeMs?: number | null;
  upstreamRefMtimeMs?: number | null;
}

export interface ProbedGitCapabilities {
  head: boolean;
  status: boolean;
  diffStat: boolean;
  remotes: boolean;
  untracked: boolean;
}

export interface GitBackgroundRefreshRequest {
  cwd: string;
  capabilities: GitProbeRequirements;
  cacheDir?: string;
  cacheTtlSeconds?: number;
  timeoutMs: number;
  lockToken: string;
  env: NodeJS.ProcessEnv;
}

export interface GitEnrichOptions {
  timeoutMs?: number;
  /**
   * Optional soft timeout (ms) for bounded git probing.
   * - In `'daemon'` mode (default when `softTimeoutMs` is passed without `executionMode: 'oneshot'`),
   *   returns stale positive cache or zero-subprocess `.git/HEAD` fallback immediately while the
   *   full git probe finishes in-process and populates the cache for subsequent polls.
   * - In `'oneshot'` mode (used by short-lived CLI `render` calls), aborts and SIGKILLs in-flight
   *   git process groups at `softTimeoutMs`, persists `slowRepo` + exponential backoff, retains any
   *   abandoned child PIDs in the cross-process lock, and returns immediate fallback.
   */
  softTimeoutMs?: number;
  cacheTtlMs?: number;
  /**
   * Cache TTL in seconds (maps directly to `config.cache.gitTtlSeconds`).
   * - `0`: persist without age expiry and invalidate automatically whenever
   *   `.git/HEAD`, `.git/index`, or the active symbolic ref `mtimeMs` changes.
   * - `> 0`: expire after `cacheTtlSeconds` OR earlier on mtime change.
   */
  cacheTtlSeconds?: number;
  cacheDir?: string;
  now?: number;
  /** Injectable git command runner for deterministic unit tests. */
  execGit?: GitCommandRunner;
  /** On-demand capability requirements derived from active statusline widgets. */
  requirements?: GitProbeRequirements;
  /** Execution strategy: `'oneshot'` for short-lived CLI renders or `'daemon'` for MCP servers. */
  executionMode?: GitExecutionMode;
  /** Environment override for deterministic `XSTATUSLINE_GIT_MODE` / cache / git resolution. */
  env?: NodeJS.ProcessEnv;
  /** Pre-acquired cross-process lock token adopted by the detached `__git-refresh` worker. */
  lockToken?: string;
  /** Prevent spawning detached `__git-refresh` workers (set inside the refresh worker itself). */
  skipBackgroundSpawn?: boolean;
  /** Injectable detached background worker spawner for deterministic unit tests. */
  spawnBackgroundRefresh?: (args: GitBackgroundRefreshRequest) => boolean;
  /** Observer invoked whenever git probing SIGKILLs/abandons one or more child PIDs. */
  onAbandonedChildPids?: (pids: number[]) => void;
  /** Internal observer invoked when oneshot mode aborts due to `softTimeoutMs` expiry. */
  onOneshotTimeout?: () => void;
  /** Optional pre-resolved workspace directory to avoid redundant `resolveWorkspaceCwdAsync` stats. */
  resolvedCwd?: string;
  /** Optional pre-resolved `.git` location (`null` means known non-git) from combined VCS detection. */
  preResolvedLocation?: ResolvedGitLocation | null;
}

export interface GitProbeResult {
  branch?: string;
  sha?: string;
  worktree?: string;
  repoRoot?: string;
  dirty: boolean;
  staged: number;
  unstaged: number;
  untracked: number;
  conflicts: number;
  ahead?: number;
  behind?: number;
  insertions?: number;
  deletions?: number;
  /**
   * Set when git status could not be probed, no stale positive cache was merged,
   * and there is no live positive diff evidence, so `git-changes` suppresses output
   * instead of falsely displaying clean `✓`.
   */
  statusUnavailable?: boolean;
  remoteHost?: string;
  remoteOwner?: string;
  remoteRepo?: string;
  upstreamHost?: string;
  upstreamOwner?: string;
  upstreamRepo?: string;
  isFork?: boolean;
}

export interface ParsedGitRemote {
  host: string;
  owner?: string;
  repo: string;
}

export interface GitConfigRemotesResult {
  readable: boolean;
  hasIncludes: boolean;
  originUrl?: string;
  upstreamUrl?: string;
  trackedRemoteName?: string;
  trackedRemoteUrl?: string;
  parsedRemote: ParsedGitRemote | null;
  parsedUpstream: ParsedGitRemote | null;
  isFork?: boolean;
  needsFallback: boolean;
}

export const DEFAULT_GIT_PROBE_REQUIREMENTS: GitProbeRequirements = {
  head: true,
  status: true,
  diffStat: true,
  remotes: true,
  untracked: 'auto',
};

export const GIT_BACKOFF_SCHEDULE_MS = [15_000, 30_000, 60_000, 120_000, 300_000] as const;
export const SELF_HEAL_UNTRACKED_INTERVAL_MS = 60 * 60_000;

/**
 * Resolve whether slow repositories should periodically retry `--untracked-files=normal`
 * after `SELF_HEAL_UNTRACKED_INTERVAL_MS`. Set `XSTATUSLINE_GIT_SELF_HEAL_UNTRACKED=0|false|off`
 * to disable retries on slow network filesystems.
 */
export function isSlowRepoSelfHealEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.XSTATUSLINE_GIT_SELF_HEAL_UNTRACKED?.trim().toLowerCase();
  if (raw === '0' || raw === 'false' || raw === 'off') {
    return false;
  }
  return true;
}

/**
 * Compute exponential backoff cooldown (ms) from consecutive timeout count:
 * `1 -> 15s, 2 -> 30s, 3 -> 60s, 4 -> 120s, 5+ -> 300s`.
 */
export function computeGitBackoffMs(consecutiveTimeouts: number): number {
  if (!Number.isFinite(consecutiveTimeouts) || consecutiveTimeouts <= 1) {
    return GIT_BACKOFF_SCHEDULE_MS[0];
  }
  const idx = Math.min(
    GIT_BACKOFF_SCHEDULE_MS.length - 1,
    Math.max(0, Math.floor(consecutiveTimeouts) - 1),
  );
  return GIT_BACKOFF_SCHEDULE_MS[idx]!;
}

/**
 * Resolve the environment escape hatch `XSTATUSLINE_GIT_MODE=auto|head-only|off`
 * (case-insensitive, defaults to `'auto'`).
 */
export function resolveGitMode(env: NodeJS.ProcessEnv = process.env): GitMode {
  const raw = env.XSTATUSLINE_GIT_MODE?.trim().toLowerCase();
  if (raw === 'off') {
    return 'off';
  }
  if (raw === 'head-only') {
    return 'head-only';
  }
  return 'auto';
}

/**
 * Parse HTTPS, SSH, or SCP-style git remote URLs into `{ host, owner, repo }`.
 * Handles GitHub/GitLab nested groups (e.g. `group/subgroup/repo.git`).
 */
export function parseGitRemoteUrl(remoteUrl: string | null | undefined): ParsedGitRemote | null {
  if (!remoteUrl || typeof remoteUrl !== 'string') {
    return null;
  }
  const trimmed = remoteUrl.trim();
  if (!trimmed) {
    return null;
  }

  let host: string | undefined;
  let pathPart: string | undefined;

  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      host = parsed.hostname;
      pathPart = parsed.pathname;
    } catch {
      return null;
    }
  } else {
    // Reject local Windows drive paths (`C:\repo` / `C:/repo`) before matching SCP-like syntax.
    if (/^[a-zA-Z]:[\\/]/.test(trimmed)) {
      return null;
    }
    // SCP-like syntax: git@github.com:owner/repo.git or alias:owner/repo.git
    const scpMatch = /^(?:[^@/\s]+@)?([^:/\s]+):(.+)$/.exec(trimmed);
    if (!scpMatch) {
      return null;
    }
    host = scpMatch[1];
    pathPart = scpMatch[2];
  }

  if (!host || !pathPart) {
    return null;
  }

  const cleanedPath = pathPart.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '');
  if (!cleanedPath) {
    return null;
  }

  const segments = cleanedPath.split('/').filter(Boolean);
  if (segments.length === 0) {
    return null;
  }

  const repo = segments[segments.length - 1];
  const owner = segments.length > 1 ? segments.slice(0, -1).join('/') : undefined;

  return {
    host,
    ...(owner ? { owner } : {}),
    repo,
  };
}

export interface CachedGitProbe {
  isRepo: boolean;
  fingerprint?: GitMtimeFingerprint | null;
  data?: GitProbeResult;
  degraded?: boolean;
  probedCapabilities?: ProbedGitCapabilities;
  consecutiveTimeouts?: number;
  slowRepo?: boolean;
  backoffUntil?: number;
  lastFullUntrackedAttemptAt?: number;
  consecutiveFastUnoSuccesses?: number;
}

export const DEFAULT_GIT_TIMEOUT_MS = 1_500;
const DEFAULT_ONESHOT_SOFT_TIMEOUT_MS = 300;
const BACKGROUND_GIT_TIMEOUT_MS = 3_000;
const FALLBACK_STATUS_TIMEOUT_MS = 800;
const BACKGROUND_FALLBACK_STATUS_TIMEOUT_MS = 1_500;
const DEFAULT_CACHE_TTL_MS = 2_000;
const STALE_FALLBACK_TTL_MS = 10 * 60 * 1000;
/**
 * Large finite TTL (~1000 years) used for `cacheTtlSeconds === 0` so entries persist
 * cleanly in JSON (`Infinity` serializes to `null`) and invalidate strictly via mtime.
 */
const MTIME_ONLY_CACHE_TTL_MS = 1000 * 365 * 24 * 60 * 60 * 1000;
const MAX_GITDIR_FILE_BYTES = 8192;
const MAX_GIT_CONFIG_BYTES = 256 * 1024;
const MAX_PACKED_REFS_BYTES = 2 * 1024 * 1024;
const MAX_WALK_UP_DEPTH = 64;
const MAX_SOFT_CACHE_ENTRIES = 64;
const MAX_BACKWARD_CLOCK_SKEW_MS = 60_000;
const GIT_EXPECTED_CHILD_COMMANDS = ['git'] as const;

export interface ResolvedGitLocation {
  gitDir: string;
  workTreeRoot: string;
}

export type DetectedVcsLocation =
  { type: 'jj'; jjRoot: string } | { type: 'git'; gitLocation: ResolvedGitLocation };

interface GitDirInspection {
  fingerprint: GitMtimeFingerprint;
  commonDir: string | null;
  headFallback: { branch?: string; sha?: string } | null;
  inferred: { worktree?: string; repoRoot?: string };
}

interface InternalProbeOutcome {
  result: GitProbeResult | null;
  wroteDiskCache: boolean;
  degraded: boolean;
  aborted?: boolean;
  probedCapabilities?: ProbedGitCapabilities;
}

interface PartialLiveGitData {
  diff?: { insertions: number; deletions: number };
  worktree?: string;
  repoRoot?: string;
  parsedRemote?: ParsedGitRemote | null;
  parsedUpstream?: ParsedGitRemote | null;
  isFork?: boolean;
}

interface InFlightGitProbe {
  fingerprint: GitMtimeFingerprint | null;
  requirements: GitProbeRequirements;
  promise: Promise<InternalProbeOutcome>;
  partialLive: PartialLiveGitData;
  abortController: AbortController;
}

interface DaemonFallbackEntry {
  fingerprint: GitMtimeFingerprint | null;
  data: GitProbeResult;
  degraded: boolean;
  probedCapabilities?: ProbedGitCapabilities;
  createdAt: number;
  expiresAt: number;
}

interface InProcessGitLock {
  fingerprint: GitMtimeFingerprint | null;
  handle: ProcLockHandle;
  abortController: AbortController;
  abandonedChildPids: Set<number>;
}

const inFlightGitProbes = new Map<string, InFlightGitProbe>();
const daemonFallbackCache = new Map<string, DaemonFallbackEntry>();
const latestSoftProbeSeq = new Map<string, number>();
const inProcessGitLocks = new Map<string, InProcessGitLock>();
let softProbeSeqCounter = 0;

function setBoundedMapEntry<K, V>(map: Map<K, V>, key: K, value: V): void {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= MAX_SOFT_CACHE_ENTRIES) {
    const oldestKey = map.keys().next().value;
    if (oldestKey !== undefined) {
      map.delete(oldestKey);
    }
  }
  map.set(key, value);
}

function normalizeRequirements(raw?: GitProbeRequirements): GitProbeRequirements {
  if (!raw) {
    return { ...DEFAULT_GIT_PROBE_REQUIREMENTS };
  }
  return {
    head: raw.head,
    status: raw.status,
    diffStat: raw.diffStat,
    remotes: raw.remotes,
    untracked:
      raw.untracked === 'normal' || raw.untracked === 'no' || raw.untracked === 'auto'
        ? raw.untracked
        : 'auto',
  };
}

function getCachedCapabilities(cached: CachedGitProbe): ProbedGitCapabilities {
  if (cached.probedCapabilities) {
    return cached.probedCapabilities;
  }
  // Legacy cache entries without `probedCapabilities` default to all covered except `untracked = !degraded`.
  return {
    head: true,
    status: true,
    diffStat: true,
    remotes: true,
    untracked: cached.degraded !== true,
  };
}

/**
 * Determine whether a cached git probe entry satisfies all requested `requirements`.
 */
export function cacheCoversRequirements(
  cached: Pick<CachedGitProbe, 'probedCapabilities' | 'degraded'>,
  requirements: GitProbeRequirements,
): boolean {
  const probed = getCachedCapabilities({ isRepo: true, ...cached });
  if (requirements.head && !probed.head) return false;
  if (requirements.status && !probed.status) return false;
  if (requirements.diffStat && !probed.diffStat) return false;
  if (requirements.remotes && !probed.remotes) return false;
  if (requirements.status && requirements.untracked === 'normal' && !probed.untracked) {
    return false;
  }
  return true;
}

function requirementsCover(existing: GitProbeRequirements, needed: GitProbeRequirements): boolean {
  if (needed.head && !existing.head) return false;
  if (needed.status && !existing.status) return false;
  if (needed.diffStat && !existing.diffStat) return false;
  if (needed.remotes && !existing.remotes) return false;
  if (needed.status && needed.untracked === 'normal' && existing.untracked !== 'normal') {
    return false;
  }
  if (needed.status && needed.untracked === 'auto' && existing.untracked === 'no') {
    return false;
  }
  return true;
}

function canonicalizePath(targetPath: string): string {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

async function canonicalizePathAsync(targetPath: string): Promise<string> {
  try {
    return await fs.promises.realpath(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

/**
 * Resolve the effective workspace directory from `cwd`, `projectDir`, and `repoRoot`.
 * Trims whitespace-only values and prefers the first existing directory when an earlier
 * path no longer exists on disk (falling back to the first non-empty path for mocked tests).
 */
export function resolveWorkspaceCwd(workspace: {
  cwd?: string;
  projectDir?: string;
  repoRoot?: string;
}): string | undefined {
  const candidates = [workspace.cwd, workspace.projectDir, workspace.repoRoot]
    .map((value) => (typeof value === 'string' ? value.trim() : ''))
    .filter((value) => value.length > 0);
  if (candidates.length === 0) {
    return undefined;
  }
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isDirectory()) {
        return candidate;
      }
    } catch {
      // try next candidate
    }
  }
  return candidates[0];
}

/**
 * Async variant of `resolveWorkspaceCwd` that uses `fs.promises.stat` so stalled
 * network/FUSE filesystems cannot block the Node.js event loop.
 */
export async function resolveWorkspaceCwdAsync(workspace: {
  cwd?: string;
  projectDir?: string;
  repoRoot?: string;
}): Promise<string | undefined> {
  const candidates = [workspace.cwd, workspace.projectDir, workspace.repoRoot]
    .map((value) => (typeof value === 'string' ? value.trim() : ''))
    .filter((value) => value.length > 0);
  if (candidates.length === 0) {
    return undefined;
  }
  for (const candidate of candidates) {
    try {
      if ((await fs.promises.stat(candidate)).isDirectory()) {
        return candidate;
      }
    } catch {
      // try next candidate
    }
  }
  return candidates[0];
}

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

async function checkDotGitAtAsync(dir: string): Promise<ResolvedGitLocation | null> {
  const dotGitPath = path.join(dir, '.git');
  try {
    const stat = await fs.promises.stat(dotGitPath);
    if (stat.isDirectory()) {
      return { gitDir: dotGitPath, workTreeRoot: dir };
    }
    if (stat.isFile() && stat.size > 0 && stat.size <= MAX_GITDIR_FILE_BYTES) {
      const content = await fs.promises.readFile(dotGitPath, 'utf8');
      const match = /^gitdir:\s*(.+)$/im.exec(content);
      const rawTarget = match?.[1]?.trim();
      if (rawTarget) {
        const resolved = path.isAbsolute(rawTarget)
          ? path.normalize(rawTarget)
          : path.resolve(dir, rawTarget);
        try {
          if ((await fs.promises.stat(resolved)).isDirectory()) {
            return { gitDir: resolved, workTreeRoot: dir };
          }
        } catch {
          // invalid gitdir pointer; continue walking up
        }
      }
    }
  } catch {
    // missing or unreadable .git
  }
  return null;
}

async function checkDotJjAtAsync(dir: string): Promise<string | null> {
  const dotJjPath = path.join(dir, '.jj');
  try {
    const stat = await fs.promises.stat(dotJjPath);
    if (stat.isDirectory()) {
      return dir;
    }
  } catch {
    // missing or unreadable .jj
  }
  return null;
}

async function walkUpForGitLocationAsync(startDir: string): Promise<ResolvedGitLocation | null> {
  let current = startDir;
  for (let depth = 0; depth < MAX_WALK_UP_DEPTH; depth += 1) {
    const gitLocation = await checkDotGitAtAsync(current);
    if (gitLocation) {
      return gitLocation;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }
  return null;
}

async function resolveGitLocationAsync(cwd: string): Promise<ResolvedGitLocation | null> {
  if (!cwd || typeof cwd !== 'string') {
    return null;
  }
  const trimmed = cwd.trim();
  if (!trimmed) {
    return null;
  }

  const resolved = path.resolve(trimmed);
  const direct = await walkUpForGitLocationAsync(resolved);
  if (direct) {
    return direct;
  }

  try {
    const real = await fs.promises.realpath(resolved);
    if (real !== resolved) {
      return await walkUpForGitLocationAsync(real);
    }
  } catch {
    // path does not exist or cannot be resolved
  }
  return null;
}

async function walkUpForVcsLocationAsync(startDir: string): Promise<DetectedVcsLocation | null> {
  let current = startDir;
  for (let depth = 0; depth < MAX_WALK_UP_DEPTH; depth += 1) {
    const [jjRoot, gitLocation] = await Promise.all([
      checkDotJjAtAsync(current),
      checkDotGitAtAsync(current),
    ]);
    if (jjRoot) {
      return { type: 'jj', jjRoot };
    }
    if (gitLocation) {
      return { type: 'git', gitLocation };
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
 * Walk upward from `cwd` checking `.jj` and `.git` in parallel at each level.
 * Preserves colocated JJ+Git precedence (`.jj` wins at the same directory level),
 * and stops immediately upon hitting `.git` so parent directories above a Git repo
 * are never probed for `.jj`. Falls back to `realpath` when `cwd` traverses a symlink.
 */
export async function detectVcsLocationAsync(cwd: string): Promise<DetectedVcsLocation | null> {
  if (!cwd || typeof cwd !== 'string') {
    return null;
  }
  const trimmed = cwd.trim();
  if (!trimmed) {
    return null;
  }

  const resolved = path.resolve(trimmed);
  const direct = await walkUpForVcsLocationAsync(resolved);
  if (direct) {
    return direct;
  }

  try {
    const real = await fs.promises.realpath(resolved);
    if (real !== resolved) {
      return await walkUpForVcsLocationAsync(real);
    }
  } catch {
    // path does not exist or cannot be resolved
  }
  return null;
}

function walkUpForGitLocation(startDir: string): ResolvedGitLocation | null {
  let current = startDir;
  for (let depth = 0; depth < MAX_WALK_UP_DEPTH; depth += 1) {
    const dotGitPath = path.join(current, '.git');
    try {
      const stat = fs.statSync(dotGitPath);
      if (stat.isDirectory()) {
        return { gitDir: dotGitPath, workTreeRoot: current };
      }
      if (stat.isFile() && stat.size > 0 && stat.size <= MAX_GITDIR_FILE_BYTES) {
        const content = fs.readFileSync(dotGitPath, 'utf8');
        const match = /^gitdir:\s*(.+)$/im.exec(content);
        const rawTarget = match?.[1]?.trim();
        if (rawTarget) {
          const resolved = path.isAbsolute(rawTarget)
            ? path.normalize(rawTarget)
            : path.resolve(current, rawTarget);
          try {
            if (fs.statSync(resolved).isDirectory()) {
              return { gitDir: resolved, workTreeRoot: current };
            }
          } catch {
            // invalid gitdir pointer; continue walking up
          }
        }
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

function resolveGitLocation(cwd: string): ResolvedGitLocation | null {
  if (!cwd || typeof cwd !== 'string') {
    return null;
  }
  const trimmed = cwd.trim();
  if (!trimmed) {
    return null;
  }

  const resolved = path.resolve(trimmed);
  const direct = walkUpForGitLocation(resolved);
  if (direct) {
    return direct;
  }

  try {
    const real = fs.realpathSync(resolved);
    if (real !== resolved) {
      return walkUpForGitLocation(real);
    }
  } catch {
    // path does not exist or cannot be resolved
  }
  return null;
}

/**
 * Walk upward from `cwd` to locate the active `.git` directory without spawning git.
 * Resolves linked worktree and submodule `.git` files containing a `gitdir:` pointer,
 * and falls back to the real filesystem path when `cwd` traverses a symlink.
 */
export function resolveGitDir(cwd: string): string | null {
  return resolveGitLocation(cwd)?.gitDir ?? null;
}

function resolveCommonGitDir(gitDir: string): string | null {
  const commonDirFile = path.join(gitDir, 'commondir');
  try {
    const stat = fs.statSync(commonDirFile);
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_GITDIR_FILE_BYTES) {
      return null;
    }
    const relCommon = fs.readFileSync(commonDirFile, 'utf8').trim();
    if (!relCommon) {
      return null;
    }
    return path.isAbsolute(relCommon) ? path.normalize(relCommon) : path.resolve(gitDir, relCommon);
  } catch {
    return null;
  }
}

function readLooseRefSha(baseDir: string, refName: string): string | undefined {
  try {
    const refPath = path.join(baseDir, refName);
    const stat = fs.statSync(refPath);
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_GITDIR_FILE_BYTES) {
      return undefined;
    }
    const content = fs.readFileSync(refPath, 'utf8').trim();
    if (/^[0-9a-f]{7,64}$/i.test(content)) {
      return content.slice(0, 7).toLowerCase();
    }
  } catch {
    // ignore missing or unreadable ref
  }
  return undefined;
}

function readPackedRefSha(baseDir: string, refName: string): string | undefined {
  try {
    const packedPath = path.join(baseDir, 'packed-refs');
    const stat = fs.statSync(packedPath);
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_PACKED_REFS_BYTES) {
      return undefined;
    }
    const content = fs.readFileSync(packedPath, 'utf8');
    for (const rawLine of content.split('\n')) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#') || line.startsWith('^')) {
        continue;
      }
      const spaceIdx = line.indexOf(' ');
      if (spaceIdx <= 0) {
        continue;
      }
      const oid = line.slice(0, spaceIdx);
      const name = line.slice(spaceIdx + 1).trim();
      if (name === refName && /^[0-9a-f]{7,64}$/i.test(oid)) {
        return oid.slice(0, 7).toLowerCase();
      }
    }
  } catch {
    // ignore missing or unreadable packed-refs
  }
  return undefined;
}

/**
 * Zero-subprocess fallback that reads branch name and short HEAD SHA directly from
 * `.git/HEAD` (and loose/packed refs or worktree `commondir`) when `git status` times out.
 */
export function readGitHeadFallback(gitDir: string): { branch?: string; sha?: string } | null {
  try {
    const headPath = path.join(gitDir, 'HEAD');
    const headStat = fs.statSync(headPath);
    if (!headStat.isFile() || headStat.size === 0 || headStat.size > MAX_GITDIR_FILE_BYTES) {
      return null;
    }
    const headContent = fs.readFileSync(headPath, 'utf8').trim();
    if (!headContent) {
      return null;
    }

    if (headContent.startsWith('ref:')) {
      const refName = headContent.slice('ref:'.length).trim();
      if (!refName || refName.includes('..') || path.isAbsolute(refName)) {
        return null;
      }
      const branch = refName.startsWith('refs/heads/')
        ? refName.slice('refs/heads/'.length)
        : refName;
      const commonDir = resolveCommonGitDir(gitDir);
      const sha =
        readLooseRefSha(gitDir, refName) ??
        (commonDir ? readLooseRefSha(commonDir, refName) : undefined) ??
        readPackedRefSha(commonDir ?? gitDir, refName);
      if (!branch && !sha) {
        return null;
      }
      return {
        ...(branch ? { branch } : {}),
        ...(sha ? { sha } : {}),
      };
    }

    if (/^[0-9a-f]{7,64}$/i.test(headContent)) {
      const sha = headContent.slice(0, 7).toLowerCase();
      return { branch: sha, sha };
    }

    return null;
  } catch {
    return null;
  }
}

function readHeadSymbolicRefName(gitDir: string): string | null {
  try {
    const headPath = path.join(gitDir, 'HEAD');
    const headStat = fs.statSync(headPath);
    if (!headStat.isFile() || headStat.size > MAX_GITDIR_FILE_BYTES) {
      return null;
    }
    const headContent = fs.readFileSync(headPath, 'utf8').trim();
    if (!headContent.startsWith('ref:')) {
      return null;
    }
    const refName = headContent.slice('ref:'.length).trim();
    if (!refName || refName.includes('..') || path.isAbsolute(refName) || refName.includes('\0')) {
      return null;
    }
    return refName;
  } catch {
    return null;
  }
}

function readRefMtimeMs(
  gitDir: string,
  commonDir: string | null,
  refName: string,
  allowPackedFallback: boolean,
): number | null {
  const directMtime = statMtimeMs(path.join(gitDir, refName));
  if (directMtime !== null) {
    return directMtime;
  }
  if (commonDir) {
    const commonRefMtime = statMtimeMs(path.join(commonDir, refName));
    if (commonRefMtime !== null) {
      return commonRefMtime;
    }
  }
  if (!allowPackedFallback) {
    return null;
  }
  return statMtimeMs(path.join(commonDir ?? gitDir, 'packed-refs'));
}

function stripGitConfigComment(raw: string): string {
  let inQuote = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\' && inQuote) {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inQuote = !inQuote;
      continue;
    }
    if (!inQuote && (ch === '#' || ch === ';')) {
      return raw.slice(0, i);
    }
  }
  return raw;
}

function parseGitConfigValue(rawVal: string): string {
  const cleaned = stripGitConfigComment(rawVal).trim();
  if (!cleaned) {
    return '';
  }
  if (cleaned.startsWith('"') && cleaned.endsWith('"') && cleaned.length >= 2) {
    return cleaned.slice(1, -1).replace(/\\(.)/g, '$1');
  }
  return cleaned;
}

/**
 * Zero-subprocess parser for `.git/config` (`path.join(commonDir ?? gitDir, 'config')`, bounded
 * by `MAX_GIT_CONFIG_BYTES`). Parses `[remote "origin"]`, `[remote "upstream"]`, and the tracked
 * branch remote's `url = ...`, and detects `[include]` / `[includeIf ...]` / `[url ...]` /
 * `config.worktree` sections so callers know when to fall back to `git remote get-url`.
 */
export function readGitRemotesFromConfig(
  gitDir: string,
  branchName?: string,
): GitConfigRemotesResult {
  const commonDir = resolveCommonGitDir(gitDir);
  const configDir = commonDir ?? gitDir;
  const configPath = path.join(configDir, 'config');

  let hasWorktreeConfig = false;
  if (commonDir && canonicalizePath(commonDir) !== canonicalizePath(gitDir)) {
    try {
      hasWorktreeConfig = fs.statSync(path.join(gitDir, 'config.worktree')).isFile();
    } catch {
      hasWorktreeConfig = false;
    }
  }

  let content: string;
  try {
    const stat = fs.statSync(configPath);
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_GIT_CONFIG_BYTES) {
      return {
        readable: false,
        hasIncludes: false,
        parsedRemote: null,
        parsedUpstream: null,
        needsFallback: true,
      };
    }
    content = fs.readFileSync(configPath, 'utf8');
  } catch {
    return {
      readable: false,
      hasIncludes: false,
      parsedRemote: null,
      parsedUpstream: null,
      needsFallback: true,
    };
  }

  let hasIncludes = false;
  let hasUrlRewrite = false;
  let currentRemote: string | null = null;
  let inTargetBranch = false;
  let trackedRemoteName: string | undefined;
  const remoteUrls = new Map<string, string>();

  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) {
      continue;
    }

    if (trimmed.startsWith('[')) {
      currentRemote = null;
      inTargetBranch = false;
      const header = stripGitConfigComment(trimmed).trim();

      if (/^\[include(?:if)?(?:\s|$|\])/i.test(header)) {
        hasIncludes = true;
        continue;
      }
      if (/^\[url(?:\s|$|\])/i.test(header)) {
        hasUrlRewrite = true;
        continue;
      }

      const remoteMatch = /^\[remote\s+"((?:\\.|[^"\\])+)"\]$/i.exec(header);
      if (remoteMatch) {
        currentRemote = remoteMatch[1]!.replace(/\\(.)/g, '$1');
        continue;
      }

      const legacyRemoteMatch = /^\[remote\.([^\]\s]+)\]$/i.exec(header);
      if (legacyRemoteMatch) {
        currentRemote = legacyRemoteMatch[1]!;
        continue;
      }

      if (branchName) {
        const branchMatch = /^\[branch\s+"((?:\\.|[^"\\])+)"\]$/i.exec(header);
        if (branchMatch) {
          const parsedName = branchMatch[1]!.replace(/\\(.)/g, '$1');
          inTargetBranch = parsedName === branchName;
        }
      }
      continue;
    }

    if (!currentRemote && !inTargetBranch) {
      continue;
    }

    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) {
      continue;
    }

    const key = trimmed.slice(0, eqIdx).trim().toLowerCase();
    const val = parseGitConfigValue(trimmed.slice(eqIdx + 1));
    if (!val) {
      continue;
    }

    if (currentRemote && key === 'url') {
      if (!remoteUrls.has(currentRemote)) {
        remoteUrls.set(currentRemote, val);
      }
    } else if (inTargetBranch && key === 'remote') {
      if (val !== '.' && !val.includes('..') && !val.includes('\0')) {
        trackedRemoteName = val;
      }
    }
  }

  const originUrl = remoteUrls.get('origin');
  const upstreamUrl = remoteUrls.get('upstream');
  const trackedRemoteUrl = trackedRemoteName ? remoteUrls.get(trackedRemoteName) : undefined;

  const parsedOrigin = originUrl ? parseGitRemoteUrl(originUrl) : null;
  const parsedUpstream = upstreamUrl ? parseGitRemoteUrl(upstreamUrl) : null;

  let parsedRemote = parsedOrigin;
  let trackedFallbackNeeded = false;
  if (!parsedRemote && trackedRemoteName && trackedRemoteName !== 'origin') {
    if (trackedRemoteName === 'upstream') {
      parsedRemote = parsedUpstream;
    } else if (trackedRemoteUrl) {
      parsedRemote = parseGitRemoteUrl(trackedRemoteUrl);
      if (!parsedRemote) {
        trackedFallbackNeeded = true;
      }
    } else {
      trackedFallbackNeeded = true;
    }
  }

  const primaryRemote = parsedOrigin ?? parsedRemote;
  const isFork = parsedUpstream
    ? primaryRemote
      ? remotesDiffer(primaryRemote, parsedUpstream)
      : false
    : undefined;

  const originUnparseable = originUrl !== undefined && !parsedOrigin;
  const upstreamUnparseable = upstreamUrl !== undefined && !parsedUpstream;
  const needsFallback =
    hasIncludes ||
    hasUrlRewrite ||
    hasWorktreeConfig ||
    originUnparseable ||
    upstreamUnparseable ||
    trackedFallbackNeeded;

  return {
    readable: true,
    hasIncludes,
    ...(originUrl !== undefined ? { originUrl } : {}),
    ...(upstreamUrl !== undefined ? { upstreamUrl } : {}),
    ...(trackedRemoteName !== undefined ? { trackedRemoteName } : {}),
    ...(trackedRemoteUrl !== undefined ? { trackedRemoteUrl } : {}),
    parsedRemote,
    parsedUpstream,
    ...(isFork !== undefined ? { isFork } : {}),
    needsFallback,
  };
}

function resolveBranchUpstreamTrackingRef(configDir: string, branchName: string): string | null {
  try {
    const configPath = path.join(configDir, 'config');
    const stat = fs.statSync(configPath);
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_GIT_CONFIG_BYTES) {
      return null;
    }
    const content = fs.readFileSync(configPath, 'utf8');
    let inTargetBranch = false;
    let remote: string | undefined;
    let merge: string | undefined;

    for (const rawLine of content.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) {
        continue;
      }
      if (trimmed.startsWith('[')) {
        if (inTargetBranch) {
          break;
        }
        const header = stripGitConfigComment(trimmed).trim();
        const sectionMatch = /^\[branch\s+"((?:\\.|[^"\\])+)"\]$/i.exec(header);
        if (sectionMatch) {
          const parsedName = sectionMatch[1]!.replace(/\\(.)/g, '$1');
          inTargetBranch = parsedName === branchName;
        } else {
          inTargetBranch = false;
        }
        continue;
      }
      if (!inTargetBranch) {
        continue;
      }
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx <= 0) {
        continue;
      }
      const key = trimmed.slice(0, eqIdx).trim().toLowerCase();
      const val = parseGitConfigValue(trimmed.slice(eqIdx + 1));
      if (key === 'remote' && val) {
        remote = val;
      } else if (key === 'merge' && val) {
        merge = val;
      }
    }

    if (!remote || !merge || remote === '.' || remote.includes('..') || remote.includes('\0')) {
      return null;
    }
    if (merge.includes('..') || merge.includes('\0') || path.isAbsolute(merge)) {
      return null;
    }
    if (merge.startsWith('refs/heads/')) {
      const targetBranch = merge.slice('refs/heads/'.length);
      return targetBranch ? `refs/remotes/${remote}/${targetBranch}` : null;
    }
    if (merge.startsWith('refs/remotes/')) {
      return merge;
    }
    return null;
  } catch {
    return null;
  }
}

function readFetchHeadMtimeMs(gitDir: string, commonDir: string | null): number | null {
  const direct = statMtimeMs(path.join(gitDir, 'FETCH_HEAD'));
  const common = commonDir ? statMtimeMs(path.join(commonDir, 'FETCH_HEAD')) : null;
  if (direct !== null && common !== null) {
    return Math.max(direct, common);
  }
  return direct ?? common;
}

function readUpstreamRefMtimeMs(
  gitDir: string,
  commonDir: string | null,
  refName: string | null,
): number | null {
  if (!refName || !refName.startsWith('refs/heads/')) {
    return null;
  }
  const branchName = refName.slice('refs/heads/'.length);
  if (!branchName) {
    return null;
  }
  const configuredRef = resolveBranchUpstreamTrackingRef(commonDir ?? gitDir, branchName);
  if (configuredRef) {
    return readRefMtimeMs(gitDir, commonDir, configuredRef, true);
  }
  // Fallback: check loose `refs/remotes/origin/<branch>` if present without reading packed-refs.
  return readRefMtimeMs(gitDir, commonDir, `refs/remotes/origin/${branchName}`, false);
}

async function resolveCommonGitDirAsync(gitDir: string): Promise<string | null> {
  const commonDirFile = path.join(gitDir, 'commondir');
  try {
    const stat = await fs.promises.stat(commonDirFile);
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_GITDIR_FILE_BYTES) {
      return null;
    }
    const relCommon = (await fs.promises.readFile(commonDirFile, 'utf8')).trim();
    if (!relCommon) {
      return null;
    }
    return path.isAbsolute(relCommon) ? path.normalize(relCommon) : path.resolve(gitDir, relCommon);
  } catch {
    return null;
  }
}

async function readLooseRefWithMtimeAsync(
  baseDir: string,
  refName: string,
): Promise<{ mtimeMs: number; sha?: string } | null> {
  try {
    const refPath = path.join(baseDir, refName);
    const stat = await fs.promises.stat(refPath);
    let sha: string | undefined;
    if (stat.isFile() && stat.size > 0 && stat.size <= MAX_GITDIR_FILE_BYTES) {
      const content = (await fs.promises.readFile(refPath, 'utf8')).trim();
      if (/^[0-9a-f]{7,64}$/i.test(content)) {
        sha = content.slice(0, 7).toLowerCase();
      }
    }
    return { mtimeMs: stat.mtimeMs, ...(sha ? { sha } : {}) };
  } catch {
    return null;
  }
}

async function readPackedRefWithMtimeAsync(
  baseDir: string,
  refName: string,
): Promise<{ mtimeMs: number; sha?: string } | null> {
  try {
    const packedPath = path.join(baseDir, 'packed-refs');
    const stat = await fs.promises.stat(packedPath);
    let sha: string | undefined;
    if (stat.isFile() && stat.size > 0 && stat.size <= MAX_PACKED_REFS_BYTES) {
      const content = await fs.promises.readFile(packedPath, 'utf8');
      for (const rawLine of content.split('\n')) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#') || line.startsWith('^')) {
          continue;
        }
        const spaceIdx = line.indexOf(' ');
        if (spaceIdx <= 0) {
          continue;
        }
        const oid = line.slice(0, spaceIdx);
        const name = line.slice(spaceIdx + 1).trim();
        if (name === refName && /^[0-9a-f]{7,64}$/i.test(oid)) {
          sha = oid.slice(0, 7).toLowerCase();
          break;
        }
      }
    }
    return { mtimeMs: stat.mtimeMs, ...(sha ? { sha } : {}) };
  } catch {
    return null;
  }
}

async function readHeadFileAsync(
  gitDir: string,
): Promise<{ mtimeMs: number | null; content: string | null }> {
  try {
    const headPath = path.join(gitDir, 'HEAD');
    const headStat = await fs.promises.stat(headPath);
    if (!headStat.isFile() || headStat.size === 0 || headStat.size > MAX_GITDIR_FILE_BYTES) {
      return { mtimeMs: headStat.mtimeMs, content: null };
    }
    const content = (await fs.promises.readFile(headPath, 'utf8')).trim();
    return { mtimeMs: headStat.mtimeMs, content: content || null };
  } catch {
    return { mtimeMs: null, content: null };
  }
}

function parseHeadContent(content: string | null): {
  symbolicRefName: string | null;
  branch?: string;
  detachedSha?: string;
} {
  if (!content) {
    return { symbolicRefName: null };
  }
  if (content.startsWith('ref:')) {
    const refName = content.slice('ref:'.length).trim();
    if (!refName || refName.includes('..') || path.isAbsolute(refName) || refName.includes('\0')) {
      return { symbolicRefName: null };
    }
    const branch = refName.startsWith('refs/heads/')
      ? refName.slice('refs/heads/'.length)
      : refName;
    return {
      symbolicRefName: refName,
      ...(branch ? { branch } : {}),
    };
  }
  if (/^[0-9a-f]{7,64}$/i.test(content)) {
    return { symbolicRefName: null, detachedSha: content.slice(0, 7).toLowerCase() };
  }
  return { symbolicRefName: null };
}

async function readRefMtimeMsAsync(
  gitDir: string,
  commonDir: string | null,
  refName: string,
  allowPackedFallback: boolean,
): Promise<number | null> {
  const directMtime = await statMtimeMsAsync(path.join(gitDir, refName));
  if (directMtime !== null) {
    return directMtime;
  }
  if (commonDir) {
    const commonRefMtime = await statMtimeMsAsync(path.join(commonDir, refName));
    if (commonRefMtime !== null) {
      return commonRefMtime;
    }
  }
  if (!allowPackedFallback) {
    return null;
  }
  return statMtimeMsAsync(path.join(commonDir ?? gitDir, 'packed-refs'));
}

async function resolveBranchUpstreamTrackingRefAsync(
  configDir: string,
  branchName: string,
): Promise<string | null> {
  try {
    const configPath = path.join(configDir, 'config');
    const stat = await fs.promises.stat(configPath);
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_GIT_CONFIG_BYTES) {
      return null;
    }
    const content = await fs.promises.readFile(configPath, 'utf8');
    let inTargetBranch = false;
    let remote: string | undefined;
    let merge: string | undefined;

    for (const rawLine of content.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) {
        continue;
      }
      if (trimmed.startsWith('[')) {
        if (inTargetBranch) {
          break;
        }
        const header = stripGitConfigComment(trimmed).trim();
        const sectionMatch = /^\[branch\s+"((?:\\.|[^"\\])+)"\]$/i.exec(header);
        if (sectionMatch) {
          const parsedName = sectionMatch[1]!.replace(/\\(.)/g, '$1');
          inTargetBranch = parsedName === branchName;
        } else {
          inTargetBranch = false;
        }
        continue;
      }
      if (!inTargetBranch) {
        continue;
      }
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx <= 0) {
        continue;
      }
      const key = trimmed.slice(0, eqIdx).trim().toLowerCase();
      const val = parseGitConfigValue(trimmed.slice(eqIdx + 1));
      if (key === 'remote' && val) {
        remote = val;
      } else if (key === 'merge' && val) {
        merge = val;
      }
    }

    if (!remote || !merge || remote === '.' || remote.includes('..') || remote.includes('\0')) {
      return null;
    }
    if (merge.includes('..') || merge.includes('\0') || path.isAbsolute(merge)) {
      return null;
    }
    if (merge.startsWith('refs/heads/')) {
      const targetBranch = merge.slice('refs/heads/'.length);
      return targetBranch ? `refs/remotes/${remote}/${targetBranch}` : null;
    }
    if (merge.startsWith('refs/remotes/')) {
      return merge;
    }
    return null;
  } catch {
    return null;
  }
}

async function readFetchHeadMtimeMsAsync(
  gitDir: string,
  commonDir: string | null,
): Promise<number | null> {
  const [direct, common] = await Promise.all([
    statMtimeMsAsync(path.join(gitDir, 'FETCH_HEAD')),
    commonDir ? statMtimeMsAsync(path.join(commonDir, 'FETCH_HEAD')) : Promise.resolve(null),
  ]);
  if (direct !== null && common !== null) {
    return Math.max(direct, common);
  }
  return direct ?? common;
}

async function readUpstreamRefMtimeMsAsync(
  gitDir: string,
  commonDir: string | null,
  refName: string | null,
): Promise<number | null> {
  if (!refName || !refName.startsWith('refs/heads/')) {
    return null;
  }
  const branchName = refName.slice('refs/heads/'.length);
  if (!branchName) {
    return null;
  }
  const configuredRef = await resolveBranchUpstreamTrackingRefAsync(
    commonDir ?? gitDir,
    branchName,
  );
  if (configuredRef) {
    return readRefMtimeMsAsync(gitDir, commonDir, configuredRef, true);
  }
  return readRefMtimeMsAsync(gitDir, commonDir, `refs/remotes/origin/${branchName}`, false);
}

async function buildFingerprintFromGitDirAsync(gitDir: string): Promise<GitMtimeFingerprint> {
  const [commonDir, headRaw, indexMtimeMs] = await Promise.all([
    resolveCommonGitDirAsync(gitDir),
    readHeadFileAsync(gitDir),
    statMtimeMsAsync(path.join(gitDir, 'index')),
  ]);
  const { symbolicRefName } = parseHeadContent(headRaw.content);
  const [refMtimeMs, fetchHeadMtimeMs, upstreamRefMtimeMs] = await Promise.all([
    symbolicRefName
      ? readRefMtimeMsAsync(gitDir, commonDir, symbolicRefName, true)
      : Promise.resolve(null),
    readFetchHeadMtimeMsAsync(gitDir, commonDir),
    readUpstreamRefMtimeMsAsync(gitDir, commonDir, symbolicRefName),
  ]);
  return {
    gitDir,
    headMtimeMs: headRaw.mtimeMs,
    indexMtimeMs,
    refMtimeMs,
    fetchHeadMtimeMs,
    upstreamRefMtimeMs,
  };
}

async function inspectGitDirAsync(location: ResolvedGitLocation): Promise<GitDirInspection> {
  const { gitDir, workTreeRoot } = location;
  const [commonDir, headRaw, indexMtimeMs, repoRoot] = await Promise.all([
    resolveCommonGitDirAsync(gitDir),
    readHeadFileAsync(gitDir),
    statMtimeMsAsync(path.join(gitDir, 'index')),
    canonicalizePathAsync(workTreeRoot),
  ]);

  const parsedHead = parseHeadContent(headRaw.content);
  const { symbolicRefName } = parsedHead;

  const readSymbolicRefInfo = async (): Promise<{
    refMtimeMs: number | null;
    sha?: string;
  }> => {
    if (!symbolicRefName) {
      return { refMtimeMs: null };
    }
    const direct = await readLooseRefWithMtimeAsync(gitDir, symbolicRefName);
    if (direct?.sha) {
      return { refMtimeMs: direct.mtimeMs, sha: direct.sha };
    }
    const common = commonDir ? await readLooseRefWithMtimeAsync(commonDir, symbolicRefName) : null;
    if (common?.sha) {
      return { refMtimeMs: direct?.mtimeMs ?? common.mtimeMs, sha: common.sha };
    }
    const packed = await readPackedRefWithMtimeAsync(commonDir ?? gitDir, symbolicRefName);
    return {
      refMtimeMs: direct?.mtimeMs ?? common?.mtimeMs ?? packed?.mtimeMs ?? null,
      ...(packed?.sha ? { sha: packed.sha } : {}),
    };
  };

  const [symRefInfo, fetchHeadMtimeMs, upstreamRefMtimeMs, canonicalCommon, canonicalGit] =
    await Promise.all([
      readSymbolicRefInfo(),
      readFetchHeadMtimeMsAsync(gitDir, commonDir),
      readUpstreamRefMtimeMsAsync(gitDir, commonDir, symbolicRefName),
      commonDir ? canonicalizePathAsync(commonDir) : Promise.resolve(null),
      commonDir ? canonicalizePathAsync(gitDir) : Promise.resolve(null),
    ]);

  let headFallback: { branch?: string; sha?: string } | null = null;
  if (symbolicRefName) {
    if (parsedHead.branch || symRefInfo.sha) {
      headFallback = {
        ...(parsedHead.branch ? { branch: parsedHead.branch } : {}),
        ...(symRefInfo.sha ? { sha: symRefInfo.sha } : {}),
      };
    }
  } else if (parsedHead.detachedSha) {
    headFallback = { branch: parsedHead.detachedSha, sha: parsedHead.detachedSha };
  }

  const inferred: { worktree?: string; repoRoot?: string } =
    commonDir && canonicalCommon !== canonicalGit
      ? {
          worktree: path.basename(repoRoot) || path.basename(gitDir),
          repoRoot,
        }
      : { repoRoot };

  return {
    fingerprint: {
      gitDir,
      headMtimeMs: headRaw.mtimeMs,
      indexMtimeMs,
      refMtimeMs: symRefInfo.refMtimeMs,
      fetchHeadMtimeMs,
      upstreamRefMtimeMs,
    },
    commonDir,
    headFallback,
    inferred,
  };
}

function parseGitConfigRemotesContent(
  content: string,
  hasWorktreeConfig: boolean,
  branchName?: string,
): GitConfigRemotesResult {
  let hasIncludes = false;
  let hasUrlRewrite = false;
  let currentRemote: string | null = null;
  let inTargetBranch = false;
  let trackedRemoteName: string | undefined;
  const remoteUrls = new Map<string, string>();

  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) {
      continue;
    }

    if (trimmed.startsWith('[')) {
      currentRemote = null;
      inTargetBranch = false;
      const header = stripGitConfigComment(trimmed).trim();

      if (/^\[include(?:if)?(?:\s|$|\])/i.test(header)) {
        hasIncludes = true;
        continue;
      }
      if (/^\[url(?:\s|$|\])/i.test(header)) {
        hasUrlRewrite = true;
        continue;
      }

      const remoteMatch = /^\[remote\s+"((?:\\.|[^"\\])+)"\]$/i.exec(header);
      if (remoteMatch) {
        currentRemote = remoteMatch[1]!.replace(/\\(.)/g, '$1');
        continue;
      }

      const legacyRemoteMatch = /^\[remote\.([^\]\s]+)\]$/i.exec(header);
      if (legacyRemoteMatch) {
        currentRemote = legacyRemoteMatch[1]!;
        continue;
      }

      if (branchName) {
        const branchMatch = /^\[branch\s+"((?:\\.|[^"\\])+)"\]$/i.exec(header);
        if (branchMatch) {
          const parsedName = branchMatch[1]!.replace(/\\(.)/g, '$1');
          inTargetBranch = parsedName === branchName;
        }
      }
      continue;
    }

    if (!currentRemote && !inTargetBranch) {
      continue;
    }

    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) {
      continue;
    }

    const key = trimmed.slice(0, eqIdx).trim().toLowerCase();
    const val = parseGitConfigValue(trimmed.slice(eqIdx + 1));
    if (!val) {
      continue;
    }

    if (currentRemote && key === 'url') {
      if (!remoteUrls.has(currentRemote)) {
        remoteUrls.set(currentRemote, val);
      }
    } else if (inTargetBranch && key === 'remote') {
      if (val !== '.' && !val.includes('..') && !val.includes('\0')) {
        trackedRemoteName = val;
      }
    }
  }

  const originUrl = remoteUrls.get('origin');
  const upstreamUrl = remoteUrls.get('upstream');
  const trackedRemoteUrl = trackedRemoteName ? remoteUrls.get(trackedRemoteName) : undefined;

  const parsedOrigin = originUrl ? parseGitRemoteUrl(originUrl) : null;
  const parsedUpstream = upstreamUrl ? parseGitRemoteUrl(upstreamUrl) : null;

  let parsedRemote = parsedOrigin;
  let trackedFallbackNeeded = false;
  if (!parsedRemote && trackedRemoteName && trackedRemoteName !== 'origin') {
    if (trackedRemoteName === 'upstream') {
      parsedRemote = parsedUpstream;
    } else if (trackedRemoteUrl) {
      parsedRemote = parseGitRemoteUrl(trackedRemoteUrl);
      if (!parsedRemote) {
        trackedFallbackNeeded = true;
      }
    } else {
      trackedFallbackNeeded = true;
    }
  }

  const primaryRemote = parsedOrigin ?? parsedRemote;
  const isFork = parsedUpstream
    ? primaryRemote
      ? remotesDiffer(primaryRemote, parsedUpstream)
      : false
    : undefined;

  const originUnparseable = originUrl !== undefined && !parsedOrigin;
  const upstreamUnparseable = upstreamUrl !== undefined && !parsedUpstream;
  const needsFallback =
    hasIncludes ||
    hasUrlRewrite ||
    hasWorktreeConfig ||
    originUnparseable ||
    upstreamUnparseable ||
    trackedFallbackNeeded;

  return {
    readable: true,
    hasIncludes,
    ...(originUrl !== undefined ? { originUrl } : {}),
    ...(upstreamUrl !== undefined ? { upstreamUrl } : {}),
    ...(trackedRemoteName !== undefined ? { trackedRemoteName } : {}),
    ...(trackedRemoteUrl !== undefined ? { trackedRemoteUrl } : {}),
    parsedRemote,
    parsedUpstream,
    ...(isFork !== undefined ? { isFork } : {}),
    needsFallback,
  };
}

async function readGitRemotesFromConfigAsync(
  gitDir: string,
  branchName?: string,
  preResolvedCommonDir?: string | null,
): Promise<GitConfigRemotesResult> {
  const commonDir =
    preResolvedCommonDir !== undefined
      ? preResolvedCommonDir
      : await resolveCommonGitDirAsync(gitDir);
  const configDir = commonDir ?? gitDir;
  const configPath = path.join(configDir, 'config');

  let hasWorktreeConfig = false;
  if (commonDir) {
    const [canonicalCommon, canonicalGit] = await Promise.all([
      canonicalizePathAsync(commonDir),
      canonicalizePathAsync(gitDir),
    ]);
    if (canonicalCommon !== canonicalGit) {
      try {
        hasWorktreeConfig = (await fs.promises.stat(path.join(gitDir, 'config.worktree'))).isFile();
      } catch {
        hasWorktreeConfig = false;
      }
    }
  }

  let content: string;
  try {
    const stat = await fs.promises.stat(configPath);
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_GIT_CONFIG_BYTES) {
      return {
        readable: false,
        hasIncludes: false,
        parsedRemote: null,
        parsedUpstream: null,
        needsFallback: true,
      };
    }
    content = await fs.promises.readFile(configPath, 'utf8');
  } catch {
    return {
      readable: false,
      hasIncludes: false,
      parsedRemote: null,
      parsedUpstream: null,
      needsFallback: true,
    };
  }

  return parseGitConfigRemotesContent(content, hasWorktreeConfig, branchName);
}

async function readGitHeadFallbackAsync(
  gitDir: string,
  preResolvedCommonDir?: string | null,
): Promise<{ branch?: string; sha?: string } | null> {
  const headRaw = await readHeadFileAsync(gitDir);
  const parsed = parseHeadContent(headRaw.content);
  if (parsed.symbolicRefName) {
    const commonDir =
      preResolvedCommonDir !== undefined
        ? preResolvedCommonDir
        : await resolveCommonGitDirAsync(gitDir);
    const direct = await readLooseRefWithMtimeAsync(gitDir, parsed.symbolicRefName);
    const sha =
      direct?.sha ??
      (commonDir
        ? (await readLooseRefWithMtimeAsync(commonDir, parsed.symbolicRefName))?.sha
        : undefined) ??
      (await readPackedRefWithMtimeAsync(commonDir ?? gitDir, parsed.symbolicRefName))?.sha;
    if (!parsed.branch && !sha) {
      return null;
    }
    return {
      ...(parsed.branch ? { branch: parsed.branch } : {}),
      ...(sha ? { sha } : {}),
    };
  }
  if (parsed.detachedSha) {
    return { branch: parsed.detachedSha, sha: parsed.detachedSha };
  }
  return null;
}

function buildFingerprintFromGitDir(gitDir: string): GitMtimeFingerprint {
  const commonDir = resolveCommonGitDir(gitDir);
  const symbolicRefName = readHeadSymbolicRefName(gitDir);
  return {
    gitDir,
    headMtimeMs: statMtimeMs(path.join(gitDir, 'HEAD')),
    indexMtimeMs: statMtimeMs(path.join(gitDir, 'index')),
    refMtimeMs: symbolicRefName ? readRefMtimeMs(gitDir, commonDir, symbolicRefName, true) : null,
    fetchHeadMtimeMs: readFetchHeadMtimeMs(gitDir, commonDir),
    upstreamRefMtimeMs: readUpstreamRefMtimeMs(gitDir, commonDir, symbolicRefName),
  };
}

/**
 * Snapshot the filesystem mtimes of `.git/HEAD`, `.git/index`, (when symbolic) the active
 * branch ref file (or `packed-refs`), `FETCH_HEAD`, and the upstream remote-tracking ref
 * for zero-subprocess git cache invalidation.
 */
export function readGitMtimeFingerprint(cwd: string): GitMtimeFingerprint | null {
  const gitDir = resolveGitDir(cwd);
  if (!gitDir) {
    return null;
  }
  return buildFingerprintFromGitDir(gitDir);
}

function fingerprintsMatch(
  cached: GitMtimeFingerprint | null | undefined,
  current: GitMtimeFingerprint | null,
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
    cached.gitDir === current.gitDir &&
    cached.headMtimeMs === current.headMtimeMs &&
    cached.indexMtimeMs === current.indexMtimeMs &&
    (cached.refMtimeMs ?? null) === (current.refMtimeMs ?? null) &&
    (cached.fetchHeadMtimeMs ?? null) === (current.fetchHeadMtimeMs ?? null) &&
    (cached.upstreamRefMtimeMs ?? null) === (current.upstreamRefMtimeMs ?? null)
  );
}

/**
 * Compare core local `.git` mtimes (`gitDir`, `HEAD`, `index`, active branch ref)
 * used to decide whether an active backoff window should break early.
 */
function coreFingerprintsMatch(
  cached: GitMtimeFingerprint | null | undefined,
  current: GitMtimeFingerprint | null,
): boolean {
  if (!cached || !current) {
    return false;
  }
  return (
    cached.gitDir === current.gitDir &&
    cached.headMtimeMs === current.headMtimeMs &&
    cached.indexMtimeMs === current.indexMtimeMs &&
    (cached.refMtimeMs ?? null) === (current.refMtimeMs ?? null)
  );
}

function resolveGitCacheStrategy(options?: GitEnrichOptions): {
  effectiveTtlMs: number;
  bypassCache: boolean;
} {
  if (
    options?.cacheTtlSeconds !== undefined &&
    Number.isFinite(options.cacheTtlSeconds) &&
    options.cacheTtlSeconds >= 0
  ) {
    if (options.cacheTtlSeconds === 0) {
      return { effectiveTtlMs: MTIME_ONLY_CACHE_TTL_MS, bypassCache: false };
    }
    return {
      effectiveTtlMs: Math.max(1, Math.round(options.cacheTtlSeconds * 1000)),
      bypassCache: false,
    };
  }
  if (options?.cacheTtlMs !== undefined && Number.isFinite(options.cacheTtlMs)) {
    if (options.cacheTtlMs <= 0) {
      return { effectiveTtlMs: 0, bypassCache: true };
    }
    return { effectiveTtlMs: options.cacheTtlMs, bypassCache: false };
  }
  return { effectiveTtlMs: DEFAULT_CACHE_TTL_MS, bypassCache: false };
}

function resolveEffectiveCacheDir(options?: GitEnrichOptions): string | undefined {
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

function remotesDiffer(a: ParsedGitRemote, b: ParsedGitRemote): boolean {
  return (
    a.host.toLowerCase() !== b.host.toLowerCase() ||
    (a.owner ?? '').toLowerCase() !== (b.owner ?? '').toLowerCase() ||
    a.repo.toLowerCase() !== b.repo.toLowerCase()
  );
}

async function defaultRunGit(
  args: string[],
  cwd: string,
  timeoutMs: number,
  runOptions?: GitCommandRunOptions,
): Promise<string> {
  const baseEnv = runOptions?.env ?? process.env;
  const { stdout } = await boundedExecFile('git', args, {
    cwd,
    timeoutMs,
    maxBufferBytes: DEFAULT_MAX_BUFFER_BYTES,
    signal: runOptions?.signal,
    onSpawn: runOptions?.onSpawn,
    onAbandon: runOptions?.onAbandon,
    env: {
      ...baseEnv,
      GIT_OPTIONAL_LOCKS: '0',
      GIT_TERMINAL_PROMPT: '0',
      LC_ALL: 'C',
    },
  });
  return stdout;
}

function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== 'object') {
    return false;
  }
  if (err instanceof BoundedSpawnError && err.aborted) {
    return true;
  }
  const rec = err as { aborted?: unknown; code?: unknown; name?: unknown };
  return rec.aborted === true || rec.code === 'ABORT_ERR' || rec.name === 'AbortError';
}

function isTimeoutOrBufferError(err: unknown): boolean {
  if (!err || typeof err !== 'object') {
    return false;
  }
  if (err instanceof BoundedSpawnError) {
    return err.timedOut === true || err.aborted === true || err.maxBufferExceeded === true;
  }
  const rec = err as {
    killed?: unknown;
    signal?: unknown;
    code?: unknown;
    name?: unknown;
    message?: unknown;
    timedOut?: unknown;
    aborted?: unknown;
    maxBufferExceeded?: unknown;
  };
  if (rec.timedOut === true || rec.aborted === true || rec.maxBufferExceeded === true) {
    return true;
  }
  if (rec.killed === true) {
    return true;
  }
  if (rec.signal === 'SIGTERM' || rec.signal === 'SIGKILL') {
    return true;
  }
  if (
    rec.code === 'ETIMEDOUT' ||
    rec.code === 'ABORT_ERR' ||
    rec.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
  ) {
    return true;
  }
  if (rec.name === 'TimeoutError' || rec.name === 'AbortError') {
    return true;
  }
  if (typeof rec.message === 'string' && /timed?\s*out|maxBuffer/i.test(rec.message)) {
    return true;
  }
  return false;
}

function isTransientSpawnError(err: unknown): boolean {
  if (!err || typeof err !== 'object') {
    return false;
  }
  const code = (err as { code?: unknown }).code;
  return code === 'EAGAIN' || code === 'EMFILE' || code === 'ENFILE' || code === 'ENOMEM';
}

function isNotAGitRepoError(err: unknown): boolean {
  if (!err || typeof err !== 'object') {
    return false;
  }
  const rec = err as { stderr?: unknown; message?: unknown };
  const text = `${typeof rec.stderr === 'string' ? rec.stderr : ''} ${typeof rec.message === 'string' ? rec.message : ''}`;
  return /not a git repository/i.test(text);
}

function resolvePositiveTimeoutMs(explicit: number | undefined, fallback: number): number {
  return typeof explicit === 'number' && Number.isFinite(explicit) && explicit > 0
    ? Math.max(1, Math.floor(explicit))
    : fallback;
}

async function isFingerprintStillCurrentAsync(
  normalizedCwd: string,
  expectedFingerprint: GitMtimeFingerprint | null,
): Promise<boolean> {
  if (expectedFingerprint !== null) {
    try {
      const stat = await fs.promises.stat(expectedFingerprint.gitDir);
      if (!stat.isDirectory()) {
        return false;
      }
    } catch {
      return false;
    }
    const liveFingerprint = await buildFingerprintFromGitDirAsync(expectedFingerprint.gitDir);
    return fingerprintsMatch(expectedFingerprint, liveFingerprint);
  }
  const liveLocation = await resolveGitLocationAsync(normalizedCwd);
  return liveLocation === null;
}

function runGit(
  args: string[],
  cwd: string,
  timeoutMs: number,
  runner: GitCommandRunner = defaultRunGit,
  runOptions?: GitCommandRunOptions,
): Promise<string> {
  const safeArgs = args[0] === '--no-optional-locks' ? args : ['--no-optional-locks', ...args];
  return runner(safeArgs, cwd, timeoutMs, runOptions);
}

function parsePorcelainV2Status(stdout: string): {
  branch?: string;
  sha?: string;
  upstreamRemote?: string;
  staged: number;
  unstaged: number;
  untracked: number;
  conflicts: number;
  dirty: boolean;
  ahead?: number;
  behind?: number;
} {
  let branch: string | undefined;
  let headOid: string | undefined;
  let upstreamRemote: string | undefined;
  let staged = 0;
  let unstaged = 0;
  let untracked = 0;
  let conflicts = 0;
  let ahead: number | undefined;
  let behind: number | undefined;

  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.trimEnd();
    if (!line) {
      continue;
    }

    if (line.startsWith('# branch.oid ')) {
      const oid = line.slice('# branch.oid '.length).trim();
      if (oid && oid !== '(initial)') {
        headOid = oid;
      }
      continue;
    }

    if (line.startsWith('# branch.head ')) {
      const head = line.slice('# branch.head '.length).trim();
      if (head && head !== '(detached)') {
        branch = head;
      }
      continue;
    }

    if (line.startsWith('# branch.upstream ')) {
      const upstream = line.slice('# branch.upstream '.length).trim();
      const slashIdx = upstream.indexOf('/');
      if (slashIdx > 0) {
        upstreamRemote = upstream.slice(0, slashIdx);
      }
      continue;
    }

    if (line.startsWith('# branch.ab ')) {
      const match = /\+(\d+)\s+-(\d+)/.exec(line);
      if (match) {
        ahead = Number.parseInt(match[1]!, 10);
        behind = Number.parseInt(match[2]!, 10);
      }
      continue;
    }

    if (line.startsWith('1 ') || line.startsWith('2 ')) {
      const xy = line.slice(2, 4);
      if (xy.length === 2) {
        if (xy[0] !== '.') staged += 1;
        if (xy[1] !== '.') unstaged += 1;
      }
      continue;
    }

    if (line.startsWith('u ')) {
      unstaged += 1;
      conflicts += 1;
      continue;
    }

    if (line.startsWith('? ')) {
      untracked += 1;
    }
  }

  const sha = headOid ? headOid.slice(0, 7) : undefined;
  if (!branch && sha) {
    branch = sha;
  }

  return {
    branch,
    sha,
    upstreamRemote,
    staged,
    unstaged,
    untracked,
    conflicts,
    dirty: staged + unstaged + untracked + conflicts > 0,
    ahead,
    behind,
  };
}

function parseNumstat(stdout: string): { insertions: number; deletions: number } {
  let insertions = 0;
  let deletions = 0;
  for (const line of stdout.split('\n')) {
    if (!line) continue;
    const parts = line.split('\t');
    if (parts.length < 2) continue;
    const added = Number.parseInt(parts[0]!, 10);
    const removed = Number.parseInt(parts[1]!, 10);
    if (Number.isFinite(added)) insertions += added;
    if (Number.isFinite(removed)) deletions += removed;
  }
  return { insertions, deletions };
}

function parseRevParseOutput(
  revParseStdout: string,
  cwd: string,
): { worktree?: string; repoRoot?: string } {
  const lines = revParseStdout
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length < 2) {
    return {};
  }
  const gitDir = path.resolve(cwd, lines[0]!);
  const commonDir = path.resolve(cwd, lines[1]!);
  const repoRoot = lines[2] ? path.resolve(cwd, lines[2]) : undefined;
  let worktree: string | undefined;
  if (gitDir !== commonDir) {
    worktree = repoRoot ? path.basename(repoRoot) : path.basename(gitDir);
  }
  return {
    ...(worktree ? { worktree } : {}),
    ...(repoRoot ? { repoRoot } : {}),
  };
}

async function resolveRemotesFromSubprocess(
  timeoutMs: number,
  runTrackedGit: (args: string[], cmdTimeoutMs: number) => Promise<string>,
  remoteRes: PromiseSettledResult<string> | undefined,
  upstreamRemoteRes: PromiseSettledResult<string> | undefined,
  upstreamRemoteName?: string,
  signal?: AbortSignal,
): Promise<{
  parsedRemote: ParsedGitRemote | null;
  parsedUpstream: ParsedGitRemote | null;
  isFork?: boolean;
}> {
  const parsedOrigin =
    remoteRes?.status === 'fulfilled' ? parseGitRemoteUrl(remoteRes.value) : null;
  const parsedUpstream =
    upstreamRemoteRes?.status === 'fulfilled' ? parseGitRemoteUrl(upstreamRemoteRes.value) : null;

  let parsedRemote = parsedOrigin;
  // Fall back to the active branch's tracked upstream remote when `origin` does not exist.
  if (!parsedRemote && upstreamRemoteName && upstreamRemoteName !== 'origin') {
    if (upstreamRemoteName === 'upstream') {
      parsedRemote = parsedUpstream;
    } else if (!signal?.aborted) {
      try {
        const trackedUrl = await runTrackedGit(
          ['remote', 'get-url', '--', upstreamRemoteName],
          timeoutMs,
        );
        parsedRemote = parseGitRemoteUrl(trackedUrl);
      } catch {
        // ignore missing upstream remote
      }
    }
  }

  const primaryRemote = parsedOrigin ?? parsedRemote;
  const isFork = parsedUpstream
    ? primaryRemote
      ? remotesDiffer(primaryRemote, parsedUpstream)
      : false
    : undefined;

  return { parsedRemote, parsedUpstream, isFork };
}

async function inferWorktreeAndRootAsync(
  location: ResolvedGitLocation | null,
  preResolvedCommonDir?: string | null,
): Promise<{
  worktree?: string;
  repoRoot?: string;
}> {
  if (!location) {
    return {};
  }
  const { gitDir, workTreeRoot } = location;
  const [repoRoot, commonDir] = await Promise.all([
    canonicalizePathAsync(workTreeRoot),
    preResolvedCommonDir !== undefined
      ? Promise.resolve(preResolvedCommonDir)
      : resolveCommonGitDirAsync(gitDir),
  ]);
  if (commonDir) {
    const [canonicalCommon, canonicalGit] = await Promise.all([
      canonicalizePathAsync(commonDir),
      canonicalizePathAsync(gitDir),
    ]);
    if (canonicalCommon !== canonicalGit) {
      return {
        worktree: path.basename(repoRoot) || path.basename(gitDir),
        repoRoot,
      };
    }
  }
  return { repoRoot };
}

function applyRemoteFields(
  target: GitProbeResult,
  parsedRemote?: ParsedGitRemote | null,
  parsedUpstream?: ParsedGitRemote | null,
  isFork?: boolean,
): void {
  if (parsedRemote) {
    target.remoteHost = parsedRemote.host;
    target.remoteRepo = parsedRemote.repo;
    if (parsedRemote.owner) {
      target.remoteOwner = parsedRemote.owner;
    } else {
      delete target.remoteOwner;
    }
  }
  if (parsedUpstream) {
    target.upstreamHost = parsedUpstream.host;
    target.upstreamRepo = parsedUpstream.repo;
    if (parsedUpstream.owner) {
      target.upstreamOwner = parsedUpstream.owner;
    } else {
      delete target.upstreamOwner;
    }
  }
  if (isFork !== undefined) {
    target.isFork = isFork;
  }
}

function mergeStaleGitData(
  staleData: GitProbeResult,
  headFallback: { branch?: string; sha?: string } | null,
  inferred: { worktree?: string; repoRoot?: string },
  live?: PartialLiveGitData,
): GitProbeResult {
  const branchChanged = Boolean(
    headFallback?.branch && staleData.branch && headFallback.branch !== staleData.branch,
  );
  const shaChanged = Boolean(headFallback?.sha && headFallback.sha !== staleData.sha);
  const headChanged = branchChanged || shaChanged;
  const nextBranch = headFallback?.branch ?? staleData.branch;
  const nextSha = headFallback?.sha ?? (headChanged ? undefined : staleData.sha);
  const liveDiff = live?.diff;
  const insertions = liveDiff
    ? liveDiff.insertions
    : headChanged
      ? undefined
      : staleData.insertions;
  const deletions = liveDiff ? liveDiff.deletions : headChanged ? undefined : staleData.deletions;
  const dirty = Boolean(
    (liveDiff && (liveDiff.insertions > 0 || liveDiff.deletions > 0)) ||
    (!headChanged && staleData.dirty),
  );
  const nextWorktree = live?.worktree ?? staleData.worktree ?? inferred.worktree;
  const nextRepoRoot = live?.repoRoot ?? staleData.repoRoot ?? inferred.repoRoot;

  const hasLiveDiffEvidence = Boolean(
    liveDiff && (liveDiff.insertions > 0 || liveDiff.deletions > 0),
  );
  const merged: GitProbeResult = {
    ...staleData,
    branch: nextBranch,
    worktree: nextWorktree,
    ...(nextRepoRoot ? { repoRoot: nextRepoRoot } : {}),
    dirty,
    ...(headChanged ? { staged: 0, unstaged: 0, untracked: 0, conflicts: 0 } : {}),
  };
  if (headChanged && !hasLiveDiffEvidence) {
    merged.statusUnavailable = true;
  } else {
    delete merged.statusUnavailable;
  }

  if (nextSha) {
    merged.sha = nextSha;
  } else {
    delete merged.sha;
  }
  if (insertions !== undefined) {
    merged.insertions = insertions;
  } else {
    delete merged.insertions;
  }
  if (deletions !== undefined) {
    merged.deletions = deletions;
  } else {
    delete merged.deletions;
  }
  if (headChanged) {
    delete merged.ahead;
    delete merged.behind;
  }
  applyRemoteFields(merged, live?.parsedRemote, live?.parsedUpstream, live?.isFork);
  return merged;
}

function readBestStalePositiveData(
  cacheKey: string,
  softKey: string | undefined,
  currentFingerprint: GitMtimeFingerprint | null,
  effectiveCacheDir: string | undefined,
  now: number,
): GitProbeResult | null {
  let bestData: GitProbeResult | null = null;
  let bestCreatedAt = -Infinity;

  const staleEntry = readCacheEntry<CachedGitProbe>('git', cacheKey, STALE_FALLBACK_TTL_MS, {
    cacheDir: effectiveCacheDir,
    now,
    allowExpired: true,
  });
  const staleVal = staleEntry?.value;
  if (
    staleEntry &&
    staleVal?.isRepo === true &&
    staleVal.data !== undefined &&
    staleVal.data.statusUnavailable !== true &&
    staleVal.fingerprint?.gitDir === currentFingerprint?.gitDir
  ) {
    bestData = staleVal.data;
    bestCreatedAt = staleEntry.createdAt;
  }

  if (softKey) {
    const memEntry = daemonFallbackCache.get(softKey);
    if (
      memEntry &&
      memEntry.data.statusUnavailable !== true &&
      now - memEntry.createdAt <= STALE_FALLBACK_TTL_MS &&
      memEntry.fingerprint?.gitDir === currentFingerprint?.gitDir &&
      memEntry.createdAt > bestCreatedAt
    ) {
      bestData = memEntry.data;
    }
  }

  return bestData;
}

async function buildZeroSubprocessFallbackAsync(
  cacheKey: string,
  softKey: string | undefined,
  gitLocation: ResolvedGitLocation | null,
  currentFingerprint: GitMtimeFingerprint | null,
  bypassCache: boolean,
  effectiveCacheDir: string | undefined,
  now: number,
  requirements: GitProbeRequirements,
  live?: PartialLiveGitData,
  fallbackOptions?: {
    inspection?: GitDirInspection | null;
    skipWorkspaceIo?: boolean;
  },
): Promise<GitProbeResult | null> {
  const inspection = fallbackOptions?.inspection;
  const skipWorkspaceIo = fallbackOptions?.skipWorkspaceIo === true;

  const headFallback = inspection
    ? inspection.headFallback
    : !skipWorkspaceIo && currentFingerprint
      ? await readGitHeadFallbackAsync(currentFingerprint.gitDir)
      : null;
  const inferred = inspection
    ? inspection.inferred
    : !skipWorkspaceIo
      ? await inferWorktreeAndRootAsync(gitLocation)
      : {};

  let effectiveLive = live;
  if (
    !skipWorkspaceIo &&
    requirements.remotes &&
    currentFingerprint &&
    !live?.parsedRemote &&
    !live?.parsedUpstream
  ) {
    const configRemotes = await readGitRemotesFromConfigAsync(
      currentFingerprint.gitDir,
      headFallback?.branch,
      inspection?.commonDir,
    );
    if (configRemotes.readable) {
      effectiveLive = {
        ...live,
        ...(configRemotes.parsedRemote ? { parsedRemote: configRemotes.parsedRemote } : {}),
        ...(configRemotes.parsedUpstream ? { parsedUpstream: configRemotes.parsedUpstream } : {}),
        ...(configRemotes.isFork !== undefined ? { isFork: configRemotes.isFork } : {}),
      };
    }
  }

  if (!bypassCache) {
    const staleData = readBestStalePositiveData(
      cacheKey,
      softKey,
      currentFingerprint,
      effectiveCacheDir,
      now,
    );
    if (staleData) {
      return mergeStaleGitData(staleData, headFallback, inferred, effectiveLive);
    }
  }

  if (
    !headFallback &&
    !effectiveLive?.diff &&
    !effectiveLive?.repoRoot &&
    !effectiveLive?.worktree
  ) {
    return null;
  }

  const finalWorktree = effectiveLive?.worktree ?? inferred.worktree;
  const finalRepoRoot = effectiveLive?.repoRoot ?? inferred.repoRoot;
  const insertions = effectiveLive?.diff?.insertions;
  const deletions = effectiveLive?.diff?.deletions;
  const hasLiveDiffEvidence = Boolean((insertions ?? 0) > 0 || (deletions ?? 0) > 0);

  const fallback: GitProbeResult = {
    branch: headFallback?.branch,
    ...(headFallback?.sha ? { sha: headFallback.sha } : {}),
    worktree: finalWorktree,
    ...(finalRepoRoot ? { repoRoot: finalRepoRoot } : {}),
    dirty: hasLiveDiffEvidence,
    staged: 0,
    unstaged: 0,
    untracked: 0,
    conflicts: 0,
    ...(insertions !== undefined ? { insertions } : {}),
    ...(deletions !== undefined ? { deletions } : {}),
    ...(!hasLiveDiffEvidence ? { statusUnavailable: true } : {}),
  };
  applyRemoteFields(
    fallback,
    effectiveLive?.parsedRemote,
    effectiveLive?.parsedUpstream,
    effectiveLive?.isFork,
  );
  return fallback;
}

function mergePartialCapabilitiesIntoWrite(
  result: GitProbeResult,
  probedCapabilities: ProbedGitCapabilities,
  prevCached: CachedGitProbe | null,
  isPrevFresh: boolean,
  currentFingerprint: GitMtimeFingerprint | null,
  usedDegradedStatus: boolean,
  usedDirectSlowUno: boolean,
): { data: GitProbeResult; capabilities: ProbedGitCapabilities } {
  if (
    !isPrevFresh ||
    !prevCached?.isRepo ||
    !prevCached.data ||
    !fingerprintsMatch(prevCached.fingerprint, currentFingerprint)
  ) {
    return { data: result, capabilities: probedCapabilities };
  }

  const prevData = prevCached.data;
  const prevCaps = getCachedCapabilities(prevCached);
  const mergedData: GitProbeResult = { ...result };
  const mergedCaps: ProbedGitCapabilities = { ...probedCapabilities };

  if (!mergedCaps.status && prevCaps.status && prevData.statusUnavailable !== true) {
    mergedData.dirty =
      prevData.dirty || (mergedData.insertions ?? 0) > 0 || (mergedData.deletions ?? 0) > 0;
    mergedData.staged = prevData.staged;
    mergedData.unstaged = prevData.unstaged;
    mergedData.untracked = prevData.untracked;
    mergedData.conflicts = prevData.conflicts;
    if (prevData.ahead !== undefined) mergedData.ahead = prevData.ahead;
    if (prevData.behind !== undefined) mergedData.behind = prevData.behind;
    delete mergedData.statusUnavailable;
    mergedCaps.status = true;
    if (prevCaps.untracked) {
      mergedCaps.untracked = true;
    }
  }

  if (!mergedCaps.diffStat && prevCaps.diffStat) {
    if (prevData.insertions !== undefined) mergedData.insertions = prevData.insertions;
    if (prevData.deletions !== undefined) mergedData.deletions = prevData.deletions;
    if ((prevData.insertions ?? 0) > 0 || (prevData.deletions ?? 0) > 0) {
      mergedData.dirty = true;
    }
    mergedCaps.diffStat = true;
  }

  if (!mergedCaps.remotes && prevCaps.remotes) {
    if (prevData.remoteHost !== undefined) mergedData.remoteHost = prevData.remoteHost;
    if (prevData.remoteOwner !== undefined) mergedData.remoteOwner = prevData.remoteOwner;
    if (prevData.remoteRepo !== undefined) mergedData.remoteRepo = prevData.remoteRepo;
    if (prevData.upstreamHost !== undefined) mergedData.upstreamHost = prevData.upstreamHost;
    if (prevData.upstreamOwner !== undefined) mergedData.upstreamOwner = prevData.upstreamOwner;
    if (prevData.upstreamRepo !== undefined) mergedData.upstreamRepo = prevData.upstreamRepo;
    if (prevData.isFork !== undefined) mergedData.isFork = prevData.isFork;
    mergedCaps.remotes = true;
  }

  if (
    !mergedCaps.untracked &&
    prevCaps.untracked &&
    !usedDegradedStatus &&
    !usedDirectSlowUno &&
    prevData.statusUnavailable !== true
  ) {
    mergedData.untracked = prevData.untracked;
    if (prevData.untracked > 0) {
      mergedData.dirty = true;
    }
    mergedCaps.untracked = true;
  }

  return { data: mergedData, capabilities: mergedCaps };
}

function computeEffectiveCooldownMs(
  backoffMs: number,
  effectiveTtlMs: number,
  options?: GitEnrichOptions,
): number {
  return options?.cacheTtlSeconds === 0 ? backoffMs : Math.max(effectiveTtlMs, backoffMs);
}

function resolveGitRefreshCliEntry(): string | null {
  try {
    const thisFile = fileURLToPath(import.meta.url);
    const dir = path.dirname(thisFile);
    const directCli = path.join(dir, 'cli.js');
    if (fs.existsSync(directCli)) {
      const resolved = fs.realpathSync(directCli);
      if (resolved.endsWith('.js') || resolved.endsWith('.mjs')) {
        return resolved;
      }
    }
    const parentCli = path.resolve(dir, '..', 'cli.js');
    if (fs.existsSync(parentCli)) {
      const resolved = fs.realpathSync(parentCli);
      if (resolved.endsWith('.js') || resolved.endsWith('.mjs')) {
        return resolved;
      }
    }
  } catch {
    // ignore resolution failures
  }
  return null;
}

function buildGitRefreshCliArgs(cliEntry: string, req: GitBackgroundRefreshRequest): string[] {
  const capParts: string[] = [];
  if (req.capabilities.head) capParts.push('head');
  if (req.capabilities.status) capParts.push('status');
  if (req.capabilities.diffStat) capParts.push('diffStat');
  if (req.capabilities.remotes) capParts.push('remotes');

  const args = [
    cliEntry,
    '__git-refresh',
    '--cwd',
    req.cwd,
    '--capabilities',
    capParts.join(',') || 'head',
    '--untracked',
    req.capabilities.untracked,
    '--timeout-ms',
    String(req.timeoutMs),
    '--lock-token',
    req.lockToken,
  ];
  if (req.cacheDir) {
    args.push('--cache-dir', req.cacheDir);
  }
  if (req.cacheTtlSeconds !== undefined) {
    args.push('--ttl-seconds', String(req.cacheTtlSeconds));
  }
  return args;
}

function defaultSpawnGitRefreshWorker(
  req: GitBackgroundRefreshRequest,
  lockHandle: ProcLockHandle,
): boolean {
  const cliEntry = resolveGitRefreshCliEntry();
  if (!cliEntry) {
    return false;
  }
  const args = buildGitRefreshCliArgs(cliEntry, req);
  try {
    const child = spawn(process.execPath, args, {
      detached: true,
      stdio: 'ignore',
      env: req.env,
      windowsHide: true,
    });
    child.on('error', () => {
      releaseProcLock(lockHandle);
    });
    const childPid =
      typeof child.pid === 'number' && Number.isInteger(child.pid) && child.pid > 0
        ? child.pid
        : undefined;
    if (childPid === undefined) {
      child.unref();
      return false;
    }
    updateProcLock(lockHandle, { workerPid: childPid });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

function acquireOrSupersedeLock(
  lockKey: string,
  cacheKey: string,
  currentFingerprint: GitMtimeFingerprint | null,
  options: {
    cacheDir?: string;
    env: NodeJS.ProcessEnv;
    now: number;
    leaseMs: number;
  },
): { status: 'acquired'; handle: ProcLockHandle } | { status: 'busy' } | { status: 'error' } {
  const first = acquireProcLock('git', cacheKey, {
    cacheDir: options.cacheDir,
    env: options.env,
    now: options.now,
    leaseMs: options.leaseMs,
    expectedChildCommands: GIT_EXPECTED_CHILD_COMMANDS,
  });
  if (first.status !== 'busy') {
    return first;
  }

  // If the lock is held by an obsolete in-process probe for an older fingerprint (e.g., branch
  // switched mid-probe in a daemon or concurrent test), supersede it cleanly unless a live
  // D-state child process is still running under that lock.
  const owned = inProcessGitLocks.get(lockKey);
  if (
    owned &&
    first.lock &&
    first.lock.token === owned.handle.token &&
    !fingerprintsMatch(owned.fingerprint, currentFingerprint)
  ) {
    owned.abortController.abort();
    const stillAlive = Array.from(owned.abandonedChildPids).some((pid) =>
      isExpectedChildAlive(pid, GIT_EXPECTED_CHILD_COMMANDS),
    );
    if (stillAlive) {
      return { status: 'busy' };
    }
    inProcessGitLocks.delete(lockKey);
    releaseProcLock(owned.handle, {
      expectedChildCommands: GIT_EXPECTED_CHILD_COMMANDS,
      now: options.now,
    });
    const retry = acquireProcLock('git', cacheKey, {
      cacheDir: options.cacheDir,
      env: options.env,
      now: options.now,
      leaseMs: options.leaseMs,
      expectedChildCommands: GIT_EXPECTED_CHILD_COMMANDS,
    });
    if (retry.status === 'acquired') {
      return retry;
    }
    return retry.status === 'error' ? { status: 'error' } : { status: 'busy' };
  }

  return { status: 'busy' };
}

/**
 * Execute an on-demand 3-tier git probe for `normalizedCwd` using bounded process-group spawning,
 * zero-subprocess `.git/config` + `inferWorktreeAndRoot` fast paths, adaptive `-uno` + self-heal
 * on known slow repos, and exponential disk backoff on timeouts.
 */
async function executeGitProbe(
  normalizedCwd: string,
  cacheKey: string,
  softKey: string | undefined,
  gitLocation: ResolvedGitLocation | null,
  currentFingerprint: GitMtimeFingerprint | null,
  requirements: GitProbeRequirements,
  prevCached: CachedGitProbe | null,
  isPrevFresh: boolean,
  timeoutMs: number,
  fallbackStatusTimeoutMs: number,
  effectiveTtlMs: number,
  bypassCache: boolean,
  effectiveCacheDir: string | undefined,
  env: NodeJS.ProcessEnv,
  runner: GitCommandRunner,
  options: GitEnrichOptions | undefined,
  lockHandle: ProcLockHandle | null,
  abandonedChildPids: Set<number>,
  signal?: AbortSignal,
  partialLive?: PartialLiveGitData,
  shouldPersistCache?: () => boolean,
  inspection?: GitDirInspection | null,
): Promise<InternalProbeOutcome> {
  const getNow = (): number => options?.now ?? Date.now();
  const hasCustomGitDirEnv = Boolean(env.GIT_DIR?.trim());
  const needRevParse = gitLocation === null || hasCustomGitDirEnv;
  const inferred = !needRevParse
    ? (inspection?.inferred ?? (await inferWorktreeAndRootAsync(gitLocation)))
    : {};
  const headFallback =
    !needRevParse && currentFingerprint
      ? inspection
        ? inspection.headFallback
        : await readGitHeadFallbackAsync(currentFingerprint.gitDir)
      : null;

  const configRemotes =
    requirements.remotes && !needRevParse && currentFingerprint
      ? await readGitRemotesFromConfigAsync(
          currentFingerprint.gitDir,
          headFallback?.branch,
          inspection?.commonDir,
        )
      : null;
  const needRemoteSubprocess =
    requirements.remotes && (configRemotes === null || configRemotes.needsFallback);

  const isSlowRepo = prevCached?.slowRepo === true;
  const prevUnoSuccesses = prevCached?.consecutiveFastUnoSuccesses ?? 0;
  const prevLastFullAttempt = prevCached?.lastFullUntrackedAttemptAt ?? 0;
  const selfHealEnabled = isSlowRepoSelfHealEnabled(env);

  type StatusMode =
    'none' | 'normal' | 'uno-direct-explicit' | 'uno-direct-slow' | 'normal-self-heal';
  let statusMode: StatusMode;
  if (!requirements.status) {
    statusMode = 'none';
  } else if (requirements.untracked === 'no') {
    statusMode = 'uno-direct-explicit';
  } else if (requirements.untracked === 'normal') {
    statusMode = 'normal';
  } else if (!isSlowRepo) {
    statusMode = 'normal';
  } else if (
    selfHealEnabled &&
    prevUnoSuccesses >= 2 &&
    getNow() - prevLastFullAttempt >= SELF_HEAL_UNTRACKED_INTERVAL_MS
  ) {
    statusMode = 'normal-self-heal';
  } else {
    statusMode = 'uno-direct-slow';
  }

  const needDiff = requirements.diffStat;

  const runTrackedGit = async (args: string[], cmdTimeoutMs: number): Promise<string> => {
    try {
      return await runGit(args, normalizedCwd, cmdTimeoutMs, runner, {
        signal,
        env,
        onSpawn: (pid) => {
          if (lockHandle) {
            registerProcLockChild(lockHandle, pid);
          }
        },
        onAbandon: (pid) => {
          abandonedChildPids.add(pid);
        },
      });
    } catch (err) {
      if (err instanceof BoundedSpawnError) {
        for (const pid of err.abandonedChildPids) {
          abandonedChildPids.add(pid);
        }
      }
      throw err;
    }
  };

  if (partialLive) {
    if (inferred.worktree) {
      partialLive.worktree = inferred.worktree;
    }
    if (inferred.repoRoot) {
      partialLive.repoRoot = inferred.repoRoot;
    }
    if (configRemotes && configRemotes.readable) {
      if (configRemotes.parsedRemote) {
        partialLive.parsedRemote = configRemotes.parsedRemote;
      }
      if (configRemotes.parsedUpstream) {
        partialLive.parsedUpstream = configRemotes.parsedUpstream;
      }
      if (configRemotes.isFork !== undefined) {
        partialLive.isFork = configRemotes.isFork;
      }
    }
  }

  const statusPromise =
    statusMode === 'none'
      ? undefined
      : runTrackedGit(
          statusMode === 'uno-direct-explicit' || statusMode === 'uno-direct-slow'
            ? [
                'status',
                '--porcelain=v2',
                '--branch',
                '--untracked-files=no',
                '--ignore-submodules=dirty',
              ]
            : ['status', '--porcelain=v2', '--branch', '--untracked-files=normal'],
          timeoutMs,
        );

  const diffPromise = needDiff
    ? runTrackedGit(['diff', '--no-ext-diff', '--no-textconv', '--numstat', 'HEAD'], timeoutMs)
    : undefined;

  const worktreePromise = needRevParse
    ? runTrackedGit(['rev-parse', '--git-dir', '--git-common-dir', '--show-toplevel'], timeoutMs)
    : undefined;

  const remotePromise = needRemoteSubprocess
    ? runTrackedGit(['remote', 'get-url', 'origin'], timeoutMs)
    : undefined;
  const upstreamRemotePromise = needRemoteSubprocess
    ? runTrackedGit(['remote', 'get-url', 'upstream'], timeoutMs)
    : undefined;

  if (partialLive) {
    if (diffPromise) {
      void diffPromise.then(
        (out) => {
          partialLive.diff = parseNumstat(out);
        },
        () => {},
      );
    }
    if (worktreePromise) {
      void worktreePromise.then(
        (out) => {
          const parsed = parseRevParseOutput(out, normalizedCwd);
          if (parsed.worktree) {
            partialLive.worktree = parsed.worktree;
          }
          if (parsed.repoRoot) {
            partialLive.repoRoot = parsed.repoRoot;
          }
        },
        () => {},
      );
    }
    if (remotePromise && upstreamRemotePromise) {
      let originSettled = false;
      let parsedOrigin: ParsedGitRemote | null = null;
      let parsedUpstream: ParsedGitRemote | null = null;
      const syncRemotes = (): void => {
        if (parsedOrigin) {
          partialLive.parsedRemote = parsedOrigin;
        }
        if (parsedUpstream) {
          partialLive.parsedUpstream = parsedUpstream;
        }
        if (parsedUpstream && originSettled) {
          partialLive.isFork = parsedOrigin ? remotesDiffer(parsedOrigin, parsedUpstream) : false;
        }
      };

      void remotePromise.then(
        (out) => {
          parsedOrigin = parseGitRemoteUrl(out);
          originSettled = true;
          syncRemotes();
        },
        () => {
          originSettled = true;
          syncRemotes();
        },
      );
      void upstreamRemotePromise.then(
        (out) => {
          parsedUpstream = parseGitRemoteUrl(out);
          syncRemotes();
        },
        () => {},
      );
    }
  }

  const settleOptional = async (
    p: Promise<string> | undefined,
  ): Promise<PromiseSettledResult<string> | undefined> => {
    if (!p) return undefined;
    const [settled] = await Promise.allSettled([p]);
    return settled;
  };

  const [statusRes, diffRes, worktreeRes, remoteRes, upstreamRemoteRes] = await Promise.all([
    settleOptional(statusPromise),
    settleOptional(diffPromise),
    settleOptional(worktreePromise),
    settleOptional(remotePromise),
    settleOptional(upstreamRemotePromise),
  ]);

  if (signal?.aborted) {
    return { result: null, wroteDiskCache: false, degraded: true, aborted: true };
  }

  const resolveWorktreeAndRemotesUnified = async (
    upstreamRemoteName?: string,
  ): Promise<{
    worktree?: string;
    repoRoot?: string;
    parsedRemote: ParsedGitRemote | null;
    parsedUpstream: ParsedGitRemote | null;
    isFork?: boolean;
  }> => {
    const revParsed =
      worktreeRes?.status === 'fulfilled'
        ? parseRevParseOutput(worktreeRes.value, normalizedCwd)
        : {};
    const worktree = revParsed.worktree ?? inferred.worktree;
    const repoRoot = revParsed.repoRoot ?? inferred.repoRoot;

    if (!requirements.remotes) {
      return { worktree, repoRoot, parsedRemote: null, parsedUpstream: null };
    }

    if (configRemotes && !configRemotes.needsFallback) {
      let parsedRemote = configRemotes.parsedRemote;
      const parsedUpstream = configRemotes.parsedUpstream;
      let isFork = configRemotes.isFork;

      if (!parsedRemote && upstreamRemoteName && upstreamRemoteName !== 'origin') {
        if (upstreamRemoteName === 'upstream') {
          parsedRemote = parsedUpstream;
        } else if (!signal?.aborted) {
          try {
            const trackedUrl = await runTrackedGit(
              ['remote', 'get-url', '--', upstreamRemoteName],
              timeoutMs,
            );
            parsedRemote = parseGitRemoteUrl(trackedUrl);
          } catch {
            // ignore missing tracked remote
          }
        }
        if (parsedUpstream) {
          isFork = parsedRemote ? remotesDiffer(parsedRemote, parsedUpstream) : false;
        }
      }

      return { worktree, repoRoot, parsedRemote, parsedUpstream, isFork };
    }

    const remotes = await resolveRemotesFromSubprocess(
      timeoutMs,
      runTrackedGit,
      remoteRes,
      upstreamRemoteRes,
      upstreamRemoteName,
      signal,
    );
    return { worktree, repoRoot, ...remotes };
  };

  // Non-status probe (e.g. `remotes: true` with `.git/config` include fallback, or `diffStat` only)
  if (statusMode === 'none') {
    const liveDiff = diffRes?.status === 'fulfilled' ? parseNumstat(diffRes.value) : undefined;
    const { worktree, repoRoot, parsedRemote, parsedUpstream, isFork } =
      await resolveWorktreeAndRemotesUnified();
    if (signal?.aborted) {
      return { result: null, wroteDiskCache: false, degraded: true, aborted: true };
    }

    const revParseConfirmed = worktreeRes?.status === 'fulfilled';
    if (!headFallback && !revParseConfirmed && !liveDiff) {
      return { result: null, wroteDiskCache: false, degraded: false };
    }

    const hasLiveDiffEvidence = Boolean(
      liveDiff && (liveDiff.insertions > 0 || liveDiff.deletions > 0),
    );
    const partialResult: GitProbeResult = {
      branch: headFallback?.branch,
      ...(headFallback?.sha ? { sha: headFallback.sha } : {}),
      worktree,
      ...(repoRoot ? { repoRoot } : {}),
      dirty: hasLiveDiffEvidence,
      staged: 0,
      unstaged: 0,
      untracked: 0,
      conflicts: 0,
      ...(liveDiff ? { insertions: liveDiff.insertions, deletions: liveDiff.deletions } : {}),
      ...(!hasLiveDiffEvidence ? { statusUnavailable: true } : {}),
    };
    applyRemoteFields(partialResult, parsedRemote, parsedUpstream, isFork);

    const probedCaps: ProbedGitCapabilities = {
      head: true,
      status: false,
      diffStat: needDiff && diffRes?.status === 'fulfilled',
      remotes: requirements.remotes,
      untracked: false,
    };

    const merged = mergePartialCapabilitiesIntoWrite(
      partialResult,
      probedCaps,
      prevCached,
      isPrevFresh,
      currentFingerprint,
      false,
      false,
    );

    let wroteDiskCache = false;
    const prevIsRicherFresh =
      isPrevFresh &&
      prevCached?.isRepo === true &&
      prevCached.data !== undefined &&
      (getCachedCapabilities(prevCached).status || getCachedCapabilities(prevCached).diffStat);
    // Only write to disk when we actually ran a subprocess AND never downgrade a richer entry.
    if (
      !bypassCache &&
      (!shouldPersistCache || shouldPersistCache()) &&
      (await isFingerprintStillCurrentAsync(normalizedCwd, currentFingerprint)) &&
      (needRemoteSubprocess || needRevParse || needDiff) &&
      (!prevIsRicherFresh || merged.capabilities.status || merged.capabilities.diffStat)
    ) {
      const nowAtWrite = getNow();
      const hasSameGitDirPrev =
        prevCached !== null && prevCached.fingerprint?.gitDir === currentFingerprint?.gitDir;
      const preserveActiveBackoff =
        hasSameGitDirPrev &&
        typeof prevCached.backoffUntil === 'number' &&
        prevCached.backoffUntil > nowAtWrite;
      wroteDiskCache = writeCache<CachedGitProbe>(
        'git',
        cacheKey,
        {
          ...(hasSameGitDirPrev
            ? {
                consecutiveTimeouts: prevCached.consecutiveTimeouts,
                slowRepo: prevCached.slowRepo,
                ...(preserveActiveBackoff ? { backoffUntil: prevCached.backoffUntil } : {}),
                lastFullUntrackedAttemptAt: prevCached.lastFullUntrackedAttemptAt,
                consecutiveFastUnoSuccesses: prevCached.consecutiveFastUnoSuccesses,
              }
            : {}),
          isRepo: true,
          fingerprint: currentFingerprint,
          data: merged.data,
          ...(preserveActiveBackoff ? { degraded: prevCached.degraded ?? true } : {}),
          probedCapabilities: merged.capabilities,
        },
        effectiveTtlMs,
        {
          cacheDir: effectiveCacheDir,
          now: nowAtWrite,
        },
      );
    }

    return {
      result: merged.data,
      wroteDiskCache,
      degraded: false,
      probedCapabilities: merged.capabilities,
    };
  }

  let statusStdout: string | undefined;
  let usedDegradedStatus = false;
  const usedDirectSlowUno = statusMode === 'uno-direct-slow';

  if (statusRes?.status === 'fulfilled') {
    statusStdout = statusRes.value;
  } else {
    const statusErr = statusRes?.reason;
    if (signal?.aborted || isAbortError(statusErr)) {
      return { result: null, wroteDiskCache: false, degraded: true, aborted: true };
    }
    const isTransient = isTimeoutOrBufferError(statusErr);
    const hasRepoEvidence =
      currentFingerprint !== null ||
      worktreeRes?.status === 'fulfilled' ||
      diffRes?.status === 'fulfilled';

    if (!hasRepoEvidence) {
      if (
        !bypassCache &&
        !isTransient &&
        !isTransientSpawnError(statusErr) &&
        (!shouldPersistCache || shouldPersistCache()) &&
        (await isFingerprintStillCurrentAsync(normalizedCwd, currentFingerprint))
      ) {
        const wroteDiskCache = writeCache<CachedGitProbe>(
          'git',
          cacheKey,
          { isRepo: false, fingerprint: null },
          effectiveTtlMs,
          {
            cacheDir: effectiveCacheDir,
            now: getNow(),
          },
        );
        return { result: null, wroteDiskCache, degraded: false };
      }
      return { result: null, wroteDiskCache: false, degraded: true };
    }

    // Tier-2 fallback: when full `git status` times out or hits buffer limits on a large/dirty
    // working tree (often due to untracked dirs or submodules), retry tracked-only status so
    // branch, ahead/behind, staged/unstaged, and diff stats still render reliably.
    if (
      isTransient &&
      (statusMode === 'normal' || statusMode === 'normal-self-heal') &&
      !signal?.aborted
    ) {
      try {
        statusStdout = await runTrackedGit(
          [
            'status',
            '--porcelain=v2',
            '--branch',
            '--untracked-files=no',
            '--ignore-submodules=dirty',
          ],
          Math.min(timeoutMs, fallbackStatusTimeoutMs),
        );
        usedDegradedStatus = true;
      } catch (tier2Err) {
        if (signal?.aborted || isAbortError(tier2Err)) {
          return { result: null, wroteDiskCache: false, degraded: true, aborted: true };
        }
        statusStdout = undefined;
      }
    }

    // Tier-3 fallback: combine stale positive cache (if same gitDir) and/or zero-subprocess
    // `.git/HEAD` + live `diff`/`rev-parse`/`remote` results, persisting exponential backoff
    // on transient timeouts so subsequent frames do not keep spawning doomed git processes.
    if (statusStdout === undefined) {
      if (signal?.aborted) {
        return { result: null, wroteDiskCache: false, degraded: true, aborted: true };
      }

      if (
        isNotAGitRepoError(statusErr) &&
        !headFallback &&
        worktreeRes?.status !== 'fulfilled' &&
        diffRes?.status !== 'fulfilled'
      ) {
        return { result: null, wroteDiskCache: false, degraded: true };
      }

      const liveDiff = diffRes?.status === 'fulfilled' ? parseNumstat(diffRes.value) : undefined;
      const { worktree, repoRoot, parsedRemote, parsedUpstream, isFork } =
        await resolveWorktreeAndRemotesUnified();
      if (signal?.aborted) {
        return { result: null, wroteDiskCache: false, degraded: true, aborted: true };
      }

      const nowAtWrite = getNow();
      let tier3Result: GitProbeResult | null = null;
      let mergedStalePositive = false;

      if (!bypassCache) {
        const staleData = readBestStalePositiveData(
          cacheKey,
          softKey,
          currentFingerprint,
          effectiveCacheDir,
          nowAtWrite,
        );
        if (staleData) {
          tier3Result = mergeStaleGitData(staleData, headFallback, inferred, {
            diff: liveDiff,
            worktree,
            repoRoot,
            parsedRemote,
            parsedUpstream,
            isFork,
          });
          mergedStalePositive = true;
        }
      }

      if (!tier3Result) {
        const revParseConfirmed = worktreeRes?.status === 'fulfilled';
        const finalBranch = headFallback?.branch;
        const finalSha = headFallback?.sha;
        const insertions = liveDiff?.insertions;
        const deletions = liveDiff?.deletions;

        if (!finalBranch && !finalSha && !revParseConfirmed && !liveDiff) {
          return { result: null, wroteDiskCache: false, degraded: true };
        }

        const hasLiveDiffEvidence = Boolean((insertions ?? 0) > 0 || (deletions ?? 0) > 0);
        tier3Result = {
          branch: finalBranch,
          ...(finalSha ? { sha: finalSha } : {}),
          worktree,
          ...(repoRoot ? { repoRoot } : {}),
          dirty: hasLiveDiffEvidence,
          staged: 0,
          unstaged: 0,
          untracked: 0,
          conflicts: 0,
          ...(insertions !== undefined ? { insertions } : {}),
          ...(deletions !== undefined ? { deletions } : {}),
          ...(!hasLiveDiffEvidence ? { statusUnavailable: true } : {}),
        };
        applyRemoteFields(tier3Result, parsedRemote, parsedUpstream, isFork);
      }

      const hasMergedStaleStatus = mergedStalePositive && tier3Result.statusUnavailable !== true;
      const tier3Caps: ProbedGitCapabilities = {
        head: true,
        status: hasMergedStaleStatus,
        diffStat: Boolean(liveDiff) || hasMergedStaleStatus,
        remotes: Boolean(
          requirements.remotes &&
          ((configRemotes && !configRemotes.needsFallback) ||
            remoteRes?.status === 'fulfilled' ||
            mergedStalePositive),
        ),
        untracked: false,
      };

      let wroteDiskCache = false;
      if (
        isTransient &&
        currentFingerprint !== null &&
        !bypassCache &&
        (!shouldPersistCache || shouldPersistCache()) &&
        (await isFingerprintStillCurrentAsync(normalizedCwd, currentFingerprint))
      ) {
        const consecutiveTimeouts = (prevCached?.consecutiveTimeouts ?? 0) + 1;
        const backoffMs = computeGitBackoffMs(consecutiveTimeouts);
        const cooldownMs = computeEffectiveCooldownMs(backoffMs, effectiveTtlMs, options);
        const lastFullUntrackedAttemptAt =
          statusMode === 'normal' || statusMode === 'normal-self-heal'
            ? nowAtWrite
            : prevCached?.lastFullUntrackedAttemptAt;
        wroteDiskCache = writeCache<CachedGitProbe>(
          'git',
          cacheKey,
          {
            isRepo: true,
            fingerprint: currentFingerprint,
            data: tier3Result,
            degraded: true,
            probedCapabilities: tier3Caps,
            consecutiveTimeouts,
            slowRepo: true,
            backoffUntil: nowAtWrite + cooldownMs,
            ...(lastFullUntrackedAttemptAt !== undefined ? { lastFullUntrackedAttemptAt } : {}),
            consecutiveFastUnoSuccesses: 0,
          },
          cooldownMs,
          {
            cacheDir: effectiveCacheDir,
            now: nowAtWrite,
          },
        );
      }

      return {
        result: tier3Result,
        wroteDiskCache,
        degraded: true,
        probedCapabilities: tier3Caps,
      };
    }
  }

  const parsedStatus = parsePorcelainV2Status(statusStdout);
  let insertions: number | undefined;
  let deletions: number | undefined;
  let diffTimedOut = false;

  if (needDiff && diffRes) {
    if (diffRes.status === 'fulfilled') {
      const diffStat = parseNumstat(diffRes.value);
      insertions = diffStat.insertions;
      deletions = diffStat.deletions;
    } else if (isTimeoutOrBufferError(diffRes.reason)) {
      if (signal?.aborted || isAbortError(diffRes.reason)) {
        return { result: null, wroteDiskCache: false, degraded: true, aborted: true };
      }
      diffTimedOut = true;
    } else if (
      !parsedStatus.sha &&
      (parsedStatus.staged > 0 || parsedStatus.unstaged > 0) &&
      !signal?.aborted
    ) {
      // Fallback for repositories with unborn HEAD (no commits yet)
      const [cachedDiff, workingDiff] = await Promise.allSettled([
        runTrackedGit(
          ['diff', '--cached', '--no-ext-diff', '--no-textconv', '--numstat'],
          timeoutMs,
        ),
        runTrackedGit(['diff', '--no-ext-diff', '--no-textconv', '--numstat'], timeoutMs),
      ]);
      if (signal?.aborted) {
        return { result: null, wroteDiskCache: false, degraded: true, aborted: true };
      }
      let add = 0;
      let del = 0;
      let gotAny = false;
      if (cachedDiff.status === 'fulfilled') {
        const s = parseNumstat(cachedDiff.value);
        add += s.insertions;
        del += s.deletions;
        gotAny = true;
      }
      if (workingDiff.status === 'fulfilled') {
        const s = parseNumstat(workingDiff.value);
        add += s.insertions;
        del += s.deletions;
        gotAny = true;
      }
      if (gotAny) {
        insertions = add;
        deletions = del;
      }
    }
  }

  const { worktree, repoRoot, parsedRemote, parsedUpstream, isFork } =
    await resolveWorktreeAndRemotesUnified(parsedStatus.upstreamRemote);
  if (signal?.aborted) {
    return { result: null, wroteDiskCache: false, degraded: true, aborted: true };
  }

  const dirty = parsedStatus.dirty || (insertions ?? 0) > 0 || (deletions ?? 0) > 0;

  const rawResult: GitProbeResult = {
    branch: parsedStatus.branch,
    ...(parsedStatus.sha ? { sha: parsedStatus.sha } : {}),
    worktree,
    ...(repoRoot ? { repoRoot } : {}),
    dirty,
    staged: parsedStatus.staged,
    unstaged: parsedStatus.unstaged,
    untracked: parsedStatus.untracked,
    conflicts: parsedStatus.conflicts,
    ahead: parsedStatus.ahead,
    behind: parsedStatus.behind,
    ...(insertions !== undefined ? { insertions } : {}),
    ...(deletions !== undefined ? { deletions } : {}),
  };
  applyRemoteFields(rawResult, parsedRemote, parsedUpstream, isFork);

  const rawCaps: ProbedGitCapabilities = {
    head: true,
    status: true,
    diffStat: needDiff && !diffTimedOut,
    remotes: requirements.remotes,
    untracked:
      !usedDegradedStatus && (statusMode === 'normal' || statusMode === 'normal-self-heal'),
  };

  const { data: result, capabilities: probedCapabilities } = mergePartialCapabilitiesIntoWrite(
    rawResult,
    rawCaps,
    prevCached,
    isPrevFresh,
    currentFingerprint,
    usedDegradedStatus,
    usedDirectSlowUno,
  );

  const isTimedOutDegraded = usedDegradedStatus || diffTimedOut;
  const isEffectiveDegraded = isTimedOutDegraded || usedDirectSlowUno;

  let wroteDiskCache = false;
  if (
    !bypassCache &&
    (!shouldPersistCache || shouldPersistCache()) &&
    (await isFingerprintStillCurrentAsync(normalizedCwd, currentFingerprint))
  ) {
    const nowAtWrite = getNow();
    if (isTimedOutDegraded && currentFingerprint !== null) {
      const consecutiveTimeouts = (prevCached?.consecutiveTimeouts ?? 0) + 1;
      const backoffMs = computeGitBackoffMs(consecutiveTimeouts);
      const cooldownMs = computeEffectiveCooldownMs(backoffMs, effectiveTtlMs, options);
      const lastFullUntrackedAttemptAt =
        statusMode === 'normal' || statusMode === 'normal-self-heal'
          ? nowAtWrite
          : prevCached?.lastFullUntrackedAttemptAt;
      wroteDiskCache = writeCache<CachedGitProbe>(
        'git',
        cacheKey,
        {
          isRepo: true,
          fingerprint: currentFingerprint,
          data: result,
          degraded: true,
          probedCapabilities,
          consecutiveTimeouts,
          slowRepo: true,
          backoffUntil: nowAtWrite + cooldownMs,
          ...(lastFullUntrackedAttemptAt !== undefined ? { lastFullUntrackedAttemptAt } : {}),
          consecutiveFastUnoSuccesses: 0,
        },
        cooldownMs,
        {
          cacheDir: effectiveCacheDir,
          now: nowAtWrite,
        },
      );
    } else if (usedDirectSlowUno) {
      const nextFastUnoSuccesses = (prevCached?.consecutiveFastUnoSuccesses ?? 0) + 1;
      const lastFullUntrackedAttemptAt = prevCached?.lastFullUntrackedAttemptAt ?? nowAtWrite;
      const writeTtlMs = selfHealEnabled
        ? Math.min(effectiveTtlMs, SELF_HEAL_UNTRACKED_INTERVAL_MS)
        : effectiveTtlMs;
      wroteDiskCache = writeCache<CachedGitProbe>(
        'git',
        cacheKey,
        {
          isRepo: true,
          fingerprint: currentFingerprint,
          data: result,
          degraded: true,
          probedCapabilities,
          consecutiveTimeouts: prevCached?.consecutiveTimeouts ?? 1,
          slowRepo: true,
          lastFullUntrackedAttemptAt,
          consecutiveFastUnoSuccesses: nextFastUnoSuccesses,
        },
        writeTtlMs,
        {
          cacheDir: effectiveCacheDir,
          now: nowAtWrite,
        },
      );
    } else {
      // Full non-degraded success (normal, self-heal, or explicit `untracked: 'no'`):
      // reset timeout/slowRepo counters and restore full `effectiveTtlMs` (including mtime-only).
      wroteDiskCache = writeCache<CachedGitProbe>(
        'git',
        cacheKey,
        {
          isRepo: true,
          fingerprint: currentFingerprint,
          data: result,
          degraded: false,
          probedCapabilities,
          consecutiveTimeouts: 0,
          slowRepo: false,
          consecutiveFastUnoSuccesses: 0,
        },
        effectiveTtlMs,
        {
          cacheDir: effectiveCacheDir,
          now: nowAtWrite,
        },
      );
    }
  }

  return {
    result,
    wroteDiskCache,
    degraded: isEffectiveDegraded,
    probedCapabilities,
  };
}

async function racePromiseWithDeadline<T>(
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

function readLocalStaleGitData(
  cacheKey: string,
  softKey: string | undefined,
  effectiveCacheDir: string | undefined,
  now: number,
): GitProbeResult | null {
  let bestData: GitProbeResult | null = null;
  let bestCreatedAt = -Infinity;

  const staleEntry = readCacheEntry<CachedGitProbe>('git', cacheKey, STALE_FALLBACK_TTL_MS, {
    cacheDir: effectiveCacheDir,
    now,
    allowExpired: true,
  });
  const staleVal = staleEntry?.value;
  if (
    staleEntry &&
    staleVal?.isRepo === true &&
    staleVal.data !== undefined &&
    staleVal.data.statusUnavailable !== true
  ) {
    bestData = staleVal.data;
    bestCreatedAt = staleEntry.createdAt;
  }

  if (softKey) {
    const memEntry = daemonFallbackCache.get(softKey);
    if (
      memEntry &&
      memEntry.data.statusUnavailable !== true &&
      now - memEntry.createdAt <= STALE_FALLBACK_TTL_MS &&
      memEntry.createdAt > bestCreatedAt
    ) {
      bestData = memEntry.data;
    }
  }

  return bestData;
}

function mergeGitProbeIntoStatus(
  status: NormalizedStatusContext,
  probed: GitProbeResult,
  degraded: boolean,
): NormalizedStatusContext {
  const existing = status.vcs;
  const existingBranch = existing?.branch?.trim() ? existing.branch : undefined;
  const preferProbed = shouldPreferProbedVcs(status, degraded);
  const nextVcs: NonNullable<NormalizedStatusContext['vcs']> = {
    ...existing,
    type: existing?.type ?? 'git',
    branch: preferProbed ? (probed.branch ?? existingBranch) : (existingBranch ?? probed.branch),
    sha: existing?.sha ?? probed.sha,
    worktree: existing?.worktree ?? probed.worktree,
    dirty: preferProbed ? probed.dirty : (existing?.dirty ?? probed.dirty),
    staged: existing?.staged ?? probed.staged,
    unstaged: existing?.unstaged ?? probed.unstaged,
    untracked: existing?.untracked ?? probed.untracked,
    conflicts: existing?.conflicts ?? probed.conflicts,
    ahead: existing?.ahead ?? probed.ahead,
    behind: existing?.behind ?? probed.behind,
    insertions: existing?.insertions ?? probed.insertions,
    deletions: existing?.deletions ?? probed.deletions,
    remoteHost: existing?.remoteHost ?? probed.remoteHost,
    remoteOwner: existing?.remoteOwner ?? probed.remoteOwner,
    remoteRepo: existing?.remoteRepo ?? probed.remoteRepo,
    upstreamHost: existing?.upstreamHost ?? probed.upstreamHost,
    upstreamOwner: existing?.upstreamOwner ?? probed.upstreamOwner,
    upstreamRepo: existing?.upstreamRepo ?? probed.upstreamRepo,
    isFork: existing?.isFork ?? probed.isFork,
  };

  if (probed.statusUnavailable === true) {
    nextVcs.statusUnavailable = true;
  } else {
    delete nextVcs.statusUnavailable;
  }

  return {
    ...status,
    workspace:
      !status.workspace.repoRoot && probed.repoRoot
        ? { ...status.workspace, repoRoot: probed.repoRoot }
        : status.workspace,
    vcs: nextVcs,
  };
}

/**
 * Local-cache-only git fallback with zero workspace filesystem I/O.
 * Used when async workspace discovery times out under a slow/stalled FUSE/NFS mount.
 */
export function readLocalCachedGitStatus(
  status: NormalizedStatusContext,
  options?: { cacheDir?: string; env?: NodeJS.ProcessEnv; now?: number },
): NormalizedStatusContext {
  try {
    const rawCwd = [status.workspace.cwd, status.workspace.projectDir, status.workspace.repoRoot]
      .map((value) => (typeof value === 'string' ? value.trim() : ''))
      .find((value) => value.length > 0);
    if (!rawCwd || status.vcs?.type === 'jj') {
      return status;
    }
    const env = options?.env ?? process.env;
    if (resolveGitMode(env) === 'off') {
      return status;
    }
    const cacheKey = path.resolve(rawCwd);
    const effectiveCacheDir = resolveEffectiveCacheDir(options);
    const now = options?.now ?? Date.now();
    const resolvedCacheDirForKey = effectiveCacheDir
      ? path.resolve(effectiveCacheDir)
      : getDefaultCacheDir(env);
    const softKey = `${resolvedCacheDirForKey}::${cacheKey}`;
    const cachedData = readLocalStaleGitData(cacheKey, softKey, effectiveCacheDir, now);
    if (!cachedData) {
      return status;
    }
    return mergeGitProbeIntoStatus(status, cachedData, true);
  } catch {
    return status;
  }
}

async function probeGitStatusInternal(
  cwd: string,
  options?: GitEnrichOptions,
): Promise<{ result: GitProbeResult | null; degraded: boolean }> {
  const probeStartMs = performance.now();
  const normalizedCwd = typeof cwd === 'string' ? cwd.trim() : '';
  if (!normalizedCwd) {
    return { result: null, degraded: false };
  }

  const env = options?.env ?? process.env;
  const gitMode = resolveGitMode(env);
  const requirements = normalizeRequirements(options?.requirements);
  const cacheKey = path.resolve(normalizedCwd);
  const effectiveCacheDir = resolveEffectiveCacheDir(options);
  const getNow = (): number => options?.now ?? Date.now();
  const abandonedByAdoptedWorker = new Set<number>();

  let adoptedLockHandle: ProcLockHandle | null = null;
  if (options?.lockToken) {
    const workerLeaseMs = Math.max(
      DEFAULT_PROC_LOCK_LEASE_MS,
      resolvePositiveTimeoutMs(options?.timeoutMs, BACKGROUND_GIT_TIMEOUT_MS) + 5_000,
    );
    adoptedLockHandle = adoptProcLock('git', cacheKey, options.lockToken, {
      cacheDir: effectiveCacheDir,
      env,
      now: getNow(),
      leaseMs: workerLeaseMs,
      expectedChildCommands: GIT_EXPECTED_CHILD_COMMANDS,
    });
  }

  try {
    if (gitMode === 'off') {
      return { result: null, degraded: false };
    }

    const softTimeoutMs =
      typeof options?.softTimeoutMs === 'number' &&
      Number.isFinite(options.softTimeoutMs) &&
      options.softTimeoutMs > 0
        ? Math.max(1, Math.floor(options.softTimeoutMs))
        : undefined;
    const probeDeadlineMs = softTimeoutMs !== undefined ? probeStartMs + softTimeoutMs : undefined;
    const resolvedCacheDirForKey = effectiveCacheDir
      ? path.resolve(effectiveCacheDir)
      : getDefaultCacheDir(env);
    const softKey = `${resolvedCacheDirForKey}::${cacheKey}`;

    const discoveryPromise = (async (): Promise<{
      gitLocation: ResolvedGitLocation | null;
      inspection: GitDirInspection | null;
    }> => {
      const loc =
        options?.preResolvedLocation !== undefined
          ? options.preResolvedLocation
          : await resolveGitLocationAsync(normalizedCwd);
      if (!loc) {
        return { gitLocation: null, inspection: null };
      }
      const insp = await inspectGitDirAsync(loc);
      return { gitLocation: loc, inspection: insp };
    })();

    const discoveryOutcome = await racePromiseWithDeadline(discoveryPromise, probeDeadlineMs);
    if (discoveryOutcome.timedOut) {
      options?.onOneshotTimeout?.();
      const staleLocal = readLocalStaleGitData(cacheKey, softKey, effectiveCacheDir, getNow());
      return { result: staleLocal, degraded: true };
    }

    const { gitLocation, inspection } = discoveryOutcome.value;
    const currentFingerprint = inspection?.fingerprint ?? null;
    const hasCustomGitDirEnv = Boolean(env.GIT_DIR?.trim());

    if (gitMode === 'head-only') {
      if (!gitLocation || !currentFingerprint || !inspection) {
        return { result: null, degraded: false };
      }
      const headFallback = inspection.headFallback;
      if (!headFallback) {
        return { result: null, degraded: false };
      }
      const inferred = inspection.inferred;
      const headOnlyResult: GitProbeResult = {
        branch: headFallback.branch,
        ...(headFallback.sha ? { sha: headFallback.sha } : {}),
        worktree: inferred.worktree,
        ...(inferred.repoRoot ? { repoRoot: inferred.repoRoot } : {}),
        dirty: false,
        staged: 0,
        unstaged: 0,
        untracked: 0,
        conflicts: 0,
        statusUnavailable: true,
      };
      if (requirements.remotes) {
        const remotesOutcome = await racePromiseWithDeadline(
          readGitRemotesFromConfigAsync(
            currentFingerprint.gitDir,
            headFallback.branch,
            inspection.commonDir,
          ),
          probeDeadlineMs,
        );
        if (remotesOutcome.timedOut) {
          options?.onOneshotTimeout?.();
        } else if (remotesOutcome.value.readable) {
          applyRemoteFields(
            headOnlyResult,
            remotesOutcome.value.parsedRemote,
            remotesOutcome.value.parsedUpstream,
            remotesOutcome.value.isFork,
          );
        }
      }
      return { result: headOnlyResult, degraded: true };
    }

    const { effectiveTtlMs, bypassCache } = resolveGitCacheStrategy(options);
    const runner = options?.execGit ?? defaultRunGit;
    const now = getNow();

    const cacheReadTtlMs = Math.max(
      effectiveTtlMs,
      STALE_FALLBACK_TTL_MS,
      SELF_HEAL_UNTRACKED_INTERVAL_MS,
    );
    const evaluateDiskCache = async (
      checkNow: number,
    ): Promise<{
      hit: { result: GitProbeResult | null; degraded: boolean } | null;
      cachedVal: CachedGitProbe | null;
      isEntryFresh: boolean;
      prevForSameGitDir: CachedGitProbe | null;
    }> => {
      if (bypassCache) {
        return { hit: null, cachedVal: null, isEntryFresh: false, prevForSameGitDir: null };
      }

      const diskEntry = readCacheEntry<CachedGitProbe>('git', cacheKey, cacheReadTtlMs, {
        cacheDir: effectiveCacheDir,
        now: checkNow,
        allowExpired: true,
      });
      const cachedVal = diskEntry?.value ?? null;
      const notBackwardSkewed =
        diskEntry !== null && checkNow >= diskEntry.createdAt - MAX_BACKWARD_CLOCK_SKEW_MS;
      const isEntryFresh =
        diskEntry !== null &&
        notBackwardSkewed &&
        checkNow <= diskEntry.expiresAt &&
        checkNow - diskEntry.createdAt <= effectiveTtlMs;
      const prevForSameGitDir =
        cachedVal &&
        cachedVal.isRepo === true &&
        currentFingerprint !== null &&
        cachedVal.fingerprint?.gitDir === currentFingerprint.gitDir
          ? cachedVal
          : null;

      if (cachedVal) {
        if (!cachedVal.isRepo) {
          // Self-heal poisoned negative cache entries whenever `.git` actually exists on disk.
          if (
            isEntryFresh &&
            fingerprintsMatch(cachedVal.fingerprint, currentFingerprint) &&
            currentFingerprint === null
          ) {
            return {
              hit: { result: null, degraded: false },
              cachedVal,
              isEntryFresh,
              prevForSameGitDir,
            };
          }
        } else {
          // 1. Fresh cache hit covering all requested capabilities
          if (
            cachedVal.backoffUntil === undefined &&
            isEntryFresh &&
            fingerprintsMatch(cachedVal.fingerprint, currentFingerprint) &&
            cachedVal.data !== undefined &&
            cacheCoversRequirements(cachedVal, requirements)
          ) {
            return {
              hit: { result: cachedVal.data, degraded: cachedVal.degraded === true },
              cachedVal,
              isEntryFresh,
              prevForSameGitDir,
            };
          }

          // 2. Active exponential backoff window with unchanged core `.git` mtimes:
          // return cached/fallback data immediately without spawning git or background workers.
          const inActiveBackoff =
            typeof cachedVal.backoffUntil === 'number' &&
            notBackwardSkewed &&
            checkNow < cachedVal.backoffUntil;
          if (inActiveBackoff && coreFingerprintsMatch(cachedVal.fingerprint, currentFingerprint)) {
            const backoffData =
              cachedVal.data ??
              (await buildZeroSubprocessFallbackAsync(
                cacheKey,
                softKey,
                gitLocation,
                currentFingerprint,
                bypassCache,
                effectiveCacheDir,
                checkNow,
                requirements,
                undefined,
                { inspection },
              ));
            if (
              backoffData &&
              requirements.remotes &&
              !backoffData.remoteHost &&
              currentFingerprint
            ) {
              const configRemotes = await readGitRemotesFromConfigAsync(
                currentFingerprint.gitDir,
                backoffData.branch,
                inspection?.commonDir,
              );
              if (configRemotes.readable) {
                const enriched = { ...backoffData };
                applyRemoteFields(
                  enriched,
                  configRemotes.parsedRemote,
                  configRemotes.parsedUpstream,
                  configRemotes.isFork,
                );
                return {
                  hit: { result: enriched, degraded: cachedVal.degraded !== false },
                  cachedVal,
                  isEntryFresh,
                  prevForSameGitDir,
                };
              }
            }
            return {
              hit: { result: backoffData, degraded: cachedVal.degraded !== false },
              cachedVal,
              isEntryFresh,
              prevForSameGitDir,
            };
          }
        }
      }

      return { hit: null, cachedVal, isEntryFresh, prevForSameGitDir };
    };

    const initialCacheEvalOutcome = await racePromiseWithDeadline(
      evaluateDiskCache(now),
      probeDeadlineMs,
    );
    if (initialCacheEvalOutcome.timedOut) {
      options?.onOneshotTimeout?.();
      const staleLocal = readLocalStaleGitData(cacheKey, softKey, effectiveCacheDir, getNow());
      return {
        result:
          staleLocal ??
          (await buildZeroSubprocessFallbackAsync(
            cacheKey,
            softKey,
            gitLocation,
            currentFingerprint,
            bypassCache,
            effectiveCacheDir,
            getNow(),
            requirements,
            undefined,
            { inspection, skipWorkspaceIo: true },
          )),
        degraded: true,
      };
    }
    const initialCacheEval = initialCacheEvalOutcome.value;
    if (initialCacheEval.hit) {
      return initialCacheEval.hit;
    }
    const cachedVal = initialCacheEval.cachedVal;
    let isEntryFresh = initialCacheEval.isEntryFresh;
    let prevForSameGitDir = initialCacheEval.prevForSameGitDir;

    // 3. Pure zero-subprocess fast path when neither `status` nor `diffStat` is requested.
    if (!requirements.status && !requirements.diffStat) {
      if (!hasCustomGitDirEnv && gitLocation && currentFingerprint && inspection) {
        const headFallback = inspection.headFallback;
        if (!headFallback) {
          return { result: null, degraded: false };
        }
        let configRemotes: GitConfigRemotesResult | null = null;
        if (requirements.remotes) {
          const remotesOutcome = await racePromiseWithDeadline(
            readGitRemotesFromConfigAsync(
              currentFingerprint.gitDir,
              headFallback.branch,
              inspection.commonDir,
            ),
            probeDeadlineMs,
          );
          if (remotesOutcome.timedOut) {
            options?.onOneshotTimeout?.();
            const inferred = inspection.inferred;
            return {
              result: {
                branch: headFallback.branch,
                ...(headFallback.sha ? { sha: headFallback.sha } : {}),
                worktree: inferred.worktree,
                ...(inferred.repoRoot ? { repoRoot: inferred.repoRoot } : {}),
                dirty: false,
                staged: 0,
                unstaged: 0,
                untracked: 0,
                conflicts: 0,
                statusUnavailable: true,
              },
              degraded: true,
            };
          }
          configRemotes = remotesOutcome.value;
        }
        if (!requirements.remotes || (configRemotes && !configRemotes.needsFallback)) {
          // If a fresh cache entry already exists for this exact fingerprint, preserve its
          // richer status fields while merging any newly read `.git/config` remotes.
          if (
            isEntryFresh &&
            cachedVal?.isRepo === true &&
            cachedVal.data !== undefined &&
            fingerprintsMatch(cachedVal.fingerprint, currentFingerprint)
          ) {
            const combined: GitProbeResult = { ...cachedVal.data };
            if (configRemotes) {
              applyRemoteFields(
                combined,
                configRemotes.parsedRemote,
                configRemotes.parsedUpstream,
                configRemotes.isFork,
              );
            }
            return { result: combined, degraded: cachedVal.degraded === true };
          }

          const inferred = inspection.inferred;
          const headOnly: GitProbeResult = {
            branch: headFallback.branch,
            ...(headFallback.sha ? { sha: headFallback.sha } : {}),
            worktree: inferred.worktree,
            ...(inferred.repoRoot ? { repoRoot: inferred.repoRoot } : {}),
            dirty: false,
            staged: 0,
            unstaged: 0,
            untracked: 0,
            conflicts: 0,
            statusUnavailable: true,
          };
          if (configRemotes) {
            applyRemoteFields(
              headOnly,
              configRemotes.parsedRemote,
              configRemotes.parsedUpstream,
              configRemotes.isFork,
            );
          }
          // Never clobber an existing richer disk cache entry from a head-only zero-subprocess probe.
          return { result: headOnly, degraded: false };
        }
      } else if (gitLocation === null && !hasCustomGitDirEnv && !options?.execGit) {
        return { result: null, degraded: false };
      }
    }

    const isOneshotMode = options?.executionMode === 'oneshot';

    // 4. Adaptive One-Shot Mode (short-lived CLI `render` invocations)
    if (isOneshotMode) {
      const oneshotSoftTimeoutMs = softTimeoutMs ?? DEFAULT_ONESHOT_SOFT_TIMEOUT_MS;
      const oneshotDeadlineMs = probeDeadlineMs ?? probeStartMs + oneshotSoftTimeoutMs;
      const isKnownSlowRepo = !bypassCache && prevForSameGitDir?.slowRepo === true;

      if (isKnownSlowRepo) {
        // Known slow repo (past backoff or mtime changed): foreground returns zero-subprocess
        // fallback IMMEDIATELY and spawns at most 1 lock-protected detached background worker.
        const fallbackResult = await buildZeroSubprocessFallbackAsync(
          cacheKey,
          softKey,
          gitLocation,
          currentFingerprint,
          bypassCache,
          effectiveCacheDir,
          now,
          requirements,
          undefined,
          { inspection, skipWorkspaceIo: true },
        );

        if (
          !options?.skipBackgroundSpawn &&
          env.XSTATUSLINE_GIT_REFRESH_WORKER !== '1' &&
          currentFingerprint !== null
        ) {
          const workerTimeoutMs = resolvePositiveTimeoutMs(
            options?.timeoutMs,
            BACKGROUND_GIT_TIMEOUT_MS,
          );
          const preSpawnLock = acquireProcLock('git', cacheKey, {
            cacheDir: effectiveCacheDir,
            env,
            now,
            leaseMs: Math.max(DEFAULT_PROC_LOCK_LEASE_MS, workerTimeoutMs + 5_000),
            expectedChildCommands: GIT_EXPECTED_CHILD_COMMANDS,
          });
          if (preSpawnLock.status === 'acquired') {
            // Double-check disk cache after acquiring the lock in case a peer refresh worker
            // just wrote fresh cache/backoff and released the lock before we acquired it.
            const postLockEval = await evaluateDiskCache(getNow());
            if (postLockEval.hit) {
              releaseProcLock(preSpawnLock.handle, {
                expectedChildCommands: GIT_EXPECTED_CHILD_COMMANDS,
                now: getNow(),
              });
              return postLockEval.hit;
            }
            const refreshRequest: GitBackgroundRefreshRequest = {
              cwd: normalizedCwd,
              capabilities: requirements,
              ...(effectiveCacheDir ? { cacheDir: effectiveCacheDir } : {}),
              ...(options?.cacheTtlSeconds !== undefined
                ? { cacheTtlSeconds: options.cacheTtlSeconds }
                : {}),
              timeoutMs: workerTimeoutMs,
              lockToken: preSpawnLock.handle.token,
              env: {
                ...env,
                XSTATUSLINE_GIT_REFRESH_WORKER: '1',
              },
            };
            const spawned = options?.spawnBackgroundRefresh
              ? options.spawnBackgroundRefresh(refreshRequest)
              : defaultSpawnGitRefreshWorker(refreshRequest, preSpawnLock.handle);
            if (!spawned) {
              releaseProcLock(preSpawnLock.handle, {
                expectedChildCommands: GIT_EXPECTED_CHILD_COMMANDS,
                now,
              });
            }
          }
        }

        return { result: fallbackResult, degraded: true };
      }

      // Normal repo in oneshot mode: run synchronously in-process with AbortController tied to
      // `oneshotDeadlineMs` so fast repos finish on frame #1 with zero extra Node startup.
      const probeTimeoutMs = resolvePositiveTimeoutMs(options?.timeoutMs, DEFAULT_GIT_TIMEOUT_MS);
      let oneshotLockHandle: ProcLockHandle | null = null;
      if (!bypassCache) {
        const lockRes = acquireOrSupersedeLock(softKey, cacheKey, currentFingerprint, {
          cacheDir: effectiveCacheDir,
          env,
          now,
          leaseMs: Math.max(DEFAULT_PROC_LOCK_LEASE_MS, probeTimeoutMs + 5_000),
        });
        if (lockRes.status === 'busy') {
          return {
            result: await buildZeroSubprocessFallbackAsync(
              cacheKey,
              softKey,
              gitLocation,
              currentFingerprint,
              bypassCache,
              effectiveCacheDir,
              now,
              requirements,
              undefined,
              { inspection, skipWorkspaceIo: true },
            ),
            degraded: true,
          };
        }
        if (lockRes.status === 'acquired') {
          oneshotLockHandle = lockRes.handle;
          // Double-check disk cache after acquiring the cross-process lock to close the TOCTOU
          // window where a peer process populated fresh cache/backoff and released the lock
          // between our initial read and `acquireOrSupersedeLock`.
          const postLockEval = await evaluateDiskCache(getNow());
          if (postLockEval.hit) {
            releaseProcLock(oneshotLockHandle, {
              expectedChildCommands: GIT_EXPECTED_CHILD_COMMANDS,
              now: getNow(),
            });
            return postLockEval.hit;
          }
          isEntryFresh = postLockEval.isEntryFresh;
          prevForSameGitDir = postLockEval.prevForSameGitDir;
        }
      }

      const abortController = new AbortController();
      const abandonedChildPids = new Set<number>();
      const partialLive: PartialLiveGitData = {};
      let timedOutOnSoftBudget = false;
      let lockReleased = false;

      if (oneshotLockHandle) {
        setBoundedMapEntry(inProcessGitLocks, softKey, {
          fingerprint: currentFingerprint,
          handle: oneshotLockHandle,
          abortController,
          abandonedChildPids,
        });
      }

      const cleanupOneshotLock = (): void => {
        if (lockReleased) return;
        lockReleased = true;
        if (oneshotLockHandle && inProcessGitLocks.get(softKey)?.handle === oneshotLockHandle) {
          inProcessGitLocks.delete(softKey);
        }
        releaseProcLock(oneshotLockHandle, {
          retainChildPids: Array.from(abandonedChildPids),
          expectedChildCommands: GIT_EXPECTED_CHILD_COMMANDS,
          now: getNow(),
        });
      };

      const remainingBeforeSpawnMs = Math.floor(oneshotDeadlineMs - performance.now());
      if (remainingBeforeSpawnMs <= 0) {
        timedOutOnSoftBudget = true;
        const nowAtAbort = getNow();
        const fallbackResult = await buildZeroSubprocessFallbackAsync(
          cacheKey,
          softKey,
          gitLocation,
          currentFingerprint,
          bypassCache,
          effectiveCacheDir,
          nowAtAbort,
          requirements,
          partialLive,
          { inspection, skipWorkspaceIo: true },
        );
        cleanupOneshotLock();
        options?.onOneshotTimeout?.();
        return { result: fallbackResult, degraded: true };
      }

      const probePromise = executeGitProbe(
        normalizedCwd,
        cacheKey,
        softKey,
        gitLocation,
        currentFingerprint,
        requirements,
        prevForSameGitDir,
        isEntryFresh,
        probeTimeoutMs,
        FALLBACK_STATUS_TIMEOUT_MS,
        effectiveTtlMs,
        bypassCache,
        effectiveCacheDir,
        env,
        runner,
        options,
        oneshotLockHandle,
        abandonedChildPids,
        abortController.signal,
        partialLive,
        () => !timedOutOnSoftBudget && !abortController.signal.aborted,
        inspection,
      );
      probePromise.catch(() => {});

      try {
        const raced = await racePromiseWithDeadline(probePromise, oneshotDeadlineMs);
        if (!raced.timedOut) {
          cleanupOneshotLock();
          if (abandonedChildPids.size > 0) {
            options?.onAbandonedChildPids?.(Array.from(abandonedChildPids));
          }
          return { result: raced.value.result, degraded: raced.value.degraded };
        }

        // Oneshot soft-budget elapsed: SIGKILL process groups immediately, persist `slowRepo` +
        // exponential backoff, retain any abandoned child PIDs in the lockfile, and return fallback.
        // Skip workspace FS checks on the timeout path so stalled FUSE/NFS mounts cannot block exit.
        timedOutOnSoftBudget = true;
        abortController.abort();

        const nowAtAbort = getNow();
        const fallbackResult = await buildZeroSubprocessFallbackAsync(
          cacheKey,
          softKey,
          gitLocation,
          currentFingerprint,
          bypassCache,
          effectiveCacheDir,
          nowAtAbort,
          requirements,
          partialLive,
          { inspection, skipWorkspaceIo: true },
        );

        if (currentFingerprint !== null && !bypassCache) {
          const consecutiveTimeouts = (prevForSameGitDir?.consecutiveTimeouts ?? 0) + 1;
          const backoffMs = computeGitBackoffMs(consecutiveTimeouts);
          const cooldownMs = computeEffectiveCooldownMs(backoffMs, effectiveTtlMs, options);
          const hasStaleOrLiveStatus = fallbackResult?.statusUnavailable !== true;
          writeCache<CachedGitProbe>(
            'git',
            cacheKey,
            {
              isRepo: true,
              fingerprint: currentFingerprint,
              ...(fallbackResult ? { data: fallbackResult } : {}),
              degraded: true,
              probedCapabilities: {
                head: true,
                status: hasStaleOrLiveStatus && Boolean(fallbackResult),
                diffStat: Boolean(partialLive.diff),
                remotes: Boolean(fallbackResult?.remoteHost),
                untracked: false,
              },
              consecutiveTimeouts,
              slowRepo: true,
              backoffUntil: nowAtAbort + cooldownMs,
              lastFullUntrackedAttemptAt: nowAtAbort,
              consecutiveFastUnoSuccesses: 0,
            },
            cooldownMs,
            {
              cacheDir: effectiveCacheDir,
              now: nowAtAbort,
            },
          );
        }

        cleanupOneshotLock();
        if (abandonedChildPids.size > 0) {
          options?.onAbandonedChildPids?.(Array.from(abandonedChildPids));
        }
        options?.onOneshotTimeout?.();
        return { result: fallbackResult, degraded: true };
      } finally {
        cleanupOneshotLock();
      }
    }

    // 5. Blocking / Background Worker Mode (no `softTimeoutMs`, used by `__git-refresh` and direct calls)
    if (softTimeoutMs === undefined) {
      const timeoutMs = resolvePositiveTimeoutMs(options?.timeoutMs, DEFAULT_GIT_TIMEOUT_MS);
      const abandonedChildPids = adoptedLockHandle ? abandonedByAdoptedWorker : new Set<number>();
      let ownLockHandle: ProcLockHandle | null = null;
      const abortController = new AbortController();

      if (!adoptedLockHandle && !bypassCache) {
        const lockRes = acquireOrSupersedeLock(softKey, cacheKey, currentFingerprint, {
          cacheDir: effectiveCacheDir,
          env,
          now,
          leaseMs: Math.max(DEFAULT_PROC_LOCK_LEASE_MS, timeoutMs + 5_000),
        });
        if (lockRes.status === 'busy') {
          return {
            result: await buildZeroSubprocessFallbackAsync(
              cacheKey,
              softKey,
              gitLocation,
              currentFingerprint,
              bypassCache,
              effectiveCacheDir,
              now,
              requirements,
              undefined,
              { inspection },
            ),
            degraded: true,
          };
        }
        if (lockRes.status === 'acquired') {
          ownLockHandle = lockRes.handle;
          const postLockEval = await evaluateDiskCache(getNow());
          if (postLockEval.hit) {
            releaseProcLock(ownLockHandle, {
              expectedChildCommands: GIT_EXPECTED_CHILD_COMMANDS,
              now: getNow(),
            });
            return postLockEval.hit;
          }
          isEntryFresh = postLockEval.isEntryFresh;
          prevForSameGitDir = postLockEval.prevForSameGitDir;
          setBoundedMapEntry(inProcessGitLocks, softKey, {
            fingerprint: currentFingerprint,
            handle: ownLockHandle,
            abortController,
            abandonedChildPids,
          });
        }
      }

      const activeLockHandle = adoptedLockHandle ?? ownLockHandle;
      try {
        const step5FallbackTimeoutMs =
          adoptedLockHandle || env.XSTATUSLINE_GIT_REFRESH_WORKER === '1'
            ? BACKGROUND_FALLBACK_STATUS_TIMEOUT_MS
            : FALLBACK_STATUS_TIMEOUT_MS;
        const outcome = await executeGitProbe(
          normalizedCwd,
          cacheKey,
          undefined,
          gitLocation,
          currentFingerprint,
          requirements,
          prevForSameGitDir,
          isEntryFresh,
          timeoutMs,
          step5FallbackTimeoutMs,
          effectiveTtlMs,
          bypassCache,
          effectiveCacheDir,
          env,
          runner,
          options,
          activeLockHandle,
          abandonedChildPids,
          abortController.signal,
          undefined,
          undefined,
          inspection,
        );
        if (abandonedChildPids.size > 0) {
          options?.onAbandonedChildPids?.(Array.from(abandonedChildPids));
        }
        return { result: outcome.result, degraded: outcome.degraded };
      } finally {
        if (ownLockHandle) {
          if (inProcessGitLocks.get(softKey)?.handle === ownLockHandle) {
            inProcessGitLocks.delete(softKey);
          }
          releaseProcLock(ownLockHandle, {
            retainChildPids: Array.from(abandonedChildPids),
            expectedChildCommands: GIT_EXPECTED_CHILD_COMMANDS,
            now: getNow(),
          });
        }
      }
    }

    // 6. Daemon Mode (`executionMode === 'daemon'` or default when `softTimeoutMs` is passed)
    // Non-blocking in-process background warming across MCP polls, sharing `proc-lock`,
    // `boundedSpawn` SIGKILL on hard `backgroundTimeoutMs` (3000ms), capabilities, and backoff.
    const backgroundTimeoutMs = resolvePositiveTimeoutMs(
      options?.timeoutMs,
      BACKGROUND_GIT_TIMEOUT_MS,
    );

    if (!bypassCache) {
      const memEntry = daemonFallbackCache.get(softKey);
      if (
        memEntry &&
        now <= memEntry.expiresAt &&
        fingerprintsMatch(memEntry.fingerprint, currentFingerprint) &&
        cacheCoversRequirements(memEntry, requirements)
      ) {
        return { result: memEntry.data, degraded: memEntry.degraded };
      }
    }

    let probePromise: Promise<InternalProbeOutcome>;
    let partialLive: PartialLiveGitData;

    if (bypassCache) {
      // Bypass-cache probes run standalone so they never suppress disk-cache warming for
      // concurrent caching callers or hold/clobber shared locks or `latestSoftProbeSeq`.
      partialLive = {};
      const abandonedChildPids = new Set<number>();
      probePromise = executeGitProbe(
        normalizedCwd,
        cacheKey,
        softKey,
        gitLocation,
        currentFingerprint,
        requirements,
        null,
        false,
        backgroundTimeoutMs,
        BACKGROUND_FALLBACK_STATUS_TIMEOUT_MS,
        effectiveTtlMs,
        true,
        effectiveCacheDir,
        env,
        runner,
        options,
        null,
        abandonedChildPids,
        undefined,
        partialLive,
        () => false,
        inspection,
      );
      probePromise.catch(() => {});
    } else {
      const existingInFlight = inFlightGitProbes.get(softKey);
      if (
        existingInFlight &&
        fingerprintsMatch(existingInFlight.fingerprint, currentFingerprint) &&
        requirementsCover(existingInFlight.requirements, requirements)
      ) {
        probePromise = existingInFlight.promise;
        partialLive = existingInFlight.partialLive;
      } else {
        const daemonLockRes = acquireOrSupersedeLock(softKey, cacheKey, currentFingerprint, {
          cacheDir: effectiveCacheDir,
          env,
          now,
          leaseMs: Math.max(DEFAULT_PROC_LOCK_LEASE_MS, backgroundTimeoutMs + 5_000),
        });
        if (daemonLockRes.status === 'busy') {
          return {
            result: await buildZeroSubprocessFallbackAsync(
              cacheKey,
              softKey,
              gitLocation,
              currentFingerprint,
              bypassCache,
              effectiveCacheDir,
              now,
              requirements,
              undefined,
              { inspection, skipWorkspaceIo: true },
            ),
            degraded: true,
          };
        }

        const daemonLockHandle = daemonLockRes.status === 'acquired' ? daemonLockRes.handle : null;
        if (daemonLockHandle) {
          const postLockEval = await evaluateDiskCache(getNow());
          if (postLockEval.hit) {
            releaseProcLock(daemonLockHandle, {
              expectedChildCommands: GIT_EXPECTED_CHILD_COMMANDS,
              now: getNow(),
            });
            return postLockEval.hit;
          }
          isEntryFresh = postLockEval.isEntryFresh;
          prevForSameGitDir = postLockEval.prevForSameGitDir;
        }
        const abortController = new AbortController();
        const abandonedChildPids = new Set<number>();
        partialLive = {};
        const probeSeq = ++softProbeSeqCounter;
        setBoundedMapEntry(latestSoftProbeSeq, softKey, probeSeq);
        const isLatestSoftProbe = (): boolean => latestSoftProbeSeq.get(softKey) === probeSeq;

        if (daemonLockHandle) {
          setBoundedMapEntry(inProcessGitLocks, softKey, {
            fingerprint: currentFingerprint,
            handle: daemonLockHandle,
            abortController,
            abandonedChildPids,
          });
        }

        probePromise = executeGitProbe(
          normalizedCwd,
          cacheKey,
          softKey,
          gitLocation,
          currentFingerprint,
          requirements,
          prevForSameGitDir,
          isEntryFresh,
          backgroundTimeoutMs,
          BACKGROUND_FALLBACK_STATUS_TIMEOUT_MS,
          effectiveTtlMs,
          false,
          effectiveCacheDir,
          env,
          runner,
          options,
          daemonLockHandle,
          abandonedChildPids,
          abortController.signal,
          partialLive,
          isLatestSoftProbe,
          inspection,
        );
        // Avoid unhandled rejection if the soft timeout wins before a background probe rejects.
        probePromise.catch(() => {});
        setBoundedMapEntry(inFlightGitProbes, softKey, {
          fingerprint: currentFingerprint,
          requirements,
          promise: probePromise,
          partialLive,
          abortController,
        });

        const releaseDaemonLock = (): void => {
          if (daemonLockHandle && inProcessGitLocks.get(softKey)?.handle === daemonLockHandle) {
            inProcessGitLocks.delete(softKey);
          }
          releaseProcLock(daemonLockHandle, {
            retainChildPids: Array.from(abandonedChildPids),
            expectedChildCommands: GIT_EXPECTED_CHILD_COMMANDS,
            now: getNow(),
          });
          if (abandonedChildPids.size > 0) {
            options?.onAbandonedChildPids?.(Array.from(abandonedChildPids));
          }
        };

        void probePromise.then(
          async ({ result, wroteDiskCache, degraded, probedCapabilities }) => {
            if (inFlightGitProbes.get(softKey)?.promise === probePromise) {
              inFlightGitProbes.delete(softKey);
            }
            releaseDaemonLock();
            if (!isLatestSoftProbe()) {
              return;
            }
            if (wroteDiskCache) {
              daemonFallbackCache.delete(softKey);
            } else if (
              result &&
              (await isFingerprintStillCurrentAsync(normalizedCwd, currentFingerprint))
            ) {
              const doneNow = getNow();
              const ttl = degraded
                ? computeEffectiveCooldownMs(
                    computeGitBackoffMs((prevForSameGitDir?.consecutiveTimeouts ?? 0) + 1),
                    effectiveTtlMs,
                    options,
                  )
                : effectiveTtlMs;
              setBoundedMapEntry(daemonFallbackCache, softKey, {
                fingerprint: currentFingerprint,
                data: result,
                degraded,
                probedCapabilities,
                createdAt: doneNow,
                expiresAt: doneNow + ttl,
              });
            }
          },
          () => {
            if (inFlightGitProbes.get(softKey)?.promise === probePromise) {
              inFlightGitProbes.delete(softKey);
            }
            releaseDaemonLock();
          },
        );
      }
    }

    const daemonRace = await racePromiseWithDeadline(probePromise, probeDeadlineMs);
    if (!daemonRace.timedOut) {
      return { result: daemonRace.value.result, degraded: daemonRace.value.degraded };
    }

    options?.onOneshotTimeout?.();
    return {
      result: await buildZeroSubprocessFallbackAsync(
        cacheKey,
        softKey,
        gitLocation,
        currentFingerprint,
        bypassCache,
        effectiveCacheDir,
        getNow(),
        requirements,
        partialLive,
        { inspection, skipWorkspaceIo: true },
      ),
      degraded: true,
    };
  } finally {
    if (adoptedLockHandle) {
      releaseProcLock(adoptedLockHandle, {
        retainChildPids: Array.from(abandonedByAdoptedWorker),
        expectedChildCommands: GIT_EXPECTED_CHILD_COMMANDS,
        now: getNow(),
      });
    }
  }
}

/**
 * Probe git repository metadata for `cwd` with capability-based on-demand probing,
 * `.git` mtime-fingerprinted disk caching, exponential backoff, cross-process single-flight
 * locking, and adaptive `'oneshot'` / `'daemon'` execution modes.
 */
export async function probeGitStatus(
  cwd: string,
  options?: GitEnrichOptions,
): Promise<GitProbeResult | null> {
  const outcome = await probeGitStatusInternal(cwd, options);
  return outcome.result;
}

/**
 * Determine whether freshly probed, non-degraded VCS `branch` and `dirty` fields should
 * supersede host payload fields. AGY caches `vcs.branch`/`vcs.dirty` across commands and
 * Grok replays its last state payload verbatim on `trigger === 'refresh_interval'`.
 */
export function shouldPreferProbedVcs(status: NormalizedStatusContext, degraded: boolean): boolean {
  if (degraded) {
    return false;
  }
  if (status.harness.id === 'agy' || status.harness.id === 'grok') {
    return true;
  }
  const raw = status.rawPayload;
  return (
    typeof raw === 'object' &&
    raw !== null &&
    !Array.isArray(raw) &&
    (raw as Record<string, unknown>).trigger === 'refresh_interval'
  );
}

/**
 * Enrich a `NormalizedStatusContext` with live/cached Git repository metadata from its workspace
 * directory. Skips Jujutsu (`vcs.type === 'jj'`) repositories, respects `XSTATUSLINE_GIT_MODE`,
 * prefers fresh non-degraded probed `branch`/`dirty` over stale AGY/Grok host payload snapshots
 * while preserving `workspace.repoRoot`, propagates/clears `vcs.statusUnavailable`, and never throws.
 */
export async function enrichGit(
  status: NormalizedStatusContext,
  options?: GitEnrichOptions,
): Promise<NormalizedStatusContext> {
  try {
    if (status.vcs?.type === 'jj') {
      return status;
    }

    const startMs = performance.now();
    const softTimeoutMs =
      typeof options?.softTimeoutMs === 'number' &&
      Number.isFinite(options.softTimeoutMs) &&
      options.softTimeoutMs > 0
        ? Math.max(1, Math.floor(options.softTimeoutMs))
        : undefined;
    const deadlineMs = softTimeoutMs !== undefined ? startMs + softTimeoutMs : undefined;

    let cwd: string | undefined;
    if (options?.resolvedCwd !== undefined) {
      cwd = options.resolvedCwd.trim() || undefined;
    } else {
      const cwdOutcome = await racePromiseWithDeadline(
        resolveWorkspaceCwdAsync(status.workspace),
        deadlineMs,
      );
      if (cwdOutcome.timedOut) {
        options?.onOneshotTimeout?.();
        return readLocalCachedGitStatus(status, options);
      }
      cwd = cwdOutcome.value;
    }

    if (!cwd) {
      return status;
    }

    const remainingSoftTimeoutMs =
      deadlineMs !== undefined
        ? Math.max(1, Math.floor(deadlineMs - performance.now()))
        : undefined;
    const probeOpts: GitEnrichOptions | undefined =
      remainingSoftTimeoutMs !== undefined
        ? { ...options, softTimeoutMs: remainingSoftTimeoutMs }
        : options;

    const { result: probed, degraded } = await probeGitStatusInternal(cwd, probeOpts);
    if (!probed) {
      return status;
    }

    return mergeGitProbeIntoStatus(status, probed, degraded);
  } catch {
    return status;
  }
}
