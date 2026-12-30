import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  asNonNegNumber,
  deriveContextWindow,
  extractAnthropicCacheCreationDetails,
  getContextWindowMeta,
  getTokenCacheSemantics,
  setTokenCacheSemantics,
  totalIncludesCache,
} from '../adapters/shared.js';
import { expandHome } from '../config/defaults.js';
import type {
  CompactionDetailsInfo,
  NormalizedStatusContext,
  TokenSpeedInfo,
} from '../core/types.js';
import { attachSpeedBatches } from '../core/throughput.js';
import { trackApiSpeed } from './api-speed.js';
import { readCache, writeCache } from './cache.js';

export interface TranscriptEnrichOptions {
  maxTailBytes?: number;
  /** Maximum file size / incremental delta (bytes) eligible for incremental full-session scan (default 256 MiB). */
  maxSessionScanBytes?: number;
  /** Optional isolated cache directory for incremental large-transcript scan state (primarily for tests). */
  cacheDir?: string;
  /** Override home directory (primarily for tests). */
  homeDir?: string;
  /** Override AGY config directory (primarily for tests). */
  agyConfigDir?: string;
  /** Force reading transcript for turn/compaction counts even when duration/tokens exist. */
  needTurns?: boolean;
  /** Force reading transcript for compaction details (`compactionDetails` / `compactionCount`). */
  needCompactions?: boolean;
  /** Force reading transcript for speed/API duration even when duration/tokens exist. */
  needSpeed?: boolean;
  /** Matched ACP tool intervals from the same tail scan used for usage. */
  onToolInterval?: (start: number, end: number) => void;
  /** Rolling throughput window in seconds (`0..3600`; `0` or omitted = full session). */
  speedWindowSeconds?: number;
  /** Request full-session token counts for Claude and AGY cache widgets. */
  needSessionCache?: boolean;
  /** Force reading transcript for session-level cache read/write token volumes (e.g. `cache-io` session scope, `tokens-cached`). */
  needSessionCacheVolumes?: boolean;
  /**
   * Replace context-scoped `tokens.input`/`output`/`total` (`totalsScope: 'context'`, e.g. Claude
   * Code 2.1.x) with full-session transcript sums (`tokens-input`, `tokens-output`, `tokens-total`).
   */
  needSessionTokens?: boolean;
  /** Derive prompt-cache anchor/warm state from transcript when native expiresAt/warm is absent. */
  needCacheAnchor?: boolean;
  /** Force reading transcript for session title records (`custom-title`/`ai-title`/`agent-name`/`summary`) when `session.name` is unset. */
  needSessionName?: boolean;
  /** Force reading AGY transcript head+tail to collect `PLANNER_RESPONSE` model IDs for Orchestrator effort inference. */
  needAgyOrchestratorModels?: boolean;
  /** Callback invoked chronologically for each non-sidechain AGY `PLANNER_RESPONSE` record with a `model` string. */
  onAgyPlannerModel?: (model: string) => void;
  /** Fallback prompt-cache TTL in seconds (default `300`, e.g. `3600` for 1h). */
  fallbackCacheTtlSeconds?: number;
  /** Deterministic reference timestamp (epoch ms) for rolling speed window and cache anchor checks. */
  now?: number;
  /** Optional monotonic `performance.now()` deadline in ms; stops scanning cleanly once reached. */
  deadlineMs?: number;
  /** Optional environment map override (used for `HOME` resolution in tests). */
  env?: NodeJS.ProcessEnv;
}

export interface ResolveTranscriptPathOptions {
  conversationId?: string | null;
  sessionId?: string | null;
  agyConfigDir?: string;
  homeDir?: string;
}

const DEFAULT_MAX_TAIL_BYTES = 128 * 1024;
const DEFAULT_MAX_SESSION_SCAN_BYTES = 256 * 1024 * 1024; // 256 MiB full-session cold/delta safety cap
const SESSION_SCAN_CHUNK_BYTES = 256 * 1024; // 256 KiB chunked streaming read buffer
const LARGE_LINE_FAST_PATH_BYTES = 4096; // byte-scan threshold to bypass JSON.parse on huge user/blob lines
const SESSION_SCAN_HEAD_FINGERPRINT_BYTES = 4096;
const SESSION_SCAN_MID_FINGERPRINT_BYTES = 1024;
const SESSION_SCAN_END_FINGERPRINT_BYTES = 1024;
const SESSION_SCAN_MAX_RECENT_KEYS = 256;
const SESSION_SCAN_CACHE_NAMESPACE = 'transcript-session-cache';
const SESSION_SCAN_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const SUBAGENT_SCAN_MAX_FILES = 512;
const TOKEN_LOWER_NEEDLE = Buffer.from('token');
const TOKEN_UPPER_NEEDLE = Buffer.from('Token');
const COMPACT_LOWER_NEEDLE = Buffer.from('compact');
const COMPACT_UPPER_NEEDLE = Buffer.from('COMPACT');
const COMPACT_CAP_NEEDLE = Buffer.from('Compact');
const CHECKPOINT_UPPER_NEEDLE = Buffer.from('CHECKPOINT');
const CHECKPOINT_LOWER_NEEDLE = Buffer.from('checkpoint');
const CHECKPOINT_CAP_NEEDLE = Buffer.from('Checkpoint');
const USER_INPUT_UPPER_NEEDLE = Buffer.from('USER_INPUT');
const USER_INPUT_LOWER_NEEDLE = Buffer.from('user_input');
const QUOTED_USER_LOWER_NEEDLE = Buffer.from('"user"');
const QUOTED_USER_UPPER_NEEDLE = Buffer.from('"USER"');
const QUOTED_USER_CAP_NEEDLE = Buffer.from('"User"');
const TITLE_LOWER_NEEDLE = Buffer.from('title');
const TITLE_UPPER_NEEDLE = Buffer.from('Title');
const AGENT_NAME_CAMEL_NEEDLE = Buffer.from('agentName');
const AGENT_NAME_SNAKE_NEEDLE = Buffer.from('agent_name');
const SUMMARY_NEEDLE = Buffer.from('summary');
const UNICODE_ESCAPE_NEEDLE = Buffer.from('\\u');
const HEAD_PEEK_BYTES = 8 * 1024;
const MAX_ACTIVE_TURN_MS = 5 * 60 * 1000; // 5 minutes max active turn window for speed measurement
const MAX_CACHE_ACTIVE_TURN_MS = 10 * 60 * 1000; // 10 minutes max HOT active-turn window so aborted turns never stick at (HOT) forever while allowing >5m turns past TTL
const MIN_SPEED_DURATION_MS = 500;
const MAX_SPEED_WINDOW_SECONDS = 3600;
const DEFAULT_FALLBACK_CACHE_TTL_SECONDS = 300;
const MIN_COMPACTION_BASELINE_TOKENS = 1000;
const COMPACTION_DROP_RATIO = 0.4; // >40% context drop
const GLITCH_MIN_RETAIN_RATIO = 0.01; // ignore <1% side-call glitches
const GLITCH_MAX_TOKENS = 2_000; // cap glitch ceiling so 1M-context post-compaction turns (e.g. 5k-8k after 800k) aren't dismissed as glitches

const SAFE_ID_RE = /^[a-zA-Z0-9._-]+$/;
const BRAIN_ID_RE = /[/\\]brain[/\\]([a-zA-Z0-9._-]+)(?:[/\\]|$)/;
const AGY_LEGACY_BRAIN_RE = /[/\\]\.gemini[/\\]antigravity[/\\]brain[/\\]/;
const AGY_CLI_BRAIN_RE = /[/\\]\.gemini[/\\]antigravity-cli[/\\]brain[/\\]/;
const LOCAL_SLASH_COMMAND_RE = /^\/[a-zA-Z][a-zA-Z0-9_-]*(?:\s|$)/;
const LOCAL_COMMAND_XML_RE =
  /<(?:command-name|local-command-stdout|local-command-stderr|local-command-caveat)\b/i;
const INTERRUPT_BRACKET_LINE_RE = /^\[(?:request\s+)?interrupted(?:\s+by\s+user)?[^\]]*\]$/im;
const INTERRUPT_PLAIN_RE = /^(?:request\s+)?interrupted\s+by\s+user\b/i;

/**
 * Non-conversational metadata record types (e.g. Claude Code `attachment` logged at the exact
 * millisecond an assistant response arrives) that must NOT overwrite `prevEventMs` or resolve
 * pending active-turn steps.
 */
const NON_TIMING_META_TYPES = new Set([
  'ATTACHMENT',
  'PROGRESS',
  'QUEUE-OPERATION',
  'QUEUE_OPERATION',
  'FILE-HISTORY-DELTA',
  'FILE_HISTORY_DELTA',
  'FILE-HISTORY-SNAPSHOT',
  'FILE_HISTORY_SNAPSHOT',
  'API-REQUEST-SHAPE',
  'API_REQUEST_SHAPE',
  'SUMMARY',
  'CUSTOM-TITLE',
  'CUSTOM_TITLE',
  'AI-TITLE',
  'AI_TITLE',
  'AGENT-NAME',
  'AGENT_NAME',
]);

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
  /**
   * Per-step context window tokens derived from the last `type === 'message'` entry of
   * `usage.iterations` on multi-iteration turns (e.g. Claude `advisorModel` calls where
   * top-level `usage` sums multiple iterations ~2x). Cumulative sums keep top-level usage.
   */
  contextTokens?: number;
  /** True when `inputTokens` came from an explicitly inclusive schema (`prompt_tokens`, `usageMetadata.promptTokenCount`, `*_tokens_details.cached_tokens`, `cached_prompt_text_tokens`, `cached_tokens`, or `cached_input_tokens`). */
  inclusive?: boolean;
  /** Observed Anthropic ephemeral cache TTL hint in seconds (`3600` for 1h, `300` for 5m). */
  cacheTtlHintSeconds?: number;
}

function extractIterationContextTokens(
  usage: Record<string, unknown> | undefined,
): number | undefined {
  if (!usage || !Array.isArray(usage.iterations) || usage.iterations.length === 0) {
    return undefined;
  }
  // Scan backward to pick the LAST `type === 'message'` iteration with positive context tokens.
  for (let i = usage.iterations.length - 1; i >= 0; i -= 1) {
    const iter = usage.iterations[i];
    if (!isRecord(iter)) {
      continue;
    }
    const iterType = asString(iter.type)?.toLowerCase();
    if (iterType !== 'message') {
      continue;
    }
    const iterAnthropicInput =
      asNonNegNumber(iter.input_tokens) ?? asNonNegNumber(iter.inputTokens);
    const iterInclusivePrompt = asNonNegNumber(iter.prompt_tokens);
    const iterInput = iterAnthropicInput ?? iterInclusivePrompt ?? 0;
    const iterPromptDetails = isRecord(iter.prompt_tokens_details)
      ? iter.prompt_tokens_details
      : undefined;
    const iterInputDetails = isRecord(iter.input_tokens_details)
      ? iter.input_tokens_details
      : undefined;
    const iterAdditiveCacheRead =
      asNonNegNumber(iter.cache_read_input_tokens) ??
      asNonNegNumber(iter.cache_read_tokens) ??
      asNonNegNumber(iter.cacheReadTokens) ??
      asNonNegNumber(iter.cacheReadInputTokens);
    const iterInclusiveCacheRead =
      asNonNegNumber(iter.cached_input_tokens) ??
      asNonNegNumber(iter.cached_prompt_text_tokens) ??
      asNonNegNumber(iter.cached_tokens) ??
      asNonNegNumber(iterPromptDetails?.cached_tokens) ??
      asNonNegNumber(iterInputDetails?.cached_tokens);
    const iterCacheRead = iterAdditiveCacheRead ?? iterInclusiveCacheRead ?? 0;
    const iterCacheWrite =
      extractAnthropicCacheCreationDetails(iter).total ??
      asNonNegNumber(iter.cache_write_input_tokens) ??
      asNonNegNumber(iter.cache_write_tokens) ??
      asNonNegNumber(iter.cacheWriteTokens) ??
      asNonNegNumber(iter.cacheCreationInputTokens) ??
      0;
    const iterInclusive =
      (iterAnthropicInput === undefined && iterInclusivePrompt !== undefined) ||
      (iterAdditiveCacheRead === undefined && iterInclusiveCacheRead !== undefined);
    const iterContext = iterInclusive
      ? Math.max(iterInput, iterCacheRead + iterCacheWrite)
      : iterInput + iterCacheRead + iterCacheWrite;
    if (iterContext > 0) {
      return iterContext;
    }
  }
  return undefined;
}

function extractAcpMetaUsage(record: Record<string, unknown>): Record<string, unknown> | undefined {
  if (isRecord(record._meta) && isRecord(record._meta.usage)) {
    return record._meta.usage;
  }
  if (
    isRecord(record.update) &&
    isRecord(record.update._meta) &&
    isRecord(record.update._meta.usage)
  ) {
    return record.update._meta.usage;
  }
  if (
    isRecord(record.params) &&
    isRecord(record.params.update) &&
    isRecord(record.params.update._meta) &&
    isRecord(record.params.update._meta.usage)
  ) {
    return record.params.update._meta.usage;
  }
  return undefined;
}

function isTerminalSummaryRecordType(rawType: string): boolean {
  return rawType === 'END' || rawType === 'RESULT';
}

function extractUsage(record: Record<string, unknown>): ExtractedUsage | undefined {
  const message = isRecord(record.message) ? record.message : undefined;
  const directUsage =
    (message && isRecord(message.usage) ? message.usage : undefined) ??
    (isRecord(record.usage) ? record.usage : undefined);
  const acpMetaUsage = directUsage ? undefined : extractAcpMetaUsage(record);
  const usage = directUsage ?? acpMetaUsage;
  const usageMeta =
    (message && isRecord(message.usageMetadata) ? message.usageMetadata : undefined) ??
    (isRecord(record.usageMetadata) ? record.usageMetadata : undefined) ??
    (isRecord(record.usage_metadata) ? record.usage_metadata : undefined);
  const promptDetails =
    usage && isRecord(usage.prompt_tokens_details) ? usage.prompt_tokens_details : undefined;
  const inputDetails =
    usage && isRecord(usage.input_tokens_details) ? usage.input_tokens_details : undefined;

  const anthropicOrRawInput =
    asNonNegNumber(usage?.input_tokens) ??
    asNonNegNumber(usage?.inputTokens) ??
    asNonNegNumber(record.input_tokens) ??
    asNonNegNumber(record.inputTokens);
  const inclusivePromptInput =
    asNonNegNumber(usage?.prompt_tokens) ??
    asNonNegNumber(usageMeta?.promptTokenCount) ??
    asNonNegNumber(usageMeta?.prompt_token_count) ??
    asNonNegNumber(record.prompt_tokens);
  const inputTokens = anthropicOrRawInput ?? inclusivePromptInput;
  // Per Grok CLI `14-headless-mode.md`, ACP `_meta.usage.inputTokens` (PromptUsage) is the
  // full inclusive prompt sum, whereas headless `usage.input_tokens`/`inputTokens` are uncached.
  const fromAcpMetaInclusive =
    acpMetaUsage !== undefined &&
    (asNonNegNumber(acpMetaUsage.inputTokens) !== undefined ||
      asNonNegNumber(acpMetaUsage.input_tokens) !== undefined);

  const outputTokens =
    asNonNegNumber(usage?.output_tokens) ??
    asNonNegNumber(usage?.outputTokens) ??
    asNonNegNumber(usage?.completion_tokens) ??
    asNonNegNumber(usageMeta?.candidatesTokenCount) ??
    asNonNegNumber(usageMeta?.candidates_token_count) ??
    asNonNegNumber(record.output_tokens) ??
    asNonNegNumber(record.outputTokens) ??
    asNonNegNumber(record.completion_tokens);

  const additiveCacheRead =
    asNonNegNumber(usage?.cache_read_input_tokens) ??
    asNonNegNumber(usage?.cache_read_tokens) ??
    asNonNegNumber(usage?.cacheReadTokens) ??
    asNonNegNumber(usage?.cacheReadInputTokens) ??
    asNonNegNumber(record.cache_read_tokens) ??
    asNonNegNumber(record.cacheReadTokens) ??
    asNonNegNumber(record.cacheReadInputTokens) ??
    asNonNegNumber(record.cache_read_input_tokens);
  const inclusiveCacheRead =
    asNonNegNumber(usage?.cached_input_tokens) ??
    asNonNegNumber(usage?.cached_prompt_text_tokens) ??
    asNonNegNumber(usage?.cached_tokens) ??
    asNonNegNumber(promptDetails?.cached_tokens) ??
    asNonNegNumber(inputDetails?.cached_tokens) ??
    asNonNegNumber(usageMeta?.cachedContentTokenCount) ??
    asNonNegNumber(usageMeta?.cached_content_token_count) ??
    asNonNegNumber(record.cached_input_tokens) ??
    asNonNegNumber(record.cached_prompt_text_tokens);
  const cacheReadTokens = additiveCacheRead ?? inclusiveCacheRead;

  const usageCreation = extractAnthropicCacheCreationDetails(usage);
  const recordCreation = extractAnthropicCacheCreationDetails(record);
  const cacheWriteTokens =
    usageCreation.total ??
    asNonNegNumber(usage?.cache_write_input_tokens) ??
    asNonNegNumber(usage?.cache_write_tokens) ??
    asNonNegNumber(usage?.cacheWriteTokens) ??
    asNonNegNumber(usage?.cacheCreationInputTokens) ??
    asNonNegNumber(record.cache_write_tokens) ??
    asNonNegNumber(record.cacheWriteTokens) ??
    asNonNegNumber(record.cacheCreationInputTokens) ??
    recordCreation.total ??
    asNonNegNumber(record.cache_write_input_tokens);
  const cacheTtlHintSeconds = usageCreation.ttlHintSeconds ?? recordCreation.ttlHintSeconds;
  const explicitTotalTokens =
    asNonNegNumber(usage?.total_tokens) ??
    asNonNegNumber(usage?.totalTokens) ??
    asNonNegNumber(record.total_tokens) ??
    asNonNegNumber(record.totalTokens);

  if (
    inputTokens === undefined &&
    outputTokens === undefined &&
    cacheReadTokens === undefined &&
    cacheWriteTokens === undefined
  ) {
    return undefined;
  }

  const inclusive =
    fromAcpMetaInclusive ||
    (anthropicOrRawInput === undefined && inclusivePromptInput !== undefined) ||
    (additiveCacheRead === undefined && inclusiveCacheRead !== undefined) ||
    totalIncludesCache(
      explicitTotalTokens,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
    );

  const msgId =
    (typeof message?.id === 'string' && message.id) ||
    (typeof record.messageId === 'string' && record.messageId) ||
    (typeof record.requestId === 'string' && record.requestId) ||
    (typeof record.uuid === 'string' && record.uuid) ||
    undefined;

  const contextTokens = extractIterationContextTokens(usage);

  return {
    dedupKey: msgId,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    ...(contextTokens !== undefined ? { contextTokens } : {}),
    ...(inclusive ? { inclusive: true } : {}),
    ...(cacheTtlHintSeconds !== undefined ? { cacheTtlHintSeconds } : {}),
  };
}

