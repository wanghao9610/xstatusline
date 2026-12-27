import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expandHome } from '../config/defaults.js';
import type { HarnessId, NormalizedStatusContext, ProjectCostInfo } from '../core/types.js';
import { getDefaultCacheDir, hashCacheKey, isSecureCacheDir } from './cache.js';
import { acquireProcLock, releaseProcLock } from '../utils/proc-lock.js';

export const PROJECT_COST_SUBDIR = 'project-cost';
const MAX_WALK_UP_DEPTH = 32;
const MAX_GITDIR_FILE_BYTES = 4 * 1024;
const MAX_LEDGER_FILE_BYTES = 4 * 1024 * 1024;
/** Time spent parsing Pi transcripts per refresh; the next refresh continues where this one stopped. */
const PI_SCAN_BUDGET_MS = 150;
const LEDGER_LOCK_WAIT_MS = 250;
const LEDGER_LOCK_RETRY_MS = 4;
const LEDGER_FILE_PATTERN = /^project-[A-Za-z0-9_-]+\.json$/;
const MAX_PI_SESSION_FILE_BYTES = 32 * 1024 * 1024;
const DEFAULT_MAX_SESSIONS_PER_PROJECT = 2000;
const COST_CHANGE_EPSILON = 1e-9;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export interface KnownVcsRootHint {
  repoRoot: string;
  vcsType?: 'git' | 'jj' | 'hg';
  isWorktree?: boolean;
}

export interface ProjectCostEnrichOptions {
  /** Optional isolated cache directory (primarily for tests). */
  cacheDir?: string;
  /** Optional environment override for default cache dir resolution. */
  env?: NodeJS.ProcessEnv;
  /** Deterministic epoch ms timestamp. */
  now?: number;
  /**
   * When `false`, record the active session's positive cost into the project ledger without
   * mutating `status.cost.project`. Defaults to `true`.
   */
  hydrate?: boolean;
  /** Override per-project active session cap before archival rollup (primarily for tests). */
  maxSessions?: number;
  /** Optional VCS repository root hint already resolved by `enrichVcs`. */
  knownVcsRoot?: KnownVcsRootHint;
}

interface ProjectCostSessionEntry {
  harness: string;
  costUsd: number;
  estimated?: boolean;
  updatedAt: number;
  /** Ledger file of the project this session was first recorded in; its cost is counted there. */
  home?: string;
}

interface ArchivedHarnessSummary {
  totalUsd: number;
  sessionCount: number;
  estimated?: boolean;
}

interface PiSessionFileCacheEntry {
  size: number;
  mtimeMs: number;
  sessionId: string;
  costUsd: number;
  estimated?: boolean;
}

