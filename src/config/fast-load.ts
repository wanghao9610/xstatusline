import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { HarnessId, ResolvedStatuslineConfig } from '../core/types.js';
import { APP_VERSION } from '../core/version.js';
import {
  getDefaultCacheDir,
  getTempFallbackCacheDir,
  hashCacheKey,
  isSecureCacheDir,
  readCache,
  writeCache,
  type CacheOptions,
} from '../enrichers/cache.js';
import { POWERLINE_GLYPHS, type PowerlineStyle } from '../render/themes.js';
import { NUMBER_FORMAT_KINDS } from './constants.js';
import { createDefaultConfig, expandHome, getConfigPath } from './defaults.js';
import type {
  CacheSettings,
  GlobalNumberFormat,
  HarnessOverrideConfig,
  StatuslineConfig,
} from './schema.js';

export interface ConfigLoadOptions {
  configPath?: string;
  env?: NodeJS.ProcessEnv;
}

export interface HotPathConfigLoadOptions extends ConfigLoadOptions {
  cacheDir?: string;
  now?: number;
  /** Skip persisting newly validated config entries to disk (e.g. when hard budget is exhausted). */
  skipCacheWrite?: boolean;
}

export interface LoadConfigResult {
  config: StatuslineConfig;
  path: string;
  exists: boolean;
  /** True when the config file on disk failed to read, parse as JSON, or validate against the schema. */
  hasError: boolean;
  warnings: string[];
}

export interface BoundedFileReadMessages {
  missing: string;
  directory: string;
  nonRegular: string;
  tooLarge: string;
  readFailedPrefix: string;
}

export interface BoundedFileReadResult {
  content: string;
  rawBuffer: Buffer;
  size: number;
  mtimeMs: number;
  ino: number;
}

export interface ValidatedConfigCacheEntry {
  v: 1;
  appVersion: string;
  size: number;
  mtimeMs: number;
  ino: number;
  sha256: string;
  config: StatuslineConfig;
}

export const MAX_IMPORT_BYTES = 2 * 1024 * 1024;
/** Upper bound for the hot-path `settings.json` read (far above any realistic config). */
export const MAX_CONFIG_BYTES = 4 * 1024 * 1024;

export const CONFIG_CACHE_NAMESPACE = 'config-validated';
export const CONFIG_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const CONFIG_CACHE_SCHEMA_VERSION = 1 as const;

export const CONFIG_READ_MESSAGES: BoundedFileReadMessages = {
  missing: 'file does not exist',
  directory: 'path is a directory',
  nonRegular: 'not a regular file',
  tooLarge: `file exceeds ${MAX_CONFIG_BYTES} bytes`,
  readFailedPrefix: 'read failed',
};

/**
 * `O_NONBLOCK` keeps `open()` from blocking forever on a FIFO with no writer; it has no effect
 * on regular files. Falls back to `'r'` on Windows (no FIFOs reachable through plain paths) and
 * in the browser preview build, whose `fs` shim has no `constants`.
 */
function resolveNonBlockingReadFlags(): number | string {
  const constants = (fs as { constants?: Partial<typeof fs.constants> }).constants;
  if (
    typeof process !== 'undefined' &&
    process.platform !== 'win32' &&
    typeof constants?.O_RDONLY === 'number' &&
    typeof constants.O_NONBLOCK === 'number'
  ) {
    return constants.O_RDONLY | constants.O_NONBLOCK;
  }
  return 'r';
}

const DANGEROUS_OBJECT_KEYS = new Set<string>(['__proto__', 'constructor', 'prototype']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Resolve the effective settings file path identically across hot-path and full-validation loaders.
 */
export function resolveTargetConfigPath(options: ConfigLoadOptions = {}): string {
  return options.configPath
    ? path.resolve(expandHome(options.configPath))
    : getConfigPath(options.env);
}

/**
 * Recursively clone JSON-compatible values while stripping prototype-polluting keys
 * (`__proto__`, `constructor`, `prototype`) from plain objects.
 */
export function sanitizeUntrustedJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeUntrustedJsonValue(item));
  }
  if (isPlainObject(value)) {
    return sanitizeUntrustedRecord(value);
  }
  return value;
}

