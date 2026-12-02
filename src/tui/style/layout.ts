import type { HarnessInstallState } from '../../core/types.js';
import type { ToastMessage } from '../state/store.js';

export interface LayoutTokens {
  compact: boolean;
  roomy: boolean;
  terminalRows: number;
  pagePaddingX: number;
  pagePaddingY: number;
  sectionGap: number;
  headerMarginBottom: number;
  rowGap: number;
  groupGap: number;
  cardPaddingX: number;
  cardPaddingY: number;
  previewHeaderGap: number;
  previewLineGap: number;
  maxContentWidth: number;
  listMaxVisible: number;
}

export const TUI_COLORS = {
  brand: '#a78bfa',
  brandSparkle: '#38bdf8',
  brandSparkleOverride: '#fbbf24',
  brandVersion: '#e2e8f0',
  accent: '#7dd3fc',
  selected: '#5eead4',
  keycap: '#cbd5e1',
  dividerSubtle: '#3b4659',
  muted: '#8b95a8',
  border: '#4b5870',
  borderActive: '#60a5fa',
  borderWarn: '#eab354',
  borderDanger: '#f28b9c',
  success: '#6ee7b7',
  warn: '#fbbf24',
  danger: '#f28b9c',
  scopeGlobal: '#7dd3fc',
  scopeOverride: '#fbbf24',
  compatNative: '#86efac',
  compatEnriched: '#93c5fd',
  compatHidden: '#646d7e',
} as const;

export const COMPACT_ROW_BREAKPOINT = 26;
export const ROOMY_ROW_BREAKPOINT = 32;
export const SPACIOUS_ROW_BREAKPOINT = 36;

export const HERO_EXPANDED_MIN_WIDTH = 74;
export const HERO_EXPANDED_MIN_ROWS = 28;
export type BrandHeroMode = 'auto' | 'expanded' | 'compact';

/**
 * Resolve whether `BrandBanner` renders the expanded 3-row Geometric Half-Block wordmark
 * or the compact 1-row Aurora brand bar for the current viewport and screen mode.
 */
export function resolveHeroRows(
  heroMode: BrandHeroMode,
  cardTotalWidth: number,
  terminalRows: number,
  compareAll = false,
): 1 | 3 {
  if (heroMode === 'compact' || compareAll || cardTotalWidth < HERO_EXPANDED_MIN_WIDTH) {
    return 1;
  }
  if (heroMode === 'expanded') {
    return 3;
  }
  return terminalRows >= HERO_EXPANDED_MIN_ROWS ? 3 : 1;
}

/**
 * Compute adaptive spacing & sizing tokens from current terminal dimensions.
 * - `< 26` rows (`compact`): tight padding/0 gaps to avoid clipping in tiny panes.
 * - `26..31` rows (`comfortable`): generous page/section/group gaps with 0 intra-row gap so 9-item menus fit cleanly.
 * - `>= 32` rows (`roomy`): adds `rowGap: 1` for airy, scannable rows across every menu & form.
 * - `>= 34` rows: widens `groupGap` from `1` to `2`.
 * - `>= 36` rows (`spacious`): adds extra `cardPaddingY: 1` (and `previewHeaderGap: 1` / `previewLineGap: 1` at `>= 38`).
 */
export function getLayoutTokens(columns: number, rows: number): LayoutTokens {
  const compact = rows < COMPACT_ROW_BREAKPOINT;
  const roomy = rows >= ROOMY_ROW_BREAKPOINT;
  const spacious = rows >= SPACIOUS_ROW_BREAKPOINT;

  const pagePaddingX = compact ? 1 : 2;
  const pagePaddingY = compact ? 0 : 1;
  const sectionGap = compact ? 0 : 1;
  const headerMarginBottom = compact ? 0 : 1;
  const rowGap = roomy ? 1 : 0;
  const groupGap = compact ? 0 : rows >= 34 ? 2 : 1;
  const cardPaddingX = compact ? 1 : 2;
  const cardPaddingY = spacious ? 1 : 0;
  const previewHeaderGap = rows >= 38 ? 1 : 0;
  const previewLineGap = rows >= 38 ? 1 : 0;

  const maxContentWidth = Math.max(20, columns - pagePaddingX * 2);
  const reservedRows = compact ? 12 : rows >= 38 ? 24 : spacious ? 23 : roomy ? 21 : 17;
  const availableRows = Math.max(4, rows - reservedRows);
  const visibleRows =
    rowGap > 0 ? Math.floor((availableRows + rowGap) / (1 + rowGap)) : availableRows;
  const listMaxVisible = Math.max(4, Math.min(18, visibleRows));

  return {
    compact,
    roomy,
    terminalRows: rows,
    pagePaddingX,
    pagePaddingY,
    sectionGap,
    headerMarginBottom,
    rowGap,
    groupGap,
    cardPaddingX,
    cardPaddingY,
    previewHeaderGap,
    previewLineGap,
    maxContentWidth,
    listMaxVisible,
  };
}

