import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import type { CodexSessionStateInfo, TokenSpeedInfo } from '../core/types.js';
import { APP_VERSION } from '../core/version.js';
import type { CodexUiTree } from '../render/codex-ui.js';
import { parseSttySizeOutput, parseTmuxPaneWidthOutput } from '../render/width.js';

export const CODEX_TOOL_NAME = 'statusline';
export const CODEX_RESOURCE_URI = 'ui://xstatusline/footer';
export const CODEX_STATE_META_KEY = 'com.openai/codex-statusline-state';
export const CODEX_PROTOCOL_VERSION = '2025-06-18';
export const MAX_JSONRPC_LINE_BYTES = 2 * 1024 * 1024;

const DEFAULT_SERVER_NAME = 'xstatusline';
const DEFAULT_SERVER_VERSION = APP_VERSION;
const DEFAULT_RENDER_TIMEOUT_MS = 700;
const WARM_RENDER_TIMEOUT_MS = 150;
const MAX_SAFE_RENDER_TIMEOUT_MS = 750;
const DEFAULT_EMA_ALPHA = 0.4;
const MIN_SPEED_DELTA_MS = 500;
const MAX_SPEED_DELTA_MS = 300_000;
const CODEX_ENDED_ACTIVE_GRACE_MS = 10_000;
const CODEX_MAX_PLAUSIBLE_OUT_TPS = 1_500;
const CODEX_MIN_COMPACTION_BASELINE_TOKENS = 1_000;
const CODEX_COMPACTION_DROP_RATIO = 0.4; // >40% context drop
const CODEX_GLITCH_MIN_RETAIN_RATIO = 0.01; // ignore <1% transient/side-call glitches
const CODEX_GLITCH_MAX_TOKENS = 2_000; // cap glitch ceiling so 900k-1M post-compaction turns (e.g. 5k-8k) aren't dismissed as glitches
const MAX_TRACKED_THREADS = 64;
const DEFAULT_WIDTH_TTL_MS = 1_500;
const DEFAULT_DISCOVERY_TTL_MS = 5_000;
const DEFAULT_COLD_WIDTH_TIMEOUT_MS = 350;
const SUBPROCESS_DISCOVERY_TIMEOUT_MS = 500;
const SUBPROCESS_TTY_TIMEOUT_MS = 200;
const SAFE_TTY_NAME_RE = /^(?:\/dev\/)?[A-Za-z0-9/_-]+$/;
const SAFE_TMUX_PANE_RE = /^%[0-9]+$/;
const CODEX_COMM_RE = /(?:^|\/)codex(?:-cli)?$/i;

export interface CodexSpeedTrackerOptions {
  alpha?: number;
  minDeltaMs?: number;
  maxDeltaMs?: number;
  maxEntries?: number;
}

export interface CodexSpeedTracker {
  record(rawState: unknown, now?: number): TokenSpeedInfo | undefined;
  clear(): void;
}

const ACTIVE_AGENT_STATES = new Set([
  'thinking',
  'working',
  'tool_use',
  'tool-use',
  'starting',
  'running',
  'reviewing',
]);

const IDLE_AGENT_STATES = new Set(['idle', 'ready', 'waiting', 'done', 'error']);

function isActiveCodexAgentState(state: string): boolean {
  if (!state || IDLE_AGENT_STATES.has(state)) {
    return false;
  }
  return ACTIVE_AGENT_STATES.has(state);
}

