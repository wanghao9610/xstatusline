import type { LineConfig, WidgetConfig, WidgetType } from '../config/schema.js';
import type { WidgetContext, WidgetDefinition } from '../core/types.js';
import { normalizeRenderedLine, type RenderedLine, type RenderedSegment } from '../render/ir.js';
import { CONTEXT_WIDGETS } from './context.js';
import { COST_WIDGETS } from './cost.js';
import { CUSTOM_WIDGETS } from './custom.js';
import { GIT_WIDGETS } from './git.js';
import { harnessWidget } from './harness.js';
import { modelWidget } from './model.js';
import { QUOTA_WIDGETS } from './quota.js';
import { SESSION_WIDGETS } from './session.js';
import { SYSTEM_WIDGETS } from './system.js';
import { TOKEN_WIDGETS } from './tokens.js';
import { WORKSPACE_WIDGETS } from './workspace.js';

const ALL_WIDGET_DEFINITIONS: WidgetDefinition[] = [
  harnessWidget,
  modelWidget,
  ...CONTEXT_WIDGETS,
  ...TOKEN_WIDGETS,
  ...COST_WIDGETS,
  ...QUOTA_WIDGETS,
  ...SESSION_WIDGETS,
  ...WORKSPACE_WIDGETS,
  ...GIT_WIDGETS,
  ...SYSTEM_WIDGETS,
  ...CUSTOM_WIDGETS,
];

function buildRegistry(): Record<WidgetType, WidgetDefinition> {
  const registry = {} as Record<WidgetType, WidgetDefinition>;
  for (const def of ALL_WIDGET_DEFINITIONS) {
    registry[def.type] = def;
  }
  return registry;
}

export const WIDGET_REGISTRY: Record<WidgetType, WidgetDefinition> = buildRegistry();

export function getWidgetDefinition(type: WidgetType): WidgetDefinition {
  return WIDGET_REGISTRY[type];
}

export function listWidgetDefinitions(): WidgetDefinition[] {
  return [...ALL_WIDGET_DEFINITIONS];
}

function isUsedContextPercentage(widget: WidgetConfig | undefined): boolean {
  return widget?.type === 'context-percentage' && widget.mode !== 'remaining';
}

/**
 * Evaluate all widgets on a single statusline row concurrently (via `Promise.allSettled`)
 * and normalize the resulting IR line so missing widgets leave zero orphan separators.
 */
export async function evaluateLine(
  lineConfig: LineConfig,
  ctx: WidgetContext,
): Promise<RenderedLine> {
  const settled = await Promise.allSettled(
    lineConfig.map((widgetConfig, idx) => {
      const definition = WIDGET_REGISTRY[widgetConfig.type];
      if (!definition) {
        return null;
      }
      // Prevent duplicate "42% 42%" when context-bar with inline percentage sits
      // immediately adjacent to a used-mode context-percentage widget.
      const effectiveConfig =
        widgetConfig.type === 'context-bar' &&
        widgetConfig.showPercentage &&
        (isUsedContextPercentage(lineConfig[idx + 1]) ||
          isUsedContextPercentage(lineConfig[idx - 1]))
          ? { ...widgetConfig, showPercentage: false }
          : widgetConfig;
      return definition.render(effectiveConfig, ctx);
    }),
  );

  const rawSegments: Array<RenderedSegment | null> = settled.map((outcome) =>
    outcome.status === 'fulfilled' ? outcome.value : null,
  );

  const segments: RenderedSegment[] = [];
  for (let i = 0; i < rawSegments.length; i += 1) {
    const seg = rawSegments[i];
    if (seg === null) {
      continue;
    }
    const nextConfigured = i + 1 < rawSegments.length ? rawSegments[i + 1] : null;
    if (seg.mergeWithNext && nextConfigured === null) {
      segments.push({ ...seg, mergeWithNext: false, mergeNoPad: false });
    } else {
      segments.push(seg);
    }
  }

  return normalizeRenderedLine({ segments });
}

/**
 * Evaluate all configured statusline rows concurrently and drop lines that evaluated empty.
 */
export async function evaluateLines(
  lines: LineConfig[],
  ctx: WidgetContext,
): Promise<RenderedLine[]> {
  const evaluated = await Promise.all(lines.map((line) => evaluateLine(line, ctx)));
  return evaluated.filter((line) => line.segments.length > 0);
}
