import type {
  CodexRenderOptions,
  HarnessOverrideConfig,
  LineConfig,
  PowerlineConfig,
  StatuslineConfig,
} from '../../config/schema.js';
import { resolveConfigForHarness } from '../../config/store.js';
import type { PrimaryHarnessId, ResolvedStatuslineConfig } from '../../core/types.js';

export type ConfigScope = 'global' | PrimaryHarnessId;

export interface ScopeBadgeInfo {
  emoji: string;
  accentColor?: string;
  label: string;
  shortName: string;
  isOverride: boolean;
}

export const HARNESS_META: Record<
  PrimaryHarnessId,
  {
    emoji: string;
    accentColor: string;
    displayName: string;
    shortLabel: string;
    shortCode: string;
  }
> = {
  claude: {
    emoji: '✻',
    accentColor: '#fab387',
    displayName: 'Claude Code',
    shortLabel: 'Claude',
    shortCode: 'CC',
  },
  agy: {
    emoji: '✦',
    accentColor: '#89b4fa',
    displayName: 'Antigravity CLI',
    shortLabel: 'AGY',
    shortCode: 'AGY',
  },
  grok: {
    emoji: '⊘',
    accentColor: '#cdd6f4',
    displayName: 'Grok CLI',
    shortLabel: 'Grok',
    shortCode: 'GK',
  },
  codex: {
    emoji: '❖',
    accentColor: '#a6e3a1',
    displayName: 'Codex CLI',
    shortLabel: 'Codex',
    shortCode: 'CDX',
  },
};

export function getScopeBadgeInfo(scope: ConfigScope): ScopeBadgeInfo {
  if (scope === 'global') {
    return { emoji: '🌐', label: 'Global', shortName: 'Global', isOverride: false };
  }
  const meta = HARNESS_META[scope];
  return {
    emoji: meta.emoji,
    accentColor: meta.accentColor,
    label: `${meta.shortLabel} Override`,
    shortName: meta.shortLabel,
    isOverride: true,
  };
}

/**
 * Return the effective resolved configuration for editing in the active scope.
 * - `'global'` returns global settings directly (no harness override applied; `activeHarness` defaults to `'claude'`).
 * - A `PrimaryHarnessId` returns global settings merged with `overrides[scope]`, where `lines`
 *   may be truncated by `maxLines`. Line/widget editors MUST use `getEditableLinesForScope` instead
 *   of `effective.lines` so rows beyond `maxLines` remain editable.
 */
export function getEffectiveConfigForScope(
  config: StatuslineConfig,
  scope: ConfigScope,
): ResolvedStatuslineConfig {
  if (scope === 'global') {
    return {
      version: config.version,
      theme: config.theme,
      colorLevel: config.colorLevel,
      iconStyle: config.iconStyle,
      defaultSeparator: config.defaultSeparator,
      defaultPadding: config.defaultPadding,
      flexMode: config.flexMode,
      truncateMode: config.truncateMode,
      globalBold: config.globalBold,
      globalFg: config.globalFg,
      globalBg: config.globalBg,
      maxLines: config.maxLines,
      powerline: { ...config.powerline },
      codex: config.codex ? { ...config.codex } : undefined,
      lines: structuredClone(config.lines),
      activeHarness: 'claude',
    };
  }
  return resolveConfigForHarness(config, scope);
}

/**
 * Read the editable lines for the active scope without applying `maxLines` truncation,
 * so the user can edit all configured rows even when `maxLines` is set.
 */
export function getEditableLinesForScope(
  config: StatuslineConfig,
  scope: ConfigScope,
): LineConfig[] {
  if (scope === 'global') {
    return structuredClone(config.lines);
  }
  const overrideLines = config.overrides?.[scope]?.lines;
  return structuredClone(overrideLines ?? config.lines);
}

function pruneEmptyOverride(
  config: StatuslineConfig,
  harnessId: PrimaryHarnessId,
  nextOverride: HarnessOverrideConfig,
): StatuslineConfig {
  const cleanedEntries = Object.entries(nextOverride).filter(([, value]) => {
    if (value === undefined) return false;
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
      return Object.values(value).some((v) => v !== undefined);
    }
    return true;
  });

  const nextOverrides = { ...(config.overrides ?? {}) };
  if (cleanedEntries.length === 0) {
    delete nextOverrides[harnessId];
  } else {
    nextOverrides[harnessId] = Object.fromEntries(cleanedEntries) as HarnessOverrideConfig;
  }

  return {
    ...config,
    overrides: nextOverrides,
  };
}