interface ThreadSpeedSample {
  modelId?: string;
  ts: number;
  lastBurstTs?: number;
  outputTokens: number;
  inputTokens: number;
  resetOnBurst?: boolean;
  wasActive?: boolean;
  endedActiveAtMs?: number;
  emaOutput?: number;
  emaInput?: number;
  emaTotal?: number;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * Lightweight per-`thread.id` in-memory EMA token throughput tracker for the stateful
 * Codex MCP server. Computes `speed` (`source: 'mcp-delta'`) whenever `output_tokens`
 * increases over `500ms <= Δt <= 300_000ms`, or a shorter turn ends.
 *
 * Tracks `thread.agent.state` so mid-turn `dOut === 0` polls while the model is actively
 * thinking/working/running tools never drag `ts` forward before a batch `token_count`
 * arrives, and preserves a short grace window when an active turn ends right before usage flushes.
 */
export function createCodexSpeedTracker(options?: CodexSpeedTrackerOptions): CodexSpeedTracker {
  const alpha = options?.alpha ?? DEFAULT_EMA_ALPHA;
  const minDeltaMs = options?.minDeltaMs ?? MIN_SPEED_DELTA_MS;
  const maxDeltaMs = options?.maxDeltaMs ?? MAX_SPEED_DELTA_MS;
  const maxEntries = Math.max(4, options?.maxEntries ?? MAX_TRACKED_THREADS);

  const threads = new Map<string, ThreadSpeedSample>();

  // Maintain true O(1) LRU order by deleting before re-inserting existing keys.
  const setThreadSample = (threadId: string, sample: ThreadSpeedSample): void => {
    if (threads.has(threadId)) {
      threads.delete(threadId);
    } else if (threads.size >= maxEntries) {
      const oldestKey = threads.keys().next().value;
      if (oldestKey !== undefined) {
        threads.delete(oldestKey);
      }
    }
    threads.set(threadId, sample);
  };

  return {
    record(rawState: unknown, now: number = Date.now()): TokenSpeedInfo | undefined {
      if (!isRecord(rawState)) {
        return undefined;
      }
      const thread = isRecord(rawState.thread) ? rawState.thread : undefined;
      const threadId = typeof thread?.id === 'string' && thread.id.trim() ? thread.id.trim() : '';
      if (!threadId) {
        return undefined;
      }

      const agent = thread && isRecord(thread.agent) ? thread.agent : undefined;
      const agentState = typeof agent?.state === 'string' ? agent.state.trim().toLowerCase() : '';
      const isActive = isActiveCodexAgentState(agentState);

      const usage = thread && isRecord(thread.usage) ? thread.usage : undefined;
      const total = isRecord(usage?.total)
        ? usage.total
        : isRecord(usage?.total_token_usage)
          ? usage.total_token_usage
          : undefined;
      const outputTokens = total?.output_tokens ?? total?.completion_tokens;
      if (typeof outputTokens !== 'number' || !Number.isFinite(outputTokens) || outputTokens < 0)
        return;
      const rawInput = total?.total_input_tokens ?? total?.input_tokens ?? total?.prompt_tokens;
      const inputTokens =
        typeof rawInput === 'number' && Number.isFinite(rawInput) ? Math.max(0, rawInput) : 0;
      const prev = threads.get(threadId);
      const modelId =
        isRecord(thread?.model) && typeof thread.model.id === 'string'
          ? thread.model.id
          : prev?.modelId;
      if (
        !prev ||
        (prev.modelId && modelId !== prev.modelId) ||
        outputTokens < prev.outputTokens ||
        now < prev.ts
      ) {
        setThreadSample(threadId, {
          modelId,
          ts: now,
          outputTokens,
          inputTokens,
          wasActive: isActive,
        });
        return undefined;
      }
      prev.modelId = modelId;

      const rawDt = now - prev.ts;
      const dOut = outputTokens - prev.outputTokens;
      const dIn = Math.max(0, inputTokens - prev.inputTokens);
      const hasFreshEma =
        prev.emaOutput !== undefined &&
        prev.lastBurstTs !== undefined &&
        now - prev.lastBurstTs <= maxDeltaMs;
      const priorEma: TokenSpeedInfo | undefined =
        hasFreshEma && prev.emaOutput !== undefined
          ? {
              outputTokPerSec: round2(prev.emaOutput),
              inputTokPerSec: prev.emaInput !== undefined ? round2(prev.emaInput) : undefined,
              totalTokPerSec: prev.emaTotal !== undefined ? round2(prev.emaTotal) : undefined,
              source: 'mcp-delta',
            }
          : undefined;

      if (dOut > 0) {
        let dt = rawDt;
        if (
          prev.endedActiveAtMs !== undefined &&
          now - prev.endedActiveAtMs <= CODEX_ENDED_ACTIVE_GRACE_MS
        ) {
          const endedDur = prev.endedActiveAtMs - prev.ts;
          if (endedDur > 0) {
            dt = endedDur;
          }
        }

        // A completed burst cannot accumulate more active time. Waiting for the next
        // idle poll would dilute its rate with arbitrary idle time.
        const finished =
          IDLE_AGENT_STATES.has(agentState) &&
          (prev.wasActive || prev.endedActiveAtMs !== undefined);
        if (dt > 0 && (dt >= minDeltaMs || finished) && dt <= maxDeltaMs) {
          const sec = dt / 1000;
          const instOut = dOut / sec;
          const instIn = dIn / sec;
          const instTotal = (dOut + dIn) / sec;

          // Defense-in-depth outlier guard: reject implausible batch-flush spikes (> 1500 out tok/s)
          // without poisoning EMA or losing the updated token baseline.
          if (instOut > CODEX_MAX_PLAUSIBLE_OUT_TPS) {
            setThreadSample(threadId, {
              modelId,
              ts: now,
              outputTokens,
              inputTokens,
              wasActive: isActive,
              ...(hasFreshEma
                ? {
                    lastBurstTs: prev.lastBurstTs,
                    resetOnBurst: prev.resetOnBurst,
                    emaOutput: prev.emaOutput,
                    emaInput: prev.emaInput,
                    emaTotal: prev.emaTotal,
                  }
                : {}),
            });
            return priorEma;
          }

          const smooth = (sample: number, prior?: number) =>
            hasFreshEma && !prev.resetOnBurst && prior !== undefined
              ? alpha * sample + (1 - alpha) * prior
              : sample;
          const emaOutput = smooth(instOut, prev.emaOutput);
          const emaInput = smooth(instIn, prev.emaInput);
          const emaTotal = smooth(instTotal, prev.emaTotal);

          setThreadSample(threadId, {
            modelId,
            ts: now,
            lastBurstTs: now,
            outputTokens,
            inputTokens,
            wasActive: isActive,
            emaOutput,
            emaInput,
            emaTotal,
          });

          return {
            outputTokPerSec: round2(emaOutput),
            inputTokPerSec: round2(emaInput),
            totalTokPerSec: round2(emaTotal),
            source: 'mcp-delta',
          };
        }

        if (dt > maxDeltaMs) {
          // Stale gap: reset baseline and drop stale EMA
          setThreadSample(threadId, {
            modelId,
            ts: now,
            outputTokens,
            inputTokens,
            wasActive: isActive,
          });
          return undefined;
        }

        // Sub-500ms delta: keep earlier baseline so tokens accumulate across polls, return prior EMA if fresh
        setThreadSample(threadId, prev);
        return priorEma;
      }

      const freshEmaFields = hasFreshEma
        ? {
            lastBurstTs: prev.lastBurstTs,
            resetOnBurst: prev.resetOnBurst,
            emaOutput: prev.emaOutput,
            emaInput: prev.emaInput,
            emaTotal: prev.emaTotal,
          }
        : {};

      // No new output tokens on this poll (`dOut === 0`):
      // - While actively thinking/working/tool_use, keep `ts` frozen at the turn start / last
      //   token burst instead of dragging `ts` right up to the next batch `token_count`.
      if (isActive) {
        const nextTs = prev.wasActive ? prev.ts : now;
        setThreadSample(threadId, {
          modelId,
          ts: nextTs,
          outputTokens,
          inputTokens: prev.wasActive ? prev.inputTokens : inputTokens,
          wasActive: true,
          ...freshEmaFields,
          // Keep displaying the last speed until this turn produces its first sample.
          resetOnBurst: !prev.wasActive || prev.resetOnBurst,
        });
        return priorEma;
      }

      // Active -> idle transition with `dOut === 0`: hold `ts` across a short grace window
      // in case Codex emits `token_count` immediately after flipping `agent.state` to idle.
      if (prev.wasActive) {
        setThreadSample(threadId, {
          modelId,
          ts: prev.ts,
          outputTokens,
          inputTokens: prev.inputTokens,
          wasActive: false,
          endedActiveAtMs: now,
          ...freshEmaFields,
        });
        return priorEma;
      }

      if (
        prev.endedActiveAtMs !== undefined &&
        now - prev.endedActiveAtMs <= CODEX_ENDED_ACTIVE_GRACE_MS
      ) {
        setThreadSample(threadId, prev);
        return priorEma;
      }

      // Truly idle: advance baseline while keeping recent EMA steady
      setThreadSample(threadId, {
        modelId,
        ts: now,
        outputTokens,
        inputTokens,
        wasActive: false,
        ...freshEmaFields,
      });

      return priorEma;
    },

    clear(): void {
      threads.clear();
    },
  };
}

export interface CodexSessionTrackerOptions {
  maxEntries?: number;
}

export interface CodexSessionTracker {
  record(rawState: unknown, now?: number): CodexSessionStateInfo | undefined;
  clear(): void;
}

interface ThreadSessionSample {
  startedAt: number;
  turnStartedAt?: number;
  turnCount: number;
  isActive: boolean;
  lastContextTokens?: number;
  compactionCount: number;
}

function extractCodexContextTokens(
  thread: Record<string, unknown> | undefined,
): number | undefined {
  const usage = thread && isRecord(thread.usage) ? thread.usage : undefined;
  const context = usage && isRecord(usage.context) ? usage.context : undefined;
  const raw =
    typeof context?.used_tokens === 'number' && Number.isFinite(context.used_tokens)
      ? context.used_tokens
      : typeof context?.context_tokens === 'number' && Number.isFinite(context.context_tokens)
        ? context.context_tokens
        : undefined;
  return raw !== undefined && raw > 0 ? raw : undefined;
}

/**
 * Lightweight per-`thread.id` in-memory session clock, active turn timer, turn counter,
 * and context-drop compaction counter for the stateful Codex MCP server. Tracks `startedAt`
 * from first sight, increments `turnCount` whenever `thread.agent.state` transitions from
 * non-active into an active state, and increments `compactionCount` on `>40%` drops in
 * `thread.usage.context.used_tokens` (from `>= 1000` tokens, ignoring `<1%` transient glitches).
 */
export function createCodexSessionTracker(
  options?: CodexSessionTrackerOptions,
): CodexSessionTracker {
  const rawMaxEntries = options?.maxEntries;
  const maxEntries =
    typeof rawMaxEntries === 'number' && Number.isFinite(rawMaxEntries)
      ? Math.max(1, Math.floor(rawMaxEntries))
      : MAX_TRACKED_THREADS;

  const threads = new Map<string, ThreadSessionSample>();

  // Maintain true O(1) LRU order by deleting before re-inserting existing keys.
  const setThreadSession = (threadId: string, sample: ThreadSessionSample): void => {
    if (threads.has(threadId)) {
      threads.delete(threadId);
    } else if (threads.size >= maxEntries) {
      const oldestKey = threads.keys().next().value;
      if (oldestKey !== undefined) {
        threads.delete(oldestKey);
      }
    }
    threads.set(threadId, sample);
  };

  return {
    record(rawState: unknown, now: number = Date.now()): CodexSessionStateInfo | undefined {
      if (!isRecord(rawState)) {
        return undefined;
      }
      const thread = isRecord(rawState.thread) ? rawState.thread : undefined;
      const threadId = typeof thread?.id === 'string' && thread.id.trim() ? thread.id.trim() : '';
      if (!threadId) {
        return undefined;
      }

      const ts = Number.isFinite(now) ? now : Date.now();
      const agent = thread && isRecord(thread.agent) ? thread.agent : undefined;
      const agentState = typeof agent?.state === 'string' ? agent.state.trim().toLowerCase() : '';
      const active = isActiveCodexAgentState(agentState);

      const prev = threads.get(threadId);
      const startedAt = prev ? prev.startedAt : ts;
      let turnStartedAt = prev?.turnStartedAt;
      let turnCount = prev ? prev.turnCount : 0;
      let lastContextTokens = prev?.lastContextTokens;
      let compactionCount = prev ? prev.compactionCount : 0;

      if (active) {
        if (!prev?.isActive || turnStartedAt === undefined) {
          turnStartedAt = ts;
          turnCount += 1;
        }
      } else {
        turnStartedAt = undefined;
      }

      const contextTokens = extractCodexContextTokens(thread);
      if (contextTokens !== undefined) {
        if (
          lastContextTokens !== undefined &&
          lastContextTokens >= CODEX_MIN_COMPACTION_BASELINE_TOKENS
        ) {
          const glitchThreshold = Math.min(
            lastContextTokens * CODEX_GLITCH_MIN_RETAIN_RATIO,
            CODEX_GLITCH_MAX_TOKENS,
          );
          const isTinyGlitch = contextTokens < glitchThreshold;
          if (!isTinyGlitch) {
            const retainRatio = contextTokens / lastContextTokens;
            if (retainRatio < 1 - CODEX_COMPACTION_DROP_RATIO) {
              compactionCount += 1;
            }
            lastContextTokens = contextTokens;
          }
        } else {
          lastContextTokens = contextTokens;
        }
      }

      setThreadSession(threadId, {
        startedAt,
        ...(turnStartedAt !== undefined ? { turnStartedAt } : {}),
        turnCount,
        isActive: active,
        ...(lastContextTokens !== undefined ? { lastContextTokens } : {}),
        compactionCount,
      });

      const durationMs = Math.max(0, ts - startedAt);
      const turnDurationMs =
        active && turnStartedAt !== undefined ? Math.max(0, ts - turnStartedAt) : undefined;

      return {
        durationMs,
        ...(turnDurationMs !== undefined ? { turnDurationMs } : {}),
        ...(turnCount > 0 ? { turnCount } : {}),
        ...(compactionCount > 0 ? { compactionCount } : {}),
      };
    },

    clear(): void {
      threads.clear();
    },
  };
}

export interface CodexTtyProcessInfo {
  pid: number;
  tty: string;
}

export interface CodexWidthTrackerOptions {
  /** Cache TTL for `stty` / `tmux` width reads (default: 1500ms). */
  widthTtlMs?: number;
  /** Cache TTL for interactive `codex` TUI process discovery (default: 5_000ms). */
  discoveryTtlMs?: number;
  /** Maximum time to wait for cold discovery on the first poll (default: 350ms). */
  coldTimeoutMs?: number;
  /** Platform override for deterministic unit tests. */
  platform?: NodeJS.Platform;
  /** Environment override for deterministic unit tests. */
  env?: NodeJS.ProcessEnv;
  /** Clock override for deterministic unit tests. */
  now?: () => number;
  /** Injectable async probes for deterministic unit tests. */
  discoverCodexProcesses?: () => Promise<CodexTtyProcessInfo[]>;
  resolveProcessCwds?: (pids: number[]) => Promise<Map<number, string>>;
  readTtyWidth?: (ttyPath: string) => Promise<number | undefined>;
  probeTmuxPane?: (paneId: string) => Promise<number | undefined>;
}

export interface CodexWidthTracker {
  /**
   * Resolve the live raw terminal column width (before Codex footer chrome deduction)
   * of the interactive Codex TUI displaying `rawState` (matched by `thread.workspace.cwd`).
   * Returns `undefined` when no live terminal width can be detected.
   */
  resolveWidth(rawState: unknown): Promise<number | undefined>;
  clear(): void;
}

interface DiscoveredCodexProcess {
  pid: number;
  ttyPath: string;
  cwd?: string;
}

function execFileAsync(
  command: string,
  args: string[],
  timeoutMs: number,
): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      {
        encoding: 'utf8',
        timeout: timeoutMs,
        maxBuffer: 512 * 1024,
      },
      (err, stdout) => {
        if (err || typeof stdout !== 'string') {
          resolve(undefined);
          return;
        }
        resolve(stdout);
      },
    );
  });
}

