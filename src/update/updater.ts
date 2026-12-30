import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  UPDATE_CHANNELS,
  resolveUpdateSettings,
  type UpdateChannel,
  type UpdateMode,
  type UpdateSettings,
} from '../config/constants.js';
import type { StatuslineConfig } from '../config/schema.js';
import { APP_VERSION } from '../core/version.js';
import { getDefaultCacheDir, isSecureCacheDir } from '../enrichers/cache.js';
import {
  fetchWithProxySupport,
  readBoundedJsonResponse,
  type HttpProxyFetchFn,
} from '../enrichers/http-proxy.js';
import { findExecutableInPath } from '../installers/manager.js';

const execFileAsync = promisify(execFile);

export const PACKAGE_NAME = 'xstatusline';
export const DEFAULT_NPM_REGISTRY = 'https://registry.npmjs.org';
export const DEFAULT_GITHUB_RELEASES_API =
  'https://api.github.com/repos/wanghao9610/xstatusline/releases';
export const UPDATE_HTTP_TIMEOUT_MS = 5_000;
export const UPDATE_EXEC_TIMEOUT_MS = 120_000;
export const UPDATE_LOCK_STALE_MS = 15 * 60 * 1_000;
const UPDATE_LOCK_INIT_GRACE_MS = 2_000;
export const MAX_UPDATE_RESPONSE_BYTES = 512 * 1024;
export const MAX_UPDATE_STATE_BYTES = 128 * 1024;
export const UPDATE_STATE_FILENAME = 'update-state.json';
export const UPDATE_LOCK_FILENAME = 'update-lock.json';

export const UPDATE_METHODS = ['auto', 'npm', 'pnpm', 'yarn', 'bun', 'git'] as const;
export type UpdateMethodOverride = (typeof UPDATE_METHODS)[number];

export const UPDATE_SOURCES = ['auto', 'npm', 'github'] as const;
export type UpdateSourceOverride = (typeof UPDATE_SOURCES)[number];

export type InstallMethod = 'npm' | 'pnpm' | 'yarn' | 'bun' | 'git-repo' | 'npx' | 'unknown';
export type RepoPackageManager = 'pnpm' | 'npm' | 'yarn' | 'bun';
export type ReleaseSource = 'npm' | 'github';

export interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
  raw: string;
}

export interface InstallMethodInfo {
  method: InstallMethod;
  entryPath: string;
  packageRoot?: string;
  packageManagerForRepo?: RepoPackageManager;
  globalBinPath?: string;
  globalBinMismatch?: boolean;
  canAutoUpdate: boolean;
  summary: string;
}

export interface LatestReleaseInfo {
  version: string;
  channel: UpdateChannel;
  source: ReleaseSource;
  releaseUrl?: string;
  publishedAt?: string;
  notes?: string;
  registryUrl?: string;
}

export interface UpdateState {
  lastCheckedAt?: number;
  lastBackgroundSpawnAt?: number;
  currentVersion?: string;
  latestVersion?: string;
  channel?: UpdateChannel;
  source?: ReleaseSource;
  releaseUrl?: string;
  publishedAt?: string;
  notes?: string;
  updateAvailable?: boolean;
  lastError?: string;
  lastAutoUpdateAt?: number;
  lastAutoUpdateFrom?: string;
  lastAutoUpdateTo?: string;
  lastAutoUpdateStatus?: 'success' | 'failed' | 'skipped';
  lastAutoUpdateError?: string;
}

export interface UpdateCheckResult {
  currentVersion: string;
  latestVersion?: string;
  channel: UpdateChannel;
  source?: ReleaseSource;
  releaseUrl?: string;
  publishedAt?: string;
  notes?: string;
  updateAvailable: boolean;
  fromCache: boolean;
  checkedAt?: number;
  skipped?: boolean;
  skipReason?: string;
  error?: string;
  install: InstallMethodInfo;
  state: UpdateState;
}

export interface UpdateStep {
  command: string;
  args: string[];
  cwd?: string;
  display: string;
  label: string;
}

export interface UpdatePlan {
  method: InstallMethod;
  targetVersion?: string;
  targetSpec: string;
  steps: UpdateStep[];
  supported: boolean;
  canAutoUpdate: boolean;
  reason?: string;
  manualCommand?: string;
}

export interface UpdateExecutionResult {
  ok: boolean;
  updated: boolean;
  skipped?: boolean;
  previousVersion: string;
  targetVersion?: string;
  installedVersion?: string;
  plan: UpdatePlan;
  output: string;
  error?: string;
  warnings: string[];
}

export type ExecCommandFn = (
  command: string,
  args: string[],
  options: { cwd?: string; timeoutMs: number; env: NodeJS.ProcessEnv },
) => Promise<{ stdout: string; stderr: string }>;

export type SpawnDetachedFn = (
  command: string,
  args: string[],
  options: { env: NodeJS.ProcessEnv },
) => boolean;

export interface DetectInstallMethodOptions {
  entryPath?: string;
  env?: NodeJS.ProcessEnv;
  envPath?: string;
}

export interface UpdateCheckOptions {
  currentVersion?: string;
  channel?: UpdateChannel;
  checkIntervalHours?: number;
  force?: boolean;
  source?: UpdateSourceOverride;
  registryUrl?: string;
  githubApiUrl?: string;
  cacheDir?: string;
  env?: NodeJS.ProcessEnv;
  now?: number;
  timeoutMs?: number;
  allowNetwork?: boolean;
  isAutomatic?: boolean;
  entryPath?: string;
  fetchImpl?: HttpProxyFetchFn;
  useSystemProxy?: boolean;
}

export interface PlanUpdateOptions {
  methodOverride?: UpdateMethodOverride;
  targetVersion?: string;
  channel?: UpdateChannel;
  registryUrl?: string;
}

export interface ExecuteUpdateOptions {
  currentVersion?: string;
  targetVersion?: string;
  channel?: UpdateChannel;
  methodOverride?: UpdateMethodOverride;
  source?: UpdateSourceOverride;
  registryUrl?: string;
  githubApiUrl?: string;
  force?: boolean;
  dryRun?: boolean;
  isAutomatic?: boolean;
  cacheDir?: string;
  env?: NodeJS.ProcessEnv;
  now?: number;
  entryPath?: string;
  timeoutMs?: number;
  fetchImpl?: HttpProxyFetchFn;
  execImpl?: ExecCommandFn;
  useSystemProxy?: boolean;
}

export interface BackgroundScheduleOptions {
  config?: StatuslineConfig;
  updateSettings?: UpdateSettings;
  configPath?: string;
  cacheDir?: string;
  env?: NodeJS.ProcessEnv;
  now?: number;
  entryPath?: string;
  onlyWhenAuto?: boolean;
  spawnImpl?: SpawnDetachedFn;
}

const STRICT_SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/;
const VALID_PRERELEASE_ID_RE = /^[0-9A-Za-z-]+$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function isTruthyFlag(raw: string | undefined): boolean {
  if (!raw) return false;
  const lowered = raw.trim().toLowerCase();
  return lowered === '1' || lowered === 'true' || lowered === 'yes';
}

export function isNoNetworkEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return isTruthyFlag(env.XSTATUSLINE_NO_NETWORK);
}

