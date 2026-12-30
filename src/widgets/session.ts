import { colorLevelToNumber } from '../config/constants.js';
import type { WidgetConfig } from '../config/schema.js';
import type { ServiceStatusHistoryLevel, WidgetDefinition } from '../core/types.js';
import { ansiColorCode } from '../render/ansi.js';
import {
  buildWidgetSegment,
  formatDuration,
  isEffectiveRawValue,
  isHarnessCompatible,
  resolveWidgetGlyph,
  withIcon,
} from './helpers.js';

const CLAUDE_STATUS_URL = 'https://status.claude.com';
const ANSI_RESET = '\u001B[0m';
const STATUS_HISTORY_COLORS: Record<ServiceStatusHistoryLevel, string> = {
  none: '#4ade80',
  minor: '#facc15',
  major: '#fb923c',
  critical: '#f87171',
};

function normalizeServiceStatusIndicator(raw: string): {
  label: 'ok' | 'minor' | 'major' | 'critical' | 'maintenance' | '?';
  fg: string;
  dim?: boolean;
} {
  switch (raw.trim().toLowerCase()) {
    case 'none':
    case 'ok':
    case 'operational':
      return { label: 'ok', fg: 'success' };
    case 'minor':
      return { label: 'minor', fg: 'warn' };
    case 'major':
      return { label: 'major', fg: 'warn' };
    case 'critical':
      return { label: 'critical', fg: 'danger' };
    case 'maintenance':
      return { label: 'maintenance', fg: 'info' };
    default:
      return { label: '?', fg: 'muted', dim: true };
  }
}

const DEFAULT_EFFORT_LEVEL_COLORS: Record<string, string> = {
  off: 'muted',
  none: 'muted',
  minimal: 'muted',
  low: 'success',
  medium: 'info',
  med: 'info',
  high: 'warn',
  xhigh: 'danger',
  max: 'danger',
};

function getEffortBracketPair(brackets: WidgetConfig['brackets']): [string, string] {
  switch (brackets) {
    case '()':
      return ['(', ')'];
    case '[]':
      return ['[', ']'];
    case '{}':
      return ['{', '}'];
    case '<>':
      return ['<', '>'];
    default:
      return ['', ''];
  }
}

function wrapEffortBrackets(value: string, brackets: WidgetConfig['brackets']): string {
  const [open, close] = getEffortBracketPair(brackets);
  return open || close ? `${open}${value}${close}` : value;
}

function splitDualEffort(effort: string): [string, string] | null {
  if (!effort.includes('/')) {
    return null;
  }
  const parts = effort
    .split('/')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (parts.length !== 2) {
    return null;
  }
  return [parts[0]!, parts[1]!];
}

function resolveEffortColor(effort: string, levelColors: WidgetConfig['levelColors']): string {
  if (!levelColors) {
    return 'accent';
  }
  if (levelColors === true) {
    return defaultEffortLevelColor(effort);
  }
  for (const [key, color] of Object.entries(levelColors)) {
    if (key.trim().toLowerCase() === effort && color.trim().length > 0) {
      return color.trim();
    }
  }
  return defaultEffortLevelColor(effort);
}

function defaultEffortLevelColor(effort: string): string {
  return Object.hasOwn(DEFAULT_EFFORT_LEVEL_COLORS, effort)
    ? DEFAULT_EFFORT_LEVEL_COLORS[effort]!
    : 'accent';
}

export const sessionClockWidget: WidgetDefinition = {
  type: 'session-clock',
  name: 'Session Clock',
  description: 'Cumulative elapsed session duration',
  category: 'harness',
  icon: '🕒',
  defaultPriority: 45,
  compat: { claude: 'native', agy: 'enriched', grok: 'native', codex: 'enriched', pi: 'native' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  render(widgetConfig, ctx) {
    const rawMs = ctx.status.session.durationMs;
    const hasMs = rawMs !== undefined && Number.isFinite(rawMs) && rawMs >= 0;
    if (!hasMs && !isHarnessCompatible(this.compat, ctx.status.harness.id)) {
      return null;
    }
    const durationMs = hasMs ? rawMs : 0;
    const isZero = !hasMs || durationMs <= 0;
    if (widgetConfig.hideWhenZero === true && isZero) {
      return null;
    }
    const formatted = formatDuration(durationMs);
    if (!formatted) return null;
    const raw = isEffectiveRawValue(widgetConfig, ctx);
    const glyph = resolveWidgetGlyph(widgetConfig, ctx.icons.clock);
    const text = raw ? formatted : withIcon(glyph, formatted);
    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg: isZero ? 'muted' : 'widgets.session',
      defaultDim: isZero ? true : undefined,
      meta: { codexColor: 'status-metadata' },
    });
  },
};

export const apiDurationWidget: WidgetDefinition = {
  type: 'api-duration',
  name: 'API Duration',
  description: 'Cumulative active API latency with optional percentage of total session time',
  category: 'harness',
  icon: '⏳',
  defaultPriority: 40,
  compat: { claude: 'native', agy: 'enriched', grok: 'native', codex: 'hidden', pi: 'native' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: { showRatio: true },
  render(widgetConfig, ctx) {
    const rawMs = ctx.status.session.apiDurationMs;
    const hasMs = rawMs !== undefined && Number.isFinite(rawMs) && rawMs >= 0;
    if (!hasMs && !isHarnessCompatible(this.compat, ctx.status.harness.id)) {
      return null;
    }
    const apiMs = hasMs ? rawMs : 0;
    const isZero = !hasMs || apiMs <= 0;
    if (widgetConfig.hideWhenZero === true && isZero) {
      return null;
    }
    const formatted = formatDuration(apiMs);
    if (!formatted) return null;

    const raw = isEffectiveRawValue(widgetConfig, ctx);
    let text: string;
    if (raw) {
      text = formatted;
    } else {
      const totalMs = ctx.status.session.durationMs;
      const showRatio = widgetConfig.showRatio !== false;
      const ratioPart =
        showRatio && !isZero && totalMs !== undefined && Number.isFinite(totalMs) && totalMs > 0
          ? ` (${Math.min(100, Math.round((apiMs / totalMs) * 100))}%)`
          : '';
      text = `API ${formatted}${ratioPart}`;
    }

    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg: isZero ? 'muted' : 'widgets.session',
      defaultDim: isZero ? true : undefined,
      meta: { codexColor: 'status-metadata' },
    });
  },
};

