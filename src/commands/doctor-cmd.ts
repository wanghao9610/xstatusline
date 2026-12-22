import os from 'node:os';
import path from 'node:path';
import { MOCK_RAW_PAYLOADS } from '../adapters/fixtures.js';
import { expandHome, getConfigPath } from '../config/defaults.js';
import {
  resolveUpdateSettings,
  type StatuslineConfig,
  type UpdateChannel,
  type UpdateMode,
} from '../config/schema.js';
import { loadConfigSafe } from '../config/store.js';
import { runPipeline } from '../core/pipeline.js';
import type { HarnessInstallStatus } from '../core/types.js';
import { APP_VERSION } from '../core/version.js';
import { detectJjRoot } from '../enrichers/jj.js';
import {
  detectInstallMethod,
  isNewerVersion,
  readUpdateState,
  type InstallMethod,
} from '../update/updater.js';
import {
  configUsesSkillsWidget,
  detectAllHarnesses,
  findExecutableInPath,
  inspectClaudeSkillsHooks,
} from '../installers/manager.js';
import { colorizeAnsi } from '../render/ansi.js';
import { getIconSet, getTheme } from '../render/themes.js';
import { getTerminalWidth, padRight } from '../render/width.js';
import { detectEnvColorLevel } from './cli-utils.js';

export interface DoctorBenchmarkResult {
  iterations: number;
  avgMs: number;
  minMs: number;
  maxMs: number;
}

export interface DoctorClaudeSkillsHooksReport {
  usesSkillsWidget: boolean;
  statusLineManaged: boolean;
  preToolUseInstalled: boolean;
  userPromptSubmitInstalled: boolean;
  installed: boolean;
  synced: boolean;
  hookCommand?: string;
  warning?: string;
}

export interface DoctorJjReport {
  inJjRepo: boolean;
  repoRoot?: string;
  binaryDetected: boolean;
  binaryPath?: string;
  warning?: string;
}

export interface DoctorUpdateReport {
  currentVersion: string;
  installMethod: InstallMethod;
  globalBinMismatch?: boolean;
  mode: UpdateMode;
  channel: UpdateChannel;
  checkIntervalHours: number;
  latestVersion?: string;
  updateAvailable: boolean;
  lastCheckedAt?: number;
  lastAutoUpdateStatus?: 'success' | 'failed' | 'skipped';
  lastAutoUpdateTo?: string;
  lastAutoUpdateError?: string;
}

export interface DoctorReport {
  nodeVersion: string;
  nodeSupported: boolean;
  platform: string;
  /** Resolved Claude Code config directory when `CLAUDE_CONFIG_DIR` env var is active. */
  claudeConfigDir?: string;
  config: {
    path: string;
    exists: boolean;
    hasError: boolean;
    configError?: string;
    theme: string;
    iconStyle: string;
    colorLevel: string;
    lineCount: number;
    warnings: string[];
  };
  terminal: {
    width: number;
    colorLevel: 0 | 1 | 2 | 3;
    colorTerm?: string;
    term?: string;
    isTTY: boolean;
  };
  harnesses: HarnessInstallStatus[];
  claudeSkillsHooks: DoctorClaudeSkillsHooksReport;
  jj: DoctorJjReport;
  update: DoctorUpdateReport;
  glyphSample: {
    powerline: string;
    nerdIcons: string;
    emojis: string;
  };
  benchmark: DoctorBenchmarkResult;
}

export interface CollectDoctorOptions {
  homeDir?: string;
  envPath?: string;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  configPath?: string;
  config?: StatuslineConfig;
  benchmarkIterations?: number;
}

export interface DoctorCommandOptions {
  json?: boolean;
  homeDir?: string;
  envPath?: string;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  configPath?: string;
  stdout?: NodeJS.WritableStream;
}

