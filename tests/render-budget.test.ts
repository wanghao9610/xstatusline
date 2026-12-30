import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_RENDER_HARD_TIMEOUT_MS,
  resolveRenderHardTimeoutMs,
  runRenderCommand,
} from '../src/commands/render-cmd.js';
import { createDefaultConfig } from '../src/config/defaults.js';
import type { StatuslineConfig } from '../src/config/schema.js';
import { computeRenderBudget, runPipeline } from '../src/core/pipeline.js';
import { stripAnsiCodes } from '../src/render/width.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST_DIR = path.join(ROOT_DIR, 'dist');
const DIST_CLI = path.join(DIST_DIR, 'cli.js');

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createCaptureStream(): { stream: PassThrough; read: () => string } {
  const stream = new PassThrough();
  let buf = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk: string) => {
    buf += chunk;
  });
  return { stream, read: () => buf };
}

function createStdinStream(payload: unknown): PassThrough {
  const stream = new PassThrough();
  stream.end(typeof payload === 'string' ? payload : JSON.stringify(payload));
  return stream;
}

function collectStaticImportGraph(distDir: string, entryFile: string): Map<string, string> {
  const visited = new Map<string, string>();
  const queue = [entryFile];
  const staticImportRe =
    /(?:^|\n)\s*(?:import|export)\s+(?:[^'"]*from\s+)?['"]\.\/([^'"]+\.js)['"]/g;

  while (queue.length > 0) {
    const file = queue.shift()!;
    if (visited.has(file)) {
      continue;
    }
    const fullPath = path.join(distDir, file);
    if (!fs.existsSync(fullPath)) {
      continue;
    }
    const content = fs.readFileSync(fullPath, 'utf8');
    visited.set(file, content);

    staticImportRe.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = staticImportRe.exec(content)) !== null) {
      queue.push(match[1]!);
    }
  }

  return visited;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('XSTATUSLINE_HARD_TIMEOUT_MS parsing & budget calculation', () => {
  it('parses valid positive integers, disables on 0, and falls back to default on invalid values', () => {
    expect(DEFAULT_RENDER_HARD_TIMEOUT_MS).toBe(3500);

    // Unset / empty -> default
    expect(resolveRenderHardTimeoutMs(undefined, {})).toBe(3500);
    expect(resolveRenderHardTimeoutMs(undefined, { XSTATUSLINE_HARD_TIMEOUT_MS: '' })).toBe(3500);
    expect(resolveRenderHardTimeoutMs(undefined, { XSTATUSLINE_HARD_TIMEOUT_MS: '   ' })).toBe(
      3500,
    );

    // Valid positive ints
    expect(resolveRenderHardTimeoutMs(undefined, { XSTATUSLINE_HARD_TIMEOUT_MS: '2500' })).toBe(
      2500,
    );
    expect(resolveRenderHardTimeoutMs(undefined, { XSTATUSLINE_HARD_TIMEOUT_MS: ' 1200 ' })).toBe(
      1200,
    );
    expect(resolveRenderHardTimeoutMs(undefined, { XSTATUSLINE_HARD_TIMEOUT_MS: '1' })).toBe(1);

    // 0 disables hard timeout
    expect(resolveRenderHardTimeoutMs(undefined, { XSTATUSLINE_HARD_TIMEOUT_MS: '0' })).toBe(
      undefined,
    );
    expect(resolveRenderHardTimeoutMs(undefined, { XSTATUSLINE_HARD_TIMEOUT_MS: '00' })).toBe(
      undefined,
    );

    // Invalid values fall back to default
    for (const bad of ['-100', 'abc', '12.5', '500ms', 'NaN', 'Infinity', '99999999999999999999']) {
      expect(resolveRenderHardTimeoutMs(undefined, { XSTATUSLINE_HARD_TIMEOUT_MS: bad })).toBe(
        3500,
      );
    }

    // Explicit override takes precedence over env var
    expect(resolveRenderHardTimeoutMs(1800.9, { XSTATUSLINE_HARD_TIMEOUT_MS: '2500' })).toBe(1800);
    expect(resolveRenderHardTimeoutMs(0, { XSTATUSLINE_HARD_TIMEOUT_MS: '2500' })).toBe(undefined);
    expect(resolveRenderHardTimeoutMs(-10, { XSTATUSLINE_HARD_TIMEOUT_MS: '2500' })).toBe(2500);
    expect(resolveRenderHardTimeoutMs(Number.NaN, {})).toBe(3500);
  });

  it('clamps renderSoftTimeoutMs to remaining hard budget headroom and flags exhaustion <= 50ms', () => {
    // Inactive when no processElapsedMs / renderHardTimeoutMs / env var is provided
    expect(computeRenderBudget({ defaultSoftTimeoutMs: 300, env: {} })).toEqual({
      hardBudgetExhausted: false,
      renderSoftTimeoutMs: 300,
      gitSoftTimeoutMs: 300,
    });

    // Healthy startup (120ms elapsed of 3500ms) -> full 300ms soft budget preserved
    expect(
      computeRenderBudget({
        defaultSoftTimeoutMs: 300,
        processElapsedMs: 120,
        env: {},
      }),
    ).toEqual({
      hardTimeoutMs: 3500,
      remainingHardMs: 3380,
      hardBudgetExhausted: false,
      renderSoftTimeoutMs: 300,
      gitSoftTimeoutMs: 300,
    });

    // Tight startup (3200ms elapsed -> 300ms remaining -> 150ms soft cap after 150ms headroom)
    expect(
      computeRenderBudget({
        renderSoftTimeoutMs: 300,
        processElapsedMs: 3200,
        env: {},
      }),
    ).toEqual({
      hardTimeoutMs: 3500,
      remainingHardMs: 300,
      hardBudgetExhausted: false,
      renderSoftTimeoutMs: 150,
      gitSoftTimeoutMs: 150,
    });

    // Never inflates an already tighter requested soft timeout
    expect(
      computeRenderBudget({
        renderSoftTimeoutMs: 60,
        processElapsedMs: 3200,
        env: {},
      }),
    ).toEqual({
      hardTimeoutMs: 3500,
      remainingHardMs: 300,
      hardBudgetExhausted: false,
      renderSoftTimeoutMs: 60,
      gitSoftTimeoutMs: 60,
    });

    // Narrow headroom (100ms remaining, > 50ms) -> clamped to floor of 1ms
    expect(
      computeRenderBudget({
        renderSoftTimeoutMs: 300,
        processElapsedMs: 3400,
        env: {},
      }),
    ).toEqual({
      hardTimeoutMs: 3500,
      remainingHardMs: 100,
      hardBudgetExhausted: false,
      renderSoftTimeoutMs: 1,
      gitSoftTimeoutMs: 1,
    });

    // Exhausted at <= 50ms remaining (exact boundary & over-budget)
    expect(
      computeRenderBudget({
        renderSoftTimeoutMs: 300,
        processElapsedMs: 3450,
        env: {},
      }),
    ).toEqual({
      hardTimeoutMs: 3500,
      remainingHardMs: 50,
      hardBudgetExhausted: true,
    });

    expect(
      computeRenderBudget({
        renderSoftTimeoutMs: 300,
        processElapsedMs: 4200,
        env: {},
      }),
    ).toEqual({
      hardTimeoutMs: 3500,
      remainingHardMs: -700,
      hardBudgetExhausted: true,
    });

    // Disabled via XSTATUSLINE_HARD_TIMEOUT_MS=0 or renderHardTimeoutMs=0 even at high uptime
    expect(
      computeRenderBudget({
        renderSoftTimeoutMs: 300,
        processElapsedMs: 12_000,
        env: { XSTATUSLINE_HARD_TIMEOUT_MS: '0' },
      }),
    ).toEqual({
      hardBudgetExhausted: false,
      renderSoftTimeoutMs: 300,
      gitSoftTimeoutMs: 300,
    });
    expect(
      computeRenderBudget({
        renderSoftTimeoutMs: 300,
        renderHardTimeoutMs: 0,
        processElapsedMs: 12_000,
        env: {},
      }),
    ).toEqual({
      hardBudgetExhausted: false,
      renderSoftTimeoutMs: 300,
      gitSoftTimeoutMs: 300,
    });
  });
});

