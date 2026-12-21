import type { NormalizedStatusContext, ResolvedStatuslineConfig } from '../core/types.js';
import {
  ansi256ToHex,
  isProtectedBadgeSegment,
  prependConfigWarningSegment,
  splitParensRuns,
} from './ansi.js';
import { isGradientSpec, sampleGradientStopColor } from './gradient.js';
import {
  normalizeRenderedLine,
  normalizeRenderedLines,
  type RenderedLine,
  type RenderedSegment,
} from './ir.js';
import { POWERLINE_GLYPHS, getTheme, resolveSemanticColor, type ThemePalette } from './themes.js';
import { displayWidth, segmentGraphemes, stripAnsiCodes, truncateAnsi } from './width.js';

export type CodexThemeColor = 'primary' | 'surface' | 'accent';
export type CodexAnsiColor =
  'black' | 'red' | 'green' | 'yellow' | 'blue' | 'magenta' | 'cyan' | 'white';
export type CodexStatusColor =
  | 'status-model'
  | 'status-path'
  | 'status-branch'
  | 'status-state'
  | 'status-usage'
  | 'status-limit'
  | 'status-metadata'
  | 'status-mode'
  | 'status-thread'
  | 'status-progress';
export type CodexHexColor = `#${string}`;

export type CodexColor = CodexThemeColor | CodexAnsiColor | CodexStatusColor | CodexHexColor;

export interface CodexColElement {
  type: 'col';
  props: {
    gap: number;
  };
  children: Array<CodexElement | null>;
}

export interface CodexRowElement {
  type: 'row';
  props: {
    gap: number;
    background?: CodexColor | null;
    wrap?: 'nowrap' | 'wrap';
    justify?: 'start' | 'center' | 'end' | 'between';
  };
  children: Array<CodexElement | null>;
}

export interface CodexTextElement {
  type: 'text';
  props?: {
    color?: CodexColor | null;
    weight?: 'normal' | 'bold' | null;
    italic?: boolean | null;
    underline?: boolean | null;
  };
  children: Array<CodexElement | null>;
}

export interface CodexLinkElement {
  type: 'link';
  props: {
    href: string;
    title?: string | null;
  };
  children: Array<CodexElement | null>;
}

export interface CodexInlineStyleElement {
  type: 'bold' | 'italic' | 'underline';
  children: Array<CodexElement | null>;
}

export type CodexElement =
  | string
  | CodexColElement
  | CodexRowElement
  | CodexTextElement
  | CodexLinkElement
  | CodexInlineStyleElement;

export type CodexUiTree = CodexElement | null;

/**
 * Hard limits verified from Codex CLI 0.173.0 (`UiTree::from_str`).
 */
export const CODEX_LIMITS = {
  MAX_JSON_BYTES: 65_536,
  MAX_LEAF_TEXT_BYTES: 16_384,
  MAX_NODES: 256,
  MAX_DEPTH: 16,
  MAX_LINK_HREF_BYTES: 8_192,
} as const;

export interface CodexTreeMetrics {
  jsonBytes: number;
  leafTextBytes: number;
  nodeCount: number;
  maxDepth: number;
}

const VALID_NAMED_CODEX_COLORS = new Set<string>([
  'primary',
  'surface',
  'accent',
  'black',
  'red',
  'green',
  'yellow',
  'blue',
  'magenta',
  'cyan',
  'white',
  'status-model',
  'status-path',
  'status-branch',
  'status-state',
  'status-usage',
  'status-limit',
  'status-metadata',
  'status-mode',
  'status-thread',
  'status-progress',
]);

const BRIGHT_ANSI_FALLBACK_HEX: Record<string, CodexHexColor> = {
  gray: '#9ca3af',
  grey: '#9ca3af',
  brightblack: '#6b7280',
  brightred: '#f87171',
  brightgreen: '#4ade80',
  brightyellow: '#facc15',
  brightblue: '#60a5fa',
  brightmagenta: '#c084fc',
  brightcyan: '#22d3ee',
  brightwhite: '#f9fafb',
};

const HEX6_REGEX = /^#[0-9a-fA-F]{6}$/;
const HEX3_REGEX = /^#[0-9a-fA-F]{3}$/;
const CONTROL_CHAR_REGEX = /[\u0000-\u001F\u007F]/;
const CODEX_NBSP = '\u00A0';
const CODEX_ASCII_WHITESPACE_ONLY_REGEX = /^[ \t\n]*$/;

/**
 * Codex CLI 0.173+ `UiTree` (`InlineText::push_leaf`) strips standalone, leading, and trailing
 * ASCII whitespace (`' '`, `'\t'`, `'\n'`). Encode ASCII spaces/tabs in explicit pill padding as
 * U+00A0 (non-breaking space, cell width 1 in ratatui/unicode-width) so horizontal pill padding
 * renders faithfully in Codex rather than collapsing to zero columns.
 */
function toCodexPadding(rawPad: string): string {
  if (!rawPad) {
    return '';
  }
  return rawPad.replace(/[\r\n]+/g, '').replace(/[ \t]/g, CODEX_NBSP);
}

function toCodexColor(
  rawColor: string | undefined,
  theme: ThemePalette,
  colorEnabled: boolean,
): CodexColor | undefined {
  if (!colorEnabled || !rawColor) {
    return undefined;
  }
  const resolved = resolveSemanticColor(rawColor.trim(), theme);
  if (!resolved) {
    return undefined;
  }
  const trimmed = resolved.trim();
  if (!trimmed) {
    return undefined;
  }
  if (isGradientSpec(trimmed)) {
    return sampleGradientStopColor(trimmed, 0.35) ?? undefined;
  }
  if (VALID_NAMED_CODEX_COLORS.has(trimmed)) {
    return trimmed as CodexColor;
  }
  if (HEX6_REGEX.test(trimmed)) {
    return trimmed.toLowerCase() as CodexHexColor;
  }
  if (HEX3_REGEX.test(trimmed)) {
    const [, r, g, b] = trimmed;
    return `#${r}${r}${g}${g}${b}${b}`.toLowerCase() as CodexHexColor;
  }
  const lower = trimmed.toLowerCase();
  if (VALID_NAMED_CODEX_COLORS.has(lower)) {
    return lower as CodexColor;
  }
  // Match chalk/ccstatusline variants like `bgRed`, `bgBrightBlue`, `bright-green`, `bright_cyan`.
  const normalizedAnsi = lower.replace(/^bg/, '').replace(/[-_\s]/g, '');
  if (VALID_NAMED_CODEX_COLORS.has(normalizedAnsi)) {
    return normalizedAnsi as CodexColor;
  }
  if (Object.hasOwn(BRIGHT_ANSI_FALLBACK_HEX, normalizedAnsi)) {
    return BRIGHT_ANSI_FALLBACK_HEX[normalizedAnsi];
  }
  if (lower.startsWith('ansi256:')) {
    const n = Number.parseInt(lower.slice('ansi256:'.length), 10);
    if (Number.isFinite(n) && n >= 0 && n <= 255) {
      return ansi256ToHex(n);
    }
  }
  if (/^\d{1,3}$/.test(lower)) {
    const n = Number.parseInt(lower, 10);
    if (n >= 0 && n <= 255) {
      return ansi256ToHex(n);
    }
  }
  return undefined;
}

function isValidCodexLinkHref(href: string | undefined): href is string {
  if (!href || CONTROL_CHAR_REGEX.test(href)) {
    return false;
  }
  if (!href.startsWith('http://') && !href.startsWith('https://')) {
    return false;
  }
  return Buffer.byteLength(href, 'utf8') <= CODEX_LIMITS.MAX_LINK_HREF_BYTES;
}

