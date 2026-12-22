import React, { useMemo, useState } from 'react';
import { Box, Text } from 'ink';
import type { WidgetConfig } from '../../config/schema.js';
import type { WidgetCategory } from '../../core/types.js';
import { listWidgetDefinitions } from '../../widgets/registry.js';
import {
  isBackspaceKey,
  isPrintableInput,
  removeLastGrapheme,
  useAcquireInputLock,
  useSafeInput,
} from '../hooks/useSafeInput.js';
import {
  TUI_COLORS,
  computeVirtualWindow,
  estimatePreviewCardRows,
  makeDivider,
  resolveLayoutTokens,
  type LayoutTokens,
} from '../style/layout.js';
import { AlignedRow, formatIconLabel, renderCompatSpans } from './AlignedRow.js';
import { KeyHintBar } from './KeyHintBar.js';

export interface WidgetPickerProps {
  lineNumber: number;
  nextWidgetId: string;
  maxVisible?: number;
  width?: number;
  compact?: boolean;
  layout?: LayoutTokens;
  isActive?: boolean;
  onSelect: (widget: WidgetConfig) => void;
  onCancel: () => void;
}

type PickerTab = 'all' | WidgetCategory;

const PICKER_TABS: Array<{ id: PickerTab; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'harness', label: '🤖 Harness' },
  { id: 'context', label: '📊 Context' },
  { id: 'cost-quota', label: '💰 Cost/Quota' },
  { id: 'workspace-git', label: '📁 Workspace/Git' },
  { id: 'layout-custom', label: '🧩 Custom' },
];

const WIDGET_COL_WIDTH = 22;
const COMPAT_COL_WIDTH = 19; // "[CC AGY GK CDX PI]*"

