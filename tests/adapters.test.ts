import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { agyAdapter, parseAgyPayload } from '../src/adapters/agy.js';
import { claudeAdapter, parseClaudePayload } from '../src/adapters/claude.js';
import { applyCodexChromeMargin, codexAdapter } from '../src/adapters/codex.js';
import { MOCK_RAW_PAYLOADS, getMockStatusContext } from '../src/adapters/fixtures.js';
import { genericAdapter } from '../src/adapters/generic.js';
import { grokAdapter } from '../src/adapters/grok.js';
import {
  ADAPTER_REGISTRY,
  getAdapter,
  listAdapters,
  parsePayload,
} from '../src/adapters/registry.js';
import {
  deriveContextWindow,
  getContextWindowMeta,
  getTokenCacheSemantics,
  inferModelContextWindow,
  parseContextWindowOverride,
  parseDurationSeconds,
  parsePromptCacheTtl,
} from '../src/adapters/shared.js';
import { detectHarnessFromPayload } from '../src/core/detect.js';
import { PRIMARY_HARNESS_IDS } from '../src/core/types.js';
import {
  clearCache,
  getDefaultCacheDir,
  getTempFallbackCacheDir,
  isSecureCacheDir,
  readCache,
  readCacheEntry,
  writeCache,
} from '../src/enrichers/cache.js';
import { enrichGit, parseGitRemoteUrl, probeGitStatus } from '../src/enrichers/git.js';
import {
  detectReviewProvider,
  enrichReview,
  parseGitHubPrJson,
  parseGitLabMrJson,
  parseSshConfigHostMap,
} from '../src/enrichers/review.js';
import { enrichStartupCache } from '../src/enrichers/startup-cache.js';
import { enrichTranscript, resolveTranscriptPath } from '../src/enrichers/transcript.js';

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

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('detectHarnessFromPayload', () => {
  it('detects all 4 verified harness fixture payloads accurately', () => {
    expect(detectHarnessFromPayload(loadFixture('claude-payload.json'))).toBe('claude');
    expect(detectHarnessFromPayload(loadFixture('agy-payload.json'))).toBe('agy');
    expect(detectHarnessFromPayload(loadFixture('grok-payload.json'))).toBe('grok');
    expect(detectHarnessFromPayload(loadFixture('codex-state.json'))).toBe('codex');
  });

  it('disambiguates AGY from Claude even when shared fields are present', () => {
    expect(
      detectHarnessFromPayload({
        session_id: 's1',
        exceeds_200k_tokens: false,
        workspace: { current_dir: '/a', project_dir: '/a' },
        conversation_id: 'conv-1',
      }),
    ).toBe('agy');

    expect(
      detectHarnessFromPayload({
        session_id: 's1',
        cost: { total_usd: 0.42 },
      }),
    ).toBe('agy');

    expect(
      detectHarnessFromPayload({
        model: { id: 'gemini-4-neon', display_name: 'Gemini 4 Neon', effort: 'high' },
      }),
    ).toBe('agy');

    expect(
      detectHarnessFromPayload({
        quota: { 'gemini-5h': { remaining_fraction: 0.5 } },
      }),
    ).toBe('agy');
  });

  it('disambiguates Grok from Claude via verified Grok-only keys', () => {
    expect(
      detectHarnessFromPayload({
        session_id: 's1',
        cost: { total_cost_usd: 0.1, total_duration_ms: 1000 },
        trigger: 'state',
      }),
    ).toBe('grok');

    expect(
      detectHarnessFromPayload({
        schema_version: 1,
        cwd: '/repo',
      }),
    ).toBe('grok');

    expect(
      detectHarnessFromPayload({
        workspace: { current_dir: '/repo', repo_root: '/repo' },
      }),
    ).toBe('grok');

    expect(
      detectHarnessFromPayload({
        turn: { started_at_ms: 1796198000000 },
      }),
    ).toBe('grok');
  });

  it('detects minimal Claude payloads and falls back to generic for unknown shapes', () => {
    expect(
      detectHarnessFromPayload({
        session_id: 's1',
        workspace: { current_dir: '/a', project_dir: '/a' },
        cost: { total_cost_usd: 0.05 },
      }),
    ).toBe('claude');

    expect(detectHarnessFromPayload({})).toBe('generic');
    expect(detectHarnessFromPayload({ foo: 'bar' })).toBe('generic');
    expect(detectHarnessFromPayload(null)).toBe('generic');
    expect(detectHarnessFromPayload('not-an-object')).toBe('generic');
    expect(detectHarnessFromPayload([1, 2, 3])).toBe('generic');
  });
});

describe('ClaudeAdapter', () => {
  it('parses all verified Claude Code 2.1.334 fields accurately', () => {
    const raw = loadFixture('claude-payload.json');
    const ctx = claudeAdapter.parse(raw, { terminalWidth: 100, colorLevel: 3 });

    expect(ctx.harness).toEqual({
      id: 'claude',
      displayName: 'Claude',
      version: '2.1.334',
    });
    expect(ctx.session.id).toBe('cc-sess-9f3a81b2');
    expect(ctx.session.name).toBe('multi-harness-engine');
    expect(ctx.session.effort).toBe('high');
    expect(ctx.session.fastMode).toBe(false);
    expect(ctx.session.vimMode).toBe('NORMAL');
    expect(ctx.session.durationMs).toBe(814000);
    expect(ctx.session.transcriptPath).toBe('/tmp/claude-transcript-9f3a81b2.jsonl');
    expect(ctx.session.agentState).toBeUndefined();

    expect(ctx.model).toEqual({
      id: 'claude-opus-5-5',
      displayName: 'Claude Opus 5.5',
      reasoningEffort: 'high',
    });

    expect(ctx.contextWindow).toEqual({
      usedTokens: 84000, // 14800 + 9200 + 60000
      maxTokens: 200000,
      usedPercent: 42,
      remainingPercent: 58,
      usablePercent: 52.5,
    });

    expect(ctx.tokens).toEqual({
      input: 118400,
      output: 19250,
      cachedRead: 60000,
      cachedWrite: 9200,
      total: 137650,
      turnInput: 14800,
      turnOutput: 3120,
      turnCachedRead: 60000,
      turnCachedWrite: 9200,
    });
    expect(ctx.session.apiDurationMs).toBe(146200);
    expect(ctx.session.outputStyle).toBe('default');
    expect(ctx.session.thinkingEnabled).toBe(true);
    expect(ctx.session.exceeds200k).toBe(false);
    expect(ctx.promptCache).toEqual({
      hitRatio: 0.928,
      warm: true,
      ttlSeconds: 300,
      ttlLabel: '5m',
      expiresAt: 1796198700 * 1000,
      requests: 14,
      misses: 1,
      recacheTokensIfCold: 69200,
      expectedRebuilds: 0,
      cacheWriteTokens: 9200,
      missRecacheTokens: 0,
    });
    expect(ctx.speed).toEqual({
      outputTokPerSec: 131.67,
      inputTokPerSec: 809.85,
      totalTokPerSec: 941.52,
      source: 'api-duration',
    });

    expect(ctx.cost).toEqual({
      totalUsd: 0.4825,
      linesAdded: 142,
      linesRemoved: 38,
    });

    // Unix seconds converted to epoch ms + rolling windowSeconds
    expect(ctx.quotas?.fiveHour).toEqual({
      label: '5h',
      usedPercent: 36.5,
      remainingPercent: 63.5,
      resetsAt: 1796205600 * 1000,
      windowSeconds: 18_000,
    });
    expect(ctx.quotas?.weekly).toEqual({
      label: '7d',
      usedPercent: 24,
      remainingPercent: 76,
      resetsAt: 1796544000 * 1000,
      windowSeconds: 604_800,
    });
    expect(ctx.quotas?.extra?.spend_limit).toEqual({
      label: 'monthly',
      usedPercent: 18.2,
      remainingPercent: 81.8,
      resetsAt: 1798761600 * 1000,
      usedUsd: 18.2,
      limitUsd: 100,
      currency: 'USD',
      period: 'monthly',
    });

    expect(ctx.workspace).toEqual({
      cwd: '/Users/dev/projects/xstatusline',
      projectDir: '/Users/dev/projects/xstatusline',
    });
    expect(ctx.vcs).toEqual({
      type: 'git',
      branch: 'feat/multi-harness',
      worktree: 'feat-statusline',
      worktreeMode: true,
      worktreeBranch: 'feat/multi-harness',
      originalBranch: 'main',
      remoteHost: 'github.com',
      remoteOwner: 'dev',
      remoteRepo: 'xstatusline',
      pr: {
        number: 142,
        url: 'https://github.com/dev/xstatusline/pull/142',
        kind: 'pr',
        reviewState: 'APPROVED',
      },
    });
    expect(ctx.terminal).toEqual({ width: 100, colorLevel: 3 });
  });

  it('computes additive promptCache fallback and guards speed < 500ms on Claude', () => {
    const ctx = claudeAdapter.parse({
      cwd: '/tmp',
      cost: { total_api_duration_ms: 400 },
      context_window: {
        total_input_tokens: 10_000,
        total_output_tokens: 2_000,
        current_usage: {
          input_tokens: 1_000,
          cache_read_input_tokens: 8_000,
          cache_creation_input_tokens: 1_000,
        },
      },
    });
    // Additive: 8000 / (1000 + 8000 + 1000) = 0.8
    expect(ctx.promptCache?.hitRatio).toBeCloseTo(0.8, 5);
    // apiDurationMs < 500ms -> speed omitted
    expect(ctx.speed).toBeUndefined();
  });

  it('handles null current_usage and null used_percentage gracefully', () => {
    const ctx = claudeAdapter.parse({
      cwd: '/tmp',
      context_window: {
        total_input_tokens: 0,
        total_output_tokens: 0,
        context_window_size: 200000,
        current_usage: null,
        used_percentage: null,
        remaining_percentage: null,
      },
    });
    expect(ctx.contextWindow?.maxTokens).toBe(200000);
    expect(ctx.contextWindow?.usedTokens).toBeUndefined();
    expect(ctx.contextWindow?.usedPercent).toBeUndefined();
  });
});

describe('AgyAdapter', () => {
  it('parses all verified Antigravity CLI 1.5.21 fields accurately', () => {
    const raw = loadFixture('agy-payload.json');
    const ctx = parseAgyPayload(raw, { colorLevel: 3, env: {} });

    expect(ctx.harness).toEqual({
      id: 'agy',
      displayName: 'AGY',
      version: '1.5.21',
      planTier: 'Google AI Pro',
      accountEmail: 'dev@example.com',
    });
    expect(ctx.session.id).toBe('agy-sess-4b2c1d9e');
    expect(ctx.session.name).toBe('Unified Statusline Engine');
    expect(ctx.session.agentState).toBe('working');
    expect(ctx.session.effort).toBe('high');
    expect(ctx.session.vimMode).toBe('INSERT');

    expect(ctx.model).toEqual({
      id: 'gemini-4-neon',
      displayName: 'Gemini 4 Neon',
      reasoningEffort: 'high',
    });

    expect(ctx.cost).toEqual({
      totalUsd: 0.314,
      subagentUsd: 0.042,
      estimated: false,
    });
    expect(ctx.session.cycleMode).toBe('auto');
    expect(ctx.session.toolConfirmationPending).toBe(false);
    expect(ctx.session.pendingInputCount).toBe(0);
    expect(ctx.session.exceeds200k).toBe(false);
    // AGY additive cache ratio: 440000 / (124000 + 440000 + 46000) = 440000 / 610000
    expect(ctx.promptCache?.hitRatio).toBeCloseTo(440000 / 610000, 5);
    expect(ctx.sandbox).toEqual({ enabled: true, allowNetwork: true });
    expect(ctx.agents).toEqual({
      activeName: 'antigravity',
      subagents: [
        { name: 'qa-bot', role: 'qa', model: 'gemini-4-hydrogen', status: 'running' },
        { name: 'ui-bot', role: 'ui', model: 'gemini-4-neon', status: 'done' },
      ],
      backgroundTasks: 4,
      artifacts: 3,
    });

    // remaining_fraction 0.72 -> usedPercent 28, remainingPercent 72
    expect(ctx.quotas?.fiveHour).toEqual({
      label: 'gemini-5h',
      usedPercent: 28,
      remainingPercent: 72,
      resetsAt: Date.parse('2026-12-02T10:15:00Z'),
      windowSeconds: 18_000,
    });
    expect(ctx.quotas?.weekly).toEqual({
      label: 'gemini-weekly',
      usedPercent: 19,
      remainingPercent: 81,
      resetsAt: Date.parse('2026-12-07T00:00:00Z'),
      windowSeconds: 604_800,
    });
    expect(ctx.quotas?.credits).toEqual({ remaining: 480 });
    expect(Object.keys(ctx.quotas?.modelQuotas ?? {}).sort()).toEqual([
      'gemini-5h',
      'gemini-weekly',
    ]);
    expect(ctx.quotas?.modelQuotas?.ai_credits).toBeUndefined();
    expect(ctx.quotas?.bankedResets).toEqual({
      totalRemaining: 2,
      claimableCount: 1,
      soonestExpireAt: Date.parse('2026-12-10T00:00:00Z'),
    });

    expect(ctx.vcs).toEqual({
      type: 'git',
      branch: 'feat/multi-harness',
      worktree: undefined,
      dirty: true,
    });
    // Reserves symmetric 2-col left + 2-col right horizontal inset on payload terminal_width when options.terminalWidth is omitted
    expect(ctx.terminal.width).toBe(116);
    expect(ctx.terminal.insetLeft).toBe(2);
  });

  it('converts reset_in_seconds, skips disabled buckets, and prefers active model-family quota', () => {
    const now = 1_796_200_000_000;
    const ctx = parsePayload(
      {
        cwd: '/tmp',
        model: { id: 'gemini-4-neon', display_name: 'Gemini 4 Neon' },
        quota: {
          disabled_bucket: { remaining_fraction: 0.1, disabled: true },
          'claude-5h': { remaining_fraction: 0.9, reset_in_seconds: 3600 },
          'gemini-4-neon': { remaining_fraction: 0.35, reset_in_seconds: 3600 },
          'gpt-weekly': { remaining_fraction: 0.95, reset_in_seconds: 300_000 },
          'gemini-weekly': { remaining_fraction: 0.55, reset_in_seconds: 300_000 },
          g1_credits: { remaining_amount: 120 },
        },
        vcs: { type: 'jj', branch: 'my-change', client: 'ws-1', dirty: false },
        terminal_width: 90,
      },
      { harness: 'agy', now, terminalWidth: 80 },
    );

    // Matches gemini family (+100) over claude/gpt buckets
    expect(ctx.quotas?.fiveHour).toEqual({
      label: 'gemini-4-neon',
      usedPercent: 65,
      remainingPercent: 35,
      resetsAt: now + 3_600_000,
      windowSeconds: 18_000,
    });
    expect(ctx.quotas?.weekly?.label).toBe('gemini-weekly');
    expect(ctx.quotas?.weekly?.usedPercent).toBe(45);
    expect(ctx.quotas?.credits).toEqual({ remaining: 120 });
    expect(ctx.quotas?.extra?.disabled_bucket).toBeUndefined();
    expect(ctx.vcs).toEqual({
      type: 'jj',
      branch: 'my-change',
      worktree: 'ws-1',
      dirty: false,
    });
    // Explicit options.terminalWidth takes priority over payload terminal_width
    expect(ctx.terminal.width).toBe(80);
  });

  it('normalizes AGY effort to lowercase from both model.effort and parenthesized model.display_name', () => {
    const withBoth = parseAgyPayload(
      {
        cwd: '/tmp',
        model: {
          id: 'Gemini 4 Neon (XHigh)',
          display_name: 'Gemini 4 Neon (XHigh)',
          effort: 'XHigh',
        },
      },
      { terminalWidth: 100 },
    );
    expect(withBoth.model).toEqual({
      id: 'Gemini 4 Neon (XHigh)',
      displayName: 'Gemini 4 Neon',
      reasoningEffort: 'xhigh',
    });
    expect(withBoth.session.effort).toBe('xhigh');

    const embeddedOnly = parseAgyPayload(
      {
        cwd: '/tmp',
        model: {
          id: 'Claude Opus 5.5 (Medium)',
          display_name: 'Claude Opus 5.5 (Medium)',
        },
      },
      { terminalWidth: 100 },
    );
    expect(embeddedOnly.model).toEqual({
      id: 'Claude Opus 5.5 (Medium)',
      displayName: 'Claude Opus 5.5',
      reasoningEffort: 'medium',
    });
    expect(embeddedOnly.session.effort).toBe('medium');

    const explicitOnlyUpper = parseAgyPayload(
      {
        cwd: '/tmp',
        model: {
          id: 'gemini-4-neon',
          display_name: 'Gemini 4 Neon',
          effort: 'HIGH',
        },
      },
      { terminalWidth: 100 },
    );
    expect(explicitOnlyUpper.model).toEqual({
      id: 'gemini-4-neon',
      displayName: 'Gemini 4 Neon',
      reasoningEffort: 'high',
    });
    expect(explicitOnlyUpper.session.effort).toBe('high');

    const nonEffortSuffix = parseAgyPayload(
      {
        cwd: '/tmp',
        model: {
          id: 'gemini-4-neon-preview',
          display_name: 'Gemini 4 Neon (Preview)',
          effort: 'High',
        },
      },
      { terminalWidth: 100 },
    );
    expect(nonEffortSuffix.model).toEqual({
      id: 'gemini-4-neon-preview',
      displayName: 'Gemini 4 Neon (Preview)',
      reasoningEffort: 'high',
    });

    const multiParens = parseAgyPayload(
      {
        cwd: '/tmp',
        model: {
          id: 'claude-opus-5-5-1m',
          display_name: 'Claude Opus 5.5 (1M) (Max)',
        },
      },
      { terminalWidth: 100 },
    );
    expect(multiParens.model).toEqual({
      id: 'claude-opus-5-5-1m',
      displayName: 'Claude Opus 5.5 (1M)',
      reasoningEffort: 'max',
    });
    expect(multiParens.session.effort).toBe('max');
  });
});

describe('GrokAdapter', () => {
  it('parses all verified Grok CLI 2.0.7 fields and computes turnDurationMs', () => {
    const raw = loadFixture('grok-payload.json');
    const now = 1_796_198_400_000; // 4200ms after turn.started_at_ms (1796198395800)
    const ctx = parsePayload(raw, { now, terminalWidth: 110, colorLevel: 2 });

    expect(ctx.harness).toEqual({
      id: 'grok',
      displayName: 'Grok',
      version: '2.0.7',
    });
    expect(ctx.session.id).toBe('grok-sess-8e1f03a4');
    expect(ctx.session.name).toBe('perf-profiling');
    expect(ctx.session.promptId).toBe('prompt-21');
    expect(ctx.session.effort).toBe('medium');
    expect(ctx.session.durationMs).toBe(1345000);
    expect(ctx.session.turnDurationMs).toBe(4200);

    expect(ctx.model).toEqual({
      id: 'grok-4.7',
      displayName: 'Grok 4.7',
      reasoningEffort: 'medium',
    });

    // usablePercent normalized against auto_compact_threshold_percent (85): 74 / 85 * 100 = 87.1
    expect(ctx.contextWindow).toEqual({
      usedTokens: 189440,
      maxTokens: 256000,
      usedPercent: 74,
      remainingPercent: 26,
      usablePercent: 87.1,
    });

    expect(ctx.tokens).toEqual({
      input: 312800,
      output: 41200,
      cachedRead: 142000,
      cachedWrite: 18400,
      total: 354000,
    });

    expect(ctx.cost).toEqual({ totalUsd: 0.624 });
    expect(ctx.session.apiDurationMs).toBe(198400);
    // Grok speed from cost.total_api_duration_ms
    expect(ctx.speed).toEqual({
      outputTokPerSec: 207.66,
      inputTokPerSec: 1576.61,
      totalTokPerSec: 1784.27,
      source: 'api-duration',
    });
    // Grok inclusive session_usage (312800 < 312800 + 142000 + 18400 -> denom = 312800)
    expect(ctx.promptCache?.hitRatio).toBeCloseTo(142000 / 312800, 5);
    expect(ctx.workspace).toEqual({
      cwd: '/Users/dev/projects/xstatusline',
      projectDir: '/Users/dev/projects/xstatusline',
      repoRoot: '/Users/dev/projects/xstatusline',
    });
    expect(ctx.vcs).toEqual({
      type: 'git',
      branch: 'feat/multi-harness',
      worktree: 'perf-wt',
      remoteHost: 'github.com',
      remoteOwner: 'dev',
      remoteRepo: 'xstatusline',
    });
  });

  it('clamps future turn.started_at_ms to 0 and leaves turnDurationMs undefined between turns', () => {
    const futureCtx = parsePayload(
      { trigger: 'state', cwd: '/repo', turn: { started_at_ms: 2_000_000_000_000 } },
      { now: 1_900_000_000_000 },
    );
    expect(futureCtx.session.turnDurationMs).toBe(0);

    const idleCtx = grokAdapter.parse({ trigger: 'refresh_interval', cwd: '/repo' });
    expect(idleCtx.session.turnDurationMs).toBeUndefined();
  });

  it('defers implausible native api-duration speed (> 1000 out tok/s) on resumed Grok sessions while retaining apiDurationMs', () => {
    const resumedCtx = grokAdapter.parse({
      schema_version: 1,
      trigger: 'state',
      cwd: '/repo',
      cost: { total_api_duration_ms: 2_000 },
      context_window: {
        session_input_tokens: 584_663,
        session_output_tokens: 15_454,
      },
    });
    expect(resumedCtx.session.apiDurationMs).toBe(2_000);
    expect(resumedCtx.speed).toBeUndefined();
  });
});

