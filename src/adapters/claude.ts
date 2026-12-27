import type {
  AdapterParseOptions,
  HarnessAdapter,
  NormalizedStatusContext,
  PromptCacheMissCause,
  QuotaBucket,
} from '../core/types.js';
import { getTerminalWidth, probeTmuxPaneWidth } from '../render/width.js';
import {
  asBoolean,
  asNonNegNumber,
  asNumber,
  asPosNumber,
  asString,
  clamp,
  computeAdditiveCacheHitRatio,
  deriveContextWindow,
  extractAnthropicCacheCreationDetails,
  extractWorktreeBasename,
  inferModelContextWindow,
  isRecord,
  parseContextWindowOverride,
  parsePromptCacheTtl,
  parseTimestampToEpochMs,
  resolveColorLevel,
  round1,
  round2,
  setQuotaWindowMeta,
  setTokenCacheSemantics,
  unixSecToEpochMs,
} from './shared.js';

/**
 * Exact horizontal chrome deducted by Claude Code's Ink footer when `statusLine.padding === 0`:
 * outer `<Box paddingX={2} columnGap={1}>` wraps `[statusLineColumn, alwaysMountedRightBox]`
 * => `2` (left) + `2` (right) + `1` (`columnGap`) = `5` columns.
 */
export const CLAUDE_FOOTER_CHROME_MARGIN = 5;
const CLAUDE_MIN_EFFECTIVE_WIDTH = 40;

/**
 * Reserve horizontal margin for Claude Code's Ink statusline footer so flex-aligned
 * right-side pills (including closing Powerline end caps) never clip at the right edge.
 */
export function applyClaudeChromeMargin(detectedWidth: number): number {
  return Math.max(
    CLAUDE_MIN_EFFECTIVE_WIDTH,
    Math.floor(detectedWidth) - CLAUDE_FOOTER_CHROME_MARGIN,
  );
}

export interface ClaudeParseOptions extends AdapterParseOptions {
  /** Optional width-probe overrides for deterministic unit testing. */
  probeTmuxPane?: () => number | undefined;
  detectWidth?: (fallback?: number) => number;
}

const UNSAFE_RECORD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isExplicitlyDisabledQuotaWindow(raw: unknown): boolean {
  return isRecord(raw) && (raw.disabled === true || raw.enabled === false);
}

function parseClaudeQuotaWindow(
  raw: unknown,
  label: string,
  windowSeconds?: number,
): QuotaBucket | undefined {
  if (!isRecord(raw) || isExplicitlyDisabledQuotaWindow(raw)) {
    return undefined;
  }
  const rawUsed = asNumber(raw.used_percentage);
  const rawRemaining = asNumber(raw.remaining_percentage);
  const usedPercent =
    rawUsed ?? (rawRemaining !== undefined ? clamp(round1(100 - rawRemaining), 0, 100) : undefined);
  if (usedPercent === undefined) {
    return undefined;
  }
  const remainingPercent =
    rawRemaining !== undefined
      ? clamp(rawRemaining, 0, 100)
      : clamp(Math.round((100 - usedPercent) * 10) / 10, 0, 100);
  return {
    label,
    usedPercent,
    remainingPercent,
    resetsAt: parseTimestampToEpochMs(raw.resets_at),
    ...(windowSeconds !== undefined ? { windowSeconds } : {}),
  };
}

