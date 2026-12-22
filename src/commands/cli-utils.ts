import {
  HARNESS_IDS,
  PRIMARY_HARNESS_IDS,
  type HarnessId,
  type PrimaryHarnessId,
} from '../core/types.js';
import type { ClipboardProvider } from './clipboard.js';

export interface CommandIO {
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  isTTY?: boolean;
  isStdinTTY?: boolean;
  stdinText?: string;
  env?: NodeJS.ProcessEnv;
  clipboard?: ClipboardProvider;
}

export const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  cyan: '\x1b[36m',
} as const;

const HARNESS_SET = new Set<string>(HARNESS_IDS);
const PRIMARY_HARNESS_SET = new Set<string>(PRIMARY_HARNESS_IDS);

export const HARNESS_ALIASES: Record<string, HarnessId> = {
  claude: 'claude',
  'claude-code': 'claude',
  cc: 'claude',
  agy: 'agy',
  antigravity: 'agy',
  grok: 'grok',
  codex: 'codex',
  pi: 'pi',
  'pi-cli': 'pi',
  'pi-coding-agent': 'pi',
  generic: 'generic',
};

export const COLOR_LEVEL_MAP: Record<string, 0 | 1 | 2 | 3> = {
  none: 0,
  '0': 0,
  '16': 1,
  '1': 1,
  '256': 2,
  '2': 2,
  truecolor: 3,
  '3': 3,
};

/**
 * Determine whether CLI human-readable output should emit ANSI colors,
 * honoring `NO_COLOR`, `FORCE_COLOR` (including `0`), `TERM=dumb`, and TTY state.
 */
export function shouldUseColor(io?: CommandIO): boolean {
  const env = io?.env ?? process.env;
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== '') {
    return false;
  }
  const forceColor = env.FORCE_COLOR?.trim();
  if (forceColor !== undefined && forceColor !== '') {
    return forceColor !== '0';
  }
  if (env.TERM?.toLowerCase() === 'dumb') {
    return false;
  }
  return io?.isTTY ?? Boolean(process.stdout.isTTY);
}

/**
 * Detect an explicit color-level override from environment variables (`NO_COLOR`,
 * `FORCE_COLOR`, `TERM=dumb`). Returns `undefined` when env imposes no override.
 */
export function detectEnvColorOverride(
  env: NodeJS.ProcessEnv = process.env,
): (0 | 1 | 2 | 3) | undefined {
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== '') {
    return 0;
  }
  const forceColor = env.FORCE_COLOR?.trim();
  if (forceColor !== undefined && forceColor !== '') {
    if (forceColor === '0') return 0;
    if (forceColor === '1') return 1;
    if (forceColor === '2') return 2;
    return 3;
  }
  if (env.TERM?.toLowerCase() === 'dumb') {
    return 0;
  }
  return undefined;
}

/**
 * Detect full terminal ANSI color depth (`0..3`) from environment variables.
 */
export function detectEnvColorLevel(env: NodeJS.ProcessEnv = process.env): 0 | 1 | 2 | 3 {
  const override = detectEnvColorOverride(env);
  if (override !== undefined) {
    return override;
  }
  const colorTerm = env.COLORTERM?.toLowerCase();
  if (colorTerm === 'truecolor' || colorTerm === '24bit') {
    return 3;
  }
  const term = env.TERM?.toLowerCase();
  if (term?.includes('256color')) {
    return 2;
  }
  return 1;
}

export function paint(text: string, code: string, useColor: boolean): string {
  return useColor ? `${code}${text}${ANSI.reset}` : text;
}

/**
 * Parse a `--flag value` or `--flag=value` CLI option pair.
 */
export function readFlagValue(
  argv: string[],
  index: number,
  flagName: string,
): { value?: string; nextIndex: number; error?: string } {
  const token = argv[index]!;
  const eqIdx = token.indexOf('=');
  if (eqIdx >= 0) {
    const val = token.slice(eqIdx + 1);
    if (!val) {
      return { nextIndex: index, error: `Missing value for ${flagName}.` };
    }
    return { value: val, nextIndex: index };
  }
  const next = argv[index + 1];
  if (!next || next.startsWith('-')) {
    return { nextIndex: index, error: `Missing value for ${flagName}.` };
  }
  return { value: next, nextIndex: index + 1 };
}

export function parseHarnessId(raw: string): HarnessId | undefined {
  const lower = raw.trim().toLowerCase();
  if (Object.hasOwn(HARNESS_ALIASES, lower)) return HARNESS_ALIASES[lower];
  if (HARNESS_SET.has(lower)) return lower as HarnessId;
  return undefined;
}

export function parsePrimaryHarnessId(raw: string): PrimaryHarnessId | undefined {
  const parsed = parseHarnessId(raw);
  if (parsed && PRIMARY_HARNESS_SET.has(parsed)) {
    return parsed as PrimaryHarnessId;
  }
  return undefined;
}

export function parseColorLevelArg(raw: string): (0 | 1 | 2 | 3) | undefined {
  const key = raw.trim().toLowerCase();
  return Object.hasOwn(COLOR_LEVEL_MAP, key) ? COLOR_LEVEL_MAP[key] : undefined;
}

export function parsePositiveInt(
  raw: string,
  flagName: string,
): { value?: number; error?: string } {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return { error: `Invalid ${flagName} "${raw}". Expected a positive integer.` };
  }
  const n = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(n) || n <= 0) {
    return { error: `Invalid ${flagName} "${raw}". Expected a positive integer.` };
  }
  return { value: n };
}
