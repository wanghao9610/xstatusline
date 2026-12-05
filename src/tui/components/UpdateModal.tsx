import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Box, Text } from 'ink';
import {
  UPDATE_CHANNELS,
  UPDATE_MODES,
  resolveUpdateSettings,
  type StatuslineConfig,
  type UpdateSettings,
} from '../../config/schema.js';
import { APP_VERSION } from '../../core/version.js';
import { padRight, truncateAnsi } from '../../render/width.js';
import {
  checkForUpdates,
  detectInstallMethod,
  executeUpdate,
  isNewerVersion,
  planUpdateExecution,
  readUpdateState,
  type UpdateCheckResult,
  type UpdateExecutionResult,
} from '../../update/updater.js';
import { useAcquireInputLock, useSafeInput } from '../hooks/useSafeInput.js';
import type { ToastMessage } from '../state/store.js';
import { TUI_COLORS, resolveLayoutTokens, type LayoutTokens } from '../style/layout.js';
import { AlignedRow } from './AlignedRow.js';
import { GradientText } from './GradientText.js';

export const UPDATE_INTERVAL_PRESETS: readonly number[] = [6, 12, 24, 72, 168];

export interface UpdateModalProps {
  config: StatuslineConfig;
  currentVersion?: string;
  initialCheck?: UpdateCheckResult | null;
  width?: number;
  compact?: boolean;
  layout?: LayoutTokens;
  isActive?: boolean;
  checkUpdatesImpl?: typeof checkForUpdates;
  executeUpdateImpl?: typeof executeUpdate;
  onChangeConfig: (next: StatuslineConfig) => void;
  onNotify?: (toast: ToastMessage) => void;
  onCheckComplete?: (result: UpdateCheckResult) => void;
  onClose: () => void;
}

const KEY_TEXT_WIDTH = 11;
const KEY_COL_WIDTH = KEY_TEXT_WIDTH + 1;

function formatShortTime(ms: number | undefined): string {
  if (!ms || !Number.isFinite(ms)) return 'never';
  try {
    return new Date(ms).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
  } catch {
    return 'unknown';
  }
}

function updateConfigUpdateField(
  config: StatuslineConfig,
  patch: Partial<UpdateSettings>,
): StatuslineConfig {
  const current = resolveUpdateSettings(config.update);
  return {
    ...config,
    update: {
      mode: patch.mode ?? current.mode,
      checkIntervalHours: patch.checkIntervalHours ?? current.checkIntervalHours,
      channel: patch.channel ?? current.channel,
    },
  };
}