describe('CodexAdapter', () => {
  it('parses all verified Codex 0.173.0 StatuslineState fields accurately', () => {
    const raw = loadFixture('codex-state.json');
    const ctx = codexAdapter.parse(raw, { terminalWidth: 120, colorLevel: 3 });

    expect(ctx.harness).toEqual({
      id: 'codex',
      displayName: 'Codex',
      version: '0.173.0',
      planTier: 'Pro',
      profile: 'default',
    });
    expect(ctx.session).toEqual({
      id: 'thr_0196f8b2a1c4',
      name: 'Codex MCP Footer',
      agentState: 'thinking',
      effort: 'xhigh',
      fastMode: undefined,
      cycleMode: 'on-request',
      approvalReviewer: 'user',
    });
    expect(ctx.model).toEqual({
      id: 'gpt-6.2-sol',
      displayName: 'GPT-6.2-Sol',
      reasoningEffort: 'xhigh',
      provider: 'openai',
      accessProgram: 'standard',
    });
    expect(ctx.contextWindow).toEqual({
      usedTokens: 110000,
      maxTokens: 200000,
      usedPercent: 55,
      remainingPercent: 45,
      usablePercent: 68.8,
    });
    expect(ctx.tokens).toEqual({
      input: 225400,
      output: 27900,
      cachedRead: 134000,
      cachedWrite: 12800,
      total: 253300,
    });
    // CRITICAL: Codex `total_input_tokens` is INCLUSIVE (134000 / 225400, NOT additive!)
    expect(ctx.promptCache?.hitRatio).toBeCloseTo(134000 / 225400, 5);
    expect(ctx.speed).toBeUndefined();
    expect(ctx.cost).toEqual({ totalUsd: 0.295 });
    expect(ctx.sandbox).toEqual({
      enabled: true,
      allowNetwork: false,
      profileName: 'Workspace Write',
      fileSystemType: 'restricted',
    });
    expect(ctx.quotas?.fiveHour).toEqual({
      label: '5h',
      usedPercent: 48,
      remainingPercent: 52,
      resetsAt: 1796209200 * 1000,
      windowSeconds: 18_000,
    });
    expect(ctx.quotas?.weekly).toEqual({
      label: '7d',
      usedPercent: 31,
      remainingPercent: 69,
      resetsAt: 1796630400 * 1000,
      windowSeconds: 604_800,
    });
    expect(ctx.quotas?.modelQuotas?.['codex-default']).toEqual({
      label: 'Codex',
      usedPercent: 48,
      remainingPercent: 52,
      resetsAt: 1796209200 * 1000,
      windowSeconds: 18_000,
    });
    expect(ctx.quotas?.credits).toEqual({ used: 42 });
    expect(ctx.workspace).toEqual({ cwd: '/Users/dev/projects/xstatusline' });
  });

  it('preserves Codex rate limit used_percent exceeding 100', () => {
    const ctx = codexAdapter.parse({
      app: { cli_version: '0.173.0', display_mode: 'standard' },
      account: {
        rate_limits: [
          {
            limit_id: 'main',
            limit_name: null,
            primary_limit: { used_percent: 115, window_minutes: 300, resets_at: 1796209200 },
            secondary_limit: null,
          },
        ],
      },
      thread: { id: 't1', name: null, workspace: { cwd: '/tmp' } },
    });

    expect(ctx.quotas?.fiveHour?.usedPercent).toBe(115);
    expect(ctx.quotas?.fiveHour?.remainingPercent).toBe(0);
  });
});

describe('Adapter Registry, GenericAdapter & Fixtures', () => {
  it('registers all 6 adapters and parses JSON strings safely', () => {
    expect(Object.keys(ADAPTER_REGISTRY).sort()).toEqual([
      'agy',
      'claude',
      'codex',
      'generic',
      'grok',
      'pi',
    ]);
    expect(listAdapters()).toHaveLength(6);
    expect(getAdapter('agy')).toBe(agyAdapter);
    expect(getAdapter('generic')).toBe(genericAdapter);

    const parsedFromStr = parsePayload(JSON.stringify({ model: 'custom-llm', cwd: '/work' }));
    expect(parsedFromStr.harness.id).toBe('generic');
    expect(parsedFromStr.model?.displayName).toBe('custom-llm');
    expect(parsedFromStr.workspace.cwd).toBe('/work');

    // Malformed JSON never throws
    const bad = parsePayload('{invalid json');
    expect(bad.harness.id).toBe('generic');
    expect(bad.workspace.cwd).toBe('');
  });

  it('provides rich mock raw payloads and status contexts for all 4 primary harnesses', () => {
    for (const harnessId of PRIMARY_HARNESS_IDS) {
      expect(MOCK_RAW_PAYLOADS[harnessId]).toBeDefined();
      expect(detectHarnessFromPayload(MOCK_RAW_PAYLOADS[harnessId])).toBe(harnessId);

      const ctx = getMockStatusContext(harnessId, { terminalWidth: 100, colorLevel: 3 });
      expect(ctx.harness.id).toBe(harnessId);
      expect(ctx.model?.displayName).toBeTruthy();
      expect(ctx.contextWindow?.usedPercent).toBeGreaterThan(0);
      expect(ctx.vcs?.branch).toBeTruthy();
      expect(ctx.terminal).toEqual({ width: 100, colorLevel: 3 });
    }
    expect(getMockStatusContext('grok').session.turnDurationMs).toBeGreaterThan(0);
    expect(getMockStatusContext('agy').session.agentState).toBe('working');
    expect(getMockStatusContext('codex').session.agentState).toBe('thinking');
  });

  it('exposes all extended preview fields in enriched mock status contexts across all 4 harnesses', () => {
    const now = 1_796_200_000_000;
    const claudeMock = getMockStatusContext('claude', { terminalWidth: 110, now });
    expect(claudeMock.session.promptId).toBe('prompt-14');
    expect(claudeMock.workspace.addedDirs).toEqual([
      '/Users/dev/projects/shared-kit',
      '/Users/dev/projects/docs',
    ]);
    expect(claudeMock.promptCache?.ttlSeconds).toBe(300);
    expect(claudeMock.promptCache?.ttlLabel).toBe('5m');
    expect(claudeMock.promptCache?.expectedRebuilds).toBe(1);
    expect(claudeMock.promptCache?.missRecacheTokens).toBe(18400);
    expect(claudeMock.promptCache?.lastMissAt).toBe(now - 180_000);
    expect(claudeMock.promptCache?.lastMissCause).toEqual({
      causes: ['tools_changed'],
      toolsAdded: 2,
      toolsRemoved: 0,
      systemCharDelta: 0,
    });
    expect(claudeMock.promptCache?.missCauses).toEqual({ tools_changed: 1 });
    expect(claudeMock.quotas?.extra?.spend_limit).toMatchObject({
      usedUsd: 18.2,
      limitUsd: 100,
      currency: 'USD',
      period: 'monthly',
    });
    expect(claudeMock.quotas?.modelQuotas?.sonnet?.usedPercent).toBe(14.5);
    expect(claudeMock.quotas?.modelQuotas?.opus?.usedPercent).toBe(29);
    expect(claudeMock.vcs?.worktreeMode).toBe(true);
    expect(claudeMock.vcs?.originalBranch).toBe('main');
    expect(claudeMock.vcs?.worktreeBranch).toBe('feat/multi-harness');
    expect(claudeMock.vcs?.pr?.kind).toBe('pr');

    const agyMock = getMockStatusContext('agy', { terminalWidth: 110, now });
    expect(Object.keys(agyMock.quotas?.modelQuotas ?? {}).sort()).toEqual([
      'claude-5h',
      'gemini-5h',
      'gemini-weekly',
      'gpt-5h',
    ]);
    expect(agyMock.quotas?.fiveHour?.label).toBe('gemini-5h');

    const grokMock = getMockStatusContext('grok', { terminalWidth: 110, now });
    expect(grokMock.harness.planTier).toBe('Premium');
    expect(grokMock.workspace.repoRoot).toBe('/Users/dev/projects/xstatusline');
    expect(grokMock.quotas?.extra?.['on-demand']).toMatchObject({
      usedUsd: 12.4,
      limitUsd: 50,
      currency: 'USD',
      period: 'on-demand',
    });

    const codexMock = getMockStatusContext('codex', { terminalWidth: 110, now });
    expect(codexMock.harness.profile).toBe('work');
    expect(codexMock.model?.provider).toBe('openai');
    expect(codexMock.model?.accessProgram).toBe('standard');
    expect(codexMock.session.approvalReviewer).toBe('user');
    expect(codexMock.sandbox?.fileSystemType).toBe('restricted');
    expect(Object.keys(codexMock.quotas?.modelQuotas ?? {}).sort()).toEqual([
      'codex-default',
      'gpt-6.2-mini',
    ]);
  });
});

describe('Shared adapter helpers & Phase 1b extended harness fields', () => {
  it('parses context window env overrides, fallbacks, model hints, and compact durations accurately', () => {
    expect(parseContextWindowOverride({})).toEqual({});
    expect(
      parseContextWindowOverride({
        XSTATUSLINE_CONTEXT_WINDOW_SIZE: '1M',
        CCSTATUSLINE_CONTEXT_WINDOW_SIZE: '200k',
      }),
    ).toEqual({ override: 1_000_000 });
    expect(
      parseContextWindowOverride({
        XSTATUSLINE_CONTEXT_WINDOW_SIZE: 'invalid',
        CCSTATUSLINE_CONTEXT_WINDOW_SIZE: '256,000',
        CCSTATUSLINE_CONTEXT_SIZE_FALLBACK: '1_000_000',
      }),
    ).toEqual({ override: 256_000, fallback: 1_000_000 });
    expect(
      parseContextWindowOverride({
        XSTATUSLINE_CONTEXT_WINDOW_SIZE: '1.5555k',
        XSTATUSLINE_CONTEXT_SIZE_FALLBACK: '0.5M',
      }),
    ).toEqual({ override: 1_556, fallback: 500_000 });
    expect(
      parseContextWindowOverride({
        XSTATUSLINE_CONTEXT_WINDOW_SIZE: '1000.6',
      }),
    ).toEqual({ override: 1_001 });
    // Rejects <1000, negatives, consecutive separators, and unsupported suffixes
    for (const bad of ['', '999', '0.5k', '-200k', '200,,000', '200_', '200g', 'abc']) {
      expect(parseContextWindowOverride({ XSTATUSLINE_CONTEXT_WINDOW_SIZE: bad })).toEqual({});
    }

    // Model context window hints
    expect(inferModelContextWindow('claude-opus-4-6[1m]')).toBe(1_000_000);
    expect(inferModelContextWindow('Claude Sonnet 4 (1M context)')).toBe(1_000_000);
    expect(inferModelContextWindow('Claude Opus 5.5 (1M) (Max)')).toBe(1_000_000);
    expect(inferModelContextWindow('Claude Sonnet 4 (200k context)')).toBe(200_000);
    expect(inferModelContextWindow('Model 256k ctx')).toBe(256_000);
    expect(inferModelContextWindow('claude-opus-4-6')).toBeUndefined();
    expect(inferModelContextWindow('gpt-4o-mini')).toBeUndefined();
    expect(inferModelContextWindow('model [500]')).toBeUndefined();
    expect(inferModelContextWindow(undefined)).toBeUndefined();

    // Compact duration parsing
    expect(parseDurationSeconds(300)).toBe(300);
    expect(parseDurationSeconds(0)).toBe(0);
    expect(parseDurationSeconds('5m')).toBe(300);
    expect(parseDurationSeconds('1h')).toBe(3600);
    expect(parseDurationSeconds('300s')).toBe(300);
    expect(parseDurationSeconds('1h30m')).toBe(5400);
    expect(parseDurationSeconds('1.5h')).toBe(5400);
    expect(parseDurationSeconds('1d')).toBe(86400);
    expect(parseDurationSeconds(' 10 min ')).toBe(600);
    expect(parseDurationSeconds('300')).toBe(300);
    expect(parseDurationSeconds('500ms')).toBe(0.5);
    for (const bad of [-5, Number.NaN, '', 'abc', '-5m', '5m extra', '5x', null, {}]) {
      expect(parseDurationSeconds(bad)).toBeUndefined();
    }
  });

  it('parses extended Claude prompt_cache, spend_limit, modelQuotas, added_dirs, worktree, mr kind, prompt_id, and env overrides', () => {
    const missSec = 1_796_198_220;
    const ctx = claudeAdapter.parse(
      {
        cwd: '/repo',
        prompt_id: 'prm-42',
        model: { id: 'claude-opus-4-6[1m]', display_name: 'Claude Opus 4.6 (1M context)' },
        workspace: {
          current_dir: '/repo',
          added_dirs: ['/shared/a', '  ', '/shared/b'],
        },
        context_window: {
          context_window_size: 200_000,
          used_percentage: 42,
          remaining_percentage: 58,
          current_usage: {
            input_tokens: 20_000,
            cache_creation_input_tokens: 10_000,
            cache_read_input_tokens: 54_000,
          },
        },
        prompt_cache: {
          warm: true,
          caching_observed: true,
          ttl: '1h',
          hit_ratio: 0.85,
          requests: 20,
          misses: 2,
          expected_rebuilds: 1,
          cache_write_tokens: 10_000,
          miss_recache_tokens: 45_000,
          last_miss_at: missSec,
          last_miss_cause: {
            causes: ['tools_changed', 'system_prompt_changed'],
            tools_added: 3,
            tools_removed: 1,
            system_char_delta: 256,
          },
          miss_causes: {
            tools_changed: 2,
            ttl_expired: 1,
            __proto__: 99,
          },
        },
        rate_limits: {
          spend_limit: {
            used_usd: 25,
            limit_usd: 100,
            period: 'monthly',
            currency: 'EUR',
            resets_at: 1_798_761_600,
          },
          seven_day_sonnet: { used_percentage: 12.5, resets_at: 1_796_544_000 },
          seven_day_opus: { used_percentage: 44.0, resets_at: 1_796_544_000 },
        },
        worktree: {
          name: 'wt-mr',
          branch: 'feat/gl-mr',
          original_cwd: '/orig/repo',
          original_branch: 'develop',
        },
        pr: {
          number: 77,
          url: 'https://gitlab.com/org/repo/-/merge_requests/77',
          kind: 'mr',
          title: 'GitLab MR support',
          is_draft: true,
        },
      },
      {
        terminalWidth: 100,
        env: { XSTATUSLINE_CONTEXT_WINDOW_SIZE: '1M' },
      },
    );

    expect(ctx.session.promptId).toBe('prm-42');
    expect(ctx.workspace).toEqual({
      cwd: '/repo',
      projectDir: '/orig/repo',
      addedDirs: ['/shared/a', '/shared/b'],
    });
    // Hard env override 1M recalculates usedPercent/remainingPercent/usablePercent from 84,000 / 1,000,000
    expect(ctx.contextWindow).toEqual({
      usedTokens: 84_000,
      maxTokens: 1_000_000,
      usedPercent: 8.4,
      remainingPercent: 91.6,
      usablePercent: 10.5,
    });
    expect(ctx.promptCache).toEqual({
      hitRatio: 0.85,
      warm: true,
      ttlSeconds: 3600,
      ttlLabel: '1h',
      requests: 20,
      misses: 2,
      expectedRebuilds: 1,
      cacheWriteTokens: 10_000,
      missRecacheTokens: 45_000,
      lastMissAt: missSec * 1000,
      lastMissCause: {
        causes: ['tools_changed', 'system_prompt_changed'],
        toolsAdded: 3,
        toolsRemoved: 1,
        systemCharDelta: 256,
      },
      missCauses: {
        tools_changed: 2,
        ttl_expired: 1,
      },
    });
    expect(ctx.quotas?.extra?.spend_limit).toEqual({
      label: 'monthly',
      usedPercent: 25,
      remainingPercent: 75,
      resetsAt: 1_798_761_600 * 1000,
      usedUsd: 25,
      limitUsd: 100,
      currency: 'EUR',
      period: 'monthly',
    });
    expect(ctx.quotas?.modelQuotas).toEqual({
      sonnet: {
        label: 'sonnet',
        usedPercent: 12.5,
        remainingPercent: 87.5,
        resetsAt: 1_796_544_000 * 1000,
        windowSeconds: 604_800,
      },
      opus: {
        label: 'opus',
        usedPercent: 44,
        remainingPercent: 56,
        resetsAt: 1_796_544_000 * 1000,
        windowSeconds: 604_800,
      },
    });
    expect(ctx.vcs).toEqual({
      type: 'git',
      branch: 'feat/gl-mr',
      worktree: 'wt-mr',
      worktreeMode: true,
      worktreeBranch: 'feat/gl-mr',
      originalBranch: 'develop',
      pr: {
        number: 77,
        url: 'https://gitlab.com/org/repo/-/merge_requests/77',
        kind: 'mr',
        isDraft: true,
        title: 'GitLab MR support',
      },
    });

    // Model hint applies when payload omits context_window_size; empty worktree still sets worktreeMode=true
    const hintCtx = claudeAdapter.parse(
      {
        cwd: '/repo',
        model: { id: 'claude-sonnet-4-5', display_name: 'Claude Sonnet 4.5 (1M context)' },
        context_window: {
          current_usage: { input_tokens: 100_000 },
        },
        worktree: {},
        prompt_cache: {
          ttl: '5m',
          last_miss_at: '2026-12-02T10:00:00Z',
          last_miss_cause: 'ttl_expired',
        },
      },
      { env: {} },
    );
    expect(hintCtx.contextWindow).toEqual({
      usedTokens: 100_000,
      maxTokens: 1_000_000,
      usedPercent: 10,
      remainingPercent: 90,
      usablePercent: 12.5,
    });
    expect(hintCtx.vcs?.worktreeMode).toBe(true);
    expect(hintCtx.promptCache?.ttlSeconds).toBe(300);
    expect(hintCtx.promptCache?.ttlLabel).toBe('5m');
    expect(hintCtx.promptCache?.lastMissAt).toBe(Date.parse('2026-12-02T10:00:00Z'));
    expect(hintCtx.promptCache?.lastMissCause).toEqual({ causes: ['ttl_expired'] });

    // Env fallback applies only when payload and model hint are absent
    const fallbackCtx = claudeAdapter.parse(
      {
        cwd: '/repo',
        model: { id: 'claude-sonnet-4-5', display_name: 'Claude Sonnet 4.5' },
        context_window: { current_usage: { input_tokens: 50_000 } },
      },
      { env: { CCSTATUSLINE_CONTEXT_SIZE_FALLBACK: '200k' } },
    );
    expect(fallbackCtx.contextWindow?.maxTokens).toBe(200_000);
    expect(fallbackCtx.contextWindow?.usedPercent).toBe(25);
  });

  it('preserves AGY hg VCS, populates multi-bucket modelQuotas, and honors context window env override', () => {
    const now = 1_796_200_000_000;
    const ctx = parseAgyPayload(
      {
        cwd: '/repo',
        model: { id: 'gemini-4-neon', display_name: 'Gemini 4 Neon' },
        context_window: {
          context_window_size: 1_000_000,
          used_percentage: 50,
          current_usage: { input_tokens: 100_000 },
        },
        quota: {
          'gemini-5h': { remaining_fraction: 0.7, reset_in_seconds: 3600 },
          'claude-5h': { remaining_fraction: 0.9, reset_in_seconds: 3600 },
          'gpt-weekly': { remaining_fraction: 0.85, reset_in_seconds: 300_000 },
          ai_credits: { remaining_amount: 250 },
          disabled_one: { remaining_fraction: 0.5, disabled: true },
        },
        vcs: { type: 'hg', branch: 'default', client: 'citc-1', dirty: true },
      },
      {
        now,
        terminalWidth: 100,
        env: { CCSTATUSLINE_CONTEXT_WINDOW_SIZE: '500k' },
      },
    );

    expect(ctx.vcs).toEqual({
      type: 'hg',
      branch: 'default',
      worktree: 'citc-1',
      dirty: true,
    });
    expect(Object.keys(ctx.quotas?.modelQuotas ?? {}).sort()).toEqual([
      'claude-5h',
      'gemini-5h',
      'gpt-weekly',
    ]);
    expect(ctx.quotas?.modelQuotas?.ai_credits).toBeUndefined();
    expect(ctx.quotas?.modelQuotas?.disabled_one).toBeUndefined();
    expect(ctx.contextWindow).toEqual({
      usedTokens: 100_000,
      maxTokens: 500_000,
      usedPercent: 20,
      remainingPercent: 80,
      usablePercent: 25,
    });
  });

  it('parses Grok prompt_id, repoRoot fallback from main_worktree_root, and context window env override', () => {
    const ctx = grokAdapter.parse(
      {
        trigger: 'state',
        cwd: '/worktrees/wt-1/packages/app',
        prompt_id: 'grok-prompt-99',
        workspace: { current_dir: '/worktrees/wt-1/packages/app' },
        worktree: {
          name: 'wt-1',
          branch: 'feat/wt',
          main_worktree_root: '/repos/main-repo',
        },
        context_window: {
          context_window_size: 256_000,
          context_tokens: 100_000,
          used_percentage: 39.1,
          auto_compact_threshold_percent: 80,
        },
      },
      {
        terminalWidth: 100,
        env: { XSTATUSLINE_CONTEXT_WINDOW_SIZE: '500k' },
      },
    );

    expect(ctx.session.promptId).toBe('grok-prompt-99');
    expect(ctx.workspace).toEqual({
      cwd: '/worktrees/wt-1/packages/app',
      projectDir: '/repos/main-repo',
      repoRoot: '/repos/main-repo',
    });
    expect(ctx.contextWindow).toEqual({
      usedTokens: 100_000,
      maxTokens: 500_000,
      usedPercent: 20,
      remainingPercent: 80,
      usablePercent: 25,
    });
  });

  it('parses extended Codex profile, model metadata, approval reviewer, fs type, modelQuotas, and env override', () => {
    const ctx = codexAdapter.parse(
      {
        app: { cli_version: '0.173.0' },
        config: { profile: 'reviewer-profile' },
        account: {
          rate_limits: [
            {
              limit_id: 'codex-default',
              limit_name: 'Codex',
              primary_limit: { used_percent: 30, window_minutes: 300 },
              secondary_limit: { used_percent: 20, window_minutes: 10080 },
            },
            {
              limit_id: null,
              limit_name: 'GPT-5.3 Spark',
              primary_limit: null,
              secondary_limit: { used_percent: 12, window_minutes: 10080 },
            },
            {
              limit_id: '__proto__',
              limit_name: 'Unsafe',
              primary_limit: { used_percent: 5, window_minutes: 300 },
            },
          ],
        },
        thread: {
          id: 'thr_ext',
          model: {
            id: 'gpt-6.2-sol',
            display_name: 'GPT-6.2-Sol',
            provider: 'openai',
            access_program: 'early-access',
            reasoning_level: 'high',
          },
          usage: {
            context: {
              context_window_size: 200_000,
              used_tokens: 80_000,
              used_percentage: 40,
            },
          },
          approval: { policy: 'on-request', reviewer: 'guardian' },
          permissions: { file_system: { type: 'read-only' } },
          workspace: { cwd: '/repo' },
        },
      },
      {
        terminalWidth: 100,
        env: { XSTATUSLINE_CONTEXT_WINDOW_SIZE: '400k' },
      },
    );

    expect(ctx.harness.profile).toBe('reviewer-profile');
    expect(ctx.model).toEqual({
      id: 'gpt-6.2-sol',
      displayName: 'GPT-6.2-Sol',
      reasoningEffort: 'high',
      provider: 'openai',
      accessProgram: 'early-access',
    });
    expect(ctx.session.approvalReviewer).toBe('guardian');
    expect(ctx.sandbox).toEqual({
      enabled: true,
      fileSystemType: 'read-only',
    });
    expect(ctx.quotas?.modelQuotas).toEqual({
      'codex-default': {
        label: 'Codex',
        usedPercent: 30,
        remainingPercent: 70,
        resetsAt: undefined,
        windowSeconds: 18_000,
      },
      'gpt-5.3-spark': {
        label: 'GPT-5.3 Spark',
        usedPercent: 12,
        remainingPercent: 88,
        resetsAt: undefined,
        windowSeconds: 604_800,
      },
      'limit-2': {
        label: 'Unsafe',
        usedPercent: 5,
        remainingPercent: 95,
        resetsAt: undefined,
        windowSeconds: 18_000,
      },
    });
    expect(ctx.contextWindow).toEqual({
      usedTokens: 80_000,
      maxTokens: 400_000,
      usedPercent: 20,
      remainingPercent: 80,
      usablePercent: 25,
    });
  });
});

