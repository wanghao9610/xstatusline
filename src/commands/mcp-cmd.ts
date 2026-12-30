import fs from 'node:fs';
import path from 'node:path';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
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
): (rawState: unknown, renderStartMs?: number) => Promise<CodexUiTree> {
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

  return async (rawState: unknown, renderStartMs = performance.now()) => {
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
            widthTimer = setTimeout(
              () => resolve(undefined),
              Math.max(0, MAX_WIDTH_PROBE_WAIT_MS - (performance.now() - renderStartMs)),
            );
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

// Timers cannot preempt synchronous filesystem calls or CPU work on the same
// event loop. Keep the JSON-RPC reader and its deadline on the main thread.
const WORKER_KIND = 'xstatusline-codex-render';
const WORKER_STALL_MS = 10_000;

if (!isMainThread && parentPort && workerData?.kind === WORKER_KIND) {
  const port = parentPort;
  const render = createCodexMcpRenderFn(workerData.options);
  port.postMessage('ready');
  port.on('message', async ({ state, started }: { state: unknown; started: number }) => {
    try {
      port.postMessage({ tree: await render(state, started) });
    } catch {
      port.postMessage({ failed: true });
    }
  });
}

function createIsolatedRenderer(options: McpCommandOptions) {
  let worker: Worker | undefined;
  let pending:
    | {
        resolve: (tree: CodexUiTree) => void;
        reject: (error: Error) => void;
        timer: ReturnType<typeof setTimeout>;
      }
    | undefined;

  const finish = (reply: { tree?: CodexUiTree; failed?: boolean }) => {
    if (!pending) return;
    clearTimeout(pending.timer);
    if (reply.failed) pending.reject(new Error('Codex render failed'));
    else pending.resolve(reply.tree ?? null);
    pending = undefined;
  };

  const stop = () => {
    const old = worker;
    worker = undefined;
    finish({ failed: true });
    void old?.terminate();
  };

  const start = () => {
    // Reuse the dynamically imported MCP module, including its hashed tsup filename.
    const instance = new Worker(new URL(import.meta.url), {
      workerData: { kind: WORKER_KIND, options },
    });
    worker = instance;
    instance.on('message', (reply) => {
      if (instance === worker && reply !== 'ready') finish(reply);
    });
    instance.on('error', () => {
      if (instance === worker) stop();
    });
    instance.on('exit', () => {
      if (instance === worker) {
        worker = undefined;
        finish({ failed: true });
      }
    });
    return instance;
  };

  const render: CodexRenderFn = (state) => {
    // A timed-out render may still publish its result. Do not enqueue more
    // work or commit a stale frame as a newer successful read.
    if (pending) throw new Error('Codex renderer busy');
    const started = performance.now();
    const active = worker ?? start();
    return new Promise<CodexUiTree>((resolve, reject) => {
      pending = { resolve, reject, timer: setTimeout(stop, WORKER_STALL_MS) };
      try {
        active.postMessage({ state, started });
      } catch {
        stop();
      }
    });
  };
  // Load the renderer during initialization, before the first read budget starts.
  // A stalled worker must never hold the MCP handshake indefinitely.
  const initial = start();
  const ready = new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, 400);
    initial.once('message', () => {
      clearTimeout(timer);
      resolve();
    });
  });
  return { render, stop, ready };
}

/**
 * Start the stdio MCP statusline provider server (currently Codex CLI 0.173+).
 */
export async function runMcpCommand(options: McpCommandOptions = {}): Promise<void> {
  // Embedded callers can supply streams, clocks and probes that cannot be cloned.
  const isolated =
    isMainThread &&
    import.meta.url.endsWith('.js') &&
    !options.input &&
    !options.output &&
    !options.now &&
    !options.widthTracker
      ? createIsolatedRenderer(options)
      : undefined;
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
  if (isolated) await isolated.ready;
  const renderFn = isolated?.render ?? createCodexMcpRenderFn(options);
  const server = startCodexMcpServer(renderFn, {
    input: options.input,
    output: options.output,
  });
  try {
    await server.closed;
  } finally {
    isolated?.stop();
  }
}
