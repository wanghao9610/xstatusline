import React, { useState } from 'react';
import { Box, Text } from 'ink';
import {
  COLOR_LEVELS,
  FLEX_MODES,
  TRUNCATE_MODES,
  UPDATE_CHANNELS,
  UPDATE_MODES,
  resolveUpdateSettings,
  type StatuslineConfig,
  type UpdateSettings,
} from '../../config/schema.js';
import { padRight } from '../../render/width.js';
import { useSafeInput } from '../hooks/useSafeInput.js';
import {
  getEffectiveConfigForScope,
  getScopeBadgeInfo,
  resetNestedScopeField,
  resetScopeField,
  updateCacheSettingsForScope,
  updateCodexOptionsForScope,
  updateFieldForScope,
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
import { KeyHintBar } from './KeyHintBar.js';

export interface TerminalOptionsMenuProps {
  config: StatuslineConfig;
  scope: ConfigScope;
  width?: number;
  compact?: boolean;
  layout?: LayoutTokens;
  isActive?: boolean;
  onChangeConfig: (next: StatuslineConfig) => void;
  onOpenUpdate?: () => void;
  onBack: () => void;
}

const MAX_LINE_OPTIONS: Array<number | undefined> = [undefined, 1, 2, 3, 4, 5];
const CODEX_MODES: Array<'mcp' | 'legacy'> = ['mcp', 'legacy'];
const CODEX_MAX_ITEMS_OPTIONS: Array<number | undefined> = [undefined, 3, 4, 5, 6, 8, 10, 12];
const GIT_CACHE_TTL_OPTIONS: readonly number[] = [0, 2, 5, 15, 30, 60];
const CUSTOM_CMD_CACHE_TTL_OPTIONS: readonly number[] = [0, 5, 15, 30, 60];
const WIDTH_CACHE_TTL_OPTIONS: readonly number[] = [0, 5, 15, 60, 300];
const UPDATE_INTERVAL_OPTIONS: readonly number[] = [6, 12, 24, 72, 168];
const OVERRIDE_ROW_COUNT = 10;
const GLOBAL_ROW_COUNT = 13;

function formatGitTtl(seconds: number | undefined): string {
  if (seconds === undefined) {
    return '2s (default)';
  }
  return seconds === 0 ? '0 (mtime)' : `${seconds}s`;
}

function formatSecondsTtl(seconds: number | undefined): string {
  return `${seconds ?? 0}s`;
}

export function TerminalOptionsMenu({
  config,
  scope,
  width = 76,
  compact = false,
  layout,
  isActive = true,
  onChangeConfig,
  onOpenUpdate,
  onBack,
}: TerminalOptionsMenuProps): React.ReactElement {
  const [selectedRow, setSelectedRow] = useState(0);
  const tokens = resolveLayoutTokens(layout, width, compact);
  const effective = getEffectiveConfigForScope(config, scope);
  const scopeBadge = getScopeBadgeInfo(scope);
  const rowCount = scope === 'global' ? GLOBAL_ROW_COUNT : OVERRIDE_ROW_COUNT;
  const updateSettings = resolveUpdateSettings(config.update);

  const patchGlobalUpdate = (patch: Partial<UpdateSettings>) => {
    const next: UpdateSettings = {
      ...config.update,
      ...patch,
    };
    const cleaned: UpdateSettings = {};
    if (next.mode !== undefined) cleaned.mode = next.mode;
    if (next.checkIntervalHours !== undefined) cleaned.checkIntervalHours = next.checkIntervalHours;
    if (next.channel !== undefined) cleaned.channel = next.channel;
    onChangeConfig({
      ...config,
      update: Object.keys(cleaned).length > 0 ? cleaned : undefined,
    });
  };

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
      return;
    }
    if (row === 7) {
      const cur = effective.cache?.gitTtlSeconds ?? 2;
      const idx = GIT_CACHE_TTL_OPTIONS.indexOf(cur);
      const base = idx >= 0 ? idx : 1;
      const next =
        GIT_CACHE_TTL_OPTIONS[
          (base + dir + GIT_CACHE_TTL_OPTIONS.length) % GIT_CACHE_TTL_OPTIONS.length
        ];
      onChangeConfig(updateCacheSettingsForScope(config, scope, { gitTtlSeconds: next }));
      return;
    }
    if (row === 8) {
      const cur = effective.cache?.customCommandTtlSeconds ?? 0;
      const idx = CUSTOM_CMD_CACHE_TTL_OPTIONS.indexOf(cur);
      const base = idx >= 0 ? idx : 0;
      const next =
        CUSTOM_CMD_CACHE_TTL_OPTIONS[
          (base + dir + CUSTOM_CMD_CACHE_TTL_OPTIONS.length) % CUSTOM_CMD_CACHE_TTL_OPTIONS.length
        ];
      onChangeConfig(updateCacheSettingsForScope(config, scope, { customCommandTtlSeconds: next }));
      return;
    }
    if (row === 9) {
      const cur = effective.cache?.terminalWidthTtlSeconds ?? 0;
      const idx = WIDTH_CACHE_TTL_OPTIONS.indexOf(cur);
      const base = idx >= 0 ? idx : 0;
      const next =
        WIDTH_CACHE_TTL_OPTIONS[
          (base + dir + WIDTH_CACHE_TTL_OPTIONS.length) % WIDTH_CACHE_TTL_OPTIONS.length
        ];
      onChangeConfig(updateCacheSettingsForScope(config, scope, { terminalWidthTtlSeconds: next }));
      return;
    }
    if (scope === 'global' && row === 10) {
      const idx = UPDATE_MODES.indexOf(updateSettings.mode);
      const base = idx >= 0 ? idx : 0;
      const next = UPDATE_MODES[(base + dir + UPDATE_MODES.length) % UPDATE_MODES.length]!;
      patchGlobalUpdate({ mode: next });
      return;
    }
    if (scope === 'global' && row === 11) {
      const idx = UPDATE_INTERVAL_OPTIONS.indexOf(updateSettings.checkIntervalHours);
      const base = idx >= 0 ? idx : 0;
      const next =
        UPDATE_INTERVAL_OPTIONS[
          (base + dir + UPDATE_INTERVAL_OPTIONS.length) % UPDATE_INTERVAL_OPTIONS.length
        ]!;
      patchGlobalUpdate({ checkIntervalHours: next });
      return;
    }
    if (scope === 'global' && row === 12) {
      const idx = UPDATE_CHANNELS.indexOf(updateSettings.channel);
      const base = idx >= 0 ? idx : 0;
      const next = UPDATE_CHANNELS[(base + dir + UPDATE_CHANNELS.length) % UPDATE_CHANNELS.length]!;
      patchGlobalUpdate({ channel: next });
    }
  };

  const resetSelectedField = (row: number) => {
    if (scope === 'global') {
      if (row === 7) {
        onChangeConfig(updateCacheSettingsForScope(config, 'global', { gitTtlSeconds: undefined }));
      } else if (row === 8) {
        onChangeConfig(
          updateCacheSettingsForScope(config, 'global', { customCommandTtlSeconds: undefined }),
        );
      } else if (row === 9) {
        onChangeConfig(
          updateCacheSettingsForScope(config, 'global', { terminalWidthTtlSeconds: undefined }),
        );
      } else if (row === 10) {
        patchGlobalUpdate({ mode: undefined });
      } else if (row === 11) {
        patchGlobalUpdate({ checkIntervalHours: undefined });
      } else if (row === 12) {
        patchGlobalUpdate({ channel: undefined });
      }
      return;
    }
    if (row === 0) onChangeConfig(resetScopeField(config, scope, 'colorLevel'));
    else if (row === 1) onChangeConfig(resetScopeField(config, scope, 'flexMode'));
    else if (row === 2) onChangeConfig(resetScopeField(config, scope, 'truncateMode'));
    else if (row === 3) onChangeConfig(resetScopeField(config, scope, 'maxLines'));
    else if (row === 4) onChangeConfig(resetNestedScopeField(config, scope, 'codex', 'mode'));
    else if (row === 5) onChangeConfig(resetNestedScopeField(config, scope, 'codex', 'maxItems'));
    else if (row === 6) onChangeConfig(resetNestedScopeField(config, scope, 'codex', 'compact'));
    else if (row === 7)
      onChangeConfig(resetNestedScopeField(config, scope, 'cache', 'gitTtlSeconds'));
    else if (row === 8)
      onChangeConfig(resetNestedScopeField(config, scope, 'cache', 'customCommandTtlSeconds'));
    else if (row === 9)
      onChangeConfig(resetNestedScopeField(config, scope, 'cache', 'terminalWidthTtlSeconds'));
  };

  useSafeInput(
    (input, key) => {
      if (key.escape) {
        onBack();
        return;
      }
      if (key.upArrow || input === 'k') {
        setSelectedRow((prev) => (prev > 0 ? prev - 1 : rowCount - 1));
        return;
      }
      if (key.downArrow || input === 'j') {
        setSelectedRow((prev) => (prev + 1) % rowCount);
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
      if (input === 'u' && onOpenUpdate) {
        onOpenUpdate();
        return;
      }
      if (input === 'r') {
        resetSelectedField(selectedRow);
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
    {
      label: 'Git Cache TTL',
      value: formatCycleValue(formatGitTtl(effective.cache?.gitTtlSeconds)),
      hint: '(0 mtime · 2s · 5s · 15s · 30s · 60s)',
    },
    {
      label: 'Custom Cmd Cache TTL',
      value: formatCycleValue(formatSecondsTtl(effective.cache?.customCommandTtlSeconds)),
      hint: '(0s · 5s · 15s · 30s · 60s)',
    },
    {
      label: 'Width Cache TTL',
      value: formatCycleValue(formatSecondsTtl(effective.cache?.terminalWidthTtlSeconds)),
      hint: '(0s · 5s · 15s · 60s · 300s)',
    },
    ...(scope === 'global'
      ? [
          {
            label: 'Auto-Update Mode',
            value: formatCycleValue(updateSettings.mode),
            hint: '(notify · auto · off)',
          },
          {
            label: 'Update Check Interval',
            value: formatCycleValue(`${updateSettings.checkIntervalHours}h`),
            hint: '(6h · 12h · 24h · 72h · 168h)',
          },
          {
            label: 'Update Channel',
            value: formatCycleValue(updateSettings.channel),
            hint: '(latest · beta · next)',
          },
        ]
      : []),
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

  // Adaptive rowGap + virtual scroll for 24-row terminals while displaying all 13 rows on >= 30 rows.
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
            ? '↑↓/jk Select · ←→/Space/Enter Change · r Reset Field · Esc Back'
            : onOpenUpdate
              ? '↑↓/jk Select · ←→/Space Change · u Update Manager · r Reset · Esc Back'
              : '↑↓/jk Select · ←→/Space/Enter Change · r Reset TTL · Esc Back'
        }
        width={width}
        compact={tokens.compact}
        layout={tokens}
      />
    </Box>
  );
}
