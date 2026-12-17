import React, { useState } from 'react';
import { Box } from 'ink';
import { render } from 'ink-testing-library';
import { describe, expect, it, vi } from 'vitest';
import { createDefaultConfig } from '../../src/config/defaults.js';
import type { StatuslineConfig } from '../../src/config/schema.js';
import { stripAnsiCodes } from '../../src/render/width.js';
import { App } from '../../src/tui/App.js';
import { StatusLinePreview } from '../../src/tui/components/StatusLinePreview.js';
import { TerminalOptionsMenu } from '../../src/tui/components/TerminalOptionsMenu.js';
import { UpdateModal } from '../../src/tui/components/UpdateModal.js';
import { InputLockProvider } from '../../src/tui/hooks/useSafeInput.js';
import { getLayoutTokens } from '../../src/tui/style/layout.js';
import type { UpdateCheckResult, UpdateExecutionResult } from '../../src/update/updater.js';

const tick = async (ms = 60): Promise<void> => {
  await new Promise<void>((resolve) => setTimeout(resolve, ms));
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
};

const MOCK_CHECK_AVAILABLE: UpdateCheckResult = {
  currentVersion: '0.1.0',
  latestVersion: '0.5.0',
  channel: 'latest',
  source: 'npm',
  updateAvailable: true,
  fromCache: false,
  checkedAt: 1_700_000_000_000,
  install: {
    method: 'npm',
    entryPath: '/usr/local/lib/node_modules/xstatusline/dist/cli.js',
    canAutoUpdate: true,
    summary: 'npm global package',
  },
  state: {
    lastCheckedAt: 1_700_000_000_000,
    latestVersion: '0.5.0',
    source: 'npm',
    updateAvailable: true,
  },
};

const MOCK_EXEC_SUCCESS: UpdateExecutionResult = {
  ok: true,
  updated: true,
  previousVersion: '0.1.0',
  targetVersion: '0.5.0',
  installedVersion: '0.5.0',
  plan: {
    method: 'npm',
    targetVersion: '0.5.0',
    targetSpec: 'xstatusline@0.5.0',
    steps: [
      {
        command: 'npm',
        args: ['install', '-g', 'xstatusline@0.5.0'],
        display: 'npm install -g xstatusline@0.5.0',
        label: 'Install xstatusline@0.5.0 via npm',
      },
    ],
    supported: true,
    canAutoUpdate: true,
    manualCommand: 'npm install -g xstatusline@0.5.0',
  },
  output: 'added 1 package',
  warnings: [],
};

