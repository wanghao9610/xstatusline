import React, { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import { Box, Text, useApp } from 'ink';
import type { ClipboardProvider } from '../commands/clipboard.js';
import { resolveUpdateSettings, type StatuslineConfig } from '../config/schema.js';
import { loadConfigSafe, saveConfig } from '../config/store.js';
import type { HarnessInstallStatus } from '../core/types.js';
import { APP_VERSION } from '../core/version.js';
import { detectAllHarnesses } from '../installers/manager.js';
import {
  checkForUpdates,
  isNewerVersion,
  maybeScheduleBackgroundUpdate,
  readUpdateState,
  type executeUpdate,
  type UpdateCheckResult,
} from '../update/updater.js';
import { ColorMenu } from './components/ColorMenu.js';
import { ConfirmModal } from './components/ConfirmModal.js';
import { GlobalOverridesMenu } from './components/GlobalOverridesMenu.js';
import { HarnessOverridesMenu } from './components/HarnessOverridesMenu.js';
import { InstallMenu } from './components/InstallMenu.js';
import { ItemsEditor } from './components/ItemsEditor.js';
import { LineSelector } from './components/LineSelector.js';
import { MainMenu, type MainMenuActionId } from './components/MainMenu.js';
import { PowerlineSetup } from './components/PowerlineSetup.js';
import { StatusLinePreview } from './components/StatusLinePreview.js';
import { TerminalOptionsMenu } from './components/TerminalOptionsMenu.js';
import { TransferMenu } from './components/TransferMenu.js';
import { UpdateModal } from './components/UpdateModal.js';
import { InputLockProvider, useSafeInput } from './hooks/useSafeInput.js';
import { useTerminalSize } from './hooks/useTerminalSize.js';
import { HARNESS_META, resetHarnessOverride } from './state/scope-helpers.js';
import { createInitialTuiState, tuiReducer, type ToastMessage } from './state/store.js';
import {
  TUI_COLORS,
  getLayoutTokens,
  getToastStyle,
  resolveHeroRows,
  type BrandHeroMode,
} from './style/layout.js';

export interface AppProps {
  initialConfig?: StatuslineConfig;
  initialConfigError?: boolean;
  configWarnings?: string[];
  configPath?: string;
  homeDir?: string;
  clipboard?: ClipboardProvider;
  checkUpdatesImpl?: typeof checkForUpdates;
  executeUpdateImpl?: typeof executeUpdate;
  onExit?: () => void;
}

/**
 * Root TUI shell managing screen routing, scope state, and two-tier global hotkeys:
 * - Always-active (`allowWhenLocked: true`): `Ctrl+S` (save) and `Ctrl+C` (unsaved-changes guard).
 * - Unlocked-only (`allowWhenLocked: false`): `Tab`, `1-5`, `v`, `w` for live preview controls.
 *
 * When a top-level confirmation modal (`exitConfirmOpen` / `resetScopeConfirmOpen` /
 * `overwriteCorruptConfirm`) opens, the active screen stays mounted inside `display="none"` with
 * `isActive={false}` so cancelling ("Keep Editing") restores every screen's local cursor and
 * sub-modal state intact.
 */
function AppShell({
  initialConfig,
  initialConfigError,
  configWarnings,
  configPath,
  homeDir,
  clipboard,
  checkUpdatesImpl,
  executeUpdateImpl,
  onExit,
}: AppProps): React.ReactElement {
  const { exit } = useApp();
  const { columns, rows } = useTerminalSize();
  const layout = getLayoutTokens(columns, rows);

  // Load config once on startup so `hasError` and `warnings` stay consistent without double reads.
  const initialLoadRef = useRef<{
    config: StatuslineConfig;
    hasError: boolean;
    warnings: string[];
  } | null>(null);
  if (initialLoadRef.current === null) {
    if (initialConfig) {
      initialLoadRef.current = {
        config: initialConfig,
        hasError: Boolean(initialConfigError),
        warnings: configWarnings ? [...configWarnings] : [],
      };
    } else {
      const loaded = loadConfigSafe({ configPath });
      initialLoadRef.current = {
        config: loaded.config,
        hasError: initialConfigError ?? loaded.hasError,
        warnings: configWarnings ?? loaded.warnings,
      };
    }
  }

  // Track whether the on-disk config loaded with parse/schema warnings or was replaced via
  // TUI import so the next save automatically creates a `.bak` backup before overwriting.
  const loadedWithWarningsRef = useRef(
    initialLoadRef.current.hasError || initialLoadRef.current.warnings.length > 0,
  );
  const backupOnNextSaveRef = useRef(false);

  const [configHasError, setConfigHasError] = useState<boolean>(
    () => initialLoadRef.current!.hasError,
  );
  const [overwriteCorruptConfirm, setOverwriteCorruptConfirm] = useState<{
    exitAfter: boolean;
  } | null>(null);

  const [state, dispatch] = useReducer(tuiReducer, undefined, () => {
    const initial = initialLoadRef.current!;
    if (initial.warnings.length > 0) {
      return createInitialTuiState(initial.config, {
        kind: 'warn',
        text: initial.warnings[0],
      });
    }
    return createInitialTuiState(initial.config);
  });
  const [exitConfirmOpen, setExitConfirmOpen] = useState(false);
  const [resetScopeConfirmOpen, setResetScopeConfirmOpen] = useState(false);
  const [updateModalOpen, setUpdateModalOpen] = useState(false);
  const [updateCheckResult, setUpdateCheckResult] = useState<UpdateCheckResult | null>(null);
  const [updateNotice, setUpdateNotice] = useState<{
    latestVersion: string;
    currentVersion: string;
  } | null>(null);
  const [harnessStatuses, setHarnessStatuses] = useState<HarnessInstallStatus[]>([]);

  const doExit = useCallback(() => {
    onExit?.();
    exit();
  }, [exit, onExit]);

  const setInputLocked = useCallback((locked: boolean) => {
    dispatch({ type: 'SET_INPUT_LOCKED', locked });
  }, []);

  const setToast = useCallback((toast: ToastMessage | null) => {
    dispatch({ type: 'SET_TOAST', toast });
  }, []);

  const executeSave = useCallback(
    (exitAfter: boolean, forceBackup = false) => {
      try {
        const res = saveConfig(state.draftConfig, {
          configPath,
          backup:
            forceBackup ||
            configHasError ||
            loadedWithWarningsRef.current ||
            backupOnNextSaveRef.current,
        });
        setConfigHasError(false);
        loadedWithWarningsRef.current = false;
        backupOnNextSaveRef.current = false;
        dispatch({
          type: 'MARK_SAVED',
          config: state.draftConfig,
          toastText: res.backupPath
            ? `Saved (.bak created) to ${res.path}`
            : `Saved to ${res.path}`,
        });
        if (exitAfter) {
          doExit();
        }
      } catch (err) {
        setToast({
          kind: 'error',
          text: `Failed to save: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    },
    [configHasError, configPath, doExit, setToast, state.draftConfig],
  );

  const handleSave = useCallback(
    (exitAfter: boolean) => {
      if (configHasError) {
        setOverwriteCorruptConfirm({ exitAfter });
        return;
      }
      executeSave(exitAfter);
    },
    [configHasError, executeSave],
  );

  // Pre-detect harnesses once in the background so MainMenu displays live counts
  useEffect(() => {
    let cancelled = false;
    void detectAllHarnesses({ homeDir })
      .then((detected) => {
        if (!cancelled) {
          setHarnessStatuses(detected);
        }
      })
      .catch(() => {
        // Non-fatal background probe; InstallMenu surfaces errors interactively if needed.
      });
    return () => {
      cancelled = true;
    };
  }, [homeDir]);

  // Non-blocking startup update check (honors update.mode, cache TTL, and NO_NETWORK/CI/test guards)
  useEffect(() => {
    let cancelled = false;
    const settings = resolveUpdateSettings(initialLoadRef.current?.config.update);
    if (settings.mode === 'off') {
      return;
    }

    // Surface recent background auto-update success if binary has not been restarted yet
    if (!checkUpdatesImpl) {
      const cached = readUpdateState();
      if (
        cached.lastAutoUpdateStatus === 'success' &&
        cached.lastAutoUpdateTo &&
        isNewerVersion(cached.lastAutoUpdateTo, APP_VERSION)
      ) {
        setToast({
          kind: 'success',
          text: `Auto-updated to v${cached.lastAutoUpdateTo} — restart xsl to apply`,
        });
      }
    }

    const checkFn = checkUpdatesImpl ?? checkForUpdates;
    void checkFn({
      currentVersion: APP_VERSION,
      channel: settings.channel,
      checkIntervalHours: settings.checkIntervalHours,
      force: false,
      isAutomatic: true,
    })
      .then((res) => {
        if (cancelled) return;
        setUpdateCheckResult(res);
        if (res.updateAvailable && res.latestVersion) {
          setUpdateNotice({
            latestVersion: res.latestVersion,
            currentVersion: res.currentVersion,
          });
          if (settings.mode === 'auto' && res.install.canAutoUpdate && !checkUpdatesImpl) {
            maybeScheduleBackgroundUpdate({
              config: initialLoadRef.current?.config,
              configPath,
              onlyWhenAuto: true,
            });
          }
        }
      })
      .catch(() => {
        // Never disrupt TUI startup on background update check failure.
      });

    return () => {
      cancelled = true;
    };
  }, [checkUpdatesImpl, configPath, setToast]);

  // Always-active global hotkeys: Ctrl+S (save) and Ctrl+C (safe exit guard)
  useSafeInput(
    (input, key) => {
      if (key.ctrl && (input === 's' || input === 'S')) {
        if (!overwriteCorruptConfirm) {
          handleSave(false);
        }
        return;
      }
      if (key.ctrl && (input === 'c' || input === 'C')) {
        if (state.isDirty && !exitConfirmOpen) {
          setExitConfirmOpen(true);
        } else {
          doExit();
        }
      }
    },
    { isActive: true, allowWhenLocked: true, inputLocked: state.inputLocked },
  );

  // Global preview hotkeys (automatically disabled whenever inputLocked is true!)
  useSafeInput(
    (input, key) => {
      if (
        exitConfirmOpen ||
        resetScopeConfirmOpen ||
        overwriteCorruptConfirm !== null ||
        updateModalOpen
      ) {
        return;
      }
      if (key.tab) {
        dispatch({ type: 'CYCLE_PREVIEW_HARNESS' });
        return;
      }
      if (input === '1') {
        dispatch({ type: 'SET_PREVIEW_HARNESS', harness: 'claude' });
        return;
      }
      if (input === '2') {
        dispatch({ type: 'SET_PREVIEW_HARNESS', harness: 'agy' });
        return;
      }
      if (input === '3') {
        dispatch({ type: 'SET_PREVIEW_HARNESS', harness: 'grok' });
        return;
      }
      if (input === '4') {
        dispatch({ type: 'SET_PREVIEW_HARNESS', harness: 'codex' });
        return;
      }
      if (input === '5') {
        dispatch({ type: 'SET_PREVIEW_HARNESS', harness: 'pi' });
        return;
      }
      if (input === 'v') {
        dispatch({ type: 'TOGGLE_COMPARE_ALL' });
        return;
      }
      if (input === 'w') {
        dispatch({ type: 'CYCLE_PREVIEW_WIDTH' });
      }
    },
    { isActive: true, allowWhenLocked: false, inputLocked: state.inputLocked },
  );

  const handleMainMenuSelect = (action: MainMenuActionId) => {
    setToast(null);
    switch (action) {
      case 'edit-lines':
        dispatch({ type: 'NAVIGATE', screen: { name: 'lines' } });
        break;
      case 'edit-colors':
        dispatch({ type: 'NAVIGATE', screen: { name: 'colors', lineIndex: 0 } });
        break;
      case 'powerline':
        dispatch({ type: 'NAVIGATE', screen: { name: 'powerline' } });
        break;
      case 'terminal':
        dispatch({ type: 'NAVIGATE', screen: { name: 'terminal' } });
        break;
      case 'global-overrides':
        dispatch({ type: 'NAVIGATE', screen: { name: 'global-overrides' } });
        break;
      case 'harness-overrides':
        dispatch({ type: 'NAVIGATE', screen: { name: 'harness-overrides' } });
        break;
      case 'install':
        dispatch({ type: 'NAVIGATE', screen: { name: 'install' } });
        break;
      case 'transfer':
        dispatch({ type: 'NAVIGATE', screen: { name: 'transfer' } });
        break;
      case 'reset-scope':
        if (state.activeScope !== 'global') {
          setResetScopeConfirmOpen(true);
        }
        break;
      case 'return-global':
        dispatch({ type: 'SET_SCOPE', scope: 'global' });
        break;
      case 'save-exit':
        handleSave(true);
        break;
      case 'exit':
        doExit();
        break;
      case 'exit-discard':
        if (state.isDirty) {
          setExitConfirmOpen(true);
        } else {
          doExit();
        }
        break;
    }
  };

  const handleConfigChange = (next: StatuslineConfig) => {
    dispatch({ type: 'SET_DRAFT', config: next });
  };

  const handleImportedConfig = useCallback((imported: StatuslineConfig) => {
    backupOnNextSaveRef.current = true;
    dispatch({ type: 'SET_DRAFT', config: imported });
  }, []);

  const hasModal =
    exitConfirmOpen || resetScopeConfirmOpen || overwriteCorruptConfirm !== null || updateModalOpen;
  const contentWidth = layout.maxContentWidth;
  const heroMode: BrandHeroMode = state.screen.name === 'main' ? 'auto' : 'compact';
  const heroRows = resolveHeroRows(heroMode, contentWidth, rows, state.compareAll);
  const toastStyle = state.toast ? getToastStyle(state.toast.kind) : null;
  const colorsReturnTo =
    state.screen.name === 'colors' ? (state.screen.returnTo ?? 'main') : 'main';

  return (
    <InputLockProvider inputLocked={state.inputLocked} setInputLocked={setInputLocked}>
      <Box flexDirection="column" paddingX={layout.pagePaddingX} paddingY={layout.pagePaddingY}>
        <StatusLinePreview
          draftConfig={state.draftConfig}
          activeScope={state.activeScope}
          previewHarness={state.previewHarness}
          compareAll={state.compareAll}
          previewWidthMode={state.previewWidthMode}
          terminalColumns={columns}
          isDirty={state.isDirty}
          compact={layout.compact}
          layout={layout}
          heroMode={heroMode}
        />

        {configHasError ? (
          <Box marginTop={layout.sectionGap}>
            <Text bold color={TUI_COLORS.warn} wrap="truncate-end">
              ⚠ Invalid settings.json loaded with defaults — fix manually or confirm Ctrl+S to
              overwrite
            </Text>
          </Box>
        ) : null}

        {state.toast && toastStyle ? (
          <Box marginTop={layout.sectionGap}>
            <Text bold color={toastStyle.color} wrap="truncate-end">
              {toastStyle.icon} {state.toast.text}
            </Text>
          </Box>
        ) : null}

        {exitConfirmOpen ? (
          <ConfirmModal
            title="❗ Unsaved Changes"
            message="You have unsaved configuration changes. Discard them and exit?"
            confirmLabel="Discard & Exit"
            cancelLabel="Keep Editing"
            tone="warn"
            compact={layout.compact}
            layout={layout}
            onConfirm={() => {
              setExitConfirmOpen(false);
              doExit();
            }}
            onCancel={() => setExitConfirmOpen(false)}
          />
        ) : overwriteCorruptConfirm ? (
          <ConfirmModal
            title="⚠ Overwrite Invalid settings.json?"
            message="Your existing settings.json failed to parse or validate and defaults were loaded. Overwrite it with the current configuration? A .bak backup of the original file will be created first."
            confirmLabel="Backup (.bak) & Overwrite"
            cancelLabel="Cancel"
            tone="danger"
            compact={layout.compact}
            layout={layout}
            onConfirm={() => {
              const { exitAfter } = overwriteCorruptConfirm;
              setOverwriteCorruptConfirm(null);
              executeSave(exitAfter, true);
            }}
            onCancel={() => setOverwriteCorruptConfirm(null)}
          />
        ) : resetScopeConfirmOpen && state.activeScope !== 'global' ? (
          <ConfirmModal
            title={`🔄 Reset ${HARNESS_META[state.activeScope].displayName} Overrides?`}
            message={`Remove all dedicated overrides for "${state.activeScope}" and inherit Global settings?`}
            confirmLabel="Reset All Overrides"
            cancelLabel="Cancel"
            tone="warn"
            compact={layout.compact}
            layout={layout}
            onConfirm={() => {
              if (state.activeScope !== 'global') {
                handleConfigChange(resetHarnessOverride(state.draftConfig, state.activeScope));
                setToast({
                  kind: 'success',
                  text: `Reset overrides for ${state.activeScope}`,
                });
              }
              setResetScopeConfirmOpen(false);
            }}
            onCancel={() => setResetScopeConfirmOpen(false)}
          />
        ) : updateModalOpen ? (
          <UpdateModal
            config={state.draftConfig}
            initialCheck={updateCheckResult}
            width={contentWidth}
            compact={layout.compact}
            layout={layout}
            isActive={updateModalOpen}
            checkUpdatesImpl={checkUpdatesImpl}
            executeUpdateImpl={executeUpdateImpl}
            onChangeConfig={handleConfigChange}
            onNotify={setToast}
            onCheckComplete={(res) => {
              setUpdateCheckResult(res);
              if (res.updateAvailable && res.latestVersion) {
                setUpdateNotice({
                  latestVersion: res.latestVersion,
                  currentVersion: res.currentVersion,
                });
              } else {
                setUpdateNotice(null);
              }
            }}
            onClose={() => setUpdateModalOpen(false)}
          />
        ) : null}

        <Box display={hasModal ? 'none' : 'flex'} flexDirection="column">
          {state.screen.name === 'main' ? (
            <MainMenu
              config={state.draftConfig}
              activeScope={state.activeScope}
              isDirty={state.isDirty}
              harnessStatuses={harnessStatuses}
              updateNotice={updateNotice}
              width={contentWidth}
              compact={layout.compact}
              layout={layout}
              heroRows={heroRows}
              isActive={!hasModal}
              onSelect={handleMainMenuSelect}
              onOpenUpdate={() => setUpdateModalOpen(true)}
              onReturnGlobal={() => dispatch({ type: 'SET_SCOPE', scope: 'global' })}
            />
          ) : state.screen.name === 'lines' ? (
            <LineSelector
              config={state.draftConfig}
              scope={state.activeScope}
              maxVisible={layout.listMaxVisible}
              width={contentWidth}
              compact={layout.compact}
              layout={layout}
              isActive={!hasModal}
              onChangeConfig={handleConfigChange}
              onSelectLine={(lineIndex) =>
                dispatch({ type: 'NAVIGATE', screen: { name: 'items', lineIndex } })
              }
              onEditLineColors={(lineIndex) =>
                dispatch({
                  type: 'NAVIGATE',
                  screen: { name: 'colors', lineIndex, returnTo: 'lines' },
                })
              }
              onBack={() => dispatch({ type: 'NAVIGATE', screen: { name: 'main' } })}
            />
          ) : state.screen.name === 'items' ? (
            <ItemsEditor
              config={state.draftConfig}
              scope={state.activeScope}
              lineIndex={state.screen.lineIndex}
              maxVisible={layout.listMaxVisible}
              width={contentWidth}
              compact={layout.compact}
              layout={layout}
              isActive={!hasModal}
              onChangeConfig={handleConfigChange}
              onBack={() => dispatch({ type: 'NAVIGATE', screen: { name: 'lines' } })}
            />
          ) : state.screen.name === 'colors' ? (
            <ColorMenu
              config={state.draftConfig}
              scope={state.activeScope}
              initialLineIndex={state.screen.lineIndex}
              maxVisible={layout.listMaxVisible}
              width={contentWidth}
              compact={layout.compact}
              layout={layout}
              isActive={!hasModal}
              onChangeConfig={handleConfigChange}
              onBack={() =>
                dispatch({
                  type: 'NAVIGATE',
                  screen: { name: colorsReturnTo },
                })
              }
            />
          ) : state.screen.name === 'powerline' ? (
            <PowerlineSetup
              config={state.draftConfig}
              scope={state.activeScope}
              width={contentWidth}
              compact={layout.compact}
              layout={layout}
              isActive={!hasModal}
              onChangeConfig={handleConfigChange}
              onBack={() => dispatch({ type: 'NAVIGATE', screen: { name: 'main' } })}
            />
          ) : state.screen.name === 'terminal' ? (
            <TerminalOptionsMenu
              config={state.draftConfig}
              scope={state.activeScope}
              width={contentWidth}
              compact={layout.compact}
              layout={layout}
              isActive={!hasModal}
              onChangeConfig={handleConfigChange}
              onOpenUpdate={() => setUpdateModalOpen(true)}
              onBack={() => dispatch({ type: 'NAVIGATE', screen: { name: 'main' } })}
            />
          ) : state.screen.name === 'global-overrides' ? (
            <GlobalOverridesMenu
              config={state.draftConfig}
              scope={state.activeScope}
              width={contentWidth}
              compact={layout.compact}
              layout={layout}
              isActive={!hasModal}
              onChangeConfig={handleConfigChange}
              onBack={() => dispatch({ type: 'NAVIGATE', screen: { name: 'main' } })}
            />
          ) : state.screen.name === 'harness-overrides' ? (
            <HarnessOverridesMenu
              config={state.draftConfig}
              activeScope={state.activeScope}
              homeDir={homeDir}
              width={contentWidth}
              compact={layout.compact}
              layout={layout}
              isActive={!hasModal}
              onSelectScope={(scope) => {
                dispatch({ type: 'SET_SCOPE', scope });
                dispatch({ type: 'NAVIGATE', screen: { name: 'main' } });
              }}
              onChangeConfig={handleConfigChange}
              onOpenHostParams={(harnessId) =>
                dispatch({
                  type: 'NAVIGATE',
                  screen: {
                    name: 'install',
                    hostParamsHarness: harnessId,
                    returnTo: 'harness-overrides',
                  },
                })
              }
              onBack={() => dispatch({ type: 'NAVIGATE', screen: { name: 'main' } })}
            />
          ) : state.screen.name === 'transfer' ? (
            <TransferMenu
              config={state.draftConfig}
              isDirty={state.isDirty}
              homeDir={homeDir}
              width={contentWidth}
              compact={layout.compact}
              layout={layout}
              isActive={!hasModal}
              clipboard={clipboard}
              onImportConfig={(imported) => {
                handleImportedConfig(imported);
              }}
              onNotify={setToast}
              onBack={() => dispatch({ type: 'NAVIGATE', screen: { name: 'main' } })}
            />
          ) : (
            <InstallMenu
              config={state.draftConfig}
              homeDir={homeDir}
              configPath={configPath}
              initialHostParamsHarness={
                state.screen.name === 'install' ? state.screen.hostParamsHarness : undefined
              }
              width={contentWidth}
              compact={layout.compact}
              layout={layout}
              isActive={!hasModal}
              onImportConfig={(imported) => {
                handleImportedConfig(imported);
              }}
              onNotify={setToast}
              onStatusesUpdated={setHarnessStatuses}
              onBack={() =>
                dispatch({
                  type: 'NAVIGATE',
                  screen: {
                    name:
                      state.screen.name === 'install' ? (state.screen.returnTo ?? 'main') : 'main',
                  },
                })
              }
            />
          )}
        </Box>
      </Box>
    </InputLockProvider>
  );
}

export function App(props: AppProps): React.ReactElement {
  return <AppShell {...props} />;
}
