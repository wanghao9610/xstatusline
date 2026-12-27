import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  NormalizedStatusContext,
  PullRequestCiChecks,
  PullRequestInfo,
} from '../core/types.js';
import { getDefaultCacheDir, readCache, readCacheEntry, writeCache } from './cache.js';
import { resolveWorkspaceCwdAsync } from './git.js';

const execFileAsync = promisify(execFile);

export type ReviewProvider = 'github' | 'gitlab' | 'unknown';

export interface ReviewCommandResult {
  ok: boolean;
  stdout: string;
  stderr?: string;
  transientError?: boolean;
}

export type ReviewCommandExecutor = (
  command: string,
  args: string[],
  options: { cwd: string; timeoutMs: number; env: NodeJS.ProcessEnv },
) => Promise<ReviewCommandResult>;

export interface ReviewEnrichOptions {
  /** Positive cache TTL in ms (default: 60_000). */
  positiveTtlMs?: number;
  /** Negative/error cache TTL in ms (default: 15_000). */
  negativeTtlMs?: number;
  /** CLI timeout in ms (default: 1_500). */
  timeoutMs?: number;
  /**
   * Optional soft timeout in ms for long-lived daemons (e.g. Codex MCP).
   * When a cold/expired `gh`/`glab` lookup exceeds this budget, returns stale cached PR
   * info (or unchanged status if cold) immediately while the deduplicated lookup
   * finishes in the background and populates the cache for subsequent polls.
   */
  softTimeoutMs?: number;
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
  /** Override network access (defaults to checking `XSTATUSLINE_NO_NETWORK`). */
  allowNetwork?: boolean;
  /**
   * When `true`, also query `gh`/`glab` if a native `status.vcs.pr` is already present
   * but lacks `ciChecks`, merging only missing CI check data onto the existing PR info.
   */
  needCiChecks?: boolean;
  /** Injectable command executor for unit tests. */
  execCommand?: ReviewCommandExecutor;
  /** Optional observer invoked when `softTimeoutMs` expires during workspace or CLI lookup. */
  onSoftTimeout?: () => void;
}

interface CachedReviewLookup {
  pr: PullRequestInfo | null;
  sha?: string;
  positiveFetchedAt?: number;
}

const DEFAULT_POSITIVE_TTL_MS = 60_000;
const DEFAULT_PENDING_CI_TTL_MS = 15_000;
const DEFAULT_NEGATIVE_TTL_MS = 15_000;
const DEFAULT_TRANSIENT_BACKOFF_MS = 5_000;
const DEFAULT_TIMEOUT_MS = 1_500;
const STALE_REVIEW_FALLBACK_MAX_AGE_MS = 10 * 60_000;
const MAX_IN_FLIGHT_REVIEW_PROBES = 64;
const MAX_BUFFER_BYTES = 256 * 1024;
const SAFE_HOSTNAME_RE =
  /^[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?)*$/;

const inFlightReviewProbes = new Map<string, Promise<PullRequestInfo | null>>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asTrimmedString(value: unknown): string | undefined {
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

/**
 * Resolve an SSH host alias to its canonical `HostName` using `~/.ssh/config` (or explicit
 * override content/path), returning `rawHost` unchanged when no alias mapping exists.
 */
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

/**
 * Parse opt-in self-hosted/enterprise review hosts from `XSTATUSLINE_REVIEW_HOSTS` and
 * explicit `allowedHosts` options into a validated lowercase hostname-to-provider map.
 */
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

/**
 * Classify a canonical git remote hostname as `'github'`, `'gitlab'`, or `'unknown'`,
 * matching public `github.com`/`gitlab.com` and any validated opt-in enterprise hosts.
 */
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

const GITHUB_PENDING_STATES = new Set([
  'QUEUED',
  'IN_PROGRESS',
  'WAITING',
  'PENDING',
  'REQUESTED',
  'EXPECTED',
]);

const GITHUB_SUCCESS_CONCLUSIONS = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);