interface ProjectCostLedger {
  version: 1;
  archivedTotalUsd?: number;
  archivedSessionCount?: number;
  archivedEstimated?: boolean;
  archivedByHarness?: Record<string, ArchivedHarnessSummary>;
  sessions: Record<string, ProjectCostSessionEntry>;
  piFiles?: Record<string, PiSessionFileCacheEntry>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSafeKey(key: string): boolean {
  return key.length > 0 && !FORBIDDEN_KEYS.has(key);
}

function round6(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function stripTrailingSeparators(filePath: string): string {
  const root = path.parse(filePath).root;
  let result = filePath;
  while (result.length > root.length && (result.endsWith('/') || result.endsWith('\\'))) {
    result = result.slice(0, -1);
  }
  return result;
}

function canonicalizePath(rawPath: string): string {
  const resolved = path.resolve(rawPath);
  try {
    return stripTrailingSeparators(fs.realpathSync(resolved));
  } catch {
    return stripTrailingSeparators(resolved);
  }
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

function isDirectory(target: string): boolean {
  try {
    return fs.statSync(target).isDirectory();
  } catch {
    return false;
  }
}

/** Read a small pointer file (`.git`, `.jj/repo`). Returns `null` for directories and big files. */
function readPointerFile(filePath: string): string | null {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_GITDIR_FILE_BYTES) {
      return null;
    }
    return fs.readFileSync(filePath, 'utf8').trim() || null;
  } catch {
    return null;
  }
}

/** Resolve the git directory a `.git` file in `dir` points to. */
function readGitDirPointer(dir: string): string | null {
  const match = /^gitdir:\s*(.+)$/im.exec(readPointerFile(path.join(dir, '.git')) ?? '');
  const target = match?.[1]?.trim();
  if (!target) {
    return null;
  }
  const gitDir = path.resolve(dir, target);
  return isDirectory(gitDir) ? gitDir : null;
}

/** Project root when `dir` itself is a git checkout, unifying every worktree of a repository. */
function gitProjectRootAt(dir: string): string | null {
  if (isDirectory(path.join(dir, '.git'))) {
    return dir;
  }
  const gitDir = readGitDirPointer(dir);
  if (!gitDir) {
    return null;
  }
  const commonDir = resolveCommonGitDir(gitDir);
  if (!commonDir || !isDirectory(commonDir)) {
    return dir;
  }
  const parent = path.dirname(commonDir);
  if (path.basename(commonDir) === '.git') {
    return parent;
  }
  // Bare repository: use the folder whose `.git` file points to it, else the repository itself.
  const parentGitDir = readGitDirPointer(parent);
  return parentGitDir && canonicalizePath(parentGitDir) === canonicalizePath(commonDir)
    ? parent
    : commonDir;
}

/** Project root when `dir` itself is a jj workspace. Added workspaces map to the main one. */
function jjProjectRootAt(dir: string): string | null {
  const dotJj = path.join(dir, '.jj');
  if (!isDirectory(dotJj)) {
    return null;
  }
  // In added workspaces `.jj/repo` is a file with the path of the main workspace's `.jj/repo`.
  const pointer = readPointerFile(path.join(dotJj, 'repo'));
  if (pointer) {
    const repoDir = path.resolve(dotJj, pointer);
    const mainDotJj = path.dirname(repoDir);
    if (path.basename(mainDotJj) === '.jj' && isDirectory(repoDir)) {
      return path.dirname(mainDotJj);
    }
  }
  return dir;
}

/** Walk up to the nearest git or jj checkout, so a repository nested in another keeps its own. */
function findVcsProjectRoot(startDir: string): string | null {
  let current = startDir;
  for (let depth = 0; depth < MAX_WALK_UP_DEPTH; depth += 1) {
    const jjRoot = jjProjectRootAt(current);
    const root = jjRoot && jjRoot !== current ? jjRoot : (gitProjectRootAt(current) ?? jjRoot);
    if (root) {
      return root;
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
 * Resolve a canonical project root path from `status.workspace` with zero subprocesses.
 *
 * - Uses `projectDir` -> `cwd` -> `repoRoot`. The launch directory comes first because `cwd` moves
 *   during a session, and `repoRoot` may be filled in from `cwd` only when a VCS widget is active.
 * - Prefers the nearest VCS root (`.jj` or `.git`) of the first path that exists on disk, unifying
 *   git worktrees (including those of bare repositories) and jj workspaces.
 * - Normalizes via `realpathSync` (when present on disk) and strips trailing separators.
 */
export function resolveProjectRoot(workspace: {
  cwd?: string;
  projectDir?: string;
  repoRoot?: string;
}): string | null {
  const candidates = [workspace.projectDir, workspace.cwd, workspace.repoRoot]
    .map((v) => (typeof v === 'string' ? v.trim() : ''))
    .filter((v) => v.length > 0);
  if (candidates.length === 0) {
    return null;
  }

  for (const candidate of candidates) {
    const resolved = path.resolve(candidate);
    try {
      if (!fs.statSync(resolved).isDirectory()) {
        continue;
      }
    } catch {
      continue;
    }

    const root =
      findVcsProjectRoot(resolved) ?? findVcsProjectRoot(canonicalizePath(resolved)) ?? resolved;
    return canonicalizePath(root);
  }

  return canonicalizePath(candidates[0]!);
}

/**
 * Expose the resolved per-project cost ledger file path (`<cacheDir>/project-cost/project-<hash>.json`).
 */
export function getProjectCostFilePath(
  projectRoot: string,
  options?: Pick<ProjectCostEnrichOptions, 'cacheDir' | 'env'>,
): string {
  const baseDir =
    options?.cacheDir && options.cacheDir.trim().length > 0
      ? path.resolve(options.cacheDir.trim())
      : getDefaultCacheDir(options?.env ?? process.env);
  const canonical = canonicalizePath(projectRoot);
  return path.join(baseDir, PROJECT_COST_SUBDIR, `project-${hashCacheKey(canonical)}.json`);
}

function getProjectCostFilePathForCanonical(
  canonicalProjectRoot: string,
  options?: Pick<ProjectCostEnrichOptions, 'cacheDir' | 'env'>,
): string {
  const baseDir =
    options?.cacheDir && options.cacheDir.trim().length > 0
      ? path.resolve(options.cacheDir.trim())
      : getDefaultCacheDir(options?.env ?? process.env);
  return path.join(
    baseDir,
    PROJECT_COST_SUBDIR,
    `project-${hashCacheKey(canonicalProjectRoot)}.json`,
  );
}

function isSameOrSubpath(child: string, parent: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

async function canonicalizePathAsync(rawPath: string): Promise<string> {
  const resolved = path.resolve(rawPath);
  try {
    return stripTrailingSeparators(await fs.promises.realpath(resolved));
  } catch {
    return stripTrailingSeparators(resolved);
  }
}

async function isDirectoryAsync(target: string): Promise<boolean> {
  try {
    return (await fs.promises.stat(target)).isDirectory();
  } catch {
    return false;
  }
}

async function readPointerFileAsync(filePath: string): Promise<string | null> {
  try {
    const stat = await fs.promises.stat(filePath);
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_GITDIR_FILE_BYTES) {
      return null;
    }
    return (await fs.promises.readFile(filePath, 'utf8')).trim() || null;
  } catch {
    return null;
  }
}

async function resolveCommonGitDirAsync(gitDir: string): Promise<string | null> {
  const relCommon = await readPointerFileAsync(path.join(gitDir, 'commondir'));
  if (!relCommon) {
    return null;
  }
  return path.isAbsolute(relCommon) ? path.normalize(relCommon) : path.resolve(gitDir, relCommon);
}

async function readGitDirPointerAsync(dir: string): Promise<string | null> {
  const match = /^gitdir:\s*(.+)$/im.exec(
    (await readPointerFileAsync(path.join(dir, '.git'))) ?? '',
  );
  const target = match?.[1]?.trim();
  if (!target) {
    return null;
  }
  const gitDir = path.resolve(dir, target);
  return (await isDirectoryAsync(gitDir)) ? gitDir : null;
}

async function gitProjectRootAtAsync(dir: string): Promise<string | null> {
  if (await isDirectoryAsync(path.join(dir, '.git'))) {
    return dir;
  }
  const gitDir = await readGitDirPointerAsync(dir);
  if (!gitDir) {
    return null;
  }
  const commonDir = await resolveCommonGitDirAsync(gitDir);
  if (!commonDir || !(await isDirectoryAsync(commonDir))) {
    return dir;
  }
  const parent = path.dirname(commonDir);
  if (path.basename(commonDir) === '.git') {
    return parent;
  }
  const parentGitDir = await readGitDirPointerAsync(parent);
  if (!parentGitDir) {
    return commonDir;
  }
  const [canonicalParentGitDir, canonicalCommonDir] = await Promise.all([
    canonicalizePathAsync(parentGitDir),
    canonicalizePathAsync(commonDir),
  ]);
  return canonicalParentGitDir === canonicalCommonDir ? parent : commonDir;
}

async function jjProjectRootAtAsync(dir: string): Promise<string | null> {
  const dotJj = path.join(dir, '.jj');
  if (!(await isDirectoryAsync(dotJj))) {
    return null;
  }
  const pointer = await readPointerFileAsync(path.join(dotJj, 'repo'));
  if (pointer) {
    const repoDir = path.resolve(dotJj, pointer);
    const mainDotJj = path.dirname(repoDir);
    if (path.basename(mainDotJj) === '.jj' && (await isDirectoryAsync(repoDir))) {
      return path.dirname(mainDotJj);
    }
  }
  return dir;
}

async function findVcsProjectRootAsync(startDir: string): Promise<string | null> {
  let current = startDir;
  for (let depth = 0; depth < MAX_WALK_UP_DEPTH; depth += 1) {
    const [jjRoot, gitRoot] = await Promise.all([
      jjProjectRootAtAsync(current),
      gitProjectRootAtAsync(current),
    ]);
    const root = jjRoot && jjRoot !== current ? jjRoot : (gitRoot ?? jjRoot);
    if (root) {
      return root;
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
 * Async variant of `resolveProjectRoot` that uses `fs.promises.*` and reuses an already
 * resolved `knownVcsRoot` hint from `enrichVcs` whenever safe to avoid redundant directory walks.
 */
export async function resolveProjectRootAsync(
  workspace: {
    cwd?: string;
    projectDir?: string;
    repoRoot?: string;
  },
  options?: { knownVcsRoot?: KnownVcsRootHint },
): Promise<string | null> {
  const hint = options?.knownVcsRoot;
  const hintRepoRoot = typeof hint?.repoRoot === 'string' ? hint.repoRoot.trim() : '';
  const projectDir = typeof workspace.projectDir === 'string' ? workspace.projectDir.trim() : '';
  const cwd = typeof workspace.cwd === 'string' ? workspace.cwd.trim() : '';

  if (hintRepoRoot) {
    const resolvedHint = path.resolve(hintRepoRoot);
    let canReuse =
      !projectDir ||
      path.resolve(projectDir) === resolvedHint ||
      (cwd.length > 0 &&
        isSameOrSubpath(cwd, projectDir) &&
        isSameOrSubpath(projectDir, resolvedHint));

    // Handle macOS /var <-> /private/var or symlinked workspace prefixes without walking parents.
    if (!canReuse && projectDir) {
      const [realProjectDir, realCwd, realHint] = await Promise.all([
        canonicalizePathAsync(projectDir),
        cwd.length > 0 ? canonicalizePathAsync(cwd) : Promise.resolve(''),
        canonicalizePathAsync(resolvedHint),
      ]);
      canReuse =
        realProjectDir === realHint ||
        (realCwd.length > 0 &&
          isSameOrSubpath(realCwd, realProjectDir) &&
          isSameOrSubpath(realProjectDir, realHint));
    }

    if (canReuse) {
      if (hint?.vcsType === 'git' && !hint.isWorktree) {
        return stripTrailingSeparators(resolvedHint);
      }
      if (hint?.vcsType === 'git') {
        const root = await gitProjectRootAtAsync(hintRepoRoot);
        return canonicalizePathAsync(root ?? hintRepoRoot);
      }
      if (hint?.vcsType === 'jj') {
        const root = await jjProjectRootAtAsync(hintRepoRoot);
        return canonicalizePathAsync(root ?? hintRepoRoot);
      }
    }
  }

  const candidates = [workspace.projectDir, workspace.cwd, workspace.repoRoot]
    .map((v) => (typeof v === 'string' ? v.trim() : ''))
    .filter((v) => v.length > 0);
  if (candidates.length === 0) {
    return null;
  }

  for (const candidate of candidates) {
    const resolved = path.resolve(candidate);
    if (!(await isDirectoryAsync(resolved))) {
      continue;
    }

    const directRoot = await findVcsProjectRootAsync(resolved);
    if (directRoot) {
      return canonicalizePathAsync(directRoot);
    }
    const canonical = await canonicalizePathAsync(resolved);
    const realRoot = canonical !== resolved ? await findVcsProjectRootAsync(canonical) : null;
    return canonicalizePathAsync(realRoot ?? resolved);
  }

  return canonicalizePathAsync(candidates[0]!);
}

function resolveSessionKey(status: NormalizedStatusContext): string | undefined {
  const sessionId = status.session.id?.trim();
  if (sessionId) {
    const key = `${status.harness.id}:${sessionId}`;
    return isSafeKey(key) ? key : `${status.harness.id}:h:${hashCacheKey(sessionId)}`;
  }
  const transcriptPath = status.session.transcriptPath?.trim();
  if (transcriptPath) {
    return `${status.harness.id}:transcript:${hashCacheKey(path.resolve(transcriptPath))}`;
  }
  return undefined;
}

function createEmptyLedger(): ProjectCostLedger {
  return {
    version: 1,
    sessions: {},
  };
}

interface LedgerRead {
  ledger: ProjectCostLedger;
  /**
   * - `ok`: read, or not created yet.
   * - `corrupt`: not valid ledger JSON. The file must be set aside before writing a new one.
   * - `blocked`: exists but cannot be read safely now. Never overwrite it.
   */
  state: 'ok' | 'corrupt' | 'blocked';
}

function readLedger(filePath: string): LedgerRead {
  const empty = (state: LedgerRead['state']): LedgerRead => ({
    ledger: createEmptyLedger(),
    state,
  });

  let raw: string;
  try {
    const stat = fs.lstatSync(filePath);
    if (
      !stat.isFile() ||
      stat.size > MAX_LEDGER_FILE_BYTES ||
      !isSecureCacheDir(path.dirname(filePath), { requirePrivateMode: false })
    ) {
      return empty('blocked');
    }
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    return empty(isRecord(err) && err.code === 'ENOENT' ? 'ok' : 'blocked');
  }
  if (!raw.trim()) {
    return empty('ok');
  }

  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) {
      return empty('corrupt');
    }
    if (typeof parsed.version === 'number' && parsed.version > 1) {
      return empty('blocked');
    }

    const sessions: Record<string, ProjectCostSessionEntry> = {};
    if (isRecord(parsed.sessions)) {
      for (const [key, rawEntry] of Object.entries(parsed.sessions)) {
        if (!isSafeKey(key) || !isRecord(rawEntry)) {
          continue;
        }
        const harness = typeof rawEntry.harness === 'string' ? rawEntry.harness.trim() : '';
        const costUsd = typeof rawEntry.costUsd === 'number' ? rawEntry.costUsd : Number.NaN;
        const updatedAt = typeof rawEntry.updatedAt === 'number' ? rawEntry.updatedAt : 0;
        const home =
          typeof rawEntry.home === 'string' && LEDGER_FILE_PATTERN.test(rawEntry.home)
            ? rawEntry.home
            : undefined;
        if (!harness || !Number.isFinite(costUsd) || (costUsd <= 0 && !home)) {
          continue;
        }
        sessions[key] = {
          harness,
          costUsd: home ? 0 : costUsd,
          ...(rawEntry.estimated === true ? { estimated: true } : {}),
          updatedAt: Number.isFinite(updatedAt) && updatedAt >= 0 ? updatedAt : 0,
          ...(home ? { home } : {}),
        };
      }
    }

    const archivedTotalUsd =
      typeof parsed.archivedTotalUsd === 'number' &&
      Number.isFinite(parsed.archivedTotalUsd) &&
      parsed.archivedTotalUsd > 0
        ? parsed.archivedTotalUsd
        : undefined;
    const archivedSessionCount =
      typeof parsed.archivedSessionCount === 'number' &&
      Number.isFinite(parsed.archivedSessionCount) &&
      parsed.archivedSessionCount > 0
        ? Math.floor(parsed.archivedSessionCount)
        : undefined;
    const archivedEstimated = parsed.archivedEstimated === true ? true : undefined;

    let archivedByHarness: Record<string, ArchivedHarnessSummary> | undefined;
    if (isRecord(parsed.archivedByHarness)) {
      const cleaned: Record<string, ArchivedHarnessSummary> = {};
      for (const [harnessKey, rawSummary] of Object.entries(parsed.archivedByHarness)) {
        if (!isSafeKey(harnessKey) || !isRecord(rawSummary)) {
          continue;
        }
        const totalUsd = typeof rawSummary.totalUsd === 'number' ? rawSummary.totalUsd : Number.NaN;
        const sessionCount =
          typeof rawSummary.sessionCount === 'number' ? rawSummary.sessionCount : Number.NaN;
        if (
          !Number.isFinite(totalUsd) ||
          totalUsd <= 0 ||
          !Number.isFinite(sessionCount) ||
          sessionCount <= 0
        ) {
          continue;
        }
        cleaned[harnessKey] = {
          totalUsd,
          sessionCount: Math.floor(sessionCount),
          ...(rawSummary.estimated === true ? { estimated: true } : {}),
        };
      }
      if (Object.keys(cleaned).length > 0) {
        archivedByHarness = cleaned;
      }
    }

    let piFiles: Record<string, PiSessionFileCacheEntry> | undefined;
    if (isRecord(parsed.piFiles)) {
      const cleaned: Record<string, PiSessionFileCacheEntry> = {};
      for (const [fileKey, rawFile] of Object.entries(parsed.piFiles)) {
        if (!isSafeKey(fileKey) || !isRecord(rawFile)) {
          continue;
        }
        const size = typeof rawFile.size === 'number' ? rawFile.size : Number.NaN;
        const mtimeMs = typeof rawFile.mtimeMs === 'number' ? rawFile.mtimeMs : Number.NaN;
        const sessionId = typeof rawFile.sessionId === 'string' ? rawFile.sessionId.trim() : '';
        const costUsd = typeof rawFile.costUsd === 'number' ? rawFile.costUsd : Number.NaN;
        if (
          !sessionId ||
          !Number.isFinite(size) ||
          size < 0 ||
          !Number.isFinite(mtimeMs) ||
          mtimeMs < 0 ||
          !Number.isFinite(costUsd) ||
          costUsd < 0
        ) {
          continue;
        }
        cleaned[fileKey] = {
          size,
          mtimeMs,
          sessionId,
          costUsd,
          ...(rawFile.estimated === true ? { estimated: true } : {}),
        };
      }
      if (Object.keys(cleaned).length > 0) {
        piFiles = cleaned;
      }
    }

    return {
      state: 'ok',
      ledger: {
        version: 1,
        ...(archivedTotalUsd !== undefined ? { archivedTotalUsd } : {}),
        ...(archivedSessionCount !== undefined ? { archivedSessionCount } : {}),
        ...(archivedEstimated ? { archivedEstimated: true } : {}),
        ...(archivedByHarness ? { archivedByHarness } : {}),
        ...(piFiles ? { piFiles } : {}),
        sessions,
      },
    };
  } catch {
    return empty('corrupt');
  }
}

function writeLedgerAtomic(filePath: string, ledger: ProjectCostLedger): void {
  const dir = path.dirname(filePath);
  const rand = crypto.randomBytes(6).toString('hex');
  const tmpPath = path.join(dir, `.project-cost.${process.pid}.${rand}.tmp`);

  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') {
      try {
        const dirStat = fs.lstatSync(dir);
        if (dirStat.isDirectory() && !dirStat.isSymbolicLink() && (dirStat.mode & 0o077) !== 0) {
          fs.chmodSync(dir, 0o700);
        }
      } catch {
        // Ignore chmod errors on filesystems without POSIX permissions.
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
      // Target file does not exist yet.
    }

    fs.writeFileSync(tmpPath, JSON.stringify(ledger), {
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
      // Ignore cleanup failures.
    }
  }
}

function compactLedgerIfNeeded(ledger: ProjectCostLedger, maxSessions: number): boolean {
  const entries = Object.entries(ledger.sessions);
  if (entries.length <= maxSessions) {
    return false;
  }

  entries.sort((a, b) => a[1].updatedAt - b[1].updatedAt);
  const overflowCount = entries.length - maxSessions;
  let archivedTotalUsd = ledger.archivedTotalUsd ?? 0;
  let archivedSessionCount = ledger.archivedSessionCount ?? 0;
  let archivedEstimated = ledger.archivedEstimated === true;
  const archivedByHarness: Record<string, ArchivedHarnessSummary> = {
    ...(ledger.archivedByHarness ?? {}),
  };

  for (let i = 0; i < overflowCount; i += 1) {
    const [key, entry] = entries[i]!;
    delete ledger.sessions[key];
    if (entry.home) {
      continue;
    }
    archivedTotalUsd = round6(archivedTotalUsd + entry.costUsd);
    archivedSessionCount += 1;
    if (entry.estimated === true) {
      archivedEstimated = true;
    }
    if (isSafeKey(entry.harness)) {
      const prevHarness = archivedByHarness[entry.harness];
      archivedByHarness[entry.harness] = {
        totalUsd: round6((prevHarness?.totalUsd ?? 0) + entry.costUsd),
        sessionCount: (prevHarness?.sessionCount ?? 0) + 1,
        ...(prevHarness?.estimated === true || entry.estimated === true ? { estimated: true } : {}),
      };
    }
  }

  ledger.archivedTotalUsd = archivedTotalUsd;
  ledger.archivedSessionCount = archivedSessionCount;
  if (archivedEstimated) {
    ledger.archivedEstimated = true;
  }
  if (Object.keys(archivedByHarness).length > 0) {
    ledger.archivedByHarness = archivedByHarness;
  }
  return true;
}

function summarizeLedger(
  ledger: ProjectCostLedger,
  activeHarness: HarnessId,
  ephemeralSession?: { costUsd: number; estimated: boolean },
): ProjectCostInfo {
  let totalUsd = ledger.archivedTotalUsd ?? 0;
  let sessionCount = ledger.archivedSessionCount ?? 0;
  let estimated = ledger.archivedEstimated === true;

  const archivedHarness =
    isSafeKey(activeHarness) && ledger.archivedByHarness
      ? ledger.archivedByHarness[activeHarness]
      : undefined;
  let harnessTotalUsd = archivedHarness?.totalUsd ?? 0;
  let harnessSessionCount = archivedHarness?.sessionCount ?? 0;
  let harnessEstimated = archivedHarness?.estimated === true;

  for (const entry of Object.values(ledger.sessions)) {
    if (!Number.isFinite(entry.costUsd) || entry.costUsd <= 0) {
      continue;
    }
    totalUsd += entry.costUsd;
    sessionCount += 1;
    if (entry.estimated === true) {
      estimated = true;
    }
    if (entry.harness === activeHarness) {
      harnessTotalUsd += entry.costUsd;
      harnessSessionCount += 1;
      if (entry.estimated === true) {
        harnessEstimated = true;
      }
    }
  }

  if (ephemeralSession && ephemeralSession.costUsd > 0) {
    totalUsd += ephemeralSession.costUsd;
    sessionCount += 1;
    if (ephemeralSession.estimated) {
      estimated = true;
    }
    harnessTotalUsd += ephemeralSession.costUsd;
    harnessSessionCount += 1;
    if (ephemeralSession.estimated) {
      harnessEstimated = true;
    }
  }

  return {
    totalUsd: round6(totalUsd),
    sessionCount,
    harnessTotalUsd: round6(harnessTotalUsd),
    harnessSessionCount,
    ...(estimated ? { estimated: true } : {}),
    ...(harnessEstimated ? { harnessEstimated: true } : {}),
  };
}

function resolveHomeDir(env?: NodeJS.ProcessEnv): string {
  const effectiveEnv = env ?? process.env;
  const envHome = effectiveEnv.HOME?.trim() || effectiveEnv.USERPROFILE?.trim();
  return envHome ? path.resolve(envHome) : path.resolve(os.homedir());
}

function resolvePiAgentDir(env?: NodeJS.ProcessEnv): string {
  const effectiveEnv = env ?? process.env;
  const homeDir = resolveHomeDir(effectiveEnv);
  const rawOverride = effectiveEnv.PI_CODING_AGENT_DIR?.trim();
  if (rawOverride) {
    return path.resolve(expandHome(rawOverride, homeDir));
  }
  return path.join(homeDir, '.pi', 'agent');
}

function encodePiSessionDirName(dirPath: string): string {
  return `--${dirPath.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`;
}

function scanPiSessionFile(
  filePath: string,
  fallbackId: string,
  projectRoot: string,
): { sessionId: string; costUsd: number; estimated: boolean } | null {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    let sessionId = fallbackId;
    let createdAt = Number.NaN;
    let total = 0;
    let estimated = false;

    const addUsage = (usage: unknown): void => {
      if (!isRecord(usage)) {
        return;
      }
      const cost = isRecord(usage.cost) ? usage.cost : undefined;
      if (cost && typeof cost.total === 'number' && Number.isFinite(cost.total) && cost.total > 0) {
        total += cost.total;
        if (cost.totalFromProvider !== true) {
          estimated = true;
        }
      }
    };

    const lines = raw.split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!;
      if (!line) {
        continue;
      }
      if (i > 0 && !line.includes('"cost"')) {
        continue;
      }
      let entry: unknown;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (!isRecord(entry)) {
        continue;
      }
      if (i === 0 && entry.type === 'session' && typeof entry.id === 'string' && entry.id.trim()) {
        sessionId = entry.id.trim();
        createdAt = Date.parse(String(entry.timestamp));
        // Different folders can share one session directory (`a/b` and `a-b` encode alike).
        if (
          typeof entry.cwd === 'string' &&
          resolveProjectRoot({ cwd: entry.cwd }) !== projectRoot
        ) {
          return { sessionId, costUsd: 0, estimated: false };
        }
        continue;
      }
      // A fork copies its parent's entries with their old timestamps; the parent already counts them.
      if (Date.parse(String(entry.timestamp)) <= createdAt) {
        continue;
      }
      if (
        entry.type === 'usage' ||
        ((entry.type === 'compaction' || entry.type === 'branch_summary') && entry.usage)
      ) {
        addUsage(entry.usage);
      } else if (entry.type === 'message' && isRecord(entry.message)) {
        const role = entry.message.role;
        if (role === 'assistant' || role === 'toolResult') {
          addUsage(entry.message.usage);
        }
      }
    }

    return { sessionId, costUsd: round6(total), estimated };
  } catch {
    return null;
  }
}

/**
 * Find Pi Coding Agent transcripts of this project
 * (`<PI_CODING_AGENT_DIR || ~/.pi/agent>/sessions/--<encoded-dir>--/*.jsonl`) that are new or have
 * changed since the ledger last saw them (by size and mtime), and parse their cost.
 */
function scanPiSessionFiles(
  knownFiles: ProjectCostLedger['piFiles'],
  projectRoot: string,
  status: NormalizedStatusContext,
  env?: NodeJS.ProcessEnv,
): Map<string, PiSessionFileCacheEntry> {
  const found = new Map<string, PiSessionFileCacheEntry>();
  const piSessionsRoot = path.join(resolvePiAgentDir(env), 'sessions');
  const candidateDirs = new Set<string>();
  candidateDirs.add(encodePiSessionDirName(projectRoot));

  const rawCwd = status.workspace.cwd?.trim();
  if (rawCwd) {
    const resolvedCwd = stripTrailingSeparators(path.resolve(rawCwd));
    candidateDirs.add(encodePiSessionDirName(resolvedCwd));
    candidateDirs.add(encodePiSessionDirName(canonicalizePath(rawCwd)));
  }

  const transcriptPath = status.session.transcriptPath?.trim();
  if (status.harness.id === 'pi' && transcriptPath) {
    const transcriptParent = path.dirname(path.resolve(transcriptPath));
    if (path.dirname(transcriptParent) === piSessionsRoot) {
      candidateDirs.add(path.basename(transcriptParent));
    }
  }

  // The live payload already has the active session's cost, so skip its ever-growing transcript.
  const activeFile =
    status.harness.id === 'pi' && transcriptPath ? path.resolve(transcriptPath) : undefined;
  const startedAt = performance.now();
  for (const dirName of candidateDirs) {
    const sessionDir = path.join(piSessionsRoot, dirName);
    let names: string[];
    try {
      names = fs.readdirSync(sessionDir).filter((name) => name.endsWith('.jsonl'));
    } catch {
      continue;
    }

    for (const name of names) {
      const fileKey = `${dirName}/${name}`;
      const filePath = path.join(sessionDir, name);
      if (filePath === activeFile) {
        continue;
      }
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(filePath);
      } catch {
        continue;
      }
      if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_PI_SESSION_FILE_BYTES) {
        continue;
      }
      const known =
        knownFiles && Object.prototype.hasOwnProperty.call(knownFiles, fileKey)
          ? knownFiles[fileKey]
          : undefined;
      if (known && known.size === stat.size && known.mtimeMs === stat.mtimeMs) {
        continue;
      }
      if (found.size > 0 && performance.now() - startedAt > PI_SCAN_BUDGET_MS) {
        return found;
      }
      const scanned = scanPiSessionFile(filePath, name.slice(0, -'.jsonl'.length), projectRoot);
      if (scanned) {
        found.set(fileKey, {
          size: stat.size,
          mtimeMs: stat.mtimeMs,
          sessionId: scanned.sessionId,
          costUsd: scanned.costUsd,
          ...(scanned.estimated ? { estimated: true } : {}),
        });
      }
    }
  }
  return found;
}

interface CostSample {
  harness: string;
  /** Rounded like stored values, so an unchanged cost never looks like an increase. */
  costUsd: number;
  estimated: boolean;
  updatedAt: number;
}

function getSession(
  ledger: ProjectCostLedger,
  sessionKey: string,
): ProjectCostSessionEntry | undefined {
  return Object.prototype.hasOwnProperty.call(ledger.sessions, sessionKey)
    ? ledger.sessions[sessionKey]
    : undefined;
}

/** Raise a session's recorded cost to `sample`. Returns whether the ledger changed. */
function recordSession(ledger: ProjectCostLedger, sessionKey: string, sample: CostSample): boolean {
  const prev = getSession(ledger, sessionKey);
  if (prev && (prev.home || sample.costUsd < prev.costUsd - COST_CHANGE_EPSILON)) {
    return false;
  }
  if (
    prev &&
    sample.costUsd <= prev.costUsd + COST_CHANGE_EPSILON &&
    sample.estimated === (prev.estimated === true)
  ) {
    return false;
  }
  ledger.sessions[sessionKey] = {
    harness: sample.harness,
    costUsd: sample.costUsd,
    ...(sample.estimated ? { estimated: true } : {}),
    updatedAt: sample.updatedAt,
  };
  return true;
}

/** Apply freshly parsed Pi transcripts. Files the ledger already knows have been counted before. */
function recordPiFiles(
  ledger: ProjectCostLedger,
  files: Map<string, PiSessionFileCacheEntry>,
): boolean {
  let changed = false;
  for (const [fileKey, file] of files) {
    const known = ledger.piFiles?.[fileKey];
    if (known && known.size === file.size && known.mtimeMs === file.mtimeMs) {
      continue;
    }
    ledger.piFiles = { ...ledger.piFiles, [fileKey]: file };
    changed = true;
    if (file.costUsd > 0) {
      recordSession(ledger, `pi:${file.sessionId}`, {
        harness: 'pi',
        costUsd: file.costUsd,
        estimated: file.estimated === true,
        updatedAt: Math.round(file.mtimeMs),
      });
    }
  }
  return changed;
}

/**
 * Find the ledger of another project that already counts this session, e.g. after `/cd`. Only
 * needed the first time a ledger sees a session.
 */
function findSessionHome(filePath: string, sessionKey: string): string | undefined {
  const dir = path.dirname(filePath);
  const needle = JSON.stringify(sessionKey);
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return undefined;
  }
  for (const name of names) {
    if (!LEDGER_FILE_PATTERN.test(name) || name === path.basename(filePath)) {
      continue;
    }
    const otherPath = path.join(dir, name);
    try {
      if (!fs.readFileSync(otherPath, 'utf8').includes(needle)) {
        continue;
      }
    } catch {
      continue;
    }
    const entry = getSession(readLedger(otherPath).ledger, sessionKey);
    if (entry && !entry.home) {
      return name;
    }
  }
  return undefined;
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Run `update` while holding the lock shared by all project ledgers. Returns `false` without
 * running it when another process keeps the lock too long; the next refresh tries again.
 */
function withLedgerLock(
  options: ProjectCostEnrichOptions | undefined,
  update: () => void,
): boolean {
  const deadline = performance.now() + LEDGER_LOCK_WAIT_MS;
  for (;;) {
    const lock = acquireProcLock(PROJECT_COST_SUBDIR, 'ledger', {
      ...(options?.cacheDir?.trim() ? { cacheDir: path.resolve(options.cacheDir.trim()) } : {}),
      ...(options?.env ? { env: options.env } : {}),
    });
    if (lock.status !== 'busy') {
      try {
        update();
      } finally {
        releaseProcLock(lock.status === 'acquired' ? lock.handle : null);
      }
      return true;
    }
    if (performance.now() >= deadline) {
      return false;
    }
    sleepSync(LEDGER_LOCK_RETRY_MS);
  }
}

/** Re-read a ledger, apply `update`, and save it. The caller must hold the ledger lock. */
function updateLedgerFile(
  filePath: string,
  update: (ledger: ProjectCostLedger) => boolean,
): ProjectCostLedger {
  const { ledger, state } = readLedger(filePath);
  if (!update(ledger) || state === 'blocked') {
    return ledger;
  }
  if (state === 'corrupt') {
    try {
      fs.renameSync(filePath, `${filePath}.corrupt-${Date.now()}`);
    } catch {
      return ledger;
    }
  }
  writeLedgerAtomic(filePath, ledger);
  return ledger;
}

/**
 * Record the current session's cumulative USD cost into a persistent per-project ledger
 * (`<cacheDir>/project-cost/project-<hash>.json`) and hydrate `status.cost.project` with
 * aggregated totals across all sessions under the same project.
 *
 * - Never double-counts repeated statusline refreshes within the same session (monotonic max per
 *   `harness:sessionId`).
 * - Unifies linked git worktrees and subdirectories under the canonical VCS repository root.
 * - Counts a session only in the project it was first recorded in, even if it moves to another one.
 * - Leaves out cost a forked session inherited from its parent (`status.cost.inheritedUsd`).
 * - Skips disk writes when nothing changed, and serializes them across processes with a lock.
 * - Never overwrites a ledger it cannot read; a corrupt one is kept as `<file>.corrupt-<time>`.
 * - Never throws.
 */
async function scanPiSessionFileAsync(
  filePath: string,
  fallbackId: string,
  projectRoot: string,
): Promise<{ sessionId: string; costUsd: number; estimated: boolean } | null> {
  try {
    const raw = await fs.promises.readFile(filePath, 'utf8');
    let sessionId = fallbackId;
    let createdAt = Number.NaN;
    let total = 0;
    let estimated = false;

    const addUsage = (usage: unknown): void => {
      if (!isRecord(usage)) {
        return;
      }
      const cost = isRecord(usage.cost) ? usage.cost : undefined;
      if (cost && typeof cost.total === 'number' && Number.isFinite(cost.total) && cost.total > 0) {
        total += cost.total;
        if (cost.totalFromProvider !== true) {
          estimated = true;
        }
      }
    };

    const lines = raw.split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!;
      if (!line) {
        continue;
      }
      if (i > 0 && !line.includes('"cost"')) {
        continue;
      }
      let entry: unknown;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (!isRecord(entry)) {
        continue;
      }
      if (i === 0 && entry.type === 'session' && typeof entry.id === 'string' && entry.id.trim()) {
        sessionId = entry.id.trim();
        createdAt = Date.parse(String(entry.timestamp));
        if (
          typeof entry.cwd === 'string' &&
          (await resolveProjectRootAsync({ cwd: entry.cwd })) !== projectRoot
        ) {
          return { sessionId, costUsd: 0, estimated: false };
        }
        continue;
      }
      if (Date.parse(String(entry.timestamp)) <= createdAt) {
        continue;
      }
      if (
        entry.type === 'usage' ||
        ((entry.type === 'compaction' || entry.type === 'branch_summary') && entry.usage)
      ) {
        addUsage(entry.usage);
      } else if (entry.type === 'message' && isRecord(entry.message)) {
        const role = entry.message.role;
        if (role === 'assistant' || role === 'toolResult') {
          addUsage(entry.message.usage);
        }
      }
    }

    return { sessionId, costUsd: round6(total), estimated };
  } catch {
    return null;
  }
}

