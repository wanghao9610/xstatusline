import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import React, { useState } from 'react';
import { Box } from 'ink';
import { render } from 'ink-testing-library';
import { afterEach, describe, expect, it } from 'vitest';
import { createDefaultConfig } from '../../src/config/defaults.js';
import type { StatuslineConfig } from '../../src/config/schema.js';
import { QUICK_EMOJIS } from '../../src/render/themes.js';
import { displayWidth, stripAnsiCodes } from '../../src/render/width.js';
import { normalizeTuiIcon } from '../../src/tui/components/AlignedRow.js';
import {
  BRAND_MARK_X_ROWS,
  BRAND_TAGLINE_FULL,
  BRAND_TAGLINE_SHORT,
  BRAND_WORDMARK_WIDTH,
  BRAND_WORD_ROWS,
  BrandBanner,
} from '../../src/tui/components/BrandBanner.js';
import { ColorMenu } from '../../src/tui/components/ColorMenu.js';
import { WIDGET_REGISTRY, listWidgetDefinitions } from '../../src/widgets/registry.js';
import { DoctorModal } from '../../src/tui/components/DoctorModal.js';
import { GlobalOverridesMenu } from '../../src/tui/components/GlobalOverridesMenu.js';
import { HarnessOverridesMenu } from '../../src/tui/components/HarnessOverridesMenu.js';
import { InstallMenu } from '../../src/tui/components/InstallMenu.js';
import { ItemsEditor } from '../../src/tui/components/ItemsEditor.js';
import { KeyHintBar } from '../../src/tui/components/KeyHintBar.js';
import { LineSelector } from '../../src/tui/components/LineSelector.js';
import { MainMenu, type MainMenuActionId } from '../../src/tui/components/MainMenu.js';
import { PowerlineSetup } from '../../src/tui/components/PowerlineSetup.js';
import { StatusLinePreview } from '../../src/tui/components/StatusLinePreview.js';
import { TerminalOptionsMenu } from '../../src/tui/components/TerminalOptionsMenu.js';
import { TransferMenu } from '../../src/tui/components/TransferMenu.js';
import { WidgetConfigModal } from '../../src/tui/components/WidgetConfigModal.js';
import { WidgetPicker } from '../../src/tui/components/WidgetPicker.js';
import { InputLockProvider } from '../../src/tui/hooks/useSafeInput.js';
import { getScopeBadgeInfo } from '../../src/tui/state/scope-helpers.js';
import {
  GRADIENT_PALETTES,
  buildGradient2DSpans,
  buildGradientSpans,
  parseHexColor,
  rgbToHex,
  sampleGradientHex,
  sampleGradientOklabHex,
} from '../../src/tui/style/gradient.js';
import {
  HERO_EXPANDED_MIN_ROWS,
  HERO_EXPANDED_MIN_WIDTH,
  TUI_COLORS,
  estimatePreviewCardRows,
  getLayoutTokens,
  resolveHeroRows,
} from '../../src/tui/style/layout.js';

const tick = async (ms = 60): Promise<void> => {
  await new Promise<void>((resolve) => setTimeout(resolve, ms));
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
};

