import React from 'react';
import { Box, Text } from 'ink';
import {
  TUI_COLORS,
  makeDivider,
  resolveLayoutTokens,
  type LayoutTokens,
} from '../style/layout.js';

export interface KeyHintBarProps {
  hints: string;
  width?: number;
  compact?: boolean;
  layout?: LayoutTokens;
}

export function KeyHintBar({
  hints,
  width = 76,
  compact = false,
  layout,
}: KeyHintBarProps): React.ReactElement {
  const tokens = resolveLayoutTokens(layout, width, compact);

  return (
    <Box flexDirection="column" marginTop={tokens.sectionGap}>
      <Text color={TUI_COLORS.border}>{makeDivider(Math.max(10, width))}</Text>
      <Text color={TUI_COLORS.muted} wrap="truncate-end">
        {hints}
      </Text>
    </Box>
  );
}
