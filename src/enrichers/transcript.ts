import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expandHome } from '../config/defaults.js';
import type { NormalizedStatusContext, TokenSpeedInfo } from '../core/types.js';

export interface TranscriptEnrichOptions {
  maxTailBytes?: number;
  /** Override home directory (primarily for tests). */
  homeDir?: string;
  /** Override AGY config directory (primarily for tests). */
  agyConfigDir?: string;
  /** Force reading transcript for turn/compaction counts even when duration/tokens exist. */
  needTurns?: boolean;
  /** Force reading transcript for speed/API duration even when duration/tokens exist. */
  needSpeed?: boolean;
  /** Force reading transcript for AGY session-level cache totals. */
  needSessionCache?: boolean;
}

export interface ResolveTranscriptPathOptions {
  conversationId?: string | null;
  sessionId?: string | null;
  agyConfigDir?: string;
  homeDir?: string;
}

const DEFAULT_MAX_TAIL_BYTES = 128 * 1024;
const HEAD_PEEK_BYTES = 8 * 1024;
const MAX_ACTIVE_TURN_MS = 5 * 60 * 1000; // 5 minutes max active turn window
const MIN_SPEED_DURATION_MS = 500;
const MIN_COMPACTION_BASELINE_TOKENS = 1000;
const COMPACTION_DROP_RATIO = 0.4; // >40% context drop
const GLITCH_MIN_RETAIN_RATIO = 0.01; // ignore <1% side-call glitches