function parseClaudeSpendLimit(raw: unknown): QuotaBucket | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  const usedUsd = asNumber(raw.used_usd);
  const limitUsd = asNumber(raw.limit_usd);
  let usedPercent = asNumber(raw.used_percentage);

  if (usedPercent === undefined) {
    if (usedUsd !== undefined && limitUsd !== undefined && limitUsd > 0) {
      usedPercent = Math.max(0, round1((usedUsd / limitUsd) * 100));
    } else if (usedUsd !== undefined || limitUsd !== undefined) {
      usedPercent = 0;
    } else {
      return undefined;
    }
  }

  const period = asString(raw.period);
  const currency =
    asString(raw.currency) ?? (usedUsd !== undefined || limitUsd !== undefined ? 'USD' : undefined);

  return {
    label: period ?? 'spend',
    usedPercent,
    remainingPercent: clamp(Math.round((100 - usedPercent) * 10) / 10, 0, 100),
    resetsAt: unixSecToEpochMs(raw.resets_at),
    ...(usedUsd !== undefined ? { usedUsd } : {}),
    ...(limitUsd !== undefined ? { limitUsd } : {}),
    ...(currency !== undefined ? { currency } : {}),
    ...(period !== undefined ? { period } : {}),
  };
}

function parseLastMissCause(raw: unknown): PromptCacheMissCause | undefined {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return trimmed ? { causes: [trimmed] } : undefined;
  }
  if (!isRecord(raw)) {
    return undefined;
  }
  let causes: string[] = [];
  if (Array.isArray(raw.causes)) {
    causes = raw.causes
      .filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
      .map((entry) => entry.trim());
  } else {
    const singleCause = asString(raw.cause)?.trim();
    if (singleCause) {
      causes = [singleCause];
    }
  }
  const toolsAdded = asNumber(raw.tools_added);
  const toolsRemoved = asNumber(raw.tools_removed);
  const systemCharDelta = asNumber(raw.system_char_delta);

  if (
    causes.length === 0 &&
    toolsAdded === undefined &&
    toolsRemoved === undefined &&
    systemCharDelta === undefined
  ) {
    return undefined;
  }

  return {
    causes,
    ...(toolsAdded !== undefined ? { toolsAdded } : {}),
    ...(toolsRemoved !== undefined ? { toolsRemoved } : {}),
    ...(systemCharDelta !== undefined ? { systemCharDelta } : {}),
  };
}

function parseMissCauses(raw: unknown): Record<string, number> | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  const result: Record<string, number> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!key || UNSAFE_RECORD_KEYS.has(key)) {
      continue;
    }
    const count = asNumber(value);
    if (count !== undefined && count >= 0) {
      result[key] = count;
    }
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

export function detectClaudePayload(payload: unknown): number {
  if (!isRecord(payload)) {
    return 0;
  }

  let uniqueSignals = 0;

  if (isRecord(payload.output_style) && typeof payload.output_style.name === 'string') {
    uniqueSignals += 1;
  }
  if (isRecord(payload.rate_limits)) {
    uniqueSignals += 1;
  }
  if (isRecord(payload.prompt_cache)) {
    uniqueSignals += 1;
  }
  if (typeof payload.fast_mode === 'boolean') {
    uniqueSignals += 1;
  }
  if (isRecord(payload.thinking) && typeof payload.thinking.enabled === 'boolean') {
    uniqueSignals += 1;
  }
  if (
    isRecord(payload.cost) &&
    (typeof payload.cost.total_lines_added === 'number' ||
      typeof payload.cost.total_lines_removed === 'number')
  ) {
    uniqueSignals += 1;
  }
  if (isRecord(payload.workspace) && Array.isArray(payload.workspace.added_dirs)) {
    uniqueSignals += 1;
  }
  if (
    isRecord(payload.worktree) &&
    (typeof payload.worktree.original_cwd === 'string' ||
      typeof payload.worktree.original_branch === 'string')
  ) {
    uniqueSignals += 1;
  }
  if (
    isRecord(payload.pr) &&
    typeof payload.pr.number === 'number' &&
    typeof payload.pr.url === 'string'
  ) {
    uniqueSignals += 1;
  }
  if (typeof payload.scratchpad_dir === 'string') {
    uniqueSignals += 1;
  }

  if (uniqueSignals > 0) {
    return Math.min(1, 0.85 + uniqueSignals * 0.03);
  }

  // Fallback heuristic for minimal Claude payloads without unique fields.
  let sharedSignals = 0;
  if (typeof payload.session_id === 'string') sharedSignals += 1;
  if (typeof payload.transcript_path === 'string') sharedSignals += 1;
  if (typeof payload.exceeds_200k_tokens === 'boolean') sharedSignals += 1;
  if (isRecord(payload.workspace) && typeof payload.workspace.project_dir === 'string') {
    sharedSignals += 1;
  }
  if (isRecord(payload.cost) && typeof payload.cost.total_cost_usd === 'number') {
    sharedSignals += 1;
  }
  if (
    isRecord(payload.context_window) &&
    typeof payload.context_window.total_input_tokens === 'number'
  ) {
    sharedSignals += 1;
  }
  if (isRecord(payload.model) && typeof payload.model.display_name === 'string') {
    sharedSignals += 1;
  }

  if (sharedSignals >= 2) {
    return 0.55;
  }
  if (sharedSignals === 1) {
    return 0.35;
  }
  return 0;
}

