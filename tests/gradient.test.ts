import { describe, expect, it } from 'vitest';
import {
  GRADIENT_PALETTES,
  STATUSLINE_GRADIENT_PRESETS,
  STATUSLINE_GRADIENT_PRESET_NAMES,
  applyGradientAnsi,
  buildGradient2DSpans,
  buildGradientSpans,
  isGradientSpec,
  parseGradientSpec,
  parseHexColor,
  resolveGradientStops,
  rgbToHex,
  sampleGradientHex,
  sampleGradientOklabHex,
  sampleGradientStopColor,
} from '../src/render/gradient.js';
import { displayWidth, stripAnsiCodes } from '../src/render/width.js';
import * as tuiGradient from '../src/tui/style/gradient.js';

const EXPECTED_PRESETS = [
  'atlas',
  'cristal',
  'teen',
  'mind',
  'morning',
  'vice',
  'passion',
  'fruit',
  'instagram',
  'retro',
  'summer',
  'rainbow',
  'pastel',
  'aurora',
  'solar',
] as const;

function relativeLuminance(hex: string): number {
  const rgb = parseHexColor(hex);
  if (!rgb) {
    throw new Error(`Invalid hex color: ${hex}`);
  }
  const toLinear = (channel: number): number => {
    const s = channel / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * toLinear(rgb.r) + 0.7152 * toLinear(rgb.g) + 0.0722 * toLinear(rgb.b);
}

/**
 * Extract ordered (grapheme, active truecolor fg SGR) pairs from an ANSI string
 * emitted by `applyGradientAnsi(..., { colorLevel: 3 })`.
 */
function extractGraphemeFgMap(ansi: string): Array<{ char: string; fg: string | null }> {
  const tokenRegex = /(\u001B\[[0-9;]*m)/g;
  const segmenter = new Intl.Segmenter('en', { granularity: 'grapheme' });
  const out: Array<{ char: string; fg: string | null }> = [];
  let currentFg: string | null = null;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  const pushText = (chunk: string): void => {
    for (const { segment } of segmenter.segment(chunk)) {
      out.push({ char: segment, fg: currentFg });
    }
  };

  while ((match = tokenRegex.exec(ansi)) !== null) {
    if (match.index > lastIndex) {
      pushText(ansi.slice(lastIndex, match.index));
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
    pushText(ansi.slice(lastIndex));
  }

  return out;
}

describe('Shared OKLab gradient engine', () => {
  describe('TUI re-export compatibility', () => {
    it('re-exports every shared gradient symbol from src/tui/style/gradient.ts', () => {
      expect(tuiGradient.GRADIENT_PALETTES).toBe(GRADIENT_PALETTES);
      expect(tuiGradient.STATUSLINE_GRADIENT_PRESETS).toBe(STATUSLINE_GRADIENT_PRESETS);
      expect(tuiGradient.parseHexColor).toBe(parseHexColor);
      expect(tuiGradient.rgbToHex).toBe(rgbToHex);
      expect(tuiGradient.resolveGradientStops).toBe(resolveGradientStops);
      expect(tuiGradient.sampleGradientOklabHex).toBe(sampleGradientOklabHex);
      expect(tuiGradient.sampleGradientHex).toBe(sampleGradientHex);
      expect(tuiGradient.buildGradientSpans).toBe(buildGradientSpans);
      expect(tuiGradient.buildGradient2DSpans).toBe(buildGradient2DSpans);
      expect(tuiGradient.isGradientSpec).toBe(isGradientSpec);
      expect(tuiGradient.parseGradientSpec).toBe(parseGradientSpec);
      expect(tuiGradient.sampleGradientStopColor).toBe(sampleGradientStopColor);
      expect(tuiGradient.applyGradientAnsi).toBe(applyGradientAnsi);
    });
  });

  describe('Named presets (15 ccstatusline + brand presets)', () => {
    it('exposes all 15 expected presets with valid multi-stop hex arrays', () => {
      expect(Object.keys(STATUSLINE_GRADIENT_PRESETS)).toEqual([...EXPECTED_PRESETS]);
      expect(STATUSLINE_GRADIENT_PRESET_NAMES).toEqual([...EXPECTED_PRESETS]);

      for (const name of EXPECTED_PRESETS) {
        const stops = STATUSLINE_GRADIENT_PRESETS[name];
        expect(stops.length, `preset "${name}" should have >= 2 stops`).toBeGreaterThanOrEqual(2);
        for (const stop of stops) {
          expect(stop, `preset "${name}" stop "${stop}"`).toMatch(/^#[0-9a-f]{6}$/);
        }
        expect(stops[0]).not.toBe(stops[stops.length - 1]);

        // Case-insensitive spec parsing
        expect(isGradientSpec(`gradient:${name}`)).toBe(true);
        expect(parseGradientSpec(`gradient:${name}`)).toEqual([...stops]);
        expect(parseGradientSpec(`GRADIENT:${name.toUpperCase()}`)).toEqual([...stops]);
      }
    });

    it('returns defensive copies from parseGradientSpec without mutating preset constants', () => {
      const parsed = parseGradientSpec('gradient:aurora');
      expect(parsed).not.toBeNull();
      parsed!.push('#000000');
      expect(STATUSLINE_GRADIENT_PRESETS.aurora).not.toContain('#000000');
    });

    it('rejects unknown preset names and Object.prototype keys', () => {
      expect(isGradientSpec('gradient:unknown')).toBe(false);
      expect(parseGradientSpec('gradient:unknown')).toBeNull();
      expect(isGradientSpec('gradient:constructor')).toBe(false);
      expect(parseGradientSpec('gradient:toString')).toBeNull();
      expect(parseGradientSpec('gradient:__proto__')).toBeNull();
    });
  });

  describe('ccstatusline gradient spec parser (all 3 formats)', () => {
    it('parses format (a): named presets case-insensitively with surrounding whitespace', () => {
      expect(parseGradientSpec('  gradient:Atlas  ')).toEqual([
        ...STATUSLINE_GRADIENT_PRESETS.atlas,
      ]);
      expect(parseGradientSpec('Gradient:ReTrO')).toEqual([...STATUSLINE_GRADIENT_PRESETS.retro]);
      expect(parseGradientSpec('gradient:  solar ')).toEqual([
        ...STATUSLINE_GRADIENT_PRESETS.solar,
      ]);
    });

    it('parses format (b): dash-separated bare and #-prefixed 3/6-digit hex stops', () => {
      expect(parseGradientSpec('gradient:ff0000-00ff00')).toEqual(['#ff0000', '#00ff00']);
      expect(parseGradientSpec('gradient:#FF0000-#00FF00')).toEqual(['#ff0000', '#00ff00']);
      expect(parseGradientSpec('gradient:f00-#0F0-00f')).toEqual(['#ff0000', '#00ff00', '#0000ff']);
      expect(parseGradientSpec('gradient:#38bdf8-818cf8-#f472b6-fbbf24')).toEqual([
        '#38bdf8',
        '#818cf8',
        '#f472b6',
        '#fbbf24',
      ]);
      expect(isGradientSpec('gradient:ff0000-0000ff')).toBe(true);
    });

    it('parses format (c): comma-separated bare, #, and hex:-prefixed stops', () => {
      expect(parseGradientSpec('gradient:hex:ff0000,#00ff00')).toEqual(['#ff0000', '#00ff00']);
      expect(parseGradientSpec('gradient:hex:#ff0000,hex:#00ff00,hex:0000ff')).toEqual([
        '#ff0000',
        '#00ff00',
        '#0000ff',
      ]);
      expect(parseGradientSpec('gradient:HEX:f00, #0f0 , 00f')).toEqual([
        '#ff0000',
        '#00ff00',
        '#0000ff',
      ]);
      expect(parseGradientSpec('gradient:123456,abcdef')).toEqual(['#123456', '#abcdef']);
      expect(isGradientSpec('gradient:hex:ff0000,#00ff00')).toBe(true);
    });

    it('rejects malformed, single-stop, empty, and non-gradient specs', () => {
      const invalidSpecs: Array<string | undefined> = [
        undefined,
        '',
        '   ',
        'cyan',
        '#cba6f7',
        'ansi256:141',
        'gradient:',
        'gradient:   ',
        'gradient:ff0000',
        'gradient:#ff0000',
        'gradient:hex:ff0000',
        'gradient:ff0000-',
        'gradient:-ff0000-00ff00',
        'gradient:ff0000--00ff00',
        'gradient:gggggg-00ff00',
        'gradient:ffff-0000',
        'gradient:hex:ff0000,',
        'gradient:hex:ff0000,,00ff00',
        'gradient:hex:hex:ff0000,00ff00',
        'gradient:ff0000-00ff00,0000ff',
        'gradient:hex:ff0000-00ff00',
      ];

      for (const spec of invalidSpecs) {
        expect(isGradientSpec(spec), `expected isGradientSpec(${String(spec)}) to be false`).toBe(
          false,
        );
        if (typeof spec === 'string') {
          expect(parseGradientSpec(spec), `expected parseGradientSpec("${spec}") to be null`).toBe(
            null,
          );
        }
      }
    });
  });

  describe('OKLab color math and midpoint smoothness', () => {
    it('preserves exact endpoints and clamps out-of-range or NaN positions', () => {
      const stops = ['#38bdf8', '#a78bfa', '#f472b6'] as const;
      expect(sampleGradientHex(stops, 0)).toBe('#38bdf8');
      expect(sampleGradientHex(stops, 0.5)).toBe('#a78bfa');
      expect(sampleGradientHex(stops, 1)).toBe('#f472b6');
      expect(sampleGradientHex(stops, -0.5)).toBe('#38bdf8');
      expect(sampleGradientHex(stops, 1.5)).toBe('#f472b6');
      expect(sampleGradientHex(stops, Number.NaN)).toBe('#38bdf8');
      expect(sampleGradientHex([], 0.5)).toBe(GRADIENT_PALETTES.retro[0]);
      expect(sampleGradientHex(['#123456'], 0.5)).toBe('#123456');
    });

    it('avoids sRGB dark muddy midpoints and keeps luminance smooth across opposing hues', () => {
      // Pure red (#ff0000) to pure green (#00ff00): naive sRGB midpoint #808000 dips DARKER
      // than #ff0000 itself; OKLab keeps perceptual lightness smoothly between the endpoints.
      const redLum = relativeLuminance('#ff0000');
      const greenLum = relativeLuminance('#00ff00');
      const muddySrgbMidLum = relativeLuminance('#808000');
      const oklabMid = sampleGradientHex(['#ff0000', '#00ff00'], 0.5);
      const oklabMidLum = relativeLuminance(oklabMid);

      expect(muddySrgbMidLum).toBeLessThan(redLum);
      expect(oklabMidLum).toBeGreaterThan(redLum);
      expect(oklabMidLum).toBeLessThan(greenLum);
      expect(oklabMidLum).toBeGreaterThan(muddySrgbMidLum * 1.8);

      // Complementary red (#ff0000) to cyan (#00ffff): naive sRGB collapses to dark #808080,
      // while OKLab stays substantially brighter and smoothly between endpoints.
      const redCyanMid = sampleGradientHex(['#ff0000', '#00ffff'], 0.5);
      expect(relativeLuminance(redCyanMid)).toBeGreaterThan(relativeLuminance('#808080') * 1.5);
    });

    it('produces smooth incremental steps with no abrupt color jumps', () => {
      const samples = Array.from({ length: 11 }, (_, i) =>
        parseHexColor(sampleGradientHex(STATUSLINE_GRADIENT_PRESETS.aurora, i / 10))!,
      );
      for (let i = 1; i < samples.length; i += 1) {
        const a = samples[i - 1];
        const b = samples[i];
        const dist = Math.hypot(b.r - a.r, b.g - a.g, b.b - a.b);
        expect(dist).toBeGreaterThan(0);
        expect(dist).toBeLessThan(65);
      }
    });

    it('supports lightness bevel shifts in sampleGradientOklabHex and 2D spans', () => {
      const mid = sampleGradientOklabHex(STATUSLINE_GRADIENT_PRESETS.aurora, 0.5, 0);
      const brighter = sampleGradientOklabHex(STATUSLINE_GRADIENT_PRESETS.aurora, 0.5, 0.05);
      const darker = sampleGradientOklabHex(STATUSLINE_GRADIENT_PRESETS.aurora, 0.5, -0.05);
      expect(relativeLuminance(brighter)).toBeGreaterThan(relativeLuminance(mid));
      expect(relativeLuminance(mid)).toBeGreaterThan(relativeLuminance(darker));

      const rows = buildGradient2DSpans(['ABC', 'DEF'], 'aurora');
      expect(rows).toHaveLength(2);
      expect(rows[0].map((s) => s.text).join('')).toBe('ABC');
      expect(rows[1].map((s) => s.text).join('')).toBe('DEF');
    });

    it('resolves named statusline presets and gradient specs in resolveGradientStops', () => {
      expect(resolveGradientStops('atlas')).toEqual([...STATUSLINE_GRADIENT_PRESETS.atlas]);
      expect(resolveGradientStops(['#f00', 'invalid', '#00f'])).toEqual(['#ff0000', '#0000ff']);
      expect(resolveGradientStops(['not-a-color'])).toEqual([...GRADIENT_PALETTES.retro]);
    });
  });

  describe('Codex UI Tree stop sampling (sampleGradientStopColor)', () => {
    it('defaults to the first stop and samples OKLab positions across [0, 1]', () => {
      expect(sampleGradientStopColor('gradient:aurora')).toBe(
        STATUSLINE_GRADIENT_PRESETS.aurora[0],
      );
      expect(sampleGradientStopColor('gradient:aurora', 0)).toBe(
        STATUSLINE_GRADIENT_PRESETS.aurora[0],
      );
      expect(sampleGradientStopColor('gradient:aurora', 1)).toBe(
        STATUSLINE_GRADIENT_PRESETS.aurora[STATUSLINE_GRADIENT_PRESETS.aurora.length - 1],
      );
      expect(sampleGradientStopColor('gradient:ff0000-0000ff', 0.5)).toBe(
        sampleGradientHex(['#ff0000', '#0000ff'], 0.5),
      );
    });

    it('clamps out-of-range positions, falls back to stop 0 on NaN, and returns null on invalid specs', () => {
      expect(sampleGradientStopColor('gradient:ff0000-00ff00', -2)).toBe('#ff0000');
      expect(sampleGradientStopColor('gradient:ff0000-00ff00', 3)).toBe('#00ff00');
      expect(sampleGradientStopColor('gradient:ff0000-00ff00', Number.NaN)).toBe('#ff0000');
      expect(sampleGradientStopColor('gradient:ff0000-00ff00', Number.POSITIVE_INFINITY)).toBe(
        '#ff0000',
      );
      expect(sampleGradientStopColor('cyan')).toBeNull();
      expect(sampleGradientStopColor('gradient:nope')).toBeNull();
    });

    it('produces distinct monotonic single-color samples across multi-pill Codex positions', () => {
      const pillColors = [0, 0.25, 0.5, 0.75, 1].map((t) =>
        sampleGradientStopColor('gradient:retro', t),
      );
      expect(pillColors.every((c) => c !== null && /^#[0-9a-f]{6}$/.test(c))).toBe(true);
      expect(new Set(pillColors).size).toBe(5);
    });
  });

  describe('Grapheme and emoji safety', () => {
    it('keeps ZWJ emoji, flags, combining marks, variation selectors, and CJK clusters intact', () => {
      const text = '🚀e\u0301👨‍👩‍👧‍👦🇺🇸⚙️中文';
      const rendered = applyGradientAnsi(text, 'gradient:ff0000-0000ff', { colorLevel: 3 });

      expect(stripAnsiCodes(rendered)).toBe(text);
      expect(displayWidth(rendered)).toBe(displayWidth(text));

      const graphemeFgs = extractGraphemeFgMap(rendered);
      expect(graphemeFgs.map((g) => g.char)).toEqual([
        '🚀',
        'e\u0301',
        '👨‍👩‍👧‍👦',
        '🇺🇸',
        '⚙️',
        '中',
        '文',
      ]);
      // First and last graphemes hit the exact stop colors
      expect(graphemeFgs[0]?.fg).toBe('\u001B[38;2;255;0;0m');
      expect(graphemeFgs[graphemeFgs.length - 1]?.fg).toBe('\u001B[38;2;0;0;255m');
      // Every grapheme received a valid truecolor fg
      expect(graphemeFgs.every((g) => g.fg !== null)).toBe(true);
    });

    it('preserves whitespace without advancing gradient in per-segment mode', () => {
      const tight = applyGradientAnsi('ABC', 'gradient:ff0000-0000ff', { colorLevel: 3 });
      const spaced = applyGradientAnsi('A   B  C', 'gradient:ff0000-0000ff', { colorLevel: 3 });

      expect(stripAnsiCodes(spaced)).toBe('A   B  C');

      const tightNonSpace = extractGraphemeFgMap(tight);
      const spacedNonSpace = extractGraphemeFgMap(spaced).filter((g) => !/\s/.test(g.char));

      expect(spacedNonSpace.map((g) => g.fg)).toEqual(tightNonSpace.map((g) => g.fg));

      // Whitespace should not emit extra foreground SGR sequences
      const fgTokens = spaced.match(/\u001B\[38;2;\d+;\d+;\d+m/g) ?? [];
      expect(fgTokens).toHaveLength(3);
    });

    it('preserves graphemes and uncolored whitespace in buildGradientSpans', () => {
      const spans = buildGradientSpans('🚀 A👨‍👩‍👧‍👦', ['#ff0000', '#0000ff']);
      expect(spans.map((s) => s.text).join('')).toBe('🚀 A👨‍👩‍👧‍👦');
      expect(spans.find((s) => s.text === ' ')?.color).toBeUndefined();
      expect(spans[0]?.color).toBe('#ff0000');
      expect(spans[spans.length - 1]?.color).toBe('#0000ff');
    });
  });

  describe('Whole-line column range sampling (startCol / totalCols)', () => {
    it('aligns colors seamlessly across separately rendered line segments', () => {
      const parts = ['Claude', ' │ ', 'Opus', ' 99%'];
      const fullLine = parts.join('');
      const totalCols = displayWidth(fullLine);

      const fullRendered = applyGradientAnsi(fullLine, 'gradient:aurora', {
        colorLevel: 3,
        startCol: 0,
        totalCols,
      });

      let col = 0;
      const stitched = parts
        .map((part) => {
          const out = applyGradientAnsi(part, 'gradient:aurora', {
            colorLevel: 3,
            startCol: col,
            totalCols,
          });
          col += displayWidth(part);
          return out;
        })
        .join('');

      const fullNonSpace = extractGraphemeFgMap(fullRendered).filter((g) => !/\s/.test(g.char));
      const stitchedNonSpace = extractGraphemeFgMap(stitched).filter((g) => !/\s/.test(g.char));

      expect(stitchedNonSpace).toEqual(fullNonSpace);
      expect(stitchedNonSpace[0]?.fg).toBe('\u001B[38;2;56;189;248m'); // #38bdf8
      expect(stitchedNonSpace[stitchedNonSpace.length - 1]?.fg).toBe('\u001B[38;2;244;114;182m'); // #f472b6
    });

    it('advances gradient across whitespace and double-width CJK/emoji columns in column mode', () => {
      // 'A   BC' has total width 6: A at col 0 (t=0), B at col 4 (t=4/5), C at col 5 (t=1)
      const colMode = applyGradientAnsi('A   BC', 'gradient:ff0000-0000ff', {
        colorLevel: 3,
        startCol: 0,
        totalCols: 6,
      });
      const colChars = extractGraphemeFgMap(colMode).filter((g) => !/\s/.test(g.char));
      const expectedB = parseHexColor(sampleGradientHex(['#ff0000', '#0000ff'], 4 / 5))!;
      expect(colChars[1]?.fg).toBe(`\u001B[38;2;${expectedB.r};${expectedB.g};${expectedB.b}m`);

      // Wide CJK + emoji: '🚀中X' => 🚀 at col 0 (w=2), 中 at col 2 (w=2), X at col 4 (w=1), totalCols=5
      const wideLine = applyGradientAnsi('🚀中X', 'gradient:ff0000-0000ff', {
        colorLevel: 3,
        startCol: 0,
        totalCols: 5,
      });
      const wideChars = extractGraphemeFgMap(wideLine);
      const expectedMid = parseHexColor(sampleGradientHex(['#ff0000', '#0000ff'], 2 / 4))!;
      expect(wideChars[0]?.fg).toBe('\u001B[38;2;255;0;0m');
      expect(wideChars[1]?.fg).toBe(
        `\u001B[38;2;${expectedMid.r};${expectedMid.g};${expectedMid.b}m`,
      );
      expect(wideChars[2]?.fg).toBe('\u001B[38;2;0;0;255m');
    });

    it('handles boundary startCol / totalCols values safely', () => {
      // totalCols === 1 avoids division by zero and uses stop 0
      const singleCol = applyGradientAnsi('X', 'gradient:ff0000-0000ff', {
        colorLevel: 3,
        startCol: 0,
        totalCols: 1,
      });
      expect(singleCol).toBe('\u001B[38;2;255;0;0mX\u001B[0m');

      // startCol past totalCols clamps to final stop
      const clampedEnd = applyGradientAnsi('Z', 'gradient:ff0000-0000ff', {
        colorLevel: 3,
        startCol: 50,
        totalCols: 10,
      });
      expect(clampedEnd).toBe('\u001B[38;2;0;0;255mZ\u001B[0m');

      // Negative startCol clamps to 0
      const clampedStart = applyGradientAnsi('A', 'gradient:ff0000-0000ff', {
        colorLevel: 3,
        startCol: -5,
        totalCols: 10,
      });
      expect(clampedStart).toBe('\u001B[38;2;255;0;0mA\u001B[0m');

      // startCol without totalCols derives totalCols = startCol + displayWidth(text)
      const derivedTotal = applyGradientAnsi('AB', 'gradient:ff0000-0000ff', {
        colorLevel: 3,
        startCol: 2,
      });
      const derivedChars = extractGraphemeFgMap(derivedTotal);
      // totalCols = 4 => A at col 2 (t = 2/3), B at col 3 (t = 1)
      expect(derivedChars[1]?.fg).toBe('\u001B[38;2;0;0;255m');
    });
  });

  describe('ANSI rendering across colorLevel 0 / 1 / 2 / 3 and Ink 5 SGR limit', () => {
    it('colorLevel 0 returns plain text with zero ANSI escape sequences', () => {
      const out = applyGradientAnsi('Claude Opus', 'gradient:aurora', {
        colorLevel: 0,
        bgSgr: '\u001B[48;2;30;30;46m',
        bold: true,
        dim: true,
      });
      expect(out).toBe('Claude Opus');
      expect(out).not.toContain('\u001B');
    });

    it('colorLevel 1 degrades gracefully to a single ANSI-16 foreground color', () => {
      const out = applyGradientAnsi('Claude Opus', 'gradient:ff0000-0000ff', {
        colorLevel: 1,
        bold: true,
        bgSgr: '\u001B[44m',
      });
      expect(stripAnsiCodes(out)).toBe('Claude Opus');
      expect(out).not.toContain('38;2;');
      expect(out).not.toContain('38;5;');
      expect(out).toContain('\u001B[1m');
      expect(out).toContain('\u001B[44m');
      // Red stop (#ff0000) maps to ANSI-16 red (31) or bright red (91)
      expect(out).toMatch(/\u001B\[(31|91)mClaude Opus\u001B\[0m$/);

      // Whole-line column sampling in level 1 samples different stops across segments
      const left = applyGradientAnsi('Left', 'gradient:ff0000-00ff00', {
        colorLevel: 1,
        startCol: 0,
        totalCols: 10,
      });
      const right = applyGradientAnsi('Right', 'gradient:ff0000-00ff00', {
        colorLevel: 1,
        startCol: 9,
        totalCols: 10,
      });
      expect(left).not.toBe(right);
      expect(right).toMatch(/\u001B\[(32|92)mRight\u001B\[0m$/);
    });

    it('colorLevel 2 emits 256-color SGR sequences and coalesces identical adjacent indices', () => {
      const text = 'statusline gradient preview';
      const out = applyGradientAnsi(text, 'gradient:vice', {
        colorLevel: 2,
        bold: true,
        bgSgr: '\u001B[48;5;236m',
      });

      expect(stripAnsiCodes(out)).toBe(text);
      expect(out).not.toContain('38;2;');
      expect(out.startsWith('\u001B[1m\u001B[48;5;236m')).toBe(true);
      expect(out.endsWith('\u001B[0m')).toBe(true);

      const fg256Tokens = out.match(/\u001B\[38;5;(\d+)m/g) ?? [];
      expect(fg256Tokens.length).toBeGreaterThan(1);
      // Coalescing ensures fewer fg tokens than non-space characters on a smooth 2-stop gradient
      const nonSpaceCount = text.replace(/\s/g, '').length;
      expect(fg256Tokens.length).toBeLessThan(nonSpaceCount);

      for (const token of fg256Tokens) {
        const idx = Number.parseInt(token.slice(7, -1), 10);
        expect(idx).toBeGreaterThanOrEqual(0);
        expect(idx).toBeLessThanOrEqual(255);
      }
    });

    it('colorLevel 3 emits truecolor SGR escapes and coalesces identical stops', () => {
      const flat = applyGradientAnsi('AAAAA', 'gradient:123456-123456', { colorLevel: 3 });
      expect(flat).toBe('\u001B[38;2;18;52;86mAAAAA\u001B[0m');

      // Accepts raw SGR params in bgSgr as well as full ANSI escape sequence
      const withRawBg = applyGradientAnsi('AB', 'gradient:ff0000-00ff00', {
        colorLevel: 3,
        bgSgr: '48;2;30;30;46',
        dim: true,
      });
      expect(withRawBg).toBe(
        '\u001B[2m\u001B[48;2;30;30;46m\u001B[38;2;255;0;0mA\u001B[38;2;0;255;0mB\u001B[0m',
      );
    });

    it('keeps every emitted SGR escape sequence <= 19 chars for Ink 5 ansi-tokenize safety', () => {
      for (const colorLevel of [1, 2, 3] as const) {
        const out = applyGradientAnsi('CLAUDE OPUS 100%', 'gradient:ffffff-ff88aa', {
          colorLevel,
          bgSgr: '\u001B[48;2;255;255;255m',
          bold: true,
          dim: true,
          italic: true,
          underline: true,
        });
        const sgrTokens = out.match(/\u001B\[[0-9;]*m/g) ?? [];
        expect(sgrTokens.length).toBeGreaterThanOrEqual(6);
        for (const seq of sgrTokens) {
          expect(seq.length, `SGR token "${seq}" exceeds Ink 5 19-char limit`).toBeLessThanOrEqual(
            19,
          );
        }
      }
    });

    it('handles empty text, whitespace-only text, invalid specs, and unsafe bgSgr safely', () => {
      expect(applyGradientAnsi('', 'gradient:aurora', { colorLevel: 3 })).toBe('');
      expect(applyGradientAnsi('   ', 'gradient:aurora', { colorLevel: 3 })).toBe('   ');
      expect(
        applyGradientAnsi('   ', 'gradient:aurora', {
          colorLevel: 3,
          bgSgr: '\u001B[48;2;30;30;46m',
        }),
      ).toBe('\u001B[48;2;30;30;46m   \u001B[0m');
      expect(applyGradientAnsi('plain', 'not-a-gradient', { colorLevel: 3 })).toBe('plain');
      expect(
        applyGradientAnsi('styled', 'not-a-gradient', {
          colorLevel: 3,
          bgSgr: '\u001B[48;2;30;30;46m',
          bold: true,
        }),
      ).toBe('\u001B[1m\u001B[48;2;30;30;46mstyled\u001B[0m');

      // Reject non-SGR escape injection in bgSgr
      const safeOut = applyGradientAnsi('ok', 'gradient:ff0000-0000ff', {
        colorLevel: 3,
        bgSgr: '\u001B]8;;https://evil.test\u0007',
      });
      expect(safeOut).not.toContain('evil.test');
    });
  });
});
