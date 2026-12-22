import fs from 'node:fs';
import React, { useState } from 'react';
import { render } from 'ink-testing-library';
import { describe, expect, it, vi } from 'vitest';
import { createDefaultConfig } from '../../src/config/defaults.js';
import type { StatuslineConfig } from '../../src/config/schema.js';
import { ColorMenu } from '../../src/tui/components/ColorMenu.js';
import { HarnessOverridesMenu } from '../../src/tui/components/HarnessOverridesMenu.js';
import { ItemsEditor } from '../../src/tui/components/ItemsEditor.js';
import { PowerlineSetup } from '../../src/tui/components/PowerlineSetup.js';
import { UpdateModal } from '../../src/tui/components/UpdateModal.js';
import { WidgetConfigModal } from '../../src/tui/components/WidgetConfigModal.js';
import { InputLockProvider, useSafeInput } from '../../src/tui/hooks/useSafeInput.js';
import {
  getEffectiveConfigForScope,
  resetHarnessOverride,
  resetNestedScopeField,
  resetScopeField,
  summarizeHarnessOverride,
  updateCacheSettingsForScope,
  updateFieldForScope,
  updateLinesForScope,
  updateNumberFormatForScope,
  updatePowerlineForScope,
  type ConfigScope,
} from '../../src/tui/state/scope-helpers.js';
import { createInitialTuiState, tuiReducer } from '../../src/tui/state/store.js';
import { getLayoutTokens } from '../../src/tui/style/layout.js';

const tick = async (ms = 25): Promise<void> => {
  await new Promise<void>((resolve) => setTimeout(resolve, ms));
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
};

describe('TUI Layout Tokens, Store & Scope Helpers', () => {
  it('switches between comfortable (>=26 rows) and compact (<26 rows) spacing tokens', () => {
    const comfortable = getLayoutTokens(120, 32);
    expect(comfortable.compact).toBe(false);
    expect(comfortable.pagePaddingX).toBe(2);
    expect(comfortable.pagePaddingY).toBe(1);
    expect(comfortable.sectionGap).toBe(1);

    const compact = getLayoutTokens(80, 22);
    expect(compact.compact).toBe(true);
    expect(compact.pagePaddingX).toBe(1);
    expect(compact.pagePaddingY).toBe(0);
    expect(compact.sectionGap).toBe(0);
  });

  it('isolates harness override edits from global config and supports clean reset', () => {
    const base = createDefaultConfig();
    expect(base.theme).toBe('catppuccin-mocha');
    expect(base.powerline.enabled).toBe(true);

    // Modify Codex override theme and powerline
    let next = updateFieldForScope(base, 'codex', 'theme', 'nord');
    next = updatePowerlineForScope(next, 'codex', { enabled: false, style: 'round' });
    next = updateLinesForScope(next, 'codex', [[{ id: '1', type: 'model' }]]);

    // Global remains completely untouched
    expect(next.theme).toBe('catppuccin-mocha');
    expect(next.powerline.enabled).toBe(true);
    expect(next.lines).toHaveLength(2);

    // Codex resolved config sees overrides
    const codexEff = getEffectiveConfigForScope(next, 'codex');
    expect(codexEff.theme).toBe('nord');
    expect(codexEff.powerline.enabled).toBe(false);
    expect(codexEff.lines).toHaveLength(1);
    expect(codexEff.lines[0][0].type).toBe('model');

    // Summary reflects overrides
    const summary = summarizeHarnessOverride(next, 'codex');
    expect(summary.count).toBeGreaterThanOrEqual(3);
    expect(summary.summary).toContain('Theme: nord');
    expect(summary.summary).toContain('Powerline: OFF');

    // Reset single field
    const withoutTheme = resetScopeField(next, 'codex', 'theme');
    expect(getEffectiveConfigForScope(withoutTheme, 'codex').theme).toBe('catppuccin-mocha');
    expect(withoutTheme.overrides.codex?.lines).toHaveLength(1);

    // Reset entire harness override
    const cleared = resetHarnessOverride(withoutTheme, 'codex');
    expect(cleared.overrides.codex).toBeUndefined();
    expect(summarizeHarnessOverride(cleared, 'codex').count).toBe(0);
  });

  it('tracks dirty state, preview cycling, and input lock in tuiReducer', () => {
    const initial = createInitialTuiState(createDefaultConfig());
    expect(initial.isDirty).toBe(false);
    expect(initial.previewHarness).toBe('claude');
    expect(initial.previewWidthMode).toBe('auto');

    const edited = tuiReducer(initial, {
      type: 'UPDATE_DRAFT',
      updater: (d) => updateFieldForScope(d, 'global', 'theme', 'dracula'),
    });
    expect(edited.isDirty).toBe(true);
    expect(edited.draftConfig.theme).toBe('dracula');

    const saved = tuiReducer(edited, {
      type: 'MARK_SAVED',
      config: edited.draftConfig,
      toastText: 'Saved',
    });
    expect(saved.isDirty).toBe(false);
    expect(saved.toast?.kind).toBe('success');

    const cycled = tuiReducer(saved, { type: 'CYCLE_PREVIEW_HARNESS' });
    expect(cycled.previewHarness).toBe('agy');

    const compared = tuiReducer(cycled, { type: 'TOGGLE_COMPARE_ALL' });
    expect(compared.compareAll).toBe(true);

    const widthNext = tuiReducer(compared, { type: 'CYCLE_PREVIEW_WIDTH' });
    expect(widthNext.previewWidthMode).toBe(120);

    const locked = tuiReducer(widthNext, { type: 'SET_INPUT_LOCKED', locked: true });
    expect(locked.inputLocked).toBe(true);
  });
});