const GITHUB_FAILING_CONCLUSIONS = new Set([
  'FAILURE',
  'ERROR',
  'TIMED_OUT',
  'ACTION_REQUIRED',
  'STARTUP_FAILURE',
  'CANCELLED',
  'STALE',
]);

const GITLAB_FAILING_STATUSES = new Set(['failed', 'canceled', 'cancelled']);

const GITLAB_PENDING_STATUSES = new Set([
  'running',
  'pending',
  'created',
  'waiting_for_resource',
  'preparing',
  'scheduled',
  'manual',
]);

function summarizeCiCounts(
  failing: number,
  pending: number,
  success: number,
): PullRequestCiChecks | undefined {
  if (failing + pending + success <= 0) {
    return undefined;
  }
  const state: PullRequestCiChecks['state'] =
    failing > 0 ? 'failing' : pending > 0 ? 'pending' : 'passing';
  return { state, failing, pending, success };
}

/**
 * Parse GitHub `statusCheckRollup` (from `gh pr view --json statusCheckRollup`) into
 * aggregate CI check counts and overall state. Handles both `CheckRun` (`status`/`conclusion`)
 * and `StatusContext` (`state`) items as well as nested GraphQL `nodes` shapes.
 */
export function parseGitHubCiChecks(rollup: unknown): PullRequestCiChecks | undefined {
  if (rollup === null || rollup === undefined) {
    return undefined;
  }

  let items: unknown[] | undefined;
  if (Array.isArray(rollup)) {
    items = rollup;
  } else if (isRecord(rollup)) {
    if (Array.isArray(rollup.nodes)) {
      items = rollup.nodes;
    } else if (isRecord(rollup.contexts) && Array.isArray(rollup.contexts.nodes)) {
      items = rollup.contexts.nodes;
    } else {
      const topState = asTrimmedString(rollup.state)?.toUpperCase();
      if (topState === 'SUCCESS') {
        return { state: 'passing', failing: 0, pending: 0, success: 1 };
      }
      if (topState === 'FAILURE' || topState === 'ERROR') {
        return { state: 'failing', failing: 1, pending: 0, success: 0 };
      }
      if (topState === 'PENDING' || topState === 'EXPECTED') {
        return { state: 'pending', failing: 0, pending: 1, success: 0 };
      }
      return undefined;
    }
  } else {
    return undefined;
  }

  let failing = 0;
  let pending = 0;
  let success = 0;

  for (const item of items) {
    if (!isRecord(item)) {
      continue;
    }

    const typename = asTrimmedString(item.__typename)?.toUpperCase();
    const status = asTrimmedString(item.status)?.toUpperCase();
    const conclusion = asTrimmedString(item.conclusion)?.toUpperCase();
    const state = asTrimmedString(item.state)?.toUpperCase();

    if (
      typename === 'STATUSCONTEXT' ||
      (status === undefined && conclusion === undefined && state !== undefined)
    ) {
      if (state === 'SUCCESS') {
        success += 1;
      } else if (state === 'FAILURE' || state === 'ERROR') {
        failing += 1;
      } else if (state === 'PENDING' || state === 'EXPECTED') {
        pending += 1;
      }
      continue;
    }

    // CheckRun semantics: incomplete `status` is pending; `COMPLETED` (or bare conclusion)
    // inspects `conclusion`.
    if (status !== undefined && status !== 'COMPLETED') {
      if (GITHUB_PENDING_STATES.has(status)) {
        pending += 1;
      } else if (GITHUB_FAILING_CONCLUSIONS.has(status)) {
        failing += 1;
      } else if (GITHUB_SUCCESS_CONCLUSIONS.has(status)) {
        success += 1;
      }
      continue;
    }

    if (conclusion !== undefined) {
      if (GITHUB_SUCCESS_CONCLUSIONS.has(conclusion)) {
        success += 1;
      } else if (GITHUB_FAILING_CONCLUSIONS.has(conclusion)) {
        failing += 1;
      } else if (GITHUB_PENDING_STATES.has(conclusion)) {
        pending += 1;
      }
      continue;
    }

    if (status === 'COMPLETED') {
      pending += 1;
    }
  }

  return summarizeCiCounts(failing, pending, success);
}

