import type { CSSProperties, JSX, ReactNode } from 'react';
import {
  buildGradientSpans,
  displayWidth,
  isGradientSpec,
  normalizeRenderedLine,
  parseGradientSpec,
  POWERLINE_GLYPHS,
  resolveSemanticColor,
  sampleGradientOklabHex,
  stripAnsiCodes,
  type PowerlineStyle,
  type RenderedLine,
  type RenderedSegment,
  type ResolvedStatuslineConfig,
  type ThemePalette,
} from '../engine/preview-engine';

const GRAPHEME_SEGMENTER = new Intl.Segmenter('en', { granularity: 'grapheme' });
const SGR_REGEX = /\u001B\[([0-9;]*)m/g;
const NON_SGR_CONTROL_REGEX =
  /\u001B\][^\u0007\u001B\u009C]*(?:\u0007|\u001B\\|\u009C)?|\u001B[PX^_][^\u001B\u009C]*(?:\u001B\\|\u009C)?|\u001B\[[0-?]*[ -/]*[@-ln-~]|[\u0000-\u001A\u001C-\u001F\u007F-\u009F]/g;

const ANSI16_HEX: Record<number, string> = {
  0: '#1e2430',
  1: '#e06c75',
  2: '#98c379',
  3: '#e5c07b',
  4: '#61afef',
  5: '#c678dd',
  6: '#56b6c2',
  7: '#dcdfe4',
  8: '#636d83',
  9: '#ff7b86',
  10: '#a6e3a1',
  11: '#f9e2af',
  12: '#89b4fa',
  13: '#d8a6ff',
  14: '#89dceb',
  15: '#f8fafc',
};

const NAMED_CSS_COLORS: Record<string, string> = {
  black: ANSI16_HEX[0],
  red: ANSI16_HEX[1],
  green: ANSI16_HEX[2],
  yellow: ANSI16_HEX[3],
  blue: ANSI16_HEX[4],
  magenta: ANSI16_HEX[5],
  cyan: ANSI16_HEX[6],
  white: ANSI16_HEX[7],
  gray: ANSI16_HEX[8],
  grey: ANSI16_HEX[8],
  brightblack: ANSI16_HEX[8],
  brightred: ANSI16_HEX[9],
  brightgreen: ANSI16_HEX[10],
  brightyellow: ANSI16_HEX[11],
  brightblue: ANSI16_HEX[12],
  brightmagenta: ANSI16_HEX[13],
  brightcyan: ANSI16_HEX[14],
  brightwhite: ANSI16_HEX[15],
};

const CUBE_LEVELS = [0, 95, 135, 175, 215, 255] as const;

function ansi256ToHex(index: number): string {
  const idx = Math.max(0, Math.min(255, Math.floor(index)));
  if (idx < 16) {
    return ANSI16_HEX[idx] ?? '#e6edf5';
  }
  if (idx >= 232) {
    const v = 8 + (idx - 232) * 10;
    const h = v.toString(16).padStart(2, '0');
    return `#${h}${h}${h}`;
  }
  const c = idx - 16;
  const r = CUBE_LEVELS[Math.floor(c / 36)] ?? 0;
  const g = CUBE_LEVELS[Math.floor((c % 36) / 6)] ?? 0;
  const b = CUBE_LEVELS[c % 6] ?? 0;
  const toH = (n: number) => n.toString(16).padStart(2, '0');
  return `#${toH(r)}${toH(g)}${toH(b)}`;
}

function resolveCssColor(color: string | undefined, theme: ThemePalette): string | undefined {
  if (!color) {
    return undefined;
  }
  const trimmed = color.trim();
  if (!trimmed || isGradientSpec(trimmed)) {
    return undefined;
  }
  const semantic = resolveSemanticColor(trimmed, theme);
  if (!semantic) {
    return undefined;
  }
  const val = semantic.trim();
  if (/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(val)) {
    return val;
  }
  const ansi256Match = /^(?:ansi256:)?(\d{1,3})$/i.exec(val);
  if (ansi256Match) {
    const n = Number.parseInt(ansi256Match[1], 10);
    if (n >= 0 && n <= 255) {
      return ansi256ToHex(n);
    }
  }
  const lowered = val
    .toLowerCase()
    .replace(/^bg/, '')
    .replace(/[-_\s]/g, '');
  if (lowered in NAMED_CSS_COLORS) {
    return NAMED_CSS_COLORS[lowered];
  }
  return val;
}

function isSameColorSpec(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) {
    return false;
  }
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

function isProtectedBadgeSegment(
  seg: RenderedSegment,
  config: ResolvedStatuslineConfig,
): boolean {
  if (seg.widgetType === 'config-warning') {
    return true;
  }
  if (
    seg.bg &&
    !config.globalBg &&
    seg.fg &&
    !isSameColorSpec(seg.fg, config.globalFg) &&
    !isGradientSpec(seg.fg)
  ) {
    return true;
  }
  return false;
}

function usesWholeLineGradient(seg: RenderedSegment, config: ResolvedStatuslineConfig): boolean {
  if (seg.kind !== 'widget' || seg.rawAnsi || seg.runsColored) {
    return false;
  }
  if (!isGradientSpec(config.globalFg)) {
    return false;
  }
  if (isProtectedBadgeSegment(seg, config)) {
    return false;
  }
  if (seg.fg && isGradientSpec(seg.fg) && !isSameColorSpec(seg.fg, config.globalFg)) {
    return false;
  }
  return true;
}

/* ==========================================================================
   Zero-Tofu Nerd Font PUA Inline Vector Glyphs (1em currentColor)
   Covers all 6 Nerd PUA codepoints used across xstatusline emoji+nerd icons:
   \uE0A0 git branch, \uF407 PR, \uE62B Vim, \uF401 repo, \uF417 commit, \uF402 fork
   ========================================================================== */

const NERD_PUA_SET = new Set(['\uE0A0', '\uF407', '\uE62B', '\uF401', '\uF417', '\uF402']);

function NerdGlyphSvg({ char }: { char: string }): JSX.Element | null {
  switch (char) {
    // Git branch (\uE0A0)
    case '\uE0A0':
      return (
        <svg
          className="xsl-nerd-glyph"
          viewBox="0 0 16 16"
          width="1em"
          height="1em"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.65"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <circle cx="5" cy="3.5" r="1.8" />
          <circle cx="5" cy="12.5" r="1.8" />
          <circle cx="11.5" cy="6" r="1.8" />
          <path d="M5 5.3v5.4" />
          <path d="M5 10.7c0-2.6 1.8-3.6 4.7-4.2" />
        </svg>
      );
    // Pull Request (\uF407)
    case '\uF407':
      return (
        <svg
          className="xsl-nerd-glyph"
          viewBox="0 0 16 16"
          width="1em"
          height="1em"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <circle cx="4.5" cy="3.5" r="1.75" />
          <circle cx="4.5" cy="12.5" r="1.75" />
          <circle cx="11.5" cy="12.5" r="1.75" />
          <path d="M4.5 5.25v5.5" />
          <path d="M8.5 3.5h1.5a1.5 1.5 0 0 1 1.5 1.5v5.75" />
          <path d="M9.6 2 8 3.5 9.6 5" />
        </svg>
      );
    // Vim (\uE62B)
    case '\uE62B':
      return (
        <svg
          className="xsl-nerd-glyph"
          viewBox="0 0 16 16"
          width="1em"
          height="1em"
          fill="none"
          aria-hidden="true"
        >
          <path
            d="M8 1.4 14.6 8 8 14.6 1.4 8 8 1.4Z"
            stroke="currentColor"
            strokeWidth="1.35"
            opacity="0.72"
          />
          <path
            d="M4.6 4.7h2.7v1.1H6.6v3.7l3.3-3.7H9.1V4.7h2.7v1.1l-4.5 5.5H5.4V5.8h-.8V4.7Z"
            fill="currentColor"
          />
        </svg>
      );
    // Repo (\uF401)
    case '\uF401':
      return (
        <svg
          className="xsl-nerd-glyph"
          viewBox="0 0 16 16"
          width="1em"
          height="1em"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M3.2 2.4h8.6a1.2 1.2 0 0 1 1.2 1.2v9.2a.8.8 0 0 1-.8.8H4.4a1.2 1.2 0 0 1-1.2-1.2V2.4Z" />
          <path d="M3.2 10.8h9.8" />
          <path d="M5.6 5.2h4.4" />
          <path d="M5.6 7.8h3" />
        </svg>
      );
    // Commit (\uF417)
    case '\uF417':
      return (
        <svg
          className="xsl-nerd-glyph"
          viewBox="0 0 16 16"
          width="1em"
          height="1em"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.65"
          strokeLinecap="round"
          aria-hidden="true"
        >
          <circle cx="8" cy="8" r="2.7" />
          <path d="M8 1.6v3.7M8 10.7v3.7" />
        </svg>
      );
    // Fork (\uF402)
    case '\uF402':
      return (
        <svg
          className="xsl-nerd-glyph"
          viewBox="0 0 16 16"
          width="1em"
          height="1em"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <circle cx="4.5" cy="3.5" r="1.7" />
          <circle cx="11.5" cy="3.5" r="1.7" />
          <circle cx="8" cy="12.5" r="1.7" />
          <path d="M4.5 5.2c0 2.3 3.5 2.1 3.5 5.6" />
          <path d="M11.5 5.2c0 2.3-3.5 2.1-3.5 5.6" />
        </svg>
      );
    default:
      return null;
  }
}

function renderChunkWithNerdSvgs(text: string, keyPrefix: string): ReactNode {
  let hasPua = false;
  for (const ch of text) {
    if (NERD_PUA_SET.has(ch)) {
      hasPua = true;
      break;
    }
  }
  if (!hasPua) {
    return text;
  }

  const out: ReactNode[] = [];
  let buf = '';
  let idx = 0;

  for (const ch of text) {
    if (NERD_PUA_SET.has(ch)) {
      if (buf) {
        out.push(buf);
        buf = '';
      }
      out.push(<NerdGlyphSvg key={`${keyPrefix}-g-${idx}`} char={ch} />);
      idx += 1;
    } else {
      buf += ch;
    }
  }
  if (buf) {
    out.push(buf);
  }
  return out;
}

/* ==========================================================================
   Balanced Parenthesis Splitter (`dim: 'parens'`)
   ========================================================================== */

interface ParenRun {
  text: string;
  inParens: boolean;
}

function splitParensRuns(text: string): ParenRun[] {
  if (!text) {
    return [];
  }
  if (!text.includes('(') || !text.includes(')')) {
    return [{ text, inParens: false }];
  }

  const runs: ParenRun[] = [];
  let plainStart = 0;
  let i = 0;

  while (i < text.length) {
    if (text[i] === '(') {
      let depth = 0;
      let end = -1;
      for (let j = i; j < text.length; j += 1) {
        if (text[j] === '(') {
          depth += 1;
        } else if (text[j] === ')') {
          depth -= 1;
          if (depth === 0) {
            end = j;
            break;
          }
        }
      }
      if (end !== -1) {
        if (i > plainStart) {
          runs.push({ text: text.slice(plainStart, i), inParens: false });
        }
        runs.push({ text: text.slice(i, end + 1), inParens: true });
        i = end + 1;
        plainStart = i;
        continue;
      }
    }
    i += 1;
  }

  if (plainStart < text.length) {
    runs.push({ text: text.slice(plainStart), inParens: false });
  }
  return runs;
}

function buildParenMask(text: string): boolean[] {
  const runs = splitParensRuns(text);
  const mask: boolean[] = [];
  for (const run of runs) {
    const graphemes = Array.from(GRAPHEME_SEGMENTER.segment(run.text), (s) => s.segment);
    for (let k = 0; k < graphemes.length; k += 1) {
      mask.push(run.inParens);
    }
  }
  return mask;
}

/* ==========================================================================
   ANSI SGR Inline Run Parser (for `runsColored` / `rawAnsi` widgets)
   ========================================================================== */

interface SgrStyleState {
  fg?: string;
  bg?: string;
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  underline?: boolean;
}

interface ParsedSgrRun {
  text: string;
  style: SgrStyleState;
}

function parseSgrRuns(raw: string): ParsedSgrRun[] {
  const cleaned = raw.replace(NON_SGR_CONTROL_REGEX, '');
  const runs: ParsedSgrRun[] = [];
  const state: SgrStyleState = {};
  let lastIndex = 0;

  SGR_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = SGR_REGEX.exec(cleaned)) !== null) {
    if (match.index > lastIndex) {
      runs.push({
        text: cleaned.slice(lastIndex, match.index),
        style: { ...state },
      });
    }
    const rawParams = match[1];
    const codes = rawParams === '' ? [0] : rawParams.split(';').map((p) => Number.parseInt(p || '0', 10));
    for (let i = 0; i < codes.length; i += 1) {
      const code = codes[i];
      if (code === 0) {
        delete state.fg;
        delete state.bg;
        state.bold = false;
        state.dim = false;
        state.italic = false;
        state.underline = false;
      } else if (code === 1) {
        state.bold = true;
      } else if (code === 2) {
        state.dim = true;
      } else if (code === 3) {
        state.italic = true;
      } else if (code === 4) {
        state.underline = true;
      } else if (code === 22) {
        state.bold = false;
        state.dim = false;
      } else if (code === 23) {
        state.italic = false;
      } else if (code === 24) {
        state.underline = false;
      } else if (code === 39) {
        delete state.fg;
      } else if (code === 49) {
        delete state.bg;
      } else if (code >= 30 && code <= 37) {
        state.fg = ANSI16_HEX[code - 30];
      } else if (code >= 90 && code <= 97) {
        state.fg = ANSI16_HEX[code - 90 + 8];
      } else if (code >= 40 && code <= 47) {
        state.bg = ANSI16_HEX[code - 40];
      } else if (code >= 100 && code <= 107) {
        state.bg = ANSI16_HEX[code - 100 + 8];
      } else if ((code === 38 || code === 48) && i + 2 < codes.length && codes[i + 1] === 5) {
        const hex = ansi256ToHex(codes[i + 2]);
        if (code === 38) state.fg = hex;
        else state.bg = hex;
        i += 2;
      } else if ((code === 38 || code === 48) && i + 4 < codes.length && codes[i + 1] === 2) {
        const toH = (v: number) => Math.max(0, Math.min(255, v)).toString(16).padStart(2, '0');
        const hex = `#${toH(codes[i + 2])}${toH(codes[i + 3])}${toH(codes[i + 4])}`;
        if (code === 38) state.fg = hex;
        else state.bg = hex;
        i += 4;
      }
    }
    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < cleaned.length) {
    runs.push({
      text: cleaned.slice(lastIndex),
      style: { ...state },
    });
  }
  return runs;
}

