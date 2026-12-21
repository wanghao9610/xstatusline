import fs from 'node:fs';
import path from 'node:path';
import type { HarnessId, ResolvedStatuslineConfig } from '../core/types.js';
import { createBackupFile, writeFileAtomic } from '../installers/json-editor.js';
import { POWERLINE_GLYPHS, type PowerlineStyle } from '../render/themes.js';
import { createDefaultConfig, expandHome, getConfigPath } from './defaults.js';
import {
  NUMBER_FORMAT_KINDS,
  StatuslineConfigSchema,
  type CacheSettings,
  type GlobalNumberFormat,
  type HarnessOverrideConfig,
  type StatuslineConfig,
} from './schema.js';

export interface ConfigLoadOptions {
  configPath?: string;
  env?: NodeJS.ProcessEnv;
}

export interface LoadConfigResult {
  config: StatuslineConfig;
  path: string;
  exists: boolean;
  /** True when the config file on disk failed to read, parse as JSON, or validate against the schema. */
  hasError: boolean;
  warnings: string[];
}

export interface ConfigSaveOptions {
  configPath?: string;
  env?: NodeJS.ProcessEnv;
  /** When true and the target file already exists, create a timestamped `.bak` copy first. */
  backup?: boolean;
}

export interface SaveConfigResult {
  path: string;
  backupPath?: string;
}

export const MAX_IMPORT_BYTES = 2 * 1024 * 1024;
/** Upper bound for the hot-path `settings.json` read (far above any realistic config). */
export const MAX_CONFIG_BYTES = 4 * 1024 * 1024;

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

export interface BoundedFileReadMessages {
  missing: string;
  directory: string;
  nonRegular: string;
  tooLarge: string;
  readFailedPrefix: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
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
 * and read it boundedly so FIFOs, special devices, or oversized files cannot hang or OOM.
 */
export function readRegularFileBounded(
  filePath: string,
  maxBytes: number,
  messages: BoundedFileReadMessages,
): string {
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

    return Buffer.concat(chunks, totalRead).toString('utf8');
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
 * Load and validate configuration from disk without throwing on missing or malformed files.
 * Missing files fall back to `createDefaultConfig()`.
 */
export function loadConfigSafe(options: ConfigLoadOptions = {}): LoadConfigResult {
  const targetPath = options.configPath
    ? path.resolve(expandHome(options.configPath))
    : getConfigPath(options.env);
  const warnings: string[] = [];

  if (!fs.existsSync(targetPath)) {
    return {
      config: createDefaultConfig(),
      path: targetPath,
      exists: false,
      hasError: false,
      warnings,
    };
  }

  let rawText: string;
  try {
    rawText = readRegularFileBounded(targetPath, MAX_CONFIG_BYTES, {
      missing: 'file does not exist',
      directory: 'path is a directory',
      nonRegular: 'not a regular file',
      tooLarge: `file exceeds ${MAX_CONFIG_BYTES} bytes`,
      readFailedPrefix: 'read failed',
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    warnings.push(`Failed to read config at ${targetPath}: ${msg}. Using defaults.`);
    return {
      config: createDefaultConfig(),
      path: targetPath,
      exists: true,
      hasError: true,
      warnings,
    };
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    warnings.push(`Invalid JSON in ${targetPath}: ${msg}. Using defaults.`);
    return {
      config: createDefaultConfig(),
      path: targetPath,
      exists: true,
      hasError: true,
      warnings,
    };
  }

  if (!isPlainObject(parsedJson)) {
    warnings.push(`Expected a JSON object in ${targetPath}. Using defaults.`);
    return {
      config: createDefaultConfig(),
      path: targetPath,
      exists: true,
      hasError: true,
      warnings,
    };
  }

  const candidate = mergeRawWithDefaults(parsedJson);
  const validated = StatuslineConfigSchema.safeParse(candidate);
  if (!validated.success) {
    const issueSummary = validated.error.issues
      .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ');
    warnings.push(`Invalid config schema in ${targetPath} (${issueSummary}). Using defaults.`);
    return {
      config: createDefaultConfig(),
      path: targetPath,
      exists: true,
      hasError: true,
      warnings,
    };
  }

  return {
    config: validated.data,
    path: targetPath,
    exists: true,
    hasError: false,
    warnings,
  };
}

/**
 * Fast-path config loader returning a validated `StatuslineConfig`.
 */
export function loadConfig(options: ConfigLoadOptions = {}): StatuslineConfig {
  return loadConfigSafe(options).config;
}

/**
 * Validate and atomically save `config` to disk (temp file + rename)
 * so concurrent statusline renders never read a truncated file, while
 * preserving dotfile symlinks and file permissions.
 */
export function saveConfig(
  config: StatuslineConfig,
  options: ConfigSaveOptions = {},
): SaveConfigResult {
  const validated = StatuslineConfigSchema.parse(config);
  const targetPath = options.configPath
    ? path.resolve(expandHome(options.configPath))
    : getConfigPath(options.env);

  const backupPath = options.backup ? createBackupFile(targetPath) : undefined;
  const payload = `${JSON.stringify(validated, null, 2)}\n`;
  writeFileAtomic(targetPath, payload);

  return { path: targetPath, backupPath };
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