/**
 * Parse GitLab `glab mr view --output json` pipeline fields (`head_pipeline.status`,
 * fallback `pipeline.status`, or direct pipeline status) into aggregate `PullRequestCiChecks`.
 */
export function parseGitLabCiChecks(input: unknown): PullRequestCiChecks | undefined {
  let rawStatus: string | undefined;

  if (typeof input === 'string') {
    rawStatus = asTrimmedString(input);
  } else if (isRecord(input)) {
    const headStatus = isRecord(input.head_pipeline)
      ? asTrimmedString(input.head_pipeline.status)
      : undefined;
    const pipelineStatus = isRecord(input.pipeline)
      ? asTrimmedString(input.pipeline.status)
      : undefined;
    const directStatus =
      !('head_pipeline' in input) && !('pipeline' in input)
        ? asTrimmedString(input.status)
        : undefined;
    rawStatus = headStatus ?? pipelineStatus ?? directStatus;
  }

  if (rawStatus) {
    const normalized = rawStatus.toLowerCase();
    if (normalized === 'success') {
      return { state: 'passing', failing: 0, pending: 0, success: 1 };
    }
    if (GITLAB_FAILING_STATUSES.has(normalized)) {
      return { state: 'failing', failing: 1, pending: 0, success: 0 };
    }
    if (GITLAB_PENDING_STATUSES.has(normalized)) {
      return { state: 'pending', failing: 0, pending: 1, success: 0 };
    }
    if (normalized === 'skipped') {
      return undefined;
    }
  }

  if (isRecord(input)) {
    const detailed = asTrimmedString(input.detailed_merge_status)?.toLowerCase();
    if (detailed === 'ci_still_running') {
      return { state: 'pending', failing: 0, pending: 1, success: 0 };
    }
    if (detailed === 'ci_must_pass') {
      return { state: 'failing', failing: 1, pending: 0, success: 0 };
    }
  }

  return undefined;
}

/**
 * Parse `gh pr view --json ...` stdout into `PullRequestInfo`, returning `null` for
 * malformed JSON, missing URL/number, or closed/merged pull requests.
 */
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
  const url = asTrimmedString(parsed.url);
  if (num <= 0 || !url) {
    return null;
  }

  const stateUpper = asTrimmedString(parsed.state)?.toUpperCase();
  if (stateUpper === 'CLOSED' || stateUpper === 'MERGED') {
    return null;
  }

  const reviewState =
    asTrimmedString(parsed.reviewDecision) ?? asTrimmedString(parsed.review_state);
  const title = asTrimmedString(parsed.title);
  const isDraft = typeof parsed.isDraft === 'boolean' ? parsed.isDraft : undefined;
  const ciChecks = parseGitHubCiChecks(parsed.statusCheckRollup);

  return {
    number: Math.floor(num),
    url,
    ...(reviewState ? { reviewState } : {}),
    ...(isDraft !== undefined ? { isDraft } : {}),
    ...(title ? { title } : {}),
    ...(ciChecks ? { ciChecks } : {}),
  };
}

/**
 * Parse `glab mr view --output json` stdout (object or single-element array) into
 * `PullRequestInfo`, returning `null` for invalid payloads or closed/merged merge requests.
 */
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
  const url = asTrimmedString(candidate.web_url) ?? asTrimmedString(candidate.url);
  if (num <= 0 || !url) {
    return null;
  }

  const stateUpper = asTrimmedString(candidate.state)?.toUpperCase();
  if (stateUpper === 'CLOSED' || stateUpper === 'MERGED') {
    return null;
  }

  const isDraft = Boolean(candidate.draft ?? candidate.work_in_progress);
  const title = asTrimmedString(candidate.title);
  const reviewState = candidate.approved === true ? 'APPROVED' : stateUpper;
  const ciChecks = parseGitLabCiChecks(candidate);

  return {
    number: Math.floor(num),
    url,
    ...(reviewState ? { reviewState } : {}),
    isDraft,
    ...(title ? { title } : {}),
    ...(ciChecks ? { ciChecks } : {}),
  };
}

