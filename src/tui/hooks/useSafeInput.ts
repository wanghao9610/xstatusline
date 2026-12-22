import React, {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useInput, type Key } from 'ink';

export interface InputLockContextValue {
  inputLocked: boolean;
  setInputLocked: (locked: boolean) => void;
  acquireLock: () => void;
  releaseLock: () => void;
}

const InputLockContext = createContext<InputLockContextValue>({
  inputLocked: false,
  setInputLocked: () => {},
  acquireLock: () => {},
  releaseLock: () => {},
});

export interface InputLockProviderProps {
  inputLocked: boolean;
  setInputLocked: (locked: boolean) => void;
  children: React.ReactNode;
}

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/**
 * Provides a ref-counted global input lock context so nested/overlapping modals
 * (e.g. ConfirmModal over an active HexInputModal or WidgetConfigModal) never
 * prematurely unlock global hotkeys when the inner modal unmounts.
 */
export function InputLockProvider({
  inputLocked,
  setInputLocked,
  children,
}: InputLockProviderProps): React.ReactElement {
  const lockCountRef = useRef(0);
  const [internalLockCount, setInternalLockCount] = useState(0);
  const setInputLockedRef = useRef(setInputLocked);
  setInputLockedRef.current = setInputLocked;

  const acquireLock = useCallback(() => {
    lockCountRef.current += 1;
    setInternalLockCount(lockCountRef.current);
    if (lockCountRef.current === 1) {
      setInputLockedRef.current(true);
    }
  }, []);

  const releaseLock = useCallback(() => {
    if (lockCountRef.current <= 0) {
      return;
    }
    lockCountRef.current -= 1;
    setInternalLockCount(lockCountRef.current);
    if (lockCountRef.current === 0) {
      setInputLockedRef.current(false);
    }
  }, []);

  const effectiveLocked = inputLocked || internalLockCount > 0;
  const value = useMemo<InputLockContextValue>(
    () => ({
      inputLocked: effectiveLocked,
      setInputLocked,
      acquireLock,
      releaseLock,
    }),
    [effectiveLocked, setInputLocked, acquireLock, releaseLock],
  );

  return React.createElement(InputLockContext.Provider, { value }, children);
}

export function useInputLock(): InputLockContextValue {
  return useContext(InputLockContext);
}

/**
 * Acquire a ref-counted global input lock for the lifetime of an active text/search/hex/confirm
 * modal so global hotkeys (`Tab`, `v`, `w`, `1-5`) do not intercept typed characters.
 *
 * Uses `useLayoutEffect` so lock acquisition and release settle synchronously during commit
 * before Ink's passive `useInput` effects run — preventing a 2-hop passive-effect gap where
 * closing a modal could drop immediate follow-up keystrokes or opening a modal could leak keys.
 */
export function useAcquireInputLock(active: boolean): void {
  const { acquireLock, releaseLock } = useInputLock();
  useLayoutEffect(() => {
    if (!active) {
      return undefined;
    }
    acquireLock();
    return () => {
      releaseLock();
    };
  }, [active, acquireLock, releaseLock]);
}

export interface SafeInputOptions {
  /** Whether this listener is active at all. Defaults to `true`. */
  isActive?: boolean;
  /** Allow firing even while `inputLocked` is `true` (e.g. inside text inputs or Ctrl+S). */
  allowWhenLocked?: boolean;
  /** Optional explicit lock override (defaults to `InputLockContext.inputLocked`). */
  inputLocked?: boolean;
}

/**
 * Safe wrapper around Ink's `useInput` that automatically respects the global `inputLocked`
 * state when text/search/hex inputs are focused.
 */
export function useSafeInput(
  handler: (input: string, key: Key) => void,
  options: SafeInputOptions = {},
): void {
  const ctx = useInputLock();
  const locked = options.inputLocked ?? ctx.inputLocked;
  const isActive = (options.isActive ?? true) && (options.allowWhenLocked === true || !locked);

  useInput(handler, { isActive });
}

/**
 * Helper: detect whether a key event represents a standard backspace key across macOS/Linux/tests.
 * macOS terminals send ASCII DEL (`0x7F`), which Ink maps to `key.delete` rather than `key.backspace`.
 */
export function isBackspaceKey(input: string, key: Key): boolean {
  return key.backspace || key.delete || input === '\u007F' || input === '\u0008';
}

/**
 * Helper: detect whether a key event is a plain printable character suitable for text entry.
 */
export function isPrintableInput(input: string, key: Key): boolean {
  if (!input || key.ctrl || key.meta || key.escape || key.return || key.tab) {
    return false;
  }
  if (
    key.upArrow ||
    key.downArrow ||
    key.leftArrow ||
    key.rightArrow ||
    key.pageUp ||
    key.pageDown
  ) {
    return false;
  }
  if (isBackspaceKey(input, key)) {
    return false;
  }
  // Reject raw control characters
  return !/[\u0000-\u001F\u007F]/.test(input);
}

/**
 * Remove the last user-perceived grapheme cluster (preserving multi-codepoint emojis / ZWJ sequences).
 */
export function removeLastGrapheme(text: string): string {
  if (!text) {
    return '';
  }
  const segments = Array.from(graphemeSegmenter.segment(text), (s) => s.segment);
  segments.pop();
  return segments.join('');
}
