import React, { useState } from 'react';
import { Box, Text } from 'ink';
import type { StatuslineConfig } from '../../config/schema.js';
import { WIDGET_REGISTRY } from '../../widgets/registry.js';
import { useSafeInput } from '../hooks/useSafeInput.js';
import {
  createNextWidgetId,
  getEditableLinesForScope,
  getScopeBadgeInfo,
  updateLinesForScope,
  type ConfigScope,
} from '../state/scope-helpers.js';
import {
  TUI_COLORS,
  computeVirtualWindow,
  resolveLayoutTokens,
  type LayoutTokens,
} from '../style/layout.js';
import { AlignedRow, normalizeTuiIcon } from './AlignedRow.js';
import { ConfirmModal } from './ConfirmModal.js';
import { KeyHintBar } from './KeyHintBar.js';

export interface LineSelectorProps {
  config: StatuslineConfig;
  scope: ConfigScope;
  maxVisible?: number;
  width?: number;
  compact?: boolean;
  layout?: LayoutTokens;
  isActive?: boolean;
  onChangeConfig: (next: StatuslineConfig) => void;
  onSelectLine: (lineIndex: number) => void;
  onEditLineColors?: (lineIndex: number) => void;
  onBack: () => void;
}

const LINE_COL_WIDTH = 8;
const COUNT_COL_WIDTH = 4;

