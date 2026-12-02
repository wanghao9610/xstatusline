import type { WidgetDefinition } from '../core/types.js';
import { buildWidgetSegment, formatDuration, isHarnessCompatible, withIcon } from './helpers.js';

export const sessionClockWidget: WidgetDefinition = {
  type: 'session-clock',
  name: 'Session Clock',
  description: 'Cumulative elapsed session duration',
  category: 'harness',
  icon: '🕒',
  defaultPriority: 45,
  compat: { claude: 'native', agy: 'enriched', grok: 'native', codex: 'hidden' },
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
    const text = widgetConfig.rawValue ? formatted : withIcon(ctx.icons.clock, formatted);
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
  compat: { claude: 'native', agy: 'enriched', grok: 'native', codex: 'hidden' },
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

    let text: string;
    if (widgetConfig.rawValue) {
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
  description: 'Elapsed duration of the active agent turn (e.g. Grok turn timer)',
  category: 'harness',
  icon: '⏳',
  defaultPriority: 65,
  compat: { claude: 'hidden', agy: 'hidden', grok: 'native', codex: 'hidden' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  render(widgetConfig, ctx) {
    const turnMs = ctx.status.session.turnDurationMs;
    if (turnMs === undefined || !Number.isFinite(turnMs) || turnMs < 0) {
      return null;
    }
    const formatted = formatDuration(turnMs, { subsecond: true });
    if (!formatted) return null;
    const text = widgetConfig.rawValue ? formatted : withIcon(ctx.icons.timer, formatted);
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
  description: 'Session user turn count and detected context compactions from transcript',
  category: 'harness',
  icon: '🔢',
  defaultPriority: 38,
  compat: { claude: 'enriched', agy: 'enriched', grok: 'enriched', codex: 'hidden' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: { showCompactions: true, hideWhenZero: true },
  render(widgetConfig, ctx) {
    const turns = ctx.status.session.turnCount;
    if (turns === undefined || !Number.isFinite(turns)) {
      return null;
    }
    const hideWhenZero = widgetConfig.hideWhenZero !== false;
    if (hideWhenZero && turns <= 0) {
      return null;
    }

    const compactions = ctx.status.session.compactionCount ?? 0;
    const showCompactions = widgetConfig.showCompactions !== false && compactions > 0;

    let text: string;
    if (widgetConfig.rawValue) {
      text = String(turns);
    } else if (showCompactions) {
      text = `${turns}t · ${compactions}c`;
    } else {
      text = `${turns} ${turns === 1 ? 'turn' : 'turns'}`;
    }

    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg: 'widgets.session',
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
  compat: { claude: 'native', agy: 'native', grok: 'native', codex: 'native' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: { maxLength: 24 },
  render(widgetConfig, ctx) {
    const name = ctx.status.session.name?.trim();
    if (!name) {
      return null;
    }
    const text = widgetConfig.rawValue ? name : withIcon(ctx.icons.sessionName, name);
    return buildWidgetSegment({ ...widgetConfig, maxLength: widgetConfig.maxLength ?? 24 }, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg: 'widgets.session',
      meta: { codexColor: 'status-thread' },
    });
  },
};

export const agentStateWidget: WidgetDefinition = {
  type: 'agent-state',
  name: 'Agent State',
  description: 'Live agent activity state (thinking, working, tool_use, idle)',
  category: 'harness',
  icon: '⚡',
  defaultPriority: 70,
  compat: { claude: 'hidden', agy: 'native', grok: 'hidden', codex: 'native' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: { showIcon: true },
  render(widgetConfig, ctx) {
    const rawState = ctx.status.session.agentState?.trim();
    if (!rawState) {
      return null;
    }

    const lowered = rawState.toLowerCase();
    let stateIcon = ctx.icons.agentWorking;
    let defaultFg = 'widgets.agentState';

    if (lowered === 'thinking') {
      stateIcon = ctx.icons.agentThinking;
    } else if (lowered === 'tool_use' || lowered === 'tool-use') {
      stateIcon = ctx.icons.agentToolUse;
      defaultFg = 'info';
    } else if (lowered === 'idle' || lowered === 'ready' || lowered === 'waiting') {
      stateIcon = ctx.icons.agentIdle;
      defaultFg = 'muted';
    } else if (lowered === 'working' || lowered === 'starting') {
      stateIcon = ctx.icons.agentWorking;
    }

    // In `iconStyle: 'text'`, state icons (`idle`, `think`, `work`, `tool`) repeat `rawState`.
    const showIcon =
      widgetConfig.showIcon !== false && !widgetConfig.rawValue && ctx.icons.style !== 'text';
    const text = showIcon ? withIcon(stateIcon, rawState) : rawState;

    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg,
      meta: { codexColor: 'status-state' },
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
  compat: { claude: 'hidden', agy: 'native', grok: 'hidden', codex: 'hidden' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: { showRoles: false, hideWhenZero: true },
  render(widgetConfig, ctx) {
    const subs = ctx.status.agents?.subagents;
    if (!subs) {
      return null;
    }

    const total = subs.length;
    const hideWhenZero = widgetConfig.hideWhenZero !== false;
    if (hideWhenZero && total === 0) {
      return null;
    }

    const isActiveStatus = (s: string) =>
      ['running', 'working', 'active', 'thinking', 'starting'].includes(s.toLowerCase());
    const runningList = subs.filter((s) => isActiveStatus(s.status));
    const running = runningList.length;
    const ratio = `${running}/${total}`;

    let text: string;
    if (widgetConfig.rawValue) {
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
      text = widgetConfig.showIcon === true ? withIcon(ctx.icons.subagents, core) : core;
    }

    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg: running > 0 ? 'widgets.agentState' : 'muted',
      meta: { codexColor: 'status-state' },
    });
  },
};

export const sandboxWidget: WidgetDefinition = {
  type: 'sandbox',
  name: 'Sandbox Status',
  description: 'Execution sandbox / permission profile status (AGY & Codex)',
  category: 'harness',
  icon: '🔒',
  defaultPriority: 42,
  compat: { claude: 'hidden', agy: 'native', grok: 'hidden', codex: 'native' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: { style: 'text', hideWhenOff: false },
  render(widgetConfig, ctx) {
    const sb = ctx.status.sandbox;
    if (!sb) {
      return null;
    }
    if (widgetConfig.hideWhenOff === true && !sb.enabled) {
      return null;
    }

    const style = widgetConfig.style ?? 'text';
    const isBadge = style === 'badge' && !widgetConfig.rawValue;
    let text: string;

    if (widgetConfig.rawValue) {
      text = sb.enabled ? 'on' : 'off';
    } else if (style === 'profile') {
      const label = sb.profileName || (sb.enabled ? 'sandbox' : 'unsandboxed');
      text = widgetConfig.showIcon === true ? withIcon(ctx.icons.sandbox, label) : label;
    } else if (style === 'badge') {
      const label = sb.enabled ? 'SANDBOX' : 'UNSANDBOXED';
      text = withIcon(ctx.icons.sandbox, label);
    } else {
      const label = sb.enabled ? 'sandbox' : 'unsandboxed';
      text = widgetConfig.showIcon === true ? withIcon(ctx.icons.sandbox, label) : label;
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
  description: 'Agent execution mode (AGY cycle_mode: Auto/Plan; Codex approval policy)',
  category: 'harness',
  icon: '🧭',
  defaultPriority: 50,
  compat: { claude: 'hidden', agy: 'native', grok: 'hidden', codex: 'native' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: { style: 'text' },
  render(widgetConfig, ctx) {
    const rawMode = ctx.status.session.cycleMode?.trim();
    if (!rawMode) {
      return null;
    }

    const lower = rawMode.toLowerCase();
    const useSymbols = ctx.icons.style !== 'text' && ctx.icons.style !== 'none';
    let text: string;

    if (widgetConfig.rawValue) {
      text = rawMode;
    } else if (lower === 'auto') {
      text = useSymbols ? '⚡ Auto' : 'Auto';
    } else if (lower === 'plan') {
      text = useSymbols ? '◫ Plan' : 'Plan';
    } else if (lower === 'ask') {
      text = 'Ask';
    } else {
      text = rawMode;
    }

    const isBadge = widgetConfig.style === 'badge' && !widgetConfig.rawValue;
    const accent = lower === 'auto' || lower === 'never' ? 'warn' : 'info';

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
  compat: { claude: 'native', agy: 'hidden', grok: 'hidden', codex: 'hidden' },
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

    const text =
      widgetConfig.rawValue || widgetConfig.showIcon !== true
        ? styleName
        : withIcon(ctx.icons.outputStyle, styleName);

    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg: 'secondary',
      meta: { codexColor: 'status-mode' },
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
  compat: { claude: 'native', agy: 'native', grok: 'native', codex: 'native' },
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

    const text = widgetConfig.rawValue
      ? isActive && mode === 'active'
        ? 'active'
        : 'on'
      : withIcon(ctx.icons.thinking, 'think');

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
  compat: { claude: 'hidden', agy: 'native', grok: 'hidden', codex: 'hidden' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: { label: 'CONFIRM' },
  render(widgetConfig, ctx) {
    if (ctx.status.session.toolConfirmationPending !== true) {
      return null;
    }

    const badgeText = widgetConfig.label?.trim() || 'CONFIRM';
    const text = widgetConfig.rawValue ? badgeText : withIcon(ctx.icons.confirm, badgeText);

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
  description: 'Active model reasoning effort level (low, medium, high, max)',
  category: 'harness',
  icon: '🔥',
  defaultPriority: 55,
  compat: { claude: 'native', agy: 'native', grok: 'native', codex: 'native' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  render(widgetConfig, ctx) {
    const effort = (ctx.status.session.effort ?? ctx.status.model?.reasoningEffort)
      ?.trim()
      .toLowerCase();
    if (!effort) {
      return null;
    }
    const text = widgetConfig.rawValue ? effort : withIcon(ctx.icons.effort, effort);
    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg: 'accent',
      meta: { codexColor: 'status-mode' },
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
  compat: { claude: 'native', agy: 'native', grok: 'hidden', codex: 'hidden' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  render(widgetConfig, ctx) {
    const mode = ctx.status.session.vimMode?.trim();
    if (!mode) {
      return null;
    }
    const upper = mode.toUpperCase();
    const isInsert = upper.includes('INSERT');
    const text =
      widgetConfig.showIcon === true && !widgetConfig.rawValue
        ? withIcon(ctx.icons.vim, upper)
        : upper;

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
  compat: { claude: 'native', agy: 'hidden', grok: 'hidden', codex: 'native' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  render(widgetConfig, ctx) {
    if (ctx.status.session.fastMode !== true) {
      return null;
    }
    const fastIcon = ctx.icons.fastMode.toUpperCase() === 'FAST' ? '' : ctx.icons.fastMode;
    const text = widgetConfig.rawValue ? 'FAST' : withIcon(fastIcon, 'FAST');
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
  compat: { claude: 'native', agy: 'native', grok: 'native', codex: 'native' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  render(widgetConfig, ctx) {
    const ver = ctx.status.harness.version?.trim();
    if (!ver) {
      return null;
    }
    const normalized = ver.startsWith('v') ? ver : `v${ver}`;
    let text: string;
    if (widgetConfig.rawValue) {
      text = ver;
    } else if (ctx.icons.version && ctx.icons.version !== 'v') {
      text = withIcon(ctx.icons.version, normalized);
    } else {
      text = normalized;
    }
    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg: 'muted',
      meta: { codexColor: 'status-metadata' },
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
  compat: { claude: 'hidden', agy: 'native', grok: 'hidden', codex: 'native' },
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
    const text = widgetConfig.rawValue ? core : withIcon(ctx.icons.account, core);
    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg: 'muted',
      meta: { codexColor: 'status-metadata' },
    });
  },
};

export const SESSION_WIDGETS: WidgetDefinition[] = [
  sessionClockWidget,
  apiDurationWidget,
  turnTimerWidget,
  turnCountWidget,
  sessionNameWidget,
  agentStateWidget,
  subagentsWidget,
  sandboxWidget,
  cycleModeWidget,
  outputStyleWidget,
  thinkingWidget,
  toolConfirmationWidget,
  effortWidget,
  vimModeWidget,
  fastModeWidget,
  versionWidget,
  accountWidget,
];
