import { z } from 'zod';
import { ICON_STYLES, POWERLINE_STYLES, THEME_IDS } from '../render/themes.js';

export const WIDGET_TYPES = [
  // Harness
  'harness',
  // Model & Context
  'model',
  'context-percentage',
  'context-usable',
  'context-length',
  'context-bar',
  'context-window',
  'exceeds-200k',
  'compaction-count',
  // Tokens, Speed & Cache
  'tokens-input',
  'tokens-output',
  'tokens-cached',
  'tokens-total',
  'token-speed',
  'cache-rate',
  'cache-timer',
  'cache-io',
  'cache-misses',
  'last-cache-miss',
  // Cost & Quota
  'session-cost',
  'project-cost',
  'cost-rate',
  'lines-changed',
  'rate-limit-5h',
  'rate-limit-weekly',
  'spend-limit',
  'model-quota',
  'quota-timer',
  'banked-resets',
  'ai-credits',
  // Session & Agent
  'session-clock',
  'api-duration',
  'turn-timer',
  'turn-count',
  'session-name',
  'session-id',
  'agent-state',
  'active-agent',
  'subagents',
  'artifacts',
  'background-tasks',
  'pending-input',
  'sandbox',
  'cycle-mode',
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
  // Workspace & Git
  'cwd',
  'added-dirs',
  'git-root-dir',
  'git-branch',
  'git-changes',
  'git-sha',
  'git-worktree',
  'git-remote',
  'pr-status',
  'git-ci-status',
  'git-fork',
  'vcs-revision',
  // System & Custom
  'free-memory',
  'terminal-width',
  'separator',
  'flex-separator',
  'custom-text',
  'custom-command',
  'link',
] as const;

export const WidgetTypeSchema = z.enum(WIDGET_TYPES);
export type WidgetType = z.infer<typeof WidgetTypeSchema>;

export const ThemeIdSchema = z.enum(THEME_IDS);
export const IconStyleSchema = z.enum(ICON_STYLES);
export const PowerlineStyleSchema = z.enum(POWERLINE_STYLES);

export const COLOR_LEVELS = ['none', '16', '256', 'truecolor'] as const;
export const ColorLevelSchema = z.enum(COLOR_LEVELS);
export type ColorLevel = z.infer<typeof ColorLevelSchema>;

export const FLEX_MODES = ['full', 'full-minus-40', 'full-until-compact'] as const;
export const FlexModeSchema = z.enum(FLEX_MODES);
export type FlexMode = z.infer<typeof FlexModeSchema>;

export const TRUNCATE_MODES = ['smart', 'ellipsis', 'drop', 'none'] as const;
export const TruncateModeSchema = z.enum(TRUNCATE_MODES);
export type TruncateMode = z.infer<typeof TruncateModeSchema>;

export const MERGE_MODES = ['off', 'merge', 'merge-no-pad'] as const;
export const MergeModeSchema = z.enum(MERGE_MODES);
export type MergeMode = z.infer<typeof MergeModeSchema>;

export const NUMBER_STYLES = ['precise', 'compact', 'whole'] as const;
export const NumberStyleSchema = z.enum(NUMBER_STYLES);
export type NumberStyle = z.infer<typeof NumberStyleSchema>;

export const NUMBER_FORMAT_KINDS = ['token', 'speed', 'percent', 'memory', 'cost'] as const;
export type NumberFormatKind = (typeof NUMBER_FORMAT_KINDS)[number];

export const COST_CURRENCIES = ['USD', 'CNY'] as const;
export const CostCurrencySchema = z.enum(COST_CURRENCIES);
export type CostCurrency = z.infer<typeof CostCurrencySchema>;

export const NumberFormatSchema = z.object({
  style: NumberStyleSchema.optional(),
  decimals: z.number().int().min(0).max(6).optional(),
});
export type NumberFormat = z.infer<typeof NumberFormatSchema>;

export const GlobalNumberFormatSchema = z.object({
  token: NumberFormatSchema.optional(),
  speed: NumberFormatSchema.optional(),
  percent: NumberFormatSchema.optional(),
  memory: NumberFormatSchema.optional(),
  cost: NumberFormatSchema.optional(),
});
export type GlobalNumberFormat = z.infer<typeof GlobalNumberFormatSchema>;