export const turnTimerWidget: WidgetDefinition = {
  type: 'turn-timer',
  name: 'Turn Timer',
  description: 'Elapsed duration of the active agent turn (Grok / Codex MCP)',
  category: 'harness',
  icon: '⏳',
  defaultPriority: 65,
  compat: { claude: 'hidden', agy: 'hidden', grok: 'native', codex: 'enriched', pi: 'native' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  render(widgetConfig, ctx) {
    const turnMs = ctx.status.session.turnDurationMs;
    if (turnMs === undefined || !Number.isFinite(turnMs) || turnMs < 0) {
      return null;
    }
    const formatted = formatDuration(turnMs, { subsecond: true });
    if (!formatted) return null;
    const raw = isEffectiveRawValue(widgetConfig, ctx);
    const glyph = resolveWidgetGlyph(widgetConfig, ctx.icons.timer);
    const text = raw ? formatted : withIcon(glyph, formatted);
    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg: 'info',
      meta: { codexColor: 'status-state' },
    });
  },
};

export const turnCountWidget: WidgetDefinition = {
  type: 'turn-count',
  name: 'Turn Count',
  description: 'Session user turn count and detected context compactions',
  category: 'harness',
  icon: '🔢',
  defaultPriority: 38,
  compat: {
    claude: 'enriched',
    agy: 'enriched',
    grok: 'enriched',
    codex: 'enriched',
    pi: 'native',
  },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: { showCompactions: true, hideWhenZero: true },
  render(widgetConfig, ctx) {
    const rawTurns = ctx.status.session.turnCount;
    const hasTurns = typeof rawTurns === 'number' && Number.isFinite(rawTurns) && rawTurns >= 0;
    const hideWhenZero = widgetConfig.hideWhenZero !== false;

    const details = ctx.status.session.compactionDetails;
    const rawCompactions = ctx.status.session.compactionCount;
    const hasCompactions =
      typeof rawCompactions === 'number' && Number.isFinite(rawCompactions) && rawCompactions >= 0;
    const detailAuto =
      details && Number.isFinite(details.auto) && details.auto > 0 ? Math.floor(details.auto) : 0;
    const detailManual =
      details && Number.isFinite(details.manual) && details.manual > 0
        ? Math.floor(details.manual)
        : 0;
    const detailUnknown =
      details && Number.isFinite(details.unknown) && details.unknown > 0
        ? Math.floor(details.unknown)
        : 0;
    const compactions = hasCompactions
      ? Math.floor(rawCompactions)
      : detailAuto + detailManual + detailUnknown;
    const showCompactions = widgetConfig.showCompactions !== false && compactions > 0;

    if (
      !hasTurns &&
      !showCompactions &&
      (hideWhenZero || !isHarnessCompatible(this.compat, ctx.status.harness.id))
    ) {
      return null;
    }

    const turns = hasTurns ? Math.floor(rawTurns) : 0;
    const isZero = turns <= 0 && !showCompactions;
    if (hideWhenZero && isZero) {
      return null;
    }

    const raw = isEffectiveRawValue(widgetConfig, ctx);

    let text: string;
    if (showCompactions) {
      text = raw ? `${turns}t·${compactions}c` : `${turns}t · ${compactions}c`;
    } else if (raw) {
      text = String(turns);
    } else {
      text = `${turns} ${turns === 1 ? 'turn' : 'turns'}`;
    }

    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg: isZero ? 'muted' : 'widgets.session',
      defaultDim: isZero ? true : undefined,
      meta: { codexColor: 'status-metadata' },
    });
  },
};

export const sessionNameWidget: WidgetDefinition = {
  type: 'session-name',
  name: 'Session Name',
  description: 'Active conversation / thread title',
  category: 'harness',
  icon: '💬',
  defaultPriority: 40,
  compat: { claude: 'native', agy: 'native', grok: 'native', codex: 'native', pi: 'native' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: { maxLength: 24 },
  render(widgetConfig, ctx) {
    const name = ctx.status.session.name?.trim();
    const isEmpty = !name;
    if (isEmpty && widgetConfig.hideWhenEmpty === true) {
      return null;
    }
    const displayName = isEmpty ? 'session-name' : name;
    const raw = isEffectiveRawValue(widgetConfig, ctx);
    const glyph = resolveWidgetGlyph(widgetConfig, ctx.icons.sessionName);
    const text = raw ? displayName : withIcon(glyph, displayName);
    return buildWidgetSegment({ ...widgetConfig, maxLength: widgetConfig.maxLength ?? 24 }, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg: isEmpty ? 'muted' : 'widgets.session',
      defaultDim: isEmpty ? true : undefined,
      meta: { codexColor: 'status-thread' },
    });
  },
};

export const sessionIdWidget: WidgetDefinition = {
  type: 'session-id',
  name: 'Session ID',
  description: 'Active session or thread identifier (truncated or full)',
  category: 'harness',
  icon: '🆔',
  defaultPriority: 20,
  compat: { claude: 'native', agy: 'native', grok: 'native', codex: 'native', pi: 'native' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: { length: 8 },
  render(widgetConfig, ctx) {
    const rawId = ctx.status.session.id?.trim();
    const isEmpty = !rawId;
    if (isEmpty && widgetConfig.hideWhenEmpty === true) {
      return null;
    }
    const displayId = isEmpty
      ? 'session-id'
      : widgetConfig.length === 'full'
        ? rawId
        : rawId.slice(
            0,
            typeof widgetConfig.length === 'number' && widgetConfig.length > 0
              ? widgetConfig.length
              : 8,
          );
    const raw = isEffectiveRawValue(widgetConfig, ctx);
    const glyph = resolveWidgetGlyph(widgetConfig, ctx.icons.sessionId);
    const text = raw ? displayId : withIcon(glyph, displayId);

    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg: isEmpty ? 'muted' : 'widgets.session',
      defaultDim: isEmpty ? true : undefined,
      meta: { codexColor: 'status-metadata', ...(rawId ? { sessionId: rawId } : {}) },
    });
  },
};

