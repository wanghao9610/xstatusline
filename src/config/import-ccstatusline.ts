import { parseGradientSpec } from '../render/gradient.js';
import {
  POWERLINE_GLYPHS,
  THEME_IDS,
  type PowerlineStyle,
  type ThemeId,
} from '../render/themes.js';
import { createDefaultConfig, getCcstatuslineConfigPath } from './defaults.js';
import {
  NUMBER_FORMAT_KINDS,
  NUMBER_STYLES,
  PADDING_SIDES,
  StatuslineConfigSchema,
  WIDGET_TYPES,
  numberToColorLevel,
  type CacheSettings,
  type ColorLevel,
  type DimMode,
  type FlexMode,
  type GlobalNumberFormat,
  type LineConfig,
  type MergeMode,
  type NumberFormat,
  type NumberFormatKind,
  type NumberStyle,
  type PaddingSide,
  type StatuslineConfig,
  type WidgetConfig,
  type WidgetType,
} from './schema.js';
import { MAX_IMPORT_BYTES, readRegularFileBounded, sanitizeUntrustedRecord } from './store.js';

export interface PresentNestedKeys {
  powerline?: string[];
  codex?: string[];
  numberFormat?: string[];
  cache?: string[];
  update?: string[];
  overrides?: Record<string, string[]>;
}

export interface ImportCcstatuslineResult {
  config: StatuslineConfig;
  sourceVersion: number | 'unknown';
  mappedWidgets: number;
  skippedWidgets: number;
  warnings: string[];
  presentTopLevelKeys?: string[];
  presentNestedKeys?: PresentNestedKeys;
}

interface CcWidgetMapping {
  type: WidgetType;
  defaults?: Partial<WidgetConfig>;
}

/**
 * Full ccstatusline v1-v4 widget mapping table covering all 103+ ccstatusline
 * widgets (direct native mappings + smart option-folded mappings) plus ecosystem aliases.
 */
