import React, { useMemo, useRef, useState } from 'react';
import { Box, Text } from 'ink';
import {
  GIT_UNTRACKED_MODES,
  MERGE_MODES,
  NUMBER_STYLES,
  normalizeMergeMode,
  type CostCurrency,
  type GitUntrackedMode,
  type MergeMode,
  type NumberStyle,
  type WidgetConfig,
  type WidgetType,
} from '../../config/schema.js';
import { QUICK_EMOJIS } from '../../render/themes.js';
import { displayWidth, padRight } from '../../render/width.js';
import {
  DEFAULT_CNY_EXCHANGE_RATE,
  DEFAULT_COST_RATE_DANGER_USD,
  DEFAULT_COST_RATE_WARN_USD,
  DEFAULT_PROJECT_COST_DANGER_USD,
  DEFAULT_PROJECT_COST_WARN_USD,
  DEFAULT_SESSION_COST_DANGER_USD,
  DEFAULT_SESSION_COST_WARN_USD,
  resolveCostCurrency,
} from '../../widgets/currency.js';
import { WIDGET_REGISTRY } from '../../widgets/registry.js';
import {
  isBackspaceKey,
  isPrintableInput,
  removeLastGrapheme,
  useAcquireInputLock,
  useSafeInput,
} from '../hooks/useSafeInput.js';
import {
  TUI_COLORS,
  computeVirtualWindow,
  estimatePreviewCardRows,
  resolveLayoutTokens,
  type LayoutTokens,
} from '../style/layout.js';
import { AlignedRow, computeColumnWidth, formatCycleValue } from './AlignedRow.js';
import { EmojiPickerStrip } from './EmojiPickerStrip.js';
import { KeyHintBar } from './KeyHintBar.js';

export interface WidgetConfigModalProps {
  widget: WidgetConfig;
  widgetNumber: number;
  width?: number;
  compact?: boolean;
  layout?: LayoutTokens;
  isActive?: boolean;
  /** Live update callback fired on each edit so StatusLinePreview & Ctrl+S stay in sync. */
  onChange?: (updated: WidgetConfig) => void;
  onSave: (updated: WidgetConfig) => void;
  onCancel: () => void;
}

type BooleanWidgetKey =
  | 'rawValue'
  | 'showReasoning'
  | 'showReset'
  | 'showMax'
  | 'showPercentage'
  | 'showIcon'
  | 'showBar'
  | 'showAheadBehind'
  | 'showDiffStat'
  | 'showCounts'
  | 'showPlan'
  | 'showEmail'
  | 'showPace'
  | 'showTtl'
  | 'showMisses'
  | 'showEstimate'
  | 'showForecast'
  | 'showLimitEta'
  | 'showRoles'
  | 'showRatio'
  | 'showSubagent'
  | 'showRecacheCost'
  | 'showCompactions'
  | 'showDraft'
  | 'showReview'
  | 'showExpiry'
  | 'showTimeCursor'
  | 'showTitle'
  | 'showNetwork'
  | 'showFs'
  | 'showReviewer'
  | 'showShare'
  | 'showTriggers'
  | 'showReclaimed'
  | 'showDescription'
  | 'showHistory'
  | 'showDate'
  | 'showClean'
  | 'fishStyle'
  | 'invertFill'
  | 'hoursOnly'
  | 'ownerOnlyIfFork'
  | 'hideWhenZero'
  | 'hideWhenOff'
  | 'hideWhenEmpty'
  | 'hideDefault'
  | 'preserveColors'
  | 'levelColors'
  | 'excludeFromAutoAlign';

type StringTextWidgetKey =
  'text' | 'command' | 'label' | 'character' | 'glyph' | 'url' | 'timezone' | 'locale';

export type FieldDef =
  | {
      kind: 'text';
      key: StringTextWidgetKey | 'hideStates' | 'exchangeRate' | 'warnAt' | 'dangerAt';
      label: string;
      placeholder?: string;
      /** Custom serializer/parser for non-string backing fields (e.g. `hideStates: string[]`). */
      getValue?: (w: WidgetConfig) => string;
      setValue?: (w: WidgetConfig, raw: string) => WidgetConfig;
    }
  | {
      kind: 'emoji-strip';
      targetKey: 'text' | 'label';
      label: string;
    }
  | {
      kind: 'boolean';
      key: BooleanWidgetKey;
      label: string;
      defaultValue: boolean;
    }
  | {
      kind: 'cycle';
      key: string;
      label: string;
      options: Array<{ value: unknown; display: string }>;
      getValue: (w: WidgetConfig) => unknown;
      setValue: (w: WidgetConfig, val: unknown) => WidgetConfig;
    };

/**
 * Icon-bearing widgets that resolve a glyph via `resolveWidgetGlyph()` / `ctx.icons`.
 * Excludes text-only/layout widgets (`separator`, `flex-separator`, `custom-text`, `custom-command`,
 * `rate-limit-5h`, `rate-limit-weekly`, etc.) so their forms stay concise and focused.
 */
const ICON_BEARING_WIDGET_TYPES: ReadonlySet<WidgetType> = new Set<WidgetType>([
  'model',
  'context-length',
  'context-window',
  'exceeds-200k',
  'compaction-count',
  'tokens-cached',
  'tokens-total',
  'token-speed',
  'cache-rate',
  'cache-timer',
  'cache-io',
  'cache-misses',
  'last-cache-miss',
  'session-cost',
  'project-cost',
  'lines-changed',
  'spend-limit',
  'quota-timer',
  'banked-resets',
  'ai-credits',
  'session-clock',
  'turn-timer',
  'session-name',
  'session-id',
  'agent-state',
  'active-agent',
  'subagents',
  'artifacts',
  'background-tasks',
  'pending-input',
  'sandbox',
  'output-style',
  'profile',
  'thinking',
  'tool-confirmation',
  'effort',
  'vim-mode',
  'fast-mode',
  'version',
  'account',
  'skills',
  'voice-status',
  'remote-control',
  'claude-status',
  'cwd',
  'added-dirs',
  'git-root-dir',
  'git-branch',
  'git-sha',
  'git-worktree',
  'git-remote',
  'pr-status',
  'git-fork',
  'vcs-revision',
  'free-memory',
  'terminal-width',
  'link',
]);

/**
 * Numeric widgets that honor `numberFormat` (`style` + `decimals`) via `formatMetricNumber`,
 * `formatTokens`, or `formatPercent`. Shared with `ItemsEditor` quick-cycling.
 */
export const NUMERIC_WIDGET_TYPES: ReadonlySet<WidgetType> = new Set<WidgetType>([
  'context-bar',
  'context-percentage',
  'context-usable',
  'context-length',
  'context-window',
  'compaction-count',
  'tokens-input',
  'tokens-output',
  'tokens-cached',
  'tokens-total',
  'token-speed',
  'cache-rate',
  'cache-timer',
  'cache-io',
  'cache-misses',
  'session-cost',
  'project-cost',
  'cost-rate',
  'rate-limit-5h',
  'rate-limit-weekly',
  'spend-limit',
  'model-quota',
  'quota-timer',
  'free-memory',
]);

const BAR_STYLE_OPTIONS: Array<{ value: string; display: string }> = [
  { value: 'blocks', display: 'blocks (█░)' },
  { value: 'line', display: 'line (━─)' },
  { value: 'braille', display: 'braille (⣿⣀)' },
  { value: 'ascii', display: 'ascii (#-)' },
  { value: 'dots', display: 'dots (●○)' },
];

const MINI_BAR_WIDTH_OPTIONS: Array<{ value: number | undefined; display: string }> = [
  { value: undefined, display: 'auto' },
  ...[5, 6, 8, 10, 12, 16, 20].map((v) => ({ value: v, display: `${v} cells` })),
];

const FALLBACK_TTL_OPTIONS: Array<{ value: number | undefined; display: string }> = [
  { value: undefined, display: 'auto (5m)' },
  { value: 60, display: '60s (1m)' },
  { value: 300, display: '300s (5m)' },
  { value: 600, display: '600s (10m)' },
  { value: 1800, display: '1800s (30m)' },
  { value: 3600, display: '3600s (1h)' },
];

const CACHE_TTL_SEC_OPTIONS: Array<{ value: number | undefined; display: string }> = [
  { value: undefined, display: 'default (global)' },
  { value: 0, display: '0s (off)' },
  { value: 2, display: '2s' },
  { value: 5, display: '5s' },
  { value: 15, display: '15s' },
  { value: 30, display: '30s' },
  { value: 60, display: '60s' },
  { value: 300, display: '300s' },
];

const COMMON_MAX_LENGTH_OPTIONS: Array<{ value: number | undefined; display: string }> = [
  { value: undefined, display: 'unlimited' },
  ...[12, 16, 24, 32, 48, 64].map((v) => ({ value: v, display: `${v} cols` })),
];

const PRIORITY_PRESETS = [0, 10, 20, 30, 40, 50, 60, 70, 80, 90, 100] as const;

const NUMBER_STYLE_OPTIONS: Array<{ value: NumberStyle | undefined; display: string }> = [
  { value: undefined, display: 'inherit (global)' },
  ...NUMBER_STYLES.map((style) => ({ value: style, display: style })),
];

const NUMBER_DECIMALS_OPTIONS: Array<{ value: number | undefined; display: string }> = [
  { value: undefined, display: 'inherit (auto)' },
  ...[0, 1, 2, 3, 4, 5, 6].map((d) => ({ value: d, display: `${d} digits` })),
];

function setOptionalField<K extends keyof WidgetConfig>(
  w: WidgetConfig,
  key: K,
  val: WidgetConfig[K] | undefined,
): WidgetConfig {
  const next = { ...w };
  if (val === undefined) {
    delete next[key];
  } else {
    next[key] = val;
  }
  return next;
}

function setMetadataField(w: WidgetConfig, key: string, val: unknown): WidgetConfig {
  const nextMeta: Record<string, unknown> = { ...(w.metadata ?? {}) };
  if (val === undefined) {
    delete nextMeta[key];
  } else {
    nextMeta[key] = val;
  }
  const next = { ...w };
  if (Object.keys(nextMeta).length === 0) {
    delete next.metadata;
  } else {
    next.metadata = nextMeta;
  }
  return next;
}

function setNumberFormatField(
  w: WidgetConfig,
  patch: { style?: NumberStyle | undefined; decimals?: number | undefined },
): WidgetConfig {
  const nextNf = { ...(w.numberFormat ?? {}) };
  if ('style' in patch) {
    if (patch.style === undefined) delete nextNf.style;
    else nextNf.style = patch.style;
  }
  if ('decimals' in patch) {
    if (patch.decimals === undefined) delete nextNf.decimals;
    else nextNf.decimals = patch.decimals;
  }
  const next = { ...w };
  if (nextNf.style === undefined && nextNf.decimals === undefined) {
    delete next.numberFormat;
  } else {
    next.numberFormat = nextNf;
  }
  return next;
}