describe('Enrichers (cache, git, transcript)', () => {
  it('reads/writes atomic TTL cache entries and expires stale entries', () => {
    const cacheDir = createTempDir('xsl-cache-test-');
    writeCache('git', '/repo/a', { branch: 'main' }, 2000, { cacheDir, now: 10_000 });
    expect(readCache('git', '/repo/a', 2000, { cacheDir, now: 11_500 })).toEqual({
      branch: 'main',
    });
    expect(readCache('git', '/repo/a', 2000, { cacheDir, now: 12_500 })).toBeNull();

    clearCache('git', { cacheDir });
    expect(readCache('git', '/repo/a', 2000, { cacheDir, now: 10_500 })).toBeNull();
  });

  it('enriches real temporary git repository status without overwriting native fields', async () => {
    const repoDir = createTempDir('xsl-git-test-');
    const cacheDir = createTempDir('xsl-git-cache-');

    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir });

    fs.writeFileSync(path.join(repoDir, 'a.txt'), 'line1\nline2\n', 'utf8');
    execFileSync('git', ['add', 'a.txt'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });

    // Create staged, unstaged, and untracked changes
    fs.writeFileSync(path.join(repoDir, 'staged.txt'), 'hello\nworld\n', 'utf8');
    execFileSync('git', ['add', 'staged.txt'], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, 'a.txt'), 'line1\nchanged\nline3\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, 'untracked.txt'), 'new\n', 'utf8');

    const baseCtx = parsePayload({ cwd: repoDir }, { harness: 'claude' });
    const enriched = await enrichGit(baseCtx, { timeoutMs: 2000, cacheTtlMs: 5000, cacheDir });

    expect(enriched.vcs?.type).toBe('git');
    expect(enriched.vcs?.branch).toBe('main');
    expect(enriched.vcs?.dirty).toBe(true);
    expect(enriched.vcs?.staged).toBe(1);
    expect(enriched.vcs?.unstaged).toBe(1);
    expect(enriched.vcs?.untracked).toBe(1);
    expect(enriched.vcs?.insertions).toBeGreaterThanOrEqual(3);
    expect(enriched.vcs?.deletions).toBeGreaterThanOrEqual(1);

    // Preserves native branch when already present
    const withNativeBranch = {
      ...baseCtx,
      vcs: { type: 'git' as const, branch: 'native-branch', dirty: false },
    };
    const merged = await enrichGit(withNativeBranch, {
      timeoutMs: 2000,
      cacheTtlMs: 5000,
      cacheDir,
    });
    expect(merged.vcs?.branch).toBe('native-branch');
    expect(merged.vcs?.dirty).toBe(false);
    expect(merged.vcs?.staged).toBe(1);

    // Preserves jj VCS untouched without overwriting with git
    const jjCtx = {
      ...baseCtx,
      vcs: { type: 'jj' as const, branch: 'jj-bookmark', dirty: false },
    };
    expect(await enrichGit(jjCtx, { timeoutMs: 2000, cacheDir })).toEqual(jjCtx);

    // Linked git worktree detection
    const wtDir = path.join(createTempDir('xsl-git-wt-parent-'), 'linked-wt');
    execFileSync('git', ['worktree', 'add', '-b', 'wt-branch', wtDir], {
      cwd: repoDir,
      stdio: 'ignore',
    });
    const wtProbed = await probeGitStatus(wtDir, { timeoutMs: 2000, cacheTtlMs: 0, cacheDir });
    expect(wtProbed?.branch).toBe('wt-branch');
    expect(wtProbed?.worktree).toBe('linked-wt');

    // Non-git directory gracefully returns original context
    const nonGitDir = createTempDir('xsl-nongit-test-');
    expect(await probeGitStatus(nonGitDir, { timeoutMs: 2000, cacheDir })).toBeNull();
    const nonGitCtx = parsePayload({ cwd: nonGitDir }, { harness: 'claude' });
    expect(await enrichGit(nonGitCtx, { timeoutMs: 2000, cacheDir })).toEqual(nonGitCtx);
  });

  it('enriches missing tokens and duration from transcript JSONL tail safely', async () => {
    const dir = createTempDir('xsl-transcript-test-');
    const transcriptPath = path.join(dir, 'session.jsonl');

    const records = [
      JSON.stringify({
        timestamp: '2026-12-02T01:00:00.000Z',
        type: 'user',
        content: 'start',
      }),
      // Padding filler lines to exceed small maxTailBytes so head+tail reading is tested
      ...Array.from({ length: 40 }, (_, i) =>
        JSON.stringify({
          timestamp: `2026-12-02T01:00:${String(i + 1).padStart(2, '0')}.000Z`,
          note: 'x'.repeat(200),
        }),
      ),
      'not valid json line',
      JSON.stringify({
        timestamp: '2026-12-02T01:05:00.000Z',
        message: {
          id: 'msg-1',
          usage: {
            input_tokens: 1200,
            output_tokens: 450,
            cache_read_input_tokens: 8000,
            cache_creation_input_tokens: 1000,
          },
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-02T01:10:00.000Z',
        message: {
          id: 'msg-2',
          usage: {
            input_tokens: 1800,
            output_tokens: 550,
            cache_read_input_tokens: 10000,
            cache_creation_input_tokens: 200,
          },
        },
      }),
    ];
    fs.writeFileSync(transcriptPath, `${records.join('\n')}\n`, 'utf8');

    const baseCtx = parsePayload(
      {
        cwd: dir,
        transcript_path: transcriptPath,
        context_window: { context_window_size: 200000 },
      },
      { harness: 'claude' },
    );

    const enriched = await enrichTranscript(baseCtx, { maxTailBytes: 2048 });
    expect(enriched.session.durationMs).toBe(10 * 60 * 1000);
    expect(enriched.tokens).toEqual({
      input: 3000,
      output: 1000,
      cachedRead: 18000,
      cachedWrite: 1200,
      // Additive Claude transcript: input (3000) + output (1000) + cachedRead (18000) + cachedWrite (1200)
      total: 23200,
    });
    // Latest assistant context window: 1800 + 10000 + 200 = 12000
    expect(enriched.contextWindow?.usedTokens).toBe(12000);
    expect(enriched.contextWindow?.usedPercent).toBe(6);

    // Does not overwrite native duration or token fields when already present
    const nativeCtx = {
      ...baseCtx,
      session: { ...baseCtx.session, durationMs: 99_000 },
      tokens: { input: 500, output: 100, cachedRead: 200, cachedWrite: 50, total: 600 },
      contextWindow: { usedTokens: 750, maxTokens: 200000, usedPercent: 0.4 },
    };
    const untouched = await enrichTranscript(nativeCtx, { maxTailBytes: 2048 });
    expect(untouched).toEqual(nativeCtx);

    // Missing transcript file never throws
    const missingCtx = parsePayload(
      { cwd: dir, transcript_path: path.join(dir, 'does-not-exist.jsonl') },
      { harness: 'claude' },
    );
    expect(await enrichTranscript(missingCtx)).toEqual(missingCtx);
  });

  it('parses git remote URLs, exposes sha and remote origin in probeGitStatus', async () => {
    expect(parseGitRemoteUrl('https://github.com/dev/xstatusline.git')).toEqual({
      host: 'github.com',
      owner: 'dev',
      repo: 'xstatusline',
    });
    expect(parseGitRemoteUrl('git@gitlab.com:org/sub/my-repo.git')).toEqual({
      host: 'gitlab.com',
      owner: 'org/sub',
      repo: 'my-repo',
    });
    expect(parseGitRemoteUrl('ssh://git@github.com:22/dev/repo')).toEqual({
      host: 'github.com',
      owner: 'dev',
      repo: 'repo',
    });

    const repoDir = createTempDir('xsl-git-remote-');
    const cacheDir = createTempDir('xsl-git-remote-cache-');
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
    execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:dev/xstatusline.git'], {
      cwd: repoDir,
    });
    fs.writeFileSync(path.join(repoDir, 'f.txt'), 'hi\n', 'utf8');
    execFileSync('git', ['add', 'f.txt'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });

    const probed = await probeGitStatus(repoDir, { timeoutMs: 2000, cacheDir });
    expect(probed?.sha).toMatch(/^[0-9a-f]{7}$/);
    expect(probed?.conflicts).toBe(0);
    expect(probed?.remoteHost).toBe('github.com');
    expect(probed?.remoteOwner).toBe('dev');
    expect(probed?.remoteRepo).toBe('xstatusline');
  });

  it('resolves AGY legacy brain transcript paths and computes active-turn speed, turns, and compactions', async () => {
    const fakeHome = createTempDir('xsl-agy-home-');
    const convId = 'conv-abc-123';
    const actualPath = path.join(
      fakeHome,
      '.gemini',
      'antigravity-cli',
      'brain',
      convId,
      '.system_generated',
      'logs',
      'transcript.jsonl',
    );
    fs.mkdirSync(path.dirname(actualPath), { recursive: true });

    const lines = [
      JSON.stringify({ type: 'USER_INPUT', created_at: '2026-12-02T01:00:00.000Z' }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-02T01:00:05.000Z',
        input_tokens: 20_000,
        output_tokens: 500,
        cache_read_tokens: 80_000,
        cache_write_tokens: 0,
      }),
      // Tiny <1% glitch call should NOT count as compaction
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-02T01:00:06.000Z',
        input_tokens: 200,
        output_tokens: 50,
      }),
      JSON.stringify({ type: 'USER_INPUT', created_at: '2026-12-02T01:01:00.000Z' }),
      // >40% context drop (100k -> 30k) counts as 1 compaction, explicit duration_ms = 4000
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-02T01:01:04.000Z',
        duration_ms: 4000,
        input_tokens: 10_000,
        output_tokens: 450,
        cache_read_tokens: 20_000,
      }),
    ];
    fs.writeFileSync(actualPath, `${lines.join('\n')}\n`, 'utf8');

    const legacyPayloadPath = path.join(
      fakeHome,
      '.gemini',
      'antigravity',
      'brain',
      convId,
      '.system_generated',
      'logs',
      'transcript.jsonl',
    );
    expect(resolveTranscriptPath(legacyPayloadPath, { homeDir: fakeHome })).toBe(actualPath);

    const agyCtx = parsePayload(
      {
        cwd: '/repo',
        conversation_id: convId,
        transcript_path: legacyPayloadPath,
        model: { id: 'gemini-4-neon', display_name: 'Gemini 4 Neon' },
      },
      { harness: 'agy' },
    );

    const enriched = await enrichTranscript(agyCtx, { homeDir: fakeHome });
    expect(enriched.session.turnCount).toBe(2);
    expect(enriched.session.compactionCount).toBe(1);
    expect(enriched.speed?.source).toBe('transcript');
    // activeDuration = 5000 + 1000 + 4000 = 10000ms (10s), measuredOutput = 500 + 50 + 450 = 1000 => 100 tok/s
    expect(enriched.speed?.outputTokPerSec).toBe(100);
    expect(enriched.session.apiDurationMs).toBe(10_000);
  });

  it('enriches PR/MR status via review enricher with SSH alias resolution and pos/neg TTL cache', async () => {
    const sshMap = parseSshConfigHostMap(`
      Host gh-work
        HostName github.com
      Host gl-corp
        HostName gitlab.corp.example
    `);
    expect(sshMap.get('gh-work')).toBe('github.com');
    expect(sshMap.get('gl-corp')).toBe('gitlab.corp.example');

    expect(
      parseGitHubPrJson(
        JSON.stringify({
          number: 88,
          title: 'Add widgets v2',
          url: 'https://github.com/dev/xstatusline/pull/88',
          isDraft: false,
          reviewDecision: 'APPROVED',
        }),
      ),
    ).toEqual({
      number: 88,
      title: 'Add widgets v2',
      url: 'https://github.com/dev/xstatusline/pull/88',
      isDraft: false,
      reviewState: 'APPROVED',
    });

    expect(
      parseGitLabMrJson(
        JSON.stringify({
          iid: 19,
          title: 'WIP: MR',
          web_url: 'https://gitlab.com/org/repo/-/merge_requests/19',
          draft: true,
          state: 'opened',
        }),
      ),
    ).toEqual({
      number: 19,
      title: 'WIP: MR',
      url: 'https://gitlab.com/org/repo/-/merge_requests/19',
      isDraft: true,
      reviewState: 'OPENED',
    });

    const cacheDir = createTempDir('xsl-review-cache-');
    let execCalls = 0;
    const baseCtx = parsePayload({ cwd: '/repo' }, { harness: 'agy' });
    const ctxWithGit = {
      ...baseCtx,
      vcs: {
        type: 'git' as const,
        branch: 'feat/pr-test',
        remoteHost: 'gh-work',
        remoteOwner: 'dev',
        remoteRepo: 'xstatusline',
      },
    };

    const sshConfigContent = 'Host gh-work\n  HostName github.com\n';
    const enriched1 = await enrichReview(ctxWithGit, {
      cacheDir,
      now: 100_000,
      sshConfigContent,
      execCommand: async (cmd) => {
        execCalls += 1;
        expect(cmd).toBe('gh');
        return {
          ok: true,
          stdout: JSON.stringify({
            number: 142,
            url: 'https://github.com/dev/xstatusline/pull/142',
            reviewDecision: 'APPROVED',
            isDraft: false,
          }),
        };
      },
    });
    expect(execCalls).toBe(1);
    expect(enriched1.vcs?.pr?.number).toBe(142);

    // Within 60s positive TTL -> served from cache without calling execCommand again
    const enriched2 = await enrichReview(ctxWithGit, {
      cacheDir,
      now: 145_000,
      sshConfigContent,
      execCommand: async () => {
        execCalls += 1;
        return { ok: false, stdout: '' };
      },
    });
    expect(execCalls).toBe(1);
    expect(enriched2.vcs?.pr?.number).toBe(142);

    // Negative lookup cached for 15s TTL
    const missCtx = {
      ...ctxWithGit,
      vcs: { ...ctxWithGit.vcs, branch: 'feat/no-pr' },
    };
    let missCalls = 0;
    await enrichReview(missCtx, {
      cacheDir,
      now: 200_000,
      sshConfigContent,
      execCommand: async () => {
        missCalls += 1;
        return { ok: false, stdout: '' };
      },
    });
    expect(missCalls).toBe(1);
    // 10s later -> cached negative hit
    await enrichReview(missCtx, {
      cacheDir,
      now: 210_000,
      sshConfigContent,
      execCommand: async () => {
        missCalls += 1;
        return { ok: false, stdout: '' };
      },
    });
    expect(missCalls).toBe(1);
    // 20s later (> 15s negative TTL) -> retries
    await enrichReview(missCtx, {
      cacheDir,
      now: 220_000,
      sshConfigContent,
      execCommand: async () => {
        missCalls += 1;
        return { ok: false, stdout: '' };
      },
    });
    expect(missCalls).toBe(2);
  });

  it('covers Phase 2 adapter edge cases: AGY product/env/mixed-credits, remaining-only context, Grok additive cache, Codex multi-limits & no-TTY-probe, generic tokens/cost', () => {
    // AGY minimal product detection
    expect(
      detectHarnessFromPayload({
        product: 'antigravity-cli',
        cwd: '/repo',
        model: { id: 'gemini-4-neon' },
      }),
    ).toBe('agy');

    // AGY respects options.env for NO_COLOR and preserves 5h bucket carrying both remaining_fraction + remaining_amount
    const agyMixed = parseAgyPayload(
      {
        cwd: '/repo',
        model: { id: 'gemini-4-neon', display_name: 'Gemini 4 Neon' },
        context_window: { context_window_size: 200_000, remaining_percentage: 70 },
        quota: {
          'gemini-5h': {
            remaining_fraction: 0.6,
            remaining_amount: 40,
            reset_time: '2026-12-02T12:00:00Z',
          },
          'unparseable-weekly': {
            remaining_fraction: 0.5,
            reset_time: 'next monday',
          },
        },
      },
      { now: Date.parse('2026-12-02T10:00:00Z'), env: { NO_COLOR: '1' }, terminalWidth: 100 },
    );
    expect(agyMixed.terminal.colorLevel).toBe(0);
    expect(agyMixed.contextWindow?.usedPercent).toBe(30);
    expect(agyMixed.contextWindow?.usedTokens).toBe(60_000);
    expect(agyMixed.quotas?.fiveHour?.label).toBe('gemini-5h');
    expect(agyMixed.quotas?.fiveHour?.remainingAmount).toBe(40);
    expect(agyMixed.quotas?.weekly?.resetsAt).toBe('next monday');

    // Claude & Grok worktree.path basename extraction + remaining_percentage -> usedTokens derivation
    const claudeDerived = claudeAdapter.parse({
      cwd: '/repo',
      context_window: { context_window_size: 100_000, remaining_percentage: 60 },
      worktree: { path: '/Users/dev/worktrees/feat-auth/' },
    });
    expect(claudeDerived.contextWindow?.usedPercent).toBe(40);
    expect(claudeDerived.contextWindow?.usedTokens).toBe(40_000);
    expect(claudeDerived.vcs?.worktree).toBe('feat-auth');

    // Grok additive session_usage without session_input_tokens must NOT report bogus 100%
    const grokAdditive = grokAdapter.parse({
      trigger: 'state',
      cwd: '/repo',
      worktree: { path: 'C:\\worktrees\\perf-wt\\' },
      context_window: {
        context_window_size: 100_000,
        remaining_percentage: 75,
        session_input_tokens: -5, // invalid negative ignored
        session_usage: {
          input_tokens: 10_000,
          output_tokens: 1_000,
          cache_read_input_tokens: 90_000,
          cache_creation_input_tokens: 0,
        },
      },
    });
    expect(grokAdditive.tokens?.input).toBe(10_000);
    expect(grokAdditive.promptCache?.hitRatio).toBeCloseTo(0.9, 5);
    expect(grokAdditive.contextWindow?.usedTokens).toBe(25_000);
    expect(grokAdditive.vcs?.worktree).toBe('perf-wt');

    // Codex: multi rate_limits prefers active model/default, window_minutes <= 0 keeps fallback label,
    // fastMode, danger-full-access sandbox=false, and skips TTY probing when terminalWidth omitted
    const codexMulti = codexAdapter.parse(
      {
        app: { cli_version: '0.173.0' },
        account: {
          rate_limits: [
            {
              limit_id: 'other-model',
              limit_name: 'Other',
              primary_limit: { used_percent: 99, window_minutes: 300 },
            },
            {
              limit_id: 'gpt-6.2-sol',
              limit_name: 'GPT-6.2-Sol',
              primary_limit: { used_percent: 22, window_minutes: 0 },
              secondary_limit: { used_percent: 11, window_minutes: 10080 },
            },
          ],
        },
        thread: {
          id: 'thr_fast',
          model: { id: 'gpt-6.2-sol', display_name: 'GPT-6.2-Sol', service_tier: 'fast' },
          workspace: { cwd: '/tmp' },
          permissions: { type: 'danger-full-access', display_name: 'Full Access' },
        },
      },
      { env: { FORCE_COLOR: '2' } },
    );
    expect(codexMulti.quotas?.fiveHour?.usedPercent).toBe(22);
    expect(codexMulti.quotas?.fiveHour?.label).toBe('GPT-6.2-Sol');
    expect(codexMulti.quotas?.weekly?.usedPercent).toBe(11);
    expect(codexMulti.session.fastMode).toBe(true);
    expect(codexMulti.sandbox).toEqual({ enabled: false, profileName: 'Full Access' });
    expect(codexMulti.terminal.width).toBe(applyCodexChromeMargin(120));
    expect(applyCodexChromeMargin(129)).toBe(124);
    expect(applyCodexChromeMargin(30)).toBe(40);
    expect(codexMulti.terminal.colorLevel).toBe(2);

    // Generic adapter parses object model, tokens, lines-only cost, worktree, and ignores empty vcs {}
    const genCtx = genericAdapter.parse(
      {
        harness_name: 'MyCLI',
        model: { id: 'm1', name: 'My Model', effort: 'high' },
        context_window: { max_tokens: 100_000, remaining_percentage: 80 },
        tokens: { input: 5000, output: 1200, cachedRead: 3000 },
        cost: { total_lines_added: 12, total_lines_removed: 4 },
        vcs: {},
        cwd: '/work',
      },
      { env: { TERM: 'dumb' }, terminalWidth: 90 },
    );
    expect(genCtx.harness.displayName).toBe('MyCLI');
    expect(genCtx.model).toEqual({ id: 'm1', displayName: 'My Model', reasoningEffort: 'high' });
    expect(genCtx.contextWindow?.usedTokens).toBe(20_000);
    expect(genCtx.tokens).toEqual({
      input: 5000,
      output: 1200,
      cachedRead: 3000,
      cachedWrite: undefined,
      total: 9200,
    });
    expect(genCtx.cost).toEqual({ linesAdded: 12, linesRemoved: 4 });
    expect(genCtx.vcs).toBeUndefined();
    expect(genCtx.terminal.colorLevel).toBe(0);
  });

  it('handles transcript cache preservation, streaming dedup speed, pendingZeroDtStep, bare AGY dir, and traversal guard', async () => {
    const fakeHome = createTempDir('xsl-transcript-edge-');
    const convId = 'conv-edge-99';
    const agyLog = path.join(
      fakeHome,
      '.gemini',
      'antigravity-cli',
      'brain',
      convId,
      '.system_generated',
      'logs',
      'transcript.jsonl',
    );
    fs.mkdirSync(path.dirname(agyLog), { recursive: true });

    // 1. AGY transcript WITHOUT cache_read_tokens must NOT clobber live promptCache.hitRatio to 0
    // 2. Same-timestamp USER_INPUT + PLANNER_RESPONSE followed by second PLANNER_RESPONSE must NOT double-count dt
    fs.writeFileSync(
      agyLog,
      [
        JSON.stringify({ type: 'USER_INPUT', created_at: '2026-12-02T02:00:00.000Z' }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-02T02:00:00.000Z',
          input_tokens: 1000,
          output_tokens: 200,
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-02T02:00:02.000Z',
          input_tokens: 1000,
          output_tokens: 300,
        }),
        JSON.stringify({ type: 'TOOL_RESULT', created_at: '2026-12-02T02:00:04.000Z' }),
      ].join('\n') + '\n',
      'utf8',
    );

    // Bare directory path (no trailing slash) must resolve per JSDoc
    const bareLegacyDir = path.join(fakeHome, '.gemini', 'antigravity', 'brain', convId);
    expect(resolveTranscriptPath(bareLegacyDir, { homeDir: fakeHome })).toBe(agyLog);
    // Traversal ID rejected
    expect(
      resolveTranscriptPath(undefined, { conversationId: '../etc', homeDir: fakeHome }),
    ).toBeNull();

    const agyLive = parseAgyPayload(
      {
        cwd: '/repo',
        conversation_id: convId,
        transcript_path: bareLegacyDir,
        context_window: {
          context_window_size: 100_000,
          current_usage: { input_tokens: 2000, cache_read_input_tokens: 8000, output_tokens: 100 },
        },
      },
      { terminalWidth: 100 },
    );
    expect(agyLive.promptCache?.hitRatio).toBeCloseTo(0.8, 5);

    const enrichedAgy = await enrichTranscript(agyLive, { homeDir: fakeHome, needSpeed: true });
    // Live 80% cache hit ratio preserved instead of overwritten to 0
    expect(enrichedAgy.promptCache?.hitRatio).toBeCloseTo(0.8, 5);
    // Interval [00:00..00:02] (2s, 200 out) + [00:02..00:04] (2s, 300 out) = 4s total, 500 out -> 125 tok/s (NOT double-counted 6s!)
    expect(enrichedAgy.session.apiDurationMs).toBe(4_000);
    expect(enrichedAgy.speed?.outputTokPerSec).toBe(125);

    // When all fields present and needSpeed: false, AGY skips transcript read
    const completeAgy = {
      ...enrichedAgy,
      speed: undefined,
    };
    const skipped = await enrichTranscript(completeAgy, {
      homeDir: fakeHome,
      needSpeed: false,
      needTurns: false,
      needSessionCache: false,
    });
    expect(skipped.speed).toBeUndefined();

    // 3. Claude streaming duplicate message.id chunks must NOT double-count tokens in speed
    const claudeLog = path.join(fakeHome, 'claude-stream.jsonl');
    fs.writeFileSync(
      claudeLog,
      [
        JSON.stringify({ type: 'user', timestamp: '2026-12-02T03:00:00.000Z' }),
        JSON.stringify({
          timestamp: '2026-12-02T03:00:01.000Z',
          message: { id: 'msg-stream-1', usage: { input_tokens: 1000, output_tokens: 100 } },
        }),
        JSON.stringify({
          timestamp: '2026-12-02T03:00:02.000Z',
          message: { id: 'msg-stream-1', usage: { input_tokens: 1000, output_tokens: 250 } },
        }),
        JSON.stringify({
          timestamp: '2026-12-02T03:00:03.000Z',
          message: { id: 'msg-stream-1', usage: { input_tokens: 1000, output_tokens: 300 } },
        }),
      ].join('\n') + '\n',
      'utf8',
    );
    const claudeStreamCtx = claudeAdapter.parse({
      cwd: fakeHome,
      transcript_path: claudeLog,
    });
    const enrichedStream = await enrichTranscript(claudeStreamCtx, { needSpeed: true });
    // Cumulative output is 300 over 3s = 100 tok/s (NOT (100+250+300)/3 = 216.67 tok/s)
    expect(enrichedStream.tokens?.output).toBe(300);
    expect(enrichedStream.speed?.outputTokPerSec).toBe(100);
  });

  it('handles cache scoping, unborn/detached git repos, upstream remote fallback, and GitLab/GHE/closed PR review', async () => {
    // User-private cache dir resolution, symlink/mode guards, 0o600 files & .tmp safety
    expect(getDefaultCacheDir({ HOME: '/Users/alice' })).toBe(
      path.join(path.resolve('/Users/alice'), '.cache', 'xstatusline'),
    );
    expect(
      getDefaultCacheDir({ HOME: '/Users/alice', XDG_CACHE_HOME: '/tmp/custom-xdg-cache' }),
    ).toBe(path.join(path.resolve('/tmp/custom-xdg-cache'), 'xstatusline'));
    expect(getTempFallbackCacheDir()).toMatch(/xstatusline-cache-[a-zA-Z0-9_-]+$/);

    const cacheDir = createTempDir('xsl-cache-meta-');
    writeCache('ns', 'k1', { ok: true }, 5000, { cacheDir, now: 10_000 });
    fs.writeFileSync(path.join(cacheDir, '.tmp-in-flight.tmp'), '{}', 'utf8');
    const entry = readCacheEntry<{ ok: boolean }>('ns', 'k1', 5000, { cacheDir, now: 11_000 });
    expect(entry).toEqual({ createdAt: 10_000, expiresAt: 15_000, value: { ok: true } });

    if (process.platform !== 'win32') {
      const jsonFiles = fs.readdirSync(cacheDir).filter((f) => f.endsWith('.json'));
      expect(jsonFiles).toHaveLength(1);
      expect(fs.statSync(path.join(cacheDir, jsonFiles[0]!)).mode & 0o777).toBe(0o600);

      // Symlinked cache dir and group/world-accessible temp dir are rejected by isSecureCacheDir
      const symLinkPath = path.join(createTempDir('xsl-cache-sym-'), 'link');
      fs.symlinkSync(cacheDir, symLinkPath);
      expect(isSecureCacheDir(symLinkPath, { requirePrivateMode: true })).toBe(false);

      const wideDir = createTempDir('xsl-cache-wide-');
      fs.chmodSync(wideDir, 0o755);
      expect(isSecureCacheDir(wideDir, { requirePrivateMode: true })).toBe(false);
      fs.chmodSync(wideDir, 0o700);
      expect(isSecureCacheDir(wideDir, { requirePrivateMode: true })).toBe(true);
    }

    clearCache(undefined, { cacheDir });
    expect(fs.existsSync(path.join(cacheDir, '.tmp-in-flight.tmp'))).toBe(true);

    // Reject Windows local drive paths in parseGitRemoteUrl
    expect(parseGitRemoteUrl('C:\\Users\\dev\\repo')).toBeNull();
    expect(parseGitRemoteUrl('D:/work/repo.git')).toBeNull();

    // Unborn HEAD (no commits yet) + staged file diff stat fallback + non-origin upstream remote fallback
    const unbornDir = createTempDir('xsl-git-unborn-');
    execFileSync('git', ['init', '-b', 'main'], { cwd: unbornDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: unbornDir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: unbornDir });
    fs.writeFileSync(path.join(unbornDir, 'init.txt'), 'a\nb\nc\n', 'utf8');
    execFileSync('git', ['add', 'init.txt'], { cwd: unbornDir });
    const unbornProbed = await probeGitStatus(unbornDir, {
      timeoutMs: 2000,
      cacheTtlMs: 0,
      cacheDir,
    });
    expect(unbornProbed?.branch).toBe('main');
    expect(unbornProbed?.staged).toBe(1);
    expect(unbornProbed?.insertions).toBe(3);

    // Detached HEAD uses 7-char sha as branch
    execFileSync('git', ['commit', '-m', 'first'], { cwd: unbornDir, stdio: 'ignore' });
    const headSha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: unbornDir,
      encoding: 'utf8',
    }).trim();
    execFileSync('git', ['checkout', '--detach', headSha], { cwd: unbornDir, stdio: 'ignore' });
    const detachedProbed = await probeGitStatus(unbornDir, {
      timeoutMs: 2000,
      cacheTtlMs: 0,
      cacheDir,
    });
    expect(detachedProbed?.branch).toBe(headSha.slice(0, 7));
    expect(detachedProbed?.sha).toBe(headSha.slice(0, 7));

    // Review enricher: closed/merged PRs & MRs are filtered out; approved GitLab MR & self-hosted GITLAB_HOST & GHE GH_HOST
    expect(
      parseGitHubPrJson(
        JSON.stringify({ number: 9, url: 'https://github.com/a/b/pull/9', state: 'MERGED' }),
      ),
    ).toBeNull();
    expect(
      parseGitLabMrJson(
        JSON.stringify({
          iid: 5,
          web_url: 'https://gitlab.com/a/b/-/merge_requests/5',
          state: 'closed',
        }),
      ),
    ).toBeNull();
    expect(
      parseGitLabMrJson(
        JSON.stringify({
          iid: 7,
          web_url: 'https://gitlab.com/a/b/-/merge_requests/7',
          state: 'opened',
          approved: true,
        }),
      )?.reviewState,
    ).toBe('APPROVED');

    // Match block resets active Host aliases in SSH config
    const matchMap = parseSshConfigHostMap(`
      Host gh-first
        HostName github.com
      Match host *.internal
        HostName ignored.example.com
    `);
    expect(matchMap.get('gh-first')).toBe('github.com');
    expect(matchMap.size).toBe(1);

    // Unlisted lookalike/self-hosted hosts are blocked by default (prevents SSRF / env token leak)
    expect(detectReviewProvider('github.com')).toBe('github');
    expect(detectReviewProvider('gitlab.com')).toBe('gitlab');
    expect(detectReviewProvider('github.attacker.example')).toBe('unknown');
    expect(detectReviewProvider('gitlab.corp.example')).toBe('unknown');
    expect(detectReviewProvider('-github.com')).toBe('unknown');
    expect(detectReviewProvider('gitlab.corp.example', ['gitlab.corp.example'])).toBe('gitlab');
    expect(detectReviewProvider('code.internal', ['github:code.internal'])).toBe('github');

    const baseCtx = parsePayload({ cwd: '/repo' }, { harness: 'agy' });
    let blockedSelfHostedCalls = 0;
    await enrichReview(
      {
        ...baseCtx,
        vcs: {
          type: 'git',
          branch: 'feat/gl',
          remoteHost: 'gitlab.corp.example',
          remoteOwner: 'g',
          remoteRepo: 'r',
        },
      },
      {
        cacheDir,
        now: 300_000,
        sshConfigContent: '',
        env: {},
        execCommand: async () => {
          blockedSelfHostedCalls += 1;
          return { ok: false, stdout: '' };
        },
      },
    );
    expect(blockedSelfHostedCalls).toBe(0);

    // Explicitly allowlisted self-hosted GitLab via XSTATUSLINE_REVIEW_HOSTS passes GITLAB_HOST
    let seenCmd = '';
    let seenGitLabHost: string | undefined;
    const glEnriched = await enrichReview(
      {
        ...baseCtx,
        vcs: {
          type: 'git',
          branch: 'feat/gl',
          remoteHost: 'gitlab.corp.example',
          remoteOwner: 'g',
          remoteRepo: 'r',
        },
      },
      {
        cacheDir,
        now: 300_000,
        sshConfigContent: '',
        env: { XSTATUSLINE_REVIEW_HOSTS: 'gitlab.corp.example' },
        execCommand: async (cmd, _args, opts) => {
          seenCmd = cmd;
          seenGitLabHost = opts.env.GITLAB_HOST;
          return {
            ok: true,
            stdout: JSON.stringify({
              iid: 12,
              web_url: 'https://gitlab.corp.example/g/r/-/merge_requests/12',
              state: 'opened',
            }),
          };
        },
      },
    );
    expect(seenCmd).toBe('glab');
    expect(seenGitLabHost).toBe('gitlab.corp.example');
    expect(glEnriched.vcs?.pr?.number).toBe(12);

    // Unsafe hostnames (shell chars, leading hyphen) are rejected without calling execCommand
    let calledUnsafe = false;
    for (const badHost of ['github.com;evil', '-github.com', '.gitlab.com']) {
      await enrichReview(
        {
          ...baseCtx,
          vcs: { type: 'git', branch: 'main', remoteHost: badHost },
        },
        {
          cacheDir,
          now: 300_000,
          sshConfigContent: '',
          env: {},
          execCommand: async () => {
            calledUnsafe = true;
            return { ok: false, stdout: '' };
          },
        },
      );
    }
    expect(calledUnsafe).toBe(false);

    // Startup cache ignores prototype-pollution keys (__proto__, constructor, prototype)
    const protoCacheDir = createTempDir('xsl-startup-proto-');
    const protoStatus = parsePayload(
      {
        session_id: 's-proto',
        model: { id: '__proto__', display_name: 'constructor' },
        context_window: { context_window_size: 200_000 },
        output_style: { name: 'default' },
      },
      { harness: 'claude' },
    );
    await enrichStartupCache(protoStatus, { cacheDir: protoCacheDir, now: 500_000 });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    const hydratedProto = await enrichStartupCache(
      { ...protoStatus, contextWindow: undefined },
      { cacheDir: protoCacheDir, now: 501_000 },
    );
    expect(hydratedProto.contextWindow).toBeUndefined();
  });

  it('computes accurate prompt cache metrics across Claude, AGY, Grok, Codex, and Generic edge cases', () => {
    // 1. Claude: hit_ratio accepted when caching_observed is omitted, rejected when false,
    //    nested ephemeral cache_creation supported, cold-write hitRatio=0, ISO expires_at, negative guard
    const claudeImplicitObserved = claudeAdapter.parse({
      cwd: '/repo',
      prompt_cache: {
        hit_ratio: 0.91,
        expires_at: '2026-12-05T04:00:00Z',
        warm: true,
      },
    });
    expect(claudeImplicitObserved.promptCache?.hitRatio).toBeCloseTo(0.91, 5);
    expect(claudeImplicitObserved.promptCache?.expiresAt).toBe(Date.parse('2026-12-05T04:00:00Z'));

    const claudeObservedFalse = claudeAdapter.parse({
      cwd: '/repo',
      prompt_cache: { caching_observed: false, hit_ratio: 0.99 },
      context_window: { current_usage: { input_tokens: 1_000 } },
    });
    expect(claudeObservedFalse.promptCache?.hitRatio).toBeUndefined();

    const claudeNestedCreation = claudeAdapter.parse({
      cwd: '/repo',
      context_window: {
        context_window_size: 200_000,
        current_usage: {
          input_tokens: 2_000,
          cache_read_input_tokens: 38_000,
          cache_creation: {
            ephemeral_5m_input_tokens: 4_000,
            ephemeral_1h_input_tokens: 6_000,
          },
        },
      },
    });
    expect(claudeNestedCreation.tokens?.turnCachedWrite).toBe(10_000);
    expect(claudeNestedCreation.contextWindow?.usedTokens).toBe(50_000);
    expect(claudeNestedCreation.promptCache?.hitRatio).toBeCloseTo(38_000 / 50_000, 5);
    // Preserves 1h ephemeral TTL hint when prompt_cache.ttl is omitted, without fabricating warm/expiresAt/ttlLabel
    expect(claudeNestedCreation.promptCache?.ttlSeconds).toBe(3_600);
    expect(claudeNestedCreation.promptCache?.ttlLabel).toBeUndefined();
    expect(claudeNestedCreation.promptCache?.warm).toBeUndefined();
    expect(claudeNestedCreation.promptCache?.expiresAt).toBeUndefined();

    const claudeEphemeral5mHint = claudeAdapter.parse({
      cwd: '/repo',
      context_window: {
        current_usage: {
          input_tokens: 1_000,
          cache_read_input_tokens: 9_000,
          cache_creation: {
            ephemeral_1h_input_tokens: 0,
            ephemeral_5m_input_tokens: 5_000,
          },
        },
      },
    });
    expect(claudeEphemeral5mHint.promptCache?.ttlSeconds).toBe(300);
    expect(claudeEphemeral5mHint.promptCache?.warm).toBeUndefined();
    expect(claudeEphemeral5mHint.promptCache?.expiresAt).toBeUndefined();
    expect(claudeEphemeral5mHint.promptCache?.ttlLabel).toBeUndefined();

    // Explicit prompt_cache.ttl always wins over current_usage.cache_creation hint
    const claudeExplicitTtlWins = claudeAdapter.parse({
      cwd: '/repo',
      prompt_cache: { ttl: '5m', warm: true },
      context_window: {
        current_usage: {
          input_tokens: 1_000,
          cache_creation: { ephemeral_1h_input_tokens: 10_000 },
        },
      },
    });
    expect(claudeExplicitTtlWins.promptCache?.ttlSeconds).toBe(300);
    expect(claudeExplicitTtlWins.promptCache?.ttlLabel).toBe('5m');

    const claudeColdWrite = claudeAdapter.parse({
      cwd: '/repo',
      context_window: {
        current_usage: {
          input_tokens: 5_000,
          cache_creation_input_tokens: 15_000,
        },
      },
    });
    expect(claudeColdWrite.promptCache?.hitRatio).toBe(0);

    // 2. AGY: cold cache write turn (omitted cache_read_input_tokens) -> 0%, negative guard, alt field names
    const agyColdWrite = parseAgyPayload({
      cwd: '/repo',
      context_window: {
        current_usage: {
          input_tokens: 4_000,
          cache_write_tokens: 16_000,
        },
      },
    });
    expect(agyColdWrite.tokens?.turnCachedWrite).toBe(16_000);
    expect(agyColdWrite.promptCache?.hitRatio).toBe(0);

    const agyNegativeIgnored = parseAgyPayload({
      cwd: '/repo',
      context_window: {
        current_usage: {
          input_tokens: 2_000,
          cache_read_input_tokens: 8_000,
          cache_creation_input_tokens: -100,
        },
      },
    });
    expect(agyNegativeIgnored.tokens?.turnCachedWrite).toBeUndefined();
    expect(agyNegativeIgnored.promptCache?.hitRatio).toBeCloseTo(0.8, 5);

    // 3. Grok: session_usage.input_tokens=0 with positive session_input_tokens must NOT report bogus 100%,
    //    session_input_tokens > additiveDenom aligns denominator with tokens.input, xAI cached_prompt_text_tokens, cold write
    const grokZeroUsageInput = grokAdapter.parse({
      trigger: 'state',
      cwd: '/repo',
      context_window: {
        session_input_tokens: 200_000,
        session_usage: {
          input_tokens: 0,
          cache_read_input_tokens: 100_000,
          cache_creation_input_tokens: 0,
        },
      },
    });
    expect(grokZeroUsageInput.promptCache?.hitRatio).toBeCloseTo(0.5, 5);

    const grokCwInputFallback = grokAdapter.parse({
      trigger: 'state',
      cwd: '/repo',
      context_window: {
        session_input_tokens: 0,
        input_tokens: 50_000,
        session_usage: {
          input_tokens: 0,
          cache_read_input_tokens: 40_000,
        },
      },
    });
    expect(grokCwInputFallback.promptCache?.hitRatio).toBeCloseTo(0.8, 5);

    const grokLargerSessionInput = grokAdapter.parse({
      trigger: 'state',
      cwd: '/repo',
      context_window: {
        session_input_tokens: 500_000,
        session_usage: {
          input_tokens: 200_000,
          cache_read_input_tokens: 120_000,
          cache_creation_input_tokens: 30_000,
        },
      },
    });
    expect(grokLargerSessionInput.promptCache?.hitRatio).toBeCloseTo(120_000 / 500_000, 5);

    const grokXaiNative = grokAdapter.parse({
      trigger: 'state',
      cwd: '/repo',
      context_window: {
        session_usage: {
          prompt_tokens: 80_000,
          cached_prompt_text_tokens: 60_000,
        },
      },
    });
    expect(grokXaiNative.tokens?.cachedRead).toBe(60_000);
    expect(grokXaiNative.promptCache?.hitRatio).toBeCloseTo(0.75, 5);

    const grokColdWrite = grokAdapter.parse({
      trigger: 'state',
      cwd: '/repo',
      context_window: {
        session_input_tokens: 40_000,
        session_usage: {
          input_tokens: 40_000,
          cache_creation_input_tokens: 10_000,
        },
      },
    });
    expect(grokColdWrite.promptCache?.hitRatio).toBe(0);

    // 4. Codex: missing total_input_tokens derived from other_input + cache_read + cache_write,
    //    denominator guards r+w > total_input_tokens, cached_input_tokens fallback, cold write
    const codexDerivedTotal = codexAdapter.parse({
      app: { cli_version: '0.173.0' },
      thread: {
        id: 'thr_derived',
        workspace: { cwd: '/repo' },
        usage: {
          total: {
            other_input_tokens: 20_000,
            cache_read_input_tokens: 70_000,
            cache_write_input_tokens: 10_000,
            output_tokens: 5_000,
          },
        },
      },
    });
    expect(codexDerivedTotal.tokens?.input).toBe(100_000);
    expect(codexDerivedTotal.promptCache?.hitRatio).toBeCloseTo(0.7, 5);

    const codexOverflowGuard = codexAdapter.parse({
      app: { cli_version: '0.173.0' },
      thread: {
        id: 'thr_overflow',
        workspace: { cwd: '/repo' },
        usage: {
          total: {
            total_input_tokens: 100_000,
            cache_read_input_tokens: 80_000,
            cache_write_input_tokens: 40_000,
          },
        },
      },
    });
    expect(codexOverflowGuard.promptCache?.hitRatio).toBeCloseTo(80_000 / 120_000, 5);

    const codexColdWrite = codexAdapter.parse({
      app: { cli_version: '0.173.0' },
      thread: {
        id: 'thr_cold',
        workspace: { cwd: '/repo' },
        usage: {
          total: {
            input_tokens: 50_000,
            cache_creation_input_tokens: 10_000,
          },
        },
      },
    });
    expect(codexColdWrite.promptCache?.hitRatio).toBe(0);

    // 5. Generic: computes promptCache.hitRatio from tokens, current_usage, and native prompt_cache
    const genericFromTokens = genericAdapter.parse({
      cwd: '/work',
      tokens: { input: 2_000, output: 500, cachedRead: 6_000, cachedWrite: 2_000 },
    });
    expect(genericFromTokens.promptCache?.hitRatio).toBeCloseTo(0.6, 5);

    const genericFromCurrentUsage = genericAdapter.parse({
      cwd: '/work',
      context_window: {
        current_usage: {
          input_tokens: 1_000,
          cache_read_input_tokens: 9_000,
          cache_creation_input_tokens: 0,
        },
      },
    });
    expect(genericFromCurrentUsage.promptCache?.hitRatio).toBeCloseTo(0.9, 5);

    const genericNativeCache = genericAdapter.parse({
      cwd: '/work',
      prompt_cache: {
        hit_ratio: 0.88,
        warm: true,
        ttl: '5m',
        expires_at: '2026-12-05T04:00:00Z',
      },
    });
    expect(genericNativeCache.promptCache).toEqual({
      hitRatio: 0.88,
      warm: true,
      ttlSeconds: 300,
      ttlLabel: '5m',
      expiresAt: Date.parse('2026-12-05T04:00:00Z'),
    });

    // 6. Adversarial edge cases across all 5 adapters:
    //    - Claude: caching_observed=false with zero cache counters stays undefined;
    //      negative hit_ratio falls back to current_usage; ttl=0 is rejected;
    //      zero cache_creation_input_tokens recovers positive nested ephemeral breakdown
    const claudeUnobservedZeros = claudeAdapter.parse({
      cwd: '/repo',
      prompt_cache: { caching_observed: false, hit_ratio: 0.99, ttl: 0 },
      context_window: {
        current_usage: {
          input_tokens: 5_000,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        },
      },
    });
    expect(claudeUnobservedZeros.promptCache).toBeUndefined();

    const claudeNegativeHitFallback = claudeAdapter.parse({
      cwd: '/repo',
      prompt_cache: { hit_ratio: -1, ttl: '0s' },
      context_window: {
        current_usage: {
          input_tokens: 2_000,
          cache_read_input_tokens: 8_000,
          cache_creation_input_tokens: 0,
          cache_creation: {
            ephemeral_5m_input_tokens: 3_000,
            ephemeral_1h_input_tokens: 7_000,
          },
        },
      },
    });
    expect(claudeNegativeHitFallback.tokens?.turnCachedWrite).toBe(10_000);
    expect(claudeNegativeHitFallback.promptCache?.hitRatio).toBeCloseTo(8_000 / 20_000, 5);
    expect(claudeNegativeHitFallback.promptCache?.ttlSeconds).toBeUndefined();
    expect(claudeNegativeHitFallback.promptCache?.ttlLabel).toBeUndefined();

    //    - AGY: cache_write_input_tokens fallback + inclusive Gemini/OpenAI current_usage (no double-count)
    const agyGeminiCurrentUsage = parseAgyPayload({
      cwd: '/repo',
      context_window: {
        context_window_size: 1_000_000,
        current_usage: {
          promptTokenCount: 200_000,
          cachedContentTokenCount: 160_000,
          candidatesTokenCount: 500,
        },
      },
    });
    expect(agyGeminiCurrentUsage.contextWindow?.usedTokens).toBe(200_000);
    expect(agyGeminiCurrentUsage.promptCache?.hitRatio).toBeCloseTo(0.8, 5);

    const agyCacheWriteInputField = parseAgyPayload({
      cwd: '/repo',
      context_window: {
        current_usage: {
          input_tokens: 5_000,
          cache_read_input_tokens: 10_000,
          cache_write_input_tokens: 5_000,
        },
      },
    });
    expect(agyCacheWriteInputField.tokens?.turnCachedWrite).toBe(5_000);
    expect(agyCacheWriteInputField.promptCache?.hitRatio).toBeCloseTo(0.5, 5);

    //    - Grok: turn-only current_usage never divided by cumulative session_input_tokens;
    //      additive session_usage sets tokens.total >= total session input + output;
    //      turnInput never inflates session denominator; OpenAI/xAI current_usage & cached_input_tokens
    const grokTurnOnlyCurrentUsage = grokAdapter.parse({
      trigger: 'state',
      cwd: '/repo',
      context_window: {
        session_input_tokens: 300_000,
        session_output_tokens: 20_000,
        current_usage: {
          prompt_tokens: 100_000,
          prompt_tokens_details: { cached_tokens: 80_000 },
        },
      },
    });
    expect(grokTurnOnlyCurrentUsage.promptCache?.hitRatio).toBeCloseTo(0.8, 5);
    expect(grokTurnOnlyCurrentUsage.tokens?.total).toBe(320_000);

    const grokAdditiveTotal = grokAdapter.parse({
      trigger: 'state',
      cwd: '/repo',
      context_window: {
        session_input_tokens: 20_000,
        session_output_tokens: 5_000,
        session_usage: {
          input_tokens: 20_000,
          output_tokens: 5_000,
          cache_read_input_tokens: 180_000,
          cache_creation_input_tokens: 10_000,
        },
      },
    });
    expect(grokAdditiveTotal.promptCache?.hitRatio).toBeCloseTo(180_000 / 210_000, 5);
    expect(grokAdditiveTotal.tokens?.total).toBe(215_000);

    const grokSessionNotInflatedByTurn = grokAdapter.parse({
      trigger: 'state',
      cwd: '/repo',
      context_window: {
        session_usage: {
          input_tokens: 50_000,
          cached_input_tokens: 40_000,
        },
        current_usage: {
          input_tokens: 120_000,
        },
      },
    });
    expect(grokSessionNotInflatedByTurn.promptCache?.hitRatio).toBeCloseTo(0.8, 5);

    //    - Codex: OpenAI Responses input_tokens_details.cached_tokens, non-inclusive proxy guard with other_input_tokens,
    //      and tokens.total >= cacheSum + output
    const codexResponsesApi = codexAdapter.parse({
      app: { cli_version: '0.173.0' },
      thread: {
        id: 'thr_resp',
        workspace: { cwd: '/repo' },
        usage: {
          total: {
            input_tokens: 100_000,
            input_tokens_details: { cached_tokens: 75_000 },
            output_tokens: 4_000,
          },
        },
      },
    });
    expect(codexResponsesApi.tokens?.cachedRead).toBe(75_000);
    expect(codexResponsesApi.promptCache?.hitRatio).toBeCloseTo(0.75, 5);

    const codexNonInclusiveProxy = codexAdapter.parse({
      app: { cli_version: '0.173.0' },
      thread: {
        id: 'thr_proxy',
        workspace: { cwd: '/repo' },
        usage: {
          total: {
            total_input_tokens: 50_000,
            other_input_tokens: 50_000,
            cache_read_input_tokens: 80_000,
            cache_write_input_tokens: 10_000,
            output_tokens: 5_000,
          },
        },
      },
    });
    expect(codexNonInclusiveProxy.tokens?.input).toBe(140_000);
    expect(codexNonInclusiveProxy.tokens?.total).toBe(145_000);
    expect(codexNonInclusiveProxy.promptCache?.hitRatio).toBeCloseTo(80_000 / 140_000, 5);
    expect(codexOverflowGuard.tokens?.total).toBe(120_000);

    //    - Generic: inclusive OpenAI cached_input_tokens avoids double-counting;
    //      contextWindow.usedTokens derives from current_usage; session tokens win over current_usage
    const genericOpenAiInclusive = genericAdapter.parse({
      cwd: '/work',
      tokens: {
        input_tokens: 100_000,
        cached_input_tokens: 80_000,
      },
    });
    expect(genericOpenAiInclusive.promptCache?.hitRatio).toBeCloseTo(0.8, 5);

    const genericBothSessionAndTurn = genericAdapter.parse({
      cwd: '/work',
      tokens: {
        input: 10_000,
        cachedRead: 90_000,
      },
      context_window: {
        context_window_size: 200_000,
        current_usage: {
          input_tokens: 5_000,
          cache_read_input_tokens: 5_000,
        },
      },
    });
    expect(genericBothSessionAndTurn.promptCache?.hitRatio).toBeCloseTo(0.9, 5);
    expect(genericBothSessionAndTurn.contextWindow?.usedTokens).toBe(10_000);

    // 7. Official Grok CLI contract (25-status-line.md):
    //    - Additive session_usage without session_input_tokens at low hit rate (80k in + 20k read -> 20%, NOT 25%)
    //    - Additive current_usage at low hit rate (80k in + 20k read -> 20%, NOT 25%)
    //    - Official session_input_tokens (inclusive sum) + additive session_usage
    //    - CamelCase usage keys inside session_usage / current_usage
    const grokAdditiveLowHitNoSessionIn = grokAdapter.parse({
      trigger: 'state',
      cwd: '/repo',
      context_window: {
        session_usage: {
          input_tokens: 80_000,
          cache_read_input_tokens: 20_000,
          cache_creation_input_tokens: 0,
          output_tokens: 3_000,
        },
      },
    });
    expect(grokAdditiveLowHitNoSessionIn.promptCache?.hitRatio).toBeCloseTo(0.2, 5);
    expect(grokAdditiveLowHitNoSessionIn.tokens?.total).toBe(103_000);

    const grokAdditiveCurrentLowHit = grokAdapter.parse({
      trigger: 'state',
      cwd: '/repo',
      context_window: {
        current_usage: {
          input_tokens: 80_000,
          cache_read_input_tokens: 20_000,
          output_tokens: 1_500,
        },
      },
    });
    expect(grokAdditiveCurrentLowHit.promptCache?.hitRatio).toBeCloseTo(0.2, 5);
    expect(grokAdditiveCurrentLowHit.tokens?.total).toBe(101_500);

    const grokOfficialPair = grokAdapter.parse({
      trigger: 'state',
      cwd: '/repo',
      context_window: {
        session_input_tokens: 100_000,
        session_output_tokens: 4_000,
        session_usage: {
          input_tokens: 80_000,
          cache_read_input_tokens: 20_000,
          cache_creation_input_tokens: 0,
          output_tokens: 4_000,
        },
      },
    });
    expect(grokOfficialPair.promptCache?.hitRatio).toBeCloseTo(0.2, 5);
    expect(grokOfficialPair.tokens?.input).toBe(100_000);
    expect(grokOfficialPair.tokens?.total).toBe(104_000);

    const grokCamelSessionUsage = grokAdapter.parse({
      trigger: 'state',
      cwd: '/repo',
      context_window: {
        session_usage: {
          inputTokens: 80_000,
          cacheReadTokens: 20_000,
          cacheWriteTokens: 0,
          outputTokens: 2_000,
        },
      },
    });
    expect(grokCamelSessionUsage.promptCache?.hitRatio).toBeCloseTo(0.2, 5);
    expect(grokCamelSessionUsage.tokens?.total).toBe(102_000);

    // 8. Codex optional turn-level usage (`usage.last` / `usage.last_token_usage` / `usage.current`)
    const codexWithLast = codexAdapter.parse({
      app: { cli_version: '0.173.0' },
      thread: {
        id: 'thr_turn',
        workspace: { cwd: '/repo' },
        usage: {
          total: {
            total_input_tokens: 225_400,
            cache_read_input_tokens: 134_000,
            cache_write_input_tokens: 12_800,
            other_input_tokens: 78_600,
            output_tokens: 27_900,
          },
          last: {
            input_tokens: 50_000,
            cached_input_tokens: 40_000,
            cache_write_input_tokens: 2_000,
            output_tokens: 400,
          },
        },
      },
    });
    expect(codexWithLast.tokens).toEqual({
      input: 225_400,
      output: 27_900,
      cachedRead: 134_000,
      cachedWrite: 12_800,
      total: 253_300,
      turnInput: 50_000,
      turnOutput: 400,
      turnCachedRead: 40_000,
      turnCachedWrite: 2_000,
    });
    expect(codexWithLast.promptCache?.hitRatio).toBeCloseTo(134_000 / 225_400, 5);

    // Codex rollout-style `total_token_usage` + `last_token_usage` and turn-only `usage.current`
    const codexRolloutShape = codexAdapter.parse({
      app: { cli_version: '0.173.0' },
      thread: {
        id: 'thr_rollout',
        workspace: { cwd: '/repo' },
        usage: {
          total_token_usage: {
            input_tokens: 100_000,
            cached_input_tokens: 60_000,
            cache_write_input_tokens: 0,
            output_tokens: 1_200,
          },
          last_token_usage: {
            input_tokens: 30_790,
            cached_input_tokens: 14_976,
            cache_write_input_tokens: 0,
            output_tokens: 60,
          },
        },
      },
    });
    expect(codexRolloutShape.tokens?.input).toBe(100_000);
    expect(codexRolloutShape.tokens?.cachedRead).toBe(60_000);
    expect(codexRolloutShape.tokens?.turnInput).toBe(30_790);
    expect(codexRolloutShape.tokens?.turnCachedRead).toBe(14_976);
    expect(codexRolloutShape.promptCache?.hitRatio).toBeCloseTo(0.6, 5);

    const codexCurrentOnly = codexAdapter.parse({
      app: { cli_version: '0.173.0' },
      thread: {
        id: 'thr_current',
        workspace: { cwd: '/repo' },
        usage: {
          current: {
            input_tokens: 40_000,
            cached_input_tokens: 30_000,
            output_tokens: 500,
          },
        },
      },
    });
    expect(codexCurrentOnly.tokens?.turnInput).toBe(40_000);
    expect(codexCurrentOnly.tokens?.turnCachedRead).toBe(30_000);
    expect(codexCurrentOnly.tokens?.total).toBe(40_500);
    expect(codexCurrentOnly.promptCache?.hitRatio).toBeCloseTo(0.75, 5);

    // 9. Strict scope isolation & edge-case guards across Grok, Codex, Generic, and AGY:
    //    - Session read + turn write must NEVER produce mixed-scope tokens.cachedRead/cachedWrite
    const grokNoMixedScope = grokAdapter.parse({
      trigger: 'state',
      cwd: '/repo',
      context_window: {
        session_usage: {
          input_tokens: 10_000,
          cache_read_input_tokens: 90_000,
          output_tokens: 1_000,
        },
        current_usage: {
          input_tokens: 1_000,
          cache_read_input_tokens: 20_000,
          cache_creation_input_tokens: 5_000,
        },
      },
    });
    expect(grokNoMixedScope.tokens?.cachedRead).toBe(90_000);
    expect(grokNoMixedScope.tokens?.cachedWrite).toBeUndefined();
    expect(grokNoMixedScope.tokens?.turnCachedWrite).toBe(5_000);

    const codexNoMixedScope = codexAdapter.parse({
      app: { cli_version: '0.173.0' },
      thread: {
        id: 'thr_nomix',
        workspace: { cwd: '/repo' },
        usage: {
          total: {
            total_input_tokens: 200_000,
            cached_input_tokens: 100_000,
            output_tokens: 10_000,
          },
          last: {
            input_tokens: 50_000,
            cached_input_tokens: 40_000,
            cache_write_input_tokens: 2_000,
            output_tokens: 500,
          },
        },
      },
    });
    expect(codexNoMixedScope.tokens?.cachedRead).toBe(100_000);
    expect(codexNoMixedScope.tokens?.cachedWrite).toBeUndefined();
    expect(codexNoMixedScope.tokens?.turnCachedWrite).toBe(2_000);

    const genericNoMixedScope = genericAdapter.parse({
      cwd: '/work',
      tokens: { input: 100_000, cachedRead: 80_000 },
      context_window: {
        current_usage: {
          input_tokens: 5_000,
          cache_read_input_tokens: 15_000,
          cache_creation_input_tokens: 4_000,
        },
      },
    });
    expect(genericNoMixedScope.tokens?.cachedRead).toBe(80_000);
    expect(genericNoMixedScope.tokens?.cachedWrite).toBeUndefined();
    expect(genericNoMixedScope.tokens?.turnCachedWrite).toBe(4_000);

    //    - Grok lagging session_input_tokens (120k) alongside official additive session_usage (80k + 60k = 140k)
    //      resolves as additive (60/140), NOT legacy inclusive (60/120)!
    const grokLaggingAdditive = grokAdapter.parse({
      trigger: 'state',
      cwd: '/repo',
      context_window: {
        session_input_tokens: 120_000,
        session_output_tokens: 2_000,
        session_usage: {
          input_tokens: 80_000,
          cache_read_input_tokens: 60_000,
          cache_creation_input_tokens: 0,
          output_tokens: 2_000,
        },
      },
    });
    expect(grokLaggingAdditive.promptCache?.hitRatio).toBeCloseTo(60_000 / 140_000, 5);
    expect(grokLaggingAdditive.tokens?.total).toBe(142_000);

    //    - Grok session_input_tokens: 0 + additive current_usage includes turn cache in tokens.total
    const grokZeroSessionInTurnOnly = grokAdapter.parse({
      trigger: 'state',
      cwd: '/repo',
      context_window: {
        session_input_tokens: 0,
        current_usage: {
          input_tokens: 80_000,
          cache_read_input_tokens: 20_000,
          output_tokens: 1_000,
        },
      },
    });
    expect(grokZeroSessionInTurnOnly.promptCache?.hitRatio).toBeCloseTo(0.2, 5);
    expect(grokZeroSessionInTurnOnly.tokens?.total).toBe(101_000);

    //    - Generic turn-only inclusive current_usage and AGY negative total_input_tokens preserve inputIncludesCache=true
    const genericTurnInclusiveGemini = genericAdapter.parse({
      cwd: '/work',
      context_window: {
        current_usage: {
          promptTokenCount: 200_000,
          cachedContentTokenCount: 160_000,
          candidatesTokenCount: 500,
        },
      },
    });
    expect(genericTurnInclusiveGemini.promptCache?.hitRatio).toBeCloseTo(0.8, 5);
    expect(getTokenCacheSemantics(genericTurnInclusiveGemini.tokens)?.inputIncludesCache).toBe(
      true,
    );

    const agyNegTotalWithGeminiTurn = parseAgyPayload({
      cwd: '/repo',
      context_window: {
        total_input_tokens: -1,
        current_usage: {
          promptTokenCount: 200_000,
          cachedContentTokenCount: 160_000,
          candidatesTokenCount: 500,
        },
      },
    });
    expect(getTokenCacheSemantics(agyNegTotalWithGeminiTurn.tokens)?.inputIncludesCache).toBe(true);

    //    - Claude without `current_usage` omits `cacheScope` (only tags `'turn'` when turn cache counters exist)
    const claudeNullCurrentUsage = parseClaudePayload({
      cwd: '/repo',
      output_style: { name: 'default' },
      context_window: {
        total_input_tokens: 118_400,
        total_output_tokens: 19_250,
        current_usage: null,
      },
      prompt_cache: {
        cache_write_tokens: 45_000,
      },
    });
    expect(getTokenCacheSemantics(claudeNullCurrentUsage.tokens)?.cacheScope).toBeUndefined();
    expect(getTokenCacheSemantics(claudeNullCurrentUsage.tokens)?.inputIncludesCache).toBe(false);

    const claudeWithTurnCache = parseClaudePayload({
      cwd: '/repo',
      output_style: { name: 'default' },
      context_window: {
        total_input_tokens: 118_400,
        current_usage: {
          input_tokens: 1_000,
          cache_read_input_tokens: 20_000,
        },
      },
    });
    expect(getTokenCacheSemantics(claudeWithTurnCache.tokens)?.cacheScope).toBe('turn');
  });

  it('derives accurate context windows across all harnesses, edge values, overrides, and model hints', () => {
    // 1. Shared deriveContextWindow invariants
    // Simultaneous 0% used + 0% remaining (Go zero-value floats) are treated as unset
    expect(
      deriveContextWindow({
        usedPercent: 0,
        remainingPercent: 0,
        maxTokens: 0,
      }),
    ).toBeUndefined();
    const goZeroWithFallback = deriveContextWindow({
      usedPercent: 0,
      remainingPercent: 0,
      fallbackMaxTokens: 1_000_000,
    });
    expect(goZeroWithFallback).toEqual({
      usedTokens: undefined,
      maxTokens: 1_000_000,
      usedPercent: undefined,
      remainingPercent: undefined,
      usablePercent: undefined,
    });

    // Legitimate empty Turn-0 (0% used, 100% remaining) is preserved
    expect(
      deriveContextWindow({
        usedTokens: 0,
        maxTokens: 200_000,
        usedPercent: 0,
        remainingPercent: 100,
      }),
    ).toEqual({
      usedTokens: 0,
      maxTokens: 200_000,
      usedPercent: 0,
      remainingPercent: 100,
      usablePercent: 0,
    });

    // Negative/invalid numbers are rejected; negative remainingPercent clamps to 0 only when used >= 100
    expect(
      deriveContextWindow({
        usedTokens: -50,
        usedPercent: -10,
        remainingPercent: 75,
        maxTokens: 200_000,
        usableThreshold: 150,
      }),
    ).toEqual({
      usedTokens: 50_000,
      maxTokens: 200_000,
      usedPercent: 25,
      remainingPercent: 75,
      usablePercent: 31.3,
    });
    expect(
      deriveContextWindow({
        usedPercent: 105,
        remainingPercent: -5,
        maxTokens: 200_000,
      }),
    ).toEqual({
      usedTokens: 210_000,
      maxTokens: 200_000,
      usedPercent: 105,
      remainingPercent: 0,
      usablePercent: 100,
    });

    // Host remainingPercent takes precedence over usedTokens/maxTokens so used + remaining === 100
    expect(
      deriveContextWindow({
        usedTokens: 40_000,
        maxTokens: 200_000,
        remainingPercent: 88,
      }),
    ).toEqual({
      usedTokens: 40_000,
      maxTokens: 200_000,
      usedPercent: 12,
      remainingPercent: 88,
      usablePercent: 15,
    });

    // overrideMaxTokens recovers usedTokens from payloadMaxTokens when usedTokens is omitted
    expect(
      deriveContextWindow({
        maxTokens: 200_000,
        usedPercent: 40,
        overrideMaxTokens: 1_000_000,
      }),
    ).toEqual({
      usedTokens: 80_000,
      maxTokens: 1_000_000,
      usedPercent: 8,
      remainingPercent: 92,
      usablePercent: 10,
    });
    expect(
      deriveContextWindow({
        maxTokens: 200_000,
        remainingPercent: 60,
        overrideMaxTokens: 1_000_000,
      }),
    ).toEqual({
      usedTokens: 80_000,
      maxTokens: 1_000_000,
      usedPercent: 8,
      remainingPercent: 92,
      usablePercent: 10,
    });

    // Case-insensitive inferModelContextWindow handles uppercase Context/CTX and multi-paren names
    expect(inferModelContextWindow('Claude Opus 4.6 (1M Context)')).toBe(1_000_000);
    expect(inferModelContextWindow('Custom Model [200K CTX]')).toBe(200_000);
    expect(inferModelContextWindow('Claude Opus 5.5 (1M) (Max)')).toBe(1_000_000);

    // 2. Claude: used_tokens/context_tokens fallback, zero-filled current_usage + positive %, usableThreshold meta
    const claudeExplicitTokens = claudeAdapter.parse({
      cwd: '/repo',
      output_style: { name: 'default' },
      context_window: {
        context_window_size: 200_000,
        used_tokens: 60_000,
        auto_compact_threshold_percent: 85,
      },
    });
    expect(claudeExplicitTokens.contextWindow).toEqual({
      usedTokens: 60_000,
      maxTokens: 200_000,
      usedPercent: 30,
      remainingPercent: 70,
      usablePercent: 35.3,
    });
    expect(getContextWindowMeta(claudeExplicitTokens.contextWindow)?.usableThreshold).toBe(85);

    const claudeZeroCurrentPositivePct = claudeAdapter.parse({
      cwd: '/repo',
      output_style: { name: 'default' },
      context_window: {
        context_window_size: 200_000,
        used_percentage: 25,
        current_usage: {
          input_tokens: 0,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        },
      },
    });
    expect(claudeZeroCurrentPositivePct.contextWindow?.usedTokens).toBe(50_000);
    expect(claudeZeroCurrentPositivePct.contextWindow?.usedPercent).toBe(25);

    // 3. AGY: Turn-0 Go zero-value floats + model display_name (1M) hint + zero current_usage guard
    const agyTurn0GoZero = parseAgyPayload({
      product: 'Antigravity',
      cwd: '/repo',
      model: { id: 'claude-opus-5-5', display_name: 'Claude Opus 5.5 (1M) (Max)' },
      context_window: {
        context_window_size: 0,
        used_percentage: 0,
        remaining_percentage: 0,
        current_usage: null,
      },
    });
    expect(agyTurn0GoZero.contextWindow).toEqual({
      usedTokens: undefined,
      maxTokens: 1_000_000,
      usedPercent: undefined,
      remainingPercent: undefined,
      usablePercent: undefined,
    });

    const agyZeroCurrentPositivePct = parseAgyPayload({
      product: 'Antigravity',
      cwd: '/repo',
      context_window: {
        context_window_size: 200_000,
        used_percentage: 30,
        current_usage: { input_tokens: 0, cache_read_input_tokens: 0 },
      },
    });
    expect(agyZeroCurrentPositivePct.contextWindow?.usedTokens).toBe(60_000);

    // 4. Grok: current_usage & used_tokens fallback, never cumulative session_usage, max_tokens/model hint, usableThreshold meta
    const grokCurrentFallback = grokAdapter.parse({
      trigger: 'state',
      cwd: '/repo',
      model: { id: 'grok-4 (256K Context)' },
      context_window: {
        context_window_size: 0,
        auto_compact_threshold_percent: 85,
        session_input_tokens: 500_000,
        current_usage: {
          input_tokens: 20_000,
          cache_read_input_tokens: 44_000,
          output_tokens: 500,
        },
      },
    });
    expect(grokCurrentFallback.contextWindow).toEqual({
      usedTokens: 64_000,
      maxTokens: 256_000,
      usedPercent: 25,
      remainingPercent: 75,
      usablePercent: 29.4,
    });
    expect(getContextWindowMeta(grokCurrentFallback.contextWindow)?.usableThreshold).toBe(85);

    // Grok session-only usage NEVER leaks cumulative tokens into contextWindow.usedTokens
    const grokSessionOnly = grokAdapter.parse({
      trigger: 'state',
      cwd: '/repo',
      context_window: {
        context_window_size: 256_000,
        session_input_tokens: 900_000,
        session_usage: {
          input_tokens: 200_000,
          cache_read_input_tokens: 700_000,
        },
      },
    });
    expect(grokSessionOnly.contextWindow?.usedTokens).toBeUndefined();
    expect(grokSessionOnly.contextWindow?.usedPercent).toBeUndefined();

    // 5. Codex: rollout last_token_usage (total_tokens - reasoning_output_tokens), model_context_window,
    //    auto_compact_token_limit, remaining_percentage consistency, and 0 fallthrough
    const codexRollout = codexAdapter.parse({
      app: { cli_version: '0.174.0' },
      thread: {
        id: 'thr_ctx_rollout',
        workspace: { cwd: '/repo' },
        model: { id: 'gpt-5.4' },
        usage: {
          context: {
            context_window_size: 0,
            auto_compact_threshold_percent: 150, // invalid -> falls through to auto_compact_token_limit
          },
          model_context_window: 272_000,
          auto_compact_token_limit: 217_600, // 80% of 272k
          last_token_usage: {
            input_tokens: 50_000,
            cached_input_tokens: 30_000,
            output_tokens: 4_400,
            reasoning_output_tokens: 1_400,
            total_tokens: 54_400, // tokens_in_context_window = 54_400 - 1_400 = 53_000
          },
        },
      },
    });
    expect(codexRollout.contextWindow?.usedTokens).toBe(53_000);
    expect(codexRollout.contextWindow?.maxTokens).toBe(272_000);
    expect(codexRollout.contextWindow?.usedPercent).toBe(19.5);
    expect(codexRollout.contextWindow?.remainingPercent).toBe(80.5);
    expect(getContextWindowMeta(codexRollout.contextWindow)?.usableThreshold).toBe(80);

    const codexRemainingOnly = codexAdapter.parse({
      app: { cli_version: '0.174.0' },
      thread: {
        id: 'thr_ctx_rem',
        workspace: { cwd: '/repo' },
        usage: {
          context: {
            context_window_size: 272_000,
            used_tokens: 50_000,
            remaining_percentage: 85, // baseline-adjusted by Codex TUI
          },
        },
      },
    });
    expect(codexRemainingOnly.contextWindow?.usedPercent).toBe(15);
    expect(codexRemainingOnly.contextWindow?.remainingPercent).toBe(85);

    // 6. Generic: env override, model context hint, model_context_window, auto_compact_threshold_percent
    const genericWithOverride = genericAdapter.parse(
      {
        cwd: '/work',
        model: { id: 'custom-model (128K Context)' },
        context_window: {
          context_window_size: 0,
          used_tokens: 50_000,
          auto_compact_threshold_percent: 90,
        },
      },
      { env: { XSTATUSLINE_CONTEXT_WINDOW_SIZE: '250k' } },
    );
    expect(genericWithOverride.contextWindow).toEqual({
      usedTokens: 50_000,
      maxTokens: 250_000,
      usedPercent: 20,
      remainingPercent: 80,
      usablePercent: 22.2,
    });
    expect(getContextWindowMeta(genericWithOverride.contextWindow)?.usableThreshold).toBe(90);

    const genericModelHint = genericAdapter.parse(
      {
        cwd: '/work',
        model: 'custom-model (128K Context)',
        context_window: {
          context_window_size: 0,
          used_tokens: 32_000,
        },
      },
      { env: {} },
    );
    expect(genericModelHint.contextWindow?.maxTokens).toBe(128_000);
    expect(genericModelHint.contextWindow?.usedPercent).toBe(25);

    // 7. Regression checks: overrideMaxTokens + all-zero current_usage, Go 0/0 + zero current_usage,
    //    single-side zero-value contradictions, model window phrases, Claude explicit used_tokens over
    //    all-zero current_usage, Grok totalProvesInclusive, Codex last_usage_includes_reasoning & deferred token limit
    expect(
      deriveContextWindow({
        usedTokens: 0,
        usedTokensFromCurrentUsage: true,
        maxTokens: 200_000,
        usedPercent: 40,
        remainingPercent: 60,
        overrideMaxTokens: 1_000_000,
      }),
    ).toEqual({
      usedTokens: 80_000,
      maxTokens: 1_000_000,
      usedPercent: 8,
      remainingPercent: 92,
      usablePercent: 10,
    });

    // Go 0/0 floats + all-zero current_usage clears usedTokens to undefined for transcript recovery
    expect(
      deriveContextWindow({
        usedTokens: 0,
        usedTokensFromCurrentUsage: true,
        maxTokens: 1_000_000,
        usedPercent: 0,
        remainingPercent: 0,
      }),
    ).toEqual({
      usedTokens: undefined,
      maxTokens: 1_000_000,
      usedPercent: undefined,
      remainingPercent: undefined,
      usablePercent: undefined,
    });

    // Single-side zero-value contradictions derive missing sibling while preserving valid 99.6/0
    expect(
      deriveContextWindow({
        usedTokens: 84_000,
        maxTokens: 200_000,
        usedPercent: 42,
        remainingPercent: 0,
      }),
    ).toEqual({
      usedTokens: 84_000,
      maxTokens: 200_000,
      usedPercent: 42,
      remainingPercent: 58,
      usablePercent: 52.5,
    });
    expect(
      deriveContextWindow({
        usedTokens: 84_000,
        maxTokens: 200_000,
        usedPercent: 0,
        remainingPercent: 58,
      }),
    ).toEqual({
      usedTokens: 84_000,
      maxTokens: 200_000,
      usedPercent: 42,
      remainingPercent: 58,
      usablePercent: 52.5,
    });
    expect(
      deriveContextWindow({
        maxTokens: 200_000,
        usedPercent: 99.6,
        remainingPercent: 0,
      }),
    ).toEqual({
      usedTokens: 199_200,
      maxTokens: 200_000,
      usedPercent: 99.6,
      remainingPercent: 0,
      usablePercent: 100,
    });

    expect(inferModelContextWindow('Claude Opus 4.6 (1M context window)')).toBe(1_000_000);
    expect(inferModelContextWindow('Custom Model (200k window)')).toBe(200_000);
    expect(inferModelContextWindow('Custom Model [1M ctx window]')).toBe(1_000_000);

    // Claude all-zero current_usage alongside explicit positive used_tokens preserves used_tokens
    const claudeExplicitOverZeroCurrent = claudeAdapter.parse({
      cwd: '/repo',
      output_style: { name: 'default' },
      context_window: {
        context_window_size: 200_000,
        used_tokens: 60_000,
        current_usage: { input_tokens: 0, output_tokens: 0 },
      },
    });
    expect(claudeExplicitOverZeroCurrent.contextWindow?.usedTokens).toBe(60_000);
    expect(claudeExplicitOverZeroCurrent.contextWindow?.usedPercent).toBe(30);

    // Grok inclusive current_usage proven by total_tokens === input_tokens + output_tokens
    const grokInclusiveCurrent = grokAdapter.parse({
      trigger: 'state',
      cwd: '/repo',
      context_window: {
        context_window_size: 200_000,
        current_usage: {
          input_tokens: 100_000,
          output_tokens: 500,
          cache_read_input_tokens: 80_000,
          total_tokens: 100_500,
        },
      },
    });
    expect(grokInclusiveCurrent.contextWindow?.usedTokens).toBe(100_000);
    expect(grokInclusiveCurrent.contextWindow?.usedPercent).toBe(50);

    // Codex `last_usage_includes_reasoning: true` keeps reasoning tokens in context window
    const codexIncludesReasoning = codexAdapter.parse({
      app: { cli_version: '0.174.0' },
      thread: {
        id: 'thr_inc_reason',
        workspace: { cwd: '/repo' },
        usage: {
          model_context_window: 200_000,
          model_auto_compact_token_limit: 180_000,
          last_usage_includes_reasoning: true,
          last_token_usage: {
            input_tokens: 80_000,
            output_tokens: 15_000,
            reasoning_output_tokens: 5_000,
            total_tokens: 95_000,
          },
        },
      },
    });
    expect(codexIncludesReasoning.contextWindow?.usedTokens).toBe(95_000);
    expect(codexIncludesReasoning.contextWindow?.usedPercent).toBe(47.5);
    expect(getContextWindowMeta(codexIncludesReasoning.contextWindow)?.usableThreshold).toBe(90);

    // Codex deferred auto_compact_token_limit preserved in meta even when maxTokens is omitted
    const codexDeferredLimit = codexAdapter.parse({
      app: { cli_version: '0.174.0' },
      thread: {
        id: 'thr_defer_limit',
        workspace: { cwd: '/repo' },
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
    });
    expect(codexDeferredLimit.contextWindow?.usedTokens).toBe(90_000);
    expect(getContextWindowMeta(codexDeferredLimit.contextWindow)?.autoCompactTokenLimit).toBe(
      180_000,
    );
  });

  it('handles generic additive/inclusive tokens.total & hg VCS, negative TTL strings, AGY/Grok width env, and zero explicit context_tokens fallback', () => {
    // 1. parseGenericPayload additive session cache tokens in tokens.total + hg VCS preservation
    const genericCacheAndOutput = genericAdapter.parse({
      cwd: '/work',
      tokens: { cache_read_input_tokens: 50_000, output_tokens: 100 },
    });
    expect(genericCacheAndOutput.tokens?.total).toBe(50_100);

    const genericCacheOnly = genericAdapter.parse({
      cwd: '/work',
      tokens: { cache_read_input_tokens: 50_000 },
    });
    expect(genericCacheOnly.tokens?.total).toBe(50_000);

    const genericAdditiveFull = genericAdapter.parse({
      cwd: '/work',
      tokens: { input: 2_000, output: 500, cachedRead: 6_000, cachedWrite: 2_000 },
    });
    expect(genericAdditiveFull.tokens?.total).toBe(10_500);

    const genericInclusiveSession = genericAdapter.parse({
      cwd: '/work',
      tokens: { prompt_tokens: 100_000, cached_input_tokens: 80_000, output_tokens: 500 },
    });
    expect(genericInclusiveSession.tokens?.total).toBe(100_500);

    const genericExplicitTotal = genericAdapter.parse({
      cwd: '/work',
      tokens: { input: 2_000, output: 500, cachedRead: 6_000, total: 9_999 },
    });
    expect(genericExplicitTotal.tokens?.total).toBe(9_999);

    const genericSessionInputWithTurnCache = genericAdapter.parse({
      cwd: '/work',
      context_window: {
        total_input_tokens: 100_000,
        total_output_tokens: 5_000,
        current_usage: { input_tokens: 1_000, cache_read_input_tokens: 9_000 },
      },
    });
    expect(genericSessionInputWithTurnCache.tokens?.total).toBe(105_000);

    const genericTurnOnlyAdditive = genericAdapter.parse({
      cwd: '/work',
      context_window: {
        current_usage: {
          input_tokens: 1_000,
          output_tokens: 250,
          cache_read_input_tokens: 9_000,
          cache_creation_input_tokens: 500,
        },
      },
    });
    expect(genericTurnOnlyAdditive.tokens?.total).toBe(10_750);

    const genericHgVcs = genericAdapter.parse({
      cwd: '/work',
      vcs: { type: 'hg', branch: 'default', dirty: true },
    });
    expect(genericHgVcs.vcs).toEqual({ type: 'hg', branch: 'default', dirty: true });

    // 2. parsePromptCacheTtl rejects negative numeric and duration strings
    for (const neg of ['-5', '-5m', '-10s', '-1h30m', '-0s', '-0', '-.5', '- 5m', -5, 0, '0s']) {
      expect(parsePromptCacheTtl(neg)).toEqual({});
    }
    expect(parsePromptCacheTtl('5m')).toEqual({ ttlSeconds: 300, ttlLabel: '5m' });
    expect(parsePromptCacheTtl('HOT')).toEqual({ ttlLabel: 'HOT' });

    // 3. AGY & Grok width fallback: fractional (0, 1) terminal_width, invalid probeTmuxPane, and options.env
    const agyFractionalWidth = parseAgyPayload(
      { product: 'Antigravity', cwd: '/repo', terminal_width: 0.5 },
      { env: { COLUMNS: '110' } },
    );
    expect(agyFractionalWidth.terminal.width).toBe(106);

    const agyBadTmuxWidths = [0, -10, 0.5, Number.NaN, Number.POSITIVE_INFINITY, 20_000];
    for (const badWidth of agyBadTmuxWidths) {
      const parsed = parseAgyPayload(
        { product: 'Antigravity', cwd: '/repo' },
        {
          env: { TMUX: '/tmp/tmux-1000/default,1,0', TMUX_PANE: '%1', COLUMNS: '104' },
          probeTmuxPane: () => badWidth,
        },
      );
      expect(parsed.terminal.width).toBe(100);
    }

    const agyEnvFallback = parseAgyPayload(
      { product: 'Antigravity', cwd: '/repo' },
      {
        env: { TMUX: '/tmp/tmux-1000/default,1,0', TMUX_PANE: '%1', COLUMNS: '96' },
        probeTmuxPane: () => undefined,
      },
    );
    expect(agyEnvFallback.terminal.width).toBe(92);

    const grokEnvWidth = grokAdapter.parse(
      { trigger: 'state', cwd: '/repo' },
      { env: { COLUMNS: '98' } },
    );
    expect(grokEnvWidth.terminal.width).toBe(98);

    const grokEmptyEnvWidth = grokAdapter.parse({ trigger: 'state', cwd: '/repo' }, { env: {} });
    expect(grokEmptyEnvWidth.terminal.width).toBe(120);

    // 4. Explicit zero used_tokens / context_tokens across AGY, Grok, Codex, Generic:
    //    must not override positive current_usage, must recover from positive used_percentage,
    //    must clear on Go 0/0 structs, and must preserve genuine Turn-0 (0% used, 100% remaining).
    const agyZeroOverCurrent = parseAgyPayload({
      product: 'Antigravity',
      cwd: '/repo',
      context_window: {
        context_window_size: 200_000,
        used_tokens: 0,
        current_usage: { input_tokens: 10_000, cache_read_input_tokens: 40_000 },
      },
    });
    expect(agyZeroOverCurrent.contextWindow?.usedTokens).toBe(50_000);
    expect(agyZeroOverCurrent.contextWindow?.usedPercent).toBe(25);

    const agyZeroWithPct = parseAgyPayload({
      product: 'Antigravity',
      cwd: '/repo',
      context_window: {
        context_window_size: 200_000,
        used_tokens: 0,
        used_percentage: 40,
      },
    });
    expect(agyZeroWithPct.contextWindow?.usedTokens).toBe(80_000);
    expect(agyZeroWithPct.contextWindow?.usedPercent).toBe(40);

    const agyZeroGoZeroZero = parseAgyPayload({
      product: 'Antigravity',
      cwd: '/repo',
      context_window: {
        context_window_size: 200_000,
        used_tokens: 0,
        used_percentage: 0,
        remaining_percentage: 0,
      },
    });
    expect(agyZeroGoZeroZero.contextWindow?.usedTokens).toBeUndefined();
    expect(agyZeroGoZeroZero.contextWindow?.usedPercent).toBeUndefined();

    const agyGenuineTurn0 = parseAgyPayload({
      product: 'Antigravity',
      cwd: '/repo',
      context_window: {
        context_window_size: 200_000,
        used_tokens: 0,
        used_percentage: 0,
        remaining_percentage: 100,
      },
    });
    expect(agyGenuineTurn0.contextWindow?.usedTokens).toBe(0);
    expect(agyGenuineTurn0.contextWindow?.usedPercent).toBe(0);
    expect(agyGenuineTurn0.contextWindow?.remainingPercent).toBe(100);

    const grokZeroOverCurrent = grokAdapter.parse({
      trigger: 'state',
      cwd: '/repo',
      context_window: {
        context_window_size: 200_000,
        context_tokens: 0,
        current_usage: { input_tokens: 20_000, cache_read_input_tokens: 60_000 },
      },
    });
    expect(grokZeroOverCurrent.contextWindow?.usedTokens).toBe(80_000);
    expect(grokZeroOverCurrent.contextWindow?.usedPercent).toBe(40);

    const grokZeroWithPct = grokAdapter.parse({
      trigger: 'state',
      cwd: '/repo',
      context_window: {
        context_window_size: 200_000,
        context_tokens: 0,
        used_percentage: 40,
      },
    });
    expect(grokZeroWithPct.contextWindow?.usedTokens).toBe(80_000);

    const grokZeroGoZeroZero = grokAdapter.parse({
      trigger: 'state',
      cwd: '/repo',
      context_window: {
        context_window_size: 200_000,
        context_tokens: 0,
        used_percentage: 0,
        remaining_percentage: 0,
      },
    });
    expect(grokZeroGoZeroZero.contextWindow?.usedTokens).toBeUndefined();

    const codexZeroOverLast = codexAdapter.parse({
      app: { cli_version: '0.174.0' },
      thread: {
        id: 'thr_zero_ctx',
        workspace: { cwd: '/repo' },
        usage: {
          context: {
            context_window_size: 200_000,
            used_tokens: 0,
          },
          last_token_usage: {
            input_tokens: 60_000,
            output_tokens: 5_000,
            total_tokens: 65_000,
          },
        },
      },
    });
    expect(codexZeroOverLast.contextWindow?.usedTokens).toBe(65_000);
    expect(codexZeroOverLast.contextWindow?.usedPercent).toBe(32.5);

    const codexZeroGoZeroZero = codexAdapter.parse({
      app: { cli_version: '0.174.0' },
      thread: {
        id: 'thr_zero_00',
        workspace: { cwd: '/repo' },
        usage: {
          context: {
            context_window_size: 200_000,
            used_tokens: 0,
            used_percentage: 0,
            remaining_percentage: 0,
          },
        },
      },
    });
    expect(codexZeroGoZeroZero.contextWindow?.usedTokens).toBeUndefined();

    const genericZeroOverCurrent = genericAdapter.parse({
      cwd: '/work',
      context_window: {
        context_window_size: 200_000,
        used_tokens: 0,
        current_usage: { input_tokens: 15_000, cache_read_input_tokens: 35_000 },
      },
    });
    expect(genericZeroOverCurrent.contextWindow?.usedTokens).toBe(50_000);

    const genericZeroWithPct = genericAdapter.parse({
      cwd: '/work',
      context_window: {
        context_window_size: 200_000,
        used_tokens: 0,
        used_percentage: 35,
      },
    });
    expect(genericZeroWithPct.contextWindow?.usedTokens).toBe(70_000);

    const genericZeroGoZeroZero = genericAdapter.parse({
      cwd: '/work',
      context_window: {
        context_window_size: 200_000,
        used_tokens: 0,
        used_percentage: 0,
        remaining_percentage: 0,
      },
    });
    expect(genericZeroGoZeroZero.contextWindow?.usedTokens).toBeUndefined();
  });

  it('ignores AGY epoch-0 and non-positive reset_time placeholders so unused buckets are not misclassified', () => {
    const now = Date.UTC(2026, 11, 7, 12, 0, 0);
    const parsed = parseAgyPayload(
      {
        cwd: '/repo',
        model: { id: 'claude-opus-4-6', display_name: 'Claude Opus 4.6' },
        quota: {
          '3p-5h': {
            remaining_fraction: 1,
            reset_time: '1970-01-01T00:00:00Z',
          },
          'unnamed-unused': {
            remaining_fraction: 1,
            reset_time: '1970-01-01T00:00:00Z',
          },
          'claude-weekly': {
            remaining_fraction: 0.75,
            reset_time: new Date(now + 4 * 86_400_000).toISOString(),
          },
        },
      },
      { now },
    );

    expect(parsed.quotas?.fiveHour?.usedPercent).toBe(0);
    expect(parsed.quotas?.fiveHour?.resetsAt).toBeUndefined();
    expect(parsed.quotas?.weekly?.usedPercent).toBe(25);
    expect(parsed.quotas?.weekly?.resetsAt).toBe(now + 4 * 86_400_000);
  });

  it('prevents idle sessions from downgrading fresher higher usedPercent within the same resetsAt window in startup cache', async () => {
    const cacheDir = createTempDir('xsl-startup-same-window-');
    const now = Date.UTC(2026, 11, 7, 12, 0, 0);
    const windowResetsAt = now + 3 * 3_600_000;

    const makeClaudeQuotaStatus = (usedPercent: number, resetsAt: number) =>
      parsePayload(
        {
          session_id: 'cc-multi-pane',
          cwd: '/repo',
          model: { id: 'claude-opus-4-6', display_name: 'Claude Opus 4.6' },
          rate_limits: {
            five_hour: {
              used_percentage: usedPercent,
              resets_at: Math.floor(resetsAt / 1000),
            },
          },
        },
        { harness: 'claude', now },
      );

    // 1. Active Session B writes 55% to shared startup cache
    const activeB = await enrichStartupCache(makeClaudeQuotaStatus(55, windowResetsAt), {
      cacheDir,
      now,
    });
    expect(activeB.quotas?.fiveHour?.usedPercent).toBe(55);

    // 2. Idle Session A ticks with stale in-memory 20% (same resetsAt within ±2m jitter)
    //    -> displays fresher 55% AND does NOT overwrite disk cache back down to 20%
    const idleA = await enrichStartupCache(makeClaudeQuotaStatus(20, windowResetsAt + 30_000), {
      cacheDir,
      now: now + 5_000,
    });
    expect(idleA.quotas?.fiveHour?.usedPercent).toBe(55);

    // Verify disk cache still holds 55% (Turn-0 hydration gets 55%, not 20%)
    const turn0 = parsePayload(
      {
        session_id: 'cc-turn0',
        cwd: '/repo',
        model: { id: 'claude-opus-4-6', display_name: 'Claude Opus 4.6' },
      },
      { harness: 'claude', now: now + 10_000 },
    );
    const hydratedTurn0 = await enrichStartupCache(turn0, { cacheDir, now: now + 10_000 });
    expect(hydratedTurn0.quotas?.fiveHour?.usedPercent).toBe(55);

    // 3. Explicit 0% banked-reset drop within same window IS accepted and persisted
    const bankedReset = await enrichStartupCache(makeClaudeQuotaStatus(0, windowResetsAt), {
      cacheDir,
      now: now + 15_000,
    });
    expect(bankedReset.quotas?.fiveHour?.usedPercent).toBe(0);

    // Re-seed 60% then advance to a NEW resetsAt window (+5h) with 10% -> accepted and persisted
    await enrichStartupCache(makeClaudeQuotaStatus(60, windowResetsAt), {
      cacheDir,
      now: now + 20_000,
    });
    const nextWindow = await enrichStartupCache(
      makeClaudeQuotaStatus(10, windowResetsAt + 5 * 3_600_000),
      { cacheDir, now: now + 25_000 },
    );
    expect(nextWindow.quotas?.fiveHour?.usedPercent).toBe(10);
  });

  it('accepts same-window lower usedPercent after same-session increase, confirmation dwell, or guard window expiry without thrashing disk or extending TTL', async () => {
    const cacheDir = createTempDir('xsl-startup-banked-drop-');
    const now = Date.UTC(2026, 11, 24, 12, 0, 0);
    const fiveHourResetsAt = now + 4 * 3_600_000;
    const weeklyResetsAt = now + 5 * 86_400_000;

    const makeStatus = (
      sessionId: string | undefined,
      fiveHourPct: number,
      weeklyPct?: number,
      resetsAt: number = fiveHourResetsAt,
    ) =>
      parsePayload(
        {
          ...(sessionId !== undefined ? { session_id: sessionId } : {}),
          cwd: '/repo',
          model: { id: 'claude-opus-4-6', display_name: 'Claude Opus 4.6' },
          rate_limits: {
            five_hour: {
              used_percentage: fiveHourPct,
              resets_at: Math.floor(resetsAt / 1000),
            },
            ...(weeklyPct !== undefined
              ? {
                  seven_day: {
                    used_percentage: weeklyPct,
                    resets_at: Math.floor(weeklyResetsAt / 1000),
                  },
                }
              : {}),
          },
        },
        { harness: 'claude', now },
      );

    const readCacheRaw = () => {
      const file = fs.readdirSync(cacheDir).find((f) => f.endsWith('.json'))!;
      return fs.readFileSync(path.join(cacheDir, file), 'utf8');
    };

    // 1. Seed 85% fiveHour / 40% weekly from active session B
    await enrichStartupCache(makeStatus('session-b', 85, 40), { cacheDir, now });

    // 2. Banked reset / plan expansion accrues 3% in session B (same resetsAt):
    //    first lower reading is held as pending; tiny float jitter (+0.02%) does NOT rewrite disk or extend fiveHourUpdatedAt.
    const firstDrop = await enrichStartupCache(makeStatus('session-b', 3, 40), {
      cacheDir,
      now: now + 5_000,
    });
    expect(firstDrop.quotas?.fiveHour?.usedPercent).toBe(85);
    const afterFirstDropRaw = readCacheRaw();
    const afterFirstDropParsed = JSON.parse(afterFirstDropRaw);
    expect(afterFirstDropParsed.value.quotas.fiveHourUpdatedAt).toBe(now);
    expect(afterFirstDropParsed.value.quotas.fiveHourPendingDrop).toBeDefined();
    expect(afterFirstDropParsed.value.quotas.weeklyPendingDrop).toBeUndefined();

    const jitterTick = await enrichStartupCache(makeStatus('session-b', 3.02, 40), {
      cacheDir,
      now: now + 10_000,
    });
    expect(jitterTick.quotas?.fiveHour?.usedPercent).toBe(85);
    expect(readCacheRaw()).toBe(afterFirstDropRaw);

    // 3. Same session reports strictly increasing lower usage (4% > 3% + 0.05) -> accepted immediately & pending cleared!
    const increasingDrop = await enrichStartupCache(makeStatus('session-b', 4, 40), {
      cacheDir,
      now: now + 15_000,
    });
    expect(increasingDrop.quotas?.fiveHour?.usedPercent).toBe(4);
    expect(JSON.parse(readCacheRaw()).value.quotas.fiveHourPendingDrop).toBeUndefined();

    // 4. Two DIFFERENT idle sessions (A: 15%, C: 25%) below cached 55% do NOT prematurely trigger the increase rule,
    //    nor rewrite disk on alternating/repeated ticks; active B re-reporting 55% clears pending.
    await enrichStartupCache(makeStatus('session-b', 55, 40), { cacheDir, now: now + 20_000 });
    expect(
      (await enrichStartupCache(makeStatus('idle-a', 15, 40), { cacheDir, now: now + 25_000 }))
        .quotas?.fiveHour?.usedPercent,
    ).toBe(55);
    const afterIdleARaw = readCacheRaw();
    expect(
      (await enrichStartupCache(makeStatus('idle-c', 25, 40), { cacheDir, now: now + 30_000 }))
        .quotas?.fiveHour?.usedPercent,
    ).toBe(55);
    expect(readCacheRaw()).toBe(afterIdleARaw);
    // Active B confirming 55% clears pending drop
    await enrichStartupCache(makeStatus('session-b', 55, 40), { cacheDir, now: now + 35_000 });
    expect(JSON.parse(readCacheRaw()).value.quotas.fiveHourPendingDrop).toBeUndefined();

    // 5. Sustained constant lower reading (2%) is accepted after confirmation dwell (2m), independent from weekly
    expect(
      (await enrichStartupCache(makeStatus('session-a', 2, 40), { cacheDir, now: now + 40_000 }))
        .quotas?.fiveHour?.usedPercent,
    ).toBe(55);
    expect(
      (await enrichStartupCache(makeStatus('session-a', 2, 40), { cacheDir, now: now + 159_999 }))
        .quotas?.fiveHour?.usedPercent,
    ).toBe(55);
    const confirmedConstant = await enrichStartupCache(makeStatus('session-a', 2, 40), {
      cacheDir,
      now: now + 160_000,
    });
    expect(confirmedConstant.quotas?.fiveHour?.usedPercent).toBe(2);
    expect(JSON.parse(readCacheRaw()).value.quotas.fiveHourPendingDrop).toBeUndefined();

    // 6. Guard window expiry (3m): a single lower reading after 3m of no higher value is accepted immediately
    await enrichStartupCache(makeStatus('session-b', 80, 40), { cacheDir, now: now + 200_000 });
    const afterGuardWindow = await enrichStartupCache(makeStatus('session-c', 6, 40), {
      cacheDir,
      now: now + 200_000 + 3 * 60_000,
    });
    expect(afterGuardWindow.quotas?.fiveHour?.usedPercent).toBe(6);

    // 7. Custom shorter ttlMs clamps guard window, and weekly pending drops stay independent of fiveHour
    await enrichStartupCache(makeStatus('session-b', 70, 40), {
      cacheDir,
      now: now + 400_000,
      ttlMs: 120_000,
    });
    const afterShortTtlGuard = await enrichStartupCache(makeStatus('session-c', 5, 40), {
      cacheDir,
      now: now + 460_000,
      ttlMs: 60_000,
    });
    expect(afterShortTtlGuard.quotas?.fiveHour?.usedPercent).toBe(5);

    // Independent weekly pending drop: fiveHour rises while weekly drops -> fiveHour accepted, weekly held
    await enrichStartupCache(makeStatus('session-b', 20, 60), { cacheDir, now: now + 500_000 });
    const mixedUpdate = await enrichStartupCache(makeStatus('session-a', 25, 10), {
      cacheDir,
      now: now + 505_000,
    });
    expect(mixedUpdate.quotas?.fiveHour?.usedPercent).toBe(25);
    expect(mixedUpdate.quotas?.weekly?.usedPercent).toBe(60);
    const mixedParsed = JSON.parse(readCacheRaw()).value.quotas;
    expect(mixedParsed.fiveHourPendingDrop).toBeUndefined();
    expect(mixedParsed.weeklyPendingDrop).toBeDefined();

    // Missing resetsAt bypasses guard immediately even inside the guard window
    const noResetStatus = parsePayload(
      {
        session_id: 'session-a',
        cwd: '/repo',
        model: { id: 'claude-opus-4-6', display_name: 'Claude Opus 4.6' },
        rate_limits: {
          five_hour: { used_percentage: 2 },
        },
      },
      { harness: 'claude', now: now + 510_000 },
    );
    const noResetResult = await enrichStartupCache(noResetStatus, {
      cacheDir,
      now: now + 510_000,
    });
    expect(noResetResult.quotas?.fiveHour?.usedPercent).toBe(2);

    // Clock skew backward (future firstSeenAt on disk) is ignored and replaced cleanly
    await enrichStartupCache(makeStatus('session-b', 80, 40), { cacheDir, now: now + 600_000 });
    const cacheFile = path.join(
      cacheDir,
      fs.readdirSync(cacheDir).find((f) => f.endsWith('.json'))!,
    );
    const skewed = JSON.parse(readCacheRaw());
    skewed.value.quotas.fiveHourPendingDrop = {
      usedPercent: 3,
      resetsAtMs: fiveHourResetsAt,
      firstSeenAt: now + 900_000, // in the future
      sessionHash: 'deadbeef',
    };
    fs.writeFileSync(cacheFile, JSON.stringify(skewed), 'utf8');
    const afterSkew = await enrichStartupCache(makeStatus('session-a', 4, 40), {
      cacheDir,
      now: now + 605_000,
    });
    expect(afterSkew.quotas?.fiveHour?.usedPercent).toBe(80);
    expect(JSON.parse(readCacheRaw()).value.quotas.fiveHourPendingDrop.firstSeenAt).toBe(
      now + 605_000,
    );
  });

  it('keeps quotas.fiveHour undefined on weekly-only subscriptions across Claude, Codex, and AGY without cross-entry bleed', () => {
    const now = Date.UTC(2026, 11, 21, 12, 0, 0);
    const weeklyResetSec = Math.floor((now + 4 * 86_400_000) / 1000);
    const fiveHourResetSec = Math.floor((now + 3 * 3_600_000) / 1000);

    // 1. Claude weekly-only (omitted, null, or disabled five_hour)
    for (const rateLimits of [
      { seven_day: { used_percentage: 27, resets_at: weeklyResetSec } },
      { five_hour: null, seven_day: { used_percentage: 27, resets_at: weeklyResetSec } },
      {
        five_hour: { disabled: true, used_percentage: 0, resets_at: fiveHourResetSec },
        seven_day: { used_percentage: 27, resets_at: weeklyResetSec },
      },
    ]) {
      const parsed = claudeAdapter.parse({
        cwd: '/repo',
        model: { id: 'claude-opus-5-5', display_name: 'Claude Opus 5.5' },
        rate_limits: rateLimits,
      });
      expect(parsed.quotas?.fiveHour).toBeUndefined();
      expect('fiveHour' in (parsed.quotas ?? {})).toBe(false);
      expect(parsed.quotas?.weekly?.usedPercent).toBe(27);
    }

    // 1b. Claude quota parsing supports remaining_percentage fallback and ISO-8601 resets_at
    const fiveHourIso = new Date(fiveHourResetSec * 1000).toISOString();
    const weeklyIso = new Date(weeklyResetSec * 1000).toISOString();
    const claudeRemainingAndIso = claudeAdapter.parse({
      cwd: '/repo',
      model: { id: 'claude-opus-5-6', display_name: 'Claude Opus 5.6' },
      rate_limits: {
        five_hour: { remaining_percentage: 82.5, resets_at: fiveHourIso },
        seven_day: { remaining_percentage: 54, resets_at: weeklyIso },
      },
    });
    expect(claudeRemainingAndIso.quotas?.fiveHour?.usedPercent).toBe(17.5);
    expect(claudeRemainingAndIso.quotas?.fiveHour?.remainingPercent).toBe(82.5);
    expect(claudeRemainingAndIso.quotas?.fiveHour?.resetsAt).toBe(fiveHourResetSec * 1000);
    expect(claudeRemainingAndIso.quotas?.weekly?.usedPercent).toBe(46);
    expect(claudeRemainingAndIso.quotas?.weekly?.remainingPercent).toBe(54);
    expect(claudeRemainingAndIso.quotas?.weekly?.resetsAt).toBe(weeklyResetSec * 1000);

    // 2. Codex weekly-only via primary_limit (10080m) or secondary_limit (10080m)
    const codexPrimaryWeekly = codexAdapter.parse({
      app: { cli_version: '0.173.0' },
      account: {
        rate_limits: [
          {
            limit_id: 'codex',
            limit_name: 'Codex',
            primary_limit: { used_percent: 31, window_minutes: 10080, resets_at: weeklyResetSec },
            secondary_limit: null,
          },
        ],
      },
      thread: { id: 't-wk-1', model: { id: 'gpt-5.4' }, workspace: { cwd: '/repo' } },
    });
    expect(codexPrimaryWeekly.quotas?.fiveHour).toBeUndefined();
    expect(codexPrimaryWeekly.quotas?.weekly?.label).toBe('7d');
    expect(codexPrimaryWeekly.quotas?.weekly?.usedPercent).toBe(31);

    // 3. Codex multi-entry (both array orders): weekly-only `codex` default never pulls 5h from unrelated Spark entry,
    //    and `gpt-5.3-codex` does not falsely match `GPT-5.3-Codex-Spark`, while `gpt-5.3-codex-spark` DOES match it.
    const codexWeeklyEntry = {
      limit_id: 'codex',
      limit_name: 'Codex',
      primary_limit: null,
      secondary_limit: { used_percent: 22, window_minutes: 10080, resets_at: weeklyResetSec },
    };
    const sparkDualEntry = {
      limit_id: 'codex_bengalfox',
      limit_name: 'GPT-5.3-Codex-Spark',
      primary_limit: { used_percent: 14, window_minutes: 300, resets_at: fiveHourResetSec },
      secondary_limit: { used_percent: 8, window_minutes: 10080, resets_at: weeklyResetSec },
    };

    for (const entries of [
      [codexWeeklyEntry, sparkDualEntry],
      [sparkDualEntry, codexWeeklyEntry],
    ]) {
      const parsed = codexAdapter.parse({
        app: { cli_version: '0.173.0' },
        account: { rate_limits: entries },
        thread: {
          id: 't-wk-multi',
          model: { id: 'gpt-5.3-codex', display_name: 'GPT-5.3-Codex' },
          workspace: { cwd: '/repo' },
        },
      });
      expect(parsed.quotas?.fiveHour).toBeUndefined();
      expect(parsed.quotas?.weekly?.usedPercent).toBe(22);
      expect(parsed.quotas?.modelQuotas?.codex_bengalfox?.usedPercent).toBe(14);
    }

    const parsedSpark = codexAdapter.parse({
      app: { cli_version: '0.173.0' },
      account: { rate_limits: [codexWeeklyEntry, sparkDualEntry] },
      thread: {
        id: 't-spark',
        model: { id: 'gpt-5.3-codex-spark', display_name: 'GPT-5.3-Codex-Spark' },
        workspace: { cwd: '/repo' },
      },
    });
    expect(parsedSpark.quotas?.fiveHour?.usedPercent).toBe(14);
    expect(parsedSpark.quotas?.weekly?.usedPercent).toBe(8);

    // 4. AGY weekly-only model family does not borrow another family's 5h bucket or an epoch-0 unnamed placeholder
    const agyWeeklyOnly = parseAgyPayload(
      {
        cwd: '/repo',
        model: { id: 'gemini-4-neon', display_name: 'Gemini 4 Neon' },
        quota: {
          'gemini-5h': { remaining_fraction: 0.4, reset_in_seconds: 7200, disabled: true },
          'gemini-weekly': { remaining_fraction: 0.8, reset_in_seconds: 403_200 },
          'claude-5h': { remaining_fraction: 0.5, reset_in_seconds: 7200 },
          'unnamed-unused': { remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
        },
      },
      { now },
    );
    expect(agyWeeklyOnly.quotas?.fiveHour).toBeUndefined();
    expect(agyWeeklyOnly.quotas?.weekly?.label).toBe('gemini-weekly');
    expect(agyWeeklyOnly.quotas?.weekly?.usedPercent).toBe(20);
    expect(agyWeeklyOnly.quotas?.modelQuotas?.['claude-5h']?.usedPercent).toBe(50);

    // 4b. AGY also ignores enabled: false (in addition to disabled: true)
    const agyEnabledFalse = parseAgyPayload(
      {
        cwd: '/repo',
        model: { id: 'gemini-4-neon', display_name: 'Gemini 4 Neon' },
        quota: {
          'gemini-5h': { remaining_fraction: 0.4, reset_in_seconds: 7200, enabled: false },
          'gemini-weekly': { remaining_fraction: 0.8, reset_in_seconds: 403_200 },
        },
      },
      { now },
    );
    expect(agyEnabledFalse.quotas?.fiveHour).toBeUndefined();
    expect(agyEnabledFalse.quotas?.weekly?.label).toBe('gemini-weekly');
    expect(agyEnabledFalse.quotas?.weekly?.usedPercent).toBe(20);
  });

  it('never lets a window-less Codex entry wipe populated headline quotas, even when it matches the active model', () => {
    const now = Date.UTC(2026, 11, 21, 12, 0, 0);
    const weeklyResetSec = Math.floor((now + 4 * 86_400_000) / 1000);
    const fiveHourResetSec = Math.floor((now + 3 * 3_600_000) / 1000);

    const codexDefaultEntry = {
      limit_id: 'codex',
      limit_name: 'Codex',
      primary_limit: { used_percent: 40, window_minutes: 300, resets_at: fiveHourResetSec },
      secondary_limit: { used_percent: 20, window_minutes: 10080, resets_at: weeklyResetSec },
    };
    // Active-model (score 100) entry with no parseable windows: null, disabled, or missing used_percent.
    const emptySparkVariants = [
      { primary_limit: null, secondary_limit: null },
      {
        primary_limit: { disabled: true, used_percent: 90, window_minutes: 300 },
        secondary_limit: { enabled: false, used_percent: 90, window_minutes: 10080 },
      },
      { primary_limit: { window_minutes: 300 }, secondary_limit: undefined },
    ];

    for (const windows of emptySparkVariants) {
      const emptySparkEntry = {
        limit_id: 'codex_bengalfox',
        limit_name: 'GPT-5.3-Codex-Spark',
        ...windows,
      };
      for (const entries of [
        [codexDefaultEntry, emptySparkEntry],
        [emptySparkEntry, codexDefaultEntry],
      ]) {
        const parsed = codexAdapter.parse({
          app: { cli_version: '0.173.0' },
          account: { rate_limits: entries },
          thread: {
            id: 't-empty-model-entry',
            model: { id: 'gpt-5.3-codex-spark', display_name: 'GPT-5.3-Codex-Spark' },
            workspace: { cwd: '/repo' },
          },
        });
        expect(parsed.quotas?.fiveHour?.usedPercent).toBe(40);
        expect(parsed.quotas?.weekly?.usedPercent).toBe(20);
      }
    }

    // A window-less default `codex` entry likewise never wipes the active model's populated entry.
    const modelOnly = codexAdapter.parse({
      app: { cli_version: '0.173.0' },
      account: {
        rate_limits: [
          {
            limit_id: 'codex_bengalfox',
            limit_name: 'GPT-5.3-Codex-Spark',
            primary_limit: { used_percent: 14, window_minutes: 300, resets_at: fiveHourResetSec },
            secondary_limit: null,
          },
          { limit_id: 'codex', limit_name: 'Codex', primary_limit: null, secondary_limit: null },
        ],
      },
      thread: {
        id: 't-empty-default-entry',
        model: { id: 'gpt-5.3-codex-spark' },
        workspace: { cwd: '/repo' },
      },
    });
    expect(modelOnly.quotas?.fiveHour?.usedPercent).toBe(14);
    expect(modelOnly.quotas?.weekly).toBeUndefined();

    // All entries window-less -> no headline quotas at all.
    const allEmpty = codexAdapter.parse({
      app: { cli_version: '0.173.0' },
      account: {
        rate_limits: [
          { limit_id: 'codex', limit_name: 'Codex', primary_limit: null, secondary_limit: null },
        ],
      },
      thread: { id: 't-all-empty', model: { id: 'gpt-5.4' }, workspace: { cwd: '/repo' } },
    });
    expect(allEmpty.quotas?.fiveHour).toBeUndefined();
    expect(allEmpty.quotas?.weekly).toBeUndefined();
  });

  it('matches Codex rate-limit entries to the active model on token boundaries (namespaced ids, dotted versions)', () => {
    const codexDefaultEntry = {
      limit_id: 'codex',
      limit_name: 'Codex',
      primary_limit: { used_percent: 40, window_minutes: 300 },
      secondary_limit: { used_percent: 20, window_minutes: 10080 },
    };
    const parseWith = (modelId: string, modelEntry: Record<string, unknown>) =>
      codexAdapter.parse({
        app: { cli_version: '0.173.0' },
        account: {
          rate_limits: [
            codexDefaultEntry,
            {
              primary_limit: { used_percent: 77, window_minutes: 300 },
              secondary_limit: null,
              ...modelEntry,
            },
          ],
        },
        thread: { id: `t-${modelId}`, model: { id: modelId }, workspace: { cwd: '/repo' } },
      }).quotas;

    // `_` namespaces a model id inside a limit id -> active-model entry wins (5h only).
    const namespaced = parseWith('gpt-5.4-mini', {
      limit_id: 'codex_gpt-5.4-mini',
      limit_name: 'Mini',
    });
    expect(namespaced?.fiveHour?.usedPercent).toBe(77);
    expect(namespaced?.weekly).toBeUndefined();

    // Bracketed suffixes and a trailing period are boundaries.
    for (const limitName of ['GPT-5.4 (Max)', 'GPT-5.4.']) {
      expect(
        parseWith('gpt-5.4', { limit_id: 'x', limit_name: limitName })?.fiveHour?.usedPercent,
      ).toBe(77);
    }

    // Dotted versions and suffixes are longer sibling names, never the active model.
    for (const [modelId, limitName] of [
      ['gpt-5', 'GPT-5.4'],
      ['gpt-5.4', 'GPT-5.4-Mini'],
      ['gpt-5.4', 'GPT-5.4_Preview'],
      ['gpt-5.4', 'ChatGPT-5.4'],
    ] as const) {
      const quotas = parseWith(modelId, { limit_id: 'x', limit_name: limitName });
      expect(quotas?.fiveHour?.usedPercent).toBe(40);
      expect(quotas?.weekly?.usedPercent).toBe(20);
    }
  });

  it('keeps AGY credits from another model family while still preferring the active family', () => {
    const now = Date.UTC(2026, 11, 21, 12, 0, 0);

    // Only another family's credit pool -> still surfaced (credits are not family-restricted).
    const otherFamilyOnly = parseAgyPayload(
      {
        cwd: '/repo',
        model: { id: 'gemini-4-neon', display_name: 'Gemini 4 Neon' },
        quota: {
          'claude-credits': { remaining_amount: 120 },
          'gemini-weekly': { remaining_fraction: 0.5, reset_in_seconds: 403_200 },
          'claude-5h': { remaining_fraction: 0.3, reset_in_seconds: 7200 },
        },
      },
      { now },
    );
    expect(otherFamilyOnly.quotas?.credits).toEqual({ remaining: 120 });
    // Rolling windows remain family-restricted.
    expect(otherFamilyOnly.quotas?.fiveHour).toBeUndefined();
    expect(otherFamilyOnly.quotas?.weekly?.label).toBe('gemini-weekly');

    // Active-family and unscoped pools outrank another family's pool.
    for (const [quota, expected] of [
      [
        {
          'claude-credits': { remaining_amount: 120 },
          'gemini-credits': { remaining_amount: 45 },
          'g1-credits': { remaining_amount: 900 },
        },
        45,
      ],
      [
        {
          'claude-credits': { remaining_amount: 120 },
          'g1-credits': { remaining_amount: 900 },
        },
        900,
      ],
    ] as const) {
      const parsed = parseAgyPayload(
        {
          cwd: '/repo',
          model: { id: 'gemini-4-neon', display_name: 'Gemini 4 Neon' },
          quota,
        },
        { now },
      );
      expect(parsed.quotas?.credits).toEqual({ remaining: expected });
    }
  });

  it('selects Gemini quotas instead of 3p-5h/3p-weekly for AGY Orchestrator and Gemini 4 codenames', () => {
    const now = Date.UTC(2026, 11, 22, 12, 0, 0);
    const quota = {
      '3p-5h': { remaining_fraction: 1, reset_in_seconds: 7200 },
      '3p-weekly': { remaining_fraction: 0.9, reset_in_seconds: 403_200 },
      'gemini-5h': { remaining_fraction: 0.65, reset_in_seconds: 7200 },
      'gemini-weekly': { remaining_fraction: 0.78, reset_in_seconds: 403_200 },
    };

    for (const model of [
      { id: 'orchestrator-neon', display_name: 'Orchestrator (Neon)' },
      { id: 'orchestrator-carbon', display_name: 'Orchestrator (Carbon)' },
      { id: 'PLACEHOLDER_ORCH', display_name: 'Orchestrator' },
      { id: 'PLACEHOLDER_NEON', display_name: 'Neon (High)' },
      { id: 'PLACEHOLDER_ARGON', display_name: 'Argon' },
      { id: 'unknown-future-model', display_name: 'Unknown Model' },
    ]) {
      const parsed = parseAgyPayload({ cwd: '/repo', model, quota }, { now });
      expect(parsed.quotas?.fiveHour?.label).toBe('gemini-5h');
      expect(parsed.quotas?.fiveHour?.usedPercent).toBe(35);
      expect(parsed.quotas?.weekly?.label).toBe('gemini-weekly');
      expect(parsed.quotas?.weekly?.usedPercent).toBe(22);
    }

    // Weekly-only Gemini Orchestrator never falls back to third-party 3p-5h.
    const weeklyOnly = parseAgyPayload(
      {
        cwd: '/repo',
        model: { id: 'orchestrator-neon', display_name: 'Orchestrator (Neon)' },
        quota: {
          '3p-5h': { remaining_fraction: 0.95, reset_in_seconds: 7200 },
          'gemini-weekly': { remaining_fraction: 0.7, reset_in_seconds: 403_200 },
        },
      },
      { now },
    );
    expect(weeklyOnly.quotas?.fiveHour).toBeUndefined();
    expect(weeklyOnly.quotas?.weekly?.label).toBe('gemini-weekly');

    // Third-party planner in Orchestrator mode still maps to Claude/3p quotas.
    const claudeOrchestrator = parseAgyPayload(
      {
        cwd: '/repo',
        model: { id: 'orchestrator-claude-opus', display_name: 'Orchestrator (Claude Opus 5.5)' },
        quota: {
          'unnamed-5h': { remaining_fraction: 0.5, reset_in_seconds: 7200 },
          ...quota,
        },
      },
      { now },
    );
    expect(claudeOrchestrator.quotas?.fiveHour?.label).toBe('3p-5h');
    expect(claudeOrchestrator.quotas?.weekly?.label).toBe('3p-weekly');
  });
});
