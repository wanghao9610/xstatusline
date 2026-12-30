import { execFileSync, spawn } from 'node:child_process';
import type { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { createCodexMcpRenderFn } from '../src/commands/mcp-cmd.js';
import { createDefaultConfig } from '../src/config/defaults.js';
import { runPipeline } from '../src/core/pipeline.js';
import { APP_VERSION } from '../src/core/version.js';
import {
  enrichCodexRolloutCompactions,
  uuidV7TimestampMs,
} from '../src/enrichers/codex-subagents.js';
import { codexAdapter } from '../src/adapters/codex.js';
import {
  CODEX_PROTOCOL_VERSION,
  CODEX_RESOURCE_URI,
  CODEX_STATE_META_KEY,
  CODEX_TOOL_NAME,
  createCodexMcpHandler,
  createCodexSessionTracker,
  createCodexSpeedTracker,
  createCodexWidthTracker,
  parseCodexPsTtyOutput,
  parseLsofCwdOutput,
  startCodexMcpServer,
  type JsonRpcResponse,
} from '../src/mcp/codex-server.js';
import { measureCodexUiTreeWidth } from '../src/render/codex-ui.js';

describe('Codex MCP Server robustness (src/mcp/codex-server.ts)', () => {
  it('exposes APP_VERSION in initialize serverInfo and rejects missing/unknown tools/call names', async () => {
    const handler = createCodexMcpHandler(() => 'ok');

    const initRes = await handler({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    expect(initRes?.result).toMatchObject({
      protocolVersion: CODEX_PROTOCOL_VERSION,
      serverInfo: {
        name: 'xstatusline',
        version: APP_VERSION,
      },
    });

    // Missing tool name returns -32602 instead of succeeding silently
    const missingName = await handler({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {},
    });
    expect(missingName?.error?.code).toBe(-32602);
    expect(missingName?.error?.message).toContain('missing tool name');

    // Empty whitespace tool name returns -32602
    const blankName = await handler({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: '   ' },
    });
    expect(blankName?.error?.code).toBe(-32602);

    // Unknown tool name returns -32602
    const wrongName = await handler({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'other-tool' },
    });
    expect(wrongName?.error?.code).toBe(-32602);

    // Valid tool name succeeds
    const validCall = await handler({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: CODEX_TOOL_NAME },
    });
    expect(validCall?.error).toBeUndefined();
  });

  it('prevents out-of-order concurrent resources/read completions from clobbering fresher lastGoodTree', async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    let callNum = 0;
    const handler = createCodexMcpHandler(
      async (rawState) => {
        callNum += 1;
        const label = (rawState as { label?: string } | undefined)?.label ?? 'unknown';
        if (callNum === 1) {
          await firstGate;
          return `STALE-${label}`;
        }
        if (callNum === 2) {
          return `FRESH-${label}`;
        }
        throw new Error('transient error on poll 3');
      },
      { renderTimeoutMs: 500 },
    );

    const req1Promise = handler({
      jsonrpc: '2.0',
      id: 1,
      method: 'resources/read',
      params: { uri: CODEX_RESOURCE_URI, _meta: { [CODEX_STATE_META_KEY]: { label: 'V1' } } },
    });

    const req2Res = await handler({
      jsonrpc: '2.0',
      id: 2,
      method: 'resources/read',
      params: { uri: CODEX_RESOURCE_URI, _meta: { [CODEX_STATE_META_KEY]: { label: 'V2' } } },
    });
    expect((req2Res?.result as { contents: Array<{ text: string }> }).contents[0].text).toBe(
      JSON.stringify('FRESH-V2'),
    );

    // Now poll #1 finishes AFTER poll #2 — it must NOT overwrite `lastGoodTree`!
    releaseFirst();
    const req1Res = await req1Promise;
    expect((req1Res?.result as { contents: Array<{ text: string }> }).contents[0].text).toBe(
      JSON.stringify('STALE-V1'),
    );

    // Poll #3 throws and falls back to `lastGoodTree` -> must still be FRESH-V2, NOT STALE-V1!
    const req3Res = await handler({
      jsonrpc: '2.0',
      id: 3,
      method: 'resources/read',
      params: { uri: CODEX_RESOURCE_URI, _meta: { [CODEX_STATE_META_KEY]: { label: 'V3' } } },
    });
    expect((req3Res?.result as { contents: Array<{ text: string }> }).contents[0].text).toBe(
      JSON.stringify('FRESH-V2'),
    );
  });

  it('handles async output EPIPE error gracefully without throwing uncaught exceptions', async () => {
    const input = new PassThrough();
    const output = new Writable({
      write(_chunk, _enc, cb) {
        cb();
      },
    });

    const server = startCodexMcpServer(() => 'ok', { input, output });
    // Simulate broken stdout pipe
    (output as EventEmitter).emit(
      'error',
      Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }),
    );
    await server.closed;
    expect(output.listenerCount('error')).toBe(0);
  });

  it('preserves request id on JSON-RPC parse/method errors over stdio', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    let rawOut = '';
    output.setEncoding('utf8');
    output.on('data', (chunk: string) => {
      rawOut += chunk;
    });

    const server = startCodexMcpServer(() => 'ok', { input, output });
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 'req-42', method: 'no/such/method' })}\n`);
    input.end();
    await server.closed;

    const responses = rawOut
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as JsonRpcResponse);
    expect(responses).toHaveLength(1);
    expect(responses[0]?.id).toBe('req-42');
    expect(responses[0]?.error?.code).toBe(-32601);
  });

  it('answers reads while synchronous config I/O stalls and recovers after the stall', async () => {
    const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xsl-worker-'));
    const config = path.join(dir, 'settings.json');
    const gate = path.join(dir, 'block');
    const hook = path.join(dir, 'stall.cjs');
    fs.writeFileSync(config, JSON.stringify(createDefaultConfig()));
    fs.writeFileSync(
      hook,
      `
      const fs = require('node:fs');
      const stat = fs.statSync;
      fs.statSync = function(file, ...args) {
        if (file === ${JSON.stringify(config)} && fs.existsSync(${JSON.stringify(gate)})) {
          fs.writeFileSync(${JSON.stringify(gate + '.started')}, '');
          const end = Date.now() + 5000;
          while (Date.now() < end && fs.existsSync(${JSON.stringify(gate)}))
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
        }
        return stat.call(this, file, ...args);
      };
    `,
    );
    const child = spawn(process.execPath, [
      '--require',
      hook,
      cli,
      'mcp',
      '--harness',
      'codex',
      '--config',
      config,
      '--no-enrich',
    ]);
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const read = async (id: number, thread = 'A') => {
      child.stdin.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id,
          method: 'resources/read',
          params: {
            uri: CODEX_RESOURCE_URI,
            _meta: { [CODEX_STATE_META_KEY]: { thread: { id: thread, model: { id: 'gpt-5' } } } },
          },
        }) + '\n',
      );
      const response = JSON.parse((await lines.next()).value);
      expect(response.id).toBe(id);
      return response.result.contents[0].text;
    };
    try {
      const first = await read(1);
      expect(first).not.toBe('null');
      fs.writeFileSync(gate, '');
      const start = performance.now();
      expect(await read(2)).toBe(first);
      expect(fs.existsSync(gate + '.started')).toBe(true);
      expect(await read(3, 'B')).toBe('null');
      expect(performance.now() - start).toBeLessThan(1000);
      fs.unlinkSync(gate);
      await vi.waitFor(async () => expect(await read(4, 'B')).not.toBe('null'), { timeout: 3000 });
    } finally {
      child.kill();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 12000);

  it('serves a warm frame promptly, then publishes the late refresh', async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const handler = createCodexMcpHandler(async () => {
        if (++calls === 1) return 'first';
        if (calls === 2) {
          await new Promise((resolve) => setTimeout(resolve, 450));
          return 'updated';
        }
        throw new Error('probe failed');
      });
      const read = (id: number) =>
        handler({
          jsonrpc: '2.0',
          id,
          method: 'resources/read',
          params: {
            uri: CODEX_RESOURCE_URI,
            _meta: { [CODEX_STATE_META_KEY]: { thread: { id: 'A' } } },
          },
        });
      await read(1);
      const response = vi.fn();
      void read(2).then(response);
      await vi.advanceTimersByTimeAsync(160);
      expect(response).toHaveBeenCalledTimes(1);
      expect(response.mock.calls[0][0].result.contents[0].text).toBe('"first"');
      await vi.advanceTimersByTimeAsync(300);
      expect((await read(3))?.result).toMatchObject({ contents: [{ text: '"updated"' }] });
    } finally {
      vi.useRealTimers();
    }
  });

  it('counts queue time against the read timeout', async () => {
    vi.useFakeTimers();
    const input = new PassThrough();
    const output = new PassThrough();
    const replies: number[] = [];
    output.on('data', (chunk: Buffer) => replies.push(JSON.parse(chunk.toString()).id));
    const server = startCodexMcpServer(
      async () => {
        await new Promise((resolve) => setTimeout(resolve, 400));
        return 'tree';
      },
      { input, output, renderTimeoutMs: 500 },
    );
    try {
      for (const id of [1, 2]) {
        input.write(
          JSON.stringify({
            jsonrpc: '2.0',
            method: 'resources/read',
            id,
            params: { uri: CODEX_RESOURCE_URI },
          }) + '\n',
        );
      }
      await vi.advanceTimersByTimeAsync(510);
      expect(replies).toEqual([1, 2]);
    } finally {
      server.stop();
      vi.useRealTimers();
    }
  });

  it('rejects oversized JSON-RPC lines cleanly and serializes/coalesces overlapping resources/read polls', async () => {
    // 1. Oversized line exceeds maxLineBytes -> emits -32600 error, then processes next valid line cleanly
    const input1 = new PassThrough();
    const output1 = new PassThrough();
    let rawOut1 = '';
    output1.setEncoding('utf8');
    output1.on('data', (chunk: string) => {
      rawOut1 += chunk;
    });

    const server1 = startCodexMcpServer(() => 'ok', {
      input: input1,
      output: output1,
      maxLineBytes: 300,
    });
    input1.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', pad: 'a'.repeat(400) })}\n`,
    );
    input1.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' })}\n`);
    input1.end();
    await server1.closed;

    const res1 = rawOut1
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as JsonRpcResponse);
    expect(res1).toHaveLength(2);
    expect(res1[0]?.error?.code).toBe(-32600);
    expect(res1[1]?.id).toBe(2);
    expect(res1[1]?.result).toEqual({});

    // 2. Overlapping resources/read bursts serialize active render and coalesce superseded queued polls
    let activeConcurrency = 0;
    let maxConcurrency = 0;
    let renderCalls = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const input2 = new PassThrough();
    const output2 = new PassThrough();
    let rawOut2 = '';
    output2.setEncoding('utf8');
    output2.on('data', (chunk: string) => {
      rawOut2 += chunk;
    });

    const server2 = startCodexMcpServer(
      async (rawState) => {
        activeConcurrency += 1;
        maxConcurrency = Math.max(maxConcurrency, activeConcurrency);
        renderCalls += 1;
        const tag = (rawState as { tag?: string } | undefined)?.tag ?? 'none';
        try {
          if (tag === 'R1') {
            await firstGate;
          }
          return `TREE-${tag}`;
        } finally {
          activeConcurrency -= 1;
        }
      },
      { input: input2, output: output2, renderTimeoutMs: 500 },
    );

    const makeRead = (id: number, tag: string) =>
      `${JSON.stringify({
        jsonrpc: '2.0',
        id,
        method: 'resources/read',
        params: { uri: CODEX_RESOURCE_URI, _meta: { [CODEX_STATE_META_KEY]: { tag } } },
      })}\n`;

    input2.write(makeRead(1, 'R1'));
    input2.write(makeRead(2, 'R2'));
    input2.write(makeRead(3, 'R3'));
    releaseFirst();
    input2.end();
    await server2.closed;

    const res2 = rawOut2
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as JsonRpcResponse);
    expect(res2).toHaveLength(3);
    expect(maxConcurrency).toBe(1);
    // R2 was coalesced while R1 was active, so only R1 and R3 executed renderFn
    expect(renderCalls).toBe(2);
    const byId = new Map(res2.map((r) => [r.id, r]));
    expect((byId.get(1)?.result as { contents: Array<{ text: string }> }).contents[0].text).toBe(
      JSON.stringify('TREE-R1'),
    );
    expect((byId.get(3)?.result as { contents: Array<{ text: string }> }).contents[0].text).toBe(
      JSON.stringify('TREE-R3'),
    );
  });
});