function mergeMonotonicCount(
  prev: number | undefined,
  next: number | undefined,
): number | undefined {
  if (prev === undefined) return next;
  if (next === undefined) return prev;
  return Math.max(prev, next);
}

function mergeExtractedUsage(prev: ExtractedUsage, next: ExtractedUsage): ExtractedUsage {
  const mergedTtlHint =
    prev.cacheTtlHintSeconds === 3_600 || next.cacheTtlHintSeconds === 3_600
      ? 3_600
      : (next.cacheTtlHintSeconds ?? prev.cacheTtlHintSeconds);
  const contextTokens = next.contextTokens ?? prev.contextTokens;
  return {
    dedupKey: next.dedupKey ?? prev.dedupKey,
    inputTokens: mergeMonotonicCount(prev.inputTokens, next.inputTokens),
    outputTokens: mergeMonotonicCount(prev.outputTokens, next.outputTokens),
    cacheReadTokens: mergeMonotonicCount(prev.cacheReadTokens, next.cacheReadTokens),
    cacheWriteTokens: mergeMonotonicCount(prev.cacheWriteTokens, next.cacheWriteTokens),
    ...(contextTokens !== undefined ? { contextTokens } : {}),
    ...((next.inclusive ?? prev.inclusive) ? { inclusive: true } : {}),
    ...(mergedTtlHint !== undefined ? { cacheTtlHintSeconds: mergedTtlHint } : {}),
  };
}

function isUsageStepInclusive(usage: ExtractedUsage, harnessId: string): boolean {
  const inp = usage.inputTokens ?? 0;
  const cr = usage.cacheReadTokens ?? 0;
  const cw = usage.cacheWriteTokens ?? 0;
  return usage.inclusive === true || (harnessId === 'codex' && inp >= cr + cw);
}

function computeUsageStepInputTokens(usage: ExtractedUsage, harnessId: string): number {
  const inp = usage.inputTokens ?? 0;
  const cr = usage.cacheReadTokens ?? 0;
  const cw = usage.cacheWriteTokens ?? 0;
  return isUsageStepInclusive(usage, harnessId) ? Math.max(inp, cr + cw) : inp + cr + cw;
}

function computeUsageStepContextTokens(usage: ExtractedUsage, harnessId: string): number {
  if (usage.contextTokens !== undefined && usage.contextTokens > 0) {
    return usage.contextTokens;
  }
  return computeUsageStepInputTokens(usage, harnessId);
}

interface SerializedKeyedUsage {
  i?: number;
  o?: number;
  cr?: number;
  cw?: number;
  ctx?: number;
  inc?: boolean;
  ttl?: number;
}

interface SessionTurnCompactionState {
  turnCount: number;
  compactionAuto: number;
  compactionManual: number;
  compactionUnknown: number;
  compactionReclaimedTokens: number;
  prevContextTokens: number;
  latestContextTokens?: number;
  latestContextFromCompaction?: boolean;
}

interface FullSessionScanCacheEntry {
  version: 5;
  harnessId: string;
  ino?: number;
  mtimeMs?: number;
  headLen: number;
  headHash: string;
  midOffset: number;
  midLen: number;
  midHash: string;
  endLen: number;
  endHash: string;
  offset: number;
  sawUsage: boolean;
  sawPerStepUsage: boolean;
  sawMainCacheTokens: boolean;
  sumInput: number;
  sumOutput: number;
  /** Cache-inclusive input (non-cached + cache read + cache write) across ALL records, deduped. */
  allCacheTotalInput: number;
  mainCacheTotalInput: number;
  mainSumCacheRead: number;
  mainSumCacheWrite: number;
  mainRecordCount: number;
  mainInclusiveCount: number;
  turnCount: number;
  compactionAuto: number;
  compactionManual: number;
  compactionUnknown: number;
  compactionReclaimedTokens: number;
  prevContextTokens: number;
  observedCacheTtlSeconds?: number;
  lastCacheAnchorMs?: number;
  latestContextTokens?: number;
  customTitle?: string;
  aiTitle?: string;
  agentName?: string;
  summaryTitle?: string;
  recentAllKeys: Array<[string, SerializedKeyedUsage]>;
  recentMainKeys: Array<[string, SerializedKeyedUsage]>;
}

interface ExtractedSessionTitles {
  customTitle?: string;
  aiTitle?: string;
  agentName?: string;
  summaryTitle?: string;
}

interface FullSessionScanAccumulator extends ExtractedSessionTitles, SessionTurnCompactionState {
  sawUsage: boolean;
  sawPerStepUsage: boolean;
  sawMainCacheTokens: boolean;
  sumInput: number;
  sumOutput: number;
  /** Cache-inclusive input (non-cached + cache read + cache write) across ALL records, deduped. */
  allCacheTotalInput: number;
  mainCacheTotalInput: number;
  mainSumCacheRead: number;
  mainSumCacheWrite: number;
  mainRecordCount: number;
  mainInclusiveCount: number;
  observedCacheTtlSeconds?: number;
  lastCacheAnchorMs?: number;
  recentAllKeys: Map<string, ExtractedUsage>;
  recentMainKeys: Map<string, ExtractedUsage>;
}

function applyTranscriptTitleRecord(
  record: Record<string, unknown>,
  rawType: string,
  titles: ExtractedSessionTitles,
): void {
  if (rawType === 'CUSTOM-TITLE' || rawType === 'CUSTOM_TITLE') {
    const title =
      asString(record.customTitle) ?? asString(record.custom_title) ?? asString(record.title);
    if (title) {
      titles.customTitle = title;
    }
  } else if (rawType === 'AI-TITLE' || rawType === 'AI_TITLE') {
    const title = asString(record.aiTitle) ?? asString(record.ai_title) ?? asString(record.title);
    if (title) {
      titles.aiTitle = title;
    }
  } else if (rawType === 'AGENT-NAME' || rawType === 'AGENT_NAME') {
    const name = asString(record.agentName) ?? asString(record.agent_name) ?? asString(record.name);
    if (name) {
      titles.agentName = name;
    }
  } else if (rawType === 'SUMMARY') {
    const summary = asString(record.summary);
    if (summary) {
      titles.summaryTitle = summary;
    }
  }
}

function pickBestTranscriptTitle(titles: ExtractedSessionTitles): string | undefined {
  return titles.customTitle ?? titles.aiTitle ?? titles.agentName ?? titles.summaryTitle;
}

function lineMayContainRelevantRecord(lineBuf: Buffer): boolean {
  return (
    lineBuf.includes(TOKEN_LOWER_NEEDLE) ||
    lineBuf.includes(TOKEN_UPPER_NEEDLE) ||
    lineBuf.includes(COMPACT_LOWER_NEEDLE) ||
    lineBuf.includes(COMPACT_UPPER_NEEDLE) ||
    lineBuf.includes(COMPACT_CAP_NEEDLE) ||
    lineBuf.includes(CHECKPOINT_UPPER_NEEDLE) ||
    lineBuf.includes(CHECKPOINT_LOWER_NEEDLE) ||
    lineBuf.includes(CHECKPOINT_CAP_NEEDLE) ||
    lineBuf.includes(USER_INPUT_UPPER_NEEDLE) ||
    lineBuf.includes(USER_INPUT_LOWER_NEEDLE) ||
    lineBuf.includes(QUOTED_USER_LOWER_NEEDLE) ||
    lineBuf.includes(QUOTED_USER_UPPER_NEEDLE) ||
    lineBuf.includes(QUOTED_USER_CAP_NEEDLE) ||
    lineBuf.includes(TITLE_LOWER_NEEDLE) ||
    lineBuf.includes(TITLE_UPPER_NEEDLE) ||
    lineBuf.includes(AGENT_NAME_CAMEL_NEEDLE) ||
    lineBuf.includes(AGENT_NAME_SNAKE_NEEDLE) ||
    lineBuf.includes(SUMMARY_NEEDLE) ||
    lineBuf.includes(UNICODE_ESCAPE_NEEDLE)
  );
}

const FAST_PATH_BAIL_KEYS = new Set([
  'subtype',
  'usage',
  'usageMetadata',
  'usage_metadata',
  '_meta',
  'update',
  'params',
  'payload',
  'compactMetadata',
  'compact_metadata',
  'cache_creation',
  'customTitle',
  'custom_title',
  'aiTitle',
  'ai_title',
  'agentName',
  'agent_name',
  'summary',
]);

const FAST_PATH_BAIL_TYPES = new Set([
  'CHECKPOINT',
  'COMPACTED',
  'EVENT_MSG',
  'SYSTEM',
  'CUSTOM-TITLE',
  'CUSTOM_TITLE',
  'AI-TITLE',
  'AI_TITLE',
  'AGENT-NAME',
  'AGENT_NAME',
  'SUMMARY',
]);

function skipJsonWs(buf: Buffer, pos: number, end: number): number {
  while (pos < end) {
    const b = buf[pos]!;
    if (b === 0x20 || b === 0x09 || b === 0x0d || b === 0x0a) {
      pos += 1;
    } else {
      break;
    }
  }
  return pos;
}

function skipJsonString(buf: Buffer, pos: number, end: number): number {
  if (pos >= end || buf[pos] !== 0x22) {
    return -1;
  }
  let i = pos + 1;
  while (i < end) {
    const quoteIdx = buf.indexOf(0x22, i);
    if (quoteIdx === -1 || quoteIdx >= end) {
      return -1;
    }
    let backslashes = 0;
    let k = quoteIdx - 1;
    while (k > pos && buf[k] === 0x5c) {
      backslashes += 1;
      k -= 1;
    }
    if ((backslashes & 1) === 0) {
      return quoteIdx + 1;
    }
    i = quoteIdx + 1;
  }
  return -1;
}

function isJsonValueDelimiter(b: number): boolean {
  return (
    b === 0x2c || b === 0x7d || b === 0x5d || b === 0x20 || b === 0x09 || b === 0x0d || b === 0x0a
  );
}

function skipJsonPrimitive(buf: Buffer, pos: number, end: number): number {
  const first = buf[pos]!;
  if (
    first === 0x74 &&
    pos + 4 <= end &&
    buf[pos + 1] === 0x72 &&
    buf[pos + 2] === 0x75 &&
    buf[pos + 3] === 0x65 &&
    (pos + 4 === end || isJsonValueDelimiter(buf[pos + 4]!))
  ) {
    return pos + 4;
  }
  if (
    first === 0x66 &&
    pos + 5 <= end &&
    buf[pos + 1] === 0x61 &&
    buf[pos + 2] === 0x6c &&
    buf[pos + 3] === 0x73 &&
    buf[pos + 4] === 0x65 &&
    (pos + 5 === end || isJsonValueDelimiter(buf[pos + 5]!))
  ) {
    return pos + 5;
  }
  if (
    first === 0x6e &&
    pos + 4 <= end &&
    buf[pos + 1] === 0x75 &&
    buf[pos + 2] === 0x6c &&
    buf[pos + 3] === 0x6c &&
    (pos + 4 === end || isJsonValueDelimiter(buf[pos + 4]!))
  ) {
    return pos + 4;
  }
  // RFC 8259 number: -?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?
  let i = pos;
  if (buf[i] === 0x2d) {
    i += 1;
    if (i >= end) {
      return -1;
    }
  }
  const intStart = buf[i]!;
  if (intStart === 0x30) {
    i += 1;
  } else if (intStart >= 0x31 && intStart <= 0x39) {
    i += 1;
    while (i < end && buf[i]! >= 0x30 && buf[i]! <= 0x39) {
      i += 1;
    }
  } else {
    return -1;
  }
  if (i < end && buf[i] === 0x2e) {
    i += 1;
    const fracStart = i;
    while (i < end && buf[i]! >= 0x30 && buf[i]! <= 0x39) {
      i += 1;
    }
    if (i === fracStart) {
      return -1;
    }
  }
  if (i < end && (buf[i] === 0x65 || buf[i] === 0x45)) {
    i += 1;
    if (i < end && (buf[i] === 0x2b || buf[i] === 0x2d)) {
      i += 1;
    }
    const expStart = i;
    while (i < end && buf[i]! >= 0x30 && buf[i]! <= 0x39) {
      i += 1;
    }
    if (i === expStart) {
      return -1;
    }
  }
  return i === end || isJsonValueDelimiter(buf[i]!) ? i : -1;
}

function skipJsonValue(buf: Buffer, pos: number, end: number): number {
  pos = skipJsonWs(buf, pos, end);
  if (pos >= end) {
    return -1;
  }
  const first = buf[pos]!;
  if (first === 0x22) {
    return skipJsonString(buf, pos, end);
  }
  if (first === 0x7b || first === 0x5b) {
    let depth = 1;
    let i = pos + 1;
    while (i < end && depth > 0) {
      const b = buf[i]!;
      if (b === 0x22) {
        const next = skipJsonString(buf, i, end);
        if (next === -1) {
          return -1;
        }
        i = next;
        continue;
      }
      if (b === 0x7b || b === 0x5b) {
        depth += 1;
      } else if (b === 0x7d || b === 0x5d) {
        depth -= 1;
      }
      i += 1;
    }
    return depth === 0 ? i : -1;
  }
  return skipJsonPrimitive(buf, pos, end);
}

function readPlainAsciiJsonString(
  buf: Buffer,
  pos: number,
  end: number,
  maxLen: number,
): { value: string; nextPos: number } | null {
  if (pos >= end || buf[pos] !== 0x22) {
    return null;
  }
  const limit = Math.min(end, pos + 1 + maxLen + 1);
  for (let i = pos + 1; i < limit; i += 1) {
    const b = buf[i]!;
    if (b < 0x20 || b === 0x5c || b >= 0x80) {
      return null;
    }
    if (b === 0x22) {
      return { value: buf.toString('ascii', pos + 1, i), nextPos: i + 1 };
    }
  }
  return null;
}

function readJsonBoolean(
  buf: Buffer,
  pos: number,
  end: number,
): { value: boolean; nextPos: number } | null {
  pos = skipJsonWs(buf, pos, end);
  if (
    pos + 4 <= end &&
    buf[pos] === 0x74 &&
    buf[pos + 1] === 0x72 &&
    buf[pos + 2] === 0x75 &&
    buf[pos + 3] === 0x65
  ) {
    return { value: true, nextPos: pos + 4 };
  }
  if (
    pos + 5 <= end &&
    buf[pos] === 0x66 &&
    buf[pos + 1] === 0x61 &&
    buf[pos + 2] === 0x6c &&
    buf[pos + 3] === 0x73 &&
    buf[pos + 4] === 0x65
  ) {
    return { value: false, nextPos: pos + 5 };
  }
  return null;
}

function inspectMessageObjectForFastPath(
  buf: Buffer,
  pos: number,
  end: number,
): { msgRole?: string; nextPos: number } | null {
  if (pos >= end || buf[pos] !== 0x7b) {
    return null;
  }
  pos = skipJsonWs(buf, pos + 1, end);
  if (pos >= end) {
    return null;
  }
  if (buf[pos] === 0x7d) {
    return { nextPos: pos + 1 };
  }
  let msgRole: string | undefined;
  while (pos < end) {
    const keyRes = readPlainAsciiJsonString(buf, pos, end, 64);
    if (!keyRes) {
      return null;
    }
    const key = keyRes.value;
    pos = skipJsonWs(buf, keyRes.nextPos, end);
    if (pos >= end || buf[pos] !== 0x3a) {
      return null;
    }
    pos = skipJsonWs(buf, pos + 1, end);
    if (
      key === 'usage' ||
      key === 'usageMetadata' ||
      key === 'usage_metadata' ||
      key.includes('token') ||
      key.includes('Token')
    ) {
      return null;
    }
    if (key === 'role') {
      const roleRes = readPlainAsciiJsonString(buf, pos, end, 32);
      if (!roleRes) {
        return null;
      }
      msgRole = roleRes.value;
      pos = roleRes.nextPos;
    } else {
      const next = skipJsonValue(buf, pos, end);
      if (next === -1) {
        return null;
      }
      pos = next;
    }
    pos = skipJsonWs(buf, pos, end);
    if (pos >= end) {
      return null;
    }
    const sep = buf[pos]!;
    if (sep === 0x7d) {
      return { msgRole, nextPos: pos + 1 };
    }
    if (sep === 0x2c) {
      pos = skipJsonWs(buf, pos + 1, end);
      if (pos >= end || buf[pos] !== 0x22) {
        return null;
      }
      continue;
    }
    return null;
  }
  return null;
}

