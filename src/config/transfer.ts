import path from 'node:path';
import zlib from 'node:zlib';
import { HARNESS_IDS, type HarnessId } from '../core/types.js';
import { POWERLINE_GLYPHS } from '../render/themes.js';
import { expandHome } from './defaults.js';
import {
  CCSTATUSLINE_EXCLUSIVE_WIDGET_TYPES,
  CCSTATUSLINE_WIDGET_TYPES,
  importCcstatuslineObject,
  type PresentNestedKeys,
} from './import-ccstatusline.js';
import {
  NUMBER_FORMAT_KINDS,
  StatuslineConfigSchema,
  WIDGET_TYPES,
  type CacheSettings,
  type CodexRenderOptions,
  type GlobalNumberFormat,
  type HarnessOverrideConfig,
  type LineConfig,
  type PowerlineConfig,
  type StatuslineConfig,
  type UpdateSettings,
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
  /** Canonical top-level `StatuslineConfig` keys explicitly present in the raw import payload. */
  presentTopLevelKeys?: string[];
  /** Nested object keys explicitly present in the raw import payload for granular merge overlays. */
  presentNestedKeys?: PresentNestedKeys;
}

export type ParsedImportResult = UnifiedImportResult;

export interface MergeImportResult {
  config: StatuslineConfig;
  updatedKeys: string[];
}

const NATIVE_CONFIG_KEYS = new Set<string>(Object.keys(StatuslineConfigSchema.shape));
const NATIVE_WIDGET_TYPES = new Set<string>(WIDGET_TYPES);
const KNOWN_CC_WIDGET_TYPES = new Set<string>(CCSTATUSLINE_WIDGET_TYPES);
const NATIVE_NUMBER_FORMAT_KIND_SET = new Set<string>(NUMBER_FORMAT_KINDS);

const NATIVE_EXCLUSIVE_TOP_KEYS = new Set<string>([
  'theme',
  'iconStyle',
  'truncateMode',
  'globalFg',
  'globalBg',
  'cache',
  'update',
  'maxLines',
  'codex',
  'overrides',
]);

const CC_EXCLUSIVE_TOP_KEYS = new Set<string>([
  'overrideForegroundColor',
  'overrideBackgroundColor',
  'gitCacheTtlSeconds',
  'customCommandCacheTtlSeconds',
  'terminalWidthCacheTtlSeconds',
]);

const CC_LEGACY_COLOR_LEVELS = new Set<string>(['basic', 'ansi256', '24bit', '0', '1', '2', '3']);

const CC_EXCLUSIVE_WIDGET_KEYS = new Set<string>([
  'color',
  'backgroundColor',
  'customText',
  'customSymbol',
  'commandPath',
  'timeout',
]);

const SCALAR_TOP_LEVEL_KEYS = [
  'theme',
  'colorLevel',
  'iconStyle',
  'defaultSeparator',
  'defaultPadding',
  'defaultPaddingSide',
  'flexMode',
  'truncateMode',
  'globalBold',
  'globalFg',
  'globalBg',
  'minimalistMode',
  'inheritSeparatorColors',
  'maxLines',
] as const;

const SCALAR_OVERRIDE_KEYS = [
  'theme',
  'colorLevel',
  'iconStyle',
  'defaultSeparator',
  'defaultPadding',
  'defaultPaddingSide',
  'flexMode',
  'truncateMode',
  'globalBold',
  'globalFg',
  'globalBg',
  'minimalistMode',
  'inheritSeparatorColors',
  'maxLines',
] as const;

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

function collectPresentNestedKeys(safeRaw: Record<string, unknown>): PresentNestedKeys {
  const nested: PresentNestedKeys = {};

  if (isPlainObject(safeRaw.powerline)) {
    nested.powerline = Object.keys(safeRaw.powerline);
  }
  if (isPlainObject(safeRaw.codex)) {
    nested.codex = Object.keys(safeRaw.codex);
  }
  if (isPlainObject(safeRaw.numberFormat)) {
    nested.numberFormat = Object.keys(safeRaw.numberFormat).filter((k) =>
      NATIVE_NUMBER_FORMAT_KIND_SET.has(k),
    );
  }
  if (isPlainObject(safeRaw.cache)) {
    nested.cache = Object.keys(safeRaw.cache);
  }
  if (isPlainObject(safeRaw.update)) {
    nested.update = Object.keys(safeRaw.update);
  }
  if (isPlainObject(safeRaw.overrides)) {
    const overrideKeys: Record<string, string[]> = {};
    for (const harnessId of HARNESS_IDS) {
      const harnessRaw = safeRaw.overrides[harnessId];
      if (isPlainObject(harnessRaw)) {
        overrideKeys[harnessId] = Object.keys(harnessRaw);
      }
    }
    if (Object.keys(overrideKeys).length > 0) {
      nested.overrides = overrideKeys;
    }
  }

  return nested;
}

