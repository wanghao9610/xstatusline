import React, { useMemo, useState } from 'react';
import { Box, Text } from 'ink';
import {
  STATUSLINE_GRADIENT_PRESETS,
  STATUSLINE_GRADIENT_PRESET_NAMES,
  parseGradientSpec,
  parseHexColor,
  rgbToHex,
  type StatuslineGradientPresetName,
} from '../../render/gradient.js';
import { padRight } from '../../render/width.js';
import {
  isBackspaceKey,
  isPrintableInput,
  useAcquireInputLock,
  useSafeInput,
} from '../hooks/useSafeInput.js';
import {
  TUI_COLORS,
  computeVirtualWindow,
  resolveLayoutTokens,
  type LayoutTokens,
} from '../style/layout.js';
import { AlignedRow } from './AlignedRow.js';
import { GradientText } from './GradientText.js';

export interface GradientPickerModalProps {
  title?: string;
  initialValue?: string;
  onSelect: (gradientSpec: string | undefined) => void;
  onCancel: () => void;
  isActive?: boolean;
  width?: number;
  compact?: boolean;
  layout?: LayoutTokens;
}

type PickerItem =
  { kind: 'preset'; name: StatuslineGradientPresetName } | { kind: 'custom' } | { kind: 'clear' };

const PICKER_ITEMS: readonly PickerItem[] = [
  ...STATUSLINE_GRADIENT_PRESET_NAMES.map((name): PickerItem => ({ kind: 'preset', name })),
  { kind: 'custom' },
  { kind: 'clear' },
];

const CUSTOM_ROW_INDEX = STATUSLINE_GRADIENT_PRESET_NAMES.length;
const NAME_COL_WIDTH = 12;

/**
 * Parse a 2-stop custom hex input such as `#ff5f6d-#ffc371`, `ff5f6d-ffc371`, or `#f00-#00f`
 * into a canonical `gradient:#rrggbb-#rrggbb` spec plus normalized `#rrggbb` stops.
 */
export function parseCustomGradientInput(
  raw: string,
): { spec: string; stops: readonly [`#${string}`, `#${string}`] } | null {
  const trimmed = raw
    .trim()
    .replace(/^gradient:/i, '')
    .trim();
  const parts = trimmed.split('-');
  if (parts.length !== 2) {
    return null;
  }
  const first = parseHexColor(parts[0]!.trim());
  const second = parseHexColor(parts[1]!.trim());
  if (!first || !second) {
    return null;
  }
  const startHex = rgbToHex(first);
  const endHex = rgbToHex(second);
  return {
    spec: `gradient:${startHex}-${endHex}`,
    stops: [startHex, endHex],
  };
}

function resolveInitialSelection(initialValue: string | undefined): {
  index: number;
  customText: string;
} {
  if (!initialValue) {
    return { index: 0, customText: '#' };
  }
  const trimmed = initialValue.trim();
  if (/^gradient:/i.test(trimmed)) {
    const body = trimmed.slice('gradient:'.length).trim();
    const lower = body.toLowerCase();
    const presetIdx = STATUSLINE_GRADIENT_PRESET_NAMES.indexOf(
      lower as StatuslineGradientPresetName,
    );
    if (presetIdx >= 0) {
      return { index: presetIdx, customText: '#' };
    }
    const parsedStops = parseGradientSpec(trimmed);
    if (parsedStops && parsedStops.length >= 2) {
      return {
        index: CUSTOM_ROW_INDEX,
        customText: `${parsedStops[0]}-${parsedStops[parsedStops.length - 1]}`,
      };
    }
  }
  return { index: 0, customText: '#' };
}

