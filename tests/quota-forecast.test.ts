import { describe, expect, it } from 'vitest';
import { createDefaultConfig } from '../src/config/defaults.js';
import type { WidgetConfig } from '../src/config/schema.js';
import { resolveConfigForHarness } from '../src/config/store.js';
import type { NormalizedStatusContext, WidgetContext } from '../src/core/types.js';
import { getIconSet, getTheme } from '../src/render/themes.js';
import { setFiveHourForecast } from '../src/widgets/quota.js';
import { getWidgetDefinition } from '../src/widgets/registry.js';

const NOW = 1_760_000_000_000;
const HOUR_MS = 3_600_000;

function makeCtx(overrides: Partial<NormalizedStatusContext> = {}): WidgetContext {
  const status: NormalizedStatusContext = {
    harness: {
      id: 'claude',
      displayName: 'Claude',
    },
    session: {},
    workspace: {
      cwd: '/tmp/workspace',
    },
    terminal: {
      width: 120,
      colorLevel: 3,
    },
    rawPayload: {},
    ...overrides,
  };
  const config = resolveConfigForHarness(createDefaultConfig(), status.harness.id);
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

describe('Quota forecast omission when usedPercent >= 100', () => {
  it('omits naive linear forecast fallback in rate-limit-5h, rate-limit-weekly, and model-quota when exhausted (>= 100%)', async () => {
    // 1h elapsed out of 5h (20% elapsed) -> naive fallback would produce 100/20*100 = →500%
    const fiveHourExhausted = {
      label: '5h',
      usedPercent: 100,
      resetsAt: NOW + 4 * HOUR_MS,
      windowSeconds: 18_000,
    };
    // Empty forecast matching `recordAndForecastFiveHourBlock` omission rule at >= 100%
    setFiveHourForecast(fiveHourExhausted, {});

    // 10h elapsed out of 7d (~6% elapsed -> naive fallback would produce →1680%)
    const weeklyExhausted = {
      label: '7d',
      usedPercent: 100,
      resetsAt: NOW + (168 - 10) * HOUR_MS,
      windowSeconds: 604_800,
    };

    const modelExhausted = {
      label: 'Sonnet',
      usedPercent: 105,
      resetsAt: NOW + 4 * HOUR_MS,
      windowSeconds: 18_000,
    };

    const ctx = makeCtx({
      quotas: {
        fiveHour: fiveHourExhausted,
        weekly: weeklyExhausted,
        modelQuotas: { sonnet: modelExhausted },
      },
    });

    const seg5h = await evalOne(
      { id: 'rl5h-max', type: 'rate-limit-5h', showPace: true, showForecast: true },
      ctx,
    );
    expect(seg5h?.text).toContain('100%');
    expect(seg5h?.text).not.toContain('→');

    const seg7d = await evalOne(
      { id: 'rl7d-max', type: 'rate-limit-weekly', showForecast: true },
      ctx,
    );
    expect(seg7d?.text).toContain('100%');
    expect(seg7d?.text).not.toContain('→');

    const segModel = await evalOne(
      { id: 'rlm-max', type: 'model-quota', model: 'sonnet', showForecast: true },
      ctx,
    );
    expect(segModel?.text).toContain('105%');
    expect(segModel?.text).not.toContain('→');
  });

  it('omits forecast output in quota-timer (5h and weekly) when usedPercent >= 100 and still projects when < 100', async () => {
    const exhaustedCtx = makeCtx({
      quotas: {
        fiveHour: {
          label: '5h',
          usedPercent: 100,
          resetsAt: NOW + 4 * HOUR_MS,
          windowSeconds: 18_000,
        },
        weekly: {
          label: '7d',
          usedPercent: 100,
          resetsAt: NOW + (168 - 2) * HOUR_MS, // ~1.19% elapsed -> naive would be →8400%
          windowSeconds: 604_800,
        },
      },
    });

    expect(
      await evalOne(
        { id: 'qt-5h-max', type: 'quota-timer', window: '5h', metric: 'forecast' },
        exhaustedCtx,
      ),
    ).toBeNull();
    expect(
      await evalOne(
        { id: 'qt-7d-max', type: 'quota-timer', window: 'weekly', metric: 'forecast' },
        exhaustedCtx,
      ),
    ).toBeNull();

    // Positive control: < 100% still renders linear fallback projections cleanly
    const partialCtx = makeCtx({
      quotas: {
        fiveHour: {
          label: '5h',
          usedPercent: 50,
          resetsAt: NOW + 4 * HOUR_MS, // 20% elapsed -> →250%
          windowSeconds: 18_000,
        },
        weekly: {
          label: '7d',
          usedPercent: 40,
          resetsAt: NOW + 84 * HOUR_MS, // 50% elapsed -> →80%
          windowSeconds: 604_800,
        },
      },
    });

    const partial5h = await evalOne(
      { id: 'rl5h-ok', type: 'rate-limit-5h', showForecast: true },
      partialCtx,
    );
    expect(partial5h?.text).toContain('→250%');

    const partialTimer5h = await evalOne(
      { id: 'qt-5h-ok', type: 'quota-timer', window: '5h', metric: 'forecast' },
      partialCtx,
    );
    expect(partialTimer5h?.text).toContain('→250%');

    const partialTimer7d = await evalOne(
      { id: 'qt-7d-ok', type: 'quota-timer', window: 'weekly', metric: 'forecast' },
      partialCtx,
    );
    expect(partialTimer7d?.text).toContain('→80%');
  });
});
