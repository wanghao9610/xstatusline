import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { NormalizedStatusContext, PullRequestInfo } from '../core/types.js';
import { readCache, writeCache } from './cache.js';

const execFileAsync = promisify(execFile);

export type ReviewProvider = 'github' | 'gitlab' | 'unknown';

export type ReviewCommandExecutor = (
  command: string,
  args: string[],
  options: { cwd: string; timeoutMs: number; env: NodeJS.ProcessEnv },
) => Promise<{ ok: boolean; stdout: string }>;

export interface ReviewEnrichOptions {
  /** Positive cache TTL in ms (default: 60_000). */
  positiveTtlMs?: number;
  /** Negative/error cache TTL in ms (default: 15_000). */
  negativeTtlMs?: number;
  /** CLI timeout in ms (default: 1_500). */
  timeoutMs?: number;
  cacheDir?: string;
  now?: number;
  sshConfigPath?: string;
  sshConfigContent?: string;
  /**
   * Optional opt-in enterprise/self-hosted GitHub or GitLab hostnames (e.g.
   * `['gitlab.corp.example', 'github:git.internal']`). Also read from comma-separated
   * `XSTATUSLINE_REVIEW_HOSTS` env var.
   */
  allowedHosts?: readonly string[];
  /** Environment override for deterministic tests. */
  env?: NodeJS.ProcessEnv;
  /** Injectable command executor for unit tests. */
  execCommand?: ReviewCommandExecutor;
}

interface CachedReviewLookup {
  pr: PullRequestInfo | null;
}

const DEFAULT_POSITIVE_TTL_MS = 60_000;
const DEFAULT_NEGATIVE_TTL_MS = 15_000;
const DEFAULT_TIMEOUT_MS = 1_500;
const MAX_BUFFER_BYTES = 256 * 1024;
const SAFE_HOSTNAME_RE =
  /^[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?)*$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  return undefined;
}

/**
 * Parse OpenSSH config text into a map of lowercase `Host` alias -> canonical `HostName`.
 */
