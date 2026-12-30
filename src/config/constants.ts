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

export type WidgetType = (typeof WIDGET_TYPES)[number];

export const COLOR_LEVELS = ['none', '16', '256', 'truecolor'] as const;
export type ColorLevel = (typeof COLOR_LEVELS)[number];

export const FLEX_MODES = ['full', 'full-minus-40', 'full-until-compact'] as const;
export type FlexMode = (typeof FLEX_MODES)[number];

export const TRUNCATE_MODES = ['smart', 'ellipsis', 'drop', 'none'] as const;
export type TruncateMode = (typeof TRUNCATE_MODES)[number];

export const MERGE_MODES = ['off', 'merge', 'merge-no-pad'] as const;
export type MergeMode = (typeof MERGE_MODES)[number];

export const NUMBER_STYLES = ['precise', 'compact', 'whole'] as const;
export type NumberStyle = (typeof NUMBER_STYLES)[number];

export const NUMBER_FORMAT_KINDS = ['token', 'speed', 'percent', 'memory', 'cost'] as const;
export type NumberFormatKind = (typeof NUMBER_FORMAT_KINDS)[number];

export const COST_CURRENCIES = ['USD', 'CNY'] as const;
export type CostCurrency = (typeof COST_CURRENCIES)[number];

export const PADDING_SIDES = ['both', 'left', 'right'] as const;
export type PaddingSide = (typeof PADDING_SIDES)[number];

export const UPDATE_MODES = ['notify', 'auto', 'off'] as const;
export type UpdateMode = (typeof UPDATE_MODES)[number];

export const UPDATE_CHANNELS = ['latest', 'beta', 'next'] as const;
export type UpdateChannel = (typeof UPDATE_CHANNELS)[number];

export interface UpdateSettings {
  mode?: UpdateMode;
  checkIntervalHours?: number;
  channel?: UpdateChannel;
}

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

export type DimMode = boolean | 'parens';

export const GIT_UNTRACKED_MODES = ['auto', 'normal', 'no'] as const;
export type GitUntrackedMode = (typeof GIT_UNTRACKED_MODES)[number];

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
export function normalizeMergeMode(merge: boolean | MergeMode | undefined): MergeMode {
  if (merge === true || merge === 'merge') {
    return 'merge';
  }
  if (merge === 'merge-no-pad') {
    return 'merge-no-pad';
  }
  return 'off';
}
