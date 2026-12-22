import type { HarnessId, WidgetDefinition } from '../core/types.js';
import { buildWidgetSegment, withIcon } from './helpers.js';

const HARNESS_SHORT_CODES: Record<HarnessId, string> = {
  claude: 'CC',
  agy: 'AGY',
  grok: 'GK',
  codex: 'CDX',
  pi: 'PI',
  generic: 'CLI',
};

const HARNESS_BADGE_LABELS: Record<HarnessId, string> = {
  claude: 'CLAUDE',
  agy: 'AGY',
  grok: 'GROK',
  codex: 'CODEX',
  pi: 'PI',
  generic: 'CLI',
};

const HARNESS_FULL_NAMES: Record<HarnessId, string> = {
  claude: 'Claude Code',
  agy: 'Antigravity',
  grok: 'Grok CLI',
  codex: 'Codex CLI',
  pi: 'Pi CLI',
  generic: 'CLI',
};

export const harnessWidget: WidgetDefinition = {
  type: 'harness',
  name: 'Harness Badge',
  description: 'Active CLI harness badge (Claude, AGY, Grok, Codex, Pi)',
  category: 'harness',
  icon: '✻',
  defaultPriority: 95,
  compat: { claude: 'native', agy: 'native', grok: 'native', codex: 'native', pi: 'native' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: { style: 'badge' },
  render(widgetConfig, ctx) {
    const id = ctx.status.harness.id;
    const badge = ctx.theme.harnessBadges[id] ?? ctx.theme.harnessBadges.generic;
    const icon = ctx.icons[id] ?? ctx.icons.generic;
    // In `iconStyle: 'text'`, `ctx.icons[id]` is already a text short code (`CC`, `GK`, `CDX`);
    // omit it as a prefix on named styles to avoid duplicate labels like "CC CLAUDE".
    const prefixIcon = ctx.icons.style === 'text' ? '' : icon;
    const style = widgetConfig.style ?? 'badge';

    let text: string;
    let defaultFg: string | undefined = badge.fg;
    let defaultBg: string | undefined = badge.bg;
    let defaultBold = true;

    if (widgetConfig.rawValue) {
      text = ctx.status.harness.displayName || HARNESS_BADGE_LABELS[id];
      defaultFg = badge.bg;
      defaultBg = undefined;
      defaultBold = false;
    } else if (style === 'compact') {
      const code = HARNESS_SHORT_CODES[id];
      text = prefixIcon && prefixIcon !== code ? withIcon(prefixIcon, code) : code;
    } else if (style === 'icon') {
      text = icon || HARNESS_SHORT_CODES[id];
      defaultFg = badge.bg;
      defaultBg = undefined;
    } else if (style === 'full') {
      const full =
        id === 'generic'
          ? ctx.status.harness.displayName || HARNESS_FULL_NAMES.generic
          : HARNESS_FULL_NAMES[id];
      text = prefixIcon && prefixIcon !== full ? withIcon(prefixIcon, full) : full;
      defaultFg = badge.bg;
      defaultBg = undefined;
    } else {
      // 'badge'
      const label = HARNESS_BADGE_LABELS[id];
      text = prefixIcon && prefixIcon.toUpperCase() !== label ? withIcon(prefixIcon, label) : label;
    }

    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg,
      defaultBg,
      defaultBold,
      meta: { codexColor: 'accent', badge: style === 'badge' || style === 'compact' },
    });
  },
};
