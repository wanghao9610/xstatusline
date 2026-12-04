import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getMockStatusContext } from '../src/adapters/fixtures.js';
import { parseGrokPayload } from '../src/adapters/grok.js';
import { createDefaultConfig } from '../src/config/defaults.js';
import { resolveConfigForHarness } from '../src/config/store.js';
import { renderPreviewForHarness, runPipeline } from '../src/core/pipeline.js';
import type { WidgetContext } from '../src/core/types.js';
import {
  GROK_BILLING_URL,
  GROK_ERROR_RETRY_BACKOFF_S,
  GROK_LEGACY_SCOPE,
  GROK_OIDC_SCOPE,
  enrichGrokSpeed,
  enrichGrokUsage,
  isGrokTokenFresh,
  parseGrokCliUsageResponse,
  resolveProxyUrlForTarget,
  type GrokCliRunner,
  type GrokFetchFn,
  type GrokUsageCachePayload,
} from '../src/enrichers/grok-usage.js';
import { getIconSet, getTheme } from '../src/render/themes.js';
import { rateLimit5hWidget, rateLimitWeeklyWidget } from '../src/widgets/quota.js';

const NOW = 1_796_200_000_000;
const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeFakeJwt(expSec: number): string {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ sub: 'test-user', exp: expSec })).toString(
    'base64url',
  );
  return `${header}.${payload}.fake-signature`;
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

  it('refreshes inline via mocked fetch on trigger === refresh_interval, writes atomic cache, and never blocks stale state renders', async () => {
    const grokHomeDir = createTempDir('xsl-grok-fetch-');
    const freshToken = makeFakeJwt(Math.floor((NOW + 3600_000) / 1000));
    fs.writeFileSync(
      path.join(grokHomeDir, 'auth.json'),
      JSON.stringify({
        [GROK_OIDC_SCOPE]: { key: freshToken },
      }),
      'utf8',
    );

    const cycleEndIso = new Date(NOW + (7 * 24 + 22) * 3_600_000).toISOString();
    const fetchMock = vi.fn<GrokFetchFn>().mockResolvedValue(
      new Response(
        JSON.stringify({
          config: {
            creditUsagePercent: 28,
            currentPeriod: { end: cycleEndIso },
            onDemandUsed: { val: 0 },
            onDemandCap: { val: 100 },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const status = makeGrokStatus({ trigger: 'refresh_interval' });
    const enriched = await enrichGrokUsage(status, {
      grokHomeDir,
      now: NOW,
      allowNetwork: true,
      fetchImpl: fetchMock,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(GROK_BILLING_URL);
    const headers = fetchMock.mock.calls[0]?.[1]?.headers as Record<string, string>;
    expect(headers.Authorization).toBe(`Bearer ${freshToken}`);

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

    // Subsequent trigger === 'state' with stale cache (> 300s) MUST NOT block or call fetch
    fetchMock.mockClear();
    const staleNow = NOW + 600_000; // +10 min
    const staleState = await enrichGrokUsage(makeGrokStatus({ trigger: 'state' }, staleNow), {
      grokHomeDir,
      now: staleNow,
      allowNetwork: true,
      fetchImpl: fetchMock,
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(staleState.quotas?.weekly?.usedPercent).toBe(28);

    // XSTATUSLINE_NO_NETWORK=1 disables network even on refresh_interval
    const noNetRes = await enrichGrokUsage(makeGrokStatus({ trigger: 'refresh_interval' }), {
      grokHomeDir,
      now: staleNow,
      env: { XSTATUSLINE_NO_NETWORK: '1' },
      fetchImpl: fetchMock,
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(noNetRes.quotas?.weekly?.usedPercent).toBe(28);
  });

  it('skips expired JWT tokens and preserves last good cache without leaking bearer token on fetch error', async () => {
    const grokHomeDir = createTempDir('xsl-grok-err-');
    const expiredToken = makeFakeJwt(Math.floor((NOW - 60_000) / 1000));
    expect(isGrokTokenFresh(expiredToken, NOW)).toBe(false);

    fs.writeFileSync(
      path.join(grokHomeDir, 'auth.json'),
      JSON.stringify({ [GROK_LEGACY_SCOPE]: { key: expiredToken } }),
      'utf8',
    );
    const fetchMock = vi.fn<GrokFetchFn>();

    await enrichGrokUsage(makeGrokStatus({ trigger: 'refresh_interval' }), {
      grokHomeDir,
      now: NOW,
      allowNetwork: true,
      fetchImpl: fetchMock,
    });
    expect(fetchMock).not.toHaveBeenCalled();

    // Seed existing good cache + fresh token, then fail fetch with secret-bearing error message
    const freshToken = makeFakeJwt(Math.floor((NOW + 3600_000) / 1000));
    const cycleEndIso = new Date(NOW + 5 * 86_400_000).toISOString();
    fs.writeFileSync(
      path.join(grokHomeDir, 'auth.json'),
      JSON.stringify({ custom_scope: { key: freshToken } }),
      'utf8',
    );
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

    const failingFetch = vi
      .fn<GrokFetchFn>()
      .mockRejectedValue(new TypeError(`network failed with ${freshToken}`));

    const res = await enrichGrokUsage(makeGrokStatus({ trigger: 'refresh_interval' }), {
      grokHomeDir,
      now: NOW,
      allowNetwork: true,
      fetchImpl: failingFetch,
    });

    expect(failingFetch).toHaveBeenCalledTimes(1);
    // Preserves last good quota numbers
    expect(res.quotas?.weekly?.usedPercent).toBe(41);

    const rawCacheText = fs.readFileSync(path.join(grokHomeDir, '.usage-cache.json'), 'utf8');
    expect(rawCacheText).not.toContain(freshToken);
    const saved = JSON.parse(rawCacheText) as GrokUsageCachePayload;
    expect(saved.used_pct).toBe(41);
    expect(saved.error).toBe('TypeError');
    expect(saved.attempted_at).toBeCloseTo(NOW / 1000, 3);

    // HTTP 500 error also preserves last good numbers and records safe status code
    const http500Fetch = vi
      .fn<GrokFetchFn>()
      .mockResolvedValue(new Response(`upstream error ${freshToken}`, { status: 500 }));
    const res500 = await enrichGrokUsage(makeGrokStatus({ trigger: 'refresh_interval' }), {
      grokHomeDir,
      now: NOW + 1_000,
      allowNetwork: true,
      fetchImpl: http500Fetch,
    });
    expect(res500.quotas?.weekly?.usedPercent).toBe(41);
    const saved500Text = fs.readFileSync(path.join(grokHomeDir, '.usage-cache.json'), 'utf8');
    expect(saved500Text).not.toContain(freshToken);
    expect((JSON.parse(saved500Text) as GrokUsageCachePayload).error).toBe('HTTP_500');
  });

  it('fetches inline once when cache is completely missing on trigger === state', async () => {
    const grokHomeDir = createTempDir('xsl-grok-first-paint-');
    const freshToken = makeFakeJwt(Math.floor((NOW + 3600_000) / 1000));
    fs.writeFileSync(
      path.join(grokHomeDir, 'auth.json'),
      JSON.stringify({ [GROK_OIDC_SCOPE]: { key: freshToken } }),
      'utf8',
    );

    const cycleEndIso = new Date(NOW + 10 * 86_400_000).toISOString();
    const fetchMock = vi.fn<GrokFetchFn>().mockResolvedValue(
      new Response(
        JSON.stringify({
          creditUsagePercent: 19,
          billingPeriodEnd: cycleEndIso,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const first = await enrichGrokUsage(makeGrokStatus({ trigger: 'state' }), {
      grokHomeDir,
      now: NOW,
      allowNetwork: true,
      fetchImpl: fetchMock,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(first.quotas?.weekly?.usedPercent).toBe(19);

    // Second state render immediately hits local cache without another fetch
    fetchMock.mockClear();
    const second = await enrichGrokUsage(makeGrokStatus({ trigger: 'state' }, NOW + 5_000), {
      grokHomeDir,
      now: NOW + 5_000,
      allowNetwork: true,
      fetchImpl: fetchMock,
    });
    expect(fetchMock).not.toHaveBeenCalled();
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
  });

  it('falls back to HTTP billing API when `grok usage --json` exits non-zero (shell route)', async () => {
    const grokHomeDir = createTempDir('xsl-grok-fallback-');
    const freshToken = makeFakeJwt(Math.floor((NOW + 3600_000) / 1000));
    fs.writeFileSync(
      path.join(grokHomeDir, 'auth.json'),
      JSON.stringify({ [GROK_OIDC_SCOPE]: { key: freshToken } }),
      'utf8',
    );

    const cliRunner = vi.fn<GrokCliRunner>().mockResolvedValue({
      exitCode: 1,
      stdout: '',
      stderr: "Error: `grok usage` can't show your plan's usage here yet.",
    });
    const cycleEndIso = new Date(NOW + 4 * 86_400_000).toISOString();
    const fetchMock = vi.fn<GrokFetchFn>().mockResolvedValue(
      new Response(
        JSON.stringify({
          config: { creditUsagePercent: 33, currentPeriod: { end: cycleEndIso } },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const enriched = await enrichGrokUsage(makeGrokStatus({ trigger: 'refresh_interval' }), {
      grokHomeDir,
      now: NOW,
      allowNetwork: true,
      cliRunner,
      fetchImpl: fetchMock,
    });

    expect(cliRunner).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(enriched.quotas?.weekly?.usedPercent).toBe(33);
  });

  it('retries error-only cache on trigger === state only after backoff expires and always on refresh_interval', async () => {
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

    // Within backoff window on state trigger -> fast path, does NOT retry
    const suppressed = await enrichGrokUsage(makeGrokStatus({ trigger: 'state' }), {
      grokHomeDir,
      now: NOW,
      allowNetwork: true,
      cliRunner,
    });
    expect(cliRunner).not.toHaveBeenCalled();
    expect(suppressed.quotas).toBeUndefined();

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

  it('resolves env proxies, NO_PROXY exclusions, macOS scutil --proxy, and fetches via HTTP proxy', async () => {
    expect(
      resolveProxyUrlForTarget(GROK_BILLING_URL, {
        HTTPS_PROXY: 'http://127.0.0.1:7890',
        NO_PROXY: 'localhost,127.0.0.1',
      }),
    ).toBe('http://127.0.0.1:7890/');

    expect(
      resolveProxyUrlForTarget(GROK_BILLING_URL, {
        HTTPS_PROXY: 'http://127.0.0.1:7890',
        NO_PROXY: '.grok.com',
      }),
    ).toBeNull();

    const scutilSample = `
<dictionary> {
  ExceptionsList : <array> {
    0 : localhost
    1 : *.local
  }
  HTTPSEnable : 1
  HTTPSPort : 7890
  HTTPSProxy : 127.0.0.1
}
`;
    expect(resolveProxyUrlForTarget(GROK_BILLING_URL, {}, scutilSample)).toBe(
      'http://127.0.0.1:7890/',
    );
    expect(resolveProxyUrlForTarget('https://dev.local/api', {}, scutilSample)).toBeNull();

    // Live loopback HTTP proxy test (zero external network access)
    const grokHomeDir = createTempDir('xsl-grok-proxy-');
    const freshToken = makeFakeJwt(Math.floor((NOW + 3600_000) / 1000));
    fs.writeFileSync(
      path.join(grokHomeDir, 'auth.json'),
      JSON.stringify({ [GROK_OIDC_SCOPE]: { key: freshToken } }),
      'utf8',
    );

    const cycleEndIso = new Date(NOW + 3 * 86_400_000).toISOString();
    let seenUrl = '';
    let seenAuth = '';
    const proxyServer = http.createServer((req, res) => {
      seenUrl = req.url ?? '';
      seenAuth = String(req.headers.authorization ?? '');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          config: { creditUsagePercent: 47, currentPeriod: { end: cycleEndIso } },
        }),
      );
    });

    await new Promise<void>((resolve) => proxyServer.listen(0, '127.0.0.1', resolve));
    try {
      const addr = proxyServer.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      const enriched = await enrichGrokUsage(makeGrokStatus({ trigger: 'refresh_interval' }), {
        grokHomeDir,
        now: NOW,
        allowNetwork: true,
        allowCli: false,
        env: {
          HTTP_PROXY: `http://127.0.0.1:${port}`,
          GROK_CLI_CHAT_PROXY_BASE_URL: 'http://127.0.0.1:18080/v1',
        },
      });
      expect(seenUrl).toBe('http://127.0.0.1:18080/v1/billing?format=credits');
      expect(seenAuth).toBe(`Bearer ${freshToken}`);
      expect(enriched.quotas?.weekly?.usedPercent).toBe(47);
    } finally {
      await new Promise<void>((resolve) => proxyServer.close(() => resolve()));
    }
  });
});

describe('Grok session speed delta enricher (enrichGrokSpeed)', () => {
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

  it('deduplicates fresh refresh_interval fetches, honors subprocess guard, resets speed on clock skew/counter reset, and tunnels via SOCKS5 & 204 safely', async () => {
    const grokHomeDir = createTempDir('xsl-grok-edge-');
    const freshToken = makeFakeJwt(Math.floor((NOW + 3600_000) / 1000));
    fs.writeFileSync(
      path.join(grokHomeDir, 'auth.json'),
      JSON.stringify({ [GROK_OIDC_SCOPE]: { key: freshToken } }),
      'utf8',
    );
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
    const fetchMock = vi.fn<GrokFetchFn>();
    const dedupRes = await enrichGrokUsage(makeGrokStatus({ trigger: 'refresh_interval' }), {
      grokHomeDir,
      now: NOW,
      allowNetwork: true,
      fetchImpl: fetchMock,
    });
    expect(fetchMock).not.toHaveBeenCalled();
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

    // Live loopback SOCKS5 proxy (with user/pass auth) forwarding plain HTTP target
    const cycleEndIso = new Date(NOW + 2 * 86_400_000).toISOString();
    const targetServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          config: { creditUsagePercent: 64, currentPeriod: { end: cycleEndIso } },
        }),
      );
    });
    await new Promise<void>((resolve) => targetServer.listen(0, '127.0.0.1', resolve));
    const targetPort = (targetServer.address() as net.AddressInfo).port;

    let sawSocksAuth = false;
    const socksServer = net.createServer((client) => {
      let step = 0;
      let buf = Buffer.alloc(0);
      client.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        if (step === 0 && buf.length >= 4) {
          // Require username/password auth (method 0x02)
          buf = buf.subarray(4);
          step = 1;
          client.write(Buffer.from([0x05, 0x02]));
        }
        if (step === 1 && buf.length >= 2) {
          const ulen = buf[1]!;
          if (buf.length >= 3 + ulen) {
            const plen = buf[2 + ulen]!;
            if (buf.length >= 3 + ulen + plen) {
              const user = buf.subarray(2, 2 + ulen).toString('utf8');
              const pass = buf.subarray(3 + ulen, 3 + ulen + plen).toString('utf8');
              sawSocksAuth = user === 'alice' && pass === 'secret';
              buf = buf.subarray(3 + ulen + plen);
              step = 2;
              client.write(Buffer.from([0x01, sawSocksAuth ? 0x00 : 0x01]));
            }
          }
        }
        if (step === 2 && buf.length >= 7) {
          const hostLen = buf[4]!;
          if (buf.length >= 7 + hostLen) {
            const destPort = buf.readUInt16BE(5 + hostLen);
            const upstream = net.connect({ host: '127.0.0.1', port: destPort }, () => {
              // Reply success with IPv4 127.0.0.1:0
              client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
              const leftover = buf.subarray(7 + hostLen);
              if (leftover.length > 0) upstream.write(leftover);
              client.pipe(upstream);
              upstream.pipe(client);
            });
            step = 3;
          }
        }
      });
    });
    await new Promise<void>((resolve) => socksServer.listen(0, '127.0.0.1', resolve));
    const socksPort = (socksServer.address() as net.AddressInfo).port;

    // Remove cache so inline fetch runs via SOCKS5
    fs.unlinkSync(path.join(grokHomeDir, '.usage-cache.json'));
    try {
      const socksRes = await enrichGrokUsage(makeGrokStatus({ trigger: 'refresh_interval' }), {
        grokHomeDir,
        now: NOW,
        allowNetwork: true,
        allowCli: false,
        env: {
          ALL_PROXY: `socks5h://alice:secret@127.0.0.1:${socksPort}`,
          GROK_CLI_CHAT_PROXY_BASE_URL: `http://127.0.0.1:${targetPort}/v1`,
        },
      });
      expect(sawSocksAuth).toBe(true);
      expect(socksRes.quotas?.weekly?.usedPercent).toBe(64);
    } finally {
      await new Promise<void>((resolve) => socksServer.close(() => resolve()));
      await new Promise<void>((resolve) => targetServer.close(() => resolve()));
    }
  });

  it('rejects non-loopback http:// billing override and oversized >1 MiB fetch responses', async () => {
    const grokHomeDir = createTempDir('xsl-grok-sec-');
    const freshToken = makeFakeJwt(Math.floor((NOW + 3600_000) / 1000));
    fs.writeFileSync(
      path.join(grokHomeDir, 'auth.json'),
      JSON.stringify({ [GROK_OIDC_SCOPE]: { key: freshToken } }),
      'utf8',
    );

    // 1. Non-loopback plain http:// override is ignored (falls back to GROK_BILLING_URL)
    const seenUrls: string[] = [];
    const okFetch = vi.fn<GrokFetchFn>().mockImplementation(async (input) => {
      seenUrls.push(input);
      return new Response(JSON.stringify({ creditUsagePercent: 12 }), { status: 200 });
    });

    await enrichGrokUsage(makeGrokStatus({ trigger: 'refresh_interval' }), {
      grokHomeDir,
      now: NOW,
      allowNetwork: true,
      allowCli: false,
      env: { GROK_CLI_CHAT_PROXY_BASE_URL: 'http://evil.example.com/v1' },
      fetchImpl: okFetch,
    });
    expect(seenUrls).toEqual([GROK_BILLING_URL]);

    // 2. Oversized >1 MiB JSON response is rejected safely while preserving last-good cache
    const hugeBody = `{"pad":"${'x'.repeat(1_100_000)}"}`;
    const hugeFetch = vi.fn<GrokFetchFn>().mockResolvedValue(
      new Response(hugeBody, {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const afterHuge = await enrichGrokUsage(makeGrokStatus({ trigger: 'refresh_interval' }), {
      grokHomeDir,
      now: NOW + 400_000,
      allowNetwork: true,
      allowCli: false,
      fetchImpl: hugeFetch,
    });
    // Preserves previously cached 12% instead of crashing or consuming unbounded JSON
    expect(afterHuge.quotas?.weekly?.usedPercent).toBe(12);
    const saved = JSON.parse(
      fs.readFileSync(path.join(grokHomeDir, '.usage-cache.json'), 'utf8'),
    ) as GrokUsageCachePayload;
    expect(saved.error).toBe('Error');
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
