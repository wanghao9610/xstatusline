import fs from 'node:fs';
import path from 'node:path';
import { expandHome } from '../config/defaults.js';
import { loadConfigSafe } from '../config/store.js';
import { exportConfig, findCustomCommands, type ExportFormat } from '../config/transfer.js';
import { createBackupFile, writeFileAtomic } from '../installers/json-editor.js';
import { ANSI, paint, readFlagValue, shouldUseColor, type CommandIO } from './cli-utils.js';
import { createSystemClipboard } from './clipboard.js';

export interface ParsedExportArgs {
  outputPath?: string;
  toStdout: boolean;
  format: ExportFormat;
  formatExplicit: boolean;
  codeFlag: boolean;
  clipboard: boolean;
  compact: boolean;
  stripCommands: boolean;
  force: boolean;
  configPath?: string;
  help: boolean;
  error?: string;
}

function readOutputFlagValue(
  argv: string[],
  index: number,
  flagName: string,
): { value?: string; nextIndex: number; error?: string } {
  const token = argv[index]!;
  const eqIdx = token.indexOf('=');
  if (eqIdx >= 0) {
    const val = token.slice(eqIdx + 1);
    if (!val) {
      return { nextIndex: index, error: `Missing value for ${flagName}.` };
    }
    return { value: val, nextIndex: index };
  }
  const next = argv[index + 1];
  if (!next || (next.startsWith('-') && next !== '-')) {
    return { nextIndex: index, error: `Missing value for ${flagName}.` };
  }
  return { value: next, nextIndex: index + 1 };
}

export function parseExportArgs(argv: string[]): ParsedExportArgs {
  const result: ParsedExportArgs = {
    toStdout: false,
    format: 'json',
    formatExplicit: false,
    codeFlag: false,
    clipboard: false,
    compact: false,
    stripCommands: false,
    force: false,
    help: false,
  };

  let positionalOutput: string | undefined;
  let flagOutput: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;

    if (token === '-h' || token === '--help') {
      result.help = true;
      return result;
    }
    if (token === '--code') {
      result.codeFlag = true;
      continue;
    }
    if (token === '-c' || token === '--clipboard') {
      result.clipboard = true;
      continue;
    }
    if (token === '--compact') {
      result.compact = true;
      continue;
    }
    if (token === '--strip-commands') {
      result.stripCommands = true;
      continue;
    }
    if (token === '-f' || token === '--force') {
      result.force = true;
      continue;
    }
    if (
      token === '-o' ||
      token === '--output' ||
      token.startsWith('--output=') ||
      token.startsWith('-o=')
    ) {
      const flag = token.startsWith('--output') ? '--output' : '-o';
      const parsed = readOutputFlagValue(argv, i, flag);
      if (parsed.error) {
        result.error = parsed.error;
        return result;
      }
      i = parsed.nextIndex;
      flagOutput = parsed.value;
      continue;
    }
    if (token === '--format' || token.startsWith('--format=')) {
      const parsed = readFlagValue(argv, i, '--format');
      if (parsed.error) {
        result.error = parsed.error;
        return result;
      }
      i = parsed.nextIndex;
      const fmt = parsed.value!.trim().toLowerCase();
      if (fmt !== 'json' && fmt !== 'code') {
        result.error = `Invalid --format "${parsed.value}". Expected: json or code.`;
        return result;
      }
      result.format = fmt;
      result.formatExplicit = true;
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
    if (token === '-') {
      if (positionalOutput !== undefined) {
        result.error = `Unexpected extra argument: ${token}`;
        return result;
      }
      positionalOutput = '-';
      continue;
    }
    if (token.startsWith('-')) {
      result.error = `Unknown option: ${token}`;
      return result;
    }
    if (positionalOutput !== undefined) {
      result.error = `Unexpected extra argument: ${token}`;
      return result;
    }
    positionalOutput = token;
  }

  if (result.codeFlag) {
    if (result.formatExplicit && result.format !== 'code') {
      result.error = 'Cannot combine --code with --format json.';
      return result;
    }
    result.format = 'code';
  }

  if (positionalOutput !== undefined && flagOutput !== undefined) {
    result.error = 'Cannot specify both a positional output file and --output/-o.';
    return result;
  }

  const chosenOutput = flagOutput ?? positionalOutput;
  if (chosenOutput === '-') {
    result.toStdout = true;
  } else if (chosenOutput !== undefined) {
    result.outputPath = chosenOutput;
  } else if (!result.clipboard) {
    result.toStdout = true;
  }

  return result;
}