export const agentStateWidget: WidgetDefinition = {
  type: 'agent-state',
  name: 'Agent State',
  description: 'Live agent activity state (thinking, working, tool_use, reviewing, error, idle)',
  category: 'harness',
  icon: '⚡',
  defaultPriority: 70,
  compat: { claude: 'hidden', agy: 'native', grok: 'hidden', codex: 'native', pi: 'native' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: { showIcon: true },
  render(widgetConfig, ctx) {
    const rawState = ctx.status.session.agentState?.trim();
    if (!rawState) {
      return null;
    }

    const lowered = rawState.toLowerCase();
    if (
      Array.isArray(widgetConfig.hideStates) &&
      widgetConfig.hideStates.some((state) => state.trim().toLowerCase() === lowered)
    ) {
      return null;
    }

    let stateIcon = ctx.icons.agentWorking;
    let defaultFg = 'widgets.agentState';

    if (lowered === 'thinking') {
      stateIcon = ctx.icons.agentThinking;
    } else if (lowered === 'tool_use' || lowered === 'tool-use') {
      stateIcon = ctx.icons.agentToolUse;
      defaultFg = 'info';
    } else if (lowered === 'reviewing') {
      stateIcon = ctx.icons.agentReviewing;
      defaultFg = 'info';
    } else if (lowered === 'error' || lowered === 'failed') {
      stateIcon = ctx.icons.agentError;
      defaultFg = 'danger';
    } else if (lowered === 'authenticating') {
      stateIcon = ctx.icons.sandbox;
      defaultFg = 'warn';
    } else if (lowered === 'initializing') {
      stateIcon = ctx.icons.agentWorking;
      defaultFg = 'info';
    } else if (lowered === 'idle' || lowered === 'ready' || lowered === 'waiting') {
      stateIcon = ctx.icons.agentIdle;
      defaultFg = 'muted';
    } else if (lowered === 'working' || lowered === 'starting') {
      stateIcon = ctx.icons.agentWorking;
    }

    const raw = isEffectiveRawValue(widgetConfig, ctx);
    // In `iconStyle: 'text'`, state icons (`idle`, `think`, `work`, `tool`) repeat `rawState`.
    const showDefaultIcon = widgetConfig.showIcon !== false && ctx.icons.style !== 'text';
    const glyph = resolveWidgetGlyph(widgetConfig, showDefaultIcon ? stateIcon : '');
    const text = raw ? rawState : withIcon(glyph, rawState);

    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg,
      meta: { codexColor: 'status-state' },
    });
  },
};

export const activeAgentWidget: WidgetDefinition = {
  type: 'active-agent',
  name: 'Active Agent',
  description: 'Active named agent or persona (Claude --agent / AGY agent.name)',
  category: 'harness',
  icon: '🤖',
  defaultPriority: 58,
  compat: { claude: 'native', agy: 'native', grok: 'hidden', codex: 'hidden', pi: 'hidden' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: { showIcon: true },
  render(widgetConfig, ctx) {
    const activeName = ctx.status.agents?.activeName?.trim();
    if (!activeName) {
      return null;
    }
    const raw = isEffectiveRawValue(widgetConfig, ctx);
    const defaultIcon = widgetConfig.showIcon !== false ? ctx.icons.activeAgent : '';
    const glyph = resolveWidgetGlyph(widgetConfig, defaultIcon);
    const text = raw ? activeName : withIcon(glyph, activeName);

    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg: 'widgets.agentState',
      meta: { codexColor: 'status-state', activeAgent: activeName },
    });
  },
};

export const subagentsWidget: WidgetDefinition = {
  type: 'subagents',
  name: 'Subagents',
  description: 'Running and total delegated subagents with optional role summary (AGY)',
  category: 'harness',
  icon: '👥',
  defaultPriority: 52,
  compat: { claude: 'hidden', agy: 'native', grok: 'hidden', codex: 'hidden', pi: 'hidden' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: { showRoles: false, hideWhenZero: true },
  render(widgetConfig, ctx) {
    const rawSubs = ctx.status.agents?.subagents;
    const hasSubs = Array.isArray(rawSubs);
    const hideWhenZero = widgetConfig.hideWhenZero !== false;
    if (!hasSubs && (hideWhenZero || !isHarnessCompatible(this.compat, ctx.status.harness.id))) {
      return null;
    }

    const subs = hasSubs ? rawSubs : [];
    const total = subs.length;
    if (hideWhenZero && total === 0) {
      return null;
    }

    const isActiveStatus = (s: string) =>
      ['running', 'working', 'active', 'thinking', 'starting'].includes(s.toLowerCase());
    const runningList = subs.filter((s) => isActiveStatus(s.status));
    const running = runningList.length;
    const ratio = `${running}/${total}`;
    const raw = isEffectiveRawValue(widgetConfig, ctx);

    let text: string;
    if (raw) {
      text = ratio;
    } else {
      let core = `${ratio} agents`;
      if (widgetConfig.showRoles === true) {
        const sourceList = runningList.length > 0 ? runningList : subs;
        const roles = [...new Set(sourceList.map((s) => s.role?.trim()).filter(Boolean))];
        if (roles.length > 0) {
          core = `${ratio} (${roles.join(', ')})`;
        }
      }
      const defaultIcon = widgetConfig.showIcon === true ? ctx.icons.subagents : '';
      const glyph = resolveWidgetGlyph(widgetConfig, defaultIcon);
      text = withIcon(glyph, core);
    }

    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg: running > 0 ? 'widgets.agentState' : 'muted',
      defaultDim: total === 0 ? true : undefined,
      meta: { codexColor: 'status-state' },
    });
  },
};

export const artifactsWidget: WidgetDefinition = {
  type: 'artifacts',
  name: 'Artifacts',
  description: 'Session artifact count (Antigravity CLI)',
  category: 'harness',
  icon: '📦',
  defaultPriority: 42,
  compat: { claude: 'hidden', agy: 'native', grok: 'hidden', codex: 'hidden', pi: 'hidden' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: { hideWhenZero: true },
  render(widgetConfig, ctx) {
    const rawCount = ctx.status.agents?.artifacts;
    const hasCount = typeof rawCount === 'number' && Number.isFinite(rawCount) && rawCount >= 0;
    const hideWhenZero = widgetConfig.hideWhenZero !== false;
    if (!hasCount && (hideWhenZero || !isHarnessCompatible(this.compat, ctx.status.harness.id))) {
      return null;
    }
    const count = hasCount ? Math.floor(rawCount) : 0;
    if (hideWhenZero && count <= 0) {
      return null;
    }

    const raw = isEffectiveRawValue(widgetConfig, ctx);
    const glyph = resolveWidgetGlyph(widgetConfig, ctx.icons.artifacts);
    const text = raw ? String(count) : withIcon(glyph, String(count));

    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg: count > 0 ? 'widgets.session' : 'muted',
      defaultDim: count === 0 ? true : undefined,
      meta: { codexColor: 'status-metadata', count },
    });
  },
};