/* ==========================================================================
   Geometric Inline SVG Powerline Caps & Dividers (Zero-Seam Retina Crisp)
   ========================================================================== */

function PowerlineStartCap({
  style,
  fill,
}: {
  style: PowerlineStyle;
  fill: string;
}): JSX.Element | null {
  if (style === 'none' || style === 'thin') {
    return null;
  }
  return (
    <svg
      className="xsl-pl-cap xsl-pl-cap-start"
      viewBox="0 0 10 24"
      preserveAspectRatio="none"
      shapeRendering="geometricPrecision"
      aria-hidden="true"
    >
      {style === 'arrow' && <polygon points="10.6,0 0,12 10.6,24" fill={fill} />}
      {style === 'round' && (
        <path d="M10.6,0 C3.6,0 0,5.2 0,12 C0,18.8 3.6,24 10.6,24 Z" fill={fill} />
      )}
      {style === 'slant' && <polygon points="10.6,0 10.6,24 0,24" fill={fill} />}
    </svg>
  );
}

function PowerlineEndCap({
  style,
  fill,
}: {
  style: PowerlineStyle;
  fill: string;
}): JSX.Element | null {
  if (style === 'none' || style === 'thin') {
    return null;
  }
  return (
    <svg
      className="xsl-pl-cap xsl-pl-cap-end"
      viewBox="0 0 10 24"
      preserveAspectRatio="none"
      shapeRendering="geometricPrecision"
      aria-hidden="true"
    >
      {style === 'arrow' && <polygon points="-0.6,0 10,12 -0.6,24" fill={fill} />}
      {style === 'round' && (
        <path d="M-0.6,0 C6.4,0 10,5.2 10,12 C10,18.8 6.4,24 -0.6,24 Z" fill={fill} />
      )}
      {style === 'slant' && <polygon points="-0.6,0 10,24 -0.6,24" fill={fill} />}
    </svg>
  );
}