async function scanPiSessionFilesAsync(
  knownFiles: ProjectCostLedger['piFiles'],
  projectRoot: string,
  status: NormalizedStatusContext,
  env?: NodeJS.ProcessEnv,
): Promise<Map<string, PiSessionFileCacheEntry>> {
  const found = new Map<string, PiSessionFileCacheEntry>();
  const piSessionsRoot = path.join(resolvePiAgentDir(env), 'sessions');
  const candidateDirs = new Set<string>();
  candidateDirs.add(encodePiSessionDirName(projectRoot));

  const rawCwd = status.workspace.cwd?.trim();
  if (rawCwd) {
    const resolvedCwd = stripTrailingSeparators(path.resolve(rawCwd));
    candidateDirs.add(encodePiSessionDirName(resolvedCwd));
    if (resolvedCwd !== projectRoot) {
      candidateDirs.add(encodePiSessionDirName(await canonicalizePathAsync(rawCwd)));
    }
  }

  const transcriptPath = status.session.transcriptPath?.trim();
  if (status.harness.id === 'pi' && transcriptPath) {
    const transcriptParent = path.dirname(path.resolve(transcriptPath));
    if (path.dirname(transcriptParent) === piSessionsRoot) {
      candidateDirs.add(path.basename(transcriptParent));
    }
  }

  const activeFile =
    status.harness.id === 'pi' && transcriptPath ? path.resolve(transcriptPath) : undefined;
  const startedAt = performance.now();
  for (const dirName of candidateDirs) {
    const sessionDir = path.join(piSessionsRoot, dirName);
    let names: string[];
    try {
      names = (await fs.promises.readdir(sessionDir)).filter((name) => name.endsWith('.jsonl'));
    } catch {
      continue;
    }

    for (const name of names) {
      const fileKey = `${dirName}/${name}`;
      const filePath = path.join(sessionDir, name);
      if (filePath === activeFile) {
        continue;
      }
      let stat: fs.Stats;
      try {
        stat = await fs.promises.lstat(filePath);
      } catch {
        continue;
      }
      if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_PI_SESSION_FILE_BYTES) {
        continue;
      }
      const known =
        knownFiles && Object.prototype.hasOwnProperty.call(knownFiles, fileKey)
          ? knownFiles[fileKey]
          : undefined;
      if (known && known.size === stat.size && known.mtimeMs === stat.mtimeMs) {
        continue;
      }
      if (found.size > 0 && performance.now() - startedAt > PI_SCAN_BUDGET_MS) {
        return found;
      }
      const scanned = await scanPiSessionFileAsync(
        filePath,
        name.slice(0, -'.jsonl'.length),
        projectRoot,
      );
      if (scanned) {
        found.set(fileKey, {
          size: stat.size,
          mtimeMs: stat.mtimeMs,
          sessionId: scanned.sessionId,
          costUsd: scanned.costUsd,
          ...(scanned.estimated ? { estimated: true } : {}),
        });
      }
    }
  }
  return found;
}

