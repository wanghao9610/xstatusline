import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import tty from 'node:tty';
import stringWidth from 'string-width';
import stripAnsi from 'strip-ansi';
import { readCache, writeCache } from '../enrichers/cache.js';
import { boundedExecFile } from '../utils/bounded-spawn.js';

/**
 * Matches ANSI escape sequences:
 * - CSI sequences: ESC [ ... final-byte
 * - OSC sequences (including OSC 8 hyperlinks): ESC ] ... (BEL | ST)
 * - 2-byte ESC sequences
 */
const ANSI_TOKEN_REGEX =
  /(\u001B\[[0-?]*[ -/]*[@-~]|\u001B\][^\u0007\u001B]*(?:\u0007|\u001B\\)|\u001B[@-Z\\-_])/g;

const OSC8_SEQUENCE_REGEX = /\u001B\]8;[^;\u0007\u001B]*;[^\u0007\u001B]*(?:\u0007|\u001B\\)/g;
const OSC8_OPEN_REGEX = /^\u001B\]8;[^;]*;.+?(?:\u0007|\u001B\\)$/;
const OSC8_CLOSE_REGEX = /^\u001B\]8;;(?:\u0007|\u001B\\)$/;
const SGR_REGEX = /^\u001B\[[0-9;:]*m$/;
const SGR_RESET_REGEX = /^\u001B\[0?m$/;
const SAFE_TTY_NAME_REGEX = /^(?:\/dev\/)?[A-Za-z0-9/_-]+$/;
const SAFE_TMUX_PANE_REGEX = /^%[0-9]+$/;
const MAX_TTY_PROBE_HOPS = 5;
const TTY_PROBE_TIMEOUT_MS = 250;
// Total wall-clock budget for the synchronous ancestor `ps`/`stty` walk, so a slow system
// cannot block the render for `MAX_TTY_PROBE_HOPS * 2 * TTY_PROBE_TIMEOUT_MS` (~2.5s).
const TTY_PROBE_TOTAL_BUDGET_MS = 400;
const MIN_TTY_PROBE_STEP_MS = 20;

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/**
 * Iterate over grapheme clusters in `text` so truncation never splits
 * surrogate pairs, combining marks, or ZWJ emoji sequences.
 */
export function* segmentGraphemes(text: string): Generator<string> {
  for (const { segment } of graphemeSegmenter.segment(text)) {
    yield segment;
  }
}

/**
 * Strip all ANSI CSI/OSC escape sequences (including OSC 8 hyperlinks).
 */
export function stripAnsiCodes(text: string): string {
  return stripAnsi(text);
}

/**
 * Strip only OSC 8 hyperlink sequences while preserving all SGR color/style codes.
 */
export function stripOsc8Codes(text: string): string {
  if (!text.includes('\u001B]8;')) {
    return text;
  }
  return text.replace(OSC8_SEQUENCE_REGEX, '');
}

/**
 * Measure terminal display width of a string, accurately handling
 * ANSI escapes, CJK double-width characters, Emoji grapheme clusters,
 * and Nerd Font / Powerline glyphs.
 */
export function displayWidth(text: string): number {
  if (text.length === 0) {
    return 0;
  }
  return stringWidth(text);
}

/**
 * Truncate a string (potentially containing ANSI SGR & OSC 8 codes) to fit
 * within `maxWidth` terminal columns, appending `ellipsis` when truncated
 * and properly closing any open OSC 8 hyperlink and SGR style state.
 */
export function truncateAnsi(text: string, maxWidth: number, ellipsis = '…'): string {
  if (maxWidth <= 0 || text.length === 0) {
    return '';
  }

  if (displayWidth(text) <= maxWidth) {
    return text;
  }

  const ellipsisWidth = displayWidth(ellipsis);
  if (maxWidth <= ellipsisWidth) {
    return slicePlainToWidth(ellipsis, maxWidth);
  }

  const budget = maxWidth - ellipsisWidth;
  let currentWidth = 0;
  let result = '';
  let hasActiveSgr = false;
  let hasOpenOsc8 = false;
  let truncated = false;

  ANSI_TOKEN_REGEX.lastIndex = 0;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  const consumePlainChunk = (chunk: string): boolean => {
    for (const { segment } of graphemeSegmenter.segment(chunk)) {
      const segWidth = displayWidth(segment);
      if (currentWidth + segWidth > budget) {
        return true;
      }
      result += segment;
      currentWidth += segWidth;
    }
    return false;
  };

  while ((match = ANSI_TOKEN_REGEX.exec(text)) !== null) {
    const plainChunk = text.slice(lastIndex, match.index);
    if (plainChunk.length > 0 && consumePlainChunk(plainChunk)) {
      truncated = true;
      break;
    }

    const seq = match[0];
    result += seq;

    if (SGR_REGEX.test(seq)) {
      hasActiveSgr = !SGR_RESET_REGEX.test(seq);
    } else if (OSC8_CLOSE_REGEX.test(seq)) {
      hasOpenOsc8 = false;
    } else if (OSC8_OPEN_REGEX.test(seq)) {
      hasOpenOsc8 = true;
    }

    lastIndex = match.index + seq.length;
  }

  if (!truncated && lastIndex < text.length) {
    const trailing = text.slice(lastIndex);
    if (consumePlainChunk(trailing)) {
      truncated = true;
    }
  }

  if (truncated) {
    // Close any open OSC 8 hyperlink *before* appending ellipsis so the
    // truncation marker is never absorbed into a dangling clickable link.
    if (hasOpenOsc8) {
      result += '\u001B]8;;\u0007';
      hasOpenOsc8 = false;
    }
    result += ellipsis;
  }

  // Always restore terminal state (hyperlink + SGR) when truncation cut off closers.
  if (hasOpenOsc8) {
    result += '\u001B]8;;\u0007';
  }
  if (hasActiveSgr) {
    result += '\u001B[0m';
  }

  return result;
}

function slicePlainToWidth(plain: string, maxWidth: number): string {
  let out = '';
  let w = 0;
  for (const { segment } of graphemeSegmenter.segment(plain)) {
    const sw = displayWidth(segment);
    if (w + sw > maxWidth) {
      break;
    }
    out += segment;
    w += sw;
  }
  return out;
}

function repeatToWidth(fillChar: string, columns: number): string {
  if (columns <= 0) {
    return '';
  }
  const unitWidth = Math.max(1, displayWidth(fillChar));
  const count = Math.floor(columns / unitWidth);
  const remainder = columns - count * unitWidth;
  return fillChar.repeat(count) + (remainder > 0 ? ' '.repeat(remainder) : '');
}

/**
 * Pad `text` on the right to reach `targetWidth` terminal columns.
 */
export function padRight(text: string, targetWidth: number, fillChar = ' '): string {
  const width = displayWidth(text);
  if (width >= targetWidth) {
    return text;
  }
  return text + repeatToWidth(fillChar, targetWidth - width);
}

/**
 * Pad `text` on the left to reach `targetWidth` terminal columns.
 */
export function padLeft(text: string, targetWidth: number, fillChar = ' '): string {
  const width = displayWidth(text);
  if (width >= targetWidth) {
    return text;
  }
  return repeatToWidth(fillChar, targetWidth - width) + text;
}

/**
 * Center `text` within `targetWidth` terminal columns.
 */
export function padCenter(text: string, targetWidth: number, fillChar = ' '): string {
  const width = displayWidth(text);
  if (width >= targetWidth) {
    return text;
  }
  const totalPad = targetWidth - width;
  const leftPad = Math.floor(totalPad / 2);
  const rightPad = totalPad - leftPad;
  return repeatToWidth(fillChar, leftPad) + text + repeatToWidth(fillChar, rightPad);
}

export interface FitToWidthOptions {
  align?: 'left' | 'right' | 'center';
  ellipsis?: string;
  pad?: boolean;
  fillChar?: string;
}

/**
 * Fit an ANSI string into `targetWidth` columns by truncating if too wide
 * and optionally padding if narrower.
 */
export function fitToWidth(
  text: string,
  targetWidth: number,
  options: FitToWidthOptions = {},
): string {
  const { align = 'left', ellipsis = '…', pad = false, fillChar = ' ' } = options;
  const fitted =
    displayWidth(text) > targetWidth ? truncateAnsi(text, targetWidth, ellipsis) : text;
  const fittedWidth = displayWidth(fitted);
  // Pad even after truncation when wide CJK/Emoji graphemes left 1 column slack.
  if (!pad || fittedWidth >= targetWidth) {
    return fitted;
  }
  if (align === 'right') {
    return padLeft(fitted, targetWidth, fillChar);
  }
  if (align === 'center') {
    return padCenter(fitted, targetWidth, fillChar);
  }
  return padRight(fitted, targetWidth, fillChar);
}

export interface ProbeLiveTerminalWidthOptions {
  platform?: NodeJS.Platform;
  startPpid?: number;
  maxHops?: number;
  env?: NodeJS.ProcessEnv;
  /** Skip tmux pane probing (e.g. when caller already probed tmux and it returned undefined). */
  skipTmuxProbe?: boolean;
  /** Injectable hooks for deterministic unit testing. */
  probeTmuxPane?: () => number | undefined;
  probeControllingTty?: () => number | undefined;
  readParentProcess?: (pid: number, timeoutMs: number) => string | undefined;
  readSttySize?: (devPath: string, flag: '-f' | '-F', timeoutMs: number) => string | undefined;
  /** Total budget (ms) for the ancestor `ps`/`stty` walk (default `TTY_PROBE_TOTAL_BUDGET_MS`). */
  totalBudgetMs?: number;
  /** Injectable monotonic clock (ms) for deterministic budget tests. */
  clock?: () => number;
}

export interface GetTerminalWidthOptions {
  /**
   * When true, probe tmux / controlling `/dev/tty` and ancestor TTYs if `COLUMNS` and stdio
   * `.columns` are unavailable. Defaults to `false` when a custom `env` object is passed
   * and `true` when reading live `process.env`.
   */
  probeTty?: boolean;
  /** Skip tmux pane probing inside `probeLiveTerminalWidth` to avoid redundant subprocess spawns. */
  skipTmuxProbe?: boolean;
}

/**
 * Parse single-integer pane width output from `tmux display-message -p -t <pane> '#{pane_width}'`.
 */
export function parseTmuxPaneWidthOutput(output: string): number | undefined {
  const trimmed = output.trim();
  if (!/^\d+$/.test(trimmed)) {
    return undefined;
  }
  const cols = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(cols) || cols <= 0 || cols > 10000) {
    return undefined;
  }
  return cols;
}

export interface TmuxWidthCacheOptions {
  ttlSeconds?: number;
  cacheDir?: string;
  now?: number;
}

const TMUX_WIDTH_CACHE_NAMESPACE = 'tmux-width';
const TMUX_PROBE_MAX_BUFFER_BYTES = 4096;

function resolveTmuxCacheTtlMs(cache?: TmuxWidthCacheOptions): number {
  const secs = cache?.ttlSeconds;
  if (typeof secs === 'number' && Number.isFinite(secs) && secs > 0) {
    return Math.max(1, Math.round(secs * 1000));
  }
  return 0;
}

/**
 * Probe the active tmux pane width when running inside tmux (`TMUX` and `TMUX_PANE` env vars).
 * Fast (250ms timeout), testable via optional `execFn`, optionally TTL-cached, and never throws.
 */
export function probeTmuxPaneWidth(
  env: NodeJS.ProcessEnv = process.env,
  execFn?: (paneId: string) => string | undefined,
  cache?: TmuxWidthCacheOptions,
): number | undefined {
  const tmuxEnv = env.TMUX?.trim();
  const paneId = env.TMUX_PANE?.trim();
  if (!tmuxEnv || !paneId || !SAFE_TMUX_PANE_REGEX.test(paneId)) {
    return undefined;
  }
  const cacheTtlMs = !execFn ? resolveTmuxCacheTtlMs(cache) : 0;
  const cacheKey = `${tmuxEnv}::${paneId}`;
  if (cacheTtlMs > 0) {
    const cached = readCache<number>(TMUX_WIDTH_CACHE_NAMESPACE, cacheKey, cacheTtlMs, {
      cacheDir: cache?.cacheDir,
      now: cache?.now,
    });
    if (typeof cached === 'number' && Number.isFinite(cached) && cached > 0 && cached <= 10000) {
      return Math.floor(cached);
    }
  }
  try {
    const execEnv =
      env === process.env || env.PATH !== undefined
        ? env
        : { ...(process.env.PATH !== undefined ? { PATH: process.env.PATH } : {}), ...env };
    const out = execFn
      ? execFn(paneId)
      : execFileSync('tmux', ['display-message', '-p', '-t', paneId, '#{pane_width}'], {
          encoding: 'utf8',
          env: execEnv,
          timeout: TTY_PROBE_TIMEOUT_MS,
          stdio: ['ignore', 'pipe', 'ignore'],
        });
    if (!out) {
      return undefined;
    }
    const cols = parseTmuxPaneWidthOutput(out);
    if (cols !== undefined && cacheTtlMs > 0) {
      writeCache(TMUX_WIDTH_CACHE_NAMESPACE, cacheKey, cols, cacheTtlMs, {
        cacheDir: cache?.cacheDir,
        now: cache?.now,
      });
    }
    return cols;
  } catch {
    return undefined;
  }
}

/**
 * Async variant of `probeTmuxPaneWidth` using `boundedExecFile` and optional TTL cache
 * keyed by `TMUX` socket + `TMUX_PANE`. Never throws.
 */
export async function probeTmuxPaneWidthAsync(
  env: NodeJS.ProcessEnv = process.env,
  options?: {
    timeoutMs?: number;
    execFn?: (paneId: string) => Promise<string | undefined>;
    cache?: TmuxWidthCacheOptions;
  },
): Promise<number | undefined> {
  const tmuxEnv = env.TMUX?.trim();
  const paneId = env.TMUX_PANE?.trim();
  if (!tmuxEnv || !paneId || !SAFE_TMUX_PANE_REGEX.test(paneId)) {
    return undefined;
  }
  const cacheTtlMs = !options?.execFn ? resolveTmuxCacheTtlMs(options?.cache) : 0;
  const cacheKey = `${tmuxEnv}::${paneId}`;
  if (cacheTtlMs > 0) {
    const cached = readCache<number>(TMUX_WIDTH_CACHE_NAMESPACE, cacheKey, cacheTtlMs, {
      cacheDir: options?.cache?.cacheDir,
      now: options?.cache?.now,
    });
    if (typeof cached === 'number' && Number.isFinite(cached) && cached > 0 && cached <= 10000) {
      return Math.floor(cached);
    }
  }
  try {
    const execEnv =
      env === process.env || env.PATH !== undefined
        ? env
        : { ...(process.env.PATH !== undefined ? { PATH: process.env.PATH } : {}), ...env };
    const timeoutMs =
      typeof options?.timeoutMs === 'number' &&
      Number.isFinite(options.timeoutMs) &&
      options.timeoutMs > 0
        ? Math.max(1, Math.floor(options.timeoutMs))
        : TTY_PROBE_TIMEOUT_MS;
    const out = options?.execFn
      ? await options.execFn(paneId)
      : (
          await boundedExecFile('tmux', ['display-message', '-p', '-t', paneId, '#{pane_width}'], {
            env: execEnv,
            timeoutMs,
            maxBufferBytes: TMUX_PROBE_MAX_BUFFER_BYTES,
          })
        ).stdout;
    if (!out) {
      return undefined;
    }
    const cols = parseTmuxPaneWidthOutput(out);
    if (cols !== undefined && cacheTtlMs > 0) {
      writeCache(TMUX_WIDTH_CACHE_NAMESPACE, cacheKey, cols, cacheTtlMs, {
        cacheDir: options?.cache?.cacheDir,
        now: options?.cache?.now,
      });
    }
    return cols;
  } catch {
    return undefined;
  }
}

/**
 * Parse `<rows> <cols>` output from `stty size` into a positive column count.
 */
export function parseSttySizeOutput(output: string): number | undefined {
  const trimmed = output.trim();
  if (!trimmed) {
    return undefined;
  }
  const parts = trimmed.split(/\s+/);
  if (parts.length < 2) {
    return undefined;
  }
  const cols = Number.parseInt(parts[1]!, 10);
  if (!Number.isFinite(cols) || cols <= 0 || cols > 10000) {
    return undefined;
  }
  return cols;
}

/**
 * Parse `ps -o ppid=,tty= -p <pid>` output into parent PID and optional sanitized TTY name.
 */
export function parsePsPpidTtyOutput(output: string): { ppid: number; tty?: string } | undefined {
  const trimmed = output.trim();
  if (!trimmed) {
    return undefined;
  }
  const parts = trimmed.split(/\s+/);
  if (parts.length < 1) {
    return undefined;
  }
  const ppid = Number.parseInt(parts[0]!, 10);
  if (!Number.isFinite(ppid) || ppid < 0) {
    return undefined;
  }
  const rawTty = parts[1];
  if (
    !rawTty ||
    rawTty === '?' ||
    rawTty === '??' ||
    rawTty === '-' ||
    rawTty.includes('..') ||
    !SAFE_TTY_NAME_REGEX.test(rawTty)
  ) {
    return { ppid };
  }
  return { ppid, tty: rawTty };
}

function defaultProbeControllingTty(): number | undefined {
  let fd: number | undefined;
  let stream: tty.WriteStream | undefined;
  try {
    fd = fs.openSync('/dev/tty', 'r');
    if (tty.isatty(fd)) {
      stream = new tty.WriteStream(fd);
      fd = undefined; // ownership transferred to WriteStream
      stream.on('error', () => {});
      const cols = stream.columns;
      if (typeof cols === 'number' && Number.isFinite(cols) && cols > 0) {
        return Math.floor(cols);
      }
    }
  } catch {
    // No controlling TTY available (common in piped hooks / headless CI)
  } finally {
    if (stream) {
      try {
        stream.destroy();
      } catch {
        // ignore
      }
    }
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
  return undefined;
}

function defaultReadParentProcess(pid: number, timeoutMs: number): string | undefined {
  try {
    return execFileSync('ps', ['-o', 'ppid=,tty=', '-p', String(pid)], {
      encoding: 'utf8',
      timeout: timeoutMs,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return undefined;
  }
}

function defaultReadSttySize(
  devPath: string,
  flag: '-f' | '-F',
  timeoutMs: number,
): string | undefined {
  try {
    return execFileSync('stty', [flag, devPath, 'size'], {
      encoding: 'utf8',
      timeout: timeoutMs,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return undefined;
  }
}

/**
 * Probe live terminal columns when stdio streams are piped (e.g. Claude Code / AGY hooks
 * where `isTTY === false` and `COLUMNS` is unset):
 * 1. Active tmux pane width (`tmux display-message -p -t $TMUX_PANE '#{pane_width}'`).
 * 2. Controlling POSIX TTY (`/dev/tty` via `tty.WriteStream`).
 * 3. Ancestor process TTY walk (`ps -o ppid=,tty=` up to 5 hops -> `stty -f/-F /dev/<tty> size`).
 * Fast and never throws.
 */
export function probeLiveTerminalWidth(
  options: ProbeLiveTerminalWidthOptions = {},
): number | undefined {
  const platform = options.platform ?? process.platform;
  if (platform === 'win32') {
    return undefined;
  }

  if (!options.skipTmuxProbe) {
    const probeTmux =
      options.probeTmuxPane ?? (() => probeTmuxPaneWidth(options.env ?? process.env));
    try {
      const tmuxCols = probeTmux();
      if (typeof tmuxCols === 'number' && Number.isFinite(tmuxCols) && tmuxCols > 0) {
        return Math.floor(tmuxCols);
      }
    } catch {
      // fall through to controlling TTY lookup
    }
  }

  const probeControllingTty = options.probeControllingTty ?? defaultProbeControllingTty;
  try {
    const directCols = probeControllingTty();
    if (typeof directCols === 'number' && Number.isFinite(directCols) && directCols > 0) {
      return Math.floor(directCols);
    }
  } catch {
    // fall through to parent-process TTY lookup
  }

  const readParentProcess = options.readParentProcess ?? defaultReadParentProcess;
  const readSttySize = options.readSttySize ?? defaultReadSttySize;
  const sttyFlag: '-f' | '-F' = platform === 'linux' ? '-F' : '-f';
  const maxHops = options.maxHops ?? MAX_TTY_PROBE_HOPS;

  const clock = options.clock ?? (() => performance.now());
  const totalBudgetMs = Math.max(0, options.totalBudgetMs ?? TTY_PROBE_TOTAL_BUDGET_MS);
  const deadline = clock() + totalBudgetMs;
  // Per-call timeout capped by the remaining walk budget; `undefined` once it is exhausted.
  const nextStepTimeoutMs = (): number | undefined => {
    const remaining = Math.floor(deadline - clock());
    return remaining >= MIN_TTY_PROBE_STEP_MS
      ? Math.min(TTY_PROBE_TIMEOUT_MS, remaining)
      : undefined;
  };

  let pid = options.startPpid ?? process.ppid;
  const visited = new Set<number>();

  for (let hop = 0; hop < maxHops && Number.isFinite(pid) && pid > 1; hop += 1) {
    if (visited.has(pid)) {
      break;
    }
    visited.add(pid);

    const psTimeoutMs = nextStepTimeoutMs();
    if (psTimeoutMs === undefined) {
      break;
    }
    let psOut: string | undefined;
    try {
      psOut = readParentProcess(pid, psTimeoutMs);
    } catch {
      break;
    }
    if (!psOut) {
      break;
    }

    const parsed = parsePsPpidTtyOutput(psOut);
    if (!parsed) {
      break;
    }

    if (parsed.tty) {
      const devPath = parsed.tty.startsWith('/dev/') ? parsed.tty : `/dev/${parsed.tty}`;
      const sttyTimeoutMs = nextStepTimeoutMs();
      if (sttyTimeoutMs === undefined) {
        break;
      }
      try {
        const sttyOut = readSttySize(devPath, sttyFlag, sttyTimeoutMs);
        if (sttyOut) {
          const cols = parseSttySizeOutput(sttyOut);
          if (cols !== undefined) {
            return cols;
          }
        }
      } catch {
        // continue walking upward if this TTY cannot be queried
      }
    }

    pid = parsed.ppid;
  }

  return undefined;
}

/**
 * Detect available terminal column width using:
 * `COLUMNS` env var -> `process.stderr.columns` -> `process.stdout.columns` ->
 * optional live probe (`tmux` pane width -> `/dev/tty` -> ancestor TTY `stty size`) -> fallback (120).
 */
export function getTerminalWidth(
  fallback = 120,
  env: NodeJS.ProcessEnv = process.env,
  options?: GetTerminalWidthOptions,
): number {
  const colsEnv = env.COLUMNS;
  if (colsEnv) {
    const parsed = Number.parseInt(colsEnv, 10);
    if (Number.isFinite(parsed) && parsed > 0 && parsed <= 10000) {
      return parsed;
    }
  }
  const isLiveEnv = env === process.env;
  if (isLiveEnv) {
    if (typeof process.stderr.columns === 'number' && process.stderr.columns > 0) {
      return process.stderr.columns;
    }
    if (typeof process.stdout.columns === 'number' && process.stdout.columns > 0) {
      return process.stdout.columns;
    }
  }
  const shouldProbe = options?.probeTty ?? isLiveEnv;
  if (shouldProbe) {
    const probed = probeLiveTerminalWidth({
      env,
      ...(options?.skipTmuxProbe ? { skipTmuxProbe: true } : {}),
    });
    if (probed !== undefined) {
      return probed;
    }
  }
  return fallback;
}

/**
 * Detect live terminal column width including `tmux` pane probing, controlling `/dev/tty`,
 * and ancestor-process TTY probing for piped hook subprocesses (e.g. Claude Code statusline).
 */
export function detectLiveTerminalWidth(fallback = 120): number {
  return getTerminalWidth(fallback, process.env, { probeTty: true });
}
