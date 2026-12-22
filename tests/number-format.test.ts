import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createDefaultConfig } from '../src/config/defaults.js';
import {
  StatuslineConfigSchema,
  WIDGET_TYPES,
  WidgetConfigSchema,
  type StatuslineConfig,
  type WidgetConfig,
} from '../src/config/schema.js';
import {
  loadConfigSafe,
  mergeRawWithDefaults,
  resolveConfigForHarness,
} from '../src/config/store.js';
import type { NormalizedStatusContext, WidgetContext } from '../src/core/types.js';
import { createSeparatorSegment } from '../src/render/ir.js';
import { ICON_STYLES, THEMES, THEME_IDS, getIconSet, getTheme } from '../src/render/themes.js';
import {
  buildWidgetSegment,
  formatCompactNumber,
  isEffectiveRawValue,
  resolveWidgetGlyph,
} from '../src/widgets/helpers.js';
import { formatMetricNumber, resolveNumberFormat } from '../src/widgets/number-format.js';
import { cwdWidget } from '../src/widgets/workspace.js';

function makeWidgetCtx(configPatch: Partial<StatuslineConfig> = {}): WidgetContext {
  const base = createDefaultConfig();
  const merged = resolveConfigForHarness({ ...base, ...configPatch }, 'claude');
  const status: NormalizedStatusContext = {
    harness: { id: 'claude', displayName: 'Claude Code' },
    session: {},
    workspace: { cwd: '/tmp/project' },
    terminal: { width: 120, colorLevel: 3 },
    rawPayload: {},
  };
  return {
    status,
    config: merged,
    theme: getTheme(merged.theme),
    icons: getIconSet(merged.iconStyle),
    now: 1_700_000_000_000,
  };
}