describe('ItemsEditor + WidgetPicker (ink-testing-library)', () => {
  it('opens WidgetPicker, filters by "git", inserts git-branch, toggles merge/raw, reorders, and deletes', async () => {
    let latestConfig = createDefaultConfig();

    function Harness() {
      const [cfg, setCfg] = useState<StatuslineConfig>(() => createDefaultConfig());
      const [locked, setLocked] = useState(false);

      return (
        <InputLockProvider inputLocked={locked} setInputLocked={setLocked}>
          <ItemsEditor
            config={cfg}
            scope="global"
            lineIndex={0}
            onChangeConfig={(next) => {
              latestConfig = next;
              setCfg(next);
            }}
            onBack={() => {}}
          />
        </InputLockProvider>
      );
    }

    const { lastFrame, stdin, unmount } = render(<Harness />);
    await tick();

    const initialFrame = lastFrame() ?? '';
    expect(initialFrame).toContain('Edit Lines › Line 1 of 2');
    expect(initialFrame).toContain('[CC AGY GK CDX PI]');
    const originalCount = latestConfig.lines[0].length;

    // Press 'a' to open WidgetPicker
    stdin.write('a');
    await tick();
    expect(lastFrame()).toContain('Add Widget to Line 1');

    // Type 'git-branch' to filter
    stdin.write('git-branch');
    await tick();
    expect(lastFrame()).toContain('git-branch');

    // Press Enter to insert git-branch after index 0 (at index 1)
    stdin.write('\r');
    await tick();
    expect(latestConfig.lines[0]).toHaveLength(originalCount + 1);
    expect(latestConfig.lines[0][1].type).toBe('git-branch');

    // Press 'm' -> merge: 'merge', then 'm' again -> 'merge-no-pad'
    stdin.write('m');
    await tick();
    expect(latestConfig.lines[0][1].merge).toBe('merge');
    expect(lastFrame()).toContain('merge');
    expect(lastFrame()).not.toContain('merge:pad');
    stdin.write('m');
    await tick();
    expect(latestConfig.lines[0][1].merge).toBe('merge-no-pad');
    expect(lastFrame()).toContain('merge-no-pad');
    expect(lastFrame()).not.toContain('merge:tight');

    // Press 'r' -> toggle rawValue
    stdin.write('r');
    await tick();
    expect(latestConfig.lines[0][1].rawValue).toBe(true);

    // Press 'J' -> move git-branch down from index 1 to index 2
    stdin.write('J');
    await tick();
    expect(latestConfig.lines[0][2].type).toBe('git-branch');

    // Press 'd' -> delete git-branch
    stdin.write('d');
    await tick();
    expect(latestConfig.lines[0]).toHaveLength(originalCount);
    expect(latestConfig.lines[0].some((w) => w.type === 'git-branch')).toBe(false);

    unmount();
  });

  it('enters Move Mode on Enter, reorders with arrow/jk keys, blocks mutating keys while moving, and drops on Enter/Esc/Space without exiting', async () => {
    let latestConfig = createDefaultConfig();
    const onBack = vi.fn();

    function Harness() {
      const [cfg, setCfg] = useState<StatuslineConfig>(() => createDefaultConfig());
      const [locked, setLocked] = useState(false);

      return (
        <InputLockProvider inputLocked={locked} setInputLocked={setLocked}>
          <ItemsEditor
            config={cfg}
            scope="global"
            lineIndex={0}
            onChangeConfig={(next) => {
              latestConfig = next;
              setCfg(next);
            }}
            onBack={onBack}
          />
        </InputLockProvider>
      );
    }

    const { lastFrame, stdin, unmount } = render(<Harness />);
    await tick();

    const initialOrder = latestConfig.lines[0].map((w) => w.type);
    const originalCount = initialOrder.length;
    expect(originalCount).toBeGreaterThanOrEqual(3);
    expect(lastFrame()).toContain('Enter Move');
    expect(lastFrame()).not.toContain('[⇅ MOVING]');

    // Press Enter -> enter Move Mode on widget 0
    stdin.write('\r');
    await tick();
    const movingFrame = lastFrame() ?? '';
    expect(movingFrame).toContain('[⇅ MOVING]');
    expect(movingFrame).toContain('⇅ ');
    expect(movingFrame).toContain('Moving widget');
    expect(onBack).not.toHaveBeenCalled();

    // Down arrow moves widget 0 -> 1
    stdin.write('\u001B[B');
    await tick();
    expect(latestConfig.lines[0][0].type).toBe(initialOrder[1]);
    expect(latestConfig.lines[0][1].type).toBe(initialOrder[0]);

    // 'j' moves widget 1 -> 2
    stdin.write('j');
    await tick();
    expect(latestConfig.lines[0][2].type).toBe(initialOrder[0]);

    // Up arrow moves widget 2 -> 1
    stdin.write('\u001B[A');
    await tick();
    expect(latestConfig.lines[0][1].type).toBe(initialOrder[0]);

    // 'k' moves widget 1 -> 0
    stdin.write('k');
    await tick();
    expect(latestConfig.lines[0][0].type).toBe(initialOrder[0]);

    // Up arrow at top boundary (index 0) stays clamped at index 0 (no wrap-around)
    stdin.write('\u001B[A');
    await tick();
    expect(latestConfig.lines[0][0].type).toBe(initialOrder[0]);

    // While moving, destructive/type-cycling/modal keys MUST be ignored
    const snapshotBeforeBlockedKeys = JSON.stringify(latestConfig.lines[0]);
    for (const blocked of ['d', '\u001B[C', '\u001B[D', 'a', 'c', 'm', 'r', 'e']) {
      stdin.write(blocked);
      await tick();
    }
    expect(JSON.stringify(latestConfig.lines[0])).toBe(snapshotBeforeBlockedKeys);
    expect(latestConfig.lines[0]).toHaveLength(originalCount);
    expect(lastFrame()).toContain('[⇅ MOVING]');
    expect(lastFrame()).not.toContain('Add Widget to Line 1');

    // Enter drops cleanly without exiting ItemsEditor
    stdin.write('\r');
    await tick();
    expect(lastFrame()).not.toContain('[⇅ MOVING]');
    expect(lastFrame()).toContain('Enter Move');
    expect(onBack).not.toHaveBeenCalled();

    // Enter -> re-grab, then Esc drops ONLY Move Mode without calling onBack
    stdin.write('\r');
    await tick();
    expect(lastFrame()).toContain('[⇅ MOVING]');
    stdin.write('\u001B');
    await tick();
    expect(lastFrame()).not.toContain('[⇅ MOVING]');
    expect(onBack).not.toHaveBeenCalled();

    // Enter -> re-grab, then Space drops cleanly without calling onBack
    stdin.write('\r');
    await tick();
    expect(lastFrame()).toContain('[⇅ MOVING]');
    stdin.write(' ');
    await tick();
    expect(lastFrame()).not.toContain('[⇅ MOVING]');
    expect(onBack).not.toHaveBeenCalled();

    // 'a' still opens WidgetPicker cleanly after dropping
    stdin.write('a');
    await tick();
    expect(lastFrame()).toContain('Add Widget to Line 1');
    stdin.write('\u001B');
    await tick();
    expect(lastFrame()).toContain('Edit Lines › Line 1 of 2');

    // Esc while NOT moving exits ItemsEditor via onBack
    stdin.write('\u001B');
    await tick();
    expect(onBack).toHaveBeenCalledTimes(1);

    unmount();
  });

  it('opens WidgetPicker on Enter when line is empty and resets Move Mode cleanly when line shrinks to <= 1 widget', async () => {
    const emptyConfig: StatuslineConfig = {
      ...createDefaultConfig(),
      lines: [[]],
    };

    const emptyRender = render(
      <InputLockProvider inputLocked={false} setInputLocked={() => {}}>
        <ItemsEditor
          config={emptyConfig}
          scope="global"
          lineIndex={0}
          onChangeConfig={() => {}}
          onBack={() => {}}
        />
      </InputLockProvider>,
    );
    await tick();
    expect(emptyRender.lastFrame()).toContain("press 'a' or Enter to add a widget");

    emptyRender.stdin.write('\r');
    await tick();
    expect(emptyRender.lastFrame()).toContain('Add Widget to Line 1');
    emptyRender.unmount();

    // Single-widget line: Enter does not trap in Move Mode; shrinking from 2 -> 1 resets Move Mode
    let updateCfg!: (next: StatuslineConfig) => void;
    const onBack = vi.fn();
    const twoItemConfig: StatuslineConfig = {
      ...createDefaultConfig(),
      lines: [
        [
          { id: '1', type: 'harness' },
          { id: '2', type: 'model' },
        ],
      ],
    };

    function ShrinkHarness() {
      const [cfg, setCfg] = useState<StatuslineConfig>(twoItemConfig);
      updateCfg = setCfg;
      return (
        <InputLockProvider inputLocked={false} setInputLocked={() => {}}>
          <ItemsEditor
            config={cfg}
            scope="global"
            lineIndex={0}
            onChangeConfig={setCfg}
            onBack={onBack}
          />
        </InputLockProvider>
      );
    }

    const shrinkRender = render(<ShrinkHarness />);
    await tick();
    shrinkRender.stdin.write('\r');
    await tick();
    expect(shrinkRender.lastFrame()).toContain('[⇅ MOVING]');

    // Shrink line to 1 item externally -> Move Mode resets cleanly to false
    updateCfg({
      ...twoItemConfig,
      lines: [[{ id: '1', type: 'harness' }]],
    });
    await tick();
    expect(shrinkRender.lastFrame()).not.toContain('[⇅ MOVING]');

    // Pressing Enter on 1-widget line stays out of Move Mode, so Esc calls onBack immediately
    shrinkRender.stdin.write('\r');
    await tick();
    expect(shrinkRender.lastFrame()).not.toContain('[⇅ MOVING]');
    shrinkRender.stdin.write('\u001B');
    await tick();
    expect(onBack).toHaveBeenCalledTimes(1);

    shrinkRender.unmount();
  });

  it('duplicates selected widget directly below with fresh unique ID on c, selects clone, ignores Ctrl+C and empty lines, and isolates override scope', async () => {
    const initialConfig: StatuslineConfig = {
      ...createDefaultConfig(),
      lines: [
        [
          {
            id: '2',
            type: 'custom-text',
            text: 'hello',
            fg: '#89b4fa',
            bg: '#313244',
            bold: true,
            merge: 'merge',
            rawValue: true,
            metadata: { tag: 'v1' },
          },
          { id: '5', type: 'model' },
        ],
        [{ id: '12', type: 'cwd' }],
      ],
    };
    let latestConfig = structuredClone(initialConfig);

    function Harness() {
      const [cfg, setCfg] = useState<StatuslineConfig>(() => structuredClone(initialConfig));
      const [locked, setLocked] = useState(false);
      return (
        <InputLockProvider inputLocked={locked} setInputLocked={setLocked}>
          <ItemsEditor
            config={cfg}
            scope="global"
            lineIndex={0}
            width={100}
            onChangeConfig={(next) => {
              latestConfig = next;
              setCfg(next);
            }}
            onBack={() => {}}
          />
        </InputLockProvider>
      );
    }

    const { lastFrame, stdin, unmount } = render(<Harness />);
    await tick();

    expect(lastFrame()).toContain('c Copy');

    // Press 'c' on widget 0 -> inserts deep clone directly below (index 1) with ID > max across all lines ('13')
    stdin.write('c');
    await tick();
    expect(latestConfig.lines[0]).toHaveLength(3);
    expect(latestConfig.lines[0][0].id).toBe('2');
    expect(latestConfig.lines[0][1]).toEqual({
      ...latestConfig.lines[0][0],
      id: '13',
    });
    expect(latestConfig.lines[0][1].metadata).not.toBe(latestConfig.lines[0][0].metadata);
    expect(latestConfig.lines[0][2].id).toBe('5');

    // Selection moved to newly inserted duplicate (index 1): 'r' toggles rawValue ONLY on index 1
    stdin.write('r');
    await tick();
    expect(latestConfig.lines[0][0].rawValue).toBe(true);
    expect(latestConfig.lines[0][1].rawValue).toBe(false);

    // Pressing 'c' again duplicates index 1 to index 2 with next unique ID ('14')
    stdin.write('c');
    await tick();
    expect(latestConfig.lines[0]).toHaveLength(4);
    expect(latestConfig.lines[0][2].id).toBe('14');
    expect(latestConfig.lines[0][2].rawValue).toBe(false);

    // Ctrl+C must NOT trigger duplication
    stdin.write('\u0003');
    await tick();
    expect(latestConfig.lines[0]).toHaveLength(4);

    unmount();

    // Empty line: pressing 'c' is a safe no-op
    const onEmptyChange = vi.fn();
    const emptyRender = render(
      <InputLockProvider inputLocked={false} setInputLocked={() => {}}>
        <ItemsEditor
          config={{ ...createDefaultConfig(), lines: [[]] }}
          scope="global"
          lineIndex={0}
          onChangeConfig={onEmptyChange}
          onBack={() => {}}
        />
      </InputLockProvider>,
    );
    await tick();
    emptyRender.stdin.write('c');
    await tick();
    expect(onEmptyChange).not.toHaveBeenCalled();
    emptyRender.unmount();

    // Override scope ('codex'): duplicating writes only to overrides.codex.lines and leaves Global untouched
    let overrideConfig = createDefaultConfig();
    const originalGlobalLen = overrideConfig.lines[0].length;
    function OverrideHarness() {
      const [cfg, setCfg] = useState<StatuslineConfig>(() => createDefaultConfig());
      return (
        <InputLockProvider inputLocked={false} setInputLocked={() => {}}>
          <ItemsEditor
            config={cfg}
            scope="codex"
            lineIndex={0}
            onChangeConfig={(next) => {
              overrideConfig = next;
              setCfg(next);
            }}
            onBack={() => {}}
          />
        </InputLockProvider>
      );
    }
    const overrideRender = render(<OverrideHarness />);
    await tick();
    overrideRender.stdin.write('c');
    await tick();
    expect(overrideConfig.lines[0]).toHaveLength(originalGlobalLen);
    expect(overrideConfig.overrides.codex?.lines?.[0]).toHaveLength(originalGlobalLen + 1);
    expect(overrideConfig.overrides.codex?.lines?.[0][1].type).toBe(
      overrideConfig.overrides.codex?.lines?.[0][0].type,
    );
    expect(overrideConfig.overrides.codex?.lines?.[0][1].id).not.toBe(
      overrideConfig.overrides.codex?.lines?.[0][0].id,
    );
    overrideRender.unmount();
  });
});