export function measureCodexUiTree(tree: CodexUiTree): CodexTreeMetrics {
  const jsonBytes = Buffer.byteLength(JSON.stringify(tree), 'utf8');
  if (tree === null) {
    return { jsonBytes, leafTextBytes: 0, nodeCount: 0, maxDepth: 0 };
  }

  let leafTextBytes = 0;
  let nodeCount = 0;
  let maxDepth = 0;

  const walk = (node: CodexElement | null, depth: number): void => {
    if (node === null) {
      return;
    }
    nodeCount += 1;
    if (depth > maxDepth) {
      maxDepth = depth;
    }
    if (typeof node === 'string') {
      leafTextBytes += Buffer.byteLength(node, 'utf8');
      return;
    }
    for (const child of node.children) {
      walk(child, depth + 1);
    }
  };

  walk(tree, 0);

  return { jsonBytes, leafTextBytes, nodeCount, maxDepth };
}

/**
 * Measure the minimum terminal column width required to render a `CodexUiTree` without
 * horizontal wrapping in Codex CLI 0.173+ (mirroring `PreparedNode::from_node`, which drops
 * standalone ASCII-whitespace-only string children inside `row` containers before applying `gap`,
 * and takes the maximum child width across vertically stacked `col` items).
 */
export function measureCodexUiTreeWidth(tree: CodexUiTree): number {
  if (tree === null) {
    return 0;
  }
  if (typeof tree === 'string') {
    return displayWidth(tree);
  }
  if (tree.type === 'col') {
    let maxChildWidth = 0;
    let pendingStringWidth = 0;
    const flushPendingStrings = (): void => {
      if (pendingStringWidth > maxChildWidth) {
        maxChildWidth = pendingStringWidth;
      }
      pendingStringWidth = 0;
    };
    for (const child of tree.children) {
      if (child === null) {
        continue;
      }
      if (typeof child === 'string') {
        if (CODEX_ASCII_WHITESPACE_ONLY_REGEX.test(child)) {
          continue;
        }
        pendingStringWidth += displayWidth(child);
        continue;
      }
      flushPendingStrings();
      const childWidth = measureCodexUiTreeWidth(child);
      if (childWidth > maxChildWidth) {
        maxChildWidth = childWidth;
      }
    }
    flushPendingStrings();
    return maxChildWidth;
  }
  if (tree.type === 'row') {
    const groupAdjacentStrings = tree.props.justify !== undefined;
    let total = 0;
    let nonEmptyChildren = 0;
    let pendingStringWidth = 0;
    const flushPendingStrings = (): void => {
      if (pendingStringWidth > 0) {
        total += pendingStringWidth;
        nonEmptyChildren += 1;
        pendingStringWidth = 0;
      }
    };
    for (const child of tree.children) {
      if (child === null) {
        continue;
      }
      if (typeof child === 'string') {
        if (CODEX_ASCII_WHITESPACE_ONLY_REGEX.test(child)) {
          continue;
        }
        const childWidth = displayWidth(child);
        if (groupAdjacentStrings) {
          pendingStringWidth += childWidth;
        } else if (childWidth > 0) {
          total += childWidth;
          nonEmptyChildren += 1;
        }
        continue;
      }
      if (groupAdjacentStrings) {
        flushPendingStrings();
      }
      const childWidth = measureCodexUiTreeWidth(child);
      if (childWidth > 0) {
        total += childWidth;
        nonEmptyChildren += 1;
      }
    }
    if (groupAdjacentStrings) {
      flushPendingStrings();
    }
    if (nonEmptyChildren > 1) {
      total += Math.max(0, Math.floor(tree.props.gap)) * (nonEmptyChildren - 1);
    }
    return total;
  }

  let total = 0;
  for (const child of tree.children) {
    total += measureCodexUiTreeWidth(child);
  }
  return total;
}

function exceedsCodexLimits(metrics: CodexTreeMetrics): boolean {
  return (
    metrics.jsonBytes > CODEX_LIMITS.MAX_JSON_BYTES ||
    metrics.leafTextBytes > CODEX_LIMITS.MAX_LEAF_TEXT_BYTES ||
    metrics.nodeCount > CODEX_LIMITS.MAX_NODES ||
    metrics.maxDepth > CODEX_LIMITS.MAX_DEPTH
  );
}

interface BuildSegmentOptions {
  pillGradientFg?: CodexHexColor;
  suppressParensDim?: boolean;
}

function isSameSpec(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) {
    return false;
  }
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

function resolveCodexSegmentFgColor(
  segment: RenderedSegment,
  config: ResolvedStatuslineConfig,
  theme: ThemePalette,
  colorEnabled: boolean,
  pillGradientFg?: CodexHexColor,
): CodexColor | undefined {
  if (!colorEnabled) {
    return undefined;
  }
  if (
    pillGradientFg &&
    segment.kind === 'widget' &&
    !segment.rawAnsi &&
    !segment.runsColored &&
    !isProtectedBadgeSegment(segment, config)
  ) {
    if (segment.fg && isGradientSpec(segment.fg) && !isSameSpec(segment.fg, config.globalFg)) {
      return toCodexColor(segment.fg, theme, colorEnabled);
    }
    return pillGradientFg;
  }
  return toCodexColor(
    segment.fg ?? (segment.dim === true ? 'muted' : config.globalFg),
    theme,
    colorEnabled,
  );
}

function buildInlineSegmentNode(
  segment: RenderedSegment,
  config: ResolvedStatuslineConfig,
  theme: ThemePalette,
  colorEnabled: boolean,
  options?: BuildSegmentOptions,
): CodexElement {
  const cleanText = stripAnsiCodes(segment.text);
  const fgColor = resolveCodexSegmentFgColor(
    segment,
    config,
    theme,
    colorEnabled,
    options?.pillGradientFg,
  );
  const isBold = segment.bold ?? Boolean(config.globalBold && segment.kind === 'widget');
  const isItalic = Boolean(segment.italic);
  const isUnderline = Boolean(segment.underline);

  const textProps: NonNullable<CodexTextElement['props']> = {};
  if (fgColor) textProps.color = fgColor;
  if (isBold) textProps.weight = 'bold';
  if (isItalic) textProps.italic = true;
  if (isUnderline) textProps.underline = true;

  let leafNode: CodexElement;
  if (segment.dim === 'parens' && colorEnabled && !options?.suppressParensDim) {
    const runs = splitParensRuns(cleanText);
    const hasParens = runs.some((r) => r.inParens);
    if (hasParens) {
      const mutedColor = toCodexColor('muted', theme, colorEnabled) ?? 'status-metadata';
      if (runs.length === 1 && runs[0].inParens) {
        const parenProps: NonNullable<CodexTextElement['props']> = {
          color: mutedColor,
        };
        if (isItalic) parenProps.italic = true;
        if (isUnderline) parenProps.underline = true;
        leafNode = {
          type: 'text',
          props: parenProps,
          children: [runs[0].text],
        };
      } else {
        const children: CodexElement[] = runs.map((run) =>
          run.inParens
            ? {
                type: 'text',
                props: {
                  color: mutedColor,
                  ...(isBold ? { weight: 'normal' as const } : {}),
                },
                children: [run.text],
              }
            : run.text,
        );
        leafNode =
          Object.keys(textProps).length > 0
            ? {
                type: 'text',
                props: textProps,
                children,
              }
            : {
                type: 'text',
                children,
              };
      }
    } else {
      leafNode =
        Object.keys(textProps).length > 0
          ? {
              type: 'text',
              props: textProps,
              children: [cleanText],
            }
          : cleanText;
    }
  } else {
    leafNode =
      Object.keys(textProps).length > 0
        ? {
            type: 'text',
            props: textProps,
            children: [cleanText],
          }
        : cleanText;
  }

  if (isValidCodexLinkHref(segment.linkUrl)) {
    leafNode = {
      type: 'link',
      props: { href: segment.linkUrl },
      children: [leafNode],
    };
  }

  return leafNode;
}

