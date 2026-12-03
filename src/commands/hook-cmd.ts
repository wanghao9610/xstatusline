import { recordClaudeHookEvent } from '../enrichers/claude-hooks.js';

const MAX_HOOK_STDIN_BYTES = 1024 * 1024;

export interface HookCommandOptions {
  stdin?: NodeJS.ReadableStream;
  cacheDir?: string;
  env?: NodeJS.ProcessEnv;
  now?: number;
}

function readBoundedStdin(
  stream: NodeJS.ReadableStream,
  maxBytes: number = MAX_HOOK_STDIN_BYTES,
): Promise<string> {
  return new Promise<string>((resolve) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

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

    stream.on('data', onData);
    stream.once('end', finish);
    stream.once('close', finish);
    stream.once('error', finish);
  });
}

/**
 * Silent Claude Code hook receiver (`xstatusline --hook` / `xstatusline hook`):
 * reads bounded stdin JSON, persists dispatchable `PreToolUse` (`Skill`) /
 * `UserPromptSubmit` events atomically, emits zero stdout, and always exits 0.
 */
export async function runHookCommand(options: HookCommandOptions = {}): Promise<number> {
  const stdin = options.stdin ?? process.stdin;

  try {
    const rawText = (await readBoundedStdin(stdin)).trim();
    if (rawText.length === 0) {
      return 0;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      return 0;
    }

    recordClaudeHookEvent(parsed, {
      cacheDir: options.cacheDir,
      env: options.env,
      now: options.now,
    });
    return 0;
  } catch {
    return 0;
  }
}
