import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import stringWidth from 'string-width';
import ts from 'typescript';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { generatePiExtensionSource } from '../src/installers/pi-extension.js';

/**
 * Runs the generated extension against a mocked Pi host. The renderer command is a small script
 * that records each payload and prints fixed footer lines.
 */

// Payloads and host mocks are loosely typed JSON.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;
type Handler = (event: Json, ctx: Json) => unknown;

const FOOTER_LINES = [
  `\x1b[48;2;1;2;3m π PI \x1b[0m \x1b]8;;file:///tmp/work\x1b\\📂 ${'long-directory/'.repeat(5)}\x1b]8;;\x1b\\ ⏳ 5h`,
  `\x1b[1m${'状态 ⚡️ '.repeat(12)}\x1b[0m`,
];

let dir: string;
let activate: (pi: Json) => void;

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xsl-pi-ext-'));
  const renderer = path.join(dir, 'renderer.mjs');
  fs.writeFileSync(
    renderer,
    `import fs from 'node:fs';
const payload = JSON.parse(fs.readFileSync(0, 'utf8'));
fs.appendFileSync(process.env.XSL_TEST_PAYLOADS, JSON.stringify(payload) + '\\n');
process.stdout.write(${JSON.stringify(FOOTER_LINES.join('\n'))});
`,
  );
  const source = generatePiExtensionSource({
    spec: { command: process.execPath, args: [renderer], shellCommand: 'renderer' },
    refreshInterval: null,
  });
  const { outputText, diagnostics } = ts.transpileModule(source, {
    reportDiagnostics: true,
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  });
  expect(diagnostics).toEqual([]);
  const compiled = path.join(dir, 'extension.mjs');
  fs.writeFileSync(compiled, outputText);
  ({ default: activate } = await import(/* @vite-ignore */ pathToFileURL(compiled).href));
});

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

let clock = 0;
let stopHost: (() => void) | undefined;
let hostCount = 0;

beforeEach(() => {
  clock = 1_800_000_000_000;
  vi.spyOn(Date, 'now').mockImplementation(() => clock);
});

afterEach(() => {
  stopHost?.();
  stopHost = undefined;
});

async function startHost(
  options: { entries?: Json[]; settings?: Json; model?: Json; header?: Json } = {},
) {
  const payloadFile = path.join(dir, `payloads-${(hostCount += 1)}.jsonl`);
  fs.writeFileSync(payloadFile, '');
  process.env.XSL_TEST_PAYLOADS = payloadFile;

  const handlers = new Map<string, Handler>();
  let command: (args: string, ctx: Json) => Promise<void> = async () => {};
  let footer: { render(width: number): string[] } | undefined;
  const entries = options.entries ?? [];
  const host = {
    idle: true,
    sessionName: 'start',
    contextUsage: { tokens: 1000, percent: 0.5, contextWindow: 200_000 } as Json,
  };
  const ctx: Json = {
    hasUI: true,
    mode: 'tui',
    cwd: dir,
    model: options.model ?? { id: 'm', provider: 'p', reasoning: true, contextWindow: 200_000 },
    isIdle: () => host.idle,
    hasPendingMessages: () => false,
    getContextUsage: () => host.contextUsage,
    sessionManager: {
      getEntries: () => entries,
      getHeader: () => options.header ?? null,
      getSessionId: () => 'session',
      getLeafId: () => String(entries.length),
      getSessionName: () => host.sessionName,
    },
    ui: {
      setFooter: (factory: (tui: Json, theme: Json, data: Json) => typeof footer) => {
        footer = factory({ requestRender() {} }, {}, {});
      },
    },
  };
  activate({
    on: (event: string, handler: Handler) => handlers.set(event, handler),
    registerCommand: (_name: string, spec: Json) => {
      command = spec.handler;
    },
    getSettings: () => options.settings ?? {},
    getThinkingLevel: () => 'high',
  });
  stopHost = () => void handlers.get('session_shutdown')?.({}, ctx);

  const payloads = (): Json[] =>
    fs
      .readFileSync(payloadFile, 'utf8')
      .split('\n')
      .slice(0, -1)
      .map((line) => JSON.parse(line));
  const waitForPayload = (matches: (payload: Json) => boolean) =>
    vi.waitFor(
      () => {
        const last = payloads().at(-1);
        if (!last || !matches(last)) throw new Error(`no match, last: ${JSON.stringify(last)}`);
        return last;
      },
      { timeout: 4000, interval: 10 },
    );

  const emit = async (event: string, data: Json = {}) => {
    await handlers.get(event)?.(data, ctx);
  };
  await emit('session_start');
  await waitForPayload(() => true);

  let snapshots = 0;
  return {
    host,
    entries,
    emit,
    waitForPayload,
    render: (width: number) => footer!.render(width),
    /** Force a render and return the payload that describes the current state. */
    snapshot: async () => {
      const name = `snapshot-${(snapshots += 1)}`;
      host.sessionName = name;
      await command('refresh', ctx);
      return waitForPayload((payload) => payload.session_name === name);
    },
  };
}

