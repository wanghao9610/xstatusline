import { spawnSync } from 'node:child_process';

export const DEFAULT_CLIPBOARD_TIMEOUT_MS = 3000;
export const MAX_CLIPBOARD_BYTES = 2 * 1024 * 1024;

export interface ClipboardResult {
  ok: boolean;
  text?: string;
  tool?: string;
  error?: string;
}

export interface ClipboardProvider {
  read: () => ClipboardResult;
  write: (text: string) => ClipboardResult;
}

export interface ClipboardCommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

export type ClipboardRunner = (
  command: string,
  args: string[],
  options: { input?: string; env: NodeJS.ProcessEnv; timeoutMs: number },
) => ClipboardCommandResult;

export interface ClipboardOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  runner?: ClipboardRunner;
}

interface ClipboardCommandSpec {
  command: string;
  args: string[];
}

function defaultRunner(
  command: string,
  args: string[],
  options: { input?: string; env: NodeJS.ProcessEnv; timeoutMs: number },
): ClipboardCommandResult {
  // Clipboard writers such as X11 `xclip` and Wayland `wl-copy` fork a background selection
  // holder that inherits stdout/stderr FDs; ignoring stdout/stderr on writes prevents
  // `spawnSync` from blocking until `timeoutMs` (`ETIMEDOUT`) waiting for pipe EOF.
  const isWrite = options.input !== undefined;
  const result = spawnSync(command, args, {
    input: options.input,
    encoding: 'utf8',
    env: options.env,
    timeout: options.timeoutMs,
    maxBuffer: MAX_CLIPBOARD_BYTES,
    stdio: isWrite ? ['pipe', 'ignore', 'ignore'] : ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });

  return {
    status: result.status,
    stdout: typeof result.stdout === 'string' ? result.stdout : '',
    stderr: typeof result.stderr === 'string' ? result.stderr : '',
    error: result.error,
  };
}

function withUtf8Env(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const locale = env.LC_ALL || env.LC_CTYPE || env.LANG || '';
  if (/utf-?8/i.test(locale)) {
    return env;
  }
  return {
    ...env,
    LC_CTYPE: 'UTF-8',
    LANG: env.LANG || 'en_US.UTF-8',
  };
}

function getWriteCandidates(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): ClipboardCommandSpec[] {
  if (platform === 'darwin') {
    return [{ command: 'pbcopy', args: [] }];
  }
  if (platform === 'win32') {
    const psScript =
      '[Console]::InputEncoding = [System.Text.Encoding]::UTF8; [Console]::In.ReadToEnd() | Set-Clipboard';
    return [
      { command: 'pwsh', args: ['-NoProfile', '-NonInteractive', '-Command', psScript] },
      { command: 'powershell', args: ['-NoProfile', '-NonInteractive', '-Command', psScript] },
      { command: 'clip', args: [] },
    ];
  }

  const candidates: ClipboardCommandSpec[] = [];
  if (env.WAYLAND_DISPLAY) {
    candidates.push({ command: 'wl-copy', args: [] });
  }
  candidates.push(
    { command: 'xclip', args: ['-selection', 'clipboard'] },
    { command: 'xsel', args: ['--clipboard', '--input'] },
  );
  return candidates;
}

function getReadCandidates(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): ClipboardCommandSpec[] {
  if (platform === 'darwin') {
    return [{ command: 'pbpaste', args: [] }];
  }
  if (platform === 'win32') {
    const psScript =
      '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $v = Get-Clipboard -Raw; if ($null -ne $v) { [Console]::Write($v) }';
    return [
      { command: 'pwsh', args: ['-NoProfile', '-NonInteractive', '-Command', psScript] },
      { command: 'powershell', args: ['-NoProfile', '-NonInteractive', '-Command', psScript] },
    ];
  }

  const candidates: ClipboardCommandSpec[] = [];
  if (env.WAYLAND_DISPLAY) {
    candidates.push({ command: 'wl-paste', args: ['--no-newline'] });
  }
  candidates.push(
    { command: 'xclip', args: ['-selection', 'clipboard', '-o'] },
    { command: 'xsel', args: ['--clipboard', '--output'] },
  );
  return candidates;
}

