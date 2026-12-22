import path from 'node:path';
import { loadConfigSafe, type LoadConfigResult } from '../config/store.js';
import {
  PRIMARY_HARNESS_IDS,
  type HarnessCommandMode,
  type HarnessInstallStatus,
  type InstallActionResult,
  type PrimaryHarnessId,
} from '../core/types.js';
import {
  CLAUDE_REFRESH_INTERVAL_MAX,
  CLAUDE_REFRESH_INTERVAL_MIN,
  applyInstall,
  applyUninstall,
  detectAllHarnesses,
  planInstall,
  planUninstall,
  syncClaudeWidgetHooks,
  type HostStatuslineParams,
  type InstallActionOptions,
} from '../installers/manager.js';
import {
  ANSI,
  paint,
  parsePositiveInt,
  parsePrimaryHarnessId,
  readFlagValue,
  shouldUseColor,
  type CommandIO,
} from './cli-utils.js';

export type { CommandIO };
export type InstallTarget = PrimaryHarnessId | 'all';

export interface ParsedInstallArgs {
  target?: InstallTarget;
  dryRun: boolean;
  commandMode: HarnessCommandMode;
  localBinPath?: string;
  codexMode?: 'mcp' | 'legacy';
  refreshInterval?: number | null;
  hideVimIndicator?: boolean;
  stackWithDefault?: boolean;
  syncHooks: boolean;
  configPath?: string;
  force: boolean;
  json: boolean;
  homeDir?: string;
  help: boolean;
  error?: string;
}

const VALID_MODES = new Set<HarnessCommandMode>(['global', 'npx', 'local']);
const VALID_CODEX_MODES = new Set<'mcp' | 'legacy'>(['mcp', 'legacy']);

