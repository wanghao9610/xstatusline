import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { claudeAdapter } from '../src/adapters/claude.js';
import { codexAdapter } from '../src/adapters/codex.js';
import { parseAgyPayload } from '../src/adapters/agy.js';
import { grokAdapter } from '../src/adapters/grok.js';
import {
  getContextWindowMeta,
  getTokenCacheSemantics,
  setTokenCacheSemantics,
} from '../src/adapters/shared.js';
import {
  enrichAgySessionClock,
  enrichAgySessionName,
  enrichTranscript,
  parsePbtxtTitle,
} from '../src/enrichers/transcript.js';

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeJsonl(filePath: string, records: unknown[]): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const lines = records.map((entry) => (typeof entry === 'string' ? entry : JSON.stringify(entry)));
  fs.writeFileSync(filePath, `${lines.join('\n')}\n`, 'utf8');
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Transcript Enricher Phase 2', () => {
  describe('compaction boundary parsing & postTokens fallback', () => {
    it('parses auto, manual, and unknown compact_boundary markers and sums reclaimedTokens across metadata shapes', async () => {
      const dir = createTempDir('xsl-transcript-compact-');
      const transcriptPath = path.join(dir, 'session.jsonl');

      writeJsonl(transcriptPath, [
        {
          type: 'user',
          timestamp: '2026-12-02T01:00:00.000Z',
          message: { role: 'user', content: 'start' },
        },
        {
          type: 'assistant',
          timestamp: '2026-12-02T01:00:05.000Z',
          message: {
            id: 'msg-1',
            role: 'assistant',
            usage: { input_tokens: 18_000, cache_read_input_tokens: 150_000, output_tokens: 400 },
          },
        },
        // 1. Standard Claude camelCase compactMetadata (auto)
        {
          type: 'system',
          subtype: 'compact_boundary',
          timestamp: '2026-12-02T01:05:00.000Z',
          compactMetadata: { trigger: 'auto', preTokens: 168_000, postTokens: 24_000 },
        },
        // 2. Snake-case compact_metadata (manual)
        {
          type: 'system',
          subtype: 'compact_boundary',
          timestamp: '2026-12-02T01:10:00.000Z',
          compact_metadata: { trigger: 'manual', pre_tokens: 150_000, post_tokens: 30_000 },
        },
        // 3. Top-level fields with unrecognized trigger -> unknown
        {
          subtype: 'compact_boundary',
          timestamp: '2026-12-02T01:15:00.000Z',
          trigger: 'scheduled',
          pre_tokens: 100_000,
          post_tokens: 40_000,
        },
        // 4. type === 'system' with compactMetadata and missing trigger / postTokens -> unknown, 0 reclaimed
        {
          type: 'system',
          timestamp: '2026-12-02T01:20:00.000Z',
          compactMetadata: { preTokens: 90_000 },
        },
        // 5. Corrupted preTokens < postTokens clamps reclaimed to 0
        {
          type: 'system',
          subtype: 'compact_boundary',
          timestamp: '2026-12-02T01:25:00.000Z',
          trigger: 'AUTO',
          preTokens: 10_000,
          postTokens: 15_000,
        },
      ]);

      const ctx = claudeAdapter.parse({
        cwd: dir,
        transcript_path: transcriptPath,
        context_window: { context_window_size: 200_000 },
      });

      const enriched = await enrichTranscript(ctx, { needCompactions: true });
      expect(enriched.session.compactionCount).toBe(5);
      expect(enriched.session.compactionDetails).toEqual({
        auto: 2,
        manual: 1,
        unknown: 2,
        reclaimedTokens: 144_000 + 120_000 + 60_000,
      });
    });

    it('falls back to compact_boundary postTokens for latestContextTokens until newer main-chain usage arrives', async () => {
      const dir = createTempDir('xsl-transcript-posttokens-');
      const transcriptPath = path.join(dir, 'session.jsonl');

      const baseRecords = [
        {
          type: 'assistant',
          timestamp: '2026-12-02T01:00:05.000Z',
          message: {
            id: 'msg-pre',
            role: 'assistant',
            usage: { input_tokens: 15_000, cache_read_input_tokens: 150_000, output_tokens: 300 },
          },
        },
        {
          type: 'system',
          subtype: 'compact_boundary',
          timestamp: '2026-12-02T01:05:00.000Z',
          compactMetadata: { trigger: 'manual', preTokens: 165_000, postTokens: 22_000 },
        },
        // Synthetic post-compaction summary entry & sidechain subagent usage must NOT overwrite postTokens
        {
          type: 'user',
          isCompactSummary: true,
          timestamp: '2026-12-02T01:05:01.000Z',
          message: { role: 'user', content: 'Continued from compacted summary...' },
        },
        {
          type: 'assistant',
          isSidechain: true,
          timestamp: '2026-12-02T01:05:02.000Z',
          message: {
            id: 'msg-sidechain',
            role: 'assistant',
            usage: { input_tokens: 4_000, output_tokens: 100 },
          },
        },
      ];
      writeJsonl(transcriptPath, baseRecords);

      const postCompactCtx = claudeAdapter.parse({
        cwd: dir,
        transcript_path: transcriptPath,
        context_window: {
          context_window_size: 200_000,
          current_usage: null,
          used_percentage: null,
          remaining_percentage: null,
        },
      });

      const afterCompact = await enrichTranscript(postCompactCtx, { needCompactions: true });
      expect(afterCompact.contextWindow?.usedTokens).toBe(22_000);
      expect(afterCompact.contextWindow?.usedPercent).toBe(11);
      expect(afterCompact.contextWindow?.remainingPercent).toBe(89);
      expect(afterCompact.session.compactionDetails).toEqual({
        auto: 0,
        manual: 1,
        unknown: 0,
        reclaimedTokens: 143_000,
      });

      // Once a newer main-chain usage arrives, it replaces the postTokens fallback without double-counting compaction
      writeJsonl(transcriptPath, [
        ...baseRecords,
        {
          type: 'assistant',
          timestamp: '2026-12-02T01:06:00.000Z',
          message: {
            id: 'msg-post',
            role: 'assistant',
            usage: { input_tokens: 5_000, cache_read_input_tokens: 25_000, output_tokens: 200 },
          },
        },
      ]);

      const afterNextTurn = await enrichTranscript(postCompactCtx, { needCompactions: true });
      expect(afterNextTurn.contextWindow?.usedTokens).toBe(30_000);
      expect(afterNextTurn.contextWindow?.usedPercent).toBe(15);
      expect(afterNextTurn.session.compactionCount).toBe(1);
      expect(afterNextTurn.session.compactionDetails).toEqual({
        auto: 0,
        manual: 1,
        unknown: 0,
        reclaimedTokens: 143_000,
      });
    });

    it('counts heuristic context-drop compactions as unknown without double-counting explicit boundaries or sidechain drops', async () => {
      const dir = createTempDir('xsl-transcript-heuristic-');
      const transcriptPath = path.join(dir, 'session.jsonl');

      writeJsonl(transcriptPath, [
        // Turn 1: 160k tokens
        {
          type: 'assistant',
          timestamp: '2026-12-02T01:00:05.000Z',
          message: {
            id: 'msg-1',
            role: 'assistant',
            usage: { input_tokens: 20_000, cache_read_input_tokens: 140_000, output_tokens: 200 },
          },
        },
        // Explicit boundary WITHOUT postTokens -> resets baseline so next turn drop is NOT double-counted
        {
          type: 'system',
          subtype: 'compact_boundary',
          timestamp: '2026-12-02T01:01:00.000Z',
          compactMetadata: { trigger: 'auto', preTokens: 160_000 },
        },
        // Turn 2: 25k tokens (drop already accounted for by explicit boundary)
        {
          type: 'assistant',
          timestamp: '2026-12-02T01:02:00.000Z',
          message: {
            id: 'msg-2',
            role: 'assistant',
            usage: { input_tokens: 5_000, cache_read_input_tokens: 20_000, output_tokens: 200 },
          },
        },
        // Turn 3: grows to 120k tokens
        {
          type: 'assistant',
          timestamp: '2026-12-02T01:03:00.000Z',
          message: {
            id: 'msg-3',
            role: 'assistant',
            usage: { input_tokens: 20_000, cache_read_input_tokens: 100_000, output_tokens: 250 },
          },
        },
        // Sidechain call with 5k tokens must NOT trigger heuristic drop
        {
          type: 'assistant',
          isSidechain: true,
          timestamp: '2026-12-02T01:03:30.000Z',
          message: {
            id: 'msg-sub',
            role: 'assistant',
            usage: { input_tokens: 5_000, output_tokens: 80 },
          },
        },
        // Tiny <1% main-chain glitch (500 tokens vs 120k) must NOT trigger heuristic drop
        {
          type: 'assistant',
          timestamp: '2026-12-02T01:03:45.000Z',
          message: {
            id: 'msg-glitch',
            role: 'assistant',
            usage: { input_tokens: 500, output_tokens: 20 },
          },
        },
        // Turn 4: real >40% drop (120k -> 36k) without explicit marker -> counts as 1 unknown compaction
        {
          type: 'assistant',
          timestamp: '2026-12-02T01:04:00.000Z',
          message: {
            id: 'msg-4',
            role: 'assistant',
            usage: { input_tokens: 6_000, cache_read_input_tokens: 30_000, output_tokens: 300 },
          },
        },
      ]);

      const ctx = claudeAdapter.parse({
        cwd: dir,
        transcript_path: transcriptPath,
        context_window: { context_window_size: 200_000 },
      });

      const enriched = await enrichTranscript(ctx, { needCompactions: true });
      expect(enriched.session.compactionCount).toBe(2);
      expect(enriched.session.compactionDetails).toEqual({
        auto: 1,
        manual: 0,
        unknown: 1,
        reclaimedTokens: 0,
      });
      expect(enriched.contextWindow?.usedTokens).toBe(36_000);
    });

    it('reads transcript when needCompactions is true even if duration/tokens/context exist, and skips when false', async () => {
      const dir = createTempDir('xsl-transcript-need-compactions-');
      const transcriptPath = path.join(dir, 'session.jsonl');

      writeJsonl(transcriptPath, [
        {
          type: 'user',
          timestamp: '2026-12-02T01:00:00.000Z',
          message: { role: 'user', content: 'hello' },
        },
        {
          type: 'assistant',
          timestamp: '2026-12-02T01:00:02.000Z',
          message: {
            id: 'msg-1',
            role: 'assistant',
            usage: { input_tokens: 1_000, output_tokens: 100 },
          },
        },
      ]);

      const completeCtx = claudeAdapter.parse({
        cwd: dir,
        transcript_path: transcriptPath,
        cost: { total_duration_ms: 10_000 },
        context_window: {
          context_window_size: 200_000,
          total_input_tokens: 1_000,
          total_output_tokens: 100,
          current_usage: {
            input_tokens: 1_000,
            output_tokens: 100,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
          },
        },
      });

      const skipped = await enrichTranscript(completeCtx);
      expect(skipped.session.compactionCount).toBeUndefined();
      expect(skipped.session.compactionDetails).toBeUndefined();

      const enriched = await enrichTranscript(completeCtx, { needCompactions: true });
      expect(enriched.session.compactionCount).toBe(0);
      expect(enriched.session.compactionDetails).toEqual({
        auto: 0,
        manual: 0,
        unknown: 0,
        reclaimedTokens: 0,
      });
    });
  });

  describe('rolling window token speed', () => {
    it('computes 60s rolling throughput excluding a 30-minute-old burst while preserving full-session mode when window is 0', async () => {
      const dir = createTempDir('xsl-transcript-speed-window-');
      const transcriptPath = path.join(dir, 'session.jsonl');

      writeJsonl(transcriptPath, [
        // 30 minutes ago: huge 10,000 output token burst in 2s (5,000 tok/s)
        { type: 'user', timestamp: '2026-12-02T01:00:00.000Z' },
        {
          type: 'assistant',
          timestamp: '2026-12-02T01:00:02.000Z',
          message: {
            id: 'msg-old-burst',
            role: 'assistant',
            usage: { input_tokens: 20_000, output_tokens: 10_000 },
          },
        },
        // Recent activity inside 60s window before 01:30:00Z:
        // Step 1: 5s -> 2,000 in, 200 out
        { type: 'user', timestamp: '2026-12-02T01:29:40.000Z' },
        {
          type: 'assistant',
          timestamp: '2026-12-02T01:29:45.000Z',
          message: {
            id: 'msg-recent-1',
            role: 'assistant',
            usage: { input_tokens: 2_000, output_tokens: 200 },
          },
        },
        // Step 2: streaming duplicate message.id over 5s total -> cumulative 3,000 in, 300 out
        { type: 'user', timestamp: '2026-12-02T01:29:50.000Z' },
        {
          type: 'assistant',
          timestamp: '2026-12-02T01:29:52.000Z',
          message: {
            id: 'msg-recent-2',
            role: 'assistant',
            usage: { input_tokens: 3_000, output_tokens: 120 },
          },
        },
        {
          type: 'assistant',
          timestamp: '2026-12-02T01:29:55.000Z',
          message: {
            id: 'msg-recent-2',
            role: 'assistant',
            usage: { input_tokens: 3_000, output_tokens: 300 },
          },
        },
      ]);

      const now = Date.parse('2026-12-02T01:30:00.000Z');
      const baseCtx = claudeAdapter.parse({
        cwd: dir,
        transcript_path: transcriptPath,
      });

      // Rolling 60s window: 5,000 in / 500 out over 10s => 50 out tok/s, 500 in tok/s, 550 total tok/s
      const windowed = await enrichTranscript(baseCtx, {
        needSpeed: true,
        speedWindowSeconds: 60,
        now,
      });
      expect(windowed.speed).toEqual({
        outputTokPerSec: 50,
        inputTokPerSec: 500,
        totalTokPerSec: 550,
        source: 'transcript',
      });

      // Omitting `now` anchors window at `lastTimestampMs` (01:29:55Z) -> same recent turns only
      const windowedFromLastTs = await enrichTranscript(baseCtx, {
        needSpeed: true,
        speedWindowSeconds: 60,
      });
      expect(windowedFromLastTs.speed).toEqual({
        outputTokPerSec: 50,
        inputTokPerSec: 500,
        totalTokPerSec: 550,
        source: 'transcript',
      });

      // Default `speedWindowSeconds: 0` computes full-session throughput (10,500 out / 12s = 875 tok/s)
      const fullSession = await enrichTranscript(baseCtx, {
        needSpeed: true,
        speedWindowSeconds: 0,
        now,
      });
      expect(fullSession.speed).toEqual({
        outputTokPerSec: 875,
        inputTokPerSec: 2083.33,
        totalTokPerSec: 2958.33,
        source: 'transcript',
      });

      // Inferred event gaps must not override measured Claude API timing.
      const nativeSpeedCtx = claudeAdapter.parse({
        cwd: dir,
        transcript_path: transcriptPath,
        cost: { total_duration_ms: 1_800_000, total_api_duration_ms: 12_000 },
        context_window: {
          context_window_size: 200_000,
          total_input_tokens: 25_000,
          total_output_tokens: 10_500,
          current_usage: {
            input_tokens: 3_000,
            output_tokens: 300,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
          },
        },
      });
      expect(nativeSpeedCtx.speed?.source).toBe('api-duration');
      expect(nativeSpeedCtx.speed?.outputTokPerSec).toBe(875);

      const nativePreserved = await enrichTranscript(nativeSpeedCtx, {
        needSpeed: true,
        speedWindowSeconds: 0,
        now,
      });
      expect(nativePreserved.speed?.source).toBe('api-duration');
      expect(nativePreserved.speed?.outputTokPerSec).toBe(875);

      const nativeWindowed = await enrichTranscript(nativeSpeedCtx, {
        needSpeed: true,
        speedWindowSeconds: 60,
        now,
      });
      expect(nativeWindowed.speed).toEqual(nativeSpeedCtx.speed);
      writeJsonl(transcriptPath, [
        {
          type: 'assistant',
          timestamp: new Date(now - 1000).toISOString(),
          duration_ms: 2000,
          message: {
            id: 'timed',
            role: 'assistant',
            usage: { input_tokens: 400, output_tokens: 100 },
          },
        },
      ]);
      const measured = await enrichTranscript(nativeSpeedCtx, {
        needSpeed: true,
        speedWindowSeconds: 60,
        now,
      });
      expect(measured.speed).toMatchObject({ source: 'transcript', outputTokPerSec: 50 });
    });

    it('uses short measured AGY samples and clamps window bounds to 1..3600s', async () => {
      const dir = createTempDir('xsl-transcript-speed-fallback-');
      const transcriptPath = path.join(dir, 'session.jsonl');

      writeJsonl(transcriptPath, [
        // 90 minutes before `now`: outside 3600s clamp
        { type: 'USER_INPUT', created_at: '2026-12-02T00:00:00.000Z' },
        {
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-02T00:00:02.000Z',
          duration_ms: 2_000,
          input_tokens: 4_000,
          output_tokens: 2_000,
        },
        // 45 minutes before `now`: inside 3600s clamp, outside 60s window
        { type: 'USER_INPUT', created_at: '2026-12-02T00:45:00.000Z' },
        {
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-02T00:45:04.000Z',
          duration_ms: 4_000,
          input_tokens: 2_000,
          output_tokens: 400,
        },
        // 10s before `now`: explicit duration of 200ms
        { type: 'USER_INPUT', created_at: '2026-12-02T01:29:50.000Z' },
        {
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-02T01:29:50.200Z',
          duration_ms: 200,
          input_tokens: 100,
          output_tokens: 20,
        },
      ]);

      const now = Date.parse('2026-12-02T01:30:00.000Z');
      const agyCtx = parseAgyPayload({
        cwd: dir,
        transcript_path: transcriptPath,
        model: { id: 'gemini-4-neon', display_name: 'Gemini 4 Neon' },
      });

      // The measured 200ms window covers 20 output tokens.
      const fallback = await enrichTranscript(agyCtx, {
        needSpeed: true,
        speedWindowSeconds: 60,
        now,
      });
      expect(fallback.speed?.outputTokPerSec).toBe(100);
      expect(fallback.speed?.source).toBe('transcript');

      // Window > 3600 (e.g. 9999) clamps to 3600s -> includes 45m + 10s samples (420 out / 4.2s = 100 tok/s),
      // excluding the 90m-old 2,000-token burst!
      const clampedMax = await enrichTranscript(agyCtx, {
        needSpeed: true,
        speedWindowSeconds: 9999,
        now,
      });
      expect(clampedMax.speed).toEqual({
        outputTokPerSec: 100,
        inputTokPerSec: 500,
        totalTokPerSec: 600,
        source: 'transcript',
      });
    });

    it('never substitutes AGY user idle time for a missing planner end', async () => {
      const dir = createTempDir('xsl-agy-timing-');
      for (const [type, ms, expected] of [
        ['USER_INPUT', 100000, undefined],
        ['GENERIC', 300, 200],
      ] as const) {
        const transcript_path = path.join(dir, type + '.jsonl');
        writeJsonl(transcript_path, [
          { type: 'USER_INPUT', step_index: 0, created_at: new Date(100000).toISOString() },
          {
            type: 'PLANNER_RESPONSE',
            step_index: 1,
            input_tokens: 20,
            output_tokens: 60,
            created_at: new Date(100000).toISOString(),
          },
          { type, step_index: 2, created_at: new Date(100000 + ms).toISOString() },
        ]);
        const result = await enrichTranscript(parseAgyPayload({ cwd: dir, transcript_path }), {
          needSpeed: true,
        });
        expect(result.speed?.outputTokPerSec).toBe(expected);
      }
    });

    it('measures AGY step_index PLANNER_RESPONSE forward to next tool step and excludes USER_INPUT idle gaps', async () => {
      const dir = createTempDir('xsl-transcript-agy-forward-');
      const transcriptPath = path.join(dir, 'transcript.jsonl');

      writeJsonl(transcriptPath, [
        { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-04T12:00:00Z' },
        // Planner starts at 12:00:00Z, finishes when GENERIC tool step starts at 12:00:10Z (10s -> 100 tok/s)
        {
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-04T12:00:00Z',
          input_tokens: 5_000,
          output_tokens: 1_000,
        },
        // Tool executes for 1s (12:00:10Z -> 12:00:11Z)
        { step_index: 2, type: 'GENERIC', created_at: '2026-12-04T12:00:10Z' },
        // Second planner starts at 12:00:11Z (only 1s after GENERIC!) and outputs 8,000 tokens over 80s (until 12:01:31Z -> 100 tok/s).
        // Backward dt would have divided 8,000 / 1s = 8,000 tok/s!
        {
          step_index: 3,
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-04T12:00:11Z',
          input_tokens: 8_000,
          output_tokens: 8_000,
        },
        { step_index: 4, type: 'GENERIC', created_at: '2026-12-04T12:01:31Z' },
        // Final response of turn 1 at 12:01:32Z followed by 200s of user reading/idle time before next USER_INPUT:
        // must NOT attribute 200s of user idle time to apiDurationMs!
        {
          step_index: 5,
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-04T12:01:32Z',
          input_tokens: 2_000,
          output_tokens: 500,
        },
        { step_index: 6, type: 'USER_INPUT', created_at: '2026-12-04T12:04:52Z' },
      ]);

      const agyCtx = parseAgyPayload({
        cwd: dir,
        transcript_path: transcriptPath,
        model: { id: 'gemini-4-neon', display_name: 'Gemini 4 Neon' },
      });

      const enriched = await enrichTranscript(agyCtx, { needSpeed: true });
      // Measured steps: step 1 (1,000 out / 10s) + step 3 (8,000 out / 80s) = 9,000 out / 90s = 100 tok/s
      expect(enriched.session.apiDurationMs).toBe(90_000);
      expect(enriched.speed?.outputTokPerSec).toBe(100);
      expect(enriched.speed?.source).toBe('transcript');
    });

    it('ignores Claude attachment/metadata timestamps so assistant speed is measured from api-request/user without 0ms spikes', async () => {
      const dir = createTempDir('xsl-transcript-claude-meta-');
      const transcriptPath = path.join(dir, 'session.jsonl');

      writeJsonl(transcriptPath, [
        { type: 'user', timestamp: '2026-12-02T11:54:35.000Z' },
        { type: 'api-request', timestamp: '2026-12-02T11:54:35.500Z' },
        // Claude logs attachment at the exact millisecond the assistant response arrives (or 1ms later!)
        { type: 'attachment', timestamp: '2026-12-02T11:54:38.000Z' },
        {
          type: 'assistant',
          timestamp: '2026-12-02T11:54:38.000Z',
          message: {
            id: 'msg-meta-1',
            role: 'assistant',
            usage: { input_tokens: 100, output_tokens: 350 },
          },
        },
        // 3ms later, second streaming block for same message.id (previously resolved 350 tokens over 3ms = 116,667 tok/s!)
        {
          type: 'assistant',
          timestamp: '2026-12-02T11:54:38.003Z',
          message: {
            id: 'msg-meta-1',
            role: 'assistant',
            usage: { input_tokens: 100, output_tokens: 350 },
          },
        },
        // Final streaming block 997ms later (total from api-request: 2.500s + 0.003s + 0.997s = 3.500s -> 100 tok/s)
        {
          type: 'assistant',
          timestamp: '2026-12-02T11:54:39.000Z',
          message: {
            id: 'msg-meta-1',
            role: 'assistant',
            usage: { input_tokens: 100, output_tokens: 350 },
          },
        },
      ]);

      const ctx = claudeAdapter.parse({
        cwd: dir,
        transcript_path: transcriptPath,
      });

      const enriched = await enrichTranscript(ctx, { needSpeed: true });
      expect(enriched.session.apiDurationMs).toBe(3_500);
      expect(enriched.speed?.outputTokPerSec).toBe(100);
    });
  });

  describe('transcript prompt-cache fallback anchor & HOT active turn', () => {
    it('derives warm/cold expiresAt with default 300s and custom 3600s fallback TTL while preserving hitRatio', async () => {
      const dir = createTempDir('xsl-transcript-cache-anchor-');
      const transcriptPath = path.join(dir, 'session.jsonl');

      const anchorMs = Date.parse('2026-12-02T02:00:00.000Z');
      writeJsonl(transcriptPath, [
        {
          type: 'user',
          timestamp: '2026-12-02T01:59:55.000Z',
          message: { role: 'user', content: 'Inspect module' },
        },
        {
          type: 'assistant',
          timestamp: new Date(anchorMs).toISOString(),
          message: {
            id: 'msg-cached',
            role: 'assistant',
            usage: {
              input_tokens: 1_000,
              cache_creation_input_tokens: 9_000,
              output_tokens: 200,
            },
          },
        },
        // Non-cached assistant message later must NOT move cache anchor
        {
          type: 'assistant',
          timestamp: '2026-12-02T02:01:00.000Z',
          message: {
            id: 'msg-uncached',
            role: 'assistant',
            usage: { input_tokens: 500, output_tokens: 50 },
          },
        },
      ]);

      const baseCtx = claudeAdapter.parse({
        cwd: dir,
        transcript_path: transcriptPath,
        cost: { total_duration_ms: 60_000 },
        context_window: {
          context_window_size: 200_000,
          total_input_tokens: 1_500,
          total_output_tokens: 250,
          current_usage: {
            input_tokens: 1_000,
            output_tokens: 200,
            cache_read_input_tokens: 9_000,
            cache_creation_input_tokens: 0,
          },
        },
      });
      expect(baseCtx.promptCache?.hitRatio).toBeCloseTo(0.9, 5);
      expect(baseCtx.promptCache?.expiresAt).toBeUndefined();
      expect(baseCtx.promptCache?.warm).toBeUndefined();

      // 2 minutes after anchor with default 300s TTL -> warm
      const warm5m = await enrichTranscript(baseCtx, {
        needCacheAnchor: true,
        now: anchorMs + 120_000,
      });
      expect(warm5m.promptCache).toEqual({
        hitRatio: 0.9,
        expiresAt: anchorMs + 300_000,
        warm: true,
        ttlSeconds: 300,
      });

      // 6 minutes after anchor with default 300s TTL -> cold
      const cold5m = await enrichTranscript(baseCtx, {
        needCacheAnchor: true,
        now: anchorMs + 360_000,
      });
      expect(cold5m.promptCache).toEqual({
        hitRatio: 0.9,
        expiresAt: anchorMs + 300_000,
        warm: false,
        ttlSeconds: 300,
      });

      // 6 minutes after anchor with 1h (3600s) TTL -> warm
      const warm1h = await enrichTranscript(baseCtx, {
        needCacheAnchor: true,
        fallbackCacheTtlSeconds: 3600,
        now: anchorMs + 360_000,
      });
      expect(warm1h.promptCache).toEqual({
        hitRatio: 0.9,
        expiresAt: anchorMs + 3_600_000,
        warm: true,
        ttlSeconds: 3600,
      });
    });

    it('marks active main-chain turns as HOT (including tool_result and file-path prompts) even past TTL expiry', async () => {
      const dir = createTempDir('xsl-transcript-cache-hot-');
      const transcriptPath = path.join(dir, 'session.jsonl');

      const anchorMs = Date.parse('2026-12-02T02:00:00.000Z');
      writeJsonl(transcriptPath, [
        {
          type: 'assistant',
          timestamp: new Date(anchorMs).toISOString(),
          message: {
            id: 'msg-1',
            role: 'assistant',
            usage: {
              input_tokens: 1_000,
              cache_read_input_tokens: 14_000,
              output_tokens: 150,
            },
          },
        },
        // User prompt starting with a filesystem path (NOT a slash command!)
        {
          type: 'user',
          timestamp: new Date(anchorMs + 30_000).toISOString(),
          message: {
            role: 'user',
            content: '/Users/dev/project/src/app.ts has a type error',
          },
        },
      ]);

      const ctx = claudeAdapter.parse({
        cwd: dir,
        transcript_path: transcriptPath,
      });

      // Even 7 minutes after anchor (> 300s TTL), active turn keeps warm=true & ttlLabel='HOT'
      const hotPastTtl = await enrichTranscript(ctx, {
        needCacheAnchor: true,
        now: anchorMs + 420_000,
      });
      expect(hotPastTtl.promptCache?.expiresAt).toBe(anchorMs + 300_000);
      expect(hotPastTtl.promptCache?.warm).toBe(true);
      expect(hotPastTtl.promptCache?.ttlSeconds).toBe(300);
      expect(hotPastTtl.promptCache?.ttlLabel).toBe('HOT');

      // Tool result user entry after assistant tool_use also keeps turn HOT
      writeJsonl(transcriptPath, [
        {
          type: 'assistant',
          timestamp: new Date(anchorMs).toISOString(),
          message: {
            id: 'msg-tool',
            role: 'assistant',
            usage: { input_tokens: 1_000, cache_read_input_tokens: 10_000, output_tokens: 80 },
          },
        },
        {
          type: 'user',
          timestamp: new Date(anchorMs + 5_000).toISOString(),
          message: {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'Exit code 0' }],
          },
        },
      ]);

      const hotToolTurn = await enrichTranscript(ctx, {
        needCacheAnchor: true,
        now: anchorMs + 10_000,
      });
      expect(hotToolTurn.promptCache?.warm).toBe(true);
      expect(hotToolTurn.promptCache?.ttlLabel).toBe('HOT');
    });

    it('excludes local slash commands, XML command records, meta/compact summaries, interrupts, and sidechains from HOT state', async () => {
      const dir = createTempDir('xsl-transcript-cache-exclude-');
      const transcriptPath = path.join(dir, 'session.jsonl');
      const anchorMs = Date.parse('2026-12-02T03:00:00.000Z');

      const baseAssistant = {
        type: 'assistant',
        timestamp: new Date(anchorMs).toISOString(),
        message: {
          id: 'msg-base',
          role: 'assistant',
          usage: { input_tokens: 1_000, cache_read_input_tokens: 15_000, output_tokens: 120 },
        },
      };

      const nonActiveFollowUps: Array<{ label: string; records: unknown[] }> = [
        {
          label: '/cost slash command',
          records: [
            {
              type: 'user',
              timestamp: new Date(anchorMs + 20_000).toISOString(),
              message: { role: 'user', content: '/cost' },
            },
          ],
        },
        {
          label: '/status slash command',
          records: [
            {
              type: 'user',
              timestamp: new Date(anchorMs + 20_000).toISOString(),
              message: { role: 'user', content: '  /status  ' },
            },
          ],
        },
        {
          label: '/compact with args',
          records: [
            {
              type: 'user',
              timestamp: new Date(anchorMs + 20_000).toISOString(),
              message: { role: 'user', content: '/compact keep auth details' },
            },
          ],
        },
        {
          label: 'Claude XML local command tags',
          records: [
            {
              type: 'user',
              timestamp: new Date(anchorMs + 20_000).toISOString(),
              message: {
                role: 'user',
                content:
                  '<command-name>/cost</command-name>\n<command-message>cost</command-message>',
              },
            },
            {
              type: 'user',
              timestamp: new Date(anchorMs + 21_000).toISOString(),
              message: {
                role: 'user',
                content: '<local-command-stdout>Total cost: $0.42</local-command-stdout>',
              },
            },
          ],
        },
        {
          label: 'isMeta & isCompactSummary entries',
          records: [
            {
              type: 'user',
              isMeta: true,
              timestamp: new Date(anchorMs + 20_000).toISOString(),
              message: { role: 'user', content: 'Caveat message' },
            },
            {
              type: 'user',
              isCompactSummary: true,
              timestamp: new Date(anchorMs + 21_000).toISOString(),
              message: { role: 'user', content: 'Summary continuation' },
            },
          ],
        },
        {
          label: 'user prompt cancelled by [Request interrupted by user]',
          records: [
            {
              type: 'user',
              timestamp: new Date(anchorMs + 10_000).toISOString(),
              message: { role: 'user', content: 'Run entire build pipeline' },
            },
            {
              type: 'user',
              timestamp: new Date(anchorMs + 15_000).toISOString(),
              message: { role: 'user', content: '[Request interrupted by user]' },
            },
          ],
        },
        {
          label: 'tool turn cancelled by multiline tool_result interrupt',
          records: [
            {
              type: 'user',
              timestamp: new Date(anchorMs + 10_000).toISOString(),
              message: { role: 'user', content: 'Run tests' },
            },
            {
              type: 'user',
              timestamp: new Date(anchorMs + 15_000).toISOString(),
              message: {
                role: 'user',
                content: [
                  { type: 'tool_result', tool_use_id: 't1', content: 'partial output' },
                  { type: 'text', text: '[Request interrupted by user for tool use]' },
                ],
              },
            },
          ],
        },
        {
          label:
            'sidechain user & sidechain cache usage do not trigger main-chain HOT or move anchor',
          records: [
            {
              type: 'user',
              isSidechain: true,
              timestamp: new Date(anchorMs + 20_000).toISOString(),
              message: { role: 'user', content: 'Subagent task prompt' },
            },
            {
              type: 'assistant',
              isSidechain: true,
              timestamp: new Date(anchorMs + 25_000).toISOString(),
              message: {
                id: 'msg-side',
                role: 'assistant',
                usage: { input_tokens: 200, cache_read_input_tokens: 4_000, output_tokens: 50 },
              },
            },
          ],
        },
      ];

      const ctx = claudeAdapter.parse({
        cwd: dir,
        transcript_path: transcriptPath,
      });

      for (const scenario of nonActiveFollowUps) {
        writeJsonl(transcriptPath, [baseAssistant, ...scenario.records]);

        // Within 300s TTL -> warm=true, NOT HOT
        const warmCheck = await enrichTranscript(ctx, {
          needCacheAnchor: true,
          now: anchorMs + 60_000,
        });
        expect(warmCheck.promptCache?.expiresAt, scenario.label).toBe(anchorMs + 300_000);
        expect(warmCheck.promptCache?.warm, scenario.label).toBe(true);
        expect(warmCheck.promptCache?.ttlLabel, scenario.label).toBeUndefined();

        // Past 300s TTL -> warm=false, NOT HOT
        const coldCheck = await enrichTranscript(ctx, {
          needCacheAnchor: true,
          now: anchorMs + 360_000,
        });
        expect(coldCheck.promptCache?.warm, scenario.label).toBe(false);
        expect(coldCheck.promptCache?.ttlLabel, scenario.label).toBeUndefined();
      }
    });

    it('never overwrites native promptCache.expiresAt or promptCache.warm when already present', async () => {
      const dir = createTempDir('xsl-transcript-cache-native-');
      const transcriptPath = path.join(dir, 'session.jsonl');
      const anchorMs = Date.parse('2026-12-02T04:00:00.000Z');

      writeJsonl(transcriptPath, [
        {
          type: 'assistant',
          timestamp: new Date(anchorMs).toISOString(),
          message: {
            id: 'msg-1',
            role: 'assistant',
            usage: { input_tokens: 1_000, cache_read_input_tokens: 9_000, output_tokens: 100 },
          },
        },
        {
          type: 'user',
          timestamp: new Date(anchorMs + 5_000).toISOString(),
          message: { role: 'user', content: 'Active prompt' },
        },
      ]);

      const nativeWarmCtx = claudeAdapter.parse({
        cwd: dir,
        transcript_path: transcriptPath,
        cost: { total_duration_ms: 10_000 },
        context_window: {
          context_window_size: 200_000,
          total_input_tokens: 1_000,
          total_output_tokens: 100,
          current_usage: {
            input_tokens: 1_000,
            output_tokens: 100,
            cache_read_input_tokens: 9_000,
            cache_creation_input_tokens: 0,
          },
        },
        prompt_cache: {
          warm: false,
          ttl: '5m',
          expires_at: Math.floor((anchorMs - 10_000) / 1000),
        },
      });

      const untouched = await enrichTranscript(nativeWarmCtx, {
        needCacheAnchor: true,
        now: anchorMs + 10_000,
      });
      expect(untouched.promptCache?.warm).toBe(false);
      expect(untouched.promptCache?.expiresAt).toBe(anchorMs - 10_000);
      expect(untouched.promptCache?.ttlLabel).toBe('5m');
    });
  });

  describe('cross-harness session cache aggregation & accuracy guards', () => {
    it('upgrades Claude session hitRatio and session cache volumes when native prompt_cache is absent, excluding sidechain and API errors', async () => {
      const dir = createTempDir('xsl-transcript-claude-session-cache-');
      const transcriptPath = path.join(dir, 'session.jsonl');

      writeJsonl(transcriptPath, [
        { type: 'user', timestamp: '2026-12-05T01:00:00.000Z' },
        // Turn 1: cold write (10k in + 50k write)
        {
          type: 'assistant',
          timestamp: '2026-12-05T01:00:05.000Z',
          message: {
            id: 'msg-t1',
            role: 'assistant',
            usage: {
              input_tokens: 10_000,
              cache_creation_input_tokens: 50_000,
              cache_read_input_tokens: 0,
              output_tokens: 300,
            },
          },
        },
        // Sidechain uncached call must NOT skew main-chain hitRatio or session cache volumes
        {
          type: 'assistant',
          isSidechain: true,
          timestamp: '2026-12-05T01:00:10.000Z',
          message: {
            id: 'msg-side',
            role: 'assistant',
            usage: { input_tokens: 90_000, cache_read_input_tokens: 0, output_tokens: 200 },
          },
        },
        // API error entry must NOT skew main-chain usage or move cache anchor
        {
          type: 'assistant',
          isApiErrorMessage: true,
          timestamp: '2026-12-05T01:00:15.000Z',
          message: {
            id: 'msg-err',
            role: 'assistant',
            usage: { input_tokens: 80_000, cache_read_input_tokens: 0, output_tokens: 0 },
          },
        },
        // Turn 2: streaming chunks for same message.id where second chunk omits cache_read_input_tokens
        {
          type: 'assistant',
          timestamp: '2026-12-05T01:01:00.000Z',
          message: {
            id: 'msg-t2',
            role: 'assistant',
            usage: {
              input_tokens: 2_000,
              cache_read_input_tokens: 100_000,
              cache_creation_input_tokens: 0,
              output_tokens: 100,
            },
          },
        },
        {
          type: 'assistant',
          timestamp: '2026-12-05T01:01:02.000Z',
          message: {
            id: 'msg-t2',
            role: 'assistant',
            usage: {
              input_tokens: 2_000,
              output_tokens: 400,
            },
          },
        },
        // Turn 3: current turn (cache miss/write) — live payload only has this turn!
        {
          type: 'assistant',
          timestamp: '2026-12-05T01:02:00.000Z',
          message: {
            id: 'msg-t3',
            role: 'assistant',
            usage: {
              input_tokens: 8_000,
              cache_read_input_tokens: 20_000,
              cache_creation_input_tokens: 10_000,
              output_tokens: 250,
            },
          },
        },
      ]);

      const claudeNoNativePc = claudeAdapter.parse({
        cwd: dir,
        transcript_path: transcriptPath,
        cost: { total_duration_ms: 120_000 },
        context_window: {
          context_window_size: 200_000,
          total_input_tokens: 20_000,
          total_output_tokens: 950,
          current_usage: {
            input_tokens: 8_000,
            output_tokens: 250,
            cache_read_input_tokens: 20_000,
            cache_creation_input_tokens: 10_000,
          },
        },
      });
      // Adapter fallback is turn-only: 20k / (8k + 20k + 10k) = 20/38 ≈ 0.5263
      expect(claudeNoNativePc.promptCache?.hitRatio).toBeCloseTo(20_000 / 38_000, 5);

      const enriched = await enrichTranscript(claudeNoNativePc, {
        needSessionCache: true,
        needSessionCacheVolumes: true,
      });
      // Main-chain full-session totals (excluding sidechain & API error):
      // input = 10k + 2k + 8k = 20k, cacheRead = 0 + 100k + 20k = 120k, cacheWrite = 50k + 0 + 10k = 60k
      // hitRatio = 120k / (20k + 120k + 60k) = 120k / 200k = 0.60
      expect(enriched.promptCache?.hitRatio).toBeCloseTo(0.6, 5);
      expect(enriched.tokens?.cachedRead).toBe(120_000);
      expect(enriched.tokens?.cachedWrite).toBe(60_000);
      // Turn-scoped fields stay preserved for scope='turn'
      expect(enriched.tokens?.turnCachedRead).toBe(20_000);
      expect(enriched.tokens?.turnCachedWrite).toBe(10_000);

      // Native Claude prompt_cache.hit_ratio must NEVER be overwritten by transcript estimate
      const claudeWithNativePc = claudeAdapter.parse({
        cwd: dir,
        transcript_path: transcriptPath,
        cost: { total_duration_ms: 120_000 },
        context_window: {
          context_window_size: 200_000,
          total_input_tokens: 20_000,
          total_output_tokens: 950,
          current_usage: {
            input_tokens: 8_000,
            output_tokens: 250,
            cache_read_input_tokens: 20_000,
            cache_creation_input_tokens: 10_000,
          },
        },
        prompt_cache: {
          caching_observed: true,
          hit_ratio: 0.94,
          warm: true,
        },
      });
      const preservedNative = await enrichTranscript(claudeWithNativePc, {
        needSessionCache: true,
        needSessionCacheVolumes: true,
      });
      expect(preservedNative.promptCache?.hitRatio).toBeCloseTo(0.94, 5);
      expect(preservedNative.tokens?.cachedRead).toBe(120_000);
      expect(preservedNative.tokens?.cachedWrite).toBe(60_000);
    });

    it('never clobbers positive live AGY hitRatio with 0 from an unflushed/write-only transcript, and avoids overwriting cachedRead on tail-truncated transcripts', async () => {
      const dir = createTempDir('xsl-transcript-agy-cache-guard-');
      const unflushedPath = path.join(dir, 'unflushed.jsonl');

      writeJsonl(unflushedPath, [
        {
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-05T02:00:00.000Z',
          input_tokens: 10_000,
          cache_write_tokens: 40_000,
          output_tokens: 200,
        },
      ]);

      const agyLive = parseAgyPayload({
        cwd: dir,
        transcript_path: unflushedPath,
        context_window: {
          context_window_size: 1_000_000,
          total_input_tokens: 15_000,
          total_output_tokens: 500,
          current_usage: {
            input_tokens: 5_000,
            cache_read_input_tokens: 45_000,
            cache_creation_input_tokens: 0,
            output_tokens: 300,
          },
        },
      });
      expect(agyLive.promptCache?.hitRatio).toBeCloseTo(0.9, 5);

      const guarded = await enrichTranscript(agyLive, { needSessionCache: true });
      // Must keep live 90% instead of clobbering to 0%
      expect(guarded.promptCache?.hitRatio).toBeCloseTo(0.9, 5);
      expect(guarded.tokens?.cachedRead).toBe(45_000);

      // Tail-truncated transcript (> maxTailBytes): computes tail hitRatio without replacing cachedRead with truncated sum
      const largePath = path.join(dir, 'large.jsonl');
      writeJsonl(largePath, [
        ...Array.from({ length: 30 }, (_, i) => ({
          type: 'PLANNER_RESPONSE',
          created_at: `2026-12-05T02:00:${String(i).padStart(2, '0')}.000Z`,
          note: 'x'.repeat(200),
          input_tokens: 1_000,
          cache_read_tokens: 9_000,
          output_tokens: 50,
        })),
        {
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-05T02:01:00.000Z',
          input_tokens: 10_000,
          cache_read_tokens: 40_000,
          cache_write_tokens: 0,
          output_tokens: 200,
        },
        {
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-05T02:02:00.000Z',
          input_tokens: 5_000,
          cache_read_tokens: 45_000,
          cache_write_tokens: 0,
          output_tokens: 300,
        },
      ]);

      const agyLarge = parseAgyPayload({
        cwd: dir,
        transcript_path: largePath,
        context_window: {
          context_window_size: 1_000_000,
          total_input_tokens: 45_000,
          total_output_tokens: 2_000,
          current_usage: {
            input_tokens: 5_000,
            cache_read_input_tokens: 45_000,
            cache_creation_input_tokens: 0,
            output_tokens: 300,
          },
        },
      });
      const truncated = await enrichTranscript(agyLarge, {
        needSessionCache: true,
        needSessionCacheVolumes: true,
        maxTailBytes: 1024,
      });
      // A partial tail cannot represent a session. Keep the same live fallback as cache-io.
      expect(truncated.promptCache?.hitRatio).toBeCloseTo(0.9);
      expect(truncated.tokens?.cachedRead).toBe(45_000);
    });

    it('computes accurate inclusive and official additive cache ratios on Grok and Gemini usageMetadata transcripts', async () => {
      const dir = createTempDir('xsl-transcript-inclusive-cache-');
      const grokInclusivePath = path.join(dir, 'grok-inclusive.jsonl');
      writeJsonl(grokInclusivePath, [
        {
          timestamp: '2026-12-05T03:00:00.000Z',
          usage: {
            prompt_tokens: 100_000,
            cached_prompt_text_tokens: 80_000,
            completion_tokens: 500,
          },
        },
        {
          timestamp: '2026-12-05T03:01:00.000Z',
          usage: {
            input_tokens: 100_000,
            cached_input_tokens: 90_000,
            output_tokens: 500,
          },
        },
      ]);

      const grokInclusiveCtx = grokAdapter.parse({
        trigger: 'state',
        cwd: dir,
        transcript_path: grokInclusivePath,
        context_window: { context_window_size: 256_000 },
      });
      const enrichedGrokInclusive = await enrichTranscript(grokInclusiveCtx);
      // Explicit inclusive: (80k + 90k) / (100k + 100k) = 170k / 200k = 0.85 (NOT 170k / 370k = 0.459!)
      expect(enrichedGrokInclusive.promptCache?.hitRatio).toBeCloseTo(0.85, 5);
      // Latest context window is 100k (NOT double-counted 190k!)
      expect(enrichedGrokInclusive.contextWindow?.usedTokens).toBe(100_000);
      expect(enrichedGrokInclusive.tokens?.total).toBe(201_000);

      // Official Grok CLI headless/update additive usage (14-headless-mode.md):
      // camelCase `{ inputTokens (uncached), outputTokens, cacheReadTokens, cacheWriteTokens }`
      // and snake_case `{ input_tokens (uncached), output_tokens, cache_read_input_tokens }`
      // MUST resolve as additive even at low hit rates (`inputTokens >= cacheReadTokens`)
      const grokAdditivePath = path.join(dir, 'grok-additive.jsonl');
      writeJsonl(grokAdditivePath, [
        {
          timestamp: '2026-12-05T03:02:00.000Z',
          usage: {
            inputTokens: 80_000,
            outputTokens: 500,
            cacheReadTokens: 20_000,
            cacheWriteTokens: 0,
          },
        },
        {
          timestamp: '2026-12-05T03:03:00.000Z',
          usage: {
            input_tokens: 80_000,
            output_tokens: 500,
            cache_read_input_tokens: 20_000,
            cache_creation_input_tokens: 0,
            total_tokens: 100_500,
          },
        },
      ]);
      const grokAdditiveCtx = grokAdapter.parse({
        trigger: 'state',
        cwd: dir,
        transcript_path: grokAdditivePath,
        context_window: { context_window_size: 256_000 },
      });
      const enrichedGrokAdditive = await enrichTranscript(grokAdditiveCtx);
      // Additive: (20k + 20k) / (100k + 100k) = 0.20 (NOT inclusive 20k / 80k = 0.25!)
      expect(enrichedGrokAdditive.promptCache?.hitRatio).toBeCloseTo(0.2, 5);
      expect(enrichedGrokAdditive.contextWindow?.usedTokens).toBe(100_000);
      expect(enrichedGrokAdditive.tokens?.cachedRead).toBe(40_000);
      expect(enrichedGrokAdditive.tokens?.total).toBe(201_000);

      // Gemini usageMetadata inside AGY transcript is inclusive (`promptTokenCount` includes `cachedContentTokenCount`)
      const geminiPath = path.join(dir, 'gemini.jsonl');
      writeJsonl(geminiPath, [
        {
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-05T03:05:00.000Z',
          usageMetadata: {
            promptTokenCount: 200_000,
            cachedContentTokenCount: 160_000,
            candidatesTokenCount: 400,
          },
        },
      ]);
      const agyGeminiCtx = parseAgyPayload({
        cwd: dir,
        transcript_path: geminiPath,
        context_window: { context_window_size: 1_000_000 },
      });
      const enrichedGemini = await enrichTranscript(agyGeminiCtx, { needSessionCache: true });
      // Inclusive: 160k / 200k = 0.80 (NOT 160k / 360k = 0.444!)
      expect(enrichedGemini.promptCache?.hitRatio).toBeCloseTo(0.8, 5);
      expect(enrichedGemini.contextWindow?.usedTokens).toBe(200_000);
      expect(enrichedGemini.tokens?.total).toBe(200_400);
    });

    it('preserves streaming chunk context/cache across zero-filled chunks, infers 1h ephemeral TTL, isolates sidechains when tokens are absent, and skips unnecessary disk reads when cachedWrite is omitted', async () => {
      const dir = createTempDir('xsl-transcript-stream-1h-');
      const streamPath = path.join(dir, 'stream.jsonl');
      const chunk1Ms = Date.parse('2026-12-05T05:00:00.000Z');
      const chunk2Ms = Date.parse('2026-12-05T05:00:10.000Z');

      writeJsonl(streamPath, [
        // Streaming chunk 1 with 1h ephemeral cache creation + large cache read
        {
          type: 'assistant',
          timestamp: new Date(chunk1Ms).toISOString(),
          message: {
            id: 'msg-stream-1',
            role: 'assistant',
            usage: {
              input_tokens: 2_000,
              cache_read_input_tokens: 100_000,
              cache_creation_input_tokens: 0,
              cache_creation: {
                ephemeral_1h_input_tokens: 18_000,
              },
              output_tokens: 50,
            },
          },
        },
        // Streaming chunk 2 (zero-filled serializer defaults) for SAME message.id
        {
          type: 'assistant',
          timestamp: new Date(chunk2Ms).toISOString(),
          message: {
            id: 'msg-stream-1',
            role: 'assistant',
            usage: {
              input_tokens: 0,
              cache_read_input_tokens: 0,
              cache_creation_input_tokens: 0,
              output_tokens: 450,
            },
          },
        },
        // Sidechain record with huge cache read must NOT leak into tokens.cachedRead when payload lacks tokens
        {
          type: 'assistant',
          isSidechain: true,
          timestamp: new Date(chunk2Ms + 2_000).toISOString(),
          message: {
            id: 'msg-side-only',
            role: 'assistant',
            usage: {
              input_tokens: 5_000,
              cache_read_input_tokens: 999_000,
              cache_creation_input_tokens: 88_000,
              output_tokens: 100,
            },
          },
        },
      ]);

      const ctx = claudeAdapter.parse({
        cwd: dir,
        transcript_path: streamPath,
        context_window: { context_window_size: 200_000 },
      });
      const enriched = await enrichTranscript(ctx, {
        needCompactions: true,
        needSessionCache: true,
        needCacheAnchor: true,
        now: chunk2Ms + 600_000, // 10 minutes after chunk 2 -> STILL WARM on 1h TTL!
      });

      // Zero-filled chunk 2 must NOT wipe chunk 1's input/cache counts, corrupt contextWindow, or trigger false compaction
      expect(enriched.tokens?.cachedRead).toBe(100_000);
      expect(enriched.tokens?.cachedWrite).toBe(18_000);
      expect(enriched.contextWindow?.usedTokens).toBe(120_000);
      expect(enriched.session.compactionCount).toBe(0);
      expect(enriched.promptCache?.hitRatio).toBeCloseTo(100_000 / 120_000, 5);
      // Anchor advances to final chunk timestamp (chunk2Ms) and infers 3600s (1h) from ephemeral_1h_input_tokens
      expect(enriched.promptCache?.ttlSeconds).toBe(3_600);
      expect(enriched.promptCache?.expiresAt).toBe(chunk2Ms + 3_600_000);
      expect(enriched.promptCache?.warm).toBe(true);

      // Explicit fallbackCacheTtlSeconds still takes precedence over observed 1h hint
      const overriddenTtl = await enrichTranscript(ctx, {
        needCacheAnchor: true,
        fallbackCacheTtlSeconds: 300,
        now: chunk2Ms + 600_000,
      });
      expect(overriddenTtl.promptCache?.ttlSeconds).toBe(300);
      expect(overriddenTtl.promptCache?.warm).toBe(false);

      // Grok payload with input, output, cachedRead, duration, and contextWindow (omitting cachedWrite)
      // must skip transcript enrichment when no need* flags are set
      const grokCompleteNoWrite = grokAdapter.parse({
        trigger: 'state',
        cwd: dir,
        transcript_path: streamPath,
        cost: { total_duration_ms: 10_000 },
        context_window: {
          context_window_size: 256_000,
          context_tokens: 50_000,
          session_input_tokens: 80_000,
          session_output_tokens: 4_000,
          session_usage: {
            prompt_tokens: 80_000,
            cached_prompt_text_tokens: 60_000,
          },
        },
      });
      const skipped = await enrichTranscript(grokCompleteNoWrite);
      expect(skipped).toBe(grokCompleteNoWrite);
    });

    it('accurately aggregates full-session cache rate, volumes, and 1h TTL on >128KB Claude & AGY transcripts with incremental caching and safety-cap fallback', async () => {
      const dir = createTempDir('xsl-transcript-large-session-');
      const cacheDir = createTempDir('xsl-transcript-scan-cache-');
      const claudeLargePath = path.join(dir, 'claude-large.jsonl');
      const t0 = Date.parse('2026-12-05T06:00:00.000Z');
      const tLast = t0 + 60_000;

      // Turn 1 sits BEFORE the 128 KB tail window and carries the initial 20k 1h ephemeral write
      const paddingBlob = 'p'.repeat(4096);
      const initialClaudeRecords: unknown[] = [
        {
          type: 'user',
          timestamp: new Date(t0).toISOString(),
          message: { role: 'user', content: 'start large session' },
        },
        {
          type: 'assistant',
          timestamp: new Date(t0 + 2_000).toISOString(),
          message: {
            id: 'cc-big-1',
            role: 'assistant',
            usage: {
              input_tokens: 2_000,
              cache_creation_input_tokens: 20_000,
              cache_creation: {
                ephemeral_1h_input_tokens: 20_000,
                ephemeral_5m_input_tokens: 0,
              },
              cache_read_input_tokens: 0,
              output_tokens: 200,
            },
          },
        },
        // >160 KB of tool_result / attachment records push Turn 1 well before the 128 KB tail
        ...Array.from({ length: 42 }, (_, idx) => ({
          type: 'attachment',
          timestamp: new Date(t0 + 3_000 + idx * 500).toISOString(),
          blob: paddingBlob,
        })),
        // Recent turns inside the 128 KB tail have 0 new writes (pure cache hits)
        {
          type: 'assistant',
          timestamp: new Date(t0 + 50_000).toISOString(),
          message: {
            id: 'cc-big-2',
            role: 'assistant',
            usage: {
              input_tokens: 1_000,
              cache_creation_input_tokens: 0,
              cache_creation: {
                ephemeral_1h_input_tokens: 0,
                ephemeral_5m_input_tokens: 0,
              },
              cache_read_input_tokens: 22_000,
              output_tokens: 150,
            },
          },
        },
        {
          type: 'assistant',
          timestamp: new Date(tLast).toISOString(),
          message: {
            id: 'cc-big-3',
            role: 'assistant',
            usage: {
              input_tokens: 1_000,
              cache_creation_input_tokens: 0,
              cache_creation: {
                ephemeral_1h_input_tokens: 0,
                ephemeral_5m_input_tokens: 0,
              },
              cache_read_input_tokens: 22_000,
              output_tokens: 150,
            },
          },
        },
      ];
      writeJsonl(claudeLargePath, initialClaudeRecords);
      expect(fs.statSync(claudeLargePath).size).toBeGreaterThan(160 * 1024);

      const claudeLive = claudeAdapter.parse({
        cwd: dir,
        transcript_path: claudeLargePath,
        cost: { total_duration_ms: 60_000 },
        context_window: {
          context_window_size: 200_000,
          total_input_tokens: 4_000,
          total_output_tokens: 500,
          current_usage: {
            input_tokens: 1_000,
            output_tokens: 150,
            cache_read_input_tokens: 22_000,
            cache_creation_input_tokens: 0,
            cache_creation: {
              ephemeral_1h_input_tokens: 0,
              ephemeral_5m_input_tokens: 0,
            },
          },
        },
      });

      const nowWarm1h = tLast + 10 * 60_000; // 10m after last turn: expired under 5m, warm under 1h!
      const enriched1 = await enrichTranscript(claudeLive, {
        needSessionCache: true,
        needSessionCacheVolumes: true,
        needCacheAnchor: true,
        cacheDir,
        now: nowWarm1h,
      });

      // Full-session totals: input=4k, read=44k, write=20k -> denom=68k, hitRatio=44/68 ≈ 0.6471
      // (128 KB tail alone would wrongly report 44/46 ≈ 0.9565 and drop 1h TTL to 300s!)
      expect(enriched1.promptCache?.hitRatio).toBeCloseTo(44_000 / 68_000, 5);
      expect(enriched1.tokens?.cachedRead).toBe(44_000);
      expect(enriched1.tokens?.cachedWrite).toBe(20_000);
      expect(getTokenCacheSemantics(enriched1.tokens)?.cacheScope).toBe('session');
      expect(getTokenCacheSemantics(enriched1.tokens)?.sessionCacheTotalInput).toBe(68_000);
      expect(enriched1.promptCache?.ttlSeconds).toBe(3_600);
      expect(enriched1.promptCache?.warm).toBe(true);
      expect(enriched1.promptCache?.expiresAt).toBe(tLast + 3_600_000);

      // Warm cache hit on unchanged file produces identical exact totals
      const enrichedCached = await enrichTranscript(claudeLive, {
        needSessionCache: true,
        needSessionCacheVolumes: true,
        needCacheAnchor: true,
        cacheDir,
        now: nowWarm1h + 5_000,
      });
      expect(enrichedCached.promptCache?.hitRatio).toBeCloseTo(44_000 / 68_000, 5);
      expect(enrichedCached.tokens?.cachedRead).toBe(44_000);
      expect(enrichedCached.tokens?.cachedWrite).toBe(20_000);
      expect(enrichedCached.promptCache?.ttlSeconds).toBe(3_600);

      // Incremental append: streaming chunk 1 + chunk 2 across two appends (plus non-newline-terminated line)
      const chunk1Line = JSON.stringify({
        type: 'assistant',
        timestamp: new Date(tLast + 10_000).toISOString(),
        message: {
          id: 'cc-big-4',
          role: 'assistant',
          usage: {
            input_tokens: 1_000,
            cache_read_input_tokens: 21_000,
            cache_creation_input_tokens: 0,
            output_tokens: 40,
          },
        },
      });
      fs.appendFileSync(claudeLargePath, `${chunk1Line}\n`, 'utf8');
      const afterChunk1 = await enrichTranscript(claudeLive, {
        needSessionCache: true,
        needSessionCacheVolumes: true,
        needCacheAnchor: true,
        cacheDir,
        now: nowWarm1h + 15_000,
      });
      expect(afterChunk1.tokens?.cachedRead).toBe(65_000);
      expect(afterChunk1.promptCache?.hitRatio).toBeCloseTo(65_000 / 90_000, 5);

      // Append streaming chunk 2 for SAME message.id without trailing newline -> must merge, never double-count!
      const chunk2Line = JSON.stringify({
        type: 'assistant',
        timestamp: new Date(tLast + 12_000).toISOString(),
        message: {
          id: 'cc-big-4',
          role: 'assistant',
          usage: {
            input_tokens: 0,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
            output_tokens: 300,
          },
        },
      });
      fs.appendFileSync(claudeLargePath, chunk2Line, 'utf8');
      const afterChunk2 = await enrichTranscript(claudeLive, {
        needSessionCache: true,
        needSessionCacheVolumes: true,
        needCacheAnchor: true,
        cacheDir,
        now: nowWarm1h + 20_000,
      });
      expect(afterChunk2.tokens?.cachedRead).toBe(65_000);
      expect(afterChunk2.tokens?.cachedWrite).toBe(20_000);
      expect(afterChunk2.promptCache?.hitRatio).toBeCloseTo(65_000 / 90_000, 5);

      // File overwrite/truncation at same path invalidates cached offset cleanly via head/end fingerprint
      writeJsonl(claudeLargePath, [
        ...Array.from({ length: 42 }, (_, idx) => ({
          type: 'attachment',
          timestamp: new Date(t0 + idx * 100).toISOString(),
          blob: 'q'.repeat(4096),
        })),
        {
          type: 'assistant',
          timestamp: new Date(tLast + 20_000).toISOString(),
          message: {
            id: 'cc-rewritten-1',
            role: 'assistant',
            usage: {
              input_tokens: 5_000,
              cache_read_input_tokens: 45_000,
              cache_creation_input_tokens: 0,
              output_tokens: 200,
            },
          },
        },
      ]);
      const afterRewrite = await enrichTranscript(claudeLive, {
        needSessionCache: true,
        needSessionCacheVolumes: true,
        cacheDir,
        now: nowWarm1h + 30_000,
      });
      expect(afterRewrite.tokens?.cachedRead).toBe(45_000);
      expect(afterRewrite.tokens?.cachedWrite).toBe(0);
      expect(afterRewrite.promptCache?.hitRatio).toBeCloseTo(45_000 / 50_000, 5);

      // Large (>128 KB) AGY transcript upgrades full-session hitRatio and cachedRead cleanly
      const agyLargePath = path.join(dir, 'agy-large.jsonl');
      writeJsonl(agyLargePath, [
        // Cold early steps before tailOffset
        {
          type: 'PLANNER_RESPONSE',
          created_at: new Date(t0).toISOString(),
          input_tokens: 30_000,
          cache_read_tokens: 0,
          output_tokens: 200,
        },
        ...Array.from({ length: 40 }, (_, idx) => ({
          type: 'GENERIC',
          created_at: new Date(t0 + 1_000 + idx * 500).toISOString(),
          payload: 'a'.repeat(4096),
        })),
        // Warm tail steps inside last 128 KB
        {
          type: 'PLANNER_RESPONSE',
          created_at: new Date(tLast).toISOString(),
          input_tokens: 10_000,
          cache_read_tokens: 60_000,
          output_tokens: 300,
        },
      ]);
      expect(fs.statSync(agyLargePath).size).toBeGreaterThan(160 * 1024);
      const agyLive = parseAgyPayload({
        cwd: dir,
        transcript_path: agyLargePath,
        context_window: {
          context_window_size: 1_000_000,
          total_input_tokens: 40_000,
          total_output_tokens: 500,
          current_usage: {
            input_tokens: 10_000,
            cache_read_input_tokens: 60_000,
            cache_creation_input_tokens: 0,
            output_tokens: 300,
          },
        },
      });
      const agyEnriched = await enrichTranscript(agyLive, {
        needSessionCache: true,
        needSessionCacheVolumes: true,
        cacheDir,
        now: tLast + 5_000,
      });
      // Full session: 60k / (30k + 10k + 60k) = 60% (NOT tail-only 60k / 70k = 85.7%!)
      expect(agyEnriched.promptCache?.hitRatio).toBeCloseTo(0.6, 5);
      expect(agyEnriched.tokens?.cachedRead).toBe(60_000);
      expect(getTokenCacheSemantics(agyEnriched.tokens)?.cacheScope).toBe('session');
      expect(getTokenCacheSemantics(agyEnriched.tokens)?.sessionCacheTotalInput).toBe(100_000);

      // Safety-cap fallback (cold scan with `stat.size > maxSessionScanBytes`): MUST NOT stamp partial-tail volumes as `cacheScope: 'session'`
      const cappedCacheDir = createTempDir('xsl-transcript-capped-cache-');
      const agyNoTokens = parseAgyPayload({
        cwd: dir,
        transcript_path: agyLargePath,
        context_window: { context_window_size: 1_000_000 },
      });
      const cappedNoTokens = await enrichTranscript(agyNoTokens, {
        needSessionCache: true,
        needSessionCacheVolumes: true,
        maxSessionScanBytes: 4096,
        cacheDir: cappedCacheDir,
        now: tLast + 5_000,
      });
      expect(getTokenCacheSemantics(cappedNoTokens.tokens)?.cacheScope).toBeUndefined();
      expect(getTokenCacheSemantics(cappedNoTokens.tokens)?.sessionCacheTotalInput).toBeUndefined();

      // Safety-cap fallback when live payload has cumulative `total_input_tokens` but NO `current_usage`:
      // MUST NOT mix partial-tail `cachedRead` next to full-session `tokens.input`
      const agySessionInputOnly = parseAgyPayload({
        cwd: dir,
        transcript_path: agyLargePath,
        context_window: {
          context_window_size: 1_000_000,
          total_input_tokens: 40_000,
          total_output_tokens: 500,
        },
      });
      const cappedWithSessionIn = await enrichTranscript(agySessionInputOnly, {
        needSessionCache: true,
        needSessionCacheVolumes: true,
        maxSessionScanBytes: 4096,
        cacheDir: cappedCacheDir,
        now: tLast + 5_000,
      });
      expect(cappedWithSessionIn.tokens?.cachedRead).toBeUndefined();
      expect(cappedWithSessionIn.tokens?.cachedWrite).toBeUndefined();
      expect(getTokenCacheSemantics(cappedWithSessionIn.tokens)?.cacheScope).toBe('turn');
    });

    it('never mixes single-turn cachedRead with multi-turn cachedWrite and computes additive tokens.total accurately', async () => {
      const dir = createTempDir('xsl-transcript-mixed-scope-');
      const transcriptPath = path.join(dir, 'claude-mixed.jsonl');
      writeJsonl(transcriptPath, [
        {
          type: 'assistant',
          timestamp: '2026-12-05T07:00:00.000Z',
          message: {
            id: 'm1',
            role: 'assistant',
            usage: {
              input_tokens: 5_000,
              cache_creation_input_tokens: 50_000,
              cache_read_input_tokens: 0,
              output_tokens: 200,
            },
          },
        },
        {
          type: 'assistant',
          timestamp: '2026-12-05T07:01:00.000Z',
          message: {
            id: 'm2',
            role: 'assistant',
            usage: {
              input_tokens: 2_000,
              cache_creation_input_tokens: 10_000,
              cache_read_input_tokens: 55_000,
              output_tokens: 300,
            },
          },
        },
      ]);

      // Live Claude payload has turn-scoped `cachedRead` set while `cachedWrite` is undefined.
      // When `needSessionCache`/`needSessionCacheVolumes` are NOT requested (`canUpgradeSessionCacheVolumes === false`),
      // `cachedWrite` MUST stay `undefined` instead of pulling multi-turn 60k!
      const liveReadOnly = claudeAdapter.parse({
        cwd: dir,
        transcript_path: transcriptPath,
        context_window: {
          context_window_size: 200_000,
          total_input_tokens: 7_000,
          total_output_tokens: 500,
          current_usage: {
            input_tokens: 2_000,
            output_tokens: 300,
            cache_read_input_tokens: 55_000,
          },
        },
      });
      const enrichedReadOnly = await enrichTranscript(liveReadOnly, { needTurns: true });
      expect(enrichedReadOnly.tokens?.cachedRead).toBe(55_000);
      expect(enrichedReadOnly.tokens?.cachedWrite).toBeUndefined();

      // Symmetric case: cold-write turn has `cachedWrite` set while `cachedRead` is undefined.
      // Must NOT pull multi-turn 55k `cachedRead` when `canUpgradeSessionCacheVolumes === false`!
      const liveWriteOnly = claudeAdapter.parse({
        cwd: dir,
        transcript_path: transcriptPath,
        context_window: {
          context_window_size: 200_000,
          total_input_tokens: 7_000,
          total_output_tokens: 500,
          current_usage: {
            input_tokens: 2_000,
            output_tokens: 300,
            cache_creation_input_tokens: 10_000,
          },
        },
      });
      const enrichedWriteOnly = await enrichTranscript(liveWriteOnly, { needTurns: true });
      expect(enrichedWriteOnly.tokens?.cachedWrite).toBe(10_000);
      expect(enrichedWriteOnly.tokens?.cachedRead).toBeUndefined();

      // Additive AGY transcript with missing `status.tokens`: `tokens.total` includes cachedRead + cachedWrite
      const agyAdditivePath = path.join(dir, 'agy-additive.jsonl');
      writeJsonl(agyAdditivePath, [
        {
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-05T07:05:00.000Z',
          input_tokens: 10_000,
          cache_read_tokens: 80_000,
          cache_write_tokens: 5_000,
          output_tokens: 1_000,
        },
      ]);
      const agyNoTokens = parseAgyPayload({
        cwd: dir,
        transcript_path: agyAdditivePath,
        context_window: { context_window_size: 1_000_000 },
      });
      const agyAdditiveEnriched = await enrichTranscript(agyNoTokens);
      expect(agyAdditiveEnriched.tokens).toEqual({
        input: 10_000,
        output: 1_000,
        cachedRead: 80_000,
        cachedWrite: 5_000,
        total: 96_000,
      });
    });

    it('handles Grok streaming-json/messages-json terminal summaries without double-counting, ACP _meta.usage inclusive tokens, UTF-8 chunk boundaries, midpoint cache invalidation, straddling streaming chunks, and session-scoped total derivation', async () => {
      const dir = createTempDir('xsl-transcript-hardening-');
      const cacheDir = createTempDir('xsl-transcript-hardening-cache-');
      const t0 = Date.parse('2026-12-05T08:00:00.000Z');

      // 1. Grok streaming-json: per-response `type: "usage"` + terminal `type: "end"` summary must NOT double-count!
      const streamingJsonPath = path.join(dir, 'grok-streaming-json.jsonl');
      writeJsonl(streamingJsonPath, [
        {
          type: 'usage',
          messageId: 'resp_1',
          timestamp: new Date(t0).toISOString(),
          usage: {
            input_tokens: 800,
            cache_read_input_tokens: 4_000,
            cache_creation_input_tokens: 200,
            output_tokens: 100,
          },
        },
        {
          type: 'usage',
          messageId: 'resp_2',
          timestamp: new Date(t0 + 5_000).toISOString(),
          usage: {
            input_tokens: 200,
            cache_read_input_tokens: 4_800,
            cache_creation_input_tokens: 0,
            output_tokens: 50,
          },
        },
        {
          type: 'end',
          requestId: 'req_final',
          timestamp: new Date(t0 + 6_000).toISOString(),
          usage: {
            input_tokens: 1_000,
            cache_read_input_tokens: 8_800,
            cache_creation_input_tokens: 200,
            output_tokens: 150,
            total_tokens: 10_150,
          },
        },
      ]);
      const grokStreamCtx = grokAdapter.parse({
        trigger: 'state',
        cwd: dir,
        transcript_path: streamingJsonPath,
        context_window: { context_window_size: 256_000 },
      });
      const enrichedStreamJson = await enrichTranscript(grokStreamCtx, {
        cacheDir,
        now: t0 + 7_000,
      });
      expect(enrichedStreamJson.tokens).toEqual({
        input: 1_000,
        output: 150,
        cachedRead: 8_800,
        cachedWrite: 200,
        total: 10_150,
      });
      expect(enrichedStreamJson.promptCache?.hitRatio).toBeCloseTo(8_800 / 10_000, 5);

      // 1b. Large (>128 KB) streaming-json with `type: "usage"` before tailOffset and cumulative `type: "end"`
      //     appended incrementally MUST persist `sawPerStepUsage` in scan cache and never double-count!
      const largeStreamingJsonPath = path.join(dir, 'grok-large-streaming-json.jsonl');
      writeJsonl(largeStreamingJsonPath, [
        {
          type: 'usage',
          messageId: 'resp_lg_1',
          timestamp: new Date(t0).toISOString(),
          usage: {
            input_tokens: 4_000,
            cache_read_input_tokens: 16_000,
            cache_creation_input_tokens: 0,
            output_tokens: 300,
          },
        },
        ...Array.from({ length: 42 }, (_, idx) => ({
          type: 'text',
          timestamp: new Date(t0 + 1_000 + idx * 100).toISOString(),
          data: 'x'.repeat(4096),
        })),
      ]);
      const largeStreamCtx = grokAdapter.parse({
        trigger: 'state',
        cwd: dir,
        transcript_path: largeStreamingJsonPath,
        context_window: { context_window_size: 256_000 },
      });
      const beforeEnd = await enrichTranscript(largeStreamCtx, { cacheDir, now: t0 + 10_000 });
      expect(beforeEnd.tokens?.cachedRead).toBe(16_000);
      expect(beforeEnd.promptCache?.hitRatio).toBeCloseTo(0.8, 5);

      // Append terminal `type: "end"` summary line after cache checkpoint
      fs.appendFileSync(
        largeStreamingJsonPath,
        `${JSON.stringify({
          type: 'end',
          requestId: 'req_lg_final',
          timestamp: new Date(t0 + 12_000).toISOString(),
          usage: {
            input_tokens: 4_000,
            cache_read_input_tokens: 16_000,
            cache_creation_input_tokens: 0,
            output_tokens: 300,
            total_tokens: 20_300,
          },
        })}\n`,
        'utf8',
      );
      const afterEnd = await enrichTranscript(largeStreamCtx, { cacheDir, now: t0 + 13_000 });
      expect(afterEnd.tokens).toEqual({
        input: 4_000,
        output: 300,
        cachedRead: 16_000,
        cachedWrite: 0,
        total: 20_300,
      });
      expect(afterEnd.promptCache?.hitRatio).toBeCloseTo(0.8, 5);

      // 2. Grok streaming-messages-json: per-message `assistant` + terminal `result` summary must NOT double-count,
      //    while `stream-json` (assistant has NO usage, ONLY `result` carries usage) IS counted accurately!
      const messagesJsonPath = path.join(dir, 'grok-messages-json.jsonl');
      writeJsonl(messagesJsonPath, [
        {
          type: 'assistant',
          timestamp: new Date(t0).toISOString(),
          message: {
            id: 'msg_0',
            role: 'assistant',
            usage: {
              input_tokens: 8_000,
              cache_read_input_tokens: 2_000,
              cache_creation_input_tokens: 0,
              output_tokens: 200,
            },
          },
        },
        {
          type: 'result',
          subtype: 'success',
          timestamp: new Date(t0 + 2_000).toISOString(),
          usage: {
            input_tokens: 8_000,
            cache_read_input_tokens: 2_000,
            cache_creation_input_tokens: 0,
            output_tokens: 200,
          },
        },
      ]);
      const enrichedMessagesJson = await enrichTranscript(
        grokAdapter.parse({
          trigger: 'state',
          cwd: dir,
          transcript_path: messagesJsonPath,
          context_window: { context_window_size: 256_000 },
        }),
        { cacheDir, now: t0 + 3_000 },
      );
      expect(enrichedMessagesJson.tokens?.cachedRead).toBe(2_000);
      expect(enrichedMessagesJson.tokens?.total).toBe(10_200);
      expect(enrichedMessagesJson.promptCache?.hitRatio).toBeCloseTo(0.2, 5);

      const resultOnlyPath = path.join(dir, 'grok-stream-json-result-only.jsonl');
      writeJsonl(resultOnlyPath, [
        {
          type: 'assistant',
          timestamp: new Date(t0).toISOString(),
          message: { role: 'assistant', content: [{ type: 'text', text: 'Done' }] },
        },
        {
          type: 'result',
          subtype: 'success',
          timestamp: new Date(t0 + 2_000).toISOString(),
          usage: {
            inputTokens: 30_000,
            outputTokens: 700,
            cacheReadTokens: 60_000,
            cacheWriteTokens: 10_000,
          },
        },
      ]);
      const enrichedResultOnly = await enrichTranscript(
        grokAdapter.parse({
          trigger: 'state',
          cwd: dir,
          transcript_path: resultOnlyPath,
          context_window: { context_window_size: 256_000 },
        }),
        { cacheDir, now: t0 + 3_000 },
      );
      expect(enrichedResultOnly.tokens).toEqual({
        input: 30_000,
        output: 700,
        cachedRead: 60_000,
        cachedWrite: 10_000,
        total: 100_700,
      });
      expect(enrichedResultOnly.promptCache?.hitRatio).toBeCloseTo(0.6, 5);

      // 3. Grok ACP `_meta.usage` (`14-headless-mode.md:312`): `inputTokens` is the full inclusive prompt sum!
      const acpUpdatesPath = path.join(dir, 'grok-acp-updates.jsonl');
      writeJsonl(acpUpdatesPath, [
        {
          method: 'session/update',
          timestamp: new Date(t0).toISOString(),
          params: {
            update: {
              sessionUpdate: 'usage',
              _meta: {
                usage: {
                  inputTokens: 100_000,
                  outputTokens: 500,
                  cacheReadTokens: 20_000,
                  cacheWriteTokens: 0,
                },
              },
            },
          },
        },
      ]);
      const enrichedAcp = await enrichTranscript(
        grokAdapter.parse({
          trigger: 'state',
          cwd: dir,
          transcript_path: acpUpdatesPath,
          context_window: { context_window_size: 256_000 },
        }),
        { cacheDir, now: t0 + 3_000 },
      );
      expect(enrichedAcp.promptCache?.hitRatio).toBeCloseTo(0.2, 5);
      expect(enrichedAcp.contextWindow?.usedTokens).toBe(100_000);
      expect(enrichedAcp.tokens?.total).toBe(100_500);

      // 4. Multi-byte UTF-8 split across 256 KiB chunk boundary + midpoint in-place rewrite invalidation
      const utf8LargePath = path.join(dir, 'claude-utf8-256k.jsonl');
      const padLine = JSON.stringify({ type: 'attachment', blob: 'a'.repeat(4000) });
      // Build >260 KiB so multi-byte CJK/emoji line straddles the 256 KiB (262144-byte) chunk boundary
      const preLines = Array.from({ length: 64 }, () => padLine);
      const midUsageLine = JSON.stringify({
        type: 'assistant',
        timestamp: new Date(t0 + 10_000).toISOString(),
        message: {
          id: 'utf8-mid',
          role: 'assistant',
          content: '测试缓存计算🔥'.repeat(500),
          usage: {
            input_tokens: 10_000,
            cache_read_input_tokens: 30_000,
            cache_creation_input_tokens: 0,
            output_tokens: 200,
          },
        },
      });
      const tailLine = JSON.stringify({
        type: 'assistant',
        timestamp: new Date(t0 + 20_000).toISOString(),
        message: {
          id: 'utf8-tail',
          role: 'assistant',
          usage: {
            input_tokens: 10_000,
            cache_read_input_tokens: 50_000,
            cache_creation_input_tokens: 0,
            output_tokens: 200,
          },
        },
      });
      const fullContent1 = `${[...preLines, midUsageLine, ...Array.from({ length: 34 }, () => padLine), tailLine].join('\n')}\n`;
      fs.writeFileSync(utf8LargePath, fullContent1, 'utf8');
      expect(fs.statSync(utf8LargePath).size).toBeGreaterThan(262_144);

      const claudeUtf8Ctx = claudeAdapter.parse({
        cwd: dir,
        transcript_path: utf8LargePath,
        context_window: { context_window_size: 200_000 },
      });
      const utf8Res1 = await enrichTranscript(claudeUtf8Ctx, {
        needSessionCache: true,
        needSessionCacheVolumes: true,
        cacheDir,
        now: t0 + 25_000,
      });
      // (30k + 50k) / (10k + 30k + 10k + 50k) = 80k / 100k = 0.80
      expect(utf8Res1.promptCache?.hitRatio).toBeCloseTo(0.8, 5);
      expect(utf8Res1.tokens?.cachedRead).toBe(80_000);

      // Mutate middle record IN PLACE with exact same byte length (preserving head 4KB, end 1KB, size, and ino)
      const mutatedContent = fullContent1.replace(
        '"cache_read_input_tokens":30000',
        '"cache_read_input_tokens":10000',
      );
      expect(Buffer.byteLength(mutatedContent, 'utf8')).toBe(
        Buffer.byteLength(fullContent1, 'utf8'),
      );
      const fd = fs.openSync(utf8LargePath, 'r+');
      try {
        fs.writeSync(
          fd,
          Buffer.from(mutatedContent, 'utf8'),
          0,
          Buffer.byteLength(mutatedContent, 'utf8'),
          0,
        );
      } finally {
        fs.closeSync(fd);
      }
      const futureSec = (Date.now() + 5_000) / 1000;
      fs.utimesSync(utf8LargePath, futureSec, futureSec);

      const utf8Res2 = await enrichTranscript(claudeUtf8Ctx, {
        needSessionCache: true,
        needSessionCacheVolumes: true,
        cacheDir,
        now: t0 + 30_000,
      });
      // (10k + 50k) / (10k + 10k + 10k + 50k) = 60k / 80k = 0.75
      expect(utf8Res2.promptCache?.hitRatio).toBeCloseTo(0.75, 5);
      expect(utf8Res2.tokens?.cachedRead).toBe(60_000);

      // 5. Streaming message straddling `tailOffset` recovers exact `lastCacheAnchorMs` and `latestContextTokens`
      const straddlePath = path.join(dir, 'claude-straddle.jsonl');
      const tTailEarlier = t0 + 30_000;
      const tSplitFinal = t0 + 60_000;
      writeJsonl(straddlePath, [
        {
          type: 'assistant',
          timestamp: new Date(t0).toISOString(),
          message: {
            id: 'msg-split',
            role: 'assistant',
            usage: {
              input_tokens: 2_000,
              cache_read_input_tokens: 100_000,
              cache_creation_input_tokens: 0,
              output_tokens: 20,
            },
          },
        },
        ...Array.from({ length: 42 }, (_, idx) => ({
          type: 'attachment',
          timestamp: new Date(t0 + 1_000 + idx * 100).toISOString(),
          blob: 's'.repeat(4096),
        })),
        {
          type: 'assistant',
          timestamp: new Date(tTailEarlier).toISOString(),
          message: {
            id: 'msg-mid-tail',
            role: 'assistant',
            usage: {
              input_tokens: 1_000,
              cache_read_input_tokens: 50_000,
              cache_creation_input_tokens: 0,
              output_tokens: 100,
            },
          },
        },
        // Final streaming chunk of `msg-split` with zeroed cache counts lands inside tail
        {
          type: 'assistant',
          timestamp: new Date(tSplitFinal).toISOString(),
          message: {
            id: 'msg-split',
            role: 'assistant',
            usage: {
              input_tokens: 10,
              cache_read_input_tokens: 0,
              cache_creation_input_tokens: 0,
              output_tokens: 400,
            },
          },
        },
      ]);
      const straddleRes = await enrichTranscript(
        claudeAdapter.parse({
          cwd: dir,
          transcript_path: straddlePath,
          context_window: { context_window_size: 200_000 },
        }),
        {
          needSessionCache: true,
          needCacheAnchor: true,
          cacheDir,
          now: tSplitFinal + 60_000,
        },
      );
      expect(straddleRes.contextWindow?.usedTokens).toBe(102_000);
      expect(straddleRes.promptCache?.expiresAt).toBe(tSplitFinal + 300_000);

      // 6. Existing additive session-scoped tokens with `total: undefined` keeps cachedRead in derived total
      const smallPath = path.join(dir, 'small-session-total.jsonl');
      writeJsonl(smallPath, [
        {
          type: 'user',
          timestamp: new Date(t0).toISOString(),
          message: { role: 'user', content: 'hi' },
        },
        {
          type: 'assistant',
          timestamp: new Date(t0 + 1_000).toISOString(),
          message: {
            id: 'st-1',
            role: 'assistant',
            usage: { input_tokens: 20_000, output_tokens: 1_000, cache_read_input_tokens: 80_000 },
          },
        },
      ]);
      const sessionTokensNoTotal = {
        input: 20_000,
        output: 1_000,
        cachedRead: 80_000,
      };
      setTokenCacheSemantics(sessionTokensNoTotal, {
        cacheScope: 'session',
        inputIncludesCache: false,
      });
      const baseNoTotal = {
        ...claudeAdapter.parse({ cwd: dir, transcript_path: smallPath }),
        tokens: sessionTokensNoTotal,
      };
      const enrichedNoTotal = await enrichTranscript(baseNoTotal, { needTurns: true });
      expect(enrichedNoTotal.tokens?.total).toBe(101_000);

      // 7. Large Grok transcript with complete native tokens/hitRatio does NOT run unnecessary full-file scan
      //    when only tail-served metrics (e.g. speed) + session cache are requested
      const grokSkipCacheDir = createTempDir('xsl-grok-skip-scan-cache-');
      const grokCompleteLarge = grokAdapter.parse({
        trigger: 'state',
        cwd: dir,
        transcript_path: utf8LargePath,
        cost: { total_duration_ms: 10_000 },
        context_window: {
          context_window_size: 256_000,
          context_tokens: 50_000,
          session_input_tokens: 100_000,
          session_output_tokens: 5_000,
          session_usage: {
            input_tokens: 20_000,
            cache_read_input_tokens: 80_000,
            cache_creation_input_tokens: 0,
            output_tokens: 5_000,
          },
        },
      });
      await enrichTranscript(grokCompleteLarge, {
        needSpeed: true,
        needSessionCache: true,
        cacheDir: grokSkipCacheDir,
        now: t0 + 30_000,
      });
      expect(
        fs.readdirSync(grokSkipCacheDir).some((f) => f.startsWith('transcript-session-cache-')),
      ).toBe(false);
    });

    it('preserves usableThreshold, ignores summary/glitch context pollution, clears post-compaction context, and recovers AGY Turn-0 context', async () => {
      const dir = createTempDir('xsl-tr-ctx-audit-');
      const t0 = 1_796_600_000_000;

      // 1. Grok custom auto_compact_threshold_percent (85) is preserved when transcript fills usedTokens
      const grokPath = path.join(dir, 'grok-thr85.jsonl');
      writeJsonl(grokPath, [
        {
          type: 'assistant',
          timestamp: new Date(t0 + 1_000).toISOString(),
          message: {
            id: 'g-1',
            role: 'assistant',
            usage: { input_tokens: 22_400, cache_read_input_tokens: 80_000, output_tokens: 500 },
          },
        },
      ]);
      const grokParsed = grokAdapter.parse({
        trigger: 'state',
        cwd: dir,
        transcript_path: grokPath,
        context_window: {
          context_window_size: 256_000,
          auto_compact_threshold_percent: 85,
        },
      });
      const grokEnriched = await enrichTranscript(grokParsed, { now: t0 + 2_000 });
      expect(grokEnriched.contextWindow?.usedTokens).toBe(102_400);
      expect(grokEnriched.contextWindow?.usedPercent).toBe(40);
      expect(grokEnriched.contextWindow?.remainingPercent).toBe(60);
      // 40 / 85 * 100 = 47.1 (NOT 50 from hardcoded / 80)
      expect(grokEnriched.contextWindow?.usablePercent).toBe(47.1);

      // 2. Terminal summary record (`type: 'result'` / `'end'`) does NOT pollute contextWindow.usedTokens
      const summaryOnlyPath = path.join(dir, 'summary-only.jsonl');
      writeJsonl(summaryOnlyPath, [
        {
          type: 'user',
          timestamp: new Date(t0).toISOString(),
          message: { role: 'user', content: 'run task' },
        },
        {
          type: 'result',
          timestamp: new Date(t0 + 5_000).toISOString(),
          usage: { input_tokens: 500_000, output_tokens: 12_000 },
        },
      ]);
      const claudeSummary = claudeAdapter.parse({
        cwd: dir,
        transcript_path: summaryOnlyPath,
        context_window: { context_window_size: 200_000 },
      });
      const enrichedSummary = await enrichTranscript(claudeSummary, { now: t0 + 6_000 });
      expect(enrichedSummary.tokens?.input).toBe(500_000);
      expect(enrichedSummary.contextWindow?.usedTokens).toBeUndefined();

      // 3. Tiny <1% side-call glitch at end of transcript does NOT overwrite latestContextTokens
      //    (both small tail scan AND >128KB full-session scan)
      const glitchPath = path.join(dir, 'glitch-tail.jsonl');
      writeJsonl(glitchPath, [
        {
          type: 'assistant',
          timestamp: new Date(t0 + 1_000).toISOString(),
          message: {
            id: 'main-1',
            role: 'assistant',
            usage: { input_tokens: 10_000, cache_read_input_tokens: 140_000, output_tokens: 400 },
          },
        },
        {
          type: 'assistant',
          timestamp: new Date(t0 + 2_000).toISOString(),
          message: {
            id: 'tiny-sidecall',
            role: 'assistant',
            usage: { input_tokens: 400, output_tokens: 20 },
          },
        },
      ]);
      const glitchStatus = claudeAdapter.parse({
        cwd: dir,
        transcript_path: glitchPath,
        context_window: { context_window_size: 200_000 },
      });
      const enrichedGlitch = await enrichTranscript(glitchStatus, { now: t0 + 3_000 });
      expect(enrichedGlitch.contextWindow?.usedTokens).toBe(150_000);
      expect(enrichedGlitch.contextWindow?.usedPercent).toBe(75);

      const largeGlitchPath = path.join(dir, 'glitch-large.jsonl');
      const pad = 'x'.repeat(2_000);
      const largeGlitchRows: unknown[] = [
        {
          type: 'assistant',
          timestamp: new Date(t0 + 1_000).toISOString(),
          message: {
            id: 'lg-main-1',
            role: 'assistant',
            usage: { input_tokens: 20_000, cache_read_input_tokens: 130_000, output_tokens: 300 },
          },
        },
      ];
      for (let i = 0; i < 80; i++) {
        largeGlitchRows.push({
          type: 'user',
          timestamp: new Date(t0 + 2_000 + i * 10).toISOString(),
          message: { role: 'user', content: pad },
        });
      }
      largeGlitchRows.push({
        type: 'assistant',
        timestamp: new Date(t0 + 5_000).toISOString(),
        message: {
          id: 'lg-tiny',
          role: 'assistant',
          usage: { input_tokens: 500, output_tokens: 10 },
        },
      });
      writeJsonl(largeGlitchPath, largeGlitchRows);
      const largeGlitchCache = createTempDir('xsl-lg-glitch-cache-');
      const enrichedLargeGlitch = await enrichTranscript(
        claudeAdapter.parse({
          cwd: dir,
          transcript_path: largeGlitchPath,
          context_window: { context_window_size: 200_000 },
        }),
        { needSessionCache: true, cacheDir: largeGlitchCache, now: t0 + 6_000 },
      );
      expect(enrichedLargeGlitch.contextWindow?.usedTokens).toBe(150_000);

      // 4. Explicit compact_boundary WITHOUT postTokens clears stale pre-compaction context
      //    (both in small tail and >128KB transcripts so fullTotals does not resurrect pre-compaction)
      const compactNoPostPath = path.join(dir, 'compact-no-post.jsonl');
      writeJsonl(compactNoPostPath, [
        {
          type: 'assistant',
          timestamp: new Date(t0 + 1_000).toISOString(),
          message: {
            id: 'pre-cmp-1',
            role: 'assistant',
            usage: { input_tokens: 160_000, output_tokens: 500 },
          },
        },
        ...Array.from({ length: 75 }, (_, i) => ({
          type: 'user',
          timestamp: new Date(t0 + 2_000 + i * 10).toISOString(),
          message: { role: 'user', content: pad },
        })),
        {
          type: 'system',
          subtype: 'compact_boundary',
          timestamp: new Date(t0 + 5_000).toISOString(),
          compactMetadata: { trigger: 'auto', preTokens: 160_000 },
        },
      ]);
      const compactCache = createTempDir('xsl-compact-clear-cache-');
      const enrichedCompact = await enrichTranscript(
        claudeAdapter.parse({
          cwd: dir,
          transcript_path: compactNoPostPath,
          context_window: { context_window_size: 200_000 },
        }),
        { needSessionCache: true, cacheDir: compactCache, now: t0 + 6_000 },
      );
      expect(enrichedCompact.contextWindow?.usedTokens).toBeUndefined();

      // 5. Resumed AGY Turn-0 (0% used, 0% remaining OR 0% used, 100% remaining with no usedTokens)
      //    recovers context tokens from transcript and recomputes non-zero percentages
      const agyResumedPath = path.join(dir, 'agy-resumed.jsonl');
      writeJsonl(agyResumedPath, [
        {
          type: 'PLANNER_RESPONSE',
          step_index: 5,
          created_at: new Date(t0 + 1_000).toISOString(),
          usage: { input_tokens: 10_000, cache_read_tokens: 190_000, output_tokens: 500 },
        },
      ]);
      const agyTurn0 = parseAgyPayload({
        product: 'Antigravity',
        cwd: dir,
        transcript_path: agyResumedPath,
        model: { id: 'claude-opus-5-5', display_name: 'Claude Opus 5.5 (1M) (Max)' },
        context_window: {
          context_window_size: 0,
          used_percentage: 0,
          remaining_percentage: 0,
          current_usage: null,
        },
      });
      const agyEnriched = await enrichTranscript(agyTurn0, { now: t0 + 2_000 });
      expect(agyEnriched.contextWindow?.usedTokens).toBe(200_000);
      expect(agyEnriched.contextWindow?.maxTokens).toBe(1_000_000);
      expect(agyEnriched.contextWindow?.usedPercent).toBe(20);
      expect(agyEnriched.contextWindow?.remainingPercent).toBe(80);
      expect(agyEnriched.contextWindow?.usablePercent).toBe(25);

      // 6. Resumed AGY Turn-0 with Go 0/0 floats AND all-zero current_usage also recovers from transcript
      const agyTurn0ZeroUsage = parseAgyPayload({
        product: 'Antigravity',
        cwd: dir,
        transcript_path: agyResumedPath,
        model: { id: 'claude-opus-5-5', display_name: 'Claude Opus 5.5 (1M) (Max)' },
        context_window: {
          context_window_size: 1_000_000,
          used_percentage: 0,
          remaining_percentage: 0,
          current_usage: {
            input_tokens: 0,
            output_tokens: 0,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
          },
        },
      });
      const agyZeroUsageEnriched = await enrichTranscript(agyTurn0ZeroUsage, { now: t0 + 2_500 });
      expect(agyZeroUsageEnriched.contextWindow?.usedTokens).toBe(200_000);
      expect(agyZeroUsageEnriched.contextWindow?.usedPercent).toBe(20);

      // 7. Large (>128KB) transcript ending in <1% glitch recovers baseline even when tokens &
      //    promptCache are already populated (e.g. Grok payload omitting context_tokens)
      const grokGlitchCache = createTempDir('xsl-grok-glitch-cache-');
      const grokWithSessionUsage = grokAdapter.parse({
        trigger: 'state',
        cwd: dir,
        transcript_path: largeGlitchPath,
        context_window: {
          context_window_size: 200_000,
          session_input_tokens: 150_500,
          session_output_tokens: 310,
          session_usage: {
            input_tokens: 20_500,
            output_tokens: 310,
            cache_read_input_tokens: 130_000,
          },
          auto_compact_threshold_percent: 85,
        },
      });
      const grokGlitchEnriched = await enrichTranscript(grokWithSessionUsage, {
        cacheDir: grokGlitchCache,
        now: t0 + 7_000,
      });
      expect(grokGlitchEnriched.contextWindow?.usedTokens).toBe(150_000);
      expect(grokGlitchEnriched.contextWindow?.usedPercent).toBe(75);
      expect(grokGlitchEnriched.contextWindow?.usablePercent).toBe(88.2);

      // 8. Incremental >128KB cache v3 resumption clears latestContextTokens across appends when
      //    compact_boundary (without postTokens) is pushed BEFORE the 128KB tail
      const incrPath = path.join(dir, 'incr-compact-before-tail.jsonl');
      const incrCache = createTempDir('xsl-incr-compact-cache-');
      const step1Rows: unknown[] = [
        {
          type: 'assistant',
          timestamp: new Date(t0 + 1_000).toISOString(),
          message: {
            id: 'incr-1',
            role: 'assistant',
            usage: { input_tokens: 150_000, output_tokens: 300 },
          },
        },
        ...Array.from({ length: 75 }, (_, i) => ({
          type: 'user',
          timestamp: new Date(t0 + 2_000 + i * 10).toISOString(),
          message: { role: 'user', content: pad },
        })),
      ];
      writeJsonl(incrPath, step1Rows);
      const parseIncrStatus = () =>
        claudeAdapter.parse({
          cwd: dir,
          transcript_path: incrPath,
          context_window: { context_window_size: 200_000 },
        });
      const pass1 = await enrichTranscript(parseIncrStatus(), {
        cacheDir: incrCache,
        now: t0 + 10_000,
      });
      expect(pass1.contextWindow?.usedTokens).toBe(150_000);
      expect(pass1.session.turnCount).toBe(75);

      // Append compact_boundary without postTokens -> cache updates to cleared latestContextTokens
      fs.appendFileSync(
        incrPath,
        `${JSON.stringify({
          type: 'system',
          subtype: 'compact_boundary',
          timestamp: new Date(t0 + 11_000).toISOString(),
          compactMetadata: { trigger: 'auto', preTokens: 150_000 },
        })}\n`,
        'utf8',
      );
      const pass2 = await enrichTranscript(parseIncrStatus(), {
        cacheDir: incrCache,
        now: t0 + 12_000,
      });
      expect(pass2.contextWindow?.usedTokens).toBeUndefined();
      expect(pass2.session.compactionCount).toBe(1);
      expect(pass2.session.compactionDetails).toEqual({
        auto: 1,
        manual: 0,
        unknown: 0,
        reclaimedTokens: 0,
      });

      // Append >128KB of non-usage padding so compact_boundary now sits BEFORE the 128KB tail
      const extraPadding = Array.from(
        { length: 75 },
        (_, i) =>
          `${JSON.stringify({
            type: 'user',
            timestamp: new Date(t0 + 13_000 + i * 10).toISOString(),
            message: { role: 'user', content: pad },
          })}\n`,
      ).join('');
      fs.appendFileSync(incrPath, extraPadding, 'utf8');
      const pass3 = await enrichTranscript(parseIncrStatus(), {
        cacheDir: incrCache,
        now: t0 + 15_000,
      });
      expect(pass3.contextWindow?.usedTokens).toBeUndefined();
      expect(pass3.session.compactionCount).toBe(1);
      expect(pass3.session.compactionDetails).toEqual({
        auto: 1,
        manual: 0,
        unknown: 0,
        reclaimedTokens: 0,
      });
      expect(pass3.session.turnCount).toBe(150);
    });

    it('replaces eager synthetic usedTokens with exact transcript counts, clears usedTokensSynthetic, and keeps usedPercent consistent', async () => {
      const dir = createTempDir('xsl-tr-synthetic-ctx-');
      const t0 = 1_796_700_000_000;
      const transcriptPath = path.join(dir, 'synthetic-recovery.jsonl');
      writeJsonl(transcriptPath, [
        {
          type: 'user',
          timestamp: new Date(t0).toISOString(),
          message: { role: 'user', content: 'analyze repository' },
        },
        {
          type: 'assistant',
          timestamp: new Date(t0 + 4_000).toISOString(),
          message: {
            id: 'msg-synth-1',
            role: 'assistant',
            usage: { input_tokens: 12_345, cache_read_input_tokens: 68_889, output_tokens: 500 },
          },
        },
      ]);

      // 1. Grok payload with complete duration/tokens/cache and percentage-only context (synthetic usedTokens)
      //    still triggers transcript recovery and replaces synthetic 80_000 with exact 81_234
      const grokPctOnly = grokAdapter.parse({
        trigger: 'state',
        cwd: dir,
        transcript_path: transcriptPath,
        cost: { total_duration_ms: 4_000 },
        context_window: {
          context_window_size: 200_000,
          used_percentage: 40,
          remaining_percentage: 60,
          auto_compact_threshold_percent: 85,
          session_input_tokens: 81_234,
          session_output_tokens: 500,
          session_usage: {
            input_tokens: 12_345,
            cache_read_input_tokens: 68_889,
            output_tokens: 500,
          },
        },
      });
      expect(grokPctOnly.contextWindow?.usedTokens).toBe(80_000);
      expect(getContextWindowMeta(grokPctOnly.contextWindow)?.usedTokensSynthetic).toBe(true);

      const grokRecovered = await enrichTranscript(grokPctOnly, { now: t0 + 5_000 });
      expect(grokRecovered.contextWindow?.usedTokens).toBe(81_234);
      expect(grokRecovered.contextWindow?.usedPercent).toBe(40);
      expect(grokRecovered.contextWindow?.remainingPercent).toBe(60);
      expect(grokRecovered.contextWindow?.usablePercent).toBe(47.1);
      expect(
        getContextWindowMeta(grokRecovered.contextWindow)?.usedTokensSynthetic,
      ).toBeUndefined();
      expect(getContextWindowMeta(grokRecovered.contextWindow)?.usableThreshold).toBe(85);

      // 2. Claude 2.1+ auto-compact scaled payload (used_percentage: 40 on 1M window, current_usage: null)
      //    recovers exact 81_234 from transcript instead of keeping synthetic 400_000 while keeping host 40%/60%
      const claudePctOnly = claudeAdapter.parse({
        cwd: dir,
        transcript_path: transcriptPath,
        version: '2.1.337',
        cost: { total_duration_ms: 4_000 },
        context_window: {
          context_window_size: 1_000_000,
          used_percentage: 40,
          remaining_percentage: 60,
          total_input_tokens: 12_345,
          total_output_tokens: 500,
          current_usage: null,
        },
      });
      expect(claudePctOnly.contextWindow?.usedTokens).toBe(400_000);
      expect(getContextWindowMeta(claudePctOnly.contextWindow)?.usedTokensSynthetic).toBe(true);

      const claudeRecovered = await enrichTranscript(claudePctOnly, { now: t0 + 5_000 });
      expect(claudeRecovered.contextWindow?.usedTokens).toBe(81_234);
      expect(claudeRecovered.contextWindow?.usedPercent).toBe(40);
      expect(claudeRecovered.contextWindow?.remainingPercent).toBe(60);
      expect(
        getContextWindowMeta(claudeRecovered.contextWindow)?.usedTokensSynthetic,
      ).toBeUndefined();

      // 3. Stale 0% / 100% left payload with synthetic usedTokens === 0 recovers exact tokens AND recomputes %
      const agyStaleZero = parseAgyPayload({
        product: 'Antigravity',
        cwd: dir,
        transcript_path: transcriptPath,
        context_window: {
          context_window_size: 200_000,
          used_percentage: 0,
          remaining_percentage: 100,
          current_usage: null,
        },
      });
      expect(agyStaleZero.contextWindow?.usedTokens).toBe(0);
      expect(getContextWindowMeta(agyStaleZero.contextWindow)?.usedTokensSynthetic).toBe(true);

      const agyRecovered = await enrichTranscript(agyStaleZero, { now: t0 + 5_000 });
      expect(agyRecovered.contextWindow?.usedTokens).toBe(81_234);
      expect(agyRecovered.contextWindow?.usedPercent).toBe(40.6);
      expect(agyRecovered.contextWindow?.remainingPercent).toBe(59.4);
      expect(getContextWindowMeta(agyRecovered.contextWindow)?.usedTokensSynthetic).toBeUndefined();
    });

    it('folds same-message streaming chunk deltaOut into pendingZeroDtStep resolution instead of dropping on next user prompt', async () => {
      const dir = createTempDir('xsl-tr-stream-pending-');
      const t0 = Date.parse('2026-12-05T08:00:00.000Z');
      const transcriptPath = path.join(dir, 'stream-pending.jsonl');

      writeJsonl(transcriptPath, [
        // User prompt at t0 sets prevEventMs = t0
        {
          type: 'user',
          timestamp: new Date(t0).toISOString(),
          message: { role: 'user', content: 'write a detailed response' },
        },
        // Streaming chunk 1 arrives at exact same ms (ts === prevEventMs) -> enters pendingZeroDtStep (10 out)
        {
          type: 'assistant',
          timestamp: new Date(t0).toISOString(),
          message: {
            id: 'msg-stream-same',
            role: 'assistant',
            usage: { input_tokens: 1_000, output_tokens: 10 },
          },
        },
        // Streaming chunk 2 for SAME message.id arrives 5s later with 500 total output (deltaOut = 490)
        {
          type: 'assistant',
          timestamp: new Date(t0 + 5_000).toISOString(),
          message: {
            id: 'msg-stream-same',
            role: 'assistant',
            usage: { input_tokens: 1_000, output_tokens: 500 },
          },
        },
        // Next real user prompt arrives 30s later (would drop any deferred pendingZeroDtStep!)
        {
          type: 'user',
          timestamp: new Date(t0 + 35_000).toISOString(),
          message: { role: 'user', content: 'thanks, next question' },
        },
      ]);

      const ctx = claudeAdapter.parse({
        cwd: dir,
        transcript_path: transcriptPath,
        context_window: { context_window_size: 200_000 },
      });

      const enriched = await enrichTranscript(ctx, { needSpeed: true, now: t0 + 36_000 });
      expect(enriched.session.apiDurationMs).toBe(5_000);
      // Full 500 output tokens across 5s = 100 tok/s (NOT 10 / 5 = 2 tok/s!)
      expect(enriched.speed?.outputTokPerSec).toBe(100);
      expect(enriched.speed?.inputTokPerSec).toBe(200);
      expect(enriched.speed?.totalTokPerSec).toBe(300);

      // Rolling speed window also sees the full 500 output tokens in the resolved sample
      const windowed = await enrichTranscript(ctx, {
        needSpeed: true,
        speedWindowSeconds: 60,
        now: t0 + 36_000,
      });
      expect(windowed.speed?.outputTokPerSec).toBe(100);
      expect(windowed.speed?.totalTokPerSec).toBe(300);
    });

    it('respects needSpeed: false in full-session speed fallback when transcript is read for other fields', async () => {
      const dir = createTempDir('xsl-tr-no-speed-');
      const t0 = Date.parse('2026-12-05T09:00:00.000Z');
      const transcriptPath = path.join(dir, 'no-speed.jsonl');

      writeJsonl(transcriptPath, [
        {
          type: 'user',
          timestamp: new Date(t0).toISOString(),
          message: { role: 'user', content: 'hello' },
        },
        {
          type: 'assistant',
          timestamp: new Date(t0 + 4_000).toISOString(),
          message: {
            id: 'msg-ns-1',
            role: 'assistant',
            usage: { input_tokens: 2_000, output_tokens: 400 },
          },
        },
      ]);

      const ctx = claudeAdapter.parse({
        cwd: dir,
        transcript_path: transcriptPath,
        context_window: { context_window_size: 200_000 },
      });
      expect(ctx.speed).toBeUndefined();

      const noSpeed = await enrichTranscript(ctx, {
        needTurns: true,
        needSpeed: false,
        now: t0 + 5_000,
      });
      expect(noSpeed.session.turnCount).toBe(1);
      expect(noSpeed.contextWindow?.usedTokens).toBe(2_000);
      expect(noSpeed.speed).toBeUndefined();

      // Default (needSpeed omitted) still computes transcript speed
      const withDefaultSpeed = await enrichTranscript(ctx, {
        needTurns: true,
        now: t0 + 5_000,
      });
      expect(withDefaultSpeed.speed?.outputTokPerSec).toBe(100);
      expect(withDefaultSpeed.speed?.source).toBe('transcript');
    });
  });
});

