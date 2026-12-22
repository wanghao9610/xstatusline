import React, { useEffect, useState } from 'react';
import { Box, Text } from 'ink';
import {
  MERGE_MODES,
  NUMBER_STYLES,
  WIDGET_TYPES,
  normalizeMergeMode,
  type NumberStyle,
  type StatuslineConfig,
  type WidgetConfig,
} from '../../config/schema.js';
import { currencyToSymbol } from '../../widgets/currency.js';
import { WIDGET_REGISTRY } from '../../widgets/registry.js';
import { useSafeInput } from '../hooks/useSafeInput.js';
import {
  createNextWidgetId,
  getEditableLinesForScope,
  getEffectiveConfigForScope,
  getScopeBadgeInfo,
  updateSingleLineForScope,
  type ConfigScope,
} from '../state/scope-helpers.js';
import {
  TUI_COLORS,
  computeVirtualWindow,
  makeDivider,
  resolveLayoutTokens,
  type LayoutTokens,
} from '../style/layout.js';
import { AlignedRow, formatIconLabel, renderCompatSpans } from './AlignedRow.js';
import { KeyHintBar } from './KeyHintBar.js';
import { NUMERIC_WIDGET_TYPES, WidgetConfigModal } from './WidgetConfigModal.js';
import { WidgetPicker } from './WidgetPicker.js';

export { NUMERIC_WIDGET_TYPES };

export interface ItemsEditorProps {
  config: StatuslineConfig;
  scope: ConfigScope;
  lineIndex: number;
  maxVisible?: number;
  width?: number;
  compact?: boolean;
  layout?: LayoutTokens;
  isActive?: boolean;
  onChangeConfig: (next: StatuslineConfig) => void;
  onBack: () => void;
}

const NUM_COL_WIDTH = 3;
const WIDGET_COL_WIDTH = 22;
const COMPAT_COL_WIDTH = 18; // "[CC AGY GK CDX PI]"

const WIDGET_NUMBER_STYLE_CYCLE: ReadonlyArray<NumberStyle | undefined> = [
  undefined,
  ...NUMBER_STYLES,
];

