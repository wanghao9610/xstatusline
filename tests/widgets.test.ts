import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { parseClaudePayload } from '../src/adapters/claude.js';
import { parsePayload } from '../src/adapters/registry.js';
import { setTokenCacheSemantics } from '../src/adapters/shared.js';
import { createDefaultConfig } from '../src/config/defaults.js';
import {
  WIDGET_TYPES,
  WidgetConfigSchema,
  type LineConfig,
  type WidgetConfig,
} from '../src/config/schema.js';
import { resolveConfigForHarness } from '../src/config/store.js';
import type { NormalizedStatusContext, WidgetContext } from '../src/core/types.js';
import { ICON_STYLES, QUICK_EMOJIS, getIconSet, getTheme } from '../src/render/themes.js';
import { displayWidth, stripAnsiCodes } from '../src/render/width.js';
import { setFiveHourForecast } from '../src/widgets/quota.js';
import {
  WIDGET_REGISTRY,
  evaluateLine,
  evaluateLines,
  getWidgetDefinition,
  listWidgetDefinitions,
} from '../src/widgets/registry.js';
import { formatCompactNumber } from '../src/widgets/helpers.js';
import { formatFishPath } from '../src/widgets/workspace.js';

const NOW = 1_760_000_000_000;

function makeStatus(overrides: Partial<NormalizedStatusContext> = {}): NormalizedStatusContext {
  return {
    harness: {
      id: 'claude',
      displayName: 'Claude',
      version: '2.1.334',
      planTier: 'Max Pro',
      accountEmail: 'dev@example.com',
    },
    session: {
      id: 'sess-1',
      name: 'Refactor statusline architecture cleanly',
      agentState: 'thinking',
      effort: 'high',
      fastMode: true,
      vimMode: 'NORMAL',
      durationMs: 754_000, // 12m 34s
      turnDurationMs: 1_420, // 1.4s
    },
    model: {
      id: 'claude-opus-5-5',
      displayName: 'Claude Opus 5.5',
      reasoningEffort: 'high',
    },
    contextWindow: {
      usedTokens: 84_200,
      maxTokens: 200_000,
      usedPercent: 42.1,
      remainingPercent: 57.9,
    },
    tokens: {
      input: 12_400,
      output: 3_250,
      cachedRead: 40_000,
      cachedWrite: 5_100,
      total: 60_750,
    },
    cost: {
      totalUsd: 0.184,
      linesAdded: 12,
      linesRemoved: 3,
    },
    quotas: {
      fiveHour: {
        usedPercent: 23,
        resetsAt: NOW + 2 * 3_600_000 + 15 * 60_000, // 2h15m
      },
      weekly: {
        usedPercent: 78,
        resetsAt: Math.floor((NOW + 3 * 86_400_000 + 4 * 3_600_000) / 1000), // Unix sec: 3d4h
      },
    },
    workspace: {
      cwd: path.join(os.homedir(), 'projects', 'apps', 'xstatusline'),
      projectDir: path.join(os.homedir(), 'projects', 'apps', 'xstatusline'),
    },
    vcs: {
      type: 'git',
      branch: 'main',
      worktree: 'feat-tui',
      dirty: true,
      staged: 2,
      unstaged: 3,
      untracked: 1,
      ahead: 2,
      behind: 1,
      insertions: 12,
      deletions: 3,
    },
    terminal: {
      width: 120,
      colorLevel: 3,
    },
    rawPayload: {},
    ...overrides,
  };
}

function makeCtx(
  statusOverrides: Partial<NormalizedStatusContext> = {},
  iconStyle: 'nerd' | 'emoji' | 'emoji+nerd' | 'text' | 'none' = 'emoji',
): WidgetContext {
  const status = makeStatus(statusOverrides);
  const base = createDefaultConfig();
  base.iconStyle = iconStyle;
  const config = resolveConfigForHarness(base, status.harness.id);
  return {
    status,
    config,
    theme: getTheme(config.theme),
    icons: getIconSet(config.iconStyle),
    now: NOW,
  };
}

async function evalOne(widget: WidgetConfig, ctx: WidgetContext) {
  const def = getWidgetDefinition(widget.type);
  return def.render(widget, ctx);
}

describe('Widget Registry Completeness', () => {
  it('registers all 76 built-in WIDGET_TYPES with complete metadata, compat maps, and zero U+FE0F icons', () => {
    const listed = listWidgetDefinitions();
    expect(WIDGET_TYPES.length).toBe(76);
    expect(listed.length).toBe(WIDGET_TYPES.length);

    for (const type of WIDGET_TYPES) {
      const def = WIDGET_REGISTRY[type];
      expect(def, `missing widget definition for ${type}`).toBeDefined();
      expect(def.type).toBe(type);
      expect(def.name.length).toBeGreaterThan(0);
      expect(def.description.length).toBeGreaterThan(0);
      expect(def.icon.length).toBeGreaterThan(0);
      expect(def.icon, `widget ${type} icon must not contain U+FE0F`).not.toContain('\uFE0F');
      expect(def.defaultPriority).toBeGreaterThanOrEqual(0);
      expect(def.defaultPriority).toBeLessThanOrEqual(100);

      for (const harness of ['claude', 'agy', 'grok', 'codex'] as const) {
        expect(['native', 'enriched', 'hidden']).toContain(def.compat[harness]);
      }
    }

    // Verify ZERO U+FE0F across all IconSets and QUICK_EMOJIS, and authentic width-1 harness marks
    for (const style of ICON_STYLES) {
      const iconSet = getIconSet(style);
      for (const [key, val] of Object.entries(iconSet)) {
        if (typeof val === 'string') {
          expect(val, `IconSet[${style}].${key} must not contain U+FE0F`).not.toContain('\uFE0F');
        }
      }
    }
    for (const emoji of QUICK_EMOJIS) {
      expect(emoji).not.toContain('\uFE0F');
    }

    const emojiIcons = getIconSet('emoji');
    expect(emojiIcons.claude).toBe('✻');
    expect(emojiIcons.agy).toBe('✦');
    expect(emojiIcons.grok).toBe('⊘');
    expect(emojiIcons.codex).toBe('❖');
    expect(emojiIcons.generic).toBe('▸');
    for (const glyph of [
      emojiIcons.claude,
      emojiIcons.agy,
      emojiIcons.grok,
      emojiIcons.codex,
      emojiIcons.generic,
    ]) {
      expect(displayWidth(glyph)).toBe(1);
    }
  });

  it('matches ground-truth harness compat nuances from binary specs', () => {
    expect(WIDGET_REGISTRY['turn-timer'].compat).toEqual({
      claude: 'hidden',
      agy: 'hidden',
      grok: 'native',
      codex: 'enriched',
      pi: 'native',
    });
    expect(WIDGET_REGISTRY['agent-state'].compat).toEqual({
      claude: 'hidden',
      agy: 'native',
      grok: 'hidden',
      codex: 'native',
      pi: 'native',
    });
    // Grok's native payload has no 5h window; `grok usage` short cycles enrich `quotas.fiveHour`.
    expect(WIDGET_REGISTRY['rate-limit-5h'].compat.grok).toBe('enriched');
    expect(WIDGET_REGISTRY['rate-limit-5h'].compat.codex).toBe('native');
    // Codex MCP tracker + rollout `context_compacted` events feed compactions; tracker session
    // duration + native `usage.cost.total_cost_usd` feed the clock-basis burn rate.
    expect(WIDGET_REGISTRY['compaction-count'].compat.codex).toBe('enriched');
    expect(WIDGET_REGISTRY['cost-rate'].compat.codex).toBe('enriched');
    expect(WIDGET_REGISTRY['git-branch'].compat.agy).toBe('native');
    expect(WIDGET_REGISTRY['git-branch'].compat.grok).toBe('native');
    expect(WIDGET_REGISTRY['git-branch'].compat.claude).toBe('enriched');
  });
});

