import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse as parseTomlRaw } from 'smol-toml';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createBackupFile,
  formatUnifiedDiff,
  readJsonFile,
  updateJsonFile,
  writeFileAtomic,
} from '../src/installers/json-editor.js';
import {
  DEFAULT_CODEX_LEGACY_ITEMS,
  DEFAULT_LIVE_REFRESH_INTERVAL_SECONDS,
  XSTATUSLINE_HOOK_TAG,
  applyInstall,
  applyUninstall,
  configUsesLiveTimeWidget,
  configUsesSkillsWidget,
  deriveCodexLegacyItems,
  detectAllHarnesses,
  detectHarnessInstallStatus,
  getHarnessConfigPath,
  inspectClaudeSkillsHooks,
  inspectHostParams,
  isXStatuslineCommand,
  planInstall,
  planUninstall,
  resolveCommandSpec,
  shellQuote,
  syncClaudeWidgetHooks,
  updateHostParams,
} from '../src/installers/manager.js';
import { collectDoctorReport, formatDoctorReport } from '../src/commands/doctor-cmd.js';
import {
  formatInstallUsage,
  parseInstallArgs,
  runInstallCommand,
  runUninstallCommand,
} from '../src/commands/install-cmd.js';
import { createDefaultConfig } from '../src/config/defaults.js';
import type { StatuslineConfig, WidgetType } from '../src/config/schema.js';
import { saveConfig } from '../src/config/store.js';
import {
  deleteTomlKeys,
  deleteTomlSection,
  upsertTomlTableKeys,
} from '../src/installers/toml-editor.js';

let tempRoot = '';
let homeDir = '';
let binDir = '';

function writeFakeBinary(name: string, scriptBody: string): string {
  fs.mkdirSync(binDir, { recursive: true });
  const binPath = path.join(binDir, name);
  fs.writeFileSync(binPath, `#!/bin/sh\n${scriptBody}\n`, { mode: 0o755 });
  return binPath;
}

function listBackups(configPath: string): string[] {
  const dir = path.dirname(configPath);
  if (!fs.existsSync(dir)) return [];
  const base = path.basename(configPath);
  return fs
    .readdirSync(dir)
    .filter((entry) => entry.startsWith(`${base}.`) && entry.endsWith('.bak'))
    .map((entry) => path.join(dir, entry));
}

beforeEach(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xsl-installers-test-'));
  homeDir = path.join(tempRoot, 'home');
  binDir = path.join(tempRoot, 'bin');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
});