const EDITOR_CLICKABLE_OPTIONS: Array<{ value: WidgetConfig['clickable']; display: string }> = [
  { value: false, display: 'off' },
  { value: 'vscode', display: 'vscode://' },
  { value: 'cursor', display: 'cursor://' },
  { value: 'zed', display: 'zed://' },
  { value: 'file', display: 'file://' },
];

const COST_CURRENCY_OPTIONS: Array<{ value: CostCurrency; display: string }> = [
  { value: 'USD', display: 'USD ($)' },
  { value: 'CNY', display: 'CNY (¥)' },
];

const SPEND_LIMIT_CURRENCY_OPTIONS: Array<{
  value: CostCurrency | undefined;
  display: string;
}> = [{ value: undefined, display: 'auto (payload / USD)' }, ...COST_CURRENCY_OPTIONS];

const EXCHANGE_RATE_FIELD: FieldDef = {
  kind: 'text',
  key: 'exchangeRate',
  label: 'USD/CNY Rate',
  placeholder: `${DEFAULT_CNY_EXCHANGE_RATE} (1 = no conv)`,
  getValue: (w) =>
    typeof w.exchangeRate === 'number' && Number.isFinite(w.exchangeRate)
      ? String(w.exchangeRate)
      : '',
  setValue: (w, raw) => {
    const trimmed = raw.trim();
    if (!trimmed) {
      return setOptionalField(w, 'exchangeRate', undefined);
    }
    if (!/^(?:\d+\.?\d*|\.\d+)$/.test(trimmed)) {
      return w;
    }
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 10000) {
      return w;
    }
    return { ...w, exchangeRate: parsed };
  },
};

function makeCostThresholdField(
  key: 'warnAt' | 'dangerAt',
  label: string,
  defaultUsd: number,
  widget: WidgetConfig,
  suffix = '',
): FieldDef {
  const { symbol, multiplier } = resolveCostCurrency(widget, 'USD');
  const defaultDisplay = Number((defaultUsd * multiplier).toFixed(2));
  // The defaults apply only while both thresholds are unset (see `resolveCostThresholdColor`).
  const otherKey = key === 'warnAt' ? 'dangerAt' : 'warnAt';
  return {
    kind: 'text',
    key,
    label,
    placeholder:
      widget[otherKey] === undefined
        ? `${symbol}${defaultDisplay}${suffix} (default)`
        : `off (${otherKey === 'warnAt' ? 'warn' : 'danger'} only)`,
    getValue: (w) => {
      const val = w[key];
      return typeof val === 'number' && Number.isFinite(val) ? String(val) : '';
    },
    setValue: (w, raw) => {
      const trimmed = raw.trim();
      if (!trimmed) {
        return setOptionalField(w, key, undefined);
      }
      if (!/^(?:\d+\.?\d*|\.\d+)$/.test(trimmed)) {
        return w;
      }
      const parsed = Number(trimmed);
      if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1_000_000) {
        return w;
      }
      return { ...w, [key]: parsed };
    },
  };
}

