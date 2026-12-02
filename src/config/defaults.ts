import os from 'node:os';
import path from 'node:path';
import type { LineConfig, StatuslineConfig } from './schema.js';

export const DEFAULT_LINES: LineConfig[] = [
  [
    { id: '1', type: 'harness', style: 'badge' },
    { id: '2', type: 'model', showReasoning: true },
    {
      id: '3',
      type: 'context-bar',
      width: 10,
      warnAt: 70,
      dangerAt: 85,
      showPercentage: false,
      merge: 'merge',
    },
    { id: '4', type: 'context-percentage', mode: 'used' },
    { id: '5', type: 'flex-separator' },
    { id: '6', type: 'rate-limit-5h', showReset: true },
    { id: '7', type: 'turn-timer' },
    { id: '8', type: 'session-cost' },
  ],
  [
    { id: '9', type: 'cwd', format: 'fish', clickable: 'vscode' },
    { id: '10', type: 'git-branch', merge: 'merge' },
    { id: '11', type: 'git-changes' },
    { id: '12', type: 'agent-state' },
    { id: '13', type: 'vim-mode' },
  ],
];

export const DEFAULT_CONFIG: StatuslineConfig = {
  version: 1,
  theme: 'catppuccin-mocha',
  colorLevel: 'truecolor',
  iconStyle: 'emoji+nerd',
  defaultSeparator: ' │ ',
  defaultPadding: ' ',
  flexMode: 'full-until-compact',
  truncateMode: 'smart',
  globalBold: false,
  powerline: {
    enabled: true,
    style: 'arrow',
    startCap: '\uE0B2',
    endCap: '\uE0B0',
    autoAlign: false,
    continueThemeAcrossLines: false,
  },
  lines: DEFAULT_LINES,
  overrides: {
    codex: {
      powerline: { enabled: false },
      maxLines: 1,
    },
  },
};

/**
 * Return a fresh deep-cloned copy of `DEFAULT_CONFIG`.
 */
export function createDefaultConfig(): StatuslineConfig {
  return structuredClone(DEFAULT_CONFIG);
}

/**
 * Expand a leading `~` or `~/` path segment against `homeDir`.
 */
export function expandHome(filePath: string, homeDir: string = os.homedir()): string {
  if (filePath === '~') {
    return homeDir;
  }
  if (filePath.startsWith('~/') || filePath.startsWith('~\\')) {
    return path.join(homeDir, filePath.slice(2));
  }
  return filePath;
}

/**
 * Resolve the xstatusline config directory, honoring `XDG_CONFIG_HOME` and `HOME`.
 */
export function getConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.HOME?.trim() || os.homedir();
  const xdg = env.XDG_CONFIG_HOME?.trim();
  const baseDir = xdg ? expandHome(xdg, home) : path.join(home, '.config');
  return path.join(baseDir, 'xstatusline');
}

/**
 * Resolve the xstatusline settings file path:
 * 1. `$XSTATUSLINE_CONFIG` (if set)
 * 2. `$XDG_CONFIG_HOME/xstatusline/settings.json` (if set)
 * 3. `~/.config/xstatusline/settings.json`
 */
export function getConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.HOME?.trim() || os.homedir();
  const override = env.XSTATUSLINE_CONFIG?.trim();
  if (override) {
    return path.resolve(expandHome(override, home));
  }
  return path.join(getConfigDir(env), 'settings.json');
}

/**
 * Resolve the default ccstatusline settings path for migration/import.
 */
export function getCcstatuslineConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.HOME?.trim() || os.homedir();
  const xdg = env.XDG_CONFIG_HOME?.trim();
  const baseDir = xdg ? expandHome(xdg, home) : path.join(home, '.config');
  return path.join(baseDir, 'ccstatusline', 'settings.json');
}
