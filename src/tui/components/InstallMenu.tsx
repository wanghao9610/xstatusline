import os from 'node:os';
import path from 'node:path';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Box, Text } from 'ink';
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
} from '../../core/types.js';
import {
  applyInstall,
  applyUninstall,
  detectAllHarnesses,
  planInstall,
  planUninstall,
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
import { AlignedRow, formatCycleValue } from './AlignedRow.js';
import { DoctorModal } from './DoctorModal.js';
import { ImportSecurityModal } from './ImportSecurityModal.js';
import { InstallDiffModal } from './InstallDiffModal.js';
import { KeyHintBar } from './KeyHintBar.js';

export interface InstallMenuProps {
  config?: StatuslineConfig;
  homeDir?: string;
  envPath?: string;
  configPath?: string;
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
const COMMAND_MODE_LABELS: Record<HarnessCommandMode, string> = {
  global: 'global binary (xstatusline)',
  npx: 'npx (npx -y xstatusline@latest)',
  local: 'local build (node dist/cli.js)',
};

const HARNESS_COL_WIDTH = 22;
const VERSION_COL_WIDTH = 15;
const STATUS_COL_WIDTH = 18;
const TABLE_COL_GAP = 2;

export function InstallMenu({
  config,
  homeDir,
  envPath,
  configPath,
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
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [commandMode, setCommandMode] = useState<HarnessCommandMode>('global');
  const [pendingPlans, setPendingPlans] = useState<InstallActionResult[] | null>(null);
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
              force: status.state === 'custom-hook',
            });
      if (!mountedRef.current) return;
      if (!plan.success) {
        onNotify({ kind: 'error', text: plan.message });
        return;
      }
      setPendingPlans([plan]);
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
        setPendingPlans(validPlans);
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

  const handleConfirmPlans = async () => {
    if (!pendingPlans || busyRef.current) return;
    busyRef.current = true;
    const plansToApply = pendingPlans;
    setPendingPlans(null);

    const results: InstallActionResult[] = [];
    const thrownErrors: string[] = [];
    try {
      for (const plan of plansToApply) {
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
    { isActive: isActive && pendingPlans === null && !doctorOpen && pendingCcImport === null },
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

  if (pendingPlans) {
    return (
      <InstallDiffModal
        plans={pendingPlans}
        compact={tokens.compact}
        layout={tokens}
        isActive={isActive}
        onConfirm={() => {
          void handleConfirmPlans();
        }}
        onCancel={() => setPendingPlans(null)}
      />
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
        columnGap={3}
        columns={[
          { text: '✨ Quick Actions:', color: TUI_COLORS.accent },
          { text: '[A] 🚀 Install All Detected' },
          { text: '[I] 📥 Import ccstatusline' },
          { text: '[D] 🩺 Doctor' },
        ]}
      />

      <KeyHintBar
        hints="↑↓/jk Select · ←→ Command Mode · Enter Install/Uninstall · A All · I Import · D Doctor · Esc Back"
        width={width}
        compact={tokens.compact}
        layout={tokens}
      />
    </Box>
  );
}
