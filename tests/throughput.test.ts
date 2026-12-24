import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { createDefaultConfig } from '../src/config/defaults.js';
import { runPipeline } from '../src/core/pipeline.js';
import { selectSpeed, batchSpeed } from '../src/core/throughput.js';
import { createCodexSpeedTracker } from '../src/mcp/codex-server.js';
import { readCodexSpeed } from '../src/enrichers/codex-speed.js';

it('weights by time, counts only post-first-token intervals and keeps API and elapsed timings independent', () => {
  const batches = [
    {
      ms: 1000,
      apiMs: 2000,
      wallMs: 5000,
      input: 100,
      output: 101,
      firstToken: true,
      streamed: true,
    },
    {
      ms: 2000,
      apiMs: 3000,
      wallMs: 5000,
      input: 400,
      output: 401,
      firstToken: true,
      streamed: true,
    },
  ];
  expect(batchSpeed(batches, 'decode', 30, 'transcript')).toMatchObject({
    estimated: false,
    speed: { outputTokPerSec: 166.67, inputTokPerSec: 100, totalTokPerSec: 200.4 },
  });
  expect(batchSpeed(batches, 'decode', 1, 'transcript')?.speed.outputTokPerSec).toBe(200);
  expect(batchSpeed(batches, 'api', 30, 'transcript')?.speed.outputTokPerSec).toBe(100.4);
  expect(batchSpeed(batches, 'wall', 30, 'transcript')?.speed.outputTokPerSec).toBe(50.2);
});

it('resets Codex on a model change and accepts alternate counter fields', () => {
  const tracker = createCodexSpeedTracker();
  const poll = (model: string, out: number, t: number) =>
    tracker.record(
      {
        thread: {
          id: 'one',
          model: { id: model },
          usage: { total_token_usage: { output_tokens: out, input_tokens: out * 2 } },
        },
      },
      t,
    );
  poll('a', 0, 0);
  expect(poll('a', 200, 1000)?.inputTokPerSec).toBe(400);
  expect(poll('b', 200, 2000)).toBeUndefined();
  expect(poll('b', 250, 3000)?.outputTokPerSec).toBe(50);
});

