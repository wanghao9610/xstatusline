import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { claudeAdapter } from '../src/adapters/claude.js';
import { parseAgyPayload } from '../src/adapters/agy.js';
import { enrichTranscript } from '../src/enrichers/transcript.js';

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

      // Overrides native full-session Claude speed when speedWindowSeconds > 0, preserves native when 0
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
      expect(nativeWindowed.speed).toEqual({
        outputTokPerSec: 50,
        inputTokPerSec: 500,
        totalTokPerSec: 550,
        source: 'transcript',
      });
    });

    it('falls back to full-session speed when no windowed duration >= 500ms and clamps window bounds to 1..3600s', async () => {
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
        // 10s before `now`: duration only 200ms (< 500ms minimum)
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

      // 60s window has only 200ms (< 500ms) -> falls back to full-session speed:
      // total out = 2420 over 6.2s = 390.32 tok/s
      const fallback = await enrichTranscript(agyCtx, {
        needSpeed: true,
        speedWindowSeconds: 60,
        now,
      });
      expect(fallback.speed?.outputTokPerSec).toBe(390.32);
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
});
