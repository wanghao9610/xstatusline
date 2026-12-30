import {
  colorLevelToNumber,
  numberToColorLevel,
  type ColorLevel,
  type StatuslineConfig,
} from '../config/schema.js';
import { loadConfigSafe } from '../config/store.js';
import { renderPreviewForHarness } from '../core/preview-pipeline.js';
import { PRIMARY_HARNESS_IDS, type PrimaryHarnessId } from '../core/types.js';
import { colorizeAnsi } from '../render/ansi.js';
import { getTheme, type ThemeId } from '../render/themes.js';
import { getTerminalWidth, stripAnsiCodes } from '../render/width.js';
import { detectEnvColorOverride } from './cli-utils.js';

export interface PreviewCommandOptions {
  harness?: PrimaryHarnessId;
  all?: boolean;
  width?: number;
  theme?: ThemeId;
  format?: 'ansi' | 'plain' | 'json';
  colorLevel?: ColorLevel;
  configPath?: string;
  config?: StatuslineConfig;
  env?: NodeJS.ProcessEnv;
  stdout?: NodeJS.WritableStream;
  now?: number;
  /** Opt-in to execute `custom-command` widgets during preview (default: `false`). */
  allowCustomCommands?: boolean;
}

const HARNESS_PREVIEW_LABELS: Record<PrimaryHarnessId, { emoji: string; label: string }> = {
  claude: { emoji: '✻', label: 'Claude Code' },
  agy: { emoji: '✦', label: 'Antigravity CLI (agy)' },
  grok: { emoji: '⊘', label: 'Grok CLI' },
  codex: { emoji: '❖', label: 'Codex CLI (MCP UI Tree)' },
  pi: { emoji: 'π', label: 'Pi CLI (Extension Footer)' },
};

function applyThemeOverride(config: StatuslineConfig, theme: ThemeId): StatuslineConfig {
  const cloned = structuredClone(config);
  cloned.theme = theme;
  if (cloned.overrides) {
    for (const key of Object.keys(cloned.overrides) as Array<keyof typeof cloned.overrides>) {
      const ov = cloned.overrides[key];
      if (ov && 'theme' in ov) {
        delete ov.theme;
      }
    }
  }
  return cloned;
}

/**
 * Render static terminal previews for a single harness or all 4 primary harnesses (`--all`).
 */
export async function runPreviewCommand(options: PreviewCommandOptions = {}): Promise<number> {
  const stdout = options.stdout ?? process.stdout;
  const env = options.env ?? process.env;
  const format = options.format ?? 'ansi';
  const width = options.width ?? getTerminalWidth(120, env);
  const baseConfig =
    options.config ?? loadConfigSafe({ configPath: options.configPath, env }).config;
  const effectiveConfig = options.theme
    ? applyThemeOverride(baseConfig, options.theme)
    : baseConfig;

  const envColorOverride = detectEnvColorOverride(env);
  const effectiveColorOverride: ColorLevel | undefined =
    options.colorLevel ??
    (envColorOverride !== undefined ? numberToColorLevel(envColorOverride) : undefined);

  const targets: PrimaryHarnessId[] = options.all
    ? [...PRIMARY_HARNESS_IDS]
    : [options.harness ?? 'claude'];

  const results = await Promise.all(
    targets.map(async (harnessId) => ({
      harnessId,
      preview: await renderPreviewForHarness(harnessId, {
        config: effectiveConfig,
        terminalWidth: width,
        colorLevel: effectiveColorOverride,
        now: options.now,
        allowCustomCommands: options.allowCustomCommands ?? false,
      }),
    })),
  );

  if (format === 'json') {
    const payload =
      results.length === 1
        ? {
            harness: results[0].harnessId,
            status: results[0].preview.status,
            lines: results[0].preview.lines,
            plain: results[0].preview.plain,
            ...(results[0].preview.codexTree !== undefined
              ? { codexTree: results[0].preview.codexTree }
              : {}),
          }
        : Object.fromEntries(
            results.map(({ harnessId, preview }) => [
              harnessId,
              {
                status: preview.status,
                lines: preview.lines,
                plain: preview.plain,
                ...(preview.codexTree !== undefined ? { codexTree: preview.codexTree } : {}),
              },
            ]),
          );
    stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    return 0;
  }

  const theme = getTheme(effectiveConfig.theme);
  const headerColorLevel: 0 | 1 | 2 | 3 =
    effectiveColorOverride !== undefined
      ? colorLevelToNumber(effectiveColorOverride)
      : colorLevelToNumber(effectiveConfig.colorLevel);
  const blocks: string[] = [];

  for (const { harnessId, preview } of results) {
    const meta = HARNESS_PREVIEW_LABELS[harnessId];
    const body =
      format === 'plain'
        ? preview.plain
        : headerColorLevel === 0
          ? stripAnsiCodes(preview.ansi)
          : preview.ansi;

    if (results.length > 1) {
      const header =
        format === 'plain'
          ? `[${meta.label}]`
          : `${colorizeAnsi(meta.emoji, {
              fg: theme.harnessBadges[harnessId].bg,
              bold: true,
              colorLevel: headerColorLevel,
              theme,
            })} ${colorizeAnsi(meta.label, {
              fg: theme.accent,
              bold: true,
              colorLevel: headerColorLevel,
              theme,
            })}`;
      blocks.push(`${header}\n${body}`);
    } else {
      blocks.push(body);
    }
  }

  const joined = blocks.join('\n\n');
  if (joined.length > 0) {
    stdout.write(`${joined}\n`);
  }
  return 0;
}