export function isUpdateCheckDisabledByEnv(
  env: NodeJS.ProcessEnv = process.env,
  isAutomatic = true,
): { disabled: boolean; reason?: string } {
  if (isNoNetworkEnv(env)) {
    return { disabled: true, reason: 'XSTATUSLINE_NO_NETWORK is enabled' };
  }
  if (isAutomatic && isTruthyFlag(env.XSTATUSLINE_NO_UPDATE_CHECK)) {
    return { disabled: true, reason: 'XSTATUSLINE_NO_UPDATE_CHECK is enabled' };
  }
  if (isAutomatic && isTruthyFlag(env.CI)) {
    return { disabled: true, reason: 'CI environment detected' };
  }
  if (isAutomatic && isTruthyFlag(env.VITEST)) {
    return { disabled: true, reason: 'test environment detected' };
  }
  return { disabled: false };
}

/**
 * Parse a strict SemVer 2.0 string (optional leading `v`). Returns `null` for malformed input.
 */
export function parseSemver(raw: string): ParsedSemver | null {
  const trimmed = raw.trim();
  const match = STRICT_SEMVER_RE.exec(trimmed);
  if (!match) {
    return null;
  }
  const major = Number.parseInt(match[1]!, 10);
  const minor = Number.parseInt(match[2]!, 10);
  const patch = Number.parseInt(match[3]!, 10);
  if (
    !Number.isSafeInteger(major) ||
    !Number.isSafeInteger(minor) ||
    !Number.isSafeInteger(patch)
  ) {
    return null;
  }
  const preRaw = match[4];
  let prerelease: string[] = [];
  if (preRaw !== undefined) {
    prerelease = preRaw.split('.');
    if (prerelease.some((id) => id.length === 0 || !VALID_PRERELEASE_ID_RE.test(id))) {
      return null;
    }
  }
  const normalized = trimmed.startsWith('v') ? trimmed.slice(1) : trimmed;
  return { major, minor, patch, prerelease, raw: normalized };
}

/**
 * Compare two SemVer 2.0 strings. Returns `-1` if `a < b`, `0` if equal, `1` if `a > b`.
 */
export function compareSemver(a: string, b: string): -1 | 0 | 1 {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) {
    if (a === b) return 0;
    return a < b ? -1 : 1;
  }
  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;

  const aPre = pa.prerelease;
  const bPre = pb.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;

  const len = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < len; i += 1) {
    const ai = aPre[i];
    const bi = bPre[i];
    if (ai === undefined) return -1;
    if (bi === undefined) return 1;
    if (ai === bi) continue;

    const aNum = /^\d+$/.test(ai);
    const bNum = /^\d+$/.test(bi);
    if (aNum && bNum) {
      const an = Number.parseInt(ai, 10);
      const bn = Number.parseInt(bi, 10);
      if (an !== bn) return an < bn ? -1 : 1;
    } else if (aNum && !bNum) {
      return -1;
    } else if (!aNum && bNum) {
      return 1;
    } else {
      return ai < bi ? -1 : 1;
    }
  }
  return 0;
}

export function isNewerVersion(candidate: string, current: string): boolean {
  const parsedCandidate = parseSemver(candidate);
  const parsedCurrent = parseSemver(current);
  if (!parsedCandidate || !parsedCurrent) {
    return false;
  }
  return compareSemver(parsedCandidate.raw, parsedCurrent.raw) > 0;
}

function isLoopbackHost(hostname: string): boolean {
  const clean = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return clean === 'localhost' || clean === '127.0.0.1' || clean === '::1';
}

/**
 * Validate remote HTTP endpoint URLs: allow `https:` anywhere and `http:` strictly on loopback
 * (preventing accidental cleartext registry downgrade while supporting local test servers).
 */
export function validateSafeHttpUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol === 'https:') {
      return parsed.toString().replace(/\/+$/, '');
    }
    if (parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname)) {
      return parsed.toString().replace(/\/+$/, '');
    }
    return null;
  } catch {
    return null;
  }
}

export function resolveRegistryUrl(
  override?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const candidate =
    asNonEmptyString(override) ??
    asNonEmptyString(env.XSTATUSLINE_UPDATE_REGISTRY) ??
    asNonEmptyString(env.NPM_CONFIG_REGISTRY) ??
    asNonEmptyString(env.npm_config_registry) ??
    DEFAULT_NPM_REGISTRY;
  return validateSafeHttpUrl(candidate) ?? DEFAULT_NPM_REGISTRY;
}

function resolveGithubApiUrl(override?: string, env: NodeJS.ProcessEnv = process.env): string {
  const candidate =
    asNonEmptyString(override) ??
    asNonEmptyString(env.XSTATUSLINE_UPDATE_GITHUB_API) ??
    DEFAULT_GITHUB_RELEASES_API;
  return validateSafeHttpUrl(candidate) ?? DEFAULT_GITHUB_RELEASES_API;
}

export function resolveCliEntryPath(explicitPath?: string): string {
  if (explicitPath) {
    try {
      return fs.realpathSync(explicitPath);
    } catch {
      return path.resolve(explicitPath);
    }
  }
  try {
    const thisFile = fileURLToPath(import.meta.url);
    const dir = path.dirname(thisFile);
    // In bundled `dist/cli.js` (or `dist/chunks/*.js`), locate `cli.js`
    const directCli = path.join(dir, 'cli.js');
    if (fs.existsSync(directCli)) {
      return fs.realpathSync(directCli);
    }
    const parentCli = path.resolve(dir, '..', 'cli.js');
    if (fs.existsSync(parentCli)) {
      return fs.realpathSync(parentCli);
    }
    if (process.argv[1]) {
      return fs.realpathSync(process.argv[1]);
    }
    return fs.realpathSync(thisFile);
  } catch {
    return path.resolve(process.argv[1] ?? '.');
  }
}