describe('process-uptime hard budget enforcement in runPipeline & runRenderCommand', () => {
  it('skips enrichers, tmux probes, disk writes, and custom commands when processElapsedMs is near/over renderHardTimeoutMs', async () => {
    const tmpDir = createTempDir('xsl-budget-exhausted-');
    const cacheDir = path.join(tmpDir, 'cache');
    const tmuxLogPath = path.join(tmpDir, 'tmux-called.log');
    const cmdMarkerPath = path.join(tmpDir, 'cmd-ran.log');
    const fakeBinDir = path.join(tmpDir, 'bin');
    fs.mkdirSync(fakeBinDir, { recursive: true });

    const fakeTmux = path.join(fakeBinDir, 'tmux');
    fs.writeFileSync(fakeTmux, `#!/bin/sh\necho called >> "${tmuxLogPath}"\necho 180\n`, {
      mode: 0o755,
    });

    const cfg: StatuslineConfig = {
      ...createDefaultConfig(),
      lines: [
        [
          { id: 'h', type: 'harness' },
          { id: 'm', type: 'model' },
          { id: 'ctx', type: 'context-percentage' },
          { id: 'gb', type: 'git-branch' },
          {
            id: 'cc',
            type: 'custom-command',
            command: `sh -c 'echo ran > "${cmdMarkerPath}" && echo hi'`,
          },
        ],
      ],
    };

    const payload = {
      product: 'Antigravity',
      cwd: ROOT_DIR,
      terminal_width: 80,
      model: { id: 'gemini-2.5-pro', display_name: 'Gemini 2.5 Pro' },
      context_window: { used_percentage: 42, context_window_size: 200_000 },
    };

    const env: NodeJS.ProcessEnv = {
      PATH: `${fakeBinDir}:${process.env.PATH ?? ''}`,
      TMUX: '/tmp/tmux-test/default,1,0',
      TMUX_PANE: '%1',
    };

    for (const elapsed of [3450, 4800]) {
      const result = await runPipeline(payload, {
        harness: 'agy',
        config: cfg,
        cacheDir,
        env,
        renderHardTimeoutMs: 3500,
        processElapsedMs: elapsed,
        now: 1_796_200_000_000,
      });

      expect(result.status.harness.id).toBe('agy');
      expect(result.hasAbandonedChildren).toBe(true);
      expect(result.plain).toContain('Gemini 2.5 Pro');
      expect(result.plain).toContain('42%');
      expect(stripAnsiCodes(result.ansi)).toContain('Gemini 2.5 Pro');
      // External enrichers, tmux probes, cache writes, and shell custom-command must all be skipped
      expect(result.status.vcs).toBeUndefined();
      expect(fs.existsSync(tmuxLogPath)).toBe(false);
      expect(fs.existsSync(cmdMarkerPath)).toBe(false);
      expect(fs.existsSync(cacheDir)).toBe(false);
    }
  });

  it('clamps renderSoftTimeoutMs to remaining hard budget headroom under stalled I/O', async () => {
    const tmpDir = createTempDir('xsl-budget-clamp-');
    const cacheDir = path.join(tmpDir, 'cache');
    const cfg: StatuslineConfig = {
      ...createDefaultConfig(),
      lines: [
        [
          { id: 'm', type: 'model' },
          { id: 'gb', type: 'git-branch' },
        ],
      ],
    };

    // Stall async workspace stat beyond the clamped 50ms soft timeout (but well under 400ms)
    const origStat = fs.promises.stat.bind(fs.promises);
    vi.spyOn(fs.promises, 'stat').mockImplementation(async (target, opts) => {
      if (String(target) === tmpDir) {
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, 600);
          timer.unref?.();
        });
      }
      return origStat(target, opts);
    });

    const started = performance.now();
    // 3500 - 3300 = 200ms remaining -> clamped soft timeout = 200 - 150 = 50ms (vs requested 400ms)
    const result = await runPipeline(
      {
        product: 'Antigravity',
        cwd: tmpDir,
        model: { display_name: 'Gemini 2.5 Pro' },
      },
      {
        harness: 'agy',
        config: cfg,
        cacheDir,
        env: {},
        renderSoftTimeoutMs: 400,
        renderHardTimeoutMs: 3500,
        processElapsedMs: 3300,
        now: 1_796_200_000_000,
      },
    );
    const elapsedMs = performance.now() - started;

    expect(result.hasAbandonedChildren).toBe(true);
    expect(result.plain).toContain('Gemini 2.5 Pro');
    expect(elapsedMs).toBeLessThan(350);
  });

  it('bails out of post-race enrichers when hardDeadlineMs passes mid-pipeline', async () => {
    const tmpDir = createTempDir('xsl-budget-postrace-');
    const cacheDir = path.join(tmpDir, 'cache');
    const cmdMarkerPath = path.join(tmpDir, 'postrace-cmd.log');
    const cfg: StatuslineConfig = {
      ...createDefaultConfig(),
      lines: [
        [
          { id: 'm', type: 'model' },
          { id: 'gb', type: 'git-branch' },
          { id: 'sc', type: 'session-clock' },
          {
            id: 'cc',
            type: 'custom-command',
            command: `sh -c 'echo ran > "${cmdMarkerPath}" && echo hi'`,
          },
        ],
      ],
    };

    const origStat = fs.promises.stat.bind(fs.promises);
    const realNow = performance.now.bind(performance);
    let nowOffset = 0;
    let statEntered = false;
    vi.spyOn(fs.promises, 'stat').mockImplementation(async (target, opts) => {
      if (String(target) === tmpDir && !statEntered) {
        statEntered = true;
        // Advance virtual clock past hardDeadlineMs before returning from the async race
        nowOffset = 250;
      }
      return origStat(target, opts);
    });
    vi.spyOn(performance, 'now').mockImplementation(() => realNow() + nowOffset);

    const result = await runPipeline(
      {
        product: 'Antigravity',
        cwd: tmpDir,
        session_id: 'agy-postrace-sess',
        model: { display_name: 'Gemini 2.5 Pro' },
      },
      {
        harness: 'agy',
        config: cfg,
        cacheDir,
        env: {},
        renderHardTimeoutMs: 250,
        processElapsedMs: 0,
        now: 1_796_200_000_000,
      },
    );

    expect(result.hasAbandonedChildren).toBe(true);
    expect(result.plain).toContain('Gemini 2.5 Pro');
    // Post-race enrichers (startup cache, session clock cache, custom-command) must be skipped
    expect(fs.existsSync(cacheDir)).toBe(false);
    expect(fs.existsSync(cmdMarkerPath)).toBe(false);
  });

  it('excludes local config and module load time from the workspace soft timeout while still enforcing hardDeadlineMs', async () => {
    const tmpDir = createTempDir('xsl-budget-module-load-');
    const repoDir = path.join(tmpDir, 'repo');
    const cacheDir = path.join(tmpDir, 'cache');
    const settingsPath = path.join(tmpDir, 'settings.json');
    fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
    fs.writeFileSync(path.join(repoDir, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        version: 1,
        iconStyle: 'text',
        lines: [
          [
            { id: 'm', type: 'model' },
            { id: 'gb', type: 'git-branch', clickable: false },
          ],
        ],
        overrides: {},
      }),
      'utf8',
    );

    const payload = {
      workspace: { current_dir: repoDir },
      model: { display_name: 'Claude' },
    };

    const origOpenSync = fs.openSync.bind(fs);
    const origStat = fs.promises.stat.bind(fs.promises);
    const realNow = performance.now.bind(performance);
    const gitMod = await import('../src/enrichers/git.js');

    // 1. Local config loading takes 450ms (> 300ms renderSoftTimeoutMs) while hard budget has
    //    plenty of headroom (3500ms): workspace VCS enrichment still gets its full ~300ms soft
    //    budget and reads `.git/HEAD` cleanly instead of timing out with empty VCS.
    let nowOffset = 0;
    let configAdvanceMs = 450;
    let advanced = false;
    vi.spyOn(fs, 'openSync').mockImplementation((...args) => {
      if (!advanced && String(args[0]) === settingsPath) {
        advanced = true;
        nowOffset += configAdvanceMs;
      }
      return origOpenSync(...args);
    });
    vi.spyOn(performance, 'now').mockImplementation(() => realNow() + nowOffset);
    const enrichGitSpy = vi.spyOn(gitMod, 'enrichGit');

    const resFullSoft = await runPipeline(payload, {
      cacheDir,
      env: { XSTATUSLINE_CONFIG: settingsPath },
      renderSoftTimeoutMs: 300,
      gitSoftTimeoutMs: 300,
      renderHardTimeoutMs: 3500,
      processElapsedMs: 0,
      gitExecutionMode: 'oneshot',
      now: 1_796_200_000_000,
    });

    expect(advanced).toBe(true);
    expect(resFullSoft.hasAbandonedChildren).toBeUndefined();
    expect(resFullSoft.status.vcs?.branch).toBe('main');
    expect(resFullSoft.plain).toContain('main');
    expect(enrichGitSpy).toHaveBeenCalledTimes(1);
    const passedSoftTimeoutMs = enrichGitSpy.mock.calls[0]?.[1]?.softTimeoutMs;
    expect(typeof passedSoftTimeoutMs).toBe('number');
    expect(passedSoftTimeoutMs).toBeGreaterThanOrEqual(200);
    expect(passedSoftTimeoutMs).toBeLessThanOrEqual(300);

    // 2. Local config loading takes 460ms out of a 600ms hard budget (hardDeadlineMs = +550ms,
    //    leaving ~90ms): softDeadlineMs MUST still be clamped to hardDeadlineMs under stalled I/O.
    nowOffset = 0;
    configAdvanceMs = 460;
    advanced = false;
    const statSpy = vi.spyOn(fs.promises, 'stat').mockImplementation(async (target, opts) => {
      if (String(target) === repoDir) {
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, 500);
          timer.unref?.();
        });
      }
      return origStat(target, opts);
    });

    const clampStarted = realNow();
    const resHardClamped = await runPipeline(payload, {
      cacheDir,
      env: { XSTATUSLINE_CONFIG: settingsPath },
      renderSoftTimeoutMs: 300,
      gitSoftTimeoutMs: 300,
      renderHardTimeoutMs: 600,
      processElapsedMs: 0,
      gitExecutionMode: 'oneshot',
      now: 1_796_200_000_000,
    });
    const clampElapsedMs = realNow() - clampStarted;
    statSpy.mockRestore();

    expect(advanced).toBe(true);
    expect(resHardClamped.hasAbandonedChildren).toBe(true);
    expect(resHardClamped.plain).toContain('Claude');
    expect(clampElapsedMs).toBeLessThan(250);

    // 3. Local config loading exceeds hardDeadlineMs (480ms >= 500 - 50): enrichers are skipped
    //    completely so the global hard wall-clock budget is never violated.
    nowOffset = 0;
    configAdvanceMs = 480;
    advanced = false;
    enrichGitSpy.mockClear();

    const resHardExceeded = await runPipeline(payload, {
      cacheDir,
      env: { XSTATUSLINE_CONFIG: settingsPath },
      renderSoftTimeoutMs: 300,
      gitSoftTimeoutMs: 300,
      renderHardTimeoutMs: 500,
      processElapsedMs: 0,
      gitExecutionMode: 'oneshot',
      now: 1_796_200_000_000,
    });

    expect(advanced).toBe(true);
    expect(resHardExceeded.hasAbandonedChildren).toBe(true);
    expect(resHardExceeded.status.vcs).toBeUndefined();
    expect(resHardExceeded.plain).toContain('Claude');
    expect(enrichGitSpy).not.toHaveBeenCalled();
  });

  it('never calls process.uptime() inside runPipeline when processElapsedMs is omitted (Vitest/MCP safe)', async () => {
    const uptimeSpy = vi.spyOn(process, 'uptime').mockReturnValue(99_999);
    const cfg = createDefaultConfig();

    const result = await runPipeline(
      {
        product: 'Antigravity',
        cwd: ROOT_DIR,
        model: { display_name: 'Gemini 2.5 Pro' },
      },
      {
        harness: 'agy',
        config: cfg,
        skipEnrichers: true,
        env: {},
        now: 1_796_200_000_000,
      },
    );

    expect(uptimeSpy).not.toHaveBeenCalled();
    expect(result.hasAbandonedChildren).toBeUndefined();
    expect(result.plain).toContain('Gemini 2.5 Pro');
  });

  it('honors getProcessElapsedMs in runRenderCommand: forces exit when exhausted and skips auto-update when < 500ms remains', async () => {
    const tmpDir = createTempDir('xsl-render-cmd-budget-');
    const cacheDir = path.join(tmpDir, 'cache');
    const cfg: StatuslineConfig = {
      ...createDefaultConfig(),
      update: {
        mode: 'auto',
        channel: 'latest',
        checkIntervalHours: 24,
      },
    };
    const payload = {
      product: 'Antigravity',
      cwd: ROOT_DIR,
      terminal_width: 120,
      model: { display_name: 'Gemini 2.5 Pro' },
      context_window: { used_percentage: 35, context_window_size: 200_000 },
    };

    // 1. Exhausted hard budget -> renders payload immediately, triggers onForceExitNeeded, skips updater
    const out1 = createCaptureStream();
    const forceExit1 = vi.fn();
    const code1 = await runRenderCommand({
      harness: 'agy',
      format: 'plain',
      stdin: createStdinStream(payload),
      stdout: out1.stream,
      config: cfg,
      cacheDir,
      env: {},
      getProcessElapsedMs: () => 3480,
      onForceExitNeeded: forceExit1,
      now: 1_796_200_000_000,
    });
    expect(code1).toBe(0);
    expect(out1.read()).toContain('Gemini 2.5 Pro');
    expect(out1.read()).toContain('35%');
    expect(forceExit1).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(path.join(cacheDir, 'update-check.json'))).toBe(false);

    // 2. Remaining budget < 500ms (3100ms elapsed of 3500ms -> 400ms remaining) -> skips background update
    const out2 = createCaptureStream();
    const code2 = await runRenderCommand({
      harness: 'agy',
      format: 'plain',
      stdin: createStdinStream(payload),
      stdout: out2.stream,
      config: cfg,
      cacheDir,
      env: {},
      skipEnrichers: false,
      getProcessElapsedMs: () => 3100,
      now: 1_796_200_000_000,
    });
    expect(code2).toBe(0);
    expect(out2.read()).toContain('Gemini 2.5 Pro');
    expect(fs.existsSync(path.join(cacheDir, 'update-check.json'))).toBe(false);

    // 3. Exhausted hard budget with uncached configPath still loads config safely without writing cacheDir
    const uncachedCfgPath = path.join(tmpDir, 'custom-settings.json');
    const exhaustedCacheDir = path.join(tmpDir, 'exhausted-cache');
    fs.writeFileSync(
      uncachedCfgPath,
      JSON.stringify({
        version: 1,
        lines: [[{ id: 'ct', type: 'custom-text', text: 'CUSTOM-BUDGET-MARKER' }]],
      }),
      'utf8',
    );
    const outExhaustedCfg = createCaptureStream();
    const forceExitExhaustedCfg = vi.fn();
    const codeExhaustedCfg = await runRenderCommand({
      harness: 'agy',
      format: 'plain',
      stdin: createStdinStream(payload),
      stdout: outExhaustedCfg.stream,
      configPath: uncachedCfgPath,
      cacheDir: exhaustedCacheDir,
      env: {},
      getProcessElapsedMs: () => 3480,
      onForceExitNeeded: forceExitExhaustedCfg,
      now: 1_796_200_000_000,
    });
    expect(codeExhaustedCfg).toBe(0);
    expect(outExhaustedCfg.read()).toContain('CUSTOM-BUDGET-MARKER');
    expect(forceExitExhaustedCfg).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(exhaustedCacheDir)).toBe(false);

    // 4. XSTATUSLINE_HARD_TIMEOUT_MS=0 disables hard budget even at high elapsed uptime
    const out3 = createCaptureStream();
    const forceExit3 = vi.fn();
    const code3 = await runRenderCommand({
      harness: 'agy',
      format: 'plain',
      stdin: createStdinStream(payload),
      stdout: out3.stream,
      config: createDefaultConfig(),
      cacheDir,
      env: { XSTATUSLINE_HARD_TIMEOUT_MS: '0' },
      skipEnrichers: true,
      getProcessElapsedMs: () => 10_000,
      onForceExitNeeded: forceExit3,
      now: 1_796_200_000_000,
    });
    expect(code3).toBe(0);
    expect(out3.read()).toContain('Gemini 2.5 Pro');
    expect(forceExit3).not.toHaveBeenCalled();
  });
});

