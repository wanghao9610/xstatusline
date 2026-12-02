import React, { useState } from 'react';
import { Box, Text } from 'ink';
import {
  COLOR_LEVELS,
  FLEX_MODES,
  TRUNCATE_MODES,
  type StatuslineConfig,
} from '../../config/schema.js';
import { padRight } from '../../render/width.js';
import { useSafeInput } from '../hooks/useSafeInput.js';
import {
  getEffectiveConfigForScope,
  getScopeBadgeInfo,
  resetNestedScopeField,
  resetScopeField,
  updateCodexOptionsForScope,
  updateFieldForScope,
  type ConfigScope,
} from '../state/scope-helpers.js';
import { TUI_COLORS, resolveLayoutTokens, type LayoutTokens } from '../style/layout.js';
import { AlignedRow, computeColumnWidth, formatCycleValue } from './AlignedRow.js';
import { KeyHintBar } from './KeyHintBar.js';

export interface TerminalOptionsMenuProps {
  config: StatuslineConfig;
  scope: ConfigScope;
  width?: number;
  compact?: boolean;
  layout?: LayoutTokens;
  isActive?: boolean;
  onChangeConfig: (next: StatuslineConfig) => void;
  onBack: () => void;
}

const MAX_LINE_OPTIONS: Array<number | undefined> = [undefined, 1, 2, 3, 4, 5];
const CODEX_MODES: Array<'mcp' | 'legacy'> = ['mcp', 'legacy'];
const CODEX_MAX_ITEMS_OPTIONS: Array<number | undefined> = [undefined, 3, 4, 5, 6, 8, 10, 12];
const ROW_COUNT = 7;