export function sanitizeUntrustedRecord(raw: Record<string, unknown>): Record<string, unknown> {
  const clean: Record<string, unknown> = {};
  for (const key of Object.keys(raw)) {
    if (DANGEROUS_OBJECT_KEYS.has(key)) {
      continue;
    }
    clean[key] = sanitizeUntrustedJsonValue(raw[key]);
  }
  return clean;
}

/**
 * Open a file descriptor, verify via `fstatSync` that it is a regular file within `maxBytes`,
 * and read its raw bytes + stat metadata from the same descriptor so FIFOs, special devices,
 * oversized files, or TOCTOU races cannot hang, OOM, or mismatch file metadata.
 */
export function readRegularFileBoundedWithStat(
  filePath: string,
  maxBytes: number,
  messages: BoundedFileReadMessages,
): BoundedFileReadResult {
  let fd: number;
  try {
    fd = fs.openSync(filePath, resolveNonBlockingReadFlags());
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') {
      throw new Error(messages.missing, { cause: error });
    }
    if (code === 'EISDIR') {
      throw new Error(messages.directory, { cause: error });
    }
    const msg = error instanceof Error ? error.message : String(error);
    throw new Error(`${messages.readFailedPrefix}: ${msg}`, { cause: error });
  }

  try {
    const stat = fs.fstatSync(fd);
    if (stat.isDirectory()) {
      throw new Error(messages.directory);
    }
    if (!stat.isFile()) {
      throw new Error(messages.nonRegular);
    }
    if (stat.size > maxBytes) {
      throw new Error(messages.tooLarge);
    }

    const chunks: Buffer[] = [];
    const chunkBuf = Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes + 1));
    let totalRead = 0;

    for (;;) {
      const remainingAllowance = maxBytes + 1 - totalRead;
      const toRead = Math.min(chunkBuf.length, remainingAllowance);
      const bytesRead = fs.readSync(fd, chunkBuf, 0, toRead, null);
      if (bytesRead <= 0) {
        break;
      }
      totalRead += bytesRead;
      if (totalRead > maxBytes) {
        throw new Error(messages.tooLarge);
      }
      chunks.push(Buffer.from(chunkBuf.subarray(0, bytesRead)));
    }

    const rawBuffer = Buffer.concat(chunks, totalRead);
    return {
      content: rawBuffer.toString('utf8'),
      rawBuffer,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      ino: stat.ino,
    };
  } catch (error) {
    if (
      error instanceof Error &&
      (error.message === messages.missing ||
        error.message === messages.directory ||
        error.message === messages.nonRegular ||
        error.message === messages.tooLarge)
    ) {
      throw error;
    }
    const msg = error instanceof Error ? error.message : String(error);
    throw new Error(`${messages.readFailedPrefix}: ${msg}`, { cause: error });
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // Ignore close errors.
    }
  }
}

/**
 * Open a file descriptor, verify via `fstatSync` that it is a regular file within `maxBytes`,
 * and read it boundedly so FIFOs, special devices, or oversized files cannot hang or OOM.
 */
export function readRegularFileBounded(
  filePath: string,
  maxBytes: number,
  messages: BoundedFileReadMessages,
): string {
  return readRegularFileBoundedWithStat(filePath, maxBytes, messages).content;
}

function mergeGlobalNumberFormat(
  base: GlobalNumberFormat | undefined,
  override: GlobalNumberFormat | undefined,
): GlobalNumberFormat | undefined {
  if (!base && !override) {
    return undefined;
  }
  const merged: GlobalNumberFormat = {};
  for (const kind of NUMBER_FORMAT_KINDS) {
    const baseEntry = base?.[kind];
    const overrideEntry = override?.[kind];
    if (baseEntry || overrideEntry) {
      merged[kind] = {
        ...baseEntry,
        ...overrideEntry,
      };
    }
  }
  return Object.keys(merged).length > 0 ? merged : undefined;
}

function mergeCacheSettings(
  base: CacheSettings | undefined,
  override: CacheSettings | undefined,
): CacheSettings | undefined {
  if (!base && !override) {
    return undefined;
  }
  return {
    ...base,
    ...override,
  };
}

