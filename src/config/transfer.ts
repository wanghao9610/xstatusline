import path from 'node:path';
import zlib from 'node:zlib';
import { HARNESS_IDS, type HarnessId } from '../core/types.js';
import { expandHome } from './defaults.js';
import { importCcstatuslineObject } from './import-ccstatusline.js';
import {
  StatuslineConfigSchema,
  WIDGET_TYPES,
  type LineConfig,
  type StatuslineConfig,
} from './schema.js';
import {
  MAX_IMPORT_BYTES,
  mergeRawWithDefaults,
  readRegularFileBounded,
  sanitizeUntrustedRecord,
} from './store.js';

export { MAX_IMPORT_BYTES };
export const SHARE_CODE_PREFIX = 'xsl1:';
export const MAX_SHARE_CODE_BYTES = 128 * 1024;
export const MAX_DECOMPRESSED_BYTES = 512 * 1024;

export interface CustomCommandEntry {
  scope: 'global' | HarnessId;
  lineIndex: number;
  widgetIndex: number;
  widgetId: string;
  command: string;
}

export type ExportFormat = 'json' | 'code';

export interface ExportConfigOptions {
  format?: ExportFormat;
  compact?: boolean;
  stripCommands?: boolean;
}

export interface ExportConfigResult {
  content: string;
  format: ExportFormat;
  config: StatuslineConfig;
  strippedCommands: CustomCommandEntry[];
  byteLength: number;
}

export type ImportSourceFormat = 'auto' | 'xstatusline' | 'ccstatusline';
export type DetectedImportFormat = 'xstatusline-json' | 'xstatusline-code' | 'ccstatusline';

export interface UnifiedImportResult {
  config: StatuslineConfig;
  detectedFormat: DetectedImportFormat;
  sourceVersion: number | 'unknown';
  mappedWidgets: number;
  skippedWidgets: number;
  warnings: string[];
  customCommands: CustomCommandEntry[];
}

const NATIVE_CONFIG_KEYS = new Set<string>(Object.keys(StatuslineConfigSchema.shape));
const NATIVE_WIDGET_TYPES = new Set<string>(WIDGET_TYPES);

const NATIVE_EXCLUSIVE_TOP_KEYS = new Set<string>([
  'theme',
  'iconStyle',
  'truncateMode',
  'globalFg',
  'globalBg',
  'maxLines',
  'codex',
  'overrides',
]);

const CC_LEGACY_COLOR_LEVELS = new Set<string>(['basic', 'ansi256', '24bit', '0', '1', '2', '3']);

const CC_EXCLUSIVE_WIDGET_TYPES = new Set<string>([
  'context-percentage-usable',
  'output-speed',
  'input-speed',
  'total-speed',
  'cache-hit-rate',
  'session-cost-rate',
  'block-timer',
  'block-reset-timer',
  'block-limit-timer',
  'session-usage',
  'five-hour-usage',
  'weekly-usage',
  'seven-day-usage',
  'weekly-reset-timer',
  'weekly-limit-timer',
  'current-working-dir',
  'git-origin-owner-repo',
  'git-pr',
  'sandbox-status',
  'thinking-effort',
  'model-effort',
]);