export function parseInstallArgs(argv: string[]): ParsedInstallArgs {
  const result: ParsedInstallArgs = {
    dryRun: false,
    commandMode: 'global',
    syncHooks: false,
    force: false,
    json: argv.includes('--json'),
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;

    if (token === '-h' || token === '--help') {
      result.help = true;
      return result;
    }
    if (token === '--dry-run' || token === '-n') {
      result.dryRun = true;
      continue;
    }
    if (token === '--force' || token === '-f') {
      result.force = true;
      continue;
    }
    if (token === '--json') {
      result.json = true;
      continue;
    }
    if (token === '--hide-vim-indicator') {
      result.hideVimIndicator = true;
      continue;
    }
    if (token === '--no-hide-vim-indicator') {
      result.hideVimIndicator = false;
      continue;
    }
    if (token === '--stack-with-default') {
      result.stackWithDefault = true;
      continue;
    }
    if (token === '--no-stack-with-default') {
      result.stackWithDefault = false;
      continue;
    }
    if (token === '--sync-hooks') {
      result.syncHooks = true;
      continue;
    }
    if (token === '--refresh-interval' || token.startsWith('--refresh-interval=')) {
      const parsed = readFlagValue(argv, i, '--refresh-interval');
      if (parsed.error) {
        result.error = parsed.error;
        return result;
      }
      i = parsed.nextIndex;
      const rawValue = parsed.value!.trim();
      if (rawValue.toLowerCase() === 'off') {
        result.refreshInterval = null;
        continue;
      }
      const num = parsePositiveInt(rawValue, '--refresh-interval');
      if (num.error) {
        result.error = `Invalid --refresh-interval "${parsed.value}". Expected a positive integer (${CLAUDE_REFRESH_INTERVAL_MIN}-${CLAUDE_REFRESH_INTERVAL_MAX} for Claude, seconds for Grok) or "off".`;
        return result;
      }
      result.refreshInterval = num.value;
      continue;
    }
    if (token === '--config' || token.startsWith('--config=')) {
      const parsed = readFlagValue(argv, i, '--config');
      if (parsed.error) {
        result.error = parsed.error;
        return result;
      }
      i = parsed.nextIndex;
      result.configPath = parsed.value;
      continue;
    }
    if (token === '--mode' || token.startsWith('--mode=')) {
      const parsed = readFlagValue(argv, i, '--mode');
      if (parsed.error) {
        result.error = parsed.error;
        return result;
      }
      i = parsed.nextIndex;
      const mode = parsed.value!.toLowerCase() as HarnessCommandMode;
      if (!VALID_MODES.has(mode)) {
        result.error = `Invalid --mode "${parsed.value}". Expected one of: global, npx, local.`;
        return result;
      }
      result.commandMode = mode;
      continue;
    }
    if (token === '--local-bin' || token.startsWith('--local-bin=')) {
      const parsed = readFlagValue(argv, i, '--local-bin');
      if (parsed.error) {
        result.error = parsed.error;
        return result;
      }
      i = parsed.nextIndex;
      result.localBinPath = parsed.value;
      continue;
    }
    if (token === '--codex-mode' || token.startsWith('--codex-mode=')) {
      const parsed = readFlagValue(argv, i, '--codex-mode');
      if (parsed.error) {
        result.error = parsed.error;
        return result;
      }
      i = parsed.nextIndex;
      const codexMode = parsed.value!.toLowerCase() as 'mcp' | 'legacy';
      if (!VALID_CODEX_MODES.has(codexMode)) {
        result.error = `Invalid --codex-mode "${parsed.value}". Expected one of: mcp, legacy.`;
        return result;
      }
      result.codexMode = codexMode;
      continue;
    }
    if (token === '--home' || token.startsWith('--home=')) {
      const parsed = readFlagValue(argv, i, '--home');
      if (parsed.error) {
        result.error = parsed.error;
        return result;
      }
      i = parsed.nextIndex;
      result.homeDir = parsed.value;
      continue;
    }
    if (token.startsWith('-')) {
      result.error = `Unknown option: ${token}`;
      return result;
    }

    const mapped: InstallTarget | undefined =
      token.toLowerCase() === 'all' ? 'all' : parsePrimaryHarnessId(token);
    if (!mapped) {
      result.error = `Unknown harness target "${token}". Expected: claude, agy, grok, codex, pi, or all.`;
      return result;
    }
    if (result.target) {
      result.error = `Unexpected extra target "${token}". Specify a single harness or "all".`;
      return result;
    }
    result.target = mapped;
  }

  if (
    (result.target === 'claude' || result.target === 'pi') &&
    typeof result.refreshInterval === 'number' &&
    (result.refreshInterval < CLAUDE_REFRESH_INTERVAL_MIN ||
      result.refreshInterval > CLAUDE_REFRESH_INTERVAL_MAX)
  ) {
    result.error = `Invalid --refresh-interval "${result.refreshInterval}" for ${result.target}. Expected an integer between ${CLAUDE_REFRESH_INTERVAL_MIN} and ${CLAUDE_REFRESH_INTERVAL_MAX}, or "off".`;
    return result;
  }

  if (result.target === 'grok' && result.refreshInterval === null) {
    result.error =
      'Invalid --refresh-interval "off" for grok. Expected a positive integer in seconds.';
    return result;
  }

  return result;
}

