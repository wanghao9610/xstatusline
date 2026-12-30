import { colorLevelToNumber, type FlexMode } from '../config/constants.js';
import type { NormalizedStatusContext, ResolvedStatuslineConfig } from '../core/types.js';
import { applyGradientAnsi, isGradientSpec, sampleGradientStopColor } from './gradient.js';
import {
  createWidgetSegment,
  normalizeRenderedLine,
  type RenderedLine,
  type RenderedSegment,
  type SegmentDimMode,
} from './ir.js';
import { POWERLINE_GLYPHS, getTheme, resolveSemanticColor, type ThemePalette } from './themes.js';
import { displayWidth, padRight, stripAnsiCodes, truncateAnsi } from './width.js';

const RESET = '\u001B[0m';
const INTERNAL_BG_RESET_REGEX = /\u001B\[(?:0?|49)m/g;
const SGR_TOKEN_REGEX = /\u001B\[[0-9;]*m/g;
const CONTROL_CHARS_REGEX = /[\u0000-\u001F\u007F-\u009F]/g;
const CONTROL_CHARS_EXCEPT_LF_REGEX = /[\u0000-\u0009\u000B-\u001F\u007F-\u009F]/g;
const ANSI_SGR_OR_OTHER_REGEX =
  /(\u001B\[[0-9;]*m)|(?:\u001B\][^\u0007\u001B\u009C]*(?:\u0007|\u001B\\|\u009C)?|\u001B[PX^_][^\u001B\u009C]*(?:\u001B\\|\u009C)?|\u001B\[[0-?]*[ -/]*[@-~]|\u001B[@-Z\\-_]|\u009B[0-?]*[ -/]*[@-~])/g;
const GROK_MAX_LINE_CHARS = 1024;
const GROK_MAX_LINES = 5;

export const CONFIG_WARNING_SEGMENT_ID = '__config-warning';
export const CONFIG_WARNING_BADGE_TEXT = '[! config error]';

function formatControlChar(ch: string): string {
  switch (ch) {
    case '\r':
      return '\\r';
    case '\n':
      return '\\n';
    case '\t':
      return '\\t';
    default:
      return `\\x${ch.charCodeAt(0).toString(16).padStart(2, '0')}`;
  }
}

/**
 * Render untrusted text safely for terminal security reviews by visibly escaping all C0/DEL/C1
 * control characters (`\u0000-\u001F`, `\u007F-\u009F`, including ESC `\x1b`, CR `\r`, CSI `\x9b`)
 * while leaving normal printable text untouched.
 */
export function escapeTerminalControls(text: string): string {
  if (!text) {
    return text;
  }
  return text.replace(CONTROL_CHARS_REGEX, formatControlChar);
}

/**
 * Same as `escapeTerminalControls`, but preserves LF (`\n`) line breaks for multi-line diff output.
 */
export function escapeTerminalControlsPreserveNewlines(text: string): string {
  if (!text) {
    return text;
  }
  return text.replace(CONTROL_CHARS_EXCEPT_LF_REGEX, formatControlChar);
}

/**
 * Strip all ANSI escape sequences and C0/C1 terminal control characters (`\u0000-\u001F`,
 * `\u007F-\u009F`) so untrusted workspace/git/payload text cannot inject terminal escapes.
 */
export function sanitizeTerminalText(text: string): string {
  if (!text) {
    return text;
  }
  return stripAnsiCodes(text).replace(CONTROL_CHARS_REGEX, '');
}

/**
 * Preserve ONLY standard ANSI SGR color/style sequences (`\x1b[[0-9;]*m`) while stripping
 * all OSC/DCS/non-SGR CSI escape sequences and C0/C1 control characters.
 */
export function sanitizeSgrOnly(text: string): string {
  if (!text) {
    return text;
  }
  let out = '';
  let lastIndex = 0;
  ANSI_SGR_OR_OTHER_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ANSI_SGR_OR_OTHER_REGEX.exec(text)) !== null) {
    if (match.index > lastIndex) {
      out += text.slice(lastIndex, match.index).replace(CONTROL_CHARS_REGEX, '');
    }
    if (match[1] !== undefined) {
      out += match[1];
    }
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < text.length) {
    out += text.slice(lastIndex).replace(CONTROL_CHARS_REGEX, '');
  }
  return out;
}

const NAMED_FG_CODES: Record<string, number> = {
  black: 30,
  red: 31,
  green: 32,
  yellow: 33,
  blue: 34,
  magenta: 35,
  cyan: 36,
  white: 37,
  gray: 90,
  grey: 90,
  brightblack: 90,
  brightred: 91,
  brightgreen: 92,
  brightyellow: 93,
  brightblue: 94,
  brightmagenta: 95,
  brightcyan: 96,
  brightwhite: 97,
};

const ANSI16_PALETTE: Array<{ fg: number; r: number; g: number; b: number }> = [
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

const CUBE_LEVELS = [0, 95, 135, 175, 215, 255];

function parseHexRgb(hex: string): [number, number, number] | null {
  const clean = hex.startsWith('#') ? hex.slice(1) : hex;
  if (/^[0-9a-fA-F]{6}$/.test(clean)) {
    return [
      Number.parseInt(clean.slice(0, 2), 16),
      Number.parseInt(clean.slice(2, 4), 16),
      Number.parseInt(clean.slice(4, 6), 16),
    ];
  }
  if (/^[0-9a-fA-F]{3}$/.test(clean)) {
    return [
      Number.parseInt(clean[0] + clean[0], 16),
      Number.parseInt(clean[1] + clean[1], 16),
      Number.parseInt(clean[2] + clean[2], 16),
    ];
  }
  return null;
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

function ansi256ToRgb(index: number): [number, number, number] {
  if (index < 16) {
    const entry = ANSI16_PALETTE[index] ?? ANSI16_PALETTE[7];
    return [entry.r, entry.g, entry.b];
  }
  if (index >= 232) {
    const v = 8 + (index - 232) * 10;
    return [v, v, v];
  }
  const c = index - 16;
  const r = CUBE_LEVELS[Math.floor(c / 36)] ?? 0;
  const g = CUBE_LEVELS[Math.floor((c % 36) / 6)] ?? 0;
  const b = CUBE_LEVELS[c % 6] ?? 0;
  return [r, g, b];
}

/**
 * Convert an xterm ANSI-256 palette index (`0..255`) into a `#rrggbb` hex string.
 * Shared across ANSI/Codex renderers and the Ink TUI ANSI-256 color picker.
 */
export function ansi256ToHex(index: number): `#${string}` {
  const clamped = Math.max(0, Math.min(255, Math.floor(Number.isFinite(index) ? index : 0)));
  const [r, g, b] = ansi256ToRgb(clamped);
  const toHex = (v: number) => v.toString(16).padStart(2, '0');
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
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

function fgCodeToBgCode(fgCode: number): number {
  return fgCode + 10;
}

function parseColorSgrParams(
  color: string | undefined,
  isBg: boolean,
  colorLevel: 0 | 1 | 2 | 3,
  theme?: ThemePalette,
): string | null {
  if (!color || colorLevel === 0) {
    return null;
  }

  const rawTrimmed = color.trim();
  if (!rawTrimmed) {
    return null;
  }
  const resolved = theme ? resolveSemanticColor(rawTrimmed, theme) : rawTrimmed;
  if (!resolved) {
    return null;
  }
  const trimmed = resolved.trim();
  if (!trimmed) {
    return null;
  }

  // 1. Named ANSI 16 color
  const lowered = trimmed
    .toLowerCase()
    .replace(/^bg/, '')
    .replace(/[-_\s]/g, '');
  if (Object.hasOwn(NAMED_FG_CODES, lowered)) {
    const fgCode = NAMED_FG_CODES[lowered]!;
    return String(isBg ? fgCodeToBgCode(fgCode) : fgCode);
  }

  // 2. ANSI 256 index (`ansi256:N` or plain integer `0..255`)
  const ansi256Match = /^(?:ansi256:)?(\d{1,3})$/i.exec(trimmed);
  if (ansi256Match) {
    const index = Number.parseInt(ansi256Match[1], 10);
    if (index >= 0 && index <= 255) {
      if (colorLevel >= 2) {
        return `${isBg ? 48 : 38};5;${index}`;
      }
      const [r, g, b] = ansi256ToRgb(index);
      const fgCode = rgbToAnsi16FgCode(r, g, b);
      return String(isBg ? fgCodeToBgCode(fgCode) : fgCode);
    }
  }

  // 3. Hex color (`#RRGGBB` or `#RGB`)
  const rgb = parseHexRgb(trimmed);
  if (rgb) {
    const [r, g, b] = rgb;
    if (colorLevel === 3) {
      return `${isBg ? 48 : 38};2;${r};${g};${b}`;
    }
    if (colorLevel === 2) {
      return `${isBg ? 48 : 38};5;${rgbToAnsi256(r, g, b)}`;
    }
    const fgCode = rgbToAnsi16FgCode(r, g, b);
    return String(isBg ? fgCodeToBgCode(fgCode) : fgCode);
  }

  return null;
}

/**
 * Convert a color token (semantic theme name, `#RRGGBB`, `ansi256:N`, or named ANSI color)
 * into a single SGR ANSI escape sequence for the requested color level (`0..3`).
 */
export function ansiColorCode(
  color: string | undefined,
  isBg: boolean,
  colorLevel: 0 | 1 | 2 | 3,
  theme?: ThemePalette,
): string {
  const params = parseColorSgrParams(color, isBg, colorLevel, theme);
  return params ? `\u001B[${params}m` : '';
}

export interface ParenTextRun {
  text: string;
  inParens: boolean;
}

/**
 * Split plain text into balanced parenthesized runs `(...)` and outer normal runs.
 * Unmatched parentheses remain normal outer text.
 */
export function splitParensRuns(text: string): ParenTextRun[] {
  if (!text) {
    return [];
  }
  if (!text.includes('(') || !text.includes(')')) {
    return [{ text, inParens: false }];
  }

  const runs: ParenTextRun[] = [];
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

/**
 * Inject `\x1b[2m...\x1b[22m` (or `\x1b[22;1m` when outer bold is active) around balanced `(...)`
 * spans inside an ANSI SGR string whose visible text equals `plainText`.
 */
function injectParensDimIntoAnsi(styledAnsi: string, plainText: string, isBold: boolean): string {
  const runs = splitParensRuns(plainText);
  if (!runs.some((r) => r.inParens)) {
    return styledAnsi;
  }

  const parenRanges: Array<{ start: number; end: number }> = [];
  let offset = 0;
  for (const run of runs) {
    const nextOffset = offset + run.text.length;
    if (run.inParens) {
      parenRanges.push({ start: offset, end: nextOffset });
    }
    offset = nextOffset;
  }

  const closeDimSeq = isBold ? '\u001B[22;1m' : '\u001B[22m';
  let out = '';
  let lastIndex = 0;
  let plainPos = 0;
  let rangeIdx = 0;
  let inParenDim = false;

  const emitPlainChunk = (chunk: string): void => {
    let cursor = 0;
    while (cursor < chunk.length) {
      if (rangeIdx >= parenRanges.length) {
        out += chunk.slice(cursor);
        plainPos += chunk.length - cursor;
        break;
      }
      const range = parenRanges[rangeIdx];
      if (plainPos < range.start) {
        const take = Math.min(chunk.length - cursor, range.start - plainPos);
        out += chunk.slice(cursor, cursor + take);
        cursor += take;
        plainPos += take;
      } else {
        if (!inParenDim) {
          out += '\u001B[2m';
          inParenDim = true;
        }
        const take = Math.min(chunk.length - cursor, range.end - plainPos);
        out += chunk.slice(cursor, cursor + take);
        cursor += take;
        plainPos += take;
        if (plainPos === range.end) {
          out += closeDimSeq;
          inParenDim = false;
          rangeIdx += 1;
        }
      }
    }
  };

  SGR_TOKEN_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = SGR_TOKEN_REGEX.exec(styledAnsi)) !== null) {
    if (match.index > lastIndex) {
      emitPlainChunk(styledAnsi.slice(lastIndex, match.index));
    }
    out += match[0];
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < styledAnsi.length) {
    emitPlainChunk(styledAnsi.slice(lastIndex));
  }

  return out;
}

export interface AnsiStyleOptions {
  fg?: string;
  bg?: string;
  bold?: boolean;
  dim?: SegmentDimMode;
  italic?: boolean;
  underline?: boolean;
  colorLevel: 0 | 1 | 2 | 3;
  theme?: ThemePalette;
  /** Optional whole-line gradient starting column (used when `fg` is a `gradient:...` spec). */
  gradientStartCol?: number;
  /** Optional whole-line gradient total column span (used when `fg` is a `gradient:...` spec). */
  gradientTotalCols?: number;
}

/**
 * Apply ANSI SGR styling to `text` and terminate with a reset sequence.
 * Supports OKLab `gradient:...` foreground specs and `dim: 'parens'`.
 * When `colorLevel === 0`, returns `text` with no ANSI codes.
 */
export function colorizeAnsi(text: string, options: AnsiStyleOptions): string {
  if (text.length === 0 || options.colorLevel === 0) {
    return text;
  }

  const bgParam = parseColorSgrParams(options.bg, true, options.colorLevel, options.theme);

  if (isGradientSpec(options.fg)) {
    const gradOut = applyGradientAnsi(text, options.fg!, {
      colorLevel: options.colorLevel,
      bgSgr: bgParam ?? undefined,
      bold: options.bold,
      dim: options.dim === true,
      italic: options.italic,
      underline: options.underline,
      startCol: options.gradientStartCol,
      totalCols: options.gradientTotalCols,
    });
    if (options.dim === 'parens') {
      return injectParensDimIntoAnsi(gradOut, text, Boolean(options.bold));
    }
    return gradOut;
  }

  const codes: string[] = [];
  if (options.bold) codes.push('1');
  if (options.dim === true) codes.push('2');
  if (options.italic) codes.push('3');
  if (options.underline) codes.push('4');

  const fgParam = parseColorSgrParams(options.fg, false, options.colorLevel, options.theme);
  if (fgParam) codes.push(fgParam);

  if (bgParam) codes.push(bgParam);

  if (codes.length === 0) {
    if (options.dim === 'parens') {
      return injectParensDimIntoAnsi(text, text, false);
    }
    return text;
  }

  // Emit each SGR attribute/color as its own escape sequence (each <= 19 chars) so
  // Ink 5's `@alcalzone/ansi-tokenize` (`parseAnsiCode` 19-char slice limit) parses
  // truecolor fg+bg+bold combinations accurately without spilling escape bytes into cells.
  const openSeq = codes.map((code) => `\u001B[${code}m`).join('');
  const styled = `${openSeq}${text}${RESET}`;
  if (options.dim === 'parens') {
    return injectParensDimIntoAnsi(styled, text, Boolean(options.bold));
  }
  return styled;
}

/**
 * Return `true` when `seg` is a self-colored badge (such as a harness badge or config-error
 * warning badge) whose contrasting foreground must be preserved under whole-line gradients.
 */
export function isProtectedBadgeSegment(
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

function isSameColorSpec(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) {
    return false;
  }
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

/**
 * Prepend a high-visibility `[! config error]` warning badge segment onto line 0
 * when configuration load warnings are non-empty. Does not mutate the input array
 * and avoids duplicating the badge if already present.
 */
export function prependConfigWarningSegment(
  lines: RenderedLine[],
  warnings: string[] | undefined,
): RenderedLine[] {
  if (!warnings || warnings.length === 0) {
    return lines;
  }

  const warningSegment = createWidgetSegment({
    id: CONFIG_WARNING_SEGMENT_ID,
    widgetType: 'config-warning',
    text: CONFIG_WARNING_BADGE_TEXT,
    fg: '#1e1e2e',
    bg: 'danger',
    bold: true,
    priority: 100,
    meta: { warnings: [...warnings] },
  });

  if (lines.length === 0) {
    return [{ segments: [warningSegment] }];
  }

  const firstLine = lines[0];
  const alreadyHasWarning = firstLine.segments.some(
    (seg) => seg.id === CONFIG_WARNING_SEGMENT_ID || seg.widgetType === 'config-warning',
  );
  if (alreadyHasWarning) {
    return lines;
  }

  return [
    {
      ...firstLine,
      segments: [warningSegment, ...firstLine.segments],
    },
    ...lines.slice(1),
  ];
}

/**
 * Wrap `text` in an OSC 8 clickable terminal hyperlink when `url` is provided.
 */
export function wrapOsc8(text: string, url: string | undefined): string {
  if (!url || text.length === 0) {
    return text;
  }
  const safeUrl = url.replace(CONTROL_CHARS_REGEX, '');
  if (!safeUrl) {
    return text;
  }
  return `\u001B]8;;${safeUrl}\u0007${text}\u001B]8;;\u0007`;
}

interface WidgetPill {
  kind: 'pill';
  items: RenderedSegment[];
  priority: number;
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
  let i = 0;

  while (i < normalized.segments.length) {
    const seg = normalized.segments[i];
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
    let maxPriority = seg.priority;
    while (group[group.length - 1].mergeWithNext && i + 1 < normalized.segments.length) {
      const next = normalized.segments[i + 1];
      if (next.kind !== 'widget') {
        break;
      }
      group.push(next);
      maxPriority = Math.max(maxPriority, next.priority);
      i += 1;
    }

    items.push({ kind: 'pill', items: group, priority: maxPriority });
    i += 1;
  }

  return items;
}

function itemsToLine(items: LineItem[]): RenderedLine {
  const segments: RenderedSegment[] = [];
  for (const item of items) {
    if (item.kind === 'pill') {
      for (const seg of item.items) {
        segments.push(seg);
      }
    } else {
      segments.push(item.segment);
    }
  }
  return normalizeRenderedLine({ segments });
}

/**
 * Claude Code renders its "N% until auto-compact" / "Context low" notice beside the statusline
 * once context is within `min(maxOutput, 20k) + 13k + 20k = 53k` tokens of the window (40k with
 * auto-compact off). `usedTokens` omits the last turn's output, so reserve from 60k headroom:
 * identical to the legacy 70% trigger on 200k windows, but ~94% (not 70%) on 1M windows.
 */
const CLAUDE_COMPACT_NOTICE_HEADROOM_TOKENS = 60_000;
/** Percentage fallback when `usedTokens`/`maxTokens` are unknown. */
const CLAUDE_COMPACT_NOTICE_FALLBACK_PERCENT = 70;

function isClaudeCompactNoticeLikely(status: NormalizedStatusContext): boolean {
  const usedTokens = status.contextWindow?.usedTokens;
  const maxTokens = status.contextWindow?.maxTokens;
  if (
    typeof usedTokens === 'number' &&
    Number.isFinite(usedTokens) &&
    usedTokens >= 0 &&
    typeof maxTokens === 'number' &&
    Number.isFinite(maxTokens) &&
    maxTokens > 0
  ) {
    return maxTokens - usedTokens <= CLAUDE_COMPACT_NOTICE_HEADROOM_TOKENS;
  }
  return (status.contextWindow?.usedPercent ?? 0) >= CLAUDE_COMPACT_NOTICE_FALLBACK_PERCENT;
}

function computeTargetWidth(
  terminalWidth: number,
  flexMode: FlexMode,
  status: NormalizedStatusContext,
): number {
  const safeWidth = Math.max(10, Math.floor(terminalWidth || 120));
  if (flexMode === 'full') {
    return safeWidth;
  }
  if (flexMode === 'full-until-compact') {
    if (status.harness.id !== 'claude' || !isClaudeCompactNoticeLikely(status)) {
      return safeWidth;
    }
  }
  // full-minus-40 (or Claude full-until-compact once the auto-compact notice is likely):
  // monotonic with safe floor of min(safeWidth, 60) so narrow widths never cliff-drop.
  return Math.max(Math.min(safeWidth, 60), safeWidth - 40);
}

interface GradientColRange {
  startCol: number;
  totalCols: number;
}

interface CollectedGradSpan {
  seg: RenderedSegment;
  relCol: number;
  width: number;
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
  // Distinct explicit per-widget gradient overrides whole-line gradient.
  if (seg.fg && isGradientSpec(seg.fg) && !isSameColorSpec(seg.fg, config.globalFg)) {
    return false;
  }
  return true;
}

function resolvePillPadding(config: ResolvedStatuslineConfig): {
  leftPad: string;
  rightPad: string;
} {
  const pad = config.defaultPadding ?? ' ';
  if (!pad) {
    return { leftPad: '', rightPad: '' };
  }
  const side = config.defaultPaddingSide ?? 'both';
  return {
    leftPad: side === 'right' ? '' : pad,
    rightPad: side === 'left' ? '' : pad,
  };
}

function measureSegmentDisplayWidth(seg: RenderedSegment): number {
  const clean =
    seg.rawAnsi || (seg.runsColored && seg.text.includes('\u001B['))
      ? sanitizeSgrOnly(seg.text)
      : sanitizeTerminalText(seg.text);
  return displayWidth(clean);
}

function measurePillNaturalInnerWidth(pill: WidgetPill): number {
  let width = 0;
  for (let i = 0; i < pill.items.length; i += 1) {
    const seg = pill.items[i];
    width += measureSegmentDisplayWidth(seg);
    if (i < pill.items.length - 1 && !seg.mergeNoPad) {
      width += 1;
    }
  }
  return width;
}

function renderSegmentText(
  seg: RenderedSegment,
  bgColor: string | undefined,
  config: ResolvedStatuslineConfig,
  colorLevel: 0 | 1 | 2 | 3,
  theme: ThemePalette,
  lineGradientCoords?: Map<RenderedSegment, GradientColRange>,
): string {
  let content: string;
  if (seg.rawAnsi) {
    content = colorLevel === 0 ? sanitizeTerminalText(seg.text) : sanitizeSgrOnly(seg.text);
    if (bgColor && colorLevel > 0) {
      const bgCode = ansiColorCode(bgColor, true, colorLevel, theme);
      if (bgCode) {
        // Re-apply pill background after internal SGR resets so preserveColors output
        // never punches a terminal-default background hole in the middle of a pill.
        const preserved = content.replace(INTERNAL_BG_RESET_REGEX, (match, offset: number) =>
          offset + match.length < content.length ? `${match}${bgCode}` : match,
        );
        content = `${bgCode}${preserved}${RESET}`;
      }
    }
  } else if (seg.runsColored && seg.text.includes('\u001B[')) {
    content = colorLevel === 0 ? sanitizeTerminalText(seg.text) : sanitizeSgrOnly(seg.text);
    if (colorLevel > 0) {
      const outerCodes: string[] = [];
      const isBold = seg.bold ?? (config.globalBold ? true : undefined);
      if (isBold) outerCodes.push('1');
      if (seg.dim === true) outerCodes.push('2');
      if (seg.italic) outerCodes.push('3');
      if (seg.underline) outerCodes.push('4');
      if (seg.fg && !isGradientSpec(seg.fg)) {
        const fgParam = parseColorSgrParams(seg.fg, false, colorLevel, theme);
        if (fgParam) outerCodes.push(fgParam);
      }
      const bgCode = bgColor ? ansiColorCode(bgColor, true, colorLevel, theme) : '';
      if (bgCode) {
        const bgParam = parseColorSgrParams(bgColor, true, colorLevel, theme);
        if (bgParam) outerCodes.push(bgParam);
      }
      if (outerCodes.length > 0) {
        const openSeq = outerCodes.map((code) => `\u001B[${code}m`).join('');
        const preserved = bgCode
          ? content.replace(INTERNAL_BG_RESET_REGEX, (match, offset: number) =>
              offset + match.length < content.length ? `${match}${bgCode}` : match,
            )
          : content;
        content = `${openSeq}${preserved}${RESET}`;
      }
    }
  } else {
    const wholeLineGrad = !seg.runsColored && usesWholeLineGradient(seg, config);
    const fg = wholeLineGrad
      ? config.globalFg!
      : seg.runsColored
        ? (seg.fg ?? theme.fg)
        : (seg.fg ?? config.globalFg ?? theme.fg);
    const gradCoords = wholeLineGrad ? lineGradientCoords?.get(seg) : undefined;
    content = colorizeAnsi(sanitizeTerminalText(seg.text), {
      fg,
      bg: bgColor,
      bold: seg.bold ?? (config.globalBold ? true : undefined),
      dim: seg.dim,
      italic: seg.italic,
      underline: seg.underline,
      colorLevel,
      theme,
      gradientStartCol: gradCoords?.startCol,
      gradientTotalCols: gradCoords?.totalCols,
    });
  }

  return colorLevel > 0 && seg.linkUrl ? wrapOsc8(content, seg.linkUrl) : content;
}

function renderPillInner(
  pill: WidgetPill,
  bgColor: string | undefined,
  config: ResolvedStatuslineConfig,
  colorLevel: 0 | 1 | 2 | 3,
  theme: ThemePalette,
  lineGradientCoords?: Map<RenderedSegment, GradientColRange>,
  colState?: { col: number },
  gradCollector?: CollectedGradSpan[],
): string {
  let out = '';
  for (let i = 0; i < pill.items.length; i += 1) {
    const seg = pill.items[i];
    const segWidth = colState || gradCollector ? measureSegmentDisplayWidth(seg) : 0;
    if (gradCollector && colState && usesWholeLineGradient(seg, config)) {
      gradCollector.push({ seg, relCol: colState.col, width: segWidth });
    }
    out += renderSegmentText(seg, bgColor, config, colorLevel, theme, lineGradientCoords);
    if (colState) {
      colState.col += segWidth;
    }
    if (i < pill.items.length - 1) {
      const spacer = seg.mergeNoPad ? '' : ' ';
      if (spacer) {
        out += bgColor ? colorizeAnsi(spacer, { bg: bgColor, colorLevel, theme }) : spacer;
        if (colState) {
          colState.col += 1;
        }
      }
    }
  }
  return out;
}

function resolveInheritedSeparatorColors(
  prevSeg: RenderedSegment,
  pillBg: string | undefined,
  config: ResolvedStatuslineConfig,
  theme: ThemePalette,
  lineGradientCoords?: Map<RenderedSegment, GradientColRange>,
): { fg: string; bg?: string } {
  let fg: string | undefined;
  if (usesWholeLineGradient(prevSeg, config) && isGradientSpec(config.globalFg)) {
    const coords = lineGradientCoords?.get(prevSeg);
    if (coords) {
      const segW = measureSegmentDisplayWidth(prevSeg);
      const endCol = coords.startCol + Math.max(0, segW - 1);
      const t = coords.totalCols <= 1 ? 0 : Math.min(1, endCol / (coords.totalCols - 1));
      fg = sampleGradientStopColor(config.globalFg!, t) ?? undefined;
    } else {
      fg = sampleGradientStopColor(config.globalFg!, 1) ?? undefined;
    }
  } else if (isGradientSpec(prevSeg.fg)) {
    fg = sampleGradientStopColor(prevSeg.fg!, 1) ?? undefined;
  } else {
    const rawFg = prevSeg.fg ?? config.globalFg;
    fg = isGradientSpec(rawFg) ? (sampleGradientStopColor(rawFg!, 1) ?? undefined) : rawFg;
  }

  return {
    fg: fg ?? theme.fg,
    bg: prevSeg.bg ?? pillBg,
  };
}

function renderPowerlineRun(
  runItems: LineItem[],
  options: {
    config: ResolvedStatuslineConfig;
    colorLevel: 0 | 1 | 2 | 3;
    theme: ThemePalette;
    isRightSide: boolean;
    bgIndexStart: number;
    columnMinWidths?: number[];
    lineGradientCoords?: Map<RenderedSegment, GradientColRange>;
    gradCollector?: CollectedGradSpan[];
  },
): { output: string; nextBgIndex: number } {
  const {
    config,
    colorLevel,
    theme,
    isRightSide,
    columnMinWidths,
    lineGradientCoords,
    gradCollector,
  } = options;
  const pills = runItems.filter((item): item is WidgetPill => item.kind === 'pill');
  if (pills.length === 0) {
    return { output: '', nextBgIndex: options.bgIndexStart };
  }

  const glyphs = POWERLINE_GLYPHS[config.powerline.style];
  const useGlyphs = config.powerline.style !== 'none';
  const { leftPad, rightPad } = resolvePillPadding(config);
  const leftPadWidth = leftPad ? displayWidth(leftPad) : 0;
  const rightPadWidth = rightPad ? displayWidth(rightPad) : 0;
  const bgs = theme.segmentBgs.length > 0 ? theme.segmentBgs : [theme.surface];
  let bgIndex = options.bgIndexStart;

  const resolvedBgs: string[] = pills.map((pill) => {
    const explicitBg = pill.items.find((s) => s.bg)?.bg ?? config.globalBg;
    if (explicitBg) {
      return explicitBg;
    }
    const chosen = bgs[bgIndex % bgs.length];
    bgIndex += 1;
    return chosen;
  });

  // Resolve to concrete SGR background parameters so semantic aliases (e.g. 'surface'
  // vs '#313244') or 16-color palette collisions are detected as identical backgrounds.
  const resolvedBgSgr = resolvedBgs.map((bg) => parseColorSgrParams(bg, true, colorLevel, theme));

  const colState = gradCollector ? { col: 0 } : undefined;
  let out = '';

  // Leading cap for this contiguous run (terminal-transparent background, fg = first pill bg).
  if (useGlyphs) {
    const startCap =
      config.powerline.startCap !== undefined ? config.powerline.startCap : glyphs.startCap;
    if (startCap) {
      out += colorizeAnsi(startCap, {
        fg: resolvedBgs[0],
        colorLevel,
        theme,
      });
      if (colState) {
        colState.col += displayWidth(startCap);
      }
    }
  }

  let alignStopped = false;

  for (let i = 0; i < pills.length; i += 1) {
    const pill = pills[i];
    if (pill.items.some((s) => s.excludeFromAutoAlign)) {
      alignStopped = true;
    }
    const pillBg = resolvedBgs[i];
    const leftPadStyled = leftPad ? colorizeAnsi(leftPad, { bg: pillBg, colorLevel, theme }) : '';
    const rightPadStyled = rightPad
      ? colorizeAnsi(rightPad, { bg: pillBg, colorLevel, theme })
      : '';

    if (colState) {
      colState.col += leftPadWidth;
    }

    let inner = renderPillInner(
      pill,
      pillBg,
      config,
      colorLevel,
      theme,
      lineGradientCoords,
      colState,
      gradCollector,
    );

    if (!isRightSide && !alignStopped && columnMinWidths) {
      const minWidth = columnMinWidths[i];
      if (minWidth && minWidth > 0) {
        const innerWidth = displayWidth(inner);
        if (innerWidth < minWidth) {
          const extraLen = minWidth - innerWidth;
          const extra = ' '.repeat(extraLen);
          inner += colorizeAnsi(extra, { bg: pillBg, colorLevel, theme });
          if (colState) {
            colState.col += extraLen;
          }
        }
      }
    }

    if (colState) {
      colState.col += rightPadWidth;
    }

    out += `${leftPadStyled}${inner}${rightPadStyled}`;

    if (i < pills.length - 1) {
      if (!useGlyphs) {
        // Flat connected pills (`powerline.enabled: true, style: 'none'`): abut adjacent
        // colored blocks directly (zero transparent gap) while preserving each pill's padding,
        // matching Codex's `gap: 0` Powerline pill layout.
        continue;
      }

      const nextBg = resolvedBgs[i + 1];
      const sameBg =
        pillBg === nextBg ||
        (resolvedBgSgr[i] !== null && resolvedBgSgr[i] === resolvedBgSgr[i + 1]);

      // Powerline arrow polarity:
      // - Left runs flow right (``): fg = current pill bg, bg = next pill bg.
      // - Right runs flow left (``): fg = next pill bg, bg = current pill bg.
      // When adjacent pills share a background (or style === 'thin'), emit a thin divider instead.
      let transitionGlyph = '';
      if (isRightSide) {
        if (config.powerline.style === 'thin' || sameBg) {
          if (glyphs.rightThin) {
            transitionGlyph = glyphs.rightThin;
            out += colorizeAnsi(glyphs.rightThin, {
              fg: theme.separator,
              bg: pillBg,
              colorLevel,
              theme,
            });
          }
        } else if (glyphs.right) {
          transitionGlyph = glyphs.right;
          out += colorizeAnsi(glyphs.right, {
            fg: nextBg,
            bg: pillBg,
            colorLevel,
            theme,
          });
        }
      } else if (config.powerline.style === 'thin' || sameBg) {
        if (glyphs.leftThin) {
          transitionGlyph = glyphs.leftThin;
          out += colorizeAnsi(glyphs.leftThin, {
            fg: theme.separator,
            bg: pillBg,
            colorLevel,
            theme,
          });
        }
      } else if (glyphs.left) {
        transitionGlyph = glyphs.left;
        out += colorizeAnsi(glyphs.left, {
          fg: pillBg,
          bg: nextBg,
          colorLevel,
          theme,
        });
      }

      if (colState && transitionGlyph) {
        colState.col += displayWidth(transitionGlyph);
      }
    }
  }

  // Trailing cap for this contiguous run (terminal-transparent background, fg = last pill bg).
  if (useGlyphs) {
    const endCap = config.powerline.endCap !== undefined ? config.powerline.endCap : glyphs.endCap;
    if (endCap) {
      out += colorizeAnsi(endCap, {
        fg: resolvedBgs[resolvedBgs.length - 1],
        colorLevel,
        theme,
      });
      if (colState) {
        colState.col += displayWidth(endCap);
      }
    }
  }

  return { output: out, nextBgIndex: bgIndex };
}

function renderPlainAnsiRun(
  runItems: LineItem[],
  options: {
    config: ResolvedStatuslineConfig;
    colorLevel: 0 | 1 | 2 | 3;
    theme: ThemePalette;
    lineGradientCoords?: Map<RenderedSegment, GradientColRange>;
    gradCollector?: CollectedGradSpan[];
  },
): string {
  const { config, colorLevel, theme, lineGradientCoords, gradCollector } = options;
  const { leftPad, rightPad } = resolvePillPadding(config);
  const leftPadWidth = leftPad ? displayWidth(leftPad) : 0;
  const rightPadWidth = rightPad ? displayWidth(rightPad) : 0;
  const colState = gradCollector ? { col: 0 } : undefined;
  let lastWidgetStyle: { fg: string; bg?: string } | undefined;
  let out = '';

  for (let i = 0; i < runItems.length; i += 1) {
    const item = runItems[i];
    if (item.kind === 'separator') {
      const cleanSep = sanitizeTerminalText(item.segment.text);
      const inherit =
        config.inheritSeparatorColors === true &&
        lastWidgetStyle !== undefined &&
        !item.segment.fg &&
        !item.segment.bg;
      out += colorizeAnsi(cleanSep, {
        fg: inherit ? lastWidgetStyle!.fg : (item.segment.fg ?? theme.separator),
        bg: inherit ? lastWidgetStyle!.bg : item.segment.bg,
        dim: item.segment.dim,
        colorLevel,
        theme,
      });
      if (colState) {
        colState.col += displayWidth(cleanSep);
      }
      continue;
    }

    if (item.kind === 'pill') {
      const explicitBg = item.items.find((s) => s.bg)?.bg ?? config.globalBg;
      if (explicitBg && colorLevel > 0 && colState) {
        colState.col += leftPadWidth;
      }
      const inner = renderPillInner(
        item,
        explicitBg,
        config,
        colorLevel,
        theme,
        lineGradientCoords,
        colState,
        gradCollector,
      );
      if (explicitBg && colorLevel > 0) {
        const leftPadStyled = leftPad
          ? colorizeAnsi(leftPad, { bg: explicitBg, colorLevel, theme })
          : '';
        const rightPadStyled = rightPad
          ? colorizeAnsi(rightPad, { bg: explicitBg, colorLevel, theme })
          : '';
        out += `${leftPadStyled}${inner}${rightPadStyled}`;
        if (colState) {
          colState.col += rightPadWidth;
        }
      } else {
        out += inner;
      }

      const lastSeg = item.items[item.items.length - 1];
      if (lastSeg) {
        lastWidgetStyle = resolveInheritedSeparatorColors(
          lastSeg,
          explicitBg,
          config,
          theme,
          lineGradientCoords,
        );
      }

      const next = runItems[i + 1];
      if (next && next.kind === 'pill' && config.defaultSeparator) {
        const inherit = config.inheritSeparatorColors === true && lastWidgetStyle !== undefined;
        out += colorizeAnsi(config.defaultSeparator, {
          fg: inherit ? lastWidgetStyle!.fg : theme.separator,
          bg: inherit ? lastWidgetStyle!.bg : undefined,
          colorLevel,
          theme,
        });
        if (colState) {
          colState.col += displayWidth(config.defaultSeparator);
        }
      }
    }
  }

  return out;
}

function computeFlexGaps(runWidths: number[], targetWidth: number): number[] {
  const gapCount = runWidths.length - 1;
  if (gapCount <= 0) {
    return [];
  }

  const contentWidth = runWidths.reduce((sum, w) => sum + w, 0);
  const hasLeadingEmpty = runWidths[0] === 0;
  // Non-empty adjacent runs require a 1-space gutter, whereas a leading empty run
  // (right-aligned `[flex, widgets]`) can collapse to 0 spaces when content fills targetWidth.
  const minGapTotal = hasLeadingEmpty ? gapCount - 1 : gapCount;
  const remaining = Math.max(minGapTotal, targetWidth - contentWidth);

  const gaps: number[] = [];
  if (hasLeadingEmpty && remaining < gapCount) {
    // Tight fit: collapse leading flex to 0 spaces while keeping 1-space gutters between runs.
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

function combineRenderedRuns(renderedRuns: string[], targetWidth: number): string {
  if (renderedRuns.length === 1) {
    return renderedRuns[0];
  }
  const runWidths = renderedRuns.map((part) => displayWidth(part));
  const gaps = computeFlexGaps(runWidths, targetWidth);
  let combined = '';
  for (let r = 0; r < renderedRuns.length; r += 1) {
    combined += renderedRuns[r];
    if (r < gaps.length && gaps[r] > 0) {
      combined += ' '.repeat(gaps[r]);
    }
  }
  return combined;
}

function capColumnMinWidthsForLine(
  runs: LineItem[][],
  columnMinWidths: number[] | undefined,
  config: ResolvedStatuslineConfig,
  colorLevel: 0 | 1 | 2 | 3,
  theme: ThemePalette,
  targetWidth: number,
  bgIndexStart: number,
): number[] | undefined {
  if (!columnMinWidths || columnMinWidths.length === 0 || runs[0].length === 0) {
    return undefined;
  }
  if (config.truncateMode === 'none') {
    return columnMinWidths;
  }

  // Measure natural rendered line width without column alignment padding so alignment
  // never pushes an otherwise fitting line past `targetWidth` and triggers widget drops.
  let naturalContentWidth = 0;
  let tmpBgIndex = bgIndexStart;
  for (let r = 0; r < runs.length; r += 1) {
    if (runs[r].length === 0) {
      continue;
    }
    const res = renderPowerlineRun(runs[r], {
      config,
      colorLevel,
      theme,
      isRightSide: r > 0 && runs.length > 1,
      bgIndexStart: tmpBgIndex,
    });
    tmpBgIndex = res.nextBgIndex;
    naturalContentWidth += displayWidth(res.output);
  }
  const gapCount = runs.length - 1;
  const hasLeadingEmpty = runs[0].length === 0;
  const minGapTotal = gapCount > 0 ? (hasLeadingEmpty ? gapCount - 1 : gapCount) : 0;
  let slack = Math.max(0, targetWidth - (naturalContentWidth + minGapTotal));

  const leftPills = runs[0].filter((item): item is WidgetPill => item.kind === 'pill');
  const effective: number[] = [];
  for (let c = 0; c < leftPills.length && c < columnMinWidths.length; c += 1) {
    const pill = leftPills[c];
    if (pill.items.some((s) => s.excludeFromAutoAlign)) {
      break;
    }
    const targetColW = columnMinWidths[c] ?? 0;
    const naturalW = measurePillNaturalInnerWidth(pill);
    const needed = Math.max(0, targetColW - naturalW);
    if (needed <= slack) {
      effective.push(targetColW);
      slack -= needed;
    } else {
      break;
    }
  }
  return effective.length > 0 ? effective : undefined;
}

function renderItemsAtColorLevel(
  items: LineItem[],
  options: {
    config: ResolvedStatuslineConfig;
    colorLevel: 0 | 1 | 2 | 3;
    theme: ThemePalette;
    targetWidth: number;
    bgIndexStart: number;
    columnMinWidths?: number[];
  },
): { rendered: string; nextBgIndex: number } {
  const { config, colorLevel, theme, targetWidth, columnMinWidths } = options;
  // Powerline pills require background colors; degrade to plain ANSI separators when colorLevel === 0.
  const usePowerline = config.powerline.enabled && colorLevel > 0;

  // Split items into runs separated by flex springs
  const runs: LineItem[][] = [[]];
  for (const item of items) {
    if (item.kind === 'flex') {
      runs.push([]);
    } else {
      runs[runs.length - 1].push(item);
    }
  }

  const effectiveColumnMinWidths = usePowerline
    ? capColumnMinWidthsForLine(
        runs,
        columnMinWidths,
        config,
        colorLevel,
        theme,
        targetWidth,
        options.bgIndexStart,
      )
    : undefined;

  const renderAllRuns = (
    lineGradientCoords?: Map<RenderedSegment, GradientColRange>,
    collectSpans?: CollectedGradSpan[][],
  ): { renderedRuns: string[]; nextBgIndex: number } => {
    let bgIndex = options.bgIndexStart;
    const renderedRuns: string[] = [];

    for (let r = 0; r < runs.length; r += 1) {
      const run = runs[r];
      const runSpans: CollectedGradSpan[] | undefined = collectSpans ? [] : undefined;
      if (collectSpans && runSpans) {
        collectSpans.push(runSpans);
      }
      if (run.length === 0) {
        renderedRuns.push('');
        continue;
      }
      if (usePowerline) {
        const res = renderPowerlineRun(run, {
          config,
          colorLevel,
          theme,
          isRightSide: r > 0 && runs.length > 1,
          bgIndexStart: bgIndex,
          columnMinWidths: r === 0 ? effectiveColumnMinWidths : undefined,
          lineGradientCoords,
          gradCollector: runSpans,
        });
        renderedRuns.push(res.output);
        bgIndex = res.nextBgIndex;
      } else {
        renderedRuns.push(
          renderPlainAnsiRun(run, {
            config,
            colorLevel,
            theme,
            lineGradientCoords,
            gradCollector: runSpans,
          }),
        );
      }
    }

    return { renderedRuns, nextBgIndex: bgIndex };
  };

  if (isGradientSpec(config.globalFg) && colorLevel > 0) {
    // Pass 1: measure exact horizontal column offsets of all whole-line gradient segments
    // across Powerline caps/padding/autoAlign/separators and flex springs.
    const collectedByRun: CollectedGradSpan[][] = [];
    const pass1 = renderAllRuns(undefined, collectedByRun);
    const runWidths = pass1.renderedRuns.map((part) => displayWidth(part));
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
      return {
        rendered: combineRenderedRuns(pass1.renderedRuns, targetWidth),
        nextBgIndex: pass1.nextBgIndex,
      };
    }

    const totalCols = Math.max(1, maxEnd - minCol);
    const lineGradientCoords = new Map<RenderedSegment, GradientColRange>();
    for (const entry of positioned) {
      lineGradientCoords.set(entry.seg, {
        startCol: entry.absCol - minCol,
        totalCols,
      });
    }

    // Pass 2: render with continuous whole-line gradient column coordinates.
    const pass2 = renderAllRuns(lineGradientCoords);
    return {
      rendered: combineRenderedRuns(pass2.renderedRuns, targetWidth),
      nextBgIndex: pass2.nextBgIndex,
    };
  }

  const singlePass = renderAllRuns();
  return {
    rendered: combineRenderedRuns(singlePass.renderedRuns, targetWidth),
    nextBgIndex: singlePass.nextBgIndex,
  };
}

function dropLowestPriorityPill(items: LineItem[]): LineItem[] | null {
  let lowestIndex = -1;
  let lowestPriority = Infinity;
  let pillCount = 0;

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (item.kind === 'pill') {
      pillCount += 1;
      // Tie-breaker: drop rightmost lowest-priority pill first (<=)
      if (item.priority <= lowestPriority) {
        lowestPriority = item.priority;
        lowestIndex = i;
      }
    }
  }

  if (pillCount <= 1 || lowestIndex === -1) {
    return null;
  }

  const reduced = items.filter((_, idx) => idx !== lowestIndex);
  return groupSegmentsIntoItems(itemsToLine(reduced));
}

function renderSingleLine(
  line: RenderedLine,
  options: {
    config: ResolvedStatuslineConfig;
    colorLevel: 0 | 1 | 2 | 3;
    theme: ThemePalette;
    targetWidth: number;
    hardMaxWidth: number;
    bgIndexStart: number;
    columnMinWidths?: number[];
  },
): { rendered: string; nextBgIndex: number } {
  const { config, colorLevel, theme, targetWidth, hardMaxWidth, bgIndexStart, columnMinWidths } =
    options;
  let items = groupSegmentsIntoItems(line);
  if (items.length === 0) {
    return { rendered: '', nextBgIndex: bgIndexStart };
  }

  const maxAllowedWidth = Math.min(targetWidth, hardMaxWidth);

  const renderAttempt = (
    currentItems: LineItem[],
    level: 0 | 1 | 2 | 3,
  ): { rendered: string; nextBgIndex: number } =>
    renderItemsAtColorLevel(currentItems, {
      config,
      colorLevel: level,
      theme,
      targetWidth: maxAllowedWidth,
      bgIndexStart,
      columnMinWidths,
    });

  let result = renderAttempt(items, colorLevel);

  // Enforce terminal column width according to truncateMode
  if (config.truncateMode !== 'none' && displayWidth(result.rendered) > maxAllowedWidth) {
    if (config.truncateMode === 'drop' || config.truncateMode === 'smart') {
      while (displayWidth(result.rendered) > maxAllowedWidth) {
        const nextItems = dropLowestPriorityPill(items);
        if (!nextItems) {
          break;
        }
        items = nextItems;
        result = renderAttempt(items, colorLevel);
      }
    }

    if (displayWidth(result.rendered) > maxAllowedWidth) {
      result = {
        rendered: truncateAnsi(result.rendered, maxAllowedWidth),
        nextBgIndex: result.nextBgIndex,
      };
    }
  }

  // Enforce Grok CLI's 1024-char total-length-including-ANSI limit via 3-stage degradation:
  // 1) downgrade colorLevel (3 -> 2 -> 1 -> 0) to shrink escape overhead,
  // 2) drop lowest-priority pills,
  // 3) iteratively shrink display width (with a hard plain-text slice failsafe).
  if (config.activeHarness === 'grok' && result.rendered.length > GROK_MAX_LINE_CHARS) {
    let fallbackLevel: 0 | 1 | 2 | 3 = colorLevel;
    while (fallbackLevel > 0 && result.rendered.length > GROK_MAX_LINE_CHARS) {
      fallbackLevel = (fallbackLevel - 1) as 0 | 1 | 2 | 3;
      result = renderAttempt(items, fallbackLevel);
      if (config.truncateMode !== 'none' && displayWidth(result.rendered) > maxAllowedWidth) {
        result.rendered = truncateAnsi(result.rendered, maxAllowedWidth);
      }
    }

    while (result.rendered.length > GROK_MAX_LINE_CHARS) {
      const nextItems = dropLowestPriorityPill(items);
      if (!nextItems) {
        break;
      }
      items = nextItems;
      result = renderAttempt(items, fallbackLevel);
    }

    if (result.rendered.length > GROK_MAX_LINE_CHARS) {
      let widthCap = Math.min(displayWidth(result.rendered), GROK_MAX_LINE_CHARS);
      while (result.rendered.length > GROK_MAX_LINE_CHARS && widthCap > 1) {
        widthCap = Math.max(
          1,
          widthCap - Math.max(1, Math.ceil((result.rendered.length - GROK_MAX_LINE_CHARS) / 4)),
        );
        result.rendered = truncateAnsi(result.rendered, widthCap);
      }
    }

    if (result.rendered.length > GROK_MAX_LINE_CHARS) {
      result.rendered = `${stripAnsiCodes(result.rendered).slice(0, GROK_MAX_LINE_CHARS - 1)}…`;
    }
  }

  return result;
}

export interface RenderAnsiOptions {
  /** Optional configuration load warnings surfaced as a leading `[! config error]` badge. */
  configWarnings?: string[];
}

/**
 * Render normalized IR lines into a multi-line ANSI string supporting Powerline,
 * 16/256/TrueColor palettes, OKLab per-widget and whole-line gradients, `dim: 'parens'`,
 * `defaultPaddingSide`, `inheritSeparatorColors`, multi-column `autoAlign` with
 * `excludeFromAutoAlign`, flex springs, priority-based width truncation,
 * OSC 8 hyperlinks, and Grok's 1024-char ANSI-inclusive line cap.
 */
export function renderAnsi(
  lines: RenderedLine[],
  config: ResolvedStatuslineConfig,
  status: NormalizedStatusContext,
  options?: RenderAnsiOptions,
): string {
  const theme = getTheme(config.theme);
  const effectiveColorLevel = Math.min(
    colorLevelToNumber(config.colorLevel),
    status.terminal.colorLevel,
  ) as 0 | 1 | 2 | 3;

  const terminalWidth = status.terminal.width || 120;
  const targetWidth = computeTargetWidth(terminalWidth, config.flexMode, status);
  const insetLeft =
    typeof status.terminal.insetLeft === 'number' &&
    Number.isFinite(status.terminal.insetLeft) &&
    status.terminal.insetLeft > 0
      ? Math.floor(status.terminal.insetLeft)
      : 0;

  const linesWithWarnings = prependConfigWarningSegment(lines, options?.configWarnings);

  const normalizedLines = linesWithWarnings
    .map(normalizeRenderedLine)
    .filter((line) => line.segments.length > 0);

  const cappedLines =
    config.activeHarness === 'grok' ? normalizedLines.slice(0, GROK_MAX_LINES) : normalizedLines;

  if (cappedLines.length === 0) {
    return '';
  }

  // Optional Powerline autoAlign: align multi-column leading pills across lines,
  // stopping on each line once any pill carries `excludeFromAutoAlign: true`.
  let columnMinWidths: number[] | undefined;
  if (
    config.powerline.enabled &&
    effectiveColorLevel > 0 &&
    config.powerline.autoAlign &&
    cappedLines.length > 1
  ) {
    const colMax: number[] = [];
    for (const line of cappedLines) {
      const items = groupSegmentsIntoItems(line);
      const leftPills: WidgetPill[] = [];
      for (const item of items) {
        if (item.kind === 'flex') {
          break;
        }
        if (item.kind === 'pill') {
          leftPills.push(item);
        }
      }
      for (let colIdx = 0; colIdx < leftPills.length; colIdx += 1) {
        const pill = leftPills[colIdx];
        if (pill.items.some((s) => s.excludeFromAutoAlign)) {
          break;
        }
        const w = measurePillNaturalInnerWidth(pill);
        if (w > (colMax[colIdx] ?? 0)) {
          colMax[colIdx] = w;
        }
      }
    }
    if (colMax.length > 0) {
      columnMinWidths = colMax;
    }
  }

  const outputLines: string[] = [];
  let bgIndex = 0;

  for (const line of cappedLines) {
    const startIdx = config.powerline.continueThemeAcrossLines ? bgIndex : 0;
    const { rendered, nextBgIndex } = renderSingleLine(line, {
      config,
      colorLevel: effectiveColorLevel,
      theme,
      targetWidth,
      hardMaxWidth: terminalWidth,
      bgIndexStart: startIdx,
      columnMinWidths,
    });
    bgIndex = nextBgIndex;
    if (rendered.length > 0) {
      outputLines.push(rendered);
    }
  }

  let finalLines = outputLines;
  if (
    config.powerline.enabled &&
    effectiveColorLevel > 0 &&
    config.powerline.autoAlign &&
    outputLines.length > 1
  ) {
    const maxW = Math.min(targetWidth, Math.max(...outputLines.map((l) => displayWidth(l))));
    finalLines = outputLines.map((l) => {
      const curW = displayWidth(l);
      if (curW >= maxW) return l;
      const padTarget =
        config.activeHarness === 'grok'
          ? Math.min(maxW, curW + Math.max(0, GROK_MAX_LINE_CHARS - l.length))
          : maxW;
      return padTarget > curW ? padRight(l, padTarget) : l;
    });
  }

  if (insetLeft > 0 && finalLines.length > 0) {
    // Prefix with SGR reset when ANSI is enabled so host CLIs that trim raw stdout
    // whitespace (e.g. Go `strings.TrimSpace`) preserve the transparent left margin.
    const leftPrefix =
      effectiveColorLevel > 0 ? `${RESET}${' '.repeat(insetLeft)}` : ' '.repeat(insetLeft);
    return finalLines.map((l) => `${leftPrefix}${l}`).join('\n');
  }

  return finalLines.join('\n');
}
