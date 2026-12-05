import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createDefaultConfig } from '../src/config/defaults.js';
import type { WidgetConfig } from '../src/config/schema.js';
import { resolveConfigForHarness } from '../src/config/store.js';
import type { NormalizedStatusContext, WidgetContext } from '../src/core/types.js';
import { getIconSet, getTheme } from '../src/render/themes.js';
import { modelWidget } from '../src/widgets/model.js';

const NOW = 1_760_000_000_000;

function makeModelContext(options?: {
  minimalistMode?: boolean;
  displayName?: string;
  reasoningEffort?: string;
}): WidgetContext {
  const baseConfig = createDefaultConfig();
  const config = resolveConfigForHarness(
    {
      ...baseConfig,
      ...(options?.minimalistMode !== undefined ? { minimalistMode: options.minimalistMode } : {}),
    },
    'claude',
  );
  const status: NormalizedStatusContext = {
    harness: {
      id: 'claude',
      displayName: 'Claude',
    },
    session: {
      effort: options?.reasoningEffort ?? 'high',
    },
    model: {
      id: 'claude-opus-5-5',
      displayName: options?.displayName ?? 'Claude Opus 5.5',
      reasoningEffort: options?.reasoningEffort ?? 'high',
    },
    tokens: {},
    cost: {},
    quotas: {},
    workspace: {
      cwd: path.join(os.homedir(), 'projects', 'xstatusline'),
    },
    terminal: {
      width: 120,
      colorLevel: 3,
    },
    rawPayload: {},
  };

  return {
    status,
    config,
    theme: getTheme(config.theme),
    icons: getIconSet(config.iconStyle),
    now: NOW,
  };
}

describe('model widget glyph resolution & minimalistMode', () => {
  it('replaces the default icon with a custom glyph without double-iconning when showIcon is true', async () => {
    const ctx = makeModelContext();
    const widget: WidgetConfig = {
      id: '1',
      type: 'model',
      showIcon: true,
      glyph: '🤖',
    };

    const seg = await modelWidget.render(widget, ctx);
    expect(seg).not.toBeNull();
    expect(seg!.text).toBe('🤖 Claude Opus 5.5 (high)');
    expect(seg!.text).not.toContain(ctx.icons.model);
  });

  it('suppresses the default icon when showIcon is true and glyph is an empty string', async () => {
    const ctx = makeModelContext();
    const widget: WidgetConfig = {
      id: '1',
      type: 'model',
      showIcon: true,
      glyph: '',
    };

    const seg = await modelWidget.render(widget, ctx);
    expect(seg).not.toBeNull();
    expect(seg!.text).toBe('Claude Opus 5.5 (high)');
  });

  it('renders the default theme icon when showIcon is true and glyph is omitted', async () => {
    const ctx = makeModelContext();
    const widget: WidgetConfig = {
      id: '1',
      type: 'model',
      showIcon: true,
    };

    const seg = await modelWidget.render(widget, ctx);
    expect(seg).not.toBeNull();
    expect(seg!.text).toBe(`${ctx.icons.model} Claude Opus 5.5 (high)`);
  });

  it('renders a custom glyph once even when showIcon is false', async () => {
    const ctx = makeModelContext();
    const widget: WidgetConfig = {
      id: '1',
      type: 'model',
      showIcon: false,
      glyph: '🤖',
    };

    const seg = await modelWidget.render(widget, ctx);
    expect(seg).not.toBeNull();
    expect(seg!.text).toBe('🤖 Claude Opus 5.5 (high)');
  });

  it('strips reasoning effort, icon, glyph, and label when global minimalistMode is enabled', async () => {
    const ctx = makeModelContext({ minimalistMode: true });
    const fullWidget: WidgetConfig = {
      id: '1',
      type: 'model',
      showIcon: true,
      glyph: '🤖',
      label: 'Model:',
      rawValue: false,
    };

    const fullSeg = await modelWidget.render(fullWidget, ctx);
    expect(fullSeg).not.toBeNull();
    expect(fullSeg!.text).toBe('Claude Opus 5.5');

    const compactWidget: WidgetConfig = {
      id: '2',
      type: 'model',
      format: 'compact',
      showIcon: true,
    };
    const compactSeg = await modelWidget.render(compactWidget, ctx);
    expect(compactSeg).not.toBeNull();
    expect(compactSeg!.text).toBe('Opus 5.5');
  });
});