function normalizeCwdPath(rawPath: string | undefined): string {
  if (!rawPath) {
    return '';
  }
  const trimmed = rawPath.trim();
  if (trimmed.length <= 1) {
    return trimmed;
  }
  return trimmed.replace(/\/+$/, '');
}

function normalizeTtyDevicePath(rawTty: string): string | undefined {
  const trimmed = rawTty.trim();
  if (
    !trimmed ||
    trimmed === '?' ||
    trimmed === '??' ||
    trimmed === '-' ||
    trimmed.includes('..') ||
    !SAFE_TTY_NAME_RE.test(trimmed)
  ) {
    return undefined;
  }
  return trimmed.startsWith('/dev/') ? trimmed : `/dev/${trimmed}`;
}

/**
 * Parse `ps -eo pid=,tty=,comm=` output for interactive `codex` TUI processes
 * attached to a real controlling TTY (ignoring detached `codex app-server` daemons).
 */
export function parseCodexPsTtyOutput(output: string): CodexTtyProcessInfo[] {
  const results: CodexTtyProcessInfo[] = [];
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }
    const match = /^(\d+)\s+(\S+)\s+(.+)$/.exec(line);
    if (!match) {
      continue;
    }
    const pid = Number.parseInt(match[1], 10);
    const tty = match[2];
    const comm = match[3].trim();
    if (!Number.isFinite(pid) || pid <= 0) {
      continue;
    }
    if (!normalizeTtyDevicePath(tty)) {
      continue;
    }
    if (!CODEX_COMM_RE.test(comm)) {
      continue;
    }
    results.push({ pid, tty });
  }
  return results;
}

