import readline from 'node:readline/promises';
import {
  UPDATE_CHANNELS,
  UPDATE_MODES,
  resolveUpdateSettings,
  type UpdateChannel,
  type UpdateMode,
  type UpdateSettings,
} from '../config/schema.js';
import { loadConfigSafe, saveConfig } from '../config/store.js';
import { APP_VERSION } from '../core/version.js';
import type { HttpProxyFetchFn } from '../enrichers/http-proxy.js';
import {
  UPDATE_METHODS,
  UPDATE_SOURCES,
  checkForUpdates,
  detectInstallMethod,
  executeUpdate,
  formatUpdateModeLabel,
  isNewerVersion,
  parseSemver,
  planUpdateExecution,
  readUpdateState,
  resolveRegistryUrl,
  runBackgroundUpdateWorker,
  validateSafeHttpUrl,
  type ExecCommandFn,
  type UpdateMethodOverride,
  type UpdateSourceOverride,
} from '../update/updater.js';
import { parsePositiveInt, readFlagValue } from './cli-utils.js';

export interface UpdateCommandDeps {
  currentVersion?: string;
  cacheDir?: string;
  env?: NodeJS.ProcessEnv;
  now?: number;
  entryPath?: string;
  stdin?: NodeJS.ReadableStream;
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
  isTTY?: boolean;
  fetchImpl?: HttpProxyFetchFn;
  execImpl?: ExecCommandFn;
  useSystemProxy?: boolean;
}

function formatUpdateHelp(): string {
  return [
    'Usage: xstatusline update [action] [options]',
    '',
    'Actions (optional shorthand):',
    '  check                          Check for newer releases without installing',
    '  status                         Show local version, install method, and auto-update state (offline)',
    '  auto | enable                  Enable automatic background updates (mode = auto)',
    '  notify                         Check periodically and notify only (mode = notify, default)',
    '  off | disable                  Disable automatic update checks (mode = off)',
    '',
    'Options:',
    '  -c, --check                    Check for updates only (no installation)',
    '  --status                       Print cached update status & policy without network access',
    '  --dry-run                      Preview detected install method and exact update command',
    '  -y, --yes                      Skip interactive confirmation prompt',
    '  -f, --force                    Force update even if already on the latest version',
    '  --version <semver>             Install a specific SemVer release (e.g. 0.2.0)',
    '  --channel <latest|beta|next>   Override release channel for this command',
    '  --method <auto|npm|pnpm|yarn|bun|git>  Override detected installation method',
    '  --source <auto|npm|github>     Release metadata source (default: auto = npm -> GitHub fallback)',
    '  --registry <url>               Custom npm registry URL (https:// or loopback http://)',
    '  --mode <notify|auto|off>       Persist auto-update policy into settings.json',
    '  --interval <hours>             Persist auto-check interval in hours (1..720) into settings.json',
    '  --set-channel <latest|beta|next>  Persist default release channel into settings.json',
    '  --config <file>                Override xstatusline settings.json path',
    '  --json                         Print structured JSON output',
    '  -h, --help                     Show this help message',
    '',
    'Environment Variables:',
    '  XSTATUSLINE_NO_NETWORK=1       Disable all network requests (including update checks)',
    '  XSTATUSLINE_NO_UPDATE_CHECK=1  Disable automatic background update checks',
    '  XSTATUSLINE_UPDATE_REGISTRY    Override npm registry URL for update checks/installs',
    '',
    'Examples:',
    '  xsl update                     # Check and update interactively',
    '  xsl update --check             # Check if a newer version is available',
    '  xsl update --dry-run           # Preview exact update command without executing',
    '  xsl update --yes               # Update non-interactively',
    '  xsl update auto                # Enable background automatic updates (default 24h)',
    '  xsl update --mode auto --interval 12  # Auto-update every 12 hours',
    '  xsl update off                 # Disable automatic checks (manual updates only)',
    '',
  ].join('\n');
}

function formatTimestamp(ms: number | undefined): string {
  if (!ms || !Number.isFinite(ms)) return 'never';
  try {
    return new Date(ms)
      .toISOString()
      .replace('T', ' ')
      .replace(/\.\d+Z$/, ' UTC');
  } catch {
    return 'unknown';
  }
}

