import { attachSpeedBatches, type SpeedBatch } from '../core/throughput.js';
import type {
  AdapterParseOptions,
  CompactionDetailsInfo,
  HarnessAdapter,
  NormalizedStatusContext,
  PromptCacheInfo,
  TokenSpeedInfo,
} from '../core/types.js';
import { getTerminalWidth } from '../render/width.js';
import {
  asBoolean,
  asNonNegNumber,
  asNumber,
  asPosNumber,
  asString,
  clamp,
  computeAdditiveCacheHitRatio,
  deriveContextWindow,
  inferModelContextWindow,
  isRecord,
  parseContextWindowOverride,
  parsePromptCacheTtl,
  parseTimestampToEpochMs,
  resolveColorLevel,
  round1,
  round2,
  setTokenCacheSemantics,
} from './shared.js';

const PI_PRODUCTS = new Set([
  'pi',
  'pi-coding-agent',
  '@earendil-works/pi-coding-agent',
  '@mariozechner/pi-coding-agent',
]);

/**
 * Detect whether a raw JSON payload came from the Pi Coding Agent (`pi`) extension bridge.
 */
export function detectPiPayload(payload: unknown): number {
  if (!isRecord(payload)) {
    return 0;
  }

  const harnessField = asString(payload.harness)?.toLowerCase();
  if (harnessField === 'pi') {
    return 1.0;
  }

  const productField = asString(payload.product)?.toLowerCase();
  if (productField && PI_PRODUCTS.has(productField)) {
    return 1.0;
  }

  return 0;
}