const CC_WIDGET_MAPPINGS: Record<string, CcWidgetMapping> = {
  // Direct native mappings (ccstatusline v1-v4)
  model: { type: 'model' },
  'output-style': { type: 'output-style' },
  'git-branch': { type: 'git-branch' },
  'git-changes': { type: 'git-changes' },
  'git-root-dir': { type: 'git-root-dir' },
  'git-review': { type: 'pr-status' },
  'git-pr': { type: 'pr-status' },
  'git-ci-status': { type: 'git-ci-status' },
  'git-worktree': { type: 'git-worktree' },
  'git-sha': { type: 'git-sha' },
  'git-origin-owner-repo': { type: 'git-remote' },
  'current-working-dir': { type: 'cwd' },
  'tokens-input': { type: 'tokens-input' },
  'tokens-output': { type: 'tokens-output' },
  'tokens-cached': { type: 'tokens-cached' },
  'tokens-total': { type: 'tokens-total' },
  'cache-hit-rate': { type: 'cache-rate' },
  'context-length': { type: 'context-length' },
  'context-window': { type: 'context-window' },
  'context-percentage': { type: 'context-percentage' },
  'context-percentage-usable': { type: 'context-usable' },
  'context-bar': { type: 'context-bar' },
  'session-clock': { type: 'session-clock' },
  'session-cost': { type: 'session-cost' },
  'session-cost-rate': { type: 'cost-rate' },
  'terminal-width': { type: 'terminal-width' },
  version: { type: 'version' },
  'custom-text': { type: 'custom-text' },
  'custom-command': { type: 'custom-command' },
  link: { type: 'link' },
  'claude-session-id': { type: 'session-id' },
  'claude-status': { type: 'claude-status' },
  'sandbox-status': { type: 'sandbox' },
  'session-name': { type: 'session-name' },
  'free-memory': { type: 'free-memory' },
  'session-usage': { type: 'rate-limit-5h' },
  'weekly-usage': { type: 'rate-limit-weekly' },
  skills: { type: 'skills' },
  'thinking-effort': { type: 'effort' },
  'vim-mode': { type: 'vim-mode' },
  'voice-status': { type: 'voice-status' },
  'fast-mode': { type: 'fast-mode' },
  'remote-control-status': { type: 'remote-control' },
  'compaction-counter': { type: 'compaction-count' },
  'cache-timer': { type: 'cache-timer' },
  'cache-misses': { type: 'cache-misses' },
  'last-cache-miss': { type: 'last-cache-miss' },
  separator: { type: 'separator' },
  'flex-separator': { type: 'flex-separator' },

  // Smart option-folded mappings for split ccstatusline widgets
  'git-insertions': { type: 'git-changes', defaults: { part: 'insertions' } },
  'git-deletions': { type: 'git-changes', defaults: { part: 'deletions' } },
  'git-staged': { type: 'git-changes', defaults: { part: 'staged' } },
  'git-staged-files': { type: 'git-changes', defaults: { part: 'staged' } },
  'git-unstaged': { type: 'git-changes', defaults: { part: 'unstaged' } },
  'git-unstaged-files': { type: 'git-changes', defaults: { part: 'unstaged' } },
  'git-untracked': { type: 'git-changes', defaults: { part: 'untracked' } },
  'git-untracked-files': { type: 'git-changes', defaults: { part: 'untracked' } },
  'git-clean-status': { type: 'git-changes', defaults: { part: 'status', showClean: true } },
  'git-status': { type: 'git-changes', defaults: { part: 'status' } },
  'git-ahead-behind': { type: 'git-changes', defaults: { part: 'ahead-behind' } },
  'git-conflicts': { type: 'git-changes', defaults: { part: 'conflicts' } },
  'git-origin-owner': { type: 'git-remote', defaults: { format: 'owner' } },
  'git-origin-repo': { type: 'git-remote', defaults: { format: 'repo' } },
  'git-upstream-owner': { type: 'git-fork', defaults: { mode: 'upstream-owner' } },
  'git-upstream-repo': { type: 'git-fork', defaults: { mode: 'upstream-repo' } },
  'git-upstream-owner-repo': { type: 'git-fork', defaults: { mode: 'upstream-owner/repo' } },
  'git-is-fork': { type: 'git-fork', defaults: { mode: 'badge' } },

  // Jujutsu (JJ) mappings
  'jj-bookmarks': { type: 'git-branch' },
  'jj-workspace': { type: 'git-worktree' },
  'jj-root-dir': { type: 'git-root-dir' },
  'jj-changes': { type: 'git-changes' },
  'jj-insertions': { type: 'git-changes', defaults: { part: 'insertions' } },
  'jj-deletions': { type: 'git-changes', defaults: { part: 'deletions' } },
  'jj-revision': { type: 'vcs-revision' },
  'jj-description': { type: 'vcs-revision', defaults: { showDescription: true } },

  // Cache & speed split widgets
  'cache-read': { type: 'cache-io', defaults: { mode: 'read' } },
  'cache-write': { type: 'cache-io', defaults: { mode: 'write' } },
  'cache-miss-tokens': { type: 'cache-misses', defaults: { mode: 'tokens' } },
  'cache-if-cold': { type: 'cache-misses', defaults: { mode: 'if-cold' } },
  'input-speed': { type: 'token-speed', defaults: { mode: 'input' } },
  'output-speed': { type: 'token-speed', defaults: { mode: 'output' } },
  'total-speed': { type: 'token-speed', defaults: { mode: 'total' } },

  // Custom & account split widgets
  'custom-symbol': { type: 'custom-text' },
  'claude-account-email': { type: 'account', defaults: { showEmail: true, showPlan: false } },

  // Quota timers, forecasts & model-scoped quotas
  'block-timer': { type: 'quota-timer', defaults: { window: '5h', metric: 'elapsed' } },
  'reset-timer': { type: 'quota-timer', defaults: { window: '5h', metric: 'reset' } },
  'block-reset-timer': { type: 'quota-timer', defaults: { window: '5h', metric: 'reset' } },
  'block-forecast': { type: 'quota-timer', defaults: { window: '5h', metric: 'forecast' } },
  'block-limit-timer': { type: 'quota-timer', defaults: { window: '5h', metric: 'limit-eta' } },
  'weekly-reset-timer': { type: 'quota-timer', defaults: { window: 'weekly', metric: 'reset' } },
  'weekly-limit-timer': {
    type: 'quota-timer',
    defaults: { window: 'weekly', metric: 'limit-eta' },
  },
  'fable-weekly-limit-timer': {
    type: 'quota-timer',
    defaults: { window: 'fable', metric: 'limit-eta' },
  },
  'fable-weekly-reset-timer': {
    type: 'quota-timer',
    defaults: { window: 'fable', metric: 'reset' },
  },
  'weekly-sonnet-usage': { type: 'model-quota', defaults: { bucket: 'sonnet' } },
  'weekly-opus-usage': { type: 'model-quota', defaults: { bucket: 'opus' } },
  'fable-weekly-usage': { type: 'model-quota', defaults: { bucket: 'fable' } },

  // Spend limit & OAuth extra usage split widgets
  'spend-limit-usage': { type: 'spend-limit', defaults: { mode: 'usage' } },
  'spend-limit-amount': { type: 'spend-limit', defaults: { mode: 'amount' } },
  'extra-usage-utilization': { type: 'extra-usage', defaults: { metric: 'utilization' } },
  'extra-usage-remaining': { type: 'extra-usage', defaults: { metric: 'remaining' } },
  'extra-usage-used': { type: 'extra-usage', defaults: { metric: 'used' } },
  'extra-usage-limit': { type: 'extra-usage', defaults: { metric: 'limit' } },
  'extra-usage-today': { type: 'extra-usage', defaults: { metric: 'today' } },
  'extra-usage-daily-budget': { type: 'extra-usage', defaults: { metric: 'daily-budget' } },

  // Worktree split widgets
  'worktree-mode': { type: 'git-worktree', defaults: { mode: 'mode' } },
  'worktree-name': { type: 'git-worktree', defaults: { mode: 'name' } },
  'worktree-branch': { type: 'git-worktree', defaults: { mode: 'branch' } },
  'worktree-original-branch': { type: 'git-worktree', defaults: { mode: 'original-branch' } },

  // Additional legacy / ecosystem aliases
  'five-hour-usage': { type: 'rate-limit-5h' },
  'seven-day-usage': { type: 'rate-limit-weekly' },
  'model-effort': { type: 'effort' },
  'weekly-forecast': { type: 'quota-timer', defaults: { window: 'weekly', metric: 'forecast' } },
  'exceeds-200k-tokens': { type: 'exceeds-200k' },
  'added-directories': { type: 'added-dirs' },
};

const NATIVE_WIDGET_TYPE_SET = new Set<string>(WIDGET_TYPES);

/**
 * Widget type names exclusive to ccstatusline (not native xstatusline `WIDGET_TYPES`),
 * exported so format auto-detection stays strictly in sync with the v4 mapper.
 */
export const CCSTATUSLINE_EXCLUSIVE_WIDGET_TYPES: ReadonlySet<string> = new Set<string>(
  Object.keys(CC_WIDGET_MAPPINGS).filter((key) => !NATIVE_WIDGET_TYPE_SET.has(key)),
);

/**
 * Canonical list of all 103+ ccstatusline v1-v4 widget type identifiers supported
 * by the importer without skipping.
 */