function validateNativeConfigObject(raw: Record<string, unknown>): {
  config: StatuslineConfig;
  warnings: string[];
  presentTopLevelKeys: string[];
  presentNestedKeys: PresentNestedKeys;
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

  const presentTopLevelKeys = knownKeys.filter((key) => key !== 'version');
  const presentNestedKeys = collectPresentNestedKeys(safeRaw);

  return { config: validated.data, warnings, presentTopLevelKeys, presentNestedKeys };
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
  presentTopLevelKeys: string[];
  presentNestedKeys: PresentNestedKeys;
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
 * Extract `custom-command` widgets from `config`.
 * When `baseline` is provided (e.g. during `--merge`), returns only commands that are newly
 * introduced or added beyond what `baseline` already contained in each `(scope, command)` bucket.
 */
export function extractCustomCommands(
  config: StatuslineConfig,
  baseline?: StatuslineConfig,
): CustomCommandEntry[] {
  const currentEntries = findCustomCommands(config);
  if (!baseline) {
    return currentEntries;
  }

  const baselineCounts = new Map<string, number>();
  for (const entry of findCustomCommands(baseline)) {
    const key = `${entry.scope}\0${entry.command}`;
    baselineCounts.set(key, (baselineCounts.get(key) ?? 0) + 1);
  }

  const introduced: CustomCommandEntry[] = [];
  for (const entry of currentEntries) {
    const key = `${entry.scope}\0${entry.command}`;
    const existing = baselineCounts.get(key) ?? 0;
    if (existing > 0) {
      baselineCounts.set(key, existing - 1);
    } else {
      introduced.push(entry);
    }
  }

  return introduced;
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

function mergeGlobalNumberFormatValues(
  base: GlobalNumberFormat | undefined,
  incoming: GlobalNumberFormat | undefined,
  presentKinds?: string[],
): GlobalNumberFormat | undefined {
  if (!incoming) {
    return base ? structuredClone(base) : undefined;
  }
  const merged: GlobalNumberFormat = base ? structuredClone(base) : {};
  const allowedKinds = presentKinds ? new Set(presentKinds) : null;

  for (const kind of NUMBER_FORMAT_KINDS) {
    if (allowedKinds && !allowedKinds.has(kind)) {
      continue;
    }
    const incomingEntry = incoming[kind];
    if (incomingEntry) {
      merged[kind] = {
        ...merged[kind],
        ...structuredClone(incomingEntry),
      };
    }
  }

  return Object.keys(merged).length > 0 ? merged : undefined;
}

function mergeCacheValues(
  base: CacheSettings | undefined,
  incoming: CacheSettings | undefined,
  presentKeys?: string[],
): CacheSettings | undefined {
  if (!incoming) {
    return base ? structuredClone(base) : undefined;
  }
  const merged: CacheSettings = base ? structuredClone(base) : {};
  const allowed = presentKeys ? new Set(presentKeys) : null;

  const keys: Array<keyof CacheSettings> = [
    'gitTtlSeconds',
    'customCommandTtlSeconds',
    'terminalWidthTtlSeconds',
  ];
  for (const key of keys) {
    if (allowed && !allowed.has(key)) continue;
    if (incoming[key] !== undefined) {
      merged[key] = incoming[key];
    }
  }

  return Object.keys(merged).length > 0 ? merged : undefined;
}

function mergeUpdateValues(
  base: UpdateSettings | undefined,
  incoming: UpdateSettings | undefined,
  presentKeys?: string[],
): UpdateSettings | undefined {
  if (!incoming) {
    return base ? structuredClone(base) : undefined;
  }
  const merged: UpdateSettings = base ? structuredClone(base) : {};
  const allowed = presentKeys ? new Set(presentKeys) : null;

  const keys: Array<keyof UpdateSettings> = ['mode', 'checkIntervalHours', 'channel'];
  for (const key of keys) {
    if (allowed && !allowed.has(key)) continue;
    const val = incoming[key];
    if (val !== undefined) {
      (merged as Record<string, unknown>)[key] = val;
    }
  }

  return Object.keys(merged).length > 0 ? merged : undefined;
}

function mergePowerlineValues(
  base: PowerlineConfig,
  incoming: PowerlineConfig,
  presentKeys?: string[],
): PowerlineConfig {
  const merged: PowerlineConfig = structuredClone(base);
  const allowed = presentKeys && presentKeys.length > 0 ? new Set(presentKeys) : null;

  const keys: Array<keyof PowerlineConfig> = [
    'enabled',
    'style',
    'startCap',
    'endCap',
    'autoAlign',
    'continueThemeAcrossLines',
  ];
  for (const key of keys) {
    if (allowed && !allowed.has(key)) continue;
    const val = incoming[key];
    if (val !== undefined) {
      (merged as Record<string, unknown>)[key] = val;
    }
  }

  // When style switches without explicit cap overrides, follow the new style's default caps
  // if the existing config still used the previous style's default caps.
  if (merged.style !== base.style) {
    const prevGlyphs = POWERLINE_GLYPHS[base.style];
    const nextGlyphs = POWERLINE_GLYPHS[merged.style];
    const hasExplicitStartCap =
      (allowed === null || allowed.has('startCap')) && incoming.startCap !== undefined;
    const hasExplicitEndCap =
      (allowed === null || allowed.has('endCap')) && incoming.endCap !== undefined;
    if (!hasExplicitStartCap && base.startCap === prevGlyphs.startCap) {
      merged.startCap = nextGlyphs.startCap;
    }
    if (!hasExplicitEndCap && base.endCap === prevGlyphs.endCap) {
      merged.endCap = nextGlyphs.endCap;
    }
  }

  return merged;
}

function mergeCodexValues(
  base: CodexRenderOptions | undefined,
  incoming: CodexRenderOptions | undefined,
  presentKeys?: string[],
): CodexRenderOptions | undefined {
  if (!incoming) {
    return base ? structuredClone(base) : undefined;
  }
  if (!base) {
    return structuredClone(incoming);
  }
  const merged: CodexRenderOptions = structuredClone(base);
  const allowed = presentKeys && presentKeys.length > 0 ? new Set(presentKeys) : null;

  const keys: Array<keyof CodexRenderOptions> = ['mode', 'maxItems', 'compact'];
  for (const key of keys) {
    if (allowed && !allowed.has(key)) continue;
    const val = incoming[key];
    if (val !== undefined) {
      (merged as Record<string, unknown>)[key] = val;
    }
  }

  return merged;
}

function mergeSingleHarnessOverride(
  base: HarnessOverrideConfig | undefined,
  incoming: HarnessOverrideConfig,
  presentFields?: string[],
): HarnessOverrideConfig {
  const merged: HarnessOverrideConfig = base ? structuredClone(base) : {};
  const allowed = presentFields ? new Set(presentFields) : null;

  for (const key of SCALAR_OVERRIDE_KEYS) {
    if (allowed && !allowed.has(key)) continue;
    const val = incoming[key];
    if (val !== undefined) {
      (merged as Record<string, unknown>)[key] = val;
    }
  }

  if ((!allowed || allowed.has('powerline')) && incoming.powerline) {
    merged.powerline = {
      ...merged.powerline,
      ...structuredClone(incoming.powerline),
    };
  }

  if ((!allowed || allowed.has('codex')) && incoming.codex) {
    merged.codex = {
      ...merged.codex,
      ...structuredClone(incoming.codex),
    };
  }

  if ((!allowed || allowed.has('numberFormat')) && incoming.numberFormat) {
    merged.numberFormat = mergeGlobalNumberFormatValues(merged.numberFormat, incoming.numberFormat);
  }

  if ((!allowed || allowed.has('cache')) && incoming.cache) {
    merged.cache = mergeCacheValues(merged.cache, incoming.cache);
  }

  if ((!allowed || allowed.has('lines')) && incoming.lines !== undefined) {
    merged.lines = structuredClone(incoming.lines);
  }

  return merged;
}

/**
 * Overlay only explicitly present fields from `parsed` onto `current` without mutating either input.
 * Deep-merges `powerline`, `codex`, `numberFormat`, `cache`, `update`, and per-harness `overrides`
 * while preserving untouched local settings and harness overrides, then validates against
 * `StatuslineConfigSchema`.
 */
export function mergeImportedConfig(
  current: StatuslineConfig,
  parsed: ParsedImportResult,
): MergeImportResult {
  const merged: StatuslineConfig = structuredClone(current);
  const incoming = parsed.config;
  const updatedKeys: string[] = [];

  const markUpdated = (key: string) => {
    if (!updatedKeys.includes(key)) {
      updatedKeys.push(key);
    }
  };

  const explicitTopKeys = parsed.presentTopLevelKeys
    ? new Set(parsed.presentTopLevelKeys.filter((k) => k !== 'version'))
    : null;
  const shouldOverlay = (key: string): boolean =>
    explicitTopKeys === null ? true : explicitTopKeys.has(key);

  for (const key of SCALAR_TOP_LEVEL_KEYS) {
    if (!shouldOverlay(key)) continue;
    const val = incoming[key];
    if (val !== undefined) {
      (merged as Record<string, unknown>)[key] = val;
      markUpdated(key);
    }
  }

  if (shouldOverlay('powerline') && incoming.powerline) {
    const presentPlKeys = parsed.presentNestedKeys?.powerline;
    if (!presentPlKeys || presentPlKeys.length > 0) {
      merged.powerline = mergePowerlineValues(merged.powerline, incoming.powerline, presentPlKeys);
      markUpdated('powerline');
    }
  }

  if (shouldOverlay('codex') && incoming.codex) {
    const presentCodexKeys = parsed.presentNestedKeys?.codex;
    if (!presentCodexKeys || presentCodexKeys.length > 0) {
      merged.codex = mergeCodexValues(merged.codex, incoming.codex, presentCodexKeys);
      markUpdated('codex');
    }
  }

  if (shouldOverlay('numberFormat') && incoming.numberFormat) {
    const presentKinds = parsed.presentNestedKeys?.numberFormat;
    if (!presentKinds || presentKinds.length > 0) {
      merged.numberFormat = mergeGlobalNumberFormatValues(
        merged.numberFormat,
        incoming.numberFormat,
        presentKinds,
      );
      markUpdated('numberFormat');
    }
  }

  if (shouldOverlay('cache') && incoming.cache) {
    const presentCacheKeys = parsed.presentNestedKeys?.cache;
    if (!presentCacheKeys || presentCacheKeys.length > 0) {
      merged.cache = mergeCacheValues(merged.cache, incoming.cache, presentCacheKeys);
      markUpdated('cache');
    }
  }

  if (shouldOverlay('update') && incoming.update) {
    const presentUpdateKeys = parsed.presentNestedKeys?.update;
    if (!presentUpdateKeys || presentUpdateKeys.length > 0) {
      merged.update = mergeUpdateValues(merged.update, incoming.update, presentUpdateKeys);
      markUpdated('update');
    }
  }

  if (shouldOverlay('lines') && incoming.lines !== undefined) {
    merged.lines = structuredClone(incoming.lines);
    markUpdated('lines');
  }

  if (shouldOverlay('overrides') && incoming.overrides) {
    const presentOverrides = parsed.presentNestedKeys?.overrides;
    let mergedAnyOverride = false;
    for (const harnessId of HARNESS_IDS) {
      if (presentOverrides && !Object.hasOwn(presentOverrides, harnessId)) {
        continue;
      }
      const incomingOverride = incoming.overrides[harnessId];
      if (!incomingOverride) {
        continue;
      }
      merged.overrides[harnessId] = mergeSingleHarnessOverride(
        merged.overrides[harnessId],
        incomingOverride,
        presentOverrides?.[harnessId],
      );
      mergedAnyOverride = true;
    }
    if (mergedAnyOverride) {
      markUpdated('overrides');
    }
  }

  const validated = StatuslineConfigSchema.parse(merged);
  return { config: validated, updatedKeys };
}

function hasCcstatuslineWidgetSignals(lines: unknown, hasNativeExclusiveKeys: boolean): boolean {
  if (!Array.isArray(lines)) {
    return false;
  }

  let hasWidgetWithoutIdWithKnownCcType = false;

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
        if (
          CCSTATUSLINE_EXCLUSIVE_WIDGET_TYPES.has(trimmedType) &&
          !NATIVE_WIDGET_TYPES.has(trimmedType)
        ) {
          return true;
        }
        if (item.id === undefined && KNOWN_CC_WIDGET_TYPES.has(trimmedType)) {
          hasWidgetWithoutIdWithKnownCcType = true;
        }
      }
    }
  }

  // Versionless ccstatusline snippets omit widget `id` (required in native xstatusline JSON).
  if (hasWidgetWithoutIdWithKnownCcType && !hasNativeExclusiveKeys) {
    return true;
  }

  return false;
}

