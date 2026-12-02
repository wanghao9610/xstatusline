import {
  POWERLINE_GLYPHS,
  THEME_IDS,
  type PowerlineStyle,
  type ThemeId,
} from '../render/themes.js';
import { createDefaultConfig, getCcstatuslineConfigPath } from './defaults.js';
import {
  StatuslineConfigSchema,
  numberToColorLevel,
  type ColorLevel,
  type FlexMode,
  type LineConfig,
  type MergeMode,
  type StatuslineConfig,
  type WidgetConfig,
  type WidgetType,
} from './schema.js';
import { MAX_IMPORT_BYTES, readRegularFileBounded, sanitizeUntrustedRecord } from './store.js';

export interface ImportCcstatuslineResult {
  config: StatuslineConfig;
  sourceVersion: number | 'unknown';
  mappedWidgets: number;
  skippedWidgets: number;
  warnings: string[];
}

const DIRECT_WIDGET_TYPE_MAP: Record<string, WidgetType> = {
  harness: 'harness',
  model: 'model',
  'context-length': 'context-length',
  'context-percentage': 'context-percentage',
  'context-percentage-usable': 'context-usable',
  'context-usable': 'context-usable',
  'context-bar': 'context-bar',
  'tokens-input': 'tokens-input',
  'tokens-output': 'tokens-output',
  'tokens-cached': 'tokens-cached',
  'tokens-total': 'tokens-total',
  'token-speed': 'token-speed',
  'output-speed': 'token-speed',
  'input-speed': 'token-speed',
  'total-speed': 'token-speed',
  'cache-rate': 'cache-rate',
  'cache-hit-rate': 'cache-rate',
  'cache-timer': 'cache-timer',
  'session-cost': 'session-cost',
  'cost-rate': 'cost-rate',
  'session-cost-rate': 'cost-rate',
  'lines-changed': 'lines-changed',
  'session-clock': 'session-clock',
  'api-duration': 'api-duration',
  'turn-timer': 'turn-timer',
  'turn-count': 'turn-count',
  'session-name': 'session-name',
  'block-timer': 'rate-limit-5h',
  'block-reset-timer': 'rate-limit-5h',
  'block-limit-timer': 'rate-limit-5h',
  'session-usage': 'rate-limit-5h',
  'five-hour-usage': 'rate-limit-5h',
  'rate-limit-5h': 'rate-limit-5h',
  'weekly-usage': 'rate-limit-weekly',
  'seven-day-usage': 'rate-limit-weekly',
  'weekly-reset-timer': 'rate-limit-weekly',
  'weekly-limit-timer': 'rate-limit-weekly',
  'rate-limit-weekly': 'rate-limit-weekly',
  'banked-resets': 'banked-resets',
  'ai-credits': 'ai-credits',
  'current-working-dir': 'cwd',
  cwd: 'cwd',
  'git-branch': 'git-branch',
  'git-changes': 'git-changes',
  'git-worktree': 'git-worktree',
  'git-remote': 'git-remote',
  'git-origin-owner-repo': 'git-remote',
  'pr-status': 'pr-status',
  'git-pr': 'pr-status',
  'agent-state': 'agent-state',
  subagents: 'subagents',
  sandbox: 'sandbox',
  'sandbox-status': 'sandbox',
  'cycle-mode': 'cycle-mode',
  'output-style': 'output-style',
  thinking: 'thinking',
  'tool-confirmation': 'tool-confirmation',
  effort: 'effort',
  'thinking-effort': 'effort',
  'model-effort': 'effort',
  'vim-mode': 'vim-mode',
  'fast-mode': 'fast-mode',
  version: 'version',
  account: 'account',
  separator: 'separator',
  'flex-separator': 'flex-separator',
  'custom-text': 'custom-text',
  'custom-command': 'custom-command',
};

