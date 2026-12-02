import React, { useMemo } from 'react';
import { Text } from 'ink';
import { buildGradientSpans, type GradientPaletteName } from '../style/gradient.js';

export interface GradientTextProps {
  text: string;
  palette?: GradientPaletteName | readonly string[];
  bold?: boolean;
  dimColor?: boolean;
  /** Optional quantization cap for long repeated runs (e.g. horizontal card borders). */
  maxSteps?: number;
}

/**
 * Inline Ink `<Text>` gradient renderer safe to nest inside single-row `<Text>` layouts.
 * Emits zero raw unmanaged ANSI sequences so Ink's width calculation, `NO_COLOR`, and
 * 256/16-color terminal fallback all work automatically.
 */
export function GradientText({
  text,
  palette = 'retro',
  bold = false,
  dimColor = false,
  maxSteps,
}: GradientTextProps): React.ReactElement | null {
  const spans = useMemo(
    () => buildGradientSpans(text, palette, maxSteps),
    [text, palette, maxSteps],
  );

  if (spans.length === 0) {
    return null;
  }

  return (
    <Text bold={bold} dimColor={dimColor}>
      {spans.map((span, idx) =>
        span.color ? (
          <Text key={idx} color={span.color}>
            {span.text}
          </Text>
        ) : (
          <React.Fragment key={idx}>{span.text}</React.Fragment>
        ),
      )}
    </Text>
  );
}
