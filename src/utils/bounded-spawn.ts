import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';

export const DEFAULT_MAX_BUFFER_BYTES = 8 * 1024 * 1024;

export interface BoundedSpawnOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs: number;
  maxBufferBytes?: number;
  signal?: AbortSignal;
  onSpawn?: (pid: number) => void;
  onAbandon?: (pid: number) => void;
}

export interface BoundedSpawnResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  aborted: boolean;
  maxBufferExceeded: boolean;
  spawnError?: NodeJS.ErrnoException;
  childPid?: number;
  abandonedChildPids: number[];
}

export interface BoundedSpawnErrorInit {
  code?: string | number;
  killed?: boolean;
  signal?: NodeJS.Signals | null;
  stdout?: string;
  stderr?: string;
  timedOut?: boolean;
  aborted?: boolean;
  maxBufferExceeded?: boolean;
  abandonedChildPids?: number[];
  cause?: unknown;
}

export class BoundedSpawnError extends Error {
  code?: string | number;
  killed?: boolean;
  signal?: NodeJS.Signals | null;
  stdout?: string;
  stderr?: string;
  timedOut?: boolean;
  aborted?: boolean;
  maxBufferExceeded?: boolean;
  abandonedChildPids: number[];

  constructor(message: string, init: BoundedSpawnErrorInit = {}) {
    super(message, init.cause !== undefined ? { cause: init.cause } : undefined);
    this.name = 'BoundedSpawnError';
    if (init.code !== undefined) {
      this.code = init.code;
    }
    this.killed = init.killed ?? false;
    this.signal = init.signal ?? null;
    this.stdout = init.stdout ?? '';
    this.stderr = init.stderr ?? '';
    this.timedOut = init.timedOut ?? false;
    this.aborted = init.aborted ?? false;
    this.maxBufferExceeded = init.maxBufferExceeded ?? false;
    this.abandonedChildPids = init.abandonedChildPids ? [...init.abandonedChildPids] : [];
  }
}

/**
 * Send `signal` to the entire process group led by `child` on POSIX (`process.kill(-child.pid)`),
 * falling back to `child.kill(signal)` on error or on Windows. Never throws.
 */
export function killProcessGroup(child: ChildProcess, signal: NodeJS.Signals = 'SIGKILL'): void {
  const pid = child.pid;
  let signaledGroup = false;

  if (process.platform !== 'win32' && typeof pid === 'number' && Number.isInteger(pid) && pid > 0) {
    try {
      process.kill(-pid, signal);
      signaledGroup = true;
    } catch {
      // Group may already be gone or child was not a process group leader; fall back below.
    }
  }

  if (!signaledGroup) {
    try {
      child.kill(signal);
    } catch {
      // Ignore ESRCH / already-exited errors.
    }
  }
}

function toErrnoException(err: unknown): NodeJS.ErrnoException {
  if (err instanceof Error) {
    return err as NodeJS.ErrnoException;
  }
  return new Error(String(err)) as NodeJS.ErrnoException;
}

function resolveMaxBufferBytes(raw: number | undefined): number {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
    return Math.floor(raw);
  }
  return DEFAULT_MAX_BUFFER_BYTES;
}

function detachAndDestroyChild(child: ChildProcess): void {
  if (child.stdout) {
    child.stdout.removeAllListeners('data');
    child.stdout.removeAllListeners('end');
    child.stdout.removeAllListeners('close');
    child.stdout.removeAllListeners('error');
    child.stdout.on('error', () => {});
    try {
      child.stdout.destroy();
    } catch {
      // ignore destroy errors
    }
  }

  if (child.stderr) {
    child.stderr.removeAllListeners('data');
    child.stderr.removeAllListeners('end');
    child.stderr.removeAllListeners('close');
    child.stderr.removeAllListeners('error');
    child.stderr.on('error', () => {});
    try {
      child.stderr.destroy();
    } catch {
      // ignore destroy errors
    }
  }

  child.removeAllListeners('exit');
  child.removeAllListeners('close');
  child.removeAllListeners('error');
  child.on('error', () => {});

  try {
    child.unref();
  } catch {
    // ignore unref errors
  }
}

