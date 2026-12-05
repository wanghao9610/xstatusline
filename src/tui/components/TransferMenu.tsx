import fs from 'node:fs';
import path from 'node:path';
import React, { useMemo, useState } from 'react';
import { Box, Text } from 'ink';
import { createSystemClipboard, type ClipboardProvider } from '../../commands/clipboard.js';
import { expandHome } from '../../config/defaults.js';
import type { LineConfig, StatuslineConfig } from '../../config/schema.js';
import {
  exportConfig,
  extractCustomCommands,
  findCustomCommands,
  importConfigFromFile,
  mergeImportedConfig,
  parseImportPayload,
  stripCustomCommands,
  type CustomCommandEntry,
  type DetectedImportFormat,
  type ParsedImportResult,
  type UnifiedImportResult,
} from '../../config/transfer.js';
import { HARNESS_IDS } from '../../core/types.js';
import { createBackupFile, writeFileAtomic } from '../../installers/json-editor.js';
import { useAcquireInputLock, useSafeInput } from '../hooks/useSafeInput.js';
import type { ToastMessage } from '../state/store.js';
import {
  TUI_COLORS,
  estimatePreviewCardRows,
  resolveLayoutTokens,
  type LayoutTokens,
} from '../style/layout.js';
import { AlignedRow, computeColumnWidth, formatIconLabel } from './AlignedRow.js';
import { ConfirmModal } from './ConfirmModal.js';
import { ImportSecurityModal } from './ImportSecurityModal.js';
import { KeyHintBar } from './KeyHintBar.js';
import { TextInputModal } from './TextInputModal.js';

export type TransferImportMode = 'replace' | 'merge';

export interface TransferImportMeta {
  detectedFormat: DetectedImportFormat;
  importMode: TransferImportMode;
  updatedKeys?: string[];
  strippedCommandsCount: number;
  keptCommandsCount: number;
  warnings: string[];
}

export interface TransferMenuProps {
  config: StatuslineConfig;
  isDirty: boolean;
  homeDir?: string;
  width?: number;
  compact?: boolean;
  layout?: LayoutTokens;
  isActive?: boolean;
  clipboard?: ClipboardProvider;
  onImportConfig: (config: StatuslineConfig, meta?: TransferImportMeta) => void;
  onNotify: (toast: ToastMessage) => void;
  onBack: () => void;
}

type TransferActionId =
  | 'export-file'
  | 'copy-code'
  | 'copy-json'
  | 'toggle-strip'
  | 'import-file'
  | 'import-clipboard'
  | 'import-paste'
  | 'toggle-import-mode';

interface TransferMenuItem {
  id: TransferActionId;
  label: string;
  summary: string;
  group: 0 | 1;
}

type TransferModalState =
  | { kind: 'none' }
  | { kind: 'export-file-input'; initialPath: string; error: string | null }
  | {
      kind: 'export-overwrite-confirm';
      targetPath: string;
      content: string;
      strippedCount: number;
    }
  | { kind: 'share-code-viewer'; code: string; strippedCount: number; reason?: string }
  | { kind: 'import-file-input'; error: string | null }
  | { kind: 'import-paste-input'; error: string | null }
  | {
      kind: 'security-review';
      result: UnifiedImportResult;
      applyMode: TransferImportMode;
      updatedKeys?: string[];
    };

const DEFAULT_EXPORT_PATH = './xstatusline-config.json';

function stripTargetedCustomCommands(
  config: StatuslineConfig,
  entries: CustomCommandEntry[],
): StatuslineConfig {
  if (entries.length === 0) {
    return structuredClone(config);
  }
  const targeted = new Set<string>(
    entries.map((entry) => `${entry.scope}:${entry.lineIndex}:${entry.widgetIndex}`),
  );
  const cloned = structuredClone(config);

  const filterScopedLines = (scope: string, lines: LineConfig[]): LineConfig[] => {
    const nextLines: LineConfig[] = [];
    for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
      const line = lines[lineIndex]!;
      const wasEmpty = line.length === 0;
      const filtered = line.filter(
        (_widget, widgetIndex) => !targeted.has(`${scope}:${lineIndex}:${widgetIndex}`),
      );
      if (!wasEmpty && filtered.length === 0) {
        continue;
      }
      nextLines.push(filtered);
    }
    return nextLines;
  };

  cloned.lines = filterScopedLines('global', cloned.lines);
  for (const harnessId of HARNESS_IDS) {
    const override = cloned.overrides?.[harnessId];
    if (override?.lines) {
      override.lines = filterScopedLines(harnessId, override.lines);
    }
  }
  return cloned;
}