export const CCSTATUSLINE_WIDGET_TYPES: readonly string[] = Object.keys(CC_WIDGET_MAPPINGS);

const THEME_ALIAS_MAP: Record<string, ThemeId> = {
  default: 'default',
  catppuccin: 'catppuccin-mocha',
  'catppuccin-mocha': 'catppuccin-mocha',
  'tokyo-night': 'tokyo-night',
  tokyonight: 'tokyo-night',
  nord: 'nord',
  'nord-aurora': 'nord-aurora',
  nordaurora: 'nord-aurora',
  dracula: 'dracula',
  gruvbox: 'gruvbox',
  minimal: 'minimal',
  monochrome: 'minimal',
  monokai: 'monokai',
  solarized: 'solarized',
  'solarized-dark': 'solarized',
  solarizeddark: 'solarized',
  'one-dark': 'one-dark',
  onedark: 'one-dark',
};

const VALID_NUMBER_STYLES = new Set<string>(NUMBER_STYLES);
const VALID_PADDING_SIDES = new Set<string>(PADDING_SIDES);

const NUMBER_FORMAT_KIND_ALIASES: Record<string, NumberFormatKind> = {
  token: 'token',
  tokens: 'token',
  speed: 'speed',
  percent: 'percent',
  percentage: 'percent',
  memory: 'memory',
  cost: 'cost',
};

const CLICKABLE_PATH_SCHEMES = new Set(['file', 'vscode', 'cursor', 'zed']);
const VALID_EFFORT_BRACKETS = new Set(['off', '()', '[]', '{}', '<>']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readBooleanFlag(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value;
  if (value === 'true') return true;
  if (value === 'false') return false;
  return undefined;
}

function readNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  return value.length > 0 ? value : undefined;
}

function normalizeCcGradient(trimmed: string, warnings?: string[]): string | undefined {
  const body = trimmed.slice('gradient:'.length).trim();
  if (!body) {
    warnings?.push(`Unrecognized ccstatusline gradient "${trimmed}"; kept default.`);
    return undefined;
  }

  const candidate = `gradient:${body}`;
  if (parseGradientSpec(candidate)) {
    return candidate;
  }

  // Normalize dash-separated stops that include `hex:` prefixes (e.g. `gradient:hex:ff0000-hex:00ff00`).
  if (body.includes('-')) {
    const cleanedStops = body
      .split('-')
      .map((part) => {
        const p = part.trim();
        if (/^hex:/i.test(p)) {
          const hex = p.slice(4).trim().replace(/^#/, '');
          return `#${hex}`;
        }
        return p;
      })
      .join('-');
    const normalized = `gradient:${cleanedStops}`;
    if (parseGradientSpec(normalized)) {
      return normalized;
    }
  }

  warnings?.push(`Unrecognized ccstatusline gradient "${trimmed}"; kept default.`);
  return undefined;
}

function normalizeCcColor(value: unknown, warnings?: string[]): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return undefined;
  }
  if (/^gradient:/i.test(trimmed)) {
    return normalizeCcGradient(trimmed, warnings);
  }
  if (/^hex:/i.test(trimmed)) {
    const hex = trimmed.slice(4).trim().replace(/^#/, '');
    if (!/^[0-9a-fA-F]{3}$|^[0-9a-fA-F]{6}$/.test(hex)) {
      return undefined;
    }
    return `#${hex}`;
  }
  return trimmed;
}

function normalizeCcDim(value: unknown, warnings?: string[]): DimMode | undefined {
  if (typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'string') {
    const lowered = value.trim().toLowerCase();
    if (lowered === 'parens') return 'parens';
    if (lowered === 'true' || lowered === 'whole' || lowered === 'all' || lowered === 'on') {
      return true;
    }
    if (lowered === 'false' || lowered === 'none' || lowered === 'off') {
      return false;
    }
    warnings?.push(`Unrecognized ccstatusline dim value "${value}"; kept default.`);
  }
  return undefined;
}

function normalizeCcMerge(value: unknown): MergeMode | undefined {
  if (value === true || value === 'merge') {
    return 'merge';
  }
  if (value === 'no-padding' || value === 'merge-no-pad') {
    return 'merge-no-pad';
  }
  if (value === false || value === 'off') {
    return 'off';
  }
  return undefined;
}

function parseSingleNumberFormat(
  rawValue: unknown,
  contextLabel: string,
  warnings: string[],
): NumberFormat | undefined {
  if (typeof rawValue === 'string') {
    const lowered = rawValue.trim().toLowerCase();
    if (VALID_NUMBER_STYLES.has(lowered)) {
      return { style: lowered as NumberStyle };
    }
    warnings.push(`Unrecognized ccstatusline ${contextLabel} "${rawValue}"; kept default.`);
    return undefined;
  }

  if (!isRecord(rawValue)) {
    return undefined;
  }

  const format: NumberFormat = {};

  if (rawValue.style !== undefined) {
    if (typeof rawValue.style === 'string') {
      const lowered = rawValue.style.trim().toLowerCase();
      if (VALID_NUMBER_STYLES.has(lowered)) {
        format.style = lowered as NumberStyle;
      } else {
        warnings.push(
          `Unrecognized ccstatusline ${contextLabel}.style "${rawValue.style}"; kept default.`,
        );
      }
    } else {
      warnings.push(`Ignored non-string ccstatusline ${contextLabel}.style.`);
    }
  }

  if (rawValue.decimals !== undefined) {
    if (typeof rawValue.decimals === 'number' && Number.isFinite(rawValue.decimals)) {
      const truncated = Math.trunc(rawValue.decimals);
      const clamped = Math.max(0, Math.min(6, truncated));
      if (clamped !== truncated) {
        warnings.push(
          `Clamped ccstatusline ${contextLabel}.decimals (${rawValue.decimals}) to ${clamped}.`,
        );
      }
      format.decimals = clamped;
    } else {
      warnings.push(`Ignored invalid ccstatusline ${contextLabel}.decimals.`);
    }
  }

  return Object.keys(format).length > 0 ? format : undefined;
}

