export const THEME_IDS = [
  'default',
  'catppuccin-mocha',
  'tokyo-night',
  'nord',
  'dracula',
  'gruvbox',
  'minimal',
  'monokai',
  'solarized',
  'one-dark',
  'nord-aurora',
] as const;

export type ThemeId = (typeof THEME_IDS)[number];

export const ICON_STYLES = ['nerd', 'emoji', 'emoji+nerd', 'text', 'none'] as const;

export type IconStyle = (typeof ICON_STYLES)[number];

export const POWERLINE_STYLES = ['arrow', 'round', 'slant', 'thin', 'none'] as const;

export type PowerlineStyle = (typeof POWERLINE_STYLES)[number];

export interface PowerlineGlyphSet {
  left: string;
  right: string;
  leftThin: string;
  rightThin: string;
  startCap: string;
  endCap: string;
}

export const POWERLINE_GLYPHS: Record<PowerlineStyle, PowerlineGlyphSet> = {
  arrow: {
    left: '\uE0B0',
    right: '\uE0B2',
    leftThin: '\uE0B1',
    rightThin: '\uE0B3',
    startCap: '\uE0B2',
    endCap: '\uE0B0',
  },
  round: {
    left: '\uE0B4',
    right: '\uE0B6',
    leftThin: '\uE0B5',
    rightThin: '\uE0B7',
    startCap: '\uE0B6',
    endCap: '\uE0B4',
  },
  slant: {
    left: '\uE0B8',
    right: '\uE0BA',
    leftThin: '\uE0B9',
    rightThin: '\uE0BB',
    startCap: '\uE0BA',
    endCap: '\uE0B8',
  },
  thin: {
    left: '\uE0B1',
    right: '\uE0B3',
    leftThin: '\uE0B1',
    rightThin: '\uE0B3',
    startCap: '',
    endCap: '',
  },
  none: {
    left: '',
    right: '',
    leftThin: '',
    rightThin: '',
    startCap: '',
    endCap: '',
  },
};

export interface ColorPair {
  fg: string;
  bg: string;
}

export interface ThemePalette {
  id: ThemeId;
  name: string;
  description: string;
  fg: string;
  bg: string;
  surface: string;
  surfaceAlt: string;
  muted: string;
  separator: string;
  accent: string;
  secondary: string;
  info: string;
  success: string;
  warn: string;
  danger: string;
  segmentBgs: string[];
  harnessBadges: {
    claude: ColorPair;
    agy: ColorPair;
    grok: ColorPair;
    codex: ColorPair;
    pi: ColorPair;
    generic: ColorPair;
  };
  widgets: {
    model: string;
    context: string;
    tokens: string;
    cost: string;
    quota: string;
    cwd: string;
    git: string;
    gitDirty: string;
    gitAdded: string;
    gitRemoved: string;
    session: string;
    agentState: string;
    vimNormal: string;
    vimInsert: string;
    custom: string;
  };
}

/**
 * Palette craftsmanship rules shared across all 11 themes:
 * - Each theme keeps its authentic tonal identity and temperature (cool studio slate,
 *   warm pastel Mocha, midnight Tokyo indigo, arctic Nord frost, velvet Dracula jewels,
 *   warm analog Gruvbox earth, architectural Minimal graphite, classic Monokai charcoal,
 *   deep oceanic Solarized teal, crisp Atom One Dark slate, vibrant Nord Aurora) instead
 *   of forcing a single uniform rainbow across every preset.
 * - Perceptual lightness is balanced within each theme so every active widget and semantic
 *   accent clears WCAG AA (>= 4.5:1) against both `surface` and `surfaceAlt` Powerline pills,
 *   and every harness badge clears >= 5.5:1.
 * - `segmentBgs` steps cleanly above `bg` and between `surface` / `surfaceAlt` so Powerline
 *   transitions stay crisp on both native theme terminals and generic dark backgrounds.
 * - Warm amber/orange/crimson hues are reserved for state transitions (`warn`, `gitDirty`,
 *   `danger`, `gitRemoved`) so threshold alerts always stand out clearly.
 * - Separators and muted tokens stay subtly tinted to each theme's undertone and visibly
 *   quieter than active telemetry.
 */
