import type { GitProbeRequirements, GitUntrackedMode } from '../core/types.js';
import {
  DEFAULT_GIT_PROBE_REQUIREMENTS,
  probeGitStatus,
  type GitCommandRunner,
} from '../enrichers/git.js';

export const DEFAULT_GIT_REFRESH_TIMEOUT_MS = 3_000;

export interface ParsedGitRefreshArgs {
  cwd?: string;
  capabilities: GitProbeRequirements;
  cacheDir?: string;
  cacheTtlSeconds?: number;
  timeoutMs: number;
  lockToken?: string;
}

export interface GitRefreshCommandRuntimeOptions {
  env?: NodeJS.ProcessEnv;
  now?: number;
  execGit?: GitCommandRunner;
}

function readArgValue(argv: string[], index: number): { value?: string; nextIndex: number } {
  const token = argv[index]!;
  const eqIdx = token.indexOf('=');
  if (eqIdx >= 0) {
    const val = token.slice(eqIdx + 1);
    return { value: val.length > 0 ? val : undefined, nextIndex: index };
  }
  const next = argv[index + 1];
  if (next === undefined) {
    return { nextIndex: index };
  }
  return { value: next, nextIndex: index + 1 };
}

function parseUntrackedMode(raw: string | undefined): GitUntrackedMode {
  const normalized = raw?.trim().toLowerCase();
  if (normalized === 'normal' || normalized === 'no' || normalized === 'auto') {
    return normalized;
  }
  return 'auto';
}

/**
 * Parse internal `__git-refresh` worker CLI arguments into normalized probe options.
 */
export function parseGitRefreshArgs(argv: string[]): ParsedGitRefreshArgs {
  let cwd: string | undefined;
  let capabilitiesRaw: string | undefined;
  let untracked: GitUntrackedMode = 'auto';
  let cacheDir: string | undefined;
  let cacheTtlSeconds: number | undefined;
  let timeoutMs = DEFAULT_GIT_REFRESH_TIMEOUT_MS;
  let lockToken: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === '--cwd' || token.startsWith('--cwd=')) {
      const parsed = readArgValue(argv, i);
      i = parsed.nextIndex;
      if (parsed.value) {
        cwd = parsed.value;
      }
      continue;
    }
    if (token === '--capabilities' || token.startsWith('--capabilities=')) {
      const parsed = readArgValue(argv, i);
      i = parsed.nextIndex;
      if (parsed.value !== undefined) {
        capabilitiesRaw = parsed.value;
      }
      continue;
    }
    if (token === '--untracked' || token.startsWith('--untracked=')) {
      const parsed = readArgValue(argv, i);
      i = parsed.nextIndex;
      untracked = parseUntrackedMode(parsed.value);
      continue;
    }
    if (token === '--cache-dir' || token.startsWith('--cache-dir=')) {
      const parsed = readArgValue(argv, i);
      i = parsed.nextIndex;
      if (parsed.value) {
        cacheDir = parsed.value;
      }
      continue;
    }
    if (token === '--ttl-seconds' || token.startsWith('--ttl-seconds=')) {
      const parsed = readArgValue(argv, i);
      i = parsed.nextIndex;
      if (parsed.value !== undefined) {
        const num = Number(parsed.value.trim());
        if (Number.isFinite(num) && num >= 0) {
          cacheTtlSeconds = num;
        }
      }
      continue;
    }
    if (token === '--timeout-ms' || token.startsWith('--timeout-ms=')) {
      const parsed = readArgValue(argv, i);
      i = parsed.nextIndex;
      if (parsed.value !== undefined) {
        const num = Number(parsed.value.trim());
        if (Number.isFinite(num) && num > 0) {
          timeoutMs = Math.max(1, Math.floor(num));
        }
      }
      continue;
    }
    if (token === '--lock-token' || token.startsWith('--lock-token=')) {
      const parsed = readArgValue(argv, i);
      i = parsed.nextIndex;
      if (parsed.value) {
        lockToken = parsed.value;
      }
      continue;
    }
  }

  let capabilities: GitProbeRequirements;
  if (capabilitiesRaw !== undefined) {
    const capSet = new Set(
      capabilitiesRaw
        .split(',')
        .map((part) => part.trim().toLowerCase())
        .filter((part) => part.length > 0),
    );
    capabilities = {
      head: capSet.has('head'),
      status: capSet.has('status'),
      diffStat: capSet.has('diffstat'),
      remotes: capSet.has('remotes'),
      untracked,
    };
  } else {
    capabilities = {
      ...DEFAULT_GIT_PROBE_REQUIREMENTS,
      untracked,
    };
  }

  return {
    ...(cwd ? { cwd } : {}),
    capabilities,
    ...(cacheDir ? { cacheDir } : {}),
    ...(cacheTtlSeconds !== undefined ? { cacheTtlSeconds } : {}),
    timeoutMs,
    ...(lockToken ? { lockToken } : {}),
  };
}

/**
 * Hidden internal worker subcommand (`xstatusline __git-refresh`) spawned detached by
 * one-shot renders on known slow repositories to refresh the disk cache under a bounded
 * cross-process single-flight lock without blocking statusline frames.
 */
export async function runGitRefreshCommand(
  argv: string[],
  options: GitRefreshCommandRuntimeOptions = {},
): Promise<number> {
  try {
    const parsed = parseGitRefreshArgs(argv);
    if (!parsed.cwd) {
      return 0;
    }

    await probeGitStatus(parsed.cwd, {
      timeoutMs: parsed.timeoutMs,
      ...(parsed.cacheDir ? { cacheDir: parsed.cacheDir } : {}),
      ...(parsed.cacheTtlSeconds !== undefined ? { cacheTtlSeconds: parsed.cacheTtlSeconds } : {}),
      requirements: parsed.capabilities,
      env: {
        ...(options.env ?? process.env),
        XSTATUSLINE_GIT_REFRESH_WORKER: '1',
      },
      ...(parsed.lockToken ? { lockToken: parsed.lockToken } : {}),
      skipBackgroundSpawn: true,
      ...(options.now !== undefined ? { now: options.now } : {}),
      ...(options.execGit ? { execGit: options.execGit } : {}),
    });
  } catch {
    // Hidden background worker must never crash loudly or emit unhandled rejections.
  }
  return 0;
}
