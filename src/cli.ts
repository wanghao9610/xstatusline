#!/usr/bin/env node

import fs from 'node:fs';
import nodeModule from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseColorLevelArg,
  parseHarnessId,
  parsePositiveInt,
  parsePrimaryHarnessId,
  readFlagValue,
} from './commands/cli-utils.js';
import type { ColorLevel } from './config/schema.js';
import {
  HARNESS_IDS,
  PRIMARY_HARNESS_IDS,
  type HarnessId,
  type PrimaryHarnessId,
} from './core/types.js';
import { APP_VERSION } from './core/version.js';
import { COMPILE_CACHE_SUBDIR, getDefaultCacheDir, isSecureCacheDir } from './enrichers/cache.js';
import { THEME_IDS, type ThemeId } from './render/themes.js';

const THEME_SET = new Set<string>(THEME_IDS);
const COLOR_LEVEL_NAMES: readonly ColorLevel[] = ['none', '16', '256', 'truecolor'];

const SUBCOMMANDS = new Set([
  'help',
  'render',
  'hook',
  'tui',
  'config',
  'mcp',
  'serve',
  'install',
  'uninstall',
  'preview',
  'doctor',
  'capture',
  'export',
  'import',
  'update',
]);

function formatMainHelp(): string {
  return [
    `xstatusline (xsl) v${APP_VERSION}`,
    'Unified multi-harness CLI statusline for Claude Code, Antigravity CLI (agy), Grok CLI, Codex CLI, and Pi CLI.',
    '',
    'Usage:',
    '  xstatusline                            Launch interactive TUI (when TTY) or render piped stdin',
    '  xstatusline <command> [options]',
    '',
    'Commands:',
    '  tui, config              Launch the interactive Ink configuration TUI',
    '  render                   Render stdin JSON to ANSI/plain/JSON statusline (hot path)',
    '  hook                     Record Claude Code hook events silently from stdin (--hook)',
    '  install [target]         Install into claude | agy | grok | codex | pi | all (omit to show status)',
    '  uninstall [target]       Safely uninstall from claude | agy | grok | codex | pi | all (omit to show status)',
    '  preview                  Render realistic fixture previews (--all, --harness, --width, --theme)',
    '  doctor                   Diagnose CLIs, configs, fonts/glyphs, and render latency (--json)',
    '  capture                  Save stdin payload snapshots while passing through live rendering',
    '  export                   Export config to JSON, compact share code (xsl1:), or clipboard',
    '  import                   Import JSON, share code (xsl1:), clipboard, stdin, or ccstatusline',
    '  update                   Check for updates, upgrade xsl, or configure auto-update policy',
    '  mcp, serve               Run Codex CLI stdio JSON-RPC 2.0 MCP statusline provider',
    '  help [command]           Show top-level or subcommand help',
    '',
    'Global Options:',
    '  -h, --help               Show help (top-level or per subcommand)',
    '  -v, --version            Print CLI version',
    '  --hook                   Record Claude Code hook stdin JSON silently (alias for `hook`)',
    '',
    'Render Options (also accepted without subcommand when piping stdin):',
    '  --harness <id>           claude | agy | grok | codex | pi | generic (auto-detected if omitted)',
    '  --format <type>          ansi | plain | json (default: ansi)',
    '  --plain                  Shorthand for --format plain',
    '  --json                   Shorthand for --format json',
    '  --width <cols>           Override terminal width for layout and truncation',
    '  --color-level <level>    none | 16 | 256 | truecolor',
    '  --config <file>          Override xstatusline settings.json path',
    '  --no-enrich              Skip external enrichers (Git, transcript, Grok usage/speed, PR/MR, startup cache)',
    '',
    'Examples:',
    '  xsl                                            # Open interactive TUI',
    '  xsl install all --dry-run                      # Preview host config diffs',
    '  xsl preview --all --width 100                  # Compare all 4 harnesses',
    '  xsl doctor                                     # Inspect environment & latency',
    '  xsl export --code --clipboard                  # Copy share code to clipboard',
    '  xsl import --from ccstatusline --dry-run       # Preview ccstatusline migration',
    '  xsl update --check                             # Check for newer releases',
    '  xsl mcp --harness codex                        # Start Codex MCP statusline server',
    '  cat payload.json | xsl --harness claude        # Pipe stdin JSON directly',
    '',
  ].join('\n');
}