const CC_EXCLUSIVE_WIDGET_KEYS = new Set<string>([
  'color',
  'backgroundColor',
  'customText',
  'commandPath',
  'timeout',
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function countConfigWidgets(config: StatuslineConfig): number {
  let total = 0;
  for (const line of config.lines) {
    total += line.length;
  }
  for (const harnessId of HARNESS_IDS) {
    const overrideLines = config.overrides?.[harnessId]?.lines;
    if (overrideLines) {
      for (const line of overrideLines) {
        total += line.length;
      }
    }
  }
  return total;
}

function validateNativeConfigObject(raw: Record<string, unknown>): {
  config: StatuslineConfig;
  warnings: string[];
} {
  const safeRaw = sanitizeUntrustedRecord(raw);
  const rawKeys = Object.keys(safeRaw);
  const knownKeys = rawKeys.filter((key) => NATIVE_CONFIG_KEYS.has(key));
  const unknownKeys = rawKeys.filter((key) => !NATIVE_CONFIG_KEYS.has(key));

  if (knownKeys.length === 0) {
    throw new Error(
      'Invalid xstatusline config: JSON object contains no recognized configuration keys.',
    );
  }

  const warnings: string[] = [];
  if (unknownKeys.length > 0) {
    warnings.push(
      `Ignored unknown top-level config key${unknownKeys.length === 1 ? '' : 's'}: ${unknownKeys.join(', ')}.`,
    );
  }

  const candidate = mergeRawWithDefaults(safeRaw);
  const validated = StatuslineConfigSchema.safeParse(candidate);
  if (!validated.success) {
    const issueSummary = validated.error.issues
      .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid xstatusline config: ${issueSummary}`);
  }

  return { config: validated.data, warnings };
}

/**
 * Check whether an input string starts with the `xsl1:` share code prefix.
 */
export function isShareCode(input: string): boolean {
  return input.trimStart().startsWith(SHARE_CODE_PREFIX);
}

/**
 * Encode a validated `StatuslineConfig` into a compact `xsl1:` share code
 * (`deflateRaw` level 9 + `base64url`).
 */
export function encodeShareCode(config: StatuslineConfig): string {
  const validated = StatuslineConfigSchema.parse(config);
  const json = JSON.stringify(validated);
  const compressed = zlib.deflateRawSync(Buffer.from(json, 'utf8'), { level: 9 });
  return `${SHARE_CODE_PREFIX}${compressed.toString('base64url')}`;
}

/**
 * Decode and validate an `xsl1:` share code with encoded and decompressed size caps
 * to protect against malformed or zip-bomb payloads.
 */
export function decodeShareCode(raw: string): {
  config: StatuslineConfig;
  warnings: string[];
} {
  const rawBytes = Buffer.byteLength(raw, 'utf8');
  if (rawBytes > MAX_SHARE_CODE_BYTES * 2) {
    throw new Error(
      `Invalid share code: encoded size (${rawBytes} bytes) exceeds maximum limit of ${MAX_SHARE_CODE_BYTES} bytes.`,
    );
  }

  const trimmed = raw.trim();
  if (!trimmed.startsWith(SHARE_CODE_PREFIX)) {
    throw new Error(`Invalid share code: expected "${SHARE_CODE_PREFIX}" prefix.`);
  }

  const payload = trimmed.slice(SHARE_CODE_PREFIX.length).replace(/\s+/g, '');
  if (!payload) {
    throw new Error('Invalid share code: payload is empty.');
  }

  const encodedBytes = Buffer.byteLength(SHARE_CODE_PREFIX + payload, 'utf8');
  if (encodedBytes > MAX_SHARE_CODE_BYTES) {
    throw new Error(
      `Invalid share code: encoded size (${encodedBytes} bytes) exceeds maximum limit of ${MAX_SHARE_CODE_BYTES} bytes.`,
    );
  }

  if (!/^[A-Za-z0-9_-]+={0,2}$/.test(payload)) {
    throw new Error('Invalid share code: payload contains non-base64url characters.');
  }

  const compressed = Buffer.from(payload, 'base64url');
  if (compressed.length === 0) {
    throw new Error('Invalid share code: decoded payload is empty.');
  }

  let decompressed: Buffer;
  try {
    decompressed = zlib.inflateRawSync(compressed, {
      maxOutputLength: MAX_DECOMPRESSED_BYTES,
    });
  } catch (error) {
    const code =
      error && typeof error === 'object' && 'code' in error ? String(error.code) : undefined;
    const msg = error instanceof Error ? error.message : String(error);
    if (code === 'ERR_BUFFER_TOO_LARGE' || /maxOutputLength|larger than/i.test(msg)) {
      throw new Error(
        `Invalid share code: decompressed payload exceeds maximum limit of ${MAX_DECOMPRESSED_BYTES} bytes.`,
        { cause: error },
      );
    }
    throw new Error(`Invalid share code: failed to decompress payload (${msg}).`, {
      cause: error,
    });
  }

  if (decompressed.length > MAX_DECOMPRESSED_BYTES) {
    throw new Error(
      `Invalid share code: decompressed payload exceeds maximum limit of ${MAX_DECOMPRESSED_BYTES} bytes.`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(decompressed.toString('utf8'));
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid share code: decompressed payload is not valid JSON (${msg}).`, {
      cause: error,
    });
  }

  if (!isPlainObject(parsed)) {
    throw new Error('Invalid share code: expected a JSON object.');
  }

  return validateNativeConfigObject(parsed);
}

/**
 * Scan global `config.lines` and all harness `config.overrides[h].lines` for
 * `custom-command` widgets.
 */
export function findCustomCommands(config: StatuslineConfig): CustomCommandEntry[] {
  const entries: CustomCommandEntry[] = [];

  const scanLines = (scope: 'global' | HarnessId, lines: LineConfig[] | undefined) => {
    if (!lines) return;
    for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
      const line = lines[lineIndex]!;
      for (let widgetIndex = 0; widgetIndex < line.length; widgetIndex += 1) {
        const widget = line[widgetIndex]!;
        if (widget.type === 'custom-command') {
          entries.push({
            scope,
            lineIndex,
            widgetIndex,
            widgetId: widget.id,
            command: widget.command ?? '',
          });
        }
      }
    }
  };

  scanLines('global', config.lines);
  for (const harnessId of HARNESS_IDS) {
    scanLines(harnessId, config.overrides?.[harnessId]?.lines);
  }

  return entries;
}

