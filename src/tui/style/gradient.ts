/**
 * Perceptually uniform OKLab multi-stop color gradient utilities for the Ink TUI.
 *
 * Zero runtime dependencies: outputs exact `#rrggbb` hex strings that Ink 5's built-in
 * `<Text color="#rrggbb">` renders via truecolor SGR (`38;2;r;g;b`) and automatically
 * downsamples to 256-color / 16-color / plain text when `NO_COLOR` or low-color TTYs apply.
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

/**
 * Curated TUI gradient palettes inspired by `ccstatusline`'s signature `<Gradient name="retro">`
 * banner, calibrated in OKLab for vivid legibility on both dark and light terminal themes.
 */
export const GRADIENT_PALETTES = {
  /** Iconic indigo -> violet -> orchid -> rose -> coral -> tangerine -> warm gold brand sweep. */
  retro: ['#5c7cfa', '#7c6af6', '#9f67e8', '#c368c8', '#e16c9d', '#f28272', '#f5a568', '#f8d275'],
  /** Electric sky -> indigo -> violet -> luminous orchid frame for Global scope preview cards. */
  borderGlobal: ['#60a5fa', '#818cf8', '#a78bfa', '#c084fc'],
  /** Warm gold -> sunlit amber -> tangerine frame for Harness Override scope preview cards. */
  borderOverride: ['#f3c677', '#fbbf24', '#fb923c'],
  /** Cool sky -> indigo -> orchid sweep for Compare Mode header accent. */
  compareAccent: ['#38bdf8', '#818cf8', '#c084fc'],
} as const satisfies Record<string, readonly `#${string}`[]>;

export type GradientPaletteName = keyof typeof GRADIENT_PALETTES;

const GRAPHEME_SEGMENTER = new Intl.Segmenter('en', { granularity: 'grapheme' });

function clamp01(v: number): number {
  return v <= 0 ? 0 : v >= 1 ? 1 : v;
}

function clampByte(v: number): number {
  return Math.max(0, Math.min(255, Math.round(v)));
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

export function resolveGradientStops(
  palette: GradientPaletteName | readonly string[],
): `#${string}`[] {
  const raw = typeof palette === 'string' ? GRADIENT_PALETTES[palette] : palette;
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
 * Sample a multi-stop hex palette at normalized position `t` in `[0, 1]` using OKLab interpolation.
 */
export function sampleGradientHex(stops: readonly string[], t: number): `#${string}` {
  const valid = stops.map((s) => parseHexColor(s)).filter((rgb): rgb is RgbColor => rgb !== null);
  if (valid.length === 0) {
    return GRADIENT_PALETTES.retro[0];
  }
  if (valid.length === 1) {
    return rgbToHex(valid[0]);
  }

  const clamped = clamp01(t);
  const scaled = clamped * (valid.length - 1);
  const idx = Math.min(valid.length - 2, Math.floor(scaled));
  const frac = scaled - idx;

  const labA = rgbToOklab(valid[idx]);
  const labB = rgbToOklab(valid[idx + 1]);
  return rgbToHex(
    oklabToRgb({
      L: labA.L + (labB.L - labA.L) * frac,
      a: labA.a + (labB.a - labA.a) * frac,
      b: labA.b + (labB.b - labA.b) * frac,
    }),
  );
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
  palette: GradientPaletteName | readonly string[] = 'retro',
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
    const color = sampleGradientHex(stops, t);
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
