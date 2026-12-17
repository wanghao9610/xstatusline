import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import React from 'react';
import { render } from 'ink-testing-library';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ClipboardProvider } from '../../src/commands/clipboard.js';
import { createDefaultConfig } from '../../src/config/defaults.js';
import type { StatuslineConfig } from '../../src/config/schema.js';
import { decodeShareCode, encodeShareCode, findCustomCommands } from '../../src/config/transfer.js';
import { stripAnsiCodes } from '../../src/render/width.js';
import { App } from '../../src/tui/App.js';
import { ImportSecurityModal } from '../../src/tui/components/ImportSecurityModal.js';
import { InstallMenu } from '../../src/tui/components/InstallMenu.js';
import {
  TextInputModal,
  sliceTailToWidth,
  stripSurroundingQuotes,
} from '../../src/tui/components/TextInputModal.js';
import { TransferMenu, type TransferImportMeta } from '../../src/tui/components/TransferMenu.js';
import { InputLockProvider } from '../../src/tui/hooks/useSafeInput.js';
import type { ToastMessage } from '../../src/tui/state/store.js';

const tick = async (ms = 50): Promise<void> => {
  await new Promise<void>((resolve) => setTimeout(resolve, ms));
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
};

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

function createMockClipboard(initial = ''): {
  provider: ClipboardProvider;
  getValue: () => string;
  setValue: (next: string) => void;
} {
  let content = initial;
  return {
    provider: {
      read: () => ({ ok: true, text: content, tool: 'mock' }),
      write: (text: string) => {
        content = text;
        return { ok: true, tool: 'mock' };
      },
    },
    getValue: () => content,
    setValue: (next: string) => {
      content = next;
    },
  };
}

function createFailingClipboard(error = 'clipboard tool unavailable'): ClipboardProvider {
  return {
    read: () => ({ ok: false, error }),
    write: () => ({ ok: false, error }),
  };
}

function makeConfigWithCommands(): StatuslineConfig {
  const base = createDefaultConfig();
  return {
    ...base,
    theme: 'nord',
    lines: [
      [
        { id: '1', type: 'model' },
        { id: '2', type: 'custom-command', command: 'echo global-cmd' },
      ],
      [{ id: '3', type: 'custom-command', command: 'whoami' }],
    ],
    overrides: {
      ...base.overrides,
      claude: {
        lines: [[{ id: 'c1', type: 'custom-command', command: 'git status -s' }]],
      },
    },
  };
}

function renderWithInputLock(element: React.ReactElement) {
  function Wrapper() {
    const [locked, setLocked] = React.useState(false);
    return (
      <InputLockProvider inputLocked={locked} setInputLocked={setLocked}>
        {element}
      </InputLockProvider>
    );
  }
  return render(<Wrapper />);
}

describe('TextInputModal — Path Quoting, Multiline Paste, Grapheme Backspace & Sliding Tail', () => {
  it('strips matching surrounding quotes and computes grapheme-safe sliding tail', () => {
    expect(stripSurroundingQuotes(`  '/tmp/my config.json'  `)).toBe('/tmp/my config.json');
    expect(stripSurroundingQuotes(`"/Users/demo/settings.json"`)).toBe('/Users/demo/settings.json');
    expect(stripSurroundingQuotes(`  ./plain.json  `)).toBe('./plain.json');

    const tail = sliceTailToWidth('abcdefghijklmnopqrstuvwxyz', 10);
    expect(tail).toBe('…rstuvwxyz');
  });

  it('supports Ctrl+U clear, emoji backspace, multiline paste chunks, inline validation retry, and Esc cancel', async () => {
    const submitted: string[] = [];
    let cancelled = false;

    const { lastFrame, stdin, unmount } = renderWithInputLock(
      <TextInputModal
        title="Paste Payload"
        label="Input"
        initialValue="hello🚀"
        allowMultilinePaste
        validate={(val) => (val.trim().length === 0 ? 'Cannot be empty' : null)}
        onSubmit={(val) => submitted.push(val)}
        onCancel={() => {
          cancelled = true;
        }}
      />,
    );
    await tick();

    // Backspace deletes full emoji grapheme cluster cleanly
    stdin.write('\u007F');
    await tick();
    expect(stripAnsiCodes(lastFrame() ?? '')).toContain('hello_');

    // Ctrl+U clears input; submitting empty shows inline error without closing modal
    stdin.write('\u0015');
    await tick();
    stdin.write('\r');
    await tick();
    expect(submitted).toEqual([]);
    expect(stripAnsiCodes(lastFrame() ?? '')).toContain('Cannot be empty');

    // Multiline paste chunk with CRLF is normalized and preserved (not dropped by isPrintableInput)
    stdin.write('{\r\n  "theme": "dracula"\r\n}');
    await tick();
    expect(stripAnsiCodes(lastFrame() ?? '')).not.toContain('Cannot be empty');
    stdin.write('\r');
    await tick();
    expect(submitted).toEqual(['{\n  "theme": "dracula"\n}']);

    // Esc cancels
    stdin.write('\u001B');
    await tick();
    expect(cancelled).toBe(true);

    unmount();
  });
});