function findPackageRoot(startPath: string): string | undefined {
  let current = startPath;
  try {
    const stat = fs.statSync(current);
    if (!stat.isDirectory()) {
      current = path.dirname(current);
    }
  } catch {
    current = path.dirname(current);
  }

  for (let depth = 0; depth < 6; depth += 1) {
    const pkgPath = path.join(current, 'package.json');
    if (fs.existsSync(pkgPath)) {
      try {
        const raw = fs.readFileSync(pkgPath, 'utf8');
        const parsed = JSON.parse(raw) as { name?: unknown };
        if (parsed.name === PACKAGE_NAME) {
          return current;
        }
      } catch {
        // Keep walking up
      }
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return undefined;
}

function detectRepoPackageManager(repoRoot: string): RepoPackageManager {
  if (fs.existsSync(path.join(repoRoot, 'pnpm-lock.yaml'))) {
    return 'pnpm';
  }
  if (
    fs.existsSync(path.join(repoRoot, 'bun.lock')) ||
    fs.existsSync(path.join(repoRoot, 'bun.lockb'))
  ) {
    return 'bun';
  }
  if (fs.existsSync(path.join(repoRoot, 'yarn.lock'))) {
    return 'yarn';
  }
  return 'npm';
}

function normalizePathForMatch(p: string): string {
  return p.replace(/\\/g, '/').toLowerCase();
}

/**
 * Inspect how `xstatusline` is installed (npm/pnpm/yarn/bun global, npx/dlx cache, or local Git repo).
 */
export function detectInstallMethod(options: DetectInstallMethodOptions = {}): InstallMethodInfo {
  const env = options.env ?? process.env;
  const entryPath = resolveCliEntryPath(options.entryPath);
  const norm = normalizePathForMatch(entryPath);
  const packageRoot = findPackageRoot(entryPath);

  const envPath = options.envPath !== undefined ? options.envPath : env.PATH;
  const globalBinPath =
    findExecutableInPath('xsl', envPath) ?? findExecutableInPath('xstatusline', envPath);
  let resolvedGlobalBin: string | undefined;
  if (globalBinPath) {
    try {
      resolvedGlobalBin = fs.realpathSync(globalBinPath);
    } catch {
      resolvedGlobalBin = path.resolve(globalBinPath);
    }
  }

  // 1. Ephemeral npx / pnpm dlx / bunx execution caches
  if (
    norm.includes('/_npx/') ||
    norm.includes('/npm-cache/_npx/') ||
    norm.includes('/pnpm/dlx/') ||
    norm.includes('/dlx-') ||
    norm.includes('/.bun/install/cache/')
  ) {
    return {
      method: 'npx',
      entryPath,
      packageRoot,
      globalBinPath,
      canAutoUpdate: false,
      summary: 'ephemeral npx/dlx cache (always runs latest with `npx -y xstatusline@latest`)',
    };
  }

  // 2. Local Git repository checkout (direct `node dist/cli.js` or `npm link` from clone)
  if (packageRoot && fs.existsSync(path.join(packageRoot, '.git'))) {
    const repoPm = detectRepoPackageManager(packageRoot);
    const globalBinMismatch = Boolean(
      resolvedGlobalBin && normalizePathForMatch(resolvedGlobalBin) !== norm,
    );
    return {
      method: 'git-repo',
      entryPath,
      packageRoot,
      packageManagerForRepo: repoPm,
      globalBinPath,
      globalBinMismatch,
      canAutoUpdate: false,
      summary: `git source checkout (${packageRoot}, ${repoPm})`,
    };
  }

  // 3. Global package managers
  if (
    norm.includes('/pnpm/global/') ||
    norm.includes('/.local/share/pnpm/') ||
    norm.includes('/library/pnpm/') ||
    norm.includes('/pnpm-global/')
  ) {
    return {
      method: 'pnpm',
      entryPath,
      packageRoot,
      globalBinPath,
      canAutoUpdate: true,
      summary: 'pnpm global package',
    };
  }

  if (norm.includes('/.bun/install/global/') || norm.includes('/bun/install/global/')) {
    return {
      method: 'bun',
      entryPath,
      packageRoot,
      globalBinPath,
      canAutoUpdate: true,
      summary: 'bun global package',
    };
  }

  if (
    norm.includes('/yarn/global/') ||
    norm.includes('/.config/yarn/global/') ||
    norm.includes('/.yarn/global/')
  ) {
    return {
      method: 'yarn',
      entryPath,
      packageRoot,
      globalBinPath,
      canAutoUpdate: true,
      summary: 'yarn global package',
    };
  }

  if (norm.includes('/node_modules/xstatusline/')) {
    return {
      method: 'npm',
      entryPath,
      packageRoot,
      globalBinPath,
      canAutoUpdate: true,
      summary: 'npm global package',
    };
  }

  return {
    method: 'unknown',
    entryPath,
    packageRoot,
    globalBinPath,
    canAutoUpdate: false,
    summary: `custom path (${entryPath})`,
  };
}

function ensurePrivateCacheDir(
  explicitDir?: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const dir = explicitDir ?? getDefaultCacheDir(env);
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!isSecureCacheDir(dir, { requirePrivateMode: false })) {
      return null;
    }
    if (process.platform !== 'win32') {
      try {
        const stat = fs.lstatSync(dir);
        if ((stat.mode & 0o077) !== 0) {
          fs.chmodSync(dir, 0o700);
        }
      } catch {
        // Ignore chmod errors on non-POSIX mounts
      }
    }
    return dir;
  } catch {
    return null;
  }
}

export function getUpdateStatePath(
  options: { cacheDir?: string; env?: NodeJS.ProcessEnv } = {},
): string {
  const dir = options.cacheDir ?? getDefaultCacheDir(options.env);
  return path.join(dir, UPDATE_STATE_FILENAME);
}

/**
 * Synchronously read cached update state without throwing. Fast (<0.2ms) for status/doctor/TUI.
 */
export function readUpdateState(
  options: { cacheDir?: string; env?: NodeJS.ProcessEnv } = {},
): UpdateState {
  const filePath = getUpdateStatePath(options);
  try {
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_UPDATE_STATE_BYTES) {
      return {};
    }
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (!isPlainObject(parsed)) {
      return {};
    }
    const state: UpdateState = {};
    if (typeof parsed.lastCheckedAt === 'number' && Number.isFinite(parsed.lastCheckedAt)) {
      state.lastCheckedAt = parsed.lastCheckedAt;
    }
    if (
      typeof parsed.lastBackgroundSpawnAt === 'number' &&
      Number.isFinite(parsed.lastBackgroundSpawnAt)
    ) {
      state.lastBackgroundSpawnAt = parsed.lastBackgroundSpawnAt;
    }
    const currentVersion = asNonEmptyString(parsed.currentVersion);
    if (currentVersion) state.currentVersion = currentVersion;
    const latestVersion = asNonEmptyString(parsed.latestVersion);
    if (latestVersion) state.latestVersion = latestVersion;
    if (
      typeof parsed.channel === 'string' &&
      (UPDATE_CHANNELS as readonly string[]).includes(parsed.channel)
    ) {
      state.channel = parsed.channel as UpdateChannel;
    }
    if (parsed.source === 'npm' || parsed.source === 'github') {
      state.source = parsed.source;
    }
    const releaseUrl = asNonEmptyString(parsed.releaseUrl);
    if (releaseUrl) state.releaseUrl = releaseUrl;
    const publishedAt = asNonEmptyString(parsed.publishedAt);
    if (publishedAt) state.publishedAt = publishedAt;
    const notes = asNonEmptyString(parsed.notes);
    if (notes) state.notes = notes;
    if (typeof parsed.updateAvailable === 'boolean') {
      state.updateAvailable = parsed.updateAvailable;
    }
    const lastError = asNonEmptyString(parsed.lastError);
    if (lastError) state.lastError = lastError;
    if (typeof parsed.lastAutoUpdateAt === 'number' && Number.isFinite(parsed.lastAutoUpdateAt)) {
      state.lastAutoUpdateAt = parsed.lastAutoUpdateAt;
    }
    const lastAutoUpdateFrom = asNonEmptyString(parsed.lastAutoUpdateFrom);
    if (lastAutoUpdateFrom) state.lastAutoUpdateFrom = lastAutoUpdateFrom;
    const lastAutoUpdateTo = asNonEmptyString(parsed.lastAutoUpdateTo);
    if (lastAutoUpdateTo) state.lastAutoUpdateTo = lastAutoUpdateTo;
    if (
      parsed.lastAutoUpdateStatus === 'success' ||
      parsed.lastAutoUpdateStatus === 'failed' ||
      parsed.lastAutoUpdateStatus === 'skipped'
    ) {
      state.lastAutoUpdateStatus = parsed.lastAutoUpdateStatus;
    }
    const lastAutoUpdateError = asNonEmptyString(parsed.lastAutoUpdateError);
    if (lastAutoUpdateError) state.lastAutoUpdateError = lastAutoUpdateError;
    return state;
  } catch {
    return {};
  }
}