function hasCcstatuslineNumberFormatSignal(rawNumberFormat: unknown): boolean {
  if (typeof rawNumberFormat === 'string') {
    return true;
  }
  if (!isPlainObject(rawNumberFormat)) {
    return false;
  }
  const keys = Object.keys(rawNumberFormat);
  if (keys.length === 0) {
    return false;
  }
  // Flat `{ style, decimals }` or pluralized ccstatusline aliases (`tokens`, `percentage`)
  // are not valid native `GlobalNumberFormatSchema` keys.
  if (
    rawNumberFormat.style !== undefined ||
    rawNumberFormat.decimals !== undefined ||
    rawNumberFormat.tokens !== undefined ||
    rawNumberFormat.percentage !== undefined
  ) {
    return true;
  }
  return false;
}

/**
 * Distinguish a parsed JSON configuration object between ccstatusline (v1-v4)
 * and native xstatusline JSON using strong structural signals.
 * Invalid native xstatusline configs stay classified as `'xstatusline-json'`
 * so schema validation surfaces accurate errors instead of silently falling back.
 */
export function detectConfigFormat(
  raw: Record<string, unknown>,
): 'xstatusline-json' | 'ccstatusline' {
  // Unambiguous ccstatusline structural properties (v1-v4)
  if (Array.isArray(raw.widgets)) {
    return 'ccstatusline';
  }
  for (const ccKey of CC_EXCLUSIVE_TOP_KEYS) {
    if (raw[ccKey] !== undefined) {
      return 'ccstatusline';
    }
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

  const hasNativeExclusiveKeys =
    raw.version === 1 || Object.keys(raw).some((key) => NATIVE_EXCLUSIVE_TOP_KEYS.has(key));

  if (hasCcstatuslineWidgetSignals(raw.lines, hasNativeExclusiveKeys)) {
    return 'ccstatusline';
  }

  if (!hasNativeExclusiveKeys && hasCcstatuslineNumberFormatSignal(raw.numberFormat)) {
    return 'ccstatusline';
  }

  // ccstatusline v2/v3/v4 version marker when no xstatusline-exclusive keys are present
  if (typeof raw.version === 'number' && raw.version >= 2 && !hasNativeExclusiveKeys) {
    return 'ccstatusline';
  }

  return 'xstatusline-json';
}

/**
 * Parse, auto-detect (or enforce), validate, and security-scan a config payload
 * from raw text (native JSON, `xsl1:` share code, or ccstatusline v1-v4 JSON),
 * populating `presentTopLevelKeys` and `presentNestedKeys` for Merge mode.
 */
export function parseImportPayload(
  rawText: string,
  options: { from?: ImportSourceFormat } = {},
): ParsedImportResult {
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
      presentTopLevelKeys: decoded.presentTopLevelKeys,
      presentNestedKeys: decoded.presentNestedKeys,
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
      presentTopLevelKeys: cc.presentTopLevelKeys,
      presentNestedKeys: cc.presentNestedKeys,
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
      presentTopLevelKeys: native.presentTopLevelKeys,
      presentNestedKeys: native.presentNestedKeys,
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
      presentTopLevelKeys: cc.presentTopLevelKeys,
      presentNestedKeys: cc.presentNestedKeys,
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
    presentTopLevelKeys: native.presentTopLevelKeys,
    presentNestedKeys: native.presentNestedKeys,
  };
}

/**
 * Alias of `parseImportPayload` retained for backwards compatibility.
 */
export function importConfigFromText(
  rawText: string,
  options: { from?: ImportSourceFormat } = {},
): UnifiedImportResult {
  return parseImportPayload(rawText, options);
}

/**
 * Read a config file from disk (expanding leading `~`) and import it via `parseImportPayload`.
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

  return parseImportPayload(rawText, options);
}
