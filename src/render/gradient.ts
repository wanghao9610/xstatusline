import { displayWidth } from './width.js';

/**
 * Perceptually uniform OKLab multi-stop color gradient engine shared across
 * ANSI statusline rendering, Codex UI Tree sampling, and the Ink TUI.
 *
 * Emits exact `#rrggbb` hex colors in OKLab color space and Ink-5-safe separate
 * ANSI SGR escapes (`<= 19` chars each) with graceful 256-color, 16-color, and
 * plain-text degradation.
 */

export interface RgbColor {
  r: number;
  g: number;
  b: number;
}

interface OklabColor {
  L: number;
  a: number;
  b: number;
}

export interface GradientSpan {
  text: string;
  color?: `#${string}`;
}

export interface Gradient2DOptions {
  xWeight?: number;
  yWeight?: number;
  verticalLightnessShift?: number;
}

export interface ApplyGradientAnsiOptions {
  colorLevel: 0 | 1 | 2 | 3;
  bgSgr?: string;
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  underline?: boolean;
  startCol?: number;
  totalCols?: number;
}

/**
 * Curated TUI gradient palettes calibrated in OKLab for vivid legibility on both dark and light
 * terminal themes, including the Aurora Prism brand palette and legacy `retro` sweep.
 */
export const GRADIENT_PALETTES = {
  /** Iconic indigo -> violet -> orchid -> rose -> coral -> tangerine -> warm gold brand sweep. */
  retro: ['#5c7cfa', '#7c6af6', '#9f67e8', '#c368c8', '#e16c9d', '#f28272', '#f5a568', '#f8d275'],
  /** Aurora Prism sky -> glacial blue -> periwinkle -> lavender -> orchid -> rose sweep. */
  aurora: ['#38bdf8', '#60a5fa', '#818cf8', '#a78bfa', '#d977f2', '#f472b6'],
  /** Starlight cyan highlight for the leading `X` cross-CLI emblem in Global scope. */
  auroraMark: ['#a5f3fc', '#38bdf8', '#22d3ee'],
  /** Solar Amber Aurora champagne -> gold -> amber -> rose sweep for Harness Override scope. */
  auroraOverride: ['#fde68a', '#fbbf24', '#fb923c', '#f472b6'],
  /** Sunlit champagne-gold highlight for the leading `X` emblem in Harness Override scope. */
  auroraOverrideMark: ['#fef9c3', '#fde047', '#f59e0b'],
  /** Focused Aurora Prism accent sweep for menu headings and callouts. */
  auroraAccent: ['#38bdf8', '#818cf8', '#c084fc'],
  /** Calm slate-aurora frame for Global scope preview cards. */
  borderGlobal: ['#547aa5', '#636fa3', '#7a6aa3', '#8f6899'],
  /** Refined warm champagne-amber frame for Harness Override scope preview cards. */
  borderOverride: ['#d4a359', '#d9924c', '#db7e46'],
  /** Cool sky -> indigo -> orchid sweep for Compare Mode header accent. */
  compareAccent: ['#38bdf8', '#818cf8', '#c084fc'],
} as const satisfies Record<string, readonly `#${string}`[]>;

export type GradientPaletteName = keyof typeof GRADIENT_PALETTES;

/**
 * 15 ccstatusline-compatible named statusline gradient presets (13 classic terminal presets
 * plus the `aurora` and `solar` xstatusline brand sweeps), calibrated for OKLab interpolation.
 */
export const STATUSLINE_GRADIENT_PRESETS = {
  atlas: ['#feac5e', '#c779d0', '#4bc0c8'],
  cristal: ['#bdfff3', '#4ac29a'],
  teen: ['#77a1d3', '#79cbca', '#e684ae'],
  mind: ['#5f4bb6', '#3584a7', '#30d2be'],
  morning: ['#ff5f6d', '#ffc371'],
  vice: ['#5ee7df', '#b490ca'],
  passion: ['#f43b47', '#9b4dca', '#5346a8'],
  fruit: ['#ff4e50', '#f9d423'],
  instagram: ['#833ab4', '#fd1d1d', '#fcb045'],
  retro: GRADIENT_PALETTES.retro,
  summer: ['#fdbb2d', '#22c1c3'],
  rainbow: ['#ff595e', '#ff924c', '#ffca3a', '#52d681', '#4ea8de', '#b07df6'],
  pastel: ['#74ebd5', '#a6c1ee', '#fbc2eb', '#fde2b8'],
  aurora: GRADIENT_PALETTES.aurora,
  solar: GRADIENT_PALETTES.auroraOverride,
} as const satisfies Record<string, readonly `#${string}`[]>;

