import { recordClaudeHookEvent } from '../enrichers/claude-hooks.js';
import { readStreamToString } from './render-cmd.js';

const MAX_HOOK_STDIN_BYTES = 1024 * 1024;

export interface HookCommandOptions {
  stdin?: NodeJS.ReadableStream;
  cacheDir?: string;
  env?: NodeJS.ProcessEnv;
  now?: number;
}

/**
 * Silent Claude Code hook receiver (`xstatusline --hook` / `xstatusline hook`):
 * reads bounded stdin JSON, persists dispatchable `PreToolUse` (`Skill`) /
 * `UserPromptSubmit` events atomically, emits zero stdout, and always exits 0.
 */
export async function runHookCommand(options: HookCommandOptions = {}): Promise<number> {
  const stdin = options.stdin ?? process.stdin;

  try {
    const rawText = (await readStreamToString(stdin, MAX_HOOK_STDIN_BYTES)).trim();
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
