import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { NormalizedStatusContext } from '../core/types.js';
import { readCache, writeCache } from './cache.js';

const execFileAsync = promisify(execFile);

export type GitCommandRunner = (args: string[], cwd: string, timeoutMs: number) => Promise<string>;

export interface GitMtimeFingerprint {
  gitDir: string;
  headMtimeMs: number | null;
  indexMtimeMs: number | null;
  refMtimeMs?: number | null;
}

export interface GitEnrichOptions {
  timeoutMs?: number;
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
}

const DEFAULT_TIMEOUT_MS = 200;
const DEFAULT_CACHE_TTL_MS = 2000;
/**
 * Large finite TTL (~1000 years) used for `cacheTtlSeconds === 0` so entries persist
 * cleanly in JSON (`Infinity` serializes to `null`) and invalidate strictly via mtime.
 */
const MTIME_ONLY_CACHE_TTL_MS = 1000 * 365 * 24 * 60 * 60 * 1000;
const MAX_BUFFER_BYTES = 256 * 1024;
const MAX_GITDIR_FILE_BYTES = 8192;
const MAX_WALK_UP_DEPTH = 64;

function statMtimeMs(filePath: string): number | null {
  try {
    return fs.statSync(filePath).mtimeMs;
  } catch {
    return null;
  }
}

/**
 * Walk upward from `cwd` to locate the active `.git` directory without spawning git.
 * Resolves linked worktree and submodule `.git` files containing a `gitdir:` pointer.
 */