/**
 * Zero-allocation top-level JSON byte scanner for large lines (>= 4 KiB), such as Claude
 * `user` `tool_result` and `api-request-blob` records (often 50 KiB–5 MiB each, totaling
 * 100+ MiB in long sessions). Uses SIMD `Buffer.indexOf` to skip huge string payloads while
 * remaining JSON-grammar exact; bails out (`null`) to full `JSON.parse` on any usage,
 * compaction, title, escaped key, or unexpected shape.
 */
function tryFastClassifyLargeLine(lineBuf: Buffer): 'skip' | 'user-turn' | null {
  const end = lineBuf.length;
  let pos = skipJsonWs(lineBuf, 0, end);
  if (
    pos + 3 <= end &&
    lineBuf[pos] === 0xef &&
    lineBuf[pos + 1] === 0xbb &&
    lineBuf[pos + 2] === 0xbf
  ) {
    pos = skipJsonWs(lineBuf, pos + 3, end);
  }
  if (pos >= end) {
    return 'skip';
  }
  if (lineBuf[pos] !== 0x7b) {
    return lineBuf[pos]! >= 0x80 ? null : 'skip';
  }
  pos = skipJsonWs(lineBuf, pos + 1, end);
  if (pos >= end) {
    return null;
  }
  if (lineBuf[pos] === 0x7d) {
    return skipJsonWs(lineBuf, pos + 1, end) === end ? 'skip' : null;
  }

  let typeVal: string | undefined;
  let topRole: string | undefined;
  let msgRole: string | undefined;
  let isSidechainCamel = false;
  let isSidechainSnake = false;
  let isApiErrorCamel = false;
  let isApiErrorSnake = false;
  let isMetaCamel = false;
  let isMetaSnake = false;
  let isCompactSummaryCamel = false;
  let isCompactSummarySnake = false;
  let isVisibleOnlyCamel = false;
  let isVisibleOnlySnake = false;

  while (pos < end) {
    const keyRes = readPlainAsciiJsonString(lineBuf, pos, end, 64);
    if (!keyRes) {
      return null;
    }
    const key = keyRes.value;
    if (FAST_PATH_BAIL_KEYS.has(key) || key.includes('token') || key.includes('Token')) {
      return null;
    }
    pos = skipJsonWs(lineBuf, keyRes.nextPos, end);
    if (pos >= end || lineBuf[pos] !== 0x3a) {
      return null;
    }
    pos = skipJsonWs(lineBuf, pos + 1, end);

    if (key === 'type') {
      const valRes = readPlainAsciiJsonString(lineBuf, pos, end, 64);
      if (!valRes) {
        return null;
      }
      typeVal = valRes.value;
      pos = valRes.nextPos;
    } else if (key === 'role') {
      const valRes = readPlainAsciiJsonString(lineBuf, pos, end, 32);
      if (!valRes) {
        return null;
      }
      topRole = valRes.value;
      pos = valRes.nextPos;
    } else if (key === 'isSidechain') {
      const bRes = readJsonBoolean(lineBuf, pos, end);
      if (!bRes) return null;
      isSidechainCamel = bRes.value;
      pos = bRes.nextPos;
    } else if (key === 'is_sidechain') {
      const bRes = readJsonBoolean(lineBuf, pos, end);
      if (!bRes) return null;
      isSidechainSnake = bRes.value;
      pos = bRes.nextPos;
    } else if (key === 'isApiErrorMessage') {
      const bRes = readJsonBoolean(lineBuf, pos, end);
      if (!bRes) return null;
      isApiErrorCamel = bRes.value;
      pos = bRes.nextPos;
    } else if (key === 'is_api_error_message') {
      const bRes = readJsonBoolean(lineBuf, pos, end);
      if (!bRes) return null;
      isApiErrorSnake = bRes.value;
      pos = bRes.nextPos;
    } else if (key === 'isMeta') {
      const bRes = readJsonBoolean(lineBuf, pos, end);
      if (!bRes) return null;
      isMetaCamel = bRes.value;
      pos = bRes.nextPos;
    } else if (key === 'is_meta') {
      const bRes = readJsonBoolean(lineBuf, pos, end);
      if (!bRes) return null;
      isMetaSnake = bRes.value;
      pos = bRes.nextPos;
    } else if (key === 'isCompactSummary') {
      const bRes = readJsonBoolean(lineBuf, pos, end);
      if (!bRes) return null;
      isCompactSummaryCamel = bRes.value;
      pos = bRes.nextPos;
    } else if (key === 'is_compact_summary') {
      const bRes = readJsonBoolean(lineBuf, pos, end);
      if (!bRes) return null;
      isCompactSummarySnake = bRes.value;
      pos = bRes.nextPos;
    } else if (key === 'isVisibleInTranscriptOnly') {
      const bRes = readJsonBoolean(lineBuf, pos, end);
      if (!bRes) return null;
      isVisibleOnlyCamel = bRes.value;
      pos = bRes.nextPos;
    } else if (key === 'is_visible_in_transcript_only') {
      const bRes = readJsonBoolean(lineBuf, pos, end);
      if (!bRes) return null;
      isVisibleOnlySnake = bRes.value;
      pos = bRes.nextPos;
    } else if (key === 'message' && pos < end && lineBuf[pos] === 0x7b) {
      const msgRes = inspectMessageObjectForFastPath(lineBuf, pos, end);
      if (!msgRes) {
        return null;
      }
      msgRole = msgRes.msgRole;
      pos = msgRes.nextPos;
    } else {
      const next = skipJsonValue(lineBuf, pos, end);
      if (next === -1) {
        return null;
      }
      pos = next;
    }

    pos = skipJsonWs(lineBuf, pos, end);
    if (pos >= end) {
      return null;
    }
    const sep = lineBuf[pos]!;
    if (sep === 0x7d) {
      pos = skipJsonWs(lineBuf, pos + 1, end);
      if (pos !== end) {
        return null;
      }
      break;
    }
    if (sep === 0x2c) {
      pos = skipJsonWs(lineBuf, pos + 1, end);
      if (pos >= end || lineBuf[pos] !== 0x22) {
        return null;
      }
      continue;
    }
    return null;
  }

  if (isApiErrorCamel || isApiErrorSnake) {
    return 'skip';
  }
  const rawType = (typeVal?.trim() ?? '').toUpperCase();
  if (FAST_PATH_BAIL_TYPES.has(rawType) || rawType.includes('COMPACT')) {
    return null;
  }
  const effectiveRole = (topRole?.trim() || msgRole?.trim() || '').toLowerCase();
  if (!isUserTurnRecord(rawType, effectiveRole)) {
    return 'skip';
  }
  const isSidechain = isSidechainCamel || isSidechainSnake;
  const isSyntheticMeta =
    isMetaCamel ||
    isMetaSnake ||
    isCompactSummaryCamel ||
    isCompactSummarySnake ||
    isVisibleOnlyCamel ||
    isVisibleOnlySnake;
  return !isSidechain && !isSyntheticMeta ? 'user-turn' : 'skip';
}

function serializeKeyedUsage(usage: ExtractedUsage): SerializedKeyedUsage {
  return {
    ...(usage.inputTokens !== undefined ? { i: usage.inputTokens } : {}),
    ...(usage.outputTokens !== undefined ? { o: usage.outputTokens } : {}),
    ...(usage.cacheReadTokens !== undefined ? { cr: usage.cacheReadTokens } : {}),
    ...(usage.cacheWriteTokens !== undefined ? { cw: usage.cacheWriteTokens } : {}),
    ...(usage.contextTokens !== undefined ? { ctx: usage.contextTokens } : {}),
    ...(usage.inclusive ? { inc: true } : {}),
    ...(usage.cacheTtlHintSeconds !== undefined ? { ttl: usage.cacheTtlHintSeconds } : {}),
  };
}

function deserializeKeyedUsage(key: string, raw: unknown): ExtractedUsage | null {
  if (!isRecord(raw)) {
    return null;
  }
  const inputTokens = asNonNegNumber(raw.i);
  const outputTokens = asNonNegNumber(raw.o);
  const cacheReadTokens = asNonNegNumber(raw.cr);
  const cacheWriteTokens = asNonNegNumber(raw.cw);
  const contextTokens = asNonNegNumber(raw.ctx);
  const inclusive = raw.inc === true;
  const cacheTtlHintSeconds = asNonNegNumber(raw.ttl);
  return {
    dedupKey: key,
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(contextTokens !== undefined ? { contextTokens } : {}),
    ...(inclusive ? { inclusive: true } : {}),
    ...(cacheTtlHintSeconds !== undefined ? { cacheTtlHintSeconds } : {}),
  };
}

function deserializeKeyMap(raw: unknown): Map<string, ExtractedUsage> | null {
  if (!Array.isArray(raw)) {
    return null;
  }
  const map = new Map<string, ExtractedUsage>();
  for (const item of raw) {
    if (!Array.isArray(item) || item.length !== 2 || typeof item[0] !== 'string' || !item[0]) {
      return null;
    }
    const usage = deserializeKeyedUsage(item[0], item[1]);
    if (!usage) {
      return null;
    }
    map.set(item[0], usage);
  }
  return map;
}

function serializeKeyMap(map: Map<string, ExtractedUsage>): Array<[string, SerializedKeyedUsage]> {
  const out: Array<[string, SerializedKeyedUsage]> = [];
  for (const [key, usage] of map.entries()) {
    out.push([key, serializeKeyedUsage(usage)]);
  }
  return out;
}

function createEmptyFullSessionAccumulator(): FullSessionScanAccumulator {
  return {
    sawUsage: false,
    sawPerStepUsage: false,
    sawMainCacheTokens: false,
    sumInput: 0,
    sumOutput: 0,
    allCacheTotalInput: 0,
    mainCacheTotalInput: 0,
    mainSumCacheRead: 0,
    mainSumCacheWrite: 0,
    mainRecordCount: 0,
    mainInclusiveCount: 0,
    turnCount: 0,
    compactionAuto: 0,
    compactionManual: 0,
    compactionUnknown: 0,
    compactionReclaimedTokens: 0,
    prevContextTokens: 0,
    recentAllKeys: new Map<string, ExtractedUsage>(),
    recentMainKeys: new Map<string, ExtractedUsage>(),
  };
}

function applyAllUsageToAccumulator(
  state: FullSessionScanAccumulator,
  usage: ExtractedUsage,
  harnessId: string,
): void {
  state.sawUsage = true;
  if (usage.dedupKey) {
    const prev = state.recentAllKeys.get(usage.dedupKey);
    if (prev) {
      state.sumInput -= prev.inputTokens ?? 0;
      state.sumOutput -= prev.outputTokens ?? 0;
      state.allCacheTotalInput -= computeUsageStepInputTokens(prev, harnessId);
      const merged = mergeExtractedUsage(prev, usage);
      state.sumInput += merged.inputTokens ?? 0;
      state.sumOutput += merged.outputTokens ?? 0;
      state.allCacheTotalInput += computeUsageStepInputTokens(merged, harnessId);
      state.recentAllKeys.delete(usage.dedupKey);
      state.recentAllKeys.set(usage.dedupKey, merged);
    } else {
      state.sumInput += usage.inputTokens ?? 0;
      state.sumOutput += usage.outputTokens ?? 0;
      state.allCacheTotalInput += computeUsageStepInputTokens(usage, harnessId);
      state.recentAllKeys.set(usage.dedupKey, usage);
      if (state.recentAllKeys.size > SESSION_SCAN_MAX_RECENT_KEYS) {
        const oldest = state.recentAllKeys.keys().next().value;
        if (oldest !== undefined) {
          state.recentAllKeys.delete(oldest);
        }
      }
    }
  } else {
    state.sumInput += usage.inputTokens ?? 0;
    state.sumOutput += usage.outputTokens ?? 0;
    state.allCacheTotalInput += computeUsageStepInputTokens(usage, harnessId);
  }
}

function applyMainUsageToAccumulator(
  state: FullSessionScanAccumulator,
  usage: ExtractedUsage,
  harnessId: string,
): ExtractedUsage {
  if (usage.cacheReadTokens !== undefined || usage.cacheWriteTokens !== undefined) {
    state.sawMainCacheTokens = true;
  }
  let merged: ExtractedUsage;
  if (usage.dedupKey) {
    const prev = state.recentMainKeys.get(usage.dedupKey);
    if (prev) {
      state.mainCacheTotalInput -= computeUsageStepInputTokens(prev, harnessId);
      state.mainSumCacheRead -= prev.cacheReadTokens ?? 0;
      state.mainSumCacheWrite -= prev.cacheWriteTokens ?? 0;
      if (isUsageStepInclusive(prev, harnessId)) {
        state.mainInclusiveCount -= 1;
      }
      merged = mergeExtractedUsage(prev, usage);
      state.mainCacheTotalInput += computeUsageStepInputTokens(merged, harnessId);
      state.mainSumCacheRead += merged.cacheReadTokens ?? 0;
      state.mainSumCacheWrite += merged.cacheWriteTokens ?? 0;
      if (isUsageStepInclusive(merged, harnessId)) {
        state.mainInclusiveCount += 1;
      }
      state.recentMainKeys.delete(usage.dedupKey);
      state.recentMainKeys.set(usage.dedupKey, merged);
    } else {
      merged = usage;
      state.mainCacheTotalInput += computeUsageStepInputTokens(merged, harnessId);
      state.mainSumCacheRead += merged.cacheReadTokens ?? 0;
      state.mainSumCacheWrite += merged.cacheWriteTokens ?? 0;
      state.mainRecordCount += 1;
      if (isUsageStepInclusive(merged, harnessId)) {
        state.mainInclusiveCount += 1;
      }
      state.recentMainKeys.set(usage.dedupKey, merged);
      if (state.recentMainKeys.size > SESSION_SCAN_MAX_RECENT_KEYS) {
        const oldest = state.recentMainKeys.keys().next().value;
        if (oldest !== undefined) {
          state.recentMainKeys.delete(oldest);
        }
      }
    }
  } else {
    merged = usage;
    state.mainCacheTotalInput += computeUsageStepInputTokens(merged, harnessId);
    state.mainSumCacheRead += merged.cacheReadTokens ?? 0;
    state.mainSumCacheWrite += merged.cacheWriteTokens ?? 0;
    state.mainRecordCount += 1;
    if (isUsageStepInclusive(merged, harnessId)) {
      state.mainInclusiveCount += 1;
    }
  }
  if (merged.cacheTtlHintSeconds !== undefined) {
    state.observedCacheTtlSeconds = merged.cacheTtlHintSeconds;
  }
  return merged;
}

function asNonNegInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined;
}

function isUserTurnRecord(rawType: string, msgRole: string): boolean {
  return (
    rawType === 'USER_INPUT' ||
    rawType === 'USER' ||
    (!rawType && msgRole === 'user') ||
    (rawType === 'MESSAGE' && msgRole === 'user')
  );
}

function isMicrocompactName(value: string): boolean {
  const lower = value.toLowerCase();
  return (
    lower.includes('microcompact') ||
    lower.includes('micro_compact') ||
    lower.includes('micro-compact')
  );
}

function detectExplicitCompaction(
  record: Record<string, unknown>,
  rawType: string,
  rawSubtype: string,
  isSidechain: boolean,
): { isExplicit: boolean; compactMeta?: Record<string, unknown> } {
  if (isSidechain) {
    return { isExplicit: false };
  }
  if (isMicrocompactName(rawType) || isMicrocompactName(rawSubtype)) {
    return { isExplicit: false };
  }
  const payload = isRecord(record.payload) ? record.payload : undefined;
  const payloadType = (asString(payload?.type) ?? '').toLowerCase();
  if (payloadType && isMicrocompactName(payloadType)) {
    return { isExplicit: false };
  }

  const compactMeta =
    (isRecord(record.compactMetadata) ? record.compactMetadata : undefined) ??
    (isRecord(record.compact_metadata) ? record.compact_metadata : undefined) ??
    (payload && isRecord(payload.compactMetadata) ? payload.compactMetadata : undefined) ??
    (payload && isRecord(payload.compact_metadata) ? payload.compact_metadata : undefined);

  const isCodexCompacted =
    rawType === 'COMPACTED' || (rawType === 'EVENT_MSG' && payloadType === 'context_compacted');

  const isExplicit =
    rawType === 'CHECKPOINT' ||
    isCodexCompacted ||
    rawSubtype === 'compact_boundary' ||
    rawType.includes('COMPACT') ||
    rawSubtype.includes('compact') ||
    (rawType === 'SYSTEM' && compactMeta !== undefined);

  if (!isExplicit) {
    return { isExplicit: false };
  }
  return {
    isExplicit: true,
    compactMeta: compactMeta ?? (isCodexCompacted ? payload : undefined),
  };
}

function applyExplicitCompactionToState(
  state: SessionTurnCompactionState,
  record: Record<string, unknown>,
  compactMeta: Record<string, unknown> | undefined,
): void {
  const compaction = extractCompactionMetadata(record, compactMeta);
  if (compaction.trigger === 'auto') {
    state.compactionAuto += 1;
  } else if (compaction.trigger === 'manual') {
    state.compactionManual += 1;
  } else {
    state.compactionUnknown += 1;
  }
  state.compactionReclaimedTokens += compaction.reclaimedTokens;
  state.prevContextTokens = 0;
  // Always update `latestContextTokens` on explicit compaction (clearing it to `undefined`
  // when `postTokens` is omitted) so stale pre-compaction context never persists.
  state.latestContextTokens = compaction.postTokens;
  state.latestContextFromCompaction = true;
}