function buildPillElement(
  run: RenderedSegment[],
  pillBg: CodexColor | undefined,
  config: ResolvedStatuslineConfig,
  theme: ThemePalette,
  colorEnabled: boolean,
  pad: string,
  segOptions?: BuildSegmentOptions,
): CodexElement {
  const codexPad = toCodexPadding(pad);
  const padSide = config.defaultPaddingSide ?? 'both';
  const leftPad = codexPad.length > 0 && padSide !== 'right' ? codexPad : '';
  const rightPad = codexPad.length > 0 && padSide !== 'left' ? codexPad : '';

  // Group consecutive `mergeNoPad` segments into tight (`gap: 0`) clusters separated by
  // padded `merge` boundaries (`gap: 1`), because Codex CLI 0.173+ drops standalone `' '`
  // string children inside `row` containers (`PreparedNode::from_node` -> `None`).
  const clusters: CodexElement[][] = [[]];

  for (let r = 0; r < run.length; r += 1) {
    const item = run[r];
    if (r > 0 && !run[r - 1].mergeNoPad) {
      clusters.push([]);
    }
    const inlineNode = buildInlineSegmentNode(item, config, theme, colorEnabled, segOptions);
    let node: CodexElement = inlineNode;
    if (!pillBg) {
      const itemBg = toCodexColor(item.bg ?? config.globalBg, theme, colorEnabled);
      if (itemBg) {
        // CRITICAL Codex 0.173 invariant: `background` exists ONLY on `row`, NEVER on `text`.
        const itemChildren: CodexElement[] = [];
        if (leftPad) itemChildren.push(leftPad);
        itemChildren.push(inlineNode);
        if (rightPad) itemChildren.push(rightPad);
        node = {
          type: 'row',
          props: {
            gap: 0,
            background: itemBg,
            wrap: 'nowrap',
          },
          children: itemChildren,
        };
      }
    }
    clusters[clusters.length - 1].push(node);
  }

  const clusterNodes: CodexElement[] = clusters.map((cluster) =>
    cluster.length === 1
      ? cluster[0]
      : {
          type: 'row',
          props: {
            gap: 0,
            wrap: 'nowrap',
          },
          children: cluster,
        },
  );

  // CRITICAL Codex 0.173 invariant: `background` exists ONLY on `row`, NEVER on `text`.
  if (pillBg) {
    if (leftPad || rightPad) {
      const innerChildren: CodexElement[] =
        clusterNodes.length === 1
          ? clusters[0]
          : [
              {
                type: 'row',
                props: {
                  gap: 1,
                  wrap: 'nowrap',
                },
                children: clusterNodes,
              },
            ];
      const pillChildren: CodexElement[] = [];
      if (leftPad) pillChildren.push(leftPad);
      pillChildren.push(...innerChildren);
      if (rightPad) pillChildren.push(rightPad);
      return {
        type: 'row',
        props: {
          gap: 0,
          background: pillBg,
          wrap: 'nowrap',
        },
        children: pillChildren,
      };
    }

    return {
      type: 'row',
      props: {
        gap: clusterNodes.length > 1 ? 1 : 0,
        background: pillBg,
        wrap: 'nowrap',
      },
      children: clusterNodes.length > 1 ? clusterNodes : clusters[0],
    };
  }

  if (clusterNodes.length === 1) {
    return clusterNodes[0];
  }

  return {
    type: 'row',
    props: {
      gap: 1,
      wrap: 'nowrap',
    },
    children: clusterNodes,
  };
}

interface BuildGroupOptions {
  colorEnabled: boolean;
  usePowerlinePills: boolean;
  usePowerlineGlyphs: boolean;
  isRightSide: boolean;
  startPillIndex: number;
  startLinePillIndex: number;
  totalLinePills: number;
  globalGradientSpec?: string;
  suppressParensDim?: boolean;
}

