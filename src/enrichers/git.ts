import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { NormalizedStatusContext } from '../core/types.js';
import { getDefaultCacheDir, readCache, readCacheEntry, writeCache } from './cache.js';

const execFileAsync = promisify(execFile);

export type GitCommandRunner = (args: string[], cwd: string, timeoutMs: number) => Promise<string>;

export interface GitMtimeFingerprint {
  gitDir: string;
  headMtimeMs: number | null;
  indexMtimeMs: number | null;
  refMtimeMs?: number | null;
  fetchHeadMtimeMs?: number | null;
  upstreamRefMtimeMs?: number | null;
}

export interface GitEnrichOptions {
  timeoutMs?: number;
  /**
   * Optional soft timeout (ms) for long-lived daemons (e.g. Codex MCP).
   * When a cache miss takes longer than `softTimeoutMs`, returns stale positive cache or
   * zero-subprocess `.git/HEAD` fallback immediately while the full git probe completes in
   * the background and populates the cache for subsequent polls.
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

interface CachedGitProbe {
  isRepo: boolean;
  fingerprint?: GitMtimeFingerprint | null;
  data?: GitProbeResult;
  degraded?: boolean;
}

export const DEFAULT_GIT_TIMEOUT_MS = 1_500;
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
const MAX_BUFFER_BYTES = 8 * 1024 * 1024;
const MAX_GITDIR_FILE_BYTES = 8192;
const MAX_GIT_CONFIG_BYTES = 256 * 1024;
const MAX_PACKED_REFS_BYTES = 2 * 1024 * 1024;
const MAX_WALK_UP_DEPTH = 64;
const MAX_SOFT_CACHE_ENTRIES = 64;

interface ResolvedGitLocation {
  gitDir: string;
  workTreeRoot: string;
}

interface InternalProbeOutcome {
  result: GitProbeResult | null;
  wroteDiskCache: boolean;
  degraded: boolean;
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
  promise: Promise<InternalProbeOutcome>;
  partialLive: PartialLiveGitData;
}

interface DaemonFallbackEntry {
  fingerprint: GitMtimeFingerprint | null;
  data: GitProbeResult;
  degraded: boolean;
  createdAt: number;
  expiresAt: number;
}

const inFlightGitProbes = new Map<string, InFlightGitProbe>();
const daemonFallbackCache = new Map<string, DaemonFallbackEntry>();
const latestSoftProbeSeq = new Map<string, number>();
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

function statMtimeMs(filePath: string): number | null {
  try {
    return fs.statSync(filePath).mtimeMs;
  } catch {
    return null;
  }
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
        const sectionMatch = /^\[branch\s+"((?:\\.|[^"\\])+)"\]$/i.exec(trimmed);
        if (sectionMatch) {
          const parsedName = sectionMatch[1].replace(/\\(.)/g, '$1');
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
      const val = trimmed
        .slice(eqIdx + 1)
        .replace(/\s+[#;].*$/, '')
        .trim()
        .replace(/^"(.*)"$/, '$1');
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

function remotesDiffer(a: ParsedGitRemote, b: ParsedGitRemote): boolean {
  return (
    a.host.toLowerCase() !== b.host.toLowerCase() ||
    (a.owner ?? '').toLowerCase() !== (b.owner ?? '').toLowerCase() ||
    a.repo.toLowerCase() !== b.repo.toLowerCase()
  );
}

async function defaultRunGit(args: string[], cwd: string, timeoutMs: number): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    timeout: timeoutMs,
    maxBuffer: MAX_BUFFER_BYTES,
    windowsHide: true,
    env: {
      ...process.env,
      GIT_OPTIONAL_LOCKS: '0',
      GIT_TERMINAL_PROMPT: '0',
      LC_ALL: 'C',
    },
  });
  return stdout;
}

function isTimeoutOrBufferError(err: unknown): boolean {
  if (!err || typeof err !== 'object') {
    return false;
  }
  const rec = err as {
    killed?: unknown;
    signal?: unknown;
    code?: unknown;
    name?: unknown;
    message?: unknown;
  };
  if (rec.killed === true) {
    return true;
  }
  if (rec.signal === 'SIGTERM' || rec.signal === 'SIGKILL') {
    return true;
  }
  if (rec.code === 'ETIMEDOUT' || rec.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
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

function isFingerprintStillCurrent(
  normalizedCwd: string,
  expectedFingerprint: GitMtimeFingerprint | null,
): boolean {
  const liveLocation = resolveGitLocation(normalizedCwd);
  const liveFingerprint = liveLocation ? buildFingerprintFromGitDir(liveLocation.gitDir) : null;
  return fingerprintsMatch(expectedFingerprint, liveFingerprint);
}

function runGit(
  args: string[],
  cwd: string,
  timeoutMs: number,
  runner: GitCommandRunner = defaultRunGit,
): Promise<string> {
  const safeArgs = args[0] === '--no-optional-locks' ? args : ['--no-optional-locks', ...args];
  return runner(safeArgs, cwd, timeoutMs);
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
        ahead = Number.parseInt(match[1], 10);
        behind = Number.parseInt(match[2], 10);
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
    const added = Number.parseInt(parts[0], 10);
    const removed = Number.parseInt(parts[1], 10);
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
  const gitDir = path.resolve(cwd, lines[0]);
  const commonDir = path.resolve(cwd, lines[1]);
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

async function resolveWorktreeAndRemotes(
  cwd: string,
  timeoutMs: number,
  runner: GitCommandRunner,
  worktreeRes: PromiseSettledResult<string>,
  remoteRes: PromiseSettledResult<string>,
  upstreamRemoteRes: PromiseSettledResult<string>,
  upstreamRemoteName?: string,
): Promise<{
  worktree?: string;
  repoRoot?: string;
  parsedRemote: ParsedGitRemote | null;
  parsedUpstream: ParsedGitRemote | null;
  isFork?: boolean;
}> {
  const { worktree, repoRoot } =
    worktreeRes.status === 'fulfilled' ? parseRevParseOutput(worktreeRes.value, cwd) : {};
  const parsedOrigin = remoteRes.status === 'fulfilled' ? parseGitRemoteUrl(remoteRes.value) : null;
  const parsedUpstream =
    upstreamRemoteRes.status === 'fulfilled' ? parseGitRemoteUrl(upstreamRemoteRes.value) : null;

  let parsedRemote = parsedOrigin;
  // Fall back to the active branch's tracked upstream remote when `origin` does not exist.
  if (!parsedRemote && upstreamRemoteName && upstreamRemoteName !== 'origin') {
    if (upstreamRemoteName === 'upstream') {
      parsedRemote = parsedUpstream;
    } else {
      try {
        const trackedUrl = await runGit(
          ['remote', 'get-url', '--', upstreamRemoteName],
          cwd,
          timeoutMs,
          runner,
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

  return { worktree, repoRoot, parsedRemote, parsedUpstream, isFork };
}

function inferWorktreeAndRoot(location: ResolvedGitLocation | null): {
  worktree?: string;
  repoRoot?: string;
} {
  if (!location) {
    return {};
  }
  const { gitDir, workTreeRoot } = location;
  const commonDir = resolveCommonGitDir(gitDir);
  if (commonDir) {
    return {
      worktree: path.basename(workTreeRoot) || path.basename(gitDir),
      repoRoot: workTreeRoot,
    };
  }
  return { repoRoot: workTreeRoot };
}

function mergeStaleGitData(
  staleData: GitProbeResult,
  headFallback: { branch?: string; sha?: string } | null,
  inferred: { worktree?: string; repoRoot?: string },
  live?: {
    diff?: { insertions: number; deletions: number };
    worktree?: string;
    repoRoot?: string;
    parsedRemote?: ParsedGitRemote | null;
    parsedUpstream?: ParsedGitRemote | null;
    isFork?: boolean;
  },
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

  const merged: GitProbeResult = {
    ...staleData,
    branch: nextBranch,
    worktree: nextWorktree,
    ...(nextRepoRoot ? { repoRoot: nextRepoRoot } : {}),
    dirty,
    ...(headChanged ? { staged: 0, unstaged: 0, untracked: 0, conflicts: 0 } : {}),
  };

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
  if (live?.parsedRemote) {
    merged.remoteHost = live.parsedRemote.host;
    merged.remoteRepo = live.parsedRemote.repo;
    if (live.parsedRemote.owner) {
      merged.remoteOwner = live.parsedRemote.owner;
    } else {
      delete merged.remoteOwner;
    }
  }
  if (live?.parsedUpstream) {
    merged.upstreamHost = live.parsedUpstream.host;
    merged.upstreamRepo = live.parsedUpstream.repo;
    if (live.parsedUpstream.owner) {
      merged.upstreamOwner = live.parsedUpstream.owner;
    } else {
      delete merged.upstreamOwner;
    }
  }
  if (live?.isFork !== undefined) {
    merged.isFork = live.isFork;
  }
  return merged;
}

function readBestStalePositiveData(
  cacheKey: string,
  softKey: string | undefined,
  currentFingerprint: GitMtimeFingerprint | null,
  options?: GitEnrichOptions,
): GitProbeResult | null {
  let bestData: GitProbeResult | null = null;
  let bestCreatedAt = -Infinity;

  const staleEntry = readCacheEntry<CachedGitProbe>('git', cacheKey, STALE_FALLBACK_TTL_MS, {
    cacheDir: options?.cacheDir,
    now: options?.now,
    allowExpired: true,
  });
  const staleVal = staleEntry?.value;
  if (
    staleEntry &&
    staleVal?.isRepo === true &&
    staleVal.data !== undefined &&
    staleVal.fingerprint?.gitDir === currentFingerprint?.gitDir
  ) {
    bestData = staleVal.data;
    bestCreatedAt = staleEntry.createdAt;
  }

  if (softKey) {
    const memEntry = daemonFallbackCache.get(softKey);
    const now = options?.now ?? Date.now();
    if (
      memEntry &&
      now - memEntry.createdAt <= STALE_FALLBACK_TTL_MS &&
      memEntry.fingerprint?.gitDir === currentFingerprint?.gitDir &&
      memEntry.createdAt > bestCreatedAt
    ) {
      bestData = memEntry.data;
    }
  }

  return bestData;
}

function buildZeroSubprocessFallback(
  cacheKey: string,
  softKey: string,
  gitLocation: ResolvedGitLocation | null,
  currentFingerprint: GitMtimeFingerprint | null,
  bypassCache: boolean,
  options?: GitEnrichOptions,
  live?: PartialLiveGitData,
): GitProbeResult | null {
  const headFallback = currentFingerprint ? readGitHeadFallback(currentFingerprint.gitDir) : null;
  const inferred = inferWorktreeAndRoot(gitLocation);

  if (!bypassCache) {
    const staleData = readBestStalePositiveData(cacheKey, softKey, currentFingerprint, options);
    if (staleData) {
      return mergeStaleGitData(staleData, headFallback, inferred, live);
    }
  }

  if (!headFallback && !live?.diff && !live?.repoRoot && !live?.worktree) {
    return null;
  }

  const finalWorktree = live?.worktree ?? inferred.worktree;
  const finalRepoRoot = live?.repoRoot ?? inferred.repoRoot;
  const insertions = live?.diff?.insertions;
  const deletions = live?.diff?.deletions;

  return {
    branch: headFallback?.branch,
    ...(headFallback?.sha ? { sha: headFallback.sha } : {}),
    worktree: finalWorktree,
    ...(finalRepoRoot ? { repoRoot: finalRepoRoot } : {}),
    dirty: Boolean((insertions ?? 0) > 0 || (deletions ?? 0) > 0),
    staged: 0,
    unstaged: 0,
    untracked: 0,
    conflicts: 0,
    ...(insertions !== undefined ? { insertions } : {}),
    ...(deletions !== undefined ? { deletions } : {}),
    ...(live?.parsedRemote?.host ? { remoteHost: live.parsedRemote.host } : {}),
    ...(live?.parsedRemote?.owner ? { remoteOwner: live.parsedRemote.owner } : {}),
    ...(live?.parsedRemote?.repo ? { remoteRepo: live.parsedRemote.repo } : {}),
    ...(live?.parsedUpstream?.host ? { upstreamHost: live.parsedUpstream.host } : {}),
    ...(live?.parsedUpstream?.owner ? { upstreamOwner: live.parsedUpstream.owner } : {}),
    ...(live?.parsedUpstream?.repo ? { upstreamRepo: live.parsedUpstream.repo } : {}),
    ...(live?.isFork !== undefined ? { isFork: live.isFork } : {}),
  };
}

/**
 * Execute a 3-tier git probe for `normalizedCwd` and optionally persist the result to disk cache.
 *
 * Tier 1 runs `git status`, `diff --numstat`, `rev-parse`, and `remote get-url` (`origin`/`upstream`)
 * in parallel under `timeoutMs` (default 1500ms blocking, 3000ms background), streaming settled
 * sub-results into `partialLive` so soft-timeout fallbacks can reuse already-completed metadata.
 * On transient status timeout/buffer errors, Tier 2 retries tracked-only `git status` under
 * `Math.min(timeoutMs, fallbackStatusTimeoutMs)` (800ms blocking, 1500ms background; worst-case
 * cumulative bound `1500+800+1500 = 3800ms` blocking or `3000+1500 = 4500ms` background with
 * fallback remote resolution). If status still fails, Tier 3 merges stale positive cache and/or
 * zero-subprocess `.git/HEAD` data with live partial results without poisoning the cache.
 * Disk persistence is gated by `shouldPersistCache` (monotonic sequence check) and re-verified
 * against the current `.git` mtime fingerprint.
 */
async function executeGitProbe(
  normalizedCwd: string,
  cacheKey: string,
  softKey: string | undefined,
  gitLocation: ResolvedGitLocation | null,
  currentFingerprint: GitMtimeFingerprint | null,
  timeoutMs: number,
  fallbackStatusTimeoutMs: number,
  effectiveTtlMs: number,
  bypassCache: boolean,
  runner: GitCommandRunner,
  options?: GitEnrichOptions,
  partialLive?: PartialLiveGitData,
  shouldPersistCache?: () => boolean,
): Promise<InternalProbeOutcome> {
  const statusPromise = runGit(
    ['status', '--porcelain=v2', '--branch', '--untracked-files=normal'],
    normalizedCwd,
    timeoutMs,
    runner,
  );
  const diffPromise = runGit(
    ['diff', '--no-ext-diff', '--no-textconv', '--numstat', 'HEAD'],
    normalizedCwd,
    timeoutMs,
    runner,
  );
  const worktreePromise = runGit(
    ['rev-parse', '--git-dir', '--git-common-dir', '--show-toplevel'],
    normalizedCwd,
    timeoutMs,
    runner,
  );
  const remotePromise = runGit(['remote', 'get-url', 'origin'], normalizedCwd, timeoutMs, runner);
  const upstreamRemotePromise = runGit(
    ['remote', 'get-url', 'upstream'],
    normalizedCwd,
    timeoutMs,
    runner,
  );

  if (partialLive) {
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

    void diffPromise.then(
      (out) => {
        partialLive.diff = parseNumstat(out);
      },
      () => {},
    );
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

  const [statusRes, diffRes, worktreeRes, remoteRes, upstreamRemoteRes] = await Promise.allSettled([
    statusPromise,
    diffPromise,
    worktreePromise,
    remotePromise,
    upstreamRemotePromise,
  ]);

  let statusStdout: string | undefined;
  let usedDegradedStatus = false;

  if (statusRes.status === 'fulfilled') {
    statusStdout = statusRes.value;
  } else {
    const statusErr = statusRes.reason;
    const isTransient = isTimeoutOrBufferError(statusErr);
    const hasRepoEvidence =
      currentFingerprint !== null ||
      worktreeRes.status === 'fulfilled' ||
      diffRes.status === 'fulfilled';

    if (!hasRepoEvidence) {
      if (
        !bypassCache &&
        !isTransient &&
        !isTransientSpawnError(statusErr) &&
        (!shouldPersistCache || shouldPersistCache()) &&
        isFingerprintStillCurrent(normalizedCwd, currentFingerprint)
      ) {
        const wroteDiskCache = writeCache<CachedGitProbe>(
          'git',
          cacheKey,
          { isRepo: false, fingerprint: null },
          effectiveTtlMs,
          {
            cacheDir: options?.cacheDir,
            now: options?.now,
          },
        );
        return { result: null, wroteDiskCache, degraded: false };
      }
      return { result: null, wroteDiskCache: false, degraded: true };
    }

    // Tier-2 fallback: when full `git status` times out or hits buffer limits on a large/dirty
    // working tree (often due to untracked dirs or submodules), retry tracked-only status so
    // branch, ahead/behind, staged/unstaged, and diff stats still render reliably.
    if (isTransient) {
      try {
        statusStdout = await runGit(
          [
            'status',
            '--porcelain=v2',
            '--branch',
            '--untracked-files=no',
            '--ignore-submodules=dirty',
          ],
          normalizedCwd,
          Math.min(timeoutMs, fallbackStatusTimeoutMs),
          runner,
        );
        usedDegradedStatus = true;
      } catch {
        statusStdout = undefined;
      }
    }

    // Tier-3 fallback: combine stale positive cache (if same gitDir) and/or zero-subprocess
    // `.git/HEAD` + live `diff`/`rev-parse`/`remote` results without poisoning the cache.
    if (statusStdout === undefined) {
      const headFallback = currentFingerprint
        ? readGitHeadFallback(currentFingerprint.gitDir)
        : null;
      if (
        isNotAGitRepoError(statusErr) &&
        !headFallback &&
        worktreeRes.status !== 'fulfilled' &&
        diffRes.status !== 'fulfilled'
      ) {
        return { result: null, wroteDiskCache: false, degraded: true };
      }

      const liveDiff = diffRes.status === 'fulfilled' ? parseNumstat(diffRes.value) : undefined;
      const { worktree, repoRoot, parsedRemote, parsedUpstream, isFork } =
        await resolveWorktreeAndRemotes(
          normalizedCwd,
          timeoutMs,
          runner,
          worktreeRes,
          remoteRes,
          upstreamRemoteRes,
        );
      const inferred = inferWorktreeAndRoot(gitLocation);

      if (!bypassCache) {
        const staleData = readBestStalePositiveData(cacheKey, softKey, currentFingerprint, options);
        if (staleData) {
          return {
            result: mergeStaleGitData(staleData, headFallback, inferred, {
              diff: liveDiff,
              worktree,
              repoRoot,
              parsedRemote,
              parsedUpstream,
              isFork,
            }),
            wroteDiskCache: false,
            degraded: true,
          };
        }
      }

      const finalWorktree = worktree ?? inferred.worktree;
      const finalRepoRoot = repoRoot ?? inferred.repoRoot;
      const finalBranch = headFallback?.branch;
      const finalSha = headFallback?.sha;
      const insertions = liveDiff?.insertions;
      const deletions = liveDiff?.deletions;

      if (!finalBranch && !finalSha && !worktree && !repoRoot && !liveDiff) {
        return { result: null, wroteDiskCache: false, degraded: true };
      }

      return {
        result: {
          branch: finalBranch,
          ...(finalSha ? { sha: finalSha } : {}),
          worktree: finalWorktree,
          ...(finalRepoRoot ? { repoRoot: finalRepoRoot } : {}),
          dirty: Boolean((insertions ?? 0) > 0 || (deletions ?? 0) > 0),
          staged: 0,
          unstaged: 0,
          untracked: 0,
          conflicts: 0,
          insertions,
          deletions,
          ...(parsedRemote?.host ? { remoteHost: parsedRemote.host } : {}),
          ...(parsedRemote?.owner ? { remoteOwner: parsedRemote.owner } : {}),
          ...(parsedRemote?.repo ? { remoteRepo: parsedRemote.repo } : {}),
          ...(parsedUpstream?.host ? { upstreamHost: parsedUpstream.host } : {}),
          ...(parsedUpstream?.owner ? { upstreamOwner: parsedUpstream.owner } : {}),
          ...(parsedUpstream?.repo ? { upstreamRepo: parsedUpstream.repo } : {}),
          ...(isFork !== undefined ? { isFork } : {}),
        },
        wroteDiskCache: false,
        degraded: true,
      };
    }
  }

  const parsedStatus = parsePorcelainV2Status(statusStdout);
  let insertions: number | undefined;
  let deletions: number | undefined;
  let diffTimedOut = false;

  if (diffRes.status === 'fulfilled') {
    const diffStat = parseNumstat(diffRes.value);
    insertions = diffStat.insertions;
    deletions = diffStat.deletions;
  } else if (isTimeoutOrBufferError(diffRes.reason)) {
    diffTimedOut = parsedStatus.staged > 0 || parsedStatus.unstaged > 0;
  } else if (!parsedStatus.sha && (parsedStatus.staged > 0 || parsedStatus.unstaged > 0)) {
    // Fallback for repositories with unborn HEAD (no commits yet)
    const [cachedDiff, workingDiff] = await Promise.allSettled([
      runGit(
        ['diff', '--cached', '--no-ext-diff', '--no-textconv', '--numstat'],
        normalizedCwd,
        timeoutMs,
        runner,
      ),
      runGit(
        ['diff', '--no-ext-diff', '--no-textconv', '--numstat'],
        normalizedCwd,
        timeoutMs,
        runner,
      ),
    ]);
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

  const { worktree, repoRoot, parsedRemote, parsedUpstream, isFork } =
    await resolveWorktreeAndRemotes(
      normalizedCwd,
      timeoutMs,
      runner,
      worktreeRes,
      remoteRes,
      upstreamRemoteRes,
      parsedStatus.upstreamRemote,
    );

  const dirty = parsedStatus.dirty || (insertions ?? 0) > 0 || (deletions ?? 0) > 0;

  const result: GitProbeResult = {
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
    insertions,
    deletions,
    ...(parsedRemote?.host ? { remoteHost: parsedRemote.host } : {}),
    ...(parsedRemote?.owner ? { remoteOwner: parsedRemote.owner } : {}),
    ...(parsedRemote?.repo ? { remoteRepo: parsedRemote.repo } : {}),
    ...(parsedUpstream?.host ? { upstreamHost: parsedUpstream.host } : {}),
    ...(parsedUpstream?.owner ? { upstreamOwner: parsedUpstream.owner } : {}),
    ...(parsedUpstream?.repo ? { upstreamRepo: parsedUpstream.repo } : {}),
    ...(isFork !== undefined ? { isFork } : {}),
  };

  let wroteDiskCache = false;
  if (
    !bypassCache &&
    (!shouldPersistCache || shouldPersistCache()) &&
    isFingerprintStillCurrent(normalizedCwd, currentFingerprint)
  ) {
    // Cap cache lifetime for degraded/partial probes so `cacheTtlSeconds === 0` (mtime-only)
    // never locks in an untracked-free or diff-less snapshot permanently.
    const writeTtlMs =
      usedDegradedStatus || diffTimedOut
        ? Math.min(effectiveTtlMs, DEFAULT_CACHE_TTL_MS)
        : effectiveTtlMs;
    wroteDiskCache = writeCache<CachedGitProbe>(
      'git',
      cacheKey,
      {
        isRepo: true,
        fingerprint: currentFingerprint,
        data: result,
        ...(usedDegradedStatus ? { degraded: true } : {}),
      },
      writeTtlMs,
      {
        cacheDir: options?.cacheDir,
        now: options?.now,
      },
    );
  }

  return { result, wroteDiskCache, degraded: usedDegradedStatus };
}

async function probeGitStatusInternal(
  cwd: string,
  options?: GitEnrichOptions,
): Promise<{ result: GitProbeResult | null; degraded: boolean }> {
  const normalizedCwd = typeof cwd === 'string' ? cwd.trim() : '';
  if (!normalizedCwd) {
    return { result: null, degraded: false };
  }

  const { effectiveTtlMs, bypassCache } = resolveGitCacheStrategy(options);
  const runner = options?.execGit ?? defaultRunGit;
  const cacheKey = path.resolve(normalizedCwd);
  const gitLocation = resolveGitLocation(normalizedCwd);
  const currentFingerprint = gitLocation ? buildFingerprintFromGitDir(gitLocation.gitDir) : null;

  if (!bypassCache) {
    const cached = readCache<CachedGitProbe>('git', cacheKey, effectiveTtlMs, {
      cacheDir: options?.cacheDir,
      now: options?.now,
    });
    if (cached && fingerprintsMatch(cached.fingerprint, currentFingerprint)) {
      if (cached.isRepo) {
        return { result: cached.data ?? null, degraded: cached.degraded === true };
      }
      // Self-heal poisoned negative cache entries whenever `.git` actually exists on disk.
      if (currentFingerprint === null) {
        return { result: null, degraded: false };
      }
    }
  }

  const softTimeoutMs =
    typeof options?.softTimeoutMs === 'number' &&
    Number.isFinite(options.softTimeoutMs) &&
    options.softTimeoutMs > 0
      ? Math.max(1, Math.floor(options.softTimeoutMs))
      : undefined;

  if (softTimeoutMs === undefined) {
    const timeoutMs = resolvePositiveTimeoutMs(options?.timeoutMs, DEFAULT_GIT_TIMEOUT_MS);
    const outcome = await executeGitProbe(
      normalizedCwd,
      cacheKey,
      undefined,
      gitLocation,
      currentFingerprint,
      timeoutMs,
      FALLBACK_STATUS_TIMEOUT_MS,
      effectiveTtlMs,
      bypassCache,
      runner,
      options,
    );
    return { result: outcome.result, degraded: outcome.degraded };
  }

  // Non-blocking background probes under `softTimeoutMs` never stall renders, so give large
  // repos a more generous default timeout to finish cleanly and warm the disk cache.
  const backgroundTimeoutMs = resolvePositiveTimeoutMs(
    options?.timeoutMs,
    BACKGROUND_GIT_TIMEOUT_MS,
  );

  const effectiveCacheDir = options?.cacheDir
    ? path.resolve(options.cacheDir)
    : getDefaultCacheDir();
  const softKey = `${effectiveCacheDir}::${cacheKey}`;
  if (!bypassCache) {
    const memEntry = daemonFallbackCache.get(softKey);
    const now = options?.now ?? Date.now();
    if (
      memEntry &&
      now <= memEntry.expiresAt &&
      fingerprintsMatch(memEntry.fingerprint, currentFingerprint)
    ) {
      return { result: memEntry.data, degraded: memEntry.degraded };
    }
  }

  let probePromise: Promise<InternalProbeOutcome>;
  let partialLive: PartialLiveGitData;
  if (bypassCache) {
    // Bypass-cache probes run standalone so they never suppress disk-cache warming for
    // concurrent caching callers or clobber `latestSoftProbeSeq`.
    partialLive = {};
    probePromise = executeGitProbe(
      normalizedCwd,
      cacheKey,
      softKey,
      gitLocation,
      currentFingerprint,
      backgroundTimeoutMs,
      BACKGROUND_FALLBACK_STATUS_TIMEOUT_MS,
      effectiveTtlMs,
      true,
      runner,
      options,
      partialLive,
      () => false,
    );
    probePromise.catch(() => {});
  } else {
    const existingInFlight = inFlightGitProbes.get(softKey);
    if (existingInFlight && fingerprintsMatch(existingInFlight.fingerprint, currentFingerprint)) {
      probePromise = existingInFlight.promise;
      partialLive = existingInFlight.partialLive;
    } else {
      partialLive = {};
      const probeSeq = ++softProbeSeqCounter;
      setBoundedMapEntry(latestSoftProbeSeq, softKey, probeSeq);
      const isLatestSoftProbe = (): boolean => latestSoftProbeSeq.get(softKey) === probeSeq;

      probePromise = executeGitProbe(
        normalizedCwd,
        cacheKey,
        softKey,
        gitLocation,
        currentFingerprint,
        backgroundTimeoutMs,
        BACKGROUND_FALLBACK_STATUS_TIMEOUT_MS,
        effectiveTtlMs,
        false,
        runner,
        options,
        partialLive,
        isLatestSoftProbe,
      );
      // Avoid unhandled rejection if the soft timeout wins before a background probe rejects.
      probePromise.catch(() => {});
      setBoundedMapEntry(inFlightGitProbes, softKey, {
        fingerprint: currentFingerprint,
        promise: probePromise,
        partialLive,
      });
      void probePromise.then(
        ({ result, wroteDiskCache, degraded }) => {
          if (inFlightGitProbes.get(softKey)?.promise === probePromise) {
            inFlightGitProbes.delete(softKey);
          }
          if (!isLatestSoftProbe()) {
            return;
          }
          if (wroteDiskCache) {
            daemonFallbackCache.delete(softKey);
          } else if (result && isFingerprintStillCurrent(normalizedCwd, currentFingerprint)) {
            const doneNow = options?.now ?? Date.now();
            const ttl = Math.min(effectiveTtlMs, DEFAULT_CACHE_TTL_MS);
            setBoundedMapEntry(daemonFallbackCache, softKey, {
              fingerprint: currentFingerprint,
              data: result,
              degraded,
              createdAt: doneNow,
              expiresAt: doneNow + ttl,
            });
          }
        },
        () => {
          if (inFlightGitProbes.get(softKey)?.promise === probePromise) {
            inFlightGitProbes.delete(softKey);
          }
        },
      );
    }
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeoutOutcome = new Promise<{ timedOut: true }>((resolve) => {
      timer = setTimeout(() => resolve({ timedOut: true }), softTimeoutMs);
      timer.unref?.();
    });
    const outcome = await Promise.race([
      probePromise.then((res) => ({
        timedOut: false as const,
        value: res.result,
        degraded: res.degraded,
      })),
      timeoutOutcome,
    ]);
    if (!outcome.timedOut) {
      return { result: outcome.value, degraded: outcome.degraded };
    }
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }

  return {
    result: buildZeroSubprocessFallback(
      cacheKey,
      softKey,
      gitLocation,
      currentFingerprint,
      bypassCache,
      options,
      partialLive,
    ),
    degraded: true,
  };
}

/**
 * Probe git repository metadata for `cwd` with `.git` mtime-fingerprinted disk caching and
 * optional non-blocking soft timeouts for long-lived daemons (e.g. Codex MCP).
 *
 * Checks the mtime-validated disk cache first (self-healing stale negative entries whenever
 * `.git` exists). Without `softTimeoutMs`, awaits `executeGitProbe` directly. With
 * `softTimeoutMs`, checks `daemonFallbackCache`, deduplicates concurrent cacheable probes in
 * `inFlightGitProbes` under a monotonic `latestSoftProbeSeq` sequence guard (so older probes
 * cannot overwrite newer cache state), and races the probe against `softTimeoutMs`: if the
 * soft budget expires first, returns an immediate zero-subprocess fallback (enriched with any
 * settled `partialLive` fields) while the background probe finishes and warms the cache.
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
 * directory. Skips Jujutsu (`vcs.type === 'jj'`) repositories, prefers fresh non-degraded probed
 * `branch`/`dirty` over stale AGY/Grok host payload snapshots while preserving `workspace.repoRoot`,
 * and never throws.
 */
export async function enrichGit(
  status: NormalizedStatusContext,
  options?: GitEnrichOptions,
): Promise<NormalizedStatusContext> {
  try {
    const cwd = resolveWorkspaceCwd(status.workspace);
    if (!cwd || status.vcs?.type === 'jj') {
      return status;
    }

    const { result: probed, degraded } = await probeGitStatusInternal(cwd, options);
    if (!probed) {
      return status;
    }

    const existing = status.vcs;
    const existingBranch = existing?.branch?.trim() ? existing.branch : undefined;
    const preferProbed = shouldPreferProbedVcs(status, degraded);
    return {
      ...status,
      workspace:
        !status.workspace.repoRoot && probed.repoRoot
          ? { ...status.workspace, repoRoot: probed.repoRoot }
          : status.workspace,
      vcs: {
        ...existing,
        type: existing?.type ?? 'git',
        branch: preferProbed
          ? (probed.branch ?? existingBranch)
          : (existingBranch ?? probed.branch),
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
      },
    };
  } catch {
    return status;
  }
}