function isTinyContextGlitch(stepContext: number, baselineContext: number): boolean {
  if (baselineContext < MIN_COMPACTION_BASELINE_TOKENS) {
    return false;
  }
  const glitchThreshold = Math.min(baselineContext * GLITCH_MIN_RETAIN_RATIO, GLITCH_MAX_TOKENS);
  return stepContext < glitchThreshold;
}

function applyMainStepContextToState(
  state: SessionTurnCompactionState,
  mergedMainUsage: ExtractedUsage,
  harnessId: string,
  isExplicitCompaction: boolean,
): void {
  // Explicit compaction records (e.g. AGY `CHECKPOINT`) carry pre-compaction summarizer usage.
  // Their tokens still count toward cumulative session totals, but MUST NOT overwrite the cleared
  // post-compaction `latestContextTokens` or re-arm `prevContextTokens`.
  if (isExplicitCompaction) {
    return;
  }
  const mainStepContext = computeUsageStepContextTokens(mergedMainUsage, harnessId);
  if (mainStepContext <= 0) {
    return;
  }
  const baselineContext =
    state.prevContextTokens >= MIN_COMPACTION_BASELINE_TOKENS
      ? state.prevContextTokens
      : state.latestContextTokens !== undefined &&
          state.latestContextTokens >= MIN_COMPACTION_BASELINE_TOKENS
        ? state.latestContextTokens
        : 0;
  if (isTinyContextGlitch(mainStepContext, baselineContext)) {
    return;
  }
  state.latestContextTokens = mainStepContext;
  state.latestContextFromCompaction = false;

  // Context-drop compaction heuristic: >40% drop, ignoring tiny side-call glitches
  if (state.prevContextTokens >= MIN_COMPACTION_BASELINE_TOKENS) {
    const retainRatio = mainStepContext / state.prevContextTokens;
    if (retainRatio < 1 - COMPACTION_DROP_RATIO) {
      state.compactionUnknown += 1;
    }
  }
  state.prevContextTokens = mainStepContext;
}

function processFullSessionLine(
  lineBuf: Buffer,
  state: FullSessionScanAccumulator,
  harnessId: string,
): void {
  if (lineBuf.length < 2 || !lineMayContainRelevantRecord(lineBuf)) {
    return;
  }
  if (lineBuf.length >= LARGE_LINE_FAST_PATH_BYTES) {
    const fast = tryFastClassifyLargeLine(lineBuf);
    if (fast === 'skip') {
      return;
    }
    if (fast === 'user-turn') {
      state.turnCount += 1;
      return;
    }
  }
  const trimmed = lineBuf.toString('utf8').trim();
  if (!trimmed || trimmed[0] !== '{') {
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (!isRecord(parsed) || isApiErrorRecord(parsed)) {
    return;
  }
  const rawType = (asString(parsed.type) ?? '').toUpperCase();
  const rawSubtype = (asString(parsed.subtype) ?? '').toLowerCase();
  const isSidechain = isSidechainRecord(parsed);
  const msgRole = extractMessageRole(parsed);
  const isUserRecord = isUserTurnRecord(rawType, msgRole);
  const isSyntheticMetaUser = isUserRecord && isSyntheticMetaUserRecord(parsed);

  if (!isSidechain) {
    applyTranscriptTitleRecord(parsed, rawType, state);
  }
  if (isUserRecord && !isSidechain && !isSyntheticMetaUser) {
    state.turnCount += 1;
  }

  const { isExplicit: isExplicitCompaction, compactMeta } = detectExplicitCompaction(
    parsed,
    rawType,
    rawSubtype,
    isSidechain,
  );
  if (isExplicitCompaction) {
    applyExplicitCompactionToState(state, parsed, compactMeta);
  }

  const usage = extractUsage(parsed);
  if (!usage) {
    return;
  }
  const isSummaryRecord = isTerminalSummaryRecordType(rawType);
  if (isSummaryRecord) {
    if (state.sawPerStepUsage) {
      return;
    }
  } else {
    state.sawPerStepUsage = true;
  }
  applyAllUsageToAccumulator(state, usage, harnessId);
  if (!isSidechain) {
    const merged = applyMainUsageToAccumulator(state, usage, harnessId);
    if (!isSummaryRecord) {
      applyMainStepContextToState(state, merged, harnessId, isExplicitCompaction);
    }
    const ts = extractTimestampMs(parsed);
    if (
      ts !== undefined &&
      !isUserRecord &&
      !isExplicitCompaction &&
      ((merged.cacheReadTokens ?? 0) > 0 || (merged.cacheWriteTokens ?? 0) > 0) &&
      (state.lastCacheAnchorMs === undefined || ts > state.lastCacheAnchorMs)
    ) {
      state.lastCacheAnchorMs = ts;
    }
  }
}

export function isPastDeadline(deadlineMs?: number): boolean {
  return (
    typeof deadlineMs === 'number' && Number.isFinite(deadlineMs) && performance.now() >= deadlineMs
  );
}

interface DeadlineTracker {
  readonly deadlineMs?: number;
  exceeded: boolean;
}

function createDeadlineTracker(deadlineMs?: number): DeadlineTracker {
  return {
    ...(typeof deadlineMs === 'number' && Number.isFinite(deadlineMs) ? { deadlineMs } : {}),
    exceeded: false,
  };
}

function checkDeadline(tracker: DeadlineTracker): boolean {
  if (tracker.exceeded) {
    return true;
  }
  if (isPastDeadline(tracker.deadlineMs)) {
    tracker.exceeded = true;
    return true;
  }
  return false;
}

async function hashFileSlice(
  handle: fs.FileHandle,
  offset: number,
  length: number,
  deadline?: DeadlineTracker,
): Promise<string | null> {
  if (offset < 0 || length <= 0 || (deadline && checkDeadline(deadline))) {
    return null;
  }
  const buf = Buffer.allocUnsafe(length);
  let filled = 0;
  while (filled < length) {
    if (deadline && checkDeadline(deadline)) {
      return null;
    }
    const { bytesRead } = await handle.read(buf, filled, length - filled, offset + filled);
    if (bytesRead <= 0) {
      return null;
    }
    filled += bytesRead;
  }
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/**
 * Attempt to resume an incremental v5 full-session transcript scan from the on-disk cache.
 *
 * Validates cache schema version (`5`), `harnessId`, integer byte bounds (`0 < offset <= stat.size`),
 * file inode (`ino`), same-size `mtimeMs` stability (`<= 0.5ms`), accumulator/turn/compaction/dedup-map
 * integrity, and 3-region SHA-256 content hashes (`head`, `mid`, and `end` slices within `[0, offset)`).
 * Returns `null` on any mismatch so truncated, rotated, or rewritten transcripts trigger a full rescan.
 */
async function tryResumeFullSessionCache(
  handle: fs.FileHandle,
  resolvedPath: string,
  stat: fsSync.Stats,
  harnessId: string,
  cacheOpts: { cacheDir?: string; now: number },
  deadline?: DeadlineTracker,
): Promise<{ state: FullSessionScanAccumulator; offset: number } | null> {
  if (deadline && checkDeadline(deadline)) {
    return null;
  }
  const cached = readCache<FullSessionScanCacheEntry>(
    SESSION_SCAN_CACHE_NAMESPACE,
    resolvedPath,
    SESSION_SCAN_CACHE_TTL_MS,
    cacheOpts,
  );
  if (deadline && checkDeadline(deadline)) {
    return null;
  }
  if (!cached || typeof cached !== 'object' || cached.version !== 5) {
    return null;
  }
  if (
    cached.harnessId !== harnessId ||
    typeof cached.offset !== 'number' ||
    !Number.isInteger(cached.offset) ||
    cached.offset <= 0 ||
    cached.offset > stat.size ||
    typeof cached.headLen !== 'number' ||
    !Number.isInteger(cached.headLen) ||
    cached.headLen <= 0 ||
    cached.headLen > cached.offset ||
    typeof cached.midOffset !== 'number' ||
    !Number.isInteger(cached.midOffset) ||
    cached.midOffset < 0 ||
    typeof cached.midLen !== 'number' ||
    !Number.isInteger(cached.midLen) ||
    cached.midLen <= 0 ||
    cached.midOffset + cached.midLen > cached.offset ||
    typeof cached.endLen !== 'number' ||
    !Number.isInteger(cached.endLen) ||
    cached.endLen <= 0 ||
    cached.endLen > cached.offset ||
    typeof cached.headHash !== 'string' ||
    typeof cached.midHash !== 'string' ||
    typeof cached.endHash !== 'string'
  ) {
    return null;
  }
  if (cached.ino !== undefined && cached.ino > 0 && stat.ino > 0 && cached.ino !== stat.ino) {
    return null;
  }
  if (
    stat.size === cached.offset &&
    typeof cached.mtimeMs === 'number' &&
    Number.isFinite(cached.mtimeMs) &&
    Number.isFinite(stat.mtimeMs) &&
    Math.abs(stat.mtimeMs - cached.mtimeMs) > 0.5
  ) {
    return null;
  }
  const sumInput = asNonNegNumber(cached.sumInput);
  const sumOutput = asNonNegNumber(cached.sumOutput);
  const allCacheTotalInput = asNonNegNumber(cached.allCacheTotalInput);
  const mainCacheTotalInput = asNonNegNumber(cached.mainCacheTotalInput);
  const mainSumCacheRead = asNonNegNumber(cached.mainSumCacheRead);
  const mainSumCacheWrite = asNonNegNumber(cached.mainSumCacheWrite);
  const mainRecordCount = asNonNegNumber(cached.mainRecordCount);
  const mainInclusiveCount = asNonNegNumber(cached.mainInclusiveCount);
  const turnCount = asNonNegInt(cached.turnCount);
  const compactionAuto = asNonNegInt(cached.compactionAuto);
  const compactionManual = asNonNegInt(cached.compactionManual);
  const compactionUnknown = asNonNegInt(cached.compactionUnknown);
  const compactionReclaimedTokens = asNonNegInt(cached.compactionReclaimedTokens);
  const prevContextTokens = asNonNegNumber(cached.prevContextTokens);
  if (
    sumInput === undefined ||
    sumOutput === undefined ||
    allCacheTotalInput === undefined ||
    mainCacheTotalInput === undefined ||
    mainSumCacheRead === undefined ||
    mainSumCacheWrite === undefined ||
    mainRecordCount === undefined ||
    mainInclusiveCount === undefined ||
    turnCount === undefined ||
    compactionAuto === undefined ||
    compactionManual === undefined ||
    compactionUnknown === undefined ||
    compactionReclaimedTokens === undefined ||
    prevContextTokens === undefined ||
    typeof cached.sawUsage !== 'boolean' ||
    typeof cached.sawPerStepUsage !== 'boolean' ||
    typeof cached.sawMainCacheTokens !== 'boolean'
  ) {
    return null;
  }

  const recentAllKeys = deserializeKeyMap(cached.recentAllKeys);
  const recentMainKeys = deserializeKeyMap(cached.recentMainKeys);
  if (!recentAllKeys || !recentMainKeys) {
    return null;
  }

  if (deadline && checkDeadline(deadline)) {
    return null;
  }
  const [actualHeadHash, actualMidHash, actualEndHash] = await Promise.all([
    hashFileSlice(handle, 0, cached.headLen, deadline),
    hashFileSlice(handle, cached.midOffset, cached.midLen, deadline),
    hashFileSlice(handle, cached.offset - cached.endLen, cached.endLen, deadline),
  ]);
  if (
    (deadline && checkDeadline(deadline)) ||
    actualHeadHash !== cached.headHash ||
    actualMidHash !== cached.midHash ||
    actualEndHash !== cached.endHash
  ) {
    return null;
  }

  return {
    offset: cached.offset,
    state: {
      sawUsage: cached.sawUsage,
      sawPerStepUsage: cached.sawPerStepUsage,
      sawMainCacheTokens: cached.sawMainCacheTokens,
      sumInput,
      sumOutput,
      allCacheTotalInput,
      mainCacheTotalInput,
      mainSumCacheRead,
      mainSumCacheWrite,
      mainRecordCount,
      mainInclusiveCount,
      turnCount,
      compactionAuto,
      compactionManual,
      compactionUnknown,
      compactionReclaimedTokens,
      prevContextTokens,
      ...(asNonNegNumber(cached.observedCacheTtlSeconds) !== undefined
        ? { observedCacheTtlSeconds: asNonNegNumber(cached.observedCacheTtlSeconds) }
        : {}),
      ...(asNonNegNumber(cached.lastCacheAnchorMs) !== undefined
        ? { lastCacheAnchorMs: asNonNegNumber(cached.lastCacheAnchorMs) }
        : {}),
      ...(asNonNegNumber(cached.latestContextTokens) !== undefined
        ? { latestContextTokens: asNonNegNumber(cached.latestContextTokens) }
        : {}),
      ...(asString(cached.customTitle) !== undefined
        ? { customTitle: asString(cached.customTitle) }
        : {}),
      ...(asString(cached.aiTitle) !== undefined ? { aiTitle: asString(cached.aiTitle) } : {}),
      ...(asString(cached.agentName) !== undefined
        ? { agentName: asString(cached.agentName) }
        : {}),
      ...(asString(cached.summaryTitle) !== undefined
        ? { summaryTitle: asString(cached.summaryTitle) }
        : {}),
      recentAllKeys,
      recentMainKeys,
    },
  };
}

/**
 * Incrementally scan a large transcript JSONL file (from byte 0 or verified cached byte offset)
 * in bounded 256 KiB chunks to compute exact full-session cache totals, ephemeral TTL hints,
 * user turn counts, and compaction counts without hurting render latency on repeated refreshes.
 * On incremental cache hits, bounds only the unscanned delta (`stat.size - startOffset`) against
 * `maxScanBytes` so long sessions growing past the cold cap continue tracking seamlessly.
 */
async function scanFullSessionCache(
  handle: fs.FileHandle,
  resolvedPath: string,
  stat: fsSync.Stats,
  harnessId: string,
  options: {
    cacheDir?: string;
    now: number;
    maxScanBytes: number;
    deadlineMs?: number;
    deadline?: DeadlineTracker;
  },
): Promise<FullSessionScanAccumulator | null> {
  const deadline = options.deadline ?? createDeadlineTracker(options.deadlineMs);
  if (checkDeadline(deadline)) {
    return null;
  }
  try {
    const cacheOpts = { cacheDir: options.cacheDir, now: options.now };
    const resumed = await tryResumeFullSessionCache(
      handle,
      resolvedPath,
      stat,
      harnessId,
      cacheOpts,
      deadline,
    );
    if (checkDeadline(deadline)) {
      return null;
    }
    const state = resumed ? resumed.state : createEmptyFullSessionAccumulator();
    const scanStartOffset = resumed ? resumed.offset : 0;
    if (stat.size - scanStartOffset > options.maxScanBytes) {
      return null;
    }
    let lastCompleteOffset = scanStartOffset;
    const carryParts: Buffer[] = [];

    if (scanStartOffset < stat.size) {
      const remaining = stat.size - scanStartOffset;
      const chunkBuf = Buffer.allocUnsafe(Math.min(SESSION_SCAN_CHUNK_BYTES, remaining));
      let readPos = scanStartOffset;

      while (readPos < stat.size) {
        if (checkDeadline(deadline)) {
          return null;
        }
        const toRead = Math.min(chunkBuf.length, stat.size - readPos);
        const { bytesRead } = await handle.read(chunkBuf, 0, toRead, readPos);
        if (bytesRead <= 0) {
          break;
        }
        if (checkDeadline(deadline)) {
          return null;
        }
        let cursor = 0;
        let linesInChunk = 0;
        while (cursor < bytesRead) {
          if ((++linesInChunk & 0xff) === 0 && checkDeadline(deadline)) {
            return null;
          }
          const nlIdx = chunkBuf.indexOf(0x0a, cursor);
          if (nlIdx === -1 || nlIdx >= bytesRead) {
            break;
          }
          let lineBuf: Buffer;
          if (carryParts.length > 0) {
            carryParts.push(chunkBuf.subarray(cursor, nlIdx));
            lineBuf = Buffer.concat(carryParts);
            carryParts.length = 0;
          } else {
            lineBuf = chunkBuf.subarray(cursor, nlIdx);
          }
          processFullSessionLine(lineBuf, state, harnessId);
          lastCompleteOffset = readPos + nlIdx + 1;
          cursor = nlIdx + 1;
        }
        if (cursor < bytesRead) {
          carryParts.push(Buffer.from(chunkBuf.subarray(cursor, bytesRead)));
        }
        readPos += bytesRead;
      }
    }

    // Persist incremental checkpoint at the last complete newline boundary BEFORE applying any
    // trailing non-newline-terminated line so partial writes are never skipped or double-counted.
    if (lastCompleteOffset > 0 && (!resumed || lastCompleteOffset > scanStartOffset)) {
      if (checkDeadline(deadline)) {
        return null;
      }
      const headLen = Math.min(lastCompleteOffset, SESSION_SCAN_HEAD_FINGERPRINT_BYTES);
      const midLen = Math.min(lastCompleteOffset, SESSION_SCAN_MID_FINGERPRINT_BYTES);
      const midOffset = Math.max(0, Math.floor((lastCompleteOffset - midLen) / 2));
      const endLen = Math.min(lastCompleteOffset, SESSION_SCAN_END_FINGERPRINT_BYTES);
      const [headHash, midHash, endHash] = await Promise.all([
        hashFileSlice(handle, 0, headLen, deadline),
        hashFileSlice(handle, midOffset, midLen, deadline),
        hashFileSlice(handle, lastCompleteOffset - endLen, endLen, deadline),
      ]);
      if (checkDeadline(deadline)) {
        return null;
      }
      if (headHash && midHash && endHash) {
        const entry: FullSessionScanCacheEntry = {
          version: 5,
          harnessId,
          ...(stat.ino > 0 ? { ino: stat.ino } : {}),
          ...(Number.isFinite(stat.mtimeMs) ? { mtimeMs: stat.mtimeMs } : {}),
          headLen,
          headHash,
          midOffset,
          midLen,
          midHash,
          endLen,
          endHash,
          offset: lastCompleteOffset,
          sawUsage: state.sawUsage,
          sawPerStepUsage: state.sawPerStepUsage,
          sawMainCacheTokens: state.sawMainCacheTokens,
          sumInput: state.sumInput,
          sumOutput: state.sumOutput,
          allCacheTotalInput: state.allCacheTotalInput,
          mainCacheTotalInput: state.mainCacheTotalInput,
          mainSumCacheRead: state.mainSumCacheRead,
          mainSumCacheWrite: state.mainSumCacheWrite,
          mainRecordCount: state.mainRecordCount,
          mainInclusiveCount: state.mainInclusiveCount,
          turnCount: state.turnCount,
          compactionAuto: state.compactionAuto,
          compactionManual: state.compactionManual,
          compactionUnknown: state.compactionUnknown,
          compactionReclaimedTokens: state.compactionReclaimedTokens,
          prevContextTokens: state.prevContextTokens,
          ...(state.observedCacheTtlSeconds !== undefined
            ? { observedCacheTtlSeconds: state.observedCacheTtlSeconds }
            : {}),
          ...(state.lastCacheAnchorMs !== undefined
            ? { lastCacheAnchorMs: state.lastCacheAnchorMs }
            : {}),
          ...(state.latestContextTokens !== undefined
            ? { latestContextTokens: state.latestContextTokens }
            : {}),
          ...(state.customTitle !== undefined ? { customTitle: state.customTitle } : {}),
          ...(state.aiTitle !== undefined ? { aiTitle: state.aiTitle } : {}),
          ...(state.agentName !== undefined ? { agentName: state.agentName } : {}),
          ...(state.summaryTitle !== undefined ? { summaryTitle: state.summaryTitle } : {}),
          recentAllKeys: serializeKeyMap(state.recentAllKeys),
          recentMainKeys: serializeKeyMap(state.recentMainKeys),
        };
        if (checkDeadline(deadline)) {
          return null;
        }
        writeCache(SESSION_SCAN_CACHE_NAMESPACE, resolvedPath, entry, SESSION_SCAN_CACHE_TTL_MS, {
          ...cacheOpts,
          skipPrune: true,
        });
      }
    }

    if (carryParts.length > 0) {
      if (checkDeadline(deadline)) {
        return null;
      }
      const trailingBuf = carryParts.length === 1 ? carryParts[0]! : Buffer.concat(carryParts);
      processFullSessionLine(trailingBuf, state, harnessId);
    }

    return state;
  } catch {
    return null;
  }
}

interface SubagentUsageTotals {
  /** Cache-inclusive input (non-cached + cache read + cache write), deduped per `message.id`. */
  input: number;
  output: number;
}

const SAFE_CONVERSATION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const AGY_SUBAGENT_MAX_DEPTH = 4;

/**
 * Claude Code 2.x writes each subagent (Explore, general-purpose, web-fetch, …) to
 * `<session-id>/subagents/agent-*.jsonl` next to the main `<session-id>.jsonl` instead of inlining
 * sidechain records.
 */
async function listClaudeSubagentTranscripts(
  mainTranscriptPath: string,
  deadline?: DeadlineTracker,
): Promise<string[] | null> {
  if (deadline && checkDeadline(deadline)) {
    return null;
  }
  if (!mainTranscriptPath.endsWith('.jsonl')) {
    return [];
  }
  const subagentsDir = path.join(
    path.dirname(mainTranscriptPath),
    path.basename(mainTranscriptPath, '.jsonl'),
    'subagents',
  );
  try {
    const entries = await fs.readdir(subagentsDir, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isFile() && entry.name.endsWith('.jsonl'))
      .map((entry) => path.join(subagentsDir, entry.name))
      .sort();
  } catch {
    return [];
  }
}

/**
 * AGY records each child conversation as `<brain>/<parent>/.system_generated/subagents/<child>.json`
 * (`conversationId`), and the child keeps its own `<brain>/<child>/.system_generated/logs/`
 * transcript. Children can spawn their own subagents, so walk the tree (cycle-safe, bounded depth),
 * counting finished and killed children alike since they already spent the tokens.
 */
async function listAgySubagentTranscripts(
  mainTranscriptPath: string,
  deadline?: DeadlineTracker,
): Promise<string[] | null> {
  if (deadline && checkDeadline(deadline)) {
    return null;
  }
  const logsDir = path.dirname(mainTranscriptPath);
  const systemDir = path.dirname(logsDir);
  const conversationDir = path.dirname(systemDir);
  if (path.basename(logsDir) !== 'logs' || path.basename(systemDir) !== '.system_generated') {
    return [];
  }
  const brainRoot = path.dirname(conversationDir);
  const transcriptName = path.basename(mainTranscriptPath);
  const rootId = path.basename(conversationDir);
  const visited = new Set<string>([rootId]);
  const files: string[] = [];
  let frontier = [rootId];
  for (let depth = 0; depth < AGY_SUBAGENT_MAX_DEPTH && frontier.length > 0; depth += 1) {
    const next: string[] = [];
    for (const conversationId of frontier) {
      if (deadline && checkDeadline(deadline)) {
        return null;
      }
      const metaDir = path.join(brainRoot, conversationId, '.system_generated', 'subagents');
      let names: string[];
      try {
        names = (await fs.readdir(metaDir)).filter((name) => name.endsWith('.json')).sort();
      } catch {
        continue;
      }
      for (const name of names) {
        if (deadline && checkDeadline(deadline)) {
          return null;
        }
        let childId = path.basename(name, '.json');
        try {
          const meta: unknown = JSON.parse(await fs.readFile(path.join(metaDir, name), 'utf8'));
          childId = (isRecord(meta) ? asString(meta.conversationId) : undefined) ?? childId;
        } catch {
          // Fall back to the metadata file name, which is the child conversation id.
        }
        if (!SAFE_CONVERSATION_ID_RE.test(childId) || visited.has(childId)) {
          continue;
        }
        visited.add(childId);
        next.push(childId);
        files.push(path.join(brainRoot, childId, '.system_generated', 'logs', transcriptName));
      }
    }
    frontier = next;
  }
  return files;
}

/**
 * Sum token usage of subagent transcripts that the host keeps outside the main transcript
 * (Claude Code `subagents/agent-*.jsonl`, AGY child conversations). Each file reuses the
 * incrementally cached full-session scan; files over `maxBytes` or that fail to scan are skipped.
 * Stops immediately and returns `undefined` (marking `deadline.exceeded`) if the deadline expires
 * so callers never treat partial undercounted subagent totals as complete session totals.
 */
async function scanSubagentUsage(
  mainTranscriptPath: string,
  harnessId: string,
  options: {
    cacheDir?: string;
    now: number;
    maxBytes: number;
    deadlineMs?: number;
    deadline?: DeadlineTracker;
  },
): Promise<SubagentUsageTotals | undefined> {
  const deadline = options.deadline ?? createDeadlineTracker(options.deadlineMs);
  if (checkDeadline(deadline)) {
    return undefined;
  }
  const listedFiles =
    harnessId === 'claude'
      ? await listClaudeSubagentTranscripts(mainTranscriptPath, deadline)
      : harnessId === 'agy'
        ? await listAgySubagentTranscripts(mainTranscriptPath, deadline)
        : [];
  if (listedFiles === null) {
    return undefined;
  }
  if (listedFiles.length === 0) {
    return undefined;
  }
  const files = listedFiles.slice(0, SUBAGENT_SCAN_MAX_FILES);

  let input = 0;
  let output = 0;
  let sawUsage = false;
  for (const filePath of files) {
    if (checkDeadline(deadline)) {
      return undefined;
    }
    let handle: fs.FileHandle | undefined;
    try {
      handle = await fs.open(filePath, 'r');
      if (checkDeadline(deadline)) {
        return undefined;
      }
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size <= 0) {
        continue;
      }
      if (checkDeadline(deadline)) {
        return undefined;
      }
      const totals = await scanFullSessionCache(handle, filePath, stat, harnessId, {
        cacheDir: options.cacheDir,
        now: options.now,
        maxScanBytes: options.maxBytes,
        deadlineMs: deadline.deadlineMs,
        deadline,
      });
      if (deadline.exceeded) {
        return undefined;
      }
      if (totals?.sawUsage) {
        sawUsage = true;
        input += totals.allCacheTotalInput;
        output += totals.sumOutput;
      }
    } catch {
      // Missing or unreadable subagent transcript: skip it.
    } finally {
      await handle?.close().catch(() => undefined);
    }
  }
  return sawUsage ? { input, output } : undefined;
}

interface SpeedSample {
  wallMs?: number;
  measured?: boolean;
  ts: number;
  deltaIn: number;
  deltaOut: number;
  activeMs: number;
}

interface ExtractedCompaction {
  trigger: 'auto' | 'manual' | 'unknown';
  preTokens?: number;
  postTokens?: number;
  reclaimedTokens: number;
}

function nonNegIntOrUndefined(value: unknown): number | undefined {
  const num = asNumber(value);
  return num !== undefined && num >= 0 ? Math.floor(num) : undefined;
}

function normalizeSpeedWindowSeconds(raw: number | undefined): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    return 0;
  }
  return Math.min(MAX_SPEED_WINDOW_SECONDS, Math.max(1, Math.floor(raw)));
}

