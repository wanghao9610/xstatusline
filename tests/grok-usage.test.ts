import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getMockStatusContext } from '../src/adapters/fixtures.js';
import { parseGrokPayload } from '../src/adapters/grok.js';
import { createDefaultConfig } from '../src/config/defaults.js';
import { resolveConfigForHarness } from '../src/config/store.js';
import { runPipeline } from '../src/core/pipeline.js';
import { renderPreviewForHarness } from '../src/core/preview-pipeline.js';
import type { WidgetContext } from '../src/core/types.js';
import {
  GROK_ERROR_RETRY_BACKOFF_S,
  GROK_INFLIGHT_LOCK_TTL_S,
  GROK_TURNS_CACHE_NAMESPACE,
  GROK_TURNS_CACHE_TTL_MS,
  GROK_USAGE_CACHE_TTL_S,
  enrichGrokSessionClock,
  enrichGrokSpeed,
  enrichGrokTurnCount,
  enrichGrokUsage,
  parseGrokCliUsageResponse,
  type GrokCliRunner,
  type GrokUsageCachePayload,
} from '../src/enrichers/grok-usage.js';
import { writeCache } from '../src/enrichers/cache.js';
import { getIconSet, getTheme } from '../src/render/themes.js';
import { rateLimit5hWidget, rateLimitWeeklyWidget } from '../src/widgets/quota.js';

