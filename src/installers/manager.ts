import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expandHome } from '../config/defaults.js';
import { resolveConfigForHarness } from '../config/fast-load.js';
import type { StatuslineConfig } from '../config/schema.js';
import {
  PRIMARY_HARNESS_IDS,
  type HarnessCommandMode,
  type HarnessInstallState,
  type HarnessInstallStatus,
  type HarnessProtocol,
  type InstallActionOptions as BaseInstallActionOptions,
  type InstallActionResult,
  type PrimaryHarnessId,
} from '../core/types.js';
import {
  createBackupFile,
  deepEqual,
  formatUnifiedDiff,
  isPlainObject,
  readJsonFile,
  updateJsonFile,
  writeFileAtomic,
} from './json-editor.js';
import {
  PI_EXTENSION_FILENAME,
  PI_REFRESH_INTERVAL_MAX,
  PI_REFRESH_INTERVAL_MIN,
  generatePiExtensionSource,
  parsePiExtensionMetadata,
} from './pi-extension.js';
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

export const XSTATUSLINE_HOOK_TAG = 'xstatusline-managed';
export const CLAUDE_REFRESH_INTERVAL_MIN = 1;
export const CLAUDE_REFRESH_INTERVAL_MAX = 60;
/**
 * Default periodic refresh interval (seconds) auto-applied for Claude Code and Grok CLI
 * during installation when the resolved widget layout includes live ticking time/countdown
 * widgets (e.g. `session-clock`, `cache-rate` TTL, `cache-timer`, `quota-timer`,
 * `rate-limit-*` reset countdowns) and no explicit interval was previously configured.
 */
export const DEFAULT_LIVE_REFRESH_INTERVAL_SECONDS = 5;

export const DEFAULT_CODEX_LEGACY_ITEMS = [
  'model-with-reasoning',
  'context-remaining',
  'five-hour-limit',
  'weekly-limit',
  'git-branch',
] as const;

const CODEX_LEGACY_WIDGET_MAP: Readonly<Record<string, string>> = {
  'context-percentage': 'context-remaining',
  'context-window': 'context-window-size',
  'context-length': 'used-tokens',
  'tokens-input': 'total-input-tokens',
  'tokens-output': 'total-output-tokens',
  'rate-limit-5h': 'five-hour-limit',
  'rate-limit-weekly': 'weekly-limit',
  cwd: 'current-dir',
  'git-root-dir': 'project-root',
  'git-branch': 'git-branch',
  'fast-mode': 'fast-mode',
  version: 'codex-version',
};

const KNOWN_CODEX_LEGACY_ITEMS = new Set<string>([
  ...DEFAULT_CODEX_LEGACY_ITEMS,
  'model',
  'model-with-reasoning',
  ...Object.values(CODEX_LEGACY_WIDGET_MAP),
]);

export interface HostStatuslineParams {
  /** Claude Code `statusLine.refreshInterval` (integer 1..60, or `null` to clear). */
  claudeRefreshInterval?: number | null;
  /** Claude Code `statusLine.hideVimModeIndicator` boolean flag. */
  claudeHideVimModeIndicator?: boolean;
  /** Antigravity CLI `statusLine.stack_with_default` boolean flag. */
  agyStackWithDefault?: boolean;
  /** Grok CLI `[ui.status_line] refresh_interval` (positive integer seconds). */
  grokRefreshInterval?: number;
  /** Pi CLI managed extension periodic refresh interval (integer 1..60, or `null` for event-driven only). */
  piRefreshInterval?: number | null;
}

export interface HostParamsInspectOptions {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}

export interface HostParamsUpdateOptions extends HostParamsInspectOptions {
  dryRun?: boolean;
}

export interface ClaudeSkillsHooksStatus {
  configPath: string;
  configExists: boolean;
  statusLineManaged: boolean;
  statusLineCommand?: string;
  preToolUseInstalled: boolean;
  userPromptSubmitInstalled: boolean;
  installed: boolean;
  hookCommand?: string;
  error?: string;
}

export interface SyncClaudeHooksOptions extends HostParamsInspectOptions {
  dryRun?: boolean;
  forceRemove?: boolean;
}

export interface InstallActionOptions extends BaseInstallActionOptions {
  /** Optional environment variable override (honors CLAUDE_CONFIG_DIR / GROK_HOME when homeDir is unset). */
  env?: NodeJS.ProcessEnv;
  /** Optional host-specific statusline parameters to apply during installation. */
  hostParams?: HostStatuslineParams;
  /** Optional xstatusline configuration (used for Codex legacy auto-mapping and Claude skills hook sync). */
  config?: StatuslineConfig;
  /** Explicitly synchronize xstatusline-managed Claude skills hooks during Claude installation. */
  syncHooks?: boolean;
}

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
  pi: {
    harnessId: 'pi',
    displayName: 'Pi CLI',
    binaryName: 'pi',
    protocol: 'stdin-ansi',
  },
};

export interface DetectHarnessOptions {
  homeDir?: string;
  envPath?: string;
  env?: NodeJS.ProcessEnv;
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
  platform: NodeJS.Platform = process.platform,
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

  const baseShellCommand = [command, ...args].map((arg) => shellQuote(arg, platform)).join(' ');
  // On POSIX, prefix local node-script statusline commands with `exec` so the host shell replaces
  // itself directly with node (avoids leaving orphan node processes on host SIGKILL).
  const useExecPrefix =
    platform !== 'win32' &&
    mode === 'local' &&
    command === process.execPath &&
    (harnessId === 'agy' || harnessId === 'claude' || harnessId === 'grok');
  const shellCommand = useExecPrefix ? `exec ${baseShellCommand}` : baseShellCommand;
  return { command, args, shellCommand };
}

/**
 * Resolve the host CLI config file path for a harness.
 * For Claude Code, `$CLAUDE_CONFIG_DIR` is honored ONLY when `options.homeDir` is not overridden.
 * For Grok CLI, `$GROK_HOME` is honored ONLY when `options.homeDir` is not overridden.
 */