export function formatInstallUsage(action: 'install' | 'uninstall'): string {
  const lines = [
    `Usage: xstatusline ${action} [claude|agy|grok|codex|pi|all] [options]`,
    '',
    'Options:',
    '  --dry-run, -n               Preview unified diff without writing any files',
  ];

  if (action === 'install') {
    lines.push('  --mode <global|npx|local>   Command invocation mode (default: global)');
    lines.push('  --local-bin <path>          Custom binary/script path for --mode local');
  }

  lines.push('  --codex-mode <mcp|legacy>   Codex CLI integration mode (default: mcp)');
  if (action === 'install') {
    lines.push(
      '  --refresh-interval <n|off>  Host refresh interval (Claude/Pi: 1-60 or "off", Grok: seconds)',
    );
    lines.push('  --[no-]hide-vim-indicator   Toggle Claude Code statusLine.hideVimModeIndicator');
    lines.push(
      '  --[no-]stack-with-default   Toggle Antigravity CLI statusLine.stack_with_default',
    );
    lines.push(
      '  --sync-hooks                Sync xstatusline-managed Claude Code hooks for the skills widget',
    );
    lines.push('  --config <file>             Override xstatusline settings.json path');
    lines.push(
      '  --force, -f                 Include undetected CLIs with "all" (custom hooks are warned & backed up to .bak)',
    );
  } else {
    lines.push('  --force, -f                 Remove non-xstatusline custom hooks too');
  }
  lines.push('  --home <dir>                Override home directory for harness config detection');
  lines.push('  --json                      Output structured JSON result');
  lines.push('  -h, --help                  Show this help message');
  lines.push('');
  lines.push('Examples:');
  if (action === 'install') {
    lines.push('  xstatusline install all --dry-run');
    lines.push('  xstatusline install claude --refresh-interval 10 --hide-vim-indicator');
    lines.push('  xstatusline install claude --sync-hooks');
    lines.push('  xstatusline install agy --stack-with-default');
    lines.push('  xstatusline install codex --mode npx');
    lines.push('  xstatusline install codex --codex-mode legacy');
  } else {
    lines.push('  xstatusline uninstall claude --dry-run');
    lines.push('  xstatusline uninstall all');
    lines.push('  xstatusline uninstall grok --force');
  }
  return `${lines.join('\n')}\n`;
}

function formatStateBadge(state: HarnessInstallStatus['state'], useColor: boolean): string {
  switch (state) {
    case 'installed':
      return paint('● Installed', ANSI.green, useColor);
    case 'custom-hook':
      return paint('▲ Custom Hook', ANSI.yellow, useColor);
    case 'not-configured':
      return paint('○ Not Configured', ANSI.cyan, useColor);
    case 'not-detected':
      return paint('· Not Detected', ANSI.dim, useColor);
    case 'error':
      return paint('✖ Config Error', ANSI.red, useColor);
  }
}

export function formatStatusTable(statuses: HarnessInstallStatus[], useColor = true): string {
  const header = [
    'Harness'.padEnd(23),
    'Version'.padEnd(14),
    'Status'.padEnd(18),
    'Config Path',
  ].join('  ');

  const lines = [paint(header, ANSI.bold, useColor), paint('─'.repeat(84), ANSI.dim, useColor)];

  for (const s of statuses) {
    const versionText = s.version
      ? s.mode
        ? `${s.version} (${s.mode})`
        : s.version
      : s.detected
        ? 'detected'
        : '—';
    const rawStateLen =
      s.state === 'installed'
        ? '● Installed'.length
        : s.state === 'custom-hook'
          ? '▲ Custom Hook'.length
          : s.state === 'not-configured'
            ? '○ Not Configured'.length
            : s.state === 'not-detected'
              ? '· Not Detected'.length
              : '✖ Config Error'.length;
    const statePad = ' '.repeat(Math.max(0, 18 - rawStateLen));

    lines.push(
      `${s.displayName.padEnd(23)}  ${versionText.padEnd(14)}  ${formatStateBadge(s.state, useColor)}${statePad}  ${s.configPath}`,
    );
  }

  return `${lines.join('\n')}\n`;
}

export function formatDiffForTerminal(diff: string, useColor = true): string {
  if (!diff.trim()) {
    return '';
  }
  const lines = diff.replace(/\r\n/g, '\n').split('\n');
  if (lines[lines.length - 1] === '') {
    lines.pop();
  }

  const colored = lines.map((line) => {
    if (line.startsWith('+++') || line.startsWith('---')) {
      return paint(line, ANSI.dim, useColor);
    }
    if (line.startsWith('@@')) {
      return paint(line, ANSI.cyan, useColor);
    }
    if (line.startsWith('+')) {
      return paint(line, ANSI.green, useColor);
    }
    if (line.startsWith('-')) {
      return paint(line, ANSI.red, useColor);
    }
    return line;
  });

  return `${colored.join('\n')}\n`;
}

