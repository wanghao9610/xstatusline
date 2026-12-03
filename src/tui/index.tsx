import React from 'react';
import { render } from 'ink';
import { loadConfigSafe } from '../config/store.js';
import { App } from './App.js';

export interface LaunchTuiOptions {
  configPath?: string;
  homeDir?: string;
}

/**
 * Dynamically lazy-loaded entry point for the Ink interactive TUI.
 * Never imported statically from `src/cli.ts` so piped statusline hot-path
 * keeps zero React/Ink overhead.
 */
export async function launchTui(options?: LaunchTuiOptions): Promise<void> {
  if (!process.stdin.isTTY) {
    throw new Error(
      'Interactive TUI requires a TTY stdin. Run from an interactive terminal or pipe JSON to `xstatusline render`.',
    );
  }

  const loaded = loadConfigSafe({ configPath: options?.configPath });

  const instance = render(
    React.createElement(App, {
      initialConfig: loaded.config,
      initialConfigError: loaded.hasError,
      configWarnings: loaded.warnings,
      configPath: options?.configPath,
      homeDir: options?.homeDir,
    }),
    {
      exitOnCtrlC: false,
    },
  );

  await instance.waitUntilExit();
}
