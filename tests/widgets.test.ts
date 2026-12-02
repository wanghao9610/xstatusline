import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createDefaultConfig } from '../src/config/defaults.js';
import { WIDGET_TYPES, type LineConfig, type WidgetConfig } from '../src/config/schema.js';
import { resolveConfigForHarness } from '../src/config/store.js';
import type { NormalizedStatusContext, WidgetContext } from '../src/core/types.js';
import { ICON_STYLES, QUICK_EMOJIS, getIconSet, getTheme } from '../src/render/themes.js';
import { displayWidth } from '../src/render/width.js';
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
  it('registers all 47 built-in WIDGET_TYPES with complete metadata, compat maps, and zero U+FE0F icons', () => {
    const listed = listWidgetDefinitions();
    expect(WIDGET_TYPES.length).toBe(47);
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
      codex: 'hidden',
    });
    expect(WIDGET_REGISTRY['agent-state'].compat).toEqual({
      claude: 'hidden',
      agy: 'native',
      grok: 'hidden',
      codex: 'native',
    });
    expect(WIDGET_REGISTRY['rate-limit-5h'].compat.grok).toBe('hidden');
    expect(WIDGET_REGISTRY['rate-limit-5h'].compat.codex).toBe('native');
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
    expect((await evalOne({ id: 't4', type: 'tokens-total' }, ctx))?.text).toBe('🔢 60.8k');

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
    expect((await evalOne({ id: 's8', type: 'version' }, ctx))?.text).toBe('🔖 v2.1.334');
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
    const ctx = makeCtx({ workspace: { cwd: process.cwd() } });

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
      { id: '2', type: 'rate-limit-5h' }, // missing -> null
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
        { id: '2', type: 'rate-limit-5h' },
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
    expect((await evalOne({ id: 'tt', type: 'tokens-total' }, turn0Claude))?.text).toBe('🔢 0');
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

    // Codex-incompatible widgets (cost-rate, api-duration, session-clock) still hide on codex
    const turn0Codex = makeCtx({
      harness: { id: 'codex', displayName: 'Codex' },
      session: {},
      cost: undefined,
    });
    expect(await evalOne({ id: 'cdx-cr', type: 'cost-rate' }, turn0Codex)).toBeNull();
    expect(await evalOne({ id: 'cdx-ad', type: 'api-duration' }, turn0Codex)).toBeNull();
    expect(await evalOne({ id: 'cdx-sc', type: 'session-clock' }, turn0Codex)).toBeNull();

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
      'rate-limit-5h',
      'rate-limit-weekly',
    ] as const) {
      expect(await evalOne({ id: `ev-${eventType}`, type: eventType }, turn0Claude)).toBeNull();
    }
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