export function parseSshConfigHostMap(content: string): Map<string, string> {
  const hostMap = new Map<string, string>();
  let activeAliases: string[] = [];

  for (const rawLine of content.split(/\r?\n/)) {
    const commentIdx = rawLine.indexOf('#');
    const line = (commentIdx >= 0 ? rawLine.slice(0, commentIdx) : rawLine).trim();
    if (!line) {
      continue;
    }

    const match = /^([A-Za-z]+)(?:\s*=\s*|\s+)(.+)$/.exec(line);
    if (!match) {
      continue;
    }

    const directive = (match[1] ?? '').toLowerCase();
    const rawValue = (match[2] ?? '').trim();
    if (!rawValue) {
      continue;
    }

    if (directive === 'host') {
      activeAliases = rawValue
        .split(/\s+/)
        .map((token) => token.trim())
        .filter((token) => token.length > 0 && !token.startsWith('!') && !/[*?]/.test(token))
        .map((token) => token.toLowerCase());
    } else if (directive === 'match') {
      activeAliases = [];
    } else if (directive === 'hostname' && activeAliases.length > 0) {
      const hostName = rawValue.replace(/^["']|["']$/g, '').trim();
      if (hostName) {
        for (const alias of activeAliases) {
          if (!hostMap.has(alias)) {
            hostMap.set(alias, hostName);
          }
        }
      }
    }
  }

  return hostMap;
}

export function resolveCanonicalHost(
  rawHost: string,
  options?: { sshConfigPath?: string; sshConfigContent?: string },
): string {
  let sshContent = options?.sshConfigContent;
  if (sshContent === undefined) {
    const sshPath = options?.sshConfigPath ?? path.join(os.homedir(), '.ssh', 'config');
    try {
      sshContent = fs.readFileSync(sshPath, 'utf8');
    } catch {
      sshContent = '';
    }
  }
  if (!sshContent) {
    return rawHost;
  }
  const hostMap = parseSshConfigHostMap(sshContent);
  return hostMap.get(rawHost.toLowerCase()) ?? rawHost;
}

export function parseAllowedReviewHosts(
  rawEnv?: string,
  explicit?: readonly string[],
): Map<string, ReviewProvider> {
  const map = new Map<string, ReviewProvider>();
  const entries: string[] = [];

  if (rawEnv) {
    for (const part of rawEnv.split(',')) {
      entries.push(part);
    }
  }
  if (explicit) {
    for (const part of explicit) {
      entries.push(part);
    }
  }

  for (const rawEntry of entries) {
    const trimmed = rawEntry.trim().toLowerCase();
    if (!trimmed) {
      continue;
    }

    let provider: ReviewProvider | undefined;
    let host = trimmed;

    if (trimmed.startsWith('github:')) {
      provider = 'github';
      host = trimmed.slice('github:'.length).trim();
    } else if (trimmed.startsWith('gitlab:')) {
      provider = 'gitlab';
      host = trimmed.slice('gitlab:'.length).trim();
    }

    if (!host || !SAFE_HOSTNAME_RE.test(host)) {
      continue;
    }

    if (!provider) {
      if (host.includes('github')) {
        provider = 'github';
      } else if (host.includes('gitlab')) {
        provider = 'gitlab';
      } else {
        continue;
      }
    }

    map.set(host, provider);
  }

  return map;
}

export function detectReviewProvider(
  canonicalHost: string,
  allowedHosts?: readonly string[] | Map<string, ReviewProvider>,
  env?: NodeJS.ProcessEnv,
): ReviewProvider {
  const lower = canonicalHost.trim().toLowerCase();
  if (!lower || !SAFE_HOSTNAME_RE.test(lower)) {
    return 'unknown';
  }
  if (lower === 'github.com') {
    return 'github';
  }
  if (lower === 'gitlab.com') {
    return 'gitlab';
  }

  const allowMap =
    allowedHosts instanceof Map
      ? allowedHosts
      : parseAllowedReviewHosts(env?.XSTATUSLINE_REVIEW_HOSTS, allowedHosts);

  return allowMap.get(lower) ?? 'unknown';
}

export function parseGitHubPrJson(rawJson: string): PullRequestInfo | null {
  if (!rawJson.trim()) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) {
    return null;
  }

  const num =
    typeof parsed.number === 'number' && Number.isFinite(parsed.number) ? parsed.number : 0;
  const url = asString(parsed.url);
  if (num <= 0 || !url) {
    return null;
  }

  const stateUpper = asString(parsed.state)?.toUpperCase();
  if (stateUpper === 'CLOSED' || stateUpper === 'MERGED') {
    return null;
  }

  const reviewState = asString(parsed.reviewDecision) ?? asString(parsed.review_state);
  const title = asString(parsed.title);
  const isDraft = typeof parsed.isDraft === 'boolean' ? parsed.isDraft : undefined;

  return {
    number: Math.floor(num),
    url,
    ...(reviewState ? { reviewState } : {}),
    ...(isDraft !== undefined ? { isDraft } : {}),
    ...(title ? { title } : {}),
  };
}

export function parseGitLabMrJson(rawJson: string): PullRequestInfo | null {
  if (!rawJson.trim()) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return null;
  }
  const candidate = Array.isArray(parsed) ? parsed[0] : parsed;
  if (!isRecord(candidate)) {
    return null;
  }

  const rawNum = candidate.iid ?? candidate.number;
  const num = typeof rawNum === 'number' && Number.isFinite(rawNum) ? rawNum : 0;
  const url = asString(candidate.web_url) ?? asString(candidate.url);
  if (num <= 0 || !url) {
    return null;
  }

  const stateUpper = asString(candidate.state)?.toUpperCase();
  if (stateUpper === 'CLOSED' || stateUpper === 'MERGED') {
    return null;
  }

  const isDraft = Boolean(candidate.draft ?? candidate.work_in_progress);
  const title = asString(candidate.title);
  const reviewState = candidate.approved === true ? 'APPROVED' : stateUpper;

  return {
    number: Math.floor(num),
    url,
    ...(reviewState ? { reviewState } : {}),
    isDraft,
    ...(title ? { title } : {}),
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

/**
 * Lazily enrich `status.vcs.pr` via cached `gh` / `glab` lookup (60s pos / 15s neg TTL,
 * 1.5s timeout, never throws). Pipeline invokes this ONLY when `pr-status` is active in
 * the resolved config AND `status.vcs?.pr` was not already provided natively.
 */
export async function enrichReview(
  status: NormalizedStatusContext,
  options?: ReviewEnrichOptions,
): Promise<NormalizedStatusContext> {
  try {
    if (status.vcs?.pr) {
      return status;
    }

    const cwd = status.workspace.cwd;
    const rawHost = status.vcs?.remoteHost;
    const branch = status.vcs?.branch;
    if (!cwd || !rawHost || !branch) {
      return status;
    }

    const effectiveEnv = options?.env ?? process.env;
    const canonicalHost = resolveCanonicalHost(rawHost, {
      sshConfigPath: options?.sshConfigPath,
      sshConfigContent: options?.sshConfigContent,
    });
    if (!SAFE_HOSTNAME_RE.test(canonicalHost)) {
      return status;
    }
    const allowedMap = parseAllowedReviewHosts(
      effectiveEnv.XSTATUSLINE_REVIEW_HOSTS,
      options?.allowedHosts,
    );
    const provider = detectReviewProvider(canonicalHost, allowedMap);
    if (provider === 'unknown') {
      return status;
    }

    const positiveTtlMs = options?.positiveTtlMs ?? DEFAULT_POSITIVE_TTL_MS;
    const negativeTtlMs = Math.min(
      options?.negativeTtlMs ?? DEFAULT_NEGATIVE_TTL_MS,
      positiveTtlMs,
    );
    const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const repoKey = `${status.vcs?.remoteOwner ?? ''}/${status.vcs?.remoteRepo ?? ''}`;
    const cacheKey = `${provider}:${canonicalHost}:${repoKey}:${branch}`;

    // Pass `positiveTtlMs` here: negative lookups were persisted with `expiresAt = now + negativeTtlMs`,
    // which `readCache` enforces independently before checking `now - createdAt > ttlMs`.
    const cached = readCache<CachedReviewLookup>('review', cacheKey, positiveTtlMs, {
      cacheDir: options?.cacheDir,
      now: options?.now,
    });
    if (cached !== null) {
      if (!cached.pr) {
        return status;
      }
      return {
        ...status,
        vcs: {
          ...status.vcs,
          type: status.vcs?.type ?? 'git',
          pr: cached.pr,
        },
      };
    }

    const exec = options?.execCommand ?? defaultExecCommand;
    const baseEnv: NodeJS.ProcessEnv = {
      ...effectiveEnv,
      NO_COLOR: '1',
      GH_PROMPT_DISABLED: '1',
      GIT_TERMINAL_PROMPT: '0',
    };

    let pr: PullRequestInfo | null = null;

    if (provider === 'github') {
      const env =
        canonicalHost.toLowerCase() !== 'github.com'
          ? { ...baseEnv, GH_HOST: canonicalHost }
          : baseEnv;
      const res = await exec(
        'gh',
        ['pr', 'view', '--json', 'number,title,url,state,isDraft,reviewDecision'],
        { cwd, timeoutMs, env },
      );
      if (res.ok && res.stdout) {
        pr = parseGitHubPrJson(res.stdout);
      }
    } else if (provider === 'gitlab') {
      const env =
        canonicalHost.toLowerCase() !== 'gitlab.com'
          ? { ...baseEnv, GITLAB_HOST: canonicalHost }
          : baseEnv;
      const res = await exec('glab', ['mr', 'view', '--output', 'json'], { cwd, timeoutMs, env });
      if (res.ok && res.stdout) {
        pr = parseGitLabMrJson(res.stdout);
      }
    }

    writeCache<CachedReviewLookup>('review', cacheKey, { pr }, pr ? positiveTtlMs : negativeTtlMs, {
      cacheDir: options?.cacheDir,
      now: options?.now,
    });

    if (!pr) {
      return status;
    }

    return {
      ...status,
      vcs: {
        ...status.vcs,
        type: status.vcs?.type ?? 'git',
        pr,
      },
    };
  } catch {
    return status;
  }
}
