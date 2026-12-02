import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDefaultConfig } from '../src/config/defaults.js';
import {
  importCcstatuslineFromFile,
  importCcstatuslineObject,
} from '../src/config/import-ccstatusline.js';
import { runImportCommand } from '../src/commands/import-cmd.js';
import { StatuslineConfigSchema, type StatuslineConfig } from '../src/config/schema.js';
import { loadConfigSafe, resolveConfigForHarness, saveConfig } from '../src/config/store.js';

let tempDir = '';

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xsl-config-import-test-'));
});

afterEach(() => {
  if (tempDir && fs.existsSync(tempDir)) {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

describe('importCcstatuslineObject', () => {
  it('imports a v1 flat widgets config with colors, merge modes, and custom widgets', () => {
    const v1 = {
      version: 1,
      colorLevel: 2,
      defaultSeparator: ' | ',
      defaultPadding: '  ',
      globalBold: true,
      overrideForegroundColor: 'hex:#cdd6f4',
      overrideBackgroundColor: 'hex:1e1e2e',
      widgets: [
        {
          id: 'w1',
          type: 'model',
          color: 'hex:89b4fa',
          backgroundColor: 'hex:#313244',
          bold: true,
          rawValue: true,
          merge: true,
        },
        {
          type: 'current-working-dir',
          color: 'cyan',
          merge: 'no-padding',
          metadata: { fishStyle: true },
        },
        {
          type: 'custom-text',
          customText: '🚀 Dev',
        },
        {
          type: 'custom-command',
          commandPath: 'git rev-parse --short HEAD',
          timeout: 2500,
          preserveColors: true,
          maxWidth: 20,
        },
      ],
    };

    const result = importCcstatuslineObject(v1);

    expect(result.sourceVersion).toBe(1);
    expect(result.mappedWidgets).toBe(4);
    expect(result.skippedWidgets).toBe(0);
    expect(result.warnings).toEqual([]);

    expect(result.config.colorLevel).toBe('256');
    expect(result.config.defaultSeparator).toBe(' | ');
    expect(result.config.defaultPadding).toBe('  ');
    expect(result.config.globalBold).toBe(true);
    expect(result.config.globalFg).toBe('#cdd6f4');
    expect(result.config.globalBg).toBe('#1e1e2e');

    expect(result.config.lines).toHaveLength(1);
    expect(result.config.lines[0]).toEqual([
      {
        id: 'w1',
        type: 'model',
        fg: '#89b4fa',
        bg: '#313244',
        bold: true,
        rawValue: true,
        merge: 'merge',
      },
      {
        id: '2',
        type: 'cwd',
        fg: 'cyan',
        merge: 'merge-no-pad',
        format: 'fish',
        metadata: { fishStyle: true },
      },
      {
        id: '3',
        type: 'custom-text',
        text: '🚀 Dev',
      },
      {
        id: '4',
        type: 'custom-command',
        command: 'git rev-parse --short HEAD',
        timeoutMs: 2500,
        preserveColors: true,
        maxWidth: 20,
      },
    ]);
  });

  it('imports a v2/v3 multi-line config with powerline styles, caps, theme aliases, and widget remapping', () => {
    const v3 = {
      version: 3,
      colorLevel: '24bit',
      flexMode: 'full-until-compact',
      powerline: {
        enabled: true,
        separators: ['\uE0B4'], // round
        startCaps: ['\uE0B6'],
        endCaps: ['\uE0B4'],
        autoAlign: true,
        continueThemeAcrossLines: true,
        theme: 'tokyonight',
      },
      lines: [
        [
          { id: 'a', type: 'model' },
          { id: 'b', type: 'context-percentage-usable' },
          { id: 'c', type: 'flex-separator' },
          { id: 'd', type: 'block-timer' },
          { id: 'e', type: 'session-cost' },
        ],
        [
          { id: 'f', type: 'current-working-dir', metadata: { segments: 1 } },
          { id: 'g', type: 'git-branch' },
          { id: 'h', type: 'git-changes' },
          { id: 'i', type: 'vim-mode' },
        ],
      ],
    };

    const result = importCcstatuslineObject(v3);

    expect(result.sourceVersion).toBe(3);
    expect(result.mappedWidgets).toBe(9);
    expect(result.skippedWidgets).toBe(0);
    expect(result.warnings).toEqual([
      'Mapped ccstatusline widget "block-timer" to "rate-limit-5h" with showReset enabled.',
    ]);

    expect(result.config.colorLevel).toBe('truecolor');
    expect(result.config.flexMode).toBe('full-until-compact');
    expect(result.config.theme).toBe('tokyo-night');
    expect(result.config.powerline).toEqual({
      enabled: true,
      style: 'round',
      startCap: '\uE0B6',
      endCap: '\uE0B4',
      autoAlign: true,
      continueThemeAcrossLines: true,
    });

    expect(result.config.lines).toHaveLength(2);
    expect(result.config.lines[0]![1]!.type).toBe('context-usable');
    expect(result.config.lines[0]![3]).toMatchObject({
      id: 'd',
      type: 'rate-limit-5h',
      showReset: true,
    });
    expect(result.config.lines[1]![0]).toMatchObject({
      id: 'f',
      type: 'cwd',
      format: 'basename',
    });
  });

  it('infers slant, thin, arrow, and none powerline styles from separators', () => {
    const makeWithSep = (separators: string[]) =>
      importCcstatuslineObject({
        version: 2,
        powerline: { enabled: true, separators },
        lines: [[{ type: 'model' }]],
      }).config.powerline;

    expect(makeWithSep(['\uE0B8']).style).toBe('slant');
    expect(makeWithSep(['\uE0B1']).style).toBe('thin');
    expect(makeWithSep(['\uE0B0']).style).toBe('arrow');
    expect(makeWithSep(['']).style).toBe('none');
  });

  it('records clear warnings for unknown widgets, unrecognized options, and falls back to default layout when empty', () => {
    const raw = {
      colorLevel: 'bogus-level',
      flexMode: 'unknown-flex',
      powerline: {
        enabled: false,
        theme: 'nonexistent-theme',
      },
      lines: [
        'not-an-array',
        [
          null,
          { id: 'missing-type' },
          { id: 'u1', type: 'unknown-fancy-widget' },
          { id: 'u2', type: 'another-unknown' },
        ],
      ],
    };

    const result = importCcstatuslineObject(raw);

    expect(result.sourceVersion).toBe('unknown');
    expect(result.mappedWidgets).toBe(0);
    expect(result.skippedWidgets).toBe(4);
    expect(result.config.powerline.enabled).toBe(false);
    // Kept default layout because no widgets mapped
    expect(result.config.lines).toEqual(createDefaultConfig().lines);

    expect(result.warnings).toEqual(
      expect.arrayContaining([
        expect.stringContaining('colorLevel "bogus-level"'),
        expect.stringContaining('flexMode "unknown-flex"'),
        expect.stringContaining('theme "nonexistent-theme"'),
        expect.stringContaining('non-array line at index 0'),
        expect.stringContaining('non-object widget'),
        expect.stringContaining('without a "type"'),
        expect.stringContaining('unknown-fancy-widget'),
        expect.stringContaining('another-unknown'),
        expect.stringContaining('kept default layout'),
      ]),
    );
  });

  it('throws on non-object input and handles importCcstatuslineFromFile edge cases', () => {
    expect(() => importCcstatuslineObject(null)).toThrow(/top-level JSON object/);
    expect(() => importCcstatuslineObject([])).toThrow(/top-level JSON object/);

    const missingPath = path.join(tempDir, 'does-not-exist.json');
    expect(() => importCcstatuslineFromFile(missingPath)).toThrow(/not found/);

    const malformedPath = path.join(tempDir, 'malformed.json');
    fs.writeFileSync(malformedPath, '{ invalid', 'utf8');
    expect(() => importCcstatuslineFromFile(malformedPath)).toThrow(/Failed to parse/);

    const validPath = path.join(tempDir, 'ccstatusline.json');
    fs.writeFileSync(
      validPath,
      JSON.stringify({
        version: 2,
        lines: [[{ type: 'model' }, { type: 'tokens-total' }]],
      }),
      'utf8',
    );
    const imported = importCcstatuslineFromFile(validPath);
    expect(imported.sourceVersion).toBe(2);
    expect(imported.mappedWidgets).toBe(2);
  });

  it('maps extended ccstatusline and agystatusline widget aliases accurately', () => {
    const raw = {
      version: 3,
      lines: [
        [
          { type: 'output-speed' },
          { type: 'input-speed' },
          { type: 'total-speed' },
          { type: 'cache-hit-rate' },
          { type: 'cache-timer' },
          { type: 'five-hour-usage' },
          { type: 'seven-day-usage' },
          { type: 'block-reset-timer' },
          { type: 'weekly-limit-timer' },
          { type: 'output-style' },
          { type: 'git-pr' },
          { type: 'git-origin-owner-repo' },
          { type: 'sandbox-status' },
          { type: 'subagents' },
          { type: 'cycle-mode' },
          { type: 'ai-credits' },
          { type: 'session-cost-rate' },
          { type: 'turn-count' },
          { type: 'tool-confirmation' },
          { type: 'thinking-effort' },
          { type: 'model-effort' },
        ],
      ],
    };

    const result = importCcstatuslineObject(raw);
    expect(result.mappedWidgets).toBe(21);
    expect(result.skippedWidgets).toBe(0);
    expect(result.warnings).toEqual([]);

    const widgets = result.config.lines[0]!;
    expect(widgets[0]).toMatchObject({ type: 'token-speed', mode: 'output' });
    expect(widgets[1]).toMatchObject({ type: 'token-speed', mode: 'input' });
    expect(widgets[2]).toMatchObject({ type: 'token-speed', mode: 'total' });
    expect(widgets[3]!.type).toBe('cache-rate');
    expect(widgets[4]!.type).toBe('cache-timer');
    expect(widgets[5]!.type).toBe('rate-limit-5h');
    expect(widgets[6]!.type).toBe('rate-limit-weekly');
    expect(widgets[7]).toMatchObject({ type: 'rate-limit-5h', showReset: true, showPace: true });
    expect(widgets[8]).toMatchObject({
      type: 'rate-limit-weekly',
      showReset: true,
      showPace: true,
    });
    expect(widgets[9]!.type).toBe('output-style');
    expect(widgets[10]!.type).toBe('pr-status');
    expect(widgets[11]!.type).toBe('git-remote');
    expect(widgets[12]!.type).toBe('sandbox');
    expect(widgets[13]!.type).toBe('subagents');
    expect(widgets[14]!.type).toBe('cycle-mode');
    expect(widgets[15]!.type).toBe('ai-credits');
    expect(widgets[16]!.type).toBe('cost-rate');
    expect(widgets[17]!.type).toBe('turn-count');
    expect(widgets[18]!.type).toBe('tool-confirmation');
    expect(widgets[19]!.type).toBe('effort');
    expect(widgets[20]!.type).toBe('effort');
  });
});

describe('config store & resolveConfigForHarness', () => {
  it('merges harness overrides immutably, handles partial powerline/codex merges, and slices maxLines', () => {
    const config = createDefaultConfig();
    config.codex = { mode: 'mcp', maxItems: 8, compact: false };
    config.overrides = {
      agy: {
        theme: 'tokyo-night',
        globalBold: true,
        powerline: { style: 'round' },
      },
      codex: {
        powerline: { enabled: false },
        maxLines: 1,
        codex: { compact: true },
      },
      grok: {
        lines: [
          [
            { id: 'g1', type: 'model' },
            { id: 'g2', type: 'turn-timer' },
          ],
        ],
      },
    };

    const snapshotBefore = structuredClone(config);

    // Claude uses global defaults
    const claudeResolved = resolveConfigForHarness(config, 'claude');
    expect(claudeResolved.activeHarness).toBe('claude');
    expect(claudeResolved.theme).toBe('catppuccin-mocha');
    expect(claudeResolved.powerline.enabled).toBe(true);
    expect(claudeResolved.lines).toHaveLength(2);

    // AGY merges partial powerline while keeping inherited powerline.enabled=true
    const agyResolved = resolveConfigForHarness(config, 'agy');
    expect(agyResolved.activeHarness).toBe('agy');
    expect(agyResolved.theme).toBe('tokyo-night');
    expect(agyResolved.globalBold).toBe(true);
    expect(agyResolved.powerline.enabled).toBe(true);
    expect(agyResolved.powerline.style).toBe('round');

    // Codex disables powerline, slices lines to maxLines=1, and partial-merges codex options
    const codexResolved = resolveConfigForHarness(config, 'codex');
    expect(codexResolved.activeHarness).toBe('codex');
    expect(codexResolved.powerline.enabled).toBe(false);
    expect(codexResolved.powerline.style).toBe('arrow');
    expect(codexResolved.maxLines).toBe(1);
    expect(codexResolved.lines).toHaveLength(1);
    expect(codexResolved.codex).toEqual({
      mode: 'mcp',
      maxItems: 8,
      compact: true,
    });

    // Grok uses overridden lines
    const grokResolved = resolveConfigForHarness(config, 'grok');
    expect(grokResolved.lines).toEqual([
      [
        { id: 'g1', type: 'model' },
        { id: 'g2', type: 'turn-timer' },
      ],
    ]);

    // Mutating resolved output must not mutate original config
    grokResolved.lines[0]![0]!.fg = '#ff0000';
    expect(config).toEqual(snapshotBefore);
  });

  it('safely loads missing/corrupted configs and saves atomically with optional .bak backup', () => {
    const configPath = path.join(tempDir, 'xstatusline', 'settings.json');

    // Missing config returns defaults cleanly
    const missing = loadConfigSafe({ configPath });
    expect(missing.exists).toBe(false);
    expect(missing.warnings).toEqual([]);
    expect(missing.config).toEqual(createDefaultConfig());

    // Save config + verify round-trip
    const custom = createDefaultConfig();
    custom.theme = 'nord';
    const save1 = saveConfig(custom, { configPath, backup: true });
    expect(save1.path).toBe(configPath);
    expect(save1.backupPath).toBeUndefined();

    // Save again with backup: true creates .bak
    custom.theme = 'dracula';
    const save2 = saveConfig(custom, { configPath, backup: true });
    expect(save2.backupPath).toBeTruthy();
    expect(JSON.parse(fs.readFileSync(save2.backupPath!, 'utf8')).theme).toBe('nord');

    const loaded = loadConfigSafe({ configPath });
    expect(loaded.exists).toBe(true);
    expect(loaded.warnings).toEqual([]);
    expect(loaded.config.theme).toBe('dracula');

    // Corrupted JSON falls back to defaults with warning
    fs.writeFileSync(configPath, '{ bad json', 'utf8');
    const broken = loadConfigSafe({ configPath });
    expect(broken.exists).toBe(true);
    expect(broken.warnings[0]).toMatch(/Invalid JSON/);
    expect(broken.config).toEqual(createDefaultConfig());

    // Schema-invalid JSON falls back to defaults with warning
    fs.writeFileSync(configPath, JSON.stringify({ version: 1, theme: 'not-a-real-theme' }), 'utf8');
    const invalidSchema = loadConfigSafe({ configPath });
    expect(invalidSchema.exists).toBe(true);
    expect(invalidSchema.warnings[0]).toMatch(/Invalid config schema/);
    expect(invalidSchema.config).toEqual(createDefaultConfig());

    // Explicitly cleared overrides: {} persists across reloads without re-injecting default codex override
    const cleared = createDefaultConfig();
    cleared.overrides = {};
    saveConfig(cleared, { configPath });
    const reloadedCleared = loadConfigSafe({ configPath });
    expect(reloadedCleared.config.overrides).toEqual({});
  });

  it('handles fractional/infinite ccstatusline limits, empty hex, style without separators, and powerline cap sync', () => {
    const edgeImported = importCcstatuslineObject({
      version: 3,
      powerline: { enabled: true, style: 'round' },
      lines: [
        [
          { id: '1', type: 'model', color: 'hex:', backgroundColor: 'hex:#' },
          {
            id: '2',
            type: 'custom-command',
            command: 'echo hi',
            maxWidth: 0.5,
            timeout: 0.25,
          },
          {
            id: '3',
            type: 'custom-command',
            command: 'echo ok',
            maxWidth: Number.POSITIVE_INFINITY,
            timeout: Number.POSITIVE_INFINITY,
          },
        ],
      ],
    });
    expect(edgeImported.config.powerline.style).toBe('round');
    expect(edgeImported.config.powerline.startCap).toBe('\uE0B6');
    expect(edgeImported.config.powerline.endCap).toBe('\uE0B4');
    expect(edgeImported.config.lines[0]![0]!.fg).toBeUndefined();
    expect(edgeImported.config.lines[0]![0]!.bg).toBeUndefined();
    expect(edgeImported.config.lines[0]![1]!.maxWidth).toBeUndefined();
    expect(edgeImported.config.lines[0]![1]!.timeoutMs).toBeUndefined();
    expect(edgeImported.config.lines[0]![2]!.maxWidth).toBeUndefined();
    expect(edgeImported.config.lines[0]![2]!.timeoutMs).toBeUndefined();

    // resolveConfigForHarness syncs default caps when switching style, while preserving explicit empty caps
    const cfg = createDefaultConfig();
    cfg.overrides.agy = { powerline: { style: 'round' } };
    const agySynced = resolveConfigForHarness(cfg, 'agy');
    expect(agySynced.powerline.startCap).toBe('\uE0B6');
    expect(agySynced.powerline.endCap).toBe('\uE0B4');

    const explicitNoCaps = createDefaultConfig();
    explicitNoCaps.powerline.startCap = '';
    explicitNoCaps.powerline.endCap = '';
    explicitNoCaps.overrides.agy = { powerline: { style: 'round' } };
    const agyKeptEmpty = resolveConfigForHarness(explicitNoCaps, 'agy');
    expect(agyKeptEmpty.powerline.startCap).toBe('');
    expect(agyKeptEmpty.powerline.endCap).toBe('');
  });

  it('preserves sparse harness powerline/codex overrides without injecting defaults in Zod v4', () => {
    const parsed: StatuslineConfig = StatuslineConfigSchema.parse({
      version: 1,
      powerline: { enabled: false, style: 'arrow' },
      codex: { mode: 'legacy', maxItems: 6, compact: false },
      overrides: {
        agy: { powerline: { style: 'round' } },
        codex: { codex: { compact: true } },
      },
    });

    // Omitted override fields must remain undefined rather than receiving schema defaults
    expect(parsed.overrides.agy?.powerline).toEqual({ style: 'round' });
    expect(parsed.overrides.codex?.codex).toEqual({ compact: true });

    const agyResolved = resolveConfigForHarness(parsed, 'agy');
    expect(agyResolved.powerline.enabled).toBe(false);
    expect(agyResolved.powerline.style).toBe('round');
    expect(agyResolved.powerline.startCap).toBe('\uE0B6');
    expect(agyResolved.powerline.endCap).toBe('\uE0B4');

    const codexResolved = resolveConfigForHarness(parsed, 'codex');
    expect(codexResolved.codex).toEqual({ mode: 'legacy', maxItems: 6, compact: true });
  });
});

describe('import-cmd CLI handler', () => {
  it('supports --dry-run, refuses overwrite without --force, creates .bak with --force, and prints warnings', async () => {
    const srcPath = path.join(tempDir, 'ccstatusline-settings.json');
    const outPath = path.join(tempDir, 'xsl', 'settings.json');
    fs.writeFileSync(
      srcPath,
      JSON.stringify({
        version: 3,
        powerline: { enabled: true, theme: 'dracula', separators: ['\uE0B4'] },
        lines: [[{ type: 'model' }, { type: 'block-timer' }, { type: 'mystery-widget' }]],
      }),
      'utf8',
    );

    let out = '';
    let err = '';
    const io = {
      stdout: (s: string) => {
        out += s;
      },
      stderr: (s: string) => {
        err += s;
      },
      isTTY: false,
      env: { NO_COLOR: '1' },
    };

    // Dry-run does not write target file and prints warnings
    const dryCode = await runImportCommand(
      ['--from', 'ccstatusline', '--path', srcPath, '--output', outPath, '--dry-run'],
      io,
    );
    expect(dryCode).toBe(0);
    expect(err).toBe('');
    expect(out).toContain('Dry-run preview');
    expect(out).toContain('mystery-widget');
    expect(fs.existsSync(outPath)).toBe(false);

    // First import succeeds when target does not exist
    out = '';
    const firstCode = await runImportCommand(
      ['--from', 'ccstatusline', '--path', srcPath, '--output', outPath],
      io,
    );
    expect(firstCode).toBe(0);
    expect(fs.existsSync(outPath)).toBe(true);
    expect(JSON.parse(fs.readFileSync(outPath, 'utf8')).theme).toBe('dracula');

    // Second import without --force refuses overwrite
    err = '';
    const refusedCode = await runImportCommand(
      ['--from', 'ccstatusline', '--path', srcPath, '--output', outPath],
      io,
    );
    expect(refusedCode).toBe(1);
    expect(err).toContain('--force');

    // Import with --force overwrites and creates .bak backup
    out = '';
    const forcedCode = await runImportCommand(
      ['--from', 'ccstatusline', '--path', srcPath, '--output', outPath, '--force', '--json'],
      io,
    );
    expect(forcedCode).toBe(0);
    const jsonOut = JSON.parse(out) as {
      ok: boolean;
      backupPath?: string;
      mappedWidgets: number;
      skippedWidgets: number;
      warnings: string[];
    };
    expect(jsonOut.ok).toBe(true);
    expect(jsonOut.backupPath).toBeTruthy();
    expect(fs.existsSync(jsonOut.backupPath!)).toBe(true);
    expect(jsonOut.mappedWidgets).toBe(2);
    expect(jsonOut.skippedWidgets).toBe(1);
    expect(jsonOut.warnings.length).toBeGreaterThanOrEqual(2);
  });

  it('guards against Object.prototype keys, dangerous metadata keys, and non-regular/oversized ccstatusline files', () => {
    const raw = JSON.parse(
      '{"version":3,"powerline":{"style":"toString","theme":"valueOf"},"lines":[[{"type":"constructor"},{"type":"toString"},{"type":"model","metadata":{"__proto__":{"polluted":true},"constructor":{"bad":1},"safe":true}}]]}',
    ) as unknown;

    const imported = importCcstatuslineObject(raw);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(imported.mappedWidgets).toBe(1);
    expect(imported.skippedWidgets).toBe(2);
    expect(imported.config.powerline.style).toBe('arrow');
    expect(imported.config.lines[0]![0]!.metadata).toEqual({ safe: true });
    expect(Object.hasOwn(imported.config.lines[0]![0]!.metadata!, 'constructor')).toBe(false);

    // Reject directories and oversized files in importCcstatuslineFromFile
    expect(() => importCcstatuslineFromFile(tempDir)).toThrow(/directory/i);

    const hugeFile = path.join(tempDir, 'huge-cc.json');
    fs.writeFileSync(hugeFile, ' '.repeat(2 * 1024 * 1024 + 64), 'utf8');
    expect(() => importCcstatuslineFromFile(hugeFile)).toThrow(/exceeds maximum allowed size/i);

    if (process.platform !== 'win32' && fs.existsSync('/dev/null')) {
      expect(() => importCcstatuslineFromFile('/dev/null')).toThrow(/not a regular file/i);
    }
  });
});