async function handleRender(argv: string[], runtime?: RunCliRuntimeOptions): Promise<number> {
  let harness: HarnessId | undefined;
  let format: 'ansi' | 'plain' | 'json' = 'ansi';
  let width: number | undefined;
  let colorLevel: 0 | 1 | 2 | 3 | undefined;
  let configPath: string | undefined;
  let skipEnrichers = false;

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === '-h' || token === '--help') {
      process.stdout.write(
        [
          'Usage: xstatusline render [options]',
          '',
          'Options:',
          '  --harness <claude|agy|grok|codex|pi|generic>  Force harness adapter (default: auto-detect)',
          '  --format <ansi|plain|json>                 Output format (default: ansi)',
          '  --plain                                    Shorthand for --format plain',
          '  --json                                     Shorthand for --format json',
          '  --width <cols>                             Override terminal column width',
          '  --color-level <none|16|256|truecolor>      Override ANSI color depth',
          '  --config <file>                            Override xstatusline settings.json path',
          '  --no-enrich                                Skip external enrichers (Git, transcript, Grok usage/speed, PR/MR)',
          '',
        ].join('\n'),
      );
      return 0;
    }
    if (token === '--plain') {
      format = 'plain';
      continue;
    }
    if (token === '--json') {
      format = 'json';
      continue;
    }
    if (token === '--no-enrich' || token === '--skip-enrichers') {
      skipEnrichers = true;
      continue;
    }
    if (token === '--harness' || token.startsWith('--harness=')) {
      const parsed = readFlagValue(argv, i, '--harness');
      if (parsed.error) {
        process.stderr.write(`Error: ${parsed.error}\n`);
        return 1;
      }
      i = parsed.nextIndex;
      const id = parseHarnessId(parsed.value!);
      if (!id) {
        process.stderr.write(
          `Error: Invalid --harness "${parsed.value}". Expected: ${HARNESS_IDS.join(', ')}.\n`,
        );
        return 1;
      }
      harness = id;
      continue;
    }
    if (token === '--format' || token.startsWith('--format=')) {
      const parsed = readFlagValue(argv, i, '--format');
      if (parsed.error) {
        process.stderr.write(`Error: ${parsed.error}\n`);
        return 1;
      }
      i = parsed.nextIndex;
      const fmt = parsed.value!.toLowerCase();
      if (fmt !== 'ansi' && fmt !== 'plain' && fmt !== 'json') {
        process.stderr.write(
          `Error: Invalid --format "${parsed.value}". Expected: ansi, plain, or json.\n`,
        );
        return 1;
      }
      format = fmt;
      continue;
    }
    if (token === '--width' || token.startsWith('--width=')) {
      const parsed = readFlagValue(argv, i, '--width');
      if (parsed.error) {
        process.stderr.write(`Error: ${parsed.error}\n`);
        return 1;
      }
      i = parsed.nextIndex;
      const num = parsePositiveInt(parsed.value!, '--width');
      if (num.error) {
        process.stderr.write(`Error: ${num.error}\n`);
        return 1;
      }
      width = num.value;
      continue;
    }
    if (token === '--color-level' || token.startsWith('--color-level=')) {
      const parsed = readFlagValue(argv, i, '--color-level');
      if (parsed.error) {
        process.stderr.write(`Error: ${parsed.error}\n`);
        return 1;
      }
      i = parsed.nextIndex;
      const lvl = parseColorLevelArg(parsed.value!);
      if (lvl === undefined) {
        process.stderr.write(
          `Error: Invalid --color-level "${parsed.value}". Expected: none, 16, 256, or truecolor.\n`,
        );
        return 1;
      }
      colorLevel = lvl;
      continue;
    }
    if (token === '--config' || token.startsWith('--config=')) {
      const parsed = readFlagValue(argv, i, '--config');
      if (parsed.error) {
        process.stderr.write(`Error: ${parsed.error}\n`);
        return 1;
      }
      i = parsed.nextIndex;
      configPath = parsed.value;
      continue;
    }
    process.stderr.write(`Error: Unknown render option "${token}".\n`);
    return 1;
  }

  const { runRenderCommand } = await import('./commands/render-cmd.js');
  const code = await runRenderCommand({
    harness,
    format,
    width,
    colorLevel,
    configPath,
    skipEnrichers,
    onForceExitNeeded: runtime?.onForceExitNeeded,
    getProcessElapsedMs: runtime?.getProcessElapsedMs,
  });
  runtime?.onForceExitNeeded?.();
  return code;
}