function formatFailure(command: string, result: ClipboardCommandResult): string {
  if (result.error) {
    const errCode =
      'code' in result.error && typeof result.error.code === 'string'
        ? result.error.code
        : undefined;
    if (errCode === 'ENOENT') {
      return `${command}: not found`;
    }
    if (errCode === 'ETIMEDOUT') {
      return `${command}: timed out`;
    }
    if (errCode === 'ENOBUFS') {
      return `${command}: clipboard content exceeds maximum size (${MAX_CLIPBOARD_BYTES} bytes)`;
    }
    return `${command}: ${result.error.message}`;
  }

  const stderr = result.stderr.trim();
  if (stderr) {
    return `${command}: ${stderr}`;
  }
  return `${command}: exited with status ${result.status ?? 'unknown'}`;
}

/**
 * Read plain UTF-8 text from the system clipboard using native OS binaries.
 * Never throws; returns `{ ok: false, error }` when clipboard access is unavailable.
 */
export function readClipboard(options: ClipboardOptions = {}): ClipboardResult {
  const platform = options.platform ?? process.platform;
  const baseEnv = options.env ?? process.env;
  const env = platform === 'darwin' ? withUtf8Env(baseEnv) : baseEnv;
  const timeoutMs = options.timeoutMs ?? DEFAULT_CLIPBOARD_TIMEOUT_MS;
  const runner = options.runner ?? defaultRunner;

  const candidates = getReadCandidates(platform, env);
  const failures: string[] = [];

  for (const candidate of candidates) {
    let result: ClipboardCommandResult;
    try {
      result = runner(candidate.command, candidate.args, { env, timeoutMs });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      failures.push(`${candidate.command}: ${msg}`);
      continue;
    }

    if (!result.error && result.status === 0) {
      return {
        ok: true,
        text: result.stdout,
        tool: candidate.command,
      };
    }

    failures.push(formatFailure(candidate.command, result));
  }

  return {
    ok: false,
    error: `Clipboard read unavailable on ${platform} (${failures.join('; ')})`,
  };
}

/**
 * Write UTF-8 text to the system clipboard using native OS binaries.
 * Never throws; returns `{ ok: false, error }` when clipboard access is unavailable.
 */
export function writeClipboard(text: string, options: ClipboardOptions = {}): ClipboardResult {
  const byteLength = Buffer.byteLength(text, 'utf8');
  if (byteLength > MAX_CLIPBOARD_BYTES) {
    return {
      ok: false,
      error: `Clipboard payload (${byteLength} bytes) exceeds maximum size (${MAX_CLIPBOARD_BYTES} bytes).`,
    };
  }

  const platform = options.platform ?? process.platform;
  const baseEnv = options.env ?? process.env;
  const env = platform === 'darwin' ? withUtf8Env(baseEnv) : baseEnv;
  const timeoutMs = options.timeoutMs ?? DEFAULT_CLIPBOARD_TIMEOUT_MS;
  const runner = options.runner ?? defaultRunner;

  const candidates = getWriteCandidates(platform, env);
  const failures: string[] = [];

  for (const candidate of candidates) {
    let result: ClipboardCommandResult;
    try {
      result = runner(candidate.command, candidate.args, { input: text, env, timeoutMs });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      failures.push(`${candidate.command}: ${msg}`);
      continue;
    }

    if (!result.error && result.status === 0) {
      return {
        ok: true,
        tool: candidate.command,
      };
    }

    failures.push(formatFailure(candidate.command, result));
  }

  return {
    ok: false,
    error: `Clipboard write unavailable on ${platform} (${failures.join('; ')})`,
  };
}

/**
 * Create a reusable `ClipboardProvider` backed by the system clipboard (or injected options).
 */
export function createSystemClipboard(options: ClipboardOptions = {}): ClipboardProvider {
  return {
    read: () => readClipboard(options),
    write: (text: string) => writeClipboard(text, options),
  };
}
