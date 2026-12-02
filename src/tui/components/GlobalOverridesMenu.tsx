import React, { useMemo, useState } from 'react';
import { Box, Text } from 'ink';
import type { StatuslineConfig } from '../../config/schema.js';
import { ICON_STYLES, getTheme, type ThemePalette } from '../../render/themes.js';
import { padRight } from '../../render/width.js';
import { useSafeInput } from '../hooks/useSafeInput.js';
import {
  getEffectiveConfigForScope,
  getScopeBadgeInfo,
  resetScopeField,
  updateFieldForScope,
  type ConfigScope,
} from '../state/scope-helpers.js';
import { TUI_COLORS, resolveLayoutTokens, type LayoutTokens } from '../style/layout.js';
import { AlignedRow, computeColumnWidth, formatCycleValue } from './AlignedRow.js';
import { Ansi256Picker, resolveDisplaySwatchColor } from './Ansi256Picker.js';
import { HexInputModal } from './HexInputModal.js';
import { KeyHintBar } from './KeyHintBar.js';

export interface GlobalOverridesMenuProps {
  config: StatuslineConfig;
  scope: ConfigScope;
  width?: number;
  compact?: boolean;
  layout?: LayoutTokens;
  isActive?: boolean;
  onChangeConfig: (next: StatuslineConfig) => void;
  onBack: () => void;
}

const SEPARATOR_PRESETS = [' │ ', ' | ', ' • ', ' · ', ' / ', ' ', ''];
const PADDING_PRESETS = [' ', '', '  '];

function buildGlobalColorPresets(theme: ThemePalette): Array<string | undefined> {
  const candidates: Array<string | undefined> = [
    undefined,
    theme.fg,
    theme.accent,
    theme.secondary,
    theme.info,
    theme.success,
    theme.warn,
    theme.danger,
    theme.bg,
    theme.surface,
  ];
  const seen = new Set<string | undefined>();
  return candidates.filter((c) => {
    if (seen.has(c)) return false;
    seen.add(c);
    return true;
  });
}

const ROW_COUNT = 6;