async function handleTui(argv: string[]): Promise<number> {
  let configPath: string | undefined;
  let homeDir: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === '-h' || token === '--help') {
      process.stdout.write(
        [
          'Usage: xstatusline tui [options]',
          '',
          'Options:',
          '  --config <file>  Path to xstatusline settings.json',
          '  --home <dir>     Override home directory for harness detection/install',
          '',
        ].join('\n'),
      );
      return 0;
    }
    if (token === '--config' || token.startsWith('--config=')) {
      const parsed = readFlagValue(argv, i, '--config');
      if (parsed.error) {
        process.stderr.write(`Error: ${parsed.error}\n`);
        return 1;
      }
      i = parsed.nextIndex;
      configPath = parsed.value;
      continue;
    }
    if (token === '--home' || token.startsWith('--home=')) {
      const parsed = readFlagValue(argv, i, '--home');
      if (parsed.error) {
        process.stderr.write(`Error: ${parsed.error}\n`);
        return 1;
      }
      i = parsed.nextIndex;
      homeDir = parsed.value;
      continue;
    }
    process.stderr.write(`Error: Unknown TUI option "${token}".\n`);
    return 1;
  }

  const { launchTui } = await import('./tui/index.js');
  await launchTui({ configPath, homeDir });
  return 0;
}

async function handleMcp(argv: string[]): Promise<number> {
  let harness = 'codex';
  let harnessExplicit = false;
  let captureDir: string | undefined;
  let redact = false;
  let configPath: string | undefined;
  let skipEnrichers = false;

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === '-h' || token === '--help') {
      process.stdout.write(
        [
          'Usage: xstatusline mcp [options]',
          '',
          'Starts the stdio JSON-RPC 2.0 MCP statusline provider (Codex CLI 0.173+).',
          '',
          'Options:',
          '  --harness <codex>      Target MCP harness (default: codex)',
          '  --capture-dir <dir>    Save incoming Codex statusline states for debugging',
          '  --redact               Redact emails, home paths, and tokens in captures',
          '  --config <file>        Override xstatusline settings.json path',
          '  --no-enrich            Skip external enrichers (Git, PR/MR, and TTY width probing) inside MCP polls',
          '',
        ].join('\n'),
      );
      return 0;
    }
    if (token === '--redact') {
      redact = true;
      continue;
    }
    if (token === '--no-enrich' || token === '--skip-enrichers') {
      skipEnrichers = true;
      continue;
    }
    if (token === '--harness' || token.startsWith('--harness=')) {
      const parsed = readFlagValue(argv, i, '--harness');
      if (parsed.error) {
        process.stderr.write(`Error: ${parsed.error}\n`);
        return 1;
      }
      i = parsed.nextIndex;
      harness = parseHarnessId(parsed.value!) ?? parsed.value!.trim().toLowerCase();
      harnessExplicit = true;
      continue;
    }
    if (
      token === '--capture-dir' ||
      token.startsWith('--capture-dir=') ||
      token === '--capture' ||
      token.startsWith('--capture=')
    ) {
      const flag = token.startsWith('--capture-dir') ? '--capture-dir' : '--capture';
      const parsed = readFlagValue(argv, i, flag);
      if (parsed.error) {
        process.stderr.write(`Error: ${parsed.error}\n`);
        return 1;
      }
      i = parsed.nextIndex;
      captureDir = parsed.value;
      continue;
    }
    if (token === '--config' || token.startsWith('--config=')) {
      const parsed = readFlagValue(argv, i, '--config');
      if (parsed.error) {
        process.stderr.write(`Error: ${parsed.error}\n`);
        return 1;
      }
      i = parsed.nextIndex;
      configPath = parsed.value;
      continue;
    }
    if (!token.startsWith('-')) {
      if (harnessExplicit) {
        process.stderr.write(`Error: Unexpected extra mcp argument "${token}".\n`);
        return 1;
      }
      harness = parseHarnessId(token) ?? token.trim().toLowerCase();
      harnessExplicit = true;
      continue;
    }
    process.stderr.write(`Error: Unknown mcp option "${token}".\n`);
    return 1;
  }

  if (harness !== 'codex') {
    process.stderr.write(
      `Error: Unsupported MCP harness "${harness}". Currently supported: codex.\n`,
    );
    return 1;
  }

  const { runMcpCommand } = await import('./commands/mcp-cmd.js');
  await runMcpCommand({ harness, captureDir, redact, configPath, skipEnrichers });
  return 0;
}

