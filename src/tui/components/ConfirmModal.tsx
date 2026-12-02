import React from 'react';
import { Box, Text } from 'ink';
import { useAcquireInputLock, useSafeInput } from '../hooks/useSafeInput.js';
import { TUI_COLORS, resolveLayoutTokens, type LayoutTokens } from '../style/layout.js';

export interface ConfirmModalProps {
  title: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  tone?: 'warn' | 'danger' | 'info';
  onConfirm: () => void;
  onCancel: () => void;
  isActive?: boolean;
  compact?: boolean;
  layout?: LayoutTokens;
}

export function ConfirmModal({
  title,
  message,
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  tone = 'warn',
  onConfirm,
  onCancel,
  isActive = true,
  compact = false,
  layout,
}: ConfirmModalProps): React.ReactElement {
  const tokens = resolveLayoutTokens(layout, 76, compact);
  useAcquireInputLock(isActive);

  useSafeInput(
    (input, key) => {
      if (key.return || input === 'y' || input === 'Y') {
        onConfirm();
        return;
      }
      if (key.escape || input === 'n' || input === 'N') {
        onCancel();
      }
    },
    { isActive, allowWhenLocked: true },
  );

  const borderColor =
    tone === 'danger'
      ? TUI_COLORS.borderDanger
      : tone === 'info'
        ? TUI_COLORS.borderActive
        : TUI_COLORS.borderWarn;

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={borderColor}
      paddingX={tokens.cardPaddingX}
      paddingY={tokens.compact ? 0 : 1}
      marginTop={tokens.sectionGap}
    >
      <Text bold color={borderColor}>
        {title}
      </Text>
      <Box marginTop={1}>
        <Text>{message}</Text>
      </Box>
      <Box marginTop={1} gap={3}>
        <Text color={TUI_COLORS.success} bold>
          [Enter / Y] ✅ {confirmLabel}
        </Text>
        <Text color={TUI_COLORS.muted}>[Esc / N] ❌ {cancelLabel}</Text>
      </Box>
    </Box>
  );
}