function isTransientReviewError(err: unknown, stderr: string): boolean {
  const rec =
    err && typeof err === 'object'
      ? (err as {
          killed?: unknown;
          signal?: unknown;
          code?: unknown;
          name?: unknown;
          message?: unknown;
        })
      : undefined;

  if (rec) {
    if (rec.killed === true) {
      return true;
    }
    if (rec.signal === 'SIGTERM' || rec.signal === 'SIGKILL') {
      return true;
    }
    if (
      rec.code === 'ETIMEDOUT' ||
      rec.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ||
      rec.code === 'ECONNRESET' ||
      rec.code === 'ECONNREFUSED' ||
      rec.code === 'ENOTFOUND' ||
      rec.code === 'EAI_AGAIN' ||
      rec.code === 'ENETUNREACH' ||
      rec.code === 'EHOSTUNREACH' ||
      rec.code === 'EPIPE' ||
      rec.code === 'EAGAIN' ||
      rec.code === 'EMFILE' ||
      rec.code === 'ENFILE' ||
      rec.code === 'ENOMEM'
    ) {
      return true;
    }
    if (rec.name === 'TimeoutError' || rec.name === 'AbortError') {
      return true;
    }
  }

  const text = `${stderr} ${typeof rec?.message === 'string' ? rec.message : ''}`;
  if (
    /no pull requests? found|no open merge requests?|could not find pull request|no merge requests? (?:found|available)/i.test(
      text,
    )
  ) {
    return false;
  }
  return /timed?\s*out|maxBuffer|connection (?:reset|refused|closed|timed out)|could not resolve host|temporary failure|dial tcp|network is unreachable|unexpected EOF|TLS handshake|HTTP 5\d\d|\b50[234]\b|bad gateway|service unavailable|rate limit/i.test(
    text,
  );
}

async function defaultExecCommand(
  command: string,
  args: string[],
  options: { cwd: string; timeoutMs: number; env: NodeJS.ProcessEnv },
): Promise<ReviewCommandResult> {
  try {
    const { stdout } = await execFileAsync(command, args, {
      cwd: options.cwd,
      timeout: options.timeoutMs,
      maxBuffer: MAX_BUFFER_BYTES,
      windowsHide: true,
      env: options.env,
    });
    return { ok: true, stdout: typeof stdout === 'string' ? stdout : '' };
  } catch (err) {
    const stderr =
      err && typeof err === 'object' && typeof (err as { stderr?: unknown }).stderr === 'string'
        ? (err as { stderr: string }).stderr
        : '';
    const transientError = isTransientReviewError(err, stderr);
    return {
      ok: false,
      stdout: '',
      ...(stderr ? { stderr } : {}),
      ...(transientError ? { transientError: true } : {}),
    };
  }
}

function isReviewNetworkAllowed(env: NodeJS.ProcessEnv, allowNetwork?: boolean): boolean {
  if (allowNetwork !== undefined) {
    return allowNetwork;
  }
  const flag = env.XSTATUSLINE_NO_NETWORK?.trim().toLowerCase();
  if (flag === '1' || flag === 'true' || flag === 'yes') {
    return false;
  }
  return true;
}

function mergePrInfo(
  existingPr: PullRequestInfo | undefined,
  probedPr: PullRequestInfo,
): PullRequestInfo {
  if (!existingPr) {
    return probedPr;
  }
  return {
    ...probedPr,
    ...existingPr,
    ...(existingPr.ciChecks
      ? { ciChecks: existingPr.ciChecks }
      : probedPr.ciChecks
        ? { ciChecks: probedPr.ciChecks }
        : {}),
  };
}