export function resolveGitDir(cwd: string): string | null {
  if (!cwd || typeof cwd !== 'string') {
    return null;
  }
  const trimmed = cwd.trim();
  if (!trimmed) {
    return null;
  }

  let current = path.resolve(trimmed);
  for (let depth = 0; depth < MAX_WALK_UP_DEPTH; depth += 1) {
    const dotGitPath = path.join(current, '.git');
    try {
      const stat = fs.statSync(dotGitPath);
      if (stat.isDirectory()) {
        return dotGitPath;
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
              return resolved;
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

function readSymbolicRefMtimeMs(gitDir: string): number | null {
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
    if (!refName || refName.includes('..') || path.isAbsolute(refName)) {
      return null;
    }

    const directMtime = statMtimeMs(path.join(gitDir, refName));
    if (directMtime !== null) {
      return directMtime;
    }

    const commonDirFile = path.join(gitDir, 'commondir');
    try {
      const relCommon = fs.readFileSync(commonDirFile, 'utf8').trim();
      if (relCommon) {
        const commonDir = path.isAbsolute(relCommon)
          ? path.normalize(relCommon)
          : path.resolve(gitDir, relCommon);
        return statMtimeMs(path.join(commonDir, refName));
      }
    } catch {
      // not a linked worktree
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Snapshot the filesystem mtimes of `.git/HEAD`, `.git/index`, and (when symbolic) the
 * active branch ref file for zero-subprocess git cache invalidation.
 */
export function readGitMtimeFingerprint(cwd: string): GitMtimeFingerprint | null {
  const gitDir = resolveGitDir(cwd);
  if (!gitDir) {
    return null;
  }
  return {
    gitDir,
    headMtimeMs: statMtimeMs(path.join(gitDir, 'HEAD')),
    indexMtimeMs: statMtimeMs(path.join(gitDir, 'index')),
    refMtimeMs: readSymbolicRefMtimeMs(gitDir),
  };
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
      LC_ALL: 'C',
    },
  });
  return stdout;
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

export async function probeGitStatus(
  cwd: string,
  options?: GitEnrichOptions,
): Promise<GitProbeResult | null> {
  if (!cwd) {
    return null;
  }

  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const { effectiveTtlMs, bypassCache } = resolveGitCacheStrategy(options);
  const runner = options?.execGit ?? defaultRunGit;
  const cacheKey = path.resolve(cwd);
  const currentFingerprint = readGitMtimeFingerprint(cwd);

  if (!bypassCache) {
    const cached = readCache<CachedGitProbe>('git', cacheKey, effectiveTtlMs, {
      cacheDir: options?.cacheDir,
      now: options?.now,
    });
    if (cached && fingerprintsMatch(cached.fingerprint, currentFingerprint)) {
      return cached.isRepo ? (cached.data ?? null) : null;
    }
  }

  const [statusRes, diffRes, worktreeRes, remoteRes, upstreamRemoteRes] = await Promise.allSettled([
    runGit(['status', '--porcelain=v2', '--branch'], cwd, timeoutMs, runner),
    runGit(['diff', '--numstat', 'HEAD'], cwd, timeoutMs, runner),
    runGit(
      ['rev-parse', '--git-dir', '--git-common-dir', '--show-toplevel'],
      cwd,
      timeoutMs,
      runner,
    ),
    runGit(['remote', 'get-url', 'origin'], cwd, timeoutMs, runner),
    runGit(['remote', 'get-url', 'upstream'], cwd, timeoutMs, runner),
  ]);

  if (statusRes.status !== 'fulfilled') {
    if (!bypassCache) {
      writeCache<CachedGitProbe>(
        'git',
        cacheKey,
        { isRepo: false, fingerprint: currentFingerprint },
        effectiveTtlMs,
        {
          cacheDir: options?.cacheDir,
          now: options?.now,
        },
      );
    }
    return null;
  }

  const parsedStatus = parsePorcelainV2Status(statusRes.value);
  let insertions: number | undefined;
  let deletions: number | undefined;

  if (diffRes.status === 'fulfilled') {
    const diffStat = parseNumstat(diffRes.value);
    insertions = diffStat.insertions;
    deletions = diffStat.deletions;
  } else if (parsedStatus.staged > 0 || parsedStatus.unstaged > 0) {
    // Fallback for repositories with unborn HEAD (no commits yet)
    const [cachedDiff, workingDiff] = await Promise.allSettled([
      runGit(['diff', '--cached', '--numstat'], cwd, timeoutMs, runner),
      runGit(['diff', '--numstat'], cwd, timeoutMs, runner),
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

  const { worktree, repoRoot } =
    worktreeRes.status === 'fulfilled' ? parseRevParseOutput(worktreeRes.value, cwd) : {};
  const parsedOrigin = remoteRes.status === 'fulfilled' ? parseGitRemoteUrl(remoteRes.value) : null;
  const parsedUpstream =
    upstreamRemoteRes.status === 'fulfilled' ? parseGitRemoteUrl(upstreamRemoteRes.value) : null;

  let parsedRemote = parsedOrigin;
  // Fall back to the active branch's tracked upstream remote when `origin` does not exist.
  if (!parsedRemote && parsedStatus.upstreamRemote && parsedStatus.upstreamRemote !== 'origin') {
    if (parsedStatus.upstreamRemote === 'upstream') {
      parsedRemote = parsedUpstream;
    } else {
      try {
        const trackedUrl = await runGit(
          ['remote', 'get-url', '--', parsedStatus.upstreamRemote],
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

  const result: GitProbeResult = {
    branch: parsedStatus.branch,
    ...(parsedStatus.sha ? { sha: parsedStatus.sha } : {}),
    worktree,
    ...(repoRoot ? { repoRoot } : {}),
    dirty: parsedStatus.dirty,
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

  if (!bypassCache) {
    writeCache<CachedGitProbe>(
      'git',
      cacheKey,
      { isRepo: true, fingerprint: currentFingerprint, data: result },
      effectiveTtlMs,
      {
        cacheDir: options?.cacheDir,
        now: options?.now,
      },
    );
  }

  return result;
}

export async function enrichGit(
  status: NormalizedStatusContext,
  options?: GitEnrichOptions,
): Promise<NormalizedStatusContext> {
  try {
    if (!status.workspace.cwd || status.vcs?.type === 'jj') {
      return status;
    }

    const probed = await probeGitStatus(status.workspace.cwd, options);
    if (!probed) {
      return status;
    }

    const existing = status.vcs;
    return {
      ...status,
      workspace:
        !status.workspace.repoRoot && probed.repoRoot
          ? { ...status.workspace, repoRoot: probed.repoRoot }
          : status.workspace,
      vcs: {
        ...existing,
        type: existing?.type ?? 'git',
        branch: existing?.branch ?? probed.branch,
        sha: existing?.sha ?? probed.sha,
        worktree: existing?.worktree ?? probed.worktree,
        dirty: existing?.dirty ?? probed.dirty,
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
