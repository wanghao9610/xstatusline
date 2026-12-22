import React, { useMemo, useState } from 'react';
import { Box, Text } from 'ink';
import {
  normalizeMergeMode,
  type DimMode,
  type StatuslineConfig,
  type WidgetConfig,
} from '../../config/schema.js';
import { parseGradientSpec, sampleGradientStopColor } from '../../render/gradient.js';
import { getTheme, type ThemePalette } from '../../render/themes.js';
import { padRight, truncateAnsi } from '../../render/width.js';
import { WIDGET_REGISTRY } from '../../widgets/registry.js';
import { useSafeInput } from '../hooks/useSafeInput.js';
import {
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
import { AlignedRow, formatIconLabel } from './AlignedRow.js';
import { Ansi256Picker, resolveDisplaySwatchColor } from './Ansi256Picker.js';
import { GradientPickerModal } from './GradientPickerModal.js';
import { GradientText } from './GradientText.js';
import { HexInputModal } from './HexInputModal.js';
import { KeyHintBar } from './KeyHintBar.js';

export interface ColorMenuProps {
  config: StatuslineConfig;
  scope: ConfigScope;
  initialLineIndex?: number;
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
const COLOR_LABEL_WIDTH = 15;

function buildPresetColors(theme: ThemePalette): Array<string | undefined> {
  const candidates: Array<string | undefined> = [
    undefined,
    theme.fg,
    theme.widgets.model,
    theme.widgets.context,
    theme.widgets.tokens,
    theme.widgets.cwd,
    theme.widgets.quota,
    theme.accent,
    theme.secondary,
    theme.info,
    theme.success,
    theme.widgets.gitDirty,
    theme.warn,
    theme.danger,
    theme.muted,
    theme.surface,
    theme.surfaceAlt,
    theme.bg,
    'cyan',
    'green',
    'yellow',
    'magenta',
    'blue',
    'red',
    'white',
  ];
  const seen = new Set<string | undefined>();
  return candidates.filter((c) => {
    if (seen.has(c)) return false;
    seen.add(c);
    return true;
  });
}

export function formatWidgetStyleLabel(bold?: boolean, dim?: DimMode): string {
  const dimLabel = dim === 'parens' ? 'Dim()' : dim === true ? 'Dim' : '';
  if (bold && dimLabel) {
    return `Bold+${dimLabel}`;
  }
  if (bold) {
    return 'Bold';
  }
  return dimLabel || 'Normal';
}

export function cycleDimMode(current: DimMode | undefined): DimMode | undefined {
  if (current === undefined || current === false) {
    return true;
  }
  if (current === true) {
    return 'parens';
  }
  return undefined;
}

export function resolveDefaultWidgetThemeColor(
  widget: WidgetConfig,
  theme: ThemePalette,
  scope: ConfigScope,
): {
  fg: string;
  bg?: string;
} {
  switch (widget.type) {
    case 'harness': {
      const badgeKey = scope === 'global' ? 'claude' : scope;
      const badge = theme.harnessBadges[badgeKey];
      return { fg: badge.fg, bg: badge.bg };
    }
    case 'model':
      return { fg: theme.widgets.model };
    case 'context-bar':
    case 'context-percentage':
    case 'context-usable':
    case 'context-length':
    case 'context-window':
    case 'compaction-count':
      return { fg: theme.widgets.context };
    case 'exceeds-200k':
      return { fg: theme.danger };
    case 'tokens-input':
    case 'tokens-output':
    case 'tokens-cached':
    case 'tokens-total':
    case 'token-speed':
    case 'cache-io':
      return { fg: theme.widgets.tokens };
    case 'turn-timer':
    case 'background-tasks':
    case 'remote-control':
    case 'link':
      return { fg: theme.info };
    case 'cache-rate':
    case 'cache-timer':
    case 'voice-status':
    case 'claude-status':
    case 'git-ci-status':
      return { fg: theme.success };
    case 'cache-misses':
    case 'last-cache-miss':
    case 'pending-input':
      return { fg: theme.warn };
    case 'session-cost':
    case 'project-cost':
    case 'cost-rate':
      return { fg: theme.widgets.cost };
    case 'lines-changed':
      return { fg: theme.widgets.gitAdded };
    case 'rate-limit-5h':
    case 'rate-limit-weekly':
    case 'spend-limit':
    case 'model-quota':
    case 'quota-timer':
    case 'banked-resets':
    case 'ai-credits':
      return { fg: theme.widgets.quota };
    case 'session-clock':
    case 'api-duration':
    case 'turn-count':
    case 'session-name':
    case 'session-id':
    case 'artifacts':
    case 'free-memory':
      return { fg: theme.widgets.session };
    case 'cwd':
    case 'added-dirs':
    case 'git-root-dir':
      return { fg: theme.widgets.cwd };
    case 'git-branch':
    case 'git-sha':
    case 'git-worktree':
    case 'git-remote':
    case 'pr-status':
    case 'git-fork':
    case 'vcs-revision':
      return { fg: theme.widgets.git };
    case 'git-changes':
      return { fg: theme.widgets.gitDirty };
    case 'agent-state':
    case 'active-agent':
    case 'subagents':
      return { fg: theme.widgets.agentState };
    case 'sandbox':
      return { fg: theme.success };
    case 'cycle-mode':
      return { fg: theme.info };
    case 'output-style':
    case 'profile':
      return { fg: theme.secondary };
    case 'thinking':
    case 'effort':
    case 'skills':
      return { fg: theme.accent };
    case 'tool-confirmation':
      return { fg: theme.danger };
    case 'fast-mode':
      return { fg: theme.warn };
    case 'vim-mode':
      return { fg: theme.widgets.vimNormal };
    case 'version': {
      const badgeKey = scope === 'global' ? 'claude' : scope;
      const badge = theme.harnessBadges[badgeKey];
      return { fg: badge.bg };
    }
    case 'account':
    case 'terminal-width':
      return { fg: theme.muted };
    case 'separator':
      return { fg: theme.separator };
    case 'custom-text':
    case 'custom-command':
      return { fg: theme.widgets.custom };
    default:
      return { fg: theme.fg };
  }
}

export function ColorMenu({
  config,
  scope,
  initialLineIndex = 0,
  maxVisible,
  width = 76,
  compact = false,
  layout,
  isActive = true,
  onChangeConfig,
  onBack,
}: ColorMenuProps): React.ReactElement {
  const tokens = resolveLayoutTokens(layout, width, compact);
  const effectiveMaxVisible = maxVisible ?? tokens.listMaxVisible;
  const effectiveConfig = getEffectiveConfigForScope(config, scope);
  const theme = getTheme(effectiveConfig.theme);
  const allLines = getEditableLinesForScope(config, scope);
  const [lineIndex, setLineIndex] = useState(() =>
    Math.max(0, Math.min(initialLineIndex, Math.max(0, allLines.length - 1))),
  );
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [editTarget, setEditTarget] = useState<'fg' | 'bg'>('fg');
  const [modal, setModal] = useState<'none' | 'ansi256' | 'hex' | 'gradient'>('none');

  const safeLineIndex = allLines.length === 0 ? 0 : Math.min(lineIndex, allLines.length - 1);
  const line = allLines[safeLineIndex] ?? [];
  const safeSelected = line.length === 0 ? 0 : Math.min(selectedIndex, line.length - 1);
  const presets = useMemo(() => buildPresetColors(theme), [theme]);
  const scopeBadge = getScopeBadgeInfo(scope);

  const commitLine = (nextLine: WidgetConfig[]) => {
    onChangeConfig(updateSingleLineForScope(config, scope, safeLineIndex, nextLine));
  };

  const applyColorToSelected = (color: string | undefined) => {
    if (line.length === 0) return;
    const next = [...line];
    const current = { ...next[safeSelected] };
    if (editTarget === 'fg') {
      if (color === undefined) delete current.fg;
      else current.fg = color;
    } else if (color === undefined) {
      delete current.bg;
    } else {
      current.bg = color;
    }
    next[safeSelected] = current;
    commitLine(next);
  };

  useSafeInput(
    (input, key) => {
      if (key.escape) {
        onBack();
        return;
      }

      if (input === '[' && allLines.length > 1) {
        setLineIndex((prev) => (prev > 0 ? prev - 1 : allLines.length - 1));
        setSelectedIndex(0);
        return;
      }
      if (input === ']' && allLines.length > 1) {
        setLineIndex((prev) => (prev + 1) % allLines.length);
        setSelectedIndex(0);
        return;
      }

      if (key.upArrow || input === 'k') {
        if (line.length > 0) {
          setSelectedIndex((prev) => (prev > 0 ? prev - 1 : line.length - 1));
        }
        return;
      }
      if (key.downArrow || input === 'j') {
        if (line.length > 0) {
          setSelectedIndex((prev) => (prev + 1) % line.length);
        }
        return;
      }

      // Toggle FG / BG target
      if (input === 'f') {
        setEditTarget((prev) => (prev === 'fg' ? 'bg' : 'fg'));
        return;
      }

      if (line.length === 0) {
        return;
      }

      // Cycle preset color with Left / Right
      if (key.leftArrow || key.rightArrow) {
        const current = line[safeSelected];
        const currentVal = editTarget === 'fg' ? current.fg : current.bg;
        const curIdx = presets.indexOf(currentVal);
        const dir = key.leftArrow ? -1 : 1;
        const baseIdx = curIdx >= 0 ? curIdx : 0;
        const nextVal = presets[(baseIdx + dir + presets.length) % presets.length];
        applyColorToSelected(nextVal);
        return;
      }

      // Toggle bold
      if (input === 'b') {
        const next = [...line];
        const current = { ...next[safeSelected] };
        current.bold = !current.bold;
        next[safeSelected] = current;
        commitLine(next);
        return;
      }

      // Cycle dim mode: off -> true (Dim) -> 'parens' (Dim()) -> off
      if (input === 'd') {
        const next = [...line];
        const current = { ...next[safeSelected] };
        const nextDim = cycleDimMode(current.dim);
        if (nextDim === undefined) {
          delete current.dim;
        } else {
          current.dim = nextDim;
        }
        next[safeSelected] = current;
        commitLine(next);
        return;
      }

      // Open OKLab Gradient picker (Foreground only)
      if (input === 'g' && editTarget === 'fg') {
        setModal('gradient');
        return;
      }

      // Open ANSI 256 grid picker
      if (input === 'a') {
        setModal('ansi256');
        return;
      }

      // Open Hex input modal
      if (input === 'h') {
        setModal('hex');
        return;
      }

      // Clone current theme colors to all widgets in this line (skipping elastic flex spacers
      // and aligning Powerline segment backgrounds by pill index rather than raw widget index).
      if (input === 'c') {
        let pillIdx = 0;
        let inMergedRun = false;
        const cloned = line.map((w) => {
          if (w.type === 'flex-separator') {
            inMergedRun = false;
            return w;
          }
          const defColors = resolveDefaultWidgetThemeColor(w, theme, scope);
          if (w.type === 'separator') {
            inMergedRun = false;
            return {
              ...w,
              fg: w.fg ?? defColors.fg,
            };
          }
          const segmentBg =
            effectiveConfig.powerline.enabled && !w.bg && !defColors.bg
              ? theme.segmentBgs[pillIdx % theme.segmentBgs.length]
              : undefined;
          const isMergedWithNext = normalizeMergeMode(w.merge) !== 'off';
          if (!inMergedRun && !isMergedWithNext) {
            if (segmentBg) pillIdx += 1;
          } else if (!inMergedRun && isMergedWithNext) {
            inMergedRun = true;
          } else if (inMergedRun && !isMergedWithNext) {
            inMergedRun = false;
            if (segmentBg) pillIdx += 1;
          }
          const bg = w.bg ?? defColors.bg ?? segmentBg;
          return {
            ...w,
            fg: w.fg ?? defColors.fg,
            ...(bg ? { bg } : {}),
          };
        });
        commitLine(cloned);
        return;
      }

      // Reset selected widget colors, bold, and dim back to theme defaults
      if (input === 'r') {
        const next = [...line];
        const current = { ...next[safeSelected] };
        delete current.fg;
        delete current.bg;
        delete current.bold;
        delete current.dim;
        next[safeSelected] = current;
        commitLine(next);
      }
    },
    { isActive: isActive && modal === 'none' },
  );

  // Virtual scroll window
  const windowSize = Math.max(4, effectiveMaxVisible);
  const { startIdx, endIdx, aboveCount, belowCount } = computeVirtualWindow(
    line.length,
    safeSelected,
    windowSize,
  );
  const visibleItems = line.slice(startIdx, endIdx);

  const selectedWidget = line[safeSelected];
  const currentModalValue =
    selectedWidget && (editTarget === 'fg' ? selectedWidget.fg : selectedWidget.bg);

  // Swap table body when a picker modal is open so 15-row Ansi256Picker never overflows vertically.
  if (modal === 'ansi256') {
    return (
      <Box flexDirection="column" marginTop={tokens.sectionGap}>
        <Text bold color={TUI_COLORS.accent} wrap="truncate-end">
          🎨 Set {editTarget === 'fg' ? 'Foreground' : 'Background'} ANSI 256 (
          {selectedWidget?.type ?? ''})
        </Text>
        <Ansi256Picker
          initialValue={currentModalValue}
          compact={tokens.compact}
          layout={tokens}
          isActive={isActive}
          onSelect={(color) => {
            applyColorToSelected(color);
            setModal('none');
          }}
          onCancel={() => setModal('none')}
        />
      </Box>
    );
  }

  if (modal === 'hex') {
    return (
      <Box flexDirection="column" marginTop={tokens.sectionGap}>
        <HexInputModal
          title={`🎨 Set ${editTarget === 'fg' ? 'Foreground' : 'Background'} Hex (${selectedWidget?.type ?? ''})`}
          initialValue={currentModalValue?.startsWith('#') ? currentModalValue : ''}
          compact={tokens.compact}
          layout={tokens}
          isActive={isActive}
          onConfirm={(hex) => {
            applyColorToSelected(hex);
            setModal('none');
          }}
          onCancel={() => setModal('none')}
        />
      </Box>
    );
  }

  if (modal === 'gradient') {
    return (
      <Box flexDirection="column" marginTop={tokens.sectionGap}>
        <GradientPickerModal
          title={`🌈 Set Foreground Gradient (${selectedWidget?.type ?? ''})`}
          initialValue={selectedWidget?.fg}
          width={width}
          compact={tokens.compact}
          layout={tokens}
          isActive={isActive}
          onSelect={(spec) => {
            applyColorToSelected(spec);
            setModal('none');
          }}
          onCancel={() => setModal('none')}
        />
      </Box>
    );
  }

  // Adapt column widths on narrow terminals (< 74 cols) while preserving exact widths on >= 74 cols.
  const narrow = width < 74;
  const widgetColWidth = narrow
    ? Math.max(14, Math.min(WIDGET_COL_WIDTH, width - 36))
    : WIDGET_COL_WIDTH;
  const colorLabelWidth = narrow
    ? Math.max(9, Math.min(COLOR_LABEL_WIDTH, Math.floor((width - widgetColWidth - 18) / 2)))
    : COLOR_LABEL_WIDTH;
  const colorColWidth = 2 + colorLabelWidth;

  return (
    <Box flexDirection="column" marginTop={tokens.sectionGap}>
      <Box justifyContent="space-between" marginBottom={tokens.headerMarginBottom}>
        <Text bold color={TUI_COLORS.accent}>
          🎨 Edit Colors › Line {safeLineIndex + 1} of {Math.max(1, allLines.length)}
        </Text>
        <Box gap={2}>
          <Text>
            Mode:{' '}
            <Text
              color={editTarget === 'fg' ? TUI_COLORS.selected : TUI_COLORS.muted}
              bold={editTarget === 'fg'}
            >
              {editTarget === 'fg' ? '[Foreground]' : 'Foreground'}
            </Text>
            {' / '}
            <Text
              color={editTarget === 'bg' ? TUI_COLORS.selected : TUI_COLORS.muted}
              bold={editTarget === 'bg'}
            >
              {editTarget === 'bg' ? '[Background]' : 'Background'}
            </Text>
          </Text>
          <Text
            color={scopeBadge.isOverride ? TUI_COLORS.scopeOverride : TUI_COLORS.scopeGlobal}
            bold
          >
            [{scopeBadge.emoji} {scopeBadge.label}]
          </Text>
        </Box>
      </Box>

      <Box flexDirection="column">
        <AlignedRow
          prefix="  "
          columns={[
            { text: '#', width: NUM_COL_WIDTH, gap: 1, color: TUI_COLORS.muted },
            { text: 'Widget', width: widgetColWidth, gap: 2, color: TUI_COLORS.muted },
            { text: 'FG', width: colorColWidth, gap: 2, color: TUI_COLORS.muted },
            { text: 'BG', width: colorColWidth, gap: 2, color: TUI_COLORS.muted },
            { text: 'Style', color: TUI_COLORS.muted },
          ]}
        />
        <Text color={TUI_COLORS.border}>{makeDivider(width)}</Text>

        {aboveCount > 0 ? <Text color={TUI_COLORS.muted}> ▲ {aboveCount} more above</Text> : null}

        {visibleItems.length === 0 ? (
          <Text color={TUI_COLORS.warn}> No widgets on this line.</Text>
        ) : (
          visibleItems.map((widget, offset) => {
            const actualIndex = startIdx + offset;
            const isSelected = actualIndex === safeSelected;
            const def = WIDGET_REGISTRY[widget.type];

            const fgGradientStops = widget.fg ? parseGradientSpec(widget.fg) : null;
            const fgSwatch = fgGradientStops
              ? (sampleGradientStopColor(widget.fg!, 0) ?? fgGradientStops[0])
              : resolveDisplaySwatchColor(widget.fg, theme);
            const bgSwatch = resolveDisplaySwatchColor(widget.bg, theme);
            const fgText = padRight(
              truncateAnsi(widget.fg ?? '(theme)', colorLabelWidth),
              colorLabelWidth,
            );
            const bgText = padRight(
              truncateAnsi(widget.bg ?? '(theme)', colorLabelWidth),
              colorLabelWidth,
            );
            const styleLabel = formatWidgetStyleLabel(widget.bold, widget.dim);
            const styleColor = widget.bold
              ? TUI_COLORS.accent
              : widget.dim
                ? TUI_COLORS.brand
                : TUI_COLORS.muted;

            return (
              <AlignedRow
                key={`${widget.id}-${actualIndex}`}
                prefix={isSelected ? '❯ ' : '  '}
                prefixColor={isSelected ? TUI_COLORS.selected : undefined}
                prefixBold={isSelected}
                marginTop={offset === 0 ? 0 : tokens.rowGap}
                columns={[
                  {
                    text: String(actualIndex + 1),
                    width: NUM_COL_WIDTH,
                    gap: 1,
                    color: isSelected ? TUI_COLORS.selected : undefined,
                    bold: isSelected,
                  },
                  {
                    text: formatIconLabel(def?.icon ?? '🧩', widget.type),
                    width: widgetColWidth,
                    gap: 2,
                    color: isSelected ? TUI_COLORS.selected : undefined,
                    bold: isSelected,
                  },
                  {
                    node: (
                      <>
                        <Text color={fgSwatch ?? TUI_COLORS.muted}>{fgSwatch ? '■ ' : '· '}</Text>
                        {fgGradientStops ? (
                          <GradientText
                            text={fgText}
                            palette={fgGradientStops}
                            bold={isSelected && editTarget === 'fg'}
                          />
                        ) : (
                          <Text
                            color={
                              isSelected && editTarget === 'fg' ? TUI_COLORS.selected : undefined
                            }
                            bold={isSelected && editTarget === 'fg'}
                          >
                            {fgText}
                          </Text>
                        )}
                      </>
                    ),
                    contentWidth: colorColWidth,
                    width: colorColWidth,
                    gap: 2,
                  },
                  {
                    node: (
                      <>
                        <Text color={bgSwatch ?? TUI_COLORS.muted}>{bgSwatch ? '■ ' : '· '}</Text>
                        <Text
                          color={
                            isSelected && editTarget === 'bg' ? TUI_COLORS.selected : undefined
                          }
                          bold={isSelected && editTarget === 'bg'}
                        >
                          {bgText}
                        </Text>
                      </>
                    ),
                    contentWidth: colorColWidth,
                    width: colorColWidth,
                    gap: 2,
                  },
                  {
                    text: styleLabel,
                    color: styleColor,
                    bold: widget.bold,
                  },
                ]}
              />
            );
          })
        )}

        {belowCount > 0 ? <Text color={TUI_COLORS.muted}> ▼ {belowCount} more below</Text> : null}
      </Box>

      <KeyHintBar
        hints={
          editTarget === 'fg'
            ? '↑↓/jk Widget · ←→ Color · f FG/BG · b Bold · d Dim · g Grad · a 256 · h Hex · c Clone · r Reset · [] Line · Esc Back'
            : '↑↓/jk Widget · ←→ Color · f FG/BG · b Bold · d Dim · a 256 · h Hex · c Clone · r Reset · [] Line · Esc Back'
        }
        width={width}
        compact={tokens.compact}
        layout={tokens}
      />
    </Box>
  );
}
