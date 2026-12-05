import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { NormalizedStatusContext } from '../core/types.js';
import { getDefaultCacheDir, readCache, readCacheEntry, writeCache } from './cache.js';
import { resolveWorkspaceCwd } from './git.js';

const execFileAsync = promisify(execFile);

export type JjCommandExecutor = (
  command: string,
  args: string[],
  options: { cwd: string; timeoutMs: number; env: NodeJS.ProcessEnv },
) => Promise<{ ok: boolean; stdout: string }>;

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

const DEFAULT_TIMEOUT_MS = 1_500;
const DEFAULT_CACHE_TTL_MS = 2_000;
const STALE_JJ_FALLBACK_MAX_AGE_MS = 10 * 60_000;
const MAX_IN_FLIGHT_JJ_PROBES = 64;
const MAX_BUFFER_BYTES = 256 * 1024;
const MAX_WALK_UP_DEPTH = 64;

const inFlightJjProbes = new Map<string, Promise<JjProbeResult | null>>();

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

async function defaultExecCommand(
  command: string,
  args: string[],
  options: { cwd: string; timeoutMs: number; env: NodeJS.ProcessEnv },
): Promise<{ ok: boolean; stdout: string }> {
  try {
    const { stdout } = await execFileAsync(command, args, {
      cwd: options.cwd,
      timeout: options.timeoutMs,
      maxBuffer: MAX_BUFFER_BYTES,
      windowsHide: true,
      env: options.env,
    });
    return { ok: true, stdout: typeof stdout === 'string' ? stdout : '' };
  } catch {
    return { ok: false, stdout: '' };
  }
}