async function withLedgerLockAsync(
  options: ProjectCostEnrichOptions | undefined,
  update: () => void,
): Promise<boolean> {
  const deadline = performance.now() + LEDGER_LOCK_WAIT_MS;
  for (;;) {
    const lock = acquireProcLock(PROJECT_COST_SUBDIR, 'ledger', {
      ...(options?.cacheDir?.trim() ? { cacheDir: path.resolve(options.cacheDir.trim()) } : {}),
      ...(options?.env ? { env: options.env } : {}),
    });
    if (lock.status !== 'busy') {
      try {
        update();
      } finally {
        releaseProcLock(lock.status === 'acquired' ? lock.handle : null);
      }
      return true;
    }
    if (performance.now() >= deadline) {
      return false;
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, LEDGER_LOCK_RETRY_MS);
      timer.unref?.();
    });
  }
}

/**
 * Async variant of `enrichProjectCost` that uses `fs.promises.*` for workspace root resolution
 * and Pi transcript scans, reuses `options.knownVcsRoot` when available, and yields asynchronously
 * while waiting on the cross-process ledger lock. Never throws.
 */
export async function enrichProjectCostAsync(
  status: NormalizedStatusContext,
  options?: ProjectCostEnrichOptions,
): Promise<NormalizedStatusContext> {
  try {
    const hydrate = options?.hydrate !== false;
    const rawUsd = status.cost?.totalUsd;
    const liveUsd =
      typeof rawUsd === 'number' && Number.isFinite(rawUsd)
        ? round6(Math.max(0, rawUsd - (status.cost?.inheritedUsd ?? 0)))
        : 0;
    const liveEstimated = status.cost?.estimated === true;
    const sessionKey = resolveSessionKey(status);

    // When only recording quietly (widget not active) and there is nothing to record, skip all I/O.
    if (!hydrate && (liveUsd <= 0 || !sessionKey)) {
      return status;
    }

    const projectRoot = await resolveProjectRootAsync(status.workspace, {
      knownVcsRoot: options?.knownVcsRoot,
    });
    if (!projectRoot) {
      return status;
    }

    const now = options?.now ?? Date.now();
    const maxSessions = Math.max(
      1,
      Math.floor(options?.maxSessions ?? DEFAULT_MAX_SESSIONS_PER_PROJECT),
    );
    const filePath = getProjectCostFilePathForCanonical(projectRoot, options);
    const sample: CostSample = {
      harness: status.harness.id,
      costUsd: liveUsd,
      estimated: liveEstimated,
      updatedAt: now,
    };

    let { ledger } = readLedger(filePath);
    const piFiles = hydrate
      ? await scanPiSessionFilesAsync(ledger.piFiles, projectRoot, status, options?.env)
      : new Map<string, PiSessionFileCacheEntry>();
    const known = sessionKey ? getSession(ledger, sessionKey) : undefined;
    const home =
      sessionKey && liveUsd > 0
        ? known
          ? known.home
          : findSessionHome(filePath, sessionKey)
        : undefined;

    const updateProject = (target: ProjectCostLedger): boolean => {
      let changed = recordPiFiles(target, piFiles);
      if (sessionKey && liveUsd > 0) {
        if (!home) {
          changed = recordSession(target, sessionKey, sample) || changed;
        } else if (!getSession(target, sessionKey)) {
          target.sessions[sessionKey] = {
            harness: sample.harness,
            costUsd: 0,
            updatedAt: now,
            home,
          };
          changed = true;
        }
      }
      return compactLedgerIfNeeded(target, maxSessions) || changed;
    };
    const updateHome = (target: ProjectCostLedger): boolean =>
      sessionKey !== undefined && recordSession(target, sessionKey, sample);

    const homePath = home ? path.join(path.dirname(filePath), home) : undefined;
    const projectChanged = updateProject(ledger);
    const homeChanged = homePath !== undefined && updateHome(readLedger(homePath).ledger);
    if (projectChanged || homeChanged) {
      await withLedgerLockAsync(options, () => {
        if (projectChanged) {
          ledger = updateLedgerFile(filePath, updateProject);
        }
        if (homePath && homeChanged) {
          updateLedgerFile(homePath, updateHome);
        }
      });
    }

    if (!hydrate) {
      return status;
    }

    const ephemeralSession =
      !sessionKey && liveUsd > 0 ? { costUsd: liveUsd, estimated: liveEstimated } : undefined;
    const summary = summarizeLedger(ledger, status.harness.id, ephemeralSession);

    if (!status.cost && summary.totalUsd <= 0 && summary.sessionCount === 0) {
      return status;
    }

    return {
      ...status,
      cost: {
        ...(status.cost ?? {}),
        project: summary,
      },
    };
  } catch {
    return status;
  }
}