async function handlePreview(argv: string[]): Promise<number> {
  let harness: PrimaryHarnessId | undefined;
  let all = false;
  let targetExplicit = false;
  let width: number | undefined;
  let theme: ThemeId | undefined;
  let format: 'ansi' | 'plain' | 'json' = 'ansi';
  let colorLevel: ColorLevel | undefined;
  let configPath: string | undefined;
  let allowCustomCommands = false;

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === '-h' || token === '--help') {
      process.stdout.write(
        [
          'Usage: xstatusline preview [claude|agy|grok|codex|pi|all] [options]',
          '',
          'Options:',
          '  -a, --all                              Preview all 5 harnesses side-by-side',
          '  --harness <id>                         claude | agy | grok | codex | pi (default: claude)',
          '  --width <cols>                         Simulated terminal width',
          `  --theme <id>                           Override theme (${THEME_IDS.join(' | ')})`,
          '  --format <ansi|plain|json>             Output format (default: ansi)',
          '  --plain                                Shorthand for --format plain',
          '  --json                                 Shorthand for --format json',
          '  --color-level <none|16|256|truecolor>  Override ANSI color depth',
          '  --config <file>                        Override xstatusline settings.json path',
          '  --allow-custom-commands                Execute custom-command shell widgets during preview (disabled by default)',
          '',
        ].join('\n'),
      );
      return 0;
    }
    if (token === '--all' || token === '-a') {
      all = true;
      targetExplicit = true;
      continue;
    }
    if (token === '--allow-custom-commands') {
      allowCustomCommands = true;
      continue;
    }
    if (token === '--plain') {
      format = 'plain';
      continue;
    }
    if (token === '--json') {
      format = 'json';
      continue;
    }
    if (token === '--harness' || token.startsWith('--harness=')) {
      const parsed = readFlagValue(argv, i, '--harness');
      if (parsed.error) {
        process.stderr.write(`Error: ${parsed.error}\n`);
        return 1;
      }
      i = parsed.nextIndex;
      const id = parsePrimaryHarnessId(parsed.value!);
      if (!id) {
        process.stderr.write(
          `Error: Invalid --harness "${parsed.value}". Expected: ${PRIMARY_HARNESS_IDS.join(', ')}.\n`,
        );
        return 1;
      }
      harness = id;
      targetExplicit = true;
      continue;
    }
    if (token === '--width' || token.startsWith('--width=')) {
      const parsed = readFlagValue(argv, i, '--width');
      if (parsed.error) {
        process.stderr.write(`Error: ${parsed.error}\n`);
        return 1;
      }
      i = parsed.nextIndex;
      const num = parsePositiveInt(parsed.value!, '--width');
      if (num.error) {
        process.stderr.write(`Error: ${num.error}\n`);
        return 1;
      }
      width = num.value;
      continue;
    }
    if (token === '--theme' || token.startsWith('--theme=')) {
      const parsed = readFlagValue(argv, i, '--theme');
      if (parsed.error) {
        process.stderr.write(`Error: ${parsed.error}\n`);
        return 1;
      }
      i = parsed.nextIndex;
      const t = parsed.value!.toLowerCase();
      if (!THEME_SET.has(t)) {
        process.stderr.write(
          `Error: Invalid --theme "${parsed.value}". Expected: ${THEME_IDS.join(', ')}.\n`,
        );
        return 1;
      }
      theme = t as ThemeId;
      continue;
    }
    if (token === '--format' || token.startsWith('--format=')) {
      const parsed = readFlagValue(argv, i, '--format');
      if (parsed.error) {
        process.stderr.write(`Error: ${parsed.error}\n`);
        return 1;
      }
      i = parsed.nextIndex;
      const fmt = parsed.value!.toLowerCase();
      if (fmt !== 'ansi' && fmt !== 'plain' && fmt !== 'json') {
        process.stderr.write(
          `Error: Invalid --format "${parsed.value}". Expected: ansi, plain, or json.\n`,
        );
        return 1;
      }
      format = fmt;
      continue;
    }
    if (token === '--color-level' || token.startsWith('--color-level=')) {
      const parsed = readFlagValue(argv, i, '--color-level');
      if (parsed.error) {
        process.stderr.write(`Error: ${parsed.error}\n`);
        return 1;
      }
      i = parsed.nextIndex;
      const lvl = parseColorLevelArg(parsed.value!);
      if (lvl === undefined) {
        process.stderr.write(
          `Error: Invalid --color-level "${parsed.value}". Expected: none, 16, 256, or truecolor.\n`,
        );
        return 1;
      }
      colorLevel = COLOR_LEVEL_NAMES[lvl];
      continue;
    }
    if (token === '--config' || token.startsWith('--config=')) {
      const parsed = readFlagValue(argv, i, '--config');
      if (parsed.error) {
        process.stderr.write(`Error: ${parsed.error}\n`);
        return 1;
      }
      i = parsed.nextIndex;
      configPath = parsed.value;
      continue;
    }
    if (!token.startsWith('-')) {
      if (targetExplicit) {
        process.stderr.write(`Error: Unexpected extra preview argument "${token}".\n`);
        return 1;
      }
      if (token.toLowerCase() === 'all') {
        all = true;
        targetExplicit = true;
        continue;
      }
      const id = parsePrimaryHarnessId(token);
      if (id) {
        harness = id;
        targetExplicit = true;
        continue;
      }
    }
    process.stderr.write(`Error: Unknown preview argument "${token}".\n`);
    return 1;
  }

  const { runPreviewCommand } = await import('./commands/preview-cmd.js');
  return runPreviewCommand({
    harness,
    all,
    width,
    theme,
    format,
    colorLevel,
    configPath,
    allowCustomCommands,
  });
}