export function getHarnessConfigPath(
  harnessId: PrimaryHarnessId,
  options?: { homeDir?: string; env?: NodeJS.ProcessEnv },
): string {
  const home = options?.homeDir ? path.resolve(options.homeDir) : os.homedir();
  const env = options?.env ?? process.env;

  switch (harnessId) {
    case 'claude': {
      if (!options?.homeDir) {
        const claudeConfigDir = env.CLAUDE_CONFIG_DIR?.trim();
        if (claudeConfigDir) {
          return path.join(expandHome(claudeConfigDir, home), 'settings.json');
        }
      }
      return path.join(home, '.claude', 'settings.json');
    }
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
    case 'pi': {
      if (!options?.homeDir) {
        const piAgentDir = env.PI_CODING_AGENT_DIR?.trim();
        if (piAgentDir) {
          return path.join(expandHome(piAgentDir, home), 'extensions', PI_EXTENSION_FILENAME);
        }
      }
      return path.join(home, '.pi', 'agent', 'extensions', PI_EXTENSION_FILENAME);
    }
  }
}

// `xstatusline` / `xsl` as a whole command token (bare, path basename, npm shim, or `pkg@version`).
const XSL_EXECUTABLE_TOKEN_RE =
  /(?:^|[\s/\\"'=])(?:xstatusline|xsl)(?:@[^\s"'/\\]*)?(?:\.(?:[cm]?js|cmd|exe|ps1))?(?=$|[\s"'=])/i;