function PowerlineDivider({
  style,
  leftBg,
  rightBg,
  separatorColor,
  isRightSide,
}: {
  style: PowerlineStyle;
  leftBg: string;
  rightBg: string;
  separatorColor: string;
  isRightSide: boolean;
}): JSX.Element | null {
  if (style === 'none') {
    return null;
  }

  const sameBg = leftBg.toLowerCase() === rightBg.toLowerCase();
  const isThin = style === 'thin' || sameBg;

  if (isThin) {
    return (
      <svg
        className="xsl-pl-div"
        viewBox="0 0 10 24"
        preserveAspectRatio="none"
        shapeRendering="geometricPrecision"
        aria-hidden="true"
      >
        {/* Split backgrounds cleanly along the divider geometry */}
        {isRightSide ? (
          <>
            <rect x="-0.6" y="0" width="11.2" height="24" fill={leftBg} />
            {style === 'round' ? (
              <>
                <path d="M10.6,0 C4,0 1.4,5.2 1.4,12 C1.4,18.8 4,24 10.6,24 Z" fill={rightBg} />
                <path
                  d="M9,0.5 C3.8,1.6 1.4,6 1.4,12 C1.4,18 3.8,22.4 9,23.5"
                  fill="none"
                  stroke={separatorColor}
                  strokeWidth="1.25"
                  vectorEffect="non-scaling-stroke"
                />
              </>
            ) : style === 'slant' ? (
              <>
                <polygon points="9.2,0 10.6,0 10.6,24 0.8,24" fill={rightBg} />
                <line
                  x1="9.2"
                  y1="0"
                  x2="0.8"
                  y2="24"
                  stroke={separatorColor}
                  strokeWidth="1.25"
                  vectorEffect="non-scaling-stroke"
                />
              </>
            ) : (
              <>
                <polygon points="8.8,0 10.6,0 10.6,24 8.8,24 1.6,12" fill={rightBg} />
                <polyline
                  points="8.8,0.5 1.6,12 8.8,23.5"
                  fill="none"
                  stroke={separatorColor}
                  strokeWidth="1.25"
                  vectorEffect="non-scaling-stroke"
                />
              </>
            )}
          </>
        ) : (
          <>
            <rect x="-0.6" y="0" width="11.2" height="24" fill={rightBg} />
            {style === 'round' ? (
              <>
                <path d="M-0.6,0 C6,0 8.6,5.2 8.6,12 C8.6,18.8 6,24 -0.6,24 Z" fill={leftBg} />
                <path
                  d="M1,0.5 C6.2,1.6 8.6,6 8.6,12 C8.6,18 6.2,22.4 1,23.5"
                  fill="none"
                  stroke={separatorColor}
                  strokeWidth="1.25"
                  vectorEffect="non-scaling-stroke"
                />
              </>
            ) : style === 'slant' ? (
              <>
                <polygon points="-0.6,0 0.8,0 9.2,24 -0.6,24" fill={leftBg} />
                <line
                  x1="0.8"
                  y1="0"
                  x2="9.2"
                  y2="24"
                  stroke={separatorColor}
                  strokeWidth="1.25"
                  vectorEffect="non-scaling-stroke"
                />
              </>
            ) : (
              <>
                <polygon points="-0.6,0 1.2,0 8.4,12 1.2,24 -0.6,24" fill={leftBg} />
                <polyline
                  points="1.2,0.5 8.4,12 1.2,23.5"
                  fill="none"
                  stroke={separatorColor}
                  strokeWidth="1.25"
                  vectorEffect="non-scaling-stroke"
                />
              </>
            )}
          </>
        )}
      </svg>
    );
  }

  return (
    <svg
      className="xsl-pl-div"
      viewBox="0 0 10 24"
      preserveAspectRatio="none"
      shapeRendering="geometricPrecision"
      aria-hidden="true"
    >
      {isRightSide ? (
        <>
          <rect x="-0.6" y="0" width="11.2" height="24" fill={leftBg} />
          {style === 'arrow' && <polygon points="10.6,0 0,12 10.6,24" fill={rightBg} />}
          {style === 'round' && (
            <path d="M10.6,0 C3.6,0 0,5.2 0,12 C0,18.8 3.6,24 10.6,24 Z" fill={rightBg} />
          )}
          {style === 'slant' && <polygon points="10.6,0 10.6,24 0,24" fill={rightBg} />}
        </>
      ) : (
        <>
          <rect x="-0.6" y="0" width="11.2" height="24" fill={rightBg} />
          {style === 'arrow' && <polygon points="-0.6,0 10,12 -0.6,24" fill={leftBg} />}
          {style === 'round' && (
            <path d="M-0.6,0 C6.4,0 10,5.2 10,12 C10,18.8 6.4,24 -0.6,24 Z" fill={leftBg} />
          )}
          {style === 'slant' && <polygon points="-0.6,0 10,24 -0.6,24" fill={leftBg} />}
        </>
      )}
    </svg>
  );
}

