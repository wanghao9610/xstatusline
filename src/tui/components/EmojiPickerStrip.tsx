import React from 'react';
import { Text } from 'ink';
import { QUICK_EMOJIS } from '../../render/themes.js';
import { TUI_COLORS } from '../style/layout.js';

export interface EmojiPickerStripProps {
  emojis?: readonly string[];
  selectedIndex: number;
  focused: boolean;
}

/**
 * Render Quick Emoji Picker inside a single outer `<Text>` so BMP emojis (`⚡`, `✨`)
 * do not trigger Ink's sibling-`<Text>` extra-space drift.
 */
export function EmojiPickerStrip({
  emojis = QUICK_EMOJIS,
  selectedIndex,
  focused,
}: EmojiPickerStripProps): React.ReactElement {
  return (
    <Text wrap="wrap">
      {emojis.map((emoji, idx) => {
        const isSelected = focused && idx === selectedIndex;
        return (
          <React.Fragment key={`${emoji}-${idx}`}>
            {idx > 0 ? <Text> </Text> : null}
            <Text
              color={isSelected ? 'black' : undefined}
              backgroundColor={isSelected ? TUI_COLORS.selected : undefined}
              bold={isSelected}
            >
              [{emoji}]
            </Text>
          </React.Fragment>
        );
      })}
    </Text>
  );
}