describe('Claude context-scoped totals token speed', () => {
  const t0 = Date.parse('2026-12-06T10:00:00.000Z');
  const TURNS = 10;
  const OUT_PER_TURN = 400;

  // Each turn: user prompt at t, assistant (thinking + tool_use blocks sharing one message.id and
  // final usage, as Claude Code 2.1.x writes them) completing 2s later.
  function writeClaudeSession(transcriptPath: string, padding = ''): void {
    const records: unknown[] = [];
    for (let i = 0; i < TURNS; i += 1) {
      const ts = t0 + i * 60_000;
      records.push({
        type: 'user',
        timestamp: new Date(ts).toISOString(),
        message: { role: 'user', content: `prompt ${i} ${padding}` },
      });
      const usage = {
        input_tokens: 5,
        cache_read_input_tokens: 50_000,
        cache_creation_input_tokens: 500,
        output_tokens: OUT_PER_TURN,
      };
      for (const [offset, block] of [
        [1_500, 'thinking'],
        [2_000, 'tool_use'],
      ] as const) {
        records.push({
          type: 'assistant',
          timestamp: new Date(ts + offset).toISOString(),
          message: { id: `msg-${i}`, role: 'assistant', content: [{ type: block }], usage },
        });
      }
    }
    writeJsonl(transcriptPath, records);
  }

  // Real Claude Code 2.1.337 payload shape: `total_output_tokens` echoes the last call's
  // `current_usage.output_tokens` while `total_api_duration_ms` is cumulative.
  function parseContextScoped(transcriptPath: string) {
    return claudeAdapter.parse({
      cwd: path.dirname(transcriptPath),
      transcript_path: transcriptPath,
      cost: { total_duration_ms: 3_600_000, total_api_duration_ms: 40_000 },
      context_window: {
        context_window_size: 1_000_000,
        total_input_tokens: 50_505,
        total_output_tokens: OUT_PER_TURN,
        current_usage: {
          input_tokens: 5,
          output_tokens: OUT_PER_TURN,
          cache_creation_input_tokens: 500,
          cache_read_input_tokens: 50_000,
        },
      },
    });
  }

  it('skips native speed for context-scoped totals but keeps cumulative apiDurationMs', () => {
    const ctx = parseContextScoped('/tmp/xsl-unused.jsonl');
    expect(ctx.speed).toBeUndefined();
    expect(ctx.session.apiDurationMs).toBe(40_000);
  });

  it('divides full-session transcript output by cumulative API duration', async () => {
    const dir = createTempDir('xsl-claude-ctx-speed-');
    const transcriptPath = path.join(dir, 'session.jsonl');
    writeClaudeSession(transcriptPath);

    const enriched = await enrichTranscript(parseContextScoped(transcriptPath), {
      needSpeed: true,
      now: t0 + TURNS * 60_000,
    });
    // 10 turns x 400 out (deduped per message.id) / 40s API time = 100 tok/s, not 400 / 40s = 10
    expect(enriched.speed).toEqual({
      outputTokPerSec: 100,
      inputTokPerSec: 12626.25,
      totalTokPerSec: 12726.25,
      source: 'api-duration',
    });
  });

  it('uses the incremental full-session scan for large transcripts', async () => {
    const dir = createTempDir('xsl-claude-ctx-speed-scan-');
    const cacheDir = createTempDir('xsl-claude-ctx-speed-cache-');
    const transcriptPath = path.join(dir, 'session.jsonl');
    writeClaudeSession(transcriptPath, 'x'.repeat(2_000));
    expect(fs.statSync(transcriptPath).size).toBeGreaterThan(4_096 * 4);

    const enriched = await enrichTranscript(parseContextScoped(transcriptPath), {
      needSpeed: true,
      maxTailBytes: 4_096,
      maxSessionScanBytes: 1024 * 1024,
      cacheDir,
      now: t0 + TURNS * 60_000,
    });
    expect(enriched.speed?.outputTokPerSec).toBe(100);
    expect(enriched.speed?.source).toBe('api-duration');
  });

  it('never divides tail-only token sums by session API time when the full scan is unavailable', async () => {
    const dir = createTempDir('xsl-claude-ctx-speed-tail-');
    const transcriptPath = path.join(dir, 'session.jsonl');
    writeClaudeSession(transcriptPath, 'x'.repeat(2_000));

    // `maxTailBytes` caps `maxSessionScanBytes` too, so only the tail is read.
    const enriched = await enrichTranscript(parseContextScoped(transcriptPath), {
      needSpeed: true,
      maxTailBytes: 4_096,
      now: t0 + TURNS * 60_000,
    });
    // Falls back to measured active windows (<= 2s per 400-token turn => >= 200 tok/s) instead of
    // collapsing toward `tail tokens / 40s` (~20 tok/s).
    expect(enriched.speed?.source).toBe('transcript');
    expect(enriched.speed?.outputTokPerSec).toBeGreaterThanOrEqual(200);
  });

  it('keeps native api-duration speed for cumulative totals (older Claude Code payloads)', () => {
    const ctx = claudeAdapter.parse({
      cwd: '/tmp',
      cost: { total_api_duration_ms: 40_000 },
      context_window: {
        total_input_tokens: 2_000,
        total_output_tokens: 4_000,
        current_usage: { input_tokens: 5, output_tokens: OUT_PER_TURN },
      },
    });
    expect(ctx.speed).toEqual({
      outputTokPerSec: 100,
      inputTokPerSec: 50,
      totalTokPerSec: 150,
      source: 'api-duration',
    });
  });

  it('tags context-scoped totals whose input already includes the last call cache', () => {
    const ctx = parseContextScoped('/tmp/xsl-unused.jsonl');
    expect(ctx.tokens).toMatchObject({ input: 50_505, output: OUT_PER_TURN, total: 50_905 });
    expect(getTokenCacheSemantics(ctx.tokens)).toMatchObject({
      totalsScope: 'context',
      inputIncludesCache: true,
      cacheScope: 'turn',
    });
  });

  it('replaces context-scoped totals with full-session transcript sums for token widgets', async () => {
    const dir = createTempDir('xsl-claude-ctx-tokens-');
    const transcriptPath = path.join(dir, 'session.jsonl');
    writeClaudeSession(transcriptPath);

    const enriched = await enrichTranscript(parseContextScoped(transcriptPath), {
      needSessionTokens: true,
      now: t0 + TURNS * 60_000,
    });
    // input = 10 x (5 non-cached + 50k cache read + 500 cache write), cache-inclusive;
    // output = 10 x 400 (deduped per message.id); total = input + output
    expect(enriched.tokens).toMatchObject({
      input: 505_050,
      output: 4_000,
      total: 509_050,
      // Turn-scoped fields (cache-rate / cache-io turn scope) are untouched.
      turnInput: 5,
      turnOutput: OUT_PER_TURN,
      turnCachedRead: 50_000,
      turnCachedWrite: 500,
    });
    expect(getTokenCacheSemantics(enriched.tokens)).toMatchObject({
      totalsScope: 'session',
      inputIncludesCache: true,
    });
    expect(enriched.tokens!.input! + enriched.tokens!.output!).toBe(enriched.tokens!.total);
  });

  it('uses the incremental full-session scan for large transcripts when replacing totals', async () => {
    const dir = createTempDir('xsl-claude-ctx-tokens-scan-');
    const cacheDir = createTempDir('xsl-claude-ctx-tokens-cache-');
    const transcriptPath = path.join(dir, 'session.jsonl');
    writeClaudeSession(transcriptPath, 'x'.repeat(2_000));

    const enriched = await enrichTranscript(parseContextScoped(transcriptPath), {
      needSessionTokens: true,
      maxTailBytes: 4_096,
      maxSessionScanBytes: 1024 * 1024,
      cacheDir,
      now: t0 + TURNS * 60_000,
    });
    expect(enriched.tokens).toMatchObject({ input: 505_050, output: 4_000, total: 509_050 });
  });

  // Claude Code 2.x subagent transcript: sidechain records, one assistant message split across
  // two lines sharing `message.id` (deduped), plus a cached follow-up call.
  function writeSubagent(transcriptPath: string, agentId: string, calls: number): string {
    const subagentsDir = path.join(
      path.dirname(transcriptPath),
      path.basename(transcriptPath, '.jsonl'),
      'subagents',
    );
    fs.mkdirSync(subagentsDir, { recursive: true });
    const records: unknown[] = [
      { type: 'user', isSidechain: true, agentId, message: { role: 'user', content: 'task' } },
    ];
    for (let i = 0; i < calls; i += 1) {
      const usage = {
        input_tokens: 3,
        cache_read_input_tokens: 10_000,
        cache_creation_input_tokens: 2_000,
        output_tokens: 300,
      };
      for (const block of ['thinking', 'text']) {
        records.push({
          type: 'assistant',
          isSidechain: true,
          agentId,
          timestamp: new Date(t0 + i * 1_000).toISOString(),
          message: {
            id: `${agentId}-msg-${i}`,
            role: 'assistant',
            content: [{ type: block }],
            usage,
          },
        });
      }
    }
    const filePath = path.join(subagentsDir, `agent-${agentId}.jsonl`);
    writeJsonl(filePath, records);
    fs.writeFileSync(path.join(subagentsDir, `agent-${agentId}.meta.json`), '{"agentType":"x"}');
    return filePath;
  }

  it('adds subagent transcript usage to session token totals', async () => {
    const dir = createTempDir('xsl-claude-ctx-tokens-subagents-');
    const cacheDir = createTempDir('xsl-claude-ctx-tokens-subagents-cache-');
    const transcriptPath = path.join(dir, 'session.jsonl');
    writeClaudeSession(transcriptPath);
    writeSubagent(transcriptPath, 'a1', 2);
    const agentB = writeSubagent(transcriptPath, 'b2', 1);

    const opts = { needSessionTokens: true, cacheDir, now: t0 + TURNS * 60_000 };
    const enriched = await enrichTranscript(parseContextScoped(transcriptPath), opts);
    // main: 505_050 in / 4_000 out; subagents: 3 calls x (12_003 in, 300 out)
    expect(enriched.tokens).toMatchObject({ input: 541_059, output: 4_900, total: 545_959 });
    // Main-session cache volumes and turn fields stay main-only.
    expect(enriched.tokens).toMatchObject({ turnInput: 5, turnCachedRead: 50_000 });

    // Incremental: a growing subagent transcript is picked up on the next render.
    fs.appendFileSync(
      agentB,
      `${JSON.stringify({
        type: 'assistant',
        isSidechain: true,
        message: {
          id: 'b2-msg-9',
          role: 'assistant',
          usage: { input_tokens: 1, cache_read_input_tokens: 999, output_tokens: 100 },
        },
      })}\n`,
    );
    const again = await enrichTranscript(parseContextScoped(transcriptPath), opts);
    expect(again.tokens).toMatchObject({ input: 542_059, output: 5_000, total: 547_059 });
    expect(again.tokens!.input! + again.tokens!.output!).toBe(again.tokens!.total);
  });

  it('keeps adapter totals when only the transcript tail can be read', async () => {
    const dir = createTempDir('xsl-claude-ctx-tokens-tail-');
    const transcriptPath = path.join(dir, 'session.jsonl');
    writeClaudeSession(transcriptPath, 'x'.repeat(2_000));

    const enriched = await enrichTranscript(parseContextScoped(transcriptPath), {
      needSessionTokens: true,
      maxTailBytes: 4_096,
      now: t0 + TURNS * 60_000,
    });
    expect(enriched.tokens).toMatchObject({ input: 50_505, output: OUT_PER_TURN, total: 50_905 });
    expect(getTokenCacheSemantics(enriched.tokens)?.totalsScope).toBe('context');
  });

  it('never opens the transcript for context-scoped totals when no token widget needs them', async () => {
    const ctx = parseContextScoped('/tmp/xsl-claude-ctx-missing-transcript.jsonl');
    expect(await enrichTranscript(ctx, { now: t0 })).toBe(ctx);
    expect(await enrichTranscript(ctx, { needSessionTokens: false, now: t0 })).toBe(ctx);
  });

  it('keeps cumulative totals (older Claude Code payloads) even when token widgets are active', async () => {
    const dir = createTempDir('xsl-claude-cumulative-tokens-');
    const transcriptPath = path.join(dir, 'session.jsonl');
    writeClaudeSession(transcriptPath);
    const ctx = claudeAdapter.parse({
      cwd: dir,
      transcript_path: transcriptPath,
      cost: { total_duration_ms: 3_600_000 },
      context_window: {
        total_input_tokens: 2_000,
        total_output_tokens: 4_000,
        current_usage: { input_tokens: 5, output_tokens: OUT_PER_TURN },
      },
    });
    expect(getTokenCacheSemantics(ctx.tokens)).toMatchObject({
      totalsScope: 'session',
      inputIncludesCache: false,
    });
    const enriched = await enrichTranscript(ctx, { needSessionTokens: true, now: t0 });
    expect(enriched.tokens).toMatchObject({ input: 2_000, output: 4_000, total: 6_000 });
  });
});