/**
 * Return an immutable deep-cloned config with all `custom-command` widgets removed
 * from both global lines and harness overrides. Any previously non-empty line that
 * becomes empty after removal is also dropped.
 */
export function stripCustomCommands(config: StatuslineConfig): {
  config: StatuslineConfig;
  removed: CustomCommandEntry[];
} {
  const removed = findCustomCommands(config);
  const cloned = structuredClone(config);

  const filterLines = (lines: LineConfig[]): LineConfig[] => {
    const nextLines: LineConfig[] = [];
    for (const line of lines) {
      const wasEmpty = line.length === 0;
      const filtered = line.filter((widget) => widget.type !== 'custom-command');
      if (!wasEmpty && filtered.length === 0) {
        continue;
      }
      nextLines.push(filtered);
    }
    return nextLines;
  };

  cloned.lines = filterLines(cloned.lines);
  for (const harnessId of HARNESS_IDS) {
    const override = cloned.overrides?.[harnessId];
    if (override?.lines) {
      override.lines = filterLines(override.lines);
    }
  }

  return { config: cloned, removed };
}

/**
 * Export a validated `StatuslineConfig` as formatted/compact JSON or an `xsl1:` share code,
 * optionally stripping all `custom-command` widgets.
 */
export function exportConfig(
  config: StatuslineConfig,
  options: ExportConfigOptions = {},
): ExportConfigResult {
  const validated = StatuslineConfigSchema.parse(config);
  let workingConfig: StatuslineConfig = structuredClone(validated);
  let strippedCommands: CustomCommandEntry[] = [];

  if (options.stripCommands) {
    const stripped = stripCustomCommands(workingConfig);
    workingConfig = stripped.config;
    strippedCommands = stripped.removed;
  }

  const format: ExportFormat = options.format ?? 'json';
  const content =
    format === 'code'
      ? encodeShareCode(workingConfig)
      : options.compact
        ? JSON.stringify(workingConfig)
        : JSON.stringify(workingConfig, null, 2);

  return {
    content,
    format,
    config: workingConfig,
    strippedCommands,
    byteLength: Buffer.byteLength(content, 'utf8'),
  };
}

function hasCcstatuslineWidgetSignals(lines: unknown): boolean {
  if (!Array.isArray(lines)) {
    return false;
  }

  for (const line of lines) {
    if (!Array.isArray(line)) {
      continue;
    }
    for (const item of line) {
      if (!isPlainObject(item)) {
        continue;
      }
      for (const key of CC_EXCLUSIVE_WIDGET_KEYS) {
        if (item[key] !== undefined) {
          return true;
        }
      }
      if (item.merge === 'no-padding') {
        return true;
      }
      if (typeof item.type === 'string') {
        const trimmedType = item.type.trim();
        if (CC_EXCLUSIVE_WIDGET_TYPES.has(trimmedType) && !NATIVE_WIDGET_TYPES.has(trimmedType)) {
          return true;
        }
      }
    }
  }

  return false;
}

/**
 * Distinguish a parsed JSON configuration object between ccstatusline (v1-v3)
 * and native xstatusline JSON using strong structural signals.
 * Invalid native xstatusline configs stay classified as `'xstatusline-json'`
 * so schema validation surfaces accurate errors instead of silently falling back.
 */
export function detectConfigFormat(
  raw: Record<string, unknown>,
): 'xstatusline-json' | 'ccstatusline' {
  // Unambiguous ccstatusline structural properties
  if (Array.isArray(raw.widgets)) {
    return 'ccstatusline';
  }
  if (raw.overrideForegroundColor !== undefined || raw.overrideBackgroundColor !== undefined) {
    return 'ccstatusline';
  }
  if (typeof raw.colorLevel === 'number') {
    return 'ccstatusline';
  }
  if (
    typeof raw.colorLevel === 'string' &&
    CC_LEGACY_COLOR_LEVELS.has(raw.colorLevel.trim().toLowerCase())
  ) {
    return 'ccstatusline';
  }

  if (isPlainObject(raw.powerline)) {
    const pl = raw.powerline;
    if (
      pl.separators !== undefined ||
      pl.startCaps !== undefined ||
      pl.endCaps !== undefined ||
      pl.theme !== undefined
    ) {
      return 'ccstatusline';
    }
  }

  if (hasCcstatuslineWidgetSignals(raw.lines)) {
    return 'ccstatusline';
  }

  // ccstatusline v2/v3 version marker when no xstatusline-exclusive keys are present
  const hasNativeExclusiveKeys = Object.keys(raw).some((key) => NATIVE_EXCLUSIVE_TOP_KEYS.has(key));
  if (typeof raw.version === 'number' && raw.version >= 2 && !hasNativeExclusiveKeys) {
    return 'ccstatusline';
  }

  return 'xstatusline-json';
}