const THEME_ALIAS_MAP: Record<string, ThemeId> = {
  default: 'default',
  catppuccin: 'catppuccin-mocha',
  'catppuccin-mocha': 'catppuccin-mocha',
  'tokyo-night': 'tokyo-night',
  tokyonight: 'tokyo-night',
  nord: 'nord',
  'nord-aurora': 'nord',
  dracula: 'dracula',
  gruvbox: 'gruvbox',
  minimal: 'minimal',
  monochrome: 'minimal',
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeCcColor(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return undefined;
  }
  if (trimmed.startsWith('hex:')) {
    const hex = trimmed.slice(4).trim().replace(/^#/, '');
    if (!/^[0-9a-fA-F]{3}$|^[0-9a-fA-F]{6}$/.test(hex)) {
      return undefined;
    }
    return `#${hex}`;
  }
  return trimmed;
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
    const lowered = value.toLowerCase();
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

  const mappedType = Object.hasOwn(DIRECT_WIDGET_TYPE_MAP, rawType)
    ? DIRECT_WIDGET_TYPE_MAP[rawType]
    : undefined;
  if (!mappedType) {
    warnings.push(`Skipped unmapped ccstatusline widget type "${rawType}".`);
    return null;
  }

  if (rawType === 'block-timer') {
    warnings.push(
      'Mapped ccstatusline widget "block-timer" to "rate-limit-5h" with showReset enabled.',
    );
  }

  const id = typeof rawItem.id === 'string' && rawItem.id.trim() ? rawItem.id.trim() : fallbackId;
  const fg = normalizeCcColor(rawItem.fg ?? rawItem.color);
  const bg = normalizeCcColor(rawItem.bg ?? rawItem.backgroundColor);
  const merge = normalizeCcMerge(rawItem.merge);

  const widget: WidgetConfig = {
    id,
    type: mappedType,
  };

  if (fg) widget.fg = fg;
  if (bg) widget.bg = bg;
  if (typeof rawItem.bold === 'boolean') widget.bold = rawItem.bold;
  if (typeof rawItem.dim === 'boolean') widget.dim = rawItem.dim;
  if (typeof rawItem.rawValue === 'boolean') widget.rawValue = rawItem.rawValue;
  if (typeof rawItem.label === 'string') widget.label = rawItem.label;
  if (merge && merge !== 'off') widget.merge = merge;
  if (typeof rawItem.character === 'string') widget.character = rawItem.character;
  if (
    typeof rawItem.maxWidth === 'number' &&
    Number.isFinite(rawItem.maxWidth) &&
    Math.floor(rawItem.maxWidth) >= 1
  ) {
    widget.maxWidth = Math.floor(rawItem.maxWidth);
  }

  if (mappedType === 'custom-text') {
    const text =
      typeof rawItem.text === 'string'
        ? rawItem.text
        : typeof rawItem.customText === 'string'
          ? rawItem.customText
          : undefined;
    if (text !== undefined) {
      widget.text = text;
    }
  }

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

  if (rawType === 'block-timer') {
    widget.showReset = true;
  } else if (
    rawType === 'block-reset-timer' ||
    rawType === 'block-limit-timer' ||
    rawType === 'weekly-reset-timer' ||
    rawType === 'weekly-limit-timer'
  ) {
    widget.showReset = true;
    widget.showPace = true;
  } else if (rawType === 'output-speed') {
    widget.mode = 'output';
  } else if (rawType === 'input-speed') {
    widget.mode = 'input';
  } else if (rawType === 'total-speed') {
    widget.mode = 'total';
  }

  if (isRecord(rawItem.metadata)) {
    const safeMetadata = sanitizeUntrustedRecord(rawItem.metadata);
    widget.metadata = safeMetadata;
    if (mappedType === 'cwd') {
      if (safeMetadata.fishStyle === true || safeMetadata.fishStyle === 'true') {
        widget.format = 'fish';
      } else if (safeMetadata.segments === 1 || safeMetadata.segments === '1') {
        widget.format = 'basename';
      }
    }
  }

  return widget;
}

/**
 * Map a parsed ccstatusline v1-v3 settings JSON object into a validated
 * xstatusline v1 `StatuslineConfig`, recording warnings for unmapped fields/widgets.
 */
export function importCcstatuslineObject(raw: unknown): ImportCcstatuslineResult {
  if (!isRecord(raw)) {
    throw new Error('Invalid ccstatusline settings: expected a top-level JSON object.');
  }

  const warnings: string[] = [];
  const config = createDefaultConfig();

  const sourceVersion: number | 'unknown' =
    typeof raw.version === 'number' && Number.isFinite(raw.version) ? raw.version : 'unknown';

  // Top-level display options
  const colorLevel = mapColorLevel(raw.colorLevel, warnings);
  if (colorLevel) config.colorLevel = colorLevel;

  const flexMode = mapFlexMode(raw.flexMode, warnings);
  if (flexMode) config.flexMode = flexMode;

  if (typeof raw.defaultSeparator === 'string') {
    config.defaultSeparator = raw.defaultSeparator;
  }
  if (typeof raw.defaultPadding === 'string') {
    config.defaultPadding = raw.defaultPadding;
  }
  if (typeof raw.globalBold === 'boolean') {
    config.globalBold = raw.globalBold;
  }

  const overrideFg = normalizeCcColor(raw.overrideForegroundColor);
  if (overrideFg) config.globalFg = overrideFg;

  const overrideBg = normalizeCcColor(raw.overrideBackgroundColor);
  if (overrideBg) config.globalBg = overrideBg;

  // Powerline configuration
  if (isRecord(raw.powerline)) {
    const pl = raw.powerline;
    if (typeof pl.enabled === 'boolean') {
      config.powerline.enabled = pl.enabled;
    }
    const rawStyle = typeof pl.style === 'string' ? pl.style.trim().toLowerCase() : '';
    const inferredStyle: PowerlineStyle = Object.hasOwn(POWERLINE_GLYPHS, rawStyle)
      ? (rawStyle as PowerlineStyle)
      : inferPowerlineStyle(pl.separators);
    config.powerline.style = inferredStyle;

    if (Array.isArray(pl.startCaps) && typeof pl.startCaps[0] === 'string') {
      config.powerline.startCap = pl.startCaps[0];
    } else if (typeof pl.startCap === 'string') {
      config.powerline.startCap = pl.startCap;
    } else {
      config.powerline.startCap = POWERLINE_GLYPHS[inferredStyle].startCap;
    }

    if (Array.isArray(pl.endCaps) && typeof pl.endCaps[0] === 'string') {
      config.powerline.endCap = pl.endCaps[0];
    } else if (typeof pl.endCap === 'string') {
      config.powerline.endCap = pl.endCap;
    } else {
      config.powerline.endCap = POWERLINE_GLYPHS[inferredStyle].endCap;
    }

    if (typeof pl.autoAlign === 'boolean') {
      config.powerline.autoAlign = pl.autoAlign;
    }
    if (typeof pl.continueThemeAcrossLines === 'boolean') {
      config.powerline.continueThemeAcrossLines = pl.continueThemeAcrossLines;
    }

    if (typeof pl.theme === 'string' && pl.theme.trim()) {
      const normalizedTheme = pl.theme.trim().toLowerCase();
      const mappedTheme =
        (Object.hasOwn(THEME_ALIAS_MAP, normalizedTheme)
          ? THEME_ALIAS_MAP[normalizedTheme]
          : undefined) ??
        (THEME_IDS.includes(normalizedTheme as ThemeId) ? (normalizedTheme as ThemeId) : undefined);
      if (mappedTheme) {
        config.theme = mappedTheme;
      } else {
        warnings.push(`Unmapped ccstatusline theme "${pl.theme}"; defaulted to "${config.theme}".`);
      }
    }
  }

  // Lines (v2/v3) or flat widgets array (v1)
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