describe('Live AGY session clock, bounded HOT cache turn, and auto-named session titles', () => {
  it('advances derivedDurationMs live with options.now while keeping transcriptSpanMs for speed', async () => {
    const dir = createTempDir('xsl-transcript-live-clock-');
    const transcriptPath = path.join(dir, 'transcript.jsonl');
    const t0 = Date.parse('2026-12-07T08:00:00.000Z');
    writeJsonl(transcriptPath, [
      { type: 'USER_INPUT', created_at: new Date(t0).toISOString(), text: 'hello' },
      {
        type: 'PLANNER_RESPONSE',
        created_at: new Date(t0 + 10_000).toISOString(),
        usage: { input_tokens: 1_000, output_tokens: 500 },
      },
    ]);

    const agyCtx = parseAgyPayload({
      cwd: dir,
      conversation_id: 'agy-live-clock-1',
      transcript_path: transcriptPath,
    });

    // Without explicit now: static transcript span (10s)
    const staticRes = await enrichTranscript(agyCtx);
    expect(staticRes.session.durationMs).toBe(10_000);

    // With explicit now (+75s after first record): duration ticks live to 75s while speed stays based on 10s span
    const liveRes = await enrichTranscript(agyCtx, { needSpeed: true, now: t0 + 75_000 });
    expect(liveRes.session.durationMs).toBe(75_000);
    expect(liveRes.speed?.outputTokPerSec).toBe(50);
  });

  it('tracks AGY Turn-0 session clock in cache and yields once transcript durationMs exists', () => {
    const cacheDir = createTempDir('xsl-agy-clock-cache-');
    const t0 = Date.parse('2026-12-07T08:10:00.000Z');
    const turn0 = parseAgyPayload({
      cwd: '/tmp/repo',
      conversation_id: 'agy-turn0-clock',
    });

    const first = enrichAgySessionClock(turn0, { cacheDir, now: t0 });
    expect(first.session.durationMs).toBe(0);

    const second = enrichAgySessionClock(turn0, { cacheDir, now: t0 + 12_000 });
    expect(second.session.durationMs).toBe(12_000);

    // Once transcript populates durationMs, enrichAgySessionClock yields automatically
    const withTranscriptDuration = {
      ...turn0,
      session: { ...turn0.session, durationMs: 42_000 },
    };
    const yielded = enrichAgySessionClock(withTranscriptDuration, { cacheDir, now: t0 + 60_000 });
    expect(yielded).toBe(withTranscriptDuration);
    expect(yielded.session.durationMs).toBe(42_000);
  });

  it('expires aborted active turns past the HOT window so cache-timer/cache-rate never stick at HOT forever', async () => {
    const dir = createTempDir('xsl-transcript-hot-bound-');
    const transcriptPath = path.join(dir, 'aborted.jsonl');
    const anchorMs = Date.parse('2026-12-07T09:00:00.000Z');

    writeJsonl(transcriptPath, [
      {
        type: 'assistant',
        timestamp: new Date(anchorMs).toISOString(),
        message: {
          id: 'msg-abort-1',
          role: 'assistant',
          usage: { input_tokens: 1_000, cache_read_input_tokens: 9_000, output_tokens: 100 },
        },
      },
      {
        type: 'user',
        timestamp: new Date(anchorMs + 30_000).toISOString(),
        message: { role: 'user', content: 'run long task that disconnects' },
      },
    ]);

    const ctx = claudeAdapter.parse({ cwd: dir, transcript_path: transcriptPath });

    // 15 minutes after user prompt (past 10m HOT cap and 5m TTL): no longer HOT and warm=false
    const expiredAborted = await enrichTranscript(ctx, {
      needCacheAnchor: true,
      now: anchorMs + 16 * 60_000,
    });
    expect(expiredAborted.promptCache?.warm).toBe(false);
    expect(expiredAborted.promptCache?.ttlLabel).toBeUndefined();
  });

  it('extracts Claude transcript titles with custom-title > ai-title > agent-name > summary priority without clobbering native name or polluting apiDurationMs', async () => {
    const dir = createTempDir('xsl-transcript-titles-');
    const t0 = Date.parse('2026-12-07T10:00:00.000Z');

    // 1. Priority + last-wins within each tier + non-timing metadata exclusion
    const transcriptPath = path.join(dir, 'titles.jsonl');
    writeJsonl(transcriptPath, [
      {
        type: 'user',
        timestamp: new Date(t0).toISOString(),
        message: { role: 'user', content: 'Explain token speed' },
      },
      {
        type: 'assistant',
        timestamp: new Date(t0 + 2_000).toISOString(),
        message: {
          id: 'm1',
          role: 'assistant',
          usage: { input_tokens: 100, output_tokens: 200 },
        },
      },
      { type: 'summary', timestamp: new Date(t0 + 3_000).toISOString(), summary: 'Old Summary' },
      {
        type: 'agent-name',
        timestamp: new Date(t0 + 4_000).toISOString(),
        agentName: 'agent-alpha',
      },
      {
        type: 'ai-title',
        timestamp: new Date(t0 + 5_000).toISOString(),
        aiTitle: 'First AI Title',
      },
      {
        type: 'ai-title',
        timestamp: new Date(t0 + 6_000).toISOString(),
        aiTitle: 'Claude Code token 速度计算',
      },
      {
        type: 'assistant',
        timestamp: new Date(t0 + 8_000).toISOString(),
        message: {
          id: 'm2',
          role: 'assistant',
          usage: { input_tokens: 100, output_tokens: 200 },
        },
      },
    ]);

    const baseCtx = claudeAdapter.parse({
      cwd: dir,
      transcript_path: transcriptPath,
      cost: { total_duration_ms: 8_000 },
      context_window: {
        context_window_size: 200_000,
        current_usage: { input_tokens: 200, output_tokens: 400 },
      },
    });
    const aiRes = await enrichTranscript(baseCtx, {
      needSessionName: true,
      needSpeed: true,
      now: t0 + 8_000,
    });
    expect(aiRes.session.name).toBe('Claude Code token 速度计算');
    // m2 measures from m1 (t0 + 2s -> t0 + 8s = 6s), NOT from ai-title (t0 + 6s -> t0 + 8s = 2s)
    expect(aiRes.session.apiDurationMs).toBe(8_000);

    // 2. custom-title beats ai-title
    fs.appendFileSync(
      transcriptPath,
      `${JSON.stringify({ type: 'custom-title', customTitle: 'My Renamed Session' })}\n`,
      'utf8',
    );
    const customRes = await enrichTranscript(baseCtx, {
      needSessionName: true,
      now: t0 + 9_000,
    });
    expect(customRes.session.name).toBe('My Renamed Session');

    // 3. Never clobbers native stdin session_name
    const nativeCtx = claudeAdapter.parse({
      cwd: dir,
      session_name: 'Native Stdin Name',
      transcript_path: transcriptPath,
    });
    const nativeRes = await enrichTranscript(nativeCtx, {
      needSessionName: true,
      now: t0 + 9_000,
    });
    expect(nativeRes.session.name).toBe('Native Stdin Name');

    // 4. agent-name beats summary when neither custom-title nor ai-title is present
    const agentPath = path.join(dir, 'agent-only.jsonl');
    writeJsonl(agentPath, [
      { type: 'summary', summary: 'Summary Fallback' },
      { type: 'agent-name', agentName: 'reviewer-bot' },
    ]);
    const agentRes = await enrichTranscript(
      claudeAdapter.parse({ cwd: dir, transcript_path: agentPath }),
      { needSessionName: true, now: t0 },
    );
    expect(agentRes.session.name).toBe('reviewer-bot');

    // 5. Large transcript (> maxTailBytes) recovers earlier title via full-session scan
    const largePath = path.join(dir, 'large-title.jsonl');
    const cacheDir = createTempDir('xsl-transcript-large-title-cache-');
    writeJsonl(largePath, [
      { type: 'ai-title', aiTitle: 'Early Large Session Title' },
      ...Array.from({ length: 10 }, (_, idx) => ({
        type: 'assistant',
        timestamp: new Date(t0 + idx * 1_000).toISOString(),
        message: {
          id: `pad-${idx}`,
          role: 'assistant',
          content: 'p'.repeat(1_200),
          usage: { input_tokens: 10, output_tokens: 10 },
        },
      })),
    ]);
    const largeRes = await enrichTranscript(
      claudeAdapter.parse({ cwd: dir, transcript_path: largePath }),
      {
        needSessionName: true,
        maxTailBytes: 2_048,
        maxSessionScanBytes: 1024 * 1024,
        cacheDir,
        now: t0 + 20_000,
      },
    );
    expect(largeRes.session.name).toBe('Early Large Session Title');
  });

  it('parses AGY pbtxt titles (ASCII, CJK, escapes, octal UTF-8) and enriches AGY session names safely', () => {
    expect(parsePbtxtTitle('title:"Casual Greeting"\n')).toBe('Casual Greeting');
    expect(parsePbtxtTitle('title:"Agy Cli 会话自动命名功能"')).toBe('Agy Cli 会话自动命名功能');
    expect(parsePbtxtTitle('title:"Fix \\"quotes\\" & \\\\slash\\nLine2"')).toBe(
      'Fix "quotes" & \\slash Line2',
    );
    expect(
      parsePbtxtTitle('title:"Unicode \\u4e2d\\u6587 & Octal \\344\\274\\232\\350\\257\\235"'),
    ).toBe('Unicode 中文 & Octal 会话');
    expect(parsePbtxtTitle('subtitle:"Ignore Me"\ntitle: "Part 1 " "Part 2"')).toBe(
      'Part 1 Part 2',
    );
    expect(parsePbtxtTitle('other:"only"')).toBeUndefined();
    expect(parsePbtxtTitle('title:"   "')).toBeUndefined();

    const homeDir = createTempDir('xsl-agy-annotations-home-');
    const cliAnnotations = path.join(homeDir, '.gemini', 'antigravity-cli', 'annotations');
    const legacyAnnotations = path.join(homeDir, '.gemini', 'antigravity', 'annotations');
    fs.mkdirSync(cliAnnotations, { recursive: true });
    fs.mkdirSync(legacyAnnotations, { recursive: true });

    fs.writeFileSync(
      path.join(cliAnnotations, 'conv-cli-1.pbtxt'),
      'title:"Agy Cli \\344\\274\\232\\350\\257\\235"\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(legacyAnnotations, 'conv-legacy-2.pbtxt'),
      'title:"Legacy Annotation Title"\n',
      'utf8',
    );

    const cliStatus = parseAgyPayload({ cwd: '/tmp/repo', conversation_id: 'conv-cli-1' });
    expect(enrichAgySessionName(cliStatus, { homeDir }).session.name).toBe('Agy Cli 会话');

    // Fallback to ~/.gemini/antigravity/annotations/<id>.pbtxt
    const legacyStatus = parseAgyPayload({ cwd: '/tmp/repo', conversation_id: 'conv-legacy-2' });
    expect(enrichAgySessionName(legacyStatus, { homeDir }).session.name).toBe(
      'Legacy Annotation Title',
    );

    // Never clobbers native conversation_title
    const nativeStatus = parseAgyPayload({
      cwd: '/tmp/repo',
      conversation_id: 'conv-cli-1',
      conversation_title: 'Native AGY Title',
    });
    expect(enrichAgySessionName(nativeStatus, { homeDir }).session.name).toBe('Native AGY Title');

    // Rejects unsafe path-traversal IDs
    const unsafeStatus = parseAgyPayload({ cwd: '/tmp/repo', conversation_id: '../conv-cli-1' });
    expect(enrichAgySessionName(unsafeStatus, { homeDir }).session.name).toBeUndefined();

    // Missing annotation file leaves name undefined
    const missingStatus = parseAgyPayload({ cwd: '/tmp/repo', conversation_id: 'does-not-exist' });
    expect(enrichAgySessionName(missingStatus, { homeDir }).session.name).toBeUndefined();
  });
});

