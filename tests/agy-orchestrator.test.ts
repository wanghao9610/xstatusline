import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createDefaultConfig } from '../src/config/defaults.js';
import type { StatuslineConfig } from '../src/config/schema.js';
import { runPipeline } from '../src/core/pipeline.js';
import {
  AGY_ORCHESTRATOR_DEFAULT_EFFORT,
  enrichAgyOrchestratorEffort,
  extractAgyModelTag,
  extractEffortFromModelSpec,
  extractPayloadPlannerTag,
  formatOrchestratorEffort,
  inferOrchestratorEffortsFromModels,
  isAgyOrchestratorModel,
  resolveSettingsRoleEfforts,
} from '../src/enrichers/agy-orchestrator.js';
import { ansiColorCode } from '../src/render/ansi.js';
import { getTheme } from '../src/render/themes.js';
import { stripAnsiCodes } from '../src/render/width.js';

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeAgySettings(homeDir: string, data: Record<string, unknown>): string {
  const agyDir = path.join(homeDir, '.gemini', 'antigravity-cli');
  fs.mkdirSync(agyDir, { recursive: true });
  const filePath = path.join(agyDir, 'settings.json');
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
  return filePath;
}

function writeTranscript(filePath: string, records: Record<string, unknown>[]): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${records.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');
}