function parseNodeMajor(version: string): number {
  const match = /^v?(\d+)/.exec(version);
  return match ? Number.parseInt(match[1], 10) : 0;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * Pure diagnostic collector reusable by both `xsl doctor` and the Ink TUI `DoctorModal`.
 */
export async function collectDoctorReport(
  options: CollectDoctorOptions = {},
): Promise<DoctorReport> {
  const nodeVersion = process.versions.node;
  const nodeSupported = parseNodeMajor(nodeVersion) >= 20;
  const effectiveEnv = options.env ?? process.env;
  const effectiveEnvPath = options.envPath !== undefined ? options.envPath : effectiveEnv.PATH;

  const rawClaudeConfigDir = !options.homeDir ? effectiveEnv.CLAUDE_CONFIG_DIR?.trim() : undefined;
  const claudeConfigDir = rawClaudeConfigDir
    ? expandHome(rawClaudeConfigDir, os.homedir())
    : undefined;

  const loaded = options.config
    ? {
        config: options.config,
        path: options.configPath
          ? path.resolve(expandHome(options.configPath))
          : getConfigPath(effectiveEnv),
        exists: true,
        hasError: false,
        warnings: [] as string[],
      }
    : loadConfigSafe({ configPath: options.configPath, env: effectiveEnv });

  const configError = loaded.hasError
    ? (loaded.warnings[0] ?? `Failed to load or validate configuration at ${loaded.path}.`)
    : undefined;

  const harnesses = await detectAllHarnesses({
    homeDir: options.homeDir,
    envPath: options.envPath,
    env: effectiveEnv,
  });

  // Claude skills hook sync status
  const usesSkillsWidget = configUsesSkillsWidget(loaded.config);
  const hooksStatus = inspectClaudeSkillsHooks({
    homeDir: options.homeDir,
    env: effectiveEnv,
  });
  let hooksWarning: string | undefined;
  let hooksSynced: boolean;
  if (usesSkillsWidget) {
    hooksSynced = hooksStatus.installed;
    if (hooksStatus.error) {
      hooksWarning = `Failed to inspect Claude Code skills hooks: ${hooksStatus.error}`;
    } else if (!hooksStatus.installed) {
      if (!hooksStatus.statusLineManaged) {
        hooksWarning =
          'The "skills" widget is enabled, but Claude Code statusLine is not managed by xstatusline and skills hooks are not installed. Run `xstatusline install claude --sync-hooks`.';
      } else {
        const missing: string[] = [];
        if (!hooksStatus.preToolUseInstalled) missing.push('PreToolUse (Skill)');
        if (!hooksStatus.userPromptSubmitInstalled) missing.push('UserPromptSubmit');
        hooksWarning = `The "skills" widget is enabled, but Claude Code skills hooks are not synced (missing ${missing.join(', ')}). Run \`xstatusline install claude --sync-hooks\`.`;
      }
    }
  } else {
    const hasAnyManagedHooks =
      hooksStatus.preToolUseInstalled || hooksStatus.userPromptSubmitInstalled;
    hooksSynced = !hasAnyManagedHooks;
    if (hasAnyManagedHooks) {
      hooksWarning =
        'xstatusline-managed Claude skills hooks are installed, but the "skills" widget is not enabled in settings.json. Run `xstatusline install claude --sync-hooks` to remove them.';
    }
  }

  const claudeSkillsHooks: DoctorClaudeSkillsHooksReport = {
    usesSkillsWidget,
    statusLineManaged: hooksStatus.statusLineManaged,
    preToolUseInstalled: hooksStatus.preToolUseInstalled,
    userPromptSubmitInstalled: hooksStatus.userPromptSubmitInstalled,
    installed: hooksStatus.installed,
    synced: hooksSynced,
    ...(hooksStatus.hookCommand ? { hookCommand: hooksStatus.hookCommand } : {}),
    ...(hooksWarning ? { warning: hooksWarning } : {}),
  };

  // Jujutsu (.jj) repository + CLI binary check
  const jjRoot = detectJjRoot(options.cwd ?? process.cwd());
  let jj: DoctorJjReport;
  if (jjRoot) {
    const jjBinaryPath = findExecutableInPath('jj', effectiveEnvPath);
    const binaryDetected = Boolean(jjBinaryPath);
    jj = {
      inJjRepo: true,
      repoRoot: jjRoot,
      binaryDetected,
      ...(jjBinaryPath ? { binaryPath: jjBinaryPath } : {}),
      ...(!binaryDetected
        ? {
            warning: `Inside Jujutsu (.jj) repository at ${jjRoot}, but the "jj" CLI binary was not found in PATH.`,
          }
        : {}),
    };
  } else {
    jj = {
      inJjRepo: false,
      binaryDetected: false,
    };
  }

  const iterations = Math.max(1, options.benchmarkIterations ?? 5);
  const timings: number[] = [];
  for (let i = 0; i < iterations; i += 1) {
    const start = performance.now();
    await runPipeline(MOCK_RAW_PAYLOADS.claude, {
      harness: 'claude',
      config: loaded.config,
      terminalWidth: 120,
      skipEnrichers: true,
      allowCustomCommands: false,
    });
    timings.push(performance.now() - start);
  }

  const sum = timings.reduce((acc, v) => acc + v, 0);
  const benchmark: DoctorBenchmarkResult = {
    iterations,
    avgMs: round2(sum / timings.length),
    minMs: round2(Math.min(...timings)),
    maxMs: round2(Math.max(...timings)),
  };

  const updatePolicy = resolveUpdateSettings(loaded.config.update);
  const installInfo = detectInstallMethod({ env: effectiveEnv, envPath: effectiveEnvPath });
  const updateState = readUpdateState({ env: effectiveEnv });
  const updateAvailable = updateState.latestVersion
    ? isNewerVersion(updateState.latestVersion, APP_VERSION)
    : false;
  const update: DoctorUpdateReport = {
    currentVersion: APP_VERSION,
    installMethod: installInfo.method,
    ...(installInfo.globalBinMismatch ? { globalBinMismatch: true } : {}),
    mode: updatePolicy.mode,
    channel: updatePolicy.channel,
    checkIntervalHours: updatePolicy.checkIntervalHours,
    ...(updateState.latestVersion ? { latestVersion: updateState.latestVersion } : {}),
    updateAvailable,
    ...(updateState.lastCheckedAt !== undefined
      ? { lastCheckedAt: updateState.lastCheckedAt }
      : {}),
    ...(updateState.lastAutoUpdateStatus
      ? { lastAutoUpdateStatus: updateState.lastAutoUpdateStatus }
      : {}),
    ...(updateState.lastAutoUpdateTo ? { lastAutoUpdateTo: updateState.lastAutoUpdateTo } : {}),
    ...(updateState.lastAutoUpdateError
      ? { lastAutoUpdateError: updateState.lastAutoUpdateError }
      : {}),
  };

  return {
    nodeVersion,
    nodeSupported,
    platform: `${process.platform}-${process.arch}`,
    ...(claudeConfigDir ? { claudeConfigDir } : {}),
    config: {
      path: loaded.path,
      exists: loaded.exists,
      hasError: loaded.hasError,
      ...(configError ? { configError } : {}),
      theme: loaded.config.theme,
      iconStyle: loaded.config.iconStyle,
      colorLevel: loaded.config.colorLevel,
      lineCount: loaded.config.lines.length,
      warnings: loaded.warnings,
    },
    terminal: {
      width: getTerminalWidth(120, effectiveEnv, {
        probeTty: options.env === undefined,
      }),
      colorLevel: detectEnvColorLevel(effectiveEnv),
      colorTerm: effectiveEnv.COLORTERM,
      term: effectiveEnv.TERM,
      isTTY: Boolean(process.stdout.isTTY),
    },
    harnesses,
    claudeSkillsHooks,
    jj,
    update,
    glyphSample: {
      powerline: '\uE0B0  \uE0B4  \uE0B8  \uE0B1',
      nerdIcons: '\u{F06C4}  \u{F0674}  \u{F0B05}  \u{F09F0}  π  \uE0A0  \uF07C  \uE62B',
      emojis: '✻ ✦ ⊘ ❖ π 🧠 💰 🌿 ⚡',
    },
    benchmark,
  };
}

function formatStateBadge(state: HarnessInstallStatus['state']): string {
  switch (state) {
    case 'installed':
      return '✅ installed';
    case 'not-configured':
      return '⚪ not configured';
    case 'custom-hook':
      return '❗ custom hook';
    case 'not-detected':
      return '➖ not detected';
    case 'error':
      return '❌ config error';
  }
}

export function formatDoctorReport(report: DoctorReport, useColor = true): string {
  const theme = getTheme(report.config.theme);
  const lvl: 0 | 1 | 2 | 3 = useColor
    ? report.terminal.colorLevel > 0
      ? report.terminal.colorLevel
      : 3
    : 0;
  const heading = (title: string) =>
    colorizeAnsi(title, { fg: theme.accent, bold: true, colorLevel: lvl, theme });
  const dim = (text: string) => colorizeAnsi(text, { fg: theme.muted, colorLevel: lvl, theme });

  const lines: string[] = [];

  lines.push(heading('🩺 xstatusline Doctor'));
  lines.push('');

  // Environment
  lines.push(heading('Environment'));
  lines.push(
    `  Node.js:   v${report.nodeVersion} ${report.nodeSupported ? '✅ (>=20)' : '❌ (requires >=20)'}`,
  );
  lines.push(`  Platform:  ${report.platform}`);
  const updateSummary =
    report.update.updateAvailable && report.update.latestVersion
      ? `v${report.update.currentVersion} -> v${report.update.latestVersion} available (${report.update.installMethod}, mode=${report.update.mode}; run \`xsl update\`)`
      : `v${report.update.currentVersion} (${report.update.installMethod}, mode=${report.update.mode}, every ${report.update.checkIntervalHours}h)`;
  lines.push(`  Version:   ${updateSummary}`);
  if (report.update.lastAutoUpdateStatus === 'success' && report.update.lastAutoUpdateTo) {
    lines.push(`  AutoUpd:   ✅ last auto-updated to v${report.update.lastAutoUpdateTo}`);
  } else if (report.update.lastAutoUpdateStatus === 'failed' && report.update.lastAutoUpdateError) {
    lines.push(`  AutoUpd:   ❗ last auto-update failed: ${report.update.lastAutoUpdateError}`);
  }
  lines.push(
    `  Terminal:  ${report.terminal.width} cols · colorLevel=${report.terminal.colorLevel} · TERM=${report.terminal.term ?? 'unset'} · COLORTERM=${report.terminal.colorTerm ?? 'unset'}`,
  );
  if (report.claudeConfigDir) {
    lines.push(`  ClaudeDir: ${report.claudeConfigDir} ${dim('(via CLAUDE_CONFIG_DIR)')}`);
  }
  if (report.jj.inJjRepo) {
    const jjStatus = report.jj.binaryDetected
      ? `✅ jj found (${report.jj.binaryPath})`
      : '❗ jj binary not found in PATH';
    lines.push(`  Jujutsu:   ${jjStatus} ${dim(`(repo: ${report.jj.repoRoot})`)}`);
    if (report.jj.warning) {
      lines.push(`  ❗ ${report.jj.warning}`);
    }
  }
  lines.push('');

  // Config
  lines.push(heading('Configuration'));
  const pathBadge = report.config.hasError
    ? '❌ (config error — using defaults)'
    : report.config.exists
      ? '✅'
      : dim('(using defaults)');
  lines.push(`  Path:      ${report.config.path} ${pathBadge}`);
  lines.push(
    `  Active:    theme=${report.config.theme} · icons=${report.config.iconStyle} · color=${report.config.colorLevel} · lines=${report.config.lineCount}`,
  );
  if (report.config.hasError && report.config.configError) {
    lines.push(`  ❌ Config error: ${report.config.configError}`);
    lines.push(
      `  ${dim('Your existing settings.json was left untouched on disk. Fix the JSON/schema error or back it up before saving.')}`,
    );
  }
  if (report.config.warnings.length > 0) {
    for (const warning of report.config.warnings) {
      if (report.config.hasError && warning === report.config.configError) {
        continue;
      }
      lines.push(`  ❗ ${warning}`);
    }
  }
  lines.push('');

  // Harnesses
  lines.push(heading('Harnesses'));
  const harnessIcons = getIconSet('emoji');
  for (const h of report.harnesses) {
    const iconGlyph = harnessIcons[h.harnessId];
    const styledIcon = colorizeAnsi(iconGlyph, {
      fg: theme.harnessBadges[h.harnessId].bg,
      bold: true,
      colorLevel: lvl,
      theme,
    });
    const ver = h.version
      ? h.version.startsWith('v')
        ? h.version
        : `v${h.version}`
      : h.detected
        ? 'detected'
        : 'not found';
    const mode = h.mode ? ` (${h.mode})` : '';
    lines.push(
      `  ${styledIcon} ${padRight(h.displayName, 22)} ${padRight(formatStateBadge(h.state), 20)} ${dim(`${ver}${mode}`)}`,
    );
    lines.push(`    ${dim(h.configPath)}`);
    if (h.details) {
      lines.push(`    ${dim(h.details)}`);
    }
  }
  if (
    report.claudeSkillsHooks.usesSkillsWidget ||
    report.claudeSkillsHooks.preToolUseInstalled ||
    report.claudeSkillsHooks.userPromptSubmitInstalled
  ) {
    const hooksBadge = report.claudeSkillsHooks.synced
      ? '✅ synced (PreToolUse + UserPromptSubmit)'
      : '❗ out of sync';
    lines.push(`  Skills hooks (Claude): ${hooksBadge}`);
    if (report.claudeSkillsHooks.warning) {
      lines.push(`    ❗ ${report.claudeSkillsHooks.warning}`);
    }
  }
  lines.push('');

  // Glyph self-check
  lines.push(heading('Glyph & Font Self-Check'));
  lines.push(`  Powerline: ${report.glyphSample.powerline}`);
  lines.push(`  Nerd Font: ${report.glyphSample.nerdIcons}`);
  lines.push(`  Emojis:    ${report.glyphSample.emojis}`);
  lines.push(
    `  ${dim('Tip: If Powerline/Nerd glyphs show as boxes, install a Nerd Font or set iconStyle="emoji" / "text".')}`,
  );
  lines.push('');

  // Benchmark
  lines.push(heading('Render Latency Benchmark'));
  lines.push(
    `  Claude fixture (${report.benchmark.iterations} runs, skipEnrichers): avg ${report.benchmark.avgMs}ms · min ${report.benchmark.minMs}ms · max ${report.benchmark.maxMs}ms`,
  );

  return lines.join('\n');
}

/**
 * CLI `doctor` subcommand: inspects Node, config, 4 harnesses, terminal glyphs,
 * and render performance benchmark.
 */
export async function runDoctorCommand(options: DoctorCommandOptions = {}): Promise<number> {
  const stdout = options.stdout ?? process.stdout;
  const report = await collectDoctorReport({
    homeDir: options.homeDir,
    envPath: options.envPath,
    env: options.env,
    cwd: options.cwd,
    configPath: options.configPath,
  });

  if (options.json) {
    stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    stdout.write(`${formatDoctorReport(report, report.terminal.colorLevel > 0)}\n`);
  }
  return 0;
}
