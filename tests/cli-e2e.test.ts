import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PassThrough } from 'node:stream';
import { runCli } from '../src/cli.js';
import { redactPayload } from '../src/commands/capture-cmd.js';
import {
  detectEnvColorLevel,
  parseColorLevelArg,
  parseHarnessId,
  parsePrimaryHarnessId,
  shouldUseColor,
} from '../src/commands/cli-utils.js';
import { collectDoctorReport, formatDoctorReport } from '../src/commands/doctor-cmd.js';
import { runPreviewCommand } from '../src/commands/preview-cmd.js';
import { runRenderCommand } from '../src/commands/render-cmd.js';
import { createDefaultConfig } from '../src/config/defaults.js';
import { saveConfig } from '../src/config/store.js';
import { getClaudeSkillsFilePath } from '../src/enrichers/claude-hooks.js';
import { stripAnsiCodes } from '../src/render/width.js';

const execFileAsync = promisify(execFile);

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST_CLI = path.join(ROOT_DIR, 'dist', 'cli.js');
const FIXTURES_DIR = path.join(ROOT_DIR, 'tests', 'fixtures');

let tempDir = '';

function isolatedEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    XSTATUSLINE_CONFIG: path.join(tempDir, 'nonexistent-settings.json'),
    ...extra,
  };
}

function runCliWithStdin(
  args: string[],
  stdinText: string,
  env: NodeJS.ProcessEnv = isolatedEnv(),
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [DIST_CLI, ...args], {
      cwd: ROOT_DIR,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({ code, stdout, stderr });
    });
    child.stdin.end(stdinText);
  });
}

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xsl-cli-e2e-'));
});