async function handleDoctor(argv: string[]): Promise<number> {
  let json = false;
  let homeDir: string | undefined;
  let configPath: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === '-h' || token === '--help') {
      process.stdout.write(
        [
          'Usage: xstatusline doctor [options]',
          '',
          'Options:',
          '  --json           Output diagnostic report as JSON',
          '  --home <dir>     Override home directory for harness checks',
          '  --config <file>  Override xstatusline settings.json path',
          '',
        ].join('\n'),
      );
      return 0;
    }
    if (token === '--json') {
      json = true;
      continue;
    }
    if (token === '--home' || token.startsWith('--home=')) {
      const parsed = readFlagValue(argv, i, '--home');
      if (parsed.error) {
        process.stderr.write(`Error: ${parsed.error}\n`);
        return 1;
      }
      i = parsed.nextIndex;
      homeDir = parsed.value;
      continue;
    }
    if (token === '--config' || token.startsWith('--config=')) {
      const parsed = readFlagValue(argv, i, '--config');
      if (parsed.error) {
        process.stderr.write(`Error: ${parsed.error}\n`);
        return 1;
      }
      i = parsed.nextIndex;
      configPath = parsed.value;
      continue;
    }
    process.stderr.write(`Error: Unknown doctor option "${token}".\n`);
    return 1;
  }

  const { runDoctorCommand } = await import('./commands/doctor-cmd.js');
  return runDoctorCommand({ json, homeDir, configPath });
}