export function parsePiPayload(
  payload: unknown,
  options?: AdapterParseOptions,
): NormalizedStatusContext {
  const root = isRecord(payload) ? payload : {};
  const now = options?.now ?? Date.now();
  const modelRaw = isRecord(root.model) ? root.model : undefined;
  const thinkingRaw = isRecord(root.thinking) ? root.thinking : undefined;
  const workspaceRaw = isRecord(root.workspace) ? root.workspace : undefined;
  const cwRaw = isRecord(root.context_window) ? root.context_window : undefined;
  const currentUsageRaw = cwRaw && isRecord(cwRaw.current_usage) ? cwRaw.current_usage : undefined;
  const promptCacheRaw = isRecord(root.prompt_cache) ? root.prompt_cache : undefined;
  const costRaw = isRecord(root.cost) ? root.cost : undefined;
  const sessionRaw = isRecord(root.session) ? root.session : undefined;
  const speedRaw = isRecord(root.speed) ? root.speed : undefined;
  const vcsRaw = isRecord(root.vcs) ? root.vcs : undefined;

  // Model & Thinking
  const modelId = asString(modelRaw?.id);
  const modelDisplayName = asString(modelRaw?.display_name) ?? asString(modelRaw?.name) ?? modelId;
  const modelProvider = asString(modelRaw?.provider);
  const modelSupportsReasoning = asBoolean(modelRaw?.reasoning);
  // Pi reports level `off` for models without reasoning support. Drop it there, so only reasoning
  // models show an effort (`off` still means "thinking turned off" on those).
  const thinkingLevel =
    modelSupportsReasoning === false
      ? undefined
      : (asString(thinkingRaw?.level)?.toLowerCase() ??
        asString(modelRaw?.thinking_level)?.toLowerCase() ??
        asString(root.thinking_level)?.toLowerCase());
  const explicitThinkingEnabled = asBoolean(thinkingRaw?.enabled);
  const thinkingEnabled =
    modelSupportsReasoning === false
      ? false
      : (explicitThinkingEnabled ??
        (thinkingLevel !== undefined
          ? thinkingLevel !== 'off' && thinkingLevel !== 'none'
          : modelSupportsReasoning));

  const model = modelDisplayName
    ? {
        id: modelId,
        displayName: modelDisplayName,
        ...(thinkingLevel ? { reasoningEffort: thinkingLevel } : {}),
        ...(modelProvider ? { provider: modelProvider } : {}),
      }
    : undefined;

  // Context window & tokens (Pi's usage.input is uncached / additive: prompt = input + cacheRead + cacheWrite)
  const maxTokens =
    asPosNumber(cwRaw?.context_window_size) ??
    asPosNumber(cwRaw?.max_tokens) ??
    asPosNumber(modelRaw?.context_window);

  const turnInput = asNonNegNumber(currentUsageRaw?.input_tokens);
  const turnOutput = asNonNegNumber(currentUsageRaw?.output_tokens);
  const turnCachedRead =
    asNonNegNumber(currentUsageRaw?.cache_read_input_tokens) ??
    asNonNegNumber(currentUsageRaw?.cache_read_tokens);
  const turnCachedWrite =
    asNonNegNumber(currentUsageRaw?.cache_write_input_tokens) ??
    asNonNegNumber(currentUsageRaw?.cache_write_tokens);

  const derivedTurnUsedTokens =
    turnInput !== undefined || turnCachedRead !== undefined || turnCachedWrite !== undefined
      ? (turnInput ?? 0) + (turnCachedRead ?? 0) + (turnCachedWrite ?? 0)
      : undefined;

  const explicitUsedTokens =
    asNonNegNumber(cwRaw?.used_tokens) ?? asNonNegNumber(cwRaw?.context_tokens);
  // Pi reports `null` right after a compaction: the size is unknown until the next response, and
  // the last turn's usage still describes the context before the compaction.
  const contextTokensUnknown = cwRaw !== undefined && cwRaw.used_tokens === null;
  const usedTokens =
    explicitUsedTokens ?? (contextTokensUnknown ? undefined : derivedTurnUsedTokens);

  const cwEnv = parseContextWindowOverride(options?.env);
  const modelContextHint =
    inferModelContextWindow(modelId) ?? inferModelContextWindow(modelDisplayName);
  const contextWindow = deriveContextWindow({
    usedTokens,
    maxTokens,
    usedPercent: asNumber(cwRaw?.used_percentage),
    remainingPercent: asNumber(cwRaw?.remaining_percentage),
    usableThreshold: asPosNumber(cwRaw?.usable_threshold_percent),
    overrideMaxTokens: cwEnv.override,
    fallbackMaxTokens: modelContextHint ?? cwEnv.fallback,
    usedTokensFromCurrentUsage: explicitUsedTokens === undefined && usedTokens !== undefined,
  });

  // Session-cumulative tokens + latest turn breakdown
  const totalInput = asNonNegNumber(cwRaw?.total_input_tokens);
  const totalOutput = asNonNegNumber(cwRaw?.total_output_tokens);
  const totalCacheRead = asNonNegNumber(cwRaw?.total_cache_read_tokens);
  const totalCacheWrite = asNonNegNumber(cwRaw?.total_cache_write_tokens);
  const hasSessionCache = totalCacheRead !== undefined || totalCacheWrite !== undefined;

  const tokensInput = totalInput ?? turnInput;
  const tokensOutput = totalOutput ?? turnOutput;
  const cachedRead = hasSessionCache ? totalCacheRead : turnCachedRead;
  const cachedWrite = hasSessionCache ? totalCacheWrite : turnCachedWrite;
  const explicitTotalTokens = asNonNegNumber(cwRaw?.total_tokens);
  const tokensTotal =
    explicitTotalTokens ??
    (tokensInput !== undefined ||
    tokensOutput !== undefined ||
    cachedRead !== undefined ||
    cachedWrite !== undefined
      ? (tokensInput ?? 0) +
        (tokensOutput ?? 0) +
        (hasSessionCache || (totalInput === undefined && totalOutput === undefined)
          ? (cachedRead ?? 0) + (cachedWrite ?? 0)
          : 0)
      : undefined);

  const tokens =
    tokensInput !== undefined ||
    tokensOutput !== undefined ||
    cachedRead !== undefined ||
    cachedWrite !== undefined
      ? {
          input: tokensInput,
          output: tokensOutput,
          cachedRead,
          cachedWrite,
          total: tokensTotal,
          ...(turnInput !== undefined ? { turnInput } : {}),
          ...(turnOutput !== undefined ? { turnOutput } : {}),
          ...(turnCachedRead !== undefined ? { turnCachedRead } : {}),
          ...(turnCachedWrite !== undefined ? { turnCachedWrite } : {}),
        }
      : undefined;

  setTokenCacheSemantics(tokens, {
    cacheScope: hasSessionCache ? 'session' : 'turn',
    inputIncludesCache: false,
    turnInputIncludesCache: false,
    ...(totalInput !== undefined || totalOutput !== undefined
      ? { totalsScope: 'session' as const }
      : {}),
  });

  // The extension's hit_ratio describes only the last call. Session widgets
  // need the ratio of cumulative counts, including uncached and write tokens.
  let cacheHitRatio =
    totalInput !== undefined && totalCacheRead !== undefined
      ? computeAdditiveCacheHitRatio(totalInput, totalCacheRead, totalCacheWrite)
      : undefined;
  if (cacheHitRatio === undefined && promptCacheRaw) {
    const rawHit = asNonNegNumber(promptCacheRaw.hit_ratio);
    if (rawHit !== undefined) {
      cacheHitRatio = clamp(rawHit > 1 ? rawHit / 100 : rawHit, 0, 1);
    }
  }
  if (cacheHitRatio === undefined) {
    cacheHitRatio = computeAdditiveCacheHitRatio(turnInput, turnCachedRead, turnCachedWrite);
  }

  let promptCache: PromptCacheInfo | undefined;
  if (promptCacheRaw || cacheHitRatio !== undefined) {
    const ttlSecondsRaw = asPosNumber(promptCacheRaw?.ttl_seconds);
    const parsedTtl = parsePromptCacheTtl(promptCacheRaw?.ttl ?? ttlSecondsRaw);
    const ttlSeconds = ttlSecondsRaw ?? parsedTtl.ttlSeconds;
    const ttlLabel = parsedTtl.ttlLabel;
    const expiresAt = parseTimestampToEpochMs(promptCacheRaw?.expires_at);
    const explicitWarm = asBoolean(promptCacheRaw?.warm);
    const warm = explicitWarm ?? (expiresAt !== undefined ? expiresAt > now : undefined);
    const requests = asNonNegNumber(promptCacheRaw?.requests);
    const misses = asNonNegNumber(promptCacheRaw?.misses);
    const cacheWriteTokens = asNonNegNumber(promptCacheRaw?.cache_write_tokens);
    const missRecacheTokens = asNonNegNumber(promptCacheRaw?.miss_recache_tokens);
    const lastMissAt = parseTimestampToEpochMs(promptCacheRaw?.last_miss_at);
    const recacheTokensIfCold = asNonNegNumber(promptCacheRaw?.recache_tokens_if_cold);

    const candidate: PromptCacheInfo = {
      ...(cacheHitRatio !== undefined ? { hitRatio: cacheHitRatio } : {}),
      ...(warm !== undefined ? { warm } : {}),
      ...(ttlSeconds !== undefined ? { ttlSeconds } : {}),
      ...(ttlLabel ? { ttlLabel } : {}),
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      ...(requests !== undefined ? { requests: Math.floor(requests) } : {}),
      ...(misses !== undefined ? { misses: Math.floor(misses) } : {}),
      ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
      ...(missRecacheTokens !== undefined ? { missRecacheTokens } : {}),
      ...(lastMissAt !== undefined ? { lastMissAt } : {}),
      ...(recacheTokensIfCold !== undefined ? { recacheTokensIfCold } : {}),
    };
    if (Object.keys(candidate).length > 0) {
      promptCache = candidate;
    }
  }

  // Cost & durations
  const totalUsd = asNumber(costRaw?.total_usd) ?? asNumber(costRaw?.total_cost_usd);
  const inheritedUsd = asNonNegNumber(costRaw?.inherited_usd);
  const estimated = asBoolean(costRaw?.estimated);
  const durationMs =
    asNonNegNumber(costRaw?.total_duration_ms) ?? asNonNegNumber(sessionRaw?.duration_ms);
  const apiDurationMs =
    asNonNegNumber(costRaw?.total_api_duration_ms) ?? asNonNegNumber(sessionRaw?.api_duration_ms);
  const cost =
    totalUsd !== undefined || estimated !== undefined
      ? {
          ...(totalUsd !== undefined ? { totalUsd } : {}),
          ...(inheritedUsd ? { inheritedUsd } : {}),
          ...(estimated !== undefined ? { estimated } : {}),
        }
      : undefined;

  // Token speed (native from Pi extension stream/turn timing, or derived from api_duration_ms)
  let speed: TokenSpeedInfo | undefined;
  const nativeOutSpeed = asPosNumber(speedRaw?.output_tok_per_sec);
  const nativeInSpeed = asPosNumber(speedRaw?.input_tok_per_sec);
  const nativeTotalSpeed = asPosNumber(speedRaw?.total_tok_per_sec);
  if (
    nativeOutSpeed !== undefined ||
    nativeInSpeed !== undefined ||
    nativeTotalSpeed !== undefined
  ) {
    speed = {
      ...(nativeOutSpeed !== undefined ? { outputTokPerSec: round1(nativeOutSpeed) } : {}),
      ...(nativeInSpeed !== undefined ? { inputTokPerSec: round1(nativeInSpeed) } : {}),
      ...(nativeTotalSpeed !== undefined ? { totalTokPerSec: round1(nativeTotalSpeed) } : {}),
      source: 'api-duration',
    };
  } else if (!speedRaw && apiDurationMs !== undefined && apiDurationMs > 0) {
    const apiSec = apiDurationMs / 1000;
    const outRate =
      tokensOutput !== undefined && tokensOutput > 0 ? round1(tokensOutput / apiSec) : undefined;
    const inRate =
      tokensTotal !== undefined && tokensOutput !== undefined && tokensTotal > tokensOutput
        ? round1((tokensTotal - tokensOutput) / apiSec)
        : tokensInput !== undefined && tokensInput > 0
          ? round1(tokensInput / apiSec)
          : undefined;
    const totalRate =
      tokensTotal !== undefined && tokensTotal > 0 ? round1(tokensTotal / apiSec) : undefined;
    if (outRate !== undefined || inRate !== undefined || totalRate !== undefined) {
      speed = {
        ...(outRate !== undefined ? { outputTokPerSec: outRate } : {}),
        ...(inRate !== undefined ? { inputTokPerSec: inRate } : {}),
        ...(totalRate !== undefined ? { totalTokPerSec: totalRate } : {}),
        source: 'api-duration',
      };
    }
  }

  // Session counters & compactions
  const turnCount = asNonNegNumber(sessionRaw?.turn_count);
  if (speed && nativeOutSpeed && Array.isArray(root.speed_batches)) {
    const batches: SpeedBatch[] = [];
    for (const batch of root.speed_batches.slice(-128)) {
      if (!isRecord(batch)) continue;
      const input = asNonNegNumber(batch.input),
        output = asPosNumber(batch.output),
        ms = asPosNumber(batch.ms);
      if (input === undefined || !output || !ms) continue;
      batches.push({
        input,
        output,
        ms,
        apiMs: asPosNumber(batch.apiMs),
        wallMs: asPosNumber(batch.wallMs),
        streamed: batch.streamed === true,
        firstToken: batch.firstToken === true,
      });
    }
    if (batches.length) attachSpeedBatches(speed, batches);
  }

  const turnDurationMs = asNonNegNumber(sessionRaw?.turn_duration_ms);
  const compactionCount = asNonNegNumber(sessionRaw?.compaction_count);
  const compactionDetailsRaw =
    sessionRaw && isRecord(sessionRaw.compaction_details)
      ? sessionRaw.compaction_details
      : undefined;
  let compactionDetails: CompactionDetailsInfo | undefined;
  if (compactionDetailsRaw) {
    const auto = Math.floor(asNonNegNumber(compactionDetailsRaw.auto) ?? 0);
    const manual = Math.floor(asNonNegNumber(compactionDetailsRaw.manual) ?? 0);
    const unknown = Math.floor(asNonNegNumber(compactionDetailsRaw.unknown) ?? 0);
    const reclaimedTokens = Math.floor(asNonNegNumber(compactionDetailsRaw.reclaimed_tokens) ?? 0);
    if (auto > 0 || manual > 0 || unknown > 0 || reclaimedTokens > 0) {
      compactionDetails = { auto, manual, unknown, reclaimedTokens };
    }
  }

  const pendingInputCount = asNonNegNumber(root.pending_input_count);
  const toolConfirmationPending = asBoolean(root.tool_confirmation_pending);
  const explicitExceeds200k = asBoolean(root.exceeds_200k_tokens);
  const exceeds200k =
    explicitExceeds200k ??
    (contextWindow?.usedTokens !== undefined ? contextWindow.usedTokens > 200_000 : undefined);

  // VCS (branch provided directly by Pi's footerData; git/jj enrichers hydrate the rest)
  const vcsBranch = asString(vcsRaw?.branch);
  const vcsTypeRaw = asString(vcsRaw?.type)?.toLowerCase();
  const vcsType: 'git' | 'jj' | 'hg' =
    vcsTypeRaw === 'jj' ? 'jj' : vcsTypeRaw === 'hg' ? 'hg' : 'git';
  const vcs =
    vcsRaw && (vcsBranch !== undefined || asBoolean(vcsRaw.dirty) !== undefined)
      ? {
          type: vcsType,
          ...(vcsBranch ? { branch: vcsBranch } : {}),
          ...(asBoolean(vcsRaw.dirty) !== undefined ? { dirty: asBoolean(vcsRaw.dirty) } : {}),
        }
      : undefined;

  // Terminal width (Pi's footerContainer renders full width `width` with zero outer padding)
  const payloadWidth = asPosNumber(root.terminal_width);
  const terminalWidth =
    options?.terminalWidth ??
    (payloadWidth !== undefined
      ? Math.max(20, Math.floor(payloadWidth))
      : getTerminalWidth(120, options?.env, {
          probeTty: options?.env === undefined || options.env === process.env,
        }));

  const cwd = asString(workspaceRaw?.current_dir) ?? asString(root.cwd) ?? '';
  const projectDir = asString(workspaceRaw?.project_dir);

  return {
    harness: {
      id: 'pi',
      displayName: 'Pi',
      version: asString(root.version),
    },
    session: {
      id: asString(root.session_id),
      name: asString(root.session_name),
      agentState: asString(root.agent_state),
      ...(thinkingLevel ? { effort: thinkingLevel } : {}),
      ...(thinkingEnabled !== undefined ? { thinkingEnabled } : {}),
      ...(durationMs !== undefined ? { durationMs: round2(durationMs) } : {}),
      ...(apiDurationMs !== undefined ? { apiDurationMs: round2(apiDurationMs) } : {}),
      ...(turnDurationMs !== undefined ? { turnDurationMs: round2(turnDurationMs) } : {}),
      ...(turnCount !== undefined ? { turnCount: Math.floor(turnCount) } : {}),
      ...(compactionCount !== undefined ? { compactionCount: Math.floor(compactionCount) } : {}),
      ...(compactionDetails ? { compactionDetails } : {}),
      ...(pendingInputCount !== undefined
        ? { pendingInputCount: Math.floor(pendingInputCount) }
        : {}),
      ...(toolConfirmationPending !== undefined ? { toolConfirmationPending } : {}),
      ...(exceeds200k !== undefined ? { exceeds200k } : {}),
      transcriptPath: asString(root.transcript_path),
    },
    model,
    contextWindow,
    tokens,
    ...(promptCache ? { promptCache } : {}),
    ...(speed ? { speed } : {}),
    cost,
    workspace: {
      cwd,
      ...(projectDir ? { projectDir } : {}),
    },
    vcs,
    terminal: {
      width: terminalWidth,
      colorLevel: resolveColorLevel(options?.colorLevel, options?.env),
    },
    rawPayload: payload,
  };
}

export const piAdapter: HarnessAdapter = {
  id: 'pi',
  displayName: 'Pi',
  shortCode: 'PI',
  protocol: 'stdin-ansi',
  detect: detectPiPayload,
  parse: parsePiPayload,
};