/**
 * Update the lines array for the active scope without mutating `config`.
 * In harness override scope, writes exclusively to `overrides[scope].lines`.
 */
export function updateLinesForScope(
  config: StatuslineConfig,
  scope: ConfigScope,
  lines: LineConfig[],
): StatuslineConfig {
  const clonedLines = structuredClone(lines);
  if (scope === 'global') {
    return {
      ...config,
      lines: clonedLines,
    };
  }
  const existing = config.overrides?.[scope] ?? {};
  return {
    ...config,
    overrides: {
      ...(config.overrides ?? {}),
      [scope]: {
        ...existing,
        lines: clonedLines,
      },
    },
  };
}

/**
 * Update a single line at `lineIndex` within the active scope.
 */
export function updateSingleLineForScope(
  config: StatuslineConfig,
  scope: ConfigScope,
  lineIndex: number,
  nextLine: LineConfig,
): StatuslineConfig {
  const lines = getEditableLinesForScope(config, scope);
  if (lineIndex < 0 || lineIndex >= lines.length) {
    return config;
  }
  lines[lineIndex] = structuredClone(nextLine);
  return updateLinesForScope(config, scope, lines);
}

function stripUndefinedEntries<T extends Record<string, unknown>>(obj: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(obj).filter(([, value]) => value !== undefined),
  ) as Partial<T>;
}

/**
 * Patch `powerline` properties in Global or Harness Override scope.
 */
export function updatePowerlineForScope(
  config: StatuslineConfig,
  scope: ConfigScope,
  patch: Partial<PowerlineConfig>,
): StatuslineConfig {
  if (scope === 'global') {
    return {
      ...config,
      powerline: {
        ...config.powerline,
        ...patch,
      },
    };
  }
  const existing = config.overrides?.[scope] ?? {};
  const nextPowerline = stripUndefinedEntries({
    ...(existing.powerline ?? {}),
    ...patch,
  });
  return pruneEmptyOverride(config, scope, {
    ...existing,
    powerline: Object.keys(nextPowerline).length > 0 ? nextPowerline : undefined,
  });
}

/**
 * Patch `codex` render options in Global or Harness Override scope.
 */
export function updateCodexOptionsForScope(
  config: StatuslineConfig,
  scope: ConfigScope,
  patch: Partial<CodexRenderOptions>,
): StatuslineConfig {
  if (scope === 'global') {
    const current = config.codex ?? { mode: 'mcp' as const, compact: false };
    const merged = stripUndefinedEntries({
      ...current,
      ...patch,
    }) as CodexRenderOptions;
    return {
      ...config,
      codex: {
        mode: merged.mode ?? 'mcp',
        compact: merged.compact ?? false,
        ...(merged.maxItems !== undefined ? { maxItems: merged.maxItems } : {}),
      },
    };
  }
  const existing = config.overrides?.[scope] ?? {};
  const nextCodex = stripUndefinedEntries({
    ...(existing.codex ?? {}),
    ...patch,
  });
  return pruneEmptyOverride(config, scope, {
    ...existing,
    codex: Object.keys(nextCodex).length > 0 ? nextCodex : undefined,
  });
}

type ScalarScopeField =
  | 'theme'
  | 'colorLevel'
  | 'iconStyle'
  | 'defaultSeparator'
  | 'defaultPadding'
  | 'flexMode'
  | 'truncateMode'
  | 'globalBold'
  | 'globalFg'
  | 'globalBg'
  | 'maxLines';

/**
 * Update a top-level scalar option in Global or Harness Override scope.
 */
export function updateFieldForScope<K extends ScalarScopeField>(
  config: StatuslineConfig,
  scope: ConfigScope,
  key: K,
  value: StatuslineConfig[K],
): StatuslineConfig {
  if (scope === 'global') {
    return {
      ...config,
      [key]: value,
    };
  }
  const existing = config.overrides?.[scope] ?? {};
  return pruneEmptyOverride(config, scope, {
    ...existing,
    [key]: value,
  });
}

/**
 * Remove a specific field from `overrides[harnessId]` so it inherits from Global again.
 */
export function resetScopeField(
  config: StatuslineConfig,
  harnessId: PrimaryHarnessId,
  key: keyof HarnessOverrideConfig,
): StatuslineConfig {
  const existing = config.overrides?.[harnessId];
  if (!existing) {
    return config;
  }
  const next = { ...existing };
  delete next[key];
  return pruneEmptyOverride(config, harnessId, next);
}

/**
 * Remove a nested field inside `overrides[harnessId].powerline` or `.codex` so it inherits from Global.
 */