async function handleCapture(argv: string[]): Promise<number> {
  let harness: HarnessId | undefined;
  let redact = false;
  let outDir: string | undefined;
  let homeDir: string | undefined;
  let configPath: string | undefined;
  let width: number | undefined;
  let colorLevel: 0 | 1 | 2 | 3 | undefined;
  let skipEnrichers = false;

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === '-h' || token === '--help') {
      process.stdout.write(
        [
          'Usage: xstatusline capture [options]',
          '',
          'Logs stdin JSON snapshots while rendering the statusline normally.',
          '',
          'Options:',
          '  --harness <id>                         claude | agy | grok | codex | pi | generic (default: auto-detect)',
          '  --out <dir>                            Output directory (default: ~/.config/xstatusline/captures)',
          '  --redact                               Scrub emails, home directory prefixes, and credential tokens',
          '  --home <dir>                           Home directory prefix to scrub when --redact is enabled',
          '  --config <file>                        Override xstatusline settings.json path',
          '  --width <cols>                         Override terminal column width',
          '  --color-level <none|16|256|truecolor>  Override ANSI color depth',
          '  --no-enrich                            Skip external enrichers (Git, transcript, Grok usage/speed, PR/MR)',
          '',
        ].join('\n'),
      );
      return 0;
    }
    if (token === '--redact') {
      redact = true;
      continue;
    }
    if (token === '--no-enrich' || token === '--skip-enrichers') {
      skipEnrichers = true;
      continue;
    }
    if (token === '--harness' || token.startsWith('--harness=')) {
      const parsed = readFlagValue(argv, i, '--harness');
      if (parsed.error) {
        process.stderr.write(`Error: ${parsed.error}\n`);
        return 1;
      }
      i = parsed.nextIndex;
      const id = parseHarnessId(parsed.value!);
      if (!id) {
        process.stderr.write(
          `Error: Invalid --harness "${parsed.value}". Expected: ${HARNESS_IDS.join(', ')}.\n`,
        );
        return 1;
      }
      harness = id;
      continue;
    }
    if (
      token === '--out' ||
      token.startsWith('--out=') ||
      token === '--out-dir' ||
      token.startsWith('--out-dir=')
    ) {
      const flag = token.startsWith('--out-dir') ? '--out-dir' : '--out';
      const parsed = readFlagValue(argv, i, flag);
      if (parsed.error) {
        process.stderr.write(`Error: ${parsed.error}\n`);
        return 1;
      }
      i = parsed.nextIndex;
      outDir = parsed.value;
      continue;
    }
    if (token === '--home' || token.startsWith('--home=')) {
      const parsed = readFlagValue(argv, i, '--home');
      if (parsed.error) {
        process.stderr.write(`Error: ${parsed.error}\n`);
        return 1;
      }
      i = parsed.nextIndex;
      homeDir = parsed.value;
      continue;
    }
    if (token === '--config' || token.startsWith('--config=')) {
      const parsed = readFlagValue(argv, i, '--config');
      if (parsed.error) {
        process.stderr.write(`Error: ${parsed.error}\n`);
        return 1;
      }
      i = parsed.nextIndex;
      configPath = parsed.value;
      continue;
    }
    if (token === '--width' || token.startsWith('--width=')) {
      const parsed = readFlagValue(argv, i, '--width');
      if (parsed.error) {
        process.stderr.write(`Error: ${parsed.error}\n`);
        return 1;
      }
      i = parsed.nextIndex;
      const num = parsePositiveInt(parsed.value!, '--width');
      if (num.error) {
        process.stderr.write(`Error: ${num.error}\n`);
        return 1;
      }
      width = num.value;
      continue;
    }
    if (token === '--color-level' || token.startsWith('--color-level=')) {
      const parsed = readFlagValue(argv, i, '--color-level');
      if (parsed.error) {
        process.stderr.write(`Error: ${parsed.error}\n`);
        return 1;
      }
      i = parsed.nextIndex;
      const lvl = parseColorLevelArg(parsed.value!);
      if (lvl === undefined) {
        process.stderr.write(
          `Error: Invalid --color-level "${parsed.value}". Expected: none, 16, 256, or truecolor.\n`,
        );
        return 1;
      }
      colorLevel = lvl;
      continue;
    }
    process.stderr.write(`Error: Unknown capture option "${token}".\n`);
    return 1;
  }

  const { runCaptureCommand } = await import('./commands/capture-cmd.js');
  return runCaptureCommand({
    harness,
    redact,
    outDir,
    homeDir,
    configPath,
    width,
    colorLevel,
    skipEnrichers,
  });
}

