import { describe, expect, it } from 'vitest';
import { agyAdapter } from '../src/adapters/agy.js';
import { applyClaudeChromeMargin, claudeAdapter } from '../src/adapters/claude.js';
import { createDefaultConfig } from '../src/config/defaults.js';
import { resolveConfigForHarness } from '../src/config/store.js';
import type {
  HarnessId,
  NormalizedStatusContext,
  ResolvedStatuslineConfig,
} from '../src/core/types.js';
import {
  CONFIG_WARNING_BADGE_TEXT,
  CONFIG_WARNING_SEGMENT_ID,
  ansi256ToHex,
  ansiColorCode,
  colorizeAnsi,
  prependConfigWarningSegment,
  renderAnsi,
  sanitizeSgrOnly,
  sanitizeTerminalText,
  splitParensRuns,
  wrapOsc8,
} from '../src/render/ansi.js';
import { sampleGradientStopColor } from '../src/render/gradient.js';
import {
  createFlexSegment,
  createSeparatorSegment,
  createWidgetSegment,
  type RenderedLine,
} from '../src/render/ir.js';
import { renderJsonDebug, renderPlain } from '../src/render/plain.js';
import { THEMES, THEME_IDS, getTheme } from '../src/render/themes.js';
import {
  displayWidth,
  fitToWidth,
  getTerminalWidth,
  parsePsPpidTtyOutput,
  parseSttySizeOutput,
  probeLiveTerminalWidth,
  stripAnsiCodes,
  stripOsc8Codes,
  truncateAnsi,
} from '../src/render/width.js';

function makeStatus(overrides: Partial<NormalizedStatusContext> = {}): NormalizedStatusContext {
  return {
    harness: { id: 'claude', displayName: 'Claude' },
    session: {},
    model: { displayName: 'Opus 5.5' },
    contextWindow: { usedPercent: 42 },
    workspace: { cwd: '/Users/dev/project' },
    terminal: { width: 120, colorLevel: 3 },
    rawPayload: {},
    ...overrides,
  };
}

function makeConfig(
  harness: HarnessId = 'claude',
  patch: Partial<ResolvedStatuslineConfig> = {},
): ResolvedStatuslineConfig {
  const base = createDefaultConfig();
  const resolved = resolveConfigForHarness(base, harness);
  return {
    ...resolved,
    ...patch,
    powerline: {
      ...resolved.powerline,
      ...(patch.powerline ?? {}),
    },
  };
}

