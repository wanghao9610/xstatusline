import os from 'node:os';
import path from 'node:path';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Box, Text } from 'ink';
import { createDefaultConfig } from '../../config/defaults.js';
import { importCcstatuslineFromFile } from '../../config/import-ccstatusline.js';
import type { StatuslineConfig } from '../../config/schema.js';
import {
  findCustomCommands,
  stripCustomCommands,
  type UnifiedImportResult,
} from '../../config/transfer.js';
import type {
  HarnessCommandMode,
  HarnessInstallStatus,
  InstallActionResult,
  PrimaryHarnessId,
} from '../../core/types.js';
import {
  applyInstall,
  applyUninstall,
  configUsesSkillsWidget,
  detectAllHarnesses,
  inspectClaudeSkillsHooks,
  inspectHostParams,
  planInstall,
  planUninstall,
  syncClaudeWidgetHooks,
  updateHostParams,
  type ClaudeSkillsHooksStatus,
  type HostStatuslineParams,
} from '../../installers/manager.js';
import { displayWidth, padRight, truncateAnsi } from '../../render/width.js';
import { useSafeInput } from '../hooks/useSafeInput.js';
import { HARNESS_META, getEffectiveConfigForScope } from '../state/scope-helpers.js';
import type { ToastMessage } from '../state/store.js';
import {
  TUI_COLORS,
  formatHarnessInstallBadge,
  makeDivider,
  resolveLayoutTokens,
  type LayoutTokens,
} from '../style/layout.js';
import { AlignedRow, computeColumnWidth, formatCycleValue } from './AlignedRow.js';
import { DoctorModal } from './DoctorModal.js';
import { ImportSecurityModal } from './ImportSecurityModal.js';
import { InstallDiffModal } from './InstallDiffModal.js';
import { KeyHintBar } from './KeyHintBar.js';

export interface InstallMenuProps {
  config?: StatuslineConfig;
  homeDir?: string;
  envPath?: string;
  configPath?: string;
  /** Optional harness whose Host Parameters sub-view should open immediately on mount. */
  initialHostParamsHarness?: PrimaryHarnessId;
  width?: number;
  compact?: boolean;
  layout?: LayoutTokens;
  isActive?: boolean;
  onImportConfig: (imported: StatuslineConfig, warnings: string[]) => void;
  onNotify: (toast: ToastMessage) => void;
  onStatusesUpdated?: (statuses: HarnessInstallStatus[]) => void;
  onBack: () => void;
}

const COMMAND_MODES: HarnessCommandMode[] = ['global', 'npx', 'local'];
const HARNESS_ORDER: readonly PrimaryHarnessId[] = ['claude', 'agy', 'grok', 'codex', 'pi'];
const COMMAND_MODE_LABELS: Record<HarnessCommandMode, string> = {
  global: 'global binary (xstatusline)',
  npx: 'npx (npx -y xstatusline@latest)',
  local: 'local build (node dist/cli.js)',
};

const CLAUDE_REFRESH_OPTIONS: ReadonlyArray<number | null> = [null, 1, 2, 5, 10, 30, 60];
const GROK_REFRESH_OPTIONS: readonly number[] = [1, 2, 5, 10, 30, 60, 300, 600];

const HARNESS_COL_WIDTH = 22;
const VERSION_COL_WIDTH = 15;
const STATUS_COL_WIDTH = 18;
const TABLE_COL_GAP = 2;

type PendingDiffAction =
  | { kind: 'install'; plans: InstallActionResult[] }
  | {
      kind: 'host-params';
      harnessId: 'claude' | 'agy' | 'grok' | 'pi';
      patch: HostStatuslineParams;
      plans: InstallActionResult[];
    }
  | { kind: 'claude-hooks'; plans: InstallActionResult[] };

interface HostParamsViewState {
  harnessId: PrimaryHarnessId;
  initialParams: HostStatuslineParams;
  draftParams: HostStatuslineParams;
  hooksStatus?: ClaudeSkillsHooksStatus;
  selectedRow: number;
}

function buildInitialDraftParams(
  harnessId: PrimaryHarnessId,
  inspected: HostStatuslineParams,
): HostStatuslineParams {
  if (harnessId === 'claude') {
    return {
      claudeRefreshInterval: inspected.claudeRefreshInterval ?? null,
      claudeHideVimModeIndicator: inspected.claudeHideVimModeIndicator ?? false,
    };
  }
  if (harnessId === 'agy') {
    return {
      agyStackWithDefault: inspected.agyStackWithDefault ?? false,
    };
  }
  if (harnessId === 'grok') {
    return {
      grokRefreshInterval: inspected.grokRefreshInterval ?? 60,
    };
  }
  if (harnessId === 'pi') {
    return {
      piRefreshInterval: inspected.piRefreshInterval ?? null,
    };
  }
  return {};
}

