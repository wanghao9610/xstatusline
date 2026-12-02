import React, { useRef, useState } from 'react';
import { Box, Text } from 'ink';
import { displayWidth, segmentGraphemes } from '../../render/width.js';
import {
  isBackspaceKey,
  isPrintableInput,
  removeLastGrapheme,
  useAcquireInputLock,
  useSafeInput,
} from '../hooks/useSafeInput.js';
import { TUI_COLORS, resolveLayoutTokens, type LayoutTokens } from '../style/layout.js';

export const MAX_TEXT_INPUT_CHARS = 2 * 1024 * 1024;

export interface TextInputModalProps {
  title: string;
  description?: string;
  label?: string;
  initialValue?: string;
  placeholder?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  /** External inline error displayed without closing the modal. */
  error?: string | null;
  /** Optional synchronous validator returning an error message string (or null/undefined if valid). */
  validate?: (value: string) => string | null | undefined;
  /** Allow multi-character pasted chunks containing CR/LF/tabs (e.g. share codes or JSON). */
  allowMultilinePaste?: boolean;
  /** Strip surrounding quotes and outer whitespace (useful for dragged-in file paths). */
  trimQuotes?: boolean;
  /** Maximum accepted input length in characters (defaults to `MAX_TEXT_INPUT_CHARS`). */
  maxLength?: number;
  width?: number;
  compact?: boolean;
  layout?: LayoutTokens;
  isActive?: boolean;
  onChange?: (value: string) => void;
  onSubmit: (value: string) => void;
  onCancel: () => void;
}

/**
 * Trim whitespace and strip a single matching pair of surrounding single/double quotes
 * (e.g. paths dragged into macOS Terminal / iTerm2).
 */
export function stripSurroundingQuotes(raw: string): string {
  const trimmed = raw.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

/**
 * Show the trailing portion of `text` that fits within `maxCols` display columns,
 * prefixed with `…` when overflowed, without splitting grapheme clusters.
 */
export function sliceTailToWidth(text: string, maxCols: number, prefix = '…'): string {
  if (maxCols <= 0 || text.length === 0) {
    return '';
  }
  if (displayWidth(text) <= maxCols) {
    return text;
  }
  const prefixWidth = displayWidth(prefix);
  if (maxCols <= prefixWidth) {
    return prefix.slice(0, maxCols);
  }
  const budget = maxCols - prefixWidth;
  const graphemes = Array.from(segmentGraphemes(text));
  const kept: string[] = [];
  let used = 0;
  for (let i = graphemes.length - 1; i >= 0; i -= 1) {
    const g = graphemes[i]!;
    const gw = displayWidth(g);
    if (used + gw > budget) {
      break;
    }
    kept.push(g);
    used += gw;
  }
  kept.reverse();
  return `${prefix}${kept.join('')}`;
}

function stripControlChars(text: string, preserveNewlineAndTab: boolean): string {
  let out = '';
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    if (code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
      continue;
    }
    if (code < 0x20) {
      if (preserveNewlineAndTab && (code === 0x0a || code === 0x09)) {
        out += ch;
      }
      continue;
    }
    out += ch;
  }
  return out;
}

/**
 * Sanitize a pasted or typed chunk for `TextInputModal`.
 * - Preserves normalized `\n` and `\t` when `allowMultilinePaste` is enabled.
 * - Strips CR/LF when single-line paste occurs so dragged/pasted paths aren't dropped.
 */
function sanitizeInputChunk(raw: string, allowMultilinePaste: boolean): string {
  // Strip bracketed paste wrappers if a terminal emits them in raw mode.
  let cleaned = raw.replaceAll('\u001B[200~', '').replaceAll('\u001B[201~', '');
  if (cleaned.startsWith('[200~')) {
    cleaned = cleaned.slice(5);
  }
  if (cleaned.endsWith('[201~')) {
    cleaned = cleaned.slice(0, -5);
  }
  if (allowMultilinePaste) {
    cleaned = cleaned.replaceAll('\r\n', '\n').replaceAll('\r', '\n');
    return stripControlChars(cleaned, true);
  }
  return stripControlChars(cleaned, false);
}

