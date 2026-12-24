import type {
  AdapterParseOptions,
  HarnessAdapter,
  NormalizedStatusContext,
} from '../core/types.js';
import { getTerminalWidth } from '../render/width.js';
import {
  asNonNegNumber,
  asNumber,
  asPosNumber,
  asString,
  clamp,
  deriveContextWindow,
  extractAnthropicCacheCreationTokens,
  extractWorktreeBasename,
  inferModelContextWindow,
  isRecord,
  parseContextWindowOverride,
  resolveColorLevel,
  resolveGrokCacheDenominator,
  round2,
  setTokenCacheSemantics,
  totalIncludesCache,
} from './shared.js';

export type GrokParseOptions = AdapterParseOptions;

/**
 * Upper plausibility ceiling (output tok/s) for Grok's native `session_output_tokens /
 * total_api_duration_ms` ratio. On resumed sessions, `cost.total_api_duration_ms` resets to
 * count from resume while `session_output_tokens` remains cumulative across the whole session;
 * values above this ceiling indicate a scope mismatch and defer to `enrichGrokSpeed` deltas.
 */
export const GROK_MAX_PLAUSIBLE_API_OUTPUT_TPS = 1_000;

export function detectGrokPayload(payload: unknown): number {
  if (!isRecord(payload)) {
    return 0;
  }

  let uniqueSignals = 0;

  if (typeof payload.schema_version === 'number') uniqueSignals += 1;
  if (payload.trigger === 'state' || payload.trigger === 'refresh_interval') uniqueSignals += 1;
  if (isRecord(payload.workspace)) {
    if (typeof payload.workspace.repo_root === 'string') uniqueSignals += 1;
    if (typeof payload.workspace.branch === 'string') uniqueSignals += 1;
  }
  if (isRecord(payload.context_window)) {
    if (typeof payload.context_window.context_tokens === 'number') uniqueSignals += 1;
    if (isRecord(payload.context_window.session_usage)) uniqueSignals += 1;
    if (
      typeof payload.context_window.session_input_tokens === 'number' ||
      typeof payload.context_window.session_output_tokens === 'number'
    ) {
      uniqueSignals += 1;
    }
    if (typeof payload.context_window.auto_compact_threshold_percent === 'number') {
      uniqueSignals += 1;
    }
  }
  if (isRecord(payload.turn) && typeof payload.turn.started_at_ms === 'number') {
    uniqueSignals += 1;
  }
  if (isRecord(payload.worktree) && typeof payload.worktree.main_worktree_root === 'string') {
    uniqueSignals += 1;
  }

  if (uniqueSignals > 0) {
    return Math.min(1, 0.85 + uniqueSignals * 0.03);
  }

  return 0;
}

function pickTokenCount(...candidates: Array<number | undefined>): number | undefined {
  let fallbackZero: number | undefined;
  for (const val of candidates) {
    if (val !== undefined && val >= 0) {
      if (val > 0) {
        return val;
      }
      if (fallbackZero === undefined) {
        fallbackZero = val;
      }
    }
  }
  return fallbackZero;
}