export function GlobalOverridesMenu({
  config,
  scope,
  width = 76,
  compact = false,
  layout,
  isActive = true,
  onChangeConfig,
  onBack,
}: GlobalOverridesMenuProps): React.ReactElement {
  const [selectedRow, setSelectedRow] = useState(0);
  const [modal, setModal] = useState<{ kind: 'hex' | 'ansi256'; target: 'fg' | 'bg' } | null>(null);
  const tokens = resolveLayoutTokens(layout, width, compact);
  const effective = getEffectiveConfigForScope(config, scope);
  const theme = getTheme(effective.theme);
  const colorPresets = useMemo(() => buildGlobalColorPresets(theme), [theme]);
  const scopeBadge = getScopeBadgeInfo(scope);

  const cycleRow = (row: number, dir: 1 | -1) => {
    if (row === 0) {
      const idx = SEPARATOR_PRESETS.indexOf(effective.defaultSeparator);
      const base = idx >= 0 ? idx : 0;
      const next =
        SEPARATOR_PRESETS[(base + dir + SEPARATOR_PRESETS.length) % SEPARATOR_PRESETS.length];
      onChangeConfig(updateFieldForScope(config, scope, 'defaultSeparator', next));
      return;
    }
    if (row === 1) {
      const idx = PADDING_PRESETS.indexOf(effective.defaultPadding);
      const base = idx >= 0 ? idx : 0;
      const next = PADDING_PRESETS[(base + dir + PADDING_PRESETS.length) % PADDING_PRESETS.length];
      onChangeConfig(updateFieldForScope(config, scope, 'defaultPadding', next));
      return;
    }
    if (row === 2) {
      onChangeConfig(updateFieldForScope(config, scope, 'globalBold', !effective.globalBold));
      return;
    }
    if (row === 3) {
      const idx = ICON_STYLES.indexOf(effective.iconStyle);
      const base = idx >= 0 ? idx : 0;
      const next = ICON_STYLES[(base + dir + ICON_STYLES.length) % ICON_STYLES.length];
      onChangeConfig(updateFieldForScope(config, scope, 'iconStyle', next));
      return;
    }
    if (row === 4) {
      // Avoid Left-Arrow trap in override scope when Global defines `globalFg` (use `r` to inherit).
      const pool =
        scope !== 'global' && config.globalFg !== undefined
          ? colorPresets.filter((v) => v !== undefined)
          : colorPresets;
      const idx = pool.indexOf(effective.globalFg);
      const base = idx >= 0 ? idx : 0;
      const next = pool[(base + dir + pool.length) % pool.length];
      onChangeConfig(updateFieldForScope(config, scope, 'globalFg', next));
      return;
    }
    if (row === 5) {
      const pool =
        scope !== 'global' && config.globalBg !== undefined
          ? colorPresets.filter((v) => v !== undefined)
          : colorPresets;
      const idx = pool.indexOf(effective.globalBg);
      const base = idx >= 0 ? idx : 0;
      const next = pool[(base + dir + pool.length) % pool.length];
      onChangeConfig(updateFieldForScope(config, scope, 'globalBg', next));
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
      if (input === 'h' && (selectedRow === 4 || selectedRow === 5)) {
        setModal({ kind: 'hex', target: selectedRow === 4 ? 'fg' : 'bg' });
        return;
      }
      if (input === 'a' && (selectedRow === 4 || selectedRow === 5)) {
        setModal({ kind: 'ansi256', target: selectedRow === 4 ? 'fg' : 'bg' });
        return;
      }
      if (input === 'r') {
        if (scope !== 'global') {
          const scopeKeys = [
            'defaultSeparator',
            'defaultPadding',
            'globalBold',
            'iconStyle',
            'globalFg',
            'globalBg',
          ] as const;
          onChangeConfig(resetScopeField(config, scope, scopeKeys[selectedRow]));
        } else if (selectedRow === 4) {
          onChangeConfig(updateFieldForScope(config, scope, 'globalFg', undefined));
        } else if (selectedRow === 5) {
          onChangeConfig(updateFieldForScope(config, scope, 'globalBg', undefined));
        }
      }
    },
    { isActive: isActive && modal === null },
  );

  const scopeTitlePrefix = scopeBadge.isOverride ? `${scopeBadge.shortName} Scope` : 'Global';

  if (modal?.kind === 'ansi256') {
    const fieldKey = modal.target === 'fg' ? 'globalFg' : 'globalBg';
    const currentVal = modal.target === 'fg' ? effective.globalFg : effective.globalBg;
    return (
      <Box flexDirection="column" marginTop={tokens.sectionGap}>
        <Text bold color={TUI_COLORS.accent}>
          🎨 {scopeTitlePrefix} {modal.target === 'fg' ? 'Foreground' : 'Background'} ANSI 256
        </Text>
        <Ansi256Picker
          initialValue={currentVal}
          compact={tokens.compact}
          layout={tokens}
          isActive={isActive}
          onSelect={(color) => {
            onChangeConfig(updateFieldForScope(config, scope, fieldKey, color));
            setModal(null);
          }}
          onCancel={() => setModal(null)}
        />
      </Box>
    );
  }

  if (modal?.kind === 'hex') {
    const fieldKey = modal.target === 'fg' ? 'globalFg' : 'globalBg';
    const currentVal = modal.target === 'fg' ? effective.globalFg : effective.globalBg;
    return (
      <Box flexDirection="column" marginTop={tokens.sectionGap}>
        <HexInputModal
          title={`🎨 ${scopeTitlePrefix} ${modal.target === 'fg' ? 'Foreground' : 'Background'} Hex`}
          initialValue={currentVal?.startsWith('#') ? currentVal : ''}
          compact={tokens.compact}
          layout={tokens}
          isActive={isActive}
          onConfirm={(hex) => {
            onChangeConfig(updateFieldForScope(config, scope, fieldKey, hex));
            setModal(null);
          }}
          onCancel={() => setModal(null)}
        />
      </Box>
    );
  }

  const fgSwatch = resolveDisplaySwatchColor(effective.globalFg, theme);
  const bgSwatch = resolveDisplaySwatchColor(effective.globalBg, theme);

  const rows: Array<{ label: string; value: string; swatch?: string; on?: boolean }> = [
    {
      label: 'Default Separator',
      value: formatCycleValue(JSON.stringify(effective.defaultSeparator)),
    },
    {
      label: 'Default Padding',
      value: formatCycleValue(JSON.stringify(effective.defaultPadding)),
    },
    {
      label: 'Global Bold',
      value: effective.globalBold ? '[ON]' : '[OFF]',
      on: effective.globalBold,
    },
    {
      label: 'Icon Style',
      value: formatCycleValue(effective.iconStyle),
    },
    {
      label: 'Override Foreground',
      value: formatCycleValue(effective.globalFg ?? '(theme default)'),
      swatch: fgSwatch,
    },
    {
      label: 'Override Background',
      value: formatCycleValue(effective.globalBg ?? '(theme default)'),
      swatch: bgSwatch,
    },
  ];

  const labelTextWidth = computeColumnWidth(
    rows.map((r) => r.label),
    21,
    1,
  );
  const labelColWidth = labelTextWidth + 1;
  const valueColWidth = computeColumnWidth(
    rows.map((r) => r.value),
    20,
    0,
  );

  return (
    <Box flexDirection="column" marginTop={tokens.sectionGap}>
      <Box justifyContent="space-between" marginBottom={tokens.headerMarginBottom}>
        <Text bold color={TUI_COLORS.accent}>
          🔧 {scopeTitlePrefix} Overrides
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
              width: row.swatch ? valueColWidth : undefined,
              color: valueColor,
              bold: isSelected,
            },
            ...(row.swatch
              ? [
                  {
                    text: '■■',
                    color: row.swatch,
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
              marginTop={idx === 0 ? 0 : tokens.rowGap}
              columnGap={2}
              columns={columns}
            />
          );
        })}
      </Box>

      <KeyHintBar
        hints={
          scope !== 'global'
            ? '↑↓/jk Select · ←→/Space/Enter Change · a 256 / h Hex (FG/BG) · r Reset Field · Esc Back'
            : '↑↓/jk Select · ←→/Space/Enter Change · a 256 / h Hex (FG/BG) · r Clear Color · Esc Back'
        }
        width={width}
        compact={tokens.compact}
        layout={tokens}
      />
    </Box>
  );
}