export const backgroundTasksWidget: WidgetDefinition = {
  type: 'background-tasks',
  name: 'Background Tasks',
  description: 'Active background task count (Antigravity CLI)',
  category: 'harness',
  icon: '📋',
  defaultPriority: 46,
  compat: { claude: 'hidden', agy: 'native', grok: 'hidden', codex: 'hidden', pi: 'hidden' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: { hideWhenZero: true },
  render(widgetConfig, ctx) {
    const rawCount = ctx.status.agents?.backgroundTasks;
    const hasCount = typeof rawCount === 'number' && Number.isFinite(rawCount) && rawCount >= 0;
    const hideWhenZero = widgetConfig.hideWhenZero !== false;
    if (!hasCount && (hideWhenZero || !isHarnessCompatible(this.compat, ctx.status.harness.id))) {
      return null;
    }
    const count = hasCount ? Math.floor(rawCount) : 0;
    if (hideWhenZero && count <= 0) {
      return null;
    }

    const raw = isEffectiveRawValue(widgetConfig, ctx);
    const glyph = resolveWidgetGlyph(widgetConfig, ctx.icons.tasks);
    const text = raw ? String(count) : withIcon(glyph, String(count));

    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg: count > 0 ? 'info' : 'muted',
      defaultDim: count === 0 ? true : undefined,
      meta: { codexColor: 'status-state', count },
    });
  },
};

export const pendingInputWidget: WidgetDefinition = {
  type: 'pending-input',
  name: 'Queued Inputs',
  description: 'Queued user input count waiting for the agent (Antigravity CLI)',
  category: 'harness',
  icon: '📥',
  defaultPriority: 60,
  compat: { claude: 'hidden', agy: 'native', grok: 'hidden', codex: 'hidden', pi: 'native' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: { hideWhenZero: true },
  render(widgetConfig, ctx) {
    const rawCount = ctx.status.session.pendingInputCount;
    const hasCount = typeof rawCount === 'number' && Number.isFinite(rawCount) && rawCount >= 0;
    const hideWhenZero = widgetConfig.hideWhenZero !== false;
    if (!hasCount && (hideWhenZero || !isHarnessCompatible(this.compat, ctx.status.harness.id))) {
      return null;
    }
    const count = hasCount ? Math.floor(rawCount) : 0;
    if (hideWhenZero && count <= 0) {
      return null;
    }

    const raw = isEffectiveRawValue(widgetConfig, ctx);
    const glyph = resolveWidgetGlyph(widgetConfig, ctx.icons.queued);
    const text = raw ? String(count) : withIcon(glyph, String(count));

    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg: count > 0 ? 'warn' : 'muted',
      defaultDim: count === 0 ? true : undefined,
      meta: { codexColor: 'status-state', count },
    });
  },
};

export const sandboxWidget: WidgetDefinition = {
  type: 'sandbox',
  name: 'Sandbox Status',
  description: 'Execution sandbox / permission profile status (Claude, AGY & Codex)',
  category: 'harness',
  icon: '🔒',
  defaultPriority: 42,
  compat: { claude: 'enriched', agy: 'native', grok: 'hidden', codex: 'native', pi: 'hidden' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: { style: 'text', hideWhenOff: false, showNetwork: false, showFs: false },
  render(widgetConfig, ctx) {
    const sb = ctx.status.sandbox;
    if (!sb) {
      return null;
    }
    if (widgetConfig.hideWhenOff === true && !sb.enabled) {
      return null;
    }

    const raw = isEffectiveRawValue(widgetConfig, ctx);
    const style = widgetConfig.style ?? 'text';
    const isBadge = style === 'badge' && !raw;
    let text: string;

    if (raw) {
      text = sb.enabled ? 'on' : 'off';
    } else {
      const baseLabel =
        style === 'profile'
          ? sb.profileName || (sb.enabled ? 'sandbox' : 'unsandboxed')
          : style === 'badge'
            ? sb.enabled
              ? 'SANDBOX'
              : 'UNSANDBOXED'
            : sb.enabled
              ? 'sandbox'
              : 'unsandboxed';

      const parts = [baseLabel];
      if (widgetConfig.showNetwork === true && typeof sb.allowNetwork === 'boolean') {
        parts.push(sb.allowNetwork ? 'net:on' : 'net:off');
      }
      const fsType = sb.fileSystemType?.trim();
      if (widgetConfig.showFs === true && fsType) {
        parts.push(`fs:${fsType}`);
      }
      const body = parts.join(' ');
      const defaultIcon =
        style === 'badge' || widgetConfig.showIcon === true ? ctx.icons.sandbox : '';
      const glyph = resolveWidgetGlyph(widgetConfig, defaultIcon);
      text = withIcon(glyph, body);
    }

    const semanticColor = sb.enabled ? 'success' : 'warn';
    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg: isBadge ? ctx.theme.bg : semanticColor,
      defaultBg: isBadge ? semanticColor : undefined,
      defaultBold: isBadge ? true : undefined,
      meta: { codexColor: 'status-mode' },
    });
  },
};