/**
 * Parse `lsof -a -d cwd -Fpn -p <pids>` output into a `pid -> cwd` map.
 */
export function parseLsofCwdOutput(output: string): Map<number, string> {
  const cwds = new Map<number, string>();
  let currentPid: number | undefined;
  for (const rawLine of output.split(/\r?\n/)) {
    if (!rawLine) {
      continue;
    }
    if (rawLine.startsWith('p')) {
      const parsed = Number.parseInt(rawLine.slice(1), 10);
      currentPid = Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
    } else if (rawLine.startsWith('n') && currentPid !== undefined && rawLine.length > 1) {
      cwds.set(currentPid, rawLine.slice(1));
    }
  }
  return cwds;
}

function extractStateCwd(rawState: unknown): string {
  if (!isRecord(rawState)) {
    return '';
  }
  const thread = isRecord(rawState.thread) ? rawState.thread : undefined;
  const workspace = thread && isRecord(thread.workspace) ? thread.workspace : undefined;
  return typeof workspace?.cwd === 'string' ? normalizeCwdPath(workspace.cwd) : '';
}

function selectCandidateTtyPaths(processes: DiscoveredCodexProcess[], targetCwd: string): string[] {
  if (processes.length === 0) {
    return [];
  }
  if (processes.length === 1) {
    return [processes[0].ttyPath];
  }

  if (targetCwd) {
    const exact = processes.filter((p) => p.cwd && p.cwd === targetCwd);
    if (exact.length > 0) {
      return [...new Set(exact.map((p) => p.ttyPath))];
    }

    let bestScore = 0;
    let bestMatches: DiscoveredCodexProcess[] = [];
    for (const proc of processes) {
      if (!proc.cwd) {
        continue;
      }
      const isAncestor = targetCwd.startsWith(`${proc.cwd}/`);
      const isDescendant = proc.cwd.startsWith(`${targetCwd}/`);
      if (!isAncestor && !isDescendant) {
        continue;
      }
      const score = Math.min(proc.cwd.length, targetCwd.length);
      if (score > bestScore) {
        bestScore = score;
        bestMatches = [proc];
      } else if (score === bestScore) {
        bestMatches.push(proc);
      }
    }
    if (bestMatches.length > 0) {
      return [...new Set(bestMatches.map((p) => p.ttyPath))];
    }
  }

  return [...new Set(processes.map((p) => p.ttyPath))];
}

/**
 * Live async terminal width tracker for the stateful Codex MCP server.
 *
 * Because Codex CLI 0.173+ runs MCP statusline servers under the detached
 * `codex app-server --managed-daemon` (`tty = ??`), stdio and parent-PID TTY probes
 * cannot see the interactive TUI's dimensions. This tracker discovers interactive
 * `codex` TUI processes asynchronously, matches the active thread's `workspace.cwd`,
 * and reads the live PTY column count via `stty` (with short TTL caching and background
 * stale-while-revalidate refresh so Codex's 1s poll budget is never threatened).
 */