async function waitForFrame(
  getFrame: () => string | undefined,
  predicate: (plain: string) => boolean,
  timeoutMs = 5000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const plain = stripAnsiCodes(getFrame() ?? '');
    if (predicate(plain)) {
      return plain;
    }
    await tick(25);
  }
  return stripAnsiCodes(getFrame() ?? '');
}

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFakeBinary(binDir: string, name: string, versionOutput: string): string {
  fs.mkdirSync(binDir, { recursive: true });
  if (process.platform === 'win32') {
    const binPath = path.join(binDir, `${name}.cmd`);
    fs.writeFileSync(binPath, `@echo off\r\necho ${versionOutput}\r\n`, 'utf8');
    return binPath;
  }
  const binPath = path.join(binDir, name);
  fs.writeFileSync(binPath, `#!/bin/sh\necho "${versionOutput}"\n`, { mode: 0o755 });
  return binPath;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

function wrap(el: React.ReactElement): React.ReactElement {
  return (
    <InputLockProvider inputLocked={false} setInputLocked={() => {}}>
      {el}
    </InputLockProvider>
  );
}

/**
 * Find the display-column start index of `token` in the first line matching `rowSubstring`.
 */
function findColumnOf(lines: string[], rowSubstring: string, token: string): number {
  const line = lines.find((l) => l.includes(rowSubstring));
  expect(line, `Expected a line containing "${rowSubstring}"`).toBeDefined();
  const idx = line!.indexOf(token);
  expect(idx, `Expected "${token}" in line: ${line}`).toBeGreaterThanOrEqual(0);
  return displayWidth(line!.slice(0, idx));
}

function assertIdenticalColumns(measurements: Array<{ row: string; col: number }>): void {
  expect(measurements.length).toBeGreaterThan(1);
  const expected = measurements[0].col;
  for (const m of measurements) {
    expect(m.col, `Row "${m.row}" drifted: got col ${m.col}, expected ${expected}`).toBe(expected);
  }
}

describe('TUI LayoutTokens & Vertical Spacing Budget', () => {
  it('computes adaptive compact / comfortable / roomy / spacious layout tokens', () => {
    const compact = getLayoutTokens(80, 22);
    expect(compact.compact).toBe(true);
    expect(compact.roomy).toBe(false);
    expect(compact.rowGap).toBe(0);
    expect(compact.groupGap).toBe(0);
    expect(compact.sectionGap).toBe(0);
    expect(compact.headerMarginBottom).toBe(0);
    expect(compact.cardPaddingY).toBe(0);
    expect(compact.previewHeaderGap).toBe(0);
    expect(compact.previewLineGap).toBe(0);

    const comfortable = getLayoutTokens(100, 28);
    expect(comfortable.compact).toBe(false);
    expect(comfortable.roomy).toBe(false);
    expect(comfortable.rowGap).toBe(0);
    expect(comfortable.groupGap).toBe(1);
    expect(comfortable.sectionGap).toBe(1);
    expect(comfortable.headerMarginBottom).toBe(1);
    expect(comfortable.cardPaddingY).toBe(0);
    expect(comfortable.previewHeaderGap).toBe(0);

    const roomy32 = getLayoutTokens(120, 32);
    expect(roomy32.compact).toBe(false);
    expect(roomy32.roomy).toBe(true);
    expect(roomy32.rowGap).toBe(1);
    expect(roomy32.groupGap).toBe(1);
    expect(roomy32.sectionGap).toBe(1);
    expect(roomy32.headerMarginBottom).toBe(1);
    expect(roomy32.listMaxVisible).toBeGreaterThanOrEqual(4);

    const spacious36 = getLayoutTokens(120, 36);
    expect(spacious36.rowGap).toBe(1);
    expect(spacious36.groupGap).toBe(2);
    expect(spacious36.cardPaddingY).toBe(1);
    expect(spacious36.previewHeaderGap).toBe(0);
    expect(spacious36.previewLineGap).toBe(0);

    const spacious40 = getLayoutTokens(120, 40);
    expect(spacious40.rowGap).toBe(1);
    expect(spacious40.groupGap).toBe(2);
    expect(spacious40.cardPaddingY).toBe(1);
    expect(spacious40.previewHeaderGap).toBe(1);
    expect(spacious40.previewLineGap).toBe(1);
  });

  it('fits StatusLinePreview + 10-item dirty MainMenu without clipping across 24, 30, 32, 36, and 40 rows', async () => {
    const cfg = createDefaultConfig();

    for (const rows of [24, 30, 32, 36, 40]) {
      const cols = 100;
      const layout = getLayoutTokens(cols, rows);
      const { lastFrame, unmount } = render(
        wrap(
          <Box flexDirection="column" paddingX={layout.pagePaddingX} paddingY={layout.pagePaddingY}>
            <StatusLinePreview
              draftConfig={cfg}
              activeScope="global"
              previewHarness="claude"
              compareAll={false}
              previewWidthMode="auto"
              terminalColumns={cols}
              isDirty={true}
              compact={layout.compact}
              layout={layout}
              version="0.1.0"
            />
            <MainMenu
              config={cfg}
              activeScope="global"
              isDirty={true}
              width={layout.maxContentWidth}
              compact={layout.compact}
              layout={layout}
              onSelect={() => {}}
            />
          </Box>,
        ),
      );
      await tick(100);
      const plain = stripAnsiCodes(lastFrame() ?? '');
      const lines = plain.split('\n');
      expect(
        lines.length,
        `Rendered height ${lines.length} exceeded terminal rows ${rows}`,
      ).toBeLessThanOrEqual(rows);

      // Authentic harness product icons rendered in StatusLinePreview tabs
      expect(plain).toContain('✻[1:Claude]*');
      expect(plain).toContain('✦[2:AGY]');
      expect(plain).toContain('⊘[3:Grok]');
      expect(plain).toContain('❖[4:Codex]');
      expect(plain).toContain('Export / Import Config');

      if (rows === 24) {
        // Compact 1-row Aurora bar at 24 rows
        expect(plain).toContain('◈ X STATUSLINE');
        expect(plain).toContain('◉ unsaved');
        expect(plain).not.toContain(BRAND_MARK_X_ROWS[0]);
      }

      if (rows >= 28) {
        // Expanded 3-row Geometric Half-Block Hero wordmark & Aurora Main Menu heading
        expect(plain).toContain(BRAND_MARK_X_ROWS[0]);
        expect(plain).toContain(BRAND_WORD_ROWS[0]);
        expect(plain).toContain('v0.1.0 · xsl');
        expect(plain).toContain(BRAND_TAGLINE_FULL);
        expect(plain).toContain('◈ Main Menu');
        expect(plain).toContain('◉ unsaved');
      }

      if (rows >= 40) {
        // Verify airy row spacing: blank line separates "Edit Lines" and "Edit Colors"
        const editLinesIdx = lines.findIndex((l) => l.includes('Edit Lines'));
        const editColorsIdx = lines.findIndex((l) => l.includes('Edit Colors'));
        expect(editColorsIdx - editLinesIdx).toBe(2);
        expect(lines[editLinesIdx + 1].trim()).toBe('');

        // Verify adaptive groupGap = 1 at 40 rows with the 3-row Hero active
        const globalIdx = lines.findIndex((l) => l.includes('Global Overrides'));
        const harnessIdx = lines.findIndex((l) => l.includes('Harness Overrides'));
        expect(harnessIdx - globalIdx).toBe(2);
        expect(lines[globalIdx + 1].trim()).toBe('');
      }

      if (rows >= 38) {
        // Verify breathing room between Row 2 of the 3-row Hero and preview card top border
        const heroBottomIdx = lines.findIndex((l) => l.includes(BRAND_MARK_X_ROWS[2]));
        const topBorderIdx = lines.findIndex((l) => l.trim().startsWith('╭'));
        const tabsIdx = lines.findIndex((l) => l.includes('✻[1:Claude]*'));
        expect(heroBottomIdx).toBeGreaterThan(-1);
        expect(topBorderIdx - heroBottomIdx).toBe(2);
        expect(lines[heroBottomIdx + 1].trim()).toBe('');
        expect(tabsIdx).toBeGreaterThan(topBorderIdx);
      }

      unmount();
    }
  });

  it('fits StatusLinePreview + WidgetPicker, PowerlineSetup, and 11-field WidgetConfigModal across 24, 30, 32, 36, and 40 rows', async () => {
    const cfg = createDefaultConfig();
    const cols = 100;

    for (const rows of [24, 30, 32, 36, 40]) {
      const layout = getLayoutTokens(cols, rows);
      const previewEl = (
        <StatusLinePreview
          draftConfig={cfg}
          activeScope="global"
          previewHarness="claude"
          compareAll={false}
          previewWidthMode="auto"
          terminalColumns={cols}
          isDirty={false}
          compact={layout.compact}
          layout={layout}
          heroMode="compact"
        />
      );

      // 1. WidgetPicker
      {
        const { lastFrame, unmount } = render(
          wrap(
            <Box
              flexDirection="column"
              paddingX={layout.pagePaddingX}
              paddingY={layout.pagePaddingY}
            >
              {previewEl}
              <WidgetPicker
                lineNumber={1}
                nextWidgetId="99"
                maxVisible={layout.listMaxVisible}
                width={layout.maxContentWidth}
                compact={layout.compact}
                layout={layout}
                onSelect={() => {}}
                onCancel={() => {}}
              />
            </Box>,
          ),
        );
        await tick(80);
        const lines = stripAnsiCodes(lastFrame() ?? '').split('\n');
        expect(
          lines.length,
          `WidgetPicker height ${lines.length} exceeded terminal rows ${rows}`,
        ).toBeLessThanOrEqual(rows);
        if (rows >= 32) {
          const harnessIdx = lines.findIndex((l) => l.includes('Active CLI harness'));
          const modelIdx = lines.findIndex((l) => l.includes('Active LLM model'));
          expect(harnessIdx).toBeGreaterThan(-1);
          expect(modelIdx - harnessIdx).toBe(2);
        }
        unmount();
      }

      // 2. PowerlineSetup
      {
        const { lastFrame, unmount } = render(
          wrap(
            <Box
              flexDirection="column"
              paddingX={layout.pagePaddingX}
              paddingY={layout.pagePaddingY}
            >
              {previewEl}
              <PowerlineSetup
                config={cfg}
                scope="global"
                width={layout.maxContentWidth}
                compact={layout.compact}
                layout={layout}
                onChangeConfig={() => {}}
                onBack={() => {}}
              />
            </Box>,
          ),
        );
        await tick(80);
        const lines = stripAnsiCodes(lastFrame() ?? '').split('\n');
        expect(
          lines.length,
          `PowerlineSetup height ${lines.length} exceeded terminal rows ${rows}`,
        ).toBeLessThanOrEqual(rows);
        if (rows >= 36) {
          const modeIdx = lines.findIndex((l) => l.includes('Powerline Mode'));
          const themeIdx = lines.findIndex((l) => l.includes('Theme Preset'));
          expect(themeIdx - modeIdx).toBe(2);
        }
        unmount();
      }

      // 3. WidgetConfigModal (11-field rate-limit-5h)
      {
        const { lastFrame, unmount } = render(
          wrap(
            <Box
              flexDirection="column"
              paddingX={layout.pagePaddingX}
              paddingY={layout.pagePaddingY}
            >
              {previewEl}
              <WidgetConfigModal
                widget={{ id: 'rl1', type: 'rate-limit-5h' }}
                widgetNumber={1}
                width={layout.maxContentWidth}
                compact={layout.compact}
                layout={layout}
                onSave={() => {}}
                onCancel={() => {}}
              />
            </Box>,
          ),
        );
        await tick(80);
        const lines = stripAnsiCodes(lastFrame() ?? '').split('\n');
        expect(
          lines.length,
          `WidgetConfigModal (rate-limit-5h) height ${lines.length} exceeded terminal rows ${rows}`,
        ).toBeLessThanOrEqual(rows);
        if (rows >= 40) {
          const modeIdx = lines.findIndex((l) => l.includes('Display Mode'));
          const resetIdx = lines.findIndex((l) => l.includes('Show Reset Timer'));
          expect(resetIdx - modeIdx).toBe(2);
        }
        unmount();
      }
    }
  });
});

describe('TUI Conditional Save/Exit Menu & Cursor Clamping (ccstatusline style)', () => {
  it('shows only Exit when clean, shows Save & Exit + Exit without saving when dirty, and clamps cursor on save', async () => {
    const cfg = createDefaultConfig();
    const layout = getLayoutTokens(104, 36);
    const chosenActions: MainMenuActionId[] = [];
    let toggleDirty!: (dirty: boolean) => void;

    function Harness() {
      const [dirty, setDirty] = useState(true);
      toggleDirty = setDirty;
      return wrap(
        <MainMenu
          config={cfg}
          activeScope="global"
          isDirty={dirty}
          width={100}
          layout={layout}
          onSelect={(action) => chosenActions.push(action)}
        />,
      );
    }

    const { lastFrame, stdin, unmount } = render(<Harness />);
    await tick();

    // Dirty state: 10 items — both "Save & Exit" and "Exit without saving" visible
    const dirtyFrame = stripAnsiCodes(lastFrame() ?? '');
    expect(dirtyFrame).toContain('Save & Exit');
    expect(dirtyFrame).toContain('Exit without saving');

    // Press Up once to wrap cursor to the last item (index 9: "Exit without saving")
    stdin.write('k');
    await tick();
    expect(stripAnsiCodes(lastFrame() ?? '')).toContain('❯ 🚪 Exit without saving');

    // Simulate Ctrl+S clearing dirty state -> list shrinks from 10 to 9 items
    toggleDirty(false);
    await tick();

    const cleanFrame = stripAnsiCodes(lastFrame() ?? '');
    expect(cleanFrame).not.toContain('Save & Exit');
    expect(cleanFrame).not.toContain('Exit without saving');
    expect(cleanFrame).toContain('❯ 🚪 Exit');

    // Pressing Enter now fires 'exit' cleanly from clamped index 8
    stdin.write('\r');
    await tick();
    expect(chosenActions).toEqual(['exit']);

    unmount();
  });
});

describe('TUI Strict Left-Aligned Column Verification & Authentic Product Icons', () => {
  it('aligns every label and right-hand summary column identically in MainMenu (Clean, Dirty & Override)', async () => {
    const cfg = createDefaultConfig();
    const layout = getLayoutTokens(104, 36);

    // 1. Global Scope (Dirty — all 10 items)
    {
      const { lastFrame, unmount } = render(
        wrap(
          <MainMenu
            config={cfg}
            activeScope="global"
            isDirty={true}
            width={100}
            layout={layout}
            onSelect={() => {}}
          />,
        ),
      );
      await tick();
      const lines = stripAnsiCodes(lastFrame() ?? '').split('\n');

      // Left text titles (after icon) must all start at the exact same column
      const labelCols = [
        'Edit Lines',
        'Edit Colors',
        'Powerline & Themes',
        'Terminal Options',
        'Global Overrides',
        'Harness Overrides',
        'Install & Manage Harnesses',
        'Export / Import Config',
        'Save & Exit',
        'Exit without saving',
      ].map((label) => ({ row: label, col: findColumnOf(lines, label, label) }));
      assertIdenticalColumns(labelCols);

      // Right-hand summaries must all start at the exact same column
      const summaryCols = [
        { row: 'Edit Lines', marker: '2 lines · 13 widgets' },
        { row: 'Edit Colors', marker: 'Catppuccin Mocha · 0 custom' },
        { row: 'Powerline & Themes', marker: 'Powerline ON' },
        { row: 'Terminal Options', marker: 'truecolor' },
        { row: 'Global Overrides', marker: 'Bold OFF' },
        { row: 'Harness Overrides', marker: 'Active: codex' },
        { row: 'Install & Manage Harnesses', marker: 'Manage Claude' },
        { row: 'Export / Import Config', marker: 'JSON file, share code & clipboard' },
        { row: 'Save & Exit', marker: 'Write changes' },
        { row: 'Exit without saving', marker: 'Discard unsaved changes' },
      ].map(({ row, marker }) => ({ row, col: findColumnOf(lines, row, marker) }));
      assertIdenticalColumns(summaryCols);

      unmount();
    }

    // 2. Global Scope (Clean — 9 items, only Exit)
    {
      const { lastFrame, unmount } = render(
        wrap(
          <MainMenu
            config={cfg}
            activeScope="global"
            isDirty={false}
            width={100}
            layout={layout}
            onSelect={() => {}}
          />,
        ),
      );
      await tick();
      const lines = stripAnsiCodes(lastFrame() ?? '').split('\n');
      const cleanSummaryCols = [
        { row: 'Edit Lines', marker: '2 lines · 13 widgets' },
        { row: 'Powerline & Themes', marker: 'Powerline ON' },
        { row: 'Terminal Options', marker: 'truecolor' },
        { row: 'Global Overrides', marker: 'Bold OFF' },
        { row: 'Export / Import Config', marker: 'JSON file, share code & clipboard' },
        { row: '🚪 Exit', marker: 'Close xstatusline' },
      ].map(({ row, marker }) => ({ row, col: findColumnOf(lines, row, marker) }));
      assertIdenticalColumns(cleanSummaryCols);

      unmount();
    }

    // 3. Harness Override Scope (Codex — dirty)
    {
      const { lastFrame, unmount } = render(
        wrap(
          <MainMenu
            config={cfg}
            activeScope="codex"
            isDirty={true}
            width={100}
            layout={layout}
            onSelect={() => {}}
          />,
        ),
      );
      await tick();
      const plain = stripAnsiCodes(lastFrame() ?? '');
      expect(plain).toContain('❖ Codex Override Menu');
      const lines = plain.split('\n');

      const overrideSummaryCols = [
        { row: 'Edit Lines (Override)', marker: '2 lines · 13 widgets' },
        { row: 'Edit Colors (Override)', marker: 'Catppuccin Mocha · 0 custom' },
        { row: 'Powerline & Themes', marker: 'Powerline OFF' },
        { row: 'Terminal Options', marker: 'truecolor' },
        { row: 'Scope Overrides', marker: 'Bold OFF' },
        { row: 'Reset All Codex Overrides', marker: 'Revert all fields' },
        { row: 'Return to Global Scope', marker: 'Switch back' },
        { row: 'Save & Exit', marker: 'Write changes' },
        { row: 'Exit without saving', marker: 'Discard unsaved changes' },
      ].map(({ row, marker }) => ({ row, col: findColumnOf(lines, row, marker) }));
      assertIdenticalColumns(overrideSummaryCols);

      unmount();
    }
  });

  it('aligns every label and right-hand summary column identically in TransferMenu', async () => {
    const cfg = createDefaultConfig();
    const layout = getLayoutTokens(104, 36);
    const { lastFrame, unmount } = render(
      wrap(
        <TransferMenu
          config={cfg}
          isDirty={false}
          width={100}
          layout={layout}
          onImportConfig={() => {}}
          onNotify={() => {}}
          onBack={() => {}}
        />,
      ),
    );
    await tick();
    const lines = stripAnsiCodes(lastFrame() ?? '').split('\n');

    const labelCols = [
      'Export to JSON File',
      'Copy Share Code (xsl1:…)',
      'Copy JSON to Clipboard',
      'Strip Custom Commands',
      'Import from File',
      'Import from Clipboard',
      'Paste Share Code / JSON',
    ].map((label) => ({ row: label, col: findColumnOf(lines, label, label) }));
    assertIdenticalColumns(labelCols);

    const summaryCols = [
      { row: 'Export to JSON File', marker: 'Save live draft' },
      { row: 'Copy Share Code (xsl1:…)', marker: 'Copy compact shareable' },
      { row: 'Copy JSON to Clipboard', marker: 'Copy formatted settings' },
      { row: 'Strip Custom Commands', marker: '[OFF]' },
      { row: 'Import from File', marker: 'Load JSON' },
      { row: 'Import from Clipboard', marker: 'Auto-detect clipboard' },
      { row: 'Paste Share Code / JSON', marker: 'Paste xsl1:…' },
    ].map(({ row, marker }) => ({ row, col: findColumnOf(lines, row, marker) }));
    assertIdenticalColumns(summaryCols);

    unmount();
  });

  it('aligns labels, values, hints, and authentic harness icon self-check in PowerlineSetup', async () => {
    const cfg = createDefaultConfig();
    const layout = getLayoutTokens(104, 36);
    const { lastFrame, unmount } = render(
      wrap(
        <PowerlineSetup
          config={cfg}
          scope="global"
          width={100}
          layout={layout}
          onChangeConfig={() => {}}
          onBack={() => {}}
        />,
      ),
    );
    await tick();
    const plain = stripAnsiCodes(lastFrame() ?? '');
    const lines = plain.split('\n');

    expect(plain).toContain('✻ Claude');
    expect(plain).toContain('✦ AGY');
    expect(plain).toContain('⊘ Grok');
    expect(plain).toContain('❖ Codex');

    const valueCols = [
      { row: 'Powerline Mode', marker: '[ON]' },
      { row: 'Theme Preset', marker: '◂ Catppuccin Mocha ▸' },
      { row: 'Separator Style', marker: '◂ arrow' },
      { row: 'Start / End Caps', marker: '◂ \uE0B2 / \uE0B0 ▸' },
      { row: 'Icon Style', marker: '◂ emoji+nerd ▸' },
      { row: 'Auto-Align Lines', marker: '[OFF]' },
      { row: 'Continuous Palette', marker: '[OFF]' },
    ].map(({ row, marker }) => ({ row, col: findColumnOf(lines, row, marker) }));
    assertIdenticalColumns(valueCols);

    const hintCols = [
      { row: 'Theme Preset', marker: 'Soothing pastel' },
      { row: 'Separator Style', marker: '(arrow · round' },
      { row: 'Icon Style', marker: '(nerd · emoji' },
    ].map(({ row, marker }) => ({ row, col: findColumnOf(lines, row, marker) }));
    assertIdenticalColumns(hintCols);

    const selfCheckColonCols = [
      { row: 'Powerline / Nerd', col: findColumnOf(lines, 'Powerline / Nerd', ':') },
      { row: 'Harness & Emojis', col: findColumnOf(lines, 'Harness & Emojis', ':') },
    ];
    assertIdenticalColumns(selfCheckColonCols);

    unmount();
  });

  it('aligns labels, values, and hints identically in TerminalOptionsMenu', async () => {
    const cfg = createDefaultConfig();
    const layout = getLayoutTokens(104, 36);
    const { lastFrame, unmount } = render(
      wrap(
        <TerminalOptionsMenu
          config={cfg}
          scope="global"
          width={100}
          layout={layout}
          onChangeConfig={() => {}}
          onBack={() => {}}
        />,
      ),
    );
    await tick();
    const lines = stripAnsiCodes(lastFrame() ?? '').split('\n');

    const valueCols = [
      { row: 'Color Depth', marker: '◂ truecolor ▸' },
      { row: 'Flex Width Mode', marker: '◂ full-until-compact ▸' },
      { row: 'Narrow Truncation', marker: '◂ smart ▸' },
      { row: 'Max Visible Lines', marker: '◂ unlimited ▸' },
      { row: 'Codex Render Mode', marker: '◂ MCP UI Tree ▸' },
      { row: 'Codex Compact Mode', marker: '[OFF]' },
    ].map(({ row, marker }) => ({ row, col: findColumnOf(lines, row, marker) }));
    assertIdenticalColumns(valueCols);

    const hintCols = [
      { row: 'Color Depth', marker: '(truecolor · 256' },
      { row: 'Flex Width Mode', marker: '(full · full-minus-40' },
      { row: 'Narrow Truncation', marker: '(smart · ellipsis' },
    ].map(({ row, marker }) => ({ row, col: findColumnOf(lines, row, marker) }));
    assertIdenticalColumns(hintCols);

    unmount();
  });

  it('aligns all value columns identically in GlobalOverridesMenu even when color swatches are set', async () => {
    const cfg: StatuslineConfig = {
      ...createDefaultConfig(),
      globalFg: '#cdd6f4',
      globalBg: undefined,
    };
    const layout = getLayoutTokens(104, 36);
    const { lastFrame, unmount } = render(
      wrap(
        <GlobalOverridesMenu
          config={cfg}
          scope="global"
          width={100}
          layout={layout}
          onChangeConfig={() => {}}
          onBack={() => {}}
        />,
      ),
    );
    await tick();
    const lines = stripAnsiCodes(lastFrame() ?? '').split('\n');

    const valueCols = [
      { row: 'Default Separator', marker: '◂ " │ " ▸' },
      { row: 'Default Padding', marker: '◂ " " ▸' },
      { row: 'Global Bold', marker: '[OFF]' },
      { row: 'Icon Style', marker: '◂ emoji+nerd ▸' },
      { row: 'Override Foreground', marker: '◂ #cdd6f4 ▸' },
      { row: 'Override Background', marker: '◂ (theme default) ▸' },
    ].map(({ row, marker }) => ({ row, col: findColumnOf(lines, row, marker) }));
    assertIdenticalColumns(valueCols);

    unmount();
  });

  it('aligns authentic harness icons and summary columns identically in HarnessOverridesMenu', async () => {
    const cfg = createDefaultConfig();
    const layout = getLayoutTokens(104, 36);
    const { lastFrame, unmount } = render(
      wrap(
        <HarnessOverridesMenu
          config={cfg}
          activeScope="codex"
          width={100}
          layout={layout}
          onSelectScope={() => {}}
          onChangeConfig={() => {}}
          onBack={() => {}}
        />,
      ),
    );
    await tick();
    const plain = stripAnsiCodes(lastFrame() ?? '');
    const lines = plain.split('\n');

    expect(plain).toContain('✻  Claude Code');
    expect(plain).toContain('✦  Antigravity CLI');
    expect(plain).toContain('⊘  Grok CLI');
    expect(plain).toContain('❖  Codex CLI');

    const summaryCols = [
      { row: 'Claude Code (claude)', marker: 'Inherits Global' },
      { row: 'Antigravity CLI (agy)', marker: 'Inherits Global' },
      { row: 'Grok CLI (grok)', marker: 'Inherits Global' },
      { row: 'Codex CLI (codex)', marker: 'Powerline: OFF' },
    ].map(({ row, marker }) => ({ row, col: findColumnOf(lines, row, marker) }));
    assertIdenticalColumns(summaryCols);

    unmount();
  });

  it('aligns header and all 4 harness rows (with ✻/✦/⊘/❖ icons & 🟢/🟡/⚪ badges) identically in InstallMenu', async () => {
    const tmpHome = makeTempDir('xsl-align-install-');
    const tmpBin = makeTempDir('xsl-align-bin-');
    // Provide deterministic binaries in an isolated PATH so status badges do not depend on the host machine:
    // claude/agy/grok are detected; codex is deliberately absent (-> ⚫ Not Detected).
    writeFakeBinary(tmpBin, 'claude', '2.1.0');
    writeFakeBinary(tmpBin, 'agy', '1.5.0');
    writeFakeBinary(tmpBin, 'grok', '0.4.2');

    // Claude: installed
    fs.mkdirSync(path.join(tmpHome, '.claude'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpHome, '.claude', 'settings.json'),
      JSON.stringify({
        statusLine: { type: 'command', command: 'xstatusline --harness claude' },
      }),
      'utf8',
    );
    // AGY: custom-hook (Antigravity CLI uses ~/.gemini/antigravity-cli/settings.json)
    fs.mkdirSync(path.join(tmpHome, '.gemini', 'antigravity-cli'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpHome, '.gemini', 'antigravity-cli', 'settings.json'),
      JSON.stringify({ statusLine: { type: 'command', command: 'echo custom' } }),
      'utf8',
    );
    // Grok: not-configured (binary detected in tmpBin, config exists without status_line)
    fs.mkdirSync(path.join(tmpHome, '.grok'), { recursive: true });
    fs.writeFileSync(path.join(tmpHome, '.grok', 'config.toml'), 'model = "grok-4.7"\n', 'utf8');

    const layout = getLayoutTokens(104, 36);
    const { lastFrame, unmount } = render(
      wrap(
        <InstallMenu
          homeDir={tmpHome}
          envPath={tmpBin}
          width={100}
          layout={layout}
          onImportConfig={() => {}}
          onNotify={() => {}}
          onBack={() => {}}
        />,
      ),
    );
    const plain = await waitForFrame(
      lastFrame,
      (frame) => frame.includes('Claude Code') && frame.includes('Codex CLI'),
    );
    const lines = plain.split('\n');

    expect(plain).toContain('✻  Claude Code');
    expect(plain).toContain('✦  Antigravity CLI');
    expect(plain).toContain('⊘  Grok CLI');
    expect(plain).toContain('❖  Codex CLI');

    // Status column: header "Status" must align with all 4 harness status badges
    const statusCols = [
      { row: 'Header', col: findColumnOf(lines, 'Target Config', 'Status') },
      { row: 'Claude Code', col: findColumnOf(lines, 'Claude Code', '🟢 Installed') },
      { row: 'Antigravity CLI', col: findColumnOf(lines, 'Antigravity CLI', '🟡 Custom Hook') },
      { row: 'Grok CLI', col: findColumnOf(lines, 'Grok CLI', '⚪ Not Configured') },
      { row: 'Codex CLI', col: findColumnOf(lines, 'Codex CLI', '⚫ Not Detected') },
    ];
    assertIdenticalColumns(statusCols);

    // Target Config column: header "Target Config" must align with all 4 paths
    const pathCols = [
      { row: 'Header', col: findColumnOf(lines, 'Target Config', 'Target Config') },
      { row: 'Claude Code', col: findColumnOf(lines, 'Claude Code', '~/.claude') },
      { row: 'Antigravity CLI', col: findColumnOf(lines, 'Antigravity CLI', '~/.gemini') },
      { row: 'Grok CLI', col: findColumnOf(lines, 'Grok CLI', '~/.grok') },
      { row: 'Codex CLI', col: findColumnOf(lines, 'Codex CLI', '~/.codex') },
    ];
    assertIdenticalColumns(pathCols);

    unmount();
  });

  it('aligns all columns in LineSelector, ItemsEditor, ColorMenu, WidgetPicker, and WidgetConfigModal', async () => {
    const base = createDefaultConfig();
    const layout = getLayoutTokens(104, 36);

    // 1. LineSelector
    {
      const { lastFrame, unmount } = render(
        wrap(
          <LineSelector
            config={base}
            scope="global"
            width={100}
            layout={layout}
            onChangeConfig={() => {}}
            onSelectLine={() => {}}
            onBack={() => {}}
          />,
        ),
      );
      await tick();
      const lines = stripAnsiCodes(lastFrame() ?? '').split('\n');
      assertIdenticalColumns([
        { row: 'Line 1', col: findColumnOf(lines, 'Line 1', '8w') },
        { row: 'Line 2', col: findColumnOf(lines, 'Line 2', '5w') },
      ]);
      const harnessPreviewToken = `${normalizeTuiIcon(WIDGET_REGISTRY.harness.icon)} harness`;
      assertIdenticalColumns([
        { row: 'Line 1', col: findColumnOf(lines, 'Line 1', harnessPreviewToken) },
        { row: 'Line 2', col: findColumnOf(lines, 'Line 2', '📂 cwd') },
      ]);
      unmount();
    }

    // 2. ItemsEditor (include tricky icons: ⚡ agent-state, version, │ separator, flex-separator)
    const trickyConfig: StatuslineConfig = {
      ...base,
      lines: [
        [
          { id: '1', type: 'harness', style: 'badge' },
          { id: '2', type: 'agent-state' },
          { id: '3', type: 'version' },
          { id: '4', type: 'separator', character: '│' },
          { id: '5', type: 'flex-separator' },
          { id: '6', type: 'rate-limit-5h' },
        ],
      ],
    };

    {
      const { lastFrame, stdin, unmount } = render(
        wrap(
          <ItemsEditor
            config={trickyConfig}
            scope="global"
            lineIndex={0}
            width={100}
            maxVisible={10}
            layout={layout}
            onChangeConfig={() => {}}
            onBack={() => {}}
          />,
        ),
      );
      await tick();

      const assertItemsEditorAligned = (frame: string) => {
        const lines = stripAnsiCodes(frame).split('\n');

        // Options column must align with header "Options" across ALL rows
        assertIdenticalColumns([
          { row: 'Header', col: findColumnOf(lines, 'Compat', 'Options') },
          { row: 'harness', col: findColumnOf(lines, 'harness', 'badge') },
          { row: 'agent-state', col: findColumnOf(lines, 'agent-state', 'default') },
          { row: 'version', col: findColumnOf(lines, 'version', 'default') },
          { row: 'separator', col: findColumnOf(lines, '│  separator', '"│"') },
          { row: 'flex-separator', col: findColumnOf(lines, 'flex-separator', 'spring') },
          { row: 'rate-limit-5h', col: findColumnOf(lines, 'rate-limit-5h', 'reset:on') },
        ]);

        // Compat column must align with header "Compat" across ALL rows
        assertIdenticalColumns([
          { row: 'Header', col: findColumnOf(lines, 'Options', 'Compat') },
          { row: 'harness', col: findColumnOf(lines, 'harness', '[CC AGY GK CDX PI]') },
          { row: 'agent-state', col: findColumnOf(lines, 'agent-state', '[') },
          { row: 'version', col: findColumnOf(lines, 'version', '[') },
          { row: 'separator', col: findColumnOf(lines, '│  separator', '[') },
          { row: 'flex-separator', col: findColumnOf(lines, 'flex-separator', '[') },
          { row: 'rate-limit-5h', col: findColumnOf(lines, 'rate-limit-5h', '[') },
        ]);
      };

      assertItemsEditorAligned(lastFrame() ?? '');

      // Enter Move Mode (prefix switches from '❯ ' to '⇅ ') -> still 0-column drift across all rows!
      stdin.write('\r');
      await tick();
      const movingFrame = stripAnsiCodes(lastFrame() ?? '');
      expect(movingFrame).toContain('[⇅ MOVING]');
      expect(movingFrame).toContain('⇅ 1');
      assertItemsEditorAligned(movingFrame);

      unmount();
    }

    // 3. ColorMenu (header FG / BG / Style must align with every row)
    const colorConfig: StatuslineConfig = {
      ...trickyConfig,
      lines: [
        trickyConfig.lines[0].map((w, idx) =>
          idx === 1 ? { ...w, fg: '#89b4fa', bg: '#313244', bold: true } : w,
        ),
      ],
    };

    {
      const { lastFrame, unmount } = render(
        wrap(
          <ColorMenu
            config={colorConfig}
            scope="global"
            initialLineIndex={0}
            width={100}
            maxVisible={10}
            layout={layout}
            onChangeConfig={() => {}}
            onBack={() => {}}
          />,
        ),
      );
      await tick();
      const lines = stripAnsiCodes(lastFrame() ?? '').split('\n');

      // FG column
      assertIdenticalColumns([
        { row: 'Header', col: findColumnOf(lines, 'Style', 'FG') },
        { row: 'harness', col: findColumnOf(lines, 'harness', '· (theme)') },
        { row: 'agent-state', col: findColumnOf(lines, 'agent-state', '■ #89b4fa') },
        { row: 'version', col: findColumnOf(lines, 'version', '· (theme)') },
        { row: 'separator', col: findColumnOf(lines, '│  separator', '· (theme)') },
        { row: 'flex-separator', col: findColumnOf(lines, 'flex-separator', '· (theme)') },
      ]);

      // Style column
      assertIdenticalColumns([
        { row: 'Header', col: findColumnOf(lines, 'FG', 'Style') },
        { row: 'harness', col: findColumnOf(lines, 'harness', 'Normal') },
        { row: 'agent-state', col: findColumnOf(lines, 'agent-state', 'Bold') },
        { row: 'version', col: findColumnOf(lines, 'version', 'Normal') },
        { row: 'separator', col: findColumnOf(lines, '│  separator', 'Normal') },
        { row: 'flex-separator', col: findColumnOf(lines, 'flex-separator', 'Normal') },
      ]);

      unmount();
    }

    // 4. WidgetPicker (header + Description + Compat alignment across visible widget icons)
    {
      const topDefs = listWidgetDefinitions().slice(0, 6);
      const { lastFrame, unmount } = render(
        wrap(
          <WidgetPicker
            lineNumber={1}
            nextWidgetId="99"
            width={100}
            maxVisible={12}
            layout={layout}
            onSelect={() => {}}
            onCancel={() => {}}
          />,
        ),
      );
      await tick();
      const lines = stripAnsiCodes(lastFrame() ?? '').split('\n');

      assertIdenticalColumns([
        { row: 'Header', col: findColumnOf(lines, 'Compat', 'Description') },
        ...topDefs.map((def) => ({
          row: def.type,
          col: findColumnOf(lines, def.type, def.description.slice(0, 16)),
        })),
      ]);

      assertIdenticalColumns([
        { row: 'Header', col: findColumnOf(lines, 'Description', 'Compat') },
        ...topDefs.map((def) => ({
          row: def.type,
          col: findColumnOf(lines, def.type, '['),
        })),
      ]);

      unmount();
    }

    // 5. WidgetConfigModal (custom-command includes long "Preserve ANSI Colors" + Quick Emojis strip)
    {
      const { lastFrame, unmount } = render(
        wrap(
          <WidgetConfigModal
            widget={{ id: '99', type: 'custom-command', command: 'echo hi' }}
            widgetNumber={1}
            width={100}
            layout={layout}
            onSave={() => {}}
            onCancel={() => {}}
          />,
        ),
      );
      await tick();
      const lines = stripAnsiCodes(lastFrame() ?? '').split('\n');
      const firstEmojiToken = `[${QUICK_EMOJIS[0]}]`;

      assertIdenticalColumns([
        { row: 'Shell Command', col: findColumnOf(lines, 'Shell Command', 'echo hi') },
        { row: 'Timeout (ms)', col: findColumnOf(lines, 'Timeout (ms)', '◂ 1000ms ▸') },
        { row: 'Preserve ANSI Colors', col: findColumnOf(lines, 'Preserve ANSI Colors', '[OFF]') },
        { row: 'Max Width', col: findColumnOf(lines, 'Max Width', '◂ unlimited ▸') },
        { row: 'Label Prefix', col: findColumnOf(lines, 'Label Prefix', '(none)') },
        { row: 'Quick Emojis', col: findColumnOf(lines, 'Quick Emojis', firstEmojiToken) },
        { row: 'Raw Value', col: findColumnOf(lines, 'Raw Value', '[OFF]') },
        { row: 'Merge Mode', col: findColumnOf(lines, 'Merge Mode', '◂ off ▸') },
      ]);

      unmount();
    }
  });

  it('aligns key-value rows and authentic harness icons identically in DoctorModal', async () => {
    const tmpHome = makeTempDir('xsl-align-doctor-');
    const layout = getLayoutTokens(104, 36);
    const { lastFrame, unmount } = render(
      wrap(
        <DoctorModal
          homeDir={tmpHome}
          envPath=""
          configPath={path.join(tmpHome, 'settings.json')}
          width={100}
          layout={layout}
          onClose={() => {}}
        />,
      ),
    );
    const plain = await waitForFrame(
      lastFrame,
      (frame) => frame.includes('Claude Code') && frame.includes('Emojis'),
    );
    const lines = plain.split('\n');
    expect(plain).toContain('✻  Claude Code');
    expect(plain).toContain('✦  Antigravity CLI');
    expect(plain).toContain('⊘  Grok CLI');
    expect(plain).toContain('❖  Codex CLI');

    assertIdenticalColumns([
      { row: 'Runtime', col: findColumnOf(lines, 'Runtime', ':') },
      { row: 'Config', col: findColumnOf(lines, 'Config', ':') },
      { row: 'Terminal', col: findColumnOf(lines, 'Terminal', ':') },
      { row: 'Benchmark', col: findColumnOf(lines, 'Benchmark', ':') },
      { row: 'Glyphs', col: findColumnOf(lines, 'Glyphs', ':') },
      { row: 'Emojis', col: findColumnOf(lines, 'Emojis', ':') },
    ]);

    unmount();
  });

  it('contains zero literal U+FE0F variation-selector characters anywhere in src/tui/**', () => {
    const tuiDir = path.resolve(process.cwd(), 'src', 'tui');
    const walk = (dir: string): string[] => {
      const results: string[] = [];
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          results.push(...walk(full));
        } else {
          results.push(full);
        }
      }
      return results;
    };

    const offending = walk(tuiDir).filter((file) =>
      fs.readFileSync(file, 'utf8').includes('\uFE0F'),
    );
    expect(offending).toEqual([]);
  });

  it('preserves unbroken rounded borders, strips OSC 8 hyperlinks, keeps exact symmetric border margins, and mirrors Powerline caps in StatusLinePreview at widths 100 and 120', async () => {
    const baseCfg = createDefaultConfig();
    // Include clickable vscode cwd, ⚡ token-speed, and flex-separator on line 1 (matching real user layout)
    const richCfg: StatuslineConfig = {
      ...baseCfg,
      lines: [
        [
          { id: '1', type: 'harness', style: 'badge' },
          { id: '2', type: 'model', showReasoning: true },
          { id: '3', type: 'token-speed', style: 'default', showIcon: true },
          { id: '4', type: 'flex-separator' },
          { id: '5', type: 'cwd', format: 'basename', clickable: 'vscode' },
          { id: '6', type: 'flex-separator' },
          { id: '7', type: 'rate-limit-5h', showReset: true },
          { id: '8', type: 'session-cost' },
        ],
        ...baseCfg.lines.slice(1),
      ],
    };

    const assertIntactCard = (
      rawFrame: string,
      label: string,
      expectedCardPadX: number,
      expectSymmetricCaps: boolean,
      expectExactLineMargins: boolean,
      expectedHeroRows?: 1 | 3,
    ) => {
      expect(rawFrame, `${label}: must contain zero raw OSC 8 escapes`).not.toContain('\u001B]8;;');
      const plain = stripAnsiCodes(rawFrame);
      const lines = plain.split('\n').filter((l) => l.trim().length > 0);
      const topIdx = lines.findIndex((l) => l.trim().startsWith('╭') && l.trim().endsWith('╮'));
      const bottomIdx = lines.findIndex((l) => l.trim().startsWith('╰') && l.trim().endsWith('╯'));
      expect(topIdx, `${label}: missing top border`).toBeGreaterThanOrEqual(0);
      expect(bottomIdx, `${label}: missing bottom border`).toBeGreaterThan(topIdx);

      const expectedRowWidth = displayWidth(lines[topIdx]!);
      expect(topIdx, `${label}: missing hero brand header above card`).toBeGreaterThan(0);
      if (expectedHeroRows !== undefined) {
        expect(topIdx, `${label}: expected ${expectedHeroRows} hero brand row(s)`).toBe(
          expectedHeroRows,
        );
      }
      for (let i = 0; i < topIdx; i += 1) {
        expect(
          displayWidth(lines[i]!),
          `${label}: hero brand row ${i} width drifted from ${expectedRowWidth} cols: "${lines[i]}"`,
        ).toBe(expectedRowWidth);
      }
      expect(displayWidth(lines[bottomIdx]!), `${label}: bottom border width mismatch`).toBe(
        expectedRowWidth,
      );

      for (let i = topIdx + 1; i < bottomIdx; i += 1) {
        const line = lines[i]!;
        const trimmed = line.trim();
        expect(trimmed.startsWith('│'), `${label} line ${i} missing left │: ${line}`).toBe(true);
        expect(trimmed.endsWith('│'), `${label} line ${i} missing right │: ${line}`).toBe(true);
        expect(
          displayWidth(line),
          `${label} line ${i} border drifted from ${expectedRowWidth} cols: "${line}"`,
        ).toBe(expectedRowWidth);
      }

      if (expectSymmetricCaps || expectExactLineMargins) {
        const previewLines = lines.slice(topIdx + 3, bottomIdx);
        const flexLine = previewLines.find((l) => l.includes('5h') || l.includes('\uE0B2'));
        expect(flexLine, `${label}: expected flex preview line`).toBeDefined();
        const insideBorders = flexLine!.trim().slice(1, -1);
        const leadingSpaces = (insideBorders.match(/^ */) ?? [''])[0].length;
        const trailingSpaces = (insideBorders.match(/ *$/) ?? [''])[0].length;

        if (expectExactLineMargins) {
          expect(
            leadingSpaces,
            `${label}: left border margin (${leadingSpaces}) !== cardPaddingX (${expectedCardPadX})`,
          ).toBe(expectedCardPadX);
          expect(
            trailingSpaces,
            `${label}: right border margin (${trailingSpaces}) !== left border margin (${leadingSpaces})`,
          ).toBe(leadingSpaces);
        }

        if (expectSymmetricCaps) {
          const inner = insideBorders.trim();
          const contentAfterPrefix = inner.includes('│ ')
            ? inner.split('│ ').slice(1).join('│ ')
            : inner;
          expect(
            contentAfterPrefix.startsWith('\uE0B2'),
            `${label}: far-left Powerline group should start with , got: ${contentAfterPrefix}`,
          ).toBe(true);
          expect(
            contentAfterPrefix.endsWith('\uE0B0'),
            `${label}: far-right Powerline group should close with , got: ${contentAfterPrefix}`,
          ).toBe(true);
        }
      }
    };

    for (const cols of [100, 120]) {
      const layout = getLayoutTokens(cols, 36);

      // 1. Default config (single-harness Claude): symmetric  ...  + exact left===right margins
      {
        const { lastFrame, unmount } = render(
          wrap(
            <Box flexDirection="column" paddingX={layout.pagePaddingX} width={cols}>
              <StatusLinePreview
                draftConfig={baseCfg}
                activeScope="global"
                previewHarness="claude"
                compareAll={false}
                previewWidthMode="auto"
                terminalColumns={cols}
                isDirty={false}
                compact={layout.compact}
                layout={layout}
              />
            </Box>,
          ),
        );
        await tick(100);
        assertIntactCard(
          lastFrame() ?? '',
          `default-single-${cols}`,
          layout.cardPaddingX,
          true,
          true,
          3,
        );
        unmount();
      }

      // 2. Rich config with clickable vscode cwd + ⚡ token-speed + multi-flex (single-harness)
      {
        const { lastFrame, unmount } = render(
          wrap(
            <Box flexDirection="column" paddingX={layout.pagePaddingX} width={cols}>
              <StatusLinePreview
                draftConfig={richCfg}
                activeScope="global"
                previewHarness="claude"
                compareAll={false}
                previewWidthMode="auto"
                terminalColumns={cols}
                isDirty={false}
                compact={layout.compact}
                layout={layout}
              />
            </Box>,
          ),
        );
        await tick(100);
        assertIntactCard(
          lastFrame() ?? '',
          `rich-single-${cols}`,
          layout.cardPaddingX,
          true,
          true,
          3,
        );
        unmount();
      }

      // 3. Compare Mode across all 5 harnesses (Claude / AGY / Grok / Codex / Pi, with ⚡ & ⏳)
      {
        const { lastFrame, unmount } = render(
          wrap(
            <Box flexDirection="column" paddingX={layout.pagePaddingX} width={cols}>
              <StatusLinePreview
                draftConfig={richCfg}
                activeScope="global"
                previewHarness="claude"
                compareAll={true}
                previewWidthMode="auto"
                terminalColumns={cols}
                isDirty={false}
                compact={layout.compact}
                layout={layout}
              />
            </Box>,
          ),
        );
        await tick(120);
        const compareRaw = lastFrame() ?? '';
        assertIntactCard(compareRaw, `rich-compare-${cols}`, layout.cardPaddingX, true, true, 1);
        const comparePlain = stripAnsiCodes(compareRaw);
        expect(comparePlain).not.toContain(BRAND_MARK_X_ROWS[0]);
        const comparePlainLines = comparePlain.split('\n').filter((l) => l.trim().length > 0);
        const cmpBrandIdx = comparePlainLines.findIndex((l) => l.includes('◈ X STATUSLINE │ v'));
        const cmpTitleIdx = comparePlainLines.findIndex((l) =>
          l.includes('Preview: All Harnesses (Compare Mode)'),
        );
        const cmpSubIdx = comparePlainLines.findIndex((l) =>
          l.includes('Showing live mock payloads across all 5 CLI harnesses'),
        );
        expect(cmpBrandIdx).toBe(0);
        expect(cmpTitleIdx).toBeGreaterThan(cmpBrandIdx);
        expect(cmpSubIdx - cmpTitleIdx).toBe(1);
        unmount();
      }
    }

    // 4. Narrow terminals (40, 60, 80 cols) keep unbroken rounded card borders in global & override dirty states
    for (const cols of [40, 60, 80]) {
      const layout = getLayoutTokens(cols, 24);
      for (const compareAll of [false, true]) {
        const { lastFrame, unmount } = render(
          wrap(
            <Box flexDirection="column" paddingX={layout.pagePaddingX} width={cols}>
              <StatusLinePreview
                draftConfig={baseCfg}
                activeScope="claude"
                previewHarness="claude"
                compareAll={compareAll}
                previewWidthMode="auto"
                terminalColumns={cols}
                isDirty={true}
                compact={layout.compact}
                layout={layout}
              />
            </Box>,
          ),
        );
        await tick(100);
        assertIntactCard(
          lastFrame() ?? '',
          `narrow-${cols}-${compareAll ? 'cmp' : 'single'}`,
          layout.cardPaddingX,
          false,
          false,
          1,
        );
        unmount();
      }
    }
  });

  it('fits MainMenu, TransferMenu, WidgetPicker, PowerlineSetup, ColorMenu, and WidgetConfigModal within 80x24 without vertical overflow', async () => {
    const cfg = createDefaultConfig();
    const cols = 80;
    const rows = 24;
    const layout = getLayoutTokens(cols, rows);

    const previewEl = (
      <StatusLinePreview
        draftConfig={cfg}
        activeScope="global"
        previewHarness="claude"
        compareAll={false}
        previewWidthMode="auto"
        terminalColumns={cols}
        isDirty={true}
        compact={layout.compact}
        layout={layout}
      />
    );

    const views: Array<{ name: string; node: React.ReactElement }> = [
      {
        name: 'MainMenu',
        node: (
          <MainMenu
            config={cfg}
            activeScope="global"
            isDirty={true}
            width={layout.maxContentWidth}
            compact={layout.compact}
            layout={layout}
            onSelect={() => {}}
          />
        ),
      },
      {
        name: 'TransferMenu',
        node: (
          <TransferMenu
            config={cfg}
            isDirty={true}
            width={layout.maxContentWidth}
            compact={layout.compact}
            layout={layout}
            onImportConfig={() => {}}
            onNotify={() => {}}
            onBack={() => {}}
          />
        ),
      },
      {
        name: 'WidgetPicker',
        node: (
          <WidgetPicker
            lineNumber={1}
            nextWidgetId="99"
            maxVisible={layout.listMaxVisible}
            width={layout.maxContentWidth}
            compact={layout.compact}
            layout={layout}
            onSelect={() => {}}
            onCancel={() => {}}
          />
        ),
      },
      {
        name: 'PowerlineSetup',
        node: (
          <PowerlineSetup
            config={cfg}
            scope="global"
            width={layout.maxContentWidth}
            compact={layout.compact}
            layout={layout}
            onChangeConfig={() => {}}
            onBack={() => {}}
          />
        ),
      },
      {
        name: 'ColorMenu',
        node: (
          <ColorMenu
            config={cfg}
            scope="global"
            initialLineIndex={0}
            maxVisible={layout.listMaxVisible}
            width={layout.maxContentWidth}
            compact={layout.compact}
            layout={layout}
            onChangeConfig={() => {}}
            onBack={() => {}}
          />
        ),
      },
      {
        name: 'WidgetConfigModal',
        node: (
          <WidgetConfigModal
            widget={{ id: 'rl1', type: 'rate-limit-5h' }}
            widgetNumber={1}
            width={layout.maxContentWidth}
            compact={layout.compact}
            layout={layout}
            onSave={() => {}}
            onCancel={() => {}}
          />
        ),
      },
    ];

    for (const view of views) {
      const { lastFrame, unmount } = render(
        wrap(
          <Box
            flexDirection="column"
            width={cols}
            paddingX={layout.pagePaddingX}
            paddingY={layout.pagePaddingY}
          >
            {previewEl}
            {view.node}
          </Box>,
        ),
      );
      await tick(80);
      const renderedLines = stripAnsiCodes(lastFrame() ?? '').split('\n');
      expect(
        renderedLines.length,
        `80x24 ${view.name} height ${renderedLines.length} exceeded ${rows} rows`,
      ).toBeLessThanOrEqual(rows);
      unmount();
    }
  });
});