function createHostParamsViewState(
  harnessId: PrimaryHarnessId,
  homeDir?: string,
): HostParamsViewState {
  const inspected = harnessId === 'codex' ? {} : inspectHostParams(harnessId, { homeDir });
  const hooksStatus = harnessId === 'claude' ? inspectClaudeSkillsHooks({ homeDir }) : undefined;
  return {
    harnessId,
    initialParams: inspected,
    draftParams: buildInitialDraftParams(harnessId, inspected),
    hooksStatus,
    selectedRow: 0,
  };
}

function buildHostParamsPatch(view: HostParamsViewState): HostStatuslineParams {
  if (view.harnessId === 'claude') {
    const patch: HostStatuslineParams = {};
    const initRefresh = view.initialParams.claudeRefreshInterval ?? null;
    const draftRefresh = view.draftParams.claudeRefreshInterval ?? null;
    if (draftRefresh !== initRefresh) {
      patch.claudeRefreshInterval = draftRefresh;
    }
    const initHideVim = view.initialParams.claudeHideVimModeIndicator ?? false;
    const draftHideVim = view.draftParams.claudeHideVimModeIndicator ?? false;
    if (draftHideVim !== initHideVim) {
      patch.claudeHideVimModeIndicator = draftHideVim;
    }
    if (Object.keys(patch).length === 0) {
      return {
        claudeRefreshInterval: draftRefresh,
        claudeHideVimModeIndicator: draftHideVim,
      };
    }
    return patch;
  }
  if (view.harnessId === 'agy') {
    return { agyStackWithDefault: view.draftParams.agyStackWithDefault ?? false };
  }
  if (view.harnessId === 'grok') {
    return { grokRefreshInterval: view.draftParams.grokRefreshInterval ?? 60 };
  }
  if (view.harnessId === 'pi') {
    return { piRefreshInterval: view.draftParams.piRefreshInterval ?? null };
  }
  return {};
}

