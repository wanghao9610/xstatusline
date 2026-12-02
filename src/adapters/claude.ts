import type {
  AdapterParseOptions,
  HarnessAdapter,
  NormalizedStatusContext,
  QuotaBucket,
} from '../core/types.js';
import { detectLiveTerminalWidth } from '../render/width.js';
import {
  asBoolean,
  asNumber,
  asString,
  clamp,
  deriveContextWindow,
  extractWorktreeBasename,
  isRecord,
  resolveColorLevel,
  round2,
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

export type ClaudeParseOptions = AdapterParseOptions;

function parseClaudeQuotaWindow(
  raw: unknown,
  label: string,
  windowSeconds?: number,
): QuotaBucket | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  const usedPercent = asNumber(raw.used_percentage);
  if (usedPercent === undefined) {
    return undefined;
  }
  return {
    label,
    usedPercent,
    remainingPercent: clamp(Math.round((100 - usedPercent) * 10) / 10, 0, 100),
    resetsAt: unixSecToEpochMs(raw.resets_at),
    ...(windowSeconds !== undefined ? { windowSeconds } : {}),
  };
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
  const maxTokens = asNumber(cwRaw?.context_window_size);
  let usedTokens: number | undefined;
  if (currentUsageRaw) {
    const inp = asNumber(currentUsageRaw.input_tokens);
    const cacheCreate = asNumber(currentUsageRaw.cache_creation_input_tokens);
    const cacheRead = asNumber(currentUsageRaw.cache_read_input_tokens);
    if (inp !== undefined || cacheCreate !== undefined || cacheRead !== undefined) {
      usedTokens = (inp ?? 0) + (cacheCreate ?? 0) + (cacheRead ?? 0);
    }
  }

  const contextWindow = deriveContextWindow({
    usedTokens,
    maxTokens,
    usedPercent: asNumber(cwRaw?.used_percentage),
    remainingPercent: asNumber(cwRaw?.remaining_percentage),
  });

  // Cumulative session totals (`total_input_tokens`/`total_output_tokens`) + turn-scoped
  // `current_usage` cache fields. `tokensTotal` sums cumulative input + output without
  // double-adding turn-only cache counts.
  const turnInput = asNumber(currentUsageRaw?.input_tokens);
  const turnOutput = asNumber(currentUsageRaw?.output_tokens);
  const turnCachedRead = asNumber(currentUsageRaw?.cache_read_input_tokens);
  const turnCachedWrite = asNumber(currentUsageRaw?.cache_creation_input_tokens);

  const tokensInput = asNumber(cwRaw?.total_input_tokens) ?? turnInput;
  const tokensOutput = asNumber(cwRaw?.total_output_tokens) ?? turnOutput;
  const cachedRead = turnCachedRead;
  const cachedWrite = turnCachedWrite;
  const tokensTotal =
    tokensInput !== undefined || tokensOutput !== undefined
      ? (tokensInput ?? 0) + (tokensOutput ?? 0)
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

  // Prompt cache telemetry (native `prompt_cache` preferred; additive fallback from `current_usage`)
  let cacheHitRatio: number | undefined;
  if (promptCacheRaw?.caching_observed === true) {
    const rawHit = asNumber(promptCacheRaw.hit_ratio);
    if (rawHit !== undefined) {
      cacheHitRatio = clamp(rawHit, 0, 1);
    }
  }
  if (cacheHitRatio === undefined && turnCachedRead !== undefined) {
    const additiveDenom = (turnInput ?? 0) + turnCachedRead + (turnCachedWrite ?? 0);
    if (additiveDenom > 0) {
      cacheHitRatio = clamp(turnCachedRead / additiveDenom, 0, 1);
    }
  }

  const cacheWarm = asBoolean(promptCacheRaw?.warm);
  const cacheTtlSeconds = asNumber(promptCacheRaw?.ttl);
  const cacheExpiresAt = unixSecToEpochMs(promptCacheRaw?.expires_at);
  const cacheRequests = asNumber(promptCacheRaw?.requests);
  const cacheMisses = asNumber(promptCacheRaw?.misses);
  const recacheTokensIfCold = asNumber(promptCacheRaw?.recache_tokens_if_cold);

  const promptCache =
    cacheHitRatio !== undefined ||
    cacheWarm !== undefined ||
    cacheTtlSeconds !== undefined ||
    cacheExpiresAt !== undefined ||
    cacheRequests !== undefined ||
    cacheMisses !== undefined ||
    recacheTokensIfCold !== undefined
      ? {
          ...(cacheHitRatio !== undefined ? { hitRatio: cacheHitRatio } : {}),
          ...(cacheWarm !== undefined ? { warm: cacheWarm } : {}),
          ...(cacheTtlSeconds !== undefined ? { ttlSeconds: cacheTtlSeconds } : {}),
          ...(cacheExpiresAt !== undefined ? { expiresAt: cacheExpiresAt } : {}),
          ...(cacheRequests !== undefined ? { requests: cacheRequests } : {}),
          ...(cacheMisses !== undefined ? { misses: cacheMisses } : {}),
          ...(recacheTokensIfCold !== undefined ? { recacheTokensIfCold } : {}),
        }
      : undefined;

  // Native token speed from `cost.total_api_duration_ms` (>= 500ms guard)
  const apiDurationMs = asNumber(costRaw?.total_api_duration_ms);
  let speed: NormalizedStatusContext['speed'];
  if (apiDurationMs !== undefined && apiDurationMs >= 500) {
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

  // Rate limits (five_hour, seven_day, optional spend_limit)
  const fiveHour = parseClaudeQuotaWindow(rateLimitsRaw?.five_hour, '5h', 18_000);
  const weekly = parseClaudeQuotaWindow(rateLimitsRaw?.seven_day, '7d', 604_800);
  const spendLimitRaw =
    rateLimitsRaw && isRecord(rateLimitsRaw.spend_limit) ? rateLimitsRaw.spend_limit : undefined;
  const spendLimit = spendLimitRaw
    ? parseClaudeQuotaWindow(spendLimitRaw, asString(spendLimitRaw.period) ?? 'spend')
    : undefined;

  const quotas =
    fiveHour || weekly || spendLimit
      ? {
          fiveHour,
          weekly,
          ...(spendLimit ? { extra: { spend_limit: spendLimit } } : {}),
        }
      : undefined;

  // Active subagent / agent metadata
  const activeAgentName = asString(agentRaw?.name) ?? asString(root.agent_type);
  const agents = activeAgentName ? { activeName: activeAgentName } : undefined;

  // VCS / worktree / native repo & PR metadata
  const worktreeName =
    asString(worktreeRaw?.name) ??
    asString(workspaceRaw?.git_worktree) ??
    extractWorktreeBasename(asString(worktreeRaw?.path));
  const worktreeBranch = asString(worktreeRaw?.branch);
  const remoteHost = asString(repoRaw?.host);
  const remoteOwner = asString(repoRaw?.owner);
  const remoteRepo = asString(repoRaw?.name);

  const prNumber = asNumber(prRaw?.number);
  const prUrl = asString(prRaw?.url);
  const pr =
    prNumber !== undefined && prNumber > 0 && prUrl
      ? {
          number: Math.floor(prNumber),
          url: prUrl,
          ...(asString(prRaw?.review_state) ? { reviewState: asString(prRaw?.review_state) } : {}),
          ...(asBoolean(prRaw?.is_draft) !== undefined
            ? { isDraft: asBoolean(prRaw?.is_draft) }
            : {}),
          ...(asString(prRaw?.title) ? { title: asString(prRaw?.title) } : {}),
        }
      : undefined;

  const vcs =
    worktreeName || worktreeBranch || remoteHost || remoteOwner || remoteRepo || pr
      ? {
          type: 'git' as const,
          ...(worktreeBranch ? { branch: worktreeBranch } : {}),
          ...(worktreeName ? { worktree: worktreeName } : {}),
          ...(remoteHost ? { remoteHost } : {}),
          ...(remoteOwner ? { remoteOwner } : {}),
          ...(remoteRepo ? { remoteRepo } : {}),
          ...(pr ? { pr } : {}),
        }
      : undefined;

  const cwd = asString(workspaceRaw?.current_dir) ?? asString(root.cwd) ?? '';
  const projectDir = asString(workspaceRaw?.project_dir);

  const outputStyle = asString(outputStyleRaw?.name);
  const thinkingEnabled = asBoolean(thinkingRaw?.enabled);
  const exceeds200k = asBoolean(root.exceeds_200k_tokens);

  return {
    harness: {
      id: 'claude',
      displayName: 'Claude',
      version: asString(root.version),
    },
    session: {
      id: asString(root.session_id),
      name: asString(root.session_name),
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
    },
    vcs,
    terminal: {
      width:
        options?.terminalWidth !== undefined
          ? options.terminalWidth
          : applyClaudeChromeMargin(detectLiveTerminalWidth(120)),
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