function resolveUserPath(rawPath: string, homeDir?: string): string {
  const trimmed = rawPath.trim();
  if (homeDir && (trimmed === '~' || trimmed.startsWith('~/') || trimmed.startsWith('~\\'))) {
    return path.resolve(homeDir, trimmed.slice(2));
  }
  return path.resolve(expandHome(trimmed));
}

function formatDetectedSource(format: DetectedImportFormat): string {
  switch (format) {
    case 'xstatusline-json':
      return 'xstatusline JSON';
    case 'xstatusline-code':
      return 'share code';
    case 'ccstatusline':
      return 'ccstatusline';
  }
}

function wrapChunkedText(text: string, lineWidth: number): string[] {
  const safeWidth = Math.max(16, lineWidth);
  const chunks: string[] = [];
  for (let i = 0; i < text.length; i += safeWidth) {
    chunks.push(text.slice(i, i + safeWidth));
  }
  return chunks.length > 0 ? chunks : [''];
}

interface ShareCodeViewerProps {
  code: string;
  strippedCount: number;
  reason?: string;
  width: number;
  tokens: LayoutTokens;
  isActive: boolean;
  onClose: () => void;
}

function ShareCodeViewer({
  code,
  strippedCount,
  reason,
  width,
  tokens,
  isActive,
  onClose,
}: ShareCodeViewerProps): React.ReactElement {
  useAcquireInputLock(isActive);

  useSafeInput(
    (_input, key) => {
      if (key.escape || key.return) {
        onClose();
      }
    },
    { isActive, allowWhenLocked: true },
  );

  const innerWidth = Math.max(20, width - 2 - tokens.cardPaddingX * 2);
  const codeLines = wrapChunkedText(code, innerWidth);
  const rowGap = tokens.compact ? 0 : 1;

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={TUI_COLORS.borderWarn}
      paddingX={tokens.cardPaddingX}
      paddingY={tokens.compact ? 0 : 1}
      marginTop={tokens.sectionGap}
    >
      <Text bold color={TUI_COLORS.warn} wrap="truncate-end">
        📋 Share Code (Clipboard Unavailable — Copy Manually)
      </Text>
      <Box marginTop={rowGap}>
        <Text color={TUI_COLORS.muted} wrap="truncate-end">
          {code.length} chars
          {strippedCount > 0
            ? ` · ${strippedCount} custom cmd${strippedCount === 1 ? '' : 's'} stripped`
            : ''}
          {reason && !tokens.compact ? ` · ${reason}` : ''}
        </Text>
      </Box>
      <Box flexDirection="column" marginTop={rowGap}>
        {codeLines.map((line, idx) => (
          <Text key={idx} color={TUI_COLORS.selected}>
            {line}
          </Text>
        ))}
      </Box>
      <Box marginTop={rowGap}>
        <Text color={TUI_COLORS.muted} wrap="truncate-end">
          [Enter / Esc] Close
        </Text>
      </Box>
    </Box>
  );
}

