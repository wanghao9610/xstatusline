import React from 'react';
import { Box, Text } from 'ink';
import type { PrimaryHarnessId, WidgetDefinition } from '../../core/types.js';
import { displayWidth, padRight, truncateAnsi } from '../../render/width.js';
import { HARNESS_META } from '../state/scope-helpers.js';
import { TUI_COLORS } from '../style/layout.js';

/**
 * Map variation-selector (`\uFE0F`) icons whose terminal width drifts between
 * 1 and 2 cells across macOS Terminal / iTerm2 / Ghostty / Ink to universally
 * 2-column (`Emoji_Presentation=Yes`) icons for clean TUI column alignment.
 */
const WIDTH_SAFE_ICON_MAP: Record<string, string> = {
  '\u{1F5A5}\uFE0F': '💻',
  '\u2699\uFE0F': '🔧',
  '\u267B\uFE0F': '🔄',
  '\u23F1\uFE0F': '⏳',
  '\u270F\uFE0F': '📝',
  '\u2328\uFE0F': '📝',
  '\u{1F3F7}\uFE0F': '🔖',
  '\u2194\uFE0F': '⇄',
  '\u{1F6E1}\uFE0F': '🔒',
  '\u26A0\uFE0F': '❗',
  '\u2139\uFE0F': '💡',
};

/**
 * Normalize an icon for TUI table/menu display so variation-selector sequences
 * (`\uFE0F`) never cause terminal-dependent 1-vs-2 column alignment drift.
 */
export function normalizeTuiIcon(icon: string): string {
  if (!icon) return '';
  if (WIDTH_SAFE_ICON_MAP[icon]) {
    return WIDTH_SAFE_ICON_MAP[icon];
  }
  return icon.replace(/\uFE0F/g, '');
}

/**
 * Format an icon + label with a fixed icon slot width (`iconSlotWidth`, default 2)
 * followed by a single space so narrow 1-col symbols (`│`, `±`) align their text
 * column identically with 2-col emojis (`🤖`, `📝`).
 */
export function formatIconLabel(icon: string, text: string, iconSlotWidth = 2): string {
  const safeIcon = normalizeTuiIcon(icon);
  const slot = padRight(safeIcon, iconSlotWidth);
  return `${slot} ${text}`;
}

/**
 * Compute a safe fixed column width in terminal display cells from a list of labels.
 */
export function computeColumnWidth(
  labels: readonly string[],
  minWidth: number,
  extraPad = 2,
  maxWidth?: number,
): number {
  let widest = 0;
  for (const label of labels) {
    const w = displayWidth(label);
    if (w > widest) {
      widest = w;
    }
  }
  const desired = Math.max(minWidth, widest + extraPad);
  return maxWidth !== undefined ? Math.min(maxWidth, desired) : desired;
}

/**
 * Format a cycleable option value using universally 1-column left/right triangles
 * (`◂` / `▸`, `displayWidth === 1`) instead of `◀` / `▶` (`string-width` reports 2
 * while terminals render 1).
 */
export function formatCycleValue(display: string): string {
  return `◂ ${display} ▸`;
}

export interface AlignedColumn {
  /** Plain text content measured via `displayWidth` and strictly left-aligned. */
  text?: string;
  /**
   * Optional rich nested `<Text>` node (must NOT contain `<Box>`).
   * Unlike `text`, `node` cannot be auto-truncated by `AlignedRow`; callers MUST pre-truncate
   * inner text so `contentWidth <= width` when a fixed `width` is set.
   */
  node?: React.ReactNode;
  /** Exact terminal display width of `node` when using `node` with a fixed `width`. */
  contentWidth?: number;
  /** Fixed column width in terminal columns. Omit on the trailing column to let it take remaining space. */
  width?: number;
  /** Optional max width to truncate the trailing flexible column safely. */
  maxWidth?: number;
  /** Spaces inserted after this column (defaults to row `columnGap`; ignored on the final column). */
  gap?: number;
  color?: string;
  backgroundColor?: string;
  bold?: boolean;
  dimColor?: boolean;
}

export interface AlignedRowProps {
  /** Leading prefix (e.g. `'❯ '` or `'  '`, `'❯'` or `' '`), rendered before column 0. */
  prefix?: string;
  prefixColor?: string;
  prefixBold?: boolean;
  /** Strictly left-aligned columns rendered inside a single outer `<Text>` to prevent Ink sibling-`<Text>` width drift. */
  columns: AlignedColumn[];
  /** Default spaces between columns (default: `2`). */
  columnGap?: number;
  /** Vertical gap above this row (e.g. `layout.rowGap` or `layout.groupGap`). */
  marginTop?: number;
  /** Line wrapping mode for the outer `<Text>` (default: `'truncate-end'`). */
  wrap?: 'truncate-end' | 'wrap' | 'truncate';
}

