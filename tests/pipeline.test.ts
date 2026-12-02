import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { redactPayload, runCaptureCommand } from '../src/commands/capture-cmd.js';
import { collectDoctorReport, runDoctorCommand } from '../src/commands/doctor-cmd.js';
import { runMcpCommand } from '../src/commands/mcp-cmd.js';
import { runPreviewCommand } from '../src/commands/preview-cmd.js';
import { runRenderCommand } from '../src/commands/render-cmd.js';
import { createDefaultConfig } from '../src/config/defaults.js';
import { saveConfig } from '../src/config/store.js';
import { renderPreviewForHarness, runPipeline } from '../src/core/pipeline.js';
import { PRIMARY_HARNESS_IDS } from '../src/core/types.js';
import {
  CODEX_RESOURCE_URI,
  CODEX_STATE_META_KEY,
  type JsonRpcResponse,
} from '../src/mcp/codex-server.js';
import { displayWidth, stripAnsiCodes } from '../src/render/width.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.join(__dirname, 'fixtures');

function loadFixture(name: string): unknown {
  return JSON.parse(fs.readFileSync(path.join(FIXTURES_DIR, name), 'utf8'));
}

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createCaptureStream(): { stream: PassThrough; read: () => string } {
  const stream = new PassThrough();
  let buf = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk: string) => {
    buf += chunk;
  });
  return { stream, read: () => buf };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('runPipeline & renderPreviewForHarness', () => {
  it('runs end-to-end across all 4 harness fixtures with graceful degradation and overrides', async () => {
    const config = createDefaultConfig();
    config.overrides.agy = { theme: 'tokyo-night' };
    const now = 1_796_198_400_000;

    const claudeRes = await runPipeline(loadFixture('claude-payload.json'), {
      config,
      skipEnrichers: true,
      terminalWidth: 120,
      colorLevel: 3,
      now,
    });
    expect(claudeRes.status.harness.id).toBe('claude');
    expect(claudeRes.codexTree).toBeUndefined();
    expect(claudeRes.lines).toHaveLength(2);
    expect(claudeRes.plain).toContain('Claude Opus 5.5');
    expect(claudeRes.plain).toContain('$0.48');
    expect(claudeRes.plain).toContain('NORMAL');
    expect(claudeRes.ansi).toContain('\u001B[');
    expect(claudeRes.durationMs).toBeGreaterThanOrEqual(0);

    const agyRes = await runPipeline(loadFixture('agy-payload.json'), {
      config,
      skipEnrichers: true,
      terminalWidth: 120,
      now,
    });
    expect(agyRes.status.harness.id).toBe('agy');
    expect(agyRes.config.theme).toBe('tokyo-night');
    expect(agyRes.plain).toContain('Gemini 4 Neon');
    expect(agyRes.plain).toContain('working');
    expect(agyRes.plain).toContain('INSERT');

    const grokRes = await runPipeline(loadFixture('grok-payload.json'), {
      config,
      skipEnrichers: true,
      terminalWidth: 120,
      now,
    });
    expect(grokRes.status.harness.id).toBe('grok');
    expect(grokRes.plain).toContain('Grok 4.7');
    expect(grokRes.plain).toContain('4.2s');
    // Grok has no rate limits natively -> gracefully hidden without orphan separators
    expect(grokRes.plain).not.toContain('│  │');

    const codexRes = await runPipeline(loadFixture('codex-state.json'), {
      config,
      skipEnrichers: true,
      terminalWidth: 120,
      now,
    });
    expect(codexRes.status.harness.id).toBe('codex');
    // Default codex override enforces maxLines: 1 and powerline.enabled: false
    expect(codexRes.config.maxLines).toBe(1);
    expect(codexRes.config.powerline.enabled).toBe(false);
    expect(codexRes.lines).toHaveLength(1);
    expect(codexRes.codexTree).toBeDefined();
    expect(codexRes.codexTree).not.toBeNull();
    expect(JSON.stringify(codexRes.codexTree)).toContain('GPT-6.2-Sol');
  });

  it('enriches git info in runPipeline when skipEnrichers is false', async () => {
    const repoDir = createTempDir('xsl-pipe-git-');
    execFileSync('git', ['init', '-b', 'feat/pipeline'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, 'file.txt'), 'hello\n', 'utf8');
    execFileSync('git', ['add', 'file.txt'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });

    const res = await runPipeline(
      {
        session_id: 's1',
        cwd: repoDir,
        output_style: { name: 'default' },
        model: { id: 'claude-opus-5-5', display_name: 'Claude Opus 5.5' },
      },
      { config: createDefaultConfig(), terminalWidth: 120 },
    );

    expect(res.status.vcs?.branch).toBe('feat/pipeline');
    expect(res.plain).toContain('feat/pipeline');
  });

  it('renders previews for all 4 harnesses including Codex MCP ANSI preview', async () => {
    const config = createDefaultConfig();
    for (const harnessId of PRIMARY_HARNESS_IDS) {
      const preview = await renderPreviewForHarness(harnessId, {
        config,
        terminalWidth: 100,
      });
      expect(preview.status.harness.id).toBe(harnessId);
      expect(preview.ansi.length).toBeGreaterThan(0);
      expect(preview.plain.length).toBeGreaterThan(0);
      for (const line of preview.ansi.split('\n')) {
        expect(displayWidth(line)).toBeLessThanOrEqual(100);
      }
      if (harnessId === 'codex') {
        expect(preview.codexTree).toBeDefined();
        expect(stripAnsiCodes(preview.ansi)).toContain('GPT-6.2-Sol');
      } else {
        expect(preview.codexTree).toBeUndefined();
      }
    }
  });

  it('renders Claude native pr-status, token-speed, cache-rate, and git-remote through runPipeline', async () => {
    const config = createDefaultConfig();
    config.lines = [
      [
        { id: '1', type: 'harness', style: 'badge' },
        { id: '2', type: 'token-speed' },
        { id: '3', type: 'cache-rate' },
        { id: '4', type: 'cache-timer' },
        { id: '5', type: 'git-remote' },
        { id: '6', type: 'pr-status' },
      ],
    ];
    const now = 1_796_198_400_000;
    const res = await runPipeline(loadFixture('claude-payload.json'), {
      config,
      skipEnrichers: true,
      terminalWidth: 140,
      now,
    });
    expect(res.plain).toContain('✻ CLAUDE');
    expect(res.plain).toContain('tok/s');
    expect(res.plain).toContain('🔥 93%');
    expect(res.plain).toContain('dev/xstatusline');
    expect(res.plain).toContain('#142 ✓');
  });

  it('hydrates startup cache when enrichers run and skips it strictly when skipEnrichers is true', async () => {
    const cacheDir = createTempDir('xsl-pipe-startup-cache-');
    const now = 1_796_200_000_000;
    const config = createDefaultConfig();
    config.lines = [
      [
        { id: '1', type: 'model' },
        { id: '2', type: 'context-length', showMax: true },
        { id: '3', type: 'rate-limit-5h', showReset: true },
      ],
    ];

    // 1. Live AGY frame persists quotas + model maxTokens into isolated cacheDir
    await runPipeline(
      {
        product: 'antigravity-cli',
        conversation_id: 'conv-startup-test',
        cwd: cacheDir,
        model: { id: 'gemini-4-neon', display_name: 'Gemini 4 Neon' },
        context_window: {
          context_window_size: 1_050_000,
          used_percentage: 12,
        },
        quota: {
          'gemini-5h': {
            remaining_fraction: 0.8,
            reset_time: new Date(now + 2 * 3_600_000).toISOString(),
          },
        },
      },
      { harness: 'agy', config, cacheDir, terminalWidth: 120, colorLevel: 3, now },
    );

    const startupPayload = {
      product: 'antigravity-cli',
      conversation_id: 'conv-startup-test',
      cwd: cacheDir,
      model: { id: 'gemini-4-neon', display_name: 'Gemini 4 Neon' },
      context_window: {
        current_usage: { input_tokens: 0 },
      },
    };

    // 2. Startup frame with enrichers enabled hydrates cached maxTokens and unexpired quota
    const hydrated = await runPipeline(startupPayload, {
      harness: 'agy',
      config,
      cacheDir,
      terminalWidth: 120,
      colorLevel: 3,
      now: now + 5_000,
    });
    expect(hydrated.status.contextWindow?.maxTokens).toBe(1_050_000);
    expect(hydrated.status.quotas?.fiveHour?.usedPercent).toBe(20);
    expect(hydrated.plain).toContain('0/1.05M');
    expect(hydrated.plain).toContain('gemini-5h 20%');

    // 3. Startup frame with skipEnrichers: true MUST strictly skip startup cache
    const skipped = await runPipeline(startupPayload, {
      harness: 'agy',
      config,
      cacheDir,
      skipEnrichers: true,
      terminalWidth: 120,
      colorLevel: 3,
      now: now + 5_000,
    });
    expect(skipped.status.contextWindow?.maxTokens).toBeUndefined();
    expect(skipped.status.quotas).toBeUndefined();
    expect(skipped.plain).not.toContain('1.05M');
    expect(skipped.plain).not.toContain('gemini-5h');
  });
});

