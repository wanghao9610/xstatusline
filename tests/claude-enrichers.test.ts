import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseClaudePayload } from '../src/adapters/claude.js';
import { getMockStatusContext } from '../src/adapters/fixtures.js';
import { hashCacheKey } from '../src/enrichers/cache.js';
import {
  CLAUDE_SKILLS_MAX_RECENT,
  enrichClaudeSkills,
  getClaudeSkillsFilePath,
  isDispatchableClaudeHookPayload,
  isSafeSessionId,
  recordClaudeHookEvent,
} from '../src/enrichers/claude-hooks.js';
import {
  enrichClaudeSettings,
  getClaudeConfigDir,
  readClaudeLayeredSettings,
  readClaudeLocalAccountEmail,
  resolveClaudeUsableContextRatio,
} from '../src/enrichers/claude-settings.js';
import {
  CLAUDE_STATUS_CACHE_TTL_MS,
  CLAUDE_STATUS_INCIDENTS_URL,
  CLAUDE_STATUS_STALE_TTL_MS,
  CLAUDE_STATUS_SUMMARY_URL,
  computeClaudeStatusHistory,
  enrichClaudeStatus,
} from '../src/enrichers/claude-status.js';
import {
  CLAUDE_KEYCHAIN_BASE_SERVICE,
  CLAUDE_USAGE_API_URL,
  CLAUDE_USAGE_CACHE_TTL_MS,
  CLAUDE_USAGE_NO_CRED_BACKOFF_MS,
  computeExtraUsageDailyBudget,
  computeLoginFingerprint,
  countRemainingUtcDaysInMonth,
  countRemainingUtcWeekdaysInMonth,
  enrichClaudeUsage,
  getClaudeKeychainServiceName,
  lookupClaudeCredentials,
  parseClaudeUsageApiResponse,
  parseRetryAfterMs,
  pruneExpiredUsageWindows,
  updateDailyExtraUsageBaseline,
} from '../src/enrichers/claude-usage.js';
import {
  FIVE_HOUR_WINDOW_MS,
  SEVEN_DAY_WINDOW_MS,
  computeWeeklyLimitEtaMs,
  getUsageHistoryFilePath,
  recordAndForecastFiveHourBlock,
} from '../src/enrichers/usage-history.js';

const BASE_NOW = Date.UTC(2026, 11, 3, 12, 0, 0); // 2026-12-03T12:00:00Z (Thursday)
const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeJson(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data), 'utf8');
}