describe('TUI UpdateModal, TerminalOptionsMenu update settings & App integration', () => {
  it('cycles mode/interval/channel, checks, and upgrades inside UpdateModal and fits 80x24', async () => {
    let latestCfg = createDefaultConfig();
    const onClose = vi.fn();
    const checkMock = vi.fn(async () => MOCK_CHECK_AVAILABLE);
    const execMock = vi.fn(async () => MOCK_EXEC_SUCCESS);

    function Harness() {
      const [cfg, setCfg] = useState<StatuslineConfig>(() => createDefaultConfig());
      const [locked, setLocked] = useState(false);
      return (
        <InputLockProvider inputLocked={locked} setInputLocked={setLocked}>
          <UpdateModal
            config={cfg}
            currentVersion="0.1.0"
            initialCheck={MOCK_CHECK_AVAILABLE}
            width={96}
            checkUpdatesImpl={checkMock}
            executeUpdateImpl={execMock}
            onChangeConfig={(next) => {
              latestCfg = next;
              setCfg(next);
            }}
            onClose={onClose}
          />
        </InputLockProvider>
      );
    }

    const { lastFrame, stdin, unmount } = render(<Harness />);
    await tick();
    const initial = stripAnsiCodes(lastFrame() ?? '');
    expect(initial).toContain('Update Manager');
    expect(initial).toContain('v0.5.0 available');
    expect(initial).toContain('npm install -g xstatusline@0.5.0');

    // Cycle mode ('m'): notify -> auto
    stdin.write('m');
    await tick();
    expect(latestCfg.update?.mode).toBe('auto');

    // Cycle interval ('i'): 24 -> 72
    stdin.write('i');
    await tick();
    expect(latestCfg.update?.checkIntervalHours).toBe(72);

    // Cycle channel ('t'): latest -> beta
    stdin.write('t');
    await tick();
    expect(latestCfg.update?.channel).toBe('beta');

    // Trigger check ('c')
    stdin.write('c');
    await tick();
    expect(checkMock).toHaveBeenCalledTimes(1);

    // Trigger upgrade (Enter)
    stdin.write('\r');
    await tick();
    expect(execMock).toHaveBeenCalledTimes(1);
    expect(stripAnsiCodes(lastFrame() ?? '')).toContain('Updated to v0.5.0');

    // Esc closes modal
    stdin.write('\u001B');
    await tick();
    expect(onClose).toHaveBeenCalledTimes(1);
    unmount();

    // 80x24 compact fit check
    const layout24 = getLayoutTokens(80, 24);
    const compactRender = render(
      <InputLockProvider inputLocked={false} setInputLocked={() => {}}>
        <Box flexDirection="column" width={80} paddingX={layout24.pagePaddingX}>
          <StatusLinePreview
            draftConfig={createDefaultConfig()}
            activeScope="global"
            previewHarness="claude"
            compareAll={false}
            previewWidthMode="auto"
            terminalColumns={80}
            isDirty={false}
            compact={layout24.compact}
            layout={layout24}
          />
          <UpdateModal
            config={createDefaultConfig()}
            currentVersion="0.1.0"
            initialCheck={MOCK_CHECK_AVAILABLE}
            width={layout24.maxContentWidth}
            compact={layout24.compact}
            layout={layout24}
            onChangeConfig={() => {}}
            onClose={() => {}}
          />
        </Box>
      </InputLockProvider>,
    );
    await tick();
    const compactLines = stripAnsiCodes(compactRender.lastFrame() ?? '').split('\n');
    expect(compactLines.length).toBeLessThanOrEqual(24);
    compactRender.unmount();
  });

  it('cycles Global Auto-Update rows and opens UpdateModal via `u` in TerminalOptionsMenu', async () => {
    let latestCfg = createDefaultConfig();
    const onOpenUpdate = vi.fn();

    function Harness() {
      const [cfg, setCfg] = useState<StatuslineConfig>(() => createDefaultConfig());
      return (
        <InputLockProvider inputLocked={false} setInputLocked={() => {}}>
          <TerminalOptionsMenu
            config={cfg}
            scope="global"
            width={100}
            layout={getLayoutTokens(104, 36)}
            onChangeConfig={(next) => {
              latestCfg = next;
              setCfg(next);
            }}
            onOpenUpdate={onOpenUpdate}
            onBack={() => {}}
          />
        </InputLockProvider>
      );
    }

    const { lastFrame, stdin, unmount } = render(<Harness />);
    await tick();
    const frame = stripAnsiCodes(lastFrame() ?? '');
    expect(frame).toContain('Auto-Update Mode');
    expect(frame).toContain('Update Check Interval');
    expect(frame).toContain('Update Channel');

    // Navigate to Row 10 (Auto-Update Mode) -> Right cycles notify -> auto
    for (let i = 0; i < 10; i += 1) {
      stdin.write('j');
      await tick(25);
    }
    stdin.write('\u001B[C');
    await tick();
    expect(latestCfg.update?.mode).toBe('auto');

    // Row 11 (Interval): 24 -> 72
    stdin.write('j');
    await tick(25);
    stdin.write('\u001B[C');
    await tick();
    expect(latestCfg.update?.checkIntervalHours).toBe(72);

    // Row 12 (Channel): latest -> beta
    stdin.write('j');
    await tick(25);
    stdin.write('\u001B[C');
    await tick();
    expect(latestCfg.update?.channel).toBe('beta');

    // Press 'u' -> opens UpdateModal callback
    stdin.write('u');
    await tick();
    expect(onOpenUpdate).toHaveBeenCalledTimes(1);
    unmount();
  });

  it('surfaces startup update badge in App MainMenu and opens UpdateModal via `u`', async () => {
    const checkMock = vi.fn(async () => MOCK_CHECK_AVAILABLE);
    const execMock = vi.fn(async () => MOCK_EXEC_SUCCESS);

    const { lastFrame, stdin, unmount } = render(
      <App
        initialConfig={createDefaultConfig()}
        checkUpdatesImpl={checkMock}
        executeUpdateImpl={execMock}
      />,
    );
    await tick(120);
    const mainFrame = stripAnsiCodes(lastFrame() ?? '');
    expect(checkMock).toHaveBeenCalledTimes(1);
    expect(mainFrame).toContain('v0.5.0 available (u)');

    // Press 'u' on MainMenu -> opens UpdateModal
    stdin.write('u');
    await tick();
    expect(stripAnsiCodes(lastFrame() ?? '')).toContain('Update Manager');

    // Press 'm' inside UpdateModal -> marks draft dirty
    stdin.write('m');
    await tick();
    expect(stripAnsiCodes(lastFrame() ?? '')).toContain('mode: auto');

    // Esc back to MainMenu -> dirty indicator visible
    stdin.write('\u001B');
    await tick();
    const backFrame = stripAnsiCodes(lastFrame() ?? '');
    expect(backFrame).toContain('Main Menu');
    expect(backFrame).toContain('Save & Exit');
    unmount();
  });
});
