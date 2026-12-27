import type { StatuslineConfig } from '../config/schema.js';
import { loadConfigSafe } from '../config/store.js';
import { runPipeline } from '../core/pipeline.js';
import type { HarnessId } from '../core/types.js';
import {
  isDispatchableClaudeHookPayload,
  recordClaudeHookEvent,
} from '../enrichers/claude-hooks.js';
import { renderJsonDebug } from '../render/plain.js';

const MAX_STDIN_BYTES = 2 * 1024 * 1024;
export const DEFAULT_RENDER_GIT_SOFT_TIMEOUT_MS = 300;

export interface RenderCommandOptions {
  harness?: HarnessId;
  format?: 'ansi' | 'plain' | 'json';
  width?: number;
  colorLevel?: 0 | 1 | 2 | 3;
  configPath?: string;
  cacheDir?: string;
  env?: NodeJS.ProcessEnv;
  stdin?: NodeJS.ReadableStream;
  stdout?: NodeJS.WritableStream;
  config?: StatuslineConfig;
  skipEnrichers?: boolean;
  now?: number;
  /** Soft timeout (ms) for one-shot git probing (defaults to `DEFAULT_RENDER_GIT_SOFT_TIMEOUT_MS`). */
  gitSoftTimeoutMs?: number;
  /**
   * Overall soft timeout (ms) covering workspace I/O and all async enrichers during render
   * (defaults to `gitSoftTimeoutMs ?? DEFAULT_RENDER_GIT_SOFT_TIMEOUT_MS`).
   */
  renderSoftTimeoutMs?: number;
  /** Callback invoked when abandoned child processes or async I/O require immediate CLI process exit. */
  onForceExitNeeded?: () => void;
}

export async function readStreamToString(
  stream: NodeJS.ReadableStream,
  maxBytes: number = MAX_STDIN_BYTES,
): Promise<string> {
  return new Promise<string>((resolve) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const onData = (chunk: Buffer | string): void => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      if (totalBytes + buf.length > maxBytes) {
        const remaining = maxBytes - totalBytes;
        if (remaining > 0) {
          chunks.push(buf.subarray(0, remaining));
          totalBytes += remaining;
        }
        finish();
        return;
      }
      chunks.push(buf);
      totalBytes += buf.length;
    };

    const finish = (): void => {
      if (settled) return;
      settled = true;
      stream.removeListener('data', onData);
      stream.removeListener('end', finish);
      stream.removeListener('close', finish);
      stream.removeListener('error', finish);
      if (typeof stream.pause === 'function') {
        stream.pause();
      }
      resolve(Buffer.concat(chunks).toString('utf8'));
    };

    stream.on('data', onData);
    stream.once('end', finish);
    stream.once('close', finish);
    stream.once('error', finish);
  });
}

/**
 * Hot-path statusline pipe command: reads stdin JSON, runs the unified pipeline,
 * and writes ANSI, plain, or JSON debug output to stdout.
 * Never throws or exits non-zero on empty/malformed stdin so host harnesses
 * never trigger consecutive-failure lockouts.
 */
export async function runRenderCommand(options: RenderCommandOptions = {}): Promise<number> {
  const stdin = options.stdin ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;
  const format = options.format ?? 'ansi';

  try {
    const rawText = (await readStreamToString(stdin)).trim();
    if (rawText.length === 0) {
      return 0;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      return 0;
    }

    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return 0;
    }

    // Quietly capture Claude hook payloads piped through wrapped statusline commands
    // instead of printing a garbled statusline onto hook stdout.
    if (isDispatchableClaudeHookPayload(parsed)) {
      recordClaudeHookEvent(parsed, {
        cacheDir: options.cacheDir,
        env: options.env,
        now: options.now,
      });
      return 0;
    }

    let config = options.config;
    let configWarnings: string[] | undefined;
    if (!config && options.configPath) {
      const loaded = loadConfigSafe({ configPath: options.configPath, env: options.env });
      config = loaded.config;
      if (loaded.hasError) {
        configWarnings =
          loaded.warnings.length > 0 ? loaded.warnings : ['Configuration file failed to load'];
      }
    }

    const gitSoftTimeoutMs =
      options.gitSoftTimeoutMs ?? options.renderSoftTimeoutMs ?? DEFAULT_RENDER_GIT_SOFT_TIMEOUT_MS;
    const renderSoftTimeoutMs =
      options.renderSoftTimeoutMs ?? options.gitSoftTimeoutMs ?? DEFAULT_RENDER_GIT_SOFT_TIMEOUT_MS;

    const result = await runPipeline(parsed, {
      harness: options.harness,
      config,
      terminalWidth: options.width,
      colorLevel: options.colorLevel,
      cacheDir: options.cacheDir,
      ...(options.env ? { env: options.env } : {}),
      configWarnings,
      skipEnrichers: options.skipEnrichers,
      gitSoftTimeoutMs,
      renderSoftTimeoutMs,
      gitExecutionMode: 'oneshot',
      now: options.now,
    });

    if (result.hasAbandonedChildren) {
      options.onForceExitNeeded?.();
    }

    let output: string;
    if (format === 'json') {
      output = renderJsonDebug(result.lines, result.status, {
        config: result.config,
        codexTree: result.codexTree,
      });
    } else if (format === 'plain') {
      output = result.plain;
    } else {
      output = result.ansi;
    }

    if (output.length > 0) {
      stdout.write(`${output}\n`);
    }

    // Opt-in automatic update scheduling: runs strictly AFTER stdout output, only when
    // `update.mode === 'auto'`, throttled to once per checkIntervalHours via private cache.
    // The updater (and its network stack) is loaded only when auto-update is enabled.
    if (
      !options.skipEnrichers &&
      !result.hasAbandonedChildren &&
      result.config.update?.mode === 'auto'
    ) {
      const { maybeScheduleBackgroundUpdate } = await import('../update/updater.js');
      maybeScheduleBackgroundUpdate({
        updateSettings: result.config.update,
        configPath: options.configPath,
        cacheDir: options.cacheDir,
        env: options.env,
        now: options.now,
        onlyWhenAuto: true,
      });
    }
    return 0;
  } catch {
    return 0;
  }
}