const NOW = 1_796_200_000_000;
const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeGrokStatus(payloadOverrides: Record<string, unknown> = {}, now: number = NOW) {
  return parseGrokPayload(
    {
      schema_version: 1,
      version: '2.0.7',
      cwd: '/tmp/repo',
      session_id: 'grok-test-sess-1',
      trigger: 'state',
      model: { id: 'grok-4.7', display_name: 'Grok 4.7' },
      effort: { level: 'high' },
      context_window: {
        context_window_size: 500_000,
        context_tokens: 18_600,
        session_input_tokens: 24_000,
        session_output_tokens: 1_200,
      },
      ...payloadOverrides,
    },
    { terminalWidth: 120, colorLevel: 3, now },
  );
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Grok usage cache & quota enricher (enrichGrokUsage)', () => {
  it('reads valid .usage-cache.json and sets quotas.weekly with label plan and on-demand extra', async () => {
    const grokHomeDir = createTempDir('xsl-grok-home-');
    const cycleEndMs = NOW + (7 * 24 + 22) * 3_600_000;
    const cachePayload: GrokUsageCachePayload = {
      fetched_at: NOW / 1000 - 30,
      attempted_at: NOW / 1000 - 30,
      used_pct: 14,
      cycle_end: new Date(cycleEndMs).toISOString(),
      od_used: 12.5,
      od_limit: 50,
    };
    fs.writeFileSync(
      path.join(grokHomeDir, '.usage-cache.json'),
      JSON.stringify(cachePayload),
      'utf8',
    );

    const base = makeGrokStatus();
    const enriched = await enrichGrokUsage(base, {
      grokHomeDir,
      now: NOW,
      allowNetwork: false,
    });

    expect(enriched.quotas?.weekly).toEqual({
      label: 'plan',
      usedPercent: 14,
      remainingPercent: 86,
      resetsAt: cycleEndMs,
    });
    expect(enriched.quotas?.fiveHour).toBeUndefined();
    expect(enriched.quotas?.extra?.['on-demand']).toEqual({
      label: 'on-demand',
      usedPercent: 25,
      remainingPercent: 75,
      remainingAmount: 37.5,
      usedUsd: 12.5,
      limitUsd: 50,
      currency: 'USD',
      period: 'on-demand',
      resetsAt: cycleEndMs,
    });
  });

  it('routes short cycles (<= 6h) into quotas.fiveHour with label plan', async () => {
    const grokHomeDir = createTempDir('xsl-grok-short-');
    const shortEndMs = NOW + 4 * 3_600_000 + 30 * 60_000; // 4h30m
    fs.writeFileSync(
      path.join(grokHomeDir, '.usage-cache.json'),
      JSON.stringify({
        fetched_at: NOW / 1000 - 10,
        attempted_at: NOW / 1000 - 10,
        used_pct: 62.5,
        cycle_end: new Date(shortEndMs).toISOString(),
      }),
      'utf8',
    );

    const enriched = await enrichGrokUsage(makeGrokStatus(), {
      grokHomeDir,
      now: NOW,
      allowNetwork: false,
    });

    expect(enriched.quotas?.fiveHour).toEqual({
      label: 'plan',
      usedPercent: 62.5,
      remainingPercent: 37.5,
      resetsAt: shortEndMs,
    });
    expect(enriched.quotas?.weekly).toBeUndefined();

    // Verify rate-limit-5h renders the plan label & countdown
    const baseCfg = createDefaultConfig();
    const resolved = resolveConfigForHarness(baseCfg, 'grok');
    const wCtx: WidgetContext = {
      status: enriched,
      config: resolved,
      theme: getTheme(resolved.theme),
      icons: getIconSet(resolved.iconStyle),
      now: NOW,
    };
    const seg = await rateLimit5hWidget.render({ id: 'q5', type: 'rate-limit-5h' }, wCtx);
    expect(seg?.text).toBe('plan 63% (4h30m)');
  });

  it('handles missing, empty, or corrupted .usage-cache.json gracefully without throwing', async () => {
    const missingDir = createTempDir('xsl-grok-missing-');
    const base = makeGrokStatus();

    const resMissing = await enrichGrokUsage(base, {
      grokHomeDir: missingDir,
      now: NOW,
      allowNetwork: false,
    });
    expect(resMissing.quotas).toBeUndefined();

    // Corrupted JSON
    fs.writeFileSync(path.join(missingDir, '.usage-cache.json'), '{not valid json', 'utf8');
    const resCorrupt = await enrichGrokUsage(base, {
      grokHomeDir: missingDir,
      now: NOW,
      allowNetwork: false,
    });
    expect(resCorrupt.quotas).toBeUndefined();

    // Empty JSON object
    fs.writeFileSync(path.join(missingDir, '.usage-cache.json'), '{}', 'utf8');
    const resEmpty = await enrichGrokUsage(base, {
      grokHomeDir: missingDir,
      now: NOW,
      allowNetwork: false,
    });
    expect(resEmpty.quotas).toBeUndefined();
  });

  it('refreshes inline via `grok usage --json` on trigger === refresh_interval, writes atomic cache, and never blocks stale state renders', async () => {
    const grokHomeDir = createTempDir('xsl-grok-cli-refresh-');
    const cycleEndIso = new Date(NOW + (7 * 24 + 22) * 3_600_000).toISOString();
    const cliRunner = vi.fn<GrokCliRunner>().mockResolvedValue({
      exitCode: 0,
      stdout: JSON.stringify({
        status: 'ok',
        plan: 'Premium',
        period: 'weekly',
        usedPercent: 28,
        resetsAt: cycleEndIso,
        payAsYouGo: { usedCents: 0, capCents: 10000 },
      }),
    });

    const status = makeGrokStatus({ trigger: 'refresh_interval' });
    const enriched = await enrichGrokUsage(status, {
      grokHomeDir,
      now: NOW,
      allowNetwork: true,
      cliRunner,
    });

    expect(cliRunner).toHaveBeenCalledTimes(1);
    expect(cliRunner.mock.calls[0]?.[1]).toEqual(['usage', '--json']);

    expect(enriched.quotas?.weekly).toEqual({
      label: 'plan',
      usedPercent: 28,
      remainingPercent: 72,
      resetsAt: Date.parse(cycleEndIso),
    });
    expect(enriched.quotas?.extra?.['on-demand']).toEqual({
      label: 'on-demand',
      usedPercent: 0,
      remainingPercent: 100,
      remainingAmount: 100,
      usedUsd: 0,
      limitUsd: 100,
      currency: 'USD',
      period: 'on-demand',
      resetsAt: Date.parse(cycleEndIso),
    });

    // Verify atomic cache written to disk
    const persisted = JSON.parse(
      fs.readFileSync(path.join(grokHomeDir, '.usage-cache.json'), 'utf8'),
    ) as GrokUsageCachePayload;
    expect(persisted.used_pct).toBe(28);
    expect(persisted.cycle_end).toBe(cycleEndIso);
    expect(persisted.fetched_at).toBeCloseTo(NOW / 1000, 3);
    expect(persisted.source).toBe('cli');

    // Subsequent trigger === 'state' with stale cache (> 300s) MUST NOT block or invoke CLI
    cliRunner.mockClear();
    const staleNow = NOW + 600_000; // +10 min
    const staleState = await enrichGrokUsage(makeGrokStatus({ trigger: 'state' }, staleNow), {
      grokHomeDir,
      now: staleNow,
      allowNetwork: true,
      cliRunner,
    });
    expect(cliRunner).not.toHaveBeenCalled();
    expect(staleState.quotas?.weekly?.usedPercent).toBe(28);

    // XSTATUSLINE_NO_NETWORK=1 disables CLI refresh even on refresh_interval
    const noNetRes = await enrichGrokUsage(makeGrokStatus({ trigger: 'refresh_interval' }), {
      grokHomeDir,
      now: staleNow,
      env: { XSTATUSLINE_NO_NETWORK: '1' },
      cliRunner,
    });
    expect(cliRunner).not.toHaveBeenCalled();
    expect(noNetRes.quotas?.weekly?.usedPercent).toBe(28);
  });

  it('preserves last good cache on CLI error without reading auth.json or falling back to direct HTTP billing API', async () => {
    const grokHomeDir = createTempDir('xsl-grok-no-http-fallback-');
    const authPath = path.join(grokHomeDir, 'auth.json');
    const fakeSecret = 'secret-grok-oauth-token-must-never-be-read';
    fs.writeFileSync(
      authPath,
      JSON.stringify({ 'https://auth.x.ai::client': { key: fakeSecret } }),
      'utf8',
    );
    const cycleEndIso = new Date(NOW + 5 * 86_400_000).toISOString();
    fs.writeFileSync(
      path.join(grokHomeDir, '.usage-cache.json'),
      JSON.stringify({
        fetched_at: NOW / 1000 - 400,
        attempted_at: NOW / 1000 - 400,
        used_pct: 41,
        cycle_end: cycleEndIso,
      }),
      'utf8',
    );

    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const readSpy = vi.spyOn(fs, 'readFileSync');
    try {
      // 1. CLI throws error -> preserves cached 41%, records sanitized error name, never touches auth.json or fetch
      const throwingCli = vi
        .fn<GrokCliRunner>()
        .mockRejectedValue(new TypeError(`cli failed with ${fakeSecret}`));
      const resErr = await enrichGrokUsage(makeGrokStatus({ trigger: 'refresh_interval' }), {
        grokHomeDir,
        now: NOW,
        allowNetwork: true,
        cliRunner: throwingCli,
        env: { GROK_CLI_CHAT_PROXY_BASE_URL: 'http://127.0.0.1:18080/v1' },
      });
      expect(throwingCli).toHaveBeenCalledTimes(1);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(readSpy.mock.calls.some(([p]) => String(p) === authPath)).toBe(false);
      expect(resErr.quotas?.weekly?.usedPercent).toBe(41);

      const rawCacheText = fs.readFileSync(path.join(grokHomeDir, '.usage-cache.json'), 'utf8');
      expect(rawCacheText).not.toContain(fakeSecret);
      const saved = JSON.parse(rawCacheText) as GrokUsageCachePayload;
      expect(saved.used_pct).toBe(41);
      expect(saved.error).toBe('TypeError');
      expect(saved.attempted_at).toBeCloseTo(NOW / 1000, 3);

      // 2. Within 60s error backoff, refresh_interval does NOT spam failing CLI subprocesses
      const nonZeroCli = vi.fn<GrokCliRunner>().mockResolvedValue({
        exitCode: 1,
        stdout: '',
        stderr: "Error: `grok usage` can't show your plan's usage here yet.",
      });
      const resBackoff = await enrichGrokUsage(makeGrokStatus({ trigger: 'refresh_interval' }), {
        grokHomeDir,
        now: NOW + 1_000,
        allowNetwork: true,
        cliRunner: nonZeroCli,
      });
      expect(nonZeroCli).not.toHaveBeenCalled();
      expect(resBackoff.quotas?.weekly?.usedPercent).toBe(41);

      // 3. Past 60s backoff, CLI exits non-zero -> preserves cached 41%, records CLI_EXIT_1, never falls back to HTTP
      const resExit = await enrichGrokUsage(makeGrokStatus({ trigger: 'refresh_interval' }), {
        grokHomeDir,
        now: NOW + GROK_ERROR_RETRY_BACKOFF_S * 1_000,
        allowNetwork: true,
        cliRunner: nonZeroCli,
      });
      expect(nonZeroCli).toHaveBeenCalledTimes(1);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(readSpy.mock.calls.some(([p]) => String(p) === authPath)).toBe(false);
      expect(resExit.quotas?.weekly?.usedPercent).toBe(41);
      const savedExit = JSON.parse(
        fs.readFileSync(path.join(grokHomeDir, '.usage-cache.json'), 'utf8'),
      ) as GrokUsageCachePayload;
      expect(savedExit.error).toBe('CLI_EXIT_1');
    } finally {
      fetchSpy.mockRestore();
      readSpy.mockRestore();
    }
  });

  it('fetches inline once via CLI when cache is completely missing on trigger === state', async () => {
    const grokHomeDir = createTempDir('xsl-grok-first-paint-');
    const cycleEndIso = new Date(NOW + 10 * 86_400_000).toISOString();
    const cliRunner = vi.fn<GrokCliRunner>().mockResolvedValue({
      exitCode: 0,
      stdout: JSON.stringify({
        status: 'ok',
        period: 'weekly',
        usedPercent: 19,
        resetsAt: cycleEndIso,
      }),
    });

    const first = await enrichGrokUsage(makeGrokStatus({ trigger: 'state' }), {
      grokHomeDir,
      now: NOW,
      allowNetwork: true,
      cliRunner,
    });
    expect(cliRunner).toHaveBeenCalledTimes(1);
    expect(first.quotas?.weekly?.usedPercent).toBe(19);

    // Second state render immediately hits local cache without another CLI call
    cliRunner.mockClear();
    const second = await enrichGrokUsage(makeGrokStatus({ trigger: 'state' }, NOW + 5_000), {
      grokHomeDir,
      now: NOW + 5_000,
      allowNetwork: true,
      cliRunner,
    });
    expect(cliRunner).not.toHaveBeenCalled();
    expect(second.quotas?.weekly?.usedPercent).toBe(19);
  });

  it('parses `grok usage --json` via cliRunner, respects explicit weekly period (< 6h reset), and persists cache', async () => {
    const grokHomeDir = createTempDir('xsl-grok-cli-');
    // Only 2 hours before weekly reset — explicit period="weekly" MUST stay in quotas.weekly!
    const resetsAtIso = new Date(NOW + 2 * 3_600_000).toISOString();
    const cliRunner = vi.fn<GrokCliRunner>().mockResolvedValue({
      exitCode: 0,
      stdout: JSON.stringify({
        status: 'ok',
        plan: 'Premium',
        period: 'weekly',
        usedPercent: 19.32827735644637,
        resetsAt: resetsAtIso,
        payAsYouGo: { mode: 'capped', usedCents: 1250, capCents: 5000 },
        partialFailure: null,
      }),
    });

    const enriched = await enrichGrokUsage(makeGrokStatus({ trigger: 'state' }), {
      grokHomeDir,
      now: NOW,
      allowNetwork: true,
      cliRunner,
    });

    expect(cliRunner).toHaveBeenCalledTimes(1);
    expect(cliRunner.mock.calls[0]?.[1]).toEqual(['usage', '--json']);
    expect(cliRunner.mock.calls[0]?.[2]?.env.XSTATUSLINE_GROK_USAGE_SUBPROCESS).toBe('1');
    expect(enriched.harness.planTier).toBe('Premium');
    expect(enriched.quotas?.weekly).toEqual({
      label: 'plan',
      usedPercent: 19.3,
      remainingPercent: 80.7,
      resetsAt: Date.parse(resetsAtIso),
    });
    expect(enriched.quotas?.fiveHour).toBeUndefined();
    expect(enriched.quotas?.extra?.['on-demand']).toEqual({
      label: 'on-demand',
      usedPercent: 25,
      remainingPercent: 75,
      remainingAmount: 37.5,
      usedUsd: 12.5,
      limitUsd: 50,
      currency: 'USD',
      period: 'on-demand',
      resetsAt: Date.parse(resetsAtIso),
    });

    const persisted = JSON.parse(
      fs.readFileSync(path.join(grokHomeDir, '.usage-cache.json'), 'utf8'),
    ) as GrokUsageCachePayload;
    expect(persisted.used_pct).toBe(19.3);
    expect(persisted.period).toBe('weekly');
    expect(persisted.plan).toBe('Premium');
    expect(persisted.source).toBe('cli');

    // Noisy stdout prefix before JSON and explicit 5h period also parse cleanly
    const noisy = parseGrokCliUsageResponse(
      `Finishing session…\n{"status":"ok","period":"5h","usedPercent":44.6,"resetsAt":"${resetsAtIso}"}`,
      NOW,
    );
    expect(noisy?.used_pct).toBe(44.6);
    expect(noisy?.period).toBe('5h');

    // Out-of-range numeric timestamps (e.g. nanosecond epoch) never throw RangeError
    const outOfRange = parseGrokCliUsageResponse(
      JSON.stringify({
        status: 'ok',
        usedPercent: 33.4,
        resetsAt: 1_796_200_000_000_000_000,
      }),
      NOW,
    );
    expect(outOfRange?.used_pct).toBe(33.4);
    expect(outOfRange?.cycle_end).toBeUndefined();

    // Standardizes numeric epoch-seconds (< 1e12) vs epoch-ms (>= 1e12)
    const secTs = Math.floor((NOW + 3_600_000) / 1_000);
    const fromSec = parseGrokCliUsageResponse(
      JSON.stringify({ status: 'ok', usedPercent: 12, resetsAt: secTs }),
      NOW,
    );
    expect(fromSec?.cycle_end).toBe(new Date(secTs * 1_000).toISOString());
    const fromMs = parseGrokCliUsageResponse(
      JSON.stringify({ status: 'ok', usedPercent: 12, resetsAt: NOW + 3_600_000 }),
      NOW,
    );
    expect(fromMs?.cycle_end).toBe(new Date(NOW + 3_600_000).toISOString());
  });

  it('retries error-only cache on both state and refresh_interval only after backoff expires', async () => {
    const grokHomeDir = createTempDir('xsl-grok-retry-');
    fs.writeFileSync(
      path.join(grokHomeDir, '.usage-cache.json'),
      JSON.stringify({
        attempted_at: NOW / 1000 - 15, // only 15s old (< 60s backoff)
        error: 'TimeoutError',
      }),
      'utf8',
    );

    const resetsAtIso = new Date(NOW + 16 * 3_600_000).toISOString();
    const cliRunner = vi.fn<GrokCliRunner>().mockResolvedValue({
      exitCode: 0,
      stdout: JSON.stringify({
        status: 'ok',
        plan: 'Premium',
        period: 'weekly',
        usedPercent: 21,
        resetsAt: resetsAtIso,
      }),
    });

    // Within backoff window on state or refresh_interval -> fast path, does NOT retry
    const suppressed = await enrichGrokUsage(makeGrokStatus({ trigger: 'state' }), {
      grokHomeDir,
      now: NOW,
      allowNetwork: true,
      cliRunner,
    });
    expect(cliRunner).not.toHaveBeenCalled();
    expect(suppressed.quotas).toBeUndefined();

    const suppressedRefresh = await enrichGrokUsage(
      makeGrokStatus({ trigger: 'refresh_interval' }),
      {
        grokHomeDir,
        now: NOW,
        allowNetwork: true,
        cliRunner,
      },
    );
    expect(cliRunner).not.toHaveBeenCalled();
    expect(suppressedRefresh.quotas).toBeUndefined();

    // Past backoff window on state trigger -> self-heals inline!
    const afterBackoffMs = NOW + GROK_ERROR_RETRY_BACKOFF_S * 1_000;
    const healed = await enrichGrokUsage(makeGrokStatus({ trigger: 'state' }, afterBackoffMs), {
      grokHomeDir,
      now: afterBackoffMs,
      allowNetwork: true,
      cliRunner,
    });
    expect(cliRunner).toHaveBeenCalledTimes(1);
    expect(healed.quotas?.weekly?.usedPercent).toBe(21);
  });

  it('uses 60s TTL, invalidates immediately on cycle_end <= now without tight-looping, deduplicates in-flight fetches, and preserves expired bucket classification', async () => {
    expect(GROK_USAGE_CACHE_TTL_S).toBe(60);

    // 1. Expired cycle_end invalidates fresh cache immediately (even when dataAgeSec = 10 < 55)
    const grokHomeDir = createTempDir('xsl-grok-cycle-expiry-');
    const expiredCycleEndIso = new Date(NOW - 5_000).toISOString();
    const nextCycleEndIso = new Date(NOW + 4 * 3_600_000).toISOString();
    fs.writeFileSync(
      path.join(grokHomeDir, '.usage-cache.json'),
      JSON.stringify({
        fetched_at: NOW / 1000 - 30, // fetched BEFORE cycle_end passed
        attempted_at: NOW / 1000 - 30,
        used_pct: 92,
        cycle_end: expiredCycleEndIso,
      }),
      'utf8',
    );

    // Even before refresh (allowNetwork: false), expired short-cycle bucket without `period`
    // stays classified under `fiveHour` using `fetched_at` rather than flipping to `weekly`.
    const offlineExpired = await enrichGrokUsage(makeGrokStatus({ trigger: 'state' }), {
      grokHomeDir,
      now: NOW,
      allowNetwork: false,
    });
    expect(offlineExpired.quotas?.fiveHour?.usedPercent).toBe(92);
    expect(offlineExpired.quotas?.weekly).toBeUndefined();

    // On refresh_interval, expired cycle_end forces an immediate refresh even within 60s TTL
    const refreshCli = vi.fn<GrokCliRunner>().mockResolvedValue({
      exitCode: 0,
      stdout: JSON.stringify({
        status: 'ok',
        period: '5h',
        usedPercent: 3,
        resetsAt: nextCycleEndIso,
      }),
    });
    const refreshed = await enrichGrokUsage(makeGrokStatus({ trigger: 'refresh_interval' }), {
      grokHomeDir,
      now: NOW,
      allowNetwork: true,
      cliRunner: refreshCli,
    });
    expect(refreshCli).toHaveBeenCalledTimes(1);
    expect(refreshed.quotas?.fiveHour?.usedPercent).toBe(3);

    // 2. If server still returns a past cycle_end after refresh, do NOT tight-loop every 5s
    const lagDir = createTempDir('xsl-grok-cycle-lag-');
    const staleServerCycleIso = new Date(NOW - 2_000).toISOString();
    fs.writeFileSync(
      path.join(lagDir, '.usage-cache.json'),
      JSON.stringify({
        fetched_at: NOW / 1000 - 30,
        attempted_at: NOW / 1000 - 30,
        used_pct: 80,
        period: '5h',
        cycle_end: staleServerCycleIso,
      }),
      'utf8',
    );
    const laggingCli = vi.fn<GrokCliRunner>().mockResolvedValue({
      exitCode: 0,
      stdout: JSON.stringify({
        status: 'ok',
        period: '5h',
        usedPercent: 80,
        resetsAt: staleServerCycleIso,
      }),
    });
    await enrichGrokUsage(makeGrokStatus({ trigger: 'refresh_interval' }), {
      grokHomeDir: lagDir,
      now: NOW,
      allowNetwork: true,
      cliRunner: laggingCli,
    });
    expect(laggingCli).toHaveBeenCalledTimes(1);

    // 5s later: already fetched after cycle_end -> waits for normal TTL instead of tight-looping
    await enrichGrokUsage(makeGrokStatus({ trigger: 'refresh_interval' }), {
      grokHomeDir: lagDir,
      now: NOW + 5_000,
      allowNetwork: true,
      cliRunner: laggingCli,
    });
    expect(laggingCli).toHaveBeenCalledTimes(1);

    // 3. In-flight lock deduplicates concurrent multi-pane fetches and reclaims stale locks (>=15s)
    const lockDir = createTempDir('xsl-grok-lock-');
    let releaseFirstFetch!: () => void;
    const firstFetchGate = new Promise<void>((resolve) => {
      releaseFirstFetch = resolve;
    });
    const slowCli = vi.fn<GrokCliRunner>(async () => {
      await firstFetchGate;
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          status: 'ok',
          period: 'weekly',
          usedPercent: 44,
          resetsAt: new Date(NOW + 5 * 86_400_000).toISOString(),
        }),
      };
    });

    const p1 = enrichGrokUsage(makeGrokStatus({ trigger: 'refresh_interval' }), {
      grokHomeDir: lockDir,
      now: NOW,
      allowNetwork: true,
      cliRunner: slowCli,
    });
    const p2 = enrichGrokUsage(makeGrokStatus({ trigger: 'refresh_interval' }), {
      grokHomeDir: lockDir,
      now: NOW + 1_000,
      allowNetwork: true,
      cliRunner: slowCli,
    });
    releaseFirstFetch();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(slowCli).toHaveBeenCalledTimes(1);
    expect(r1.quotas?.weekly?.usedPercent).toBe(44);
    expect(r2.quotas).toBeUndefined();

    // Pre-seeded stale lock (>= GROK_INFLIGHT_LOCK_TTL_S) is reclaimed automatically
    const staleLockDir = createTempDir('xsl-grok-stale-lock-');
    fs.writeFileSync(
      path.join(staleLockDir, '.usage-fetch.lock'),
      JSON.stringify({ pid: 999999, started_at: NOW / 1000 - GROK_INFLIGHT_LOCK_TTL_S - 1 }),
      'utf8',
    );
    const reclaimCli = vi.fn<GrokCliRunner>().mockResolvedValue({
      exitCode: 0,
      stdout: JSON.stringify({
        status: 'ok',
        period: 'weekly',
        usedPercent: 12,
        resetsAt: new Date(NOW + 5 * 86_400_000).toISOString(),
      }),
    });
    const reclaimed = await enrichGrokUsage(makeGrokStatus({ trigger: 'refresh_interval' }), {
      grokHomeDir: staleLockDir,
      now: NOW,
      allowNetwork: true,
      cliRunner: reclaimCli,
    });
    expect(reclaimCli).toHaveBeenCalledTimes(1);
    expect(reclaimed.quotas?.weekly?.usedPercent).toBe(12);
  });
});