describe('ColorMenu + HexInputModal + Input Lock (ink-testing-library)', () => {
  it('locks global hotkeys while typing in HexInputModal and applies #ff8800 cleanly', async () => {
    let latestConfig = createDefaultConfig();
    const globalHotkeySpy = vi.fn();

    function GlobalKeyWatcher() {
      useSafeInput((input) => {
        if (['j', 'k', 'v', 'w', '1'].includes(input)) {
          globalHotkeySpy(input);
        }
      });
      return null;
    }

    function Harness() {
      const [cfg, setCfg] = useState<StatuslineConfig>(() => createDefaultConfig());
      const [locked, setLocked] = useState(false);

      return (
        <InputLockProvider inputLocked={locked} setInputLocked={setLocked}>
          <GlobalKeyWatcher />
          <ColorMenu
            config={cfg}
            scope="global"
            initialLineIndex={0}
            onChangeConfig={(next) => {
              latestConfig = next;
              setCfg(next);
            }}
            onBack={() => {}}
          />
        </InputLockProvider>
      );
    }

    const { lastFrame, stdin, unmount } = render(<Harness />);
    await tick();

    expect(lastFrame()).toContain('Edit Colors › Line 1');
    expect(lastFrame()).toContain('[Foreground]');

    // Press 'f' to switch to Background mode
    stdin.write('f');
    await tick();
    expect(lastFrame()).toContain('[Background]');

    // Press 'b' to toggle Bold on widget 0
    stdin.write('b');
    await tick();
    expect(latestConfig.lines[0][0].bold).toBe(true);

    // Press 'h' to open HexInputModal (should acquire input lock!)
    stdin.write('h');
    await tick();
    expect(lastFrame()).toContain('Background Hex');

    // While HexInputModal is open, typing j/k/v MUST NOT trigger GlobalKeyWatcher
    globalHotkeySpy.mockClear();
    stdin.write('j');
    await tick();
    stdin.write('k');
    await tick();
    stdin.write('v');
    await tick();
    expect(globalHotkeySpy).not.toHaveBeenCalled();

    // Type valid hex color ff8800 and press Enter
    stdin.write('ff8800');
    await tick();
    expect(lastFrame()).toContain('Valid (#ff8800)');

    stdin.write('\r');
    await tick();
    expect(latestConfig.lines[0][0].bg).toBe('#ff8800');

    // Press 'r' to reset widget 0 colors and bold
    stdin.write('r');
    await tick();
    expect(latestConfig.lines[0][0].bg).toBeUndefined();
    expect(latestConfig.lines[0][0].bold).toBeUndefined();

    unmount();
  });
});

