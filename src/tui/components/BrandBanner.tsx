import React, { useMemo } from 'react';
import { Box, Text } from 'ink';
import { displayWidth, truncateAnsi } from '../../render/width.js';
import type { ScopeBadgeInfo } from '../state/scope-helpers.js';
import { buildGradient2DSpans } from '../style/gradient.js';
import { TUI_COLORS } from '../style/layout.js';
import { GradientSpans, GradientText } from './GradientText.js';

export const BRAND_MARK_X_ROWS = ['▀▄ ▄▀', ' ▄▀▄ ', '▀   ▀'] as const;

export const BRAND_WORD_ROWS = [
  '▄▀▀▀ ▀█▀ ▄▀▀▄ ▀█▀ █  █ ▄▀▀▀ █   █ █▄ █ █▀▀',
  ' ▀▀▄  █  █▀▀█  █  █  █  ▀▀▄ █   █ █ ▀█ █▀ ',
  '▀▀▀   ▀  ▀  ▀  ▀   ▀▀  ▀▀▀  ▀▀▀ ▀ ▀  ▀ ▀▀▀',
] as const;

export const BRAND_MARK_GAP = '  ';
export const BRAND_WORDMARK_WIDTH = 49;
export const BRAND_TAGLINE_FULL = 'Cross-CLI Statusline Studio';
export const BRAND_TAGLINE_SHORT = 'Cross-CLI Studio';

export interface BrandBannerProps {
  width: number;
  version: string;
  scopeBadge: ScopeBadgeInfo;
  isDirty: boolean;
  heroRows: 1 | 3;
  marginBottom?: number;
}

interface CompactBrandParts {
  emblem: string;
  markText: string;
  markGap: string;
  wordText: string;
  divider: string;
  versionText: string;
  totalWidth: number;
}

/**
 * Progressively fit the 1-row compact Aurora Prism brand header into `maxWidth` columns
 * without wrapping or colliding with the right-aligned scope and save-status badges.
 */
function resolveCompactBrandParts(version: string, maxWidth: number): CompactBrandParts {
  const ver = `v${version}`;
  const candidates: Array<Omit<CompactBrandParts, 'totalWidth'>> = [
    {
      emblem: '◈ ',
      markText: 'X',
      markGap: ' ',
      wordText: 'STATUSLINE',
      divider: ' │ ',
      versionText: ver,
    },
    {
      emblem: '◈ ',
      markText: 'X',
      markGap: '',
      wordText: 'STATUSLINE',
      divider: ' │ ',
      versionText: ver,
    },
    {
      emblem: '◈ ',
      markText: 'X',
      markGap: '',
      wordText: 'STATUSLINE',
      divider: ' ',
      versionText: ver,
    },
    {
      emblem: '◈ ',
      markText: 'X',
      markGap: '',
      wordText: 'STATUSLINE',
      divider: '',
      versionText: '',
    },
    {
      emblem: '◈ ',
      markText: 'X',
      markGap: '',
      wordText: 'SL',
      divider: '',
      versionText: '',
    },
  ];

  for (const candidate of candidates) {
    const plain = `${candidate.emblem}${candidate.markText}${candidate.markGap}${candidate.wordText}${candidate.divider}${candidate.versionText}`;
    const totalWidth = displayWidth(plain);
    if (totalWidth <= maxWidth) {
      return { ...candidate, totalWidth };
    }
  }

  if (maxWidth >= 4) {
    const prefix = '◈ ';
    const truncated = truncateAnsi('XSL', maxWidth - displayWidth(prefix));
    return {
      emblem: prefix,
      markText: '',
      markGap: '',
      wordText: truncated,
      divider: '',
      versionText: '',
      totalWidth: displayWidth(`${prefix}${truncated}`),
    };
  }

  const truncated = truncateAnsi('XSL', Math.max(0, maxWidth));
  return {
    emblem: '',
    markText: '',
    markGap: '',
    wordText: truncated,
    divider: '',
    versionText: '',
    totalWidth: displayWidth(truncated),
  };
}

function measureRightStatus(
  scopeBadge: ScopeBadgeInfo,
  hasScope: boolean,
  label: string,
  hasStatus: boolean,
  statusText: string,
): number {
  const scopeW = hasScope ? displayWidth(`[${scopeBadge.emoji} ${label}]`) : 0;
  const statusW = hasStatus ? displayWidth(statusText) : 0;
  return scopeW + (hasScope && hasStatus ? 2 : 0) + statusW;
}