export const THEMES: Record<ThemeId, ThemePalette> = {
  default: {
    id: 'default',
    name: 'Default',
    description: 'Refined obsidian-slate studio palette with crisp mineral accents',
    fg: '#e6edf5',
    bg: '#0f141e',
    surface: '#1b2434',
    surfaceAlt: '#2a374e',
    muted: '#94a3b8',
    separator: '#5a6b82',
    accent: '#7cb7ff',
    secondary: '#baa2ff',
    info: '#6bd5ee',
    success: '#6ee7a8',
    warn: '#f5cd68',
    danger: '#fb8589',
    segmentBgs: ['#1b2434', '#2a374e'],
    harnessBadges: {
      claude: { fg: '#0f141e', bg: '#f4a261' },
      agy: { fg: '#0f141e', bg: '#6bd5ee' },
      grok: { fg: '#0f141e', bg: '#e2e8f0' },
      codex: { fg: '#0f141e', bg: '#6ee7a8' },
      pi: { fg: '#0f141e', bg: '#c084fc' },
      generic: { fg: '#0f141e', bg: '#94a3b8' },
    },
    widgets: {
      model: '#8ad8f8',
      context: '#81d4c6',
      tokens: '#a5b4fc',
      cost: '#6ee7a8',
      quota: '#c8b6ff',
      cwd: '#7cb7ff',
      git: '#6ee7a8',
      gitDirty: '#f6a564',
      gitAdded: '#6ee7a8',
      gitRemoved: '#fb8589',
      session: '#cbd5e1',
      agentState: '#baa2ff',
      vimNormal: '#7cb7ff',
      vimInsert: '#6ee7a8',
      custom: '#e6edf5',
    },
  },

  'catppuccin-mocha': {
    id: 'catppuccin-mocha',
    name: 'Catppuccin Mocha',
    description: 'Soothing pastel theme with warm dark surfaces',
    fg: '#cdd6f4',
    bg: '#1e1e2e',
    surface: '#313244',
    surfaceAlt: '#45475a',
    muted: '#a6adc8',
    separator: '#6c7086',
    accent: '#d2b4fa',
    secondary: '#99c0fb',
    info: '#89dceb',
    success: '#a6e3a1',
    warn: '#f9e2af',
    danger: '#f79db5',
    segmentBgs: ['#313244', '#45475a'],
    harnessBadges: {
      claude: { fg: '#181825', bg: '#fab387' },
      agy: { fg: '#181825', bg: '#89b4fa' },
      grok: { fg: '#181825', bg: '#cdd6f4' },
      codex: { fg: '#181825', bg: '#a6e3a1' },
      pi: { fg: '#181825', bg: '#cba6f7' },
      generic: { fg: '#181825', bg: '#94e2d5' },
    },
    widgets: {
      model: '#b4befe',
      context: '#94e2d5',
      tokens: '#89dceb',
      cost: '#a6e3a1',
      quota: '#f2cdcd',
      cwd: '#99c0fb',
      git: '#a6e3a1',
      gitDirty: '#fab387',
      gitAdded: '#a6e3a1',
      gitRemoved: '#f79db5',
      session: '#bac2de',
      agentState: '#d2b4fa',
      vimNormal: '#b4befe',
      vimInsert: '#a6e3a1',
      custom: '#cdd6f4',
    },
  },

  'tokyo-night': {
    id: 'tokyo-night',
    name: 'Tokyo Night',
    description: 'Crisp twilight indigo dark theme inspired by Tokyo nights',
    fg: '#c8d3f5',
    bg: '#1a1b26',
    surface: '#24283e',
    surfaceAlt: '#333958',
    muted: '#8791bf',
    separator: '#565f89',
    accent: '#82aaff',
    secondary: '#c099ff',
    info: '#86e1fc',
    success: '#c3e88d',
    warn: '#ffc777',
    danger: '#ff8799',
    segmentBgs: ['#24283e', '#333958'],
    harnessBadges: {
      claude: { fg: '#15161f', bg: '#ff9e64' },
      agy: { fg: '#15161f', bg: '#82aaff' },
      grok: { fg: '#15161f', bg: '#c8d3f5' },
      codex: { fg: '#15161f', bg: '#4fd6be' },
      pi: { fg: '#15161f', bg: '#c099ff' },
      generic: { fg: '#15161f', bg: '#86e1fc' },
    },
    widgets: {
      model: '#86e1fc',
      context: '#c099ff',
      tokens: '#4fd6be',
      cost: '#c3e88d',
      quota: '#e5a4d5',
      cwd: '#82aaff',
      git: '#c3e88d',
      gitDirty: '#ff9e64',
      gitAdded: '#c3e88d',
      gitRemoved: '#ff8799',
      session: '#aeb7dc',
      agentState: '#c099ff',
      vimNormal: '#82aaff',
      vimInsert: '#c3e88d',
      custom: '#c8d3f5',
    },
  },

  nord: {
    id: 'nord',
    name: 'Nord',
    description: 'Arctic polar-night slate with serene glacial frost and aurora tones',
    fg: '#eceff4',
    bg: '#2e3440',
    surface: '#363e4e',
    surfaceAlt: '#434c5e',
    muted: '#aab6ca',
    separator: '#6c788e',
    accent: '#97cedc',
    secondary: '#a4c0dc',
    info: '#98c7c6',
    success: '#b4d19f',
    warn: '#ebcb8b',
    danger: '#f3aeb4',
    segmentBgs: ['#363e4e', '#434c5e'],
    harnessBadges: {
      claude: { fg: '#232832', bg: '#e5a085' },
      agy: { fg: '#232832', bg: '#88c0d0' },
      grok: { fg: '#232832', bg: '#e5e9f0' },
      codex: { fg: '#232832', bg: '#a8c794' },
      pi: { fg: '#232832', bg: '#cba9c7' },
      generic: { fg: '#232832', bg: '#9bb8d6' },
    },
    widgets: {
      model: '#a3d8e6',
      context: '#98c7c6',
      tokens: '#a4c0dc',
      cost: '#b4d19f',
      quota: '#d8bdd5',
      cwd: '#bdd5ea',
      git: '#b4d19f',
      gitDirty: '#f0b298',
      gitAdded: '#b4d19f',
      gitRemoved: '#f3aeb4',
      session: '#d8dee9',
      agentState: '#d8bdd5',
      vimNormal: '#97cedc',
      vimInsert: '#b4d19f',
      custom: '#eceff4',
    },
  },

  dracula: {
    id: 'dracula',
    name: 'Dracula',
    description: 'Luminous velvet nocturnal palette with balanced jewel accents',
    fg: '#f8f8f2',
    bg: '#282a36',
    surface: '#323546',
    surfaceAlt: '#40445a',
    muted: '#a2adc9',
    separator: '#6675a6',
    accent: '#ceaaff',
    secondary: '#ff96d5',
    info: '#8be9fd',
    success: '#72f19b',
    warn: '#f1fa8c',
    danger: '#ff959c',
    segmentBgs: ['#323546', '#40445a'],
    harnessBadges: {
      claude: { fg: '#21222c', bg: '#ffb86c' },
      agy: { fg: '#21222c', bg: '#8be9fd' },
      grok: { fg: '#21222c', bg: '#f8f8f2' },
      codex: { fg: '#21222c', bg: '#72f19b' },
      pi: { fg: '#21222c', bg: '#ff96d5' },
      generic: { fg: '#21222c', bg: '#ceaaff' },
    },
    widgets: {
      model: '#95ecfe',
      context: '#ceaaff',
      tokens: '#78dce8',
      cost: '#72f19b',
      quota: '#ff9ed8',
      cwd: '#adc0ff',
      git: '#72f19b',
      gitDirty: '#ffb86c',
      gitAdded: '#72f19b',
      gitRemoved: '#ff959c',
      session: '#c5c8de',
      agentState: '#ff9ed8',
      vimNormal: '#ceaaff',
      vimInsert: '#72f19b',
      custom: '#f8f8f2',
    },
  },

  gruvbox: {
    id: 'gruvbox',
    name: 'Gruvbox',
    description: 'Warm analog espresso dark groove with ochre, sage, and mineral tones',
    fg: '#ebdbb2',
    bg: '#282828',
    surface: '#353230',
    surfaceAlt: '#45403c',
    muted: '#bdae93',
    separator: '#7c6f64',
    accent: '#98c787',
    secondary: '#e7a4b7',
    info: '#93bfb5',
    success: '#c2c538',
    warn: '#fabd2f',
    danger: '#fe917e',
    segmentBgs: ['#353230', '#45403c'],
    harnessBadges: {
      claude: { fg: '#1d2021', bg: '#fe8019' },
      agy: { fg: '#1d2021', bg: '#83a598' },
      grok: { fg: '#1d2021', bg: '#ebdbb2' },
      codex: { fg: '#1d2021', bg: '#b8bb26' },
      pi: { fg: '#1d2021', bg: '#e7a4b7' },
      generic: { fg: '#1d2021', bg: '#d3869b' },
    },
    widgets: {
      model: '#f2e5bc',
      context: '#98c787',
      tokens: '#93bfb5',
      cost: '#c2c538',
      quota: '#e7a4b7',
      cwd: '#98bec6',
      git: '#c2c538',
      gitDirty: '#fe9b48',
      gitAdded: '#c2c538',
      gitRemoved: '#fe917e',
      session: '#d5c4a1',
      agentState: '#e7a4b7',
      vimNormal: '#98bec6',
      vimInsert: '#c2c538',
      custom: '#ebdbb2',
    },
  },

  minimal: {
    id: 'minimal',
    name: 'Minimal',
    description: 'Architectural graphite monochrome with subtle luminance hierarchy',
    fg: '#ececef',
    bg: '#161619',
    surface: '#242429',
    surfaceAlt: '#36363e',
    muted: '#93939e',
    separator: '#565660',
    accent: '#f4f4f6',
    secondary: '#d4d4dc',
    info: '#c8cdd6',
    success: '#8fd8a8',
    warn: '#e6cc7a',
    danger: '#e89494',
    segmentBgs: ['#242429', '#36363e'],
    harnessBadges: {
      claude: { fg: '#141417', bg: '#dcdce2' },
      agy: { fg: '#141417', bg: '#c8cdd6' },
      grok: { fg: '#141417', bg: '#e4e4ea' },
      codex: { fg: '#141417', bg: '#cfd6d2' },
      pi: { fg: '#141417', bg: '#d6cfe0' },
      generic: { fg: '#141417', bg: '#a4a4b0' },
    },
    widgets: {
      model: '#f4f4f6',
      context: '#d4d4dc',
      tokens: '#b8b8c2',
      cost: '#c8c8d2',
      quota: '#c4c4ce',
      cwd: '#e8e8ee',
      git: '#d4d4dc',
      gitDirty: '#e3bf76',
      gitAdded: '#8fd8a8',
      gitRemoved: '#e89494',
      session: '#a8a8b4',
      agentState: '#e0e0e7',
      vimNormal: '#f4f4f6',
      vimInsert: '#8fd8a8',
      custom: '#e8e8ee',
    },
  },

  monokai: {
    id: 'monokai',
    name: 'Monokai',
    description: 'Classic olive-charcoal dark theme with crisp chartreuse, cyan, and coral accents',
    fg: '#f8f8f2',
    bg: '#22231e',
    surface: '#2d2f27',
    surfaceAlt: '#3d4035',
    muted: '#a9ab9a',
    separator: '#757865',
    accent: '#a6e22e',
    secondary: '#c4a3ff',
    info: '#66d9ef',
    success: '#a6e22e',
    warn: '#e6db74',
    danger: '#ff8ab3',
    segmentBgs: ['#2d2f27', '#3d4035'],
    harnessBadges: {
      claude: { fg: '#1e1f1a', bg: '#fd971f' },
      agy: { fg: '#1e1f1a', bg: '#66d9ef' },
      grok: { fg: '#1e1f1a', bg: '#f8f8f2' },
      codex: { fg: '#1e1f1a', bg: '#a6e22e' },
      pi: { fg: '#1e1f1a', bg: '#ff8ab3' },
      generic: { fg: '#1e1f1a', bg: '#c4a3ff' },
    },
    widgets: {
      model: '#66d9ef',
      context: '#c4a3ff',
      tokens: '#7ee8fa',
      cost: '#a6e22e',
      quota: '#e6db74',
      cwd: '#9ad6ff',
      git: '#a6e22e',
      gitDirty: '#ffa640',
      gitAdded: '#a6e22e',
      gitRemoved: '#ff8ab3',
      session: '#d6d6cb',
      agentState: '#c4a3ff',
      vimNormal: '#66d9ef',
      vimInsert: '#a6e22e',
      custom: '#f8f8f2',
    },
  },

  solarized: {
    id: 'solarized',
    name: 'Solarized Dark',
    description: 'Deep oceanic teal-slate palette with precision solarized accents',
    fg: '#eee8d5',
    bg: '#002b36',
    surface: '#073642',
    surfaceAlt: '#144b59',
    muted: '#9eb3b5',
    separator: '#586e75',
    accent: '#4fd1c5',
    secondary: '#7ec0f7',
    info: '#64d8cb',
    success: '#a9c742',
    warn: '#e6bf3e',
    danger: '#ff9992',
    segmentBgs: ['#073642', '#144b59'],
    harnessBadges: {
      claude: { fg: '#00222b', bg: '#f29150' },
      agy: { fg: '#00222b', bg: '#64b5f6' },
      grok: { fg: '#00222b', bg: '#eee8d5' },
      codex: { fg: '#00222b', bg: '#a9c742' },
      pi: { fg: '#00222b', bg: '#f596c2' },
      generic: { fg: '#00222b', bg: '#4fd1c5' },
    },
    widgets: {
      model: '#64d8cb',
      context: '#7ec0f7',
      tokens: '#8cd6d0',
      cost: '#a9c742',
      quota: '#b8b4f5',
      cwd: '#7ec0f7',
      git: '#a9c742',
      gitDirty: '#f59d56',
      gitAdded: '#a9c742',
      gitRemoved: '#ff9992',
      session: '#d6d0be',
      agentState: '#f596c2',
      vimNormal: '#7ec0f7',
      vimInsert: '#a9c742',
      custom: '#eee8d5',
    },
  },

  'one-dark': {
    id: 'one-dark',
    name: 'One Dark',
    description: 'Balanced Atom One Dark slate with glacier blue, sage, and orchid tones',
    fg: '#e1e6ef',
    bg: '#21252b',
    surface: '#2c313c',
    surfaceAlt: '#3b4252',
    muted: '#9ca6b8',
    separator: '#606a7c',
    accent: '#75bfff',
    secondary: '#d69cf0',
    info: '#69ced9',
    success: '#a4d482',
    warn: '#ebca83',
    danger: '#ff969d',
    segmentBgs: ['#2c313c', '#3b4252'],
    harnessBadges: {
      claude: { fg: '#1b1e24', bg: '#e6a46e' },
      agy: { fg: '#1b1e24', bg: '#75bfff' },
      grok: { fg: '#1b1e24', bg: '#e1e6ef' },
      codex: { fg: '#1b1e24', bg: '#a4d482' },
      pi: { fg: '#1b1e24', bg: '#d69cf0' },
      generic: { fg: '#1b1e24', bg: '#69ced9' },
    },
    widgets: {
      model: '#69ced9',
      context: '#d69cf0',
      tokens: '#75bfff',
      cost: '#a4d482',
      quota: '#e8b3d8',
      cwd: '#75bfff',
      git: '#a4d482',
      gitDirty: '#ebad75',
      gitAdded: '#a4d482',
      gitRemoved: '#ff969d',
      session: '#c5cddb',
      agentState: '#d69cf0',
      vimNormal: '#75bfff',
      vimInsert: '#a4d482',
      custom: '#e1e6ef',
    },
  },

  'nord-aurora': {
    id: 'nord-aurora',
    name: 'Nord Aurora',
    description:
      'Polar night slate illuminated by luminous northern-lights emerald, violet, and gold',
    fg: '#eff3f8',
    bg: '#232833',
    surface: '#2e3544',
    surfaceAlt: '#3e475b',
    muted: '#a8b4c9',
    separator: '#6b7891',
    accent: '#9be39e',
    secondary: '#d9a7dc',
    info: '#8ed4e8',
    success: '#a7e09f',
    warn: '#f3d184',
    danger: '#f59fa7',
    segmentBgs: ['#2e3544', '#3e475b'],
    harnessBadges: {
      claude: { fg: '#1d222b', bg: '#f0a27a' },
      agy: { fg: '#1d222b', bg: '#8ed4e8' },
      grok: { fg: '#1d222b', bg: '#eff3f8' },
      codex: { fg: '#1d222b', bg: '#a7e09f' },
      pi: { fg: '#1d222b', bg: '#e0aee3' },
      generic: { fg: '#1d222b', bg: '#d9a7dc' },
    },
    widgets: {
      model: '#8ed4e8',
      context: '#9be39e',
      tokens: '#9fc5e8',
      cost: '#a7e09f',
      quota: '#d9a7dc',
      cwd: '#9fd6e8',
      git: '#a7e09f',
      gitDirty: '#f2aa82',
      gitAdded: '#a7e09f',
      gitRemoved: '#f59fa7',
      session: '#d8e0ec',
      agentState: '#d9a7dc',
      vimNormal: '#8ed4e8',
      vimInsert: '#a7e09f',
      custom: '#eff3f8',
    },
  },
};