async function handleHook(argv: string[]): Promise<number> {
  if (argv.includes('-h') || argv.includes('--help')) {
    process.stdout.write(
      [
        'Usage: xstatusline hook',
        '       xstatusline --hook',
        '',
        'Silently reads Claude Code hook stdin JSON (PreToolUse / UserPromptSubmit)',
        'for the skills widget, persists activity to private cache, emits no stdout,',
        'and always exits 0.',
        '',
      ].join('\n'),
    );
    return 0;
  }

  const { runHookCommand } = await import('./commands/hook-cmd.js');
  return runHookCommand();
}

function looksLikeRenderFlags(argv: string[]): boolean {
  return argv.some(
    (arg) =>
      arg === '--harness' ||
      arg.startsWith('--harness=') ||
      arg === '--format' ||
      arg.startsWith('--format=') ||
      arg === '--plain' ||
      arg === '--json' ||
      arg === '--width' ||
      arg.startsWith('--width=') ||
      arg === '--color-level' ||
      arg.startsWith('--color-level=') ||
      arg === '--no-enrich' ||
      arg === '--skip-enrichers',
  );
}

export interface RunCliRuntimeOptions {
  onForceExitNeeded?: () => void;
  /** Process uptime getter (ms), wired only during direct CLI execution (never in Vitest/MCP). */
  getProcessElapsedMs?: () => number;
}

export async function runCli(argv: string[], runtime?: RunCliRuntimeOptions): Promise<number> {
  const first = argv[0];

  if (first === '__git-refresh') {
    runtime?.onForceExitNeeded?.();
    const { runGitRefreshCommand } = await import('./commands/git-refresh-cmd.js');
    return runGitRefreshCommand(argv.slice(1));
  }

  if (first === 'help') {
    const target = argv[1]?.toLowerCase();
    if (target && target !== 'help' && SUBCOMMANDS.has(target)) {
      return runCli([target, '--help']);
    }
    if (target && target !== 'help') {
      process.stderr.write(
        `Error: Unknown command "${argv[1]}". Run "xstatusline --help" for usage.\n`,
      );
      return 1;
    }
    process.stdout.write(formatMainHelp());
    return 0;
  }

  if (first === '-h' || first === '--help') {
    process.stdout.write(formatMainHelp());
    return 0;
  }

  if (first === '-v' || first === '--version') {
    process.stdout.write(`${APP_VERSION}\n`);
    return 0;
  }

  if (argv.includes('--hook') && (!first || first.startsWith('-') || first === 'render')) {
    return handleHook(argv);
  }

  if (first && !first.startsWith('-')) {
    const cmd = first.toLowerCase();
    const subArgv = argv.slice(1);

    if (!SUBCOMMANDS.has(cmd)) {
      process.stderr.write(
        `Error: Unknown command "${first}". Run "xstatusline --help" for usage.\n`,
      );
      return 1;
    }

    switch (cmd) {
      case 'render':
        return handleRender(subArgv, runtime);
      case 'hook':
        return handleHook(subArgv);
      case 'tui':
      case 'config':
        return handleTui(subArgv);
      case 'mcp':
      case 'serve':
        return handleMcp(subArgv);
      case 'install': {
        const { runInstallCommand } = await import('./commands/install-cmd.js');
        return runInstallCommand(subArgv);
      }
      case 'uninstall': {
        const { runUninstallCommand } = await import('./commands/install-cmd.js');
        return runUninstallCommand(subArgv);
      }
      case 'preview':
        return handlePreview(subArgv);
      case 'doctor':
        return handleDoctor(subArgv);
      case 'capture':
        return handleCapture(subArgv);
      case 'export': {
        const { runExportCommand } = await import('./commands/export-cmd.js');
        return runExportCommand(subArgv);
      }
      case 'import': {
        const { runImportCommand } = await import('./commands/import-cmd.js');
        return runImportCommand(subArgv);
      }
      case 'update': {
        const { runUpdateCommand } = await import('./commands/update-cmd.js');
        return runUpdateCommand(subArgv);
      }
      default:
        return 0;
    }
  }

  // No subcommand given:
  // 1) Explicit render flags or non-TTY piped stdin -> hot-path render
  if (looksLikeRenderFlags(argv) || !process.stdin.isTTY) {
    return handleRender(argv, runtime);
  }

  // 2) Interactive TTY with no subcommand -> lazy-load Ink TUI
  return handleTui(argv);
}