describe('PowerlineSetup & HarnessOverridesMenu (ink-testing-library)', () => {
  it('edits Codex scope Powerline & Theme without polluting Global settings', async () => {
    let latestConfig = createDefaultConfig();

    function Harness() {
      const [cfg, setCfg] = useState<StatuslineConfig>(() => createDefaultConfig());
      const [locked, setLocked] = useState(false);

      return (
        <InputLockProvider inputLocked={locked} setInputLocked={setLocked}>
          <PowerlineSetup
            config={cfg}
            scope="codex"
            onChangeConfig={(next) => {
              latestConfig = next;
              setCfg(next);
            }}
            onBack={() => {}}
          />
        </InputLockProvider>
      );
    }

    const { lastFrame, stdin, unmount } = render(<Harness />);
    await tick();

    const frame = lastFrame() ?? '';
    expect(frame).toContain('Powerline & Themes');
    expect(frame).toContain('Codex Override');
    expect(frame).toContain('Glyph & Emoji Self-Check');

    // Row 0 is Powerline Mode (Codex starts OFF by default). Space toggles to ON.
    stdin.write(' ');
    await tick();
    expect(latestConfig.overrides.codex?.powerline?.enabled).toBe(true);
    expect(latestConfig.powerline.enabled).toBe(true);

    // Move down to Row 1 (Theme Preset) and cycle right -> tokyo-night
    stdin.write('j');
    await tick();
    stdin.write(' ');
    await tick();
    expect(latestConfig.overrides.codex?.theme).toBe('tokyo-night');
    expect(latestConfig.theme).toBe('catppuccin-mocha');

    unmount();
  });

  it('selects harness scope and resets overrides via ConfirmModal in HarnessOverridesMenu', async () => {
    let latestConfig = createDefaultConfig();
    let selectedScope: ConfigScope = 'global';

    function Harness() {
      const [cfg, setCfg] = useState<StatuslineConfig>(() => createDefaultConfig());
      const [locked, setLocked] = useState(false);

      return (
        <InputLockProvider inputLocked={locked} setInputLocked={setLocked}>
          <HarnessOverridesMenu
            config={cfg}
            activeScope={selectedScope}
            onSelectScope={(s) => {
              selectedScope = s;
            }}
            onChangeConfig={(next) => {
              latestConfig = next;
              setCfg(next);
            }}
            onBack={() => {}}
          />
        </InputLockProvider>
      );
    }

    const { lastFrame, stdin, unmount } = render(<Harness />);
    await tick();

    expect(lastFrame()).toContain('Harness Overrides');
    expect(lastFrame()).toContain('Codex CLI (codex)');

    // Move down 3 times to Codex (index 3)
    stdin.write('j');
    await tick();
    stdin.write('j');
    await tick();
    stdin.write('j');
    await tick();

    // Press Enter -> selects codex scope
    stdin.write('\r');
    await tick();
    expect(selectedScope).toBe('codex');

    // Press 'r' -> opens ConfirmModal, then 'y' -> clears Codex override
    stdin.write('r');
    await tick();
    expect(lastFrame()).toContain('Reset Codex CLI Overrides');

    stdin.write('y');
    await tick();
    expect(latestConfig.overrides.codex).toBeUndefined();

    unmount();
  });

  it('invokes onOpenHostParams for the selected harness when pressing P in HarnessOverridesMenu', async () => {
    const opened: string[] = [];
    const cfg = createDefaultConfig();

    const { lastFrame, stdin, unmount } = render(
      <InputLockProvider inputLocked={false} setInputLocked={() => {}}>
        <HarnessOverridesMenu
          config={cfg}
          activeScope="global"
          width={96}
          onSelectScope={() => {}}
          onChangeConfig={() => {}}
          onOpenHostParams={(harnessId) => {
            opened.push(harnessId);
          }}
          onBack={() => {}}
        />
      </InputLockProvider>,
    );
    await tick();

    expect(lastFrame() ?? '').toContain('P Host Params');
    // Default selected is claude -> press 'p'
    stdin.write('p');
    await tick();
    // Move to agy (index 1) -> press 'P'
    stdin.write('j');
    await tick();
    stdin.write('P');
    await tick();

    expect(opened).toEqual(['claude', 'agy']);
    unmount();
  });

  it('auto-syncs default start/end caps when cycling Separator Style while preserving explicit none/none caps', async () => {
    let latestConfig = createDefaultConfig();

    function Harness() {
      const [cfg, setCfg] = useState<StatuslineConfig>(() => createDefaultConfig());
      const [locked, setLocked] = useState(false);

      return (
        <InputLockProvider inputLocked={locked} setInputLocked={setLocked}>
          <PowerlineSetup
            config={cfg}
            scope="global"
            onChangeConfig={(next) => {
              latestConfig = next;
              setCfg(next);
            }}
            onBack={() => {}}
          />
        </InputLockProvider>
      );
    }

    const { stdin, unmount } = render(<Harness />);
    await tick();

    // Move to Row 2 (Separator Style): arrow -> round -> slant -> thin
    stdin.write('j');
    await tick();
    stdin.write('j');
    await tick();

    stdin.write(' '); // arrow -> round
    await tick();
    expect(latestConfig.powerline.style).toBe('round');
    expect(latestConfig.powerline.startCap).toBe('\uE0B6');
    expect(latestConfig.powerline.endCap).toBe('\uE0B4');

    stdin.write(' '); // round -> slant
    await tick();
    expect(latestConfig.powerline.style).toBe('slant');
    expect(latestConfig.powerline.startCap).toBe('\uE0BA');
    expect(latestConfig.powerline.endCap).toBe('\uE0B8');

    stdin.write(' '); // slant -> thin
    await tick();
    expect(latestConfig.powerline.style).toBe('thin');
    expect(latestConfig.powerline.startCap).toBe('');
    expect(latestConfig.powerline.endCap).toBe('');

    stdin.write(' '); // thin -> none
    await tick();
    stdin.write(' '); // none -> arrow
    await tick();
    expect(latestConfig.powerline.style).toBe('arrow');
    expect(latestConfig.powerline.startCap).toBe('\uE0B2');
    expect(latestConfig.powerline.endCap).toBe('\uE0B0');

    // Move to Row 3 (Start / End Caps) and cycle: 0=/ -> 1=/ -> 2=/ -> 3=none/ -> 4=none/none
    stdin.write('j');
    await tick();
    stdin.write(' ');
    await tick();
    stdin.write(' ');
    await tick();
    stdin.write(' ');
    await tick();
    expect(latestConfig.powerline.startCap).toBe('');
    expect(latestConfig.powerline.endCap).toBe('\uE0B0');
    stdin.write(' ');
    await tick();
    expect(latestConfig.powerline.startCap).toBe('');
    expect(latestConfig.powerline.endCap).toBe('');

    // Move back up to Row 2 (Separator Style) and switch arrow -> round: explicit none/none stays preserved!
    stdin.write('k');
    await tick();
    stdin.write(' ');
    await tick();
    expect(latestConfig.powerline.style).toBe('round');
    expect(latestConfig.powerline.startCap).toBe('');
    expect(latestConfig.powerline.endCap).toBe('');

    unmount();
  });

  it('exposes Show Icon toggle in WidgetConfigModal for cache-rate and tokens-cached', async () => {
    const onSaveCached = vi.fn();
    const cachedModal = render(
      <InputLockProvider inputLocked={false} setInputLocked={vi.fn()}>
        <WidgetConfigModal
          widget={{ id: 'tc1', type: 'tokens-cached' }}
          widgetNumber={1}
          width={80}
          onSave={onSaveCached}
          onCancel={vi.fn()}
        />
      </InputLockProvider>,
    );
    await tick();
    expect(cachedModal.lastFrame() ?? '').toContain('Show Icon');
    // First field is Show Icon (default true) -> toggle OFF then Esc to save
    cachedModal.stdin.write(' ');
    await tick();
    cachedModal.stdin.write('\u001B');
    await tick();
    expect(onSaveCached).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'tc1', type: 'tokens-cached', showIcon: false }),
    );
    cachedModal.unmount();

    const onSaveRate = vi.fn();
    const rateModal = render(
      <InputLockProvider inputLocked={false} setInputLocked={vi.fn()}>
        <WidgetConfigModal
          widget={{ id: 'cr1', type: 'cache-rate' }}
          widgetNumber={2}
          width={80}
          onSave={onSaveRate}
          onCancel={vi.fn()}
        />
      </InputLockProvider>,
    );
    await tick();
    expect(rateModal.lastFrame() ?? '').toContain('Show Icon');
    // Fields: 0=Cache Scope, 1=Show TTL, 2=Show Misses, 3=Show Icon
    rateModal.stdin.write('\u001B[B');
    await tick();
    rateModal.stdin.write('\u001B[B');
    await tick();
    rateModal.stdin.write('\u001B[B');
    await tick();
    rateModal.stdin.write(' ');
    await tick();
    rateModal.stdin.write('\u001B');
    await tick();
    expect(onSaveRate).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'cr1', type: 'cache-rate', showIcon: false }),
    );
    rateModal.unmount();
  });

  it('propagates v4 fields (minimalistMode, defaultPaddingSide, inheritSeparatorColors, numberFormat, cache) in scope helpers and prunes empty overrides', () => {
    let cfg = createDefaultConfig();
    cfg = updateFieldForScope(cfg, 'global', 'minimalistMode', true);
    cfg = updateFieldForScope(cfg, 'global', 'defaultPaddingSide', 'left');
    cfg = updateFieldForScope(cfg, 'global', 'inheritSeparatorColors', true);
    cfg = updateCacheSettingsForScope(cfg, 'global', { gitTtlSeconds: 15 });
    cfg = updateNumberFormatForScope(cfg, 'global', { token: { style: 'compact', decimals: 1 } });

    const globalEff = getEffectiveConfigForScope(cfg, 'global');
    expect(globalEff.minimalistMode).toBe(true);
    expect(globalEff.defaultPaddingSide).toBe('left');
    expect(globalEff.inheritSeparatorColors).toBe(true);
    expect(globalEff.cache?.gitTtlSeconds).toBe(15);
    expect(globalEff.numberFormat?.token).toEqual({ style: 'compact', decimals: 1 });

    // Override per-harness without mutating global
    cfg = updateCacheSettingsForScope(cfg, 'claude', { customCommandTtlSeconds: 30 });
    cfg = updateNumberFormatForScope(cfg, 'claude', { cost: { style: 'whole' } });
    cfg = updateFieldForScope(cfg, 'claude', 'defaultPaddingSide', 'right');

    const claudeEff = getEffectiveConfigForScope(cfg, 'claude');
    expect(claudeEff.defaultPaddingSide).toBe('right');
    expect(claudeEff.cache?.gitTtlSeconds).toBe(15);
    expect(claudeEff.cache?.customCommandTtlSeconds).toBe(30);
    expect(claudeEff.numberFormat?.token).toEqual({ style: 'compact', decimals: 1 });
    expect(claudeEff.numberFormat?.cost).toEqual({ style: 'whole' });

    const summary = summarizeHarnessOverride(cfg, 'claude');
    expect(summary.summary).toContain('Pad side: right');
    expect(summary.summary).toContain('Number fmt');
    expect(summary.summary).toContain('Cache TTL');

    // Resetting all nested override fields prunes overrides.claude completely
    cfg = resetNestedScopeField(cfg, 'claude', 'cache', 'customCommandTtlSeconds');
    cfg = resetNestedScopeField(cfg, 'claude', 'numberFormat', 'cost');
    cfg = resetScopeField(cfg, 'claude', 'defaultPaddingSide');
    expect(cfg.overrides.claude).toBeUndefined();
  });

  it('toggles excludeFromAutoAlign (x) with [no-align] badge and cycles per-widget numberFormat (.) on numeric widgets in ItemsEditor', async () => {
    const initialConfig: StatuslineConfig = {
      ...createDefaultConfig(),
      powerline: {
        ...createDefaultConfig().powerline,
        enabled: true,
        autoAlign: true,
      },
      lines: [
        [
          { id: '1', type: 'session-cost', merge: 'merge' },
          { id: '2', type: 'tokens-total' },
          { id: '3', type: 'cwd' },
        ],
      ],
    };
    let latestConfig = structuredClone(initialConfig);

    function Harness() {
      const [cfg, setCfg] = useState<StatuslineConfig>(() => structuredClone(initialConfig));
      return (
        <InputLockProvider inputLocked={false} setInputLocked={() => {}}>
          <ItemsEditor
            config={cfg}
            scope="global"
            lineIndex={0}
            width={100}
            onChangeConfig={(next) => {
              latestConfig = next;
              setCfg(next);
            }}
            onBack={() => {}}
          />
        </InputLockProvider>
      );
    }

    const { lastFrame, stdin, unmount } = render(<Harness />);
    await tick();

    // Index 0 (`session-cost`): not merged from prev, numeric -> hints show both `x Align` and `. Num`
    const initFrame = lastFrame() ?? '';
    expect(initFrame).toContain('x Align');
    expect(initFrame).toContain('. Num');

    // Press 'x' -> toggles excludeFromAutoAlign ON and shows [no-align] badge
    stdin.write('x');
    await tick();
    expect(latestConfig.lines[0][0].excludeFromAutoAlign).toBe(true);
    expect(lastFrame() ?? '').toContain('[no-align]');

    // Press '.' cycles numberFormat.style: undefined -> precise -> compact -> whole -> undefined
    stdin.write('.');
    await tick();
    expect(latestConfig.lines[0][0].numberFormat?.style).toBe('precise');
    expect(lastFrame() ?? '').toContain('num:precise');

    stdin.write('.');
    await tick();
    expect(latestConfig.lines[0][0].numberFormat?.style).toBe('compact');

    stdin.write('.');
    await tick();
    expect(latestConfig.lines[0][0].numberFormat?.style).toBe('whole');

    stdin.write('.');
    await tick();
    expect(latestConfig.lines[0][0].numberFormat).toBeUndefined();

    // Move to index 1 (`tokens-total`), which IS merged from previous (`session-cost` has merge:'merge'):
    // pressing 'x' is blocked (cannot exclude merged widget from autoAlign), but '.' still works!
    stdin.write('j');
    await tick();
    expect(lastFrame() ?? '').not.toContain('x Align');
    stdin.write('x');
    await tick();
    expect(latestConfig.lines[0][1].excludeFromAutoAlign).toBeUndefined();

    stdin.write('.');
    await tick();
    expect(latestConfig.lines[0][1].numberFormat?.style).toBe('precise');

    // Move to index 2 (`cwd` — non-numeric, not merged from prev): '.' is a no-op, 'x' works!
    stdin.write('j');
    await tick();
    expect(lastFrame() ?? '').not.toContain('. Num');
    stdin.write('.');
    await tick();
    expect(latestConfig.lines[0][2].numberFormat).toBeUndefined();

    stdin.write('x');
    await tick();
    expect(latestConfig.lines[0][2].excludeFromAutoAlign).toBe(true);

    unmount();
  });

  it('preserves dim alongside fg/bg/bold when cycling widget type with Left/Right arrows', async () => {
    const base = createDefaultConfig();
    const initialConfig: StatuslineConfig = {
      ...base,
      lines: [
        [
          {
            id: '1',
            type: 'model',
            fg: '#89b4fa',
            bg: '#1e1e2e',
            bold: true,
            dim: true,
          },
        ],
      ],
    };
    let latestConfig = initialConfig;

    function Harness() {
      const [cfg, setCfg] = useState<StatuslineConfig>(() => structuredClone(initialConfig));
      return (
        <InputLockProvider inputLocked={false} setInputLocked={() => {}}>
          <ItemsEditor
            config={cfg}
            scope="global"
            lineIndex={0}
            width={100}
            onChangeConfig={(next) => {
              latestConfig = next;
              setCfg(next);
            }}
            onBack={() => {}}
          />
        </InputLockProvider>
      );
    }

    const { stdin, unmount } = render(<Harness />);
    await tick();

    // Right arrow cycles widget type while preserving fg, bg, bold, and dim
    stdin.write('\u001B[C');
    await tick();
    expect(latestConfig.lines[0][0].type).not.toBe('model');
    expect(latestConfig.lines[0][0].fg).toBe('#89b4fa');
    expect(latestConfig.lines[0][0].bg).toBe('#1e1e2e');
    expect(latestConfig.lines[0][0].bold).toBe(true);
    expect(latestConfig.lines[0][0].dim).toBe(true);

    unmount();
  });
});