export function TextInputModal({
  title,
  description,
  label = 'Value',
  initialValue = '',
  placeholder = '',
  confirmLabel = 'Submit',
  cancelLabel = 'Cancel',
  error = null,
  validate,
  allowMultilinePaste = false,
  trimQuotes = false,
  maxLength = MAX_TEXT_INPUT_CHARS,
  width = 76,
  compact = false,
  layout,
  isActive = true,
  onChange,
  onSubmit,
  onCancel,
}: TextInputModalProps): React.ReactElement {
  const tokens = resolveLayoutTokens(layout, width, compact);
  const [value, setValue] = useState<string>(initialValue);
  const [localError, setLocalError] = useState<string | null>(null);
  const valueRef = useRef<string>(value);
  valueRef.current = value;

  useAcquireInputLock(isActive);

  const updateValue = (next: string) => {
    valueRef.current = next;
    setValue(next);
    if (localError !== null) {
      setLocalError(null);
    }
    onChange?.(next);
  };

  const appendInput = (chunk: string) => {
    if (chunk.length === 0) {
      return;
    }
    if (valueRef.current.length + chunk.length > maxLength) {
      setLocalError(`Input exceeds maximum length (${maxLength} characters).`);
      return;
    }
    updateValue(valueRef.current + chunk);
  };

  useSafeInput(
    (input, key) => {
      if (key.escape) {
        onCancel();
        return;
      }

      if (key.ctrl && (input === 'u' || input === 'U')) {
        updateValue('');
        return;
      }

      if (key.return) {
        const finalValue = trimQuotes ? stripSurroundingQuotes(valueRef.current) : valueRef.current;
        if (validate) {
          const validationError = validate(finalValue);
          if (validationError) {
            setLocalError(validationError);
            return;
          }
        }
        setLocalError(null);
        onSubmit(finalValue);
        return;
      }

      if (isBackspaceKey(input, key)) {
        updateValue(removeLastGrapheme(valueRef.current));
        return;
      }

      if (
        key.ctrl ||
        key.meta ||
        key.tab ||
        key.upArrow ||
        key.downArrow ||
        key.leftArrow ||
        key.rightArrow ||
        key.pageUp ||
        key.pageDown
      ) {
        return;
      }

      if (isPrintableInput(input, key)) {
        appendInput(sanitizeInputChunk(input, allowMultilinePaste));
        return;
      }

      // Multi-character pasted chunks (or multiline paste chunks containing CR/LF/tab)
      // are rejected by `isPrintableInput` because of control-char regex; accept and normalize them.
      if (input.length > 0 && (allowMultilinePaste || input.length > 1)) {
        appendInput(sanitizeInputChunk(input, allowMultilinePaste));
      }
    },
    { isActive, allowWhenLocked: true },
  );

  const effectiveError = localError ?? error;
  const labelPrefix = label ? `${label}: ` : '';
  const innerWidth = Math.max(20, width - 2 - tokens.cardPaddingX * 2);

  // Flatten CR/LF/tabs for single-row visual display while preserving raw pasted content in state.
  const displayRaw = value.replace(/\r?\n/g, '↵').replace(/\t/g, ' ');
  const lineCount = value.length > 0 ? value.split('\n').length : 0;
  const metaBadge =
    allowMultilinePaste && value.length > 0
      ? ` (${value.length} chars${lineCount > 1 ? ` · ${lineCount} lines` : ''})`
      : '';
  const fieldBudget = Math.max(
    12,
    innerWidth - displayWidth(labelPrefix) - displayWidth(metaBadge) - 2,
  );
  const visibleValue = sliceTailToWidth(displayRaw, fieldBudget);
  const visiblePlaceholder = placeholder ? sliceTailToWidth(placeholder, fieldBudget) : '';

  const borderColor = effectiveError ? TUI_COLORS.borderDanger : TUI_COLORS.borderActive;
  const rowGap = tokens.compact ? 0 : 1;

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={borderColor}
      paddingX={tokens.cardPaddingX}
      paddingY={tokens.compact ? 0 : 1}
      marginTop={tokens.sectionGap}
    >
      <Text bold color={TUI_COLORS.accent} wrap="truncate-end">
        {title}
      </Text>

      {description ? (
        <Box marginTop={rowGap}>
          <Text color={TUI_COLORS.muted} wrap="truncate-end">
            {description}
          </Text>
        </Box>
      ) : null}

      <Box marginTop={rowGap}>
        <Text wrap="truncate-end">
          {labelPrefix ? <Text color={TUI_COLORS.muted}>{labelPrefix}</Text> : null}
          {value.length > 0 ? (
            <Text bold color={TUI_COLORS.selected}>
              {visibleValue}_
            </Text>
          ) : (
            <>
              <Text bold color={TUI_COLORS.selected}>
                _
              </Text>
              {visiblePlaceholder ? (
                <Text color={TUI_COLORS.muted}> {visiblePlaceholder}</Text>
              ) : null}
            </>
          )}
          {metaBadge ? <Text color={TUI_COLORS.muted}>{metaBadge}</Text> : null}
        </Text>
      </Box>

      {effectiveError ? (
        <Box marginTop={rowGap}>
          <Text color={TUI_COLORS.danger} wrap="truncate-end">
            ❌ {effectiveError}
          </Text>
        </Box>
      ) : null}

      <Box marginTop={rowGap}>
        <Text color={TUI_COLORS.muted} wrap="truncate-end">
          Enter {confirmLabel} · ^U Clear · Backspace Delete · Esc {cancelLabel}
        </Text>
      </Box>
    </Box>
  );
}
