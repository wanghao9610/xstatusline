import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseAgyPayload } from '../src/adapters/agy.js';
import { codexAdapter } from '../src/adapters/codex.js';
import { getTokenCacheSemantics } from '../src/adapters/shared.js';
import { enrichCodexSubagentTokens, uuidV7TimestampMs } from '../src/enrichers/codex-subagents.js';
import { enrichTranscript } from '../src/enrichers/transcript.js';

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeJsonl(filePath: string, records: unknown[]): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${records.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('AGY session token totals', () => {
  // AGY 1.5.27 payload: `total_input_tokens` is the live context (= used_percentage x window).
  function parseLiveAgy(transcriptPath: string) {
    return parseAgyPayload({
      cwd: '/tmp',
      transcript_path: transcriptPath,
      model: { id: 'gemini-4-hydrogen', display_name: 'Gemini 4 Hydrogen' },
      context_window: {
        total_input_tokens: 15_304,
        total_output_tokens: 680,
        context_window_size: 1_048_576,
        used_percentage: 1.459503173828125,
        remaining_percentage: 98.54049682617188,
        current_usage: {
          input_tokens: 2_283,
          output_tokens: 207,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 8_781,
        },
      },
    });
  }

  function planner(step: number, input: number, cacheRead: number, output: number) {
    return {
      step_index: step,
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      status: 'DONE',
      created_at: `2026-12-09T09:3${step}:00Z`,
      input_tokens: input,
      cache_read_tokens: cacheRead,
      output_tokens: output,
    };
  }

  function writeConversation(brain: string, id: string, steps: unknown[], children: string[] = []) {
    const sys = path.join(brain, id, '.system_generated');
    writeJsonl(path.join(sys, 'logs', 'transcript.jsonl'), [
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-09T09:30:00Z' },
      ...steps,
    ]);
    fs.mkdirSync(path.join(sys, 'subagents'), { recursive: true });
    for (const child of children) {
      fs.writeFileSync(
        path.join(sys, 'subagents', `${child}.json`),
        JSON.stringify({ conversationId: child, state: 'SUBAGENT_STATE_KILLED' }),
      );
    }
    return path.join(sys, 'logs', 'transcript.jsonl');
  }

  it('treats AGY total_input_tokens as the live context, not a session sum', () => {
    const ctx = parseLiveAgy('/tmp/xsl-agy-unused/transcript.jsonl');
    expect(ctx.contextWindow?.usedTokens).toBe(15_304);
    expect(getTokenCacheSemantics(ctx.tokens)).toMatchObject({
      totalsScope: 'context',
      inputIncludesCache: true,
    });
  });

  it('keeps legacy AGY totals that do not match the context size', () => {
    const ctx = parseAgyPayload({
      cwd: '/tmp',
      context_window: {
        total_input_tokens: 184_200,
        total_output_tokens: 28_600,
        context_window_size: 1_048_576,
        used_percentage: 4,
      },
    });
    expect(getTokenCacheSemantics(ctx.tokens)?.totalsScope).toBeUndefined();
    expect(ctx.tokens).toMatchObject({ input: 184_200, output: 28_600, total: 212_800 });
  });

  it('sums the main conversation and nested subagent conversations, cache included', async () => {
    const brain = path.join(createTempDir('xsl-agy-subagents-'), 'brain');
    const mainPath = writeConversation(
      brain,
      'main-0f2a',
      [planner(1, 10_105, 0, 255), planner(4, 2_542, 7_881, 183), planner(8, 2_283, 8_781, 242)],
      ['child-3fc4'],
    );
    writeConversation(
      brain,
      'child-3fc4',
      [planner(1, 8_000, 0, 500), planner(3, 392, 3_384, 83)],
      [
        'grandchild-9a',
        'main-0f2a', // cycle guard
      ],
    );
    writeConversation(brain, 'grandchild-9a', [planner(1, 1_000, 500, 100)]);

    const enriched = await enrichTranscript(parseLiveAgy(mainPath), {
      needSessionTokens: true,
      cacheDir: createTempDir('xsl-agy-subagents-cache-'),
      now: Date.parse('2026-12-09T09:40:00Z'),
    });
    // main 31_592 in / 680 out; child 11_776 / 583; grandchild 1_500 / 100
    expect(enriched.tokens).toMatchObject({ input: 44_868, output: 1_363, total: 46_231 });
    expect(getTokenCacheSemantics(enriched.tokens)?.totalsScope).toBe('session');
  });
});

describe('Codex subagent thread tokens', () => {
  const PARENT = '01a22b58-94c2-7b20-a662-a1434f6f4dd7';
  const CHILD_A = '01a22b84-78a5-7963-8e55-ee1bc917a0ea';
  const CHILD_B = '01a22b85-410f-73e0-8350-a7ff92d36d72';
  const GRANDCHILD = '01a22b86-0000-7000-8000-000000000001';
  const OTHER = '01a22b87-0000-7000-8000-000000000002';
  const now = Date.parse('2026-11-30T12:00:00Z');

  function tokenCount(ordinal: number, input: number, cached: number, output: number) {
    return {
      ordinal,
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: {
            input_tokens: input,
            cached_input_tokens: cached,
            output_tokens: output,
            total_tokens: input + output,
          },
        },
      },
    };
  }

  function writeRollout(
    codexHome: string,
    id: string,
    meta: Record<string, unknown>,
    events: unknown[],
  ): void {
    const created = new Date(uuidV7TimestampMs(id)!);
    const dir = path.join(
      codexHome,
      'sessions',
      String(created.getFullYear()),
      String(created.getMonth() + 1).padStart(2, '0'),
      String(created.getDate()).padStart(2, '0'),
    );
    writeJsonl(path.join(dir, `rollout-2026-11-30T00-00-00-${id}.jsonl`), [
      { ordinal: 0, type: 'session_meta', payload: { id, base_instructions: 'x', ...meta } },
      ...events,
    ]);
  }

  function parseCodex(threadId: string) {
    return codexAdapter.parse(
      {
        thread: {
          id: threadId,
          workspace: { cwd: '/tmp' },
          usage: {
            total: {
              total_input_tokens: 1_000_000,
              cache_read_input_tokens: 900_000,
              output_tokens: 5_000,
            },
          },
        },
      },
      { terminalWidth: 120 },
    );
  }

  it('decodes UUIDv7 thread creation time', () => {
    expect(new Date(uuidV7TimestampMs(CHILD_A)!).toISOString()).toBe('2026-11-30T08:13:51.653Z');
    expect(uuidV7TimestampMs('thr_0196f8b2a1c4')).toBeUndefined();
  });

  it("adds each descendant thread's own usage, excluding history inherited by forked children", async () => {
    const codexHome = createTempDir('xsl-codex-home-');
    writeRollout(codexHome, PARENT, {}, [tokenCount(3, 1_000_000, 900_000, 5_000)]);
    writeRollout(codexHome, CHILD_A, { parent_thread_id: PARENT }, [
      tokenCount(2, 50_000, 40_000, 300),
      tokenCount(4, 79_016, 56_064, 316),
    ]);
    // Forked from CHILD_A: its copied history (ordinal < 5) carries CHILD_A's final total.
    writeRollout(
      codexHome,
      CHILD_B,
      { parent_thread_id: PARENT, subagent_history_start_ordinal: 5 },
      [
        tokenCount(4, 79_016, 56_064, 316),
        tokenCount(15, 111_279, 90_000, 400),
        tokenCount(25, 181_159, 149_120, 614),
      ],
    );
    writeRollout(codexHome, GRANDCHILD, { parent_thread_id: CHILD_A }, [
      tokenCount(2, 1_000, 0, 10),
    ]);
    writeRollout(codexHome, OTHER, { parent_thread_id: '01a22b00-0000-7000-8000-000000000000' }, [
      tokenCount(2, 999_999, 0, 999),
    ]);

    const opts = {
      env: { HOME: codexHome, CODEX_HOME: codexHome },
      cacheDir: createTempDir('xsl-codex-cache-'),
      now,
    };
    const enriched = await enrichCodexSubagentTokens(parseCodex(PARENT), opts);
    // children: A 79_016/316, B 102_143/298, grandchild 1_000/10
    expect(enriched.tokens).toMatchObject({
      input: 1_182_159,
      output: 5_624,
      total: 1_187_783,
      cachedRead: 900_000,
    });

    expect(enriched.promptCache?.hitRatio).toBe(0.9);
    expect(getTokenCacheSemantics(enriched.tokens)?.sessionCacheTotalInput).toBe(1_000_000);
    // Warm cache yields the same totals.
    const again = await enrichCodexSubagentTokens(parseCodex(PARENT), opts);
    expect(again.tokens).toMatchObject({ input: 1_182_159, output: 5_624, total: 1_187_783 });
  });

  it('is a no-op without children or without a UUID thread id', async () => {
    const codexHome = createTempDir('xsl-codex-home-empty-');
    writeRollout(codexHome, PARENT, {}, [tokenCount(3, 1_000_000, 900_000, 5_000)]);
    const opts = { env: { HOME: codexHome, CODEX_HOME: codexHome }, cacheDir: codexHome, now };
    const ctx = parseCodex(PARENT);
    expect(await enrichCodexSubagentTokens(ctx, opts)).toBe(ctx);
    const fake = parseCodex('thr_0196f8b2a1c4');
    expect(await enrichCodexSubagentTokens(fake, opts)).toBe(fake);
  });
});
