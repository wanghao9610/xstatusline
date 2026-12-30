import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runCli } from '../src/cli.js';
import { redactPayload, runCaptureCommand } from '../src/commands/capture-cmd.js';
import { collectDoctorReport, runDoctorCommand } from '../src/commands/doctor-cmd.js';
import { runHookCommand } from '../src/commands/hook-cmd.js';
import { runMcpCommand } from '../src/commands/mcp-cmd.js';
import { runPreviewCommand } from '../src/commands/preview-cmd.js';
import { runRenderCommand } from '../src/commands/render-cmd.js';
import { createDefaultConfig } from '../src/config/defaults.js';
import { saveConfig } from '../src/config/store.js';
import { runPipeline } from '../src/core/pipeline.js';
import { renderPreviewForHarness } from '../src/core/preview-pipeline.js';
import { PRIMARY_HARNESS_IDS } from '../src/core/types.js';
import { writeCache } from '../src/enrichers/cache.js';
import { getClaudeSkillsFilePath } from '../src/enrichers/claude-hooks.js';
import { getUsageHistoryFilePath } from '../src/enrichers/usage-history.js';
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
    const cacheDir = createTempDir('xsl-pipe-git-cache-');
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
      { config: createDefaultConfig(), terminalWidth: 120, cacheDir },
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
    expect(report.harnesses).toHaveLength(5);
    expect(report.glyphSample.emojis).toContain('✻');
    expect(report.glyphSample.emojis).toContain('✦');
    expect(report.glyphSample.emojis).toContain('⊘');
    expect(report.glyphSample.emojis).toContain('❖');
    expect(report.glyphSample.emojis).toContain('π');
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