export function createCodexWidthTracker(options?: CodexWidthTrackerOptions): CodexWidthTracker {
  const widthTtlMs = Math.max(200, options?.widthTtlMs ?? DEFAULT_WIDTH_TTL_MS);
  const discoveryTtlMs = Math.max(widthTtlMs, options?.discoveryTtlMs ?? DEFAULT_DISCOVERY_TTL_MS);
  const coldTimeoutMs = Math.max(50, options?.coldTimeoutMs ?? DEFAULT_COLD_WIDTH_TIMEOUT_MS);
  const platform = options?.platform ?? process.platform;
  const env = options?.env ?? process.env;
  const getNow = options?.now ?? (() => Date.now());

  const discoverCodexProcesses =
    options?.discoverCodexProcesses ??
    (async (): Promise<CodexTtyProcessInfo[]> => {
      const psArgs =
        platform !== 'win32' && typeof process.getuid === 'function'
          ? ['-u', String(process.getuid()), '-o', 'pid=,tty=,comm=']
          : ['-eo', 'pid=,tty=,comm='];
      const out = await execFileAsync('ps', psArgs, SUBPROCESS_DISCOVERY_TIMEOUT_MS);
      return out ? parseCodexPsTtyOutput(out) : [];
    });

  const resolveProcessCwds =
    options?.resolveProcessCwds ??
    (async (pids: number[]): Promise<Map<number, string>> => {
      if (pids.length === 0) {
        return new Map();
      }
      if (platform === 'linux') {
        const result = new Map<number, string>();
        await Promise.all(
          pids.map(async (pid) => {
            try {
              const link = await fs.readlink(`/proc/${pid}/cwd`);
              if (link) {
                result.set(pid, link);
              }
            } catch {
              // Process exited or permission denied
            }
          }),
        );
        return result;
      }
      const out = await execFileAsync(
        'lsof',
        ['-a', '-d', 'cwd', '-Fpn', '-p', pids.join(',')],
        SUBPROCESS_DISCOVERY_TIMEOUT_MS,
      );
      return out ? parseLsofCwdOutput(out) : new Map();
    });

  const readTtyWidth =
    options?.readTtyWidth ??
    (async (ttyPath: string): Promise<number | undefined> => {
      const flag = platform === 'linux' ? '-F' : '-f';
      const out = await execFileAsync('stty', [flag, ttyPath, 'size'], SUBPROCESS_TTY_TIMEOUT_MS);
      return out ? parseSttySizeOutput(out) : undefined;
    });

  const probeTmuxPane =
    options?.probeTmuxPane ??
    (async (paneId: string): Promise<number | undefined> => {
      const out = await execFileAsync(
        'tmux',
        ['display-message', '-p', '-t', paneId, '#{pane_width}'],
        SUBPROCESS_TTY_TIMEOUT_MS,
      );
      return out ? parseTmuxPaneWidthOutput(out) : undefined;
    });

  let discovered: DiscoveredCodexProcess[] = [];
  let discoveredAt = 0;
  let inFlightDiscovery: Promise<void> | null = null;
  const ttyWidthCache = new Map<string, { cols: number; ts: number }>();
  let tmuxCache: { paneId: string; cols: number; ts: number } | undefined;

  const refreshDiscovery = (): Promise<void> => {
    if (inFlightDiscovery) {
      return inFlightDiscovery;
    }
    const work = (async () => {
      try {
        const rawProcs = await discoverCodexProcesses();
        const validProcs: Array<{ pid: number; ttyPath: string }> = [];
        for (const proc of rawProcs) {
          const ttyPath = normalizeTtyDevicePath(proc.tty);
          if (ttyPath) {
            validProcs.push({ pid: proc.pid, ttyPath });
          }
        }

        let cwdMap = new Map<number, string>();
        if (validProcs.length > 1) {
          try {
            cwdMap = await resolveProcessCwds(validProcs.map((p) => p.pid));
          } catch {
            cwdMap = new Map();
          }
        }

        discovered = validProcs.map((p) => {
          const rawCwd = cwdMap.get(p.pid);
          return {
            pid: p.pid,
            ttyPath: p.ttyPath,
            ...(rawCwd ? { cwd: normalizeCwdPath(rawCwd) } : {}),
          };
        });
        discoveredAt = getNow();

        const liveTtys = new Set(discovered.map((p) => p.ttyPath));
        for (const cachedTty of ttyWidthCache.keys()) {
          if (!liveTtys.has(cachedTty)) {
            ttyWidthCache.delete(cachedTty);
          }
        }
      } catch {
        discoveredAt = getNow();
      } finally {
        inFlightDiscovery = null;
      }
    })();

    inFlightDiscovery = work;
    return work;
  };

  const readCachedTtyWidth = async (ttyPath: string, now: number): Promise<number | undefined> => {
    const cached = ttyWidthCache.get(ttyPath);
    if (cached && now - cached.ts < widthTtlMs) {
      return cached.cols;
    }
    let cols: number | undefined;
    try {
      cols = await readTtyWidth(ttyPath);
    } catch {
      cols = undefined;
    }
    if (cols !== undefined && Number.isFinite(cols) && cols > 0 && cols <= 10000) {
      const floored = Math.floor(cols);
      ttyWidthCache.set(ttyPath, { cols: floored, ts: getNow() });
      return floored;
    }
    ttyWidthCache.delete(ttyPath);
    return undefined;
  };

  const resolveEnvTmuxWidth = async (now: number): Promise<number | undefined> => {
    const tmuxEnv = env.TMUX?.trim();
    const paneId = env.TMUX_PANE?.trim();
    if (!tmuxEnv || !paneId || !SAFE_TMUX_PANE_RE.test(paneId)) {
      return undefined;
    }
    if (tmuxCache && tmuxCache.paneId === paneId && now - tmuxCache.ts < widthTtlMs) {
      return tmuxCache.cols;
    }
    try {
      const cols = await probeTmuxPane(paneId);
      if (cols !== undefined && Number.isFinite(cols) && cols > 0 && cols <= 10000) {
        const floored = Math.floor(cols);
        tmuxCache = { paneId, cols: floored, ts: getNow() };
        return floored;
      }
    } catch {
      // ignore
    }
    return undefined;
  };

  const resolveEnvColumnsFallback = (): number | undefined => {
    const colsEnv = env.COLUMNS?.trim();
    if (colsEnv && /^\d+$/.test(colsEnv)) {
      const parsed = Number.parseInt(colsEnv, 10);
      if (Number.isFinite(parsed) && parsed > 0 && parsed <= 10000) {
        return parsed;
      }
    }
    return undefined;
  };

  return {
    async resolveWidth(rawState: unknown): Promise<number | undefined> {
      if (platform === 'win32') {
        return resolveEnvColumnsFallback();
      }

      const now = getNow();
      const isCold = discoveredAt === 0;
      const startMs = performance.now();
      // Warm polls allow one `stty`/`tmux` subprocess timeout (200ms) plus 50ms scheduling
      // headroom so cache misses finish cleanly without crowding the 700ms MCP render guard.
      const totalBudgetMs = isCold ? coldTimeoutMs : SUBPROCESS_TTY_TIMEOUT_MS + 50;
      const remainingBudgetMs = (): number =>
        Math.max(0, Math.floor(totalBudgetMs - (performance.now() - startMs)));

      if (isCold) {
        // Cold start: wait briefly for initial discovery so poll #1 fits cleanly.
        await runWithTimeout(() => refreshDiscovery(), coldTimeoutMs);
      } else if (now - discoveredAt >= discoveryTtlMs) {
        // Stale-while-revalidate: refresh process list in background without stalling this poll.
        void refreshDiscovery();
      }

      const targetCwd = extractStateCwd(rawState);
      const candidates = selectCandidateTtyPaths(discovered, targetCwd);

      if (candidates.length > 0) {
        const readAllWidths = (): Promise<Array<number | undefined>> =>
          Promise.all(candidates.map((ttyPath) => readCachedTtyWidth(ttyPath, now)));
        const ttyBudget = remainingBudgetMs();
        if (ttyBudget <= 0) {
          // Warm TTY width cache in background without exceeding this poll's budget.
          void readAllWidths();
          return resolveEnvColumnsFallback();
        }
        const ttyOutcome = await runWithTimeout(readAllWidths, ttyBudget);
        if (ttyOutcome.timedOut) {
          return resolveEnvColumnsFallback();
        }
        const widths = ttyOutcome.value.filter((w): w is number => w !== undefined);

        if (widths.length > 0) {
          // Conservative minimum when multiple Codex panes share a workspace so none wraps.
          return Math.min(...widths);
        }

        // Cached TTYs all failed `stty` (e.g. pane exited) -> force fresh discovery on next poll.
        discoveredAt = 0;
        void refreshDiscovery();
      }

      const tmuxBudget = remainingBudgetMs();
      if (tmuxBudget <= 0) {
        void resolveEnvTmuxWidth(now);
        return resolveEnvColumnsFallback();
      }
      const tmuxOutcome = await runWithTimeout(() => resolveEnvTmuxWidth(now), tmuxBudget);
      if (!tmuxOutcome.timedOut && tmuxOutcome.value !== undefined) {
        return tmuxOutcome.value;
      }

      // Fall back to inherited `COLUMNS` only when live TTY and `tmux` probing both fail.
      return resolveEnvColumnsFallback();
    },

    clear(): void {
      discovered = [];
      discoveredAt = 0;
      ttyWidthCache.clear();
      tmuxCache = undefined;
    },
  };
}