describe('TUI Gradient Brand Header & OKLab Utilities', () => {
  it('samples exact OKLab palette endpoints, skips whitespace, and quantizes long borders with exact corner continuity', () => {
    expect(parseHexColor('#5c7cfa')).toEqual({ r: 92, g: 124, b: 250 });
    expect(parseHexColor('#0f8')).toEqual({ r: 0, g: 255, b: 136 });
    expect(parseHexColor('not-a-color')).toBeNull();
    expect(rgbToHex({ r: 92, g: 124, b: 250 })).toBe('#5c7cfa');

    const retro = GRADIENT_PALETTES.retro;
    expect(sampleGradientHex(retro, 0)).toBe(retro[0]);
    expect(sampleGradientHex(retro, 1)).toBe(retro[retro.length - 1]);

    const titleSpans = buildGradientSpans('xstatusline Configuration', 'retro');
    expect(titleSpans.map((s) => s.text).join('')).toBe('xstatusline Configuration');
    // Whitespace stays uncolored while first & last non-space chars hit exact retro endpoints
    expect(titleSpans.some((s) => s.text === ' ' && s.color === undefined)).toBe(true);
    const coloredSpans = titleSpans.filter((s) => s.color !== undefined);
    expect(coloredSpans[0]?.color).toBe(retro[0]);
    expect(coloredSpans[coloredSpans.length - 1]?.color).toBe(retro[retro.length - 1]);
    // Smooth progression produces many distinct colors across the title
    expect(new Set(coloredSpans.map((s) => s.color)).size).toBeGreaterThanOrEqual(20);

    // Long border quantization caps React spans while matching left/right vertical border colors
    const borderText = `╭${'─'.repeat(94)}╮`;
    const borderSpans = buildGradientSpans(borderText, 'borderGlobal', 24);
    expect(borderSpans.map((s) => s.text).join('')).toBe(borderText);
    expect(borderSpans.length).toBeLessThanOrEqual(24);
    expect(borderSpans[0]?.color).toBe(GRADIENT_PALETTES.borderGlobal[0]);
    expect(borderSpans[borderSpans.length - 1]?.color).toBe(
      GRADIENT_PALETTES.borderGlobal[GRADIENT_PALETTES.borderGlobal.length - 1],
    );
  });

  it('samples 2D diagonal OKLab gradients with top-to-bottom lightness bevel, whitespace preservation, and Override palettes', () => {
    const relativeLuma = (hex: string): number => {
      const rgb = parseHexColor(hex);
      expect(rgb, `Expected valid hex color, got "${hex}"`).not.toBeNull();
      return 0.2126 * rgb!.r + 0.7152 * rgb!.g + 0.0722 * rgb!.b;
    };

    // sampleGradientOklabHex endpoints, parity at delta=0, lightness bevel, and clamping
    const aurora = GRADIENT_PALETTES.aurora;
    expect(sampleGradientOklabHex(aurora, 0, 0)).toBe(aurora[0]);
    expect(sampleGradientOklabHex(aurora, 1, 0)).toBe(aurora[aurora.length - 1]);
    expect(sampleGradientOklabHex(aurora, 0.5, 0)).toBe(sampleGradientHex(aurora, 0.5));

    const brighterMid = sampleGradientOklabHex(aurora, 0.5, 0.045);
    const neutralMid = sampleGradientOklabHex(aurora, 0.5, 0);
    const darkerMid = sampleGradientOklabHex(aurora, 0.5, -0.045);
    expect(relativeLuma(brighterMid)).toBeGreaterThan(relativeLuma(neutralMid));
    expect(relativeLuma(neutralMid)).toBeGreaterThan(relativeLuma(darkerMid));

    // Clamping OKLab L to [0, 1] saturates chromatic colors while reaching #ffffff/#000000 on achromatic stops
    const clampedHigh = sampleGradientOklabHex(aurora, 0.5, 10);
    const clampedLow = sampleGradientOklabHex(aurora, 0.5, -10);
    expect(clampedHigh).toBe(sampleGradientOklabHex(aurora, 0.5, 1));
    expect(clampedLow).toBe(sampleGradientOklabHex(aurora, 0.5, -1));
    expect(relativeLuma(clampedHigh)).toBeGreaterThan(relativeLuma(brighterMid));
    expect(relativeLuma(clampedLow)).toBeLessThan(relativeLuma(darkerMid));
    expect(sampleGradientOklabHex(['#808080', '#808080'], 0.5, 10)).toBe('#ffffff');
    expect(sampleGradientOklabHex(['#808080', '#808080'], 0.5, -10)).toBe('#000000');

    // Wordmark geometry invariants: 5 + 2 + 42 === 49 cols across every row
    expect(BRAND_WORDMARK_WIDTH).toBe(49);
    for (const row of BRAND_MARK_X_ROWS) {
      expect(displayWidth(row)).toBe(5);
    }
    for (const row of BRAND_WORD_ROWS) {
      expect(displayWidth(row)).toBe(42);
    }

    // 2D Aurora Prism diagonal progression & whitespace preservation
    const word2D = buildGradient2DSpans(BRAND_WORD_ROWS, 'aurora');
    expect(word2D).toHaveLength(3);
    for (let r = 0; r < BRAND_WORD_ROWS.length; r += 1) {
      expect(word2D[r]!.map((s) => s.text).join('')).toBe(BRAND_WORD_ROWS[r]);
      expect(word2D[r]!.some((s) => /^\s+$/.test(s.text) && s.color === undefined)).toBe(true);
      expect(word2D[r]!.filter((s) => s.color !== undefined).every((s) => !/\s/.test(s.text))).toBe(
        true,
      );
    }

    const row0Colored = word2D[0]!.filter((s) => s.color !== undefined);
    const row2Colored = word2D[2]!.filter((s) => s.color !== undefined);
    expect(row0Colored[0]?.color).not.toBe(row0Colored[row0Colored.length - 1]?.color);
    expect(row0Colored[0]?.color).not.toBe(row2Colored[0]?.color);

    const allAuroraColors = new Set(
      word2D.flatMap((row) => row.filter((s) => s.color !== undefined).map((s) => s.color!)),
    );
    expect(allAuroraColors.size).toBeGreaterThanOrEqual(30);

    // Top row (row 0) is strictly brighter than bottom row (row 2)
    expect(relativeLuma(row0Colored[0]!.color!)).toBeGreaterThan(
      relativeLuma(row2Colored[0]!.color!),
    );
    const avgLuma = (spans: Array<{ color?: string }>): number => {
      const vals = spans.map((s) => relativeLuma(s.color!));
      return vals.reduce((acc, v) => acc + v, 0) / vals.length;
    };
    expect(avgLuma(row0Colored)).toBeGreaterThan(avgLuma(row2Colored));

    // Override palettes (Solar Amber Aurora + Override Mark)
    const overrideWord2D = buildGradient2DSpans(BRAND_WORD_ROWS, 'auroraOverride');
    expect(overrideWord2D).toHaveLength(3);
    for (let r = 0; r < BRAND_WORD_ROWS.length; r += 1) {
      expect(overrideWord2D[r]!.map((s) => s.text).join('')).toBe(BRAND_WORD_ROWS[r]);
    }
    const overrideRow0First = overrideWord2D[0]!.find((s) => s.color !== undefined)!.color!;
    const overrideRow2First = overrideWord2D[2]!.find((s) => s.color !== undefined)!.color!;
    expect(relativeLuma(overrideRow0First)).toBeGreaterThan(relativeLuma(overrideRow2First));

    const auroraTopRgb = parseHexColor(row0Colored[0]!.color!)!;
    const overrideTopRgb = parseHexColor(overrideRow0First)!;
    expect(auroraTopRgb.b).toBeGreaterThan(auroraTopRgb.r);
    expect(overrideTopRgb.r).toBeGreaterThan(overrideTopRgb.b);

    const globalMark2D = buildGradient2DSpans(BRAND_MARK_X_ROWS, 'auroraMark');
    const overrideMark2D = buildGradient2DSpans(BRAND_MARK_X_ROWS, 'auroraOverrideMark');
    expect(overrideMark2D).toHaveLength(3);
    for (let r = 0; r < BRAND_MARK_X_ROWS.length; r += 1) {
      expect(overrideMark2D[r]!.map((s) => s.text).join('')).toBe(BRAND_MARK_X_ROWS[r]);
      expect(overrideMark2D[r]!.some((s) => /^\s+$/.test(s.text) && s.color === undefined)).toBe(
        true,
      );
    }
    expect(overrideMark2D[0]![0]?.color).not.toBe(globalMark2D[0]![0]?.color);
  });

  it('resolves hero row mode and preview height budgets accurately for 1-row vs 3-row Hero banners', () => {
    expect(HERO_EXPANDED_MIN_WIDTH).toBe(74);
    expect(HERO_EXPANDED_MIN_ROWS).toBe(28);

    expect(resolveHeroRows('auto', 74, 28, false)).toBe(3);
    expect(resolveHeroRows('auto', 96, 36, false)).toBe(3);
    expect(resolveHeroRows('auto', 73, 36, false)).toBe(1);
    expect(resolveHeroRows('auto', 96, 27, false)).toBe(1);
    expect(resolveHeroRows('auto', 96, 36, true)).toBe(1);
    expect(resolveHeroRows('compact', 116, 40, false)).toBe(1);
    expect(resolveHeroRows('expanded', 74, 24, false)).toBe(3);
    expect(resolveHeroRows('expanded', 73, 40, false)).toBe(1);
    expect(resolveHeroRows('expanded', 96, 40, true)).toBe(1);

    for (const rows of [24, 30, 36, 40]) {
      const tokens = getLayoutTokens(100, rows);
      expect(estimatePreviewCardRows(tokens, 2, false)).toBe(
        estimatePreviewCardRows(tokens, 2, false, 1),
      );
      expect(
        estimatePreviewCardRows(tokens, 2, false, 3) - estimatePreviewCardRows(tokens, 2, false, 1),
      ).toBe(2);
      // Compare Mode always collapses to 1-row bar regardless of heroRows argument
      expect(estimatePreviewCardRows(tokens, 2, true, 3)).toBe(
        estimatePreviewCardRows(tokens, 2, true, 1),
      );
    }
  });

  it('adapts the hero xstatusline brand banner cleanly across expanded 3-row Hero, sub-screen compact, and narrow widths without losing alignment', async () => {
    const cfg = createDefaultConfig();

    // 1. Wide 100x36 Global (heroMode="auto"): 3-row Geometric Half-Block Hero + full right metadata
    {
      const layout = getLayoutTokens(100, 36);
      const { lastFrame, unmount } = render(
        wrap(
          <StatusLinePreview
            draftConfig={cfg}
            activeScope="global"
            previewHarness="claude"
            compareAll={false}
            previewWidthMode="auto"
            terminalColumns={100}
            isDirty={false}
            compact={layout.compact}
            layout={layout}
            heroMode="auto"
            version="0.1.0"
          />,
        ),
      );
      await tick(80);
      const plain = stripAnsiCodes(lastFrame() ?? '');
      const lines = plain.split('\n').filter((l) => l.trim().length > 0);
      const topIdx = lines.findIndex((l) => l.startsWith('╭'));
      expect(topIdx).toBe(3);
      expect(lines[0]).toContain(BRAND_MARK_X_ROWS[0]);
      expect(lines[0]).toContain(BRAND_WORD_ROWS[0]);
      expect(lines[0]).toContain('[🌐 Global]  ● saved');
      expect(lines[1]).toContain(BRAND_MARK_X_ROWS[1]);
      expect(lines[1]).toContain(BRAND_WORD_ROWS[1]);
      expect(lines[1]).toContain('v0.1.0 · xsl');
      expect(lines[2]).toContain(BRAND_MARK_X_ROWS[2]);
      expect(lines[2]).toContain(BRAND_WORD_ROWS[2]);
      expect(lines[2]).toContain(BRAND_TAGLINE_FULL);
      for (let r = 0; r < 3; r += 1) {
        expect(displayWidth(lines[r]!)).toBe(96);
      }
      expect(displayWidth(lines[topIdx]!)).toBe(96);
      unmount();
    }

    // 2. Standard 80x30 Override dirty (heroMode="auto"): 3-row Hero at cardTotalWidth=76 with short scope & tagline fallbacks
    {
      const layout = getLayoutTokens(80, 30);
      const { lastFrame, unmount } = render(
        wrap(
          <StatusLinePreview
            draftConfig={cfg}
            activeScope="claude"
            previewHarness="claude"
            compareAll={false}
            previewWidthMode="auto"
            terminalColumns={80}
            isDirty={true}
            compact={layout.compact}
            layout={layout}
            heroMode="auto"
            version="0.1.0"
          />,
        ),
      );
      await tick(80);
      const plain = stripAnsiCodes(lastFrame() ?? '');
      const lines = plain.split('\n').filter((l) => l.trim().length > 0);
      const topIdx = lines.findIndex((l) => l.startsWith('╭'));
      expect(topIdx).toBe(3);
      expect(lines[0]).toContain(BRAND_MARK_X_ROWS[0]);
      expect(lines[0]).toContain(BRAND_WORD_ROWS[0]);
      expect(lines[0]).toContain('[✻ Claude]');
      expect(lines[0]).toContain('◉ unsaved');
      expect(lines[1]).toContain('v0.1.0 · xsl');
      expect(lines[2]).toContain(BRAND_TAGLINE_SHORT);
      expect(lines[2]).not.toContain(BRAND_TAGLINE_FULL);
      for (let r = 0; r < 3; r += 1) {
        expect(displayWidth(lines[r]!)).toBe(76);
      }
      expect(displayWidth(lines[topIdx]!)).toBe(76);
      unmount();
    }

    // 3. Sub-screen 100x36 (heroMode="compact"): 1-row Aurora bar
    {
      const layout = getLayoutTokens(100, 36);
      const { lastFrame, unmount } = render(
        wrap(
          <StatusLinePreview
            draftConfig={cfg}
            activeScope="global"
            previewHarness="claude"
            compareAll={false}
            previewWidthMode="auto"
            terminalColumns={100}
            isDirty={false}
            compact={layout.compact}
            layout={layout}
            heroMode="compact"
            version="0.1.0"
          />,
        ),
      );
      await tick(80);
      const plain = stripAnsiCodes(lastFrame() ?? '');
      const lines = plain.split('\n').filter((l) => l.trim().length > 0);
      const topIdx = lines.findIndex((l) => l.startsWith('╭'));
      expect(topIdx).toBe(1);
      expect(lines[0]).toContain('◈ X STATUSLINE │ v0.1.0');
      expect(lines[0]).toContain('[🌐 Global]  ● saved');
      expect(plain).not.toContain(BRAND_MARK_X_ROWS[0]);
      expect(displayWidth(lines[0]!)).toBe(96);
      unmount();
    }

    // 4. Medium narrow 60x24 Override dirty (cardTotalWidth=58): 1-row Aurora bar with full scope badge + ◉ unsaved
    {
      const layout = getLayoutTokens(60, 24);
      const { lastFrame, unmount } = render(
        wrap(
          <StatusLinePreview
            draftConfig={cfg}
            activeScope="claude"
            previewHarness="claude"
            compareAll={false}
            previewWidthMode="auto"
            terminalColumns={60}
            isDirty={true}
            compact={layout.compact}
            layout={layout}
            version="0.1.0"
          />,
        ),
      );
      await tick(80);
      const plain = stripAnsiCodes(lastFrame() ?? '');
      const lines = plain.split('\n').filter((l) => l.trim().length > 0);
      const topIdx = lines.findIndex((l) => l.startsWith('╭'));
      expect(topIdx).toBe(1);
      expect(lines[0]).toContain('◈ X STATUSLINE │ v0.1.0');
      expect(lines[0]).toContain('[✻ Claude Override]');
      expect(lines[0]).toContain('◉ unsaved');
      expect(displayWidth(lines[0]!)).toBe(58);
      unmount();
    }

    // 5. Ultra-narrow 40x24 Override dirty (cardTotalWidth=38): collapses cleanly to ◈ XSTATUSLINE + [✻ Claude] + ◉ unsaved
    {
      const layout = getLayoutTokens(40, 24);
      const { lastFrame, unmount } = render(
        wrap(
          <StatusLinePreview
            draftConfig={cfg}
            activeScope="claude"
            previewHarness="claude"
            compareAll={false}
            previewWidthMode="auto"
            terminalColumns={40}
            isDirty={true}
            compact={layout.compact}
            layout={layout}
            version="0.1.0"
          />,
        ),
      );
      await tick(80);
      const plain = stripAnsiCodes(lastFrame() ?? '');
      const lines = plain.split('\n').filter((l) => l.trim().length > 0);
      const topIdx = lines.findIndex((l) => l.startsWith('╭'));
      expect(topIdx).toBe(1);
      expect(lines[0]).toContain('◈ XSTATUSLINE');
      expect(lines[0]).toContain('[✻ Claude]');
      expect(lines[0]).toContain('◉ unsaved');
      expect(displayWidth(lines[0]!)).toBe(38);
      unmount();
    }

    // 6. Direct BrandBanner compact progressive fallbacks (◈ XSTATUSLINE │ v0.1.0 at 53 cols; ◈ XSL at 31 cols)
    {
      const claudeBadge = getScopeBadgeInfo('claude');
      const mid = render(
        <BrandBanner
          width={53}
          version="0.1.0"
          scopeBadge={claudeBadge}
          isDirty={true}
          heroRows={1}
        />,
      );
      await tick(40);
      const midPlain = stripAnsiCodes(mid.lastFrame() ?? '');
      expect(midPlain).toContain('◈ XSTATUSLINE │ v0.1.0');
      expect(midPlain).toContain('[✻ Claude Override]');
      expect(midPlain).toContain('◉ unsaved');
      expect(displayWidth(midPlain)).toBe(53);
      mid.unmount();

      const tight = render(
        <BrandBanner
          width={31}
          version="0.1.0"
          scopeBadge={claudeBadge}
          isDirty={true}
          heroRows={1}
        />,
      );
      await tick(40);
      const tightPlain = stripAnsiCodes(tight.lastFrame() ?? '');
      expect(tightPlain).toContain('◈ XSL');
      expect(tightPlain).toContain('[✻ Claude]');
      expect(tightPlain).toContain('◉ unsaved');
      expect(displayWidth(tightPlain)).toBe(31);
      tight.unmount();
    }
  });

  it('renders KeyHintBar with dual-tone keycap styling while preserving exact plain-text content without wrapping', async () => {
    const hints =
      '↑↓/jk Navigate · Enter Select · Tab/1-5 Preview · v Compare All · w Width · ^S Save';
    const layout = getLayoutTokens(100, 36);

    // 1. Verify dual-tone React <Text> styling tokens unconditionally (even under non-TTY / NO_COLOR)
    const tree = KeyHintBar({ hints, width: 96, compact: false, layout });
    const styledRuns: Array<{ text: string; color?: string; bold?: boolean }> = [];
    const collectTextRuns = (node: React.ReactNode): void => {
      if (node === null || node === undefined || typeof node === 'boolean') return;
      if (Array.isArray(node)) {
        for (const child of node) collectTextRuns(child);
        return;
      }
      if (!React.isValidElement(node)) return;
      const props = node.props as {
        children?: React.ReactNode;
        color?: string;
        bold?: boolean;
      };
      if (typeof props.children === 'string') {
        styledRuns.push({ text: props.children, color: props.color, bold: props.bold });
        return;
      }
      collectTextRuns(props.children);
    };
    collectTextRuns(tree);

    expect(styledRuns[0]).toEqual({
      text: '─'.repeat(96),
      color: TUI_COLORS.dividerSubtle,
      bold: undefined,
    });
    const hintRuns = styledRuns.slice(1);
    expect(hintRuns.map((r) => r.text).join('')).toBe(hints);
    expect(hintRuns).toContainEqual({ text: '↑↓/jk', color: TUI_COLORS.keycap, bold: true });
    expect(hintRuns).toContainEqual({
      text: ' Navigate',
      color: TUI_COLORS.muted,
      bold: undefined,
    });
    expect(hintRuns).toContainEqual({ text: ' · ', color: TUI_COLORS.border, bold: undefined });
    expect(hintRuns).toContainEqual({ text: 'Enter', color: TUI_COLORS.keycap, bold: true });
    expect(hintRuns).toContainEqual({ text: ' Select', color: TUI_COLORS.muted, bold: undefined });
    expect(hintRuns).toContainEqual({ text: '^S', color: TUI_COLORS.keycap, bold: true });
    expect(hintRuns).toContainEqual({ text: ' Save', color: TUI_COLORS.muted, bold: undefined });

    // 2. Render via Ink at full width: exact plain-text parity, zero wrapping
    {
      const { lastFrame, unmount } = render(
        wrap(<KeyHintBar hints={hints} width={96} compact={false} layout={layout} />),
      );
      await tick(60);
      const raw = lastFrame() ?? '';
      const plain = stripAnsiCodes(raw);
      const lines = plain.split('\n').filter((l) => l.length > 0);
      expect(lines).toHaveLength(2);
      expect(lines[0]).toBe('─'.repeat(96));
      expect(lines[1]).toBe(hints);
      expect(displayWidth(lines[1]!)).toBeLessThanOrEqual(96);

      // When ANSI output is active (TTY / FORCE_COLOR), assert dual-tone SGR transitions on the hint line
      if (raw !== plain) {
        const rawLines = raw.split('\n').filter((l) => stripAnsiCodes(l).length > 0);
        const sgrCodes = rawLines[1]?.match(/\u001B\[[0-9;]*m/g) ?? [];
        expect(new Set(sgrCodes).size).toBeGreaterThanOrEqual(3);
      }
      unmount();
    }

    // 3. Narrow width: pre-truncates cleanly onto a single non-wrapping line
    {
      const { lastFrame, unmount } = render(
        wrap(
          <KeyHintBar hints={hints} width={34} compact={true} layout={getLayoutTokens(40, 24)} />,
        ),
      );
      await tick(60);
      const lines = stripAnsiCodes(lastFrame() ?? '')
        .split('\n')
        .filter((l) => l.length > 0);
      expect(lines).toHaveLength(2);
      expect(lines[0]).toBe('─'.repeat(34));
      expect(displayWidth(lines[1]!)).toBeLessThanOrEqual(34);
      expect(lines[1]).toContain('↑↓/jk Navigate');
      unmount();
    }
  });
});