/* ==========================================================================
   Line Item Grouping & Whole-Line Gradient Coordinate Mapping
   ========================================================================== */

interface WidgetPill {
  kind: 'pill';
  items: RenderedSegment[];
}

interface SepItem {
  kind: 'separator';
  segment: RenderedSegment;
}

interface FlexItem {
  kind: 'flex';
  segment: RenderedSegment;
}

type LineItem = WidgetPill | SepItem | FlexItem;

function groupSegmentsIntoItems(line: RenderedLine): LineItem[] {
  const normalized = normalizeRenderedLine(line);
  const items: LineItem[] = [];
  const segs = normalized.segments;
  let i = 0;

  while (i < segs.length) {
    const seg = segs[i];
    if (seg.kind === 'separator') {
      items.push({ kind: 'separator', segment: seg });
      i += 1;
      continue;
    }
    if (seg.kind === 'flex') {
      items.push({ kind: 'flex', segment: seg });
      i += 1;
      continue;
    }

    const group: RenderedSegment[] = [seg];
    while (group[group.length - 1].mergeWithNext && i + 1 < segs.length) {
      const next = segs[i + 1];
      if (next.kind !== 'widget') {
        break;
      }
      group.push(next);
      i += 1;
    }
    items.push({ kind: 'pill', items: group });
    i += 1;
  }

  return items;
}

function resolvePaddingWidths(config: ResolvedStatuslineConfig): {
  leftPadWidth: number;
  rightPadWidth: number;
} {
  const pad = config.defaultPadding ?? ' ';
  if (!pad) {
    return { leftPadWidth: 0, rightPadWidth: 0 };
  }
  const padW = displayWidth(pad);
  const side = config.defaultPaddingSide ?? 'both';
  return {
    leftPadWidth: side === 'right' ? 0 : padW,
    rightPadWidth: side === 'left' ? 0 : padW,
  };
}

function measureSegmentWidth(seg: RenderedSegment): number {
  return displayWidth(stripAnsiCodes(seg.text));
}

function computeFlexGaps(runWidths: number[], targetWidth: number): number[] {
  const gapCount = runWidths.length - 1;
  if (gapCount <= 0) {
    return [];
  }
  const contentWidth = runWidths.reduce((sum, w) => sum + w, 0);
  const hasLeadingEmpty = runWidths[0] === 0;
  const minGapTotal = hasLeadingEmpty ? gapCount - 1 : gapCount;
  const remaining = Math.max(minGapTotal, targetWidth - contentWidth);

  const gaps: number[] = [];
  if (hasLeadingEmpty && remaining < gapCount) {
    for (let r = 0; r < gapCount; r += 1) {
      gaps.push(r === 0 ? 0 : 1);
    }
  } else {
    const baseGap = Math.floor(remaining / gapCount);
    const extraGap = remaining % gapCount;
    for (let r = 0; r < gapCount; r += 1) {
      const minForSlot = hasLeadingEmpty && r === 0 ? 0 : 1;
      gaps.push(Math.max(minForSlot, baseGap + (r < extraGap ? 1 : 0)));
    }
  }
  return gaps;
}

interface WholeLineGradCoord {
  startCol: number;
  totalCols: number;
  width: number;
}