export function TerminalOptionsMenu({
  config,
  scope,
  width = 76,
  compact = false,
  layout,
  isActive = true,
  onChangeConfig,
  onBack,
}: TerminalOptionsMenuProps): React.ReactElement {
  const [selectedRow, setSelectedRow] = useState(0);
  const tokens = resolveLayoutTokens(layout, width, compact);
  const effective = getEffectiveConfigForScope(config, scope);
  const scopeBadge = getScopeBadgeInfo(scope);

  const cycleRow = (row: number, dir: 1 | -1) => {
    if (row === 0) {
      const idx = COLOR_LEVELS.indexOf(effective.colorLevel);
      const base = idx >= 0 ? idx : 0;
      const next = COLOR_LEVELS[(base + dir + COLOR_LEVELS.length) % COLOR_LEVELS.length];
      onChangeConfig(updateFieldForScope(config, scope, 'colorLevel', next));
      return;
    }
    if (row === 1) {
      const idx = FLEX_MODES.indexOf(effective.flexMode);
      const base = idx >= 0 ? idx : 0;
      const next = FLEX_MODES[(base + dir + FLEX_MODES.length) % FLEX_MODES.length];
      onChangeConfig(updateFieldForScope(config, scope, 'flexMode', next));
      return;
    }
    if (row === 2) {
      const idx = TRUNCATE_MODES.indexOf(effective.truncateMode);
      const base = idx >= 0 ? idx : 0;
      const next = TRUNCATE_MODES[(base + dir + TRUNCATE_MODES.length) % TRUNCATE_MODES.length];
      onChangeConfig(updateFieldForScope(config, scope, 'truncateMode', next));
      return;
    }
    if (row === 3) {
      // In override scope, pruning `undefined` falls back to Global's `maxLines`, which would
      // trap Left-Arrow cycling whenever Global defines a numeric `maxLines`. Skip `undefined`
      // in that case (use `r` to explicitly reset to Global).
      const pool =
        scope !== 'global' && config.maxLines !== undefined
          ? MAX_LINE_OPTIONS.filter((v) => v !== undefined)
          : MAX_LINE_OPTIONS;
      const idx = pool.indexOf(effective.maxLines);
      const baseIdx = idx >= 0 ? idx : 0;
      const next = pool[(baseIdx + dir + pool.length) % pool.length];
      onChangeConfig(updateFieldForScope(config, scope, 'maxLines', next));
      return;
    }
    if (row === 4) {
      const curMode = effective.codex?.mode ?? 'mcp';
      const idx = CODEX_MODES.indexOf(curMode);
      const base = idx >= 0 ? idx : 0;
      const next = CODEX_MODES[(base + dir + CODEX_MODES.length) % CODEX_MODES.length];
      onChangeConfig(updateCodexOptionsForScope(config, scope, { mode: next }));
      return;
    }
    if (row === 5) {
      const pool =
        scope !== 'global' && config.codex?.maxItems !== undefined
          ? CODEX_MAX_ITEMS_OPTIONS.filter((v) => v !== undefined)
          : CODEX_MAX_ITEMS_OPTIONS;
      const idx = pool.indexOf(effective.codex?.maxItems);
      const baseIdx = idx >= 0 ? idx : 0;
      const next = pool[(baseIdx + dir + pool.length) % pool.length];
      onChangeConfig(updateCodexOptionsForScope(config, scope, { maxItems: next }));
      return;
    }
    if (row === 6) {
      onChangeConfig(
        updateCodexOptionsForScope(config, scope, {
          compact: !(effective.codex?.compact ?? false),
        }),
      );
    }
  };

  const resetSelectedOverride = (row: number) => {
    if (scope === 'global') return;
    if (row === 0) onChangeConfig(resetScopeField(config, scope, 'colorLevel'));
    else if (row === 1) onChangeConfig(resetScopeField(config, scope, 'flexMode'));
    else if (row === 2) onChangeConfig(resetScopeField(config, scope, 'truncateMode'));
    else if (row === 3) onChangeConfig(resetScopeField(config, scope, 'maxLines'));
    else if (row === 4) onChangeConfig(resetNestedScopeField(config, scope, 'codex', 'mode'));
    else if (row === 5) onChangeConfig(resetNestedScopeField(config, scope, 'codex', 'maxItems'));
    else if (row === 6) onChangeConfig(resetNestedScopeField(config, scope, 'codex', 'compact'));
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

  const codexCompact = effective.codex?.compact ?? false;
  const codexMaxItems = effective.codex?.maxItems;
  const rows: Array<{ label: string; value: string; hint?: string; on?: boolean }> = [
    {
      label: 'Color Depth',
      value: formatCycleValue(effective.colorLevel),
      hint: '(truecolor · 256 · 16 · none)',
    },
    {
      label: 'Flex Width Mode',
      value: formatCycleValue(effective.flexMode),
      hint: '(full · full-minus-40 · full-until-compact)',
    },
    {
      label: 'Narrow Truncation',
      value: formatCycleValue(effective.truncateMode),
      hint: '(smart · ellipsis · drop · none)',
    },
    {
      label: 'Max Visible Lines',
      value: formatCycleValue(effective.maxLines ? `${effective.maxLines} line(s)` : 'unlimited'),
    },
    {
      label: 'Codex Render Mode',
      value: formatCycleValue(
        (effective.codex?.mode ?? 'mcp') === 'mcp' ? 'MCP UI Tree' : 'Legacy [tui].status_line',
      ),
    },
    {
      label: 'Codex Max Items',
      value: formatCycleValue(codexMaxItems ? `${codexMaxItems} items` : 'unlimited'),
    },
    {
      label: 'Codex Compact Mode',
      value: codexCompact ? '[ON]' : '[OFF]',
      on: codexCompact,
    },
  ];

  const labelTextWidth = computeColumnWidth(
    rows.map((r) => r.label),
    20,
    1,
  );
  const labelColWidth = labelTextWidth + 1;
  const valueColWidth = computeColumnWidth(
    rows.filter((r) => Boolean(r.hint)).map((r) => r.value),
    22,
    0,
  );
  const hintMaxWidth = Math.max(16, width - 2 - labelColWidth - 2 - valueColWidth - 2);

  return (
    <Box flexDirection="column" marginTop={tokens.sectionGap}>
      <Box justifyContent="space-between" marginBottom={tokens.headerMarginBottom}>
        <Text bold color={TUI_COLORS.accent}>
          💻 Terminal Options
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