afterEach(() => {
  if (tempDir && fs.existsSync(tempDir)) {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

describe('CLI E2E (dist/cli.js)', () => {
  it('ensures dist/cli.js preserves shebang and its static import graph has ZERO react/ink imports', () => {
    expect(fs.existsSync(DIST_CLI)).toBe(true);
    const content = fs.readFileSync(DIST_CLI, 'utf8');

    expect(content.startsWith('#!/usr/bin/env node')).toBe(true);

    // Recursively walk static ESM imports from dist/cli.js (excluding dynamic import()).
    const visited = new Set<string>();
    const queue = [DIST_CLI];
    const staticImportRegex =
      /(?:^|\n)\s*import\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]|require\s*\(\s*['"]([^'"]+)['"]\s*\)/g;

    while (queue.length > 0) {
      const file = queue.pop()!;
      if (visited.has(file)) continue;
      visited.add(file);
      const src = fs.readFileSync(file, 'utf8');

      for (const match of src.matchAll(staticImportRegex)) {
        const spec = match[1] ?? match[2] ?? '';
        expect(spec).not.toMatch(/^(?:react|ink)(?:\/|$)/);
        if (spec.startsWith('.')) {
          const resolved = path.resolve(path.dirname(file), spec);
          if (fs.existsSync(resolved)) {
            queue.push(resolved);
          }
        }
      }
    }
  });

  it('prints help and version via --help and --version', async () => {
    const help = await execFileAsync(process.execPath, [DIST_CLI, '--help'], {
      env: isolatedEnv(),
    });
    expect(help.stdout).toContain('xstatusline (xsl)');
    expect(help.stdout).toContain('install');
    expect(help.stdout).toContain('preview');
    expect(help.stdout).toContain('doctor');
    expect(help.stdout).toContain('export');
    expect(help.stdout).toContain('import');
    expect(help.stdout).toContain('mcp');

    const version = await execFileAsync(process.execPath, [DIST_CLI, '--version'], {
      env: isolatedEnv(),
    });
    expect(version.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);
  });

  it('renders Claude, AGY, and Grok fixture payloads over stdin both explicitly and via auto-detection', async () => {
    const claudePayload = fs.readFileSync(path.join(FIXTURES_DIR, 'claude-payload.json'), 'utf8');
    const agyPayload = fs.readFileSync(path.join(FIXTURES_DIR, 'agy-payload.json'), 'utf8');
    const grokPayload = fs.readFileSync(path.join(FIXTURES_DIR, 'grok-payload.json'), 'utf8');

    // Explicit --harness claude (width 140 => 100 effective cols under default full-minus-40)
    const claudeExplicit = await runCliWithStdin(
      ['--harness', 'claude', '--width', '140', '--no-enrich'],
      claudePayload,
    );
    expect(claudeExplicit.code).toBe(0);
    const claudeText = stripAnsiCodes(claudeExplicit.stdout);
    expect(claudeText).toContain('CLAUDE');
    expect(claudeText).toContain('Claude Opus 5.5');
    expect(claudeText).toContain('42%');
    expect(claudeText).toContain('$0.48');

    // Auto-detected Claude (no --harness flag)
    const claudeAuto = await runCliWithStdin(['--plain', '--no-enrich'], claudePayload);
    expect(claudeAuto.code).toBe(0);
    expect(claudeAuto.stdout).toContain('CLAUDE');
    expect(claudeAuto.stdout).toContain('Claude Opus 5.5');

    // --color-level none produces zero ANSI SGR escapes; invalid --color-level exits 1
    const noColor = await runCliWithStdin(
      ['--harness', 'claude', '--color-level', 'none', '--width', '140', '--no-enrich'],
      claudePayload,
    );
    expect(noColor.code).toBe(0);
    expect(noColor.stdout).not.toMatch(/\x1b\[/);
    expect(noColor.stdout).toContain('CLAUDE');

    const badColor = await runCliWithStdin(['--color-level', 'bogus'], claudePayload);
    expect(badColor.code).toBe(1);
    expect(badColor.stderr).toContain('Invalid --color-level');

    // Explicit + auto-detected AGY
    const agyAuto = await runCliWithStdin(['--width', '140', '--no-enrich'], agyPayload);
    expect(agyAuto.code).toBe(0);
    const agyText = stripAnsiCodes(agyAuto.stdout);
    expect(agyText).toContain('AGY');
    expect(agyText).toContain('Gemini 4 Neon');
    expect(agyText).toContain('working');
    expect(agyText).toContain('INSERT');

    const agyExplicit = await runCliWithStdin(
      ['render', '--harness', 'agy', '--format', 'json', '--no-enrich'],
      agyPayload,
    );
    expect(agyExplicit.code).toBe(0);
    const agyJson = JSON.parse(agyExplicit.stdout) as { status: { harness: { id: string } } };
    expect(agyJson.status.harness.id).toBe('agy');

    // Explicit + auto-detected Grok
    const grokAuto = await runCliWithStdin(['--width', '140', '--no-enrich'], grokPayload);
    expect(grokAuto.code).toBe(0);
    const grokText = stripAnsiCodes(grokAuto.stdout);
    expect(grokText).toContain('GROK');
    expect(grokText).toContain('Grok 4.7');
    expect(grokText).toContain('74%');
    expect(grokText).toContain('$0.62');
    // Respects Grok's 1024-char ANSI-inclusive per-line limit
    for (const line of grokAuto.stdout.trimEnd().split('\n')) {
      expect(line.length).toBeLessThanOrEqual(1024);
    }
  });

  it('runs preview --all, doctor --json, install all --dry-run, import --dry-run, and capture --redact', async () => {
    // 1. preview --all --width 100
    const preview = await execFileAsync(
      process.execPath,
      [DIST_CLI, 'preview', '--all', '--width', '100'],
      { env: isolatedEnv() },
    );
    const previewPlain = stripAnsiCodes(preview.stdout);
    expect(previewPlain).toContain('Claude Code');
    expect(previewPlain).toContain('Antigravity CLI');
    expect(previewPlain).toContain('Grok CLI');
    expect(previewPlain).toContain('Codex CLI');

    // 2. doctor --json (isolated homeDir)
    const doctorHome = path.join(tempDir, 'doctor-home');
    fs.mkdirSync(doctorHome, { recursive: true });
    const doctor = await execFileAsync(
      process.execPath,
      [DIST_CLI, 'doctor', '--json', '--home', doctorHome],
      { env: isolatedEnv() },
    );
    const doctorReport = JSON.parse(doctor.stdout) as {
      nodeSupported: boolean;
      harnesses: Array<{ harnessId: string }>;
      benchmark: { iterations: number; avgMs: number };
    };
    expect(doctorReport.nodeSupported).toBe(true);
    expect(doctorReport.harnesses.map((h) => h.harnessId)).toEqual([
      'claude',
      'agy',
      'grok',
      'codex',
      'pi',
    ]);
    expect(doctorReport.benchmark.iterations).toBeGreaterThan(0);

    // 3. install all --dry-run --home <tmpDir>
    const installHome = path.join(tempDir, 'install-home');
    fs.mkdirSync(installHome, { recursive: true });
    const installDry = await execFileAsync(
      process.execPath,
      [DIST_CLI, 'install', 'all', '--dry-run', '--home', installHome],
      { env: isolatedEnv() },
    );
    expect(installDry.stdout).toContain('Dry run complete');
    expect(fs.readdirSync(installHome)).toEqual([]);

    // 4. import --from ccstatusline --path tests/fixtures/ccstatusline-settings.json --dry-run
    const ccFixture = path.join(FIXTURES_DIR, 'ccstatusline-settings.json');
    const importDry = await execFileAsync(
      process.execPath,
      [DIST_CLI, 'import', '--from', 'ccstatusline', '--path', ccFixture, '--dry-run'],
      { env: isolatedEnv() },
    );
    expect(importDry.stdout).toContain('Dry-run preview');
    expect(importDry.stdout).toContain('unknown-legacy-widget');
    expect(fs.existsSync(path.join(tempDir, 'nonexistent-settings.json'))).toBe(false);

    // 5. capture --redact --out <dir>
    const captureOut = path.join(tempDir, 'captures');
    const agyPayload = fs.readFileSync(path.join(FIXTURES_DIR, 'agy-payload.json'), 'utf8');
    const capRes = await runCliWithStdin(
      ['capture', '--redact', '--out', captureOut, '--no-enrich'],
      agyPayload,
    );
    expect(capRes.code).toBe(0);
    expect(stripAnsiCodes(capRes.stdout)).toContain('AGY');
    const capturedFiles = fs.readdirSync(captureOut).filter((f) => f.endsWith('.json'));
    expect(capturedFiles).toHaveLength(1);
    const saved = JSON.parse(fs.readFileSync(path.join(captureOut, capturedFiles[0]!), 'utf8'));
    expect(saved.harness).toBe('agy');
    expect(saved.redacted).toBe(true);
    expect(saved.payload.email).toBe('[REDACTED_EMAIL]');
  });

  it('supports --config across render/preview/capture, NO_COLOR on preview, codex JSON output, help <cmd>, uninstall, and invalid CLI args', async () => {
    const customCfgPath = path.join(tempDir, 'custom-settings.json');
    const customCfg = createDefaultConfig();
    customCfg.defaultSeparator = ' :: ';
    customCfg.lines = [[{ id: '1', type: 'custom-text', text: 'CUSTOM-CFG-MARKER' }]];
    customCfg.overrides.codex = {
      powerline: { enabled: false },
      maxLines: 1,
      lines: [[{ id: '1', type: 'custom-text', text: 'CODEX-CFG-MARKER' }]],
    };
    saveConfig(customCfg, { configPath: customCfgPath });

    // 1. render --config + codex --format json includes codexTree and configured separator
    const codexPayload = fs.readFileSync(path.join(FIXTURES_DIR, 'codex-state.json'), 'utf8');
    const codexJsonRes = await runCliWithStdin(
      [
        'render',
        '--harness',
        'codex',
        '--format',
        'json',
        '--config',
        customCfgPath,
        '--no-enrich',
      ],
      codexPayload,
    );
    expect(codexJsonRes.code).toBe(0);
    const codexJson = JSON.parse(codexJsonRes.stdout) as { plain: string; codexTree: unknown };
    expect(codexJson.plain).toContain('CODEX-CFG-MARKER');
    expect(codexJson.codexTree).toBeTruthy();

    // 2. preview --all with NO_COLOR=1 emits zero ANSI escapes and honors --config
    const noColorPreview = await execFileAsync(
      process.execPath,
      [DIST_CLI, 'preview', '--all', '--config', customCfgPath, '--width', '100'],
      { env: isolatedEnv({ NO_COLOR: '1' }) },
    );
    expect(noColorPreview.stdout).not.toMatch(/\x1b\[/);
    expect(noColorPreview.stdout).toContain('CUSTOM-CFG-MARKER');
    expect(noColorPreview.stdout).toContain('CODEX-CFG-MARKER');

    // 3. help <subcommand> forwards to subcommand help
    const previewHelp = await execFileAsync(process.execPath, [DIST_CLI, 'help', 'preview'], {
      env: isolatedEnv(),
    });
    expect(previewHelp.stdout).toContain('Usage: xstatusline preview');
    expect(previewHelp.stdout).toContain('--config <file>');

    // 4. uninstall all --dry-run on empty home exits cleanly
    const uninstallHome = path.join(tempDir, 'uninstall-home');
    fs.mkdirSync(uninstallHome, { recursive: true });
    const uninstallRes = await execFileAsync(
      process.execPath,
      [DIST_CLI, 'uninstall', 'all', '--dry-run', '--home', uninstallHome],
      { env: isolatedEnv() },
    );
    expect(uninstallRes.stdout).toContain('No installed xstatusline hooks found');

    // 5. Invalid CLI options exit 1 with descriptive stderr messages
    const invalidCases: Array<[string[], RegExp]> = [
      [['unknown-subcmd'], /Unknown command/],
      [['render', '--width', '0'], /Invalid --width/],
      [['render', '--format', 'xml'], /Invalid --format/],
      [['preview', '--theme', 'nonexistent'], /Invalid --theme/],
      [['preview', 'claude', 'agy'], /Unexpected extra preview argument/],
      [['mcp', 'codex', 'extra'], /Unexpected extra mcp argument/],
      [['help', 'not-a-cmd'], /Unknown command/],
    ];
    for (const [args, pattern] of invalidCases) {
      const res = await runCliWithStdin(args, '');
      expect(res.code).toBe(1);
      expect(res.stderr).toMatch(pattern);
    }
  });

  it('completes live Codex MCP stdio JSON-RPC handshake and returns a valid Codex UiTree', async () => {
    const codexState = JSON.parse(
      fs.readFileSync(path.join(FIXTURES_DIR, 'codex-state.json'), 'utf8'),
    ) as Record<string, unknown>;

    const child = spawn(process.execPath, [DIST_CLI, 'mcp', '--harness', 'codex', '--no-enrich'], {
      cwd: ROOT_DIR,
      env: isolatedEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const rl = readline.createInterface({ input: child.stdout });
    const pending = new Map<
      number,
      { resolve: (msg: Record<string, unknown>) => void; reject: (err: Error) => void }
    >();

    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      const msg = JSON.parse(trimmed) as Record<string, unknown>;
      const id = msg.id;
      if (typeof id === 'number' && pending.has(id)) {
        const handler = pending.get(id)!;
        pending.delete(id);
        handler.resolve(msg);
      }
    });

    const sendRequest = (
      id: number,
      method: string,
      params?: Record<string, unknown>,
    ): Promise<Record<string, unknown>> =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`Timed out waiting for MCP response to ${method} (id=${id})`));
        }, 5000);
        pending.set(id, {
          resolve: (msg) => {
            clearTimeout(timer);
            resolve(msg);
          },
          reject: (err) => {
            clearTimeout(timer);
            reject(err);
          },
        });
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });

    try {
      // 1. initialize
      const initRes = await sendRequest(1, 'initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'codex-e2e', version: '0.173.0' },
      });
      expect(initRes.result).toMatchObject({
        protocolVersion: '2025-06-18',
        capabilities: { tools: {}, resources: {} },
      });

      // 2. notifications/initialized (no response expected)
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`,
      );

      // 3. tools/list
      const toolsRes = await sendRequest(2, 'tools/list');
      const tools = (toolsRes.result as { tools: Array<Record<string, unknown>> }).tools;
      expect(tools).toHaveLength(1);
      expect(tools[0]!.name).toBe('statusline');
      const entrypoints = (
        tools[0]!._meta as {
          'openai/ui': { entrypoints: Array<{ type: string; resourceUri: string }> };
        }
      )['openai/ui'].entrypoints;
      expect(entrypoints).toEqual([{ type: 'statusline', resourceUri: 'ui://xstatusline/footer' }]);

      // 4. resources/list
      const resourcesRes = await sendRequest(3, 'resources/list');
      const resources = (
        resourcesRes.result as { resources: Array<{ uri: string; mimeType: string }> }
      ).resources;
      expect(resources).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            uri: 'ui://xstatusline/footer',
            mimeType: 'application/json',
          }),
        ]),
      );

      // 5. resources/read with Codex StatuslineState snapshot
      const readRes = await sendRequest(4, 'resources/read', {
        uri: 'ui://xstatusline/footer',
        _meta: {
          'com.openai/codex-statusline-state': codexState,
        },
      });
      const contents = (
        readRes.result as { contents: Array<{ uri: string; mimeType: string; text: string }> }
      ).contents;
      expect(contents).toHaveLength(1);
      expect(contents[0]!.uri).toBe('ui://xstatusline/footer');
      expect(contents[0]!.mimeType).toBe('application/json');
      expect(Buffer.byteLength(contents[0]!.text, 'utf8')).toBeLessThanOrEqual(64 * 1024);

      const uiTree = JSON.parse(contents[0]!.text) as {
        type: string;
        props: { gap: number };
        children: unknown[];
      };
      expect(uiTree.type).toBe('row');
      expect(typeof uiTree.props.gap).toBe('number');
      expect(uiTree.props.gap).toBeGreaterThanOrEqual(0);
      expect(contents[0]!.text).toContain('GPT-6.2-Sol');
      expect(contents[0]!.text).toContain('55%');
    } finally {
      rl.close();
      child.stdin.end();
      await new Promise<void>((resolve) => {
        const killTimer = setTimeout(() => {
          child.kill('SIGKILL');
          resolve();
        }, 2000);
        child.once('close', () => {
          clearTimeout(killTimer);
          resolve();
        });
      });
    }
  });

  it('round-trips export and import across JSON files, xsl1: share codes, stdin pipes, and custom-command security gates', async () => {
    const srcCfgPath = path.join(tempDir, 'source-settings.json');
    const exportedJsonPath = path.join(tempDir, 'exported-config.json');
    const importedFromFile = path.join(tempDir, 'imported-from-file.json');
    const importedFromCode = path.join(tempDir, 'imported-from-code.json');
    const importedCmdTarget = path.join(tempDir, 'imported-cmds.json');

    const baseCfg = createDefaultConfig();
    baseCfg.theme = 'tokyo-night';
    baseCfg.lines = [[{ id: '1', type: 'custom-text', text: 'EXPORT-ROUNDTRIP' }]];
    saveConfig(baseCfg, { configPath: srcCfgPath });

    // 1. Export to JSON file & verify exported file works with `preview --config`
    await execFileAsync(
      process.execPath,
      [DIST_CLI, 'export', '--config', srcCfgPath, '--output', exportedJsonPath],
      { env: isolatedEnv() },
    );
    expect(JSON.parse(fs.readFileSync(exportedJsonPath, 'utf8')).theme).toBe('tokyo-night');

    const previewExported = await execFileAsync(
      process.execPath,
      [DIST_CLI, 'preview', '--all', '--config', exportedJsonPath, '--width', '100'],
      { env: isolatedEnv({ NO_COLOR: '1' }) },
    );
    expect(previewExported.stdout).toContain('EXPORT-ROUNDTRIP');

    // 2. Import from JSON file via auto-detect
    await execFileAsync(
      process.execPath,
      [DIST_CLI, 'import', exportedJsonPath, '--output', importedFromFile],
      { env: isolatedEnv() },
    );
    expect(JSON.parse(fs.readFileSync(importedFromFile, 'utf8'))).toEqual(baseCfg);

    // 3. Export compact xsl1: share code to stdout & import by positional share code
    const codeExport = await execFileAsync(
      process.execPath,
      [DIST_CLI, 'export', '--config', srcCfgPath, '--code'],
      { env: isolatedEnv() },
    );
    const shareCode = codeExport.stdout.trim();
    expect(shareCode.startsWith('xsl1:')).toBe(true);

    await execFileAsync(
      process.execPath,
      [DIST_CLI, 'import', shareCode, '--output', importedFromCode],
      { env: isolatedEnv() },
    );
    expect(JSON.parse(fs.readFileSync(importedFromCode, 'utf8'))).toEqual(baseCfg);

    // 4. Pipe exported JSON through stdin (`import - --dry-run`)
    const jsonExport = await execFileAsync(
      process.execPath,
      [DIST_CLI, 'export', '--config', srcCfgPath],
      { env: isolatedEnv() },
    );
    const stdinImport = await runCliWithStdin(
      ['import', '-', '--dry-run', '--json'],
      jsonExport.stdout,
    );
    expect(stdinImport.code).toBe(0);
    const stdinParsed = JSON.parse(stdinImport.stdout) as {
      ok: boolean;
      detectedFormat: string;
      config: { theme: string };
    };
    expect(stdinParsed.ok).toBe(true);
    expect(stdinParsed.detectedFormat).toBe('xstatusline-json');
    expect(stdinParsed.config.theme).toBe('tokyo-night');

    // 5. Security gate for custom-command: refuse by default, strip with --strip-commands, allow with --allow-commands
    const cmdCfg = createDefaultConfig();
    cmdCfg.lines = [
      [
        { id: '1', type: 'model' },
        { id: '2', type: 'custom-command', command: 'echo hello-e2e' },
      ],
    ];
    const cmdSrcPath = path.join(tempDir, 'cmd-source.json');
    saveConfig(cmdCfg, { configPath: cmdSrcPath });

    const refused = await runCliWithStdin(
      ['import', cmdSrcPath, '--output', importedCmdTarget],
      '',
    );
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain('echo hello-e2e');
    expect(refused.stderr).toContain('--allow-commands');
    expect(fs.existsSync(importedCmdTarget)).toBe(false);

    const stripped = await runCliWithStdin(
      ['import', cmdSrcPath, '--output', importedCmdTarget, '--strip-commands'],
      '',
    );
    expect(stripped.code).toBe(0);
    const savedStripped = JSON.parse(fs.readFileSync(importedCmdTarget, 'utf8')) as {
      lines: Array<Array<{ type: string }>>;
    };
    expect(savedStripped.lines[0]!.map((w) => w.type)).toEqual(['model']);

    const allowed = await runCliWithStdin(
      ['import', cmdSrcPath, '--output', importedCmdTarget, '--allow-commands', '--force'],
      '',
    );
    expect(allowed.code).toBe(0);
    const savedAllowed = JSON.parse(fs.readFileSync(importedCmdTarget, 'utf8')) as {
      lines: Array<Array<{ type: string }>>;
    };
    expect(savedAllowed.lines[0]!.map((w) => w.type)).toEqual(['model', 'custom-command']);
  });

  it('merges partial JSON via `import --merge`, preserves untouched settings, creates .bak, and gates newly introduced custom-command widgets', async () => {
    const mergeDir = path.join(tempDir, 'merge-e2e');
    fs.mkdirSync(mergeDir, { recursive: true });
    const targetCfgPath = path.join(mergeDir, 'settings.json');

    const existingCfg = createDefaultConfig();
    existingCfg.theme = 'nord';
    existingCfg.defaultPaddingSide = 'left';
    existingCfg.powerline.style = 'round';
    existingCfg.lines = [[{ id: 'orig-1', type: 'custom-text', text: 'PRESERVE_EXISTING_LINE' }]];
    existingCfg.overrides = {
      ...existingCfg.overrides,
      claude: {
        lines: [[{ id: 'c-local', type: 'custom-command', command: 'echo local-claude-cmd' }]],
      },
    };
    saveConfig(existingCfg, { configPath: targetCfgPath });

    // 1. Partial patch overlay preserves untouched settings/lines/overrides and creates a .bak
    const themePatchPath = path.join(mergeDir, 'theme-patch.json');
    fs.writeFileSync(
      themePatchPath,
      JSON.stringify({ theme: 'one-dark', minimalistMode: true }, null, 2),
      'utf8',
    );

    const mergeRes = await runCliWithStdin(
      ['import', themePatchPath, '--merge', '--config', targetCfgPath, '--json'],
      '',
    );
    expect(mergeRes.code).toBe(0);
    const mergePayload = JSON.parse(mergeRes.stdout) as {
      ok: boolean;
      mode: string;
      updatedKeys: string[];
      backupPath?: string;
    };
    expect(mergePayload.ok).toBe(true);
    expect(mergePayload.mode).toBe('merge');
    expect(mergePayload.updatedKeys).toEqual(['theme', 'minimalistMode']);
    expect(mergePayload.backupPath).toBeTruthy();
    expect(fs.existsSync(mergePayload.backupPath!)).toBe(true);

    const afterThemeMerge = JSON.parse(fs.readFileSync(targetCfgPath, 'utf8')) as {
      theme: string;
      minimalistMode?: boolean;
      defaultPaddingSide?: string;
      powerline: { style: string };
      lines: Array<Array<{ text?: string }>>;
      overrides?: { claude?: { lines?: Array<Array<{ command?: string }>> } };
    };
    expect(afterThemeMerge.theme).toBe('one-dark');
    expect(afterThemeMerge.minimalistMode).toBe(true);
    expect(afterThemeMerge.defaultPaddingSide).toBe('left');
    expect(afterThemeMerge.powerline.style).toBe('round');
    expect(afterThemeMerge.lines[0]?.[0]?.text).toBe('PRESERVE_EXISTING_LINE');
    expect(afterThemeMerge.overrides?.claude?.lines?.[0]?.[0]?.command).toBe(
      'echo local-claude-cmd',
    );

    // 2. Merging a payload that introduces a NEW custom-command is refused by default (leaving disk untouched)
    const cmdPatchPath = path.join(mergeDir, 'cmd-patch.json');
    fs.writeFileSync(
      cmdPatchPath,
      JSON.stringify(
        {
          lines: [
            [
              { id: 'm1', type: 'model' },
              { id: 'evil-1', type: 'custom-command', command: 'echo newly-added-merge-cmd' },
            ],
          ],
        },
        null,
        2,
      ),
      'utf8',
    );

    const beforeRefused = fs.readFileSync(targetCfgPath, 'utf8');
    const refusedMerge = await runCliWithStdin(
      ['import', cmdPatchPath, '--merge', '--config', targetCfgPath],
      '',
    );
    expect(refusedMerge.code).toBe(1);
    expect(refusedMerge.stderr).toContain('echo newly-added-merge-cmd');
    expect(refusedMerge.stderr).not.toContain('echo local-claude-cmd');
    expect(fs.readFileSync(targetCfgPath, 'utf8')).toBe(beforeRefused);

    // 3. `--merge --strip-commands` strips the newly introduced command while preserving untouched local Claude command
    const strippedMerge = await runCliWithStdin(
      ['import', cmdPatchPath, '--merge', '--strip-commands', '--config', targetCfgPath],
      '',
    );
    expect(strippedMerge.code).toBe(0);
    const afterStrip = JSON.parse(fs.readFileSync(targetCfgPath, 'utf8')) as {
      theme: string;
      lines: Array<Array<{ type: string }>>;
      overrides?: { claude?: { lines?: Array<Array<{ command?: string }>> } };
    };
    expect(afterStrip.theme).toBe('one-dark');
    expect(afterStrip.lines[0]?.map((w) => w.type)).toEqual(['model']);
    expect(afterStrip.overrides?.claude?.lines?.[0]?.[0]?.command).toBe('echo local-claude-cmd');

    // 4. `--merge --allow-commands` accepts the newly introduced command and still keeps local overrides
    const allowedMerge = await runCliWithStdin(
      ['import', cmdPatchPath, '--merge', '--allow-commands', '--config', targetCfgPath],
      '',
    );
    expect(allowedMerge.code).toBe(0);
    const afterAllow = JSON.parse(fs.readFileSync(targetCfgPath, 'utf8')) as {
      lines: Array<Array<{ type: string; command?: string }>>;
      overrides?: { claude?: { lines?: Array<Array<{ command?: string }>> } };
    };
    expect(afterAllow.lines[0]?.map((w) => w.type)).toEqual(['model', 'custom-command']);
    expect(afterAllow.lines[0]?.[1]?.command).toBe('echo newly-added-merge-cmd');
    expect(afterAllow.overrides?.claude?.lines?.[0]?.[0]?.command).toBe('echo local-claude-cmd');
  });

  it('records Claude Skill events via --hook and hook with 0 stdout bytes and rejects path-traversal session_id', async () => {
    const xdgCacheHome = path.join(tempDir, 'xdg-cache-hook');
    const hookEnv = isolatedEnv({
      XDG_CACHE_HOME: xdgCacheHome,
      XSTATUSLINE_NO_NETWORK: '1',
    });
    const sessionId = 'e2e-claude-hook-session-1';

    // 1. `xsl --hook` records PreToolUse Skill event silently
    const preToolFlag = await runCliWithStdin(
      ['--hook'],
      JSON.stringify({
        hook_event_name: 'PreToolUse',
        session_id: sessionId,
        tool_name: 'Skill',
        tool_input: { skill: 'code-review' },
      }),
      hookEnv,
    );
    expect(preToolFlag.code).toBe(0);
    expect(preToolFlag.stdout).toBe('');
    expect(preToolFlag.stderr).toBe('');

    const skillsFile = getClaudeSkillsFilePath(sessionId, { env: hookEnv });
    expect(skillsFile).toBeTruthy();
    expect(fs.existsSync(skillsFile!)).toBe(true);
    const afterFirst = JSON.parse(fs.readFileSync(skillsFile!, 'utf8')) as {
      current?: string;
      totalCalls: number;
      recent: string[];
    };
    expect(afterFirst.current).toBe('code-review');
    expect(afterFirst.totalCalls).toBe(1);
    expect(afterFirst.recent).toEqual(['code-review']);

    // 2. `xsl hook` subcommand records a second Skill event and UserPromptSubmit clears active skill
    const preToolSub = await runCliWithStdin(
      ['hook'],
      JSON.stringify({
        hook_event_name: 'PreToolUse',
        session_id: sessionId,
        tool_name: 'Skill',
        tool_input: { skill: 'test-runner' },
      }),
      hookEnv,
    );
    expect(preToolSub.code).toBe(0);
    expect(preToolSub.stdout).toBe('');
    expect(preToolSub.stderr).toBe('');

    const afterSecond = JSON.parse(fs.readFileSync(skillsFile!, 'utf8')) as {
      current?: string;
      totalCalls: number;
      recent: string[];
    };
    expect(afterSecond.current).toBe('test-runner');
    expect(afterSecond.totalCalls).toBe(2);
    expect(afterSecond.recent).toEqual(['code-review', 'test-runner']);

    const promptSubmit = await runCliWithStdin(
      ['hook'],
      JSON.stringify({
        hook_event_name: 'UserPromptSubmit',
        session_id: sessionId,
      }),
      hookEnv,
    );
    expect(promptSubmit.code).toBe(0);
    expect(promptSubmit.stdout).toBe('');
    const afterPrompt = JSON.parse(fs.readFileSync(skillsFile!, 'utf8')) as {
      current?: string;
      totalCalls: number;
      recent: string[];
    };
    expect(afterPrompt.current).toBeUndefined();
    expect(afterPrompt.totalCalls).toBe(2);
    expect(afterPrompt.recent).toEqual(['code-review', 'test-runner']);

    // 3. Malicious path-traversal session IDs are rejected cleanly with 0 stdout, exit 0, and zero extra files
    const skillsDir = path.dirname(skillsFile!);
    const filesBefore = fs.readdirSync(skillsDir);
    for (const badId of ['../escape', '../../etc/passwd', 'nested/id', '..\\evil']) {
      for (const args of [['--hook'], ['hook']]) {
        const res = await runCliWithStdin(
          args,
          JSON.stringify({
            hook_event_name: 'PreToolUse',
            session_id: badId,
            tool_name: 'Skill',
            tool_input: { skill: 'pwn' },
          }),
          hookEnv,
        );
        expect(res.code).toBe(0);
        expect(res.stdout).toBe('');
        expect(res.stderr).toBe('');
      }
    }
    expect(fs.readdirSync(skillsDir)).toEqual(filesBefore);
    expect(fs.existsSync(path.join(xdgCacheHome, 'xstatusline', 'escape.json'))).toBe(false);
  });

  it('silently dispatches Claude hook JSON on the default piped stdin path with 0 stdout bytes and exit 0', async () => {
    const xdgCacheHome = path.join(tempDir, 'xdg-cache-piped');
    const pipeEnv = isolatedEnv({
      XDG_CACHE_HOME: xdgCacheHome,
      XSTATUSLINE_NO_NETWORK: '1',
    });
    const sessionId = 'e2e-piped-hook-session';

    const pipedHook = await runCliWithStdin(
      [],
      JSON.stringify({
        hook_event_name: 'PreToolUse',
        session_id: sessionId,
        tool_name: 'Skill',
        tool_input: { skill: 'security-audit' },
      }),
      pipeEnv,
    );
    expect(pipedHook.code).toBe(0);
    expect(pipedHook.stdout).toBe('');
    expect(pipedHook.stderr).toBe('');

    const skillsFile = getClaudeSkillsFilePath(sessionId, { env: pipeEnv });
    expect(skillsFile).toBeTruthy();
    expect(fs.existsSync(skillsFile!)).toBe(true);
    const saved = JSON.parse(fs.readFileSync(skillsFile!, 'utf8')) as {
      current?: string;
      totalCalls: number;
      recent: string[];
    };
    expect(saved.current).toBe('security-audit');
    expect(saved.totalCalls).toBe(1);
    expect(saved.recent).toEqual(['security-audit']);
  });

  it('renders preview --all --width 110 with Phase 1-3 gradients, dim:parens, minimalistMode, numberFormat, one-dark theme, and new widgets', async () => {
    const phaseCfgPath = path.join(tempDir, 'phase1-3-settings.json');
    const cfg = createDefaultConfig();
    cfg.theme = 'one-dark';
    cfg.globalFg = 'gradient:aurora';
    cfg.minimalistMode = true;
    cfg.numberFormat = {
      token: { style: 'compact', decimals: 1 },
      cost: { style: 'precise', decimals: 2 },
      percent: { style: 'whole' },
    };
    cfg.lines = [
      [
        { id: '1', type: 'session-id', length: 8 },
        { id: '2', type: 'artifacts' },
        { id: '3', type: 'spend-limit', mode: 'both', dim: 'parens' },
        { id: '4', type: 'profile' },
        { id: '5', type: 'git-ci-status' },
        { id: '6', type: 'free-memory', mode: 'free' },
        { id: '7', type: 'custom-text', text: 'phase4 (dimmed)', dim: 'parens' },
      ],
    ];
    cfg.overrides = {
      codex: {
        powerline: { enabled: false },
        maxLines: 1,
        codex: { mode: 'mcp', compact: false, maxItems: 10 },
      },
    };
    saveConfig(cfg, { configPath: phaseCfgPath });

    const previewEnv = isolatedEnv({
      XSTATUSLINE_NO_NETWORK: '1',
      FORCE_COLOR: '3',
    });
    delete previewEnv.NO_COLOR;

    const preview = await execFileAsync(
      process.execPath,
      [DIST_CLI, 'preview', '--all', '--width', '110', '--config', phaseCfgPath],
      { env: previewEnv },
    );

    // Truecolor OKLab gradient SGR codes and parenthetical dim escape (`\x1b[2m`)
    const truecolorFgs = new Set(preview.stdout.match(/\x1b\[38;2;\d+;\d+;\d+m/g) ?? []);
    expect(truecolorFgs.size).toBeGreaterThan(4);
    expect(preview.stdout).toContain('\x1b[2m');

    const plain = stripAnsiCodes(preview.stdout);
    expect(plain).toContain('Claude Code');
    expect(plain).toContain('Antigravity CLI');
    expect(plain).toContain('Grok CLI');
    expect(plain).toContain('Codex CLI');

    // New widgets across the 4 harnesses
    expect(plain).toContain('cc-sess-');
    expect(plain).toContain('agy-sess');
    expect(plain).toContain('grok-ses');
    expect(plain).toContain('thr_0196');
    expect(plain).toContain('$18.20/$100.00 (18%)');
    expect(plain).toContain('$12.40/$50.00 (25%)');
    expect(plain).toContain('work');
    expect(plain).toContain('✓5');
    expect(plain).toContain('phase4 (dimmed)');
    // AGY artifacts count (3) & minimalistMode omits "free" unit label on free-memory
    expect(plain).toMatch(/\b3\b/);
    expect(plain).toMatch(/\d+(?:\.\d+)?\s*(?:[KMGT]?B)/);
    expect(plain).not.toContain(' free');
  });

  it('reports corrupt config without modifying disk and reports custom CLAUDE_CONFIG_DIR in doctor --json', async () => {
    const corruptPath = path.join(tempDir, 'corrupt-settings.json');
    const corruptRaw = '{ "theme": "one-dark", broken json !!!';
    fs.writeFileSync(corruptPath, corruptRaw, 'utf8');

    const customClaudeDir = path.join(tempDir, 'custom-claude-profile');
    const fakeHome = path.join(tempDir, 'doctor-custom-home');
    fs.mkdirSync(customClaudeDir, { recursive: true });
    fs.mkdirSync(fakeHome, { recursive: true });

    const doctorEnv = isolatedEnv({
      HOME: fakeHome,
      CLAUDE_CONFIG_DIR: customClaudeDir,
      XSTATUSLINE_NO_NETWORK: '1',
    });

    const doctor = await execFileAsync(
      process.execPath,
      [DIST_CLI, 'doctor', '--json', '--config', corruptPath],
      { env: doctorEnv },
    );

    const report = JSON.parse(doctor.stdout) as {
      claudeConfigDir?: string;
      config: {
        path: string;
        exists: boolean;
        hasError: boolean;
        configError?: string;
        warnings: string[];
      };
      harnesses: Array<{ harnessId: string; configPath: string }>;
    };

    expect(report.config.path).toBe(corruptPath);
    expect(report.config.exists).toBe(true);
    expect(report.config.hasError).toBe(true);
    expect(report.config.configError).toBeTruthy();
    expect(report.config.warnings.length).toBeGreaterThan(0);
    expect(report.claudeConfigDir).toBe(customClaudeDir);

    const claudeHarness = report.harnesses.find((h) => h.harnessId === 'claude');
    expect(claudeHarness?.configPath).toBe(path.join(customClaudeDir, 'settings.json'));

    // Corrupt file on disk must remain byte-for-byte untouched
    expect(fs.readFileSync(corruptPath, 'utf8')).toBe(corruptRaw);
  });

  it('prepends [! config error] on piped stdin render for a corrupt config without touching disk', async () => {
    const corruptPath = path.join(tempDir, 'corrupt-render-settings.json');
    const corruptRaw = '{ not valid json }';
    fs.writeFileSync(corruptPath, corruptRaw, 'utf8');

    const claudePayload = fs.readFileSync(path.join(FIXTURES_DIR, 'claude-payload.json'), 'utf8');

    // Test both explicit `--config` and `XSTATUSLINE_CONFIG` env path
    const viaFlag = await runCliWithStdin(
      ['--harness', 'claude', '--width', '140', '--no-enrich', '--config', corruptPath],
      claudePayload,
      isolatedEnv({ XSTATUSLINE_NO_NETWORK: '1' }),
    );
    expect(viaFlag.code).toBe(0);
    const viaFlagPlain = stripAnsiCodes(viaFlag.stdout);
    expect(viaFlagPlain).toContain('[! config error]');
    expect(viaFlagPlain).toContain('CLAUDE');
    expect(fs.readFileSync(corruptPath, 'utf8')).toBe(corruptRaw);

    const viaEnv = await runCliWithStdin(
      ['--harness', 'claude', '--width', '140', '--no-enrich'],
      claudePayload,
      isolatedEnv({
        XSTATUSLINE_CONFIG: corruptPath,
        XSTATUSLINE_NO_NETWORK: '1',
      }),
    );
    expect(viaEnv.code).toBe(0);
    const viaEnvPlain = stripAnsiCodes(viaEnv.stdout);
    expect(viaEnvPlain).toContain('[! config error]');
    expect(viaEnvPlain).toContain('CLAUDE');
    expect(fs.readFileSync(corruptPath, 'utf8')).toBe(corruptRaw);
  });
});

describe('CLI & Commands Unit Checks (direct imports)', () => {
  it('rejects Object.prototype member names as --harness / --color-level values', () => {
    expect(parseHarnessId('cc')).toBe('claude');
    expect(parseHarnessId(' Codex ')).toBe('codex');
    expect(parseColorLevelArg('truecolor')).toBe(3);
    for (const protoKey of ['constructor', '__proto__', 'hasOwnProperty', 'toString']) {
      expect(parseHarnessId(protoKey)).toBeUndefined();
      expect(parsePrimaryHarnessId(protoKey)).toBeUndefined();
      expect(parseColorLevelArg(protoKey)).toBeUndefined();
    }
  });

  it('handles FORCE_COLOR/NO_COLOR/TERM accurately in shouldUseColor and detectEnvColorLevel', () => {
    expect(shouldUseColor({ env: { FORCE_COLOR: '0' }, isTTY: true })).toBe(false);
    expect(shouldUseColor({ env: { FORCE_COLOR: '' }, isTTY: false })).toBe(false);
    expect(shouldUseColor({ env: { FORCE_COLOR: '1' }, isTTY: false })).toBe(true);
    expect(shouldUseColor({ env: { NO_COLOR: '1', FORCE_COLOR: '1' }, isTTY: true })).toBe(false);
    expect(shouldUseColor({ env: { TERM: 'dumb' }, isTTY: true })).toBe(false);

    expect(detectEnvColorLevel({ FORCE_COLOR: '2' })).toBe(2);
    expect(detectEnvColorLevel({ FORCE_COLOR: '0', COLORTERM: 'truecolor' })).toBe(0);
    expect(detectEnvColorLevel({ NO_COLOR: '1', COLORTERM: 'truecolor' })).toBe(0);
    expect(detectEnvColorLevel({ TERM: 'xterm-256color' })).toBe(2);
    expect(detectEnvColorLevel({ COLORTERM: 'truecolor' })).toBe(3);
  });

  it('allows direct runCli invocation without top-level import side effects', async () => {
    let capturedOut = '';
    let capturedErr = '';
    const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      capturedOut += String(chunk);
      return true;
    });
    const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      capturedErr += String(chunk);
      return true;
    });

    try {
      expect(await runCli(['--version'])).toBe(0);
      expect(capturedOut.trim()).toMatch(/^\d+\.\d+\.\d+/);

      capturedOut = '';
      expect(await runCli(['help', 'capture'])).toBe(0);
      expect(capturedOut).toContain('--home <dir>');
      expect(capturedOut).toContain('--config <file>');

      capturedErr = '';
      expect(await runCli(['preview', '--harness', 'invalid'])).toBe(1);
      expect(capturedErr).toContain('Invalid --harness');
    } finally {
      outSpy.mockRestore();
      errSpy.mockRestore();
    }
  });

  it('scrubs Google/xAI inline keys and respects homeDir path boundaries in redactPayload', () => {
    const fakeGoogleKey = ['AIza', 'SyAbCdEfGhIjKlMnOpQrStUvWxYz123456'].join('');
    const fakeXaiKey = ['xai-', '1234567890abcdef123456'].join('');
    const sample = {
      cwd: '/Users/dev/project',
      siblingPath: '/Users/developer/other',
      clientSecret: 'super-secret',
      note: `keys ${fakeGoogleKey} and ${fakeXaiKey}`,
    };
    const redacted = redactPayload(sample, { homeDir: '/Users/dev' }) as Record<string, string>;
    expect(redacted.cwd).toBe('~/project');
    expect(redacted.siblingPath).toBe('/Users/developer/other');
    expect(redacted.clientSecret).toBe('[REDACTED]');
    expect(redacted.note).not.toContain(fakeGoogleKey);
    expect(redacted.note).not.toContain(fakeXaiKey);
  });

  it('silently ignores non-object JSON primitives in runRenderCommand and honors NO_COLOR/theme in preview & doctor', async () => {
    for (const primitive of ['null', '123', '"hello"', '[]']) {
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      let out = '';
      stdout.setEncoding('utf8');
      stdout.on('data', (c: string) => {
        out += c;
      });
      stdin.end(primitive);
      expect(await runRenderCommand({ stdin, stdout, skipEnrichers: true })).toBe(0);
      expect(out).toBe('');
    }

    // runPreviewCommand honors NO_COLOR in custom env without ANSI escapes
    const previewOut = new PassThrough();
    let previewText = '';
    previewOut.setEncoding('utf8');
    previewOut.on('data', (c: string) => {
      previewText += c;
    });
    expect(
      await runPreviewCommand({
        all: true,
        width: 100,
        env: { NO_COLOR: '1' },
        config: createDefaultConfig(),
        stdout: previewOut,
      }),
    ).toBe(0);
    expect(previewText).not.toMatch(/\x1b\[/);
    expect(previewText).toContain('Claude Code');

    // formatDoctorReport respects report.terminal.colorLevel (16-color uses basic SGR, not 24-bit)
    const homeDir = path.join(tempDir, 'doc-home');
    fs.mkdirSync(homeDir, { recursive: true });
    const report = await collectDoctorReport({ homeDir, envPath: '', benchmarkIterations: 1 });
    const basic16Report = { ...report, terminal: { ...report.terminal, colorLevel: 1 as const } };
    const formatted16 = formatDoctorReport(basic16Report, true);
    expect(formatted16).toMatch(/\x1b\[(3\d|9\d)m/);
    expect(formatted16).not.toContain('38;2;');
  });

  it('supports `update --status`, `--mode`/`--interval` config persistence, offline `--dry-run`, and reports update status in `doctor --json`', async () => {
    const updDir = path.join(tempDir, 'update-e2e');
    const cacheDir = path.join(updDir, 'cache');
    fs.mkdirSync(cacheDir, { recursive: true });
    const cfgPath = path.join(updDir, 'settings.json');
    saveConfig(createDefaultConfig(), { configPath: cfgPath });

    const extraEnv = {
      XDG_CACHE_HOME: cacheDir,
      XSTATUSLINE_NO_NETWORK: '1',
    };

    // 1. Offline `update --status --json`
    const statusRes = await runCliWithStdin(
      ['update', '--status', '--config', cfgPath, '--json'],
      '',
      extraEnv,
    );
    expect(statusRes.code).toBe(0);
    const statusJson = JSON.parse(statusRes.stdout) as {
      currentVersion: string;
      policy: { mode: string; checkIntervalHours: number; channel: string };
      install: { method: string };
    };
    expect(statusJson.currentVersion).toMatch(/^\d+\.\d+\.\d+/);
    expect(statusJson.policy).toEqual({
      mode: 'notify',
      checkIntervalHours: 24,
      channel: 'latest',
    });
    expect(statusJson.install.method).toBeTruthy();

    // 2. Persist auto-update policy via CLI
    const setRes = await runCliWithStdin(
      [
        'update',
        '--mode',
        'auto',
        '--interval',
        '12',
        '--set-channel',
        'beta',
        '--config',
        cfgPath,
        '--json',
      ],
      '',
      extraEnv,
    );
    expect(setRes.code).toBe(0);
    const setJson = JSON.parse(setRes.stdout) as {
      ok: boolean;
      update: { mode: string; checkIntervalHours: number; channel: string };
    };
    expect(setJson.ok).toBe(true);
    expect(setJson.update).toEqual({ mode: 'auto', checkIntervalHours: 12, channel: 'beta' });

    // 3. Offline `--dry-run` with explicit `--method npm --version 0.9.0`
    const dryRes = await runCliWithStdin(
      [
        'update',
        '--dry-run',
        '--method',
        'npm',
        '--version',
        '0.9.0',
        '--config',
        cfgPath,
        '--json',
      ],
      '',
      extraEnv,
    );
    expect(dryRes.code).toBe(0);
    const dryJson = JSON.parse(dryRes.stdout) as {
      ok: boolean;
      updated: boolean;
      plan: { method: string; steps: Array<{ display: string }> };
    };
    expect(dryJson.ok).toBe(true);
    expect(dryJson.updated).toBe(false);
    expect(dryJson.plan.method).toBe('npm');
    expect(dryJson.plan.steps[0]?.display).toBe('npm install -g xstatusline@0.9.0');

    // 4. `doctor --json` surfaces the persisted update policy
    const docRes = await runCliWithStdin(['doctor', '--json', '--config', cfgPath], '', extraEnv);
    expect(docRes.code).toBe(0);
    const docJson = JSON.parse(docRes.stdout) as {
      update: { mode: string; checkIntervalHours: number; channel: string };
    };
    expect(docJson.update.mode).toBe('auto');
    expect(docJson.update.checkIntervalHours).toBe(12);
    expect(docJson.update.channel).toBe('beta');
  });

  it('collectDoctorReport uses isolated options.env for terminal.width without reading live process.env', async () => {
    const homeDir = path.join(tempDir, 'doc-env-width-home');
    fs.mkdirSync(homeDir, { recursive: true });
    const prevColumns = process.env.COLUMNS;
    process.env.COLUMNS = '77';
    try {
      const withCustomCols = await collectDoctorReport({
        homeDir,
        env: { COLUMNS: '93' },
        envPath: '',
        benchmarkIterations: 1,
      });
      expect(withCustomCols.terminal.width).toBe(93);

      const withEmptyEnv = await collectDoctorReport({
        homeDir,
        env: {},
        envPath: '',
        benchmarkIterations: 1,
      });
      expect(withEmptyEnv.terminal.width).toBe(120);
    } finally {
      if (prevColumns === undefined) {
        delete process.env.COLUMNS;
      } else {
        process.env.COLUMNS = prevColumns;
      }
    }
  });
});