/**
 * Spawn a subprocess with strict timeout, output buffer, process-group SIGKILL, and AbortSignal
 * bounds. On timeout, abort, or maxBuffer exceeded, destroys stdio pipes and unrefs the child
 * immediately so uninterruptible (D-state) children can never hang the Node event loop.
 */
export function boundedSpawn(
  command: string,
  args: readonly string[],
  options: BoundedSpawnOptions,
): Promise<BoundedSpawnResult> {
  if (options.signal?.aborted) {
    return Promise.resolve({
      ok: false,
      stdout: '',
      stderr: '',
      exitCode: null,
      signal: null,
      timedOut: false,
      aborted: true,
      maxBufferExceeded: false,
      abandonedChildPids: [],
    });
  }

  const maxBufferBytes = resolveMaxBufferBytes(options.maxBufferBytes);

  return new Promise<BoundedSpawnResult>((resolve) => {
    const spawnOptions: SpawnOptions = {
      ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
      ...(options.env !== undefined ? { env: options.env } : {}),
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true,
    };

    let child: ChildProcess;
    try {
      child = spawn(command, args, spawnOptions);
    } catch (err) {
      resolve({
        ok: false,
        stdout: '',
        stderr: '',
        exitCode: null,
        signal: null,
        timedOut: false,
        aborted: false,
        maxBufferExceeded: false,
        spawnError: toErrnoException(err),
        abandonedChildPids: [],
      });
      return;
    }

    const childPid =
      typeof child.pid === 'number' && Number.isInteger(child.pid) && child.pid > 0
        ? child.pid
        : undefined;

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;
    let childExited = false;
    let lastExitCode: number | null = null;
    let lastExitSignal: NodeJS.Signals | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;

    const cleanupTriggers = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (options.signal && onAbort) {
        options.signal.removeEventListener('abort', onAbort);
        onAbort = undefined;
      }
    };

    const terminate = (reason: 'timeout' | 'abort' | 'maxBuffer'): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanupTriggers();

      killProcessGroup(child, 'SIGKILL');
      detachAndDestroyChild(child);

      const abandonedChildPids: number[] = [];
      if (childPid !== undefined && !childExited) {
        abandonedChildPids.push(childPid);
        try {
          options.onAbandon?.(childPid);
        } catch {
          // Never allow observer errors to disrupt bounded settlement.
        }
      }

      resolve({
        ok: false,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        exitCode: lastExitCode,
        signal: lastExitSignal ?? 'SIGKILL',
        timedOut: reason === 'timeout',
        aborted: reason === 'abort',
        maxBufferExceeded: reason === 'maxBuffer',
        ...(childPid !== undefined ? { childPid } : {}),
        abandonedChildPids,
      });
    };

    const appendChunk = (target: Buffer[], chunk: Buffer | string): void => {
      if (settled) {
        return;
      }
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (totalBytes + buf.length > maxBufferBytes) {
        const remaining = Math.max(0, maxBufferBytes - totalBytes);
        if (remaining > 0) {
          target.push(buf.subarray(0, remaining));
          totalBytes += remaining;
        }
        terminate('maxBuffer');
        return;
      }
      target.push(buf);
      totalBytes += buf.length;
    };

    if (child.stdout) {
      child.stdout.on('data', (chunk: Buffer | string) => appendChunk(stdoutChunks, chunk));
      child.stdout.on('error', () => {});
    }
    if (child.stderr) {
      child.stderr.on('data', (chunk: Buffer | string) => appendChunk(stderrChunks, chunk));
      child.stderr.on('error', () => {});
    }

    child.on('exit', (code, signal) => {
      childExited = true;
      lastExitCode = code;
      lastExitSignal = signal;
    });

    child.on('close', (code, signal) => {
      if (settled) {
        return;
      }
      settled = true;
      childExited = true;
      cleanupTriggers();

      const finalCode = code ?? lastExitCode;
      const finalSignal = signal ?? lastExitSignal;

      resolve({
        ok: finalCode === 0 && finalSignal === null,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        exitCode: finalCode,
        signal: finalSignal,
        timedOut: false,
        aborted: false,
        maxBufferExceeded: false,
        ...(childPid !== undefined ? { childPid } : {}),
        abandonedChildPids: [],
      });
    });

    child.on('error', (err: NodeJS.ErrnoException) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanupTriggers();
      detachAndDestroyChild(child);

      resolve({
        ok: false,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        exitCode: null,
        signal: null,
        timedOut: false,
        aborted: false,
        maxBufferExceeded: false,
        spawnError: err,
        ...(childPid !== undefined ? { childPid } : {}),
        abandonedChildPids: [],
      });
    });

    if (Number.isFinite(options.timeoutMs)) {
      timer = setTimeout(
        () => {
          terminate('timeout');
        },
        Math.max(0, options.timeoutMs),
      );
      timer.unref();
    }

    if (options.signal) {
      onAbort = () => {
        terminate('abort');
      };
      options.signal.addEventListener('abort', onAbort, { once: true });
    }

    if (childPid !== undefined) {
      try {
        options.onSpawn?.(childPid);
      } catch {
        // Never allow observer errors to leave child unmanaged.
      }
    }

    if (options.signal?.aborted) {
      terminate('abort');
    }
  });
}