function renderRightStatus(
  scopeBadge: ScopeBadgeInfo,
  showScope: boolean,
  scopeDisplayLabel: string,
  showStatus: boolean,
  isDirty: boolean,
  statusText: string,
): React.ReactNode {
  return (
    <>
      {showScope ? (
        <Text
          color={scopeBadge.isOverride ? TUI_COLORS.scopeOverride : TUI_COLORS.scopeGlobal}
          bold
        >
          [
          {scopeBadge.accentColor ? (
            <Text color={scopeBadge.accentColor}>{scopeBadge.emoji}</Text>
          ) : (
            scopeBadge.emoji
          )}{' '}
          {scopeDisplayLabel}]
        </Text>
      ) : null}
      {showScope && showStatus ? '  ' : null}
      {showStatus ? (
        isDirty ? (
          <Text color={TUI_COLORS.warn} bold>
            {statusText}
          </Text>
        ) : (
          <Text color={TUI_COLORS.success}>{statusText}</Text>
        )
      ) : null}
    </>
  );
}

/**
 * Adaptive Aurora Prism brand header rendered above `StatusLinePreview`.
 *
 * - `heroRows === 3`: 3-row Geometric Half-Block `X  STATUSLINE` wordmark with 2D diagonal
 *   OKLab shading on the left and right-aligned scope/status, version/alias, and tagline.
 * - `heroRows === 1`: sleek single-row `◈ X STATUSLINE │ vX.Y.Z` bar with progressive
 *   narrowing guards for sub-screens, Compare Mode, and compact/narrow terminals.
 */
