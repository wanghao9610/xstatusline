import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import React from 'react';
import { render } from 'ink-testing-library';
import { afterEach, describe, expect, it } from 'vitest';
import { createDefaultConfig } from '../../src/config/defaults.js';
import type { StatuslineConfig } from '../../src/config/schema.js';
import { App } from '../../src/tui/App.js';
import { InstallMenu } from '../../src/tui/components/InstallMenu.js';
import { InputLockProvider } from '../../src/tui/hooks/useSafeInput.js';
import type { ToastMessage } from '../../src/tui/state/store.js';

const tick = (ms = 40) => new Promise((resolve) => setTimeout(resolve, ms));

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('TUI App — Preview Switching, Editing Flow, Save & Unsaved Exit Guard', () => {
  it('switches live preview across Claude/AGY/Grok/Codex, 4-harness compare mode, and width presets', async () => {
    const tmp = makeTempDir('xsl-tui-preview-');
    const configPath = path.join(tmp, 'settings.json');

    const { lastFrame, stdin, unmount } = render(
      <App initialConfig={createDefaultConfig()} configPath={configPath} homeDir={tmp} />,
    );
    await tick(120);

    expect(lastFrame()).toContain('[1:Claude]*');
    expect(lastFrame()).toContain('Main Menu');

    // Tab cycles Claude -> AGY
    stdin.write('\t');
    await tick(80);
    expect(lastFrame()).toContain('[2:AGY]*');

    // Direct numeric jump '3' -> Grok, '4' -> Codex
    stdin.write('3');
    await tick(80);
    expect(lastFrame()).toContain('[3:Grok]*');

    stdin.write('4');
    await tick(80);
    expect(lastFrame()).toContain('[4:Codex]*');

    // Press 'v' -> 4-Harness Compare Mode
    stdin.write('v');
    await tick(120);
    const compareFrame = lastFrame() ?? '';
    expect(compareFrame).toContain('Compare Mode');
    expect(compareFrame).toContain('CC ');
    expect(compareFrame).toContain('AGY');
    expect(compareFrame).toContain('GK ');
    expect(compareFrame).toContain('CDX');

    // Press 'w' -> cycles preview width Auto -> 120 -> 80 -> 60
    stdin.write('w');
    await tick(80);
    expect(lastFrame()).toContain('120 (sim)');
    stdin.write('w');
    await tick(80);
    expect(lastFrame()).toContain('80 (sim)');
    stdin.write('w');
    await tick(80);
    expect(lastFrame()).toContain('60 (sim)');

    unmount();
  });

  it('navigates MainMenu -> LineSelector -> ItemsEditor -> WidgetPicker, triggers unsaved exit guard, and saves via Ctrl+S', async () => {
    const tmp = makeTempDir('xsl-tui-flow-');
    const configPath = path.join(tmp, 'settings.json');
    let exited = false;

    const { lastFrame, stdin, unmount } = render(
      <App
        initialConfig={createDefaultConfig()}
        configPath={configPath}
        homeDir={tmp}
        onExit={() => {
          exited = true;
        }}
      />,
    );
    await tick(100);

    // MainMenu cursor starts on "Edit Lines" -> Enter opens LineSelector
    stdin.write('\r');
    await tick(60);
    expect(lastFrame()).toContain('Edit Lines (2 lines)');

    // Enter opens ItemsEditor for Line 1
    stdin.write('\r');
    await tick(60);
    expect(lastFrame()).toContain('Edit Lines › Line 1 of 2');

    // Press 'a' -> WidgetPicker, filter 'version', Enter inserts it
    stdin.write('a');
    await tick(60);
    expect(lastFrame()).toContain('Add Widget to Line 1');
    stdin.write('version');
    await tick(60);
    stdin.write('\r');
    await tick(80);

    // Now dirty -> header shows unsaved badge
    expect(lastFrame()).toContain('unsaved');

    // Esc back to LineSelector -> Esc back to MainMenu
    stdin.write('\u001B');
    await tick(60);
    stdin.write('\u001B');
    await tick(60);
    expect(lastFrame()).toContain('Main Menu');

    // Ctrl+C while dirty -> opens Unsaved Changes ConfirmModal (does NOT exit immediately)
    stdin.write('\u0003');
    await tick(60);
    expect(exited).toBe(false);
    expect(lastFrame()).toContain('Unsaved Changes');

    // Press 'n' to keep editing
    stdin.write('n');
    await tick(60);
    expect(lastFrame()).toContain('Main Menu');

    // Ctrl+S saves to disk and clears dirty state
    stdin.write('\u0013');
    await tick(80);
    expect(fs.existsSync(configPath)).toBe(true);
    expect(lastFrame()).toContain('Saved to');
    expect(lastFrame()).toContain('saved');

    const savedJson = JSON.parse(fs.readFileSync(configPath, 'utf8')) as {
      lines: Array<Array<{ type: string }>>;
    };
    expect(savedJson.lines[0].some((w) => w.type === 'version')).toBe(true);

    unmount();
  });
});

