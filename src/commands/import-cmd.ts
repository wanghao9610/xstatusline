import fs from 'node:fs';
import path from 'node:path';
import {
  createDefaultConfig,
  expandHome,
  getCcstatuslineConfigPath,
  getConfigPath,
} from '../config/defaults.js';
import type { StatuslineConfig } from '../config/schema.js';
import { loadConfigSafe, saveConfig } from '../config/store.js';
import {
  MAX_IMPORT_BYTES,
  SHARE_CODE_PREFIX,
  extractCustomCommands,
  importConfigFromFile,
  importConfigFromText,
  isShareCode,
  mergeImportedConfig,
  stripCustomCommands,
  type CustomCommandEntry,
  type DetectedImportFormat,
  type ImportSourceFormat,
  type UnifiedImportResult,
} from '../config/transfer.js';
import { formatUnifiedDiff } from '../installers/json-editor.js';
import { escapeTerminalControls, escapeTerminalControlsPreserveNewlines } from '../render/ansi.js';
import { ANSI, paint, readFlagValue, shouldUseColor, type CommandIO } from './cli-utils.js';
import { createSystemClipboard } from './clipboard.js';
import { formatDiffForTerminal } from './install-cmd.js';

export type ImportSource = ImportSourceFormat;
export type ImportApplyMode = 'merge' | 'replace';

const MAX_STDIN_BYTES = MAX_IMPORT_BYTES;

export interface ParsedImportArgs {
  from: ImportSource;
  fromExplicit: boolean;
  source?: string;
  sourcePath?: string;
  code?: string;
  clipboard: boolean;
  useStdin: boolean;
  targetPath?: string;
  merge: boolean;
  allowCommands: boolean;
  stripCommands: boolean;
  dryRun: boolean;
  force: boolean;
  json: boolean;
  help: boolean;
  error?: string;
}

export function parseImportArgs(argv: string[]): ParsedImportArgs {
  const result: ParsedImportArgs = {
    from: 'auto',
    fromExplicit: false,
    clipboard: false,
    useStdin: false,
    merge: false,
    allowCommands: false,
    stripCommands: false,
    dryRun: false,
    force: false,
    json: argv.includes('--json'),
    help: false,
  };

  let hasPositional = false;
  let hasPathFlag = false;
  let hasCodeFlag = false;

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
    if (token === '--merge') {
      result.merge = true;
      continue;
    }
    if (token === '--json') {
      result.json = true;
      continue;
    }
    if (token === '-c' || token === '--clipboard') {
      result.clipboard = true;
      continue;
    }
    if (token === '--allow-commands') {
      result.allowCommands = true;
      continue;
    }
    if (token === '--strip-commands') {
      result.stripCommands = true;
      continue;
    }
    if (token === '--from' || token.startsWith('--from=')) {
      const parsed = readFlagValue(argv, i, '--from');
      if (parsed.error) {
        result.error = parsed.error;
        return result;
      }
      i = parsed.nextIndex;
      const source = parsed.value!.trim().toLowerCase();
      if (source !== 'auto' && source !== 'xstatusline' && source !== 'ccstatusline') {
        result.error = `Unsupported import source "${parsed.value}". Supported sources: auto, xstatusline, ccstatusline.`;
        return result;
      }
      result.from = source;
      result.fromExplicit = true;
      continue;
    }
    if (token === '--path' || token.startsWith('--path=')) {
      const parsed = readFlagValue(argv, i, '--path');
      if (parsed.error) {
        result.error = parsed.error;
        return result;
      }
      i = parsed.nextIndex;
      hasPathFlag = true;
      result.sourcePath = parsed.value;
      result.source = parsed.value;
      continue;
    }
    if (token === '--code' || token.startsWith('--code=')) {
      const parsed = readFlagValue(argv, i, '--code');
      if (parsed.error) {
        result.error = parsed.error;
        return result;
      }
      i = parsed.nextIndex;
      hasCodeFlag = true;
      result.code = parsed.value;
      result.source = parsed.value;
      continue;
    }
    if (
      token === '--output' ||
      token.startsWith('--output=') ||
      token === '--config' ||
      token.startsWith('--config=')
    ) {
      const flag = token.startsWith('--config') ? '--config' : '--output';
      const parsed = readFlagValue(argv, i, flag);
      if (parsed.error) {
        result.error = parsed.error;
        return result;
      }
      i = parsed.nextIndex;
      result.targetPath = parsed.value;
      continue;
    }
    if (token === '-') {
      if (hasPositional) {
        result.error = `Unexpected extra argument: ${token}`;
        return result;
      }
      hasPositional = true;
      result.useStdin = true;
      result.source = '-';
      continue;
    }
    if (token.startsWith('-')) {
      result.error = `Unknown option: ${token}`;
      return result;
    }

    if (hasPositional) {
      result.error = `Unexpected extra argument: ${token}`;
      return result;
    }
    hasPositional = true;
    result.source = token;
    if (isShareCode(token)) {
      result.code = token;
    } else {
      result.sourcePath = token;
    }
  }

  if (result.allowCommands && result.stripCommands) {
    result.error = 'Cannot combine --allow-commands and --strip-commands.';
    return result;
  }

  const sourceCount =
    Number(hasPositional) + Number(hasPathFlag) + Number(hasCodeFlag) + Number(result.clipboard);
  if (sourceCount > 1) {
    result.error = 'Specify only one import source ([source], --path, --code, or --clipboard).';
    return result;
  }

  return result;
}