describe('Grok session clock enricher (enrichGrokSessionClock)', () => {
  it('anchors attachedAtMs on state payloads, extrapolates live durationMs on unchanged refresh_interval replays, and re-anchors on state advances', () => {
    const cacheDir = createTempDir('xsl-grok-clock-');

    // 1. State payload with total_duration_ms = 60_000 anchors attachedAtMs = NOW - 60_000
    const s1 = makeGrokStatus({ trigger: 'state', cost: { total_duration_ms: 60_000 } }, NOW);
    const e1 = enrichGrokSessionClock(s1, { cacheDir, now: NOW });
    expect(e1.session.durationMs).toBe(60_000);

    // 2. Unchanged refresh_interval replay +5s -> advances live to 65_000 without rewriting every tick
    const writeSpy = vi.spyOn(fs, 'writeFileSync');
    try {
      const s2 = makeGrokStatus(
        { trigger: 'refresh_interval', cost: { total_duration_ms: 60_000 } },
        NOW + 5_000,
      );
      const e2 = enrichGrokSessionClock(s2, { cacheDir, now: NOW + 5_000 });
      expect(e2.session.durationMs).toBe(65_000);
      expect(writeSpy).not.toHaveBeenCalled();

      // 3. +15s replay -> 75_000
      const e3 = enrichGrokSessionClock(s2, { cacheDir, now: NOW + 15_000 });
      expect(e3.session.durationMs).toBe(75_000);
      expect(writeSpy).not.toHaveBeenCalled();

      // 4. Backwards clock skew -> returns original duration safely
      const eSkew = enrichGrokSessionClock(s2, { cacheDir, now: NOW - 5_000 });
      expect(eSkew.session.durationMs).toBe(60_000);
    } finally {
      writeSpy.mockRestore();
    }

    // 5. Riding state change on refresh_interval (raw duration jumped to 120_000) re-anchors cleanly
    const s4 = makeGrokStatus(
      { trigger: 'refresh_interval', cost: { total_duration_ms: 120_000 } },
      NOW + 60_000,
    );
    const e4 = enrichGrokSessionClock(s4, { cacheDir, now: NOW + 60_000 });
    expect(e4.session.durationMs).toBe(120_000);

    const e5 = enrichGrokSessionClock(s4, { cacheDir, now: NOW + 65_000 });
    expect(e5.session.durationMs).toBe(125_000);
  });
});

