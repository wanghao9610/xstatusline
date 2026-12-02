import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expandHome } from '../config/defaults.js';
import {
  PRIMARY_HARNESS_IDS,
  type HarnessCommandMode,
  type HarnessInstallState,
  type HarnessInstallStatus,
  type HarnessProtocol,
  type InstallActionOptions,
  type InstallActionResult,
  type PrimaryHarnessId,
} from '../core/types.js';
import { deepEqual, isPlainObject, readJsonFile, updateJsonFile } from './json-editor.js';
import {
  deleteTomlKeys,
  deleteTomlSection,
  getTomlSection,
  getTomlValue,
  readTomlFile,
  updateTomlFile,
  upsertTomlTableKeys,
} from './toml-editor.js';

const execFileAsync = promisify(execFile);

const VERSION_TIMEOUT_MS = 3000;
const CODEX_MCP_SERVER_NAME = 'xstatusline';
const CODEX_MCP_TOOL_NAME = 'statusline';

export const DEFAULT_CODEX_LEGACY_ITEMS = [
  'model-with-reasoning',
  'context-remaining',
  'five-hour-limit',
  'weekly-limit',
  'git-branch',
] as const;

export interface CommandSpec {
  command: string;
  args: string[];
  shellCommand: string;
}

export interface HarnessInstallMetadata {
  harnessId: PrimaryHarnessId;
  displayName: string;
  binaryName: string;
  protocol: HarnessProtocol;
}

export const HARNESS_INSTALL_METADATA: Record<PrimaryHarnessId, HarnessInstallMetadata> = {
  claude: {
    harnessId: 'claude',
    displayName: 'Claude Code',
    binaryName: 'claude',
    protocol: 'stdin-ansi',
  },
  agy: {
    harnessId: 'agy',
    displayName: 'Antigravity CLI (agy)',
    binaryName: 'agy',
    protocol: 'stdin-ansi',
  },
  grok: {
    harnessId: 'grok',
    displayName: 'Grok CLI',
    binaryName: 'grok',
    protocol: 'stdin-ansi',
  },
  codex: {
    harnessId: 'codex',
    displayName: 'Codex CLI',
    binaryName: 'codex',
    protocol: 'mcp-ui-tree',
  },
};

export interface DetectHarnessOptions {
  homeDir?: string;
  envPath?: string;
}

/**
 * Quote a single shell argument safely for POSIX shells (`'...'`) or Windows `cmd.exe` (`"..."`).
 */