describe('TransferMenu — Export Flows (JSON File, Share Code, Clipboard & Strip Toggle)', () => {
  it('exports live draft to a JSON file, confirms overwrite, and creates a .bak backup', async () => {
    const tmp = makeTempDir('xsl-tui-export-file-');
    const targetFile = path.join(tmp, 'my-statusline.json');
    const draft: StatuslineConfig = {
      ...createDefaultConfig(),
      theme: 'nord',
    };
    const toasts: ToastMessage[] = [];

    const { lastFrame, stdin, unmount } = renderWithInputLock(
      <TransferMenu
        config={draft}
        isDirty={true}
        homeDir={tmp}
        width={96}
        onImportConfig={() => {}}
        onNotify={(t) => toasts.push(t)}
        onBack={() => {}}
      />,
    );
    await tick();

    expect(stripAnsiCodes(lastFrame() ?? '')).toContain('[Draft (unsaved)]');

    // Row 0: Export to JSON File -> Enter opens TextInputModal with default path
    stdin.write('\r');
    await tick();
    expect(stripAnsiCodes(lastFrame() ?? '')).toContain('Export Configuration to JSON File');
    expect(stripAnsiCodes(lastFrame() ?? '')).toContain('./xstatusline-config.json');

    // Clear with Ctrl+U, enter quoted dragged path (verifies trimQuotes), submit
    stdin.write('\u0015');
    await tick();
    stdin.write(`"${targetFile}"`);
    await tick();
    stdin.write('\r');
    await tick(80);

    expect(fs.existsSync(targetFile)).toBe(true);
    const written = JSON.parse(fs.readFileSync(targetFile, 'utf8')) as StatuslineConfig;
    expect(written.theme).toBe('nord');
    expect(toasts.some((t) => t.kind === 'success' && t.text.includes(targetFile))).toBe(true);

    // Export again to the same existing file -> opens ConfirmModal -> confirm creates .bak
    toasts.length = 0;
    stdin.write('\r');
    await tick();
    stdin.write('\u0015');
    await tick();
    stdin.write(targetFile);
    await tick();
    stdin.write('\r');
    await tick();

    const confirmFrame = stripAnsiCodes(lastFrame() ?? '');
    expect(confirmFrame).toContain('Overwrite Existing File?');
    expect(confirmFrame).toContain('Overwrite (with .bak)');

    stdin.write('y');
    await tick(80);

    const backups = fs
      .readdirSync(tmp)
      .filter((name) => name.startsWith('my-statusline.json.') && name.endsWith('.bak'));
    expect(backups.length).toBeGreaterThanOrEqual(1);
    expect(toasts.some((t) => t.kind === 'success' && t.text.includes('.bak created'))).toBe(true);

    unmount();
  });

  it('copies share code and JSON to clipboard, toggles Strip Custom Commands, and falls back to inline viewer card when clipboard fails', async () => {
    const cfgWithCmds = makeConfigWithCommands();
    const mockCb = createMockClipboard();
    const toasts: ToastMessage[] = [];

    // 1. Working clipboard + Strip Custom Commands toggle
    {
      const { lastFrame, stdin, unmount } = renderWithInputLock(
        <TransferMenu
          config={cfgWithCmds}
          isDirty={false}
          width={96}
          clipboard={mockCb.provider}
          onImportConfig={() => {}}
          onNotify={(t) => toasts.push(t)}
          onBack={() => {}}
        />,
      );
      await tick();

      const initialFrame = stripAnsiCodes(lastFrame() ?? '');
      expect(initialFrame).toContain('[Saved]');
      expect(initialFrame).toContain('[OFF]');
      expect(initialFrame).toContain('3 custom cmds in draft');

      // Row 1: Copy Share Code (strip OFF -> keeps custom commands)
      stdin.write('j');
      await tick();
      stdin.write('\r');
      await tick();

      const rawCode = mockCb.getValue();
      expect(rawCode.startsWith('xsl1:')).toBe(true);
      expect(findCustomCommands(decodeShareCode(rawCode).config)).toHaveLength(3);
      expect(toasts.some((t) => t.kind === 'success' && t.text.includes('Copied share code'))).toBe(
        true,
      );

      // Row 2: Copy JSON to Clipboard
      toasts.length = 0;
      stdin.write('j');
      await tick();
      stdin.write('\r');
      await tick();
      const copiedJson = JSON.parse(mockCb.getValue()) as StatuslineConfig;
      expect(copiedJson.theme).toBe('nord');
      expect(toasts.some((t) => t.kind === 'success' && t.text.includes('Copied JSON'))).toBe(true);

      // Row 3: Toggle Strip Custom Commands ON via Space
      stdin.write('j');
      await tick();
      stdin.write(' ');
      await tick();
      expect(stripAnsiCodes(lastFrame() ?? '')).toContain('[ON]');

      // Move back up to Row 1 (Copy Share Code) -> exported share code has 0 custom commands!
      stdin.write('k');
      await tick();
      stdin.write('k');
      await tick();
      stdin.write('\r');
      await tick();

      const strippedCode = mockCb.getValue();
      expect(strippedCode.startsWith('xsl1:')).toBe(true);
      expect(findCustomCommands(decodeShareCode(strippedCode).config)).toHaveLength(0);

      unmount();
    }

    // 2. Failing clipboard -> Share Code opens inline viewer card, Copy JSON warns with file-export hint
    {
      const failToasts: ToastMessage[] = [];
      const { lastFrame, stdin, unmount } = renderWithInputLock(
        <TransferMenu
          config={cfgWithCmds}
          isDirty={false}
          width={90}
          clipboard={createFailingClipboard('pbcopy missing')}
          onImportConfig={() => {}}
          onNotify={(t) => failToasts.push(t)}
          onBack={() => {}}
        />,
      );
      await tick();

      // Row 1: Copy Share Code -> opens inline ShareCodeViewer displaying full xsl1:... code
      stdin.write('j');
      await tick();
      stdin.write('\r');
      await tick();

      const viewerFrame = stripAnsiCodes(lastFrame() ?? '');
      expect(viewerFrame).toContain('Clipboard Unavailable — Copy Manually');
      expect(viewerFrame).toContain('xsl1:');
      const expectedCode = encodeShareCode(cfgWithCmds);
      // Extract wrapped xsl1:... lines inside the viewer card
      const viewerLines = viewerFrame.split('\n');
      const startLineIdx = viewerLines.findIndex((l) => l.includes('xsl1:'));
      const closeLineIdx = viewerLines.findIndex((l) => l.includes('[Enter / Esc] Close'));
      const reconstructed = viewerLines
        .slice(startLineIdx, closeLineIdx)
        .map((l) => l.replace(/[│\s]/g, ''))
        .join('');
      expect(reconstructed).toBe(expectedCode);

      // Esc closes viewer back to TransferMenu
      stdin.write('\u001B');
      await tick();
      expect(stripAnsiCodes(lastFrame() ?? '')).toContain('Export / Import Config');

      // Row 2: Copy JSON -> warns clipboard unavailable and suggests Export to JSON File
      stdin.write('j');
      await tick();
      stdin.write('\r');
      await tick();
      expect(
        failToasts.some(
          (t) =>
            t.kind === 'warn' &&
            t.text.includes('Clipboard unavailable') &&
            t.text.includes('Export to JSON File'),
        ),
      ).toBe(true);

      unmount();
    }
  });
});

