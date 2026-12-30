import fs from 'node:fs';
import { createBackupFile, writeFileAtomic } from '../installers/json-editor.js';
import { createDefaultConfig } from './defaults.js';
import {
  CONFIG_READ_MESSAGES,
  MAX_CONFIG_BYTES,
  MAX_IMPORT_BYTES,
  invalidateValidatedConfigCache,
  mergeRawWithDefaults,
  readRegularFileBounded,
  resolveConfigForHarness,
  resolveTargetConfigPath,
  sanitizeUntrustedJsonValue,
  sanitizeUntrustedRecord,
  type BoundedFileReadMessages,
  type ConfigLoadOptions,
  type LoadConfigResult,
} from './fast-load.js';
import { StatuslineConfigSchema, type StatuslineConfig } from './schema.js';

export {
  MAX_CONFIG_BYTES,
  MAX_IMPORT_BYTES,
  mergeRawWithDefaults,
  readRegularFileBounded,
  resolveConfigForHarness,
  sanitizeUntrustedJsonValue,
  sanitizeUntrustedRecord,
  type BoundedFileReadMessages,
  type ConfigLoadOptions,
  type LoadConfigResult,
};

export interface ConfigSaveOptions {
  configPath?: string;
  env?: NodeJS.ProcessEnv;
  /** When true and the target file already exists, create a timestamped `.bak` copy first. */
  backup?: boolean;
  /** Optional cache directory whose `'config-validated'` entry should be invalidated after saving. */
  cacheDir?: string;
}

export interface SaveConfigResult {
  path: string;
  backupPath?: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Load and validate configuration from disk without throwing on missing or malformed files.
 * Missing files fall back to `createDefaultConfig()`.
 */
export function loadConfigSafe(options: ConfigLoadOptions = {}): LoadConfigResult {
  const targetPath = resolveTargetConfigPath(options);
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
    rawText = readRegularFileBounded(targetPath, MAX_CONFIG_BYTES, CONFIG_READ_MESSAGES);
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
  const targetPath = resolveTargetConfigPath(options);

  const backupPath = options.backup ? createBackupFile(targetPath) : undefined;
  const payload = `${JSON.stringify(validated, null, 2)}\n`;
  writeFileAtomic(targetPath, payload);
  invalidateValidatedConfigCache(targetPath, {
    cacheDir: options.cacheDir,
    env: options.env,
  });

  return { path: targetPath, backupPath };
}