function buildBoundedSpawnError(
  command: string,
  result: BoundedSpawnResult,
  options: BoundedSpawnOptions,
): BoundedSpawnError {
  const maxBufferBytes = resolveMaxBufferBytes(options.maxBufferBytes);

  if (result.timedOut) {
    return new BoundedSpawnError(`Command "${command}" timed out after ${options.timeoutMs}ms`, {
      code: 'ETIMEDOUT',
      killed: true,
      signal: result.signal ?? 'SIGKILL',
      stdout: result.stdout,
      stderr: result.stderr,
      timedOut: true,
      aborted: false,
      maxBufferExceeded: false,
      abandonedChildPids: result.abandonedChildPids,
    });
  }

  if (result.aborted) {
    return new BoundedSpawnError(`Command "${command}" was aborted`, {
      code: 'ABORT_ERR',
      killed: result.childPid !== undefined,
      signal: result.signal,
      stdout: result.stdout,
      stderr: result.stderr,
      timedOut: false,
      aborted: true,
      maxBufferExceeded: false,
      abandonedChildPids: result.abandonedChildPids,
    });
  }

  if (result.maxBufferExceeded) {
    return new BoundedSpawnError(
      `Command "${command}" exceeded maxBuffer of ${maxBufferBytes} bytes`,
      {
        code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
        killed: true,
        signal: result.signal ?? 'SIGKILL',
        stdout: result.stdout,
        stderr: result.stderr,
        timedOut: false,
        aborted: false,
        maxBufferExceeded: true,
        abandonedChildPids: result.abandonedChildPids,
      },
    );
  }

  if (result.spawnError) {
    return new BoundedSpawnError(
      result.spawnError.message || `Failed to spawn command "${command}"`,
      {
        code: result.spawnError.code,
        killed: false,
        signal: result.signal,
        stdout: result.stdout,
        stderr: result.stderr,
        timedOut: false,
        aborted: false,
        maxBufferExceeded: false,
        abandonedChildPids: result.abandonedChildPids,
        cause: result.spawnError,
      },
    );
  }

  const message =
    result.signal !== null
      ? `Command "${command}" terminated with signal ${result.signal}`
      : `Command "${command}" exited with code ${result.exitCode ?? 'unknown'}`;

  return new BoundedSpawnError(message, {
    ...(result.exitCode !== null ? { code: result.exitCode } : {}),
    killed: result.signal !== null,
    signal: result.signal,
    stdout: result.stdout,
    stderr: result.stderr,
    timedOut: false,
    aborted: false,
    maxBufferExceeded: false,
    abandonedChildPids: result.abandonedChildPids,
  });
}

/**
 * Convenience wrapper around `boundedSpawn` that resolves with `{ stdout, stderr, childPid }`
 * when the process exits cleanly (`ok === true`) and throws a populated `BoundedSpawnError`
 * otherwise.
 */
export async function boundedExecFile(
  command: string,
  args: readonly string[],
  options: BoundedSpawnOptions,
): Promise<{ stdout: string; stderr: string; childPid?: number }> {
  const result = await boundedSpawn(command, args, options);
  if (result.ok) {
    return {
      stdout: result.stdout,
      stderr: result.stderr,
      ...(result.childPid !== undefined ? { childPid: result.childPid } : {}),
    };
  }
  throw buildBoundedSpawnError(command, result, options);
}