export function GradientPickerModal({
  title = '🌈 Foreground OKLab Gradient',
  initialValue,
  onSelect,
  onCancel,
  isActive = true,
  width = 76,
  compact = false,
  layout,
}: GradientPickerModalProps): React.ReactElement {
  const tokens = resolveLayoutTokens(layout, width, compact);
  const initialState = useMemo(() => resolveInitialSelection(initialValue), [initialValue]);
  const [mode, setMode] = useState<'presets' | 'custom'>('presets');
  const [selectedIndex, setSelectedIndex] = useState<number>(initialState.index);
  const [customValue, setCustomValue] = useState<string>(initialState.customText);

  // Hold ref-counted global input lock while modal is open (especially during custom hex typing).
  useAcquireInputLock(isActive);

  const parsedCustom = useMemo(() => parseCustomGradientInput(customValue), [customValue]);

  useSafeInput(
    (input, key) => {
      if (mode === 'custom') {
        if (key.escape) {
          setMode('presets');
          return;
        }
        if (key.return) {
          if (parsedCustom) {
            onSelect(parsedCustom.spec);
          }
          return;
        }
        if (isBackspaceKey(input, key)) {
          setCustomValue((prev) => (prev.length > 0 ? prev.slice(0, -1) : ''));
          return;
        }
        if (isPrintableInput(input, key)) {
          const allowed = input.replace(/[^0-9a-fA-F#-]/g, '');
          if (allowed.length > 0) {
            setCustomValue((prev) => {
              // Pasting a complete 2-stop gradient replaces the current draft cleanly.
              if (allowed.includes('-') && allowed.length >= 7) {
                return allowed.slice(0, 15);
              }
              return `${prev}${allowed}`.slice(0, 15);
            });
          }
        }
        return;
      }

      if (key.escape) {
        onCancel();
        return;
      }
      if (key.upArrow || input === 'k') {
        setSelectedIndex((prev) => (prev > 0 ? prev - 1 : PICKER_ITEMS.length - 1));
        return;
      }
      if (key.downArrow || input === 'j') {
        setSelectedIndex((prev) => (prev + 1) % PICKER_ITEMS.length);
        return;
      }
      if (input === 'c' || input === 'C') {
        onSelect(undefined);
        return;
      }
      if (input === 'h' || input === 'H') {
        setMode('custom');
        return;
      }
      if (key.return || input === ' ') {
        const item = PICKER_ITEMS[selectedIndex];
        if (!item) return;
        if (item.kind === 'preset') {
          onSelect(`gradient:${item.name}`);
        } else if (item.kind === 'custom') {
          setMode('custom');
        } else {
          onSelect(undefined);
        }
      }
    },
    { isActive, allowWhenLocked: true },
  );

  if (mode === 'custom') {
    const stripWidth = Math.max(12, Math.min(28, width - 36));
    const sampleStrip = '█'.repeat(stripWidth);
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
          {title} — Custom 2-Stop Hex
        </Text>

        <Box marginTop={1} gap={2}>
          <Text>
            Stops:{' '}
            <Text bold color={TUI_COLORS.selected}>
              {customValue}_
            </Text>
          </Text>
          {parsedCustom ? (
            <Text color={TUI_COLORS.success}>Valid ({parsedCustom.spec})</Text>
          ) : (
            <Text color={TUI_COLORS.warn}>Enter #RRGGBB-#RRGGBB (e.g. #ff5f6d-#ffc371)</Text>
          )}
        </Box>

        <Box marginTop={1}>
          {parsedCustom ? (
            <Text>
              Preview: <GradientText text={sampleStrip} palette={parsedCustom.stops} />{' '}
              <GradientText text="Claude 4.5 · main" palette={parsedCustom.stops} bold />
            </Text>
          ) : (
            <Text color={TUI_COLORS.muted}>Preview: (waiting for two valid hex stops)</Text>
          )}
        </Box>

        <Box marginTop={1}>
          <Text color={TUI_COLORS.muted} wrap="truncate-end">
            Type #RRGGBB-#RRGGBB · Backspace Delete · Enter Apply · Esc Back to Presets
          </Text>
        </Box>
      </Box>
    );
  }

  const windowSize = tokens.compact ? 7 : 10;
  const { startIdx, endIdx, aboveCount, belowCount } = computeVirtualWindow(
    PICKER_ITEMS.length,
    selectedIndex,
    windowSize,
  );
  const visibleItems = PICKER_ITEMS.slice(startIdx, endIdx);
  const barWidth = Math.max(12, Math.min(24, width - 44));
  const barText = '█'.repeat(barWidth);
  const showStops = width >= 66;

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
          {title}
        </Text>
        <Text color={TUI_COLORS.muted}>
          {STATUSLINE_GRADIENT_PRESET_NAMES.length} presets + custom
        </Text>
      </Box>

      <Box flexDirection="column" marginTop={tokens.compact ? 0 : 1}>
        {aboveCount > 0 ? <Text color={TUI_COLORS.muted}> ▲ {aboveCount} more above</Text> : null}

        {visibleItems.map((item, offset) => {
          const idx = startIdx + offset;
          const isSelected = idx === selectedIndex;

          if (item.kind === 'preset') {
            const stops = STATUSLINE_GRADIENT_PRESETS[item.name];
            const stopSummary = `${stops[0]} → ${stops[stops.length - 1]}`;
            return (
              <AlignedRow
                key={item.name}
                prefix={isSelected ? '❯ ' : '  '}
                prefixColor={isSelected ? TUI_COLORS.selected : undefined}
                prefixBold={isSelected}
                columnGap={2}
                columns={[
                  {
                    text: padRight(item.name, NAME_COL_WIDTH),
                    width: NAME_COL_WIDTH,
                    color: isSelected ? TUI_COLORS.selected : undefined,
                    bold: isSelected,
                  },
                  {
                    node: <GradientText text={barText} palette={stops} />,
                    contentWidth: barWidth,
                    width: barWidth,
                  },
                  ...(showStops
                    ? [
                        {
                          text: stopSummary,
                          color: TUI_COLORS.muted,
                        },
                      ]
                    : []),
                ]}
              />
            );
          }

          if (item.kind === 'custom') {
            return (
              <AlignedRow
                key="custom"
                prefix={isSelected ? '❯ ' : '  '}
                prefixColor={isSelected ? TUI_COLORS.selected : undefined}
                prefixBold={isSelected}
                columnGap={2}
                columns={[
                  {
                    text: padRight('custom hex', NAME_COL_WIDTH),
                    width: NAME_COL_WIDTH,
                    color: isSelected ? TUI_COLORS.selected : TUI_COLORS.accent,
                    bold: isSelected,
                  },
                  {
                    text: 'Enter custom 2-stop #RRGGBB-#RRGGBB',
                    color: isSelected ? TUI_COLORS.selected : TUI_COLORS.muted,
                  },
                ]}
              />
            );
          }

          return (
            <AlignedRow
              key="clear"
              prefix={isSelected ? '❯ ' : '  '}
              prefixColor={isSelected ? TUI_COLORS.selected : undefined}
              prefixBold={isSelected}
              columnGap={2}
              columns={[
                {
                  text: padRight('(none)', NAME_COL_WIDTH),
                  width: NAME_COL_WIDTH,
                  color: isSelected ? TUI_COLORS.selected : TUI_COLORS.muted,
                  bold: isSelected,
                },
                {
                  text: 'Clear foreground color / revert to theme default',
                  color: TUI_COLORS.muted,
                },
              ]}
            />
          );
        })}

        {belowCount > 0 ? <Text color={TUI_COLORS.muted}> ▼ {belowCount} more below</Text> : null}
      </Box>

      <Box marginTop={tokens.compact ? 0 : 1}>
        <Text color={TUI_COLORS.muted} wrap="truncate-end">
          ↑↓/jk Select · Enter Apply · h Custom Hex · c Clear · Esc Cancel
        </Text>
      </Box>
    </Box>
  );
}