describe('hot-path bundle slimming (dist/render-cmd-*.js)', () => {
  it('excludes fixtures.ts, codex-ui.ts, and non-universal enrichers/adapters from dist/render-cmd-*.js static graph', () => {
    expect(fs.existsSync(DIST_DIR)).toBe(true);
    const distFiles = fs.readdirSync(DIST_DIR);
    const renderCmdFile = distFiles.find((f) => f.startsWith('render-cmd-') && f.endsWith('.js'));
    expect(renderCmdFile).toBeDefined();

    const graph = collectStaticImportGraph(DIST_DIR, renderCmdFile!);
    const combinedStaticSource = [...graph.values()].join('\n');

    // Fixtures & Codex UI must NOT be statically bundled into render-cmd
    expect(combinedStaticSource).not.toContain('MOCK_RAW_PAYLOADS');
    expect(combinedStaticSource).not.toContain('function getMockStatusContext');
    expect(combinedStaticSource).not.toContain('function renderCodexUiTree');
    expect(combinedStaticSource).not.toContain('function renderCodexTreePreviewAnsi');

    // Harness- and feature-specific enrichers must be lazy-loaded, never in static render-cmd graph
    for (const forbiddenDef of [
      'function enrichGrokUsage',
      'function enrichClaudeSkills',
      'function enrichClaudeSettings',
      'function readCodexSpeed',
      'function enrichCodexSubagentTokens',
      'function readAgyOrchestratorSettingsAsync',
      'function enrichJj',
      'function enrichProjectCostAsync',
      'function enrichReview',
      'function recordAndForecastFiveHourBlock',
      'function enrichGit',
      'function enrichTranscript',
      'function enrichStartupCache',
    ]) {
      expect(combinedStaticSource).not.toContain(forbiddenDef);
    }

    // Zero static imports of `zod` anywhere in dist/render-cmd-*.js or dist/cli.js static graphs
    const externalStaticImportRe =
      /(?:^|\n)\s*(?:import|export)\s+(?:[^'"]*from\s+)?['"]([^.'"][^'"]*)['"]/g;
    for (const entryFile of ['cli.js', renderCmdFile!]) {
      const entryGraph = collectStaticImportGraph(DIST_DIR, entryFile);
      const externals = new Set<string>();
      for (const content of entryGraph.values()) {
        externalStaticImportRe.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = externalStaticImportRe.exec(content)) !== null) {
          externals.add(match[1]!);
        }
      }
      const zodImports = [...externals].filter((spec) => spec === 'zod' || spec.startsWith('zod/'));
      expect(zodImports).toEqual([]);
    }
    expect(combinedStaticSource).not.toContain('function loadConfigSafe');
    expect(combinedStaticSource).not.toMatch(/from\s+['"]zod(?:\/[^'"]*)?['"]/);
    expect(distFiles.some((f) => f.startsWith('store-'))).toBe(true);

    // Separate lazy chunks exist for heavy non-universal modules
    expect(distFiles.some((f) => f.startsWith('codex-ui-'))).toBe(true);
    expect(distFiles.some((f) => f.startsWith('grok-usage-'))).toBe(true);
    expect(distFiles.some((f) => f.startsWith('claude-settings-'))).toBe(true);
    expect(distFiles.some((f) => f.startsWith('claude-hooks-'))).toBe(true);
    expect(distFiles.some((f) => f.startsWith('agy-orchestrator-'))).toBe(true);
    expect(distFiles.some((f) => f.startsWith('jj-'))).toBe(true);
    expect(distFiles.some((f) => f.startsWith('project-cost-'))).toBe(true);
    expect(distFiles.some((f) => f.startsWith('review-'))).toBe(true);
    expect(distFiles.some((f) => f.startsWith('usage-history-'))).toBe(true);
  });

  it('passes effectiveTranscriptDeadlineMs into enrichTranscript so chunked scans stop cleanly', async () => {
    const tmpDir = createTempDir('xsl-transcript-budget-');
    const cacheDir = path.join(tmpDir, 'cache');
    const transcriptPath = path.join(tmpDir, 'large-session.jsonl');
    const filler = 'x'.repeat(2048);
    const lines: string[] = [];
    for (let i = 0; i < 400; i += 1) {
      lines.push(
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          timestamp: new Date(1_796_200_000_000 + i * 1000).toISOString(),
          usage: {
            input_tokens: 100,
            output_tokens: 20,
            cache_read_input_tokens: 50,
          },
          note: filler,
        }),
      );
    }
    fs.writeFileSync(transcriptPath, `${lines.join('\n')}\n`, 'utf8');

    const cfg: StatuslineConfig = {
      ...createDefaultConfig(),
      lines: [
        [
          { id: 'm', type: 'model' },
          { id: 'cr', type: 'cache-rate', scope: 'session' },
        ],
      ],
    };

    const transcriptMod = await import('../src/enrichers/transcript.js');
    const enrichSpy = vi.spyOn(transcriptMod, 'enrichTranscript');

    const result = await runPipeline(
      {
        product: 'Antigravity',
        cwd: tmpDir,
        session_id: 'agy-transcript-budget',
        transcript_path: transcriptPath,
        model: { id: 'gemini-2.5-pro', display_name: 'Gemini 2.5 Pro' },
      },
      {
        harness: 'agy',
        config: cfg,
        cacheDir,
        env: {},
        renderSoftTimeoutMs: 250,
        renderHardTimeoutMs: 3500,
        processElapsedMs: 3300,
        now: 1_796_200_500_000,
      },
    );

    expect(result.plain).toContain('Gemini 2.5 Pro');
    expect(enrichSpy).toHaveBeenCalledTimes(1);
    const passedOpts = enrichSpy.mock.calls[0]?.[1];
    expect(typeof passedOpts?.deadlineMs).toBe('number');
    expect(Number.isFinite(passedOpts?.deadlineMs)).toBe(true);
  });

  it('loads ZERO zod modules at runtime on warm-cache and missing-config dist/cli.js --harness agy', async () => {
    expect(fs.existsSync(DIST_CLI)).toBe(true);
    const tmpDir = createTempDir('xsl-zero-zod-runtime-');
    const xdgCacheHome = path.join(tmpDir, 'xdg-cache');
    const settingsPath = path.join(tmpDir, 'settings.json');
    const missingSettingsPath = path.join(tmpDir, 'missing-settings.json');
    const hookPath = path.join(tmpDir, 'register-hooks.mjs');

    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        version: 1,
        theme: 'tokyo-night',
        lines: [
          [
            { id: 'm', type: 'model' },
            { id: 'ctx', type: 'context-percentage' },
          ],
        ],
      }),
      'utf8',
    );

    // Preload script using Node's module.registerHooks to record every resolved/loaded module URL
    fs.writeFileSync(
      hookPath,
      [
        "import fs from 'node:fs';",
        "import * as nodeModule from 'node:module';",
        'const logPath = process.env.XSL_LOADED_MODULES_LOG;',
        'const urls = new Set();',
        'const record = (u) => { if (typeof u === "string") urls.add(u); };',
        'process.once("exit", () => {',
        '  if (logPath) fs.writeFileSync(logPath, [...urls].join("\\n"));',
        '});',
        'if (typeof nodeModule.registerHooks === "function") {',
        '  nodeModule.registerHooks({',
        '    resolve(specifier, context, nextResolve) {',
        '      const res = nextResolve(specifier, context);',
        '      record(res.url);',
        '      return res;',
        '    },',
        '    load(url, context, nextLoad) {',
        '      record(url);',
        '      return nextLoad(url, context);',
        '    },',
        '  });',
        '}',
      ].join('\n'),
      'utf8',
    );

    const payload = JSON.stringify({
      product: 'Antigravity',
      cwd: tmpDir,
      terminal_width: 120,
      model: { id: 'gemini-2.5-pro', display_name: 'Gemini 2.5 Pro' },
      context_window: { used_percentage: 27, context_window_size: 200_000 },
    });

    const runWithHook = (configPath: string, logPath: string) =>
      new Promise<{ code: number | null; stdout: string; stderr: string; loadedUrls: string[] }>(
        (resolve, reject) => {
          const child = spawn(
            process.execPath,
            ['--import', pathToFileURL(hookPath).href, DIST_CLI, '--harness', 'agy', '--plain'],
            {
              cwd: ROOT_DIR,
              timeout: 10_000,
              killSignal: 'SIGKILL',
              env: {
                ...process.env,
                XDG_CACHE_HOME: xdgCacheHome,
                XSTATUSLINE_CONFIG: configPath,
                XSTATUSLINE_GIT_MODE: 'off',
                XSL_LOADED_MODULES_LOG: logPath,
              },
              stdio: ['pipe', 'pipe', 'pipe'],
            },
          );
          let stdout = '';
          let stderr = '';
          child.stdout.setEncoding('utf8');
          child.stderr.setEncoding('utf8');
          child.stdout.on('data', (chunk: string) => {
            stdout += chunk;
          });
          child.stderr.on('data', (chunk: string) => {
            stderr += chunk;
          });
          child.on('error', reject);
          child.on('close', (code, signal) => {
            if (signal) {
              reject(new Error(`Module trace ${path.basename(logPath)} stopped by ${signal}`));
              return;
            }
            const loadedUrls = fs.existsSync(logPath)
              ? fs.readFileSync(logPath, 'utf8').split('\n').filter(Boolean)
              : [];
            resolve({ code, stdout, stderr, loadedUrls });
          });
          child.stdin.end(payload);
        },
      );

    const isZodOrStoreUrl = (u: string): boolean =>
      /(?:^|[\\/])node_modules[\\/]zod(?:[\\/]|$)|[\\/]store-[A-Za-z0-9_-]+\.js$/.test(u);

    // 1. Cold cache run: validates settings.json via lazy store/zod and populates config-validated cache
    const coldLog = path.join(tmpDir, 'cold.log');
    const cold = await runWithHook(settingsPath, coldLog);
    expect(cold.code).toBe(0);
    expect(cold.stderr).toBe('');
    expect(cold.stdout).toContain('Gemini 2.5 Pro');
    expect(cold.stdout).toContain('27%');

    const nodeModule = await import('node:module');
    if (typeof nodeModule.registerHooks === 'function') {
      // Sanity check: instrumentation MUST observe zod on the cold-miss run
      expect(cold.loadedUrls.some(isZodOrStoreUrl)).toBe(true);

      // 2. Warm cache run: MUST load ZERO zod or store-*.js modules
      const warmLog = path.join(tmpDir, 'warm.log');
      const warm = await runWithHook(settingsPath, warmLog);
      expect(warm.code).toBe(0);
      expect(warm.stderr).toBe('');
      expect(warm.stdout).toBe(cold.stdout);
      expect(warm.loadedUrls.length).toBeGreaterThan(0);
      expect(warm.loadedUrls.filter(isZodOrStoreUrl)).toEqual([]);

      // 3. Missing config run: MUST load ZERO zod or store-*.js modules
      const missingLog = path.join(tmpDir, 'missing.log');
      const missing = await runWithHook(missingSettingsPath, missingLog);
      expect(missing.code).toBe(0);
      expect(missing.stderr).toBe('');
      expect(missing.stdout).toContain('Gemini 2.5 Pro');
      expect(missing.loadedUrls.length).toBeGreaterThan(0);
      expect(missing.loadedUrls.filter(isZodOrStoreUrl)).toEqual([]);
    }
  }, 35_000);

  it('renders AGY payload cleanly via dist/cli.js under tight XSTATUSLINE_HARD_TIMEOUT_MS', async () => {
    expect(fs.existsSync(DIST_CLI)).toBe(true);
    const tmpDir = createTempDir('xsl-cli-budget-e2e-');
    const payload = JSON.stringify({
      product: 'Antigravity',
      cwd: tmpDir,
      terminal_width: 120,
      model: { id: 'gemini-2.5-pro', display_name: 'Gemini 2.5 Pro' },
      context_window: { used_percentage: 27, context_window_size: 200_000 },
    });

    const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>(
      (resolve, reject) => {
        const child = spawn(process.execPath, [DIST_CLI, '--harness', 'agy', '--plain'], {
          cwd: ROOT_DIR,
          env: {
            ...process.env,
            XSTATUSLINE_CONFIG: path.join(tmpDir, 'missing-settings.json'),
            XSTATUSLINE_HARD_TIMEOUT_MS: '1',
          },
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');
        child.stdout.on('data', (chunk: string) => {
          stdout += chunk;
        });
        child.stderr.on('data', (chunk: string) => {
          stderr += chunk;
        });
        child.on('error', reject);
        child.on('close', (code) => resolve({ code, stdout, stderr }));
        child.stdin.end(payload);
      },
    );

    expect(result.code).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout).toContain('Gemini 2.5 Pro');
    expect(result.stdout).toContain('27%');
  });
});
