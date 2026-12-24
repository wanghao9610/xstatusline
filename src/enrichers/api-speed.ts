import { attachSpeedBatches, type SpeedBatch } from '../core/throughput.js';
import type { NormalizedStatusContext } from '../core/types.js';
import { readCache, writeCache } from './cache.js';

interface Counter {
  model?: string;
  input: number;
  output: number;
  api: number;
  elapsed?: number;
  batches: SpeedBatch[];
}
const TTL = 30 * 60_000;

/** CLI status commands run in separate processes. Compare only paired cumulative
 * counters; an API clock tick without a ledger change isn't a completed response. */
export function trackApiSpeed(status: NormalizedStatusContext, now: number, cacheDir?: string) {
  const { speed, session, tokens } = status;
  const api = session.apiDurationMs;
  if (
    !session.id ||
    !api ||
    !tokens ||
    speed?.source !== 'api-duration' ||
    (status.harness.id !== 'claude' && status.harness.id !== 'grok')
  )
    return;
  const input =
    tokens.total !== undefined && tokens.output !== undefined
      ? tokens.total - tokens.output
      : tokens.input;
  const output = tokens.output;
  if (
    input === undefined ||
    input < 0 ||
    output === undefined ||
    speed.outputTokPerSec === undefined ||
    Math.abs((output * 1000) / api - speed.outputTokPerSec) > 0.01
  )
    return;
  const key = status.harness.id + '-' + session.id;
  const options = { now, cacheDir };
  const model = status.model?.id ?? status.model?.displayName;
  const elapsed = session.durationMs;
  const prev = readCache<Counter>('api-speed', key, TTL, options);
  // A single full-session observation is useful before the first delta, but
  // must never be mixed into a subsequent rolling window.
  if (output > 0 && elapsed !== undefined && elapsed >= api) {
    attachSpeedBatches(speed, [{ ms: api, apiMs: api, wallMs: elapsed, input, output }]);
  }
  let batches: SpeedBatch[] = [];
  if (
    prev &&
    prev.model === model &&
    api >= prev.api &&
    input >= prev.input &&
    output >= prev.output &&
    Array.isArray(prev.batches)
  ) {
    batches = prev.batches;
    if (prev.output === output || prev.api === api) {
      if (batches.length) attachSpeedBatches(speed, batches);
      return;
    }
    const ms = api - prev.api;
    const wallMs =
      elapsed !== undefined && prev.elapsed !== undefined && elapsed - prev.elapsed >= ms
        ? elapsed - prev.elapsed
        : undefined;
    if ((output - prev.output) * 1000 <= 1500 * ms) {
      batches.push({
        input: input - prev.input,
        output: output - prev.output,
        ms,
        apiMs: ms,
        wallMs,
      });
      batches = batches.slice(-128);
    } else batches = [];
  }
  writeCache<Counter>(
    'api-speed',
    key,
    { model, input, output, api, elapsed, batches },
    TTL,
    options,
  );
  if (batches.length) attachSpeedBatches(speed, batches);
}