export function writeUpdateState(
  state: UpdateState,
  options: { cacheDir?: string; env?: NodeJS.ProcessEnv } = {},
): boolean {
  const dir = ensurePrivateCacheDir(options.cacheDir, options.env);
  if (!dir) {
    return false;
  }
  const filePath = path.join(dir, UPDATE_STATE_FILENAME);
  const tmpPath = path.join(
    dir,
    `.${UPDATE_STATE_FILENAME}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`,
  );
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    fs.renameSync(tmpPath, filePath);
    if (process.platform !== 'win32') {
      try {
        fs.chmodSync(filePath, 0o600);
      } catch {
        // Ignore chmod failure
      }
    }
    return true;
  } catch {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // Ignore cleanup failure
    }
    return false;
  }
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === 'EPERM';
  }
}

export function isUpdateLockActive(
  options: { cacheDir?: string; env?: NodeJS.ProcessEnv; now?: number } = {},
): boolean {
  const dir = options.cacheDir ?? getDefaultCacheDir(options.env);
  const lockPath = path.join(dir, UPDATE_LOCK_FILENAME);
  const now = options.now ?? Date.now();
  try {
    const stat = fs.lstatSync(lockPath);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      return false;
    }
    const raw = fs.readFileSync(lockPath, 'utf8');
    let parsed: { pid?: unknown; createdAt?: unknown } | null = null;
    try {
      const candidate = JSON.parse(raw) as unknown;
      if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
        parsed = candidate as { pid?: unknown; createdAt?: unknown };
      }
    } catch {
      parsed = null;
    }
    if (!parsed) {
      // Treat a freshly-created empty/partially-written lock file as active during the short
      // initialization grace window so concurrent readers never unlink a live lock mid-write.
      const realAgeMs = Date.now() - stat.mtimeMs;
      const effectiveAgeMs =
        options.now !== undefined ? Math.max(realAgeMs, now - stat.mtimeMs) : realAgeMs;
      return effectiveAgeMs < UPDATE_LOCK_INIT_GRACE_MS;
    }
    const createdAt = typeof parsed.createdAt === 'number' ? parsed.createdAt : stat.mtimeMs;
    if (now - createdAt > UPDATE_LOCK_STALE_MS) {
      return false;
    }
    if (typeof parsed.pid === 'number' && !isProcessAlive(parsed.pid)) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function acquireUpdateLock(
  options: { cacheDir?: string; env?: NodeJS.ProcessEnv; now?: number } = {},
): (() => void) | null {
  const dir = ensurePrivateCacheDir(options.cacheDir, options.env);
  if (!dir) {
    return null;
  }
  const lockPath = path.join(dir, UPDATE_LOCK_FILENAME);
  const now = options.now ?? Date.now();
  const token = crypto.randomBytes(12).toString('hex');
  const payload = JSON.stringify({ pid: process.pid, createdAt: now, token });

  const tryCreate = (): 'created' | 'exists' | 'error' => {
    let fd: number;
    try {
      fd = fs.openSync(lockPath, 'wx', 0o600);
    } catch (err) {
      return (err as NodeJS.ErrnoException)?.code === 'EEXIST' ? 'exists' : 'error';
    }
    try {
      fs.writeFileSync(fd, payload, 'utf8');
      return 'created';
    } catch {
      try {
        fs.rmSync(lockPath, { force: true });
      } catch {
        // Ignore cleanup failure
      }
      return 'error';
    } finally {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close failure
      }
    }
  };

  const firstAttempt = tryCreate();
  if (firstAttempt === 'error') {
    return null;
  }
  if (firstAttempt === 'exists') {
    // Check if existing lock is stale or belongs to a dead process
    if (isUpdateLockActive({ cacheDir: dir, env: options.env, now })) {
      return null;
    }
    try {
      fs.rmSync(lockPath, { force: true });
    } catch {
      return null;
    }
    if (tryCreate() !== 'created') {
      return null;
    }
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    try {
      const stat = fs.lstatSync(lockPath);
      if (!stat.isFile() || stat.isSymbolicLink()) {
        return;
      }
      const raw = fs.readFileSync(lockPath, 'utf8');
      const parsed = JSON.parse(raw) as { pid?: unknown; createdAt?: unknown; token?: unknown };
      if (parsed.token !== token || parsed.pid !== process.pid || parsed.createdAt !== now) {
        return;
      }
      fs.rmSync(lockPath, { force: true });
    } catch {
      // Ignore cleanup errors
    }
  };
}

function summarizeReleaseNotes(rawBody: unknown): string | undefined {
  const text = asNonEmptyString(rawBody);
  if (!text) return undefined;
  const firstLines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('<!--'))
    .slice(0, 3)
    .join(' ');
  return firstLines.length > 180 ? `${firstLines.slice(0, 177)}...` : firstLines || undefined;
}

async function fetchLatestFromNpm(
  channel: UpdateChannel,
  registryUrl: string,
  options: {
    env: NodeJS.ProcessEnv;
    timeoutMs: number;
    fetchImpl?: HttpProxyFetchFn;
    useSystemProxy?: boolean;
  },
): Promise<LatestReleaseInfo> {
  const url = `${registryUrl}/${encodeURIComponent(PACKAGE_NAME)}`;
  const response = await fetchWithProxySupport(
    url,
    {
      Accept: 'application/vnd.npm.install-v1+json, application/json',
      'User-Agent': `${PACKAGE_NAME}/${APP_VERSION}`,
    },
    options.timeoutMs,
    options.env,
    {
      maxResponseBytes: MAX_UPDATE_RESPONSE_BYTES,
      directFetch: options.fetchImpl,
      useSystemProxy: options.useSystemProxy ?? false,
      redirect: 'follow',
    },
  );
  if (!response.ok) {
    throw new Error(`npm registry returned HTTP ${response.status}`);
  }
  const data = await readBoundedJsonResponse(response, MAX_UPDATE_RESPONSE_BYTES);
  if (!isPlainObject(data) || !isPlainObject(data['dist-tags'])) {
    throw new Error('npm registry response missing dist-tags');
  }
  const distTags = data['dist-tags'] as Record<string, unknown>;
  const rawVersion =
    asNonEmptyString(distTags[channel]) ??
    (channel !== 'latest' ? asNonEmptyString(distTags.latest) : undefined);
  const parsed = rawVersion ? parseSemver(rawVersion) : null;
  if (!parsed) {
    throw new Error(`npm registry returned invalid semver for channel "${channel}"`);
  }

  let publishedAt: string | undefined;
  if (isPlainObject(data.time)) {
    publishedAt = asNonEmptyString((data.time as Record<string, unknown>)[parsed.raw]);
  }
  const releaseUrl =
    registryUrl === DEFAULT_NPM_REGISTRY
      ? `https://www.npmjs.com/package/${PACKAGE_NAME}/v/${parsed.raw}`
      : `${registryUrl}/${PACKAGE_NAME}`;

  return {
    version: parsed.raw,
    channel,
    source: 'npm',
    releaseUrl,
    publishedAt,
    registryUrl,
  };
}