export function getTheme(themeId: ThemeId | string | undefined): ThemePalette {
  if (themeId && themeId in THEMES) {
    return THEMES[themeId as ThemeId];
  }
  return THEMES['catppuccin-mocha'];
}

const SEMANTIC_TOKEN_KEYS = new Set([
  'fg',
  'bg',
  'surface',
  'surfaceAlt',
  'muted',
  'separator',
  'accent',
  'secondary',
  'info',
  'success',
  'warn',
  'danger',
]);

/**
 * Resolve semantic theme tokens (e.g. `'warn'`, `'accent'`, `'danger'`, `'widgets.cwd'`)
 * into concrete theme colors while passing hex/ANSI values through unchanged.
 */
export function resolveSemanticColor(
  color: string | undefined,
  theme: ThemePalette,
): string | undefined {
  if (!color) {
    return undefined;
  }
  if (SEMANTIC_TOKEN_KEYS.has(color)) {
    return theme[
      color as keyof Pick<
        ThemePalette,
        | 'fg'
        | 'bg'
        | 'surface'
        | 'surfaceAlt'
        | 'muted'
        | 'separator'
        | 'accent'
        | 'secondary'
        | 'info'
        | 'success'
        | 'warn'
        | 'danger'
      >
    ];
  }
  if (color.startsWith('widgets.')) {
    const widgetKey = color.slice('widgets.'.length) as keyof ThemePalette['widgets'];
    if (Object.hasOwn(theme.widgets, widgetKey)) {
      return theme.widgets[widgetKey];
    }
  }
  return color;
}