function parseGlobalNumberFormat(
  rawValue: unknown,
  warnings: string[],
): { value: GlobalNumberFormat; presentKinds: string[] } | undefined {
  if (typeof rawValue === 'string') {
    const single = parseSingleNumberFormat(rawValue, 'numberFormat', warnings);
    if (!single) return undefined;
    const expanded: GlobalNumberFormat = {};
    for (const kind of NUMBER_FORMAT_KINDS) {
      expanded[kind] = { ...single };
    }
    return { value: expanded, presentKinds: [...NUMBER_FORMAT_KINDS] };
  }

  if (!isRecord(rawValue)) {
    return undefined;
  }

  const result: GlobalNumberFormat = {};
  const presentKinds: string[] = [];

  for (const key of Object.keys(rawValue)) {
    if (!Object.hasOwn(NUMBER_FORMAT_KIND_ALIASES, key)) {
      continue;
    }
    const kind = NUMBER_FORMAT_KIND_ALIASES[key]!;
    const parsed = parseSingleNumberFormat(rawValue[key], `numberFormat.${key}`, warnings);
    if (parsed) {
      result[kind] = parsed;
      if (!presentKinds.includes(kind)) {
        presentKinds.push(kind);
      }
    }
  }

  // Fallback for flat `{ style, decimals }` applied globally across all numeric kinds.
  if (
    presentKinds.length === 0 &&
    (rawValue.style !== undefined || rawValue.decimals !== undefined)
  ) {
    const flat = parseSingleNumberFormat(rawValue, 'numberFormat', warnings);
    if (flat) {
      for (const kind of NUMBER_FORMAT_KINDS) {
        result[kind] = { ...flat };
      }
      return { value: result, presentKinds: [...NUMBER_FORMAT_KINDS] };
    }
  }

  return presentKinds.length > 0 ? { value: result, presentKinds } : undefined;
}

function inferPowerlineStyle(separators: unknown): PowerlineStyle {
  if (!Array.isArray(separators) || separators.length === 0) {
    return 'arrow';
  }
  const first = typeof separators[0] === 'string' ? separators[0] : '';
  if (!first) return 'none';
  if (first === '\uE0B4' || first === '\uE0B6') return 'round';
  if (first === '\uE0B8' || first === '\uE0BA' || first === '\uE0BC') return 'slant';
  if (first === '\uE0B1' || first === '\uE0B3') return 'thin';
  return 'arrow';
}

function mapColorLevel(value: unknown, warnings: string[]): ColorLevel | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return numberToColorLevel(value);
  }
  if (typeof value === 'string') {
    const lowered = value.trim().toLowerCase();
    if (lowered === 'none' || lowered === '0') return 'none';
    if (lowered === '16' || lowered === '1' || lowered === 'basic') return '16';
    if (lowered === '256' || lowered === '2' || lowered === 'ansi256') return '256';
    if (lowered === 'truecolor' || lowered === '3' || lowered === '24bit') return 'truecolor';
    warnings.push(`Unrecognized ccstatusline colorLevel "${value}"; kept default.`);
  }
  return undefined;
}

function mapFlexMode(value: unknown, warnings: string[]): FlexMode | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  if (value === 'full' || value === 'full-minus-40' || value === 'full-until-compact') {
    return value;
  }
  warnings.push(`Unrecognized ccstatusline flexMode "${value}"; kept default.`);
  return undefined;
}

function mapPaddingSide(value: unknown, warnings: string[]): PaddingSide | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const lowered = value.trim().toLowerCase();
  if (VALID_PADDING_SIDES.has(lowered)) {
    return lowered as PaddingSide;
  }
  warnings.push(`Unrecognized ccstatusline defaultPaddingSide "${value}"; kept default.`);
  return undefined;
}

function mapThemeName(
  rawTheme: string,
  warnings: string[],
  fallback: ThemeId,
): ThemeId | undefined {
  const normalizedTheme = rawTheme.trim().toLowerCase();
  const mappedTheme =
    (Object.hasOwn(THEME_ALIAS_MAP, normalizedTheme)
      ? THEME_ALIAS_MAP[normalizedTheme]
      : undefined) ??
    (THEME_IDS.includes(normalizedTheme as ThemeId) ? (normalizedTheme as ThemeId) : undefined);
  if (mappedTheme) {
    return mappedTheme;
  }
  warnings.push(`Unmapped ccstatusline theme "${rawTheme}"; defaulted to "${fallback}".`);
  return undefined;
}

function resolveWidgetMapping(rawType: string): CcWidgetMapping | undefined {
  if (Object.hasOwn(CC_WIDGET_MAPPINGS, rawType)) {
    return CC_WIDGET_MAPPINGS[rawType];
  }
  if (NATIVE_WIDGET_TYPE_SET.has(rawType)) {
    return { type: rawType as WidgetType };
  }
  return undefined;
}

function parsePositiveIntInRange(value: unknown, min: number, max: number): number | undefined {
  const num =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && /^\d+$/.test(value.trim())
        ? Number.parseInt(value.trim(), 10)
        : undefined;
  if (num === undefined || !Number.isFinite(num)) return undefined;
  const floored = Math.floor(num);
  if (floored < min || floored > max) return undefined;
  return floored;
}