export function mergeRawWithDefaults(raw: Record<string, unknown>): Record<string, unknown> {
  const safeRaw = sanitizeUntrustedRecord(raw);
  const defaults = createDefaultConfig();
  const merged: Record<string, unknown> = {
    ...defaults,
    ...safeRaw,
  };

  if (isPlainObject(safeRaw.powerline)) {
    const rawStyle = safeRaw.powerline.style;
    const styleGlyphs =
      typeof rawStyle === 'string' && Object.hasOwn(POWERLINE_GLYPHS, rawStyle)
        ? POWERLINE_GLYPHS[rawStyle as PowerlineStyle]
        : undefined;
    merged.powerline = {
      ...defaults.powerline,
      ...(styleGlyphs ? { startCap: styleGlyphs.startCap, endCap: styleGlyphs.endCap } : {}),
      ...safeRaw.powerline,
    };
  }

  if (isPlainObject(safeRaw.numberFormat)) {
    const baseNumberFormat = isPlainObject(defaults.numberFormat) ? defaults.numberFormat : {};
    const mergedNumberFormat: Record<string, unknown> = { ...baseNumberFormat };
    for (const [kind, value] of Object.entries(safeRaw.numberFormat)) {
      const existing = mergedNumberFormat[kind];
      mergedNumberFormat[kind] =
        isPlainObject(existing) && isPlainObject(value) ? { ...existing, ...value } : value;
    }
    merged.numberFormat = mergedNumberFormat;
  }

  if (isPlainObject(safeRaw.cache)) {
    merged.cache = {
      ...(defaults.cache ?? {}),
      ...safeRaw.cache,
    };
  }

  if (isPlainObject(safeRaw.update)) {
    merged.update = {
      ...(defaults.update ?? {}),
      ...safeRaw.update,
    };
  }

  // Intentionally replace `defaults.overrides` when `raw.overrides` is present so
  // explicitly cleared harness overrides (e.g. removing the default `codex` override)
  // persist across reloads rather than being re-injected.
  if (isPlainObject(safeRaw.overrides)) {
    merged.overrides = {
      ...safeRaw.overrides,
    };
  }

  // Only inherit default lines when `lines` is completely omitted.
  if (safeRaw.lines === undefined) {
    merged.lines = defaults.lines;
  }

  return merged;
}

/**
 * Deep-merge `config.overrides?.[harnessId]` onto the global config without mutating `config`.
 */
export function resolveConfigForHarness(
  config: StatuslineConfig,
  harnessId: HarnessId,
): ResolvedStatuslineConfig {
  const override: HarnessOverrideConfig | undefined = config.overrides?.[harnessId];

  let mergedPowerline = override?.powerline
    ? {
        ...config.powerline,
        ...override.powerline,
      }
    : { ...config.powerline };

  // When a harness override switches `powerline.style` without overriding caps, follow the
  // new style's default caps if global caps still match the previous style's defaults
  // (preserving explicit global cap overrides such as `startCap: '', endCap: ''`).
  if (override?.powerline?.style && override.powerline.style !== config.powerline.style) {
    const prevGlyphs = POWERLINE_GLYPHS[config.powerline.style];
    const nextGlyphs = POWERLINE_GLYPHS[override.powerline.style];

    mergedPowerline = {
      ...mergedPowerline,
      ...(override.powerline.endCap === undefined && config.powerline.endCap === prevGlyphs.endCap
        ? { endCap: nextGlyphs.endCap }
        : {}),
      ...(override.powerline.startCap === undefined &&
      config.powerline.startCap === prevGlyphs.startCap
        ? { startCap: nextGlyphs.startCap }
        : {}),
    };
  }

  const mergedCodex =
    config.codex || override?.codex
      ? {
          mode: override?.codex?.mode ?? config.codex?.mode ?? 'mcp',
          maxItems: override?.codex?.maxItems ?? config.codex?.maxItems,
          compact: override?.codex?.compact ?? config.codex?.compact ?? false,
        }
      : undefined;

  const maxLines = override?.maxLines ?? config.maxLines;
  const sourceLines = override?.lines ?? config.lines;
  const clonedLines = structuredClone(sourceLines);
  const effectiveLines =
    typeof maxLines === 'number' && maxLines > 0 ? clonedLines.slice(0, maxLines) : clonedLines;

  return {
    version: config.version,
    theme: override?.theme ?? config.theme,
    colorLevel: override?.colorLevel ?? config.colorLevel,
    iconStyle: override?.iconStyle ?? config.iconStyle,
    defaultSeparator: override?.defaultSeparator ?? config.defaultSeparator,
    defaultPadding: override?.defaultPadding ?? config.defaultPadding,
    defaultPaddingSide: override?.defaultPaddingSide ?? config.defaultPaddingSide,
    flexMode: override?.flexMode ?? config.flexMode,
    truncateMode: override?.truncateMode ?? config.truncateMode,
    globalBold: override?.globalBold ?? config.globalBold,
    globalFg: override?.globalFg ?? config.globalFg,
    globalBg: override?.globalBg ?? config.globalBg,
    minimalistMode: override?.minimalistMode ?? config.minimalistMode,
    inheritSeparatorColors: override?.inheritSeparatorColors ?? config.inheritSeparatorColors,
    numberFormat: mergeGlobalNumberFormat(config.numberFormat, override?.numberFormat),
    cache: mergeCacheSettings(config.cache, override?.cache),
    ...(config.update ? { update: { ...config.update } } : {}),
    maxLines,
    powerline: mergedPowerline,
    codex: mergedCodex,
    lines: effectiveLines,
    activeHarness: harnessId,
  };
}