describe('Phase 2b Pipeline Wiring: Strict Lazy Gating, Config Error Badge & --hook Dispatch', () => {
  it('strictly gates Phase 2 enrichers on active widgets, honors skipEnrichers, and hydrates all active widgets', async () => {
    const tmpRoot = createTempDir('xsl-p2b-lazy-');
    const cacheDir = path.join(tmpRoot, 'cache');
    const claudeConfigDir = path.join(tmpRoot, 'claude-cfg');
    const projectDir = path.join(tmpRoot, 'project');
    fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(claudeConfigDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(projectDir, '.claude'), { recursive: true, mode: 0o700 });

    const now = 1_796_300_000_000;
    const sessionId = 'sess-lazy-gate-42';

    // 1. Seed local Claude layered settings (voiceEnabled, remoteControlEnabled, sandbox)
    fs.writeFileSync(
      path.join(projectDir, '.claude', 'settings.json'),
      JSON.stringify({
        sandbox: { enabled: true },
        voiceEnabled: true,
        remoteControlEnabled: true,
      }),
      'utf8',
    );

    // 2. Seed Claude transcript with a compact_boundary event
    const transcriptPath = path.join(tmpRoot, 'transcript.jsonl');
    fs.writeFileSync(
      transcriptPath,
      [
        JSON.stringify({
          type: 'user',
          timestamp: new Date(now - 60_000).toISOString(),
          message: { role: 'user', content: 'start' },
        }),
        JSON.stringify({
          type: 'system',
          subtype: 'compact_boundary',
          timestamp: new Date(now - 30_000).toISOString(),
          compactMetadata: { trigger: 'auto', preTokens: 160_000, postTokens: 40_000 },
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    // 3. Seed skills hook state via runHookCommand
    const hookIn = new PassThrough();
    hookIn.end(
      JSON.stringify({
        hook_event_name: 'PreToolUse',
        session_id: sessionId,
        tool_name: 'Skill',
        tool_input: { skill: 'review-pr' },
      }),
    );
    expect(await runHookCommand({ stdin: hookIn, cacheDir, now })).toBe(0);

    // 4. Seed fresh claude-status cache
    fs.writeFileSync(
      path.join(cacheDir, 'claude-status.json'),
      JSON.stringify({
        fetchedAt: now - 10_000,
        indicator: 'minor',
        description: 'Partial Degradation',
        history: ['none', 'none', 'minor', 'none', 'none', 'none', 'none', 'none'],
      }),
      'utf8',
    );

    // 5. Seed fresh review + CI cache for github.com:dev/xstatusline:feat/lazy
    writeCache(
      'review',
      'github:github.com:dev/xstatusline:feat/lazy',
      {
        pr: {
          number: 321,
          url: 'https://github.com/dev/xstatusline/pull/321',
          reviewState: 'APPROVED',
          ciChecks: { state: 'passing', failing: 0, pending: 0, success: 4 },
        },
      },
      60_000,
      { cacheDir, now },
    );

    const rawPayload = {
      session_id: sessionId,
      transcript_path: transcriptPath,
      cwd: projectDir,
      output_style: { name: 'default' },
      model: { id: 'claude-opus-5-5', display_name: 'Claude Opus 5.5' },
      cost: {
        total_cost_usd: 0.42,
        total_duration_ms: 120_000,
        total_api_duration_ms: 25_000,
      },
      context_window: {
        total_input_tokens: 80_000,
        total_output_tokens: 12_000,
        context_window_size: 200_000,
        used_percentage: 20,
        current_usage: {
          input_tokens: 10_000,
          output_tokens: 2_000,
          cache_read_input_tokens: 30_000,
          cache_creation_input_tokens: 0,
        },
      },
      workspace: {
        current_dir: projectDir,
        project_dir: projectDir,
        repo: { host: 'github.com', owner: 'dev', name: 'xstatusline' },
      },
      worktree: {
        name: 'lazy-wt',
        path: projectDir,
        branch: 'feat/lazy',
      },
      rate_limits: {
        five_hour: {
          used_percentage: 60,
          resets_at: Math.floor((now + 2 * 3_600_000) / 1000),
        },
        seven_day_sonnet: {
          used_percentage: 35,
          resets_at: Math.floor((now + 4 * 86_400_000) / 1000),
        },
      },
    };

    const prevClaudeDir = process.env.CLAUDE_CONFIG_DIR;
    const prevNoNet = process.env.XSTATUSLINE_NO_NETWORK;
    process.env.CLAUDE_CONFIG_DIR = claudeConfigDir;
    process.env.XSTATUSLINE_NO_NETWORK = '1';
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    try {
      // A. Widgets ABSENT -> zero Phase 2 enricher invocations even though caches exist on disk!
      const minimalConfig = createDefaultConfig();
      minimalConfig.lines = [
        [
          { id: '1', type: 'model' },
          { id: '2', type: 'cwd' },
        ],
      ];
      const gatedRes = await runPipeline(rawPayload, {
        harness: 'claude',
        config: minimalConfig,
        cacheDir,
        terminalWidth: 140,
        now,
      });
      expect(gatedRes.status.harness.serviceStatus).toBeUndefined();
      expect(gatedRes.status.vcs?.pr).toBeUndefined();
      expect(gatedRes.status.session.skills).toBeUndefined();
      expect(gatedRes.status.session.voiceEnabled).toBeUndefined();
      expect(gatedRes.status.session.remoteControlEnabled).toBeUndefined();
      expect(gatedRes.status.sandbox).toBeUndefined();
      expect(gatedRes.status.session.compactionDetails).toBeUndefined();
      expect(fetchSpy).not.toHaveBeenCalled();

      // B. Widgets ACTIVE -> every gated enricher runs and populates its widget end-to-end!
      const fullConfig = createDefaultConfig();
      fullConfig.lines = [
        [
          { id: '1', type: 'claude-status' },
          { id: '2', type: 'model-quota', bucket: 'sonnet' },
          { id: '3', type: 'skills' },
          { id: '4', type: 'voice-status' },
          { id: '5', type: 'remote-control' },
          { id: '6', type: 'sandbox' },
          { id: '7', type: 'compaction-count', showTriggers: true, showReclaimed: true },
          { id: '8', type: 'git-ci-status' },
          { id: '9', type: 'quota-timer', window: '5h', metric: 'forecast' },
        ],
      ];
      const activeRes = await runPipeline(rawPayload, {
        harness: 'claude',
        config: fullConfig,
        cacheDir,
        terminalWidth: 200,
        now,
      });
      expect(activeRes.status.harness.serviceStatus?.indicator).toBe('minor');
      expect(activeRes.status.quotas?.modelQuotas?.sonnet?.usedPercent).toBe(35);
      expect(activeRes.status.session.skills?.current).toBe('review-pr');
      expect(activeRes.status.session.voiceEnabled).toBe(true);
      expect(activeRes.status.session.remoteControlEnabled).toBe(true);
      expect(activeRes.status.sandbox?.enabled).toBe(true);
      expect(activeRes.status.session.compactionDetails).toMatchObject({
        auto: 1,
        reclaimedTokens: 120_000,
      });
      expect(activeRes.status.vcs?.pr?.ciChecks).toEqual({
        state: 'passing',
        failing: 0,
        pending: 0,
        success: 4,
      });
      expect(activeRes.plain).toContain('minor');
      expect(activeRes.plain).toContain('sonnet 35%');
      expect(activeRes.plain).toContain('review-pr');
      expect(activeRes.plain).toContain('Voice: on');
      expect(activeRes.plain).toContain('Remote: on');
      expect(activeRes.plain).toContain('sandbox');
      expect(activeRes.plain).toContain('1 compact (1 auto) -120k');
      expect(activeRes.plain).toContain('✓4');
      expect(activeRes.plain).toContain('→100%');
      // 5h rolling history file was recorded in isolated cacheDir
      expect(fs.existsSync(getUsageHistoryFilePath({ cacheDir, claudeConfigDir }))).toBe(true);
      expect(fetchSpy).not.toHaveBeenCalled();

      // C. skipEnrichers: true skips ALL enrichers even when all widgets are active
      const skippedRes = await runPipeline(rawPayload, {
        harness: 'claude',
        config: fullConfig,
        cacheDir,
        skipEnrichers: true,
        terminalWidth: 200,
        now,
      });
      expect(skippedRes.status.harness.serviceStatus).toBeUndefined();
      expect(skippedRes.status.session.skills).toBeUndefined();
      expect(skippedRes.status.session.voiceEnabled).toBeUndefined();
      expect(skippedRes.status.vcs?.pr).toBeUndefined();
    } finally {
      fetchSpy.mockRestore();
      if (prevClaudeDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = prevClaudeDir;
      if (prevNoNet === undefined) delete process.env.XSTATUSLINE_NO_NETWORK;
      else process.env.XSTATUSLINE_NO_NETWORK = prevNoNet;
    }
  });

  it('blocks all network calls under XSTATUSLINE_NO_NETWORK=1 with graceful widget degradation', async () => {
    const tmpRoot = createTempDir('xsl-p2b-nonet-');
    const cacheDir = path.join(tmpRoot, 'cache');
    const claudeConfigDir = path.join(tmpRoot, 'claude-cfg');
    fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(claudeConfigDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(claudeConfigDir, '.credentials.json'),
      JSON.stringify({ claudeAiOauth: { accessToken: 'tok', refreshToken: 'ref' } }),
      'utf8',
    );

    const prevClaudeDir = process.env.CLAUDE_CONFIG_DIR;
    const prevNoNet = process.env.XSTATUSLINE_NO_NETWORK;
    process.env.CLAUDE_CONFIG_DIR = claudeConfigDir;
    process.env.XSTATUSLINE_NO_NETWORK = '1';
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    try {
      const cfg = createDefaultConfig();
      cfg.lines = [
        [
          { id: '1', type: 'model' },
          { id: '2', type: 'claude-status' },
          { id: '3', type: 'git-ci-status' },
        ],
      ];

      const res = await runPipeline(
        {
          session_id: 'sess-nonet',
          cwd: tmpRoot,
          output_style: { name: 'default' },
          model: { id: 'claude-opus-5-5', display_name: 'Claude Opus 5.5' },
          workspace: {
            current_dir: tmpRoot,
            repo: { host: 'github.com', owner: 'dev', name: 'xstatusline' },
          },
          worktree: { name: 'wt', path: tmpRoot, branch: 'main' },
        },
        { harness: 'claude', config: cfg, cacheDir, terminalWidth: 120 },
      );

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(res.status.harness.serviceStatus).toEqual({ indicator: '?' });
      expect(res.plain).toContain('?');
      expect(res.status.vcs?.pr).toBeUndefined();
    } finally {
      fetchSpy.mockRestore();
      if (prevClaudeDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = prevClaudeDir;
      if (prevNoNet === undefined) delete process.env.XSTATUSLINE_NO_NETWORK;
      else process.env.XSTATUSLINE_NO_NETWORK = prevNoNet;
    }
  });

  it('surfaces [! config error] badge in ANSI, plain, and Codex UI Tree when settings.json is corrupt without overwriting it', async () => {
    const tmpDir = createTempDir('xsl-p2b-corrupt-');
    const corruptPath = path.join(tmpDir, 'settings.json');
    const brokenContent = '{ "theme": "monokai", invalid json';
    fs.writeFileSync(corruptPath, brokenContent, 'utf8');

    const prevConfigEnv = process.env.XSTATUSLINE_CONFIG;
    process.env.XSTATUSLINE_CONFIG = corruptPath;

    try {
      // 1. Direct runPipeline without options.config reads corrupt XSTATUSLINE_CONFIG
      const claudeRes = await runPipeline(loadFixture('claude-payload.json'), {
        skipEnrichers: true,
        terminalWidth: 120,
        colorLevel: 3,
      });
      expect(claudeRes.configWarnings?.length).toBeGreaterThan(0);
      expect(stripAnsiCodes(claudeRes.ansi)).toContain('[! config error]');
      expect(claudeRes.plain).toContain('[! config error]');

      // 2. Codex UI Tree also receives [! config error] badge
      const codexRes = await runPipeline(loadFixture('codex-state.json'), {
        skipEnrichers: true,
        terminalWidth: 120,
        colorLevel: 3,
      });
      expect(JSON.stringify(codexRes.codexTree)).toContain('[! config error]');

      // 3. runRenderCommand with explicit --config path surfaces [! config error] too
      const stdin = new PassThrough();
      const stdout = createCaptureStream();
      stdin.end(JSON.stringify(loadFixture('claude-payload.json')));
      const code = await runRenderCommand({
        configPath: corruptPath,
        format: 'ansi',
        width: 120,
        colorLevel: 3,
        stdin,
        stdout: stdout.stream,
        skipEnrichers: true,
      });
      expect(code).toBe(0);
      expect(stripAnsiCodes(stdout.read())).toContain('[! config error]');

      // 4. Corrupt file on disk was NOT overwritten
      expect(fs.readFileSync(corruptPath, 'utf8')).toBe(brokenContent);
    } finally {
      if (prevConfigEnv === undefined) delete process.env.XSTATUSLINE_CONFIG;
      else process.env.XSTATUSLINE_CONFIG = prevConfigEnv;
    }
  });

  it('handles --hook, hook subcommand, and silent piped hook dispatch in render-cmd with zero stdout', async () => {
    const cacheDir = createTempDir('xsl-p2b-hook-');
    const now = 1_796_310_000_000;
    const sessionId = 'sess-hook-dispatch-99';

    // 1. runHookCommand records PreToolUse Skill payload and returns 0 silently
    const hookIn1 = new PassThrough();
    hookIn1.end(
      JSON.stringify({
        hook_event_name: 'PreToolUse',
        session_id: sessionId,
        tool_name: 'Skill',
        tool_input: { skill: 'deploy-check' },
      }),
    );
    expect(await runHookCommand({ stdin: hookIn1, cacheDir, now })).toBe(0);
    const skillsPath = getClaudeSkillsFilePath(sessionId, { cacheDir });
    expect(skillsPath).toBeTruthy();
    expect(fs.existsSync(skillsPath!)).toBe(true);
    const persisted1 = JSON.parse(fs.readFileSync(skillsPath!, 'utf8')) as {
      current?: string;
      totalCalls: number;
    };
    expect(persisted1.current).toBe('deploy-check');
    expect(persisted1.totalCalls).toBe(1);

    // 2. runHookCommand exits 0 on empty and malformed JSON
    for (const bad of ['', '   ', '{not-json']) {
      const badIn = new PassThrough();
      badIn.end(bad);
      expect(await runHookCommand({ stdin: badIn, cacheDir, now })).toBe(0);
    }

    // 3. runRenderCommand silently intercepts dispatchable hook payloads (UserPromptSubmit) with ZERO stdout
    const renderHookIn = new PassThrough();
    const renderHookOut = createCaptureStream();
    renderHookIn.end(
      JSON.stringify({
        hook_event_name: 'UserPromptSubmit',
        session_id: sessionId,
      }),
    );
    const renderHookCode = await runRenderCommand({
      stdin: renderHookIn,
      stdout: renderHookOut.stream,
      cacheDir,
      now: now + 5_000,
    });
    expect(renderHookCode).toBe(0);
    expect(renderHookOut.read()).toBe('');
    const persisted2 = JSON.parse(fs.readFileSync(skillsPath!, 'utf8')) as {
      current?: string;
      totalCalls: number;
    };
    expect(persisted2.current).toBeUndefined();
    expect(persisted2.totalCalls).toBe(1);

    // 4. CLI routing for `hook --help` and `--hook --help` (and `--harness claude --hook --help`)
    const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      expect(await runCli(['hook', '--help'])).toBe(0);
      expect(await runCli(['--hook', '--help'])).toBe(0);
      expect(await runCli(['--harness', 'claude', '--hook', '--help'])).toBe(0);
      expect(await runCli(['help', 'hook'])).toBe(0);
    } finally {
      writeSpy.mockRestore();
    }
  });

  it('hydrates Turn-0 Claude rate-limit-5h/weekly strictly from native startup cache and never reads OAuth credentials or fetches /api/oauth/usage', async () => {
    const tmpRoot = createTempDir('xsl-turn0-claude-startup-');
    const cacheDir = path.join(tmpRoot, 'cache');
    const claudeConfigDir = path.join(tmpRoot, 'claude-cfg');
    fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(claudeConfigDir, { recursive: true, mode: 0o700 });

    const now = 1_796_391_200_000;
    const credPath = path.join(claudeConfigDir, '.credentials.json');
    fs.writeFileSync(
      credPath,
      JSON.stringify({
        claudeAiOauth: {
          accessToken: 'turn0-access-token-must-never-be-read',
          refreshToken: 'turn0-refresh-token-must-never-be-read',
        },
      }),
      'utf8',
    );
    // Idle transcript (> 10 min old) to verify idle sessions also NEVER trigger OAuth polling
    const idleTranscriptPath = path.join(tmpRoot, 'idle-transcript.jsonl');
    fs.writeFileSync(idleTranscriptPath, '', 'utf8');
    const staleMtime = new Date(now - 10 * 60_000);
    fs.utimesSync(idleTranscriptPath, staleMtime, staleMtime);

    const cfg = createDefaultConfig();
    cfg.lines = [
      [
        { id: '1', type: 'model' },
        { id: '2', type: 'flex-separator' },
        { id: '3', type: 'cwd', format: 'basename' },
        { id: '4', type: 'flex-separator' },
        { id: '5', type: 'rate-limit-5h', showReset: true },
        { id: '6', type: 'rate-limit-weekly', showReset: true },
        { id: '7', type: 'model-quota', bucket: 'sonnet' },
      ],
    ];

    const turn0Payload = {
      session_id: 'sess-turn0-claude',
      transcript_path: idleTranscriptPath,
      cwd: path.join(tmpRoot, 'STAR'),
      output_style: { name: 'concise' },
      model: { id: 'claude-opus-5-5', display_name: 'Opus 5.5' },
      effort: { level: 'xhigh' },
      context_window: {
        context_window_size: 1_000_000,
        total_input_tokens: 0,
        total_output_tokens: 0,
        used_percentage: 0,
      },
    };

    const livePayload = {
      ...turn0Payload,
      rate_limits: {
        five_hour: {
          used_percentage: 14,
          resets_at: Math.floor((now + 3 * 3_600_000) / 1000),
        },
        seven_day: {
          used_percentage: 27,
          resets_at: Math.floor((now + 5 * 86_400_000) / 1000),
        },
      },
    };

    const isolatedEnv: NodeJS.ProcessEnv = {
      CLAUDE_CONFIG_DIR: claudeConfigDir,
    };

    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('unexpected network fetch on Claude rate-limit render'));
    const readSpy = vi.spyOn(fs, 'readFileSync');
    try {
      // 1. Cold Turn-0 with idle transcript & network allowed -> zero fetch, zero .credentials.json read!
      const cold = await runPipeline(turn0Payload, {
        harness: 'claude',
        config: cfg,
        cacheDir,
        env: isolatedEnv,
        terminalWidth: 123,
        now,
      });
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(readSpy.mock.calls.some(([p]) => String(p) === credPath)).toBe(false);
      expect(fs.existsSync(path.join(cacheDir, 'claude-usage'))).toBe(false);
      expect(cold.status.quotas).toBeUndefined();

      // 2. Native live stdin payload persists to startup cache, and subsequent Turn-0 hydrates from it
      const live = await runPipeline(livePayload, {
        harness: 'claude',
        config: cfg,
        cacheDir,
        env: isolatedEnv,
        terminalWidth: 123,
        now,
      });
      expect(live.status.quotas?.fiveHour?.usedPercent).toBe(14);
      expect(live.status.quotas?.weekly?.usedPercent).toBe(27);

      const second = await runPipeline(turn0Payload, {
        harness: 'claude',
        config: cfg,
        cacheDir,
        env: isolatedEnv,
        terminalWidth: 123,
        now: now + 30_000,
      });
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(second.status.quotas?.fiveHour?.usedPercent).toBe(14);
      expect(second.status.quotas?.weekly?.usedPercent).toBe(27);
      expect(second.plain).toContain('5h 14%');
      expect(second.plain).toContain('7d 27%');

      // 3. Programmatic options.env.XDG_CACHE_HOME (without explicit cacheDir) isolates
      //    startup-cache into options.env.XDG_CACHE_HOME with zero host cache leak
      const hostXdg = createTempDir('xsl-host-xdg-');
      const optXdg = createTempDir('xsl-opt-xdg-');
      const prevHostXdg = process.env.XDG_CACHE_HOME;
      try {
        process.env.XDG_CACHE_HOME = hostXdg;
        const envSeed = await runPipeline(
          {
            ...turn0Payload,
            rate_limits: {
              five_hour: {
                used_percentage: 19,
                resets_at: Math.floor((now + 3 * 3_600_000) / 1000),
              },
              seven_day: {
                used_percentage: 31,
                resets_at: Math.floor((now + 5 * 86_400_000) / 1000),
              },
            },
          },
          {
            harness: 'claude',
            config: cfg,
            env: {
              ...isolatedEnv,
              XDG_CACHE_HOME: optXdg,
            },
            terminalWidth: 123,
            now,
          },
        );
        expect(envSeed.status.quotas?.fiveHour?.usedPercent).toBe(19);

        const envHydrated = await runPipeline(turn0Payload, {
          harness: 'claude',
          config: cfg,
          env: {
            ...isolatedEnv,
            XDG_CACHE_HOME: optXdg,
          },
          terminalWidth: 123,
          now: now + 10_000,
        });
        expect(envHydrated.status.quotas?.fiveHour?.usedPercent).toBe(19);
        expect(envHydrated.status.quotas?.weekly?.usedPercent).toBe(31);

        // Startup cache was written under optXdg/xstatusline and NEVER leaked to hostXdg
        const optFiles = fs.readdirSync(path.join(optXdg, 'xstatusline'));
        expect(optFiles.some((f) => f.startsWith('startup-') && f.endsWith('.json'))).toBe(true);
        expect(fs.existsSync(path.join(hostXdg, 'xstatusline'))).toBe(false);
      } finally {
        if (prevHostXdg === undefined) {
          delete process.env.XDG_CACHE_HOME;
        } else {
          process.env.XDG_CACHE_HOME = prevHostXdg;
        }
      }
    } finally {
      fetchSpy.mockRestore();
      readSpy.mockRestore();
    }
  });

  it('hits email-scoped warm startup cache on Turn-0 when account or Claude settings widgets are active without breaking usablePercent after transcript enrichment', async () => {
    const tmpRoot = createTempDir('xsl-turn0-account-scope-');
    const cacheDir = path.join(tmpRoot, 'cache');
    const aliceConfigDir = path.join(tmpRoot, 'claude-alice');
    const bobConfigDir = path.join(tmpRoot, 'claude-bob');
    const projectDir = path.join(tmpRoot, 'project');
    fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(aliceConfigDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(bobConfigDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(projectDir, '.claude'), { recursive: true, mode: 0o700 });

    const now = 1_796_400_000_000;

    // Seed Alice's local .claude.json email
    fs.writeFileSync(
      path.join(aliceConfigDir, '.claude.json'),
      JSON.stringify({ oauthAccount: { emailAddress: 'alice@example.com' } }),
      'utf8',
    );

    const accountQuotaCfg = createDefaultConfig();
    accountQuotaCfg.lines = [
      [
        { id: '1', type: 'model' },
        { id: '2', type: 'account', showEmail: true },
        { id: '3', type: 'rate-limit-5h', showReset: true },
        { id: '4', type: 'rate-limit-weekly', showReset: true },
      ],
    ];

    const turn0Payload = {
      session_id: 'sess-turn0-account',
      transcript_path: path.join(tmpRoot, 'nonexistent-transcript.jsonl'),
      cwd: projectDir,
      output_style: { name: 'default' },
      model: { id: 'claude-opus-5-5', display_name: 'Opus 5.5' },
      context_window: {
        context_window_size: 200_000,
        total_input_tokens: 0,
        total_output_tokens: 0,
        used_percentage: 0,
      },
    };

    const aliceEnv: NodeJS.ProcessEnv = {
      CLAUDE_CONFIG_DIR: aliceConfigDir,
      XSTATUSLINE_NO_NETWORK: '1',
    };

    // 1. Live native stdin payload with `account` + `rate-limit-5h`/`weekly` persists quotas
    //    ONLY under Alice's email-scoped key (not unscoped `quotas`).
    const first = await runPipeline(
      {
        ...turn0Payload,
        rate_limits: {
          five_hour: { used_percentage: 14, resets_at: Math.floor((now + 3 * 3_600_000) / 1000) },
          seven_day: { used_percentage: 27, resets_at: Math.floor((now + 5 * 86_400_000) / 1000) },
        },
      },
      {
        harness: 'claude',
        config: accountQuotaCfg,
        cacheDir,
        env: aliceEnv,
        terminalWidth: 140,
        now,
      },
    );
    expect(first.status.harness.accountEmail).toBe('alice@example.com');
    expect(first.status.quotas?.fiveHour?.usedPercent).toBe(14);
    expect(first.status.quotas?.weekly?.usedPercent).toBe(27);
    expect(first.plain).toContain('alice@example.com');
    expect(first.plain).toContain('5h 14%');
    expect(first.plain).toContain('7d 27%');

    const startupFiles = fs
      .readdirSync(cacheDir)
      .filter((f) => f.startsWith('startup-') && f.endsWith('.json'));
    expect(startupFiles).toHaveLength(1);
    const startupEnvelope = JSON.parse(
      fs.readFileSync(path.join(cacheDir, startupFiles[0]!), 'utf8'),
    ) as {
      value: {
        quotas?: unknown;
        quotasByScope?: Record<string, { fiveHour?: { usedPercent: number } }>;
      };
    };
    expect(startupEnvelope.value.quotas).toBeUndefined();
    const scopedKeys = Object.keys(startupEnvelope.value.quotasByScope ?? {});
    expect(scopedKeys).toHaveLength(1);
    expect(scopedKeys[0]).toMatch(/^default:[0-9a-f]{8}$/);

    // 2. On Turn-0 frame 2, Alice hits her warm email-scoped startup cache (14%/27%).
    const second = await runPipeline(turn0Payload, {
      harness: 'claude',
      config: accountQuotaCfg,
      cacheDir,
      env: aliceEnv,
      terminalWidth: 140,
      now: now + 30_000,
    });
    expect(second.status.harness.accountEmail).toBe('alice@example.com');
    expect(second.status.quotas?.fiveHour?.usedPercent).toBe(14);
    expect(second.status.quotas?.weekly?.usedPercent).toBe(27);
    expect(second.plain).toContain('alice@example.com');
    expect(second.plain).toContain('5h 14%');
    expect(second.plain).toContain('7d 27%');

    // 3. Different account (Bob via separate CLAUDE_CONFIG_DIR) sharing the same cacheDir
    //    MUST NOT falsely hit Alice's warm startup cache.
    fs.writeFileSync(
      path.join(bobConfigDir, '.claude.json'),
      JSON.stringify({ oauthAccount: { emailAddress: 'bob@example.com' } }),
      'utf8',
    );
    const bobCold = await runPipeline(turn0Payload, {
      harness: 'claude',
      config: accountQuotaCfg,
      cacheDir,
      env: { CLAUDE_CONFIG_DIR: bobConfigDir, XSTATUSLINE_NO_NETWORK: '1' },
      terminalWidth: 140,
      now: now + 35_000,
    });
    expect(bobCold.status.harness.accountEmail).toBe('bob@example.com');
    expect(bobCold.status.quotas).toBeUndefined();

    // 4. Respects `options.env.HOME` (without CLAUDE_CONFIG_DIR or explicit cacheDir) with zero fetch calls.
    const fakeHome = path.join(tmpRoot, 'fake-home');
    fs.mkdirSync(path.join(fakeHome, '.claude'), { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(fakeHome, '.claude.json'),
      JSON.stringify({ oauthAccount: { emailAddress: 'home-user@example.com' } }),
      'utf8',
    );
    const homeLivePayload = {
      ...turn0Payload,
      rate_limits: {
        five_hour: { used_percentage: 22, resets_at: Math.floor((now + 3 * 3_600_000) / 1000) },
        seven_day: { used_percentage: 33, resets_at: Math.floor((now + 5 * 86_400_000) / 1000) },
      },
    };
    const homeWarmSeed = await runPipeline(homeLivePayload, {
      harness: 'claude',
      config: accountQuotaCfg,
      env: { HOME: fakeHome, XSTATUSLINE_NO_NETWORK: '1' },
      terminalWidth: 140,
      now,
    });
    expect(homeWarmSeed.status.harness.accountEmail).toBe('home-user@example.com');

    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('unexpected network fetch on warm startup cache hit'));
    try {
      const homeTurn0 = await runPipeline(turn0Payload, {
        harness: 'claude',
        config: accountQuotaCfg,
        env: { HOME: fakeHome },
        terminalWidth: 140,
        now: now + 20_000,
      });
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(fs.existsSync(path.join(fakeHome, '.cache', 'xstatusline', 'claude-usage'))).toBe(
        false,
      );
      expect(homeTurn0.status.harness.accountEmail).toBe('home-user@example.com');
      expect(homeTurn0.status.quotas?.fiveHour?.usedPercent).toBe(22);
      expect(homeTurn0.status.quotas?.weekly?.usedPercent).toBe(33);
    } finally {
      fetchSpy.mockRestore();
    }

    // 5. Non-`account` Claude settings widget (`context-usable`) + `rate-limit-5h`/`weekly`:
    //    hits Alice's warm email-scoped startup cache AND still computes `contextWindow.usablePercent`
    //    AFTER `enrichTranscript` (100% usable ratio when `autoCompactEnabled: false` -> 40%, not 50%).
    fs.writeFileSync(
      path.join(projectDir, '.claude', 'settings.json'),
      JSON.stringify({ autoCompactEnabled: false }),
      'utf8',
    );
    const activeTranscriptPath = path.join(tmpRoot, 'active-transcript.jsonl');
    fs.writeFileSync(
      activeTranscriptPath,
      `${JSON.stringify({
        type: 'assistant',
        timestamp: new Date(now + 35_000).toISOString(),
        message: {
          id: 'msg-usable-1',
          role: 'assistant',
          usage: {
            input_tokens: 40_000,
            cache_read_input_tokens: 40_000,
            output_tokens: 1_000,
          },
        },
      })}\n`,
      'utf8',
    );

    const usableQuotaCfg = createDefaultConfig();
    usableQuotaCfg.lines = [
      [
        { id: '1', type: 'context-usable' },
        { id: '2', type: 'rate-limit-5h' },
        { id: '3', type: 'rate-limit-weekly' },
      ],
    ];
    const transcriptContextPayload = {
      session_id: 'sess-usable-check',
      transcript_path: activeTranscriptPath,
      cwd: projectDir,
      output_style: { name: 'default' },
      model: { id: 'claude-opus-5-5', display_name: 'Opus 5.5' },
      context_window: {
        context_window_size: 200_000,
      },
    };
    const usableRes = await runPipeline(transcriptContextPayload, {
      harness: 'claude',
      config: usableQuotaCfg,
      cacheDir,
      env: aliceEnv,
      terminalWidth: 140,
      now: now + 40_000,
    });
    expect(usableRes.status.quotas?.fiveHour?.usedPercent).toBe(14);
    expect(usableRes.status.quotas?.weekly?.usedPercent).toBe(27);
    expect(usableRes.status.contextWindow?.usedTokens).toBe(80_000);
    expect(usableRes.status.contextWindow?.usedPercent).toBe(40);
    expect(usableRes.status.contextWindow?.usablePercent).toBe(40);

    // 6. `context-usable` ALSO honors `autoCompactEnabled: false` when `maxTokens` is omitted
    //    from the payload and hydrated by `enrichStartupCache` (usablePercent = 40%, not 50%!).
    const missingMaxTokensPayload = {
      session_id: 'sess-usable-hydrated-max',
      transcript_path: activeTranscriptPath,
      cwd: projectDir,
      output_style: { name: 'default' },
      model: { id: 'claude-opus-5-5', display_name: 'Opus 5.5' },
      context_window: {},
    };
    const hydratedMaxUsableRes = await runPipeline(missingMaxTokensPayload, {
      harness: 'claude',
      config: usableQuotaCfg,
      cacheDir,
      env: aliceEnv,
      terminalWidth: 140,
      now: now + 45_000,
    });
    expect(hydratedMaxUsableRes.status.contextWindow?.maxTokens).toBe(200_000);
    expect(hydratedMaxUsableRes.status.contextWindow?.usedPercent).toBe(40);
    expect(hydratedMaxUsableRes.status.contextWindow?.usablePercent).toBe(40);
  });

  it('handles email-scoped partial expiry, quota-timer, tilde CLAUDE_CONFIG_DIR, malformed .claude.json, and isolated env cache alignment', async () => {
    const tmpRoot = createTempDir('xsl-turn0-account-edge-');
    const cacheDir = path.join(tmpRoot, 'cache');
    const tildeHome = path.join(tmpRoot, 'tilde-home');
    const tildeClaudeDir = path.join(tildeHome, 'profiles', 'alice');
    fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(tildeClaudeDir, { recursive: true, mode: 0o700 });

    const now = 1_796_450_000_000;
    fs.writeFileSync(
      path.join(tildeClaudeDir, '.claude.json'),
      JSON.stringify({ oauthAccount: { emailAddress: 'tilde-alice@example.com' } }),
      'utf8',
    );

    const baseTurn0 = {
      session_id: 'sess-edge-turn0',
      transcript_path: path.join(tmpRoot, 'missing-transcript.jsonl'),
      cwd: tmpRoot,
      output_style: { name: 'default' },
      model: { id: 'claude-opus-5-5', display_name: 'Opus 5.5' },
      context_window: {
        context_window_size: 200_000,
        total_input_tokens: 0,
        total_output_tokens: 0,
        used_percentage: 0,
      },
    };

    // 1. `CLAUDE_CONFIG_DIR` with leading `~` + `options.env.HOME` + `quota-timer` (`5h`/`weekly`) + `account`
    const timerAccountCfg = createDefaultConfig();
    timerAccountCfg.lines = [
      [
        { id: '1', type: 'account', showEmail: true },
        { id: '2', type: 'quota-timer', window: '5h', metric: 'reset' },
        { id: '3', type: 'quota-timer', window: 'weekly', metric: 'reset' },
      ],
    ];
    const tildeEnv: NodeJS.ProcessEnv = {
      HOME: tildeHome,
      CLAUDE_CONFIG_DIR: '~/profiles/alice',
      XSTATUSLINE_NO_NETWORK: '1',
    };

    // Seed email-scoped startup cache via live payload (5h expires in 30s, weekly in 5d)
    await runPipeline(
      {
        ...baseTurn0,
        rate_limits: {
          five_hour: { used_percentage: 15, resets_at: Math.floor((now + 30_000) / 1000) },
          seven_day: { used_percentage: 28, resets_at: Math.floor((now + 5 * 86_400_000) / 1000) },
        },
      },
      {
        harness: 'claude',
        config: timerAccountCfg,
        cacheDir,
        env: tildeEnv,
        terminalWidth: 140,
        now,
      },
    );

    const warmTildeRes = await runPipeline(baseTurn0, {
      harness: 'claude',
      config: timerAccountCfg,
      cacheDir,
      env: tildeEnv,
      terminalWidth: 140,
      now: now + 10_000,
    });
    expect(warmTildeRes.status.harness.accountEmail).toBe('tilde-alice@example.com');
    expect(warmTildeRes.status.quotas?.fiveHour?.usedPercent).toBe(15);
    expect(warmTildeRes.status.quotas?.weekly?.usedPercent).toBe(28);

    // 2. Partial email-scoped expiry (at now + 60s, 5h expired while weekly is still valid):
    //    hydrates ONLY unexpired weekly, NOT expired 5h, with zero OAuth fallback.
    const partialRes = await runPipeline(baseTurn0, {
      harness: 'claude',
      config: timerAccountCfg,
      cacheDir,
      env: tildeEnv,
      terminalWidth: 140,
      now: now + 60_000,
    });
    expect(partialRes.status.quotas?.fiveHour).toBeUndefined();
    expect(partialRes.status.quotas?.weekly?.usedPercent).toBe(28);

    // 2b. With rate-limit-5h + rate-limit-weekly configured, missing/expired 5h renders a
    //     muted `5h --` placeholder alongside hydrated `7d 28%` (never fabricating `5h 0%`),
    //     and hides cleanly when `hideWhenEmpty: true`.
    const pairQuotaCfg = createDefaultConfig();
    pairQuotaCfg.lines = [
      [
        { id: '1', type: 'account', showEmail: true },
        { id: '2', type: 'rate-limit-5h', showReset: true },
        { id: '3', type: 'rate-limit-weekly', showReset: true },
      ],
    ];
    const partialPairRes = await runPipeline(baseTurn0, {
      harness: 'claude',
      config: pairQuotaCfg,
      cacheDir,
      env: tildeEnv,
      terminalWidth: 140,
      now: now + 60_000,
    });
    expect(partialPairRes.status.quotas?.fiveHour).toBeUndefined();
    expect(partialPairRes.status.quotas?.weekly?.usedPercent).toBe(28);
    expect(partialPairRes.plain).toContain('5h --');
    expect(partialPairRes.plain).not.toContain('5h 0%');
    expect(partialPairRes.plain).toContain('7d 28%');

    const hideEmptyPairCfg = createDefaultConfig();
    hideEmptyPairCfg.lines = [
      [
        { id: '1', type: 'account', showEmail: true },
        { id: '2', type: 'rate-limit-5h', showReset: true, hideWhenEmpty: true },
        { id: '3', type: 'rate-limit-weekly', showReset: true },
      ],
    ];
    const hideEmptyPairRes = await runPipeline(baseTurn0, {
      harness: 'claude',
      config: hideEmptyPairCfg,
      cacheDir,
      env: tildeEnv,
      terminalWidth: 140,
      now: now + 60_000,
    });
    expect(hideEmptyPairRes.plain).not.toContain('5h');
    expect(hideEmptyPairRes.plain).toContain('7d 28%');

    // 3. Malformed `.claude.json` never throws, falls back to unscoped `'default'`, and is NOT read twice
    const malformedDir = path.join(tmpRoot, 'malformed-claude');
    fs.mkdirSync(malformedDir, { recursive: true, mode: 0o700 });
    const malformedJsonPath = path.join(malformedDir, '.claude.json');
    fs.writeFileSync(malformedJsonPath, '{ corrupt json', 'utf8');
    const malformedCacheDir = path.join(tmpRoot, 'cache-malformed');
    const accountQuotaCfg = createDefaultConfig();
    accountQuotaCfg.lines = [
      [
        { id: '1', type: 'account', showEmail: true },
        { id: '2', type: 'rate-limit-5h' },
      ],
    ];
    await runPipeline(
      {
        ...baseTurn0,
        rate_limits: {
          five_hour: { used_percentage: 31, resets_at: Math.floor((now + 3_600_000) / 1000) },
        },
      },
      {
        harness: 'claude',
        config: accountQuotaCfg,
        cacheDir: malformedCacheDir,
        env: { CLAUDE_CONFIG_DIR: malformedDir, XSTATUSLINE_NO_NETWORK: '1' },
        terminalWidth: 140,
        now,
      },
    );
    const readSpy = vi.spyOn(fs, 'readFileSync');
    try {
      const malformedTurn0 = await runPipeline(baseTurn0, {
        harness: 'claude',
        config: accountQuotaCfg,
        cacheDir: malformedCacheDir,
        env: { CLAUDE_CONFIG_DIR: malformedDir, XSTATUSLINE_NO_NETWORK: '1' },
        terminalWidth: 140,
        now: now + 10_000,
      });
      expect(malformedTurn0.status.harness.accountEmail).toBeUndefined();
      expect(malformedTurn0.status.quotas?.fiveHour?.usedPercent).toBe(31);
      const claudeJsonReads = readSpy.mock.calls.filter(
        ([filePath]) => String(filePath) === malformedJsonPath,
      );
      expect(claudeJsonReads).toHaveLength(1);
    } finally {
      readSpy.mockRestore();
    }

    // 4. Whitespace-only `cacheDir` falls back to `options.env.XDG_CACHE_HOME`, and isolated `options.env`
    //    without `HOME`/`XDG_CACHE_HOME` never leaks host `process.env.XDG_CACHE_HOME`
    const hostXdg = path.join(tmpRoot, 'host-xdg');
    const optXdg = path.join(tmpRoot, 'opt-xdg');
    const mockedOsHome = path.join(tmpRoot, 'mock-os-home');
    fs.mkdirSync(mockedOsHome, { recursive: true, mode: 0o700 });
    const prevHostXdg = process.env.XDG_CACHE_HOME;
    const homedirSpy = vi.spyOn(os, 'homedir').mockReturnValue(mockedOsHome);
    try {
      process.env.XDG_CACHE_HOME = hostXdg;
      await runPipeline(baseTurn0, {
        harness: 'claude',
        config: accountQuotaCfg,
        cacheDir: '   ',
        env: {
          XDG_CACHE_HOME: optXdg,
          CLAUDE_CONFIG_DIR: malformedDir,
          XSTATUSLINE_NO_NETWORK: '1',
        },
        terminalWidth: 140,
        now,
      });
      expect(fs.existsSync(path.join(optXdg, 'xstatusline'))).toBe(true);
      expect(fs.existsSync(path.join(hostXdg, 'xstatusline'))).toBe(false);

      await runPipeline(baseTurn0, {
        harness: 'claude',
        config: accountQuotaCfg,
        env: { CLAUDE_CONFIG_DIR: malformedDir, XSTATUSLINE_NO_NETWORK: '1' },
        terminalWidth: 140,
        now,
      });
      expect(fs.existsSync(path.join(mockedOsHome, '.cache', 'xstatusline'))).toBe(true);
      expect(fs.existsSync(path.join(hostXdg, 'xstatusline'))).toBe(false);
    } finally {
      homedirSpy.mockRestore();
      if (prevHostXdg === undefined) {
        delete process.env.XDG_CACHE_HOME;
      } else {
        process.env.XDG_CACHE_HOME = prevHostXdg;
      }
    }
  });

  it('computes consistent end-to-end cache metrics across Claude, AGY, Grok, Pi, and Codex in runPipeline', async () => {
    const tmpRoot = createTempDir('xsl-pipe-cache-audit-');
    const now = Date.parse('2026-12-05T04:05:00.000Z');
    const anchorIso = new Date(now - 120_000).toISOString(); // 2m ago -> 3m left on 5m TTL

    const cacheCfg = createDefaultConfig();
    cacheCfg.lines = [
      [
        { id: '1', type: 'cache-rate', scope: 'session', showTtl: true },
        { id: '2', type: 'cache-rate', scope: 'turn', showTtl: false },
        { id: '3', type: 'cache-io', scope: 'session', mode: 'read' },
        { id: '4', type: 'cache-io', scope: 'turn', mode: 'read' },
      ],
    ];
    cacheCfg.overrides.codex = { powerline: { enabled: false }, maxLines: 1 };

    // 1. Claude without native prompt_cache (with transcript): gets session hitRatio (75%),
    //    turn hitRatio (50%), session cache-io (R:120k (75%)), turn cache-io (R:20k (50%)),
    //    AND TTL countdown (3m) on cache-rate even without cache-timer configured!
    const claudeTranscript = path.join(tmpRoot, 'claude.jsonl');
    fs.writeFileSync(
      claudeTranscript,
      [
        JSON.stringify({
          type: 'assistant',
          timestamp: new Date(now - 180_000).toISOString(),
          message: {
            id: 'c1',
            role: 'assistant',
            usage: {
              input_tokens: 10_000,
              cache_read_input_tokens: 100_000,
              cache_creation_input_tokens: 10_000,
              output_tokens: 200,
            },
          },
        }),
        JSON.stringify({
          type: 'assistant',
          timestamp: anchorIso,
          message: {
            id: 'c2',
            role: 'assistant',
            usage: {
              input_tokens: 10_000,
              cache_read_input_tokens: 20_000,
              cache_creation_input_tokens: 10_000,
              output_tokens: 200,
            },
          },
        }),
      ].join('\n') + '\n',
      'utf8',
    );
    const claudeRes = await runPipeline(
      {
        session_id: 'cc-cache-e2e',
        cwd: tmpRoot,
        transcript_path: claudeTranscript,
        output_style: { name: 'default' },
        cost: { total_duration_ms: 200_000 },
        context_window: {
          context_window_size: 200_000,
          total_input_tokens: 20_000,
          total_output_tokens: 400,
          current_usage: {
            input_tokens: 10_000,
            output_tokens: 200,
            cache_read_input_tokens: 20_000,
            cache_creation_input_tokens: 10_000,
          },
        },
      },
      { harness: 'claude', config: cacheCfg, cacheDir: tmpRoot, terminalWidth: 140, now },
    );
    expect(claudeRes.plain).toContain('🔥 75% (3m)');
    expect(claudeRes.plain).toContain('🔥 50%');
    expect(claudeRes.plain).toContain('💾 R:120k (75%)');
    expect(claudeRes.plain).toContain('💾 R:20k (50%)');

    // A complete session of token counts can differ from the host-reported ratio.
    const nativeAndTranscript = await runPipeline(
      {
        cwd: tmpRoot,
        transcript_path: claudeTranscript,
        prompt_cache: { hit_ratio: 0.94, warm: true },
        context_window: {
          current_usage: {
            input_tokens: 10000,
            cache_read_input_tokens: 20000,
            cache_creation_input_tokens: 10000,
          },
        },
      },
      { harness: 'claude', config: cacheCfg, cacheDir: tmpRoot, terminalWidth: 140, now },
    );
    expect(nativeAndTranscript.plain).toMatch(/75%.*50%.*R:120k \(75%\)/);

    // 2. AGY with transcript: gets session hitRatio & volumes WITHOUT fabricating a Claude 5m TTL
    const agyTranscript = path.join(tmpRoot, 'agy.jsonl');
    fs.writeFileSync(
      agyTranscript,
      [
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: new Date(now - 180_000).toISOString(),
          input_tokens: 20_000,
          cache_read_tokens: 80_000,
          cache_write_tokens: 0,
          output_tokens: 300,
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: anchorIso,
          input_tokens: 10_000,
          cache_read_tokens: 90_000,
          cache_write_tokens: 0,
          output_tokens: 300,
        }),
      ].join('\n') + '\n',
      'utf8',
    );
    const agyRes = await runPipeline(
      {
        product: 'antigravity-cli',
        cwd: tmpRoot,
        transcript_path: agyTranscript,
        context_window: {
          context_window_size: 1_000_000,
          total_input_tokens: 30_000,
          total_output_tokens: 600,
          current_usage: {
            input_tokens: 10_000,
            output_tokens: 300,
            cache_read_input_tokens: 90_000,
            cache_creation_input_tokens: 0,
          },
        },
      },
      { harness: 'agy', config: cacheCfg, cacheDir: tmpRoot, terminalWidth: 140, now },
    );
    // Session: 170k / 200k = 85%; Turn: 90k / 100k = 90%; NO fake (3m) Claude TTL on AGY!
    expect(agyRes.plain).toContain('🔥 85%');
    expect(agyRes.plain).toContain('🔥 90%');
    expect(agyRes.plain).toContain('💾 R:170k (85%)');
    expect(agyRes.plain).toContain('💾 R:90k (90%)');
    expect(agyRes.plain).not.toContain('(3m)');

    // 3. Grok & Codex: cache-rate and cache-io match identically
    const grokRes = await runPipeline(loadFixture('grok-payload.json'), {
      config: cacheCfg,
      skipEnrichers: true,
      terminalWidth: 140,
      now,
    });
    // 142000 / 312800 = 45.4% -> 45%
    expect(grokRes.plain).toContain('🔥 45%');
    expect(grokRes.plain).toContain('💾 R:142k (45%)');

    const codexRes = await runPipeline(loadFixture('codex-state.json'), {
      config: cacheCfg,
      skipEnrichers: true,
      terminalWidth: 140,
      now,
    });
    // 134000 / 225400 = 59.4% -> 59%
    expect(codexRes.plain).toContain('🔥 59%');
    expect(codexRes.plain).toContain('💾 R:134k (59%)');

    // Pi reports a last-call hit_ratio alongside additive session totals.
    const piRes = await runPipeline(
      {
        context_window: {
          total_input_tokens: 30000,
          total_cache_read_tokens: 60000,
          total_cache_write_tokens: 10000,
          current_usage: {
            input_tokens: 1000,
            cache_read_input_tokens: 7000,
            cache_write_input_tokens: 2000,
          },
        },
        prompt_cache: { hit_ratio: 0.7 },
      },
      { harness: 'pi', config: cacheCfg, skipEnrichers: true, terminalWidth: 140, now },
    );
    expect(piRes.plain).toMatch(/60%.*70%.*R:60k/);
    expect(piRes.plain).toContain('R:60k (60%)');
    expect(piRes.plain).toContain('R:7k (70%)');

    // The usage total proves input already includes cached tokens.
    const usage = {
      input_tokens: 10000,
      output_tokens: 500,
      total_tokens: 10500,
      cache_read_input_tokens: 6000,
      cache_write_input_tokens: 1000,
    };
    for (const harness of ['agy', 'grok'] as const) {
      const inclusive = await runPipeline(
        {
          context_window: {
            current_usage: usage,
            ...(harness === 'grok' ? { session_usage: usage } : {}),
          },
        },
        { harness, config: cacheCfg, skipEnrichers: true, terminalWidth: 140, now },
      );
      expect(inclusive.plain).toMatch(/60%.*R:6k \(60%\)/);
      expect(inclusive.plain).not.toContain('35%');
    }

    const claudeAlias = await runPipeline(
      {
        context_window: {
          current_usage: {
            input_tokens: 200,
            cache_read_input_tokens: 600,
            cache_write_input_tokens: 200,
          },
        },
      },
      { harness: 'claude', config: cacheCfg, skipEnrichers: true, terminalWidth: 140, now },
    );
    expect(claudeAlias.plain).toContain('R:600 (60%)');

    const readOnly = { cache_read_input_tokens: 600 };
    for (const harness of ['codex', 'grok', 'agy', 'claude', 'pi'] as const) {
      const incomplete = await runPipeline(
        {
          thread: { usage: { total: readOnly, last: readOnly } },
          context_window: { session_usage: readOnly, current_usage: readOnly },
        },
        { harness, config: cacheCfg, skipEnrichers: true, terminalWidth: 140, now },
      );
      expect(incomplete.status.promptCache?.hitRatio, harness).toBeUndefined();
      expect(incomplete.plain, harness).toContain('—');
      expect(incomplete.plain, harness).not.toContain('100%');
    }

    // 4. Shared multi-harness config WITH `cache-timer` must NEVER fabricate a Claude 5m TTL
    //    or un-hide `cache-timer` on AGY or Grok transcripts
    const sharedWithTimerCfg = createDefaultConfig();
    sharedWithTimerCfg.lines = [
      [
        { id: '1', type: 'cache-rate', scope: 'session', showTtl: true },
        { id: '2', type: 'cache-timer' },
        { id: '3', type: 'cache-io', scope: 'session', mode: 'read' },
      ],
    ];
    const agySharedRes = await runPipeline(
      {
        product: 'antigravity-cli',
        cwd: tmpRoot,
        transcript_path: agyTranscript,
        context_window: {
          context_window_size: 1_000_000,
          total_input_tokens: 30_000,
          total_output_tokens: 600,
          current_usage: {
            input_tokens: 10_000,
            output_tokens: 300,
            cache_read_input_tokens: 90_000,
            cache_creation_input_tokens: 0,
          },
        },
      },
      { harness: 'agy', config: sharedWithTimerCfg, cacheDir: tmpRoot, terminalWidth: 140, now },
    );
    expect(agySharedRes.status.promptCache?.expiresAt).toBeUndefined();
    expect(agySharedRes.status.promptCache?.warm).toBeUndefined();
    expect(agySharedRes.plain).toContain('🔥 85%');
    expect(agySharedRes.plain).not.toContain('(3m)');
    expect(agySharedRes.plain).not.toContain('3m');

    const grokSharedRes = await runPipeline(
      {
        trigger: 'state',
        cwd: tmpRoot,
        transcript_path: agyTranscript,
        context_window: {
          context_window_size: 256_000,
          session_input_tokens: 200_000,
          session_output_tokens: 600,
          session_usage: {
            prompt_tokens: 200_000,
            cached_prompt_text_tokens: 170_000,
          },
        },
      },
      { harness: 'grok', config: sharedWithTimerCfg, cacheDir: tmpRoot, terminalWidth: 140, now },
    );
    expect(grokSharedRes.status.promptCache?.expiresAt).toBeUndefined();
    expect(grokSharedRes.plain).not.toContain('3m');

    // 5. AGY Gemini `usageMetadata` transcript: BOTH cache-rate AND cache-io (session) render 80%
    //    without double-counting inclusive `promptTokenCount`
    const agyGeminiTranscript = path.join(tmpRoot, 'agy-gemini.jsonl');
    fs.writeFileSync(
      agyGeminiTranscript,
      `${JSON.stringify({
        type: 'PLANNER_RESPONSE',
        created_at: anchorIso,
        usageMetadata: {
          promptTokenCount: 200_000,
          cachedContentTokenCount: 160_000,
          candidatesTokenCount: 400,
        },
      })}\n`,
      'utf8',
    );
    const agyGeminiRes = await runPipeline(
      {
        product: 'antigravity-cli',
        cwd: tmpRoot,
        transcript_path: agyGeminiTranscript,
        context_window: { context_window_size: 1_000_000 },
      },
      { harness: 'agy', config: cacheCfg, cacheDir: tmpRoot, terminalWidth: 140, now },
    );
    expect(agyGeminiRes.plain).toContain('🔥 80%');
    expect(agyGeminiRes.plain).toContain('💾 R:160k (80%)');

    // 6. Claude 2-turn session where Turn 1 was uncached and Turn 2 hit cache (`sessionRead === turnRead`):
    //    explicit session-scope metadata ensures cache-io(session) shows 33% matching cache-rate(session),
    //    while cache-io(turn) shows 50% matching cache-rate(turn)
    const claudeUncachedFirst = path.join(tmpRoot, 'claude-t1-uncached.jsonl');
    fs.writeFileSync(
      claudeUncachedFirst,
      [
        JSON.stringify({
          type: 'assistant',
          timestamp: new Date(now - 180_000).toISOString(),
          message: {
            id: 'u1',
            role: 'assistant',
            usage: { input_tokens: 10_000, output_tokens: 100 },
          },
        }),
        JSON.stringify({
          type: 'assistant',
          timestamp: anchorIso,
          message: {
            id: 'u2',
            role: 'assistant',
            usage: {
              input_tokens: 5_000,
              cache_read_input_tokens: 10_000,
              cache_creation_input_tokens: 5_000,
              output_tokens: 100,
            },
          },
        }),
      ].join('\n') + '\n',
      'utf8',
    );
    const claudeUncachedFirstRes = await runPipeline(
      {
        session_id: 'cc-u1',
        cwd: tmpRoot,
        transcript_path: claudeUncachedFirst,
        output_style: { name: 'default' },
        cost: { total_duration_ms: 200_000 },
        context_window: {
          context_window_size: 200_000,
          total_input_tokens: 15_000,
          total_output_tokens: 200,
          current_usage: {
            input_tokens: 5_000,
            output_tokens: 100,
            cache_read_input_tokens: 10_000,
            cache_creation_input_tokens: 5_000,
          },
        },
      },
      { harness: 'claude', config: cacheCfg, cacheDir: tmpRoot, terminalWidth: 140, now },
    );
    expect(claudeUncachedFirstRes.plain).toContain('🔥 33% (3m)');
    expect(claudeUncachedFirstRes.plain).toContain('💾 R:10k (33%)');
    expect(claudeUncachedFirstRes.plain).toContain('🔥 50%');
    expect(claudeUncachedFirstRes.plain).toContain('💾 R:10k (50%)');

    // 7. Large (>128 KB) Claude session with early 1h ephemeral cache write before tailOffset
    //    and pure cache-hit turns inside the last 128 KB: runPipeline produces full-session
    //    hitRatio, upgraded session cache volumes, 1h TTL countdown, AND isolates scan cache to cacheDir!
    const largeCacheDir = createTempDir('xsl-pipe-large-cache-');
    const claudeLargeTranscript = path.join(tmpRoot, 'claude-large.jsonl');
    const tEarly = now - 20 * 60_000;
    const tRecent = now - 10 * 60_000; // 10m ago -> cold under 5m TTL, 50m remaining under 1h TTL!
    const claudeLargeLines = [
      JSON.stringify({
        type: 'assistant',
        timestamp: new Date(tEarly).toISOString(),
        message: {
          id: 'lg-1',
          role: 'assistant',
          usage: {
            input_tokens: 2_000,
            cache_creation_input_tokens: 20_000,
            cache_creation: {
              ephemeral_1h_input_tokens: 20_000,
              ephemeral_5m_input_tokens: 0,
            },
            cache_read_input_tokens: 0,
            output_tokens: 200,
          },
        },
      }),
      ...Array.from({ length: 42 }, (_, idx) =>
        JSON.stringify({
          type: 'attachment',
          timestamp: new Date(tEarly + 1_000 + idx * 500).toISOString(),
          blob: 'z'.repeat(4096),
        }),
      ),
      JSON.stringify({
        type: 'assistant',
        timestamp: new Date(tRecent).toISOString(),
        message: {
          id: 'lg-2',
          role: 'assistant',
          usage: {
            input_tokens: 2_000,
            cache_creation_input_tokens: 0,
            cache_creation: {
              ephemeral_1h_input_tokens: 0,
              ephemeral_5m_input_tokens: 0,
            },
            cache_read_input_tokens: 56_000,
            output_tokens: 200,
          },
        },
      }),
    ];
    fs.writeFileSync(claudeLargeTranscript, `${claudeLargeLines.join('\n')}\n`, 'utf8');

    const claudeLargeRes = await runPipeline(
      {
        session_id: 'cc-large-e2e',
        cwd: tmpRoot,
        transcript_path: claudeLargeTranscript,
        output_style: { name: 'default' },
        cost: { total_duration_ms: 1_200_000 },
        context_window: {
          context_window_size: 200_000,
          total_input_tokens: 4_000,
          total_output_tokens: 400,
          current_usage: {
            input_tokens: 2_000,
            output_tokens: 200,
            cache_read_input_tokens: 56_000,
            cache_creation_input_tokens: 0,
            cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 },
          },
        },
      },
      {
        harness: 'claude',
        config: cacheCfg,
        cacheDir: largeCacheDir,
        terminalWidth: 160,
        now,
      },
    );
    // Full session: 56k / (2k + 20k + 2k + 56k) = 56k / 80k = 70% with 50m remaining on 1h TTL!
    // Turn: 56k / (2k + 56k) = 97%
    expect(claudeLargeRes.plain).toContain('🔥 70% (50m)');
    expect(claudeLargeRes.plain).toContain('🔥 97%');
    expect(claudeLargeRes.plain).toContain('💾 R:56k (70%)');
    expect(claudeLargeRes.plain).toContain('💾 R:56k (97%)');
    // Incremental scan cache persisted inside isolated `largeCacheDir`
    expect(
      fs.readdirSync(largeCacheDir).some((f) => f.startsWith('transcript-session-cache-')),
    ).toBe(true);

    // 8. Large (>128 KB) AGY transcript in runPipeline upgrades `cache-io (scope: 'session')` and `tokens-cached`
    const agyLargeTranscript = path.join(tmpRoot, 'agy-large.jsonl');
    const agyLargeLines = [
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        created_at: new Date(tEarly).toISOString(),
        input_tokens: 30_000,
        cache_read_tokens: 0,
        output_tokens: 200,
      }),
      ...Array.from({ length: 42 }, (_, idx) =>
        JSON.stringify({
          type: 'GENERIC',
          created_at: new Date(tEarly + 1_000 + idx * 500).toISOString(),
          payload: 'a'.repeat(4096),
        }),
      ),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        created_at: new Date(tRecent).toISOString(),
        input_tokens: 10_000,
        cache_read_tokens: 60_000,
        output_tokens: 300,
      }),
    ];
    fs.writeFileSync(agyLargeTranscript, `${agyLargeLines.join('\n')}\n`, 'utf8');
    const agyLargeCfg = createDefaultConfig();
    agyLargeCfg.lines = [
      [
        { id: '1', type: 'cache-rate', scope: 'session', showTtl: false },
        { id: '2', type: 'cache-io', scope: 'session', mode: 'read' },
        { id: '3', type: 'tokens-cached' },
      ],
    ];
    const agyLargeRes = await runPipeline(
      {
        product: 'antigravity-cli',
        cwd: tmpRoot,
        transcript_path: agyLargeTranscript,
        context_window: {
          context_window_size: 1_000_000,
          total_input_tokens: 40_000,
          total_output_tokens: 500,
          current_usage: {
            input_tokens: 10_000,
            cache_read_input_tokens: 60_000,
            cache_creation_input_tokens: 0,
            output_tokens: 300,
          },
        },
      },
      {
        harness: 'agy',
        config: agyLargeCfg,
        cacheDir: largeCacheDir,
        terminalWidth: 140,
        now,
      },
    );
    expect(agyLargeRes.plain).toContain('🔥 60%');
    expect(agyLargeRes.plain).toContain('💾 R:60k (60%)');
    expect(agyLargeRes.plain).toContain('💾 60k');

    // 9. Claude 1h ephemeral hint from live `current_usage.cache_creation` propagates to `cache-timer`
    //    via transcript anchor even when transcript records themselves contain no cache_creation breakdown
    const claudeNoWriteTranscript = path.join(tmpRoot, 'claude-nowrite.jsonl');
    fs.writeFileSync(
      claudeNoWriteTranscript,
      `${JSON.stringify({
        type: 'assistant',
        timestamp: new Date(tRecent).toISOString(),
        message: {
          id: 'nw-1',
          role: 'assistant',
          usage: {
            input_tokens: 1_000,
            cache_read_input_tokens: 9_000,
            output_tokens: 100,
          },
        },
      })}\n`,
      'utf8',
    );
    const claude1hRes = await runPipeline(
      {
        session_id: 'cc-1h-hint',
        cwd: tmpRoot,
        transcript_path: claudeNoWriteTranscript,
        output_style: { name: 'default' },
        context_window: {
          context_window_size: 200_000,
          total_input_tokens: 1_000,
          total_output_tokens: 100,
          current_usage: {
            input_tokens: 1_000,
            cache_read_input_tokens: 9_000,
            cache_creation_input_tokens: 10_000,
            cache_creation: { ephemeral_1h_input_tokens: 10_000, ephemeral_5m_input_tokens: 0 },
          },
        },
      },
      {
        harness: 'claude',
        config: sharedWithTimerCfg,
        cacheDir: largeCacheDir,
        terminalWidth: 140,
        now,
      },
    );
    expect(claude1hRes.status.promptCache?.ttlSeconds).toBe(3_600);
    expect(claude1hRes.status.promptCache?.warm).toBe(true);
    expect(claude1hRes.plain).toContain('🔥 50m');
  });

  it('isolates 5h rolling forecast history across Claude, Codex, AGY model families, and accounts sharing cacheDir', async () => {
    const tmpRoot = createTempDir('xsl-pipe-usage-hist-iso-');
    const cacheDir = path.join(tmpRoot, 'cache');
    const homeDir = path.join(tmpRoot, 'home');
    const claudeConfigDir = path.join(homeDir, '.claude');
    fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(claudeConfigDir, { recursive: true, mode: 0o700 });

    const blockStart = Date.UTC(2026, 11, 5, 10, 0, 0);
    const fiveHourMs = 5 * 3_600_000;
    const sharedResetsAtMs = blockStart + fiveHourMs;
    const offsetResetsAtMs = blockStart + fiveHourMs + 2 * 3_600_000;

    const forecastCfg = createDefaultConfig();
    forecastCfg.lines = [
      [
        { id: '1', type: 'rate-limit-5h', showForecast: true, showLimitEta: true },
        { id: '2', type: 'quota-timer', window: '5h', metric: 'forecast' },
      ],
    ];
    forecastCfg.overrides.codex = {
      powerline: { enabled: false },
      maxLines: 1,
      lines: [
        [
          { id: '1', type: 'rate-limit-5h', showForecast: true, showLimitEta: true },
          { id: '2', type: 'quota-timer', window: '5h', metric: 'forecast' },
        ],
      ],
    };

    const env: NodeJS.ProcessEnv = {
      HOME: homeDir,
      CLAUDE_CONFIG_DIR: claudeConfigDir,
      XSTATUSLINE_NO_NETWORK: '1',
    };

    const makeClaudePayload = (usedPercent: number, resetsAtMs: number) => ({
      session_id: 'cc-hist-iso',
      cwd: tmpRoot,
      output_style: { name: 'default' },
      model: { id: 'claude-opus-5-5', display_name: 'Claude Opus 5.5' },
      rate_limits: {
        five_hour: {
          used_percentage: usedPercent,
          resets_at: Math.floor(resetsAtMs / 1000),
        },
      },
    });

    const makeCodexPayload = (usedPercent: number, resetsAtMs: number, profile?: string) => ({
      app: { cli_version: '0.173.0', display_mode: 'standard' },
      ...(profile ? { config: { profile } } : {}),
      account: {
        rate_limits: [
          {
            limit_id: 'codex-default',
            limit_name: 'Codex',
            primary_limit: {
              used_percent: usedPercent,
              window_minutes: 300,
              resets_at: Math.floor(resetsAtMs / 1000),
            },
          },
        ],
      },
      thread: {
        id: 'thr_hist_iso',
        model: { id: 'gpt-6.2-sol', display_name: 'GPT-6.2-Sol' },
        workspace: { cwd: tmpRoot },
      },
    });

    const makeAgyPayload = (
      email: string,
      modelId: string,
      modelName: string,
      quotaKey: string,
      usedPercent: number,
      resetsAtMs: number,
    ) => ({
      product: 'antigravity-cli',
      email,
      cwd: tmpRoot,
      model: { id: modelId, display_name: modelName },
      quota: {
        [quotaKey]: {
          remaining_fraction: (100 - usedPercent) / 100,
          reset_time: new Date(resetsAtMs).toISOString(),
        },
      },
    });

    // 1. Seed Claude at +30m (20%)
    await runPipeline(makeClaudePayload(20, sharedResetsAtMs), {
      harness: 'claude',
      config: forecastCfg,
      cacheDir,
      env,
      terminalWidth: 140,
      now: blockStart + 30 * 60_000,
    });

    // 2. Interleave Codex with a DIFFERENT reset boundary (+2h) AND then the SAME reset boundary
    //    (usedPercent=85%) — must neither wipe Claude's sample nor mix 85% into Claude's rolling rate!
    await runPipeline(makeCodexPayload(50, offsetResetsAtMs), {
      harness: 'codex',
      config: forecastCfg,
      cacheDir,
      env,
      terminalWidth: 140,
      now: blockStart + 35 * 60_000,
    });
    await runPipeline(makeCodexPayload(85, sharedResetsAtMs), {
      harness: 'codex',
      config: forecastCfg,
      cacheDir,
      env,
      terminalWidth: 140,
      now: blockStart + 40 * 60_000,
    });

    // 3. Claude at +50m (40%): rolling 20m rate = (40-20)/20m = 1%/m; 250m remaining -> →290%, ETA 1h 00m
    //    (if Codex had wiped Claude's history, block-average fallback would be 40/50m = 0.8%/m -> →240%!)
    const claudeRes = await runPipeline(makeClaudePayload(40, sharedResetsAtMs), {
      harness: 'claude',
      config: forecastCfg,
      cacheDir,
      env,
      terminalWidth: 140,
      now: blockStart + 50 * 60_000,
    });
    expect(claudeRes.plain).toContain('→290%');

    // 4. Codex at +60m (90% on same sharedResetsAtMs): rolling 20m rate from its own +40m (85%) sample
    //    = 5%/20m = 0.25%/m; 240m remaining -> 90 + 60 = →150% (NOT polluted by Claude's 20%/40% samples!)
    const codexRes = await runPipeline(makeCodexPayload(90, sharedResetsAtMs), {
      harness: 'codex',
      config: forecastCfg,
      cacheDir,
      env,
      terminalWidth: 140,
      now: blockStart + 60 * 60_000,
    });
    expect(codexRes.plain).toContain('→150%');

    // 5. AGY model families (Gemini vs Claude) & accounts (Alice vs Bob) stay isolated under same cacheDir
    await runPipeline(
      makeAgyPayload(
        'alice@example.com',
        'gemini-4-neon',
        'Gemini 4 Neon',
        'gemini-5h',
        20,
        sharedResetsAtMs,
      ),
      {
        harness: 'agy',
        config: forecastCfg,
        cacheDir,
        env,
        terminalWidth: 140,
        now: blockStart + 30 * 60_000,
      },
    );
    // Interleave AGY Claude model family (same account, different reset) AND AGY Bob (same model, same reset)
    await runPipeline(
      makeAgyPayload(
        'alice@example.com',
        'claude-opus-5-5',
        'Claude Opus 5.5',
        'claude-5h',
        75,
        offsetResetsAtMs,
      ),
      {
        harness: 'agy',
        config: forecastCfg,
        cacheDir,
        env,
        terminalWidth: 140,
        now: blockStart + 40 * 60_000,
      },
    );
    await runPipeline(
      makeAgyPayload(
        'bob@example.com',
        'gemini-4-neon',
        'Gemini 4 Neon',
        'gemini-5h',
        80,
        sharedResetsAtMs,
      ),
      {
        harness: 'agy',
        config: forecastCfg,
        cacheDir,
        env,
        terminalWidth: 140,
        now: blockStart + 40 * 60_000,
      },
    );
    // Alice's AGY Gemini at +50m (40%): rolling rate = 1%/m -> →290% (untouched by Claude family or Bob!)
    const agyAliceGeminiRes = await runPipeline(
      makeAgyPayload(
        'alice@example.com',
        'gemini-4-neon',
        'Gemini 4 Neon',
        'gemini-5h',
        40,
        sharedResetsAtMs,
      ),
      {
        harness: 'agy',
        config: forecastCfg,
        cacheDir,
        env,
        terminalWidth: 140,
        now: blockStart + 50 * 60_000,
      },
    );
    expect(agyAliceGeminiRes.plain).toContain('→290%');

    // 6. Switching Claude account email in `.claude.json` under the same `CLAUDE_CONFIG_DIR` isolates history
    fs.writeFileSync(
      path.join(claudeConfigDir, '.claude.json'),
      JSON.stringify({ oauthAccount: { emailAddress: 'alice@example.com' } }),
      'utf8',
    );
    await runPipeline(makeClaudePayload(10, sharedResetsAtMs), {
      harness: 'claude',
      config: forecastCfg,
      cacheDir,
      env,
      terminalWidth: 140,
      now: blockStart + 30 * 60_000,
    });
    fs.writeFileSync(
      path.join(claudeConfigDir, '.claude.json'),
      JSON.stringify({ oauthAccount: { emailAddress: 'bob@example.com' } }),
      'utf8',
    );
    await runPipeline(makeClaudePayload(80, offsetResetsAtMs), {
      harness: 'claude',
      config: forecastCfg,
      cacheDir,
      env,
      terminalWidth: 140,
      now: blockStart + 40 * 60_000,
    });
    fs.writeFileSync(
      path.join(claudeConfigDir, '.claude.json'),
      JSON.stringify({ oauthAccount: { emailAddress: 'alice@example.com' } }),
      'utf8',
    );
    // Alice at +50m (30%): rolling 20m rate = (30-10)/20m = 1%/m; 250m remaining -> →280%
    const claudeAliceRes = await runPipeline(makeClaudePayload(30, sharedResetsAtMs), {
      harness: 'claude',
      config: forecastCfg,
      cacheDir,
      env,
      terminalWidth: 140,
      now: blockStart + 50 * 60_000,
    });
    expect(claudeAliceRes.plain).toContain('→280%');

    // Verify all history files are separate and contain no plaintext emails
    const historyDir = path.join(cacheDir, 'usage-history');
    const historyFiles = fs.readdirSync(historyDir).filter((f) => f.endsWith('.json'));
    expect(historyFiles.length).toBeGreaterThanOrEqual(6);
    for (const file of historyFiles) {
      expect(file).toMatch(/^session-usage-history-[0-9a-f]{24}\.json$/);
      expect(file.toLowerCase()).not.toContain('alice');
      expect(file.toLowerCase()).not.toContain('bob');
    }
  });

  it('forwards options.env to enrichGrokUsage and enrichClaudeStatus', async () => {
    const tmpRoot = createTempDir('xsl-pipe-env-fwd-');
    const grokHome = path.join(tmpRoot, 'isolated-grok-home');
    const cacheDir = path.join(tmpRoot, 'cache');
    fs.mkdirSync(grokHome, { recursive: true, mode: 0o700 });
    fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });

    const now = Date.UTC(2026, 11, 5, 12, 0, 0);

    // 1. Grok usage enricher reads isolated GROK_HOME from options.env instead of host ~/.grok
    fs.writeFileSync(
      path.join(grokHome, '.usage-cache.json'),
      JSON.stringify({
        fetched_at: Math.floor(now / 1000) - 30,
        used_pct: 42,
        cycle_end: new Date(now + 2 * 3_600_000).toISOString(),
        period: '5h',
        plan: 'SuperGrok',
      }),
      'utf8',
    );
    const grokCfg = createDefaultConfig();
    grokCfg.lines = [[{ id: '1', type: 'rate-limit-5h' }]];
    const grokRes = await runPipeline(
      { trigger: 'state', cwd: tmpRoot },
      {
        harness: 'grok',
        config: grokCfg,
        cacheDir,
        env: { GROK_HOME: grokHome, HOME: tmpRoot, XSTATUSLINE_GROK_USAGE_NETWORK: '0' },
        terminalWidth: 120,
        now,
      },
    );
    expect(grokRes.status.quotas?.fiveHour?.usedPercent).toBe(42);
    expect(grokRes.status.harness.planTier).toBe('SuperGrok');
    expect(grokRes.plain).toContain('42%');

    // 2. Claude status enricher honors XSTATUSLINE_NO_NETWORK from options.env (serves stale cache without fetching)
    fs.writeFileSync(
      path.join(cacheDir, 'claude-status.json'),
      JSON.stringify({
        fetchedAt: now - 10 * 60_000, // stale (> 5m TTL, < 60m stale window)
        indicator: 'minor',
        description: 'Partially Degraded Service',
        history: ['none', 'none', 'none', 'none', 'none', 'none', 'none', 'minor'],
      }),
      'utf8',
    );
    const claudeStatusCfg = createDefaultConfig();
    claudeStatusCfg.lines = [[{ id: '1', type: 'claude-status' }]];
    const claudeStatusRes = await runPipeline(
      { session_id: 'cc-env-status', cwd: tmpRoot, output_style: { name: 'default' } },
      {
        harness: 'claude',
        config: claudeStatusCfg,
        cacheDir,
        env: { HOME: tmpRoot, XSTATUSLINE_NO_NETWORK: '1' },
        terminalWidth: 120,
        now,
      },
    );
    expect(claudeStatusRes.status.harness.serviceStatus?.indicator).toBe('minor');
    expect(claudeStatusRes.status.harness.serviceStatus?.stale).toBe(true);
  });
});

