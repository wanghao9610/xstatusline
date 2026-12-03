import { colorLevelToNumber, type FlexMode } from '../config/schema.js';
import type { NormalizedStatusContext, ResolvedStatuslineConfig } from '../core/types.js';
import { normalizeRenderedLine, type RenderedLine, type RenderedSegment } from './ir.js';
import { POWERLINE_GLYPHS, getTheme, resolveSemanticColor, type ThemePalette } from './themes.js';
import { displayWidth, padRight, stripAnsiCodes, truncateAnsi } from './width.js';

const RESET = '\u001B[0m';
const INTERNAL_BG_RESET_REGEX = /\u001B\[(?:0?|49)m/g;
const CONTROL_CHARS_REGEX = /[\u0000-\u001F\u007F-\u009F]/g;
const CONTROL_CHARS_EXCEPT_LF_REGEX = /[\u0000-\u0009\u000B-\u001F\u007F-\u009F]/g;
const ANSI_SGR_OR_OTHER_REGEX =
  /(\u001B\[[0-9;]*m)|(?:\u001B\][^\u0007\u001B\u009C]*(?:\u0007|\u001B\\|\u009C)?|\u001B[PX^_][^\u001B\u009C]*(?:\u001B\\|\u009C)?|\u001B\[[0-?]*[ -/]*[@-~]|\u001B[@-Z\\-_]|\u009B[0-?]*[ -/]*[@-~])/g;
const GROK_MAX_LINE_CHARS = 1024;
const GROK_MAX_LINES = 5;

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
  if (lowered in NAMED_FG_CODES) {
    const fgCode = NAMED_FG_CODES[lowered];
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

export interface AnsiStyleOptions {
  fg?: string;
  bg?: string;
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  underline?: boolean;
  colorLevel: 0 | 1 | 2 | 3;
  theme?: ThemePalette;
}

/**
 * Apply ANSI SGR styling to `text` and terminate with a reset sequence.
 * When `colorLevel === 0`, returns `text` with no ANSI codes.
 */
export function colorizeAnsi(text: string, options: AnsiStyleOptions): string {
  if (text.length === 0 || options.colorLevel === 0) {
    return text;
  }

  const codes: string[] = [];
  if (options.bold) codes.push('1');
  if (options.dim) codes.push('2');
  if (options.italic) codes.push('3');
  if (options.underline) codes.push('4');

  const fgParam = parseColorSgrParams(options.fg, false, options.colorLevel, options.theme);
  if (fgParam) codes.push(fgParam);

  const bgParam = parseColorSgrParams(options.bg, true, options.colorLevel, options.theme);
  if (bgParam) codes.push(bgParam);

  if (codes.length === 0) {
    return text;
  }

  // Emit each SGR attribute/color as its own escape sequence (each <= 19 chars) so
  // Ink 5's `@alcalzone/ansi-tokenize` (`parseAnsiCode` 19-char slice limit) parses
  // truecolor fg+bg+bold combinations accurately without spilling escape bytes into cells.
  const openSeq = codes.map((code) => `\u001B[${code}m`).join('');
  return `${openSeq}${text}${RESET}`;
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
    const used = status.contextWindow?.usedPercent ?? 0;
    if (status.harness.id !== 'claude' || used < 70) {
      return safeWidth;
    }
  }
  // full-minus-40 (or Claude full-until-compact once >= 70%):
  // monotonic with safe floor of min(safeWidth, 60) so narrow widths never cliff-drop.
  return Math.max(Math.min(safeWidth, 60), safeWidth - 40);
}

function renderSegmentText(
  seg: RenderedSegment,
  bgColor: string | undefined,
  config: ResolvedStatuslineConfig,
  colorLevel: 0 | 1 | 2 | 3,
  theme: ThemePalette,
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
  } else {
    const fg = seg.fg ?? config.globalFg ?? theme.fg;
    content = colorizeAnsi(sanitizeTerminalText(seg.text), {
      fg,
      bg: bgColor,
      bold: seg.bold ?? (config.globalBold ? true : undefined),
      dim: seg.dim === true,
      italic: seg.italic,
      underline: seg.underline,
      colorLevel,
      theme,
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
): string {
  let out = '';
  for (let i = 0; i < pill.items.length; i += 1) {
    const seg = pill.items[i];
    out += renderSegmentText(seg, bgColor, config, colorLevel, theme);
    if (i < pill.items.length - 1) {
      const spacer = seg.mergeNoPad ? '' : ' ';
      if (spacer) {
        out += bgColor ? colorizeAnsi(spacer, { bg: bgColor, colorLevel, theme }) : spacer;
      }
    }
  }
  return out;
}

function renderPowerlineRun(
  runItems: LineItem[],
  options: {
    config: ResolvedStatuslineConfig;
    colorLevel: 0 | 1 | 2 | 3;
    theme: ThemePalette;
    isRightSide: boolean;
    bgIndexStart: number;
    firstPillMinWidth?: number;
  },
): { output: string; nextBgIndex: number } {
  const { config, colorLevel, theme, isRightSide, firstPillMinWidth } = options;
  const pills = runItems.filter((item): item is WidgetPill => item.kind === 'pill');
  if (pills.length === 0) {
    return { output: '', nextBgIndex: options.bgIndexStart };
  }

  const glyphs = POWERLINE_GLYPHS[config.powerline.style];
  const useGlyphs = config.powerline.style !== 'none';
  const pad = config.defaultPadding ?? ' ';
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
    }
  }

  for (let i = 0; i < pills.length; i += 1) {
    const pill = pills[i];
    const pillBg = resolvedBgs[i];
    const padStyled = pad ? colorizeAnsi(pad, { bg: pillBg, colorLevel, theme }) : '';
    let inner = renderPillInner(pill, pillBg, config, colorLevel, theme);

    if (!isRightSide && i === 0 && firstPillMinWidth && firstPillMinWidth > 0) {
      const innerWidth = displayWidth(inner);
      if (innerWidth < firstPillMinWidth) {
        const extra = ' '.repeat(firstPillMinWidth - innerWidth);
        inner += colorizeAnsi(extra, { bg: pillBg, colorLevel, theme });
      }
    }

    out += `${padStyled}${inner}${padStyled}`;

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
      if (isRightSide) {
        if (config.powerline.style === 'thin' || sameBg) {
          if (glyphs.rightThin) {
            out += colorizeAnsi(glyphs.rightThin, {
              fg: theme.separator,
              bg: pillBg,
              colorLevel,
              theme,
            });
          }
        } else if (glyphs.right) {
          out += colorizeAnsi(glyphs.right, {
            fg: nextBg,
            bg: pillBg,
            colorLevel,
            theme,
          });
        }
      } else if (config.powerline.style === 'thin' || sameBg) {
        if (glyphs.leftThin) {
          out += colorizeAnsi(glyphs.leftThin, {
            fg: theme.separator,
            bg: pillBg,
            colorLevel,
            theme,
          });
        }
      } else if (glyphs.left) {
        out += colorizeAnsi(glyphs.left, {
          fg: pillBg,
          bg: nextBg,
          colorLevel,
          theme,
        });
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
  },
): string {
  const { config, colorLevel, theme } = options;
  let out = '';

  for (let i = 0; i < runItems.length; i += 1) {
    const item = runItems[i];
    if (item.kind === 'separator') {
      out += colorizeAnsi(sanitizeTerminalText(item.segment.text), {
        fg: item.segment.fg ?? theme.separator,
        bg: item.segment.bg,
        dim: item.segment.dim === true,
        colorLevel,
        theme,
      });
      continue;
    }

    if (item.kind === 'pill') {
      const explicitBg = item.items.find((s) => s.bg)?.bg ?? config.globalBg;
      const inner = renderPillInner(item, explicitBg, config, colorLevel, theme);
      if (explicitBg && colorLevel > 0) {
        const pad = config.defaultPadding ?? ' ';
        const padStyled = pad ? colorizeAnsi(pad, { bg: explicitBg, colorLevel, theme }) : '';
        out += `${padStyled}${inner}${padStyled}`;
      } else {
        out += inner;
      }

      const next = runItems[i + 1];
      if (next && next.kind === 'pill' && config.defaultSeparator) {
        out += colorizeAnsi(config.defaultSeparator, {
          fg: theme.separator,
          colorLevel,
          theme,
        });
      }
    }
  }

  return out;
}

function renderItemsAtColorLevel(
  items: LineItem[],
  options: {
    config: ResolvedStatuslineConfig;
    colorLevel: 0 | 1 | 2 | 3;
    theme: ThemePalette;
    targetWidth: number;
    bgIndexStart: number;
    firstPillMinWidth?: number;
  },
): { rendered: string; nextBgIndex: number } {
  const { config, colorLevel, theme, targetWidth, firstPillMinWidth } = options;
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

  let bgIndex = options.bgIndexStart;
  const renderedRuns: string[] = [];

  for (let r = 0; r < runs.length; r += 1) {
    const run = runs[r];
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
        firstPillMinWidth: r === 0 ? firstPillMinWidth : undefined,
      });
      renderedRuns.push(res.output);
      bgIndex = res.nextBgIndex;
    } else {
      renderedRuns.push(renderPlainAnsiRun(run, { config, colorLevel, theme }));
    }
  }

  if (renderedRuns.length === 1) {
    return { rendered: renderedRuns[0], nextBgIndex: bgIndex };
  }

  const contentWidth = renderedRuns.reduce((sum, part) => sum + displayWidth(part), 0);
  const gapCount = renderedRuns.length - 1;
  const hasLeadingEmpty = renderedRuns[0].length === 0;
  // Non-empty adjacent runs require a 1-space gutter, whereas a leading empty run
  // (right-aligned `[flex, widgets]`) can collapse to 0 spaces when content fills targetWidth.
  const minGapTotal = hasLeadingEmpty ? gapCount - 1 : gapCount;
  const remaining = Math.max(minGapTotal, targetWidth - contentWidth);

  let combined = '';
  if (hasLeadingEmpty && remaining < gapCount) {
    // Tight fit: collapse leading flex to 0 spaces while keeping 1-space gutters between runs.
    for (let r = 0; r < renderedRuns.length; r += 1) {
      combined += renderedRuns[r];
      if (r > 0 && r < gapCount) {
        combined += ' ';
      }
    }
  } else {
    const baseGap = Math.floor(remaining / gapCount);
    const extraGap = remaining % gapCount;
    for (let r = 0; r < renderedRuns.length; r += 1) {
      combined += renderedRuns[r];
      if (r < gapCount) {
        const minForSlot = hasLeadingEmpty && r === 0 ? 0 : 1;
        const spaces = Math.max(minForSlot, baseGap + (r < extraGap ? 1 : 0));
        combined += ' '.repeat(spaces);
      }
    }
  }

  return { rendered: combined, nextBgIndex: bgIndex };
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
    firstPillMinWidth?: number;
  },
): { rendered: string; nextBgIndex: number } {
  const { config, colorLevel, theme, targetWidth, hardMaxWidth, bgIndexStart, firstPillMinWidth } =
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
      firstPillMinWidth,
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

/**
 * Render normalized IR lines into a multi-line ANSI string supporting Powerline,
 * 16/256/TrueColor palettes, flex springs, priority-based width truncation,
 * OSC 8 hyperlinks, and Grok's 1024-char ANSI-inclusive line cap.
 */
export function renderAnsi(
  lines: RenderedLine[],
  config: ResolvedStatuslineConfig,
  status: NormalizedStatusContext,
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

  const normalizedLines = lines
    .map(normalizeRenderedLine)
    .filter((line) => line.segments.length > 0);

  const cappedLines =
    config.activeHarness === 'grok' ? normalizedLines.slice(0, GROK_MAX_LINES) : normalizedLines;

  if (cappedLines.length === 0) {
    return '';
  }

  // Optional Powerline autoAlign: align the first pill column width across lines
  let firstPillMinWidth: number | undefined;
  if (
    config.powerline.enabled &&
    effectiveColorLevel > 0 &&
    config.powerline.autoAlign &&
    cappedLines.length > 1
  ) {
    let maxFirst = 0;
    for (const line of cappedLines) {
      const items = groupSegmentsIntoItems(line);
      const firstPill = items.find((it): it is WidgetPill => it.kind === 'pill');
      if (firstPill) {
        let pillText = '';
        for (let idx = 0; idx < firstPill.items.length; idx += 1) {
          const seg = firstPill.items[idx];
          pillText += seg.text;
          if (idx < firstPill.items.length - 1 && !seg.mergeNoPad) {
            pillText += ' ';
          }
        }
        const w = displayWidth(pillText);
        if (w > maxFirst) maxFirst = w;
      }
    }
    if (maxFirst > 0 && maxFirst < Math.floor(targetWidth / 2)) {
      firstPillMinWidth = maxFirst;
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
      firstPillMinWidth,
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
