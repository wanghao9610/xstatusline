import React, { useEffect, useMemo, useState } from 'react';
import { Box, Text } from 'ink';
import type { StatuslineConfig } from '../../config/schema.js';
import type { HarnessInstallStatus } from '../../core/types.js';
import { THEMES } from '../../render/themes.js';
import { useSafeInput } from '../hooks/useSafeInput.js';
import {
  getEditableLinesForScope,
  getEffectiveConfigForScope,
  getScopeBadgeInfo,
  listActiveOverrideHarnesses,
  type ConfigScope,
} from '../state/scope-helpers.js';
import {
  TUI_COLORS,
  estimatePreviewCardRows,
  resolveHeroRows,
  resolveLayoutTokens,
  type LayoutTokens,
} from '../style/layout.js';
import { AlignedRow, computeColumnWidth, formatIconLabel } from './AlignedRow.js';
import { GradientText } from './GradientText.js';
import { KeyHintBar } from './KeyHintBar.js';

export type MainMenuActionId =
  | 'edit-lines'
  | 'edit-colors'
  | 'powerline'
  | 'terminal'
  | 'global-overrides'
  | 'harness-overrides'
  | 'install'
  | 'transfer'
  | 'reset-scope'
  | 'return-global'
  | 'save-exit'
  | 'exit-discard'
  | 'exit';

export interface MainMenuProps {
  config: StatuslineConfig;
  activeScope: ConfigScope;
  isDirty: boolean;
  harnessStatuses?: HarnessInstallStatus[];
  updateNotice?: { latestVersion: string; currentVersion: string } | null;
  width?: number;
  compact?: boolean;
  layout?: LayoutTokens;
  heroRows?: 1 | 3;
  isActive?: boolean;
  onSelect: (action: MainMenuActionId) => void;
  onOpenUpdate?: () => void;
  onReturnGlobal?: () => void;
}

interface MenuItem {
  id: MainMenuActionId;
  label: string;
  summary: string;
  group: number;
}