export type CodexRenderFn = (rawState: unknown) => CodexUiTree | Promise<CodexUiTree>;

export interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: JsonRpcError;
}

export interface CodexMcpHandlerOptions {
  name?: string;
  version?: string;
  /** Internal render guard timeout (clamped < 800ms so Codex's 1s timeout is never triggered). */
  renderTimeoutMs?: number;
}

export interface CodexMcpServerOptions extends CodexMcpHandlerOptions {
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  /** Maximum allowed UTF-8 byte length for a single newline-delimited JSON-RPC request line (default: 2 MiB). */
  maxLineBytes?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function runWithTimeout<T>(
  work: () => T | Promise<T>,
  timeoutMs: number,
): Promise<{ timedOut: false; value: T } | { timedOut: true }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const workPromise = Promise.resolve().then(work);
    // Avoid unhandled rejection if the timeout fires before `workPromise` rejects.
    workPromise.catch(() => {});

    const timeoutPromise = new Promise<{ timedOut: true }>((resolve) => {
      timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs);
      timer.unref?.();
    });

    const outcome = await Promise.race([
      workPromise.then((value) => ({ timedOut: false as const, value })),
      timeoutPromise,
    ]);
    return outcome;
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

function readThreadId(state: unknown): unknown {
  return isRecord(state) && isRecord(state.thread) ? state.thread.id : undefined;
}