const SAFE_ID_RE = /^[a-zA-Z0-9._-]+$/;
const BRAIN_ID_RE = /[/\\]brain[/\\]([a-zA-Z0-9._-]+)(?:[/\\]|$)/;
const AGY_LEGACY_BRAIN_RE = /[/\\]\.gemini[/\\]antigravity[/\\]brain[/\\]/;
const AGY_CLI_BRAIN_RE = /[/\\]\.gemini[/\\]antigravity-cli[/\\]brain[/\\]/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  return undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function nonNegInt(value: unknown): number {
  const num = asNumber(value);
  return num !== undefined && num > 0 ? Math.floor(num) : 0;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function isSafeSessionId(value: string | null | undefined): value is string {
  if (!value || typeof value !== 'string') {
    return false;
  }
  const trimmed = value.trim();
  return (
    trimmed.length > 0 && trimmed !== '.' && SAFE_ID_RE.test(trimmed) && !trimmed.includes('..')
  );
}

function isExistingFile(filePath: string): boolean {
  try {
    return fsSync.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/**
 * Resolve on-disk transcript JSONL path, fixing known Antigravity CLI path
 * discrepancies (`~/.gemini/antigravity/brain/<id>` -> `~/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/transcript.jsonl`),
 * expanding `~/`, and falling back to conversation/session IDs when available.
 */
export function resolveTranscriptPath(
  transcriptPath: string | null | undefined,
  options?: ResolveTranscriptPathOptions,
): string | null {
  const homeDir = options?.homeDir ?? os.homedir();
  const agyConfigDir = options?.agyConfigDir ?? path.join(homeDir, '.gemini', 'antigravity-cli');

  const candidates: string[] = [];
  const seen = new Set<string>();
  const addCandidate = (p: string | undefined): void => {
    if (!p || seen.has(p)) {
      return;
    }
    seen.add(p);
    candidates.push(p);
  };

  const trimmedPath =
    typeof transcriptPath === 'string' && transcriptPath.trim().length > 0
      ? expandHome(transcriptPath.trim(), homeDir)
      : undefined;

  if (trimmedPath) {
    addCandidate(trimmedPath);
    if (AGY_LEGACY_BRAIN_RE.test(trimmedPath)) {
      const suffix = trimmedPath.split(AGY_LEGACY_BRAIN_RE)[1];
      if (suffix) {
        addCandidate(path.join(agyConfigDir, 'brain', suffix));
      }
    } else if (AGY_CLI_BRAIN_RE.test(trimmedPath)) {
      const suffix = trimmedPath.split(AGY_CLI_BRAIN_RE)[1];
      if (suffix) {
        addCandidate(path.join(homeDir, '.gemini', 'antigravity', 'brain', suffix));
      }
    }
  }

  const candidateIds: string[] = [];
  const pushId = (raw: string | null | undefined): void => {
    if (isSafeSessionId(raw)) {
      const trimmed = raw.trim();
      if (!candidateIds.includes(trimmed)) {
        candidateIds.push(trimmed);
      }
    }
  };

  pushId(options?.conversationId);
  pushId(options?.sessionId);
  if (trimmedPath) {
    const match = BRAIN_ID_RE.exec(trimmedPath);
    if (match?.[1]) {
      pushId(match[1]);
    }
  }

  for (const id of candidateIds) {
    addCandidate(
      path.join(agyConfigDir, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl'),
    );
    addCandidate(
      path.join(
        homeDir,
        '.gemini',
        'antigravity',
        'brain',
        id,
        '.system_generated',
        'logs',
        'transcript.jsonl',
      ),
    );
    addCandidate(
      path.join(agyConfigDir, 'brain', id, '.system_generated', 'logs', 'transcript_full.jsonl'),
    );
    addCandidate(
      path.join(
        homeDir,
        '.gemini',
        'antigravity',
        'brain',
        id,
        '.system_generated',
        'logs',
        'transcript_full.jsonl',
      ),
    );
  }

  for (const candidate of candidates) {
    if (isExistingFile(candidate)) {
      return candidate;
    }
  }

  return null;
}

function extractTimestampMs(record: Record<string, unknown>): number | undefined {
  const candidates = [
    record.created_at,
    record.createdAt,
    record.timestamp,
    record.ts,
    record.time,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'number' && Number.isFinite(candidate) && candidate > 0) {
      return candidate < 1_000_000_000_000 ? Math.round(candidate * 1000) : Math.round(candidate);
    }
    if (typeof candidate === 'string' && candidate.length > 0) {
      const parsed = Date.parse(candidate);
      if (Number.isFinite(parsed) && parsed > 0) {
        return parsed;
      }
    }
  }
  return undefined;
}

interface ExtractedUsage {
  dedupKey?: string;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

function extractUsage(record: Record<string, unknown>): ExtractedUsage | undefined {
  const message = isRecord(record.message) ? record.message : undefined;
  const usage =
    (message && isRecord(message.usage) ? message.usage : undefined) ??
    (isRecord(record.usage) ? record.usage : undefined);

  const inputTokens =
    asNumber(usage?.input_tokens) ?? asNumber(record.input_tokens) ?? asNumber(record.inputTokens);
  const outputTokens =
    asNumber(usage?.output_tokens) ??
    asNumber(record.output_tokens) ??
    asNumber(record.outputTokens);
  const cacheReadTokens =
    asNumber(usage?.cache_read_input_tokens) ??
    asNumber(usage?.cache_read_tokens) ??
    asNumber(record.cache_read_tokens) ??
    asNumber(record.cacheReadTokens) ??
    asNumber(record.cache_read_input_tokens);
  const cacheWriteTokens =
    asNumber(usage?.cache_creation_input_tokens) ??
    asNumber(usage?.cache_write_tokens) ??
    asNumber(record.cache_write_tokens) ??
    asNumber(record.cacheWriteTokens) ??
    asNumber(record.cache_creation_input_tokens);

  if (
    inputTokens === undefined &&
    outputTokens === undefined &&
    cacheReadTokens === undefined &&
    cacheWriteTokens === undefined
  ) {
    return undefined;
  }

  const msgId =
    (typeof message?.id === 'string' && message.id) ||
    (typeof record.requestId === 'string' && record.requestId) ||
    (typeof record.uuid === 'string' && record.uuid) ||
    undefined;

  return {
    dedupKey: msgId,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
  };
}

function extractConversationId(status: NormalizedStatusContext): string | undefined {
  if (isRecord(status.rawPayload)) {
    return asString(status.rawPayload.conversation_id);
  }
  return undefined;
}

function needsTranscriptEnrichment(
  status: NormalizedStatusContext,
  options?: TranscriptEnrichOptions,
): boolean {
  const missingDuration = status.session.durationMs === undefined;
  const missingTokens =
    status.tokens?.input === undefined ||
    status.tokens?.output === undefined ||
    status.tokens?.cachedRead === undefined ||
    status.tokens?.cachedWrite === undefined;
  const missingContextTokens = status.contextWindow?.usedTokens === undefined;
  const agyNeedsSpeed =
    status.harness.id === 'agy' && status.speed === undefined && options?.needSpeed !== false;
  const wantTurns = Boolean(options?.needTurns) && status.session.turnCount === undefined;
  const wantSpeed =
    Boolean(options?.needSpeed) &&
    (status.speed === undefined || status.session.apiDurationMs === undefined);
  const wantSessionCache = Boolean(options?.needSessionCache) && status.harness.id === 'agy';

  return (
    missingDuration ||
    missingTokens ||
    missingContextTokens ||
    agyNeedsSpeed ||
    wantTurns ||
    wantSpeed ||
    wantSessionCache
  );
}

export async function enrichTranscript(
  status: NormalizedStatusContext,
  options?: TranscriptEnrichOptions,
): Promise<NormalizedStatusContext> {
  if (!needsTranscriptEnrichment(status, options)) {
    return status;
  }

  const conversationId = extractConversationId(status);
  const resolvedPath = resolveTranscriptPath(status.session.transcriptPath, {
    conversationId: status.harness.id === 'agy' ? conversationId : undefined,
    sessionId: status.harness.id === 'agy' ? status.session.id : undefined,
    homeDir: options?.homeDir,
    agyConfigDir: options?.agyConfigDir,
  });

  if (!resolvedPath) {
    return status;
  }

  const maxTailBytes = Math.max(1024, options?.maxTailBytes ?? DEFAULT_MAX_TAIL_BYTES);
  let handle: fs.FileHandle | undefined;

  try {
    handle = await fs.open(resolvedPath, 'r');
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size <= 0) {
      return status;
    }

    let firstTimestampMs: number | undefined;
    const tailOffset = Math.max(0, stat.size - maxTailBytes);
    const tailLength = stat.size - tailOffset;

    if (tailOffset > 0) {
      const headLen = Math.min(HEAD_PEEK_BYTES, stat.size);
      const headBuf = Buffer.allocUnsafe(headLen);
      const { bytesRead } = await handle.read(headBuf, 0, headLen, 0);
      const headLines = headBuf.subarray(0, bytesRead).toString('utf8').split('\n');
      for (const line of headLines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed);
          if (isRecord(parsed)) {
            const ts = extractTimestampMs(parsed);
            if (ts !== undefined) {
              firstTimestampMs = ts;
              break;
            }
          }
        } catch {
          // ignore malformed line
        }
      }
    }

    const tailBuf = Buffer.allocUnsafe(tailLength);
    const { bytesRead } = await handle.read(tailBuf, 0, tailLength, tailOffset);
    const rawTail = tailBuf.subarray(0, bytesRead).toString('utf8');
    const lines = rawTail.split('\n');

    // If we started mid-file, drop the first potentially truncated line.
    if (tailOffset > 0 && lines.length > 0) {
      lines.shift();
    }

    let lastTimestampMs: number | undefined;
    let prevEventMs: number | undefined;
    let sumInput = 0;
    let sumOutput = 0;
    let sumCacheRead = 0;
    let sumCacheWrite = 0;
    let sawUsage = false;
    let sawCacheTokens = false;
    let latestContextTokens: number | undefined;
    let turnCount = 0;
    let compactionCount = 0;
    let prevContextTokens = 0;

    let activeDurationMs = 0;
    let measuredInputTokens = 0;
    let measuredOutputTokens = 0;
    let pendingZeroDtStep: {
      ts: number;
      inputTokens: number;
      outputTokens: number;
    } | null = null;

    const seenKeys = new Map<string, ExtractedUsage>();
    const measuredByKey = new Map<string, { input: number; output: number }>();
    const unkeyedUsages: ExtractedUsage[] = [];

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed[0] !== '{') continue;

      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (!isRecord(parsed)) continue;

      const ts = extractTimestampMs(parsed);
      let resolvedPendingThisLine = false;
      if (ts !== undefined) {
        if (firstTimestampMs === undefined || ts < firstTimestampMs) {
          firstTimestampMs = ts;
        }
        if (lastTimestampMs === undefined || ts > lastTimestampMs) {
          lastTimestampMs = ts;
        }
        if (pendingZeroDtStep !== null && ts > pendingZeroDtStep.ts) {
          const nextDt = ts - pendingZeroDtStep.ts;
          if (nextDt <= MAX_ACTIVE_TURN_MS) {
            activeDurationMs += nextDt;
            measuredInputTokens += pendingZeroDtStep.inputTokens;
            measuredOutputTokens += pendingZeroDtStep.outputTokens;
          }
          pendingZeroDtStep = null;
          resolvedPendingThisLine = true;
        }
      }

      const rawType = (asString(parsed.type) ?? '').toUpperCase();
      const rawSubtype = (asString(parsed.subtype) ?? '').toLowerCase();
      const rawRole = (asString(parsed.role) ?? '').toLowerCase();

      if (rawType === 'USER_INPUT' || rawType === 'USER' || (!rawType && rawRole === 'user')) {
        turnCount += 1;
      }

      const isExplicitCompaction = rawType.includes('COMPACT') || rawSubtype.includes('compact');
      if (isExplicitCompaction) {
        compactionCount += 1;
        prevContextTokens = 0;
      }

      const usage = extractUsage(parsed);
      if (usage) {
        sawUsage = true;
        if (usage.cacheReadTokens !== undefined || usage.cacheWriteTokens !== undefined) {
          sawCacheTokens = true;
        }
        if (usage.dedupKey) {
          seenKeys.set(usage.dedupKey, usage);
        } else {
          unkeyedUsages.push(usage);
        }

        const stepIn = usage.inputTokens ?? 0;
        const stepOut = usage.outputTokens ?? 0;
        const stepCacheRead = usage.cacheReadTokens ?? 0;
        const stepCacheWrite = usage.cacheWriteTokens ?? 0;
        const stepContext = stepIn + stepCacheRead + stepCacheWrite;

        // Compute incremental token deltas for keyed streaming chunks so repeated
        // records with the same `message.id`/`requestId` never inflate throughput speed.
        let deltaIn = stepIn;
        let deltaOut = stepOut;
        if (usage.dedupKey) {
          const prevMeasured = measuredByKey.get(usage.dedupKey);
          deltaIn = Math.max(0, stepIn - (prevMeasured?.input ?? 0));
          deltaOut = Math.max(0, stepOut - (prevMeasured?.output ?? 0));
          measuredByKey.set(usage.dedupKey, {
            input: Math.max(stepIn, prevMeasured?.input ?? 0),
            output: Math.max(stepOut, prevMeasured?.output ?? 0),
          });
        }

        if (stepContext > 0) {
          latestContextTokens = stepContext;

          // Context-drop compaction heuristic: >40% drop, ignoring <1% glitch/sub-call
          if (!isExplicitCompaction) {
            if (prevContextTokens >= MIN_COMPACTION_BASELINE_TOKENS) {
              const retainRatio = stepContext / prevContextTokens;
              if (retainRatio < GLITCH_MIN_RETAIN_RATIO) {
                // Ignore tiny <1% glitch without resetting baseline
              } else if (retainRatio < 1 - COMPACTION_DROP_RATIO) {
                compactionCount += 1;
                prevContextTokens = stepContext;
              } else {
                prevContextTokens = stepContext;
              }
            } else {
              prevContextTokens = stepContext;
            }
          }
        }

        // Active-turn duration measurement for accurate token throughput.
        // Avoid double-counting `[prevEventMs, ts]` if this line just resolved `pendingZeroDtStep`,
        // and ignore out-of-order `ts < prevEventMs` records.
        const explicitDurationMs = nonNegInt(
          parsed.duration_ms ?? parsed.durationMs ?? parsed.elapsed_ms ?? parsed.latency_ms,
        );
        if (explicitDurationMs > 0) {
          activeDurationMs += explicitDurationMs;
          measuredInputTokens += deltaIn;
          measuredOutputTokens += deltaOut;
        } else if (
          !resolvedPendingThisLine &&
          ts !== undefined &&
          prevEventMs !== undefined &&
          ts > prevEventMs
        ) {
          const dt = ts - prevEventMs;
          if (dt <= MAX_ACTIVE_TURN_MS) {
            activeDurationMs += dt;
            measuredInputTokens += deltaIn;
            measuredOutputTokens += deltaOut;
          }
        } else if (ts !== undefined && (prevEventMs === undefined || ts >= prevEventMs)) {
          // Handle same-second USER_INPUT + PLANNER_RESPONSE pairs (or post-pending usage) via next event or file mtime
          if (deltaIn > 0 || deltaOut > 0) {
            if (pendingZeroDtStep && pendingZeroDtStep.ts === ts) {
              pendingZeroDtStep.inputTokens += deltaIn;
              pendingZeroDtStep.outputTokens += deltaOut;
            } else {
              pendingZeroDtStep = { ts, inputTokens: deltaIn, outputTokens: deltaOut };
            }
          }
        }
      }

      if (ts !== undefined && (prevEventMs === undefined || ts > prevEventMs)) {
        prevEventMs = ts;
      }
    }

    if (pendingZeroDtStep !== null && Number.isFinite(stat.mtimeMs)) {
      const tailDt = stat.mtimeMs - pendingZeroDtStep.ts;
      if (tailDt >= MIN_SPEED_DURATION_MS && tailDt <= MAX_ACTIVE_TURN_MS) {
        activeDurationMs += tailDt;
        measuredInputTokens += pendingZeroDtStep.inputTokens;
        measuredOutputTokens += pendingZeroDtStep.outputTokens;
      }
    }

    if (sawUsage) {
      for (const usage of [...seenKeys.values(), ...unkeyedUsages]) {
        sumInput += usage.inputTokens ?? 0;
        sumOutput += usage.outputTokens ?? 0;
        sumCacheRead += usage.cacheReadTokens ?? 0;
        sumCacheWrite += usage.cacheWriteTokens ?? 0;
      }
    }

    const derivedDurationMs =
      firstTimestampMs !== undefined && lastTimestampMs !== undefined
        ? Math.max(0, lastTimestampMs - firstTimestampMs)
        : undefined;

    const nextDurationMs = status.session.durationMs ?? derivedDurationMs;

    // Effective active duration & transcript token speed
    let effectiveDurationMs = activeDurationMs;
    let speedInputTokens = measuredInputTokens;
    let speedOutputTokens = measuredOutputTokens;

    if (effectiveDurationMs <= 0 && derivedDurationMs !== undefined && derivedDurationMs > 0) {
      effectiveDurationMs = derivedDurationMs;
      speedInputTokens = sumInput;
      speedOutputTokens = sumOutput;
    } else if (
      effectiveDurationMs <= 0 &&
      Number.isFinite(stat.mtimeMs) &&
      firstTimestampMs !== undefined
    ) {
      const fallbackDt = stat.mtimeMs - firstTimestampMs;
      if (fallbackDt >= MIN_SPEED_DURATION_MS && fallbackDt <= MAX_ACTIVE_TURN_MS) {
        effectiveDurationMs = fallbackDt;
        speedInputTokens = sumInput;
        speedOutputTokens = sumOutput;
      }
    }

    let nextSpeed: TokenSpeedInfo | undefined = status.speed;
    if (nextSpeed === undefined && sawUsage && effectiveDurationMs >= MIN_SPEED_DURATION_MS) {
      const elapsedSec = effectiveDurationMs / 1000;
      nextSpeed = {
        outputTokPerSec: round2(speedOutputTokens / elapsedSec),
        inputTokPerSec: round2(speedInputTokens / elapsedSec),
        totalTokPerSec: round2((speedInputTokens + speedOutputTokens) / elapsedSec),
        source: 'transcript',
      };
    }

    const nextApiDurationMs =
      status.session.apiDurationMs ?? (activeDurationMs > 0 ? activeDurationMs : undefined);

    let nextTokens = status.tokens;
    if (sawUsage) {
      const input = status.tokens?.input ?? sumInput;
      const output = status.tokens?.output ?? sumOutput;
      const cachedRead = status.tokens?.cachedRead ?? sumCacheRead;
      const cachedWrite = status.tokens?.cachedWrite ?? sumCacheWrite;
      const total = status.tokens?.total ?? input + output;
      nextTokens = {
        ...status.tokens,
        input,
        output,
        cachedRead,
        cachedWrite,
        total,
      };
    }

    // Session-level prompt cache hitRatio for AGY (or when missing), ONLY when the
    // transcript actually recorded cache token fields (never clobber live hitRatio with 0).
    let nextPromptCache = status.promptCache;
    if (
      sawUsage &&
      sawCacheTokens &&
      (status.harness.id === 'agy' || status.promptCache?.hitRatio === undefined)
    ) {
      const sessionCacheDenom = sumInput + sumCacheRead + sumCacheWrite;
      if (sessionCacheDenom > 0) {
        const sessionRatio = Math.min(1, Math.max(0, sumCacheRead / sessionCacheDenom));
        nextPromptCache = {
          ...status.promptCache,
          hitRatio: sessionRatio,
        };
      }
    }

    let nextContextWindow = status.contextWindow;
    if (latestContextTokens !== undefined && status.contextWindow?.usedTokens === undefined) {
      const maxTokens = status.contextWindow?.maxTokens;
      const usedPercent =
        status.contextWindow?.usedPercent ??
        (maxTokens && maxTokens > 0
          ? Math.round((latestContextTokens / maxTokens) * 1000) / 10
          : undefined);
      const remainingPercent =
        status.contextWindow?.remainingPercent ??
        (usedPercent !== undefined
          ? Math.min(100, Math.max(0, Math.round((100 - usedPercent) * 10) / 10))
          : undefined);
      const usablePercent =
        status.contextWindow?.usablePercent ??
        (usedPercent !== undefined
          ? Math.min(100, Math.max(0, Math.round((usedPercent / 80) * 1000) / 10))
          : undefined);

      nextContextWindow = {
        ...status.contextWindow,
        usedTokens: latestContextTokens,
        usedPercent,
        remainingPercent,
        usablePercent,
      };
    }

    const nextTurnCount = status.session.turnCount ?? (turnCount > 0 ? turnCount : undefined);
    const nextCompactionCount =
      status.session.compactionCount ?? (compactionCount > 0 ? compactionCount : undefined);

    return {
      ...status,
      session: {
        ...status.session,
        durationMs: nextDurationMs,
        ...(nextApiDurationMs !== undefined ? { apiDurationMs: nextApiDurationMs } : {}),
        ...(nextTurnCount !== undefined ? { turnCount: nextTurnCount } : {}),
        ...(nextCompactionCount !== undefined ? { compactionCount: nextCompactionCount } : {}),
      },
      tokens: nextTokens,
      ...(nextPromptCache ? { promptCache: nextPromptCache } : {}),
      ...(nextSpeed ? { speed: nextSpeed } : {}),
      contextWindow: nextContextWindow,
    };
  } catch {
    return status;
  } finally {
    if (handle) {
      try {
        await handle.close();
      } catch {
        // ignore close errors
      }
    }
  }
}