export const cycleModeWidget: WidgetDefinition = {
  type: 'cycle-mode',
  name: 'Cycle / Approval Mode',
  description: 'Agent execution mode (AGY cycle_mode: Auto/Plan/Accept Edits; Codex approval)',
  category: 'harness',
  icon: '🧭',
  defaultPriority: 50,
  compat: { claude: 'hidden', agy: 'native', grok: 'hidden', codex: 'native', pi: 'hidden' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: { style: 'text', showReviewer: false },
  render(widgetConfig, ctx) {
    const rawMode = ctx.status.session.cycleMode?.trim();
    if (!rawMode) {
      return null;
    }

    const lower = rawMode.toLowerCase();
    const raw = isEffectiveRawValue(widgetConfig, ctx);
    const useSymbols = ctx.icons.style !== 'text' && ctx.icons.style !== 'none';
    let text: string;

    if (raw) {
      text = rawMode;
    } else {
      let core: string;
      if (lower === 'auto') {
        core = useSymbols ? '⚡ Auto' : 'Auto';
      } else if (lower === 'plan') {
        core = useSymbols ? '◫ Plan' : 'Plan';
      } else if (lower === 'accept-edits' || lower === 'accept_edits' || lower === 'acceptedits') {
        core = useSymbols ? '✎ Accept Edits' : 'Accept Edits';
      } else if (lower === 'ask') {
        core = 'Ask';
      } else {
        core = rawMode;
      }

      const reviewer = ctx.status.session.approvalReviewer?.trim();
      if (widgetConfig.showReviewer === true && reviewer) {
        core = `${core} (${reviewer})`;
      }
      text = core;
    }

    const isBadge = widgetConfig.style === 'badge' && !raw;
    const accent =
      lower === 'auto' || lower === 'never'
        ? 'warn'
        : lower === 'accept-edits' || lower === 'accept_edits' || lower === 'acceptedits'
          ? 'accent'
          : 'info';

    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg: isBadge ? ctx.theme.bg : accent,
      defaultBg: isBadge ? accent : undefined,
      defaultBold: isBadge ? true : undefined,
      meta: { codexColor: 'status-mode' },
    });
  },
};

export const outputStyleWidget: WidgetDefinition = {
  type: 'output-style',
  name: 'Output Style',
  description: 'Active Claude Code output style (auto-hides "default" by default)',
  category: 'harness',
  icon: '🎨',
  defaultPriority: 36,
  compat: { claude: 'native', agy: 'hidden', grok: 'hidden', codex: 'hidden', pi: 'hidden' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: { hideDefault: true },
  render(widgetConfig, ctx) {
    const styleName = ctx.status.session.outputStyle?.trim();
    if (!styleName) {
      return null;
    }
    const hideDefault = widgetConfig.hideDefault !== false;
    if (hideDefault && styleName.toLowerCase() === 'default') {
      return null;
    }

    const raw = isEffectiveRawValue(widgetConfig, ctx);
    const defaultIcon = widgetConfig.showIcon === true ? ctx.icons.outputStyle : '';
    const glyph = resolveWidgetGlyph(widgetConfig, defaultIcon);
    const text = raw ? styleName : withIcon(glyph, styleName);

    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg: 'secondary',
      meta: { codexColor: 'status-mode' },
    });
  },
};

export const profileWidget: WidgetDefinition = {
  type: 'profile',
  name: 'Harness Profile',
  description: 'Active CLI configuration profile (Codex config.profile)',
  category: 'harness',
  icon: '🪪',
  defaultPriority: 34,
  compat: { claude: 'hidden', agy: 'hidden', grok: 'hidden', codex: 'native', pi: 'hidden' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: { hideDefault: true },
  render(widgetConfig, ctx) {
    const profile = ctx.status.harness.profile?.trim();
    if (!profile) {
      return null;
    }
    const hideDefault = widgetConfig.hideDefault !== false;
    if (hideDefault && profile.toLowerCase() === 'default') {
      return null;
    }

    const raw = isEffectiveRawValue(widgetConfig, ctx);
    const glyph = resolveWidgetGlyph(widgetConfig, ctx.icons.profile);
    const text = raw ? profile : withIcon(glyph, profile);

    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg: 'secondary',
      meta: { codexColor: 'status-mode', profile },
    });
  },
};

export const thinkingWidget: WidgetDefinition = {
  type: 'thinking',
  name: 'Thinking Indicator',
  description: 'Extended thinking enabled or active indicator across harnesses',
  category: 'harness',
  icon: '💭',
  defaultPriority: 48,
  compat: { claude: 'native', agy: 'native', grok: 'native', codex: 'native', pi: 'native' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: { mode: 'enabled' },
  render(widgetConfig, ctx) {
    const mode = widgetConfig.mode === 'active' ? 'active' : 'enabled';
    const agentState = ctx.status.session.agentState?.toLowerCase();
    const isActive = agentState === 'thinking';
    const effort = (ctx.status.session.effort ?? ctx.status.model?.reasoningEffort)?.toLowerCase();
    const hasNonOffEffort = Boolean(
      effort && effort !== 'off' && effort !== 'none' && effort !== '0',
    );

    const isEnabled =
      ctx.status.session.thinkingEnabled === true ||
      (ctx.status.session.thinkingEnabled !== false && (hasNonOffEffort || isActive));

    if (mode === 'active' ? !isActive : !isEnabled) {
      return null;
    }

    const raw = isEffectiveRawValue(widgetConfig, ctx);
    const glyph = resolveWidgetGlyph(widgetConfig, ctx.icons.thinking);
    const text = raw ? (isActive && mode === 'active' ? 'active' : 'on') : withIcon(glyph, 'think');

    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg: 'accent',
      meta: { codexColor: 'status-state' },
    });
  },
};

export const toolConfirmationWidget: WidgetDefinition = {
  type: 'tool-confirmation',
  name: 'Tool Confirmation Alert',
  description: 'High-visibility bold alert when an agent awaits tool approval (AGY)',
  category: 'harness',
  icon: '❗',
  defaultPriority: 96,
  compat: { claude: 'hidden', agy: 'native', grok: 'hidden', codex: 'hidden', pi: 'native' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: { label: 'CONFIRM' },
  render(widgetConfig, ctx) {
    if (ctx.status.session.toolConfirmationPending !== true) {
      return null;
    }

    const raw = isEffectiveRawValue(widgetConfig, ctx);
    const badgeText = widgetConfig.label?.trim() || 'CONFIRM';
    const glyph = resolveWidgetGlyph(widgetConfig, ctx.icons.confirm);
    const text = raw ? badgeText : withIcon(glyph, badgeText);

    // Clear `label` before buildWidgetSegment because `label` overrides the badge text itself
    // rather than acting as a separate prefix (avoids "APPROVE ❗ APPROVE").
    return buildWidgetSegment({ ...widgetConfig, label: undefined }, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg: 'danger',
      defaultBold: true,
      meta: { codexColor: 'status-state' },
    });
  },
};