function flushStdoutAndExit(code: number): void {
  process.exitCode = code;
  const doExit = (): void => {
    process.exit(code);
  };
  if (process.stdout.writableFinished || !process.stdout.writable) {
    doExit();
    return;
  }
  let exited = false;
  const finish = (): void => {
    if (exited) return;
    exited = true;
    clearTimeout(safetyTimer);
    process.stdout.removeListener('error', finish);
    doExit();
  };
  const safetyTimer = setTimeout(finish, 250);
  safetyTimer.unref();
  process.stdout.once('error', finish);
  try {
    process.stdout.write('', finish);
  } catch {
    finish();
  }
}

/**
 * Guard top-level execution so importing `runCli` in unit tests does not trigger CLI execution,
 * while resolving symlinks cleanly for globally installed `xsl` / `xstatusline` shims.
 */
function isDirectExecution(): boolean {
  const entryArg = process.argv[1];
  if (!entryArg) {
    return false;
  }
  try {
    return fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(entryArg);
  } catch {
    return path.resolve(fileURLToPath(import.meta.url)) === path.resolve(entryArg);
  }
}

/**
 * Enable Node's on-disk V8 compile cache (Node >= 22.1) so the lazily imported render chunks
 * skip recompilation on every statusline refresh. Stored in the private `0o700` xstatusline
 * cache directory (not the shared `os.tmpdir()` default); an explicit `NODE_COMPILE_CACHE`
 * is honored as-is and `NODE_DISABLE_COMPILE_CACHE` still disables it. Feature-detected
 * (no-op on Node 20) and never throws.
 */
function enableCompileCacheSafely(): void {
  try {
    const enable = (nodeModule as { enableCompileCache?: (cacheDir?: string) => unknown })
      .enableCompileCache;
    if (typeof enable !== 'function') {
      return;
    }
    if (process.env.NODE_COMPILE_CACHE?.trim()) {
      enable();
      return;
    }
    const cacheDir = path.join(getDefaultCacheDir(), COMPILE_CACHE_SUBDIR);
    fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    if (isSecureCacheDir(cacheDir, { requirePrivateMode: true })) {
      enable(cacheDir);
    }
  } catch {
    // Compile cache is a pure optimization.
  }
}

if (isDirectExecution()) {
  enableCompileCacheSafely();
  let forceExitNeeded = false;
  void runCli(process.argv.slice(2), {
    onForceExitNeeded: () => {
      forceExitNeeded = true;
    },
    getProcessElapsedMs: () => Math.round(process.uptime() * 1000),
  })
    .then((code) => {
      if (forceExitNeeded) {
        flushStdoutAndExit(code);
        return;
      }
      if (code !== 0) {
        process.exitCode = code;
      }
    })
    .catch((error: unknown) => {
      const msg = error instanceof Error ? error.message : String(error);
      process.stderr.write(`Error: ${msg}\n`);
      if (forceExitNeeded) {
        flushStdoutAndExit(1);
        return;
      }
      process.exitCode = 1;
    });
}
