import type { WidgetDefinition } from '../core/types.js';
import { buildWidgetSegment, withIcon } from './helpers.js';

function compactModelName(name: string): string {
  return name
    .replace(/^Claude\s+/i, '')
    .replace(/^Gemini\s+/i, '')
    .replace(/^Grok\s+/i, '')
    .replace(/-\d{8}$/, '')
    .trim();
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function displayNameIncludesEffort(displayName: string, reasoning: string): boolean {
  const trimmed = reasoning.trim();
  if (!trimmed) {
    return false;
  }
  const escaped = escapeRegExp(trimmed);
  return new RegExp(`(?:\\(\\s*${escaped}\\s*\\)|\\b${escaped}\\b)`, 'i').test(displayName);
}

function lowercaseEmbeddedEffort(displayName: string, reasoning: string): string {
  const trimmed = reasoning.trim();
  if (!trimmed) {
    return displayName;
  }
  const escaped = escapeRegExp(trimmed);
  return displayName.replace(
    new RegExp(`\\(\\s*${escaped}\\s*\\)`, 'gi'),
    `(${trimmed.toLowerCase()})`,
  );
}

export const modelWidget: WidgetDefinition = {
  type: 'model',
  name: 'Model',
  description: 'Active LLM model name with optional reasoning effort',
  category: 'context',
  icon: '🧠',
  defaultPriority: 92,
  compat: { claude: 'native', agy: 'native', grok: 'native', codex: 'native' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: { format: 'full', showReasoning: true },
  render(widgetConfig, ctx) {
    const model = ctx.status.model;
    const baseName = model?.displayName?.trim() || model?.id?.trim();
    if (!baseName) {
      return null;
    }

    const displayName = widgetConfig.format === 'compact' ? compactModelName(baseName) : baseName;
    const showReasoning = widgetConfig.showReasoning !== false;
    const reasoning = (model?.reasoningEffort ?? ctx.status.session.effort)?.trim().toLowerCase();

    let text: string;
    if (widgetConfig.rawValue) {
      text = displayName;
    } else {
      const withEffort =
        showReasoning && reasoning
          ? displayNameIncludesEffort(displayName, reasoning)
            ? lowercaseEmbeddedEffort(displayName, reasoning)
            : `${displayName} (${reasoning})`
          : displayName;
      const showIcon = widgetConfig.showIcon === true;
      text = showIcon ? withIcon(ctx.icons.model, withEffort) : withEffort;
    }

    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg: 'widgets.model',
      defaultBold: true,
      meta: { codexColor: 'status-model' },
    });
  },
};
