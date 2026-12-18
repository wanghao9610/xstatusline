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

/** Hard ceiling for awaiting `widthTracker.resolveWidth` so Poll #1 never starves `runPipeline`. */
const MAX_WIDTH_PROBE_WAIT_MS = 420;

export interface McpCommandOptions {
  harness?: string;
  captureDir?: string;
  redact?: boolean;
  configPath?: string;
  /** Optional isolated cache directory (primarily for tests). */
  cacheDir?: string;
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
    | 'cacheDir'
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
    const renderStartMs = performance.now();
    const now = getNow();
    const speed = speedTracker.record(rawState, now);
    const codexSessionState = sessionTracker.record(rawState, now);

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
      const { config, configWarnings } = getCurrentConfig();
      let rawWidth: number | undefined;
      if (widthTracker) {
        let widthTimer: ReturnType<typeof setTimeout> | undefined;
        try {
          const widthPromise = Promise.resolve()
            .then(() => widthTracker.resolveWidth(rawState))
            .catch(() => undefined);
          const widthTimeout = new Promise<undefined>((resolve) => {
            widthTimer = setTimeout(() => resolve(undefined), MAX_WIDTH_PROBE_WAIT_MS);
            widthTimer.unref?.();
          });
          rawWidth = await Promise.race([widthPromise, widthTimeout]);
        } finally {
          if (widthTimer !== undefined) {
            clearTimeout(widthTimer);
          }
        }
      }
      const terminalWidth = rawWidth !== undefined ? applyCodexChromeMargin(rawWidth) : undefined;
      const widthElapsedMs = performance.now() - renderStartMs;
      // Shared soft-timeout budget across VCS (git/jj) and PR/CI review (gh/glab) probes inside
      // `runPipeline`: `480 - widthElapsedMs` reserves >=220ms headroom under Codex MCP's 700ms
      // render timeout guard (`700 - 220 = 480`, capped at 400ms) while allowing slow cold probes
      // to warm their disk caches in the background for Poll #2+. Keep the floor low (10ms) so
      // slow cold TTY width discovery never pushes Poll #1 past 700ms.
      const gitSoftTimeoutMs = Math.max(10, Math.min(400, Math.floor(480 - widthElapsedMs)));
      const result = await runPipeline(rawState ?? {}, {
        harness: 'codex',
        config,
        ...(configWarnings ? { configWarnings } : {}),
        ...(terminalWidth !== undefined ? { terminalWidth } : {}),
        ...(options.cacheDir ? { cacheDir: options.cacheDir } : {}),
        skipEnrichers: options.skipEnrichers,
        ...(options.now !== undefined ? { now } : {}),
        gitSoftTimeoutMs,
        gitExecutionMode: 'daemon',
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