describe('TransferMenu — Import Flows (File Retry, Clipboard, Multiline Paste) & ImportSecurityModal', () => {
  it('imports from file with inline error retry on missing path and expands ~ via homeDir', async () => {
    const tmpHome = makeTempDir('xsl-tui-import-file-');
    const savedFile = path.join(tmpHome, 'dracula.json');
    const exportedCfg: StatuslineConfig = {
      ...createDefaultConfig(),
      theme: 'dracula',
      lines: [[{ id: '1', type: 'model' }]],
    };
    fs.writeFileSync(savedFile, JSON.stringify(exportedCfg, null, 2), 'utf8');

    let imported: StatuslineConfig | null = null;
    let importMeta: TransferImportMeta | undefined;
    const toasts: ToastMessage[] = [];

    const { lastFrame, stdin, unmount } = renderWithInputLock(
      <TransferMenu
        config={createDefaultConfig()}
        isDirty={false}
        homeDir={tmpHome}
        width={96}
        onImportConfig={(cfg, meta) => {
          imported = cfg;
          importMeta = meta;
        }}
        onNotify={(t) => toasts.push(t)}
        onBack={() => {}}
      />,
    );
    await tick();

    // Navigate to Row 4: Import from File
    for (let i = 0; i < 4; i += 1) {
      stdin.write('j');
      await tick(25);
    }
    stdin.write('\r');
    await tick();

    // Invalid path keeps modal open with inline error
    stdin.write(path.join(tmpHome, 'does-not-exist.json'));
    await tick();
    stdin.write('\r');
    await tick();
    expect(imported).toBeNull();
    expect(stripAnsiCodes(lastFrame() ?? '')).toContain('Config file not found');

    // Clear with Ctrl+U and enter ~/dracula.json -> succeeds!
    stdin.write('\u0015');
    await tick();
    stdin.write('~/dracula.json');
    await tick();
    stdin.write('\r');
    await tick(60);

    expect(imported).not.toBeNull();
    expect(imported!.theme).toBe('dracula');
    expect(importMeta?.detectedFormat).toBe('xstatusline-json');
    expect(
      toasts.some((t) => t.kind === 'success' && t.text.includes('Press Ctrl+S to save')),
    ).toBe(true);

    unmount();
  });

  it('imports auto-detected share code from clipboard and multiline JSON via Paste modal', async () => {
    const shareCfg: StatuslineConfig = {
      ...createDefaultConfig(),
      theme: 'tokyo-night',
      lines: [[{ id: '1', type: 'git-branch' }]],
    };
    const mockCb = createMockClipboard(encodeShareCode(shareCfg));
    const importedConfigs: StatuslineConfig[] = [];
    const toasts: ToastMessage[] = [];

    const { lastFrame, stdin, unmount } = renderWithInputLock(
      <TransferMenu
        config={createDefaultConfig()}
        isDirty={false}
        width={96}
        clipboard={mockCb.provider}
        onImportConfig={(cfg) => importedConfigs.push(cfg)}
        onNotify={(t) => toasts.push(t)}
        onBack={() => {}}
      />,
    );
    await tick();

    // Row 5: Import from Clipboard
    for (let i = 0; i < 5; i += 1) {
      stdin.write('j');
      await tick(25);
    }
    stdin.write('\r');
    await tick(60);

    expect(importedConfigs).toHaveLength(1);
    expect(importedConfigs[0]!.theme).toBe('tokyo-night');
    expect(toasts.some((t) => t.kind === 'success' && t.text.includes('share code'))).toBe(true);

    // Row 6: Paste Share Code / JSON (invalid retry -> multiline pretty JSON paste)
    stdin.write('j');
    await tick();
    stdin.write('\r');
    await tick();

    stdin.write('{ invalid json');
    await tick();
    stdin.write('\r');
    await tick();
    expect(importedConfigs).toHaveLength(1);
    expect(stripAnsiCodes(lastFrame() ?? '')).toContain('Failed to parse config JSON');

    stdin.write('\u0015');
    await tick();
    const multilineJson = JSON.stringify(
      { theme: 'gruvbox', lines: [[{ id: '1', type: 'model' }]] },
      null,
      2,
    );
    stdin.write(multilineJson);
    await tick();
    stdin.write('\r');
    await tick(60);

    expect(importedConfigs).toHaveLength(2);
    expect(importedConfigs[1]!.theme).toBe('gruvbox');

    // Also verify pasting a line-wrapped xsl1:... share code containing CRLF newlines
    stdin.write('\r');
    await tick();
    const rawCode = encodeShareCode({
      ...createDefaultConfig(),
      theme: 'minimal',
      lines: [[{ id: '1', type: 'cwd' }]],
    });
    const wrappedCode = `${rawCode.slice(0, 24)}\r\n${rawCode.slice(24)}`;
    stdin.write(wrappedCode);
    await tick();
    stdin.write('\r');
    await tick(60);

    expect(importedConfigs).toHaveLength(3);
    expect(importedConfigs[2]!.theme).toBe('minimal');

    unmount();
  });

  it('opens ImportSecurityModal when imported config contains custom-command and supports Strip (S), Keep (A), Cancel (Esc), and overflow cap', async () => {
    const dangerousCfg = makeConfigWithCommands();
    const mockCb = createMockClipboard(encodeShareCode(dangerousCfg));

    // 1. Strip & Load via default Enter (or S)
    {
      let imported: StatuslineConfig | null = null;
      const toasts: ToastMessage[] = [];
      const { lastFrame, stdin, unmount } = renderWithInputLock(
        <TransferMenu
          config={createDefaultConfig()}
          isDirty={false}
          width={96}
          clipboard={mockCb.provider}
          onImportConfig={(cfg) => {
            imported = cfg;
          }}
          onNotify={(t) => toasts.push(t)}
          onBack={() => {}}
        />,
      );
      await tick();

      // Row 5: Import from Clipboard
      for (let i = 0; i < 5; i += 1) {
        stdin.write('j');
        await tick(20);
      }
      stdin.write('\r');
      await tick();

      const modalFrame = stripAnsiCodes(lastFrame() ?? '');
      expect(modalFrame).toContain('Security Review: 3 Custom Shell Commands Detected');
      expect(modalFrame).toContain('echo global-cmd');
      expect(modalFrame).toContain('whoami');
      expect(modalFrame).toContain('git status -s');
      expect(modalFrame).toContain('[global L1]');
      expect(modalFrame).toContain('[claude L1]');
      expect(imported).toBeNull();

      // Default selected is choice 0 (Strip & Load) -> press Enter
      stdin.write('\r');
      await tick(60);

      expect(imported).not.toBeNull();
      expect(imported!.theme).toBe('nord');
      expect(findCustomCommands(imported!)).toHaveLength(0);
      expect(toasts.some((t) => t.kind === 'success' && t.text.includes('stripped 3'))).toBe(true);

      unmount();
    }

    // 2. Trust & Keep via shortcut 'A'
    {
      let imported: StatuslineConfig | null = null;
      const { stdin, unmount } = renderWithInputLock(
        <TransferMenu
          config={createDefaultConfig()}
          isDirty={false}
          width={96}
          clipboard={mockCb.provider}
          onImportConfig={(cfg) => {
            imported = cfg;
          }}
          onNotify={() => {}}
          onBack={() => {}}
        />,
      );
      await tick();

      for (let i = 0; i < 5; i += 1) {
        stdin.write('j');
        await tick(20);
      }
      stdin.write('\r');
      await tick();
      stdin.write('A');
      await tick(60);

      expect(imported).not.toBeNull();
      expect(findCustomCommands(imported!)).toHaveLength(3);
      unmount();
    }

    // 3. Cancel via Esc -> does NOT call onImportConfig
    {
      let imported: StatuslineConfig | null = null;
      const toasts: ToastMessage[] = [];
      const { stdin, unmount } = renderWithInputLock(
        <TransferMenu
          config={createDefaultConfig()}
          isDirty={false}
          width={96}
          clipboard={mockCb.provider}
          onImportConfig={(cfg) => {
            imported = cfg;
          }}
          onNotify={(t) => toasts.push(t)}
          onBack={() => {}}
        />,
      );
      await tick();

      for (let i = 0; i < 5; i += 1) {
        stdin.write('j');
        await tick(20);
      }
      stdin.write('\r');
      await tick();
      stdin.write('\u001B');
      await tick(60);

      expect(imported).toBeNull();
      expect(toasts.some((t) => t.kind === 'info' && t.text.includes('cancelled'))).toBe(true);
      unmount();
    }

    // 4. Compact overflow display ("… +N more") in ImportSecurityModal
    {
      const manyCommands = Array.from({ length: 6 }, (_, i) => ({
        scope: 'global' as const,
        lineIndex: 0,
        widgetIndex: i,
        widgetId: `cmd-${i}`,
        command: `echo cmd-${i}`,
      }));
      const { lastFrame, unmount } = renderWithInputLock(
        <ImportSecurityModal
          result={{
            config: dangerousCfg,
            detectedFormat: 'xstatusline-json',
            sourceVersion: 1,
            mappedWidgets: 6,
            skippedWidgets: 0,
            warnings: [],
            customCommands: manyCommands,
          }}
          compact={true}
          width={76}
          onStripAndLoad={() => {}}
          onTrustAndLoad={() => {}}
          onCancel={() => {}}
        />,
      );
      await tick();
      expect(stripAnsiCodes(lastFrame() ?? '')).toContain('+4 more custom commands');
      unmount();
    }
  });

  it('supports Merge vs Replace All mode (preserves untouched keys/lines and gates/strips only newly introduced custom commands)', async () => {
    const baseCfg: StatuslineConfig = {
      ...createDefaultConfig(),
      theme: 'nord',
      defaultPaddingSide: 'left',
      powerline: {
        ...createDefaultConfig().powerline,
        style: 'round',
      },
      lines: [
        [
          { id: 'local-1', type: 'custom-text', text: 'KEEP_ME' },
          { id: 'local-cmd', type: 'custom-command', command: 'echo pre-existing-global' },
        ],
      ],
      overrides: {
        ...createDefaultConfig().overrides,
        claude: {
          lines: [[{ id: 'c-local', type: 'custom-command', command: 'echo pre-existing-claude' }]],
        },
      },
    };

    // 1. Toggle to Merge mode with 'm' and import a partial JSON overlay (theme + minimalistMode only)
    {
      const partialPatch = JSON.stringify({ theme: 'one-dark', minimalistMode: true });
      const mockCb = createMockClipboard(partialPatch);
      let imported: StatuslineConfig | null = null;
      let meta: TransferImportMeta | undefined;
      const toasts: ToastMessage[] = [];

      const { lastFrame, stdin, unmount } = renderWithInputLock(
        <TransferMenu
          config={baseCfg}
          isDirty={false}
          width={96}
          clipboard={mockCb.provider}
          onImportConfig={(cfg, m) => {
            imported = cfg;
            meta = m;
          }}
          onNotify={(t) => toasts.push(t)}
          onBack={() => {}}
        />,
      );
      await tick();

      expect(stripAnsiCodes(lastFrame() ?? '')).toContain('[Replace All]');

      // Press 'm' -> switches to Merge mode immediately
      stdin.write('m');
      await tick();
      const mergeFrame = stripAnsiCodes(lastFrame() ?? '');
      expect(mergeFrame).toContain('[Merge]');
      expect(mergeFrame).toContain('Preserves untouched settings');

      // Row 5: Import from Clipboard -> merges cleanly without triggering ImportSecurityModal (no new commands!)
      for (let i = 0; i < 5; i += 1) {
        stdin.write('j');
        await tick(20);
      }
      stdin.write('\r');
      await tick(60);

      expect(imported).not.toBeNull();
      expect(imported!.theme).toBe('one-dark');
      expect(imported!.minimalistMode).toBe(true);
      // Untouched settings, lines, and local custom commands are preserved!
      expect(imported!.defaultPaddingSide).toBe('left');
      expect(imported!.powerline.style).toBe('round');
      expect(imported!.lines[0]?.[0]?.text).toBe('KEEP_ME');
      expect(findCustomCommands(imported!).map((c) => c.command)).toEqual([
        'echo pre-existing-global',
        'echo pre-existing-claude',
      ]);
      expect(meta?.importMode).toBe('merge');
      expect(meta?.updatedKeys).toEqual(['theme', 'minimalistMode']);
      expect(toasts.some((t) => t.kind === 'success' && t.text.includes('Merged'))).toBe(true);

      unmount();
    }

    // 2. Merge mode introducing a NEW custom-command alongside a pre-existing command:
    //    ImportSecurityModal lists ONLY the new command; Strip (S) removes ONLY the new command and preserves pre-existing local commands!
    {
      const incomingWithNewCmd = JSON.stringify({
        theme: 'monokai',
        lines: [
          [
            { id: 'local-cmd', type: 'custom-command', command: 'echo pre-existing-global' },
            { id: 'new-cmd', type: 'custom-command', command: 'echo newly-introduced-cmd' },
            { id: 'm1', type: 'model' },
          ],
        ],
      });
      const mockCb = createMockClipboard(incomingWithNewCmd);
      let imported: StatuslineConfig | null = null;
      let meta: TransferImportMeta | undefined;
      const toasts: ToastMessage[] = [];

      const { lastFrame, stdin, unmount } = renderWithInputLock(
        <TransferMenu
          config={baseCfg}
          isDirty={false}
          width={96}
          clipboard={mockCb.provider}
          onImportConfig={(cfg, m) => {
            imported = cfg;
            meta = m;
          }}
          onNotify={(t) => toasts.push(t)}
          onBack={() => {}}
        />,
      );
      await tick();

      // Navigate to Row 7 (Import Mode) and toggle with Space -> Merge
      for (let i = 0; i < 7; i += 1) {
        stdin.write('j');
        await tick(20);
      }
      stdin.write(' ');
      await tick();
      expect(stripAnsiCodes(lastFrame() ?? '')).toContain('[Merge]');

      // Move up 2 rows to Row 5 (Import from Clipboard) and press Enter
      stdin.write('k');
      await tick(20);
      stdin.write('k');
      await tick(20);
      stdin.write('\r');
      await tick();

      const secFrame = stripAnsiCodes(lastFrame() ?? '');
      expect(secFrame).toContain('Security Review: 1 Custom Shell Command Detected');
      expect(secFrame).toContain('Mode: Merge');
      expect(secFrame).toContain('echo newly-introduced-cmd');
      expect(secFrame).not.toContain('echo pre-existing-global');
      expect(secFrame).not.toContain('echo pre-existing-claude');
      expect(imported).toBeNull();

      // Press 'S' (Strip) -> removes ONLY echo newly-introduced-cmd, keeping both pre-existing commands!
      stdin.write('S');
      await tick(60);

      expect(imported).not.toBeNull();
      expect(imported!.theme).toBe('monokai');
      expect(imported!.defaultPaddingSide).toBe('left');
      expect(findCustomCommands(imported!).map((c) => c.command)).toEqual([
        'echo pre-existing-global',
        'echo pre-existing-claude',
      ]);
      expect(imported!.lines[0]?.some((w) => w.type === 'model')).toBe(true);
      expect(meta?.importMode).toBe('merge');
      expect(meta?.strippedCommandsCount).toBe(1);
      expect(toasts.some((t) => t.kind === 'success' && t.text.includes('stripped 1 new'))).toBe(
        true,
      );

      unmount();
    }

    // 3. Merge mode Trust (A) keeps both newly introduced and pre-existing custom commands
    {
      const incomingWithNewCmd = JSON.stringify({
        lines: [
          [
            { id: 'm1', type: 'model' },
            { id: 'new-cmd', type: 'custom-command', command: 'echo trusted-new-cmd' },
          ],
        ],
      });
      const mockCb = createMockClipboard(incomingWithNewCmd);
      let imported: StatuslineConfig | null = null;

      const { stdin, unmount } = renderWithInputLock(
        <TransferMenu
          config={baseCfg}
          isDirty={false}
          width={96}
          clipboard={mockCb.provider}
          onImportConfig={(cfg) => {
            imported = cfg;
          }}
          onNotify={() => {}}
          onBack={() => {}}
        />,
      );
      await tick();

      stdin.write('m');
      await tick();
      for (let i = 0; i < 5; i += 1) {
        stdin.write('j');
        await tick(20);
      }
      stdin.write('\r');
      await tick();
      stdin.write('A');
      await tick(60);

      expect(imported).not.toBeNull();
      expect(findCustomCommands(imported!).map((c) => c.command)).toEqual([
        'echo trusted-new-cmd',
        'echo pre-existing-claude',
      ]);
      expect(imported!.theme).toBe('nord');
      unmount();
    }
  });
});