describe('Claude Code 2.1.x context-scoped token totals', () => {
  it('renders session token totals from the transcript when token widgets are active', async () => {
    const tmpRoot = createTempDir('xsl-pipeline-claude-session-tokens-');
    const transcriptPath = path.join(tmpRoot, 'session.jsonl');
    const t0 = Date.parse('2026-12-06T10:00:00.000Z');
    const records = Array.from({ length: 10 }, (_, i) =>
      JSON.stringify({
        type: 'assistant',
        timestamp: new Date(t0 + i * 60_000).toISOString(),
        message: {
          id: `msg-${i}`,
          role: 'assistant',
          usage: {
            input_tokens: 5,
            cache_read_input_tokens: 50_000,
            cache_creation_input_tokens: 500,
            output_tokens: 400,
          },
        },
      }),
    );
    fs.writeFileSync(transcriptPath, `${records.join('\n')}\n`, 'utf8');

    // Real 2.1.x shape: `total_*_tokens` describe the last call (context), not the session.
    const payload = {
      session_id: 'cc-ctx-tokens',
      cwd: tmpRoot,
      transcript_path: transcriptPath,
      cost: { total_duration_ms: 3_600_000, total_api_duration_ms: 40_000 },
      context_window: {
        context_window_size: 1_000_000,
        total_input_tokens: 50_505,
        total_output_tokens: 400,
        current_usage: {
          input_tokens: 5,
          output_tokens: 400,
          cache_creation_input_tokens: 500,
          cache_read_input_tokens: 50_000,
        },
      },
    };
    const cfg = createDefaultConfig();
    cfg.lines = [
      [
        { id: '1', type: 'tokens-input' },
        { id: '2', type: 'tokens-output' },
        { id: '3', type: 'tokens-total', rawValue: true },
      ],
    ];
    const res = await runPipeline(payload, {
      harness: 'claude',
      config: cfg,
      cacheDir: createTempDir('xsl-pipeline-claude-session-tokens-cache-'),
      env: { HOME: tmpRoot, XSTATUSLINE_NO_NETWORK: '1' },
      terminalWidth: 120,
      now: t0 + 10 * 60_000,
    });
    expect(res.status.tokens).toMatchObject({ input: 505_050, output: 4_000, total: 509_050 });
    expect(res.plain).toContain('in 505k');
    expect(res.plain).toContain('out 4k');
    expect(res.plain).toContain('509k');
    expect(res.plain).not.toContain('50.5k');
  });

  it('renders auto-named session-name end-to-end for Claude (transcript + sessions registry) and AGY (annotations .pbtxt)', async () => {
    const tmpRoot = createTempDir('xsl-pipeline-session-name-');
    const cacheDir = createTempDir('xsl-pipeline-session-name-cache-');
    const claudeDir = path.join(tmpRoot, '.claude');
    const sessionsDir = path.join(claudeDir, 'sessions');
    const agyAnnotationsDir = path.join(tmpRoot, '.gemini', 'antigravity-cli', 'annotations');
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.mkdirSync(agyAnnotationsDir, { recursive: true });

    const cfg = createDefaultConfig();
    cfg.lines = [[{ id: '1', type: 'session-name', maxLength: 40 }]];
    cfg.overrides = {};
    const env: NodeJS.ProcessEnv = {
      HOME: tmpRoot,
      CLAUDE_CONFIG_DIR: claudeDir,
      XSTATUSLINE_NO_NETWORK: '1',
    };

    // 1. Claude: transcript ai-title beats sessions/<pid>.json derived name
    const transcriptWithTitle = path.join(tmpRoot, 'claude-ai-title.jsonl');
    fs.writeFileSync(
      transcriptWithTitle,
      `${JSON.stringify({ type: 'ai-title', aiTitle: 'Fix Quota Auto-Refresh' })}\n`,
      'utf8',
    );
    fs.writeFileSync(
      path.join(sessionsDir, '4242.json'),
      JSON.stringify({
        pid: 4242,
        sessionId: 'cc-named-1',
        name: 'xstatusline-f2',
        nameSource: 'derived',
      }),
      'utf8',
    );
    const claudeAiRes = await runPipeline(
      {
        session_id: 'cc-named-1',
        cwd: tmpRoot,
        transcript_path: transcriptWithTitle,
      },
      { harness: 'claude', config: cfg, cacheDir, env, terminalWidth: 120 },
    );
    expect(claudeAiRes.status.session.name).toBe('Fix Quota Auto-Refresh');
    expect(claudeAiRes.plain).toContain('Fix Quota Auto-Refresh');

    // 2. Claude: falls back to ~/.claude/sessions/<pid>.json derived name when transcript has no title
    const claudeDerivedRes = await runPipeline(
      {
        session_id: 'cc-named-1',
        cwd: tmpRoot,
      },
      { harness: 'claude', config: cfg, cacheDir, env, terminalWidth: 120 },
    );
    expect(claudeDerivedRes.status.session.name).toBe('xstatusline-f2');
    expect(claudeDerivedRes.plain).toContain('xstatusline-f2');

    // 3. Claude: native stdin session_name always wins over both
    const claudeNativeRes = await runPipeline(
      {
        session_id: 'cc-named-1',
        session_name: 'Native Override',
        cwd: tmpRoot,
        transcript_path: transcriptWithTitle,
      },
      { harness: 'claude', config: cfg, cacheDir, env, terminalWidth: 120 },
    );
    expect(claudeNativeRes.status.session.name).toBe('Native Override');
    expect(claudeNativeRes.plain).toContain('Native Override');

    // 4. AGY: falls back to annotations/<id>.pbtxt when stdin omits conversation_title
    fs.writeFileSync(
      path.join(agyAnnotationsDir, 'agy-conv-77.pbtxt'),
      'title:"Agy Cli \\344\\274\\232\\350\\257\\235"\n',
      'utf8',
    );
    const agyRes = await runPipeline(
      {
        product: 'antigravity-cli',
        conversation_id: 'agy-conv-77',
        cwd: tmpRoot,
      },
      { harness: 'agy', config: cfg, cacheDir, env, terminalWidth: 120 },
    );
    expect(agyRes.status.session.name).toBe('Agy Cli 会话');
    expect(agyRes.plain).toContain('Agy Cli 会话');
  });

  it('enriches Grok unified-mode and Codex compactions lazily in runPipeline for turn-count and compaction-count', async () => {
    const tmpRoot = createTempDir('xsl-pipe-compactions-');
    const grokHome = path.join(tmpRoot, 'grok-home');
    const codexHome = path.join(tmpRoot, 'codex-home');
    const cacheDir = path.join(tmpRoot, 'cache');
    const now = Date.parse('2026-11-30T12:00:00Z');
    const env = {
      ...process.env,
      HOME: tmpRoot,
      GROK_HOME: grokHome,
      CODEX_HOME: codexHome,
      XSTATUSLINE_NO_NETWORK: '1',
    };

    // 1. Grok unified mode: grok-compactions without transcript_path
    const grokSessDir = path.join(grokHome, 'agent-host', 'sessions', 'grok-u-1');
    fs.mkdirSync(grokSessDir, { recursive: true });
    fs.writeFileSync(
      path.join(grokSessDir, 'grok-compactions'),
      '10000000-0000-7000-8000-000000000001\n',
      'utf8',
    );
    const grokPromptDir = path.join(grokHome, 'sessions', encodeURIComponent(tmpRoot));
    fs.mkdirSync(grokPromptDir, { recursive: true });
    fs.writeFileSync(
      path.join(grokPromptDir, 'prompt_history.jsonl'),
      `${JSON.stringify({ session_id: 'grok-u-1', prompt: 'hello', is_bash: false })}\n`,
      'utf8',
    );

    const grokPayload = {
      schema_version: 1,
      version: '2.0.21',
      cwd: tmpRoot,
      session_id: 'grok-u-1',
      trigger: 'state',
      model: { id: 'grok-4.7', display_name: 'Grok 4.7' },
    };

    const gatedCfg = createDefaultConfig();
    gatedCfg.lines = [[{ id: 'm', type: 'model' }]];
    const grokGated = await runPipeline(grokPayload, {
      harness: 'grok',
      config: gatedCfg,
      cacheDir,
      env,
      now,
    });
    expect(grokGated.status.session.turnCount).toBeUndefined();
    expect(grokGated.status.session.compactionCount).toBeUndefined();

    const turnCfg = createDefaultConfig();
    turnCfg.lines = [[{ id: 'tc', type: 'turn-count' }]];
    const grokActive = await runPipeline(grokPayload, {
      harness: 'grok',
      config: turnCfg,
      cacheDir,
      env,
      now,
    });
    expect(grokActive.status.session.turnCount).toBe(1);
    expect(grokActive.status.session.compactionCount).toBe(1);
    expect(grokActive.plain).toContain('1t · 1c');

    // 2. Codex: merges codexSessionState.compactionCount onto status.session.compactionCount
    const codexCfg = createDefaultConfig();
    codexCfg.overrides.codex = {
      powerline: { enabled: false },
      maxLines: 1,
      lines: [[{ id: 'tc', type: 'turn-count' }]],
    };
    const codexRes = await runPipeline(
      {
        app: { cli_version: '0.179.0', display_mode: 'standard' },
        thread: {
          id: 'thr_codex_comp_pipe',
          model: { id: 'gpt-6.2-sol', display_name: 'GPT-6.2-Sol' },
          workspace: { cwd: tmpRoot },
        },
      },
      {
        harness: 'codex',
        config: codexCfg,
        skipEnrichers: true,
        now,
        codexSessionState: {
          durationMs: 42_000,
          turnCount: 4,
          compactionCount: 2,
        },
      },
    );
    expect(codexRes.status.session.turnCount).toBe(4);
    expect(codexRes.status.session.compactionCount).toBe(2);
    expect(codexRes.plain).toContain('4t · 2c');
    expect(JSON.stringify(codexRes.codexTree)).toContain('4t · 2c');
  });

  it('renders >128 KiB Claude (compact_boundary + advisor usage.iterations) and AGY (CHECKPOINT) transcripts accurately through runPipeline turn-count', async () => {
    const tmpRoot = createTempDir('xsl-pipe-large-transcript-');
    const cacheDir = path.join(tmpRoot, 'cache');
    const t0 = Date.parse('2026-12-18T08:00:00Z');
    const pad = 'x'.repeat(4_096);

    // 1. >128 KiB Claude transcript: compact_boundary before the 128 KiB tail + multi-iteration advisor turn
    const claudeTranscript = path.join(tmpRoot, 'claude-large.jsonl');
    const claudeLines = [
      {
        type: 'user',
        isSidechain: false,
        timestamp: new Date(t0).toISOString(),
        message: { role: 'user', content: 'initial request' },
      },
      {
        type: 'assistant',
        timestamp: new Date(t0 + 1_000).toISOString(),
        message: {
          id: 'msg-pre',
          role: 'assistant',
          usage: { input_tokens: 10_000, cache_read_input_tokens: 150_000, output_tokens: 500 },
        },
      },
      {
        type: 'system',
        subtype: 'compact_boundary',
        isSidechain: false,
        timestamp: new Date(t0 + 2_000).toISOString(),
        compactMetadata: {
          trigger: 'auto',
          preTokens: 160_000,
          postTokens: 32_000,
          cumulativeDroppedTokens: 128_000,
        },
      },
      {
        type: 'user',
        isSidechain: false,
        isCompactSummary: true,
        isVisibleInTranscriptOnly: true,
        timestamp: new Date(t0 + 2_100).toISOString(),
        message: { role: 'user', content: 'Compacted summary...' },
      },
      {
        type: 'user',
        isSidechain: false,
        timestamp: new Date(t0 + 3_000).toISOString(),
        message: { role: 'user', content: 'follow-up using advisor model' },
      },
      {
        type: 'assistant',
        timestamp: new Date(t0 + 4_000).toISOString(),
        message: {
          id: 'msg-advisor',
          role: 'assistant',
          // Top-level usage sums both `message` iterations (~286k), while true step context is 143k
          usage: {
            input_tokens: 6_000,
            cache_read_input_tokens: 280_000,
            output_tokens: 1_200,
            iterations: [
              {
                type: 'message',
                input_tokens: 3_000,
                cache_read_input_tokens: 140_000,
                output_tokens: 400,
              },
              {
                type: 'advisor_message',
                input_tokens: 2_000,
                cache_read_input_tokens: 0,
                output_tokens: 300,
              },
              {
                type: 'message',
                input_tokens: 3_000,
                cache_read_input_tokens: 140_000,
                output_tokens: 500,
              },
            ],
          },
        },
      },
      {
        type: 'user',
        isSidechain: false,
        timestamp: new Date(t0 + 5_000).toISOString(),
        message: { role: 'user', content: 'normal single-iteration turn' },
      },
      {
        type: 'assistant',
        timestamp: new Date(t0 + 6_000).toISOString(),
        message: {
          id: 'msg-post-advisor',
          role: 'assistant',
          // 148k vs true 143k -> no drop (naive 286k -> 148k would false-positive as >40% drop!)
          usage: { input_tokens: 4_000, cache_read_input_tokens: 144_000, output_tokens: 400 },
        },
      },
      // Push turns and compact_boundary well past the 128 KiB tail window
      ...Array.from({ length: 38 }, (_, i) => ({
        type: 'attachment',
        timestamp: new Date(t0 + 7_000 + i * 50).toISOString(),
        blob: pad,
      })),
    ];
    fs.writeFileSync(
      claudeTranscript,
      `${claudeLines.map((r) => JSON.stringify(r)).join('\n')}\n`,
      'utf8',
    );
    expect(fs.statSync(claudeTranscript).size).toBeGreaterThan(150 * 1024);

    const turnCfg = createDefaultConfig();
    turnCfg.lines = [
      [
        { id: 'tc', type: 'turn-count' },
        { id: 'cl', type: 'context-length' },
      ],
    ];

    const claudeRes = await runPipeline(
      {
        session_id: 'cc-large-e2e',
        transcript_path: claudeTranscript,
        cwd: tmpRoot,
        model: { id: 'claude-opus-5-5', display_name: 'Claude Opus 5.5' },
        context_window: { context_window_size: 200_000 },
      },
      {
        harness: 'claude',
        config: turnCfg,
        cacheDir,
        now: t0 + 15_000,
        env: { ...process.env, HOME: tmpRoot, XSTATUSLINE_NO_NETWORK: '1' },
      },
    );
    expect(claudeRes.status.session.turnCount).toBe(3);
    expect(claudeRes.status.session.compactionCount).toBe(1);
    expect(claudeRes.status.session.compactionDetails).toMatchObject({
      auto: 1,
      manual: 0,
      unknown: 0,
    });
    expect(claudeRes.plain).toContain('3t · 1c');

    // 2. >128 KiB AGY transcript: CHECKPOINT (with ~515k summarizer usage) before the 128 KiB tail
    const agyTranscript = path.join(tmpRoot, 'agy-large.jsonl');
    const agyLines = [
      {
        step_index: 0,
        source: 'USER',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: new Date(t0).toISOString(),
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date(t0 + 1_000).toISOString(),
        input_tokens: 20_000,
        cache_read_tokens: 480_000,
        output_tokens: 1_000,
      },
      {
        step_index: 2,
        source: 'SYSTEM',
        type: 'CHECKPOINT',
        status: 'DONE',
        created_at: new Date(t0 + 2_000).toISOString(),
        input_tokens: 35_000,
        cache_read_tokens: 480_000,
        output_tokens: 5_000,
        content: 'checkpoint summary',
      },
      {
        step_index: 3,
        source: 'USER',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: new Date(t0 + 3_000).toISOString(),
      },
      {
        step_index: 4,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date(t0 + 4_000).toISOString(),
        input_tokens: 18_000,
        cache_read_tokens: 0,
        output_tokens: 600,
      },
      // Push USER_INPUT + CHECKPOINT + PLANNER_RESPONSE before the 128 KiB tail window
      ...Array.from({ length: 38 }, (_, i) => ({
        step_index: 5 + i,
        source: 'SYSTEM',
        type: 'TOOL_RESULT',
        status: 'DONE',
        created_at: new Date(t0 + 5_000 + i * 50).toISOString(),
        content: pad,
      })),
    ];
    fs.writeFileSync(
      agyTranscript,
      `${agyLines.map((r) => JSON.stringify(r)).join('\n')}\n`,
      'utf8',
    );
    expect(fs.statSync(agyTranscript).size).toBeGreaterThan(150 * 1024);

    const agyRes = await runPipeline(
      {
        product: 'antigravity-cli',
        conversation_id: 'agy-large-e2e',
        transcript_path: agyTranscript,
        cwd: tmpRoot,
        model: { id: 'gemini-4-hydrogen', display_name: 'Gemini 4 Hydrogen' },
        context_window: { context_window_size: 1_048_576 },
      },
      {
        harness: 'agy',
        config: turnCfg,
        cacheDir,
        now: t0 + 15_000,
        env: { ...process.env, HOME: tmpRoot, XSTATUSLINE_NO_NETWORK: '1' },
      },
    );
    expect(agyRes.status.session.turnCount).toBe(2);
    expect(agyRes.status.session.compactionCount).toBe(1);
    expect(agyRes.status.contextWindow?.usedTokens).toBe(18_000);
    expect(agyRes.plain).toContain('2t · 1c');
    expect(agyRes.plain).toContain('18k/1.05M');
  });

  it('omits rate-limit-5h cleanly across weekly-only subscriptions on Claude, Codex, and AGY', async () => {
    const tmpRoot = createTempDir('xsl-weekly-only-e2e-');
    const cacheDir = path.join(tmpRoot, 'cache');
    const now = Date.UTC(2026, 11, 21, 12, 0, 0);
    const weeklyResetSec = Math.floor((now + 4 * 86_400_000) / 1000);
    const fiveHourResetSec = Math.floor((now + 3 * 3_600_000) / 1000);

    const quotaCfg = createDefaultConfig();
    quotaCfg.powerline.enabled = false;
    quotaCfg.lines = [
      [
        { id: '1', type: 'model' },
        { id: '2', type: 'rate-limit-5h', showReset: true },
        { id: '3', type: 'rate-limit-weekly', showReset: true },
      ],
    ];
    const isolatedEnv: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: tmpRoot,
      XSTATUSLINE_NO_NETWORK: '1',
    };

    // 1. Claude Ultra (weekly-only rate_limits without five_hour)
    const claudeRes = await runPipeline(
      {
        session_id: 'cc-ultra',
        cwd: tmpRoot,
        model: { id: 'claude-opus-5-5', display_name: 'Claude Opus 5.5' },
        rate_limits: {
          seven_day: { used_percentage: 19, resets_at: weeklyResetSec },
        },
      },
      { harness: 'claude', config: quotaCfg, cacheDir, env: isolatedEnv, now, terminalWidth: 140 },
    );
    expect(claudeRes.status.quotas?.fiveHour).toBeUndefined();
    expect(claudeRes.status.quotas?.weekly?.usedPercent).toBe(19);
    expect(claudeRes.plain).toContain('5h --');
    expect(claudeRes.plain).not.toContain('5h 0%');
    expect(claudeRes.plain).toContain('7d 19%');

    // 2. Codex ChatGPT Pro (default codex bucket weekly-only + unrelated Spark bucket with 5h)
    const codexRes = await runPipeline(
      {
        app: { cli_version: '0.173.0' },
        account: {
          rate_limits: [
            {
              limit_id: 'codex',
              limit_name: 'Codex',
              primary_limit: null,
              secondary_limit: {
                used_percent: 24,
                window_minutes: 10080,
                resets_at: weeklyResetSec,
              },
            },
            {
              limit_id: 'codex_bengalfox',
              limit_name: 'GPT-5.3-Codex-Spark',
              primary_limit: {
                used_percent: 42,
                window_minutes: 300,
                resets_at: fiveHourResetSec,
              },
              secondary_limit: {
                used_percent: 11,
                window_minutes: 10080,
                resets_at: weeklyResetSec,
              },
            },
          ],
        },
        thread: {
          id: 'thr_pro',
          model: { id: 'gpt-5.3-codex', display_name: 'GPT-5.3-Codex', service_tier: 'pro' },
          workspace: { cwd: tmpRoot },
        },
      },
      { harness: 'codex', config: quotaCfg, cacheDir, env: isolatedEnv, now, terminalWidth: 140 },
    );
    expect(codexRes.status.quotas?.fiveHour).toBeUndefined();
    expect(codexRes.status.quotas?.weekly?.usedPercent).toBe(24);
    expect(codexRes.plain).toContain('5h --');
    expect(codexRes.plain).not.toContain('5h 42%');
    expect(codexRes.plain).toContain('7d 24%');

    // 3. AGY weekly-only Gemini model with unrelated Claude 5h bucket present
    const agyRes = await runPipeline(
      {
        product: 'antigravity-cli',
        conversation_id: 'agy-weekly-only',
        cwd: tmpRoot,
        model: { id: 'gemini-4-neon', display_name: 'Gemini 4 Neon' },
        quota: {
          'gemini-weekly': {
            remaining_fraction: 0.78,
            reset_time: new Date(now + 4 * 86_400_000).toISOString(),
          },
          'claude-5h': {
            remaining_fraction: 0.5,
            reset_in_seconds: 7200,
          },
        },
      },
      { harness: 'agy', config: quotaCfg, cacheDir, env: isolatedEnv, now, terminalWidth: 140 },
    );
    expect(agyRes.status.quotas?.fiveHour).toBeUndefined();
    expect(agyRes.status.quotas?.weekly?.label).toBe('gemini-weekly');
    expect(agyRes.plain).toContain('5h --');
    expect(agyRes.plain).not.toContain('5h 50%');
    expect(agyRes.plain).toContain('gemini-weekly 22%');

    // 4. With hideWhenEmpty: true, absent 5h is omitted completely
    const hideEmptyCfg = createDefaultConfig();
    hideEmptyCfg.powerline.enabled = false;
    hideEmptyCfg.lines = [
      [
        { id: '1', type: 'model' },
        { id: '2', type: 'rate-limit-5h', showReset: true, hideWhenEmpty: true },
        { id: '3', type: 'rate-limit-weekly', showReset: true },
      ],
    ];
    const claudeHiddenRes = await runPipeline(
      {
        session_id: 'cc-ultra',
        cwd: tmpRoot,
        model: { id: 'claude-opus-5-5', display_name: 'Claude Opus 5.5' },
        rate_limits: {
          seven_day: { used_percentage: 19, resets_at: weeklyResetSec },
        },
      },
      {
        harness: 'claude',
        config: hideEmptyCfg,
        cacheDir,
        env: isolatedEnv,
        now,
        terminalWidth: 140,
      },
    );
    expect(claudeHiddenRes.plain).not.toContain('5h');
    expect(claudeHiddenRes.plain).toContain('7d 19%');
  });
});