export function BrandBanner({
  width,
  version,
  scopeBadge,
  isDirty,
  heroRows,
  marginBottom = 0,
}: BrandBannerProps): React.ReactElement {
  const markPalette = scopeBadge.isOverride ? 'auroraOverrideMark' : 'auroraMark';
  const wordPalette = scopeBadge.isOverride ? 'auroraOverride' : 'aurora';

  const xSpans2D = useMemo(
    () => (heroRows === 3 ? buildGradient2DSpans(BRAND_MARK_X_ROWS, markPalette) : null),
    [heroRows, markPalette],
  );
  const wordSpans2D = useMemo(
    () => (heroRows === 3 ? buildGradient2DSpans(BRAND_WORD_ROWS, wordPalette) : null),
    [heroRows, wordPalette],
  );

  const statusText = isDirty ? '◉ unsaved' : '● saved';

  if (heroRows === 3 && xSpans2D && wordSpans2D) {
    const rightBudget = Math.max(0, width - BRAND_WORDMARK_WIDTH - 2);

    // Row 0: [scope badge]  ● saved / ◉ unsaved
    let scopeDisplayLabel = scopeBadge.label;
    let showScope = true;
    let showStatus = true;
    let row0RightWidth = measureRightStatus(
      scopeBadge,
      showScope,
      scopeDisplayLabel,
      showStatus,
      statusText,
    );
    if (row0RightWidth > rightBudget) {
      scopeDisplayLabel = scopeBadge.shortName;
      row0RightWidth = measureRightStatus(
        scopeBadge,
        showScope,
        scopeDisplayLabel,
        showStatus,
        statusText,
      );
    }
    if (row0RightWidth > rightBudget) {
      showScope = false;
      row0RightWidth = measureRightStatus(
        scopeBadge,
        showScope,
        scopeDisplayLabel,
        showStatus,
        statusText,
      );
    }
    if (row0RightWidth > rightBudget) {
      showStatus = false;
      row0RightWidth = 0;
    }
    const row0Gap = Math.max(0, width - BRAND_WORDMARK_WIDTH - row0RightWidth);

    // Row 1: vX.Y.Z · xsl (falling back to vX.Y.Z or empty)
    const versionText = `v${version}`;
    const versionFullWidth = displayWidth(`${versionText} · xsl`);
    const versionOnlyWidth = displayWidth(versionText);
    let row1Mode: 'full' | 'version' | 'none' = 'none';
    let row1RightWidth = 0;
    if (versionFullWidth <= rightBudget) {
      row1Mode = 'full';
      row1RightWidth = versionFullWidth;
    } else if (versionOnlyWidth <= rightBudget) {
      row1Mode = 'version';
      row1RightWidth = versionOnlyWidth;
    }
    const row1Gap = Math.max(0, width - BRAND_WORDMARK_WIDTH - row1RightWidth);

    // Row 2: full tagline -> short tagline -> empty
    const fullTaglineWidth = displayWidth(BRAND_TAGLINE_FULL);
    const shortTaglineWidth = displayWidth(BRAND_TAGLINE_SHORT);
    let tagline = '';
    let row2RightWidth = 0;
    if (fullTaglineWidth <= rightBudget) {
      tagline = BRAND_TAGLINE_FULL;
      row2RightWidth = fullTaglineWidth;
    } else if (shortTaglineWidth <= rightBudget) {
      tagline = BRAND_TAGLINE_SHORT;
      row2RightWidth = shortTaglineWidth;
    }
    const row2Gap = Math.max(0, width - BRAND_WORDMARK_WIDTH - row2RightWidth);

    return (
      <Box flexDirection="column" marginBottom={marginBottom}>
        <Text>
          <GradientSpans spans={xSpans2D[0]!} />
          {BRAND_MARK_GAP}
          <GradientSpans spans={wordSpans2D[0]!} />
          {' '.repeat(row0Gap)}
          {renderRightStatus(
            scopeBadge,
            showScope,
            scopeDisplayLabel,
            showStatus,
            isDirty,
            statusText,
          )}
        </Text>
        <Text>
          <GradientSpans spans={xSpans2D[1]!} />
          {BRAND_MARK_GAP}
          <GradientSpans spans={wordSpans2D[1]!} />
          {' '.repeat(row1Gap)}
          {row1Mode !== 'none' ? (
            <>
              <Text color={TUI_COLORS.brandVersion} bold>
                {versionText}
              </Text>
              {row1Mode === 'full' ? (
                <>
                  <Text color={TUI_COLORS.border}>{' · '}</Text>
                  <Text
                    color={
                      scopeBadge.isOverride ? TUI_COLORS.scopeOverride : TUI_COLORS.scopeGlobal
                    }
                  >
                    xsl
                  </Text>
                </>
              ) : null}
            </>
          ) : null}
        </Text>
        <Text>
          <GradientSpans spans={xSpans2D[2]!} />
          {BRAND_MARK_GAP}
          <GradientSpans spans={wordSpans2D[2]!} />
          {' '.repeat(row2Gap)}
          {tagline ? <Text color={TUI_COLORS.muted}>{tagline}</Text> : null}
        </Text>
      </Box>
    );
  }

  // Compact 1-row Aurora Prism bar
  let scopeDisplayLabel = scopeBadge.label;
  let showScope = true;
  let showStatus = true;
  let headerRightWidth = measureRightStatus(
    scopeBadge,
    showScope,
    scopeDisplayLabel,
    showStatus,
    statusText,
  );
  if (width - 1 - headerRightWidth < 8) {
    scopeDisplayLabel = scopeBadge.shortName;
    headerRightWidth = measureRightStatus(
      scopeBadge,
      showScope,
      scopeDisplayLabel,
      showStatus,
      statusText,
    );
  }
  if (width - 1 - headerRightWidth < 6) {
    showScope = false;
    headerRightWidth = measureRightStatus(
      scopeBadge,
      showScope,
      scopeDisplayLabel,
      showStatus,
      statusText,
    );
  }
  if (width - 1 - headerRightWidth < 4) {
    showStatus = false;
    headerRightWidth = 0;
  }

  const hasHeaderRight = showScope || showStatus;
  const maxBrandWidth = hasHeaderRight ? Math.max(0, width - 1 - headerRightWidth) : width;
  const compactBrand = resolveCompactBrandParts(version, maxBrandWidth);
  const headerGap = Math.max(0, width - compactBrand.totalWidth - headerRightWidth);
  const sparkleColor = scopeBadge.isOverride
    ? TUI_COLORS.brandSparkleOverride
    : TUI_COLORS.brandSparkle;

  return (
    <Box marginBottom={marginBottom}>
      <Text>
        {compactBrand.emblem ? (
          <Text color={sparkleColor} bold>
            {compactBrand.emblem}
          </Text>
        ) : null}
        {compactBrand.markText ? (
          <GradientText text={compactBrand.markText} palette={markPalette} bold />
        ) : null}
        {compactBrand.markGap}
        {compactBrand.wordText ? (
          <GradientText text={compactBrand.wordText} palette={wordPalette} bold />
        ) : null}
        {compactBrand.divider ? (
          <Text color={TUI_COLORS.border}>{compactBrand.divider}</Text>
        ) : null}
        {compactBrand.versionText ? (
          <Text color={TUI_COLORS.brandVersion} bold>
            {compactBrand.versionText}
          </Text>
        ) : null}
        {' '.repeat(headerGap)}
        {renderRightStatus(
          scopeBadge,
          showScope,
          scopeDisplayLabel,
          showStatus,
          isDirty,
          statusText,
        )}
      </Text>
    </Box>
  );
}
