import React, { useState } from 'react';
import { Text } from 'ink';
import { render } from 'ink-testing-library';
import { describe, expect, it, vi } from 'vitest';
import { createDefaultConfig } from '../../src/config/defaults.js';
import type { StatuslineConfig, WidgetConfig } from '../../src/config/schema.js';
import { QUICK_EMOJIS, getTheme } from '../../src/render/themes.js';
import { stripAnsiCodes } from '../../src/render/width.js';
import {
  Ansi256Picker,
  ansi256ToHex,
  pickContrastColor,
  resolveDisplaySwatchColor,
} from '../../src/tui/components/Ansi256Picker.js';
import { ColorMenu } from '../../src/tui/components/ColorMenu.js';
import { GlobalOverridesMenu } from '../../src/tui/components/GlobalOverridesMenu.js';
import { HexInputModal, normalizeHexColor } from '../../src/tui/components/HexInputModal.js';
import { ItemsEditor } from '../../src/tui/components/ItemsEditor.js';
import { LineSelector } from '../../src/tui/components/LineSelector.js';
import { TerminalOptionsMenu } from '../../src/tui/components/TerminalOptionsMenu.js';
import { WidgetConfigModal } from '../../src/tui/components/WidgetConfigModal.js';
import { WidgetPicker } from '../../src/tui/components/WidgetPicker.js';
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

const tick = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));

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