const COMPAT_HARNESS_ORDER: readonly PrimaryHarnessId[] = ['claude', 'agy', 'grok', 'codex', 'pi'];

/**
 * Render the 5-harness compatibility badge (`[CC AGY GK CDX PI]`, width 18, or 19 with optional `*`
 * enriched marker) as nested `<Text>` spans for use inside `AlignedRow`.
 */
export function renderCompatSpans(
  def: WidgetDefinition | undefined,
  options?: { showEnrichedMarker?: boolean },
): React.ReactNode {
  const showMarker = options?.showEnrichedMarker === true;
  const hasEnriched =
    showMarker && def ? COMPAT_HARNESS_ORDER.some((h) => def.compat[h] === 'enriched') : false;

  return (
    <>
      <Text color={TUI_COLORS.muted}>[</Text>
      {COMPAT_HARNESS_ORDER.map((h, idx) => {
        const level = def?.compat[h] ?? 'hidden';
        const code = HARNESS_META[h].shortCode;
        const color =
          level === 'native'
            ? TUI_COLORS.compatNative
            : level === 'enriched'
              ? TUI_COLORS.compatEnriched
              : TUI_COLORS.compatHidden;
        const label = level === 'hidden' ? '--' : code;
        return (
          <React.Fragment key={h}>
            {idx > 0 ? <Text> </Text> : null}
            <Text color={color}>{label.padEnd(code.length, ' ')}</Text>
          </React.Fragment>
        );
      })}
      <Text color={TUI_COLORS.muted}>]</Text>
      {showMarker ? <Text color={TUI_COLORS.compatEnriched}>{hasEnriched ? '*' : ' '}</Text> : null}
    </>
  );
}

/**
 * Renders a multi-column left-aligned row inside a **single** Ink `<Text>` container.
 *
 * Why a single `<Text>` instead of `<Box flexDirection="row">` with sibling `<Text>`s:
 * Ink 5's `output.js` tokenizes BMP emojis (e.g. `⚡`, `⚪`, `⚫`) as 1 cell while Yoga's
 * `widest-line` allocates 2 cells, causing sibling `<Text>` columns to drift right by +1
 * column (and non-BMP + `\uFE0F` to drift left by -1). Nesting styled `<Text>` spans inside
 * one `<Text>` writes all spans in a single atomic stream with exact `displayWidth` padding,
 * guaranteeing every column starts at the exact same terminal X coordinate across all rows.
 */
export function AlignedRow({
  prefix,
  prefixColor,
  prefixBold,
  columns,
  columnGap = 2,
  marginTop = 0,
  wrap = 'truncate-end',
}: AlignedRowProps): React.ReactElement {
  return (
    <Box marginTop={marginTop}>
      <Text wrap={wrap}>
        {prefix ? (
          <Text color={prefixColor} bold={prefixBold}>
            {prefix}
          </Text>
        ) : null}
        {columns.map((col, idx) => {
          const isLast = idx === columns.length - 1;
          const gapSpaces = isLast ? '' : ' '.repeat(Math.max(0, col.gap ?? columnGap));

          if (col.node !== undefined) {
            const padCount =
              col.width !== undefined ? Math.max(0, col.width - (col.contentWidth ?? 0)) : 0;
            const trailingPad = padCount > 0 ? ' '.repeat(padCount) : '';
            return (
              <React.Fragment key={idx}>
                {col.node}
                {trailingPad || gapSpaces ? <Text>{trailingPad + gapSpaces}</Text> : null}
              </React.Fragment>
            );
          }

          let text = col.text ?? '';
          if (col.width !== undefined) {
            text = padRight(truncateAnsi(text, col.width), col.width);
          } else if (col.maxWidth !== undefined) {
            text = truncateAnsi(text, col.maxWidth);
          }

          return (
            <React.Fragment key={idx}>
              <Text
                color={col.color}
                backgroundColor={col.backgroundColor}
                bold={col.bold}
                dimColor={col.dimColor}
              >
                {text}
              </Text>
              {gapSpaces ? <Text>{gapSpaces}</Text> : null}
            </React.Fragment>
          );
        })}
      </Text>
    </Box>
  );
}
