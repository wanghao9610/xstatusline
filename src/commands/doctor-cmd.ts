import { MOCK_RAW_PAYLOADS } from '../adapters/fixtures.js';
import { loadConfigSafe } from '../config/store.js';
import { runPipeline } from '../core/pipeline.js';
import type { HarnessInstallStatus } from '../core/types.js';
import { detectAllHarnesses } from '../installers/manager.js';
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

export interface DoctorReport {
  nodeVersion: string;
  nodeSupported: boolean;
  platform: string;
  config: {
    path: string;
    exists: boolean;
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
  configPath?: string;
  benchmarkIterations?: number;
}

export interface DoctorCommandOptions {
  json?: boolean;
  homeDir?: string;
  envPath?: string;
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

  const loaded = loadConfigSafe({ configPath: options.configPath });
  const harnesses = await detectAllHarnesses({
    homeDir: options.homeDir,
    envPath: options.envPath,
  });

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

  return {
    nodeVersion,
    nodeSupported,
    platform: `${process.platform}-${process.arch}`,
    config: {
      path: loaded.path,
      exists: loaded.exists,
      theme: loaded.config.theme,
      iconStyle: loaded.config.iconStyle,
      colorLevel: loaded.config.colorLevel,
      lineCount: loaded.config.lines.length,
      warnings: loaded.warnings,
    },
    terminal: {
      width: getTerminalWidth(120),
      colorLevel: detectEnvColorLevel(),
      colorTerm: process.env.COLORTERM,
      term: process.env.TERM,
      isTTY: Boolean(process.stdout.isTTY),
    },
    harnesses,
    glyphSample: {
      powerline: '\uE0B0  \uE0B4  \uE0B8  \uE0B1',
      nerdIcons: '\u{F06C4}  \u{F0674}  \u{F0B05}  \u{F09F0}  \uE0A0  \uF07C  \uE62B',
      emojis: '✻ ✦ ⊘ ❖ 🧠 💰 🌿 ⚡',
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
  lines.push(
    `  Terminal:  ${report.terminal.width} cols · colorLevel=${report.terminal.colorLevel} · TERM=${report.terminal.term ?? 'unset'} · COLORTERM=${report.terminal.colorTerm ?? 'unset'}`,
  );
  lines.push('');

  // Config
  lines.push(heading('Configuration'));
  lines.push(
    `  Path:      ${report.config.path} ${report.config.exists ? '✅' : dim('(using defaults)')}`,
  );
  lines.push(
    `  Active:    theme=${report.config.theme} · icons=${report.config.iconStyle} · color=${report.config.colorLevel} · lines=${report.config.lineCount}`,
  );
  if (report.config.warnings.length > 0) {
    for (const warning of report.config.warnings) {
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
    configPath: options.configPath,
  });

  if (options.json) {
    stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    stdout.write(`${formatDoctorReport(report, report.terminal.colorLevel > 0)}\n`);
  }
  return 0;
}