function measureRunsAndCollectGradients(
  runs: LineItem[][],
  config: ResolvedStatuslineConfig,
): {
  runWidths: number[];
  collectedByRun: Array<Array<{ seg: RenderedSegment; relCol: number; width: number }>>;
} {
  const usePowerline = config.powerline.enabled && config.colorLevel !== 'none';
  const glyphs = POWERLINE_GLYPHS[config.powerline.style];
  const useGlyphs = config.powerline.style !== 'none';
  const startCap =
    config.powerline.startCap !== undefined ? config.powerline.startCap : glyphs.startCap;
  const endCap = config.powerline.endCap !== undefined ? config.powerline.endCap : glyphs.endCap;
  const { leftPadWidth, rightPadWidth } = resolvePaddingWidths(config);
  const defaultSepWidth = config.defaultSeparator ? displayWidth(config.defaultSeparator) : 0;

  const runWidths: number[] = [];
  const collectedByRun: Array<Array<{ seg: RenderedSegment; relCol: number; width: number }>> = [];

  for (const run of runs) {
    const spans: Array<{ seg: RenderedSegment; relCol: number; width: number }> = [];
    collectedByRun.push(spans);
    if (run.length === 0) {
      runWidths.push(0);
      continue;
    }

    let cursor = 0;
    if (usePowerline) {
      const pills = run.filter((item): item is WidgetPill => item.kind === 'pill');
      if (pills.length === 0) {
        runWidths.push(0);
        continue;
      }
      if (useGlyphs && startCap) {
        cursor += Math.max(1, displayWidth(startCap));
      }
      for (let p = 0; p < pills.length; p += 1) {
        const pill = pills[p];
        cursor += leftPadWidth;
        for (let k = 0; k < pill.items.length; k += 1) {
          const seg = pill.items[k];
          const w = measureSegmentWidth(seg);
          if (usesWholeLineGradient(seg, config)) {
            spans.push({ seg, relCol: cursor, width: w });
          }
          cursor += w;
          if (k < pill.items.length - 1 && !seg.mergeNoPad) {
            cursor += 1;
          }
        }
        cursor += rightPadWidth;
        if (p < pills.length - 1 && useGlyphs) {
          cursor += 1;
        }
      }
      if (useGlyphs && endCap) {
        cursor += Math.max(1, displayWidth(endCap));
      }
    } else {
      for (let i = 0; i < run.length; i += 1) {
        const item = run[i];
        if (item.kind === 'separator') {
          cursor += measureSegmentWidth(item.segment);
          continue;
        }
        if (item.kind === 'pill') {
          const explicitBg = item.items.find((s) => s.bg)?.bg ?? config.globalBg;
          if (explicitBg && config.colorLevel !== 'none') {
            cursor += leftPadWidth;
          }
          for (let k = 0; k < item.items.length; k += 1) {
            const seg = item.items[k];
            const w = measureSegmentWidth(seg);
            if (usesWholeLineGradient(seg, config)) {
              spans.push({ seg, relCol: cursor, width: w });
            }
            cursor += w;
            if (k < item.items.length - 1 && !seg.mergeNoPad) {
              cursor += 1;
            }
          }
          if (explicitBg && config.colorLevel !== 'none') {
            cursor += rightPadWidth;
          }
          const next = run[i + 1];
          if (next && next.kind === 'pill' && defaultSepWidth > 0) {
            cursor += defaultSepWidth;
          }
        }
      }
    }
    runWidths.push(cursor);
  }

  return { runWidths, collectedByRun };
}

function computeWholeLineGradientCoords(
  runs: LineItem[][],
  config: ResolvedStatuslineConfig,
  targetWidth: number,
): Map<RenderedSegment, WholeLineGradCoord> | undefined {
  if (!isGradientSpec(config.globalFg) || config.colorLevel === 'none') {
    return undefined;
  }

  const { runWidths, collectedByRun } = measureRunsAndCollectGradients(runs, config);
  const gaps = computeFlexGaps(runWidths, targetWidth);

  let minCol = Infinity;
  let maxEnd = 0;
  const positioned: Array<{ seg: RenderedSegment; absCol: number; width: number }> = [];
  let runOffset = 0;

  for (let r = 0; r < collectedByRun.length; r += 1) {
    for (const span of collectedByRun[r]) {
      const absCol = runOffset + span.relCol;
      const absEnd = absCol + span.width;
      if (absCol < minCol) minCol = absCol;
      if (absEnd > maxEnd) maxEnd = absEnd;
      positioned.push({ seg: span.seg, absCol, width: span.width });
    }
    runOffset += runWidths[r] + (r < gaps.length ? gaps[r] : 0);
  }

  if (positioned.length === 0) {
    return undefined;
  }

  const totalCols = Math.max(1, maxEnd - minCol);
  const map = new Map<RenderedSegment, WholeLineGradCoord>();
  for (const entry of positioned) {
    map.set(entry.seg, { startCol: entry.absCol - minCol, totalCols, width: entry.width });
  }
  return map;
}

function resolveInheritedSeparatorColor(
  prevSeg: RenderedSegment,
  explicitBg: string | undefined,
  config: ResolvedStatuslineConfig,
  theme: ThemePalette,
  wholeLineCoords: Map<RenderedSegment, WholeLineGradCoord> | undefined,
): string {
  if (usesWholeLineGradient(prevSeg, config) && isGradientSpec(config.globalFg)) {
    const stops = parseGradientSpec(config.globalFg!);
    if (stops && stops.length > 0) {
      const coord = wholeLineCoords?.get(prevSeg);
      if (coord) {
        const endCol = coord.startCol + Math.max(0, coord.width - 1);
        const t = coord.totalCols <= 1 ? 0 : Math.min(1, endCol / (coord.totalCols - 1));
        return sampleGradientOklabHex(stops, t);
      }
      return sampleGradientOklabHex(stops, 1);
    }
  }

  if (isGradientSpec(prevSeg.fg)) {
    const stops = parseGradientSpec(prevSeg.fg!);
    if (stops && stops.length > 0) {
      return sampleGradientOklabHex(stops, 1);
    }
  }

  // Protected badges (e.g. `✻ CC` dark text on light bg) use their badge surface hue
  // for an unboxed plain separator so it stays high-contrast against dark terminals.
  if (explicitBg && isProtectedBadgeSegment(prevSeg, config)) {
    return explicitBg;
  }

  const rawFg = prevSeg.fg ?? config.globalFg;
  if (isGradientSpec(rawFg)) {
    const stops = parseGradientSpec(rawFg!);
    if (stops && stops.length > 0) {
      return sampleGradientOklabHex(stops, 1);
    }
  }

  return resolveCssColor(rawFg, theme) ?? theme.fg;
}

/* ==========================================================================
   Segment Text Renderer (Solid / Per-Widget OKLab / Whole-Line OKLab / SGR)
   ========================================================================== */

