import React, { useEffect, useState } from 'react';
import { Box, Text } from 'ink';
import type { StatuslineConfig } from '../../config/schema.js';
import { renderPreviewForHarness } from '../../core/preview-pipeline.js';
import { PRIMARY_HARNESS_IDS, type PrimaryHarnessId } from '../../core/types.js';
import { APP_VERSION } from '../../core/version.js';
import { displayWidth, padRight, stripOsc8Codes, truncateAnsi } from '../../render/width.js';
import { HARNESS_META, getScopeBadgeInfo, type ConfigScope } from '../state/scope-helpers.js';
import type { PreviewWidthMode } from '../state/store.js';
import {
  TUI_COLORS,
  resolveHeroRows,
  resolveLayoutTokens,
  type BrandHeroMode,
  type LayoutTokens,
} from '../style/layout.js';
import { GRADIENT_PALETTES } from '../style/gradient.js';
import { BrandBanner } from './BrandBanner.js';
import { GradientText } from './GradientText.js';

export interface StatusLinePreviewProps {
  draftConfig: StatuslineConfig;
  activeScope: ConfigScope;
  previewHarness: PrimaryHarnessId;
  compareAll: boolean;
  previewWidthMode: PreviewWidthMode;
  terminalColumns: number;
  isDirty: boolean;
  compact?: boolean;
  layout?: LayoutTokens;
  version?: string;
  heroMode?: BrandHeroMode;
}

const PREVIEW_TABS: Array<{ id: PrimaryHarnessId; keyNum: string; label: string }> = [
  { id: 'claude', keyNum: '1', label: 'Claude' },
  { id: 'agy', keyNum: '2', label: 'AGY' },
  { id: 'grok', keyNum: '3', label: 'Grok' },
  { id: 'codex', keyNum: '4', label: 'Codex' },
  { id: 'pi', keyNum: '5', label: 'Pi' },
];

// Invariant: every `HARNESS_META[h].emoji` is a 1-column symbol (`✻`/`✦`/`⊘`/`❖`/`π`),
// so `${meta.emoji} ${code} │ ` is strictly 2 + 3 + 3 = 8 display columns.
const COMPARE_PREFIX_WIDTH = 8;

/**
 * Strip OSC 8 hyperlink sequences (which Ink 5's ANSI tokenizer counts as visible cells,
 * overflowing bordered boxes and erasing the right-hand `│`) and clamp to `maxWidth`
 * while keeping all SGR color sequences intact.
 */
function sanitizePreviewLine(line: string, maxWidth: number): string {
  const noOsc8 = stripOsc8Codes(line);
  return displayWidth(noOsc8) > maxWidth ? truncateAnsi(noOsc8, maxWidth) : noOsc8;
}