export function MainMenu({
  config,
  activeScope,
  isDirty,
  harnessStatuses,
  updateNotice = null,
  width = 76,
  compact = false,
  layout,
  heroRows,
  isActive = true,
  onSelect,
  onOpenUpdate,
  onReturnGlobal,
}: MainMenuProps): React.ReactElement {
  const [selectedIndex, setSelectedIndex] = useState(0);
  const tokens = resolveLayoutTokens(layout, width, compact);
  const scopeBadge = getScopeBadgeInfo(activeScope);

  const items = useMemo<MenuItem[]>(() => {
    const effective = getEffectiveConfigForScope(config, activeScope);
    const lines = getEditableLinesForScope(config, activeScope);
    const totalWidgets = lines.reduce((sum, line) => sum + line.length, 0);
    const customColors = lines.reduce(
      (sum, line) => sum + line.filter((w) => Boolean(w.fg || w.bg)).length,
      0,
    );
    const themeName = THEMES[effective.theme]?.name ?? effective.theme;
    const plSummary = `Powerline ${effective.powerline.enabled ? 'ON' : 'OFF'} · ${effective.powerline.style} · ${effective.iconStyle}`;
    const termSummary = `${effective.colorLevel} · flex: ${effective.flexMode}`;
    const globalSummary = `Bold ${effective.globalBold ? 'ON' : 'OFF'} · sep: ${JSON.stringify(effective.defaultSeparator)} · icon: ${effective.iconStyle}`;

    const exitItems: MenuItem[] = isDirty
      ? [
          {
            id: 'save-exit',
            label: formatIconLabel('💾', 'Save & Exit'),
            summary: 'Write changes to settings.json',
            group: 2,
          },
          {
            id: 'exit-discard',
            label: formatIconLabel('🚪', 'Exit without saving'),
            summary: 'Discard unsaved changes',
            group: 2,
          },
        ]
      : [
          {
            id: 'exit',
            label: formatIconLabel('🚪', 'Exit'),
            summary: 'Close xstatusline',
            group: 2,
          },
        ];

    if (activeScope !== 'global') {
      return [
        {
          id: 'edit-lines',
          label: formatIconLabel('📝', 'Edit Lines (Override)'),
          summary: `${lines.length} lines · ${totalWidgets} widgets`,
          group: 0,
        },
        {
          id: 'edit-colors',
          label: formatIconLabel('🎨', 'Edit Colors (Override)'),
          summary: `${themeName} · ${customColors} custom`,
          group: 0,
        },
        {
          id: 'powerline',
          label: formatIconLabel('⚡', 'Powerline & Themes'),
          summary: plSummary,
          group: 0,
        },
        {
          id: 'terminal',
          label: formatIconLabel('💻', 'Terminal Options'),
          summary: termSummary,
          group: 0,
        },
        {
          id: 'global-overrides',
          label: formatIconLabel('🔧', 'Scope Overrides'),
          summary: globalSummary,
          group: 0,
        },
        {
          id: 'reset-scope',
          label: formatIconLabel('🔄', `Reset All ${scopeBadge.shortName} Overrides`),
          summary: 'Revert all fields to inherit Global',
          group: 1,
        },
        {
          id: 'return-global',
          label: formatIconLabel('🌐', 'Return to Global Scope'),
          summary: 'Switch back to shared Global settings',
          group: 1,
        },
        ...exitItems,
      ];
    }

    const activeOverrides = listActiveOverrideHarnesses(config);
    const overrideSummary =
      activeOverrides.length > 0 ? `Active: ${activeOverrides.join(', ')}` : 'None active';

    let installSummary = 'Manage Claude, AGY, Grok, Codex & Pi';
    if (harnessStatuses && harnessStatuses.length > 0) {
      const detected = harnessStatuses.filter((h) => h.detected).length;
      const installed = harnessStatuses.filter((h) => h.state === 'installed').length;
      installSummary = `Detected ${detected}/${harnessStatuses.length} · Installed ${installed}/${harnessStatuses.length}`;
    }

    return [
      {
        id: 'edit-lines',
        label: formatIconLabel('📝', 'Edit Lines'),
        summary: `${lines.length} lines · ${totalWidgets} widgets`,
        group: 0,
      },
      {
        id: 'edit-colors',
        label: formatIconLabel('🎨', 'Edit Colors'),
        summary: `${themeName} · ${customColors} custom`,
        group: 0,
      },
      {
        id: 'powerline',
        label: formatIconLabel('⚡', 'Powerline & Themes'),
        summary: plSummary,
        group: 0,
      },
      {
        id: 'terminal',
        label: formatIconLabel('💻', 'Terminal Options'),
        summary: termSummary,
        group: 0,
      },
      {
        id: 'global-overrides',
        label: formatIconLabel('🔧', 'Global Overrides'),
        summary: globalSummary,
        group: 0,
      },
      {
        id: 'harness-overrides',
        label: formatIconLabel('🔀', 'Harness Overrides'),
        summary: overrideSummary,
        group: 1,
      },
      {
        id: 'install',
        label: formatIconLabel('🔌', 'Install & Manage Harnesses'),
        summary: installSummary,
        group: 1,
      },
      {
        id: 'transfer',
        label: formatIconLabel('📦', 'Export / Import Config'),
        summary: 'JSON file, share code & clipboard',
        group: 1,
      },
      ...exitItems,
    ];
  }, [activeScope, config, harnessStatuses, isDirty, scopeBadge.shortName]);

  // Clamp selectedIndex safely whenever menu length changes (e.g. dirty <-> clean after Ctrl+S)
  useEffect(() => {
    setSelectedIndex((prev) => Math.min(prev, Math.max(0, items.length - 1)));
  }, [items.length]);

  const safeSelected = Math.min(selectedIndex, Math.max(0, items.length - 1));
  const labelColWidth = computeColumnWidth(
    items.map((item) => item.label),
    30,
    0,
  );
  const summaryMaxWidth = Math.max(16, width - 2 - labelColWidth - 3);

  // Adaptive rowGap & groupGap so the 10-item dirty MainMenu fits cleanly under StatusLinePreview
  // across 24, 30, 32, 36, and 40 row terminals without clipping.
  const effectiveHeroRows = heroRows ?? resolveHeroRows('auto', width, tokens.terminalRows);
  const previewCardRows = estimatePreviewCardRows(tokens, 2, false, effectiveHeroRows);
  const chromeRows =
    2 * tokens.pagePaddingY +
    previewCardRows +
    tokens.sectionGap +
    (1 + tokens.headerMarginBottom) +
    (2 + tokens.sectionGap);
  let groupBoundaries = 0;
  for (let i = 1; i < items.length; i += 1) {
    if (items[i].group !== items[i - 1].group) {
      groupBoundaries += 1;
    }
  }
  const intraGroupGaps = Math.max(0, items.length - 1 - groupBoundaries);
  const fitsWith = (rGap: number, gGap: number): boolean =>
    chromeRows + items.length + intraGroupGaps * rGap + groupBoundaries * gGap <=
    tokens.terminalRows;

  let effectiveRowGap = tokens.rowGap;
  let effectiveGroupGap = tokens.groupGap;
  if (!fitsWith(effectiveRowGap, effectiveGroupGap)) {
    if (effectiveGroupGap > effectiveRowGap && fitsWith(effectiveRowGap, effectiveRowGap)) {
      effectiveGroupGap = effectiveRowGap;
    } else if (effectiveRowGap > 0 && fitsWith(0, Math.min(effectiveGroupGap, 1))) {
      effectiveRowGap = 0;
      effectiveGroupGap = Math.min(effectiveGroupGap, 1);
    } else {
      effectiveRowGap = 0;
      effectiveGroupGap = 0;
    }
  }

  useSafeInput(
    (input, key) => {
      if (key.escape && activeScope !== 'global' && onReturnGlobal) {
        onReturnGlobal();
        return;
      }
      if (key.upArrow || input === 'k') {
        setSelectedIndex((prev) => {
          const clamped = Math.min(prev, Math.max(0, items.length - 1));
          return clamped > 0 ? clamped - 1 : items.length - 1;
        });
        return;
      }
      if (key.downArrow || input === 'j') {
        setSelectedIndex((prev) => {
          const clamped = Math.min(prev, Math.max(0, items.length - 1));
          return (clamped + 1) % items.length;
        });
        return;
      }
      if (input === 'u' && onOpenUpdate) {
        onOpenUpdate();
        return;
      }
      if (key.return) {
        const chosen = items[safeSelected];
        if (chosen) {
          onSelect(chosen.id);
        }
      }
    },
    { isActive },
  );

  return (
    <Box flexDirection="column" marginTop={tokens.sectionGap}>
      <Box justifyContent="space-between" marginBottom={tokens.headerMarginBottom}>
        <Text bold color={scopeBadge.isOverride ? TUI_COLORS.scopeOverride : TUI_COLORS.accent}>
          {scopeBadge.isOverride ? (
            <>
              <Text color={scopeBadge.accentColor}>{scopeBadge.emoji}</Text> {scopeBadge.label} Menu
            </>
          ) : (
            <>
              <Text color={TUI_COLORS.brandSparkle} bold>
                ◈
              </Text>{' '}
              <GradientText text="Main Menu" palette="auroraAccent" bold />
            </>
          )}
        </Text>
        {scopeBadge.isOverride ? (
          <Text color={TUI_COLORS.muted}>Esc to return to Global</Text>
        ) : updateNotice ? (
          <Text bold color={TUI_COLORS.success}>
            ↑ v{updateNotice.latestVersion} available (u)
          </Text>
        ) : null}
      </Box>

      <Box flexDirection="column">
        {items.map((item, idx) => {
          const isSelected = idx === safeSelected;
          const prevGroup = idx > 0 ? items[idx - 1].group : item.group;
          const isGroupStart = idx > 0 && item.group !== prevGroup;
          const rowMarginTop = idx === 0 ? 0 : isGroupStart ? effectiveGroupGap : effectiveRowGap;

          return (
            <AlignedRow
              key={item.id}
              prefix={isSelected ? '❯ ' : '  '}
              prefixColor={isSelected ? TUI_COLORS.selected : undefined}
              prefixBold={isSelected}
              marginTop={rowMarginTop}
              columnGap={3}
              columns={[
                {
                  text: item.label,
                  width: labelColWidth,
                  color: isSelected ? TUI_COLORS.selected : undefined,
                  bold: isSelected,
                },
                {
                  text: item.summary,
                  maxWidth: summaryMaxWidth,
                  color: isSelected ? undefined : TUI_COLORS.muted,
                },
              ]}
            />
          );
        })}
      </Box>

      <KeyHintBar
        hints={
          onOpenUpdate
            ? '↑↓/jk Navigate · Enter Select · u Update · Tab/1-5 Preview · v All · w Width · ^S Save'
            : '↑↓/jk Navigate · Enter Select · Tab/1-5 Preview · v Compare All · w Width · ^S Save'
        }
        width={width}
        compact={tokens.compact}
        layout={tokens}
      />
    </Box>
  );
}