function renderGradientTextNodes(
  text: string,
  spec: string,
  dimMode: RenderedSegment['dim'],
  keyPrefix: string,
  wholeLineCoord?: WholeLineGradCoord,
): ReactNode {
  const stops = parseGradientSpec(spec);
  if (!stops || stops.length === 0) {
    return renderChunkWithNerdSvgs(text, keyPrefix);
  }

  const graphemes = Array.from(GRAPHEME_SEGMENTER.segment(text), (s) => s.segment);
  const parenMask = dimMode === 'parens' ? buildParenMask(text) : null;

  // Whole-line gradient: sample exact horizontal position across entire line span
  if (wholeLineCoord) {
    const coalesced: Array<{ text: string; color?: string; dimParen: boolean }> = [];
    let col = wholeLineCoord.startCol;
    const denom = Math.max(1, wholeLineCoord.totalCols - 1);

    for (let i = 0; i < graphemes.length; i += 1) {
      const g = graphemes[i];
      const dimParen = Boolean(parenMask && parenMask[i]);
      const gw = Math.max(1, displayWidth(g));
      if (/\s/.test(g)) {
        const prev = coalesced[coalesced.length - 1];
        if (prev && prev.color === undefined && prev.dimParen === dimParen) {
          prev.text += g;
        } else {
          coalesced.push({ text: g, color: undefined, dimParen });
        }
        col += gw;
        continue;
      }
      const t = Math.max(0, Math.min(1, col / denom));
      const color = sampleGradientOklabHex(stops, t);
      col += gw;

      const prev = coalesced[coalesced.length - 1];
      if (prev && prev.color === color && prev.dimParen === dimParen) {
        prev.text += g;
      } else {
        coalesced.push({ text: g, color, dimParen });
      }
    }

    return coalesced.map((run, idx) => (
      <span
        key={`${keyPrefix}-wl-${idx}`}
        className={run.dimParen ? 'xsl-seg-dim-paren' : undefined}
        style={run.color ? { color: run.color } : undefined}
      >
        {renderChunkWithNerdSvgs(run.text, `${keyPrefix}-wl-${idx}`)}
      </span>
    ));
  }

  // Per-widget gradient via real `buildGradientSpans`
  if (dimMode !== 'parens') {
    const spans = buildGradientSpans(text, stops);
    return spans.map((sp, idx) => (
      <span key={`${keyPrefix}-g-${idx}`} style={sp.color ? { color: sp.color } : undefined}>
        {renderChunkWithNerdSvgs(sp.text, `${keyPrefix}-g-${idx}`)}
      </span>
    ));
  }

  // Per-widget gradient + dim:'parens'
  const nonSpaceTotal = graphemes.reduce((acc, g) => (/\s/.test(g) ? acc : acc + 1), 0);
  const coalesced: Array<{ text: string; color?: string; dimParen: boolean }> = [];
  let nonSpaceIdx = 0;

  for (let i = 0; i < graphemes.length; i += 1) {
    const g = graphemes[i];
    const dimParen = Boolean(parenMask && parenMask[i]);
    if (/\s/.test(g)) {
      const prev = coalesced[coalesced.length - 1];
      if (prev && prev.color === undefined && prev.dimParen === dimParen) {
        prev.text += g;
      } else {
        coalesced.push({ text: g, color: undefined, dimParen });
      }
      continue;
    }
    const t = nonSpaceTotal <= 1 ? 0 : nonSpaceIdx / (nonSpaceTotal - 1);
    const color = sampleGradientOklabHex(stops, t);
    nonSpaceIdx += 1;

    const prev = coalesced[coalesced.length - 1];
    if (prev && prev.color === color && prev.dimParen === dimParen) {
      prev.text += g;
    } else {
      coalesced.push({ text: g, color, dimParen });
    }
  }

  return coalesced.map((run, idx) => (
    <span
      key={`${keyPrefix}-gp-${idx}`}
      className={run.dimParen ? 'xsl-seg-dim-paren' : undefined}
      style={run.color ? { color: run.color } : undefined}
    >
      {renderChunkWithNerdSvgs(run.text, `${keyPrefix}-gp-${idx}`)}
    </span>
  ));
}

function renderSegmentContent(
  seg: RenderedSegment,
  config: ResolvedStatuslineConfig,
  theme: ThemePalette,
  wholeLineCoords: Map<RenderedSegment, WholeLineGradCoord> | undefined,
  keyPrefix: string,
): JSX.Element {
  const isBold = Boolean(seg.bold ?? config.globalBold);
  const isWholeDim = seg.dim === true;

  // Embedded ANSI SGR text (e.g. effort levelColors, claude-status sparkline, rawAnsi)
  if ((seg.runsColored || seg.rawAnsi) && seg.text.includes('\u001B[')) {
    const runs = parseSgrRuns(seg.text);
    const baseFg = resolveCssColor(seg.fg, theme) ?? theme.fg;
    return (
      <span
        className={`xsl-seg${isBold ? ' xsl-seg-bold' : ''}${isWholeDim ? ' xsl-seg-dim' : ''}`}
        style={{
          color: baseFg,
          fontWeight: isBold ? 700 : 400,
          fontStyle: seg.italic ? 'italic' : undefined,
          textDecoration: seg.underline ? 'underline' : undefined,
        }}
      >
        {runs.map((r, idx) => (
          <span
            key={`${keyPrefix}-sgr-${idx}`}
            style={{
              color: r.style.fg,
              backgroundColor: r.style.bg,
              fontWeight: r.style.bold ? 700 : undefined,
              opacity: r.style.dim ? 0.56 : undefined,
              fontStyle: r.style.italic ? 'italic' : undefined,
              textDecoration: r.style.underline ? 'underline' : undefined,
            }}
          >
            {renderChunkWithNerdSvgs(r.text, `${keyPrefix}-sgr-${idx}`)}
          </span>
        ))}
      </span>
    );
  }

  const cleanText = seg.text.replace(SGR_REGEX, '').replace(NON_SGR_CONTROL_REGEX, '');
  const wholeLine = usesWholeLineGradient(seg, config);
  const fgSpec = wholeLine ? config.globalFg! : (seg.fg ?? config.globalFg ?? theme.fg);

  const baseStyle: CSSProperties = {
    fontWeight: isBold ? 700 : 400,
    fontStyle: seg.italic ? 'italic' : undefined,
    textDecoration: seg.underline ? 'underline' : undefined,
  };

  if (isGradientSpec(fgSpec)) {
    const coord = wholeLine ? wholeLineCoords?.get(seg) : undefined;
    return (
      <span
        className={`xsl-seg${isBold ? ' xsl-seg-bold' : ''}${isWholeDim ? ' xsl-seg-dim' : ''}`}
        style={baseStyle}
      >
        {renderGradientTextNodes(cleanText, fgSpec, seg.dim, keyPrefix, coord)}
      </span>
    );
  }

  const cssFg = resolveCssColor(fgSpec, theme) ?? theme.fg;
  baseStyle.color = cssFg;

  if (seg.dim === 'parens') {
    const parenRuns = splitParensRuns(cleanText);
    return (
      <span className={`xsl-seg${isBold ? ' xsl-seg-bold' : ''}`} style={baseStyle}>
        {parenRuns.map((pr, idx) =>
          pr.inParens ? (
            <span key={`${keyPrefix}-p-${idx}`} className="xsl-seg-dim-paren">
              {renderChunkWithNerdSvgs(pr.text, `${keyPrefix}-p-${idx}`)}
            </span>
          ) : (
            <span key={`${keyPrefix}-o-${idx}`}>
              {renderChunkWithNerdSvgs(pr.text, `${keyPrefix}-o-${idx}`)}
            </span>
          ),
        )}
      </span>
    );
  }

  return (
    <span
      className={`xsl-seg${isBold ? ' xsl-seg-bold' : ''}${isWholeDim ? ' xsl-seg-dim' : ''}`}
      style={baseStyle}
    >
      {renderChunkWithNerdSvgs(cleanText, keyPrefix)}
    </span>
  );
}