function readStalePositiveReviewEntry(
  cacheKey: string,
  options?: { cacheDir?: string; now?: number },
): { pr: PullRequestInfo; sha?: string; positiveFetchedAt: number } | null {
  const now = options?.now ?? Date.now();
  const stale = readCacheEntry<CachedReviewLookup>(
    'review',
    cacheKey,
    STALE_REVIEW_FALLBACK_MAX_AGE_MS,
    {
      cacheDir: options?.cacheDir,
      now,
      allowExpired: true,
    },
  );
  if (!stale?.value.pr) {
    return null;
  }
  const positiveFetchedAt = stale.value.positiveFetchedAt ?? stale.createdAt;
  if (now - positiveFetchedAt > STALE_REVIEW_FALLBACK_MAX_AGE_MS) {
    return null;
  }
  return {
    pr: stale.value.pr,
    sha: stale.value.sha,
    positiveFetchedAt,
  };
}

function readStalePositiveReviewCache(
  cacheKey: string,
  options?: ReviewEnrichOptions,
): PullRequestInfo | null {
  return (
    readStalePositiveReviewEntry(cacheKey, {
      cacheDir: options?.cacheDir,
      now: options?.now,
    })?.pr ?? null
  );
}

async function executeReviewLookup(params: {
  provider: 'github' | 'gitlab';
  canonicalHost: string;
  cwd: string;
  timeoutMs: number;
  baseEnv: NodeJS.ProcessEnv;
  exec: ReviewCommandExecutor;
  cacheKey: string;
  sha?: string;
  positiveTtlMs: number;
  negativeTtlMs: number;
  cacheDir?: string;
  now?: number;
}): Promise<PullRequestInfo | null> {
  const now = params.now ?? Date.now();
  let res: ReviewCommandResult;
  try {
    if (params.provider === 'github') {
      const env =
        params.canonicalHost.toLowerCase() !== 'github.com'
          ? { ...params.baseEnv, GH_HOST: params.canonicalHost }
          : params.baseEnv;
      res = await params.exec(
        'gh',
        ['pr', 'view', '--json', 'number,title,url,state,isDraft,reviewDecision,statusCheckRollup'],
        { cwd: params.cwd, timeoutMs: params.timeoutMs, env },
      );
    } else {
      const env =
        params.canonicalHost.toLowerCase() !== 'gitlab.com'
          ? { ...params.baseEnv, GITLAB_HOST: params.canonicalHost }
          : params.baseEnv;
      res = await params.exec('glab', ['mr', 'view', '--output', 'json'], {
        cwd: params.cwd,
        timeoutMs: params.timeoutMs,
        env,
      });
    }
  } catch (err) {
    // Preserve any existing valid cached PR on unexpected executor exceptions without poisoning disk cache.
    const stalePositive = readStalePositiveReviewEntry(params.cacheKey, {
      cacheDir: params.cacheDir,
      now,
    });
    if (stalePositive) {
      return stalePositive.pr;
    }
    throw err;
  }

  const isTransient =
    !res.ok && (res.transientError === true || isTransientReviewError(undefined, res.stderr ?? ''));
  if (isTransient) {
    const backoffTtlMs = Math.min(DEFAULT_TRANSIENT_BACKOFF_MS, params.negativeTtlMs);
    const stalePositive = readStalePositiveReviewEntry(params.cacheKey, {
      cacheDir: params.cacheDir,
      now,
    });
    if (stalePositive) {
      // Do not overwrite a valid cached PR with `{ pr: null }` on timeout/network failure;
      // retain the stale positive PR with a short retry backoff.
      if (backoffTtlMs > 0) {
        writeCache<CachedReviewLookup>(
          'review',
          params.cacheKey,
          {
            pr: stalePositive.pr,
            ...(params.sha || stalePositive.sha ? { sha: params.sha ?? stalePositive.sha } : {}),
            positiveFetchedAt: stalePositive.positiveFetchedAt,
          },
          backoffTtlMs,
          {
            cacheDir: params.cacheDir,
            now,
          },
        );
      }
      return stalePositive.pr;
    }

    if (backoffTtlMs > 0) {
      writeCache<CachedReviewLookup>(
        'review',
        params.cacheKey,
        {
          pr: null,
          ...(params.sha ? { sha: params.sha } : {}),
        },
        backoffTtlMs,
        {
          cacheDir: params.cacheDir,
          now,
        },
      );
    }
    return null;
  }

  let pr: PullRequestInfo | null = null;
  if (res.ok && res.stdout) {
    if (params.provider === 'github') {
      pr = parseGitHubPrJson(res.stdout);
    } else {
      const parsedMr = parseGitLabMrJson(res.stdout);
      pr = parsedMr ? { ...parsedMr, kind: parsedMr.kind ?? 'mr' } : null;
    }
  }

  const effectivePositiveTtlMs =
    pr?.ciChecks?.state === 'pending'
      ? Math.min(params.positiveTtlMs, DEFAULT_PENDING_CI_TTL_MS)
      : params.positiveTtlMs;

  writeCache<CachedReviewLookup>(
    'review',
    params.cacheKey,
    {
      pr,
      ...(params.sha ? { sha: params.sha } : {}),
      ...(pr ? { positiveFetchedAt: now } : {}),
    },
    pr ? effectivePositiveTtlMs : params.negativeTtlMs,
    {
      cacheDir: params.cacheDir,
      now,
    },
  );

  return pr;
}

