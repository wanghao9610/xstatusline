import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AGY_CHROME_MARGIN,
  AGY_HORIZONTAL_INSET,
  applyAgyChromeMargin,
  computeAgyHorizontalInset,
  parseAgyPayload,
} from '../src/adapters/agy.js';
import {
  CLAUDE_FOOTER_CHROME_MARGIN,
  applyClaudeChromeMargin,
  parseClaudePayload,
} from '../src/adapters/claude.js';
import { createDefaultConfig } from '../src/config/defaults.js';
import { resolveConfigForHarness } from '../src/config/store.js';
import { runPipeline } from '../src/core/pipeline.js';
import type { NormalizedStatusContext, WidgetContext } from '../src/core/types.js';
import { enrichStartupCache, peekStartupCacheQuotas } from '../src/enrichers/startup-cache.js';
import { getIconSet, getTheme } from '../src/render/themes.js';
import {
  parseTmuxPaneWidthOutput,
  probeLiveTerminalWidth,
  probeTmuxPaneWidth,
  probeTmuxPaneWidthAsync,
} from '../src/render/width.js';
import { contextLengthWidget } from '../src/widgets/context.js';

const tempDirs: string[] = [];

function makeTempCacheDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xsl-startup-cache-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('tmux pane width probing (src/render/width.ts)', () => {
  it('parses valid tmux pane width strings and rejects invalid values', () => {
    expect(parseTmuxPaneWidthOutput('184\n')).toBe(184);
    expect(parseTmuxPaneWidthOutput('  96  ')).toBe(96);
    expect(parseTmuxPaneWidthOutput('')).toBeUndefined();
    expect(parseTmuxPaneWidthOutput('0')).toBeUndefined();
    expect(parseTmuxPaneWidthOutput('-12')).toBeUndefined();
    expect(parseTmuxPaneWidthOutput('120 40')).toBeUndefined();
    expect(parseTmuxPaneWidthOutput('not-a-number')).toBeUndefined();
    expect(parseTmuxPaneWidthOutput('99999')).toBeUndefined();
  });

  it('probes tmux pane width via execFn when TMUX & TMUX_PANE are set and falls back safely', () => {
    const seenPanes: string[] = [];
    const width = probeTmuxPaneWidth(
      { TMUX: '/tmp/tmux-501/default,1234,0', TMUX_PANE: '%12' },
      (paneId) => {
        seenPanes.push(paneId);
        return '172\n';
      },
    );
    expect(width).toBe(172);
    expect(seenPanes).toEqual(['%12']);

    // Absent TMUX or TMUX_PANE -> never calls execFn
    let called = false;
    expect(
      probeTmuxPaneWidth({ TMUX_PANE: '%12' }, () => {
        called = true;
        return '100';
      }),
    ).toBeUndefined();
    expect(
      probeTmuxPaneWidth({ TMUX: '/tmp/tmux-501/default,1234,0' }, () => {
        called = true;
        return '100';
      }),
    ).toBeUndefined();
    expect(called).toBe(false);

    // Malformed TMUX_PANE rejected safely
    expect(
      probeTmuxPaneWidth(
        { TMUX: '/tmp/tmux-501/default,1234,0', TMUX_PANE: '%12;rm -rf /' },
        () => {
          called = true;
          return '100';
        },
      ),
    ).toBeUndefined();
    expect(called).toBe(false);

    // Timeout / thrown error / invalid output -> undefined (never throws)
    expect(
      probeTmuxPaneWidth({ TMUX: '/tmp/tmux', TMUX_PANE: '%3' }, () => {
        throw new Error('ETIMEDOUT');
      }),
    ).toBeUndefined();
    expect(
      probeTmuxPaneWidth({ TMUX: '/tmp/tmux', TMUX_PANE: '%3' }, () => 'bad-output'),
    ).toBeUndefined();
  });

  it('prioritizes tmux pane width over /dev/tty and falls back cleanly when tmux fails', () => {
    expect(
      probeLiveTerminalWidth({
        platform: 'darwin',
        probeTmuxPane: () => 154,
        probeControllingTty: () => 80,
      }),
    ).toBe(154);

    expect(
      probeLiveTerminalWidth({
        platform: 'darwin',
        probeTmuxPane: () => {
          throw new Error('tmux unavailable');
        },
        probeControllingTty: () => 118,
      }),
    ).toBe(118);
  });
});