export type StatuslineGradientPresetName = keyof typeof STATUSLINE_GRADIENT_PRESETS;

export const STATUSLINE_GRADIENT_PRESET_NAMES = [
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
] as const satisfies readonly StatuslineGradientPresetName[];

const RESET = '\u001B[0m';
const GRADIENT_PREFIX_REGEX = /^gradient:/i;
const HEX_PREFIX_REGEX = /^hex:/i;
const SGR_SEQUENCE_REGEX = /^(?:\u001B\[[0-9;]*m)+$/;
const SGR_PARAMS_REGEX = /^[0-9;]+$/;
const GRAPHEME_SEGMENTER = new Intl.Segmenter('en', { granularity: 'grapheme' });

const ANSI16_PALETTE: ReadonlyArray<{ fg: number; r: number; g: number; b: number }> = [
  { fg: 30, r: 0, g: 0, b: 0 },
  { fg: 31, r: 170, g: 0, b: 0 },
  { fg: 32, r: 0, g: 170, b: 0 },
  { fg: 33, r: 170, g: 85, b: 0 },
  { fg: 34, r: 0, g: 0, b: 170 },
  { fg: 35, r: 170, g: 0, b: 170 },
  { fg: 36, r: 0, g: 170, b: 170 },
  { fg: 37, r: 170, g: 170, b: 170 },
  { fg: 90, r: 85, g: 85, b: 85 },
  { fg: 91, r: 255, g: 85, b: 85 },
  { fg: 92, r: 85, g: 255, b: 85 },
  { fg: 93, r: 255, g: 255, b: 85 },
  { fg: 94, r: 85, g: 85, b: 255 },
  { fg: 95, r: 255, g: 85, b: 255 },
  { fg: 96, r: 85, g: 255, b: 255 },
  { fg: 97, r: 255, g: 255, b: 255 },
];

const CUBE_LEVELS = [0, 95, 135, 175, 215, 255] as const;

function clamp01(v: number): number {
  if (Number.isNaN(v)) {
    return 0;
  }
  return v <= 0 ? 0 : v >= 1 ? 1 : v;
}

function clampByte(v: number): number {
  if (Number.isNaN(v)) {
    return 0;
  }
  return Math.max(0, Math.min(255, Math.round(v)));
}

function graphemeDisplayWidth(grapheme: string): number {
  if (grapheme.length === 1) {
    const code = grapheme.charCodeAt(0);
    if (code >= 0x20 && code <= 0x7e) {
      return 1;
    }
  }
  return displayWidth(grapheme);
}

function rgbToAnsi256(r: number, g: number, b: number): number {
  const nearestCubeIdx = (v: number): number => {
    let bestIdx = 0;
    let bestDist = Infinity;
    for (let i = 0; i < CUBE_LEVELS.length; i += 1) {
      const dist = Math.abs(v - CUBE_LEVELS[i]);
      if (dist < bestDist) {
        bestDist = dist;
        bestIdx = i;
      }
    }
    return bestIdx;
  };

  const ri = nearestCubeIdx(r);
  const gi = nearestCubeIdx(g);
  const bi = nearestCubeIdx(b);
  const cubeCode = 16 + 36 * ri + 6 * gi + bi;
  const cr = CUBE_LEVELS[ri];
  const cg = CUBE_LEVELS[gi];
  const cb = CUBE_LEVELS[bi];
  const cubeDist = (r - cr) ** 2 + (g - cg) ** 2 + (b - cb) ** 2;

  // Check 24-step grayscale ramp (232..255 => 8, 18, ..., 238)
  const grayIdx = Math.max(0, Math.min(23, Math.round(((r + g + b) / 3 - 8) / 10)));
  const grayLevel = 8 + grayIdx * 10;
  const grayDist = (r - grayLevel) ** 2 + (g - grayLevel) ** 2 + (b - grayLevel) ** 2;

  return grayDist < cubeDist ? 232 + grayIdx : cubeCode;
}

function rgbToAnsi16FgCode(r: number, g: number, b: number): number {
  let best = ANSI16_PALETTE[7].fg;
  let bestDist = Infinity;
  for (const entry of ANSI16_PALETTE) {
    const dist = (r - entry.r) ** 2 + (g - entry.g) ** 2 + (b - entry.b) ** 2;
    if (dist < bestDist) {
      bestDist = dist;
      best = entry.fg;
    }
  }
  return best;
}

function normalizeBgSgr(bgSgr: string | undefined): string {
  if (!bgSgr) {
    return '';
  }
  if (SGR_SEQUENCE_REGEX.test(bgSgr)) {
    return bgSgr;
  }
  if (SGR_PARAMS_REGEX.test(bgSgr)) {
    return `\u001B[${bgSgr}m`;
  }
  return '';
}

export function parseHexColor(hex: string): RgbColor | null {
  const clean = hex.startsWith('#') ? hex.slice(1) : hex;
  if (/^[0-9a-fA-F]{6}$/.test(clean)) {
    return {
      r: Number.parseInt(clean.slice(0, 2), 16),
      g: Number.parseInt(clean.slice(2, 4), 16),
      b: Number.parseInt(clean.slice(4, 6), 16),
    };
  }
  if (/^[0-9a-fA-F]{3}$/.test(clean)) {
    return {
      r: Number.parseInt(clean[0] + clean[0], 16),
      g: Number.parseInt(clean[1] + clean[1], 16),
      b: Number.parseInt(clean[2] + clean[2], 16),
    };
  }
  return null;
}

export function rgbToHex({ r, g, b }: RgbColor): `#${string}` {
  const toHex = (n: number) => clampByte(n).toString(16).padStart(2, '0');
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

function srgbToLinear(channel: number): number {
  const n = clamp01(channel / 255);
  return n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4;
}

function linearToSrgb(linear: number): number {
  const n = clamp01(linear);
  const s = n <= 0.0031308 ? 12.92 * n : 1.055 * n ** (1 / 2.4) - 0.055;
  return clampByte(s * 255);
}

function rgbToOklab(rgb: RgbColor): OklabColor {
  const r = srgbToLinear(rgb.r);
  const g = srgbToLinear(rgb.g);
  const b = srgbToLinear(rgb.b);

  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);

  return {
    L: 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    a: 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    b: 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  };
}

function oklabToRgb(lab: OklabColor): RgbColor {
  const l = (lab.L + 0.3963377774 * lab.a + 0.2158037573 * lab.b) ** 3;
  const m = (lab.L - 0.1055613458 * lab.a - 0.0638541728 * lab.b) ** 3;
  const s = (lab.L - 0.0894841775 * lab.a - 1.291485548 * lab.b) ** 3;

  return {
    r: linearToSrgb(+4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
    g: linearToSrgb(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
    b: linearToSrgb(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
  };
}

function samplePrecomputedOklabRgb(
  stopRgbs: readonly RgbColor[],
  stopLabs: readonly OklabColor[],
  t: number,
  lightnessDelta = 0,
): RgbColor {
  if (stopRgbs.length === 1) {
    if (lightnessDelta === 0) {
      return stopRgbs[0];
    }
    const lab = stopLabs[0];
    return oklabToRgb({ L: clamp01(lab.L + lightnessDelta), a: lab.a, b: lab.b });
  }

  const clamped = clamp01(t);
  const scaled = clamped * (stopRgbs.length - 1);
  const idx = Math.min(stopRgbs.length - 2, Math.floor(scaled));
  const frac = scaled - idx;

  if (lightnessDelta === 0) {
    if (frac === 0) {
      return stopRgbs[idx];
    }
    if (frac === 1) {
      return stopRgbs[idx + 1];
    }
  }

  const labA = stopLabs[idx];
  const labB = stopLabs[idx + 1];
  return oklabToRgb({
    L: clamp01(labA.L + (labB.L - labA.L) * frac + lightnessDelta),
    a: labA.a + (labB.a - labA.a) * frac,
    b: labA.b + (labB.b - labA.b) * frac,
  });
}

function parseHexStopList(
  tokens: readonly string[],
  allowHexPrefix: boolean,
): `#${string}`[] | null {
  if (tokens.length < 2) {
    return null;
  }
  const stops: `#${string}`[] = [];
  for (const rawToken of tokens) {
    let token = rawToken.trim();
    if (allowHexPrefix && HEX_PREFIX_REGEX.test(token)) {
      token = token.slice(4).trim();
    }
    const rgb = parseHexColor(token);
    if (!rgb) {
      return null;
    }
    stops.push(rgbToHex(rgb));
  }
  return stops;
}

/**
 * Parse a ccstatusline-compatible gradient specification into normalized `#rrggbb` hex stops.
 *
 * Supported formats:
 * - `gradient:<preset>` (case-insensitive, 15 presets in `STATUSLINE_GRADIENT_PRESETS`)
 * - `gradient:RRGGBB-RRGGBB[-RRGGBB...]` (bare or `#`-prefixed 3/6-digit hex stops, >=2 stops)
 * - `gradient:hex:RRGGBB,#RRGGBB,...` (comma-separated bare, `#`, or `hex:` stops, >=2 stops)
 */
export function parseGradientSpec(spec: string): `#${string}`[] | null {
  const trimmed = spec.trim();
  if (trimmed.length <= 9 || !GRADIENT_PREFIX_REGEX.test(trimmed)) {
    return null;
  }

  const body = trimmed.slice('gradient:'.length).trim();
  if (!body) {
    return null;
  }

  // (a) Named preset (`gradient:<preset>`, case-insensitive)
  const presetKey = body.toLowerCase();
  if (Object.hasOwn(STATUSLINE_GRADIENT_PRESETS, presetKey)) {
    return [...STATUSLINE_GRADIENT_PRESETS[presetKey as StatuslineGradientPresetName]];
  }

  // (c) Comma-separated hex stops (`gradient:hex:RRGGBB,#RRGGBB,...` or `gradient:RRGGBB,RRGGBB,...`)
  if (body.includes(',')) {
    return parseHexStopList(body.split(','), true);
  }

  // (b) Dash-separated hex stops (`gradient:RRGGBB-RRGGBB[-RRGGBB...]`)
  if (body.includes('-')) {
    return parseHexStopList(body.split('-'), false);
  }

  return null;
}

/**
 * Return `true` when `value` is a valid ccstatusline-compatible `gradient:...` specification.
 */
export function isGradientSpec(value: string | undefined): boolean {
  if (typeof value !== 'string') {
    return false;
  }
  return parseGradientSpec(value) !== null;
}

/**
 * Sample a single `#rrggbb` color along a `gradient:...` specification at normalized
 * position `t` in `[0, 1]` (defaults to `0`, the first stop). Useful for render targets
 * such as Codex CLI `UiTree` that cannot split text into per-character gradient nodes.
 */
export function sampleGradientStopColor(spec: string, t = 0): `#${string}` | null {
  const stops = parseGradientSpec(spec);
  if (!stops) {
    return null;
  }
  const safeT = Number.isFinite(t) ? clamp01(t) : 0;
  return sampleGradientHex(stops, safeT);
}

export function resolveGradientStops(
  palette: GradientPaletteName | StatuslineGradientPresetName | readonly string[],
): `#${string}`[] {
  let raw: readonly string[] | undefined;
  if (typeof palette === 'string') {
    if (Object.hasOwn(GRADIENT_PALETTES, palette)) {
      raw = GRADIENT_PALETTES[palette as GradientPaletteName];
    } else if (Object.hasOwn(STATUSLINE_GRADIENT_PRESETS, palette)) {
      raw = STATUSLINE_GRADIENT_PRESETS[palette as StatuslineGradientPresetName];
    } else {
      raw = parseGradientSpec(palette) ?? undefined;
    }
  } else {
    raw = palette;
  }

  if (!raw) {
    return [...GRADIENT_PALETTES.retro];
  }

  const parsed: `#${string}`[] = [];
  for (const stop of raw) {
    const rgb = parseHexColor(stop);
    if (rgb) {
      parsed.push(rgbToHex(rgb));
    }
  }
  return parsed.length > 0 ? parsed : [...GRADIENT_PALETTES.retro];
}

/**
 * Sample a multi-stop hex palette at normalized position `t` in `[0, 1]` using OKLab interpolation,
 * with an optional OKLab lightness shift (`lightnessDelta`) clamped to `[0, 1]`.
 */
export function sampleGradientOklabHex(
  stops: readonly string[],
  t: number,
  lightnessDelta = 0,
): `#${string}` {
  const valid = stops.map((s) => parseHexColor(s)).filter((rgb): rgb is RgbColor => rgb !== null);
  if (valid.length === 0) {
    const fallback = parseHexColor(GRADIENT_PALETTES.retro[0]);
    if (!fallback || lightnessDelta === 0) {
      return GRADIENT_PALETTES.retro[0];
    }
    const lab = rgbToOklab(fallback);
    return rgbToHex(oklabToRgb({ L: clamp01(lab.L + lightnessDelta), a: lab.a, b: lab.b }));
  }
  if (valid.length === 1) {
    if (lightnessDelta === 0) {
      return rgbToHex(valid[0]);
    }
    const lab = rgbToOklab(valid[0]);
    return rgbToHex(oklabToRgb({ L: clamp01(lab.L + lightnessDelta), a: lab.a, b: lab.b }));
  }

  const clamped = clamp01(t);
  const scaled = clamped * (valid.length - 1);
  const idx = Math.min(valid.length - 2, Math.floor(scaled));
  const frac = scaled - idx;

  if (lightnessDelta === 0) {
    if (frac === 0) {
      return rgbToHex(valid[idx]);
    }
    if (frac === 1) {
      return rgbToHex(valid[idx + 1]);
    }
  }

  const labA = rgbToOklab(valid[idx]);
  const labB = rgbToOklab(valid[idx + 1]);
  return rgbToHex(
    oklabToRgb({
      L: clamp01(labA.L + (labB.L - labA.L) * frac + lightnessDelta),
      a: labA.a + (labB.a - labA.a) * frac,
      b: labA.b + (labB.b - labA.b) * frac,
    }),
  );
}

/**
 * Sample a multi-stop hex palette at normalized position `t` in `[0, 1]` using OKLab interpolation.
 */
export function sampleGradientHex(stops: readonly string[], t: number): `#${string}` {
  return sampleGradientOklabHex(stops, t, 0);
}

/**
 * Split `text` into grapheme-safe colored spans across a multi-stop OKLab gradient.
 *
 * - Whitespace graphemes are preserved uncolored and do not consume gradient progression
 *   (matching `gradient-string` / `ink-gradient` behavior).
 * - Adjacent graphemes that resolve to identical colors (or when `maxSteps` quantizes
 *   long repeated borders like `'─'.repeat(96)`) are coalesced into a single span to keep
 *   Ink's React tree minimal.
 */
export function buildGradientSpans(
  text: string,
  palette: GradientPaletteName | StatuslineGradientPresetName | readonly string[] = 'retro',
  maxSteps?: number,
): GradientSpan[] {
  if (!text) {
    return [];
  }

  const stops = resolveGradientStops(palette);
  const graphemes = Array.from(GRAPHEME_SEGMENTER.segment(text), (s) => s.segment);
  const nonSpaceCount = graphemes.reduce((acc, g) => (/\s/.test(g) ? acc : acc + 1), 0);
  if (nonSpaceCount === 0) {
    return [{ text }];
  }

  const stopRgbs = stops.map((s) => parseHexColor(s)!);
  const stopLabs = stopRgbs.map(rgbToOklab);

  const stepBudget =
    maxSteps !== undefined && maxSteps > 0 ? Math.min(nonSpaceCount, Math.floor(maxSteps)) : null;

  const spans: GradientSpan[] = [];
  let nonSpaceIndex = 0;

  for (const grapheme of graphemes) {
    if (/\s/.test(grapheme)) {
      const prev = spans[spans.length - 1];
      if (prev && prev.color === undefined) {
        prev.text += grapheme;
      } else {
        spans.push({ text: grapheme });
      }
      continue;
    }

    let t = nonSpaceCount === 1 ? 0 : nonSpaceIndex / (nonSpaceCount - 1);
    if (stepBudget !== null && stepBudget > 1) {
      const bucket = Math.min(stepBudget - 1, Math.floor(t * stepBudget));
      t = bucket / (stepBudget - 1);
    }
    const color = rgbToHex(samplePrecomputedOklabRgb(stopRgbs, stopLabs, t));
    nonSpaceIndex += 1;

    const prev = spans[spans.length - 1];
    if (prev && prev.color === color) {
      prev.text += grapheme;
    } else {
      spans.push({ text: grapheme, color });
    }
  }

  return spans;
}

/**
 * Split a multi-row block wordmark into 2D diagonally shaded OKLab gradient spans with a subtle
 * top-to-bottom OKLab lightness bevel.
 *
 * - Whitespace graphemes are preserved uncolored (`color: undefined`) and adjacent whitespace or
 *   identical-color graphemes are coalesced into single spans.
 * - Non-whitespace coordinates use the full 2D grid `(row, col)` so vertical strokes align cleanly
 *   across rows.
 */
export function buildGradient2DSpans(
  lines: readonly string[],
  palette: GradientPaletteName | StatuslineGradientPresetName | readonly string[] = 'aurora',
  options: Gradient2DOptions = {},
): GradientSpan[][] {
  if (lines.length === 0) {
    return [];
  }

  const { xWeight = 0.78, yWeight = 0.22, verticalLightnessShift = 0.045 } = options;
  const stops = resolveGradientStops(palette);
  const stopRgbs = stops.map((s) => parseHexColor(s)!);
  const stopLabs = stopRgbs.map(rgbToOklab);
  const rowGraphemes = lines.map((line) =>
    Array.from(GRAPHEME_SEGMENTER.segment(line), (s) => s.segment),
  );
  const maxCols = rowGraphemes.reduce((max, row) => Math.max(max, row.length), 0);

  return rowGraphemes.map((graphemes, r) => {
    const ny = lines.length <= 1 ? 0 : r / (lines.length - 1);
    const lightnessDelta = lines.length <= 1 ? 0 : (0.5 - ny) * 2 * verticalLightnessShift;
    const spans: GradientSpan[] = [];

    for (let c = 0; c < graphemes.length; c += 1) {
      const grapheme = graphemes[c];
      if (/\s/.test(grapheme)) {
        const prev = spans[spans.length - 1];
        if (prev && prev.color === undefined) {
          prev.text += grapheme;
        } else {
          spans.push({ text: grapheme });
        }
        continue;
      }

      const nx = maxCols <= 1 ? 0 : c / (maxCols - 1);
      const t = clamp01(xWeight * nx + yWeight * ny);
      const color = rgbToHex(samplePrecomputedOklabRgb(stopRgbs, stopLabs, t, lightnessDelta));

      const prev = spans[spans.length - 1];
      if (prev && prev.color === color) {
        prev.text += grapheme;
      } else {
        spans.push({ text: grapheme, color });
      }
    }

    return spans;
  });
}

/**
 * Render `text` with a grapheme-safe OKLab ANSI foreground gradient for a `gradient:...` spec.
 *
 * - Each SGR attribute/color is emitted as a separate escape sequence (`<= 19` chars each)
 *   to respect Ink 5's `@alcalzone/ansi-tokenize` parser slice limit.
 * - Whitespace graphemes are preserved without advancing gradient progression in per-segment
 *   mode, or advance by display column width when whole-line `startCol`/`totalCols` are set.
 * - Gracefully degrades across terminal capabilities:
 *   - `colorLevel === 3`: 24-bit truecolor (`\x1b[38;2;r;g;bm`)
 *   - `colorLevel === 2`: xterm 256-color (`\x1b[38;5;Nm`) with adjacent identical-code coalescing
 *   - `colorLevel === 1`: solid ANSI-16 foreground (`\x1b[30m..\x1b[37m` / `\x1b[90m..\x1b[97m`)
 *   - `colorLevel === 0`: plain unstyled `text`
 */
export function applyGradientAnsi(
  text: string,
  spec: string,
  options: ApplyGradientAnsiOptions,
): string {
  if (text.length === 0 || options.colorLevel === 0) {
    return text;
  }

  let prefix = '';
  if (options.bold) prefix += '\u001B[1m';
  if (options.dim) prefix += '\u001B[2m';
  if (options.italic) prefix += '\u001B[3m';
  if (options.underline) prefix += '\u001B[4m';
  const bgSgr = normalizeBgSgr(options.bgSgr);
  if (bgSgr) prefix += bgSgr;

  const stops = parseGradientSpec(spec);
  if (!stops) {
    return prefix ? `${prefix}${text}${RESET}` : text;
  }

  const graphemes = Array.from(GRAPHEME_SEGMENTER.segment(text), (s) => s.segment);
  const nonSpaceCount = graphemes.reduce((acc, g) => (/\s/.test(g) ? acc : acc + 1), 0);
  if (nonSpaceCount === 0) {
    return prefix ? `${prefix}${text}${RESET}` : text;
  }

  const stopRgbs = stops.map((s) => parseHexColor(s)!);
  const stopLabs = stopRgbs.map(rgbToOklab);

  const hasStartCol = typeof options.startCol === 'number' && Number.isFinite(options.startCol);
  const hasTotalCols = typeof options.totalCols === 'number' && Number.isFinite(options.totalCols);
  const useColumnRange = hasStartCol || hasTotalCols;

  let col = hasStartCol ? Math.max(0, options.startCol!) : 0;
  let effectiveTotalCols = 1;
  if (useColumnRange) {
    if (hasTotalCols) {
      effectiveTotalCols = Math.max(1, options.totalCols!);
    } else {
      const textCols = graphemes.reduce((acc, g) => acc + graphemeDisplayWidth(g), 0);
      effectiveTotalCols = Math.max(1, col + textCols);
    }
  }

  // Graceful 16-color degradation: emit a single ANSI-16 foreground color sampled from
  // the segment's starting position (or stop 0 in standalone mode) to avoid jarring mid-word jumps.
  if (options.colorLevel === 1) {
    const t =
      useColumnRange && effectiveTotalCols > 1 ? clamp01(col / (effectiveTotalCols - 1)) : 0;
    const rgb = samplePrecomputedOklabRgb(stopRgbs, stopLabs, t);
    const fg16 = rgbToAnsi16FgCode(rgb.r, rgb.g, rgb.b);
    return `${prefix}\u001B[${fg16}m${text}${RESET}`;
  }

  let out = prefix;
  let lastFgSgr = '';
  let nonSpaceIndex = 0;

  for (const grapheme of graphemes) {
    if (/\s/.test(grapheme)) {
      out += grapheme;
      if (useColumnRange) {
        col += graphemeDisplayWidth(grapheme);
      }
      continue;
    }

    const t = useColumnRange
      ? effectiveTotalCols <= 1
        ? 0
        : clamp01(col / (effectiveTotalCols - 1))
      : nonSpaceCount === 1
        ? 0
        : nonSpaceIndex / (nonSpaceCount - 1);

    const rgb = samplePrecomputedOklabRgb(stopRgbs, stopLabs, t);
    const fgSgr =
      options.colorLevel === 3
        ? `\u001B[38;2;${rgb.r};${rgb.g};${rgb.b}m`
        : `\u001B[38;5;${rgbToAnsi256(rgb.r, rgb.g, rgb.b)}m`;

    if (fgSgr !== lastFgSgr) {
      out += fgSgr;
      lastFgSgr = fgSgr;
    }
    out += grapheme;

    nonSpaceIndex += 1;
    if (useColumnRange) {
      col += graphemeDisplayWidth(grapheme);
    }
  }

  return `${out}${RESET}`;
}