function resolveFallbackCacheTtlSeconds(
  optionSeconds: number | undefined,
  existingSeconds: number | undefined,
  observedSeconds?: number,
): number {
  if (typeof optionSeconds === 'number' && Number.isFinite(optionSeconds) && optionSeconds > 0) {
    return Math.max(1, Math.floor(optionSeconds));
  }
  if (
    typeof existingSeconds === 'number' &&
    Number.isFinite(existingSeconds) &&
    existingSeconds > 0
  ) {
    return Math.max(1, Math.floor(existingSeconds));
  }
  if (
    typeof observedSeconds === 'number' &&
    Number.isFinite(observedSeconds) &&
    observedSeconds > 0
  ) {
    return Math.max(1, Math.floor(observedSeconds));
  }
  return DEFAULT_FALLBACK_CACHE_TTL_SECONDS;
}

function isSidechainRecord(record: Record<string, unknown>): boolean {
  return record.isSidechain === true || record.is_sidechain === true;
}

function isApiErrorRecord(record: Record<string, unknown>): boolean {
  return record.isApiErrorMessage === true || record.is_api_error_message === true;
}

function isSyntheticMetaUserRecord(record: Record<string, unknown>): boolean {
  return (
    record.isMeta === true ||
    record.is_meta === true ||
    record.isCompactSummary === true ||
    record.is_compact_summary === true ||
    record.isVisibleInTranscriptOnly === true ||
    record.is_visible_in_transcript_only === true
  );
}

function extractMessageRole(record: Record<string, unknown>): string {
  const topRole = asString(record.role)?.toLowerCase();
  if (topRole) {
    return topRole;
  }
  const message = isRecord(record.message) ? record.message : undefined;
  return asString(message?.role)?.toLowerCase() ?? '';
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      if (typeof item === 'string') {
        parts.push(item);
      } else if (isRecord(item)) {
        if (typeof item.text === 'string') {
          parts.push(item.text);
        } else if (item.type === 'tool_result' && item.content !== undefined) {
          const nested = extractTextFromContent(item.content);
          if (nested) {
            parts.push(nested);
          }
        }
      }
    }
    return parts.join('\n');
  }
  return '';
}

function extractUserText(record: Record<string, unknown>): string {
  const message = isRecord(record.message) ? record.message : undefined;
  const fromMessage = message ? extractTextFromContent(message.content) : '';
  if (fromMessage.trim().length > 0) {
    return fromMessage;
  }
  return (
    extractTextFromContent(record.content) || asString(record.text) || asString(record.prompt) || ''
  );
}

function isLocalSlashCommandText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) {
    return false;
  }
  return LOCAL_COMMAND_XML_RE.test(trimmed) || LOCAL_SLASH_COMMAND_RE.test(trimmed);
}

function isInterruptRecord(
  record: Record<string, unknown>,
  rawType: string,
  rawSubtype: string,
  userText: string,
): boolean {
  if (
    rawType.includes('INTERRUPT') ||
    rawSubtype === 'interrupt' ||
    record.interrupted === true ||
    record.isInterrupt === true ||
    record.is_interrupt === true
  ) {
    return true;
  }
  const trimmed = userText.trim();
  return (
    trimmed.length > 0 &&
    (INTERRUPT_BRACKET_LINE_RE.test(trimmed) || INTERRUPT_PLAIN_RE.test(trimmed))
  );
}

function extractCompactionMetadata(
  record: Record<string, unknown>,
  compactMeta: Record<string, unknown> | undefined,
): ExtractedCompaction {
  const rawTrigger = (
    asString(compactMeta?.trigger) ??
    asString(record.trigger) ??
    ''
  ).toLowerCase();
  const trigger: 'auto' | 'manual' | 'unknown' =
    rawTrigger === 'auto' ? 'auto' : rawTrigger === 'manual' ? 'manual' : 'unknown';

  const preTokens =
    nonNegIntOrUndefined(compactMeta?.preTokens) ??
    nonNegIntOrUndefined(compactMeta?.pre_tokens) ??
    nonNegIntOrUndefined(record.preTokens) ??
    nonNegIntOrUndefined(record.pre_tokens);
  const postTokens =
    nonNegIntOrUndefined(compactMeta?.postTokens) ??
    nonNegIntOrUndefined(compactMeta?.post_tokens) ??
    nonNegIntOrUndefined(record.postTokens) ??
    nonNegIntOrUndefined(record.post_tokens);

  const reclaimedTokens =
    preTokens !== undefined && postTokens !== undefined
      ? Math.max(0, preTokens - postTokens)
      : (nonNegIntOrUndefined(compactMeta?.cumulativeDroppedTokens) ??
        nonNegIntOrUndefined(compactMeta?.cumulative_dropped_tokens) ??
        nonNegIntOrUndefined(record.cumulativeDroppedTokens) ??
        nonNegIntOrUndefined(record.cumulative_dropped_tokens) ??
        0);

  return {
    trigger,
    preTokens,
    postTokens,
    reclaimedTokens,
  };
}

function extractConversationId(status: NormalizedStatusContext): string | undefined {
  if (isRecord(status.rawPayload)) {
    return asString(status.rawPayload.conversation_id);
  }
  return undefined;
}

function hasNativePromptCacheHitRatio(status: NormalizedStatusContext): boolean {
  if (!isRecord(status.rawPayload)) {
    return false;
  }
  const pc = isRecord(status.rawPayload.prompt_cache) ? status.rawPayload.prompt_cache : undefined;
  if (!pc || pc.caching_observed === false) {
    return false;
  }
  return asNonNegNumber(pc.hit_ratio) !== undefined;
}

function hasExactContextTokens(status: NormalizedStatusContext): boolean {
  return (
    status.contextWindow?.usedTokens !== undefined &&
    getContextWindowMeta(status.contextWindow)?.usedTokensSynthetic !== true
  );
}

/**
 * True when token widgets need session totals but the adapter only had context-scoped
 * `tokens.input`/`output`/`total` (`TokenCacheSemantics.totalsScope === 'context'`).
 */
function wantsSessionTokenTotals(
  status: NormalizedStatusContext,
  options?: TranscriptEnrichOptions,
): boolean {
  return (
    Boolean(options?.needSessionTokens) &&
    getTokenCacheSemantics(status.tokens)?.totalsScope === 'context'
  );
}

/**
 * Fast-path gate that determines whether `enrichTranscript` needs to open and inspect the
 * transcript file for any missing baseline metrics (duration, tokens, exact non-synthetic
 * context tokens) or opted-in widget requirements (turns, compactions, speed, Claude/AGY
 * session cache volumes/ratios, or cache TTL anchor). Keeps unused renders at zero disk I/O.
 */
function needsTranscriptEnrichment(
  status: NormalizedStatusContext,
  options?: TranscriptEnrichOptions,
): boolean {
  const missingDuration = status.session.durationMs === undefined;
  const missingTokens =
    status.tokens?.input === undefined ||
    status.tokens?.output === undefined ||
    (status.tokens?.cachedRead === undefined && status.tokens?.cachedWrite === undefined);
  const missingContextTokens = !hasExactContextTokens(status);
  const agyNeedsSpeed =
    status.harness.id === 'agy' && status.speed === undefined && options?.needSpeed !== false;
  const wantTurns = Boolean(options?.needTurns) && status.session.turnCount === undefined;
  const wantCompactions =
    Boolean(options?.needCompactions) &&
    (status.session.compactionDetails === undefined ||
      status.session.compactionCount === undefined);
  const speedWindowSec = normalizeSpeedWindowSeconds(options?.speedWindowSeconds);
  const wantSpeed =
    Boolean(options?.needSpeed) &&
    (status.speed === undefined ||
      status.session.apiDurationMs === undefined ||
      speedWindowSec > 0);
  const wantWindowedSpeed = speedWindowSec > 0 && options?.needSpeed !== false;
  const wantSessionCacheVolumes =
    Boolean(options?.needSessionCacheVolumes) &&
    (status.harness.id === 'agy' || status.harness.id === 'claude');
  const wantSessionCache =
    wantSessionCacheVolumes ||
    (Boolean(options?.needSessionCache) &&
      (status.harness.id === 'agy' || status.harness.id === 'claude'));
  const wantCacheAnchor =
    Boolean(options?.needCacheAnchor) &&
    status.promptCache?.expiresAt === undefined &&
    status.promptCache?.warm === undefined;
  const wantSessionName = Boolean(options?.needSessionName) && !status.session.name;
  const wantAgyOrchestratorModels =
    Boolean(options?.needAgyOrchestratorModels) && status.harness.id === 'agy';

  return (
    missingDuration ||
    missingTokens ||
    missingContextTokens ||
    agyNeedsSpeed ||
    wantTurns ||
    wantCompactions ||
    wantSpeed ||
    wantWindowedSpeed ||
    wantSessionCache ||
    wantCacheAnchor ||
    wantSessionName ||
    wantAgyOrchestratorModels ||
    wantsSessionTokenTotals(status, options)
  );
}