async function runJj(
  subArgs: string[],
  exec: JjCommandExecutor,
  options: { cwd: string; timeoutMs: number; env: NodeJS.ProcessEnv },
): Promise<{ ok: boolean; stdout: string }> {
  try {
    return await exec('jj', [...JJ_READONLY_ARGS, ...subArgs], options);
  } catch {
    return { ok: false, stdout: '' };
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

async function executeJjProbe(
  cwd: string,
  cacheKey: string,
  timeoutMs: number,
  cacheTtlMs: number,
  options?: JjEnrichOptions & { detectedRoot?: string | null },
): Promise<JjProbeResult | null> {
  const exec = options?.execCommand ?? defaultExecCommand;
  const effectiveEnv: NodeJS.ProcessEnv = {
    ...(options?.env ?? process.env),
    NO_COLOR: '1',
    LC_ALL: 'C',
  };
  const cmdOpts = { cwd, timeoutMs, env: effectiveEnv };

  const detectedRoot =
    options?.detectedRoot !== undefined ? options.detectedRoot : detectJjRoot(cwd);

  const [logRes, diffRes, rootRes] = await Promise.all([
    runJj(['log', '-r', '@', '--no-graph', '-T', JJ_LOG_TEMPLATE], exec, cmdOpts),
    runJj(['diff', '--stat'], exec, cmdOpts),
    detectedRoot
      ? Promise.resolve({ ok: true, stdout: detectedRoot })
      : runJj(['workspace', 'root'], exec, cmdOpts),
  ]);

  const parsedLog = logRes.ok ? parseJjLogOutput(logRes.stdout) : null;
  const parsedDiff = diffRes.ok ? parseJjDiffStat(diffRes.stdout) : null;

  if (!parsedLog && !parsedDiff) {
    if (cacheTtlMs > 0) {
      writeCache<CachedJjProbe>('jj', cacheKey, { ok: false }, cacheTtlMs, {
        cacheDir: options?.cacheDir,
        now: options?.now,
      });
    }
    return null;
  }

  const rawRoot = detectedRoot ?? (rootRes.ok ? rootRes.stdout.trim() : '');
  const repoRoot = rawRoot ? path.resolve(cwd, rawRoot) : undefined;
  const worktree = parsedLog ? pickWorkspaceName(parsedLog.workspaces, repoRoot) : undefined;
  const jjBookmarks = parsedLog?.jjBookmarks;
  const branch = jjBookmarks?.[0];
  const dirty = Boolean(parsedDiff?.hasChanges || parsedLog?.empty === false);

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

  if (cacheTtlMs > 0) {
    writeCache<CachedJjProbe>('jj', cacheKey, { ok: true, data: result }, cacheTtlMs, {
      cacheDir: options?.cacheDir,
      now: options?.now,
    });
  }

  return result;
}

function readStalePositiveJjCache(
  cacheKey: string,
  options?: JjEnrichOptions,
): JjProbeResult | null {
  const stale = readCacheEntry<CachedJjProbe>('jj', cacheKey, STALE_JJ_FALLBACK_MAX_AGE_MS, {
    cacheDir: options?.cacheDir,
    now: options?.now,
    allowExpired: true,
  });
  return stale?.value.ok && stale.value.data ? stale.value.data : null;
}

/**
 * Probe Jujutsu (`jj`) working-copy metadata via read-only commands
 * (`--ignore-working-copy --no-pager --color never`), cached via `src/enrichers/cache.ts`.
 * When `softTimeoutMs` is set, returns stale cache (or `null` if cold) once the soft budget
 * elapses while the deduplicated probe finishes in the background to warm the cache.
 */
export async function probeJjStatus(
  cwd: string,
  options?: JjEnrichOptions & { detectedRoot?: string | null },
): Promise<JjProbeResult | null> {
  if (!cwd) {
    return null;
  }

  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const cacheTtlMs = resolveJjCacheTtlMs(options);
  const cacheKey = path.resolve(cwd);

  if (cacheTtlMs > 0) {
    const cached = readCache<CachedJjProbe>('jj', cacheKey, cacheTtlMs, {
      cacheDir: options?.cacheDir,
      now: options?.now,
    });
    if (cached !== null) {
      return cached.ok ? (cached.data ?? null) : null;
    }
  }

  const softTimeoutMs =
    typeof options?.softTimeoutMs === 'number' &&
    Number.isFinite(options.softTimeoutMs) &&
    options.softTimeoutMs >= 0
      ? Math.floor(options.softTimeoutMs)
      : undefined;

  if (softTimeoutMs === undefined) {
    return executeJjProbe(cwd, cacheKey, timeoutMs, cacheTtlMs, options);
  }

  let probePromise: Promise<JjProbeResult | null>;
  if (cacheTtlMs <= 0) {
    probePromise = executeJjProbe(cwd, cacheKey, timeoutMs, cacheTtlMs, options);
    probePromise.catch(() => {});
  } else {
    const effectiveCacheDir = options?.cacheDir
      ? path.resolve(options.cacheDir)
      : getDefaultCacheDir(options?.env);
    const softKey = `${effectiveCacheDir}::${cacheKey}`;
    const existing = inFlightJjProbes.get(softKey);
    if (existing) {
      probePromise = existing;
    } else {
      probePromise = executeJjProbe(cwd, cacheKey, timeoutMs, cacheTtlMs, options);
      probePromise.catch(() => {});
      if (inFlightJjProbes.size >= MAX_IN_FLIGHT_JJ_PROBES) {
        const oldestKey = inFlightJjProbes.keys().next().value;
        if (oldestKey !== undefined) {
          inFlightJjProbes.delete(oldestKey);
        }
      }
      inFlightJjProbes.set(softKey, probePromise);
      const clearInFlight = (): void => {
        if (inFlightJjProbes.get(softKey) === probePromise) {
          inFlightJjProbes.delete(softKey);
        }
      };
      void probePromise.then(clearInFlight, clearInFlight);
    }
  }

  if (softTimeoutMs > 0) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeoutOutcome = new Promise<{ timedOut: true }>((resolve) => {
        timer = setTimeout(() => resolve({ timedOut: true }), softTimeoutMs);
        timer.unref?.();
      });
      const outcome = await Promise.race([
        probePromise.then((value) => ({ timedOut: false as const, value })),
        timeoutOutcome,
      ]);
      if (!outcome.timedOut) {
        return outcome.value;
      }
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  return cacheTtlMs > 0 ? readStalePositiveJjCache(cacheKey, options) : null;
}

/**
 * Lazily enrich Jujutsu (`jj`) repository metadata without mutating the working copy.
 * Returns immediately (~0ms, no subprocesses) when `status.vcs?.type !== 'jj'` and no `.jj`
 * directory exists above `status.workspace.cwd`. Never throws.
 */
export async function enrichJj(
  status: NormalizedStatusContext,
  options?: JjEnrichOptions,
): Promise<NormalizedStatusContext> {
  try {
    const cwd = resolveWorkspaceCwd(status.workspace);
    if (!cwd) {
      return status;
    }

    const detectedRoot = detectJjRoot(cwd);
    if (status.vcs?.type !== 'jj' && !detectedRoot) {
      return status;
    }

    const probed = await probeJjStatus(cwd, { ...options, detectedRoot });
    if (!probed) {
      return status;
    }

    const existing = status.vcs;
    const bookmarks =
      existing?.jjBookmarks && existing.jjBookmarks.length > 0
        ? existing.jjBookmarks
        : probed.jjBookmarks;
    const primaryBookmark = bookmarks?.[0] ?? probed.branch;

    return {
      ...status,
      workspace:
        !status.workspace.repoRoot && probed.repoRoot
          ? { ...status.workspace, repoRoot: probed.repoRoot }
          : status.workspace,
      vcs: {
        ...existing,
        type: 'jj',
        branch: existing?.branch ?? primaryBookmark,
        worktree: existing?.worktree ?? probed.worktree,
        dirty: existing?.dirty ?? probed.dirty,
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