export function parseClaudePayload(
  payload: unknown,
  options?: ClaudeParseOptions,
): NormalizedStatusContext {
  const root = isRecord(payload) ? payload : {};
  const modelRaw = isRecord(root.model) ? root.model : undefined;
  const workspaceRaw = isRecord(root.workspace) ? root.workspace : undefined;
  const costRaw = isRecord(root.cost) ? root.cost : undefined;
  const cwRaw = isRecord(root.context_window) ? root.context_window : undefined;
  const currentUsageRaw = cwRaw && isRecord(cwRaw.current_usage) ? cwRaw.current_usage : undefined;
  const effortRaw = isRecord(root.effort) ? root.effort : undefined;
  const rateLimitsRaw = isRecord(root.rate_limits) ? root.rate_limits : undefined;
  const promptCacheRaw = isRecord(root.prompt_cache) ? root.prompt_cache : undefined;
  const outputStyleRaw = isRecord(root.output_style) ? root.output_style : undefined;
  const thinkingRaw = isRecord(root.thinking) ? root.thinking : undefined;
  const agentRaw = isRecord(root.agent) ? root.agent : undefined;
  const prRaw = isRecord(root.pr) ? root.pr : undefined;
  const repoRaw = workspaceRaw && isRecord(workspaceRaw.repo) ? workspaceRaw.repo : undefined;
  const vimRaw = isRecord(root.vim) ? root.vim : undefined;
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

  // Context window
  const maxTokens = asPosNumber(cwRaw?.context_window_size);
  const turnInput = asNonNegNumber(currentUsageRaw?.input_tokens);
  const turnOutput = asNonNegNumber(currentUsageRaw?.output_tokens);
  const turnCachedRead =
    asNonNegNumber(currentUsageRaw?.cache_read_input_tokens) ??
    asNonNegNumber(currentUsageRaw?.cache_read_tokens);
  const turnCacheCreation = extractAnthropicCacheCreationDetails(currentUsageRaw);
  const turnCachedWrite =
    turnCacheCreation.total ??
    asNonNegNumber(currentUsageRaw?.cache_write_input_tokens) ??
    asNonNegNumber(currentUsageRaw?.cache_write_tokens);

  let derivedTurnUsedTokens: number | undefined;
  if (turnInput !== undefined || turnCachedWrite !== undefined || turnCachedRead !== undefined) {
    derivedTurnUsedTokens = (turnInput ?? 0) + (turnCachedWrite ?? 0) + (turnCachedRead ?? 0);
  }
  const explicitContextTokens =
    asNonNegNumber(cwRaw?.used_tokens) ?? asNonNegNumber(cwRaw?.context_tokens);
  const useDerivedTurnUsedTokens =
    derivedTurnUsedTokens !== undefined &&
    (derivedTurnUsedTokens > 0 || explicitContextTokens === undefined);
  const usedTokens = useDerivedTurnUsedTokens ? derivedTurnUsedTokens : explicitContextTokens;

  const cwEnv = parseContextWindowOverride(options?.env);
  const modelContextHint =
    inferModelContextWindow(asString(modelRaw?.id)) ??
    inferModelContextWindow(asString(modelRaw?.display_name));

  const contextWindow = deriveContextWindow({
    usedTokens,
    maxTokens,
    usedPercent: asNumber(cwRaw?.used_percentage),
    remainingPercent: asNumber(cwRaw?.remaining_percentage),
    usableThreshold: asPosNumber(cwRaw?.auto_compact_threshold_percent),
    overrideMaxTokens: cwEnv.override,
    fallbackMaxTokens: modelContextHint ?? cwEnv.fallback,
    usedTokensFromCurrentUsage: useDerivedTurnUsedTokens,
  });

  // `total_input_tokens`/`total_output_tokens` + turn-scoped `current_usage` cache fields.
  // `tokensTotal` sums input + output without double-adding turn-only cache counts.
  // NOTE: Claude Code 2.1.x reports these "totals" scoped to the current context (last API call:
  // `total_output_tokens === current_usage.output_tokens`, `total_input_tokens` = input + cache
  // tokens), not cumulative session totals; older payloads were cumulative.
  const rawTotalInput = asNonNegNumber(cwRaw?.total_input_tokens);
  const rawTotalOutput = asNonNegNumber(cwRaw?.total_output_tokens);
  const tokensInput = rawTotalInput ?? turnInput;
  const tokensOutput = rawTotalOutput ?? turnOutput;
  // Totals are provably cumulative only when they exceed the last call's output. When they merely
  // echo `current_usage`, dividing them by the cumulative `total_api_duration_ms` collapses tok/s
  // toward zero, so native speed is skipped and `enrichTranscript` derives session output instead.
  const totalsAreCumulative = rawTotalOutput !== undefined && rawTotalOutput > (turnOutput ?? 0);
  // Context-scoped (or `current_usage`-only) totals are tagged so `enrichTranscript` can swap in
  // full-session transcript sums when `tokens-input`/`tokens-output`/`tokens-total` are shown.
  const totalsAreContextScoped =
    !totalsAreCumulative && (tokensInput !== undefined || tokensOutput !== undefined);
  // 2.1.x context-scoped `total_input_tokens` already includes the last call's cache read/write.
  const turnCacheSum = (turnCachedRead ?? 0) + (turnCachedWrite ?? 0);
  const contextInputIncludesCache =
    totalsAreContextScoped &&
    rawTotalInput !== undefined &&
    turnCacheSum > 0 &&
    rawTotalInput === (turnInput ?? 0) + turnCacheSum;
  const cachedRead = turnCachedRead;
  const cachedWrite = turnCachedWrite;
  const tokensTotal =
    tokensInput !== undefined || tokensOutput !== undefined
      ? (rawTotalInput === undefined ? (derivedTurnUsedTokens ?? 0) : (tokensInput ?? 0)) +
        (tokensOutput ?? 0)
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

  const hasTurnCache = cachedRead !== undefined || cachedWrite !== undefined;
  setTokenCacheSemantics(tokens, {
    ...(hasTurnCache ? { cacheScope: 'turn' as const } : {}),
    inputIncludesCache: contextInputIncludesCache,
    turnInputIncludesCache: false,
    ...(totalsAreCumulative
      ? { totalsScope: 'session' as const }
      : totalsAreContextScoped
        ? { totalsScope: 'context' as const }
        : {}),
  });

  // Prompt cache telemetry (native `prompt_cache` preferred unless `caching_observed === false`;
  // additive fallback from `current_usage` handles both hits and cold cache-write turns)
  const cachingExplicitlyUnobserved = promptCacheRaw?.caching_observed === false;
  let cacheHitRatio: number | undefined;
  if (promptCacheRaw && !cachingExplicitlyUnobserved) {
    const rawHit = asNonNegNumber(promptCacheRaw.hit_ratio);
    if (rawHit !== undefined) {
      cacheHitRatio = clamp(rawHit, 0, 1);
    }
  }
  if (
    cacheHitRatio === undefined &&
    (!cachingExplicitlyUnobserved || (turnCachedRead ?? 0) > 0 || (turnCachedWrite ?? 0) > 0)
  ) {
    cacheHitRatio = computeAdditiveCacheHitRatio(turnInput, turnCachedRead, turnCachedWrite);
  }

  const cacheWarm = asBoolean(promptCacheRaw?.warm);
  const hasExplicitPromptCacheTtl =
    typeof promptCacheRaw?.ttl === 'number' ||
    (typeof promptCacheRaw?.ttl === 'string' && promptCacheRaw.ttl.trim().length > 0);
  const { ttlSeconds: parsedTtlSeconds, ttlLabel: cacheTtlLabel } = parsePromptCacheTtl(
    promptCacheRaw?.ttl,
  );
  // Preserve observed ephemeral TTL hint (e.g. 3600s for 1h writes) when `prompt_cache.ttl` is
  // omitted, without fabricating `warm`/`expiresAt`/`ttlLabel` so `cache-timer` never shows warm falsely.
  const cacheTtlSeconds =
    parsedTtlSeconds ?? (!hasExplicitPromptCacheTtl ? turnCacheCreation.ttlHintSeconds : undefined);
  const cacheExpiresAt = parseTimestampToEpochMs(promptCacheRaw?.expires_at);
  const cacheRequests = asNonNegNumber(promptCacheRaw?.requests);
  const cacheMisses = asNonNegNumber(promptCacheRaw?.misses);
  const recacheTokensIfCold = asNonNegNumber(promptCacheRaw?.recache_tokens_if_cold);
  const expectedRebuilds = asNonNegNumber(promptCacheRaw?.expected_rebuilds);
  const cacheWriteTokens = asNonNegNumber(promptCacheRaw?.cache_write_tokens);
  const missRecacheTokens = asNonNegNumber(promptCacheRaw?.miss_recache_tokens);
  const lastMissAt = parseTimestampToEpochMs(promptCacheRaw?.last_miss_at);
  const lastMissCause = parseLastMissCause(promptCacheRaw?.last_miss_cause);
  const missCauses = parseMissCauses(promptCacheRaw?.miss_causes);

  const promptCache =
    cacheHitRatio !== undefined ||
    cacheWarm !== undefined ||
    cacheTtlSeconds !== undefined ||
    cacheTtlLabel !== undefined ||
    cacheExpiresAt !== undefined ||
    cacheRequests !== undefined ||
    cacheMisses !== undefined ||
    recacheTokensIfCold !== undefined ||
    expectedRebuilds !== undefined ||
    cacheWriteTokens !== undefined ||
    missRecacheTokens !== undefined ||
    lastMissAt !== undefined ||
    lastMissCause !== undefined ||
    missCauses !== undefined
      ? {
          ...(cacheHitRatio !== undefined ? { hitRatio: cacheHitRatio } : {}),
          ...(cacheWarm !== undefined ? { warm: cacheWarm } : {}),
          ...(cacheTtlSeconds !== undefined ? { ttlSeconds: cacheTtlSeconds } : {}),
          ...(cacheTtlLabel !== undefined ? { ttlLabel: cacheTtlLabel } : {}),
          ...(cacheExpiresAt !== undefined ? { expiresAt: cacheExpiresAt } : {}),
          ...(cacheRequests !== undefined ? { requests: cacheRequests } : {}),
          ...(cacheMisses !== undefined ? { misses: cacheMisses } : {}),
          ...(recacheTokensIfCold !== undefined ? { recacheTokensIfCold } : {}),
          ...(expectedRebuilds !== undefined ? { expectedRebuilds } : {}),
          ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
          ...(missRecacheTokens !== undefined ? { missRecacheTokens } : {}),
          ...(lastMissAt !== undefined ? { lastMissAt } : {}),
          ...(lastMissCause !== undefined ? { lastMissCause } : {}),
          ...(missCauses !== undefined ? { missCauses } : {}),
        }
      : undefined;

  // Native token speed from `cost.total_api_duration_ms` (>= 500ms guard), only when the token
  // totals are cumulative (see `totalsAreCumulative`); otherwise the transcript enricher divides
  // transcript session output by the same cumulative API duration.
  const apiDurationMs = asNumber(costRaw?.total_api_duration_ms);
  let speed: NormalizedStatusContext['speed'];
  if (totalsAreCumulative && apiDurationMs !== undefined && apiDurationMs >= 500) {
    const apiSec = apiDurationMs / 1000;
    const outputTokPerSec = tokensOutput !== undefined ? round2(tokensOutput / apiSec) : undefined;
    const inputTokPerSec = tokensInput !== undefined ? round2(tokensInput / apiSec) : undefined;
    const totalTokPerSec = tokensTotal !== undefined ? round2(tokensTotal / apiSec) : undefined;
    if (
      outputTokPerSec !== undefined ||
      inputTokPerSec !== undefined ||
      totalTokPerSec !== undefined
    ) {
      speed = {
        ...(outputTokPerSec !== undefined ? { outputTokPerSec } : {}),
        ...(inputTokPerSec !== undefined ? { inputTokPerSec } : {}),
        ...(totalTokPerSec !== undefined ? { totalTokPerSec } : {}),
        source: 'api-duration',
      };
    }
  }

  // Cost & lines changed
  const totalUsd = asNumber(costRaw?.total_cost_usd);
  const linesAdded = asNumber(costRaw?.total_lines_added);
  const linesRemoved = asNumber(costRaw?.total_lines_removed);
  const cost =
    totalUsd !== undefined || linesAdded !== undefined || linesRemoved !== undefined
      ? {
          totalUsd,
          linesAdded,
          linesRemoved,
        }
      : undefined;

  // Rate limits (five_hour, seven_day, optional spend_limit & per-model seven_day buckets)
  const fiveHourDisabled = isExplicitlyDisabledQuotaWindow(rateLimitsRaw?.five_hour);
  const weeklyDisabled = isExplicitlyDisabledQuotaWindow(rateLimitsRaw?.seven_day);
  const fiveHour = parseClaudeQuotaWindow(rateLimitsRaw?.five_hour, '5h', 18_000);
  const weekly = parseClaudeQuotaWindow(rateLimitsRaw?.seven_day, '7d', 604_800);
  const spendLimit = parseClaudeSpendLimit(rateLimitsRaw?.spend_limit);

  const modelQuotas: Record<string, QuotaBucket> = {};
  const sevenDaySonnet = parseClaudeQuotaWindow(rateLimitsRaw?.seven_day_sonnet, 'sonnet', 604_800);
  if (sevenDaySonnet) {
    modelQuotas.sonnet = sevenDaySonnet;
  }
  const sevenDayOpus = parseClaudeQuotaWindow(rateLimitsRaw?.seven_day_opus, 'opus', 604_800);
  if (sevenDayOpus) {
    modelQuotas.opus = sevenDayOpus;
  }
  const hasModelQuotas = Object.keys(modelQuotas).length > 0;

  const quotas =
    fiveHour || weekly || spendLimit || hasModelQuotas
      ? {
          ...(fiveHour ? { fiveHour } : {}),
          ...(weekly ? { weekly } : {}),
          ...(spendLimit ? { extra: { spend_limit: spendLimit } } : {}),
          ...(hasModelQuotas ? { modelQuotas } : {}),
        }
      : undefined;
  if (quotas && (fiveHourDisabled || weeklyDisabled)) {
    setQuotaWindowMeta(quotas, {
      ...(fiveHourDisabled ? { fiveHourDisabled: true } : {}),
      ...(weeklyDisabled ? { weeklyDisabled: true } : {}),
    });
  }

  // Active subagent / agent metadata
  const activeAgentName = asString(agentRaw?.name) ?? asString(root.agent_type);
  const agents = activeAgentName ? { activeName: activeAgentName } : undefined;

  // VCS / worktree / native repo & PR metadata
  const worktreeMode = worktreeRaw !== undefined ? true : undefined;
  const worktreeName =
    asString(worktreeRaw?.name) ??
    asString(workspaceRaw?.git_worktree) ??
    extractWorktreeBasename(asString(worktreeRaw?.path));
  const worktreeBranch = asString(worktreeRaw?.branch);
  const originalBranch = asString(worktreeRaw?.original_branch);
  const remoteHost = asString(repoRaw?.host);
  const remoteOwner = asString(repoRaw?.owner);
  const remoteRepo = asString(repoRaw?.name);

  const prNumber = asNumber(prRaw?.number);
  const prUrl = asString(prRaw?.url);
  const prKindRaw = asString(prRaw?.kind)?.toLowerCase();
  const prKind: 'pr' | 'mr' = prKindRaw === 'mr' ? 'mr' : 'pr';
  const pr =
    prNumber !== undefined && prNumber > 0 && prUrl
      ? {
          number: Math.floor(prNumber),
          url: prUrl,
          kind: prKind,
          ...(asString(prRaw?.review_state) ? { reviewState: asString(prRaw?.review_state) } : {}),
          ...(asBoolean(prRaw?.is_draft) !== undefined
            ? { isDraft: asBoolean(prRaw?.is_draft) }
            : {}),
          ...(asString(prRaw?.title) ? { title: asString(prRaw?.title) } : {}),
        }
      : undefined;

  const vcs =
    worktreeMode ||
    worktreeName ||
    worktreeBranch ||
    originalBranch ||
    remoteHost ||
    remoteOwner ||
    remoteRepo ||
    pr
      ? {
          type: 'git' as const,
          ...(worktreeBranch ? { branch: worktreeBranch } : {}),
          ...(worktreeName ? { worktree: worktreeName } : {}),
          ...(worktreeMode ? { worktreeMode } : {}),
          ...(worktreeBranch ? { worktreeBranch } : {}),
          ...(originalBranch ? { originalBranch } : {}),
          ...(remoteHost ? { remoteHost } : {}),
          ...(remoteOwner ? { remoteOwner } : {}),
          ...(remoteRepo ? { remoteRepo } : {}),
          ...(pr ? { pr } : {}),
        }
      : undefined;

  const cwd = asString(workspaceRaw?.current_dir) ?? asString(root.cwd) ?? '';
  const projectDir = asString(workspaceRaw?.project_dir) ?? asString(worktreeRaw?.original_cwd);
  const parsedAddedDirs =
    workspaceRaw && Array.isArray(workspaceRaw.added_dirs)
      ? workspaceRaw.added_dirs
          .filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
          .map((entry) => entry.trim())
      : [];
  const addedDirs = parsedAddedDirs.length > 0 ? parsedAddedDirs : undefined;

  const promptId = asString(root.prompt_id);
  const outputStyle = asString(outputStyleRaw?.name);
  const thinkingEnabled = asBoolean(thinkingRaw?.enabled);
  const exceeds200k = asBoolean(root.exceeds_200k_tokens);

  let terminalWidth: number;
  if (options?.terminalWidth !== undefined) {
    terminalWidth = options.terminalWidth;
  } else {
    const env = options?.env ?? process.env;
    const colsEnvRaw = env.COLUMNS?.trim();
    const parsedColsEnv =
      colsEnvRaw && /^\d+$/.test(colsEnvRaw) ? Number.parseInt(colsEnvRaw, 10) : undefined;
    const envCols =
      parsedColsEnv !== undefined &&
      Number.isFinite(parsedColsEnv) &&
      parsedColsEnv > 0 &&
      parsedColsEnv <= 10000
        ? parsedColsEnv
        : undefined;

    const inTmux = Boolean(env.TMUX?.trim() && env.TMUX_PANE?.trim());
    const isClaudeSubprocess = env.CLAUDE_CODE_CHILD_SESSION === '1' || env.CLAUDECODE === '1';

    // Tmux width disambiguation:
    // Claude Code spawns statusLine commands with `detached: true` (no `/dev/tty`) and
    // unconditionally injects `COLUMNS=String(process.stdout.columns)`. Inside tmux, before
    // the first SIGWINCH or right after unzooming, `COLUMNS` can be stale (`80`, `<= 40` in
    // unvisited split panes, or stale zoomed width `> pane_width`). Prefer the live tmux pane
    // width in those cases so first render fits cleanly without requiring zoom/unzoom.
    const rawTmuxWidth = inTmux
      ? options?.probeTmuxPane
        ? options.probeTmuxPane()
        : probeTmuxPaneWidth(env)
      : undefined;
    const tmuxWidth =
      typeof rawTmuxWidth === 'number' &&
      Number.isFinite(rawTmuxWidth) &&
      rawTmuxWidth > 0 &&
      rawTmuxWidth <= 10000
        ? Math.floor(rawTmuxWidth)
        : undefined;

    let rawWidth: number;
    if (envCols === undefined) {
      rawWidth =
        tmuxWidth ??
        (options?.detectWidth
          ? options.detectWidth(120)
          : options?.env !== undefined && options.env !== process.env
            ? getTerminalWidth(120, env, { probeTty: false })
            : getTerminalWidth(120, process.env, { probeTty: true, skipTmuxProbe: inTmux }));
    } else if (
      tmuxWidth !== undefined &&
      (isClaudeSubprocess ||
        (envCols === 80 && tmuxWidth !== 80) ||
        (envCols <= 40 && tmuxWidth > envCols) ||
        envCols > tmuxWidth)
    ) {
      rawWidth = tmuxWidth;
    } else {
      rawWidth = envCols;
    }

    terminalWidth = applyClaudeChromeMargin(rawWidth);
  }

  return {
    harness: {
      id: 'claude',
      displayName: 'Claude',
      version: asString(root.version),
    },
    session: {
      id: asString(root.session_id),
      name: asString(root.session_name),
      ...(promptId ? { promptId } : {}),
      effort: effortLevel,
      fastMode: asBoolean(root.fast_mode),
      vimMode: asString(vimRaw?.mode),
      durationMs: asNumber(costRaw?.total_duration_ms),
      ...(apiDurationMs !== undefined ? { apiDurationMs } : {}),
      ...(outputStyle ? { outputStyle } : {}),
      ...(thinkingEnabled !== undefined ? { thinkingEnabled } : {}),
      ...(exceeds200k !== undefined ? { exceeds200k } : {}),
      transcriptPath: asString(root.transcript_path),
    },
    model,
    contextWindow,
    tokens,
    ...(promptCache ? { promptCache } : {}),
    ...(speed ? { speed } : {}),
    cost,
    quotas,
    ...(agents ? { agents } : {}),
    workspace: {
      cwd,
      projectDir,
      ...(addedDirs ? { addedDirs } : {}),
    },
    vcs,
    terminal: {
      width: terminalWidth,
      colorLevel: resolveColorLevel(options?.colorLevel, options?.env),
    },
    rawPayload: payload,
  };
}

export const claudeAdapter: HarnessAdapter = {
  id: 'claude',
  displayName: 'Claude Code',
  shortCode: 'CC',
  protocol: 'stdin-ansi',
  detect: detectClaudePayload,
  parse: parseClaudePayload,
};