describe('Core Widgets', () => {
  it('renders harness widget across badge, compact, icon, full, and rawValue styles', async () => {
    const ctx = makeCtx();
    const badge = await evalOne({ id: 'h1', type: 'harness', style: 'badge' }, ctx);
    expect(badge?.text).toBe('✻ CLAUDE');
    expect(badge?.bold).toBe(true);
    expect(badge?.bg).toBe(ctx.theme.harnessBadges.claude.bg);

    const compact = await evalOne({ id: 'h2', type: 'harness', style: 'compact' }, ctx);
    expect(compact?.text).toBe('✻ CC');

    const iconOnly = await evalOne({ id: 'h3', type: 'harness', style: 'icon' }, ctx);
    expect(iconOnly?.text).toBe('✻');

    const full = await evalOne({ id: 'h4', type: 'harness', style: 'full' }, ctx);
    expect(full?.text).toContain('Claude');

    const raw = await evalOne({ id: 'h5', type: 'harness', rawValue: true }, ctx);
    expect(raw?.text).toBe('Claude');

    // Authentic icons for AGY, Grok, Codex
    const agyBadge = await evalOne(
      { id: 'h6', type: 'harness', style: 'badge' },
      makeCtx({ harness: { id: 'agy', displayName: 'AGY' } }),
    );
    expect(agyBadge?.text).toBe('✦ AGY');
    const grokBadge = await evalOne(
      { id: 'h7', type: 'harness', style: 'badge' },
      makeCtx({ harness: { id: 'grok', displayName: 'Grok' } }),
    );
    expect(grokBadge?.text).toBe('⊘ GROK');
    const codexBadge = await evalOne(
      { id: 'h8', type: 'harness', style: 'badge' },
      makeCtx({ harness: { id: 'codex', displayName: 'Codex' } }),
    );
    expect(codexBadge?.text).toBe('❖ CODEX');
  });

  it('renders model widget with compact formatting and reasoning toggle', async () => {
    const ctx = makeCtx();
    const full = await evalOne({ id: 'm1', type: 'model', showReasoning: true }, ctx);
    expect(full?.text).toBe('Claude Opus 5.5 (high)');

    const compact = await evalOne(
      { id: 'm2', type: 'model', format: 'compact', showReasoning: true },
      ctx,
    );
    expect(compact?.text).toBe('Opus 5.5 (high)');

    const noReason = await evalOne({ id: 'm3', type: 'model', showReasoning: false }, ctx);
    expect(noReason?.text).toBe('Claude Opus 5.5');

    const missing = await evalOne({ id: 'm4', type: 'model' }, makeCtx({ model: undefined }));
    expect(missing).toBeNull();

    // Effort deduplication & lowercase normalization when displayName already embeds the effort token (e.g. AGY "Gemini 4 Neon (XHigh)")
    const agyDup = await evalOne(
      { id: 'm5', type: 'model', showReasoning: true },
      makeCtx({
        model: {
          id: 'gemini-4-neon',
          displayName: 'Gemini 4 Neon (XHigh)',
          reasoningEffort: 'xhigh',
        },
      }),
    );
    expect(agyDup?.text).toBe('Gemini 4 Neon (xhigh)');

    const sessionEffortDup = await evalOne(
      { id: 'm6', type: 'model', showReasoning: true },
      makeCtx({
        model: { id: 'claude-opus', displayName: 'Claude Opus (High)', reasoningEffort: undefined },
        session: { effort: 'high' },
      }),
    );
    expect(sessionEffortDup?.text).toBe('Claude Opus (high)');

    // Distinct effort token is still appended cleanly in lowercase
    const distinctEffort = await evalOne(
      { id: 'm7', type: 'model', showReasoning: true },
      makeCtx({
        model: {
          id: 'gemini-4-neon',
          displayName: 'Gemini 4 Neon (High)',
          reasoningEffort: 'XHigh',
        },
      }),
    );
    expect(distinctEffort?.text).toBe('Gemini 4 Neon (High) (xhigh)');

    // Uppercase reasoningEffort on clean displayName is rendered lowercase
    const upperEffort = await evalOne(
      { id: 'm8', type: 'model', showReasoning: true },
      makeCtx({
        model: { id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', reasoningEffort: 'XHigh' },
      }),
    );
    expect(upperEffort?.text).toBe('Gemini 4 Neon (xhigh)');
  });

  it('renders context widgets with threshold-aware colors and remaining mode', async () => {
    const ctxNormal = makeCtx();
    const bar = await evalOne({ id: 'c1', type: 'context-bar', width: 10 }, ctxNormal);
    expect(bar?.text).toBe('████░░░░░░');
    expect(bar?.fg).toBe('widgets.context');

    const pctUsed = await evalOne(
      { id: 'c2', type: 'context-percentage', mode: 'used' },
      ctxNormal,
    );
    expect(pctUsed?.text).toBe('42%');

    const pctRem = await evalOne(
      { id: 'c3', type: 'context-percentage', mode: 'remaining' },
      ctxNormal,
    );
    expect(pctRem?.text).toBe('58% left');

    const usable = await evalOne({ id: 'c4', type: 'context-usable', threshold: 80 }, ctxNormal);
    expect(usable?.text).toBe('usable 53%');

    const length = await evalOne({ id: 'c5', type: 'context-length', showMax: true }, ctxNormal);
    expect(length?.text).toBe('84.2k/200k');

    // Warning threshold (>= 70)
    const ctxWarn = makeCtx({ contextWindow: { usedPercent: 75 } });
    const warnBar = await evalOne(
      { id: 'c6', type: 'context-bar', warnAt: 70, dangerAt: 85 },
      ctxWarn,
    );
    expect(warnBar?.fg).toBe('warn');

    // Danger threshold (>= 85)
    const ctxDanger = makeCtx({ contextWindow: { usedPercent: 92 } });
    const dangerPct = await evalOne(
      { id: 'c7', type: 'context-percentage', mode: 'remaining', warnAt: 70, dangerAt: 85 },
      ctxDanger,
    );
    expect(dangerPct?.text).toBe('8% left');
    expect(dangerPct?.fg).toBe('danger');
  });

  it('renders token widgets and derives total when omitted', async () => {
    const ctx = makeCtx();
    expect((await evalOne({ id: 't1', type: 'tokens-input' }, ctx))?.text).toBe('in 12.4k');
    expect((await evalOne({ id: 't2', type: 'tokens-output' }, ctx))?.text).toBe('out 3.3k');
    expect((await evalOne({ id: 't3', type: 'tokens-cached' }, ctx))?.text).toBe('💾 45.1k');
    expect((await evalOne({ id: 't4', type: 'tokens-total' }, ctx))?.text).toBe('tot 60.8k');
    expect((await evalOne({ id: 't4i', type: 'tokens-total', showIcon: true }, ctx))?.text).toBe(
      '🔢 tot 60.8k',
    );
    expect((await evalOne({ id: 't4g', type: 'tokens-total', glyph: 'Σ' }, ctx))?.text).toBe(
      'Σ tot 60.8k',
    );
    const textIconCtx: WidgetContext = { ...ctx, icons: getIconSet('text') };
    expect(
      (await evalOne({ id: 't4t', type: 'tokens-total', showIcon: true }, textIconCtx))?.text,
    ).toBe('tot 60.8k');

    const summedCtx = makeCtx({ tokens: { input: 500, output: 250 } });
    expect(
      (await evalOne({ id: 't5', type: 'tokens-total', rawValue: true }, summedCtx))?.text,
    ).toBe('750');
  });

  it('renders cost and lines-changed widgets and hides zero changes', async () => {
    const ctx = makeCtx();
    expect((await evalOne({ id: 'co1', type: 'session-cost' }, ctx))?.text).toBe('💰$0.18');
    expect(
      (await evalOne({ id: 'co2', type: 'session-cost', precision: 3, rawValue: true }, ctx))?.text,
    ).toBe('$0.184');
    expect((await evalOne({ id: 'co3', type: 'lines-changed' }, ctx))?.text).toBe('+12 -3');

    const zeroLines = makeCtx({ cost: { totalUsd: 0.05, linesAdded: 0, linesRemoved: 0 } });
    expect(await evalOne({ id: 'co4', type: 'lines-changed' }, zeroLines)).toBeNull();
  });

  it('renders 5h and weekly rate limits with epoch ms, Unix seconds, and RFC3339 resets', async () => {
    const ctx = makeCtx();
    const r5h = await evalOne({ id: 'q1', type: 'rate-limit-5h', showReset: true }, ctx);
    expect(r5h?.text).toBe('5h 23% (2h15m)');
    expect(r5h?.fg).toBe('widgets.quota');

    const rWk = await evalOne({ id: 'q2', type: 'rate-limit-weekly', showReset: true }, ctx);
    expect(rWk?.text).toBe('7d 78% (3d4h)');
    expect(rWk?.fg).toBe('warn');

    const isoCtx = makeCtx({
      quotas: {
        fiveHour: {
          usedPercent: 95,
          resetsAt: new Date(NOW + 45 * 60_000).toISOString(),
        },
      },
    });
    const critical = await evalOne({ id: 'q3', type: 'rate-limit-5h', showBar: true }, isoCtx);
    expect(critical?.text).toBe('5h █████ 95% (45m)');
    expect(critical?.fg).toBe('danger');
  });

  it('renders session, turn-timer, agent-state, effort, vim, fast-mode, version, and account widgets', async () => {
    const ctx = makeCtx();
    expect((await evalOne({ id: 's1', type: 'session-clock' }, ctx))?.text).toBe('🕒 12m 34s');
    expect((await evalOne({ id: 's2', type: 'turn-timer' }, ctx))?.text).toBe('⏳ 1.4s');
    expect((await evalOne({ id: 's3', type: 'session-name', maxLength: 14 }, ctx))?.text).toContain(
      '…',
    );
    expect((await evalOne({ id: 's4', type: 'agent-state' }, ctx))?.text).toBe('🧠 thinking');
    expect((await evalOne({ id: 's5', type: 'effort' }, ctx))?.text).toBe('🔥 high');
    expect(
      (
        await evalOne(
          { id: 's5b', type: 'effort' },
          makeCtx({
            session: { effort: 'XHigh' },
            model: { id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', reasoningEffort: 'XHigh' },
          }),
        )
      )?.text,
    ).toBe('🔥 xhigh');
    expect((await evalOne({ id: 's6', type: 'vim-mode' }, ctx))?.text).toBe('NORMAL');
    expect((await evalOne({ id: 's7', type: 'fast-mode' }, ctx))?.text).toBe('⚡ FAST');
    const verSeg = await evalOne({ id: 's8', type: 'version' }, ctx);
    expect(verSeg?.text).toBe('🔖 v2.1.334');
    expect(verSeg?.fg).toBe(ctx.theme.harnessBadges.claude.bg);
    for (const hid of ['claude', 'agy', 'grok', 'codex', 'generic'] as const) {
      const hCtx = makeCtx({ harness: { id: hid, displayName: hid, version: '1.2.3' } });
      const seg = await evalOne({ id: `ver-${hid}`, type: 'version' }, hCtx);
      expect(seg?.fg).toBe(hCtx.theme.harnessBadges[hid].bg);
      expect(seg?.meta?.codexColor).toBe('accent');
    }
    expect((await evalOne({ id: 's8-fg', type: 'version', fg: 'muted' }, ctx))?.fg).toBe('muted');
    expect((await evalOne({ id: 's9', type: 'account' }, ctx))?.text).toBe('👤 Max Pro');
    expect((await evalOne({ id: 's10', type: 'account', showEmail: true }, ctx))?.text).toBe(
      '👤 Max Pro · dev@example.com',
    );

    const longSession = makeCtx({ session: { durationMs: 3_900_000, fastMode: false } });
    expect(
      (await evalOne({ id: 's11', type: 'session-clock', rawValue: true }, longSession))?.text,
    ).toBe('1h 05m');
    expect(await evalOne({ id: 's12', type: 'fast-mode' }, longSession)).toBeNull();
  });

  it('renders cwd with fish, basename, full formats and clickable OSC 8 link URLs', async () => {
    expect(formatFishPath('/Users/alice/projects/apps/xstatusline', '/Users/alice')).toBe(
      '~/p/a/xstatusline',
    );
    expect(formatFishPath('/Users/alice/.config/xstatusline', '/Users/alice')).toBe(
      '~/.c/xstatusline',
    );

    const ctx = makeCtx();
    const fish = await evalOne({ id: 'w1', type: 'cwd', format: 'fish', clickable: 'vscode' }, ctx);
    expect(fish?.text).toBe('📂 ~/p/a/xstatusline');
    expect(fish?.linkUrl).toMatch(/^vscode:\/\/file\//);

    const base = await evalOne(
      { id: 'w2', type: 'cwd', format: 'basename', clickable: 'cursor' },
      ctx,
    );
    expect(base?.text).toBe('📂 xstatusline');
    expect(base?.linkUrl).toMatch(/^cursor:\/\/file\//);

    const full = await evalOne({ id: 'w3', type: 'cwd', format: 'full', clickable: 'file' }, ctx);
    expect(full?.text).toBe('📂 ~/projects/apps/xstatusline');
    expect(full?.linkUrl).toMatch(/^file:\/\//);

    const noLink = await evalOne({ id: 'w4', type: 'cwd', clickable: false }, ctx);
    expect(noLink?.linkUrl).toBeUndefined();
  });

  it('renders git widgets and hides git-changes on clean repository', async () => {
    const ctx = makeCtx();
    expect((await evalOne({ id: 'g1', type: 'git-branch' }, ctx))?.text).toBe('🌿 main');
    expect((await evalOne({ id: 'g2', type: 'git-changes' }, ctx))?.text).toBe('*+12 -3 ↑2↓1');
    expect((await evalOne({ id: 'g3', type: 'git-worktree' }, ctx))?.text).toBe('🌳 feat-tui');

    const cleanCtx = makeCtx({ vcs: { type: 'git', branch: 'main', dirty: false } });
    expect(await evalOne({ id: 'g4', type: 'git-changes' }, cleanCtx)).toBeNull();
  });

  it('renders custom-text, separator, flex-separator, and custom-command safely', async () => {
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xsl-custom-cmd-cache-'));
    const ctx: WidgetContext = { ...makeCtx({ workspace: { cwd: process.cwd() } }), cacheDir };

    const text = await evalOne(
      { id: 'x1', type: 'custom-text', text: '🚀 Prod', label: 'Env:' },
      ctx,
    );
    expect(text?.text).toBe('Env: 🚀 Prod');

    const sep = await evalOne({ id: 'x2', type: 'separator', character: ' • ' }, ctx);
    expect(sep?.kind).toBe('separator');
    expect(sep?.text).toBe(' • ');

    const flex = await evalOne({ id: 'x3', type: 'flex-separator' }, ctx);
    expect(flex?.kind).toBe('flex');

    // Shell command reading piped JSON from stdin
    const cmdStdin = await evalOne(
      {
        id: 'x4',
        type: 'custom-command',
        command: `node -e "let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>{const j=JSON.parse(d);process.stdout.write('ok:'+j.harness.id)})"`,
        timeoutMs: 2000,
      },
      ctx,
    );
    expect(cmdStdin?.text).toBe('ok:claude');

    // preserveColors -> rawAnsi
    const cmdColor = await evalOne(
      {
        id: 'x5',
        type: 'custom-command',
        command: `printf '\\033[32mgreen\\033[0m'`,
        preserveColors: true,
      },
      ctx,
    );
    expect(cmdColor?.rawAnsi).toBe(true);
    expect(cmdColor?.text).toContain('\u001B[32m');

    // Timeout returns null gracefully
    const cmdTimeout = await evalOne(
      {
        id: 'x6',
        type: 'custom-command',
        command: 'sleep 2 && echo late',
        timeoutMs: 80,
      },
      ctx,
    );
    expect(cmdTimeout).toBeNull();

    // Non-zero exit returns null gracefully
    const cmdFail = await evalOne(
      {
        id: 'x7',
        type: 'custom-command',
        command: 'exit 1',
      },
      ctx,
    );
    expect(cmdFail).toBeNull();

    // TTL cache hit & expiration
    const nonce = `cache-test-${Date.now()}-${Math.random()}`;
    const cmdCached1 = await evalOne(
      {
        id: 'x8',
        type: 'custom-command',
        command: `node -e "process.stdout.write('${nonce}:' + Math.random())"`,
        metadata: { cacheTtlSec: 60 },
      },
      ctx,
    );
    const cmdCached2 = await evalOne(
      {
        id: 'x8',
        type: 'custom-command',
        command: `node -e "process.stdout.write('${nonce}:' + Math.random())"`,
        metadata: { cacheTtlSec: 60 },
      },
      { ...ctx, now: NOW + 10_000 },
    );
    expect(cmdCached1?.text).toBeTruthy();
    expect(cmdCached2?.text).toBe(cmdCached1?.text);
    // The TTL cache honors the isolated `ctx.cacheDir` instead of the user's real cache dir.
    expect(fs.readdirSync(cacheDir).some((name) => name.startsWith('custom-cmd-'))).toBe(true);
    fs.rmSync(cacheDir, { recursive: true, force: true });
  });
});

describe('evaluateLine & evaluateLines Graceful Degradation', () => {
  it('collapses orphan separators when telemetry fields are missing and preserves merge flags', async () => {
    const sparseCtx = makeCtx({
      quotas: undefined,
      cost: undefined,
      session: {},
      vcs: undefined,
    });

    const line: LineConfig = [
      { id: '1', type: 'separator', character: ' | ' },
      { id: '2', type: 'rate-limit-5h', hideWhenEmpty: true }, // missing + hideWhenEmpty -> null
      { id: '3', type: 'separator', character: ' | ' },
      { id: '4', type: 'model', merge: 'merge' },
      { id: '5', type: 'context-percentage' },
      { id: '6', type: 'separator', character: ' | ' },
      { id: '7', type: 'session-cost', hideWhenZero: true }, // missing + hideWhenZero -> null
      { id: '8', type: 'separator', character: ' | ' },
      { id: '9', type: 'flex-separator' },
      { id: '10', type: 'agent-state' }, // missing -> null
    ];

    const rendered = await evaluateLine(line, sparseCtx);
    expect(rendered.segments.map((s) => s.widgetType)).toEqual(['model', 'context-percentage']);
    expect(rendered.segments[0].mergeWithNext).toBe(true);
    expect(rendered.segments[1].mergeWithNext).toBe(false);
  });

  it('drops completely empty lines in evaluateLines', async () => {
    const sparseCtx = makeCtx({ quotas: undefined, session: {}, vcs: undefined });
    const lines: LineConfig[] = [
      [{ id: '1', type: 'model' }],
      [
        { id: '2', type: 'rate-limit-5h', hideWhenEmpty: true },
        { id: '3', type: 'git-branch' },
      ],
    ];
    const result = await evaluateLines(lines, sparseCtx);
    expect(result).toHaveLength(1);
    expect(result[0].segments[0].widgetType).toBe('model');
  });

  it('clears stale mergeWithNext when the configured successor evaluates to null', async () => {
    const cleanRepoCtx = makeCtx({
      vcs: { type: 'git', branch: 'feat/multi-harness', dirty: false },
      session: { vimMode: 'NORMAL' },
    });

    const line: LineConfig = [
      { id: '10', type: 'git-branch', merge: 'merge' },
      { id: '11', type: 'git-changes' }, // null on clean repo
      { id: '12', type: 'agent-state' }, // null when absent
      { id: '13', type: 'vim-mode' },
    ];

    const rendered = await evaluateLine(line, cleanRepoCtx);
    expect(rendered.segments.map((s) => s.widgetType)).toEqual(['git-branch', 'vim-mode']);
    expect(rendered.segments[0].mergeWithNext).toBe(false);
    expect(rendered.segments[0].mergeNoPad).toBe(false);

    // When git-changes IS present, mergeWithNext stays intact
    const dirtyRepoCtx = makeCtx({
      vcs: { type: 'git', branch: 'feat/multi-harness', dirty: true, insertions: 5 },
      session: { vimMode: 'NORMAL' },
    });
    const dirtyRendered = await evaluateLine(line, dirtyRepoCtx);
    expect(dirtyRendered.segments.map((s) => s.widgetType)).toEqual([
      'git-branch',
      'git-changes',
      'vim-mode',
    ]);
    expect(dirtyRendered.segments[0].mergeWithNext).toBe(true);
  });
});

describe('Widgets V2 Enhancements & 16 New Widgets', () => {
  it('supports quota remaining mode, pace markers (⇡/⇣/=), and forecast', async () => {
    // 5h window (18000s), 4h remaining => 20% elapsed; 50% used => delta +30 => ⇡ (warn), forecast 250%
    const fastPaceCtx = makeCtx({
      quotas: {
        fiveHour: {
          usedPercent: 50,
          remainingPercent: 50,
          windowSeconds: 18_000,
          resetsAt: NOW + 4 * 3_600_000,
        },
      },
    });
    const aheadPace = await evalOne(
      { id: 'qp1', type: 'rate-limit-5h', showPace: true, showForecast: true },
      fastPaceCtx,
    );
    expect(aheadPace?.text).toBe('5h 50% ⇡ →250% (4h)');
    expect(aheadPace?.fg).toBe('warn');

    // Remaining mode
    const remMode = await evalOne(
      { id: 'qp2', type: 'rate-limit-5h', mode: 'remaining', showReset: true },
      fastPaceCtx,
    );
    expect(remMode?.text).toBe('5h 50% left (4h)');

    // Behind pace: 1h remaining => 80% elapsed; 20% used => delta -60 => ⇣ (success)
    const slowPaceCtx = makeCtx({
      quotas: {
        fiveHour: {
          usedPercent: 20,
          windowSeconds: 18_000,
          resetsAt: NOW + 3_600_000,
        },
      },
    });
    const behindPace = await evalOne(
      { id: 'qp3', type: 'rate-limit-5h', showPace: true },
      slowPaceCtx,
    );
    expect(behindPace?.text).toBe('5h 20% ⇣ (1h)');
    expect(behindPace?.fg).toBe('success');

    // On pace: 2.5h remaining => 50% elapsed; 52% used => delta +2 => =
    const steadyCtx = makeCtx({
      quotas: {
        fiveHour: {
          usedPercent: 52,
          windowSeconds: 18_000,
          resetsAt: NOW + 2.5 * 3_600_000,
        },
      },
    });
    const steadyPace = await evalOne(
      { id: 'qp4', type: 'rate-limit-5h', showPace: true },
      steadyCtx,
    );
    expect(steadyPace?.text).toBe('5h 52% = (2h30m)');
  });

  it('enhances session-cost (~ estimated + showSubagent) and git-changes (!N conflicts)', async () => {
    const estCtx = makeCtx({
      cost: { totalUsd: 0.314, subagentUsd: 0.042, estimated: true },
    });
    expect(
      (await evalOne({ id: 'ec1', type: 'session-cost', showSubagent: true }, estCtx))?.text,
    ).toBe('💰~$0.31 +$0.04 sub');
    expect((await evalOne({ id: 'ec2', type: 'session-cost', rawValue: true }, estCtx))?.text).toBe(
      '~$0.31',
    );

    const conflictCtx = makeCtx({
      vcs: { type: 'git', branch: 'main', dirty: true, conflicts: 2, insertions: 5, deletions: 1 },
    });
    const conflictSeg = await evalOne({ id: 'gc1', type: 'git-changes' }, conflictCtx);
    expect(conflictSeg?.text).toBe('*+5 -1 !2');
    expect(conflictSeg?.fg).toBe('danger');
  });

  it('keeps missing turn data distinct from a measured zero and preserves small hits', async () => {
    const turn = { id: 'turn', type: 'cache-rate', scope: 'turn', rawValue: true } as const;
    const sessionOnly = makeCtx({
      tokens: { input: 10000, cachedRead: 9000 },
      promptCache: { hitRatio: 0.9 },
    });
    expect((await evalOne(turn, sessionOnly))?.text).toBe('—');
    expect(await evalOne({ ...turn, hideWhenZero: true }, sessionOnly)).toBeNull();
    const cold = makeCtx({
      tokens: { turnInput: 1000, turnCachedRead: 0 },
      promptCache: { hitRatio: 0.9 },
    });
    expect((await evalOne(turn, cold))?.text).toBe('0%');
    const small = makeCtx({ tokens: { turnInput: 999, turnCachedRead: 1 } });
    expect((await evalOne({ ...turn, hideWhenZero: true }, small))?.text).toBe('<1%');
    const missingInput = makeCtx({
      tokens: { turnCachedRead: 500 },
      promptCache: { hitRatio: 0.9 },
    });
    expect((await evalOne(turn, missingInput))?.text).toBe('—');
  });

  it('renders token-speed, cache-rate, and cache-timer widgets', async () => {
    const ctx = makeCtx({
      tokens: {
        input: 100_000,
        output: 10_000,
        turnInput: 1_000,
        turnCachedRead: 9_000,
        turnCachedWrite: 0,
      },
      speed: {
        outputTokPerSec: 48.24,
        inputTokPerSec: 210.5,
        totalTokPerSec: 258.74,
        source: 'api-duration',
      },
      promptCache: {
        hitRatio: 0.928,
        warm: true,
        ttlSeconds: 300,
        expiresAt: NOW + 4 * 60_000,
        misses: 2,
        recacheTokensIfCold: 69_200,
      },
    });

    expect((await evalOne({ id: 'ts1', type: 'token-speed' }, ctx))?.text).toBe('⚡ 48.2 tok/s');
    expect(
      (await evalOne({ id: 'ts2', type: 'token-speed', mode: 'total', style: 'compact' }, ctx))
        ?.text,
    ).toBe('⚡ 258.7 t/s');
    expect((await evalOne({ id: 'ts3', type: 'token-speed', rawValue: true }, ctx))?.text).toBe(
      '48.2',
    );
    const zeroSpeed = await evalOne(
      { id: 'ts4', type: 'token-speed' },
      makeCtx({ speed: undefined }),
    );
    expect(zeroSpeed?.text).toBe('⚡ 0.0 tok/s');
    expect(zeroSpeed?.fg).toBe('muted');
    expect(zeroSpeed?.dim).toBe(true);
    expect(
      await evalOne(
        { id: 'ts5', type: 'token-speed', hideWhenZero: true },
        makeCtx({ speed: undefined }),
      ),
    ).toBeNull();

    expect((await evalOne({ id: 'cr1', type: 'cache-rate' }, ctx))?.text).toBe('🔥 93% (4m)');
    expect((await evalOne({ id: 'cr2', type: 'cache-rate', showMisses: true }, ctx))?.text).toBe(
      '🔥 93% (4m) 2m',
    );
    expect(
      (await evalOne({ id: 'cr3', type: 'cache-rate', scope: 'turn', showTtl: false }, ctx))?.text,
    ).toBe('🔥 90%');

    expect((await evalOne({ id: 'ct1', type: 'cache-timer' }, ctx))?.text).toBe('🔥 4m');
    const coldCtx = makeCtx({
      promptCache: {
        warm: false,
        expiresAt: NOW - 10_000,
        recacheTokensIfCold: 69_200,
      },
    });
    expect((await evalOne({ id: 'ct2', type: 'cache-timer' }, coldCtx))?.text).toBe('🧊 cold');
    expect(
      (await evalOne({ id: 'ct3', type: 'cache-timer', showRecacheCost: true }, coldCtx))?.text,
    ).toBe('🧊 cold ~69.2k');
  });

  it('renders compact icons for cache-rate and tokens-cached across all iconStyles with zero U+FE0F', async () => {
    const warmStatus: Partial<NormalizedStatusContext> = {
      tokens: { input: 10_000, output: 2_000, cachedRead: 10_400, cachedWrite: 2_000 },
      promptCache: {
        hitRatio: 0.928,
        warm: true,
        ttlSeconds: 300,
        expiresAt: NOW + 4 * 60_000,
        misses: 1,
      },
    };
    const coldStatus: Partial<NormalizedStatusContext> = {
      promptCache: {
        hitRatio: 0.74,
        warm: false,
        expiresAt: NOW - 30_000,
      },
    };
    const expiredStatus: Partial<NormalizedStatusContext> = {
      promptCache: {
        hitRatio: 0.74,
        warm: true,
        expiresAt: NOW - 1_000,
      },
    };
    const turn0Status: Partial<NormalizedStatusContext> = {
      tokens: undefined,
      promptCache: undefined,
    };

    // IconSet cache glyph invariants (widths & zero U+FE0F)
    const nerdIcons = getIconSet('nerd');
    expect(nerdIcons.cache).toBe('\uF1C0');
    expect(nerdIcons.cacheWarm).toBe('\uF06D');
    expect(nerdIcons.cacheCold).toBe('\uF2DC');
    for (const g of [nerdIcons.cache, nerdIcons.cacheWarm, nerdIcons.cacheCold]) {
      expect(g).not.toContain('\uFE0F');
      expect(displayWidth(g)).toBe(1);
    }
    for (const style of ['emoji', 'emoji+nerd'] as const) {
      const icons = getIconSet(style);
      expect(icons.cache).toBe('💾');
      expect(icons.cacheWarm).toBe('🔥');
      expect(icons.cacheCold).toBe('🧊');
      for (const g of [icons.cache, icons.cacheWarm, icons.cacheCold]) {
        expect(g).not.toContain('\uFE0F');
        expect(displayWidth(g)).toBe(2);
      }
    }
    expect(getIconSet('text').cache).toBe('cache');
    expect(getIconSet('none').cache).toBe('');

    // cache-rate: warm, cold, expired, turn-0, iconStyles, showIcon:false, rawValue
    const warmEmoji = (
      await evalOne({ id: 'cr-we', type: 'cache-rate' }, makeCtx(warmStatus, 'emoji'))
    )?.text;
    const warmMixed = (
      await evalOne({ id: 'cr-wm', type: 'cache-rate' }, makeCtx(warmStatus, 'emoji+nerd'))
    )?.text;
    const warmNerd = (
      await evalOne({ id: 'cr-wn', type: 'cache-rate' }, makeCtx(warmStatus, 'nerd'))
    )?.text;
    const warmText = (
      await evalOne({ id: 'cr-wt', type: 'cache-rate' }, makeCtx(warmStatus, 'text'))
    )?.text;
    const warmNone = (
      await evalOne({ id: 'cr-w0', type: 'cache-rate' }, makeCtx(warmStatus, 'none'))
    )?.text;
    const warmNoIcon = (
      await evalOne(
        { id: 'cr-wni', type: 'cache-rate', showIcon: false },
        makeCtx(warmStatus, 'emoji'),
      )
    )?.text;

    expect(warmEmoji).toBe('🔥 93% (4m)');
    expect(warmMixed).toBe('🔥 93% (4m)');
    expect(warmNerd).toBe('\uF06D 93% (4m)');
    expect(warmText).toBe('cache 93% (4m)');
    expect(warmNone).toBe('93% (4m)');
    expect(warmNoIcon).toBe('93% (4m)');

    // Cold cache-rate omits redundant "(cold)" when cold icon is rendered, keeps it for text/none/showIcon:false
    const coldEmoji = (
      await evalOne({ id: 'cr-ce', type: 'cache-rate' }, makeCtx(coldStatus, 'emoji'))
    )?.text;
    const expiredEmoji = (
      await evalOne({ id: 'cr-ee', type: 'cache-rate' }, makeCtx(expiredStatus, 'emoji+nerd'))
    )?.text;
    const coldNerd = (
      await evalOne({ id: 'cr-cn', type: 'cache-rate' }, makeCtx(coldStatus, 'nerd'))
    )?.text;
    const coldText = (
      await evalOne({ id: 'cr-ct', type: 'cache-rate' }, makeCtx(coldStatus, 'text'))
    )?.text;
    const coldNone = (
      await evalOne({ id: 'cr-c0', type: 'cache-rate' }, makeCtx(coldStatus, 'none'))
    )?.text;
    const coldNoIcon = (
      await evalOne(
        { id: 'cr-cni', type: 'cache-rate', showIcon: false },
        makeCtx(coldStatus, 'emoji'),
      )
    )?.text;

    expect(coldEmoji).toBe('🧊 74%');
    expect(expiredEmoji).toBe('🧊 74%');
    expect(coldNerd).toBe('\uF2DC 74%');
    expect(coldText).toBe('cache 74% (cold)');
    expect(coldNone).toBe('74% (cold)');
    expect(coldNoIcon).toBe('74% (cold)');

    // Turn-0 cache-rate
    expect(
      (await evalOne({ id: 'cr-0e', type: 'cache-rate' }, makeCtx(turn0Status, 'emoji')))?.text,
    ).toBe('🧊 0%');
    expect(
      (await evalOne({ id: 'cr-0n', type: 'cache-rate' }, makeCtx(turn0Status, 'nerd')))?.text,
    ).toBe('\uF2DC 0%');
    expect(
      (await evalOne({ id: 'cr-0t', type: 'cache-rate' }, makeCtx(turn0Status, 'text')))?.text,
    ).toBe('cache 0%');
    expect(
      (await evalOne({ id: 'cr-00', type: 'cache-rate' }, makeCtx(turn0Status, 'none')))?.text,
    ).toBe('0%');
    expect(
      (
        await evalOne(
          { id: 'cr-0ni', type: 'cache-rate', showIcon: false },
          makeCtx(turn0Status, 'emoji'),
        )
      )?.text,
    ).toBe('0%');

    // tokens-cached across iconStyles, showIcon:false, rawValue
    const tcEmoji = (
      await evalOne({ id: 'tc-e', type: 'tokens-cached' }, makeCtx(warmStatus, 'emoji'))
    )?.text;
    const tcMixed = (
      await evalOne({ id: 'tc-m', type: 'tokens-cached' }, makeCtx(warmStatus, 'emoji+nerd'))
    )?.text;
    const tcNerd = (
      await evalOne({ id: 'tc-n', type: 'tokens-cached' }, makeCtx(warmStatus, 'nerd'))
    )?.text;
    const tcText = (
      await evalOne({ id: 'tc-t', type: 'tokens-cached' }, makeCtx(warmStatus, 'text'))
    )?.text;
    const tcNone = (
      await evalOne({ id: 'tc-0', type: 'tokens-cached' }, makeCtx(warmStatus, 'none'))
    )?.text;
    const tcNoIcon = (
      await evalOne(
        { id: 'tc-ni', type: 'tokens-cached', showIcon: false },
        makeCtx(warmStatus, 'emoji'),
      )
    )?.text;
    const tcRaw = (
      await evalOne(
        { id: 'tc-r', type: 'tokens-cached', rawValue: true },
        makeCtx(warmStatus, 'emoji'),
      )
    )?.text;

    expect(tcEmoji).toBe('💾 12.4k');
    expect(tcMixed).toBe('💾 12.4k');
    expect(tcNerd).toBe('\uF1C0 12.4k');
    expect(tcText).toBe('cache 12.4k');
    expect(tcNone).toBe('12.4k');
    expect(tcNoIcon).toBe('12.4k');
    expect(tcRaw).toBe('12.4k');

    // Confirm zero U+FE0F across all rendered outputs
    for (const rendered of [
      warmEmoji,
      warmMixed,
      warmNerd,
      warmText,
      warmNone,
      warmNoIcon,
      coldEmoji,
      expiredEmoji,
      coldNerd,
      coldText,
      coldNone,
      coldNoIcon,
      tcEmoji,
      tcMixed,
      tcNerd,
      tcText,
      tcNone,
      tcNoIcon,
      tcRaw,
    ]) {
      expect(rendered).toBeDefined();
      expect(rendered).not.toContain('\uFE0F');
    }
  });

  it('renders banked-resets, ai-credits, and cost-rate widgets', async () => {
    const ctx = makeCtx({
      session: { durationMs: 360_000 }, // 6 minutes = 0.1h
      cost: { totalUsd: 0.214 }, // $2.14/hr
      quotas: {
        bankedResets: {
          totalRemaining: 3,
          claimableCount: 1,
          soonestExpireAt: NOW + 48 * 3_600_000,
        },
        credits: { remaining: 480 },
      },
    });

    expect((await evalOne({ id: 'br1', type: 'banked-resets' }, ctx))?.text).toBe('↻ 3 (1 ready)');
    expect((await evalOne({ id: 'br2', type: 'banked-resets', showExpiry: true }, ctx))?.text).toBe(
      '↻ 3 (1 ready) exp 2d',
    );
    expect(
      await evalOne(
        { id: 'br3', type: 'banked-resets', hideWhenZero: true },
        makeCtx({ quotas: { bankedResets: { totalRemaining: 0, claimableCount: 0 } } }),
      ),
    ).toBeNull();
    const brZeroExplicit = await evalOne(
      { id: 'br4', type: 'banked-resets', hideWhenZero: false },
      makeCtx({ quotas: { bankedResets: { totalRemaining: 0, claimableCount: 0 } } }),
    );
    expect(brZeroExplicit?.text).toBe('↻ 0');
    expect(brZeroExplicit?.fg).toBe('muted');
    expect(brZeroExplicit?.dim).toBe(true);

    // AGY turn-0 missing bankedResets falls back to muted 0 when hideWhenZero: false; non-AGY hides
    const agyNoQuotas = makeCtx({
      harness: { id: 'agy', displayName: 'AGY' },
      quotas: undefined,
    });
    expect(await evalOne({ id: 'br5', type: 'banked-resets' }, agyNoQuotas)).toBeNull();
    const brAgyZero = await evalOne(
      { id: 'br6', type: 'banked-resets', hideWhenZero: false },
      agyNoQuotas,
    );
    expect(brAgyZero?.text).toBe('↻ 0');
    expect(brAgyZero?.fg).toBe('muted');
    expect(brAgyZero?.dim).toBe(true);
    expect(
      (
        await evalOne(
          { id: 'br7', type: 'banked-resets', hideWhenZero: false, rawValue: true },
          agyNoQuotas,
        )
      )?.text,
    ).toBe('0');
    expect(
      await evalOne(
        { id: 'br8', type: 'banked-resets', hideWhenZero: false },
        makeCtx({ harness: { id: 'claude', displayName: 'Claude' }, quotas: undefined }),
      ),
    ).toBeNull();

    expect((await evalOne({ id: 'ac1', type: 'ai-credits' }, ctx))?.text).toBe('480 cr');
    const lowCredSeg = await evalOne(
      { id: 'ac2', type: 'ai-credits', lowThreshold: 20 },
      makeCtx({ quotas: { credits: { remaining: 12 } } }),
    );
    expect(lowCredSeg?.fg).toBe('warn');

    expect((await evalOne({ id: 'cr1', type: 'cost-rate' }, ctx))?.text).toBe('$2.14/hr');
    expect((await evalOne({ id: 'cr2', type: 'cost-rate', rawValue: true }, ctx))?.text).toBe(
      '2.14',
    );
    // Under 10s elapsed: muted $0.00/hr baseline by default; null when hideWhenZero is true
    const zeroRate = await evalOne(
      { id: 'cr3', type: 'cost-rate' },
      makeCtx({ session: { durationMs: 5_000 }, cost: { totalUsd: 0.1 } }),
    );
    expect(zeroRate?.text).toBe('$0.00/hr');
    expect(zeroRate?.fg).toBe('muted');
    expect(zeroRate?.dim).toBe(true);
    expect(
      await evalOne(
        { id: 'cr4', type: 'cost-rate', hideWhenZero: true },
        makeCtx({ session: { durationMs: 5_000 }, cost: { totalUsd: 0.1 } }),
      ),
    ).toBeNull();
  });

  it('renders subagents, sandbox, cycle-mode, output-style, thinking, api-duration, tool-confirmation, turn-count', async () => {
    const ctx = makeCtx({
      session: {
        durationMs: 814_000,
        apiDurationMs: 146_000, // 2m 26s (~18%)
        outputStyle: 'explanatory',
        thinkingEnabled: true,
        agentState: 'thinking',
        cycleMode: 'auto',
        toolConfirmationPending: true,
        turnCount: 8,
        compactionCount: 1,
      },
      agents: {
        subagents: [
          { name: 'qa-1', role: 'qa', status: 'running' },
          { name: 'ui-1', role: 'ui', status: 'running' },
          { name: 'doc-1', role: 'docs', status: 'done' },
        ],
      },
      sandbox: {
        enabled: true,
        allowNetwork: false,
        profileName: 'Workspace Write',
      },
    });

    expect((await evalOne({ id: 'sa1', type: 'subagents' }, ctx))?.text).toBe('2/3 agents');
    expect((await evalOne({ id: 'sa2', type: 'subagents', showRoles: true }, ctx))?.text).toBe(
      '2/3 (qa, ui)',
    );

    expect((await evalOne({ id: 'sb1', type: 'sandbox' }, ctx))?.text).toBe('sandbox');
    expect((await evalOne({ id: 'sb2', type: 'sandbox', style: 'profile' }, ctx))?.text).toBe(
      'Workspace Write',
    );
    expect((await evalOne({ id: 'sb3', type: 'sandbox', rawValue: true }, ctx))?.text).toBe('on');
    expect(
      await evalOne(
        { id: 'sb4', type: 'sandbox', hideWhenOff: true },
        makeCtx({ sandbox: { enabled: false } }),
      ),
    ).toBeNull();

    expect((await evalOne({ id: 'cm1', type: 'cycle-mode' }, ctx))?.text).toBe('⚡ Auto');
    expect(
      (
        await evalOne(
          { id: 'cm2', type: 'cycle-mode' },
          makeCtx({ session: { cycleMode: 'plan' } }),
        )
      )?.text,
    ).toBe('◫ Plan');
    expect(
      (
        await evalOne(
          { id: 'cm3', type: 'cycle-mode' },
          makeCtx({ session: { cycleMode: 'on-request' } }),
        )
      )?.text,
    ).toBe('on-request');

    expect((await evalOne({ id: 'os1', type: 'output-style' }, ctx))?.text).toBe('explanatory');
    expect(
      await evalOne(
        { id: 'os2', type: 'output-style', hideDefault: true },
        makeCtx({ session: { outputStyle: 'default' } }),
      ),
    ).toBeNull();
    expect(
      (
        await evalOne(
          { id: 'os3', type: 'output-style', hideDefault: false },
          makeCtx({ session: { outputStyle: 'default' } }),
        )
      )?.text,
    ).toBe('default');

    expect((await evalOne({ id: 'th1', type: 'thinking' }, ctx))?.text).toBe('✦ think');
    expect(
      await evalOne(
        { id: 'th2', type: 'thinking', mode: 'active' },
        makeCtx({ session: { thinkingEnabled: true, agentState: 'working' } }),
      ),
    ).toBeNull();

    expect((await evalOne({ id: 'ad1', type: 'api-duration' }, ctx))?.text).toBe(
      'API 2m 26s (18%)',
    );
    expect((await evalOne({ id: 'ad2', type: 'api-duration', showRatio: false }, ctx))?.text).toBe(
      'API 2m 26s',
    );

    const confirmSeg = await evalOne({ id: 'tc1', type: 'tool-confirmation' }, ctx);
    expect(confirmSeg?.text).toBe('❗ CONFIRM');
    expect(confirmSeg?.fg).toBe('danger');
    expect(confirmSeg?.bold).toBe(true);
    const customConfirm = await evalOne(
      { id: 'tc2', type: 'tool-confirmation', label: 'APPROVE' },
      ctx,
    );
    expect(customConfirm?.text).toBe('❗ APPROVE');
    expect(
      await evalOne(
        { id: 'tc3', type: 'tool-confirmation' },
        makeCtx({ session: { toolConfirmationPending: false } }),
      ),
    ).toBeNull();

    expect((await evalOne({ id: 'tn1', type: 'turn-count' }, ctx))?.text).toBe('8t · 1c');
    expect(
      (await evalOne({ id: 'tn2', type: 'turn-count', showCompactions: false }, ctx))?.text,
    ).toBe('8 turns');
  });

  it('renders pr-status and git-remote with clickable HTTPS URLs', async () => {
    const ctx = makeCtx({
      vcs: {
        type: 'git',
        branch: 'feat/v2',
        remoteHost: 'github.com',
        remoteOwner: 'dev',
        remoteRepo: 'xstatusline',
        pr: {
          number: 142,
          url: 'https://github.com/dev/xstatusline/pull/142',
          reviewState: 'APPROVED',
          isDraft: false,
        },
      },
    });

    const prSeg = await evalOne({ id: 'pr1', type: 'pr-status' }, ctx);
    expect(prSeg?.text).toBe('#142 ✓');
    expect(prSeg?.fg).toBe('success');
    expect(prSeg?.linkUrl).toBe('https://github.com/dev/xstatusline/pull/142');

    const draftPr = await evalOne(
      { id: 'pr2', type: 'pr-status' },
      makeCtx({
        vcs: {
          type: 'git',
          pr: {
            number: 99,
            url: 'https://github.com/dev/xstatusline/pull/99',
            reviewState: 'CHANGES_REQUESTED',
            isDraft: true,
          },
        },
      }),
    );
    expect(draftPr?.text).toBe('#99 draft ✗');
    expect(draftPr?.fg).toBe('muted');

    const remoteSeg = await evalOne({ id: 'gr1', type: 'git-remote' }, ctx);
    expect(remoteSeg?.text).toBe('dev/xstatusline');
    expect(remoteSeg?.linkUrl).toBe('https://github.com/dev/xstatusline');

    const repoOnly = await evalOne(
      { id: 'gr2', type: 'git-remote', format: 'repo', clickable: false },
      ctx,
    );
    expect(repoOnly?.text).toBe('xstatusline');
    expect(repoOnly?.linkUrl).toBeUndefined();
  });

  it('suppresses duplicate percentage when context-bar sits adjacent to used-mode context-percentage', async () => {
    const defaultConfig = createDefaultConfig();
    const defaultBar = defaultConfig.lines[0]!.find((w) => w.type === 'context-bar');
    expect(defaultBar?.showPercentage).toBe(false);

    const ctx = makeCtx({ contextWindow: { usedPercent: 42 } });

    // 1. context-bar (showPercentage: true) next to context-percentage (used) -> no "42% 42%"
    const adjacent = await evaluateLine(
      [
        { id: '1', type: 'context-bar', width: 6, showPercentage: true, merge: 'merge' },
        { id: '2', type: 'context-percentage', mode: 'used' },
      ],
      ctx,
    );
    expect(adjacent.segments.map((s) => s.text)).toEqual(['███░░░', '42%']);

    // 2. Standalone context-bar with showPercentage: true still shows inline %
    const standalone = await evaluateLine(
      [{ id: '1', type: 'context-bar', width: 6, showPercentage: true }],
      ctx,
    );
    expect(standalone.segments.map((s) => s.text)).toEqual(['███░░░ 42%']);

    // 3. Adjacent to remaining-mode context-percentage keeps both (not duplicate)
    const remaining = await evaluateLine(
      [
        { id: '1', type: 'context-bar', width: 6, showPercentage: true },
        { id: '2', type: 'context-percentage', mode: 'remaining' },
      ],
      ctx,
    );
    expect(remaining.segments.map((s) => s.text)).toEqual(['███░░░ 42%', '58% left']);
  });

  it('renders muted turn-0 baseline display for context/cache/speed/tokens/cost, respects hideWhenZero and harness compat', async () => {
    const turn0Claude = makeCtx({
      harness: { id: 'claude', displayName: 'Claude' },
      session: { durationMs: 0, apiDurationMs: 0 },
      contextWindow: { maxTokens: 200_000 },
      tokens: undefined,
      promptCache: undefined,
      speed: undefined,
      cost: undefined,
      quotas: undefined,
      vcs: undefined,
    });

    // Context widgets
    const bar0 = await evalOne({ id: 'c1', type: 'context-bar', width: 6 }, turn0Claude);
    expect(bar0?.text).toBe('░░░░░░');
    expect(bar0?.fg).toBe('muted');
    expect(bar0?.dim).toBe(true);
    expect(
      await evalOne({ id: 'c1h', type: 'context-bar', hideWhenZero: true }, turn0Claude),
    ).toBeNull();

    const pct0 = await evalOne({ id: 'c2', type: 'context-percentage' }, turn0Claude);
    expect(pct0?.text).toBe('0%');
    expect(pct0?.fg).toBe('muted');
    expect(
      (await evalOne({ id: 'c2r', type: 'context-percentage', mode: 'remaining' }, turn0Claude))
        ?.text,
    ).toBe('100% left');
    expect(
      await evalOne({ id: 'c2h', type: 'context-percentage', hideWhenZero: true }, turn0Claude),
    ).toBeNull();

    const usable0 = await evalOne({ id: 'c3', type: 'context-usable' }, turn0Claude);
    expect(usable0?.text).toBe('usable 0%');
    expect(usable0?.fg).toBe('muted');
    expect(
      await evalOne({ id: 'c3h', type: 'context-usable', hideWhenZero: true }, turn0Claude),
    ).toBeNull();

    const len0 = await evalOne({ id: 'c4', type: 'context-length' }, turn0Claude);
    expect(len0?.text).toBe('0/200k');
    expect(len0?.fg).toBe('muted');
    const lenNoMax = await evalOne(
      { id: 'c4b', type: 'context-length' },
      makeCtx({ contextWindow: undefined }),
    );
    expect(lenNoMax?.text).toBe('0');
    expect(
      await evalOne({ id: 'c4h', type: 'context-length', hideWhenZero: true }, turn0Claude),
    ).toBeNull();

    // Cache widgets (cache-rate on all harnesses, cache-timer ONLY on claude!)
    const cacheRate0 = await evalOne({ id: 'cr1', type: 'cache-rate' }, turn0Claude);
    expect(cacheRate0?.text).toBe('🧊 0%');
    expect(cacheRate0?.fg).toBe('muted');
    expect(
      (await evalOne({ id: 'cr1r', type: 'cache-rate', rawValue: true }, turn0Claude))?.text,
    ).toBe('0%');
    expect(
      await evalOne({ id: 'cr1h', type: 'cache-rate', hideWhenZero: true }, turn0Claude),
    ).toBeNull();

    const cacheTimerClaude = await evalOne({ id: 'ct1', type: 'cache-timer' }, turn0Claude);
    expect(cacheTimerClaude?.text).toBe('🧊 cold');
    expect(cacheTimerClaude?.fg).toBe('muted');
    expect(
      (await evalOne({ id: 'ct1r', type: 'cache-timer', rawValue: true }, turn0Claude))?.text,
    ).toBe('cold');
    expect(
      await evalOne({ id: 'ct1h', type: 'cache-timer', hideWhenZero: true }, turn0Claude),
    ).toBeNull();

    // Incompatible harnesses (grok/agy/codex) MUST still return null for cache-timer
    for (const h of ['grok', 'agy', 'codex'] as const) {
      expect(
        await evalOne(
          { id: `ct-${h}`, type: 'cache-timer' },
          makeCtx({ harness: { id: h, displayName: h }, promptCache: undefined }),
        ),
      ).toBeNull();
    }

    // Token speed baseline
    const speed0 = await evalOne({ id: 'sp1', type: 'token-speed' }, turn0Claude);
    expect(speed0?.text).toBe('⚡ 0.0 tok/s');
    expect(speed0?.fg).toBe('muted');
    expect(
      (
        await evalOne(
          { id: 'sp2', type: 'token-speed', style: 'compact', precision: 2 },
          turn0Claude,
        )
      )?.text,
    ).toBe('⚡ 0.00 t/s');
    expect(
      (await evalOne({ id: 'sp3', type: 'token-speed', rawValue: true }, turn0Claude))?.text,
    ).toBe('0.0');
    expect(
      await evalOne({ id: 'sp4', type: 'token-speed', hideWhenZero: true }, turn0Claude),
    ).toBeNull();

    // Token counters baseline
    expect((await evalOne({ id: 'ti', type: 'tokens-input' }, turn0Claude))?.text).toBe('in 0');
    expect((await evalOne({ id: 'to', type: 'tokens-output' }, turn0Claude))?.text).toBe('out 0');
    expect((await evalOne({ id: 'tc', type: 'tokens-cached' }, turn0Claude))?.text).toBe('💾 0');
    expect((await evalOne({ id: 'tt', type: 'tokens-total' }, turn0Claude))?.text).toBe('tot 0');
    expect(
      await evalOne({ id: 'tih', type: 'tokens-input', hideWhenZero: true }, turn0Claude),
    ).toBeNull();

    // Cost, burn rate, API duration, session clock baseline
    const cost0 = await evalOne({ id: 'co', type: 'session-cost' }, turn0Claude);
    expect(cost0?.text).toBe('💰$0.00');
    expect(cost0?.fg).toBe('muted');
    expect(
      await evalOne({ id: 'coh', type: 'session-cost', hideWhenZero: true }, turn0Claude),
    ).toBeNull();

    // AGY Enterprise without cost still hides session-cost
    expect(
      await evalOne(
        { id: 'co-ent', type: 'session-cost' },
        makeCtx({
          harness: { id: 'agy', displayName: 'AGY', planTier: 'Enterprise' },
          cost: undefined,
        }),
      ),
    ).toBeNull();

    expect((await evalOne({ id: 'cr', type: 'cost-rate' }, turn0Claude))?.text).toBe('$0.00/hr');
    expect((await evalOne({ id: 'ad', type: 'api-duration' }, turn0Claude))?.text).toBe('API 0s');
    expect(
      (await evalOne({ id: 'ad-raw', type: 'api-duration', rawValue: true }, turn0Claude))?.text,
    ).toBe('0s');
    expect((await evalOne({ id: 'sc', type: 'session-clock' }, turn0Claude))?.text).toBe('🕒 0s');
    expect(
      await evalOne({ id: 'adh', type: 'api-duration', hideWhenZero: true }, turn0Claude),
    ).toBeNull();
    expect(
      await evalOne({ id: 'sch', type: 'session-clock', hideWhenZero: true }, turn0Claude),
    ).toBeNull();

    // Codex never reports API duration: api-duration and `basis: 'api'` cost-rate still hide,
    // while session-clock and clock-basis cost-rate (enriched via the Codex MCP tracker and
    // native `usage.cost`) render muted zero baselines
    const turn0Codex = makeCtx({
      harness: { id: 'codex', displayName: 'Codex' },
      session: {},
      cost: undefined,
    });
    const cdxRate0 = await evalOne({ id: 'cdx-cr', type: 'cost-rate' }, turn0Codex);
    expect(cdxRate0?.text).toBe('$0.00/hr');
    expect(cdxRate0?.fg).toBe('muted');
    expect(
      await evalOne({ id: 'cdx-cr-api', type: 'cost-rate', basis: 'api' }, turn0Codex),
    ).toBeNull();
    const cdxRate = await evalOne(
      { id: 'cdx-cr-live', type: 'cost-rate' },
      makeCtx({
        harness: { id: 'codex', displayName: 'Codex' },
        session: { durationMs: 600_000 },
        cost: { totalUsd: 0.5 },
      }),
    );
    expect(cdxRate?.text).toBe('$3.00/hr');
    expect(await evalOne({ id: 'cdx-ad', type: 'api-duration' }, turn0Codex)).toBeNull();
    const cdxClock0 = await evalOne({ id: 'cdx-sc', type: 'session-clock' }, turn0Codex);
    expect(cdxClock0?.text).toBe('🕒 0s');
    expect(cdxClock0?.fg).toBe('muted');
    expect(cdxClock0?.dim).toBe(true);
    expect(
      await evalOne({ id: 'cdx-sc-hide', type: 'session-clock', hideWhenZero: true }, turn0Codex),
    ).toBeNull();

    // turn-count defaults to hideWhenZero: true, and falls back to muted 0 turns when hideWhenZero: false
    for (const h of ['claude', 'agy', 'grok', 'codex'] as const) {
      const turn0Harness = makeCtx({
        harness: { id: h, displayName: h },
        session: {},
      });
      expect(await evalOne({ id: `tc-def-${h}`, type: 'turn-count' }, turn0Harness)).toBeNull();
      const tcZero = await evalOne(
        { id: `tc-show-${h}`, type: 'turn-count', hideWhenZero: false },
        turn0Harness,
      );
      expect(tcZero?.text).toBe('0 turns');
      expect(tcZero?.fg).toBe('muted');
      expect(tcZero?.dim).toBe(true);
    }
    expect(
      (
        await evalOne(
          { id: 'tc-raw-0', type: 'turn-count', hideWhenZero: false, rawValue: true },
          turn0Claude,
        )
      )?.text,
    ).toBe('0');
    expect(
      await evalOne(
        { id: 'tc-explicit-0-hide', type: 'turn-count' },
        makeCtx({ session: { turnCount: 0 } }),
      ),
    ).toBeNull();
    const tcExplicit0Show = await evalOne(
      { id: 'tc-explicit-0-show', type: 'turn-count', hideWhenZero: false },
      makeCtx({ session: { turnCount: 0 } }),
    );
    expect(tcExplicit0Show?.text).toBe('0 turns');
    expect(tcExplicit0Show?.fg).toBe('muted');
    expect(tcExplicit0Show?.dim).toBe(true);

    // Conditional/event widgets remain hidden when absent/inactive
    for (const eventType of [
      'vim-mode',
      'fast-mode',
      'turn-timer',
      'agent-state',
      'tool-confirmation',
      'lines-changed',
      'git-changes',
      'pr-status',
      'subagents',
      'banked-resets',
    ] as const) {
      expect(await evalOne({ id: `ev-${eventType}`, type: eventType }, turn0Claude)).toBeNull();
    }

    // Core quota widgets render muted dimmed placeholders by default and hide when hideWhenEmpty: true
    const empty5h = await evalOne({ id: 'ev-rl5', type: 'rate-limit-5h' }, turn0Claude);
    expect(empty5h).toMatchObject({ text: '5h --', fg: 'muted', dim: true, priority: 25 });
    const empty7d = await evalOne({ id: 'ev-rl7', type: 'rate-limit-weekly' }, turn0Claude);
    expect(empty7d).toMatchObject({ text: '7d --', fg: 'muted', dim: true, priority: 25 });
    expect(
      await evalOne({ id: 'ev-rl5-hide', type: 'rate-limit-5h', hideWhenEmpty: true }, turn0Claude),
    ).toBeNull();
    expect(
      await evalOne(
        { id: 'ev-rl7-hide', type: 'rate-limit-weekly', hideWhenEmpty: true },
        turn0Claude,
      ),
    ).toBeNull();
  });

  it('honors explicit context-usable threshold over adapter usablePercent, and derives context-length from remainingPercent', async () => {
    const precomputedCtx = makeCtx({
      contextWindow: {
        maxTokens: 200_000,
        usedPercent: 42,
        remainingPercent: 58,
        usablePercent: 52.5, // adapter default (42 / 80)
      },
    });

    // Omitted threshold -> uses adapter precomputed usablePercent (e.g. Grok auto_compact_threshold)
    const defaultUsable = await evalOne({ id: 'u1', type: 'context-usable' }, precomputedCtx);
    expect(defaultUsable?.text).toBe('usable 53%');

    // Explicit threshold: 70 -> overrides adapter usablePercent (42 / 70 = 60%)
    const customUsable = await evalOne(
      { id: 'u2', type: 'context-usable', threshold: 70 },
      precomputedCtx,
    );
    expect(customUsable?.text).toBe('usable 60%');

    // context-length derives usedTokens when only remainingPercent + maxTokens are provided
    const remOnlyCtx = makeCtx({
      contextWindow: { maxTokens: 200_000, remainingPercent: 75 },
    });
    const derivedLen = await evalOne({ id: 'cl1', type: 'context-length' }, remOnlyCtx);
    expect(derivedLen?.text).toBe('50k/200k');
  });

  it('applies globalFg override precedence while preserving badge contrast and explicit widget fg', async () => {
    const ctx = makeCtx();
    ctx.config.globalFg = '#ff8800';

    // Regular widget inherits globalFg over theme default
    const modelSeg = await evalOne({ id: 'gf1', type: 'model' }, ctx);
    expect(modelSeg?.fg).toBe('#ff8800');

    // Explicit widget fg still takes precedence over globalFg
    const explicitSeg = await evalOne({ id: 'gf2', type: 'model', fg: '#00ffaa' }, ctx);
    expect(explicitSeg?.fg).toBe('#00ffaa');

    // Self-colored badge keeps badge.fg contrast when globalBg is unset
    const badgeSeg = await evalOne({ id: 'gf3', type: 'harness', style: 'badge' }, ctx);
    expect(badgeSeg?.fg).toBe(ctx.theme.harnessBadges.claude.fg);

    // When globalBg is ALSO set, globalFg applies cleanly
    ctx.config.globalBg = '#111111';
    const badgeOverridden = await evalOne({ id: 'gf4', type: 'harness', style: 'badge' }, ctx);
    expect(badgeOverridden?.fg).toBe('#ff8800');
  });

  it('avoids duplicate text labels under iconStyle="text" and exposes full harness names & Codex fast-mode compat', async () => {
    const textCtx = makeCtx(
      {
        session: { agentState: 'thinking', fastMode: true },
        promptCache: { warm: false, recacheTokensIfCold: 12_000 },
      },
      'text',
    );

    expect((await evalOne({ id: 'tx1', type: 'harness', style: 'badge' }, textCtx))?.text).toBe(
      'CLAUDE',
    );
    expect((await evalOne({ id: 'tx2', type: 'harness', style: 'full' }, textCtx))?.text).toBe(
      'Claude Code',
    );
    expect((await evalOne({ id: 'tx3', type: 'fast-mode' }, textCtx))?.text).toBe('FAST');
    expect((await evalOne({ id: 'tx4', type: 'agent-state' }, textCtx))?.text).toBe('thinking');
    expect((await evalOne({ id: 'tx5', type: 'cache-timer' }, textCtx))?.text).toBe('cold');
    expect(
      (await evalOne({ id: 'tx6', type: 'cache-timer', showRecacheCost: true }, textCtx))?.text,
    ).toBe('cold ~12k');

    const warmNoTtlText = makeCtx({ promptCache: { warm: true } }, 'text');
    expect((await evalOne({ id: 'tx7', type: 'cache-timer' }, warmNoTtlText))?.text).toBe('warm');

    // Harness full names across primary harnesses and Codex fast-mode native compat
    expect(WIDGET_REGISTRY['fast-mode'].compat.codex).toBe('native');
    const agyFull = await evalOne(
      { id: 'hf1', type: 'harness', style: 'full' },
      makeCtx({ harness: { id: 'agy', displayName: 'AGY' } }),
    );
    expect(agyFull?.text).toBe('✦ Antigravity');
    expect(WIDGET_REGISTRY.cwd.defaultOptions?.clickable).toBe(false);
  });

  it('handles account privacy, git-changes counts, GitLab MR states, expired quota pace, and numeric edge cases', async () => {
    // account: explicit showEmail: false hides email even when planTier is absent
    const emailOnlyCtx = makeCtx({
      harness: { id: 'agy', displayName: 'AGY', accountEmail: 'private@corp.com' },
    });
    expect(
      await evalOne({ id: 'ac-hide', type: 'account', showEmail: false }, emailOnlyCtx),
    ).toBeNull();
    expect((await evalOne({ id: 'ac-def', type: 'account' }, emailOnlyCtx))?.text).toBe(
      '👤 private@corp.com',
    );

    // git-changes: showCounts works both alongside diffStat and standalone
    const ctx = makeCtx();
    expect(
      (await evalOne({ id: 'gc-both', type: 'git-changes', showCounts: true }, ctx))?.text,
    ).toBe('*+12 -3 (+2 ~3 ?1) ↑2↓1');
    expect(
      (
        await evalOne(
          { id: 'gc-only', type: 'git-changes', showDiffStat: false, showCounts: true },
          ctx,
        )
      )?.text,
    ).toBe('*+2 ~3 ?1 ↑2↓1');
    expect(
      (
        await evalOne(
          { id: 'gc-dirty', type: 'git-changes' },
          makeCtx({ vcs: { type: 'git', branch: 'main', dirty: true } }),
        )
      )?.text,
    ).toBe('*');

    // pr-status: GitLab MR review states + clickable: false
    const gitlabOpened = await evalOne(
      { id: 'gl1', type: 'pr-status', clickable: false },
      makeCtx({
        vcs: {
          type: 'git',
          pr: {
            number: 77,
            url: 'https://gitlab.com/org/repo/-/merge_requests/77',
            reviewState: 'OPENED',
          },
        },
      }),
    );
    expect(gitlabOpened?.text).toBe('#77 •');
    expect(gitlabOpened?.fg).toBe('widgets.git');
    expect(gitlabOpened?.linkUrl).toBeUndefined();

    const gitlabMerged = await evalOne(
      { id: 'gl2', type: 'pr-status' },
      makeCtx({
        vcs: {
          type: 'git',
          pr: {
            number: 78,
            url: 'https://gitlab.com/org/repo/-/merge_requests/78',
            reviewState: 'MERGED',
          },
        },
      }),
    );
    expect(gitlabMerged?.text).toBe('#78 ✓');
    expect(gitlabMerged?.fg).toBe('accent');

    const gitlabDraft = await evalOne(
      { id: 'gl3', type: 'pr-status' },
      makeCtx({
        vcs: {
          type: 'git',
          pr: {
            number: 79,
            url: 'https://gitlab.com/org/repo/-/merge_requests/79',
            reviewState: 'DRAFT',
          },
        },
      }),
    );
    expect(gitlabDraft?.text).toBe('#79 draft');
    expect(gitlabDraft?.fg).toBe('muted');

    // Expired quota reset skips misleading pace/forecast markers
    const expiredQuotaCtx = makeCtx({
      quotas: {
        fiveHour: {
          usedPercent: 30,
          windowSeconds: 18_000,
          resetsAt: NOW - 60_000,
        },
      },
    });
    const expiredQuota = await evalOne(
      { id: 'qe1', type: 'rate-limit-5h', showPace: true, showForecast: true, showReset: true },
      expiredQuotaCtx,
    );
    expect(expiredQuota?.text).toBe('5h 30% (now)');
    expect(expiredQuota?.text).not.toContain('⇣');
    expect(expiredQuota?.text).not.toContain('→');

    // Numeric & AGY enterprise edge cases
    expect(formatCompactNumber(999_950)).toBe('1M');
    expect(formatCompactNumber(Number.NaN)).toBe('0');
    expect(formatCompactNumber(-5)).toBe('0');

    const nanCached = await evalOne(
      { id: 'nc1', type: 'tokens-cached' },
      makeCtx({ tokens: { cachedRead: Number.NaN, cachedWrite: Number.POSITIVE_INFINITY } }),
    );
    expect(nanCached?.text).toBe('💾 0');
    expect(nanCached?.dim).toBe(true);

    const pureDel = await evalOne(
      { id: 'pd1', type: 'lines-changed' },
      makeCtx({ cost: { linesAdded: 0, linesRemoved: 15 } }),
    );
    expect(pureDel?.text).toBe('+0 -15');
    expect(pureDel?.fg).toBe('widgets.gitRemoved');

    expect(
      await evalOne(
        { id: 'cr-ent', type: 'cost-rate' },
        makeCtx({
          harness: { id: 'agy', displayName: 'AGY', planTier: 'Enterprise' },
          cost: undefined,
        }),
      ),
    ).toBeNull();
  });

  it('enforces custom-command preview safety, SGR-only preserveColors, and HTTP(S)-only PR/remote links', async () => {
    // 1. allowCustomCommands: false renders static placeholder without spawning a shell
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xsl-widget-sec-'));
    const markerFile = path.join(tmpDir, 'should-not-exist');
    try {
      const safeCtx: WidgetContext = {
        ...makeCtx({ workspace: { cwd: tmpDir } }),
        allowCustomCommands: false,
      };
      const blocked = await evalOne(
        {
          id: 'sec-cmd-1',
          type: 'custom-command',
          command: `node -e "require('fs').writeFileSync(${JSON.stringify(markerFile)}, 'pwn')"`,
        },
        safeCtx,
      );
      expect(blocked).not.toBeNull();
      expect(blocked?.text.startsWith('⚡ ')).toBe(true);
      expect(fs.existsSync(markerFile)).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    // 2. preserveColors: true retains SGR color codes while stripping OSC 52 / CSI 2J escapes
    const liveCtx = makeCtx({ workspace: { cwd: process.cwd() } });
    const filteredColor = await evalOne(
      {
        id: 'sec-cmd-2',
        type: 'custom-command',
        command: `node -e "process.stdout.write('\\x1b]52;c;AAAA\\x07\\x1b[2J\\x1b[32msafe\\x1b[0m')"`,
        preserveColors: true,
        timeoutMs: 2000,
      },
      liveCtx,
    );
    expect(filteredColor?.rawAnsi).toBe(true);
    expect(filteredColor?.text).toBe('\u001B[32msafe\u001B[0m');

    // 3. pr-status rejects non-HTTP(S) link schemes (javascript:, file:)
    const jsPr = await evalOne(
      { id: 'sec-pr-1', type: 'pr-status' },
      makeCtx({
        vcs: {
          type: 'git',
          pr: { number: 7, url: 'javascript:alert(1)' },
        },
      }),
    );
    expect(jsPr?.text).toBe('#7');
    expect(jsPr?.linkUrl).toBeUndefined();

    const filePr = await evalOne(
      { id: 'sec-pr-2', type: 'pr-status' },
      makeCtx({
        vcs: {
          type: 'git',
          pr: { number: 8, url: 'file:///etc/passwd' },
        },
      }),
    );
    expect(filePr?.linkUrl).toBeUndefined();

    // 4. git-remote rejects unsafe remoteHost values containing credentials/paths/spaces
    const badRemote = await evalOne(
      { id: 'sec-gr-1', type: 'git-remote' },
      makeCtx({
        vcs: {
          type: 'git',
          remoteHost: 'attacker.example@github.com',
          remoteOwner: 'org',
          remoteRepo: 'repo',
        },
      }),
    );
    expect(badRemote?.text).toBe('org/repo');
    expect(badRemote?.linkUrl).toBeUndefined();
  });
});

describe('Phase 1b: 20 New Widgets & Cross-Harness Upgrades', () => {
  it('renders session-id, active-agent, artifacts, background-tasks, pending-input, and profile widgets', async () => {
    const ctx = makeCtx({
      harness: { id: 'codex', displayName: 'Codex', profile: 'work-prod' },
      session: { id: 'sess-abcdef0123456789', pendingInputCount: 2 },
      agents: { activeName: 'planner', artifacts: 3, backgroundTasks: 4 },
    });

    // session-id: default length 8, custom length, full, rawValue, glyph override, missing
    expect((await evalOne({ id: 'sid1', type: 'session-id' }, ctx))?.text).toBe('🆔 sess-abc');
    expect((await evalOne({ id: 'sid2', type: 'session-id', length: 12 }, ctx))?.text).toBe(
      '🆔 sess-abcdef0',
    );
    expect((await evalOne({ id: 'sid3', type: 'session-id', length: 'full' }, ctx))?.text).toBe(
      '🆔 sess-abcdef0123456789',
    );
    expect((await evalOne({ id: 'sid4', type: 'session-id', rawValue: true }, ctx))?.text).toBe(
      'sess-abc',
    );
    expect((await evalOne({ id: 'sid5', type: 'session-id', glyph: '#' }, ctx))?.text).toBe(
      '# sess-abc',
    );
    const emptySid = await evalOne({ id: 'sid6', type: 'session-id' }, makeCtx({ session: {} }));
    expect(emptySid?.text).toBe('🆔 session-id');
    expect(emptySid?.fg).toBe('muted');
    expect(emptySid?.dim).toBe(true);
    expect(
      await evalOne(
        { id: 'sid7', type: 'session-id', hideWhenEmpty: true },
        makeCtx({ session: {} }),
      ),
    ).toBeNull();
    expect(WIDGET_REGISTRY['session-id'].compat).toEqual({
      claude: 'native',
      agy: 'native',
      grok: 'native',
      codex: 'native',
      pi: 'native',
    });

    // active-agent
    expect((await evalOne({ id: 'aa1', type: 'active-agent' }, ctx))?.text).toBe('🤖 planner');
    expect((await evalOne({ id: 'aa2', type: 'active-agent', showIcon: false }, ctx))?.text).toBe(
      'planner',
    );
    expect((await evalOne({ id: 'aa3', type: 'active-agent', rawValue: true }, ctx))?.text).toBe(
      'planner',
    );
    expect(
      await evalOne({ id: 'aa4', type: 'active-agent' }, makeCtx({ agents: undefined })),
    ).toBeNull();
    expect(WIDGET_REGISTRY['active-agent'].compat).toEqual({
      claude: 'native',
      agy: 'native',
      grok: 'hidden',
      codex: 'hidden',
      pi: 'hidden',
    });

    // artifacts (hideWhenZero default true)
    expect((await evalOne({ id: 'art1', type: 'artifacts' }, ctx))?.text).toBe('📦 3');
    expect((await evalOne({ id: 'art2', type: 'artifacts', rawValue: true }, ctx))?.text).toBe('3');
    const zeroAgentsCtx = makeCtx({
      agents: { artifacts: 0, backgroundTasks: 0 },
      session: { pendingInputCount: 0 },
    });
    expect(await evalOne({ id: 'art3', type: 'artifacts' }, zeroAgentsCtx)).toBeNull();
    const zeroArtShown = await evalOne(
      { id: 'art4', type: 'artifacts', hideWhenZero: false },
      zeroAgentsCtx,
    );
    expect(zeroArtShown?.text).toBe('📦 0');
    expect(zeroArtShown?.fg).toBe('muted');
    expect(zeroArtShown?.dim).toBe(true);

    // background-tasks (hideWhenZero default true)
    const tasksSeg = await evalOne({ id: 'bt1', type: 'background-tasks' }, ctx);
    expect(tasksSeg?.text).toBe('📋 4');
    expect(tasksSeg?.fg).toBe('info');
    expect(await evalOne({ id: 'bt2', type: 'background-tasks' }, zeroAgentsCtx)).toBeNull();
    expect(
      (await evalOne({ id: 'bt3', type: 'background-tasks', hideWhenZero: false }, zeroAgentsCtx))
        ?.text,
    ).toBe('📋 0');

    // pending-input (hideWhenZero default true)
    const pendingSeg = await evalOne({ id: 'pi1', type: 'pending-input' }, ctx);
    expect(pendingSeg?.text).toBe('📥 2');
    expect(pendingSeg?.fg).toBe('warn');
    expect(await evalOne({ id: 'pi2', type: 'pending-input' }, zeroAgentsCtx)).toBeNull();
    expect(
      (await evalOne({ id: 'pi3', type: 'pending-input', hideWhenZero: false }, zeroAgentsCtx))
        ?.text,
    ).toBe('📥 0');

    // AGY turn-0 omitted subagents/artifacts/background-tasks/pending-input fall back to muted 0 when hideWhenZero: false
    const agyTurn0 = makeCtx({
      harness: { id: 'agy', displayName: 'AGY' },
      agents: undefined,
      session: {},
    });
    const claudeTurn0 = makeCtx({
      harness: { id: 'claude', displayName: 'Claude' },
      agents: undefined,
      session: {},
    });

    expect(await evalOne({ id: 'sub0-hide', type: 'subagents' }, agyTurn0)).toBeNull();
    const sub0Show = await evalOne(
      { id: 'sub0-show', type: 'subagents', hideWhenZero: false },
      agyTurn0,
    );
    expect(sub0Show?.text).toBe('0/0 agents');
    expect(sub0Show?.fg).toBe('muted');
    expect(sub0Show?.dim).toBe(true);
    expect(
      (
        await evalOne(
          { id: 'sub0-raw', type: 'subagents', hideWhenZero: false, rawValue: true },
          agyTurn0,
        )
      )?.text,
    ).toBe('0/0');
    expect(
      await evalOne({ id: 'sub0-claude', type: 'subagents', hideWhenZero: false }, claudeTurn0),
    ).toBeNull();
    const subDone = await evalOne(
      { id: 'sub-done', type: 'subagents' },
      makeCtx({
        harness: { id: 'agy', displayName: 'AGY' },
        agents: { subagents: [{ name: 'research-1', status: 'completed', role: 'research' }] },
      }),
    );
    expect(subDone?.text).toBe('0/1 agents');
    expect(subDone?.fg).toBe('muted');
    expect(subDone?.dim).toBeUndefined();

    expect(await evalOne({ id: 'art0-hide', type: 'artifacts' }, agyTurn0)).toBeNull();
    const art0Show = await evalOne(
      { id: 'art0-show', type: 'artifacts', hideWhenZero: false },
      agyTurn0,
    );
    expect(art0Show?.text).toBe('📦 0');
    expect(art0Show?.fg).toBe('muted');
    expect(art0Show?.dim).toBe(true);
    expect(
      await evalOne({ id: 'art0-claude', type: 'artifacts', hideWhenZero: false }, claudeTurn0),
    ).toBeNull();

    expect(await evalOne({ id: 'bt0-hide', type: 'background-tasks' }, agyTurn0)).toBeNull();
    const bt0Show = await evalOne(
      { id: 'bt0-show', type: 'background-tasks', hideWhenZero: false },
      agyTurn0,
    );
    expect(bt0Show?.text).toBe('📋 0');
    expect(bt0Show?.fg).toBe('muted');
    expect(bt0Show?.dim).toBe(true);
    expect(
      await evalOne(
        { id: 'bt0-claude', type: 'background-tasks', hideWhenZero: false },
        claudeTurn0,
      ),
    ).toBeNull();

    expect(await evalOne({ id: 'pi0-hide', type: 'pending-input' }, agyTurn0)).toBeNull();
    const pi0Show = await evalOne(
      { id: 'pi0-show', type: 'pending-input', hideWhenZero: false },
      agyTurn0,
    );
    expect(pi0Show?.text).toBe('📥 0');
    expect(pi0Show?.fg).toBe('muted');
    expect(pi0Show?.dim).toBe(true);
    expect(
      await evalOne({ id: 'pi0-claude', type: 'pending-input', hideWhenZero: false }, claudeTurn0),
    ).toBeNull();

    // profile (hideDefault default true, Codex native)
    expect((await evalOne({ id: 'pr1', type: 'profile' }, ctx))?.text).toBe('🪪 work-prod');
    expect((await evalOne({ id: 'pr2', type: 'profile', rawValue: true }, ctx))?.text).toBe(
      'work-prod',
    );
    const defaultProfileCtx = makeCtx({
      harness: { id: 'codex', displayName: 'Codex', profile: 'default' },
    });
    expect(await evalOne({ id: 'pr3', type: 'profile' }, defaultProfileCtx)).toBeNull();
    expect(
      (await evalOne({ id: 'pr4', type: 'profile', hideDefault: false }, defaultProfileCtx))?.text,
    ).toBe('🪪 default');
    expect(WIDGET_REGISTRY.profile.compat).toEqual({
      claude: 'hidden',
      agy: 'hidden',
      grok: 'hidden',
      codex: 'native',
      pi: 'hidden',
    });
  });

  it('renders context-window and exceeds-200k widgets across styles and number formats', async () => {
    const ctx200k = makeCtx({
      contextWindow: { maxTokens: 200_000 },
      session: { exceeds200k: false },
    });
    expect((await evalOne({ id: 'cw1', type: 'context-window' }, ctx200k))?.text).toBe('200k');
    expect(
      (await evalOne({ id: 'cw2', type: 'context-window', showIcon: true }, ctx200k))?.text,
    ).toBe('📊 200k');
    expect(
      await evalOne({ id: 'cw3', type: 'context-window' }, makeCtx({ contextWindow: undefined })),
    ).toBeNull();

    const ctx1m = makeCtx({
      contextWindow: { maxTokens: 1_000_000 },
      session: { exceeds200k: true },
    });
    expect((await evalOne({ id: 'cw4', type: 'context-window' }, ctx1m))?.text).toBe('1M');
    expect(
      (
        await evalOne(
          { id: 'cw5', type: 'context-window', numberFormat: { style: 'precise', decimals: 1 } },
          ctx1m,
        )
      )?.text,
    ).toBe('1.0M');

    // exceeds-200k badge, text style, rawValue, and iconStyle:'text' deduplication
    expect(await evalOne({ id: 'ex0', type: 'exceeds-200k' }, ctx200k)).toBeNull();
    const badge = await evalOne({ id: 'ex1', type: 'exceeds-200k' }, ctx1m);
    expect(badge?.text).toBe('🚨 >200k');
    expect(badge?.bold).toBe(true);
    expect(badge?.bg).toBe('danger');
    expect(badge?.fg).toBe(ctx1m.theme.bg);

    const textStyle = await evalOne({ id: 'ex2', type: 'exceeds-200k', style: 'text' }, ctx1m);
    expect(textStyle?.text).toBe('🚨 >200k');
    expect(textStyle?.bg).toBeUndefined();
    expect(textStyle?.fg).toBe('danger');
    expect(textStyle?.bold).toBe(true);

    const rawEx = await evalOne({ id: 'ex3', type: 'exceeds-200k', rawValue: true }, ctx1m);
    expect(rawEx?.text).toBe('>200k');
    expect(rawEx?.bg).toBeUndefined();

    const textIconsEx = await evalOne(
      { id: 'ex4', type: 'exceeds-200k' },
      makeCtx({ session: { exceeds200k: true } }, 'text'),
    );
    expect(textIconsEx?.text).toBe('>200k');
  });

  it('renders cache-io, cache-misses, and last-cache-miss widgets across modes and scopes', async () => {
    const ctx = makeCtx({
      tokens: {
        input: 100_000,
        output: 12_000,
        cachedRead: 80_000,
        cachedWrite: 20_000,
        turnInput: 10_000,
        turnCachedRead: 40_000,
        turnCachedWrite: 5_000,
      },
      promptCache: {
        hitRatio: 0.85,
        warm: true,
        requests: 15,
        misses: 2,
        missRecacheTokens: 42_500,
        recacheTokensIfCold: 69_200,
        lastMissAt: NOW - 3 * 60_000,
        lastMissCause: {
          causes: ['tools_changed'],
          toolsAdded: 2,
        },
      },
    });

    // cache-io: turn scope (default) vs session scope, modes read/write/both, showShare, hideWhenZero
    expect((await evalOne({ id: 'cio1', type: 'cache-io' }, ctx))?.text).toBe(
      '💾 R:40k W:5k (82%)',
    );
    expect((await evalOne({ id: 'cio2', type: 'cache-io', mode: 'read' }, ctx))?.text).toBe(
      '💾 R:40k (73%)',
    );
    expect((await evalOne({ id: 'cio3', type: 'cache-io', mode: 'write' }, ctx))?.text).toBe(
      '💾 W:5k (9%)',
    );
    expect(
      (await evalOne({ id: 'cio4', type: 'cache-io', scope: 'session', showShare: false }, ctx))
        ?.text,
    ).toBe('💾 R:80k W:20k');
    expect((await evalOne({ id: 'cio5', type: 'cache-io', rawValue: true }, ctx))?.text).toBe(
      '40k/5k',
    );

    // Codex inclusive denominator for cache-io share
    const codexIoCtx = makeCtx({
      harness: { id: 'codex', displayName: 'Codex' },
      tokens: { input: 50_000, cachedRead: 40_000, cachedWrite: 0 },
    });
    expect((await evalOne({ id: 'cio6', type: 'cache-io', mode: 'read' }, codexIoCtx))?.text).toBe(
      '💾 R:40k (80%)',
    );

    // cache-io hideWhenZero default true vs false
    const zeroCacheCtx = makeCtx({ tokens: { input: 1000, cachedRead: 0, cachedWrite: 0 } });
    expect(await evalOne({ id: 'cio7', type: 'cache-io' }, zeroCacheCtx)).toBeNull();
    const zeroCacheShown = await evalOne(
      { id: 'cio8', type: 'cache-io', hideWhenZero: false },
      zeroCacheCtx,
    );
    expect(zeroCacheShown?.text).toBe('💾 R:0 W:0');
    expect(zeroCacheShown?.fg).toBe('muted');

    // cache-misses: ratio, tokens, if-cold, summary, hideWhenZero, compat
    const cmRatio = await evalOne({ id: 'cm1', type: 'cache-misses' }, ctx);
    expect(cmRatio?.text).toBe('miss 2/15');
    expect(cmRatio?.fg).toBe('warn');
    expect((await evalOne({ id: 'cm2', type: 'cache-misses', mode: 'tokens' }, ctx))?.text).toBe(
      'miss 42.5k',
    );
    expect((await evalOne({ id: 'cm3', type: 'cache-misses', mode: 'if-cold' }, ctx))?.text).toBe(
      'if cold ~69.2k',
    );
    expect((await evalOne({ id: 'cm4', type: 'cache-misses', mode: 'summary' }, ctx))?.text).toBe(
      'miss 2/15 (42.5k) cold ~69.2k',
    );
    expect((await evalOne({ id: 'cm5', type: 'cache-misses', rawValue: true }, ctx))?.text).toBe(
      '2/15',
    );

    // Zero misses on Claude shows muted baseline by default, hides with hideWhenZero: true
    const zeroMissCtx = makeCtx({ promptCache: { misses: 0, requests: 8 } });
    const zeroMiss = await evalOne({ id: 'cm6', type: 'cache-misses' }, zeroMissCtx);
    expect(zeroMiss?.text).toBe('miss 0/8');
    expect(zeroMiss?.fg).toBe('muted');
    expect(
      await evalOne({ id: 'cm7', type: 'cache-misses', hideWhenZero: true }, zeroMissCtx),
    ).toBeNull();
    // Non-Claude harness with no promptCache returns null
    expect(
      await evalOne(
        { id: 'cm8', type: 'cache-misses' },
        makeCtx({ harness: { id: 'codex', displayName: 'Codex' }, promptCache: undefined }),
      ),
    ).toBeNull();

    // mode: 'if-cold' turn-0 fallback on Claude (matches ratio/tokens/summary) and hides on non-Claude or hideWhenZero: true
    const claudeNoCache = makeCtx({
      harness: { id: 'claude', displayName: 'Claude' },
      promptCache: undefined,
    });
    const coldTurn0 = await evalOne(
      { id: 'cm9', type: 'cache-misses', mode: 'if-cold' },
      claudeNoCache,
    );
    expect(coldTurn0?.text).toBe('if cold ~0');
    expect(coldTurn0?.fg).toBe('muted');
    expect(coldTurn0?.dim).toBe(true);
    expect(
      (
        await evalOne(
          { id: 'cm10', type: 'cache-misses', mode: 'if-cold', rawValue: true },
          claudeNoCache,
        )
      )?.text,
    ).toBe('0');
    expect(
      await evalOne(
        { id: 'cm11', type: 'cache-misses', mode: 'if-cold', hideWhenZero: true },
        claudeNoCache,
      ),
    ).toBeNull();
    expect(
      await evalOne(
        { id: 'cm12', type: 'cache-misses', mode: 'if-cold' },
        makeCtx({ harness: { id: 'codex', displayName: 'Codex' }, promptCache: undefined }),
      ),
    ).toBeNull();
    const summaryReqOnly = await evalOne(
      { id: 'cm13', type: 'cache-misses', mode: 'summary' },
      makeCtx({
        harness: { id: 'codex', displayName: 'Codex' },
        promptCache: { requests: 5 },
      }),
    );
    expect(summaryReqOnly?.text).toBe('miss 0/5');
    expect(summaryReqOnly?.fg).toBe('muted');
    expect(summaryReqOnly?.dim).toBe(true);

    // last-cache-miss: relative age + humanized causes
    expect((await evalOne({ id: 'lcm1', type: 'last-cache-miss' }, ctx))?.text).toBe(
      '3m ago, tools changed (+2)',
    );
    const complexMissCtx = makeCtx({
      promptCache: {
        lastMissAt: NOW - 2 * 3_600_000,
        lastMissCause: {
          causes: ['tools_changed', 'system_changed'],
          toolsAdded: 3,
          toolsRemoved: 1,
          systemCharDelta: -120,
        },
      },
    });
    expect((await evalOne({ id: 'lcm2', type: 'last-cache-miss' }, complexMissCtx))?.text).toBe(
      '2h ago, tools changed (+3/-1), system changed (-120c)',
    );
    const justNowCtx = makeCtx({
      promptCache: { lastMissAt: NOW - 1_500, lastMissCause: { causes: ['ttl_expired'] } },
    });
    expect((await evalOne({ id: 'lcm3', type: 'last-cache-miss' }, justNowCtx))?.text).toBe(
      'just now, TTL expired',
    );
    expect(
      await evalOne({ id: 'lcm4', type: 'last-cache-miss' }, makeCtx({ promptCache: undefined })),
    ).toBeNull();
  });

  it('renders spend-limit, model-quota, and quota-timer widgets across all modes and options', async () => {
    const quotaCtx = makeCtx({
      model: { id: 'claude-sonnet-4-5', displayName: 'Claude Sonnet 4.5' },
      quotas: {
        fiveHour: {
          usedPercent: 60,
          windowSeconds: 18_000,
          resetsAt: NOW + 2 * 3_600_000, // 3h elapsed (60%), 2h remaining
        },
        weekly: {
          usedPercent: 25,
          windowSeconds: 604_800,
          resetsAt: NOW + 76 * 3_600_000, // 3d4h remaining
        },
        extra: {
          spend_limit: {
            usedPercent: 24.8,
            usedUsd: 12.4,
            limitUsd: 50,
            currency: 'USD',
            resetsAt: NOW + 5 * 86_400_000,
          },
        },
        modelQuotas: {
          default: { label: 'Default', usedPercent: 10 },
          sonnet: { label: 'Sonnet', usedPercent: 42, resetsAt: NOW + 3 * 3_600_000 },
          opus: { label: 'Opus', usedPercent: 88, resetsAt: NOW + 2 * 86_400_000 },
        },
      },
    });

    // spend-limit modes & directions
    expect((await evalOne({ id: 'sl1', type: 'spend-limit' }, quotaCtx))?.text).toBe(
      '💳 $12.40/$50.00 (25%)',
    );
    expect((await evalOne({ id: 'sl2', type: 'spend-limit', mode: 'usage' }, quotaCtx))?.text).toBe(
      '💳 25%',
    );
    expect(
      (await evalOne({ id: 'sl3', type: 'spend-limit', mode: 'amount' }, quotaCtx))?.text,
    ).toBe('💳 $12.40/$50.00');
    expect(
      (await evalOne({ id: 'sl4', type: 'spend-limit', direction: 'remaining' }, quotaCtx))?.text,
    ).toBe('💳 $37.60 left (75%)');
    expect(
      (await evalOne({ id: 'sl5', type: 'spend-limit', showBar: true, showReset: true }, quotaCtx))
        ?.text,
    ).toBe('💳 █░░░░ $12.40/$50.00 (25%) (5d)');

    // Grok on-demand fallback & EUR currency
    const grokOdCtx = makeCtx({
      harness: { id: 'grok', displayName: 'Grok' },
      quotas: {
        extra: {
          'on-demand': { usedPercent: 95, usedUsd: 19, limitUsd: 20, currency: 'EUR' },
        },
      },
    });
    const odSeg = await evalOne({ id: 'sl6', type: 'spend-limit' }, grokOdCtx);
    expect(odSeg?.text).toBe('💳 €19.00/€20.00 (95%)');
    expect(odSeg?.fg).toBe('danger');

    // model-quota: auto picks active model (Sonnet), explicit bucket picks Opus, remaining & bar
    expect((await evalOne({ id: 'mq1', type: 'model-quota' }, quotaCtx))?.text).toBe(
      'Sonnet 42% (3h)',
    );
    const opusSeg = await evalOne(
      { id: 'mq2', type: 'model-quota', bucket: 'opus', showBar: true },
      quotaCtx,
    );
    expect(opusSeg?.text).toBe('Opus ████░ 88% (2d)');
    expect(opusSeg?.fg).toBe('warn');
    expect(
      (
        await evalOne(
          {
            id: 'mq3',
            type: 'model-quota',
            bucket: 'opus',
            direction: 'remaining',
            showReset: false,
          },
          quotaCtx,
        )
      )?.text,
    ).toBe('Opus 12% left');
    expect(
      await evalOne({ id: 'mq4', type: 'model-quota', bucket: 'missing' }, quotaCtx),
    ).toBeNull();

    // quota-timer: reset, elapsed, limit-eta, forecast, weekly + hoursOnly, showDate, showBar + invertFill
    expect((await evalOne({ id: 'qt1', type: 'quota-timer' }, quotaCtx))?.text).toBe('⏳ 5h 2h');
    expect(
      (await evalOne({ id: 'qt2', type: 'quota-timer', metric: 'elapsed' }, quotaCtx))?.text,
    ).toBe('⏳ 5h 3h elapsed');
    expect(
      (await evalOne({ id: 'qt3', type: 'quota-timer', window: 'weekly' }, quotaCtx))?.text,
    ).toBe('⏳ 7d 3d4h');
    expect(
      (
        await evalOne(
          { id: 'qt4', type: 'quota-timer', window: 'weekly', hoursOnly: true },
          quotaCtx,
        )
      )?.text,
    ).toBe('⏳ 7d 76h');

    // quota-timer forecast & limit-eta (fast burn: 80% used in 2h out of 5h -> limit in 30m, forecast 200%)
    const fastBurnCtx = makeCtx({
      quotas: {
        fiveHour: {
          usedPercent: 80,
          windowSeconds: 18_000,
          resetsAt: NOW + 3 * 3_600_000, // 2h elapsed (40%), 3h remaining
        },
      },
    });
    const etaSeg = await evalOne(
      { id: 'qt6', type: 'quota-timer', metric: 'limit-eta' },
      fastBurnCtx,
    );
    expect(etaSeg?.text).toBe('⏳ 5h limit in 30m');
    expect(etaSeg?.fg).toBe('warn');
    const fcSeg = await evalOne(
      { id: 'qt7', type: 'quota-timer', metric: 'forecast' },
      fastBurnCtx,
    );
    expect(fcSeg?.text).toBe('⏳ 5h →200%');
    expect(fcSeg?.fg).toBe('danger');

    // quota-timer showDate with deterministic UTC timezone & 12h/24h formats
    const date24 = await evalOne(
      {
        id: 'qt8',
        type: 'quota-timer',
        showDate: true,
        timeFormat: '24h',
        timezone: 'UTC',
        locale: 'en-US',
      },
      quotaCtx,
    );
    expect(date24?.text).toMatch(/^⏳ 5h \d{2}:\d{2}$/);
    const date12 = await evalOne(
      {
        id: 'qt9',
        type: 'quota-timer',
        showDate: true,
        timeFormat: '12h',
        timezone: 'UTC',
        locale: 'en-US',
      },
      quotaCtx,
    );
    expect(date12?.text).toMatch(/AM|PM/);

    // quota-timer showBar + invertFill (60% elapsed -> normal fills 3/5, inverted fills 2/5)
    expect(
      (await evalOne({ id: 'qt10', type: 'quota-timer', showBar: true }, quotaCtx))?.text,
    ).toBe('⏳ 5h ███░░ 2h');
    expect(
      (
        await evalOne(
          { id: 'qt11', type: 'quota-timer', showBar: true, invertFill: true },
          quotaCtx,
        )
      )?.text,
    ).toBe('⏳ 5h ██░░░ 2h');
  });

  it('renders added-dirs, git-root-dir, git-sha, free-memory, terminal-width, and link widgets', async () => {
    const ctx = makeCtx({
      workspace: {
        cwd: '/Users/alice/projects/xstatusline/src',
        repoRoot: '/Users/alice/projects/xstatusline/',
        addedDirs: ['/tmp/extra-a', '/tmp/extra-b'],
      },
      vcs: {
        type: 'git',
        branch: 'main',
        sha: 'a1b2c3d4e5f60718293a',
      },
      terminal: { width: 132, colorLevel: 3 },
    });

    // added-dirs
    expect((await evalOne({ id: 'ad1', type: 'added-dirs' }, ctx))?.text).toBe('+2 dirs');
    expect((await evalOne({ id: 'ad2', type: 'added-dirs', rawValue: true }, ctx))?.text).toBe('2');
    expect(
      (
        await evalOne(
          { id: 'ad3', type: 'added-dirs' },
          makeCtx({ workspace: { cwd: '/tmp', addedDirs: ['/tmp/one'] } }),
        )
      )?.text,
    ).toBe('+1 dir');
    expect(
      await evalOne(
        { id: 'ad4', type: 'added-dirs' },
        makeCtx({ workspace: { cwd: '/tmp', addedDirs: [] } }),
      ),
    ).toBeNull();
    expect(
      (
        await evalOne(
          { id: 'ad5', type: 'added-dirs', hideWhenZero: false },
          makeCtx({ workspace: { cwd: '/tmp', addedDirs: [] } }),
        )
      )?.text,
    ).toBe('0 dirs');

    // git-root-dir
    const rootSeg = await evalOne({ id: 'grd1', type: 'git-root-dir', clickable: 'zed' }, ctx);
    expect(rootSeg?.text).toBe('🏠 xstatusline');
    expect(rootSeg?.linkUrl).toMatch(/^zed:\/\/file\/.*\/xstatusline$/);
    expect(WIDGET_REGISTRY['git-root-dir'].compat).toEqual({
      claude: 'enriched',
      agy: 'enriched',
      grok: 'native',
      codex: 'enriched',
      pi: 'enriched',
    });

    // git-sha
    expect((await evalOne({ id: 'sha1', type: 'git-sha' }, ctx))?.text).toBe('🔖 a1b2c3d');
    expect((await evalOne({ id: 'sha2', type: 'git-sha', length: 10 }, ctx))?.text).toBe(
      '🔖 a1b2c3d4e5',
    );
    expect(
      (await evalOne({ id: 'sha3', type: 'git-sha', length: 'full', rawValue: true }, ctx))?.text,
    ).toBe('a1b2c3d4e5f60718293a');
    expect(
      await evalOne({ id: 'sha4', type: 'git-sha' }, makeCtx({ vcs: { type: 'git' } })),
    ).toBeNull();

    // free-memory with deterministic os.totalmem/os.freemem mocks
    const totalSpy = vi.spyOn(os, 'totalmem').mockReturnValue(16 * 1024 ** 3);
    const freeSpy = vi.spyOn(os, 'freemem').mockReturnValue(4 * 1024 ** 3); // 75% used
    try {
      expect((await evalOne({ id: 'fm1', type: 'free-memory' }, ctx))?.text).toBe('💾 4GB free');
      expect((await evalOne({ id: 'fm2', type: 'free-memory', mode: 'used' }, ctx))?.text).toBe(
        '💾 12GB used',
      );
      expect((await evalOne({ id: 'fm3', type: 'free-memory', mode: 'percent' }, ctx))?.text).toBe(
        '💾 75%',
      );
      expect((await evalOne({ id: 'fm4', type: 'free-memory', mode: 'ratio' }, ctx))?.text).toBe(
        '💾 12GB/16GB',
      );
      expect(
        (
          await evalOne(
            {
              id: 'fm5',
              type: 'free-memory',
              mode: 'free',
              numberFormat: { style: 'precise', decimals: 1 },
              rawValue: true,
            },
            ctx,
          )
        )?.text,
      ).toBe('4.0GB');

      // High memory usage triggers danger threshold
      freeSpy.mockReturnValue(1 * 1024 ** 3); // 93.75% used
      const highMem = await evalOne({ id: 'fm6', type: 'free-memory', mode: 'percent' }, ctx);
      expect(highMem?.fg).toBe('danger');
    } finally {
      totalSpy.mockRestore();
      freeSpy.mockRestore();
    }

    // terminal-width
    expect((await evalOne({ id: 'tw1', type: 'terminal-width' }, ctx))?.text).toBe('132 cols');
    expect((await evalOne({ id: 'tw2', type: 'terminal-width', showIcon: true }, ctx))?.text).toBe(
      '📏 132 cols',
    );
    expect((await evalOne({ id: 'tw3', type: 'terminal-width', rawValue: true }, ctx))?.text).toBe(
      '132',
    );

    // link widget: allowed schemes, label/text handling, and security sanitization
    const httpsLink = await evalOne(
      { id: 'lk1', type: 'link', url: 'https://docs.example.com/guide', text: 'Docs' },
      ctx,
    );
    expect(httpsLink?.text).toBe('🔗 Docs');
    expect(httpsLink?.linkUrl).toBe('https://docs.example.com/guide');

    const labelOnlyLink = await evalOne(
      { id: 'lk2', type: 'link', url: 'vscode://file/tmp/app.ts', label: 'Open App' },
      ctx,
    );
    expect(labelOnlyLink?.text).toBe('🔗 Open App');
    expect(labelOnlyLink?.linkUrl).toBe('vscode://file/tmp/app.ts');

    const zedLink = await evalOne(
      { id: 'lk3', type: 'link', url: 'zed://file/tmp/app.ts', text: 'Zed', label: 'IDE:' },
      ctx,
    );
    expect(zedLink?.text).toBe('IDE: 🔗 Zed');
    expect(zedLink?.linkUrl).toBe('zed://file/tmp/app.ts');

    // Reject unsafe schemes and control-char escape injection
    for (const badUrl of [
      'javascript:alert(1)',
      'data:text/html,<h1>x</h1>',
      'ftp://example.com/file',
      'https://example.com/\u001b]8;;evil',
      'not a url',
      '',
    ]) {
      expect(
        await evalOne({ id: 'lk-bad', type: 'link', url: badUrl, text: 'Bad' }, ctx),
      ).toBeNull();
    }
  });

  it('upgrades existing session, context, token, cost, quota, workspace, and git widgets', async () => {
    // 1. Cross-harness compat upgrades
    expect(WIDGET_REGISTRY['session-clock'].compat.codex).toBe('enriched');
    expect(WIDGET_REGISTRY['turn-timer'].compat.codex).toBe('enriched');
    expect(WIDGET_REGISTRY['turn-count'].compat.codex).toBe('enriched');
    expect(WIDGET_REGISTRY.sandbox.compat.claude).toBe('enriched');
    expect(WIDGET_REGISTRY.account.compat.claude).toBe('enriched');
    expect(WIDGET_REGISTRY.account.compat.grok).toBe('enriched');

    // 2. agent-state extended AGY states + hideStates
    const reviewingSeg = await evalOne(
      { id: 'as1', type: 'agent-state' },
      makeCtx({ session: { agentState: 'reviewing' } }),
    );
    expect(reviewingSeg?.text).toBe('👀 reviewing');
    expect(reviewingSeg?.fg).toBe('info');

    const errorSeg = await evalOne(
      { id: 'as2', type: 'agent-state' },
      makeCtx({ session: { agentState: 'error' } }),
    );
    expect(errorSeg?.text).toBe('❌ error');
    expect(errorSeg?.fg).toBe('danger');

    const authSeg = await evalOne(
      { id: 'as3', type: 'agent-state' },
      makeCtx({ session: { agentState: 'authenticating' } }),
    );
    expect(authSeg?.fg).toBe('warn');

    const initSeg = await evalOne(
      { id: 'as4', type: 'agent-state' },
      makeCtx({ session: { agentState: 'initializing' } }),
    );
    expect(initSeg?.fg).toBe('info');

    expect(
      await evalOne(
        { id: 'as5', type: 'agent-state', hideStates: ['idle', 'ready'] },
        makeCtx({ session: { agentState: 'idle' } }),
      ),
    ).toBeNull();

    // 3. cycle-mode accept-edits & showReviewer
    const acceptSeg = await evalOne(
      { id: 'cm1', type: 'cycle-mode' },
      makeCtx({ session: { cycleMode: 'accept-edits' } }),
    );
    expect(acceptSeg?.text).toBe('✎ Accept Edits');
    expect(acceptSeg?.fg).toBe('accent');

    const reviewerSeg = await evalOne(
      { id: 'cm2', type: 'cycle-mode', showReviewer: true },
      makeCtx({ session: { cycleMode: 'on-request', approvalReviewer: 'guardian' } }),
    );
    expect(reviewerSeg?.text).toBe('on-request (guardian)');

    // 4. sandbox showNetwork & showFs
    const sbSeg = await evalOne(
      { id: 'sb1', type: 'sandbox', showNetwork: true, showFs: true },
      makeCtx({
        sandbox: { enabled: true, allowNetwork: false, fileSystemType: 'workspace-write' },
      }),
    );
    expect(sbSeg?.text).toBe('sandbox net:off fs:workspace-write');

    // 5. effort brackets & levelColors (boolean and custom map)
    const effLow = await evalOne(
      { id: 'ef1', type: 'effort', brackets: '()', levelColors: true },
      makeCtx({ session: { effort: 'low' }, model: undefined }),
    );
    expect(effLow?.text).toBe('🔥 (low)');
    expect(effLow?.fg).toBe('success');

    const effHigh = await evalOne(
      { id: 'ef2', type: 'effort', brackets: '[]', levelColors: true },
      makeCtx({ session: { effort: 'high' } }),
    );
    expect(effHigh?.text).toBe('🔥 [high]');
    expect(effHigh?.fg).toBe('warn');

    const effMaxCustom = await evalOne(
      { id: 'ef3', type: 'effort', brackets: '<>', levelColors: { max: '#ff00aa' } },
      makeCtx({ session: { effort: 'max' }, model: undefined }),
    );
    expect(effMaxCustom?.text).toBe('🔥 <max>');
    expect(effMaxCustom?.fg).toBe('#ff00aa');

    // Prototype member names from the host payload never resolve to `Object.prototype` values.
    for (const protoEffort of ['constructor', 'tostring', '__proto__']) {
      const effProto = await evalOne(
        { id: 'ef4', type: 'effort', levelColors: true },
        makeCtx({ session: { effort: protoEffort }, model: undefined }),
      );
      expect(effProto?.fg).toBe('accent');
    }

    // 6. context-bar & rate-limit-* line style (16-cell), invertFill, and showTimeCursor
    const lineCtx = makeCtx({ contextWindow: { usedPercent: 25 } });
    const lineBar = await evalOne({ id: 'cb1', type: 'context-bar', style: 'line' }, lineCtx);
    expect(lineBar?.text).toBe('━━━━────────────');
    const invertedLineBar = await evalOne(
      { id: 'cb2', type: 'context-bar', style: 'line', invertFill: true },
      lineCtx,
    );
    expect(invertedLineBar?.text).toBe('━━━━━━━━━━━━────');

    const cursorQuotaCtx = makeCtx({
      quotas: {
        fiveHour: {
          usedPercent: 50,
          windowSeconds: 18_000,
          resetsAt: NOW + 2.5 * 3_600_000, // 50% elapsed
        },
      },
    });
    const cursorQuota = await evalOne(
      {
        id: 'rq1',
        type: 'rate-limit-5h',
        showBar: true,
        style: 'line',
        showTimeCursor: true,
        showReset: false,
      },
      cursorQuotaCtx,
    );
    expect(cursorQuota?.text).toContain('▏');
    expect(cursorQuota?.text).toContain('━');
    expect(cursorQuota?.text).toContain('─');

    // 7. cache-timer ttlLabel
    const ttlLabelCtx = makeCtx({
      promptCache: { warm: true, ttlSeconds: 3600, ttlLabel: '1h' },
    });
    expect((await evalOne({ id: 'ct1', type: 'cache-timer' }, ttlLabelCtx))?.text).toBe('🔥 1h');

    // 8. cost-rate basis: 'api' vs default 'clock'
    const apiBasisCtx = makeCtx({
      session: { durationMs: 3_600_000, apiDurationMs: 360_000 }, // 1h clock, 0.1h API
      cost: { totalUsd: 1.0 },
    });
    expect((await evalOne({ id: 'cr-clock', type: 'cost-rate' }, apiBasisCtx))?.text).toBe(
      '$1.00/hr',
    );
    expect(
      (await evalOne({ id: 'cr-api', type: 'cost-rate', basis: 'api' }, apiBasisCtx))?.text,
    ).toBe('$10.00/hr');

    // 9. cwd segments preserving ~ prefix + glyph override
    const deepCwdCtx = makeCtx({
      workspace: { cwd: path.join(os.homedir(), 'work', 'org', 'apps', 'xstatusline') },
    });
    expect(
      (await evalOne({ id: 'cwd1', type: 'cwd', format: 'full', segments: 2 }, deepCwdCtx))?.text,
    ).toBe('📂 ~/…/apps/xstatusline');
    expect(
      (await evalOne({ id: 'cwd2', type: 'cwd', format: 'fish', segments: 2 }, deepCwdCtx))?.text,
    ).toBe('📂 ~/…/a/xstatusline');
    expect(
      (await evalOne({ id: 'cwd3', type: 'cwd', format: 'basename', glyph: '★' }, deepCwdCtx))
        ?.text,
    ).toBe('★ xstatusline');
    expect(
      (await evalOne({ id: 'cwd4', type: 'cwd', format: 'basename', glyph: '' }, deepCwdCtx))?.text,
    ).toBe('xstatusline');

    // 10. git-branch: fishStyle, clickable branch URL, detached HEAD, JJ bookmarks
    const branchCtx = makeCtx({
      vcs: {
        type: 'git',
        branch: 'feat/payments/oauth-flow',
        remoteHost: 'github.com',
        remoteOwner: 'dev',
        remoteRepo: 'xstatusline',
      },
    });
    const fishBranch = await evalOne(
      { id: 'gb1', type: 'git-branch', fishStyle: true, clickable: true },
      branchCtx,
    );
    expect(fishBranch?.text).toBe('🌿 f/p/oauth-flow');
    expect(fishBranch?.linkUrl).toBe(
      'https://github.com/dev/xstatusline/tree/feat/payments/oauth-flow',
    );

    const detachedSeg = await evalOne(
      { id: 'gb2', type: 'git-branch', clickable: true },
      makeCtx({
        vcs: {
          type: 'git',
          branch: 'HEAD',
          sha: 'deadbeef123456',
          remoteHost: 'github.com',
          remoteOwner: 'dev',
          remoteRepo: 'xstatusline',
        },
      }),
    );
    expect(detachedSeg?.text).toBe('🌿 (deadbee)');
    expect(detachedSeg?.linkUrl).toBeUndefined();

    const jjBranchSeg = await evalOne(
      { id: 'gb3', type: 'git-branch', fishStyle: true },
      makeCtx({ vcs: { type: 'jj', jjBookmarks: ['feat/jj-support', 'main'] } }),
    );
    expect(jjBranchSeg?.text).toBe('🌿 f/jj-support, main');

    // 11. git-changes: part filters & showClean
    const dirtyCtx = makeCtx({
      vcs: {
        type: 'git',
        branch: 'main',
        dirty: true,
        staged: 2,
        unstaged: 3,
        untracked: 4,
        conflicts: 1,
        ahead: 2,
        behind: 1,
        insertions: 15,
        deletions: 7,
      },
    });
    expect(
      (await evalOne({ id: 'gp1', type: 'git-changes', part: 'insertions' }, dirtyCtx))?.text,
    ).toBe('+15');
    expect(
      (await evalOne({ id: 'gp2', type: 'git-changes', part: 'deletions' }, dirtyCtx))?.text,
    ).toBe('-7');
    expect(
      (await evalOne({ id: 'gp3', type: 'git-changes', part: 'staged' }, dirtyCtx))?.text,
    ).toBe('+2');
    expect(
      (await evalOne({ id: 'gp4', type: 'git-changes', part: 'unstaged' }, dirtyCtx))?.text,
    ).toBe('~3');
    expect(
      (await evalOne({ id: 'gp5', type: 'git-changes', part: 'untracked' }, dirtyCtx))?.text,
    ).toBe('?4');
    expect(
      (await evalOne({ id: 'gp6', type: 'git-changes', part: 'conflicts' }, dirtyCtx))?.text,
    ).toBe('!1');
    expect(
      (await evalOne({ id: 'gp7', type: 'git-changes', part: 'ahead-behind' }, dirtyCtx))?.text,
    ).toBe('↑2↓1');
    expect(
      (await evalOne({ id: 'gp8', type: 'git-changes', part: 'status' }, dirtyCtx))?.text,
    ).toBe('*');

    const cleanCtx = makeCtx({ vcs: { type: 'git', branch: 'main', dirty: false } });
    const cleanSeg = await evalOne({ id: 'gp9', type: 'git-changes', showClean: true }, cleanCtx);
    expect(cleanSeg?.text).toBe('✓');
    expect(cleanSeg?.fg).toBe('success');
    expect(
      (
        await evalOne(
          { id: 'gp10', type: 'git-changes', part: 'status', showClean: true },
          cleanCtx,
        )
      )?.text,
    ).toBe('✓');

    // 12. git-worktree modes & fishStyle
    const wtCtx = makeCtx({
      vcs: {
        type: 'git',
        branch: 'feat/nested/wt-branch',
        worktree: 'feat/nested/wt-name',
        worktreeMode: true,
        worktreeBranch: 'feat/nested/wt-branch',
        originalBranch: 'release/v2/main',
      },
    });
    expect((await evalOne({ id: 'wt1', type: 'git-worktree', fishStyle: true }, wtCtx))?.text).toBe(
      '🌳 f/n/wt-name',
    );
    expect((await evalOne({ id: 'wt2', type: 'git-worktree', mode: 'mode' }, wtCtx))?.text).toBe(
      '🌳 worktree',
    );
    expect(
      (await evalOne({ id: 'wt3', type: 'git-worktree', mode: 'branch', fishStyle: true }, wtCtx))
        ?.text,
    ).toBe('🌳 f/n/wt-branch');
    expect(
      (
        await evalOne(
          { id: 'wt4', type: 'git-worktree', mode: 'original-branch', fishStyle: true },
          wtCtx,
        )
      )?.text,
    ).toBe('🌳 r/v/main');

    // 13. git-remote format:'owner' & ownerOnlyIfFork
    const nonForkCtx = makeCtx({
      vcs: {
        type: 'git',
        remoteHost: 'github.com',
        remoteOwner: 'org',
        remoteRepo: 'repo',
        isFork: false,
      },
    });
    expect(
      (await evalOne({ id: 'gr1', type: 'git-remote', format: 'owner' }, nonForkCtx))?.text,
    ).toBe('org');
    expect(
      (await evalOne({ id: 'gr2', type: 'git-remote', ownerOnlyIfFork: true }, nonForkCtx))?.text,
    ).toBe('repo');
    expect(
      await evalOne(
        { id: 'gr3', type: 'git-remote', format: 'owner', ownerOnlyIfFork: true },
        nonForkCtx,
      ),
    ).toBeNull();
    const forkCtx = makeCtx({
      vcs: {
        type: 'git',
        remoteHost: 'github.com',
        remoteOwner: 'me',
        remoteRepo: 'repo',
        isFork: true,
      },
    });
    expect(
      (await evalOne({ id: 'gr4', type: 'git-remote', ownerOnlyIfFork: true }, forkCtx))?.text,
    ).toBe('me/repo');

    // 14. pr-status showTitle & MR prefix
    const mrCtx = makeCtx({
      vcs: {
        type: 'git',
        pr: {
          number: 55,
          kind: 'mr',
          url: 'https://gitlab.com/org/repo/-/merge_requests/55',
          reviewState: 'APPROVED',
          title: 'Add phase 1 widgets',
        },
      },
    });
    expect((await evalOne({ id: 'pr-mr1', type: 'pr-status' }, mrCtx))?.text).toBe('MR #55 ✓');
    expect((await evalOne({ id: 'pr-mr2', type: 'pr-status', showTitle: true }, mrCtx))?.text).toBe(
      'MR #55 ✓ Add phase 1 widgets',
    );
  });

  it('applies formatMetricNumber cleanly when widget or global numberFormat is configured', async () => {
    const ctx = makeCtx({
      session: { durationMs: 360_000 },
      contextWindow: { usedTokens: 1_000_000, maxTokens: 2_000_000, usedPercent: 50.25 },
      tokens: { input: 1_000_000, output: 12_500, cachedRead: 40_000, total: 1_052_500 },
      speed: { outputTokPerSec: 48.24 },
      cost: { totalUsd: 1.2 },
      quotas: { fiveHour: { usedPercent: 23.46, resetsAt: NOW + 3_600_000 } },
    });

    // Per-widget numberFormat overrides
    expect(
      (
        await evalOne(
          { id: 'nf1', type: 'tokens-input', numberFormat: { style: 'precise', decimals: 1 } },
          ctx,
        )
      )?.text,
    ).toBe('in 1.0M');
    expect(
      (
        await evalOne(
          {
            id: 'nf2',
            type: 'context-percentage',
            numberFormat: { style: 'precise', decimals: 1 },
          },
          ctx,
        )
      )?.text,
    ).toBe('50.3%');
    expect(
      (await evalOne({ id: 'nf3', type: 'token-speed', numberFormat: { style: 'whole' } }, ctx))
        ?.text,
    ).toBe('⚡ 48 tok/s');
    expect(
      (
        await evalOne(
          { id: 'nf4', type: 'session-cost', numberFormat: { style: 'compact', decimals: 2 } },
          ctx,
        )
      )?.text,
    ).toBe('💰$1.2');
    expect(
      (await evalOne({ id: 'nf5', type: 'cost-rate', numberFormat: { style: 'whole' } }, ctx))
        ?.text,
    ).toBe('$12/hr');
    expect(
      (
        await evalOne(
          {
            id: 'nf6',
            type: 'rate-limit-5h',
            showReset: false,
            numberFormat: { style: 'precise', decimals: 1 },
          },
          ctx,
        )
      )?.text,
    ).toBe('5h 23.5%');

    // Global config.numberFormat override takes precedence
    const globalFmtCtx: WidgetContext = {
      ...ctx,
      config: {
        ...ctx.config,
        numberFormat: {
          token: { style: 'precise', decimals: 2 },
          percent: { style: 'precise', decimals: 1 },
          cost: { style: 'whole' },
        },
      },
    };
    expect((await evalOne({ id: 'gnf1', type: 'tokens-input' }, globalFmtCtx))?.text).toBe(
      'in 1.00M',
    );
    expect((await evalOne({ id: 'gnf2', type: 'context-length' }, globalFmtCtx))?.text).toBe(
      '1.00M/2.00M',
    );
    expect((await evalOne({ id: 'gnf3', type: 'session-cost' }, globalFmtCtx))?.text).toBe('💰$1');
    expect(
      (await evalOne({ id: 'gnf4', type: 'rate-limit-5h', showReset: false }, globalFmtCtx))?.text,
    ).toBe('5h 23.5%');
  });
});

describe('Phase 2b: Final Widgets (75 total) & quota-timer forecast/ETA', () => {
  it('renders skills widget across current, count, list modes, hideWhenEmpty, rawValue, and compat', async () => {
    const activeCtx = makeCtx({
      session: {
        skills: {
          current: 'code-review',
          totalCalls: 3,
          recent: ['plan', 'test-runner', 'code-review'],
        },
      },
    });

    expect((await evalOne({ id: 'sk1', type: 'skills' }, activeCtx))?.text).toBe('🧩 code-review');
    expect((await evalOne({ id: 'sk2', type: 'skills', rawValue: true }, activeCtx))?.text).toBe(
      'code-review',
    );
    expect((await evalOne({ id: 'sk3', type: 'skills', mode: 'count' }, activeCtx))?.text).toBe(
      '🧩 3 skills',
    );
    expect(
      (await evalOne({ id: 'sk4', type: 'skills', mode: 'count', rawValue: true }, activeCtx))
        ?.text,
    ).toBe('3');
    expect((await evalOne({ id: 'sk5', type: 'skills', mode: 'list' }, activeCtx))?.text).toBe(
      '🧩 plan, test-runner, code-review',
    );

    const singleCtx = makeCtx({
      session: { skills: { totalCalls: 1, recent: ['plan'] } },
    });
    expect((await evalOne({ id: 'sk6', type: 'skills', mode: 'count' }, singleCtx))?.text).toBe(
      '🧩 1 skill',
    );
    // No active skill -> shows 'none' by default, hides when hideWhenEmpty: true
    const idleCurrent = await evalOne({ id: 'sk7', type: 'skills' }, singleCtx);
    expect(idleCurrent?.text).toBe('🧩 none');
    expect(idleCurrent?.fg).toBe('muted');
    expect(idleCurrent?.dim).toBe(true);
    expect(await evalOne({ id: 'sk8', type: 'skills', hideWhenEmpty: true }, singleCtx)).toBeNull();

    // Missing skills on Claude -> 'none' unless hideWhenEmpty; hidden on non-Claude harness
    const emptyClaude = makeCtx({ session: {} });
    expect((await evalOne({ id: 'sk9', type: 'skills' }, emptyClaude))?.text).toBe('🧩 none');
    expect(
      await evalOne({ id: 'sk10', type: 'skills', mode: 'list', hideWhenEmpty: true }, emptyClaude),
    ).toBeNull();
    expect(
      await evalOne(
        { id: 'sk11', type: 'skills' },
        makeCtx({ harness: { id: 'codex', displayName: 'Codex' }, session: {} }),
      ),
    ).toBeNull();
  });

  it('renders voice-status and remote-control across all styles, hideWhenOff, and rawValue', async () => {
    const onCtx = makeCtx({
      session: { voiceEnabled: true, remoteControlEnabled: true },
    });
    const offCtx = makeCtx({
      session: { voiceEnabled: false, remoteControlEnabled: false },
    });

    // voice-status
    const vDef = await evalOne({ id: 'v1', type: 'voice-status' }, onCtx);
    expect(vDef?.text).toBe('🎤 Voice: on');
    expect(vDef?.fg).toBe('success');
    expect((await evalOne({ id: 'v2', type: 'voice-status', style: 'icon' }, onCtx))?.text).toBe(
      '🎤',
    );
    expect((await evalOne({ id: 'v3', type: 'voice-status', style: 'text' }, onCtx))?.text).toBe(
      'Voice: on',
    );
    expect((await evalOne({ id: 'v4', type: 'voice-status', style: 'word' }, onCtx))?.text).toBe(
      'Voice',
    );
    expect((await evalOne({ id: 'v5', type: 'voice-status', rawValue: true }, onCtx))?.text).toBe(
      'on',
    );

    const vOff = await evalOne({ id: 'v6', type: 'voice-status' }, offCtx);
    expect(vOff?.text).toBe('🎤 Voice: off');
    expect(vOff?.fg).toBe('muted');
    expect(vOff?.dim).toBe(true);
    expect((await evalOne({ id: 'v7', type: 'voice-status', style: 'word' }, offCtx))?.text).toBe(
      'Off',
    );
    expect(await evalOne({ id: 'v8', type: 'voice-status', hideWhenOff: true }, offCtx)).toBeNull();
    expect(await evalOne({ id: 'v9', type: 'voice-status' }, makeCtx({ session: {} }))).toBeNull();

    // remote-control
    const rcDef = await evalOne({ id: 'rc1', type: 'remote-control' }, onCtx);
    expect(rcDef?.text).toBe('📡 Remote: on');
    expect(rcDef?.fg).toBe('info');
    expect((await evalOne({ id: 'rc2', type: 'remote-control', style: 'icon' }, onCtx))?.text).toBe(
      '📡',
    );
    expect((await evalOne({ id: 'rc3', type: 'remote-control', style: 'text' }, onCtx))?.text).toBe(
      'Remote: on',
    );
    expect((await evalOne({ id: 'rc4', type: 'remote-control', style: 'word' }, onCtx))?.text).toBe(
      'Remote',
    );
    expect(
      (await evalOne({ id: 'rc5', type: 'remote-control', style: 'label-check' }, onCtx))?.text,
    ).toBe('Remote ✓');
    expect(
      (await evalOne({ id: 'rc6', type: 'remote-control', style: 'label-mark' }, onCtx))?.text,
    ).toBe('Remote ●');
    expect(
      (await evalOne({ id: 'rc7', type: 'remote-control', rawValue: true }, onCtx))?.text,
    ).toBe('on');

    const rcOffCheck = await evalOne(
      { id: 'rc8', type: 'remote-control', style: 'label-check' },
      offCtx,
    );
    expect(rcOffCheck?.text).toBe('Remote ✗');
    expect(rcOffCheck?.fg).toBe('muted');
    expect(rcOffCheck?.dim).toBe(true);
    expect(
      (await evalOne({ id: 'rc9', type: 'remote-control', style: 'label-mark' }, offCtx))?.text,
    ).toBe('Remote ○');
    expect(
      await evalOne({ id: 'rc10', type: 'remote-control', hideWhenOff: true }, offCtx),
    ).toBeNull();
    expect(
      await evalOne({ id: 'rc11', type: 'remote-control' }, makeCtx({ session: {} })),
    ).toBeNull();
  });

  it('renders claude-status indicators, clickable URL, and self-colored 48h history strip', async () => {
    const statusMap = [
      ['none', 'ok', 'success'],
      ['minor', 'minor', 'warn'],
      ['major', 'major', 'warn'],
      ['critical', 'critical', 'danger'],
      ['maintenance', 'maintenance', 'info'],
      ['?', '?', 'muted'],
    ] as const;

    for (const [indicator, expectedLabel, expectedFg] of statusMap) {
      const seg = await evalOne(
        { id: `cs-${indicator}`, type: 'claude-status' },
        makeCtx({
          harness: {
            id: 'claude',
            displayName: 'Claude',
            serviceStatus: { indicator },
          },
        }),
      );
      expect(seg?.text).toBe(`● ${expectedLabel}`);
      expect(seg?.fg).toBe(expectedFg);
      expect(seg?.linkUrl).toBe('https://status.claude.com');
    }

    // showHistory: true -> rawAnsi 8-block colored strip (green/yellow/orange/red)
    const histCtx = makeCtx({
      harness: {
        id: 'claude',
        displayName: 'Claude',
        serviceStatus: {
          indicator: 'minor',
          history: ['none', 'none', 'minor', 'major', 'critical', 'none', 'none', 'none'],
        },
      },
    });
    const histSeg = await evalOne(
      { id: 'cs-hist', type: 'claude-status', showHistory: true, clickable: false },
      histCtx,
    );
    expect(histSeg?.rawAnsi).toBe(true);
    expect(histSeg?.linkUrl).toBeUndefined();
    expect(stripAnsiCodes(histSeg?.text ?? '')).toBe('● minor ████████');
    // Distinct truecolor SGR for green (#4ade80), yellow (#facc15), orange (#fb923c), red (#f87171)
    expect(histSeg?.text).toContain('38;2;74;222;128m█');
    expect(histSeg?.text).toContain('38;2;250;204;21m█');
    expect(histSeg?.text).toContain('38;2;251;146;60m█');
    expect(histSeg?.text).toContain('38;2;248;113;113m█');

    // colorLevel: 0 strips ANSI from history strip cleanly
    const noColorHistCtx = makeCtx({
      harness: {
        id: 'claude',
        displayName: 'Claude',
        serviceStatus: {
          indicator: 'none',
          history: ['none', 'minor', 'major', 'critical', 'none', 'none', 'none', 'none'],
        },
      },
      terminal: { width: 120, colorLevel: 0 },
    });
    const plainHistSeg = await evalOne(
      { id: 'cs-hist-plain', type: 'claude-status', showHistory: true },
      noColorHistCtx,
    );
    expect(plainHistSeg?.text).toBe('● ok ████████');
    expect(plainHistSeg?.text).not.toContain('\u001B[');

    // rawValue strips icon & history
    const rawSeg = await evalOne(
      { id: 'cs-raw', type: 'claude-status', showHistory: true, rawValue: true },
      histCtx,
    );
    expect(rawSeg?.text).toBe('minor');
    expect(rawSeg?.rawAnsi).toBeUndefined();

    // Missing serviceStatus returns null
    expect(await evalOne({ id: 'cs-none', type: 'claude-status' }, makeCtx())).toBeNull();
  });

  it('renders compaction-count across all metrics, triggers, reclaimed tokens, numberFormat, and hideWhenZero', async () => {
    const ctx = makeCtx({
      session: {
        compactionCount: 3,
        compactionDetails: {
          auto: 2,
          manual: 1,
          unknown: 0,
          reclaimedTokens: 125_400,
        },
      },
    });

    const base = await evalOne({ id: 'cc1', type: 'compaction-count' }, ctx);
    expect(base?.text).toBe('🔁 3 compacts');
    expect(base?.fg).toBe('warn');

    expect(
      (
        await evalOne(
          {
            id: 'cc2',
            type: 'compaction-count',
            showTriggers: true,
            showReclaimed: true,
            numberFormat: { style: 'precise', decimals: 1 },
          },
          ctx,
        )
      )?.text,
    ).toBe('🔁 3 compacts (2 auto, 1 manual) -125.4k');

    expect(
      (await evalOne({ id: 'cc3', type: 'compaction-count', metric: 'auto' }, ctx))?.text,
    ).toBe('🔁 2 auto');
    expect(
      (await evalOne({ id: 'cc4', type: 'compaction-count', metric: 'manual' }, ctx))?.text,
    ).toBe('🔁 1 manual');
    expect(
      await evalOne({ id: 'cc5', type: 'compaction-count', metric: 'unknown' }, ctx),
    ).toBeNull();
    expect(
      (await evalOne({ id: 'cc6', type: 'compaction-count', metric: 'reclaimed' }, ctx))?.text,
    ).toBe('🔁 125.4k reclaimed');
    expect(
      (
        await evalOne(
          {
            id: 'cc7',
            type: 'compaction-count',
            metric: 'reclaimed',
            numberFormat: { style: 'whole' },
            rawValue: true,
          },
          ctx,
        )
      )?.text,
    ).toBe('125k');

    // Singular form & hideWhenZero default true vs false
    const zeroCtx = makeCtx({
      session: {
        compactionCount: 0,
        compactionDetails: { auto: 0, manual: 0, unknown: 0, reclaimedTokens: 0 },
      },
    });
    expect(await evalOne({ id: 'cc8', type: 'compaction-count' }, zeroCtx)).toBeNull();
    const zeroShown = await evalOne(
      { id: 'cc9', type: 'compaction-count', hideWhenZero: false },
      zeroCtx,
    );
    expect(zeroShown?.text).toBe('🔁 0 compacts');
    expect(zeroShown?.fg).toBe('muted');
    expect(zeroShown?.dim).toBe(true);
  });

  it('upgrades quota-timer to consume rolling fiveHourForecast and computeWeeklyLimitEtaMs', async () => {
    // 1. Precomputed fiveHourForecast via WeakMap (setFiveHourForecast) overrides linear math
    const fiveHourBucket = {
      usedPercent: 40,
      windowSeconds: 18_000,
      resetsAt: NOW + 3 * 3_600_000, // 2h elapsed, 3h remaining (linear would be 100%, ETA 3h)
    };
    setFiveHourForecast(fiveHourBucket, {
      projectedUsedPercent: 145,
      limitEtaMs: 73 * 60_000, // 1h13m
    });
    const rollingCtx = makeCtx({ quotas: { fiveHour: fiveHourBucket } });

    const etaRolling = await evalOne(
      { id: 'qtu1', type: 'quota-timer', window: '5h', metric: 'limit-eta' },
      rollingCtx,
    );
    expect(etaRolling?.text).toBe('⏳ 5h limit in 1h13m');
    expect(etaRolling?.fg).toBe('warn');
    expect(etaRolling?.meta?.limitEtaMs).toBe(73 * 60_000);

    const fcRolling = await evalOne(
      { id: 'qtu2', type: 'quota-timer', window: '5h', metric: 'forecast' },
      rollingCtx,
    );
    expect(fcRolling?.text).toBe('⏳ 5h →145%');
    expect(fcRolling?.fg).toBe('danger');

    // 2. Precomputed fiveHourForecast via widgetConfig.metadata (safe projection -> 'safe')
    const metaSafe = await evalOne(
      {
        id: 'qtu3',
        type: 'quota-timer',
        window: '5h',
        metric: 'limit-eta',
        metadata: { fiveHourForecast: { projectedUsedPercent: 62 } },
      },
      rollingCtx,
    );
    expect(metaSafe?.text).toBe('⏳ 5h safe');
    expect(metaSafe?.fg).toBe('success');

    // 3. Weekly limit-eta via computeWeeklyLimitEtaMs:
    //    <24h elapsed -> null; >=24h fast burn -> limit in X; slow burn -> safe
    const earlyWeeklyCtx = makeCtx({
      quotas: {
        weekly: {
          usedPercent: 30,
          windowSeconds: 604_800,
          resetsAt: NOW + 6.5 * 86_400_000, // only 12h elapsed (< 24h)
        },
      },
    });
    expect(
      await evalOne(
        { id: 'qtu4', type: 'quota-timer', window: 'weekly', metric: 'limit-eta' },
        earlyWeeklyCtx,
      ),
    ).toBeNull();

    const fastWeeklyCtx = makeCtx({
      quotas: {
        weekly: {
          usedPercent: 50,
          windowSeconds: 604_800,
          resetsAt: NOW + 5 * 86_400_000, // 2d elapsed, 5d remaining -> ETA = 2d
        },
      },
    });
    const fastWeeklyEta = await evalOne(
      { id: 'qtu5', type: 'quota-timer', window: 'weekly', metric: 'limit-eta' },
      fastWeeklyCtx,
    );
    expect(fastWeeklyEta?.text).toBe('⏳ 7d limit in 2d');
    expect(fastWeeklyEta?.fg).toBe('warn');

    const slowWeeklyCtx = makeCtx({
      quotas: {
        weekly: {
          usedPercent: 10,
          windowSeconds: 604_800,
          resetsAt: NOW + 4 * 86_400_000, // 3d elapsed -> ETA 27d > 4d -> safe
        },
      },
    });
    const slowWeeklyEta = await evalOne(
      { id: 'qtu6', type: 'quota-timer', window: 'weekly', metric: 'limit-eta' },
      slowWeeklyCtx,
    );
    expect(slowWeeklyEta?.text).toBe('⏳ 7d safe');
    expect(slowWeeklyEta?.fg).toBe('success');
  });

  it('renders git-ci-status, git-fork, and vcs-revision widgets across all modes and fallbacks', async () => {
    // git-ci-status
    const ciFailCtx = makeCtx({
      vcs: {
        type: 'git',
        pr: {
          number: 12,
          url: 'https://github.com/org/repo/pull/12',
          ciChecks: { state: 'failing', failing: 1, pending: 1, success: 5 },
        },
      },
    });
    const ciFail = await evalOne({ id: 'ci1', type: 'git-ci-status', clickable: true }, ciFailCtx);
    expect(ciFail?.text).toBe('✗1 ●1 ✓5');
    expect(ciFail?.fg).toBe('danger');
    expect(ciFail?.linkUrl).toBe('https://github.com/org/repo/pull/12');

    const ciEmptyCtx = makeCtx({
      vcs: {
        type: 'git',
        pr: {
          number: 12,
          url: 'https://github.com/org/repo/pull/12',
          ciChecks: { state: 'passing', failing: 0, pending: 0, success: 0 },
        },
      },
    });
    expect(await evalOne({ id: 'ci2', type: 'git-ci-status' }, ciEmptyCtx)).toBeNull();
    const ciZero = await evalOne(
      { id: 'ci3', type: 'git-ci-status', hideWhenEmpty: false },
      ciEmptyCtx,
    );
    expect(ciZero?.text).toBe('✓0');
    expect(ciZero?.fg).toBe('muted');
    expect(ciZero?.dim).toBe(true);

    // Active PR with omitted ciChecks (e.g. 0 checks from enrichReview or native PR without CI)
    const prNoChecksCtx = makeCtx({
      vcs: {
        type: 'git',
        pr: {
          number: 42,
          url: 'https://github.com/org/repo/pull/42',
        },
      },
    });
    expect(await evalOne({ id: 'ci3a', type: 'git-ci-status' }, prNoChecksCtx)).toBeNull();
    const ciFallbackZero = await evalOne(
      { id: 'ci3b', type: 'git-ci-status', hideWhenEmpty: false, clickable: true },
      prNoChecksCtx,
    );
    expect(ciFallbackZero?.text).toBe('✓0');
    expect(ciFallbackZero?.fg).toBe('muted');
    expect(ciFallbackZero?.dim).toBe(true);
    expect(ciFallbackZero?.linkUrl).toBe('https://github.com/org/repo/pull/42');
    // Without an active PR, git-ci-status remains null even when hideWhenEmpty: false
    expect(
      await evalOne(
        { id: 'ci3c', type: 'git-ci-status', hideWhenEmpty: false },
        makeCtx({ vcs: { type: 'git' } }),
      ),
    ).toBeNull();

    const ciText = await evalOne(
      { id: 'ci4', type: 'git-ci-status' },
      makeCtx(
        {
          vcs: {
            type: 'git',
            pr: {
              number: 12,
              url: 'https://github.com/org/repo/pull/12',
              ciChecks: { state: 'pending', failing: 0, pending: 2, success: 3 },
            },
          },
        },
        'text',
      ),
    );
    expect(ciText?.text).toBe('pend:2 ok:3');
    expect(ciText?.fg).toBe('warn');

    // git-fork
    const forkCtx = makeCtx({
      vcs: {
        type: 'git',
        isFork: true,
        upstreamHost: 'github.com',
        upstreamOwner: 'upstream-org',
        upstreamRepo: 'core-lib',
      },
    });
    const forkBadge = await evalOne({ id: 'fk1', type: 'git-fork' }, forkCtx);
    expect(forkBadge?.text).toBe('⑂');
    expect(forkBadge?.linkUrl).toBe('https://github.com/upstream-org/core-lib');
    expect(
      (await evalOne({ id: 'fk2', type: 'git-fork', mode: 'upstream-owner' }, forkCtx))?.text,
    ).toBe('upstream-org');
    expect(
      (await evalOne({ id: 'fk3', type: 'git-fork', mode: 'upstream-repo' }, forkCtx))?.text,
    ).toBe('core-lib');
    expect(
      (
        await evalOne(
          { id: 'fk4', type: 'git-fork', mode: 'upstream-owner/repo', clickable: false },
          forkCtx,
        )
      )?.linkUrl,
    ).toBeUndefined();
    expect(
      (await evalOne({ id: 'fk5', type: 'git-fork', mode: 'upstream-owner/repo' }, forkCtx))?.text,
    ).toBe('upstream-org/core-lib');
    expect(
      await evalOne(
        { id: 'fk6', type: 'git-fork' },
        makeCtx({ vcs: { type: 'git', isFork: false } }),
      ),
    ).toBeNull();

    // vcs-revision: JJ changeId + optional description, truncation, and Git SHA fallback
    const jjCtx = makeCtx({
      vcs: {
        type: 'jj',
        jjChangeId: 'kqxyzmnp',
        jjDescription: 'Wire lazy Phase 2 pipeline enrichers cleanly across harnesses',
      },
    });
    expect((await evalOne({ id: 'vr1', type: 'vcs-revision' }, jjCtx))?.text).toBe('📌 kqxyzmnp');
    const jjDesc = await evalOne(
      { id: 'vr2', type: 'vcs-revision', showDescription: true, maxLength: 24 },
      jjCtx,
    );
    expect(jjDesc?.text).toContain('kqxyzmnp');
    expect(jjDesc?.text).toContain('…');
    expect(displayWidth(jjDesc?.text ?? '')).toBeLessThanOrEqual(24);

    const gitFallbackCtx = makeCtx({
      vcs: { type: 'git', sha: 'deadbeef12345678' },
    });
    expect((await evalOne({ id: 'vr3', type: 'vcs-revision' }, gitFallbackCtx))?.text).toBe(
      '📌 deadbee',
    );
    expect(
      (await evalOne({ id: 'vr4', type: 'vcs-revision', rawValue: true }, gitFallbackCtx))?.text,
    ).toBe('deadbee');
    expect(
      await evalOne({ id: 'vr5', type: 'vcs-revision' }, makeCtx({ vcs: { type: 'git' } })),
    ).toBeNull();
  });

  it('keeps cache-io, cache-rate, cache-timer, tokens-cached, and tokens-total mathematically consistent across all harnesses', async () => {
    // 1. Claude turn-only cache fallback (un-enriched payload): cache-io scope='session' MUST NOT
    //    divide single-turn cachedRead/cachedWrite by cumulative session tokens.input!
    const claudeTurnOnlyCtx = makeCtx({
      harness: { id: 'claude', displayName: 'Claude' },
      tokens: {
        input: 118_400,
        output: 19_250,
        cachedRead: 60_000,
        cachedWrite: 9_200,
        total: 137_650,
        turnInput: 14_800,
        turnOutput: 3_120,
        turnCachedRead: 60_000,
        turnCachedWrite: 9_200,
      },
      promptCache: {
        hitRatio: 0.928,
        cacheWriteTokens: 45_000,
      },
    });
    // Both scope='turn' and scope='session' compute share against turnInput (14.8k + 60k + 9.2k = 84k -> 82%)
    // instead of bogus 69.2k / (118.4k + 69.2k) = 37%
    expect(
      (await evalOne({ id: 'cc-io-t', type: 'cache-io', scope: 'turn' }, claudeTurnOnlyCtx))?.text,
    ).toBe('💾 R:60k W:9.2k (82%)');
    expect(
      (await evalOne({ id: 'cc-io-s', type: 'cache-io', scope: 'session' }, claudeTurnOnlyCtx))
        ?.text,
    ).toBe('💾 R:60k W:9.2k (82%)');
    // mode='write' with scope='session' surfaces native promptCache.cacheWriteTokens (45k) without a bogus share %
    expect(
      (
        await evalOne(
          { id: 'cc-io-sw', type: 'cache-io', scope: 'session', mode: 'write' },
          claudeTurnOnlyCtx,
        )
      )?.text,
    ).toBe('💾 W:45k');

    // 2. HOT active turn past TTL expiry: cache-timer renders 🔥 HOT (and 'HOT' in text style),
    //    cache-rate renders 🔥 90% (HOT) — NOT cold!
    const hotPastTtlCtx = makeCtx({
      promptCache: {
        hitRatio: 0.9,
        warm: true,
        ttlSeconds: 300,
        ttlLabel: 'HOT',
        expiresAt: NOW - 120_000, // expired 2m ago, but turn is actively running
      },
    });
    const hotTimer = await evalOne({ id: 'ht1', type: 'cache-timer' }, hotPastTtlCtx);
    expect(hotTimer?.text).toBe('🔥 HOT');
    expect(hotTimer?.fg).toBe('success');
    expect(hotTimer?.meta?.warm).toBe(true);
    expect(
      (await evalOne({ id: 'ht2', type: 'cache-timer' }, makeCtx(hotPastTtlCtx.status, 'text')))
        ?.text,
    ).toBe('HOT');
    const hotRate = await evalOne({ id: 'hr1', type: 'cache-rate' }, hotPastTtlCtx);
    expect(hotRate?.text).toBe('🔥 90% (HOT)');
    expect(hotRate?.fg).toBe('success');

    // Unix-second expiresAt is normalized identically by cache-timer and cache-rate
    const unixSecExpiresCtx = makeCtx({
      promptCache: {
        hitRatio: 0.85,
        warm: true,
        expiresAt: Math.floor((NOW + 180_000) / 1000),
      },
    });
    expect((await evalOne({ id: 'us1', type: 'cache-timer' }, unixSecExpiresCtx))?.text).toBe(
      '🔥 3m',
    );
    expect((await evalOne({ id: 'us2', type: 'cache-rate' }, unixSecExpiresCtx))?.text).toBe(
      '🔥 85% (3m)',
    );

    // 3. cache-rate scope='turn' cold cache-write turn returns 0% (does NOT leak session hitRatio),
    //    and inclusive Grok turn input matches cache-io
    const coldWriteTurnCtx = makeCtx({
      tokens: {
        input: 50_000,
        turnInput: 10_000,
        turnCachedRead: undefined,
        turnCachedWrite: 40_000,
      },
      promptCache: { hitRatio: 0.92 },
    });
    expect(
      (await evalOne({ id: 'cw1', type: 'cache-rate', scope: 'turn' }, coldWriteTurnCtx))?.text,
    ).toBe('🧊 0%');

    const grokInclusiveTurnCtx = makeCtx({
      harness: { id: 'grok', displayName: 'Grok' },
      tokens: {
        input: 100_000,
        cachedRead: 80_000,
        turnInput: 100_000,
        turnCachedRead: 80_000,
        turnCachedWrite: 0,
      },
      promptCache: { hitRatio: 0.8 },
    });
    expect(
      (await evalOne({ id: 'gt1', type: 'cache-rate', scope: 'turn' }, grokInclusiveTurnCtx))?.text,
    ).toBe('🔥 80%');
    expect(
      (
        await evalOne(
          { id: 'gt2', type: 'cache-io', scope: 'turn', mode: 'read' },
          grokInclusiveTurnCtx,
        )
      )?.text,
    ).toBe('💾 R:80k (80%)');

    // 4. tokens-total fallback avoids double-counting cachedRead/cachedWrite on Codex and inclusive Grok
    const codexNoTotalCtx = makeCtx({
      harness: { id: 'codex', displayName: 'Codex' },
      tokens: { input: 200_000, output: 20_000, cachedRead: 150_000, cachedWrite: 10_000 },
    });
    expect(
      (await evalOne({ id: 'tt-cdx', type: 'tokens-total', rawValue: true }, codexNoTotalCtx))
        ?.text,
    ).toBe('220k');
    const grokNoTotalCtx = makeCtx({
      harness: { id: 'grok', displayName: 'Grok' },
      tokens: { input: 100_000, output: 10_000, cachedRead: 80_000, cachedWrite: 5_000 },
    });
    expect(
      (await evalOne({ id: 'tt-grk', type: 'tokens-total', rawValue: true }, grokNoTotalCtx))?.text,
    ).toBe('110k');

    // 5. tokens-cached falls back to promptCache.cacheWriteTokens and ignores negative sentinels
    //    (including negative cachedWrite!), while refusing to mix turn-scoped cachedRead with
    //    session-cumulative promptCache.cacheWriteTokens
    const fallbackWriteCachedCtx = makeCtx({
      tokens: { input: 10_000, cachedRead: -50, cachedWrite: -10 },
      promptCache: { cacheWriteTokens: 12_000 },
    });
    expect(
      (
        await evalOne(
          { id: 'tc-fb', type: 'tokens-cached', rawValue: true },
          fallbackWriteCachedCtx,
        )
      )?.text,
    ).toBe('12k');

    const claudeTurnReadWithSessionWrite = parseClaudePayload({
      cwd: '/repo',
      output_style: { name: 'default' },
      context_window: {
        total_input_tokens: 118_400,
        current_usage: {
          input_tokens: 1_000,
          cache_read_input_tokens: 60_000,
        },
      },
      prompt_cache: {
        cache_write_tokens: 45_000,
      },
    });
    expect(
      (
        await evalOne(
          { id: 'tc-no-mix', type: 'tokens-cached', rawValue: true },
          makeCtx(claudeTurnReadWithSessionWrite),
        )
      )?.text,
    ).toBe('60k');

    const sessionScopedReadTokens = { input: 118_400, cachedRead: 60_000 };
    setTokenCacheSemantics(sessionScopedReadTokens, {
      cacheScope: 'session',
      inputIncludesCache: false,
    });
    expect(
      (
        await evalOne(
          { id: 'tc-sess-sum', type: 'tokens-cached', rawValue: true },
          makeCtx({
            tokens: sessionScopedReadTokens,
            promptCache: { cacheWriteTokens: 45_000 },
          }),
        )
      )?.text,
    ).toBe('105k');

    // 6. Claude mode='both', scope='session' without session cachedRead must NOT fabricate a
    //    bogus share % from promptCache.cacheWriteTokens alone (both synthetic and real parsed payload)
    const claudeNativeWriteBothCtx = makeCtx({
      tokens: { input: 118_400, output: 19_250 },
      promptCache: { cacheWriteTokens: 45_000 },
    });
    expect(
      (
        await evalOne(
          { id: 'cc-both-nw', type: 'cache-io', scope: 'session', mode: 'both' },
          claudeNativeWriteBothCtx,
        )
      )?.text,
    ).toBe('💾 R:0 W:45k');

    const claudeNoCurrentUsage = parseClaudePayload({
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
    expect(
      (
        await evalOne(
          { id: 'cc-both-nw-parsed', type: 'cache-io', scope: 'session', mode: 'both' },
          makeCtx(claudeNoCurrentUsage),
        )
      )?.text,
    ).toBe('💾 R:0 W:45k');
    expect(
      (
        await evalOne(
          { id: 'cc-write-nw-parsed', type: 'cache-io', scope: 'session', mode: 'write' },
          makeCtx(claudeNoCurrentUsage),
        )
      )?.text,
    ).toBe('💾 W:45k');

    // Even when an adapter/caller explicitly tags cacheScope='turn' with no cache counters,
    // falling back to native promptCache.cacheWriteTokens must still suppress bogus share %
    const turnScopedEmptyCacheTokens = { input: 118_400, output: 19_250 };
    setTokenCacheSemantics(turnScopedEmptyCacheTokens, {
      cacheScope: 'turn',
      inputIncludesCache: false,
      turnInputIncludesCache: false,
    });
    expect(
      (
        await evalOne(
          { id: 'cc-both-nw-turn-sem', type: 'cache-io', scope: 'session', mode: 'both' },
          makeCtx({
            tokens: turnScopedEmptyCacheTokens,
            promptCache: { cacheWriteTokens: 45_000 },
          }),
        )
      )?.text,
    ).toBe('💾 R:0 W:45k');

    // 7. Claude current_usage with omitted input_tokens: cache-io scope='turn' and scope='session'
    //    must NOT divide turn cache tokens by cumulative session total_input_tokens
    const claudeOmittedTurnIn = parsePayload(
      {
        cwd: '/repo',
        output_style: { name: 'default' },
        context_window: {
          total_input_tokens: 118_400,
          current_usage: {
            cache_read_input_tokens: 60_000,
            cache_creation_input_tokens: 9_200,
          },
        },
      },
      { harness: 'claude' },
    );
    expect(
      (
        await evalOne(
          { id: 'cc-omit-t', type: 'cache-io', scope: 'turn', mode: 'read' },
          makeCtx(claudeOmittedTurnIn),
        )
      )?.text,
    ).toBe('💾 R:60k');
    expect(
      (
        await evalOne(
          { id: 'cc-omit-s', type: 'cache-io', scope: 'session', mode: 'read' },
          makeCtx(claudeOmittedTurnIn),
        )
      )?.text,
    ).toBe('💾 R:60k');

    // 8. Claude ttl: 0 must NOT render a bogus warm '0s' timer
    const claudeZeroTtl = parsePayload(
      {
        cwd: '/repo',
        output_style: { name: 'default' },
        prompt_cache: { ttl: 0 },
      },
      { harness: 'claude' },
    );
    expect(
      (await evalOne({ id: 'ct-zero', type: 'cache-timer' }, makeCtx(claudeZeroTtl)))?.text,
    ).toBe('🧊 cold');

    // 9. Grok mismatched session_input_tokens (120k) + additive session_usage (50k in + 100k read -> 150k denom):
    //    cache-rate and cache-io BOTH render 67% (never 67% vs 83%)
    const grokMismatched = parsePayload(
      {
        trigger: 'state',
        cwd: '/repo',
        context_window: {
          session_input_tokens: 120_000,
          session_usage: {
            input_tokens: 50_000,
            cache_read_input_tokens: 100_000,
            cache_creation_input_tokens: 0,
          },
        },
      },
      { harness: 'grok' },
    );
    expect(
      (await evalOne({ id: 'gm-rate', type: 'cache-rate' }, makeCtx(grokMismatched)))?.text,
    ).toBe('🔥 67%');
    expect(
      (
        await evalOne(
          { id: 'gm-io', type: 'cache-io', scope: 'session', mode: 'read' },
          makeCtx(grokMismatched),
        )
      )?.text,
    ).toBe('💾 R:100k (67%)');

    // 10. Grok turn-only current_usage (no session_usage) alongside cumulative session_input_tokens=300k:
    //     - Official additive current_usage (`input_tokens` + `cache_read_input_tokens`) computes 20% (NOT 25% inclusive and NOT 7% divided by 300k)
    //     - Explicit inclusive current_usage (`prompt_tokens` + `cached_prompt_text_tokens`) computes 80% (NOT 27%)
    const grokTurnOnlyAdditive = parsePayload(
      {
        trigger: 'state',
        cwd: '/repo',
        context_window: {
          session_input_tokens: 300_000,
          current_usage: {
            input_tokens: 80_000,
            cache_read_input_tokens: 20_000,
          },
        },
      },
      { harness: 'grok' },
    );
    expect(
      (await evalOne({ id: 'gto-rate', type: 'cache-rate' }, makeCtx(grokTurnOnlyAdditive)))?.text,
    ).toBe('🔥 20%');
    expect(
      (
        await evalOne(
          { id: 'gto-io-s', type: 'cache-io', scope: 'session', mode: 'read' },
          makeCtx(grokTurnOnlyAdditive),
        )
      )?.text,
    ).toBe('💾 R:20k (20%)');

    const grokTurnOnlyInclusive = parsePayload(
      {
        trigger: 'state',
        cwd: '/repo',
        context_window: {
          session_input_tokens: 300_000,
          current_usage: {
            prompt_tokens: 100_000,
            cached_prompt_text_tokens: 80_000,
          },
        },
      },
      { harness: 'grok' },
    );
    expect(
      (await evalOne({ id: 'gto-inc-rate', type: 'cache-rate' }, makeCtx(grokTurnOnlyInclusive)))
        ?.text,
    ).toBe('🔥 80%');
    expect(
      (
        await evalOne(
          { id: 'gto-inc-io-s', type: 'cache-io', scope: 'session', mode: 'read' },
          makeCtx(grokTurnOnlyInclusive),
        )
      )?.text,
    ).toBe('💾 R:80k (80%)');

    // Official additive Grok session_usage without session_input_tokens (low hit rate): both cache-rate & cache-io render 20%
    const grokAdditiveLowHit = parsePayload(
      {
        trigger: 'state',
        cwd: '/repo',
        context_window: {
          session_usage: {
            input_tokens: 80_000,
            cache_read_input_tokens: 20_000,
            cache_creation_input_tokens: 0,
            output_tokens: 1_000,
          },
        },
      },
      { harness: 'grok' },
    );
    expect(
      (await evalOne({ id: 'gal-rate', type: 'cache-rate' }, makeCtx(grokAdditiveLowHit)))?.text,
    ).toBe('🔥 20%');
    expect(
      (
        await evalOne(
          { id: 'gal-io', type: 'cache-io', scope: 'session', mode: 'read' },
          makeCtx(grokAdditiveLowHit),
        )
      )?.text,
    ).toBe('💾 R:20k (20%)');
    expect(
      (
        await evalOne(
          { id: 'gal-tot', type: 'tokens-total', rawValue: true },
          makeCtx(grokAdditiveLowHit),
        )
      )?.text,
    ).toBe('101k');

    // 11. Generic inclusive OpenAI payload and Generic turn-only current_usage + cumulative total_input_tokens
    const genericInclusive = parsePayload(
      {
        cwd: '/work',
        tokens: { input_tokens: 100_000, output_tokens: 5_000, cached_input_tokens: 80_000 },
      },
      { harness: 'generic' },
    );
    expect(
      (await evalOne({ id: 'gi-rate', type: 'cache-rate' }, makeCtx(genericInclusive)))?.text,
    ).toBe('🔥 80%');
    expect(
      (
        await evalOne(
          { id: 'gi-io', type: 'cache-io', scope: 'session', mode: 'read' },
          makeCtx(genericInclusive),
        )
      )?.text,
    ).toBe('💾 R:80k (80%)');

    const genericTurnOnly = parsePayload(
      {
        cwd: '/work',
        context_window: {
          total_input_tokens: 200_000,
          current_usage: {
            input_tokens: 10_000,
            cache_read_input_tokens: 40_000,
            cache_creation_input_tokens: 5_000,
          },
        },
      },
      { harness: 'generic' },
    );
    expect(
      (await evalOne({ id: 'gto2-rate', type: 'cache-rate' }, makeCtx(genericTurnOnly)))?.text,
    ).toBe('🔥 73%');
    expect(
      (
        await evalOne(
          { id: 'gto2-io', type: 'cache-io', scope: 'session', mode: 'read' },
          makeCtx(genericTurnOnly),
        )
      )?.text,
    ).toBe('💾 R:40k (73%)');

    // 12. Explicit session-scope metadata overrides sessionRead===turnRead equality heuristic
    //     (e.g. Turn 1 uncached 10k, Turn 2 cached 5k+10kR+5kW upgraded from transcript -> 33%, NOT 50%)
    const explicitSessionTokens = {
      input: 15_000,
      cachedRead: 10_000,
      cachedWrite: 5_000,
      turnInput: 5_000,
      turnCachedRead: 10_000,
      turnCachedWrite: 5_000,
    };
    setTokenCacheSemantics(explicitSessionTokens, {
      cacheScope: 'session',
      inputIncludesCache: false,
      turnInputIncludesCache: false,
      sessionCacheTotalInput: 30_000,
    });
    expect(
      (
        await evalOne(
          { id: 'exp-sess-io', type: 'cache-io', scope: 'session', mode: 'read' },
          makeCtx({ tokens: explicitSessionTokens }),
        )
      )?.text,
    ).toBe('💾 R:10k (33%)');

    // Inclusive tokens-total fallback honors explicit inputIncludesCache on non-Codex/Grok harnesses
    const agyInclusiveNoTotal = {
      input: 200_000,
      output: 400,
      cachedRead: 160_000,
      cachedWrite: 0,
    };
    setTokenCacheSemantics(agyInclusiveNoTotal, {
      cacheScope: 'session',
      inputIncludesCache: true,
      sessionCacheTotalInput: 200_000,
    });
    expect(
      (
        await evalOne(
          { id: 'agy-inc-tot', type: 'tokens-total', rawValue: true },
          makeCtx({
            harness: { id: 'agy', displayName: 'AGY' },
            tokens: agyInclusiveNoTotal,
          }),
        )
      )?.text,
    ).toBe('200k');

    // 13. Claude 1h ephemeral TTL hint preserved in promptCache.ttlSeconds without warm/expiresAt/ttlLabel
    //     MUST NOT cause cache-timer to falsely render warm
    const claude1hHintOnly = parsePayload(
      {
        cwd: '/repo',
        output_style: { name: 'default' },
        context_window: {
          current_usage: {
            input_tokens: 1_000,
            cache_read_input_tokens: 19_000,
            cache_creation: { ephemeral_1h_input_tokens: 20_000, ephemeral_5m_input_tokens: 0 },
          },
        },
      },
      { harness: 'claude' },
    );
    expect(claude1hHintOnly.promptCache?.ttlSeconds).toBe(3_600);
    expect(
      (await evalOne({ id: 'cc-1h-timer', type: 'cache-timer' }, makeCtx(claude1hHintOnly)))?.text,
    ).toBe('🧊 cold');

    // 14. Codex with optional turn-level `usage.last`: turn vs session widgets stay distinct,
    //     and omitted `cache_write_input_tokens` on `last` does NOT pull session write into turn scope
    const codexWithTurn = parsePayload(
      {
        app: { cli_version: '0.173.0' },
        thread: {
          id: 'thr_turn_io',
          workspace: { cwd: '/repo' },
          usage: {
            total: {
              total_input_tokens: 200_000,
              cache_read_input_tokens: 100_000,
              cache_write_input_tokens: 20_000,
              output_tokens: 10_000,
            },
            last: {
              input_tokens: 50_000,
              cached_input_tokens: 40_000,
              output_tokens: 500,
            },
          },
        },
      },
      { harness: 'codex' },
    );
    expect(
      (
        await evalOne(
          { id: 'cdx-rt-s', type: 'cache-rate', scope: 'session' },
          makeCtx(codexWithTurn),
        )
      )?.text,
    ).toBe('🔥 50%');
    expect(
      (await evalOne({ id: 'cdx-rt-t', type: 'cache-rate', scope: 'turn' }, makeCtx(codexWithTurn)))
        ?.text,
    ).toBe('🔥 80%');
    expect(
      (
        await evalOne(
          { id: 'cdx-io-t', type: 'cache-io', scope: 'turn', mode: 'both' },
          makeCtx(codexWithTurn),
        )
      )?.text,
    ).toBe('💾 R:40k W:0 (80%)');
    expect(
      (
        await evalOne(
          { id: 'cdx-io-s', type: 'cache-io', scope: 'session', mode: 'both' },
          makeCtx(codexWithTurn),
        )
      )?.text,
    ).toBe('💾 R:100k W:20k (60%)');

    // 15. cache-io scope='session' falling back to turn-only counters (when cachedRead/cachedWrite
    //     are absent) uses turnInput (NOT cumulative tokens.input) and NEVER mixes turnRead with
    //     session-level promptCache.cacheWriteTokens in mode='both'
    const turnFallbackNoSessionCacheCtx = makeCtx({
      tokens: {
        input: 500_000,
        turnInput: 20_000,
        turnCachedRead: 15_000,
      },
      promptCache: {
        cacheWriteTokens: 40_000,
      },
    });
    expect(
      (
        await evalOne(
          { id: 'tf-read', type: 'cache-io', scope: 'session', mode: 'read' },
          turnFallbackNoSessionCacheCtx,
        )
      )?.text,
    ).toBe('💾 R:15k (43%)');
    expect(
      (
        await evalOne(
          { id: 'tf-both', type: 'cache-io', scope: 'session', mode: 'both' },
          turnFallbackNoSessionCacheCtx,
        )
      )?.text,
    ).toBe('💾 R:15k W:0 (43%)');
    expect(
      (
        await evalOne(
          { id: 'tf-write', type: 'cache-io', scope: 'session', mode: 'write' },
          turnFallbackNoSessionCacheCtx,
        )
      )?.text,
    ).toBe('💾 W:40k');
  });

  it('defaults context-usable to auto threshold, renders AGY Turn-0 remaining as 100% left, and guards non-finite context numbers', async () => {
    // 1. context-usable defaultOptions does NOT hardcode threshold: 80 so TUI-added widgets honor
    //    Grok auto_compact_threshold_percent & Claude layered settings automatically
    expect(WIDGET_REGISTRY['context-usable'].defaultOptions?.threshold).toBeUndefined();

    const grok85Ctx = makeCtx(
      parsePayload(
        {
          trigger: 'state',
          cwd: '/repo',
          context_window: {
            context_window_size: 256_000,
            context_tokens: 102_400,
            auto_compact_threshold_percent: 85,
          },
        },
        { harness: 'grok' },
      ),
    );
    const autoUsable = await evalOne(
      {
        id: 'cu-auto',
        type: 'context-usable',
        ...(WIDGET_REGISTRY['context-usable'].defaultOptions ?? {}),
      },
      grok85Ctx,
    );
    expect(autoUsable?.text).toBe('usable 47%');

    // 2. AGY Turn-0 Go zero-value floats render `100% left` (NOT `0% left`)
    const agyTurn0Ctx = makeCtx(
      parsePayload(
        {
          product: 'Antigravity',
          cwd: '/repo',
          model: { id: 'claude-opus-5-5', display_name: 'Claude Opus 5.5 (1M) (Max)' },
          context_window: {
            context_window_size: 0,
            used_percentage: 0,
            remaining_percentage: 0,
            current_usage: null,
          },
        },
        { harness: 'agy' },
      ),
    );
    expect(
      (
        await evalOne(
          { id: 'agy-t0-rem', type: 'context-percentage', mode: 'remaining' },
          agyTurn0Ctx,
        )
      )?.text,
    ).toBe('100% left');
    expect(
      (await evalOne({ id: 'agy-t0-used', type: 'context-percentage', mode: 'used' }, agyTurn0Ctx))
        ?.text,
    ).toBe('0%');
    expect((await evalOne({ id: 'agy-t0-len', type: 'context-length' }, agyTurn0Ctx))?.text).toBe(
      '0/1M',
    );

    // 3. Non-finite / negative values in contextWindow never leak NaN or negative outputs
    const badCwCtx = makeCtx({
      contextWindow: {
        usedTokens: Number.NaN,
        maxTokens: 200_000,
        usedPercent: -15,
        remainingPercent: Number.NaN,
        usablePercent: Number.POSITIVE_INFINITY,
      },
    });
    expect(
      (await evalOne({ id: 'nan-rem', type: 'context-percentage', mode: 'remaining' }, badCwCtx))
        ?.text,
    ).toBe('100% left');
    expect(
      (await evalOne({ id: 'nan-usable', type: 'context-usable', threshold: Number.NaN }, badCwCtx))
        ?.text,
    ).toBe('usable 0%');
    expect((await evalOne({ id: 'nan-len', type: 'context-length' }, badCwCtx))?.text).toBe(
      '0/200k',
    );

    // 4. Defense-in-depth: raw un-normalized 0/0 contextWindow still displays 100% left
    const rawZeroZeroCtx = makeCtx({
      contextWindow: { usedPercent: 0, remainingPercent: 0 },
    });
    expect(
      (
        await evalOne(
          { id: 'raw-00-rem', type: 'context-percentage', mode: 'remaining' },
          rawZeroZeroCtx,
        )
      )?.text,
    ).toBe('100% left');
  });

  it('renders muted/dim placeholders for empty session-name and session-id unless hideWhenEmpty is set', async () => {
    const emptyCtx = makeCtx({ session: {} });
    const whitespaceCtx = makeCtx({ session: { name: '   ', id: '\t ' } });

    // session-name empty placeholder (missing & whitespace-only)
    const emptyName = await evalOne({ id: 'sn-empty', type: 'session-name' }, emptyCtx);
    expect(emptyName?.text).toBe('💬 session-name');
    expect(emptyName?.fg).toBe('muted');
    expect(emptyName?.dim).toBe(true);

    const wsName = await evalOne({ id: 'sn-ws', type: 'session-name' }, whitespaceCtx);
    expect(wsName?.text).toBe('💬 session-name');
    expect(wsName?.fg).toBe('muted');
    expect(wsName?.dim).toBe(true);

    const rawEmptyName = await evalOne(
      { id: 'sn-raw', type: 'session-name', rawValue: true },
      emptyCtx,
    );
    expect(rawEmptyName?.text).toBe('session-name');
    expect(rawEmptyName?.fg).toBe('muted');
    expect(rawEmptyName?.dim).toBe(true);

    const customGlyphEmptyName = await evalOne(
      { id: 'sn-glyph', type: 'session-name', glyph: '' },
      emptyCtx,
    );
    expect(customGlyphEmptyName?.text).toBe('session-name');
    expect(customGlyphEmptyName?.fg).toBe('muted');
    expect(customGlyphEmptyName?.dim).toBe(true);

    expect(
      await evalOne({ id: 'sn-hide', type: 'session-name', hideWhenEmpty: true }, emptyCtx),
    ).toBeNull();

    // session-id empty placeholder (full placeholder, not sliced by length)
    const emptyId = await evalOne({ id: 'si-empty', type: 'session-id', length: 4 }, emptyCtx);
    expect(emptyId?.text).toBe('🆔 session-id');
    expect(emptyId?.fg).toBe('muted');
    expect(emptyId?.dim).toBe(true);
    expect(emptyId?.meta?.sessionId).toBeUndefined();

    const wsId = await evalOne({ id: 'si-ws', type: 'session-id', length: 8 }, whitespaceCtx);
    expect(wsId?.text).toBe('🆔 session-id');
    expect(wsId?.fg).toBe('muted');
    expect(wsId?.dim).toBe(true);

    const rawEmptyId = await evalOne(
      { id: 'si-raw', type: 'session-id', rawValue: true, length: 6 },
      emptyCtx,
    );
    expect(rawEmptyId?.text).toBe('session-id');
    expect(rawEmptyId?.fg).toBe('muted');
    expect(rawEmptyId?.dim).toBe(true);

    const customGlyphEmptyId = await evalOne(
      { id: 'si-glyph', type: 'session-id', glyph: '#' },
      emptyCtx,
    );
    expect(customGlyphEmptyId?.text).toBe('# session-id');
    expect(customGlyphEmptyId?.fg).toBe('muted');
    expect(customGlyphEmptyId?.dim).toBe(true);

    expect(
      await evalOne({ id: 'si-hide', type: 'session-id', hideWhenEmpty: true }, emptyCtx),
    ).toBeNull();

    // Non-empty rendering preserves existing styling (no dim) and ignores hideWhenEmpty
    const populatedCtx = makeCtx({
      session: { name: 'Release prep', id: 'sess-abcdef0123456789' },
    });
    const filledName = await evalOne(
      { id: 'sn-filled', type: 'session-name', hideWhenEmpty: true },
      populatedCtx,
    );
    expect(filledName?.text).toBe('💬 Release prep');
    expect(filledName?.fg).toBe('widgets.session');
    expect(filledName?.dim).toBeUndefined();

    const filledId = await evalOne(
      { id: 'si-filled', type: 'session-id', hideWhenEmpty: true },
      populatedCtx,
    );
    expect(filledId?.text).toBe('🆔 sess-abc');
    expect(filledId?.fg).toBe('widgets.session');
    expect(filledId?.fg).toBe(filledName?.fg);
    expect(filledId?.dim).toBeUndefined();
    expect(filledId?.meta?.sessionId).toBe('sess-abcdef0123456789');
  });

  it('hides rate-limit-5h when fiveHour quota is absent on weekly-only subscriptions while keeping live 0% hideWhenZero behavior', async () => {
    // Weekly-only subscriptions (e.g. Claude Ultra, ChatGPT Pro / Business Premium on Codex,
    // AGY weekly-only, Grok) omit `fiveHour` -> `rate-limit-5h` must render null instead of a fake 5h 0%.
    const weeklyOnlyCases: Array<{
      harness: { id: 'claude' | 'codex' | 'agy' | 'grok'; displayName: string };
      weeklyLabel: string;
    }> = [
      { harness: { id: 'claude', displayName: 'Claude' }, weeklyLabel: '7d' },
      { harness: { id: 'codex', displayName: 'Codex' }, weeklyLabel: '7d' },
      { harness: { id: 'agy', displayName: 'AGY' }, weeklyLabel: 'gemini-weekly' },
      { harness: { id: 'grok', displayName: 'Grok' }, weeklyLabel: 'plan' },
    ];

    for (const { harness, weeklyLabel } of weeklyOnlyCases) {
      const weeklyOnlyCtx = makeCtx({
        harness,
        quotas: {
          weekly: { label: weeklyLabel, usedPercent: 37, resetsAt: NOW + 3 * 86_400_000 },
        },
      });
      const absent5h = await evalOne(
        {
          id: `rl-5h-absent-${harness.id}`,
          type: 'rate-limit-5h',
          showReset: true,
          showPace: true,
          showForecast: true,
          dim: 'parens',
        },
        weeklyOnlyCtx,
      );
      expect(absent5h).toMatchObject({
        text: '5h --',
        fg: 'muted',
        dim: true,
        priority: 25,
      });
      expect(
        await evalOne(
          {
            id: `rl-5h-absent-hide-${harness.id}`,
            type: 'rate-limit-5h',
            hideWhenEmpty: true,
          },
          weeklyOnlyCtx,
        ),
      ).toBeNull();
      const absent5hRem = await evalOne(
        { id: `rl-5h-rem-absent-${harness.id}`, type: 'rate-limit-5h', mode: 'remaining' },
        weeklyOnlyCtx,
      );
      expect(absent5hRem?.text).toBe('5h --');
      const absentTimer = await evalOne(
        { id: `qt-5h-absent-${harness.id}`, type: 'quota-timer', window: '5h' },
        weeklyOnlyCtx,
      );
      expect(absentTimer).toMatchObject({ fg: 'muted', dim: true, priority: 25 });
      expect(absentTimer?.text).toContain('5h --');
      expect(
        await evalOne(
          {
            id: `qt-5h-absent-hide-${harness.id}`,
            type: 'quota-timer',
            window: '5h',
            hideWhenEmpty: true,
          },
          weeklyOnlyCtx,
        ),
      ).toBeNull();

      const weeklySeg = await evalOne(
        { id: `rl-wk-${harness.id}`, type: 'rate-limit-weekly', showReset: true },
        weeklyOnlyCtx,
      );
      expect(weeklySeg?.text).toContain(`${weeklyLabel} 37%`);
    }

    // Genuine live 5h bucket at 0% still renders by default and hides when hideWhenZero: true
    const liveZero5hCtx = makeCtx({
      harness: { id: 'claude', displayName: 'Claude' },
      quotas: {
        fiveHour: { label: '5h', usedPercent: 0, resetsAt: NOW + 4 * 3_600_000 },
        weekly: { label: '7d', usedPercent: 0, resetsAt: NOW + 6 * 86_400_000 },
      },
    });
    const live5hSeg = await evalOne(
      { id: 'rl-live-0', type: 'rate-limit-5h', showReset: true },
      liveZero5hCtx,
    );
    expect(live5hSeg?.text).toBe('5h 0% (4h)');
    expect(live5hSeg?.dim).toBeUndefined();
    expect(
      await evalOne(
        { id: 'rl-live-0-hide', type: 'rate-limit-5h', hideWhenZero: true },
        liveZero5hCtx,
      ),
    ).toBeNull();
    expect(
      await evalOne(
        { id: 'rl-wk-0-hide', type: 'rate-limit-weekly', hideWhenZero: true },
        liveZero5hCtx,
      ),
    ).toBeNull();

    // Without any quotas (e.g. API key user / Pi / cold cache), core quota widgets render
    // muted `--` placeholders across all harnesses with lowered priority (25), while honoring
    // rawValue, custom priority, and opt-in hideWhenEmpty: true.
    const piEmptyCtx = makeCtx({ harness: { id: 'pi', displayName: 'Pi' }, quotas: undefined });
    const pi5h = await evalOne(
      { id: 'rl-pi-5h', type: 'rate-limit-5h', dim: 'parens' },
      piEmptyCtx,
    );
    expect(pi5h).toMatchObject({ text: '5h --', fg: 'muted', dim: true, priority: 25 });
    const pi5hRaw = await evalOne(
      { id: 'rl-pi-5h-raw', type: 'rate-limit-5h', rawValue: true },
      piEmptyCtx,
    );
    expect(pi5hRaw?.text).toBe('--');
    const pi5hExplicitPrio = await evalOne(
      { id: 'rl-pi-5h-prio', type: 'rate-limit-5h', priority: 90 },
      piEmptyCtx,
    );
    expect(pi5hExplicitPrio?.priority).toBe(90);
    expect(
      await evalOne(
        { id: 'rl-pi-5h-hide', type: 'rate-limit-5h', hideWhenEmpty: true },
        piEmptyCtx,
      ),
    ).toBeNull();

    // Secondary quota widgets remain hidden by default when absent, and render muted placeholders
    // when hideWhenEmpty: false is explicitly requested.
    for (const [type, expectedText] of [
      ['spend-limit', 'spend --'],
      ['model-quota', 'quota --'],
      ['banked-resets', 'resets --'],
      ['ai-credits', 'credits --'],
    ] as const) {
      expect(await evalOne({ id: `sec-def-${type}`, type }, piEmptyCtx)).toBeNull();
      const shown = await evalOne(
        { id: `sec-show-${type}`, type, hideWhenEmpty: false },
        piEmptyCtx,
      );
      expect(shown).toMatchObject({ fg: 'muted', dim: true, priority: 25 });
      expect(shown?.text).toContain(expectedText);
    }
  });

  it('suppresses git-changes when vcs.statusUnavailable is true while keeping other git widgets intact and validates untrackedFiles schema', async () => {
    const unavailableCtx = makeCtx({
      workspace: {
        cwd: '/Users/dev/repos/mega-monorepo/packages/app',
        repoRoot: '/Users/dev/repos/mega-monorepo',
      },
      vcs: {
        type: 'git',
        branch: 'feat/git-resilience',
        sha: 'abcdef1234567890',
        worktree: 'wt-resilience',
        dirty: false,
        statusUnavailable: true,
      },
    });

    // git-changes ALWAYS returns null when statusUnavailable is true, even with showClean: true
    expect(
      await evalOne({ id: 'gc-unavail-all', type: 'git-changes', showClean: true }, unavailableCtx),
    ).toBeNull();
    expect(
      await evalOne(
        { id: 'gc-unavail-all-explicit', type: 'git-changes', part: 'all', showClean: true },
        unavailableCtx,
      ),
    ).toBeNull();
    expect(
      await evalOne(
        { id: 'gc-unavail-status', type: 'git-changes', part: 'status', showClean: true },
        unavailableCtx,
      ),
    ).toBeNull();
    for (const part of [
      'insertions',
      'deletions',
      'staged',
      'unstaged',
      'untracked',
      'conflicts',
      'ahead-behind',
    ] as const) {
      expect(
        await evalOne(
          { id: `gc-unavail-${part}`, type: 'git-changes', part, showClean: true },
          unavailableCtx,
        ),
      ).toBeNull();
    }

    // Even if partial/dirty counters were present, statusUnavailable: true forces null
    const unavailableWithCountersCtx = makeCtx({
      vcs: {
        type: 'git',
        branch: 'feat/git-resilience',
        dirty: true,
        staged: 1,
        insertions: 10,
        ahead: 2,
        statusUnavailable: true,
      },
    });
    expect(
      await evalOne(
        { id: 'gc-unavail-dirty-all', type: 'git-changes', showClean: true },
        unavailableWithCountersCtx,
      ),
    ).toBeNull();
    expect(
      await evalOne(
        { id: 'gc-unavail-dirty-status', type: 'git-changes', part: 'status' },
        unavailableWithCountersCtx,
      ),
    ).toBeNull();
    expect(
      await evalOne(
        { id: 'gc-unavail-dirty-ins', type: 'git-changes', part: 'insertions' },
        unavailableWithCountersCtx,
      ),
    ).toBeNull();

    // Other git widgets still render normally when statusUnavailable is true
    expect((await evalOne({ id: 'gb-unavail', type: 'git-branch' }, unavailableCtx))?.text).toBe(
      '🌿 feat/git-resilience',
    );
    expect((await evalOne({ id: 'gs-unavail', type: 'git-sha' }, unavailableCtx))?.text).toBe(
      '🔖 abcdef1',
    );
    expect((await evalOne({ id: 'gw-unavail', type: 'git-worktree' }, unavailableCtx))?.text).toBe(
      '🌳 wt-resilience',
    );
    expect((await evalOne({ id: 'gr-unavail', type: 'git-root-dir' }, unavailableCtx))?.text).toBe(
      '🏠 mega-monorepo',
    );

    // git-changes defaultOptions includes untrackedFiles: 'auto'
    expect(WIDGET_REGISTRY['git-changes'].defaultOptions?.untrackedFiles).toBe('auto');

    // WidgetConfigSchema validates untrackedFiles enum values and rejects invalid strings
    for (const mode of ['auto', 'normal', 'no'] as const) {
      const parsed = WidgetConfigSchema.parse({
        id: `gc-mode-${mode}`,
        type: 'git-changes',
        untrackedFiles: mode,
      });
      expect(parsed.untrackedFiles).toBe(mode);
    }
    expect(
      WidgetConfigSchema.safeParse({
        id: 'gc-mode-invalid',
        type: 'git-changes',
        untrackedFiles: 'all',
      }).success,
    ).toBe(false);
    expect(
      WidgetConfigSchema.safeParse({
        id: 'gc-mode-bad',
        type: 'git-changes',
        untrackedFiles: 'invalid',
      }).success,
    ).toBe(false);
  });

  it('handles turn-count compactionDetails fallback, hideWhenZero with compactions, and minimalistMode / rawValue formatting', async () => {
    // 1. Falls back to summing compactionDetails (auto + manual + unknown) when compactionCount is undefined
    const detailsOnlyCtx = makeCtx({
      session: {
        turnCount: 5,
        compactionDetails: { auto: 1, manual: 2, unknown: 1, reclaimedTokens: 80_000 },
      },
    });
    expect((await evalOne({ id: 'tc-det', type: 'turn-count' }, detailsOnlyCtx))?.text).toBe(
      '5t · 4c',
    );

    // Explicit compactionCount: 0 takes precedence over compactionDetails (matching compaction-count)
    const explicitZeroCompCtx = makeCtx({
      session: {
        turnCount: 5,
        compactionCount: 0,
        compactionDetails: { auto: 2, manual: 0, unknown: 0, reclaimedTokens: 40_000 },
      },
    });
    expect(
      (await evalOne({ id: 'tc-zero-c', type: 'turn-count' }, explicitZeroCompCtx))?.text,
    ).toBe('5 turns');

    // 2. hideWhenZero: true (default) does NOT hide when turns <= 0 or undefined if compactions > 0
    const zeroTurnsWithComp = await evalOne(
      { id: 'tc-0t-1c', type: 'turn-count' },
      makeCtx({ session: { turnCount: 0, compactionCount: 1 } }),
    );
    expect(zeroTurnsWithComp?.text).toBe('0t · 1c');
    expect(zeroTurnsWithComp?.fg).toBe('widgets.session');
    expect(zeroTurnsWithComp?.dim).toBeUndefined();

    const undefTurnsWithDetails = await evalOne(
      { id: 'tc-ut-2c', type: 'turn-count' },
      makeCtx({
        session: {
          compactionDetails: { auto: 1, manual: 1, unknown: 0, reclaimedTokens: 50_000 },
        },
      }),
    );
    expect(undefTurnsWithDetails?.text).toBe('0t · 2c');
    expect(undefTurnsWithDetails?.fg).toBe('widgets.session');
    expect(undefTurnsWithDetails?.dim).toBeUndefined();

    // Still hides when turns <= 0 AND showCompactions: false
    expect(
      await evalOne(
        { id: 'tc-0t-nocomp', type: 'turn-count', showCompactions: false },
        makeCtx({ session: { turnCount: 0, compactionCount: 2 } }),
      ),
    ).toBeNull();

    // 3. minimalistMode & rawValue keep compactions visible compactly when showCompactions !== false
    const minCtx = makeCtx({ session: { turnCount: 8, compactionCount: 2 } });
    minCtx.config = { ...minCtx.config, minimalistMode: true };
    expect(
      (await evalOne({ id: 'tc-min-c', type: 'turn-count', label: 'Turns:' }, minCtx))?.text,
    ).toBe('8t·2c');
    expect(
      (await evalOne({ id: 'tc-min-nc', type: 'turn-count', showCompactions: false }, minCtx))
        ?.text,
    ).toBe('8');

    const minZeroTurnsCtx = makeCtx({ session: { turnCount: 0, compactionCount: 1 } });
    minZeroTurnsCtx.config = { ...minZeroTurnsCtx.config, minimalistMode: true };
    expect((await evalOne({ id: 'tc-min-0t', type: 'turn-count' }, minZeroTurnsCtx))?.text).toBe(
      '0t·1c',
    );

    const normalCompCtx = makeCtx({ session: { turnCount: 8, compactionCount: 1 } });
    expect(
      (await evalOne({ id: 'tc-raw-c', type: 'turn-count', rawValue: true }, normalCompCtx))?.text,
    ).toBe('8t·1c');
    expect(
      (
        await evalOne(
          { id: 'tc-raw-nc', type: 'turn-count', rawValue: true, showCompactions: false },
          normalCompCtx,
        )
      )?.text,
    ).toBe('8');
    expect(
      (
        await evalOne(
          { id: 'tc-raw-nocomp', type: 'turn-count', rawValue: true },
          makeCtx({ session: { turnCount: 8 } }),
        )
      )?.text,
    ).toBe('8');
  });

  it('supports USD and CNY currency units and custom exchange rates on session-cost, cost-rate, and spend-limit', async () => {
    const ctx = makeCtx({
      cost: { totalUsd: 1.0, subagentUsd: 0.25, estimated: true },
      session: { durationMs: 3_600_000, apiDurationMs: 1_800_000 },
      quotas: {
        extra: {
          spend_limit: {
            usedPercent: 20,
            usedUsd: 10,
            limitUsd: 50,
            currency: 'USD',
          },
        },
      },
    });

    // 1. session-cost: USD default, CNY default rate (7.2), custom rate, rate=1 (no conversion), subagent & numberFormat
    expect((await evalOne({ id: 'c-usd', type: 'session-cost' }, ctx))?.text).toBe('💰~$1.00');
    expect(
      (await evalOne({ id: 'c-usd-exp', type: 'session-cost', currency: 'USD' }, ctx))?.text,
    ).toBe('💰~$1.00');

    const cnyDefault = await evalOne({ id: 'c-cny', type: 'session-cost', currency: 'CNY' }, ctx);
    expect(cnyDefault?.text).toBe('💰~¥7.20');
    expect(cnyDefault?.meta?.currency).toBe('CNY');

    expect(
      (
        await evalOne(
          { id: 'c-cny-sub', type: 'session-cost', currency: 'CNY', showSubagent: true },
          ctx,
        )
      )?.text,
    ).toBe('💰~¥7.20 +¥1.80 sub');

    expect(
      (
        await evalOne(
          { id: 'c-cny-rate', type: 'session-cost', currency: 'CNY', exchangeRate: 7.0 },
          ctx,
        )
      )?.text,
    ).toBe('💰~¥7.00');

    expect(
      (
        await evalOne(
          { id: 'c-cny-same', type: 'session-cost', currency: 'CNY', exchangeRate: 1 },
          ctx,
        )
      )?.text,
    ).toBe('💰~¥1.00');

    expect(
      (
        await evalOne(
          {
            id: 'c-cny-nf',
            type: 'session-cost',
            currency: 'CNY',
            numberFormat: { style: 'compact' },
            rawValue: true,
          },
          ctx,
        )
      )?.text,
    ).toBe('~¥7.2');

    // Icon styles: text omits duplicate '$', nerd swaps dollar glyph (\uF155) to yen glyph (\uF157)
    const textIconCtx: WidgetContext = { ...ctx, icons: getIconSet('text') };
    expect(
      (await evalOne({ id: 'c-cny-txt', type: 'session-cost', currency: 'CNY' }, textIconCtx))
        ?.text,
    ).toBe('~¥7.20');
    const nerdIconCtx: WidgetContext = { ...ctx, icons: getIconSet('nerd') };
    expect(
      (await evalOne({ id: 'c-cny-nerd', type: 'session-cost', currency: 'CNY' }, nerdIconCtx))
        ?.text,
    ).toBe('\uF157~¥7.20');

    // Zero baseline in CNY stays dimmed and respects hideWhenZero
    const zeroCtx = makeCtx({ cost: { totalUsd: 0 }, session: { durationMs: 5_000 } });
    const zeroCny = await evalOne(
      { id: 'c-cny-0', type: 'session-cost', currency: 'CNY' },
      zeroCtx,
    );
    expect(zeroCny?.text).toBe('💰¥0.00');
    expect(zeroCny?.dim).toBe(true);
    expect(
      await evalOne(
        { id: 'c-cny-0-hide', type: 'session-cost', currency: 'CNY', hideWhenZero: true },
        zeroCtx,
      ),
    ).toBeNull();

    // Two session-cost widgets on the same line can independently render USD and CNY
    const dualLine = await evaluateLine(
      [
        { id: 'dual-usd', type: 'session-cost', currency: 'USD' },
        { id: 'dual-cny', type: 'session-cost', currency: 'CNY', exchangeRate: 7.25 },
      ],
      ctx,
    );
    expect(dualLine.segments.map((s) => s.text)).toEqual(['💰~$1.00', '💰~¥7.25']);

    // 2. cost-rate: USD vs CNY, custom exchange rate, rawValue, compact numberFormat, zero baseline
    expect((await evalOne({ id: 'r-usd', type: 'cost-rate' }, ctx))?.text).toBe('$1.00/hr');
    expect((await evalOne({ id: 'r-cny', type: 'cost-rate', currency: 'CNY' }, ctx))?.text).toBe(
      '¥7.20/hr',
    );
    expect(
      (
        await evalOne(
          { id: 'r-cny-api', type: 'cost-rate', basis: 'api', currency: 'CNY', exchangeRate: 7.5 },
          ctx,
        )
      )?.text,
    ).toBe('¥15.00/hr');
    expect(
      (await evalOne({ id: 'r-cny-raw', type: 'cost-rate', currency: 'CNY', rawValue: true }, ctx))
        ?.text,
    ).toBe('7.20');
    expect(
      (
        await evalOne(
          {
            id: 'r-cny-compact',
            type: 'cost-rate',
            currency: 'CNY',
            numberFormat: { style: 'compact' },
          },
          ctx,
        )
      )?.text,
    ).toBe('¥7.2/hr');
    const zeroRateCny = await evalOne(
      { id: 'r-cny-0', type: 'cost-rate', currency: 'CNY' },
      zeroCtx,
    );
    expect(zeroRateCny?.text).toBe('¥0.00/hr');
    expect(zeroRateCny?.dim).toBe(true);

    // 3. spend-limit: auto preserves payload currency, CNY converts USD payload, avoids double-converting CNY payload
    expect((await evalOne({ id: 'sl-auto', type: 'spend-limit' }, ctx))?.text).toBe(
      '💳 $10.00/$50.00 (20%)',
    );
    expect((await evalOne({ id: 'sl-cny', type: 'spend-limit', currency: 'CNY' }, ctx))?.text).toBe(
      '💳 ¥72.00/¥360.00 (20%)',
    );
    expect(
      (
        await evalOne(
          { id: 'sl-cny-rem', type: 'spend-limit', currency: 'CNY', direction: 'remaining' },
          ctx,
        )
      )?.text,
    ).toBe('💳 ¥288.00 left (80%)');
    expect(
      (
        await evalOne(
          { id: 'sl-cny-rate', type: 'spend-limit', currency: 'CNY', exchangeRate: 7.0 },
          ctx,
        )
      )?.text,
    ).toBe('💳 ¥70.00/¥350.00 (20%)');
    expect(
      (
        await evalOne(
          { id: 'sl-cny-same', type: 'spend-limit', currency: 'CNY', exchangeRate: 1 },
          ctx,
        )
      )?.text,
    ).toBe('💳 ¥10.00/¥50.00 (20%)');

    const eurSpendCtx = makeCtx({
      quotas: {
        extra: {
          spend_limit: { usedPercent: 50, usedUsd: 25, limitUsd: 50, currency: 'EUR' },
        },
      },
    });
    expect((await evalOne({ id: 'sl-eur', type: 'spend-limit' }, eurSpendCtx))?.text).toBe(
      '💳 €25.00/€50.00 (50%)',
    );

    const cnyPayloadCtx = makeCtx({
      quotas: {
        extra: {
          spend_limit: { usedPercent: 20, usedUsd: 72, limitUsd: 360, currency: 'CNY' },
        },
      },
    });
    expect(
      (await evalOne({ id: 'sl-cny-nodbl', type: 'spend-limit', currency: 'CNY' }, cnyPayloadCtx))
        ?.text,
    ).toBe('💳 ¥72.00/¥360.00 (20%)');
    expect(
      (await evalOne({ id: 'sl-cny-to-usd', type: 'spend-limit', currency: 'USD' }, cnyPayloadCtx))
        ?.text,
    ).toBe('💳 $10.00/$50.00 (20%)');

    // The rate converts between USD and CNY only: a CNY payload is never scaled again, and other
    // currencies keep their own symbol and amount instead of being relabeled.
    const spendText = async (
      source: string,
      config: { currency: 'USD' | 'CNY'; exchangeRate?: number },
    ) => {
      const spendCtx = makeCtx({
        quotas: {
          extra: {
            spend_limit: { usedPercent: 50, usedUsd: 25, limitUsd: 50, currency: source },
          },
        },
      });
      const segment = await evalOne({ id: 'sl-src', type: 'spend-limit', ...config }, spendCtx);
      return [segment?.text, segment?.meta?.currency];
    };
    for (const source of ['CNY', 'RMB', ' rmb ']) {
      for (const exchangeRate of [undefined, 7.25]) {
        expect(await spendText(source, { currency: 'CNY', exchangeRate })).toEqual([
          '💳 ¥25.00/¥50.00 (50%)',
          'CNY',
        ]);
      }
    }
    expect(await spendText('RMB', { currency: 'USD', exchangeRate: 5 })).toEqual([
      '💳 $5.00/$10.00 (50%)',
      'USD',
    ]);
    for (const [source, symbol] of [
      ['EUR', '€'],
      ['GBP', '£'],
      ['JPY', '¥'],
    ] as const) {
      for (const currency of ['USD', 'CNY'] as const) {
        expect(await spendText(source, { currency, exchangeRate: 7.25 })).toEqual([
          `💳 ${symbol}25.00/${symbol}50.00 (50%)`,
          source,
        ]);
      }
    }
  });

  it('applies warn/danger threshold colors on session-cost and cost-rate in USD and CNY', async () => {
    const lowCtx = makeCtx({
      cost: { totalUsd: 2.0 },
      session: { durationMs: 3_600_000 },
    });
    const midCtx = makeCtx({
      cost: { totalUsd: 6.0 }, // $6 (¥43.20) -> >= default $5 / ¥36 warn
      session: { durationMs: 3_600_000 },
    });
    const highCtx = makeCtx({
      cost: { totalUsd: 25.0 }, // $25 (¥180.00) -> >= default $20 / ¥144 danger
      session: { durationMs: 3_600_000 },
    });

    // Default USD thresholds ($5 warn, $20 danger)
    expect((await evalOne({ id: 'sc-low', type: 'session-cost' }, lowCtx))?.fg).toBe(
      'widgets.cost',
    );
    expect((await evalOne({ id: 'sc-mid', type: 'session-cost' }, midCtx))?.fg).toBe('warn');
    expect((await evalOne({ id: 'sc-high', type: 'session-cost' }, highCtx))?.fg).toBe('danger');

    // Default CNY thresholds automatically scale with exchange rate (¥36 warn, ¥144 danger)
    expect(
      (await evalOne({ id: 'sc-cny-low', type: 'session-cost', currency: 'CNY' }, lowCtx))?.fg,
    ).toBe('widgets.cost');
    expect(
      (await evalOne({ id: 'sc-cny-mid', type: 'session-cost', currency: 'CNY' }, midCtx))?.fg,
    ).toBe('warn');
    expect(
      (await evalOne({ id: 'sc-cny-high', type: 'session-cost', currency: 'CNY' }, highCtx))?.fg,
    ).toBe('danger');

    // Custom CNY thresholds (evaluated in displayed currency, including values > 100)
    const cnyThresholds = {
      id: 'sc-cny-custom',
      type: 'session-cost' as const,
      currency: 'CNY' as const,
      warnAt: 30,
      dangerAt: 150,
    };
    expect((await evalOne(cnyThresholds, lowCtx))?.fg).toBe('widgets.cost'); // ¥14.40 < 30
    expect((await evalOne(cnyThresholds, midCtx))?.fg).toBe('warn'); // ¥43.20 >= 30
    expect((await evalOne(cnyThresholds, highCtx))?.fg).toBe('danger'); // ¥180.00 >= 150

    // Setting only warnAt does not trigger a surprise default dangerAt below it
    expect(
      (await evalOne({ id: 'sc-only-warn', type: 'session-cost', warnAt: 30 }, highCtx))?.fg,
    ).toBe('widgets.cost'); // $25 < 30
    expect(
      (await evalOne({ id: 'sc-only-warn2', type: 'session-cost', warnAt: 20 }, highCtx))?.fg,
    ).toBe('warn'); // $25 >= 20, dangerAt unset -> warn

    // Setting only dangerAt does not trigger a surprise default warnAt below it
    expect(
      (await evalOne({ id: 'sc-only-danger', type: 'session-cost', dangerAt: 10 }, midCtx))?.fg,
    ).toBe('widgets.cost'); // $6 < 10
    expect(
      (await evalOne({ id: 'sc-only-danger2', type: 'session-cost', dangerAt: 10 }, highCtx))?.fg,
    ).toBe('danger'); // $25 >= 10

    // Explicit fg override still wins over threshold color
    expect(
      (await evalOne({ id: 'sc-fg-ov', type: 'session-cost', fg: 'accent' }, highCtx))?.fg,
    ).toBe('accent');

    // cost-rate follows the exact same normal -> warn -> danger threshold semantics
    expect((await evalOne({ id: 'cr-low', type: 'cost-rate' }, lowCtx))?.fg).toBe('widgets.cost');
    expect((await evalOne({ id: 'cr-mid', type: 'cost-rate' }, midCtx))?.fg).toBe('warn');
    expect((await evalOne({ id: 'cr-high', type: 'cost-rate' }, highCtx))?.fg).toBe('danger');
    expect(
      (
        await evalOne(
          { id: 'cr-cny-custom', type: 'cost-rate', currency: 'CNY', warnAt: 40, dangerAt: 120 },
          midCtx,
        )
      )?.fg,
    ).toBe('warn'); // ¥43.20/hr >= 40
    expect(
      (
        await evalOne(
          { id: 'cr-cny-custom2', type: 'cost-rate', currency: 'CNY', warnAt: 40, dangerAt: 120 },
          highCtx,
        )
      )?.fg,
    ).toBe('danger'); // ¥180.00/hr >= 120
  });
});