describe('resolveNumberFormat & formatMetricNumber', () => {
  it('resolves kind-specific baseline defaults', () => {
    expect(resolveNumberFormat('token')).toEqual({ style: 'compact', decimals: 1 });
    expect(resolveNumberFormat('speed')).toEqual({ style: 'precise', decimals: 1 });
    expect(resolveNumberFormat('percent')).toEqual({ style: 'whole', decimals: 0 });
    expect(resolveNumberFormat('memory')).toEqual({ style: 'compact', decimals: 1 });
    expect(resolveNumberFormat('cost')).toEqual({ style: 'precise', decimals: 2 });
  });

  it('enforces global-over-widget precedence and falls back cleanly', () => {
    const widget = { numberFormat: { style: 'compact' as const, decimals: 2 } };
    const global = {
      numberFormat: {
        token: { style: 'precise' as const, decimals: 1 },
        cost: { style: 'whole' as const },
      },
    };

    // Global overrides both style and decimals for token
    expect(resolveNumberFormat('token', widget, global)).toEqual({
      style: 'precise',
      decimals: 1,
    });
    // Global 'whole' forces 0 decimals even when widget specifies decimals: 2
    expect(resolveNumberFormat('cost', widget, global)).toEqual({
      style: 'whole',
      decimals: 0,
    });
    // Unrelated global kinds do not affect speed/memory/percent
    expect(resolveNumberFormat('memory', widget, global)).toEqual({
      style: 'compact',
      decimals: 2,
    });
    // Global decimals override combines with widget style when global omits style
    expect(
      resolveNumberFormat(
        'token',
        { numberFormat: { style: 'precise', decimals: 1 } },
        { numberFormat: { token: { decimals: 3 } } },
      ),
    ).toEqual({ style: 'precise', decimals: 3 });
    // Legacy widget precision applies to cost/speed when numberFormat.decimals is unset
    expect(resolveNumberFormat('cost', { precision: 4 })).toEqual({
      style: 'precise',
      decimals: 4,
    });
    expect(resolveNumberFormat('speed', { precision: 2 })).toEqual({
      style: 'precise',
      decimals: 2,
    });
  });

  it('formats token metrics across styles, decimals, and 999950..999999 -> 1.0M boundaries', () => {
    expect(formatMetricNumber(0, 'token')).toBe('0');
    expect(formatMetricNumber(-10, 'token')).toBe('0');
    expect(formatMetricNumber(Number.NaN, 'token')).toBe('0');
    expect(formatMetricNumber(842, 'token')).toBe('842');
    expect(formatMetricNumber(999, 'token')).toBe('999');
    expect(formatMetricNumber(999.6, 'token')).toBe('1k');
    expect(formatMetricNumber(12_000, 'token')).toBe('12k');
    expect(formatMetricNumber(12_500, 'token')).toBe('12.5k');
    expect(formatMetricNumber(200_000, 'token')).toBe('200k');
    expect(formatMetricNumber(1_000_000, 'token')).toBe('1M');
    expect(formatMetricNumber(1_100_000, 'token')).toBe('1.1M');
    expect(formatMetricNumber(1_500_000_000, 'token')).toBe('1.5B');

    // Precise style keeps trailing zeros and promotes 999,950..999,999 cleanly to 1.0M
    const precise = { numberFormat: { style: 'precise' as const } };
    expect(formatMetricNumber(12_000, 'token', precise)).toBe('12.0k');
    expect(formatMetricNumber(999_949, 'token', precise)).toBe('999.9k');
    expect(formatMetricNumber(999_950, 'token', precise)).toBe('1.0M');
    expect(formatMetricNumber(999_975, 'token', precise)).toBe('1.0M');
    expect(formatMetricNumber(999_999, 'token', precise)).toBe('1.0M');
    expect(formatMetricNumber(1_000_000, 'token', precise)).toBe('1.0M');
    expect(formatMetricNumber(999_950_000, 'token', precise)).toBe('1.0B');

    // Compact & whole styles promote without ever producing 1000k / 1000.0k
    expect(formatMetricNumber(999_950, 'token')).toBe('1M');
    expect(formatMetricNumber(999_999, 'token')).toBe('1M');
    expect(formatMetricNumber(999_500, 'token', { numberFormat: { style: 'whole' } })).toBe('1M');
    expect(formatMetricNumber(12_600, 'token', { numberFormat: { style: 'whole' } })).toBe('13k');

    // Explicit decimals 0..6
    expect(
      formatMetricNumber(1_234_567, 'token', { numberFormat: { style: 'precise', decimals: 3 } }),
    ).toBe('1.235M');
    expect(
      formatMetricNumber(1_200_000, 'token', { numberFormat: { style: 'compact', decimals: 6 } }),
    ).toBe('1.2M');
    expect(
      formatMetricNumber(999_995, 'token', { numberFormat: { style: 'precise', decimals: 2 } }),
    ).toBe('1.00M');
  });

  it('formats speed, percent, memory, and cost metrics cleanly', () => {
    // Speed
    expect(formatMetricNumber(0, 'speed')).toBe('0.0');
    expect(formatMetricNumber(48.2, 'speed')).toBe('48.2');
    expect(formatMetricNumber(48, 'speed', { numberFormat: { style: 'compact' } })).toBe('48');
    expect(formatMetricNumber(48.6, 'speed', { numberFormat: { style: 'whole' } })).toBe('49');

    // Percent
    expect(formatMetricNumber(42.4, 'percent')).toBe('42%');
    expect(formatMetricNumber(42, 'percent', { numberFormat: { style: 'precise' } })).toBe('42.0%');
    expect(formatMetricNumber(42.5, 'percent', { numberFormat: { style: 'compact' } })).toBe(
      '42.5%',
    );
    expect(formatMetricNumber(42, 'percent', { numberFormat: { style: 'compact' } })).toBe('42%');
    expect(formatMetricNumber(42.56, 'percent', { numberFormat: { decimals: 2 } })).toBe('42.56%');

    // Memory (binary 1024 units + rollover promotion)
    const KiB = 1024;
    const MiB = KiB * 1024;
    const GiB = MiB * 1024;
    const TiB = GiB * 1024;
    expect(formatMetricNumber(0, 'memory')).toBe('0B');
    expect(formatMetricNumber(512, 'memory')).toBe('512B');
    expect(formatMetricNumber(KiB, 'memory')).toBe('1KB');
    expect(formatMetricNumber(512 * MiB, 'memory')).toBe('512MB');
    expect(formatMetricNumber(8.5 * GiB, 'memory')).toBe('8.5GB');
    expect(formatMetricNumber(16 * GiB, 'memory', { numberFormat: { style: 'precise' } })).toBe(
      '16.0GB',
    );
    expect(
      formatMetricNumber(1023.96 * MiB, 'memory', { numberFormat: { style: 'precise' } }),
    ).toBe('1.0GB');
    expect(formatMetricNumber(1.5 * TiB, 'memory')).toBe('1.5TB');

    // Cost
    expect(formatMetricNumber(1.2, 'cost')).toBe('$1.20');
    expect(formatMetricNumber(0.18, 'cost')).toBe('$0.18');
    expect(formatMetricNumber(1.2, 'cost', { numberFormat: { style: 'compact' } })).toBe('$1.2');
    expect(formatMetricNumber(2, 'cost', { numberFormat: { style: 'compact' } })).toBe('$2');
    expect(formatMetricNumber(1.6, 'cost', { numberFormat: { style: 'whole' } })).toBe('$2');
    expect(
      formatMetricNumber(1.2345, 'cost', { numberFormat: { style: 'precise', decimals: 4 } }),
    ).toBe('$1.2345');
    expect(formatMetricNumber(12.5, 'cost', undefined, undefined, { currencySymbol: '€' })).toBe(
      '€12.50',
    );
  });

  it('clamps out-of-range decimal counts safely to 0..6', () => {
    expect(
      resolveNumberFormat('cost', { numberFormat: { style: 'precise', decimals: 99 } }),
    ).toEqual({ style: 'precise', decimals: 6 });
    expect(
      resolveNumberFormat('cost', { numberFormat: { style: 'precise', decimals: -3 } }),
    ).toEqual({ style: 'precise', decimals: 0 });
  });
});

