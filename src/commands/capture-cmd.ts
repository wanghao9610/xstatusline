import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getConfigDir } from '../config/defaults.js';
import type { StatuslineConfig } from '../config/schema.js';
import { loadConfigSafe } from '../config/store.js';
import { detectHarnessFromPayload } from '../core/detect.js';
import { runPipeline } from '../core/pipeline.js';
import type { HarnessId } from '../core/types.js';
import { readStreamToString } from './render-cmd.js';

export interface RedactOptions {
  homeDir?: string;
}

export interface SaveCaptureOptions {
  harness?: HarnessId;
  redact?: boolean;
  outDir?: string;
  homeDir?: string;
  now?: number;
}

export interface CaptureCommandOptions {
  harness?: HarnessId;
  redact?: boolean;
  outDir?: string;
  homeDir?: string;
  configPath?: string;
  width?: number;
  colorLevel?: 0 | 1 | 2 | 3;
  stdin?: NodeJS.ReadableStream;
  stdout?: NodeJS.WritableStream;
  config?: StatuslineConfig;
  skipEnrichers?: boolean;
  now?: number;
}

const EMAIL_KEY_REGEX = /(?:^|[_-])e?-?mail$|email$/i;
const SECRET_KEY_REGEX =
  /(?:^|[_-])(api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|id[_-]?token|session[_-]?token|oauth[_-]?token|jwt[_-]?token|bearer(?:[_-]?token)?|token|secret|password|passwd|private[_-]?key|signing[_-]?key|credential|cookie|authorization)$|(?:apiKey|accessToken|refreshToken|authToken|idToken|sessionToken|oauthToken|jwtToken|bearerToken|privateKey|secretKey|signingKey|clientSecret|authSecret|webhookSecret|userPassword|password)$/i;
const INLINE_EMAIL_REGEX = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const INLINE_SECRET_REGEX =
  /\b(?:sk-[A-Za-z0-9_-]{16,}|xai-[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{30,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})\b/g;
const INLINE_BEARER_REGEX = /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const INLINE_BASIC_AUTH_REGEX = /\bBasic\s+[A-Za-z0-9+/=]{8,}/gi;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function scrubString(text: string, homeDir: string): string {
  let out = text;

  if (homeDir && homeDir.length > 1) {
    const normalizedHome = homeDir.endsWith(path.sep) ? homeDir.slice(0, -1) : homeDir;
    if (normalizedHome.length > 1 && out.includes(normalizedHome)) {
      // Match only complete path prefixes so `/Users/dev` does not corrupt `/Users/developer`.
      const boundaryRegex = new RegExp(
        `${escapeRegExp(normalizedHome)}(?=$|[\\\\/\\s"'\\)\\],:;])`,
        'g',
      );
      out = out.replace(boundaryRegex, '~');
    }
  }

  out = out.replace(INLINE_EMAIL_REGEX, '[REDACTED_EMAIL]');
  out = out.replace(INLINE_SECRET_REGEX, '[REDACTED_KEY]');
  out = out.replace(INLINE_BEARER_REGEX, 'Bearer [REDACTED]');
  out = out.replace(INLINE_BASIC_AUTH_REGEX, 'Basic [REDACTED]');
  return out;
}

/**
 * Recursively redact emails, home directory prefixes, and credential tokens/keys
 * while preserving all numeric telemetry (token counts, costs, percentages).
 */
export function redactPayload(value: unknown, options: RedactOptions = {}): unknown {
  const homeDir = options.homeDir ?? os.homedir();

  const walk = (node: unknown, key?: string): unknown => {
    if (node === null || node === undefined) {
      return node;
    }

    if (typeof node === 'string') {
      if (key && EMAIL_KEY_REGEX.test(key)) {
        return '[REDACTED_EMAIL]';
      }
      if (key && SECRET_KEY_REGEX.test(key)) {
        return '[REDACTED]';
      }
      return scrubString(node, homeDir);
    }

    if (Array.isArray(node)) {
      return node.map((item) => walk(item));
    }

    if (typeof node === 'object') {
      const result: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        result[k] = walk(v, k);
      }
      return result;
    }

    return node;
  };

  return walk(value);
}

function formatCaptureTimestamp(now: number): string {
  const d = new Date(now);
  const pad = (n: number, len = 2) => String(n).padStart(len, '0');
  return [
    d.getUTCFullYear(),
    pad(d.getUTCMonth() + 1),
    pad(d.getUTCDate()),
    'T',
    pad(d.getUTCHours()),
    pad(d.getUTCMinutes()),
    pad(d.getUTCSeconds()),
    '-',
    pad(d.getUTCMilliseconds(), 3),
    'Z',
  ].join('');
}

export function saveCaptureSnapshot(payload: unknown, options: SaveCaptureOptions = {}): string {
  const now = options.now ?? Date.now();
  const harnessId = options.harness ?? detectHarnessFromPayload(payload);
  const outDir = options.outDir ?? path.join(getConfigDir(), 'captures');
  const redacted = Boolean(options.redact);
  const storedPayload = redacted ? redactPayload(payload, { homeDir: options.homeDir }) : payload;

  fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
  const suffix = crypto.randomBytes(3).toString('hex');
  const fileName = `${formatCaptureTimestamp(now)}-${harnessId}-${suffix}.json`;
  const filePath = path.join(outDir, fileName);

  const envelope = {
    capturedAt: new Date(now).toISOString(),
    harness: harnessId,
    redacted,
    payload: storedPayload,
  };

  fs.writeFileSync(filePath, `${JSON.stringify(envelope, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  return filePath;
}

/**
 * Capture proxy command: reads stdin JSON, saves a timestamped snapshot to
 * `~/.config/xstatusline/captures/` (or `outDir`), and passes through to live
 * ANSI statusline rendering on stdout.
 */
export async function runCaptureCommand(options: CaptureCommandOptions = {}): Promise<number> {
  const stdin = options.stdin ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;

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

    const detectedHarness = options.harness ?? detectHarnessFromPayload(parsed);

    try {
      saveCaptureSnapshot(parsed, {
        harness: detectedHarness,
        redact: options.redact,
        outDir: options.outDir,
        homeDir: options.homeDir,
        now: options.now,
      });
    } catch {
      // Never block statusline rendering if capture directory is unwritable
    }

    const config =
      options.config ??
      (options.configPath ? loadConfigSafe({ configPath: options.configPath }).config : undefined);

    const result = await runPipeline(parsed, {
      harness: detectedHarness,
      config,
      terminalWidth: options.width,
      colorLevel: options.colorLevel,
      skipEnrichers: options.skipEnrichers,
      now: options.now,
    });

    if (result.ansi.length > 0) {
      stdout.write(`${result.ansi}\n`);
    }
    return 0;
  } catch {
    return 0;
  }
}