function createCodexMcpHandlerInternal(
  renderFn: CodexRenderFn,
  options?: CodexMcpHandlerOptions,
  onGoodTree?: (tree: CodexUiTree, threadId: unknown) => void,
): (message: unknown, receivedAt?: number) => Promise<JsonRpcResponse | null> {
  const serverName = options?.name ?? DEFAULT_SERVER_NAME;
  const serverVersion = options?.version ?? DEFAULT_SERVER_VERSION;
  const renderTimeoutMs = Math.min(
    MAX_SAFE_RENDER_TIMEOUT_MS,
    Math.max(50, options?.renderTimeoutMs ?? DEFAULT_RENDER_TIMEOUT_MS),
  );

  let lastGoodTree: CodexUiTree = null;
  let lastGoodThread: unknown;
  let latestReadSeq = 0;
  let lastGoodSeq = 0;

  return async (
    message: unknown,
    receivedAt = performance.now(),
  ): Promise<JsonRpcResponse | null> => {
    if (!isRecord(message)) {
      return {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid Request' },
      };
    }

    const req = message as JsonRpcRequest;
    const isNotification = req.id === undefined;
    const id = req.id ?? null;
    const method = typeof req.method === 'string' ? req.method : '';

    if (!method) {
      if (isNotification) {
        return null;
      }
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32600, message: 'Invalid Request: missing method' },
      };
    }

    // Notifications require no response.
    if (method === 'notifications/initialized' || method.startsWith('notifications/')) {
      return null;
    }

    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: CODEX_PROTOCOL_VERSION,
          capabilities: {
            tools: {},
            resources: {},
          },
          serverInfo: {
            name: serverName,
            version: serverVersion,
          },
        },
      };
    }

    if (method === 'ping') {
      return {
        jsonrpc: '2.0',
        id,
        result: {},
      };
    }

    if (method === 'tools/list') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          tools: [
            {
              name: CODEX_TOOL_NAME,
              title: 'xstatusline',
              description: 'Unified multi-harness statusline provider for Codex CLI',
              inputSchema: {
                type: 'object',
                properties: {},
              },
              _meta: {
                'openai/ui': {
                  entrypoints: [
                    {
                      type: 'statusline',
                      resourceUri: CODEX_RESOURCE_URI,
                    },
                  ],
                },
              },
            },
          ],
        },
      };
    }

    if (method === 'tools/call') {
      const params = isRecord(req.params) ? req.params : {};
      const toolName = typeof params.name === 'string' ? params.name.trim() : '';
      if (!toolName) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: 'Invalid params: missing tool name' },
        };
      }
      if (toolName !== CODEX_TOOL_NAME) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: `Unknown tool: ${toolName}` },
        };
      }
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [
            {
              type: 'text',
              text: `The statusline resource is ${CODEX_RESOURCE_URI}`,
            },
          ],
        },
      };
    }

    if (method === 'resources/list') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          resources: [
            {
              name: 'footer',
              uri: CODEX_RESOURCE_URI,
              mimeType: 'application/json',
            },
          ],
        },
      };
    }

    if (method === 'resources/templates/list') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          resourceTemplates: [],
        },
      };
    }

    if (method === 'resources/read') {
      const params = isRecord(req.params) ? req.params : {};
      const uri = typeof params.uri === 'string' ? params.uri : '';
      if (uri !== CODEX_RESOURCE_URI) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: `Unknown resource URI: ${uri || '<empty>'}` },
        };
      }

      const meta = isRecord(params._meta) ? params._meta : undefined;
      const rawState = meta?.[CODEX_STATE_META_KEY];
      const threadId = readThreadId(rawState);
      const readSeq = ++latestReadSeq;

      const commitGoodTree = (value: CodexUiTree | undefined): CodexUiTree => {
        const nextTree: CodexUiTree = value ?? null;
        // Only update `lastGoodTree` if no newer poll has already committed a fresher tree.
        if (readSeq >= lastGoodSeq) {
          lastGoodTree = nextTree;
          lastGoodThread = threadId;
          lastGoodSeq = readSeq;
          onGoodTree?.(nextTree, threadId);
        }
        return nextTree;
      };

      let uiTree: CodexUiTree;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const renderPromise = Promise.resolve().then(() => renderFn(rawState));
        // Avoid unhandled rejection if the timeout fires before `renderPromise` rejects.
        renderPromise.catch(() => {});

        // Keep the cold-start budget for width discovery. Once warm, serve the previous
        // frame promptly and let slow probes refresh it for the next poll.
        const warm = lastGoodTree !== null && threadId === lastGoodThread;
        const budget =
          warm && options?.renderTimeoutMs === undefined ? WARM_RENDER_TIMEOUT_MS : renderTimeoutMs;
        // Serialized reads share their deadline with time already spent in the queue.
        const remainingMs = Math.max(0, budget - (performance.now() - receivedAt));
        const timeoutPromise = new Promise<{ timedOut: true }>((resolve) => {
          timer = setTimeout(() => resolve({ timedOut: true }), remainingMs);
          timer.unref?.();
        });

        const result = await Promise.race([
          renderPromise.then((value) => ({ timedOut: false as const, value })),
          timeoutPromise,
        ]);

        if (!result.timedOut) {
          uiTree = commitGoodTree(result.value);
        } else {
          // Attach a post-timeout continuation so a slow render still updates
          // `lastGoodTree` (guarded by `readSeq >= lastGoodSeq`) and `lastGoodReadText`
          // when it finishes, preventing permanently blank/frozen footers.
          void renderPromise.then(
            (lateValue) => {
              commitGoodTree(lateValue);
            },
            () => {},
          );
          uiTree = threadId === lastGoodThread ? lastGoodTree : null;
        }
      } catch {
        // Keep Codex polling alive on transient render errors by returning last-good tree or null.
        uiTree = threadId === lastGoodThread ? lastGoodTree : null;
      } finally {
        if (timer !== undefined) {
          clearTimeout(timer);
        }
      }

      return {
        jsonrpc: '2.0',
        id,
        result: {
          contents: [
            {
              uri: CODEX_RESOURCE_URI,
              mimeType: 'application/json',
              text: JSON.stringify(uiTree),
            },
          ],
        },
      };
    }

    if (isNotification) {
      return null;
    }

    return {
      jsonrpc: '2.0',
      id,
      error: {
        code: -32601,
        message: `Method not found: ${method}`,
      },
    };
  };
}

/**
 * Create a zero-dependency JSON-RPC 2.0 request handler implementing the
 * Codex CLI 0.173.0 MCP Statusline Provider protocol.
 */
export function createCodexMcpHandler(
  renderFn: CodexRenderFn,
  options?: CodexMcpHandlerOptions,
): (message: unknown) => Promise<JsonRpcResponse | null> {
  return createCodexMcpHandlerInternal(renderFn, options);
}

/**
 * Start a newline-delimited JSON-RPC 2.0 stdio MCP server for Codex CLI.
 * Enforces a bounded line buffer, serializes/coalesces overlapping `resources/read` polls,
 * and never writes non-protocol output to stdout.
 */
