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
  applyInstall,
  applyUninstall,
  detectAllHarnesses,
  detectHarnessInstallStatus,
  getHarnessConfigPath,
  isXStatuslineCommand,
  planInstall,
  planUninstall,
  resolveCommandSpec,
  shellQuote,
} from '../src/installers/manager.js';
import { runInstallCommand, runUninstallCommand } from '../src/commands/install-cmd.js';
import { createDefaultConfig } from '../src/config/defaults.js';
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
    expect(statuses.map((s) => s.harnessId)).toEqual(['claude', 'agy', 'grok', 'codex']);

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