describe('helpers: buildWidgetSegment, minimalistMode, glyph, dim, excludeFromAutoAlign, formatCompactNumber', () => {
  it('fixes 999.5+ and 999_950..999_999 boundary rounding in formatCompactNumber', () => {
    expect(formatCompactNumber(999)).toBe('999');
    expect(formatCompactNumber(999.6)).toBe('1k');
    expect(formatCompactNumber(999_499)).toBe('999k');
    expect(formatCompactNumber(999_500)).toBe('1M');
    expect(formatCompactNumber(999_950)).toBe('1M');
    expect(formatCompactNumber(999_999)).toBe('1M');
    expect(formatCompactNumber(1_250_000)).toBe('1.25M');
    expect(formatCompactNumber(999_500_000)).toBe('1B');
  });

  it('forces effective rawValue in minimalistMode and applies glyph, dim parens, and excludeFromAutoAlign', () => {
    const normalCtx = makeWidgetCtx();
    const minCtx = makeWidgetCtx({ minimalistMode: true });

    const wc: WidgetConfig = {
      id: 'w1',
      type: 'cwd',
      label: 'DIR:',
      glyph: '🏠',
      dim: 'parens',
      excludeFromAutoAlign: true,
    };

    expect(isEffectiveRawValue(wc, normalCtx)).toBe(false);
    expect(isEffectiveRawValue(wc, minCtx)).toBe(true);
    expect(resolveWidgetGlyph(wc, '📂')).toBe('🏠');
    expect(resolveWidgetGlyph({ glyph: '' }, '📂')).toBe('');
    expect(resolveWidgetGlyph({}, '📂')).toBe('📂');

    // Normal mode: glyph replaces icon, label applies, dim & excludeFromAutoAlign propagate
    const segNormal = buildWidgetSegment(wc, normalCtx, {
      text: '~/proj (main)',
      rawText: '~/proj',
      icon: '📂',
      defaultPriority: 88,
    });
    expect(segNormal?.text).toBe('DIR: 🏠 ~/proj (main)');
    expect(segNormal?.dim).toBe('parens');
    expect(segNormal?.excludeFromAutoAlign).toBe(true);

    // Glyph suppression with empty string
    const segNoGlyph = buildWidgetSegment({ id: 'w2', type: 'cwd', glyph: '' }, normalCtx, {
      text: '~/proj',
      icon: '📂',
      defaultPriority: 88,
    });
    expect(segNoGlyph?.text).toBe('~/proj');

    // Direct glyph prepend when caller does not pass `icon`, without duplicating if already present
    const segDirectGlyph = buildWidgetSegment(
      { id: 'w3', type: 'custom-text', glyph: '★' },
      normalCtx,
      { text: 'hello', defaultPriority: 50 },
    );
    expect(segDirectGlyph?.text).toBe('★ hello');
    const segAlreadyPrefixed = buildWidgetSegment(
      { id: 'w4', type: 'custom-text', glyph: '★' },
      normalCtx,
      { text: '★ hello', defaultPriority: 50 },
    );
    expect(segAlreadyPrefixed?.text).toBe('★ hello');

    // Minimalist mode forces rawText, suppresses icon/glyph and label
    const segMin = buildWidgetSegment(wc, minCtx, {
      text: '~/proj (main)',
      rawText: '~/proj',
      icon: '📂',
      defaultPriority: 88,
    });
    expect(segMin?.text).toBe('~/proj');
    expect(segMin?.dim).toBe('parens');
    expect(segMin?.excludeFromAutoAlign).toBe(true);

    // Separator supports dim: 'parens'
    const sep = createSeparatorSegment('sep1', ' | ', { dim: 'parens' });
    expect(sep.dim).toBe('parens');

    // cwd clickable: 'zed' produces a zed://file OSC 8 URL
    const zedSeg = cwdWidget.render({ id: 'cwd-zed', type: 'cwd', clickable: 'zed' }, normalCtx);
    expect(zedSeg && 'linkUrl' in zedSeg ? zedSeg.linkUrl : undefined).toMatch(
      /^zed:\/\/file\/.*\/project$/,
    );
  });
});

