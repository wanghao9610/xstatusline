import type {
  AdapterParseOptions,
  HarnessAdapter,
  NormalizedStatusContext,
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
  computeInclusiveCacheHitRatio,
  deriveContextWindow,
  extractAnthropicCacheCreationTokens,
  extractWorktreeBasename,
  inferModelContextWindow,
  isRecord,
  parseContextWindowOverride,
  parsePromptCacheTtl,
  parseTimestampToEpochMs,
  resolveColorLevel,
  setTokenCacheSemantics,
} from './shared.js';

export type GenericParseOptions = AdapterParseOptions;

export function detectGenericPayload(payload: unknown): number {
  return isRecord(payload) ? 0.1 : 0;
}

export function parseGenericPayload(
  payload: unknown,
  options?: GenericParseOptions,
): NormalizedStatusContext {
  const root = isRecord(payload) ? payload : {};
  const workspaceRaw = isRecord(root.workspace) ? root.workspace : undefined;
  const costRaw = isRecord(root.cost) ? root.cost : undefined;
  const cwRaw = isRecord(root.context_window) ? root.context_window : undefined;
  const currentUsageRaw = cwRaw && isRecord(cwRaw.current_usage) ? cwRaw.current_usage : undefined;
  const tokensRaw = isRecord(root.tokens) ? root.tokens : undefined;
  const promptCacheRaw = isRecord(root.prompt_cache) ? root.prompt_cache : undefined;
  const vcsRaw = isRecord(root.vcs) ? root.vcs : isRecord(root.git) ? root.git : undefined;
  const vimRaw = isRecord(root.vim) ? root.vim : undefined;
  const effortRaw = isRecord(root.effort) ? root.effort : undefined;

  let model: NormalizedStatusContext['model'];
  if (typeof root.model === 'string' && root.model.length > 0) {
    model = { id: root.model, displayName: root.model };
  } else if (isRecord(root.model)) {
    const id = asString(root.model.id);
    const displayName = asString(root.model.display_name) ?? asString(root.model.name) ?? id;
    if (displayName) {
      model = {
        id,
        displayName,
        reasoningEffort: asString(root.model.effort) ?? asString(root.model.reasoning_level),
      };
    }
  }

  const currentPromptDetails =
    currentUsageRaw && isRecord(currentUsageRaw.prompt_tokens_details)
      ? currentUsageRaw.prompt_tokens_details
      : undefined;
  const currentInputDetails =
    currentUsageRaw && isRecord(currentUsageRaw.input_tokens_details)
      ? currentUsageRaw.input_tokens_details
      : undefined;
  const additiveTurnInput = asNonNegNumber(currentUsageRaw?.input_tokens);
  const inclusiveTurnInput =
    asNonNegNumber(currentUsageRaw?.prompt_tokens) ??
    asNonNegNumber(currentUsageRaw?.promptTokenCount) ??
    asNonNegNumber(currentUsageRaw?.prompt_token_count);
  const turnInput = additiveTurnInput ?? inclusiveTurnInput;
  const turnOutput =
    asNonNegNumber(currentUsageRaw?.output_tokens) ??
    asNonNegNumber(currentUsageRaw?.completion_tokens) ??
    asNonNegNumber(currentUsageRaw?.candidatesTokenCount) ??
    asNonNegNumber(currentUsageRaw?.candidates_token_count);
  const additiveTurnCachedRead =
    asNonNegNumber(currentUsageRaw?.cache_read_input_tokens) ??
    asNonNegNumber(currentUsageRaw?.cache_read_tokens);
  const inclusiveTurnCachedRead =
    asNonNegNumber(currentUsageRaw?.cached_input_tokens) ??
    asNonNegNumber(currentUsageRaw?.cached_prompt_text_tokens) ??
    asNonNegNumber(currentPromptDetails?.cached_tokens) ??
    asNonNegNumber(currentInputDetails?.cached_tokens) ??
    asNonNegNumber(currentUsageRaw?.cachedContentTokenCount) ??
    asNonNegNumber(currentUsageRaw?.cached_content_token_count);
  const turnCachedRead = additiveTurnCachedRead ?? inclusiveTurnCachedRead;
  const turnCachedWrite =
    extractAnthropicCacheCreationTokens(currentUsageRaw) ??
    asNonNegNumber(currentUsageRaw?.cache_write_input_tokens) ??
    asNonNegNumber(currentUsageRaw?.cache_write_tokens);
  const turnInputIncludesCache =
    (additiveTurnInput === undefined && inclusiveTurnInput !== undefined) ||
    (additiveTurnCachedRead === undefined && inclusiveTurnCachedRead !== undefined);

  let derivedTurnUsedTokens: number | undefined;
  if (turnInput !== undefined || turnCachedRead !== undefined || turnCachedWrite !== undefined) {
    derivedTurnUsedTokens = turnInputIncludesCache
      ? Math.max(turnInput ?? 0, (turnCachedRead ?? 0) + (turnCachedWrite ?? 0))
      : (turnInput ?? 0) + (turnCachedRead ?? 0) + (turnCachedWrite ?? 0);
  }

  const explicitContextTokens =
    asNonNegNumber(cwRaw?.used_tokens) ?? asNonNegNumber(cwRaw?.context_tokens);
  const hasPositiveExplicitContext =
    explicitContextTokens !== undefined && explicitContextTokens > 0;
  const usedTokens = hasPositiveExplicitContext
    ? explicitContextTokens
    : (derivedTurnUsedTokens ?? explicitContextTokens);
  const cwEnv = parseContextWindowOverride(options?.env);
  const modelContextHint =
    inferModelContextWindow(model?.id) ?? inferModelContextWindow(model?.displayName);
  const contextWindow = deriveContextWindow({
    usedTokens,
    maxTokens:
      asPosNumber(cwRaw?.context_window_size) ??
      asPosNumber(cwRaw?.model_context_window) ??
      asPosNumber(cwRaw?.max_tokens),
    usedPercent: asNumber(cwRaw?.used_percentage) ?? asNumber(cwRaw?.used_percent),
    remainingPercent: asNumber(cwRaw?.remaining_percentage) ?? asNumber(cwRaw?.remaining_percent),
    usableThreshold: asPosNumber(cwRaw?.auto_compact_threshold_percent),
    autoCompactTokenLimit: asPosNumber(cwRaw?.auto_compact_token_limit),
    overrideMaxTokens: cwEnv.override,
    fallbackMaxTokens: modelContextHint ?? cwEnv.fallback,
    usedTokensFromCurrentUsage:
      !hasPositiveExplicitContext &&
      (derivedTurnUsedTokens !== undefined || explicitContextTokens === 0),
  });

  const tokensPromptDetails =
    tokensRaw && isRecord(tokensRaw.prompt_tokens_details)
      ? tokensRaw.prompt_tokens_details
      : undefined;
  const tokensInputDetails =
    tokensRaw && isRecord(tokensRaw.input_tokens_details)
      ? tokensRaw.input_tokens_details
      : undefined;
  const additiveSessionInput =
    asNonNegNumber(tokensRaw?.input) ??
    asNonNegNumber(tokensRaw?.input_tokens) ??
    asNonNegNumber(cwRaw?.total_input_tokens) ??
    asNonNegNumber(cwRaw?.input_tokens);
  const inclusiveSessionInput =
    asNonNegNumber(tokensRaw?.prompt_tokens) ??
    asNonNegNumber(tokensRaw?.promptTokenCount) ??
    asNonNegNumber(cwRaw?.prompt_tokens);
  const sessionInput = additiveSessionInput ?? inclusiveSessionInput;
  const tokensInput = sessionInput ?? turnInput;
  const tokensOutput =
    asNonNegNumber(tokensRaw?.output) ??
    asNonNegNumber(tokensRaw?.output_tokens) ??
    asNonNegNumber(tokensRaw?.completion_tokens) ??
    asNonNegNumber(cwRaw?.total_output_tokens) ??
    asNonNegNumber(cwRaw?.output_tokens) ??
    turnOutput;

  const additiveSessionRead =
    asNonNegNumber(tokensRaw?.cachedRead) ??
    asNonNegNumber(tokensRaw?.cache_read_input_tokens) ??
    asNonNegNumber(tokensRaw?.cache_read_tokens) ??
    asNonNegNumber(cwRaw?.cache_read_input_tokens) ??
    asNonNegNumber(cwRaw?.cache_read_tokens);
  const inclusiveSessionRead =
    asNonNegNumber(tokensRaw?.cached_input_tokens) ??
    asNonNegNumber(tokensRaw?.cached_prompt_text_tokens) ??
    asNonNegNumber(tokensPromptDetails?.cached_tokens) ??
    asNonNegNumber(tokensInputDetails?.cached_tokens) ??
    asNonNegNumber(tokensRaw?.cachedContentTokenCount) ??
    asNonNegNumber(cwRaw?.cached_input_tokens) ??
    asNonNegNumber(cwRaw?.cached_prompt_text_tokens);
  const sessionCachedRead = additiveSessionRead ?? inclusiveSessionRead;
  const sessionCachedWrite =
    asNonNegNumber(tokensRaw?.cachedWrite) ??
    extractAnthropicCacheCreationTokens(tokensRaw) ??
    asNonNegNumber(tokensRaw?.cache_write_input_tokens) ??
    asNonNegNumber(tokensRaw?.cache_write_tokens) ??
    extractAnthropicCacheCreationTokens(cwRaw) ??
    asNonNegNumber(cwRaw?.cache_write_input_tokens) ??
    asNonNegNumber(cwRaw?.cache_write_tokens);
  const sessionInputIncludesCache =
    (additiveSessionInput === undefined && inclusiveSessionInput !== undefined) ||
    (additiveSessionRead === undefined && inclusiveSessionRead !== undefined);

  const hasSessionCache = sessionCachedRead !== undefined || sessionCachedWrite !== undefined;
  const hasTurnCache = turnCachedRead !== undefined || turnCachedWrite !== undefined;
  // Keep cachedRead/cachedWrite in the same scope so session read never mixes with turn write.
  const cachedRead = hasSessionCache ? sessionCachedRead : turnCachedRead;
  const cachedWrite = hasSessionCache ? sessionCachedWrite : turnCachedWrite;
  const sessionCacheSum = (sessionCachedRead ?? 0) + (sessionCachedWrite ?? 0);
  const turnCacheSum = (turnCachedRead ?? 0) + (turnCachedWrite ?? 0);
  const totalInputForTotal = hasSessionCache
    ? sessionInputIncludesCache
      ? Math.max(tokensInput ?? 0, sessionCacheSum)
      : (tokensInput ?? 0) + sessionCacheSum
    : hasTurnCache && sessionInput === undefined
      ? turnInputIncludesCache
        ? Math.max(turnInput ?? 0, turnCacheSum)
        : (turnInput ?? 0) + turnCacheSum
      : tokensInput;
  const tokensTotal =
    asNonNegNumber(tokensRaw?.total) ??
    (totalInputForTotal !== undefined || tokensOutput !== undefined
      ? (totalInputForTotal ?? 0) + (tokensOutput ?? 0)
      : undefined);

  const tokens =
    tokensInput !== undefined ||
    tokensOutput !== undefined ||
    cachedRead !== undefined ||
    cachedWrite !== undefined ||
    tokensTotal !== undefined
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

  const effectiveInputIncludesCache =
    sessionInput === undefined && !hasSessionCache
      ? turnInputIncludesCache
      : sessionInputIncludesCache;
  setTokenCacheSemantics(tokens, {
    ...(hasSessionCache
      ? { cacheScope: 'session' as const, inputIncludesCache: effectiveInputIncludesCache }
      : hasTurnCache
        ? { cacheScope: 'turn' as const, inputIncludesCache: effectiveInputIncludesCache }
        : { inputIncludesCache: effectiveInputIncludesCache }),
    ...(hasTurnCache ? { turnInputIncludesCache } : {}),
  });

  const cachingExplicitlyUnobserved = promptCacheRaw?.caching_observed === false;
  let cacheHitRatio: number | undefined;
  if (promptCacheRaw && !cachingExplicitlyUnobserved) {
    const rawHit = asNonNegNumber(promptCacheRaw.hit_ratio);
    if (rawHit !== undefined) {
      cacheHitRatio = clamp(rawHit, 0, 1);
    }
  }
  if (cacheHitRatio === undefined) {
    if (
      hasSessionCache &&
      (!cachingExplicitlyUnobserved ||
        (sessionCachedRead ?? 0) > 0 ||
        (sessionCachedWrite ?? 0) > 0)
    ) {
      cacheHitRatio = sessionInputIncludesCache
        ? computeInclusiveCacheHitRatio(sessionInput, sessionCachedRead, sessionCachedWrite)
        : computeAdditiveCacheHitRatio(sessionInput, sessionCachedRead, sessionCachedWrite);
    } else if (
      (turnCachedRead !== undefined || turnCachedWrite !== undefined) &&
      (!cachingExplicitlyUnobserved || (turnCachedRead ?? 0) > 0 || (turnCachedWrite ?? 0) > 0)
    ) {
      cacheHitRatio = turnInputIncludesCache
        ? computeInclusiveCacheHitRatio(turnInput, turnCachedRead, turnCachedWrite)
        : computeAdditiveCacheHitRatio(turnInput, turnCachedRead, turnCachedWrite);
    }
  }
  const cacheWarm = asBoolean(promptCacheRaw?.warm);
  const { ttlSeconds: cacheTtlSeconds, ttlLabel: cacheTtlLabel } = parsePromptCacheTtl(
    promptCacheRaw?.ttl,
  );
  const cacheExpiresAt = parseTimestampToEpochMs(promptCacheRaw?.expires_at);
  const promptCache =
    cacheHitRatio !== undefined ||
    cacheWarm !== undefined ||
    cacheTtlSeconds !== undefined ||
    cacheTtlLabel !== undefined ||
    cacheExpiresAt !== undefined
      ? {
          ...(cacheHitRatio !== undefined ? { hitRatio: cacheHitRatio } : {}),
          ...(cacheWarm !== undefined ? { warm: cacheWarm } : {}),
          ...(cacheTtlSeconds !== undefined ? { ttlSeconds: cacheTtlSeconds } : {}),
          ...(cacheTtlLabel !== undefined ? { ttlLabel: cacheTtlLabel } : {}),
          ...(cacheExpiresAt !== undefined ? { expiresAt: cacheExpiresAt } : {}),
        }
      : undefined;

  const totalUsd = asNumber(costRaw?.total_cost_usd) ?? asNumber(costRaw?.total_usd);
  const linesAdded = asNumber(costRaw?.total_lines_added) ?? asNumber(costRaw?.lines_added);
  const linesRemoved = asNumber(costRaw?.total_lines_removed) ?? asNumber(costRaw?.lines_removed);
  const cost =
    totalUsd !== undefined || linesAdded !== undefined || linesRemoved !== undefined
      ? {
          ...(totalUsd !== undefined ? { totalUsd } : {}),
          ...(linesAdded !== undefined ? { linesAdded } : {}),
          ...(linesRemoved !== undefined ? { linesRemoved } : {}),
        }
      : undefined;

  const branch =
    asString(vcsRaw?.branch) ?? asString(workspaceRaw?.branch) ?? asString(root.branch);
  const worktree =
    asString(vcsRaw?.worktree) ??
    asString(vcsRaw?.client) ??
    asString(workspaceRaw?.git_worktree) ??
    extractWorktreeBasename(asString(vcsRaw?.path));
  const dirty = asBoolean(vcsRaw?.dirty);
  const vcsType = asString(vcsRaw?.type)?.toLowerCase();
  const resolvedVcsType: 'git' | 'jj' | 'hg' =
    vcsType === 'jj' ? 'jj' : vcsType === 'hg' ? 'hg' : 'git';
  const vcs =
    branch !== undefined || worktree !== undefined || dirty !== undefined || vcsType !== undefined
      ? {
          type: resolvedVcsType,
          ...(branch !== undefined ? { branch } : {}),
          ...(worktree !== undefined ? { worktree } : {}),
          ...(dirty !== undefined ? { dirty } : {}),
        }
      : undefined;

  const cwd =
    asString(workspaceRaw?.current_dir) ?? asString(workspaceRaw?.cwd) ?? asString(root.cwd) ?? '';

  const projectDir = asString(workspaceRaw?.project_dir) ?? asString(workspaceRaw?.repo_root);

  return {
    harness: {
      id: 'generic',
      displayName: asString(root.harness_name) ?? 'Generic',
      version: asString(root.version),
    },
    session: {
      id: asString(root.session_id),
      name: asString(root.session_name) ?? asString(root.conversation_title),
      agentState: asString(root.agent_state),
      effort: asString(effortRaw?.level) ?? model?.reasoningEffort,
      vimMode: asString(vimRaw?.mode),
      durationMs: asNumber(costRaw?.total_duration_ms),
      transcriptPath: asString(root.transcript_path),
    },
    model,
    contextWindow,
    ...(tokens ? { tokens } : {}),
    ...(promptCache ? { promptCache } : {}),
    cost,
    workspace: {
      cwd,
      projectDir,
    },
    vcs,
    terminal: {
      width: options?.terminalWidth ?? getTerminalWidth(120, options?.env ?? process.env),
      colorLevel: resolveColorLevel(options?.colorLevel, options?.env),
    },
    rawPayload: payload,
  };
}

export const genericAdapter: HarnessAdapter = {
  id: 'generic',
  displayName: 'Generic CLI',
  shortCode: 'CLI',
  protocol: 'stdin-ansi',
  detect: detectGenericPayload,
  parse: parseGenericPayload,
};