export function UpdateModal({
  config,
  currentVersion = APP_VERSION,
  initialCheck = null,
  width = 76,
  compact = false,
  layout,
  isActive = true,
  checkUpdatesImpl = checkForUpdates,
  executeUpdateImpl = executeUpdate,
  onChangeConfig,
  onNotify,
  onCheckComplete,
  onClose,
}: UpdateModalProps): React.ReactElement {
  const tokens = resolveLayoutTokens(layout, width, compact);
  const settings = resolveUpdateSettings(config.update);
  const [checkResult, setCheckResult] = useState<UpdateCheckResult | null>(initialCheck);
  const [execResult, setExecResult] = useState<UpdateExecutionResult | null>(null);
  const [busy, setBusy] = useState<'checking' | 'updating' | null>(null);
  const [statusNote, setStatusNote] = useState<{
    kind: 'info' | 'success' | 'warn' | 'error';
    text: string;
  } | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useAcquireInputLock(isActive);

  const installInfo = useMemo(
    () => checkResult?.install ?? detectInstallMethod(),
    [checkResult?.install],
  );
  const cachedState = useMemo(() => checkResult?.state ?? readUpdateState(), [checkResult?.state]);
  const effectiveLatest = checkResult?.latestVersion ?? cachedState.latestVersion;
  const updateAvailable = effectiveLatest ? isNewerVersion(effectiveLatest, currentVersion) : false;
  const plan = planUpdateExecution(installInfo, {
    targetVersion: effectiveLatest,
    channel: settings.channel,
  });

  const runCheck = useCallback(
    async (forceCheck: boolean) => {
      if (busy) return;
      setBusy('checking');
      setStatusNote({ kind: 'info', text: 'Checking npm registry / GitHub releases...' });
      try {
        const res = await checkUpdatesImpl({
          currentVersion,
          channel: settings.channel,
          checkIntervalHours: settings.checkIntervalHours,
          force: forceCheck,
          isAutomatic: false,
        });
        if (!mountedRef.current) return;
        setCheckResult(res);
        onCheckComplete?.(res);
        if (res.skipped) {
          setStatusNote({
            kind: 'warn',
            text: `Check skipped: ${res.skipReason ?? 'network disabled'}`,
          });
        } else if (res.error) {
          setStatusNote({ kind: 'error', text: `Check failed: ${res.error}` });
        } else if (res.updateAvailable && res.latestVersion) {
          setStatusNote({
            kind: 'success',
            text: `New release available: v${res.latestVersion} (${res.source ?? 'npm'})`,
          });
        } else {
          setStatusNote({
            kind: 'info',
            text: `Already on the latest version (v${currentVersion}).`,
          });
        }
      } catch (err) {
        if (!mountedRef.current) return;
        setStatusNote({
          kind: 'error',
          text: `Check failed: ${err instanceof Error ? err.message : String(err)}`,
        });
      } finally {
        if (mountedRef.current) {
          setBusy(null);
        }
      }
    },
    [
      busy,
      checkUpdatesImpl,
      currentVersion,
      onCheckComplete,
      settings.channel,
      settings.checkIntervalHours,
    ],
  );

  const runUpgrade = useCallback(
    async (forceInstall = false) => {
      if (busy) return;
      if (!plan.supported) {
        setStatusNote({
          kind: 'warn',
          text: plan.reason ?? 'Run the manual command shown below to upgrade.',
        });
        return;
      }
      setBusy('updating');
      setExecResult(null);
      setStatusNote({
        kind: 'info',
        text: `Updating via ${plan.method}: ${plan.targetSpec}...`,
      });
      try {
        const res = await executeUpdateImpl({
          currentVersion,
          targetVersion: effectiveLatest,
          channel: settings.channel,
          force: forceInstall,
          isAutomatic: false,
        });
        if (!mountedRef.current) return;
        setExecResult(res);
        if (!res.ok) {
          setStatusNote({
            kind: 'error',
            text: res.error ?? 'Update failed.',
          });
          onNotify?.({
            kind: 'error',
            text: `Update failed: ${res.error ?? 'unknown error'}`,
          });
        } else if (res.updated) {
          const target = res.installedVersion ?? res.targetVersion ?? 'latest';
          const msg = `Updated to v${target} — restart xsl to use the new binary.`;
          setStatusNote({ kind: 'success', text: msg });
          onNotify?.({ kind: 'success', text: msg });
        } else {
          setStatusNote({
            kind: 'info',
            text: `Already up to date (v${currentVersion}). Press f to force reinstall.`,
          });
        }
      } catch (err) {
        if (!mountedRef.current) return;
        const msg = err instanceof Error ? err.message : String(err);
        setStatusNote({ kind: 'error', text: `Update failed: ${msg}` });
      } finally {
        if (mountedRef.current) {
          setBusy(null);
        }
      }
    },
    [
      busy,
      currentVersion,
      effectiveLatest,
      executeUpdateImpl,
      onNotify,
      plan.method,
      plan.reason,
      plan.supported,
      plan.targetSpec,
      settings.channel,
    ],
  );

  useSafeInput(
    (input, key) => {
      if (key.escape || input === 'q') {
        if (busy !== 'updating') {
          onClose();
        }
        return;
      }
      if (busy) {
        return;
      }
      if (input === 'c') {
        void runCheck(true);
        return;
      }
      if (key.return || input === 'u') {
        void runUpgrade(false);
        return;
      }
      if (input === 'f') {
        void runUpgrade(true);
        return;
      }
      if (input === 'm') {
        const idx = UPDATE_MODES.indexOf(settings.mode);
        const nextMode = UPDATE_MODES[(idx + 1) % UPDATE_MODES.length]!;
        onChangeConfig(updateConfigUpdateField(config, { mode: nextMode }));
        return;
      }
      if (input === 'i') {
        const idx = UPDATE_INTERVAL_PRESETS.indexOf(settings.checkIntervalHours);
        const nextInterval =
          UPDATE_INTERVAL_PRESETS[(idx >= 0 ? idx + 1 : 0) % UPDATE_INTERVAL_PRESETS.length]!;
        onChangeConfig(updateConfigUpdateField(config, { checkIntervalHours: nextInterval }));
        return;
      }
      if (input === 't') {
        const idx = UPDATE_CHANNELS.indexOf(settings.channel);
        const nextChannel = UPDATE_CHANNELS[(idx + 1) % UPDATE_CHANNELS.length]!;
        onChangeConfig(updateConfigUpdateField(config, { channel: nextChannel }));
      }
    },
    { isActive, allowWhenLocked: true },
  );

  const maxValWidth = Math.max(24, width - 2 * tokens.cardPaddingX - 2 - KEY_COL_WIDTH - 2);
  const kvRow = (key: string, value: string, valueColor?: string) => (
    <AlignedRow
      columnGap={2}
      columns={[
        {
          text: `${padRight(key, KEY_TEXT_WIDTH)}:`,
          width: KEY_COL_WIDTH,
          color: TUI_COLORS.muted,
        },
        {
          text: truncateAnsi(value, maxValWidth),
          color: valueColor,
        },
      ]}
    />
  );

  const latestText =
    busy === 'checking'
      ? 'Checking remote release...'
      : effectiveLatest
        ? updateAvailable
          ? `↑ v${effectiveLatest} available (${checkResult?.source ?? cachedState.source ?? 'npm'})`
          : `✓ v${effectiveLatest} (up to date)`
        : checkResult?.error
          ? `✗ ${checkResult.error}`
          : 'Not checked yet (press c to check)';

  const latestColor =
    busy === 'checking'
      ? TUI_COLORS.accent
      : updateAvailable
        ? TUI_COLORS.success
        : checkResult?.error
          ? TUI_COLORS.danger
          : TUI_COLORS.muted;

  const noteColor =
    statusNote?.kind === 'success'
      ? TUI_COLORS.success
      : statusNote?.kind === 'warn'
        ? TUI_COLORS.warn
        : statusNote?.kind === 'error'
          ? TUI_COLORS.danger
          : TUI_COLORS.accent;

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={TUI_COLORS.borderActive}
      paddingX={tokens.cardPaddingX}
      paddingY={tokens.cardPaddingY}
      marginTop={tokens.sectionGap}
    >
      <Box justifyContent="space-between">
        <Text bold>
          🔄 <GradientText text="xstatusline" palette="retro" bold />{' '}
          <Text color={TUI_COLORS.accent}>Update Manager</Text>
        </Text>
        <Text color={TUI_COLORS.muted}>v{currentVersion}</Text>
      </Box>

      <Box flexDirection="column" marginTop={tokens.compact ? 0 : 1}>
        {kvRow('Current', `v${currentVersion} (${installInfo.method} · ${installInfo.summary})`)}
        {kvRow('Latest', latestText, latestColor)}
        {kvRow(
          'Auto-Update',
          `mode: ${settings.mode} · interval: ${settings.checkIntervalHours}h · channel: ${settings.channel}`,
          settings.mode === 'auto'
            ? TUI_COLORS.success
            : settings.mode === 'off'
              ? TUI_COLORS.muted
              : TUI_COLORS.accent,
        )}
        {kvRow('Last Check', formatShortTime(checkResult?.checkedAt ?? cachedState.lastCheckedAt))}
        {cachedState.lastAutoUpdateAt && cachedState.lastAutoUpdateStatus
          ? kvRow(
              'Last Auto',
              `${cachedState.lastAutoUpdateStatus} (${
                cachedState.lastAutoUpdateStatus === 'success'
                  ? `v${cachedState.lastAutoUpdateFrom ?? '?'} -> v${cachedState.lastAutoUpdateTo ?? '?'}`
                  : (cachedState.lastAutoUpdateError ?? cachedState.lastAutoUpdateStatus)
              })`,
              cachedState.lastAutoUpdateStatus === 'success' ? TUI_COLORS.success : TUI_COLORS.warn,
            )
          : null}
        {plan.manualCommand ? kvRow('Command', plan.manualCommand, TUI_COLORS.muted) : null}
      </Box>

      {statusNote ? (
        <Box marginTop={tokens.compact ? 0 : 1}>
          <Text bold color={noteColor} wrap="truncate-end">
            {statusNote.text}
          </Text>
        </Box>
      ) : null}

      {execResult && !execResult.ok && execResult.plan.manualCommand ? (
        <Box>
          <Text color={TUI_COLORS.muted} wrap="truncate-end">
            Fallback: {execResult.plan.manualCommand}
          </Text>
        </Box>
      ) : null}

      <Box marginTop={tokens.compact ? 0 : 1}>
        <Text color={TUI_COLORS.muted} wrap="truncate-end">
          c Check · Enter/u Update · f Force · m Mode · i Interval · t Channel · ^S Save · Esc Close
        </Text>
      </Box>
    </Box>
  );
}