function applyResolvedPr(
  status: NormalizedStatusContext,
  existingPr: PullRequestInfo | undefined,
  pr: PullRequestInfo | null,
): NormalizedStatusContext {
  if (!pr) {
    return status;
  }
  return {
    ...status,
    vcs: {
      ...status.vcs,
      type: status.vcs?.type ?? 'git',
      pr: mergePrInfo(existingPr, pr),
    },
  };
}

/**
 * Lazily enrich `status.vcs.pr` (including CI check rollups) via cached `gh` / `glab` lookup
 * (60s pos / 15s neg TTL, 1.5s timeout, never throws). Pipeline invokes this ONLY when
 * `pr-status` or `git-ci-status` is active in the resolved config.
 * When `softTimeoutMs` is set, returns stale cached PR info (or unchanged status if cold)
 * once the soft budget elapses while the deduplicated lookup warms the cache in the background.
 */
export async function enrichReview(
  status: NormalizedStatusContext,
  options?: ReviewEnrichOptions,
): Promise<NormalizedStatusContext> {
  try {
    const existingPr = status.vcs?.pr;
    if (existingPr && (!options?.needCiChecks || existingPr.ciChecks)) {
      return status;
    }

    const startMs = performance.now();
    const softTimeoutMs =
      typeof options?.softTimeoutMs === 'number' &&
      Number.isFinite(options.softTimeoutMs) &&
      options.softTimeoutMs >= 0
        ? Math.floor(options.softTimeoutMs)
        : undefined;
    const deadlineMs = softTimeoutMs !== undefined ? startMs + softTimeoutMs : undefined;

    let cwd: string | undefined;
    if (deadlineMs !== undefined && softTimeoutMs !== undefined && softTimeoutMs > 0) {
      const remainingMs = Math.floor(deadlineMs - performance.now());
      if (remainingMs <= 0) {
        options?.onSoftTimeout?.();
        return status;
      }
      const cwdPromise = resolveWorkspaceCwdAsync(status.workspace);
      cwdPromise.catch(() => {});
      let cwdTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        const timeoutOutcome = new Promise<{ timedOut: true }>((resolve) => {
          cwdTimer = setTimeout(() => resolve({ timedOut: true }), remainingMs);
          cwdTimer.unref?.();
        });
        const cwdOutcome = await Promise.race([
          cwdPromise.then((value) => ({ timedOut: false as const, value })),
          timeoutOutcome,
        ]);
        if (cwdOutcome.timedOut) {
          options?.onSoftTimeout?.();
          return status;
        }
        cwd = cwdOutcome.value;
      } finally {
        if (cwdTimer !== undefined) {
          clearTimeout(cwdTimer);
        }
      }
    } else {
      cwd = await resolveWorkspaceCwdAsync(status.workspace);
    }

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
    const currentSha = status.vcs?.sha?.trim() || undefined;
    const cacheKey = `${provider}:${canonicalHost}:${repoKey}:${branch}`;

    // Pass `positiveTtlMs` here: negative, pending-CI, and transient-backoff lookups were
    // persisted with shorter `expiresAt`, which `readCache` enforces independently before
    // checking `now - createdAt > ttlMs`. Invalidate early whenever HEAD `sha` changes.
    const cached = readCache<CachedReviewLookup>('review', cacheKey, positiveTtlMs, {
      cacheDir: options?.cacheDir,
      now: options?.now,
    });
    if (cached !== null && (!currentSha || cached.sha === currentSha)) {
      return applyResolvedPr(status, existingPr, cached.pr);
    }

    if (!isReviewNetworkAllowed(effectiveEnv, options?.allowNetwork)) {
      return status;
    }

    const exec = options?.execCommand ?? defaultExecCommand;
    const baseEnv: NodeJS.ProcessEnv = {
      ...effectiveEnv,
      NO_COLOR: '1',
      GH_PROMPT_DISABLED: '1',
      GIT_TERMINAL_PROMPT: '0',
    };

    const lookupParams = {
      provider,
      canonicalHost,
      cwd,
      timeoutMs,
      baseEnv,
      exec,
      cacheKey,
      sha: currentSha,
      positiveTtlMs,
      negativeTtlMs,
      cacheDir: options?.cacheDir,
      now: options?.now,
    };

    if (softTimeoutMs === undefined) {
      const pr = await executeReviewLookup(lookupParams);
      return applyResolvedPr(status, existingPr, pr);
    }

    let lookupPromise: Promise<PullRequestInfo | null>;
    if (positiveTtlMs <= 0) {
      lookupPromise = executeReviewLookup(lookupParams);
      lookupPromise.catch(() => {});
    } else {
      const effectiveCacheDir = options?.cacheDir
        ? path.resolve(options.cacheDir)
        : getDefaultCacheDir(effectiveEnv);
      const softKey = `${effectiveCacheDir}::${cacheKey}::${currentSha ?? ''}`;
      const existing = inFlightReviewProbes.get(softKey);
      if (existing) {
        lookupPromise = existing;
      } else {
        lookupPromise = executeReviewLookup(lookupParams);
        lookupPromise.catch(() => {});
        if (inFlightReviewProbes.size >= MAX_IN_FLIGHT_REVIEW_PROBES) {
          const oldestKey = inFlightReviewProbes.keys().next().value;
          if (oldestKey !== undefined) {
            inFlightReviewProbes.delete(oldestKey);
          }
        }
        inFlightReviewProbes.set(softKey, lookupPromise);
        const clearInFlight = (): void => {
          if (inFlightReviewProbes.get(softKey) === lookupPromise) {
            inFlightReviewProbes.delete(softKey);
          }
        };
        void lookupPromise.then(clearInFlight, clearInFlight);
      }
    }

    const remainingMs = deadlineMs !== undefined ? Math.floor(deadlineMs - performance.now()) : 0;
    if (remainingMs > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const timeoutOutcome = new Promise<{ timedOut: true }>((resolve) => {
          timer = setTimeout(() => resolve({ timedOut: true }), remainingMs);
          timer.unref?.();
        });
        const outcome = await Promise.race([
          lookupPromise.then((value) => ({ timedOut: false as const, value })),
          timeoutOutcome,
        ]);
        if (!outcome.timedOut) {
          return applyResolvedPr(status, existingPr, outcome.value);
        }
      } finally {
        if (timer !== undefined) {
          clearTimeout(timer);
        }
      }
    }

    options?.onSoftTimeout?.();
    const stalePr = positiveTtlMs > 0 ? readStalePositiveReviewCache(cacheKey, options) : null;
    return applyResolvedPr(status, existingPr, stalePr);
  } catch {
    return status;
  }
}