function mapCcWidget(
  rawItem: unknown,
  fallbackId: string,
  warnings: string[],
): WidgetConfig | null {
  if (!isRecord(rawItem)) {
    warnings.push(`Skipped non-object widget entry (${fallbackId}).`);
    return null;
  }

  const rawType = typeof rawItem.type === 'string' ? rawItem.type.trim() : '';
  if (!rawType) {
    warnings.push(`Skipped widget entry (${fallbackId}) without a "type".`);
    return null;
  }

  const mapping = resolveWidgetMapping(rawType);
  if (!mapping) {
    warnings.push(`Skipped unmapped ccstatusline widget type "${rawType}".`);
    return null;
  }

  const mappedType = mapping.type;
  const id = typeof rawItem.id === 'string' && rawItem.id.trim() ? rawItem.id.trim() : fallbackId;
  const fg = normalizeCcColor(rawItem.fg ?? rawItem.color, warnings);
  const bg = normalizeCcColor(rawItem.bg ?? rawItem.backgroundColor, warnings);
  const dim = normalizeCcDim(rawItem.dim, warnings);
  const merge = normalizeCcMerge(rawItem.merge);
  const safeMetadata = isRecord(rawItem.metadata)
    ? sanitizeUntrustedRecord(rawItem.metadata)
    : undefined;

  const widget: WidgetConfig = {
    id,
    type: mappedType,
    ...(mapping.defaults ? { ...mapping.defaults } : {}),
  };

  if (fg) widget.fg = fg;
  if (bg) widget.bg = bg;
  if (typeof rawItem.bold === 'boolean') widget.bold = rawItem.bold;
  if (dim !== undefined) widget.dim = dim;
  if (typeof rawItem.rawValue === 'boolean') widget.rawValue = rawItem.rawValue;
  if (typeof rawItem.glyph === 'string') widget.glyph = rawItem.glyph;

  // Top-level label or custom metadata.label -> widget.label
  if (typeof rawItem.label === 'string') {
    widget.label = rawItem.label;
  } else if (safeMetadata && typeof safeMetadata.label === 'string' && safeMetadata.label) {
    widget.label = safeMetadata.label;
  }

  if (merge && merge !== 'off') widget.merge = merge;

  const excludeAlign =
    readBooleanFlag(rawItem.excludeFromAutoAlign) ??
    readBooleanFlag(safeMetadata?.excludeFromAutoAlign);
  if (excludeAlign !== undefined) {
    widget.excludeFromAutoAlign = excludeAlign;
  }

  const widgetNumberFmt = parseSingleNumberFormat(
    rawItem.numberFormat ?? safeMetadata?.numberFormat,
    `widget "${id}" numberFormat`,
    warnings,
  );
  if (widgetNumberFmt) {
    widget.numberFormat = widgetNumberFmt;
  }

  if (typeof rawItem.character === 'string') widget.character = rawItem.character;
  if (
    typeof rawItem.maxWidth === 'number' &&
    Number.isFinite(rawItem.maxWidth) &&
    Math.floor(rawItem.maxWidth) >= 1
  ) {
    widget.maxWidth = Math.floor(rawItem.maxWidth);
  }

  // custom-text & custom-symbol
  if (mappedType === 'custom-text') {
    const text =
      rawType === 'custom-symbol'
        ? (readNonEmptyString(rawItem.customSymbol) ??
          readNonEmptyString(rawItem.symbol) ??
          readNonEmptyString(rawItem.text) ??
          readNonEmptyString(rawItem.customText) ??
          readNonEmptyString(safeMetadata?.customSymbol) ??
          readNonEmptyString(safeMetadata?.symbol) ??
          (typeof rawItem.customSymbol === 'string' ? rawItem.customSymbol : undefined))
        : typeof rawItem.text === 'string'
          ? rawItem.text
          : typeof rawItem.customText === 'string'
            ? rawItem.customText
            : typeof rawItem.customSymbol === 'string'
              ? rawItem.customSymbol
              : undefined;
    if (text !== undefined) {
      widget.text = text;
    }
  }

  // link (direct fields or metadata url/text)
  if (mappedType === 'link') {
    const url =
      readNonEmptyString(rawItem.url) ??
      readNonEmptyString(safeMetadata?.url) ??
      readNonEmptyString(safeMetadata?.href);
    if (url !== undefined) {
      widget.url = url;
    }
    const text =
      readNonEmptyString(rawItem.text) ??
      readNonEmptyString(rawItem.customText) ??
      readNonEmptyString(rawItem.linkText) ??
      readNonEmptyString(safeMetadata?.text);
    if (text !== undefined) {
      widget.text = text;
    }
  }

  // custom-command
  if (mappedType === 'custom-command') {
    const command =
      typeof rawItem.command === 'string'
        ? rawItem.command
        : typeof rawItem.commandPath === 'string'
          ? rawItem.commandPath
          : undefined;
    if (command !== undefined) {
      widget.command = command;
    }
    const timeout =
      typeof rawItem.timeoutMs === 'number'
        ? rawItem.timeoutMs
        : typeof rawItem.timeout === 'number'
          ? rawItem.timeout
          : undefined;
    if (timeout !== undefined && Number.isFinite(timeout) && Math.floor(timeout) >= 1) {
      widget.timeoutMs = Math.min(10000, Math.floor(timeout));
    }
    if (typeof rawItem.preserveColors === 'boolean') {
      widget.preserveColors = rawItem.preserveColors;
    }
  }

  // Widget-specific metadata & v4 option folding
  if (safeMetadata) {
    widget.metadata = safeMetadata;

    if (mappedType === 'cwd') {
      if (readBooleanFlag(safeMetadata.fishStyle) === true) {
        widget.format = 'fish';
      } else if (safeMetadata.segments === 1 || safeMetadata.segments === '1') {
        widget.format = 'basename';
      } else {
        const segs = parsePositiveIntInRange(safeMetadata.segments, 2, 20);
        if (segs !== undefined) {
          widget.segments = segs;
        }
      }
      const click = safeMetadata.clickable;
      if (typeof click === 'boolean') {
        widget.clickable = click;
      } else if (typeof click === 'string' && CLICKABLE_PATH_SCHEMES.has(click.toLowerCase())) {
        widget.clickable = click.toLowerCase() as 'file' | 'vscode' | 'cursor' | 'zed';
      }
    } else if (mappedType === 'git-root-dir') {
      const click = safeMetadata.clickable;
      if (typeof click === 'boolean') {
        widget.clickable = click;
      } else if (typeof click === 'string' && CLICKABLE_PATH_SCHEMES.has(click.toLowerCase())) {
        widget.clickable = click.toLowerCase() as 'file' | 'vscode' | 'cursor' | 'zed';
      }
    } else if (mappedType === 'git-branch') {
      const fishStyle = readBooleanFlag(safeMetadata.fishStyle);
      if (fishStyle !== undefined) widget.fishStyle = fishStyle;
      const click = readBooleanFlag(safeMetadata.clickable);
      if (click !== undefined) widget.clickable = click;
    } else if (mappedType === 'git-worktree') {
      const fishStyle = readBooleanFlag(safeMetadata.fishStyle);
      if (fishStyle !== undefined) widget.fishStyle = fishStyle;
    } else if (mappedType === 'git-remote') {
      const ownerOnlyIfFork = readBooleanFlag(safeMetadata.ownerOnlyIfFork);
      if (ownerOnlyIfFork !== undefined) widget.ownerOnlyIfFork = ownerOnlyIfFork;
      const click = readBooleanFlag(safeMetadata.clickable);
      if (click !== undefined) widget.clickable = click;
    } else if (mappedType === 'git-sha' || mappedType === 'session-id') {
      if (safeMetadata.length === 'full') {
        widget.length = 'full';
      } else {
        const len = parsePositiveIntInRange(safeMetadata.length, 1, 64);
        if (len !== undefined) widget.length = len;
      }
    } else if (mappedType === 'token-speed') {
      const winSec = parsePositiveIntInRange(safeMetadata.windowSeconds, 0, 3600);
      if (winSec !== undefined) widget.windowSeconds = winSec;
    } else if (mappedType === 'extra-usage') {
      const weekdaysOnly = readBooleanFlag(safeMetadata.weekdaysOnly);
      if (weekdaysOnly !== undefined) widget.weekdaysOnly = weekdaysOnly;
      if (safeMetadata.direction === 'used' || safeMetadata.direction === 'remaining') {
        widget.direction = safeMetadata.direction;
      }
    } else if (mappedType === 'quota-timer') {
      const showDate = readBooleanFlag(safeMetadata.showDate);
      if (showDate !== undefined) widget.showDate = showDate;
      if (safeMetadata.timeFormat === '12h' || safeMetadata.timeFormat === '24h') {
        widget.timeFormat = safeMetadata.timeFormat;
      }
      if (typeof safeMetadata.timezone === 'string' && safeMetadata.timezone.trim()) {
        widget.timezone = safeMetadata.timezone.trim();
      }
      if (typeof safeMetadata.locale === 'string' && safeMetadata.locale.trim()) {
        widget.locale = safeMetadata.locale.trim();
      }
      const hoursOnly = readBooleanFlag(safeMetadata.hoursOnly);
      if (hoursOnly !== undefined) widget.hoursOnly = hoursOnly;
      const showBar = readBooleanFlag(safeMetadata.showBar);
      if (showBar !== undefined) widget.showBar = showBar;
      const invertFill = readBooleanFlag(safeMetadata.invertFill ?? safeMetadata.invert);
      if (invertFill !== undefined) widget.invertFill = invertFill;
    } else if (
      mappedType === 'context-bar' ||
      mappedType === 'rate-limit-5h' ||
      mappedType === 'rate-limit-weekly'
    ) {
      const invertFill = readBooleanFlag(safeMetadata.invertFill ?? safeMetadata.invert);
      if (invertFill !== undefined) widget.invertFill = invertFill;
      const showTimeCursor = readBooleanFlag(safeMetadata.showTimeCursor);
      if (showTimeCursor !== undefined) widget.showTimeCursor = showTimeCursor;
      if (typeof safeMetadata.style === 'string' && safeMetadata.style.trim()) {
        widget.style = safeMetadata.style.trim();
      }
    } else if (mappedType === 'effort') {
      if (
        typeof safeMetadata.brackets === 'string' &&
        VALID_EFFORT_BRACKETS.has(safeMetadata.brackets)
      ) {
        widget.brackets = safeMetadata.brackets as WidgetConfig['brackets'];
      }
      const levelColors = readBooleanFlag(safeMetadata.levelColors);
      if (levelColors !== undefined) widget.levelColors = levelColors;
    } else if (mappedType === 'cost-rate') {
      if (safeMetadata.basis === 'api' || safeMetadata.basis === 'clock') {
        widget.basis = safeMetadata.basis;
      }
    } else if (mappedType === 'claude-status') {
      const showHistory = readBooleanFlag(safeMetadata.showHistory);
      if (showHistory !== undefined) widget.showHistory = showHistory;
      const click = readBooleanFlag(safeMetadata.clickable);
      if (click !== undefined) widget.clickable = click;
    } else if (mappedType === 'skills') {
      if (
        safeMetadata.mode === 'current' ||
        safeMetadata.mode === 'count' ||
        safeMetadata.mode === 'list'
      ) {
        widget.mode = safeMetadata.mode;
      }
      const hideWhenEmpty = readBooleanFlag(safeMetadata.hideWhenEmpty);
      if (hideWhenEmpty !== undefined) widget.hideWhenEmpty = hideWhenEmpty;
    } else if (mappedType === 'voice-status' || mappedType === 'remote-control') {
      if (typeof safeMetadata.style === 'string' && safeMetadata.style.trim()) {
        widget.style = safeMetadata.style.trim();
      }
      const hideWhenOff = readBooleanFlag(safeMetadata.hideWhenOff);
      if (hideWhenOff !== undefined) widget.hideWhenOff = hideWhenOff;
    }
  }

  return widget;
}