it('preserves overlapping generation, respects reasoning before TTFT and corrects only the first response', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xsl-speed-events-'));
  try {
    const id = '00000000-0000-4000-8000-000000000002';
    const env = { CODEX_HOME: dir };
    fs.mkdirSync(path.join(dir, 'archived_sessions'));
    const file = path.join(dir, 'archived_sessions', 'rollout-test-' + id + '.jsonl');
    const event = (t: number, type: string, payload: object) =>
      fs.appendFileSync(
        file,
        JSON.stringify({ type, timestamp: new Date(t).toISOString(), payload }) + '\n',
      );
    const count = (t: number, total: number, delta: number) =>
      event(t, 'event_msg', {
        type: 'token_count',
        info: {
          total_token_usage: { output_tokens: total },
          last_token_usage: { input_tokens: 500, output_tokens: delta },
        },
      });
    event(0, 'event_msg', { type: 'task_started' });
    event(500, 'response_item', { type: 'function_call', call_id: 'a' });
    event(1500, 'event_msg', {
      type: 'item_completed',
      item: { type: 'Reasoning' },
      started_at_ms: 1000,
    });
    event(3000, 'token_usage_record', { thread_token_usage: { output_tokens: 200 } });
    event(4500, 'response_item', { type: 'function_call_output', call_id: 'a' });
    count(5000, 200, 200);
    event(5010, 'event_msg', { type: 'task_complete', time_to_first_token_ms: 1500 });
    const s = await readCodexSpeed(id, 200, 5100, env);
    expect(s?.outputTokPerSec).toBe(100);
    expect(selectSpeed(s, 'wall')?.speed.outputTokPerSec).toBe(40);
    expect(selectSpeed(s, 'api')).toBeUndefined();
    event(10000, 'event_msg', { type: 'task_started' });
    count(13000, 401, 201);
    count(14000, 501, 100);
    event(14010, 'event_msg', { type: 'task_complete', time_to_first_token_ms: 1000 });
    expect((await readCodexSpeed(id, 501, 15000, env))?.outputTokPerSec).toBe(100);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('keeps the API baseline through ledger lag and resets on a model change', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xsl-api-rate-'));
  try {
    const config = createDefaultConfig();
    config.lines = [
      [
        { type: 'token-speed', id: 'd', showEstimate: true },
        { type: 'token-speed', id: 'a', measurement: 'api' },
        { type: 'token-speed', id: 'w', measurement: 'wall' },
      ],
    ];
    const poll = (output: number, api: number, elapsed: number, model = 'a') =>
      runPipeline(
        {
          session_id: 'session',
          model: { id: model, display_name: model },
          cost: { total_api_duration_ms: api, total_duration_ms: elapsed },
          context_window: { total_input_tokens: 1000, total_output_tokens: output },
        },
        {
          config,
          harness: 'claude',
          cacheDir: dir,
          now: 1700000000000 + elapsed,
          terminalWidth: 140,
        },
      );
    await poll(100, 1000, 3000);
    await poll(100, 3000, 5000);
    const result = await poll(200, 3000, 13000);
    expect(result.plain).toMatch(/~50\.0 tok\/s.*50\.0 tok\/s.*10\.0 tok\/s/);
    expect((await poll(200, 3000, 13000, 'b')).plain).not.toContain('~50.0');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('renders cache-inclusive input, output, total and separate cache counters across all five hosts', async () => {
  const config = createDefaultConfig();
  config.iconStyle = 'none';
  config.lines = [
    (
      ['tokens-input', 'tokens-output', 'tokens-total', 'tokens-cached', 'tokens-cached'] as const
    ).map((type, i) => ({
      type,
      id: String(i),
      rawValue: true,
      scope: 'turn',
      mode: i === 3 ? 'read' : 'write',
    })),
  ];
  const usage = {
    input_tokens: 200,
    output_tokens: 50,
    cache_read_input_tokens: 300,
    cache_write_input_tokens: 100,
  };
  for (const harness of ['claude', 'agy', 'grok', 'codex', 'pi'] as const) {
    const result = await runPipeline(
      {
        context_window: { current_usage: usage },
        thread: { usage: { last: { ...usage, input_tokens: 600 } } },
      },
      { harness, config, skipEnrichers: true, terminalWidth: 150 },
    );
    expect(result.plain, harness).toMatch(/600\D+50\D+650\D+300\D+100/);
    expect(result.status.tokens?.total, harness).toBe(650);
  }
});

it('separates AGY model time, wall time, and unavailable API timing within one layout', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xsl-agy-interval-'));
  try {
    const file = path.join(dir, 'transcript.jsonl');
    const now = 1700000000000;
    fs.writeFileSync(
      file,
      [
        [0, 'USER_INPUT'],
        [0, 'PLANNER_RESPONSE'],
        [2000, 'GENERIC'],
        [10000, 'PLANNER_RESPONSE'],
        [12000, 'GENERIC'],
      ]
        .map(([t, type], step_index) =>
          JSON.stringify({
            type,
            step_index,
            created_at: new Date(now + Number(t)).toISOString(),
            ...(type === 'PLANNER_RESPONSE' ? { input_tokens: 500, output_tokens: 100 } : {}),
          }),
        )
        .join('\n') + '\n',
    );
    const config = createDefaultConfig();
    config.lines = [
      [
        { id: 'a', type: 'token-speed', measurement: 'decode', showEstimate: true },
        { id: 'b', type: 'token-speed', measurement: 'wall' },
        { id: 'c', type: 'token-speed', measurement: 'api' },
      ],
    ];
    const result = await runPipeline(
      { transcript_path: file, cwd: dir },
      { config, harness: 'agy', cacheDir: dir, terminalWidth: 140, now: now + 12000 },
    );
    expect(result.plain).toMatch(/~50\.0 tok\/s.*16\.7 tok\/s.*— tok\/s/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('matches session input plus output to total without adding cache twice or inheriting missing call counts', async () => {
  const config = createDefaultConfig();
  config.lines = [
    [
      { id: 'i', type: 'tokens-input' },
      { id: 'o', type: 'tokens-output' },
      { id: 't', type: 'tokens-total' },
      { id: 'turn', type: 'tokens-output', scope: 'turn' },
    ],
  ];
  const usage = {
    input_tokens: 200,
    output_tokens: 50,
    cache_read_input_tokens: 300,
    cache_write_input_tokens: 100,
  };
  for (const harness of ['pi', 'grok', 'codex'] as const) {
    const result = await runPipeline(
      {
        context_window: {
          total_input_tokens: 200,
          total_output_tokens: 50,
          total_cache_read_tokens: 300,
          total_cache_write_tokens: 100,
          session_usage: usage,
        },
        thread: { usage: { total: { ...usage, input_tokens: 600 } } },
      },
      { harness, config, terminalWidth: 150, skipEnrichers: true },
    );
    expect(result.plain, harness).toMatch(/in 600.*out 50.*tot 650.*out —/);
  }
});