function buildGroupElements(
  segments: RenderedSegment[],
  config: ResolvedStatuslineConfig,
  theme: ThemePalette,
  options: BuildGroupOptions,
): { elements: CodexElement[]; nextPillIndex: number; nextLinePillIndex: number } {
  const {
    colorEnabled,
    usePowerlinePills,
    usePowerlineGlyphs,
    isRightSide,
    totalLinePills,
    globalGradientSpec,
    suppressParensDim,
  } = options;
  const isCompact = config.codex?.compact === true;
  // Compact mode strips pill padding and implicit decorative separators so more widgets
  // fit Codex's footer with fewer UiTree nodes.
  const pad = isCompact ? '' : stripAnsiCodes(config.defaultPadding ?? ' ');
  const defaultSep = stripAnsiCodes(config.defaultSeparator ?? ' │ ').trim();
  const sepColor = toCodexColor('separator', theme, colorEnabled);
  const segmentBgs = theme.segmentBgs.length > 0 ? theme.segmentBgs : [theme.surface];
  let pillIndex = options.startPillIndex;
  let linePillIndex = options.startLinePillIndex;

  const sampleNextPillGradientFg = (): CodexHexColor | undefined => {
    const idx = linePillIndex;
    linePillIndex += 1;
    if (!globalGradientSpec) {
      return undefined;
    }
    const t = idx / Math.max(1, totalLinePills - 1);
    return sampleGradientStopColor(globalGradientSpec, t) ?? undefined;
  };

  if (usePowerlinePills) {
    const builtPills: Array<{ element: CodexElement; bg: CodexColor }> = [];
    let i = 0;

    while (i < segments.length) {
      const seg = segments[i];
      if (seg.kind !== 'widget') {
        i += 1;
        continue;
      }

      const run: RenderedSegment[] = [seg];
      while (
        run[run.length - 1].mergeWithNext &&
        i + 1 < segments.length &&
        segments[i + 1].kind === 'widget'
      ) {
        i += 1;
        run.push(segments[i]);
      }

      const explicitRawBg = run.find((s) => s.bg)?.bg ?? config.globalBg;
      let pillBg = explicitRawBg ? toCodexColor(explicitRawBg, theme, colorEnabled) : undefined;
      if (!pillBg) {
        const chosen = segmentBgs[pillIndex % segmentBgs.length];
        pillIndex += 1;
        pillBg = toCodexColor(chosen, theme, colorEnabled) ?? 'surface';
      }

      const pillGradientFg = sampleNextPillGradientFg();
      builtPills.push({
        element: buildPillElement(run, pillBg, config, theme, colorEnabled, pad, {
          pillGradientFg,
          suppressParensDim,
        }),
        bg: pillBg,
      });

      i += 1;
    }

    if (builtPills.length === 0) {
      return { elements: [], nextPillIndex: pillIndex, nextLinePillIndex: linePillIndex };
    }

    if (!usePowerlineGlyphs) {
      return {
        elements: builtPills.map((p) => p.element),
        nextPillIndex: pillIndex,
        nextLinePillIndex: linePillIndex,
      };
    }

    const glyphs = POWERLINE_GLYPHS[config.powerline.style];
    const elements: CodexElement[] = [];

    // Leading cap (transparent terminal background -> bare `text` with color = pill0Bg)
    const startCap =
      config.powerline.startCap !== undefined ? config.powerline.startCap : glyphs.startCap;
    const firstBg = builtPills[0].bg;
    if (startCap && firstBg) {
      elements.push({
        type: 'text',
        props: { color: firstBg },
        children: [startCap],
      });
    }

    for (let p = 0; p < builtPills.length; p += 1) {
      const current = builtPills[p];
      elements.push(current.element);

      if (p < builtPills.length - 1) {
        const nextBg = builtPills[p + 1].bg;
        if (config.powerline.style === 'thin' || current.bg === nextBg) {
          const thinGlyph = (isRightSide ? glyphs.rightThin : glyphs.leftThin) || '│';
          elements.push({
            type: 'row',
            props: {
              gap: 0,
              background: current.bg,
              wrap: 'nowrap',
            },
            children: [
              {
                type: 'text',
                props: { color: sepColor ?? 'status-metadata' },
                children: [thinGlyph],
              },
            ],
          });
        } else if (isRightSide && glyphs.right) {
          elements.push({
            type: 'row',
            props: {
              gap: 0,
              background: current.bg,
              wrap: 'nowrap',
            },
            children: [
              {
                type: 'text',
                props: { color: nextBg },
                children: [glyphs.right],
              },
            ],
          });
        } else if (!isRightSide && glyphs.left) {
          elements.push({
            type: 'row',
            props: {
              gap: 0,
              background: nextBg,
              wrap: 'nowrap',
            },
            children: [
              {
                type: 'text',
                props: { color: current.bg },
                children: [glyphs.left],
              },
            ],
          });
        }
      }
    }

    // Trailing cap (transparent terminal background -> bare `text` with color = lastBg)
    const endCap = config.powerline.endCap !== undefined ? config.powerline.endCap : glyphs.endCap;
    const lastBg = builtPills[builtPills.length - 1].bg;
    if (endCap && lastBg) {
      elements.push({
        type: 'text',
        props: { color: lastBg },
        children: [endCap],
      });
    }

    return { elements, nextPillIndex: pillIndex, nextLinePillIndex: linePillIndex };
  }

  // Plain (non-Powerline) mode: parent row uses `gap: 1`, with optional separator tokens.
  const elements: CodexElement[] = [];
  let lastWidgetColors: { fg?: CodexColor; bg?: CodexColor } | undefined;
  let i = 0;

  const buildPlainSeparatorElement = (
    text: string,
    fg: CodexColor | undefined,
    bg: CodexColor | undefined,
  ): CodexElement => {
    const inner: CodexElement = fg
      ? { type: 'text', props: { color: fg }, children: [text] }
      : text;
    if (bg) {
      return {
        type: 'row',
        props: { gap: 0, background: bg, wrap: 'nowrap' },
        children: [inner],
      };
    }
    return inner;
  };

  while (i < segments.length) {
    const seg = segments[i];

    if (seg.kind === 'separator') {
      const cleanSep = stripAnsiCodes(seg.text);
      const sepText = cleanSep.trim() || cleanSep;
      if (sepText.length > 0) {
        const inherit =
          config.inheritSeparatorColors === true &&
          lastWidgetColors !== undefined &&
          !seg.fg &&
          !seg.bg;
        const color = inherit
          ? lastWidgetColors!.fg
          : toCodexColor(seg.fg ?? 'separator', theme, colorEnabled);
        const bg = inherit ? lastWidgetColors!.bg : toCodexColor(seg.bg, theme, colorEnabled);
        elements.push(buildPlainSeparatorElement(sepText, color, bg));
      }
      i += 1;
      continue;
    }

    if (seg.kind !== 'widget') {
      i += 1;
      continue;
    }

    // Collect merged widget run
    const run: RenderedSegment[] = [seg];
    while (
      run[run.length - 1].mergeWithNext &&
      i + 1 < segments.length &&
      segments[i + 1].kind === 'widget'
    ) {
      i += 1;
      run.push(segments[i]);
    }

    // Add implicit separator between non-merged widgets when no explicit separator precedes this run
    // (omitted in compact mode or when defaultSeparator is empty/whitespace; parent row keeps gap: 1).
    if (
      !isCompact &&
      defaultSep.length > 0 &&
      elements.length > 0 &&
      i - run.length >= 0 &&
      segments[i - run.length]?.kind === 'widget'
    ) {
      const inherit = config.inheritSeparatorColors === true && lastWidgetColors !== undefined;
      elements.push(
        buildPlainSeparatorElement(
          defaultSep,
          inherit ? lastWidgetColors!.fg : sepColor,
          inherit ? lastWidgetColors!.bg : undefined,
        ),
      );
    }

    const explicitBg = toCodexColor(
      run.find((s) => s.bg)?.bg ?? config.globalBg,
      theme,
      colorEnabled,
    );
    const pillGradientFg = sampleNextPillGradientFg();
    pillIndex += 1;
    elements.push(
      buildPillElement(run, explicitBg, config, theme, colorEnabled, pad, {
        pillGradientFg,
        suppressParensDim,
      }),
    );

    const lastSeg = run[run.length - 1];
    if (lastSeg) {
      const lastFg = resolveCodexSegmentFgColor(
        lastSeg,
        config,
        theme,
        colorEnabled,
        pillGradientFg,
      );
      const lastBg = toCodexColor(lastSeg.bg, theme, colorEnabled) ?? explicitBg;
      lastWidgetColors = { fg: lastFg, bg: lastBg };
    }

    i += 1;
  }

  return { elements, nextPillIndex: pillIndex, nextLinePillIndex: linePillIndex };
}

interface BuildTreeOptions {
  suppressPowerlineGlyphs?: boolean;
  suppressParensDim?: boolean;
  startPillIndex?: number;
}

function wrapBareStringsAsFlexItems(elements: CodexElement[]): CodexElement[] {
  return elements.map((el) => (typeof el === 'string' ? { type: 'text', children: [el] } : el));
}

function buildTreeAndPillCountFromSingleLine(
  line: RenderedLine,
  config: ResolvedStatuslineConfig,
  theme: ThemePalette,
  options: BuildTreeOptions = {},
): { tree: CodexUiTree; nextPillIndex: number } {
  const initialPillIndex = options.startPillIndex ?? 0;
  const normalized = normalizeRenderedLine(line);
  if (normalized.segments.length === 0) {
    return { tree: null, nextPillIndex: initialPillIndex };
  }

  const colorEnabled = config.colorLevel !== 'none';
  const usePowerlinePills = Boolean(config.powerline.enabled) && colorEnabled;
  const usePowerlineGlyphs =
    usePowerlinePills && config.powerline.style !== 'none' && !options.suppressPowerlineGlyphs;
  // Powerline pills abut directly (`gap: 0`) both with separator glyphs and in flat
  // `style: 'none'` mode, while plain non-Powerline widgets rely on `gap: 1`.
  const groupGap = usePowerlinePills ? 0 : 1;
  const totalLinePills = collectWidgetPillSpans(normalized).length;
  const globalGradientSpec =
    colorEnabled && isGradientSpec(config.globalFg) ? config.globalFg : undefined;

  const hasFlex = normalized.segments.some((s) => s.kind === 'flex');

  if (hasFlex) {
    const rawRuns: RenderedSegment[][] = [[]];
    for (const seg of normalized.segments) {
      if (seg.kind === 'flex') {
        rawRuns.push([]);
      } else {
        rawRuns[rawRuns.length - 1].push(seg);
      }
    }

    let nextPillIndex = initialPillIndex;
    let nextLinePillIndex = 0;
    const builtRuns: Array<{ runIdx: number; elements: CodexElement[] }> = [];
    for (let r = 0; r < rawRuns.length; r += 1) {
      const built = buildGroupElements(rawRuns[r], config, theme, {
        colorEnabled,
        usePowerlinePills,
        usePowerlineGlyphs,
        isRightSide: r > 0 && rawRuns.length > 1,
        startPillIndex: nextPillIndex,
        startLinePillIndex: nextLinePillIndex,
        totalLinePills,
        globalGradientSpec,
        suppressParensDim: options.suppressParensDim,
      });
      nextPillIndex = built.nextPillIndex;
      nextLinePillIndex = built.nextLinePillIndex;
      if (built.elements.length > 0) {
        builtRuns.push({ runIdx: r, elements: built.elements });
      }
    }

    if (builtRuns.length === 0) {
      return { tree: null, nextPillIndex };
    }

    if (builtRuns.length === 1) {
      const only = builtRuns[0];
      const hasLeadingFlex = only.runIdx > 0;
      return {
        tree: {
          type: 'row',
          // Omit `justify` for left-aligned rows so Codex preserves `gap` between authored bare
          // strings natively; wrap bare strings in `text` whenever explicit `justify` is set.
          props: hasLeadingFlex
            ? { gap: groupGap, wrap: 'nowrap', justify: 'end' }
            : { gap: groupGap, wrap: 'nowrap' },
          children: hasLeadingFlex ? wrapBareStringsAsFlexItems(only.elements) : only.elements,
        },
        nextPillIndex,
      };
    }

    const runElements: CodexElement[] = builtRuns.map((run) => {
      if (run.elements.length === 1) {
        const onlyEl = run.elements[0];
        // Codex groups adjacent bare strings into a single flex item when `justify` is set;
        // wrap bare strings in `text` so `justify: 'between'` positions each group independently.
        return typeof onlyEl === 'string' ? { type: 'text', children: [onlyEl] } : onlyEl;
      }
      return {
        type: 'row',
        props: { gap: groupGap, wrap: 'nowrap' },
        children: run.elements,
      };
    });

    return {
      tree: {
        type: 'row',
        props: {
          gap: 1,
          wrap: 'nowrap',
          justify: 'between',
        },
        children: runElements,
      },
      nextPillIndex,
    };
  }

  const built = buildGroupElements(normalized.segments, config, theme, {
    colorEnabled,
    usePowerlinePills,
    usePowerlineGlyphs,
    isRightSide: false,
    startPillIndex: initialPillIndex,
    startLinePillIndex: 0,
    totalLinePills,
    globalGradientSpec,
    suppressParensDim: options.suppressParensDim,
  });
  if (built.elements.length === 0) {
    return { tree: null, nextPillIndex: built.nextPillIndex };
  }

  return {
    tree: {
      type: 'row',
      // Omit `justify` on left-aligned rows so Codex keeps `gap` between bare string children
      // (per Codex `RowProps`: explicit `justify` merges adjacent bare strings into one item).
      props: {
        gap: groupGap,
        wrap: 'nowrap',
      },
      children: built.elements,
    },
    nextPillIndex: built.nextPillIndex,
  };
}