export function formatImportUsage(): string {
  return [
    'Usage: xstatusline import [source] [options]',
    '',
    'Import configuration from an xstatusline JSON file, xsl1: share code,',
    'ccstatusline v1-v4 settings.json, stdin pipe (-), or the system clipboard.',
    '',
    'Arguments:',
    '  [source]               File path, xsl1:... share code, or "-" to read from stdin',
    '',
    'Options:',
    '  --from <format>        auto (default) | xstatusline | ccstatusline',
    '  --path <file>          Path to source config file',
    '  --code <xsl1:...>      Import directly from an xsl1: share code',
    '  -c, --clipboard        Read config JSON or share code from the system clipboard',
    '  --output, --config <f> Target xstatusline settings.json path',
    '  --merge                Overlay only explicitly present fields into existing settings.json (preserves local settings & harness overrides; creates .bak backup)',
    '  --allow-commands       Trust and keep custom-command widgets during import',
    '  --strip-commands       Remove all custom-command widgets during import',
    '  --dry-run, -n          Preview imported config and diff without writing',
    '  --force, -f            Overwrite existing xstatusline settings.json (creates .bak backup)',
    '  --json                 Output structured JSON result',
    '  -h, --help             Show this help message',
    '',
    'Examples:',
    '  xstatusline import ./my-statusline.json --dry-run',
    '  xstatusline import ./theme-patch.json --merge --dry-run',
    '  xstatusline import "xsl1:..." --force',
    '  xstatusline import --clipboard --strip-commands',
    '  xstatusline export | xstatusline import - --dry-run',
    '  xstatusline import --from ccstatusline --dry-run',
    '',
  ].join('\n');
}

async function readAllStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of process.stdin) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : (chunk as Buffer);
    totalBytes += buf.length;
    if (totalBytes > MAX_STDIN_BYTES) {
      throw new Error(`Stdin input exceeds maximum allowed size (${MAX_STDIN_BYTES} bytes).`);
    }
    chunks.push(buf);
  }

  return Buffer.concat(chunks).toString('utf8');
}

function formatDetectedLabel(format: DetectedImportFormat): string {
  switch (format) {
    case 'ccstatusline':
      return 'ccstatusline';
    case 'xstatusline-code':
      return 'xstatusline share code';
    case 'xstatusline-json':
      return 'xstatusline JSON';
  }
}

