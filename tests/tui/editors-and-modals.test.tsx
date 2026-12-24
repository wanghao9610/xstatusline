import React, { useState } from 'react';
import { Box, Text } from 'ink';
import { render } from 'ink-testing-library';
import { describe, expect, it, vi } from 'vitest';
import { createDefaultConfig } from '../../src/config/defaults.js';
import { WIDGET_TYPES, type StatuslineConfig, type WidgetConfig } from '../../src/config/schema.js';
import { STATUSLINE_GRADIENT_PRESET_NAMES } from '../../src/render/gradient.js';
import { QUICK_EMOJIS, getTheme } from '../../src/render/themes.js';
import { stripAnsiCodes } from '../../src/render/width.js';
import {
  Ansi256Picker,
  ansi256ToHex,
  pickContrastColor,
  resolveDisplaySwatchColor,
} from '../../src/tui/components/Ansi256Picker.js';
import {
  ColorMenu,
  formatWidgetStyleLabel,
  resolveDefaultWidgetThemeColor,
} from '../../src/tui/components/ColorMenu.js';
import { GlobalOverridesMenu } from '../../src/tui/components/GlobalOverridesMenu.js';
import {
  GradientPickerModal,
  parseCustomGradientInput,
} from '../../src/tui/components/GradientPickerModal.js';
import { HexInputModal, normalizeHexColor } from '../../src/tui/components/HexInputModal.js';
import { ItemsEditor } from '../../src/tui/components/ItemsEditor.js';
import { LineSelector } from '../../src/tui/components/LineSelector.js';
import { StatusLinePreview } from '../../src/tui/components/StatusLinePreview.js';
import { TerminalOptionsMenu } from '../../src/tui/components/TerminalOptionsMenu.js';
import {
  NUMERIC_WIDGET_TYPES,
  WidgetConfigModal,
  buildFieldsForWidget,
} from '../../src/tui/components/WidgetConfigModal.js';
import { WidgetPicker } from '../../src/tui/components/WidgetPicker.js';
import { WIDGET_REGISTRY } from '../../src/widgets/registry.js';
import { getLayoutTokens } from '../../src/tui/style/layout.js';
import {
  InputLockProvider,
  isBackspaceKey,
  isPrintableInput,
  removeLastGrapheme,
  useAcquireInputLock,
  useSafeInput,
} from '../../src/tui/hooks/useSafeInput.js';
import { useTerminalSize } from '../../src/tui/hooks/useTerminalSize.js';
import { configsEqual } from '../../src/tui/state/store.js';

const tick = async (ms = 30): Promise<void> => {
  await new Promise<void>((resolve) => setTimeout(resolve, ms));
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
};

const EMPTY_KEY = {
  upArrow: false,
  downArrow: false,
  leftArrow: false,
  rightArrow: false,
  pageDown: false,
  pageUp: false,
  return: false,
  escape: false,
  ctrl: false,
  shift: false,
  tab: false,
  backspace: false,
  delete: false,
  meta: false,
};

describe('TUI Hooks, State Equality & Input Utilities', () => {
  it('checks key-order-independent configsEqual ignoring undefined fields', () => {
    const a = createDefaultConfig();
    const b: StatuslineConfig = {
      ...createDefaultConfig(),
      lines: [
        a.lines[0].map((w) => {
          const { id, type, ...rest } = w;
          return {
            ...rest,
            type,
            id,
            fg: undefined,
          };
        }),
        ...a.lines.slice(1),
      ],
    };
    expect(configsEqual(a, b)).toBe(true);

    b.lines[0][0].fg = '#ffffff';
    expect(configsEqual(a, b)).toBe(false);
  });

  it('validates isBackspaceKey, isPrintableInput, and grapheme-safe removeLastGrapheme', () => {
    expect(isBackspaceKey('', { ...EMPTY_KEY, backspace: true })).toBe(true);
    expect(isBackspaceKey('', { ...EMPTY_KEY, delete: true })).toBe(true);
    expect(isBackspaceKey('\u007F', EMPTY_KEY)).toBe(true);
    expect(isBackspaceKey('\u0008', EMPTY_KEY)).toBe(true);
    expect(isBackspaceKey('a', EMPTY_KEY)).toBe(false);

    expect(isPrintableInput('a', EMPTY_KEY)).toBe(true);
    expect(isPrintableInput('🔥', EMPTY_KEY)).toBe(true);
    expect(isPrintableInput('c', { ...EMPTY_KEY, ctrl: true })).toBe(false);
    expect(isPrintableInput('', { ...EMPTY_KEY, pageDown: true })).toBe(false);
    expect(isPrintableInput('\u0003', EMPTY_KEY)).toBe(false);

    // ZWJ emoji and regional flag remove as a single grapheme cluster
    expect(removeLastGrapheme('hi👨‍💻')).toBe('hi');
    expect(removeLastGrapheme('go🇺🇸')).toBe('go');
    expect(removeLastGrapheme('')).toBe('');
  });

  it('keeps outer input lock held when an inner modal unmounts (ref-counted InputLockProvider)', async () => {
    const globalSpy = vi.fn();
    let toggleInner!: (open: boolean) => void;

    function OuterModal() {
      useAcquireInputLock(true);
      return null;
    }

    function InnerModal() {
      useAcquireInputLock(true);
      return null;
    }

    function GlobalWatcher() {
      useSafeInput((input) => {
        globalSpy(input);
      });
      return null;
    }

    function Harness() {
      const [locked, setLocked] = useState(false);
      const [innerOpen, setInnerOpen] = useState(true);
      toggleInner = setInnerOpen;
      return (
        <InputLockProvider inputLocked={locked} setInputLocked={setLocked}>
          <GlobalWatcher />
          <OuterModal />
          {innerOpen ? <InnerModal /> : null}
        </InputLockProvider>
      );
    }

    const { stdin, unmount } = render(<Harness />);
    await tick();

    // Unmount inner modal while outer modal remains mounted
    toggleInner(false);
    await tick();

    stdin.write('v');
    await tick();
    expect(globalSpy).not.toHaveBeenCalled();

    unmount();
  });

  it('transitions input lock synchronously on modal open/close so follow-up keys are never dropped after a single passive flush', async () => {
    const parentSpy = vi.fn();
    const globalSpy = vi.fn();

    function GlobalWatcher() {
      useSafeInput((input) => {
        globalSpy(input);
      });
      return null;
    }

    function LockingModal({ onClose }: { onClose: () => void }) {
      useAcquireInputLock(true);
      useSafeInput(
        (_input, key) => {
          if (key.return) {
            onClose();
          }
        },
        { isActive: true, allowWhenLocked: true },
      );
      return <Text>modal</Text>;
    }

    function EditorScreen() {
      const [modalOpen, setModalOpen] = useState(false);

      // Simulate a >5ms render (above React Scheduler's 5ms yield threshold) when returning to list mode
      if (!modalOpen) {
        const end = Date.now() + 8;
        while (Date.now() < end) {
          // intentional spin
        }
      }

      useSafeInput(
        (input) => {
          if (input === 'a') {
            setModalOpen(true);
            return;
          }
          parentSpy(input);
        },
        { isActive: !modalOpen },
      );

      if (modalOpen) {
        return <LockingModal onClose={() => setModalOpen(false)} />;
      }
      return <Text>list</Text>;
    }

    function Harness() {
      const [locked, setLocked] = useState(false);
      return (
        <InputLockProvider inputLocked={locked} setInputLocked={setLocked}>
          <GlobalWatcher />
          <EditorScreen />
        </InputLockProvider>
      );
    }

    const { stdin, unmount } = render(<Harness />);
    await new Promise<void>((resolve) => setImmediate(resolve));

    // Open modal -> global hotkeys must be locked within a single setImmediate
    stdin.write('a');
    await new Promise<void>((resolve) => setImmediate(resolve));
    globalSpy.mockClear();
    stdin.write('v');
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(globalSpy).not.toHaveBeenCalled();

    // Close modal -> parent useSafeInput must re-attach within a single setImmediate (no 2-hop drop)
    stdin.write('\r');
    await new Promise<void>((resolve) => setImmediate(resolve));
    stdin.write('m');
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(parentSpy).toHaveBeenCalledWith('m');

    unmount();
  });

  it('subscribes to stdout resize events in useTerminalSize', async () => {
    function SizeProbe() {
      const { columns, rows } = useTerminalSize();
      return <Text>{`size:${columns}x${rows}`}</Text>;
    }

    const { lastFrame, stdout, unmount } = render(<SizeProbe />);
    await tick();

    const mutableStdout = stdout as unknown as {
      emit: (event: string) => void;
    };
    Object.defineProperty(stdout, 'columns', { value: 92, configurable: true });
    Object.defineProperty(stdout, 'rows', { value: 28, configurable: true });
    mutableStdout.emit('resize');
    await tick();

    expect(stripAnsiCodes(lastFrame() ?? '')).toContain('size:92x28');
    unmount();
  });
});