describe('createCodexSpeedTracker edge cases', () => {
  const makeSample = (id: string, outTok: number, inTok: number) => ({
    thread: {
      id,
      usage: {
        total: {
          output_tokens: outTok,
          total_input_tokens: inTok,
        },
      },
    },
  });

  it('uses true LRU eviction so active threads survive while idle threads are evicted', () => {
    const tracker = createCodexSpeedTracker({ maxEntries: 4 });

    // Seed 4 threads: thr_hot (oldest inserted), thr_idle1, thr_idle2, thr_idle3
    expect(tracker.record(makeSample('thr_hot', 100, 1000), 1_000)).toBeUndefined();
    expect(tracker.record(makeSample('thr_idle1', 100, 1000), 1_100)).toBeUndefined();
    expect(tracker.record(makeSample('thr_idle2', 100, 1000), 1_200)).toBeUndefined();
    expect(tracker.record(makeSample('thr_idle3', 100, 1000), 1_300)).toBeUndefined();

    // Touch thr_hot so it becomes most recently used
    expect(tracker.record(makeSample('thr_hot', 200, 1200), 2_000)?.outputTokPerSec).toBe(100);

    // Insert 5th thread -> should evict thr_idle1 (least recently used), NOT thr_hot!
    expect(tracker.record(makeSample('thr_new', 50, 500), 2_500)).toBeUndefined();

    // thr_hot still has its EMA baseline; thr_idle1 was evicted so returns undefined
    expect(tracker.record(makeSample('thr_hot', 300, 1400), 3_000)?.outputTokPerSec).toBe(100);
    expect(tracker.record(makeSample('thr_idle1', 200, 1200), 3_100)).toBeUndefined();
  });

  it('resets baseline cleanly on negative clock jump, counter reset, sub-500ms bursts, and clear()', () => {
    const tracker = createCodexSpeedTracker({ alpha: 0.4, minDeltaMs: 500 });

    // Baseline
    expect(tracker.record(makeSample('t1', 500, 2000), 10_000)).toBeUndefined();
    // Sub-500ms burst keeps earlier baseline so rapid tokens accumulate
    expect(tracker.record(makeSample('t1', 530, 2000), 10_200)).toBeUndefined();
    // 600ms after original baseline -> +90 output tokens / 0.6s = 150 tok/s
    expect(tracker.record(makeSample('t1', 590, 2300), 10_600)?.outputTokPerSec).toBe(150);

    // Negative dt (clock jumped backwards) resets baseline cleanly instead of stalling
    expect(tracker.record(makeSample('t1', 620, 2400), 9_000)).toBeUndefined();
    expect(tracker.record(makeSample('t1', 720, 2600), 10_000)?.outputTokPerSec).toBe(100);

    // Counter reset (outputTokens < prev.outputTokens) resets baseline
    expect(tracker.record(makeSample('t1', 50, 100), 11_000)).toBeUndefined();
    expect(tracker.record(makeSample('t1', 150, 300), 12_000)?.outputTokPerSec).toBe(100);

    // clear() drops all tracked state
    tracker.clear();
    expect(tracker.record(makeSample('t1', 250, 500), 13_000)).toBeUndefined();
  });

  it('finalizes short turns without including idle time or mixing consecutive turns', () => {
    const tracker = createCodexSpeedTracker();
    const poll = (t: number, state: string, output: number) =>
      tracker.record(
        { thread: { ...makeSample('t', output, output * 2).thread, agent: { state } } },
        t,
      );
    poll(0, 'thinking', 0);
    expect(poll(300, 'idle', 60)?.outputTokPerSec).toBe(200);
    expect(poll(3000, 'idle', 60)?.outputTokPerSec).toBe(200);
    poll(4000, 'thinking', 60);
    poll(4300, 'idle', 60);
    expect(poll(5000, 'idle', 90)).toMatchObject({
      outputTokPerSec: 100,
      inputTokPerSec: 200,
      totalTokPerSec: 300,
    });
  });

  it('discards an EMA that expires between the baseline and next burst', () => {
    const tracker = createCodexSpeedTracker();
    tracker.record(makeSample('t', 0, 0), 0);
    tracker.record(makeSample('t', 100, 200), 1000);
    tracker.record(makeSample('t', 100, 200), 300900);
    expect(tracker.record(makeSample('t', 120, 230), 301900)).toMatchObject({
      outputTokPerSec: 20,
      inputTokPerSec: 30,
      totalTokPerSec: 50,
    });
  });

  it('freezes baseline during active agent.state mid-turn dOut=0 polls, handles post-active flush lag, and rejects outlier spikes', () => {
    const tracker = createCodexSpeedTracker({ alpha: 0.4, minDeltaMs: 500 });
    const makeStateful = (id: string, state: string, outTok: number, inTok: number) => ({
      thread: {
        id,
        agent: { state },
        usage: { total: { output_tokens: outTok, total_input_tokens: inTok } },
      },
    });

    // Idle baseline
    expect(tracker.record(makeStateful('t-active', 'idle', 500, 10_000), 1_000)).toBeUndefined();
    // 30s idle wait -> turn starts at 31_000ms (anchors ts = 31_000, excluding 30s idle wait)
    expect(
      tracker.record(makeStateful('t-active', 'thinking', 500, 10_000), 31_000),
    ).toBeUndefined();
    // Mid-turn dOut=0 polls at +4s and +9.4s (600ms before batch token_count!) must NOT advance ts
    expect(
      tracker.record(makeStateful('t-active', 'tool_use', 500, 10_000), 35_000),
    ).toBeUndefined();
    expect(
      tracker.record(makeStateful('t-active', 'thinking', 500, 10_000), 40_400),
    ).toBeUndefined();
    // Batch token_count arrives at 41_000ms (+800 tokens over 10s = 80 tok/s, NOT 800 / 0.6s = 1333 tok/s!)
    expect(
      tracker.record(makeStateful('t-active', 'thinking', 1_300, 25_000), 41_000)?.outputTokPerSec,
    ).toBe(80);

    // Active -> idle transition right before final batch flush (grace window preserves 10s active duration)
    expect(
      tracker.record(makeStateful('t-active', 'working', 1_300, 25_000), 45_000)?.outputTokPerSec,
    ).toBe(80);
    expect(
      tracker.record(makeStateful('t-active', 'idle', 1_300, 25_000), 51_000)?.outputTokPerSec,
    ).toBe(80);
    // 600ms after turning idle, final +1000 tokens flush (over 10s [41s..51s] -> 100 inst -> EMA 0.4*100 + 0.6*80 = 88)
    expect(
      tracker.record(makeStateful('t-active', 'idle', 2_300, 40_000), 51_600)?.outputTokPerSec,
    ).toBe(88);

    // Outlier spike (> 1500 out tok/s on unanchored jump) is rejected without poisoning EMA (stays 88)
    expect(
      tracker.record(makeStateful('t-active', 'idle', 6_300, 90_000), 52_200)?.outputTokPerSec,
    ).toBe(88);
  });
});