function formatActionOutcome(result: InstallActionResult, useColor: boolean): string {
  if (!result.success) {
    return paint('✖ Failed', ANSI.red, useColor);
  }
  if (!result.changed) {
    return paint('· Unchanged', ANSI.dim, useColor);
  }
  if (result.dryRun) {
    return paint('~ Planned (dry-run)', ANSI.cyan, useColor);
  }
  return paint(result.action === 'install' ? '✓ Installed' : '✓ Uninstalled', ANSI.green, useColor);
}

export function formatInstallResults(results: InstallActionResult[], useColor = true): string {
  const out: string[] = [];

  const header = ['Harness'.padEnd(10), 'Outcome'.padEnd(21), 'Config Path'].join('  ');
  out.push(paint(header, ANSI.bold, useColor));
  out.push(paint('─'.repeat(78), ANSI.dim, useColor));

  for (const r of results) {
    const rawLabel = !r.success
      ? '✖ Failed'
      : !r.changed
        ? '· Unchanged'
        : r.dryRun
          ? '~ Planned (dry-run)'
          : r.action === 'install'
            ? '✓ Installed'
            : '✓ Uninstalled';
    const pad = ' '.repeat(Math.max(0, 21 - rawLabel.length));
    out.push(
      `${r.harnessId.padEnd(10)}  ${formatActionOutcome(r, useColor)}${pad}  ${r.configPath}`,
    );
  }

  for (const r of results) {
    const hasDetails =
      Boolean(r.diff) || Boolean(r.backupPath) || Boolean(r.warnings?.length) || !r.success;
    if (!hasDetails) continue;

    out.push('');
    out.push(paint(`[${r.harnessId}] ${r.message}`, ANSI.bold, useColor));

    if (r.backupPath) {
      out.push(`  ${paint('Backup:', ANSI.cyan, useColor)} ${r.backupPath}`);
    }

    if (r.warnings && r.warnings.length > 0) {
      for (const warning of r.warnings) {
        out.push(`  ${paint('Warning:', ANSI.yellow, useColor)} ${warning}`);
      }
    }

    if (r.diff) {
      out.push('');
      out.push(formatDiffForTerminal(r.diff, useColor).trimEnd());
    }
  }

  return `${out.join('\n')}\n`;
}

function loadConfigForInstall(parsed: ParsedInstallArgs, io: CommandIO): LoadConfigResult {
  const configEnv: NodeJS.ProcessEnv | undefined = parsed.configPath
    ? io.env
    : parsed.homeDir
      ? {
          ...(io.env ?? {}),
          HOME: path.resolve(parsed.homeDir),
        }
      : io.env;
  return loadConfigSafe({ configPath: parsed.configPath, env: configEnv });
}

function buildHostParamsForHarness(
  harnessId: PrimaryHarnessId,
  parsed: ParsedInstallArgs,
): HostStatuslineParams | undefined {
  const params: HostStatuslineParams = {};
  if (harnessId === 'claude') {
    if (parsed.refreshInterval !== undefined) {
      params.claudeRefreshInterval = parsed.refreshInterval;
    }
    if (parsed.hideVimIndicator !== undefined) {
      params.claudeHideVimModeIndicator = parsed.hideVimIndicator;
    }
  } else if (harnessId === 'agy') {
    if (parsed.stackWithDefault !== undefined) {
      params.agyStackWithDefault = parsed.stackWithDefault;
    }
  } else if (harnessId === 'grok') {
    if (typeof parsed.refreshInterval === 'number') {
      params.grokRefreshInterval = parsed.refreshInterval;
    }
  } else if (harnessId === 'pi') {
    if (parsed.refreshInterval !== undefined) {
      params.piRefreshInterval = parsed.refreshInterval;
    }
  }
  return Object.keys(params).length > 0 ? params : undefined;
}