export function startCodexMcpServer(
  renderFn: CodexRenderFn,
  opts?: CodexMcpServerOptions,
): { stop: () => void; closed: Promise<void> } {
  const input = opts?.input ?? process.stdin;
  const output = opts?.output ?? process.stdout;
  const maxLineBytes = Math.max(256, opts?.maxLineBytes ?? MAX_JSONRPC_LINE_BYTES);
  let lastGoodReadText = 'null';
  let cachedThread: unknown;
  const handler = createCodexMcpHandlerInternal(renderFn, opts, (tree, threadId) => {
    try {
      lastGoodReadText = JSON.stringify(tree);
      cachedThread = threadId;
    } catch {
      // ignore serialization failure
    }
  });

  const inFlight = new Set<Promise<void>>();
  let stopped = false;
  let closedSettled = false;
  let activeReadRunning = false;
  let pendingRead: {
    receivedAt: number;
    parsed: unknown;
    requestId: string | number | null;
    isNotification: boolean;
  } | null = null;

  let lineChunks: Buffer[] = [];
  let lineBytes = 0;
  let discardUntilNewline = false;

  let resolveClosed!: () => void;
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });

  const writeResponse = (response: JsonRpcResponse): void => {
    if (stopped) {
      return;
    }
    try {
      output.write(`${JSON.stringify(response)}\n`);
    } catch {
      // Ignore EPIPE / closed stream errors on shutdown
    }
  };

  const trackTask = (task: Promise<void>): void => {
    inFlight.add(task);
    void task.finally(() => {
      inFlight.delete(task);
    });
  };

  const runSerializedReads = (initial: {
    receivedAt: number;
    parsed: unknown;
    requestId: string | number | null;
    isNotification: boolean;
  }): void => {
    activeReadRunning = true;
    const task = (async () => {
      let current: typeof initial | null = initial;
      while (current !== null && !stopped) {
        try {
          const response = await handler(current.parsed, current.receivedAt);
          if (response !== null) {
            writeResponse(response);
          }
        } catch {
          if (!current.isNotification) {
            writeResponse({
              jsonrpc: '2.0',
              id: current.requestId,
              error: { code: -32603, message: 'Internal error' },
            });
          }
        }
        current = pendingRead;
        pendingRead = null;
      }
      activeReadRunning = false;
    })();
    trackTask(task);
  };

  const handleLine = (rawLine: string): void => {
    if (stopped) {
      return;
    }
    const trimmed = rawLine.trim();
    if (!trimmed) {
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      writeResponse({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      });
      return;
    }

    const isNotification = isRecord(parsed) && parsed.id === undefined;
    const requestId =
      isRecord(parsed) && (typeof parsed.id === 'string' || typeof parsed.id === 'number')
        ? parsed.id
        : null;

    if (isRecord(parsed) && parsed.method === 'resources/read') {
      const entry = { parsed, requestId, isNotification, receivedAt: performance.now() };
      if (activeReadRunning) {
        if (pendingRead !== null && !pendingRead.isNotification) {
          const request = pendingRead.parsed;
          const params = isRecord(request) && isRecord(request.params) ? request.params : {};
          const meta = isRecord(params._meta) ? params._meta : {};
          const thread = readThreadId(meta[CODEX_STATE_META_KEY]);
          writeResponse({
            jsonrpc: '2.0',
            id: pendingRead.requestId,
            result: {
              contents: [
                {
                  uri: CODEX_RESOURCE_URI,
                  mimeType: 'application/json',
                  text: thread === cachedThread ? lastGoodReadText : 'null',
                },
              ],
            },
          });
        }
        pendingRead = entry;
      } else {
        runSerializedReads(entry);
      }
      return;
    }

    const task = handler(parsed)
      .then((response) => {
        if (response !== null) {
          writeResponse(response);
        }
      })
      .catch(() => {
        if (!isNotification) {
          writeResponse({
            jsonrpc: '2.0',
            id: requestId,
            error: { code: -32603, message: 'Internal error' },
          });
        }
      });

    trackTask(task);
  };

  const emitOversizedError = (): void => {
    writeResponse({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32600, message: 'Invalid Request: line exceeds maximum size' },
    });
  };

  const onInputData = (chunk: Buffer | string): void => {
    if (stopped) {
      return;
    }
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
    let offset = 0;

    while (offset < buf.length && !stopped) {
      const nlIdx = buf.indexOf(0x0a, offset);
      if (discardUntilNewline) {
        if (nlIdx === -1) {
          return;
        }
        discardUntilNewline = false;
        offset = nlIdx + 1;
        continue;
      }

      if (nlIdx === -1) {
        const rem = buf.subarray(offset);
        if (lineBytes + rem.length > maxLineBytes) {
          lineChunks = [];
          lineBytes = 0;
          discardUntilNewline = true;
          emitOversizedError();
          return;
        }
        lineChunks.push(rem);
        lineBytes += rem.length;
        return;
      }

      const segment = buf.subarray(offset, nlIdx);
      offset = nlIdx + 1;

      if (lineBytes + segment.length > maxLineBytes) {
        lineChunks = [];
        lineBytes = 0;
        emitOversizedError();
        continue;
      }

      const combined =
        lineChunks.length === 0
          ? segment
          : Buffer.concat([...lineChunks, segment], lineBytes + segment.length);
      lineChunks = [];
      lineBytes = 0;
      const decoded = combined.toString('utf8');
      handleLine(decoded.endsWith('\r') ? decoded.slice(0, -1) : decoded);
    }
  };

  const finalizeClose = (): void => {
    if (closedSettled) {
      return;
    }
    closedSettled = true;
    input.off('data', onInputData);
    input.off('end', onInputEnd);
    input.off('close', onInputEnd);
    input.off('error', onInputEnd);
    void Promise.allSettled([...inFlight]).then(() => {
      output.off('error', onOutputError);
      resolveClosed();
    });
  };

  const onInputEnd = (): void => {
    if (!stopped && !discardUntilNewline && lineBytes > 0) {
      const combined = Buffer.concat(lineChunks, lineBytes).toString('utf8');
      lineChunks = [];
      lineBytes = 0;
      handleLine(combined.endsWith('\r') ? combined.slice(0, -1) : combined);
    } else {
      lineChunks = [];
      lineBytes = 0;
    }
    finalizeClose();
  };

  const onOutputError = (): void => {
    // Gracefully stop on async EPIPE / broken stdout pipe instead of crashing Node.
    stop();
  };

  const stop = (): void => {
    if (stopped) {
      return;
    }
    stopped = true;
    pendingRead = null;
    lineChunks = [];
    lineBytes = 0;
    finalizeClose();
  };

  output.on('error', onOutputError);
  input.on('data', onInputData);
  input.once('end', onInputEnd);
  input.once('close', onInputEnd);
  input.once('error', onInputEnd);

  return { stop, closed };
}