function userMessage(): Json {
  return { type: 'message', message: { role: 'user', content: 'hi' } };
}

function assistantMessage(input: number, cacheRead: number, cacheWrite: number, output = 50): Json {
  return {
    type: 'message',
    message: {
      role: 'assistant',
      timestamp: clock,
      usage: {
        input,
        output,
        cacheRead,
        cacheWrite,
        totalTokens: input + output + cacheRead + cacheWrite,
        cost: { total: 0.01 },
      },
    },
  };
}

describe('Pi extension runtime', () => {
  it('never returns a line wider than the terminal, even before the next render finishes', async () => {
    const pi = await startHost();
    await vi.waitFor(() => expect(pi.render(200)).toEqual(FOOTER_LINES), { timeout: 4000 });

    for (const width of [70, 41, 13, 1]) {
      const lines = pi.render(width);
      expect(lines).toHaveLength(2);
      for (const line of lines) {
        expect(stringWidth(line)).toBeLessThanOrEqual(width);
      }
    }
    // A cut inside the hyperlink still closes it.
    expect(pi.render(41)[0]).toMatch(/\x1b\]8;;\x1b\\\x1b\[0m$/);
    expect(pi.render(200)).toEqual(FOOTER_LINES);
  });

  it('returns to idle after a manual compaction, which ends without a further event', async () => {
    const pi = await startHost();
    pi.host.idle = false;
    await pi.emit('session_compact', { reason: 'manual', compactionEntry: { id: 'c1' } });
    await pi.waitForPayload((payload) => payload.agent_state === 'working');

    pi.host.idle = true;
    await pi.waitForPayload((payload) => payload.agent_state === 'idle');
  });

  it('returns to idle when the agent settles', async () => {
    const pi = await startHost();
    pi.host.idle = false;
    await pi.emit('agent_start');
    await pi.emit('agent_end');
    expect((await pi.snapshot()).agent_state).toBe('working');

    pi.host.idle = true;
    await pi.emit('agent_settled');
    await pi.waitForPayload((payload) => payload.agent_state === 'idle');
  });

  it('measures API time from the request and output speed from the stream', async () => {
    const pi = await startHost();
    pi.host.idle = false;
    await pi.emit('agent_start');
    await pi.emit('turn_start');
    clock += 5000; // Work before the request, such as compaction, is not API time.
    await pi.emit('before_provider_request');
    clock += 1500;
    await pi.emit('message_start', { message: { role: 'assistant' } });
    clock += 500;
    await pi.emit('message_end', assistantMessage(12_000, 0, 0, 100));

    const payload = await pi.snapshot();
    expect(payload.cost.total_api_duration_ms).toBe(2000);
    expect(payload.speed).toEqual({
      output_tok_per_sec: 200,
      input_tok_per_sec: 6000,
      total_tok_per_sec: 6050,
    });
  });

  it('measures first to last nonempty Pi content deltas and clears history when switching models', async () => {
    const pi = await startHost();
    await pi.emit('agent_start');
    await pi.emit('turn_start');
    await pi.emit('message_start', { message: { role: 'assistant' } });
    clock += 100;
    await pi.emit('message_update', { assistantMessageEvent: { type: 'text_delta', delta: '' } });
    clock += 400;
    await pi.emit('message_update', {
      assistantMessageEvent: { type: 'thinking_delta', delta: 'a' },
    });
    clock += 1000;
    await pi.emit('message_update', { assistantMessageEvent: { type: 'text_delta', delta: 'b' } });
    clock += 500;
    await pi.emit('message_end', assistantMessage(100, 300, 100, 101));
    const payload = await pi.snapshot();
    expect(payload.speed.output_tok_per_sec).toBe(100);
    expect(payload.speed_batches).toMatchObject([
      { ms: 1000, apiMs: 2000, input: 500, streamed: true },
    ]);
    await pi.emit('model_select');
    expect((await pi.snapshot()).speed_batches).toEqual([]);
  });

  it('replaces the previous stream speed on short and unmeasurable assistant calls', async () => {
    const pi = await startHost();
    for (const [ms, tokens, expected] of [
      [1000, 100, 100],
      [50, 10, 200],
      [0, 1, undefined],
    ] as const) {
      await pi.emit('turn_start');
      await pi.emit('message_start', { message: { role: 'assistant' } });
      clock += ms;
      await pi.emit('message_end', assistantMessage(100, 0, 0, tokens));
      expect((await pi.snapshot()).speed?.output_tok_per_sec).toBe(expected);
    }
  });

  it('counts user turns and times the whole run across tool calls and retries', async () => {
    const pi = await startHost();
    pi.host.idle = false;
    pi.entries.push(userMessage());
    await pi.emit('agent_start');
    for (let step = 0; step < 3; step += 1) {
      await pi.emit('turn_start');
      clock += 2000;
      pi.entries.push(assistantMessage(1000, 0, 0));
      await pi.emit('turn_end');
    }
    let payload = await pi.snapshot();
    expect(payload.session).toMatchObject({ turn_count: 1, turn_duration_ms: 6000 });

    // An automatic retry restarts the agent before the run settles.
    await pi.emit('agent_end');
    clock += 1000;
    await pi.emit('agent_start');
    clock += 1000;
    await pi.emit('agent_end');
    pi.host.idle = true;
    await pi.emit('agent_settled');
    clock += 60_000;
    payload = await pi.snapshot();
    expect(payload.session).toMatchObject({ turn_count: 1, turn_duration_ms: 8000 });

    pi.host.idle = false;
    pi.entries.push(userMessage());
    await pi.emit('agent_start');
    clock += 300;
    payload = await pi.snapshot();
    expect(payload.session).toMatchObject({ turn_count: 2, turn_duration_ms: 300 });
  });

  it('classifies compactions by their trigger, not by who wrote the summary', async () => {
    const compaction = (id: string, fromHook = false) => ({ type: 'compaction', id, fromHook });
    const pi = await startHost({ entries: [compaction('before-restart', true)] });
    for (const [id, reason] of [
      ['a', 'manual'],
      ['b', 'threshold'],
      ['c', 'overflow'],
    ] as const) {
      pi.entries.push(compaction(id, id === 'b'));
      await pi.emit('session_compact', { reason, compactionEntry: { id } });
    }
    const { session } = await pi.snapshot();
    expect(session.compaction_count).toBe(4);
    expect(session.compaction_details).toMatchObject({ auto: 2, manual: 1, unknown: 1 });
  });

  it('reports an unknown context size after a compaction', async () => {
    const pi = await startHost({ entries: [assistantMessage(90_000, 0, 0)] });
    pi.host.contextUsage = { tokens: null, percent: null, contextWindow: 200_000 };
    const { context_window: context } = await pi.snapshot();
    expect(context.used_tokens).toBeNull();
    expect(context).not.toHaveProperty('used_percentage');
    expect(context.context_window_size).toBe(200_000);
  });

  it('counts a cache miss only when cached content was billed again', async () => {
    const cacheStats = async (entries: Json[]) => {
      const pi = await startHost({ entries });
      const { prompt_cache: cache } = await pi.snapshot();
      stopHost?.();
      return [cache.misses, cache.requests, cache.miss_recache_tokens];
    };
    // Provider without caching.
    expect(
      await cacheStats([5000, 6000, 7000].map((input) => assistantMessage(input, 0, 0))),
    ).toEqual([0, 0, undefined]);
    // The prompt after a compaction is new content.
    expect(
      await cacheStats([
        assistantMessage(0, 0, 50_000),
        assistantMessage(100, 50_000, 500),
        { type: 'compaction', id: 'c' },
        assistantMessage(100, 2000, 6000),
      ]),
    ).toEqual([0, 3, undefined]);
    // A real miss, on a provider that only reports cache reads.
    expect(
      await cacheStats([assistantMessage(1000, 9000, 0), assistantMessage(12_000, 0, 0)]),
    ).toEqual([1, 2, 10_000]);
  });

  it('honors per-model compaction reserves', async () => {
    const compaction = {
      reserveTokens: 20_000,
      modelOverrides: { 'p/m': { reserveTokens: 60_000 } },
    };
    const usable = async (options: Parameters<typeof startHost>[0]) => {
      const pi = await startHost(options);
      const payload = await pi.snapshot();
      stopHost?.();
      return payload.context_window.usable_threshold_percent;
    };
    expect(await usable({ settings: { compaction } })).toBe(70);
    expect(
      await usable({
        settings: { compaction },
        model: { id: 'other', provider: 'p', contextWindow: 200_000 },
      }),
    ).toBe(90);
    expect(await usable({})).toBe(91.8);
  });

  it('reports the thinking state while reasoning is streamed', async () => {
    const pi = await startHost();
    const stream = (type: string) =>
      pi.emit('message_update', { assistantMessageEvent: { type, contentIndex: 0 } });
    pi.host.idle = false;
    await pi.emit('agent_start');
    await pi.emit('message_start', { message: { role: 'assistant' } });
    expect((await pi.snapshot()).agent_state).toBe('working');

    await stream('thinking_start');
    await stream('thinking_delta');
    await pi.waitForPayload((payload) => payload.agent_state === 'thinking');
    await stream('thinking_end');
    await stream('text_start');
    await pi.waitForPayload((payload) => payload.agent_state === 'working');

    await stream('thinking_start');
    await pi.emit('message_end', assistantMessage(10, 0, 0));
    expect((await pi.snapshot()).agent_state).toBe('working');

    await pi.emit('tool_execution_start');
    await stream('thinking_delta');
    expect((await pi.snapshot()).agent_state).toBe('tool_use');
  });

  it('reports cost copied from a parent session by a fork separately', async () => {
    const at = (entry: Json, timestamp: string): Json => ({ ...entry, timestamp });
    const entries = [
      at(userMessage(), '2026-12-22T10:00:00.000Z'),
      at(assistantMessage(100, 0, 0), '2026-12-22T10:00:05.000Z'),
      at(assistantMessage(100, 0, 0), '2026-12-22T11:00:05.000Z'),
    ];
    const forked = await startHost({ entries, header: { timestamp: '2026-12-22T11:00:00.000Z' } });
    expect((await forked.snapshot()).cost).toMatchObject({ total_usd: 0.02, inherited_usd: 0.01 });
    stopHost?.();

    const regular = await startHost({ entries, header: { timestamp: '2026-12-22T09:59:59.000Z' } });
    expect((await regular.snapshot()).cost).not.toHaveProperty('inherited_usd');
  });
});