async function promptConfirm(
  question: string,
  stdin: NodeJS.ReadableStream,
  stdout: NodeJS.WritableStream,
): Promise<boolean> {
  const rl = readline.createInterface({ input: stdin, output: stdout });
  try {
    const answer = (await rl.question(question)).trim().toLowerCase();
    return answer === '' || answer === 'y' || answer === 'yes';
  } catch {
    return false;
  } finally {
    rl.close();
  }
}

export async function runUpdateCommand(
  argv: string[],
  deps: UpdateCommandDeps = {},
): Promise<number> {
  const env = deps.env ?? process.env;
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  const stdin = deps.stdin ?? process.stdin;
  const currentVersion = deps.currentVersion ?? APP_VERSION;
  const isTTY =
    deps.isTTY ??
    Boolean((stdin as NodeJS.ReadStream).isTTY && (stdout as NodeJS.WriteStream).isTTY);

  let checkOnly = false;
  let statusOnly = false;
  let dryRun = false;
  let assumeYes = false;
  let force = false;
  let jsonOutput = false;
  let backgroundMode = false;
  let targetVersion: string | undefined;
  let channelOverride: UpdateChannel | undefined;
  let methodOverride: UpdateMethodOverride = 'auto';
  let sourceOverride: UpdateSourceOverride = 'auto';
  let registryOverride: string | undefined;
  let configPath: string | undefined;

  let setMode: UpdateMode | undefined;
  let setIntervalHours: number | undefined;
  let setChannel: UpdateChannel | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === '-h' || token === '--help') {
      stdout.write(formatUpdateHelp());
      return 0;
    }
    if (token === '-c' || token === '--check') {
      checkOnly = true;
      continue;
    }
    if (token === '--status') {
      statusOnly = true;
      continue;
    }
    if (token === '--dry-run') {
      dryRun = true;
      continue;
    }
    if (token === '-y' || token === '--yes') {
      assumeYes = true;
      continue;
    }
    if (token === '-f' || token === '--force') {
      force = true;
      continue;
    }
    if (token === '--json') {
      jsonOutput = true;
      continue;
    }
    if (token === '--background') {
      backgroundMode = true;
      continue;
    }
    if (token === '--version' || token.startsWith('--version=')) {
      const parsed = readFlagValue(argv, i, '--version');
      if (parsed.error) {
        stderr.write(`Error: ${parsed.error}\n`);
        return 1;
      }
      i = parsed.nextIndex;
      const semver = parseSemver(parsed.value!);
      if (!semver) {
        stderr.write(
          `Error: Invalid --version "${parsed.value}". Expected strict SemVer (e.g. 0.2.0).\n`,
        );
        return 1;
      }
      targetVersion = semver.raw;
      continue;
    }
    if (token === '--channel' || token.startsWith('--channel=')) {
      const parsed = readFlagValue(argv, i, '--channel');
      if (parsed.error) {
        stderr.write(`Error: ${parsed.error}\n`);
        return 1;
      }
      i = parsed.nextIndex;
      const val = parsed.value!.toLowerCase();
      if (!(UPDATE_CHANNELS as readonly string[]).includes(val)) {
        stderr.write(
          `Error: Invalid --channel "${parsed.value}". Expected: ${UPDATE_CHANNELS.join(', ')}.\n`,
        );
        return 1;
      }
      channelOverride = val as UpdateChannel;
      continue;
    }
    if (token === '--set-channel' || token.startsWith('--set-channel=')) {
      const parsed = readFlagValue(argv, i, '--set-channel');
      if (parsed.error) {
        stderr.write(`Error: ${parsed.error}\n`);
        return 1;
      }
      i = parsed.nextIndex;
      const val = parsed.value!.toLowerCase();
      if (!(UPDATE_CHANNELS as readonly string[]).includes(val)) {
        stderr.write(
          `Error: Invalid --set-channel "${parsed.value}". Expected: ${UPDATE_CHANNELS.join(', ')}.\n`,
        );
        return 1;
      }
      setChannel = val as UpdateChannel;
      continue;
    }
    if (token === '--method' || token.startsWith('--method=')) {
      const parsed = readFlagValue(argv, i, '--method');
      if (parsed.error) {
        stderr.write(`Error: ${parsed.error}\n`);
        return 1;
      }
      i = parsed.nextIndex;
      const val = parsed.value!.toLowerCase();
      if (!(UPDATE_METHODS as readonly string[]).includes(val)) {
        stderr.write(
          `Error: Invalid --method "${parsed.value}". Expected: ${UPDATE_METHODS.join(', ')}.\n`,
        );
        return 1;
      }
      methodOverride = val as UpdateMethodOverride;
      continue;
    }
    if (token === '--source' || token.startsWith('--source=')) {
      const parsed = readFlagValue(argv, i, '--source');
      if (parsed.error) {
        stderr.write(`Error: ${parsed.error}\n`);
        return 1;
      }
      i = parsed.nextIndex;
      const val = parsed.value!.toLowerCase();
      if (!(UPDATE_SOURCES as readonly string[]).includes(val)) {
        stderr.write(
          `Error: Invalid --source "${parsed.value}". Expected: ${UPDATE_SOURCES.join(', ')}.\n`,
        );
        return 1;
      }
      sourceOverride = val as UpdateSourceOverride;
      continue;
    }
    if (token === '--registry' || token.startsWith('--registry=')) {
      const parsed = readFlagValue(argv, i, '--registry');
      if (parsed.error) {
        stderr.write(`Error: ${parsed.error}\n`);
        return 1;
      }
      i = parsed.nextIndex;
      const validated = validateSafeHttpUrl(parsed.value!);
      if (!validated) {
        stderr.write(
          `Error: Invalid --registry "${parsed.value}". Must be an https:// URL (or loopback http://).\n`,
        );
        return 1;
      }
      registryOverride = validated;
      continue;
    }
    if (token === '--mode' || token.startsWith('--mode=')) {
      const parsed = readFlagValue(argv, i, '--mode');
      if (parsed.error) {
        stderr.write(`Error: ${parsed.error}\n`);
        return 1;
      }
      i = parsed.nextIndex;
      const val = parsed.value!.toLowerCase();
      if (!(UPDATE_MODES as readonly string[]).includes(val)) {
        stderr.write(
          `Error: Invalid --mode "${parsed.value}". Expected: ${UPDATE_MODES.join(', ')}.\n`,
        );
        return 1;
      }
      setMode = val as UpdateMode;
      continue;
    }
    if (token === '--interval' || token.startsWith('--interval=')) {
      const parsed = readFlagValue(argv, i, '--interval');
      if (parsed.error) {
        stderr.write(`Error: ${parsed.error}\n`);
        return 1;
      }
      i = parsed.nextIndex;
      const num = parsePositiveInt(parsed.value!, '--interval');
      if (num.error || num.value === undefined || num.value < 1 || num.value > 720) {
        stderr.write(
          `Error: Invalid --interval "${parsed.value}". Expected an integer between 1 and 720 hours.\n`,
        );
        return 1;
      }
      setIntervalHours = num.value;
      continue;
    }
    if (token === '--config' || token.startsWith('--config=')) {
      const parsed = readFlagValue(argv, i, '--config');
      if (parsed.error) {
        stderr.write(`Error: ${parsed.error}\n`);
        return 1;
      }
      i = parsed.nextIndex;
      configPath = parsed.value;
      continue;
    }
    if (!token.startsWith('-')) {
      const action = token.toLowerCase();
      if (action === 'check') {
        checkOnly = true;
        continue;
      }
      if (action === 'status') {
        statusOnly = true;
        continue;
      }
      if (action === 'auto' || action === 'enable' || action === 'on') {
        setMode = 'auto';
        continue;
      }
      if (action === 'notify') {
        setMode = 'notify';
        continue;
      }
      if (action === 'off' || action === 'disable') {
        setMode = 'off';
        continue;
      }
    }
    stderr.write(`Error: Unknown update option "${token}". Run "xstatusline update --help".\n`);
    return 1;
  }

  const loaded = loadConfigSafe({ configPath, env });

  // Hidden silent background worker mode (never prints to stdout/stderr)
  if (backgroundMode) {
    try {
      await runBackgroundUpdateWorker({
        updateSettings: loaded.config.update,
        currentVersion,
        cacheDir: deps.cacheDir,
        env,
        now: deps.now,
        entryPath: deps.entryPath,
        fetchImpl: deps.fetchImpl,
        execImpl: deps.execImpl,
        useSystemProxy: deps.useSystemProxy,
      });
    } catch {
      // Background worker must always fail silently
    }
    return 0;
  }

  // Persist update configuration changes (`--mode`, `--interval`, `--set-channel`, or `auto`/`notify`/`off`)
  const wantsConfigWrite =
    setMode !== undefined || setIntervalHours !== undefined || setChannel !== undefined;
  let configUpdateMeta:
    | {
        configUpdated: boolean;
        configPath: string;
        updatePolicy: UpdateSettings;
      }
    | undefined;
  if (wantsConfigWrite) {
    if (loaded.hasError) {
      const msg =
        loaded.warnings[0] ??
        `Existing configuration at ${loaded.path} has errors. Fix it before modifying update settings.`;
      if (jsonOutput) {
        stdout.write(`${JSON.stringify({ ok: false, error: msg, path: loaded.path }, null, 2)}\n`);
      } else {
        stderr.write(`Error: ${msg}\n`);
      }
      return 1;
    }

    const currentSettings = resolveUpdateSettings(loaded.config.update);
    const nextUpdate: UpdateSettings = {
      mode: setMode ?? currentSettings.mode,
      checkIntervalHours: setIntervalHours ?? currentSettings.checkIntervalHours,
      channel: setChannel ?? currentSettings.channel,
    };
    const nextConfig = {
      ...loaded.config,
      update: nextUpdate,
    };

    const resolvedNext = resolveUpdateSettings(nextUpdate);
    if (!dryRun) {
      saveConfig(nextConfig, {
        configPath,
        env,
        backup: loaded.warnings.length > 0,
      });
    }

    configUpdateMeta = {
      configUpdated: !dryRun,
      configPath: loaded.path,
      updatePolicy: resolvedNext,
    };

    // If the user only asked to update policy (no --check / --status / --version / --force), finish here.
    const policyOnly = !checkOnly && !statusOnly && !targetVersion && !force;
    if (policyOnly) {
      if (jsonOutput) {
        stdout.write(
          `${JSON.stringify(
            {
              ok: true,
              dryRun,
              path: loaded.path,
              update: resolvedNext,
            },
            null,
            2,
          )}\n`,
        );
      } else {
        const prefix = dryRun ? '[dry-run] Would update' : 'Updated';
        stdout.write(
          `${prefix} auto-update settings in ${loaded.path}:\n` +
            `  mode:     ${formatUpdateModeLabel(resolvedNext.mode)}\n` +
            `  interval: every ${resolvedNext.checkIntervalHours}h\n` +
            `  channel:  ${resolvedNext.channel}\n`,
        );
      }
      return 0;
    }

    if (!jsonOutput) {
      const prefix = dryRun ? '[dry-run] Would update' : 'Updated';
      stdout.write(
        `${prefix} auto-update settings in ${loaded.path}:\n` +
          `  mode:     ${formatUpdateModeLabel(resolvedNext.mode)}\n` +
          `  interval: every ${resolvedNext.checkIntervalHours}h\n` +
          `  channel:  ${resolvedNext.channel}\n`,
      );
    }
  }

  const effectiveSettings = resolveUpdateSettings({
    ...loaded.config.update,
    ...(setMode ? { mode: setMode } : {}),
    ...(setIntervalHours ? { checkIntervalHours: setIntervalHours } : {}),
    ...(setChannel ? { channel: setChannel } : {}),
  });
  const activeChannel = channelOverride ?? effectiveSettings.channel;
  const registryUrl = resolveRegistryUrl(registryOverride, env);

  // Offline status inspection
  if (statusOnly) {
    const install = detectInstallMethod({ entryPath: deps.entryPath, env });
    const state = readUpdateState({ cacheDir: deps.cacheDir, env });
    const updateAvailable = state.latestVersion
      ? isNewerVersion(state.latestVersion, currentVersion)
      : false;
    const plan = planUpdateExecution(install, {
      methodOverride,
      targetVersion: targetVersion ?? state.latestVersion,
      channel: activeChannel,
      registryUrl,
    });

    if (jsonOutput) {
      stdout.write(
        `${JSON.stringify(
          {
            currentVersion,
            latestVersion: state.latestVersion,
            updateAvailable,
            policy: effectiveSettings,
            install,
            state,
            plan,
            ...(configUpdateMeta ?? {}),
          },
          null,
          2,
        )}\n`,
      );
      return 0;
    }

    const lines: string[] = [
      `xstatusline (xsl) Update Status`,
      `  Current version:  v${currentVersion}`,
      `  Install method:   ${install.method} (${install.summary})`,
      `  Auto-update mode: ${formatUpdateModeLabel(effectiveSettings.mode)}`,
      `  Check interval:   every ${effectiveSettings.checkIntervalHours}h (channel: ${activeChannel})`,
      `  Last check:       ${formatTimestamp(state.lastCheckedAt)}`,
    ];
    if (state.latestVersion) {
      lines.push(
        `  Latest cached:    v${state.latestVersion}${state.source ? ` (${state.source})` : ''} — ${
          updateAvailable ? 'update available' : 'up to date'
        }`,
      );
    }
    if (state.lastError) {
      lines.push(`  Last check error: ${state.lastError}`);
    }
    if (state.lastAutoUpdateAt && state.lastAutoUpdateStatus) {
      const detail =
        state.lastAutoUpdateStatus === 'success'
          ? `v${state.lastAutoUpdateFrom ?? '?'} -> v${state.lastAutoUpdateTo ?? '?'}`
          : (state.lastAutoUpdateError ?? state.lastAutoUpdateStatus);
      lines.push(
        `  Last auto-update: ${state.lastAutoUpdateStatus} at ${formatTimestamp(state.lastAutoUpdateAt)} (${detail})`,
      );
    }
    if (install.globalBinMismatch && install.globalBinPath) {
      lines.push(
        `  Notice:           global binary ${install.globalBinPath} differs from ${install.entryPath}`,
      );
    }
    if (plan.manualCommand) {
      lines.push(`  Update command:   ${plan.manualCommand}`);
    }
    stdout.write(`${lines.join('\n')}\n`);
    return 0;
  }

  // Live check only
  if (checkOnly) {
    const check = await checkForUpdates({
      currentVersion,
      channel: activeChannel,
      checkIntervalHours: effectiveSettings.checkIntervalHours,
      force: true,
      source: sourceOverride,
      registryUrl,
      cacheDir: deps.cacheDir,
      env,
      now: deps.now,
      isAutomatic: false,
      entryPath: deps.entryPath,
      fetchImpl: deps.fetchImpl,
      useSystemProxy: deps.useSystemProxy,
    });
    const plan = planUpdateExecution(check.install, {
      methodOverride,
      targetVersion: targetVersion ?? check.latestVersion,
      channel: activeChannel,
      registryUrl,
    });

    if (jsonOutput) {
      stdout.write(
        `${JSON.stringify(
          {
            ok: !check.error && !check.skipped,
            ...check,
            policy: effectiveSettings,
            plan,
            ...(configUpdateMeta ?? {}),
          },
          null,
          2,
        )}\n`,
      );
      return check.error || check.skipped ? 1 : 0;
    }

    if (check.skipped) {
      stderr.write(`Update check skipped: ${check.skipReason ?? 'disabled'}.\n`);
      return 1;
    }
    if (check.error) {
      stderr.write(`Failed to check for updates: ${check.error}\n`);
      return 1;
    }

    if (check.updateAvailable && check.latestVersion) {
      stdout.write(
        `Update available: v${currentVersion} -> v${check.latestVersion} (${check.source ?? 'npm'}, channel: ${activeChannel})\n`,
      );
      if (check.releaseUrl) {
        stdout.write(`  Release: ${check.releaseUrl}\n`);
      }
      if (check.notes) {
        stdout.write(`  Notes:   ${check.notes}\n`);
      }
      stdout.write(
        `  Method:  ${check.install.method} (${check.install.summary})\n` +
          `  Run:     ${plan.supported ? 'xsl update' : (plan.manualCommand ?? 'npm install -g xstatusline@latest')}\n`,
      );
    } else {
      stdout.write(
        `xstatusline v${currentVersion} is already up to date` +
          (check.latestVersion
            ? ` (latest: v${check.latestVersion} via ${check.source ?? 'npm'})`
            : '') +
          `.\n`,
      );
    }
    return 0;
  }

  // Full update (or --dry-run preview)
  const install = detectInstallMethod({ entryPath: deps.entryPath, env });

  // When running interactively in TTY without --yes / --dry-run / --json, check first & confirm.
  let confirmedTargetVersion = targetVersion;
  if (!dryRun && !assumeYes && !jsonOutput && isTTY) {
    if (!confirmedTargetVersion && methodOverride !== 'git' && install.method !== 'git-repo') {
      const check = await checkForUpdates({
        currentVersion,
        channel: activeChannel,
        force: true,
        source: sourceOverride,
        registryUrl,
        cacheDir: deps.cacheDir,
        env,
        now: deps.now,
        isAutomatic: false,
        entryPath: deps.entryPath,
        fetchImpl: deps.fetchImpl,
        useSystemProxy: deps.useSystemProxy,
      });
      if (check.skipped) {
        stderr.write(`Update check skipped: ${check.skipReason ?? 'disabled'}.\n`);
        return 1;
      }
      if (check.error && !force) {
        stderr.write(`Failed to check for updates: ${check.error}\n`);
        return 1;
      }
      confirmedTargetVersion = check.latestVersion;
      if (
        !force &&
        confirmedTargetVersion &&
        !isNewerVersion(confirmedTargetVersion, currentVersion)
      ) {
        stdout.write(
          `xstatusline v${currentVersion} is already up to date (latest: v${confirmedTargetVersion}).\n`,
        );
        return 0;
      }
    }

    const previewPlan = planUpdateExecution(install, {
      methodOverride,
      targetVersion: confirmedTargetVersion,
      channel: activeChannel,
      registryUrl,
    });
    if (!previewPlan.supported) {
      stderr.write(`${previewPlan.reason ?? 'Automatic update not supported.'}\n`);
      if (previewPlan.manualCommand) {
        stderr.write(`Manual command: ${previewPlan.manualCommand}\n`);
      }
      return 1;
    }

    stdout.write(
      `xstatusline Update Plan\n` +
        `  Current: v${currentVersion}\n` +
        `  Target:  ${previewPlan.targetVersion ? `v${previewPlan.targetVersion}` : previewPlan.targetSpec}\n` +
        `  Method:  ${previewPlan.method}\n` +
        previewPlan.steps.map((s) => `  Command: ${s.display}`).join('\n') +
        '\n',
    );
    const ok = await promptConfirm('Proceed with update? [Y/n] ', stdin, stdout);
    if (!ok) {
      stdout.write('Update cancelled.\n');
      return 0;
    }
  }

  const result = await executeUpdate({
    currentVersion,
    targetVersion: confirmedTargetVersion,
    channel: activeChannel,
    methodOverride,
    source: sourceOverride,
    registryUrl,
    force,
    dryRun,
    isAutomatic: false,
    cacheDir: deps.cacheDir,
    env,
    now: deps.now,
    entryPath: deps.entryPath,
    fetchImpl: deps.fetchImpl,
    execImpl: deps.execImpl,
    useSystemProxy: deps.useSystemProxy,
  });

  if (jsonOutput) {
    stdout.write(
      `${JSON.stringify(
        {
          ...result,
          ...(configUpdateMeta ?? {}),
        },
        null,
        2,
      )}\n`,
    );
    return result.ok ? 0 : 1;
  }

  if (dryRun) {
    stdout.write(
      `[dry-run] xstatusline update plan\n` +
        `  Current: v${result.previousVersion}\n` +
        `  Target:  ${result.plan.targetVersion ? `v${result.plan.targetVersion}` : result.plan.targetSpec}\n` +
        `  Method:  ${result.plan.method}\n`,
    );
    if (result.plan.steps.length > 0) {
      for (const step of result.plan.steps) {
        stdout.write(`  Step:    ${step.display}\n`);
      }
    } else if (result.plan.manualCommand) {
      stdout.write(`  Manual:  ${result.plan.manualCommand}\n`);
    }
    for (const w of result.warnings) {
      stdout.write(`  Warning: ${w}\n`);
    }
    if (!result.ok && result.error) {
      stderr.write(`Error: ${result.error}\n`);
      return 1;
    }
    return 0;
  }

  if (!result.ok) {
    stderr.write(`Update failed: ${result.error ?? 'Unknown error'}\n`);
    if (result.plan.manualCommand) {
      stderr.write(`Manual fallback: ${result.plan.manualCommand}\n`);
    }
    return 1;
  }

  if (!result.updated && result.skipped) {
    stdout.write(
      `xstatusline v${result.previousVersion} is already up to date` +
        (result.targetVersion ? ` (latest: v${result.targetVersion})` : '') +
        `.\n`,
    );
    return 0;
  }

  stdout.write(
    `Updated xstatusline: v${result.previousVersion} -> v${result.installedVersion ?? result.targetVersion ?? 'latest'} (via ${result.plan.method}).\n`,
  );
  stdout.write('Restart any running TUI or Codex MCP session to pick up the new binary.\n');
  for (const w of result.warnings) {
    stdout.write(`Warning: ${w}\n`);
  }
  return 0;
}