async function fetchLatestFromGithub(
  channel: UpdateChannel,
  githubApiUrl: string,
  options: {
    env: NodeJS.ProcessEnv;
    timeoutMs: number;
    fetchImpl?: HttpProxyFetchFn;
    useSystemProxy?: boolean;
  },
): Promise<LatestReleaseInfo> {
  const endpoint = channel === 'latest' ? `${githubApiUrl}/latest` : `${githubApiUrl}?per_page=10`;
  const response = await fetchWithProxySupport(
    endpoint,
    {
      Accept: 'application/vnd.github+json',
      'User-Agent': `${PACKAGE_NAME}/${APP_VERSION}`,
    },
    options.timeoutMs,
    options.env,
    {
      maxResponseBytes: MAX_UPDATE_RESPONSE_BYTES,
      directFetch: options.fetchImpl,
      useSystemProxy: options.useSystemProxy ?? false,
      redirect: 'follow',
    },
  );
  if (!response.ok) {
    throw new Error(`GitHub Releases API returned HTTP ${response.status}`);
  }
  const data = await readBoundedJsonResponse(response, MAX_UPDATE_RESPONSE_BYTES);

  const pickRelease = (entry: unknown): LatestReleaseInfo | null => {
    if (!isPlainObject(entry) || entry.draft === true) return null;
    const tag = asNonEmptyString(entry.tag_name) ?? asNonEmptyString(entry.name);
    const parsed = tag ? parseSemver(tag) : null;
    if (!parsed) return null;
    return {
      version: parsed.raw,
      channel,
      source: 'github',
      releaseUrl: asNonEmptyString(entry.html_url),
      publishedAt: asNonEmptyString(entry.published_at),
      notes: summarizeReleaseNotes(entry.body),
    };
  };

  if (channel === 'latest') {
    const info = pickRelease(data);
    if (!info) {
      throw new Error('GitHub latest release missing valid semver tag');
    }
    return info;
  }

  if (!Array.isArray(data)) {
    throw new Error('GitHub releases list response was not an array');
  }

  // Prefer matching prerelease channel tag (e.g. `-beta.` / `-next.`), else highest valid release
  const candidates = data
    .map((entry) => pickRelease(entry))
    .filter((item): item is LatestReleaseInfo => item !== null);
  if (candidates.length === 0) {
    throw new Error(`No valid GitHub releases found for channel "${channel}"`);
  }

  const channelMatched = candidates.filter((item) =>
    item.version.toLowerCase().includes(`-${channel}`),
  );
  const pool = channelMatched.length > 0 ? channelMatched : candidates;
  pool.sort((a, b) => compareSemver(b.version, a.version));
  return pool[0]!;
}

/**
 * Resolve the latest release from npm Registry (primary) with automatic GitHub Releases fallback.
 */
export async function fetchLatestRelease(
  options: {
    channel?: UpdateChannel;
    source?: UpdateSourceOverride;
    registryUrl?: string;
    githubApiUrl?: string;
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
    fetchImpl?: HttpProxyFetchFn;
    useSystemProxy?: boolean;
  } = {},
): Promise<LatestReleaseInfo> {
  const env = options.env ?? process.env;
  const channel = options.channel ?? 'latest';
  const source = options.source ?? 'auto';
  const timeoutMs = options.timeoutMs ?? UPDATE_HTTP_TIMEOUT_MS;
  const registryUrl = resolveRegistryUrl(options.registryUrl, env);
  const githubApiUrl = resolveGithubApiUrl(options.githubApiUrl, env);

  const reqOpts = {
    env,
    timeoutMs,
    fetchImpl: options.fetchImpl,
    useSystemProxy: options.useSystemProxy,
  };

  if (source === 'npm') {
    return fetchLatestFromNpm(channel, registryUrl, reqOpts);
  }
  if (source === 'github') {
    return fetchLatestFromGithub(channel, githubApiUrl, reqOpts);
  }

  let npmErr: Error | undefined;
  try {
    return await fetchLatestFromNpm(channel, registryUrl, reqOpts);
  } catch (err) {
    npmErr = err instanceof Error ? err : new Error(String(err));
  }

  try {
    return await fetchLatestFromGithub(channel, githubApiUrl, reqOpts);
  } catch (ghErr) {
    const ghMessage = ghErr instanceof Error ? ghErr.message : String(ghErr);
    throw new Error(`npm (${npmErr.message}); GitHub fallback (${ghMessage})`, { cause: ghErr });
  }
}

/**
 * Check for updates using private disk cache (TTL = `checkIntervalHours`) unless `force: true`.
 */