function makeEffortConfig(overrides?: {
  modelShowReasoning?: boolean;
  effortBrackets?: 'off' | '()' | '[]' | '{}' | '<>';
  effortLevelColors?: boolean;
  effortFg?: string;
  includeThinking?: boolean;
  powerline?: boolean;
}): StatuslineConfig {
  const base = createDefaultConfig();
  const line = [
    {
      id: 'm1',
      type: 'model' as const,
      merge: 'merge' as const,
      showReasoning: overrides?.modelShowReasoning ?? false,
    },
    {
      id: 'e1',
      type: 'effort' as const,
      brackets: overrides?.effortBrackets ?? 'off',
      levelColors: overrides?.effortLevelColors ?? true,
      ...(overrides?.effortFg ? { fg: overrides.effortFg } : {}),
    },
    ...(overrides?.includeThinking
      ? [
          {
            id: 't1',
            type: 'thinking' as const,
            mode: 'enabled' as const,
          },
        ]
      : []),
  ];
  return {
    ...base,
    iconStyle: 'none',
    colorLevel: 'truecolor',
    powerline: {
      ...base.powerline,
      enabled: overrides?.powerline ?? false,
    },
    lines: [line],
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('agy-orchestrator helpers', () => {
  it('detects Orchestrator models accurately without false positives', () => {
    expect(isAgyOrchestratorModel('gemini-pro-orchestrator-neon', 'Orchestrator (Neon)')).toBe(
      true,
    );
    expect(isAgyOrchestratorModel('gemini-pro-orchestrator', 'Orchestrator (Carbon)')).toBe(true);
    expect(isAgyOrchestratorModel('PLACEHOLDER_ORCH', 'Orchestrator')).toBe(true);
    expect(isAgyOrchestratorModel('gemini-4-neon-high', 'Gemini Neon (High)')).toBe(false);
    expect(isAgyOrchestratorModel('claude-opus-5-5-high', 'Claude Opus 5.5')).toBe(false);
    expect(isAgyOrchestratorModel(undefined, undefined)).toBe(false);
  });

  it('extracts normalized efforts from both AGY labels and model IDs', () => {
    expect(extractEffortFromModelSpec('Gemini Neon (XHigh)')).toBe('xhigh');
    expect(extractEffortFromModelSpec('Gemini Neon (Extra)')).toBe('xhigh');
    expect(extractEffortFromModelSpec('Gemini Neon (Extra High)')).toBe('xhigh');
    expect(extractEffortFromModelSpec('Gemini Helium (Medium)')).toBe('medium');
    expect(extractEffortFromModelSpec('Claude Opus 5.5 (1M) (Max)')).toBe('max');
    expect(extractEffortFromModelSpec('gemini-4-neon-xhigh')).toBe('xhigh');
    expect(extractEffortFromModelSpec('gemini-helium-medium')).toBe('medium');
    expect(extractEffortFromModelSpec('gemini-4-hydrogen-low')).toBe('low');
    expect(extractEffortFromModelSpec('claude-opus-5-5-high')).toBe('high');
    expect(extractEffortFromModelSpec('Orchestrator (Neon)')).toBeUndefined();
    expect(extractEffortFromModelSpec('gemini-3.5-flash-lite')).toBeUndefined();
    expect(extractEffortFromModelSpec('Gemini Neon')).toBeUndefined();
  });

  it('extracts canonical AGY model tags and detects planner conflicts', () => {
    expect(extractPayloadPlannerTag('gemini-pro-orchestrator-neon', 'Orchestrator (Neon)')).toBe(
      'neon',
    );
    expect(extractPayloadPlannerTag('gemini-pro-orchestrator', 'Orchestrator (Carbon)')).toBe(
      'carbon',
    );
    expect(
      extractPayloadPlannerTag('orchestrator-claude-opus', 'Orchestrator (Claude Opus 5.5)'),
    ).toBe('claude-opus');
    expect(extractAgyModelTag('gemini-3.5-flash-lite')).toBeUndefined();

    const matching = resolveSettingsRoleEfforts(
      { planner: 'Gemini Neon (XHigh)', executor: 'Gemini Helium (Medium)' },
      'gemini-pro-orchestrator-neon',
      'Orchestrator (Neon)',
    );
    expect(matching).toEqual({
      plannerEffort: 'xhigh',
      executorEffort: 'medium',
      plannerConflict: false,
      effectivePlannerTag: 'neon',
      effectiveExecutorTag: 'helium',
    });

    const conflicting = resolveSettingsRoleEfforts(
      { planner: 'Gemini Neon (XHigh)', executor: 'Gemini Helium (Low)' },
      'gemini-pro-orchestrator',
      'Orchestrator (Carbon)',
    );
    expect(conflicting).toEqual({
      executorEffort: 'low',
      plannerConflict: true,
      effectivePlannerTag: 'carbon',
      effectiveExecutorTag: 'helium',
    });
  });

  it('infers planner/executor efforts from transcript models, ignoring helper models and handling same-model handoffs', () => {
    expect(
      inferOrchestratorEffortsFromModels(
        ['gemini-4-neon-xhigh', 'gemini-helium-medium', 'gemini-3.5-flash-lite'],
        { plannerTag: 'neon' },
      ),
    ).toEqual({ plannerEffort: 'xhigh', executorEffort: 'medium' });

    // Same-model different-effort handoff (higher = planner, lower = executor)
    expect(
      inferOrchestratorEffortsFromModels(
        ['gemini-4-neon-low', 'gemini-4-neon-xhigh', 'gemini-3.5-flash-lite'],
        { plannerTag: 'neon' },
      ),
    ).toEqual({ plannerEffort: 'xhigh', executorEffort: 'low' });

    // Carbon planner + Neon executor
    expect(
      inferOrchestratorEffortsFromModels(['gemini-4-carbon-high', 'gemini-4-neon-low'], {
        plannerTag: 'carbon',
      }),
    ).toEqual({ plannerEffort: 'high', executorEffort: 'low' });

    // Only planner observed so far
    expect(
      inferOrchestratorEffortsFromModels(['gemini-4-neon-xhigh'], { plannerTag: 'neon' }),
    ).toEqual({ plannerEffort: 'xhigh' });

    // Bare "Orchestrator" without payload planner tag
    expect(
      inferOrchestratorEffortsFromModels(['claude-opus-5-5-high', 'claude-sonnet-5-5-low']),
    ).toEqual({ plannerEffort: 'high', executorEffort: 'low' });
  });

  it('collapses equal efforts and joins distinct efforts with a slash', () => {
    expect(formatOrchestratorEffort('high', 'high')).toBe('high');
    expect(formatOrchestratorEffort('xhigh', 'medium')).toBe('xhigh/medium');
    expect(formatOrchestratorEffort('', '')).toBe(AGY_ORCHESTRATOR_DEFAULT_EFFORT);
  });
});

describe('AGY Orchestrator effort end-to-end pipeline', () => {
  it('falls back to AGY default high at Turn 0 when settings.json and transcript are absent, updating effort, model, and thinking widgets', async () => {
    const homeDir = createTempDir('xsl-agy-orch-default-');
    const cacheDir = path.join(homeDir, 'cache');
    const env = { HOME: homeDir };

    const res = await runPipeline(
      {
        product: 'antigravity',
        conversation_id: 'orch-turn0',
        model: {
          id: 'gemini-pro-orchestrator-neon',
          display_name: 'Orchestrator (Neon)',
        },
      },
      {
        harness: 'agy',
        config: makeEffortConfig({ modelShowReasoning: true, includeThinking: true }),
        cacheDir,
        env,
        terminalWidth: 120,
      },
    );

    expect(res.status.session.effort).toBe('high');
    expect(res.status.model?.reasoningEffort).toBe('high');
    expect(res.plain).toContain('Orchestrator (Neon) (high)');
    expect(res.plain).toContain('high');
    expect(res.plain).toContain('think');
  });

  it('prefers settings.json orchestrator planner/executor over transcript and supports per-role 3-tier merge', async () => {
    const homeDir = createTempDir('xsl-agy-orch-merge-');
    const cacheDir = path.join(homeDir, 'cache');
    const env = { HOME: homeDir };
    const transcriptPath = path.join(homeDir, 'transcript.jsonl');

    writeTranscript(transcriptPath, [
      { type: 'USER_INPUT', created_at: '2026-12-27T09:00:00Z' },
      {
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-neon-medium',
        created_at: '2026-12-27T09:00:01Z',
      },
      {
        type: 'PLANNER_RESPONSE',
        model: 'gemini-helium-low',
        created_at: '2026-12-27T09:00:05Z',
      },
      {
        type: 'PLANNER_RESPONSE',
        model: 'gemini-3.5-flash-lite',
        created_at: '2026-12-27T09:00:06Z',
      },
    ]);

    // 1. Both roles configured in settings.json -> overrides transcript values
    writeAgySettings(homeDir, {
      orchestrator: {
        planner: 'Gemini Neon (XHigh)',
        executor: 'Gemini Helium (Medium)',
      },
    });
    const fullSettingsRes = await runPipeline(
      {
        product: 'antigravity',
        conversation_id: 'orch-settings-full',
        transcript_path: transcriptPath,
        model: {
          id: 'gemini-pro-orchestrator-neon',
          display_name: 'Orchestrator (Neon)',
        },
      },
      {
        harness: 'agy',
        config: makeEffortConfig({ modelShowReasoning: true }),
        cacheDir,
        env,
        terminalWidth: 120,
      },
    );
    expect(fullSettingsRes.status.session.effort).toBe('xhigh/medium');
    expect(fullSettingsRes.status.model?.reasoningEffort).toBe('xhigh/medium');
    expect(fullSettingsRes.plain).toContain('Orchestrator (Neon) (xhigh/medium)');

    // 2. Partial settings (planner only, executor="") + Turn 0 (no transcript) -> xhigh/high
    writeAgySettings(homeDir, {
      orchestrator: {
        planner: 'Gemini Neon (XHigh)',
        executor: '',
      },
    });
    const partialTurn0Res = await runPipeline(
      {
        product: 'antigravity',
        conversation_id: 'orch-partial-turn0',
        model: {
          id: 'gemini-pro-orchestrator-neon',
          display_name: 'Orchestrator (Neon)',
        },
      },
      {
        harness: 'agy',
        config: makeEffortConfig(),
        cacheDir,
        env,
        terminalWidth: 120,
      },
    );
    expect(partialTurn0Res.status.session.effort).toBe('xhigh/high');
    expect(partialTurn0Res.plain).toBe('Orchestrator (Neon) xhigh/high');

    // 3. Partial settings (planner only, executor="") + transcript with executor=low -> xhigh/low
    const partialWithTranscriptRes = await runPipeline(
      {
        product: 'antigravity',
        conversation_id: 'orch-partial-transcript',
        transcript_path: transcriptPath,
        model: {
          id: 'gemini-pro-orchestrator-neon',
          display_name: 'Orchestrator (Neon)',
        },
      },
      {
        harness: 'agy',
        config: makeEffortConfig(),
        cacheDir,
        env,
        terminalWidth: 120,
      },
    );
    expect(partialWithTranscriptRes.status.session.effort).toBe('xhigh/low');
    expect(partialWithTranscriptRes.plain).toBe('Orchestrator (Neon) xhigh/low');
  });

  it('skips conflicting settings.json planner when session uses a different Orchestrator planner family', async () => {
    const homeDir = createTempDir('xsl-agy-orch-conflict-');
    const cacheDir = path.join(homeDir, 'cache');
    const env = { HOME: homeDir };

    writeAgySettings(homeDir, {
      orchestrator: {
        planner: 'Gemini Neon (XHigh)',
        executor: 'Gemini Helium (Low)',
      },
    });

    // Turn 0 with Orchestrator (Carbon): skips Neon planner -> high, keeps executor -> low
    const turn0Res = await runPipeline(
      {
        product: 'antigravity',
        conversation_id: 'orch-carbon-turn0',
        model: {
          id: 'gemini-pro-orchestrator',
          display_name: 'Orchestrator (Carbon)',
        },
      },
      {
        harness: 'agy',
        config: makeEffortConfig(),
        cacheDir,
        env,
        terminalWidth: 120,
      },
    );
    expect(turn0Res.status.session.effort).toBe('high/low');

    // With transcript showing Carbon Medium: planner from transcript (medium), executor from settings (low)
    const transcriptPath = path.join(homeDir, 'carbon-transcript.jsonl');
    writeTranscript(transcriptPath, [
      { type: 'USER_INPUT', created_at: '2026-12-27T09:10:00Z' },
      {
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-carbon-medium',
        created_at: '2026-12-27T09:10:01Z',
      },
      {
        type: 'PLANNER_RESPONSE',
        model: 'gemini-helium-high',
        created_at: '2026-12-27T09:10:04Z',
      },
    ]);
    const withTranscriptRes = await runPipeline(
      {
        product: 'antigravity',
        conversation_id: 'orch-carbon-transcript',
        transcript_path: transcriptPath,
        model: {
          id: 'gemini-pro-orchestrator',
          display_name: 'Orchestrator (Carbon)',
        },
      },
      {
        harness: 'agy',
        config: makeEffortConfig(),
        cacheDir,
        env,
        terminalWidth: 120,
      },
    );
    expect(withTranscriptRes.status.session.effort).toBe('medium/low');
  });

  it('recovers planner model from head peek on >128 KiB transcripts dominated by executor tool output', async () => {
    const homeDir = createTempDir('xsl-agy-orch-large-');
    const cacheDir = path.join(homeDir, 'cache');
    const env = { HOME: homeDir };
    const transcriptPath = path.join(homeDir, 'large-orch.jsonl');

    const records: Record<string, unknown>[] = [
      { type: 'USER_INPUT', created_at: '2026-12-27T09:00:00Z', text: 'refactor everything' },
      {
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-neon-xhigh',
        created_at: '2026-12-27T09:00:02Z',
        input_tokens: 1000,
        output_tokens: 200,
      },
    ];
    // Push >140 KiB of executor tool outputs so the planner step sits before the 128 KiB tail
    const bigBlob = 'x'.repeat(8_000);
    for (let i = 0; i < 18; i += 1) {
      records.push({
        type: 'GENERIC',
        created_at: `2026-12-27T09:01:${String(i).padStart(2, '0')}Z`,
        output: bigBlob,
      });
    }
    records.push({
      type: 'PLANNER_RESPONSE',
      model: 'gemini-helium-medium',
      created_at: '2026-12-27T09:02:00Z',
      input_tokens: 2000,
      output_tokens: 300,
    });
    writeTranscript(transcriptPath, records);
    expect(fs.statSync(transcriptPath).size).toBeGreaterThan(140 * 1024);

    const res = await runPipeline(
      {
        product: 'antigravity',
        conversation_id: 'orch-large',
        transcript_path: transcriptPath,
        model: {
          id: 'gemini-pro-orchestrator-neon',
          display_name: 'Orchestrator (Neon)',
        },
      },
      {
        harness: 'agy',
        config: makeEffortConfig(),
        cacheDir,
        env,
        terminalWidth: 120,
      },
    );

    expect(res.status.session.effort).toBe('xhigh/medium');
    expect(res.plain).toBe('Orchestrator (Neon) xhigh/medium');
  });

  it('preserves native model.effort when AGY provides it and never fabricates effort for non-Orchestrator models', async () => {
    const homeDir = createTempDir('xsl-agy-orch-boundary-');
    const cacheDir = path.join(homeDir, 'cache');
    const env = { HOME: homeDir };
    writeAgySettings(homeDir, {
      orchestrator: {
        planner: 'Gemini Neon (XHigh)',
        executor: 'Gemini Helium (Low)',
      },
    });

    // 1. Native model.effort on Orchestrator takes precedence
    const nativeRes = await runPipeline(
      {
        product: 'antigravity',
        conversation_id: 'orch-native',
        model: {
          id: 'gemini-pro-orchestrator-neon',
          display_name: 'Orchestrator (Neon)',
          effort: 'low',
        },
      },
      {
        harness: 'agy',
        config: makeEffortConfig(),
        cacheDir,
        env,
        terminalWidth: 120,
      },
    );
    expect(nativeRes.status.session.effort).toBe('low');
    expect(nativeRes.plain).toBe('Orchestrator (Neon) low');

    // 2. Non-Orchestrator AGY model without effort stays unset
    const nonOrchRes = await runPipeline(
      {
        product: 'antigravity',
        conversation_id: 'non-orch',
        model: {
          id: 'gemini-4-neon',
          display_name: 'Gemini Neon',
        },
      },
      {
        harness: 'agy',
        config: makeEffortConfig({ modelShowReasoning: true }),
        cacheDir,
        env,
        terminalWidth: 120,
      },
    );
    expect(nonOrchRes.status.session.effort).toBeUndefined();
    expect(nonOrchRes.status.model?.reasoningEffort).toBeUndefined();
    expect(nonOrchRes.plain).toBe('Gemini Neon');
  });

  it('colors planner and executor levels independently with muted slash, and degrades cleanly for NO_COLOR, explicit fg, brackets, and powerline', async () => {
    const homeDir = createTempDir('xsl-agy-orch-colors-');
    const cacheDir = path.join(homeDir, 'cache');
    const env = { HOME: homeDir };
    writeAgySettings(homeDir, {
      orchestrator: {
        planner: 'Gemini Neon (XHigh)',
        executor: 'Gemini Helium (Medium)',
      },
    });

    const payload = {
      product: 'antigravity',
      conversation_id: 'orch-color',
      model: {
        id: 'gemini-pro-orchestrator-neon',
        display_name: 'Orchestrator (Neon)',
      },
    };

    const theme = getTheme(createDefaultConfig().theme);
    const dangerCode = ansiColorCode('danger', false, 3, theme);
    const mutedCode = ansiColorCode('muted', false, 3, theme);
    const infoCode = ansiColorCode('info', false, 3, theme);

    // 1. Truecolor dual levelColors with brackets
    const coloredRes = await runPipeline(payload, {
      harness: 'agy',
      config: makeEffortConfig({ effortBrackets: '()', effortLevelColors: true }),
      cacheDir,
      env,
      terminalWidth: 120,
    });
    expect(coloredRes.plain).toBe('Orchestrator (Neon) (xhigh/medium)');
    expect(stripAnsiCodes(coloredRes.ansi).trim()).toBe('Orchestrator (Neon) (xhigh/medium)');
    expect(coloredRes.ansi).toContain(
      `${mutedCode}(${dangerCode}xhigh${mutedCode}/${infoCode}medium${mutedCode})`,
    );

    // 2. Powerline mode preserves continuous pill background (no mid-segment SGR reset)
    const powerlineRes = await runPipeline(payload, {
      harness: 'agy',
      config: makeEffortConfig({ effortLevelColors: true, powerline: true }),
      cacheDir,
      env,
      terminalWidth: 120,
    });
    expect(powerlineRes.ansi).toContain(`${dangerCode}xhigh${mutedCode}/${infoCode}medium`);
    expect(powerlineRes.ansi).not.toContain(`xhigh\u001B[0m/`);

    // 3. NO_COLOR / colorLevel: none degrades cleanly with zero ANSI escapes
    const noColorRes = await runPipeline(payload, {
      harness: 'agy',
      config: makeEffortConfig({ effortLevelColors: true }),
      cacheDir,
      env,
      terminalWidth: 120,
      colorLevel: 0,
    });
    expect(noColorRes.ansi).not.toContain('\u001B[');
    expect(noColorRes.ansi.trim()).toBe('Orchestrator (Neon) xhigh/medium');

    // 4. Explicit widget fg overrides dual levelColors
    const explicitFgRes = await runPipeline(payload, {
      harness: 'agy',
      config: makeEffortConfig({ effortLevelColors: true, effortFg: '#123456' }),
      cacheDir,
      env,
      terminalWidth: 120,
    });
    const customFgCode = ansiColorCode('#123456', false, 3, theme);
    expect(explicitFgRes.ansi).toContain(customFgCode);
    expect(explicitFgRes.ansi).not.toContain(`${dangerCode}xhigh${mutedCode}/`);
  });

  it('supports standalone enrichAgyOrchestratorEffort calls directly', async () => {
    const homeDir = createTempDir('xsl-agy-orch-standalone-');
    const transcriptPath = path.join(homeDir, 'standalone.jsonl');
    writeTranscript(transcriptPath, [
      {
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-neon-xhigh',
        created_at: '2026-12-27T09:00:01Z',
      },
      {
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-neon-low',
        created_at: '2026-12-27T09:00:05Z',
      },
    ]);

    const enriched = await enrichAgyOrchestratorEffort(
      {
        harness: { id: 'agy', displayName: 'AGY' },
        session: { id: 'standalone-1', transcriptPath },
        model: { id: 'gemini-pro-orchestrator-neon', displayName: 'Orchestrator (Neon)' },
        workspace: { cwd: homeDir },
        terminal: { width: 120, colorLevel: 3 },
        rawPayload: {},
      },
      { homeDir },
    );

    expect(enriched.session.effort).toBe('xhigh/low');
    expect(enriched.model?.reasoningEffort).toBe('xhigh/low');
  });
});
