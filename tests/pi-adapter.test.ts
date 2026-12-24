import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MOCK_RAW_PAYLOADS, getMockStatusContext } from '../src/adapters/fixtures.js';
import { detectPiPayload, parsePiPayload, piAdapter } from '../src/adapters/pi.js';
import { getAdapter, parsePayload } from '../src/adapters/registry.js';
import { getTokenCacheSemantics } from '../src/adapters/shared.js';
import { runInstallCommand } from '../src/commands/install-cmd.js';
import { runPreviewCommand } from '../src/commands/preview-cmd.js';
import { createDefaultConfig } from '../src/config/defaults.js';
import { detectHarnessFromPayload } from '../src/core/detect.js';
import { runPipeline } from '../src/core/pipeline.js';
import {
  applyInstall,
  applyUninstall,
  detectHarnessInstallStatus,
  getHarnessConfigPath,
  inspectHostParams,
  planInstall,
  planUninstall,
  resolveCommandSpec,
  updateHostParams,
} from '../src/installers/manager.js';
import {
  PI_EXTENSION_MANAGED_MARKER,
  generatePiExtensionSource,
  parsePiExtensionMetadata,
} from '../src/installers/pi-extension.js';
import { stripAnsiCodes } from '../src/render/width.js';

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Pi Adapter & Detection', () => {
  it('detects Pi payloads unambiguously ahead of other adapters', () => {
    expect(getAdapter('pi')).toBe(piAdapter);
    expect(detectPiPayload({ harness: 'pi' })).toBe(1);
    expect(detectPiPayload({ product: 'pi-coding-agent' })).toBe(1);
    expect(detectPiPayload({ product: '@earendil-works/pi-coding-agent' })).toBe(1);
    expect(detectPiPayload({ product: '@mariozechner/pi-coding-agent' })).toBe(1);
    expect(detectPiPayload({ product: 'antigravity-cli' })).toBe(0);
    expect(detectPiPayload(null)).toBe(0);

    // Even when AGY-like keys (`vcs`, `cost.total_usd`, `agent_state`, `terminal_width`) exist,
    // `harness: 'pi'` must always route to the Pi adapter.
    expect(detectHarnessFromPayload(MOCK_RAW_PAYLOADS.pi)).toBe('pi');
  });

  it('parses full Pi payload telemetry into canonical NormalizedStatusContext', () => {
    const now = 1_770_000_000_000;
    const raw = {
      harness: 'pi',
      schema_version: 1,
      version: '1.11.0',
      cwd: '/Users/dev/work/pi-project',
      session_id: 'pi-sess-abc123',
      session_name: 'refactor-footer',
      transcript_path: '/Users/dev/.pi/agent/sessions/abc123.jsonl',
      terminal_width: 112,
      model: {
        id: 'deepseek-v4-pro',
        display_name: 'DeepSeek V4 Pro',
        provider: 'deepseek',
        reasoning: true,
        context_window: 128000,
      },
      thinking: {
        enabled: true,
        level: 'xhigh',
      },
      context_window: {
        context_window_size: 128000,
        used_tokens: 48000,
        used_percentage: 37.5,
        remaining_percentage: 62.5,
        usable_threshold_percent: 87.2,
        total_input_tokens: 96000,
        total_output_tokens: 18500,
        total_cache_read_tokens: 210000,
        total_cache_write_tokens: 14000,
        current_usage: {
          input_tokens: 8000,
          output_tokens: 2100,
          cache_read_input_tokens: 36000,
          cache_write_input_tokens: 4000,
        },
      },
      prompt_cache: {
        warm: true,
        ttl_seconds: 300,
        expires_at: now + 210_000,
        requests: 9,
        misses: 1,
        cache_write_tokens: 4000,
        miss_recache_tokens: 12000,
        last_miss_at: now - 90_000,
      },
      cost: {
        total_usd: 0.245,
        estimated: true,
        total_duration_ms: 420_000,
        total_api_duration_ms: 62_000,
      },
      session: {
        turn_count: 6,
        turn_duration_ms: 8_400,
        compaction_count: 1,
        compaction_details: {
          auto: 1,
          manual: 0,
          unknown: 0,
          reclaimed_tokens: 32_000,
        },
      },
      speed: {
        output_tok_per_sec: 72.4,
        input_tok_per_sec: 410.2,
        total_tok_per_sec: 482.6,
      },
      agent_state: 'tool_use',
      pending_input_count: 1,
      tool_confirmation_pending: true,
      exceeds_200k_tokens: false,
      vcs: {
        type: 'git',
        branch: 'feat/pi-support',
      },
    };

    const parsed = parsePiPayload(raw, { now });

    expect(parsed.harness).toEqual({
      id: 'pi',
      displayName: 'Pi',
      version: '1.11.0',
    });
    expect(parsed.model).toEqual({
      id: 'deepseek-v4-pro',
      displayName: 'DeepSeek V4 Pro',
      provider: 'deepseek',
      reasoningEffort: 'xhigh',
    });
    expect(parsed.session).toMatchObject({
      id: 'pi-sess-abc123',
      name: 'refactor-footer',
      agentState: 'tool_use',
      effort: 'xhigh',
      thinkingEnabled: true,
      durationMs: 420_000,
      apiDurationMs: 62_000,
      turnDurationMs: 8_400,
      turnCount: 6,
      compactionCount: 1,
      compactionDetails: { auto: 1, manual: 0, unknown: 0, reclaimedTokens: 32_000 },
      pendingInputCount: 1,
      toolConfirmationPending: true,
      exceeds200k: false,
      transcriptPath: '/Users/dev/.pi/agent/sessions/abc123.jsonl',
    });
    expect(parsed.contextWindow).toMatchObject({
      usedTokens: 48000,
      maxTokens: 128000,
      usedPercent: 37.5,
      remainingPercent: 62.5,
    });
    expect(parsed.tokens).toMatchObject({
      input: 96000,
      output: 18500,
      cachedRead: 210000,
      cachedWrite: 14000,
      total: 338500,
      turnInput: 8000,
      turnOutput: 2100,
      turnCachedRead: 36000,
      turnCachedWrite: 4000,
    });
    expect(getTokenCacheSemantics(parsed.tokens)).toEqual({
      cacheScope: 'session',
      inputIncludesCache: false,
      turnInputIncludesCache: false,
      totalsScope: 'session',
    });
    // Session hit rate differs from the most recent call (75%).
    expect(parsed.promptCache?.hitRatio).toBeCloseTo(210000 / 320000, 4);
    expect(parsed.promptCache?.warm).toBe(true);
    expect(parsed.promptCache?.ttlSeconds).toBe(300);
    expect(parsed.promptCache?.misses).toBe(1);
    expect(parsed.cost).toEqual({ totalUsd: 0.245, estimated: true });
    expect(parsed.speed).toEqual({
      outputTokPerSec: 72.4,
      inputTokPerSec: 410.2,
      totalTokPerSec: 482.6,
      source: 'api-duration',
    });
    expect(parsed.vcs).toEqual({ type: 'git', branch: 'feat/pi-support' });
    expect(parsed.terminal.width).toBe(112);
    expect(parsed.workspace.cwd).toBe('/Users/dev/work/pi-project');
  });

  it('leaves the context size unknown after a compaction instead of using the previous turn', () => {
    const contextWindow = {
      context_window_size: 200_000,
      current_usage: { input_tokens: 3000, cache_read_input_tokens: 150_000 },
    };
    const parse = (extra: Record<string, unknown>) =>
      parsePiPayload({ harness: 'pi', context_window: { ...contextWindow, ...extra } });

    const unknown = parse({ used_tokens: null });
    expect(unknown.contextWindow).toEqual({ maxTokens: 200_000 });
    expect(unknown.session.exceeds200k).toBeUndefined();
    // Bridges that do not send the field still fall back to the last turn.
    expect(parse({}).contextWindow?.usedTokens).toBe(153_000);
  });

  it('shows a reasoning effort only for models that support reasoning', async () => {
    const parse = (reasoning: boolean | undefined) =>
      parsePiPayload({
        harness: 'pi',
        model: {
          id: 'm',
          display_name: 'Model',
          ...(reasoning === undefined ? {} : { reasoning }),
        },
        thinking: { enabled: false, level: 'off' },
      });

    const plain = parse(false);
    expect(plain.model).not.toHaveProperty('reasoningEffort');
    expect(plain.session).not.toHaveProperty('effort');
    expect(plain.session.thinkingEnabled).toBe(false);
    for (const reasoning of [true, undefined]) {
      expect(parse(reasoning).model?.reasoningEffort).toBe('off');
      expect(parse(reasoning).session.thinkingEnabled).toBe(false);
    }
  });

  it('renders the active thinking indicator from the Pi agent state', async () => {
    const config = createDefaultConfig();
    config.lines = [[{ id: 't', type: 'thinking', mode: 'active' }]];
    const render = async (agentState: string) => {
      const raw = { ...(MOCK_RAW_PAYLOADS.pi as object), agent_state: agentState };
      const result = await runPipeline(raw, { config, terminalWidth: 80, skipEnrichers: true });
      return stripAnsiCodes(result.ansi);
    };
    expect(await render('thinking')).toContain('think');
    expect(await render('working')).not.toContain('think');
  });

  it('derives speed from api_duration_ms when explicit speed is absent and renders end-to-end pipeline', async () => {
    const parsed = parsePayload({
      harness: 'pi',
      cwd: '/tmp/repo',
      model: { id: 'claude-sonnet-4-6', display_name: 'Claude Sonnet 4.6' },
      context_window: {
        context_window_size: 200000,
        used_tokens: 50000,
        total_input_tokens: 50000,
        total_output_tokens: 2500,
      },
      cost: {
        total_usd: 0.12,
        total_api_duration_ms: 50_000,
      },
    });
    expect(parsed.harness.id).toBe('pi');
    expect(parsed.speed?.outputTokPerSec).toBe(50);

    const cfg = createDefaultConfig();
    const result = await runPipeline(MOCK_RAW_PAYLOADS.pi, {
      config: cfg,
      terminalWidth: 120,
      skipEnrichers: true,
    });
    expect(result.status.harness.id).toBe('pi');
    const plain = stripAnsiCodes(result.ansi);
    expect(plain).toContain('PI');
    expect(plain).toContain('DeepSeek V4.1 Flash');

    const mockCtx = getMockStatusContext('pi');
    expect(mockCtx.harness.id).toBe('pi');
    expect(mockCtx.vcs?.branch).toBe('feat/multi-harness');
  });

  it('keeps 3-zone layout anchored with muted 5h/7d placeholders on wide screens and yields them first on narrow screens', async () => {
    const cfg = createDefaultConfig();
    cfg.powerline.enabled = false;
    cfg.iconStyle = 'none';
    cfg.lines = [
      [
        { id: '1', type: 'model' },
        { id: '2', type: 'token-speed', style: 'compact', priority: 50 },
        { id: '3', type: 'flex-separator' },
        { id: '4', type: 'cwd', format: 'basename' },
        { id: '5', type: 'git-branch' },
        { id: '6', type: 'flex-separator' },
        { id: '7', type: 'rate-limit-5h', dim: 'parens', showReset: true },
        { id: '8', type: 'rate-limit-weekly', dim: 'parens', showReset: true },
      ],
    ];

    // Wide terminal: 3 zones intact with muted `5h --` and `7d --` on the right
    const wide = await runPipeline(MOCK_RAW_PAYLOADS.pi, {
      config: cfg,
      terminalWidth: 120,
      colorLevel: 3,
      skipEnrichers: true,
    });
    expect(wide.lines[0]?.segments.filter((s) => s.kind === 'flex')).toHaveLength(2);
    expect(stripAnsiCodes(wide.ansi)).toContain('5h --');
    expect(stripAnsiCodes(wide.ansi)).toContain('7d --');
    // Dim SGR (\x1b[2m) must apply to the empty placeholders even when dim: 'parens' is set
    expect(wide.ansi).toContain('\x1b[2');

    // Narrow terminal (72 cols): real widgets (~69 cols) fit while empty placeholders
    // (priority 25) yield before real token-speed (50) & git-branch (84).
    const narrow = await runPipeline(MOCK_RAW_PAYLOADS.pi, {
      config: cfg,
      terminalWidth: 72,
      skipEnrichers: true,
    });
    const narrowPlain = stripAnsiCodes(narrow.ansi);
    expect(narrowPlain).toContain('64.2 t/s');
    expect(narrowPlain).toContain('feat/multi-harness');
    expect(narrowPlain).not.toContain('5h --');
    expect(narrowPlain).not.toContain('7d --');
  });
});