// Package layout path, e.g. `.../node_modules/xstatusline/dist/cli.js`.
const XSL_PACKAGE_SCRIPT_RE = /(?:^|[\s/\\"'=])xstatusline[/\\]dist[/\\]cli\.[cm]?js(?=$|[\s"'])/i;
// Local-mode install (`node <any dir>/cli.js [mcp] --harness <id>`, or its `--hook` variant).
const XSL_LOCAL_SCRIPT_ARGS_RE =
  /(?:^|[\s/\\"'])cli\.[cm]?js['"]?\s+(?:mcp\s+)?(?:--harness(?:=|\s+)['"]?(?:claude|agy|grok|codex|pi|generic)['"]?|--hook)(?=\s|$)/i;

/**
 * Determine whether a command string belongs to `xstatusline` / `xsl`.
 * Requires an `xstatusline`/`xsl` command token, the package's `dist/cli.js` path, or a
 * `cli.js` script invoked with xstatusline's `--harness` / `--hook` arguments, so foreign
 * statusline commands that merely mention `--harness` or a directory named `xstatusline-*`
 * are never mistaken for (and silently removed as) xstatusline's own.
 */
export function isXStatuslineCommand(command: string | undefined): boolean {
  if (!command) return false;
  const trimmed = command.trim();
  if (!trimmed) return false;
  return (
    XSL_EXECUTABLE_TOKEN_RE.test(trimmed) ||
    XSL_PACKAGE_SCRIPT_RE.test(trimmed) ||
    XSL_LOCAL_SCRIPT_ARGS_RE.test(trimmed)
  );
}

/**
 * Derive the Codex CLI built-in `[tui] status_line` item list from the user's active Codex
 * widget layout (`resolveConfigForHarness(config, 'codex').lines`), deduplicated in order.
 * Falls back to `DEFAULT_CODEX_LEGACY_ITEMS` when `config` is omitted or no widgets map.
 */
export function deriveCodexLegacyItems(config?: StatuslineConfig): string[] {
  if (!config) {
    return [...DEFAULT_CODEX_LEGACY_ITEMS];
  }

  const resolved = resolveConfigForHarness(config, 'codex');
  const items: string[] = [];
  const seen = new Set<string>();

  for (const line of resolved.lines) {
    for (const widget of line) {
      const widgetType = String(widget.type);
      const mapped =
        widgetType === 'model'
          ? widget.showReasoning === false
            ? 'model'
            : 'model-with-reasoning'
          : Object.hasOwn(CODEX_LEGACY_WIDGET_MAP, widgetType)
            ? CODEX_LEGACY_WIDGET_MAP[widgetType]
            : undefined;

      if (mapped && !seen.has(mapped)) {
        seen.add(mapped);
        items.push(mapped);
      }
    }
  }

  return items.length > 0 ? items : [...DEFAULT_CODEX_LEGACY_ITEMS];
}

/**
 * Check whether a `StatuslineConfig` includes the `skills` widget in either global `lines`
 * or `overrides.claude.lines`.
 */
export function configUsesSkillsWidget(config: StatuslineConfig): boolean {
  const lineGroups = [config.lines, config.overrides?.claude?.lines];
  for (const lines of lineGroups) {
    if (!lines) continue;
    for (const line of lines) {
      for (const widget of line) {
        if (String(widget.type) === 'skills') {
          return true;
        }
      }
    }
  }
  return false;
}

/**
 * Check whether the resolved widget layout for a harness includes any live ticking clock or
 * countdown widget whose display becomes stale while idle unless periodic host refresh is
 * enabled.
 */
export function configUsesLiveTimeWidget(
  config: StatuslineConfig,
  harnessId: PrimaryHarnessId,
): boolean {
  const resolved = resolveConfigForHarness(config, harnessId);
  for (const line of resolved.lines) {
    for (const widget of line) {
      switch (widget.type) {
        case 'session-clock':
        case 'turn-timer':
        case 'cache-timer':
        case 'quota-timer':
        case 'last-cache-miss':
          return true;
        case 'cache-rate':
          if (widget.showTtl !== false) return true;
          break;
        case 'rate-limit-5h':
        case 'rate-limit-weekly':
          if (harnessId === 'grok' || widget.showReset !== false) return true;
          break;
        case 'model-quota':
          if (widget.showReset !== false) return true;
          break;
        case 'spend-limit':
          if (harnessId === 'grok' || widget.showReset === true) return true;
          break;
        case 'account':
          if (harnessId === 'grok') return true;
          break;
        case 'banked-resets':
          if (widget.showExpiry === true) return true;
          break;
        case 'cost-rate':
          if (widget.basis !== 'api') return true;
          break;
        default:
          break;
      }
    }
  }
  return false;
}

function isLegacyXStatuslineHookCommand(command: unknown): boolean {
  if (typeof command !== 'string') {
    return false;
  }
  const trimmed = command.trim();
  if (!trimmed) {
    return false;
  }
  return isXStatuslineCommand(trimmed) && /(?:^|\s)--hook(?:\s|$)/.test(trimmed);
}

function isManagedClaudeHookEntry(entry: unknown): boolean {
  if (!isPlainObject(entry)) {
    return false;
  }
  if (entry._tag === XSTATUSLINE_HOOK_TAG) {
    return true;
  }
  if (!Array.isArray(entry.hooks) || entry.hooks.length === 0) {
    return false;
  }
  return entry.hooks.every(
    (hook) => isPlainObject(hook) && isLegacyXStatuslineHookCommand(hook.command),
  );
}

function extractFirstHookCommand(entry: Record<string, unknown>): string | undefined {
  if (!Array.isArray(entry.hooks)) {
    return undefined;
  }
  for (const hook of entry.hooks) {
    if (isPlainObject(hook) && typeof hook.command === 'string' && hook.command.trim().length > 0) {
      return hook.command.trim();
    }
  }
  return undefined;
}

function deriveClaudeHookBaseCommand(statusLineCommand: string): string {
  const stripped = statusLineCommand
    .replace(/(?:^|\s+)--harness(?:=|\s+)(?:claude|agy|grok|codex|pi|generic)(?=\s|$)/gi, '')
    .replace(/(?:^|\s+)--hook(?=\s|$)/gi, '')
    .trim();
  return stripped.length > 0 ? stripped : 'xstatusline';
}

function upsertManagedHookEntries(
  existingList: unknown,
  desiredEntry: Record<string, unknown>,
): unknown[] {
  const items = Array.isArray(existingList) ? [...existingList] : [];
  let replaced = false;
  const next: unknown[] = [];

  for (const item of items) {
    if (isManagedClaudeHookEntry(item)) {
      if (!replaced) {
        next.push(desiredEntry);
        replaced = true;
      }
      continue;
    }
    next.push(item);
  }

  if (!replaced) {
    next.push(desiredEntry);
  }

  return next;
}

function applyManagedClaudeHooksToDraft(
  draft: Record<string, unknown>,
  statusLineCommand: string,
): void {
  const baseCmd = deriveClaudeHookBaseCommand(statusLineCommand);
  const hookCommand = `${baseCmd} --hook`;

  const desiredPreToolUse: Record<string, unknown> = {
    _tag: XSTATUSLINE_HOOK_TAG,
    matcher: 'Skill',
    hooks: [{ type: 'command', command: hookCommand }],
  };
  const desiredUserPromptSubmit: Record<string, unknown> = {
    _tag: XSTATUSLINE_HOOK_TAG,
    hooks: [{ type: 'command', command: hookCommand }],
  };

  const hooksObj = isPlainObject(draft.hooks) ? { ...draft.hooks } : {};
  hooksObj.PreToolUse = upsertManagedHookEntries(hooksObj.PreToolUse, desiredPreToolUse);
  hooksObj.UserPromptSubmit = upsertManagedHookEntries(
    hooksObj.UserPromptSubmit,
    desiredUserPromptSubmit,
  );
  draft.hooks = hooksObj;
}

function hasManagedClaudeHooksInData(data: Record<string, unknown>): boolean {
  if (!isPlainObject(data.hooks)) {
    return false;
  }
  for (const [eventName, entries] of Object.entries(data.hooks)) {
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (eventName === 'PreToolUse' || eventName === 'UserPromptSubmit') {
        if (isManagedClaudeHookEntry(entry)) {
          return true;
        }
      } else if (isPlainObject(entry) && entry._tag === XSTATUSLINE_HOOK_TAG) {
        return true;
      }
    }
  }
  return false;
}

function stripManagedClaudeHooksFromDraft(draft: Record<string, unknown>): boolean {
  if (!isPlainObject(draft.hooks)) {
    return false;
  }

  let removedAny = false;
  const hooksObj = draft.hooks;

  for (const eventName of Object.keys(hooksObj)) {
    const entries = hooksObj[eventName];
    if (!Array.isArray(entries)) {
      continue;
    }

    const filtered = entries.filter((entry) => {
      const shouldStrip =
        eventName === 'PreToolUse' || eventName === 'UserPromptSubmit'
          ? isManagedClaudeHookEntry(entry)
          : isPlainObject(entry) && entry._tag === XSTATUSLINE_HOOK_TAG;
      if (shouldStrip) {
        removedAny = true;
        return false;
      }
      return true;
    });

    if (filtered.length !== entries.length) {
      if (filtered.length === 0) {
        delete hooksObj[eventName];
      } else {
        hooksObj[eventName] = filtered;
      }
    }
  }

  if (removedAny && Object.keys(hooksObj).length === 0) {
    delete draft.hooks;
  }

  return removedAny;
}

/**
 * Inspect whether xstatusline-managed Claude Code skills hooks (`PreToolUse` with matcher
 * `'Skill'` and `UserPromptSubmit`) are currently installed in Claude's `settings.json`.
 */
export function inspectClaudeSkillsHooks(
  options?: HostParamsInspectOptions,
): ClaudeSkillsHooksStatus {
  const configPath = getHarnessConfigPath('claude', options);

  try {
    const { exists, data } = readJsonFile(configPath);
    if (!exists) {
      return {
        configPath,
        configExists: false,
        statusLineManaged: false,
        preToolUseInstalled: false,
        userPromptSubmitInstalled: false,
        installed: false,
      };
    }

    const statusLine = isPlainObject(data.statusLine) ? data.statusLine : undefined;
    const statusLineCommand =
      typeof statusLine?.command === 'string' && statusLine.command.trim().length > 0
        ? statusLine.command.trim()
        : undefined;
    const statusLineType = typeof statusLine?.type === 'string' ? statusLine.type : undefined;
    const statusLineManaged =
      Boolean(statusLineCommand) &&
      isXStatuslineCommand(statusLineCommand) &&
      (statusLineType === undefined || statusLineType === 'command');

    const hooksObj = isPlainObject(data.hooks) ? data.hooks : undefined;
    const preToolUseList = Array.isArray(hooksObj?.PreToolUse) ? hooksObj.PreToolUse : [];
    const userPromptList = Array.isArray(hooksObj?.UserPromptSubmit)
      ? hooksObj.UserPromptSubmit
      : [];

    const preToolUseMatch = preToolUseList.find(
      (entry): entry is Record<string, unknown> =>
        isManagedClaudeHookEntry(entry) && isPlainObject(entry) && entry.matcher === 'Skill',
    );
    const userPromptMatch = userPromptList.find((entry): entry is Record<string, unknown> =>
      isManagedClaudeHookEntry(entry),
    );

    const preToolUseInstalled = Boolean(preToolUseMatch);
    const userPromptSubmitInstalled = Boolean(userPromptMatch);
    const hookCommand =
      (preToolUseMatch ? extractFirstHookCommand(preToolUseMatch) : undefined) ??
      (userPromptMatch ? extractFirstHookCommand(userPromptMatch) : undefined);

    return {
      configPath,
      configExists: true,
      statusLineManaged,
      statusLineCommand,
      preToolUseInstalled,
      userPromptSubmitInstalled,
      installed: preToolUseInstalled && userPromptSubmitInstalled,
      hookCommand,
    };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return {
      configPath,
      configExists: true,
      statusLineManaged: false,
      preToolUseInstalled: false,
      userPromptSubmitInstalled: false,
      installed: false,
      error: msg,
    };
  }
}

/**
 * Synchronize xstatusline-managed Claude Code hooks (`PreToolUse` Skill + `UserPromptSubmit`)
 * based on whether `config` enables the `skills` widget.
 *
 * - Adds/updates hooks ONLY when `configUsesSkillsWidget(config)` is true (and `!forceRemove`)
 *   AND Claude's `statusLine.command` is managed by xstatusline; otherwise emits a clear warning
 *   without modifying third-party hooks.
 * - Removes ONLY `_tag === 'xstatusline-managed'` (or legacy `xstatusline.* --hook`) entries
 *   when `skills` is not in config or `forceRemove` is true, preserving all user hooks.
 */
export function syncClaudeWidgetHooks(
  config: StatuslineConfig,
  options: SyncClaudeHooksOptions = {},
): InstallActionResult {
  const dryRun = options.dryRun ?? false;
  const forceRemove = options.forceRemove ?? false;
  const configPath = getHarnessConfigPath('claude', {
    homeDir: options.homeDir,
    env: options.env,
  });
  const wantsHooks = !forceRemove && configUsesSkillsWidget(config);

  try {
    const readResult = readJsonFile(configPath);
    const statusLine = isPlainObject(readResult.data.statusLine)
      ? readResult.data.statusLine
      : undefined;
    const statusLineCmd = typeof statusLine?.command === 'string' ? statusLine.command.trim() : '';
    const statusLineType = typeof statusLine?.type === 'string' ? statusLine.type : undefined;
    const isManagedStatusLine =
      Boolean(statusLineCmd) &&
      isXStatuslineCommand(statusLineCmd) &&
      (statusLineType === undefined || statusLineType === 'command');

    if (wantsHooks) {
      if (!isManagedStatusLine) {
        const warning = statusLineCmd
          ? `Claude Code statusLine points to a custom command ("${statusLineCmd}"), not xstatusline. Skipping skills hook sync to avoid clobbering third-party hooks.`
          : `Claude Code statusLine is not configured for xstatusline in ${configPath}. Install xstatusline for Claude Code before syncing skills hooks.`;
        return {
          harnessId: 'claude',
          action: 'install',
          success: true,
          changed: false,
          dryRun,
          configPath,
          diff: '',
          beforeContent: readResult.raw,
          afterContent: readResult.raw,
          message: `Skipped Claude Code skills hook sync for ${configPath}.`,
          warnings: [warning],
        };
      }

      const updateResult = updateJsonFile(
        configPath,
        (draft) => {
          applyManagedClaudeHooksToDraft(draft, statusLineCmd);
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
            ? `Planned Claude Code skills hook sync in ${configPath}.`
            : `Synced Claude Code skills hooks in ${configPath}.`
          : `Claude Code skills hooks are already synced in ${configPath}.`,
      };
    }

    // Remove managed hooks when `skills` is no longer in config or `forceRemove` is requested.
    if (!readResult.exists || !hasManagedClaudeHooksInData(readResult.data)) {
      return {
        harnessId: 'claude',
        action: 'uninstall',
        success: true,
        changed: false,
        dryRun,
        configPath,
        diff: '',
        beforeContent: readResult.raw,
        afterContent: readResult.raw,
        message: `No xstatusline-managed Claude Code hooks found in ${configPath}.`,
      };
    }

    const updateResult = updateJsonFile(
      configPath,
      (draft) => {
        stripManagedClaudeHooksFromDraft(draft);
      },
      { dryRun, backup: true },
    );

    return {
      harnessId: 'claude',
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
          ? `Planned removal of xstatusline-managed Claude Code hooks from ${configPath}.`
          : `Removed xstatusline-managed Claude Code hooks from ${configPath}.`
        : `No xstatusline-managed Claude Code hooks found in ${configPath}.`,
    };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return {
      harnessId: 'claude',
      action: wantsHooks ? 'install' : 'uninstall',
      success: false,
      changed: false,
      dryRun,
      configPath,
      diff: '',
      message: `Failed to sync Claude Code skills hooks: ${msg}`,
    };
  }
}

function validateHostParamsForHarness(
  harnessId: PrimaryHarnessId,
  params: HostStatuslineParams | undefined,
): string | undefined {
  if (!params) {
    return undefined;
  }
  if (harnessId === 'claude') {
    if (
      params.claudeRefreshInterval !== undefined &&
      params.claudeRefreshInterval !== null &&
      (!Number.isInteger(params.claudeRefreshInterval) ||
        params.claudeRefreshInterval < CLAUDE_REFRESH_INTERVAL_MIN ||
        params.claudeRefreshInterval > CLAUDE_REFRESH_INTERVAL_MAX)
    ) {
      return `Invalid Claude refreshInterval (${String(params.claudeRefreshInterval)}). Expected an integer between ${CLAUDE_REFRESH_INTERVAL_MIN} and ${CLAUDE_REFRESH_INTERVAL_MAX}, or null to clear.`;
    }
  }
  if (harnessId === 'grok') {
    if (
      params.grokRefreshInterval !== undefined &&
      (!Number.isInteger(params.grokRefreshInterval) || params.grokRefreshInterval <= 0)
    ) {
      return `Invalid Grok refresh_interval (${String(params.grokRefreshInterval)}). Expected a positive integer.`;
    }
  }
  if (harnessId === 'pi') {
    if (
      params.piRefreshInterval !== undefined &&
      params.piRefreshInterval !== null &&
      (!Number.isInteger(params.piRefreshInterval) ||
        params.piRefreshInterval < PI_REFRESH_INTERVAL_MIN ||
        params.piRefreshInterval > PI_REFRESH_INTERVAL_MAX)
    ) {
      return `Invalid Pi refreshInterval (${String(params.piRefreshInterval)}). Expected an integer between ${PI_REFRESH_INTERVAL_MIN} and ${PI_REFRESH_INTERVAL_MAX}, or null to disable periodic refresh.`;
    }
  }
  return undefined;
}

/**
 * Inspect current host CLI statusLine parameters from Claude Code, Antigravity CLI, or Grok CLI.
 * Never throws on missing or malformed config files (returns `{}`).
 */
export function inspectHostParams(
  harnessId: PrimaryHarnessId,
  options?: HostParamsInspectOptions,
): HostStatuslineParams {
  const configPath = getHarnessConfigPath(harnessId, options);

  try {
    switch (harnessId) {
      case 'claude': {
        const { exists, data } = readJsonFile(configPath);
        if (!exists || !isPlainObject(data.statusLine)) {
          return {};
        }
        const result: HostStatuslineParams = {};
        if (
          typeof data.statusLine.refreshInterval === 'number' &&
          Number.isFinite(data.statusLine.refreshInterval)
        ) {
          result.claudeRefreshInterval = data.statusLine.refreshInterval;
        }
        if (typeof data.statusLine.hideVimModeIndicator === 'boolean') {
          result.claudeHideVimModeIndicator = data.statusLine.hideVimModeIndicator;
        }
        return result;
      }
      case 'agy': {
        const { exists, data } = readJsonFile(configPath);
        if (!exists || !isPlainObject(data.statusLine)) {
          return {};
        }
        const result: HostStatuslineParams = {};
        if (typeof data.statusLine.stack_with_default === 'boolean') {
          result.agyStackWithDefault = data.statusLine.stack_with_default;
        }
        return result;
      }
      case 'grok': {
        const { exists, parsed } = readTomlFile(configPath);
        if (!exists) {
          return {};
        }
        const section = getTomlSection(parsed, ['ui', 'status_line']);
        if (!section) {
          return {};
        }
        const result: HostStatuslineParams = {};
        if (
          typeof section.refresh_interval === 'number' &&
          Number.isFinite(section.refresh_interval)
        ) {
          result.grokRefreshInterval = section.refresh_interval;
        }
        return result;
      }
      case 'codex':
        return {};
      case 'pi': {
        if (!fs.existsSync(configPath)) {
          return {};
        }
        const raw = fs.readFileSync(configPath, 'utf8');
        const meta = parsePiExtensionMetadata(raw);
        if (!meta.managed) {
          return {};
        }
        return meta.refreshInterval !== undefined
          ? { piRefreshInterval: meta.refreshInterval }
          : {};
      }
    }
  } catch {
    return {};
  }
}

/**
 * Atomically update host CLI statusLine parameters (with `.bak` backups and unified diff preview)
 * without disturbing unrelated config settings or TOML comments.
 */
export function updateHostParams(
  harnessId: PrimaryHarnessId,
  patch: HostStatuslineParams,
  options: HostParamsUpdateOptions = {},
): InstallActionResult {
  const dryRun = options.dryRun ?? false;
  const configPath = getHarnessConfigPath(harnessId, {
    homeDir: options.homeDir,
    env: options.env,
  });

  const validationError = validateHostParamsForHarness(harnessId, patch);
  if (validationError) {
    return {
      harnessId,
      action: 'install',
      success: false,
      changed: false,
      dryRun,
      configPath,
      diff: '',
      message: validationError,
    };
  }

  try {
    switch (harnessId) {
      case 'claude': {
        const hasRefresh = patch.claudeRefreshInterval !== undefined;
        const hasHideVim = patch.claudeHideVimModeIndicator !== undefined;
        if (!hasRefresh && !hasHideVim) {
          return {
            harnessId: 'claude',
            action: 'install',
            success: true,
            changed: false,
            dryRun,
            configPath,
            diff: '',
            message: `No Claude Code host parameter updates requested for ${configPath}.`,
          };
        }

        const warnings: string[] = [];
        const readBefore = readJsonFile(configPath);
        const existingBefore = isPlainObject(readBefore.data.statusLine)
          ? readBefore.data.statusLine
          : undefined;

        // Deleting an already-absent refreshInterval with no other patch fields is a clean no-op.
        if (
          !existingBefore &&
          patch.claudeRefreshInterval === null &&
          patch.claudeHideVimModeIndicator === undefined
        ) {
          return {
            harnessId: 'claude',
            action: 'install',
            success: true,
            changed: false,
            dryRun,
            configPath,
            diff: '',
            beforeContent: readBefore.raw,
            afterContent: readBefore.raw,
            message: `Claude Code statusLine parameters are already up to date in ${configPath}.`,
          };
        }

        const updateResult = updateJsonFile(
          configPath,
          (draft) => {
            const existing = isPlainObject(draft.statusLine) ? draft.statusLine : undefined;
            if (!existing || typeof existing.command !== 'string' || !existing.command.trim()) {
              warnings.push(
                'Claude Code statusLine.command is not configured yet; run install to activate it.',
              );
            }
            const nextStatusLine: Record<string, unknown> = { ...(existing ?? {}) };
            if (patch.claudeRefreshInterval === null) {
              delete nextStatusLine.refreshInterval;
            } else if (typeof patch.claudeRefreshInterval === 'number') {
              nextStatusLine.refreshInterval = patch.claudeRefreshInterval;
            }
            if (typeof patch.claudeHideVimModeIndicator === 'boolean') {
              nextStatusLine.hideVimModeIndicator = patch.claudeHideVimModeIndicator;
            }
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
              ? `Planned Claude Code host parameter update in ${configPath}.`
              : `Updated Claude Code host parameters in ${configPath}.`
            : `Claude Code host parameters are already up to date in ${configPath}.`,
          warnings: warnings.length > 0 ? warnings : undefined,
        };
      }

      case 'agy': {
        if (typeof patch.agyStackWithDefault !== 'boolean') {
          return {
            harnessId: 'agy',
            action: 'install',
            success: true,
            changed: false,
            dryRun,
            configPath,
            diff: '',
            message: `No Antigravity CLI host parameter updates requested for ${configPath}.`,
          };
        }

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
            if (!existing || typeof existing.command !== 'string' || !existing.command.trim()) {
              warnings.push(
                'Antigravity CLI statusLine.command is not configured yet; run install to activate it.',
              );
            }
            draft.statusLine = {
              ...(existing ?? {}),
              stack_with_default: patch.agyStackWithDefault,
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
              ? `Planned Antigravity CLI host parameter update in ${configPath}.`
              : `Updated Antigravity CLI host parameters in ${configPath}.`
            : `Antigravity CLI host parameters are already up to date in ${configPath}.`,
          warnings: warnings.length > 0 ? warnings : undefined,
        };
      }

      case 'grok': {
        if (typeof patch.grokRefreshInterval !== 'number') {
          return {
            harnessId: 'grok',
            action: 'install',
            success: true,
            changed: false,
            dryRun,
            configPath,
            diff: '',
            message: `No Grok CLI host parameter updates requested for ${configPath}.`,
          };
        }

        const refreshInterval = patch.grokRefreshInterval;
        const updateResult = updateTomlFile(
          configPath,
          ({ raw }) =>
            upsertTomlTableKeys(raw, ['ui', 'status_line'], {
              refresh_interval: refreshInterval,
            }),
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
              ? `Planned Grok CLI [ui.status_line] parameter update in ${configPath}.`
              : `Updated Grok CLI [ui.status_line] parameters in ${configPath}.`
            : `Grok CLI [ui.status_line] parameters are already up to date in ${configPath}.`,
        };
      }

      case 'codex':
        return {
          harnessId: 'codex',
          action: 'install',
          success: true,
          changed: false,
          dryRun,
          configPath,
          diff: '',
          message: `Codex CLI has no host statusLine parameters to update in ${configPath}.`,
        };

      case 'pi': {
        if (patch.piRefreshInterval === undefined) {
          return {
            harnessId: 'pi',
            action: 'install',
            success: true,
            changed: false,
            dryRun,
            configPath,
            diff: '',
            message: `No Pi CLI host parameter updates requested for ${configPath}.`,
          };
        }

        const exists = fs.existsSync(configPath);
        const beforeContent = exists ? fs.readFileSync(configPath, 'utf8') : '';
        const meta = exists ? parsePiExtensionMetadata(beforeContent) : { managed: false };
        const warnings: string[] = [];

        if (exists && !meta.managed) {
          return {
            harnessId: 'pi',
            action: 'install',
            success: false,
            changed: false,
            dryRun,
            configPath,
            diff: '',
            beforeContent,
            afterContent: beforeContent,
            message: `Refusing to overwrite unmanaged Pi extension at ${configPath}. Run install to replace it explicitly.`,
          };
        }

        if (!exists) {
          warnings.push(
            'Pi CLI extension was not installed yet; creating a managed xstatusline extension with global command mode.',
          );
        }

        const defaultSpec = resolveCommandSpec('global', 'pi');
        const spec: CommandSpec =
          meta.command && meta.args
            ? {
                command: meta.command,
                args: meta.args,
                shellCommand:
                  meta.shellCommand ??
                  [meta.command, ...meta.args].map((arg) => shellQuote(arg)).join(' '),
              }
            : defaultSpec;

        const afterContent = generatePiExtensionSource({
          spec,
          refreshInterval: patch.piRefreshInterval,
        });
        const changed = !exists || beforeContent !== afterContent;
        const diff = changed ? formatUnifiedDiff(beforeContent, afterContent, configPath) : '';
        let backupPath: string | undefined;
        if (changed && !dryRun) {
          if (exists) {
            backupPath = createBackupFile(configPath);
          }
          writeFileAtomic(configPath, afterContent);
        }

        return {
          harnessId: 'pi',
          action: 'install',
          success: true,
          changed,
          dryRun,
          configPath,
          backupPath,
          diff,
          beforeContent,
          afterContent,
          message: changed
            ? dryRun
              ? `Planned Pi CLI extension parameter update in ${configPath}.`
              : `Updated Pi CLI extension parameters in ${configPath}.`
            : `Pi CLI extension parameters are already up to date in ${configPath}.`,
          warnings: warnings.length > 0 ? warnings : undefined,
        };
      }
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
      message: `Failed to update ${HARNESS_INSTALL_METADATA[harnessId].displayName} host parameters: ${msg}`,
    };
  }
}

export function findExecutableInPath(binaryName: string, envPath?: string): string | undefined {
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
      const matchesDefaultPreset =
        deepEqual(legacyItems, [...DEFAULT_CODEX_LEGACY_ITEMS]) &&
        tui?.status_line_use_colors === true &&
        (provider === undefined || provider === 'default');
      const matchesDerivedPreset =
        tui?.status_line_use_colors === true &&
        provider === 'default' &&
        legacyItems.every(
          (item): item is string => typeof item === 'string' && KNOWN_CODEX_LEGACY_ITEMS.has(item),
        );
      if (matchesDefaultPreset || matchesDerivedPreset) {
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

function inspectPiConfig(configPath: string): ConfigInspectionResult {
  try {
    if (!fs.existsSync(configPath)) {
      return { configExists: false, configState: 'not-configured' };
    }
    const raw = fs.readFileSync(configPath, 'utf8');
    const meta = parsePiExtensionMetadata(raw);
    if (meta.managed) {
      return {
        configExists: true,
        configState: 'installed',
        currentCommand: meta.shellCommand ?? meta.command,
      };
    }
    return {
      configExists: true,
      configState: 'custom-hook',
      details: `Existing custom Pi extension at ${configPath} is not managed by xstatusline.`,
    };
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
    case 'pi':
      return inspectPiConfig(configPath);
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
  const configPath = getHarnessConfigPath(harnessId, {
    homeDir: options.homeDir,
    env: options.env,
  });
  const effectiveEnvPath = options.envPath !== undefined ? options.envPath : options.env?.PATH;
  const binaryPath = findExecutableInPath(meta.binaryName, effectiveEnvPath);
  const detected = Boolean(binaryPath);
  const version = binaryPath ? await probeBinaryVersion(binaryPath, effectiveEnvPath) : undefined;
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
  hostParams?: HostStatuslineParams,
  config?: StatuslineConfig,
  syncHooks?: boolean,
): InstallActionResult {
  const validationError = validateHostParamsForHarness('claude', hostParams);
  if (validationError) {
    return {
      harnessId: 'claude',
      action: 'install',
      success: false,
      changed: false,
      dryRun,
      configPath,
      diff: '',
      message: validationError,
    };
  }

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
      if (hostParams?.claudeRefreshInterval === null) {
        delete nextStatusLine.refreshInterval;
      } else if (typeof hostParams?.claudeRefreshInterval === 'number') {
        nextStatusLine.refreshInterval = hostParams.claudeRefreshInterval;
      } else if (
        nextStatusLine.refreshInterval === undefined &&
        config &&
        configUsesLiveTimeWidget(config, 'claude')
      ) {
        nextStatusLine.refreshInterval = DEFAULT_LIVE_REFRESH_INTERVAL_SECONDS;
      }
      if (typeof hostParams?.claudeHideVimModeIndicator === 'boolean') {
        nextStatusLine.hideVimModeIndicator = hostParams.claudeHideVimModeIndicator;
      }
      draft.statusLine = nextStatusLine;

      if (config) {
        if (configUsesSkillsWidget(config)) {
          applyManagedClaudeHooksToDraft(draft, spec.shellCommand);
        } else if (syncHooks) {
          stripManagedClaudeHooksFromDraft(draft);
        }
      }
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

function installAgy(
  configPath: string,
  spec: CommandSpec,
  dryRun: boolean,
  hostParams?: HostStatuslineParams,
): InstallActionResult {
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
        typeof hostParams?.agyStackWithDefault === 'boolean'
          ? hostParams.agyStackWithDefault
          : existing && typeof existing.stack_with_default === 'boolean'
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

function installGrok(
  configPath: string,
  spec: CommandSpec,
  dryRun: boolean,
  hostParams?: HostStatuslineParams,
  config?: StatuslineConfig,
): InstallActionResult {
  const validationError = validateHostParamsForHarness('grok', hostParams);
  if (validationError) {
    return {
      harnessId: 'grok',
      action: 'install',
      success: false,
      changed: false,
      dryRun,
      configPath,
      diff: '',
      message: validationError,
    };
  }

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

      const legacyDefaultRefreshInterval = 300;
      const usesLiveWidget = Boolean(config && configUsesLiveTimeWidget(config, 'grok'));
      const existingRefresh =
        typeof existing?.refresh_interval === 'number' &&
        Number.isFinite(existing.refresh_interval) &&
        existing.refresh_interval > 0
          ? existing.refresh_interval
          : undefined;
      const shouldUpgradeLegacyDefault =
        usesLiveWidget && existingRefresh === legacyDefaultRefreshInterval;
      const refreshInterval =
        typeof hostParams?.grokRefreshInterval === 'number'
          ? hostParams.grokRefreshInterval
          : existingRefresh !== undefined && !shouldUpgradeLegacyDefault
            ? existingRefresh
            : usesLiveWidget
              ? DEFAULT_LIVE_REFRESH_INTERVAL_SECONDS
              : legacyDefaultRefreshInterval;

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
  config?: StatuslineConfig,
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
        const legacyItems = deriveCodexLegacyItems(config);
        return upsertTomlTableKeys(raw, ['tui'], {
          status_line: legacyItems,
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
  const hasManagedHooks = harnessId === 'claude' && hasManagedClaudeHooksInData(readResult.data);

  if (!readResult.exists || (readResult.data.statusLine === undefined && !hasManagedHooks)) {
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
  const statusLineIsForeign =
    typeof existing === 'boolean' || (existingCmd.length > 0 && !isXStatuslineCommand(existingCmd));

  // A foreign statusLine is kept without `--force`, but xstatusline-managed Claude hooks are
  // still removed so they never keep invoking `xstatusline --hook` after uninstall.
  if (statusLineIsForeign && !force && hasManagedHooks) {
    const updateResult = updateJsonFile(
      configPath,
      (draft) => {
        stripManagedClaudeHooksFromDraft(draft);
      },
      { dryRun, backup: true },
    );
    const keptDescription =
      typeof existing === 'boolean'
        ? `a boolean (${String(existing)}) setting`
        : `a custom command ("${existingCmd}")`;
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
        ? `Planned removal of xstatusline-managed ${displayName} hooks from ${configPath}; the existing statusLine is kept.`
        : `Removed xstatusline-managed ${displayName} hooks from ${configPath}; the existing statusLine is kept.`,
      warnings: [
        `Kept existing ${displayName} statusLine (${keptDescription}). Pass --force to remove it too.`,
      ],
    };
  }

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
      if (draft.statusLine !== undefined) {
        delete draft.statusLine;
      }
      if (harnessId === 'claude') {
        stripManagedClaudeHooksFromDraft(draft);
      }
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
    tui.status_line.length > 0 &&
    (codexMode === 'legacy' ||
      (deepEqual(tui.status_line, [...DEFAULT_CODEX_LEGACY_ITEMS]) &&
        tui.status_line_use_colors === true) ||
      (tui.status_line_use_colors === true &&
        provider === 'default' &&
        tui.status_line.every(
          (item): item is string => typeof item === 'string' && KNOWN_CODEX_LEGACY_ITEMS.has(item),
        )));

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

function installPi(
  configPath: string,
  spec: CommandSpec,
  dryRun: boolean,
  hostParams?: HostStatuslineParams,
  config?: StatuslineConfig,
): InstallActionResult {
  const validationError = validateHostParamsForHarness('pi', hostParams);
  if (validationError) {
    return {
      harnessId: 'pi',
      action: 'install',
      success: false,
      changed: false,
      dryRun,
      configPath,
      diff: '',
      message: validationError,
    };
  }

  const exists = fs.existsSync(configPath);
  const beforeContent = exists ? fs.readFileSync(configPath, 'utf8') : '';
  const meta = exists ? parsePiExtensionMetadata(beforeContent) : { managed: false };
  const warnings: string[] = [];

  if (exists && !meta.managed) {
    warnings.push(`Overwriting existing unmanaged Pi extension at ${configPath}.`);
  }

  const usesLiveWidget = Boolean(config && configUsesLiveTimeWidget(config, 'pi'));
  let refreshInterval: number | null;
  if (hostParams?.piRefreshInterval !== undefined) {
    refreshInterval = hostParams.piRefreshInterval;
  } else if (meta.managed && meta.refreshInterval !== undefined) {
    refreshInterval = meta.refreshInterval;
  } else {
    refreshInterval = usesLiveWidget ? DEFAULT_LIVE_REFRESH_INTERVAL_SECONDS : null;
  }

  const afterContent = generatePiExtensionSource({ spec, refreshInterval });
  const changed = !exists || beforeContent !== afterContent;
  const diff = changed ? formatUnifiedDiff(beforeContent, afterContent, configPath) : '';

  let backupPath: string | undefined;
  if (changed && !dryRun) {
    if (exists) {
      backupPath = createBackupFile(configPath);
    }
    writeFileAtomic(configPath, afterContent);
  }

  return {
    harnessId: 'pi',
    action: 'install',
    success: true,
    changed,
    dryRun,
    configPath,
    backupPath,
    diff,
    beforeContent,
    afterContent,
    message: changed
      ? dryRun
        ? `Planned Pi CLI xstatusline extension install at ${configPath}.`
        : `Installed Pi CLI xstatusline extension at ${configPath}.`
      : `Pi CLI xstatusline extension is already up to date at ${configPath}.`,
    warnings: warnings.length > 0 ? warnings : undefined,
  };
}

function uninstallPi(configPath: string, force: boolean, dryRun: boolean): InstallActionResult {
  if (!fs.existsSync(configPath)) {
    return {
      harnessId: 'pi',
      action: 'uninstall',
      success: true,
      changed: false,
      dryRun,
      configPath,
      diff: '',
      message: `Pi CLI xstatusline extension not found at ${configPath}. Nothing to remove.`,
    };
  }

  const beforeContent = fs.readFileSync(configPath, 'utf8');
  const meta = parsePiExtensionMetadata(beforeContent);
  const warnings: string[] = [];

  if (!meta.managed && !force) {
    return {
      harnessId: 'pi',
      action: 'uninstall',
      success: true,
      changed: false,
      dryRun,
      configPath,
      diff: '',
      beforeContent,
      afterContent: beforeContent,
      message: `Skipped Pi CLI: ${configPath} is not managed by xstatusline. Pass --force to remove it.`,
      warnings: [`Preserved unmanaged Pi extension at ${configPath}.`],
    };
  }

  if (!meta.managed && force) {
    warnings.push(`Force-removing unmanaged Pi extension at ${configPath}.`);
  }

  const diff = formatUnifiedDiff(beforeContent, '', configPath);
  let backupPath: string | undefined;
  if (!dryRun) {
    backupPath = createBackupFile(configPath);
    fs.unlinkSync(configPath);
  }

  return {
    harnessId: 'pi',
    action: 'uninstall',
    success: true,
    changed: true,
    dryRun,
    configPath,
    backupPath,
    diff,
    beforeContent,
    afterContent: '',
    message: dryRun
      ? `Planned removal of Pi CLI xstatusline extension at ${configPath}.`
      : `Removed Pi CLI xstatusline extension at ${configPath}.`,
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
  const configPath = getHarnessConfigPath(harnessId, {
    homeDir: options.homeDir,
    env: options.env,
  });
  const spec = resolveCommandSpec(commandMode, harnessId, options.localBinPath);

  try {
    switch (harnessId) {
      case 'claude':
        return installClaude(
          configPath,
          spec,
          dryRun,
          options.hostParams,
          options.config,
          options.syncHooks,
        );
      case 'agy':
        return installAgy(configPath, spec, dryRun, options.hostParams);
      case 'grok':
        return installGrok(configPath, spec, dryRun, options.hostParams, options.config);
      case 'codex':
        return installCodex(configPath, spec, codexMode, dryRun, options.config);
      case 'pi':
        return installPi(configPath, spec, dryRun, options.hostParams, options.config);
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
  const configPath = getHarnessConfigPath(harnessId, {
    homeDir: options.homeDir,
    env: options.env,
  });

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
      case 'pi':
        return uninstallPi(configPath, force, dryRun);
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