export async function checkForUpdates(
  options: UpdateCheckOptions = {},
): Promise<UpdateCheckResult> {
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now();
  const currentVersion = options.currentVersion ?? APP_VERSION;
  const channel = options.channel ?? 'latest';
  const checkIntervalHours = options.checkIntervalHours ?? 24;
  const install = detectInstallMethod({ entryPath: options.entryPath, env });
  const existingState = readUpdateState({ cacheDir: options.cacheDir, env });

  const intervalMs = Math.max(1, checkIntervalHours) * 3_600_000;
  const cacheFresh =
    !options.force &&
    existingState.lastCheckedAt !== undefined &&
    now - existingState.lastCheckedAt >= 0 &&
    now - existingState.lastCheckedAt < intervalMs &&
    existingState.channel === channel &&
    !existingState.lastError &&
    Boolean(existingState.latestVersion);

  if (cacheFresh && existingState.latestVersion) {
    const updateAvailable = isNewerVersion(existingState.latestVersion, currentVersion);
    return {
      currentVersion,
      latestVersion: existingState.latestVersion,
      channel,
      source: existingState.source,
      releaseUrl: existingState.releaseUrl,
      publishedAt: existingState.publishedAt,
      notes: existingState.notes,
      updateAvailable,
      fromCache: true,
      checkedAt: existingState.lastCheckedAt,
      install,
      state: existingState,
    };
  }

  const cachedMatchesChannel =
    existingState.channel === undefined || existingState.channel === channel;
  const cachedLatestVersion = cachedMatchesChannel ? existingState.latestVersion : undefined;
  const cachedSource = cachedMatchesChannel ? existingState.source : undefined;
  const cachedReleaseUrl = cachedMatchesChannel ? existingState.releaseUrl : undefined;
  const cachedPublishedAt = cachedMatchesChannel ? existingState.publishedAt : undefined;
  const cachedNotes = cachedMatchesChannel ? existingState.notes : undefined;

  if (options.allowNetwork === false) {
    return {
      currentVersion,
      latestVersion: cachedLatestVersion,
      channel,
      source: cachedSource,
      releaseUrl: cachedReleaseUrl,
      publishedAt: cachedPublishedAt,
      notes: cachedNotes,
      updateAvailable: cachedLatestVersion
        ? isNewerVersion(cachedLatestVersion, currentVersion)
        : false,
      fromCache: Boolean(cachedLatestVersion),
      checkedAt: existingState.lastCheckedAt,
      skipped: true,
      skipReason: 'network disabled',
      install,
      state: existingState,
    };
  }

  const envGate = isUpdateCheckDisabledByEnv(env, options.isAutomatic ?? false);
  if (envGate.disabled) {
    return {
      currentVersion,
      latestVersion: cachedLatestVersion,
      channel,
      source: cachedSource,
      releaseUrl: cachedReleaseUrl,
      publishedAt: cachedPublishedAt,
      notes: cachedNotes,
      updateAvailable: cachedLatestVersion
        ? isNewerVersion(cachedLatestVersion, currentVersion)
        : false,
      fromCache: Boolean(cachedLatestVersion),
      checkedAt: existingState.lastCheckedAt,
      skipped: true,
      skipReason: envGate.reason,
      install,
      state: existingState,
    };
  }

  try {
    const latest = await fetchLatestRelease({
      channel,
      source: options.source,
      registryUrl: options.registryUrl,
      githubApiUrl: options.githubApiUrl,
      env,
      timeoutMs: options.timeoutMs,
      fetchImpl: options.fetchImpl,
      useSystemProxy: options.useSystemProxy,
    });
    const updateAvailable = isNewerVersion(latest.version, currentVersion);
    const nextState: UpdateState = {
      ...existingState,
      lastCheckedAt: now,
      currentVersion,
      latestVersion: latest.version,
      channel,
      source: latest.source,
      releaseUrl: latest.releaseUrl,
      publishedAt: latest.publishedAt,
      notes: latest.notes,
      updateAvailable,
      lastError: undefined,
    };
    writeUpdateState(nextState, { cacheDir: options.cacheDir, env });
    return {
      currentVersion,
      latestVersion: latest.version,
      channel,
      source: latest.source,
      releaseUrl: latest.releaseUrl,
      publishedAt: latest.publishedAt,
      notes: latest.notes,
      updateAvailable,
      fromCache: false,
      checkedAt: now,
      install,
      state: nextState,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const channelChanged = existingState.channel !== undefined && existingState.channel !== channel;
    const nextState: UpdateState = channelChanged
      ? {
          ...existingState,
          lastCheckedAt: now,
          currentVersion,
          channel,
          latestVersion: undefined,
          source: undefined,
          releaseUrl: undefined,
          publishedAt: undefined,
          notes: undefined,
          updateAvailable: undefined,
          lastError: msg,
        }
      : {
          ...existingState,
          lastCheckedAt: now,
          currentVersion,
          channel,
          lastError: msg,
        };
    writeUpdateState(nextState, { cacheDir: options.cacheDir, env });
    return {
      currentVersion,
      latestVersion: cachedLatestVersion,
      channel,
      source: cachedSource,
      releaseUrl: cachedReleaseUrl,
      publishedAt: cachedPublishedAt,
      notes: cachedNotes,
      updateAvailable: cachedLatestVersion
        ? isNewerVersion(cachedLatestVersion, currentVersion)
        : false,
      fromCache: false,
      checkedAt: now,
      error: msg,
      install,
      state: nextState,
    };
  }
}

function resolvePlatformBin(cmd: string): string {
  if (process.platform === 'win32' && (cmd === 'npm' || cmd === 'pnpm' || cmd === 'yarn')) {
    return `${cmd}.cmd`;
  }
  return cmd;
}

function formatStepDisplay(command: string, args: string[], cwd?: string): string {
  const joined = [command, ...args].join(' ');
  return cwd ? `(cd ${cwd} && ${joined})` : joined;
}

/**
 * Pure update planner: translates detected install method + target spec into explicit argv steps.
 */
export function planUpdateExecution(
  install: InstallMethodInfo,
  options: PlanUpdateOptions = {},
): UpdatePlan {
  const channel = options.channel ?? 'latest';
  const rawTarget = options.targetVersion?.trim();
  let normalizedVersion: string | undefined;
  if (rawTarget) {
    const parsed = parseSemver(rawTarget);
    if (!parsed) {
      return {
        method: install.method,
        targetSpec: `${PACKAGE_NAME}@${channel}`,
        steps: [],
        supported: false,
        canAutoUpdate: false,
        reason: `Invalid target version "${rawTarget}". Expected strict SemVer (e.g. 0.2.0).`,
      };
    }
    normalizedVersion = parsed.raw;
  }

  const targetTag = normalizedVersion ?? channel;
  const targetSpec = `${PACKAGE_NAME}@${targetTag}`;
  const override = options.methodOverride ?? 'auto';
  const effectiveMethod: InstallMethod =
    override === 'auto' ? install.method : override === 'git' ? 'git-repo' : override;

  const registryArgs =
    options.registryUrl && options.registryUrl !== DEFAULT_NPM_REGISTRY
      ? ['--registry', options.registryUrl]
      : [];

  if (effectiveMethod === 'npx') {
    return {
      method: 'npx',
      targetVersion: normalizedVersion,
      targetSpec,
      steps: [],
      supported: false,
      canAutoUpdate: false,
      reason: 'Running from ephemeral npx/dlx cache; in-place self-update does not apply.',
      manualCommand: `npx -y ${targetSpec}`,
    };
  }

  if (effectiveMethod === 'unknown') {
    return {
      method: 'unknown',
      targetVersion: normalizedVersion,
      targetSpec,
      steps: [],
      supported: false,
      canAutoUpdate: false,
      reason:
        'Could not determine package manager automatically. Pass --method <npm|pnpm|yarn|bun|git>.',
      manualCommand: `npm install -g ${targetSpec}`,
    };
  }

  if (effectiveMethod === 'git-repo') {
    const repoRoot = install.packageRoot;
    if (!repoRoot || !fs.existsSync(path.join(repoRoot, '.git'))) {
      return {
        method: 'git-repo',
        targetVersion: normalizedVersion,
        targetSpec,
        steps: [],
        supported: false,
        canAutoUpdate: false,
        reason: 'Git update requested, but no local git repository root was found for xstatusline.',
        manualCommand: `npm install -g ${targetSpec}`,
      };
    }
    const pm = install.packageManagerForRepo ?? detectRepoPackageManager(repoRoot);
    const installArgs = pm === 'pnpm' ? ['install', '--frozen-lockfile'] : ['install'];
    const buildArgs = pm === 'npm' ? ['run', 'build'] : ['build'];
    const steps: UpdateStep[] = [
      {
        command: 'git',
        args: ['pull', '--ff-only'],
        cwd: repoRoot,
        display: formatStepDisplay('git', ['pull', '--ff-only'], repoRoot),
        label: 'Fast-forward git repository',
      },
      {
        command: pm,
        args: installArgs,
        cwd: repoRoot,
        display: formatStepDisplay(pm, installArgs, repoRoot),
        label: `Install dependencies (${pm})`,
      },
      {
        command: pm,
        args: buildArgs,
        cwd: repoRoot,
        display: formatStepDisplay(pm, buildArgs, repoRoot),
        label: `Build dist bundle (${pm})`,
      },
    ];
    return {
      method: 'git-repo',
      targetVersion: normalizedVersion,
      targetSpec,
      steps,
      supported: true,
      canAutoUpdate: false,
      manualCommand: steps.map((s) => s.display).join(' && '),
    };
  }

  let command: string;
  let args: string[];
  if (effectiveMethod === 'npm') {
    command = 'npm';
    args = ['install', '-g', targetSpec, ...registryArgs];
  } else if (effectiveMethod === 'pnpm') {
    command = 'pnpm';
    args = ['add', '-g', targetSpec, ...registryArgs];
  } else if (effectiveMethod === 'yarn') {
    command = 'yarn';
    args = ['global', 'add', targetSpec, ...registryArgs];
  } else {
    command = 'bun';
    args = ['add', '-g', targetSpec, ...registryArgs];
  }

  const display = formatStepDisplay(command, args);
  return {
    method: effectiveMethod,
    targetVersion: normalizedVersion,
    targetSpec,
    steps: [
      {
        command,
        args,
        display,
        label: `Install ${targetSpec} via ${effectiveMethod}`,
      },
    ],
    supported: true,
    canAutoUpdate: true,
    manualCommand: display,
  };
}

const defaultExecCommand: ExecCommandFn = async (command, args, options) => {
  const bin = resolvePlatformBin(command);
  const { stdout, stderr } = await execFileAsync(bin, args, {
    cwd: options.cwd,
    timeout: options.timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
    env: options.env,
    windowsHide: true,
  });
  return { stdout: String(stdout ?? ''), stderr: String(stderr ?? '') };
};

/**
 * Execute an update end-to-end with atomic lock protection, clean git-tree guard, and state recording.
 */
export async function executeUpdate(
  options: ExecuteUpdateOptions = {},
): Promise<UpdateExecutionResult> {
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now();
  const currentVersion = options.currentVersion ?? APP_VERSION;
  const channel = options.channel ?? 'latest';
  const execFn = options.execImpl ?? defaultExecCommand;
  const timeoutMs = options.timeoutMs ?? UPDATE_EXEC_TIMEOUT_MS;
  const install = detectInstallMethod({ entryPath: options.entryPath, env });
  const registryUrl = resolveRegistryUrl(options.registryUrl, env);
  const warnings: string[] = [];

  if (install.globalBinMismatch && install.globalBinPath) {
    warnings.push(
      `Global binary "${install.globalBinPath}" points to a different copy than "${install.entryPath}". Run "npm install -g ." inside the repo to refresh global xsl.`,
    );
  }

  let resolvedTargetVersion = options.targetVersion?.trim();
  if (!resolvedTargetVersion && options.methodOverride !== 'git' && install.method !== 'git-repo') {
    const check = await checkForUpdates({
      currentVersion,
      channel,
      force: true,
      source: options.source,
      registryUrl,
      githubApiUrl: options.githubApiUrl,
      cacheDir: options.cacheDir,
      env,
      now,
      allowNetwork: true,
      isAutomatic: options.isAutomatic,
      entryPath: options.entryPath,
      fetchImpl: options.fetchImpl,
      useSystemProxy: options.useSystemProxy,
    });

    if (check.skipped) {
      if (options.dryRun) {
        warnings.push(
          `Version check skipped (${check.skipReason ?? 'disabled'}); previewing channel "${channel}".`,
        );
      } else {
        const plan = planUpdateExecution(install, {
          methodOverride: options.methodOverride,
          channel,
          registryUrl,
        });
        return {
          ok: false,
          updated: false,
          skipped: true,
          previousVersion: currentVersion,
          plan,
          output: '',
          error: `Update check skipped: ${check.skipReason ?? 'disabled'}`,
          warnings,
        };
      }
    }

    if (check.error && !options.force) {
      if (options.dryRun) {
        warnings.push(`Version check failed (${check.error}); previewing channel "${channel}".`);
      } else {
        const plan = planUpdateExecution(install, {
          methodOverride: options.methodOverride,
          channel,
          registryUrl,
        });
        return {
          ok: false,
          updated: false,
          previousVersion: currentVersion,
          plan,
          output: '',
          error: `Failed to check latest version: ${check.error}`,
          warnings,
        };
      }
    }

    resolvedTargetVersion = check.latestVersion;
    if (
      !options.force &&
      resolvedTargetVersion &&
      !isNewerVersion(resolvedTargetVersion, currentVersion)
    ) {
      const plan = planUpdateExecution(install, {
        methodOverride: options.methodOverride,
        targetVersion: resolvedTargetVersion,
        channel,
        registryUrl,
      });
      return {
        ok: true,
        updated: false,
        skipped: true,
        previousVersion: currentVersion,
        targetVersion: resolvedTargetVersion,
        installedVersion: currentVersion,
        plan,
        output: '',
        warnings,
      };
    }
  }

  const plan = planUpdateExecution(install, {
    methodOverride: options.methodOverride,
    targetVersion: resolvedTargetVersion,
    channel,
    registryUrl,
  });

  if (!plan.supported) {
    return {
      ok: false,
      updated: false,
      skipped: true,
      previousVersion: currentVersion,
      targetVersion: plan.targetVersion,
      plan,
      output: '',
      error: plan.reason ?? 'Automatic update is not supported for this installation method.',
      warnings,
    };
  }

  if (options.isAutomatic && !plan.canAutoUpdate) {
    const prev = readUpdateState({ cacheDir: options.cacheDir, env });
    writeUpdateState(
      {
        ...prev,
        lastAutoUpdateAt: now,
        lastAutoUpdateFrom: currentVersion,
        lastAutoUpdateTo: plan.targetVersion,
        lastAutoUpdateStatus: 'skipped',
        lastAutoUpdateError: `Auto-update skipped for ${plan.method} install`,
      },
      { cacheDir: options.cacheDir, env },
    );
    return {
      ok: true,
      updated: false,
      skipped: true,
      previousVersion: currentVersion,
      targetVersion: plan.targetVersion,
      plan,
      output: '',
      warnings,
    };
  }

  if (options.dryRun) {
    return {
      ok: true,
      updated: false,
      skipped: true,
      previousVersion: currentVersion,
      targetVersion: plan.targetVersion,
      plan,
      output: plan.steps.map((s) => s.display).join('\n'),
      warnings,
    };
  }

  const releaseLock = acquireUpdateLock({ cacheDir: options.cacheDir, env, now });
  if (!releaseLock) {
    return {
      ok: false,
      updated: false,
      skipped: true,
      previousVersion: currentVersion,
      targetVersion: plan.targetVersion,
      plan,
      output: '',
      error: 'Another xstatusline update is already in progress.',
      warnings,
    };
  }

  const outputParts: string[] = [];
  try {
    // Safety guard for git source checkout: never pull into a dirty working tree.
    if (plan.method === 'git-repo' && install.packageRoot) {
      const status = await execFn('git', ['status', '--porcelain'], {
        cwd: install.packageRoot,
        timeoutMs: 10_000,
        env,
      });
      if (status.stdout.trim().length > 0) {
        return {
          ok: false,
          updated: false,
          previousVersion: currentVersion,
          targetVersion: plan.targetVersion,
          plan,
          output: status.stdout.trim(),
          error:
            'Local git working tree has uncommitted changes. Commit or stash them before running `xsl update`.',
          warnings,
        };
      }
    }

    for (const step of plan.steps) {
      const res = await execFn(step.command, step.args, {
        cwd: step.cwd,
        timeoutMs,
        env,
      });
      const combined = [res.stdout.trim(), res.stderr.trim()].filter(Boolean).join('\n');
      if (combined) {
        outputParts.push(combined);
      }
    }

    // Attempt to read refreshed version from package.json when available
    let installedVersion = plan.targetVersion;
    if (install.packageRoot) {
      try {
        const pkgRaw = fs.readFileSync(path.join(install.packageRoot, 'package.json'), 'utf8');
        const pkg = JSON.parse(pkgRaw) as { version?: unknown };
        if (typeof pkg.version === 'string' && parseSemver(pkg.version)) {
          installedVersion = pkg.version;
        }
      } catch {
        // Keep plan.targetVersion
      }
    }

    const prev = readUpdateState({ cacheDir: options.cacheDir, env });
    const nextState: UpdateState = {
      ...prev,
      currentVersion: installedVersion ?? prev.currentVersion ?? currentVersion,
      latestVersion: installedVersion ?? plan.targetVersion ?? prev.latestVersion,
      updateAvailable: false,
      lastCheckedAt: now,
      lastError: undefined,
      ...(options.isAutomatic
        ? {
            lastAutoUpdateAt: now,
            lastAutoUpdateFrom: currentVersion,
            lastAutoUpdateTo: installedVersion ?? plan.targetVersion,
            lastAutoUpdateStatus: 'success' as const,
            lastAutoUpdateError: undefined,
          }
        : {}),
    };
    writeUpdateState(nextState, { cacheDir: options.cacheDir, env });

    return {
      ok: true,
      updated: true,
      previousVersion: currentVersion,
      targetVersion: plan.targetVersion,
      installedVersion: installedVersion ?? plan.targetVersion,
      plan,
      output: outputParts.join('\n'),
      warnings,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (options.isAutomatic) {
      const prev = readUpdateState({ cacheDir: options.cacheDir, env });
      writeUpdateState(
        {
          ...prev,
          lastAutoUpdateAt: now,
          lastAutoUpdateFrom: currentVersion,
          lastAutoUpdateTo: plan.targetVersion,
          lastAutoUpdateStatus: 'failed',
          lastAutoUpdateError: msg,
        },
        { cacheDir: options.cacheDir, env },
      );
    }
    return {
      ok: false,
      updated: false,
      previousVersion: currentVersion,
      targetVersion: plan.targetVersion,
      plan,
      output: outputParts.join('\n'),
      error: msg,
      warnings,
    };
  } finally {
    releaseLock();
  }
}

export const defaultSpawnDetached: SpawnDetachedFn = (command, args, options) => {
  try {
    const child = spawn(command, args, {
      detached: true,
      stdio: 'ignore',
      env: options.env,
      windowsHide: true,
    });
    child.on('error', () => {
      // Ignore async spawn failures (e.g. ENOENT/EACCES/EAGAIN/EMFILE) for detached background update helper
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
};

/**
 * Non-blocking background update trigger.
 * - Immediately returns `false` if disabled (`mode === 'off'`), throttled within `checkIntervalHours`,
 *   gated by env (`XSTATUSLINE_NO_NETWORK` / `XSTATUSLINE_NO_UPDATE_CHECK` / `CI`), or locked.
 * - Stamps `lastBackgroundSpawnAt` before spawning a detached `xsl update --background` child so
 *   hot-path callers never pay network latency and concurrent callers never stampede.
 */
export function maybeScheduleBackgroundUpdate(options: BackgroundScheduleOptions = {}): boolean {
  const env = options.env ?? process.env;
  const settings = resolveUpdateSettings(options.updateSettings ?? options.config?.update);
  if (settings.mode === 'off') {
    return false;
  }
  if (options.onlyWhenAuto && settings.mode !== 'auto') {
    return false;
  }
  if (isUpdateCheckDisabledByEnv(env, true).disabled) {
    return false;
  }

  const now = options.now ?? Date.now();
  const intervalMs = Math.max(1, settings.checkIntervalHours) * 3_600_000;
  const state = readUpdateState({ cacheDir: options.cacheDir, env });

  if (
    state.lastCheckedAt !== undefined &&
    now - state.lastCheckedAt >= 0 &&
    now - state.lastCheckedAt < intervalMs
  ) {
    return false;
  }
  if (
    state.lastBackgroundSpawnAt !== undefined &&
    now - state.lastBackgroundSpawnAt >= 0 &&
    now - state.lastBackgroundSpawnAt < intervalMs
  ) {
    return false;
  }
  if (isUpdateLockActive({ cacheDir: options.cacheDir, env, now })) {
    return false;
  }

  const entryPath = resolveCliEntryPath(options.entryPath);
  if (!entryPath.endsWith('.js') && !entryPath.endsWith('.mjs')) {
    return false;
  }

  // Stamp before spawn to prevent concurrent process stampedes
  writeUpdateState(
    {
      ...state,
      lastBackgroundSpawnAt: now,
    },
    { cacheDir: options.cacheDir, env },
  );

  const args = [entryPath, 'update', '--background'];
  if (options.configPath) {
    args.push('--config', options.configPath);
  }
  const spawnFn = options.spawnImpl ?? defaultSpawnDetached;
  return spawnFn(process.execPath, args, { env });
}

/**
 * Execute the detached background worker (`xsl update --background`):
 * checks for updates (respecting cache/env), and if `mode === 'auto'` & a newer version exists
 * for an auto-updatable global install, silently performs the upgrade under lock.
 */
export async function runBackgroundUpdateWorker(
  options: {
    updateSettings?: UpdateSettings;
    currentVersion?: string;
    cacheDir?: string;
    env?: NodeJS.ProcessEnv;
    now?: number;
    entryPath?: string;
    fetchImpl?: HttpProxyFetchFn;
    execImpl?: ExecCommandFn;
    useSystemProxy?: boolean;
  } = {},
): Promise<{ checked: boolean; autoUpdated: boolean; error?: string }> {
  const env = options.env ?? process.env;
  const settings = resolveUpdateSettings(options.updateSettings);
  if (settings.mode === 'off' || isUpdateCheckDisabledByEnv(env, true).disabled) {
    return { checked: false, autoUpdated: false };
  }

  const check = await checkForUpdates({
    currentVersion: options.currentVersion ?? APP_VERSION,
    channel: settings.channel,
    checkIntervalHours: settings.checkIntervalHours,
    force: false,
    cacheDir: options.cacheDir,
    env,
    now: options.now,
    isAutomatic: true,
    entryPath: options.entryPath,
    fetchImpl: options.fetchImpl,
    useSystemProxy: options.useSystemProxy,
  });

  if (check.error) {
    return { checked: true, autoUpdated: false, error: check.error };
  }

  if (settings.mode !== 'auto' || !check.updateAvailable || !check.latestVersion) {
    return { checked: true, autoUpdated: false };
  }

  const execRes = await executeUpdate({
    currentVersion: options.currentVersion ?? APP_VERSION,
    targetVersion: check.latestVersion,
    channel: settings.channel,
    isAutomatic: true,
    cacheDir: options.cacheDir,
    env,
    now: options.now,
    entryPath: options.entryPath,
    fetchImpl: options.fetchImpl,
    execImpl: options.execImpl,
    useSystemProxy: options.useSystemProxy,
  });

  return {
    checked: true,
    autoUpdated: execRes.ok && execRes.updated,
    error: execRes.error,
  };
}

export function formatUpdateModeLabel(mode: UpdateMode): string {
  switch (mode) {
    case 'notify':
      return 'notify (check & alert)';
    case 'auto':
      return 'auto (silent background upgrade)';
    case 'off':
      return 'off (manual only)';
  }
}