export function WidgetPicker({
  lineNumber,
  nextWidgetId,
  maxVisible,
  width = 76,
  compact = false,
  layout,
  isActive = true,
  onSelect,
  onCancel,
}: WidgetPickerProps): React.ReactElement {
  const [tabIndex, setTabIndex] = useState(0);
  const [filter, setFilter] = useState('');
  const [selectedIndex, setSelectedIndex] = useState(0);

  const tokens = resolveLayoutTokens(layout, width, compact);
  const effectiveMaxVisible = maxVisible ?? tokens.listMaxVisible;

  useAcquireInputLock(isActive);

  const allDefs = useMemo(() => listWidgetDefinitions(), []);
  const activeTab = PICKER_TABS[tabIndex].id;

  const filteredDefs = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return allDefs.filter((def) => {
      if (activeTab !== 'all' && def.category !== activeTab) {
        return false;
      }
      if (!q) {
        return true;
      }
      return (
        def.type.toLowerCase().includes(q) ||
        def.name.toLowerCase().includes(q) ||
        def.description.toLowerCase().includes(q)
      );
    });
  }, [allDefs, activeTab, filter]);

  const safeSelected =
    filteredDefs.length === 0 ? 0 : Math.min(selectedIndex, filteredDefs.length - 1);

  useSafeInput(
    (input, key) => {
      if (key.escape) {
        onCancel();
        return;
      }
      if (key.tab) {
        const dir = key.shift ? -1 : 1;
        setTabIndex((prev) => (prev + dir + PICKER_TABS.length) % PICKER_TABS.length);
        setSelectedIndex(0);
        return;
      }
      if (key.upArrow) {
        if (filteredDefs.length > 0) {
          setSelectedIndex((prev) => (prev > 0 ? prev - 1 : filteredDefs.length - 1));
        }
        return;
      }
      if (key.downArrow) {
        if (filteredDefs.length > 0) {
          setSelectedIndex((prev) => (prev + 1) % filteredDefs.length);
        }
        return;
      }
      if (key.return) {
        const chosen = filteredDefs[safeSelected];
        if (chosen) {
          onSelect({
            ...(chosen.defaultOptions ?? {}),
            id: nextWidgetId,
            type: chosen.type,
          });
        }
        return;
      }
      if (isBackspaceKey(input, key)) {
        setFilter((prev) => removeLastGrapheme(prev));
        setSelectedIndex(0);
        return;
      }
      if (isPrintableInput(input, key)) {
        setFilter((prev) => prev + input);
        setSelectedIndex(0);
      }
    },
    { isActive, allowWhenLocked: true },
  );

  // Virtual scroll window sized to fit under StatusLinePreview without clipping
  const previewCardRows = estimatePreviewCardRows(tokens);
  const tabRows = width < 46 ? 3 : width < 86 ? 2 : 1;
  const pickerChromeRows =
    2 * tokens.pagePaddingY +
    previewCardRows +
    tokens.sectionGap +
    (1 + tokens.headerMarginBottom) + // title row
    (tabRows + tokens.sectionGap) + // category tabs (accounts for narrow-terminal wrap)
    2 + // table header + divider
    2 + // up to both ▲/▼ scroll indicators
    (tokens.compact ? 0 : 1 + tokens.sectionGap) + // enricher legend
    (2 + tokens.sectionGap); // KeyHintBar
  const pickerAvailRows = Math.max(3, tokens.terminalRows - pickerChromeRows);
  const pickerRowBudget =
    tokens.rowGap > 0
      ? Math.floor((pickerAvailRows + tokens.rowGap) / (1 + tokens.rowGap))
      : pickerAvailRows;
  const windowSize = Math.max(3, Math.min(effectiveMaxVisible, pickerRowBudget));
  const { startIdx, endIdx, aboveCount, belowCount } = computeVirtualWindow(
    filteredDefs.length,
    safeSelected,
    windowSize,
  );
  const visibleItems = filteredDefs.slice(startIdx, endIdx);

  // Prefix(2) + Widget(22) + gap(2) + Description(descWidth) + gap(2) + Compat(16)
  const descWidth = Math.max(16, width - 2 - WIDGET_COL_WIDTH - 2 - 2 - COMPAT_COL_WIDTH);

  return (
    <Box flexDirection="column" marginTop={tokens.sectionGap}>
      <Box justifyContent="space-between" marginBottom={tokens.headerMarginBottom}>
        <Text bold color={TUI_COLORS.accent}>
          ➕ Add Widget to Line {lineNumber}
        </Text>
        <Text>
          🔎 Filter:{' '}
          <Text color={TUI_COLORS.selected} bold>
            {filter || ''}_
          </Text>
        </Text>
      </Box>

      <Box flexDirection="row" flexWrap="wrap" gap={1} marginBottom={tokens.sectionGap}>
        {PICKER_TABS.map((tab, idx) => {
          const isCurrent = idx === tabIndex;
          return (
            <Text
              key={tab.id}
              bold={isCurrent}
              color={isCurrent ? 'black' : TUI_COLORS.muted}
              backgroundColor={isCurrent ? TUI_COLORS.selected : undefined}
            >
              {isCurrent ? ` ${tab.label}* ` : ` ${tab.label} `}
            </Text>
          );
        })}
      </Box>

      <Box flexDirection="column">
        <AlignedRow
          prefix="  "
          columns={[
            { text: 'Widget', width: WIDGET_COL_WIDTH, gap: 2, color: TUI_COLORS.muted },
            { text: 'Description', width: descWidth, gap: 2, color: TUI_COLORS.muted },
            { text: 'Compat', width: COMPAT_COL_WIDTH, color: TUI_COLORS.muted },
          ]}
        />
        <Text color={TUI_COLORS.border}>{makeDivider(width)}</Text>

        {aboveCount > 0 ? <Text color={TUI_COLORS.muted}> ▲ {aboveCount} more above</Text> : null}

        {visibleItems.length === 0 ? (
          <Text color={TUI_COLORS.warn}> No widgets match &quot;{filter}&quot;.</Text>
        ) : (
          visibleItems.map((def, offset) => {
            const actualIndex = startIdx + offset;
            const isSelected = actualIndex === safeSelected;

            return (
              <AlignedRow
                key={def.type}
                prefix={isSelected ? '❯ ' : '  '}
                prefixColor={isSelected ? TUI_COLORS.selected : undefined}
                prefixBold={isSelected}
                marginTop={offset === 0 ? 0 : tokens.rowGap}
                columns={[
                  {
                    text: formatIconLabel(def.icon, def.type),
                    width: WIDGET_COL_WIDTH,
                    gap: 2,
                    color: isSelected ? TUI_COLORS.selected : undefined,
                    bold: isSelected,
                  },
                  {
                    text: def.description,
                    width: descWidth,
                    gap: 2,
                    color: isSelected ? undefined : TUI_COLORS.muted,
                  },
                  {
                    node: renderCompatSpans(def, { showEnrichedMarker: true }),
                    contentWidth: COMPAT_COL_WIDTH,
                    width: COMPAT_COL_WIDTH,
                  },
                ]}
              />
            );
          })
        )}

        {belowCount > 0 ? <Text color={TUI_COLORS.muted}> ▼ {belowCount} more below</Text> : null}
      </Box>

      {!tokens.compact ? (
        <Box marginTop={tokens.sectionGap}>
          <Text color={TUI_COLORS.muted} wrap="truncate-end">
            * Enriched fallback (Git/transcript/PR/usage enrichers or MCP delta) when omitted by
            harness
          </Text>
        </Box>
      ) : null}

      <KeyHintBar
        hints="Type to filter · Tab/Shift+Tab Category · ↑↓ Select · Enter Insert · Esc Cancel"
        width={width}
        compact={tokens.compact}
        layout={tokens}
      />
    </Box>
  );
}
