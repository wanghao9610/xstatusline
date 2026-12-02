import React, { useState } from 'react';
import { Box, Text } from 'ink';
import { ansi256ToHex } from '../../render/ansi.js';
import { resolveSemanticColor, type ThemePalette } from '../../render/themes.js';
import { useAcquireInputLock, useSafeInput } from '../hooks/useSafeInput.js';
import { TUI_COLORS, resolveLayoutTokens, type LayoutTokens } from '../style/layout.js';

export { ansi256ToHex };

export interface Ansi256PickerProps {
  initialValue?: string;
  onSelect: (color: string) => void;
  onCancel: () => void;
  isActive?: boolean;
  compact?: boolean;
  layout?: LayoutTokens;
}

/**
 * Pick black or white foreground text for maximum contrast against a `#RRGGBB` swatch background
 * so the selected grid cell (`▣`) stays visible on light colors like white/yellow (`15`, `226`, `231`).
 */
export function pickContrastColor(hex: string): '#000000' | '#ffffff' {
  const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  if (!match) {
    return '#ffffff';
  }
  const r = Number.parseInt(match[1], 16);
  const g = Number.parseInt(match[2], 16);
  const b = Number.parseInt(match[3], 16);
  const luminance = 0.299 * r + 0.587 * g + 0.114 * b;
  return luminance > 150 ? '#000000' : '#ffffff';
}

/**
 * Translate a config color token (semantic theme name, `ansi256:N`, plain integer `0..255`,
 * hex, or named ANSI color) into an Ink-compatible `<Text color>` string for swatch previews.
 */
export function resolveDisplaySwatchColor(
  color: string | undefined,
  theme: ThemePalette,
): string | undefined {
  if (!color) return undefined;
  const semantic = resolveSemanticColor(color, theme);
  if (!semantic) return undefined;
  const ansiMatch = /^(?:ansi256:)?(\d{1,3})$/i.exec(semantic.trim());
  if (ansiMatch) {
    const idx = Number.parseInt(ansiMatch[1], 10);
    if (idx >= 0 && idx <= 255) {
      return ansi256ToHex(idx);
    }
  }
  return semantic;
}

function parseInitialIndex(value?: string): number {
  if (!value) return 141;
  const match = /^(?:ansi256:)?(\d{1,3})$/i.exec(value.trim());
  if (!match) return 141;
  const idx = Number.parseInt(match[1], 10);
  return idx >= 0 && idx <= 255 ? idx : 141;
}

const COLS = 16;
const TOTAL = 256;

export function Ansi256Picker({
  initialValue,
  onSelect,
  onCancel,
  isActive = true,
  compact = false,
  layout,
}: Ansi256PickerProps): React.ReactElement {
  const tokens = resolveLayoutTokens(layout, 76, compact);
  const [index, setIndex] = useState<number>(() => parseInitialIndex(initialValue));
  useAcquireInputLock(isActive);

  useSafeInput(
    (input, key) => {
      if (key.escape) {
        onCancel();
        return;
      }
      if (key.return) {
        onSelect(`ansi256:${index}`);
        return;
      }
      if (key.leftArrow || input === 'h') {
        setIndex((i) => (i > 0 ? i - 1 : TOTAL - 1));
      } else if (key.rightArrow || input === 'l') {
        setIndex((i) => (i < TOTAL - 1 ? i + 1 : 0));
      } else if (key.upArrow || input === 'k') {
        setIndex((i) => (i >= COLS ? i - COLS : i + TOTAL - COLS));
      } else if (key.downArrow || input === 'j') {
        setIndex((i) => (i + COLS < TOTAL ? i + COLS : i % COLS));
      }
    },
    { isActive, allowWhenLocked: true },
  );

  const totalRows = TOTAL / COLS; // 16
  const selectedRow = Math.floor(index / COLS);
  const visibleRows = tokens.compact ? 6 : 10;
  const half = Math.floor(visibleRows / 2);
  let startRow = Math.max(0, selectedRow - half);
  if (startRow + visibleRows > totalRows) {
    startRow = Math.max(0, totalRows - visibleRows);
  }
  const endRow = Math.min(totalRows, startRow + visibleRows);

  const selectedHex = ansi256ToHex(index);

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={TUI_COLORS.borderActive}
      paddingX={tokens.cardPaddingX}
      paddingY={tokens.compact ? 0 : 1}
      marginTop={tokens.sectionGap}
    >
      <Box justifyContent="space-between">
        <Text bold color={TUI_COLORS.accent}>
          🎨 ANSI 256 Color Grid
        </Text>
        <Text>
          Selected:{' '}
          <Text color={selectedHex} bold>
            ■■
          </Text>{' '}
          ansi256:{index} ({selectedHex})
        </Text>
      </Box>

      <Box flexDirection="column" marginTop={1}>
        {Array.from({ length: endRow - startRow }, (_, offset) => {
          const row = startRow + offset;
          return (
            <Text key={row}>
              {Array.from({ length: COLS }, (_, col) => {
                const code = row * COLS + col;
                const hex = ansi256ToHex(code);
                const isSelected = code === index;
                return (
                  <Text
                    key={code}
                    color={isSelected ? pickContrastColor(hex) : hex}
                    backgroundColor={isSelected ? hex : undefined}
                    bold={isSelected}
                  >
                    {isSelected ? '▣ ' : '■ '}
                  </Text>
                );
              })}
              <Text color={TUI_COLORS.muted}>
                {' '}
                {String(row * COLS).padStart(3, ' ')}–
                {String(row * COLS + COLS - 1).padStart(3, ' ')}
              </Text>
            </Text>
          );
        })}
      </Box>

      <Box marginTop={1}>
        <Text color={TUI_COLORS.muted} wrap="truncate-end">
          ↑↓←→/hjkl Navigate Grid · Enter Pick ansi256:{index} · Esc Cancel
        </Text>
      </Box>
    </Box>
  );
}