/**
 * Enrich a `NormalizedStatusContext` from its local JSONL transcript file when required by
 * missing payload fields or active widgets.
 *
 * Short-circuits via `needsTranscriptEnrichment`, reads a bounded head peek and tail slice
 * (plus an incremental v5-cached full-session scan when session cache totals, TTL anchors,
 * titles, turn counts, or compaction counts are requested), and fills missing session duration,
 * exact context tokens, turn and compaction counts, token throughput (full-session or rolling
 * window), and prompt cache totals without clobbering authoritative native host values. Never throws.
 */
export async function enrichTranscript(
  status: NormalizedStatusContext,
  options?: TranscriptEnrichOptions,
): Promise<NormalizedStatusContext> {
  if (!needsTranscriptEnrichment(status, options)) {
    return status;
  }

  const deadline = createDeadlineTracker(options?.deadlineMs);
  if (checkDeadline(deadline)) {
    return status;
  }

  const conversationId = extractConversationId(status);
  const effectiveHomeDir = options?.homeDir ?? options?.env?.HOME?.trim() ?? undefined;
  const resolvedPath = resolveTranscriptPath(status.session.transcriptPath, {
    conversationId: status.harness.id === 'agy' ? conversationId : undefined,
    sessionId: status.harness.id === 'agy' ? status.session.id : undefined,
    homeDir: effectiveHomeDir,
    agyConfigDir: options?.agyConfigDir,
  });

  if (!resolvedPath) {
    return status;
  }

  const maxTailBytes = Math.max(1024, options?.maxTailBytes ?? DEFAULT_MAX_TAIL_BYTES);
  const maxSessionScanBytes =
    options?.maxSessionScanBytes !== undefined
      ? Math.max(1024, options.maxSessionScanBytes)
      : options?.maxTailBytes !== undefined
        ? maxTailBytes
        : DEFAULT_MAX_SESSION_SCAN_BYTES;
  const speedWindowSec = normalizeSpeedWindowSeconds(options?.speedWindowSeconds);
  const explicitNow =
    typeof options?.now === 'number' && Number.isFinite(options.now) && options.now > 0
      ? options.now
      : undefined;
  let handle: fs.FileHandle | undefined;

  try {
    handle = await fs.open(resolvedPath, 'r');
    if (checkDeadline(deadline)) {
      return status;
    }
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size <= 0) {
      return status;
    }
    if (checkDeadline(deadline)) {
      return status;
    }

    let firstTimestampMs: number | undefined;
    const tailOffset = Math.max(0, stat.size - maxTailBytes);
    const tailLength = stat.size - tailOffset;

    if (tailOffset > 0) {
      const headLen = Math.min(HEAD_PEEK_BYTES, stat.size);
      const headBuf = Buffer.allocUnsafe(headLen);
      const { bytesRead } = await handle.read(headBuf, 0, headLen, 0);
      if (checkDeadline(deadline)) {
        return status;
      }
      const headLines = headBuf.subarray(0, bytesRead).toString('utf8').split('\n');
      const collectHeadAgyModels =
        status.harness.id === 'agy' && Boolean(options?.onAgyPlannerModel);
      for (const line of headLines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed);
          if (isRecord(parsed)) {
            if (firstTimestampMs === undefined) {
              const ts = extractTimestampMs(parsed);
              if (ts !== undefined) {
                firstTimestampMs = ts;
                if (!collectHeadAgyModels) {
                  break;
                }
              }
            }
            if (
              collectHeadAgyModels &&
              !isSidechainRecord(parsed) &&
              !isApiErrorRecord(parsed) &&
              (asString(parsed.type) ?? '').toUpperCase() === 'PLANNER_RESPONSE'
            ) {
              const stepModel = asString(parsed.model);
              if (stepModel) {
                options!.onAgyPlannerModel!(stepModel);
              }
            }
          }
        } catch {
          // ignore malformed line
        }
      }
      if (checkDeadline(deadline)) {
        return status;
      }
    }

    const tailBuf = Buffer.allocUnsafe(tailLength);
    const { bytesRead } = await handle.read(tailBuf, 0, tailLength, tailOffset);
    if (checkDeadline(deadline)) {
      return status;
    }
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
    let sawUsage = false;
    let sawPerStepUsage = false;
    let sawMainCacheTokens = false;
    const sessionMetrics: SessionTurnCompactionState = {
      turnCount: 0,
      compactionAuto: 0,
      compactionManual: 0,
      compactionUnknown: 0,
      compactionReclaimedTokens: 0,
      prevContextTokens: 0,
      latestContextFromCompaction: false,
    };

    let lastCacheAnchorMs: number | undefined;
    let observedCacheTtlSeconds: number | undefined;
    let lastRealUserMs: number | undefined;
    let lastTurnEndMs: number | undefined;
    const tailTitles: ExtractedSessionTitles = {};

    let activeDurationMs = 0;
    const isAgy = status.harness.id === 'agy';
    const minSampleMs = isAgy ? 100 : MIN_SPEED_DURATION_MS;
    let sawPlannerStart = false;
    let measuredInputTokens = 0;
    let measuredOutputTokens = 0;
    let pendingZeroDtStep: {
      ts: number;
      inputTokens: number;
      outputTokens: number;
      dedupKey?: string;
    } | null = null;
    // Model response intervals and elapsed intervals share an end. The
    // latter include tool execution but restart at each real user prompt.
    let wallStart: number | undefined;
    let sampleModel: string | undefined;
    const addSample = (sample: SpeedSample, end = sample.ts) => {
      if (wallStart !== undefined && end - wallStart >= sample.activeMs)
        sample.wallMs = end - wallStart;
      wallStart = end;
      speedSamples.push(sample);
    };
    const speedSamples: SpeedSample[] = [];
    const toolStarts = options?.onToolInterval ? new Map<string, number>() : undefined;

    const seenKeys = new Map<string, ExtractedUsage>();
    const mainCacheSeenKeys = new Map<string, ExtractedUsage>();
    const measuredByKey = new Map<string, { input: number; output: number }>();
    const unkeyedUsages: ExtractedUsage[] = [];
    const mainCacheUnkeyed: ExtractedUsage[] = [];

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
      const isSidechain = isSidechainRecord(parsed);
      if (toolStarts && !isSidechain && ts !== undefined) {
        const update = isRecord(parsed.params) ? parsed.params.update : parsed.update;
        if (
          isRecord(update) &&
          typeof update.toolCallId === 'string' &&
          update.toolCallId &&
          (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update')
        ) {
          const id = update.toolCallId;
          if (update.status === 'completed' || update.status === 'failed') {
            const start = toolStarts.get(id);
            if (start !== undefined && start < ts) options?.onToolInterval?.(start, ts);
            toolStarts.delete(id);
          } else if (update.status === 'in_progress' && !toolStarts.has(id)) {
            toolStarts.set(id, ts);
          }
        }
      }
      const isApiError = isApiErrorRecord(parsed);
      const rawType = (asString(parsed.type) ?? '').toUpperCase();
      const rawSubtype = (asString(parsed.subtype) ?? '').toLowerCase();
      const msgRole = extractMessageRole(parsed);
      const isNonTimingMeta = NON_TIMING_META_TYPES.has(rawType);

      if (
        isAgy &&
        options?.onAgyPlannerModel &&
        !isSidechain &&
        !isApiError &&
        rawType === 'PLANNER_RESPONSE'
      ) {
        const stepModel = asString(parsed.model);
        if (stepModel) {
          options.onAgyPlannerModel(stepModel);
        }
      }

      if (!isSidechain) {
        applyTranscriptTitleRecord(parsed, rawType, tailTitles);
      }

      const isUserRecord = isUserTurnRecord(rawType, msgRole);
      const isAssistantRecord =
        rawType === 'ASSISTANT' ||
        rawType === 'PLANNER_RESPONSE' ||
        rawType === 'MODEL_RESPONSE' ||
        (!rawType && msgRole === 'assistant') ||
        (rawType === 'MESSAGE' && msgRole === 'assistant');

      const isSyntheticMetaUser = isUserRecord && isSyntheticMetaUserRecord(parsed);

      if (ts !== undefined) {
        if (firstTimestampMs === undefined || ts < firstTimestampMs) {
          firstTimestampMs = ts;
        }
        if (lastTimestampMs === undefined || ts > lastTimestampMs) {
          lastTimestampMs = ts;
        }
      }

      if (isUserRecord && !isSidechain && !isApiError && !isSyntheticMetaUser) {
        sessionMetrics.turnCount += 1;
        wallStart = ts;
      }

      const { isExplicit: isExplicitCompaction, compactMeta } = detectExplicitCompaction(
        parsed,
        rawType,
        rawSubtype,
        isSidechain || isApiError,
      );

      if (isExplicitCompaction) {
        applyExplicitCompactionToState(sessionMetrics, parsed, compactMeta);
      }

      const rawUsage = extractUsage(parsed);
      const isSkippedSummaryUsage =
        rawUsage !== undefined && isTerminalSummaryRecordType(rawType) && sawPerStepUsage;
      const usage = isSkippedSummaryUsage ? undefined : rawUsage;
      if (usage && !isApiError && !isTerminalSummaryRecordType(rawType)) {
        sawPerStepUsage = true;
      }
      const isAssistantEvent = isAssistantRecord || (usage !== undefined && !isUserRecord);

      let mergedUsage: ExtractedUsage | undefined;
      let mergedMainUsage: ExtractedUsage | undefined;
      if (usage && !isApiError) {
        sawUsage = true;
        if (usage.dedupKey) {
          const prev = seenKeys.get(usage.dedupKey);
          mergedUsage = prev ? mergeExtractedUsage(prev, usage) : usage;
          seenKeys.set(usage.dedupKey, mergedUsage);
        } else {
          mergedUsage = usage;
          unkeyedUsages.push(usage);
        }

        if (!isSidechain) {
          if (usage.cacheReadTokens !== undefined || usage.cacheWriteTokens !== undefined) {
            sawMainCacheTokens = true;
          }
          if (usage.dedupKey) {
            const prevMain = mainCacheSeenKeys.get(usage.dedupKey);
            mergedMainUsage = prevMain ? mergeExtractedUsage(prevMain, usage) : usage;
            mainCacheSeenKeys.set(usage.dedupKey, mergedMainUsage);
          } else {
            mergedMainUsage = usage;
            mainCacheUnkeyed.push(usage);
          }
          if (mergedMainUsage.cacheTtlHintSeconds !== undefined) {
            observedCacheTtlSeconds = mergedMainUsage.cacheTtlHintSeconds;
          }
        }
      }

      if (!isSidechain && ts !== undefined) {
        const userText = isUserRecord ? extractUserText(parsed) : '';
        if (isInterruptRecord(parsed, rawType, rawSubtype, userText)) {
          if (lastTurnEndMs === undefined || ts > lastTurnEndMs) {
            lastTurnEndMs = ts;
          }
        } else if (isExplicitCompaction) {
          if (lastTurnEndMs === undefined || ts > lastTurnEndMs) {
            lastTurnEndMs = ts;
          }
        } else if (isAssistantEvent) {
          if (lastTurnEndMs === undefined || ts > lastTurnEndMs) {
            lastTurnEndMs = ts;
          }
          if (
            mergedMainUsage &&
            ((mergedMainUsage.cacheReadTokens ?? 0) > 0 ||
              (mergedMainUsage.cacheWriteTokens ?? 0) > 0) &&
            (lastCacheAnchorMs === undefined || ts > lastCacheAnchorMs)
          ) {
            lastCacheAnchorMs = ts;
          }
        } else if (
          isUserRecord &&
          !isSyntheticMetaUser &&
          !isLocalSlashCommandText(userText) &&
          (lastRealUserMs === undefined || ts > lastRealUserMs)
        ) {
          lastRealUserMs = ts;
        }
      }

      let deltaIn = 0;
      let deltaOut = 0;
      if (mergedUsage && usage && !isApiError) {
        const stepIn = computeUsageStepInputTokens(mergedUsage, status.harness.id);
        const stepOut = mergedUsage.outputTokens ?? 0;

        // Compute incremental token deltas for keyed streaming chunks so repeated
        // records with the same `message.id`/`requestId` never inflate throughput speed.
        deltaIn = stepIn;
        deltaOut = stepOut;
        if (usage.dedupKey) {
          const prevMeasured = measuredByKey.get(usage.dedupKey);
          deltaIn = Math.max(0, stepIn - (prevMeasured?.input ?? 0));
          deltaOut = Math.max(0, stepOut - (prevMeasured?.output ?? 0));
          measuredByKey.set(usage.dedupKey, {
            input: Math.max(stepIn, prevMeasured?.input ?? 0),
            output: Math.max(stepOut, prevMeasured?.output ?? 0),
          });
        }

        if (
          !isSidechain &&
          !isApiError &&
          !isTerminalSummaryRecordType(rawType) &&
          mergedMainUsage
        ) {
          applyMainStepContextToState(
            sessionMetrics,
            mergedMainUsage,
            status.harness.id,
            isExplicitCompaction,
          );
        }
      }

      const explicitDurationMs = nonNegInt(
        parsed.duration_ms ?? parsed.durationMs ?? parsed.elapsed_ms ?? parsed.latency_ms,
      );
      const isAgyStepStartRecord =
        rawType === 'PLANNER_RESPONSE' && typeof parsed.step_index === 'number';

      if (isAgyStepStartRecord) sawPlannerStart = true;
      let resolvedPendingThisLine = false;
      let consumedUsageInPending = false;
      if (
        ts !== undefined &&
        pendingZeroDtStep !== null &&
        !isNonTimingMeta &&
        ts > pendingZeroDtStep.ts
      ) {
        // A real user prompt after an assistant response spans user reading/idle time,
        // NOT LLM generation time — drop the pending step instead of polluting apiDurationMs.
        if (isUserRecord && !isSyntheticMetaUser) {
          pendingZeroDtStep = null;
        } else {
          // If this line is a later streaming chunk of the same message that created
          // `pendingZeroDtStep`, fold its incremental tokens into the `[ts1, ts2]` resolution
          // instead of deferring them into a new pending step that a user prompt would drop.
          const isSameMessageContinuation =
            mergedUsage !== undefined &&
            usage !== undefined &&
            !isApiError &&
            explicitDurationMs === 0 &&
            !isAgyStepStartRecord &&
            pendingZeroDtStep.dedupKey !== undefined &&
            usage.dedupKey === pendingZeroDtStep.dedupKey;
          const totalIn = pendingZeroDtStep.inputTokens + (isSameMessageContinuation ? deltaIn : 0);
          const totalOut =
            pendingZeroDtStep.outputTokens + (isSameMessageContinuation ? deltaOut : 0);
          const nextDt = ts - pendingZeroDtStep.ts;
          if (nextDt <= MAX_ACTIVE_TURN_MS) {
            activeDurationMs += nextDt;
            measuredInputTokens += totalIn;
            measuredOutputTokens += totalOut;
            addSample({
              ts,
              deltaIn: totalIn,
              deltaOut: totalOut,
              activeMs: nextDt,
            });
          }
          pendingZeroDtStep = null;
          resolvedPendingThisLine = true;
          consumedUsageInPending = isSameMessageContinuation;
        }
      }

      if (mergedUsage && usage && !isApiError && !consumedUsageInPending) {
        const stepModel =
          asString(parsed.model) ??
          (isRecord(parsed.message) ? asString(parsed.message.model) : undefined);
        if (stepModel && sampleModel && stepModel !== sampleModel) speedSamples.length = 0;
        if (stepModel) sampleModel = stepModel;
        // Active-turn duration measurement for accurate token throughput.
        // - AGY `PLANNER_RESPONSE` records with `step_index` record step START time in `created_at`;
        //   their true generation duration runs forward to the next non-user step (or EOF `mtime`).
        // - Completion-timestamped records (e.g. Claude `assistant`) measure backward `[prevEventMs, ts]`.
        // Avoid double-counting `[prevEventMs, ts]` if this line just resolved `pendingZeroDtStep`,
        // and ignore out-of-order `ts < prevEventMs` records.
        if (explicitDurationMs > 0) {
          activeDurationMs += explicitDurationMs;
          measuredInputTokens += deltaIn;
          measuredOutputTokens += deltaOut;
          if (ts !== undefined) {
            addSample(
              {
                ts,
                deltaIn,
                deltaOut,
                activeMs: explicitDurationMs,
                measured: true,
              },
              isAgyStepStartRecord ? ts + explicitDurationMs : ts,
            );
          }
        } else if (isAgyStepStartRecord && ts !== undefined) {
          if (deltaIn > 0 || deltaOut > 0) {
            if (pendingZeroDtStep && pendingZeroDtStep.ts === ts) {
              pendingZeroDtStep.inputTokens += deltaIn;
              pendingZeroDtStep.outputTokens += deltaOut;
              if (pendingZeroDtStep.dedupKey !== usage.dedupKey) {
                pendingZeroDtStep.dedupKey = undefined;
              }
            } else {
              pendingZeroDtStep = {
                ts,
                inputTokens: deltaIn,
                outputTokens: deltaOut,
                ...(usage.dedupKey ? { dedupKey: usage.dedupKey } : {}),
              };
            }
          }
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
            addSample({ ts, deltaIn, deltaOut, activeMs: dt });
          }
        } else if (ts !== undefined && (prevEventMs === undefined || ts >= prevEventMs)) {
          // Handle same-second USER_INPUT + PLANNER_RESPONSE pairs (or post-pending usage) via next event or file mtime
          if (deltaIn > 0 || deltaOut > 0) {
            if (pendingZeroDtStep && pendingZeroDtStep.ts === ts) {
              pendingZeroDtStep.inputTokens += deltaIn;
              pendingZeroDtStep.outputTokens += deltaOut;
              if (pendingZeroDtStep.dedupKey !== usage.dedupKey) {
                pendingZeroDtStep.dedupKey = undefined;
              }
            } else {
              pendingZeroDtStep = {
                ts,
                inputTokens: deltaIn,
                outputTokens: deltaOut,
                ...(usage.dedupKey ? { dedupKey: usage.dedupKey } : {}),
              };
            }
          }
        }
      }

      if (ts !== undefined && !isNonTimingMeta && (prevEventMs === undefined || ts > prevEventMs)) {
        prevEventMs = ts;
      }
    }

    if (pendingZeroDtStep !== null && Number.isFinite(stat.mtimeMs)) {
      const tailDt = stat.mtimeMs - pendingZeroDtStep.ts;
      if (tailDt >= minSampleMs && tailDt <= MAX_ACTIVE_TURN_MS) {
        activeDurationMs += tailDt;
        measuredInputTokens += pendingZeroDtStep.inputTokens;
        measuredOutputTokens += pendingZeroDtStep.outputTokens;
        addSample(
          {
            ts: pendingZeroDtStep.ts,
            deltaIn: pendingZeroDtStep.inputTokens,
            deltaOut: pendingZeroDtStep.outputTokens,
            activeMs: tailDt,
          },
          stat.mtimeMs,
        );
      }
    }

    let mainCacheTotalInput = 0;
    let mainSumCacheRead = 0;
    let mainSumCacheWrite = 0;
    let mainRecordCount = 0;
    let mainInclusiveCount = 0;
    if (sawUsage) {
      for (const usage of [...seenKeys.values(), ...unkeyedUsages]) {
        sumInput += usage.inputTokens ?? 0;
        sumOutput += usage.outputTokens ?? 0;
      }
      for (const usage of [...mainCacheSeenKeys.values(), ...mainCacheUnkeyed]) {
        mainCacheTotalInput += computeUsageStepInputTokens(usage, status.harness.id);
        mainSumCacheRead += usage.cacheReadTokens ?? 0;
        mainSumCacheWrite += usage.cacheWriteTokens ?? 0;
        mainRecordCount += 1;
        if (isUsageStepInclusive(usage, status.harness.id)) {
          mainInclusiveCount += 1;
        }
      }
    }

    // For transcripts larger than `maxTailBytes` (routinely 300 KB–13 MB on Claude/AGY), perform
    // an incrementally cached full-session scan up to `maxSessionScanBytes` so session cache hit
    // rate, session cache volumes, and earlier 1h ephemeral TTL hints reflect the whole session.
    let isFullSessionCacheScan = tailOffset === 0;
    const harnessUsesTranscriptSessionCache =
      status.harness.id === 'agy' || status.harness.id === 'claude';
    const wantTranscriptSessionVolumes =
      Boolean(options?.needSessionCacheVolumes) && harnessUsesTranscriptSessionCache;
    const wantTranscriptSessionHitRatio =
      Boolean(options?.needSessionCache) &&
      (status.harness.id === 'agy' || status.harness.id === 'claude');
    const wantSessionTokens = wantsSessionTokenTotals(status, options);
    const wantFullSessionCache =
      wantSessionTokens ||
      wantTranscriptSessionVolumes ||
      wantTranscriptSessionHitRatio ||
      status.promptCache?.hitRatio === undefined ||
      status.harness.id === 'agy' ||
      status.tokens?.input === undefined ||
      status.tokens?.output === undefined ||
      (status.tokens?.cachedRead === undefined && status.tokens?.cachedWrite === undefined);
    const wantFullSessionTtl =
      Boolean(options?.needCacheAnchor) &&
      status.promptCache?.expiresAt === undefined &&
      status.promptCache?.warm === undefined &&
      ((options?.fallbackCacheTtlSeconds === undefined &&
        status.promptCache?.ttlSeconds === undefined &&
        observedCacheTtlSeconds === undefined) ||
        lastCacheAnchorMs === undefined);

    // Claude Code 2.1.x payloads carry a cumulative `total_api_duration_ms` but only context-scoped
    // token totals, so the adapter leaves `speed` unset. Session output tokens from the transcript
    // divided by that authoritative API time restore the intended full-session throughput, but only
    // when the token sums cover the whole file (tail-only sums would bias tok/s toward zero).
    const claudeApiDurationMs =
      status.harness.id === 'claude' &&
      status.speed === undefined &&
      status.session.apiDurationMs !== undefined &&
      status.session.apiDurationMs >= MIN_SPEED_DURATION_MS
        ? status.session.apiDurationMs
        : undefined;
    const wantClaudeApiSpeed = Boolean(options?.needSpeed) && claudeApiDurationMs !== undefined;

    const maxGlitchTokens =
      status.contextWindow?.maxTokens !== undefined && status.contextWindow.maxTokens > 0
        ? Math.min(
            GLITCH_MAX_TOKENS,
            Math.max(
              MIN_COMPACTION_BASELINE_TOKENS,
              Math.round(status.contextWindow.maxTokens * GLITCH_MIN_RETAIN_RATIO),
            ),
          )
        : GLITCH_MAX_TOKENS;
    const wantFullSessionContext =
      !hasExactContextTokens(status) &&
      !sessionMetrics.latestContextFromCompaction &&
      (sessionMetrics.latestContextTokens === undefined ||
        sessionMetrics.latestContextTokens < maxGlitchTokens);
    const wantFullSessionTitle =
      Boolean(options?.needSessionName) &&
      !status.session.name &&
      pickBestTranscriptTitle(tailTitles) === undefined;
    const wantFullSessionTurns =
      Boolean(options?.needTurns) && status.session.turnCount === undefined;
    const wantFullSessionCompactions =
      Boolean(options?.needCompactions) &&
      (status.session.compactionCount === undefined ||
        status.session.compactionDetails === undefined);

    let fullTitles: ExtractedSessionTitles | undefined;

    if (
      tailOffset > 0 &&
      !checkDeadline(deadline) &&
      (wantFullSessionCache ||
        wantFullSessionTtl ||
        wantFullSessionContext ||
        wantClaudeApiSpeed ||
        wantFullSessionTitle ||
        wantFullSessionTurns ||
        wantFullSessionCompactions)
    ) {
      const fullTotals = await scanFullSessionCache(handle, resolvedPath, stat, status.harness.id, {
        cacheDir: options?.cacheDir,
        now: explicitNow ?? Date.now(),
        maxScanBytes: maxSessionScanBytes,
        deadlineMs: deadline.deadlineMs,
        deadline,
      });
      if (fullTotals) {
        isFullSessionCacheScan = true;
        sawUsage = fullTotals.sawUsage;
        sawMainCacheTokens = fullTotals.sawMainCacheTokens;
        sumInput = fullTotals.sumInput;
        sumOutput = fullTotals.sumOutput;
        mainCacheTotalInput = fullTotals.mainCacheTotalInput;
        mainSumCacheRead = fullTotals.mainSumCacheRead;
        mainSumCacheWrite = fullTotals.mainSumCacheWrite;
        mainRecordCount = fullTotals.mainRecordCount;
        mainInclusiveCount = fullTotals.mainInclusiveCount;
        sessionMetrics.turnCount = fullTotals.turnCount;
        sessionMetrics.compactionAuto = fullTotals.compactionAuto;
        sessionMetrics.compactionManual = fullTotals.compactionManual;
        sessionMetrics.compactionUnknown = fullTotals.compactionUnknown;
        sessionMetrics.compactionReclaimedTokens = fullTotals.compactionReclaimedTokens;
        fullTitles = {
          customTitle: fullTotals.customTitle,
          aiTitle: fullTotals.aiTitle,
          agentName: fullTotals.agentName,
          summaryTitle: fullTotals.summaryTitle,
        };
        if (fullTotals.observedCacheTtlSeconds !== undefined) {
          observedCacheTtlSeconds = fullTotals.observedCacheTtlSeconds;
        }
        if (
          fullTotals.lastCacheAnchorMs !== undefined &&
          (lastCacheAnchorMs === undefined || fullTotals.lastCacheAnchorMs > lastCacheAnchorMs)
        ) {
          lastCacheAnchorMs = fullTotals.lastCacheAnchorMs;
        }
        if (
          fullTotals.latestContextTokens !== undefined &&
          !sessionMetrics.latestContextFromCompaction
        ) {
          sessionMetrics.latestContextTokens = fullTotals.latestContextTokens;
        }
      }
    }

    const allMainInclusive = mainRecordCount > 0 && mainInclusiveCount === mainRecordCount;

    const transcriptSpanMs =
      firstTimestampMs !== undefined && lastTimestampMs !== undefined
        ? Math.max(0, lastTimestampMs - firstTimestampMs)
        : undefined;

    const derivedDurationMs =
      firstTimestampMs !== undefined
        ? explicitNow !== undefined
          ? Math.max(transcriptSpanMs ?? 0, Math.max(0, explicitNow - firstTimestampMs))
          : transcriptSpanMs
        : undefined;

    const nextDurationMs = status.session.durationMs ?? derivedDurationMs;

    // Effective active duration & transcript token speed (optional rolling window)
    let effectiveDurationMs = activeDurationMs;
    let speedInputTokens = measuredInputTokens;
    let speedOutputTokens = measuredOutputTokens;

    // A planner start without an end can span an arbitrary user idle gap.
    const allowSpanFallback = !(isAgy && sawPlannerStart);
    if (
      allowSpanFallback &&
      effectiveDurationMs <= 0 &&
      transcriptSpanMs !== undefined &&
      transcriptSpanMs > 0
    ) {
      effectiveDurationMs = transcriptSpanMs;
      speedInputTokens = mainCacheTotalInput;
      speedOutputTokens = sumOutput;
    } else if (
      allowSpanFallback &&
      effectiveDurationMs <= 0 &&
      Number.isFinite(stat.mtimeMs) &&
      firstTimestampMs !== undefined
    ) {
      const fallbackDt = stat.mtimeMs - firstTimestampMs;
      if (fallbackDt >= MIN_SPEED_DURATION_MS && fallbackDt <= MAX_ACTIVE_TURN_MS) {
        effectiveDurationMs = fallbackDt;
        speedInputTokens = mainCacheTotalInput;
        speedOutputTokens = sumOutput;
      }
    }

    let nextSpeed: TokenSpeedInfo | undefined = status.speed;
    const allowSpeedUpdate = options?.needSpeed !== false;
    if (
      allowSpeedUpdate &&
      nextSpeed === undefined &&
      claudeApiDurationMs !== undefined &&
      isFullSessionCacheScan &&
      sawUsage &&
      sumOutput > 0
    ) {
      const apiSec = claudeApiDurationMs / 1000;
      nextSpeed = {
        outputTokPerSec: round2(sumOutput / apiSec),
        inputTokPerSec: round2(mainCacheTotalInput / apiSec),
        totalTokPerSec: round2((mainCacheTotalInput + sumOutput) / apiSec),
        source: 'api-duration',
      };
    }

    if (allowSpeedUpdate && speedWindowSec > 0 && speedSamples.length > 0) {
      const refTs = explicitNow ?? lastTimestampMs;
      if (refTs !== undefined) {
        const cutoff = refTs - speedWindowSec * 1000;
        let allMeasured = true;
        let windowActiveMs = 0;
        let windowInputTokens = 0;
        let windowOutputTokens = 0;
        for (const sample of speedSamples) {
          if (sample.ts >= cutoff && sample.ts <= refTs) {
            if (!sample.measured) allMeasured = false;
            windowActiveMs += sample.activeMs;
            windowInputTokens += sample.deltaIn;
            windowOutputTokens += sample.deltaOut;
          }
        }
        // Inferred event gaps may include tool execution. Only explicit API
        // timings may supersede authoritative Claude session throughput.
        const preserveApi =
          status.harness.id === 'claude' && nextSpeed?.source === 'api-duration' && !allMeasured;
        if (!preserveApi && windowActiveMs >= minSampleMs) {
          const elapsedSec = windowActiveMs / 1000;
          nextSpeed = {
            outputTokPerSec: round2(windowOutputTokens / elapsedSec),
            inputTokPerSec: round2(windowInputTokens / elapsedSec),
            totalTokPerSec: round2((windowInputTokens + windowOutputTokens) / elapsedSec),
            source: 'transcript',
          };
        }
      }
    }

    if (
      allowSpeedUpdate &&
      nextSpeed === undefined &&
      sawUsage &&
      effectiveDurationMs >= minSampleMs
    ) {
      const elapsedSec = effectiveDurationMs / 1000;
      nextSpeed = {
        outputTokPerSec: round2(speedOutputTokens / elapsedSec),
        inputTokPerSec: round2(speedInputTokens / elapsedSec),
        totalTokPerSec: round2((speedInputTokens + speedOutputTokens) / elapsedSec),
        source: 'transcript',
      };
    }

    if (
      options?.needSpeed &&
      !checkDeadline(deadline) &&
      nextSpeed?.source === 'api-duration' &&
      !status.speed &&
      claudeApiDurationMs !== undefined
    ) {
      trackApiSpeed(
        { ...status, speed: nextSpeed, tokens: { input: mainCacheTotalInput, output: sumOutput } },
        explicitNow ?? Date.now(),
        options.cacheDir,
      );
    }

    if (
      nextSpeed?.source === 'transcript' &&
      speedSamples.length &&
      (isAgy || status.harness.id === 'claude')
    ) {
      attachSpeedBatches(
        nextSpeed,
        speedSamples.map((sample) => ({
          ms: sample.activeMs,
          wallMs: sample.wallMs,
          apiMs: sample.measured ? sample.activeMs : undefined,
          input: sample.deltaIn,
          output: sample.deltaOut,
        })),
      );
    }

    const nextApiDurationMs =
      status.session.apiDurationMs ?? (activeDurationMs > 0 ? activeDurationMs : undefined);

    const wantSessionVolumes =
      Boolean(options?.needSessionCache || options?.needSessionCacheVolumes) &&
      (status.harness.id === 'agy' || status.harness.id === 'claude');
    const coversLiveCache =
      sawMainCacheTokens &&
      isFullSessionCacheScan &&
      mainSumCacheRead >= (status.tokens?.turnCachedRead ?? 0) &&
      mainSumCacheWrite >= (status.tokens?.turnCachedWrite ?? 0);

    const canUpgradeSessionCacheVolumes = wantSessionVolumes && coversLiveCache;

    // Context-scoped totals are only replaced by full-session sums (tail-only sums would undercount).
    let replaceContextTotals = wantSessionTokens && isFullSessionCacheScan;
    // Claude Code / AGY subagents write their own transcripts; fold them into the session totals.
    let subagentUsage: SubagentUsageTotals | undefined;
    if (
      replaceContextTotals &&
      sawUsage &&
      (status.harness.id === 'claude' || status.harness.id === 'agy')
    ) {
      if (checkDeadline(deadline)) {
        // Deadline already reached before scanning subagents: avoid promoting main-only totals to session scope.
        replaceContextTotals = false;
      } else {
        subagentUsage = await scanSubagentUsage(resolvedPath, status.harness.id, {
          cacheDir: options?.cacheDir,
          now: explicitNow ?? Date.now(),
          maxBytes: maxSessionScanBytes,
          deadlineMs: deadline.deadlineMs,
          deadline,
        });
        if (deadline.exceeded) {
          // Aborted mid-subagent scan: never promote partial/main-only totals as complete session totals.
          replaceContextTotals = false;
          subagentUsage = undefined;
        }
      }
    }

    let nextTokens = status.tokens;
    if (sawUsage) {
      const prevSemantics = getTokenCacheSemantics(status.tokens);
      const inputFromTranscript = replaceContextTotals || status.tokens?.input === undefined;
      const hadExistingCache =
        status.tokens?.cachedRead !== undefined || status.tokens?.cachedWrite !== undefined;
      const fillMissingCacheFromTranscript =
        !hadExistingCache && sawMainCacheTokens && (isFullSessionCacheScan || inputFromTranscript);
      const input = replaceContextTotals ? sumInput : (status.tokens?.input ?? sumInput);
      const output = replaceContextTotals
        ? sumOutput + (subagentUsage?.output ?? 0)
        : (status.tokens?.output ?? sumOutput);
      const cachedRead = canUpgradeSessionCacheVolumes
        ? mainSumCacheRead
        : hadExistingCache
          ? status.tokens?.cachedRead
          : fillMissingCacheFromTranscript
            ? mainSumCacheRead
            : undefined;
      const cachedWrite = canUpgradeSessionCacheVolumes
        ? mainSumCacheWrite
        : hadExistingCache
          ? status.tokens?.cachedWrite
          : fillMissingCacheFromTranscript
            ? mainSumCacheWrite
            : undefined;
      const upgradedCacheVolumes =
        canUpgradeSessionCacheVolumes || (isFullSessionCacheScan && fillMissingCacheFromTranscript);
      const effectiveInputIncludesCache =
        inputFromTranscript && mainRecordCount > 0
          ? allMainInclusive
          : prevSemantics?.inputIncludesCache;
      // Session totals count every cache read/write, even when `cachedRead`/`cachedWrite` stay turn-scoped.
      const cacheSumForTotal = replaceContextTotals
        ? mainSumCacheRead + mainSumCacheWrite
        : upgradedCacheVolumes ||
            fillMissingCacheFromTranscript ||
            prevSemantics?.cacheScope === 'session'
          ? (cachedRead ?? 0) + (cachedWrite ?? 0)
          : 0;
      const derivedTotal =
        (effectiveInputIncludesCache === true
          ? Math.max(input, cacheSumForTotal) + output
          : inputFromTranscript && mainInclusiveCount > 0 && !allMainInclusive
            ? Math.max(mainCacheTotalInput, input) + output
            : input + output + cacheSumForTotal) + (subagentUsage?.input ?? 0);
      const total = replaceContextTotals ? derivedTotal : (status.tokens?.total ?? derivedTotal);
      // Session input reported cache-inclusive (non-cached + cache read + cache write), matching
      // Claude Code's own cache-inclusive `total_input_tokens` and keeping `in + out === tot`
      // (subagent transcripts included).
      // Anthropic `input_tokens` alone is only the uncached remainder (~1-10 per cached call).
      const sessionInput = replaceContextTotals ? Math.max(0, derivedTotal - output) : input;
      nextTokens = {
        ...status.tokens,
        input: sessionInput,
        output,
        cachedRead,
        cachedWrite,
        total,
      };
      setTokenCacheSemantics(nextTokens, {
        ...prevSemantics,
        ...(upgradedCacheVolumes ? { cacheScope: 'session' as const } : {}),
        ...(replaceContextTotals
          ? { inputIncludesCache: true }
          : inputFromTranscript && mainRecordCount > 0
            ? { inputIncludesCache: allMainInclusive }
            : {}),
        ...(upgradedCacheVolumes && mainCacheTotalInput > 0
          ? { sessionCacheTotalInput: mainCacheTotalInput }
          : {}),
        ...(replaceContextTotals ? { totalsScope: 'session' as const } : {}),
      });
    }

    // Session-level prompt cache hitRatio for AGY, Claude (when native `prompt_cache.hit_ratio`
    // is absent and session cache was requested), or any harness missing `hitRatio`.
    // Never clobber a positive live `hitRatio` with `0` from an unflushed or write-only transcript.
    let nextPromptCache = status.promptCache;
    const canUpdateHitRatio =
      status.promptCache?.hitRatio === undefined ||
      status.harness.id === 'agy' ||
      (status.harness.id === 'claude' &&
        Boolean(options?.needSessionCache) &&
        !hasNativePromptCacheHitRatio(status));
    if (
      sawUsage &&
      sawMainCacheTokens &&
      canUpdateHitRatio &&
      mainCacheTotalInput > 0 &&
      (!harnessUsesTranscriptSessionCache || coversLiveCache)
    ) {
      const hasPositiveLiveRatio =
        status.promptCache?.hitRatio !== undefined && status.promptCache.hitRatio > 0;
      if (mainSumCacheRead > 0 || !hasPositiveLiveRatio) {
        const sessionRatio = Math.min(1, Math.max(0, mainSumCacheRead / mainCacheTotalInput));
        nextPromptCache = {
          ...nextPromptCache,
          hitRatio: sessionRatio,
        };
      }
    }

    // Transcript prompt-cache fallback anchor when native expiresAt & warm are both absent.
    if (
      options?.needCacheAnchor &&
      status.promptCache?.expiresAt === undefined &&
      status.promptCache?.warm === undefined &&
      lastCacheAnchorMs !== undefined
    ) {
      const fallbackTtlSec = resolveFallbackCacheTtlSeconds(
        options.fallbackCacheTtlSeconds,
        status.promptCache?.ttlSeconds,
        observedCacheTtlSeconds,
      );
      const fallbackTtlMs = fallbackTtlSec * 1000;
      const cacheNow = explicitNow ?? Date.now();
      const expiresAt = lastCacheAnchorMs + fallbackTtlMs;
      const isActiveTurn =
        lastRealUserMs !== undefined &&
        (lastTurnEndMs === undefined || lastRealUserMs > lastTurnEndMs) &&
        cacheNow - lastRealUserMs <= MAX_CACHE_ACTIVE_TURN_MS;
      const warm = isActiveTurn || expiresAt > cacheNow;

      nextPromptCache = {
        ...nextPromptCache,
        expiresAt,
        warm,
        ttlSeconds: fallbackTtlSec,
        ...(isActiveTurn ? { ttlLabel: 'HOT' } : {}),
      };
    }

    let nextContextWindow = status.contextWindow;
    if (sessionMetrics.latestContextTokens !== undefined && !hasExactContextTokens(status)) {
      const existingCw = status.contextWindow;
      const existingMeta = getContextWindowMeta(existingCw);
      const staleZeroPct =
        sessionMetrics.latestContextTokens > 0 &&
        existingCw?.usedPercent === 0 &&
        (existingCw.remainingPercent === undefined ||
          existingCw.remainingPercent === 0 ||
          existingCw.remainingPercent === 100);
      const derivedCw = deriveContextWindow({
        usedTokens: sessionMetrics.latestContextTokens,
        maxTokens: existingCw?.maxTokens,
        usedPercent: staleZeroPct ? undefined : existingCw?.usedPercent,
        remainingPercent: staleZeroPct ? undefined : existingCw?.remainingPercent,
        usableThreshold: existingMeta?.usableThreshold,
        autoCompactTokenLimit: existingMeta?.autoCompactTokenLimit,
      });
      if (
        derivedCw &&
        !staleZeroPct &&
        existingMeta?.usableThreshold === undefined &&
        existingMeta?.autoCompactTokenLimit === undefined &&
        existingCw?.usablePercent !== undefined &&
        existingCw.usedPercent !== undefined
      ) {
        derivedCw.usablePercent = existingCw.usablePercent;
      }
      nextContextWindow = derivedCw;
    }

    const totalCompactions =
      sessionMetrics.compactionAuto +
      sessionMetrics.compactionManual +
      sessionMetrics.compactionUnknown;
    const nextTurnCount =
      status.session.turnCount ??
      (sessionMetrics.turnCount > 0 ? sessionMetrics.turnCount : undefined);
    const nextCompactionCount =
      status.session.compactionCount ??
      (totalCompactions > 0 ? totalCompactions : options?.needCompactions ? 0 : undefined);
    const nextCompactionDetails: CompactionDetailsInfo | undefined =
      status.session.compactionDetails ??
      (totalCompactions > 0 || options?.needCompactions
        ? {
            auto: sessionMetrics.compactionAuto,
            manual: sessionMetrics.compactionManual,
            unknown: sessionMetrics.compactionUnknown,
            reclaimedTokens: sessionMetrics.compactionReclaimedTokens,
          }
        : undefined);

    const effectiveTitles: ExtractedSessionTitles = {
      customTitle: tailTitles.customTitle ?? fullTitles?.customTitle,
      aiTitle: tailTitles.aiTitle ?? fullTitles?.aiTitle,
      agentName: tailTitles.agentName ?? fullTitles?.agentName,
      summaryTitle: tailTitles.summaryTitle ?? fullTitles?.summaryTitle,
    };
    const nextSessionName = status.session.name ?? pickBestTranscriptTitle(effectiveTitles);

    return {
      ...status,
      session: {
        ...status.session,
        ...(nextSessionName !== undefined ? { name: nextSessionName } : {}),
        durationMs: nextDurationMs,
        ...(nextApiDurationMs !== undefined ? { apiDurationMs: nextApiDurationMs } : {}),
        ...(nextTurnCount !== undefined ? { turnCount: nextTurnCount } : {}),
        ...(nextCompactionCount !== undefined ? { compactionCount: nextCompactionCount } : {}),
        ...(nextCompactionDetails !== undefined
          ? { compactionDetails: nextCompactionDetails }
          : {}),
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

export const AGY_CLOCK_CACHE_NAMESPACE = 'agy-clock';
const AGY_CLOCK_CACHE_TTL_MS = 24 * 60 * 60 * 1_000;
const AGY_CLOCK_HEARTBEAT_MS = 5 * 60 * 1_000;
const AGY_CLOCK_CACHE_VERSION = 1;

export interface AgyClockEnrichOptions {
  now?: number;
  cacheDir?: string;
}

interface AgyClockCacheEntry {
  v: 1;
  startedAtMs: number;
  writtenAtMs: number;
}

/**
 * Fallback session clock for Antigravity CLI (`agy`) before a transcript file exists or
 * receives its first timestamped record (Turn 0). Anchors `startedAtMs` in cache per
 * `session.id` / `conversation_id` so subsequent Turn-0 statusline refreshes advance live
 * without disk writes on every call, and yields automatically once `enrichTranscript`
 * populates `session.durationMs`.
 */
export function enrichAgySessionClock(
  status: NormalizedStatusContext,
  options?: AgyClockEnrichOptions,
): NormalizedStatusContext {
  if (status.harness.id !== 'agy' || status.session.durationMs !== undefined) {
    return status;
  }

  const sessionId = status.session.id?.trim();
  if (!sessionId) {
    return status;
  }

  const now = options?.now ?? Date.now();
  if (!Number.isFinite(now)) {
    return status;
  }

  const cacheOpts = options?.cacheDir ? { cacheDir: options.cacheDir, now } : { now };

  try {
    const rawPrev = readCache<AgyClockCacheEntry>(
      AGY_CLOCK_CACHE_NAMESPACE,
      sessionId,
      AGY_CLOCK_CACHE_TTL_MS,
      cacheOpts,
    );
    const prev =
      rawPrev &&
      rawPrev.v === AGY_CLOCK_CACHE_VERSION &&
      typeof rawPrev.startedAtMs === 'number' &&
      Number.isFinite(rawPrev.startedAtMs)
        ? rawPrev
        : null;

    if (!prev) {
      writeCache<AgyClockCacheEntry>(
        AGY_CLOCK_CACHE_NAMESPACE,
        sessionId,
        { v: AGY_CLOCK_CACHE_VERSION, startedAtMs: now, writtenAtMs: now },
        AGY_CLOCK_CACHE_TTL_MS,
        { ...cacheOpts, skipPrune: true },
      );
      return {
        ...status,
        session: {
          ...status.session,
          durationMs: 0,
        },
      };
    }

    const writtenAtMs =
      typeof prev.writtenAtMs === 'number' && Number.isFinite(prev.writtenAtMs)
        ? prev.writtenAtMs
        : prev.startedAtMs;
    if (now - writtenAtMs >= AGY_CLOCK_HEARTBEAT_MS) {
      writeCache<AgyClockCacheEntry>(
        AGY_CLOCK_CACHE_NAMESPACE,
        sessionId,
        { ...prev, writtenAtMs: now },
        AGY_CLOCK_CACHE_TTL_MS,
        { ...cacheOpts, skipPrune: true },
      );
    }

    const durationMs = Math.max(0, Math.round(now - prev.startedAtMs));
    return {
      ...status,
      session: {
        ...status.session,
        durationMs,
      },
    };
  } catch {
    return status;
  }
}

export interface AgySessionNameEnrichOptions {
  homeDir?: string;
  agyConfigDir?: string;
  env?: NodeJS.ProcessEnv;
}

const MAX_AGY_ANNOTATION_BYTES = 64 * 1024;
const PBTXT_TITLE_FIELD_RE = /(?:^|[\s;,{])title\s*:\s*/g;

function decodePbtxtQuotedLiteral(
  input: string,
  startIdx: number,
): { value: string; nextIdx: number } | null {
  const quote = input[startIdx];
  if (quote !== '"' && quote !== "'") {
    return null;
  }

  let out = '';
  const rawBytes: number[] = [];
  const flushBytes = (): void => {
    if (rawBytes.length > 0) {
      out += Buffer.from(rawBytes).toString('utf8');
      rawBytes.length = 0;
    }
  };

  let i = startIdx + 1;
  while (i < input.length) {
    const ch = input[i]!;
    if (ch === quote) {
      flushBytes();
      return { value: out, nextIdx: i + 1 };
    }
    if (ch === '\\' && i + 1 < input.length) {
      const next = input[i + 1]!;
      // Octal UTF-8 byte escape: \OOO (1-3 octal digits)
      if (next >= '0' && next <= '7') {
        let oct = next;
        let consumed = 2;
        if (i + 2 < input.length && input[i + 2]! >= '0' && input[i + 2]! <= '7') {
          oct += input[i + 2]!;
          consumed = 3;
          if (i + 3 < input.length && input[i + 3]! >= '0' && input[i + 3]! <= '7') {
            oct += input[i + 3]!;
            consumed = 4;
          }
        }
        rawBytes.push(Number.parseInt(oct, 8) & 0xff);
        i += consumed;
        continue;
      }
      // Hex byte escape: \xHH (1-2 hex digits)
      if ((next === 'x' || next === 'X') && i + 2 < input.length) {
        const hexMatch = /^[0-9a-fA-F]{1,2}/.exec(input.slice(i + 2));
        if (hexMatch?.[0]) {
          rawBytes.push(Number.parseInt(hexMatch[0], 16) & 0xff);
          i += 2 + hexMatch[0].length;
          continue;
        }
      }
      // Unicode \uXXXX escape
      if (next === 'u' && i + 5 < input.length) {
        const hex = input.slice(i + 2, i + 6);
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          flushBytes();
          out += String.fromCharCode(Number.parseInt(hex, 16));
          i += 6;
          continue;
        }
      }
      // Unicode \UXXXXXXXX escape
      if (next === 'U' && i + 9 < input.length) {
        const hex = input.slice(i + 2, i + 10);
        if (/^[0-9a-fA-F]{8}$/.test(hex)) {
          const cp = Number.parseInt(hex, 16);
          if (cp <= 0x10ffff) {
            flushBytes();
            out += String.fromCodePoint(cp);
            i += 10;
            continue;
          }
        }
      }

      flushBytes();
      switch (next) {
        case 'n':
          out += '\n';
          break;
        case 'r':
          out += '\r';
          break;
        case 't':
          out += '\t';
          break;
        case '"':
          out += '"';
          break;
        case "'":
          out += "'";
          break;
        case '\\':
          out += '\\';
          break;
        case 'b':
          out += '\b';
          break;
        case 'f':
          out += '\f';
          break;
        case 'v':
          out += '\v';
          break;
        case 'a':
          out += '\x07';
          break;
        default:
          out += next;
          break;
      }
      i += 2;
      continue;
    }

    flushBytes();
    out += ch;
    i += 1;
  }

  return null;
}

/**
 * Parse the protobuf-text `title:"..."` field from an Antigravity CLI annotation `.pbtxt` file.
 * Supports adjacent quoted literals, `\"`, `\\`, `\n`, `\uXXXX`, `\UXXXXXXXX`, `\xHH`, and
 * multi-byte UTF-8 octal escapes (`\344\270\255`). Normalizes embedded newlines to spaces.
 */
export function parsePbtxtTitle(content: string): string | undefined {
  if (!content) {
    return undefined;
  }

  let lastTitle: string | undefined;
  PBTXT_TITLE_FIELD_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = PBTXT_TITLE_FIELD_RE.exec(content)) !== null) {
    let cursor = match.index + match[0].length;
    let combined = '';
    let matchedAny = false;

    while (cursor < content.length) {
      while (cursor < content.length && /\s/.test(content[cursor]!)) {
        cursor += 1;
      }
      const literal = decodePbtxtQuotedLiteral(content, cursor);
      if (!literal) {
        break;
      }
      combined += literal.value;
      matchedAny = true;
      cursor = literal.nextIdx;
    }

    if (matchedAny) {
      const normalized = combined.replace(/[\r\n]+/g, ' ').trim();
      if (normalized.length > 0) {
        lastTitle = normalized;
      }
      PBTXT_TITLE_FIELD_RE.lastIndex = cursor;
    }
  }

  return lastTitle;
}