export interface IconSet {
  style: IconStyle;
  claude: string;
  agy: string;
  grok: string;
  codex: string;
  pi: string;
  generic: string;
  model: string;
  context: string;
  tokens: string;
  speed: string;
  cache: string;
  cacheWarm: string;
  cacheCold: string;
  cost: string;
  projectCost: string;
  costRate: string;
  quota: string;
  bankedResets: string;
  credits: string;
  clock: string;
  timer: string;
  turnCount: string;
  cwd: string;
  gitBranch: string;
  gitWorktree: string;
  gitRemote: string;
  pr: string;
  gitDirty: string;
  gitAhead: string;
  gitBehind: string;
  linesChanged: string;
  agentIdle: string;
  agentThinking: string;
  agentWorking: string;
  agentToolUse: string;
  agentReviewing: string;
  agentError: string;
  subagents: string;
  sandbox: string;
  cycleMode: string;
  outputStyle: string;
  thinking: string;
  confirm: string;
  effort: string;
  fastMode: string;
  vim: string;
  sessionName: string;
  sessionId: string;
  activeAgent: string;
  artifacts: string;
  tasks: string;
  queued: string;
  profile: string;
  skills: string;
  voice: string;
  remote: string;
  serviceStatus: string;
  exceeds200k: string;
  compaction: string;
  spendLimit: string;
  addedDirs: string;
  repoRoot: string;
  sha: string;
  ciPass: string;
  ciFail: string;
  ciPending: string;
  fork: string;
  revision: string;
  memory: string;
  width: string;
  link: string;
  version: string;
  account: string;
  custom: string;
}