describe('Grok session speed delta enricher (enrichGrokSpeed)', () => {
  it('excludes only paired, overlapping ACP tool waits from the Grok wall clock', async () => {
    const cacheDir = createTempDir('xsl-grok-tools-');
    const transcript_path = path.join(cacheDir, 'updates.jsonl');
    const config = createDefaultConfig();
    config.overrides.grok = { lines: [[{ id: 's', type: 'token-speed' }]] };
    const poll = (ms: number, output: number) =>
      runPipeline(
        {
          session_id: 'tools',
          trigger: 'state',
          cwd: cacheDir,
          transcript_path,
          turn: ms === 0 ? { started_at_ms: NOW } : {},
          context_window: { session_input_tokens: 100, session_output_tokens: output },
        },
        { config, harness: 'grok', cacheDir, now: NOW + ms },
      );
    fs.writeFileSync(transcript_path, '');
    await poll(0, 0);
    const tool = (ms: number, toolCallId: string, status: string) =>
      JSON.stringify({
        timestamp: new Date(NOW + ms).toISOString(),
        method: 'session/update',
        params: {
          update: {
            toolCallId,
            status,
            sessionUpdate: status === 'in_progress' ? 'tool_call' : 'tool_call_update',
          },
        },
      });
    fs.writeFileSync(
      transcript_path,
      [
        tool(100, 'unmatched', 'in_progress'),
        tool(1000, 'a', 'in_progress'),
        tool(3000, 'b', 'in_progress'),
        tool(7000, 'a', 'completed'),
        tool(9000, 'b', 'failed'),
        '',
      ].join('\n'),
    );
    expect((await poll(10000, 200)).status.speed?.outputTokPerSec).toBe(100);
  });

  it('uses the full API delta through tool waits, isolates turns and finalizes short flushes', () => {
    const cacheDir = createTempDir('xsl-grok-timing-');
    const poll = (id: string, t: number, out: number, start?: number, api?: number) => {
      const now = NOW + t;
      const status = makeGrokStatus(
        {
          session_id: id,
          turn: start === undefined ? {} : { started_at_ms: NOW + start },
          cost: { total_api_duration_ms: api },
          context_window: { session_input_tokens: out * 2, session_output_tokens: out },
        },
        now,
      );
      return enrichGrokSpeed(status, { cacheDir, now }).speed?.outputTokPerSec;
    };
    poll('short', 0, 0, 0);
    expect(poll('short', 300, 60)).toBe(200);
    expect(poll('short', 3000, 60)).toBe(200);
    poll('short', 4000, 60, 4000);
    poll('short', 4300, 60);
    expect(poll('short', 5000, 90)).toBe(100);
    poll('turns', 0, 0, 0);
    expect(poll('turns', 1000, 100)).toBe(100);
    poll('turns', 10000, 100, 10000);
    expect(poll('turns', 11000, 120)).toBe(20);
    // Resumed session with a delayed ledger flush after 2s of API time and 8s waiting.
    poll('api', 0, 20000, 0, 0);
    poll('api', 2000, 20000, 0, 2000);
    expect(poll('api', 10000, 20200, undefined, 2000)).toBe(100);
  });

  it('computes non-zero tok/s across two updates without total_api_duration_ms and preserves speed when idle', () => {
    const cacheDir = createTempDir('xsl-grok-speed-');

    // Poll 1: establishes baseline (no turn/duration fallback)
    const s1 = makeGrokStatus(
      {
        session_id: 'grok-speed-sess-1',
        context_window: {
          context_window_size: 500_000,
          context_tokens: 10_000,
          session_input_tokens: 10_000,
          session_output_tokens: 500,
        },
      },
      NOW,
    );
    expect(s1.speed).toBeUndefined();
    const e1 = enrichGrokSpeed(s1, { cacheDir, now: NOW });
    expect(e1.speed).toBeUndefined();

    // Poll 2 (+2000ms, +400 output tokens, +1000 input tokens) -> 200 out tok/s, 500 in tok/s, 700 total tok/s
    const s2 = makeGrokStatus(
      {
        session_id: 'grok-speed-sess-1',
        context_window: {
          context_window_size: 500_000,
          context_tokens: 11_000,
          session_input_tokens: 11_000,
          session_output_tokens: 900,
        },
      },
      NOW + 2_000,
    );
    const e2 = enrichGrokSpeed(s2, { cacheDir, now: NOW + 2_000 });
    expect(e2.speed).toEqual({
      outputTokPerSec: 200,
      inputTokPerSec: 500,
      totalTokPerSec: 700,
      source: 'session-delta',
    });

    // Poll 3 (+5000ms, idle between turns — output count unchanged) -> preserves last speed!
    const s3 = makeGrokStatus(
      {
        session_id: 'grok-speed-sess-1',
        context_window: {
          context_window_size: 500_000,
          context_tokens: 11_000,
          session_input_tokens: 11_000,
          session_output_tokens: 900,
        },
      },
      NOW + 7_000,
    );
    const e3 = enrichGrokSpeed(s3, { cacheDir, now: NOW + 7_000 });
    expect(e3.speed).toEqual({
      outputTokPerSec: 200,
      inputTokPerSec: 500,
      totalTokPerSec: 700,
      source: 'session-delta',
    });

    // Poll 4 (+2000ms after idle poll, +200 output tokens -> inst 100 tok/s, EMA(0.4) with 200 -> 160 tok/s)
    const s4 = makeGrokStatus(
      {
        session_id: 'grok-speed-sess-1',
        context_window: {
          context_window_size: 500_000,
          context_tokens: 11_500,
          session_input_tokens: 11_500,
          session_output_tokens: 1_100,
        },
      },
      NOW + 9_000,
    );
    const e4 = enrichGrokSpeed(s4, { cacheDir, now: NOW + 9_000 });
    expect(e4.speed?.outputTokPerSec).toBe(160);
    expect(e4.speed?.source).toBe('session-delta');
  });

  it('estimates initial speed from turnDurationMs or short session duration and replaces estimate cleanly on real delta', () => {
    const cacheDir = createTempDir('xsl-grok-speed-init-');

    // First-turn estimate from turn.started_at_ms (4000ms elapsed, 600 output tokens -> 150 tok/s)
    const turnStatus = makeGrokStatus(
      {
        session_id: 'grok-turn-est',
        turn: { started_at_ms: NOW - 4_000 },
        context_window: {
          context_window_size: 500_000,
          context_tokens: 18_600,
          session_input_tokens: 18_000,
          output_tokens: 600, // also exercises cwRaw.output_tokens fallback!
        },
      },
      NOW,
    );
    expect(turnStatus.tokens?.output).toBe(600);
    const e1 = enrichGrokSpeed(turnStatus, { cacheDir, now: NOW });
    expect(e1.speed?.outputTokPerSec).toBe(150);
    expect(e1.speed?.source).toBe('session-delta');

    // Next real delta (+2000ms, +160 output tokens -> exact 80 tok/s, NOT EMA-biased by rough estimate)
    const nextStatus = makeGrokStatus(
      {
        session_id: 'grok-turn-est',
        context_window: {
          context_window_size: 500_000,
          context_tokens: 18_800,
          session_input_tokens: 18_000,
          output_tokens: 760,
        },
      },
      NOW + 2_000,
    );
    const e2 = enrichGrokSpeed(nextStatus, { cacheDir, now: NOW + 2_000 });
    expect(e2.speed?.outputTokPerSec).toBe(80);

    // Short active session fallback via cost.total_duration_ms (10s, 450 output tokens -> 45 tok/s)
    const shortSession = makeGrokStatus(
      {
        session_id: 'grok-short-dur',
        cost: { total_duration_ms: 10_000 },
        context_window: {
          context_window_size: 500_000,
          context_tokens: 8_000,
          session_input_tokens: 8_000,
          session_output_tokens: 450,
        },
      },
      NOW,
    );
    const eShort = enrichGrokSpeed(shortSession, { cacheDir, now: NOW });
    expect(eShort.speed?.outputTokPerSec).toBe(45);

    // Accumulates sub-500ms bursts against original baseline and never overwrites native api-duration speed
    const b1 = enrichGrokSpeed(
      makeGrokStatus(
        {
          session_id: 'grok-sub500',
          context_window: { session_input_tokens: 1_000, session_output_tokens: 500 },
        },
        NOW,
      ),
      { cacheDir, now: NOW },
    );
    expect(b1.speed).toBeUndefined();

    const b2 = enrichGrokSpeed(
      makeGrokStatus(
        {
          session_id: 'grok-sub500',
          context_window: { session_input_tokens: 1_000, session_output_tokens: 540 },
        },
        NOW + 200,
      ),
      { cacheDir, now: NOW + 200 },
    );
    expect(b2.speed).toBeUndefined();

    const b3 = enrichGrokSpeed(
      makeGrokStatus(
        {
          session_id: 'grok-sub500',
          context_window: { session_input_tokens: 1_000, session_output_tokens: 620 },
        },
        NOW + 600,
      ),
      { cacheDir, now: NOW + 600 },
    );
    // 120 tokens over 0.6s = 200 tok/s
    expect(b3.speed?.outputTokPerSec).toBe(200);

    const nativeSpeedStatus = makeGrokStatus({
      session_id: 'grok-native-speed',
      cost: { total_api_duration_ms: 4_000 },
      context_window: { session_input_tokens: 4_000, session_output_tokens: 800 },
    });
    expect(nativeSpeedStatus.speed?.source).toBe('api-duration');
    expect(enrichGrokSpeed(nativeSpeedStatus, { cacheDir, now: NOW })).toBe(nativeSpeedStatus);
  });

  it('prevents thousands-of-tok/s spikes when mid-turn dOut=0 ticks or delayed usage flushes precede a batch token jump', () => {
    const cacheDir = createTempDir('xsl-grok-speed-batch-');

    // Scenario A (live multi-turn bug): Turn 1 finishes (964 out over 16.44s -> 58.64 tok/s),
    // then Turn 2 runs for 78s with repeated mid-turn dOut=0 updates (including one 620ms before
    // Turn 2 finishes), and usage jumps +1601 tokens in one batch while turn.started_at_ms is still set.
    const t1End = NOW;
    const e1 = enrichGrokSpeed(
      makeGrokStatus(
        {
          session_id: 'grok-batch-a',
          turn: { started_at_ms: t1End - 16_440 },
          context_window: { session_input_tokens: 89_873, session_output_tokens: 964 },
        },
        t1End,
      ),
      { cacheDir, now: t1End },
    );
    expect(e1.speed?.outputTokPerSec).toBe(58.64);

    // Turn 1 clears
    enrichGrokSpeed(
      makeGrokStatus(
        {
          session_id: 'grok-batch-a',
          context_window: { session_input_tokens: 89_873, session_output_tokens: 964 },
        },
        t1End + 400,
      ),
      { cacheDir, now: t1End + 400 },
    );

    // Turn 2 starts 137s later and runs 78.4s with repeated dOut=0 ticks (including 620ms before end!)
    const t2Start = t1End + 137_000;
    for (const offsetMs of [200, 27_000, 32_000, 77_800]) {
      const mid = enrichGrokSpeed(
        makeGrokStatus(
          {
            session_id: 'grok-batch-a',
            prompt_id: 'prompt-turn-2',
            turn: { started_at_ms: t2Start },
            context_window: { session_input_tokens: 89_873, session_output_tokens: 964 },
          },
          t2Start + offsetMs,
        ),
        { cacheDir, now: t2Start + offsetMs },
      );
      expect(mid.speed?.outputTokPerSec).toBe(58.64);
    }

    // Stale refresh_interval replay 300ms before end must also never advance ts
    enrichGrokSpeed(
      makeGrokStatus(
        {
          session_id: 'grok-batch-a',
          trigger: 'refresh_interval',
          prompt_id: 'prompt-turn-2',
          turn: { started_at_ms: t2Start },
          context_window: { session_input_tokens: 89_873, session_output_tokens: 964 },
        },
        t2Start + 78_100,
      ),
      { cacheDir, now: t2Start + 78_100 },
    );

    // Turn 2 batch usage arrives 620ms after the last mid-turn tick: +1601 tokens over 78.42s = 20.42 tok/s
    // (Previously computed 1601 / 0.62s = 2582.26 tok/s!)
    const t2End = t2Start + 78_420;
    const e2 = enrichGrokSpeed(
      makeGrokStatus(
        {
          session_id: 'grok-batch-a',
          prompt_id: 'prompt-turn-2',
          turn: { started_at_ms: t2Start },
          context_window: { session_input_tokens: 369_678, session_output_tokens: 2_565 },
        },
        t2End,
      ),
      { cacheDir, now: t2End },
    );
    expect(e2.speed?.outputTokPerSec).toBe(20.42);
    expect(e2.speed?.source).toBe('session-delta');

    // Scenario B (delayed usage.json flush): turn.started_at_ms clears at T + 77.8s with dOut=0,
    // then usage.json commits 620ms later with turn absent. Must measure against turn start (~20.58 tok/s),
    // NOT 1601 / 0.62s = 2582.3 tok/s!
    const bStart = NOW + 500_000;
    enrichGrokSpeed(
      makeGrokStatus(
        {
          session_id: 'grok-batch-b',
          context_window: { session_input_tokens: 89_873, session_output_tokens: 964 },
        },
        bStart - 5_000,
      ),
      { cacheDir, now: bStart - 5_000 },
    );
    enrichGrokSpeed(
      makeGrokStatus(
        {
          session_id: 'grok-batch-b',
          prompt_id: 'prompt-b2',
          turn: { started_at_ms: bStart },
          context_window: { session_input_tokens: 89_873, session_output_tokens: 964 },
        },
        bStart + 30_000,
      ),
      { cacheDir, now: bStart + 30_000 },
    );
    // Turn ends in UI (turn cleared, dOut still 0)
    enrichGrokSpeed(
      makeGrokStatus(
        {
          session_id: 'grok-batch-b',
          context_window: { session_input_tokens: 89_873, session_output_tokens: 964 },
        },
        bStart + 77_800,
      ),
      { cacheDir, now: bStart + 77_800 },
    );
    // 620ms later, usage.json finishes flushing (+1601 output tokens, turn still absent)
    const bFlushed = enrichGrokSpeed(
      makeGrokStatus(
        {
          session_id: 'grok-batch-b',
          context_window: { session_input_tokens: 369_678, session_output_tokens: 2_565 },
        },
        bStart + 78_420,
      ),
      { cacheDir, now: bStart + 78_420 },
    );
    // 1601 / 77.8s = 20.58 tok/s
    expect(bFlushed.speed?.outputTokPerSec).toBe(20.58);
  });

  it('guards resumed multi-turn sessions, long Turn 1 (>5m), resumed api_duration_ms deltas, and corrupted legacy cache entries', () => {
    const cacheDir = createTempDir('xsl-grok-speed-guards-');

    // 1. Resumed multi-turn session with 15,454 pre-existing output tokens and short attach duration (2s):
    //    must NOT emit 15454 / 2s = 7727 tok/s!
    const resumedAttach = enrichGrokSpeed(
      makeGrokStatus(
        {
          session_id: 'grok-resumed',
          cost: { total_duration_ms: 2_000 },
          context_window: { session_input_tokens: 584_663, session_output_tokens: 15_454 },
        },
        NOW,
      ),
      { cacheDir, now: NOW },
    );
    expect(resumedAttach.speed).toBeUndefined();

    // Starting Turn 8 (1.5s elapsed, dOut === 0) must NOT divide cumulative 15,454 by 1.5s!
    const turn8Start = NOW + 10_000;
    const resumedMidTurn = enrichGrokSpeed(
      makeGrokStatus(
        {
          session_id: 'grok-resumed',
          prompt_id: 'prompt-8',
          turn: { started_at_ms: turn8Start },
          cost: { total_duration_ms: 13_500 },
          context_window: { session_input_tokens: 584_663, session_output_tokens: 15_454 },
        },
        turn8Start + 1_500,
      ),
      { cacheDir, now: turn8Start + 1_500 },
    );
    expect(resumedMidTurn.speed).toBeUndefined();

    // Completing Turn 8 after 40s with +2,400 output tokens produces exact 60.0 tok/s
    const resumedDone = enrichGrokSpeed(
      makeGrokStatus(
        {
          session_id: 'grok-resumed',
          prompt_id: 'prompt-8',
          turn: { started_at_ms: turn8Start },
          cost: { total_duration_ms: 52_000 },
          context_window: { session_input_tokens: 680_000, session_output_tokens: 17_854 },
        },
        turn8Start + 40_000,
      ),
      { cacheDir, now: turn8Start + 40_000 },
    );
    expect(resumedDone.speed?.outputTokPerSec).toBe(60);

    // 2. Long Turn 1 (> 5 min, starting from outputTokens=0) gets an exact measured delta
    const longStart = NOW + 100_000;
    const z1 = enrichGrokSpeed(
      makeGrokStatus(
        {
          session_id: 'grok-long-t1',
          prompt_id: 'prompt-1',
          turn: { started_at_ms: longStart },
          context_window: { session_input_tokens: 0, session_output_tokens: 0 },
        },
        longStart + 500,
      ),
      { cacheDir, now: longStart + 500 },
    );
    expect(z1.speed).toBeUndefined();
    const zDone = enrichGrokSpeed(
      makeGrokStatus(
        {
          session_id: 'grok-long-t1',
          context_window: { session_input_tokens: 309_925, session_output_tokens: 15_426 },
        },
        longStart + 365_000,
      ),
      { cacheDir, now: longStart + 365_000 },
    );
    // 15426 / 365s = 42.26 tok/s
    expect(zDone.speed?.outputTokPerSec).toBe(42.26);

    // 3. Resumed session where cost.total_api_duration_ms resets to 0 on resume:
    //    parseGrokPayload defers implausible 15754 / 3s = 5251 tok/s, and enrichGrokSpeed
    //    measures the exact delta 300 / 3s = 100 tok/s!
    const apiBase = makeGrokStatus(
      {
        session_id: 'grok-resumed-api',
        cost: { total_api_duration_ms: 0 },
        context_window: { session_input_tokens: 500_000, session_output_tokens: 15_454 },
      },
      NOW,
    );
    expect(apiBase.speed).toBeUndefined();
    enrichGrokSpeed(apiBase, { cacheDir, now: NOW });

    const apiAfterTurn = makeGrokStatus(
      {
        session_id: 'grok-resumed-api',
        turn: { started_at_ms: NOW + 5_000 },
        cost: { total_api_duration_ms: 3_000 },
        context_window: { session_input_tokens: 520_000, session_output_tokens: 15_754 },
      },
      NOW + 15_000,
    );
    expect(apiAfterTurn.speed).toBeUndefined();
    expect(apiAfterTurn.session.apiDurationMs).toBe(3_000);
    const apiEnriched = enrichGrokSpeed(apiAfterTurn, { cacheDir, now: NOW + 15_000 });
    expect(apiEnriched.speed?.outputTokPerSec).toBe(100);

    // 4. Unanchored outlier burst (+4000 tokens in 600ms = 6666 tok/s) is rejected without poisoning EMA
    enrichGrokSpeed(
      makeGrokStatus(
        {
          session_id: 'grok-outlier',
          context_window: { session_input_tokens: 10_000, session_output_tokens: 1_000 },
        },
        NOW,
      ),
      { cacheDir, now: NOW },
    );
    const okSample = enrichGrokSpeed(
      makeGrokStatus(
        {
          session_id: 'grok-outlier',
          context_window: { session_input_tokens: 12_000, session_output_tokens: 1_200 },
        },
        NOW + 2_000,
      ),
      { cacheDir, now: NOW + 2_000 },
    );
    expect(okSample.speed?.outputTokPerSec).toBe(100);
    const spikeSample = enrichGrokSpeed(
      makeGrokStatus(
        {
          session_id: 'grok-outlier',
          context_window: { session_input_tokens: 100_000, session_output_tokens: 5_200 },
        },
        NOW + 2_600,
      ),
      { cacheDir, now: NOW + 2_600 },
    );
    // Preserves 100 tok/s instead of spiking to 6666 tok/s
    expect(spikeSample.speed?.outputTokPerSec).toBe(100);

    // 5. Legacy corrupted cache file (v0.2.0 entry with 2582.26 tok/s) self-heals immediately
    const legacySessionId = 'grok-legacy-corrupt';
    const legacyHash = crypto
      .createHash('sha256')
      .update(legacySessionId)
      .digest('hex')
      .slice(0, 24);
    fs.writeFileSync(
      path.join(cacheDir, `grok-speed-${legacyHash}.json`),
      JSON.stringify({
        createdAt: NOW - 10_000,
        expiresAt: NOW + 590_000,
        value: {
          ts: NOW - 10_000,
          lastBurstTs: NOW - 20_000,
          outputTokens: 2_565,
          inputTokens: 369_678,
          lastOutputTokPerSec: 2582.26,
          lastInputTokPerSec: 451298.39,
          lastTotalTokPerSec: 453880.65,
          isEstimate: false,
        },
      }),
      'utf8',
    );
    const healedIdle = enrichGrokSpeed(
      makeGrokStatus(
        {
          session_id: legacySessionId,
          context_window: { session_input_tokens: 369_678, session_output_tokens: 2_565 },
        },
        NOW,
      ),
      { cacheDir, now: NOW },
    );
    expect(healedIdle.speed).toBeUndefined();
    const healedNext = enrichGrokSpeed(
      makeGrokStatus(
        {
          session_id: legacySessionId,
          context_window: { session_input_tokens: 380_000, session_output_tokens: 2_765 },
        },
        NOW + 2_000,
      ),
      { cacheDir, now: NOW + 2_000 },
    );
    // Clean 100 tok/s with ZERO EMA carryover from 2582.26
    expect(healedNext.speed?.outputTokPerSec).toBe(100);
  });
});