export function parseGrokPayload(
  payload: unknown,
  options?: GrokParseOptions,
): NormalizedStatusContext {
  const root = isRecord(payload) ? payload : {};
  const now = options?.now ?? Date.now();
  const modelRaw = isRecord(root.model) ? root.model : undefined;
  const workspaceRaw = isRecord(root.workspace) ? root.workspace : undefined;
  const costRaw = isRecord(root.cost) ? root.cost : undefined;
  const cwRaw = isRecord(root.context_window) ? root.context_window : undefined;
  const sessionUsageRaw = cwRaw && isRecord(cwRaw.session_usage) ? cwRaw.session_usage : undefined;
  const currentUsageRaw = cwRaw && isRecord(cwRaw.current_usage) ? cwRaw.current_usage : undefined;
  const effortRaw = isRecord(root.effort) ? root.effort : undefined;
  const turnRaw = isRecord(root.turn) ? root.turn : undefined;
  const worktreeRaw = isRecord(root.worktree) ? root.worktree : undefined;

  const effortLevel = asString(effortRaw?.level);

  const modelDisplayName = asString(modelRaw?.display_name) ?? asString(modelRaw?.id);
  const model = modelDisplayName
    ? {
        id: asString(modelRaw?.id),
        displayName: modelDisplayName,
        reasoningEffort: effortLevel,
      }
    : undefined;

  // Turn timer: `turn.started_at_ms` is Unix ms when current turn started (absent between turns)
  const turnStartedAtMs = asNumber(turnRaw?.started_at_ms);
  const turnDurationMs =
    turnStartedAtMs !== undefined ? Math.max(0, now - turnStartedAtMs) : undefined;

  // Current-turn breakdown (when `current_usage` is present)
  const currentPromptDetails =
    currentUsageRaw && isRecord(currentUsageRaw.prompt_tokens_details)
      ? currentUsageRaw.prompt_tokens_details
      : undefined;
  const currentInputDetails =
    currentUsageRaw && isRecord(currentUsageRaw.input_tokens_details)
      ? currentUsageRaw.input_tokens_details
      : undefined;
  const currentRawInput =
    asNonNegNumber(currentUsageRaw?.input_tokens) ?? asNonNegNumber(currentUsageRaw?.inputTokens);
  const currentPromptInput = asNonNegNumber(currentUsageRaw?.prompt_tokens);
  const turnInput = currentRawInput ?? currentPromptInput;
  const turnOutput =
    asNonNegNumber(currentUsageRaw?.output_tokens) ??
    asNonNegNumber(currentUsageRaw?.outputTokens) ??
    asNonNegNumber(currentUsageRaw?.completion_tokens);
  const currentStdCachedRead =
    asNonNegNumber(currentUsageRaw?.cache_read_input_tokens) ??
    asNonNegNumber(currentUsageRaw?.cache_read_tokens) ??
    asNonNegNumber(currentUsageRaw?.cacheReadTokens) ??
    asNonNegNumber(currentUsageRaw?.cacheReadInputTokens);
  const currentInclusiveCachedRead =
    asNonNegNumber(currentUsageRaw?.cached_prompt_text_tokens) ??
    asNonNegNumber(currentUsageRaw?.cached_input_tokens) ??
    asNonNegNumber(currentPromptDetails?.cached_tokens) ??
    asNonNegNumber(currentInputDetails?.cached_tokens);
  const turnCachedRead = currentStdCachedRead ?? currentInclusiveCachedRead;
  const turnCachedWrite =
    extractAnthropicCacheCreationTokens(currentUsageRaw) ??
    asNonNegNumber(currentUsageRaw?.cache_write_input_tokens) ??
    asNonNegNumber(currentUsageRaw?.cache_write_tokens) ??
    asNonNegNumber(currentUsageRaw?.cacheWriteTokens) ??
    asNonNegNumber(currentUsageRaw?.cacheCreationInputTokens);
  const currentTotalTokens =
    asNonNegNumber(currentUsageRaw?.total_tokens) ?? asNonNegNumber(currentUsageRaw?.totalTokens);
  const turnExplicitInclusive =
    (currentRawInput === undefined && currentPromptInput !== undefined) ||
    (currentStdCachedRead === undefined && currentInclusiveCachedRead !== undefined) ||
    totalIncludesCache(currentTotalTokens, turnInput, turnOutput, turnCachedRead, turnCachedWrite);

  // Context window: live window prefers explicit `context_tokens`/`used_tokens`, falling back
  // only to single-turn `current_usage` (never cumulative `session_usage` / `session_input_tokens`).
  let derivedTurnUsedTokens: number | undefined;
  if (turnInput !== undefined || turnCachedRead !== undefined || turnCachedWrite !== undefined) {
    derivedTurnUsedTokens = turnExplicitInclusive
      ? Math.max(turnInput ?? 0, (turnCachedRead ?? 0) + (turnCachedWrite ?? 0))
      : (turnInput ?? 0) + (turnCachedRead ?? 0) + (turnCachedWrite ?? 0);
  }
  const explicitContextTokens =
    asNonNegNumber(cwRaw?.context_tokens) ?? asNonNegNumber(cwRaw?.used_tokens);
  const hasPositiveExplicitContext =
    explicitContextTokens !== undefined && explicitContextTokens > 0;
  const usedTokens = hasPositiveExplicitContext
    ? explicitContextTokens
    : (derivedTurnUsedTokens ?? explicitContextTokens);
  const cwEnv = parseContextWindowOverride(options?.env);
  const modelContextHint =
    inferModelContextWindow(asString(modelRaw?.id)) ??
    inferModelContextWindow(asString(modelRaw?.display_name));
  const contextWindow = deriveContextWindow({
    usedTokens,
    maxTokens: asPosNumber(cwRaw?.context_window_size) ?? asPosNumber(cwRaw?.max_tokens),
    usedPercent: asNumber(cwRaw?.used_percentage),
    remainingPercent: asNumber(cwRaw?.remaining_percentage),
    usableThreshold: asPosNumber(cwRaw?.auto_compact_threshold_percent),
    overrideMaxTokens: cwEnv.override,
    fallbackMaxTokens: modelContextHint ?? cwEnv.fallback,
    usedTokensFromCurrentUsage:
      !hasPositiveExplicitContext &&
      (derivedTurnUsedTokens !== undefined || explicitContextTokens === 0),
  });

  // Cumulative session token counters (+ optional turn breakdown if current_usage is present)
  const sessionInputTokens = asNonNegNumber(cwRaw?.session_input_tokens);
  const sessionUsageRawInput =
    asNonNegNumber(sessionUsageRaw?.input_tokens) ?? asNonNegNumber(sessionUsageRaw?.inputTokens);
  const sessionUsagePromptInput = asNonNegNumber(sessionUsageRaw?.prompt_tokens);
  const sessionUsageInput = sessionUsageRawInput ?? sessionUsagePromptInput;
  const cwInputTokens =
    asNonNegNumber(cwRaw?.input_tokens) ?? asNonNegNumber(cwRaw?.total_input_tokens);

  const tokensInput = pickTokenCount(
    sessionInputTokens,
    sessionUsageInput,
    cwInputTokens,
    turnInput,
  );
  const tokensOutput = pickTokenCount(
    asNonNegNumber(cwRaw?.session_output_tokens),
    asNonNegNumber(sessionUsageRaw?.output_tokens) ??
      asNonNegNumber(sessionUsageRaw?.outputTokens) ??
      asNonNegNumber(sessionUsageRaw?.completion_tokens),
    asNonNegNumber(cwRaw?.output_tokens),
    asNonNegNumber(cwRaw?.total_output_tokens),
    turnOutput,
  );
  const sessionPromptDetails =
    sessionUsageRaw && isRecord(sessionUsageRaw.prompt_tokens_details)
      ? sessionUsageRaw.prompt_tokens_details
      : undefined;
  const sessionInputDetails =
    sessionUsageRaw && isRecord(sessionUsageRaw.input_tokens_details)
      ? sessionUsageRaw.input_tokens_details
      : undefined;
  const sessionUsageStdRead =
    asNonNegNumber(sessionUsageRaw?.cache_read_input_tokens) ??
    asNonNegNumber(sessionUsageRaw?.cache_read_tokens) ??
    asNonNegNumber(sessionUsageRaw?.cacheReadTokens) ??
    asNonNegNumber(sessionUsageRaw?.cacheReadInputTokens);
  const sessionUsageInclusiveRead =
    asNonNegNumber(sessionUsageRaw?.cached_prompt_text_tokens) ??
    asNonNegNumber(sessionUsageRaw?.cached_input_tokens) ??
    asNonNegNumber(sessionPromptDetails?.cached_tokens) ??
    asNonNegNumber(sessionInputDetails?.cached_tokens);
  const cwStdRead =
    asNonNegNumber(cwRaw?.cache_read_input_tokens) ?? asNonNegNumber(cwRaw?.cache_read_tokens);
  const cwInclusiveRead =
    asNonNegNumber(cwRaw?.cached_prompt_text_tokens) ?? asNonNegNumber(cwRaw?.cached_input_tokens);
  const sessionCachedRead =
    sessionUsageStdRead ?? sessionUsageInclusiveRead ?? cwStdRead ?? cwInclusiveRead;
  const sessionCachedWrite =
    extractAnthropicCacheCreationTokens(sessionUsageRaw) ??
    asNonNegNumber(sessionUsageRaw?.cache_write_input_tokens) ??
    asNonNegNumber(sessionUsageRaw?.cache_write_tokens) ??
    asNonNegNumber(sessionUsageRaw?.cacheWriteTokens) ??
    asNonNegNumber(sessionUsageRaw?.cacheCreationInputTokens) ??
    extractAnthropicCacheCreationTokens(cwRaw) ??
    asNonNegNumber(cwRaw?.cache_write_input_tokens) ??
    asNonNegNumber(cwRaw?.cache_write_tokens);
  const sessionExplicitInclusive =
    totalIncludesCache(
      asNonNegNumber(sessionUsageRaw?.total_tokens) ?? asNonNegNumber(sessionUsageRaw?.totalTokens),
      sessionUsageInput,
      asNonNegNumber(sessionUsageRaw?.output_tokens) ??
        asNonNegNumber(sessionUsageRaw?.outputTokens) ??
        asNonNegNumber(sessionUsageRaw?.completion_tokens),
      sessionUsageStdRead ?? sessionUsageInclusiveRead,
      sessionCachedWrite,
    ) ||
    (sessionUsageRawInput === undefined && sessionUsagePromptInput !== undefined) ||
    (sessionUsageStdRead === undefined && sessionUsageInclusiveRead !== undefined) ||
    (sessionUsageStdRead === undefined &&
      sessionUsageInclusiveRead === undefined &&
      cwStdRead === undefined &&
      cwInclusiveRead !== undefined);

  const hasSessionCache = sessionCachedRead !== undefined || sessionCachedWrite !== undefined;
  const hasTurnCache = turnCachedRead !== undefined || turnCachedWrite !== undefined;
  // Never mix session-level read/write with turn-level read/write when one side is omitted.
  const cachedRead = hasSessionCache ? sessionCachedRead : turnCachedRead;
  const cachedWrite = hasSessionCache ? sessionCachedWrite : turnCachedWrite;

  // Prompt cache hit ratio & canonical denominator:
  // - Official Grok CLI `session_usage` and `current_usage` use additive (`input_tokens` uncached)
  //   buckets unless explicit OpenAI/xAI inclusive keys (`prompt_tokens`, `cached_prompt_text_tokens`,
  //   `cached_input_tokens`, `*_tokens_details.cached_tokens`) or legacy inclusive `session_input_tokens`
  //   relationships are present.
  // - When only `current_usage` reports cache counters, compute strictly against `turnInput` so
  //   turn-scoped cache tokens are never divided by cumulative `session_input_tokens`.
  let promptCache: NormalizedStatusContext['promptCache'];
  let sessionDenom: number | undefined;
  let turnDenom: number | undefined;
  let sessionInputIncludesCache: boolean | undefined;
  const turnInputIncludesCache = turnExplicitInclusive;

  const hasAnySessionInput =
    sessionInputTokens !== undefined ||
    sessionUsageInput !== undefined ||
    cwInputTokens !== undefined;
  if (hasSessionCache) {
    const cr = sessionCachedRead ?? 0;
    const cw = sessionCachedWrite ?? 0;
    const denom = resolveGrokCacheDenominator({
      sessionInputTokens,
      sessionUsageInput,
      cwInputTokens,
      cachedRead: cr,
      cachedWrite: cw,
      explicitInclusive: sessionExplicitInclusive,
    });
    sessionDenom = hasAnySessionInput ? denom : undefined;
    sessionInputIncludesCache =
      sessionExplicitInclusive || (tokensInput !== undefined && denom <= tokensInput);
    if (hasAnySessionInput && denom > 0) {
      promptCache = {
        hitRatio: clamp(cr / denom, 0, 1),
      };
    }
  } else if (hasTurnCache) {
    const cr = turnCachedRead ?? 0;
    const cw = turnCachedWrite ?? 0;
    const denom = turnInputIncludesCache
      ? Math.max(turnInput ?? 0, cr + cw)
      : (turnInput ?? 0) + cr + cw;
    turnDenom = denom;
    if (turnInput !== undefined && denom > 0) {
      promptCache = {
        hitRatio: clamp(cr / denom, 0, 1),
      };
    }
  }

  const hasPositiveSessionInput =
    (sessionInputTokens !== undefined && sessionInputTokens > 0) ||
    (sessionUsageInput !== undefined && sessionUsageInput > 0) ||
    (cwInputTokens !== undefined && cwInputTokens > 0);
  const inputCameOnlyFromTurn =
    turnInput !== undefined && (!hasAnySessionInput || (!hasPositiveSessionInput && turnInput > 0));
  const totalInputForTotal =
    hasSessionCache && sessionDenom !== undefined
      ? Math.max(tokensInput ?? 0, sessionDenom)
      : !hasSessionCache && inputCameOnlyFromTurn && turnDenom !== undefined
        ? Math.max(tokensInput ?? 0, turnDenom)
        : tokensInput;
  const tokensTotal =
    totalInputForTotal !== undefined || tokensOutput !== undefined
      ? (totalInputForTotal ?? 0) + (tokensOutput ?? 0)
      : undefined;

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
    ...(hasSessionCache
      ? {
          cacheScope: 'session' as const,
          ...(sessionInputIncludesCache !== undefined
            ? { inputIncludesCache: sessionInputIncludesCache }
            : {}),
          ...(sessionDenom !== undefined && sessionDenom > 0
            ? { sessionCacheTotalInput: sessionDenom }
            : {}),
        }
      : hasTurnCache
        ? {
            cacheScope: 'turn' as const,
            ...(inputCameOnlyFromTurn ? { inputIncludesCache: turnInputIncludesCache } : {}),
          }
        : {}),
    ...(hasTurnCache ? { turnInputIncludesCache } : {}),
  });

  // Native token speed from `cost.total_api_duration_ms` (>= 500ms guard).
  // Guard against resumed-session scope mismatch (cumulative `session_output_tokens` divided
  // by post-resume `cost.total_api_duration_ms`), allowing `enrichGrokSpeed` to measure deltas.
  const apiDurationMs = asNumber(costRaw?.total_api_duration_ms);
  let speed: NormalizedStatusContext['speed'];
  if (apiDurationMs !== undefined && apiDurationMs >= 500) {
    const apiSec = apiDurationMs / 1000;
    const outputTokPerSec = tokensOutput !== undefined ? round2(tokensOutput / apiSec) : undefined;
    const inputTokPerSec =
      totalInputForTotal !== undefined ? round2(totalInputForTotal / apiSec) : undefined;
    const totalTokPerSec = tokensTotal !== undefined ? round2(tokensTotal / apiSec) : undefined;
    const plausibleOutput =
      outputTokPerSec === undefined || outputTokPerSec <= GROK_MAX_PLAUSIBLE_API_OUTPUT_TPS;
    if (
      plausibleOutput &&
      (outputTokPerSec !== undefined ||
        inputTokPerSec !== undefined ||
        totalTokPerSec !== undefined)
    ) {
      speed = {
        ...(outputTokPerSec !== undefined ? { outputTokPerSec } : {}),
        ...(inputTokPerSec !== undefined ? { inputTokPerSec } : {}),
        ...(totalTokPerSec !== undefined ? { totalTokPerSec } : {}),
        source: 'api-duration',
      };
    }
  }

  // Cost
  const totalUsd = asNumber(costRaw?.total_cost_usd);
  const cost = totalUsd !== undefined ? { totalUsd } : undefined;

  // Workspace & VCS
  const cwd = asString(workspaceRaw?.current_dir) ?? asString(root.cwd) ?? '';
  const repoRoot = asString(workspaceRaw?.repo_root) ?? asString(worktreeRaw?.main_worktree_root);
  const projectDir = asString(workspaceRaw?.project_dir) ?? repoRoot;

  const repoRaw = workspaceRaw && isRecord(workspaceRaw.repo) ? workspaceRaw.repo : undefined;
  const remoteHost = asString(repoRaw?.host);
  const remoteOwner = asString(repoRaw?.owner);
  const remoteRepo = asString(repoRaw?.name);

  const branch = asString(workspaceRaw?.branch) ?? asString(worktreeRaw?.branch);
  const worktreeName =
    asString(worktreeRaw?.name) ??
    asString(workspaceRaw?.git_worktree) ??
    extractWorktreeBasename(asString(worktreeRaw?.path));
  const vcs =
    branch || worktreeName || remoteHost || remoteOwner || remoteRepo
      ? {
          type: 'git' as const,
          ...(branch ? { branch } : {}),
          ...(worktreeName ? { worktree: worktreeName } : {}),
          ...(remoteHost ? { remoteHost } : {}),
          ...(remoteOwner ? { remoteOwner } : {}),
          ...(remoteRepo ? { remoteRepo } : {}),
        }
      : undefined;

  const promptId = asString(root.prompt_id);

  return {
    harness: {
      id: 'grok',
      displayName: 'Grok',
      version: asString(root.version),
    },
    session: {
      id: asString(root.session_id),
      name: asString(root.session_name),
      ...(promptId ? { promptId } : {}),
      effort: effortLevel,
      durationMs: asNumber(costRaw?.total_duration_ms),
      ...(apiDurationMs !== undefined ? { apiDurationMs } : {}),
      turnDurationMs,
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
      projectDir,
      ...(repoRoot ? { repoRoot } : {}),
    },
    vcs,
    terminal: {
      width: options?.terminalWidth ?? getTerminalWidth(120, options?.env ?? process.env),
      colorLevel: resolveColorLevel(options?.colorLevel, options?.env),
    },
    rawPayload: payload,
  };
}

export const grokAdapter: HarnessAdapter = {
  id: 'grok',
  displayName: 'Grok CLI',
  shortCode: 'GK',
  protocol: 'stdin-ansi',
  detect: detectGrokPayload,
  parse: parseGrokPayload,
};
