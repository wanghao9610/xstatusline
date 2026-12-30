import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseAgyPayload } from '../src/adapters/agy.js';
import { claudeAdapter } from '../src/adapters/claude.js';
import { getTokenCacheSemantics } from '../src/adapters/shared.js';
import {
  CACHE_PRUNE_GRACE_MS,
  COMPILE_CACHE_SUBDIR,
  hashCacheKey,
  pruneCacheDir,
  readCache,
  writeCache,
} from '../src/enrichers/cache.js';
import {
  enrichAgySessionClock,
  enrichTranscript,
  isPastDeadline,
} from '../src/enrichers/transcript.js';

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

function parseLiveClaude(transcriptPath: string, cwd: string) {
  return claudeAdapter.parse({
    cwd,
    transcript_path: transcriptPath,
    cost: { total_duration_ms: 60_000 },
    context_window: {
      context_window_size: 200_000,
      total_input_tokens: 50_505,
      total_output_tokens: 400,
      current_usage: {
        input_tokens: 5,
        output_tokens: 400,
        cache_creation_input_tokens: 500,
        cache_read_input_tokens: 50_000,
      },
    },
  });
}

function agyPlanner(step: number, input: number, cacheRead: number, output: number, pad?: string) {
  return {
    step_index: step,
    type: 'PLANNER_RESPONSE',
    source: 'MODEL',
    status: 'DONE',
    created_at: new Date(Date.parse('2026-12-09T09:30:00Z') + step * 1_000).toISOString(),
    input_tokens: input,
    cache_read_tokens: cacheRead,
    output_tokens: output,
    ...(pad ? { text: pad } : {}),
  };
}

function writeAgyConversation(
  brain: string,
  id: string,
  steps: unknown[],
  children: string[] = [],
): string {
  const sys = path.join(brain, id, '.system_generated');
  const transcriptPath = path.join(sys, 'logs', 'transcript.jsonl');
  writeJsonl(transcriptPath, [
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-09T09:30:00Z' },
    ...steps,
  ]);
  if (children.length > 0) {
    fs.mkdirSync(path.join(sys, 'subagents'), { recursive: true });
    for (const child of children) {
      fs.writeFileSync(
        path.join(sys, 'subagents', `${child}.json`),
        JSON.stringify({ conversationId: child, state: 'SUBAGENT_STATE_DONE' }),
      );
    }
  }
  return transcriptPath;
}

/** Build a multi-chunk AGY transcript (~700 KiB, ~3x 256 KiB scan chunks). */
function buildMultiChunkSteps(
  count: number,
  stepOffset = 1,
  padSize = 10_000,
): Array<ReturnType<typeof agyPlanner>> {
  const pad = 'p'.repeat(padSize);
  const steps: Array<ReturnType<typeof agyPlanner>> = [];
  for (let i = 0; i < count; i += 1) {
    steps.push(agyPlanner(stepOffset + i, 100, 900, 50, pad));
  }
  return steps;
}