export function formatExportUsage(): string {
  return [
    'Usage: xstatusline export [file] [options]',
    '',
    'Export your xstatusline configuration as clean JSON or a compact xsl1: share code.',
    '',
    'Options:',
    '  -o, --output <file>    Write output to a file (use "-" for stdout)',
    '  --format <json|code>   Export format: json (default) or code (xsl1:...)',
    '  --code                 Shorthand for --format code',
    '  -c, --clipboard        Copy exported output to the system clipboard',
    '  --compact              Emit single-line compact JSON (json format only)',
    '  --strip-commands       Remove all custom-command widgets from exported config',
    '  -f, --force            Overwrite existing output file (creates .bak backup)',
    '  --config <file>        Override source xstatusline settings.json path',
    '  -h, --help             Show this help message',
    '',
    'Examples:',
    '  xstatusline export > my-statusline.json',
    '  xstatusline export -o ./backup.json --strip-commands',
    '  xstatusline export --code --clipboard',
    '  xstatusline export --code | xstatusline import - --dry-run',
    '',
  ].join('\n');
}

/**
 * Execute the `xstatusline export` CLI subcommand.
 */
export async function runExportCommand(argv: string[], io: CommandIO = {}): Promise<number> {
  const stdout = io.stdout ?? ((text: string) => process.stdout.write(text));
  const stderr = io.stderr ?? ((text: string) => process.stderr.write(text));
  const env = io.env ?? process.env;
  const useColor = shouldUseColor(io);
  const isStdoutTTY = io.isTTY ?? Boolean(process.stdout.isTTY);

  const parsed = parseExportArgs(argv);
  if (parsed.help) {
    stdout(formatExportUsage());
    return 0;
  }

  if (parsed.error) {
    stderr(`${paint('Error:', ANSI.red, useColor)} ${parsed.error}\n\n`);
    stderr(formatExportUsage());
    return 1;
  }

  const loaded = loadConfigSafe({ configPath: parsed.configPath, env });
  if (parsed.configPath && !loaded.exists) {
    stderr(`${paint('Error:', ANSI.red, useColor)} Config file not found at ${loaded.path}\n`);
    return 1;
  }

  for (const warning of loaded.warnings) {
    stderr(`${paint('Warning:', ANSI.yellow, useColor)} ${warning}\n`);
  }

  const exported = exportConfig(loaded.config, {
    format: parsed.format,
    compact: parsed.compact,
    stripCommands: parsed.stripCommands,
  });
  const remainingCommands = parsed.stripCommands ? [] : findCustomCommands(exported.config);

  // Pre-validate destination file before performing any side effects (file write or clipboard).
  let resolvedOutputPath: string | undefined;
  let outputExists = false;
  if (parsed.outputPath !== undefined) {
    resolvedOutputPath = path.resolve(expandHome(parsed.outputPath));
    outputExists = fs.existsSync(resolvedOutputPath);
    if (outputExists) {
      try {
        if (fs.statSync(resolvedOutputPath).isDirectory()) {
          stderr(
            `${paint('Error:', ANSI.red, useColor)} Output path "${resolvedOutputPath}" is a directory.\n`,
          );
          return 1;
        }
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        stderr(
          `${paint('Error:', ANSI.red, useColor)} Failed to inspect ${resolvedOutputPath}: ${msg}\n`,
        );
        return 1;
      }

      if (!parsed.force) {
        stderr(
          `${paint('Refused:', ANSI.yellow, useColor)} Target file already exists at ${resolvedOutputPath}. Pass --force to overwrite (a .bak backup will be created).\n`,
        );
        return 1;
      }
    }
  }

  let backupPath: string | undefined;
  if (resolvedOutputPath !== undefined) {
    try {
      const payload = exported.content.endsWith('\n') ? exported.content : `${exported.content}\n`;
      if (outputExists) {
        backupPath = createBackupFile(resolvedOutputPath);
      }
      writeFileAtomic(resolvedOutputPath, payload);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      stderr(
        `${paint('Error:', ANSI.red, useColor)} Failed to write ${resolvedOutputPath}: ${msg}\n`,
      );
      return 1;
    }
  }

  let clipboardTool: string | undefined;
  if (parsed.clipboard) {
    const clipboard = io.clipboard ?? createSystemClipboard({ env });
    const clipResult = clipboard.write(exported.content);
    if (!clipResult.ok) {
      stderr(
        `${paint('Error:', ANSI.red, useColor)} ${clipResult.error ?? 'Failed to write to system clipboard.'}\n`,
      );
      return 1;
    }
    clipboardTool = clipResult.tool;
  }

  if (remainingCommands.length > 0 && isStdoutTTY) {
    stderr(
      `${paint('Note:', ANSI.yellow, useColor)} Exported config includes ${remainingCommands.length} custom-command widget${remainingCommands.length === 1 ? '' : 's'} (which may contain local paths or tokens). Pass --strip-commands before sharing publicly.\n`,
    );
  }

  if (parsed.toStdout) {
    // Keep stdout completely pure (raw JSON or xsl1:... + newline) for piping.
    stdout(exported.content.endsWith('\n') ? exported.content : `${exported.content}\n`);
    if (parsed.clipboard) {
      stderr(
        `${paint('Clipboard:', ANSI.green, useColor)} Copied ${exported.format === 'code' ? 'share code' : 'JSON'} (${exported.byteLength} bytes)${clipboardTool ? ` via ${clipboardTool}` : ''}.\n`,
      );
    }
    return 0;
  }

  const formatLabel = exported.format === 'code' ? 'share code (xsl1:)' : 'JSON';
  const summaryLines: string[] = [
    `${paint('●', ANSI.green, useColor)} ${paint(`Exported xstatusline ${formatLabel}`, ANSI.green, useColor)}`,
    `  ${paint('Source :', ANSI.dim, useColor)} ${loaded.exists ? loaded.path : `${loaded.path} (defaults)`}`,
    `  ${paint('Size   :', ANSI.dim, useColor)} ${exported.byteLength} bytes (${exported.config.lines.length} line${exported.config.lines.length === 1 ? '' : 's'})`,
  ];

  if (resolvedOutputPath !== undefined) {
    summaryLines.push(`  ${paint('Output :', ANSI.dim, useColor)} ${resolvedOutputPath}`);
  }
  if (backupPath) {
    summaryLines.push(`  ${paint('Backup :', ANSI.cyan, useColor)} ${backupPath}`);
  }
  if (parsed.clipboard) {
    summaryLines.push(
      `  ${paint('Clip   :', ANSI.dim, useColor)} Copied to clipboard${clipboardTool ? ` (${clipboardTool})` : ''}`,
    );
  }
  if (exported.strippedCommands.length > 0) {
    summaryLines.push(
      `  ${paint('Safety :', ANSI.yellow, useColor)} Stripped ${exported.strippedCommands.length} custom-command widget${exported.strippedCommands.length === 1 ? '' : 's'}`,
    );
  }

  stdout(`${summaryLines.join('\n')}\n`);
  return 0;
}