/* ==========================================================================
   Public Export 1: Full Multi-Line StatuslineView Renderer
   ========================================================================== */

export function StatuslineView({
  lines,
  theme,
  config,
  maxCols,
  compact,
}: {
  lines: RenderedLine[];
  theme: ThemePalette;
  config: ResolvedStatuslineConfig;
  maxCols?: number;
  compact?: boolean;
}): JSX.Element {
  const bgs = theme.segmentBgs.length > 0 ? theme.segmentBgs : [theme.surface];
  const powerlineEnabled = config.powerline.enabled && config.colorLevel !== 'none';
  const plStyle = config.powerline.style;
  const glyphs = POWERLINE_GLYPHS[plStyle];
  const showStartCap =
    (config.powerline.startCap !== undefined ? config.powerline.startCap : glyphs.startCap) !== '';
  const showEndCap =
    (config.powerline.endCap !== undefined ? config.powerline.endCap : glyphs.endCap) !== '';
  const { leftPadWidth, rightPadWidth } = resolvePaddingWidths(config);

  const pillPaddingStyle: CSSProperties | undefined =
    leftPadWidth === 1 && rightPadWidth === 1
      ? undefined
      : {
          paddingLeft: leftPadWidth > 0 ? `${leftPadWidth}ch` : '3px',
          paddingRight: rightPadWidth > 0 ? `${rightPadWidth}ch` : '3px',
        };

  const plainBadgePaddingStyle: CSSProperties | undefined =
    leftPadWidth === 0 && rightPadWidth === 0
      ? { paddingLeft: '5px', paddingRight: '5px' }
      : leftPadWidth === 1 && rightPadWidth === 1
        ? undefined
        : {
            paddingLeft: leftPadWidth > 0 ? `${leftPadWidth}ch` : '3px',
            paddingRight: rightPadWidth > 0 ? `${rightPadWidth}ch` : '3px',
          };

  // Pre-split lines into runs and measure natural width so ultra-wide 3-zone presets
  // (e.g. Tri-Zone HUD / Tri-Zone Compact) scale gracefully in Auto mode while fixed widths keep 1:1 ruler parity.
  const preparedLines = lines
    .map((line) => {
      const items = groupSegmentsIntoItems(line);
      if (items.length === 0) {
        return null;
      }
      const runs: LineItem[][] = [[]];
      for (const item of items) {
        if (item.kind === 'flex') {
          runs.push([]);
        } else {
          runs[runs.length - 1].push(item);
        }
      }
      const { runWidths } = measureRunsAndCollectGradients(runs, config);
      const gapCount = Math.max(0, runs.length - 1);
      const naturalCols =
        runWidths.reduce((sum, w) => sum + w, 0) + (runs[0].length === 0 ? Math.max(0, gapCount - 1) : gapCount * 2);
      return { runs, naturalCols };
    })
    .filter((entry): entry is { runs: LineItem[][]; naturalCols: number } => entry !== null);

  const maxNaturalCols = preparedLines.reduce((m, entry) => Math.max(m, entry.naturalCols), 0);
  const isWideAuto = !maxCols && maxNaturalCols > 130;
  const gradientTargetWidth = maxCols ?? Math.max(120, maxNaturalCols);

  let runningBgIndex = 0;

  return (
    <div
      className={`xsl-statusline${compact ? ' xsl-statusline-compact' : ''}${isWideAuto ? ' xsl-statusline-wide' : ''}`}
      style={{
        color: theme.fg,
        maxWidth: maxCols ? `min(100%, ${maxCols}ch)` : undefined,
      }}
      role="region"
      aria-label="Live rendered statusline preview"
    >
      {preparedLines.map(({ runs }, lineIdx) => {
        const wholeLineCoords = computeWholeLineGradientCoords(runs, config, gradientTargetWidth);
        let bgIndex = config.powerline.continueThemeAcrossLines ? runningBgIndex : 0;

        const hasMultipleRuns = runs.length > 1;
        const hasLeadingEmpty = runs[0].length === 0;
        const lineChildren: ReactNode[] = [];

        runs.forEach((run, runIdx) => {
          if (runIdx > 0) {
            const isLeadingFlex = hasLeadingEmpty && runIdx === 1;
            lineChildren.push(
              <span
                key={`flex-${lineIdx}-${runIdx}`}
                className={`xsl-flex-spacer${isLeadingFlex ? ' xsl-flex-spacer-leading' : ''}`}
                aria-hidden="true"
              />,
            );
          }

          if (run.length === 0) {
            return;
          }

          if (powerlineEnabled) {
            const pills = run.filter((it): it is WidgetPill => it.kind === 'pill');
            if (pills.length === 0) {
              return;
            }
            const isRightSide = runIdx > 0 && hasMultipleRuns;
            const resolvedBgs = pills.map((pill) => {
              const explicit = pill.items.find((s) => s.bg)?.bg ?? config.globalBg;
              if (explicit) {
                return resolveCssColor(explicit, theme) ?? theme.surface;
              }
              const chosen = bgs[bgIndex % bgs.length];
              bgIndex += 1;
              return chosen;
            });

            lineChildren.push(
              <div
                key={`run-${lineIdx}-${runIdx}`}
                className={`xsl-run xsl-run-powerline${isRightSide ? ' xsl-run-right' : ''}`}
              >
                {showStartCap ? <PowerlineStartCap style={plStyle} fill={resolvedBgs[0]} /> : null}
                {pills.map((pill, pillIdx) => {
                  const pillBg = resolvedBgs[pillIdx];
                  const nextBg = resolvedBgs[pillIdx + 1];
                  return (
                    <div key={`pill-${lineIdx}-${runIdx}-${pillIdx}`} className="xsl-pill-group">
                      <span
                        className="xsl-pill"
                        style={{ backgroundColor: pillBg, ...pillPaddingStyle }}
                      >
                        {pill.items.map((seg, segIdx) => (
                          <span key={`${seg.id}-${segIdx}`} className="xsl-pill-item">
                            {renderSegmentContent(
                              seg,
                              config,
                              theme,
                              wholeLineCoords,
                              `l${lineIdx}-r${runIdx}-p${pillIdx}-s${segIdx}`,
                            )}
                            {segIdx < pill.items.length - 1 && !seg.mergeNoPad ? (
                              <span className="xsl-merge-space">{' '}</span>
                            ) : null}
                          </span>
                        ))}
                      </span>
                      {pillIdx < pills.length - 1 && nextBg ? (
                        <PowerlineDivider
                          style={plStyle}
                          leftBg={pillBg}
                          rightBg={nextBg}
                          separatorColor={theme.separator}
                          isRightSide={isRightSide}
                        />
                      ) : null}
                    </div>
                  );
                })}
                {showEndCap ? (
                  <PowerlineEndCap style={plStyle} fill={resolvedBgs[resolvedBgs.length - 1]} />
                ) : null}
              </div>,
            );
            return;
          }

          // Plain mode (powerline disabled, e.g. Tri-Zone HUD / Tri-Zone Compact, Aurora Minimal, Codex override)
          let lastFg: string | undefined;
          lineChildren.push(
            <div key={`run-${lineIdx}-${runIdx}`} className="xsl-run xsl-run-plain">
              {run.map((item, itemIdx) => {
                if (item.kind === 'separator') {
                  const inherit =
                    config.inheritSeparatorColors === true &&
                    lastFg !== undefined &&
                    !item.segment.fg &&
                    !item.segment.bg;
                  const sepFg = inherit
                    ? lastFg
                    : (resolveCssColor(item.segment.fg, theme) ?? theme.separator);
                  const sepBg = resolveCssColor(item.segment.bg, theme);
                  return (
                    <span
                      key={`sep-${lineIdx}-${runIdx}-${itemIdx}`}
                      className="xsl-plain-sep"
                      style={{
                        color: sepFg,
                        backgroundColor: sepBg,
                        opacity: item.segment.dim === true ? 0.56 : undefined,
                      }}
                    >
                      {item.segment.text}
                    </span>
                  );
                }

                if (item.kind === 'pill') {
                  const explicitBgRaw = item.items.find((s) => s.bg)?.bg ?? config.globalBg;
                  const explicitBg = resolveCssColor(explicitBgRaw, theme);
                  const lastSeg = item.items[item.items.length - 1];
                  if (lastSeg) {
                    lastFg = resolveInheritedSeparatorColor(
                      lastSeg,
                      explicitBg,
                      config,
                      theme,
                      wholeLineCoords,
                    );
                  }
                  const next = run[itemIdx + 1];
                  const showDefaultSep = Boolean(
                    next && next.kind === 'pill' && config.defaultSeparator,
                  );

                  return (
                    <span
                      key={`plain-${lineIdx}-${runIdx}-${itemIdx}`}
                      className="xsl-plain-cluster"
                    >
                      <span
                        className={explicitBg ? 'xsl-plain-badge' : 'xsl-plain-item'}
                        style={
                          explicitBg
                            ? { backgroundColor: explicitBg, ...plainBadgePaddingStyle }
                            : undefined
                        }
                      >
                        {item.items.map((seg, segIdx) => (
                          <span key={`${seg.id}-${segIdx}`} className="xsl-pill-item">
                            {renderSegmentContent(
                              seg,
                              config,
                              theme,
                              wholeLineCoords,
                              `pl-l${lineIdx}-r${runIdx}-i${itemIdx}-s${segIdx}`,
                            )}
                            {segIdx < item.items.length - 1 && !seg.mergeNoPad ? (
                              <span className="xsl-merge-space">{' '}</span>
                            ) : null}
                          </span>
                        ))}
                      </span>
                      {showDefaultSep ? (
                        <span
                          className="xsl-plain-sep"
                          style={{
                            color:
                              config.inheritSeparatorColors && lastFg !== undefined
                                ? lastFg
                                : theme.separator,
                          }}
                        >
                          {config.defaultSeparator}
                        </span>
                      ) : null}
                    </span>
                  );
                }

                return null;
              })}
            </div>,
          );
        });

        runningBgIndex = bgIndex;

        return (
          <div
            key={`line-${lineIdx}`}
            className={`xsl-line${hasMultipleRuns ? ' xsl-line-flex' : ''}`}
            data-zones={runs.filter((r) => r.length > 0).length}
          >
            {lineChildren}
          </div>
        );
      })}
    </div>
  );
}