export function buildFieldsForWidget(widget: WidgetConfig): FieldDef[] {
  const fields: FieldDef[] = [];

  if (widget.type === 'custom-text') {
    fields.push({
      kind: 'text',
      key: 'text',
      label: 'Text Content',
      placeholder: 'e.g. 🚀 Prod Ready',
    });
    fields.push({ kind: 'emoji-strip', targetKey: 'text', label: 'Quick Emojis' });
  } else if (widget.type === 'link') {
    fields.push({
      kind: 'text',
      key: 'text',
      label: 'Link Text',
      placeholder: 'e.g. Docs',
    });
    fields.push({
      kind: 'text',
      key: 'url',
      label: 'Target URL',
      placeholder: 'e.g. https://docs.example.com',
    });
    fields.push({ kind: 'boolean', key: 'showIcon', label: 'Show Icon', defaultValue: true });
  } else if (widget.type === 'custom-command') {
    fields.push({
      kind: 'text',
      key: 'command',
      label: 'Shell Command',
      placeholder: 'e.g. git rev-parse --short HEAD',
    });
    fields.push({
      kind: 'cycle',
      key: 'timeoutMs',
      label: 'Timeout (ms)',
      options: [
        { value: 500, display: '500ms' },
        { value: 1000, display: '1000ms' },
        { value: 2000, display: '2000ms' },
        { value: 5000, display: '5000ms' },
      ],
      getValue: (w) => w.timeoutMs ?? 1000,
      setValue: (w, val) => ({ ...w, timeoutMs: val as number }),
    });
    fields.push({
      kind: 'boolean',
      key: 'preserveColors',
      label: 'Preserve ANSI Colors',
      defaultValue: false,
    });
    fields.push({
      kind: 'cycle',
      key: 'maxWidth',
      label: 'Max Width',
      options: [
        { value: undefined, display: 'unlimited' },
        { value: 20, display: '20 cols' },
        { value: 32, display: '32 cols' },
        { value: 48, display: '48 cols' },
      ],
      getValue: (w) => w.maxWidth,
      setValue: (w, val) => setOptionalField(w, 'maxWidth', val as number | undefined),
    });
    fields.push({
      kind: 'cycle',
      key: 'metadata.cacheTtlSec',
      label: 'Cache TTL',
      options: CACHE_TTL_SEC_OPTIONS,
      getValue: (w) => {
        const raw = w.metadata?.cacheTtlSec;
        return typeof raw === 'number' && Number.isFinite(raw) ? raw : undefined;
      },
      setValue: (w, val) => setMetadataField(w, 'cacheTtlSec', val as number | undefined),
    });
    fields.push({
      kind: 'cycle',
      key: 'metadata.passStdin',
      label: 'Pass Stdin JSON',
      options: [
        { value: true, display: 'on' },
        { value: false, display: 'off' },
      ],
      getValue: (w) => w.metadata?.passStdin !== false,
      setValue: (w, val) => setMetadataField(w, 'passStdin', val === false ? false : undefined),
    });
  } else if (widget.type === 'separator') {
    fields.push({ kind: 'text', key: 'character', label: 'Separator Text', placeholder: ' │ ' });
    return fields;
  } else if (widget.type === 'harness') {
    fields.push({
      kind: 'cycle',
      key: 'style',
      label: 'Badge Style',
      options: [
        { value: 'badge', display: 'badge' },
        { value: 'compact', display: 'compact' },
        { value: 'icon', display: 'icon' },
        { value: 'full', display: 'full' },
      ],
      getValue: (w) => w.style ?? 'badge',
      setValue: (w, val) => ({ ...w, style: val as string }),
    });
  } else if (widget.type === 'model') {
    fields.push({
      kind: 'cycle',
      key: 'format',
      label: 'Model Format',
      options: [
        { value: 'full', display: 'full' },
        { value: 'compact', display: 'compact' },
      ],
      getValue: (w) => w.format ?? 'full',
      setValue: (w, val) => ({ ...w, format: val as string }),
    });
    fields.push({
      kind: 'boolean',
      key: 'showReasoning',
      label: 'Show Reasoning',
      defaultValue: true,
    });
    fields.push({ kind: 'boolean', key: 'showIcon', label: 'Show Icon', defaultValue: false });
  } else if (widget.type === 'context-bar') {
    fields.push({
      kind: 'cycle',
      key: 'width',
      label: 'Bar Width',
      options: [6, 8, 10, 12, 16, 20].map((v) => ({ value: v, display: `${v} cells` })),
      getValue: (w) => w.width ?? 10,
      setValue: (w, val) => ({ ...w, width: val as number }),
    });
    fields.push({
      kind: 'cycle',
      key: 'style',
      label: 'Bar Style',
      options: BAR_STYLE_OPTIONS,
      getValue: (w) => w.style ?? 'blocks',
      setValue: (w, val) => ({ ...w, style: val as string }),
    });
    fields.push({
      kind: 'boolean',
      key: 'invertFill',
      label: 'Invert Fill',
      defaultValue: false,
    });
    fields.push({
      kind: 'cycle',
      key: 'warnAt',
      label: 'Warn Threshold',
      options: [50, 60, 70, 75, 80].map((v) => ({ value: v, display: `${v}%` })),
      getValue: (w) => w.warnAt ?? 70,
      setValue: (w, val) => ({ ...w, warnAt: val as number }),
    });
    fields.push({
      kind: 'cycle',
      key: 'dangerAt',
      label: 'Danger Threshold',
      options: [75, 80, 85, 90, 95].map((v) => ({ value: v, display: `${v}%` })),
      getValue: (w) => w.dangerAt ?? 85,
      setValue: (w, val) => ({ ...w, dangerAt: val as number }),
    });
    fields.push({
      kind: 'boolean',
      key: 'showPercentage',
      label: 'Inline Percentage',
      defaultValue: false,
    });
    fields.push({
      kind: 'boolean',
      key: 'hideWhenZero',
      label: 'Hide When Zero',
      defaultValue: false,
    });
  } else if (widget.type === 'context-percentage') {
    fields.push({
      kind: 'cycle',
      key: 'mode',
      label: 'Display Mode',
      options: [
        { value: 'used', display: 'used' },
        { value: 'remaining', display: 'remaining' },
      ],
      getValue: (w) => w.mode ?? 'used',
      setValue: (w, val) => ({ ...w, mode: val as string }),
    });
    fields.push({
      kind: 'cycle',
      key: 'warnAt',
      label: 'Warn Threshold',
      options: [50, 60, 70, 75, 80].map((v) => ({ value: v, display: `${v}%` })),
      getValue: (w) => w.warnAt ?? 70,
      setValue: (w, val) => ({ ...w, warnAt: val as number }),
    });
    fields.push({
      kind: 'cycle',
      key: 'dangerAt',
      label: 'Danger Threshold',
      options: [75, 80, 85, 90, 95].map((v) => ({ value: v, display: `${v}%` })),
      getValue: (w) => w.dangerAt ?? 85,
      setValue: (w, val) => ({ ...w, dangerAt: val as number }),
    });
    fields.push({
      kind: 'boolean',
      key: 'hideWhenZero',
      label: 'Hide When Zero',
      defaultValue: false,
    });
  } else if (widget.type === 'context-usable') {
    fields.push({
      kind: 'cycle',
      key: 'threshold',
      label: 'Compact Threshold',
      options: [
        { value: undefined, display: 'auto' },
        ...[70, 75, 80, 85, 90].map((v) => ({ value: v, display: `${v}%` })),
      ],
      getValue: (w) => w.threshold,
      setValue: (w, val) => {
        if (val === undefined) {
          const { threshold: _removed, ...rest } = w;
          return rest;
        }
        return { ...w, threshold: val as number };
      },
    });
    fields.push({
      kind: 'cycle',
      key: 'warnAt',
      label: 'Warn Threshold',
      options: [50, 60, 70, 75, 80].map((v) => ({ value: v, display: `${v}%` })),
      getValue: (w) => w.warnAt ?? 70,
      setValue: (w, val) => ({ ...w, warnAt: val as number }),
    });
    fields.push({
      kind: 'cycle',
      key: 'dangerAt',
      label: 'Danger Threshold',
      options: [75, 80, 85, 90, 95].map((v) => ({ value: v, display: `${v}%` })),
      getValue: (w) => w.dangerAt ?? 85,
      setValue: (w, val) => ({ ...w, dangerAt: val as number }),
    });
    fields.push({
      kind: 'boolean',
      key: 'hideWhenZero',
      label: 'Hide When Zero',
      defaultValue: false,
    });
  } else if (widget.type === 'context-length') {
    fields.push({ kind: 'boolean', key: 'showMax', label: 'Show Max Window', defaultValue: true });
    fields.push({ kind: 'boolean', key: 'showIcon', label: 'Show Icon', defaultValue: false });
    fields.push({
      kind: 'cycle',
      key: 'warnAt',
      label: 'Warn Threshold',
      options: [50, 60, 70, 75, 80].map((v) => ({ value: v, display: `${v}%` })),
      getValue: (w) => w.warnAt ?? 70,
      setValue: (w, val) => ({ ...w, warnAt: val as number }),
    });
    fields.push({
      kind: 'cycle',
      key: 'dangerAt',
      label: 'Danger Threshold',
      options: [75, 80, 85, 90, 95].map((v) => ({ value: v, display: `${v}%` })),
      getValue: (w) => w.dangerAt ?? 85,
      setValue: (w, val) => ({ ...w, dangerAt: val as number }),
    });
    fields.push({
      kind: 'boolean',
      key: 'hideWhenZero',
      label: 'Hide When Zero',
      defaultValue: false,
    });
  } else if (widget.type === 'context-window') {
    fields.push({ kind: 'boolean', key: 'showIcon', label: 'Show Icon', defaultValue: false });
  } else if (widget.type === 'exceeds-200k') {
    fields.push({
      kind: 'cycle',
      key: 'style',
      label: 'Display Style',
      options: [
        { value: 'badge', display: 'badge' },
        { value: 'text', display: 'text' },
      ],
      getValue: (w) => w.style ?? 'badge',
      setValue: (w, val) => ({ ...w, style: val as string }),
    });
  } else if (widget.type === 'compaction-count') {
    fields.push({
      kind: 'cycle',
      key: 'metric',
      label: 'Metric',
      options: [
        { value: 'count', display: 'count (total)' },
        { value: 'auto', display: 'auto triggers' },
        { value: 'manual', display: 'manual triggers' },
        { value: 'unknown', display: 'unknown triggers' },
        { value: 'reclaimed', display: 'reclaimed tokens' },
      ],
      getValue: (w) => w.metric ?? 'count',
      setValue: (w, val) => ({ ...w, metric: val as string }),
    });
    fields.push({
      kind: 'boolean',
      key: 'showTriggers',
      label: 'Show Triggers',
      defaultValue: false,
    });
    fields.push({
      kind: 'boolean',
      key: 'showReclaimed',
      label: 'Show Reclaimed',
      defaultValue: false,
    });
    fields.push({
      kind: 'boolean',
      key: 'hideWhenZero',
      label: 'Hide When Zero',
      defaultValue: true,
    });
    fields.push({ kind: 'boolean', key: 'showIcon', label: 'Show Icon', defaultValue: true });
  } else if (widget.type === 'cwd') {
    fields.push({
      kind: 'cycle',
      key: 'format',
      label: 'Path Format',
      options: [
        { value: 'fish', display: 'fish (~/p/app)' },
        { value: 'basename', display: 'basename (app)' },
        { value: 'full', display: 'full (~/projects/...)' },
      ],
      getValue: (w) => w.format ?? 'fish',
      setValue: (w, val) => ({ ...w, format: val as string }),
    });
    fields.push({
      kind: 'cycle',
      key: 'segments',
      label: 'Max Segments',
      options: [
        { value: undefined, display: 'unlimited' },
        { value: 1, display: '1 segment' },
        { value: 2, display: '2 segments' },
        { value: 3, display: '3 segments' },
        { value: 4, display: '4 segments' },
      ],
      getValue: (w) => w.segments,
      setValue: (w, val) => {
        const next = { ...w };
        if (val === undefined) delete next.segments;
        else next.segments = val as number;
        return next;
      },
    });
    fields.push({
      kind: 'cycle',
      key: 'clickable',
      label: 'Clickable OSC 8',
      options: EDITOR_CLICKABLE_OPTIONS,
      // Runtime treats boolean `true` as `'file'`, so normalize it here for accurate display.
      getValue: (w) => (w.clickable === true ? 'file' : (w.clickable ?? false)),
      setValue: (w, val) => ({ ...w, clickable: val as WidgetConfig['clickable'] }),
    });
  } else if (widget.type === 'added-dirs') {
    fields.push({
      kind: 'boolean',
      key: 'hideWhenZero',
      label: 'Hide When Zero',
      defaultValue: true,
    });
    fields.push({ kind: 'boolean', key: 'showIcon', label: 'Show Icon', defaultValue: false });
  } else if (widget.type === 'git-root-dir') {
    fields.push({
      kind: 'cycle',
      key: 'clickable',
      label: 'Clickable OSC 8',
      options: EDITOR_CLICKABLE_OPTIONS,
      getValue: (w) => (w.clickable === true ? 'file' : (w.clickable ?? false)),
      setValue: (w, val) => ({ ...w, clickable: val as WidgetConfig['clickable'] }),
    });
    fields.push({ kind: 'boolean', key: 'showIcon', label: 'Show Icon', defaultValue: true });
  } else if (widget.type === 'rate-limit-5h' || widget.type === 'rate-limit-weekly') {
    fields.push({
      kind: 'cycle',
      key: 'mode',
      label: 'Display Mode',
      options: [
        { value: 'used', display: 'used' },
        { value: 'remaining', display: 'remaining' },
      ],
      getValue: (w) => w.mode ?? 'used',
      setValue: (w, val) => ({ ...w, mode: val as string }),
    });
    fields.push({
      kind: 'boolean',
      key: 'showReset',
      label: 'Show Reset Timer',
      defaultValue: true,
    });
    fields.push({
      kind: 'boolean',
      key: 'showPace',
      label: 'Show Pace Marker',
      defaultValue: false,
    });
    fields.push({
      kind: 'boolean',
      key: 'showForecast',
      label: 'Show Forecast',
      defaultValue: false,
    });
    fields.push({
      kind: 'boolean',
      key: 'showLimitEta',
      label: 'Show Limit ETA',
      defaultValue: false,
    });
    fields.push({ kind: 'boolean', key: 'hoursOnly', label: 'Hours Only', defaultValue: false });
    fields.push({ kind: 'boolean', key: 'showBar', label: 'Show Mini Bar', defaultValue: false });
    fields.push({
      kind: 'cycle',
      key: 'style',
      label: 'Bar Style',
      options: BAR_STYLE_OPTIONS,
      getValue: (w) => w.style ?? 'blocks',
      setValue: (w, val) => ({ ...w, style: val as string }),
    });
    fields.push({
      kind: 'cycle',
      key: 'width',
      label: 'Bar Width',
      options: MINI_BAR_WIDTH_OPTIONS,
      getValue: (w) => w.width,
      setValue: (w, val) => setOptionalField(w, 'width', val as number | undefined),
    });
    fields.push({
      kind: 'boolean',
      key: 'invertFill',
      label: 'Invert Fill',
      defaultValue: false,
    });
    fields.push({
      kind: 'boolean',
      key: 'showTimeCursor',
      label: 'Show Time Cursor',
      defaultValue: false,
    });
    fields.push({
      kind: 'cycle',
      key: 'warnAt',
      label: 'Warn Threshold',
      options: [50, 60, 70, 80].map((v) => ({ value: v, display: `${v}%` })),
      getValue: (w) => w.warnAt ?? 70,
      setValue: (w, val) => ({ ...w, warnAt: val as number }),
    });
    fields.push({
      kind: 'cycle',
      key: 'dangerAt',
      label: 'Danger Threshold',
      options: [80, 85, 90, 95].map((v) => ({ value: v, display: `${v}%` })),
      getValue: (w) => w.dangerAt ?? 90,
      setValue: (w, val) => ({ ...w, dangerAt: val as number }),
    });
    fields.push({
      kind: 'boolean',
      key: 'hideWhenZero',
      label: 'Hide When Zero',
      defaultValue: false,
    });
    fields.push({
      kind: 'boolean',
      key: 'hideWhenEmpty',
      label: 'Hide When Empty',
      defaultValue: false,
    });
  } else if (widget.type === 'spend-limit') {
    fields.push({
      kind: 'cycle',
      key: 'currency',
      label: 'Currency Unit',
      options: SPEND_LIMIT_CURRENCY_OPTIONS,
      getValue: (w) => w.currency,
      setValue: (w, val) => setOptionalField(w, 'currency', val as CostCurrency | undefined),
    });
    fields.push(EXCHANGE_RATE_FIELD);
    fields.push({
      kind: 'cycle',
      key: 'mode',
      label: 'Display Mode',
      options: [
        { value: 'both', display: 'both ($/¥ + %)' },
        { value: 'usage', display: 'usage (%)' },
        { value: 'amount', display: 'amount ($/¥)' },
      ],
      getValue: (w) => w.mode ?? 'both',
      setValue: (w, val) => ({ ...w, mode: val as string }),
    });
    fields.push({
      kind: 'cycle',
      key: 'direction',
      label: 'Direction',
      options: [
        { value: 'used', display: 'used' },
        { value: 'remaining', display: 'remaining' },
      ],
      getValue: (w) => w.direction ?? 'used',
      setValue: (w, val) => ({ ...w, direction: val as string }),
    });
    fields.push({ kind: 'boolean', key: 'showBar', label: 'Show Mini Bar', defaultValue: false });
    fields.push({
      kind: 'cycle',
      key: 'style',
      label: 'Bar Style',
      options: BAR_STYLE_OPTIONS,
      getValue: (w) => w.style ?? 'blocks',
      setValue: (w, val) => ({ ...w, style: val as string }),
    });
    fields.push({
      kind: 'cycle',
      key: 'width',
      label: 'Bar Width',
      options: MINI_BAR_WIDTH_OPTIONS,
      getValue: (w) => w.width,
      setValue: (w, val) => setOptionalField(w, 'width', val as number | undefined),
    });
    fields.push({
      kind: 'boolean',
      key: 'invertFill',
      label: 'Invert Fill',
      defaultValue: false,
    });
    fields.push({
      kind: 'boolean',
      key: 'showTimeCursor',
      label: 'Show Time Cursor',
      defaultValue: false,
    });
    fields.push({
      kind: 'boolean',
      key: 'showReset',
      label: 'Show Reset Timer',
      defaultValue: false,
    });
    fields.push({
      kind: 'cycle',
      key: 'warnAt',
      label: 'Warn Threshold',
      options: [50, 60, 70, 80].map((v) => ({ value: v, display: `${v}%` })),
      getValue: (w) => w.warnAt ?? 70,
      setValue: (w, val) => ({ ...w, warnAt: val as number }),
    });
    fields.push({
      kind: 'cycle',
      key: 'dangerAt',
      label: 'Danger Threshold',
      options: [80, 85, 90, 95].map((v) => ({ value: v, display: `${v}%` })),
      getValue: (w) => w.dangerAt ?? 90,
      setValue: (w, val) => ({ ...w, dangerAt: val as number }),
    });
    fields.push({
      kind: 'boolean',
      key: 'hideWhenZero',
      label: 'Hide When Zero',
      defaultValue: false,
    });
    fields.push({
      kind: 'boolean',
      key: 'hideWhenEmpty',
      label: 'Hide When Empty',
      defaultValue: true,
    });
  } else if (widget.type === 'model-quota') {
    fields.push({
      kind: 'cycle',
      key: 'bucket',
      label: 'Quota Bucket',
      options: [
        { value: 'auto', display: 'auto' },
        { value: 'sonnet', display: 'sonnet' },
        { value: 'opus', display: 'opus' },
      ],
      getValue: (w) => w.bucket ?? 'auto',
      setValue: (w, val) => ({ ...w, bucket: val as string }),
    });
    fields.push({
      kind: 'cycle',
      key: 'direction',
      label: 'Direction',
      options: [
        { value: 'used', display: 'used' },
        { value: 'remaining', display: 'remaining' },
      ],
      getValue: (w) => w.direction ?? 'used',
      setValue: (w, val) => ({ ...w, direction: val as string }),
    });
    fields.push({
      kind: 'boolean',
      key: 'showReset',
      label: 'Show Reset Timer',
      defaultValue: true,
    });
    fields.push({ kind: 'boolean', key: 'showBar', label: 'Show Mini Bar', defaultValue: false });
    fields.push({
      kind: 'cycle',
      key: 'style',
      label: 'Bar Style',
      options: BAR_STYLE_OPTIONS,
      getValue: (w) => w.style ?? 'blocks',
      setValue: (w, val) => ({ ...w, style: val as string }),
    });
    fields.push({
      kind: 'cycle',
      key: 'width',
      label: 'Bar Width',
      options: MINI_BAR_WIDTH_OPTIONS,
      getValue: (w) => w.width,
      setValue: (w, val) => setOptionalField(w, 'width', val as number | undefined),
    });
    fields.push({
      kind: 'boolean',
      key: 'invertFill',
      label: 'Invert Fill',
      defaultValue: false,
    });
    fields.push({
      kind: 'boolean',
      key: 'showTimeCursor',
      label: 'Show Time Cursor',
      defaultValue: false,
    });
    fields.push({
      kind: 'cycle',
      key: 'warnAt',
      label: 'Warn Threshold',
      options: [50, 60, 70, 80].map((v) => ({ value: v, display: `${v}%` })),
      getValue: (w) => w.warnAt ?? 70,
      setValue: (w, val) => ({ ...w, warnAt: val as number }),
    });
    fields.push({
      kind: 'cycle',
      key: 'dangerAt',
      label: 'Danger Threshold',
      options: [80, 85, 90, 95].map((v) => ({ value: v, display: `${v}%` })),
      getValue: (w) => w.dangerAt ?? 90,
      setValue: (w, val) => ({ ...w, dangerAt: val as number }),
    });
    fields.push({
      kind: 'boolean',
      key: 'hideWhenEmpty',
      label: 'Hide When Empty',
      defaultValue: true,
    });
  } else if (widget.type === 'quota-timer') {
    fields.push({
      kind: 'cycle',
      key: 'window',
      label: 'Quota Window',
      options: [
        { value: '5h', display: '5h' },
        { value: 'weekly', display: 'weekly' },
      ],
      getValue: (w) => w.window ?? '5h',
      setValue: (w, val) => ({ ...w, window: val as string }),
    });
    fields.push({
      kind: 'cycle',
      key: 'metric',
      label: 'Timer Metric',
      options: [
        { value: 'reset', display: 'reset' },
        { value: 'elapsed', display: 'elapsed' },
        { value: 'limit-eta', display: 'limit-eta' },
        { value: 'forecast', display: 'forecast' },
      ],
      getValue: (w) => w.metric ?? 'reset',
      setValue: (w, val) => ({ ...w, metric: val as string }),
    });
    fields.push({
      kind: 'boolean',
      key: 'showDate',
      label: 'Show Reset Clock',
      defaultValue: false,
    });
    fields.push({
      kind: 'cycle',
      key: 'timeFormat',
      label: 'Time Format',
      options: [
        { value: '24h', display: '24h' },
        { value: '12h', display: '12h' },
      ],
      getValue: (w) => w.timeFormat ?? '24h',
      setValue: (w, val) => ({ ...w, timeFormat: val as '12h' | '24h' }),
    });
    fields.push({
      kind: 'text',
      key: 'timezone',
      label: 'Timezone',
      placeholder: '(system, e.g. UTC)',
    });
    fields.push({
      kind: 'text',
      key: 'locale',
      label: 'Locale',
      placeholder: '(system, e.g. en-US)',
    });
    fields.push({ kind: 'boolean', key: 'hoursOnly', label: 'Hours Only', defaultValue: false });
    fields.push({ kind: 'boolean', key: 'showBar', label: 'Show Mini Bar', defaultValue: false });
    fields.push({
      kind: 'cycle',
      key: 'style',
      label: 'Bar Style',
      options: BAR_STYLE_OPTIONS,
      getValue: (w) => w.style ?? 'blocks',
      setValue: (w, val) => ({ ...w, style: val as string }),
    });
    fields.push({
      kind: 'cycle',
      key: 'width',
      label: 'Bar Width',
      options: MINI_BAR_WIDTH_OPTIONS,
      getValue: (w) => w.width,
      setValue: (w, val) => setOptionalField(w, 'width', val as number | undefined),
    });
    fields.push({ kind: 'boolean', key: 'invertFill', label: 'Invert Fill', defaultValue: false });
    fields.push({
      kind: 'boolean',
      key: 'hideWhenEmpty',
      label: 'Hide When Empty',
      defaultValue: false,
    });
  } else if (widget.type === 'token-speed') {
    fields.push({
      kind: 'cycle',
      key: 'mode',
      label: 'Speed Metric',
      options: [
        { value: 'output', display: 'output (tok/s)' },
        { value: 'input', display: 'input (tok/s)' },
        { value: 'total', display: 'total (tok/s)' },
      ],
      getValue: (w) => w.mode ?? 'output',
      setValue: (w, val) => ({ ...w, mode: val as string }),
    });
    fields.push({
      kind: 'cycle',
      key: 'style',
      label: 'Unit Style',
      options: [
        { value: 'default', display: 'default (tok/s)' },
        { value: 'compact', display: 'compact (t/s)' },
      ],
      getValue: (w) => w.style ?? 'default',
      setValue: (w, val) => ({ ...w, style: val as string }),
    });
    fields.push({
      kind: 'cycle',
      key: 'windowSeconds',
      label: 'Rolling Window',
      options: [
        { value: 0, display: '0 (all available samples)' },
        { value: 30, display: '30s' },
        { value: 60, display: '60s' },
        { value: 300, display: '300s (5m)' },
        { value: 900, display: '900s (15m)' },
        { value: 3600, display: '3600s (1h)' },
      ],
      getValue: (w) => w.windowSeconds ?? 30,
      setValue: (w, val) => ({ ...w, windowSeconds: val as number }),
    });
    fields.push({
      kind: 'cycle',
      key: 'precision',
      label: 'Decimal Places',
      options: [0, 1, 2].map((v) => ({ value: v, display: `${v} digits` })),
      getValue: (w) => w.precision ?? 1,
      setValue: (w, val) => ({ ...w, precision: val as number }),
    });
    fields.push({ kind: 'boolean', key: 'showIcon', label: 'Show Icon', defaultValue: true });
    fields.push({
      kind: 'boolean',
      key: 'hideWhenZero',
      label: 'Hide When Zero',
      defaultValue: false,
    });
    fields.push({
      kind: 'cycle',
      key: 'measurement',
      label: 'Timing',
      options: [
        { value: 'decode', display: 'Generation (best available)' },
        { value: 'api', display: 'API time' },
        { value: 'wall', display: 'Elapsed time' },
      ],
      getValue: (w) => w.measurement ?? 'decode',
      setValue: (w, val) => ({ ...w, measurement: val as 'decode' | 'api' | 'wall' }),
    });
    fields.push({
      kind: 'boolean',
      key: 'showEstimate',
      label: 'Mark Estimated Speed',
      defaultValue: false,
    });
  } else if (
    ['tokens-input', 'tokens-output', 'tokens-total', 'tokens-cached'].includes(widget.type)
  ) {
    if (widget.type === 'tokens-cached' || widget.type === 'tokens-total') {
      fields.push({
        kind: 'boolean',
        key: 'showIcon',
        label: 'Show Icon',
        defaultValue: widget.type === 'tokens-cached',
      });
    }
    fields.push({
      kind: 'boolean',
      key: 'hideWhenZero',
      label: 'Hide When Zero',
      defaultValue: false,
    });
    fields.push({
      kind: 'cycle',
      key: 'scope',
      label: 'Token Scope',
      options: [
        { value: 'session', display: 'session' },
        { value: 'turn', display: 'latest call' },
      ],
      getValue: (w) => w.scope ?? 'session',
      setValue: (w, val) => ({ ...w, scope: val as string }),
    });
    if (widget.type === 'tokens-cached')
      fields.push({
        kind: 'cycle',
        key: 'mode',
        label: 'Cache Tokens',
        options: ['both', 'read', 'write'].map((value) => ({ value, display: value })),
        getValue: (w) => w.mode ?? 'both',
        setValue: (w, val) => ({ ...w, mode: val as string }),
      });
  } else if (widget.type === 'cache-rate') {
    fields.push({
      kind: 'cycle',
      key: 'scope',
      label: 'Cache Scope',
      options: [
        { value: 'session', display: 'session' },
        { value: 'turn', display: 'turn' },
      ],
      getValue: (w) => w.scope ?? 'session',
      setValue: (w, val) => ({ ...w, scope: val as string }),
    });
    fields.push({ kind: 'boolean', key: 'showTtl', label: 'Show TTL', defaultValue: true });
    fields.push({ kind: 'boolean', key: 'showMisses', label: 'Show Misses', defaultValue: false });
    fields.push({ kind: 'boolean', key: 'showIcon', label: 'Show Icon', defaultValue: true });
    fields.push({
      kind: 'boolean',
      key: 'hideWhenZero',
      label: 'Hide When Zero',
      defaultValue: false,
    });
    fields.push({
      kind: 'cycle',
      key: 'fallbackTtl',
      label: 'Fallback Cache TTL',
      options: FALLBACK_TTL_OPTIONS,
      getValue: (w) => w.fallbackTtl,
      setValue: (w, val) => setOptionalField(w, 'fallbackTtl', val as number | undefined),
    });
  } else if (widget.type === 'cache-timer') {
    fields.push({
      kind: 'boolean',
      key: 'showRecacheCost',
      label: 'Show Recache Cost',
      defaultValue: false,
    });
    fields.push({ kind: 'boolean', key: 'showTtl', label: 'Show TTL Label', defaultValue: false });
    fields.push({
      kind: 'cycle',
      key: 'fallbackTtl',
      label: 'Fallback Cache TTL',
      options: FALLBACK_TTL_OPTIONS,
      getValue: (w) => w.fallbackTtl,
      setValue: (w, val) => setOptionalField(w, 'fallbackTtl', val as number | undefined),
    });
    fields.push({
      kind: 'boolean',
      key: 'hideWhenZero',
      label: 'Hide When Zero',
      defaultValue: false,
    });
  } else if (widget.type === 'cache-io') {
    fields.push({
      kind: 'cycle',
      key: 'mode',
      label: 'Display Mode',
      options: [
        { value: 'both', display: 'both (R/W)' },
        { value: 'read', display: 'read' },
        { value: 'write', display: 'write' },
      ],
      getValue: (w) => w.mode ?? 'both',
      setValue: (w, val) => ({ ...w, mode: val as string }),
    });
    fields.push({
      kind: 'cycle',
      key: 'scope',
      label: 'Token Scope',
      options: [
        { value: 'turn', display: 'turn' },
        { value: 'session', display: 'session' },
      ],
      getValue: (w) => w.scope ?? 'turn',
      setValue: (w, val) => ({ ...w, scope: val as string }),
    });
    fields.push({ kind: 'boolean', key: 'showShare', label: 'Show Share %', defaultValue: true });
    fields.push({
      kind: 'boolean',
      key: 'hideWhenZero',
      label: 'Hide When Zero',
      defaultValue: true,
    });
    fields.push({ kind: 'boolean', key: 'showIcon', label: 'Show Icon', defaultValue: true });
  } else if (widget.type === 'cache-misses') {
    fields.push({
      kind: 'cycle',
      key: 'mode',
      label: 'Display Mode',
      options: [
        { value: 'ratio', display: 'ratio (miss N/M)' },
        { value: 'tokens', display: 'tokens (recache)' },
        { value: 'if-cold', display: 'if-cold (cost)' },
        { value: 'summary', display: 'summary' },
      ],
      getValue: (w) => w.mode ?? 'ratio',
      setValue: (w, val) => ({ ...w, mode: val as string }),
    });
    fields.push({
      kind: 'boolean',
      key: 'hideWhenZero',
      label: 'Hide When Zero',
      defaultValue: false,
    });
    fields.push({ kind: 'boolean', key: 'showIcon', label: 'Show Icon', defaultValue: false });
  } else if (widget.type === 'last-cache-miss') {
    fields.push({ kind: 'boolean', key: 'showIcon', label: 'Show Icon', defaultValue: false });
  } else if (widget.type === 'banked-resets') {
    fields.push({
      kind: 'boolean',
      key: 'hideWhenZero',
      label: 'Hide When Zero',
      defaultValue: true,
    });
    fields.push({ kind: 'boolean', key: 'showExpiry', label: 'Show Expiry', defaultValue: false });
    fields.push({
      kind: 'boolean',
      key: 'hideWhenEmpty',
      label: 'Hide When Empty',
      defaultValue: true,
    });
  } else if (widget.type === 'ai-credits') {
    fields.push({
      kind: 'cycle',
      key: 'lowThreshold',
      label: 'Low Warning',
      options: [10, 20, 50, 100].map((v) => ({ value: v, display: `${v} cr` })),
      getValue: (w) => w.lowThreshold ?? 20,
      setValue: (w, val) => ({ ...w, lowThreshold: val as number }),
    });
    fields.push({
      kind: 'boolean',
      key: 'hideWhenZero',
      label: 'Hide When Zero',
      defaultValue: false,
    });
    fields.push({ kind: 'boolean', key: 'showIcon', label: 'Show Icon', defaultValue: false });
    fields.push({
      kind: 'boolean',
      key: 'hideWhenEmpty',
      label: 'Hide When Empty',
      defaultValue: true,
    });
  } else if (widget.type === 'cost-rate') {
    fields.push({
      kind: 'cycle',
      key: 'currency',
      label: 'Currency Unit',
      options: COST_CURRENCY_OPTIONS,
      getValue: (w) => w.currency ?? 'USD',
      setValue: (w, val) => ({ ...w, currency: val as CostCurrency }),
    });
    fields.push(EXCHANGE_RATE_FIELD);
    fields.push({
      kind: 'cycle',
      key: 'basis',
      label: 'Duration Basis',
      options: [
        { value: 'clock', display: 'clock (session)' },
        { value: 'api', display: 'api (active)' },
      ],
      getValue: (w) => w.basis ?? 'clock',
      setValue: (w, val) => ({ ...w, basis: val as string }),
    });
    fields.push({
      kind: 'cycle',
      key: 'precision',
      label: 'Decimal Places',
      options: [2, 3, 4].map((v) => ({ value: v, display: `${v} digits` })),
      getValue: (w) => w.precision ?? 2,
      setValue: (w, val) => ({ ...w, precision: val as number }),
    });
    fields.push(
      makeCostThresholdField('warnAt', 'Warn Threshold', DEFAULT_COST_RATE_WARN_USD, widget, '/hr'),
    );
    fields.push(
      makeCostThresholdField(
        'dangerAt',
        'Danger Threshold',
        DEFAULT_COST_RATE_DANGER_USD,
        widget,
        '/hr',
      ),
    );
    fields.push({
      kind: 'boolean',
      key: 'hideWhenZero',
      label: 'Hide When Zero',
      defaultValue: false,
    });
  } else if (widget.type === 'lines-changed') {
    fields.push({ kind: 'boolean', key: 'showIcon', label: 'Show Icon', defaultValue: false });
  } else if (widget.type === 'session-name') {
    fields.push({
      kind: 'cycle',
      key: 'maxLength',
      label: 'Max Length',
      options: [
        { value: 16, display: '16 cols' },
        { value: 24, display: '24 cols' },
        { value: 32, display: '32 cols' },
        { value: 48, display: '48 cols' },
      ],
      getValue: (w) => w.maxLength ?? 24,
      setValue: (w, val) => ({ ...w, maxLength: val as number }),
    });
    fields.push({
      kind: 'boolean',
      key: 'hideWhenEmpty',
      label: 'Hide When Empty',
      defaultValue: false,
    });
  } else if (widget.type === 'session-id') {
    fields.push({
      kind: 'cycle',
      key: 'length',
      label: 'ID Length',
      options: [
        { value: 6, display: '6 chars' },
        { value: 8, display: '8 chars' },
        { value: 12, display: '12 chars' },
        { value: 16, display: '16 chars' },
        { value: 'full', display: 'full' },
      ],
      getValue: (w) => w.length ?? 8,
      setValue: (w, val) => ({ ...w, length: val as number | 'full' }),
    });
    fields.push({
      kind: 'boolean',
      key: 'hideWhenEmpty',
      label: 'Hide When Empty',
      defaultValue: false,
    });
  } else if (widget.type === 'agent-state') {
    fields.push({ kind: 'boolean', key: 'showIcon', label: 'Show Icon', defaultValue: true });
    fields.push({
      kind: 'text',
      key: 'hideStates',
      label: 'Hide States',
      placeholder: 'e.g. idle, ready',
      getValue: (w) => (Array.isArray(w.hideStates) ? w.hideStates.join(', ') : ''),
      setValue: (w, raw) => {
        const parsed = raw
          .split(',')
          .map((s) => s.trim())
          .filter((s) => s.length > 0);
        return setOptionalField(w, 'hideStates', parsed.length > 0 ? parsed : undefined);
      },
    });
  } else if (widget.type === 'vim-mode') {
    fields.push({ kind: 'boolean', key: 'showIcon', label: 'Show Icon', defaultValue: false });
  } else if (widget.type === 'active-agent') {
    fields.push({ kind: 'boolean', key: 'showIcon', label: 'Show Icon', defaultValue: true });
  } else if (widget.type === 'subagents') {
    fields.push({ kind: 'boolean', key: 'showRoles', label: 'Show Roles', defaultValue: false });
    fields.push({ kind: 'boolean', key: 'showIcon', label: 'Show Icon', defaultValue: false });
    fields.push({
      kind: 'boolean',
      key: 'hideWhenZero',
      label: 'Hide When Zero',
      defaultValue: true,
    });
  } else if (
    widget.type === 'artifacts' ||
    widget.type === 'background-tasks' ||
    widget.type === 'pending-input'
  ) {
    fields.push({
      kind: 'boolean',
      key: 'hideWhenZero',
      label: 'Hide When Zero',
      defaultValue: true,
    });
  } else if (widget.type === 'sandbox') {
    fields.push({
      kind: 'cycle',
      key: 'style',
      label: 'Display Style',
      options: [
        { value: 'text', display: 'text' },
        { value: 'badge', display: 'badge' },
        { value: 'profile', display: 'profile' },
      ],
      getValue: (w) => w.style ?? 'text',
      setValue: (w, val) => ({ ...w, style: val as string }),
    });
    fields.push({
      kind: 'boolean',
      key: 'showNetwork',
      label: 'Show Network Flag',
      defaultValue: false,
    });
    fields.push({
      kind: 'boolean',
      key: 'showFs',
      label: 'Show FS Mode',
      defaultValue: false,
    });
    fields.push({ kind: 'boolean', key: 'showIcon', label: 'Show Icon', defaultValue: false });
    fields.push({
      kind: 'boolean',
      key: 'hideWhenOff',
      label: 'Hide When Off',
      defaultValue: false,
    });
  } else if (widget.type === 'cycle-mode') {
    fields.push({
      kind: 'cycle',
      key: 'style',
      label: 'Display Style',
      options: [
        { value: 'text', display: 'text' },
        { value: 'badge', display: 'badge' },
      ],
      getValue: (w) => w.style ?? 'text',
      setValue: (w, val) => ({ ...w, style: val as string }),
    });
    fields.push({
      kind: 'boolean',
      key: 'showReviewer',
      label: 'Show Reviewer',
      defaultValue: false,
    });
  } else if (widget.type === 'output-style') {
    fields.push({
      kind: 'boolean',
      key: 'hideDefault',
      label: 'Hide Default Style',
      defaultValue: true,
    });
    fields.push({ kind: 'boolean', key: 'showIcon', label: 'Show Icon', defaultValue: false });
  } else if (widget.type === 'profile') {
    fields.push({
      kind: 'boolean',
      key: 'hideDefault',
      label: 'Hide Default Profile',
      defaultValue: true,
    });
  } else if (widget.type === 'effort') {
    fields.push({
      kind: 'cycle',
      key: 'brackets',
      label: 'Brackets',
      options: [
        { value: 'off', display: 'off' },
        { value: '()', display: '(high)' },
        { value: '[]', display: '[high]' },
        { value: '{}', display: '{high}' },
        { value: '<>', display: '<high>' },
      ],
      getValue: (w) => w.brackets ?? 'off',
      setValue: (w, val) => ({ ...w, brackets: val as WidgetConfig['brackets'] }),
    });
    fields.push({
      kind: 'boolean',
      key: 'levelColors',
      label: 'Level Colors',
      defaultValue: false,
    });
    fields.push({ kind: 'boolean', key: 'showIcon', label: 'Show Icon', defaultValue: true });
  } else if (widget.type === 'skills') {
    fields.push({
      kind: 'cycle',
      key: 'mode',
      label: 'Display Mode',
      options: [
        { value: 'current', display: 'current' },
        { value: 'count', display: 'count' },
        { value: 'list', display: 'list' },
      ],
      getValue: (w) => w.mode ?? 'current',
      setValue: (w, val) => ({ ...w, mode: val as string }),
    });
    fields.push({
      kind: 'boolean',
      key: 'hideWhenEmpty',
      label: 'Hide When Empty',
      defaultValue: false,
    });
    fields.push({ kind: 'boolean', key: 'showIcon', label: 'Show Icon', defaultValue: true });
  } else if (widget.type === 'voice-status') {
    fields.push({
      kind: 'cycle',
      key: 'style',
      label: 'Display Style',
      options: [
        { value: 'icon', display: 'icon' },
        { value: 'icon-text', display: 'icon-text' },
        { value: 'text', display: 'text' },
        { value: 'word', display: 'word' },
      ],
      getValue: (w) => w.style ?? 'icon-text',
      setValue: (w, val) => ({ ...w, style: val as string }),
    });
    fields.push({
      kind: 'boolean',
      key: 'hideWhenOff',
      label: 'Hide When Off',
      defaultValue: false,
    });
  } else if (widget.type === 'remote-control') {
    fields.push({
      kind: 'cycle',
      key: 'style',
      label: 'Display Style',
      options: [
        { value: 'icon', display: 'icon' },
        { value: 'icon-text', display: 'icon-text' },
        { value: 'text', display: 'text' },
        { value: 'word', display: 'word' },
        { value: 'label-check', display: 'label-check' },
        { value: 'label-mark', display: 'label-mark' },
      ],
      getValue: (w) => w.style ?? 'icon-text',
      setValue: (w, val) => ({ ...w, style: val as string }),
    });
    fields.push({
      kind: 'boolean',
      key: 'hideWhenOff',
      label: 'Hide When Off',
      defaultValue: false,
    });
  } else if (widget.type === 'claude-status') {
    fields.push({
      kind: 'boolean',
      key: 'showHistory',
      label: 'Show 48h History',
      defaultValue: false,
    });
    fields.push({
      kind: 'cycle',
      key: 'clickable',
      label: 'Clickable OSC 8',
      options: [
        { value: true, display: 'on' },
        { value: false, display: 'off' },
      ],
      getValue: (w) => w.clickable !== false,
      setValue: (w, val) => ({ ...w, clickable: val as boolean }),
    });
    fields.push({ kind: 'boolean', key: 'showIcon', label: 'Show Icon', defaultValue: true });
  } else if (widget.type === 'thinking') {
    fields.push({
      kind: 'cycle',
      key: 'mode',
      label: 'Trigger Mode',
      options: [
        { value: 'enabled', display: 'enabled' },
        { value: 'active', display: 'active' },
      ],
      getValue: (w) => w.mode ?? 'enabled',
      setValue: (w, val) => ({ ...w, mode: val as string }),
    });
  } else if (widget.type === 'api-duration') {
    fields.push({
      kind: 'boolean',
      key: 'showRatio',
      label: 'Show API Ratio',
      defaultValue: true,
    });
    fields.push({
      kind: 'boolean',
      key: 'hideWhenZero',
      label: 'Hide When Zero',
      defaultValue: false,
    });
  } else if (widget.type === 'session-clock') {
    fields.push({
      kind: 'boolean',
      key: 'hideWhenZero',
      label: 'Hide When Zero',
      defaultValue: false,
    });
  } else if (widget.type === 'turn-count') {
    fields.push({
      kind: 'boolean',
      key: 'showCompactions',
      label: 'Show Compactions',
      defaultValue: true,
    });
    fields.push({
      kind: 'boolean',
      key: 'hideWhenZero',
      label: 'Hide When Zero',
      defaultValue: true,
    });
  } else if (widget.type === 'pr-status') {
    fields.push({ kind: 'boolean', key: 'showDraft', label: 'Show Draft Tag', defaultValue: true });
    fields.push({
      kind: 'boolean',
      key: 'showReview',
      label: 'Show Review State',
      defaultValue: true,
    });
    fields.push({
      kind: 'boolean',
      key: 'showTitle',
      label: 'Show PR/MR Title',
      defaultValue: false,
    });
    fields.push({
      kind: 'cycle',
      key: 'clickable',
      label: 'Clickable OSC 8',
      options: [
        { value: true, display: 'on' },
        { value: false, display: 'off' },
      ],
      getValue: (w) => w.clickable !== false,
      setValue: (w, val) => ({ ...w, clickable: val as boolean }),
    });
    fields.push({ kind: 'boolean', key: 'showIcon', label: 'Show Icon', defaultValue: false });
  } else if (widget.type === 'git-branch') {
    fields.push({
      kind: 'boolean',
      key: 'fishStyle',
      label: 'Fish-Style Abbrev',
      defaultValue: false,
    });
    fields.push({
      kind: 'cycle',
      key: 'clickable',
      label: 'Clickable OSC 8',
      options: [
        { value: false, display: 'off' },
        { value: true, display: 'on' },
      ],
      getValue: (w) => w.clickable === true,
      setValue: (w, val) => ({ ...w, clickable: val as boolean }),
    });
    fields.push({ kind: 'boolean', key: 'showIcon', label: 'Show Icon', defaultValue: true });
  } else if (widget.type === 'git-sha') {
    fields.push({
      kind: 'cycle',
      key: 'length',
      label: 'SHA Length',
      options: [
        { value: 7, display: '7 chars' },
        { value: 8, display: '8 chars' },
        { value: 10, display: '10 chars' },
        { value: 12, display: '12 chars' },
        { value: 'full', display: 'full' },
      ],
      getValue: (w) => w.length ?? 7,
      setValue: (w, val) => ({ ...w, length: val as number | 'full' }),
    });
    fields.push({ kind: 'boolean', key: 'showIcon', label: 'Show Icon', defaultValue: true });
  } else if (widget.type === 'git-worktree') {
    fields.push({
      kind: 'cycle',
      key: 'mode',
      label: 'Display Mode',
      options: [
        { value: 'name', display: 'name' },
        { value: 'mode', display: 'mode' },
        { value: 'branch', display: 'branch' },
        { value: 'original-branch', display: 'original-branch' },
      ],
      getValue: (w) => w.mode ?? 'name',
      setValue: (w, val) => ({ ...w, mode: val as string }),
    });
    fields.push({
      kind: 'boolean',
      key: 'fishStyle',
      label: 'Fish-Style Abbrev',
      defaultValue: false,
    });
  } else if (widget.type === 'git-remote') {
    fields.push({
      kind: 'cycle',
      key: 'format',
      label: 'Repo Format',
      options: [
        { value: 'owner/repo', display: 'owner/repo' },
        { value: 'owner', display: 'owner' },
        { value: 'repo', display: 'repo' },
      ],
      getValue: (w) => w.format ?? 'owner/repo',
      setValue: (w, val) => ({ ...w, format: val as string }),
    });
    fields.push({
      kind: 'boolean',
      key: 'ownerOnlyIfFork',
      label: 'Owner Only If Fork',
      defaultValue: false,
    });
    fields.push({
      kind: 'cycle',
      key: 'clickable',
      label: 'Clickable OSC 8',
      options: [
        { value: true, display: 'on' },
        { value: false, display: 'off' },
      ],
      getValue: (w) => w.clickable !== false,
      setValue: (w, val) => ({ ...w, clickable: val as boolean }),
    });
    fields.push({ kind: 'boolean', key: 'showIcon', label: 'Show Icon', defaultValue: false });
  } else if (widget.type === 'git-changes') {
    fields.push({
      kind: 'cycle',
      key: 'part',
      label: 'Changes Part',
      options: [
        { value: 'all', display: 'all' },
        { value: 'status', display: 'status' },
        { value: 'insertions', display: 'insertions' },
        { value: 'deletions', display: 'deletions' },
        { value: 'staged', display: 'staged' },
        { value: 'unstaged', display: 'unstaged' },
        { value: 'untracked', display: 'untracked' },
        { value: 'conflicts', display: 'conflicts' },
        { value: 'ahead-behind', display: 'ahead-behind' },
      ],
      getValue: (w) => w.part ?? 'all',
      setValue: (w, val) => ({ ...w, part: val as string }),
    });
    fields.push({
      kind: 'boolean',
      key: 'showClean',
      label: 'Show Clean Check',
      defaultValue: false,
    });
    fields.push({
      kind: 'boolean',
      key: 'showDiffStat',
      label: 'Show +ins/-del',
      defaultValue: true,
    });
    fields.push({
      kind: 'boolean',
      key: 'showAheadBehind',
      label: 'Show Ahead/Behind',
      defaultValue: true,
    });
    fields.push({
      kind: 'boolean',
      key: 'showCounts',
      label: 'Show File Counts',
      defaultValue: false,
    });
    fields.push({
      kind: 'cycle',
      key: 'untrackedFiles',
      label: 'Untracked Files',
      options: GIT_UNTRACKED_MODES.map((m) => ({ value: m, display: m })),
      getValue: (w) => w.untrackedFiles ?? 'auto',
      setValue: (w, val) => ({ ...w, untrackedFiles: val as GitUntrackedMode }),
    });
  } else if (widget.type === 'git-ci-status') {
    fields.push({
      kind: 'boolean',
      key: 'hideWhenEmpty',
      label: 'Hide When Empty',
      defaultValue: true,
    });
    fields.push({
      kind: 'cycle',
      key: 'clickable',
      label: 'Clickable OSC 8',
      options: [
        { value: false, display: 'off' },
        { value: true, display: 'on' },
      ],
      getValue: (w) => w.clickable === true,
      setValue: (w, val) => ({ ...w, clickable: val as boolean }),
    });
  } else if (widget.type === 'git-fork') {
    fields.push({
      kind: 'cycle',
      key: 'mode',
      label: 'Display Mode',
      options: [
        { value: 'badge', display: 'badge' },
        { value: 'upstream-owner', display: 'upstream-owner' },
        { value: 'upstream-repo', display: 'upstream-repo' },
        { value: 'upstream-owner/repo', display: 'upstream-owner/repo' },
      ],
      getValue: (w) => w.mode ?? 'badge',
      setValue: (w, val) => ({ ...w, mode: val as string }),
    });
    fields.push({
      kind: 'cycle',
      key: 'clickable',
      label: 'Clickable OSC 8',
      options: [
        { value: true, display: 'on' },
        { value: false, display: 'off' },
      ],
      getValue: (w) => w.clickable !== false,
      setValue: (w, val) => ({ ...w, clickable: val as boolean }),
    });
    fields.push({ kind: 'boolean', key: 'showIcon', label: 'Show Icon', defaultValue: false });
  } else if (widget.type === 'vcs-revision') {
    fields.push({
      kind: 'boolean',
      key: 'showDescription',
      label: 'Show Description',
      defaultValue: false,
    });
    fields.push({
      kind: 'cycle',
      key: 'maxLength',
      label: 'Max Length',
      options: [
        { value: 16, display: '16 cols' },
        { value: 24, display: '24 cols' },
        { value: 32, display: '32 cols' },
        { value: 48, display: '48 cols' },
      ],
      getValue: (w) => w.maxLength ?? 32,
      setValue: (w, val) => ({ ...w, maxLength: val as number }),
    });
    fields.push({ kind: 'boolean', key: 'showIcon', label: 'Show Icon', defaultValue: true });
  } else if (widget.type === 'free-memory') {
    fields.push({
      kind: 'cycle',
      key: 'mode',
      label: 'Display Mode',
      options: [
        { value: 'free', display: 'free' },
        { value: 'used', display: 'used' },
        { value: 'percent', display: 'percent (%)' },
        { value: 'ratio', display: 'ratio (used/total)' },
      ],
      getValue: (w) => w.mode ?? 'free',
      setValue: (w, val) => ({ ...w, mode: val as string }),
    });
    fields.push({ kind: 'boolean', key: 'showIcon', label: 'Show Icon', defaultValue: true });
    fields.push({
      kind: 'cycle',
      key: 'warnAt',
      label: 'Warn Threshold',
      options: [60, 70, 80, 85, 90].map((v) => ({ value: v, display: `${v}%` })),
      getValue: (w) => w.warnAt ?? 80,
      setValue: (w, val) => ({ ...w, warnAt: val as number }),
    });
    fields.push({
      kind: 'cycle',
      key: 'dangerAt',
      label: 'Danger Threshold',
      options: [80, 85, 90, 92, 95].map((v) => ({ value: v, display: `${v}%` })),
      getValue: (w) => w.dangerAt ?? 92,
      setValue: (w, val) => ({ ...w, dangerAt: val as number }),
    });
  } else if (widget.type === 'terminal-width') {
    fields.push({ kind: 'boolean', key: 'showIcon', label: 'Show Icon', defaultValue: false });
  } else if (widget.type === 'account') {
    fields.push({ kind: 'boolean', key: 'showPlan', label: 'Show Plan Tier', defaultValue: true });
    fields.push({ kind: 'boolean', key: 'showEmail', label: 'Show Email', defaultValue: false });
  } else if (widget.type === 'session-cost') {
    fields.push({
      kind: 'cycle',
      key: 'currency',
      label: 'Currency Unit',
      options: COST_CURRENCY_OPTIONS,
      getValue: (w) => w.currency ?? 'USD',
      setValue: (w, val) => ({ ...w, currency: val as CostCurrency }),
    });
    fields.push(EXCHANGE_RATE_FIELD);
    fields.push({
      kind: 'cycle',
      key: 'precision',
      label: 'Decimal Places',
      options: [2, 3, 4].map((v) => ({ value: v, display: `${v} digits` })),
      getValue: (w) => w.precision ?? 2,
      setValue: (w, val) => ({ ...w, precision: val as number }),
    });
    fields.push({
      kind: 'boolean',
      key: 'showSubagent',
      label: 'Show Subagent Cost',
      defaultValue: false,
    });
    fields.push(
      makeCostThresholdField('warnAt', 'Warn Threshold', DEFAULT_SESSION_COST_WARN_USD, widget),
    );
    fields.push(
      makeCostThresholdField(
        'dangerAt',
        'Danger Threshold',
        DEFAULT_SESSION_COST_DANGER_USD,
        widget,
      ),
    );
    fields.push({
      kind: 'boolean',
      key: 'hideWhenZero',
      label: 'Hide When Zero',
      defaultValue: false,
    });
  } else if (widget.type === 'project-cost') {
    fields.push({
      kind: 'cycle',
      key: 'scope',
      label: 'Cost Scope',
      options: [
        { value: 'all', display: 'all (all harnesses)' },
        { value: 'harness', display: 'harness (active only)' },
      ],
      getValue: (w) => w.scope ?? 'all',
      setValue: (w, val) => ({ ...w, scope: val as string }),
    });
    fields.push({
      kind: 'cycle',
      key: 'currency',
      label: 'Currency Unit',
      options: COST_CURRENCY_OPTIONS,
      getValue: (w) => w.currency ?? 'USD',
      setValue: (w, val) => ({ ...w, currency: val as CostCurrency }),
    });
    fields.push(EXCHANGE_RATE_FIELD);
    fields.push({
      kind: 'cycle',
      key: 'precision',
      label: 'Decimal Places',
      options: [2, 3, 4].map((v) => ({ value: v, display: `${v} digits` })),
      getValue: (w) => w.precision ?? 2,
      setValue: (w, val) => ({ ...w, precision: val as number }),
    });
    fields.push({
      kind: 'boolean',
      key: 'showCounts',
      label: 'Show Session Count',
      defaultValue: false,
    });
    fields.push({ kind: 'boolean', key: 'showIcon', label: 'Show Icon', defaultValue: true });
    fields.push(
      makeCostThresholdField('warnAt', 'Warn Threshold', DEFAULT_PROJECT_COST_WARN_USD, widget),
    );
    fields.push(
      makeCostThresholdField(
        'dangerAt',
        'Danger Threshold',
        DEFAULT_PROJECT_COST_DANGER_USD,
        widget,
      ),
    );
    fields.push({
      kind: 'boolean',
      key: 'hideWhenZero',
      label: 'Hide When Zero',
      defaultValue: false,
    });
  }

  // Custom Glyph text input for icon-bearing widgets (empty = default icon).
  if (ICON_BEARING_WIDGET_TYPES.has(widget.type)) {
    fields.push({
      kind: 'text',
      key: 'glyph',
      label: 'Custom Glyph',
      placeholder: '(default)',
    });
  }

  // Common label prefix + Quick Emoji Picker (skipped for `custom-text` which edits `text`,
  // `separator` which returned early above, and `flex-separator` which has no options).
  if (widget.type !== 'custom-text' && widget.type !== 'flex-separator') {
    fields.push({
      kind: 'text',
      key: 'label',
      label: 'Label Prefix',
      placeholder: widget.type === 'tool-confirmation' ? 'CONFIRM' : '(none)',
    });
    fields.push({ kind: 'emoji-strip', targetKey: 'label', label: 'Quick Emojis' });
  }

  if (widget.type !== 'flex-separator') {
    fields.push({ kind: 'boolean', key: 'rawValue', label: 'Raw Value', defaultValue: false });
    fields.push({
      kind: 'cycle',
      key: 'merge',
      label: 'Merge Mode',
      options: MERGE_MODES.map((m) => ({ value: m, display: m })),
      getValue: (w) => normalizeMergeMode(w.merge),
      setValue: (w, val) => {
        const mode = val as MergeMode;
        const next = { ...w };
        if (mode === 'off') {
          delete next.merge;
        } else {
          next.merge = mode;
        }
        return next;
      },
    });
    if (NUMERIC_WIDGET_TYPES.has(widget.type)) {
      fields.push({
        kind: 'cycle',
        key: 'numberFormat.style',
        label: 'Number Style',
        options: NUMBER_STYLE_OPTIONS,
        getValue: (w) => w.numberFormat?.style,
        setValue: (w, val) => setNumberFormatField(w, { style: val as NumberStyle | undefined }),
      });
      fields.push({
        kind: 'cycle',
        key: 'numberFormat.decimals',
        label: 'Number Decimals',
        options: NUMBER_DECIMALS_OPTIONS,
        getValue: (w) => w.numberFormat?.decimals,
        setValue: (w, val) => setNumberFormatField(w, { decimals: val as number | undefined }),
      });
    }
    if (widget.type !== 'session-name' && widget.type !== 'vcs-revision') {
      fields.push({
        kind: 'cycle',
        key: 'maxLength',
        label: 'Max Length',
        options: COMMON_MAX_LENGTH_OPTIONS,
        getValue: (w) => w.maxLength,
        setValue: (w, val) => setOptionalField(w, 'maxLength', val as number | undefined),
      });
    }
    const defaultPriority = WIDGET_REGISTRY[widget.type]?.defaultPriority ?? 50;
    fields.push({
      kind: 'cycle',
      key: 'priority',
      label: 'Truncate Priority',
      options: [
        { value: undefined, display: `default (${defaultPriority})` },
        ...PRIORITY_PRESETS.map((p) => ({ value: p, display: String(p) })),
      ],
      getValue: (w) => w.priority,
      setValue: (w, val) => setOptionalField(w, 'priority', val as number | undefined),
    });
    fields.push({
      kind: 'boolean',
      key: 'excludeFromAutoAlign',
      label: 'Exclude Auto-Align',
      defaultValue: false,
    });
  }

  return fields;
}