describe('TUI InstallMenu + InstallDiffModal + DoctorModal (sandboxed homeDir)', () => {
  it('previews diff, confirms write with .bak backup in isolated temp HOME, and opens DoctorModal', async () => {
    const tmpHome = makeTempDir('xsl-tui-install-');
    const claudeDir = path.join(tmpHome, '.claude');
    const claudeSettings = path.join(claudeDir, 'settings.json');
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.writeFileSync(
      claudeSettings,
      JSON.stringify({ theme: 'dark', model: 'claude-opus-5-5' }, null, 2) + '\n',
      'utf8',
    );

    const notifications: string[] = [];

    function Harness() {
      const [locked, setLocked] = React.useState(false);
      return (
        <InputLockProvider inputLocked={locked} setInputLocked={setLocked}>
          <InstallMenu
            homeDir={tmpHome}
            envPath=""
            configPath={path.join(tmpHome, '.config', 'xstatusline', 'settings.json')}
            onImportConfig={() => {}}
            onNotify={(t) => notifications.push(t.text)}
            onBack={() => {}}
          />
        </InputLockProvider>
      );
    }

    const { lastFrame, stdin, unmount } = render(<Harness />);
    // Wait for detectAllHarnesses to populate
    await tick(400);

    const listFrame = lastFrame() ?? '';
    expect(listFrame).toContain('Install & Manage Harnesses');
    expect(listFrame).toContain('Claude Code');

    // Row 0 is Claude Code -> Enter opens InstallDiffModal
    stdin.write('\r');
    await tick(150);

    const diffFrame = lastFrame() ?? '';
    expect(diffFrame).toContain('Confirm Config Update');
    expect(diffFrame).toContain('xstatusline --harness claude');
    expect(diffFrame).toContain('Confirm & Write (with .bak)');

    // Confirm write with Enter
    stdin.write('\r');
    await tick(450);

    // Verify target JSON updated AND .bak backup created in ~/.claude/
    const updated = JSON.parse(fs.readFileSync(claudeSettings, 'utf8')) as {
      theme?: string;
      statusLine?: { type: string; command: string };
    };
    expect(updated.theme).toBe('dark');
    expect(updated.statusLine?.type).toBe('command');
    expect(updated.statusLine?.command).toContain('xstatusline --harness claude');

    const backupFiles = fs
      .readdirSync(claudeDir)
      .filter((name) => name.startsWith('settings.json.') && name.endsWith('.bak'));
    expect(backupFiles.length).toBeGreaterThanOrEqual(1);
    expect(notifications.some((n) => n.includes('claude'))).toBe(true);

    // Press 'D' -> opens DoctorModal and displays benchmark
    stdin.write('D');
    await tick(400);
    const doctorFrame = lastFrame() ?? '';
    expect(doctorFrame).toContain('Doctor Diagnostics');
    expect(doctorFrame).toContain('Benchmark');

    // Esc closes DoctorModal back to InstallMenu
    stdin.write('\u001B');
    await tick(80);
    expect(lastFrame()).toContain('Install & Manage Harnesses');

    unmount();
  });

  it('surfaces load warnings on malformed settings.json, backs up on first Ctrl+S, preserves screen state across Ctrl+C Keep Editing, and returns from LineSelector -> ColorMenu -> LineSelector', async () => {
    const tmp = makeTempDir('xsl-tui-guard-');
    const configPath = path.join(tmp, 'settings.json');
    fs.writeFileSync(configPath, '{ invalid json !!!', 'utf8');

    let exited = false;
    const { lastFrame, stdin, unmount } = render(
      <App
        configPath={configPath}
        homeDir={tmp}
        onExit={() => {
          exited = true;
        }}
      />,
    );
    await tick(120);

    // 1. Startup warning toast is visible for malformed settings.json
    expect(lastFrame() ?? '').toContain('Invalid JSON');

    // 2. MainMenu -> LineSelector -> 'c' jumps directly to ColorMenu -> Esc returns to LineSelector
    stdin.write('\r');
    await tick(60);
    expect(lastFrame() ?? '').toContain('Edit Lines (2 lines)');
    expect(lastFrame() ?? '').toContain('c Colors');

    // Move to Line 2 and press 'c' to open ColorMenu for Line 2
    stdin.write('j');
    await tick(50);
    stdin.write('c');
    await tick(80);
    expect(lastFrame() ?? '').toContain('Edit Colors › Line 2 of 2');

    // Toggle to Background mode and toggle Bold (makes config dirty)
    stdin.write('f');
    await tick(50);
    stdin.write('b');
    await tick(60);
    expect(lastFrame() ?? '').toContain('[Background]');
    expect(lastFrame() ?? '').toContain('unsaved');

    // Ctrl+C opens Unsaved Changes modal; pressing 'n' keeps editing WITHOUT losing Line 2 / Background state!
    stdin.write('\u0003');
    await tick(60);
    expect(exited).toBe(false);
    expect(lastFrame() ?? '').toContain('Unsaved Changes');

    stdin.write('n');
    await tick(80);
    const restoredFrame = lastFrame() ?? '';
    expect(restoredFrame).toContain('Edit Colors › Line 2 of 2');
    expect(restoredFrame).toContain('[Background]');

    // Ctrl+S saves AND creates a .bak of the original broken settings.json
    stdin.write('\u0013');
    await tick(80);
    expect(lastFrame() ?? '').toContain('.bak created');
    const backups = fs.readdirSync(tmp).filter((f) => f.endsWith('.bak'));
    expect(backups.length).toBeGreaterThanOrEqual(1);

    // Making another edit clears the stale "Saved to ..." toast while marking unsaved
    stdin.write('b');
    await tick(60);
    expect(lastFrame() ?? '').toContain('unsaved');
    expect(lastFrame() ?? '').not.toContain('Saved to');

    // Esc from ColorMenu returns to LineSelector (not MainMenu)
    stdin.write('\u001B');
    await tick(80);
    expect(lastFrame() ?? '').toContain('Edit Lines (2 lines)');

    // Double Ctrl+C force-exits while dirty
    stdin.write('\u0003');
    await tick(60);
    expect(exited).toBe(false);
    stdin.write('\u0003');
    await tick(60);
    expect(exited).toBe(true);

    unmount();
  });

  it('handles InstallMenu uninstall, commandMode switch, ccstatusline import, error plans, Codex legacy mode, and Install All Detected guard', async () => {
    const tmpHome = makeTempDir('xsl-tui-install-flows-');
    // Claude: installed
    const claudeDir = path.join(tmpHome, '.claude');
    fs.mkdirSync(claudeDir, { recursive: true });
    const claudeSettings = path.join(claudeDir, 'settings.json');
    fs.writeFileSync(
      claudeSettings,
      JSON.stringify({
        statusLine: { type: 'command', command: 'xstatusline --harness claude' },
      }),
      'utf8',
    );
    // AGY: malformed JSON -> error state!
    const agyDir = path.join(tmpHome, '.gemini', 'antigravity-cli');
    fs.mkdirSync(agyDir, { recursive: true });
    fs.writeFileSync(path.join(agyDir, 'settings.json'), '{ broken json', 'utf8');

    // Valid ccstatusline config for import test
    const ccDir = path.join(tmpHome, '.config', 'ccstatusline');
    fs.mkdirSync(ccDir, { recursive: true });
    fs.writeFileSync(
      path.join(ccDir, 'settings.json'),
      JSON.stringify({ version: 3, lines: [[{ id: '1', type: 'model' }]] }),
      'utf8',
    );

    const toasts: ToastMessage[] = [];
    let importedCfg: StatuslineConfig | null = null;
    const legacyCodexCfg: StatuslineConfig = {
      ...createDefaultConfig(),
      overrides: {
        ...createDefaultConfig().overrides,
        codex: { codex: { mode: 'legacy' } },
      },
    };

    function Harness() {
      const [locked, setLocked] = React.useState(false);
      return (
        <InputLockProvider inputLocked={locked} setInputLocked={setLocked}>
          <InstallMenu
            config={legacyCodexCfg}
            homeDir={tmpHome}
            envPath=""
            configPath={path.join(tmpHome, '.config', 'xstatusline', 'settings.json')}
            onImportConfig={(cfg) => {
              importedCfg = cfg;
            }}
            onNotify={(t) => toasts.push(t)}
            onBack={() => {}}
          />
        </InputLockProvider>
      );
    }

    const { lastFrame, stdin, unmount } = render(<Harness />);
    await tick(450);

    // Switch commandMode with Right Arrow: global -> npx
    stdin.write('\u001B[C');
    await tick(60);
    expect(lastFrame() ?? '').toContain('npx');

    // Press 'I' to import ccstatusline config
    stdin.write('I');
    await tick(80);
    expect(importedCfg).not.toBeNull();
    expect(toasts.some((t) => t.kind === 'success' && t.text.includes('Imported'))).toBe(true);

    // Press 'Enter' on Row 0 (Claude — already installed) -> opens Removal diff modal
    stdin.write('\r');
    await tick(150);
    expect(lastFrame() ?? '').toContain('Confirm Config Removal');
    stdin.write('y');
    await tick(450);
    const afterUninstall = JSON.parse(fs.readFileSync(claudeSettings, 'utf8')) as {
      statusLine?: unknown;
    };
    expect(afterUninstall.statusLine).toBeUndefined();
    expect(toasts.some((t) => t.kind === 'success' && t.text.includes('Uninstalled'))).toBe(true);

    // Move to Row 1 (AGY — broken JSON) -> Enter surfaces error toast instead of blank diff modal
    toasts.length = 0;
    stdin.write('j');
    await tick(50);
    stdin.write('\r');
    await tick(150);
    expect(lastFrame() ?? '').not.toContain('Confirm Config Update');
    expect(toasts.some((t) => t.kind === 'error')).toBe(true);

    // Move to Row 3 (Codex) -> Enter plans Legacy [tui].status_line matching configured codex.mode!
    stdin.write('j');
    await tick(50);
    stdin.write('j');
    await tick(50);
    stdin.write('\r');
    await tick(150);
    const codexDiff = lastFrame() ?? '';
    expect(codexDiff).toContain('Confirm Config Update');
    expect(codexDiff).toContain('status_line_use_colors');
    stdin.write('n');
    await tick(80);

    // Open DoctorModal and confirm AGY error details are shown
    stdin.write('D');
    await tick(450);
    const doctorFrame = lastFrame() ?? '';
    expect(doctorFrame).toContain('Doctor Diagnostics');
    expect(doctorFrame).toContain('↳');
    stdin.write('\u001B');
    await tick(80);

    unmount();
  });

  it('never targets undetected harnesses when pressing A (Install All Detected)', async () => {
    const tmpHome = makeTempDir('xsl-tui-install-all-guard-');
    const emptyBinDir = makeTempDir('xsl-empty-path-');
    const prevPath = process.env.PATH;
    process.env.PATH = emptyBinDir;

    const toasts: ToastMessage[] = [];
    try {
      function Harness() {
        const [locked, setLocked] = React.useState(false);
        return (
          <InputLockProvider inputLocked={locked} setInputLocked={setLocked}>
            <InstallMenu
              config={createDefaultConfig()}
              homeDir={tmpHome}
              onImportConfig={() => {}}
              onNotify={(t) => toasts.push(t)}
              onBack={() => {}}
            />
          </InputLockProvider>
        );
      }

      const { lastFrame, stdin, unmount } = render(<Harness />);
      await tick(250);

      // Press 'A' when 0 binaries are detected -> shows info toast and does NOT open diff modal
      stdin.write('A');
      await tick(100);
      expect(lastFrame() ?? '').not.toContain('Confirm Batch Config Update');
      expect(lastFrame() ?? '').not.toContain('Confirm Config Update');
      expect(
        toasts.some((t) => t.kind === 'info' && t.text.includes('No CLI harnesses detected')),
      ).toBe(true);

      unmount();
    } finally {
      process.env.PATH = prevPath;
    }
  });
});