/**
 * Enrich an Antigravity CLI (`agy`) `NormalizedStatusContext` with the asynchronously generated
 * conversation title stored in `<agyConfigDir>/annotations/<id>.pbtxt` (falling back to
 * `~/.gemini/antigravity/annotations/<id>.pbtxt`). Never clobbers an existing `session.name`
 * and never throws.
 */
export function enrichAgySessionName(
  status: NormalizedStatusContext,
  options?: AgySessionNameEnrichOptions,
): NormalizedStatusContext {
  if (status.harness.id !== 'agy' || status.session.name?.trim()) {
    return status;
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

  pushId(extractConversationId(status));
  pushId(status.session.id);
  if (status.session.transcriptPath) {
    const brainMatch = BRAIN_ID_RE.exec(status.session.transcriptPath);
    if (brainMatch?.[1]) {
      pushId(brainMatch[1]);
    }
  }

  if (candidateIds.length === 0) {
    return status;
  }

  const homeDir = path.resolve(
    options?.homeDir?.trim() || options?.env?.HOME?.trim() || os.homedir(),
  );
  const agyConfigDir = options?.agyConfigDir?.trim()
    ? path.resolve(expandHome(options.agyConfigDir.trim(), homeDir))
    : path.join(homeDir, '.gemini', 'antigravity-cli');
  const legacyAgyDir = path.join(homeDir, '.gemini', 'antigravity');
  const candidateDirs =
    agyConfigDir === legacyAgyDir ? [agyConfigDir] : [agyConfigDir, legacyAgyDir];

  for (const id of candidateIds) {
    for (const dir of candidateDirs) {
      const filePath = path.join(dir, 'annotations', `${id}.pbtxt`);
      try {
        const stat = fsSync.lstatSync(filePath);
        if (
          !stat.isFile() ||
          stat.isSymbolicLink() ||
          stat.size <= 0 ||
          stat.size > MAX_AGY_ANNOTATION_BYTES
        ) {
          continue;
        }
        const raw = fsSync.readFileSync(filePath, 'utf8');
        const title = parsePbtxtTitle(raw);
        if (title) {
          return {
            ...status,
            session: {
              ...status.session,
              name: title,
            },
          };
        }
      } catch {
        // Missing or unreadable annotation file — try next candidate
      }
    }
  }

  return status;
}