/**
 * Resolve `LayoutTokens` when a component receives an optional `layout` alongside legacy
 * `width` and `compact` props (e.g. standalone unit test renders).
 */
export function resolveLayoutTokens(
  layout: LayoutTokens | undefined,
  width: number,
  compact: boolean,
): LayoutTokens {
  if (layout) {
    return layout;
  }
  const fallbackColumns = width + (compact ? 2 : 4);
  const fallbackRows = compact ? 22 : 34;
  return getLayoutTokens(fallbackColumns, fallbackRows);
}

/**
 * Render a clean horizontal divider sized to `width`.
 */
export function makeDivider(width: number, char = '─'): string {
  const safeWidth = Math.max(10, Math.floor(width));
  return char.repeat(safeWidth);
}

/**
 * Estimate the rendered vertical height of `StatusLinePreview` so screens
 * (MainMenu, PowerlineSetup, WidgetPicker, WidgetConfigModal) can size row gaps and virtual
 * windows accurately without clipping under the live preview card.
 */
export function estimatePreviewCardRows(
  tokens: LayoutTokens,
  previewLineCount = 2,
  compareAll = false,
  heroRows: 1 | 3 = 1,
): number {
  const safeLines = Math.max(1, previewLineCount);
  if (compareAll) {
    // Brand bar(1) + previewHeaderGap + borders(2) + compare header(1) + optional subtitle(!compact) + sectionGap + cardPaddingY*2 + 4 harnesses x safeLines + 3 optional blank gaps
    const subtitleRow = tokens.compact ? 0 : 1;
    const gaps = tokens.compact ? 0 : 3;
    return (
      4 +
      tokens.previewHeaderGap +
      subtitleRow +
      tokens.sectionGap +
      tokens.cardPaddingY * 2 +
      4 * safeLines +
      gaps
    );
  }
  const lineGaps = Math.max(0, safeLines - 1) * tokens.previewLineGap;
  return (
    heroRows +
    3 +
    tokens.previewHeaderGap +
    tokens.sectionGap +
    tokens.cardPaddingY * 2 +
    safeLines +
    lineGaps
  );
}

export interface VirtualWindow {
  startIdx: number;
  endIdx: number;
  aboveCount: number;
  belowCount: number;
}

/**
 * Compute a centered virtual scroll slice `[startIdx, endIdx)` around `selectedIndex`.
 */
export function computeVirtualWindow(
  totalItems: number,
  selectedIndex: number,
  windowSize: number,
): VirtualWindow {
  const safeWindow = Math.max(1, windowSize);
  if (totalItems <= safeWindow) {
    return { startIdx: 0, endIdx: totalItems, aboveCount: 0, belowCount: 0 };
  }
  const clampedSelected = Math.max(0, Math.min(selectedIndex, totalItems - 1));
  const half = Math.floor(safeWindow / 2);
  const startIdx = Math.max(0, Math.min(clampedSelected - half, totalItems - safeWindow));
  const endIdx = Math.min(totalItems, startIdx + safeWindow);
  return {
    startIdx,
    endIdx,
    aboveCount: startIdx,
    belowCount: Math.max(0, totalItems - endIdx),
  };
}

/**
 * Shared icon and color styling for TUI toast banners.
 */
export function getToastStyle(kind: ToastMessage['kind']): { icon: string; color: string } {
  switch (kind) {
    case 'success':
      return { icon: '✅', color: TUI_COLORS.success };
    case 'warn':
      return { icon: '❗', color: TUI_COLORS.warn };
    case 'error':
      return { icon: '❌', color: TUI_COLORS.danger };
    default:
      return { icon: '💡', color: TUI_COLORS.accent };
  }
}

/**
 * Shared status badge label & color for harness installation states across `InstallMenu` & `DoctorModal`.
 */
export function formatHarnessInstallBadge(state: HarnessInstallState | string): {
  label: string;
  color: string;
} {
  switch (state) {
    case 'installed':
      return { label: '🟢 Installed', color: TUI_COLORS.success };
    case 'custom-hook':
      return { label: '🟡 Custom Hook', color: TUI_COLORS.warn };
    case 'not-configured':
      return { label: '⚪ Not Configured', color: TUI_COLORS.muted };
    case 'not-detected':
      return { label: '⚫ Not Detected', color: TUI_COLORS.muted };
    default:
      return { label: '🔴 Error', color: TUI_COLORS.danger };
  }
}
