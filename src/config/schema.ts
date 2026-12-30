import { z } from 'zod';
import { ICON_STYLES, POWERLINE_STYLES, THEME_IDS } from '../render/themes.js';
import {
  COLOR_LEVELS,
  COST_CURRENCIES,
  FLEX_MODES,
  GIT_UNTRACKED_MODES,
  MERGE_MODES,
  NUMBER_STYLES,
  PADDING_SIDES,
  TRUNCATE_MODES,
  UPDATE_CHANNELS,
  UPDATE_MODES,
  WIDGET_TYPES,
} from './constants.js';

export {
  COLOR_LEVELS,
  COST_CURRENCIES,
  DEFAULT_UPDATE_SETTINGS,
  FLEX_MODES,
  GIT_UNTRACKED_MODES,
  MERGE_MODES,
  NUMBER_FORMAT_KINDS,
  NUMBER_STYLES,
  PADDING_SIDES,
  TRUNCATE_MODES,
  UPDATE_CHANNELS,
  UPDATE_MODES,
  WIDGET_TYPES,
  colorLevelToNumber,
  normalizeMergeMode,
  numberToColorLevel,
  resolveUpdateSettings,
  type ColorLevel,
  type CostCurrency,
  type DimMode,
  type FlexMode,
  type GitUntrackedMode,
  type MergeMode,
  type NumberFormatKind,
  type NumberStyle,
  type PaddingSide,
  type ResolvedUpdateSettings,
  type TruncateMode,
  type UpdateChannel,
  type UpdateMode,
  type WidgetType,
} from './constants.js';

export const WidgetTypeSchema = z.enum(WIDGET_TYPES);

export const ThemeIdSchema = z.enum(THEME_IDS);
export const IconStyleSchema = z.enum(ICON_STYLES);
export const PowerlineStyleSchema = z.enum(POWERLINE_STYLES);

export const ColorLevelSchema = z.enum(COLOR_LEVELS);

export const FlexModeSchema = z.enum(FLEX_MODES);

export const TruncateModeSchema = z.enum(TRUNCATE_MODES);

export const MergeModeSchema = z.enum(MERGE_MODES);

export const NumberStyleSchema = z.enum(NUMBER_STYLES);

export const CostCurrencySchema = z.enum(COST_CURRENCIES);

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

export const PaddingSideSchema = z.enum(PADDING_SIDES);

export const CacheSettingsSchema = z.object({
  gitTtlSeconds: z.number().min(0).max(86400).optional(),
  customCommandTtlSeconds: z.number().min(0).max(86400).optional(),
  terminalWidthTtlSeconds: z.number().min(0).max(86400).optional(),
});
export type CacheSettings = z.infer<typeof CacheSettingsSchema>;

export const UpdateModeSchema = z.enum(UPDATE_MODES);

export const UpdateChannelSchema = z.enum(UPDATE_CHANNELS);

export const UpdateSettingsSchema = z.object({
  mode: UpdateModeSchema.optional(),
  checkIntervalHours: z.number().int().min(1).max(720).optional(),
  channel: UpdateChannelSchema.optional(),
});
export type UpdateSettings = z.infer<typeof UpdateSettingsSchema>;

export const DimModeSchema = z.union([z.boolean(), z.literal('parens')]);

export const GitUntrackedModeSchema = z.enum(GIT_UNTRACKED_MODES);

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