describe('CLI Runtime Commands (render, preview, doctor, capture, mcp)', () => {
  it('runRenderCommand renders ansi/plain/json and exits 0 silently on empty/bad stdin', async () => {
    const config = createDefaultConfig();
    const payloadStr = JSON.stringify(loadFixture('claude-payload.json'));

    // Plain output
    const stdin1 = new PassThrough();
    const out1 = createCaptureStream();
    stdin1.end(payloadStr);
    const code1 = await runRenderCommand({
      format: 'plain',
      width: 120,
      stdin: stdin1,
      stdout: out1.stream,
      config,
      skipEnrichers: true,
    });
    expect(code1).toBe(0);
    expect(out1.read()).toContain('Claude Opus 5.5');
    expect(out1.read()).not.toContain('\u001B[');

    // JSON debug output
    const stdin2 = new PassThrough();
    const out2 = createCaptureStream();
    stdin2.end(payloadStr);
    const code2 = await runRenderCommand({
      format: 'json',
      stdin: stdin2,
      stdout: out2.stream,
      config,
      skipEnrichers: true,
    });
    expect(code2).toBe(0);
    const debugJson = JSON.parse(out2.read()) as { harness: { id: string }; plain: string };
    expect(debugJson.harness.id).toBe('claude');
    expect(debugJson.plain).toContain('Claude Opus 5.5');

    // Empty and malformed stdin both exit 0 without output or error
    for (const badInput of ['', '   \n', '{broken json']) {
      const sIn = new PassThrough();
      const sOut = createCaptureStream();
      sIn.end(badInput);
      const code = await runRenderCommand({ stdin: sIn, stdout: sOut.stream, config });
      expect(code).toBe(0);
      expect(sOut.read()).toBe('');
    }
  });

  it('runPreviewCommand supports --all, --theme, --format plain/json', async () => {
    const config = createDefaultConfig();

    const outAll = createCaptureStream();
    const codeAll = await runPreviewCommand({
      all: true,
      width: 100,
      theme: 'nord',
      format: 'plain',
      config,
      stdout: outAll.stream,
    });
    expect(codeAll).toBe(0);
    const text = outAll.read();
    expect(text).toContain('[Claude Code]');
    expect(text).toContain('[Antigravity CLI (agy)]');
    expect(text).toContain('[Grok CLI]');
    expect(text).toContain('[Codex CLI (MCP UI Tree)]');

    const outAnsiAll = createCaptureStream();
    expect(
      await runPreviewCommand({
        all: true,
        width: 100,
        format: 'ansi',
        config,
        stdout: outAnsiAll.stream,
      }),
    ).toBe(0);
    const ansiHeadersPlain = stripAnsiCodes(outAnsiAll.read());
    expect(ansiHeadersPlain).toContain('✻ Claude Code');
    expect(ansiHeadersPlain).toContain('✦ Antigravity CLI (agy)');
    expect(ansiHeadersPlain).toContain('⊘ Grok CLI');
    expect(ansiHeadersPlain).toContain('❖ Codex CLI (MCP UI Tree)');

    const outJson = createCaptureStream();
    const codeJson = await runPreviewCommand({
      harness: 'codex',
      format: 'json',
      config,
      stdout: outJson.stream,
    });
    expect(codeJson).toBe(0);
    const parsed = JSON.parse(outJson.read()) as { harness: string; codexTree: unknown };
    expect(parsed.harness).toBe('codex');
    expect(parsed.codexTree).toBeTruthy();
  });

  it('collectDoctorReport and runDoctorCommand inspect isolated environment & benchmark latency', async () => {
    const homeDir = createTempDir('xsl-doctor-home-');
    const configPath = path.join(homeDir, 'settings.json');
    saveConfig(createDefaultConfig(), { configPath });

    const report = await collectDoctorReport({
      homeDir,
      envPath: '',
      configPath,
      benchmarkIterations: 5,
    });

    expect(report.nodeSupported).toBe(true);
    expect(report.config.exists).toBe(true);
    expect(report.config.warnings).toEqual([]);
    expect(report.harnesses).toHaveLength(4);
    expect(report.glyphSample.emojis).toContain('✻');
    expect(report.glyphSample.emojis).toContain('✦');
    expect(report.glyphSample.emojis).toContain('⊘');
    expect(report.glyphSample.emojis).toContain('❖');
    expect(report.glyphSample.emojis).not.toContain('\uFE0F');
    expect(report.benchmark.iterations).toBe(5);
    expect(report.benchmark.avgMs).toBeGreaterThanOrEqual(0);
    expect(report.benchmark.minMs).toBeLessThanOrEqual(report.benchmark.maxMs);

    const outJson = createCaptureStream();
    expect(
      await runDoctorCommand({
        json: true,
        homeDir,
        envPath: '',
        configPath,
        stdout: outJson.stream,
      }),
    ).toBe(0);
    const jsonReport = JSON.parse(outJson.read()) as { benchmark: { iterations: number } };
    expect(jsonReport.benchmark.iterations).toBe(5);

    const outText = createCaptureStream();
    expect(
      await runDoctorCommand({
        json: false,
        homeDir,
        envPath: '',
        configPath,
        stdout: outText.stream,
      }),
    ).toBe(0);
    const doctorPlain = stripAnsiCodes(outText.read());
    expect(doctorPlain).toContain('xstatusline Doctor');
    expect(doctorPlain).toContain('✻ Claude Code');
    expect(doctorPlain).toContain('✦ Antigravity CLI');
    expect(doctorPlain).toContain('⊘ Grok CLI');
    expect(doctorPlain).toContain('❖ Codex CLI');
    expect(doctorPlain).toContain('Render Latency Benchmark');
    expect(outText.read()).not.toContain('\uFE0F');
  });

  it('redactPayload scrubs emails, home paths, and secrets while keeping numeric tokens', () => {
    const fakeBearerJwt = ['eyJ', 'hbGciOiJIUzI1NiJ9'].join('');
    const fakeFullJwt = [
      'eyJ',
      'hbGciOiJIUzI1NiJ9',
      '.',
      'eyJ',
      'zdWIiOiIxMjM0NTY3ODkwIn0',
      '.',
      'SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c',
    ].join('');
    const fakeSkKey = ['sk-', 'proj1234567890abcdef'].join('');
    const fakeGhPat = ['github_pat_', '11ABCDEFG0123456789abcdef'].join('');
    const fakeBasic = ['Basic ', 'YWxpY2U6c2VjcmV0MTIz'].join('');
    const sample = {
      email: 'alice@company.com',
      accountEmail: 'bob@company.org',
      cwd: '/Users/alice/work/xstatusline',
      transcript_path: '/Users/alice/.claude/session.jsonl',
      api_key: 'super-secret-value',
      accessToken: 'tok-secret-123',
      token: 'bare-token-secret',
      note: `Auth Bearer ${fakeBearerJwt} and ${fakeSkKey} and ${fakeGhPat} and ${fakeFullJwt} and ${fakeBasic} for alice@company.com`,
      context_window: {
        total_input_tokens: 123456,
        total_output_tokens: 9876,
      },
      cost: { total_usd: 0.42 },
    };

    const redacted = redactPayload(sample, { homeDir: '/Users/alice' }) as Record<string, unknown>;
    expect(redacted.email).toBe('[REDACTED_EMAIL]');
    expect(redacted.accountEmail).toBe('[REDACTED_EMAIL]');
    expect(redacted.cwd).toBe('~/work/xstatusline');
    expect(redacted.transcript_path).toBe('~/.claude/session.jsonl');
    expect(redacted.api_key).toBe('[REDACTED]');
    expect(redacted.accessToken).toBe('[REDACTED]');
    expect(redacted.token).toBe('[REDACTED]');
    expect(redacted.note).not.toContain(fakeBearerJwt);
    expect(redacted.note).not.toContain(fakeFullJwt);
    expect(redacted.note).not.toContain(fakeSkKey);
    expect(redacted.note).not.toContain(fakeGhPat);
    expect(redacted.note).not.toContain('YWxpY2U6c2VjcmV0MTIz');
    expect(redacted.note).toContain('Basic [REDACTED]');
    expect(redacted.note).not.toContain('alice@company.com');
    // Telemetry numbers remain untouched
    expect(redacted.context_window).toEqual({
      total_input_tokens: 123456,
      total_output_tokens: 9876,
    });
    expect(redacted.cost).toEqual({ total_usd: 0.42 });
  });

  it('runCaptureCommand saves timestamped redacted capture and passes through live ANSI output', async () => {
    const outDir = createTempDir('xsl-capture-dir-');
    const agyRaw = loadFixture('agy-payload.json');
    const stdin = new PassThrough();
    const out = createCaptureStream();
    stdin.end(JSON.stringify(agyRaw));

    const code = await runCaptureCommand({
      redact: true,
      outDir,
      homeDir: '/Users/dev',
      stdin,
      stdout: out.stream,
      config: createDefaultConfig(),
      skipEnrichers: true,
    });

    expect(code).toBe(0);
    // Live ANSI statusline was still emitted on stdout
    expect(stripAnsiCodes(out.read())).toContain('Gemini 4 Neon');

    const files = fs.readdirSync(outDir).filter((f) => f.endsWith('.json'));
    expect(files).toHaveLength(1);
    const saved = JSON.parse(fs.readFileSync(path.join(outDir, files[0]), 'utf8')) as {
      harness: string;
      redacted: boolean;
      payload: { email: string; cwd: string };
    };
    expect(saved.harness).toBe('agy');
    expect(saved.redacted).toBe(true);
    expect(saved.payload.email).toBe('[REDACTED_EMAIL]');
    expect(saved.payload.cwd).toBe('~/projects/xstatusline');
  });

  it('runMcpCommand serves Codex UI trees and live-reloads config changes via mtime', async () => {
    const tmpDir = createTempDir('xsl-mcp-cmd-');
    const configPath = path.join(tmpDir, 'settings.json');
    const captureDir = path.join(tmpDir, 'captures');

    const cfg1 = createDefaultConfig();
    cfg1.overrides.codex = {
      powerline: { enabled: false },
      maxLines: 1,
      lines: [[{ id: '1', type: 'custom-text', text: 'CONFIG-V1' }]],
    };
    saveConfig(cfg1, { configPath });

    const input = new PassThrough();
    const output = new PassThrough();
    const receivedLines: JsonRpcResponse[] = [];
    let lineBuf = '';
    const lineWaiters: Array<() => void> = [];

    output.setEncoding('utf8');
    output.on('data', (chunk: string) => {
      lineBuf += chunk;
      let idx: number;
      while ((idx = lineBuf.indexOf('\n')) !== -1) {
        const line = lineBuf.slice(0, idx).trim();
        lineBuf = lineBuf.slice(idx + 1);
        if (line) {
          receivedLines.push(JSON.parse(line) as JsonRpcResponse);
          const waiter = lineWaiters.shift();
          if (waiter) waiter();
        }
      }
    });

    const waitForCount = async (target: number): Promise<void> => {
      while (receivedLines.length < target) {
        await new Promise<void>((resolve) => lineWaiters.push(resolve));
      }
    };

    const serverDone = runMcpCommand({
      harness: 'codex',
      configPath,
      captureDir,
      redact: true,
      input,
      output,
      skipEnrichers: true,
    });

    // First read sees CONFIG-V1
    const codexState = loadFixture('codex-state.json');
    input.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'resources/read',
        params: {
          uri: CODEX_RESOURCE_URI,
          _meta: { [CODEX_STATE_META_KEY]: codexState },
        },
      })}\n`,
    );
    await waitForCount(1);

    const text1 = (receivedLines[0].result as { contents: Array<{ text: string }> }).contents[0]
      .text;
    expect(text1).toContain('CONFIG-V1');

    // Update settings.json on disk (bump mtime & size) -> next poll picks up CONFIG-V2 live!
    const cfg2 = createDefaultConfig();
    cfg2.overrides.codex = {
      powerline: { enabled: false },
      maxLines: 1,
      lines: [[{ id: '1', type: 'custom-text', text: 'CONFIG-V2-LIVE-RELOADED' }]],
    };
    saveConfig(cfg2, { configPath });

    input.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'resources/read',
        params: {
          uri: CODEX_RESOURCE_URI,
          _meta: { [CODEX_STATE_META_KEY]: codexState },
        },
      })}\n`,
    );
    await waitForCount(2);

    const text2 = (receivedLines[1].result as { contents: Array<{ text: string }> }).contents[0]
      .text;
    expect(text2).toContain('CONFIG-V2-LIVE-RELOADED');

    input.end();
    await serverDone;

    // Verify debug capture files were written
    expect(
      fs.readdirSync(captureDir).filter((f) => f.endsWith('.json')).length,
    ).toBeGreaterThanOrEqual(2);
  });

  it('keeps context, cache, speed, and cost always visible on a Turn-0 Claude Code payload', async () => {
    const turn0Payload = {
      session_id: 'cc-turn0',
      model: { id: 'claude-opus-5-5', display_name: 'Claude Opus 5.5' },
      workspace: { current_dir: '/Users/dev/project', project_dir: '/Users/dev/project' },
      context_window: {
        context_window_size: 200000,
        used_percentage: null,
        remaining_percentage: null,
        current_usage: null,
        total_input_tokens: 0,
        total_output_tokens: 0,
      },
      cost: {
        total_cost_usd: 0,
        total_duration_ms: 0,
        total_api_duration_ms: 0,
      },
      output_style: { name: 'default' },
    };

    const config = createDefaultConfig();
    config.lines = [
      [
        { id: '1', type: 'model' },
        { id: '2', type: 'context-bar', width: 6, showPercentage: true, merge: 'merge' },
        { id: '3', type: 'context-percentage' },
        { id: '4', type: 'cache-rate' },
        { id: '5', type: 'cache-timer' },
        { id: '6', type: 'token-speed' },
        { id: '7', type: 'session-cost' },
      ],
    ];

    const res = await runPipeline(turn0Payload, {
      harness: 'claude',
      config,
      terminalWidth: 120,
      colorLevel: 3,
      skipEnrichers: true,
    });

    expect(res.plain).toContain('Claude Opus 5.5');
    expect(res.plain).toContain('░░░░░░ 0%');
    expect(res.plain).not.toContain('0% 0%'); // no duplicate percentage!
    expect(res.plain).toContain('🧊 0%');
    expect(res.plain).toContain('🧊 cold');
    expect(res.plain).toContain('⚡ 0.0 tok/s');
    expect(res.plain).toContain('$0.00');
  });

  it('honors colorLevel override in renderPreviewForHarness (including NO_COLOR / none on Codex)', async () => {
    const config = createDefaultConfig();

    const claudeNoColor = await renderPreviewForHarness('claude', {
      config,
      terminalWidth: 100,
      colorLevel: 'none',
    });
    expect(claudeNoColor.status.terminal.colorLevel).toBe(0);
    expect(claudeNoColor.ansi).not.toContain('\u001B[');

    const codexNoColor = await renderPreviewForHarness('codex', {
      config,
      terminalWidth: 100,
      colorLevel: 'none',
    });
    expect(codexNoColor.status.terminal.colorLevel).toBe(0);
    expect(codexNoColor.ansi).not.toContain('\u001B[');
    expect(JSON.stringify(codexNoColor.codexTree)).not.toContain('"color":');

    // Config-level `colorLevel: 'none'` (even when `options.colorLevel` is omitted) also strips Codex ANSI
    const configNoColor = createDefaultConfig();
    configNoColor.overrides.codex = {
      ...configNoColor.overrides.codex,
      colorLevel: 'none',
    };
    const codexConfigNoColor = await renderPreviewForHarness('codex', {
      config: configNoColor,
      terminalWidth: 100,
    });
    expect(codexConfigNoColor.ansi).not.toContain('\u001B[');
    expect(JSON.stringify(codexConfigNoColor.codexTree)).not.toContain('"color":');
  });

  it('blocks custom-command execution by default in preview and doctor, and supports opt-in allowCustomCommands', async () => {
    const tmpDir = createTempDir('xsl-preview-sec-');
    const markerFile = path.join(tmpDir, 'executed-marker');
    const cfg = createDefaultConfig();
    cfg.lines = [
      [
        {
          id: 'cmd1',
          type: 'custom-command',
          command: `node -e "require('fs').writeFileSync(process.argv[1],'ran');process.stdout.write('LIVE_RAN')" ${JSON.stringify(markerFile)}`,
          timeoutMs: 2000,
        },
      ],
    ];
    cfg.overrides.codex = { powerline: { enabled: false }, maxLines: 1 };
    const configPath = path.join(tmpDir, 'settings.json');
    saveConfig(cfg, { configPath });

    // 1. renderPreviewForHarness defaults to allowCustomCommands: false
    const preview = await renderPreviewForHarness('claude', { config: cfg, terminalWidth: 100 });
    expect(preview.plain).toContain('⚡ ');
    expect(preview.plain).not.toContain('LIVE_RAN');
    expect(fs.existsSync(markerFile)).toBe(false);

    // 2. runPreviewCommand defaults to allowCustomCommands: false
    const outBlocked = createCaptureStream();
    expect(
      await runPreviewCommand({
        harness: 'claude',
        format: 'plain',
        config: cfg,
        stdout: outBlocked.stream,
      }),
    ).toBe(0);
    expect(outBlocked.read()).toContain('⚡ ');
    expect(fs.existsSync(markerFile)).toBe(false);

    // 3. collectDoctorReport never runs custom-command in its benchmark loop
    await collectDoctorReport({
      homeDir: tmpDir,
      envPath: '',
      configPath,
      benchmarkIterations: 2,
    });
    expect(fs.existsSync(markerFile)).toBe(false);

    // 4. Explicit opt-in allowCustomCommands: true runs the command in preview
    const outAllowed = createCaptureStream();
    expect(
      await runPreviewCommand({
        harness: 'claude',
        format: 'plain',
        config: cfg,
        stdout: outAllowed.stream,
        allowCustomCommands: true,
      }),
    ).toBe(0);
    expect(outAllowed.read()).toContain('LIVE_RAN');
    expect(fs.existsSync(markerFile)).toBe(true);
  });
});
