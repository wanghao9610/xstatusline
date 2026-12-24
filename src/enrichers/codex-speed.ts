import fs from 'node:fs/promises';
import { asNonNegNumber, isRecord } from '../adapters/shared.js';
import type { TokenSpeedInfo } from '../core/types.js';
import { resolveThreadRollout } from './codex-subagents.js';

const TAIL_BYTES = 512 * 1024;
const MAX_AGE_MS = 300_000;
interface Batch {
  ms: number;
  output: number;
  input: number;
}

/** Use complete usage intervals only. Concurrent tools occupy one wall-clock interval. */
function rolloutSpeed(
  text: string,
  expectedOutput: number,
  windowSeconds = 30,
): Sample | undefined {
  let start: number | undefined;
  let previous: number | undefined;
  let waitingSince = 0;
  let waitMs = 0;
  const pending = new Set<string>();
  const batches: Batch[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      return undefined;
    }
    if (!isRecord(event) || !isRecord(event.payload) || typeof event.timestamp !== 'string')
      continue;
    const p = event.payload;
    const t = Date.parse(event.timestamp);
    if (!Number.isFinite(t)) continue;
    if (event.type === 'event_msg' && p.type === 'task_started') {
      start = t;
      pending.clear();
      waitMs = 0;
      batches.length = 0;
      continue;
    }
    if (event.type === 'response_item' && typeof p.call_id === 'string') {
      if (p.type === 'function_call' || p.type === 'custom_tool_call') {
        if (!pending.size) waitingSince = t;
        pending.add(p.call_id);
      } else if (p.type === 'function_call_output' || p.type === 'custom_tool_call_output') {
        if (pending.delete(p.call_id) && !pending.size && start !== undefined) {
          waitMs += Math.max(0, t - Math.max(start, waitingSince));
        }
      }
      continue;
    }
    if (event.type !== 'event_msg' || p.type !== 'token_count' || !isRecord(p.info)) continue;
    const total = p.info.total_token_usage;
    const last = p.info.last_token_usage;
    if (!isRecord(total)) continue;
    const output = asNonNegNumber(total.output_tokens);
    if (output === undefined || output === previous) continue;
    const ms =
      start === undefined
        ? 0
        : t - start - waitMs - (pending.size ? Math.max(0, t - Math.max(start, waitingSince)) : 0);
    const delta = isRecord(last) ? asNonNegNumber(last.output_tokens) : undefined;
    const input = isRecord(last) ? asNonNegNumber(last.input_tokens) : undefined;
    if (
      delta &&
      input !== undefined &&
      delta <= output &&
      (previous === undefined || output - previous === delta) &&
      ms > 0 &&
      ms <= MAX_AGE_MS &&
      delta * 1000 <= 1500 * ms
    ) {
      batches.push({ ms, output: delta, input });
    } else {
      batches.length = 0;
    }
    start = t;
    previous = output;
    waitMs = 0;
  }
  if (previous !== expectedOutput || start === undefined) return undefined;
  // Include the whole batch straddling the window boundary. Never infer per-token timing.
  let ms = 0,
    output = 0,
    input = 0;
  for (const batch of batches.reverse()) {
    ms += batch.ms;
    output += batch.output;
    input += batch.input;
    if (ms >= windowSeconds * 1000) break;
  }
  if (!ms) return undefined;
  const rate = (tokens: number) => Math.round((tokens * 100_000) / ms) / 100;
  return {
    at: start,
    speed: {
      outputTokPerSec: rate(output),
      inputTokPerSec: rate(input),
      totalTokPerSec: rate(output + input),
      source: 'transcript',
    },
  };
}

// Cache only computed rates. Never retain tool arguments or responses between renders.
interface Sample {
  at: number;
  speed: TokenSpeedInfo;
}
function fresh(sample: Sample | undefined, now: number) {
  if (sample && sample.at <= now && now - sample.at <= MAX_AGE_MS) return sample.speed;
}
const cache = new Map<string, { size: number; mtime: number; sample?: Sample }>();
export async function readCodexSpeed(
  id: string,
  output: number,
  now: number,
  env?: NodeJS.ProcessEnv,
  windowSeconds?: number,
) {
  try {
    const file = await resolveThreadRollout(id, { now, env });
    if (!file) return;
    const { size, mtimeMs } = await fs.stat(file);
    const key = JSON.stringify([file, output, windowSeconds]);
    const hit = cache.get(key);
    if (hit && hit.size === size && hit.mtime === mtimeMs) return fresh(hit.sample, now);
    const handle = await fs.open(file, 'r');
    try {
      const buf = Buffer.allocUnsafe(Math.min(size, TAIL_BYTES));
      const { bytesRead } = await handle.read(buf, 0, buf.length, size - buf.length);
      if (bytesRead !== buf.length) return;
      const first = size > buf.length ? buf.indexOf(10) + 1 : 0;
      const sample = rolloutSpeed(
        buf.toString('utf8', first, buf.lastIndexOf(10) + 1),
        output,
        windowSeconds,
      );
      if (cache.size >= 64) cache.clear();
      cache.set(key, { size, mtime: mtimeMs, sample });
      return fresh(sample, now);
    } finally {
      await handle.close();
    }
  } catch {
    return undefined;
  }
}