describe('Pi Extension Generator & Installer', () => {
  it('generates and parses managed Pi extension metadata cleanly', () => {
    const spec = resolveCommandSpec('global', 'pi');
    expect(spec.command).toBe('xstatusline');
    expect(spec.args).toEqual(['--harness', 'pi']);

    const source = generatePiExtensionSource({ spec, refreshInterval: 5 });
    expect(source).toContain(PI_EXTENSION_MANAGED_MARKER);
    expect(source).toContain('ctx.ui.setFooter');
    expect(source).toContain('pi.registerCommand("xstatusline"');

    const meta = parsePiExtensionMetadata(source);
    expect(meta).toEqual({
      managed: true,
      command: 'xstatusline',
      args: ['--harness', 'pi'],
      shellCommand: 'xstatusline --harness pi',
      refreshInterval: 5,
    });

    const offSource = generatePiExtensionSource({ spec, refreshInterval: null });
    expect(parsePiExtensionMetadata(offSource).refreshInterval).toBeNull();
    expect(parsePiExtensionMetadata('export default function() {}')).toEqual({ managed: false });
  });

  it('honors $PI_CODING_AGENT_DIR when homeDir is not overridden', () => {
    const customDir = '/tmp/custom-pi-agent';
    const resolved = getHarnessConfigPath('pi', {
      env: { PI_CODING_AGENT_DIR: customDir },
    });
    expect(resolved).toBe(path.join(customDir, 'extensions', 'xstatusline.ts'));

    const homeOverride = getHarnessConfigPath('pi', {
      homeDir: '/tmp/fake-home',
      env: { PI_CODING_AGENT_DIR: customDir },
    });
    expect(homeOverride).toBe(
      path.join(path.resolve('/tmp/fake-home'), '.pi', 'agent', 'extensions', 'xstatusline.ts'),
    );
  });

  it('supports install, idempotency, host-param updates, custom-file protection, and uninstall', async () => {
    const homeDir = createTempDir('xsl-pi-install-');
    const extPath = getHarnessConfigPath('pi', { homeDir });

    // 1. Dry-run install does not touch disk
    const dryPlan = await planInstall('pi', { homeDir, hostParams: { piRefreshInterval: 10 } });
    expect(dryPlan.success).toBe(true);
    expect(dryPlan.changed).toBe(true);
    expect(dryPlan.diff).toContain(PI_EXTENSION_MANAGED_MARKER);
    expect(fs.existsSync(extPath)).toBe(false);

    // 2. Real install writes managed extension
    const installed = await applyInstall('pi', {
      homeDir,
      commandMode: 'npx',
      hostParams: { piRefreshInterval: 10 },
    });
    expect(installed.success).toBe(true);
    expect(installed.changed).toBe(true);
    expect(fs.existsSync(extPath)).toBe(true);

    const status = await detectHarnessInstallStatus('pi', { homeDir, envPath: '' });
    expect(status.state).toBe('installed');
    expect(status.currentCommand).toBe('npx -y xstatusline@latest --harness pi');
    expect(inspectHostParams('pi', { homeDir })).toEqual({ piRefreshInterval: 10 });

    // 3. Re-running install with identical options is a clean no-op
    const secondInstall = await applyInstall('pi', {
      homeDir,
      commandMode: 'npx',
      hostParams: { piRefreshInterval: 10 },
    });
    expect(secondInstall.success).toBe(true);
    expect(secondInstall.changed).toBe(false);

    // 4. updateHostParams updates refreshInterval while preserving npx command spec and creating .bak
    const updated = updateHostParams('pi', { piRefreshInterval: null }, { homeDir });
    expect(updated.success).toBe(true);
    expect(updated.changed).toBe(true);
    expect(updated.backupPath).toBeDefined();
    expect(inspectHostParams('pi', { homeDir })).toEqual({ piRefreshInterval: null });
    const afterUpdateMeta = parsePiExtensionMetadata(fs.readFileSync(extPath, 'utf8'));
    expect(afterUpdateMeta.command).toBe('npx');
    expect(afterUpdateMeta.args).toEqual(['-y', 'xstatusline@latest', '--harness', 'pi']);

    // 5. Uninstall removes managed file and creates .bak backup
    const dryUninstall = await planUninstall('pi', { homeDir });
    expect(dryUninstall.changed).toBe(true);
    expect(fs.existsSync(extPath)).toBe(true);

    const removed = await applyUninstall('pi', { homeDir });
    expect(removed.success).toBe(true);
    expect(removed.changed).toBe(true);
    expect(removed.backupPath).toBeDefined();
    expect(fs.existsSync(extPath)).toBe(false);

    // 6. Unmanaged custom extension is detected as custom-hook and protected on uninstall without --force
    fs.mkdirSync(path.dirname(extPath), { recursive: true });
    fs.writeFileSync(extPath, 'export default function customPiExt() {}\n', 'utf8');

    const customStatus = await detectHarnessInstallStatus('pi', { homeDir, envPath: '' });
    expect(customStatus.state).toBe('custom-hook');

    const safeUninstall = await applyUninstall('pi', { homeDir, force: false });
    expect(safeUninstall.success).toBe(true);
    expect(safeUninstall.changed).toBe(false);
    expect(fs.existsSync(extPath)).toBe(true);

    const forcedUninstall = await applyUninstall('pi', { homeDir, force: true });
    expect(forcedUninstall.success).toBe(true);
    expect(forcedUninstall.changed).toBe(true);
    expect(fs.existsSync(extPath)).toBe(false);
  });

  it('supports CLI install pi --dry-run and preview --harness pi', async () => {
    const homeDir = createTempDir('xsl-pi-cli-');
    let installOut = '';
    const installCode = await runInstallCommand(
      ['pi', '--dry-run', '--refresh-interval', '5', '--home', homeDir],
      { stdout: (s) => (installOut += s), stderr: () => {}, isTTY: false },
    );
    expect(installCode).toBe(0);
    expect(installOut).toContain('xstatusline-managed: true');
    expect(installOut).toContain('Dry run complete');

    let previewOut = '';
    const previewCode = await runPreviewCommand({
      harness: 'pi',
      config: createDefaultConfig(),
      format: 'plain',
      width: 110,
      stdout: {
        write(chunk: string) {
          previewOut += chunk;
          return true;
        },
      } as NodeJS.WritableStream,
    });
    expect(previewCode).toBe(0);
    expect(previewOut).toContain('PI');
    expect(previewOut).toContain('DeepSeek V4.1 Flash');
  });
});