export function enrichProjectCost(
  status: NormalizedStatusContext,
  options?: ProjectCostEnrichOptions,
): NormalizedStatusContext {
  try {
    const projectRoot = resolveProjectRoot(status.workspace);
    if (!projectRoot) {
      return status;
    }

    const hydrate = options?.hydrate !== false;
    const rawUsd = status.cost?.totalUsd;
    const liveUsd =
      typeof rawUsd === 'number' && Number.isFinite(rawUsd)
        ? round6(Math.max(0, rawUsd - (status.cost?.inheritedUsd ?? 0)))
        : 0;
    const liveEstimated = status.cost?.estimated === true;
    const sessionKey = resolveSessionKey(status);

    // When only recording quietly (widget not active) and there is nothing to record, skip all I/O.
    if (!hydrate && (liveUsd <= 0 || !sessionKey)) {
      return status;
    }

    const now = options?.now ?? Date.now();
    const maxSessions = Math.max(
      1,
      Math.floor(options?.maxSessions ?? DEFAULT_MAX_SESSIONS_PER_PROJECT),
    );
    const filePath = getProjectCostFilePath(projectRoot, options);
    const sample: CostSample = {
      harness: status.harness.id,
      costUsd: liveUsd,
      estimated: liveEstimated,
      updatedAt: now,
    };

    let { ledger } = readLedger(filePath);
    const piFiles = hydrate
      ? scanPiSessionFiles(ledger.piFiles, projectRoot, status, options?.env)
      : new Map<string, PiSessionFileCacheEntry>();
    const known = sessionKey ? getSession(ledger, sessionKey) : undefined;
    const home =
      sessionKey && liveUsd > 0
        ? known
          ? known.home
          : findSessionHome(filePath, sessionKey)
        : undefined;

    const updateProject = (target: ProjectCostLedger): boolean => {
      let changed = recordPiFiles(target, piFiles);
      if (sessionKey && liveUsd > 0) {
        if (!home) {
          changed = recordSession(target, sessionKey, sample) || changed;
        } else if (!getSession(target, sessionKey)) {
          target.sessions[sessionKey] = {
            harness: sample.harness,
            costUsd: 0,
            updatedAt: now,
            home,
          };
          changed = true;
        }
      }
      return compactLedgerIfNeeded(target, maxSessions) || changed;
    };
    const updateHome = (target: ProjectCostLedger): boolean =>
      sessionKey !== undefined && recordSession(target, sessionKey, sample);

    const homePath = home ? path.join(path.dirname(filePath), home) : undefined;
    const projectChanged = updateProject(ledger);
    const homeChanged = homePath !== undefined && updateHome(readLedger(homePath).ledger);
    if (projectChanged || homeChanged) {
      withLedgerLock(options, () => {
        if (projectChanged) {
          ledger = updateLedgerFile(filePath, updateProject);
        }
        if (homePath && homeChanged) {
          updateLedgerFile(homePath, updateHome);
        }
      });
    }

    if (!hydrate) {
      return status;
    }

    const ephemeralSession =
      !sessionKey && liveUsd > 0 ? { costUsd: liveUsd, estimated: liveEstimated } : undefined;
    const summary = summarizeLedger(ledger, status.harness.id, ephemeralSession);

    // Keep `status.cost` undefined on harnesses without any recorded or live cost (e.g. AGY
    // Enterprise plans) so `project-cost` can honor enterprise/zero-baseline semantics cleanly.
    if (!status.cost && summary.totalUsd <= 0 && summary.sessionCount === 0) {
      return status;
    }

    return {
      ...status,
      cost: {
        ...(status.cost ?? {}),
        project: summary,
      },
    };
  } catch {
    return status;
  }
}
