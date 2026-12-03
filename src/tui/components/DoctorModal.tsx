import React, { useEffect, useState } from 'react';
import { Box, Text } from 'ink';
import { collectDoctorReport, type DoctorReport } from '../../commands/doctor-cmd.js';
import { displayWidth, padRight, truncateAnsi } from '../../render/width.js';
import { useAcquireInputLock, useSafeInput } from '../hooks/useSafeInput.js';
import { HARNESS_META } from '../state/scope-helpers.js';
import {
  TUI_COLORS,
  formatHarnessInstallBadge,
  resolveLayoutTokens,
  type LayoutTokens,
} from '../style/layout.js';
import { AlignedRow } from './AlignedRow.js';
import { GradientText } from './GradientText.js';

export interface DoctorModalProps {
  homeDir?: string;
  envPath?: string;
  configPath?: string;
  width?: number;
  compact?: boolean;
  layout?: LayoutTokens;
  isActive?: boolean;
  onClose: () => void;
}

const KEY_TEXT_WIDTH = 10;
const KEY_COL_WIDTH = KEY_TEXT_WIDTH + 1;
const HARNESS_COL_WIDTH = 22;
const VERSION_COL_WIDTH = 15;

export function DoctorModal({
  homeDir,
  envPath,
  configPath,
  width = 76,
  compact = false,
  layout,
  isActive = true,
  onClose,
}: DoctorModalProps): React.ReactElement {
  const [report, setReport] = useState<DoctorReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const tokens = resolveLayoutTokens(layout, width, compact);

  useAcquireInputLock(isActive);

  useSafeInput(
    (_input, key) => {
      if (key.escape || key.return) {
        onClose();
      }
    },
    { isActive, allowWhenLocked: true },
  );

  useEffect(() => {
    let cancelled = false;
    async function run() {
      try {
        const res = await collectDoctorReport({ homeDir, configPath, envPath });
        if (!cancelled) {
          setReport(res);
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
        }
      }
    }
    void run();
    return () => {
      cancelled = true;
    };
  }, [homeDir, configPath, envPath]);

  const kvRow = (key: string, value: string, marginTop = 0, valueColor?: string) => (
    <AlignedRow
      marginTop={marginTop}
      columnGap={2}
      columns={[
        {
          text: `${padRight(key, KEY_TEXT_WIDTH)}:`,
          width: KEY_COL_WIDTH,
          color: TUI_COLORS.muted,
        },
        { text: value, color: valueColor },
      ]}
    />
  );

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={TUI_COLORS.borderActive}
      paddingX={tokens.cardPaddingX}
      paddingY={tokens.cardPaddingY}
      marginTop={tokens.sectionGap}
    >
      <Text bold>
        🩺 <GradientText text="xstatusline" palette="retro" bold />{' '}
        <Text color={TUI_COLORS.accent}>Doctor Diagnostics</Text>
      </Text>

      {error ? (
        <Box marginTop={1}>
          <Text color={TUI_COLORS.danger}>❌ Failed to run diagnostics: {error}</Text>
        </Box>
      ) : !report ? (
        <Box marginTop={1}>
          <Text color={TUI_COLORS.muted}>Running environment checks &amp; latency benchmark…</Text>
        </Box>
      ) : (
        <Box flexDirection="column" marginTop={1}>
          {kvRow(
            'Runtime',
            `${report.nodeSupported ? '✅' : '❌'} Node v${report.nodeVersion} (${report.platform})`,
          )}
          {kvRow(
            'Config',
            `${report.config.exists ? '✅' : '⚪'} ${report.config.path} (${report.config.exists ? `${report.config.theme} · ${report.config.lineCount} lines` : `using defaults · ${report.config.theme}`})`,
          )}
          {kvRow(
            'Terminal',
            `${report.terminal.width} cols · colorLevel ${report.terminal.colorLevel} (${report.terminal.colorTerm || report.terminal.term || 'unknown'})`,
          )}
          {kvRow(
            'Benchmark',
            `⚡ avg ${report.benchmark.avgMs}ms · min ${report.benchmark.minMs}ms · max ${report.benchmark.maxMs}ms (${report.benchmark.iterations} runs)`,
          )}
          {kvRow(
            'Update',
            report.update.updateAvailable && report.update.latestVersion
              ? `↑ v${report.update.currentVersion} -> v${report.update.latestVersion} (${report.update.installMethod} · ${report.update.mode})`
              : `v${report.update.currentVersion} (${report.update.installMethod} · mode: ${report.update.mode} · ${report.update.checkIntervalHours}h)`,
            0,
            report.update.updateAvailable ? TUI_COLORS.success : undefined,
          )}

          {report.config.warnings.length > 0 ? (
            <Box flexDirection="column" marginTop={1}>
              {report.config.warnings.map((w, idx) => (
                <Text key={idx} color={TUI_COLORS.warn}>
                  ❗ {w}
                </Text>
              ))}
            </Box>
          ) : null}

          <Box flexDirection="column" marginTop={1}>
            <Text bold color={TUI_COLORS.muted}>
              Harnesses:
            </Text>
            {report.harnesses.map((h) => {
              const meta = HARNESS_META[h.harnessId];
              const badge = formatHarnessInstallBadge(h.state);
              const iconSlot = `${padRight(meta.emoji, 2)} `;
              const nameText = truncateAnsi(meta.displayName, HARNESS_COL_WIDTH - 3);
              const harnessWidth = displayWidth(iconSlot) + displayWidth(nameText);
              const verText = h.version
                ? h.harnessId === 'codex' && h.mode
                  ? `${h.version} (${h.mode === 'legacy' ? 'legacy' : 'MCP'})`
                  : h.version
                : h.harnessId === 'codex' && h.mode
                  ? `(${h.mode === 'legacy' ? 'legacy' : 'MCP'})`
                  : '—';
              const showDetails =
                Boolean(h.details) && (h.state === 'error' || h.state === 'custom-hook');
              return (
                <React.Fragment key={h.harnessId}>
                  <AlignedRow
                    prefix="  "
                    columnGap={2}
                    columns={[
                      {
                        node: (
                          <>
                            <Text color={meta.accentColor}>{iconSlot}</Text>
                            <Text>{nameText}</Text>
                          </>
                        ),
                        contentWidth: harnessWidth,
                        width: HARNESS_COL_WIDTH,
                      },
                      {
                        text: verText,
                        width: VERSION_COL_WIDTH,
                        color: TUI_COLORS.muted,
                      },
                      {
                        text: badge.label,
                        color: badge.color,
                      },
                    ]}
                  />
                  {showDetails ? (
                    <Text
                      color={h.state === 'error' ? TUI_COLORS.danger : TUI_COLORS.warn}
                      wrap="truncate-end"
                    >
                      {'     '}↳ {h.details}
                    </Text>
                  ) : null}
                </React.Fragment>
              );
            })}
          </Box>

          {!tokens.compact ? (
            <Box flexDirection="column" marginTop={1}>
              {kvRow(
                'Glyphs',
                `${report.glyphSample.powerline} ${report.glyphSample.nerdIcons}`,
                0,
                TUI_COLORS.muted,
              )}
              {kvRow('Emojis', report.glyphSample.emojis, 0, TUI_COLORS.muted)}
            </Box>
          ) : null}
        </Box>
      )}

      <Box marginTop={1}>
        <Text color={TUI_COLORS.muted}>[Enter / Esc] Close Doctor Report</Text>
      </Box>
    </Box>
  );
}