function formatCommandEntry(entry: CustomCommandEntry): string {
  const safeId = escapeTerminalControls(entry.widgetId);
  const cmdText = entry.command.trim() ? escapeTerminalControls(entry.command) : '<empty command>';
  return `[${entry.scope} line ${entry.lineIndex + 1}, #${entry.widgetIndex + 1} (${safeId})] ${cmdText}`;
}

/**
 * Execute the `xstatusline import` CLI subcommand.
 */
export async function runImportCommand(argv: string[], io: CommandIO = {}): Promise<number> {
  const stdout = io.stdout ?? ((text: string) => process.stdout.write(text));
  const stderr = io.stderr ?? ((text: string) => process.stderr.write(text));
  const env = io.env ?? process.env;
  const useColor = shouldUseColor(io);

  const parsed = parseImportArgs(argv);
  if (parsed.help) {
    stdout(formatImportUsage());
    return 0;
  }

  if (parsed.error) {
    if (parsed.json) {
      stderr(`${JSON.stringify({ ok: false, error: parsed.error }, null, 2)}\n`);
    } else {
      stderr(`${paint('Error:', ANSI.red, useColor)} ${parsed.error}\n\n`);
      stderr(formatImportUsage());
    }
    return 1;
  }

  const mode: ImportApplyMode = parsed.merge ? 'merge' : 'replace';
  const targetPath = parsed.targetPath
    ? path.resolve(expandHome(parsed.targetPath))
    : getConfigPath(env);

  let sourceLabel = '';
  let resolvedSourcePath: string | undefined;
  let importResult: UnifiedImportResult;

  try {
    if (parsed.clipboard) {
      sourceLabel = 'clipboard';
      const clipboard = io.clipboard ?? createSystemClipboard({ env });
      const clipRes = clipboard.read();
      if (!clipRes.ok) {
        throw new Error(clipRes.error ?? 'Failed to read from system clipboard.');
      }
      if (!clipRes.text?.trim()) {
        throw new Error('Clipboard is empty.');
      }
      importResult = importConfigFromText(clipRes.text, { from: parsed.from });
    } else if (parsed.code !== undefined) {
      sourceLabel = 'share code';
      if (!isShareCode(parsed.code)) {
        throw new Error(`Invalid share code: expected "${SHARE_CODE_PREFIX}" prefix.`);
      }
      importResult = importConfigFromText(parsed.code, { from: parsed.from });
    } else if (parsed.useStdin) {
      sourceLabel = 'stdin';
      const stdinText = io.stdinText !== undefined ? io.stdinText : await readAllStdin();
      importResult = importConfigFromText(stdinText, { from: parsed.from });
    } else if (parsed.sourcePath !== undefined) {
      resolvedSourcePath = path.resolve(expandHome(parsed.sourcePath));
      sourceLabel = parsed.sourcePath;
      importResult = importConfigFromFile(parsed.sourcePath, { from: parsed.from });
    } else if (parsed.from === 'ccstatusline') {
      const ccPath = getCcstatuslineConfigPath(env);
      resolvedSourcePath = ccPath;
      sourceLabel = ccPath;
      importResult = importConfigFromFile(ccPath, { from: 'ccstatusline' });
    } else {
      const isStdinTTY =
        io.stdinText !== undefined ? false : (io.isStdinTTY ?? Boolean(process.stdin.isTTY));
      if (isStdinTTY) {
        const msg =
          'No import source specified. Provide a file path, xsl1: share code, --clipboard, stdin (-), or --from ccstatusline.';
        if (parsed.json) {
          stderr(`${JSON.stringify({ ok: false, error: msg }, null, 2)}\n`);
        } else {
          stderr(`${paint('Error:', ANSI.red, useColor)} ${msg}\n\n`);
          stderr(formatImportUsage());
        }
        return 1;
      }

      sourceLabel = 'stdin';
      const stdinText = io.stdinText !== undefined ? io.stdinText : await readAllStdin();
      if (!stdinText.trim()) {
        const msg =
          'No import source provided (stdin was empty). Provide a file path, xsl1: share code, --clipboard, piped stdin, or --from ccstatusline.';
        if (parsed.json) {
          stderr(`${JSON.stringify({ ok: false, error: msg }, null, 2)}\n`);
        } else {
          stderr(`${paint('Error:', ANSI.red, useColor)} ${msg}\n\n`);
          stderr(formatImportUsage());
        }
        return 1;
      }
      importResult = importConfigFromText(stdinText, { from: parsed.from });
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (parsed.json) {
      stderr(
        `${JSON.stringify(
          {
            ok: false,
            mode,
            source: sourceLabel || undefined,
            sourcePath: resolvedSourcePath,
            error: msg,
          },
          null,
          2,
        )}\n`,
      );
    } else {
      stderr(`${paint('Error:', ANSI.red, useColor)} ${escapeTerminalControls(msg)}\n`);
    }
    return 1;
  }

  const targetExists = fs.existsSync(targetPath);

  let finalConfig: StatuslineConfig = importResult.config;
  let strippedCommands: CustomCommandEntry[] = [];
  let activeCommands: CustomCommandEntry[] = importResult.customCommands;
  let updatedKeys: string[] | undefined;

  if (parsed.merge) {
    const loaded = loadConfigSafe({ configPath: targetPath, env });
    if (loaded.exists && loaded.hasError) {
      const detail = loaded.warnings.join('; ') || `Existing config at ${targetPath} is invalid.`;
      const msg = `Cannot merge into invalid existing config at ${targetPath}: ${detail} Fix the file first or re-run without --merge (with --force) to replace it.`;
      if (parsed.json) {
        stderr(
          `${JSON.stringify(
            {
              ok: false,
              mode,
              from: parsed.from,
              detectedFormat: importResult.detectedFormat,
              source: sourceLabel,
              sourcePath: resolvedSourcePath,
              targetPath,
              error: msg,
            },
            null,
            2,
          )}\n`,
        );
      } else {
        stderr(`${paint('Error:', ANSI.red, useColor)} ${escapeTerminalControls(msg)}\n`);
      }
      return 1;
    }

    const currentConfig = loaded.exists ? loaded.config : createDefaultConfig();
    const baselineConfig = loaded.exists ? loaded.config : undefined;

    let mergeInput: UnifiedImportResult = importResult;
    if (parsed.stripCommands && importResult.customCommands.length > 0) {
      const stripped = stripCustomCommands(importResult.config);
      strippedCommands = stripped.removed;
      mergeInput = {
        ...importResult,
        config: stripped.config,
        customCommands: [],
      };
    }

    const merged = mergeImportedConfig(currentConfig, mergeInput);
    finalConfig = merged.config;
    updatedKeys = merged.updatedKeys;
    activeCommands = parsed.stripCommands ? [] : extractCustomCommands(finalConfig, baselineConfig);
  } else if (parsed.stripCommands && importResult.customCommands.length > 0) {
    const stripped = stripCustomCommands(finalConfig);
    finalConfig = stripped.config;
    strippedCommands = stripped.removed;
    activeCommands = [];
  }

  const requiresCommandApproval = activeCommands.length > 0 && !parsed.allowCommands;

  if (requiresCommandApproval && !parsed.dryRun) {
    const count = activeCommands.length;
    const msg = `Imported configuration contains ${count} custom-command widget${count === 1 ? '' : 's'} that execute shell commands. Re-run with --allow-commands to keep them or --strip-commands to remove them.`;
    if (parsed.json) {
      stderr(
        `${JSON.stringify(
          {
            ok: false,
            mode,
            from: parsed.from,
            detectedFormat: importResult.detectedFormat,
            source: sourceLabel,
            sourcePath: resolvedSourcePath,
            targetPath,
            ...(updatedKeys !== undefined ? { updatedKeys } : {}),
            requiresCommandApproval: true,
            customCommands: activeCommands,
            warnings: importResult.warnings,
            error: msg,
          },
          null,
          2,
        )}\n`,
      );
    } else {
      const errLines = [
        `${paint('Refused:', ANSI.red, useColor)} ${msg}`,
        '',
        paint(
          `Detected custom-command widget${count === 1 ? '' : 's'} (${count}):`,
          ANSI.yellow,
          useColor,
        ),
        ...activeCommands.map(
          (entry) => `  ${paint('!', ANSI.yellow, useColor)} ${formatCommandEntry(entry)}`,
        ),
        '',
        `Re-run with \`--allow-commands\` to trust and keep them, \`--strip-commands\` to remove them, or \`--dry-run\` to inspect the diff.`,
      ];
      stderr(`${errLines.join('\n')}\n`);
    }
    return 1;
  }

  let beforeContent = '';
  if (targetExists) {
    try {
      beforeContent = fs.readFileSync(targetPath, 'utf8');
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (parsed.json) {
        stderr(
          `${JSON.stringify(
            {
              ok: false,
              mode,
              source: sourceLabel,
              sourcePath: resolvedSourcePath,
              targetPath,
              error: msg,
            },
            null,
            2,
          )}\n`,
        );
      } else {
        stderr(`${paint('Error:', ANSI.red, useColor)} Failed to read ${targetPath}: ${msg}\n`);
      }
      return 1;
    }
  }
  const afterContent = `${JSON.stringify(finalConfig, null, 2)}\n`;
  const diff = formatUnifiedDiff(beforeContent, afterContent, targetPath);

  if (targetExists && !parsed.dryRun && !parsed.force && !parsed.merge) {
    const msg = `Target config already exists at ${targetPath}. Pass --force to overwrite (a .bak backup will be created), --merge to overlay into it, or --dry-run to preview.`;
    if (parsed.json) {
      stderr(
        `${JSON.stringify(
          {
            ok: false,
            mode,
            from: parsed.from,
            detectedFormat: importResult.detectedFormat,
            source: sourceLabel,
            sourcePath: resolvedSourcePath,
            targetPath,
            error: msg,
            warnings: importResult.warnings,
          },
          null,
          2,
        )}\n`,
      );
    } else {
      stderr(`${paint('Refused:', ANSI.yellow, useColor)} ${msg}\n`);
    }
    return 1;
  }

  let backupPath: string | undefined;
  if (!parsed.dryRun) {
    try {
      const saveResult = saveConfig(finalConfig, {
        configPath: targetPath,
        env,
        backup: true,
      });
      backupPath = saveResult.backupPath;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (parsed.json) {
        stderr(
          `${JSON.stringify(
            {
              ok: false,
              mode,
              source: sourceLabel,
              sourcePath: resolvedSourcePath,
              targetPath,
              error: msg,
            },
            null,
            2,
          )}\n`,
        );
      } else {
        stderr(`${paint('Error:', ANSI.red, useColor)} Failed to write ${targetPath}: ${msg}\n`);
      }
      return 1;
    }
  }

  if (parsed.json) {
    stdout(
      `${JSON.stringify(
        {
          ok: true,
          mode,
          from: parsed.from,
          detectedFormat: importResult.detectedFormat,
          dryRun: parsed.dryRun,
          source: sourceLabel,
          sourcePath: resolvedSourcePath,
          targetPath,
          backupPath,
          sourceVersion: importResult.sourceVersion,
          mappedWidgets: importResult.mappedWidgets,
          skippedWidgets: importResult.skippedWidgets,
          ...(updatedKeys !== undefined ? { updatedKeys } : {}),
          customCommands: activeCommands,
          strippedCommands,
          requiresCommandApproval,
          warnings: importResult.warnings,
          config: finalConfig,
        },
        null,
        2,
      )}\n`,
    );
    return 0;
  }

  const formatLabel = formatDetectedLabel(importResult.detectedFormat);
  const statusHeading = parsed.dryRun
    ? paint(`Dry-run preview: ${formatLabel} import (${mode})`, ANSI.cyan, useColor)
    : parsed.merge
      ? paint(`Merged ${formatLabel} configuration`, ANSI.green, useColor)
      : paint(`Imported ${formatLabel} configuration`, ANSI.green, useColor);

  const modeSummary =
    parsed.merge && updatedKeys
      ? updatedKeys.length > 0
        ? `merge (updated: ${updatedKeys.join(', ')})`
        : 'merge (no overlaid keys)'
      : 'replace';

  const lines: string[] = [
    `${paint('●', parsed.dryRun ? ANSI.cyan : ANSI.green, useColor)} ${statusHeading}`,
    `  ${paint('Mode   :', ANSI.dim, useColor)} ${modeSummary}`,
    `  ${paint('Source :', ANSI.dim, useColor)} ${sourceLabel} (${formatLabel}, v${importResult.sourceVersion})`,
    `  ${paint('Target :', ANSI.dim, useColor)} ${targetPath}`,
    `  ${paint('Widgets:', ANSI.dim, useColor)} ${importResult.mappedWidgets} mapped, ${importResult.skippedWidgets} skipped (${finalConfig.lines.length} line${finalConfig.lines.length === 1 ? '' : 's'})`,
    `  ${paint('Theme  :', ANSI.dim, useColor)} ${finalConfig.theme} · powerline ${finalConfig.powerline.enabled ? `ON (${finalConfig.powerline.style})` : 'OFF'}`,
  ];

  if (strippedCommands.length > 0) {
    lines.push(
      `  ${paint('Safety :', ANSI.yellow, useColor)} Stripped ${strippedCommands.length} custom-command widget${strippedCommands.length === 1 ? '' : 's'}`,
    );
  }

  if (backupPath) {
    lines.push(`  ${paint('Backup :', ANSI.cyan, useColor)} ${backupPath}`);
  }

  if (requiresCommandApproval) {
    lines.push('');
    lines.push(
      paint(
        `Security warning — ${activeCommands.length} custom-command widget${activeCommands.length === 1 ? '' : 's'} detected:`,
        ANSI.yellow,
        useColor,
      ),
    );
    for (const entry of activeCommands) {
      lines.push(`  ${paint('!', ANSI.yellow, useColor)} ${formatCommandEntry(entry)}`);
    }
    lines.push(
      `  ${paint('Action :', ANSI.dim, useColor)} Pass \`--allow-commands\` to keep them or \`--strip-commands\` to remove them when saving.`,
    );
  }

  if (importResult.warnings.length > 0) {
    lines.push('');
    lines.push(paint(`Warnings (${importResult.warnings.length}):`, ANSI.yellow, useColor));
    for (const warning of importResult.warnings) {
      lines.push(`  ${paint('⚠', ANSI.yellow, useColor)} ${escapeTerminalControls(warning)}`);
    }
  }

  if (parsed.dryRun) {
    lines.push('');
    if (diff) {
      lines.push(
        formatDiffForTerminal(escapeTerminalControlsPreserveNewlines(diff), useColor).trimEnd(),
      );
      lines.push('');
      const extraFlags: string[] = [];
      if (requiresCommandApproval) {
        extraFlags.push('`--allow-commands` or `--strip-commands`');
      }
      if (targetExists && !parsed.merge) {
        extraFlags.push('`--force`');
      }
      const flagsHint = extraFlags.length > 0 ? ` (with ${extraFlags.join(' and ')})` : '';
      lines.push(
        `${paint('Dry run complete:', ANSI.cyan, useColor)} no files were written. Re-run without \`--dry-run\`${flagsHint} to save.`,
      );
    } else {
      lines.push(
        `${paint('Dry run complete:', ANSI.cyan, useColor)} no changes — target config at ${targetPath} already matches (no files were written).`,
      );
    }
  }

  stdout(`${lines.join('\n')}\n`);
  return 0;
}
