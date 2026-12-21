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
  enrichClaudeSessionRegistryName,
  enrichClaudeSettings,
  getClaudeConfigDir,
  readClaudeLayeredSettings,
  readClaudeLocalAccountEmail,
  readClaudeLocalGlobalConfig,
  readClaudeSessionRegistryName,
  resolveClaudeUsableContextRatio,
} from '../src/enrichers/claude-settings.js';
import {
  CLAUDE_STATUS_CACHE_TTL_MS,
  CLAUDE_STATUS_ERROR_BACKOFF_MS,
  CLAUDE_STATUS_INCIDENTS_URL,
  CLAUDE_STATUS_STALE_TTL_MS,
  CLAUDE_STATUS_SUMMARY_URL,
  computeClaudeStatusHistory,
  enrichClaudeStatus,
} from '../src/enrichers/claude-status.js';
import {
  FIVE_HOUR_WINDOW_MS,
  SEVEN_DAY_WINDOW_MS,
  USAGE_HISTORY_MIN_SAMPLE_INTERVAL_MS,
  computeWeeklyLimitEtaMs,
  getUsageHistoryFilePath,
  getUsageHistoryProfileHash,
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
  it('reads accountEmail from a .claude.json larger than 2 MiB and caches the extracted fields', () => {
    const homeDir = createTempDir('xsl-big-claude-json-');
    const cacheDir = createTempDir('xsl-big-claude-json-cache-');
    const projects: Record<string, unknown> = {};
    for (let i = 0; i < 400; i += 1) {
      projects[`/work/project-${i}`] = { history: ['x'.repeat(8 * 1024)] };
    }
    const claudeJsonPath = path.join(homeDir, '.claude.json');
    writeJson(claudeJsonPath, {
      projects,
      autoCompactEnabled: false,
      oauthAccount: { emailAddress: 'big@example.com' },
    });
    expect(fs.statSync(claudeJsonPath).size).toBeGreaterThan(2 * 1024 * 1024);

    const env = { HOME: homeDir };
    expect(readClaudeLocalGlobalConfig({ env, cacheDir })).toEqual({
      accountEmail: 'big@example.com',
      autoCompactEnabled: false,
    });
    const cacheFiles = fs
      .readdirSync(cacheDir)
      .filter((name) => name.startsWith('claude-global-config-'));
    expect(cacheFiles).toHaveLength(1);

    // An unchanged file is served from the field cache (proved by corrupting the cached value).
    const cachePath = path.join(cacheDir, cacheFiles[0]!);
    const envelope = JSON.parse(fs.readFileSync(cachePath, 'utf8')) as {
      value: Record<string, unknown>;
    };
    envelope.value = { accountEmail: 'cached@example.com' };
    fs.writeFileSync(cachePath, JSON.stringify(envelope), 'utf8');
    expect(readClaudeLocalGlobalConfig({ env, cacheDir }).accountEmail).toBe('cached@example.com');

    // A rewritten file (new size/mtime) is parsed again.
    writeJson(claudeJsonPath, { projects, oauthAccount: { emailAddress: 'new@example.com' } });
    expect(readClaudeLocalGlobalConfig({ env, cacheDir }).accountEmail).toBe('new@example.com');

    // Explicit homeDir overrides (no cacheDir) still read large files, without disk caching.
    expect(readClaudeLocalAccountEmail({ env: {}, homeDir })).toBe('new@example.com');
  });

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
    // Capped at maxTokens (200k): (200k / 200k) * 0.8 = 0.8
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

  it('prevents double-division on Claude 2.1+ auto-compact scaled used_percentage and supports settings.env + byModel/auto', () => {
    const root = createTempDir('xsl-claude-21-ctx-');
    const homeDir = path.join(root, 'home');
    const claudeDir = path.join(homeDir, '.claude');
    const projectDir = path.join(root, 'project');

    // 1. Claude Code 2.1+ computes `used_percentage` against autoCompactWindow (200k) while
    //    reporting full `context_window_size: 1_000_000`. With 80k tokens, payload has
    //    used_percentage: 40 (80k / 200k). `usablePercent` MUST be 50% (80k / 160k), NOT 100%!
    const cc21Payload = makeClaudeStatus({
      cwd: projectDir,
      workspace: { current_dir: projectDir, project_dir: projectDir },
      model: { id: 'claude-opus-4-6[1m]', display_name: 'Claude Opus 4.6 (1M context)' },
      context_window: {
        context_window_size: 1_000_000,
        used_percentage: 40,
        remaining_percentage: 60,
        current_usage: { input_tokens: 1_000, cache_read_input_tokens: 79_000 },
      },
    });
    const cc21Enriched = enrichClaudeSettings(cc21Payload, {
      env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '200k' },
      homeDir,
    });
    expect(cc21Enriched.contextWindow?.usablePercent).toBe(50);

    // 2. Server/model-default auto-compact window (no local autoCompactWindow configured):
    //    200k tokens on 1M window with server 500k compact window -> payload used_percentage: 40.
    //    Preserves server-scaled percentage so usablePercent = 40 / 80 * 100 = 50%.
    const cc21ServerWindow = makeClaudeStatus({
      cwd: projectDir,
      workspace: { current_dir: projectDir, project_dir: projectDir },
      model: { id: 'claude-sonnet-5', display_name: 'Sonnet 5' },
      context_window: {
        context_window_size: 1_000_000,
        used_percentage: 40,
        remaining_percentage: 60,
        current_usage: { input_tokens: 200_000 },
      },
    });
    expect(
      enrichClaudeSettings(cc21ServerWindow, { env: {}, homeDir }).contextWindow?.usablePercent,
    ).toBe(50);

    // 3. When tokenUsedPercent & payloadUsedPercent agree within integer rounding (<= 1%),
    //    prefers exact tokenUsedPercent (8_800 / 1M = 0.88% -> 1.1% usable, not 1% -> 1.3%).
    const cc21Rounding = makeClaudeStatus({
      cwd: projectDir,
      workspace: { current_dir: projectDir, project_dir: projectDir },
      context_window: {
        context_window_size: 1_000_000,
        used_percentage: 1,
        current_usage: { input_tokens: 8_800 },
      },
    });
    expect(
      enrichClaudeSettings(cc21Rounding, { env: {}, homeDir }).contextWindow?.usablePercent,
    ).toBe(1.1);

    // 4. settings.json `env` block fallback + process env override (including falsy '0')
    writeJson(path.join(claudeDir, 'settings.json'), {
      env: {
        DISABLE_AUTO_COMPACT: '1',
        CLAUDE_CODE_AUTO_COMPACT_WINDOW: '400k',
        CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '50',
      },
    });
    expect(resolveClaudeUsableContextRatio(1_000_000, projectDir, { env: {}, homeDir })).toBe(1);
    // Process env DISABLE_AUTO_COMPACT='0' overrides settings.env '1' -> applies 400k & 50% from settings.env
    expect(
      resolveClaudeUsableContextRatio(1_000_000, projectDir, {
        env: { DISABLE_AUTO_COMPACT: '0' },
        homeDir,
      }),
    ).toBeCloseTo(0.2, 6);

    // 5. Object-shaped `autoCompactWindow: { default, byModel }` + `"auto"` reset across layers
    writeJson(path.join(claudeDir, 'settings.json'), {
      autoCompactWindow: {
        default: '400k',
        byModel: {
          'claude-opus-4-6': '200k',
          'claude-sonnet-4-6': '300k',
        },
      },
    });
    writeJson(path.join(projectDir, '.claude', 'settings.json'), {
      autoCompactWindow: {
        byModel: {
          'claude-opus-4-6': 'auto',
        },
      },
    });
    // Opus 4.6 was explicitly reset to "auto" in project layer -> does NOT fall back to 400k default!
    expect(
      resolveClaudeUsableContextRatio(1_000_000, projectDir, {
        env: {},
        homeDir,
        modelId: 'claude-opus-4-6[1m]',
      }),
    ).toBeCloseTo(0.8, 6);
    // Sonnet 4.6 still matches user layer byModel = 300k -> (300k / 1M) * 0.8 = 0.24
    expect(
      resolveClaudeUsableContextRatio(1_000_000, projectDir, {
        env: {},
        homeDir,
        modelId: 'claude-sonnet-4-6-20260101',
      }),
    ).toBeCloseTo(0.24, 6);
    // Unknown model uses user layer default = 400k -> (400k / 1M) * 0.8 = 0.32
    expect(
      resolveClaudeUsableContextRatio(1_000_000, projectDir, {
        env: {},
        homeDir,
        modelId: 'claude-haiku-4-5',
      }),
    ).toBeCloseTo(0.32, 6);
    // Higher-layer top-level `"auto"` resets lower-layer default
    writeJson(path.join(projectDir, '.claude', 'settings.local.json'), {
      autoCompactWindow: 'auto',
    });
    expect(
      resolveClaudeUsableContextRatio(1_000_000, projectDir, {
        env: {},
        homeDir,
        modelId: 'claude-haiku-4-5',
      }),
    ).toBeCloseTo(0.8, 6);

    // 6. remainingPercent-only contextWindow fallback in enrichClaudeSettings
    const remOnlyStatus = {
      ...makeClaudeStatus({
        cwd: projectDir,
        workspace: { current_dir: projectDir, project_dir: projectDir },
      }),
      contextWindow: {
        maxTokens: 200_000,
        remainingPercent: 60,
      },
    };
    const remEnriched = enrichClaudeSettings(remOnlyStatus, {
      env: { DISABLE_AUTO_COMPACT: '1' },
      homeDir,
    });
    expect(remEnriched.contextWindow?.usablePercent).toBe(40);
  });

  it('supports official Claude 2.1+ modelSettings.<model>.autoCompactWindow, Bedrock/Vertex canonicalization, ALn precedence, legacy .claude.json, and synthetic-token rescaling', () => {
    const root = createTempDir('xsl-claude-21-real-');
    const homeDir = path.join(root, 'home');
    const claudeDir = path.join(homeDir, '.claude');
    const projectDir = path.join(root, 'project');

    // 1. Real Claude Code 2.1+ on-disk schema (`modelSettings.<model>.autoCompactWindow`)
    //    overrides top-level `autoCompactWindow` in the same file, including Bedrock/Vertex IDs
    writeJson(path.join(claudeDir, 'settings.json'), {
      autoCompactWindow: 400_000,
      modelSettings: {
        'claude-opus-4-6': { autoCompactWindow: 200_000 },
        'claude-sonnet-4-5': { autoCompactWindow: 'auto' },
        'claude-opus-4': { autoCompactWindow: 300_000 },
      },
    });
    // Bedrock cross-region & ARN spellings match `claude-opus-4-6` -> (200k / 1M) * 0.8 = 0.16
    for (const bedrockId of [
      'us.anthropic.claude-opus-4-6-20260101-v1:0',
      'eu.anthropic.claude-opus-4-6-v1:0[1m]',
      'arn:aws:bedrock:us-east-1:123456789012:inference-profile/global.anthropic.claude-opus-4-6-v1:0',
      'claude-opus-4-6@20260101',
    ]) {
      expect(
        resolveClaudeUsableContextRatio(1_000_000, projectDir, {
          env: {},
          homeDir,
          modelId: bedrockId,
        }),
      ).toBeCloseTo(0.16, 6);
    }
    // Vertex dated Sonnet 4.5 matches explicit `"auto"` reset -> does NOT fall back to 400k top-level!
    expect(
      resolveClaudeUsableContextRatio(1_000_000, projectDir, {
        env: {},
        homeDir,
        modelId: 'claude-sonnet-4-5@20250929',
      }),
    ).toBeCloseTo(0.8, 6);
    // Prefix boundary protection: `claude-opus-4` must NOT match `claude-opus-40` (falls back to 400k)
    expect(
      resolveClaudeUsableContextRatio(1_000_000, projectDir, {
        env: {},
        homeDir,
        modelId: 'claude-opus-40',
      }),
    ).toBeCloseTo(0.32, 6);

    // 2. Higher-layer variant spelling (`claude-opus-4-6[1m]`) beats lower-layer canonical key
    writeJson(path.join(projectDir, '.claude', 'settings.json'), {
      modelSettings: {
        'claude-opus-4-6[1m]': { autoCompactWindow: 500_000 },
      },
    });
    expect(
      resolveClaudeUsableContextRatio(1_000_000, projectDir, {
        env: {},
        homeDir,
        modelId: 'claude-opus-4-6',
      }),
    ).toBeCloseTo(0.4, 6);

    // 3. Cross-layer ALn() precedence: higher-layer top-level `autoCompactWindow` supersedes
    //    lower-layer `modelSettings` overrides (while keeping its own layer's `modelSettings`)
    writeJson(path.join(projectDir, '.claude', 'settings.local.json'), {
      autoCompactWindow: 600_000,
      modelSettings: {
        'claude-sonnet-4-6': { autoCompactWindow: 250_000 },
      },
    });
    // Lower-layer opus 500k/200k is superseded by project.local top-level 600k -> (600k/1M)*0.8 = 0.48
    expect(
      resolveClaudeUsableContextRatio(1_000_000, projectDir, {
        env: {},
        homeDir,
        modelId: 'claude-opus-4-6',
      }),
    ).toBeCloseTo(0.48, 6);
    // Same-layer sonnet 250k wins over project.local top-level 600k -> (250k/1M)*0.8 = 0.2
    expect(
      resolveClaudeUsableContextRatio(1_000_000, projectDir, {
        env: {},
        homeDir,
        modelId: 'claude-sonnet-4-6',
      }),
    ).toBeCloseTo(0.2, 6);

    // 4. 2M window (`[2m]`) does not prematurely cap CLAUDE_CODE_AUTO_COMPACT_WINDOW at 1M
    expect(
      resolveClaudeUsableContextRatio(2_000_000, projectDir, {
        env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '1.5M' },
        homeDir,
      }),
    ).toBeCloseTo(0.6, 6);

    // 5. Legacy `~/.claude.json` top-level `autoCompactEnabled: false` fallback when settings*.json omits it
    const legacyHome = path.join(root, 'legacy-home');
    const legacyProj = path.join(root, 'legacy-proj');
    writeJson(path.join(legacyHome, '.claude.json'), {
      autoCompactEnabled: false,
      oauthAccount: { emailAddress: 'legacy@example.com' },
    });
    expect(
      resolveClaudeUsableContextRatio(200_000, legacyProj, { env: {}, homeDir: legacyHome }),
    ).toBe(1);
    // settings.json explicit `autoCompactEnabled: true` overrides legacy `.claude.json`
    writeJson(path.join(legacyProj, '.claude', 'settings.json'), {
      autoCompactEnabled: true,
    });
    expect(
      resolveClaudeUsableContextRatio(200_000, legacyProj, { env: {}, homeDir: legacyHome }),
    ).toBeCloseTo(0.8, 6);

    // 6. Claude 2.1+ payload WITHOUT `current_usage` (`usedTokensSynthetic: true`) + autoCompactWindow:
    //    does NOT double-divide `used_percentage: 40` to 100%, and rescales synthetic `usedTokens` to 80k
    const syntheticHome = path.join(root, 'synth-home');
    const syntheticProj = path.join(root, 'synth-proj');
    writeJson(path.join(syntheticProj, '.claude', 'settings.json'), {
      modelSettings: {
        'claude-opus-4-6': { autoCompactWindow: 200_000 },
      },
    });
    const cc21NoCurrentUsage = makeClaudeStatus({
      version: '2.1.337',
      cwd: syntheticProj,
      workspace: { current_dir: syntheticProj, project_dir: syntheticProj },
      model: { id: 'claude-opus-4-6[1m]', display_name: 'Claude Opus 4.6 (1M context)' },
      context_window: {
        context_window_size: 1_000_000,
        used_percentage: 40,
        remaining_percentage: 60,
        current_usage: null,
      },
    });
    const cc21SynthEnriched = enrichClaudeSettings(cc21NoCurrentUsage, {
      env: {},
      homeDir: syntheticHome,
    });
    expect(cc21SynthEnriched.contextWindow?.usedTokens).toBe(80_000);
    expect(cc21SynthEnriched.contextWindow?.usablePercent).toBe(50);

    // Pre-2.1 Claude (`version: '2.0.70'`) without `current_usage` keeps full-window semantics
    const cc20NoCurrentUsage = makeClaudeStatus({
      version: '2.0.70',
      cwd: syntheticProj,
      workspace: { current_dir: syntheticProj, project_dir: syntheticProj },
      model: { id: 'claude-opus-4-6[1m]', display_name: 'Claude Opus 4.6 (1M context)' },
      context_window: {
        context_window_size: 1_000_000,
        used_percentage: 8,
        current_usage: null,
      },
    });
    const cc20Enriched = enrichClaudeSettings(cc20NoCurrentUsage, {
      env: {},
      homeDir: syntheticHome,
    });
    expect(cc20Enriched.contextWindow?.usedTokens).toBe(80_000);
    expect(cc20Enriched.contextWindow?.usablePercent).toBe(50);
  });

  it('preserves exact-canonical specificity within autoCompactWindow.byModel while keeping modelSettings higher priority', () => {
    const root = createTempDir('xsl-claude-bymodel-prio-');
    const homeDir = path.join(root, 'home');

    // 1. Variant key listed BEFORE exact canonical key inside `autoCompactWindow.byModel` -> exact wins
    const projVariantFirst = path.join(root, 'proj-variant-first');
    writeJson(path.join(projVariantFirst, '.claude', 'settings.json'), {
      autoCompactWindow: {
        byModel: {
          'claude-opus-4-6[1m]': 300_000,
          'claude-opus-4-6': 200_000,
        },
      },
    });
    expect(
      readClaudeLayeredSettings(projVariantFirst, { env: {}, homeDir }).autoCompactWindowByModel,
    ).toEqual({ 'claude-opus-4-6': 200_000 });

    // 2. Exact canonical key listed BEFORE variant key inside `autoCompactWindow.byModel` -> exact still wins
    const projExactFirst = path.join(root, 'proj-exact-first');
    writeJson(path.join(projExactFirst, '.claude', 'settings.json'), {
      autoCompactWindow: {
        byModel: {
          'claude-opus-4-6': 200_000,
          'claude-opus-4-6[1m]': 300_000,
        },
      },
    });
    expect(
      readClaudeLayeredSettings(projExactFirst, { env: {}, homeDir }).autoCompactWindowByModel,
    ).toEqual({ 'claude-opus-4-6': 200_000 });

    // 3. Exact canonical `'auto'` reset listed AFTER variant key inside `autoCompactWindow.byModel` -> reset wins
    const projAutoReset = path.join(root, 'proj-auto-reset');
    writeJson(path.join(projAutoReset, '.claude', 'settings.json'), {
      autoCompactWindow: {
        byModel: {
          'claude-opus-4-6[1m]': 300_000,
          'claude-opus-4-6': 'auto',
        },
      },
    });
    expect(
      readClaudeLayeredSettings(projAutoReset, { env: {}, homeDir }).autoCompactWindowByModel,
    ).toBeUndefined();

    // 4. Official `modelSettings` variant key STILL beats `autoCompactWindow.byModel` exact canonical key
    const projModelSettingsWins = path.join(root, 'proj-model-settings-wins');
    writeJson(path.join(projModelSettingsWins, '.claude', 'settings.json'), {
      modelSettings: {
        'claude-opus-4-6[1m]': { autoCompactWindow: 250_000 },
      },
      autoCompactWindow: {
        byModel: {
          'claude-opus-4-6': 200_000,
        },
      },
    });
    expect(
      readClaudeLayeredSettings(projModelSettingsWins, { env: {}, homeDir })
        .autoCompactWindowByModel,
    ).toEqual({ 'claude-opus-4-6': 250_000 });
  });

  it('resolves Claude derived session names from <claudeDir>/sessions/*.json without clobbering existing names', () => {
    const root = createTempDir('xsl-claude-sessions-reg-');
    const homeDir = path.join(root, 'home');
    const sessionsDir = path.join(homeDir, '.claude', 'sessions');
    fs.mkdirSync(sessionsDir, { recursive: true });

    writeJson(path.join(sessionsDir, '1001.json'), {
      pid: 1001,
      sessionId: 'sess-alpha',
      name: 'xstatusline-old',
      nameSource: 'derived',
      startedAt: 1_700_000_000_000,
    });
    writeJson(path.join(sessionsDir, '1002.json'), {
      pid: 1002,
      sessionId: 'sess-alpha',
      name: 'xstatusline-f2',
      nameSource: 'derived',
      startedAt: 1_700_000_100_000,
    });
    writeJson(path.join(sessionsDir, '1003.json'), {
      pid: 1003,
      sessionId: 'sess-beta',
      name: 'haowang-8e',
      nameSource: 'derived',
      startedAt: 1_700_000_200_000,
    });
    fs.writeFileSync(path.join(sessionsDir, 'bad.json'), '{invalid-json', 'utf8');

    expect(readClaudeSessionRegistryName('sess-alpha', { env: {}, homeDir })).toBe(
      'xstatusline-f2',
    );
    expect(readClaudeSessionRegistryName('sess-beta', { env: {}, homeDir })).toBe('haowang-8e');
    expect(readClaudeSessionRegistryName('sess-missing', { env: {}, homeDir })).toBeUndefined();

    // Honors CLAUDE_CONFIG_DIR override
    const customDir = path.join(root, 'custom-claude');
    writeJson(path.join(customDir, 'sessions', '2001.json'), {
      pid: 2001,
      sessionId: 'sess-custom',
      name: 'custom-profile-9a',
      nameSource: 'derived',
    });
    const statusCustom = makeClaudeStatus({ session_id: 'sess-custom' });
    expect(
      enrichClaudeSessionRegistryName(statusCustom, {
        env: { CLAUDE_CONFIG_DIR: customDir },
        homeDir,
      }).session.name,
    ).toBe('custom-profile-9a');

    // Never clobbers an already-set session.name
    const statusNamed = makeClaudeStatus({
      session_id: 'sess-alpha',
      session_name: 'Existing Transcript Title',
    });
    expect(enrichClaudeSessionRegistryName(statusNamed, { env: {}, homeDir }).session.name).toBe(
      'Existing Transcript Title',
    );

    // Non-Claude harness is returned unchanged
    const agyStatus = getMockStatusContext('agy', { now: BASE_NOW });
    expect(enrichClaudeSessionRegistryName(agyStatus, { env: {}, homeDir })).toBe(agyStatus);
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

  it('persists lastAttemptAt on failed fetches and enforces a 60s failure backoff window', async () => {
    const cacheDir = createTempDir('xsl-status-backoff-');
    const baseStatus = makeClaudeStatus();
    let shouldFail = true;

    const fetchImpl = vi.fn(async (url: string) => {
      if (shouldFail) {
        throw new Error('ENETUNREACH');
      }
      if (url === CLAUDE_STATUS_SUMMARY_URL) {
        return new Response(
          JSON.stringify({
            status: { indicator: 'none', description: 'All Systems Operational' },
            incidents: [],
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ incidents: [] }), { status: 200 });
    });

    // 1. Cold failure -> writes lastAttemptAt, returns { indicator: '?' }
    const fail1 = await enrichClaudeStatus(baseStatus, {
      cacheDir,
      now: BASE_NOW,
      env: {},
      fetchImpl,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(fail1.harness.serviceStatus).toEqual({ indicator: '?' });

    // 2. Retry 5s later (within 60s backoff) -> skips fetch completely, returns '?' immediately
    const fail2 = await enrichClaudeStatus(baseStatus, {
      cacheDir,
      now: BASE_NOW + 5_000,
      env: {},
      fetchImpl,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(fail2.harness.serviceStatus).toEqual({ indicator: '?' });

    // 3. Retry at +60s (past backoff) -> retries live and recovers
    shouldFail = false;
    const recovered = await enrichClaudeStatus(baseStatus, {
      cacheDir,
      now: BASE_NOW + CLAUDE_STATUS_ERROR_BACKOFF_MS,
      env: {},
      fetchImpl,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(4);
    expect(recovered.harness.serviceStatus?.indicator).toBe('none');
    expect(recovered.harness.serviceStatus?.stale).toBe(false);

    // 4. Stale cache (<60m) with subsequent failure preserves fetchedAt/data + backs off 60s
    const tStale = BASE_NOW + CLAUDE_STATUS_ERROR_BACKOFF_MS + CLAUDE_STATUS_CACHE_TTL_MS + 10_000;
    shouldFail = true;
    const staleFail = await enrichClaudeStatus(baseStatus, {
      cacheDir,
      now: tStale,
      env: {},
      fetchImpl,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(6);
    expect(staleFail.harness.serviceStatus?.stale).toBe(true);
    expect(staleFail.harness.serviceStatus?.indicator).toBe('none');

    // 5s later: skips live fetch and still serves preserved stale cache immediately
    const staleBackedOff = await enrichClaudeStatus(baseStatus, {
      cacheDir,
      now: tStale + 5_000,
      env: {},
      fetchImpl,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(6);
    expect(staleBackedOff.harness.serviceStatus?.stale).toBe(true);
    expect(staleBackedOff.harness.serviceStatus?.indicator).toBe('none');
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

  it('isolates 5h history profile hashes across harnesses, accounts, profiles, and AGY model families without leaking PII', () => {
    const cacheDir = createTempDir('xsl-history-scope-cache-');
    const homeDir = createTempDir('xsl-history-scope-home-');
    const claudeDir = path.join(homeDir, '.claude');
    const env: NodeJS.ProcessEnv = { HOME: homeDir, CLAUDE_CONFIG_DIR: claudeDir };

    // Backward-compatible default: unscoped direct call matches default Claude profile without accountEmail
    const unscopedPath = getUsageHistoryFilePath({ cacheDir, env });
    const claudeDefaultHash = getUsageHistoryProfileHash(
      { harness: { id: 'claude', displayName: 'Claude Code' } },
      { env },
    );
    expect(getUsageHistoryFilePath({ cacheDir, profileHash: claudeDefaultHash })).toBe(
      unscopedPath,
    );

    // Cross-harness hashes never collide with Claude or each other
    const codexDefaultHash = getUsageHistoryProfileHash(
      {
        harness: { id: 'codex', displayName: 'Codex CLI' },
        quotas: { fiveHour: { label: 'Codex', usedPercent: 10 } },
      },
      { env },
    );
    const codexWorkHash = getUsageHistoryProfileHash(
      {
        harness: { id: 'codex', displayName: 'Codex CLI', profile: 'work' },
        quotas: { fiveHour: { label: 'Codex', usedPercent: 10 } },
      },
      { env },
    );
    const codexSparkHash = getUsageHistoryProfileHash(
      {
        harness: { id: 'codex', displayName: 'Codex CLI' },
        quotas: { fiveHour: { label: 'GPT-5.3-Codex-Spark', usedPercent: 10 } },
      },
      { env },
    );
    const claudeAliceHash = getUsageHistoryProfileHash(
      {
        harness: {
          id: 'claude',
          displayName: 'Claude Code',
          accountEmail: 'Alice@Example.com',
        },
      },
      { env },
    );
    const claudeBobHash = getUsageHistoryProfileHash(
      {
        harness: {
          id: 'claude',
          displayName: 'Claude Code',
          accountEmail: 'bob@example.com',
        },
      },
      { env },
    );
    const agyGeminiHash = getUsageHistoryProfileHash(
      {
        harness: { id: 'agy', displayName: 'AGY', accountEmail: 'alice@example.com' },
        model: { id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' },
      },
      { env },
    );
    const agyClaudeHash = getUsageHistoryProfileHash(
      {
        harness: { id: 'agy', displayName: 'AGY', accountEmail: 'alice@example.com' },
        model: { id: 'claude-opus-5-5', displayName: 'Claude Opus 5.5' },
      },
      { env },
    );
    const grokHash = getUsageHistoryProfileHash(
      { harness: { id: 'grok', displayName: 'Grok CLI' } },
      { env },
    );

    const allHashes = [
      claudeDefaultHash,
      codexDefaultHash,
      codexWorkHash,
      codexSparkHash,
      claudeAliceHash,
      claudeBobHash,
      agyGeminiHash,
      agyClaudeHash,
      grokHash,
    ];
    expect(new Set(allHashes).size).toBe(allHashes.length);

    // Case-insensitive email normalization produces identical hash & never embeds plaintext email/profile
    expect(
      getUsageHistoryProfileHash(
        {
          harness: {
            id: 'claude',
            displayName: 'Claude Code',
            accountEmail: 'alice@example.com',
          },
        },
        { env },
      ),
    ).toBe(claudeAliceHash);

    for (const h of allHashes) {
      expect(h).toMatch(/^[0-9a-f]{24}$/);
      expect(h.toLowerCase()).not.toContain('alice');
      expect(h.toLowerCase()).not.toContain('work');
    }

    // Unsafe explicit profileHash cannot escape USAGE_HISTORY_SUBDIR
    const safeEscaped = getUsageHistoryFilePath({ cacheDir, profileHash: '../../etc/passwd' });
    expect(path.dirname(safeEscaped)).toBe(path.join(path.resolve(cacheDir), 'usage-history'));
    expect(path.basename(safeEscaped)).toMatch(/^session-usage-history-[0-9a-f]{24}\.json$/);
  });

  it('throttles redundant sample appends under 1 Hz polling so the 30m rolling window never collapses and avoids disk churn', () => {
    const cacheDir = createTempDir('xsl-history-throttle-cache-');
    const profileHash = 'throttle-1hz-profile';
    const blockStart = BASE_NOW;
    const resetsAt = blockStart + FIVE_HOUR_WINDOW_MS;
    const historyFile = getUsageHistoryFilePath({ cacheDir, profileHash });

    // Simulate 30 minutes of 1 Hz polling starting at +30m into the 5h block,
    // with usedPercent climbing linearly from 20% to 50% (1%/min = 0.01667%/s).
    const pollStart = blockStart + 30 * 60_000;
    let lastResult = recordAndForecastFiveHourBlock(
      { label: '5h', usedPercent: 20, resetsAt, windowSeconds: 18_000 },
      { cacheDir, profileHash, now: pollStart },
    );

    const writeSpy = vi.spyOn(fs, 'writeFileSync');
    try {
      // Sub-interval calls (< 15s) with unchanged or changed usedPercent do NOT rewrite disk
      recordAndForecastFiveHourBlock(
        { label: '5h', usedPercent: 20, resetsAt, windowSeconds: 18_000 },
        { cacheDir, profileHash, now: pollStart + 5_000 },
      );
      recordAndForecastFiveHourBlock(
        { label: '5h', usedPercent: 21, resetsAt, windowSeconds: 18_000 },
        { cacheDir, profileHash, now: pollStart + 10_000 },
      );
      expect(writeSpy).not.toHaveBeenCalled();

      // Reaching >= 15s appends a new sample and writes once
      recordAndForecastFiveHourBlock(
        { label: '5h', usedPercent: 20.25, resetsAt, windowSeconds: 18_000 },
        { cacheDir, profileHash, now: pollStart + USAGE_HISTORY_MIN_SAMPLE_INTERVAL_MS },
      );
      expect(writeSpy).toHaveBeenCalledTimes(1);

      // Continue 1 Hz polling for the remainder of the 30-minute window (1,785 more seconds)
      for (let sec = 16; sec <= 1_800; sec += 1) {
        const usedPercent = 20 + (sec / 60) * 1; // 1%/min
        lastResult = recordAndForecastFiveHourBlock(
          { label: '5h', usedPercent, resetsAt, windowSeconds: 18_000 },
          { cacheDir, profileHash, now: pollStart + sec * 1_000 },
        );
      }

      // Only 120 disk writes across all 1,800 ticks (every 15s), instead of 1,800 writes
      expect(writeSpy).toHaveBeenCalledTimes(120);
    } finally {
      writeSpy.mockRestore();
    }

    const persisted = JSON.parse(fs.readFileSync(historyFile, 'utf8')) as {
      samples: Array<{ ts: number; usedPercent: number; resetsAt: number }>;
    };
    // Full 30-minute span preserved (oldest sample is still pollStart, NOT evicted to <=2m!)
    expect(persisted.samples.length).toBe(121);
    expect(persisted.samples[0]?.ts).toBe(pollStart);
    expect(persisted.samples[persisted.samples.length - 1]?.ts).toBe(pollStart + 1_800_000);

    // At +60m (50% used, 240m remaining) with 1%/min rolling rate -> projected = 50 + 240 = 290%, ETA = 50m
    expect(lastResult.projectedUsedPercent).toBe(290);
    expect(lastResult.limitEtaMs).toBe(50 * 60_000);

    // Mid-interval call (+5s after 30m mark with 52% used) still computes live forecast from current usedPercent & now
    const midInterval = recordAndForecastFiveHourBlock(
      { label: '5h', usedPercent: 52, resetsAt, windowSeconds: 18_000 },
      { cacheDir, profileHash, now: pollStart + 1_805_000 },
    );
    expect(midInterval.projectedUsedPercent).toBeGreaterThan(290);
  });
});
