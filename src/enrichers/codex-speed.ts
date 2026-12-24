import fs from 'node:fs/promises';
import { asNonNegNumber, isRecord } from '../adapters/shared.js';
import { attachSpeedBatches, batchSpeed, type SpeedBatch } from '../core/throughput.js';
import type { TokenSpeedInfo } from '../core/types.js';
import { resolveThreadRollout } from './codex-subagents.js';

const TAIL_BYTES = 512 * 1024;
const MAX_AGE_MS = 300_000;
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
  const batches: SpeedBatch[] = [];
  let turnStart: number | undefined;
  let responseStart: number | undefined;
  let responseEnd: number | undefined;
  let responseOutput: number | undefined;
  let model: string | undefined;
  let firstBatch: SpeedBatch | undefined;
  let firstEnd: number | undefined;
  let sawReasoning = false;
  let batchIndex = 0;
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
      start = turnStart = t;
      firstBatch = responseStart = responseEnd = responseOutput = undefined;
      batchIndex = 0;
      sawReasoning = false;
      pending.clear();
      waitMs = 0;
      batches.length = 0;
      continue;
    }
    if (
      event.type === 'event_msg' &&
      p.type === 'item_completed' &&
      isRecord(p.item) &&
      (p.item.type === 'Reasoning' || p.item.type === 'AgentMessage')
    ) {
      const began = asNonNegNumber(p.started_at_ms);
      if (began !== undefined && start !== undefined && began >= start && began <= t) {
        responseStart = Math.min(responseStart ?? began, began);
      }
      if (p.item.type === 'Reasoning' && batchIndex === 0) sawReasoning = true;
    }
    if (event.type === 'token_usage_record' && isRecord(p.thread_token_usage)) {
      if (typeof p.model === 'string') {
        if (model && model !== p.model) batches.length = 0;
        model = p.model;
      }
      responseOutput = asNonNegNumber(p.thread_token_usage.output_tokens);
      responseEnd = t;
    }
    // A turn TTFT identifies only the first response. It can start after reasoning,
    // so never subtract it from a timed item or a later response.
    if (
      p.type === 'task_complete' &&
      turnStart !== undefined &&
      firstBatch &&
      firstEnd !== undefined &&
      !sawReasoning &&
      typeof p.time_to_first_token_ms === 'number' &&
      p.time_to_first_token_ms > 0
    ) {
      const ms = firstEnd - turnStart - p.time_to_first_token_ms;
      if (
        ms >= 100 &&
        ms < firstBatch.ms &&
        firstBatch.output > 1 &&
        (firstBatch.output - 1) * 1000 <= 1500 * ms
      ) {
        firstBatch.ms = ms;
        firstBatch.firstToken = true;
      }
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
    const wallMs = start === undefined ? 0 : t - start;
    const matchedEnd =
      responseOutput === output && responseEnd !== undefined && responseEnd <= t
        ? responseEnd
        : undefined;
    // Prefer the response record over a delayed usage flush. Never remove
    // overlapping tool time from an observed model response interval.
    const end = matchedEnd ?? t;
    const activeMs =
      wallMs -
      waitMs -
      (pending.size && start !== undefined ? Math.max(0, t - Math.max(start, waitingSince)) : 0);
    const timedMs =
      responseStart !== undefined && (matchedEnd !== undefined || !waitMs)
        ? end - responseStart
        : 0;
    const delta = isRecord(last) ? asNonNegNumber(last.output_tokens) : undefined;
    const input = isRecord(last) ? asNonNegNumber(last.input_tokens) : undefined;
    const timed = timedMs >= 100 && delta !== undefined && delta * 1000 <= 1500 * timedMs;
    const ms = timed ? timedMs : activeMs;
    if (
      delta &&
      input !== undefined &&
      delta <= output &&
      (previous === undefined || output - previous === delta) &&
      ms > 0 &&
      ms <= MAX_AGE_MS &&
      delta * 1000 <= 1500 * ms
    ) {
      const batch = { ms, wallMs, output: delta, input };
      batches.push(batch);
      if (
        batchIndex === 0 &&
        !timed &&
        turnStart === start &&
        (!waitMs || matchedEnd !== undefined)
      ) {
        firstBatch = batch;
        firstEnd = end;
        if (isRecord(last) && Number(last.reasoning_output_tokens) > 0) sawReasoning = true;
      }
    } else {
      batches.length = 0;
    }
    start = t;
    previous = output;
    batchIndex++;
    responseStart = responseEnd = responseOutput = undefined;
    waitMs = 0;
  }
  if (previous !== expectedOutput || start === undefined) return undefined;
  const result = batchSpeed(batches, 'decode', windowSeconds, 'transcript');
  if (!result) return;
  return { at: start, speed: attachSpeedBatches(result.speed, batches) };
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