export const effortWidget: WidgetDefinition = {
  type: 'effort',
  name: 'Reasoning Effort',
  description: 'Active model reasoning effort level (low, medium, high, xhigh, max)',
  category: 'harness',
  icon: '🔥',
  defaultPriority: 55,
  compat: { claude: 'native', agy: 'native', grok: 'native', codex: 'native', pi: 'native' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: { brackets: 'off', levelColors: false },
  render(widgetConfig, ctx) {
    const effort = (ctx.status.session.effort ?? ctx.status.model?.reasoningEffort)
      ?.trim()
      .toLowerCase();
    if (!effort) {
      return null;
    }
    const raw = isEffectiveRawValue(widgetConfig, ctx);
    const defaultIcon = widgetConfig.showIcon !== false ? ctx.icons.effort : '';
    const glyph = resolveWidgetGlyph(widgetConfig, defaultIcon);
    const dualParts = splitDualEffort(effort);

    if (dualParts) {
      const [plannerEffort, executorEffort] = dualParts;
      const plannerFg = resolveEffortColor(plannerEffort, widgetConfig.levelColors);
      const executorFg = resolveEffortColor(executorEffort, widgetConfig.levelColors);
      const effectiveColorLevel = Math.min(
        colorLevelToNumber(ctx.config.colorLevel),
        ctx.status.terminal.colorLevel,
      ) as 0 | 1 | 2 | 3;
      const useDualLevelColors =
        Boolean(widgetConfig.levelColors) &&
        !widgetConfig.fg &&
        !ctx.config.globalFg &&
        effectiveColorLevel > 0;

      if (useDualLevelColors) {
        const plannerCode = ansiColorCode(plannerFg, false, effectiveColorLevel, ctx.theme);
        const executorCode = ansiColorCode(executorFg, false, effectiveColorLevel, ctx.theme);
        const sepCode = ansiColorCode('muted', false, effectiveColorLevel, ctx.theme);
        if (plannerCode || executorCode) {
          const coloredCore = `${plannerCode}${plannerEffort}${sepCode}/${executorCode}${executorEffort}`;
          let text: string;
          if (raw) {
            text = coloredCore;
          } else {
            const [openB, closeB] = getEffortBracketPair(widgetConfig.brackets);
            const wrapped =
              openB || closeB ? `${sepCode}${openB}${coloredCore}${sepCode}${closeB}` : coloredCore;
            text = withIcon(glyph, wrapped);
          }

          return buildWidgetSegment(widgetConfig, ctx, {
            text,
            runsColored: true,
            defaultPriority: this.defaultPriority,
            defaultFg: plannerFg,
            meta: { codexColor: 'status-mode', effort },
          });
        }
      }

      const wrapped = wrapEffortBrackets(effort, widgetConfig.brackets);
      const text = raw ? effort : withIcon(glyph, wrapped);
      return buildWidgetSegment(widgetConfig, ctx, {
        text,
        defaultPriority: this.defaultPriority,
        defaultFg: plannerFg,
        meta: { codexColor: 'status-mode', effort },
      });
    }

    const wrapped = wrapEffortBrackets(effort, widgetConfig.brackets);
    const text = raw ? effort : withIcon(glyph, wrapped);
    const defaultFg = resolveEffortColor(effort, widgetConfig.levelColors);

    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg,
      meta: { codexColor: 'status-mode', effort },
    });
  },
};

export const vimModeWidget: WidgetDefinition = {
  type: 'vim-mode',
  name: 'Vim Mode',
  description: 'Editor vim mode indicator (NORMAL / INSERT / VISUAL)',
  category: 'harness',
  icon: '📝',
  defaultPriority: 65,
  compat: { claude: 'native', agy: 'native', grok: 'hidden', codex: 'hidden', pi: 'hidden' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  render(widgetConfig, ctx) {
    const mode = ctx.status.session.vimMode?.trim();
    if (!mode) {
      return null;
    }
    const upper = mode.toUpperCase();
    const isInsert = upper.includes('INSERT');
    const raw = isEffectiveRawValue(widgetConfig, ctx);
    const defaultIcon = widgetConfig.showIcon === true ? ctx.icons.vim : '';
    const glyph = resolveWidgetGlyph(widgetConfig, defaultIcon);
    const text = raw ? upper : withIcon(glyph, upper);

    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg: isInsert ? 'widgets.vimInsert' : 'widgets.vimNormal',
      defaultBold: true,
      meta: { codexColor: 'status-mode' },
    });
  },
};

export const fastModeWidget: WidgetDefinition = {
  type: 'fast-mode',
  name: 'Fast Mode',
  description: 'Indicator shown when fast inference mode is enabled',
  category: 'harness',
  icon: '⚡',
  defaultPriority: 50,
  compat: { claude: 'native', agy: 'hidden', grok: 'hidden', codex: 'native', pi: 'hidden' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  render(widgetConfig, ctx) {
    if (ctx.status.session.fastMode !== true) {
      return null;
    }
    const raw = isEffectiveRawValue(widgetConfig, ctx);
    const fastIcon = ctx.icons.fastMode.toUpperCase() === 'FAST' ? '' : ctx.icons.fastMode;
    const glyph = resolveWidgetGlyph(widgetConfig, fastIcon);
    const text = raw ? 'FAST' : withIcon(glyph, 'FAST');
    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg: 'warn',
      defaultBold: true,
      meta: { codexColor: 'status-mode' },
    });
  },
};

export const versionWidget: WidgetDefinition = {
  type: 'version',
  name: 'CLI Version',
  description: 'Host harness CLI version string',
  category: 'harness',
  icon: '🔖',
  defaultPriority: 25,
  compat: { claude: 'native', agy: 'native', grok: 'native', codex: 'native', pi: 'native' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  render(widgetConfig, ctx) {
    const ver = ctx.status.harness.version?.trim();
    if (!ver) {
      return null;
    }
    const id = ctx.status.harness.id;
    const badge = ctx.theme.harnessBadges[id] ?? ctx.theme.harnessBadges.generic;
    const raw = isEffectiveRawValue(widgetConfig, ctx);
    const normalized = ver.startsWith('v') ? ver : `v${ver}`;
    const defaultIcon = ctx.icons.version && ctx.icons.version !== 'v' ? ctx.icons.version : '';
    const glyph = resolveWidgetGlyph(widgetConfig, defaultIcon);
    const text = raw ? ver : withIcon(glyph, normalized);
    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg: badge.bg,
      meta: { codexColor: 'accent' },
    });
  },
};