export const PADDING_SIDES = ['both', 'left', 'right'] as const;
export const PaddingSideSchema = z.enum(PADDING_SIDES);
export type PaddingSide = z.infer<typeof PaddingSideSchema>;

export const CacheSettingsSchema = z.object({
  gitTtlSeconds: z.number().min(0).max(86400).optional(),
  customCommandTtlSeconds: z.number().min(0).max(86400).optional(),
  terminalWidthTtlSeconds: z.number().min(0).max(86400).optional(),
});
export type CacheSettings = z.infer<typeof CacheSettingsSchema>;

export const UPDATE_MODES = ['notify', 'auto', 'off'] as const;
export const UpdateModeSchema = z.enum(UPDATE_MODES);
export type UpdateMode = z.infer<typeof UpdateModeSchema>;

export const UPDATE_CHANNELS = ['latest', 'beta', 'next'] as const;
export const UpdateChannelSchema = z.enum(UPDATE_CHANNELS);
export type UpdateChannel = z.infer<typeof UpdateChannelSchema>;

export const UpdateSettingsSchema = z.object({
  mode: UpdateModeSchema.optional(),
  checkIntervalHours: z.number().int().min(1).max(720).optional(),
  channel: UpdateChannelSchema.optional(),
});
export type UpdateSettings = z.infer<typeof UpdateSettingsSchema>;

export interface ResolvedUpdateSettings {
  mode: UpdateMode;
  checkIntervalHours: number;
  channel: UpdateChannel;
}

export const DEFAULT_UPDATE_SETTINGS: ResolvedUpdateSettings = {
  mode: 'notify',
  checkIntervalHours: 24,
  channel: 'latest',
};

export function resolveUpdateSettings(update?: UpdateSettings): ResolvedUpdateSettings {
  return {
    mode: update?.mode ?? DEFAULT_UPDATE_SETTINGS.mode,
    checkIntervalHours: update?.checkIntervalHours ?? DEFAULT_UPDATE_SETTINGS.checkIntervalHours,
    channel: update?.channel ?? DEFAULT_UPDATE_SETTINGS.channel,
  };
}

export const DimModeSchema = z.union([z.boolean(), z.literal('parens')]);
export type DimMode = z.infer<typeof DimModeSchema>;

export const GIT_UNTRACKED_MODES = ['auto', 'normal', 'no'] as const;
export const GitUntrackedModeSchema = z.enum(GIT_UNTRACKED_MODES);
export type GitUntrackedMode = z.infer<typeof GitUntrackedModeSchema>;