export function InstallMenu({
  config,
  homeDir,
  envPath,
  configPath,
  initialHostParamsHarness,
  width = 76,
  compact = false,
  layout,
  isActive = true,
  onImportConfig,
  onNotify,
  onStatusesUpdated,
  onBack,
}: InstallMenuProps): React.ReactElement {
  const [statuses, setStatuses] = useState<HarnessInstallStatus[]>([]);
  const [loading, setLoading] = useState(true);
  const [selectedIndex, setSelectedIndex] = useState(() => {
    const idx = initialHostParamsHarness ? HARNESS_ORDER.indexOf(initialHostParamsHarness) : -1;
    return idx >= 0 ? idx : 0;
  });
  const [commandMode, setCommandMode] = useState<HarnessCommandMode>('global');
  const [pendingAction, setPendingAction] = useState<PendingDiffAction | null>(null);
  const [hostParamsView, setHostParamsView] = useState<HostParamsViewState | null>(() =>
    initialHostParamsHarness ? createHostParamsViewState(initialHostParamsHarness, homeDir) : null,
  );
  const [pendingCcImport, setPendingCcImport] = useState<UnifiedImportResult | null>(null);
  const [doctorOpen, setDoctorOpen] = useState(false);

  const mountedRef = useRef(true);
  const busyRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const tokens = resolveLayoutTokens(layout, width, compact);
  const configuredCodexMode: 'mcp' | 'legacy' = config
    ? (getEffectiveConfigForScope(config, 'codex').codex?.mode ?? 'mcp')
    : 'mcp';

  const refreshStatuses = useCallback(async () => {
    if (mountedRef.current) {
      setLoading(true);
    }
    try {
      const detected = await detectAllHarnesses({ homeDir, envPath });
      if (mountedRef.current) {
        setStatuses(detected);
        onStatusesUpdated?.(detected);
      }
    } catch (err) {
      if (mountedRef.current) {
        onNotify({
          kind: 'error',
          text: `Failed to detect harnesses: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    } finally {
      if (mountedRef.current) {
        setLoading(false);
      }
    }
  }, [homeDir, envPath, onNotify, onStatusesUpdated]);

  useEffect(() => {
    void refreshStatuses();
  }, [refreshStatuses]);

  const safeSelected = statuses.length === 0 ? 0 : Math.min(selectedIndex, statuses.length - 1);
  const selectedStatus = statuses[safeSelected];
  const selectedIsInstalledClaude =
    selectedStatus?.harnessId === 'claude' && selectedStatus.state === 'installed';

  const openHostParamsFor = (harnessId: PrimaryHarnessId) => {
    setHostParamsView(createHostParamsViewState(harnessId, homeDir));
  };

  const openClaudeHooksSyncPlan = () => {
    const effectiveConfig = config ?? createDefaultConfig();
    const plan = syncClaudeWidgetHooks(effectiveConfig, { homeDir, dryRun: true });
    if (!plan.success) {
      onNotify({ kind: 'error', text: plan.message });
      return;
    }
    if (!plan.changed) {
      onNotify({
        kind: plan.warnings && plan.warnings.length > 0 ? 'warn' : 'info',
        text: plan.warnings?.[0] ?? plan.message,
      });
      return;
    }
    setPendingAction({ kind: 'claude-hooks', plans: [plan] });
  };

  const openHostParamsPlan = (view: HostParamsViewState) => {
    if (view.harnessId === 'codex') {
      onNotify({
        kind: 'info',
        text: 'Codex CLI host refresh is automatic via MCP (configure mode in Terminal Options).',
      });
      return;
    }
    const patch = buildHostParamsPatch(view);
    const plan = updateHostParams(view.harnessId, patch, { homeDir, dryRun: true });
    if (!plan.success) {
      onNotify({ kind: 'error', text: plan.message });
      return;
    }
    if (!plan.changed) {
      onNotify({ kind: 'info', text: plan.message });
      return;
    }
    setPendingAction({
      kind: 'host-params',
      harnessId: view.harnessId,
      patch,
      plans: [plan],
    });
  };

  // Two-phase safe installer flow: first generate a dry-run diff (`planInstall`/`planUninstall`),
  // surface any parse/validation errors immediately, and only write on explicit DiffModal confirmation.
  const openSinglePlan = async (status: HarnessInstallStatus) => {
    if (busyRef.current) return;
    busyRef.current = true;
    try {
      const codexMode =
        status.harnessId === 'codex'
          ? status.state === 'installed'
            ? (status.mode ?? configuredCodexMode)
            : configuredCodexMode
          : undefined;
      const plan =
        status.state === 'installed'
          ? await planUninstall(status.harnessId, { homeDir, commandMode, codexMode })
          : await planInstall(status.harnessId, {
              homeDir,
              commandMode,
              codexMode,
              config,
              force: status.state === 'custom-hook',
            });
      if (!mountedRef.current) return;
      if (!plan.success) {
        onNotify({ kind: 'error', text: plan.message });
        return;
      }
      setPendingAction({ kind: 'install', plans: [plan] });
    } catch (err) {
      if (mountedRef.current) {
        onNotify({
          kind: 'error',
          text: err instanceof Error ? err.message : String(err),
        });
      }
    } finally {
      busyRef.current = false;
    }
  };

  const openInstallAllPlan = async () => {
    if (busyRef.current) return;
    const targets = statuses.filter((s) => s.detected && s.state !== 'installed');
    if (targets.length === 0) {
      const anyDetected = statuses.some((s) => s.detected);
      onNotify({
        kind: 'info',
        text: anyDetected
          ? 'All detected harnesses are already installed.'
          : 'No CLI harnesses detected in PATH (press Enter on a row to configure manually).',
      });
      return;
    }
    busyRef.current = true;
    try {
      const plans = await Promise.all(
        targets.map((s) =>
          planInstall(s.harnessId, {
            homeDir,
            commandMode,
            codexMode: s.harnessId === 'codex' ? configuredCodexMode : undefined,
            config,
            force: s.state === 'custom-hook',
          }),
        ),
      );
      if (!mountedRef.current) return;
      const validPlans = plans.filter((p) => p.success);
      const failedPlans = plans.filter((p) => !p.success);
      if (failedPlans.length > 0) {
        onNotify({
          kind: 'error',
          text: failedPlans.map((p) => `${p.harnessId}: ${p.message}`).join('; '),
        });
      }
      if (validPlans.length > 0) {
        setPendingAction({ kind: 'install', plans: validPlans });
      }
    } catch (err) {
      if (mountedRef.current) {
        onNotify({
          kind: 'error',
          text: err instanceof Error ? err.message : String(err),
        });
      }
    } finally {
      busyRef.current = false;
    }
  };

  const handleConfirmAction = async () => {
    if (!pendingAction || busyRef.current) return;
    busyRef.current = true;
    const actionToApply = pendingAction;
    setPendingAction(null);

    try {
      if (actionToApply.kind === 'host-params') {
        const res = updateHostParams(actionToApply.harnessId, actionToApply.patch, {
          homeDir,
          dryRun: false,
        });
        await refreshStatuses();
        if (!mountedRef.current) return;
        if (!res.success) {
          onNotify({ kind: 'error', text: res.message });
          return;
        }
        const inspected = inspectHostParams(actionToApply.harnessId, { homeDir });
        const hooksStatus =
          actionToApply.harnessId === 'claude' ? inspectClaudeSkillsHooks({ homeDir }) : undefined;
        setHostParamsView((prev) =>
          prev && prev.harnessId === actionToApply.harnessId
            ? {
                ...prev,
                initialParams: inspected,
                draftParams: buildInitialDraftParams(actionToApply.harnessId, inspected),
                hooksStatus,
              }
            : prev,
        );
        const backupNote = res.backupPath ? ' (.bak saved)' : '';
        onNotify({
          kind: 'success',
          text: `Updated ${actionToApply.harnessId} host params${backupNote}`,
        });
        return;
      }

      if (actionToApply.kind === 'claude-hooks') {
        const effectiveConfig = config ?? createDefaultConfig();
        const res = syncClaudeWidgetHooks(effectiveConfig, { homeDir, dryRun: false });
        await refreshStatuses();
        if (!mountedRef.current) return;
        if (!res.success) {
          onNotify({ kind: 'error', text: res.message });
          return;
        }
        const hooksStatus = inspectClaudeSkillsHooks({ homeDir });
        setHostParamsView((prev) =>
          prev && prev.harnessId === 'claude' ? { ...prev, hooksStatus } : prev,
        );
        const backupNote = res.backupPath ? ' (.bak saved)' : '';
        const verb = res.action === 'uninstall' ? 'Removed' : 'Synced';
        onNotify({
          kind: 'success',
          text: `${verb} Claude skills hooks${backupNote}`,
        });
        return;
      }

      const results: InstallActionResult[] = [];
      const thrownErrors: string[] = [];
      for (const plan of actionToApply.plans) {
        const currentStatus = statuses.find((s) => s.harnessId === plan.harnessId);
        const codexMode =
          plan.harnessId === 'codex'
            ? plan.action === 'uninstall'
              ? (currentStatus?.mode ?? configuredCodexMode)
              : configuredCodexMode
            : undefined;
        try {
          const res =
            plan.action === 'uninstall'
              ? await applyUninstall(plan.harnessId, {
                  homeDir,
                  commandMode,
                  codexMode,
                  force: true,
                })
              : await applyInstall(plan.harnessId, {
                  homeDir,
                  commandMode,
                  codexMode,
                  config,
                  force: true,
                });
          results.push(res);
        } catch (err) {
          thrownErrors.push(
            `${plan.harnessId}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      await refreshStatuses();
      if (!mountedRef.current) return;

      const succeeded = results.filter((r) => r.success);
      const failed = results.filter((r) => !r.success);
      const failureMsgs = [...failed.map((r) => `${r.harnessId}: ${r.message}`), ...thrownErrors];

      if (failureMsgs.length > 0 && succeeded.length === 0) {
        onNotify({
          kind: 'error',
          text: failureMsgs.join('; '),
        });
      } else if (failureMsgs.length > 0 && succeeded.length > 0) {
        const actionVerb = succeeded[0].action === 'uninstall' ? 'Uninstalled' : 'Updated';
        onNotify({
          kind: 'warn',
          text: `${actionVerb} ${succeeded.map((r) => r.harnessId).join(', ')}; failed: ${failureMsgs.join('; ')}`,
        });
      } else if (succeeded.length > 0) {
        const backups = succeeded.map((r) => r.backupPath).filter((b): b is string => Boolean(b));
        const actionVerb = succeeded[0].action === 'uninstall' ? 'Uninstalled' : 'Updated';
        const backupNote = backups.length > 0 ? ' (.bak saved)' : '';
        onNotify({
          kind: 'success',
          text: `${actionVerb} ${succeeded.map((r) => r.harnessId).join(', ')}${backupNote}`,
        });
      }
    } finally {
      busyRef.current = false;
    }
  };

  const handleImportCcstatusline = () => {
    try {
      const ccPath = homeDir
        ? path.join(homeDir, '.config', 'ccstatusline', 'settings.json')
        : undefined;
      const result = importCcstatuslineFromFile(ccPath);
      const customCommands = findCustomCommands(result.config);
      if (customCommands.length > 0) {
        setPendingCcImport({
          config: result.config,
          detectedFormat: 'ccstatusline',
          sourceVersion: result.sourceVersion,
          mappedWidgets: result.mappedWidgets,
          skippedWidgets: result.skippedWidgets,
          warnings: result.warnings,
          customCommands,
        });
        return;
      }
      onImportConfig(result.config, result.warnings);
      const warnSuffix = result.warnings.length > 0 ? ` (${result.warnings.length} warnings)` : '';
      onNotify({
        kind: 'success',
        text: `Imported ${result.mappedWidgets} widgets from ccstatusline${warnSuffix}`,
      });
    } catch (err) {
      onNotify({
        kind: 'warn',
        text: err instanceof Error ? err.message : String(err),
      });
    }
  };

  // Main InstallMenu input handler
  useSafeInput(
    (input, key) => {
      if (key.escape) {
        onBack();
        return;
      }
      if (key.upArrow || input === 'k') {
        if (statuses.length > 0) {
          setSelectedIndex((prev) => (prev > 0 ? prev - 1 : statuses.length - 1));
        }
        return;
      }
      if (key.downArrow || input === 'j') {
        if (statuses.length > 0) {
          setSelectedIndex((prev) => (prev + 1) % statuses.length);
        }
        return;
      }
      if (key.leftArrow || key.rightArrow) {
        const idx = COMMAND_MODES.indexOf(commandMode);
        const dir = key.leftArrow ? -1 : 1;
        setCommandMode(COMMAND_MODES[(idx + dir + COMMAND_MODES.length) % COMMAND_MODES.length]);
        return;
      }
      if (key.return && statuses[safeSelected]) {
        void openSinglePlan(statuses[safeSelected]);
        return;
      }
      if ((input === 'p' || input === 'P') && statuses[safeSelected]) {
        openHostParamsFor(statuses[safeSelected].harnessId);
        return;
      }
      if ((input === 'h' || input === 'H') && selectedIsInstalledClaude) {
        openClaudeHooksSyncPlan();
        return;
      }
      if (input === 'a' || input === 'A') {
        void openInstallAllPlan();
        return;
      }
      if (input === 'i' || input === 'I') {
        handleImportCcstatusline();
        return;
      }
      if (input === 'd' || input === 'D') {
        setDoctorOpen(true);
      }
    },
    {
      isActive:
        isActive &&
        pendingAction === null &&
        hostParamsView === null &&
        !doctorOpen &&
        pendingCcImport === null,
    },
  );

  // Host Parameters sub-view input handler
  useSafeInput(
    (input, key) => {
      if (!hostParamsView) return;
      const claudeInstalled = Boolean(hostParamsView.hooksStatus?.statusLineManaged);
      const rowCount =
        hostParamsView.harnessId === 'claude'
          ? claudeInstalled
            ? 3
            : 2
          : hostParamsView.harnessId === 'grok' || hostParamsView.harnessId === 'pi'
            ? 1
            : 2;

      if (key.escape) {
        if (initialHostParamsHarness) {
          onBack();
        } else {
          setHostParamsView(null);
        }
        return;
      }
      if (key.upArrow || input === 'k') {
        setHostParamsView((prev) =>
          prev
            ? { ...prev, selectedRow: prev.selectedRow > 0 ? prev.selectedRow - 1 : rowCount - 1 }
            : null,
        );
        return;
      }
      if (key.downArrow || input === 'j') {
        setHostParamsView((prev) =>
          prev ? { ...prev, selectedRow: (prev.selectedRow + 1) % rowCount } : null,
        );
        return;
      }
      if ((input === 'h' || input === 'H') && hostParamsView.harnessId === 'claude') {
        if (claudeInstalled) {
          openClaudeHooksSyncPlan();
        } else {
          onNotify({
            kind: 'warn',
            text: 'Install xstatusline for Claude Code first before syncing skills hooks.',
          });
        }
        return;
      }

      const row = Math.min(hostParamsView.selectedRow, rowCount - 1);

      if (key.leftArrow || key.rightArrow || input === ' ') {
        const dir = key.leftArrow ? -1 : 1;
        if (hostParamsView.harnessId === 'claude') {
          if (row === 0) {
            const cur = hostParamsView.draftParams.claudeRefreshInterval ?? null;
            const idx = CLAUDE_REFRESH_OPTIONS.indexOf(cur);
            const base = idx >= 0 ? idx : 0;
            const next =
              CLAUDE_REFRESH_OPTIONS[
                (base + dir + CLAUDE_REFRESH_OPTIONS.length) % CLAUDE_REFRESH_OPTIONS.length
              ];
            setHostParamsView((prev) =>
              prev
                ? { ...prev, draftParams: { ...prev.draftParams, claudeRefreshInterval: next } }
                : null,
            );
          } else if (row === 1) {
            setHostParamsView((prev) =>
              prev
                ? {
                    ...prev,
                    draftParams: {
                      ...prev.draftParams,
                      claudeHideVimModeIndicator: !prev.draftParams.claudeHideVimModeIndicator,
                    },
                  }
                : null,
            );
          }
        } else if (hostParamsView.harnessId === 'agy') {
          if (row === 0) {
            setHostParamsView((prev) =>
              prev
                ? {
                    ...prev,
                    draftParams: {
                      ...prev.draftParams,
                      agyStackWithDefault: !prev.draftParams.agyStackWithDefault,
                    },
                  }
                : null,
            );
          }
        } else if (hostParamsView.harnessId === 'grok') {
          const cur = hostParamsView.draftParams.grokRefreshInterval ?? 60;
          const idx = GROK_REFRESH_OPTIONS.indexOf(cur);
          const base = idx >= 0 ? idx : 0;
          const next =
            GROK_REFRESH_OPTIONS[
              (base + dir + GROK_REFRESH_OPTIONS.length) % GROK_REFRESH_OPTIONS.length
            ];
          setHostParamsView((prev) =>
            prev
              ? { ...prev, draftParams: { ...prev.draftParams, grokRefreshInterval: next } }
              : null,
          );
        } else if (hostParamsView.harnessId === 'pi') {
          const cur = hostParamsView.draftParams.piRefreshInterval ?? null;
          const idx = CLAUDE_REFRESH_OPTIONS.indexOf(cur);
          const base = idx >= 0 ? idx : 0;
          const next =
            CLAUDE_REFRESH_OPTIONS[
              (base + dir + CLAUDE_REFRESH_OPTIONS.length) % CLAUDE_REFRESH_OPTIONS.length
            ];
          setHostParamsView((prev) =>
            prev
              ? { ...prev, draftParams: { ...prev.draftParams, piRefreshInterval: next } }
              : null,
          );
        }
        return;
      }

      if (key.return) {
        if (hostParamsView.harnessId === 'claude' && claudeInstalled && row === 2) {
          openClaudeHooksSyncPlan();
          return;
        }
        openHostParamsPlan(hostParamsView);
      }
    },
    {
      isActive:
        isActive &&
        hostParamsView !== null &&
        pendingAction === null &&
        !doctorOpen &&
        pendingCcImport === null,
    },
  );

  if (pendingCcImport) {
    return (
      <ImportSecurityModal
        result={pendingCcImport}
        width={width}
        compact={tokens.compact}
        layout={tokens}
        isActive={isActive}
        onStripAndLoad={() => {
          const stripped = stripCustomCommands(pendingCcImport.config);
          onImportConfig(stripped.config, pendingCcImport.warnings);
          onNotify({
            kind: 'success',
            text: `Imported ccstatusline (stripped ${stripped.removed.length} custom cmd${stripped.removed.length === 1 ? '' : 's'}) — Press Ctrl+S to save`,
          });
          setPendingCcImport(null);
        }}
        onTrustAndLoad={() => {
          onImportConfig(pendingCcImport.config, pendingCcImport.warnings);
          const warnSuffix =
            pendingCcImport.warnings.length > 0
              ? ` (${pendingCcImport.warnings.length} warnings)`
              : '';
          onNotify({
            kind: 'success',
            text: `Imported ${pendingCcImport.mappedWidgets} widgets from ccstatusline${warnSuffix}`,
          });
          setPendingCcImport(null);
        }}
        onCancel={() => {
          setPendingCcImport(null);
          onNotify({ kind: 'info', text: 'Cancelled ccstatusline import.' });
        }}
      />
    );
  }

  if (doctorOpen) {
    return (
      <DoctorModal
        homeDir={homeDir}
        envPath={envPath}
        configPath={configPath}
        compact={tokens.compact}
        layout={tokens}
        isActive={isActive}
        onClose={() => setDoctorOpen(false)}
      />
    );
  }

  if (pendingAction) {
    const modalTitle =
      pendingAction.kind === 'host-params'
        ? `🔒 Confirm Host Parameters: ${HARNESS_META[pendingAction.harnessId].displayName}`
        : pendingAction.kind === 'claude-hooks'
          ? '🔒 Confirm Claude Skills Hooks Sync'
          : undefined;
    return (
      <InstallDiffModal
        plans={pendingAction.plans}
        title={modalTitle}
        compact={tokens.compact}
        layout={tokens}
        isActive={isActive}
        onConfirm={() => {
          void handleConfirmAction();
        }}
        onCancel={() => setPendingAction(null)}
      />
    );
  }

  if (hostParamsView) {
    const meta = HARNESS_META[hostParamsView.harnessId];
    const claudeInstalled = Boolean(hostParamsView.hooksStatus?.statusLineManaged);
    const usesSkills = config ? configUsesSkillsWidget(config) : false;

    const paramRows: Array<{
      label: string;
      value: string;
      hint?: string;
      on?: boolean;
      readOnly?: boolean;
    }> = [];
    if (hostParamsView.harnessId === 'claude') {
      const refreshVal = hostParamsView.draftParams.claudeRefreshInterval ?? null;
      const hideVim = hostParamsView.draftParams.claudeHideVimModeIndicator ?? false;
      paramRows.push(
        {
          label: 'Refresh Interval',
          value: formatCycleValue(refreshVal === null ? 'off' : `${refreshVal}s`),
          hint: '(off · 1s · 2s · 5s · 10s · 30s · 60s)',
        },
        {
          label: 'Hide Vim Indicator',
          value: hideVim ? '[ON]' : '[OFF]',
          on: hideVim,
          hint: '(statusLine.hideVimModeIndicator)',
        },
      );
      if (claudeInstalled) {
        const synced = Boolean(hostParamsView.hooksStatus?.installed);
        paramRows.push({
          label: 'Sync Skills Hooks',
          value: synced ? '🟢 Synced' : '⚪ Not synced',
          hint: usesSkills
            ? '(skills widget active · press H or Enter)'
            : '(no skills widget in config · press H to clean)',
        });
      }
    } else if (hostParamsView.harnessId === 'agy') {
      const stack = hostParamsView.draftParams.agyStackWithDefault ?? false;
      paramRows.push(
        {
          label: 'Stack With Default',
          value: stack ? '[ON]' : '[OFF]',
          on: stack,
          hint: '(statusLine.stack_with_default)',
        },
        {
          label: 'Refresh Interval',
          value: 'event-driven',
          hint: '(AGY host has no timer · read-only)',
          readOnly: true,
        },
      );
    } else if (hostParamsView.harnessId === 'grok') {
      const grokRefresh = hostParamsView.draftParams.grokRefreshInterval ?? 60;
      paramRows.push({
        label: 'Refresh Interval',
        value: formatCycleValue(`${grokRefresh}s`),
        hint: '(1s · 2s · 5s · 10s · 30s · 60s · 300s · 600s)',
      });
    } else if (hostParamsView.harnessId === 'pi') {
      const piRefresh = hostParamsView.draftParams.piRefreshInterval ?? null;
      paramRows.push({
        label: 'Refresh Interval',
        value: formatCycleValue(piRefresh === null ? 'off' : `${piRefresh}s`),
        hint: '(off · 1s · 2s · 5s · 10s · 30s · 60s)',
      });
    } else if (hostParamsView.harnessId === 'codex') {
      const codexStatus = statuses.find((s) => s.harnessId === 'codex');
      const effectiveCodexMode = codexStatus?.mode ?? configuredCodexMode;
      paramRows.push(
        {
          label: 'Refresh Interval',
          value: effectiveCodexMode === 'legacy' ? 'native built-in' : '~1s (MCP live)',
          hint:
            effectiveCodexMode === 'legacy'
              ? '(Codex legacy built-in · read-only)'
              : '(Codex MCP polls automatically · read-only)',
          readOnly: true,
        },
        {
          label: 'Integration Mode',
          value: effectiveCodexMode === 'legacy' ? 'legacy' : 'MCP',
          hint: '(configure in Terminal Options · read-only)',
          readOnly: true,
        },
      );
    }

    const pLabelWidth = computeColumnWidth(
      paramRows.map((r) => r.label),
      20,
      1,
    );
    const pLabelColWidth = pLabelWidth + 1;
    const pValueColWidth = computeColumnWidth(
      paramRows.map((r) => r.value),
      16,
      0,
    );

    return (
      <Box flexDirection="column" marginTop={tokens.sectionGap}>
        <Box justifyContent="space-between" marginBottom={tokens.headerMarginBottom}>
          <Text bold color={TUI_COLORS.accent}>
            🔧 Host Parameters › <Text color={meta.accentColor}>{meta.emoji}</Text>{' '}
            {meta.displayName}
          </Text>
          <Text color={TUI_COLORS.muted}>
            {hostParamsView.harnessId === 'codex'
              ? 'Read-only host telemetry'
              : 'Preview diff on Enter'}
          </Text>
        </Box>

        <Box flexDirection="column">
          {paramRows.map((row, idx) => {
            const isSelected = idx === hostParamsView.selectedRow;
            const valueColor = row.readOnly
              ? TUI_COLORS.muted
              : row.on !== undefined
                ? row.on
                  ? TUI_COLORS.success
                  : TUI_COLORS.muted
                : isSelected
                  ? TUI_COLORS.selected
                  : undefined;

            return (
              <AlignedRow
                key={row.label}
                prefix={isSelected ? '❯ ' : '  '}
                prefixColor={isSelected ? TUI_COLORS.selected : undefined}
                prefixBold={isSelected}
                marginTop={idx === 0 ? 0 : tokens.rowGap}
                columnGap={2}
                columns={[
                  {
                    text: `${padRight(row.label, pLabelWidth)}:`,
                    width: pLabelColWidth,
                    color: isSelected ? TUI_COLORS.selected : undefined,
                    bold: isSelected,
                  },
                  {
                    text: row.value,
                    width: row.hint && !tokens.compact ? pValueColWidth : undefined,
                    color: valueColor,
                    bold: isSelected && !row.readOnly,
                  },
                  ...(row.hint && !tokens.compact
                    ? [{ text: row.hint, color: TUI_COLORS.muted }]
                    : []),
                ]}
              />
            );
          })}
        </Box>

        <KeyHintBar
          hints={
            hostParamsView.harnessId === 'codex'
              ? '↑↓/jk Inspect · Esc Back'
              : hostParamsView.harnessId === 'claude' && claudeInstalled
                ? '↑↓/jk Field · ←→/Space Change · Enter Preview & Apply · H Sync Skills Hooks · Esc Back'
                : '↑↓/jk Field · ←→/Space Change · Enter Preview & Apply · Esc Back'
          }
          width={width}
          compact={tokens.compact}
          layout={tokens}
        />
      </Box>
    );
  }

  const fixedPrefixWidth =
    2 + HARNESS_COL_WIDTH + VERSION_COL_WIDTH + STATUS_COL_WIDTH + TABLE_COL_GAP * 3;
  const pathColWidth = Math.max(16, width - fixedPrefixWidth);

  return (
    <Box flexDirection="column" marginTop={tokens.sectionGap}>
      <Text bold color={TUI_COLORS.accent}>
        🔌 Install &amp; Manage Harnesses
      </Text>

      <AlignedRow
        marginTop={tokens.sectionGap}
        columnGap={1}
        columns={[
          { text: '🔧 Command Mode:' },
          {
            text: formatCycleValue(COMMAND_MODE_LABELS[commandMode]),
            color: TUI_COLORS.selected,
            bold: true,
          },
          { text: '(global · npx · local)', color: TUI_COLORS.muted },
        ]}
      />

      <Box flexDirection="column" marginTop={tokens.headerMarginBottom}>
        <AlignedRow
          prefix="  "
          columnGap={TABLE_COL_GAP}
          columns={[
            { text: 'Harness', width: HARNESS_COL_WIDTH, color: TUI_COLORS.muted },
            { text: 'Version', width: VERSION_COL_WIDTH, color: TUI_COLORS.muted },
            { text: 'Status', width: STATUS_COL_WIDTH, color: TUI_COLORS.muted },
            { text: 'Target Config', maxWidth: pathColWidth, color: TUI_COLORS.muted },
          ]}
        />
        <Text color={TUI_COLORS.border}>{makeDivider(width)}</Text>

        {loading && statuses.length === 0 ? (
          <Text color={TUI_COLORS.muted}> Detecting installed CLI harnesses…</Text>
        ) : (
          statuses.map((status, idx) => {
            const isSelected = idx === safeSelected;
            const meta = HARNESS_META[status.harnessId];
            const badge = formatHarnessInstallBadge(status.state);
            const verLabel = status.version
              ? status.harnessId === 'codex'
                ? `${status.version} (${status.mode === 'legacy' ? 'legacy' : 'MCP'})`
                : status.version
              : '—';
            const rawHome = homeDir ? path.resolve(homeDir) : os.homedir();
            const normalizedHome = rawHome.endsWith(path.sep) ? rawHome.slice(0, -1) : rawHome;
            const displayPath =
              status.configPath === normalizedHome
                ? '~'
                : status.configPath.startsWith(`${normalizedHome}${path.sep}`)
                  ? `~${status.configPath.slice(normalizedHome.length)}`
                  : status.configPath;

            const iconSlot = `${padRight(meta.emoji, 2)} `;
            const nameText = truncateAnsi(meta.displayName, HARNESS_COL_WIDTH - 3);
            const harnessWidth = displayWidth(iconSlot) + displayWidth(nameText);

            return (
              <AlignedRow
                key={status.harnessId}
                prefix={isSelected ? '❯ ' : '  '}
                prefixColor={isSelected ? TUI_COLORS.selected : undefined}
                prefixBold={isSelected}
                marginTop={idx === 0 ? 0 : tokens.rowGap}
                columnGap={TABLE_COL_GAP}
                columns={[
                  {
                    node: (
                      <>
                        <Text color={meta.accentColor} bold={isSelected}>
                          {iconSlot}
                        </Text>
                        <Text
                          color={isSelected ? TUI_COLORS.selected : undefined}
                          bold={isSelected}
                        >
                          {nameText}
                        </Text>
                      </>
                    ),
                    contentWidth: harnessWidth,
                    width: HARNESS_COL_WIDTH,
                  },
                  {
                    text: verLabel,
                    width: VERSION_COL_WIDTH,
                    color: TUI_COLORS.muted,
                  },
                  {
                    text: badge.label,
                    width: STATUS_COL_WIDTH,
                    color: badge.color,
                  },
                  {
                    text: displayPath,
                    maxWidth: pathColWidth,
                    color: TUI_COLORS.muted,
                  },
                ]}
              />
            );
          })
        )}
      </Box>

      <AlignedRow
        marginTop={tokens.sectionGap}
        columnGap={2}
        columns={[
          { text: '✨ Actions:', color: TUI_COLORS.accent },
          { text: '[P] 🔧 Host Params' },
          ...(selectedIsInstalledClaude ? [{ text: '[H] 🪝 Sync Hooks' }] : []),
          { text: '[A] 🚀 Install All' },
          { text: '[I] 📥 Import' },
          { text: '[D] 🩺 Doctor' },
        ]}
      />

      <KeyHintBar
        hints={
          selectedIsInstalledClaude
            ? '↑↓/jk Select · ←→ Mode · Enter Install/Uninstall · P Params · H Hooks · A All · I Import · D Doctor · Esc Back'
            : '↑↓/jk Select · ←→ Mode · Enter Install/Uninstall · P Params · A All · I Import · D Doctor · Esc Back'
        }
        width={width}
        compact={tokens.compact}
        layout={tokens}
      />
    </Box>
  );
}