/**
 * Parse, auto-detect (or enforce), validate, and security-scan a config payload
 * from raw text (native JSON, `xsl1:` share code, or ccstatusline JSON).
 */
export function importConfigFromText(
  rawText: string,
  options: { from?: ImportSourceFormat } = {},
): UnifiedImportResult {
  const byteLength = Buffer.byteLength(rawText, 'utf8');
  if (byteLength > MAX_IMPORT_BYTES) {
    throw new Error(`Import input exceeds maximum allowed size (${MAX_IMPORT_BYTES} bytes).`);
  }

  const from: ImportSourceFormat = options.from ?? 'auto';
  const trimmed = rawText.trim();

  if (!trimmed) {
    throw new Error('Import input is empty.');
  }

  if (isShareCode(trimmed)) {
    if (from === 'ccstatusline') {
      throw new Error(
        `Input appears to be an xstatusline share code ("${SHARE_CODE_PREFIX}..."), which is incompatible with --from ccstatusline. Use --from auto or --from xstatusline.`,
      );
    }
    const decoded = decodeShareCode(trimmed);
    return {
      config: decoded.config,
      detectedFormat: 'xstatusline-code',
      sourceVersion: decoded.config.version,
      mappedWidgets: countConfigWidgets(decoded.config),
      skippedWidgets: 0,
      warnings: decoded.warnings,
      customCommands: findCustomCommands(decoded.config),
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to parse config JSON: ${msg}`, { cause: error });
  }

  if (!isPlainObject(parsed)) {
    throw new Error(
      `Invalid config input: expected a top-level JSON object or "${SHARE_CODE_PREFIX}" share code.`,
    );
  }

  if (from === 'ccstatusline') {
    const cc = importCcstatuslineObject(parsed);
    return {
      config: cc.config,
      detectedFormat: 'ccstatusline',
      sourceVersion: cc.sourceVersion,
      mappedWidgets: cc.mappedWidgets,
      skippedWidgets: cc.skippedWidgets,
      warnings: cc.warnings,
      customCommands: findCustomCommands(cc.config),
    };
  }

  if (from === 'xstatusline') {
    const native = validateNativeConfigObject(parsed);
    return {
      config: native.config,
      detectedFormat: 'xstatusline-json',
      sourceVersion: native.config.version,
      mappedWidgets: countConfigWidgets(native.config),
      skippedWidgets: 0,
      warnings: native.warnings,
      customCommands: findCustomCommands(native.config),
    };
  }

  const detected = detectConfigFormat(parsed);
  if (detected === 'ccstatusline') {
    const cc = importCcstatuslineObject(parsed);
    return {
      config: cc.config,
      detectedFormat: 'ccstatusline',
      sourceVersion: cc.sourceVersion,
      mappedWidgets: cc.mappedWidgets,
      skippedWidgets: cc.skippedWidgets,
      warnings: cc.warnings,
      customCommands: findCustomCommands(cc.config),
    };
  }

  const native = validateNativeConfigObject(parsed);
  return {
    config: native.config,
    detectedFormat: 'xstatusline-json',
    sourceVersion: native.config.version,
    mappedWidgets: countConfigWidgets(native.config),
    skippedWidgets: 0,
    warnings: native.warnings,
    customCommands: findCustomCommands(native.config),
  };
}

/**
 * Read a config file from disk (expanding leading `~`) and import it via `importConfigFromText`.
 */
export function importConfigFromFile(
  filePath: string,
  options: { from?: ImportSourceFormat } = {},
): UnifiedImportResult {
  const expanded = expandHome(filePath.trim());
  const resolvedPath = path.resolve(expanded);

  const rawText = readRegularFileBounded(resolvedPath, MAX_IMPORT_BYTES, {
    missing: `Config file not found at ${resolvedPath}`,
    directory: `Expected a config file, but "${resolvedPath}" is a directory.`,
    nonRegular: `Expected a regular file, but "${resolvedPath}" is not a regular file.`,
    tooLarge: `Config file at ${resolvedPath} exceeds maximum allowed size (${MAX_IMPORT_BYTES} bytes).`,
    readFailedPrefix: `Failed to read config file at ${resolvedPath}`,
  });

  return importConfigFromText(rawText, options);
}
