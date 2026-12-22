import type { StatuslineConfig } from '../../config/schema.js';
import type { PrimaryHarnessId } from '../../core/types.js';
import type { ConfigScope } from './scope-helpers.js';

export type PreviewWidthMode = 'auto' | 120 | 80 | 60;

export const PREVIEW_WIDTH_MODES: readonly PreviewWidthMode[] = ['auto', 120, 80, 60];

export type TuiScreen =
  | { name: 'main' }
  | { name: 'lines' }
  | { name: 'items'; lineIndex: number }
  | { name: 'colors'; lineIndex: number; returnTo?: 'main' | 'lines' }
  | { name: 'powerline' }
  | { name: 'terminal' }
  | { name: 'global-overrides' }
  | { name: 'harness-overrides' }
  | {
      name: 'install';
      hostParamsHarness?: PrimaryHarnessId;
      returnTo?: 'main' | 'harness-overrides';
    }
  | { name: 'transfer' };

export interface ToastMessage {
  kind: 'success' | 'info' | 'warn' | 'error';
  text: string;
}

export interface TuiState {
  draftConfig: StatuslineConfig;
  savedConfig: StatuslineConfig;
  isDirty: boolean;
  activeScope: ConfigScope;
  previewHarness: PrimaryHarnessId;
  compareAll: boolean;
  previewWidthMode: PreviewWidthMode;
  screen: TuiScreen;
  toast: ToastMessage | null;
  inputLocked: boolean;
}

export type TuiAction =
  | { type: 'SET_DRAFT'; config: StatuslineConfig }
  | { type: 'UPDATE_DRAFT'; updater: (draft: StatuslineConfig) => StatuslineConfig }
  | { type: 'MARK_SAVED'; config: StatuslineConfig; toastText?: string }
  | { type: 'SET_SCOPE'; scope: ConfigScope }
  | { type: 'SET_PREVIEW_HARNESS'; harness: PrimaryHarnessId }
  | { type: 'CYCLE_PREVIEW_HARNESS' }
  | { type: 'TOGGLE_COMPARE_ALL' }
  | { type: 'CYCLE_PREVIEW_WIDTH' }
  | { type: 'NAVIGATE'; screen: TuiScreen }
  | { type: 'SET_TOAST'; toast: ToastMessage | null }
  | { type: 'SET_INPUT_LOCKED'; locked: boolean };

const PREVIEW_ORDER: readonly PrimaryHarnessId[] = ['claude', 'agy', 'grok', 'codex', 'pi'];

/**
 * Key-order-independent deep equality that ignores `undefined` object properties,
 * matching JSON serialization semantics without false dirty flags on key reorder.
 */
function deepEqualIgnoringUndefined(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) {
    return true;
  }
  if (typeof a !== typeof b || a === null || b === null) {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
      return false;
    }
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqualIgnoringUndefined(a[i], b[i])) {
        return false;
      }
    }
    return true;
  }
  if (typeof a === 'object' && typeof b === 'object') {
    const recA = a as Record<string, unknown>;
    const recB = b as Record<string, unknown>;
    const keysA = Object.keys(recA).filter((k) => recA[k] !== undefined);
    const keysB = Object.keys(recB).filter((k) => recB[k] !== undefined);
    if (keysA.length !== keysB.length) {
      return false;
    }
    for (const key of keysA) {
      if (!Object.prototype.hasOwnProperty.call(recB, key)) {
        return false;
      }
      if (!deepEqualIgnoringUndefined(recA[key], recB[key])) {
        return false;
      }
    }
    return true;
  }
  return false;
}

export function configsEqual(a: StatuslineConfig, b: StatuslineConfig): boolean {
  return deepEqualIgnoringUndefined(a, b);
}

export function createInitialTuiState(
  initialConfig: StatuslineConfig,
  initialToast: ToastMessage | null = null,
): TuiState {
  const cloned = structuredClone(initialConfig);
  return {
    draftConfig: cloned,
    savedConfig: structuredClone(initialConfig),
    isDirty: false,
    activeScope: 'global',
    previewHarness: 'claude',
    compareAll: false,
    previewWidthMode: 'auto',
    screen: { name: 'main' },
    toast: initialToast,
    inputLocked: false,
  };
}

function clearStaleSavedToast(toast: ToastMessage | null, isDirty: boolean): ToastMessage | null {
  if (
    isDirty &&
    toast?.kind === 'success' &&
    (toast.text.startsWith('Saved to ') || toast.text.startsWith('Saved ('))
  ) {
    return null;
  }
  return toast;
}

export function tuiReducer(state: TuiState, action: TuiAction): TuiState {
  switch (action.type) {
    case 'SET_DRAFT': {
      const nextDraft = structuredClone(action.config);
      const isDirty = !configsEqual(nextDraft, state.savedConfig);
      return {
        ...state,
        draftConfig: nextDraft,
        isDirty,
        toast: clearStaleSavedToast(state.toast, isDirty),
      };
    }

    case 'UPDATE_DRAFT': {
      const nextDraft = action.updater(state.draftConfig);
      const isDirty = !configsEqual(nextDraft, state.savedConfig);
      return {
        ...state,
        draftConfig: nextDraft,
        isDirty,
        toast: clearStaleSavedToast(state.toast, isDirty),
      };
    }

    case 'MARK_SAVED': {
      const saved = structuredClone(action.config);
      return {
        ...state,
        draftConfig: structuredClone(saved),
        savedConfig: saved,
        isDirty: false,
        toast: action.toastText ? { kind: 'success', text: action.toastText } : state.toast,
      };
    }

    case 'SET_SCOPE': {
      return {
        ...state,
        activeScope: action.scope,
        previewHarness: action.scope === 'global' ? state.previewHarness : action.scope,
      };
    }

    case 'SET_PREVIEW_HARNESS': {
      return {
        ...state,
        previewHarness: action.harness,
        compareAll: false,
      };
    }

    case 'CYCLE_PREVIEW_HARNESS': {
      const idx = PREVIEW_ORDER.indexOf(state.previewHarness);
      const next = PREVIEW_ORDER[(idx + 1) % PREVIEW_ORDER.length];
      return {
        ...state,
        previewHarness: next,
        compareAll: false,
      };
    }

    case 'TOGGLE_COMPARE_ALL': {
      return {
        ...state,
        compareAll: !state.compareAll,
      };
    }

    case 'CYCLE_PREVIEW_WIDTH': {
      const idx = PREVIEW_WIDTH_MODES.indexOf(state.previewWidthMode);
      const next = PREVIEW_WIDTH_MODES[(idx + 1) % PREVIEW_WIDTH_MODES.length];
      return {
        ...state,
        previewWidthMode: next,
      };
    }

    case 'NAVIGATE': {
      return {
        ...state,
        screen: action.screen,
        toast: null,
      };
    }

    case 'SET_TOAST': {
      return {
        ...state,
        toast: action.toast,
      };
    }

    case 'SET_INPUT_LOCKED': {
      if (state.inputLocked === action.locked) {
        return state;
      }
      return {
        ...state,
        inputLocked: action.locked,
      };
    }
  }
}