describe('AGY chrome margin & tmux width guard (src/adapters/agy.ts)', () => {
  it('uses symmetric AGY_HORIZONTAL_INSET (2 cols each side => AGY_CHROME_MARGIN = 4) with a safe 40-col floor', () => {
    expect(AGY_HORIZONTAL_INSET).toBe(2);
    expect(AGY_CHROME_MARGIN).toBe(4);
    expect(applyAgyChromeMargin(120)).toBe(116);
    expect(applyAgyChromeMargin(96)).toBe(92);
    expect(applyAgyChromeMargin(44)).toBe(40);
    expect(applyAgyChromeMargin(42)).toBe(40);
    expect(applyAgyChromeMargin(41)).toBe(40);
    expect(applyAgyChromeMargin(24)).toBe(40);

    expect(computeAgyHorizontalInset(120)).toBe(2);
    expect(computeAgyHorizontalInset(44)).toBe(2);
    expect(computeAgyHorizontalInset(43)).toBe(1);
    expect(computeAgyHorizontalInset(42)).toBe(1);
    expect(computeAgyHorizontalInset(41)).toBe(0);
    expect(computeAgyHorizontalInset(40)).toBe(0);
    expect(computeAgyHorizontalInset(24)).toBe(0);
  });

  it('preserves explicit options.terminalWidth verbatim without inset, guards tmux stale widths, and applies symmetric 2-col AGY margins', () => {
    const tmuxEnv = { TMUX: '/tmp/tmux-501/default,1,0', TMUX_PANE: '%7' };

    // 1. Explicit options.terminalWidth always preserved verbatim with no inset (TUI previews / --width)
    const explicit = parseAgyPayload(
      { cwd: '/repo', terminal_width: 180 },
      { terminalWidth: 100, env: tmuxEnv, probeTmuxPane: () => 90 },
    );
    expect(explicit.terminal.width).toBe(100);
    expect(explicit.terminal.insetLeft).toBeUndefined();

    // 2. Non-tmux payload terminal_width reserves 2 left + 2 right cols (120 -> 116 inner, insetLeft 2)
    const nonTmux = parseAgyPayload({ cwd: '/repo', terminal_width: 120 }, { env: {} });
    expect(nonTmux.terminal.width).toBe(116);
    expect(nonTmux.terminal.insetLeft).toBe(2);

    // 3. Tmux startup-before-SIGWINCH bug: payload sends 80 while zoomed tmux pane is 184 -> trusts 184 - 4 = 180
    const stale80 = parseAgyPayload(
      { cwd: '/repo', terminal_width: 80 },
      { env: tmuxEnv, probeTmuxPane: () => 184 },
    );
    expect(stale80.terminal.width).toBe(180);
    expect(stale80.terminal.insetLeft).toBe(2);

    // 4. Valid non-80 payload terminal_width skips tmux probing completely (avoids sync fork per frame)
    let tmuxProbeCalls = 0;
    const nonStalePayload = parseAgyPayload(
      { cwd: '/repo', terminal_width: 184 },
      {
        env: tmuxEnv,
        probeTmuxPane: () => {
          tmuxProbeCalls += 1;
          return 92;
        },
      },
    );
    expect(tmuxProbeCalls).toBe(0);
    expect(nonStalePayload.terminal.width).toBe(180);
    expect(nonStalePayload.terminal.insetLeft).toBe(2);

    const payload160 = parseAgyPayload(
      { cwd: '/repo', terminal_width: 160 },
      {
        env: tmuxEnv,
        probeTmuxPane: () => {
          tmuxProbeCalls += 1;
          return 120;
        },
      },
    );
    expect(tmuxProbeCalls).toBe(0);
    expect(payload160.terminal.width).toBe(156);
    expect(payload160.terminal.insetLeft).toBe(2);

    // 4b. Pre-probed async tmux width is honored for stale 80 without calling sync probeTmuxPane
    const preProbed80 = parseAgyPayload(
      { cwd: '/repo', terminal_width: 80 },
      {
        env: tmuxEnv,
        preProbedTmuxWidth: 168,
        probeTmuxPane: () => {
          tmuxProbeCalls += 1;
          return 90;
        },
      },
    );
    expect(tmuxProbeCalls).toBe(0);
    expect(preProbed80.terminal.width).toBe(164);
    expect(preProbed80.terminal.insetLeft).toBe(2);

    // 5. Tmux narrower viewport payload: payload (132 or 138) < tmux pane (140) -> reserves 4 cols symmetrically
    const preTrimmedInTmux = parseAgyPayload(
      { cwd: '/repo', terminal_width: 132 },
      { env: tmuxEnv, probeTmuxPane: () => 140 },
    );
    expect(preTrimmedInTmux.terminal.width).toBe(128);
    expect(preTrimmedInTmux.terminal.insetLeft).toBe(2);

    const exactInnerInTmux = parseAgyPayload(
      { cwd: '/repo', terminal_width: 138 },
      { env: tmuxEnv, probeTmuxPane: () => 140 },
    );
    expect(exactInnerInTmux.terminal.width).toBe(134);
    expect(exactInnerInTmux.terminal.insetLeft).toBe(2);

    // 5b. Tmux full pane width: payload equals tmux pane (140) -> 136 inner + 2 left + 2 right
    const rawOuterInTmux = parseAgyPayload(
      { cwd: '/repo', terminal_width: 140 },
      { env: tmuxEnv, probeTmuxPane: () => 140 },
    );
    expect(rawOuterInTmux.terminal.width).toBe(136);
    expect(rawOuterInTmux.terminal.insetLeft).toBe(2);

    // 6. Tmux with missing payload terminal_width -> uses tmux width (150 - 4 = 146)
    const missingInTmux = parseAgyPayload(
      { cwd: '/repo' },
      { env: tmuxEnv, probeTmuxPane: () => 150, detectWidth: () => 120 },
    );
    expect(missingInTmux.terminal.width).toBe(146);
    expect(missingInTmux.terminal.insetLeft).toBe(2);

    // 7. Non-tmux with missing payload terminal_width -> uses detectLiveTerminalWidth fallback (136 - 4 = 132)
    const missingNonTmux = parseAgyPayload({ cwd: '/repo' }, { env: {}, detectWidth: () => 136 });
    expect(missingNonTmux.terminal.width).toBe(132);
    expect(missingNonTmux.terminal.insetLeft).toBe(2);

    // 8. Ultra-narrow panes gracefully shrink/omit inset so output never overflows the 40-col floor
    const narrow42 = parseAgyPayload({ cwd: '/repo', terminal_width: 42 }, { env: {} });
    expect(narrow42.terminal.width).toBe(40);
    expect(narrow42.terminal.insetLeft).toBe(1);

    const narrow40 = parseAgyPayload({ cwd: '/repo', terminal_width: 40 }, { env: {} });
    expect(narrow40.terminal.width).toBe(40);
    expect(narrow40.terminal.insetLeft).toBeUndefined();
  });

  it('supports async tmux pane width probing with TTL cache and avoids sync tmux calls in runPipeline for AGY', async () => {
    const cacheDir = makeTempCacheDir();
    const tmuxEnv = { TMUX: '/tmp/tmux-test/sock,1,0', TMUX_PANE: '%42' };

    const width = await probeTmuxPaneWidthAsync(tmuxEnv, {
      execFn: async (paneId) => (paneId === '%42' ? '158\n' : undefined),
    });
    expect(width).toBe(158);

    // Put a fake `tmux` on PATH that writes a call log so we can verify caching and skipping
    const fakeBin = makeTempCacheDir();
    const logPath = path.join(fakeBin, 'tmux-calls.log');
    if (process.platform !== 'win32') {
      const tmuxScript = path.join(fakeBin, 'tmux');
      fs.writeFileSync(tmuxScript, `#!/bin/sh\necho "$*" >> "${logPath}"\necho "166"\n`, {
        encoding: 'utf8',
        mode: 0o755,
      });
      fs.chmodSync(tmuxScript, 0o755);
      // Pre-warm macOS EndpointSecurity/syspolicyd exec cache so first-exec doesn't exceed 250ms timeout.
      spawnSync(tmuxScript, [], { stdio: 'ignore' });
      fs.writeFileSync(logPath, '', 'utf8');

      const envWithFakeTmux: NodeJS.ProcessEnv = {
        ...tmuxEnv,
        PATH: `${fakeBin}${path.delimiter}${process.env.PATH ?? ''}`,
      };

      // First async probe populates TTL cache; second probe hits cache without spawning tmux
      const first = await probeTmuxPaneWidthAsync(envWithFakeTmux, {
        cache: { ttlSeconds: 60, cacheDir, now: 1_000_000 },
      });
      const second = await probeTmuxPaneWidthAsync(envWithFakeTmux, {
        cache: { ttlSeconds: 60, cacheDir, now: 1_010_000 },
      });
      expect(first).toBe(166);
      expect(second).toBe(166);
      const callsAfterCache = fs.readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean);
      expect(callsAfterCache).toHaveLength(1);

      // In runPipeline, valid non-80 terminal_width (160) never invokes tmux at all
      const res160 = await runPipeline(
        { product: 'Antigravity', cwd: '/repo', terminal_width: 160 },
        {
          harness: 'agy',
          config: { ...createDefaultConfig(), cache: { terminalWidthTtlSeconds: 60 } },
          skipEnrichers: true,
          cacheDir,
          env: envWithFakeTmux,
          now: 1_020_000,
        },
      );
      expect(res160.status.terminal.width).toBe(156);
      const callsAfter160 = fs.readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean);
      expect(callsAfter160).toHaveLength(1);

      // In runPipeline with terminal_width: 80, uses async tmux probe + TTL cache (still only 1 spawn!)
      const res80 = await runPipeline(
        { product: 'Antigravity', cwd: '/repo', terminal_width: 80 },
        {
          harness: 'agy',
          config: { ...createDefaultConfig(), cache: { terminalWidthTtlSeconds: 60 } },
          skipEnrichers: true,
          cacheDir,
          env: envWithFakeTmux,
          now: 1_020_000,
        },
      );
      expect(res80.status.terminal.width).toBe(162);
      const callsAfter80 = fs.readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean);
      expect(callsAfter80).toHaveLength(1);

      // Uncached stale 80 probe still uses async tmux path (never throws, updates width)
      const spy = vi.spyOn(fs.promises, 'stat');
      const uncached80 = await runPipeline(
        { product: 'Antigravity', cwd: '/repo', terminal_width: 80 },
        {
          harness: 'agy',
          config: createDefaultConfig(),
          skipEnrichers: true,
          cacheDir,
          env: envWithFakeTmux,
          now: 1_030_000,
        },
      );
      spy.mockRestore();
      expect(uncached80.status.terminal.width).toBe(162);
      const callsAfterUncached = fs
        .readFileSync(logPath, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean);
      expect(callsAfterUncached).toHaveLength(2);
    }
  });
});