describe('Grok quota widget, preview fixture, and pipeline integration', () => {
  it('marks rate-limit-weekly as enriched on Grok and renders plan 28% (7d22h)', async () => {
    expect(rateLimitWeeklyWidget.compat.grok).toBe('enriched');

    const mockGrok = getMockStatusContext('grok', { terminalWidth: 120, colorLevel: 3, now: NOW });
    expect(mockGrok.quotas?.weekly).toEqual({
      label: 'plan',
      usedPercent: 28,
      remainingPercent: 72,
      resetsAt: NOW + (7 * 24 + 22) * 3_600_000,
    });

    const config = createDefaultConfig();
    config.lines = [
      [
        { id: '1', type: 'model', showReasoning: true },
        { id: '2', type: 'flex-separator' },
        { id: '3', type: 'rate-limit-weekly', showReset: true },
      ],
    ];
    const preview = await renderPreviewForHarness('grok', {
      config,
      terminalWidth: 120,
      now: NOW,
    });
    expect(preview.plain).toContain('plan 28% (7d22h)');
  });

  it('enriches Grok plan quota and session speed end-to-end inside runPipeline', async () => {
    const grokHomeDir = createTempDir('xsl-grok-pipe-');
    const cycleEndMs = NOW + (7 * 24 + 22) * 3_600_000;
    fs.writeFileSync(
      path.join(grokHomeDir, '.usage-cache.json'),
      JSON.stringify({
        fetched_at: NOW / 1000 - 20,
        attempted_at: NOW / 1000 - 20,
        used_pct: 14,
        cycle_end: new Date(cycleEndMs).toISOString(),
      }),
      'utf8',
    );

    const prevGrokHome = process.env.GROK_HOME;
    const prevNoNet = process.env.XSTATUSLINE_NO_NETWORK;
    process.env.GROK_HOME = grokHomeDir;
    process.env.XSTATUSLINE_NO_NETWORK = '1';
    const testSessionId = `grok-pipe-${process.pid}-${Date.now()}`;

    try {
      const config = createDefaultConfig();
      config.lines = [
        [
          { id: '1', type: 'model', showReasoning: true },
          { id: '2', type: 'context-length', showMax: true },
          { id: '3', type: 'token-speed', style: 'compact' },
          { id: '4', type: 'flex-separator' },
          { id: '5', type: 'rate-limit-weekly', showReset: true },
        ],
      ];

      const res = await runPipeline(
        {
          schema_version: 1,
          version: '2.0.7',
          cwd: grokHomeDir,
          session_id: testSessionId,
          trigger: 'state',
          model: { id: 'grok-4.7', display_name: 'Grok 4.7' },
          effort: { level: 'high' },
          turn: { started_at_ms: NOW - 4_000 },
          context_window: {
            context_window_size: 500_000,
            context_tokens: 18_600,
            session_input_tokens: 18_600,
            session_output_tokens: 0,
            session_usage: {
              input_tokens: 18_600,
              output_tokens: 320,
            },
          },
        },
        {
          config,
          cacheDir: grokHomeDir,
          terminalWidth: 120,
          colorLevel: 3,
          now: NOW,
        },
      );

      expect(res.status.quotas?.weekly?.label).toBe('plan');
      expect(res.status.quotas?.weekly?.usedPercent).toBe(14);
      expect(res.status.speed?.outputTokPerSec).toBe(80);
      expect(res.plain).toContain('plan 14% (7d22h)');
      expect(res.plain).toContain('80.0 t/s');
    } finally {
      if (prevGrokHome === undefined) {
        delete process.env.GROK_HOME;
      } else {
        process.env.GROK_HOME = prevGrokHome;
      }
      if (prevNoNet === undefined) {
        delete process.env.XSTATUSLINE_NO_NETWORK;
      } else {
        process.env.XSTATUSLINE_NO_NETWORK = prevNoNet;
      }
    }
  });

  it('deduplicates fresh refresh_interval CLI fetches, honors subprocess guard, and resets speed on clock skew/counter reset', async () => {
    const grokHomeDir = createTempDir('xsl-grok-edge-');
    // Fresh cache fetched 20s ago -> refresh_interval skips redundant multi-window refresh
    fs.writeFileSync(
      path.join(grokHomeDir, '.usage-cache.json'),
      JSON.stringify({
        fetched_at: NOW / 1000 - 20,
        attempted_at: NOW / 1000 - 20,
        used_pct: 55,
      }),
      'utf8',
    );
    const cliRunner = vi.fn<GrokCliRunner>();
    const dedupRes = await enrichGrokUsage(makeGrokStatus({ trigger: 'refresh_interval' }), {
      grokHomeDir,
      now: NOW,
      allowNetwork: true,
      cliRunner,
    });
    expect(cliRunner).not.toHaveBeenCalled();
    expect(dedupRes.quotas?.weekly?.usedPercent).toBe(55);

    // enrichGrokSpeed resets cleanly on negative dt (clock skew) and counter drop
    const speedCacheDir = createTempDir('xsl-grok-speed-skew-');
    enrichGrokSpeed(
      makeGrokStatus(
        {
          session_id: 'skew-sess',
          context_window: { session_input_tokens: 1000, session_output_tokens: 500 },
        },
        NOW,
      ),
      { cacheDir: speedCacheDir, now: NOW },
    );
    const measured = enrichGrokSpeed(
      makeGrokStatus(
        {
          session_id: 'skew-sess',
          context_window: { session_input_tokens: 1200, session_output_tokens: 700 },
        },
        NOW + 2_000,
      ),
      { cacheDir: speedCacheDir, now: NOW + 2_000 },
    );
    expect(measured.speed?.outputTokPerSec).toBe(100);

    // Negative dt resets baseline cleanly
    const afterBackwardsClock = enrichGrokSpeed(
      makeGrokStatus(
        {
          session_id: 'skew-sess',
          context_window: { session_input_tokens: 1300, session_output_tokens: 800 },
        },
        NOW - 5_000,
      ),
      { cacheDir: speedCacheDir, now: NOW - 5_000 },
    );
    expect(afterBackwardsClock.speed).toBeUndefined();
  });

  it('wires cache.plan into harness.planTier without overwriting existing planTier and handles $0/cap & uncapped on-demand', async () => {
    const grokHomeDir = createTempDir('xsl-grok-plan-od-');
    const cycleEndMs = NOW + 5 * 86_400_000;

    // 1. od_used === 0 with od_limit > 0 still populates on-demand bucket ($0/$cap) and wires planTier
    fs.writeFileSync(
      path.join(grokHomeDir, '.usage-cache.json'),
      JSON.stringify({
        fetched_at: NOW / 1000 - 10,
        attempted_at: NOW / 1000 - 10,
        used_pct: 5,
        plan: 'SuperGrok',
        cycle_end: new Date(cycleEndMs).toISOString(),
        od_used: 0,
        od_limit: 75,
      }),
      'utf8',
    );

    const enriched = await enrichGrokUsage(makeGrokStatus(), {
      grokHomeDir,
      now: NOW,
      allowNetwork: false,
    });
    expect(enriched.harness.planTier).toBe('SuperGrok');
    expect(enriched.quotas?.extra?.['on-demand']).toEqual({
      label: 'on-demand',
      usedPercent: 0,
      remainingPercent: 100,
      remainingAmount: 75,
      usedUsd: 0,
      limitUsd: 75,
      currency: 'USD',
      period: 'on-demand',
      resetsAt: cycleEndMs,
    });

    // 2. Does NOT overwrite existing harness.planTier
    const withExistingPlan = makeGrokStatus();
    withExistingPlan.harness.planTier = 'Enterprise';
    const preserved = await enrichGrokUsage(withExistingPlan, {
      grokHomeDir,
      now: NOW,
      allowNetwork: false,
    });
    expect(preserved.harness.planTier).toBe('Enterprise');

    // 3. Uncapped positive on-demand spend retains usedUsd/currency/period without limitUsd
    fs.writeFileSync(
      path.join(grokHomeDir, '.usage-cache.json'),
      JSON.stringify({
        fetched_at: NOW / 1000 - 10,
        attempted_at: NOW / 1000 - 10,
        od_used: 8.4,
        od_limit: 0,
      }),
      'utf8',
    );
    const uncapped = await enrichGrokUsage(makeGrokStatus(), {
      grokHomeDir,
      now: NOW,
      allowNetwork: false,
    });
    expect(uncapped.quotas?.extra?.['on-demand']).toEqual({
      label: 'on-demand',
      usedPercent: 0,
      usedUsd: 8.4,
      currency: 'USD',
      period: 'on-demand',
    });

    // 4. Both od_used === 0 and od_limit === 0 omits on-demand bucket
    fs.writeFileSync(
      path.join(grokHomeDir, '.usage-cache.json'),
      JSON.stringify({
        fetched_at: NOW / 1000 - 10,
        attempted_at: NOW / 1000 - 10,
        used_pct: 10,
        od_used: 0,
        od_limit: 0,
      }),
      'utf8',
    );
    const noPayg = await enrichGrokUsage(makeGrokStatus(), {
      grokHomeDir,
      now: NOW,
      allowNetwork: false,
    });
    expect(noPayg.quotas?.extra?.['on-demand']).toBeUndefined();
  });
});