function resolveConfigCacheDir(options?: {
  cacheDir?: string;
  env?: NodeJS.ProcessEnv;
}): string | undefined {
  const explicitCacheDir = options?.cacheDir?.trim() || undefined;
  if (explicitCacheDir) {
    return explicitCacheDir;
  }
  if (options?.env && options.env !== process.env) {
    const envCacheDir = getDefaultCacheDir(options.env);
    if (envCacheDir !== getDefaultCacheDir(process.env)) {
      return envCacheDir;
    }
  }
  return undefined;
}

function isMatchingCacheEntry(
  cached: unknown,
  expected: {
    appVersion: string;
    size: number;
    mtimeMs: number;
    ino: number;
    sha256: string;
  },
): cached is ValidatedConfigCacheEntry {
  if (!isPlainObject(cached)) {
    return false;
  }
  return (
    cached.v === CONFIG_CACHE_SCHEMA_VERSION &&
    cached.appVersion === expected.appVersion &&
    cached.size === expected.size &&
    cached.mtimeMs === expected.mtimeMs &&
    cached.ino === expected.ino &&
    cached.sha256 === expected.sha256 &&
    isPlainObject(cached.config) &&
    cached.config.version === 1 &&
    Array.isArray(cached.config.lines) &&
    isPlainObject(cached.config.powerline)
  );
}

function unlinkCacheEntryIfPresent(dir: string, key: string, requirePrivateMode: boolean): void {
  if (!isSecureCacheDir(dir, { requirePrivateMode })) {
    return;
  }
  const filePath = path.join(dir, `${CONFIG_CACHE_NAMESPACE}-${hashCacheKey(key)}.json`);
  try {
    const fstat = fs.lstatSync(filePath);
    if (fstat.isFile() && !fstat.isSymbolicLink()) {
      fs.unlinkSync(filePath);
    }
  } catch {
    // Missing entry or transient unlink race: ignore.
  }
}

/**
 * Best-effort invalidation of the cached validated config entry for `configPath`.
 * Never creates cache directories or throws.
 */
export function invalidateValidatedConfigCache(
  configPath: string,
  options?: { cacheDir?: string; env?: NodeJS.ProcessEnv },
): void {
  const resolvedPath = path.resolve(expandHome(configPath));
  const keys = new Set<string>([resolvedPath]);
  try {
    if (fs.lstatSync(resolvedPath).isSymbolicLink()) {
      const linkTarget = fs.readlinkSync(resolvedPath);
      keys.add(path.resolve(path.dirname(resolvedPath), linkTarget));
    }
  } catch {
    // Ignore lstat/readlink failures.
  }
  try {
    const real = fs.realpathSync(resolvedPath);
    if (real && real !== resolvedPath) {
      keys.add(real);
    }
  } catch {
    // Ignore realpath failures (e.g. broken symlink or missing target).
  }

  const explicitCacheDir = resolveConfigCacheDir(options);
  if (explicitCacheDir) {
    for (const key of keys) {
      unlinkCacheEntryIfPresent(explicitCacheDir, key, false);
    }
    return;
  }

  const primary = getDefaultCacheDir();
  const fallback = getTempFallbackCacheDir();
  for (const key of keys) {
    unlinkCacheEntryIfPresent(primary, key, false);
    if (fallback !== primary) {
      unlinkCacheEntryIfPresent(fallback, key, true);
    }
  }
}