const ICON_SETS: Record<IconStyle, IconSet> = {
  nerd: {
    style: 'nerd',
    claude: '\u{F06C4}',
    agy: '\u{F0674}',
    grok: '\u{F0B05}',
    codex: '\u{F09F0}',
    pi: 'π',
    generic: '\uF489',
    model: '\u{F09D1}',
    context: '\uF200',
    tokens: '\uF1DE',
    speed: '\uF0E7',
    cache: '\uF1C0',
    cacheWarm: '\uF06D',
    cacheCold: '\uF2DC',
    cost: '\uF155',
    projectCost: '\uF0B1',
    costRate: '\uF201',
    quota: '\uF017',
    bankedResets: '\uF01E',
    credits: '\uF09D',
    clock: '\uF017',
    timer: '\u{F051B}',
    turnCount: '\uF292',
    cwd: '\uF07C',
    gitBranch: '\uE0A0',
    gitWorktree: '\uF126',
    gitRemote: '\uF0AC',
    pr: '\uF407',
    gitDirty: '*',
    gitAhead: '\u2191',
    gitBehind: '\u2193',
    linesChanged: '\uF440',
    agentIdle: '\uF111',
    agentThinking: '\u{F075F}',
    agentWorking: '\uF013',
    agentToolUse: '\uF0AD',
    agentReviewing: '\uF06E',
    agentError: '\uF057',
    subagents: '\uF0C0',
    sandbox: '\uF023',
    cycleMode: '\uF14E',
    outputStyle: '\uF1FC',
    thinking: '\u{F075F}',
    confirm: '\uF071',
    effort: '\uF0E7',
    fastMode: '\uF0E7',
    vim: '\uE62B',
    sessionName: '\uF075',
    sessionId: '\uF2C2',
    activeAgent: '\u{F06A9}',
    artifacts: '\uF487',
    tasks: '\uF0AE',
    queued: '\uF01C',
    profile: '\uF2BD',
    skills: '\u{F0A7A}',
    voice: '\uF130',
    remote: '\uF09E',
    serviceStatus: '\uF21E',
    exceeds200k: '\uF071',
    compaction: '\uF066',
    spendLimit: '\uF0D6',
    addedDirs: '\u{F0257}',
    repoRoot: '\uF401',
    sha: '\uF417',
    ciPass: '\uF00C',
    ciFail: '\uF00D',
    ciPending: '\uF110',
    fork: '\uF402',
    revision: '\uF417',
    memory: '\u{F035B}',
    width: '\uF07E',
    link: '\uF0C1',
    version: '\uF02B',
    account: '\uF007',
    custom: '\uF005',
  },
  emoji: {
    style: 'emoji',
    claude: '✻',
    agy: '✦',
    grok: '⊘',
    codex: '❖',
    pi: 'π',
    generic: '▸',
    model: '🧠',
    context: '📊',
    tokens: '🔢',
    speed: '⚡',
    cache: '💾',
    cacheWarm: '🔥',
    cacheCold: '🧊',
    cost: '💰',
    projectCost: '💼',
    costRate: '📈',
    quota: '⏳',
    bankedResets: '↻',
    credits: '💳',
    clock: '🕒',
    timer: '⏳',
    turnCount: '🔢',
    cwd: '📂',
    gitBranch: '🌿',
    gitWorktree: '🌳',
    gitRemote: '🌐',
    pr: '🔀',
    gitDirty: '*',
    gitAhead: '↑',
    gitBehind: '↓',
    linesChanged: '📝',
    agentIdle: '💤',
    agentThinking: '🧠',
    agentWorking: '🔧',
    agentToolUse: '🔧',
    agentReviewing: '👀',
    agentError: '❌',
    subagents: '👥',
    sandbox: '🔒',
    cycleMode: '🧭',
    outputStyle: '🎨',
    thinking: '✦',
    confirm: '❗',
    effort: '🔥',
    fastMode: '⚡',
    vim: '⌘',
    sessionName: '💬',
    sessionId: '🆔',
    activeAgent: '🤖',
    artifacts: '📦',
    tasks: '📋',
    queued: '📥',
    profile: '🪪',
    skills: '🧩',
    voice: '🎤',
    remote: '📡',
    serviceStatus: '●',
    exceeds200k: '🚨',
    compaction: '🔁',
    spendLimit: '💳',
    addedDirs: '📁',
    repoRoot: '🏠',
    sha: '🔖',
    ciPass: '✓',
    ciFail: '✗',
    ciPending: '●',
    fork: '⑂',
    revision: '📌',
    memory: '💾',
    width: '📏',
    link: '🔗',
    version: '🔖',
    account: '👤',
    custom: '✨',
  },
  'emoji+nerd': {
    style: 'emoji+nerd',
    claude: '✻',
    agy: '✦',
    grok: '⊘',
    codex: '❖',
    pi: 'π',
    generic: '▸',
    model: '🧠',
    context: '📊',
    tokens: '🔢',
    speed: '⚡',
    cache: '💾',
    cacheWarm: '🔥',
    cacheCold: '🧊',
    cost: '💰',
    projectCost: '💼',
    costRate: '📈',
    quota: '⏳',
    bankedResets: '↻',
    credits: '💳',
    clock: '🕒',
    timer: '⏳',
    turnCount: '🔢',
    cwd: '📂',
    gitBranch: '\uE0A0',
    gitWorktree: '🌳',
    gitRemote: '🌐',
    pr: '\uF407',
    gitDirty: '*',
    gitAhead: '↑',
    gitBehind: '↓',
    linesChanged: '±',
    agentIdle: '💤',
    agentThinking: '🧠',
    agentWorking: '🔧',
    agentToolUse: '🔧',
    agentReviewing: '👀',
    agentError: '❌',
    subagents: '👥',
    sandbox: '🔒',
    cycleMode: '🧭',
    outputStyle: '🎨',
    thinking: '✦',
    confirm: '❗',
    effort: '🔥',
    fastMode: '⚡',
    vim: '\uE62B',
    sessionName: '💬',
    sessionId: '🆔',
    activeAgent: '🤖',
    artifacts: '📦',
    tasks: '📋',
    queued: '📥',
    profile: '🪪',
    skills: '🧩',
    voice: '🎤',
    remote: '📡',
    serviceStatus: '●',
    exceeds200k: '🚨',
    compaction: '🔁',
    spendLimit: '💳',
    addedDirs: '📁',
    repoRoot: '\uF401',
    sha: '\uF417',
    ciPass: '✓',
    ciFail: '✗',
    ciPending: '●',
    fork: '\uF402',
    revision: '\uF417',
    memory: '💾',
    width: '📏',
    link: '🔗',
    version: 'v',
    account: '👤',
    custom: '✨',
  },
  text: {
    style: 'text',
    claude: 'CC',
    agy: 'AGY',
    grok: 'GK',
    codex: 'CDX',
    pi: 'PI',
    generic: 'CLI',
    model: 'mdl',
    context: 'ctx',
    tokens: 'tok',
    speed: '',
    cache: 'cache',
    cacheWarm: 'warm',
    cacheCold: 'cold',
    cost: '$',
    projectCost: 'proj',
    costRate: '',
    quota: 'lim',
    bankedResets: 'rst',
    credits: 'cr',
    clock: 'time',
    timer: 'turn',
    turnCount: '',
    cwd: 'dir',
    gitBranch: 'git',
    gitWorktree: 'wt',
    gitRemote: '',
    pr: 'PR',
    gitDirty: '*',
    gitAhead: '^',
    gitBehind: 'v',
    linesChanged: 'diff',
    agentIdle: 'idle',
    agentThinking: 'think',
    agentWorking: 'work',
    agentToolUse: 'tool',
    agentReviewing: 'rev',
    agentError: 'err',
    subagents: '',
    sandbox: '',
    cycleMode: '',
    outputStyle: '',
    thinking: '',
    confirm: '!',
    effort: 'eff',
    fastMode: 'FAST',
    vim: 'vim',
    sessionName: 'chat',
    sessionId: 'id',
    activeAgent: 'agt',
    artifacts: 'art',
    tasks: 'tsk',
    queued: 'q',
    profile: 'prof',
    skills: 'skl',
    voice: 'mic',
    remote: 'rc',
    serviceStatus: 'svc',
    exceeds200k: '!200k',
    compaction: 'cmp',
    spendLimit: 'cap',
    addedDirs: '+dir',
    repoRoot: 'repo',
    sha: 'sha',
    ciPass: 'ok',
    ciFail: 'fail',
    ciPending: 'pend',
    fork: 'fork',
    revision: 'rev',
    memory: 'mem',
    width: 'w',
    link: 'link',
    version: 'v',
    account: 'acct',
    custom: '',
  },
  none: {
    style: 'none',
    claude: '',
    agy: '',
    grok: '',
    codex: '',
    pi: '',
    generic: '',
    model: '',
    context: '',
    tokens: '',
    speed: '',
    cache: '',
    cacheWarm: '',
    cacheCold: '',
    cost: '',
    projectCost: '',
    costRate: '',
    quota: '',
    bankedResets: '',
    credits: '',
    clock: '',
    timer: '',
    turnCount: '',
    cwd: '',
    gitBranch: '',
    gitWorktree: '',
    gitRemote: '',
    pr: '',
    gitDirty: '*',
    gitAhead: '↑',
    gitBehind: '↓',
    linesChanged: '',
    agentIdle: '',
    agentThinking: '',
    agentWorking: '',
    agentToolUse: '',
    agentReviewing: '',
    agentError: '',
    subagents: '',
    sandbox: '',
    cycleMode: '',
    outputStyle: '',
    thinking: '',
    confirm: '',
    effort: '',
    fastMode: '',
    vim: '',
    sessionName: '',
    sessionId: '',
    activeAgent: '',
    artifacts: '',
    tasks: '',
    queued: '',
    profile: '',
    skills: '',
    voice: '',
    remote: '',
    serviceStatus: '',
    exceeds200k: '',
    compaction: '',
    spendLimit: '',
    addedDirs: '',
    repoRoot: '',
    sha: '',
    ciPass: '✓',
    ciFail: '✗',
    ciPending: '●',
    fork: '',
    revision: '',
    memory: '',
    width: '',
    link: '',
    version: '',
    account: '',
    custom: '',
  },
};

export function getIconSet(style: IconStyle | undefined): IconSet {
  if (style && style in ICON_SETS) {
    return ICON_SETS[style];
  }
  return ICON_SETS['emoji+nerd'];
}

/** Curated quick-insert emojis for TUI WidgetConfigModal & EmojiPickerStrip. */
export const QUICK_EMOJIS = [
  '✻',
  '✦',
  '⚡',
  '🧠',
  '💰',
  '📂',
  '🌿',
  '🔥',
  '⏳',
  '✨',
  '📌',
  '🎯',
] as const;
