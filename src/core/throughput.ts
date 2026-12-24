import type { TokenSpeedInfo } from './types.js';

export type Measurement = 'decode' | 'api' | 'wall';
export interface SpeedBatch {
  input: number;
  output: number;
  /** Best available model time. May still include request latency. */
  ms: number;
  apiMs?: number;
  wallMs?: number;
  /** Only true for directly observed first and last streaming deltas. */
  streamed?: boolean;
  /** The first token has already arrived at the start of this interval. */
  firstToken?: boolean;
}

// Keep timing evidence out of the serialized status and preserve the public speed shape.
const samples = new WeakMap<TokenSpeedInfo, readonly SpeedBatch[]>();
export function attachSpeedBatches(speed: TokenSpeedInfo, batches: readonly SpeedBatch[]) {
  samples.set(speed, batches);
  return speed;
}

export function batchSpeed(
  batches: readonly SpeedBatch[],
  measurement: Measurement,
  seconds: number,
  source: TokenSpeedInfo['source'],
) {
  let ms = 0,
    requestMs = 0,
    total = 0,
    input = 0,
    output = 0,
    streamed = true;
  for (let i = batches.length - 1; i >= 0; i--) {
    const batch = batches[i];
    if (
      !batch ||
      !Number.isFinite(batch.input) ||
      !Number.isFinite(batch.output) ||
      batch.input < 0 ||
      batch.output < 0
    )
      break;
    const duration =
      measurement === 'wall' ? batch.wallMs : measurement === 'api' ? batch.apiMs : batch.ms;
    if (!duration || duration < 0 || !Number.isFinite(duration)) break;
    ms += duration;
    // Stream intervals only describe output. Input and combined rates use the full request.
    requestMs += measurement === 'decode' ? (batch.apiMs ?? duration) : duration;
    total += batch.input + batch.output;
    input += batch.input;
    output += Math.max(0, batch.output - (measurement === 'decode' && batch.firstToken ? 1 : 0));
    streamed &&= batch.streamed === true;
    if (seconds > 0 && ms >= seconds * 1000) break;
  }
  if (ms < 100) return undefined;
  const rate = (value: number, elapsed: number) => Math.round((value * 100000) / elapsed) / 100;
  const speed: TokenSpeedInfo = {
    inputTokPerSec: rate(input, requestMs),
    outputTokPerSec: rate(output, ms),
    totalTokPerSec: rate(total, requestMs),
    source,
  };
  return { speed, estimated: measurement === 'decode' && !streamed };
}

export function selectSpeed(
  speed: TokenSpeedInfo | undefined,
  measurement: Measurement,
  seconds?: number,
) {
  if (!speed) return undefined;
  const batches = samples.get(speed);
  if (batches) {
    const result = batchSpeed(batches, measurement, seconds ?? 30, speed.source);
    if (result || measurement !== 'decode') return result;
  }
  if (measurement === 'wall' || (measurement === 'api' && speed.source !== 'api-duration'))
    return undefined;
  return { speed, estimated: measurement === 'decode' };
}