function makeClaudeStatus(overrides: Record<string, unknown> = {}, now: number = BASE_NOW) {
  return parseClaudePayload(
    {
      session_id: 'cc-test-session-01',
      cwd: '/tmp/workspace',
      workspace: {
        current_dir: '/tmp/workspace',
        project_dir: '/tmp/workspace',
      },
      model: { id: 'claude-opus-4-6', display_name: 'Claude Opus 4.6' },
      context_window: {
        context_window_size: 200_000,
        used_percentage: 40,
        current_usage: {
          input_tokens: 80_000,
        },
      },
      ...overrides,
    },
    { terminalWidth: 120, colorLevel: 3, now, env: {} },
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

// ============================================================================
// 1. claude-settings.ts
// ============================================================================
describe('claude-settings enricher', () => {
  it('resolves getClaudeConfigDir honoring CLAUDE_CONFIG_DIR (~ expansion) and isolated homeDir', () => {
    const fakeHome = createTempDir('xsl-home-');

    expect(getClaudeConfigDir({}, fakeHome)).toBe(path.join(fakeHome, '.claude'));
    expect(getClaudeConfigDir(undefined, fakeHome)).toBe(path.join(fakeHome, '.claude'));
    expect(getClaudeConfigDir({ HOME: fakeHome })).toBe(path.join(fakeHome, '.claude'));
    expect(getClaudeConfigDir({ CLAUDE_CONFIG_DIR: '~/custom-claude' }, fakeHome)).toBe(
      path.join(fakeHome, 'custom-claude'),
    );
    expect(getClaudeConfigDir({ CLAUDE_CONFIG_DIR: '~' }, fakeHome)).toBe(path.resolve(fakeHome));

    const explicitDir = path.join(fakeHome, 'profile-b');
    expect(getClaudeConfigDir({ CLAUDE_CONFIG_DIR: explicitDir }, fakeHome)).toBe(explicitDir);
  });

  it('merges layered Claude settings in strict precedence order and survives malformed JSON', () => {
    const root = createTempDir('xsl-settings-');
    const homeDir = path.join(root, 'home');
    const claudeDir = path.join(homeDir, '.claude');
    const projectDir = path.join(root, 'project');

    writeJson(path.join(claudeDir, 'settings.json'), {
      sandbox: { enabled: false },
      voiceEnabled: false,
      autoCompactEnabled: true,
      autoCompactWindow: '500k',
      remoteControlEnabled: false,
    });
    writeJson(path.join(claudeDir, 'settings.local.json'), {
      voiceEnabled: true,
      remoteControlAtStartup: true,
    });
    writeJson(path.join(projectDir, '.claude', 'settings.json'), {
      sandbox: { enabled: true },
      autoCompactWindow: 300_000,
    });
    writeJson(path.join(projectDir, '.claude', 'settings.local.json'), {
      autoCompactEnabled: false,
    });

    const merged = readClaudeLayeredSettings(projectDir, { env: {}, homeDir });
    expect(merged).toEqual({
      sandboxEnabled: true,
      voiceEnabled: true,
      autoCompactEnabled: false,
      autoCompactWindow: 300_000,
      remoteControlEnabled: true,
    });

    // Corrupt highest-priority layer falls through cleanly without throwing
    fs.writeFileSync(path.join(projectDir, '.claude', 'settings.local.json'), '{bad json', 'utf8');
    const fallback = readClaudeLayeredSettings(projectDir, { env: {}, homeDir });
    expect(fallback.autoCompactEnabled).toBe(true);
    expect(fallback.sandboxEnabled).toBe(true);
  });

  it('resolves usable context ratio for disable flags, autoCompactWindow clamping, and pct override', () => {
    const root = createTempDir('xsl-usable-');
    const homeDir = path.join(root, 'home');
    const projectDir = path.join(root, 'project');

    // Default 80%
    expect(resolveClaudeUsableContextRatio(200_000, projectDir, { env: {}, homeDir })).toBe(0.8);

    // DISABLE_AUTO_COMPACT & DISABLE_COMPACT variants -> 100%
    for (const flag of ['1', 'true', 'YES', 'on']) {
      expect(
        resolveClaudeUsableContextRatio(200_000, projectDir, {
          env: { DISABLE_AUTO_COMPACT: flag },
          homeDir,
        }),
      ).toBe(1);
      expect(
        resolveClaudeUsableContextRatio(200_000, projectDir, {
          env: { DISABLE_COMPACT: flag },
          homeDir,
        }),
      ).toBe(1);
    }

    // autoCompactEnabled === false in settings -> 100%
    writeJson(path.join(projectDir, '.claude', 'settings.json'), {
      autoCompactEnabled: false,
    });
    expect(resolveClaudeUsableContextRatio(200_000, projectDir, { env: {}, homeDir })).toBe(1);

    // Re-enable autoCompact and set layered autoCompactWindow = 400k
    writeJson(path.join(projectDir, '.claude', 'settings.json'), {
      autoCompactEnabled: true,
      autoCompactWindow: '400k',
    });
    // On 1M window: (400k / 1M) * 0.8 = 0.32
    expect(
      resolveClaudeUsableContextRatio(1_000_000, projectDir, { env: {}, homeDir }),
    ).toBeCloseTo(0.32, 6);
    // Env CLAUDE_CODE_AUTO_COMPACT_WINDOW overrides layered autoCompactWindow
    expect(
      resolveClaudeUsableContextRatio(1_000_000, projectDir, {
        env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '200k' },
        homeDir,
      }),
    ).toBeCloseTo(0.16, 6);
    // Lower clamp at 100_000: 50k -> 100k => (100k / 1M) * 0.8 = 0.08
    expect(
      resolveClaudeUsableContextRatio(1_000_000, projectDir, {
        env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '50k' },
        homeDir,
      }),
    ).toBeCloseTo(0.08, 6);
    // Upper clamp at 1_000_000 and capped at maxTokens (200k): (200k / 200k) * 0.8 = 0.8
    expect(
      resolveClaudeUsableContextRatio(200_000, projectDir, {
        env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '2M' },
        homeDir,
      }),
    ).toBeCloseTo(0.8, 6);

    // CLAUDE_AUTOCOMPACT_PCT_OVERRIDE can lower below 80%, never raise above 80%
    writeJson(path.join(projectDir, '.claude', 'settings.json'), {});
    expect(
      resolveClaudeUsableContextRatio(200_000, projectDir, {
        env: { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '50' },
        homeDir,
      }),
    ).toBeCloseTo(0.5, 6);
    expect(
      resolveClaudeUsableContextRatio(200_000, projectDir, {
        env: { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '95' },
        homeDir,
      }),
    ).toBeCloseTo(0.8, 6);
    expect(
      resolveClaudeUsableContextRatio(200_000, projectDir, {
        env: { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '0' },
        homeDir,
      }),
    ).toBeCloseTo(0.8, 6);

    // Combined window + lowered pct: (500k / 1M) * 0.6 = 0.3
    expect(
      resolveClaudeUsableContextRatio(1_000_000, projectDir, {
        env: {
          CLAUDE_CODE_AUTO_COMPACT_WINDOW: '0.5M',
          CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '60',
        },
        homeDir,
      }),
    ).toBeCloseTo(0.3, 6);
  });

  it('reads local account email from <home>/.claude.json and <claudeDir>/.claude.json', () => {
    const root = createTempDir('xsl-email-');
    const homeDir = path.join(root, 'home');
    const customProfile = path.join(root, 'custom-profile');

    writeJson(path.join(homeDir, '.claude.json'), {
      oauthAccount: { emailAddress: 'alice@example.com' },
    });
    expect(readClaudeLocalAccountEmail({ env: {}, homeDir })).toBe('alice@example.com');

    writeJson(path.join(customProfile, '.claude.json'), {
      oauthAccount: { emailAddress: 'work@corp.example' },
    });
    expect(
      readClaudeLocalAccountEmail({
        env: { CLAUDE_CONFIG_DIR: customProfile },
        homeDir,
      }),
    ).toBe('work@corp.example');

    // Falls back to <claudeDir>/../.claude.json when profile dir has no .claude.json
    const siblingProfile = path.join(root, 'sibling', 'claude-cfg');
    writeJson(path.join(root, 'sibling', '.claude.json'), {
      oauthAccount: { emailAddress: 'sibling@example.com' },
    });
    expect(
      readClaudeLocalAccountEmail({
        env: { CLAUDE_CONFIG_DIR: siblingProfile },
      }),
    ).toBe('sibling@example.com');

    // Malformed .claude.json returns undefined safely without throwing
    const badProfile = path.join(root, 'bad-profile');
    fs.mkdirSync(badProfile, { recursive: true });
    fs.writeFileSync(path.join(badProfile, '.claude.json'), '{not-valid-json', 'utf8');
    expect(readClaudeLocalAccountEmail({ env: { CLAUDE_CONFIG_DIR: badProfile } })).toBeUndefined();
  });

  it('enriches Claude status with sandbox, voice, remote control, account email, and usablePercent', () => {
    const root = createTempDir('xsl-enrich-settings-');
    const homeDir = path.join(root, 'home');
    const projectDir = path.join(root, 'project');

    writeJson(path.join(projectDir, '.claude', 'settings.json'), {
      sandbox: { enabled: true },
      voiceEnabled: true,
      remoteControlEnabled: true,
      autoCompactEnabled: false,
    });
    writeJson(path.join(homeDir, '.claude.json'), {
      oauthAccount: { emailAddress: 'dev@anthropic.test' },
    });

    const status = makeClaudeStatus({
      cwd: projectDir,
      workspace: { current_dir: projectDir, project_dir: projectDir },
      context_window: { context_window_size: 200_000, used_percentage: 40 },
    });
    expect(status.contextWindow?.usablePercent).toBe(50); // default 80% threshold

    const enriched = enrichClaudeSettings(status, { env: {}, homeDir });
    expect(enriched.sandbox).toEqual({ enabled: true });
    expect(enriched.session.voiceEnabled).toBe(true);
    expect(enriched.session.remoteControlEnabled).toBe(true);
    expect(enriched.harness.accountEmail).toBe('dev@anthropic.test');
    expect(enriched.contextWindow?.usablePercent).toBe(40); // full window (100%)

    // 1M context window with CLAUDE_CODE_AUTO_COMPACT_WINDOW=200k -> usable ratio 0.16 => 8% / 16% = 50%
    writeJson(path.join(projectDir, '.claude', 'settings.json'), { autoCompactEnabled: true });
    const status1M = makeClaudeStatus({
      cwd: projectDir,
      workspace: { current_dir: projectDir, project_dir: projectDir },
      context_window: {
        context_window_size: 1_000_000,
        used_percentage: 8,
        current_usage: { input_tokens: 80_000 },
      },
    });
    const enriched1M = enrichClaudeSettings(status1M, {
      env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '200k' },
      homeDir,
    });
    expect(enriched1M.contextWindow?.usablePercent).toBe(50);

    // Existing sandbox & accountEmail are preserved
    const prePopulated = {
      ...status,
      sandbox: { enabled: false, profileName: 'custom' },
      harness: { ...status.harness, accountEmail: 'existing@example.com' },
    };
    const preserved = enrichClaudeSettings(prePopulated, { env: {}, homeDir });
    expect(preserved.sandbox).toEqual({ enabled: false, profileName: 'custom' });
    expect(preserved.harness.accountEmail).toBe('existing@example.com');

    // Non-Claude harness is returned unchanged
    const agyStatus = getMockStatusContext('agy', { now: BASE_NOW });
    expect(enrichClaudeSettings(agyStatus, { env: {}, homeDir })).toBe(agyStatus);
  });
});