function formatWidgetOptionsSummary(
  widget: WidgetConfig,
  context?: { autoAlignEnabled?: boolean; mergedFromPrev?: boolean },
): string {
  const parts: string[] = [];

  if (widget.type === 'harness' && widget.style) parts.push(widget.style);
  if (widget.type === 'model') {
    if (widget.format === 'compact') parts.push('compact');
    parts.push(`reasoning:${widget.showReasoning === false ? 'off' : 'on'}`);
    if (widget.showIcon === true) parts.push('icon');
  }
  if (widget.type === 'context-bar') {
    parts.push(`w:${widget.width ?? 10}`);
    if (widget.style && widget.style !== 'blocks') parts.push(widget.style);
    parts.push(`warn:${widget.warnAt ?? 70}`);
    parts.push(`crit:${widget.dangerAt ?? 85}`);
    if (widget.showPercentage) parts.push('pct');
    if (widget.invertFill) parts.push('invert');
  }
  if (widget.type === 'context-percentage') {
    parts.push(widget.mode ?? 'used');
  }
  if (widget.type === 'context-usable') {
    parts.push(`thr:${widget.threshold ?? 'auto'}`);
  }
  if (widget.type === 'context-length') {
    if (widget.showMax === false) parts.push('no-max');
    if (widget.showIcon === true) parts.push('icon');
  }
  if (widget.type === 'compaction-count') {
    if (widget.metric && widget.metric !== 'count') parts.push(widget.metric);
    if (widget.showTriggers) parts.push('triggers');
    if (widget.showReclaimed) parts.push('reclaimed');
  }
  if (widget.type === 'cwd') {
    parts.push(widget.format ?? 'fish');
    if (widget.segments) parts.push(`seg:${widget.segments}`);
    if (widget.clickable) parts.push(widget.clickable === true ? 'file' : String(widget.clickable));
  }
  if (widget.type === 'git-root-dir' && widget.clickable) {
    parts.push(widget.clickable === true ? 'file' : String(widget.clickable));
  }
  if (widget.type === 'rate-limit-5h' || widget.type === 'rate-limit-weekly') {
    if (widget.mode === 'remaining') parts.push('remaining');
    parts.push(`reset:${widget.showReset === false ? 'off' : 'on'}`);
    if (widget.showPace) parts.push('pace');
    if (widget.showForecast) parts.push('forecast');
    if (widget.showLimitEta) parts.push('eta');
    if (widget.showBar) parts.push('bar');
    if (widget.showTimeCursor) parts.push('cursor');
    if (widget.hideWhenEmpty) parts.push('hide-empty');
  }
  if (widget.type === 'spend-limit') {
    if (widget.currency) {
      parts.push(
        widget.exchangeRate !== undefined
          ? `${widget.currency}@${widget.exchangeRate}`
          : widget.currency,
      );
    }
    if (widget.mode && widget.mode !== 'both') parts.push(widget.mode);
    if (widget.direction === 'remaining') parts.push('remaining');
    if (widget.showBar) parts.push('bar');
    if (widget.hideWhenEmpty === false) parts.push('show-empty');
  }
  if (widget.type === 'model-quota') {
    if (widget.bucket && widget.bucket !== 'auto') parts.push(widget.bucket);
    if (widget.direction === 'remaining') parts.push('remaining');
    if (widget.showBar) parts.push('bar');
    if (widget.hideWhenEmpty === false) parts.push('show-empty');
  }
  if (widget.type === 'quota-timer') {
    parts.push(widget.window ?? '5h');
    parts.push(widget.metric ?? 'reset');
    if (widget.showDate) parts.push(widget.timeFormat ?? '24h');
    if (widget.showBar) parts.push('bar');
    if (widget.hideWhenEmpty) parts.push('hide-empty');
  }
  if (widget.type === 'token-speed') {
    parts.push(widget.mode ?? 'output');
    if (widget.style === 'compact') parts.push('compact');
    if (widget.windowSeconds && widget.windowSeconds > 0) parts.push(`${widget.windowSeconds}s`);
  }
  if (widget.type === 'cache-rate') {
    parts.push(widget.scope ?? 'session');
    if (widget.showTtl === false) parts.push('ttl:off');
    if (widget.showMisses) parts.push('misses');
  }
  if (widget.type === 'cache-io') {
    if (widget.mode && widget.mode !== 'both') parts.push(widget.mode);
    if (widget.scope && widget.scope !== 'turn') parts.push(widget.scope);
    if (widget.showShare === false) parts.push('share:off');
  }
  if (widget.type === 'cache-misses' && widget.mode && widget.mode !== 'ratio') {
    parts.push(widget.mode);
  }
  if (widget.type === 'session-cost') {
    const sym = currencyToSymbol(widget.currency);
    if (widget.currency) {
      parts.push(
        widget.exchangeRate !== undefined && widget.currency === 'CNY'
          ? `${widget.currency}@${widget.exchangeRate}`
          : widget.currency,
      );
    }
    if (widget.precision !== undefined && widget.precision !== 2)
      parts.push(`p:${widget.precision}`);
    if (widget.showSubagent) parts.push('sub');
    if (widget.warnAt !== undefined) parts.push(`warn:${sym}${widget.warnAt}`);
    if (widget.dangerAt !== undefined) parts.push(`crit:${sym}${widget.dangerAt}`);
  }
  if (widget.type === 'project-cost') {
    const sym = currencyToSymbol(widget.currency);
    if (widget.scope === 'harness') parts.push('harness');
    if (widget.currency) {
      parts.push(
        widget.exchangeRate !== undefined && widget.currency === 'CNY'
          ? `${widget.currency}@${widget.exchangeRate}`
          : widget.currency,
      );
    }
    if (widget.precision !== undefined && widget.precision !== 2)
      parts.push(`p:${widget.precision}`);
    if (widget.showCounts) parts.push('counts');
    if (widget.warnAt !== undefined) parts.push(`warn:${sym}${widget.warnAt}`);
    if (widget.dangerAt !== undefined) parts.push(`crit:${sym}${widget.dangerAt}`);
  }
  if (widget.type === 'cost-rate') {
    const sym = currencyToSymbol(widget.currency);
    if (widget.currency) {
      parts.push(
        widget.exchangeRate !== undefined && widget.currency === 'CNY'
          ? `${widget.currency}@${widget.exchangeRate}`
          : widget.currency,
      );
    }
    if (widget.basis === 'api') parts.push('api');
    if (widget.precision !== undefined && widget.precision !== 2)
      parts.push(`p:${widget.precision}`);
    if (widget.warnAt !== undefined) parts.push(`warn:${sym}${widget.warnAt}`);
    if (widget.dangerAt !== undefined) parts.push(`crit:${sym}${widget.dangerAt}`);
  }
  if (widget.type === 'git-branch') {
    if (widget.fishStyle) parts.push('fish');
    if (widget.clickable) parts.push('link');
  }
  if (widget.type === 'git-changes') {
    if (widget.part && widget.part !== 'all') parts.push(widget.part);
    if (widget.showDiffStat === false) parts.push('diff:off');
    if (widget.showAheadBehind === false) parts.push('ab:off');
    if (widget.showCounts) parts.push('counts');
    if (widget.showClean) parts.push('clean');
  }
  if (widget.type === 'git-sha' && widget.length && widget.length !== 7) {
    parts.push(`len:${widget.length}`);
  }
  if (widget.type === 'git-worktree') {
    if (widget.mode && widget.mode !== 'name') parts.push(widget.mode);
    if (widget.fishStyle) parts.push('fish');
  }
  if (widget.type === 'git-remote') {
    parts.push(widget.format ?? 'owner/repo');
    if (widget.ownerOnlyIfFork) parts.push('fork-owner');
    if (widget.clickable === false) parts.push('no-link');
  }
  if (widget.type === 'git-fork' && widget.mode && widget.mode !== 'badge') {
    parts.push(widget.mode);
  }
  if (widget.type === 'vcs-revision' && widget.showDescription) {
    parts.push('desc');
  }
  if (widget.type === 'pr-status') {
    if (widget.showDraft === false) parts.push('draft:off');
    if (widget.showReview === false) parts.push('review:off');
    if (widget.showTitle) parts.push('title');
  }
  if (widget.type === 'sandbox') {
    if (widget.style) parts.push(widget.style);
    if (widget.showNetwork) parts.push('net');
    if (widget.showFs) parts.push('fs');
    if (widget.hideWhenOff) parts.push('hide-off');
  }
  if (widget.type === 'cycle-mode') {
    if (widget.style) parts.push(widget.style);
    if (widget.showReviewer) parts.push('reviewer');
  }
  if (widget.type === 'effort') {
    if (widget.brackets && widget.brackets !== 'off') parts.push(widget.brackets);
    if (widget.levelColors) parts.push('colored');
  }
  if (widget.type === 'thinking' && widget.mode) {
    parts.push(widget.mode);
  }
  if (widget.type === 'output-style' && widget.hideDefault === false) {
    parts.push('show-default');
  }
  if (widget.type === 'profile' && widget.hideDefault === false) {
    parts.push('show-default');
  }
  if (widget.type === 'skills' && widget.mode && widget.mode !== 'current') {
    parts.push(widget.mode);
  }
  if (
    (widget.type === 'voice-status' || widget.type === 'remote-control') &&
    widget.style &&
    widget.style !== 'icon-text'
  ) {
    parts.push(widget.style);
  }
  if (widget.type === 'claude-status' && widget.showHistory) {
    parts.push('48h');
  }
  if (widget.type === 'session-id') {
    if (widget.length && widget.length !== 8) parts.push(`len:${widget.length}`);
    if (widget.hideWhenEmpty) parts.push('hide-empty');
  }
  if (widget.type === 'subagents' && widget.showRoles) {
    parts.push('roles');
  }
  if (widget.type === 'session-name') {
    if (widget.maxLength) parts.push(`max:${widget.maxLength}`);
    if (widget.hideWhenEmpty) parts.push('hide-empty');
  }
  if (widget.type === 'agent-state' && widget.hideStates?.length) {
    parts.push(`hide:${widget.hideStates.length}`);
  }
  if (widget.type === 'account') {
    if (widget.showPlan === false) parts.push('plan:off');
    if (widget.showEmail) parts.push('email');
  }
  if (widget.type === 'free-memory' && widget.mode && widget.mode !== 'free') {
    parts.push(widget.mode);
  }
  if (widget.type === 'flex-separator') {
    parts.push('spring');
  }
  if (widget.type === 'separator') {
    parts.push(`"${widget.character ?? '│'}"`);
  }
  if (widget.type === 'custom-text' && widget.text) {
    parts.push(`"${widget.text}"`);
  }
  if (widget.type === 'custom-command' && widget.command) {
    parts.push(widget.command);
    if (widget.preserveColors) parts.push('ansi');
    if (widget.maxWidth) parts.push(`w:${widget.maxWidth}`);
    if (typeof widget.metadata?.cacheTtlSec === 'number') {
      parts.push(`ttl:${widget.metadata.cacheTtlSec}s`);
    }
    if (widget.metadata?.passStdin === false) parts.push('no-stdin');
  }
  if (widget.type === 'link') {
    if (widget.text) parts.push(`"${widget.text}"`);
    else if (widget.url) parts.push(widget.url);
  }
  if (widget.hideWhenZero === true) {
    parts.push('hide0');
  }
  if (widget.rawValue) {
    parts.push('raw');
  }
  if (widget.numberFormat?.style) {
    parts.push(`num:${widget.numberFormat.style}`);
  }
  if (
    widget.maxLength !== undefined &&
    widget.type !== 'session-name' &&
    widget.type !== 'vcs-revision'
  ) {
    parts.push(`max:${widget.maxLength}`);
  }
  if (widget.priority !== undefined) {
    parts.push(`prio:${widget.priority}`);
  }
  const mergeMode = normalizeMergeMode(widget.merge);
  if (mergeMode !== 'off') parts.push(mergeMode);
  if (context?.autoAlignEnabled && !context?.mergedFromPrev && widget.excludeFromAutoAlign) {
    parts.push('[no-align]');
  }
  if (widget.label) parts.push(`lbl:"${widget.label}"`);

  return parts.join(' · ') || 'default';
}

