import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createDefaultConfig } from '../src/config/defaults.js';
import { runPipeline } from '../src/core/pipeline.js';

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Context calculation end-to-end across all harnesses', () => {
  it('renders accurate context metrics for Claude 2.1+, AGY Turn-0 resumed, Grok threshold + transcript, Codex rollout, and Generic override', async () => {
    const tmpRoot = createTempDir('xsl-pipe-ctx-audit-');
    const homeDir = path.join(tmpRoot, 'home');
    const projectDir = path.join(tmpRoot, 'project');
    const cacheDir = path.join(tmpRoot, 'cache');
    fs.mkdirSync(path.join(projectDir, '.claude'), { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });
    const now = 1_796_700_000_000;

    const ctxCfg = createDefaultConfig();
    ctxCfg.lines = [
      [
        { id: '1', type: 'context-length' },
        { id: '2', type: 'context-percentage', mode: 'used' },
        { id: '3', type: 'context-percentage', mode: 'remaining' },
        { id: '4', type: 'context-usable' },
      ],
    ];

    // 1. Claude Code 2.1+ on 1M window with byModel autoCompactWindow = 200k and host-scaled used_percentage = 40
    fs.writeFileSync(
      path.join(projectDir, '.claude', 'settings.json'),
      JSON.stringify({
        autoCompactWindow: {
          byModel: { 'claude-opus-4-6': '200k' },
        },
      }),
      'utf8',
    );
    const claude21Res = await runPipeline(
      {
        session_id: 'cc-21-e2e',
        cwd: projectDir,
        workspace: { current_dir: projectDir, project_dir: projectDir },
        output_style: { name: 'default' },
        model: { id: 'claude-opus-4-6[1m]', display_name: 'Claude Opus 4.6 (1M context)' },
        context_window: {
          context_window_size: 1_000_000,
          used_percentage: 40,
          remaining_percentage: 60,
          current_usage: { input_tokens: 2_000, cache_read_input_tokens: 78_000 },
        },
      },
      {
        harness: 'claude',
        config: ctxCfg,
        cacheDir,
        env: { HOME: homeDir },
        terminalWidth: 140,
        now,
      },
    );
    expect(claude21Res.status.contextWindow?.usedTokens).toBe(80_000);
    expect(claude21Res.status.contextWindow?.usablePercent).toBe(50);
    expect(claude21Res.plain).toContain('80k/1M');
    expect(claude21Res.plain).toContain('40%');
    expect(claude21Res.plain).toContain('60% left');
    expect(claude21Res.plain).toContain('usable 50%');

    // 2. AGY Turn-0 Go zero-value resumed session: startup cache supplies 200k maxTokens + transcript supplies 50k tokens
    await runPipeline(
      {
        product: 'Antigravity',
        cwd: projectDir,
        model: { id: 'claude-sonnet-4-6', display_name: 'Claude Sonnet 4.6' },
        context_window: { context_window_size: 200_000, used_percentage: 10 },
      },
      { harness: 'agy', config: ctxCfg, cacheDir, env: { HOME: homeDir }, terminalWidth: 140, now },
    );
    const agyTranscript = path.join(tmpRoot, 'agy-resumed-e2e.jsonl');
    fs.writeFileSync(
      agyTranscript,
      `${JSON.stringify({
        type: 'PLANNER_RESPONSE',
        step_index: 3,
        created_at: new Date(now + 1_000).toISOString(),
        usage: { input_tokens: 5_000, cache_read_tokens: 45_000, output_tokens: 200 },
      })}\n`,
      'utf8',
    );
    const agyResumedRes = await runPipeline(
      {
        product: 'Antigravity',
        cwd: projectDir,
        transcript_path: agyTranscript,
        model: { id: 'claude-sonnet-4-6', display_name: 'Claude Sonnet 4.6' },
        context_window: {
          context_window_size: 0,
          used_percentage: 0,
          remaining_percentage: 0,
          current_usage: null,
        },
      },
      {
        harness: 'agy',
        config: ctxCfg,
        cacheDir,
        env: { HOME: homeDir },
        terminalWidth: 140,
        now: now + 5_000,
      },
    );
    expect(agyResumedRes.status.contextWindow?.usedTokens).toBe(50_000);
    expect(agyResumedRes.status.contextWindow?.maxTokens).toBe(200_000);
    expect(agyResumedRes.status.contextWindow?.usedPercent).toBe(25);
    expect(agyResumedRes.status.contextWindow?.remainingPercent).toBe(75);
    expect(agyResumedRes.plain).toContain('50k/200k');
    expect(agyResumedRes.plain).toContain('25%');
    expect(agyResumedRes.plain).toContain('75% left');

    // 3. Grok with auto_compact_threshold_percent: 85 + context tokens recovered from transcript
    const grokTranscript = path.join(tmpRoot, 'grok-e2e.jsonl');
    fs.writeFileSync(
      grokTranscript,
      `${JSON.stringify({
        type: 'assistant',
        timestamp: new Date(now + 1_000).toISOString(),
        message: {
          id: 'grok-e2e-1',
          role: 'assistant',
          usage: { input_tokens: 22_400, cache_read_input_tokens: 80_000, output_tokens: 400 },
        },
      })}\n`,
      'utf8',
    );
    const grokRes = await runPipeline(
      {
        trigger: 'state',
        cwd: projectDir,
        transcript_path: grokTranscript,
        context_window: {
          context_window_size: 256_000,
          auto_compact_threshold_percent: 85,
        },
      },
      {
        harness: 'grok',
        config: ctxCfg,
        cacheDir,
        env: { HOME: homeDir },
        terminalWidth: 140,
        now: now + 6_000,
      },
    );
    expect(grokRes.status.contextWindow?.usedTokens).toBe(102_400);
    expect(grokRes.status.contextWindow?.usablePercent).toBe(47.1);
    expect(grokRes.plain).toContain('102k/256k');
    expect(grokRes.plain).toContain('40%');
    expect(grokRes.plain).toContain('60% left');
    expect(grokRes.plain).toContain('usable 47%');

    // 4. Codex rollout last_token_usage (total_tokens - reasoning_output_tokens) + auto_compact_token_limit
    const codexRes = await runPipeline(
      {
        app: { cli_version: '0.174.0' },
        thread: {
          id: 'thr_e2e_ctx',
          workspace: { cwd: projectDir },
          model: { id: 'gpt-5.4' },
          usage: {
            model_context_window: 200_000,
            auto_compact_token_limit: 180_000, // 90%
            last_token_usage: {
              input_tokens: 80_000,
              cached_input_tokens: 60_000,
              output_tokens: 15_000,
              reasoning_output_tokens: 5_000,
              total_tokens: 95_000, // 95_000 - 5_000 = 90_000 (45% of 200k; 50% of 90% usable)
            },
          },
        },
      },
      {
        harness: 'codex',
        config: ctxCfg,
        cacheDir,
        env: { HOME: homeDir },
        terminalWidth: 140,
        now: now + 7_000,
      },
    );
    expect(codexRes.status.contextWindow?.usedTokens).toBe(90_000);
    expect(codexRes.status.contextWindow?.maxTokens).toBe(200_000);
    expect(codexRes.status.contextWindow?.usedPercent).toBe(45);
    expect(codexRes.status.contextWindow?.usablePercent).toBe(50);
    expect(codexRes.plain).toContain('90k/200k');
    expect(codexRes.plain).toContain('45%');
    expect(codexRes.plain).toContain('55% left');
    expect(codexRes.plain).toContain('usable 50%');

    // 5. Generic harness with XSTATUSLINE_CONTEXT_WINDOW_SIZE env override recovering usedTokens from payload max
    const genericRes = await runPipeline(
      {
        cwd: projectDir,
        model: 'custom-model',
        context_window: {
          context_window_size: 200_000,
          used_percentage: 50,
        },
      },
      {
        harness: 'generic',
        config: ctxCfg,
        cacheDir,
        env: { HOME: homeDir, XSTATUSLINE_CONTEXT_WINDOW_SIZE: '500k' },
        terminalWidth: 140,
        now: now + 8_000,
      },
    );
    expect(genericRes.status.contextWindow?.usedTokens).toBe(100_000);
    expect(genericRes.status.contextWindow?.maxTokens).toBe(500_000);
    expect(genericRes.status.contextWindow?.usedPercent).toBe(20);
    expect(genericRes.status.contextWindow?.usablePercent).toBe(25);
    expect(genericRes.plain).toContain('100k/500k');
    expect(genericRes.plain).toContain('20%');
    expect(genericRes.plain).toContain('80% left');
    expect(genericRes.plain).toContain('usable 25%');

    // 6. Real Claude Code 2.1.337 `modelSettings.<model>.autoCompactWindow` with Bedrock model ID
    //    overriding top-level `autoCompactWindow: 400000` -> per-model 200k => usable 50% (NOT 25%)
    const bedrockProj = path.join(tmpRoot, 'bedrock-project');
    fs.mkdirSync(path.join(bedrockProj, '.claude'), { recursive: true });
    fs.writeFileSync(
      path.join(bedrockProj, '.claude', 'settings.json'),
      JSON.stringify({
        autoCompactWindow: 400_000,
        modelSettings: {
          'claude-opus-4-6': { autoCompactWindow: 200_000 },
        },
      }),
      'utf8',
    );
    const bedrockRes = await runPipeline(
      {
        session_id: 'cc-bedrock-e2e',
        version: '2.1.337',
        cwd: bedrockProj,
        workspace: { current_dir: bedrockProj, project_dir: bedrockProj },
        output_style: { name: 'default' },
        model: {
          id: 'us.anthropic.claude-opus-4-6-20260101-v1:0[1m]',
          display_name: 'Claude Opus 4.6 (1M context)',
        },
        context_window: {
          context_window_size: 1_000_000,
          used_percentage: 40,
          remaining_percentage: 60,
          current_usage: { input_tokens: 2_000, cache_read_input_tokens: 78_000 },
        },
      },
      {
        harness: 'claude',
        config: ctxCfg,
        cacheDir,
        env: { HOME: homeDir },
        terminalWidth: 140,
        now: now + 9_000,
      },
    );
    expect(bedrockRes.status.contextWindow?.usedTokens).toBe(80_000);
    expect(bedrockRes.status.contextWindow?.usablePercent).toBe(50);
    expect(bedrockRes.plain).toContain('80k/1M');
    expect(bedrockRes.plain).toContain('usable 50%');

    // 7. Claude 2.1.337 without `current_usage` and ONLY `context-length` active rescales synthetic
    //    `usedTokens` against `autoCompactWindow` (80k/1M, NOT 400k/1M)
    const lengthOnlyCfg = createDefaultConfig();
    lengthOnlyCfg.lines = [[{ id: 'len', type: 'context-length' }]];
    const synthLenRes = await runPipeline(
      {
        session_id: 'cc-synth-len-e2e',
        version: '2.1.337',
        cwd: bedrockProj,
        workspace: { current_dir: bedrockProj, project_dir: bedrockProj },
        output_style: { name: 'default' },
        model: { id: 'claude-opus-4-6[1m]', display_name: 'Claude Opus 4.6 (1M context)' },
        context_window: {
          context_window_size: 1_000_000,
          used_percentage: 40,
          remaining_percentage: 60,
          current_usage: null,
        },
      },
      {
        harness: 'claude',
        config: lengthOnlyCfg,
        cacheDir,
        env: { HOME: homeDir },
        terminalWidth: 140,
        now: now + 10_000,
      },
    );
    expect(synthLenRes.status.contextWindow?.usedTokens).toBe(80_000);
    expect(synthLenRes.status.contextWindow?.usablePercent).toBe(50);
    expect(synthLenRes.plain).toContain('80k/1M');

    // 8. Codex Turn-1 baseline (used_tokens <= 12k, used_percentage: 0) preserves 0% / 100% left
    const codexBaselineRes = await runPipeline(
      {
        app: { cli_version: '0.174.0' },
        thread: {
          id: 'thr_baseline_e2e',
          workspace: { cwd: projectDir },
          model: { id: 'gpt-5.4' },
          usage: {
            context: {
              context_window_size: 258_400,
              used_tokens: 11_000,
              used_percentage: 0,
            },
          },
        },
      },
      {
        harness: 'codex',
        config: ctxCfg,
        cacheDir,
        env: { HOME: homeDir },
        terminalWidth: 140,
        now: now + 11_000,
      },
    );
    expect(codexBaselineRes.status.contextWindow?.usedTokens).toBe(11_000);
    expect(codexBaselineRes.status.contextWindow?.usedPercent).toBe(0);
    expect(codexBaselineRes.status.contextWindow?.remainingPercent).toBe(100);
    expect(codexBaselineRes.status.contextWindow?.usablePercent).toBe(0);
    expect(codexBaselineRes.plain).toContain('11k/258k');
    expect(codexBaselineRes.plain).toContain('0%');
    expect(codexBaselineRes.plain).toContain('100% left');
    expect(codexBaselineRes.plain).toContain('usable 0%');

    // 9. Codex deferred auto_compact_token_limit hydrated with startup-cache maxTokens -> usable 50%
    const codexDeferredRes = await runPipeline(
      {
        app: { cli_version: '0.174.0' },
        thread: {
          id: 'thr_defer_e2e',
          workspace: { cwd: projectDir },
          model: { id: 'gpt-5.4' }, // cached at 258_400 from #8, let's use a fresh model seeded at 200k
          usage: {
            auto_compact_token_limit: 180_000,
            last_token_usage: {
              input_tokens: 80_000,
              output_tokens: 15_000,
              reasoning_output_tokens: 5_000,
              total_tokens: 95_000,
            },
          },
        },
      },
      {
        harness: 'codex',
        config: ctxCfg,
        cacheDir,
        env: { HOME: homeDir },
        terminalWidth: 140,
        now: now + 12_000,
      },
    );
    // gpt-5.4 startup cache has 258_400 from step #8:
    // usedTokens = 90_000, usedPercent = round1(90_000 / 258_400 * 100) = 34.8%
    // usableThreshold = clamp(round1(180_000 / 258_400 * 100), 1, 100) = 69.7%
    // usablePercent = round1(34.8 / 69.7 * 100) = 49.9% -> renders `usable 50%`
    expect(codexDeferredRes.status.contextWindow?.maxTokens).toBe(258_400);
    expect(codexDeferredRes.status.contextWindow?.usedTokens).toBe(90_000);
    expect(codexDeferredRes.status.contextWindow?.usedPercent).toBe(34.8);
    expect(codexDeferredRes.status.contextWindow?.usablePercent).toBe(49.9);
    expect(codexDeferredRes.plain).toContain('90k/258k');
    expect(codexDeferredRes.plain).toContain('usable 50%');

    // 10. AGY Go 0/0 resumed session with explicit `used_tokens: 0` still recovers exact context tokens from transcript
    const agyZeroExplicitResumed = await runPipeline(
      {
        product: 'Antigravity',
        cwd: projectDir,
        transcript_path: agyTranscript,
        model: { id: 'claude-sonnet-4-6', display_name: 'Claude Sonnet 4.6' },
        context_window: {
          context_window_size: 200_000,
          used_tokens: 0,
          used_percentage: 0,
          remaining_percentage: 0,
          current_usage: null,
        },
      },
      {
        harness: 'agy',
        config: ctxCfg,
        cacheDir,
        env: { HOME: homeDir },
        terminalWidth: 140,
        now: now + 13_000,
      },
    );
    expect(agyZeroExplicitResumed.status.contextWindow?.usedTokens).toBe(50_000);
    expect(agyZeroExplicitResumed.status.contextWindow?.usedPercent).toBe(25);
    expect(agyZeroExplicitResumed.plain).toContain('50k/200k');
  });
});