export const accountWidget: WidgetDefinition = {
  type: 'account',
  name: 'Account & Plan',
  description: 'Subscription plan tier and/or account identifier',
  category: 'harness',
  icon: '👤',
  defaultPriority: 30,
  compat: { claude: 'enriched', agy: 'native', grok: 'enriched', codex: 'native', pi: 'hidden' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: { showPlan: true, showEmail: false },
  render(widgetConfig, ctx) {
    const plan = ctx.status.harness.planTier?.trim();
    const email = ctx.status.harness.accountEmail?.trim();
    const showPlan = widgetConfig.showPlan !== false;
    // Respect explicit `showEmail: false` (e.g. privacy/screenshots) even when `plan` is absent.
    const showEmail =
      widgetConfig.showEmail === true ||
      (widgetConfig.showEmail !== false && !plan && Boolean(email));

    const parts: string[] = [];
    if (showPlan && plan) parts.push(plan);
    if (showEmail && email) parts.push(email);
    if (parts.length === 0) {
      return null;
    }

    const core = parts.join(' · ');
    const raw = isEffectiveRawValue(widgetConfig, ctx);
    const glyph = resolveWidgetGlyph(widgetConfig, ctx.icons.account);
    const text = raw ? core : withIcon(glyph, core);
    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg: 'muted',
      meta: { codexColor: 'status-metadata' },
    });
  },
};

export const skillsWidget: WidgetDefinition = {
  type: 'skills',
  name: 'Skills Activity',
  description: 'Active or invoked Claude Code skills tracked via managed --hook events',
  category: 'harness',
  icon: '🧩',
  defaultPriority: 44,
  compat: { claude: 'enriched', agy: 'hidden', grok: 'hidden', codex: 'hidden', pi: 'hidden' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: { mode: 'current', hideWhenEmpty: false },
  render(widgetConfig, ctx) {
    const skills = ctx.status.session.skills;
    if (!skills && !isHarnessCompatible(this.compat, ctx.status.harness.id)) {
      return null;
    }

    const mode =
      widgetConfig.mode === 'count' || widgetConfig.mode === 'list' ? widgetConfig.mode : 'current';
    const hideWhenEmpty = widgetConfig.hideWhenEmpty === true;
    const raw = isEffectiveRawValue(widgetConfig, ctx);

    let rawCore: string;
    let displayCore: string;
    let isEmpty = false;

    if (mode === 'count') {
      const totalCalls =
        skills && Number.isFinite(skills.totalCalls) && skills.totalCalls > 0
          ? Math.floor(skills.totalCalls)
          : 0;
      if (totalCalls === 0) {
        if (hideWhenEmpty) {
          return null;
        }
        isEmpty = true;
        rawCore = 'none';
        displayCore = 'none';
      } else {
        rawCore = String(totalCalls);
        displayCore = `${totalCalls} ${totalCalls === 1 ? 'skill' : 'skills'}`;
      }
    } else if (mode === 'list') {
      const recent = (skills?.recent ?? []).map((entry) => entry.trim()).filter(Boolean);
      if (recent.length === 0) {
        if (hideWhenEmpty) {
          return null;
        }
        isEmpty = true;
        rawCore = 'none';
        displayCore = 'none';
      } else {
        rawCore = recent.join(', ');
        displayCore = rawCore;
      }
    } else {
      const current = skills?.current?.trim();
      if (!current) {
        if (hideWhenEmpty) {
          return null;
        }
        isEmpty = true;
        rawCore = 'none';
        displayCore = 'none';
      } else {
        rawCore = current;
        displayCore = current;
      }
    }

    const defaultIcon = widgetConfig.showIcon !== false ? ctx.icons.skills : '';
    const glyph = resolveWidgetGlyph(widgetConfig, defaultIcon);
    const text = raw ? rawCore : withIcon(glyph, displayCore);

    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg: isEmpty ? 'muted' : 'accent',
      defaultDim: isEmpty ? true : undefined,
      meta: {
        codexColor: 'status-mode',
        mode,
        current: skills?.current,
        totalCalls: skills?.totalCalls ?? 0,
        recentCount: skills?.recent?.length ?? 0,
      },
    });
  },
};

export const voiceStatusWidget: WidgetDefinition = {
  type: 'voice-status',
  name: 'Voice Status',
  description: 'Claude Code voice mode status from layered settings (voiceEnabled)',
  category: 'harness',
  icon: '🎤',
  defaultPriority: 36,
  compat: { claude: 'enriched', agy: 'hidden', grok: 'hidden', codex: 'hidden', pi: 'hidden' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: { style: 'icon-text', hideWhenOff: false },
  render(widgetConfig, ctx) {
    const enabled = ctx.status.session.voiceEnabled;
    if (typeof enabled !== 'boolean') {
      return null;
    }
    if (widgetConfig.hideWhenOff === true && !enabled) {
      return null;
    }

    const style =
      widgetConfig.style === 'icon' ||
      widgetConfig.style === 'text' ||
      widgetConfig.style === 'word'
        ? widgetConfig.style
        : 'icon-text';
    const raw = isEffectiveRawValue(widgetConfig, ctx);

    let text: string;
    if (raw) {
      text = enabled ? 'on' : 'off';
    } else if (style === 'icon') {
      const glyph = resolveWidgetGlyph(widgetConfig, ctx.icons.voice);
      text = glyph || (enabled ? '●' : '○');
    } else if (style === 'text') {
      text = enabled ? 'Voice: on' : 'Voice: off';
    } else if (style === 'word') {
      text = enabled ? 'Voice' : 'Off';
    } else {
      const defaultIcon = ctx.icons.style === 'text' ? '' : ctx.icons.voice;
      const glyph = resolveWidgetGlyph(widgetConfig, defaultIcon);
      text = withIcon(glyph, enabled ? 'Voice: on' : 'Voice: off');
    }

    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg: enabled ? 'success' : 'muted',
      defaultDim: enabled ? undefined : true,
      meta: { codexColor: 'status-mode', voiceEnabled: enabled, style },
    });
  },
};