export function TransferMenu({
  config,
  isDirty,
  homeDir,
  width = 76,
  compact = false,
  layout,
  isActive = true,
  clipboard,
  onImportConfig,
  onNotify,
  onBack,
}: TransferMenuProps): React.ReactElement {
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [stripCommands, setStripCommands] = useState(false);
  const [importMode, setImportMode] = useState<TransferImportMode>('replace');
  const [modal, setModal] = useState<TransferModalState>({ kind: 'none' });

  const tokens = resolveLayoutTokens(layout, width, compact);
  const clipboardProvider = useMemo(() => clipboard ?? createSystemClipboard(), [clipboard]);
  const draftCustomCommands = useMemo(() => findCustomCommands(config), [config]);

  const items = useMemo<TransferMenuItem[]>(() => {
    const cmdCount = draftCustomCommands.length;
    const cmdSuffix = `${cmdCount} custom cmd${cmdCount === 1 ? '' : 's'} in draft`;
    return [
      {
        id: 'export-file',
        label: formatIconLabel('📤', 'Export to JSON File'),
        summary: 'Save live draft to a portable JSON file',
        group: 0,
      },
      {
        id: 'copy-code',
        label: formatIconLabel('📋', 'Copy Share Code (xsl1:…)'),
        summary: 'Copy compact shareable code to clipboard',
        group: 0,
      },
      {
        id: 'copy-json',
        label: formatIconLabel('📋', 'Copy JSON to Clipboard'),
        summary: 'Copy formatted settings JSON to clipboard',
        group: 0,
      },
      {
        id: 'toggle-strip',
        label: formatIconLabel('🔒', 'Strip Custom Commands'),
        summary: `${stripCommands ? '[ON]' : '[OFF]'} · ${cmdSuffix}`,
        group: 0,
      },
      {
        id: 'import-file',
        label: formatIconLabel('📥', 'Import from File'),
        summary: 'Load JSON, xsl1: code, or ccstatusline file',
        group: 1,
      },
      {
        id: 'import-clipboard',
        label: formatIconLabel('📋', 'Import from Clipboard'),
        summary: 'Auto-detect clipboard JSON or share code',
        group: 1,
      },
      {
        id: 'import-paste',
        label: formatIconLabel('🔑', 'Paste Share Code / JSON'),
        summary: 'Paste xsl1:… code or raw JSON directly',
        group: 1,
      },
      {
        id: 'toggle-import-mode',
        label: formatIconLabel('🔀', 'Import Mode'),
        summary:
          importMode === 'merge'
            ? '[Merge] · Preserves untouched settings'
            : '[Replace All] · Overwrites all settings',
        group: 1,
      },
    ];
  }, [draftCustomCommands.length, importMode, stripCommands]);

  const safeSelected = Math.min(selectedIndex, Math.max(0, items.length - 1));

  const applyImportedResult = (
    result: UnifiedImportResult,
    action: 'direct' | 'stripped' | 'trusted',
    applyMode: TransferImportMode,
    updatedKeys?: string[],
  ) => {
    setModal({ kind: 'none' });
    const keysSummary =
      applyMode === 'merge'
        ? updatedKeys && updatedKeys.length > 0
          ? `updated: ${updatedKeys.join(', ')}`
          : 'no fields changed'
        : undefined;

    if (action === 'stripped') {
      const strippedResult = applyMode === 'merge' ? null : stripCustomCommands(result.config);
      const strippedConfig = strippedResult
        ? strippedResult.config
        : stripTargetedCustomCommands(result.config, result.customCommands);
      const strippedCount = strippedResult
        ? strippedResult.removed.length
        : result.customCommands.length;
      onImportConfig(strippedConfig, {
        detectedFormat: result.detectedFormat,
        importMode: applyMode,
        updatedKeys,
        strippedCommandsCount: strippedCount,
        keptCommandsCount: 0,
        warnings: result.warnings,
      });
      const verb = applyMode === 'merge' ? 'Merged' : 'Imported';
      const detail =
        applyMode === 'merge'
          ? `${keysSummary} · stripped ${strippedCount} new custom cmd${strippedCount === 1 ? '' : 's'}`
          : `${strippedConfig.lines.length} lines · stripped ${strippedCount} custom cmd${strippedCount === 1 ? '' : 's'}`;
      onNotify({
        kind: 'success',
        text: `${verb} ${formatDetectedSource(result.detectedFormat)} (${detail}) — Press Ctrl+S to save`,
      });
      return;
    }

    onImportConfig(result.config, {
      detectedFormat: result.detectedFormat,
      importMode: applyMode,
      updatedKeys,
      strippedCommandsCount: 0,
      keptCommandsCount: result.customCommands.length,
      warnings: result.warnings,
    });
    const keptSuffix =
      result.customCommands.length > 0
        ? ` · ${result.customCommands.length} ${applyMode === 'merge' ? 'new ' : ''}custom cmd${result.customCommands.length === 1 ? '' : 's'} kept`
        : '';
    const warnSuffix =
      result.warnings.length > 0
        ? ` · ${result.warnings.length} warning${result.warnings.length === 1 ? '' : 's'}`
        : '';
    const verb = applyMode === 'merge' ? 'Merged' : 'Imported';
    const detail =
      applyMode === 'merge'
        ? `${keysSummary} · ${result.config.lines.length} lines`
        : `${result.config.lines.length} lines · ${result.mappedWidgets} widgets`;
    onNotify({
      kind: 'success',
      text: `${verb} ${formatDetectedSource(result.detectedFormat)} (${detail}${keptSuffix}${warnSuffix}) — Press Ctrl+S to save`,
    });
  };

  const handleParsedImport = (parsed: ParsedImportResult) => {
    if (importMode === 'merge') {
      const merged = mergeImportedConfig(config, parsed);
      const introducedCommands = extractCustomCommands(merged.config, config);
      const mergedResult: UnifiedImportResult = {
        ...parsed,
        config: merged.config,
        customCommands: introducedCommands,
      };
      if (introducedCommands.length > 0) {
        setModal({
          kind: 'security-review',
          result: mergedResult,
          applyMode: 'merge',
          updatedKeys: merged.updatedKeys,
        });
        return;
      }
      applyImportedResult(mergedResult, 'direct', 'merge', merged.updatedKeys);
      return;
    }

    if (parsed.customCommands.length > 0) {
      setModal({ kind: 'security-review', result: parsed, applyMode: 'replace' });
      return;
    }
    applyImportedResult(parsed, 'direct', 'replace');
  };

  const handleCopyShareCode = () => {
    try {
      const exported = exportConfig(config, { format: 'code', stripCommands });
      const cb = clipboardProvider.write(exported.content);
      if (cb.ok) {
        const strippedNote =
          exported.strippedCommands.length > 0
            ? ` (stripped ${exported.strippedCommands.length} custom cmd${exported.strippedCommands.length === 1 ? '' : 's'})`
            : '';
        onNotify({
          kind: 'success',
          text: `Copied share code (${exported.content.length} chars) to clipboard${strippedNote}`,
        });
      } else {
        setModal({
          kind: 'share-code-viewer',
          code: exported.content,
          strippedCount: exported.strippedCommands.length,
          reason: cb.error,
        });
      }
    } catch (err) {
      onNotify({
        kind: 'error',
        text: `Failed to generate share code: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  };

  const handleCopyJson = () => {
    try {
      const exported = exportConfig(config, { format: 'json', stripCommands });
      const cb = clipboardProvider.write(exported.content);
      if (cb.ok) {
        const strippedNote =
          exported.strippedCommands.length > 0
            ? ` (stripped ${exported.strippedCommands.length} custom cmd${exported.strippedCommands.length === 1 ? '' : 's'})`
            : '';
        onNotify({
          kind: 'success',
          text: `Copied JSON (${exported.byteLength} bytes) to clipboard${strippedNote}`,
        });
      } else {
        onNotify({
          kind: 'warn',
          text: `Clipboard unavailable (${cb.error ?? 'write failed'}). Use "Export to JSON File" instead.`,
        });
      }
    } catch (err) {
      onNotify({
        kind: 'error',
        text: `Failed to export JSON: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  };

  const handleImportClipboard = () => {
    const cb = clipboardProvider.read();
    if (!cb.ok) {
      onNotify({
        kind: 'warn',
        text: `Clipboard unavailable (${cb.error ?? 'read failed'}). Use "Paste Share Code / JSON" or "Import from File".`,
      });
      return;
    }
    const text = cb.text ?? '';
    if (!text.trim()) {
      onNotify({
        kind: 'warn',
        text: 'Clipboard is empty.',
      });
      return;
    }
    try {
      const result = parseImportPayload(text, { from: 'auto' });
      handleParsedImport(result);
    } catch (err) {
      onNotify({
        kind: 'error',
        text: `Clipboard import failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  };

  const toggleImportMode = () => {
    setImportMode((prev) => (prev === 'replace' ? 'merge' : 'replace'));
  };

  const activateItem = (actionId: TransferActionId) => {
    switch (actionId) {
      case 'export-file':
        setModal({ kind: 'export-file-input', initialPath: DEFAULT_EXPORT_PATH, error: null });
        break;
      case 'copy-code':
        handleCopyShareCode();
        break;
      case 'copy-json':
        handleCopyJson();
        break;
      case 'toggle-strip':
        setStripCommands((prev) => !prev);
        break;
      case 'import-file':
        setModal({ kind: 'import-file-input', error: null });
        break;
      case 'import-clipboard':
        handleImportClipboard();
        break;
      case 'import-paste':
        setModal({ kind: 'import-paste-input', error: null });
        break;
      case 'toggle-import-mode':
        toggleImportMode();
        break;
    }
  };

  useSafeInput(
    (input, key) => {
      if (key.escape) {
        onBack();
        return;
      }
      if (key.upArrow || input === 'k') {
        setSelectedIndex((prev) => (prev > 0 ? prev - 1 : items.length - 1));
        return;
      }
      if (key.downArrow || input === 'j') {
        setSelectedIndex((prev) => (prev + 1) % items.length);
        return;
      }
      if (input === 'm' || input === 'M') {
        toggleImportMode();
        return;
      }
      const chosen = items[safeSelected];
      if (!chosen) return;
      if (
        chosen.id === 'toggle-strip' &&
        (key.leftArrow || key.rightArrow || input === ' ' || key.return)
      ) {
        setStripCommands((prev) => !prev);
        return;
      }
      if (
        chosen.id === 'toggle-import-mode' &&
        (key.leftArrow || key.rightArrow || input === ' ' || key.return)
      ) {
        toggleImportMode();
        return;
      }
      if (key.return) {
        activateItem(chosen.id);
      }
    },
    { isActive: isActive && modal.kind === 'none' },
  );

  // Render active sub-modal
  if (modal.kind === 'export-file-input') {
    return (
      <TextInputModal
        key="export-file-input"
        title="📤 Export Configuration to JSON File"
        description="Saves your live draft as portable xstatusline JSON."
        label="File Path"
        initialValue={modal.initialPath}
        placeholder={DEFAULT_EXPORT_PATH}
        confirmLabel="Export"
        trimQuotes
        error={modal.error}
        width={width}
        compact={tokens.compact}
        layout={tokens}
        isActive={isActive}
        onChange={() => {
          if (modal.error !== null) {
            setModal({ ...modal, error: null });
          }
        }}
        onCancel={() => setModal({ kind: 'none' })}
        onSubmit={(rawPath) => {
          if (!rawPath.trim()) {
            setModal({ ...modal, error: 'Please enter a destination file path.' });
            return;
          }
          try {
            const targetPath = resolveUserPath(rawPath, homeDir);
            if (fs.existsSync(targetPath) && fs.statSync(targetPath).isDirectory()) {
              setModal({
                ...modal,
                error: 'Destination path is a directory. Please specify a filename.',
              });
              return;
            }
            const exported = exportConfig(config, { format: 'json', stripCommands });
            const payload = `${exported.content}\n`;
            if (fs.existsSync(targetPath)) {
              setModal({
                kind: 'export-overwrite-confirm',
                targetPath,
                content: payload,
                strippedCount: exported.strippedCommands.length,
              });
              return;
            }
            writeFileAtomic(targetPath, payload);
            setModal({ kind: 'none' });
            const strippedNote =
              exported.strippedCommands.length > 0
                ? ` (stripped ${exported.strippedCommands.length} custom cmd${exported.strippedCommands.length === 1 ? '' : 's'})`
                : '';
            onNotify({
              kind: 'success',
              text: `Exported config to ${targetPath}${strippedNote}`,
            });
          } catch (err) {
            setModal({
              ...modal,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }}
      />
    );
  }

  if (modal.kind === 'export-overwrite-confirm') {
    return (
      <ConfirmModal
        title="❗ Overwrite Existing File?"
        message={`"${modal.targetPath}" already exists. Overwrite it? A timestamped .bak backup will be created automatically.`}
        confirmLabel="Overwrite (with .bak)"
        cancelLabel="Cancel"
        tone="warn"
        compact={tokens.compact}
        layout={tokens}
        isActive={isActive}
        onCancel={() => setModal({ kind: 'none' })}
        onConfirm={() => {
          try {
            const backupPath = createBackupFile(modal.targetPath);
            writeFileAtomic(modal.targetPath, modal.content);
            setModal({ kind: 'none' });
            const strippedNote =
              modal.strippedCount > 0
                ? ` · stripped ${modal.strippedCount} custom cmd${modal.strippedCount === 1 ? '' : 's'}`
                : '';
            onNotify({
              kind: 'success',
              text: backupPath
                ? `Exported (.bak created) to ${modal.targetPath}${strippedNote}`
                : `Exported config to ${modal.targetPath}${strippedNote}`,
            });
          } catch (err) {
            setModal({ kind: 'none' });
            onNotify({
              kind: 'error',
              text: `Failed to export file: ${err instanceof Error ? err.message : String(err)}`,
            });
          }
        }}
      />
    );
  }

  if (modal.kind === 'share-code-viewer') {
    return (
      <ShareCodeViewer
        code={modal.code}
        strippedCount={modal.strippedCount}
        reason={modal.reason}
        width={width}
        tokens={tokens}
        isActive={isActive}
        onClose={() => setModal({ kind: 'none' })}
      />
    );
  }

  if (modal.kind === 'import-file-input') {
    const modeNote =
      importMode === 'merge'
        ? 'Mode: Merge (overlays present fields, preserves untouched settings).'
        : 'Mode: Replace All · Auto-detects xstatusline JSON, xsl1: code, or ccstatusline v1-v4 JSON.';
    return (
      <TextInputModal
        key="import-file-input"
        title={
          importMode === 'merge'
            ? '📥 Merge Configuration from File'
            : '📥 Import Configuration from File'
        }
        description={modeNote}
        label="File Path"
        initialValue=""
        placeholder="e.g. ./xstatusline-config.json or ~/settings.json"
        confirmLabel={importMode === 'merge' ? 'Merge' : 'Import'}
        trimQuotes
        error={modal.error}
        width={width}
        compact={tokens.compact}
        layout={tokens}
        isActive={isActive}
        onChange={() => {
          if (modal.error !== null) {
            setModal({ ...modal, error: null });
          }
        }}
        onCancel={() => setModal({ kind: 'none' })}
        onSubmit={(rawPath) => {
          if (!rawPath.trim()) {
            setModal({ ...modal, error: 'Please enter a config file path to import.' });
            return;
          }
          try {
            const resolvedPath = resolveUserPath(rawPath, homeDir);
            const result = importConfigFromFile(resolvedPath, { from: 'auto' });
            handleParsedImport(result);
          } catch (err) {
            setModal({
              ...modal,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }}
      />
    );
  }

  if (modal.kind === 'import-paste-input') {
    const modeNote =
      importMode === 'merge'
        ? 'Mode: Merge (overlays present fields, preserves untouched settings).'
        : 'Mode: Replace All · Paste an xsl1:... share code, xstatusline JSON, or ccstatusline v1-v4 JSON.';
    return (
      <TextInputModal
        key="import-paste-input"
        title={
          importMode === 'merge'
            ? '🔑 Merge Pasted Share Code / JSON'
            : '🔑 Paste Share Code or JSON'
        }
        description={modeNote}
        label="Payload"
        initialValue=""
        placeholder="xsl1:... or { ... }"
        confirmLabel={importMode === 'merge' ? 'Merge' : 'Import'}
        allowMultilinePaste
        error={modal.error}
        width={width}
        compact={tokens.compact}
        layout={tokens}
        isActive={isActive}
        onChange={() => {
          if (modal.error !== null) {
            setModal({ ...modal, error: null });
          }
        }}
        onCancel={() => setModal({ kind: 'none' })}
        onSubmit={(rawText) => {
          if (!rawText.trim()) {
            setModal({ ...modal, error: 'Please paste a share code or JSON payload.' });
            return;
          }
          try {
            const result = parseImportPayload(rawText, { from: 'auto' });
            handleParsedImport(result);
          } catch (err) {
            setModal({
              ...modal,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }}
      />
    );
  }

  if (modal.kind === 'security-review') {
    return (
      <ImportSecurityModal
        result={modal.result}
        importMode={modal.applyMode}
        updatedKeys={modal.updatedKeys}
        width={width}
        compact={tokens.compact}
        layout={tokens}
        isActive={isActive}
        onStripAndLoad={() =>
          applyImportedResult(modal.result, 'stripped', modal.applyMode, modal.updatedKeys)
        }
        onTrustAndLoad={() =>
          applyImportedResult(modal.result, 'trusted', modal.applyMode, modal.updatedKeys)
        }
        onCancel={() => {
          setModal({ kind: 'none' });
          onNotify({ kind: 'info', text: 'Import cancelled.' });
        }}
      />
    );
  }

  // Main TransferMenu list layout
  const labelColWidth = computeColumnWidth(
    items.map((item) => item.label),
    30,
    0,
  );
  const summaryMaxWidth = Math.max(16, width - 2 - labelColWidth - 3);

  const previewCardRows = estimatePreviewCardRows(tokens);
  const showGroupHeadings = !tokens.compact;
  const headingRows = showGroupHeadings ? 2 : 0;
  const chromeRows =
    2 * tokens.pagePaddingY +
    previewCardRows +
    tokens.sectionGap +
    (1 + tokens.headerMarginBottom) +
    headingRows +
    (2 + tokens.sectionGap);
  const groupBoundaries = 1;
  const intraGroupGaps = items.length - 2; // 3 gaps in group 0 + 3 gaps in group 1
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

  const cmdCount = draftCustomCommands.length;
  const cmdSuffix = `${cmdCount} custom cmd${cmdCount === 1 ? '' : 's'} in draft`;

  return (
    <Box flexDirection="column" marginTop={tokens.sectionGap}>
      <Box justifyContent="space-between" marginBottom={tokens.headerMarginBottom}>
        <Text bold color={TUI_COLORS.accent}>
          📦 Export / Import Config
        </Text>
        <Text color={isDirty ? TUI_COLORS.warn : TUI_COLORS.success} bold={isDirty}>
          {isDirty ? '[Draft (unsaved)]' : '[Saved]'}
        </Text>
      </Box>

      <Box flexDirection="column">
        {items.map((item, idx) => {
          const isSelected = idx === safeSelected;
          const prevGroup = idx > 0 ? items[idx - 1].group : item.group;
          const isGroupStart = idx > 0 && item.group !== prevGroup;
          const rowMarginTop =
            idx === 0
              ? 0
              : isGroupStart
                ? showGroupHeadings
                  ? 0
                  : effectiveGroupGap
                : effectiveRowGap;

          const rightColumn =
            item.id === 'toggle-strip'
              ? {
                  node: (
                    <>
                      <Text
                        color={stripCommands ? TUI_COLORS.success : TUI_COLORS.muted}
                        bold={isSelected || stripCommands}
                      >
                        {stripCommands ? '[ON]' : '[OFF]'}
                      </Text>
                      <Text color={isSelected ? undefined : TUI_COLORS.muted}> · {cmdSuffix}</Text>
                    </>
                  ),
                }
              : item.id === 'toggle-import-mode'
                ? {
                    node: (
                      <>
                        <Text
                          color={importMode === 'merge' ? TUI_COLORS.accent : TUI_COLORS.muted}
                          bold={isSelected || importMode === 'merge'}
                        >
                          {importMode === 'merge' ? '[Merge]' : '[Replace All]'}
                        </Text>
                        <Text color={isSelected ? undefined : TUI_COLORS.muted}>
                          {' '}
                          ·{' '}
                          {importMode === 'merge'
                            ? 'Preserves untouched settings'
                            : 'Overwrites all settings'}
                        </Text>
                      </>
                    ),
                  }
                : {
                    text: item.summary,
                    maxWidth: summaryMaxWidth,
                    color: isSelected ? undefined : TUI_COLORS.muted,
                  };

          return (
            <React.Fragment key={item.id}>
              {showGroupHeadings && idx === 0 ? (
                <Text bold color={TUI_COLORS.muted}>
                  Export (Live Draft)
                </Text>
              ) : null}
              {showGroupHeadings && isGroupStart ? (
                <Box marginTop={effectiveGroupGap}>
                  <Text bold color={TUI_COLORS.muted}>
                    Import (Loads to Draft Preview ·{' '}
                    {importMode === 'merge' ? 'Merge' : 'Replace All'})
                  </Text>
                </Box>
              ) : null}
              <AlignedRow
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
                  rightColumn,
                ]}
              />
            </React.Fragment>
          );
        })}
      </Box>

      <KeyHintBar
        hints={`↑↓/jk Navigate · Enter Select · m Mode (${importMode === 'merge' ? 'Merge' : 'Replace'}) · ←→/Space Toggle · ^S Save · Esc Back`}
        width={width}
        compact={tokens.compact}
        layout={tokens}
      />
    </Box>
  );
}
