import { stripAnsiCodes } from './width.js';

export type SegmentKind = 'widget' | 'separator' | 'flex';

export type SegmentDimMode = boolean | 'parens';

export interface RenderedSegment {
  id: string;
  kind: SegmentKind;
  widgetType: string;
  text: string;
  /** True when `text` already contains ANSI SGR sequences (e.g. custom-command preserveColors). */
  rawAnsi?: boolean;
  /** Semantic token (accent/warn/danger/success/muted/info), ANSI name, 256 index, or #rrggbb. */
  fg?: string;
  bg?: string;
  bold?: boolean;
  /** Whole-segment dim (`true`) or parenthesized-substring-only dim (`'parens'`). */
  dim?: SegmentDimMode;
  italic?: boolean;
  underline?: boolean;
  /** OSC 8 clickable hyperlink URL (e.g. file:// or vscode://). */
  linkUrl?: string;
  /** ccstatusline-style tight widget merging with the next visible widget. */
  mergeWithNext?: boolean;
  /** When `mergeWithNext` is true, join with zero spacing instead of a single space. */
  mergeNoPad?: boolean;
  /** Exclude this segment (and trailing segments on the same row) from Powerline auto-alignment. */
  excludeFromAutoAlign?: boolean;
  /** True when `text` already embeds targeted inline color runs (e.g. leveled effort or status history). */
  runsColored?: boolean;
  /** Higher priority segments are kept longer on narrow terminals (0..100). */
  priority: number;
  /** Minimum readable width hint (reserved for future soft-truncation layouts). */
  minWidth?: number;
  /** Optional structured telemetry hints for JSON debug output and non-ANSI consumers. */
  meta?: Record<string, unknown>;
}

export interface RenderedLine {
  segments: RenderedSegment[];
  align?: 'left' | 'space-between';
}

export function createWidgetSegment(
  partial: Omit<RenderedSegment, 'kind' | 'priority'> & { priority?: number },
): RenderedSegment {
  return {
    kind: 'widget',
    priority: partial.priority ?? 50,
    ...partial,
  };
}

export function createSeparatorSegment(
  id: string,
  text: string,
  options?: { fg?: string; bg?: string; dim?: SegmentDimMode },
): RenderedSegment {
  return {
    id,
    kind: 'separator',
    widgetType: 'separator',
    text,
    fg: options?.fg,
    bg: options?.bg,
    dim: options?.dim,
    priority: 10,
  };
}

export function createFlexSegment(id: string): RenderedSegment {
  return {
    id,
    kind: 'flex',
    widgetType: 'flex-separator',
    text: '',
    priority: 5,
  };
}

function isSegmentVisible(segment: RenderedSegment): boolean {
  if (segment.kind === 'flex') {
    return true;
  }
  if (segment.kind === 'separator') {
    return segment.text.length > 0 && stripAnsiCodes(segment.text).length > 0;
  }
  if (segment.text.length === 0) {
    return false;
  }
  return stripAnsiCodes(segment.text).length > 0;
}

/**
 * Normalize a rendered line for graceful degradation:
 * 1. Strips empty widget/separator segments (including ANSI-only empty strings).
 * 2. Returns an empty line if no visible widget segments remain.
 * 3. Collapses leading/trailing/consecutive separators and separators adjacent to flex springs.
 * 4. Collapses consecutive flex springs while preserving leading flex (right-alignment).
 * 5. Removes separators caught between a `mergeWithNext` widget and the next widget, and
 *    clears dangling `mergeWithNext` on the last segment or before a flex spring.
 */
export function normalizeRenderedLine(line: RenderedLine): RenderedLine {
  const nonEmpty = line.segments.filter(isSegmentVisible);

  const hasWidget = nonEmpty.some((seg) => seg.kind === 'widget');
  if (!hasWidget) {
    return {
      segments: [],
      align: line.align ?? 'left',
    };
  }

  // Pass 1: collapse consecutive separators / flexes and drop separators adjacent to flex
  // or immediately following a mergeWithNext widget.
  const collapsed: RenderedSegment[] = [];
  for (const seg of nonEmpty) {
    const prev = collapsed[collapsed.length - 1];

    if (seg.kind === 'separator') {
      // Skip leading separator, consecutive separator, separator after flex,
      // or separator after a merged widget.
      if (
        !prev ||
        prev.kind === 'separator' ||
        prev.kind === 'flex' ||
        (prev.kind === 'widget' && prev.mergeWithNext)
      ) {
        continue;
      }
      collapsed.push({ ...seg });
      continue;
    }

    if (seg.kind === 'flex') {
      // Drop any separator directly before a flex spring.
      if (prev && prev.kind === 'separator') {
        collapsed.pop();
      }
      const newPrev = collapsed[collapsed.length - 1];
      if (newPrev && newPrev.kind === 'flex') {
        continue;
      }
      collapsed.push({ ...seg });
      continue;
    }

    collapsed.push({ ...seg });
  }

  // Pass 2: trim trailing separators and trailing flex springs.
  while (collapsed.length > 0) {
    const last = collapsed[collapsed.length - 1];
    if (last.kind === 'separator' || last.kind === 'flex') {
      collapsed.pop();
    } else {
      break;
    }
  }

  // Pass 3: sanitize mergeWithNext flags so they only connect adjacent widgets.
  for (let i = 0; i < collapsed.length; i += 1) {
    const seg = collapsed[i];
    if (!seg.mergeWithNext) {
      continue;
    }
    const next = collapsed[i + 1];
    if (!next || next.kind !== 'widget') {
      seg.mergeWithNext = false;
      seg.mergeNoPad = false;
    }
  }

  const hasFlex = collapsed.some((seg) => seg.kind === 'flex');

  return {
    segments: collapsed,
    align: hasFlex ? 'space-between' : (line.align ?? 'left'),
  };
}

/**
 * Normalize multiple rendered lines and drop completely empty lines.
 */
export function normalizeRenderedLines(lines: RenderedLine[]): RenderedLine[] {
  return lines.map(normalizeRenderedLine).filter((line) => line.segments.length > 0);
}

export function isEmptyRenderedLine(line: RenderedLine): boolean {
  return line.segments.length === 0;
}