export function WidgetConfigModal({
  widget,
  widgetNumber,
  width = 76,
  compact = false,
  layout,
  isActive = true,
  onChange,
  onSave,
  onCancel,
}: WidgetConfigModalProps): React.ReactElement {
  const [draft, setDraft] = useState<WidgetConfig>(() => structuredClone(widget));
  const draftRef = useRef<WidgetConfig>(draft);
  draftRef.current = draft;

  const [fieldIndex, setFieldIndex] = useState(0);
  const [emojiIndex, setEmojiIndex] = useState(0);
  const [rawTextBuffers, setRawTextBuffers] = useState<Record<string, string>>({});
  const tokens = resolveLayoutTokens(layout, width, compact);

  useAcquireInputLock(isActive);

  // Apply edits synchronously to ref + state and propagate via `onChange` so the live
  // `StatusLinePreview` updates immediately and `Ctrl+S` never saves a stale config.
  const applyDraftUpdate = (updater: (prev: WidgetConfig) => WidgetConfig) => {
    const next = updater(draftRef.current);
    draftRef.current = next;
    setDraft(next);
    onChange?.(next);
  };

  const fields = useMemo(() => buildFieldsForWidget(draft), [draft]);
  const safeIdx = fields.length === 0 ? 0 : Math.min(fieldIndex, fields.length - 1);
  const activeField = fields[safeIdx];

  useSafeInput(
    (input, key) => {
      // Esc commits and closes (matches ccstatusline ergonomics & existing TUI key hints).
      if (key.escape) {
        onSave(draftRef.current);
        return;
      }

      if (fields.length === 0) {
        if (key.return) {
          onCancel();
        }
        return;
      }

      if (key.upArrow) {
        setFieldIndex((prev) => {
          const clamped = Math.min(prev, fields.length - 1);
          return clamped > 0 ? clamped - 1 : fields.length - 1;
        });
        return;
      }
      if (key.downArrow) {
        setFieldIndex((prev) => {
          const clamped = Math.min(prev, fields.length - 1);
          return (clamped + 1) % fields.length;
        });
        return;
      }

      if (!activeField) {
        return;
      }

      if (activeField.kind === 'emoji-strip') {
        if (key.leftArrow) {
          setEmojiIndex((prev) => (prev > 0 ? prev - 1 : QUICK_EMOJIS.length - 1));
          return;
        }
        if (key.rightArrow) {
          setEmojiIndex((prev) => (prev + 1) % QUICK_EMOJIS.length);
          return;
        }
        if (key.return || input === ' ') {
          const picked = QUICK_EMOJIS[emojiIndex];
          applyDraftUpdate((prev) => {
            const current = (prev[activeField.targetKey] as string | undefined) ?? '';
            const nextVal = current ? `${current}${picked}` : picked;
            return { ...prev, [activeField.targetKey]: nextVal };
          });
        }
        return;
      }

      if (activeField.kind === 'boolean') {
        if (key.leftArrow || key.rightArrow || key.return || input === ' ') {
          applyDraftUpdate((prev) => {
            const rawCurrent = prev[activeField.key];
            const current =
              rawCurrent === undefined ? activeField.defaultValue : Boolean(rawCurrent);
            return { ...prev, [activeField.key]: !current };
          });
        }
        return;
      }

      if (activeField.kind === 'cycle') {
        if (key.leftArrow || key.rightArrow || key.return || input === ' ') {
          const dir = key.leftArrow ? -1 : 1;
          applyDraftUpdate((prev) => {
            const current = activeField.getValue(prev);
            const curIdx = activeField.options.findIndex((o) => o.value === current);
            const baseIdx = curIdx >= 0 ? curIdx : 0;
            const nextIdx =
              (baseIdx + dir + activeField.options.length) % activeField.options.length;
            return activeField.setValue(prev, activeField.options[nextIdx].value);
          });
        }
        return;
      }

      if (activeField.kind === 'text') {
        if (key.return) {
          setFieldIndex((prev) => (Math.min(prev, fields.length - 1) + 1) % fields.length);
          return;
        }
        if (isBackspaceKey(input, key)) {
          if (activeField.getValue && activeField.setValue) {
            const current =
              rawTextBuffers[activeField.key] ?? activeField.getValue(draftRef.current);
            const nextRaw = removeLastGrapheme(current);
            setRawTextBuffers((prev) => ({ ...prev, [activeField.key]: nextRaw }));
            applyDraftUpdate((prev) => activeField.setValue!(prev, nextRaw));
          } else {
            applyDraftUpdate((prev) => {
              const current = (prev[activeField.key as StringTextWidgetKey] ?? '') as string;
              const nextVal = removeLastGrapheme(current);
              return setOptionalField(
                prev,
                activeField.key as StringTextWidgetKey,
                nextVal || undefined,
              );
            });
          }
          return;
        }
        if (isPrintableInput(input, key)) {
          if (activeField.getValue && activeField.setValue) {
            const current =
              rawTextBuffers[activeField.key] ?? activeField.getValue(draftRef.current);
            const nextRaw = current + input;
            setRawTextBuffers((prev) => ({ ...prev, [activeField.key]: nextRaw }));
            applyDraftUpdate((prev) => activeField.setValue!(prev, nextRaw));
          } else {
            applyDraftUpdate((prev) => {
              const current = (prev[activeField.key as StringTextWidgetKey] ?? '') as string;
              return { ...prev, [activeField.key]: current + input };
            });
          }
        }
      }
    },
    { isActive, allowWhenLocked: true },
  );

  const labelTextWidth = computeColumnWidth(
    fields.map((f) => f.label),
    20,
    1,
  );
  const labelColWidth = labelTextWidth + 1;

  // Estimate extra wrapped rows consumed by `EmojiPickerStrip` on standard/narrow terminals so
  // tall forms (e.g. 14-field rate-limit-5h) never clip under StatusLinePreview.
  const hasEmojiStrip = fields.some((f) => f.kind === 'emoji-strip');
  const emojiStripPlainWidth = useMemo(
    () => displayWidth(QUICK_EMOJIS.map((e) => `[${e}]`).join(' ')),
    [],
  );
  const emojiAvailWidth = Math.max(12, width - 2 - labelColWidth - 2);
  const emojiExtraRows = hasEmojiStrip
    ? Math.max(0, Math.ceil(emojiStripPlainWidth / emojiAvailWidth) - 1)
    : 0;

  const previewCardRows = estimatePreviewCardRows(tokens);
  const chromeRows =
    2 * tokens.pagePaddingY +
    previewCardRows +
    tokens.sectionGap +
    (1 + tokens.headerMarginBottom) +
    (2 + tokens.sectionGap);
  const availFieldRows = Math.max(4, tokens.terminalRows - chromeRows);
  const heightWithGap =
    fields.length + Math.max(0, fields.length - 1) * tokens.rowGap + emojiExtraRows;
  const effectiveRowGap =
    tokens.rowGap > 0 && (heightWithGap <= availFieldRows || tokens.terminalRows >= 40)
      ? tokens.rowGap
      : 0;

  let startFieldIdx = 0;
  let visibleFields = fields;
  let aboveCount = 0;
  let belowCount = 0;
  const totalNeededRows =
    fields.length + Math.max(0, fields.length - 1) * effectiveRowGap + emojiExtraRows;
  if (totalNeededRows > availFieldRows) {
    const budget = Math.max(3, availFieldRows - 2 - emojiExtraRows);
    const windowSize =
      effectiveRowGap > 0
        ? Math.max(3, Math.floor((budget + effectiveRowGap) / (1 + effectiveRowGap)))
        : budget;
    const win = computeVirtualWindow(fields.length, safeIdx, windowSize);
    startFieldIdx = win.startIdx;
    visibleFields = fields.slice(win.startIdx, win.endIdx);
    aboveCount = win.aboveCount;
    belowCount = win.belowCount;
  }

  return (
    <Box flexDirection="column" marginTop={tokens.sectionGap}>
      <Box marginBottom={tokens.headerMarginBottom}>
        <Text bold color={TUI_COLORS.accent}>
          🔧 Configure Widget: {draft.type} (#{widgetNumber})
        </Text>
      </Box>

      <Box flexDirection="column">
        {fields.length === 0 ? (
          <Text color={TUI_COLORS.muted}>
            {'  '}This widget has no configurable options. Press Esc or Enter to go back.
          </Text>
        ) : null}

        {aboveCount > 0 ? <Text color={TUI_COLORS.muted}> ▲ {aboveCount} more above</Text> : null}

        {visibleFields.map((field, offset) => {
          const idx = startFieldIdx + offset;
          const isFocused = idx === safeIdx;
          const prefix = isFocused ? '❯ ' : '  ';
          const labelWithColon = `${padRight(field.label, labelTextWidth)}:`;
          const rowMarginTop = offset === 0 ? 0 : effectiveRowGap;

          if (field.kind === 'text') {
            const rawVal =
              field.getValue !== undefined
                ? (rawTextBuffers[field.key] ?? field.getValue(draft))
                : ((draft[field.key as StringTextWidgetKey] as string | undefined) ?? '');
            return (
              <AlignedRow
                key={`${field.key}-${idx}`}
                prefix={prefix}
                prefixColor={isFocused ? TUI_COLORS.selected : undefined}
                prefixBold={isFocused}
                marginTop={rowMarginTop}
                columnGap={2}
                columns={[
                  {
                    text: labelWithColon,
                    width: labelColWidth,
                    color: isFocused ? TUI_COLORS.selected : undefined,
                    bold: isFocused,
                  },
                  rawVal
                    ? {
                        text: `${rawVal}${isFocused ? '_' : ''}`,
                        color: isFocused ? TUI_COLORS.selected : undefined,
                        bold: isFocused,
                      }
                    : {
                        text: isFocused ? '_' : (field.placeholder ?? '(empty)'),
                        color: TUI_COLORS.muted,
                      },
                ]}
              />
            );
          }

          if (field.kind === 'emoji-strip') {
            return (
              <Box key={`emoji-${idx}`} flexDirection="row" marginTop={rowMarginTop}>
                <Box flexShrink={0}>
                  <Text color={isFocused ? TUI_COLORS.selected : undefined} bold={isFocused}>
                    {prefix}
                    {labelWithColon}
                    {'  '}
                  </Text>
                </Box>
                <EmojiPickerStrip selectedIndex={emojiIndex} focused={isFocused} />
              </Box>
            );
          }

          if (field.kind === 'boolean') {
            const rawVal = draft[field.key];
            const val = rawVal === undefined ? field.defaultValue : Boolean(rawVal);
            return (
              <AlignedRow
                key={`${field.key}-${idx}`}
                prefix={prefix}
                prefixColor={isFocused ? TUI_COLORS.selected : undefined}
                prefixBold={isFocused}
                marginTop={rowMarginTop}
                columnGap={2}
                columns={[
                  {
                    text: labelWithColon,
                    width: labelColWidth,
                    color: isFocused ? TUI_COLORS.selected : undefined,
                    bold: isFocused,
                  },
                  {
                    text: `[${val ? 'ON' : 'OFF'}]`,
                    color: val ? TUI_COLORS.success : TUI_COLORS.muted,
                    bold: isFocused,
                  },
                ]}
              />
            );
          }

          const current = field.getValue(draft);
          const opt = field.options.find((o) => o.value === current);
          return (
            <AlignedRow
              key={`${field.key}-${idx}`}
              prefix={prefix}
              prefixColor={isFocused ? TUI_COLORS.selected : undefined}
              prefixBold={isFocused}
              marginTop={rowMarginTop}
              columnGap={2}
              columns={[
                {
                  text: labelWithColon,
                  width: labelColWidth,
                  color: isFocused ? TUI_COLORS.selected : undefined,
                  bold: isFocused,
                },
                {
                  text: formatCycleValue(opt?.display ?? String(current)),
                  color: isFocused ? TUI_COLORS.selected : undefined,
                  bold: isFocused,
                },
              ]}
            />
          );
        })}

        {belowCount > 0 ? <Text color={TUI_COLORS.muted}> ▼ {belowCount} more below</Text> : null}
      </Box>

      <KeyHintBar
        hints="↑↓ Field · ←→ Change / Pick Emoji · Type to Edit · Enter Next/Toggle · Esc Save & Done"
        width={width}
        compact={tokens.compact}
        layout={tokens}
      />
    </Box>
  );
}