describe('Phase 1 foundation: schema, store hasError/threading, and themes/icons', () => {
  it('validates new schema fields while keeping version: 1 and 76 widget types intact', () => {
    expect(WIDGET_TYPES.length).toBe(76);

    const parsedWidget = WidgetConfigSchema.parse({
      id: 'w1',
      type: 'cwd',
      dim: 'parens',
      clickable: 'zed',
      glyph: '📁',
      excludeFromAutoAlign: true,
      numberFormat: { style: 'precise', decimals: 2 },
      brackets: '[]',
      levelColors: { high: 'warn', max: 'danger' },
      timeFormat: '24h',
      length: 'full',
      windowSeconds: 300,
      segments: 3,
      hideStates: ['idle'],
    });
    expect(parsedWidget.dim).toBe('parens');
    expect(parsedWidget.clickable).toBe('zed');
    expect(parsedWidget.length).toBe('full');

    const parsedConfig = StatuslineConfigSchema.parse({
      version: 1,
      theme: 'nord-aurora',
      minimalistMode: true,
      defaultPaddingSide: 'left',
      inheritSeparatorColors: true,
      numberFormat: { token: { style: 'precise', decimals: 1 } },
      cache: { gitTtlSeconds: 0, customCommandTtlSeconds: 10, terminalWidthTtlSeconds: 2 },
      overrides: {
        claude: {
          minimalistMode: false,
          defaultPaddingSide: 'right',
          inheritSeparatorColors: false,
          numberFormat: { token: { decimals: 2 }, cost: { style: 'whole' } },
          cache: { gitTtlSeconds: 5 },
        },
      },
    });
    expect(parsedConfig.version).toBe(1);
    expect(parsedConfig.theme).toBe('nord-aurora');

    const resolvedClaude = resolveConfigForHarness(parsedConfig, 'claude');
    expect(resolvedClaude.minimalistMode).toBe(false);
    expect(resolvedClaude.defaultPaddingSide).toBe('right');
    expect(resolvedClaude.inheritSeparatorColors).toBe(false);
    expect(resolvedClaude.numberFormat).toEqual({
      token: { style: 'precise', decimals: 2 },
      cost: { style: 'whole' },
    });
    expect(resolvedClaude.cache).toEqual({
      gitTtlSeconds: 5,
      customCommandTtlSeconds: 10,
      terminalWidthTtlSeconds: 2,
    });

    const mergedRaw = mergeRawWithDefaults({
      theme: 'monokai',
      minimalistMode: true,
      defaultPaddingSide: 'both',
      inheritSeparatorColors: true,
      numberFormat: { percent: { style: 'precise' } },
      cache: { gitTtlSeconds: 0 },
    });
    expect(mergedRaw.minimalistMode).toBe(true);
    expect(mergedRaw.defaultPaddingSide).toBe('both');
    expect(mergedRaw.inheritSeparatorColors).toBe(true);
    expect(mergedRaw.numberFormat).toEqual({ percent: { style: 'precise' } });
    expect(mergedRaw.cache).toEqual({ gitTtlSeconds: 0 });
  });

  it('sets hasError accurately in loadConfigSafe without overwriting corrupt files', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xsl-foundation-store-'));
    try {
      const missingPath = path.join(dir, 'missing.json');
      const missing = loadConfigSafe({ configPath: missingPath });
      expect(missing.exists).toBe(false);
      expect(missing.hasError).toBe(false);

      const corruptPath = path.join(dir, 'corrupt.json');
      const rawBroken = '{ "theme": "monokai", broken';
      fs.writeFileSync(corruptPath, rawBroken, 'utf8');
      const corrupt = loadConfigSafe({ configPath: corruptPath });
      expect(corrupt.exists).toBe(true);
      expect(corrupt.hasError).toBe(true);
      expect(corrupt.warnings.length).toBeGreaterThan(0);
      expect(fs.readFileSync(corruptPath, 'utf8')).toBe(rawBroken);

      const badSchemaPath = path.join(dir, 'bad-schema.json');
      const rawBadSchema = JSON.stringify({ theme: 'does-not-exist' });
      fs.writeFileSync(badSchemaPath, rawBadSchema, 'utf8');
      const badSchema = loadConfigSafe({ configPath: badSchemaPath });
      expect(badSchema.exists).toBe(true);
      expect(badSchema.hasError).toBe(true);
      expect(fs.readFileSync(badSchemaPath, 'utf8')).toBe(rawBadSchema);

      const validPath = path.join(dir, 'valid.json');
      fs.writeFileSync(validPath, JSON.stringify({ theme: 'one-dark' }), 'utf8');
      const valid = loadConfigSafe({ configPath: validPath });
      expect(valid.exists).toBe(true);
      expect(valid.hasError).toBe(false);
      expect(valid.config.theme).toBe('one-dark');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('provides all 11 themes and extended IconSet keys across all 5 styles with zero U+FE0F', () => {
    expect(THEME_IDS.length).toBe(11);
    for (const id of ['monokai', 'solarized', 'one-dark', 'nord-aurora'] as const) {
      expect(THEME_IDS).toContain(id);
      expect(THEMES[id].id).toBe(id);
    }

    const newIconKeys = [
      'sessionId',
      'activeAgent',
      'artifacts',
      'tasks',
      'queued',
      'profile',
      'skills',
      'voice',
      'remote',
      'serviceStatus',
      'exceeds200k',
      'compaction',
      'spendLimit',
      'addedDirs',
      'repoRoot',
      'sha',
      'ciPass',
      'ciFail',
      'ciPending',
      'fork',
      'revision',
      'memory',
      'width',
      'link',
      'agentReviewing',
      'agentError',
    ] as const;

    for (const style of ICON_STYLES) {
      const icons = getIconSet(style);
      for (const key of newIconKeys) {
        expect(typeof icons[key]).toBe('string');
        expect(icons[key], `IconSet[${style}].${key}`).not.toContain('\uFE0F');
      }
    }
  });

  it('validates cost widget currency and exchangeRate options in WidgetConfigSchema', () => {
    expect(
      WidgetConfigSchema.parse({
        id: 'c1',
        type: 'session-cost',
        currency: 'USD',
      }),
    ).toMatchObject({ currency: 'USD' });

    expect(
      WidgetConfigSchema.parse({
        id: 'c2',
        type: 'cost-rate',
        currency: 'CNY',
        exchangeRate: 7.25,
        warnAt: 50,
        dangerAt: 200,
      }),
    ).toMatchObject({ currency: 'CNY', exchangeRate: 7.25, warnAt: 50, dangerAt: 200 });

    expect(
      WidgetConfigSchema.safeParse({
        id: 'c3',
        type: 'session-cost',
        currency: 'BTC',
      }).success,
    ).toBe(false);

    expect(
      WidgetConfigSchema.safeParse({
        id: 'c4',
        type: 'session-cost',
        currency: 'CNY',
        exchangeRate: 0,
      }).success,
    ).toBe(false);

    expect(
      WidgetConfigSchema.safeParse({
        id: 'c5',
        type: 'spend-limit',
        currency: 'CNY',
        exchangeRate: -7.2,
      }).success,
    ).toBe(false);
  });
});