describe('ANSI color helpers', () => {
  const mocha = getTheme('catppuccin-mocha');

  it('supports colorLevel 0 (none), 1 (16), 2 (256), and 3 (truecolor)', () => {
    expect(ansiColorCode('#cba6f7', false, 0, mocha)).toBe('');
    expect(colorizeAnsi('hello', { fg: '#cba6f7', bold: true, colorLevel: 0, theme: mocha })).toBe(
      'hello',
    );

    expect(ansiColorCode('#cba6f7', false, 3, mocha)).toBe('\u001B[38;2;203;166;247m');
    expect(ansiColorCode('#cba6f7', true, 3, mocha)).toBe('\u001B[48;2;203;166;247m');

    expect(ansiColorCode('#cba6f7', false, 2, mocha)).toMatch(/^\u001B\[38;5;\d+m$/);
    expect(ansiColorCode('ansi256:141', false, 2, mocha)).toBe('\u001B[38;5;141m');
    expect(ansiColorCode('ansi256:141', false, 1, mocha)).toMatch(/^\u001B\[(3\d|9\d)m$/);

    expect(ansiColorCode('brightGreen', false, 1, mocha)).toBe('\u001B[92m');

    // Object.prototype member names never leak into SGR output (or throw on `widgets.*`).
    for (const protoColor of [
      'constructor',
      'bgconstructor',
      'widgets.constructor',
      'widgets.__proto__',
    ]) {
      expect(ansiColorCode(protoColor, false, 3, mocha)).toBe('');
    }
    expect(ansiColorCode('red', true, 1, mocha)).toBe('\u001B[41m');
    expect(ansiColorCode('warn', false, 3, mocha)).toBe('\u001B[38;2;249;226;175m');

    // Separate SGR sequences keep every escape <= 19 chars (required by Ink 5's ansi-tokenize)
    const combined = colorizeAnsi('CLAUDE', {
      fg: '#ffffff',
      bg: '#fab387',
      bold: true,
      colorLevel: 3,
      theme: mocha,
    });
    const sgrTokens = combined.match(/\u001B\[[0-9;]*m/g) ?? [];
    expect(sgrTokens.length).toBeGreaterThanOrEqual(4);
    for (const seq of sgrTokens) {
      expect(seq.length).toBeLessThanOrEqual(19);
    }
  });

  it('wraps OSC 8 hyperlinks and strips control characters from URLs', () => {
    const link = wrapOsc8('project', 'vscode://file/Users/dev/project');
    expect(link).toBe('\u001B]8;;vscode://file/Users/dev/project\u0007project\u001B]8;;\u0007');
    expect(stripAnsiCodes(link)).toBe('project');

    const sanitized = wrapOsc8('safe', 'https://example.com/\u001B[31mbad');
    expect(sanitized).not.toContain('\u001B[31m');
  });

  it('maintains WCAG AA contrast across all 11 themes on Powerline surfaces and harness badges', () => {
    expect(THEME_IDS).toHaveLength(11);
    const relativeLuminance = (hex: string): number => {
      const clean = hex.replace('#', '');
      const toLinear = (channel: number) => {
        const s = channel / 255;
        return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      };
      const r = toLinear(Number.parseInt(clean.slice(0, 2), 16));
      const g = toLinear(Number.parseInt(clean.slice(2, 4), 16));
      const b = toLinear(Number.parseInt(clean.slice(4, 6), 16));
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const contrastRatio = (a: string, b: string): number => {
      const l1 = relativeLuminance(a);
      const l2 = relativeLuminance(b);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    };

    for (const themeId of THEME_IDS) {
      const theme = THEMES[themeId];
      const [s0, s1] = theme.segmentBgs;
      expect(contrastRatio(s0, s1), `${themeId} segmentBgs separation`).toBeGreaterThanOrEqual(
        1.22,
      );

      const contentTokens: Array<[string, string]> = [
        ['fg', theme.fg],
        ['accent', theme.accent],
        ['secondary', theme.secondary],
        ['info', theme.info],
        ['success', theme.success],
        ['warn', theme.warn],
        ['danger', theme.danger],
        ...Object.entries(theme.widgets).map(([k, v]): [string, string] => [`widgets.${k}`, v]),
      ];

      for (const [tokenName, fgHex] of contentTokens) {
        expect(
          contrastRatio(fgHex, s0),
          `${themeId}.${tokenName} (${fgHex}) on surface (${s0})`,
        ).toBeGreaterThanOrEqual(4.5);
        expect(
          contrastRatio(fgHex, s1),
          `${themeId}.${tokenName} (${fgHex}) on surfaceAlt (${s1})`,
        ).toBeGreaterThanOrEqual(4.5);
      }

      for (const [harness, pair] of Object.entries(theme.harnessBadges)) {
        expect(
          contrastRatio(pair.fg, pair.bg),
          `${themeId}.harnessBadges.${harness}`,
        ).toBeGreaterThanOrEqual(5.5);
      }
    }
  });
});

describe('renderAnsi', () => {
  it('renders Powerline arrows with contiguous fg/bg transitions and merged pills', () => {
    const line: RenderedLine = {
      segments: [
        createWidgetSegment({
          id: '1',
          widgetType: 'harness',
          text: '✻ CLAUDE',
          fg: '#1e1e2e',
          bg: '#fab387',
          bold: true,
          priority: 95,
        }),
        createWidgetSegment({
          id: '2',
          widgetType: 'context-bar',
          text: '████░░░░░░',
          mergeWithNext: true,
          priority: 82,
        }),
        createWidgetSegment({
          id: '3',
          widgetType: 'context-percentage',
          text: '42%',
          priority: 85,
        }),
        createFlexSegment('4'),
        createWidgetSegment({
          id: '5',
          widgetType: 'session-cost',
          text: '💰$0.18',
          priority: 72,
        }),
      ],
    };

    const config = makeConfig('claude', {
      flexMode: 'full',
      powerline: {
        enabled: true,
        style: 'arrow',
        startCap: '\uE0B2',
        endCap: '\uE0B0',
        autoAlign: false,
        continueThemeAcrossLines: false,
      },
    });

    const out = renderAnsi([line], config, makeStatus({ terminal: { width: 100, colorLevel: 3 } }));
    expect(out).toContain('\uE0B0'); // left-to-right arrow
    expect(out).toContain('\uE0B2'); // right-side entry arrow
    expect(stripAnsiCodes(out)).toContain('████░░░░░░ 42%'); // merged inside single pill
    expect(displayWidth(out)).toBe(100); // flex expanded to full 100 cols
  });

  it('supports merge-no-pad without inserting a space between merged segments', () => {
    const line: RenderedLine = {
      segments: [
        createWidgetSegment({
          id: '1',
          widgetType: 'custom-text',
          text: 'foo',
          mergeWithNext: true,
          mergeNoPad: true,
        }),
        createWidgetSegment({
          id: '2',
          widgetType: 'custom-text',
          text: 'bar',
        }),
      ],
    };

    const out = renderAnsi(
      [line],
      makeConfig('claude', {
        powerline: {
          enabled: false,
          style: 'none',
          startCap: '',
          endCap: '',
          autoAlign: false,
          continueThemeAcrossLines: false,
        },
      }),
      makeStatus(),
    );
    expect(stripAnsiCodes(out)).toBe('foobar');
  });

  it('renders round, slant, thin, and non-powerline styles accurately', () => {
    const line: RenderedLine = {
      segments: [
        createWidgetSegment({ id: '1', widgetType: 'model', text: 'Opus' }),
        createWidgetSegment({ id: '2', widgetType: 'session-cost', text: '$0.10' }),
      ],
    };

    const round = renderAnsi(
      [line],
      makeConfig('claude', {
        powerline: {
          enabled: true,
          style: 'round',
          startCap: '\uE0B6',
          endCap: '\uE0B4',
          autoAlign: false,
          continueThemeAcrossLines: false,
        },
      }),
      makeStatus(),
    );
    expect(round).toContain('\uE0B6');
    expect(round).toContain('\uE0B4');

    const slant = renderAnsi(
      [line],
      makeConfig('claude', {
        powerline: {
          enabled: true,
          style: 'slant',
          startCap: '',
          endCap: '\uE0B8',
          autoAlign: false,
          continueThemeAcrossLines: false,
        },
      }),
      makeStatus(),
    );
    expect(slant).toContain('\uE0B8');

    const nonPl = renderAnsi(
      [line],
      makeConfig('claude', {
        defaultSeparator: ' │ ',
        powerline: {
          enabled: false,
          style: 'none',
          startCap: '',
          endCap: '',
          autoAlign: false,
          continueThemeAcrossLines: false,
        },
      }),
      makeStatus(),
    );
    expect(stripAnsiCodes(nonPl)).toBe('Opus │ $0.10');
  });

  it('respects flexMode full, full-minus-40, and full-until-compact', () => {
    const line: RenderedLine = {
      segments: [
        createWidgetSegment({ id: '1', widgetType: 'model', text: 'LEFT' }),
        createFlexSegment('2'),
        createWidgetSegment({ id: '3', widgetType: 'session-cost', text: 'RIGHT' }),
      ],
    };
    const noPl = {
      enabled: false,
      style: 'none' as const,
      startCap: '',
      endCap: '',
      autoAlign: false,
      continueThemeAcrossLines: false,
    };

    const full = renderAnsi(
      [line],
      makeConfig('claude', { flexMode: 'full', powerline: noPl }),
      makeStatus({ terminal: { width: 120, colorLevel: 3 } }),
    );
    expect(displayWidth(full)).toBe(120);

    const minus40 = renderAnsi(
      [line],
      makeConfig('claude', { flexMode: 'full-minus-40', powerline: noPl }),
      makeStatus({ terminal: { width: 120, colorLevel: 3 } }),
    );
    expect(displayWidth(minus40)).toBe(80);

    const compactLow = renderAnsi(
      [line],
      makeConfig('claude', { flexMode: 'full-until-compact', powerline: noPl }),
      makeStatus({ contextWindow: { usedPercent: 30 }, terminal: { width: 120, colorLevel: 3 } }),
    );
    expect(displayWidth(compactLow)).toBe(120);

    const compactHigh = renderAnsi(
      [line],
      makeConfig('claude', { flexMode: 'full-until-compact', powerline: noPl }),
      makeStatus({ contextWindow: { usedPercent: 75 }, terminal: { width: 120, colorLevel: 3 } }),
    );
    expect(displayWidth(compactHigh)).toBe(80);

    // Non-Claude harnesses (agy/grok) keep full width under full-until-compact even >= 70%
    const agyCompactHigh = renderAnsi(
      [line],
      makeConfig('agy', { flexMode: 'full-until-compact', powerline: noPl }),
      makeStatus({
        harness: { id: 'agy', displayName: 'AGY' },
        contextWindow: { usedPercent: 82 },
        terminal: { width: 120, colorLevel: 3 },
      }),
    );
    expect(displayWidth(agyCompactHigh)).toBe(120);

    // Token headroom gate (Claude Code shows its auto-compact notice within ~53k tokens of the
    // window): 1M windows keep full width at 75% and only reserve near the notice threshold,
    // while 200k windows still reserve from 70% (140k used = 60k headroom).
    const compactAt = (usedTokens: number, maxTokens: number) =>
      displayWidth(
        renderAnsi(
          [line],
          makeConfig('claude', { flexMode: 'full-until-compact', powerline: noPl }),
          makeStatus({
            contextWindow: {
              usedTokens,
              maxTokens,
              usedPercent: Math.round((usedTokens / maxTokens) * 100),
            },
            terminal: { width: 120, colorLevel: 3 },
          }),
        ),
      );
    expect(compactAt(750_000, 1_000_000)).toBe(120);
    expect(compactAt(939_999, 1_000_000)).toBe(120);
    expect(compactAt(940_000, 1_000_000)).toBe(80);
    expect(compactAt(139_999, 200_000)).toBe(120);
    expect(compactAt(140_000, 200_000)).toBe(80);

    // Monotonic safe floor under full-minus-40 (no cliff between 50 -> 51 -> 60 -> 120)
    const widths = [50, 51, 60, 80, 100, 120].map((w) =>
      displayWidth(
        renderAnsi(
          [line],
          makeConfig('claude', { flexMode: 'full-minus-40', powerline: noPl }),
          makeStatus({ terminal: { width: w, colorLevel: 3 } }),
        ),
      ),
    );
    expect(widths).toEqual([50, 51, 60, 60, 60, 80]);
  });

  it('drops lowest-priority widgets first under smart truncation on narrow terminals', () => {
    const line: RenderedLine = {
      segments: [
        createWidgetSegment({ id: '1', widgetType: 'harness', text: 'CLAUDE', priority: 95 }),
        createWidgetSegment({
          id: '2',
          widgetType: 'model',
          text: 'Opus 5.5 (high)',
          priority: 90,
        }),
        createWidgetSegment({
          id: '3',
          widgetType: 'cwd',
          text: '~/projects/apps/xstatusline',
          priority: 60,
        }),
        createWidgetSegment({
          id: '4',
          widgetType: 'version',
          text: 'v2.1.334-build',
          priority: 20,
        }),
      ],
    };

    const config = makeConfig('claude', {
      flexMode: 'full',
      truncateMode: 'smart',
      powerline: {
        enabled: false,
        style: 'none',
        startCap: '',
        endCap: '',
        autoAlign: false,
        continueThemeAcrossLines: false,
      },
    });

    const out = renderAnsi([line], config, makeStatus({ terminal: { width: 32, colorLevel: 3 } }));
    const plain = stripAnsiCodes(out);
    expect(displayWidth(out)).toBeLessThanOrEqual(32);
    expect(plain).toContain('CLAUDE');
    expect(plain).toContain('Opus 5.5');
    expect(plain).not.toContain('v2.1.334-build');
  });

  it('wraps OSC 8 clickable links when linkUrl is present and colorLevel > 0', () => {
    const line: RenderedLine = {
      segments: [
        createWidgetSegment({
          id: '1',
          widgetType: 'cwd',
          text: '~/project',
          linkUrl: 'vscode://file/Users/dev/project',
        }),
      ],
    };

    const out = renderAnsi(
      [line],
      makeConfig('claude', {
        powerline: {
          enabled: false,
          style: 'none',
          startCap: '',
          endCap: '',
          autoAlign: false,
          continueThemeAcrossLines: false,
        },
      }),
      makeStatus(),
    );
    expect(out).toContain('\u001B]8;;vscode://file/Users/dev/project\u0007');
    expect(stripAnsiCodes(out)).toBe('~/project');
  });

  it('enforces Grok 1024-char total-length-including-ANSI limit and 5-line cap', () => {
    // 25 heavily colored widgets -> truecolor ANSI easily exceeds 1024 chars if unguarded
    const heavySegments = Array.from({ length: 25 }, (_, i) =>
      createWidgetSegment({
        id: `seg-${i}`,
        widgetType: 'custom-text',
        text: `Item${i}`,
        fg: `#${((i * 37) % 256).toString(16).padStart(2, '0')}aaff`,
        bg: `#22${((i * 53) % 256).toString(16).padStart(2, '0')}44`,
        bold: true,
        priority: 100 - i,
      }),
    );

    const manyLines: RenderedLine[] = Array.from({ length: 7 }, (_, idx) => ({
      segments:
        idx === 0
          ? heavySegments
          : [
              createWidgetSegment({
                id: `l-${idx}`,
                widgetType: 'custom-text',
                text: `Line ${idx}`,
              }),
            ],
    }));

    const grokConfig = makeConfig('grok', {
      flexMode: 'full',
      truncateMode: 'none',
      powerline: {
        enabled: true,
        style: 'arrow',
        startCap: '',
        endCap: '\uE0B0',
        autoAlign: false,
        continueThemeAcrossLines: false,
      },
    });

    const out = renderAnsi(
      manyLines,
      grokConfig,
      makeStatus({
        harness: { id: 'grok', displayName: 'Grok' },
        terminal: { width: 400, colorLevel: 3 },
      }),
    );
    const renderedLines = out.split('\n');
    expect(renderedLines.length).toBeLessThanOrEqual(5);
    for (const rl of renderedLines) {
      expect(rl.length).toBeLessThanOrEqual(1024);
    }
  });

  it('aligns multi-line Powerline output with autoAlign and handles CJK/Emoji truncation safely', () => {
    const lines: RenderedLine[] = [
      {
        segments: [
          createWidgetSegment({ id: '1', widgetType: 'harness', text: '✻ CLAUDE', priority: 95 }),
          createWidgetSegment({
            id: '2',
            widgetType: 'model',
            text: '中文状态栏测试 🚀',
            priority: 80,
          }),
        ],
      },
      {
        segments: [
          createWidgetSegment({ id: '3', widgetType: 'cwd', text: '~/app', priority: 85 }),
          createWidgetSegment({ id: '4', widgetType: 'git-branch', text: 'main', priority: 80 }),
        ],
      },
    ];

    const aligned = renderAnsi(
      lines,
      makeConfig('claude', {
        flexMode: 'full',
        powerline: {
          enabled: true,
          style: 'arrow',
          startCap: '',
          endCap: '\uE0B0',
          autoAlign: true,
          continueThemeAcrossLines: true,
        },
      }),
      makeStatus({ terminal: { width: 80, colorLevel: 3 } }),
    );
    const outLines = aligned.split('\n');
    expect(outLines).toHaveLength(2);
    expect(displayWidth(outLines[0])).toBe(displayWidth(outLines[1]));

    // Narrow CJK/Emoji truncation
    const narrow = renderAnsi(
      [lines[0]],
      makeConfig('claude', {
        flexMode: 'full',
        truncateMode: 'ellipsis',
        powerline: {
          enabled: false,
          style: 'none',
          startCap: '',
          endCap: '',
          autoAlign: false,
          continueThemeAcrossLines: false,
        },
      }),
      makeStatus({ terminal: { width: 18, colorLevel: 3 } }),
    );
    expect(displayWidth(narrow)).toBeLessThanOrEqual(18);
    expect(stripAnsiCodes(narrow)).toContain('…');
  });

  it('renders authentic width-1 harness icons (✻ ✦ ⊘ ❖) with exact column widths', () => {
    const glyphs = ['✻', '✦', '⊘', '❖', '▸'];
    for (const g of glyphs) {
      expect(g).not.toContain('\uFE0F');
      expect(displayWidth(g)).toBe(1);
    }

    const line: RenderedLine = {
      segments: [
        createWidgetSegment({ id: '1', widgetType: 'harness', text: '✻ CLAUDE', priority: 95 }),
        createWidgetSegment({ id: '2', widgetType: 'custom-text', text: '✦ AGY', priority: 90 }),
        createWidgetSegment({ id: '3', widgetType: 'custom-text', text: '⊘ GROK', priority: 85 }),
        createWidgetSegment({ id: '4', widgetType: 'custom-text', text: '❖ CODEX', priority: 80 }),
      ],
    };
    const out = renderAnsi(
      [line],
      makeConfig('claude', {
        defaultSeparator: ' | ',
        powerline: {
          enabled: false,
          style: 'none',
          startCap: '',
          endCap: '',
          autoAlign: false,
          continueThemeAcrossLines: false,
        },
      }),
      makeStatus({ terminal: { width: 100, colorLevel: 3 } }),
    );
    const plain = stripAnsiCodes(out);
    expect(plain).toBe('✻ CLAUDE | ✦ AGY | ⊘ GROK | ❖ CODEX');
    expect(displayWidth(plain)).toBe(plain.length);
  });

  it('closes left, center, and right Powerline runs with mirror-symmetric caps and respects explicit none/none', () => {
    const singleGroupLine: RenderedLine = {
      segments: [
        createWidgetSegment({ id: '1', widgetType: 'model', text: 'Opus 5.5', priority: 90 }),
        createWidgetSegment({ id: '2', widgetType: 'session-cost', text: '$0.18', priority: 72 }),
      ],
    };

    const twoGroupLine: RenderedLine = {
      segments: [
        createWidgetSegment({ id: '1', widgetType: 'model', text: 'Opus 5.5', priority: 90 }),
        createFlexSegment('2'),
        createWidgetSegment({ id: '3', widgetType: 'rate-limit-5h', text: '5h 30%', priority: 80 }),
        createWidgetSegment({ id: '4', widgetType: 'session-cost', text: '$0.18', priority: 72 }),
      ],
    };

    const threeGroupLine: RenderedLine = {
      segments: [
        createWidgetSegment({ id: 'l1', widgetType: 'model', text: 'Opus 5.5', priority: 90 }),
        createFlexSegment('f1'),
        createWidgetSegment({ id: 'c1', widgetType: 'cwd', text: 'xstatusline', priority: 70 }),
        createWidgetSegment({ id: 'c2', widgetType: 'git-branch', text: 'main', priority: 68 }),
        createFlexSegment('f2'),
        createWidgetSegment({
          id: 'r1',
          widgetType: 'rate-limit-5h',
          text: '5h 30%',
          priority: 80,
        }),
        createWidgetSegment({
          id: 'r2',
          widgetType: 'rate-limit-weekly',
          text: '7d 69%',
          priority: 62,
        }),
      ],
    };

    // 1. Mirror-symmetric default caps for arrow (/), round (/), and slant (/)
    //    across single-run, 2-run, and 3-run lines
    for (const { style, startCap, endCap } of [
      { style: 'arrow' as const, startCap: '\uE0B2', endCap: '\uE0B0' },
      { style: 'round' as const, startCap: '\uE0B6', endCap: '\uE0B4' },
      { style: 'slant' as const, startCap: '\uE0BA', endCap: '\uE0B8' },
    ]) {
      const cfg = makeConfig('claude', {
        flexMode: 'full',
        powerline: {
          enabled: true,
          style,
          startCap,
          endCap,
          autoAlign: false,
          continueThemeAcrossLines: false,
        },
      });

      const singlePlain = stripAnsiCodes(
        renderAnsi([singleGroupLine], cfg, makeStatus({ terminal: { width: 100, colorLevel: 3 } })),
      );
      expect(singlePlain.startsWith(startCap)).toBe(true);
      expect(singlePlain.endsWith(endCap)).toBe(true);

      const twoOut = renderAnsi(
        [twoGroupLine],
        cfg,
        makeStatus({ terminal: { width: 100, colorLevel: 3 } }),
      );
      const twoPlain = stripAnsiCodes(twoOut);
      expect(displayWidth(twoOut)).toBe(100);
      expect(twoPlain.startsWith(`${startCap} Opus 5.5 ${endCap}`)).toBe(true);
      expect(twoPlain).toContain(`${startCap} 5h 30% ${startCap} $0.18 ${endCap}`);
      expect(twoPlain.endsWith(endCap)).toBe(true);

      const threeOut = renderAnsi(
        [threeGroupLine],
        cfg,
        makeStatus({ terminal: { width: 110, colorLevel: 3 } }),
      );
      const threePlain = stripAnsiCodes(threeOut);
      expect(displayWidth(threeOut)).toBe(110);
      expect(threePlain.startsWith(`${startCap} Opus 5.5 ${endCap}`)).toBe(true);
      expect(threePlain).toContain(`${startCap} xstatusline ${startCap} main ${endCap}`);
      expect(threePlain).toContain(`${startCap} 5h 30% ${startCap} 7d 69% ${endCap}`);
      expect(threePlain.endsWith(endCap)).toBe(true);
    }

    // 2. Thin: flat edges on BOTH ends of ALL runs (only internal thin separators)
    const thinOut = renderAnsi(
      [twoGroupLine],
      makeConfig('claude', {
        flexMode: 'full',
        powerline: {
          enabled: true,
          style: 'thin',
          startCap: '',
          endCap: '',
          autoAlign: false,
          continueThemeAcrossLines: false,
        },
      }),
      makeStatus({ terminal: { width: 100, colorLevel: 3 } }),
    );
    const thinPlain = stripAnsiCodes(thinOut);
    expect(displayWidth(thinOut)).toBe(100);
    expect(thinPlain).not.toContain('\uE0B0');
    expect(thinPlain).not.toContain('\uE0B4');
    expect(thinPlain).not.toContain('\uE0B8');
    expect(thinPlain.startsWith(' Opus 5.5 ')).toBe(true);
    expect(thinPlain.endsWith(' 5h 30% \uE0B3 $0.18 ')).toBe(true);
    expect(thinPlain).not.toContain('\uE0B3 5h 30%');

    // 3. Explicit none / none (startCap: '', endCap: '') omits caps symmetrically on BOTH ends of ALL runs
    const noCapOut = renderAnsi(
      [twoGroupLine],
      makeConfig('claude', {
        flexMode: 'full',
        powerline: {
          enabled: true,
          style: 'arrow',
          startCap: '',
          endCap: '',
          autoAlign: false,
          continueThemeAcrossLines: false,
        },
      }),
      makeStatus({ terminal: { width: 100, colorLevel: 3 } }),
    );
    const noCapPlain = stripAnsiCodes(noCapOut);
    expect(displayWidth(noCapOut)).toBe(100);
    expect(noCapPlain).not.toContain('\uE0B0');
    expect(noCapPlain.startsWith(' Opus 5.5 ')).toBe(true);
    expect(noCapPlain).not.toContain('\uE0B2 5h 30%');
    expect(noCapPlain.endsWith(' 5h 30% \uE0B2 $0.18 ')).toBe(true);

    // 4. 3-segment plain mode (powerline disabled) renders 3 distinct separated groups across full width
    const plainThreeOut = renderAnsi(
      [threeGroupLine],
      makeConfig('claude', {
        flexMode: 'full',
        defaultSeparator: ' │ ',
        powerline: {
          enabled: false,
          style: 'none',
          startCap: '',
          endCap: '',
          autoAlign: false,
          continueThemeAcrossLines: false,
        },
      }),
      makeStatus({ terminal: { width: 100, colorLevel: 3 } }),
    );
    const plainThree = stripAnsiCodes(plainThreeOut);
    expect(displayWidth(plainThreeOut)).toBe(100);
    expect(plainThree.startsWith('Opus 5.5')).toBe(true);
    expect(plainThree).toContain('xstatusline │ main');
    expect(plainThree.endsWith('5h 30% │ 7d 69%')).toBe(true);
    // Two distinct multi-space flex gaps separating the 3 groups
    const gapMatches = plainThree.match(/ {2,}/g) ?? [];
    expect(gapMatches.length).toBe(2);
  });

  it('supports defaultPadding="", flat pills (powerline.enabled+style=none), colorLevel=0 fallback, leading flex, and rawAnsi pill resets', () => {
    // 1. Shared ansi256ToHex conversion (standard xterm palette)
    expect(ansi256ToHex(0)).toBe('#000000');
    expect(ansi256ToHex(1)).toBe('#aa0000');
    expect(ansi256ToHex(15)).toBe('#ffffff');
    expect(ansi256ToHex(196)).toBe('#ff0000');
    expect(ansi256ToHex(232)).toBe('#080808');

    // 2. defaultPadding: '' produces tight zero-padding pills
    const tightLine: RenderedLine = {
      segments: [
        createWidgetSegment({ id: '1', widgetType: 'model', text: 'Opus', priority: 90 }),
        createWidgetSegment({ id: '2', widgetType: 'session-cost', text: '$0.10', priority: 80 }),
      ],
    };
    const tightPl = renderAnsi(
      [tightLine],
      makeConfig('claude', {
        defaultPadding: '',
        powerline: {
          enabled: true,
          style: 'arrow',
          startCap: '',
          endCap: '',
          autoAlign: false,
          continueThemeAcrossLines: false,
        },
      }),
      makeStatus({ terminal: { width: 80, colorLevel: 3 } }),
    );
    expect(stripAnsiCodes(tightPl)).toBe('Opus\uE0B0$0.10');

    // 3. powerline.enabled=true + style='none' renders flat connected colored pills directly abutting (no Nerd glyphs, zero transparent gap)
    const flatPills = renderAnsi(
      [tightLine],
      makeConfig('claude', {
        powerline: {
          enabled: true,
          style: 'none',
          startCap: '\uE0B2',
          endCap: '\uE0B0',
          autoAlign: false,
          continueThemeAcrossLines: false,
        },
      }),
      makeStatus({ terminal: { width: 80, colorLevel: 3 } }),
    );
    expect(flatPills).toContain('\u001B[48;2;');
    expect(flatPills).not.toContain('\uE0B0');
    expect(flatPills).not.toContain('\uE0B2');
    expect(flatPills).not.toContain('\u001B[0m \u001B[');
    expect(stripAnsiCodes(flatPills)).toBe(' Opus  $0.10 ');

    // 3b. Flex-separated groups in style='none' connect pills within each group while preserving flex gaps between groups
    const flexFlatLine: RenderedLine = {
      segments: [
        createWidgetSegment({ id: '1', widgetType: 'model', text: 'Opus', priority: 90 }),
        createWidgetSegment({
          id: '2',
          widgetType: 'context-percentage',
          text: '42%',
          priority: 85,
        }),
        createFlexSegment('f1'),
        createWidgetSegment({ id: '3', widgetType: 'cwd', text: 'repo', priority: 70 }),
        createWidgetSegment({ id: '4', widgetType: 'git-branch', text: 'main', priority: 75 }),
        createFlexSegment('f2'),
        createWidgetSegment({ id: '5', widgetType: 'rate-limit-5h', text: '5h 37%', priority: 80 }),
        createWidgetSegment({
          id: '6',
          widgetType: 'rate-limit-weekly',
          text: '7d 24%',
          priority: 75,
        }),
      ],
    };
    const flexFlatOut = renderAnsi(
      [flexFlatLine],
      makeConfig('claude', {
        flexMode: 'full',
        powerline: {
          enabled: true,
          style: 'none',
          startCap: '',
          endCap: '',
          autoAlign: false,
          continueThemeAcrossLines: false,
        },
      }),
      makeStatus({ terminal: { width: 80, colorLevel: 3 } }),
    );
    const flexFlatPlain = stripAnsiCodes(flexFlatOut);
    expect(displayWidth(flexFlatOut)).toBe(80);
    expect(flexFlatPlain.startsWith(' Opus  42% ')).toBe(true);
    expect(flexFlatPlain).toContain(' repo  main ');
    expect(flexFlatPlain.endsWith(' 5h 37%  7d 24% ')).toBe(true);
    expect(flexFlatPlain.match(/ {3,}/g)?.length).toBe(2);

    // 4. colorLevel=0 degrades cleanly from Powerline to plain separators (no floating monochrome triangles)
    const noColorPl = renderAnsi(
      [tightLine],
      makeConfig('claude', {
        defaultSeparator: ' │ ',
        powerline: {
          enabled: true,
          style: 'arrow',
          startCap: '\uE0B2',
          endCap: '\uE0B0',
          autoAlign: false,
          continueThemeAcrossLines: false,
        },
      }),
      makeStatus({ terminal: { width: 80, colorLevel: 0 } }),
    );
    expect(noColorPl).not.toContain('\u001B[');
    expect(noColorPl).not.toContain('\uE0B0');
    expect(noColorPl).not.toContain('\uE0B2');
    expect(noColorPl).toBe('Opus │ $0.10');

    // 5. Leading flex right-aligns and fits exact width without off-by-1 truncation
    const rightAlignedLine: RenderedLine = {
      segments: [
        createFlexSegment('f0'),
        createWidgetSegment({ id: '1', widgetType: 'model', text: '1234567890' }),
      ],
    };
    const exactRight = renderAnsi(
      [rightAlignedLine],
      makeConfig('claude', {
        flexMode: 'full',
        powerline: {
          enabled: false,
          style: 'none',
          startCap: '',
          endCap: '',
          autoAlign: false,
          continueThemeAcrossLines: false,
        },
      }),
      makeStatus({ terminal: { width: 10, colorLevel: 3 } }),
    );
    expect(stripAnsiCodes(exactRight)).toBe('1234567890');
    expect(displayWidth(exactRight)).toBe(10);

    // 6. rawAnsi internal SGR reset re-applies Powerline pill background
    const rawResetLine: RenderedLine = {
      segments: [
        createWidgetSegment({
          id: 'r1',
          widgetType: 'custom-command',
          text: '\u001B[32mgreen\u001B[0m plain',
          rawAnsi: true,
          bg: '#313244',
        }),
      ],
    };
    const rawPill = renderAnsi(
      [rawResetLine],
      makeConfig('claude', {
        powerline: {
          enabled: true,
          style: 'none',
          startCap: '',
          endCap: '',
          autoAlign: false,
          continueThemeAcrossLines: false,
        },
      }),
      makeStatus({ terminal: { width: 80, colorLevel: 3 } }),
    );
    expect(rawPill).toContain('\u001B[0m\u001B[48;2;49;50;68m plain');
  });

  it('closes open OSC 8 links before ellipsis in truncateAnsi and pads CJK odd-width truncation in fitToWidth', () => {
    const linked =
      '\u001B[36m\u001B]8;;https://example.com\u0007hello-world\u001B]8;;\u0007\u001B[0m';
    const trunc = truncateAnsi(linked, 6);
    expect(stripAnsiCodes(trunc)).toBe('hello…');
    // OSC 8 close must appear BEFORE the ellipsis so the ellipsis isn't clickable
    expect(trunc.indexOf('\u001B]8;;\u0007')).toBeLessThan(trunc.indexOf('…'));
    expect(trunc.endsWith('\u001B[0m')).toBe(true);

    // fitToWidth with pad: true pads the remaining 1 col after wide CJK truncation
    const fitted = fitToWidth('中文测试', 4, { pad: true });
    expect(fitted).toBe('中… ');
    expect(displayWidth(fitted)).toBe(4);
  });
});

describe('Width utilities, OSC 8 stripping, live TTY probing & Claude chrome margin', () => {
  it('strips OSC 8 hyperlinks while preserving all SGR colors', () => {
    const coloredLink =
      '\u001B[38;2;56;189;248m\u001B]8;;vscode://file/Users/dev/app\u0007📂 app\u001B]8;;\u0007\u001B[0m';
    const stripped = stripOsc8Codes(coloredLink);
    expect(stripped).toBe('\u001B[38;2;56;189;248m📂 app\u001B[0m');
    expect(stripped).not.toContain('\u001B]8;;');

    // Also handles ST (\x1b\\) terminator and optional OSC 8 params
    const stLink = '\u001B]8;id=1;https://example.com\u001B\\link\u001B]8;;\u001B\\';
    expect(stripOsc8Codes(stLink)).toBe('link');
  });

  it('parses stty size and ps ppid/tty output safely', () => {
    expect(parseSttySizeOutput('48 160\n')).toBe(160);
    expect(parseSttySizeOutput('  35   128  ')).toBe(128);
    expect(parseSttySizeOutput('0 0\n')).toBeUndefined();
    expect(parseSttySizeOutput('invalid')).toBeUndefined();
    expect(parseSttySizeOutput('')).toBeUndefined();

    expect(parsePsPpidTtyOutput('  5290 ttys016\n')).toEqual({ ppid: 5290, tty: 'ttys016' });
    expect(parsePsPpidTtyOutput(' 1234 pts/0 ')).toEqual({ ppid: 1234, tty: 'pts/0' });
    expect(parsePsPpidTtyOutput('  999 ??\n')).toEqual({ ppid: 999 });
    expect(parsePsPpidTtyOutput('  999 ?\n')).toEqual({ ppid: 999 });
    expect(parsePsPpidTtyOutput('  999 ../etc/passwd\n')).toEqual({ ppid: 999 });
  });

  it('probes tmux pane first, then controlling TTY, then walks parent processes with OS-appropriate stty flag', () => {
    // 0. Active tmux pane width wins before controlling TTY
    expect(
      probeLiveTerminalWidth({
        platform: 'darwin',
        probeTmuxPane: () => 168,
        probeControllingTty: () => {
          throw new Error('should not be called when tmux width succeeds');
        },
      }),
    ).toBe(168);

    // 1. Direct controlling TTY wins when not in tmux
    expect(
      probeLiveTerminalWidth({
        platform: 'darwin',
        probeTmuxPane: () => undefined,
        probeControllingTty: () => 144,
        readParentProcess: () => {
          throw new Error('should not be called');
        },
      }),
    ).toBe(144);

    // 2. Falls back to multi-hop parent TTY walk on macOS (-f)
    const calls: string[] = [];
    const macCols = probeLiveTerminalWidth({
      platform: 'darwin',
      startPpid: 500,
      probeTmuxPane: () => undefined,
      probeControllingTty: () => undefined,
      readParentProcess: (pid) => {
        if (pid === 500) return '400 ??\n';
        if (pid === 400) return '300 ttys004\n';
        return undefined;
      },
      readSttySize: (devPath, flag) => {
        calls.push(`${flag} ${devPath}`);
        return '42 132\n';
      },
    });
    expect(macCols).toBe(132);
    expect(calls).toEqual(['-f /dev/ttys004']);

    // 3. Uses -F on Linux and ignores zero-column stty results
    const linuxCalls: string[] = [];
    const linuxCols = probeLiveTerminalWidth({
      platform: 'linux',
      startPpid: 800,
      probeTmuxPane: () => undefined,
      probeControllingTty: () => undefined,
      readParentProcess: (pid) => {
        if (pid === 800) return '700 pts/0\n';
        if (pid === 700) return '600 pts/1\n';
        return undefined;
      },
      readSttySize: (devPath, flag) => {
        linuxCalls.push(`${flag} ${devPath}`);
        return devPath === '/dev/pts/0' ? '0 0\n' : '40 116\n';
      },
    });
    expect(linuxCols).toBe(116);
    expect(linuxCalls).toEqual(['-F /dev/pts/0', '-F /dev/pts/1']);

    // 4. Returns undefined cleanly on win32 or headless CI
    expect(probeLiveTerminalWidth({ platform: 'win32' })).toBeUndefined();
    expect(
      probeLiveTerminalWidth({
        platform: 'darwin',
        startPpid: 200,
        probeTmuxPane: () => undefined,
        probeControllingTty: () => undefined,
        readParentProcess: () => '1 ??\n',
      }),
    ).toBeUndefined();

    // 4b. The synchronous ancestor walk stops once its total time budget is spent
    let fakeNow = 0;
    const budgetCalls: Array<{ pid: number; timeoutMs: number }> = [];
    expect(
      probeLiveTerminalWidth({
        platform: 'darwin',
        startPpid: 900,
        maxHops: 5,
        totalBudgetMs: 400,
        clock: () => fakeNow,
        probeTmuxPane: () => undefined,
        probeControllingTty: () => undefined,
        readParentProcess: (pid, timeoutMs) => {
          budgetCalls.push({ pid, timeoutMs });
          fakeNow += 250; // every `ps` call is slow
          return `${pid - 1} ??\n`;
        },
      }),
    ).toBeUndefined();
    expect(budgetCalls).toEqual([
      { pid: 900, timeoutMs: 250 },
      { pid: 899, timeoutMs: 150 },
    ]);

    // 5. getTerminalWidth honors custom env COLUMNS without probing host TTY
    expect(getTerminalWidth(120, { COLUMNS: '96' })).toBe(96);
    expect(getTerminalWidth(120, {})).toBe(120);
  });

  it('applies 5-column Claude footer chrome margin on auto-detected width while keeping explicit width exact', () => {
    expect(applyClaudeChromeMargin(120)).toBe(115);
    expect(applyClaudeChromeMargin(100)).toBe(95);
    expect(applyClaudeChromeMargin(44)).toBe(40); // safe floor 40
    expect(applyClaudeChromeMargin(30)).toBe(40);

    // Explicit options.terminalWidth is preserved verbatim
    const explicit = claudeAdapter.parse(
      { model: { display_name: 'Opus' } },
      { terminalWidth: 100 },
    );
    expect(explicit.terminal.width).toBe(100);

    // Auto-detected width via COLUMNS deducts Claude footer chrome margin
    // (isolate ambient tmux/Claude env vars so this test is deterministic inside narrow panes or Claude Code)
    const prevEnv = {
      COLUMNS: process.env.COLUMNS,
      TMUX: process.env.TMUX,
      TMUX_PANE: process.env.TMUX_PANE,
      CLAUDECODE: process.env.CLAUDECODE,
      CLAUDE_CODE_CHILD_SESSION: process.env.CLAUDE_CODE_CHILD_SESSION,
    };
    try {
      delete process.env.TMUX;
      delete process.env.TMUX_PANE;
      delete process.env.CLAUDECODE;
      delete process.env.CLAUDE_CODE_CHILD_SESSION;
      process.env.COLUMNS = '108';
      const auto = claudeAdapter.parse({ model: { display_name: 'Opus' } });
      expect(auto.terminal.width).toBe(103);
    } finally {
      for (const [key, val] of Object.entries(prevEnv)) {
        if (val === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = val;
        }
      }
    }
  });

  it('renders AGY symmetric 2-column left/right horizontal margins across flex, multi-line autoAlign, and NO_COLOR', () => {
    const agyStatus = agyAdapter.parse(
      { cwd: '/repo', terminal_width: 120 },
      { env: {}, colorLevel: 3 },
    );
    expect(agyStatus.terminal.width).toBe(116);
    expect(agyStatus.terminal.insetLeft).toBe(2);

    const flexLine: RenderedLine = {
      segments: [
        createWidgetSegment({ id: '1', widgetType: 'model', text: 'Gemini 4 Neon' }),
        createFlexSegment('f1'),
        createWidgetSegment({ id: '2', widgetType: 'cwd', text: 'repo' }),
        createFlexSegment('f2'),
        createWidgetSegment({ id: '3', widgetType: 'rate-limit-5h', text: '5h 1%' }),
      ],
    };

    const colored = renderAnsi([flexLine], makeConfig('agy'), agyStatus);
    // Starts with SGR reset + 2 transparent spaces so Go `strings.TrimSpace` never strips the left inset
    expect(colored.startsWith('\u001B[0m  ')).toBe(true);
    expect(colored.trim().startsWith('\u001B[0m  ')).toBe(true);
    expect(stripAnsiCodes(colored).startsWith('  ')).toBe(true);
    // Total visible width is 2 (left) + 116 (inner) = 118, leaving 2 columns on the right of a 120-col pane
    expect(displayWidth(colored)).toBe(118);

    // Multi-line autoAlign applies the same leading inset to every rendered line without exceeding 118 cols
    const secondLine: RenderedLine = {
      segments: [createWidgetSegment({ id: '4', widgetType: 'git-branch', text: 'main' })],
    };
    const multi = renderAnsi(
      [flexLine, secondLine],
      makeConfig('agy', {
        powerline: {
          enabled: true,
          style: 'arrow',
          startCap: '\uE0B2',
          endCap: '\uE0B0',
          autoAlign: true,
          continueThemeAcrossLines: false,
        },
      }),
      agyStatus,
    );
    const multiLines = multi.split('\n');
    expect(multiLines).toHaveLength(2);
    for (const line of multiLines) {
      expect(line.startsWith('\u001B[0m  ')).toBe(true);
      expect(displayWidth(line)).toBeLessThanOrEqual(118);
    }

    // colorLevel === 0 (NO_COLOR) uses plain spaces with zero ANSI escape sequences
    const noColorStatus = agyAdapter.parse(
      { cwd: '/repo', terminal_width: 120 },
      { env: {}, colorLevel: 0 },
    );
    const plainAnsi = renderAnsi(
      [flexLine],
      makeConfig('agy', { colorLevel: 'none' }),
      noColorStatus,
    );
    expect(plainAnsi).not.toContain('\u001B');
    expect(plainAnsi.startsWith('  ')).toBe(true);
    expect(displayWidth(plainAnsi)).toBe(118);
  });
});

describe('renderPlain & renderJsonDebug', () => {
  it('renders clean ANSI-free text and structured JSON debug output', () => {
    const lines: RenderedLine[] = [
      {
        segments: [
          createWidgetSegment({
            id: '1',
            widgetType: 'harness',
            text: '\u001B[32mCLAUDE\u001B[0m',
            rawAnsi: true,
          }),
          createSeparatorSegment('s', ' • '),
          createWidgetSegment({ id: '2', widgetType: 'model', text: 'Opus', mergeWithNext: true }),
          createWidgetSegment({ id: '3', widgetType: 'context-percentage', text: '42%' }),
          createFlexSegment('f'),
          createWidgetSegment({ id: '4', widgetType: 'session-cost', text: '$0.18' }),
        ],
      },
    ];

    const plain = renderPlain(lines);
    expect(plain).toBe('CLAUDE • Opus 42%  $0.18');
    expect(plain).not.toContain('\u001B');

    const jsonText = renderJsonDebug(lines, makeStatus());
    const parsed = JSON.parse(jsonText) as {
      harness: { id: string };
      lines: RenderedLine[];
      plain: string;
    };
    expect(parsed.harness.id).toBe('claude');
    expect(parsed.lines).toHaveLength(1);
    expect(parsed.plain).toBe('CLAUDE • Opus 42%  $0.18');
  });

  it('sanitizes ANSI escapes and C0/C1 control chars in renderAnsi, sanitizeSgrOnly, and wrapOsc8', () => {
    expect(sanitizeTerminalText('main\u001B]52;c;AAAA\u0007\u009B31m\r\n')).toBe('main');
    expect(
      sanitizeSgrOnly(
        '\u001B]0;evil-title\u0007\u001B[2J\u001B[38;2;10;20;30mhello\u009Cworld\u001B[0m',
      ),
    ).toBe('\u001B[38;2;10;20;30mhelloworld\u001B[0m');

    // wrapOsc8 strips C1 controls (e.g. 0x9C 8-bit ST) in addition to C0
    const osc = wrapOsc8('pr', 'https://github.com/org/repo\u009Cinjected\u0007');
    expect(osc).not.toContain('\u009C');
    expect(osc).toBe('\u001B]8;;https://github.com/org/repoinjected\u0007pr\u001B]8;;\u0007');

    // Non-rawAnsi segment text has embedded escapes stripped before ANSI rendering
    const untrustedLine: RenderedLine = {
      segments: [
        createWidgetSegment({
          id: '1',
          widgetType: 'git-branch',
          text: 'feat/\u001B]52;c;ZGF0YQ==\u0007safe\u009B2J',
        }),
        createWidgetSegment({
          id: '2',
          widgetType: 'custom-command',
          text: '\u001B]0;bad\u0007\u001B[32mok\u001B[0m',
          rawAnsi: true,
        }),
      ],
    };
    const rendered = renderAnsi(
      [untrustedLine],
      makeConfig('claude', {
        powerline: {
          enabled: false,
          style: 'none',
          startCap: '',
          endCap: '',
          autoAlign: false,
          continueThemeAcrossLines: false,
        },
      }),
      makeStatus(),
    );
    expect(rendered).not.toContain('\u001B]52;');
    expect(rendered).not.toContain('\u001B]0;');
    expect(rendered).not.toContain('\u009B');
    expect(rendered).toContain('\u001B[32mok\u001B[0m');
    expect(stripAnsiCodes(rendered)).toContain('feat/safe');
  });
});

describe('Phase 3 ANSI upgrades: OKLab gradients, dim:parens, paddingSide, separator inheritance, autoAlign exclusion, config warning', () => {
  const noPowerline = {
    enabled: false,
    style: 'none' as const,
    startCap: '',
    endCap: '',
    autoAlign: false,
    continueThemeAcrossLines: false,
  };

  function extractTruecolorFgMap(ansi: string): Array<{ char: string; fg: string | null }> {
    const tokenRegex = /(\u001B\[[0-9;]*m)/g;
    const out: Array<{ char: string; fg: string | null }> = [];
    let currentFg: string | null = null;
    let lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = tokenRegex.exec(ansi)) !== null) {
      if (match.index > lastIndex) {
        for (const ch of ansi.slice(lastIndex, match.index)) {
          out.push({ char: ch, fg: currentFg });
        }
      }
      const seq = match[1];
      if (seq === '\u001B[0m') {
        currentFg = null;
      } else if (/^\u001B\[38;2;\d+;\d+;\d+m$/.test(seq)) {
        currentFg = seq;
      }
      lastIndex = match.index + seq.length;
    }
    if (lastIndex < ansi.length) {
      for (const ch of ansi.slice(lastIndex)) {
        out.push({ char: ch, fg: currentFg });
      }
    }
    return out;
  }

  it('renders per-widget OKLab gradients across color levels 0/1/2/3 and preserves Powerline pill contrast', () => {
    const line: RenderedLine = {
      segments: [
        createWidgetSegment({
          id: '1',
          widgetType: 'model',
          text: 'Opus 5.5',
          fg: 'gradient:ff0000-0000ff',
          priority: 90,
        }),
        createWidgetSegment({
          id: '2',
          widgetType: 'cwd',
          text: '~/repo',
          fg: 'gradient:aurora',
          priority: 80,
        }),
      ],
    };

    const plCfg = makeConfig('claude', {
      flexMode: 'full',
      powerline: {
        enabled: true,
        style: 'arrow',
        startCap: '\uE0B2',
        endCap: '\uE0B0',
        autoAlign: false,
        continueThemeAcrossLines: false,
      },
    });

    // Level 3 (truecolor): per-grapheme OKLab fg codes with preserved Powerline pill bg & caps
    const lvl3 = renderAnsi([line], plCfg, makeStatus({ terminal: { width: 80, colorLevel: 3 } }));
    expect(stripAnsiCodes(lvl3)).toBe('\uE0B2 Opus 5.5 \uE0B0 ~/repo \uE0B0');
    // Pill 0 bg (#313244 -> 49,50,68) and Pill 1 bg (#45475a -> 69,71,90) remain intact
    expect(lvl3).toContain('\u001B[48;2;49;50;68m');
    expect(lvl3).toContain('\u001B[48;2;69;71;90m');
    // Start cap uses Pill 0 bg as fg, NOT gradient fg
    expect(lvl3.startsWith('\u001B[38;2;49;50;68m\uE0B2\u001B[0m')).toBe(true);
    // Gradient endpoints on Pill 0 ('O' -> #ff0000, final '5' -> #0000ff)
    const fgMap = extractTruecolorFgMap(lvl3);
    const oChar = fgMap.find((e) => e.char === 'O');
    const lastFive = [...fgMap].reverse().find((e) => e.char === '5');
    expect(oChar?.fg).toBe('\u001B[38;2;255;0;0m');
    expect(lastFive?.fg).toBe('\u001B[38;2;0;0;255m');
    // Every SGR escape sequence stays <= 19 chars (Ink 5 safe)
    for (const seq of lvl3.match(/\u001B\[[0-9;]*m/g) ?? []) {
      expect(seq.length).toBeLessThanOrEqual(19);
    }

    // Level 2 (256-color)
    const lvl2 = renderAnsi(
      [line],
      { ...plCfg, colorLevel: '256' },
      makeStatus({ terminal: { width: 80, colorLevel: 2 } }),
    );
    expect(lvl2).toContain('\u001B[38;5;');
    expect(lvl2).not.toContain('\u001B[38;2;');
    expect(stripAnsiCodes(lvl2)).toBe('\uE0B2 Opus 5.5 \uE0B0 ~/repo \uE0B0');

    // Level 1 (16-color graceful degradation: single ANSI-16 fg code, no 256/truecolor;
    // colliding dark surface bgs degrade transition to thin divider `\uE0B1` for contrast)
    const lvl1 = renderAnsi(
      [line],
      { ...plCfg, colorLevel: '16' },
      makeStatus({ terminal: { width: 80, colorLevel: 1 } }),
    );
    expect(lvl1).not.toContain('\u001B[38;2;');
    expect(lvl1).not.toContain('\u001B[38;5;');
    expect(lvl1).toMatch(/\u001B\[(3\d|9\d)m/);
    expect(stripAnsiCodes(lvl1)).toBe('\uE0B2 Opus 5.5 \uE0B1 ~/repo \uE0B0');

    // Level 0 (none): plain text without any ANSI codes or Powerline glyphs
    const lvl0 = renderAnsi(
      [line],
      { ...plCfg, colorLevel: 'none', defaultSeparator: ' │ ' },
      makeStatus({ terminal: { width: 80, colorLevel: 0 } }),
    );
    expect(lvl0).not.toContain('\u001B');
    expect(lvl0).toBe('Opus 5.5 │ ~/repo');
  });

  it('paints whole-line globalFg OKLab gradient continuously across columns while protecting badges, rawAnsi, and runsColored', () => {
    const line: RenderedLine = {
      segments: [
        createWidgetSegment({
          id: 'badge',
          widgetType: 'harness',
          text: '✻ CLAUDE',
          fg: '#181825',
          bg: '#fab387',
          bold: true,
          priority: 95,
        }),
        createWidgetSegment({
          id: 'left',
          widgetType: 'model',
          text: 'ALPHA',
          fg: 'widgets.model',
          priority: 90,
        }),
        createWidgetSegment({
          id: 'raw',
          widgetType: 'custom-command',
          text: '\u001B[32mRAW\u001B[0m',
          rawAnsi: true,
          priority: 85,
        }),
        createWidgetSegment({
          id: 'runs',
          widgetType: 'effort',
          text: '[\u001B[33mhigh\u001B[0m]',
          fg: '#cdd6f4',
          runsColored: true,
          priority: 82,
        }),
        createFlexSegment('f1'),
        createWidgetSegment({
          id: 'right',
          widgetType: 'session-cost',
          text: 'OMEGA',
          fg: 'widgets.cost',
          priority: 75,
        }),
      ],
    };

    const cfg = makeConfig('claude', {
      flexMode: 'full',
      globalFg: 'gradient:ff0000-0000ff',
      powerline: {
        enabled: true,
        style: 'arrow',
        startCap: '\uE0B2',
        endCap: '\uE0B0',
        autoAlign: false,
        continueThemeAcrossLines: false,
      },
    });

    const out = renderAnsi([line], cfg, makeStatus({ terminal: { width: 80, colorLevel: 3 } }));
    expect(displayWidth(out)).toBe(80);
    const plain = stripAnsiCodes(out);
    expect(plain).toContain('✻ CLAUDE');
    expect(plain).toContain('ALPHA');
    expect(plain).toContain('RAW');
    expect(plain).toContain('[high]');
    expect(plain).toContain('OMEGA');

    // Badge keeps its high-contrast dark fg (#181825 -> 24,24,37) on #fab387 (250,179,135)
    expect(out).toContain('\u001B[38;2;24;24;37m\u001B[48;2;250;179;135m✻ CLAUDE\u001B[0m');
    // rawAnsi and runsColored keep their original SGR codes without gradient overwrite
    expect(out).toContain('\u001B[32mRAW\u001B[0m');
    expect(out).toContain('\u001B[33mhigh\u001B[0m');

    // Whole-line continuous sweep: first non-badge widget 'A' starts at pure red (#ff0000),
    // last non-badge widget trailing 'A' ends at pure blue (#0000ff), and 'ALPHA' does NOT
    // reach pure blue by itself (proving column-range continuity across the entire line!).
    const fgMap = extractTruecolorFgMap(out);
    const alphaStart = fgMap.findIndex(
      (_, idx) =>
        fgMap
          .slice(idx, idx + 5)
          .map((x) => x.char)
          .join('') === 'ALPHA',
    );
    const omegaStart = fgMap.findIndex(
      (_, idx) =>
        fgMap
          .slice(idx, idx + 5)
          .map((x) => x.char)
          .join('') === 'OMEGA',
    );
    expect(alphaStart).toBeGreaterThan(-1);
    expect(omegaStart).toBeGreaterThan(alphaStart);
    expect(fgMap[alphaStart].fg).toBe('\u001B[38;2;255;0;0m');
    expect(fgMap[alphaStart + 4].fg).not.toBe('\u001B[38;2;0;0;255m');
    expect(fgMap[omegaStart].fg).not.toBe('\u001B[38;2;255;0;0m');
    expect(fgMap[omegaStart + 4].fg).toBe('\u001B[38;2;0;0;255m');

    // Explicit distinct per-widget gradient overrides whole-line globalFg gradient
    const overrideLine: RenderedLine = {
      segments: [
        createWidgetSegment({
          id: 'a',
          widgetType: 'model',
          text: 'LEFT',
          fg: 'gradient:00ff00-00ff00',
        }),
        createWidgetSegment({
          id: 'b',
          widgetType: 'cwd',
          text: 'RIGHT',
        }),
      ],
    };
    const overrideOut = renderAnsi(
      [overrideLine],
      makeConfig('claude', { globalFg: 'gradient:ff0000-0000ff', powerline: noPowerline }),
      makeStatus({ terminal: { width: 80, colorLevel: 3 } }),
    );
    expect(overrideOut).toContain('\u001B[38;2;0;255;0m');
    expect(overrideOut).toContain('\u001B[38;2;255;0;0m');

    // Grok 1024-char cap still holds with whole-line truecolor gradient on many widgets
    const grokHeavy: RenderedLine = {
      segments: Array.from({ length: 25 }, (_, i) =>
        createWidgetSegment({
          id: `g-${i}`,
          widgetType: 'custom-text',
          text: `Widget${i}`,
          priority: 100 - i,
        }),
      ),
    };
    const grokOut = renderAnsi(
      [grokHeavy],
      makeConfig('grok', {
        flexMode: 'full',
        truncateMode: 'none',
        globalFg: 'gradient:rainbow',
      }),
      makeStatus({
        harness: { id: 'grok', displayName: 'Grok' },
        terminal: { width: 300, colorLevel: 3 },
      }),
    );
    expect(grokOut.length).toBeLessThanOrEqual(1024);
  });

  it("supports dim: 'parens' with and without bold, nested/multiple/unmatched parens, and gradients", () => {
    expect(splitParensRuns('Opus (high) ok')).toEqual([
      { text: 'Opus ', inParens: false },
      { text: '(high)', inParens: true },
      { text: ' ok', inParens: false },
    ]);
    expect(splitParensRuns('foo (a (b) c) (d)')).toEqual([
      { text: 'foo ', inParens: false },
      { text: '(a (b) c)', inParens: true },
      { text: ' ', inParens: false },
      { text: '(d)', inParens: true },
    ]);
    expect(splitParensRuns('unclosed (paren')).toEqual([
      { text: 'unclosed (paren', inParens: false },
    ]);

    // 1. Non-bold segment: dims ONLY (...) with \x1b[2m...\x1b[22m
    const normalLine: RenderedLine = {
      segments: [
        createWidgetSegment({
          id: '1',
          widgetType: 'model',
          text: 'Opus 5.5 (high) tail',
          fg: '#cdd6f4',
          dim: 'parens',
        }),
      ],
    };
    const normalOut = renderAnsi(
      [normalLine],
      makeConfig('claude', { powerline: noPowerline }),
      makeStatus(),
    );
    expect(normalOut).toBe(
      '\u001B[38;2;205;214;244mOpus 5.5 \u001B[2m(high)\u001B[22m tail\u001B[0m',
    );
    expect(stripAnsiCodes(normalOut)).toBe('Opus 5.5 (high) tail');

    // 2. Bold segment: re-asserts bold via \x1b[22;1m after closing dim
    const boldLine: RenderedLine = {
      segments: [
        createWidgetSegment({
          id: '1',
          widgetType: 'model',
          text: 'Opus 5.5 (high) tail',
          fg: '#cdd6f4',
          bold: true,
          dim: 'parens',
        }),
      ],
    };
    const boldOut = renderAnsi(
      [boldLine],
      makeConfig('claude', { powerline: noPowerline }),
      makeStatus(),
    );
    expect(boldOut).toBe(
      '\u001B[1m\u001B[38;2;205;214;244mOpus 5.5 \u001B[2m(high)\u001B[22;1m tail\u001B[0m',
    );

    // 3. globalBold: true triggers \x1b[22;1m unless segment explicitly opts out with bold: false
    const globalBoldOut = renderAnsi(
      [normalLine],
      makeConfig('claude', { globalBold: true, powerline: noPowerline }),
      makeStatus(),
    );
    expect(globalBoldOut).toContain('\u001B[2m(high)\u001B[22;1m');

    const boldOptOutLine: RenderedLine = {
      segments: [
        createWidgetSegment({
          id: '1',
          widgetType: 'model',
          text: 'Opus (high)',
          fg: '#cdd6f4',
          bold: false,
          dim: 'parens',
        }),
      ],
    };
    const optOut = renderAnsi(
      [boldOptOutLine],
      makeConfig('claude', { globalBold: true, powerline: noPowerline }),
      makeStatus(),
    );
    expect(optOut).toContain('\u001B[2m(high)\u001B[22m');
    expect(optOut).not.toContain('\u001B[22;1m');

    // 4. Multiple paren groups & no-paren text & unmatched parens & colorLevel 0
    const multiOut = colorizeAnsi('5h 48% (2h15m) / 7d 24% (3d4h)', {
      fg: '#cdd6f4',
      dim: 'parens',
      colorLevel: 3,
    });
    expect(multiOut).toContain('\u001B[2m(2h15m)\u001B[22m');
    expect(multiOut).toContain('\u001B[2m(3d4h)\u001B[22m');

    const noParenOut = colorizeAnsi('Opus 5.5', { fg: '#cdd6f4', dim: 'parens', colorLevel: 3 });
    expect(noParenOut).not.toContain('\u001B[2m');

    const bareParenOut = colorizeAnsi('a (b) c', { dim: 'parens', colorLevel: 3 });
    expect(bareParenOut).toBe('a \u001B[2m(b)\u001B[22m c');

    const level0Out = colorizeAnsi('Opus (high)', {
      fg: '#cdd6f4',
      bold: true,
      dim: 'parens',
      colorLevel: 0,
    });
    expect(level0Out).toBe('Opus (high)');

    // 5. Combined with OKLab gradient + bold
    const gradParenOut = colorizeAnsi('Opus (hi) x', {
      fg: 'gradient:ff0000-0000ff',
      bold: true,
      dim: 'parens',
      colorLevel: 3,
    });
    expect(stripAnsiCodes(gradParenOut)).toBe('Opus (hi) x');
    expect(gradParenOut).toContain('\u001B[2m');
    expect(gradParenOut).toContain('\u001B[22;1m');
    expect(gradParenOut).toContain('\u001B[38;2;255;0;0m');
    expect(gradParenOut).toContain('\u001B[38;2;0;0;255m');
  });

  it('supports defaultPaddingSide (both, left, right) in Powerline and explicit-bg plain ANSI modes', () => {
    const plLine: RenderedLine = {
      segments: [
        createWidgetSegment({ id: '1', widgetType: 'model', text: 'Opus' }),
        createWidgetSegment({ id: '2', widgetType: 'session-cost', text: '$0.10' }),
      ],
    };
    const plBase = {
      enabled: true,
      style: 'arrow' as const,
      startCap: '\uE0B2',
      endCap: '\uE0B0',
      autoAlign: false,
      continueThemeAcrossLines: false,
    };

    const bothPl = renderAnsi(
      [plLine],
      makeConfig('claude', { defaultPadding: ' ', defaultPaddingSide: 'both', powerline: plBase }),
      makeStatus(),
    );
    const leftPl = renderAnsi(
      [plLine],
      makeConfig('claude', { defaultPadding: ' ', defaultPaddingSide: 'left', powerline: plBase }),
      makeStatus(),
    );
    const rightPl = renderAnsi(
      [plLine],
      makeConfig('claude', { defaultPadding: ' ', defaultPaddingSide: 'right', powerline: plBase }),
      makeStatus(),
    );
    expect(stripAnsiCodes(bothPl)).toBe('\uE0B2 Opus \uE0B0 $0.10 \uE0B0');
    expect(stripAnsiCodes(leftPl)).toBe('\uE0B2 Opus\uE0B0 $0.10\uE0B0');
    expect(stripAnsiCodes(rightPl)).toBe('\uE0B2Opus \uE0B0$0.10 \uE0B0');

    // Plain ANSI mode with explicit bg badge
    const badgeLine: RenderedLine = {
      segments: [
        createWidgetSegment({
          id: '1',
          widgetType: 'harness',
          text: 'CLAUDE',
          fg: '#1e1e2e',
          bg: '#fab387',
        }),
      ],
    };
    const plainBoth = renderAnsi(
      [badgeLine],
      makeConfig('claude', {
        defaultPadding: ' ',
        defaultPaddingSide: 'both',
        powerline: noPowerline,
      }),
      makeStatus(),
    );
    const plainLeft = renderAnsi(
      [badgeLine],
      makeConfig('claude', {
        defaultPadding: ' ',
        defaultPaddingSide: 'left',
        powerline: noPowerline,
      }),
      makeStatus(),
    );
    const plainRight = renderAnsi(
      [badgeLine],
      makeConfig('claude', {
        defaultPadding: ' ',
        defaultPaddingSide: 'right',
        powerline: noPowerline,
      }),
      makeStatus(),
    );
    expect(stripAnsiCodes(plainBoth)).toBe(' CLAUDE ');
    expect(stripAnsiCodes(plainLeft)).toBe(' CLAUDE');
    expect(stripAnsiCodes(plainRight)).toBe('CLAUDE ');
  });

  it('inherits preceding visible widget fg/bg onto default and unstyled manual separators when inheritSeparatorColors is true', () => {
    const line: RenderedLine = {
      segments: [
        createWidgetSegment({
          id: 'w1',
          widgetType: 'model',
          text: 'Opus',
          fg: '#ff5500',
          bg: '#223344',
        }),
        // Invisible empty widget between w1 and default separator should be ignored
        createWidgetSegment({
          id: 'empty',
          widgetType: 'custom-text',
          text: '',
          fg: '#0000ff',
        }),
        createWidgetSegment({
          id: 'w2',
          widgetType: 'cwd',
          text: '~/app',
          fg: '#00aa55',
        }),
        // Manual separator without explicit fg/bg -> should inherit w2 (#00aa55)
        createSeparatorSegment('s-auto', ' • '),
        createWidgetSegment({
          id: 'w3',
          widgetType: 'git-branch',
          text: 'main',
          fg: '#aa44ff',
        }),
        // Manual separator WITH explicit fg -> must keep #ffff00
        createSeparatorSegment('s-explicit', ' / ', { fg: '#ffff00' }),
        createWidgetSegment({
          id: 'w4',
          widgetType: 'session-cost',
          text: '$0.10',
          fg: '#88ccff',
        }),
      ],
    };

    const inherited = renderAnsi(
      [line],
      makeConfig('claude', {
        defaultSeparator: ' │ ',
        inheritSeparatorColors: true,
        powerline: noPowerline,
      }),
      makeStatus(),
    );
    expect(stripAnsiCodes(inherited)).toBe(' Opus  │ ~/app • main / $0.10');
    // Default separator after w1 inherits w1's fg (#ff5500 -> 255,85,0) AND bg (#223344 -> 34,51,68)
    expect(inherited).toContain('\u001B[38;2;255;85;0m\u001B[48;2;34;51;68m │ \u001B[0m');
    // Manual separator without fg/bg after w2 inherits w2's fg (#00aa55 -> 0,170,85) with no bg
    expect(inherited).toContain('\u001B[38;2;0;170;85m • \u001B[0m');
    // Manual separator with explicit fg keeps #ffff00 (255,255,0)
    expect(inherited).toContain('\u001B[38;2;255;255;0m / \u001B[0m');

    // When disabled (default), separators use theme.separator (#6c7086 -> 108,112,134)
    const normal = renderAnsi(
      [line],
      makeConfig('claude', {
        defaultSeparator: ' │ ',
        inheritSeparatorColors: false,
        powerline: noPowerline,
      }),
      makeStatus(),
    );
    expect(normal).toContain('\u001B[38;2;108;112;134m │ \u001B[0m');
    expect(normal).toContain('\u001B[38;2;108;112;134m • \u001B[0m');

    // Inheriting from a per-widget gradient segment samples its trailing stop color cleanly
    const gradSepLine: RenderedLine = {
      segments: [
        createWidgetSegment({
          id: 'g1',
          widgetType: 'model',
          text: 'Grad',
          fg: 'gradient:ff0000-00ff00',
        }),
        createWidgetSegment({ id: 'g2', widgetType: 'cwd', text: 'Next', fg: '#ffffff' }),
      ],
    };
    const gradSepOut = renderAnsi(
      [gradSepLine],
      makeConfig('claude', {
        defaultSeparator: ' │ ',
        inheritSeparatorColors: true,
        powerline: noPowerline,
      }),
      makeStatus(),
    );
    const trailingHex = sampleGradientStopColor('gradient:ff0000-00ff00', 1);
    expect(trailingHex).toBe('#00ff00');
    expect(gradSepOut).toContain('\u001B[38;2;0;255;0m │ \u001B[0m');
  });

  it('aligns multiple Powerline columns across lines and respects excludeFromAutoAlign for that pill and all trailing pills on the line', () => {
    const lines: RenderedLine[] = [
      {
        segments: [
          createWidgetSegment({ id: '0a', widgetType: 'harness', text: 'A' }),
          createWidgetSegment({ id: '0b', widgetType: 'model', text: 'BBBBBB' }),
          createWidgetSegment({ id: '0c', widgetType: 'cwd', text: 'CC' }),
        ],
      },
      {
        segments: [
          createWidgetSegment({ id: '1a', widgetType: 'harness', text: 'AAAA' }),
          createWidgetSegment({
            id: '1b',
            widgetType: 'git-branch',
            text: 'X',
            excludeFromAutoAlign: true,
          }),
          createWidgetSegment({ id: '1c', widgetType: 'custom-text', text: 'LONGTAIL1234' }),
        ],
      },
      {
        segments: [
          createWidgetSegment({ id: '2a', widgetType: 'harness', text: 'AA' }),
          createWidgetSegment({ id: '2b', widgetType: 'model', text: 'BBB' }),
          createWidgetSegment({ id: '2c', widgetType: 'cwd', text: 'CCCC' }),
        ],
      },
    ];

    const out = renderAnsi(
      lines,
      makeConfig('claude', {
        flexMode: 'full',
        powerline: {
          enabled: true,
          style: 'arrow',
          startCap: '',
          endCap: '\uE0B0',
          autoAlign: true,
          continueThemeAcrossLines: false,
        },
      }),
      makeStatus({ terminal: { width: 100, colorLevel: 3 } }),
    );
    const plainLines = out.split('\n').map((l) => stripAnsiCodes(l));
    expect(plainLines).toHaveLength(3);

    // Column 0 aligns across ALL 3 lines (max width = 4 -> 'AAAA'):
    // first arrow  sits at the exact same column index on lines 0, 1, and 2!
    const col0ArrowPositions = plainLines.map((l) => l.indexOf('\uE0B0'));
    expect(col0ArrowPositions[0]).toBe(col0ArrowPositions[1]);
    expect(col0ArrowPositions[1]).toBe(col0ArrowPositions[2]);

    // Line 0 and Line 2 align Column 1 (width 6 -> 'BBBBBB') and Column 2 (width 4 -> 'CCCC')
    // WITHOUT being inflated by Line 1's excluded trailing pill ('LONGTAIL1234')!
    expect(plainLines[0].trimEnd()).toBe(' A    \uE0B0 BBBBBB \uE0B0 CC   \uE0B0');
    expect(plainLines[2].trimEnd()).toBe(' AA   \uE0B0 BBB    \uE0B0 CCCC \uE0B0');

    // Line 1: Column 0 aligns ('AAAA'), while excluded pill 1 ('X') AND trailing pill 2 ('LONGTAIL1234')
    // both keep their exact natural widths!
    expect(plainLines[1].trimEnd()).toBe(' AAAA \uE0B0 X \uE0B0 LONGTAIL1234 \uE0B0');
  });

  it('prepends high-visibility [! config error] warning badge safely and idempotently', () => {
    const baseLines: RenderedLine[] = [
      {
        segments: [
          createWidgetSegment({ id: 'm', widgetType: 'model', text: 'Opus 5.5', priority: 90 }),
          createWidgetSegment({ id: 'v', widgetType: 'version', text: 'v1.0.0', priority: 20 }),
        ],
      },
      {
        segments: [createWidgetSegment({ id: 'b', widgetType: 'git-branch', text: 'main' })],
      },
    ];

    // No-op when warnings are empty or undefined
    expect(prependConfigWarningSegment(baseLines, undefined)).toBe(baseLines);
    expect(prependConfigWarningSegment(baseLines, [])).toBe(baseLines);

    // Prepends onto line 0 without mutating original array
    const withWarn = prependConfigWarningSegment(baseLines, ['Invalid JSON at line 4']);
    expect(withWarn).not.toBe(baseLines);
    expect(baseLines[0].segments).toHaveLength(2);
    expect(withWarn[0].segments).toHaveLength(3);
    expect(withWarn[0].segments[0]).toMatchObject({
      id: CONFIG_WARNING_SEGMENT_ID,
      widgetType: 'config-warning',
      text: CONFIG_WARNING_BADGE_TEXT,
      bg: 'danger',
      bold: true,
      priority: 100,
    });
    expect(withWarn[1]).toBe(baseLines[1]);

    // Idempotent when called twice
    expect(prependConfigWarningSegment(withWarn, ['Duplicate'])).toBe(withWarn);

    // Works even on empty lines array
    const fromEmpty = prependConfigWarningSegment([], ['Corrupt settings']);
    expect(fromEmpty).toHaveLength(1);
    expect(fromEmpty[0].segments[0].text).toBe('[! config error]');

    // renderAnsi with configWarnings option: survives whole-line gradient & narrow truncation
    const rendered = renderAnsi(
      baseLines,
      makeConfig('claude', {
        flexMode: 'full',
        truncateMode: 'smart',
        globalFg: 'gradient:aurora',
      }),
      makeStatus({ terminal: { width: 32, colorLevel: 3 } }),
      { configWarnings: ['Malformed settings.json'] },
    );
    const renderedLines = rendered.split('\n');
    expect(stripAnsiCodes(renderedLines[0])).toContain('[! config error]');
    // Warning badge keeps its dark #1e1e2e (30,30,46) fg on danger bg (#f79db5 -> 247,157,181)
    expect(renderedLines[0]).toContain(
      '\u001B[1m\u001B[38;2;30;30;46m\u001B[48;2;247;157;181m[! config error]\u001B[0m',
    );
  });
});
