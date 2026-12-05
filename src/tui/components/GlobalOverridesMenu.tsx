import React, { useMemo, useState } from 'react';
import { Box, Text } from 'ink';
import {
  NUMBER_FORMAT_KINDS,
  NUMBER_STYLES,
  PADDING_SIDES,
  type GlobalNumberFormat,
  type NumberFormat,
  type NumberFormatKind,
  type NumberStyle,
  type StatuslineConfig,
} from '../../config/schema.js';
import { parseGradientSpec } from '../../render/gradient.js';
import { ICON_STYLES, getTheme, type ThemePalette } from '../../render/themes.js';
import { padRight } from '../../render/width.js';
import { useSafeInput } from '../hooks/useSafeInput.js';
import {
  getEffectiveConfigForScope,
  getScopeBadgeInfo,
  resetNestedScopeField,
  resetScopeField,
  updateFieldForScope,
  updateNumberFormatForScope,
  type ConfigScope,
} from '../state/scope-helpers.js';
import {
  TUI_COLORS,
  computeVirtualWindow,
  estimatePreviewCardRows,
  resolveLayoutTokens,
  type LayoutTokens,
} from '../style/layout.js';
import { AlignedRow, computeColumnWidth, formatCycleValue } from './AlignedRow.js';
import { Ansi256Picker, resolveDisplaySwatchColor } from './Ansi256Picker.js';
import { GradientPickerModal } from './GradientPickerModal.js';
import { GradientText } from './GradientText.js';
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
const NUMBER_STYLE_CYCLE: ReadonlyArray<NumberStyle | undefined> = [undefined, ...NUMBER_STYLES];
const NUMBER_DECIMALS_VALUES: ReadonlyArray<number> = [0, 1, 2, 3];
const NUMBER_DECIMALS_CYCLE: ReadonlyArray<number | undefined> = [
  undefined,
  ...NUMBER_DECIMALS_VALUES,
];

const NUMBER_KIND_LABELS: Record<NumberFormatKind, string> = {
  token: 'Tokens (k/M/B)',
  speed: 'Speed (tok/s)',
  percent: 'Percentages (%)',
  memory: 'Memory (GB/MB)',
  cost: 'Cost ($)',
};

const NUMBER_KIND_SHORT: Record<NumberFormatKind, string> = {
  token: 'tok',
  speed: 'spd',
  percent: 'pct',
  memory: 'mem',
  cost: 'cost',
};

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

function getUniformNumberStyle(
  fmt: GlobalNumberFormat | undefined,
): NumberStyle | 'mixed' | undefined {
  if (!fmt) {
    return undefined;
  }
  const styles: Array<NumberStyle | undefined> = [];
  let hasAnyDecimals = false;
  for (const kind of NUMBER_FORMAT_KINDS) {
    const entry = fmt[kind];
    if (entry?.style !== 'whole' && entry?.decimals !== undefined) {
      hasAnyDecimals = true;
    }
    styles.push(entry?.style);
  }
  if (hasAnyDecimals) {
    return 'mixed';
  }
  const first = styles[0];
  if (styles.every((s) => s === first)) {
    return first;
  }
  return 'mixed';
}

function formatNumberFormatSummary(fmt: GlobalNumberFormat | undefined): string {
  if (!fmt) {
    return 'default';
  }
  const uniform = getUniformNumberStyle(fmt);
  if (uniform === undefined) {
    return 'default';
  }
  if (uniform !== 'mixed') {
    return `all: ${uniform}`;
  }
  const parts: string[] = [];
  for (const kind of NUMBER_FORMAT_KINDS) {
    const entry = fmt[kind];
    if (!entry) continue;
    const labelParts: string[] = [];
    if (entry.style) labelParts.push(entry.style);
    if (entry.style !== 'whole' && entry.decimals !== undefined) {
      labelParts.push(`.${entry.decimals}`);
    }
    if (labelParts.length > 0) {
      parts.push(`${NUMBER_KIND_SHORT[kind]}:${labelParts.join('')}`);
    }
  }
  return parts.length > 0
    ? parts.slice(0, 3).join(' · ') + (parts.length > 3 ? '…' : '')
    : 'default';
}

function formatKindEntry(entry: NumberFormat | undefined): string {
  if (!entry || (entry.style === undefined && entry.decimals === undefined)) {
    return 'default (auto)';
  }
  const styleStr = entry.style ?? 'auto';
  const decStr =
    entry.style !== 'whole' && entry.decimals !== undefined ? `, ${entry.decimals} dec` : '';
  return `${styleStr}${decStr}`;
}

const ROW_COUNT = 10;