describe('InstallMenu [I] ccstatusline Security Review & Full App Integration', () => {
  it('opens ImportSecurityModal in InstallMenu when ccstatusline settings contain custom-command widgets', async () => {
    const tmpHome = makeTempDir('xsl-tui-install-sec-');
    const ccDir = path.join(tmpHome, '.config', 'ccstatusline');
    fs.mkdirSync(ccDir, { recursive: true });
    fs.writeFileSync(
      path.join(ccDir, 'settings.json'),
      JSON.stringify({
        version: 3,
        lines: [
          [
            { id: '1', type: 'model' },
            { id: '2', type: 'custom-command', commandPath: 'echo from-ccstatusline' },
          ],
        ],
      }),
      'utf8',
    );

    let importedCfg: StatuslineConfig | null = null;
    const toasts: ToastMessage[] = [];

    const { lastFrame, stdin, unmount } = renderWithInputLock(
      <InstallMenu
        config={createDefaultConfig()}
        homeDir={tmpHome}
        envPath=""
        onImportConfig={(cfg) => {
          importedCfg = cfg;
        }}
        onNotify={(t) => toasts.push(t)}
        onBack={() => {}}
      />,
    );
    await tick(350);

    // Press 'I' -> opens ImportSecurityModal instead of importing silently
    stdin.write('I');
    await tick(80);
    const frame = stripAnsiCodes(lastFrame() ?? '');
    expect(frame).toContain('Security Review: 1 Custom Shell Command Detected');
    expect(frame).toContain('echo from-ccstatusline');
    expect(importedCfg).toBeNull();

    // Press 'S' -> strips command and loads safe config
    stdin.write('S');
    await tick(80);
    expect(importedCfg).not.toBeNull();
    expect(findCustomCommands(importedCfg!)).toHaveLength(0);
    expect(importedCfg!.lines[0].some((w) => w.type === 'model')).toBe(true);
    expect(toasts.some((t) => t.kind === 'success' && t.text.includes('stripped 1'))).toBe(true);

    unmount();
  });

  it('navigates App MainMenu -> TransferMenu -> imports config -> updates live preview + dirty badge -> Ctrl+S creates .bak and saves', async () => {
    const tmp = makeTempDir('xsl-tui-app-transfer-');
    const configPath = path.join(tmp, 'settings.json');
    const originalConfig: StatuslineConfig = {
      ...createDefaultConfig(),
      theme: 'catppuccin-mocha',
      lines: [[{ id: 'old-1', type: 'custom-text', text: 'ORIGINAL_BANNER' }]],
    };
    fs.writeFileSync(configPath, `${JSON.stringify(originalConfig, null, 2)}\n`, 'utf8');

    const incomingConfig: StatuslineConfig = {
      ...createDefaultConfig(),
      theme: 'nord',
      lines: [[{ id: 'new-1', type: 'custom-text', text: 'IMPORTED_LIVE_TAG' }]],
    };
    const mockCb = createMockClipboard(encodeShareCode(incomingConfig));

    const { lastFrame, stdin, unmount } = render(
      <App configPath={configPath} homeDir={tmp} clipboard={mockCb.provider} />,
    );
    await tick(150);

    expect(stripAnsiCodes(lastFrame() ?? '')).toContain('ORIGINAL_BANNER');
    expect(stripAnsiCodes(lastFrame() ?? '')).toContain('Export / Import Config');

    // Clean MainMenu has 9 items (index 7 = Export / Import Config, index 8 = Exit)
    // Pressing 'k' twice wraps from 0 -> 8 -> 7
    stdin.write('k');
    await tick(40);
    stdin.write('k');
    await tick(40);
    expect(stripAnsiCodes(lastFrame() ?? '')).toContain('❯ 📦 Export / Import Config');

    // Enter TransferMenu
    stdin.write('\r');
    await tick(80);
    expect(stripAnsiCodes(lastFrame() ?? '')).toContain('Export / Import Config');

    // Also verify typing '2' inside TextInputModal does NOT switch preview harness to AGY!
    stdin.write('\r'); // Open Export to JSON File modal
    await tick(60);
    stdin.write('2');
    await tick(60);
    expect(stripAnsiCodes(lastFrame() ?? '')).toContain('[1:Claude]*');
    stdin.write('\u001B'); // Close modal
    await tick(60);

    // Move to Row 5 (Import from Clipboard) and press Enter
    for (let i = 0; i < 5; i += 1) {
      stdin.write('j');
      await tick(25);
    }
    stdin.write('\r');
    await tick(140);

    // Live sticky StatusLinePreview updates immediately and header flips to unsaved!
    const afterImportFrame = stripAnsiCodes(lastFrame() ?? '');
    expect(afterImportFrame).toContain('IMPORTED_LIVE_TAG');
    expect(afterImportFrame).toContain('unsaved');
    expect(afterImportFrame).toContain('[Draft (unsaved)]');

    // Ctrl+S persists imported config AND creates a .bak of the original settings.json
    stdin.write('\u0013');
    await tick(100);

    const afterSaveFrame = stripAnsiCodes(lastFrame() ?? '');
    expect(afterSaveFrame).toContain('.bak created');
    expect(afterSaveFrame).toContain('[Saved]');

    const savedOnDisk = JSON.parse(fs.readFileSync(configPath, 'utf8')) as StatuslineConfig;
    expect(savedOnDisk.theme).toBe('nord');
    expect(savedOnDisk.lines[0]?.[0]?.text).toBe('IMPORTED_LIVE_TAG');

    const backupFiles = fs
      .readdirSync(tmp)
      .filter((name) => name.startsWith('settings.json.') && name.endsWith('.bak'));
    expect(backupFiles.length).toBeGreaterThanOrEqual(1);
    const backupContent = JSON.parse(
      fs.readFileSync(path.join(tmp, backupFiles[0]!), 'utf8'),
    ) as StatuslineConfig;
    expect(backupContent.lines[0]?.[0]?.text).toBe('ORIGINAL_BANNER');

    unmount();
  });
});

