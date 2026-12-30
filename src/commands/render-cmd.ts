import { loadConfigHotPathAsync } from '../config/fast-load.js';
import type { StatuslineConfig } from '../config/schema.js';
import {
  DEFAULT_RENDER_HARD_TIMEOUT_MS,
  HARD_BUDGET_UPDATE_MIN_REMAINING_MS,
  computeRenderBudget,
  resolveRenderHardTimeoutMs,
  runPipeline,
} from '../core/pipeline.js';
import type { HarnessId } from '../core/types.js';

export { DEFAULT_RENDER_HARD_TIMEOUT_MS, resolveRenderHardTimeoutMs };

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
  /**
   * Global hard wall-clock budget (ms) for one-shot CLI renders
   * (defaults to `XSTATUSLINE_HARD_TIMEOUT_MS` or `DEFAULT_RENDER_HARD_TIMEOUT_MS` = 3500;
   * `0` disables).
   */
  renderHardTimeoutMs?: number;
  /**
   * Elapsed wall-clock time (ms) already consumed by the CLI process before `runRenderCommand`.
   * Prefer `getProcessElapsedMs` when sampling should include dynamic import & stdin read time.
   */
  processElapsedMs?: number;
  /**
   * Injectable process uptime clock (ms), wired by `src/cli.ts` as
   * `() => Math.round(process.uptime() * 1000)` or mocked in unit tests.
   */
  getProcessElapsedMs?: () => number;
  /** Callback invoked when abandoned child processes or async I/O require immediate CLI process exit. */
  onForceExitNeeded?: () => void;
}

function hasDispatchableClaudeHookShape(data: Record<string, unknown>): boolean {
  const eventName = data.hook_event_name;
  return (
    (eventName === 'PreToolUse' || eventName === 'UserPromptSubmit') &&
    typeof data.session_id === 'string' &&
    data.session_id.length > 0
  );
}

function sampleProcessElapsedMs(options: RenderCommandOptions): number | undefined {
  if (typeof options.getProcessElapsedMs === 'function') {
    const sampled = options.getProcessElapsedMs();
    if (typeof sampled === 'number' && Number.isFinite(sampled)) {
      return Math.max(0, sampled);
    }
  }
  if (typeof options.processElapsedMs === 'number' && Number.isFinite(options.processElapsedMs)) {
    return Math.max(0, options.processElapsedMs);
  }
  return undefined;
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
    if (hasDispatchableClaudeHookShape(parsed as Record<string, unknown>)) {
      const { isDispatchableClaudeHookPayload, recordClaudeHookEvent } =
        await import('../enrichers/claude-hooks.js');
      if (isDispatchableClaudeHookPayload(parsed)) {
        recordClaudeHookEvent(parsed, {
          cacheDir: options.cacheDir,
          env: options.env,
          now: options.now,
        });
        return 0;
      }
    }

    const effectiveEnv = options.env ?? process.env;
    let processElapsedMs = sampleProcessElapsedMs(options);
    let budget = computeRenderBudget({
      renderSoftTimeoutMs: options.renderSoftTimeoutMs,
      gitSoftTimeoutMs: options.gitSoftTimeoutMs,
      defaultSoftTimeoutMs: DEFAULT_RENDER_GIT_SOFT_TIMEOUT_MS,
      renderHardTimeoutMs: options.renderHardTimeoutMs,
      processElapsedMs,
      env: effectiveEnv,
    });

    let config = options.config;
    let configWarnings: string[] | undefined;
    if (!config && options.configPath) {
      const loaded = await loadConfigHotPathAsync({
        configPath: options.configPath,
        env: options.env,
        cacheDir: options.cacheDir,
        now: options.now,
        ...(budget.hardBudgetExhausted ? { skipCacheWrite: true } : {}),
      });
      config = loaded.config;
      if (loaded.hasError) {
        configWarnings =
          loaded.warnings.length > 0 ? loaded.warnings : ['Configuration file failed to load'];
      }
      if (typeof options.getProcessElapsedMs === 'function') {
        processElapsedMs = sampleProcessElapsedMs(options);
        budget = computeRenderBudget({
          renderSoftTimeoutMs: options.renderSoftTimeoutMs,
          gitSoftTimeoutMs: options.gitSoftTimeoutMs,
          defaultSoftTimeoutMs: DEFAULT_RENDER_GIT_SOFT_TIMEOUT_MS,
          renderHardTimeoutMs: options.renderHardTimeoutMs,
          processElapsedMs,
          env: effectiveEnv,
        });
      }
    }

    const effectiveSkipEnrichers = Boolean(options.skipEnrichers) || budget.hardBudgetExhausted;
    const gitSoftTimeoutMs = budget.gitSoftTimeoutMs;
    const renderSoftTimeoutMs = budget.renderSoftTimeoutMs;

    const result = await runPipeline(parsed, {
      harness: options.harness,
      config,
      terminalWidth: options.width,
      colorLevel: options.colorLevel,
      cacheDir: options.cacheDir,
      ...(options.env ? { env: options.env } : {}),
      configWarnings,
      skipEnrichers: effectiveSkipEnrichers,
      ...(gitSoftTimeoutMs !== undefined ? { gitSoftTimeoutMs } : {}),
      ...(renderSoftTimeoutMs !== undefined ? { renderSoftTimeoutMs } : {}),
      ...(options.renderHardTimeoutMs !== undefined
        ? { renderHardTimeoutMs: options.renderHardTimeoutMs }
        : {}),
      ...(processElapsedMs !== undefined ? { processElapsedMs } : {}),
      gitExecutionMode: 'oneshot',
      now: options.now,
    });

    if (budget.hardBudgetExhausted || result.hasAbandonedChildren) {
      options.onForceExitNeeded?.();
    }

    let output: string;
    if (format === 'json') {
      const { renderJsonDebug } = await import('../render/plain.js');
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
    // `update.mode === 'auto'`, throttled to once per checkIntervalHours via private cache,
    // and skipped when the global hard wall-clock budget is nearly exhausted (< 500ms left).
    // The updater (and its network stack) is loaded only when auto-update is enabled.
    const postElapsedMs = sampleProcessElapsedMs(options);
    const remainingForUpdateMs =
      budget.hardTimeoutMs !== undefined
        ? postElapsedMs !== undefined
          ? budget.hardTimeoutMs - postElapsedMs
          : budget.remainingHardMs !== undefined
            ? budget.remainingHardMs - result.durationMs
            : undefined
        : undefined;
    const hasUpdateHeadroom =
      (budget.remainingHardMs === undefined ||
        budget.remainingHardMs >= HARD_BUDGET_UPDATE_MIN_REMAINING_MS) &&
      (remainingForUpdateMs === undefined ||
        remainingForUpdateMs >= HARD_BUDGET_UPDATE_MIN_REMAINING_MS);

    if (
      !effectiveSkipEnrichers &&
      !result.hasAbandonedChildren &&
      hasUpdateHeadroom &&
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
