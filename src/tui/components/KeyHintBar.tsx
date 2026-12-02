import React from 'react';
import { Box, Text } from 'ink';
import { truncateAnsi } from '../../render/width.js';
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
  const safeWidth = Math.max(10, width);
  const fittedHints = truncateAnsi(hints, safeWidth);
  const segments = fittedHints.split(' · ');

  return (
    <Box flexDirection="column" marginTop={tokens.sectionGap}>
      <Text color={TUI_COLORS.dividerSubtle}>{makeDivider(safeWidth)}</Text>
      <Text wrap="truncate-end">
        {segments.map((seg, idx) => {
          const spaceIdx = seg.indexOf(' ');
          return (
            <React.Fragment key={idx}>
              {idx > 0 ? <Text color={TUI_COLORS.border}>{' · '}</Text> : null}
              {spaceIdx > 0 ? (
                <>
                  <Text color={TUI_COLORS.keycap} bold>
                    {seg.slice(0, spaceIdx)}
                  </Text>
                  <Text color={TUI_COLORS.muted}>{seg.slice(spaceIdx)}</Text>
                </>
              ) : (
                <Text color={TUI_COLORS.keycap} bold>
                  {seg}
                </Text>
              )}
            </React.Fragment>
          );
        })}
      </Text>
    </Box>
  );
}