describe('Ansi256Picker, HexInputModal & ColorMenu Advanced Flows', () => {
  it('converts ANSI 256 indices, chooses readable contrast fg, and navigates grid with hjkl + Enter/Esc', async () => {
    expect(ansi256ToHex(0)).toBe('#000000');
    expect(ansi256ToHex(1)).toBe('#aa0000');
    expect(ansi256ToHex(15)).toBe('#ffffff');
    expect(ansi256ToHex(196)).toBe('#ff0000');
    expect(ansi256ToHex(232)).toBe('#080808');
    expect(ansi256ToHex(255)).toBe('#eeeeee');

    expect(pickContrastColor('#000000')).toBe('#ffffff');
    expect(pickContrastColor('#ffffff')).toBe('#000000');
    expect(pickContrastColor('#ffff00')).toBe('#000000');

    const mocha = getTheme('catppuccin-mocha');
    expect(resolveDisplaySwatchColor('accent', mocha)).toBe(mocha.accent);
    expect(resolveDisplaySwatchColor('ansi256:196', mocha)).toBe('#ff0000');

    const onSelect = vi.fn();
    const onCancel = vi.fn();

    const { lastFrame, stdin, unmount } = render(
      <InputLockProvider inputLocked={false} setInputLocked={() => {}}>
        <Ansi256Picker initialValue="ansi256:0" onSelect={onSelect} onCancel={onCancel} />
      </InputLockProvider>,
    );
    await tick();
    expect(stripAnsiCodes(lastFrame() ?? '')).toContain('ansi256:0');

    // Left wraps 0 -> 255, right wraps 255 -> 0, down moves 0 -> 16, right moves 16 -> 17
    stdin.write('h');
    await tick();
    expect(stripAnsiCodes(lastFrame() ?? '')).toContain('ansi256:255');
    stdin.write('l');
    await tick();
    stdin.write('j');
    await tick();
    stdin.write('l');
    await tick();
    expect(stripAnsiCodes(lastFrame() ?? '')).toContain('ansi256:17');

    stdin.write('\r');
    await tick();
    expect(onSelect).toHaveBeenCalledWith('ansi256:17');

    stdin.write('\u001B');
    await tick();
    expect(onCancel).toHaveBeenCalledTimes(1);

    unmount();
  });

  it('expands 3-digit hex, sanitizes non-hex initialValue, ignores invalid Enter, and handles 6-char paste in HexInputModal', async () => {
    expect(normalizeHexColor('#f80')).toBe('#ff8800');
    expect(normalizeHexColor('12ab34')).toBe('#12ab34');
    expect(normalizeHexColor('#12')).toBeNull();

    const onConfirm = vi.fn();
    const onCancel = vi.fn();

    const { lastFrame, stdin, unmount } = render(
      <InputLockProvider inputLocked={false} setInputLocked={() => {}}>
        <HexInputModal initialValue="cyan" onConfirm={onConfirm} onCancel={onCancel} />
      </InputLockProvider>,
    );
    await tick();

    // Non-hex chars ("y", "n") stripped -> only valid hex "ca" remains (invalid length 2)
    expect(stripAnsiCodes(lastFrame() ?? '')).toContain('#ca_');
    stdin.write('\r');
    await tick();
    expect(onConfirm).not.toHaveBeenCalled();

    // Backspace down to '#' and test 3-digit hex expansion
    stdin.write('\u007F');
    await tick();
    stdin.write('\u007F');
    await tick();
    stdin.write('\u007F'); // clamped at '#'
    await tick();
    stdin.write('f80');
    await tick();
    expect(stripAnsiCodes(lastFrame() ?? '')).toContain('Valid (#ff8800)');

    // Pasting full 6-digit hex replaces previous value cleanly
    stdin.write('#112233');
    await tick();
    expect(stripAnsiCodes(lastFrame() ?? '')).toContain('Valid (#112233)');

    stdin.write('\r');
    await tick();
    expect(onConfirm).toHaveBeenCalledWith('#112233');

    unmount();
  });

  it('switches lines with [] in ColorMenu, opens Ansi256Picker with a, and clones codex badge colors while skipping flex-separator', async () => {
    let latestConfig = createDefaultConfig();

    function Harness() {
      const [cfg, setCfg] = useState<StatuslineConfig>(() => createDefaultConfig());
      const [locked, setLocked] = useState(false);
      return (
        <InputLockProvider inputLocked={locked} setInputLocked={setLocked}>
          <ColorMenu
            config={cfg}
            scope="codex"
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
    expect(stripAnsiCodes(lastFrame() ?? '')).toContain('Edit Colors › Line 1 of 2');

    // ']' switches to Line 2, '[' returns to Line 1
    stdin.write(']');
    await tick();
    expect(stripAnsiCodes(lastFrame() ?? '')).toContain('Edit Colors › Line 2 of 2');
    stdin.write('[');
    await tick();
    expect(stripAnsiCodes(lastFrame() ?? '')).toContain('Edit Colors › Line 1 of 2');

    // 'c' clones theme colors using Codex badge color and skips flex-separator
    stdin.write('c');
    await tick();
    const codexLine = latestConfig.overrides.codex?.lines?.[0] ?? [];
    const mocha = getTheme('catppuccin-mocha');
    expect(codexLine[0].bg).toBe(mocha.harnessBadges.codex.bg);
    const flexWidget = codexLine.find((w) => w.type === 'flex-separator');
    expect(flexWidget?.fg).toBeUndefined();
    expect(flexWidget?.bg).toBeUndefined();

    // 'a' opens Ansi256Picker modal (swapping table cleanly) and Enter picks color
    stdin.write('a');
    await tick();
    expect(stripAnsiCodes(lastFrame() ?? '')).toContain('ANSI 256 Color Grid');
    stdin.write('\r');
    await tick();
    expect(latestConfig.overrides.codex?.lines?.[0][0].fg).toMatch(/^ansi256:\d+$/);

    unmount();
  });
});

describe('LineSelector, TerminalOptionsMenu & GlobalOverridesMenu Interactions', () => {
  it('adds, reorders, confirms deletion of non-empty line, and jumps to colors in LineSelector', async () => {
    let latestConfig = createDefaultConfig();
    const onEditColors = vi.fn();

    function Harness() {
      const [cfg, setCfg] = useState<StatuslineConfig>(() => createDefaultConfig());
      const [locked, setLocked] = useState(false);
      return (
        <InputLockProvider inputLocked={locked} setInputLocked={setLocked}>
          <LineSelector
            config={cfg}
            scope="global"
            onChangeConfig={(next) => {
              latestConfig = next;
              setCfg(next);
            }}
            onSelectLine={() => {}}
            onEditLineColors={onEditColors}
            onBack={() => {}}
          />
        </InputLockProvider>
      );
    }

    const { lastFrame, stdin, unmount } = render(<Harness />);
    await tick();
    expect(latestConfig.lines).toHaveLength(2);

    // 'c' invokes onEditLineColors(0)
    stdin.write('c');
    await tick();
    expect(onEditColors).toHaveBeenCalledWith(0);

    // 'a' appends Line 3
    stdin.write('a');
    await tick();
    expect(latestConfig.lines).toHaveLength(3);

    // 'K' moves Line 3 up to index 1
    stdin.write('K');
    await tick();
    expect(latestConfig.lines[1][0].type).toBe('custom-text');

    // 'd' on non-empty line opens ConfirmModal, 'y' deletes it
    stdin.write('d');
    await tick();
    expect(stripAnsiCodes(lastFrame() ?? '')).toContain('Delete Line 2?');
    stdin.write('y');
    await tick();
    expect(latestConfig.lines).toHaveLength(2);

    unmount();
  });

  it('cycles Codex Max Items, avoids Left-Arrow trap in override scope, and resets fields via r in TerminalOptionsMenu', async () => {
    let latestConfig: StatuslineConfig = {
      ...createDefaultConfig(),
      maxLines: 2,
      codex: { mode: 'mcp', compact: false, maxItems: 6 },
    };

    function Harness() {
      const [cfg, setCfg] = useState<StatuslineConfig>(() => structuredClone(latestConfig));
      const [locked, setLocked] = useState(false);
      return (
        <InputLockProvider inputLocked={locked} setInputLocked={setLocked}>
          <TerminalOptionsMenu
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
    expect(stripAnsiCodes(lastFrame() ?? '')).toContain('Codex Max Items');

    // Move to Row 3 (Max Visible Lines): codex starts at 1, Global has 2.
    // Left Arrow must wrap 1 -> 5 cleanly instead of getting stuck on Global's 2!
    stdin.write('j');
    await tick();
    stdin.write('j');
    await tick();
    stdin.write('j');
    await tick();
    stdin.write('\u001B[D');
    await tick();
    expect(latestConfig.overrides.codex?.maxLines).toBe(5);

    // Press 'r' -> resets codex maxLines override back to Global (2)
    stdin.write('r');
    await tick();
    expect(latestConfig.overrides.codex?.maxLines).toBeUndefined();

    // Move down 2 rows to Row 5 (Codex Max Items): Global has 6, Right Arrow sets 8
    stdin.write('j');
    await tick();
    stdin.write('j');
    await tick();
    stdin.write('\u001B[C');
    await tick();
    expect(latestConfig.overrides.codex?.codex?.maxItems).toBe(8);

    // Move down to Row 6 (Codex Compact Mode) and toggle ON
    stdin.write('j');
    await tick();
    stdin.write(' ');
    await tick();
    expect(latestConfig.overrides.codex?.codex?.compact).toBe(true);

    unmount();
  });

  it('displays scope-aware title, avoids override Left-Arrow trap, resolves ansi256 swatches, and resets fields via r in GlobalOverridesMenu', async () => {
    let latestConfig: StatuslineConfig = {
      ...createDefaultConfig(),
      globalFg: '#cdd6f4',
    };

    function Harness() {
      const [cfg, setCfg] = useState<StatuslineConfig>(() => structuredClone(latestConfig));
      const [locked, setLocked] = useState(false);
      return (
        <InputLockProvider inputLocked={locked} setInputLocked={setLocked}>
          <GlobalOverridesMenu
            config={cfg}
            scope="claude"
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
    expect(stripAnsiCodes(lastFrame() ?? '')).toContain('Claude Scope Overrides');

    // Move to Row 4 (Override Foreground): Global has #cdd6f4 (first non-undefined preset).
    // Left Arrow wraps cleanly to '#313244' instead of getting trapped!
    for (let i = 0; i < 4; i += 1) {
      stdin.write('j');
      await tick();
    }
    stdin.write('\u001B[D');
    await tick();
    expect(latestConfig.overrides.claude?.globalFg).toBe('#313244');

    // Press 'a' -> open Ansi256Picker and pick a color
    stdin.write('a');
    await tick();
    expect(stripAnsiCodes(lastFrame() ?? '')).toContain('ANSI 256 Color Grid');
    stdin.write('\r');
    await tick();
    expect(latestConfig.overrides.claude?.globalFg).toMatch(/^ansi256:\d+$/);

    // Press 'r' -> resets override back to Global
    stdin.write('r');
    await tick();
    expect(latestConfig.overrides.claude?.globalFg).toBeUndefined();

    unmount();
  });

  it('cycles decimals cleanly without trap and renders whole style without inherited decimals in Harness Override scope', async () => {
    let latestConfig: StatuslineConfig = {
      ...createDefaultConfig(),
      numberFormat: {
        token: { style: 'compact', decimals: 2 },
      },
    };

    function Harness() {
      const [cfg, setCfg] = useState<StatuslineConfig>(() => structuredClone(latestConfig));
      const [locked, setLocked] = useState(false);
      return (
        <InputLockProvider inputLocked={locked} setInputLocked={setLocked}>
          <GlobalOverridesMenu
            config={cfg}
            scope="claude"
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

    // Navigate to Row 9 (Number Format) and open Per-Kind Number Formatting sub-view
    for (let i = 0; i < 9; i += 1) {
      stdin.write('j');
      await tick();
    }
    stdin.write('\r');
    await tick();
    expect(stripAnsiCodes(lastFrame() ?? '')).toContain('compact, 2 dec');

    // Press 'd' cycles 2 -> 3 -> 0 -> 1 -> 2 without snapping back to Global's 2
    const expectedDecimals = [3, 0, 1, 2];
    for (const dec of expectedDecimals) {
      stdin.write('d');
      await tick();
      expect(latestConfig.overrides.claude?.numberFormat?.token?.decimals).toBe(dec);
      expect(stripAnsiCodes(lastFrame() ?? '')).toContain(`compact, ${dec} dec`);
    }

    // Switch token style compact -> whole: should not display stale inherited "2 dec"
    stdin.write('\u001B[C');
    await tick();
    expect(latestConfig.overrides.claude?.numberFormat?.token).toEqual({ style: 'whole' });
    const wholeSubViewFrame = stripAnsiCodes(lastFrame() ?? '');
    expect(wholeSubViewFrame).toContain('◂ whole ▸');
    expect(wholeSubViewFrame).not.toContain('whole, 2 dec');
    expect(wholeSubViewFrame).not.toContain('2 dec');

    // Pressing 'd' while style is 'whole' is a no-op and does not leak decimals
    stdin.write('d');
    await tick();
    expect(latestConfig.overrides.claude?.numberFormat?.token).toEqual({ style: 'whole' });
    expect(stripAnsiCodes(lastFrame() ?? '')).toContain('◂ whole ▸');

    // Esc back to GlobalOverridesMenu: summary shows tok:whole (not tok:whole.2)
    stdin.write('\u001B');
    await tick();
    const summaryFrame = stripAnsiCodes(lastFrame() ?? '');
    expect(summaryFrame).toContain('tok:whole');
    expect(summaryFrame).not.toContain('tok:whole.2');

    // Re-enter per-kind view and press 'r' to reset override back to Global inheritance
    stdin.write('\r');
    await tick();
    stdin.write('r');
    await tick();
    expect(latestConfig.overrides.claude?.numberFormat).toBeUndefined();
    expect(stripAnsiCodes(lastFrame() ?? '')).toContain('compact, 2 dec');

    unmount();
  });
});

describe('WidgetConfigModal Edge Cases, Live Sync & WidgetPicker Navigation', () => {
  it('handles flex-separator safely without NaN, aligns sandbox/cycle-mode/cwd defaults, and displays custom non-preset values', async () => {
    // 1. flex-separator zero-field safety
    const onCancel = vi.fn();
    const flexRender = render(
      <InputLockProvider inputLocked={false} setInputLocked={() => {}}>
        <WidgetConfigModal
          widget={{ id: 'f1', type: 'flex-separator' }}
          widgetNumber={1}
          onSave={() => {}}
          onCancel={onCancel}
        />
      </InputLockProvider>,
    );
    await tick();
    expect(stripAnsiCodes(flexRender.lastFrame() ?? '')).toContain('no configurable options');
    flexRender.stdin.write('\u001B[B');
    await tick();
    flexRender.stdin.write('\u001B[A');
    await tick();
    flexRender.stdin.write('\r');
    await tick();
    expect(onCancel).toHaveBeenCalledTimes(1);
    flexRender.unmount();

    // 2. sandbox defaults to 'text' and exposes Show Icon
    const sandboxRender = render(
      <InputLockProvider inputLocked={false} setInputLocked={() => {}}>
        <WidgetConfigModal
          widget={{ id: 'sb1', type: 'sandbox' }}
          widgetNumber={1}
          onSave={() => {}}
          onCancel={() => {}}
        />
      </InputLockProvider>,
    );
    await tick();
    const sbFrame = stripAnsiCodes(sandboxRender.lastFrame() ?? '');
    expect(sbFrame).toContain('◂ text ▸');
    expect(sbFrame).toContain('Show Icon');
    sandboxRender.unmount();

    // 3. cwd clickable: true normalizes to 'file://'
    const cwdRender = render(
      <InputLockProvider inputLocked={false} setInputLocked={() => {}}>
        <WidgetConfigModal
          widget={{ id: 'c1', type: 'cwd', clickable: true }}
          widgetNumber={1}
          onSave={() => {}}
          onCancel={() => {}}
        />
      </InputLockProvider>,
    );
    await tick();
    expect(stripAnsiCodes(cwdRender.lastFrame() ?? '')).toContain('◂ file:// ▸');
    cwdRender.unmount();

    // 4. custom non-preset timeoutMs: 3000 displays 3000 instead of first preset 500ms
    const cmdRender = render(
      <InputLockProvider inputLocked={false} setInputLocked={() => {}}>
        <WidgetConfigModal
          widget={{ id: 'cmd1', type: 'custom-command', command: 'echo ok', timeoutMs: 3000 }}
          widgetNumber={1}
          onSave={() => {}}
          onCancel={() => {}}
        />
      </InputLockProvider>,
    );
    await tick();
    expect(stripAnsiCodes(cmdRender.lastFrame() ?? '')).toContain('◂ 3000 ▸');
    cmdRender.unmount();
  });

  it('fires live onChange on text input, grapheme backspace, and EmojiPickerStrip insertion', async () => {
    const liveUpdates: WidgetConfig[] = [];
    const onSave = vi.fn();

    const { stdin, unmount } = render(
      <InputLockProvider inputLocked={false} setInputLocked={() => {}}>
        <WidgetConfigModal
          widget={{ id: 'ct1', type: 'custom-text', text: 'hi' }}
          widgetNumber={1}
          width={90}
          onChange={(u) => liveUpdates.push(u)}
          onSave={onSave}
          onCancel={() => {}}
        />
      </InputLockProvider>,
    );
    await tick();

    // Type '!' on Text Content (field 0) -> live update fires immediately
    stdin.write('!');
    await tick();
    expect(liveUpdates.at(-1)?.text).toBe('hi!');

    // Press Enter on text field -> moves focus to field 1 (Quick Emojis)
    stdin.write('\r');
    await tick();
    // Move right to index 1 emoji and insert with Space
    stdin.write('\u001B[C');
    await tick();
    stdin.write(' ');
    await tick();
    expect(liveUpdates.at(-1)?.text).toBe(`hi!${QUICK_EMOJIS[1]}`);

    // Move back up to Text Content and backspace once -> removes whole emoji cleanly
    stdin.write('\u001B[A');
    await tick();
    stdin.write('\u007F');
    await tick();
    expect(liveUpdates.at(-1)?.text).toBe('hi!');

    // Esc commits latest draft via onSave
    stdin.write('\u001B');
    await tick();
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ text: 'hi!' }));

    unmount();
  });

  it('supports Shift+Tab reverse category cycling in WidgetPicker and clean type-cycling in ItemsEditor', async () => {
    const picker = render(
      <InputLockProvider inputLocked={false} setInputLocked={() => {}}>
        <WidgetPicker lineNumber={1} nextWidgetId="50" onSelect={() => {}} onCancel={() => {}} />
      </InputLockProvider>,
    );
    await tick();
    expect(stripAnsiCodes(picker.lastFrame() ?? '')).toContain('All*');

    // Shift+Tab wraps backward to last tab (Custom)
    picker.stdin.write('\u001B[Z');
    await tick();
    expect(stripAnsiCodes(picker.lastFrame() ?? '')).toContain('Custom*');

    // Non-matching filter shows empty state message
    picker.stdin.write('zzzz-no-match');
    await tick();
    expect(stripAnsiCodes(picker.lastFrame() ?? '')).toContain('No widgets match');
    picker.unmount();

    // ItemsEditor Left/Right arrow cycles widget type without leaking undefined keys
    let latestCfg = createDefaultConfig();
    function EditorHarness() {
      const [cfg, setCfg] = useState<StatuslineConfig>(() => createDefaultConfig());
      return (
        <InputLockProvider inputLocked={false} setInputLocked={() => {}}>
          <ItemsEditor
            config={cfg}
            scope="global"
            lineIndex={0}
            onChangeConfig={(next) => {
              latestCfg = next;
              setCfg(next);
            }}
            onBack={() => {}}
          />
        </InputLockProvider>
      );
    }

    const editor = render(<EditorHarness />);
    await tick();
    const initialType = latestCfg.lines[0][0].type;
    editor.stdin.write('\u001B[C');
    await tick();
    const updatedWidget = latestCfg.lines[0][0];
    expect(updatedWidget.type).not.toBe(initialType);
    expect('fg' in updatedWidget).toBe(false);
    expect('bg' in updatedWidget).toBe(false);
    expect('bold' in updatedWidget).toBe(false);
    editor.unmount();
  });
});

describe('Phase 4 TUI Upgrades — GradientPicker, Dim Parens, Global Overrides v4, Cache TTLs & 75-Widget Config', () => {
  it('supports 15 OKLab presets, custom 2-stop hex with input lock, and clear in GradientPickerModal', async () => {
    expect(parseCustomGradientInput('#ff5f6d-#ffc371')).toEqual({
      spec: 'gradient:#ff5f6d-#ffc371',
      stops: ['#ff5f6d', '#ffc371'],
    });
    expect(parseCustomGradientInput('#f00-#00f')).toEqual({
      spec: 'gradient:#ff0000-#0000ff',
      stops: ['#ff0000', '#0000ff'],
    });
    expect(parseCustomGradientInput('#123456')).toBeNull();

    const selectedValues: Array<string | undefined> = [];
    const globalSpy = vi.fn();

    function GlobalWatcher() {
      useSafeInput((input) => {
        if (['1', '2', 'v', 'w', 'j', 'k'].includes(input)) {
          globalSpy(input);
        }
      });
      return null;
    }

    function Harness({ initialValue }: { initialValue?: string }) {
      const [locked, setLocked] = useState(false);
      return (
        <InputLockProvider inputLocked={locked} setInputLocked={setLocked}>
          <GlobalWatcher />
          <GradientPickerModal
            initialValue={initialValue}
            onSelect={(val) => selectedValues.push(val)}
            onCancel={() => {}}
          />
        </InputLockProvider>
      );
    }

    const r1 = render(<Harness />);
    await tick();
    expect(stripAnsiCodes(r1.lastFrame() ?? '')).toContain('15 presets + custom');
    expect(stripAnsiCodes(r1.lastFrame() ?? '')).toContain(STATUSLINE_GRADIENT_PRESET_NAMES[0]);

    // Move down to index 1 ('cristal') and press Enter
    r1.stdin.write('j');
    await tick();
    r1.stdin.write('\r');
    await tick();
    expect(selectedValues.at(-1)).toBe(`gradient:${STATUSLINE_GRADIENT_PRESET_NAMES[1]}`);

    // Press 'c' to clear gradient
    r1.stdin.write('c');
    await tick();
    expect(selectedValues.at(-1)).toBeUndefined();

    // Press 'h' to enter custom 2-stop hex mode; global hotkeys stay locked while typing
    globalSpy.mockClear();
    r1.stdin.write('h');
    await tick();
    expect(stripAnsiCodes(r1.lastFrame() ?? '')).toContain('Custom 2-Stop Hex');
    r1.stdin.write('112233-445566');
    await tick();
    expect(globalSpy).not.toHaveBeenCalled();
    expect(stripAnsiCodes(r1.lastFrame() ?? '')).toContain('Valid (gradient:#112233-#445566)');
    r1.stdin.write('\r');
    await tick();
    expect(selectedValues.at(-1)).toBe('gradient:#112233-#445566');
    r1.unmount();
  });

  it('cycles dim (off -> true -> parens -> off), opens GradientPicker on g (FG only), resets dim on r, and resolves theme colors for all 76 widgets in ColorMenu', async () => {
    expect(formatWidgetStyleLabel(false, undefined)).toBe('Normal');
    expect(formatWidgetStyleLabel(true, undefined)).toBe('Bold');
    expect(formatWidgetStyleLabel(false, true)).toBe('Dim');
    expect(formatWidgetStyleLabel(false, 'parens')).toBe('Dim()');
    expect(formatWidgetStyleLabel(true, true)).toBe('Bold+Dim');
    expect(formatWidgetStyleLabel(true, 'parens')).toBe('Bold+Dim()');

    // Every single one of the 76 widgets resolves a concrete theme hex color
    const mocha = getTheme('catppuccin-mocha');
    expect(WIDGET_TYPES).toHaveLength(76);
    for (const type of WIDGET_TYPES) {
      const resolved = resolveDefaultWidgetThemeColor({ id: '1', type }, mocha, 'claude');
      expect(resolved.fg, `Missing theme fg for widget "${type}"`).toMatch(/^#[0-9a-f]{6}$/i);
    }
    for (const scope of ['global', 'claude', 'agy', 'grok', 'codex'] as const) {
      expect(
        resolveDefaultWidgetThemeColor({ id: 'sid', type: 'session-id' }, mocha, scope),
      ).toEqual(resolveDefaultWidgetThemeColor({ id: 'sn', type: 'session-name' }, mocha, scope));
      expect(
        resolveDefaultWidgetThemeColor({ id: 'sid', type: 'session-id' }, mocha, scope).fg,
      ).toBe(mocha.widgets.session);
      const expectedKey = scope === 'global' ? 'claude' : scope;
      expect(resolveDefaultWidgetThemeColor({ id: 'v', type: 'version' }, mocha, scope)).toEqual({
        fg: mocha.harnessBadges[expectedKey].bg,
      });
    }

    let latestConfig = createDefaultConfig();

    function Harness() {
      const [cfg, setCfg] = useState<StatuslineConfig>(() => createDefaultConfig());
      const [locked, setLocked] = useState(false);
      return (
        <InputLockProvider inputLocked={locked} setInputLocked={setLocked}>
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

    // Press 'd' cycles dim: undefined -> true -> 'parens' -> undefined
    stdin.write('d');
    await tick();
    expect(latestConfig.lines[0][0].dim).toBe(true);
    expect(stripAnsiCodes(lastFrame() ?? '')).toContain('Dim');

    stdin.write('d');
    await tick();
    expect(latestConfig.lines[0][0].dim).toBe('parens');
    expect(stripAnsiCodes(lastFrame() ?? '')).toContain('Dim()');

    // Combine with bold -> Bold+Dim()
    stdin.write('b');
    await tick();
    expect(stripAnsiCodes(lastFrame() ?? '')).toContain('Bold+Dim()');

    // Press 'g' in Foreground mode -> opens GradientPickerModal and applies gradient:atlas
    stdin.write('g');
    await tick();
    expect(stripAnsiCodes(lastFrame() ?? '')).toContain('Foreground Gradient');
    stdin.write('\r');
    await tick();
    expect(latestConfig.lines[0][0].fg).toBe('gradient:atlas');

    // Press 'f' to switch to Background -> 'g' must NOT open GradientPickerModal
    stdin.write('f');
    await tick();
    stdin.write('g');
    await tick();
    expect(stripAnsiCodes(lastFrame() ?? '')).not.toContain('Foreground Gradient');

    // Press 'r' resets fg, bg, bold, AND dim
    stdin.write('r');
    await tick();
    expect(latestConfig.lines[0][0].fg).toBeUndefined();
    expect(latestConfig.lines[0][0].bold).toBeUndefined();
    expect(latestConfig.lines[0][0].dim).toBeUndefined();

    unmount();
  });

  it('edits Minimalist Mode, Padding Side, Inherit Sep Colors, Number Format (preset + per-kind), and whole-line FG gradient in GlobalOverridesMenu and fits 80x24', async () => {
    let latestConfig = createDefaultConfig();

    function Harness() {
      const [cfg, setCfg] = useState<StatuslineConfig>(() => createDefaultConfig());
      const [locked, setLocked] = useState(false);
      return (
        <InputLockProvider inputLocked={locked} setInputLocked={setLocked}>
          <GlobalOverridesMenu
            config={cfg}
            scope="claude"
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

    // Move to Row 4 (Override Foreground) and press 'g' -> pick gradient:atlas
    for (let i = 0; i < 4; i += 1) {
      stdin.write('j');
      await tick();
    }
    stdin.write('g');
    await tick();
    expect(stripAnsiCodes(lastFrame() ?? '')).toContain('Claude Scope Foreground Gradient');
    stdin.write('\r');
    await tick();
    expect(latestConfig.overrides.claude?.globalFg).toBe('gradient:atlas');

    // Move to Row 6 (Minimalist Mode) -> toggle ON
    stdin.write('j');
    await tick();
    stdin.write('j');
    await tick();
    stdin.write(' ');
    await tick();
    expect(latestConfig.overrides.claude?.minimalistMode).toBe(true);

    // Move to Row 7 (Padding Side) -> cycle both -> left
    stdin.write('j');
    await tick();
    stdin.write('\u001B[C');
    await tick();
    expect(latestConfig.overrides.claude?.defaultPaddingSide).toBe('left');

    // Move to Row 8 (Inherit Sep Colors) -> toggle ON
    stdin.write('j');
    await tick();
    stdin.write(' ');
    await tick();
    expect(latestConfig.overrides.claude?.inheritSeparatorColors).toBe(true);

    // Move to Row 9 (Number Format) -> Right Arrow sets uniform 'precise', Enter opens per-kind view
    stdin.write('j');
    await tick();
    stdin.write('\u001B[C');
    await tick();
    expect(latestConfig.overrides.claude?.numberFormat?.token?.style).toBe('precise');
    expect(latestConfig.overrides.claude?.numberFormat?.cost?.style).toBe('precise');

    stdin.write('\r');
    await tick();
    expect(stripAnsiCodes(lastFrame() ?? '')).toContain('Number Formatting (Per-Kind)');
    // Cycle token style precise -> compact, then press 'd' for decimals -> 0
    stdin.write('\u001B[C');
    await tick();
    expect(latestConfig.overrides.claude?.numberFormat?.token?.style).toBe('compact');
    stdin.write('d');
    await tick();
    expect(latestConfig.overrides.claude?.numberFormat?.token?.decimals).toBe(0);
    // Esc returns to GlobalOverridesMenu
    stdin.write('\u001B');
    await tick();
    expect(stripAnsiCodes(lastFrame() ?? '')).toContain('Claude Scope Overrides');
    unmount();

    // Compact 80x24 safety check with StatusLinePreview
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
          <GlobalOverridesMenu
            config={createDefaultConfig()}
            scope="global"
            width={layout24.maxContentWidth}
            compact={layout24.compact}
            layout={layout24}
            onChangeConfig={() => {}}
            onBack={() => {}}
          />
        </Box>
      </InputLockProvider>,
    );
    await tick(80);
    const lines24 = stripAnsiCodes(compactRender.lastFrame() ?? '').split('\n');
    expect(lines24.length).toBeLessThanOrEqual(24);
    compactRender.unmount();
  });

  it('cycles and resets Git, Custom Cmd, and Width Cache TTLs in TerminalOptionsMenu and fits 80x24', async () => {
    let latestConfig = createDefaultConfig();

    function Harness() {
      const [cfg, setCfg] = useState<StatuslineConfig>(() => createDefaultConfig());
      const [locked, setLocked] = useState(false);
      return (
        <InputLockProvider inputLocked={locked} setInputLocked={setLocked}>
          <TerminalOptionsMenu
            config={cfg}
            scope="claude"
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
    const frame = stripAnsiCodes(lastFrame() ?? '');
    expect(frame).toContain('Git Cache TTL');
    expect(frame).toContain('2s (default)');
    expect(frame).not.toContain('0 (mtime)');
    expect(frame).toContain('Custom Cmd Cache TTL');
    expect(frame).toContain('Width Cache TTL');

    // Move down 7 rows to Row 7 (Git Cache TTL): undefined (`2s (default)`) -> 5s -> 15s,
    // Left Arrow steps back -> 5s -> 2s -> 0 (`0 (mtime)`), then 'r' resets to `2s (default)`
    for (let i = 0; i < 7; i += 1) {
      stdin.write('j');
      await tick();
    }
    stdin.write('\u001B[C');
    await tick();
    expect(latestConfig.overrides.claude?.cache?.gitTtlSeconds).toBe(5);
    stdin.write('\u001B[C');
    await tick();
    expect(latestConfig.overrides.claude?.cache?.gitTtlSeconds).toBe(15);
    stdin.write('\u001B[D');
    await tick();
    expect(latestConfig.overrides.claude?.cache?.gitTtlSeconds).toBe(5);
    stdin.write('\u001B[D');
    await tick();
    expect(latestConfig.overrides.claude?.cache?.gitTtlSeconds).toBe(2);
    stdin.write('\u001B[D');
    await tick();
    expect(latestConfig.overrides.claude?.cache?.gitTtlSeconds).toBe(0);
    expect(stripAnsiCodes(lastFrame() ?? '')).toContain('0 (mtime)');
    stdin.write('r');
    await tick();
    expect(latestConfig.overrides.claude?.cache?.gitTtlSeconds).toBeUndefined();
    expect(stripAnsiCodes(lastFrame() ?? '')).toContain('2s (default)');

    // Row 8 (Custom Cmd Cache TTL): 0s -> 5s
    stdin.write('j');
    await tick();
    stdin.write('\u001B[C');
    await tick();
    expect(latestConfig.overrides.claude?.cache?.customCommandTtlSeconds).toBe(5);

    // Row 9 (Width Cache TTL): 0s -> 5s -> 15s
    stdin.write('j');
    await tick();
    stdin.write('\u001B[C');
    await tick();
    stdin.write('\u001B[C');
    await tick();
    expect(latestConfig.overrides.claude?.cache?.terminalWidthTtlSeconds).toBe(15);
    unmount();

    // Compact 80x24 safety check with StatusLinePreview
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
          <TerminalOptionsMenu
            config={createDefaultConfig()}
            scope="global"
            width={layout24.maxContentWidth}
            compact={layout24.compact}
            layout={layout24}
            onChangeConfig={() => {}}
            onBack={() => {}}
          />
        </Box>
      </InputLockProvider>,
    );
    await tick(80);
    const lines24 = stripAnsiCodes(compactRender.lastFrame() ?? '').split('\n');
    expect(lines24.length).toBeLessThanOrEqual(24);
    compactRender.unmount();
  });

  it('exposes configuration fields for all 29 new widgets, upgraded options, and Custom Glyph text input in WidgetConfigModal', async () => {
    const fieldKeys = (type: (typeof WIDGET_TYPES)[number]): string[] =>
      buildFieldsForWidget({ id: 'w1', type }).map((f) =>
        f.kind === 'emoji-strip' ? 'emoji' : f.key,
      );

    // Upgraded existing widgets
    expect(fieldKeys('effort')).toEqual(
      expect.arrayContaining(['brackets', 'levelColors', 'glyph']),
    );
    expect(fieldKeys('cost-rate')).toContain('basis');
    expect(fieldKeys('token-speed')).toEqual(
      expect.arrayContaining(['windowSeconds', 'glyph', 'measurement', 'showEstimate']),
    );
    expect(fieldKeys('context-bar')).toEqual(expect.arrayContaining(['style', 'invertFill']));
    expect(fieldKeys('rate-limit-5h')).toEqual(
      expect.arrayContaining(['style', 'invertFill', 'showTimeCursor']),
    );
    expect(fieldKeys('rate-limit-weekly')).toEqual(
      expect.arrayContaining(['style', 'invertFill', 'showTimeCursor']),
    );
    const cwdFields = buildFieldsForWidget({ id: 'c', type: 'cwd' });
    const clickableField = cwdFields.find((f) => f.kind === 'cycle' && f.key === 'clickable');
    expect(
      clickableField?.kind === 'cycle' && clickableField.options.some((o) => o.value === 'zed'),
    ).toBe(true);
    expect(fieldKeys('cwd')).toEqual(expect.arrayContaining(['segments', 'glyph']));
    expect(fieldKeys('git-branch')).toEqual(
      expect.arrayContaining(['fishStyle', 'clickable', 'glyph']),
    );
    expect(fieldKeys('git-changes')).toEqual(expect.arrayContaining(['part', 'showClean']));
    expect(fieldKeys('git-worktree')).toEqual(
      expect.arrayContaining(['mode', 'fishStyle', 'glyph']),
    );
    expect(fieldKeys('git-remote')).toEqual(expect.arrayContaining(['format', 'ownerOnlyIfFork']));
    expect(fieldKeys('pr-status')).toContain('showTitle');
    expect(fieldKeys('sandbox')).toEqual(expect.arrayContaining(['showNetwork', 'showFs']));
    expect(fieldKeys('cycle-mode')).toContain('showReviewer');

    // All 29 new widgets
    expect(fieldKeys('session-id')).toEqual(expect.arrayContaining(['length', 'glyph']));
    expect(fieldKeys('active-agent')).toEqual(expect.arrayContaining(['showIcon', 'glyph']));
    expect(fieldKeys('artifacts')).toEqual(expect.arrayContaining(['hideWhenZero', 'glyph']));
    expect(fieldKeys('background-tasks')).toEqual(
      expect.arrayContaining(['hideWhenZero', 'glyph']),
    );
    expect(fieldKeys('pending-input')).toEqual(expect.arrayContaining(['hideWhenZero', 'glyph']));
    expect(fieldKeys('profile')).toEqual(expect.arrayContaining(['hideDefault', 'glyph']));
    expect(fieldKeys('skills')).toEqual(expect.arrayContaining(['mode', 'hideWhenEmpty', 'glyph']));
    expect(fieldKeys('voice-status')).toEqual(
      expect.arrayContaining(['style', 'hideWhenOff', 'glyph']),
    );
    expect(fieldKeys('remote-control')).toEqual(
      expect.arrayContaining(['style', 'hideWhenOff', 'glyph']),
    );
    expect(fieldKeys('claude-status')).toEqual(
      expect.arrayContaining(['showHistory', 'clickable', 'glyph']),
    );
    expect(fieldKeys('context-window')).toEqual(expect.arrayContaining(['showIcon', 'glyph']));
    expect(fieldKeys('exceeds-200k')).toEqual(expect.arrayContaining(['style', 'glyph']));
    expect(fieldKeys('compaction-count')).toEqual(
      expect.arrayContaining(['metric', 'showTriggers', 'showReclaimed', 'hideWhenZero']),
    );
    expect(fieldKeys('cache-io')).toEqual(
      expect.arrayContaining(['mode', 'scope', 'showShare', 'hideWhenZero']),
    );
    expect(fieldKeys('cache-misses')).toEqual(expect.arrayContaining(['mode', 'hideWhenZero']));
    expect(fieldKeys('last-cache-miss')).toEqual(expect.arrayContaining(['showIcon', 'glyph']));
    expect(fieldKeys('spend-limit')).toEqual(
      expect.arrayContaining(['mode', 'direction', 'showBar']),
    );
    expect(fieldKeys('model-quota')).toEqual(
      expect.arrayContaining(['bucket', 'direction', 'showReset', 'showBar']),
    );
    expect(fieldKeys('quota-timer')).toEqual(
      expect.arrayContaining([
        'window',
        'metric',
        'showDate',
        'timeFormat',
        'hoursOnly',
        'showBar',
        'invertFill',
      ]),
    );
    expect(fieldKeys('added-dirs')).toEqual(expect.arrayContaining(['hideWhenZero', 'glyph']));
    expect(fieldKeys('git-root-dir')).toEqual(expect.arrayContaining(['clickable', 'glyph']));
    expect(fieldKeys('git-sha')).toEqual(expect.arrayContaining(['length', 'glyph']));
    expect(fieldKeys('git-ci-status')).toEqual(
      expect.arrayContaining(['hideWhenEmpty', 'clickable']),
    );
    expect(fieldKeys('git-fork')).toEqual(expect.arrayContaining(['mode', 'clickable', 'glyph']));
    expect(fieldKeys('vcs-revision')).toEqual(
      expect.arrayContaining(['showDescription', 'maxLength', 'glyph']),
    );
    expect(fieldKeys('free-memory')).toEqual(expect.arrayContaining(['mode', 'glyph']));
    expect(fieldKeys('terminal-width')).toEqual(expect.arrayContaining(['showIcon', 'glyph']));
    expect(fieldKeys('link')).toEqual(expect.arrayContaining(['text', 'url', 'glyph']));

    // Interactive test on `link` + Custom Glyph editing (typing sets glyph, backspace clears to undefined)
    const updates: WidgetConfig[] = [];
    const { stdin, unmount } = render(
      <InputLockProvider inputLocked={false} setInputLocked={() => {}}>
        <WidgetConfigModal
          widget={{ id: 'l1', type: 'link' }}
          widgetNumber={1}
          width={90}
          onChange={(u) => updates.push(u)}
          onSave={() => {}}
          onCancel={() => {}}
        />
      </InputLockProvider>,
    );
    await tick();

    // Field 0: Link Text -> type "Docs", Enter advances to Target URL
    stdin.write('Docs');
    await tick();
    expect(updates.at(-1)?.text).toBe('Docs');
    stdin.write('\r');
    await tick();

    // Field 1: Target URL -> type "https://x.ai"
    stdin.write('https://x.ai');
    await tick();
    expect(updates.at(-1)?.url).toBe('https://x.ai');

    // Advance past Show Icon (field 2) to Custom Glyph (field 3)
    stdin.write('\u001B[B');
    await tick();
    stdin.write('\u001B[B');
    await tick();
    stdin.write('*');
    await tick();
    expect(updates.at(-1)?.glyph).toBe('*');

    // Backspace clears glyph back to undefined (default icon)
    stdin.write('\u007F');
    await tick();
    expect(updates.at(-1)?.glyph).toBeUndefined();

    unmount();

    // context-usable Compact Threshold supports `auto` (undefined) and numeric thresholds
    const usableFields = buildFieldsForWidget({ id: 'cu-1', type: 'context-usable' });
    const thrField = usableFields.find((f) => f.kind === 'cycle' && f.key === 'threshold');
    expect(thrField?.kind).toBe('cycle');
    if (thrField?.kind === 'cycle') {
      expect(thrField.options[0]).toEqual({ value: undefined, display: 'auto' });
      expect(thrField.getValue({ id: 'cu-1', type: 'context-usable' })).toBeUndefined();
      const with70 = thrField.setValue({ id: 'cu-1', type: 'context-usable' }, 70);
      expect(with70.threshold).toBe(70);
      const resetAuto = thrField.setValue(with70, undefined);
      expect('threshold' in resetAuto).toBe(false);
    }
  });

  it('exposes every registered widget defaultOptions key, all audited widget-specific options, and common options in buildFieldsForWidget', () => {
    const fieldKeysFor = (type: WidgetConfig['type']): Set<string> => {
      const fields = buildFieldsForWidget({ id: `test-${type}`, type });
      const keys = new Set<string>();
      for (const field of fields) {
        if (field.kind !== 'emoji-strip') {
          keys.add(field.key);
        }
      }
      return keys;
    };

    // 1. Programmatic completeness: every registered widget's defaultOptions keys + common fields
    for (const type of WIDGET_TYPES) {
      const def = WIDGET_REGISTRY[type];
      expect(def, `missing registry definition for ${type}`).toBeDefined();
      const keys = fieldKeysFor(type);

      if (def.defaultOptions) {
        for (const optKey of Object.keys(def.defaultOptions)) {
          expect(keys.has(optKey), `${type} missing defaultOptions key "${optKey}"`).toBe(true);
        }
      }

      if (type === 'flex-separator') {
        expect(keys.size).toBe(0);
        continue;
      }
      if (type === 'separator') {
        expect([...keys]).toEqual(['character']);
        continue;
      }

      expect(keys.has('rawValue'), `${type} missing rawValue`).toBe(true);
      expect(keys.has('merge'), `${type} missing merge`).toBe(true);
      expect(keys.has('maxLength'), `${type} missing maxLength`).toBe(true);
      expect(keys.has('priority'), `${type} missing priority`).toBe(true);
      expect(keys.has('excludeFromAutoAlign'), `${type} missing excludeFromAutoAlign`).toBe(true);

      if (NUMERIC_WIDGET_TYPES.has(type)) {
        expect(keys.has('numberFormat.style'), `${type} missing numberFormat.style`).toBe(true);
        expect(keys.has('numberFormat.decimals'), `${type} missing numberFormat.decimals`).toBe(
          true,
        );
      } else {
        expect(keys.has('numberFormat.style')).toBe(false);
        expect(keys.has('numberFormat.decimals')).toBe(false);
      }
    }

    // 2. Verify all 14 audited widgets expose every previously missing custom option
    const expectedWidgetOptions: Record<string, string[]> = {
      'cache-rate': ['scope', 'showTtl', 'showMisses', 'showIcon', 'hideWhenZero', 'fallbackTtl'],
      'cache-timer': ['showRecacheCost', 'showTtl', 'fallbackTtl', 'hideWhenZero'],
      'rate-limit-5h': [
        'showLimitEta',
        'hoursOnly',
        'width',
        'showForecast',
        'showTimeCursor',
        'hideWhenZero',
      ],
      'rate-limit-weekly': [
        'showLimitEta',
        'hoursOnly',
        'width',
        'showForecast',
        'showTimeCursor',
        'hideWhenZero',
      ],
      'spend-limit': ['warnAt', 'dangerAt', 'style', 'width', 'invertFill', 'showTimeCursor'],
      'model-quota': ['warnAt', 'dangerAt', 'style', 'width', 'invertFill', 'showTimeCursor'],
      'quota-timer': ['style', 'width', 'timezone', 'locale'],
      'ai-credits': ['lowThreshold', 'hideWhenZero', 'showIcon'],
      'session-name': ['maxLength', 'hideWhenEmpty'],
      'session-id': ['length', 'hideWhenEmpty'],
      'agent-state': ['showIcon', 'hideStates'],
      'vim-mode': ['showIcon'],
      'pr-status': ['showDraft', 'showReview', 'showTitle', 'clickable', 'showIcon'],
      'free-memory': ['mode', 'showIcon', 'warnAt', 'dangerAt'],
      'custom-command': ['command', 'timeoutMs', 'metadata.cacheTtlSec', 'metadata.passStdin'],
    };

    for (const [type, expectedKeys] of Object.entries(expectedWidgetOptions)) {
      const keys = fieldKeysFor(type as WidgetConfig['type']);
      for (const k of expectedKeys) {
        expect(keys.has(k), `${type} should expose "${k}"`).toBe(true);
      }
    }

    // 3. Verify custom-command metadata cleanup preserves unrelated keys and prunes empty metadata
    const cmdFields = buildFieldsForWidget({ id: 'cmd-meta', type: 'custom-command' });
    const ttlField = cmdFields.find((f) => f.kind === 'cycle' && f.key === 'metadata.cacheTtlSec');
    const stdinField = cmdFields.find((f) => f.kind === 'cycle' && f.key === 'metadata.passStdin');
    expect(ttlField?.kind).toBe('cycle');
    expect(stdinField?.kind).toBe('cycle');
    if (ttlField?.kind === 'cycle' && stdinField?.kind === 'cycle') {
      const base: WidgetConfig = {
        id: 'cmd-meta',
        type: 'custom-command',
        metadata: { keepMe: 'yes' },
      };
      const withTtl = ttlField.setValue(base, 15);
      expect(withTtl.metadata).toEqual({ keepMe: 'yes', cacheTtlSec: 15 });
      const withNoStdin = stdinField.setValue(withTtl, false);
      expect(withNoStdin.metadata).toEqual({ keepMe: 'yes', cacheTtlSec: 15, passStdin: false });
      const backDefault = stdinField.setValue(ttlField.setValue(withNoStdin, undefined), true);
      expect(backDefault.metadata).toEqual({ keepMe: 'yes' });

      const cleanBase: WidgetConfig = { id: 'cmd-clean', type: 'custom-command' };
      const toggledOff = stdinField.setValue(cleanBase, false);
      expect(toggledOff.metadata).toEqual({ passStdin: false });
      const pruned = stdinField.setValue(toggledOff, true);
      expect('metadata' in pruned).toBe(false);
    }

    // 4. Verify numberFormat.style + numberFormat.decimals prune empty numberFormat back to undefined
    const costFields = buildFieldsForWidget({ id: 'sc-nf', type: 'session-cost' });
    const nfStyle = costFields.find((f) => f.kind === 'cycle' && f.key === 'numberFormat.style');
    const nfDec = costFields.find((f) => f.kind === 'cycle' && f.key === 'numberFormat.decimals');
    expect(nfStyle?.kind).toBe('cycle');
    expect(nfDec?.kind).toBe('cycle');
    if (nfStyle?.kind === 'cycle' && nfDec?.kind === 'cycle') {
      const base: WidgetConfig = { id: 'sc-nf', type: 'session-cost' };
      const styled = nfDec.setValue(nfStyle.setValue(base, 'compact'), 1);
      expect(styled.numberFormat).toEqual({ style: 'compact', decimals: 1 });
      const cleared = nfDec.setValue(nfStyle.setValue(styled, undefined), undefined);
      expect('numberFormat' in cleared).toBe(false);
    }
  });

  it('edits CSV hideStates on agent-state without swallowing commas/spaces and edits timezone/locale on quota-timer', async () => {
    const agentUpdates: WidgetConfig[] = [];
    const agentRender = render(
      <InputLockProvider inputLocked={false} setInputLocked={() => {}}>
        <WidgetConfigModal
          widget={{ id: 'ag1', type: 'agent-state' }}
          widgetNumber={1}
          width={90}
          onChange={(u) => agentUpdates.push(u)}
          onSave={() => {}}
          onCancel={() => {}}
        />
      </InputLockProvider>,
    );
    await tick();

    // Field 0 is Show Icon, Field 1 is Hide States (CSV text input)
    agentRender.stdin.write('\u001B[B');
    await tick();
    agentRender.stdin.write('idle');
    await tick();
    agentRender.stdin.write(',');
    await tick();
    agentRender.stdin.write(' ');
    await tick();
    // Trailing comma + space must remain visible while typing
    expect(stripAnsiCodes(agentRender.lastFrame() ?? '')).toContain('idle, _');
    agentRender.stdin.write('ready');
    await tick();
    expect(agentUpdates.at(-1)?.hideStates).toEqual(['idle', 'ready']);
    agentRender.unmount();

    // quota-timer timezone & locale text inputs
    const qtUpdates: WidgetConfig[] = [];
    const qtRender = render(
      <InputLockProvider inputLocked={false} setInputLocked={() => {}}>
        <WidgetConfigModal
          widget={{ id: 'qt1', type: 'quota-timer' }}
          widgetNumber={1}
          width={90}
          onChange={(u) => qtUpdates.push(u)}
          onSave={() => {}}
          onCancel={() => {}}
        />
      </InputLockProvider>,
    );
    await tick();

    // Move down 4 times to Timezone (0=window, 1=metric, 2=showDate, 3=timeFormat, 4=timezone)
    for (let i = 0; i < 4; i += 1) {
      qtRender.stdin.write('\u001B[B');
      await tick();
    }
    qtRender.stdin.write('UTC');
    await tick();
    expect(qtUpdates.at(-1)?.timezone).toBe('UTC');
    // Enter advances to Locale
    qtRender.stdin.write('\r');
    await tick();
    qtRender.stdin.write('zh-CN');
    await tick();
    expect(qtUpdates.at(-1)?.locale).toBe('zh-CN');
    qtRender.unmount();
  });

  it('exposes and interactively edits currency and exchangeRate on session-cost, cost-rate, and spend-limit', async () => {
    for (const type of ['session-cost', 'cost-rate', 'spend-limit'] as const) {
      const keys = buildFieldsForWidget({ id: `cur-${type}`, type }).map((f) =>
        f.kind === 'emoji-strip' ? 'emoji' : f.key,
      );
      expect(keys).toEqual(
        expect.arrayContaining(['currency', 'exchangeRate', 'warnAt', 'dangerAt']),
      );
    }

    // Dynamic currency-aware placeholder reflects CNY default thresholds on session-cost
    const cnyCostFields = buildFieldsForWidget({
      id: 'sc-cny-ph',
      type: 'session-cost',
      currency: 'CNY',
    });
    const warnField = cnyCostFields.find((f) => f.kind === 'text' && f.key === 'warnAt');
    const dangerField = cnyCostFields.find((f) => f.kind === 'text' && f.key === 'dangerAt');
    expect(warnField?.kind === 'text' && warnField.placeholder).toBe('¥36 (default)');
    expect(dangerField?.kind === 'text' && dangerField.placeholder).toBe('¥144 (default)');

    // With one threshold set, the other one is off instead of falling back to its default.
    const placeholders = (thresholds: { warnAt?: number; dangerAt?: number }) =>
      (['session-cost', 'cost-rate'] as const).map((type) =>
        buildFieldsForWidget({ id: 'one-threshold', type, ...thresholds })
          .filter((f) => f.kind === 'text')
          .filter((f) => f.key === 'warnAt' || f.key === 'dangerAt')
          .map((f) => f.placeholder),
      );
    expect(placeholders({ warnAt: 10 })).toEqual([
      ['$5 (default)', 'off (warn only)'],
      ['$5/hr (default)', 'off (warn only)'],
    ]);
    expect(placeholders({ dangerAt: 0 })).toEqual([
      ['off (danger only)', '$20 (default)'],
      ['off (danger only)', '$20/hr (default)'],
    ]);

    // spend-limit cycles auto (undefined) -> USD -> CNY -> auto cleanly
    const slFields = buildFieldsForWidget({ id: 'sl-cur', type: 'spend-limit' });
    const slCur = slFields.find((f) => f.kind === 'cycle' && f.key === 'currency');
    expect(slCur?.kind).toBe('cycle');
    if (slCur?.kind === 'cycle') {
      expect(slCur.options.map((o) => o.value)).toEqual([undefined, 'USD', 'CNY']);
      const base: WidgetConfig = { id: 'sl-cur', type: 'spend-limit' };
      const cny = slCur.setValue(base, 'CNY');
      expect(cny.currency).toBe('CNY');
      const autoAgain = slCur.setValue(cny, undefined);
      expect('currency' in autoAgain).toBe(false);
    }

    // Interactive modal test on session-cost: cycle USD -> CNY, type decimal rate 7.35, clear back to default
    const costUpdates: WidgetConfig[] = [];
    const costRender = render(
      <InputLockProvider inputLocked={false} setInputLocked={() => {}}>
        <WidgetConfigModal
          widget={{ id: 'sc-cur', type: 'session-cost' }}
          widgetNumber={1}
          width={90}
          onChange={(u) => costUpdates.push(u)}
          onSave={() => {}}
          onCancel={() => {}}
        />
      </InputLockProvider>,
    );
    await tick();

    // Field 0 is Currency Unit (USD -> CNY)
    costRender.stdin.write('\u001B[C');
    await tick();
    expect(costUpdates.at(-1)?.currency).toBe('CNY');

    // Field 1 is USD/CNY Rate -> type "7.35" (preserving trailing dot during input)
    costRender.stdin.write('\u001B[B');
    await tick();
    costRender.stdin.write('7');
    await tick();
    costRender.stdin.write('.');
    await tick();
    expect(stripAnsiCodes(costRender.lastFrame() ?? '')).toContain('7._');
    costRender.stdin.write('35');
    await tick();
    expect(costUpdates.at(-1)?.exchangeRate).toBe(7.35);

    // Clear all 4 chars back to empty -> deletes exchangeRate
    for (let i = 0; i < 4; i += 1) {
      costRender.stdin.write('\u007F');
      await tick();
    }
    expect(costUpdates.at(-1)?.exchangeRate).toBeUndefined();

    // Advance down 3 fields (precision -> showSubagent -> warnAt) and type "30"
    for (let i = 0; i < 3; i += 1) {
      costRender.stdin.write('\u001B[B');
      await tick();
    }
    costRender.stdin.write('30');
    await tick();
    expect(costUpdates.at(-1)?.warnAt).toBe(30);

    // Enter advances to dangerAt -> type "150"
    costRender.stdin.write('\r');
    await tick();
    costRender.stdin.write('150');
    await tick();
    expect(costUpdates.at(-1)?.dangerAt).toBe(150);
    costRender.unmount();
  });
});
