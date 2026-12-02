import React from 'react';
import { Box, Text } from 'ink';
import type { InstallActionResult } from '../../core/types.js';
import { padRight } from '../../render/width.js';
import { useAcquireInputLock, useSafeInput } from '../hooks/useSafeInput.js';
import { HARNESS_META } from '../state/scope-helpers.js';
import { TUI_COLORS, resolveLayoutTokens, type LayoutTokens } from '../style/layout.js';
import { AlignedRow } from './AlignedRow.js';

export interface InstallDiffModalProps {
  plans: InstallActionResult[];
  title?: string;
  width?: number;
  compact?: boolean;
  layout?: LayoutTokens;
  isActive?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

const MAX_DIFF_LINES_PER_PLAN = 16;

export function InstallDiffModal({
  plans,
  title,
  width = 76,
  compact = false,
  layout,
  isActive = true,
  onConfirm,
  onCancel,
}: InstallDiffModalProps): React.ReactElement {
  const tokens = resolveLayoutTokens(layout, width, compact);
  useAcquireInputLock(isActive);

  useSafeInput(
    (input, key) => {
      if (key.escape || input === 'n' || input === 'N') {
        onCancel();
        return;
      }
      if (key.return || input === 'y' || input === 'Y') {
        onConfirm();
      }
    },
    { isActive, allowWhenLocked: true },
  );

  const single = plans.length === 1 ? plans[0] : null;
  const batchTitle = title ?? `🔒 Confirm Batch Config Update (${plans.length} Harnesses)`;

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={TUI_COLORS.borderWarn}
      paddingX={tokens.cardPaddingX}
      paddingY={tokens.cardPaddingY}
      marginTop={tokens.sectionGap}
    >
      <Text bold color={TUI_COLORS.warn}>
        {title ? (
          title
        ) : single ? (
          <>
            🔒 Confirm Config {single.action === 'uninstall' ? 'Removal' : 'Update'}:{' '}
            <Text color={HARNESS_META[single.harnessId].accentColor}>
              {HARNESS_META[single.harnessId].emoji}
            </Text>{' '}
            {HARNESS_META[single.harnessId].displayName}
          </>
        ) : (
          batchTitle
        )}
      </Text>

      {plans.map((plan, pIdx) => {
        const meta = HARNESS_META[plan.harnessId];
        const rawDiffLines = (plan.diff || '').split('\n').filter((line) => line.length > 0);
        const maxLines =
          plans.length > 1
            ? tokens.compact
              ? 3
              : 6
            : tokens.compact
              ? 8
              : MAX_DIFF_LINES_PER_PLAN;
        const visibleDiff = rawDiffLines.slice(0, maxLines);
        const hiddenCount = Math.max(0, rawDiffLines.length - visibleDiff.length);

        return (
          <Box key={`${plan.harnessId}-${pIdx}`} flexDirection="column" marginTop={1}>
            {plans.length > 1 ? (
              <Text bold color={TUI_COLORS.accent}>
                <Text color={meta.accentColor}>{meta.emoji}</Text> {meta.displayName} ({plan.action}
                )
              </Text>
            ) : null}
            <AlignedRow
              columnGap={2}
              columns={[
                { text: `${padRight('Target', 7)}:`, width: 8, color: TUI_COLORS.muted },
                { text: plan.configPath, color: TUI_COLORS.accent },
              ]}
            />
            <AlignedRow
              columnGap={2}
              columns={[
                { text: `${padRight('Backup', 7)}:`, width: 8, color: TUI_COLORS.muted },
                {
                  text: `${plan.configPath}.YYYYMMDD-HHMMSS.bak (created automatically if file exists)`,
                  color: TUI_COLORS.muted,
                },
              ]}
            />

            {plan.warnings && plan.warnings.length > 0 ? (
              <Box flexDirection="column" marginTop={0}>
                {plan.warnings.map((w, wIdx) => (
                  <Text key={wIdx} color={TUI_COLORS.warn}>
                    ❗ {w}
                  </Text>
                ))}
              </Box>
            ) : null}

            <Box flexDirection="column" marginTop={1}>
              {visibleDiff.length === 0 ? (
                <Text color={TUI_COLORS.muted}> (no textual changes)</Text>
              ) : (
                visibleDiff.map((line, idx) => {
                  let color: string | undefined;
                  if (line.startsWith('+') && !line.startsWith('+++')) {
                    color = TUI_COLORS.success;
                  } else if (line.startsWith('-') && !line.startsWith('---')) {
                    color = TUI_COLORS.danger;
                  } else if (line.startsWith('@@')) {
                    color = TUI_COLORS.accent;
                  } else {
                    color = TUI_COLORS.muted;
                  }
                  return (
                    <Text key={idx} color={color} wrap="truncate-end">
                      {line}
                    </Text>
                  );
                })
              )}
              {hiddenCount > 0 ? (
                <Text color={TUI_COLORS.muted}> … {hiddenCount} more diff lines</Text>
              ) : null}
            </Box>
          </Box>
        );
      })}

      <Box marginTop={1} gap={4}>
        <Text color={TUI_COLORS.success} bold>
          [Enter / Y] ✅ Confirm &amp; Write (with .bak)
        </Text>
        <Text color={TUI_COLORS.muted}>[Esc / N] ❌ Cancel</Text>
      </Box>
    </Box>
  );
}