export function LineSelector({
  config,
  scope,
  maxVisible,
  width = 76,
  compact = false,
  layout,
  isActive = true,
  onChangeConfig,
  onSelectLine,
  onEditLineColors,
  onBack,
}: LineSelectorProps): React.ReactElement {
  const lines = getEditableLinesForScope(config, scope);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [confirmDeleteIdx, setConfirmDeleteIdx] = useState<number | null>(null);
  const safeSelected = lines.length === 0 ? 0 : Math.min(selectedIndex, lines.length - 1);
  const tokens = resolveLayoutTokens(layout, width, compact);
  const effectiveMaxVisible = maxVisible ?? tokens.listMaxVisible;
  const scopeBadge = getScopeBadgeInfo(scope);

  const deleteLineAt = (idxToDelete: number) => {
    if (lines.length <= 1) return;
    const next = lines.filter((_, idx) => idx !== idxToDelete);
    onChangeConfig(updateLinesForScope(config, scope, next));
    setSelectedIndex(Math.max(0, Math.min(idxToDelete, next.length - 1)));
  };

  useSafeInput(
    (input, key) => {
      if (key.escape) {
        onBack();
        return;
      }
      if ((key.upArrow && key.shift) || input === 'K') {
        if (safeSelected > 0) {
          const next = [...lines];
          const [moved] = next.splice(safeSelected, 1);
          next.splice(safeSelected - 1, 0, moved);
          onChangeConfig(updateLinesForScope(config, scope, next));
          setSelectedIndex(safeSelected - 1);
        }
        return;
      }
      if ((key.downArrow && key.shift) || input === 'J') {
        if (safeSelected < lines.length - 1) {
          const next = [...lines];
          const [moved] = next.splice(safeSelected, 1);
          next.splice(safeSelected + 1, 0, moved);
          onChangeConfig(updateLinesForScope(config, scope, next));
          setSelectedIndex(safeSelected + 1);
        }
        return;
      }
      if (key.upArrow || input === 'k') {
        if (lines.length > 0) {
          setSelectedIndex((prev) => {
            const clamped = Math.min(prev, lines.length - 1);
            return clamped > 0 ? clamped - 1 : lines.length - 1;
          });
        }
        return;
      }
      if (key.downArrow || input === 'j') {
        if (lines.length > 0) {
          setSelectedIndex((prev) => {
            const clamped = Math.min(prev, lines.length - 1);
            return (clamped + 1) % lines.length;
          });
        }
        return;
      }
      if (key.return) {
        if (lines.length > 0) {
          onSelectLine(safeSelected);
        }
        return;
      }
      if (input === 'c' && onEditLineColors && lines.length > 0) {
        onEditLineColors(safeSelected);
        return;
      }
      if (input === 'a') {
        const nextId = createNextWidgetId(lines);
        const next = [...lines, [{ id: nextId, type: 'custom-text' as const, text: '✨ new' }]];
        onChangeConfig(updateLinesForScope(config, scope, next));
        setSelectedIndex(next.length - 1);
        return;
      }
      if (input === 'd' && lines.length > 1) {
        if (lines[safeSelected].length > 0) {
          setConfirmDeleteIdx(safeSelected);
        } else {
          deleteLineAt(safeSelected);
        }
      }
    },
    { isActive: isActive && confirmDeleteIdx === null },
  );

  const summaryMaxWidth = Math.max(16, width - 2 - LINE_COL_WIDTH - 2 - COUNT_COL_WIDTH - 2);
  const { startIdx, endIdx, aboveCount, belowCount } = computeVirtualWindow(
    lines.length,
    safeSelected,
    Math.max(4, effectiveMaxVisible),
  );
  const visibleLines = lines.slice(startIdx, endIdx);

  if (confirmDeleteIdx !== null && lines[confirmDeleteIdx]) {
    const widgetCount = lines[confirmDeleteIdx].length;
    return (
      <ConfirmModal
        title={`❗ Delete Line ${confirmDeleteIdx + 1}?`}
        message={`Remove Line ${confirmDeleteIdx + 1} (${widgetCount} ${widgetCount === 1 ? 'widget' : 'widgets'}) from ${scopeBadge.label}?`}
        confirmLabel="Delete Line"
        cancelLabel="Keep Line"
        tone="danger"
        compact={tokens.compact}
        layout={tokens}
        isActive={isActive}
        onConfirm={() => {
          deleteLineAt(confirmDeleteIdx);
          setConfirmDeleteIdx(null);
        }}
        onCancel={() => setConfirmDeleteIdx(null)}
      />
    );
  }

  return (
    <Box flexDirection="column" marginTop={tokens.sectionGap}>
      <Box justifyContent="space-between" marginBottom={tokens.headerMarginBottom}>
        <Text bold color={TUI_COLORS.accent}>
          📝 Edit Lines ({lines.length} {lines.length === 1 ? 'line' : 'lines'})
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

        {visibleLines.map((line, offset) => {
          const idx = startIdx + offset;
          const isSelected = idx === safeSelected;
          const widgetsPreview = line
            .map((w) => {
              const def = WIDGET_REGISTRY[w.type];
              return def ? `${normalizeTuiIcon(def.icon)} ${w.type}` : w.type;
            })
            .join(' · ');

          return (
            <AlignedRow
              key={idx}
              prefix={isSelected ? '❯ ' : '  '}
              prefixColor={isSelected ? TUI_COLORS.selected : undefined}
              prefixBold={isSelected}
              marginTop={offset === 0 ? 0 : tokens.rowGap}
              columnGap={2}
              columns={[
                {
                  text: `Line ${idx + 1}`,
                  width: LINE_COL_WIDTH,
                  color: isSelected ? TUI_COLORS.selected : undefined,
                  bold: isSelected,
                },
                {
                  text: `${line.length}w`,
                  width: COUNT_COL_WIDTH,
                  color: TUI_COLORS.muted,
                },
                {
                  text: widgetsPreview || '(empty line)',
                  maxWidth: summaryMaxWidth,
                  color: isSelected ? undefined : TUI_COLORS.muted,
                },
              ]}
            />
          );
        })}

        {belowCount > 0 ? <Text color={TUI_COLORS.muted}> ▼ {belowCount} more below</Text> : null}
      </Box>

      <KeyHintBar
        hints="↑↓/jk Select · Shift+↑↓/KJ Move · Enter Edit · c Colors · a Add · d Del · Esc Back"
        width={width}
        compact={tokens.compact}
        layout={tokens}
      />
    </Box>
  );
}