export const remoteControlWidget: WidgetDefinition = {
  type: 'remote-control',
  name: 'Remote Control',
  description: 'Claude Code remote control session state from layered settings',
  category: 'harness',
  icon: '📡',
  defaultPriority: 36,
  compat: { claude: 'enriched', agy: 'hidden', grok: 'hidden', codex: 'hidden', pi: 'hidden' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: { style: 'icon-text', hideWhenOff: false },
  render(widgetConfig, ctx) {
    const enabled = ctx.status.session.remoteControlEnabled;
    if (typeof enabled !== 'boolean') {
      return null;
    }
    if (widgetConfig.hideWhenOff === true && !enabled) {
      return null;
    }

    const style =
      widgetConfig.style === 'icon' ||
      widgetConfig.style === 'text' ||
      widgetConfig.style === 'word' ||
      widgetConfig.style === 'label-check' ||
      widgetConfig.style === 'label-mark'
        ? widgetConfig.style
        : 'icon-text';
    const raw = isEffectiveRawValue(widgetConfig, ctx);

    let text: string;
    if (raw) {
      text = enabled ? 'on' : 'off';
    } else if (style === 'icon') {
      const glyph = resolveWidgetGlyph(widgetConfig, ctx.icons.remote);
      text = glyph || (enabled ? '●' : '○');
    } else if (style === 'text') {
      text = enabled ? 'Remote: on' : 'Remote: off';
    } else if (style === 'word') {
      text = enabled ? 'Remote' : 'Off';
    } else if (style === 'label-check') {
      text = enabled ? 'Remote ✓' : 'Remote ✗';
    } else if (style === 'label-mark') {
      text = enabled ? 'Remote ●' : 'Remote ○';
    } else {
      const defaultIcon = ctx.icons.style === 'text' ? '' : ctx.icons.remote;
      const glyph = resolveWidgetGlyph(widgetConfig, defaultIcon);
      text = withIcon(glyph, enabled ? 'Remote: on' : 'Remote: off');
    }

    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg: enabled ? 'info' : 'muted',
      defaultDim: enabled ? undefined : true,
      meta: { codexColor: 'status-mode', remoteControlEnabled: enabled, style },
    });
  },
};

export const claudeStatusWidget: WidgetDefinition = {
  type: 'claude-status',
  name: 'Claude Service Status',
  description: 'Live status.claude.com health indicator with optional 48h incident history strip',
  category: 'harness',
  icon: '●',
  defaultPriority: 32,
  compat: { claude: 'enriched', agy: 'hidden', grok: 'hidden', codex: 'hidden', pi: 'hidden' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: { showHistory: false, clickable: true },
  render(widgetConfig, ctx) {
    const svc = ctx.status.harness.serviceStatus;
    if (!svc || !svc.indicator?.trim()) {
      return null;
    }

    const info = normalizeServiceStatusIndicator(svc.indicator);
    const linkUrl = widgetConfig.clickable !== false ? CLAUDE_STATUS_URL : undefined;
    const raw = isEffectiveRawValue(widgetConfig, ctx);

    if (raw) {
      return buildWidgetSegment(widgetConfig, ctx, {
        text: info.label,
        defaultPriority: this.defaultPriority,
        defaultFg: info.fg,
        defaultDim: info.dim,
        linkUrl,
        meta: {
          codexColor: 'status-state',
          indicator: svc.indicator,
          label: info.label,
          stale: Boolean(svc.stale),
        },
      });
    }

    const defaultIcon = widgetConfig.showIcon !== false ? ctx.icons.serviceStatus : '';
    const glyph = resolveWidgetGlyph(widgetConfig, defaultIcon);
    const statusText = withIcon(glyph, info.label);

    const history =
      widgetConfig.showHistory === true && Array.isArray(svc.history) && svc.history.length > 0
        ? svc.history.slice(-8)
        : undefined;

    if (history) {
      const effectiveColorLevel = Math.min(
        colorLevelToNumber(ctx.config.colorLevel),
        ctx.status.terminal.colorLevel,
      ) as 0 | 1 | 2 | 3;

      let text: string;
      if (effectiveColorLevel > 0) {
        const prefixColor = widgetConfig.fg ?? ctx.config.globalFg ?? info.fg;
        const prefixCode = ansiColorCode(prefixColor, false, effectiveColorLevel, ctx.theme);
        const coloredPrefix = prefixCode ? `${prefixCode}${statusText}${ANSI_RESET}` : statusText;
        const coloredBlocks = history
          .map((level) => {
            const hex = STATUS_HISTORY_COLORS[level] ?? STATUS_HISTORY_COLORS.none;
            const blockCode = ansiColorCode(hex, false, effectiveColorLevel, ctx.theme);
            return blockCode ? `${blockCode}█${ANSI_RESET}` : '█';
          })
          .join('');
        text = `${coloredPrefix} ${coloredBlocks}`;
      } else {
        text = `${statusText} ${'█'.repeat(history.length)}`;
      }

      return buildWidgetSegment(widgetConfig, ctx, {
        text,
        rawAnsi: true,
        defaultPriority: this.defaultPriority,
        defaultFg: info.fg,
        defaultDim: info.dim,
        linkUrl,
        meta: {
          codexColor: 'status-state',
          indicator: svc.indicator,
          label: info.label,
          stale: Boolean(svc.stale),
          history,
        },
      });
    }

    return buildWidgetSegment(widgetConfig, ctx, {
      text: statusText,
      defaultPriority: this.defaultPriority,
      defaultFg: info.fg,
      defaultDim: info.dim,
      linkUrl,
      meta: {
        codexColor: 'status-state',
        indicator: svc.indicator,
        label: info.label,
        stale: Boolean(svc.stale),
      },
    });
  },
};

export const SESSION_WIDGETS: WidgetDefinition[] = [
  sessionClockWidget,
  apiDurationWidget,
  turnTimerWidget,
  turnCountWidget,
  sessionNameWidget,
  sessionIdWidget,
  agentStateWidget,
  activeAgentWidget,
  subagentsWidget,
  artifactsWidget,
  backgroundTasksWidget,
  pendingInputWidget,
  sandboxWidget,
  cycleModeWidget,
  outputStyleWidget,
  profileWidget,
  thinkingWidget,
  toolConfirmationWidget,
  effortWidget,
  vimModeWidget,
  fastModeWidget,
  versionWidget,
  accountWidget,
  skillsWidget,
  voiceStatusWidget,
  remoteControlWidget,
  claudeStatusWidget,
];
