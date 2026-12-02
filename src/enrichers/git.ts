import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import type { NormalizedStatusContext } from '../core/types.js';
import { readCache, writeCache } from './cache.js';

const execFileAsync = promisify(execFile);

export interface GitEnrichOptions {
  timeoutMs?: number;
  cacheTtlMs?: number;
  cacheDir?: string;
  now?: number;
}

export interface GitProbeResult {
  branch?: string;
  sha?: string;
  worktree?: string;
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
  data?: GitProbeResult;
}

const DEFAULT_TIMEOUT_MS = 200;
const DEFAULT_CACHE_TTL_MS = 2000;
const MAX_BUFFER_BYTES = 256 * 1024;

async function runGit(args: string[], cwd: string, timeoutMs: number): Promise<string> {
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

function parseWorktreeName(revParseStdout: string, cwd: string): string | undefined {
  const lines = revParseStdout
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length < 2) {
    return undefined;
  }
  const gitDir = path.resolve(cwd, lines[0]);
  const commonDir = path.resolve(cwd, lines[1]);
  if (gitDir === commonDir) {
    return undefined;
  }
  const toplevel = lines[2] ? path.resolve(cwd, lines[2]) : undefined;
  if (toplevel) {
    return path.basename(toplevel);
  }
  return path.basename(gitDir);
}

export async function probeGitStatus(
  cwd: string,
  options?: GitEnrichOptions,
): Promise<GitProbeResult | null> {
  if (!cwd) {
    return null;
  }

  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const cacheTtlMs = options?.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  const cacheKey = path.resolve(cwd);

  const cached = readCache<CachedGitProbe>('git', cacheKey, cacheTtlMs, {
    cacheDir: options?.cacheDir,
    now: options?.now,
  });
  if (cached) {
    return cached.isRepo ? (cached.data ?? null) : null;
  }

  const [statusRes, diffRes, worktreeRes, remoteRes] = await Promise.allSettled([
    runGit(['status', '--porcelain=v2', '--branch'], cwd, timeoutMs),
    runGit(['diff', '--numstat', 'HEAD'], cwd, timeoutMs),
    runGit(['rev-parse', '--git-dir', '--git-common-dir', '--show-toplevel'], cwd, timeoutMs),
    runGit(['remote', 'get-url', 'origin'], cwd, timeoutMs),
  ]);

  if (statusRes.status !== 'fulfilled') {
    writeCache<CachedGitProbe>('git', cacheKey, { isRepo: false }, cacheTtlMs, {
      cacheDir: options?.cacheDir,
      now: options?.now,
    });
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
      runGit(['diff', '--cached', '--numstat'], cwd, timeoutMs),
      runGit(['diff', '--numstat'], cwd, timeoutMs),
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

  const worktree =
    worktreeRes.status === 'fulfilled' ? parseWorktreeName(worktreeRes.value, cwd) : undefined;
  let parsedRemote = remoteRes.status === 'fulfilled' ? parseGitRemoteUrl(remoteRes.value) : null;
  // Fall back to the active branch's tracked upstream remote when `origin` does not exist.
  if (!parsedRemote && parsedStatus.upstreamRemote && parsedStatus.upstreamRemote !== 'origin') {
    try {
      const upstreamUrl = await runGit(
        ['remote', 'get-url', '--', parsedStatus.upstreamRemote],
        cwd,
        timeoutMs,
      );
      parsedRemote = parseGitRemoteUrl(upstreamUrl);
    } catch {
      // ignore missing upstream remote
    }
  }

  const result: GitProbeResult = {
    branch: parsedStatus.branch,
    ...(parsedStatus.sha ? { sha: parsedStatus.sha } : {}),
    worktree,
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
  };

  writeCache<CachedGitProbe>('git', cacheKey, { isRepo: true, data: result }, cacheTtlMs, {
    cacheDir: options?.cacheDir,
    now: options?.now,
  });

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
      },
    };
  } catch {
    return status;
  }
}