describe('createCodexSessionTracker & Codex session/turn pipeline integration', () => {
  const makeState = (id: string, state?: string) => ({
    app: { cli_version: '0.173.0', display_mode: 'standard' },
    thread: {
      id,
      model: { display_name: 'GPT-6.2-Sol', id: 'gpt-6.2-sol' },
      workspace: { cwd: '/Users/dev/xstatusline' },
      ...(state !== undefined ? { agent: { state } } : {}),
    },
  });

  it('returns undefined when rawState lacks a valid thread.id', () => {
    const tracker = createCodexSessionTracker();
    expect(tracker.record(null, 1_000)).toBeUndefined();
    expect(tracker.record(undefined, 1_000)).toBeUndefined();
    expect(tracker.record('not-an-object', 1_000)).toBeUndefined();
    expect(tracker.record({}, 1_000)).toBeUndefined();
    expect(tracker.record({ thread: {} }, 1_000)).toBeUndefined();
    expect(tracker.record({ thread: { id: '   ' } }, 1_000)).toBeUndefined();
  });

  it('handles first-seen idle vs first-seen active threads accurately', () => {
    const tracker = createCodexSessionTracker();

    // First seen idle -> durationMs starts at 0, turnDurationMs and turnCount omitted
    const idleFirst = tracker.record(makeState('thr_idle', 'idle'), 10_000);
    expect(idleFirst).toEqual({ durationMs: 0 });
    expect(idleFirst?.turnDurationMs).toBeUndefined();
    expect(idleFirst?.turnCount).toBeUndefined();

    // Subsequent idle poll -> durationMs grows, still no active turn
    expect(tracker.record(makeState('thr_idle', 'ready'), 14_500)).toEqual({
      durationMs: 4_500,
    });

    // First seen active (with whitespace & uppercase) -> turn 1 starts immediately
    expect(tracker.record(makeState('thr_active', '  Thinking  '), 20_000)).toEqual({
      durationMs: 0,
      turnDurationMs: 0,
      turnCount: 1,
    });
    expect(tracker.record(makeState('thr_active', 'WORKING'), 23_200)).toEqual({
      durationMs: 3_200,
      turnDurationMs: 3_200,
      turnCount: 1,
    });
  });

  it('tracks idle -> thinking -> working -> tool_use -> idle -> thinking transitions across all active/idle states', () => {
    const tracker = createCodexSessionTracker();

    // 1. Start idle at t = 1000
    expect(tracker.record(makeState('t1', 'idle'), 1_000)).toEqual({ durationMs: 0 });

    // 2. Transition idle -> thinking at t = 5000 (Turn 1 begins)
    expect(tracker.record(makeState('t1', 'thinking'), 5_000)).toEqual({
      durationMs: 4_000,
      turnDurationMs: 0,
      turnCount: 1,
    });

    // 3. Stay active across working -> tool_use -> tool-use -> reviewing (still Turn 1)
    expect(tracker.record(makeState('t1', 'working'), 7_500)).toEqual({
      durationMs: 6_500,
      turnDurationMs: 2_500,
      turnCount: 1,
    });
    expect(tracker.record(makeState('t1', 'tool_use'), 10_000)).toEqual({
      durationMs: 9_000,
      turnDurationMs: 5_000,
      turnCount: 1,
    });
    expect(tracker.record(makeState('t1', 'tool-use'), 11_200)).toEqual({
      durationMs: 10_200,
      turnDurationMs: 6_200,
      turnCount: 1,
    });
    expect(tracker.record(makeState('t1', 'reviewing'), 12_000)).toEqual({
      durationMs: 11_000,
      turnDurationMs: 7_000,
      turnCount: 1,
    });

    // 4. Return to idle -> turnDurationMs cleared, durationMs and turnCount preserved
    const betweenTurns = tracker.record(makeState('t1', 'idle'), 15_000);
    expect(betweenTurns).toEqual({
      durationMs: 14_000,
      turnCount: 1,
    });
    expect('turnDurationMs' in (betweenTurns ?? {})).toBe(false);

    // Stay non-active across waiting / done / missing agent state
    expect(tracker.record(makeState('t1', 'waiting'), 17_000)).toEqual({
      durationMs: 16_000,
      turnCount: 1,
    });
    expect(tracker.record(makeState('t1', 'done'), 18_000)).toEqual({
      durationMs: 17_000,
      turnCount: 1,
    });

    // 5. Transition idle -> thinking at t = 20000 (Turn 2 begins)
    expect(tracker.record(makeState('t1', 'thinking'), 20_000)).toEqual({
      durationMs: 19_000,
      turnDurationMs: 0,
      turnCount: 2,
    });
    expect(tracker.record(makeState('t1', 'running'), 22_400)).toEqual({
      durationMs: 21_400,
      turnDurationMs: 2_400,
      turnCount: 2,
    });

    // 6. Error state ends active turn cleanly; starting begins Turn 3
    expect(tracker.record(makeState('t1', 'error'), 25_000)).toEqual({
      durationMs: 24_000,
      turnCount: 2,
    });
    expect(tracker.record(makeState('t1', 'starting'), 30_000)).toEqual({
      durationMs: 29_000,
      turnDurationMs: 0,
      turnCount: 3,
    });
  });

  it('isolates multiple threads, enforces O(1) LRU eviction, clamps negative clock jumps, and supports clear()', () => {
    const tracker = createCodexSessionTracker({ maxEntries: 4 });

    // Seed 4 threads: thr_hot (oldest inserted), thr_idle1, thr_idle2, thr_idle3
    expect(tracker.record(makeState('thr_hot', 'thinking'), 1_000)).toEqual({
      durationMs: 0,
      turnDurationMs: 0,
      turnCount: 1,
    });
    expect(tracker.record(makeState('thr_idle1', 'thinking'), 1_100)).toEqual({
      durationMs: 0,
      turnDurationMs: 0,
      turnCount: 1,
    });
    expect(tracker.record(makeState('thr_idle2', 'idle'), 1_200)).toEqual({ durationMs: 0 });
    expect(tracker.record(makeState('thr_idle3', 'idle'), 1_300)).toEqual({ durationMs: 0 });

    // Touch thr_hot so it becomes most recently used
    expect(tracker.record(makeState('thr_hot', 'working'), 3_000)).toEqual({
      durationMs: 2_000,
      turnDurationMs: 2_000,
      turnCount: 1,
    });

    // Insert 5th thread -> should evict thr_idle1 (least recently used), NOT thr_hot!
    expect(tracker.record(makeState('thr_new', 'idle'), 3_500)).toEqual({ durationMs: 0 });

    // thr_hot kept its startedAt, turnStartedAt, and turnCount
    expect(tracker.record(makeState('thr_hot', 'working'), 5_000)).toEqual({
      durationMs: 4_000,
      turnDurationMs: 4_000,
      turnCount: 1,
    });

    // Negative clock jump clamps to 0 without throwing or resetting turnCount
    expect(tracker.record(makeState('thr_hot', 'working'), 500)).toEqual({
      durationMs: 0,
      turnDurationMs: 0,
      turnCount: 1,
    });

    // thr_idle1 was evicted -> starts fresh at t = 6000 with durationMs = 0 and no prior turnCount
    expect(tracker.record(makeState('thr_idle1', 'idle'), 6_000)).toEqual({ durationMs: 0 });

    // clear() drops all threads
    tracker.clear();
    expect(tracker.record(makeState('thr_hot', 'idle'), 7_000)).toEqual({ durationMs: 0 });
  });

  it('renders session-clock, turn-timer, and turn-count for Codex through runPipeline and preserves native fields', async () => {
    const config = createDefaultConfig();
    config.overrides.codex = {
      powerline: { enabled: false },
      maxLines: 1,
      lines: [
        [
          { id: '1', type: 'model' },
          { id: '2', type: 'session-clock' },
          { id: '3', type: 'turn-timer' },
          { id: '4', type: 'turn-count' },
        ],
      ],
    };

    const codexPayload = makeState('thr_pipe', 'working');

    // Active turn: all three widgets render cleanly in plain and codexTree
    const activeRes = await runPipeline(codexPayload, {
      harness: 'codex',
      config,
      skipEnrichers: true,
      terminalWidth: 120,
      codexSessionState: {
        durationMs: 125_000,
        turnDurationMs: 4_200,
        turnCount: 2,
      },
      configWarnings: ['test config warning'],
    });
    expect(activeRes.status.session.durationMs).toBe(125_000);
    expect(activeRes.status.session.turnDurationMs).toBe(4_200);
    expect(activeRes.status.session.turnCount).toBe(2);
    expect(activeRes.configWarnings).toEqual(['test config warning']);
    expect(activeRes.plain).toContain('2m 05s');
    expect(activeRes.plain).toContain('4.2s');
    expect(activeRes.plain).toContain('2 turns');
    const activeTreeJson = JSON.stringify(activeRes.codexTree);
    expect(activeTreeJson).toContain('2m 05s');
    expect(activeTreeJson).toContain('4.2s');
    expect(activeTreeJson).toContain('2 turns');

    // Idle between turns: session-clock and turn-count remain, turn-timer omitted
    const idleRes = await runPipeline(makeState('thr_pipe', 'idle'), {
      harness: 'codex',
      config,
      skipEnrichers: true,
      terminalWidth: 120,
      codexSessionState: {
        durationMs: 135_000,
        turnCount: 2,
      },
    });
    expect(idleRes.status.session.durationMs).toBe(135_000);
    expect(idleRes.status.session.turnDurationMs).toBeUndefined();
    expect(idleRes.status.session.turnCount).toBe(2);
    expect(idleRes.plain).toContain('2m 15s');
    expect(idleRes.plain).toContain('2 turns');
    expect(idleRes.plain).not.toContain('4.2s');
    expect(idleRes.plain).not.toContain('0.0s');

    // Native fields already on status.session (e.g. Grok payload) are NOT overwritten by codexSessionState
    const grokNow = 1_700_000_000_000;
    const grokRes = await runPipeline(
      {
        session_id: 'gk-native',
        model: { id: 'grok-4.7', display_name: 'Grok 4.7' },
        workspace: { current_dir: '/repo' },
        cost: { total_duration_ms: 90_000 },
        turn: { started_at_ms: grokNow - 3_100 },
      },
      {
        harness: 'grok',
        config,
        skipEnrichers: true,
        terminalWidth: 120,
        now: grokNow,
        codexSessionState: {
          durationMs: 5_000,
          turnDurationMs: 500,
          turnCount: 4,
        },
      },
    );
    expect(grokRes.status.session.durationMs).toBe(90_000);
    expect(grokRes.status.session.turnDurationMs).toBe(3_100);
    expect(grokRes.status.session.turnCount).toBe(4);
  });

  it('wires createCodexSessionTracker into createCodexMcpRenderFn across live MCP polls', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xsl-codex-session-'));
    const cfgPath = path.join(tmpDir, 'settings.json');
    try {
      const cfg = createDefaultConfig();
      cfg.overrides.codex = {
        powerline: { enabled: false },
        maxLines: 1,
        lines: [
          [
            { id: '1', type: 'session-clock' },
            { id: '2', type: 'turn-timer' },
            { id: '3', type: 'turn-count' },
          ],
        ],
      };
      fs.writeFileSync(cfgPath, JSON.stringify(cfg), 'utf8');

      let clock = 1_000_000;
      const renderFn = createCodexMcpRenderFn({
        configPath: cfgPath,
        skipEnrichers: true,
        now: () => clock,
      });

      // Poll 1: idle at t+0s -> session clock 0s, no turn timer, no turn count
      const tree1 = JSON.stringify(await renderFn(makeState('thr_mcp', 'idle')));
      expect(tree1).toContain('0s');
      expect(tree1).not.toContain('turn');

      // Poll 2: thinking at t+10s -> session clock 10s, turn timer 0.0s, 1 turn
      clock += 10_000;
      const tree2 = JSON.stringify(await renderFn(makeState('thr_mcp', 'thinking')));
      expect(tree2).toContain('10s');
      expect(tree2).toContain('0.0s');
      expect(tree2).toContain('1 turn');

      // Poll 3: working at t+13.5s -> session clock 13s, turn timer 3.5s, still 1 turn
      clock += 3_500;
      const tree3 = JSON.stringify(await renderFn(makeState('thr_mcp', 'working')));
      expect(tree3).toContain('13s');
      expect(tree3).toContain('3.5s');
      expect(tree3).toContain('1 turn');

      // Poll 4: back to idle at t+20s -> session clock 20s, turn timer omitted, still 1 turn
      clock += 6_500;
      const tree4 = JSON.stringify(await renderFn(makeState('thr_mcp', 'idle')));
      expect(tree4).toContain('20s');
      expect(tree4).toContain('1 turn');
      expect(tree4).not.toContain('3.5s');
      expect(tree4).not.toContain('0.0s');

      // Poll 5: second active turn at t+25s -> 2 turns
      clock += 5_000;
      const tree5 = JSON.stringify(await renderFn(makeState('thr_mcp', 'tool_use')));
      expect(tree5).toContain('25s');
      expect(tree5).toContain('0.0s');
      expect(tree5).toContain('2 turns');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('tracks >40% context-drop compactions per thread with glitch protection in createCodexSessionTracker and renders them via live MCP polls', async () => {
    const makeCtxState = (id: string, state: string, usedTokens?: number) => ({
      app: { cli_version: '0.179.0', display_mode: 'standard' },
      thread: {
        id,
        model: { display_name: 'GPT-6.2-Sol', id: 'gpt-6.2-sol' },
        workspace: { cwd: '/Users/dev/xstatusline' },
        agent: { state },
        ...(usedTokens !== undefined
          ? { usage: { context: { context_window_size: 1_000_000, used_tokens: usedTokens } } }
          : {}),
      },
    });

    const tracker = createCodexSessionTracker();

    // 1. Turn 1 grows to 150k tokens -> no compaction yet
    expect(tracker.record(makeCtxState('t-comp', 'thinking', 150_000), 1_000)).toEqual({
      durationMs: 0,
      turnDurationMs: 0,
      turnCount: 1,
    });

    // 2. Tiny <1% glitch (800 tokens) and 0 tokens are ignored without clobbering 150k baseline
    expect(tracker.record(makeCtxState('t-comp', 'working', 800), 2_000)).toEqual({
      durationMs: 1_000,
      turnDurationMs: 1_000,
      turnCount: 1,
    });
    expect(tracker.record(makeCtxState('t-comp', 'working', 0), 3_000)).toEqual({
      durationMs: 2_000,
      turnDurationMs: 2_000,
      turnCount: 1,
    });

    // 3. Exact 40% drop (150k -> 90k) is NOT >40%, updates baseline to 90k
    expect(tracker.record(makeCtxState('t-comp', 'working', 90_000), 4_000)).toEqual({
      durationMs: 3_000,
      turnDurationMs: 3_000,
      turnCount: 1,
    });

    // 4. >40% drop (90k -> 25k) detects compaction #1
    expect(tracker.record(makeCtxState('t-comp', 'idle', 25_000), 5_000)).toEqual({
      durationMs: 4_000,
      turnCount: 1,
      compactionCount: 1,
    });

    // 5. Repeated poll at 25k preserves compactionCount without double-counting
    expect(tracker.record(makeCtxState('t-comp', 'idle', 25_000), 6_000)).toEqual({
      durationMs: 5_000,
      turnCount: 1,
      compactionCount: 1,
    });

    // 6. Second cycle grows to 120k then drops to 30k -> compactionCount: 2
    tracker.record(makeCtxState('t-comp', 'thinking', 120_000), 10_000);
    expect(tracker.record(makeCtxState('t-comp', 'working', 30_000), 12_000)).toEqual({
      durationMs: 11_000,
      turnDurationMs: 2_000,
      turnCount: 2,
      compactionCount: 2,
    });

    // 7. Other thread is isolated and sub-1000 baseline drops never count
    expect(tracker.record(makeCtxState('t-other', 'idle', 900), 13_000)).toEqual({ durationMs: 0 });
    expect(tracker.record(makeCtxState('t-other', 'idle', 200), 14_000)).toEqual({
      durationMs: 1_000,
    });

    // 7b. 900k-1M context window: 900k -> 500 is ignored as a tiny glitch (< 2k cap),
    //     while genuine post-compaction 900k -> 6k (< 1% ratio but >= 2k cap) counts as 1 compaction
    expect(tracker.record(makeCtxState('t-large', 'thinking', 900_000), 15_000)).toEqual({
      durationMs: 0,
      turnDurationMs: 0,
      turnCount: 1,
    });
    expect(tracker.record(makeCtxState('t-large', 'working', 500), 16_000)).toEqual({
      durationMs: 1_000,
      turnDurationMs: 1_000,
      turnCount: 1,
    });
    expect(tracker.record(makeCtxState('t-large', 'idle', 6_000), 17_000)).toEqual({
      durationMs: 2_000,
      turnCount: 1,
      compactionCount: 1,
    });

    // 8. End-to-end live MCP renderFn displays "2t · 1c" after a >40% context drop
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xsl-codex-comp-mcp-'));
    const cfgPath = path.join(tmpDir, 'settings.json');
    try {
      const cfg = createDefaultConfig();
      cfg.overrides.codex = {
        powerline: { enabled: false },
        maxLines: 1,
        lines: [[{ id: '1', type: 'turn-count' }]],
      };
      fs.writeFileSync(cfgPath, JSON.stringify(cfg), 'utf8');

      let clock = 2_000_000;
      const renderFn = createCodexMcpRenderFn({
        configPath: cfgPath,
        skipEnrichers: true,
        now: () => clock,
      });

      const poll1 = JSON.stringify(await renderFn(makeCtxState('thr_live_c', 'thinking', 180_000)));
      expect(poll1).toContain('1 turn');
      clock += 3_000;
      await renderFn(makeCtxState('thr_live_c', 'idle', 180_000));
      clock += 5_000;
      const poll3 = JSON.stringify(await renderFn(makeCtxState('thr_live_c', 'thinking', 32_000)));
      expect(poll3).toContain('2t · 1c');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('incrementally reads explicit context_compacted events from Codex rollout JSONL and merges with codexSessionState without double-counting', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xsl-codex-rollout-comp-'));
    const codexHome = path.join(tmpRoot, 'codex-home');
    const cacheDir = path.join(tmpRoot, 'cache');
    const threadId = '01a22b58-94c2-7b20-a662-a1434f6f4dd7';
    const created = new Date(uuidV7TimestampMs(threadId)!);
    const now = created.getTime() + 60_000;
    const dayDir = path.join(
      codexHome,
      'sessions',
      String(created.getFullYear()),
      String(created.getMonth() + 1).padStart(2, '0'),
      String(created.getDate()).padStart(2, '0'),
    );
    const rolloutPath = path.join(dayDir, `rollout-2026-11-30T00-00-00-${threadId}.jsonl`);
    fs.mkdirSync(dayDir, { recursive: true });

    try {
      // Paired `compacted` + `event_msg/context_compacted` counts once, not twice
      fs.writeFileSync(
        rolloutPath,
        [
          JSON.stringify({ ordinal: 0, type: 'session_meta', payload: { id: threadId } }),
          JSON.stringify({ ordinal: 1, type: 'compacted', payload: { message: 'summary' } }),
          JSON.stringify({
            ordinal: 2,
            type: 'event_msg',
            payload: { type: 'context_compacted' },
          }),
        ].join('\n') + '\n',
        'utf8',
      );

      const baseStatus = codexAdapter.parse(
        { thread: { id: threadId, workspace: { cwd: tmpRoot } } },
        { terminalWidth: 120 },
      );
      const env = { HOME: tmpRoot, CODEX_HOME: codexHome };

      // 1. Cold scan finds 1 compaction
      const cold = await enrichCodexRolloutCompactions(baseStatus, { env, cacheDir, now });
      expect(cold.session.compactionCount).toBe(1);

      // 2. Warm cache hit returns 1 without rescanning
      const warm = await enrichCodexRolloutCompactions(baseStatus, {
        env,
        cacheDir,
        now: now + 1_000,
      });
      expect(warm.session.compactionCount).toBe(1);

      // 3. Incremental append adds a second context_compacted event -> 2
      fs.appendFileSync(
        rolloutPath,
        `${JSON.stringify({ ordinal: 5, type: 'event_msg', payload: { type: 'context_compacted' } })}\n`,
        'utf8',
      );
      const appended = await enrichCodexRolloutCompactions(baseStatus, {
        env,
        cacheDir,
        now: now + 2_000,
      });
      expect(appended.session.compactionCount).toBe(2);

      // 4. runPipeline merges Math.max(codexSessionState.compactionCount, rolloutCount) -> 2
      const cfg = createDefaultConfig();
      cfg.overrides.codex = {
        powerline: { enabled: false },
        maxLines: 1,
        lines: [[{ id: '1', type: 'turn-count' }]],
      };
      const pipeRes = await runPipeline(
        {
          app: { cli_version: '0.179.0', display_mode: 'standard' },
          thread: {
            id: threadId,
            model: { display_name: 'GPT-6.2-Sol', id: 'gpt-6.2-sol' },
            workspace: { cwd: tmpRoot },
          },
        },
        {
          harness: 'codex',
          config: cfg,
          cacheDir,
          env,
          now: now + 3_000,
          terminalWidth: 120,
          codexSessionState: { durationMs: 90_000, turnCount: 6, compactionCount: 1 },
        },
      );
      expect(pipeRes.status.session.compactionCount).toBe(2);
      expect(pipeRes.plain).toContain('6t · 2c');

      // 5. Lazy gating: without turn-count or compaction-count, rollout compaction scan does not run
      const noTurnCfg = createDefaultConfig();
      noTurnCfg.overrides.codex = {
        powerline: { enabled: false },
        maxLines: 1,
        lines: [[{ id: '1', type: 'model' }]],
      };
      const gatedRes = await runPipeline(
        {
          app: { cli_version: '0.179.0', display_mode: 'standard' },
          thread: {
            id: threadId,
            model: { display_name: 'GPT-6.2-Sol', id: 'gpt-6.2-sol' },
            workspace: { cwd: tmpRoot },
          },
        },
        {
          harness: 'codex',
          config: noTurnCfg,
          cacheDir,
          env,
          now: now + 4_000,
          terminalWidth: 120,
        },
      );
      expect(gatedRes.status.session.compactionCount).toBeUndefined();
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe('createCodexWidthTracker & parsers', () => {
  it('parses ps and lsof outputs cleanly across macOS and Linux TTY formats', () => {
    const psOut = [
      ' 6318 ??       /Users/dev/.codex/bin/codex',
      ' 8615 ??       codex',
      '24041 ??       codex-code-mode-host',
      ' 2164 ??       /Applications/ChatGPT.app/Contents/MacOS/Codex (Aperitif)',
      '39283 ttys013  codex',
      ' 1113 ttys022  /Users/dev/.local/bin/codex',
      ' 4201 pts/3    codex-cli',
      ' 9999 ../bad   codex',
    ].join('\n');

    expect(parseCodexPsTtyOutput(psOut)).toEqual([
      { pid: 39283, tty: 'ttys013' },
      { pid: 1113, tty: 'ttys022' },
      { pid: 4201, tty: 'pts/3' },
    ]);

    const lsofOut = [
      'p1113',
      'fcwd',
      'n/Users/dev/My Workspace',
      'p39283',
      'fcwd',
      'n/Users/dev/projects/xstatusline',
    ].join('\n');
    const cwds = parseLsofCwdOutput(lsofOut);
    expect(cwds.get(1113)).toBe('/Users/dev/My Workspace');
    expect(cwds.get(39283)).toBe('/Users/dev/projects/xstatusline');
  });

  it('matches interactive Codex TTYs by cwd, caches widths with TTL resize refresh, and prefers live stty/tmux over inherited COLUMNS fallback', async () => {
    // 1a. Live stty width takes priority over inherited launch-time COLUMNS and tracks resizes
    let liveColsWithEnv = 110;
    let liveClock = 1_000;
    const liveOverEnvTracker = createCodexWidthTracker({
      env: { COLUMNS: '142' },
      platform: 'darwin',
      widthTtlMs: 1_500,
      now: () => liveClock,
      discoverCodexProcesses: async () => [{ pid: 9001, tty: 'ttys010' }],
      readTtyWidth: async () => liveColsWithEnv,
    });
    expect(await liveOverEnvTracker.resolveWidth({})).toBe(110);
    liveClock += 2_000;
    liveColsWithEnv = 164;
    expect(await liveOverEnvTracker.resolveWidth({})).toBe(164);

    // 1b. Live tmux pane width takes priority over inherited COLUMNS when no Codex TTY is found
    const tmuxOverEnvTracker = createCodexWidthTracker({
      env: { COLUMNS: '142', TMUX: '/tmp/tmux-501/default,1,0', TMUX_PANE: '%9' },
      platform: 'darwin',
      discoverCodexProcesses: async () => [],
      probeTmuxPane: async () => 126,
    });
    expect(await tmuxOverEnvTracker.resolveWidth({})).toBe(126);

    // 1c. Falls back to COLUMNS only when both TTY and tmux probing fail/return nothing
    const envFallbackTracker = createCodexWidthTracker({
      env: { COLUMNS: '142' },
      platform: 'darwin',
      discoverCodexProcesses: async () => [],
      probeTmuxPane: async () => undefined,
    });
    expect(await envFallbackTracker.resolveWidth({})).toBe(142);

    // 2. Single interactive Codex TUI skips cwd lookup and picks up resize after widthTtlMs
    let clock = 10_000;
    let liveWidth = 129;
    let cwdLookups = 0;
    let sttyReads = 0;
    const singleTracker = createCodexWidthTracker({
      env: {},
      platform: 'darwin',
      widthTtlMs: 1_500,
      discoveryTtlMs: 5_000,
      now: () => clock,
      discoverCodexProcesses: async () => [{ pid: 39283, tty: 'ttys013' }],
      resolveProcessCwds: async () => {
        cwdLookups += 1;
        return new Map();
      },
      readTtyWidth: async (ttyPath) => {
        expect(ttyPath).toBe('/dev/ttys013');
        sttyReads += 1;
        return liveWidth;
      },
    });
    expect(await singleTracker.resolveWidth({ thread: { workspace: { cwd: '/repo' } } })).toBe(129);
    expect(cwdLookups).toBe(0);
    expect(sttyReads).toBe(1);

    // Cached within widthTtlMs -> zero extra stty calls
    clock += 500;
    liveWidth = 96;
    expect(await singleTracker.resolveWidth({ thread: { workspace: { cwd: '/repo' } } })).toBe(129);
    expect(sttyReads).toBe(1);

    // After widthTtlMs -> refreshes live width via stty
    clock += 1_500;
    expect(await singleTracker.resolveWidth({ thread: { workspace: { cwd: '/repo' } } })).toBe(96);
    expect(sttyReads).toBe(2);

    // 3. Multi-pane Codex TUIs match by exact/ancestor cwd and pick minimum when multiple match
    const multiWidths: Record<string, number> = {
      '/dev/ttys013': 129,
      '/dev/ttys022': 180,
      '/dev/ttys030': 102,
    };
    const multiTracker = createCodexWidthTracker({
      env: {},
      platform: 'darwin',
      discoverCodexProcesses: async () => [
        { pid: 1, tty: 'ttys013' },
        { pid: 2, tty: 'ttys022' },
        { pid: 3, tty: 'ttys030' },
      ],
      resolveProcessCwds: async () =>
        new Map([
          [1, '/Users/dev/xstatusline'],
          [2, '/Users/dev/other'],
          [3, '/Users/dev/xstatusline'],
        ]),
      readTtyWidth: async (ttyPath) => multiWidths[ttyPath],
    });
    // Exact match on /Users/dev/other -> 180
    expect(
      await multiTracker.resolveWidth({ thread: { workspace: { cwd: '/Users/dev/other' } } }),
    ).toBe(180);
    // Exact match with two panes in /Users/dev/xstatusline -> conservative min(129, 102) = 102
    expect(
      await multiTracker.resolveWidth({
        thread: { workspace: { cwd: '/Users/dev/xstatusline' } },
      }),
    ).toBe(102);
    // Subdirectory matches ancestor /Users/dev/other -> 180
    expect(
      await multiTracker.resolveWidth({
        thread: { workspace: { cwd: '/Users/dev/other/packages/cli' } },
      }),
    ).toBe(180);

    // 4. Fallback to TMUX_PANE when no interactive codex process is discovered
    const tmuxTracker = createCodexWidthTracker({
      env: { TMUX: '/tmp/tmux-501/default,1,0', TMUX_PANE: '%8' },
      platform: 'darwin',
      discoverCodexProcesses: async () => [],
      probeTmuxPane: async (paneId) => (paneId === '%8' ? 118 : undefined),
    });
    expect(await tmuxTracker.resolveWidth({})).toBe(118);

    // 5. Windows returns undefined gracefully without COLUMNS and falls back to COLUMNS when set
    const winTracker = createCodexWidthTracker({ env: {}, platform: 'win32' });
    expect(await winTracker.resolveWidth({})).toBeUndefined();
    const winEnvTracker = createCodexWidthTracker({ env: { COLUMNS: '132' }, platform: 'win32' });
    expect(await winEnvTracker.resolveWidth({})).toBe(132);
  });

  it('applies live widthTracker + Codex chrome margin inside createCodexMcpRenderFn so pills fit on one line', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xsl-codex-width-'));
    const cfgPath = path.join(tmpDir, 'settings.json');
    try {
      const cfg = createDefaultConfig();
      cfg.overrides.codex = {
        powerline: { enabled: true, style: 'round', startCap: '\uE0B6', endCap: '\uE0B4' },
        truncateMode: 'smart',
        lines: [
          [
            { id: '1', type: 'model', showReasoning: true },
            { id: '2', type: 'context-length', merge: 'merge', showMax: true },
            { id: '3', type: 'context-percentage' },
            { id: '4', type: 'cache-rate' },
            { id: '5', type: 'token-speed', style: 'compact', hideWhenZero: false },
            { id: 'f1', type: 'flex-separator' },
            { id: '6', type: 'cwd', format: 'basename' },
            { id: 'f2', type: 'flex-separator' },
            { id: '7', type: 'rate-limit-5h' },
            { id: '8', type: 'rate-limit-weekly' },
          ],
        ],
      };
      fs.writeFileSync(cfgPath, JSON.stringify(cfg), 'utf8');

      let currentPaneCols = 95; // effective = 95 - 5 = 90 cols
      const renderFn = createCodexMcpRenderFn({
        configPath: cfgPath,
        skipEnrichers: true,
        widthTracker: {
          resolveWidth: async () => currentPaneCols,
          clear: () => {},
        },
      });

      const sampleState = {
        app: { cli_version: '0.173.0', display_mode: 'standard' },
        account: {
          rate_limits: [
            {
              limit_id: 'codex-default',
              limit_name: 'Codex',
              primary_limit: {
                used_percent: 2,
                window_minutes: 300,
                resets_at: Math.floor(Date.now() / 1000) + 3600,
              },
              secondary_limit: {
                used_percent: 5,
                window_minutes: 10080,
                resets_at: Math.floor(Date.now() / 1000) + 86400 * 6,
              },
            },
          ],
        },
        thread: {
          id: 'thr_width',
          model: { display_name: 'GPT-6.2-Sol', id: 'gpt-6.2-sol', reasoning_level: 'xhigh' },
          workspace: { cwd: '/Users/dev/xstatusline' },
          usage: {
            context: { context_window_size: 1_000_000, used_tokens: 0, used_percentage: 0 },
            total: { total_input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 50 },
          },
        },
      };

      const narrowTree = await renderFn(sampleState);
      expect(narrowTree).not.toBeNull();
      expect(measureCodexUiTreeWidth(narrowTree)).toBeLessThanOrEqual(90);

      // Widening pane to 160 cols restores all pills cleanly
      currentPaneCols = 160;
      const wideTree = await renderFn(sampleState);
      expect(wideTree).not.toBeNull();
      expect(measureCodexUiTreeWidth(wideTree)).toBeGreaterThan(90);
      expect(measureCodexUiTreeWidth(wideTree)).toBeLessThanOrEqual(155);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('keeps Codex MCP responsive under 700ms on slow git repos, showing branch on Poll #1 and full diff stats once background probe warms cache', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xsl-codex-slow-git-'));
    try {
      const repoDir = path.join(tmpDir, 'repo');
      const cacheDir = path.join(tmpDir, 'cache');
      const cfgPath = path.join(tmpDir, 'settings.json');
      fs.mkdirSync(repoDir, { recursive: true });
      fs.mkdirSync(cacheDir, { recursive: true });

      execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
      execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir });
      fs.writeFileSync(path.join(repoDir, 'app.ts'), 'line1\n', 'utf8');
      execFileSync('git', ['add', 'app.ts'], { cwd: repoDir });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
      fs.writeFileSync(path.join(repoDir, 'app.ts'), 'line1\nline2\nline3\n', 'utf8');

      const cfg = createDefaultConfig();
      cfg.overrides.codex = {
        powerline: { enabled: false },
        maxLines: 1,
        lines: [
          [
            { id: '1', type: 'model' },
            { id: '2', type: 'cwd', format: 'basename' },
            { id: '3', type: 'git-branch' },
            { id: '4', type: 'git-changes', showDiffStat: true },
          ],
        ],
      };
      fs.writeFileSync(cfgPath, JSON.stringify(cfg), 'utf8');

      const codexState = {
        app: { cli_version: '0.173.0', display_mode: 'standard' },
        thread: {
          id: 'thr_slow_git',
          model: { display_name: 'GPT-6.2-Sol', id: 'gpt-6.2-sol' },
          workspace: { cwd: repoDir },
        },
      };

      // 1. Direct in-process renderFn + handler renders git branch & diff stats cleanly
      const renderFn = createCodexMcpRenderFn({
        configPath: cfgPath,
        cacheDir,
        skipWidthProbe: true,
      });
      const handler = createCodexMcpHandler(renderFn, { renderTimeoutMs: 700 });
      const fastRes = await handler({
        jsonrpc: '2.0',
        id: 1,
        method: 'resources/read',
        params: {
          uri: CODEX_RESOURCE_URI,
          _meta: { [CODEX_STATE_META_KEY]: codexState },
        },
      });
      const fastText = (fastRes?.result as { contents: Array<{ text: string }> }).contents[0].text;
      expect(fastText).not.toBe('null');
      expect(fastText).toContain('main');
      expect(fastText).toContain('*+2');

      // 2. End-to-end slow git status + diff (> 700ms Codex render timeout) via isolated child MCP server on POSIX
      const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
      const distCli = path.join(rootDir, 'dist', 'cli.js');
      if (process.platform !== 'win32' && fs.existsSync(distCli)) {
        const binDir = path.join(tmpDir, 'bin');
        const slowCacheDir = path.join(tmpDir, 'slow-cache');
        const statusCountFile = path.join(tmpDir, 'status-count.log');
        fs.mkdirSync(binDir, { recursive: true });
        fs.mkdirSync(slowCacheDir, { recursive: true });
        const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
        const fakeGitPath = path.join(binDir, 'git');
        fs.writeFileSync(
          fakeGitPath,
          [
            '#!/bin/sh',
            'for arg in "$@"; do',
            '  if [ "$arg" = "status" ]; then',
            `    printf '1\\n' >> "${statusCountFile}"`,
            '    sleep 0.85',
            '    break',
            '  fi',
            '  if [ "$arg" = "diff" ]; then',
            '    sleep 0.85',
            '    break',
            '  fi',
            'done',
            `exec "${realGit}" "$@"`,
            '',
          ].join('\n'),
          { mode: 0o755 },
        );
        // Prime first-exec OS script evaluation (e.g., macOS provenance check) without touching `status`/`diff`
        execFileSync(fakeGitPath, ['--version'], { stdio: 'ignore' });

        const child = spawn(
          process.execPath,
          [distCli, 'mcp', '--harness', 'codex', '--config', cfgPath],
          {
            cwd: rootDir,
            env: {
              ...process.env,
              PATH: `${binDir}:${process.env.PATH ?? ''}`,
              XDG_CACHE_HOME: slowCacheDir,
              COLUMNS: '120',
              XSTATUSLINE_NO_NETWORK: '1',
              XSTATUSLINE_NO_UPDATE_CHECK: '1',
            },
            stdio: ['pipe', 'pipe', 'pipe'],
          },
        );

        try {
          const waiters = new Map<number, (resp: JsonRpcResponse) => void>();
          const bufferedResponses = new Map<number, JsonRpcResponse>();
          let buf = '';
          child.stdout.setEncoding('utf8');
          child.stdout.on('data', (chunk: string) => {
            buf += chunk;
            let nlIdx: number;
            while ((nlIdx = buf.indexOf('\n')) !== -1) {
              const line = buf.slice(0, nlIdx).trim();
              buf = buf.slice(nlIdx + 1);
              if (!line) continue;
              const parsed = JSON.parse(line) as JsonRpcResponse;
              if (typeof parsed.id === 'number') {
                const waiter = waiters.get(parsed.id);
                if (waiter) {
                  waiters.delete(parsed.id);
                  waiter(parsed);
                } else {
                  bufferedResponses.set(parsed.id, parsed);
                }
              }
            }
          });

          const sendAndWait = (
            msg: Record<string, unknown> & { id: number },
            timeoutMs = 5_000,
          ): Promise<JsonRpcResponse> => {
            const existing = bufferedResponses.get(msg.id);
            if (existing) {
              bufferedResponses.delete(msg.id);
              return Promise.resolve(existing);
            }
            return new Promise<JsonRpcResponse>((resolve, reject) => {
              const timer = setTimeout(() => {
                waiters.delete(msg.id);
                reject(new Error(`Timed out waiting for MCP response id=${msg.id}`));
              }, timeoutMs);
              waiters.set(msg.id, (resp) => {
                clearTimeout(timer);
                resolve(resp);
              });
              child.stdin.write(`${JSON.stringify(msg)}\n`);
            });
          };

          const readStatuslineText = async (id: number): Promise<string | undefined> => {
            const resp = await sendAndWait({
              jsonrpc: '2.0',
              id,
              method: 'resources/read',
              params: {
                uri: CODEX_RESOURCE_URI,
                _meta: { [CODEX_STATE_META_KEY]: codexState },
              },
            });
            return (resp.result as { contents?: Array<{ text?: string }> } | undefined)
              ?.contents?.[0]?.text;
          };

          // Wait for MCP server startup handshake before issuing timed statusline polls
          const initResp = await sendAndWait({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: {},
          });
          expect(initResp.error).toBeUndefined();

          // Poll #1 must NEVER return null (blank statusline) — renders branch immediately via soft timeout (< 700ms)
          const poll1StartMs = performance.now();
          const poll1 = await readStatuslineText(101);
          const poll1ElapsedMs = performance.now() - poll1StartMs;
          expect(poll1).toBeDefined();
          expect(poll1).not.toBe('null');
          expect(poll1).toContain('main');
          expect(poll1ElapsedMs).toBeLessThan(700);

          // Poll #2 while Poll #1's background probe is still running must stay responsive & deduplicate
          const poll2 = await readStatuslineText(102);
          expect(poll2).toBeDefined();
          expect(poll2).not.toBe('null');
          expect(poll2).toContain('main');

          // Once the background git probe finishes, subsequent polls serve full diff stats from cache
          let warmedPoll = poll2;
          let nextId = 103;
          const warmDeadline = Date.now() + 5_000;
          while (!warmedPoll?.includes('*+2') && Date.now() < warmDeadline) {
            await new Promise((r) => setTimeout(r, 150));
            warmedPoll = await readStatuslineText(nextId);
            nextId += 1;
          }
          expect(warmedPoll).toBeDefined();
          expect(warmedPoll).toContain('main');
          expect(warmedPoll).toContain('*+2');

          // Follow-up poll immediately hits the warm cache without spawning another slow git status
          const cachedPoll = await readStatuslineText(nextId);
          expect(cachedPoll).toBeDefined();
          expect(cachedPoll).toContain('main');
          expect(cachedPoll).toContain('*+2');

          child.stdin.end();
          await new Promise<void>((resolve) => {
            child.once('exit', () => resolve());
          });

          const statusRuns = fs.existsSync(statusCountFile)
            ? fs.readFileSync(statusCountFile, 'utf8').trim().split('\n').filter(Boolean).length
            : 0;
          expect(statusRuns).toBe(1);
        } finally {
          if (child.exitCode === null && !child.killed) {
            child.kill('SIGTERM');
          }
        }
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('bounds slow multi-step widthTracker and combined hung widthTracker + slow git under 700ms so Poll #1 never returns null', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xsl-codex-width-git-'));
    try {
      const repoDir = path.join(tmpDir, 'repo');
      const cfgPath = path.join(tmpDir, 'settings.json');
      fs.mkdirSync(repoDir, { recursive: true });

      execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
      execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir });
      fs.writeFileSync(path.join(repoDir, 'app.ts'), 'line1\n', 'utf8');
      execFileSync('git', ['add', 'app.ts'], { cwd: repoDir });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
      fs.writeFileSync(path.join(repoDir, 'app.ts'), 'line1\nline2\nline3\n', 'utf8');

      const cfg = createDefaultConfig();
      cfg.overrides.codex = {
        powerline: { enabled: false },
        maxLines: 1,
        lines: [
          [
            { id: '1', type: 'model' },
            { id: '2', type: 'git-branch' },
            { id: '3', type: 'git-changes', showDiffStat: true },
          ],
        ],
      };
      fs.writeFileSync(cfgPath, JSON.stringify(cfg), 'utf8');

      const codexState = {
        app: { cli_version: '0.173.0', display_mode: 'standard' },
        thread: {
          id: 'thr_slow_width',
          model: { display_name: 'GPT-6.2-Sol', id: 'gpt-6.2-sol' },
          workspace: { cwd: repoDir },
        },
      };

      // 1. Real createCodexWidthTracker with slow discovery (330ms) + failing stty (200ms) + slow tmux (190ms) = 720ms unguarded
      const slowRealWidthCacheDir = path.join(tmpDir, 'slow-real-width-cache');
      fs.mkdirSync(slowRealWidthCacheDir, { recursive: true });
      const slowRealWidthTracker = createCodexWidthTracker({
        env: { TMUX: '/tmp/tmux-501/default,1,0', TMUX_PANE: '%1' },
        platform: 'darwin',
        discoverCodexProcesses: async () => {
          await new Promise((r) => setTimeout(r, 330));
          return [{ pid: 101, tty: 'ttys001' }];
        },
        readTtyWidth: async () => {
          await new Promise((r) => setTimeout(r, 200));
          return undefined;
        },
        probeTmuxPane: async () => {
          await new Promise((r) => setTimeout(r, 190));
          return 120;
        },
      });
      const slowRealWidthRenderFn = createCodexMcpRenderFn({
        configPath: cfgPath,
        cacheDir: slowRealWidthCacheDir,
        widthTracker: slowRealWidthTracker,
      });
      const slowRealWidthHandler = createCodexMcpHandler(slowRealWidthRenderFn, {
        renderTimeoutMs: 700,
      });
      const slowRealStartMs = performance.now();
      const slowRealRes = await slowRealWidthHandler({
        jsonrpc: '2.0',
        id: 1,
        method: 'resources/read',
        params: {
          uri: CODEX_RESOURCE_URI,
          _meta: { [CODEX_STATE_META_KEY]: codexState },
        },
      });
      const slowRealElapsedMs = performance.now() - slowRealStartMs;
      const slowRealText = (slowRealRes?.result as { contents: Array<{ text: string }> })
        .contents[0].text;
      expect(slowRealText).not.toBe('null');
      expect(slowRealText).toContain('main');
      expect(slowRealElapsedMs).toBeLessThan(700);

      // 2. Combined worst case on POSIX: hung cold widthTracker (650ms) + simultaneously slow git (0.85s) under 700ms
      if (process.platform !== 'win32') {
        const binDir = path.join(tmpDir, 'bin');
        const combinedCacheDir = path.join(tmpDir, 'combined-cache');
        fs.mkdirSync(binDir, { recursive: true });
        fs.mkdirSync(combinedCacheDir, { recursive: true });
        const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
        const fakeGitPath = path.join(binDir, 'git');
        fs.writeFileSync(
          fakeGitPath,
          [
            '#!/bin/sh',
            'for arg in "$@"; do',
            '  if [ "$arg" = "status" ] || [ "$arg" = "diff" ]; then',
            '    sleep 0.85',
            '    break',
            '  fi',
            'done',
            `exec "${realGit}" "$@"`,
            '',
          ].join('\n'),
          { mode: 0o755 },
        );
        execFileSync(fakeGitPath, ['--version'], { stdio: 'ignore' });

        const prevPath = process.env.PATH;
        try {
          process.env.PATH = `${binDir}:${prevPath ?? ''}`;
          let coldWidthDone = false;
          const combinedRenderFn = createCodexMcpRenderFn({
            configPath: cfgPath,
            cacheDir: combinedCacheDir,
            widthTracker: {
              resolveWidth: async () => {
                if (!coldWidthDone) {
                  await new Promise((r) => setTimeout(r, 650));
                  coldWidthDone = true;
                }
                return 120;
              },
              clear: () => {},
            },
          });
          const combinedHandler = createCodexMcpHandler(combinedRenderFn, {
            renderTimeoutMs: 700,
          });
          const combinedStartMs = performance.now();
          const combinedRes = await combinedHandler({
            jsonrpc: '2.0',
            id: 201,
            method: 'resources/read',
            params: {
              uri: CODEX_RESOURCE_URI,
              _meta: { [CODEX_STATE_META_KEY]: codexState },
            },
          });
          const combinedElapsedMs = performance.now() - combinedStartMs;
          const combinedText = (combinedRes?.result as { contents: Array<{ text: string }> })
            .contents[0].text;
          expect(combinedText).not.toBe('null');
          expect(combinedText).toContain('main');
          expect(combinedElapsedMs).toBeLessThan(700);

          // Once background git probe finishes, follow-up poll serves full diff stats from cache
          let warmedCombinedText = combinedText;
          let combinedId = 202;
          const combinedDeadline = Date.now() + 4_000;
          while (!warmedCombinedText.includes('*+2') && Date.now() < combinedDeadline) {
            await new Promise((r) => setTimeout(r, 150));
            const nextRes = await combinedHandler({
              jsonrpc: '2.0',
              id: combinedId,
              method: 'resources/read',
              params: {
                uri: CODEX_RESOURCE_URI,
                _meta: { [CODEX_STATE_META_KEY]: codexState },
              },
            });
            warmedCombinedText = (nextRes?.result as { contents: Array<{ text: string }> })
              .contents[0].text;
            combinedId += 1;
          }
          expect(warmedCombinedText).toContain('*+2');
        } finally {
          if (prevPath === undefined) {
            delete process.env.PATH;
          } else {
            process.env.PATH = prevPath;
          }
        }
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('keeps Codex MCP polls under 700ms without starving follow-up polls when enrichReview (gh) or enrichJj (jj) is slow', async () => {
    if (process.platform === 'win32') {
      return;
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xsl-codex-review-jj-budget-'));
    const prevPath = process.env.PATH;
    const prevNoNet = process.env.XSTATUSLINE_NO_NETWORK;
    try {
      const binDir = path.join(tmpDir, 'bin');
      fs.mkdirSync(binDir, { recursive: true });

      // 1. Slow `gh` (> 700ms) with pr-status + git-ci-status + session-clock + turn-count
      const reviewRepoDir = path.join(tmpDir, 'review-repo');
      const reviewCacheDir = path.join(tmpDir, 'review-cache');
      const reviewCfgPath = path.join(tmpDir, 'review-settings.json');
      const ghCountFile = path.join(tmpDir, 'gh-count.log');
      fs.mkdirSync(reviewRepoDir, { recursive: true });
      fs.mkdirSync(reviewCacheDir, { recursive: true });

      execFileSync('git', ['init', '-b', 'main'], { cwd: reviewRepoDir, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: reviewRepoDir });
      execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: reviewRepoDir });
      execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:dev/xstatusline.git'], {
        cwd: reviewRepoDir,
      });
      fs.writeFileSync(path.join(reviewRepoDir, 'index.ts'), 'export const x = 1;\n', 'utf8');
      execFileSync('git', ['add', 'index.ts'], { cwd: reviewRepoDir });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: reviewRepoDir, stdio: 'ignore' });

      const prJson = JSON.stringify({
        number: 77,
        url: 'https://github.com/dev/xstatusline/pull/77',
        state: 'OPEN',
        reviewDecision: 'APPROVED',
        isDraft: false,
        statusCheckRollup: [
          { __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' },
          { __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' },
        ],
      });
      const fakeGhPath = path.join(binDir, 'gh');
      fs.writeFileSync(
        fakeGhPath,
        [
          '#!/bin/sh',
          'if [ "$1" = "--version" ]; then',
          '  printf "gh version 2.0.0\\n"',
          '  exit 0',
          'fi',
          `printf '1\\n' >> "${ghCountFile}"`,
          'sleep 0.85',
          `printf '%s\\n' '${prJson}'`,
          '',
        ].join('\n'),
        { mode: 0o755 },
      );
      execFileSync(fakeGhPath, ['--version'], { stdio: 'ignore' });

      const reviewCfg = createDefaultConfig();
      reviewCfg.overrides.codex = {
        powerline: { enabled: false },
        maxLines: 1,
        lines: [
          [
            { id: '1', type: 'model' },
            { id: '2', type: 'git-branch' },
            { id: '3', type: 'pr-status' },
            { id: '4', type: 'git-ci-status' },
            { id: '5', type: 'session-clock' },
            { id: '6', type: 'turn-count' },
          ],
        ],
      };
      fs.writeFileSync(reviewCfgPath, JSON.stringify(reviewCfg), 'utf8');

      // 2. Slow `jj` (> 700ms) in a `.jj` repo with git-branch + vcs-revision + session-clock + turn-count
      const jjRepoDir = path.join(tmpDir, 'jj-repo');
      const jjCacheDir = path.join(tmpDir, 'jj-cache');
      const jjCfgPath = path.join(tmpDir, 'jj-settings.json');
      const jjCountFile = path.join(tmpDir, 'jj-count.log');
      fs.mkdirSync(path.join(jjRepoDir, '.jj'), { recursive: true });
      fs.mkdirSync(jjCacheDir, { recursive: true });

      const fakeJjPath = path.join(binDir, 'jj');
      fs.writeFileSync(
        fakeJjPath,
        [
          '#!/bin/sh',
          'for arg in "$@"; do',
          '  if [ "$arg" = "--version" ]; then',
          '    printf "jj 0.25.0\\n"',
          '    exit 0',
          '  fi',
          '  if [ "$arg" = "log" ]; then',
          `    printf '1\\n' >> "${jjCountFile}"`,
          '    sleep 0.85',
          '    printf "change_id:qpvuntsm\\nbookmarks:feat/jj-mcp\\nworkspaces:default\\nempty:false\\ndescription:jj work\\n"',
          '    exit 0',
          '  fi',
          '  if [ "$arg" = "diff" ]; then',
          '    sleep 0.85',
          '    printf "1 file changed, 5 insertions(+), 1 deletion(-)\\n"',
          '    exit 0',
          '  fi',
          'done',
          'exit 0',
          '',
        ].join('\n'),
        { mode: 0o755 },
      );
      execFileSync(fakeJjPath, ['--version'], { stdio: 'ignore' });

      const jjCfg = createDefaultConfig();
      jjCfg.cache = { gitTtlSeconds: 10 };
      jjCfg.overrides.codex = {
        powerline: { enabled: false },
        maxLines: 1,
        lines: [
          [
            { id: '1', type: 'model' },
            { id: '2', type: 'git-branch' },
            { id: '3', type: 'vcs-revision' },
            { id: '4', type: 'session-clock' },
            { id: '5', type: 'turn-count' },
          ],
        ],
      };
      fs.writeFileSync(jjCfgPath, JSON.stringify(jjCfg), 'utf8');

      process.env.PATH = `${binDir}:${prevPath ?? ''}`;
      delete process.env.XSTATUSLINE_NO_NETWORK;

      // --- Part A: Slow enrichReview (gh) stays under 700ms, never starves Poll #2, warms cache ---
      let reviewClock = 1_000_000;
      const reviewRenderFn = createCodexMcpRenderFn({
        configPath: reviewCfgPath,
        cacheDir: reviewCacheDir,
        skipWidthProbe: true,
        now: () => reviewClock,
      });
      const reviewHandler = createCodexMcpHandler(reviewRenderFn, { renderTimeoutMs: 700 });
      const makeReviewState = (state: string) => ({
        app: { cli_version: '0.173.0', display_mode: 'standard' },
        thread: {
          id: 'thr_slow_review',
          agent: { state },
          model: { display_name: 'GPT-6.2-Sol', id: 'gpt-6.2-sol' },
          workspace: { cwd: reviewRepoDir },
        },
      });

      const reviewPoll1Start = performance.now();
      const reviewRes1 = await reviewHandler({
        jsonrpc: '2.0',
        id: 1,
        method: 'resources/read',
        params: {
          uri: CODEX_RESOURCE_URI,
          _meta: { [CODEX_STATE_META_KEY]: makeReviewState('thinking') },
        },
      });
      const reviewPoll1Ms = performance.now() - reviewPoll1Start;
      const reviewText1 = (reviewRes1?.result as { contents: Array<{ text: string }> }).contents[0]
        .text;
      expect(reviewText1).not.toBe('null');
      expect(reviewText1).toContain('main');
      expect(reviewText1).toContain('1 turn');
      expect(reviewPoll1Ms).toBeLessThan(700);

      // Poll #2 while gh is still sleeping must NOT be starved by inFlightRender and must record sessionTracker
      reviewClock += 3_000;
      const reviewPoll2Start = performance.now();
      const reviewRes2 = await reviewHandler({
        jsonrpc: '2.0',
        id: 2,
        method: 'resources/read',
        params: {
          uri: CODEX_RESOURCE_URI,
          _meta: { [CODEX_STATE_META_KEY]: makeReviewState('working') },
        },
      });
      const reviewPoll2Ms = performance.now() - reviewPoll2Start;
      const reviewText2 = (reviewRes2?.result as { contents: Array<{ text: string }> }).contents[0]
        .text;
      expect(reviewText2).not.toBe('null');
      expect(reviewText2).toContain('3s');
      expect(reviewPoll2Ms).toBeLessThan(700);

      // Once background gh completes, follow-up poll serves PR #77 + CI checks from warm cache
      let warmedReviewText = reviewText2;
      let reviewId = 3;
      const reviewDeadline = Date.now() + 3_000;
      while (!warmedReviewText.includes('#77') && Date.now() < reviewDeadline) {
        await new Promise((r) => setTimeout(r, 150));
        reviewClock += 1_000;
        const nextRes = await reviewHandler({
          jsonrpc: '2.0',
          id: reviewId,
          method: 'resources/read',
          params: {
            uri: CODEX_RESOURCE_URI,
            _meta: { [CODEX_STATE_META_KEY]: makeReviewState('idle') },
          },
        });
        warmedReviewText = (nextRes?.result as { contents: Array<{ text: string }> }).contents[0]
          .text;
        reviewId += 1;
      }
      expect(warmedReviewText).toContain('#77');
      expect(warmedReviewText).toContain('✓2');

      const ghRuns = fs.existsSync(ghCountFile)
        ? fs.readFileSync(ghCountFile, 'utf8').trim().split('\n').filter(Boolean).length
        : 0;
      expect(ghRuns).toBe(1);

      // Combined slow widthTracker (450ms) + fast git + slow gh (0.85s) respects shared remaining budget (< 700ms)
      const combinedReviewCacheDir = path.join(tmpDir, 'review-combined-cache');
      fs.mkdirSync(combinedReviewCacheDir, { recursive: true });
      const combinedReviewRenderFn = createCodexMcpRenderFn({
        configPath: reviewCfgPath,
        cacheDir: combinedReviewCacheDir,
        widthTracker: {
          resolveWidth: async () => {
            await new Promise((r) => setTimeout(r, 450));
            return 120;
          },
          clear: () => {},
        },
      });
      const combinedReviewHandler = createCodexMcpHandler(combinedReviewRenderFn, {
        renderTimeoutMs: 700,
      });
      const combinedReviewStart = performance.now();
      const combinedReviewRes = await combinedReviewHandler({
        jsonrpc: '2.0',
        id: 20,
        method: 'resources/read',
        params: {
          uri: CODEX_RESOURCE_URI,
          _meta: { [CODEX_STATE_META_KEY]: makeReviewState('idle') },
        },
      });
      const combinedReviewMs = performance.now() - combinedReviewStart;
      const combinedReviewText = (
        combinedReviewRes?.result as { contents: Array<{ text: string }> }
      ).contents[0].text;
      expect(combinedReviewText).not.toBe('null');
      expect(combinedReviewText).toContain('main');
      expect(combinedReviewMs).toBeLessThan(700);

      // --- Part B: Slow enrichJj (jj) stays under 700ms, never starves Poll #2, warms cache ---
      let jjClock = 2_000_000;
      const jjRenderFn = createCodexMcpRenderFn({
        configPath: jjCfgPath,
        cacheDir: jjCacheDir,
        skipWidthProbe: true,
        now: () => jjClock,
      });
      const jjHandler = createCodexMcpHandler(jjRenderFn, { renderTimeoutMs: 700 });
      const makeJjState = (state: string) => ({
        app: { cli_version: '0.173.0', display_mode: 'standard' },
        thread: {
          id: 'thr_slow_jj',
          agent: { state },
          model: { display_name: 'GPT-6.2-Sol', id: 'gpt-6.2-sol' },
          workspace: { cwd: jjRepoDir },
        },
      });

      const jjPoll1Start = performance.now();
      const jjRes1 = await jjHandler({
        jsonrpc: '2.0',
        id: 30,
        method: 'resources/read',
        params: {
          uri: CODEX_RESOURCE_URI,
          _meta: { [CODEX_STATE_META_KEY]: makeJjState('thinking') },
        },
      });
      const jjPoll1Ms = performance.now() - jjPoll1Start;
      const jjText1 = (jjRes1?.result as { contents: Array<{ text: string }> }).contents[0].text;
      expect(jjText1).not.toBe('null');
      expect(jjText1).toContain('GPT-6.2-Sol');
      expect(jjText1).toContain('1 turn');
      expect(jjPoll1Ms).toBeLessThan(700);

      // Poll #2 while jj is still running stays under 700ms and advances sessionTracker (2s)
      jjClock += 2_000;
      const jjPoll2Start = performance.now();
      const jjRes2 = await jjHandler({
        jsonrpc: '2.0',
        id: 31,
        method: 'resources/read',
        params: {
          uri: CODEX_RESOURCE_URI,
          _meta: { [CODEX_STATE_META_KEY]: makeJjState('working') },
        },
      });
      const jjPoll2Ms = performance.now() - jjPoll2Start;
      const jjText2 = (jjRes2?.result as { contents: Array<{ text: string }> }).contents[0].text;
      expect(jjText2).not.toBe('null');
      expect(jjText2).toContain('2s');
      expect(jjPoll2Ms).toBeLessThan(700);

      // Once background jj settles, follow-up poll serves bookmark & change_id from warm jj cache
      let warmedJjText = jjText2;
      let jjId = 32;
      const jjDeadline = Date.now() + 3_000;
      while (!warmedJjText.includes('qpvuntsm') && Date.now() < jjDeadline) {
        await new Promise((r) => setTimeout(r, 150));
        jjClock += 1_000;
        const nextRes = await jjHandler({
          jsonrpc: '2.0',
          id: jjId,
          method: 'resources/read',
          params: {
            uri: CODEX_RESOURCE_URI,
            _meta: { [CODEX_STATE_META_KEY]: makeJjState('idle') },
          },
        });
        warmedJjText = (nextRes?.result as { contents: Array<{ text: string }> }).contents[0].text;
        jjId += 1;
      }
      expect(warmedJjText).toContain('feat/jj-mcp');
      expect(warmedJjText).toContain('qpvuntsm');

      const jjRuns = fs.existsSync(jjCountFile)
        ? fs.readFileSync(jjCountFile, 'utf8').trim().split('\n').filter(Boolean).length
        : 0;
      expect(jjRuns).toBe(1);
    } finally {
      if (prevPath === undefined) {
        delete process.env.PATH;
      } else {
        process.env.PATH = prevPath;
      }
      if (prevNoNet === undefined) {
        delete process.env.XSTATUSLINE_NO_NETWORK;
      } else {
        process.env.XSTATUSLINE_NO_NETWORK = prevNoNet;
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('commits slow post-timeout renders to lastGoodTree/lastGoodReadText without clobbering newer renders, and records speed/session trackers during overlapping polls', async () => {
    // 1. Post-timeout `.then()` commits a slow render (e.g. 700-999ms) to lastGoodTree
    let releaseSlow1!: () => void;
    const slowGate1 = new Promise<void>((resolve) => {
      releaseSlow1 = resolve;
    });
    let callCount = 0;
    const handler = createCodexMcpHandler(
      async (rawState) => {
        callCount += 1;
        const tag = (rawState as { tag?: string } | undefined)?.tag ?? 'x';
        if (callCount === 1) {
          await slowGate1;
          return `LATE-${tag}`;
        }
        // Poll #2 also times out (simulating repeated 800ms renders on 1s cadence)
        if (callCount === 2) {
          await new Promise((r) => setTimeout(r, 150));
          return `SECOND-${tag}`;
        }
        return `FAST-${tag}`;
      },
      { renderTimeoutMs: 50 },
    );

    const makeReadReq = (id: number, tag: string) => ({
      jsonrpc: '2.0',
      id,
      method: 'resources/read',
      params: { uri: CODEX_RESOURCE_URI, _meta: { [CODEX_STATE_META_KEY]: { tag } } },
    });

    // Poll #1 times out at 50ms -> returns null initially
    const res1 = await handler(makeReadReq(1, 'P1'));
    expect((res1?.result as { contents: Array<{ text: string }> }).contents[0].text).toBe('null');

    // Poll #1 finishes after timeout -> updates lastGoodTree in background!
    releaseSlow1();
    await new Promise((r) => setTimeout(r, 20));

    // Poll #2 times out too -> MUST serve `LATE-P1` instead of staying permanently blank!
    const res2 = await handler(makeReadReq(2, 'P2'));
    expect((res2?.result as { contents: Array<{ text: string }> }).contents[0].text).toBe(
      JSON.stringify('LATE-P1'),
    );

    // 2. Stale late completion (readSeq < lastGoodSeq) must NOT overwrite a newer committed tree
    let releaseVerySlow!: () => void;
    const verySlowGate = new Promise<void>((resolve) => {
      releaseVerySlow = resolve;
    });
    let seqCalls = 0;
    const seqHandler = createCodexMcpHandler(
      async () => {
        seqCalls += 1;
        if (seqCalls === 1) {
          await verySlowGate;
          return 'STALE-LATE-1';
        }
        if (seqCalls === 2) {
          return 'FRESH-2';
        }
        throw new Error('force fallback');
      },
      { renderTimeoutMs: 50 },
    );

    const s1 = await seqHandler(makeReadReq(10, 'S1'));
    expect((s1?.result as { contents: Array<{ text: string }> }).contents[0].text).toBe('null');
    const s2 = await seqHandler(makeReadReq(11, 'S2'));
    expect((s2?.result as { contents: Array<{ text: string }> }).contents[0].text).toBe(
      JSON.stringify('FRESH-2'),
    );
    releaseVerySlow();
    await new Promise((r) => setTimeout(r, 20));
    const s3 = await seqHandler(makeReadReq(12, 'S3'));
    expect((s3?.result as { contents: Array<{ text: string }> }).contents[0].text).toBe(
      JSON.stringify('FRESH-2'),
    );

    // 3. startCodexMcpServer updates `lastGoodReadText` when a late post-timeout render finishes
    let releaseServerSlow!: () => void;
    const serverSlowGate = new Promise<void>((resolve) => {
      releaseServerSlow = resolve;
    });
    let releaseServerSecond!: () => void;
    const serverSecondGate = new Promise<void>((resolve) => {
      releaseServerSecond = resolve;
    });
    let serverCalls = 0;
    const srvIn = new PassThrough();
    const srvOut = new PassThrough();
    let srvRaw = '';
    srvOut.setEncoding('utf8');
    srvOut.on('data', (chunk: string) => {
      srvRaw += chunk;
    });
    const srv = startCodexMcpServer(
      async () => {
        serverCalls += 1;
        if (serverCalls === 1) {
          await serverSlowGate;
          return 'LATE-SERVER-TREE';
        }
        await serverSecondGate;
        return 'SECOND-SERVER-TREE';
      },
      { input: srvIn, output: srvOut, renderTimeoutMs: 50 },
    );

    srvIn.write(`${JSON.stringify(makeReadReq(1, 'A'))}\n`);
    // Wait for Poll #1 to time out (50ms), then complete late
    await new Promise((r) => setTimeout(r, 80));
    releaseServerSlow();
    await new Promise((r) => setTimeout(r, 20));

    // Burst 3 overlapping polls so #3 is coalesced and answered immediately with `lastGoodReadText`
    srvIn.write(`${JSON.stringify(makeReadReq(2, 'B'))}\n`);
    srvIn.write(`${JSON.stringify(makeReadReq(3, 'C'))}\n`);
    srvIn.write(`${JSON.stringify(makeReadReq(4, 'D'))}\n`);
    await new Promise((r) => setTimeout(r, 20));
    releaseServerSecond();
    srvIn.end();
    await srv.closed;

    const srvResponses = srvRaw
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as JsonRpcResponse);
    const byId = new Map(srvResponses.map((r) => [r.id, r]));
    // Coalesced poll #3 received the late-committed `LATE-SERVER-TREE`, NOT `'null'`!
    expect((byId.get(3)?.result as { contents: Array<{ text: string }> }).contents[0].text).toBe(
      JSON.stringify('LATE-SERVER-TREE'),
    );

    // 4. createCodexMcpRenderFn records speedTracker & sessionTracker BEFORE inFlightRender early return
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xsl-codex-overlap-trackers-'));
    const cfgPath = path.join(tmpDir, 'settings.json');
    try {
      const cfg = createDefaultConfig();
      cfg.overrides.codex = {
        powerline: { enabled: false },
        maxLines: 1,
        lines: [
          [
            { id: '1', type: 'turn-count' },
            { id: '2', type: 'token-speed', style: 'compact', hideWhenZero: false },
          ],
        ],
      };
      fs.writeFileSync(cfgPath, JSON.stringify(cfg), 'utf8');

      let releaseOverlapWidth!: () => void;
      const overlapWidthGate = new Promise<void>((resolve) => {
        releaseOverlapWidth = resolve;
      });
      let widthCalls = 0;
      let clock = 100_000;
      const overlapRenderFn = createCodexMcpRenderFn({
        configPath: cfgPath,
        skipEnrichers: true,
        now: () => clock,
        widthTracker: {
          resolveWidth: async () => {
            widthCalls += 1;
            if (widthCalls === 1) {
              await overlapWidthGate;
            }
            return 120;
          },
          clear: () => {},
        },
      });

      const makeUsageState = (agentState: string, outTok: number) => ({
        app: { cli_version: '0.173.0', display_mode: 'standard' },
        thread: {
          id: 'thr_overlap',
          agent: { state: agentState },
          model: { display_name: 'GPT-6.2-Sol', id: 'gpt-6.2-sol' },
          workspace: { cwd: tmpDir },
          usage: {
            total: { output_tokens: outTok, total_input_tokens: 1_000 },
          },
        },
      });

      // Poll #1 starts thinking (Turn 1) and stays in flight on slow width probe
      const p1 = overlapRenderFn(makeUsageState('thinking', 100));
      await new Promise((r) => setTimeout(r, 15));

      // Poll #2 arrives while Poll #1 is still in flight -> transitions to `idle` and flushes +200 tokens over 2s
      clock += 2_000;
      const overlapRes = await overlapRenderFn(makeUsageState('idle', 300));
      expect(overlapRes).toBeNull(); // early return from inFlightRender

      // Poll #1 completes
      releaseOverlapWidth();
      await p1;

      // Poll #3 starts a new `thinking` turn -> MUST observe Turn 2 (proving `idle` in Poll #2 was NOT dropped)
      // and carry the recorded speed EMA (100 tok/s from Poll #2)!
      clock += 1_000;
      const p3Tree = JSON.stringify(await overlapRenderFn(makeUsageState('thinking', 300)));
      expect(p3Tree).toContain('2 turns');
      expect(p3Tree).toContain('100');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