function selectLinesForCodex(
  lines: RenderedLine[],
  config: ResolvedStatuslineConfig,
): RenderedLine[] {
  const normalized = normalizeRenderedLines(lines);
  if (normalized.length === 0) {
    return [];
  }
  const maxLines = config.maxLines;
  return typeof maxLines === 'number' && maxLines > 0 ? normalized.slice(0, maxLines) : normalized;
}

function filterLineWidgetsPreservingMergeBoundaries(
  line: RenderedLine,
  shouldKeepWidget: (segIdx: number) => boolean,
): RenderedLine {
  const filtered: RenderedSegment[] = [];
  for (let segIdx = 0; segIdx < line.segments.length; segIdx += 1) {
    const seg = line.segments[segIdx];
    if (seg.kind !== 'widget') {
      filtered.push(seg);
      continue;
    }
    if (!shouldKeepWidget(segIdx)) {
      continue;
    }
    // If this widget merged into the next widget and that partner was dropped,
    // clear `mergeWithNext`/`mergeNoPad` so `normalizeRenderedLine` never silently
    // merges it into an unrelated subsequent widget.
    if (seg.mergeWithNext) {
      let nextWidgetIdx = -1;
      for (let k = segIdx + 1; k < line.segments.length; k += 1) {
        if (line.segments[k].kind === 'flex') {
          break;
        }
        if (line.segments[k].kind === 'widget') {
          nextWidgetIdx = k;
          break;
        }
      }
      if (nextWidgetIdx !== -1 && !shouldKeepWidget(nextWidgetIdx)) {
        filtered.push({ ...seg, mergeWithNext: false, mergeNoPad: false });
        continue;
      }
    }
    filtered.push(seg);
  }
  return normalizeRenderedLine({ segments: filtered, align: line.align });
}

function applyMaxItemsLimitAcrossLines(
  lines: RenderedLine[],
  maxItems: number | undefined,
): RenderedLine[] {
  if (maxItems === undefined || maxItems <= 0) {
    return lines;
  }
  const widgetRefs: Array<{ lineIdx: number; segIdx: number; priority: number }> = [];
  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const segs = lines[lineIdx].segments;
    for (let segIdx = 0; segIdx < segs.length; segIdx += 1) {
      if (segs[segIdx].kind === 'widget') {
        widgetRefs.push({ lineIdx, segIdx, priority: segs[segIdx].priority });
      }
    }
  }
  if (widgetRefs.length <= maxItems) {
    return lines;
  }

  // Keep top `maxItems` by priority (ties keep earlier line, then leftmost widget),
  // preserving original order within each line.
  const ranked = [...widgetRefs].sort((a, b) => {
    const diff = b.priority - a.priority;
    if (diff !== 0) {
      return diff;
    }
    if (a.lineIdx !== b.lineIdx) {
      return a.lineIdx - b.lineIdx;
    }
    return a.segIdx - b.segIdx;
  });
  const keepSet = new Set(ranked.slice(0, maxItems).map((r) => `${r.lineIdx}:${r.segIdx}`));

  const nextLines: RenderedLine[] = [];
  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const line = lines[lineIdx];
    const normalized = filterLineWidgetsPreservingMergeBoundaries(line, (segIdx) =>
      keepSet.has(`${lineIdx}:${segIdx}`),
    );
    if (normalized.segments.length > 0) {
      nextLines.push(normalized);
    }
  }
  return nextLines;
}

function assembleCodexLinesTree(lineTrees: CodexElement[]): CodexUiTree {
  if (lineTrees.length === 0) {
    return null;
  }
  if (lineTrees.length === 1) {
    return lineTrees[0];
  }
  // Codex `col` merges adjacent bare string children into one line; wrap bare string
  // failsafes in `text` so every rendered line occupies its own vertical slot.
  const children: CodexElement[] = lineTrees.map((child) =>
    typeof child === 'string' ? { type: 'text', children: [child] } : child,
  );
  return {
    type: 'col',
    props: { gap: 0 },
    children,
  };
}

function truncateUtf8ToBytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
    return text;
  }
  const ellipsis = '…';
  const ellipsisBytes = Buffer.byteLength(ellipsis, 'utf8');
  const budget = Math.max(0, maxBytes - ellipsisBytes);
  let out = '';
  let used = 0;
  for (const grapheme of segmentGraphemes(text)) {
    const gBytes = Buffer.byteLength(grapheme, 'utf8');
    if (used + gBytes > budget) {
      break;
    }
    out += grapheme;
    used += gBytes;
  }
  return out + ellipsis;
}

function computeCodexMaxWidth(
  status: NormalizedStatusContext,
  config: ResolvedStatuslineConfig,
): number {
  const safeWidth = Math.max(10, Math.floor(status.terminal.width || 120));
  if (config.flexMode === 'full-minus-40') {
    return Math.max(Math.min(safeWidth, 60), safeWidth - 40);
  }
  return safeWidth;
}

interface WidgetPillSpan {
  startIdx: number;
  endIdx: number;
  priority: number;
}

function collectWidgetPillSpans(line: RenderedLine): WidgetPillSpan[] {
  const spans: WidgetPillSpan[] = [];
  let i = 0;
  while (i < line.segments.length) {
    const seg = line.segments[i];
    if (seg.kind !== 'widget') {
      i += 1;
      continue;
    }
    const startIdx = i;
    let maxPriority = seg.priority;
    while (
      line.segments[i].mergeWithNext &&
      i + 1 < line.segments.length &&
      line.segments[i + 1].kind === 'widget'
    ) {
      i += 1;
      if (line.segments[i].priority > maxPriority) {
        maxPriority = line.segments[i].priority;
      }
    }
    spans.push({ startIdx, endIdx: i, priority: maxPriority });
    i += 1;
  }
  return spans;
}

