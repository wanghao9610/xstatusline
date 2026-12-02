import React, { useEffect, useState } from 'react';
import { Box, Text } from 'ink';
import {
  MERGE_MODES,
  WIDGET_TYPES,
  normalizeMergeMode,
  type StatuslineConfig,
  type WidgetConfig,
} from '../../config/schema.js';
import { WIDGET_REGISTRY } from '../../widgets/registry.js';
import { useSafeInput } from '../hooks/useSafeInput.js';
import {
  createNextWidgetId,
  getEditableLinesForScope,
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
import { WidgetConfigModal } from './WidgetConfigModal.js';
import { WidgetPicker } from './WidgetPicker.js';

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
const COMPAT_COL_WIDTH = 15; // "[CC AGY GK CDX]"

function formatWidgetOptionsSummary(widget: WidgetConfig): string {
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
  }
  if (widget.type === 'context-percentage') {
    parts.push(widget.mode ?? 'used');
  }
  if (widget.type === 'context-usable') {
    parts.push(`thr:${widget.threshold ?? 80}`);
  }
  if (widget.type === 'context-length') {
    if (widget.showMax === false) parts.push('no-max');
    if (widget.showIcon === true) parts.push('icon');
  }
  if (widget.type === 'cwd') {
    parts.push(widget.format ?? 'fish');
    if (widget.clickable) parts.push(widget.clickable === true ? 'file' : String(widget.clickable));
  }
  if (widget.type === 'rate-limit-5h' || widget.type === 'rate-limit-weekly') {
    if (widget.mode === 'remaining') parts.push('remaining');
    parts.push(`reset:${widget.showReset === false ? 'off' : 'on'}`);
    if (widget.showPace) parts.push('pace');
    if (widget.showForecast) parts.push('forecast');
    if (widget.showBar) parts.push('bar');
  }
  if (widget.type === 'token-speed') {
    parts.push(widget.mode ?? 'output');
    if (widget.style === 'compact') parts.push('compact');
  }
  if (widget.type === 'cache-rate') {
    parts.push(widget.scope ?? 'session');
    if (widget.showTtl === false) parts.push('ttl:off');
    if (widget.showMisses) parts.push('misses');
  }
  if (widget.type === 'session-cost') {
    if (widget.precision !== undefined && widget.precision !== 2)
      parts.push(`p:${widget.precision}`);
    if (widget.showSubagent) parts.push('sub');
  }
  if (widget.type === 'cost-rate') {
    if (widget.precision !== undefined && widget.precision !== 2)
      parts.push(`p:${widget.precision}`);
  }
  if (widget.type === 'git-changes') {
    if (widget.showDiffStat === false) parts.push('diff:off');
    if (widget.showAheadBehind === false) parts.push('ab:off');
    if (widget.showCounts) parts.push('counts');
  }
  if (widget.type === 'git-remote') {
    parts.push(widget.format ?? 'owner/repo');
    if (widget.clickable === false) parts.push('no-link');
  }
  if (widget.type === 'pr-status') {
    if (widget.showDraft === false) parts.push('draft:off');
    if (widget.showReview === false) parts.push('review:off');
  }
  if (widget.type === 'sandbox') {
    if (widget.style) parts.push(widget.style);
    if (widget.hideWhenOff) parts.push('hide-off');
  }
  if (widget.type === 'cycle-mode' && widget.style) {
    parts.push(widget.style);
  }
  if (widget.type === 'thinking' && widget.mode) {
    parts.push(widget.mode);
  }
  if (widget.type === 'output-style' && widget.hideDefault === false) {
    parts.push('show-default');
  }
  if (widget.type === 'subagents' && widget.showRoles) {
    parts.push('roles');
  }
  if (widget.type === 'session-name' && widget.maxLength) {
    parts.push(`max:${widget.maxLength}`);
  }
  if (widget.type === 'account') {
    if (widget.showPlan === false) parts.push('plan:off');
    if (widget.showEmail) parts.push('email');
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
  }
  if (widget.hideWhenZero === true) {
    parts.push('hide0');
  }
  if (widget.rawValue) {
    parts.push('raw');
  }
  const mergeMode = normalizeMergeMode(widget.merge);
  if (mergeMode !== 'off') parts.push(mergeMode);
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
  const line = allLines[lineIndex] ?? [];
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [subMode, setSubMode] = useState<'list' | 'picker' | 'config'>('list');
  const [isMoving, setIsMoving] = useState(false);

  const tokens = resolveLayoutTokens(layout, width, compact);
  const effectiveMaxVisible = maxVisible ?? tokens.listMaxVisible;
  const safeSelected = line.length === 0 ? 0 : Math.min(selectedIndex, line.length - 1);
  const moving = isMoving && subMode === 'list' && line.length > 1;
  const scopeBadge = getScopeBadgeInfo(scope);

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
                    text: formatWidgetOptionsSummary(widget),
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
            : '↑↓/jk Select · Enter Move · ←→ Type · a Add · c Copy · d Del · m Merge · r Raw · e Edit · Esc Back'
        }
        width={width}
        compact={tokens.compact}
        layout={tokens}
      />
    </Box>
  );
}