function wrapHandleRead(
  handle: fsPromises.FileHandle,
  onAfterRead: (len: number, pos: number | null) => void,
): void {
  const realRead = handle.read.bind(handle) as (...args: unknown[]) => Promise<unknown>;
  handle.read = (async (...args: unknown[]) => {
    const result = await realRead(...args);
    const len = typeof args[2] === 'number' ? args[2] : 0;
    const pos = typeof args[3] === 'number' ? args[3] : null;
    onAfterRead(len, pos);
    return result;
  }) as typeof handle.read;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('isPastDeadline helper', () => {
  it('handles undefined, non-finite, future, and expired deadlines', () => {
    expect(isPastDeadline(undefined)).toBe(false);
    expect(isPastDeadline(Number.NaN)).toBe(false);
    expect(isPastDeadline(Number.POSITIVE_INFINITY)).toBe(false);
    expect(isPastDeadline(performance.now() + 60_000)).toBe(false);
    expect(isPastDeadline(performance.now() - 1)).toBe(true);
    expect(isPastDeadline(0)).toBe(true);
    expect(isPastDeadline(-5)).toBe(true);
  });
});

describe('enrichTranscript deadline cancellation', () => {
  const now = Date.parse('2026-12-09T10:00:00Z');

  it('short-circuits immediately when deadlineMs is already expired without opening files or writing cache', async () => {
    const brain = path.join(createTempDir('xsl-deadline-expired-'), 'brain');
    const cacheDir = createTempDir('xsl-deadline-expired-cache-');
    fs.chmodSync(cacheDir, 0o700);

    const mainPath = writeAgyConversation(brain, 'main-exp', buildMultiChunkSteps(70), [
      'child-1',
      'child-2',
    ]);
    writeAgyConversation(brain, 'child-1', [agyPlanner(1, 5_000, 1_000, 200)]);
    writeAgyConversation(brain, 'child-2', [agyPlanner(1, 3_000, 2_000, 150)]);

    const openSpy = vi.spyOn(fsPromises, 'open');
    const baseCtx = parseLiveAgy(mainPath);
    const expired = await enrichTranscript(baseCtx, {
      needSessionTokens: true,
      needSessionCache: true,
      cacheDir,
      now,
      deadlineMs: performance.now() - 1,
    });

    expect(expired).toBe(baseCtx);
    expect(openSpy).not.toHaveBeenCalled();
    expect(fs.readdirSync(cacheDir)).toEqual([]);
    expect(getTokenCacheSemantics(expired.tokens)?.totalsScope).toBe('context');

    openSpy.mockRestore();

    // Without deadline, the same session scans cleanly and returns complete session totals.
    const full = await enrichTranscript(parseLiveAgy(mainPath), {
      needSessionTokens: true,
      needSessionCache: true,
      cacheDir,
      now,
    });
    // main: 70 * (100+900)=70_000 in, 70*50=3_500 out; child-1: 6_000/200; child-2: 5_000/150
    expect(full.tokens).toMatchObject({ input: 81_000, output: 3_850, total: 84_850 });
    expect(getTokenCacheSemantics(full.tokens)?.totalsScope).toBe('session');
  });

  it('stops scanFullSessionCache mid-chunk loop on deadline expiry without reading remaining chunks or writing partial cache', async () => {
    const brain = path.join(createTempDir('xsl-deadline-midchunk-'), 'brain');
    const cacheDir = createTempDir('xsl-deadline-midchunk-cache-');
    fs.chmodSync(cacheDir, 0o700);

    // ~720 KiB -> 3 chunks of 256 KiB during scanFullSessionCache
    const mainPath = writeAgyConversation(brain, 'main-mid', buildMultiChunkSteps(70));
    const stat = fs.statSync(mainPath);
    expect(stat.size).toBeGreaterThan(256 * 1024 * 2);

    let fakeNow = 100;
    const deadlineMs = 200;
    vi.spyOn(performance, 'now').mockImplementation(() => fakeNow);

    const realOpen = fsPromises.open.bind(fsPromises);
    let fullScanChunkReads = 0;
    const readArgs: Array<{ length: number; position: number | null }> = [];
    vi.spyOn(fsPromises, 'open').mockImplementation(async (filePath, ...rest) => {
      const handle = await realOpen(filePath, ...rest);
      wrapHandleRead(handle, (len, pos) => {
        readArgs.push({ length: len, position: pos });
        // First 256 KiB scan chunk read starts at position 0 with length 262_144.
        if (len === 256 * 1024 && pos === 0) {
          fullScanChunkReads += 1;
          fakeNow = 250; // Expire deadline immediately after chunk 1!
        } else if (len === 256 * 1024) {
          fullScanChunkReads += 1;
        }
      });
      return handle;
    });

    const enriched = await enrichTranscript(parseLiveAgy(mainPath), {
      needSessionTokens: true,
      cacheDir,
      now,
      deadlineMs,
    });

    // Stopped right after chunk 1; chunks 2 and 3 and 3-region hash reads were never issued.
    expect(fullScanChunkReads).toBe(1);
    expect(
      readArgs.filter((r) => r.position !== null && r.position > 0 && r.length === 1024),
    ).toEqual([]);
    // Zero partial/corrupt checkpoint written to cache.
    expect(fs.readdirSync(cacheDir)).toEqual([]);
    // Context-scoped totals preserved (not replaced by incomplete tail sums).
    expect(enriched.tokens).toMatchObject({ input: 15_304, output: 680 });
    expect(getTokenCacheSemantics(enriched.tokens)?.totalsScope).toBe('context');
  });

  it('preserves an existing valid v5 checkpoint cache intact if an incremental delta scan hits deadline', async () => {
    const brain = path.join(createTempDir('xsl-deadline-preserve-cache-'), 'brain');
    const cacheDir = createTempDir('xsl-deadline-preserve-cache-dir-');
    fs.chmodSync(cacheDir, 0o700);

    // Phase 1: write initial ~310 KiB transcript and warm cache with no deadline.
    const initialSteps = buildMultiChunkSteps(30, 1);
    const mainPath = writeAgyConversation(brain, 'main-inc', initialSteps);
    const warmed = await enrichTranscript(parseLiveAgy(mainPath), {
      needSessionTokens: true,
      cacheDir,
      now,
    });
    expect(warmed.tokens).toMatchObject({ input: 30_000, output: 1_500, total: 31_500 });

    const cacheFilesBefore = fs.readdirSync(cacheDir).filter((f) => f.endsWith('.json'));
    expect(cacheFilesBefore).toHaveLength(1);
    const cacheFilePath = path.join(cacheDir, cacheFilesBefore[0]!);
    const cachedRawBefore = fs.readFileSync(cacheFilePath, 'utf8');

    // Phase 2: append ~600 KiB (~3 more chunks) and expire deadline after the first delta chunk.
    const appendedSteps = buildMultiChunkSteps(60, 31);
    fs.appendFileSync(
      mainPath,
      `${appendedSteps.map((s) => JSON.stringify(s)).join('\n')}\n`,
      'utf8',
    );

    let fakeNow = 100;
    vi.spyOn(performance, 'now').mockImplementation(() => fakeNow);

    const realOpen = fsPromises.open.bind(fsPromises);
    let deltaChunkReads = 0;
    vi.spyOn(fsPromises, 'open').mockImplementation(async (filePath, ...rest) => {
      const handle = await realOpen(filePath, ...rest);
      wrapHandleRead(handle, (len) => {
        if (len === 256 * 1024) {
          deltaChunkReads += 1;
          fakeNow = 500; // Expire deadline during delta scan
        }
      });
      return handle;
    });

    const aborted = await enrichTranscript(parseLiveAgy(mainPath), {
      needSessionTokens: true,
      cacheDir,
      now: now + 5_000,
      deadlineMs: 200,
    });

    expect(deltaChunkReads).toBe(1);
    expect(getTokenCacheSemantics(aborted.tokens)?.totalsScope).toBe('context');
    // Pre-existing checkpoint file on disk must be byte-for-byte untouched.
    expect(fs.readFileSync(cacheFilePath, 'utf8')).toBe(cachedRawBefore);

    // Phase 3: subsequent scan without deadline resumes cleanly and yields exact 90-step totals.
    vi.restoreAllMocks();
    const completed = await enrichTranscript(parseLiveAgy(mainPath), {
      needSessionTokens: true,
      cacheDir,
      now: now + 10_000,
    });
    expect(completed.tokens).toMatchObject({ input: 90_000, output: 4_500, total: 94_500 });
    expect(getTokenCacheSemantics(completed.tokens)?.totalsScope).toBe('session');
  });

  it('aborts before post-scan 3-region hashFileSlice and before writeCache when deadline expires after chunks complete', async () => {
    const brain = path.join(createTempDir('xsl-deadline-posthash-'), 'brain');
    const cacheDir = createTempDir('xsl-deadline-posthash-cache-');
    fs.chmodSync(cacheDir, 0o700);

    // ~205 KiB: single chunk (< 256 KiB) after default 128 KiB tailOffset > 0
    const mainPath = writeAgyConversation(brain, 'main-hash', buildMultiChunkSteps(20));

    let fakeNow = 100;
    vi.spyOn(performance, 'now').mockImplementation(() => fakeNow);

    const realOpen = fsPromises.open.bind(fsPromises);
    let postScanHashReads = 0;
    vi.spyOn(fsPromises, 'open').mockImplementation(async (filePath, ...rest) => {
      const handle = await realOpen(filePath, ...rest);
      wrapHandleRead(handle, (len) => {
        if (len === 1024) {
          postScanHashReads += 1;
          fakeNow = 500; // Expire during 3-region hashFileSlice -> must NOT call writeCache!
        }
      });
      return handle;
    });

    const enriched = await enrichTranscript(parseLiveAgy(mainPath), {
      needSessionTokens: true,
      cacheDir,
      now,
      deadlineMs: 200,
    });

    expect(postScanHashReads).toBeGreaterThan(0);
    expect(fs.readdirSync(cacheDir)).toEqual([]);
    expect(getTokenCacheSemantics(enriched.tokens)?.totalsScope).toBe('context');

    // Also verify expiring right BEFORE 3-region hashFileSlice skips hash reads altogether.
    vi.restoreAllMocks();
    fakeNow = 100;
    vi.spyOn(performance, 'now').mockImplementation(() => fakeNow);
    let preHashReads = 0;
    vi.spyOn(fsPromises, 'open').mockImplementation(async (filePath, ...rest) => {
      const handle = await realOpen(filePath, ...rest);
      wrapHandleRead(handle, (len, pos) => {
        if (len === 1024) {
          preHashReads += 1;
        }
        // Single-chunk full read covers the entire ~205 KiB file from pos 0.
        if (pos === 0 && len > 150_000) {
          fakeNow = 500;
        }
      });
      return handle;
    });

    const abortedBeforeHash = await enrichTranscript(parseLiveAgy(mainPath), {
      needSessionTokens: true,
      cacheDir,
      now,
      deadlineMs: 200,
    });

    expect(preHashReads).toBe(0);
    expect(fs.readdirSync(cacheDir)).toEqual([]);
    expect(getTokenCacheSemantics(abortedBeforeHash.tokens)?.totalsScope).toBe('context');
  });

  it('stops scanSubagentUsage mid-loop without opening remaining AGY subagents or emitting partial session totals', async () => {
    const brain = path.join(createTempDir('xsl-deadline-subagents-'), 'brain');
    const cacheDir = createTempDir('xsl-deadline-subagents-cache-');
    fs.chmodSync(cacheDir, 0o700);

    const mainPath = writeAgyConversation(
      brain,
      'main-sub',
      [agyPlanner(1, 10_000, 0, 200), agyPlanner(2, 2_000, 8_000, 300)],
      ['child-1', 'child-2', 'child-3', 'child-4'],
    );
    writeAgyConversation(brain, 'child-1', [agyPlanner(1, 4_000, 1_000, 100)]);
    writeAgyConversation(brain, 'child-2', [agyPlanner(1, 6_000, 2_000, 200)]);
    writeAgyConversation(brain, 'child-3', [agyPlanner(1, 8_000, 3_000, 300)]);
    writeAgyConversation(brain, 'child-4', [agyPlanner(1, 10_000, 4_000, 400)]);

    let fakeNow = 100;
    const deadlineMs = 200;
    vi.spyOn(performance, 'now').mockImplementation(() => fakeNow);

    const realOpen = fsPromises.open.bind(fsPromises);
    const openedPaths: string[] = [];
    vi.spyOn(fsPromises, 'open').mockImplementation(async (filePath, ...rest) => {
      const p = String(filePath);
      openedPaths.push(p);
      // Let main and child-1 complete cleanly; expire deadline as soon as child-2 opens.
      if (p.includes(`${path.sep}child-2${path.sep}`)) {
        fakeNow = 300;
      }
      return realOpen(filePath, ...rest);
    });

    const partialAttempt = await enrichTranscript(parseLiveAgy(mainPath), {
      needSessionTokens: true,
      cacheDir,
      now,
      deadlineMs,
    });

    // child-3 and child-4 must never have been opened.
    expect(openedPaths.some((p) => p.includes(`${path.sep}child-1${path.sep}`))).toBe(true);
    expect(openedPaths.some((p) => p.includes(`${path.sep}child-2${path.sep}`))).toBe(true);
    expect(openedPaths.some((p) => p.includes(`${path.sep}child-3${path.sep}`))).toBe(false);
    expect(openedPaths.some((p) => p.includes(`${path.sep}child-4${path.sep}`))).toBe(false);

    // Must NOT emit partial undercounted totals (e.g. main + child-1 = 25_000) as totalsScope: 'session'.
    expect(partialAttempt.tokens).toMatchObject({ input: 15_304, output: 680 });
    expect(getTokenCacheSemantics(partialAttempt.tokens)?.totalsScope).toBe('context');

    // child-1 finished before deadline and cached cleanly; child-2 did not write a cache entry.
    const child1Path = path.join(brain, 'child-1', '.system_generated', 'logs', 'transcript.jsonl');
    const child2Path = path.join(brain, 'child-2', '.system_generated', 'logs', 'transcript.jsonl');
    expect(
      readCache('transcript-session-cache', child1Path, 24 * 60 * 60 * 1000, { cacheDir, now }),
    ).not.toBeNull();
    expect(
      readCache('transcript-session-cache', child2Path, 24 * 60 * 60 * 1000, { cacheDir, now }),
    ).toBeNull();

    // Next render with sufficient budget reuses child-1 cache and returns complete session totals.
    vi.restoreAllMocks();
    const complete = await enrichTranscript(parseLiveAgy(mainPath), {
      needSessionTokens: true,
      cacheDir,
      now: now + 5_000,
    });
    // main: 20_000/500, child-1: 5_000/100, child-2: 8_000/200, child-3: 11_000/300, child-4: 14_000/400
    expect(complete.tokens).toMatchObject({ input: 58_000, output: 1_500, total: 59_500 });
    expect(getTokenCacheSemantics(complete.tokens)?.totalsScope).toBe('session');
  });

  it('stops mid-chunk inside a large subagent transcript without writing corrupt subagent cache or partial totals', async () => {
    const brain = path.join(createTempDir('xsl-deadline-big-subagent-'), 'brain');
    const cacheDir = createTempDir('xsl-deadline-big-subagent-cache-');
    fs.chmodSync(cacheDir, 0o700);

    const mainPath = writeAgyConversation(
      brain,
      'main-bigsub',
      [agyPlanner(1, 5_000, 5_000, 200)],
      ['child-big', 'child-later'],
    );
    const bigChildPath = writeAgyConversation(brain, 'child-big', buildMultiChunkSteps(70));
    writeAgyConversation(brain, 'child-later', [agyPlanner(1, 2_000, 1_000, 100)]);

    let fakeNow = 100;
    vi.spyOn(performance, 'now').mockImplementation(() => fakeNow);

    const realOpen = fsPromises.open.bind(fsPromises);
    const openedPaths: string[] = [];
    let bigChildChunks = 0;
    vi.spyOn(fsPromises, 'open').mockImplementation(async (filePath, ...rest) => {
      const p = String(filePath);
      openedPaths.push(p);
      const handle = await realOpen(filePath, ...rest);
      if (p === bigChildPath) {
        wrapHandleRead(handle, (len) => {
          if (len === 256 * 1024) {
            bigChildChunks += 1;
            fakeNow = 500; // Expire mid-way through child-big
          }
        });
      }
      return handle;
    });

    const enriched = await enrichTranscript(parseLiveAgy(mainPath), {
      needSessionTokens: true,
      cacheDir,
      now,
      deadlineMs: 200,
    });

    expect(bigChildChunks).toBe(1);
    expect(openedPaths.some((p) => p.includes('child-later'))).toBe(false);
    expect(
      readCache('transcript-session-cache', bigChildPath, 24 * 60 * 60 * 1000, { cacheDir, now }),
    ).toBeNull();
    expect(enriched.tokens).toMatchObject({ input: 15_304, output: 680 });
    expect(getTokenCacheSemantics(enriched.tokens)?.totalsScope).toBe('context');
  });

  it('stops Claude Code subagent scan mid-loop on deadline expiry without emitting partial session totals', async () => {
    const dir = createTempDir('xsl-deadline-claude-subagents-');
    const cacheDir = createTempDir('xsl-deadline-claude-subagents-cache-');
    fs.chmodSync(cacheDir, 0o700);

    const mainPath = path.join(dir, 'sess-1.jsonl');
    const subDir = path.join(dir, 'sess-1', 'subagents');
    writeJsonl(mainPath, [
      {
        type: 'user',
        timestamp: new Date(now - 20_000).toISOString(),
        message: { role: 'user', content: 'hi' },
      },
      {
        type: 'assistant',
        timestamp: new Date(now - 10_000).toISOString(),
        message: {
          id: 'm1',
          role: 'assistant',
          usage: {
            input_tokens: 1_000,
            cache_read_input_tokens: 50_000,
            cache_creation_input_tokens: 500,
            output_tokens: 400,
          },
        },
      },
    ]);
    writeJsonl(path.join(subDir, 'agent-1.jsonl'), [
      {
        type: 'assistant',
        isSidechain: true,
        message: {
          id: 's1',
          role: 'assistant',
          usage: { input_tokens: 100, cache_read_input_tokens: 9_900, output_tokens: 200 },
        },
      },
    ]);
    writeJsonl(path.join(subDir, 'agent-2.jsonl'), [
      {
        type: 'assistant',
        isSidechain: true,
        message: {
          id: 's2',
          role: 'assistant',
          usage: { input_tokens: 100, cache_read_input_tokens: 19_900, output_tokens: 300 },
        },
      },
    ]);
    writeJsonl(path.join(subDir, 'agent-3.jsonl'), [
      {
        type: 'assistant',
        isSidechain: true,
        message: {
          id: 's3',
          role: 'assistant',
          usage: { input_tokens: 100, cache_read_input_tokens: 29_900, output_tokens: 400 },
        },
      },
    ]);

    let fakeNow = 100;
    vi.spyOn(performance, 'now').mockImplementation(() => fakeNow);

    const realOpen = fsPromises.open.bind(fsPromises);
    const openedPaths: string[] = [];
    vi.spyOn(fsPromises, 'open').mockImplementation(async (filePath, ...rest) => {
      const p = String(filePath);
      openedPaths.push(p);
      if (p.endsWith('agent-2.jsonl')) {
        fakeNow = 500;
      }
      return realOpen(filePath, ...rest);
    });

    const aborted = await enrichTranscript(parseLiveClaude(mainPath, dir), {
      needSessionTokens: true,
      cacheDir,
      now,
      deadlineMs: 200,
    });

    expect(openedPaths.some((p) => p.endsWith('agent-3.jsonl'))).toBe(false);
    expect(aborted.tokens).toMatchObject({ input: 50_505, output: 400 });
    expect(getTokenCacheSemantics(aborted.tokens)?.totalsScope).toBe('context');

    // Without deadline, all 3 subagents are summed cleanly.
    vi.restoreAllMocks();
    const complete = await enrichTranscript(parseLiveClaude(mainPath, dir), {
      needSessionTokens: true,
      cacheDir,
      now: now + 1_000,
    });
    // main: 51_500/400, s1: 10_000/200, s2: 20_000/300, s3: 30_000/400 => 111_500 in / 1_300 out
    expect(complete.tokens).toMatchObject({ input: 111_500, output: 1_300, total: 112_800 });
    expect(getTokenCacheSemantics(complete.tokens)?.totalsScope).toBe('session');
  });

  it('still promotes main-only session totals when a non-expired deadline is passed and no subagents exist', async () => {
    const brain = path.join(createTempDir('xsl-deadline-nosub-'), 'brain');
    const cacheDir = createTempDir('xsl-deadline-nosub-cache-');
    fs.chmodSync(cacheDir, 0o700);

    const mainPath = writeAgyConversation(brain, 'main-solo', [
      agyPlanner(1, 10_000, 0, 200),
      agyPlanner(2, 2_000, 8_000, 300),
    ]);

    const enriched = await enrichTranscript(parseLiveAgy(mainPath), {
      needSessionTokens: true,
      cacheDir,
      now,
      deadlineMs: performance.now() + 60_000,
    });

    expect(enriched.tokens).toMatchObject({ input: 20_000, output: 500, total: 20_500 });
    expect(getTokenCacheSemantics(enriched.tokens)?.totalsScope).toBe('session');
  });
});

describe('cache write skipPrune and bounded pruning', () => {
  it('skips maybePruneCacheDir when writeCache is called with skipPrune: true and allows pruning on subsequent writes', () => {
    const cacheDir = createTempDir('xsl-cache-skip-prune-');
    fs.chmodSync(cacheDir, 0o700);

    const old = new Date(Date.now() - CACHE_PRUNE_GRACE_MS - 60_000);
    const deadPath = path.join(cacheDir, `git-${hashCacheKey('dead-skip')}.json`);
    fs.writeFileSync(deadPath, JSON.stringify({ createdAt: 0, expiresAt: 1, value: null }));
    fs.utimesSync(deadPath, old, old);

    // Hot-path write with skipPrune: true must NOT create .prune-stamp or delete expired entries.
    expect(
      writeCache('transcript-session-cache', 'k-skip', { ok: true }, 60_000, {
        cacheDir,
        skipPrune: true,
      }),
    ).toBe(true);
    expect(
      readCache<{ ok: boolean }>('transcript-session-cache', 'k-skip', 60_000, { cacheDir }),
    ).toEqual({ ok: true });
    expect(fs.existsSync(path.join(cacheDir, '.prune-stamp'))).toBe(false);
    expect(fs.existsSync(deadPath)).toBe(true);

    // A later normal write (without skipPrune) still runs maybePruneCacheDir for this dir.
    expect(writeCache('custom-cmd', 'k-normal', 'v', 60_000, { cacheDir })).toBe(true);
    expect(fs.existsSync(path.join(cacheDir, '.prune-stamp'))).toBe(true);
    expect(fs.existsSync(deadPath)).toBe(false);
  });

  it('transcript hot-path cache writes (scanFullSessionCache and enrichAgySessionClock) do not trigger directory pruning', async () => {
    const brain = path.join(createTempDir('xsl-transcript-skip-prune-'), 'brain');
    const cacheDir = createTempDir('xsl-transcript-skip-prune-cache-');
    fs.chmodSync(cacheDir, 0o700);

    const old = new Date(Date.now() - CACHE_PRUNE_GRACE_MS - 60_000);
    const deadPath = path.join(cacheDir, `git-${hashCacheKey('dead-hotpath')}.json`);
    fs.writeFileSync(deadPath, JSON.stringify({ createdAt: 0, expiresAt: 1, value: null }));
    fs.utimesSync(deadPath, old, old);

    const hotNow = Date.parse('2026-12-09T10:00:00Z');
    const mainPath = writeAgyConversation(brain, 'main-hot', buildMultiChunkSteps(20));
    await enrichTranscript(parseLiveAgy(mainPath), {
      needSessionTokens: true,
      cacheDir,
      now: hotNow,
    });

    const agyClockCtx = parseAgyPayload({
      cwd: '/tmp',
      conversation_id: 'turn0-clock-session',
    });
    enrichAgySessionClock(agyClockCtx, {
      cacheDir,
      now: hotNow,
    });

    // Both hot-path caches were actually written, yet neither triggered directory pruning.
    expect(
      readCache('transcript-session-cache', mainPath, 24 * 60 * 60 * 1000, {
        cacheDir,
        now: hotNow,
      }),
    ).not.toBeNull();
    expect(
      readCache('agy-clock', 'turn0-clock-session', 24 * 60 * 60 * 1000, {
        cacheDir,
        now: hotNow,
      }),
    ).not.toBeNull();
    expect(fs.existsSync(path.join(cacheDir, '.prune-stamp'))).toBe(false);
    expect(fs.existsSync(deadPath)).toBe(true);
  });

  it('automatic maybePruneCacheDir skips compile-cache while explicit pruneCacheDir still prunes compile-cache', () => {
    const cacheDir = createTempDir('xsl-cache-compile-skip-');
    fs.chmodSync(cacheDir, 0o700);

    const now = Date.now();
    const oldEntryDate = new Date(now - CACHE_PRUNE_GRACE_MS - 60_000);
    const veryOldDate = new Date(now - 31 * 24 * 60 * 60 * 1000);

    const deadEntry = path.join(cacheDir, `git-${hashCacheKey('dead-cc')}.json`);
    fs.writeFileSync(deadEntry, JSON.stringify({ createdAt: 0, expiresAt: 1, value: null }));
    fs.utimesSync(deadEntry, oldEntryDate, oldEntryDate);

    const oldBuildDir = path.join(cacheDir, COMPILE_CACHE_SUBDIR, 'v24.0.0-arm64-old-501');
    fs.mkdirSync(oldBuildDir, { recursive: true, mode: 0o700 });
    for (let i = 0; i < 40; i += 1) {
      const f = path.join(oldBuildDir, `entry-${i.toString(16).padStart(4, '0')}`);
      fs.writeFileSync(f, 'x');
      fs.utimesSync(f, veryOldDate, veryOldDate);
    }

    // Automatic prune on writeCache prunes normal dead entries, NOT compile-cache.
    expect(writeCache('custom-cmd', 'trigger-auto', 'ok', 60_000, { cacheDir })).toBe(true);
    expect(fs.existsSync(deadEntry)).toBe(false);
    expect(fs.existsSync(oldBuildDir)).toBe(true);
    expect(fs.readdirSync(oldBuildDir)).toHaveLength(40);

    // Explicit pruneCacheDir (default includeCompileCache: true) still prunes compile-cache completely.
    expect(pruneCacheDir(cacheDir, { now })).toBe(40);
    expect(fs.existsSync(oldBuildDir)).toBe(false);
  });

  it('prunes stale .locktmp-* temp files while preserving fresh .locktmp-* and real .lock files', () => {
    const cacheDir = createTempDir('xsl-cache-locktmp-');
    fs.chmodSync(cacheDir, 0o700);

    const now = Date.now();
    const staleDate = new Date(now - 2 * 60 * 60 * 1000);
    const oldLockDate = new Date(now - CACHE_PRUNE_GRACE_MS - 60_000);

    const staleLockTmp = path.join(cacheDir, '.locktmp-12345-abcdef012345');
    fs.writeFileSync(staleLockTmp, '{}');
    fs.utimesSync(staleLockTmp, staleDate, staleDate);

    const freshLockTmp = path.join(cacheDir, '.locktmp-54321-012345abcdef');
    fs.writeFileSync(freshLockTmp, '{}');

    const realLock = path.join(cacheDir, `git-${hashCacheKey('real-lock')}.lock`);
    fs.writeFileSync(realLock, '{}');
    fs.utimesSync(realLock, oldLockDate, oldLockDate);

    expect(pruneCacheDir(cacheDir, { now })).toBe(1);
    expect(fs.existsSync(staleLockTmp)).toBe(false);
    expect(fs.existsSync(freshLockTmp)).toBe(true);
    expect(fs.existsSync(realLock)).toBe(true);
  });

  it('respects maxEntries and deadlineMs bounds in pruneCacheDir', () => {
    const cacheDir = createTempDir('xsl-cache-bounded-prune-');
    fs.chmodSync(cacheDir, 0o700);

    const now = Date.now();
    const old = new Date(now - CACHE_PRUNE_GRACE_MS - 60_000);
    for (let i = 0; i < 15; i += 1) {
      const p = path.join(cacheDir, `git-${hashCacheKey(`dead-${i}`)}.json`);
      fs.writeFileSync(p, JSON.stringify({ createdAt: 0, expiresAt: 1, value: i }));
      fs.utimesSync(p, old, old);
    }

    // Expired deadline stops immediately without deleting any entry.
    expect(pruneCacheDir(cacheDir, { now, deadlineMs: performance.now() - 1 })).toBe(0);
    expect(fs.readdirSync(cacheDir)).toHaveLength(15);

    // maxEntries caps the number of inspected/pruned entries per sweep.
    expect(pruneCacheDir(cacheDir, { now, maxEntries: 5 })).toBe(5);
    expect(fs.readdirSync(cacheDir)).toHaveLength(10);

    // Unbounded explicit call removes the remaining 10.
    expect(pruneCacheDir(cacheDir, { now })).toBe(10);
    expect(fs.readdirSync(cacheDir)).toHaveLength(0);
  });
});