describe('Grok turn count enricher (enrichGrokTurnCount)', () => {
  it('counts session turns from prompt_history.jsonl while skipping other sessions, bash, and slash commands', () => {
    const grokHomeDir = createTempDir('xsl-grok-turns-history-');
    const cacheDir = createTempDir('xsl-grok-turns-cache-');
    const workspaceDir = '/Users/dev/my-repo';
    const sessionDir = path.join(grokHomeDir, 'sessions', encodeURIComponent(workspaceDir));
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.writeFileSync(
      path.join(sessionDir, 'prompt_history.jsonl'),
      [
        JSON.stringify({ session_id: 'other-sess', prompt: 'ignore me', is_bash: false }),
        JSON.stringify({ session_id: 'grok-sess-1', prompt: 'first prompt', is_bash: false }),
        JSON.stringify({ session_id: 'grok-sess-1', prompt: '!ls', is_bash: true }),
        JSON.stringify({ session_id: 'grok-sess-1', prompt: '/clear', is_bash: false }),
        JSON.stringify({ session_id: 'grok-sess-1', prompt: 'second prompt', is_bash: false }),
      ].join('\n') + '\n',
      'utf8',
    );

    const status = makeGrokStatus({
      cwd: workspaceDir,
      session_id: 'grok-sess-1',
    });
    const enriched = enrichGrokTurnCount(status, { grokHomeDir, cacheDir, now: NOW });
    expect(enriched.session.turnCount).toBe(2);
  });

  it('tracks live turns via turn.started_at_ms and prompt_id without double-counting on refresh_interval replays', () => {
    const grokHomeDir = createTempDir('xsl-grok-turns-empty-');
    const cacheDir = createTempDir('xsl-grok-turns-live-');

    // Turn 1 starts
    const t1 = enrichGrokTurnCount(
      makeGrokStatus(
        { session_id: 'live-sess', prompt_id: 'p1', turn: { started_at_ms: NOW - 1000 } },
        NOW,
      ),
      { grokHomeDir, cacheDir, now: NOW },
    );
    expect(t1.session.turnCount).toBe(1);

    // refresh_interval replay of Turn 1 does not double-count
    const t1Replay = enrichGrokTurnCount(
      makeGrokStatus(
        {
          session_id: 'live-sess',
          trigger: 'refresh_interval',
          prompt_id: 'p1',
          turn: { started_at_ms: NOW - 1000 },
        },
        NOW + 3_000,
      ),
      { grokHomeDir, cacheDir, now: NOW + 3_000 },
    );
    expect(t1Replay.session.turnCount).toBe(1);

    // Idle between turns preserves count
    const idle = enrichGrokTurnCount(
      makeGrokStatus({ session_id: 'live-sess', trigger: 'state' }, NOW + 10_000),
      { grokHomeDir, cacheDir, now: NOW + 10_000 },
    );
    expect(idle.session.turnCount).toBe(1);

    // Turn 2 starts with new started_at_ms and prompt_id
    const t2 = enrichGrokTurnCount(
      makeGrokStatus(
        { session_id: 'live-sess', prompt_id: 'p2', turn: { started_at_ms: NOW + 15_000 } },
        NOW + 15_500,
      ),
      { grokHomeDir, cacheDir, now: NOW + 15_500 },
    );
    expect(t2.session.turnCount).toBe(2);
  });

  it('preserves existing session.turnCount and integrates with runPipeline for turn-count widget', async () => {
    const grokHomeDir = createTempDir('xsl-grok-turns-pipe-');
    const cacheDir = createTempDir('xsl-grok-turns-pipe-cache-');
    const workspaceDir = '/Users/dev/pipe-repo';
    const sessionDir = path.join(grokHomeDir, 'sessions', encodeURIComponent(workspaceDir));
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.writeFileSync(
      path.join(sessionDir, 'prompt_history.jsonl'),
      [
        JSON.stringify({ session_id: 'pipe-sess', prompt: 'turn 1', is_bash: false }),
        JSON.stringify({ session_id: 'pipe-sess', prompt: 'turn 2', is_bash: false }),
        JSON.stringify({ session_id: 'pipe-sess', prompt: 'turn 3', is_bash: false }),
      ].join('\n') + '\n',
      'utf8',
    );

    // Existing turnCount is never overwritten
    const prefilled = makeGrokStatus({ cwd: workspaceDir, session_id: 'pipe-sess' });
    prefilled.session.turnCount = 7;
    const kept = enrichGrokTurnCount(prefilled, { grokHomeDir, cacheDir, now: NOW });
    expect(kept.session.turnCount).toBe(7);

    // Pipeline renders turn-count widget for Grok without transcript_path
    const cfg = createDefaultConfig();
    cfg.lines = [[{ id: 'turns', type: 'turn-count' }]];
    const result = await runPipeline(
      JSON.stringify({
        schema_version: 1,
        version: '2.0.7',
        cwd: workspaceDir,
        session_id: 'pipe-sess',
        trigger: 'state',
        model: { id: 'grok-4.7', display_name: 'Grok 4.7' },
      }),
      {
        config: cfg,
        cacheDir,
        now: NOW,
        env: { ...process.env, GROK_HOME: grokHomeDir, XSTATUSLINE_NO_NETWORK: '1' },
      },
    );
    expect(result.status.session.turnCount).toBe(3);
    expect(result.plain).toContain('3 turns');
  });

  it('detects unified-mode on-disk compactions from grok-compactions, grok-session-tally, and legacy compaction_checkpoints', () => {
    const grokHomeDir = createTempDir('xsl-grok-compactions-disk-');
    const cacheDir = createTempDir('xsl-grok-compactions-cache-');
    const workspaceDir = '/Users/dev/grok-compact-repo';

    // 1. grok-compactions newline-delimited UUIDs wins over stale grok-session-tally (compactions: 0)
    const sess1Dir = path.join(grokHomeDir, 'agent-host', 'sessions', 'sess-uuid-lines');
    fs.mkdirSync(sess1Dir, { recursive: true });
    fs.writeFileSync(
      path.join(sess1Dir, 'grok-compactions'),
      '11111111-1111-7111-8111-111111111111\n\n22222222-2222-7222-8222-222222222222\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(sess1Dir, 'grok-session-tally'),
      JSON.stringify({ toolCalls: 42, compactions: 0 }),
      'utf8',
    );
    const r1 = enrichGrokTurnCount(
      makeGrokStatus({ cwd: workspaceDir, session_id: 'sess-uuid-lines' }),
      { grokHomeDir, cacheDir, now: NOW },
    );
    expect(r1.session.compactionCount).toBe(2);

    // 2. grok-session-tally wins when higher than grok-compactions (or grok-compactions absent)
    const sess2Dir = path.join(grokHomeDir, 'agent-host', 'sessions', 'sess-tally');
    fs.mkdirSync(sess2Dir, { recursive: true });
    fs.writeFileSync(
      path.join(sess2Dir, 'grok-session-tally'),
      JSON.stringify({ toolCalls: 19, compactions: 3 }),
      'utf8',
    );
    const r2 = enrichGrokTurnCount(
      makeGrokStatus({ cwd: workspaceDir, session_id: 'sess-tally' }),
      { grokHomeDir, cacheDir, now: NOW },
    );
    expect(r2.session.compactionCount).toBe(3);

    // 3. Legacy ~/.grok/sessions/<encoded-cwd>/<sessionId>/compaction_checkpoints/
    const legacyDir = path.join(
      grokHomeDir,
      'sessions',
      encodeURIComponent(workspaceDir),
      'sess-legacy',
      'compaction_checkpoints',
    );
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(path.join(legacyDir, 'ckpt-1.json'), '{}', 'utf8');
    fs.writeFileSync(path.join(legacyDir, 'ckpt-2.json'), '{}', 'utf8');
    fs.writeFileSync(path.join(legacyDir, '.DS_Store'), '', 'utf8');
    fs.writeFileSync(path.join(legacyDir, 'partial.tmp'), '', 'utf8');
    const r3 = enrichGrokTurnCount(
      makeGrokStatus({ cwd: workspaceDir, session_id: 'sess-legacy' }),
      { grokHomeDir, cacheDir, now: NOW },
    );
    expect(r3.session.compactionCount).toBe(2);

    // 4. Path-traversal session ID is safely ignored
    const unsafe = enrichGrokTurnCount(
      makeGrokStatus({ cwd: workspaceDir, session_id: '../sess-tally' }),
      { grokHomeDir, cacheDir, now: NOW },
    );
    expect(unsafe.session.compactionCount).toBeUndefined();
  });

  it('tracks heuristic >40% context-drop compactions with glitch protection, avoids double-counting with disk logs, and preserves v1 turn cache', () => {
    const grokHomeDir = createTempDir('xsl-grok-compactions-heur-');
    const cacheDir = createTempDir('xsl-grok-compactions-heur-cache-');

    // Seed an existing v1 grok-turns entry (without compaction fields) to verify in-place upgrade
    writeCache(
      GROK_TURNS_CACHE_NAMESPACE,
      'heur-sess',
      { v: 1, turnCount: 4, lastTurnStartedAtMs: NOW - 5_000, lastPromptId: 'p4' },
      GROK_TURNS_CACHE_TTL_MS,
      { cacheDir, now: NOW },
    );

    // Poll 1: baseline 100k context tokens -> preserves turnCount: 4, no compaction yet
    const p1 = enrichGrokTurnCount(
      makeGrokStatus({
        session_id: 'heur-sess',
        context_window: { context_window_size: 500_000, context_tokens: 100_000 },
      }),
      { grokHomeDir, cacheDir, now: NOW },
    );
    expect(p1.session.turnCount).toBe(4);
    expect(p1.session.compactionCount).toBeUndefined();

    // Poll 2: tiny <1% glitch (500 tokens) -> ignored, does not clobber 100k baseline
    const p2 = enrichGrokTurnCount(
      makeGrokStatus({
        session_id: 'heur-sess',
        context_window: { context_window_size: 500_000, context_tokens: 500 },
      }),
      { grokHomeDir, cacheDir, now: NOW + 1_000 },
    );
    expect(p2.session.compactionCount).toBeUndefined();

    // Poll 3: zero context_tokens -> ignored, does not clobber 100k baseline
    const p3 = enrichGrokTurnCount(
      makeGrokStatus({
        session_id: 'heur-sess',
        context_window: { context_window_size: 500_000, context_tokens: 0 },
      }),
      { grokHomeDir, cacheDir, now: NOW + 2_000 },
    );
    expect(p3.session.compactionCount).toBeUndefined();

    // Poll 4: exact 40% drop (100k -> 60k) is NOT >40%, updates baseline to 60k
    const p4 = enrichGrokTurnCount(
      makeGrokStatus({
        session_id: 'heur-sess',
        context_window: { context_window_size: 500_000, context_tokens: 60_000 },
      }),
      { grokHomeDir, cacheDir, now: NOW + 3_000 },
    );
    expect(p4.session.compactionCount).toBeUndefined();

    // Poll 5: >40% drop (60k -> 20k) -> detects compaction #1
    const p5 = enrichGrokTurnCount(
      makeGrokStatus({
        session_id: 'heur-sess',
        context_window: { context_window_size: 500_000, context_tokens: 20_000 },
      }),
      { grokHomeDir, cacheDir, now: NOW + 4_000 },
    );
    expect(p5.session.compactionCount).toBe(1);

    // Poll 6: refresh_interval replay at 20k -> stays 1 (no double-count)
    const p6 = enrichGrokTurnCount(
      makeGrokStatus({
        session_id: 'heur-sess',
        trigger: 'refresh_interval',
        context_window: { context_window_size: 500_000, context_tokens: 20_000 },
      }),
      { grokHomeDir, cacheDir, now: NOW + 5_000 },
    );
    expect(p6.session.compactionCount).toBe(1);

    // Poll 7: disk grok-compactions also records that same 1 compaction -> Math.max(1, 1) = 1
    const diskDir = path.join(grokHomeDir, 'agent-host', 'sessions', 'heur-sess');
    fs.mkdirSync(diskDir, { recursive: true });
    fs.writeFileSync(
      path.join(diskDir, 'grok-compactions'),
      'aaaaaaaa-aaaa-7aaa-8aaa-aaaaaaaaaaaa\n',
      'utf8',
    );
    const p7 = enrichGrokTurnCount(
      makeGrokStatus({
        session_id: 'heur-sess',
        context_window: { context_window_size: 500_000, context_tokens: 90_000 },
      }),
      { grokHomeDir, cacheDir, now: NOW + 6_000 },
    );
    expect(p7.session.compactionCount).toBe(1);

    // Poll 8: second >40% drop (90k -> 25k) even before disk catches up -> Math.max(1, 2) = 2
    const p8 = enrichGrokTurnCount(
      makeGrokStatus({
        session_id: 'heur-sess',
        context_window: { context_window_size: 500_000, context_tokens: 25_000 },
      }),
      { grokHomeDir, cacheDir, now: NOW + 7_000 },
    );
    expect(p8.session.compactionCount).toBe(2);

    // Sub-1000 baseline drop (800 -> 200) never triggers compaction
    enrichGrokTurnCount(
      makeGrokStatus({
        session_id: 'small-sess',
        context_window: { context_window_size: 500_000, context_tokens: 800 },
      }),
      { grokHomeDir, cacheDir, now: NOW },
    );
    const smallDrop = enrichGrokTurnCount(
      makeGrokStatus({
        session_id: 'small-sess',
        context_window: { context_window_size: 500_000, context_tokens: 200 },
      }),
      { grokHomeDir, cacheDir, now: NOW + 1_000 },
    );
    expect(smallDrop.session.compactionCount).toBeUndefined();

    // 900k-2M context window: 900k -> 500 is ignored as a tiny glitch (< 2k cap),
    // while genuine post-compaction 900k -> 6k (< 1% ratio but >= 2k cap) counts as 1 compaction
    enrichGrokTurnCount(
      makeGrokStatus({
        session_id: 'large-ctx-sess',
        context_window: { context_window_size: 2_000_000, context_tokens: 900_000 },
      }),
      { grokHomeDir, cacheDir, now: NOW },
    );
    const largeGlitch = enrichGrokTurnCount(
      makeGrokStatus({
        session_id: 'large-ctx-sess',
        context_window: { context_window_size: 2_000_000, context_tokens: 500 },
      }),
      { grokHomeDir, cacheDir, now: NOW + 1_000 },
    );
    expect(largeGlitch.session.compactionCount).toBeUndefined();
    const largeCompact = enrichGrokTurnCount(
      makeGrokStatus({
        session_id: 'large-ctx-sess',
        context_window: { context_window_size: 2_000_000, context_tokens: 6_000 },
      }),
      { grokHomeDir, cacheDir, now: NOW + 2_000 },
    );
    expect(largeCompact.session.compactionCount).toBe(1);

    // Preserves pre-populated turnCount while still enriching compactionCount, and vice versa
    const prefilledTurns = makeGrokStatus({ session_id: 'heur-sess' });
    prefilledTurns.session.turnCount = 12;
    const enrichedCompOnly = enrichGrokTurnCount(prefilledTurns, {
      grokHomeDir,
      cacheDir,
      now: NOW + 8_000,
    });
    expect(enrichedCompOnly.session.turnCount).toBe(12);
    expect(enrichedCompOnly.session.compactionCount).toBe(2);

    const prefilledComp = makeGrokStatus({ session_id: 'heur-sess' });
    prefilledComp.session.compactionCount = 9;
    const enrichedTurnsOnly = enrichGrokTurnCount(prefilledComp, {
      grokHomeDir,
      cacheDir,
      now: NOW + 9_000,
    });
    expect(enrichedTurnsOnly.session.turnCount).toBe(4);
    expect(enrichedTurnsOnly.session.compactionCount).toBe(9);
  });

  it('wires Grok compactions into runPipeline for both turn-count and standalone compaction-count widgets', async () => {
    const grokHomeDir = createTempDir('xsl-grok-comp-pipe-');
    const cacheDir = createTempDir('xsl-grok-comp-pipe-cache-');
    const workspaceDir = '/Users/dev/grok-comp-pipe';
    const sessionId = 'pipe-comp-sess';

    // Write 3 prompts + 2 on-disk compactions (no transcript_path)
    const promptDir = path.join(grokHomeDir, 'sessions', encodeURIComponent(workspaceDir));
    fs.mkdirSync(promptDir, { recursive: true });
    fs.writeFileSync(
      path.join(promptDir, 'prompt_history.jsonl'),
      [
        JSON.stringify({ session_id: sessionId, prompt: 't1', is_bash: false }),
        JSON.stringify({ session_id: sessionId, prompt: 't2', is_bash: false }),
        JSON.stringify({ session_id: sessionId, prompt: 't3', is_bash: false }),
      ].join('\n') + '\n',
      'utf8',
    );
    const agentHostDir = path.join(grokHomeDir, 'agent-host', 'sessions', sessionId);
    fs.mkdirSync(agentHostDir, { recursive: true });
    fs.writeFileSync(
      path.join(agentHostDir, 'grok-compactions'),
      '00000001-0000-7000-8000-000000000001\n00000002-0000-7000-8000-000000000002\n',
      'utf8',
    );

    const payload = JSON.stringify({
      schema_version: 1,
      version: '2.0.21',
      cwd: workspaceDir,
      session_id: sessionId,
      trigger: 'state',
      model: { id: 'grok-4.7', display_name: 'Grok 4.7' },
      context_window: { context_window_size: 500_000, context_tokens: 45_000 },
    });
    const env = { ...process.env, GROK_HOME: grokHomeDir, XSTATUSLINE_NO_NETWORK: '1' };

    // 1. turn-count renders turns + compactions ("3t · 2c")
    const turnCfg = createDefaultConfig();
    turnCfg.lines = [[{ id: 'turns', type: 'turn-count' }]];
    const turnRes = await runPipeline(payload, { config: turnCfg, cacheDir, now: NOW, env });
    expect(turnRes.status.session.turnCount).toBe(3);
    expect(turnRes.status.session.compactionCount).toBe(2);
    expect(turnRes.plain).toContain('3t · 2c');

    // 2. compaction-count ALONE invokes Grok compaction enrichment without needing turn-count
    const compOnlyCfg = createDefaultConfig();
    compOnlyCfg.lines = [[{ id: 'cc', type: 'compaction-count' }]];
    const compRes = await runPipeline(payload, {
      config: compOnlyCfg,
      cacheDir: createTempDir('xsl-grok-comp-only-cache-'),
      now: NOW,
      env,
    });
    expect(compRes.status.session.turnCount).toBeUndefined();
    expect(compRes.status.session.compactionCount).toBe(2);
    expect(compRes.plain).toContain('2 compacts');

    // 3. Zero-turn session with compactions on disk still renders "0t · 1c" in turn-count
    const zeroTurnSessDir = path.join(grokHomeDir, 'agent-host', 'sessions', 'zero-turn-comp');
    fs.mkdirSync(zeroTurnSessDir, { recursive: true });
    fs.writeFileSync(
      path.join(zeroTurnSessDir, 'grok-compactions'),
      '00000003-0000-7000-8000-000000000003\n',
      'utf8',
    );
    const zeroTurnRes = await runPipeline(
      JSON.stringify({
        schema_version: 1,
        version: '2.0.21',
        cwd: workspaceDir,
        session_id: 'zero-turn-comp',
        trigger: 'state',
        model: { id: 'grok-4.7', display_name: 'Grok 4.7' },
      }),
      {
        config: turnCfg,
        cacheDir: createTempDir('xsl-grok-zero-turn-cache-'),
        now: NOW,
        env,
      },
    );
    expect(zeroTurnRes.status.session.compactionCount).toBe(1);
    expect(zeroTurnRes.plain).toContain('0t · 1c');
  });
});