function dropLowestPriorityPill(line: RenderedLine): RenderedLine | null {
  const spans = collectWidgetPillSpans(line);
  if (spans.length <= 1) {
    return null;
  }
  // Tie-breaker: drop rightmost lowest-priority pill first (<=), matching `renderAnsi`.
  let dropSpan = spans[0];
  for (let i = 1; i < spans.length; i += 1) {
    if (spans[i].priority <= dropSpan.priority) {
      dropSpan = spans[i];
    }
  }
  const nextSegments = line.segments.filter(
    (_, idx) => idx < dropSpan.startIdx || idx > dropSpan.endIdx,
  );
  return normalizeRenderedLine({ segments: nextSegments, align: line.align });
}

function truncateCodexTreeToWidth(
  initialLine: RenderedLine,
  initialTree: CodexUiTree,
  initialNextPillIndex: number,
  config: ResolvedStatuslineConfig,
  theme: ThemePalette,
  maxAllowedWidth: number,
  options: BuildTreeOptions,
): { line: RenderedLine; tree: CodexUiTree; nextPillIndex: number } {
  let workingLine = initialLine;
  let tree = initialTree;
  let nextPillIndex = initialNextPillIndex;

  while (tree !== null && measureCodexUiTreeWidth(tree) > maxAllowedWidth) {
    const currentWidth = measureCodexUiTreeWidth(tree);
    const overflow = currentWidth - maxAllowedWidth;

    let rightIdx = -1;
    let widgetCount = 0;
    for (let i = 0; i < workingLine.segments.length; i += 1) {
      if (workingLine.segments[i].kind === 'widget') {
        widgetCount += 1;
        rightIdx = i;
      }
    }
    if (rightIdx === -1) {
      return { line: workingLine, tree: null, nextPillIndex: options.startPillIndex ?? 0 };
    }

    const seg = workingLine.segments[rightIdx];
    const cleanText = stripAnsiCodes(seg.text);
    const segWidth = displayWidth(cleanText);
    const targetSegWidth = segWidth - overflow;

    if (targetSegWidth >= 2) {
      const truncated = truncateAnsi(cleanText, targetSegWidth);
      const nextSegments = workingLine.segments.map((s, idx) =>
        idx === rightIdx ? { ...s, text: truncated } : s,
      );
      const nextLine = normalizeRenderedLine({ segments: nextSegments, align: workingLine.align });
      const builtNext = buildTreeAndPillCountFromSingleLine(nextLine, config, theme, options);
      if (builtNext.tree !== null && measureCodexUiTreeWidth(builtNext.tree) < currentWidth) {
        workingLine = nextLine;
        tree = builtNext.tree;
        nextPillIndex = builtNext.nextPillIndex;
        continue;
      }
    }

    if (widgetCount > 1) {
      const nextSegments = workingLine.segments.filter((_, idx) => idx !== rightIdx);
      workingLine = normalizeRenderedLine({ segments: nextSegments, align: workingLine.align });
      const builtNext = buildTreeAndPillCountFromSingleLine(workingLine, config, theme, options);
      tree = builtNext.tree;
      nextPillIndex = builtNext.nextPillIndex;
      continue;
    }

    // Single remaining widget segment: try shrinking down to 1 column inside pill chrome,
    // otherwise fall back to a bare truncated string leaf so it never exceeds maxAllowedWidth.
    const chromeWidth = Math.max(0, currentWidth - segWidth);
    const innerBudget = maxAllowedWidth - chromeWidth;
    if (innerBudget >= 1) {
      const truncated = truncateAnsi(cleanText, innerBudget);
      const nextLine = normalizeRenderedLine({
        segments: [{ ...seg, text: truncated }],
        align: workingLine.align,
      });
      const builtNext = buildTreeAndPillCountFromSingleLine(nextLine, config, theme, options);
      if (builtNext.tree !== null && measureCodexUiTreeWidth(builtNext.tree) <= maxAllowedWidth) {
        return { line: nextLine, tree: builtNext.tree, nextPillIndex: builtNext.nextPillIndex };
      }
    }

    const bare = truncateAnsi(cleanText, maxAllowedWidth);
    const bareLine = normalizeRenderedLine({
      segments: bare.length > 0 ? [{ ...seg, text: bare }] : [],
      align: workingLine.align,
    });
    return {
      line: bareLine,
      tree: bare.length > 0 ? bare : null,
      nextPillIndex: (options.startPillIndex ?? 0) + (bare.length > 0 ? 1 : 0),
    };
  }

  return { line: workingLine, tree, nextPillIndex };
}

function fitSingleLineToWidth(
  initialLine: RenderedLine,
  config: ResolvedStatuslineConfig,
  theme: ThemePalette,
  maxAllowedWidth: number,
  options: BuildTreeOptions,
): { line: RenderedLine; tree: CodexUiTree; nextPillIndex: number } {
  let workingLine = initialLine;
  let built = buildTreeAndPillCountFromSingleLine(workingLine, config, theme, options);
  if (built.tree === null) {
    return { line: workingLine, tree: null, nextPillIndex: built.nextPillIndex };
  }

  // Enforce per-line terminal column width according to `truncateMode` so Codex's
  // `UiTree` layout never squeezes rightmost pills and wraps them onto an extra line.
  if (config.truncateMode !== 'none' && measureCodexUiTreeWidth(built.tree) > maxAllowedWidth) {
    if (config.truncateMode === 'drop' || config.truncateMode === 'smart') {
      while (measureCodexUiTreeWidth(built.tree) > maxAllowedWidth) {
        const nextLine = dropLowestPriorityPill(workingLine);
        if (!nextLine) {
          break;
        }
        workingLine = nextLine;
        built = buildTreeAndPillCountFromSingleLine(workingLine, config, theme, options);
        if (built.tree === null) {
          return { line: workingLine, tree: null, nextPillIndex: built.nextPillIndex };
        }
      }
    }

    if (measureCodexUiTreeWidth(built.tree) > maxAllowedWidth) {
      return truncateCodexTreeToWidth(
        workingLine,
        built.tree,
        built.nextPillIndex,
        config,
        theme,
        maxAllowedWidth,
        options,
      );
    }
  }

  return { line: workingLine, tree: built.tree, nextPillIndex: built.nextPillIndex };
}

function buildAndFitCodexLines(
  initialLines: RenderedLine[],
  config: ResolvedStatuslineConfig,
  theme: ThemePalette,
  maxAllowedWidth: number,
  options: Omit<BuildTreeOptions, 'startPillIndex'>,
): { lines: RenderedLine[]; tree: CodexUiTree } {
  const nextLines: RenderedLine[] = [];
  const lineTrees: CodexElement[] = [];
  let runningPillIndex = 0;

  for (const line of initialLines) {
    const startPillIndex = config.powerline.continueThemeAcrossLines ? runningPillIndex : 0;
    const fitted = fitSingleLineToWidth(line, config, theme, maxAllowedWidth, {
      ...options,
      startPillIndex,
    });
    if (fitted.tree !== null) {
      nextLines.push(fitted.line);
      lineTrees.push(fitted.tree);
      runningPillIndex = fitted.nextPillIndex;
    }
  }

  return {
    lines: nextLines,
    tree: assembleCodexLinesTree(lineTrees),
  };
}

export interface RenderCodexUiTreeOptions {
  /** Optional configuration load warnings surfaced as a leading `[! config error]` badge. */
  configWarnings?: string[];
}

/**
 * Render canonical `RenderedLine[]` IR into a Codex 0.173+ compliant `UiTree`,
 * strictly enforcing:
 * - Only verified Element variants (`string`, `col`, `row`, `text`, `link`, `bold`, `italic`, `underline`)
 * - Multi-line layouts stacked vertically in a root `col` (`gap: 0`) with each line as a full-width `row`
 * - Required non-negative `gap` on every `col` and `row`
 * - `background` ONLY on `row`, never on `text` or `col`
 * - `link.href` restricted to `http://` / `https://` without control chars (`<= 8 KiB`)
 * - Graceful `gradient:...` OKLab color sampling (per-widget stop + whole-line pill sweep)
 * - `dim: 'parens'` muted child splitting with automatic single-node fallback near budget
 * - `defaultPaddingSide` (`both` | `left` | `right`) with NBSP padding preservation
 * - Per-line terminal width budget (`truncateMode`: `'smart' | 'drop' | 'ellipsis'`) so Codex
 *   never squeezes rightmost pills and wraps them onto an unintended extra line
 * - Hard limits: <= 64 KiB JSON, <= 16 KiB leaf text, <= 256 non-null nodes, depth <= 16
 */
