import React, { useState } from 'react';
import { Box, Text } from 'ink';
import type { StatuslineConfig } from '../../config/schema.js';
import {
  ICON_STYLES,
  POWERLINE_GLYPHS,
  POWERLINE_STYLES,
  THEMES,
  THEME_IDS,
} from '../../render/themes.js';
import { padRight } from '../../render/width.js';
import { useSafeInput } from '../hooks/useSafeInput.js';
import {
  HARNESS_META,
  getEffectiveConfigForScope,
  getScopeBadgeInfo,
  resetNestedScopeField,
  resetScopeField,
  updateFieldForScope,
  updatePowerlineForScope,
  type ConfigScope,
} from '../state/scope-helpers.js';
import {
  TUI_COLORS,
  estimatePreviewCardRows,
  resolveLayoutTokens,
  type LayoutTokens,
} from '../style/layout.js';
import { AlignedRow, computeColumnWidth, formatCycleValue } from './AlignedRow.js';
import { KeyHintBar } from './KeyHintBar.js';

export interface PowerlineSetupProps {
  config: StatuslineConfig;
  scope: ConfigScope;
  width?: number;
  compact?: boolean;
  layout?: LayoutTokens;
  isActive?: boolean;
  onChangeConfig: (next: StatuslineConfig) => void;
  onBack: () => void;
}

const CAP_PRESETS: Array<{ label: string; startCap: string; endCap: string }> = [
  { label: '\uE0B2 / \uE0B0', startCap: '\uE0B2', endCap: '\uE0B0' },
  { label: '\uE0B6 / \uE0B4', startCap: '\uE0B6', endCap: '\uE0B4' },
  { label: '\uE0BA / \uE0B8', startCap: '\uE0BA', endCap: '\uE0B8' },
  { label: 'none / \uE0B0', startCap: '', endCap: '\uE0B0' },
  { label: 'none / none', startCap: '', endCap: '' },
];

const STYLE_LABELS: Record<(typeof POWERLINE_STYLES)[number], string> = {
  arrow: 'arrow (\uE0B0 / \uE0B2)',
  round: 'round (\uE0B4 / \uE0B6)',
  slant: 'slant (\uE0B8 / \uE0BA)',
  thin: 'thin (\uE0B1 / \uE0B3)',
  none: 'none',
};

const ROW_COUNT = 7;

