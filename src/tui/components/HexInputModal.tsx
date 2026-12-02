import React, { useState } from 'react';
import { Box, Text } from 'ink';
import {
  isBackspaceKey,
  isPrintableInput,
  useAcquireInputLock,
  useSafeInput,
} from '../hooks/useSafeInput.js';
import { TUI_COLORS, resolveLayoutTokens, type LayoutTokens } from '../style/layout.js';

export interface HexInputModalProps {
  title?: string;
  initialValue?: string;
  onConfirm: (hex: string) => void;
  onCancel: () => void;
  isActive?: boolean;
  compact?: boolean;
  layout?: LayoutTokens;
}

export function normalizeHexColor(raw: string): string | null {
  const clean = raw.trim().replace(/^#/, '');
  if (/^[0-9a-fA-F]{6}$/.test(clean)) {
    return `#${clean.toLowerCase()}`;
  }
  if (/^[0-9a-fA-F]{3}$/.test(clean)) {
    const expanded = clean
      .split('')
      .map((ch) => ch + ch)
      .join('');
    return `#${expanded.toLowerCase()}`;
  }
  return null;
}

export function HexInputModal({
  title = '🎨 Custom Hex Color (#RRGGBB)',
  initialValue = '',
  onConfirm,
  onCancel,
  isActive = true,
  compact = false,
  layout,
}: HexInputModalProps): React.ReactElement {
  const tokens = resolveLayoutTokens(layout, 76, compact);
  const [value, setValue] = useState<string>(() => {
    const clean = initialValue
      .trim()
      .replace(/^#/, '')
      .replace(/[^0-9a-fA-F]/g, '')
      .slice(0, 6);
    return `#${clean}`;
  });

  useAcquireInputLock(isActive);

  const normalized = normalizeHexColor(value);

  useSafeInput(
    (input, key) => {
      if (key.escape) {
        onCancel();
        return;
      }
      if (key.return) {
        if (normalized) {
          onConfirm(normalized);
        }
        return;
      }
      if (isBackspaceKey(input, key)) {
        setValue((prev) => (prev.length > 1 ? prev.slice(0, -1) : '#'));
        return;
      }
      if (isPrintableInput(input, key)) {
        // Filter hex characters; non-hex chars (like j/k/v) are safely ignored while input is locked
        const hexChars = input.replace(/[^0-9a-fA-F]/g, '');
        if (hexChars.length > 0) {
          setValue((prev) => {
            if (hexChars.length >= 6) {
              return `#${hexChars.slice(0, 6)}`;
            }
            const base = prev.startsWith('#') ? prev : `#${prev}`;
            return `${base}${hexChars}`.slice(0, 7);
          });
        }
      }
    },
    { isActive, allowWhenLocked: true },
  );

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={TUI_COLORS.borderActive}
      paddingX={tokens.cardPaddingX}
      paddingY={tokens.compact ? 0 : 1}
      marginTop={tokens.sectionGap}
    >
      <Text bold color={TUI_COLORS.accent}>
        {title}
      </Text>

      <Box marginTop={1} gap={2}>
        <Text>
          Hex:{' '}
          <Text bold color={TUI_COLORS.selected}>
            {value}_
          </Text>
        </Text>
        {normalized ? (
          <Text>
            Preview:{' '}
            <Text color={normalized} bold>
              ■■■
            </Text>{' '}
            <Text color={TUI_COLORS.success}>Valid ({normalized})</Text>
          </Text>
        ) : (
          <Text color={TUI_COLORS.warn}>Enter 3 or 6 hex digits (e.g. #ff8800)</Text>
        )}
      </Box>

      <Box marginTop={1}>
        <Text color={TUI_COLORS.muted}>
          Type 0-9 / A-F · Backspace Delete · Enter Apply · Esc Cancel
        </Text>
      </Box>
    </Box>
  );
}