export function ItemsEditor({
  config,
  scope,
  lineIndex,
  maxVisible,
  width = 76,
  compact = false,
  layout,
  isActive = true,
  onChangeConfig,
  onBack,
}: ItemsEditorProps): React.ReactElement {
  const allLines = getEditableLinesForScope(config, scope);
  const effectiveConfig = getEffectiveConfigForScope(config, scope);
  const autoAlignEnabled = effectiveConfig.powerline.enabled && effectiveConfig.powerline.autoAlign;
  const line = allLines[lineIndex] ?? [];
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [subMode, setSubMode] = useState<'list' | 'picker' | 'config'>('list');
  const [isMoving, setIsMoving] = useState(false);

  const tokens = resolveLayoutTokens(layout, width, compact);
  const effectiveMaxVisible = maxVisible ?? tokens.listMaxVisible;
  const safeSelected = line.length === 0 ? 0 : Math.min(selectedIndex, line.length - 1);
  const moving = isMoving && subMode === 'list' && line.length > 1;
  const scopeBadge = getScopeBadgeInfo(scope);
  const selectedWidget = line[safeSelected];
  const selectedMergedFromPrev =
    safeSelected > 0 && normalizeMergeMode(line[safeSelected - 1]?.merge) !== 'off';
  const canToggleAutoAlign =
    Boolean(selectedWidget) &&
    !selectedMergedFromPrev &&
    selectedWidget.type !== 'separator' &&
    selectedWidget.type !== 'flex-separator';
  const selectedIsNumeric = Boolean(
    selectedWidget && NUMERIC_WIDGET_TYPES.has(selectedWidget.type),
  );

  useEffect(() => {
    if (subMode !== 'list' || line.length <= 1) {
      setIsMoving(false);
    }
  }, [subMode, line.length]);

  useEffect(() => {
    setIsMoving(false);
    setSelectedIndex(0);
  }, [scope, lineIndex]);

  const commitLine = (nextLine: WidgetConfig[]) => {
    onChangeConfig(updateSingleLineForScope(config, scope, lineIndex, nextLine));
  };

  const moveSelected = (delta: -1 | 1) => {
    const targetIndex = safeSelected + delta;
    if (targetIndex < 0 || targetIndex >= line.length) {
      return;
    }
    const next = [...line];
    const [moved] = next.splice(safeSelected, 1);
    next.splice(targetIndex, 0, moved);
    commitLine(next);
    setSelectedIndex(targetIndex);
  };

  useSafeInput(
    (input, key) => {
      if (key.ctrl || (key.meta && !key.escape)) {
        return;
      }

      if (moving) {
        if (key.return || key.escape || input === ' ') {
          setIsMoving(false);
          return;
        }
        if (key.upArrow || input === 'k' || input === 'K') {
          moveSelected(-1);
          return;
        }
        if (key.downArrow || input === 'j' || input === 'J') {
          moveSelected(1);
          return;
        }
        // Ignore destructive / type-cycling / modal keys while moving a widget
        return;
      }

      if (key.escape) {
        onBack();
        return;
      }

      // Move selected widget up/down directly (Shift+Arrows or K/J)
      if ((key.upArrow && key.shift) || input === 'K') {
        moveSelected(-1);
        return;
      }
      if ((key.downArrow && key.shift) || input === 'J') {
        moveSelected(1);
        return;
      }

      if (key.upArrow || input === 'k') {
        if (line.length > 0) {
          setSelectedIndex((prev) => {
            const clamped = Math.min(prev, line.length - 1);
            return clamped > 0 ? clamped - 1 : line.length - 1;
          });
        }
        return;
      }
      if (key.downArrow || input === 'j') {
        if (line.length > 0) {
          setSelectedIndex((prev) => {
            const clamped = Math.min(prev, line.length - 1);
            return (clamped + 1) % line.length;
          });
        }
        return;
      }

      // Cycle widget type in place with Left/Right arrows (ccstatusline muscle memory)
      if ((key.leftArrow || key.rightArrow) && line.length > 0) {
        const current = line[safeSelected];
        const curTypeIdx = WIDGET_TYPES.indexOf(current.type);
        const baseIdx = curTypeIdx >= 0 ? curTypeIdx : 0;
        const dir = key.leftArrow ? -1 : 1;
        const nextType = WIDGET_TYPES[(baseIdx + dir + WIDGET_TYPES.length) % WIDGET_TYPES.length];
        const nextDef = WIDGET_REGISTRY[nextType];
        const nextLine = [...line];
        nextLine[safeSelected] = {
          ...(nextDef.defaultOptions ?? {}),
          id: current.id,
          type: nextType,
          ...(current.fg !== undefined ? { fg: current.fg } : {}),
          ...(current.bg !== undefined ? { bg: current.bg } : {}),
          ...(current.bold !== undefined ? { bold: current.bold } : {}),
          ...(current.dim !== undefined ? { dim: current.dim } : {}),
        };
        commitLine(nextLine);
        return;
      }

      // Enter: grab selected widget to reorder (or open WidgetPicker if line is empty)
      if (key.return) {
        if (line.length === 0) {
          setIsMoving(false);
          setSubMode('picker');
        } else if (line.length > 1) {
          setIsMoving(true);
        }
        return;
      }

      // Add widget -> open WidgetPicker
      if (input === 'a') {
        setIsMoving(false);
        setSubMode('picker');
        return;
      }

      // Duplicate selected widget directly below with a fresh unique ID
      if (input === 'c' && line.length > 0) {
        const cloned: WidgetConfig = {
          ...structuredClone(line[safeSelected]),
          id: createNextWidgetId(allLines),
        };
        const insertAt = safeSelected + 1;
        const next = [...line];
        next.splice(insertAt, 0, cloned);
        commitLine(next);
        setSelectedIndex(insertAt);
        return;
      }

      // Delete widget
      if (input === 'd' && line.length > 0) {
        const next = line.filter((_, idx) => idx !== safeSelected);
        commitLine(next);
        setSelectedIndex(Math.max(0, Math.min(safeSelected, next.length - 1)));
        return;
      }

      // Cycle merge mode: off -> merge -> merge-no-pad -> off
      if (input === 'm' && line.length > 0) {
        const current = line[safeSelected];
        const curMode = normalizeMergeMode(current.merge);
        const nextMode = MERGE_MODES[(MERGE_MODES.indexOf(curMode) + 1) % MERGE_MODES.length];
        const nextWidget = { ...current };
        if (nextMode === 'off') {
          delete nextWidget.merge;
        } else {
          nextWidget.merge = nextMode;
        }
        const next = [...line];
        next[safeSelected] = nextWidget;
        commitLine(next);
        return;
      }

      // Toggle rawValue
      if (input === 'r' && line.length > 0) {
        const current = line[safeSelected];
        const next = [...line];
        next[safeSelected] = { ...current, rawValue: !current.rawValue };
        commitLine(next);
        return;
      }

      // Toggle excludeFromAutoAlign (ignored for merged-from-prev and separator spacers)
      if (input === 'x' && line.length > 0 && canToggleAutoAlign) {
        const current = line[safeSelected];
        const nextWidget = { ...current };
        if (nextWidget.excludeFromAutoAlign) {
          delete nextWidget.excludeFromAutoAlign;
        } else {
          nextWidget.excludeFromAutoAlign = true;
        }
        const next = [...line];
        next[safeSelected] = nextWidget;
        commitLine(next);
        return;
      }

      // Cycle per-widget numberFormat.style (default -> precise -> compact -> whole -> default)
      if (input === '.' && line.length > 0 && selectedIsNumeric) {
        const current = line[safeSelected];
        const curStyle = current.numberFormat?.style;
        const curIdx = WIDGET_NUMBER_STYLE_CYCLE.indexOf(curStyle);
        const nextStyle =
          WIDGET_NUMBER_STYLE_CYCLE[
            ((curIdx >= 0 ? curIdx : 0) + 1) % WIDGET_NUMBER_STYLE_CYCLE.length
          ];
        const nextWidget = { ...current };
        const nextNumFmt = { ...(current.numberFormat ?? {}) };
        if (nextStyle === undefined) {
          delete nextNumFmt.style;
        } else {
          nextNumFmt.style = nextStyle;
        }
        if (nextNumFmt.style === undefined && nextNumFmt.decimals === undefined) {
          delete nextWidget.numberFormat;
        } else {
          nextWidget.numberFormat = nextNumFmt;
        }
        const next = [...line];
        next[safeSelected] = nextWidget;
        commitLine(next);
        return;
      }

      // Edit widget-specific config modal
      if (input === 'e' && line.length > 0) {
        setIsMoving(false);
        setSubMode('config');
      }
    },
    { isActive: isActive && subMode === 'list' },
  );

  if (subMode === 'picker') {
    return (
      <WidgetPicker
        lineNumber={lineIndex + 1}
        nextWidgetId={createNextWidgetId(allLines)}
        maxVisible={effectiveMaxVisible}
        width={width}
        compact={tokens.compact}
        layout={tokens}
        isActive={isActive}
        onSelect={(newWidget) => {
          const insertAt = line.length === 0 ? 0 : safeSelected + 1;
          const next = [...line];
          next.splice(insertAt, 0, newWidget);
          commitLine(next);
          setSelectedIndex(insertAt);
          setSubMode('list');
        }}
        onCancel={() => setSubMode('list')}
      />
    );
  }

  if (subMode === 'config' && line[safeSelected]) {
    return (
      <WidgetConfigModal
        widget={line[safeSelected]}
        widgetNumber={safeSelected + 1}
        width={width}
        compact={tokens.compact}
        layout={tokens}
        isActive={isActive}
        onChange={(updated) => {
          const next = [...line];
          next[safeSelected] = updated;
          commitLine(next);
        }}
        onSave={(updated) => {
          const next = [...line];
          next[safeSelected] = updated;
          commitLine(next);
          setSubMode('list');
        }}
        onCancel={() => setSubMode('list')}
      />
    );
  }

  // Virtual scroll window for small terminals
  const windowSize = Math.max(4, effectiveMaxVisible);
  const { startIdx, endIdx, aboveCount, belowCount } = computeVirtualWindow(
    line.length,
    safeSelected,
    windowSize,
  );
  const visibleItems = line.slice(startIdx, endIdx);

  // Prefix(2) + #(3) + gap(1) + Widget(22) + gap(2) + Options(optW) + gap(2) + Compat(15)
  const optionsColWidth = Math.max(
    14,
    width - 2 - NUM_COL_WIDTH - 1 - WIDGET_COL_WIDTH - 2 - 2 - COMPAT_COL_WIDTH,
  );

  return (
    <Box flexDirection="column" marginTop={tokens.sectionGap}>
      <Box justifyContent="space-between" marginBottom={tokens.headerMarginBottom}>
        <Text>
          <Text bold color={TUI_COLORS.accent}>
            📝 Edit Lines › Line {lineIndex + 1} of {allLines.length}
          </Text>
          {moving ? (
            <Text bold color={TUI_COLORS.warn}>
              {' '}
              [⇅ MOVING]
            </Text>
          ) : null}
        </Text>
        <Text
          color={scopeBadge.isOverride ? TUI_COLORS.scopeOverride : TUI_COLORS.scopeGlobal}
          bold
        >
          [{scopeBadge.emoji} {scopeBadge.label}]
        </Text>
      </Box>

      <Box flexDirection="column">
        <AlignedRow
          prefix="  "
          columns={[
            { text: '#', width: NUM_COL_WIDTH, gap: 1, color: TUI_COLORS.muted },
            { text: 'Widget', width: WIDGET_COL_WIDTH, gap: 2, color: TUI_COLORS.muted },
            { text: 'Options', width: optionsColWidth, gap: 2, color: TUI_COLORS.muted },
            { text: 'Compat', width: COMPAT_COL_WIDTH, color: TUI_COLORS.muted },
          ]}
        />
        <Text color={TUI_COLORS.border}>{makeDivider(width)}</Text>

        {aboveCount > 0 ? <Text color={TUI_COLORS.muted}> ▲ {aboveCount} more above</Text> : null}

        {visibleItems.length === 0 ? (
          <Text color={TUI_COLORS.warn}>
            {' '}
            Line is empty — press &apos;a&apos; or Enter to add a widget.
          </Text>
        ) : (
          visibleItems.map((widget, offset) => {
            const actualIndex = startIdx + offset;
            const isSelected = actualIndex === safeSelected;
            const isGrabbed = isSelected && moving;
            const def = WIDGET_REGISTRY[widget.type];
            const mergedFromPrev =
              actualIndex > 0 && normalizeMergeMode(line[actualIndex - 1]?.merge) !== 'off';
            const rowColor = isGrabbed
              ? TUI_COLORS.warn
              : isSelected
                ? TUI_COLORS.selected
                : undefined;

            return (
              <AlignedRow
                key={`${widget.id}-${actualIndex}`}
                prefix={isGrabbed ? '⇅ ' : isSelected ? '❯ ' : '  '}
                prefixColor={rowColor}
                prefixBold={isSelected}
                marginTop={offset === 0 ? 0 : tokens.rowGap}
                columns={[
                  {
                    text: String(actualIndex + 1),
                    width: NUM_COL_WIDTH,
                    gap: 1,
                    color: rowColor,
                    bold: isSelected,
                  },
                  {
                    text: formatIconLabel(def?.icon ?? '🧩', widget.type),
                    width: WIDGET_COL_WIDTH,
                    gap: 2,
                    color: rowColor,
                    bold: isSelected,
                  },
                  {
                    text: formatWidgetOptionsSummary(widget, {
                      autoAlignEnabled,
                      mergedFromPrev,
                    }),
                    width: optionsColWidth,
                    gap: 2,
                    color: isSelected ? undefined : TUI_COLORS.muted,
                  },
                  {
                    node: renderCompatSpans(def),
                    contentWidth: COMPAT_COL_WIDTH,
                    width: COMPAT_COL_WIDTH,
                  },
                ]}
              />
            );
          })
        )}

        {belowCount > 0 ? <Text color={TUI_COLORS.muted}> ▼ {belowCount} more below</Text> : null}
      </Box>

      {!tokens.compact ? (
        <Box marginTop={tokens.sectionGap}>
          <Text color={TUI_COLORS.muted} wrap="truncate-end">
            Legend: 🟢 Native payload 🔵 Enriched (Git/transcript/PR/usage/MCP) ⚫ Auto-hidden
          </Text>
        </Box>
      ) : null}

      <KeyHintBar
        hints={
          moving
            ? '⇅ Moving widget · ↑↓/jk Reorder · Enter/Esc Drop'
            : [
                '↑↓/jk Select · Enter Move · ←→ Type · a Add · c Copy · d Del · m Merge · r Raw',
                ...(autoAlignEnabled && canToggleAutoAlign ? ['x Align'] : []),
                ...(selectedIsNumeric ? ['. Num'] : []),
                'e Edit · Esc Back',
              ].join(' · ')
        }
        width={width}
        compact={tokens.compact}
        layout={tokens}
      />
    </Box>
  );
}
