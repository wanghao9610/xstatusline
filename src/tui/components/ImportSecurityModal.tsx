import React, { useState } from 'react';
import { Box, Text } from 'ink';
import type { DetectedImportFormat, UnifiedImportResult } from '../../config/transfer.js';
import { escapeTerminalControls } from '../../render/ansi.js';
import { THEMES } from '../../render/themes.js';
import { useAcquireInputLock, useSafeInput } from '../hooks/useSafeInput.js';
import { TUI_COLORS, resolveLayoutTokens, type LayoutTokens } from '../style/layout.js';

export interface ImportSecurityModalProps {
  result: UnifiedImportResult;
  importMode?: 'replace' | 'merge';
  updatedKeys?: string[];
  width?: number;
  compact?: boolean;
  layout?: LayoutTokens;
  isActive?: boolean;
  onStripAndLoad: () => void;
  onTrustAndLoad: () => void;
  onCancel: () => void;
}

interface SecurityChoice {
  id: 'strip' | 'trust' | 'cancel';
  shortcut: string;
  label: string;
  color: string;
}

const CHOICES: readonly SecurityChoice[] = [
  {
    id: 'strip',
    shortcut: 'S',
    label: '🔒 Strip custom commands & load preview (Recommended)',
    color: TUI_COLORS.success,
  },
  {
    id: 'trust',
    shortcut: 'A',
    label: '❗ Trust & keep commands, load preview',
    color: TUI_COLORS.warn,
  },
  {
    id: 'cancel',
    shortcut: 'Esc',
    label: '❌ Cancel import',
    color: TUI_COLORS.muted,
  },
];

function formatImportSourceLabel(format: DetectedImportFormat): string {
  switch (format) {
    case 'xstatusline-json':
      return 'xstatusline JSON';
    case 'xstatusline-code':
      return 'xstatusline share code';
    case 'ccstatusline':
      return 'ccstatusline';
  }
}

export function ImportSecurityModal({
  result,
  importMode = 'replace',
  updatedKeys,
  width = 76,
  compact = false,
  layout,
  isActive = true,
  onStripAndLoad,
  onTrustAndLoad,
  onCancel,
}: ImportSecurityModalProps): React.ReactElement {
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [showAllCommands, setShowAllCommands] = useState(false);
  const [expandNotice, setExpandNotice] = useState(false);
  const tokens = resolveLayoutTokens(layout, width, compact);

  useAcquireInputLock(isActive);

  const commandCount = result.customCommands.length;
  const pageSize = tokens.compact ? 2 : 5;
  const hasHiddenCommands = !showAllCommands && commandCount > pageSize;

  const requestTrust = () => {
    if (hasHiddenCommands) {
      setShowAllCommands(true);
      setExpandNotice(true);
      return;
    }
    onTrustAndLoad();
  };

  const activateChoice = (idx: number) => {
    const choice = CHOICES[idx];
    if (!choice) return;
    if (choice.id === 'strip') {
      onStripAndLoad();
    } else if (choice.id === 'trust') {
      requestTrust();
    } else {
      onCancel();
    }
  };

  useSafeInput(
    (input, key) => {
      if (key.escape) {
        onCancel();
        return;
      }
      if (key.upArrow || input === 'k') {
        setSelectedIndex((prev) => (prev > 0 ? prev - 1 : CHOICES.length - 1));
        return;
      }
      if (key.downArrow || input === 'j') {
        setSelectedIndex((prev) => (prev + 1) % CHOICES.length);
        return;
      }
      if (key.return) {
        activateChoice(selectedIndex);
        return;
      }
      if ((input === 'v' || input === 'V') && commandCount > pageSize) {
        setShowAllCommands((prev) => !prev);
        setExpandNotice(false);
        return;
      }
      if (input === 's' || input === 'S') {
        onStripAndLoad();
        return;
      }
      if (input === 'a' || input === 'A') {
        requestTrust();
      }
    },
    { isActive, allowWhenLocked: true },
  );

  const themeName = THEMES[result.config.theme]?.name ?? result.config.theme;
  const lineCount = result.config.lines.length;
  const visibleCommands = showAllCommands
    ? result.customCommands
    : result.customCommands.slice(0, pageSize);
  const hiddenCount = Math.max(0, commandCount - visibleCommands.length);
  const sectionSpace = tokens.compact ? 0 : 1;

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={TUI_COLORS.borderDanger}
      paddingX={tokens.cardPaddingX}
      paddingY={tokens.compact ? 0 : 1}
      marginTop={tokens.sectionGap}
    >
      <Text bold color={TUI_COLORS.danger} wrap="truncate-end">
        🔒 Security Review: {commandCount} Custom Shell Command{commandCount === 1 ? '' : 's'}{' '}
        Detected
      </Text>

      <Box marginTop={sectionSpace}>
        <Text color={TUI_COLORS.muted} wrap="truncate-end">
          Source: {formatImportSourceLabel(result.detectedFormat)}
          {importMode === 'merge'
            ? ` · Mode: Merge${updatedKeys && updatedKeys.length > 0 ? ` (${updatedKeys.join(', ')})` : ''}`
            : ''}{' '}
          · Theme: {themeName} · {lineCount} line{lineCount === 1 ? '' : 's'} ·{' '}
          {result.mappedWidgets} widget{result.mappedWidgets === 1 ? '' : 's'}
        </Text>
      </Box>

      <Box flexDirection="column" marginTop={sectionSpace}>
        {!tokens.compact ? (
          <Text color={TUI_COLORS.warn} wrap="truncate-end">
            Custom commands run in your shell whenever the statusline renders:
          </Text>
        ) : null}
        {visibleCommands.map((entry, idx) => {
          const safeCommand = entry.command
            ? escapeTerminalControls(entry.command)
            : '(empty command)';
          return (
            <Text key={`${entry.scope}-${entry.lineIndex}-${entry.widgetId}-${idx}`} wrap="wrap">
              <Text color={TUI_COLORS.muted}>
                {'  '}• [{entry.scope} L{entry.lineIndex + 1}]{' '}
              </Text>
              <Text color={TUI_COLORS.warn} bold>
                {safeCommand}
              </Text>
            </Text>
          );
        })}
        {hiddenCount > 0 ? (
          <Text color={TUI_COLORS.muted} wrap="wrap">
            {'  '}… +{hiddenCount} more custom command{hiddenCount === 1 ? '' : 's'} (press V to
            expand all before trusting)
          </Text>
        ) : expandNotice ? (
          <Text color={TUI_COLORS.warn} wrap="wrap">
            {'  '}All {commandCount} commands shown — review every command, then confirm Trust
            again.
          </Text>
        ) : null}
      </Box>

      <Box flexDirection="column" marginTop={1}>
        {CHOICES.map((choice, idx) => {
          const isSelected = idx === selectedIndex;
          return (
            <Text key={choice.id} wrap="truncate-end">
              <Text color={isSelected ? TUI_COLORS.selected : undefined} bold={isSelected}>
                {isSelected ? '❯ ' : '  '}
              </Text>
              <Text color={isSelected ? TUI_COLORS.selected : choice.color} bold={isSelected}>
                [{choice.shortcut}] {choice.label}
              </Text>
            </Text>
          );
        })}
      </Box>

      <Box marginTop={sectionSpace}>
        <Text color={TUI_COLORS.muted} wrap="truncate-end">
          ↑↓/jk Select · Enter Confirm · S Strip · A Allow
          {commandCount > pageSize ? (showAllCommands ? ' · V Collapse' : ' · V Show All') : ''} ·
          Esc Cancel
        </Text>
      </Box>
    </Box>
  );
}
