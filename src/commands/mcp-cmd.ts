import fs from 'node:fs';
import path from 'node:path';
import { applyCodexChromeMargin } from '../adapters/codex.js';
import { expandHome, getConfigPath } from '../config/defaults.js';
import type { StatuslineConfig } from '../config/schema.js';
import { loadConfigSafe } from '../config/store.js';
import { runPipeline } from '../core/pipeline.js';
import type { CodexUiTree } from '../render/codex-ui.js';
import {
  createCodexSessionTracker,
  createCodexSpeedTracker,
  createCodexWidthTracker,
  startCodexMcpServer,
  type CodexRenderFn,
  type CodexWidthTracker,
} from '../mcp/codex-server.js';
import { saveCaptureSnapshot } from './capture-cmd.js';
import { maybeScheduleBackgroundUpdate } from '../update/updater.js';

export interface McpCommandOptions {
  harness?: string;
  captureDir?: string;
  redact?: boolean;
  configPath?: string;
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  skipEnrichers?: boolean;
  /** Disable live host TTY width probing (defaults to `skipEnrichers`). */
  skipWidthProbe?: boolean;
  /** Optional width tracker override for deterministic unit tests. */
  widthTracker?: CodexWidthTracker;
  /** Optional clock override for deterministic MCP speed/session tracker tests. */
  now?: () => number;
}

/**
 * Create a live-reloading Codex MCP render callback backed by `runPipeline`.
 * Watches the settings file's `mtimeMs` cheaply on each poll so TUI config edits
 * take effect immediately inside Codex without restarting the MCP server, tracks
 * per-thread token throughput deltas and session/turn timing across polls, and
 * resolves live Codex TUI terminal width asynchronously so footer pills never wrap
 * onto a second line.
 */
export function createCodexMcpRenderFn(
  options: Pick<
    McpCommandOptions,
    | 'captureDir'
    | 'redact'
    | 'configPath'
    | 'skipEnrichers'
    | 'skipWidthProbe'
    | 'widthTracker'
    | 'now'
  > = {},
): CodexRenderFn {
  const targetConfigPath = options.configPath
    ? path.resolve(expandHome(options.configPath))
    : getConfigPath();
  const speedTracker = createCodexSpeedTracker();
  const sessionTracker = createCodexSessionTracker();
  const getNow = options.now ?? (() => Date.now());
  const widthTracker =
    options.widthTracker ??
    (options.skipWidthProbe || options.skipEnrichers
      ? undefined
      : createCodexWidthTracker({ now: getNow }));
  let cachedConfig: StatuslineConfig | undefined;
  let cachedConfigWarnings: string[] | undefined;
  let cachedMtimeKey: string | undefined;
  let inFlightRender: Promise<CodexUiTree> | null = null;
  let lastRenderedTree: CodexUiTree = null;

  const getCurrentConfig = (): { config: StatuslineConfig; configWarnings?: string[] } => {
    let mtimeKey: string;
    try {
      const stat = fs.statSync(targetConfigPath);
      // Include inode so same-millisecond, equal-byte-size atomic rewrites still reload.
      mtimeKey = `${stat.ino}:${stat.mtimeMs}:${stat.size}`;
    } catch {
      mtimeKey = 'missing';
    }

    if (cachedConfig && cachedMtimeKey === mtimeKey) {
      return {
        config: cachedConfig,
        ...(cachedConfigWarnings ? { configWarnings: cachedConfigWarnings } : {}),
      };
    }

    const loaded = loadConfigSafe({ configPath: targetConfigPath });
    cachedConfig = loaded.config;
    cachedConfigWarnings =
      loaded.hasError && loaded.warnings.length > 0 ? loaded.warnings : undefined;
    cachedMtimeKey = mtimeKey;
    return {
      config: cachedConfig,
      ...(cachedConfigWarnings ? { configWarnings: cachedConfigWarnings } : {}),
    };
  };

  return async (rawState: unknown) => {
    // Prevent overlapping pipeline / custom-command executions if an earlier poll timed out
    // in the MCP handler while a slow subprocess is still finishing.
    if (inFlightRender !== null) {
      return lastRenderedTree;
    }

    if (options.captureDir && rawState !== undefined) {
      try {
        saveCaptureSnapshot(rawState, {
          harness: 'codex',
          redact: options.redact,
          outDir: options.captureDir,
        });
      } catch {
        // Never disrupt Codex MCP polling if debug capture fails
      }
    }

    const run = (async (): Promise<CodexUiTree> => {
      const now = getNow();
      const speed = speedTracker.record(rawState, now);
      const codexSessionState = sessionTracker.record(rawState, now);
      const { config, configWarnings } = getCurrentConfig();
      const rawWidth = widthTracker ? await widthTracker.resolveWidth(rawState) : undefined;
      const terminalWidth = rawWidth !== undefined ? applyCodexChromeMargin(rawWidth) : undefined;
      const result = await runPipeline(rawState ?? {}, {
        harness: 'codex',
        config,
        ...(configWarnings ? { configWarnings } : {}),
        ...(terminalWidth !== undefined ? { terminalWidth } : {}),
        skipEnrichers: options.skipEnrichers,
        now,
        speed,
        codexSessionState,
      });

      const tree = result.codexTree ?? null;
      lastRenderedTree = tree;
      return tree;
    })();

    inFlightRender = run;
    try {
      return await run;
    } finally {
      if (inFlightRender === run) {
        inFlightRender = null;
      }
    }
  };
}

/**
 * Start the stdio MCP statusline provider server (currently Codex CLI 0.173+).
 */
export async function runMcpCommand(options: McpCommandOptions = {}): Promise<void> {
  if (!options.skipEnrichers) {
    try {
      const loaded = loadConfigSafe({ configPath: options.configPath });
      maybeScheduleBackgroundUpdate({
        config: loaded.config,
        configPath: options.configPath,
      });
    } catch {
      // Never block Codex MCP startup on background update scheduling
    }
  }
  const renderFn = createCodexMcpRenderFn(options);
  const server = startCodexMcpServer(renderFn, {
    input: options.input,
    output: options.output,
  });
  await server.closed;
}
