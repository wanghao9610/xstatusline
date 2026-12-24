import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { createDefaultConfig } from '../src/config/defaults.js';
import { runPipeline } from '../src/core/pipeline.js';
import { readCodexSpeed } from '../src/enrichers/codex-speed.js';

it('weights complete Codex batches by active duration and matches the current MCP counter', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'xsl-speed-'));
  try {
    const id = '00000000-0000-4000-8000-000000000001';
    const env = { CODEX_HOME: home };
    const dir = path.join(home, 'archived_sessions');
    fs.mkdirSync(dir);
    const file = path.join(dir, 'rollout-test-' + id + '.jsonl');
    const event = (ms: number, type: string, fields: Record<string, unknown> = {}) =>
      fs.appendFileSync(
        file,
        JSON.stringify({
          timestamp: new Date(ms).toISOString(),
          type: fields.call_id ? 'response_item' : 'event_msg',
          payload: { type, ...fields },
        }) + '\n',
      );
    const count = (t: number, total: number, delta: number) =>
      event(t, 'token_count', {
        info: {
          total_token_usage: { output_tokens: total },
          last_token_usage: { output_tokens: delta, input_tokens: delta * 2 },
        },
      });
    event(0, 'task_started');
    event(1000, 'function_call', { call_id: 'a' });
    event(2000, 'custom_tool_call', { call_id: 'b' });
    event(4000, 'function_call_output', { call_id: 'a' });
    event(5000, 'custom_tool_call_output', { call_id: 'b' });
    count(6000, 100, 100);
    count(6500, 100, 100);
    count(7000, 300, 200);
    // 300 tokens / (7s - 4s of overlapping tools).
    const config = createDefaultConfig();
    config.overrides.codex = { lines: [[{ id: 'speed', type: 'token-speed' }]] };
    const run = (output: number) =>
      runPipeline(
        { thread: { id, agent: { state: 'idle' }, usage: { total: { output_tokens: output } } } },
        {
          config,
          env,
          harness: 'codex',
          now: 7000,
          cacheDir: home,
          speed: { source: 'mcp-delta', outputTokPerSec: 42 },
        },
      );
    expect((await run(300)).status.speed).toEqual({
      source: 'transcript',
      outputTokPerSec: 100,
      inputTokPerSec: 200,
      totalTokPerSec: 300,
    });
    expect((await run(301)).status.speed?.outputTokPerSec).toBe(42);
    expect((await readCodexSpeed(id, 300, 7000, env, 1))?.outputTokPerSec).toBe(200);
    expect(await readCodexSpeed(id, 300, 307001, env)).toBeUndefined();
    event(40000, 'task_started');
    count(40300, 360, 60);
    expect((await readCodexSpeed(id, 360, 40300, env))?.outputTokPerSec).toBe(200);
    fs.appendFileSync(file, '{"partial":');
    expect((await readCodexSpeed(id, 360, 40300, env))?.outputTokPerSec).toBe(200);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