export function renderCodexUiTree(
  lines: RenderedLine[],
  config: ResolvedStatuslineConfig,
  status: NormalizedStatusContext,
  options?: RenderCodexUiTreeOptions,
): CodexUiTree {
  const theme = getTheme(config.theme);
  const linesWithWarnings = prependConfigWarningSegment(lines, options?.configWarnings);
  let workingLines = applyMaxItemsLimitAcrossLines(
    selectLinesForCodex(linesWithWarnings, config),
    config.codex?.maxItems,
  );

  if (workingLines.length === 0) {
    return null;
  }

  const maxAllowedWidth = computeCodexMaxWidth(status, config);
  let suppressPowerlineGlyphs = false;
  let suppressParensDim = false;
  let built = buildAndFitCodexLines(workingLines, config, theme, maxAllowedWidth, {
    suppressPowerlineGlyphs,
    suppressParensDim,
  });
  workingLines = built.lines;
  let tree = built.tree;
  if (tree === null) {
    return null;
  }

  // First graceful step if nested `dim: 'parens'` text children push past Codex limits:
  // collapse parenthesized splits back into single text nodes before dropping glyphs or widgets.
  if (
    exceedsCodexLimits(measureCodexUiTree(tree)) &&
    !suppressParensDim &&
    workingLines.some((line) => line.segments.some((s) => s.dim === 'parens'))
  ) {
    suppressParensDim = true;
    built = buildAndFitCodexLines(workingLines, config, theme, maxAllowedWidth, {
      suppressPowerlineGlyphs,
      suppressParensDim,
    });
    workingLines = built.lines;
    tree = built.tree;
    if (tree === null) {
      return null;
    }
  }

  // Second graceful step if Powerline caps/transitions still push past Codex limits:
  // drop Powerline glyph wrappers before sacrificing any widgets.
  if (
    exceedsCodexLimits(measureCodexUiTree(tree)) &&
    config.powerline.enabled &&
    config.powerline.style !== 'none'
  ) {
    suppressPowerlineGlyphs = true;
    built = buildAndFitCodexLines(workingLines, config, theme, maxAllowedWidth, {
      suppressPowerlineGlyphs,
      suppressParensDim,
    });
    workingLines = built.lines;
    tree = built.tree;
    if (tree === null) {
      return null;
    }
  }

  // Enforce Codex hard limits by dropping lowest-priority widget segments across lines next.
  while (exceedsCodexLimits(measureCodexUiTree(tree))) {
    const widgetRefs: Array<{ lineIdx: number; segIdx: number; priority: number }> = [];
    for (let lineIdx = 0; lineIdx < workingLines.length; lineIdx += 1) {
      const segs = workingLines[lineIdx].segments;
      for (let segIdx = 0; segIdx < segs.length; segIdx += 1) {
        if (segs[segIdx].kind === 'widget') {
          widgetRefs.push({ lineIdx, segIdx, priority: segs[segIdx].priority });
        }
      }
    }

    if (widgetRefs.length <= 1) {
      // Single remaining widget exceeds byte limit -> truncate its leaf text.
      const only = widgetRefs[0];
      if (!only) {
        return null;
      }
      const seg = workingLines[only.lineIdx].segments[only.segIdx];
      const safeText = truncateUtf8ToBytes(
        stripAnsiCodes(seg.text),
        Math.min(CODEX_LIMITS.MAX_LEAF_TEXT_BYTES - 64, 4096),
      );
      const singleSafeLines = [
        normalizeRenderedLine({
          segments: [{ ...seg, text: safeText }],
        }),
      ];
      tree = buildAndFitCodexLines(singleSafeLines, config, theme, maxAllowedWidth, {
        suppressPowerlineGlyphs,
        suppressParensDim,
      }).tree;
      if (tree === null || !exceedsCodexLimits(measureCodexUiTree(tree))) {
        break;
      }
      // Absolute failsafe: bare string leaf
      const failsafe = truncateUtf8ToBytes(safeText, 1024);
      return config.truncateMode !== 'none' ? truncateAnsi(failsafe, maxAllowedWidth) : failsafe;
    }

    // Find lowest-priority widget across all lines (tie-break: later line, then rightmost widget dropped first)
    let dropRef = widgetRefs[widgetRefs.length - 1];
    for (let k = widgetRefs.length - 2; k >= 0; k -= 1) {
      if (widgetRefs[k].priority < dropRef.priority) {
        dropRef = widgetRefs[k];
      }
    }

    const targetLine = workingLines[dropRef.lineIdx];
    const nextLine = filterLineWidgetsPreservingMergeBoundaries(
      targetLine,
      (idx) => idx !== dropRef.segIdx,
    );
    workingLines = workingLines
      .map((line, idx) => (idx === dropRef.lineIdx ? nextLine : line))
      .filter((line) => line.segments.length > 0);
    if (workingLines.length === 0) {
      return null;
    }

    built = buildAndFitCodexLines(workingLines, config, theme, maxAllowedWidth, {
      suppressPowerlineGlyphs,
      suppressParensDim,
    });
    workingLines = built.lines;
    tree = built.tree;
    if (tree === null) {
      return null;
    }
  }

  return tree;
}

// ============================================================================
// ANSI Preview Renderer for Codex UI Tree (used by Ink TUI & `preview` CLI)
// ============================================================================

const PREVIEW_COLOR_RGB: Record<string, [number, number, number]> = {
  primary: [229, 231, 235],
  surface: [49, 50, 68],
  accent: [137, 180, 250],
  black: [30, 30, 46],
  red: [243, 139, 168],
  green: [166, 227, 161],
  yellow: [249, 226, 175],
  blue: [137, 180, 250],
  magenta: [203, 166, 247],
  cyan: [137, 220, 235],
  white: [245, 247, 255],
  'status-model': [147, 197, 253],
  'status-path': [137, 180, 250],
  'status-branch': [245, 194, 231],
  'status-state': [203, 166, 247],
  'status-usage': [137, 220, 235],
  'status-limit': [249, 226, 175],
  'status-metadata': [166, 173, 200],
  'status-mode': [166, 227, 161],
  'status-thread': [205, 214, 244],
  'status-progress': [137, 220, 235],
};

function parseHexToRgb(color: CodexColor): [number, number, number] | undefined {
  if (color in PREVIEW_COLOR_RGB) {
    return PREVIEW_COLOR_RGB[color];
  }
  if (HEX6_REGEX.test(color)) {
    const r = Number.parseInt(color.slice(1, 3), 16);
    const g = Number.parseInt(color.slice(3, 5), 16);
    const b = Number.parseInt(color.slice(5, 7), 16);
    return [r, g, b];
  }
  return undefined;
}

interface PreviewStyleState {
  fg?: [number, number, number];
  bg?: [number, number, number];
  bold: boolean;
  italic: boolean;
  underline: boolean;
}

function sgrFromStyle(style: PreviewStyleState): string {
  const codes: string[] = [];
  if (style.bold) codes.push('1');
  if (style.italic) codes.push('3');
  if (style.underline) codes.push('4');
  if (style.fg) codes.push(`38;2;${style.fg[0]};${style.fg[1]};${style.fg[2]}`);
  if (style.bg) codes.push(`48;2;${style.bg[0]};${style.bg[1]};${style.bg[2]}`);
  // Emit each SGR parameter separately (<= 19 chars each) so Ink 5's ansi-tokenize
  // never slices combined truecolor sequences into literal visible characters.
  return codes.map((code) => `\u001B[${code}m`).join('');
}