describe('Scope Helpers update preservation & UpdateModal memoized probes', () => {
  it('includes cloned update settings in getEffectiveConfigForScope(config, "global")', () => {
    const base = createDefaultConfig();
    const withoutUpdate = getEffectiveConfigForScope(base, 'global');
    expect(withoutUpdate.update).toBeUndefined();

    const withUpdate: StatuslineConfig = {
      ...base,
      update: { mode: 'auto', checkIntervalHours: 12, channel: 'beta' },
    };
    const globalEff = getEffectiveConfigForScope(withUpdate, 'global');
    const claudeEff = getEffectiveConfigForScope(withUpdate, 'claude');

    expect(globalEff.update).toEqual({ mode: 'auto', checkIntervalHours: 12, channel: 'beta' });
    expect(globalEff.update).toEqual(claudeEff.update);
    expect(globalEff.update).not.toBe(withUpdate.update);
  });

  it('memoizes detectInstallMethod() and readUpdateState() across UpdateModal keystroke re-renders', async () => {
    const lstatSpy = vi.spyOn(fs, 'lstatSync');
    const existsSpy = vi.spyOn(fs, 'existsSync');
    let latestConfig = createDefaultConfig();

    try {
      function Harness() {
        const [cfg, setCfg] = useState<StatuslineConfig>(() => createDefaultConfig());
        const [locked, setLocked] = useState(false);
        return (
          <InputLockProvider inputLocked={locked} setInputLocked={setLocked}>
            <UpdateModal
              config={cfg}
              currentVersion="0.2.0"
              initialCheck={null}
              width={80}
              onChangeConfig={(next) => {
                latestConfig = next;
                setCfg(next);
              }}
              onClose={() => {}}
            />
          </InputLockProvider>
        );
      }

      const { stdin, unmount } = render(<Harness />);
      await tick();

      const lstatAfterMount = lstatSpy.mock.calls.length;
      const existsAfterMount = existsSpy.mock.calls.length;
      expect(lstatAfterMount).toBeGreaterThanOrEqual(1);

      // Re-render multiple times via mode/interval/channel keystrokes without re-probing disk
      stdin.write('m');
      await tick();
      stdin.write('i');
      await tick();
      stdin.write('t');
      await tick();

      expect(latestConfig.update?.mode).toBe('auto');
      expect(lstatSpy.mock.calls.length).toBe(lstatAfterMount);
      expect(existsSpy.mock.calls.length).toBe(existsAfterMount);

      unmount();
    } finally {
      lstatSpy.mockRestore();
      existsSpy.mockRestore();
    }
  });
});
