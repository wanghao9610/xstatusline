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
import { detectEnvColorLevel, shouldUseColor } from '../src/commands/cli-utils.js';
import { collectDoctorReport, formatDoctorReport } from '../src/commands/doctor-cmd.js';
import { runPreviewCommand } from '../src/commands/preview-cmd.js';
import { runRenderCommand } from '../src/commands/render-cmd.js';
import { createDefaultConfig } from '../src/config/defaults.js';
import { saveConfig } from '../src/config/store.js';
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
});

describe('CLI & Commands Unit Checks (direct imports)', () => {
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
});