async function executeHarnessAction(
  action: 'install' | 'uninstall',
  argv: string[],
  io: CommandIO = {},
): Promise<number> {
  const stdout = io.stdout ?? ((text: string) => process.stdout.write(text));
  const stderr = io.stderr ?? ((text: string) => process.stderr.write(text));
  const useColor = shouldUseColor(io);

  const parsed = parseInstallArgs(argv);
  if (parsed.help) {
    stdout(formatInstallUsage(action));
    return 0;
  }

  if (parsed.error) {
    if (parsed.json) {
      stderr(`${JSON.stringify({ ok: false, error: parsed.error }, null, 2)}\n`);
    } else {
      stderr(`${paint('Error:', ANSI.red, useColor)} ${parsed.error}\n\n`);
      stderr(formatInstallUsage(action));
    }
    return 1;
  }

  // Allow standalone `xstatusline install --sync-hooks` to sync Claude skills hooks directly.
  if (!parsed.target && action === 'install' && parsed.syncHooks) {
    const loaded = loadConfigForInstall(parsed, io);
    const notes: string[] = loaded.hasError ? [...loaded.warnings] : [];
    const syncRes = syncClaudeWidgetHooks(loaded.config, {
      dryRun: parsed.dryRun,
      homeDir: parsed.homeDir,
      env: io.env,
    });
    const results = [syncRes];

    if (parsed.json) {
      stdout(
        `${JSON.stringify(
          {
            action,
            dryRun: parsed.dryRun,
            ok: syncRes.success,
            notes: notes.length > 0 ? notes : undefined,
            results,
          },
          null,
          2,
        )}\n`,
      );
    } else {
      stdout(formatInstallResults(results, useColor));
      for (const note of notes) {
        stdout(`${paint('Note:', ANSI.dim, useColor)} ${note}\n`);
      }
      if (parsed.dryRun && syncRes.changed) {
        stdout(
          `\n${paint('Dry run complete:', ANSI.cyan, useColor)} no files were modified. Re-run without \`--dry-run\` to apply changes (existing files are backed up as \`.bak\`).\n`,
        );
      }
    }

    return syncRes.success ? 0 : 1;
  }

  // If no target was given, show current detection table and usage guidance.
  if (!parsed.target) {
    const statuses = await detectAllHarnesses({ homeDir: parsed.homeDir, env: io.env });
    if (parsed.json) {
      stdout(`${JSON.stringify({ action, statuses }, null, 2)}\n`);
    } else {
      stdout(formatStatusTable(statuses, useColor));
      stdout(
        `\nRun \`xstatusline ${action} <claude|agy|grok|codex|pi|all>\` (add \`--dry-run\` to preview).\n`,
      );
    }
    return 0;
  }

  let targets: PrimaryHarnessId[];
  const skippedNotes: string[] = [];

  if (parsed.target === 'all') {
    const statuses = await detectAllHarnesses({ homeDir: parsed.homeDir, env: io.env });
    if (action === 'install') {
      if (parsed.force) {
        targets = [...PRIMARY_HARNESS_IDS];
      } else {
        const detected = statuses
          .filter((s) => s.detected || s.configExists)
          .map((s) => s.harnessId);

        if (detected.length > 0) {
          targets = detected;
          const skipped = PRIMARY_HARNESS_IDS.filter((id) => !detected.includes(id));
          if (skipped.length > 0) {
            skippedNotes.push(
              `Skipped undetected harnesses: ${skipped.join(', ')} (pass --force to include all).`,
            );
          }
        } else if (parsed.dryRun) {
          targets = [...PRIMARY_HARNESS_IDS];
          skippedNotes.push(
            `No host CLI binaries detected in PATH; previewing all ${PRIMARY_HARNESS_IDS.length} harnesses in dry-run mode.`,
          );
        } else {
          if (parsed.json) {
            stdout(
              `${JSON.stringify({ action, dryRun: false, results: [], statuses, message: 'No supported CLI harnesses detected in PATH.' }, null, 2)}\n`,
            );
          } else {
            stdout(formatStatusTable(statuses, useColor));
            stdout(
              `\n${paint('Note:', ANSI.yellow, useColor)} No supported CLI harnesses detected in PATH. Specify a harness explicitly (e.g. \`xstatusline install claude\`) or pass \`--force\`.\n`,
            );
          }
          return 0;
        }
      }
    } else {
      // uninstall all
      targets = statuses
        .filter((s) => s.state === 'installed' || (parsed.force && s.configExists))
        .map((s) => s.harnessId);

      if (targets.length === 0) {
        if (parsed.json) {
          stdout(
            `${JSON.stringify({ action, dryRun: parsed.dryRun, results: [], message: 'No installed xstatusline hooks found.' }, null, 2)}\n`,
          );
        } else {
          stdout(
            'No installed xstatusline hooks found across Claude Code, AGY, Grok, Codex, or Pi.\n',
          );
        }
        return 0;
      }
    }
  } else {
    targets = [parsed.target];
  }

  const needsConfig =
    action === 'install' &&
    (targets.includes('claude') ||
      targets.includes('grok') ||
      targets.includes('pi') ||
      parsed.syncHooks ||
      (targets.includes('codex') && parsed.codexMode === 'legacy'));
  const loadedConfig = needsConfig ? loadConfigForInstall(parsed, io) : undefined;
  if (loadedConfig?.hasError) {
    skippedNotes.push(...loadedConfig.warnings);
  }

  const baseActionOptions: InstallActionOptions = {
    dryRun: parsed.dryRun,
    commandMode: parsed.commandMode,
    localBinPath: parsed.localBinPath,
    codexMode: parsed.codexMode,
    force: parsed.force,
    homeDir: parsed.homeDir,
    env: io.env,
  };

  const results: InstallActionResult[] = [];
  for (const harnessId of targets) {
    const perHarnessOptions: InstallActionOptions =
      action === 'install'
        ? {
            ...baseActionOptions,
            hostParams: buildHostParamsForHarness(harnessId, parsed),
            config:
              harnessId === 'claude' || harnessId === 'grok' || harnessId === 'pi'
                ? loadedConfig?.config
                : harnessId === 'codex' &&
                    parsed.codexMode === 'legacy' &&
                    loadedConfig &&
                    (loadedConfig.exists || Boolean(parsed.configPath))
                  ? loadedConfig.config
                  : undefined,
            syncHooks: harnessId === 'claude' ? parsed.syncHooks : undefined,
          }
        : baseActionOptions;

    const res =
      action === 'install'
        ? parsed.dryRun
          ? await planInstall(harnessId, perHarnessOptions)
          : await applyInstall(harnessId, perHarnessOptions)
        : parsed.dryRun
          ? await planUninstall(harnessId, perHarnessOptions)
          : await applyUninstall(harnessId, perHarnessOptions);
    results.push(res);
  }

  if (parsed.json) {
    stdout(
      `${JSON.stringify(
        {
          action,
          dryRun: parsed.dryRun,
          ok: results.every((r) => r.success),
          notes: skippedNotes.length > 0 ? skippedNotes : undefined,
          results,
        },
        null,
        2,
      )}\n`,
    );
  } else {
    stdout(formatInstallResults(results, useColor));
    for (const note of skippedNotes) {
      stdout(`${paint('Note:', ANSI.dim, useColor)} ${note}\n`);
    }
    if (parsed.dryRun && results.some((r) => r.changed)) {
      stdout(
        `\n${paint('Dry run complete:', ANSI.cyan, useColor)} no files were modified. Re-run without \`--dry-run\` to apply changes (existing files are backed up as \`.bak\`).\n`,
      );
    }
  }

  return results.every((r) => r.success) ? 0 : 1;
}

/**
 * Execute the `xstatusline install` CLI subcommand.
 */
export async function runInstallCommand(argv: string[], io?: CommandIO): Promise<number> {
  return executeHarnessAction('install', argv, io);
}

/**
 * Execute the `xstatusline uninstall` CLI subcommand.
 */
export async function runUninstallCommand(argv: string[], io?: CommandIO): Promise<number> {
  return executeHarnessAction('uninstall', argv, io);
}
