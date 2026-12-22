import React, { useMemo, useState } from 'react';
import { Box, Text } from 'ink';
import type { StatuslineConfig } from '../../config/schema.js';
import type { PrimaryHarnessId } from '../../core/types.js';
import { inspectHostParams } from '../../installers/manager.js';
import { displayWidth, padRight, truncateAnsi } from '../../render/width.js';
import { useSafeInput } from '../hooks/useSafeInput.js';
import {
  HARNESS_META,
  getEffectiveConfigForScope,
  resetHarnessOverride,
  summarizeHarnessOverride,
  type ConfigScope,
} from '../state/scope-helpers.js';
import { TUI_COLORS, resolveLayoutTokens, type LayoutTokens } from '../style/layout.js';
import { AlignedRow, computeColumnWidth, formatIconLabel } from './AlignedRow.js';
import { ConfirmModal } from './ConfirmModal.js';
import { KeyHintBar } from './KeyHintBar.js';

export interface HarnessOverridesMenuProps {
  config: StatuslineConfig;
  activeScope: ConfigScope;
  homeDir?: string;
  width?: number;
  compact?: boolean;
  layout?: LayoutTokens;
  isActive?: boolean;
  onSelectScope: (scope: ConfigScope) => void;
  onChangeConfig: (next: StatuslineConfig) => void;
  onOpenHostParams?: (harnessId: PrimaryHarnessId) => void;
  onBack: () => void;
}

const HARNESS_LIST: PrimaryHarnessId[] = ['claude', 'agy', 'grok', 'codex', 'pi'];

function formatHostRefreshSummary(
  harnessId: PrimaryHarnessId,
  config: StatuslineConfig,
  homeDir?: string,
): string {
  if (harnessId === 'claude') {
    const interval = inspectHostParams('claude', { homeDir }).claudeRefreshInterval;
    return interval !== undefined && interval !== null ? `Refresh: ${interval}s` : 'Refresh: off';
  }
  if (harnessId === 'agy') {
    return 'Refresh: event-driven';
  }
  if (harnessId === 'grok') {
    const interval = inspectHostParams('grok', { homeDir }).grokRefreshInterval;
    return interval !== undefined ? `Refresh: ${interval}s` : 'Refresh: default';
  }
  if (harnessId === 'pi') {
    const interval = inspectHostParams('pi', { homeDir }).piRefreshInterval;
    return interval !== undefined && interval !== null
      ? `Refresh: ${interval}s`
      : 'Refresh: event-driven';
  }
  const codexMode = getEffectiveConfigForScope(config, 'codex').codex?.mode ?? 'mcp';
  return codexMode === 'legacy' ? 'Refresh: built-in' : 'Refresh: ~1s (MCP)';
}