/* ==========================================================================
   Public Export 2: Single Segment Pill Preview (for 76-Widget Inspector)
   ========================================================================== */

export function SegmentPillPreview({
  segment,
  theme,
  powerlineStyle = 'round',
}: {
  segment: RenderedSegment | null;
  theme: ThemePalette;
  powerlineStyle?: PowerlineStyle;
}): JSX.Element {
  if (!segment || !segment.text.trim()) {
    return (
      <div
        className="xsl-segment-preview-stage xsl-segment-preview-empty"
        style={{ backgroundColor: theme.bg, color: theme.muted }}
      >
        <span className="xsl-segment-hidden-tag">auto-hidden</span>
      </div>
    );
  }

  const pillBg = resolveCssColor(segment.bg, theme) ?? theme.surface;
  const mockConfig: ResolvedStatuslineConfig = {
    version: 1,
    activeHarness: 'claude',
    theme: theme.id,
    colorLevel: 'truecolor',
    iconStyle: 'emoji+nerd',
    defaultSeparator: ' │ ',
    defaultPadding: ' ',
    flexMode: 'full',
    truncateMode: 'smart',
    globalBold: false,
    powerline: {
      enabled: true,
      style: powerlineStyle,
      startCap: '',
      endCap: '',
      autoAlign: false,
      continueThemeAcrossLines: false,
    },
    lines: [],
  };

  return (
    <div
      className="xsl-segment-preview-stage"
      style={{ backgroundColor: theme.bg, color: theme.fg }}
    >
      <div className="xsl-statusline xsl-statusline-compact">
        <div className="xsl-run xsl-run-powerline">
          <PowerlineStartCap style={powerlineStyle} fill={pillBg} />
          <span className="xsl-pill" style={{ backgroundColor: pillBg }}>
            {renderSegmentContent(segment, mockConfig, theme, undefined, `seg-${segment.id}`)}
          </span>
          <PowerlineEndCap style={powerlineStyle} fill={pillBg} />
        </div>
      </div>
    </div>
  );
}