// ============================================================================
// 2. claude-status.ts
// ============================================================================
describe('claude-status enricher', () => {
  it('computes 8 six-hour buckets over 48h taking worst overlapping impact', () => {
    const hour = 3_600_000;
    const incidents = [
      // Bucket 0 [now-48h, now-42h]: minor
      {
        impact: 'minor',
        started_at: new Date(BASE_NOW - 46 * hour).toISOString(),
        resolved_at: new Date(BASE_NOW - 44 * hour).toISOString(),
      },
      // Overlaps Bucket 2 [now-36h, now-30h] & Bucket 3 [now-30h, now-24h]: major vs critical
      {
        impact: 'major',
        started_at: new Date(BASE_NOW - 35 * hour).toISOString(),
        resolved_at: new Date(BASE_NOW - 28 * hour).toISOString(),
      },
      {
        impact: 'critical',
        started_at: new Date(BASE_NOW - 29 * hour).toISOString(),
        resolved_at: new Date(BASE_NOW - 27 * hour).toISOString(),
      },
      // Resolved right at bucket boundary (now-18h): affects bucket 4 [now-24h, now-18h], NOT bucket 5
      {
        impact: 'minor',
        started_at: new Date(BASE_NOW - 20 * hour).toISOString(),
        resolved_at: new Date(BASE_NOW - 18 * hour).toISOString(),
      },
      // Ongoing incident started 8h ago -> covers buckets 6 [now-12h, now-6h] and 7 [now-6h, now]
      {
        impact: 'major',
        started_at: new Date(BASE_NOW - 8 * hour).toISOString(),
        resolved_at: null,
        status: 'investigating',
      },
      // Older than 48h -> excluded
      {
        impact: 'critical',
        started_at: new Date(BASE_NOW - 60 * hour).toISOString(),
        resolved_at: new Date(BASE_NOW - 50 * hour).toISOString(),
      },
    ];

    const history = computeClaudeStatusHistory(incidents, BASE_NOW);
    expect(history).toEqual([
      'minor', // 0: [-48h, -42h]
      'none', // 1: [-42h, -36h]
      'major', // 2: [-36h, -30h]
      'critical', // 3: [-30h, -24h]
      'minor', // 4: [-24h, -18h]
      'none', // 5: [-18h, -12h]
      'major', // 6: [-12h, -6h]
      'major', // 7: [-6h, 0]
    ]);
  });

  it('fetches live status, caches for 5m, falls back to stale cache <1h, and emits ? when expired', async () => {
    const cacheDir = createTempDir('xsl-status-cache-');
    const hour = 3_600_000;
    let shouldFail = false;

    const fetchImpl = vi.fn(async (url: string) => {
      if (shouldFail) {
        throw new Error('ECONNREFUSED');
      }
      if (url === CLAUDE_STATUS_SUMMARY_URL) {
        return new Response(
          JSON.stringify({
            status: { indicator: 'minor', description: 'Partially Degraded Service' },
            incidents: [],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url === CLAUDE_STATUS_INCIDENTS_URL) {
        return new Response(
          JSON.stringify({
            incidents: [
              {
                id: 'inc-1',
                impact: 'minor',
                started_at: new Date(BASE_NOW - 2 * hour).toISOString(),
                resolved_at: null,
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('Not Found', { status: 404 });
    });

    const baseStatus = makeClaudeStatus();

    // 1. Cold fetch populates serviceStatus & writes cache
    const live = await enrichClaudeStatus(baseStatus, {
      cacheDir,
      now: BASE_NOW,
      env: {},
      fetchImpl,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(live.harness.serviceStatus).toEqual({
      indicator: 'minor',
      description: 'Partially Degraded Service',
      history: ['none', 'none', 'none', 'none', 'none', 'none', 'none', 'minor'],
      stale: false,
    });

    // 2. Within 5-minute TTL -> served from cache with zero network calls
    const cached = await enrichClaudeStatus(baseStatus, {
      cacheDir,
      now: BASE_NOW + CLAUDE_STATUS_CACHE_TTL_MS - 1_000,
      env: {},
      fetchImpl,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(cached.harness.serviceStatus?.stale).toBe(false);
    expect(cached.harness.serviceStatus?.indicator).toBe('minor');

    // 3. Past 5m TTL, <1h old, network fails -> reuses stale cache with stale: true
    shouldFail = true;
    const stale = await enrichClaudeStatus(baseStatus, {
      cacheDir,
      now: BASE_NOW + CLAUDE_STATUS_CACHE_TTL_MS + 60_000,
      env: {},
      fetchImpl,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(4);
    expect(stale.harness.serviceStatus?.stale).toBe(true);
    expect(stale.harness.serviceStatus?.indicator).toBe('minor');
    expect(stale.harness.serviceStatus?.description).toBe('Partially Degraded Service');

    // 4. >=1h old and network fails -> indicator '?'
    const expired = await enrichClaudeStatus(baseStatus, {
      cacheDir,
      now: BASE_NOW + CLAUDE_STATUS_STALE_TTL_MS + 1_000,
      env: {},
      fetchImpl,
    });
    expect(expired.harness.serviceStatus).toEqual({ indicator: '?' });
  });

  it('strictly respects XSTATUSLINE_NO_NETWORK and allowNetwork: false', async () => {
    const cacheDir = createTempDir('xsl-status-offline-');
    const fetchImpl = vi.fn(async () => new Response('{}', { status: 200 }));
    const baseStatus = makeClaudeStatus();

    const envBlocked = await enrichClaudeStatus(baseStatus, {
      cacheDir,
      now: BASE_NOW,
      env: { XSTATUSLINE_NO_NETWORK: '1' },
      fetchImpl,
    });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(envBlocked.harness.serviceStatus).toEqual({ indicator: '?' });

    const optBlocked = await enrichClaudeStatus(baseStatus, {
      cacheDir,
      now: BASE_NOW,
      env: {},
      allowNetwork: false,
      fetchImpl,
    });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(optBlocked.harness.serviceStatus).toEqual({ indicator: '?' });

    // Offline with a stale (<1h) cache on disk reuses stale cache with 0 network calls
    writeJson(path.join(cacheDir, 'claude-status.json'), {
      fetchedAt: BASE_NOW - 10 * 60_000,
      indicator: 'none',
      description: 'All Systems Operational',
      history: ['none', 'none', 'none', 'none', 'none', 'none', 'none', 'none'],
    });
    const staleOffline = await enrichClaudeStatus(baseStatus, {
      cacheDir,
      now: BASE_NOW,
      env: { XSTATUSLINE_NO_NETWORK: 'yes' },
      fetchImpl,
    });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(staleOffline.harness.serviceStatus).toEqual({
      indicator: 'none',
      description: 'All Systems Operational',
      history: ['none', 'none', 'none', 'none', 'none', 'none', 'none', 'none'],
      stale: true,
    });

    // Rejects future-skewed (>180s) cache and refetches when online
    writeJson(path.join(cacheDir, 'claude-status.json'), {
      fetchedAt: BASE_NOW + 300_000,
      indicator: 'critical',
      description: 'Skewed',
      history: ['critical', 'none', 'none', 'none', 'none', 'none', 'none', 'none'],
    });
    const liveRecovery = vi.fn(async (url: string) => {
      if (url === CLAUDE_STATUS_SUMMARY_URL) {
        return new Response(
          JSON.stringify({
            status: { indicator: 'none', description: 'All Systems Operational' },
            incidents: [
              {
                id: 'sum-inc',
                impact: 'minor',
                started_at: new Date(BASE_NOW - 3_600_000).toISOString(),
                resolved_at: null,
              },
            ],
          }),
          { status: 200 },
        );
      }
      // Simulate incidents.json returning 503 -> still falls back cleanly to summary.incidents
      return new Response('unavailable', { status: 503 });
    });
    const recovered = await enrichClaudeStatus(baseStatus, {
      cacheDir,
      now: BASE_NOW,
      env: {},
      fetchImpl: liveRecovery,
    });
    expect(liveRecovery).toHaveBeenCalledTimes(2);
    expect(recovered.harness.serviceStatus).toEqual({
      indicator: 'none',
      description: 'All Systems Operational',
      history: ['none', 'none', 'none', 'none', 'none', 'none', 'none', 'minor'],
      stale: false,
    });
  });
});

// ============================================================================
// 3. claude-hooks.ts
// ============================================================================
describe('claude-hooks enricher & skills recording', () => {
  it('strictly validates safe session_id and rejects path traversal & control chars', () => {
    expect(isSafeSessionId('cc-sess-9f3a81b2')).toBe(true);
    expect(isSafeSessionId('550e8400-e29b-41d4-a716-446655440000')).toBe(true);

    const unsafeIds: unknown[] = [
      '',
      '   ',
      ' leading',
      'trailing ',
      '.',
      '..',
      '../etc/passwd',
      'foo..bar',
      'dir/sess',
      'dir\\sess',
      'sess\x00null',
      'sess\nnewline',
      'sess\x7fdel',
      null,
      123,
    ];
    for (const bad of unsafeIds) {
      expect(isSafeSessionId(bad)).toBe(false);
      expect(
        isDispatchableClaudeHookPayload({
          hook_event_name: 'PreToolUse',
          session_id: bad,
          tool_name: 'Skill',
          tool_input: { skill: 'review' },
        }),
      ).toBe(false);
    }

    expect(
      isDispatchableClaudeHookPayload({
        hook_event_name: 'PreToolUse',
        session_id: 'valid-sess',
      }),
    ).toBe(true);
    expect(
      isDispatchableClaudeHookPayload({
        hook_event_name: 'UserPromptSubmit',
        session_id: 'valid-sess',
      }),
    ).toBe(true);
    expect(
      isDispatchableClaudeHookPayload({
        hook_event_name: 'PostToolUse',
        session_id: 'valid-sess',
      }),
    ).toBe(false);
  });

  it('records Skill calls with deduped recent cap (10), clears current on UserPromptSubmit, and enriches status', () => {
    const cacheDir = createTempDir('xsl-hooks-cache-');
    const sessionId = 'sess-hooks-001';

    // Reject path traversal attempt without writing anything
    expect(
      recordClaudeHookEvent(
        {
          hook_event_name: 'PreToolUse',
          session_id: '../../escape',
          tool_name: 'Skill',
          tool_input: { skill: 'evil' },
        },
        { cacheDir, now: BASE_NOW },
      ),
    ).toBe(false);
    expect(fs.existsSync(path.join(cacheDir, 'skills'))).toBe(false);

    // Non-Skill PreToolUse returns false
    expect(
      recordClaudeHookEvent(
        {
          hook_event_name: 'PreToolUse',
          session_id: sessionId,
          tool_name: 'Bash',
          tool_input: { command: 'ls' },
        },
        { cacheDir, now: BASE_NOW },
      ),
    ).toBe(false);

    // Record 12 distinct skills + 1 repeat to test dedupe and max-10 eviction
    for (let i = 1; i <= 12; i += 1) {
      const ok = recordClaudeHookEvent(
        {
          hook_event_name: 'PreToolUse',
          session_id: sessionId,
          tool_name: 'Skill',
          tool_input: i % 2 === 0 ? { skill_name: `skill-${i}` } : { skill: `skill-${i}` },
        },
        { cacheDir, now: BASE_NOW + i * 1_000 },
      );
      expect(ok).toBe(true);
    }
    // Re-invoke skill-5 so it moves to the end without duplicating
    expect(
      recordClaudeHookEvent(
        {
          hook_event_name: 'PreToolUse',
          session_id: sessionId,
          tool_name: 'Skill',
          tool_input: { skill: 'skill-5' },
        },
        { cacheDir, now: BASE_NOW + 20_000 },
      ),
    ).toBe(true);

    const filePath = getClaudeSkillsFilePath(sessionId, { cacheDir });
    expect(filePath).toBe(path.join(cacheDir, 'skills', `${hashCacheKey(sessionId)}.json`));
    expect(filePath && fs.existsSync(filePath)).toBe(true);

    if (process.platform !== 'win32' && filePath) {
      expect(fs.statSync(filePath).mode & 0o777).toBe(0o600);
      expect(fs.statSync(path.dirname(filePath)).mode & 0o777).toBe(0o700);
    }

    const baseStatus = makeClaudeStatus({ session_id: sessionId });
    const enrichedActive = enrichClaudeSkills(baseStatus, { cacheDir });
    expect(enrichedActive.session.skills).toEqual({
      current: 'skill-5',
      totalCalls: 13,
      recent: [
        'skill-3',
        'skill-4',
        'skill-6',
        'skill-7',
        'skill-8',
        'skill-9',
        'skill-10',
        'skill-11',
        'skill-12',
        'skill-5',
      ],
    });
    expect(enrichedActive.session.skills?.recent.length).toBe(CLAUDE_SKILLS_MAX_RECENT);

    // UserPromptSubmit clears `current` and updates `updatedAt` while preserving totals/recent
    expect(
      recordClaudeHookEvent(
        {
          hook_event_name: 'UserPromptSubmit',
          session_id: sessionId,
          prompt: 'next turn',
        },
        { cacheDir, now: BASE_NOW + 60_000 },
      ),
    ).toBe(true);

    const rawPersisted = JSON.parse(fs.readFileSync(filePath!, 'utf8')) as Record<string, unknown>;
    expect(rawPersisted.updatedAt).toBe(BASE_NOW + 60_000);
    expect(rawPersisted.current).toBeUndefined();

    const enrichedAfterPrompt = enrichClaudeSkills(baseStatus, { cacheDir });
    expect(enrichedAfterPrompt.session.skills?.current).toBeUndefined();
    expect(enrichedAfterPrompt.session.skills?.totalCalls).toBe(13);
    expect(enrichedAfterPrompt.session.skills?.recent.length).toBe(10);
  });
});

// ============================================================================
// 4. usage-history.ts
// ============================================================================
describe('usage-history rolling forecast & weekly ETA', () => {
  it('records 30m rolling samples per profile and computes forecast/ETA accurately', () => {
    const cacheDir = createTempDir('xsl-history-cache-');
    const profileA = createTempDir('xsl-profile-a-');
    const profileB = createTempDir('xsl-profile-b-');

    const blockStart = BASE_NOW;
    const resetsAt = blockStart + FIVE_HOUR_WINDOW_MS;

    // 1. Block only 5 minutes old -> omits forecast & ETA, still persists sample
    const early = recordAndForecastFiveHourBlock(
      { label: '5h', usedPercent: 10, resetsAt, windowSeconds: 18_000 },
      { cacheDir, claudeConfigDir: profileA, now: blockStart + 5 * 60_000 },
    );
    expect(early).toEqual({});

    const historyFileA = getUsageHistoryFilePath({ cacheDir, claudeConfigDir: profileA });
    const historyFileB = getUsageHistoryFilePath({ cacheDir, claudeConfigDir: profileB });
    expect(historyFileA).not.toBe(historyFileB);
    expect(fs.existsSync(historyFileA)).toBe(true);
    if (process.platform !== 'win32') {
      expect(fs.statSync(historyFileA).mode & 0o777).toBe(0o600);
    }

    // 2. Sample at +30m (20%) and +50m (40%) -> rolling 20m rate = 1%/min
    // Remaining time at +50m is 250m -> projected = 40 + 250 = 290%, limitEta = (100 - 40)/1 = 60m
    recordAndForecastFiveHourBlock(
      { label: '5h', usedPercent: 20, resetsAt, windowSeconds: 18_000 },
      { cacheDir, claudeConfigDir: profileA, now: blockStart + 30 * 60_000 },
    );
    const burst = recordAndForecastFiveHourBlock(
      { label: '5h', usedPercent: 40, resetsAt, windowSeconds: 18_000 },
      { cacheDir, claudeConfigDir: profileA, now: blockStart + 50 * 60_000 },
    );
    // Note: sample at +5m was 45m old (>30m window) so it was pruned; oldest retained is +30m!
    expect(burst.projectedUsedPercent).toBe(290);
    expect(burst.limitEtaMs).toBe(60 * 60_000);

    // 3. Slow pace on separate profile where limit ETA is AFTER reset -> omits limitEtaMs
    recordAndForecastFiveHourBlock(
      { label: '5h', usedPercent: 5, resetsAt, windowSeconds: 18_000 },
      { cacheDir, claudeConfigDir: profileB, now: blockStart + 120 * 60_000 },
    );
    const slow = recordAndForecastFiveHourBlock(
      { label: '5h', usedPercent: 6, resetsAt, windowSeconds: 18_000 },
      { cacheDir, claudeConfigDir: profileB, now: blockStart + 140 * 60_000 },
    );
    // Rate = 1%/20m = 0.05%/m; remaining = 160m -> projected = 6 + 8 = 14%; ETA = 1880m > 160m
    expect(slow.projectedUsedPercent).toBe(14);
    expect(slow.limitEtaMs).toBeUndefined();

    // 4. Already at 100% -> omits both forecast and ETA
    const maxed = recordAndForecastFiveHourBlock(
      { label: '5h', usedPercent: 100, resetsAt, windowSeconds: 18_000 },
      { cacheDir, claudeConfigDir: profileA, now: blockStart + 60 * 60_000 },
    );
    expect(maxed).toEqual({});

    // 5. New 5-hour block resets prior samples and falls back to block average on single sample (>=10m old)
    const nextBlockStart = resetsAt;
    const nextResetsAt = nextBlockStart + FIVE_HOUR_WINDOW_MS;
    const singleSample = recordAndForecastFiveHourBlock(
      {
        label: '5h',
        usedPercent: 25,
        resetsAt: new Date(nextResetsAt).toISOString(),
        windowSeconds: 18_000,
      },
      { cacheDir, claudeConfigDir: profileA, now: nextBlockStart + 60 * 60_000 },
    );
    // 25% in 1h -> 25%/h; remaining 4h -> projected 125%, limitEta = 3h
    expect(singleSample.projectedUsedPercent).toBe(125);
    expect(singleSample.limitEtaMs).toBe(3 * 3_600_000);
  });

  it('computes computeWeeklyLimitEtaMs with 24h minimum elapsed and reset guard', () => {
    const hour = 3_600_000;
    const weekStart = BASE_NOW;
    const resetsAt = weekStart + SEVEN_DAY_WINDOW_MS;

    // Under 24h elapsed -> omitted
    expect(
      computeWeeklyLimitEtaMs(
        { label: '7d', usedPercent: 50, resetsAt, windowSeconds: 604_800 },
        weekStart + 23 * hour,
      ),
    ).toBeUndefined();

    // 48h elapsed, 50% used -> 100% reached in another 48h (< 120h remaining)
    expect(
      computeWeeklyLimitEtaMs(
        { label: '7d', usedPercent: 50, resetsAt, windowSeconds: 604_800 },
        weekStart + 48 * hour,
      ),
    ).toBe(48 * hour);

    // 48h elapsed, 20% used -> ETA 192h >= 120h remaining -> omitted
    expect(
      computeWeeklyLimitEtaMs(
        { label: '7d', usedPercent: 20, resetsAt, windowSeconds: 604_800 },
        weekStart + 48 * hour,
      ),
    ).toBeUndefined();

    // Already at 100% -> omitted
    expect(
      computeWeeklyLimitEtaMs(
        { label: '7d', usedPercent: 100, resetsAt, windowSeconds: 604_800 },
        weekStart + 48 * hour,
      ),
    ).toBeUndefined();
  });
});

// ============================================================================
// 5. claude-usage.ts
// ============================================================================
describe('claude-usage OAuth enricher', () => {
  it('derives macOS Keychain service names honoring CLAUDE_SECURESTORAGE_CONFIG_DIR > CLAUDE_CONFIG_DIR', () => {
    const homeDir = createTempDir('xsl-kc-home-');
    expect(getClaudeKeychainServiceName({}, homeDir)).toBe(CLAUDE_KEYCHAIN_BASE_SERVICE);

    const cfgDir = path.join(homeDir, 'cfg-a');
    const expectedCfgHash = crypto.createHash('sha256').update(cfgDir).digest('hex').slice(0, 8);
    expect(getClaudeKeychainServiceName({ CLAUDE_CONFIG_DIR: cfgDir }, homeDir)).toBe(
      `${CLAUDE_KEYCHAIN_BASE_SERVICE}-${expectedCfgHash}`,
    );

    const secDir = path.join(homeDir, 'secure-b');
    const expectedSecHash = crypto.createHash('sha256').update(secDir).digest('hex').slice(0, 8);
    expect(
      getClaudeKeychainServiceName(
        {
          CLAUDE_CONFIG_DIR: cfgDir,
          CLAUDE_SECURESTORAGE_CONFIG_DIR: secDir,
        },
        homeDir,
      ),
    ).toBe(`${CLAUDE_KEYCHAIN_BASE_SERVICE}-${expectedSecHash}`);
  });

  it('looks up credentials via macOS keychain with .credentials.json fallback and skips keychain on Linux', async () => {
    const claudeDir = createTempDir('xsl-creds-');
    const credPath = path.join(claudeDir, '.credentials.json');
    writeJson(credPath, {
      claudeAiOauth: {
        accessToken: 'file-access-token',
        refreshToken: 'file-refresh-token',
      },
    });

    // macOS keychain hit
    const kcHit = vi.fn(async () =>
      JSON.stringify({
        claudeAiOauth: {
          accessToken: 'kc-access-token',
          refreshToken: 'kc-refresh-token',
        },
      }),
    );
    const fromKc = await lookupClaudeCredentials({
      platform: 'darwin',
      claudeConfigDir: claudeDir,
      env: {},
      keychainLookup: kcHit,
    });
    expect(kcHit).toHaveBeenCalledTimes(1);
    expect(fromKc?.accessToken).toBe('kc-access-token');

    // macOS keychain hex-encoded JSON output (e.g. from `security add-generic-password -X` with newline)
    const hexPayload = Buffer.from(
      `${JSON.stringify({
        claudeAiOauth: {
          accessToken: 'hex-access-token',
          refreshToken: 'hex-refresh-token',
        },
      })}\n`,
      'utf8',
    ).toString('hex');
    const kcHex = vi.fn(async () => hexPayload);
    const fromHexKc = await lookupClaudeCredentials({
      platform: 'darwin',
      claudeConfigDir: claudeDir,
      env: {},
      keychainLookup: kcHex,
    });
    expect(fromHexKc?.accessToken).toBe('hex-access-token');
    expect(fromHexKc?.refreshToken).toBe('hex-refresh-token');

    // macOS keychain miss -> falls back to .credentials.json
    const kcMiss = vi.fn(async () => null);
    const fromFallback = await lookupClaudeCredentials({
      platform: 'darwin',
      claudeConfigDir: claudeDir,
      env: {},
      keychainLookup: kcMiss,
    });
    expect(kcMiss).toHaveBeenCalledTimes(1);
    expect(fromFallback?.accessToken).toBe('file-access-token');

    // Linux -> never calls keychainLookup, reads .credentials.json
    const kcShouldNotRun = vi.fn(async () => 'should-not-run');
    const fromLinux = await lookupClaudeCredentials({
      platform: 'linux',
      claudeConfigDir: claudeDir,
      env: {},
      keychainLookup: kcShouldNotRun,
    });
    expect(kcShouldNotRun).not.toHaveBeenCalled();
    expect(fromLinux?.accessToken).toBe('file-access-token');
  });

  it('parses both legacy flat buckets and newer limits[] array formats', () => {
    const legacy = parseClaudeUsageApiResponse({
      five_hour: { utilization: 36.5, resets_at: '2026-12-03T15:00:00Z' },
      seven_day: { utilization: 24, resets_at: '2026-12-08T00:00:00Z' },
      seven_day_sonnet: { utilization: 14.5, resets_at: '2026-12-08T00:00:00Z' },
      seven_day_opus: { utilization: 29, resets_at: '2026-12-08T00:00:00Z' },
      extra_usage: {
        is_enabled: true,
        monthly_limit: 10000,
        used_credits: 2450,
        utilization: 24.5,
        currency: 'usd',
      },
    });
    expect(legacy?.fiveHour?.usedPercent).toBe(36.5);
    expect(legacy?.weekly?.usedPercent).toBe(24);
    expect(legacy?.modelQuotas?.sonnet?.usedPercent).toBe(14.5);
    expect(legacy?.modelQuotas?.opus?.usedPercent).toBe(29);
    expect(legacy?.extraUsage).toEqual({
      enabled: true,
      utilization: 24.5,
      usedUsd: 24.5,
      limitUsd: 100,
      remainingUsd: 75.5,
      currency: 'USD',
    });

    const modern = parseClaudeUsageApiResponse({
      limits: [
        { type: 'session', utilization: 42, resets_at: '2026-12-03T15:00:00Z' },
        { type: 'weekly_all', utilization: 30, resets_at: '2026-12-08T00:00:00Z' },
        {
          type: 'weekly_scoped',
          scope: 'sonnet',
          utilization: 12,
          resets_at: '2026-12-08T00:00:00Z',
        },
        {
          type: 'weekly_scoped',
          scope: 'opus',
          utilization: 48,
          resets_at: '2026-12-08T00:00:00Z',
        },
        {
          type: 'weekly_scoped',
          scope: 'fable',
          utilization: 19,
          resets_at: '2026-12-08T00:00:00Z',
        },
      ],
    });
    expect(modern?.fiveHour?.usedPercent).toBe(42);
    expect(modern?.weekly?.usedPercent).toBe(30);
    expect(modern?.modelQuotas?.sonnet?.usedPercent).toBe(12);
    expect(modern?.modelQuotas?.opus?.usedPercent).toBe(48);
    expect(modern?.modelQuotas?.fable?.usedPercent).toBe(19);

    // Claude Code 2.1.336 limits[] schema using `kind`, `percent`/`percent_precise`,
    // and nested `scope.model.display_name` objects
    const v21336 = parseClaudeUsageApiResponse({
      limits: [
        {
          kind: 'session',
          group: 'session',
          percent: 12,
          resets_at: '2026-12-03T15:00:00Z',
        },
        {
          kind: 'weekly_all',
          group: 'weekly',
          percent: 34,
          percent_precise: 34.4,
          resets_at: '2026-12-08T00:00:00Z',
        },
        {
          kind: 'weekly_scoped',
          group: 'weekly',
          percent: 8,
          resets_at: '2026-12-08T00:00:00Z',
          scope: { model: { display_name: 'Sonnet' } },
        },
        {
          kind: 'weekly_scoped',
          group: 'weekly',
          percent: 21,
          resets_at: '2026-12-08T00:00:00Z',
          scope: { model: { id: 'claude-opus-5-5' } },
        },
      ],
    });
    expect(v21336?.fiveHour?.usedPercent).toBe(12);
    expect(v21336?.weekly?.usedPercent).toBe(34.4);
    expect(v21336?.modelQuotas?.sonnet?.usedPercent).toBe(8);
    expect(v21336?.modelQuotas?.opus?.usedPercent).toBe(21);
  });

  it('preserves cache on accessToken rotation, invalidates on account switch, and rejects future-skewed cache', async () => {
    const cacheDir = createTempDir('xsl-usage-cache-');
    const claudeDir = createTempDir('xsl-usage-cfg-');

    const fp1 = computeLoginFingerprint({ accessToken: 'at-1', refreshToken: 'rt-account-A' });
    const fp2 = computeLoginFingerprint({ accessToken: 'at-2', refreshToken: 'rt-account-A' });
    const fpB = computeLoginFingerprint({ accessToken: 'at-3', refreshToken: 'rt-account-B' });
    expect(fp1).toBe(fp2);
    expect(fp1).not.toBe(fpB);

    let activeCreds = { accessToken: 'at-1', refreshToken: 'rt-account-A' };
    let apiCallCount = 0;

    const fetchImpl = vi.fn(async (url: string) => {
      expect(url).toBe(CLAUDE_USAGE_API_URL);
      apiCallCount += 1;
      return new Response(
        JSON.stringify({
          limits: [
            {
              type: 'session',
              utilization: 10 * apiCallCount,
              resets_at: new Date(BASE_NOW + 3_600_000).toISOString(),
            },
            {
              type: 'weekly_scoped',
              scope: 'fable',
              utilization: 5 * apiCallCount,
              resets_at: new Date(BASE_NOW + 86_400_000).toISOString(),
            },
          ],
          extra_usage: { is_enabled: true, monthly_limit: 5000, used_credits: 1000 * apiCallCount },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    const readFile = async () => JSON.stringify({ claudeAiOauth: activeCreds });
    const status = makeClaudeStatus();

    // 1. Initial fetch for Account A
    const first = await enrichClaudeUsage(status, {
      platform: 'linux',
      cacheDir,
      claudeConfigDir: claudeDir,
      env: {},
      now: BASE_NOW,
      readFile,
      fetchImpl,
    });
    expect(apiCallCount).toBe(1);
    expect(first.quotas?.fiveHour?.usedPercent).toBe(10);
    expect(first.quotas?.modelQuotas?.fable?.usedPercent).toBe(5);

    // 2. Access token rotates, refreshToken unchanged -> cache HIT (0 extra fetches)
    activeCreds = { accessToken: 'at-2-rotated', refreshToken: 'rt-account-A' };
    const rotated = await enrichClaudeUsage(status, {
      platform: 'linux',
      cacheDir,
      claudeConfigDir: claudeDir,
      env: {},
      now: BASE_NOW + 30_000,
      readFile,
      fetchImpl,
    });
    expect(apiCallCount).toBe(1);
    expect(rotated.quotas?.fiveHour?.usedPercent).toBe(10);

    // 3. Switch to Account B (different refreshToken) -> immediately invalidates cache & refetches
    activeCreds = { accessToken: 'at-3', refreshToken: 'rt-account-B' };
    const switched = await enrichClaudeUsage(status, {
      platform: 'linux',
      cacheDir,
      claudeConfigDir: claudeDir,
      env: {},
      now: BASE_NOW + 40_000,
      readFile,
      fetchImpl,
    });
    expect(apiCallCount).toBe(2);
    expect(switched.quotas?.fiveHour?.usedPercent).toBe(20);

    // 4. Tamper cache timestamp >180s in the future -> rejected & refetched
    const profileHash = hashCacheKey(claudeDir);
    const cacheFile = path.join(cacheDir, 'claude-usage', `usage-${profileHash}.json`);
    const rawCache = JSON.parse(fs.readFileSync(cacheFile, 'utf8')) as Record<string, unknown>;
    rawCache.fetchedAt = BASE_NOW + 40_000 + 300_000; // +300s skew (>180s)
    fs.writeFileSync(cacheFile, JSON.stringify(rawCache), 'utf8');

    const afterSkew = await enrichClaudeUsage(status, {
      platform: 'linux',
      cacheDir,
      claudeConfigDir: claudeDir,
      env: {},
      now: BASE_NOW + 50_000,
      readFile,
      fetchImpl,
    });
    expect(apiCallCount).toBe(3);
    expect(afterSkew.quotas?.fiveHour?.usedPercent).toBe(30);
  });

  it('honors XSTATUSLINE_NO_NETWORK, 30s no-credential backoff, 429 Retry-After, and discards expired windows on stale fallback', async () => {
    const cacheDir = createTempDir('xsl-usage-backoff-');
    const claudeDirA = createTempDir('xsl-usage-nocred-');
    const claudeDirB = createTempDir('xsl-usage-429-');
    const status = makeClaudeStatus();

    // 1. No-credentials 30s backoff prevents repeated keychain/file lookups
    const readMissing = vi.fn(async () => null);
    const fetchNever = vi.fn(async () => new Response('{}', { status: 200 }));
    await enrichClaudeUsage(status, {
      platform: 'linux',
      cacheDir,
      claudeConfigDir: claudeDirA,
      env: {},
      now: BASE_NOW,
      readFile: readMissing,
      fetchImpl: fetchNever,
    });
    expect(readMissing).toHaveBeenCalledTimes(1);
    expect(fetchNever).not.toHaveBeenCalled();

    // Within 30s backoff -> skipped before readFile
    await enrichClaudeUsage(status, {
      platform: 'linux',
      cacheDir,
      claudeConfigDir: claudeDirA,
      env: {},
      now: BASE_NOW + CLAUDE_USAGE_NO_CRED_BACKOFF_MS - 5_000,
      readFile: readMissing,
      fetchImpl: fetchNever,
    });
    expect(readMissing).toHaveBeenCalledTimes(1);

    // Past 30s backoff -> retries lookup
    await enrichClaudeUsage(status, {
      platform: 'linux',
      cacheDir,
      claudeConfigDir: claudeDirA,
      env: {},
      now: BASE_NOW + CLAUDE_USAGE_NO_CRED_BACKOFF_MS + 1_000,
      readFile: readMissing,
      fetchImpl: fetchNever,
    });
    expect(readMissing).toHaveBeenCalledTimes(2);

    // 2. XSTATUSLINE_NO_NETWORK=1 blocks network
    const readValid = async () =>
      JSON.stringify({ claudeAiOauth: { accessToken: 'tok', refreshToken: 'ref-429' } });
    await enrichClaudeUsage(status, {
      platform: 'linux',
      cacheDir,
      claudeConfigDir: claudeDirB,
      env: { XSTATUSLINE_NO_NETWORK: '1' },
      now: BASE_NOW,
      readFile: readValid,
      fetchImpl: fetchNever,
    });
    expect(fetchNever).not.toHaveBeenCalled();

    // 3. Populate cache on profile B where fiveHour expires in 5 min and weekly expires in 4 days
    let mode: 'ok' | '429' = 'ok';
    const fetch429 = vi.fn(async () => {
      if (mode === '429') {
        return new Response('rate limited', {
          status: 429,
          headers: { 'Retry-After': '120' },
        });
      }
      return new Response(
        JSON.stringify({
          five_hour: { utilization: 65, resets_at: new Date(BASE_NOW + 5 * 60_000).toISOString() },
          seven_day: {
            utilization: 22,
            resets_at: new Date(BASE_NOW + 4 * 86_400_000).toISOString(),
          },
          seven_day_sonnet: {
            utilization: 15,
            resets_at: new Date(BASE_NOW + 5 * 60_000).toISOString(),
          },
          seven_day_opus: {
            utilization: 31,
            resets_at: new Date(BASE_NOW + 4 * 86_400_000).toISOString(),
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    await enrichClaudeUsage(status, {
      platform: 'linux',
      cacheDir,
      claudeConfigDir: claudeDirB,
      env: {},
      now: BASE_NOW,
      readFile: readValid,
      fetchImpl: fetch429,
    });
    expect(fetch429).toHaveBeenCalledTimes(1);

    // Advance 10 minutes (> 3m TTL, and fiveHour + sonnet have reset!) -> API returns 429 Retry-After: 120
    mode = '429';
    const tAfter10m = BASE_NOW + 10 * 60_000;
    const staleFallback = await enrichClaudeUsage(status, {
      platform: 'linux',
      cacheDir,
      claudeConfigDir: claudeDirB,
      env: {},
      now: tAfter10m,
      readFile: readValid,
      fetchImpl: fetch429,
    });
    expect(fetch429).toHaveBeenCalledTimes(2);
    // Expired windows (fiveHour & sonnet) MUST be discarded; unexpired windows (weekly & opus) kept!
    expect(staleFallback.quotas?.fiveHour).toBeUndefined();
    expect(staleFallback.quotas?.modelQuotas?.sonnet).toBeUndefined();
    expect(staleFallback.quotas?.weekly?.usedPercent).toBe(22);
    expect(staleFallback.quotas?.modelQuotas?.opus?.usedPercent).toBe(31);

    // Within 120s Retry-After backoff -> zero network calls, still uses pruned stale fallback
    const duringRetryAfter = await enrichClaudeUsage(status, {
      platform: 'linux',
      cacheDir,
      claudeConfigDir: claudeDirB,
      env: {},
      now: tAfter10m + 60_000,
      readFile: readValid,
      fetchImpl: fetch429,
    });
    expect(fetch429).toHaveBeenCalledTimes(2);
    expect(duringRetryAfter.quotas?.weekly?.usedPercent).toBe(22);

    // Verify parseRetryAfterMs supports both delta-seconds and HTTP-date
    expect(parseRetryAfterMs('120', BASE_NOW)).toBe(120_000);
    expect(parseRetryAfterMs(new Date(BASE_NOW + 90_000).toUTCString(), BASE_NOW)).toBe(90_000);

    // Verify pruneExpiredUsageWindows drops extraUsage across UTC month boundary when resetsAt absent
    const nov30 = Date.UTC(2026, 10, 30, 23, 55, 0);
    const dec1 = Date.UTC(2026, 11, 1, 0, 5, 0);
    expect(
      pruneExpiredUsageWindows(
        { extraUsage: { enabled: true, usedUsd: 20, limitUsd: 50, remainingUsd: 30 } },
        nov30,
        dec1,
      ),
    ).toBeNull();
  });

  it('tracks UTC daily extra-usage baseline in daily.json across UTC midnight and 1st-of-month rollover', () => {
    const cacheDir = createTempDir('xsl-daily-');
    const usageDir = path.join(cacheDir, 'claude-usage');
    const acct = 'acct-fingerprint-1';

    // Nov 30, 2026 22:00 UTC: first observation mid-month at $45 -> baseline = $45, today = $0
    const nov30a = Date.UTC(2026, 10, 30, 22, 0, 0);
    expect(updateDailyExtraUsageBaseline(usageDir, acct, 45, nov30a)).toBe(0);

    // Nov 30, 2026 23:30 UTC: total climbs to $48.25 -> today = $3.25
    const nov30b = Date.UTC(2026, 10, 30, 23, 30, 0);
    expect(updateDailyExtraUsageBaseline(usageDir, acct, 48.25, nov30b)).toBe(3.25);

    // Dec 1, 2026 00:15 UTC (1st of new month UTC): resets baseline to $0!
    // Total is $1.50 -> today = $1.50
    const dec01a = Date.UTC(2026, 11, 1, 0, 15, 0);
    expect(updateDailyExtraUsageBaseline(usageDir, acct, 1.5, dec01a)).toBe(1.5);

    // Dec 1, 2026 18:00 UTC: total climbs to $4.00 -> today = $4.00
    const dec01b = Date.UTC(2026, 11, 1, 18, 0, 0);
    expect(updateDailyExtraUsageBaseline(usageDir, acct, 4.0, dec01b)).toBe(4.0);

    // Dec 2, 2026 02:00 UTC (UTC midnight rollover within month): carries Dec 1's $4.00!
    // Total is $6.75 -> today = $2.75
    const dec02a = Date.UTC(2026, 11, 2, 2, 0, 0);
    expect(updateDailyExtraUsageBaseline(usageDir, acct, 6.75, dec02a)).toBe(2.75);

    // Dec 2, 2026 10:00 UTC: total is $9.00 -> today = $5.00
    const dec02b = Date.UTC(2026, 11, 2, 10, 0, 0);
    expect(updateDailyExtraUsageBaseline(usageDir, acct, 9.0, dec02b)).toBe(5.0);

    expect(fs.existsSync(path.join(usageDir, 'daily.json'))).toBe(true);

    // Verify calendar-day and weekday budget helpers
    // Dec 2, 2026 (Wed): 30 calendar days left incl. today; 22 weekdays left incl. today
    expect(countRemainingUtcDaysInMonth(dec02b)).toBe(30);
    expect(countRemainingUtcWeekdaysInMonth(dec02b)).toBe(22);
    expect(computeExtraUsageDailyBudget(90, dec02b)).toBe(3);
    expect(computeExtraUsageDailyBudget(90, dec02b, { weekdaysOnly: true })).toBe(4.09);

    // Weekend end-of-month edge case: Oct 31, 2026 (Saturday) -> 0 weekdays left, divisor clamps to 1
    const oct31Sat = Date.UTC(2026, 9, 31, 12, 0, 0);
    expect(countRemainingUtcDaysInMonth(oct31Sat)).toBe(1);
    expect(countRemainingUtcWeekdaysInMonth(oct31Sat)).toBe(0);
    expect(computeExtraUsageDailyBudget(12.5, oct31Sat, { weekdaysOnly: true })).toBe(12.5);
  });

  it('preserves active native fiveHour/weekly under 3m idle and refreshes when idle > 3 min', async () => {
    const cacheDir = createTempDir('xsl-idle-cache-');
    const claudeDir = createTempDir('xsl-idle-cfg-');
    const transcriptFile = path.join(cacheDir, 'transcript.jsonl');
    fs.writeFileSync(transcriptFile, '{"type":"user"}\n', 'utf8');

    const readFile = async () =>
      JSON.stringify({ claudeAiOauth: { accessToken: 'at', refreshToken: 'rt-idle' } });
    const fetchImpl = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            five_hour: { utilization: 77, resets_at: new Date(BASE_NOW + 7_200_000).toISOString() },
            seven_day: {
              utilization: 55,
              resets_at: new Date(BASE_NOW + 4 * 86_400_000).toISOString(),
            },
            seven_day_sonnet: {
              utilization: 18,
              resets_at: new Date(BASE_NOW + 4 * 86_400_000).toISOString(),
            },
            extra_usage: { is_enabled: true, monthly_limit: 10000, used_credits: 1000 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    );

    const statusWithNative = makeClaudeStatus({
      transcript_path: transcriptFile,
      rate_limits: {
        five_hour: { used_percentage: 25, resets_at: Math.floor((BASE_NOW + 7_200_000) / 1000) },
        seven_day: {
          used_percentage: 15,
          resets_at: Math.floor((BASE_NOW + 4 * 86_400_000) / 1000),
        },
      },
    });

    // Active session (idleMs = 60s <= 3m): keeps native fiveHour (25%) & weekly (15%), adds extraUsage & sonnet
    const active = await enrichClaudeUsage(statusWithNative, {
      platform: 'linux',
      cacheDir,
      claudeConfigDir: claudeDir,
      env: {},
      now: BASE_NOW,
      idleMs: 60_000,
      readFile,
      fetchImpl,
    });
    expect(active.quotas?.fiveHour?.usedPercent).toBe(25);
    expect(active.quotas?.weekly?.usedPercent).toBe(15);
    expect(active.quotas?.modelQuotas?.sonnet?.usedPercent).toBe(18);
    expect(active.quotas?.extraUsage?.enabled).toBe(true);
    expect(active.quotas?.extraUsage?.usedUsd).toBe(10);
    expect(active.quotas?.extraUsage?.dailyBudgetUsd).toBe(
      computeExtraUsageDailyBudget(90, BASE_NOW),
    );

    // Idle > 3 minutes: refreshes fiveHour (77%) & weekly (55%) from API/cache
    const idle = await enrichClaudeUsage(statusWithNative, {
      platform: 'linux',
      cacheDir,
      claudeConfigDir: claudeDir,
      env: {},
      now: BASE_NOW + CLAUDE_USAGE_CACHE_TTL_MS - 10_000,
      idleMs: 4 * 60_000,
      readFile,
      fetchImpl,
    });
    expect(idle.quotas?.fiveHour?.usedPercent).toBe(77);
    expect(idle.quotas?.weekly?.usedPercent).toBe(55);

    // Transcript mtime > 3 minutes old triggers idle refresh automatically when idleMs omitted
    const staleMtimeSec = Math.floor((BASE_NOW - 5 * 60_000) / 1_000);
    fs.utimesSync(transcriptFile, staleMtimeSec, staleMtimeSec);
    const idleFromMtime = await enrichClaudeUsage(statusWithNative, {
      platform: 'linux',
      cacheDir,
      claudeConfigDir: claudeDir,
      env: {},
      now: BASE_NOW + 10_000,
      readFile,
      fetchImpl,
    });
    expect(idleFromMtime.quotas?.fiveHour?.usedPercent).toBe(77);
    expect(idleFromMtime.quotas?.weekly?.usedPercent).toBe(55);

    // Separate CLAUDE_CONFIG_DIR profile uses isolated cache & backoff files and sends auth header
    const otherProfile = createTempDir('xsl-other-profile-');
    const seenAuthHeaders: string[] = [];
    const fetchProfile2 = vi.fn(async (_url: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      seenAuthHeaders.push(headers.get('authorization') ?? '');
      expect(headers.get('anthropic-beta')).toBe('oauth-2025-04-20');
      return new Response(
        JSON.stringify({
          five_hour: { utilization: 9, resets_at: new Date(BASE_NOW + 7_200_000).toISOString() },
          extra_usage: { is_enabled: false },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });
    const otherResult = await enrichClaudeUsage(makeClaudeStatus(), {
      platform: 'linux',
      cacheDir,
      claudeConfigDir: otherProfile,
      env: {},
      now: BASE_NOW,
      readFile: async () => JSON.stringify({ claudeAiOauth: { accessToken: 'tok-profile-2' } }),
      fetchImpl: fetchProfile2,
    });
    expect(seenAuthHeaders).toEqual(['Bearer tok-profile-2']);
    expect(otherResult.quotas?.fiveHour?.usedPercent).toBe(9);
    expect(otherResult.quotas?.extraUsage).toEqual({ enabled: false, currency: 'USD' });

    // Non-Claude harness is returned unchanged
    const codexStatus = getMockStatusContext('codex', { now: BASE_NOW });
    expect(
      await enrichClaudeUsage(codexStatus, {
        platform: 'linux',
        cacheDir,
        claudeConfigDir: claudeDir,
        env: {},
        now: BASE_NOW,
        readFile,
        fetchImpl,
      }),
    ).toBe(codexStatus);
  });
});