export function HarnessOverridesMenu({
  config,
  activeScope,
  homeDir,
  width = 76,
  compact = false,
  layout,
  isActive = true,
  onSelectScope,
  onChangeConfig,
  onOpenHostParams,
  onBack,
}: HarnessOverridesMenuProps): React.ReactElement {
  const [selectedIndex, setSelectedIndex] = useState(() => {
    const idx = activeScope === 'global' ? 0 : HARNESS_LIST.indexOf(activeScope);
    return idx >= 0 ? idx : 0;
  });
  const [confirmReset, setConfirmReset] = useState<PrimaryHarnessId | null>(null);
  const tokens = resolveLayoutTokens(layout, width, compact);

  const refreshSummaries = useMemo(
    () =>
      Object.fromEntries(
        HARNESS_LIST.map((harnessId) => [
          harnessId,
          formatHostRefreshSummary(harnessId, config, homeDir),
        ]),
      ) as Record<PrimaryHarnessId, string>,
    [config, homeDir],
  );

  useSafeInput(
    (input, key) => {
      if (key.escape) {
        onBack();
        return;
      }
      if (key.upArrow || input === 'k') {
        setSelectedIndex((prev) => (prev > 0 ? prev - 1 : HARNESS_LIST.length - 1));
        return;
      }
      if (key.downArrow || input === 'j') {
        setSelectedIndex((prev) => (prev + 1) % HARNESS_LIST.length);
        return;
      }
      if (key.return) {
        onSelectScope(HARNESS_LIST[selectedIndex]);
        return;
      }
      if ((input === 'p' || input === 'P') && onOpenHostParams) {
        onOpenHostParams(HARNESS_LIST[selectedIndex]);
        return;
      }
      if (input === 'g') {
        onSelectScope('global');
        return;
      }
      if (input === 'r') {
        const chosen = HARNESS_LIST[selectedIndex];
        if (summarizeHarnessOverride(config, chosen).count > 0) {
          setConfirmReset(chosen);
        }
      }
    },
    { isActive: isActive && confirmReset === null },
  );

  const rowLabels = HARNESS_LIST.map((harnessId) => {
    const meta = HARNESS_META[harnessId];
    return formatIconLabel(meta.emoji, `${meta.displayName} (${harnessId})`);
  });
  const labelColWidth = computeColumnWidth(rowLabels, 28, 0);
  const showRefreshCol = !tokens.compact && width >= 72;
  const refreshColWidth = showRefreshCol
    ? computeColumnWidth(Object.values(refreshSummaries), 18, 0)
    : 0;
  const summaryMaxWidth = Math.max(
    14,
    width - 2 - labelColWidth - 3 - (showRefreshCol ? refreshColWidth + 3 : 0),
  );

  return (
    <Box flexDirection="column" marginTop={tokens.sectionGap}>
      <Text bold color={TUI_COLORS.accent}>
        🔀 Harness Overrides
      </Text>

      {!tokens.compact ? (
        <Box marginTop={tokens.sectionGap} flexDirection="column">
          <Text color={TUI_COLORS.muted}>
            Select a harness to edit dedicated overrides using the full Line / Color /
          </Text>
          <Text color={TUI_COLORS.muted}>
            Powerline editors. Unset fields inherit automatically from Global settings.
          </Text>
        </Box>
      ) : null}

      <Box flexDirection="column" marginTop={tokens.headerMarginBottom}>
        {HARNESS_LIST.map((harnessId, idx) => {
          const isSelected = idx === selectedIndex;
          const isCurrentScope = activeScope === harnessId;
          const meta = HARNESS_META[harnessId];
          const { count, summary } = summarizeHarnessOverride(config, harnessId);
          const trimmedSummary = truncateAnsi(
            summary,
            isCurrentScope ? Math.max(10, summaryMaxWidth - 9) : summaryMaxWidth,
          );
          const iconSlot = `${padRight(meta.emoji, 2)} `;
          const labelBody = `${meta.displayName} (${harnessId})`;
          const labelContentWidth = displayWidth(iconSlot) + displayWidth(labelBody);
          const summaryContentWidth =
            displayWidth(trimmedSummary) + (isCurrentScope ? displayWidth(' [Active]') : 0);

          return (
            <AlignedRow
              key={harnessId}
              prefix={isSelected ? '❯ ' : '  '}
              prefixColor={isSelected ? TUI_COLORS.selected : undefined}
              prefixBold={isSelected}
              marginTop={idx === 0 ? 0 : tokens.rowGap}
              columnGap={3}
              columns={[
                {
                  node: (
                    <>
                      <Text color={meta.accentColor} bold={isSelected}>
                        {iconSlot}
                      </Text>
                      <Text color={isSelected ? TUI_COLORS.selected : undefined} bold={isSelected}>
                        {labelBody}
                      </Text>
                    </>
                  ),
                  contentWidth: labelContentWidth,
                  width: labelColWidth,
                },
                {
                  node: (
                    <>
                      <Text color={count > 0 ? TUI_COLORS.scopeOverride : TUI_COLORS.muted}>
                        {trimmedSummary}
                      </Text>
                      {isCurrentScope ? (
                        <Text color={TUI_COLORS.success} bold>
                          {' '}
                          [Active]
                        </Text>
                      ) : null}
                    </>
                  ),
                  ...(showRefreshCol
                    ? { contentWidth: summaryContentWidth, width: summaryMaxWidth }
                    : {}),
                },
                ...(showRefreshCol
                  ? [
                      {
                        text: refreshSummaries[harnessId],
                        width: refreshColWidth,
                        color: TUI_COLORS.muted,
                      },
                    ]
                  : []),
              ]}
            />
          );
        })}
      </Box>

      {confirmReset ? (
        <ConfirmModal
          title={`🔄 Reset ${HARNESS_META[confirmReset].displayName} Overrides?`}
          message={`All custom overrides for "${confirmReset}" will be removed and inherit Global settings.`}
          confirmLabel="Reset Overrides"
          cancelLabel="Keep"
          tone="warn"
          compact={tokens.compact}
          layout={tokens}
          isActive={isActive}
          onConfirm={() => {
            onChangeConfig(resetHarnessOverride(config, confirmReset));
            setConfirmReset(null);
          }}
          onCancel={() => setConfirmReset(null)}
        />
      ) : null}

      <KeyHintBar
        hints={
          onOpenHostParams
            ? '↑↓/jk Select · Enter Edit Scope · P Host Params · r Reset · g Global · Esc Back'
            : '↑↓/jk Select · Enter Edit Scope · r Reset Selected · g Global Scope · Esc Back'
        }
        width={width}
        compact={tokens.compact}
        layout={tokens}
      />
    </Box>
  );
}