export function PowerlineSetup({
  config,
  scope,
  width = 76,
  compact = false,
  layout,
  isActive = true,
  onChangeConfig,
  onBack,
}: PowerlineSetupProps): React.ReactElement {
  const [selectedRow, setSelectedRow] = useState(0);
  const tokens = resolveLayoutTokens(layout, width, compact);
  const effective = getEffectiveConfigForScope(config, scope);
  const scopeBadge = getScopeBadgeInfo(scope);

  const cycleRow = (row: number, dir: 1 | -1) => {
    if (row === 0) {
      onChangeConfig(
        updatePowerlineForScope(config, scope, { enabled: !effective.powerline.enabled }),
      );
      return;
    }
    if (row === 1) {
      const idx = THEME_IDS.indexOf(effective.theme);
      const base = idx >= 0 ? idx : 0;
      const nextTheme = THEME_IDS[(base + dir + THEME_IDS.length) % THEME_IDS.length];
      onChangeConfig(updateFieldForScope(config, scope, 'theme', nextTheme));
      return;
    }
    if (row === 2) {
      const idx = POWERLINE_STYLES.indexOf(effective.powerline.style);
      const base = idx >= 0 ? idx : 0;
      const nextStyle =
        POWERLINE_STYLES[(base + dir + POWERLINE_STYLES.length) % POWERLINE_STYLES.length];
      const prevGlyphs = POWERLINE_GLYPHS[effective.powerline.style];
      const nextGlyphs = POWERLINE_GLYPHS[nextStyle];
      const patch: Partial<StatuslineConfig['powerline']> = { style: nextStyle };

      // Keep caps in sync when using the previous style's defaults, while preserving
      // explicit user overrides (including the "none / none" preset).
      const explicitlyDisabledCaps =
        effective.powerline.startCap === '' &&
        effective.powerline.endCap === '' &&
        (prevGlyphs.startCap !== '' || prevGlyphs.endCap !== '');

      if (effective.powerline.endCap === prevGlyphs.endCap) {
        patch.endCap = nextGlyphs.endCap;
      }
      if (effective.powerline.startCap === prevGlyphs.startCap && !explicitlyDisabledCaps) {
        patch.startCap = nextGlyphs.startCap;
      }

      onChangeConfig(updatePowerlineForScope(config, scope, patch));
      return;
    }
    if (row === 3) {
      const curIdx = CAP_PRESETS.findIndex(
        (p) =>
          p.startCap === effective.powerline.startCap && p.endCap === effective.powerline.endCap,
      );
      const baseIdx = curIdx >= 0 ? curIdx : 0;
      const nextPreset = CAP_PRESETS[(baseIdx + dir + CAP_PRESETS.length) % CAP_PRESETS.length];
      onChangeConfig(
        updatePowerlineForScope(config, scope, {
          startCap: nextPreset.startCap,
          endCap: nextPreset.endCap,
        }),
      );
      return;
    }
    if (row === 4) {
      const idx = ICON_STYLES.indexOf(effective.iconStyle);
      const base = idx >= 0 ? idx : 0;
      const nextIconStyle = ICON_STYLES[(base + dir + ICON_STYLES.length) % ICON_STYLES.length];
      onChangeConfig(updateFieldForScope(config, scope, 'iconStyle', nextIconStyle));
      return;
    }
    if (row === 5) {
      onChangeConfig(
        updatePowerlineForScope(config, scope, { autoAlign: !effective.powerline.autoAlign }),
      );
      return;
    }
    if (row === 6) {
      onChangeConfig(
        updatePowerlineForScope(config, scope, {
          continueThemeAcrossLines: !effective.powerline.continueThemeAcrossLines,
        }),
      );
    }
  };

  const resetSelectedOverride = (row: number) => {
    if (scope === 'global') return;
    if (row === 0) {
      onChangeConfig(resetNestedScopeField(config, scope, 'powerline', 'enabled'));
    } else if (row === 1) {
      onChangeConfig(resetScopeField(config, scope, 'theme'));
    } else if (row === 2) {
      onChangeConfig(resetNestedScopeField(config, scope, 'powerline', 'style'));
    } else if (row === 3) {
      let next = resetNestedScopeField(config, scope, 'powerline', 'startCap');
      next = resetNestedScopeField(next, scope, 'powerline', 'endCap');
      onChangeConfig(next);
    } else if (row === 4) {
      onChangeConfig(resetScopeField(config, scope, 'iconStyle'));
    } else if (row === 5) {
      onChangeConfig(resetNestedScopeField(config, scope, 'powerline', 'autoAlign'));
    } else if (row === 6) {
      onChangeConfig(resetNestedScopeField(config, scope, 'powerline', 'continueThemeAcrossLines'));
    }
  };

  useSafeInput(
    (input, key) => {
      if (key.escape) {
        onBack();
        return;
      }
      if (key.upArrow || input === 'k') {
        setSelectedRow((prev) => (prev > 0 ? prev - 1 : ROW_COUNT - 1));
        return;
      }
      if (key.downArrow || input === 'j') {
        setSelectedRow((prev) => (prev + 1) % ROW_COUNT);
        return;
      }
      if (key.leftArrow) {
        cycleRow(selectedRow, -1);
        return;
      }
      if (key.rightArrow || key.return || input === ' ') {
        cycleRow(selectedRow, 1);
        return;
      }
      if (input === 'r' && scope !== 'global') {
        resetSelectedOverride(selectedRow);
      }
    },
    { isActive },
  );

  const capDisplay = `${effective.powerline.startCap || 'none'} / ${effective.powerline.endCap || 'none'}`;
  const themeName = THEMES[effective.theme]?.name ?? effective.theme;

  const rows: Array<{ label: string; value: string; hint?: string; on?: boolean }> = [
    {
      label: 'Powerline Mode',
      value: effective.powerline.enabled ? '[ON]' : '[OFF]',
      on: effective.powerline.enabled,
    },
    {
      label: 'Theme Preset',
      value: formatCycleValue(themeName),
      hint: THEMES[effective.theme]?.description,
    },
    {
      label: 'Separator Style',
      value: formatCycleValue(STYLE_LABELS[effective.powerline.style]),
      hint: '(arrow · round · slant · thin · none)',
    },
    {
      label: 'Start / End Caps',
      value: formatCycleValue(capDisplay),
    },
    {
      label: 'Icon Style',
      value: formatCycleValue(effective.iconStyle),
      hint: '(nerd · emoji · emoji+nerd · text · none)',
    },
    {
      label: 'Auto-Align Lines',
      value: effective.powerline.autoAlign ? '[ON]' : '[OFF]',
      on: effective.powerline.autoAlign,
    },
    {
      label: 'Continuous Palette',
      value: effective.powerline.continueThemeAcrossLines ? '[ON]' : '[OFF]',
      on: effective.powerline.continueThemeAcrossLines,
    },
  ];

  const labelTextWidth = computeColumnWidth(
    rows.map((r) => r.label),
    20,
    1,
  );
  const labelColWidth = labelTextWidth + 1;
  const valueColWidth = computeColumnWidth(
    rows.map((r) => r.value),
    22,
    0,
  );
  const hintMaxWidth = Math.max(16, width - 2 - labelColWidth - 2 - valueColWidth - 2);

  // Adaptive rowGap so 7 option rows + Self-Check card never overflow under StatusLinePreview
  const previewCardRows = estimatePreviewCardRows(tokens);
  const selfCheckRows = tokens.compact ? 0 : 6; // marginTop(1) + border(2) + 3 compact lines
  const chromeRows =
    2 * tokens.pagePaddingY +
    previewCardRows +
    tokens.sectionGap +
    (1 + tokens.headerMarginBottom) +
    selfCheckRows +
    (2 + tokens.sectionGap);
  const rowsHeightWithGap = rows.length + Math.max(0, rows.length - 1) * tokens.rowGap;
  const effectiveRowGap =
    tokens.rowGap > 0 && chromeRows + rowsHeightWithGap <= tokens.terminalRows ? tokens.rowGap : 0;

  return (
    <Box flexDirection="column" marginTop={tokens.sectionGap}>
      <Box justifyContent="space-between" marginBottom={tokens.headerMarginBottom}>
        <Text bold color={TUI_COLORS.accent}>
          ⚡ Powerline &amp; Themes
        </Text>
        <Text
          color={scopeBadge.isOverride ? TUI_COLORS.scopeOverride : TUI_COLORS.scopeGlobal}
          bold
        >
          [{scopeBadge.emoji} {scopeBadge.label}]
        </Text>
      </Box>

      <Box flexDirection="column">
        {rows.map((row, idx) => {
          const isSelected = idx === selectedRow;
          const valueColor =
            row.on !== undefined
              ? row.on
                ? TUI_COLORS.success
                : TUI_COLORS.muted
              : isSelected
                ? TUI_COLORS.selected
                : undefined;

          const columns = [
            {
              text: `${padRight(row.label, labelTextWidth)}:`,
              width: labelColWidth,
              color: isSelected ? TUI_COLORS.selected : undefined,
              bold: isSelected,
            },
            {
              text: row.value,
              width: row.hint && !tokens.compact ? valueColWidth : undefined,
              color: valueColor,
              bold: isSelected,
            },
            ...(row.hint && !tokens.compact
              ? [
                  {
                    text: row.hint,
                    maxWidth: hintMaxWidth,
                    color: TUI_COLORS.muted,
                  },
                ]
              : []),
          ];

          return (
            <AlignedRow
              key={row.label}
              prefix={isSelected ? '❯ ' : '  '}
              prefixColor={isSelected ? TUI_COLORS.selected : undefined}
              prefixBold={isSelected}
              marginTop={idx === 0 ? 0 : effectiveRowGap}
              columnGap={2}
              columns={columns}
            />
          );
        })}
      </Box>

      {!tokens.compact ? (
        <Box
          flexDirection="column"
          borderStyle="round"
          borderColor={TUI_COLORS.border}
          paddingX={tokens.cardPaddingX}
          paddingY={0}
          marginTop={tokens.sectionGap}
        >
          <Text wrap="truncate-end">
            <Text bold color={TUI_COLORS.accent}>
              🔍 Glyph &amp; Emoji Self-Check
            </Text>
            <Text color={TUI_COLORS.muted}>
              {'  '}— if [?], set Style to &quot;none&quot; &amp; Icon Style to &quot;emoji&quot;
            </Text>
          </Text>
          <AlignedRow
            marginTop={0}
            columnGap={2}
            columns={[
              { text: `${padRight('Powerline / Nerd', 17)}:`, width: 18 },
              {
                text: `${'\uE0B0'} ${'\uE0B2'} ${'\uE0B6'} ${'\uE0B4'} ${'\uE0B8'} ${'\uE0BA'} ${'\uE0A0'} ${'\u{F06A9}'} ${'\uF489'}`,
              },
            ]}
          />
          <AlignedRow
            marginTop={0}
            columnGap={2}
            columns={[
              { text: `${padRight('Harness & Emojis', 17)}:`, width: 18 },
              {
                node: (
                  <>
                    <Text color={HARNESS_META.claude.accentColor}>{HARNESS_META.claude.emoji}</Text>
                    <Text> Claude </Text>
                    <Text color={HARNESS_META.agy.accentColor}>{HARNESS_META.agy.emoji}</Text>
                    <Text> AGY </Text>
                    <Text color={HARNESS_META.grok.accentColor}>{HARNESS_META.grok.emoji}</Text>
                    <Text> Grok </Text>
                    <Text color={HARNESS_META.codex.accentColor}>{HARNESS_META.codex.emoji}</Text>
                    <Text> Codex </Text>
                    <Text color={HARNESS_META.pi.accentColor}>{HARNESS_META.pi.emoji}</Text>
                    <Text> Pi · 🧠 💰 📂 🌿 ⏳ 🔥 ✨</Text>
                  </>
                ),
              },
            ]}
          />
        </Box>
      ) : null}

      <KeyHintBar
        hints={
          scope !== 'global'
            ? '↑↓/jk Select · ←→/Space/Enter Change · r Reset Field · Esc Back'
            : '↑↓/jk Select · ←→/Space/Enter Change · Esc Back'
        }
        width={width}
        compact={tokens.compact}
        layout={tokens}
      />
    </Box>
  );
}