export function resetNestedScopeField<K extends 'powerline' | 'codex'>(
  config: StatuslineConfig,
  harnessId: PrimaryHarnessId,
  group: K,
  subKey: keyof NonNullable<HarnessOverrideConfig[K]>,
): StatuslineConfig {
  const existing = config.overrides?.[harnessId];
  const groupObj = existing?.[group];
  if (!existing || !groupObj) {
    return config;
  }
  const nextGroup: Record<string, unknown> = { ...(groupObj as Record<string, unknown>) };
  delete nextGroup[String(subKey)];
  const cleaned = stripUndefinedEntries(nextGroup);
  return pruneEmptyOverride(config, harnessId, {
    ...existing,
    [group]: Object.keys(cleaned).length > 0 ? cleaned : undefined,
  });
}

/**
 * Check whether a top-level field has an explicit override in `scope`.
 */
export function isFieldOverriddenInScope(
  config: StatuslineConfig,
  scope: ConfigScope,
  key: keyof HarnessOverrideConfig,
): boolean {
  if (scope === 'global') {
    return false;
  }
  const val = config.overrides?.[scope]?.[key];
  if (val === undefined) {
    return false;
  }
  if (typeof val === 'object' && val !== null && !Array.isArray(val)) {
    return Object.values(val).some((v) => v !== undefined);
  }
  return true;
}

/**
 * Clear all overrides for a specific harness so it fully inherits Global settings.
 */
export function resetHarnessOverride(
  config: StatuslineConfig,
  harnessId: PrimaryHarnessId,
): StatuslineConfig {
  if (!config.overrides?.[harnessId]) {
    return config;
  }
  const nextOverrides = { ...config.overrides };
  delete nextOverrides[harnessId];
  return {
    ...config,
    overrides: nextOverrides,
  };
}

/**
 * Produce a concise human-readable summary of active overrides for a harness.
 */
export function summarizeHarnessOverride(
  config: StatuslineConfig,
  harnessId: PrimaryHarnessId,
): { count: number; summary: string } {
  const ov = config.overrides?.[harnessId];
  if (!ov) {
    return { count: 0, summary: 'Inherits Global (0 overrides)' };
  }

  const parts: string[] = [];
  if (ov.theme !== undefined) parts.push(`Theme: ${ov.theme}`);
  if (ov.powerline?.enabled !== undefined) {
    parts.push(`Powerline: ${ov.powerline.enabled ? 'ON' : 'OFF'}`);
  } else if (ov.powerline && Object.values(ov.powerline).some((v) => v !== undefined)) {
    parts.push('Powerline: custom');
  }
  if (ov.maxLines !== undefined) parts.push(`Max Lines: ${ov.maxLines}`);
  if (ov.lines !== undefined) parts.push(`Lines: ${ov.lines.length} custom`);
  if (ov.iconStyle !== undefined) parts.push(`Icons: ${ov.iconStyle}`);
  if (ov.colorLevel !== undefined) parts.push(`Color: ${ov.colorLevel}`);
  if (ov.flexMode !== undefined) parts.push(`Flex: ${ov.flexMode}`);
  if (ov.truncateMode !== undefined) parts.push(`Truncate: ${ov.truncateMode}`);
  if (ov.globalBold !== undefined) parts.push(`Bold: ${ov.globalBold ? 'ON' : 'OFF'}`);
  if (ov.globalFg !== undefined || ov.globalBg !== undefined) parts.push('Global colors');
  if (ov.defaultSeparator !== undefined) parts.push('Custom sep');
  if (ov.defaultPadding !== undefined) parts.push('Custom pad');
  if (ov.codex && Object.values(ov.codex).some((v) => v !== undefined)) parts.push('Codex opts');

  if (parts.length === 0) {
    return { count: 0, summary: 'Inherits Global (0 overrides)' };
  }

  return { count: parts.length, summary: parts.join(' · ') };
}

/**
 * List primary harnesses that currently have at least one active override.
 */
export function listActiveOverrideHarnesses(config: StatuslineConfig): PrimaryHarnessId[] {
  const harnesses: PrimaryHarnessId[] = ['claude', 'agy', 'grok', 'codex'];
  return harnesses.filter((h) => summarizeHarnessOverride(config, h).count > 0);
}

/**
 * Generate the next unique numeric string widget ID across all lines.
 */
export function createNextWidgetId(lines: LineConfig[]): string {
  let maxId = 0;
  for (const line of lines) {
    for (const widget of line) {
      const n = Number.parseInt(widget.id, 10);
      if (Number.isFinite(n) && n > maxId) {
        maxId = n;
      }
    }
  }
  return String(maxId + 1);
}