type ActiveModal =
  | null
  | { kind: 'hex' | 'ansi256'; target: 'fg' | 'bg' }
  | { kind: 'gradient' }
  | { kind: 'number-format' };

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
  const [numFmtRow, setNumFmtRow] = useState(0);
  const [modal, setModal] = useState<ActiveModal>(null);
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
      return;
    }
    if (row === 6) {
      onChangeConfig(
        updateFieldForScope(config, scope, 'minimalistMode', !(effective.minimalistMode ?? false)),
      );
      return;
    }
    if (row === 7) {
      const curSide = effective.defaultPaddingSide ?? 'both';
      const idx = PADDING_SIDES.indexOf(curSide);
      const base = idx >= 0 ? idx : 0;
      const next = PADDING_SIDES[(base + dir + PADDING_SIDES.length) % PADDING_SIDES.length];
      onChangeConfig(updateFieldForScope(config, scope, 'defaultPaddingSide', next));
      return;
    }
    if (row === 8) {
      onChangeConfig(
        updateFieldForScope(
          config,
          scope,
          'inheritSeparatorColors',
          !(effective.inheritSeparatorColors ?? false),
        ),
      );
      return;
    }
    if (row === 9) {
      const pool: ReadonlyArray<NumberStyle | undefined> =
        scope !== 'global' && config.numberFormat !== undefined
          ? NUMBER_STYLES
          : NUMBER_STYLE_CYCLE;
      const uniform = getUniformNumberStyle(effective.numberFormat);
      const curVal = uniform === 'mixed' ? undefined : uniform;
      const idx = pool.indexOf(curVal);
      const base = idx >= 0 ? idx : 0;
      const nextStyle = pool[(base + dir + pool.length) % pool.length];
      if (nextStyle === undefined) {
        onChangeConfig(updateNumberFormatForScope(config, scope, undefined));
      } else {
        const patch: GlobalNumberFormat = {};
        for (const kind of NUMBER_FORMAT_KINDS) {
          patch[kind] = { style: nextStyle };
        }
        onChangeConfig(updateNumberFormatForScope(config, scope, patch));
      }
    }
  };

  // Main GlobalOverridesMenu input listener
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
      if (key.return && selectedRow === 9) {
        setModal({ kind: 'number-format' });
        return;
      }
      if (key.rightArrow || key.return || input === ' ') {
        cycleRow(selectedRow, 1);
        return;
      }
      if (input === 'e' && selectedRow === 9) {
        setModal({ kind: 'number-format' });
        return;
      }
      if (input === 'g' && selectedRow === 4) {
        setModal({ kind: 'gradient' });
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
            'minimalistMode',
            'defaultPaddingSide',
            'inheritSeparatorColors',
            'numberFormat',
          ] as const;
          onChangeConfig(resetScopeField(config, scope, scopeKeys[selectedRow]));
        } else if (selectedRow === 4) {
          onChangeConfig(updateFieldForScope(config, scope, 'globalFg', undefined));
        } else if (selectedRow === 5) {
          onChangeConfig(updateFieldForScope(config, scope, 'globalBg', undefined));
        } else if (selectedRow === 6) {
          onChangeConfig(updateFieldForScope(config, scope, 'minimalistMode', undefined));
        } else if (selectedRow === 7) {
          onChangeConfig(updateFieldForScope(config, scope, 'defaultPaddingSide', undefined));
        } else if (selectedRow === 8) {
          onChangeConfig(updateFieldForScope(config, scope, 'inheritSeparatorColors', undefined));
        } else if (selectedRow === 9) {
          onChangeConfig(updateNumberFormatForScope(config, scope, undefined));
        }
      }
    },
    { isActive: isActive && modal === null },
  );

  // Per-kind Number Format sub-view input listener
  useSafeInput(
    (input, key) => {
      if (key.escape) {
        setModal(null);
        return;
      }
      if (key.upArrow || input === 'k') {
        setNumFmtRow((prev) => (prev > 0 ? prev - 1 : NUMBER_FORMAT_KINDS.length - 1));
        return;
      }
      if (key.downArrow || input === 'j') {
        setNumFmtRow((prev) => (prev + 1) % NUMBER_FORMAT_KINDS.length);
        return;
      }
      const kind = NUMBER_FORMAT_KINDS[numFmtRow]!;
      const currentEntry = effective.numberFormat?.[kind];

      if (key.leftArrow || key.rightArrow || key.return || input === ' ') {
        const dir = key.leftArrow ? -1 : 1;
        const pool: ReadonlyArray<NumberStyle | undefined> =
          scope !== 'global' && config.numberFormat?.[kind]?.style !== undefined
            ? NUMBER_STYLES
            : NUMBER_STYLE_CYCLE;
        const idx = pool.indexOf(currentEntry?.style);
        const base = idx >= 0 ? idx : 0;
        const nextStyle = pool[(base + dir + pool.length) % pool.length];
        const nextEntry: NumberFormat = {
          ...(currentEntry ?? {}),
          style: nextStyle,
        };
        if (nextStyle === 'whole') {
          delete nextEntry.decimals;
        }
        onChangeConfig(updateNumberFormatForScope(config, scope, { [kind]: nextEntry }));
        return;
      }

      if (input === 'd') {
        if (currentEntry?.style === 'whole') {
          return;
        }
        // Avoid cycling through `undefined` in override scope when Global defines `decimals` (use `r` to reset).
        const pool: ReadonlyArray<number | undefined> =
          scope !== 'global' && config.numberFormat?.[kind]?.decimals !== undefined
            ? NUMBER_DECIMALS_VALUES
            : NUMBER_DECIMALS_CYCLE;
        const idx = pool.indexOf(currentEntry?.decimals);
        const base = idx >= 0 ? idx : 0;
        const nextDec = pool[(base + 1) % pool.length];
        const nextEntry: NumberFormat = {
          ...(currentEntry ?? {}),
          decimals: nextDec,
        };
        onChangeConfig(updateNumberFormatForScope(config, scope, { [kind]: nextEntry }));
        return;
      }

      if (input === 'r') {
        if (scope !== 'global') {
          onChangeConfig(resetNestedScopeField(config, scope, 'numberFormat', kind));
        } else {
          onChangeConfig(updateNumberFormatForScope(config, scope, { [kind]: undefined }));
        }
      }
    },
    { isActive: isActive && modal?.kind === 'number-format' },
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

  if (modal?.kind === 'gradient') {
    return (
      <Box flexDirection="column" marginTop={tokens.sectionGap}>
        <GradientPickerModal
          title={`🌈 ${scopeTitlePrefix} Foreground Gradient`}
          initialValue={effective.globalFg}
          width={width}
          compact={tokens.compact}
          layout={tokens}
          isActive={isActive}
          onSelect={(spec) => {
            onChangeConfig(updateFieldForScope(config, scope, 'globalFg', spec));
            setModal(null);
          }}
          onCancel={() => setModal(null)}
        />
      </Box>
    );
  }

  if (modal?.kind === 'number-format') {
    const nfLabelTextWidth = computeColumnWidth(
      NUMBER_FORMAT_KINDS.map((k) => NUMBER_KIND_LABELS[k]),
      18,
      1,
    );
    const nfLabelColWidth = nfLabelTextWidth + 1;

    return (
      <Box flexDirection="column" marginTop={tokens.sectionGap}>
        <Box justifyContent="space-between" marginBottom={tokens.headerMarginBottom}>
          <Text bold color={TUI_COLORS.accent}>
            🔢 {scopeTitlePrefix} Number Formatting (Per-Kind)
          </Text>
          <Text
            color={scopeBadge.isOverride ? TUI_COLORS.scopeOverride : TUI_COLORS.scopeGlobal}
            bold
          >
            [{scopeBadge.emoji} {scopeBadge.label}]
          </Text>
        </Box>

        <Box flexDirection="column">
          {NUMBER_FORMAT_KINDS.map((kind, idx) => {
            const isSelected = idx === numFmtRow;
            const entry = effective.numberFormat?.[kind];
            return (
              <AlignedRow
                key={kind}
                prefix={isSelected ? '❯ ' : '  '}
                prefixColor={isSelected ? TUI_COLORS.selected : undefined}
                prefixBold={isSelected}
                marginTop={idx === 0 ? 0 : tokens.rowGap}
                columnGap={2}
                columns={[
                  {
                    text: `${padRight(NUMBER_KIND_LABELS[kind], nfLabelTextWidth)}:`,
                    width: nfLabelColWidth,
                    color: isSelected ? TUI_COLORS.selected : undefined,
                    bold: isSelected,
                  },
                  {
                    text: formatCycleValue(formatKindEntry(entry)),
                    color: isSelected ? TUI_COLORS.selected : undefined,
                    bold: isSelected,
                  },
                ]}
              />
            );
          })}
        </Box>

        <KeyHintBar
          hints="↑↓/jk Kind · ←→/Space Style (precise/compact/whole) · d Decimals · r Reset · Esc Done"
          width={width}
          compact={tokens.compact}
          layout={tokens}
        />
      </Box>
    );
  }

  const fgGradientStops = effective.globalFg ? parseGradientSpec(effective.globalFg) : null;
  const fgSwatch = fgGradientStops
    ? undefined
    : resolveDisplaySwatchColor(effective.globalFg, theme);
  const bgSwatch = resolveDisplaySwatchColor(effective.globalBg, theme);
  const minimalistOn = effective.minimalistMode ?? false;
  const inheritSepOn = effective.inheritSeparatorColors ?? false;
  const paddingSide = effective.defaultPaddingSide ?? 'both';

  const rows: Array<{
    label: string;
    value: string;
    swatch?: string;
    gradientStops?: readonly string[];
    hint?: string;
    on?: boolean;
  }> = [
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
      gradientStops: fgGradientStops ?? undefined,
    },
    {
      label: 'Override Background',
      value: formatCycleValue(effective.globalBg ?? '(theme default)'),
      swatch: bgSwatch,
    },
    {
      label: 'Minimalist Mode',
      value: minimalistOn ? '[ON]' : '[OFF]',
      on: minimalistOn,
    },
    {
      label: 'Padding Side',
      value: formatCycleValue(paddingSide),
    },
    {
      label: 'Inherit Sep Colors',
      value: inheritSepOn ? '[ON]' : '[OFF]',
      on: inheritSepOn,
    },
    {
      label: 'Number Format',
      value: formatCycleValue(formatNumberFormatSummary(effective.numberFormat)),
      hint: '(←→ preset · Enter per-kind)',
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

  // Adaptive rowGap + virtual scroll to stay safe on 24-row terminals while displaying all 10 rows at >= 30 rows.
  const previewCardRows = estimatePreviewCardRows(tokens);
  const chromeRows =
    2 * tokens.pagePaddingY +
    previewCardRows +
    tokens.sectionGap +
    (1 + tokens.headerMarginBottom) +
    (2 + tokens.sectionGap);
  const availRows = Math.max(4, tokens.terminalRows - chromeRows);
  const heightWithGap = rows.length + Math.max(0, rows.length - 1) * tokens.rowGap;
  const effectiveRowGap = tokens.rowGap > 0 && heightWithGap <= availRows ? tokens.rowGap : 0;

  let startRowIdx = 0;
  let visibleRows = rows;
  let aboveCount = 0;
  let belowCount = 0;
  if (effectiveRowGap === 0 && rows.length > availRows) {
    const win = computeVirtualWindow(rows.length, selectedRow, Math.max(4, availRows - 2));
    startRowIdx = win.startIdx;
    visibleRows = rows.slice(win.startIdx, win.endIdx);
    aboveCount = win.aboveCount;
    belowCount = win.belowCount;
  }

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
        {aboveCount > 0 ? <Text color={TUI_COLORS.muted}> ▲ {aboveCount} more above</Text> : null}

        {visibleRows.map((row, offset) => {
          const idx = startRowIdx + offset;
          const isSelected = idx === selectedRow;
          const valueColor =
            row.on !== undefined
              ? row.on
                ? TUI_COLORS.success
                : TUI_COLORS.muted
              : isSelected
                ? TUI_COLORS.selected
                : undefined;

          const hasAccessory = Boolean(
            row.swatch || row.gradientStops || (row.hint && !tokens.compact),
          );
          const columns = [
            {
              text: `${padRight(row.label, labelTextWidth)}:`,
              width: labelColWidth,
              color: isSelected ? TUI_COLORS.selected : undefined,
              bold: isSelected,
            },
            {
              text: row.value,
              width: hasAccessory ? valueColWidth : undefined,
              color: valueColor,
              bold: isSelected,
            },
            ...(row.gradientStops
              ? [
                  {
                    node: <GradientText text="■■" palette={row.gradientStops} />,
                    contentWidth: 2,
                    width: 2,
                  },
                ]
              : row.swatch
                ? [
                    {
                      text: '■■',
                      color: row.swatch,
                    },
                  ]
                : row.hint && !tokens.compact
                  ? [
                      {
                        text: row.hint,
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
              marginTop={offset === 0 ? 0 : effectiveRowGap}
              columnGap={2}
              columns={columns}
            />
          );
        })}

        {belowCount > 0 ? <Text color={TUI_COLORS.muted}> ▼ {belowCount} more below</Text> : null}
      </Box>

      <KeyHintBar
        hints={
          scope !== 'global'
            ? '↑↓/jk Select · ←→/Space Change · g Grad (FG) · a 256 / h Hex · r Reset Field · Esc Back'
            : '↑↓/jk Select · ←→/Space Change · g Grad (FG) · a 256 / h Hex · r Clear · Esc Back'
        }
        width={width}
        compact={tokens.compact}
        layout={tokens}
      />
    </Box>
  );
}