export function StatusLinePreview({
  draftConfig,
  activeScope,
  previewHarness,
  compareAll,
  previewWidthMode,
  terminalColumns,
  isDirty,
  compact = false,
  layout,
  version = APP_VERSION,
  heroMode = 'auto',
}: StatusLinePreviewProps): React.ReactElement {
  const tokens = resolveLayoutTokens(layout, Math.max(20, terminalColumns - 4), compact);
  const cardChromeX = tokens.pagePaddingX * 2 + 2 + tokens.cardPaddingX * 2;
  const cardInnerWidth = Math.max(16, terminalColumns - cardChromeX);
  const effectiveWidth =
    previewWidthMode === 'auto' ? cardInnerWidth : Math.min(previewWidthMode, cardInnerWidth);
  const compareLineWidth = Math.max(12, effectiveWidth - COMPARE_PREFIX_WIDTH);

  const [singleLines, setSingleLines] = useState<string[]>([]);
  const [compareLines, setCompareLines] = useState<Record<PrimaryHarnessId, string[]>>({
    claude: [],
    agy: [],
    grok: [],
    codex: [],
    pi: [],
  });

  useEffect(() => {
    let cancelled = false;

    async function compute() {
      try {
        if (compareAll) {
          const results = await Promise.all(
            PRIMARY_HARNESS_IDS.map(async (harnessId) => {
              const res = await renderPreviewForHarness(harnessId, {
                config: draftConfig,
                terminalWidth: compareLineWidth,
              });
              const lines = res.ansi
                ? res.ansi.split('\n').map((line) => sanitizePreviewLine(line, compareLineWidth))
                : ['(empty)'];
              return [harnessId, lines] as const;
            }),
          );
          if (!cancelled) {
            const map = { claude: [], agy: [], grok: [], codex: [], pi: [] } as Record<
              PrimaryHarnessId,
              string[]
            >;
            for (const [id, lines] of results) {
              map[id] = lines;
            }
            setCompareLines(map);
          }
        } else {
          const res = await renderPreviewForHarness(previewHarness, {
            config: draftConfig,
            terminalWidth: effectiveWidth,
          });
          if (!cancelled) {
            const lines = res.ansi
              ? res.ansi.split('\n').map((line) => sanitizePreviewLine(line, effectiveWidth))
              : ['(empty)'];
            setSingleLines(lines);
          }
        }
      } catch {
        if (!cancelled) {
          if (compareAll) {
            setCompareLines({
              claude: ['(preview error)'],
              agy: ['(preview error)'],
              grok: ['(preview error)'],
              codex: ['(preview error)'],
              pi: ['(preview error)'],
            });
          } else {
            setSingleLines(['(preview error)']);
          }
        }
      }
    }

    void compute();
    return () => {
      cancelled = true;
    };
  }, [draftConfig, previewHarness, compareAll, effectiveWidth, compareLineWidth]);

  const scopeBadge = getScopeBadgeInfo(activeScope);
  const widthLabel =
    previewWidthMode === 'auto' ? `${effectiveWidth}` : `${previewWidthMode} (sim)`;

  // Render exact displayWidth-aligned rounded card borders in single <Text> rows so Ink 5's
  // `@alcalzone/ansi-tokenize` BMP-emoji width drift (e.g. ⚡/⏳/✨/✅/❗) never pushes the
  // right-hand `│` border outward or creates asymmetric left/right padding inside the card.
  const borderPalette = scopeBadge.isOverride ? 'borderOverride' : 'borderGlobal';
  const borderStops = GRADIENT_PALETTES[borderPalette];
  const leftBorderColor = borderStops[0];
  const rightBorderColor = borderStops[borderStops.length - 1];
  const pad = ' '.repeat(tokens.cardPaddingX);
  const boxInnerWidth = cardInnerWidth + tokens.cardPaddingX * 2;
  const cardTotalWidth = boxInnerWidth + 2;
  const heroRows = resolveHeroRows(heroMode, cardTotalWidth, tokens.terminalRows, compareAll);

  const renderBlankRow = (key: string) => (
    <Text key={key}>
      <Text color={leftBorderColor}>│</Text>
      {' '.repeat(boxInnerWidth)}
      <Text color={rightBorderColor}>│</Text>
    </Text>
  );

  // Preview card header row: harness tabs (or Compare Mode title) on left, Width + [v] toggle on right
  const fullWidthInfo = `Width: ${widthLabel}`;
  const shortWidthInfo = `${effectiveWidth}c`;
  const modeToggleText = compareAll ? '[v] Single' : '[v] All';

  let displayWidthInfo = fullWidthInfo;
  let showWidthInfo = true;
  let showModeToggle = true;
  const measureSubRight = (hasWidth: boolean, widthTxt: string, hasToggle: boolean): number => {
    const w1 = hasWidth ? displayWidth(widthTxt) : 0;
    const w2 = hasToggle ? displayWidth(modeToggleText) : 0;
    return w1 + (hasWidth && hasToggle ? 2 : 0) + w2;
  };
  let subRightWidth = measureSubRight(showWidthInfo, displayWidthInfo, showModeToggle);
  if (cardInnerWidth - 1 - subRightWidth < 10) {
    displayWidthInfo = shortWidthInfo;
    subRightWidth = measureSubRight(showWidthInfo, displayWidthInfo, showModeToggle);
  }
  if (cardInnerWidth - 1 - subRightWidth < 6) {
    showWidthInfo = false;
    subRightWidth = measureSubRight(showWidthInfo, displayWidthInfo, showModeToggle);
  }
  if (cardInnerWidth - 1 - subRightWidth < 4) {
    showModeToggle = false;
    subRightWidth = 0;
  }
  const hasSubRight = showWidthInfo || showModeToggle;
  const maxSubLeftWidth = hasSubRight
    ? Math.max(0, cardInnerWidth - 1 - subRightWidth)
    : cardInnerWidth;

  const compareTitleText = 'Preview: All Harnesses (Compare Mode)';
  const compareHasIcon = maxSubLeftWidth >= 4;
  const fittedCompareTitleText = compareHasIcon
    ? displayWidth(`🔍 ${compareTitleText}`) > maxSubLeftWidth
      ? truncateAnsi(compareTitleText, maxSubLeftWidth - 3)
      : compareTitleText
    : truncateAnsi(compareTitleText, maxSubLeftWidth);
  const compareTitleWidth = displayWidth(
    compareHasIcon ? `🔍 ${fittedCompareTitleText}` : fittedCompareTitleText,
  );

  const compareSubtitleRaw = 'Showing live mock payloads across all 5 CLI harnesses';
  const fittedCompareSubtitle = padRight(
    displayWidth(compareSubtitleRaw) > cardInnerWidth
      ? truncateAnsi(compareSubtitleRaw, cardInnerWidth)
      : compareSubtitleRaw,
    cardInnerWidth,
  );

  const tabsPlainFull =
    'Preview: ' +
    PREVIEW_TABS.map((tab) => {
      const active = tab.id === previewHarness;
      const meta = HARNESS_META[tab.id];
      return `${meta.emoji}[${tab.keyNum}:${tab.label}]${active ? '*' : ''}`;
    }).join(' ');
  const showPreviewPrefix = displayWidth(tabsPlainFull) <= maxSubLeftWidth;
  const tabsPlain = showPreviewPrefix ? tabsPlainFull : tabsPlainFull.slice('Preview: '.length);
  const tabsFitInline = displayWidth(tabsPlain) <= maxSubLeftWidth;
  const fittedTabsFallback = tabsFitInline ? tabsPlain : truncateAnsi(tabsPlain, maxSubLeftWidth);
  const subLeftWidth = compareAll ? compareTitleWidth : displayWidth(fittedTabsFallback);
  const subGap = Math.max(0, cardInnerWidth - subLeftWidth - subRightWidth);

  const compareContentBudget = Math.max(8, cardInnerWidth - COMPARE_PREFIX_WIDTH);

  const bodyRows: React.ReactElement[] = [];
  if (compareAll) {
    PRIMARY_HARNESS_IDS.forEach((harnessId, hIdx) => {
      if (!tokens.compact && hIdx > 0) {
        bodyRows.push(renderBlankRow(`cmp-gap-${harnessId}`));
      }
      const lines = compareLines[harnessId];
      const meta = HARNESS_META[harnessId];
      const code = meta.shortCode.padEnd(3, ' ');
      const items = lines.length > 0 ? lines : ['...'];
      items.forEach((lineText, idx) => {
        const fitted = padRight(
          sanitizePreviewLine(lineText, compareContentBudget),
          compareContentBudget,
        );
        bodyRows.push(
          <Text key={`cmp-${harnessId}-${idx}`}>
            <Text color={leftBorderColor}>│</Text>
            {pad}
            <Text color={meta.accentColor} bold={idx === 0}>
              {idx === 0 ? `${meta.emoji} ` : '  '}
            </Text>
            <Text color={idx === 0 ? TUI_COLORS.accent : TUI_COLORS.muted} bold={idx === 0}>
              {idx === 0 ? code : '   '} │{' '}
            </Text>
            <Text>{fitted}</Text>
            {pad}
            <Text color={rightBorderColor}>│</Text>
          </Text>,
        );
      });
    });
  } else {
    const items = singleLines.length > 0 ? singleLines : ['...'];
    items.forEach((lineText, idx) => {
      if (idx > 0 && tokens.previewLineGap > 0) {
        for (let g = 0; g < tokens.previewLineGap; g += 1) {
          bodyRows.push(renderBlankRow(`line-gap-${idx}-${g}`));
        }
      }
      const fitted = padRight(sanitizePreviewLine(lineText, cardInnerWidth), cardInnerWidth);
      bodyRows.push(
        <Text key={`line-${idx}`}>
          <Text color={leftBorderColor}>│</Text>
          {pad}
          <Text>{fitted}</Text>
          {pad}
          <Text color={rightBorderColor}>│</Text>
        </Text>,
      );
    });
  }

  return (
    <Box flexDirection="column" width={cardTotalWidth}>
      {/* Adaptive Aurora Prism brand banner (3-row geometric half-block hero or 1-row compact bar) */}
      <BrandBanner
        width={cardTotalWidth}
        version={version}
        scopeBadge={scopeBadge}
        isDirty={isDirty}
        heroRows={heroRows}
        marginBottom={tokens.previewHeaderGap}
      />

      {/* Top gradient rounded border */}
      <GradientText text={`╭${'─'.repeat(boxInnerWidth)}╮`} palette={borderPalette} maxSteps={24} />

      {/* Top vertical card padding */}
      {Array.from({ length: tokens.cardPaddingY }, (_, i) => renderBlankRow(`pad-top-${i}`))}

      {/* Harness tabs (or Compare Mode title) + width + mode toggle */}
      <Text>
        <Text color={leftBorderColor}>│</Text>
        {pad}
        {compareAll ? (
          <>
            {compareHasIcon ? '🔍 ' : null}
            <GradientText text={fittedCompareTitleText} palette="compareAccent" bold />
          </>
        ) : !tabsFitInline ? (
          <Text color={TUI_COLORS.muted}>{fittedTabsFallback}</Text>
        ) : (
          <>
            {showPreviewPrefix ? <Text color={TUI_COLORS.muted}>Preview: </Text> : null}
            {PREVIEW_TABS.map((tab, tIdx) => {
              const active = tab.id === previewHarness;
              const meta = HARNESS_META[tab.id];
              return (
                <Text key={tab.id}>
                  {tIdx > 0 ? ' ' : ''}
                  <Text color={meta.accentColor} bold={active}>
                    {meta.emoji}
                  </Text>
                  <Text color={active ? TUI_COLORS.selected : TUI_COLORS.muted} bold={active}>
                    [{tab.keyNum}:{tab.label}]{active ? '*' : ''}
                  </Text>
                </Text>
              );
            })}
          </>
        )}
        {' '.repeat(subGap)}
        {showWidthInfo ? <Text color={TUI_COLORS.muted}>{displayWidthInfo}</Text> : null}
        {showWidthInfo && showModeToggle ? '  ' : null}
        {showModeToggle ? <Text color={TUI_COLORS.accent}>{modeToggleText}</Text> : null}
        {pad}
        <Text color={rightBorderColor}>│</Text>
      </Text>

      {/* Optional Compare Mode subtitle */}
      {compareAll && !tokens.compact ? (
        <Text>
          <Text color={leftBorderColor}>│</Text>
          {pad}
          <Text color={TUI_COLORS.muted}>{fittedCompareSubtitle}</Text>
          {pad}
          <Text color={rightBorderColor}>│</Text>
        </Text>
      ) : null}

      {/* Subtle interior hairline divider (plus any extra gap rows) between header and live preview */}
      {tokens.sectionGap >= 1 ? (
        <Text key="sec-hairline">
          <Text color={leftBorderColor}>│</Text>
          {pad}
          <Text color={TUI_COLORS.dividerSubtle}>{'─'.repeat(cardInnerWidth)}</Text>
          {pad}
          <Text color={rightBorderColor}>│</Text>
        </Text>
      ) : null}
      {Array.from({ length: Math.max(0, tokens.sectionGap - 1) }, (_, i) =>
        renderBlankRow(`sec-gap-${i}`),
      )}

      {/* Rendered live statusline preview rows */}
      {bodyRows}

      {/* Bottom vertical card padding */}
      {Array.from({ length: tokens.cardPaddingY }, (_, i) => renderBlankRow(`pad-bot-${i}`))}

      {/* Bottom gradient rounded border */}
      <GradientText text={`╰${'─'.repeat(boxInnerWidth)}╯`} palette={borderPalette} maxSteps={24} />
    </Box>
  );
}