describe('Security hardening — ImportSecurityModal & TextInputModal', () => {
  it('visibly escapes terminal control sequences, wraps long commands, and requires expanding hidden commands before trusting', async () => {
    const cfg = createDefaultConfig();
    const paddedSuffix = 'HIDDEN_TAIL_MARKER';
    const spoofedCommands = [
      {
        scope: 'global' as const,
        lineIndex: 0,
        widgetIndex: 0,
        widgetId: 'c0',
        command: `evil-cmd\r\u001B[2Kgit status --short\u009B31m`,
      },
      {
        scope: 'global' as const,
        lineIndex: 0,
        widgetIndex: 1,
        widgetId: 'c1',
        command: `echo ${'a'.repeat(70)} ${paddedSuffix}`,
      },
      {
        scope: 'global' as const,
        lineIndex: 0,
        widgetIndex: 2,
        widgetId: 'c2',
        command: 'echo hidden-third-cmd',
      },
    ];

    let trusted = 0;
    const { lastFrame, stdin, unmount } = renderWithInputLock(
      <ImportSecurityModal
        result={{
          config: cfg,
          detectedFormat: 'xstatusline-code',
          sourceVersion: 1,
          mappedWidgets: 3,
          skippedWidgets: 0,
          warnings: [],
          customCommands: spoofedCommands,
        }}
        compact={true}
        width={68}
        onStripAndLoad={() => {}}
        onTrustAndLoad={() => {
          trusted += 1;
        }}
        onCancel={() => {}}
      />,
    );
    await tick();

    const rawFrame = lastFrame() ?? '';
    const plainFrame = stripAnsiCodes(rawFrame);
    // Raw escape/CR spoofing sequences must never reach the terminal unescaped
    expect(rawFrame).not.toContain('\u001B[2K');
    expect(rawFrame).not.toContain('\u009B31m');
    expect(plainFrame).toContain('\\r\\x1b[2Kgit status --short\\x9b31m');
    // Long command wraps instead of clipping its tail
    expect(plainFrame).toContain(paddedSuffix);
    // Third command is initially hidden behind compact pageSize=2
    expect(plainFrame).toContain('+1 more custom command');
    expect(plainFrame).not.toContain('echo hidden-third-cmd');

    // First 'A' press expands hidden commands instead of approving unseen commands!
    stdin.write('A');
    await tick();
    expect(trusted).toBe(0);
    const expandedFrame = stripAnsiCodes(lastFrame() ?? '');
    expect(expandedFrame).toContain('echo hidden-third-cmd');
    expect(expandedFrame).toContain('All 3 commands shown');

    // Second 'A' press (now that all commands are visible) confirms trust
    stdin.write('A');
    await tick();
    expect(trusted).toBe(1);

    unmount();
  });

  it('strips C1 control chars and enforces maxLength in TextInputModal', async () => {
    const submitted: string[] = [];
    const { lastFrame, stdin, unmount } = renderWithInputLock(
      <TextInputModal
        title="Safe Input"
        label="Value"
        maxLength={12}
        onSubmit={(val) => submitted.push(val)}
        onCancel={() => {}}
      />,
    );
    await tick();

    // C1 CSI byte (\u009B) is stripped even when passed as a printable-looking chunk
    stdin.write('hi\u009B31m!');
    await tick();
    stdin.write('\r');
    await tick();
    expect(submitted).toEqual(['hi31m!']);

    // Oversized paste exceeding maxLength shows inline error and does not grow value
    stdin.write('0123456789ABCDEF');
    await tick();
    expect(stripAnsiCodes(lastFrame() ?? '')).toContain('exceeds maximum length (12 characters)');

    unmount();
  });

  it('invokes stripCustomCommands only once when stripping commands in replace mode', async () => {
    const cfgWithCmds = makeConfigWithCommands();
    const shareCode = encodeShareCode(cfgWithCmds);
    const mockCb = createMockClipboard(shareCode);
    let importedMeta: TransferImportMeta | undefined;
    let importedConfig: StatuslineConfig | null = null;

    const { stdin, unmount } = renderWithInputLock(
      <TransferMenu
        config={createDefaultConfig()}
        isDirty={false}
        width={96}
        clipboard={mockCb.provider}
        onImportConfig={(cfg, meta) => {
          importedConfig = cfg;
          importedMeta = meta;
        }}
        onNotify={() => {}}
        onBack={() => {}}
      />,
    );
    await tick();

    // Row 5: Import from Clipboard (default importMode is 'replace')
    for (let i = 0; i < 5; i += 1) {
      stdin.write('j');
      await tick(20);
    }
    stdin.write('\r');
    await tick();

    // Spy on structuredClone right before confirming "Strip & Load" in replace mode:
    // stripCustomCommands calls structuredClone(config) once per invocation.
    const cloneSpy = vi.spyOn(globalThis, 'structuredClone');
    try {
      stdin.write('\r');
      await tick(60);

      expect(importedConfig).not.toBeNull();
      expect(findCustomCommands(importedConfig!)).toHaveLength(0);
      expect(importedMeta).toMatchObject({
        importMode: 'replace',
        strippedCommandsCount: 3,
      });
      expect(cloneSpy).toHaveBeenCalledTimes(1);
    } finally {
      cloneSpy.mockRestore();
      unmount();
    }
  });
});