function renderElementPreview(
  node: CodexElement | null,
  inherited: PreviewStyleState,
  maxWidth: number | undefined,
  isRoot: boolean,
): string {
  if (node === null) {
    return '';
  }

  if (typeof node === 'string') {
    const text = node.replace(/\u00A0/g, ' ');
    const open = sgrFromStyle(inherited);
    return open ? `${open}${text}\u001B[0m` : text;
  }

  if (node.type === 'bold') {
    const next: PreviewStyleState = { ...inherited, bold: true };
    return node.children.map((c) => renderElementPreview(c, next, undefined, false)).join('');
  }

  if (node.type === 'italic') {
    const next: PreviewStyleState = { ...inherited, italic: true };
    return node.children.map((c) => renderElementPreview(c, next, undefined, false)).join('');
  }

  if (node.type === 'underline') {
    const next: PreviewStyleState = { ...inherited, underline: true };
    return node.children.map((c) => renderElementPreview(c, next, undefined, false)).join('');
  }

  if (node.type === 'text') {
    const p = node.props;
    const next: PreviewStyleState = {
      ...inherited,
      fg: p?.color ? (parseHexToRgb(p.color) ?? inherited.fg) : inherited.fg,
      bold: p?.weight === 'bold' ? true : p?.weight === 'normal' ? false : inherited.bold,
      italic: typeof p?.italic === 'boolean' ? p.italic : inherited.italic,
      underline: typeof p?.underline === 'boolean' ? p.underline : inherited.underline,
    };
    return node.children.map((c) => renderElementPreview(c, next, undefined, false)).join('');
  }

  if (node.type === 'link') {
    const inner = node.children
      .map((c) => renderElementPreview(c, inherited, undefined, false))
      .join('');
    if (!inner) return '';
    return `\u001B]8;;${node.props.href}\u0007${inner}\u001B]8;;\u0007`;
  }

  if (node.type === 'col') {
    const gapCount = Math.max(0, Math.floor(node.props.gap));
    const renderedRows: string[] = [];
    let pendingStringChunk = '';
    const flushPendingStrings = (): void => {
      if (pendingStringChunk.length > 0) {
        renderedRows.push(pendingStringChunk);
        pendingStringChunk = '';
      }
    };
    for (const child of node.children) {
      if (child === null) {
        continue;
      }
      if (typeof child === 'string') {
        if (CODEX_ASCII_WHITESPACE_ONLY_REGEX.test(child)) {
          continue;
        }
        pendingStringChunk += renderElementPreview(child, inherited, undefined, false);
        continue;
      }
      flushPendingStrings();
      // Direct children of a full-width column receive the available footer width so
      // each row's `justify` (`between` / `end` / `center`) aligns across the full width.
      const chunk = renderElementPreview(child, inherited, isRoot ? maxWidth : undefined, isRoot);
      if (chunk.length > 0) {
        renderedRows.push(chunk);
      }
    }
    flushPendingStrings();
    if (renderedRows.length === 0) {
      return '';
    }
    return renderedRows.join('\n'.repeat(gapCount + 1));
  }

  if (node.type !== 'row') {
    return '';
  }

  // Row element
  const rowBg = node.props.background
    ? (parseHexToRgb(node.props.background) ?? inherited.bg)
    : inherited.bg;
  const rowStyle: PreviewStyleState = { ...inherited, bg: rowBg };
  // Mirror Codex CLI 0.173+ `PreparedNode::from_node` / `RowProps`: standalone
  // ASCII-whitespace-only string children collapse to empty, and explicit `justify`
  // groups adjacent bare strings into a single flex item without `gap` between them.
  const groupAdjacentStrings = node.props.justify !== undefined;
  const renderedChildren: string[] = [];
  let pendingStringChunk = '';
  const flushPendingStrings = (): void => {
    if (pendingStringChunk.length > 0) {
      renderedChildren.push(pendingStringChunk);
      pendingStringChunk = '';
    }
  };
  for (const c of node.children) {
    if (c === null) {
      continue;
    }
    if (typeof c === 'string') {
      if (CODEX_ASCII_WHITESPACE_ONLY_REGEX.test(c)) {
        continue;
      }
      const chunk = renderElementPreview(c, rowStyle, undefined, false);
      if (chunk.length > 0) {
        if (groupAdjacentStrings) {
          pendingStringChunk += chunk;
        } else {
          renderedChildren.push(chunk);
        }
      }
      continue;
    }
    if (groupAdjacentStrings) {
      flushPendingStrings();
    }
    const chunk = renderElementPreview(c, rowStyle, undefined, false);
    if (chunk.length > 0) {
      renderedChildren.push(chunk);
    }
  }
  if (groupAdjacentStrings) {
    flushPendingStrings();
  }

  if (renderedChildren.length === 0) {
    return '';
  }

  const gapCount = Math.max(0, Math.floor(node.props.gap));
  const spacer = gapCount > 0 ? ' '.repeat(gapCount) : '';
  const styledSpacer =
    spacer && rowBg ? `\u001B[48;2;${rowBg[0]};${rowBg[1]};${rowBg[2]}m${spacer}\u001B[0m` : spacer;

  if (isRoot && maxWidth && maxWidth > 0) {
    if (node.props.justify === 'between' && renderedChildren.length >= 2) {
      const childrenWidth = renderedChildren.reduce((sum, ch) => sum + displayWidth(ch), 0);
      const slots = renderedChildren.length - 1;
      const minGapTotal = gapCount * slots;
      const freeSpace = maxWidth - childrenWidth;
      if (freeSpace > minGapTotal) {
        const baseGap = Math.floor(freeSpace / slots);
        let remainder = freeSpace - baseGap * slots;
        let out = '';
        for (let i = 0; i < renderedChildren.length; i += 1) {
          if (i > 0) {
            const extra = remainder > 0 ? 1 : 0;
            if (remainder > 0) remainder -= 1;
            const pad = ' '.repeat(baseGap + extra);
            out += rowBg ? `\u001B[48;2;${rowBg[0]};${rowBg[1]};${rowBg[2]}m${pad}\u001B[0m` : pad;
          }
          out += renderedChildren[i];
        }
        return out;
      }
    }

    if (node.props.justify === 'end' || node.props.justify === 'center') {
      const joined = renderedChildren.join(styledSpacer);
      const freeSpace = maxWidth - displayWidth(joined);
      if (freeSpace > 0) {
        const leftSpaces = node.props.justify === 'end' ? freeSpace : Math.floor(freeSpace / 2);
        const leftPad = ' '.repeat(leftSpaces);
        const styledLeft = rowBg
          ? `\u001B[48;2;${rowBg[0]};${rowBg[1]};${rowBg[2]}m${leftPad}\u001B[0m`
          : leftPad;
        return `${styledLeft}${joined}`;
      }
      return joined;
    }
  }

  return renderedChildren.join(styledSpacer);
}

/**
 * Render a `CodexUiTree` to a visual ANSI string for terminal preview and Ink TUI LivePreview.
 * Pass `colorEnabled = false` to emit ANSI-free text while preserving flex alignment & width.
 */
export function renderCodexTreePreviewAnsi(
  tree: CodexUiTree,
  maxWidth?: number,
  colorEnabled = true,
): string {
  if (tree === null) {
    return '';
  }
  const baseStyle: PreviewStyleState = {
    bold: false,
    italic: false,
    underline: false,
  };
  const raw = renderElementPreview(tree, baseStyle, maxWidth, true);
  const rendered = colorEnabled ? raw : stripAnsiCodes(raw);
  if (maxWidth && maxWidth > 0) {
    return rendered
      .split('\n')
      .map((line) => truncateAnsi(line, maxWidth))
      .join('\n');
  }
  return rendered;
}
