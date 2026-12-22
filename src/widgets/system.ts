import os from 'node:os';
import type { WidgetDefinition } from '../core/types.js';
import {
  buildWidgetSegment,
  isEffectiveRawValue,
  pickThresholdColor,
  resolveWidgetGlyph,
  withIcon,
} from './helpers.js';
import { formatMetricNumber } from './number-format.js';

export const freeMemoryWidget: WidgetDefinition = {
  type: 'free-memory',
  name: 'System Memory',
  description: 'Host system free, used, percentage, or ratio RAM telemetry',
  category: 'layout-custom',
  icon: '💾',
  defaultPriority: 22,
  compat: { claude: 'native', agy: 'native', grok: 'native', codex: 'native', pi: 'native' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: { mode: 'free', warnAt: 80, dangerAt: 92, showIcon: true },
  render(widgetConfig, ctx) {
    const totalBytes = os.totalmem();
    const freeBytes = os.freemem();
    if (!Number.isFinite(totalBytes) || totalBytes <= 0 || !Number.isFinite(freeBytes)) {
      return null;
    }

    const safeFree = Math.max(0, Math.min(totalBytes, freeBytes));
    const usedBytes = Math.max(0, totalBytes - safeFree);
    const usedPct = (usedBytes / totalBytes) * 100;
    const mode =
      widgetConfig.mode === 'used' ||
      widgetConfig.mode === 'percent' ||
      widgetConfig.mode === 'ratio'
        ? widgetConfig.mode
        : 'free';

    let core: string;
    let rawCore: string;
    if (mode === 'used') {
      const usedStr = formatMetricNumber(usedBytes, 'memory', widgetConfig, ctx.config);
      rawCore = usedStr;
      core = `${usedStr} used`;
    } else if (mode === 'percent') {
      const pctStr = formatMetricNumber(usedPct, 'percent', widgetConfig, ctx.config);
      rawCore = pctStr;
      core = pctStr;
    } else if (mode === 'ratio') {
      const usedStr = formatMetricNumber(usedBytes, 'memory', widgetConfig, ctx.config);
      const totalStr = formatMetricNumber(totalBytes, 'memory', widgetConfig, ctx.config);
      rawCore = `${usedStr}/${totalStr}`;
      core = rawCore;
    } else {
      const freeStr = formatMetricNumber(safeFree, 'memory', widgetConfig, ctx.config);
      rawCore = freeStr;
      core = `${freeStr} free`;
    }

    const raw = isEffectiveRawValue(widgetConfig, ctx);
    const defaultIcon = widgetConfig.showIcon !== false ? ctx.icons.memory : '';
    const glyph = resolveWidgetGlyph(widgetConfig, defaultIcon);
    const text = raw ? rawCore : withIcon(glyph, core);

    const defaultFg = pickThresholdColor(
      usedPct,
      widgetConfig.warnAt ?? 80,
      widgetConfig.dangerAt ?? 92,
      'widgets.session',
    );

    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg,
      meta: {
        codexColor: 'status-metadata',
        mode,
        freeBytes: safeFree,
        usedBytes,
        totalBytes,
        usedPercent: usedPct,
      },
    });
  },
};

export const terminalWidthWidget: WidgetDefinition = {
  type: 'terminal-width',
  name: 'Terminal Width',
  description: 'Effective terminal column width available to the statusline',
  category: 'layout-custom',
  icon: '📏',
  defaultPriority: 18,
  compat: { claude: 'native', agy: 'native', grok: 'native', codex: 'native', pi: 'native' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: { showIcon: false },
  render(widgetConfig, ctx) {
    const width = ctx.status.terminal.width;
    if (!Number.isFinite(width) || width <= 0) {
      return null;
    }

    const cols = Math.round(width);
    const raw = isEffectiveRawValue(widgetConfig, ctx);
    const core = `${cols} cols`;
    const defaultIcon = widgetConfig.showIcon === true ? ctx.icons.width : '';
    const glyph = resolveWidgetGlyph(widgetConfig, defaultIcon);
    const text = raw ? String(cols) : withIcon(glyph, core);

    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg: 'muted',
      meta: { codexColor: 'status-metadata', width: cols },
    });
  },
};

export const SYSTEM_WIDGETS: WidgetDefinition[] = [freeMemoryWidget, terminalWidthWidget];