export function shellQuote(arg: string, platform: NodeJS.Platform = process.platform): string {
  if (/^[A-Za-z0-9_./:@=-]+$/.test(arg)) {
    return arg;
  }
  if (platform === 'win32') {
    const escaped = arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1');
    return `"${escaped}"`;
  }
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

function resolveDefaultLocalScriptPath(): string {
  const currentFile = fileURLToPath(import.meta.url);
  let dir = path.dirname(currentFile);

  // Walk upward to locate the package root containing `package.json`.
  for (let i = 0; i < 6; i += 1) {
    const pkgPath = path.join(dir, 'package.json');
    if (fs.existsSync(pkgPath)) {
      return path.join(dir, 'dist', 'cli.js');
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  return path.resolve(path.dirname(currentFile), '../../dist/cli.js');
}

/**
 * Resolve the executable command, argv array, and shell command string for a given
 * installation mode (`global`, `npx`, or `local`) and harness.
 */
export function resolveCommandSpec(
  mode: HarnessCommandMode,
  harnessId: PrimaryHarnessId,
  localBinPath?: string,
): CommandSpec {
  const harnessArgs =
    harnessId === 'codex' ? ['mcp', '--harness', 'codex'] : ['--harness', harnessId];

  let command: string;
  let args: string[];

  switch (mode) {
    case 'global': {
      command = 'xstatusline';
      args = harnessArgs;
      break;
    }
    case 'npx': {
      command = 'npx';
      args = ['-y', 'xstatusline@latest', ...harnessArgs];
      break;
    }
    case 'local': {
      if (localBinPath && localBinPath.trim().length > 0) {
        const resolved = path.resolve(localBinPath);
        if (/\.(?:[cm]?js)$/i.test(resolved)) {
          command = process.execPath;
          args = [resolved, ...harnessArgs];
        } else {
          command = resolved;
          args = harnessArgs;
        }
      } else {
        command = process.execPath;
        args = [resolveDefaultLocalScriptPath(), ...harnessArgs];
      }
      break;
    }
  }

  const shellCommand = [command, ...args].map((arg) => shellQuote(arg)).join(' ');
  return { command, args, shellCommand };
}

/**
 * Resolve the host CLI config file path for a harness.
 * For Grok CLI, `$GROK_HOME` is honored ONLY when `options.homeDir` is not overridden.
 */
export function getHarnessConfigPath(
  harnessId: PrimaryHarnessId,
  options?: { homeDir?: string; env?: NodeJS.ProcessEnv },
): string {
  const home = options?.homeDir ? path.resolve(options.homeDir) : os.homedir();
  const env = options?.env ?? process.env;

  switch (harnessId) {
    case 'claude':
      return path.join(home, '.claude', 'settings.json');
    case 'agy':
      return path.join(home, '.gemini', 'antigravity-cli', 'settings.json');
    case 'grok': {
      if (!options?.homeDir) {
        const grokHome = env.GROK_HOME?.trim();
        if (grokHome) {
          return path.join(expandHome(grokHome, home), 'config.toml');
        }
      }
      return path.join(home, '.grok', 'config.toml');
    }
    case 'codex':
      return path.join(home, '.codex', 'config.toml');
  }
}

/**
 * Determine whether a command string belongs to `xstatusline` / `xsl`.
 */
export function isXStatuslineCommand(command: string | undefined): boolean {
  if (!command) return false;
  const trimmed = command.trim();
  if (!trimmed) return false;
  if (/xstatusline/i.test(trimmed)) return true;
  if (/(?:^|[\s/\\"'=])xsl(?:\.(?:[cm]?js|cmd|exe))?(?:$|[\s"'=])/i.test(trimmed)) return true;
  if (/(?:^|\s)--harness(?:=|\s+)(?:claude|agy|grok|codex)(?:\s|$)/i.test(trimmed)) return true;
  return false;
}

function findExecutableInPath(binaryName: string, envPath?: string): string | undefined {
  const pathValue = envPath !== undefined ? envPath : (process.env.PATH ?? '');
  if (!pathValue) {
    return undefined;
  }

  const dirs = pathValue.split(path.delimiter).filter((dir) => dir.length > 0);
  const isWindows = process.platform === 'win32';
  const extensions = isWindows
    ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
    : [''];

  for (const dir of dirs) {
    for (const ext of extensions) {
      const candidate = path.join(dir, `${binaryName}${ext}`);
      try {
        const stat = fs.statSync(candidate);
        if (!stat.isFile()) continue;
        if (!isWindows) {
          fs.accessSync(candidate, fs.constants.X_OK);
        }
        return candidate;
      } catch {
        // Continue searching remaining PATH entries.
      }
    }
  }

  return undefined;
}

function parseVersionOutput(rawOutput: string): string | undefined {
  const firstLine = rawOutput
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) return undefined;

  const semverMatch = /\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?/.exec(firstLine);
  if (semverMatch) {
    return semverMatch[0];
  }
  return firstLine.slice(0, 48);
}

async function probeBinaryVersion(
  binaryPath: string,
  envPath?: string,
): Promise<string | undefined> {
  try {
    const env = envPath !== undefined ? { ...process.env, PATH: envPath } : process.env;
    const { stdout, stderr } = await execFileAsync(binaryPath, ['--version'], {
      timeout: VERSION_TIMEOUT_MS,
      maxBuffer: 64 * 1024,
      windowsHide: true,
      env,
    });
    return parseVersionOutput(stdout) ?? parseVersionOutput(stderr);
  } catch {
    return undefined;
  }
}

interface ConfigInspectionResult {
  configExists: boolean;
  configState: 'installed' | 'custom-hook' | 'not-configured' | 'error';
  currentCommand?: string;
  mode?: 'mcp' | 'legacy';
  details?: string;
}

function inspectClaudeConfig(configPath: string): ConfigInspectionResult {
  try {
    const { exists, data } = readJsonFile(configPath);
    if (!exists) {
      return { configExists: false, configState: 'not-configured' };
    }
    const statusLine = data.statusLine;
    if (!isPlainObject(statusLine)) {
      return { configExists: true, configState: 'not-configured' };
    }
    const command = typeof statusLine.command === 'string' ? statusLine.command.trim() : '';
    const type = typeof statusLine.type === 'string' ? statusLine.type : undefined;
    if (!command) {
      return { configExists: true, configState: 'not-configured' };
    }
    if (isXStatuslineCommand(command) && (type === undefined || type === 'command')) {
      return {
        configExists: true,
        configState: 'installed',
        currentCommand: command,
      };
    }
    return {
      configExists: true,
      configState: 'custom-hook',
      currentCommand: command,
      details: `Custom statusLine command: ${command}`,
    };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return { configExists: true, configState: 'error', details: msg };
  }
}

function inspectAgyConfig(configPath: string): ConfigInspectionResult {
  try {
    const { exists, data } = readJsonFile(configPath);
    if (!exists) {
      return { configExists: false, configState: 'not-configured' };
    }
    const statusLine = data.statusLine;
    if (typeof statusLine === 'boolean') {
      return {
        configExists: true,
        configState: 'not-configured',
        details: 'statusLine is a boolean; Antigravity CLI requires an object.',
      };
    }
    if (!isPlainObject(statusLine)) {
      return { configExists: true, configState: 'not-configured' };
    }
    const command = typeof statusLine.command === 'string' ? statusLine.command.trim() : '';
    const type = typeof statusLine.type === 'string' ? statusLine.type : undefined;
    const enabled = statusLine.enabled;
    if (!command) {
      return { configExists: true, configState: 'not-configured' };
    }
    if (enabled === false) {
      return {
        configExists: true,
        configState: 'not-configured',
        currentCommand: command,
        details: 'statusLine is configured but enabled=false.',
      };
    }
    if (isXStatuslineCommand(command) && (type === undefined || type === 'command')) {
      return {
        configExists: true,
        configState: 'installed',
        currentCommand: command,
      };
    }
    return {
      configExists: true,
      configState: 'custom-hook',
      currentCommand: command,
      details: `Custom statusLine command: ${command}`,
    };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return { configExists: true, configState: 'error', details: msg };
  }
}

function inspectGrokConfig(configPath: string): ConfigInspectionResult {
  try {
    const { exists, parsed } = readTomlFile(configPath);
    if (!exists) {
      return { configExists: false, configState: 'not-configured' };
    }
    const statusLine = getTomlSection(parsed, ['ui', 'status_line']);
    if (!statusLine) {
      return { configExists: true, configState: 'not-configured' };
    }
    const type = typeof statusLine.type === 'string' ? statusLine.type : undefined;
    const command = typeof statusLine.command === 'string' ? statusLine.command.trim() : '';
    if (type === 'command' && command) {
      if (isXStatuslineCommand(command)) {
        return {
          configExists: true,
          configState: 'installed',
          currentCommand: command,
        };
      }
      return {
        configExists: true,
        configState: 'custom-hook',
        currentCommand: command,
        details: `Custom Grok status_line command: ${command}`,
      };
    }
    if (type === 'builtin') {
      return {
        configExists: true,
        configState: 'not-configured',
        details: 'Using built-in Grok status line.',
      };
    }
    return { configExists: true, configState: 'not-configured' };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return { configExists: true, configState: 'error', details: msg };
  }
}

function formatMcpServerCommand(
  serverTable: Record<string, unknown> | undefined,
): string | undefined {
  if (!serverTable || typeof serverTable.command !== 'string') {
    return undefined;
  }
  const args = Array.isArray(serverTable.args)
    ? serverTable.args.filter((item): item is string => typeof item === 'string')
    : [];
  return [serverTable.command, ...args].join(' ');
}

function inspectCodexConfig(configPath: string): ConfigInspectionResult {
  try {
    const { exists, parsed } = readTomlFile(configPath);
    if (!exists) {
      return { configExists: false, configState: 'not-configured' };
    }

    const features = getTomlSection(parsed, ['features']);
    const featureEnabled = features?.tui_extensions_statusline === true;
    const mcpServers = getTomlSection(parsed, ['mcp_servers']);
    const tui = getTomlSection(parsed, ['tui']);
    const provider = tui?.status_line_provider;

    if (isPlainObject(provider)) {
      const serverName = typeof provider.server === 'string' ? provider.server.trim() : '';
      const toolName = typeof provider.tool === 'string' ? provider.tool.trim() : '';
      const serverTable =
        serverName && mcpServers && isPlainObject(mcpServers[serverName])
          ? (mcpServers[serverName] as Record<string, unknown>)
          : undefined;
      const serverCmd = formatMcpServerCommand(serverTable);
      const isOurs = serverName === CODEX_MCP_SERVER_NAME || isXStatuslineCommand(serverCmd);

      if (isOurs) {
        if (featureEnabled && serverTable) {
          return {
            configExists: true,
            configState: 'installed',
            mode: 'mcp',
            currentCommand: serverCmd ?? `${serverName}:${toolName || CODEX_MCP_TOOL_NAME}`,
          };
        }
        const missingParts: string[] = [];
        if (!featureEnabled) missingParts.push('features.tui_extensions_statusline = true');
        if (!serverTable) missingParts.push(`[mcp_servers.${serverName || CODEX_MCP_SERVER_NAME}]`);
        return {
          configExists: true,
          configState: 'not-configured',
          mode: 'mcp',
          currentCommand: serverCmd,
          details: `Incomplete Codex MCP setup; missing ${missingParts.join(' and ')}.`,
        };
      }

      if (serverName) {
        return {
          configExists: true,
          configState: 'custom-hook',
          mode: 'mcp',
          currentCommand: serverCmd ?? `${serverName}:${toolName}`,
          details: `Custom Codex MCP status_line_provider (${serverName}/${toolName || 'default'}).`,
        };
      }
    }

    const legacyItems = tui?.status_line;
    if (Array.isArray(legacyItems) && legacyItems.length > 0) {
      const matchesLegacyPreset =
        deepEqual(legacyItems, [...DEFAULT_CODEX_LEGACY_ITEMS]) &&
        tui?.status_line_use_colors === true &&
        (provider === undefined || provider === 'default');
      if (matchesLegacyPreset) {
        return {
          configExists: true,
          configState: 'installed',
          mode: 'legacy',
          details: 'Configured with built-in Codex legacy status_line items.',
        };
      }
      return {
        configExists: true,
        configState: 'not-configured',
        details: 'Using built-in Codex status_line items.',
      };
    }

    return { configExists: true, configState: 'not-configured' };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return { configExists: true, configState: 'error', details: msg };
  }
}

function inspectHarnessConfig(
  harnessId: PrimaryHarnessId,
  configPath: string,
): ConfigInspectionResult {
  switch (harnessId) {
    case 'claude':
      return inspectClaudeConfig(configPath);
    case 'agy':
      return inspectAgyConfig(configPath);
    case 'grok':
      return inspectGrokConfig(configPath);
    case 'codex':
      return inspectCodexConfig(configPath);
  }
}

/**
 * Safely detect binary availability, CLI version (3000ms timeout, never throws),
 * and current statusline configuration state for a single harness.
 */
export async function detectHarnessInstallStatus(
  harnessId: PrimaryHarnessId,
  options: DetectHarnessOptions = {},
): Promise<HarnessInstallStatus> {
  const meta = HARNESS_INSTALL_METADATA[harnessId];
  const configPath = getHarnessConfigPath(harnessId, { homeDir: options.homeDir });
  const binaryPath = findExecutableInPath(meta.binaryName, options.envPath);
  const detected = Boolean(binaryPath);
  const version = binaryPath ? await probeBinaryVersion(binaryPath, options.envPath) : undefined;
  const inspection = inspectHarnessConfig(harnessId, configPath);

  let state: HarnessInstallState;
  if (inspection.configState === 'error') {
    state = 'error';
  } else if (inspection.configState === 'installed') {
    state = 'installed';
  } else if (inspection.configState === 'custom-hook') {
    state = 'custom-hook';
  } else {
    state = detected ? 'not-configured' : 'not-detected';
  }

  return {
    harnessId,
    displayName: meta.displayName,
    detected,
    binaryPath,
    version,
    protocol: meta.protocol,
    configPath,
    configExists: inspection.configExists,
    state,
    currentCommand: inspection.currentCommand,
    mode: inspection.mode,
    details: inspection.details,
  };
}

/**
 * Detect installation status for all 4 primary harnesses in parallel.
 */
export async function detectAllHarnesses(
  options: DetectHarnessOptions = {},
): Promise<HarnessInstallStatus[]> {
  return Promise.all(
    PRIMARY_HARNESS_IDS.map((harnessId) => detectHarnessInstallStatus(harnessId, options)),
  );
}

function installClaude(
  configPath: string,
  spec: CommandSpec,
  dryRun: boolean,
): InstallActionResult {
  const warnings: string[] = [];
  const updateResult = updateJsonFile(
    configPath,
    (draft) => {
      const existing = isPlainObject(draft.statusLine) ? draft.statusLine : undefined;
      if (existing && typeof existing.command === 'string') {
        const existingCmd = existing.command.trim();
        if (existingCmd && !isXStatuslineCommand(existingCmd)) {
          warnings.push(
            `Overwriting existing custom Claude Code statusLine command: "${existingCmd}".`,
          );
        }
      }

      const nextStatusLine: Record<string, unknown> = {
        ...(existing ?? {}),
        type: 'command',
        command: spec.shellCommand,
        padding: 0,
      };
      draft.statusLine = nextStatusLine;
    },
    { dryRun, backup: true },
  );

  return {
    harnessId: 'claude',
    action: 'install',
    success: true,
    changed: updateResult.changed,
    dryRun,
    configPath,
    backupPath: updateResult.backupPath,
    diff: updateResult.diff,
    beforeContent: updateResult.beforeContent,
    afterContent: updateResult.afterContent,
    message: updateResult.changed
      ? dryRun
        ? `Planned Claude Code statusLine update in ${configPath}.`
        : `Installed Claude Code statusLine in ${configPath}.`
      : `Claude Code statusLine is already configured in ${configPath}.`,
    warnings: warnings.length > 0 ? warnings : undefined,
  };
}

function installAgy(configPath: string, spec: CommandSpec, dryRun: boolean): InstallActionResult {
  const warnings: string[] = [];
  const updateResult = updateJsonFile(
    configPath,
    (draft) => {
      const rawExisting = draft.statusLine;
      if (typeof rawExisting === 'boolean') {
        warnings.push(
          'Replacing boolean statusLine setting with required Antigravity object config.',
        );
      }
      const existing = isPlainObject(rawExisting) ? rawExisting : undefined;
      if (existing && typeof existing.command === 'string') {
        const existingCmd = existing.command.trim();
        if (existingCmd && !isXStatuslineCommand(existingCmd)) {
          warnings.push(
            `Overwriting existing custom Antigravity CLI statusLine command: "${existingCmd}".`,
          );
        }
      }

      const stackWithDefault =
        existing && typeof existing.stack_with_default === 'boolean'
          ? existing.stack_with_default
          : false;

      draft.statusLine = {
        ...(existing ?? {}),
        type: 'command',
        command: spec.shellCommand,
        padding: 0,
        enabled: true,
        stack_with_default: stackWithDefault,
      };
    },
    { dryRun, backup: true },
  );

  return {
    harnessId: 'agy',
    action: 'install',
    success: true,
    changed: updateResult.changed,
    dryRun,
    configPath,
    backupPath: updateResult.backupPath,
    diff: updateResult.diff,
    beforeContent: updateResult.beforeContent,
    afterContent: updateResult.afterContent,
    message: updateResult.changed
      ? dryRun
        ? `Planned Antigravity CLI statusLine update in ${configPath}.`
        : `Installed Antigravity CLI statusLine in ${configPath}.`
      : `Antigravity CLI statusLine is already configured in ${configPath}.`,
    warnings: warnings.length > 0 ? warnings : undefined,
  };
}

function installGrok(configPath: string, spec: CommandSpec, dryRun: boolean): InstallActionResult {
  const warnings: string[] = [];
  const updateResult = updateTomlFile(
    configPath,
    ({ raw, parsed }) => {
      const existing = getTomlSection(parsed, ['ui', 'status_line']);
      if (
        existing &&
        existing.type === 'command' &&
        typeof existing.command === 'string' &&
        existing.command.trim().length > 0 &&
        !isXStatuslineCommand(existing.command)
      ) {
        warnings.push(
          `Overwriting existing custom Grok CLI status_line command: "${existing.command.trim()}".`,
        );
      }

      const refreshInterval =
        typeof existing?.refresh_interval === 'number' &&
        Number.isFinite(existing.refresh_interval) &&
        existing.refresh_interval > 0
          ? existing.refresh_interval
          : 300;

      return upsertTomlTableKeys(raw, ['ui', 'status_line'], {
        type: 'command',
        command: spec.shellCommand,
        padding: 0,
        refresh_interval: refreshInterval,
      });
    },
    { dryRun, backup: true },
  );

  return {
    harnessId: 'grok',
    action: 'install',
    success: true,
    changed: updateResult.changed,
    dryRun,
    configPath,
    backupPath: updateResult.backupPath,
    diff: updateResult.diff,
    beforeContent: updateResult.beforeContent,
    afterContent: updateResult.afterContent,
    message: updateResult.changed
      ? dryRun
        ? `Planned Grok CLI [ui.status_line] update in ${configPath}.`
        : `Installed Grok CLI [ui.status_line] in ${configPath}.`
      : `Grok CLI [ui.status_line] is already configured in ${configPath}.`,
    warnings: warnings.length > 0 ? warnings : undefined,
  };
}

function installCodex(
  configPath: string,
  spec: CommandSpec,
  codexMode: 'mcp' | 'legacy',
  dryRun: boolean,
): InstallActionResult {
  const warnings: string[] = [];
  const updateResult = updateTomlFile(
    configPath,
    ({ raw, parsed }) => {
      const existingProvider = getTomlValue(parsed, ['tui', 'status_line_provider']);
      if (isPlainObject(existingProvider)) {
        const server = typeof existingProvider.server === 'string' ? existingProvider.server : '';
        const tool = typeof existingProvider.tool === 'string' ? existingProvider.tool : '';
        if (server && server !== CODEX_MCP_SERVER_NAME) {
          warnings.push(
            `Replacing existing Codex CLI status_line_provider (server="${server}", tool="${tool}").`,
          );
        }
      }

      if (codexMode === 'legacy') {
        return upsertTomlTableKeys(raw, ['tui'], {
          status_line: [...DEFAULT_CODEX_LEGACY_ITEMS],
          status_line_use_colors: true,
          status_line_provider: 'default',
        });
      }

      let next = upsertTomlTableKeys(raw, ['features'], {
        tui_extensions_statusline: true,
      });
      next = upsertTomlTableKeys(next, ['mcp_servers', CODEX_MCP_SERVER_NAME], {
        command: spec.command,
        args: spec.args,
      });
      next = upsertTomlTableKeys(next, ['tui'], {
        status_line_provider: {
          server: CODEX_MCP_SERVER_NAME,
          tool: CODEX_MCP_TOOL_NAME,
        },
      });
      return next;
    },
    { dryRun, backup: true },
  );

  const modeLabel =
    codexMode === 'legacy' ? 'legacy built-in status_line' : 'MCP statusline provider';
  return {
    harnessId: 'codex',
    action: 'install',
    success: true,
    changed: updateResult.changed,
    dryRun,
    configPath,
    backupPath: updateResult.backupPath,
    diff: updateResult.diff,
    beforeContent: updateResult.beforeContent,
    afterContent: updateResult.afterContent,
    message: updateResult.changed
      ? dryRun
        ? `Planned Codex CLI ${modeLabel} update in ${configPath}.`
        : `Installed Codex CLI ${modeLabel} in ${configPath}.`
      : `Codex CLI ${modeLabel} is already configured in ${configPath}.`,
    warnings: warnings.length > 0 ? warnings : undefined,
  };
}

function uninstallJsonHarness(
  harnessId: 'claude' | 'agy',
  configPath: string,
  force: boolean,
  dryRun: boolean,
): InstallActionResult {
  const displayName = HARNESS_INSTALL_METADATA[harnessId].displayName;
  const readResult = readJsonFile(configPath);
  if (!readResult.exists || readResult.data.statusLine === undefined) {
    return {
      harnessId,
      action: 'uninstall',
      success: true,
      changed: false,
      dryRun,
      configPath,
      diff: '',
      beforeContent: readResult.raw,
      afterContent: readResult.raw,
      message: `${displayName} statusLine is not configured in ${configPath}.`,
    };
  }

  const existing = readResult.data.statusLine;
  const existingCmd =
    isPlainObject(existing) && typeof existing.command === 'string' ? existing.command.trim() : '';

  if (typeof existing === 'boolean' && !force) {
    const warning = `Existing ${displayName} statusLine is a boolean (${String(existing)}, not xstatusline). Pass --force to remove it.`;
    return {
      harnessId,
      action: 'uninstall',
      success: false,
      changed: false,
      dryRun,
      configPath,
      diff: '',
      beforeContent: readResult.raw,
      afterContent: readResult.raw,
      message: `Skipped uninstall for ${displayName}: non-xstatusline boolean statusLine setting detected.`,
      warnings: [warning],
    };
  }

  if (existingCmd && !isXStatuslineCommand(existingCmd) && !force) {
    const warning = `Existing ${displayName} statusLine points to a custom command ("${existingCmd}"). Pass --force to remove it.`;
    return {
      harnessId,
      action: 'uninstall',
      success: false,
      changed: false,
      dryRun,
      configPath,
      diff: '',
      beforeContent: readResult.raw,
      afterContent: readResult.raw,
      message: `Skipped uninstall for ${displayName}: custom statusLine hook detected.`,
      warnings: [warning],
    };
  }

  const warnings: string[] = [];
  if (existingCmd && !isXStatuslineCommand(existingCmd) && force) {
    warnings.push(`Forcibly removing custom ${displayName} statusLine command: "${existingCmd}".`);
  }

  const updateResult = updateJsonFile(
    configPath,
    (draft) => {
      delete draft.statusLine;
    },
    { dryRun, backup: true },
  );

  return {
    harnessId,
    action: 'uninstall',
    success: true,
    changed: updateResult.changed,
    dryRun,
    configPath,
    backupPath: updateResult.backupPath,
    diff: updateResult.diff,
    beforeContent: updateResult.beforeContent,
    afterContent: updateResult.afterContent,
    message: dryRun
      ? `Planned removal of ${displayName} statusLine from ${configPath}.`
      : `Removed ${displayName} statusLine from ${configPath}.`,
    warnings: warnings.length > 0 ? warnings : undefined,
  };
}

function uninstallGrok(configPath: string, force: boolean, dryRun: boolean): InstallActionResult {
  const readResult = readTomlFile(configPath);
  const statusLine = getTomlSection(readResult.parsed, ['ui', 'status_line']);

  if (!readResult.exists || !statusLine) {
    return {
      harnessId: 'grok',
      action: 'uninstall',
      success: true,
      changed: false,
      dryRun,
      configPath,
      diff: '',
      beforeContent: readResult.raw,
      afterContent: readResult.raw,
      message: `Grok CLI [ui.status_line] is not configured in ${configPath}.`,
    };
  }

  const type = typeof statusLine.type === 'string' ? statusLine.type : undefined;
  const existingCmd = typeof statusLine.command === 'string' ? statusLine.command.trim() : '';

  if (type === 'command' && existingCmd && !isXStatuslineCommand(existingCmd) && !force) {
    const warning = `Existing Grok CLI status_line points to a custom command ("${existingCmd}"). Pass --force to remove it.`;
    return {
      harnessId: 'grok',
      action: 'uninstall',
      success: false,
      changed: false,
      dryRun,
      configPath,
      diff: '',
      beforeContent: readResult.raw,
      afterContent: readResult.raw,
      message: 'Skipped uninstall for Grok CLI: custom status_line command detected.',
      warnings: [warning],
    };
  }

  if (type === 'builtin' && !force) {
    const warning =
      'Grok CLI [ui.status_line] is set to "builtin" (not xstatusline). Pass --force to remove it.';
    return {
      harnessId: 'grok',
      action: 'uninstall',
      success: false,
      changed: false,
      dryRun,
      configPath,
      diff: '',
      beforeContent: readResult.raw,
      afterContent: readResult.raw,
      message: 'Skipped uninstall for Grok CLI: built-in status_line configured.',
      warnings: [warning],
    };
  }

  if (type === 'disabled' && !existingCmd) {
    return {
      harnessId: 'grok',
      action: 'uninstall',
      success: true,
      changed: false,
      dryRun,
      configPath,
      diff: '',
      beforeContent: readResult.raw,
      afterContent: readResult.raw,
      message: `Grok CLI status_line is already disabled in ${configPath}.`,
    };
  }

  const warnings: string[] = [];
  if (type === 'command' && existingCmd && !isXStatuslineCommand(existingCmd) && force) {
    warnings.push(`Forcibly removing custom Grok CLI status_line command: "${existingCmd}".`);
  }

  const updateResult = updateTomlFile(
    configPath,
    ({ raw }) => deleteTomlSection(raw, ['ui', 'status_line'], { includeSubtables: true }),
    { dryRun, backup: true },
  );

  return {
    harnessId: 'grok',
    action: 'uninstall',
    success: true,
    changed: updateResult.changed,
    dryRun,
    configPath,
    backupPath: updateResult.backupPath,
    diff: updateResult.diff,
    beforeContent: updateResult.beforeContent,
    afterContent: updateResult.afterContent,
    message: dryRun
      ? `Planned removal of Grok CLI [ui.status_line] from ${configPath}.`
      : `Removed Grok CLI [ui.status_line] from ${configPath}.`,
    warnings: warnings.length > 0 ? warnings : undefined,
  };
}

function uninstallCodex(
  configPath: string,
  codexMode: 'mcp' | 'legacy' | undefined,
  force: boolean,
  dryRun: boolean,
): InstallActionResult {
  const readResult = readTomlFile(configPath);
  if (!readResult.exists) {
    return {
      harnessId: 'codex',
      action: 'uninstall',
      success: true,
      changed: false,
      dryRun,
      configPath,
      diff: '',
      beforeContent: '',
      afterContent: '',
      message: `Codex CLI config does not exist at ${configPath}.`,
    };
  }

  const mcpServers = getTomlSection(readResult.parsed, ['mcp_servers']);
  const hasOurServer = Boolean(
    getTomlSection(readResult.parsed, ['mcp_servers', CODEX_MCP_SERVER_NAME]),
  );
  const tui = getTomlSection(readResult.parsed, ['tui']);
  const provider = tui?.status_line_provider;
  const providerServer =
    isPlainObject(provider) && typeof provider.server === 'string' ? provider.server.trim() : '';
  const providerServerTable =
    providerServer && mcpServers && isPlainObject(mcpServers[providerServer])
      ? (mcpServers[providerServer] as Record<string, unknown>)
      : undefined;
  const providerServerCmd = formatMcpServerCommand(providerServerTable);
  const providerPointsToUs =
    providerServer === CODEX_MCP_SERVER_NAME || isXStatuslineCommand(providerServerCmd);
  const providerIsCustom = Boolean(providerServer) && !providerPointsToUs;

  const hasLegacyPreset =
    Array.isArray(tui?.status_line) &&
    (codexMode === 'legacy' ||
      (deepEqual(tui.status_line, [...DEFAULT_CODEX_LEGACY_ITEMS]) &&
        tui.status_line_use_colors === true));

  if (!hasOurServer && !providerPointsToUs && !hasLegacyPreset) {
    if (providerIsCustom && !force) {
      const warning = `Codex CLI status_line_provider points to a custom MCP server ("${providerServer}"). Pass --force to reset it to "default".`;
      return {
        harnessId: 'codex',
        action: 'uninstall',
        success: false,
        changed: false,
        dryRun,
        configPath,
        diff: '',
        beforeContent: readResult.raw,
        afterContent: readResult.raw,
        message: 'Skipped uninstall for Codex CLI: custom status_line_provider detected.',
        warnings: [warning],
      };
    }

    if (!providerIsCustom) {
      return {
        harnessId: 'codex',
        action: 'uninstall',
        success: true,
        changed: false,
        dryRun,
        configPath,
        diff: '',
        beforeContent: readResult.raw,
        afterContent: readResult.raw,
        message: `Codex CLI xstatusline provider is not configured in ${configPath}.`,
      };
    }
  }

  const warnings: string[] = [];
  if (providerIsCustom && force) {
    warnings.push(
      `Forcibly resetting custom Codex CLI status_line_provider ("${providerServer}") to "default".`,
    );
  }

  const updateResult = updateTomlFile(
    configPath,
    ({ raw }) => {
      let next = raw;
      if (hasOurServer) {
        next = deleteTomlSection(next, ['mcp_servers', CODEX_MCP_SERVER_NAME], {
          includeSubtables: true,
        });
      }
      if (
        providerPointsToUs &&
        providerServer &&
        providerServer !== CODEX_MCP_SERVER_NAME &&
        providerServerTable
      ) {
        next = deleteTomlSection(next, ['mcp_servers', providerServer], {
          includeSubtables: true,
        });
      }
      if (providerPointsToUs || (providerIsCustom && force)) {
        next = upsertTomlTableKeys(next, ['tui'], {
          status_line_provider: 'default',
        });
      }
      if (hasLegacyPreset && (codexMode === 'legacy' || (!hasOurServer && !providerPointsToUs))) {
        next = deleteTomlKeys(next, ['tui'], ['status_line', 'status_line_use_colors']);
      }
      return next;
    },
    { dryRun, backup: true },
  );

  return {
    harnessId: 'codex',
    action: 'uninstall',
    success: true,
    changed: updateResult.changed,
    dryRun,
    configPath,
    backupPath: updateResult.backupPath,
    diff: updateResult.diff,
    beforeContent: updateResult.beforeContent,
    afterContent: updateResult.afterContent,
    message: updateResult.changed
      ? dryRun
        ? `Planned removal of Codex CLI xstatusline configuration from ${configPath}.`
        : `Removed Codex CLI xstatusline configuration from ${configPath}.`
      : `No changes needed for Codex CLI in ${configPath}.`,
    warnings: warnings.length > 0 ? warnings : undefined,
  };
}

/**
 * Preview installing `xstatusline` into a harness config file without touching disk.
 * Always executes with `dryRun: true`.
 */
export async function planInstall(
  harnessId: PrimaryHarnessId,
  options: InstallActionOptions = {},
): Promise<InstallActionResult> {
  return applyInstall(harnessId, { ...options, dryRun: true });
}

/**
 * Install `xstatusline` into a harness config file (creating a `.bak` backup if the file
 * exists, and writing atomically). When `options.dryRun` is `true`, no files are written.
 */
export async function applyInstall(
  harnessId: PrimaryHarnessId,
  options: InstallActionOptions = {},
): Promise<InstallActionResult> {
  const dryRun = options.dryRun ?? false;
  const commandMode = options.commandMode ?? 'global';
  const codexMode = options.codexMode ?? 'mcp';
  const configPath = getHarnessConfigPath(harnessId, { homeDir: options.homeDir });
  const spec = resolveCommandSpec(commandMode, harnessId, options.localBinPath);

  try {
    switch (harnessId) {
      case 'claude':
        return installClaude(configPath, spec, dryRun);
      case 'agy':
        return installAgy(configPath, spec, dryRun);
      case 'grok':
        return installGrok(configPath, spec, dryRun);
      case 'codex':
        return installCodex(configPath, spec, codexMode, dryRun);
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return {
      harnessId,
      action: 'install',
      success: false,
      changed: false,
      dryRun,
      configPath,
      diff: '',
      message: `Failed to install ${HARNESS_INSTALL_METADATA[harnessId].displayName}: ${msg}`,
    };
  }
}

/**
 * Preview uninstalling `xstatusline` from a harness config file without touching disk.
 * Always executes with `dryRun: true`.
 */
export async function planUninstall(
  harnessId: PrimaryHarnessId,
  options: InstallActionOptions = {},
): Promise<InstallActionResult> {
  return applyUninstall(harnessId, { ...options, dryRun: true });
}

/**
 * Uninstall `xstatusline` from a harness config file (creating a `.bak` backup if the file
 * is modified, and writing atomically). Custom hooks are preserved unless `options.force` is true.
 */
export async function applyUninstall(
  harnessId: PrimaryHarnessId,
  options: InstallActionOptions = {},
): Promise<InstallActionResult> {
  const dryRun = options.dryRun ?? false;
  const force = options.force ?? false;
  const configPath = getHarnessConfigPath(harnessId, { homeDir: options.homeDir });

  try {
    switch (harnessId) {
      case 'claude':
        return uninstallJsonHarness('claude', configPath, force, dryRun);
      case 'agy':
        return uninstallJsonHarness('agy', configPath, force, dryRun);
      case 'grok':
        return uninstallGrok(configPath, force, dryRun);
      case 'codex':
        return uninstallCodex(configPath, options.codexMode, force, dryRun);
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return {
      harnessId,
      action: 'uninstall',
      success: false,
      changed: false,
      dryRun,
      configPath,
      diff: '',
      message: `Failed to uninstall ${HARNESS_INSTALL_METADATA[harnessId].displayName}: ${msg}`,
    };
  }
}