describe('Claude chrome margin & tmux width guard (src/adapters/claude.ts)', () => {
  it('guards stale tmux COLUMNS across pre-SIGWINCH, unvisited split panes, and unzoom while honoring explicit overrides', () => {
    expect(CLAUDE_FOOTER_CHROME_MARGIN).toBe(5);
    expect(applyClaudeChromeMargin(128)).toBe(123);

    const tmuxEnv = { TMUX: '/tmp/tmux-501/default,1,0', TMUX_PANE: '%4' };
    const claudeChildTmuxEnv = {
      ...tmuxEnv,
      CLAUDECODE: '1',
      CLAUDE_CODE_CHILD_SESSION: '1',
    };

    // 1. Explicit options.terminalWidth is preserved verbatim without chrome deduction or tmux probing
    let probed = false;
    const explicit = parseClaudePayload(
      { model: { display_name: 'Opus 5.5' } },
      {
        terminalWidth: 100,
        env: { ...claudeChildTmuxEnv, COLUMNS: '80' },
        probeTmuxPane: () => {
          probed = true;
          return 128;
        },
      },
    );
    expect(explicit.terminal.width).toBe(100);
    expect(probed).toBe(false);

    // 2. Claude Code statusLine subprocess in tmux (`CLAUDE_CODE_CHILD_SESSION=1`):
    //    always prefers live tmux pane width over Claude's injected COLUMNS snapshot
    const stale80 = parseClaudePayload(
      { model: { display_name: 'Opus 5.5' } },
      { env: { ...claudeChildTmuxEnv, COLUMNS: '80' }, probeTmuxPane: () => 128 },
    );
    expect(stale80.terminal.width).toBe(123);

    const staleSplit40 = parseClaudePayload(
      { model: { display_name: 'Opus 5.5' } },
      { env: { ...claudeChildTmuxEnv, COLUMNS: '40' }, probeTmuxPane: () => 128 },
    );
    expect(staleSplit40.terminal.width).toBe(123);

    const staleZoomed255 = parseClaudePayload(
      { model: { display_name: 'Opus 5.5' } },
      { env: { ...claudeChildTmuxEnv, COLUMNS: '255' }, probeTmuxPane: () => 128 },
    );
    expect(staleZoomed255.terminal.width).toBe(123);

    const staleResized96 = parseClaudePayload(
      { model: { display_name: 'Opus 5.5' } },
      { env: { ...claudeChildTmuxEnv, COLUMNS: '96' }, probeTmuxPane: () => 140 },
    );
    expect(staleResized96.terminal.width).toBe(135);

    // Older Claude Code versions that only set CLAUDECODE=1 (without CLAUDE_CODE_CHILD_SESSION=1)
    const legacyClaudeSubprocess = parseClaudePayload(
      { model: { display_name: 'Opus 5.5' } },
      { env: { ...tmuxEnv, CLAUDECODE: '1', COLUMNS: '96' }, probeTmuxPane: () => 140 },
    );
    expect(legacyClaudeSubprocess.terminal.width).toBe(135);

    // skipTmuxProbe prevents redundant tmux probes when falling back to controlling/ancestor TTY
    let skipProbeCalls = 0;
    expect(
      probeLiveTerminalWidth({
        platform: 'darwin',
        skipTmuxProbe: true,
        probeTmuxPane: () => {
          skipProbeCalls += 1;
          return 128;
        },
        probeControllingTty: () => 118,
      }),
    ).toBe(118);
    expect(skipProbeCalls).toBe(0);

    // 3. In tmux without CLAUDE_CODE_CHILD_SESSION: guards stale 80, <=40 split default, and oversize > pane
    const nonChildStale80 = parseClaudePayload(
      { model: { display_name: 'Opus 5.5' } },
      { env: { ...tmuxEnv, COLUMNS: '80' }, probeTmuxPane: () => 128 },
    );
    expect(nonChildStale80.terminal.width).toBe(123);

    const nonChildStale39 = parseClaudePayload(
      { model: { display_name: 'Opus 5.5' } },
      { env: { ...tmuxEnv, COLUMNS: '39' }, probeTmuxPane: () => 126 },
    );
    expect(nonChildStale39.terminal.width).toBe(121);

    const nonChildOversize = parseClaudePayload(
      { model: { display_name: 'Opus 5.5' } },
      { env: { ...tmuxEnv, COLUMNS: '255' }, probeTmuxPane: () => 128 },
    );
    expect(nonChildOversize.terminal.width).toBe(123);

    // Explicit narrower non-stale COLUMNS inside tmux is respected (e.g. COLUMNS=108 in 128-col pane)
    const explicitColsInTmux = parseClaudePayload(
      { model: { display_name: 'Opus 5.5' } },
      { env: { ...tmuxEnv, COLUMNS: '108' }, probeTmuxPane: () => 128 },
    );
    expect(explicitColsInTmux.terminal.width).toBe(103);

    // 4. Missing or invalid COLUMNS inside tmux uses tmux pane width ahead of detectWidth / stderr.columns
    const missingColsInTmux = parseClaudePayload(
      { model: { display_name: 'Opus 5.5' } },
      { env: tmuxEnv, probeTmuxPane: () => 128, detectWidth: () => 80 },
    );
    expect(missingColsInTmux.terminal.width).toBe(123);

    const invalidColsInTmux = parseClaudePayload(
      { model: { display_name: 'Opus 5.5' } },
      { env: { ...tmuxEnv, COLUMNS: '0' }, probeTmuxPane: () => 128, detectWidth: () => 80 },
    );
    expect(invalidColsInTmux.terminal.width).toBe(123);

    // 5. Failed tmux probe falls back cleanly to COLUMNS (when valid) or detectWidth / 120 default
    const tmuxFailedWithCols = parseClaudePayload(
      { model: { display_name: 'Opus 5.5' } },
      { env: { ...claudeChildTmuxEnv, COLUMNS: '112' }, probeTmuxPane: () => undefined },
    );
    expect(tmuxFailedWithCols.terminal.width).toBe(107);

    const tmuxFailedNoCols = parseClaudePayload(
      { model: { display_name: 'Opus 5.5' } },
      { env: tmuxEnv, probeTmuxPane: () => undefined, detectWidth: () => 136 },
    );
    expect(tmuxFailedNoCols.terminal.width).toBe(131);

    // 6. Non-tmux custom env respects COLUMNS and deterministic 120 fallback without probing host TTY
    const nonTmuxCols = parseClaudePayload(
      { model: { display_name: 'Opus 5.5' } },
      { env: { COLUMNS: '108' } },
    );
    expect(nonTmuxCols.terminal.width).toBe(103);

    const nonTmuxEmpty = parseClaudePayload({ model: { display_name: 'Opus 5.5' } }, { env: {} });
    expect(nonTmuxEmpty.terminal.width).toBe(115);

    // 7. Narrow panes preserve safe 40-col floor
    const narrow = parseClaudePayload(
      { model: { display_name: 'Opus 5.5' } },
      { env: { ...claudeChildTmuxEnv, COLUMNS: '42' }, probeTmuxPane: () => 42 },
    );
    expect(narrow.terminal.width).toBe(40);

    // 8. Invalid probeTmuxPane return values (0, negative, NaN, >10000) are ignored cleanly
    for (const badWidth of [0, -10, Number.NaN, 15_000]) {
      const fallbackToCols = parseClaudePayload(
        { model: { display_name: 'Opus 5.5' } },
        { env: { ...claudeChildTmuxEnv, COLUMNS: '120' }, probeTmuxPane: () => badWidth },
      );
      expect(fallbackToCols.terminal.width).toBe(115);
    }
  });
});