export const WidgetConfigSchema = z.looseObject({
  id: z.string().min(1),
  type: WidgetTypeSchema,
  // Common styling & display controls
  fg: z.string().optional(),
  bg: z.string().optional(),
  bold: z.boolean().optional(),
  dim: DimModeSchema.optional(),
  rawValue: z.boolean().optional(),
  label: z.string().optional(),
  glyph: z.string().optional(),
  merge: z.union([z.boolean(), MergeModeSchema]).optional(),
  excludeFromAutoAlign: z.boolean().optional(),
  numberFormat: NumberFormatSchema.optional(),
  priority: z.number().int().min(0).max(100).optional(),
  maxLength: z.number().int().positive().optional(),
  // Widget-specific options
  style: z.string().optional(),
  format: z.string().optional(),
  mode: z.string().optional(),
  metric: z.string().optional(),
  direction: z.string().optional(),
  bucket: z.string().optional(),
  window: z.string().optional(),
  part: z.string().optional(),
  basis: z.string().optional(),
  brackets: z.enum(['off', '()', '[]', '{}', '<>']).optional(),
  levelColors: z.union([z.boolean(), z.record(z.string(), z.string())]).optional(),
  url: z.string().optional(),
  timezone: z.string().optional(),
  locale: z.string().optional(),
  timeFormat: z.enum(['12h', '24h']).optional(),
  measurement: z.enum(['decode', 'api', 'wall']).optional(),
  showEstimate: z.boolean().optional(),
  windowSeconds: z.number().int().min(0).max(3600).optional(),
  segments: z.number().int().positive().max(20).optional(),
  length: z.union([z.number().int().positive().max(64), z.literal('full')]).optional(),
  fallbackTtl: z.number().int().positive().max(86400).optional(),
  fishStyle: z.boolean().optional(),
  invertFill: z.boolean().optional(),
  width: z.number().int().positive().max(100).optional(),
  warnAt: z.number().min(0).max(1_000_000).optional(),
  dangerAt: z.number().min(0).max(1_000_000).optional(),
  threshold: z.number().min(1).max(100).optional(),
  showReasoning: z.boolean().optional(),
  showReset: z.boolean().optional(),
  showMax: z.boolean().optional(),
  showPercentage: z.boolean().optional(),
  showIcon: z.boolean().optional(),
  showBar: z.boolean().optional(),
  showAheadBehind: z.boolean().optional(),
  showDiffStat: z.boolean().optional(),
  showCounts: z.boolean().optional(),
  showPlan: z.boolean().optional(),
  showEmail: z.boolean().optional(),
  showPace: z.boolean().optional(),
  showTtl: z.boolean().optional(),
  showMisses: z.boolean().optional(),
  showForecast: z.boolean().optional(),
  showRoles: z.boolean().optional(),
  showRatio: z.boolean().optional(),
  showSubagent: z.boolean().optional(),
  showRecacheCost: z.boolean().optional(),
  showCompactions: z.boolean().optional(),
  showDraft: z.boolean().optional(),
  showReview: z.boolean().optional(),
  showExpiry: z.boolean().optional(),
  showTimeCursor: z.boolean().optional(),
  showLimitEta: z.boolean().optional(),
  showTitle: z.boolean().optional(),
  showNetwork: z.boolean().optional(),
  showFs: z.boolean().optional(),
  showReviewer: z.boolean().optional(),
  showShare: z.boolean().optional(),
  showTriggers: z.boolean().optional(),
  showReclaimed: z.boolean().optional(),
  showDescription: z.boolean().optional(),
  showHistory: z.boolean().optional(),
  showDate: z.boolean().optional(),
  showClean: z.boolean().optional(),
  untrackedFiles: GitUntrackedModeSchema.optional(),
  hoursOnly: z.boolean().optional(),
  ownerOnlyIfFork: z.boolean().optional(),
  hideWhenZero: z.boolean().optional(),
  hideWhenOff: z.boolean().optional(),
  hideWhenEmpty: z.boolean().optional(),
  hideDefault: z.boolean().optional(),
  hideStates: z.array(z.string()).optional(),
  lowThreshold: z.number().min(0).optional(),
  scope: z.string().optional(),
  precision: z.number().int().min(0).max(6).optional(),
  currency: CostCurrencySchema.optional(),
  exchangeRate: z.number().positive().max(10000).optional(),
  clickable: z.union([z.boolean(), z.enum(['file', 'vscode', 'cursor', 'zed'])]).optional(),
  character: z.string().optional(),
  text: z.string().optional(),
  command: z.string().optional(),
  timeoutMs: z.number().int().positive().max(10000).optional(),
  preserveColors: z.boolean().optional(),
  maxWidth: z.number().int().positive().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

export type WidgetConfig = z.infer<typeof WidgetConfigSchema>;

export const LineConfigSchema = z.array(WidgetConfigSchema);
export type LineConfig = z.infer<typeof LineConfigSchema>;

export const PowerlineConfigSchema = z.object({
  enabled: z.boolean().default(true),
  style: PowerlineStyleSchema.default('arrow'),
  startCap: z.string().default('\uE0B2'),
  endCap: z.string().default('\uE0B0'),
  autoAlign: z.boolean().default(false),
  continueThemeAcrossLines: z.boolean().default(false),
});

export type PowerlineConfig = z.infer<typeof PowerlineConfigSchema>;

export const CodexRenderOptionsSchema = z.object({
  mode: z.enum(['mcp', 'legacy']).default('mcp'),
  maxItems: z.number().int().min(1).max(20).optional(),
  compact: z.boolean().default(false),
});

export type CodexRenderOptions = z.infer<typeof CodexRenderOptionsSchema>;

export const PowerlineOverrideSchema = z.object({
  enabled: z.boolean().optional(),
  style: PowerlineStyleSchema.optional(),
  startCap: z.string().optional(),
  endCap: z.string().optional(),
  autoAlign: z.boolean().optional(),
  continueThemeAcrossLines: z.boolean().optional(),
});

export const CodexRenderOverrideSchema = z.object({
  mode: z.enum(['mcp', 'legacy']).optional(),
  maxItems: z.number().int().min(1).max(20).optional(),
  compact: z.boolean().optional(),
});

export const HarnessOverrideSchema = z.object({
  theme: ThemeIdSchema.optional(),
  colorLevel: ColorLevelSchema.optional(),
  iconStyle: IconStyleSchema.optional(),
  defaultSeparator: z.string().optional(),
  defaultPadding: z.string().optional(),
  defaultPaddingSide: PaddingSideSchema.optional(),
  flexMode: FlexModeSchema.optional(),
  truncateMode: TruncateModeSchema.optional(),
  globalBold: z.boolean().optional(),
  globalFg: z.string().optional(),
  globalBg: z.string().optional(),
  minimalistMode: z.boolean().optional(),
  inheritSeparatorColors: z.boolean().optional(),
  numberFormat: GlobalNumberFormatSchema.optional(),
  cache: CacheSettingsSchema.optional(),
  maxLines: z.number().int().min(1).max(10).optional(),
  powerline: PowerlineOverrideSchema.optional(),
  codex: CodexRenderOverrideSchema.optional(),
  lines: z.array(LineConfigSchema).optional(),
});

export type HarnessOverrideConfig = z.infer<typeof HarnessOverrideSchema>;

export const HarnessOverridesMapSchema = z.object({
  claude: HarnessOverrideSchema.optional(),
  agy: HarnessOverrideSchema.optional(),
  grok: HarnessOverrideSchema.optional(),
  codex: HarnessOverrideSchema.optional(),
  pi: HarnessOverrideSchema.optional(),
  generic: HarnessOverrideSchema.optional(),
});

export type HarnessOverridesMap = z.infer<typeof HarnessOverridesMapSchema>;

export const StatuslineConfigSchema = z.object({
  version: z.literal(1).default(1),
  theme: ThemeIdSchema.default('catppuccin-mocha'),
  colorLevel: ColorLevelSchema.default('truecolor'),
  iconStyle: IconStyleSchema.default('emoji+nerd'),
  defaultSeparator: z.string().default(' │ '),
  defaultPadding: z.string().default(' '),
  defaultPaddingSide: PaddingSideSchema.optional(),
  flexMode: FlexModeSchema.default('full-until-compact'),
  truncateMode: TruncateModeSchema.default('smart'),
  globalBold: z.boolean().default(false),
  globalFg: z.string().optional(),
  globalBg: z.string().optional(),
  minimalistMode: z.boolean().optional(),
  inheritSeparatorColors: z.boolean().optional(),
  numberFormat: GlobalNumberFormatSchema.optional(),
  cache: CacheSettingsSchema.optional(),
  update: UpdateSettingsSchema.optional(),
  maxLines: z.number().int().min(1).max(10).optional(),
  powerline: PowerlineConfigSchema.default({
    enabled: true,
    style: 'arrow',
    startCap: '\uE0B2',
    endCap: '\uE0B0',
    autoAlign: false,
    continueThemeAcrossLines: false,
  }),
  codex: CodexRenderOptionsSchema.optional(),
  lines: z.array(LineConfigSchema).default([]),
  overrides: HarnessOverridesMapSchema.default({}),
});

export type StatuslineConfig = z.infer<typeof StatuslineConfigSchema>;

/**
 * Convert named colorLevel into numeric terminal capability level (0..3).
 */
export function colorLevelToNumber(level: ColorLevel): 0 | 1 | 2 | 3 {
  switch (level) {
    case 'none':
      return 0;
    case '16':
      return 1;
    case '256':
      return 2;
    case 'truecolor':
      return 3;
  }
}

/**
 * Convert numeric colorLevel (0..3) into named ColorLevel.
 */
export function numberToColorLevel(level: number): ColorLevel {
  if (level <= 0) return 'none';
  if (level === 1) return '16';
  if (level === 2) return '256';
  return 'truecolor';
}

/**
 * Normalize legacy boolean or string widget `merge` setting into a canonical `MergeMode`.
 */
export function normalizeMergeMode(merge: WidgetConfig['merge']): MergeMode {
  if (merge === true || merge === 'merge') {
    return 'merge';
  }
  if (merge === 'merge-no-pad') {
    return 'merge-no-pad';
  }
  return 'off';
}