describe('Full-session v5 compaction & turn tracking, AGY CHECKPOINT, Claude advisor iterations, and delta-capped resume', () => {
  const t0 = Date.parse('2026-12-10T10:00:00.000Z');

  it('tracks >128 KiB Claude compact_boundary and turns before tail across cold scan, warm v5 cache, incremental append, rewrite, and v4 invalidation', async () => {
    const dir = createTempDir('xsl-v5-claude-compact-');
    const cacheDir = createTempDir('xsl-v5-claude-cache-');
    const transcriptPath = path.join(dir, 'session.jsonl');
    const bigBlob = 'b'.repeat(4_096);

    const initialRecords: unknown[] = [
      {
        type: 'user',
        isSidechain: false,
        timestamp: new Date(t0).toISOString(),
        message: { role: 'user', content: 'start long session' },
      },
      {
        type: 'assistant',
        isSidechain: false,
        timestamp: new Date(t0 + 2_000).toISOString(),
        message: {
          id: 'cc-v5-1',
          role: 'assistant',
          usage: {
            input_tokens: 1_550,
            cache_read_input_tokens: 350_000,
            cache_creation_input_tokens: 20_000,
            output_tokens: 500,
          },
        },
      },
      // Real Claude Code 2.1.3xx explicit compaction pair (BEFORE 128 KiB tail)
      {
        type: 'system',
        subtype: 'compact_boundary',
        isSidechain: false,
        timestamp: new Date(t0 + 5_000).toISOString(),
        compactMetadata: {
          trigger: 'auto',
          preTokens: 371_550,
          postTokens: 60_714,
          cumulativeDroppedTokens: 310_836,
          durationMs: 59,
          precomputed: true,
        },
      },
      {
        type: 'user',
        isCompactSummary: true,
        isVisibleInTranscriptOnly: true,
        isSidechain: false,
        timestamp: new Date(t0 + 5_100).toISOString(),
        message: { role: 'user', content: 'Compacted summary...' },
      },
      // Sidechain user + sidechain compaction must NOT count toward main session
      {
        type: 'user',
        isSidechain: true,
        timestamp: new Date(t0 + 5_500).toISOString(),
        message: { role: 'user', content: 'subagent prompt' },
      },
      {
        type: 'system',
        subtype: 'compact_boundary',
        isSidechain: true,
        timestamp: new Date(t0 + 5_600).toISOString(),
        compactMetadata: { trigger: 'auto', preTokens: 100_000, postTokens: 20_000 },
      },
      // Post-compaction turn (62k) must NOT double-count as heuristic drop
      {
        type: 'assistant',
        isSidechain: false,
        timestamp: new Date(t0 + 8_000).toISOString(),
        message: {
          id: 'cc-v5-2',
          role: 'assistant',
          usage: {
            input_tokens: 2_000,
            cache_read_input_tokens: 60_000,
            cache_creation_input_tokens: 0,
            output_tokens: 300,
          },
        },
      },
      // >160 KiB of attachment padding pushes compact_boundary and turn 1 well BEFORE the 128 KiB tail
      ...Array.from({ length: 42 }, (_, idx) => ({
        type: 'attachment',
        timestamp: new Date(t0 + 10_000 + idx * 100).toISOString(),
        blob: bigBlob,
      })),
      // Turn 2 inside tail
      {
        type: 'user',
        isSidechain: false,
        timestamp: new Date(t0 + 20_000).toISOString(),
        message: { role: 'user', content: 'follow-up question' },
      },
      {
        type: 'assistant',
        isSidechain: false,
        timestamp: new Date(t0 + 22_000).toISOString(),
        message: {
          id: 'cc-v5-3',
          role: 'assistant',
          usage: {
            input_tokens: 1_000,
            cache_read_input_tokens: 65_000,
            cache_creation_input_tokens: 0,
            output_tokens: 250,
          },
        },
      },
    ];
    writeJsonl(transcriptPath, initialRecords);
    expect(fs.statSync(transcriptPath).size).toBeGreaterThan(160 * 1024);

    // Payload with ALL native duration/tokens/context/prompt_cache present so ONLY needTurns / needCompactions
    // triggers the full-session scan!
    const completeClaudeCtx = () =>
      claudeAdapter.parse({
        cwd: dir,
        transcript_path: transcriptPath,
        cost: { total_duration_ms: 25_000 },
        prompt_cache: { caching_observed: true, hit_ratio: 0.9, warm: true },
        context_window: {
          context_window_size: 1_000_000,
          total_input_tokens: 500_000,
          total_output_tokens: 1_050,
          current_usage: {
            input_tokens: 1_000,
            cache_read_input_tokens: 65_000,
            cache_creation_input_tokens: 0,
            output_tokens: 250,
          },
        },
      });

    // 1. Cold full-session scan triggered purely by needCompactions + needTurns
    const cold = await enrichTranscript(completeClaudeCtx(), {
      needTurns: true,
      needCompactions: true,
      cacheDir,
      now: t0 + 30_000,
    });
    expect(cold.session.turnCount).toBe(2);
    expect(cold.session.compactionCount).toBe(1);
    expect(cold.session.compactionDetails).toEqual({
      auto: 1,
      manual: 0,
      unknown: 0,
      reclaimedTokens: 310_836,
    });

    // Verify v5 cache entry was written with turn/compaction fields
    const cacheFiles = fs
      .readdirSync(cacheDir)
      .filter((f) => f.startsWith('transcript-session-cache-'));
    expect(cacheFiles.length).toBe(1);
    const cacheRaw = JSON.parse(fs.readFileSync(path.join(cacheDir, cacheFiles[0]!), 'utf8')) as {
      value?: { version?: number; turnCount?: number; compactionAuto?: number };
    };
    expect(cacheRaw.value?.version).toBe(5);
    expect(cacheRaw.value?.turnCount).toBe(2);
    expect(cacheRaw.value?.compactionAuto).toBe(1);

    // 2. Warm cache hit on unchanged file returns identical counts
    const warm = await enrichTranscript(completeClaudeCtx(), {
      needTurns: true,
      needCompactions: true,
      cacheDir,
      now: t0 + 35_000,
    });
    expect(warm.session.turnCount).toBe(2);
    expect(warm.session.compactionCount).toBe(1);
    expect(warm.session.compactionDetails).toEqual(cold.session.compactionDetails);

    // 3. Incremental append: manual compact_boundary + new turns + heuristic >40% drop + >128 KiB padding
    const appendedLines = [
      {
        type: 'system',
        subtype: 'compact_boundary',
        timestamp: new Date(t0 + 40_000).toISOString(),
        compactMetadata: { trigger: 'manual', preTokens: 120_000, postTokens: 20_000 },
      },
      {
        type: 'user',
        timestamp: new Date(t0 + 41_000).toISOString(),
        message: { role: 'user', content: 'after manual compact' },
      },
      {
        type: 'assistant',
        timestamp: new Date(t0 + 42_000).toISOString(),
        message: {
          id: 'cc-v5-4',
          role: 'assistant',
          usage: { input_tokens: 10_000, cache_read_input_tokens: 90_000, output_tokens: 200 },
        },
      },
      // Unmarked heuristic >40% drop (100k -> 30k) -> counts as 1 unknown compaction
      {
        type: 'assistant',
        timestamp: new Date(t0 + 43_000).toISOString(),
        message: {
          id: 'cc-v5-5',
          role: 'assistant',
          usage: { input_tokens: 5_000, cache_read_input_tokens: 25_000, output_tokens: 200 },
        },
      },
      ...Array.from({ length: 40 }, (_, idx) => ({
        type: 'attachment',
        timestamp: new Date(t0 + 44_000 + idx * 100).toISOString(),
        blob: bigBlob,
      })),
    ];
    fs.appendFileSync(
      transcriptPath,
      `${appendedLines.map((r) => JSON.stringify(r)).join('\n')}\n`,
      'utf8',
    );

    const afterAppend = await enrichTranscript(completeClaudeCtx(), {
      needTurns: true,
      needCompactions: true,
      cacheDir,
      now: t0 + 50_000,
    });
    expect(afterAppend.session.turnCount).toBe(3);
    expect(afterAppend.session.compactionCount).toBe(3);
    expect(afterAppend.session.compactionDetails).toEqual({
      auto: 1,
      manual: 1,
      unknown: 1,
      reclaimedTokens: 310_836 + 100_000,
    });

    // 4. Stale v4 cache on disk is cleanly invalidated and rescanned to v5
    const cacheFilePath = path.join(cacheDir, cacheFiles[0]!);
    const staleV4 = JSON.parse(fs.readFileSync(cacheFilePath, 'utf8')) as {
      value: Record<string, unknown>;
    };
    staleV4.value.version = 4;
    delete staleV4.value.turnCount;
    delete staleV4.value.compactionAuto;
    fs.writeFileSync(cacheFilePath, JSON.stringify(staleV4), 'utf8');

    const afterV4Invalidation = await enrichTranscript(completeClaudeCtx(), {
      needTurns: true,
      needCompactions: true,
      cacheDir,
      now: t0 + 55_000,
    });
    expect(afterV4Invalidation.session.turnCount).toBe(3);
    expect(afterV4Invalidation.session.compactionCount).toBe(3);

    // 5. File rewrite at same path invalidates v5 cache and resets counts cleanly
    writeJsonl(transcriptPath, [
      {
        type: 'user',
        timestamp: new Date(t0 + 60_000).toISOString(),
        message: { role: 'user', content: 'brand new session' },
      },
      ...Array.from({ length: 42 }, (_, idx) => ({
        type: 'attachment',
        timestamp: new Date(t0 + 61_000 + idx * 100).toISOString(),
        blob: 'r'.repeat(4_096),
      })),
    ]);
    const afterRewrite = await enrichTranscript(completeClaudeCtx(), {
      needTurns: true,
      needCompactions: true,
      cacheDir,
      now: t0 + 70_000,
    });
    expect(afterRewrite.session.turnCount).toBe(1);
    expect(afterRewrite.session.compactionCount).toBe(0);
    expect(afterRewrite.session.compactionDetails).toEqual({
      auto: 0,
      manual: 0,
      unknown: 0,
      reclaimedTokens: 0,
    });
  });

  it('recognizes AGY CHECKPOINT explicit compactions (<128 KiB & >128 KiB) without clobbering context or double-counting', async () => {
    const dir = createTempDir('xsl-agy-checkpoint-');
    const cacheDir = createTempDir('xsl-agy-checkpoint-cache-');

    // 1. Small (<128 KiB) transcript ending right after CHECKPOINT (543k pre-compaction summarizer usage)
    const smallPath = path.join(dir, 'agy-small.jsonl');
    const preAndCheckpoint = [
      { step_index: 1, type: 'USER_INPUT', created_at: new Date(t0).toISOString(), text: 'work' },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: new Date(t0 + 2_000).toISOString(),
        input_tokens: 15_000,
        cache_read_tokens: 485_000,
        output_tokens: 1_000,
      },
      {
        step_index: 3,
        source: 'SYSTEM',
        type: 'CHECKPOINT',
        status: 'DONE',
        created_at: new Date(t0 + 5_000).toISOString(),
        input_tokens: 39_390,
        cache_read_tokens: 504_414,
        output_tokens: 7_834,
        content: 'Compacted checkpoint summary',
        truncated_fields: ['content'],
      },
    ];
    writeJsonl(smallPath, preAndCheckpoint);

    const parseAgy = (transcriptPath: string) =>
      parseAgyPayload({
        product: 'Antigravity',
        cwd: dir,
        transcript_path: transcriptPath,
        context_window: { context_window_size: 1_000_000 },
      });

    const rightAfterCheckpoint = await enrichTranscript(parseAgy(smallPath), {
      needTurns: true,
      needCompactions: true,
      now: t0 + 6_000,
    });
    expect(rightAfterCheckpoint.session.turnCount).toBe(1);
    expect(rightAfterCheckpoint.session.compactionCount).toBe(1);
    expect(rightAfterCheckpoint.session.compactionDetails).toEqual({
      auto: 0,
      manual: 0,
      unknown: 1,
      reclaimedTokens: 0,
    });
    // CRITICAL: CHECKPOINT's own 543,804 pre-compaction tokens must NOT clobber cleared contextWindow
    expect(rightAfterCheckpoint.contextWindow?.usedTokens).toBeUndefined();
    // Cumulative session tokens MUST still include CHECKPOINT's summarizer usage
    expect(rightAfterCheckpoint.tokens?.input).toBe(15_000 + 39_390);
    expect(rightAfterCheckpoint.tokens?.cachedRead).toBe(485_000 + 504_414);
    expect(rightAfterCheckpoint.tokens?.output).toBe(1_000 + 7_834);

    // 2. Small (<128 KiB) after subsequent PLANNER_RESPONSE (~20k): count stays 1 (no double count!)
    writeJsonl(smallPath, [
      ...preAndCheckpoint,
      {
        step_index: 4,
        type: 'PLANNER_RESPONSE',
        created_at: new Date(t0 + 10_000).toISOString(),
        input_tokens: 20_000,
        cache_read_tokens: 0,
        output_tokens: 600,
      },
    ]);
    const afterNextPlanner = await enrichTranscript(parseAgy(smallPath), {
      needTurns: true,
      needCompactions: true,
      now: t0 + 12_000,
    });
    expect(afterNextPlanner.session.compactionCount).toBe(1);
    expect(afterNextPlanner.contextWindow?.usedTokens).toBe(20_000);
    expect(afterNextPlanner.tokens?.input).toBe(15_000 + 39_390 + 20_000);
    expect(afterNextPlanner.tokens?.output).toBe(1_000 + 7_834 + 600);

    // 3. Large (>128 KiB) AGY transcript with CHECKPOINT and USER_INPUT pushed BEFORE the 128 KiB tail
    const largePath = path.join(dir, 'agy-large.jsonl');
    const padPayload = 'g'.repeat(4_096);
    writeJsonl(largePath, [
      ...preAndCheckpoint,
      ...Array.from({ length: 42 }, (_, idx) => ({
        step_index: 10 + idx,
        type: 'GENERIC',
        created_at: new Date(t0 + 15_000 + idx * 100).toISOString(),
        payload: padPayload,
      })),
    ]);
    expect(fs.statSync(largePath).size).toBeGreaterThan(160 * 1024);

    const largeBeforeNextTurn = await enrichTranscript(parseAgy(largePath), {
      needTurns: true,
      needCompactions: true,
      cacheDir,
      now: t0 + 25_000,
    });
    expect(largeBeforeNextTurn.session.turnCount).toBe(1);
    expect(largeBeforeNextTurn.session.compactionCount).toBe(1);
    expect(largeBeforeNextTurn.contextWindow?.usedTokens).toBeUndefined();
    expect(largeBeforeNextTurn.tokens?.output).toBe(1_000 + 7_834);

    // Append post-checkpoint USER_INPUT + PLANNER_RESPONSE (22k) -> incremental resume, count stays 1!
    fs.appendFileSync(
      largePath,
      `${[
        {
          step_index: 60,
          type: 'USER_INPUT',
          created_at: new Date(t0 + 30_000).toISOString(),
          text: 'continue after checkpoint',
        },
        {
          step_index: 61,
          type: 'PLANNER_RESPONSE',
          created_at: new Date(t0 + 32_000).toISOString(),
          input_tokens: 22_000,
          cache_read_tokens: 0,
          output_tokens: 400,
        },
      ]
        .map((r) => JSON.stringify(r))
        .join('\n')}\n`,
      'utf8',
    );
    const largeAfterNextTurn = await enrichTranscript(parseAgy(largePath), {
      needTurns: true,
      needCompactions: true,
      cacheDir,
      now: t0 + 35_000,
    });
    expect(largeAfterNextTurn.session.turnCount).toBe(2);
    expect(largeAfterNextTurn.session.compactionCount).toBe(1);
    expect(largeAfterNextTurn.contextWindow?.usedTokens).toBe(22_000);

    // Append 2nd CHECKPOINT + post-compaction PLANNER_RESPONSE (18k) -> count becomes 2!
    fs.appendFileSync(
      largePath,
      `${[
        {
          step_index: 62,
          source: 'SYSTEM',
          type: 'CHECKPOINT',
          status: 'DONE',
          created_at: new Date(t0 + 40_000).toISOString(),
          input_tokens: 30_000,
          cache_read_tokens: 490_000,
          output_tokens: 5_000,
          content: 'Second checkpoint summary',
        },
        {
          step_index: 63,
          type: 'PLANNER_RESPONSE',
          created_at: new Date(t0 + 45_000).toISOString(),
          input_tokens: 18_000,
          cache_read_tokens: 0,
          output_tokens: 300,
        },
      ]
        .map((r) => JSON.stringify(r))
        .join('\n')}\n`,
      'utf8',
    );
    const largeAfterSecondCheckpoint = await enrichTranscript(parseAgy(largePath), {
      needTurns: true,
      needCompactions: true,
      cacheDir,
      now: t0 + 50_000,
    });
    expect(largeAfterSecondCheckpoint.session.turnCount).toBe(2);
    expect(largeAfterSecondCheckpoint.session.compactionCount).toBe(2);
    expect(largeAfterSecondCheckpoint.contextWindow?.usedTokens).toBe(18_000);
  });

  it('derives stepContext from last message iteration on Claude advisorModel usage.iterations without false-positive compactions while preserving cumulative totals', async () => {
    const dir = createTempDir('xsl-claude-advisor-iter-');
    const cacheDir = createTempDir('xsl-claude-advisor-cache-');

    const turn1 = {
      type: 'assistant',
      timestamp: new Date(t0 + 1_000).toISOString(),
      message: {
        id: 'adv-turn-1',
        role: 'assistant',
        usage: {
          input_tokens: 100,
          cache_read_input_tokens: 138_000,
          cache_creation_input_tokens: 1_900,
          output_tokens: 300,
        },
      },
    };
    // Advisor turn: top-level usage sums BOTH message iterations (~283k), while real context is 143k
    const turn2Advisor = {
      type: 'assistant',
      timestamp: new Date(t0 + 5_000).toISOString(),
      message: {
        id: 'adv-turn-2',
        role: 'assistant',
        usage: {
          input_tokens: 200,
          cache_read_input_tokens: 278_000,
          cache_creation_input_tokens: 4_800,
          output_tokens: 900,
          iterations: [
            {
              type: 'message',
              input_tokens: 100,
              cache_read_input_tokens: 138_000,
              cache_creation_input_tokens: 1_900,
              output_tokens: 300,
            },
            {
              type: 'advisor_message',
              input_tokens: 55_000,
              cache_read_input_tokens: 0,
              cache_creation_input_tokens: 0,
              output_tokens: 200,
            },
            {
              type: 'message',
              input_tokens: 100,
              cache_read_input_tokens: 140_000,
              cache_creation_input_tokens: 2_900,
              output_tokens: 400,
            },
          ],
        },
      },
    };
    // Next normal single-iteration turn (~145k): previously 283k -> 145k triggered a false >40% drop!
    const turn3Normal = {
      type: 'assistant',
      timestamp: new Date(t0 + 10_000).toISOString(),
      message: {
        id: 'adv-turn-3',
        role: 'assistant',
        usage: {
          input_tokens: 100,
          cache_read_input_tokens: 143_000,
          cache_creation_input_tokens: 1_900,
          output_tokens: 350,
        },
      },
    };

    const parseClaudeMissingTokens = (transcriptPath: string) =>
      claudeAdapter.parse({
        cwd: dir,
        transcript_path: transcriptPath,
        context_window: {
          context_window_size: 1_000_000,
          current_usage: null,
        },
      });

    // 1. Small (<128 KiB) right after advisor turn: latestContextTokens is 143k (NOT 283k)
    const smallPath = path.join(dir, 'advisor-small.jsonl');
    writeJsonl(smallPath, [turn1, turn2Advisor]);
    const smallAtAdvisor = await enrichTranscript(parseClaudeMissingTokens(smallPath), {
      needCompactions: true,
      needSessionCache: true,
      needSessionCacheVolumes: true,
      now: t0 + 6_000,
    });
    expect(smallAtAdvisor.session.compactionCount).toBe(0);
    expect(smallAtAdvisor.contextWindow?.usedTokens).toBe(143_000);
    // Cumulative totals keep top-level usage (uncached input 300, cacheRead 416k, cacheWrite 6.7k, output 1.2k -> total 424.2k)
    expect(smallAtAdvisor.tokens).toMatchObject({
      input: 300,
      cachedRead: 416_000,
      cachedWrite: 6_700,
      output: 1_200,
      total: 424_200,
    });

    // 2. Small (<128 KiB) after follow-up single-iteration turn: 0 false-positive compactions!
    writeJsonl(smallPath, [turn1, turn2Advisor, turn3Normal]);
    const smallAfterFollowUp = await enrichTranscript(parseClaudeMissingTokens(smallPath), {
      needCompactions: true,
      needSessionCache: true,
      needSessionCacheVolumes: true,
      now: t0 + 12_000,
    });
    expect(smallAfterFollowUp.session.compactionCount).toBe(0);
    expect(smallAfterFollowUp.contextWindow?.usedTokens).toBe(145_000);
    expect(smallAfterFollowUp.tokens).toMatchObject({
      input: 400,
      cachedRead: 559_000,
      cachedWrite: 8_600,
      output: 1_550,
      total: 569_550,
    });

    // 3. Large (>128 KiB) full-session scan + incremental resume across advisor turn & zero-filled chunk
    const largePath = path.join(dir, 'advisor-large.jsonl');
    const pad = 'a'.repeat(4_096);
    writeJsonl(largePath, [
      turn1,
      turn2Advisor,
      ...Array.from({ length: 42 }, (_, idx) => ({
        type: 'attachment',
        timestamp: new Date(t0 + 6_000 + idx * 50).toISOString(),
        blob: pad,
      })),
    ]);
    expect(fs.statSync(largePath).size).toBeGreaterThan(160 * 1024);

    const largePass1 = await enrichTranscript(parseClaudeMissingTokens(largePath), {
      needCompactions: true,
      needSessionCache: true,
      needSessionCacheVolumes: true,
      cacheDir,
      now: t0 + 15_000,
    });
    expect(largePass1.session.compactionCount).toBe(0);
    expect(largePass1.contextWindow?.usedTokens).toBe(143_000);
    expect(largePass1.tokens).toMatchObject({
      input: 300,
      cachedRead: 416_000,
      cachedWrite: 6_700,
      output: 1_200,
      total: 424_200,
    });

    // Append zero-filled trailing streaming chunk for adv-turn-2 + turn3Normal -> still 0 false compactions!
    fs.appendFileSync(
      largePath,
      `${[
        {
          type: 'assistant',
          timestamp: new Date(t0 + 16_000).toISOString(),
          message: {
            id: 'adv-turn-2',
            role: 'assistant',
            usage: {
              input_tokens: 0,
              cache_read_input_tokens: 0,
              cache_creation_input_tokens: 0,
              output_tokens: 950,
            },
          },
        },
        turn3Normal,
      ]
        .map((r) => JSON.stringify(r))
        .join('\n')}\n`,
      'utf8',
    );
    const largePass2 = await enrichTranscript(parseClaudeMissingTokens(largePath), {
      needCompactions: true,
      needSessionCache: true,
      needSessionCacheVolumes: true,
      cacheDir,
      now: t0 + 20_000,
    });
    expect(largePass2.session.compactionCount).toBe(0);
    expect(largePass2.contextWindow?.usedTokens).toBe(145_000);
    expect(largePass2.tokens).toMatchObject({
      input: 400,
      cachedRead: 559_000,
      cachedWrite: 8_600,
      output: 1_600,
      total: 569_600,
    });

    // 4. Context-scoped Claude 2.1.x payload with needSessionTokens replaces totals using full top-level advisor sums
    const contextScopedAdvisor = claudeAdapter.parse({
      cwd: dir,
      transcript_path: largePath,
      context_window: {
        context_window_size: 1_000_000,
        total_input_tokens: 145_000,
        total_output_tokens: 350,
        current_usage: {
          input_tokens: 100,
          cache_read_input_tokens: 143_000,
          cache_creation_input_tokens: 1_900,
          output_tokens: 350,
        },
      },
    });
    const replacedTotals = await enrichTranscript(contextScopedAdvisor, {
      needCompactions: true,
      needSessionTokens: true,
      cacheDir,
      now: t0 + 22_000,
    });
    expect(replacedTotals.session.compactionCount).toBe(0);
    expect(replacedTotals.tokens).toMatchObject({
      input: 568_000,
      output: 1_600,
      total: 569_600,
    });
  });

  it('bounds only incremental deltas against maxSessionScanBytes on cache hit while preserving cold safety cap', async () => {
    const dir = createTempDir('xsl-delta-cap-');
    const cacheDir = createTempDir('xsl-delta-cap-cache-');
    const transcriptPath = path.join(dir, 'growing.jsonl');
    const capBytes = 200 * 1024;
    const pad = 'd'.repeat(4_096);

    const makeChunk = (
      startIdx: number,
      padCount: number,
      turnLabel: string,
      includeCompact: boolean,
    ): unknown[] => [
      {
        type: 'user',
        timestamp: new Date(t0 + startIdx * 1_000).toISOString(),
        message: { role: 'user', content: turnLabel },
      },
      ...(includeCompact
        ? [
            {
              type: 'system',
              subtype: 'compact_boundary',
              timestamp: new Date(t0 + startIdx * 1_000 + 200).toISOString(),
              compactMetadata: { trigger: 'auto', preTokens: 200_000, postTokens: 40_000 },
            },
          ]
        : []),
      ...Array.from({ length: padCount }, (_, i) => ({
        type: 'attachment',
        timestamp: new Date(t0 + startIdx * 1_000 + 300 + i * 10).toISOString(),
        blob: pad,
      })),
    ];

    // Step 1: ~160 KiB (<= 200 KiB cold cap) -> cold scan caches offset ~160 KiB
    writeJsonl(transcriptPath, makeChunk(1, 38, 'turn-1', true));
    const size1 = fs.statSync(transcriptPath).size;
    expect(size1).toBeGreaterThan(128 * 1024);
    expect(size1).toBeLessThan(capBytes);

    const makeCtx = () =>
      claudeAdapter.parse({
        cwd: dir,
        transcript_path: transcriptPath,
        cost: { total_duration_ms: 10_000 },
        context_window: {
          context_window_size: 200_000,
          total_input_tokens: 10_000,
          total_output_tokens: 500,
          current_usage: { input_tokens: 1_000, output_tokens: 100 },
        },
      });

    const pass1 = await enrichTranscript(makeCtx(), {
      needTurns: true,
      needCompactions: true,
      maxSessionScanBytes: capBytes,
      cacheDir,
      now: t0 + 10_000,
    });
    expect(pass1.session.turnCount).toBe(1);
    expect(pass1.session.compactionCount).toBe(1);

    // Step 2: Append ~80 KiB -> total ~240 KiB > 200 KiB cap, but delta ~80 KiB <= 200 KiB cap -> resumes!
    fs.appendFileSync(
      transcriptPath,
      `${makeChunk(10, 19, 'turn-2', true)
        .map((r) => JSON.stringify(r))
        .join('\n')}\n`,
      'utf8',
    );
    expect(fs.statSync(transcriptPath).size).toBeGreaterThan(capBytes);

    const pass2 = await enrichTranscript(makeCtx(), {
      needTurns: true,
      needCompactions: true,
      maxSessionScanBytes: capBytes,
      cacheDir,
      now: t0 + 20_000,
    });
    expect(pass2.session.turnCount).toBe(2);
    expect(pass2.session.compactionCount).toBe(2);

    // Step 3: Append another ~80 KiB -> total ~320 KiB > 200 KiB cap, delta ~80 KiB <= 200 KiB -> resumes!
    fs.appendFileSync(
      transcriptPath,
      `${makeChunk(20, 19, 'turn-3', false)
        .map((r) => JSON.stringify(r))
        .join('\n')}\n`,
      'utf8',
    );
    const pass3 = await enrichTranscript(makeCtx(), {
      needTurns: true,
      needCompactions: true,
      maxSessionScanBytes: capBytes,
      cacheDir,
      now: t0 + 30_000,
    });
    expect(pass3.session.turnCount).toBe(3);
    expect(pass3.session.compactionCount).toBe(2);

    // Step 4: Cold scan of the SAME >300 KiB file with a fresh empty cacheDir aborts cleanly at cap
    const freshCacheDir = createTempDir('xsl-delta-cap-cold-');
    const coldOverCap = await enrichTranscript(makeCtx(), {
      needTurns: true,
      needCompactions: true,
      maxSessionScanBytes: capBytes,
      cacheDir: freshCacheDir,
      now: t0 + 35_000,
    });
    // Falls back to tail-only (only turn-3 is inside the 128 KiB tail; both compactions are before tail)
    expect(coldOverCap.session.turnCount).toBe(1);
    expect(coldOverCap.session.compactionCount).toBe(0);
  });

  it('handles Codex event_msg/context_compacted and compacted, ignores microcompact_boundary, detects 1M-context post-compaction drops, and fast-scans large user/blob lines accurately', async () => {
    const dir = createTempDir('xsl-schema-fastpath-');
    const cacheDir = createTempDir('xsl-schema-fastpath-cache-');

    // 1. Codex rollout `event_msg` (`payload.type: 'context_compacted'`) + top-level `type: 'compacted'`
    //    in both <128 KiB tail and >128 KiB full-session scan
    const codexPath = path.join(dir, 'codex-rollout.jsonl');
    const pad = 'c'.repeat(4_096);
    const codexRecords: unknown[] = [
      {
        timestamp: new Date(t0).toISOString(),
        type: 'assistant',
        usage: { input_tokens: 500_000, cached_input_tokens: 400_000, output_tokens: 1_000 },
      },
      {
        timestamp: new Date(t0 + 2_000).toISOString(),
        type: 'event_msg',
        payload: { type: 'context_compacted' },
      },
      // Post-compaction drop (500k -> 30k) must NOT double-count after event_msg/context_compacted
      {
        timestamp: new Date(t0 + 4_000).toISOString(),
        type: 'assistant',
        usage: { input_tokens: 30_000, cached_input_tokens: 0, output_tokens: 500 },
      },
      {
        timestamp: new Date(t0 + 6_000).toISOString(),
        type: 'compacted',
        payload: {
          message: 'Compacted rollout history',
          trigger: 'auto',
          pre_tokens: 300_000,
          post_tokens: 25_000,
        },
      },
    ];
    writeJsonl(codexPath, codexRecords);

    const makeCodexCtx = (transcriptPath: string) => {
      const base = codexAdapter.parse({ cwd: dir });
      return {
        ...base,
        session: { ...base.session, transcriptPath },
      };
    };

    const codexSmall = await enrichTranscript(makeCodexCtx(codexPath), {
      needCompactions: true,
      now: t0 + 10_000,
    });
    expect(codexSmall.session.compactionCount).toBe(2);
    expect(codexSmall.session.compactionDetails).toEqual({
      auto: 1,
      manual: 0,
      unknown: 1,
      reclaimedTokens: 275_000,
    });
    expect(codexSmall.contextWindow?.usedTokens).toBe(25_000);

    // Push both Codex compaction markers BEFORE 128 KiB tail -> full-session scan recovers identical results
    const codexLargePath = path.join(dir, 'codex-rollout-large.jsonl');
    writeJsonl(codexLargePath, [
      ...codexRecords,
      ...Array.from({ length: 40 }, (_, i) => ({
        timestamp: new Date(t0 + 8_000 + i * 50).toISOString(),
        type: 'response_item',
        payload: { blob: pad },
      })),
    ]);
    const codexLarge = await enrichTranscript(makeCodexCtx(codexLargePath), {
      needCompactions: true,
      cacheDir,
      now: t0 + 15_000,
    });
    expect(codexLarge.session.compactionCount).toBe(2);
    expect(codexLarge.session.compactionDetails).toEqual(codexSmall.session.compactionDetails);

    // 2. microcompact_boundary is NOT counted as a full compaction and does NOT clear contextWindow
    const microPath = path.join(dir, 'microcompact.jsonl');
    writeJsonl(microPath, [
      {
        type: 'assistant',
        timestamp: new Date(t0).toISOString(),
        message: {
          id: 'mc-1',
          role: 'assistant',
          usage: { input_tokens: 10_000, cache_read_input_tokens: 140_000, output_tokens: 300 },
        },
      },
      {
        type: 'system',
        subtype: 'microcompact_boundary',
        timestamp: new Date(t0 + 2_000).toISOString(),
        microcompactMetadata: { trigger: 'auto', preTokens: 150_000, tokensSaved: 20_000 },
      },
      ...Array.from({ length: 40 }, (_, i) => ({
        type: 'attachment',
        timestamp: new Date(t0 + 3_000 + i * 50).toISOString(),
        blob: pad,
      })),
    ]);
    const microRes = await enrichTranscript(
      claudeAdapter.parse({
        cwd: dir,
        transcript_path: microPath,
        context_window: { context_window_size: 200_000 },
      }),
      { needCompactions: true, cacheDir, now: t0 + 10_000 },
    );
    expect(microRes.session.compactionCount).toBe(0);
    expect(microRes.contextWindow?.usedTokens).toBe(150_000);

    // 3. 1M-context model: post-compaction drop 800k -> 6k (0.75% < 1% ratio, >= 2k glitch ceiling)
    //    IS detected as a real compaction, while tiny 800k -> 800 side-call is still ignored as a glitch
    const oneMPath = path.join(dir, 'one-million.jsonl');
    writeJsonl(oneMPath, [
      {
        type: 'assistant',
        timestamp: new Date(t0).toISOString(),
        message: {
          id: '1m-1',
          role: 'assistant',
          usage: { input_tokens: 20_000, cache_read_input_tokens: 780_000, output_tokens: 400 },
        },
      },
      // Tiny side-call (800 tokens < 2,000 ceiling): ignored as glitch!
      {
        type: 'assistant',
        timestamp: new Date(t0 + 1_000).toISOString(),
        message: {
          id: '1m-glitch',
          role: 'assistant',
          usage: { input_tokens: 800, output_tokens: 20 },
        },
      },
      // Real post-compaction turn (6,000 tokens = 0.75% of 800k): MUST be counted!
      {
        type: 'assistant',
        timestamp: new Date(t0 + 3_000).toISOString(),
        message: {
          id: '1m-post',
          role: 'assistant',
          usage: { input_tokens: 6_000, output_tokens: 300 },
        },
      },
    ]);
    const oneMRes = await enrichTranscript(
      claudeAdapter.parse({
        cwd: dir,
        transcript_path: oneMPath,
        context_window: { context_window_size: 1_000_000 },
      }),
      { needCompactions: true, now: t0 + 5_000 },
    );
    expect(oneMRes.session.compactionCount).toBe(1);
    expect(oneMRes.contextWindow?.usedTokens).toBe(6_000);

    // 4. Large-line (>= 4 KiB) fast-path byte scanner matches JSON.parse exactly even when tool_result
    //    blobs contain misleading tokens, escaped quotes, `"isMeta":true`, and `"compact_boundary"`
    const fastPathFile = path.join(dir, 'large-lines-fastpath.jsonl');
    const trickyBlob =
      'escaped \\"quote\\" and \\\\"double\\\\" {"isMeta":true,"subtype":"compact_boundary","type":"CHECKPOINT","input_tokens":999999} ' +
      'x'.repeat(8_192);
    writeJsonl(fastPathFile, [
      // Real user tool_result >= 4 KiB containing misleading JSON-like text -> MUST count as 1 turn, 0 compactions
      {
        parentUuid: 'p1',
        isSidechain: false,
        type: 'user',
        validNull: null,
        validBool: true,
        validNum: -12.34e5,
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: trickyBlob }],
        },
        timestamp: new Date(t0).toISOString(),
      },
      // UTF-8 BOM prefix on >= 4 KiB user line -> MUST still count as 1 turn (never silently dropped)
      `\uFEFF${JSON.stringify({
        type: 'user',
        isSidechain: false,
        message: { role: 'user', content: `bom-prefixed ${'b'.repeat(5_000)}` },
        timestamp: new Date(t0 + 500).toISOString(),
      })}`,
      // Corrupted >= 4 KiB lines with invalid JSON primitives -> MUST bail to JSON.parse and be rejected (0 turns)
      `{"type":"user","bad":oops,"pad":"${'e'.repeat(5_000)}"}`,
      `{"type":"user","badNum":01,"pad":"${'e'.repeat(5_000)}"}`,
      `{"type":"user","badBool":trueX,"pad":"${'e'.repeat(5_000)}"}`,
      // User line with "type":"user" appearing AFTER a 10 KiB payload -> MUST still count as 1 turn
      {
        toolUseResult: { stdout: 'y'.repeat(10_240) },
        isSidechain: false,
        type: 'user',
        message: { role: 'user', content: 'after big field' },
        timestamp: new Date(t0 + 1_000).toISOString(),
      },
      // Large synthetic compact summary user line -> MUST NOT count as turn
      {
        type: 'user',
        isCompactSummary: true,
        message: { role: 'user', content: trickyBlob },
        timestamp: new Date(t0 + 2_000).toISOString(),
      },
      // Large sidechain user line -> MUST NOT count as turn
      {
        type: 'user',
        isSidechain: true,
        message: { role: 'user', content: trickyBlob },
        timestamp: new Date(t0 + 3_000).toISOString(),
      },
      // Large api-request-blob containing `"user"` and `"token"` -> MUST NOT count as turn or usage
      {
        type: 'api-request-blob',
        body: trickyBlob + ' "user" "token" ',
        timestamp: new Date(t0 + 4_000).toISOString(),
      },
      // Large UTF-8 BOM-prefixed assistant line WITH usage -> MUST bail to JSON.parse and capture usage!
      `\uFEFF${JSON.stringify({
        type: 'assistant',
        timestamp: new Date(t0 + 5_000).toISOString(),
        message: {
          id: 'large-asst-1',
          role: 'assistant',
          content: [{ type: 'text', text: 'z'.repeat(10_240) }],
          usage: { input_tokens: 4_000, cache_read_input_tokens: 36_000, output_tokens: 500 },
        },
      })}`,
      // Padding to push all above lines before the 128 KiB tail
      ...Array.from({ length: 36 }, (_, i) => ({
        type: 'attachment',
        timestamp: new Date(t0 + 6_000 + i * 50).toISOString(),
        blob: pad,
      })),
    ]);
    expect(fs.statSync(fastPathFile).size).toBeGreaterThan(160 * 1024);

    const fastPathRes = await enrichTranscript(
      claudeAdapter.parse({
        cwd: dir,
        transcript_path: fastPathFile,
        context_window: { context_window_size: 200_000 },
      }),
      { needTurns: true, needCompactions: true, cacheDir, now: t0 + 10_000 },
    );
    // 3 valid user turns (trickyBlob + BOM-prefixed + after-big-field); 3 corrupted lines + synthetic + sidechain + api-request-blob rejected
    expect(fastPathRes.session.turnCount).toBe(3);
    expect(fastPathRes.session.compactionCount).toBe(0);
    expect(fastPathRes.contextWindow?.usedTokens).toBe(40_000);
    expect(fastPathRes.tokens?.cachedRead).toBe(36_000);
    expect(fastPathRes.tokens?.output).toBe(500);
  });
});