describe('Startup telemetry cache enricher (src/enrichers/startup-cache.ts)', () => {
  const NOW = 1_796_200_000_000;

  function makeBaseStatus(
    overrides: Partial<NormalizedStatusContext> = {},
  ): NormalizedStatusContext {
    return {
      harness: { id: 'agy', displayName: 'AGY' },
      session: { id: 'sess-startup' },
      model: {
        id: 'gemini-4-neon',
        displayName: 'Gemini 4 Neon (XHigh)',
        reasoningEffort: 'xhigh',
      },
      workspace: { cwd: '/repo' },
      terminal: { width: 120, colorLevel: 3 },
      rawPayload: {},
      ...overrides,
    };
  }

  it('persists quotas & per-model maxTokens and hydrates Turn-0 startup frame so context-length renders 0/1.05M', async () => {
    const cacheDir = makeTempCacheDir();

    // Frame N from previous run: full live quotas + 1.05M context window
    const liveStatus = makeBaseStatus({
      contextWindow: {
        usedTokens: 42_000,
        maxTokens: 1_050_000,
        usedPercent: 4,
        remainingPercent: 96,
      },
      quotas: {
        fiveHour: {
          label: 'gemini-5h',
          usedPercent: 28,
          remainingPercent: 72,
          resetsAt: NOW + 2 * 3_600_000,
        },
        weekly: {
          label: 'gemini-weekly',
          usedPercent: 19,
          remainingPercent: 81,
          resetsAt: NOW + 4 * 86_400_000,
        },
      },
    });

    const persisted = await enrichStartupCache(liveStatus, { cacheDir, now: NOW });
    expect(persisted).toEqual(liveStatus);

    // Next session Turn-0 Frame 1: quotas missing, contextWindow missing maxTokens (usedTokens: 0)
    const turn0Status = makeBaseStatus({
      contextWindow: { usedTokens: 0 },
      quotas: undefined,
    });

    const hydrated = await enrichStartupCache(turn0Status, { cacheDir, now: NOW + 5_000 });
    expect(hydrated.quotas?.fiveHour?.label).toBe('gemini-5h');
    expect(hydrated.quotas?.fiveHour?.usedPercent).toBe(28);
    expect(hydrated.quotas?.weekly?.label).toBe('gemini-weekly');
    expect(hydrated.quotas?.weekly?.usedPercent).toBe(19);
    expect(hydrated.contextWindow?.maxTokens).toBe(1_050_000);
    expect(hydrated.contextWindow?.usedPercent).toBe(0);

    // Verify context-length widget immediately displays "0/1.05M" on Frame 1
    const config = resolveConfigForHarness(createDefaultConfig(), 'agy');
    const widgetCtx: WidgetContext = {
      status: hydrated,
      config,
      theme: getTheme(config.theme),
      icons: getIconSet(config.iconStyle),
      now: NOW + 5_000,
    };
    const seg = await contextLengthWidget.render({ id: 'cl1', type: 'context-length' }, widgetCtx);
    expect(seg?.text).toBe('0/1.05M');

    // Also hydrates when contextWindow is completely undefined on Frame 1
    const noCwStatus = makeBaseStatus({ contextWindow: undefined, quotas: undefined });
    const hydratedNoCw = await enrichStartupCache(noCwStatus, { cacheDir, now: NOW + 6_000 });
    expect(hydratedNoCw.contextWindow?.maxTokens).toBe(1_050_000);
    const seg2 = await contextLengthWidget.render(
      { id: 'cl2', type: 'context-length' },
      { ...widgetCtx, status: hydratedNoCw },
    );
    expect(seg2?.text).toBe('0/1.05M');
  });

  it('filters expired resetsAt buckets while hydrating unexpired ones, and never overwrites fresh live values', async () => {
    const cacheDir = makeTempCacheDir();

    await enrichStartupCache(
      makeBaseStatus({
        harness: { id: 'claude', displayName: 'Claude' },
        model: { id: 'claude-opus-5-5', displayName: 'Claude Opus 5.5' },
        contextWindow: { usedTokens: 50_000, maxTokens: 200_000 },
        quotas: {
          fiveHour: {
            label: '5h',
            usedPercent: 40,
            resetsAt: NOW + 30_000, // expires in 30s
          },
          weekly: {
            label: '7d',
            usedPercent: 25,
            resetsAt: NOW + 3 * 86_400_000, // still valid in 60s
          },
        },
      }),
      { cacheDir, now: NOW },
    );

    // 60 seconds later: fiveHour has expired (resetsAt <= now), weekly is still valid!
    const afterExpiry = await enrichStartupCache(
      makeBaseStatus({
        harness: { id: 'claude', displayName: 'Claude' },
        model: { id: 'claude-opus-5-5', displayName: 'Claude Opus 5.5' },
        contextWindow: undefined,
        quotas: undefined,
      }),
      { cacheDir, now: NOW + 60_000 },
    );
    expect(afterExpiry.quotas?.fiveHour).toBeUndefined();
    expect(afterExpiry.quotas?.weekly?.usedPercent).toBe(25);
    expect(afterExpiry.contextWindow?.maxTokens).toBe(200_000);

    // Fresh live data MUST NOT be overwritten by cached values
    const freshLive = await enrichStartupCache(
      makeBaseStatus({
        harness: { id: 'claude', displayName: 'Claude' },
        model: { id: 'claude-opus-5-5', displayName: 'Claude Opus 5.5' },
        contextWindow: { usedTokens: 10_000, maxTokens: 1_000_000, usedPercent: 1 },
        quotas: {
          weekly: { label: '7d', usedPercent: 99, resetsAt: NOW + 5 * 86_400_000 },
        },
      }),
      { cacheDir, now: NOW + 65_000 },
    );
    expect(freshLive.contextWindow?.maxTokens).toBe(1_000_000);
    expect(freshLive.quotas?.weekly?.usedPercent).toBe(99);
  });

  it('parses numeric-string resetsAt timestamps (epoch seconds and ms) and rejects expired ones', async () => {
    const cacheDir = makeTempCacheDir();
    const expiredSecStr = String(Math.floor((NOW + 30_000) / 1_000));
    const validMsStr = String(NOW + 3 * 86_400_000);

    await enrichStartupCache(
      makeBaseStatus({
        harness: { id: 'claude', displayName: 'Claude' },
        model: { id: 'claude-sonnet-4-6', displayName: 'Sonnet 4.6' },
        quotas: {
          fiveHour: {
            label: '5h',
            usedPercent: 35,
            resetsAt: expiredSecStr,
          },
          weekly: {
            label: '7d',
            usedPercent: 18,
            resetsAt: validMsStr,
          },
        },
      }),
      { cacheDir, now: NOW },
    );

    const turn0 = makeBaseStatus({
      harness: { id: 'claude', displayName: 'Claude' },
      model: { id: 'claude-sonnet-4-6', displayName: 'Sonnet 4.6' },
      quotas: undefined,
    });

    // Before expiry (+10s): both numeric-string buckets are valid
    expect(peekStartupCacheQuotas(turn0, { cacheDir, now: NOW + 10_000 })).toEqual({
      hasFiveHour: true,
      hasWeekly: true,
    });

    // After fiveHour numeric-string expiry (+60s): fiveHour rejected, weekly hydrated
    expect(peekStartupCacheQuotas(turn0, { cacheDir, now: NOW + 60_000 })).toEqual({
      hasFiveHour: false,
      hasWeekly: true,
    });
    const hydrated = await enrichStartupCache(turn0, { cacheDir, now: NOW + 60_000 });
    expect(hydrated.quotas?.fiveHour).toBeUndefined();
    expect(hydrated.quotas?.weekly?.usedPercent).toBe(18);
  });

  it('caps maxTokensByModel at 10 entries, skips grok/generic harnesses, and respects TTL', async () => {
    const cacheDir = makeTempCacheDir();

    // Write 12 distinct models -> oldest 2 (m0, m1) should be evicted
    for (let i = 0; i < 12; i += 1) {
      await enrichStartupCache(
        makeBaseStatus({
          model: { id: `model-${i}`, displayName: `Model ${i}` },
          contextWindow: { maxTokens: 100_000 + i * 1_000 },
        }),
        { cacheDir, now: NOW + i * 100 },
      );
    }

    const evicted = await enrichStartupCache(
      makeBaseStatus({
        model: { id: 'model-0', displayName: 'Model 0' },
        contextWindow: undefined,
      }),
      { cacheDir, now: NOW + 5_000 },
    );
    expect(evicted.contextWindow?.maxTokens).toBeUndefined();

    const kept = await enrichStartupCache(
      makeBaseStatus({
        model: { id: 'model-11', displayName: 'Model 11' },
        contextWindow: undefined,
      }),
      { cacheDir, now: NOW + 5_000 },
    );
    expect(kept.contextWindow?.maxTokens).toBe(111_000);

    // Expired TTL (> 15 min) does not hydrate
    const expiredTtl = await enrichStartupCache(
      makeBaseStatus({
        model: { id: 'model-11', displayName: 'Model 11' },
        contextWindow: undefined,
      }),
      { cacheDir, now: NOW + 20 * 60_000 },
    );
    expect(expiredTtl.contextWindow?.maxTokens).toBeUndefined();

    // Grok and generic harnesses are skipped cleanly
    const grokStatus = makeBaseStatus({
      harness: { id: 'grok', displayName: 'Grok' },
      contextWindow: { maxTokens: 256_000 },
    });
    expect(await enrichStartupCache(grokStatus, { cacheDir, now: NOW })).toBe(grokStatus);

    const genericStatus = makeBaseStatus({
      harness: { id: 'generic', displayName: 'Generic' },
      contextWindow: { maxTokens: 128_000 },
    });
    expect(await enrichStartupCache(genericStatus, { cacheDir, now: NOW })).toBe(genericStatus);
  });

  it('isolates AGY startup quotas by model family & account email and skips redundant disk rewrites', async () => {
    const cacheDir = makeTempCacheDir();

    // Persist Gemini quotas on AGY
    await enrichStartupCache(
      makeBaseStatus({
        harness: { id: 'agy', displayName: 'AGY', accountEmail: 'alice@example.com' },
        model: { id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' },
        contextWindow: { maxTokens: 1_000_000 },
        quotas: {
          fiveHour: { label: 'gemini-5h', usedPercent: 30, resetsAt: NOW + 3_600_000 },
        },
      }),
      { cacheDir, now: NOW },
    );

    // Switching to Claude model family on AGY Turn-0 must NOT hydrate Gemini quotas
    const claudeTurn0 = await enrichStartupCache(
      makeBaseStatus({
        harness: { id: 'agy', displayName: 'AGY', accountEmail: 'alice@example.com' },
        model: { id: 'claude-opus-5-5', displayName: 'Claude Opus 5.5' },
        quotas: undefined,
      }),
      { cacheDir, now: NOW + 2_000 },
    );
    expect(claudeTurn0.quotas?.fiveHour).toBeUndefined();

    // Switching account email on same model family must NOT hydrate Alice's quotas for Bob
    const bobTurn0 = await enrichStartupCache(
      makeBaseStatus({
        harness: { id: 'agy', displayName: 'AGY', accountEmail: 'bob@example.com' },
        model: { id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' },
        quotas: undefined,
      }),
      { cacheDir, now: NOW + 3_000 },
    );
    expect(bobTurn0.quotas?.fiveHour).toBeUndefined();

    // Same model family + same account hydrates cleanly
    const aliceTurn0 = await enrichStartupCache(
      makeBaseStatus({
        harness: { id: 'agy', displayName: 'AGY', accountEmail: 'alice@example.com' },
        model: { id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' },
        quotas: undefined,
      }),
      { cacheDir, now: NOW + 4_000 },
    );
    expect(aliceTurn0.quotas?.fiveHour?.label).toBe('gemini-5h');

    // Consecutive identical live frame within heartbeat interval (< 60s) skips redundant disk rewrite
    const cacheFiles = fs.readdirSync(cacheDir).filter((f) => f.endsWith('.json'));
    expect(cacheFiles).toHaveLength(1);
    const cacheFilePath = path.join(cacheDir, cacheFiles[0]!);
    const beforeContent = fs.readFileSync(cacheFilePath, 'utf8');

    await enrichStartupCache(
      makeBaseStatus({
        harness: { id: 'agy', displayName: 'AGY', accountEmail: 'alice@example.com' },
        model: { id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' },
        contextWindow: { maxTokens: 1_000_000 },
        quotas: {
          fiveHour: { label: 'gemini-5h', usedPercent: 30, resetsAt: NOW + 3_600_000 },
        },
      }),
      { cacheDir, now: NOW + 5_000 },
    );
    const afterContent = fs.readFileSync(cacheFilePath, 'utf8');
    // createdAt timestamp inside JSON envelope stayed unchanged because rewrite was skipped!
    expect(afterContent).toBe(beforeContent);
  });

  it('peekStartupCacheQuotas checks unexpired scoped startup quotas read-only without mutating cache', async () => {
    const cacheDir = makeTempCacheDir();
    const claudeStatus = makeBaseStatus({
      harness: { id: 'claude', displayName: 'Claude' },
      model: { id: 'claude-opus-5-5', displayName: 'Opus 5.5' },
      quotas: undefined,
    });

    // Cold cache -> both false
    expect(peekStartupCacheQuotas(claudeStatus, { cacheDir, now: NOW })).toEqual({
      hasFiveHour: false,
      hasWeekly: false,
    });

    // Seed cache with fiveHour expiring in 30s and weekly expiring in 3d
    await enrichStartupCache(
      {
        ...claudeStatus,
        quotas: {
          fiveHour: { label: '5h', usedPercent: 5, resetsAt: NOW + 30_000 },
          weekly: { label: '7d', usedPercent: 12, resetsAt: NOW + 3 * 86_400_000 },
        },
      },
      { cacheDir, now: NOW },
    );

    // Within 30s -> both true
    expect(peekStartupCacheQuotas(claudeStatus, { cacheDir, now: NOW + 10_000 })).toEqual({
      hasFiveHour: true,
      hasWeekly: true,
    });

    // After fiveHour resetsAt -> only weekly true
    expect(peekStartupCacheQuotas(claudeStatus, { cacheDir, now: NOW + 60_000 })).toEqual({
      hasFiveHour: false,
      hasWeekly: true,
    });

    // Past 15m TTL -> both false
    expect(peekStartupCacheQuotas(claudeStatus, { cacheDir, now: NOW + 20 * 60_000 })).toEqual({
      hasFiveHour: false,
      hasWeekly: false,
    });

    // Ineligible harness -> always false
    expect(
      peekStartupCacheQuotas(makeBaseStatus({ harness: { id: 'grok', displayName: 'Grok' } }), {
        cacheDir,
        now: NOW,
      }),
    ).toEqual({ hasFiveHour: false, hasWeekly: false });
  });

  it('expires stale startup quotas per bucket/scope even when Turn-0 maxTokens heartbeats or other accounts rewrite the cache file', async () => {
    const cacheDir = makeTempCacheDir();
    const aliceStatus = makeBaseStatus({
      harness: { id: 'claude', displayName: 'Claude', accountEmail: 'alice@example.com' },
      model: { id: 'claude-opus-5-5', displayName: 'Opus 5.5' },
      quotas: undefined,
    });
    const bobStatus = makeBaseStatus({
      harness: { id: 'claude', displayName: 'Claude', accountEmail: 'bob@example.com' },
      model: { id: 'claude-opus-5-5', displayName: 'Opus 5.5' },
      quotas: undefined,
    });

    // t = 0: Alice observes live quotas + maxTokens
    await enrichStartupCache(
      {
        ...aliceStatus,
        contextWindow: { maxTokens: 200_000 },
        quotas: {
          fiveHour: { label: '5h', usedPercent: 14, resetsAt: NOW + 4 * 3_600_000 },
          weekly: { label: '7d', usedPercent: 27, resetsAt: NOW + 5 * 86_400_000 },
        },
      },
      { cacheDir, now: NOW },
    );

    // t = 10m: Alice renders Turn-0 (no live quotas, only maxTokens -> hits 60s heartbeat rewrite)
    // AND Bob observes his own live quotas in the same startup-claude.json file
    const alice10m = await enrichStartupCache(
      {
        ...aliceStatus,
        contextWindow: { maxTokens: 200_000 },
        quotas: undefined,
      },
      { cacheDir, now: NOW + 10 * 60_000 },
    );
    expect(alice10m.quotas?.fiveHour?.usedPercent).toBe(14);

    await enrichStartupCache(
      {
        ...bobStatus,
        contextWindow: { maxTokens: 200_000 },
        quotas: {
          fiveHour: { label: '5h', usedPercent: 55, resetsAt: NOW + 4 * 3_600_000 },
        },
      },
      { cacheDir, now: NOW + 10 * 60_000 },
    );

    // t = 20m (> 15m since Alice's live observation, only 10m since Bob's):
    // Alice's stale quotas MUST be expired (neither Turn-0 maxTokens nor Bob extended her TTL),
    // while Bob's quotas remain fresh and Alice's model maxTokens still hydrates!
    expect(peekStartupCacheQuotas(aliceStatus, { cacheDir, now: NOW + 20 * 60_000 })).toEqual({
      hasFiveHour: false,
      hasWeekly: false,
    });
    expect(peekStartupCacheQuotas(bobStatus, { cacheDir, now: NOW + 20 * 60_000 })).toEqual({
      hasFiveHour: true,
      hasWeekly: false,
    });

    const alice20m = await enrichStartupCache(
      {
        ...aliceStatus,
        contextWindow: undefined,
        quotas: undefined,
      },
      { cacheDir, now: NOW + 20 * 60_000 },
    );
    expect(alice20m.quotas?.fiveHour).toBeUndefined();
    expect(alice20m.quotas?.weekly).toBeUndefined();
    expect(alice20m.contextWindow?.maxTokens).toBe(200_000);
  });

  it('derives missing usedTokens from percentages, clears stale 0% when usedTokens > 0, and preserves usableThreshold on maxTokens hydration', async () => {
    const cacheDir = makeTempCacheDir();

    // Seed 200k maxTokens for model
    await enrichStartupCache(
      makeBaseStatus({
        harness: { id: 'claude', displayName: 'Claude' },
        model: { id: 'claude-sonnet-4-6', displayName: 'Sonnet 4.6' },
        contextWindow: { maxTokens: 200_000 },
      }),
      { cacheDir, now: NOW },
    );

    // 1. Hydrating maxTokens when only usedPercent is present derives usedTokens
    const pctOnly = await enrichStartupCache(
      makeBaseStatus({
        harness: { id: 'claude', displayName: 'Claude' },
        model: { id: 'claude-sonnet-4-6', displayName: 'Sonnet 4.6' },
        contextWindow: { usedPercent: 35 },
      }),
      { cacheDir, now: NOW + 5_000 },
    );
    expect(pctOnly.contextWindow?.maxTokens).toBe(200_000);
    expect(pctOnly.contextWindow?.usedTokens).toBe(70_000);
    expect(pctOnly.contextWindow?.remainingPercent).toBe(65);

    // 2. Hydrating maxTokens clears stale Turn-0 `usedPercent: 0` when `usedTokens > 0`
    const staleZero = await enrichStartupCache(
      makeBaseStatus({
        harness: { id: 'claude', displayName: 'Claude' },
        model: { id: 'claude-sonnet-4-6', displayName: 'Sonnet 4.6' },
        contextWindow: { usedTokens: 80_000, usedPercent: 0, remainingPercent: 100 },
      }),
      { cacheDir, now: NOW + 6_000 },
    );
    expect(staleZero.contextWindow?.maxTokens).toBe(200_000);
    expect(staleZero.contextWindow?.usedPercent).toBe(40);
    expect(staleZero.contextWindow?.remainingPercent).toBe(60);
    expect(staleZero.contextWindow?.usablePercent).toBe(50);

    // 3. Hydrating maxTokens preserves explicit usableThreshold metadata (e.g. 90% from adapter)
    const { deriveContextWindow, getContextWindowMeta } = await import('../src/adapters/shared.js');
    const cwWithMeta = deriveContextWindow({ usedTokens: 90_000, usableThreshold: 90 });
    const withCustomThreshold = await enrichStartupCache(
      makeBaseStatus({
        harness: { id: 'claude', displayName: 'Claude' },
        model: { id: 'claude-sonnet-4-6', displayName: 'Sonnet 4.6' },
        contextWindow: cwWithMeta,
      }),
      { cacheDir, now: NOW + 7_000 },
    );
    expect(withCustomThreshold.contextWindow?.usedPercent).toBe(45);
    expect(withCustomThreshold.contextWindow?.usablePercent).toBe(50);
    expect(getContextWindowMeta(withCustomThreshold.contextWindow)?.usableThreshold).toBe(90);

    // 4. Hydrating maxTokens on Codex resolves deferred `autoCompactTokenLimit` into usableThreshold
    await enrichStartupCache(
      makeBaseStatus({
        harness: { id: 'codex', displayName: 'Codex' },
        model: { id: 'gpt-5.4', displayName: 'GPT-5.4' },
        contextWindow: { maxTokens: 200_000 },
      }),
      { cacheDir, now: NOW + 8_000 },
    );
    const deferredCodexCw = deriveContextWindow({
      usedTokens: 90_000,
      usedPercent: 45,
      autoCompactTokenLimit: 180_000,
    });
    // Before maxTokens hydration, usablePercent fell back to 80% (45 / 80 * 100 = 56.3)
    expect(deferredCodexCw?.usablePercent).toBe(56.3);
    const hydratedDeferredCodex = await enrichStartupCache(
      makeBaseStatus({
        harness: { id: 'codex', displayName: 'Codex' },
        model: { id: 'gpt-5.4', displayName: 'GPT-5.4' },
        contextWindow: deferredCodexCw,
      }),
      { cacheDir, now: NOW + 9_000 },
    );
    expect(hydratedDeferredCodex.contextWindow?.maxTokens).toBe(200_000);
    expect(hydratedDeferredCodex.contextWindow?.usedPercent).toBe(45);
    // After maxTokens hydration: 180k / 200k = 90% threshold -> 45 / 90 * 100 = 50% (NOT stale 56.3%)
    expect(hydratedDeferredCodex.contextWindow?.usablePercent).toBe(50);
    expect(getContextWindowMeta(hydratedDeferredCodex.contextWindow)?.usableThreshold).toBe(90);
  });

  it('evicts stale cached fiveHour when a live weekly-only payload arrives instead of resurrecting it', async () => {
    const cacheDir = makeTempCacheDir();

    // 1. Previous session (e.g. Plus/Pro plan) cached both 5h and 7d quotas
    await enrichStartupCache(
      makeBaseStatus({
        harness: { id: 'codex', displayName: 'Codex' },
        model: { id: 'gpt-5.4', displayName: 'GPT-5.4' },
        quotas: {
          fiveHour: { label: '5h', usedPercent: 48, resetsAt: NOW + 3 * 3_600_000 },
          weekly: { label: '7d', usedPercent: 31, resetsAt: NOW + 5 * 86_400_000 },
        },
      }),
      { cacheDir, now: NOW },
    );

    // 2. Live weekly-only payload (e.g. ChatGPT Pro / Business Premium without 5h limit) arrives
    const weeklyOnlyLive = await enrichStartupCache(
      makeBaseStatus({
        harness: { id: 'codex', displayName: 'Codex' },
        model: { id: 'gpt-5.4', displayName: 'GPT-5.4' },
        quotas: {
          weekly: { label: '7d', usedPercent: 18, resetsAt: NOW + 6 * 86_400_000 },
        },
      }),
      { cacheDir, now: NOW + 10_000 },
    );
    expect(weeklyOnlyLive.quotas?.fiveHour).toBeUndefined();
    expect(weeklyOnlyLive.quotas?.weekly?.usedPercent).toBe(18);

    // 3. Subsequent Turn-0 hydration must only restore weekly (stale fiveHour was evicted)
    const nextTurn0 = await enrichStartupCache(
      makeBaseStatus({
        harness: { id: 'codex', displayName: 'Codex' },
        model: { id: 'gpt-5.4', displayName: 'GPT-5.4' },
        quotas: undefined,
      }),
      { cacheDir, now: NOW + 20_000 },
    );
    expect(nextTurn0.quotas?.fiveHour).toBeUndefined();
    expect(nextTurn0.quotas?.weekly?.usedPercent).toBe(18);
  });

  it('preserves fiveHour across stale/idle Claude sibling omissions, lower active readings, and Turn-0 without weakening explicit eviction', async () => {
    const cacheDir = makeTempCacheDir();
    const fiveHourResetSec = Math.floor((NOW + 4 * 3_600_000) / 1_000);
    const weeklyResetSec = Math.floor((NOW + 4 * 86_400_000) / 1_000);

    const makeClaudeStatus = (
      sessionId: string | undefined,
      rateLimits: Record<string, unknown> | undefined,
    ) =>
      parseClaudePayload(
        {
          ...(sessionId !== undefined ? { session_id: sessionId } : {}),
          cwd: '/repo',
          model: { id: 'claude-opus-5-6', display_name: 'Claude Opus 5.6' },
          ...(rateLimits !== undefined ? { rate_limits: rateLimits } : {}),
        },
        { env: {}, now: NOW },
      );

    const readCacheRaw = () => {
      const file = fs.readdirSync(cacheDir).find((f) => f.endsWith('.json'))!;
      return fs.readFileSync(path.join(cacheDir, file), 'utf8');
    };

    // 1. Active session B reports live 5h 5% and 7d 46%
    const activeB = await enrichStartupCache(
      makeClaudeStatus('session-b', {
        five_hour: { used_percentage: 5, resets_at: fiveHourResetSec },
        seven_day: { used_percentage: 46, resets_at: weeklyResetSec },
      }),
      { cacheDir, now: NOW },
    );
    expect(activeB.quotas?.fiveHour?.usedPercent).toBe(5);
    expect(activeB.quotas?.weekly?.usedPercent).toBe(46);

    // 2. Idle session C omits five_hour and reports stale lower 7d 36% in the same weekly window
    const idleC = await enrichStartupCache(
      makeClaudeStatus('session-c', {
        seven_day: { used_percentage: 36, resets_at: weeklyResetSec },
      }),
      { cacheDir, now: NOW + 2_000 },
    );
    expect(idleC.quotas?.fiveHour?.usedPercent).toBe(5);
    expect(idleC.quotas?.weekly?.usedPercent).toBe(46);
    const afterIdleC = JSON.parse(readCacheRaw()).value.quotas;
    expect(afterIdleC.fiveHour?.usedPercent).toBe(5);
    expect(afterIdleC.fiveHourUpdatedAt).toBe(NOW);
    expect(afterIdleC.fiveHourPendingOmission).toBeUndefined();
    expect(afterIdleC.weeklyPendingDrop?.usedPercent).toBe(36);

    // 3. Stale active session A reports lower 5h 3% and 7d 46% -> guarded against regression
    const staleA = await enrichStartupCache(
      makeClaudeStatus('session-a', {
        five_hour: { used_percentage: 3, resets_at: fiveHourResetSec },
        seven_day: { used_percentage: 46, resets_at: weeklyResetSec },
      }),
      { cacheDir, now: NOW + 4_000 },
    );
    expect(staleA.quotas?.fiveHour?.usedPercent).toBe(5);
    expect(staleA.quotas?.weekly?.usedPercent).toBe(46);
    expect(JSON.parse(readCacheRaw()).value.quotas.fiveHourPendingDrop?.usedPercent).toBe(3);

    // 4. Subsequent idle session C tick must NOT wipe fiveHour OR its pending drop
    const idleCAgain = await enrichStartupCache(
      makeClaudeStatus('session-c', {
        seven_day: { used_percentage: 36, resets_at: weeklyResetSec },
      }),
      { cacheDir, now: NOW + 6_000 },
    );
    expect(idleCAgain.quotas?.fiveHour?.usedPercent).toBe(5);
    expect(idleCAgain.quotas?.weekly?.usedPercent).toBe(46);
    expect(JSON.parse(readCacheRaw()).value.quotas.fiveHourPendingDrop?.usedPercent).toBe(3);

    // 5. Turn-0 session with no rate_limits hydrates both 5h 5% and 7d 46%
    const turn0 = await enrichStartupCache(makeClaudeStatus('session-turn0', undefined), {
      cacheDir,
      now: NOW + 8_000,
    });
    expect(turn0.quotas?.fiveHour?.usedPercent).toBe(5);
    expect(turn0.quotas?.weekly?.usedPercent).toBe(46);

    // 6. Idle session with equal 7d 46% (same window) preserves 5h without extending TTL or
    //    rewriting disk on repeated ticks, clears pending omission on live 5h, and evicts after 2m dwell
    const eqOmit1 = await enrichStartupCache(
      makeClaudeStatus('session-d', {
        seven_day: { used_percentage: 46, resets_at: weeklyResetSec },
      }),
      { cacheDir, now: NOW + 10_000 },
    );
    expect(eqOmit1.quotas?.fiveHour?.usedPercent).toBe(5);
    const afterEqOmit1Raw = readCacheRaw();
    const afterEqOmit1Parsed = JSON.parse(afterEqOmit1Raw).value.quotas;
    expect(afterEqOmit1Parsed.fiveHourUpdatedAt).toBe(NOW);
    expect(afterEqOmit1Parsed.fiveHourPendingOmission).toBeDefined();

    const eqOmit2 = await enrichStartupCache(
      makeClaudeStatus('session-d', {
        seven_day: { used_percentage: 46, resets_at: weeklyResetSec },
      }),
      { cacheDir, now: NOW + 15_000 },
    );
    expect(eqOmit2.quotas?.fiveHour?.usedPercent).toBe(5);
    expect(readCacheRaw()).toBe(afterEqOmit1Raw);

    // Live 5h clears pending omission and refreshes fiveHourUpdatedAt
    await enrichStartupCache(
      makeClaudeStatus('session-b', {
        five_hour: { used_percentage: 6, resets_at: fiveHourResetSec },
        seven_day: { used_percentage: 46, resets_at: weeklyResetSec },
      }),
      { cacheDir, now: NOW + 20_000 },
    );
    const afterLiveResume = JSON.parse(readCacheRaw()).value.quotas;
    expect(afterLiveResume.fiveHour?.usedPercent).toBe(6);
    expect(afterLiveResume.fiveHourUpdatedAt).toBe(NOW + 20_000);
    expect(afterLiveResume.fiveHourPendingOmission).toBeUndefined();

    // Sustained equal-sibling omission past LOWER_DROP_CONFIRM_MS (2m) evicts fiveHour
    await enrichStartupCache(
      makeClaudeStatus('session-d', {
        seven_day: { used_percentage: 46, resets_at: weeklyResetSec },
      }),
      { cacheDir, now: NOW + 30_000 },
    );
    const beforeConfirm = await enrichStartupCache(
      makeClaudeStatus('session-d', {
        seven_day: { used_percentage: 46, resets_at: weeklyResetSec },
      }),
      { cacheDir, now: NOW + 149_999 },
    );
    expect(beforeConfirm.quotas?.fiveHour?.usedPercent).toBe(6);
    const afterConfirm = await enrichStartupCache(
      makeClaudeStatus('session-d', {
        seven_day: { used_percentage: 46, resets_at: weeklyResetSec },
      }),
      { cacheDir, now: NOW + 150_000 },
    );
    expect(afterConfirm.quotas?.fiveHour).toBeUndefined();
    expect(JSON.parse(readCacheRaw()).value.quotas.fiveHour).toBeUndefined();

    // 7. Immediate eviction cases remain intact:
    //    (a) Guard window expiry (3m)
    await enrichStartupCache(
      makeClaudeStatus('session-b', {
        five_hour: { used_percentage: 12, resets_at: fiveHourResetSec },
        seven_day: { used_percentage: 46, resets_at: weeklyResetSec },
      }),
      { cacheDir, now: NOW + 200_000 },
    );
    const afterGuardExpiry = await enrichStartupCache(
      makeClaudeStatus('session-d', {
        seven_day: { used_percentage: 46, resets_at: weeklyResetSec },
      }),
      { cacheDir, now: NOW + 200_000 + 3 * 60_000 },
    );
    expect(afterGuardExpiry.quotas?.fiveHour).toBeUndefined();

    //    (b) Strictly higher sibling weekly usage (46% -> 47%) with omitted five_hour
    await enrichStartupCache(
      makeClaudeStatus('session-b', {
        five_hour: { used_percentage: 14, resets_at: fiveHourResetSec },
        seven_day: { used_percentage: 46, resets_at: weeklyResetSec },
      }),
      { cacheDir, now: NOW + 400_000 },
    );
    const higherWeeklyOmit = await enrichStartupCache(
      makeClaudeStatus('session-d', {
        seven_day: { used_percentage: 47, resets_at: weeklyResetSec },
      }),
      { cacheDir, now: NOW + 405_000 },
    );
    expect(higherWeeklyOmit.quotas?.fiveHour).toBeUndefined();
    expect(higherWeeklyOmit.quotas?.weekly?.usedPercent).toBe(47);

    //    (c) Explicitly disabled five_hour (disabled: true / enabled: false) even with identical weekly
    for (const disabledFlag of [{ disabled: true }, { enabled: false }]) {
      await enrichStartupCache(
        makeClaudeStatus('session-b', {
          five_hour: { used_percentage: 16, resets_at: fiveHourResetSec },
          seven_day: { used_percentage: 47, resets_at: weeklyResetSec },
        }),
        { cacheDir, now: NOW + 500_000 },
      );
      const disabledResult = await enrichStartupCache(
        makeClaudeStatus('session-d', {
          five_hour: { ...disabledFlag, used_percentage: 0, resets_at: fiveHourResetSec },
          seven_day: { used_percentage: 47, resets_at: weeklyResetSec },
        }),
        { cacheDir, now: NOW + 505_000 },
      );
      expect(disabledResult.quotas?.fiveHour).toBeUndefined();
      expect(JSON.parse(readCacheRaw()).value.quotas.fiveHour).toBeUndefined();
    }

    // 8. Expired live fiveHour (resetsAt <= now) never overwrites unexpired cached fiveHour
    const expiredFiveHourSec = Math.floor((NOW + 590_000) / 1_000);
    const unexpiredFiveHourSec = Math.floor((NOW + 4 * 3_600_000) / 1_000);
    await enrichStartupCache(
      makeClaudeStatus('session-b', {
        five_hour: { used_percentage: 18, resets_at: unexpiredFiveHourSec },
        seven_day: { used_percentage: 47, resets_at: weeklyResetSec },
      }),
      { cacheDir, now: NOW + 600_000 },
    );
    const expiredLive = await enrichStartupCache(
      makeClaudeStatus('session-old', {
        five_hour: { used_percentage: 99, resets_at: expiredFiveHourSec },
        seven_day: { used_percentage: 47, resets_at: weeklyResetSec },
      }),
      { cacheDir, now: NOW + 605_000 },
    );
    expect(expiredLive.quotas?.fiveHour?.usedPercent).toBe(18);
    expect(expiredLive.quotas?.fiveHour?.resetsAt).toBe(unexpiredFiveHourSec * 1_000);
  });

  it('evicts cached Codex fiveHour immediately when winning entry explicitly disables primary/secondary 5h window', async () => {
    const cacheDir = makeTempCacheDir();
    const fiveHourResetSec = Math.floor((NOW + 4 * 3_600_000) / 1_000);
    const weeklyResetSec = Math.floor((NOW + 4 * 86_400_000) / 1_000);

    const { codexAdapter } = await import('../src/adapters/codex.js');
    const makeCodexStatus = (primaryLimit: Record<string, unknown>) =>
      codexAdapter.parse({
        app: { cli_version: '0.173.0' },
        account: {
          rate_limits: [
            {
              limit_id: 'codex',
              limit_name: 'Codex',
              primary_limit: primaryLimit,
              secondary_limit: {
                used_percent: 30,
                window_minutes: 10080,
                resets_at: weeklyResetSec,
              },
            },
          ],
        },
        thread: { id: 't-codex-disable', model: { id: 'gpt-5.4' }, workspace: { cwd: '/repo' } },
      });

    await enrichStartupCache(
      makeCodexStatus({ used_percent: 22, window_minutes: 300, resets_at: fiveHourResetSec }),
      { cacheDir, now: NOW },
    );

    const disabledRes = await enrichStartupCache(
      makeCodexStatus({
        disabled: true,
        used_percent: 0,
        window_minutes: 300,
        resets_at: fiveHourResetSec,
      }),
      { cacheDir, now: NOW + 5_000 },
    );
    expect(disabledRes.quotas?.fiveHour).toBeUndefined();
    expect(disabledRes.quotas?.weekly?.usedPercent).toBe(30);
  });

  it('evicts cached AGY fiveHour immediately only when active model family explicitly disables its 5h window', async () => {
    const cacheDir = makeTempCacheDir();
    const fiveHourResetIso = new Date(NOW + 4 * 3_600_000).toISOString();
    const weeklyResetIso = new Date(NOW + 4 * 86_400_000).toISOString();

    const makeAgyStatus = (quota: Record<string, unknown>) =>
      parseAgyPayload(
        {
          cwd: '/repo',
          model: { id: 'gemini-4-neon', display_name: 'Gemini 4 Neon' },
          quota,
        },
        { now: NOW },
      );

    // 1. Cross-family disabled bucket (claude-5h) must NOT trigger immediate eviction of gemini-5h
    await enrichStartupCache(
      makeAgyStatus({
        'gemini-5h': { remaining_fraction: 0.7, reset_time: fiveHourResetIso },
        'gemini-weekly': { remaining_fraction: 0.8, reset_time: weeklyResetIso },
      }),
      { cacheDir, now: NOW },
    );

    const crossFamilyDisabled = await enrichStartupCache(
      makeAgyStatus({
        'claude-5h': { disabled: true, remaining_fraction: 1, reset_time: fiveHourResetIso },
        'gemini-weekly': { remaining_fraction: 0.8, reset_time: weeklyResetIso },
      }),
      { cacheDir, now: NOW + 5_000 },
    );
    expect(crossFamilyDisabled.quotas?.fiveHour?.label).toBe('gemini-5h');
    expect(crossFamilyDisabled.quotas?.fiveHour?.usedPercent).toBe(30);
    expect(crossFamilyDisabled.quotas?.weekly?.usedPercent).toBe(20);

    // 2. Active-family disabled: true and enabled: false both evict cached gemini-5h immediately
    for (const disabledFlag of [{ disabled: true }, { enabled: false }]) {
      await enrichStartupCache(
        makeAgyStatus({
          'gemini-5h': { remaining_fraction: 0.65, reset_time: fiveHourResetIso },
          'gemini-weekly': { remaining_fraction: 0.8, reset_time: weeklyResetIso },
        }),
        { cacheDir, now: NOW + 10_000 },
      );
      const disabledRes = await enrichStartupCache(
        makeAgyStatus({
          'gemini-5h': { ...disabledFlag, remaining_fraction: 1, reset_time: fiveHourResetIso },
          'gemini-weekly': { remaining_fraction: 0.8, reset_time: weeklyResetIso },
        }),
        { cacheDir, now: NOW + 15_000 },
      );
      expect(disabledRes.quotas?.fiveHour).toBeUndefined();
      expect(disabledRes.quotas?.weekly?.usedPercent).toBe(20);
    }
  });
});
