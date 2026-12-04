import type { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createCodexMcpRenderFn } from '../src/commands/mcp-cmd.js';
import { createDefaultConfig } from '../src/config/defaults.js';
import { runPipeline } from '../src/core/pipeline.js';
import { APP_VERSION } from '../src/core/version.js';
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

  it('matches interactive Codex TTYs by cwd, caches widths with TTL resize refresh, and respects COLUMNS/TMUX fallbacks', async () => {
    // 1. Explicit COLUMNS env takes immediate priority
    const envTracker = createCodexWidthTracker({
      env: { COLUMNS: '142' },
      discoverCodexProcesses: async () => {
        throw new Error('should not run when COLUMNS is set');
      },
    });
    expect(await envTracker.resolveWidth({})).toBe(142);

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

    // 5. Windows returns undefined gracefully
    const winTracker = createCodexWidthTracker({ env: {}, platform: 'win32' });
    expect(await winTracker.resolveWidth({})).toBeUndefined();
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
});