/**
 * Map a parsed ccstatusline v1-v4 settings JSON object into a validated
 * xstatusline v1 `StatuslineConfig`, recording warnings for unmapped fields/widgets
 * and tracking explicitly present top-level/nested keys for Merge mode.
 */
export function importCcstatuslineObject(raw: unknown): ImportCcstatuslineResult {
  if (!isRecord(raw)) {
    throw new Error('Invalid ccstatusline settings: expected a top-level JSON object.');
  }

  const warnings: string[] = [];
  const config = createDefaultConfig();
  const presentTopLevelKeys: string[] = [];
  const presentNestedKeys: PresentNestedKeys = {};

  const markTopLevel = (key: string) => {
    if (!presentTopLevelKeys.includes(key)) {
      presentTopLevelKeys.push(key);
    }
  };

  const sourceVersion: number | 'unknown' =
    typeof raw.version === 'number' && Number.isFinite(raw.version) ? raw.version : 'unknown';

  // Top-level display options
  const colorLevel = mapColorLevel(raw.colorLevel, warnings);
  if (colorLevel) {
    config.colorLevel = colorLevel;
    markTopLevel('colorLevel');
  }

  const flexMode = mapFlexMode(raw.flexMode, warnings);
  if (flexMode) {
    config.flexMode = flexMode;
    markTopLevel('flexMode');
  }

  if (typeof raw.defaultSeparator === 'string') {
    config.defaultSeparator = raw.defaultSeparator;
    markTopLevel('defaultSeparator');
  }
  if (typeof raw.defaultPadding === 'string') {
    config.defaultPadding = raw.defaultPadding;
    markTopLevel('defaultPadding');
  }

  const paddingSide = mapPaddingSide(raw.defaultPaddingSide, warnings);
  if (paddingSide) {
    config.defaultPaddingSide = paddingSide;
    markTopLevel('defaultPaddingSide');
  }

  if (typeof raw.globalBold === 'boolean') {
    config.globalBold = raw.globalBold;
    markTopLevel('globalBold');
  }

  if (typeof raw.minimalistMode === 'boolean') {
    config.minimalistMode = raw.minimalistMode;
    markTopLevel('minimalistMode');
  }

  if (typeof raw.inheritSeparatorColors === 'boolean') {
    config.inheritSeparatorColors = raw.inheritSeparatorColors;
    markTopLevel('inheritSeparatorColors');
  }

  const overrideFg = normalizeCcColor(raw.overrideForegroundColor ?? raw.globalFg, warnings);
  if (overrideFg) {
    config.globalFg = overrideFg;
    markTopLevel('globalFg');
  }

  const overrideBg = normalizeCcColor(raw.overrideBackgroundColor ?? raw.globalBg, warnings);
  if (overrideBg) {
    config.globalBg = overrideBg;
    markTopLevel('globalBg');
  }

  // Global number formatting (v4)
  if (raw.numberFormat !== undefined) {
    const parsedNumFmt = parseGlobalNumberFormat(raw.numberFormat, warnings);
    if (parsedNumFmt) {
      config.numberFormat = parsedNumFmt.value;
      markTopLevel('numberFormat');
      presentNestedKeys.numberFormat = parsedNumFmt.presentKinds;
    }
  }

  // Cache TTLs (v4 flat fields or nested cache object)
  const cacheSettings: CacheSettings = {};
  const presentCacheKeys: string[] = [];
  const parseCacheTtl = (rawVal: unknown, sourceName: string, targetKey: keyof CacheSettings) => {
    if (rawVal === undefined) return;
    if (typeof rawVal !== 'number' || !Number.isFinite(rawVal) || rawVal < 0) {
      warnings.push(`Ignored invalid ccstatusline ${sourceName} (${String(rawVal)}).`);
      return;
    }
    const clamped = Math.min(86400, rawVal);
    if (clamped !== rawVal) {
      warnings.push(`Clamped ccstatusline ${sourceName} (${rawVal}) to ${clamped}s.`);
    }
    cacheSettings[targetKey] = clamped;
    if (!presentCacheKeys.includes(targetKey)) {
      presentCacheKeys.push(targetKey);
    }
  };

  if (isRecord(raw.cache)) {
    parseCacheTtl(raw.cache.gitTtlSeconds, 'cache.gitTtlSeconds', 'gitTtlSeconds');
    parseCacheTtl(
      raw.cache.customCommandTtlSeconds,
      'cache.customCommandTtlSeconds',
      'customCommandTtlSeconds',
    );
    parseCacheTtl(
      raw.cache.terminalWidthTtlSeconds,
      'cache.terminalWidthTtlSeconds',
      'terminalWidthTtlSeconds',
    );
  }
  parseCacheTtl(raw.gitCacheTtlSeconds, 'gitCacheTtlSeconds', 'gitTtlSeconds');
  parseCacheTtl(
    raw.customCommandCacheTtlSeconds,
    'customCommandCacheTtlSeconds',
    'customCommandTtlSeconds',
  );
  parseCacheTtl(
    raw.terminalWidthCacheTtlSeconds,
    'terminalWidthCacheTtlSeconds',
    'terminalWidthTtlSeconds',
  );

  if (presentCacheKeys.length > 0) {
    config.cache = cacheSettings;
    markTopLevel('cache');
    presentNestedKeys.cache = presentCacheKeys;
  }

  // Optional top-level theme
  if (typeof raw.theme === 'string' && raw.theme.trim()) {
    const mappedTheme = mapThemeName(raw.theme, warnings, config.theme);
    if (mappedTheme) {
      config.theme = mappedTheme;
      markTopLevel('theme');
    }
  }

  // Powerline configuration
  if (isRecord(raw.powerline)) {
    const pl = raw.powerline;
    const presentPlKeys: string[] = [];
    const markPl = (k: string) => {
      if (!presentPlKeys.includes(k)) presentPlKeys.push(k);
    };

    if (typeof pl.enabled === 'boolean') {
      config.powerline.enabled = pl.enabled;
      markPl('enabled');
    }

    const rawStyle = typeof pl.style === 'string' ? pl.style.trim().toLowerCase() : '';
    const hasExplicitValidStyle = Boolean(rawStyle && Object.hasOwn(POWERLINE_GLYPHS, rawStyle));
    const hasExplicitSeparators = Array.isArray(pl.separators) && pl.separators.length > 0;
    const inferredStyle: PowerlineStyle = hasExplicitValidStyle
      ? (rawStyle as PowerlineStyle)
      : inferPowerlineStyle(pl.separators);
    config.powerline.style = inferredStyle;
    if (hasExplicitValidStyle || hasExplicitSeparators) {
      markPl('style');
    }

    if (Array.isArray(pl.startCaps) && typeof pl.startCaps[0] === 'string') {
      config.powerline.startCap = pl.startCaps[0];
      markPl('startCap');
    } else if (typeof pl.startCap === 'string') {
      config.powerline.startCap = pl.startCap;
      markPl('startCap');
    } else {
      config.powerline.startCap = POWERLINE_GLYPHS[inferredStyle].startCap;
    }

    if (Array.isArray(pl.endCaps) && typeof pl.endCaps[0] === 'string') {
      config.powerline.endCap = pl.endCaps[0];
      markPl('endCap');
    } else if (typeof pl.endCap === 'string') {
      config.powerline.endCap = pl.endCap;
      markPl('endCap');
    } else {
      config.powerline.endCap = POWERLINE_GLYPHS[inferredStyle].endCap;
    }

    if (typeof pl.autoAlign === 'boolean') {
      config.powerline.autoAlign = pl.autoAlign;
      markPl('autoAlign');
    }
    if (typeof pl.continueThemeAcrossLines === 'boolean') {
      config.powerline.continueThemeAcrossLines = pl.continueThemeAcrossLines;
      markPl('continueThemeAcrossLines');
    }

    if (presentPlKeys.length > 0) {
      markTopLevel('powerline');
      presentNestedKeys.powerline = presentPlKeys;
    }

    if (typeof pl.theme === 'string' && pl.theme.trim()) {
      const mappedTheme = mapThemeName(pl.theme, warnings, config.theme);
      if (mappedTheme) {
        config.theme = mappedTheme;
        markTopLevel('theme');
      }
    }
  }

  // Lines (v2/v3/v4) or flat widgets array (v1)
  let rawLines: unknown[] | undefined;
  if (Array.isArray(raw.lines)) {
    rawLines = raw.lines;
  } else if (Array.isArray(raw.widgets)) {
    rawLines = [raw.widgets];
  }

  let mappedWidgets = 0;
  let skippedWidgets = 0;

  if (rawLines) {
    const convertedLines: LineConfig[] = [];
    let nextId = 1;

    for (let lineIdx = 0; lineIdx < rawLines.length; lineIdx += 1) {
      const rawLine = rawLines[lineIdx];
      if (!Array.isArray(rawLine)) {
        warnings.push(`Skipped non-array line at index ${lineIdx}.`);
        continue;
      }
      const lineWidgets: LineConfig = [];
      for (const rawItem of rawLine) {
        const mapped = mapCcWidget(rawItem, String(nextId), warnings);
        nextId += 1;
        if (mapped) {
          lineWidgets.push(mapped);
          mappedWidgets += 1;
        } else {
          skippedWidgets += 1;
        }
      }
      if (lineWidgets.length > 0) {
        convertedLines.push(lineWidgets);
      }
    }

    if (convertedLines.length > 0) {
      config.lines = convertedLines;
      markTopLevel('lines');
    } else {
      warnings.push('No widgets could be mapped from ccstatusline config; kept default layout.');
    }
  } else {
    warnings.push(
      'No "lines" or "widgets" array found in ccstatusline config; kept default layout.',
    );
  }

  const validated = StatuslineConfigSchema.parse(config);

  return {
    config: validated,
    sourceVersion,
    mappedWidgets,
    skippedWidgets,
    warnings,
    presentTopLevelKeys,
    presentNestedKeys,
  };
}

/**
 * Read and import a ccstatusline `settings.json` file from disk.
 */
export function importCcstatuslineFromFile(
  filePath: string = getCcstatuslineConfigPath(),
): ImportCcstatuslineResult {
  const content = readRegularFileBounded(filePath, MAX_IMPORT_BYTES, {
    missing: `ccstatusline config not found at ${filePath}`,
    directory: `Expected a ccstatusline config file, but "${filePath}" is a directory.`,
    nonRegular: `Expected a regular file, but "${filePath}" is not a regular file.`,
    tooLarge: `ccstatusline config at ${filePath} exceeds maximum allowed size (${MAX_IMPORT_BYTES} bytes).`,
    readFailedPrefix: `Failed to read ccstatusline config at ${filePath}`,
  });
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to parse ccstatusline JSON at ${filePath}: ${msg}`, { cause: error });
  }
  return importCcstatuslineObject(parsed);
}