/**
 * Zero-zod hot-path config loader.
 *
 * - Missing config: returns `createDefaultConfig()` immediately without importing `zod` or `./store.js`.
 * - Warm cache hit (matching version, appVersion, size, mtimeMs, ino, sha256): returns the cached
 *   validated `StatuslineConfig` without importing `zod` or `./store.js`.
 * - Cold cache miss or invalidated file: lazily imports `./store.js`, runs `loadConfigSafe()`,
 *   and persists successful validations into the `'config-validated'` cache namespace.
 */
export async function loadConfigHotPathAsync(
  options: HotPathConfigLoadOptions = {},
): Promise<LoadConfigResult> {
  const targetPath = resolveTargetConfigPath(options);

  let file: BoundedFileReadResult;
  try {
    file = readRegularFileBoundedWithStat(targetPath, MAX_CONFIG_BYTES, CONFIG_READ_MESSAGES);
  } catch (error) {
    const causeCode =
      error instanceof Error ? (error.cause as NodeJS.ErrnoException | undefined)?.code : undefined;
    if (
      (error instanceof Error && error.message === CONFIG_READ_MESSAGES.missing) ||
      causeCode === 'ENOENT' ||
      causeCode === 'ENOTDIR'
    ) {
      return {
        config: createDefaultConfig(),
        path: targetPath,
        exists: false,
        hasError: false,
        warnings: [],
      };
    }
    const msg = error instanceof Error ? error.message : String(error);
    return {
      config: createDefaultConfig(),
      path: targetPath,
      exists: true,
      hasError: true,
      warnings: [`Failed to read config at ${targetPath}: ${msg}. Using defaults.`],
    };
  }

  const sha256 = crypto.createHash('sha256').update(file.rawBuffer).digest('hex');
  const cacheDir = resolveConfigCacheDir(options);
  const cacheOptions: CacheOptions = {
    ...(cacheDir ? { cacheDir } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
  };

  if (file.rawBuffer.length === file.size) {
    const cached = readCache<unknown>(
      CONFIG_CACHE_NAMESPACE,
      targetPath,
      CONFIG_CACHE_TTL_MS,
      cacheOptions,
    );
    if (
      isMatchingCacheEntry(cached, {
        appVersion: APP_VERSION,
        size: file.size,
        mtimeMs: file.mtimeMs,
        ino: file.ino,
        sha256,
      })
    ) {
      return {
        config: cached.config,
        path: targetPath,
        exists: true,
        hasError: false,
        warnings: [],
      };
    }
  }

  const { loadConfigSafe } = await import('./store.js');
  const loaded = loadConfigSafe({
    configPath: options.configPath,
    env: options.env,
  });

  if (
    !options.skipCacheWrite &&
    !loaded.hasError &&
    loaded.exists &&
    file.rawBuffer.length === file.size
  ) {
    try {
      const postStat = fs.statSync(targetPath);
      if (
        postStat.isFile() &&
        postStat.size === file.size &&
        postStat.mtimeMs === file.mtimeMs &&
        postStat.ino === file.ino
      ) {
        const entry: ValidatedConfigCacheEntry = {
          v: CONFIG_CACHE_SCHEMA_VERSION,
          appVersion: APP_VERSION,
          size: file.size,
          mtimeMs: file.mtimeMs,
          ino: file.ino,
          sha256,
          config: loaded.config,
        };
        const writeOptions: CacheOptions = {
          ...cacheOptions,
          skipPrune: true,
        };
        writeCache(CONFIG_CACHE_NAMESPACE, targetPath, entry, CONFIG_CACHE_TTL_MS, writeOptions);
      }
    } catch {
      // Cache persistence is best-effort and must never fail config loading.
    }
  }

  return loaded;
}