afterEach(() => {
  if (tempRoot && fs.existsSync(tempRoot)) {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

describe('json-editor & unified diff utilities', () => {
  it('generates clean unified diffs and returns empty string when unchanged', () => {
    expect(formatUnifiedDiff('a\nb\n', 'a\nb\n', 'file.json')).toBe('');

    const diff = formatUnifiedDiff('{\n  "a": 1\n}\n', '{\n  "a": 1,\n  "b": 2\n}\n', 'test.json');
    expect(diff).toContain('--- test.json');
    expect(diff).toContain('+++ test.json');
    expect(diff).toContain('@@ ');
    expect(diff).toContain('-"a": 1'.replace('"', '  "'));
    expect(diff).toContain('+  "b": 2');
  });

  it('creates unique timestamped .bak backups and preserves other JSON keys', () => {
    const filePath = path.join(homeDir, 'sample.json');
    const original = '{\n  "keep": true,\n  "nested": {\n    "x": 1\n  }\n}\n';
    fs.writeFileSync(filePath, original, 'utf8');

    const fixedDate = new Date(2026, 11, 1, 23, 15, 0);
    const bak1 = createBackupFile(filePath, fixedDate);
    const bak2 = createBackupFile(filePath, fixedDate);

    expect(bak1).toBe(`${filePath}.20261201-231500.bak`);
    expect(bak2).toBe(`${filePath}.20261201-231500-1.bak`);
    expect(fs.readFileSync(bak1!, 'utf8')).toBe(original);

    const updated = updateJsonFile(filePath, (draft) => {
      draft.added = 'hello';
    });
    expect(updated.changed).toBe(true);
    expect(updated.backupPath).toBeTruthy();
    expect(updated.afterContent.endsWith('\n')).toBe(true);

    const reread = readJsonFile(filePath);
    expect(reread.data).toEqual({
      keep: true,
      nested: { x: 1 },
      added: 'hello',
    });
  });

  it('throws descriptive errors on malformed or non-object JSON files', () => {
    const badJson = path.join(homeDir, 'bad.json');
    fs.writeFileSync(badJson, '{ broken json', 'utf8');
    expect(() => readJsonFile(badJson)).toThrow(/Invalid JSON/);

    const arrayJson = path.join(homeDir, 'array.json');
    fs.writeFileSync(arrayJson, '[1, 2, 3]\n', 'utf8');
    expect(() => readJsonFile(arrayJson)).toThrow(/top-level JSON object/);
  });
});

describe('toml-editor comment preservation & structural edits', () => {
  it('preserves full-line comments, inline comments, blank lines, and unrelated tables', () => {
    const initial = [
      '# Top-level user comment',
      'model = "grok-4.7" # favorite model',
      '',
      '[ui]',
      '# Theme preference',
      'theme = "dark"',
      '',
      '[ui.status_line]',
      '# Keep this user note',
      'type = "builtin" # was builtin',
      'refresh_interval = 300',
      '',
      '# Unrelated section comment',
      '[network]',
      'proxy = "http://localhost:8080" # corporate proxy',
      '',
    ].join('\n');

    const updated = upsertTomlTableKeys(initial, ['ui', 'status_line'], {
      type: 'command',
      command: 'xstatusline --harness grok',
      padding: 0,
    });

    expect(updated).toContain('# Top-level user comment');
    expect(updated).toContain('model = "grok-4.7" # favorite model');
    expect(updated).toContain('# Theme preference');
    expect(updated).toContain('# Keep this user note');
    expect(updated).toContain('type = "command" # was builtin');
    expect(updated).toContain('refresh_interval = 300');
    expect(updated).toContain('# Unrelated section comment');
    expect(updated).toContain('proxy = "http://localhost:8080" # corporate proxy');

    const parsed = parseTomlRaw(updated) as Record<string, unknown>;
    expect(parsed).toMatchObject({
      model: 'grok-4.7',
      ui: {
        theme: 'dark',
        status_line: {
          type: 'command',
          command: 'xstatusline --harness grok',
          padding: 0,
          refresh_interval: 300,
        },
      },
      network: { proxy: 'http://localhost:8080' },
    });
  });

  it('replaces multiline arrays cleanly and handles inline tables plus [tui.status_line_provider] cleanup', () => {
    const initial = [
      '# Codex user config',
      '[tui]',
      'status_line = [',
      '  "model-name",',
      '  "git-branch", # comment inside array',
      ']',
      '',
      '[tui.status_line_provider]',
      'server = "old-server"',
      'tool = "old-tool"',
      '',
      '# Keep this comment for github MCP server',
      '[mcp_servers.github]',
      'command = "npx"',
      'args = ["-y", "@modelcontextprotocol/server-github"]',
      '',
    ].join('\n');

    const updated = upsertTomlTableKeys(initial, ['tui'], {
      status_line_provider: { server: 'xstatusline', tool: 'statusline' },
    });

    expect(updated).not.toContain('[tui.status_line_provider]');
    expect(updated).toContain(
      'status_line_provider = { server = "xstatusline", tool = "statusline" }',
    );
    expect(updated).toContain('# Keep this comment for github MCP server');
    expect(updated).toContain('[mcp_servers.github]');

    // Now replace multiline `status_line` array cleanly
    const updated2 = upsertTomlTableKeys(updated, ['tui'], {
      status_line: ['model-with-reasoning', 'context-remaining'],
    });
    expect(updated2).not.toContain('# comment inside array');
    const parsed = parseTomlRaw(updated2) as Record<string, Record<string, unknown>>;
    expect(parsed.tui?.status_line).toEqual(['model-with-reasoning', 'context-remaining']);
    expect(parsed.tui?.status_line_provider).toEqual({
      server: 'xstatusline',
      tool: 'statusline',
    });
  });

  it('handles dotted-key ancestor tables without creating invalid duplicate TOML headers', () => {
    const initial = ['# Dotted features', 'features.other_flag = true', ''].join('\n');
    const updated = upsertTomlTableKeys(initial, ['features'], {
      tui_extensions_statusline: true,
    });

    const parsed = parseTomlRaw(updated) as Record<string, Record<string, unknown>>;
    expect(parsed.features).toEqual({
      other_flag: true,
      tui_extensions_statusline: true,
    });
    expect(updated).toContain('# Dotted features');
  });

  it('preserves comments belonging to the next section when deleting a table or keys', () => {
    const initial = [
      'model = "gpt-6.2-sol"',
      '',
      '[mcp_servers.xstatusline]',
      'command = "xstatusline"',
      'args = ["mcp", "--harness", "codex"]',
      '',
      '# Header comment for next server',
      '[mcp_servers.postgres]',
      'command = "pg-mcp"',
      '',
    ].join('\n');

    const afterSectionDelete = deleteTomlSection(initial, ['mcp_servers', 'xstatusline']);
    expect(afterSectionDelete).not.toContain('[mcp_servers.xstatusline]');
    expect(afterSectionDelete).toContain('# Header comment for next server');
    expect(afterSectionDelete).toContain('[mcp_servers.postgres]');
    expect(parseTomlRaw(afterSectionDelete)).toMatchObject({
      model: 'gpt-6.2-sol',
      mcp_servers: { postgres: { command: 'pg-mcp' } },
    });

    const afterKeyDelete = deleteTomlKeys(
      afterSectionDelete,
      ['mcp_servers', 'postgres'],
      ['command'],
    );
    expect(afterKeyDelete).toContain('# Header comment for next server');
    expect(afterKeyDelete).not.toContain('pg-mcp');
  });

  it('ignores fake headers inside multiline strings and # inside quoted strings', () => {
    const initial = [
      'banner = """',
      '[ui.status_line]',
      'type = "fake"',
      '"""',
      '',
      '[ui.status_line]',
      'type = "command"',
      'command = "echo # not a comment" # real inline comment',
      '',
    ].join('\n');

    const updated = upsertTomlTableKeys(initial, ['ui', 'status_line'], {
      command: 'xstatusline --harness grok',
      padding: 0,
    });

    expect(updated).toContain('type = "fake"');
    expect(updated).toContain('command = "xstatusline --harness grok" # real inline comment');
    const parsed = parseTomlRaw(updated) as Record<string, unknown>;
    expect(parsed).toMatchObject({
      banner: '[ui.status_line]\ntype = "fake"\n',
      ui: {
        status_line: {
          type: 'command',
          command: 'xstatusline --harness grok',
          padding: 0,
        },
      },
    });
  });

  it('replaces dotted subkeys inside [tui] cleanly with an inline table', () => {
    const initial = [
      '[tui]',
      'status_line_provider.server = "old"',
      'status_line_provider.tool = "legacy"',
      '',
    ].join('\n');

    const updated = upsertTomlTableKeys(initial, ['tui'], {
      status_line_provider: { server: 'xstatusline', tool: 'statusline' },
    });

    expect(updated).not.toContain('status_line_provider.server');
    const parsed = parseTomlRaw(updated) as Record<string, Record<string, unknown>>;
    expect(parsed.tui?.status_line_provider).toEqual({
      server: 'xstatusline',
      tool: 'statusline',
    });
  });
});

describe('resolveCommandSpec & ownership detection', () => {
  it('builds exact command specs for global, npx, and local modes across all 4 harnesses', () => {
    expect(resolveCommandSpec('global', 'claude')).toEqual({
      command: 'xstatusline',
      args: ['--harness', 'claude'],
      shellCommand: 'xstatusline --harness claude',
    });

    expect(resolveCommandSpec('global', 'codex')).toEqual({
      command: 'xstatusline',
      args: ['mcp', '--harness', 'codex'],
      shellCommand: 'xstatusline mcp --harness codex',
    });

    expect(resolveCommandSpec('npx', 'grok')).toEqual({
      command: 'npx',
      args: ['-y', 'xstatusline@latest', '--harness', 'grok'],
      shellCommand: 'npx -y xstatusline@latest --harness grok',
    });

    expect(resolveCommandSpec('npx', 'codex')).toEqual({
      command: 'npx',
      args: ['-y', 'xstatusline@latest', 'mcp', '--harness', 'codex'],
      shellCommand: 'npx -y xstatusline@latest mcp --harness codex',
    });

    const localDefault = resolveCommandSpec('local', 'agy');
    expect(localDefault.command).toBe(process.execPath);
    expect(path.isAbsolute(localDefault.args[0]!)).toBe(true);
    expect(localDefault.args.slice(1)).toEqual(['--harness', 'agy']);
    expect(localDefault.shellCommand).toContain('--harness agy');

    const localCustomJs = resolveCommandSpec('local', 'codex', '/tmp/my dir/cli.js');
    expect(localCustomJs.command).toBe(process.execPath);
    expect(localCustomJs.args).toEqual(['/tmp/my dir/cli.js', 'mcp', '--harness', 'codex']);
    expect(localCustomJs.shellCommand).toContain("'/tmp/my dir/cli.js'");

    const localCustomBin = resolveCommandSpec('local', 'claude', '/usr/local/bin/xsl');
    expect(localCustomBin.command).toBe('/usr/local/bin/xsl');
    expect(localCustomBin.args).toEqual(['--harness', 'claude']);
    expect(localCustomBin.shellCommand).toBe('/usr/local/bin/xsl --harness claude');

    // On POSIX, local node-script commands for agy/claude/grok prefix `exec `; win32 and codex do not
    for (const h of ['agy', 'claude', 'grok'] as const) {
      const posixLocal = resolveCommandSpec('local', h, '/tmp/my dir/cli.js', 'darwin');
      expect(posixLocal.shellCommand.startsWith('exec ')).toBe(true);
      expect(isXStatuslineCommand(posixLocal.shellCommand)).toBe(true);

      const winLocal = resolveCommandSpec('local', h, '/tmp/my dir/cli.js', 'win32');
      expect(winLocal.shellCommand.startsWith('exec ')).toBe(false);
    }
    const codexPosixLocal = resolveCommandSpec('local', 'codex', '/tmp/my dir/cli.js', 'darwin');
    expect(codexPosixLocal.shellCommand.startsWith('exec ')).toBe(false);
  });

  it('accurately distinguishes xstatusline/xsl commands from custom hooks', () => {
    expect(isXStatuslineCommand('xstatusline --harness claude')).toBe(true);
    expect(isXStatuslineCommand('xsl --harness agy')).toBe(true);
    expect(isXStatuslineCommand('npx -y xstatusline@latest --harness grok')).toBe(true);
    expect(isXStatuslineCommand('/usr/bin/node /tmp/foo/cli.js --harness claude')).toBe(true);

    expect(isXStatuslineCommand('npx -y ccstatusline@latest')).toBe(false);
    expect(isXStatuslineCommand('~/.grok/statusline.sh')).toBe(false);
    expect(isXStatuslineCommand('python3 /home/me/custom-xsl-wrapper/run.py')).toBe(false);
    expect(isXStatuslineCommand('')).toBe(false);
    expect(isXStatuslineCommand(undefined)).toBe(false);
  });

  it('recognizes every generated command form but not foreign commands that merely look similar', () => {
    for (const harness of ['claude', 'agy', 'grok', 'codex'] as const) {
      for (const mode of ['global', 'npx', 'local'] as const) {
        expect(isXStatuslineCommand(resolveCommandSpec(mode, harness).shellCommand)).toBe(true);
      }
      expect(
        isXStatuslineCommand(
          resolveCommandSpec('local', harness, '/tmp/my dir/cli.js').shellCommand,
        ),
      ).toBe(true);
    }
    expect(isXStatuslineCommand('/usr/bin/node /opt/xsl-dev/dist/cli.js --hook')).toBe(true);
    expect(
      isXStatuslineCommand('"C:\\nodejs\\node.exe" "C:\\my repo\\dist\\cli.js" --harness claude'),
    ).toBe(true);
    expect(isXStatuslineCommand('C:\\Users\\me\\AppData\\Roaming\\npm\\xstatusline.cmd')).toBe(
      true,
    );
    expect(isXStatuslineCommand('/usr/local/lib/node_modules/xstatusline/dist/cli.js')).toBe(true);
    expect(isXStatuslineCommand('pnpm dlx xstatusline@0.6.1 --harness claude')).toBe(true);

    expect(isXStatuslineCommand('ccstatusline --harness claude')).toBe(false);
    expect(isXStatuslineCommand('my-statusline --harness=codex')).toBe(false);
    expect(isXStatuslineCommand('node mycli.js --harness claude')).toBe(false);
    expect(isXStatuslineCommand('~/Projects/xstatusline-fork/run.sh')).toBe(false);
    expect(isXStatuslineCommand('~/xstatusline/scripts/statusline.sh')).toBe(false);
  });

  it('honors $GROK_HOME for Grok config ONLY when homeDir is not overridden', () => {
    const withHomeDir = getHarnessConfigPath('grok', {
      homeDir,
      env: { GROK_HOME: '/should/be/ignored' },
    });
    expect(withHomeDir).toBe(path.join(homeDir, '.grok', 'config.toml'));

    const withGrokHome = getHarnessConfigPath('grok', {
      env: { GROK_HOME: '/custom/grok-dir' },
    });
    expect(withGrokHome).toBe(path.join('/custom/grok-dir', 'config.toml'));
  });
});

describe('Claude Code installer (~/.claude/settings.json)', () => {
  it('supports dry-run zero-write, fresh install, idempotent re-install, property preservation, and uninstall', async () => {
    const configPath = getHarnessConfigPath('claude', { homeDir });

    // Dry-run on fresh homeDir writes nothing
    const planned = await planInstall('claude', { homeDir });
    expect(planned.dryRun).toBe(true);
    expect(planned.success).toBe(true);
    expect(planned.changed).toBe(true);
    expect(planned.diff).toContain('+  "statusLine"');
    expect(planned.afterContent).toContain('xstatusline --harness claude');
    expect(fs.existsSync(configPath)).toBe(false);
    expect(fs.existsSync(path.dirname(configPath))).toBe(false);

    // Seed existing settings with refreshInterval & hideVimModeIndicator & unrelated keys
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    const seedContent = `${JSON.stringify(
      {
        model: 'claude-opus-5-5',
        permissions: { allow: ['Bash(git status)'] },
        statusLine: {
          type: 'command',
          command: 'npx -y ccstatusline@latest',
          refreshInterval: 10,
          hideVimModeIndicator: true,
        },
      },
      null,
      2,
    )}\n`;
    fs.writeFileSync(configPath, seedContent, 'utf8');

    // Status should detect custom-hook
    const beforeStatus = await detectHarnessInstallStatus('claude', { homeDir, envPath: '' });
    expect(beforeStatus.state).toBe('custom-hook');
    expect(beforeStatus.currentCommand).toBe('npx -y ccstatusline@latest');

    // Apply install replaces command, warns about custom hook, preserves user options & creates .bak
    const installed = await applyInstall('claude', { homeDir });
    expect(installed.success).toBe(true);
    expect(installed.changed).toBe(true);
    expect(installed.dryRun).toBe(false);
    expect(installed.backupPath).toBeTruthy();
    expect(fs.readFileSync(installed.backupPath!, 'utf8')).toBe(seedContent);
    expect(installed.warnings?.some((w) => w.includes('ccstatusline'))).toBe(true);

    const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    expect(parsed).toEqual({
      model: 'claude-opus-5-5',
      permissions: { allow: ['Bash(git status)'] },
      statusLine: {
        type: 'command',
        command: 'xstatusline --harness claude',
        padding: 0,
        refreshInterval: 10,
        hideVimModeIndicator: true,
      },
    });

    // Status is now installed
    const afterStatus = await detectHarnessInstallStatus('claude', { homeDir, envPath: '' });
    expect(afterStatus.state).toBe('installed');

    // Idempotent re-install makes zero changes and zero additional backups
    const backupCountBefore = listBackups(configPath).length;
    const reinstall = await applyInstall('claude', { homeDir });
    expect(reinstall.success).toBe(true);
    expect(reinstall.changed).toBe(false);
    expect(reinstall.diff).toBe('');
    expect(reinstall.backupPath).toBeUndefined();
    expect(listBackups(configPath).length).toBe(backupCountBefore);

    // Plan uninstall does not modify file
    const plannedUninstall = await planUninstall('claude', { homeDir });
    expect(plannedUninstall.dryRun).toBe(true);
    expect(plannedUninstall.changed).toBe(true);
    expect(plannedUninstall.diff).toContain('-  "statusLine"');
    expect(JSON.parse(fs.readFileSync(configPath, 'utf8')).statusLine).toBeDefined();

    // Apply uninstall deletes statusLine and preserves unrelated settings
    const uninstalled = await applyUninstall('claude', { homeDir });
    expect(uninstalled.success).toBe(true);
    expect(uninstalled.changed).toBe(true);
    expect(uninstalled.backupPath).toBeTruthy();

    const afterUninstall = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    expect(afterUninstall).toEqual({
      model: 'claude-opus-5-5',
      permissions: { allow: ['Bash(git status)'] },
    });
  });

  it('refuses to uninstall a custom hook unless force is true', async () => {
    const configPath = getHarnessConfigPath('claude', { homeDir });
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(
      configPath,
      `${JSON.stringify({ statusLine: { type: 'command', command: '~/my-hook.sh' } }, null, 2)}\n`,
      'utf8',
    );

    const blocked = await applyUninstall('claude', { homeDir });
    expect(blocked.success).toBe(false);
    expect(blocked.changed).toBe(false);
    expect(blocked.warnings?.length).toBeGreaterThan(0);
    expect(JSON.parse(fs.readFileSync(configPath, 'utf8')).statusLine).toBeDefined();

    const forced = await applyUninstall('claude', { homeDir, force: true });
    expect(forced.success).toBe(true);
    expect(forced.changed).toBe(true);
    expect(JSON.parse(fs.readFileSync(configPath, 'utf8')).statusLine).toBeUndefined();
  });

  it('removes managed hooks but keeps a custom statusLine when uninstalling without force', async () => {
    const configPath = getHarnessConfigPath('claude', { homeDir });
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    const userHook = { hooks: [{ type: 'command', command: '~/my-prompt-hook.sh' }] };
    fs.writeFileSync(
      configPath,
      `${JSON.stringify(
        {
          statusLine: { type: 'command', command: 'ccstatusline --harness claude' },
          hooks: {
            UserPromptSubmit: [
              userHook,
              {
                _tag: XSTATUSLINE_HOOK_TAG,
                hooks: [{ type: 'command', command: 'xstatusline --hook' }],
              },
            ],
            PreToolUse: [
              {
                _tag: XSTATUSLINE_HOOK_TAG,
                matcher: 'Skill',
                hooks: [{ type: 'command', command: 'xstatusline --hook' }],
              },
            ],
          },
        },
        null,
        2,
      )}\n`,
      'utf8',
    );

    const planned = await planUninstall('claude', { homeDir });
    expect(planned.success).toBe(true);
    expect(planned.changed).toBe(true);
    expect(planned.diff).toContain(XSTATUSLINE_HOOK_TAG);
    expect(JSON.parse(fs.readFileSync(configPath, 'utf8')).hooks.PreToolUse).toHaveLength(1);

    const result = await applyUninstall('claude', { homeDir });
    expect(result.success).toBe(true);
    expect(result.changed).toBe(true);
    expect(result.backupPath).toBeDefined();
    expect(result.warnings?.join('\n')).toContain('--force');
    const after = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    expect(after.statusLine).toEqual({ type: 'command', command: 'ccstatusline --harness claude' });
    expect(after.hooks).toEqual({ UserPromptSubmit: [userHook] });
  });
});

describe('Antigravity CLI (agy) installer (~/.gemini/antigravity-cli/settings.json)', () => {
  it('replaces invalid boolean statusLine with object, preserves stack_with_default, and uninstalls cleanly', async () => {
    const configPath = getHarnessConfigPath('agy', { homeDir });
    fs.mkdirSync(path.dirname(configPath), { recursive: true });

    // Seed boolean statusLine (known agy pitfall)
    fs.writeFileSync(
      configPath,
      `${JSON.stringify({ theme: 'dark', statusLine: true }, null, 2)}\n`,
      'utf8',
    );

    const installed = await applyInstall('agy', { homeDir, commandMode: 'npx' });
    expect(installed.success).toBe(true);
    expect(installed.changed).toBe(true);
    expect(installed.backupPath).toBeTruthy();
    expect(installed.warnings?.some((w) => w.includes('boolean'))).toBe(true);

    let parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    expect(parsed).toEqual({
      theme: 'dark',
      statusLine: {
        type: 'command',
        command: 'npx -y xstatusline@latest --harness agy',
        padding: 0,
        enabled: true,
        stack_with_default: false,
      },
    });

    // Enable stack_with_default: true and re-install with global mode -> preserves stack_with_default
    parsed.statusLine.stack_with_default = true;
    fs.writeFileSync(configPath, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8');

    const updated = await applyInstall('agy', { homeDir, commandMode: 'global' });
    expect(updated.success).toBe(true);
    expect(updated.changed).toBe(true);

    parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    expect(parsed.statusLine).toEqual({
      type: 'command',
      command: 'xstatusline --harness agy',
      padding: 0,
      enabled: true,
      stack_with_default: true,
    });

    // Uninstall removes statusLine and keeps theme
    const uninstalled = await applyUninstall('agy', { homeDir });
    expect(uninstalled.success).toBe(true);
    expect(uninstalled.changed).toBe(true);
    expect(JSON.parse(fs.readFileSync(configPath, 'utf8'))).toEqual({ theme: 'dark' });
  });
});

describe('Grok CLI installer (~/.grok/config.toml)', () => {
  it('installs into fresh or commented config.toml, preserves comments & refresh_interval, is idempotent, and uninstalls cleanly', async () => {
    const configPath = getHarnessConfigPath('grok', { homeDir });

    // Dry-run on fresh homeDir includes refresh_interval = 300
    const dryRun = await applyInstall('grok', { homeDir, dryRun: true });
    expect(dryRun.dryRun).toBe(true);
    expect(dryRun.changed).toBe(true);
    expect(dryRun.diff).toContain('+[ui.status_line]');
    expect(dryRun.diff).toContain('+refresh_interval = 300');
    expect(fs.existsSync(configPath)).toBe(false);

    // Fresh install writes refresh_interval = 300 alongside type/command/padding
    const freshInstall = await applyInstall('grok', { homeDir });
    expect(freshInstall.success).toBe(true);
    expect(freshInstall.changed).toBe(true);
    const freshParsed = parseTomlRaw(fs.readFileSync(configPath, 'utf8')) as Record<
      string,
      unknown
    >;
    expect(freshParsed).toMatchObject({
      ui: {
        status_line: {
          type: 'command',
          command: 'xstatusline --harness grok',
          padding: 0,
          refresh_interval: 300,
        },
      },
    });

    // Seed commented config.toml with custom refresh_interval
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    const seedToml = [
      '# Grok personal config',
      'model = "grok-4.7"',
      '',
      '[ui.status_line]',
      'type = "command"',
      'command = "~/.grok/statusline.sh"',
      'refresh_interval = 120',
      '',
      '# Keep below section untouched',
      '[telemetry]',
      'enabled = false',
      '',
    ].join('\n');
    fs.writeFileSync(configPath, seedToml, 'utf8');

    const customStatus = await detectHarnessInstallStatus('grok', { homeDir, envPath: '' });
    expect(customStatus.state).toBe('custom-hook');
    expect(customStatus.currentCommand).toBe('~/.grok/statusline.sh');

    // Uninstall without force should refuse
    const blockedUninstall = await applyUninstall('grok', { homeDir });
    expect(blockedUninstall.success).toBe(false);
    expect(blockedUninstall.changed).toBe(false);

    // Install overwrites custom hook with warning, creates .bak, preserves comments & custom refresh_interval
    const installed = await applyInstall('grok', { homeDir });
    expect(installed.success).toBe(true);
    expect(installed.changed).toBe(true);
    expect(installed.backupPath).toBeTruthy();
    expect(fs.readFileSync(installed.backupPath!, 'utf8')).toBe(seedToml);
    expect(installed.warnings?.some((w) => w.includes('statusline.sh'))).toBe(true);

    const content = fs.readFileSync(configPath, 'utf8');
    expect(content).toContain('# Grok personal config');
    expect(content).toContain('# Keep below section untouched');
    expect(content).toContain('refresh_interval = 120');
    const parsed = parseTomlRaw(content) as Record<string, unknown>;
    expect(parsed).toMatchObject({
      model: 'grok-4.7',
      ui: {
        status_line: {
          type: 'command',
          command: 'xstatusline --harness grok',
          padding: 0,
          refresh_interval: 120,
        },
      },
      telemetry: { enabled: false },
    });

    // Idempotent re-install
    const reinstall = await applyInstall('grok', { homeDir });
    expect(reinstall.success).toBe(true);
    expect(reinstall.changed).toBe(false);
    expect(reinstall.backupPath).toBeUndefined();

    // Uninstall removes [ui.status_line] while keeping all comments & other tables
    const uninstalled = await applyUninstall('grok', { homeDir });
    expect(uninstalled.success).toBe(true);
    expect(uninstalled.changed).toBe(true);
    const afterUninstall = fs.readFileSync(configPath, 'utf8');
    expect(afterUninstall).toContain('# Grok personal config');
    expect(afterUninstall).toContain('# Keep below section untouched');
    expect(afterUninstall).not.toContain('[ui.status_line]');
    expect(parseTomlRaw(afterUninstall)).toEqual({
      model: 'grok-4.7',
      telemetry: { enabled: false },
    });
  });
});

describe('Codex CLI installer (~/.codex/config.toml)', () => {
  it('installs MCP mode cleanly, cleans [tui.status_line_provider], preserves other MCP servers/features/comments, and uninstalls cleanly', async () => {
    const configPath = getHarnessConfigPath('codex', { homeDir });
    fs.mkdirSync(path.dirname(configPath), { recursive: true });

    const seedToml = [
      '# Codex CLI settings',
      'model = "gpt-6.2-sol"',
      '',
      '[features]',
      'shell_snapshot = true # keep existing feature',
      '',
      '[tui]',
      'status_line_use_colors = true',
      '',
      '[tui.status_line_provider]',
      'server = "other-mcp"',
      'tool = "bar"',
      '',
      '# Keep my GitHub MCP server',
      '[mcp_servers.github]',
      'command = "npx"',
      'args = ["-y", "@modelcontextprotocol/server-github"]',
      '',
    ].join('\n');
    fs.writeFileSync(configPath, seedToml, 'utf8');

    const beforeStatus = await detectHarnessInstallStatus('codex', { homeDir, envPath: '' });
    expect(beforeStatus.state).toBe('custom-hook');
    expect(beforeStatus.mode).toBe('mcp');

    // Dry run returns exact diff and leaves file untouched
    const plan = await planInstall('codex', { homeDir });
    expect(plan.dryRun).toBe(true);
    expect(plan.changed).toBe(true);
    expect(plan.diff).toContain('+tui_extensions_statusline = true');
    expect(plan.diff).toContain('+[mcp_servers.xstatusline]');
    expect(plan.diff).toContain(
      '+status_line_provider = { server = "xstatusline", tool = "statusline" }',
    );
    expect(fs.readFileSync(configPath, 'utf8')).toBe(seedToml);

    // Apply MCP install
    const installed = await applyInstall('codex', { homeDir });
    expect(installed.success).toBe(true);
    expect(installed.changed).toBe(true);
    expect(installed.backupPath).toBeTruthy();
    expect(installed.warnings?.some((w) => w.includes('other-mcp'))).toBe(true);

    const installedRaw = fs.readFileSync(configPath, 'utf8');
    expect(installedRaw).toContain('# Codex CLI settings');
    expect(installedRaw).toContain('shell_snapshot = true # keep existing feature');
    expect(installedRaw).toContain('# Keep my GitHub MCP server');
    expect(installedRaw).not.toContain('[tui.status_line_provider]');
    expect(installedRaw).toContain(
      'status_line_provider = { server = "xstatusline", tool = "statusline" }',
    );

    const parsed = parseTomlRaw(installedRaw) as Record<string, unknown>;
    expect(parsed).toMatchObject({
      model: 'gpt-6.2-sol',
      features: {
        shell_snapshot: true,
        tui_extensions_statusline: true,
      },
      tui: {
        status_line_use_colors: true,
        status_line_provider: {
          server: 'xstatusline',
          tool: 'statusline',
        },
      },
      mcp_servers: {
        github: {
          command: 'npx',
          args: ['-y', '@modelcontextprotocol/server-github'],
        },
        xstatusline: {
          command: 'xstatusline',
          args: ['mcp', '--harness', 'codex'],
        },
      },
    });

    const afterStatus = await detectHarnessInstallStatus('codex', { homeDir, envPath: '' });
    expect(afterStatus.state).toBe('installed');
    expect(afterStatus.mode).toBe('mcp');
    expect(afterStatus.currentCommand).toBe('xstatusline mcp --harness codex');

    // Idempotent re-install
    const reinstall = await applyInstall('codex', { homeDir });
    expect(reinstall.changed).toBe(false);
    expect(reinstall.backupPath).toBeUndefined();

    // Uninstall removes only [mcp_servers.xstatusline] and resets status_line_provider = "default"
    const uninstalled = await applyUninstall('codex', { homeDir });
    expect(uninstalled.success).toBe(true);
    expect(uninstalled.changed).toBe(true);

    const afterUninstallRaw = fs.readFileSync(configPath, 'utf8');
    expect(afterUninstallRaw).toContain('# Codex CLI settings');
    expect(afterUninstallRaw).toContain('# Keep my GitHub MCP server');
    expect(afterUninstallRaw).not.toContain('[mcp_servers.xstatusline]');

    const afterParsed = parseTomlRaw(afterUninstallRaw) as Record<string, Record<string, unknown>>;
    expect(afterParsed.features).toEqual({
      shell_snapshot: true,
      tui_extensions_statusline: true,
    });
    expect(afterParsed.mcp_servers).toEqual({
      github: {
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-github'],
      },
    });
    expect(afterParsed.tui).toEqual({
      status_line_use_colors: true,
      status_line_provider: 'default',
    });
  });

  it('supports Codex legacy built-in status_line mode and switching from MCP to legacy', async () => {
    const configPath = getHarnessConfigPath('codex', { homeDir });

    const legacyInstall = await applyInstall('codex', { homeDir, codexMode: 'legacy' });
    expect(legacyInstall.success).toBe(true);
    expect(legacyInstall.changed).toBe(true);

    const parsed = parseTomlRaw(fs.readFileSync(configPath, 'utf8')) as Record<
      string,
      Record<string, unknown>
    >;
    expect(parsed.tui).toEqual({
      status_line: [...DEFAULT_CODEX_LEGACY_ITEMS],
      status_line_use_colors: true,
      status_line_provider: 'default',
    });

    const status = await detectHarnessInstallStatus('codex', { homeDir, envPath: '' });
    expect(status.state).toBe('installed');
    expect(status.mode).toBe('legacy');

    // Idempotent re-install in legacy mode
    const reinstall = await applyInstall('codex', { homeDir, codexMode: 'legacy' });
    expect(reinstall.changed).toBe(false);

    // Uninstall cleans up legacy keys
    const uninstalled = await applyUninstall('codex', { homeDir, codexMode: 'legacy' });
    expect(uninstalled.success).toBe(true);
    expect(uninstalled.changed).toBe(true);
    const afterParsed = parseTomlRaw(fs.readFileSync(configPath, 'utf8')) as Record<
      string,
      Record<string, unknown>
    >;
    expect(afterParsed.tui?.status_line).toBeUndefined();
    expect(afterParsed.tui?.status_line_use_colors).toBeUndefined();
  });

  it('handles fresh Codex MCP install, subtable uninstall, and refuses custom MCP provider uninstall without force', async () => {
    const configPath = getHarnessConfigPath('codex', { homeDir });

    // Fresh install creates file without a .bak backup
    const fresh = await applyInstall('codex', { homeDir, commandMode: 'npx' });
    expect(fresh.success).toBe(true);
    expect(fresh.changed).toBe(true);
    expect(fresh.backupPath).toBeUndefined();
    const freshParsed = parseTomlRaw(fs.readFileSync(configPath, 'utf8')) as Record<
      string,
      unknown
    >;
    expect(freshParsed).toMatchObject({
      features: { tui_extensions_statusline: true },
      mcp_servers: {
        xstatusline: {
          command: 'npx',
          args: ['-y', 'xstatusline@latest', 'mcp', '--harness', 'codex'],
        },
      },
      tui: {
        status_line_provider: { server: 'xstatusline', tool: 'statusline' },
      },
    });

    // Replace with custom provider (no xstatusline server) -> uninstall blocked unless --force
    fs.writeFileSync(
      configPath,
      [
        '[features]',
        'tui_extensions_statusline = true',
        '',
        '[tui.status_line_provider]',
        'server = "third-party"',
        'tool = "footer"',
        '',
      ].join('\n'),
      'utf8',
    );

    const blocked = await applyUninstall('codex', { homeDir });
    expect(blocked.success).toBe(false);
    expect(blocked.changed).toBe(false);
    expect(blocked.warnings?.[0]).toContain('third-party');
    expect(blocked.warnings?.[0]).toContain('Pass --force');

    const forced = await applyUninstall('codex', { homeDir, force: true });
    expect(forced.success).toBe(true);
    expect(forced.changed).toBe(true);
    const afterForce = parseTomlRaw(fs.readFileSync(configPath, 'utf8')) as Record<
      string,
      Record<string, unknown>
    >;
    expect(afterForce.tui?.status_line_provider).toBe('default');

    // User's own built-in Codex [tui] status_line items (not our preset) must NOT be labeled mode: 'legacy'
    fs.writeFileSync(
      configPath,
      ['[tui]', 'status_line = ["model-name", "git-branch"]', ''].join('\n'),
      'utf8',
    );
    const unconfiguredCodex = await detectHarnessInstallStatus('codex', { homeDir, envPath: '' });
    expect(unconfiguredCodex.state).toBe('not-detected');
    expect(unconfiguredCodex.mode).toBeUndefined();
    expect(unconfiguredCodex.details).toContain('built-in Codex status_line');
  });
});

describe('error resilience for corrupted host configs', () => {
  it('returns success: false instead of throwing when target JSON/TOML file is corrupted', async () => {
    const claudeConfig = getHarnessConfigPath('claude', { homeDir });
    fs.mkdirSync(path.dirname(claudeConfig), { recursive: true });
    fs.writeFileSync(claudeConfig, '{ invalid json', 'utf8');

    const res = await applyInstall('claude', { homeDir });
    expect(res.success).toBe(false);
    expect(res.changed).toBe(false);
    expect(res.message).toContain('Invalid JSON');

    const uninstallRes = await applyUninstall('claude', { homeDir });
    expect(uninstallRes.success).toBe(false);
    expect(uninstallRes.changed).toBe(false);
  });
});

describe('install-cmd & uninstall-cmd CLI handlers', () => {
  it('supports --dry-run, --json, --mode, --codex-mode, and uninstall via isolated --home', async () => {
    let out = '';
    let err = '';
    const io = {
      stdout: (s: string) => {
        out += s;
      },
      stderr: (s: string) => {
        err += s;
      },
      isTTY: false,
      env: { NO_COLOR: '1' },
    };

    // Dry-run install all in JSON mode writes nothing
    const dryCode = await runInstallCommand(['all', '--dry-run', '--json', '--home', homeDir], io);
    expect(dryCode).toBe(0);
    expect(err).toBe('');
    const dryJson = JSON.parse(out) as { ok: boolean; dryRun: boolean; results: unknown[] };
    expect(dryJson.ok).toBe(true);
    expect(dryJson.dryRun).toBe(true);
    expect(dryJson.results.length).toBeGreaterThan(0);
    expect(fs.existsSync(getHarnessConfigPath('claude', { homeDir }))).toBe(false);

    // Apply install for codex legacy mode with ANSI text output
    out = '';
    const installCode = await runInstallCommand(
      ['codex', '--codex-mode', 'legacy', '--home', homeDir],
      io,
    );
    expect(installCode).toBe(0);
    expect(out).toContain('Installed');
    expect(fs.existsSync(getHarnessConfigPath('codex', { homeDir }))).toBe(true);

    // Uninstall codex legacy
    out = '';
    const uninstallCode = await runUninstallCommand(
      ['codex', '--codex-mode', 'legacy', '--home', homeDir],
      io,
    );
    expect(uninstallCode).toBe(0);
    expect(out).toContain('Uninstalled');
    expect(out).toContain('Backup:');

    // Invalid flag returns exit code 1
    err = '';
    const badCode = await runInstallCommand(['claude', '--mode', 'bogus', '--home', homeDir], io);
    expect(badCode).toBe(1);
    expect(err).toContain('Invalid --mode');
  });
});

describe('detectHarnessInstallStatus & detectAllHarnesses', () => {
  it('detects fake binaries, versions, non-zero exits, missing binaries, and corrupted config errors safely', async () => {
    writeFakeBinary('claude', 'echo "2.1.334 (Claude Code)"');
    writeFakeBinary('agy', 'echo "agy version 1.5.21"');
    writeFakeBinary('grok', 'exit 1');
    // codex deliberately absent

    // Corrupt grok config to test error state
    const grokConfig = getHarnessConfigPath('grok', { homeDir });
    fs.mkdirSync(path.dirname(grokConfig), { recursive: true });
    fs.writeFileSync(grokConfig, '[ui.status_line\nbroken = !!!\n', 'utf8');

    // Install claude so it reports installed
    await applyInstall('claude', { homeDir });

    const statuses = await detectAllHarnesses({ homeDir, envPath: binDir });
    expect(statuses.map((s) => s.harnessId)).toEqual(['claude', 'agy', 'grok', 'codex', 'pi']);

    const [claude, agy, grok, codex] = statuses;

    expect(claude).toMatchObject({
      harnessId: 'claude',
      detected: true,
      version: '2.1.334',
      state: 'installed',
      protocol: 'stdin-ansi',
    });

    expect(agy).toMatchObject({
      harnessId: 'agy',
      detected: true,
      version: '1.5.21',
      state: 'not-configured',
      configExists: false,
    });

    expect(grok).toMatchObject({
      harnessId: 'grok',
      detected: true,
      version: undefined,
      state: 'error',
      configExists: true,
    });
    expect(grok!.details).toMatch(/Invalid TOML/);

    expect(codex).toMatchObject({
      harnessId: 'codex',
      detected: false,
      binaryPath: undefined,
      version: undefined,
      state: 'not-detected',
      protocol: 'mcp-ui-tree',
    });
  });

  it('handles TOML inline-table/scalar upgrades, symlink preservation, Windows shellQuote, extra statusLine keys, AGY boolean uninstall guard, and mixed Codex uninstall', async () => {
    // 1. TOML inline-table upgrade: `[ui]\nstatus_line = { type = "builtin", refresh_interval = 120 }`
    const inlineGrok = [
      '# Grok inline config',
      '[ui]',
      'theme = "dark"',
      'status_line = { type = "builtin", refresh_interval = 120 } # user inline',
      '',
    ].join('\n');
    const upgradedInline = upsertTomlTableKeys(inlineGrok, ['ui', 'status_line'], {
      type: 'command',
      command: 'xstatusline --harness grok',
      padding: 0,
      refresh_interval: 120,
    });
    expect(upgradedInline).toContain('# user inline');
    expect(parseTomlRaw(upgradedInline)).toEqual({
      ui: {
        theme: 'dark',
        status_line: {
          type: 'command',
          command: 'xstatusline --harness grok',
          padding: 0,
          refresh_interval: 120,
        },
      },
    });

    // 2. TOML scalar replacement: `[ui]\nstatus_line = "disabled"` -> valid `[ui.status_line]` table
    const scalarGrok = ['[ui]', 'theme = "dark"', 'status_line = "disabled"', ''].join('\n');
    const upgradedScalar = upsertTomlTableKeys(scalarGrok, ['ui', 'status_line'], {
      type: 'command',
      command: 'xstatusline --harness grok',
      padding: 0,
    });
    expect(parseTomlRaw(upgradedScalar)).toEqual({
      ui: {
        theme: 'dark',
        status_line: {
          type: 'command',
          command: 'xstatusline --harness grok',
          padding: 0,
        },
      },
    });

    // 3. Root inline table `mcp_servers = { github = { command = "npx" } }` upgraded cleanly
    const inlineMcp = 'mcp_servers = { github = { command = "npx" } }\n';
    const upgradedMcp = upsertTomlTableKeys(inlineMcp, ['mcp_servers', 'xstatusline'], {
      command: 'xstatusline',
      args: ['mcp', '--harness', 'codex'],
    });
    expect(parseTomlRaw(upgradedMcp)).toEqual({
      mcp_servers: {
        github: { command: 'npx' },
        xstatusline: {
          command: 'xstatusline',
          args: ['mcp', '--harness', 'codex'],
        },
      },
    });

    // 4. writeFileAtomic preserves symlinks (dotfiles managers), sets 0o600 on new files, and preserves existing modes
    const realTarget = path.join(tempRoot, 'dotfiles-settings.json');
    const symlinkPath = path.join(homeDir, 'linked-settings.json');
    fs.writeFileSync(realTarget, '{"old": true}\n', { encoding: 'utf8', mode: 0o600 });
    fs.symlinkSync(realTarget, symlinkPath);
    writeFileAtomic(symlinkPath, '{"new": true}\n');
    expect(fs.lstatSync(symlinkPath).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(realTarget, 'utf8')).toBe('{"new": true}\n');
    if (process.platform !== 'win32') {
      expect(fs.statSync(realTarget).mode & 0o777).toBe(0o600);
      const freshAtomicPath = path.join(homeDir, 'fresh-atomic.json');
      writeFileAtomic(freshAtomicPath, '{"fresh": true}\n');
      expect(fs.statSync(freshAtomicPath).mode & 0o777).toBe(0o600);
    }

    // 4b. saveConfig preserves dotfile symlinks and creates backups without replacing the symlink
    const realCfgTarget = path.join(tempRoot, 'dotfiles-xsl.json');
    const cfgSymlinkPath = path.join(homeDir, 'linked-xsl.json');
    fs.writeFileSync(realCfgTarget, JSON.stringify(createDefaultConfig()), 'utf8');
    fs.symlinkSync(realCfgTarget, cfgSymlinkPath);
    const updatedCfg = createDefaultConfig();
    updatedCfg.theme = 'nord';
    const savedLinked = saveConfig(updatedCfg, { configPath: cfgSymlinkPath, backup: true });
    expect(fs.lstatSync(cfgSymlinkPath).isSymbolicLink()).toBe(true);
    expect(savedLinked.backupPath).toBeTruthy();
    expect(JSON.parse(fs.readFileSync(realCfgTarget, 'utf8')).theme).toBe('nord');

    // 5. shellQuote supports both POSIX and Windows quoting
    expect(shellQuote("/tmp/my dir/it's.js", 'darwin')).toBe("'/tmp/my dir/it'\\''s.js'");
    expect(shellQuote('C:\\Program Files\\nodejs\\node.exe', 'win32')).toBe(
      '"C:\\Program Files\\nodejs\\node.exe"',
    );
    expect(shellQuote('xstatusline', 'win32')).toBe('xstatusline');

    // 6. Claude & AGY installers preserve unknown future statusLine keys
    const claudeCfg = getHarnessConfigPath('claude', { homeDir });
    fs.mkdirSync(path.dirname(claudeCfg), { recursive: true });
    fs.writeFileSync(
      claudeCfg,
      JSON.stringify({
        statusLine: { type: 'command', command: 'xstatusline --harness claude', futureOpt: 42 },
      }),
      'utf8',
    );
    await applyInstall('claude', { homeDir });
    expect(JSON.parse(fs.readFileSync(claudeCfg, 'utf8')).statusLine.futureOpt).toBe(42);

    // 7. AGY boolean statusLine is protected during uninstall without force
    const agyCfg = getHarnessConfigPath('agy', { homeDir });
    fs.mkdirSync(path.dirname(agyCfg), { recursive: true });
    fs.writeFileSync(agyCfg, JSON.stringify({ statusLine: true }), 'utf8');
    const blockedBool = await applyUninstall('agy', { homeDir });
    expect(blockedBool.success).toBe(false);
    expect(blockedBool.warnings?.[0]).toContain('Pass --force');
    expect(JSON.parse(fs.readFileSync(agyCfg, 'utf8')).statusLine).toBe(true);

    // 8. Codex uninstall in legacy mode cleans legacy keys even when MCP server is also present
    const codexCfg = getHarnessConfigPath('codex', { homeDir });
    await applyInstall('codex', { homeDir, codexMode: 'mcp' });
    await applyInstall('codex', { homeDir, codexMode: 'legacy' });
    const mixedUninstall = await applyUninstall('codex', { homeDir, codexMode: 'legacy' });
    expect(mixedUninstall.success).toBe(true);
    const afterMixed = parseTomlRaw(fs.readFileSync(codexCfg, 'utf8')) as Record<
      string,
      Record<string, unknown>
    >;
    expect(afterMixed.mcp_servers?.xstatusline).toBeUndefined();
    expect(afterMixed.tui?.status_line).toBeUndefined();
    expect(afterMixed.tui?.status_line_use_colors).toBeUndefined();
  });
});

function createConfigWithSkills(
  placement: 'global' | 'claude-override' | 'agy-override',
): StatuslineConfig {
  const cfg = createDefaultConfig();
  const skillsWidget = { id: 'skills-1', type: 'skills' as unknown as WidgetType };
  if (placement === 'global') {
    cfg.lines[0]!.push(skillsWidget);
  } else if (placement === 'claude-override') {
    cfg.overrides = {
      ...cfg.overrides,
      claude: {
        lines: [[{ id: 'm1', type: 'model' }, skillsWidget]],
      },
    };
  } else {
    cfg.overrides = {
      ...cfg.overrides,
      agy: {
        lines: [[{ id: 'm1', type: 'model' }, skillsWidget]],
      },
    };
  }
  return cfg;
}

describe('CLAUDE_CONFIG_DIR support', () => {
  it('honors $CLAUDE_CONFIG_DIR ONLY when homeDir is not explicitly overridden', async () => {
    const customClaudeDir = path.join(tempRoot, 'custom-claude-profile');

    const withHomeOverride = getHarnessConfigPath('claude', {
      homeDir,
      env: { CLAUDE_CONFIG_DIR: customClaudeDir },
    });
    expect(withHomeOverride).toBe(path.join(homeDir, '.claude', 'settings.json'));

    const withEnv = getHarnessConfigPath('claude', {
      env: { CLAUDE_CONFIG_DIR: customClaudeDir },
    });
    expect(withEnv).toBe(path.join(customClaudeDir, 'settings.json'));

    const withTilde = getHarnessConfigPath('claude', {
      env: { CLAUDE_CONFIG_DIR: '~/alt-claude' },
    });
    expect(withTilde).toBe(path.join(os.homedir(), 'alt-claude', 'settings.json'));

    // Full install + detect + inspectHostParams roundtrip via CLAUDE_CONFIG_DIR
    const env = { CLAUDE_CONFIG_DIR: customClaudeDir };
    const installed = await applyInstall('claude', {
      env,
      hostParams: { claudeRefreshInterval: 12, claudeHideVimModeIndicator: true },
    });
    expect(installed.success).toBe(true);
    expect(installed.configPath).toBe(path.join(customClaudeDir, 'settings.json'));
    expect(fs.existsSync(path.join(customClaudeDir, 'settings.json'))).toBe(true);

    const status = await detectHarnessInstallStatus('claude', { env, envPath: '' });
    expect(status.state).toBe('installed');
    expect(status.configPath).toBe(path.join(customClaudeDir, 'settings.json'));

    expect(inspectHostParams('claude', { env })).toEqual({
      claudeRefreshInterval: 12,
      claudeHideVimModeIndicator: true,
    });
  });
});

describe('Host parameter read/write APIs (inspectHostParams & updateHostParams)', () => {
  it('reads, validates, previews (dry-run), updates, and clears Claude statusLine parameters with backups', async () => {
    await applyInstall('claude', { homeDir });
    const configPath = getHarnessConfigPath('claude', { homeDir });

    expect(inspectHostParams('claude', { homeDir })).toEqual({});

    // Validation rejects out-of-range refreshInterval
    const invalidLow = updateHostParams('claude', { claudeRefreshInterval: 0 }, { homeDir });
    expect(invalidLow.success).toBe(false);
    expect(invalidLow.changed).toBe(false);
    const invalidHigh = updateHostParams('claude', { claudeRefreshInterval: 61 }, { homeDir });
    expect(invalidHigh.success).toBe(false);
    expect(invalidHigh.changed).toBe(false);
    const invalidFloat = updateHostParams('claude', { claudeRefreshInterval: 5.5 }, { homeDir });
    expect(invalidFloat.success).toBe(false);

    // Dry-run returns diff without mutating file
    const dryRes = updateHostParams(
      'claude',
      { claudeRefreshInterval: 15, claudeHideVimModeIndicator: true },
      { homeDir, dryRun: true },
    );
    expect(dryRes.success).toBe(true);
    expect(dryRes.dryRun).toBe(true);
    expect(dryRes.changed).toBe(true);
    expect(dryRes.diff).toContain('+"refreshInterval": 15'.replace('+"', '+    "'));
    expect(dryRes.diff).toContain('+"hideVimModeIndicator": true'.replace('+"', '+    "'));
    expect(inspectHostParams('claude', { homeDir })).toEqual({});

    // Apply sets both values and creates a .bak backup
    const applied = updateHostParams(
      'claude',
      { claudeRefreshInterval: 15, claudeHideVimModeIndicator: true },
      { homeDir },
    );
    expect(applied.success).toBe(true);
    expect(applied.changed).toBe(true);
    expect(applied.backupPath).toBeTruthy();
    expect(inspectHostParams('claude', { homeDir })).toEqual({
      claudeRefreshInterval: 15,
      claudeHideVimModeIndicator: true,
    });

    // Idempotent re-apply produces no diff and no new backup
    const backupsBefore = listBackups(configPath).length;
    const same = updateHostParams(
      'claude',
      { claudeRefreshInterval: 15, claudeHideVimModeIndicator: true },
      { homeDir },
    );
    expect(same.success).toBe(true);
    expect(same.changed).toBe(false);
    expect(same.diff).toBe('');
    expect(listBackups(configPath).length).toBe(backupsBefore);

    // Clearing refreshInterval with null removes the key while preserving command & hideVimModeIndicator
    const cleared = updateHostParams('claude', { claudeRefreshInterval: null }, { homeDir });
    expect(cleared.success).toBe(true);
    expect(cleared.changed).toBe(true);
    expect(cleared.diff).toContain('-    "refreshInterval": 15');
    expect(inspectHostParams('claude', { homeDir })).toEqual({
      claudeHideVimModeIndicator: true,
    });
    const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    expect(parsed.statusLine.command).toBe('xstatusline --harness claude');
    expect('refreshInterval' in parsed.statusLine).toBe(false);
  });

  it('reads and updates AGY stack_with_default and Grok refresh_interval while preserving TOML comments', async () => {
    // AGY
    await applyInstall('agy', { homeDir });
    expect(inspectHostParams('agy', { homeDir })).toEqual({ agyStackWithDefault: false });

    const agyDry = updateHostParams(
      'agy',
      { agyStackWithDefault: true },
      { homeDir, dryRun: true },
    );
    expect(agyDry.success).toBe(true);
    expect(agyDry.changed).toBe(true);
    expect(agyDry.diff).toContain('+    "stack_with_default": true');
    expect(inspectHostParams('agy', { homeDir })).toEqual({ agyStackWithDefault: false });

    const agyApplied = updateHostParams('agy', { agyStackWithDefault: true }, { homeDir });
    expect(agyApplied.success).toBe(true);
    expect(agyApplied.changed).toBe(true);
    expect(agyApplied.backupPath).toBeTruthy();
    expect(inspectHostParams('agy', { homeDir })).toEqual({ agyStackWithDefault: true });

    // Grok with comments preserved
    const grokConfig = getHarnessConfigPath('grok', { homeDir });
    fs.mkdirSync(path.dirname(grokConfig), { recursive: true });
    fs.writeFileSync(
      grokConfig,
      [
        '# Top Grok comment',
        '[ui.status_line]',
        '# Keep statusline note',
        'type = "command"',
        'command = "xstatusline --harness grok"',
        'padding = 0',
        'refresh_interval = 300 # poll interval',
        '',
        '[telemetry]',
        'enabled = false',
        '',
      ].join('\n'),
      'utf8',
    );

    expect(inspectHostParams('grok', { homeDir })).toEqual({ grokRefreshInterval: 300 });

    const badGrok = updateHostParams('grok', { grokRefreshInterval: 0 }, { homeDir });
    expect(badGrok.success).toBe(false);

    const grokUpdated = updateHostParams('grok', { grokRefreshInterval: 45 }, { homeDir });
    expect(grokUpdated.success).toBe(true);
    expect(grokUpdated.changed).toBe(true);
    expect(grokUpdated.backupPath).toBeTruthy();
    expect(grokUpdated.diff).toContain('+refresh_interval = 45 # poll interval');

    const grokRaw = fs.readFileSync(grokConfig, 'utf8');
    expect(grokRaw).toContain('# Top Grok comment');
    expect(grokRaw).toContain('# Keep statusline note');
    expect(grokRaw).toContain('refresh_interval = 45 # poll interval');
    expect(inspectHostParams('grok', { homeDir })).toEqual({ grokRefreshInterval: 45 });
  });

  it('applies hostParams directly during applyInstall for Claude, AGY, and Grok', async () => {
    const claudeRes = await applyInstall('claude', {
      homeDir,
      hostParams: { claudeRefreshInterval: 20, claudeHideVimModeIndicator: true },
    });
    expect(claudeRes.success).toBe(true);
    expect(inspectHostParams('claude', { homeDir })).toEqual({
      claudeRefreshInterval: 20,
      claudeHideVimModeIndicator: true,
    });

    const agyRes = await applyInstall('agy', {
      homeDir,
      hostParams: { agyStackWithDefault: true },
    });
    expect(agyRes.success).toBe(true);
    expect(inspectHostParams('agy', { homeDir })).toEqual({ agyStackWithDefault: true });

    const grokRes = await applyInstall('grok', {
      homeDir,
      hostParams: { grokRefreshInterval: 90 },
    });
    expect(grokRes.success).toBe(true);
    expect(inspectHostParams('grok', { homeDir })).toEqual({ grokRefreshInterval: 90 });
  });
});

describe('Controlled Claude skills hook sync & uninstall cleanup', () => {
  it('detects skills widget in global lines or overrides.claude.lines (ignoring other harnesses)', () => {
    expect(configUsesSkillsWidget(createDefaultConfig())).toBe(false);
    expect(configUsesSkillsWidget(createConfigWithSkills('global'))).toBe(true);
    expect(configUsesSkillsWidget(createConfigWithSkills('claude-override'))).toBe(true);
    expect(configUsesSkillsWidget(createConfigWithSkills('agy-override'))).toBe(false);
  });

  it('adds, preserves third-party hooks, stays idempotent, removes cleanly on config change, and cleans up on uninstall', async () => {
    const claudeCfgPath = getHarnessConfigPath('claude', { homeDir });
    const skillsConfig = createConfigWithSkills('global');
    const plainConfig = createDefaultConfig();

    // Seed Claude settings with xstatusline + existing user hooks (including a third-party Skill matcher!)
    fs.mkdirSync(path.dirname(claudeCfgPath), { recursive: true });
    const thirdPartyPreTool = {
      matcher: 'Skill',
      hooks: [{ type: 'command', command: '/usr/local/bin/user-skill-audit.sh' }],
    };
    const thirdPartyPrompt = {
      hooks: [{ type: 'command', command: 'echo prompt >> /tmp/log' }],
    };
    const thirdPartyPostTool = {
      matcher: 'Bash',
      hooks: [{ type: 'command', command: 'echo bash-done' }],
    };
    fs.writeFileSync(
      claudeCfgPath,
      `${JSON.stringify(
        {
          statusLine: {
            type: 'command',
            command: 'npx -y xstatusline@latest --harness claude',
            padding: 0,
          },
          hooks: {
            PreToolUse: [thirdPartyPreTool],
            UserPromptSubmit: [thirdPartyPrompt],
            PostToolUse: [thirdPartyPostTool],
          },
        },
        null,
        2,
      )}\n`,
      'utf8',
    );

    expect(inspectClaudeSkillsHooks({ homeDir })).toMatchObject({
      statusLineManaged: true,
      preToolUseInstalled: false,
      userPromptSubmitInstalled: false,
      installed: false,
    });

    // Dry-run does not modify disk
    const drySync = syncClaudeWidgetHooks(skillsConfig, { homeDir, dryRun: true });
    expect(drySync.success).toBe(true);
    expect(drySync.changed).toBe(true);
    expect(drySync.diff).toContain(XSTATUSLINE_HOOK_TAG);
    expect(inspectClaudeSkillsHooks({ homeDir }).installed).toBe(false);

    // Apply sync adds managed hooks with derived baseCmd --hook and preserves all third-party hooks
    const synced = syncClaudeWidgetHooks(skillsConfig, { homeDir });
    expect(synced.success).toBe(true);
    expect(synced.changed).toBe(true);
    expect(synced.backupPath).toBeTruthy();

    const afterSync = JSON.parse(fs.readFileSync(claudeCfgPath, 'utf8'));
    expect(afterSync.hooks.PreToolUse).toEqual([
      thirdPartyPreTool,
      {
        _tag: XSTATUSLINE_HOOK_TAG,
        matcher: 'Skill',
        hooks: [{ type: 'command', command: 'npx -y xstatusline@latest --hook' }],
      },
    ]);
    expect(afterSync.hooks.UserPromptSubmit).toEqual([
      thirdPartyPrompt,
      {
        _tag: XSTATUSLINE_HOOK_TAG,
        hooks: [{ type: 'command', command: 'npx -y xstatusline@latest --hook' }],
      },
    ]);
    expect(afterSync.hooks.PostToolUse).toEqual([thirdPartyPostTool]);

    expect(inspectClaudeSkillsHooks({ homeDir })).toMatchObject({
      statusLineManaged: true,
      preToolUseInstalled: true,
      userPromptSubmitInstalled: true,
      installed: true,
      hookCommand: 'npx -y xstatusline@latest --hook',
    });

    // Idempotent second sync makes zero changes and zero new backups
    const backupsBefore = listBackups(claudeCfgPath).length;
    const resynced = syncClaudeWidgetHooks(skillsConfig, { homeDir });
    expect(resynced.success).toBe(true);
    expect(resynced.changed).toBe(false);
    expect(resynced.diff).toBe('');
    expect(listBackups(claudeCfgPath).length).toBe(backupsBefore);

    // Removing skills from config strips ONLY xstatusline-managed hooks, preserving all user hooks
    const removed = syncClaudeWidgetHooks(plainConfig, { homeDir });
    expect(removed.success).toBe(true);
    expect(removed.changed).toBe(true);
    const afterRemove = JSON.parse(fs.readFileSync(claudeCfgPath, 'utf8'));
    expect(afterRemove.hooks).toEqual({
      PreToolUse: [thirdPartyPreTool],
      UserPromptSubmit: [thirdPartyPrompt],
      PostToolUse: [thirdPartyPostTool],
    });

    // Re-add managed hooks + a legacy untagged xstatusline --hook entry, then uninstall Claude
    syncClaudeWidgetHooks(skillsConfig, { homeDir });
    const withLegacy = JSON.parse(fs.readFileSync(claudeCfgPath, 'utf8'));
    withLegacy.hooks.PreToolUse.push({
      matcher: 'Skill',
      hooks: [{ type: 'command', command: 'xstatusline --hook' }],
    });
    fs.writeFileSync(claudeCfgPath, `${JSON.stringify(withLegacy, null, 2)}\n`, 'utf8');

    const uninstalled = await applyUninstall('claude', { homeDir });
    expect(uninstalled.success).toBe(true);
    expect(uninstalled.changed).toBe(true);

    const afterUninstall = JSON.parse(fs.readFileSync(claudeCfgPath, 'utf8'));
    expect(afterUninstall.statusLine).toBeUndefined();
    expect(afterUninstall.hooks).toEqual({
      PreToolUse: [thirdPartyPreTool],
      UserPromptSubmit: [thirdPartyPrompt],
      PostToolUse: [thirdPartyPostTool],
    });
  });

  it('refuses to add hooks when Claude statusLine points to a custom non-xstatusline command', () => {
    const claudeCfgPath = getHarnessConfigPath('claude', { homeDir });
    fs.mkdirSync(path.dirname(claudeCfgPath), { recursive: true });
    const customSettings = {
      statusLine: { type: 'command', command: 'npx -y ccstatusline@latest' },
      hooks: {
        PreToolUse: [
          { matcher: 'Skill', hooks: [{ type: 'command', command: 'ccstatusline --hook' }] },
        ],
      },
    };
    const originalRaw = `${JSON.stringify(customSettings, null, 2)}\n`;
    fs.writeFileSync(claudeCfgPath, originalRaw, 'utf8');

    const result = syncClaudeWidgetHooks(createConfigWithSkills('global'), { homeDir });
    expect(result.success).toBe(true);
    expect(result.changed).toBe(false);
    expect(result.warnings?.length).toBeGreaterThan(0);
    expect(result.warnings?.[0]).toContain('ccstatusline');
    expect(fs.readFileSync(claudeCfgPath, 'utf8')).toBe(originalRaw);
  });

  it('cleans up empty hooks object completely during uninstall when no third-party hooks exist', async () => {
    const claudeCfgPath = getHarnessConfigPath('claude', { homeDir });
    const skillsConfig = createConfigWithSkills('claude-override');

    const installed = await applyInstall('claude', { homeDir, config: skillsConfig });
    expect(installed.success).toBe(true);
    expect(inspectClaudeSkillsHooks({ homeDir }).installed).toBe(true);

    const uninstalled = await applyUninstall('claude', { homeDir });
    expect(uninstalled.success).toBe(true);
    const afterUninstall = JSON.parse(fs.readFileSync(claudeCfgPath, 'utf8'));
    expect(afterUninstall).toEqual({});
  });
});

describe('Codex legacy auto-mapping (deriveCodexLegacyItems)', () => {
  it('maps active Codex widgets in order with deduplication and falls back when empty', async () => {
    expect(deriveCodexLegacyItems(undefined)).toEqual([...DEFAULT_CODEX_LEGACY_ITEMS]);

    // Config with only non-mappable widgets falls back to defaults
    const unmappedCfg = createDefaultConfig();
    unmappedCfg.overrides = {
      codex: {
        lines: [
          [
            { id: '1', type: 'harness' },
            { id: '2', type: 'session-cost' },
          ],
        ],
      },
    };
    expect(deriveCodexLegacyItems(unmappedCfg)).toEqual([...DEFAULT_CODEX_LEGACY_ITEMS]);

    // Full mapping + showReasoning: false -> 'model' + deduplication in order
    const richCfg = createDefaultConfig();
    richCfg.overrides = {
      codex: {
        lines: [
          [
            { id: '1', type: 'model', showReasoning: false },
            { id: '2', type: 'context-percentage' },
            { id: '3', type: 'context-window' },
            { id: '4', type: 'context-length' },
            { id: '5', type: 'tokens-input' },
            { id: '6', type: 'tokens-output' },
            { id: '7', type: 'rate-limit-5h' },
            { id: '8', type: 'rate-limit-weekly' },
            { id: '9', type: 'cwd' },
            { id: '10', type: 'git-root-dir' },
            { id: '11', type: 'git-branch' },
            { id: '12', type: 'fast-mode' },
            { id: '13', type: 'version' },
            // Duplicate widgets should be deduplicated
            { id: '14', type: 'git-branch' },
            { id: '15', type: 'model', showReasoning: false },
          ],
        ],
      },
    };

    const derived = deriveCodexLegacyItems(richCfg);
    expect(derived).toEqual([
      'model',
      'context-remaining',
      'context-window-size',
      'used-tokens',
      'total-input-tokens',
      'total-output-tokens',
      'five-hour-limit',
      'weekly-limit',
      'current-dir',
      'project-root',
      'git-branch',
      'fast-mode',
      'codex-version',
    ]);

    // applyInstall('codex', { codexMode: 'legacy', config }) writes derived items and is detected as legacy
    const installed = await applyInstall('codex', {
      homeDir,
      codexMode: 'legacy',
      config: richCfg,
    });
    expect(installed.success).toBe(true);
    const codexCfg = getHarnessConfigPath('codex', { homeDir });
    const parsed = parseTomlRaw(fs.readFileSync(codexCfg, 'utf8')) as Record<
      string,
      Record<string, unknown>
    >;
    expect(parsed.tui?.status_line).toEqual(derived);

    const status = await detectHarnessInstallStatus('codex', { homeDir, envPath: '' });
    expect(status.state).toBe('installed');
    expect(status.mode).toBe('legacy');
  });
});

describe('install-cmd Phase 4 flags', () => {
  it('parses and applies --refresh-interval, --[no-]hide-vim-indicator, --[no-]stack-with-default, --sync-hooks, and --config', async () => {
    const usage = formatInstallUsage('install');
    expect(usage).toContain('--refresh-interval');
    expect(usage).toContain('--[no-]hide-vim-indicator');
    expect(usage).toContain('--[no-]stack-with-default');
    expect(usage).toContain('--sync-hooks');
    expect(usage).toContain('--config');

    expect(parseInstallArgs(['claude', '--refresh-interval', '61']).error).toMatch(
      /between 1 and 60/,
    );
    expect(parseInstallArgs(['grok', '--refresh-interval', 'off']).error).toMatch(
      /positive integer/,
    );

    let out = '';
    let err = '';
    const io = {
      stdout: (s: string) => {
        out += s;
      },
      stderr: (s: string) => {
        err += s;
      },
      isTTY: false,
      env: { NO_COLOR: '1' },
    };

    // Claude with --refresh-interval 10 --hide-vim-indicator
    expect(
      await runInstallCommand(
        ['claude', '--refresh-interval', '10', '--hide-vim-indicator', '--home', homeDir],
        io,
      ),
    ).toBe(0);
    expect(err).toBe('');
    expect(inspectHostParams('claude', { homeDir })).toEqual({
      claudeRefreshInterval: 10,
      claudeHideVimModeIndicator: true,
    });

    // Claude clear refresh interval with --refresh-interval off --no-hide-vim-indicator
    expect(
      await runInstallCommand(
        ['claude', '--refresh-interval', 'off', '--no-hide-vim-indicator', '--home', homeDir],
        io,
      ),
    ).toBe(0);
    expect(inspectHostParams('claude', { homeDir })).toEqual({
      claudeHideVimModeIndicator: false,
    });

    // AGY --stack-with-default and --no-stack-with-default
    expect(await runInstallCommand(['agy', '--stack-with-default', '--home', homeDir], io)).toBe(0);
    expect(inspectHostParams('agy', { homeDir })).toEqual({ agyStackWithDefault: true });

    expect(await runInstallCommand(['agy', '--no-stack-with-default', '--home', homeDir], io)).toBe(
      0,
    );
    expect(inspectHostParams('agy', { homeDir })).toEqual({ agyStackWithDefault: false });

    // Grok --refresh-interval 180
    expect(
      await runInstallCommand(['grok', '--refresh-interval', '180', '--home', homeDir], io),
    ).toBe(0);
    expect(inspectHostParams('grok', { homeDir })).toEqual({ grokRefreshInterval: 180 });

    // Codex legacy with --config <customFile>
    const customConfigPath = path.join(tempRoot, 'custom-xsl-config.json');
    const customCfg = createDefaultConfig();
    customCfg.overrides = {
      codex: {
        lines: [
          [
            { id: '1', type: 'model', showReasoning: true },
            { id: '2', type: 'cwd' },
            { id: '3', type: 'git-branch' },
            { id: '4', type: 'version' },
          ],
        ],
      },
    };
    saveConfig(customCfg, { configPath: customConfigPath });

    expect(
      await runInstallCommand(
        ['codex', '--codex-mode', 'legacy', '--config', customConfigPath, '--home', homeDir],
        io,
      ),
    ).toBe(0);
    const codexParsed = parseTomlRaw(
      fs.readFileSync(getHarnessConfigPath('codex', { homeDir }), 'utf8'),
    ) as Record<string, Record<string, unknown>>;
    expect(codexParsed.tui?.status_line).toEqual([
      'model-with-reasoning',
      'current-dir',
      'git-branch',
      'codex-version',
    ]);

    // Standalone --sync-hooks removes stale managed hooks when config has no skills widget
    syncClaudeWidgetHooks(createConfigWithSkills('global'), { homeDir });
    expect(inspectClaudeSkillsHooks({ homeDir }).installed).toBe(true);
    out = '';
    expect(
      await runInstallCommand(
        ['--sync-hooks', '--config', customConfigPath, '--home', homeDir],
        io,
      ),
    ).toBe(0);
    expect(out).toContain('Uninstalled');
    expect(inspectClaudeSkillsHooks({ homeDir }).installed).toBe(false);
  });
});

describe('doctor Phase 4 diagnostics', () => {
  it('reports CLAUDE_CONFIG_DIR, Claude skills hook sync status, jj binary check, and explicit configError', async () => {
    // 1. CLAUDE_CONFIG_DIR active + corrupted settings.json configError
    const customClaudeDir = path.join(tempRoot, 'doctor-claude-dir');
    const corruptConfigPath = path.join(tempRoot, 'corrupt-settings.json');
    fs.writeFileSync(corruptConfigPath, '{ "theme": "broken",', 'utf8');

    const jjRepoDir = path.join(tempRoot, 'sample-jj-repo');
    const jjNestedDir = path.join(jjRepoDir, 'packages', 'app');
    fs.mkdirSync(path.join(jjRepoDir, '.jj'), { recursive: true });
    fs.mkdirSync(jjNestedDir, { recursive: true });

    const errorReport = await collectDoctorReport({
      env: { CLAUDE_CONFIG_DIR: customClaudeDir, NO_COLOR: '1' },
      envPath: '',
      cwd: jjNestedDir,
      configPath: corruptConfigPath,
      benchmarkIterations: 1,
    });

    expect(errorReport.claudeConfigDir).toBe(customClaudeDir);
    expect(errorReport.config.hasError).toBe(true);
    expect(errorReport.config.configError).toMatch(/Invalid JSON/);
    expect(errorReport.jj).toMatchObject({
      inJjRepo: true,
      repoRoot: path.resolve(jjRepoDir),
      binaryDetected: false,
    });
    expect(errorReport.jj.warning).toContain('"jj" CLI binary was not found');

    const errorFormatted = formatDoctorReport(errorReport, false);
    expect(errorFormatted).toContain(customClaudeDir);
    expect(errorFormatted).toContain('CLAUDE_CONFIG_DIR');
    expect(errorFormatted).toContain('Config error:');
    expect(errorFormatted).toContain('jj binary not found');

    // 2. Inside a .jj repo WITH jj binary in PATH + skills widget configured but hooks unsynced vs synced
    writeFakeBinary('jj', 'echo "jj 0.28.0"');
    const skillsConfig = createConfigWithSkills('global');
    await applyInstall('claude', { homeDir });

    const unsyncedReport = await collectDoctorReport({
      homeDir,
      envPath: binDir,
      cwd: jjNestedDir,
      config: skillsConfig,
      benchmarkIterations: 1,
    });
    expect(unsyncedReport.jj.inJjRepo).toBe(true);
    expect(unsyncedReport.jj.binaryDetected).toBe(true);
    expect(unsyncedReport.jj.binaryPath).toBe(path.join(binDir, 'jj'));
    expect(unsyncedReport.jj.warning).toBeUndefined();
    expect(unsyncedReport.claudeSkillsHooks).toMatchObject({
      usesSkillsWidget: true,
      statusLineManaged: true,
      installed: false,
      synced: false,
    });
    expect(unsyncedReport.claudeSkillsHooks.warning).toContain('--sync-hooks');

    const unsyncedFormatted = formatDoctorReport(unsyncedReport, false);
    expect(unsyncedFormatted).toContain('jj found');
    expect(unsyncedFormatted).toContain('Skills hooks (Claude): ❗ out of sync');

    // Sync hooks and re-check doctor -> synced!
    syncClaudeWidgetHooks(skillsConfig, { homeDir });
    const syncedReport = await collectDoctorReport({
      homeDir,
      envPath: binDir,
      cwd: jjNestedDir,
      config: skillsConfig,
      benchmarkIterations: 1,
    });
    expect(syncedReport.claudeSkillsHooks).toMatchObject({
      usesSkillsWidget: true,
      installed: true,
      synced: true,
    });
    expect(syncedReport.claudeSkillsHooks.warning).toBeUndefined();
    expect(formatDoctorReport(syncedReport, false)).toContain('Skills hooks (Claude): ✅ synced');
  });
});

describe('Live time/quota widget detection & auto refreshInterval installation', () => {
  it('detects live widgets accurately across Claude and Grok including model-quota default, spend-limit, last-cache-miss, and Grok usage widgets', () => {
    const makeCfg = (widgets: StatuslineConfig['lines'][number]): StatuslineConfig => {
      const cfg = createDefaultConfig();
      cfg.lines = [widgets];
      cfg.overrides = {};
      return cfg;
    };

    // Static-only layout returns false on both harnesses
    const staticCfg = makeCfg([
      { id: '1', type: 'model' },
      { id: '2', type: 'cwd' },
    ]);
    expect(configUsesLiveTimeWidget(staticCfg, 'claude')).toBe(false);
    expect(configUsesLiveTimeWidget(staticCfg, 'grok')).toBe(false);

    // model-quota defaults to showReset: true
    expect(configUsesLiveTimeWidget(makeCfg([{ id: '1', type: 'model-quota' }]), 'claude')).toBe(
      true,
    );
    expect(
      configUsesLiveTimeWidget(
        makeCfg([{ id: '1', type: 'model-quota', showReset: false }]),
        'claude',
      ),
    ).toBe(false);

    // spend-limit requires showReset: true on Claude, always true on Grok
    expect(configUsesLiveTimeWidget(makeCfg([{ id: '1', type: 'spend-limit' }]), 'claude')).toBe(
      false,
    );
    expect(
      configUsesLiveTimeWidget(
        makeCfg([{ id: '1', type: 'spend-limit', showReset: true }]),
        'claude',
      ),
    ).toBe(true);
    expect(
      configUsesLiveTimeWidget(
        makeCfg([{ id: '1', type: 'spend-limit', showReset: false }]),
        'grok',
      ),
    ).toBe(true);

    // last-cache-miss renders live ticking relative age
    expect(
      configUsesLiveTimeWidget(makeCfg([{ id: '1', type: 'last-cache-miss' }]), 'claude'),
    ).toBe(true);

    // Grok usage-backed widgets require refresh_interval even when showReset is false
    expect(
      configUsesLiveTimeWidget(
        makeCfg([{ id: '1', type: 'rate-limit-weekly', showReset: false }]),
        'grok',
      ),
    ).toBe(true);
    expect(
      configUsesLiveTimeWidget(
        makeCfg([{ id: '1', type: 'rate-limit-weekly', showReset: false }]),
        'claude',
      ),
    ).toBe(false);
    expect(configUsesLiveTimeWidget(makeCfg([{ id: '1', type: 'account' }]), 'grok')).toBe(true);
    expect(configUsesLiveTimeWidget(makeCfg([{ id: '1', type: 'account' }]), 'claude')).toBe(false);
  });

  it('auto-sets refreshInterval=5 on Claude when unset and auto-upgrades legacy 300->5 on Grok while preserving custom intervals & explicit overrides', async () => {
    const liveCfg = createDefaultConfig();
    liveCfg.lines = [
      [
        { id: '1', type: 'session-clock' },
        { id: '2', type: 'rate-limit-weekly' },
      ],
    ];
    liveCfg.overrides = {};

    // 1. Claude: unset refreshInterval auto-sets to 5 when live widgets are active
    const claudePath = getHarnessConfigPath('claude', { homeDir });
    await applyInstall('claude', { homeDir, config: liveCfg });
    const claudeParsed = JSON.parse(fs.readFileSync(claudePath, 'utf8')) as {
      statusLine?: { refreshInterval?: number };
    };
    expect(claudeParsed.statusLine?.refreshInterval).toBe(DEFAULT_LIVE_REFRESH_INTERVAL_SECONDS);

    // Re-install preserves existing custom Claude refreshInterval (e.g. 15)
    await applyInstall('claude', {
      homeDir,
      config: liveCfg,
      hostParams: { claudeRefreshInterval: 15 },
    });
    await applyInstall('claude', { homeDir, config: liveCfg });
    const claudePreserved = JSON.parse(fs.readFileSync(claudePath, 'utf8')) as {
      statusLine?: { refreshInterval?: number };
    };
    expect(claudePreserved.statusLine?.refreshInterval).toBe(15);

    // 2. Grok: fresh install with live config sets refresh_interval = 5
    const grokPath = getHarnessConfigPath('grok', { homeDir });
    await applyInstall('grok', { homeDir, config: liveCfg });
    expect(inspectHostParams('grok', { homeDir })).toEqual({
      grokRefreshInterval: DEFAULT_LIVE_REFRESH_INTERVAL_SECONDS,
    });

    // 3. Grok: legacy default refresh_interval = 300 auto-upgrades to 5 when live widgets are active
    fs.writeFileSync(
      grokPath,
      [
        '[ui.status_line]',
        'type = "command"',
        'command = "xstatusline --harness grok"',
        'padding = 0',
        'refresh_interval = 300',
        '',
      ].join('\n'),
      'utf8',
    );
    await applyInstall('grok', { homeDir, config: liveCfg });
    expect(inspectHostParams('grok', { homeDir })).toEqual({
      grokRefreshInterval: DEFAULT_LIVE_REFRESH_INTERVAL_SECONDS,
    });

    // 4. Grok: non-300 custom user interval (e.g. 60) is preserved
    await applyInstall('grok', {
      homeDir,
      config: liveCfg,
      hostParams: { grokRefreshInterval: 60 },
    });
    await applyInstall('grok', { homeDir, config: liveCfg });
    expect(inspectHostParams('grok', { homeDir })).toEqual({ grokRefreshInterval: 60 });

    // 5. Grok: explicit --refresh-interval 300 override is respected even with live widgets
    await applyInstall('grok', {
      homeDir,
      config: liveCfg,
      hostParams: { grokRefreshInterval: 300 },
    });
    expect(inspectHostParams('grok', { homeDir })).toEqual({ grokRefreshInterval: 300 });
  });
});
