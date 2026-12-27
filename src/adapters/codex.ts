import type {
  AdapterParseOptions,
  HarnessAdapter,
  NormalizedStatusContext,
  QuotaBucket,
} from '../core/types.js';
import { getTerminalWidth } from '../render/width.js';
import {
  asNonNegNumber,
  asNumber,
  asPosNumber,
  asString,
  clamp,
  computeInclusiveCacheHitRatio,
  deriveContextWindow,
  extractAnthropicCacheCreationTokens,
  inferModelContextWindow,
  isRecord,
  parseContextWindowOverride,
  resolveColorLevel,
  setQuotaWindowMeta,
  setTokenCacheSemantics,
  unixSecToEpochMs,
} from './shared.js';

/**
 * Horizontal chrome reserved by Codex CLI 0.173+'s TUI footer around the statusline
 * UiTree (2 cols left inset + 2 cols right inset + 1 col wrap-safety margin = 5 cols).
 * Staying within `terminalWidth - CODEX_FOOTER_CHROME_MARGIN` prevents Codex's `row`
 * layout from squeezing rightmost pills and word-wrapping them onto a second line.
 */
export const CODEX_FOOTER_CHROME_MARGIN = 5;
const CODEX_MIN_EFFECTIVE_WIDTH = 40;

/**
 * Reserve horizontal margin for Codex CLI's TUI statusline footer so rightmost pills
 * never squeeze and wrap onto a second line.
 */
export function applyCodexChromeMargin(detectedWidth: number): number {
  return Math.max(
    CODEX_MIN_EFFECTIVE_WIDTH,
    Math.floor(detectedWidth) - CODEX_FOOTER_CHROME_MARGIN,
  );
}

export type CodexParseOptions = AdapterParseOptions;

const NON_SANDBOXED_PERM_RE =
  /^(?:disabled|none|off|unrestricted|full[-_]?access|danger[-_]?full[-_]?access)$/i;
const UNSAFE_QUOTA_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function normalizeCodexModelQuotaKey(raw: string, fallback: string): string {
  const normalized = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!normalized || UNSAFE_QUOTA_KEYS.has(normalized)) {
    return fallback;
  }
  return normalized;
}

interface ParsedRateLimitWindow {
  bucket: QuotaBucket;
  windowMinutes?: number;
}

function isExplicitlyDisabledQuotaWindow(raw: unknown): boolean {
  return isRecord(raw) && (raw.disabled === true || raw.enabled === false);
}

function parseCodexRateLimitWindow(
  raw: unknown,
  fallbackLabel: string,
): ParsedRateLimitWindow | undefined {
  if (!isRecord(raw) || isExplicitlyDisabledQuotaWindow(raw)) {
    return undefined;
  }
  const usedPercent = asNumber(raw.used_percent);
  if (usedPercent === undefined) {
    return undefined;
  }
  const windowMinutes = asNumber(raw.window_minutes);
  let label = fallbackLabel;
  if (windowMinutes !== undefined && windowMinutes > 0) {
    if (windowMinutes === 300) {
      label = '5h';
    } else if (windowMinutes === 10080) {
      label = '7d';
    } else if (windowMinutes >= 1440 && windowMinutes % 1440 === 0) {
      label = `${windowMinutes / 1440}d`;
    } else if (windowMinutes >= 60 && windowMinutes % 60 === 0) {
      label = `${windowMinutes / 60}h`;
    } else {
      label = `${windowMinutes}m`;
    }
  }

  return {
    windowMinutes: windowMinutes !== undefined && windowMinutes > 0 ? windowMinutes : undefined,
    bucket: {
      label,
      usedPercent,
      remainingPercent: clamp(Math.round((100 - usedPercent) * 10) / 10, 0, 100),
      resetsAt: unixSecToEpochMs(raw.resets_at),
      ...(windowMinutes !== undefined && windowMinutes > 0
        ? { windowSeconds: Math.round(windowMinutes * 60) }
        : {}),
    },
  };
}

/** True when the char before a match extends it into a longer name (`_` namespaces, e.g. `codex_<model>`). */
function continuesCodexTokenBefore(haystack: string, idx: number): boolean {
  return idx > 0 && /[a-z0-9-]/.test(haystack[idx - 1]!);
}

/**
 * True when the text after a match extends it into a longer sibling model name: `-spark`, `_x`,
 * or a dotted version (`gpt-5` must not match `gpt-5.4`). A trailing period is a boundary.
 */
function continuesCodexTokenAfter(haystack: string, end: number): boolean {
  if (end >= haystack.length) {
    return false;
  }
  const ch = haystack[end]!;
  if (/[a-z0-9_-]/.test(ch)) {
    return true;
  }
  return ch === '.' && end + 1 < haystack.length && /[a-z0-9]/.test(haystack[end + 1]!);
}

function matchesCodexModelToken(haystack: string, needle: string): boolean {
  if (haystack === needle) {
    return true;
  }
  let start = 0;
  while (start <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, start);
    if (idx === -1) {
      return false;
    }
    if (
      !continuesCodexTokenBefore(haystack, idx) &&
      !continuesCodexTokenAfter(haystack, idx + needle.length)
    ) {
      return true;
    }
    start = idx + 1;
  }
  return false;
}

function scoreCodexRateLimitEntry(
  limitId: string,
  limitName: string,
  modelId: string | undefined,
  modelDisplayName: string | undefined,
): number {
  const idLower = limitId.toLowerCase();
  const nameLower = limitName.toLowerCase();
  const mId = modelId?.toLowerCase();
  const mName = modelDisplayName?.toLowerCase();
  if (
    mId &&
    (idLower === mId ||
      matchesCodexModelToken(idLower, mId) ||
      matchesCodexModelToken(nameLower, mId))
  ) {
    return 100;
  }
  if (
    mName &&
    (matchesCodexModelToken(idLower, mName) || matchesCodexModelToken(nameLower, mName))
  ) {
    return 90;
  }
  if (
    idLower === 'codex' ||
    nameLower === 'codex' ||
    idLower.includes('default') ||
    idLower === 'main'
  ) {
    return 50;
  }
  return 10;
}

export function detectCodexPayload(payload: unknown): number {
  if (!isRecord(payload)) {
    return 0;
  }

  let signals = 0;
  if (isRecord(payload.app) && typeof payload.app.cli_version === 'string') {
    signals += 2;
  }
  if (isRecord(payload.thread)) {
    const thread = payload.thread;
    if (isRecord(thread.workspace) && typeof thread.workspace.cwd === 'string') signals += 1;
    if (isRecord(thread.agent) && typeof thread.agent.state === 'string') signals += 1;
    if (isRecord(thread.usage)) signals += 1;
    if (isRecord(thread.model) && typeof thread.model.provider === 'string') signals += 1;
  }
  if (isRecord(payload.account) && Array.isArray(payload.account.rate_limits)) {
    signals += 2;
  }
  if (isRecord(payload.config) && Array.isArray(payload.config.statusline_items)) {
    signals += 2;
  }

  if (signals >= 2) {
    return Math.min(1, 0.88 + signals * 0.02);
  }
  return 0;
}

interface ParsedCodexUsageBucket {
  input?: number;
  output?: number;
  cachedRead?: number;
  cachedWrite?: number;
}

function parseCodexUsageBucket(raw: Record<string, unknown> | undefined): ParsedCodexUsageBucket {
  if (!raw) {
    return {};
  }
  const inputDetailsRaw = isRecord(raw.input_tokens_details) ? raw.input_tokens_details : undefined;
  const promptDetailsRaw = isRecord(raw.prompt_tokens_details)
    ? raw.prompt_tokens_details
    : undefined;
  const explicitTotalInput =
    asNonNegNumber(raw.total_input_tokens) ??
    asNonNegNumber(raw.input_tokens) ??
    asNonNegNumber(raw.prompt_tokens);
  const otherInput = asNonNegNumber(raw.other_input_tokens);
  const output = asNonNegNumber(raw.output_tokens) ?? asNonNegNumber(raw.completion_tokens);
  const cachedRead =
    asNonNegNumber(raw.cache_read_input_tokens) ??
    asNonNegNumber(raw.cached_input_tokens) ??
    asNonNegNumber(inputDetailsRaw?.cached_tokens) ??
    asNonNegNumber(promptDetailsRaw?.cached_tokens);
  const cachedWrite =
    asNonNegNumber(raw.cache_write_input_tokens) ??
    extractAnthropicCacheCreationTokens(raw) ??
    asNonNegNumber(raw.cache_write_tokens);
  const cacheSum = (cachedRead ?? 0) + (cachedWrite ?? 0);
  const derivedTotalInput = otherInput !== undefined ? otherInput + cacheSum : undefined;
  const explicitLooksNonInclusive =
    otherInput !== undefined && explicitTotalInput !== undefined && explicitTotalInput < cacheSum;
  const input =
    explicitTotalInput !== undefined &&
    !explicitLooksNonInclusive &&
    (explicitTotalInput > 0 || derivedTotalInput === undefined)
      ? explicitTotalInput
      : derivedTotalInput;

  return { input, output, cachedRead, cachedWrite };
}

export function parseCodexPayload(
  payload: unknown,
  options?: CodexParseOptions,
): NormalizedStatusContext {
  const root = isRecord(payload) ? payload : {};
  const appRaw = isRecord(root.app) ? root.app : undefined;
  const configRaw = isRecord(root.config) ? root.config : undefined;
  const accountRaw = isRecord(root.account) ? root.account : undefined;
  const accountWorkspaceRaw =
    accountRaw && isRecord(accountRaw.workspace) ? accountRaw.workspace : undefined;
  const threadRaw = isRecord(root.thread) ? root.thread : undefined;
  const agentRaw = threadRaw && isRecord(threadRaw.agent) ? threadRaw.agent : undefined;
  const modelRaw = threadRaw && isRecord(threadRaw.model) ? threadRaw.model : undefined;
  const workspaceRaw = threadRaw && isRecord(threadRaw.workspace) ? threadRaw.workspace : undefined;
  const usageRaw = threadRaw && isRecord(threadRaw.usage) ? threadRaw.usage : undefined;
  const usageContextRaw = usageRaw && isRecord(usageRaw.context) ? usageRaw.context : undefined;
  const usageTotalRaw =
    usageRaw && isRecord(usageRaw.total)
      ? usageRaw.total
      : usageRaw && isRecord(usageRaw.total_token_usage)
        ? usageRaw.total_token_usage
        : undefined;
  const usageTurnRaw =
    usageRaw && isRecord(usageRaw.last)
      ? usageRaw.last
      : usageRaw && isRecord(usageRaw.last_token_usage)
        ? usageRaw.last_token_usage
        : usageRaw && isRecord(usageRaw.current)
          ? usageRaw.current
          : usageRaw && isRecord(usageRaw.current_usage)
            ? usageRaw.current_usage
            : undefined;
  const usageCostRaw = usageRaw && isRecord(usageRaw.cost) ? usageRaw.cost : undefined;
  const approvalRaw = threadRaw && isRecord(threadRaw.approval) ? threadRaw.approval : undefined;
  const permissionsRaw =
    threadRaw && isRecord(threadRaw.permissions) ? threadRaw.permissions : undefined;

  const profile = asString(configRaw?.profile);
  const reasoningLevel = asString(modelRaw?.reasoning_level);
  const serviceTier = asString(modelRaw?.service_tier);
  const planTier =
    asString(modelRaw?.service_tier_display_name) ??
    serviceTier ??
    asString(accountWorkspaceRaw?.headline);

  const modelDisplayName = asString(modelRaw?.display_name) ?? asString(modelRaw?.id);
  const modelProvider = asString(modelRaw?.provider);
  const modelAccessProgram = asString(modelRaw?.access_program);
  const model = modelDisplayName
    ? {
        id: asString(modelRaw?.id),
        displayName: modelDisplayName,
        reasoningEffort: reasoningLevel,
        ...(modelProvider ? { provider: modelProvider } : {}),
        ...(modelAccessProgram ? { accessProgram: modelAccessProgram } : {}),
      }
    : undefined;

  // Total token breakdown + optional turn-level breakdown (`usage.last` / `usage.last_token_usage` / `usage.current`)
  const totalBucket = parseCodexUsageBucket(usageTotalRaw);
  const turnBucket = parseCodexUsageBucket(usageTurnRaw);

  // Context window: prefer explicit `usage.context.used_tokens` / `context_tokens`, falling back
  // to single-turn `usage.last` / `usage.last_token_usage` / `usage.current` (`total_tokens -
  // reasoning_output_tokens`, matching Codex's `TokenUsage::tokens_in_context_window()`, or `input`).
  const turnOutputDetails =
    usageTurnRaw && isRecord(usageTurnRaw.output_tokens_details)
      ? usageTurnRaw.output_tokens_details
      : undefined;
  const turnCompletionDetails =
    usageTurnRaw && isRecord(usageTurnRaw.completion_tokens_details)
      ? usageTurnRaw.completion_tokens_details
      : undefined;
  const turnTotalTokens = asNonNegNumber(usageTurnRaw?.total_tokens);
  const turnReasoningOutput =
    asNonNegNumber(usageTurnRaw?.reasoning_output_tokens) ??
    asNonNegNumber(turnOutputDetails?.reasoning_tokens) ??
    asNonNegNumber(turnCompletionDetails?.reasoning_tokens) ??
    0;
  const lastUsageIncludesReasoning =
    usageRaw?.last_usage_includes_reasoning === true || usageTurnRaw?.includes_reasoning === true;
  const derivedTurnUsedTokens =
    turnTotalTokens !== undefined
      ? Math.max(
          turnBucket.input ?? 0,
          lastUsageIncludesReasoning
            ? turnTotalTokens
            : Math.max(0, turnTotalTokens - turnReasoningOutput),
        )
      : turnBucket.input;
  const explicitContextTokens =
    asNonNegNumber(usageContextRaw?.used_tokens) ?? asNonNegNumber(usageContextRaw?.context_tokens);
  const hasPositiveExplicitContext =
    explicitContextTokens !== undefined && explicitContextTokens > 0;
  const usedTokens = hasPositiveExplicitContext
    ? explicitContextTokens
    : (derivedTurnUsedTokens ?? explicitContextTokens);
  const payloadMaxTokens =
    asPosNumber(usageContextRaw?.context_window_size) ??
    asPosNumber(usageContextRaw?.model_context_window) ??
    asPosNumber(usageContextRaw?.max_tokens) ??
    asPosNumber(usageRaw?.model_context_window) ??
    asPosNumber(usageRaw?.context_window_size);
  const cwEnv = parseContextWindowOverride(options?.env);
  const modelContextHint =
    inferModelContextWindow(asString(modelRaw?.id)) ??
    inferModelContextWindow(asString(modelRaw?.display_name));
  const autoCompactLimit =
    asPosNumber(usageContextRaw?.auto_compact_token_limit) ??
    asPosNumber(usageContextRaw?.model_auto_compact_token_limit) ??
    asPosNumber(usageRaw?.auto_compact_token_limit) ??
    asPosNumber(usageRaw?.model_auto_compact_token_limit) ??
    asPosNumber(configRaw?.model_auto_compact_token_limit);

  const contextWindow = deriveContextWindow({
    usedTokens,
    maxTokens: payloadMaxTokens,
    usedPercent: asNumber(usageContextRaw?.used_percentage),
    remainingPercent: asNumber(usageContextRaw?.remaining_percentage),
    usableThreshold: asPosNumber(usageContextRaw?.auto_compact_threshold_percent),
    autoCompactTokenLimit: autoCompactLimit,
    overrideMaxTokens: cwEnv.override,
    fallbackMaxTokens: modelContextHint ?? cwEnv.fallback,
    usedTokensFromCurrentUsage:
      !hasPositiveExplicitContext &&
      (derivedTurnUsedTokens !== undefined || explicitContextTokens === 0),
  });
  const hasSessionCache =
    totalBucket.cachedRead !== undefined || totalBucket.cachedWrite !== undefined;
  const hasTurnCache = turnBucket.cachedRead !== undefined || turnBucket.cachedWrite !== undefined;
  const hasTurnUsage =
    turnBucket.input !== undefined ||
    turnBucket.output !== undefined ||
    turnBucket.cachedRead !== undefined ||
    turnBucket.cachedWrite !== undefined;

  const tokensInput = totalBucket.input ?? turnBucket.input;
  const tokensOutput = totalBucket.output ?? turnBucket.output;
  // Keep cachedRead/cachedWrite in the same scope so session read never mixes with turn write.
  const cachedRead = hasSessionCache ? totalBucket.cachedRead : turnBucket.cachedRead;
  const cachedWrite = hasSessionCache ? totalBucket.cachedWrite : turnBucket.cachedWrite;
  const relevantCacheSum = hasSessionCache
    ? (totalBucket.cachedRead ?? 0) + (totalBucket.cachedWrite ?? 0)
    : totalBucket.input === undefined
      ? (turnBucket.cachedRead ?? 0) + (turnBucket.cachedWrite ?? 0)
      : 0;
  const effectiveInputForTotal =
    tokensInput !== undefined ? Math.max(tokensInput, relevantCacheSum) : undefined;
  const tokensTotal =
    effectiveInputForTotal !== undefined || tokensOutput !== undefined
      ? (effectiveInputForTotal ?? 0) + (tokensOutput ?? 0)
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
          ...(turnBucket.input !== undefined ? { turnInput: turnBucket.input } : {}),
          ...(turnBucket.output !== undefined ? { turnOutput: turnBucket.output } : {}),
          ...(turnBucket.cachedRead !== undefined ? { turnCachedRead: turnBucket.cachedRead } : {}),
          ...(turnBucket.cachedWrite !== undefined
            ? { turnCachedWrite: turnBucket.cachedWrite }
            : {}),
        }
      : undefined;

  setTokenCacheSemantics(tokens, {
    cacheScope: hasSessionCache ? 'session' : hasTurnCache ? 'turn' : 'session',
    inputIncludesCache: true,
    ...(hasTurnUsage ? { turnInputIncludesCache: true } : {}),
    // `thread.usage.total` is the thread's own cumulative usage (child threads excluded).
    ...(totalBucket.input !== undefined || totalBucket.output !== undefined
      ? { totalsScope: 'session' as const }
      : {}),
  });

  // Prompt cache hit ratio: Codex `total_input_tokens`/`input_tokens` are INCLUSIVE of cache_read + cache_write + other_input_tokens
  const hitRatio = hasSessionCache
    ? computeInclusiveCacheHitRatio(
        totalBucket.input,
        totalBucket.cachedRead,
        totalBucket.cachedWrite,
      )
    : hasTurnCache
      ? computeInclusiveCacheHitRatio(
          turnBucket.input,
          turnBucket.cachedRead,
          turnBucket.cachedWrite,
        )
      : undefined;
  const promptCache = hitRatio !== undefined ? { hitRatio } : undefined;

  // Cost & credits
  const totalUsd = asNumber(usageCostRaw?.total_cost_usd);
  const totalCredits = asNumber(usageCostRaw?.total_credits);
  const cost = totalUsd !== undefined ? { totalUsd } : undefined;
  const credits = totalCredits !== undefined ? { used: totalCredits } : undefined;

  // Account rate limits: array of { limit_id, limit_name, primary_limit, secondary_limit }.
  // Select the single best-matching populated entry (active model > default Codex > first populated
  // entry) so an unrelated model's 5h/weekly window never backfills an omitted window on weekly-only
  // plans. Entries without any parseable window never claim (or wipe) the headline quotas.
  let fiveHour: QuotaBucket | undefined;
  let weekly: QuotaBucket | undefined;
  let bestFiveHourDisabled = false;
  let bestWeeklyDisabled = false;
  let bestEntryScore = -1;
  const extra: Record<string, QuotaBucket> = {};
  const modelQuotas: Record<string, QuotaBucket> = {};

  if (accountRaw && Array.isArray(accountRaw.rate_limits)) {
    const modelId = asString(modelRaw?.id);
    for (let idx = 0; idx < accountRaw.rate_limits.length; idx += 1) {
      const entry = accountRaw.rate_limits[idx];
      if (!isRecord(entry)) {
        continue;
      }
      const rawLimitId = asString(entry.limit_id);
      const rawLimitName = asString(entry.limit_name);
      const limitId = rawLimitId ?? `limit-${idx}`;
      const limitName = rawLimitName ?? limitId;
      const entryScore = scoreCodexRateLimitEntry(limitId, limitName, modelId, modelDisplayName);

      const primary = parseCodexRateLimitWindow(entry.primary_limit, limitName);
      const secondary = parseCodexRateLimitWindow(entry.secondary_limit, limitName);

      const modelQuotaSource = primary ?? secondary;
      if (modelQuotaSource) {
        const baseKey = normalizeCodexModelQuotaKey(
          rawLimitId ?? rawLimitName ?? `limit-${idx}`,
          `limit-${idx}`,
        );
        const quotaKey = baseKey in modelQuotas ? `${baseKey}-${idx}` : baseKey;
        modelQuotas[quotaKey] = {
          ...modelQuotaSource.bucket,
          label: limitName,
        };
      }

      let entryFiveHour: QuotaBucket | undefined;
      let entryWeekly: QuotaBucket | undefined;
      let entryFiveHourDisabled = false;
      let entryWeeklyDisabled = false;

      if (primary) {
        const primaryKey = `${limitId}:primary`;
        extra[primaryKey in extra ? `${limitId}-${idx}:primary` : primaryKey] = primary.bucket;
        if (primary.windowMinutes !== undefined && primary.windowMinutes > 1440) {
          entryWeekly = primary.bucket;
        } else {
          entryFiveHour = primary.bucket;
        }
      } else if (isExplicitlyDisabledQuotaWindow(entry.primary_limit)) {
        const pm = asNumber(
          isRecord(entry.primary_limit) ? entry.primary_limit.window_minutes : undefined,
        );
        if (pm !== undefined && pm > 1440) {
          entryWeeklyDisabled = true;
        } else {
          entryFiveHourDisabled = true;
        }
      }

      if (secondary) {
        const secondaryKey = `${limitId}:secondary`;
        extra[secondaryKey in extra ? `${limitId}-${idx}:secondary` : secondaryKey] =
          secondary.bucket;
        if (secondary.windowMinutes !== undefined && secondary.windowMinutes <= 1440) {
          entryFiveHour ??= secondary.bucket;
        } else {
          entryWeekly ??= secondary.bucket;
        }
      } else if (isExplicitlyDisabledQuotaWindow(entry.secondary_limit)) {
        const sm = asNumber(
          isRecord(entry.secondary_limit) ? entry.secondary_limit.window_minutes : undefined,
        );
        if (sm !== undefined && sm <= 1440) {
          entryFiveHourDisabled = true;
        } else {
          entryWeeklyDisabled = true;
        }
      }

      if (entryFiveHour !== undefined) {
        entryFiveHourDisabled = false;
      }
      if (entryWeekly !== undefined) {
        entryWeeklyDisabled = false;
      }

      const hasWindows = entryFiveHour !== undefined || entryWeekly !== undefined;
      if (hasWindows && entryScore > bestEntryScore) {
        fiveHour = entryFiveHour;
        weekly = entryWeekly;
        bestFiveHourDisabled = entryFiveHourDisabled;
        bestWeeklyDisabled = entryWeeklyDisabled;
        bestEntryScore = entryScore;
      }
    }
  }

  const hasExtra = Object.keys(extra).length > 0;
  const hasModelQuotas = Object.keys(modelQuotas).length > 0;
  const quotas =
    fiveHour || weekly || hasExtra || hasModelQuotas || credits
      ? {
          ...(fiveHour ? { fiveHour } : {}),
          ...(weekly ? { weekly } : {}),
          ...(hasExtra ? { extra } : {}),
          ...(hasModelQuotas ? { modelQuotas } : {}),
          ...(credits ? { credits } : {}),
        }
      : undefined;
  if (quotas && (bestFiveHourDisabled || bestWeeklyDisabled)) {
    setQuotaWindowMeta(quotas, {
      ...(bestFiveHourDisabled ? { fiveHourDisabled: true } : {}),
      ...(bestWeeklyDisabled ? { weeklyDisabled: true } : {}),
    });
  }

  // Approval policy -> cycleMode; Permissions -> sandbox
  const approvalPolicy = asString(approvalRaw?.policy);
  const approvalReviewer = asString(approvalRaw?.reviewer);
  let sandbox: NormalizedStatusContext['sandbox'];
  if (permissionsRaw) {
    const permType = asString(permissionsRaw.type);
    const profileName = asString(permissionsRaw.display_name);
    const network = asString(permissionsRaw.network);
    const allowNetwork =
      network === 'enabled' ? true : network === 'restricted' ? false : undefined;
    const fileSystemRaw = isRecord(permissionsRaw.file_system)
      ? permissionsRaw.file_system
      : undefined;
    const fileSystemType = asString(fileSystemRaw?.type);
    if (permType || profileName || fileSystemType) {
      sandbox = {
        enabled: permType ? !NON_SANDBOXED_PERM_RE.test(permType) : true,
        ...(allowNetwork !== undefined ? { allowNetwork } : {}),
        ...(profileName ? { profileName } : {}),
        ...(fileSystemType ? { fileSystemType } : {}),
      };
    }
  }

  const cwd = asString(workspaceRaw?.cwd) ?? '';

  return {
    harness: {
      id: 'codex',
      displayName: 'Codex',
      version: asString(appRaw?.cli_version),
      planTier,
      ...(profile ? { profile } : {}),
    },
    session: {
      id: asString(threadRaw?.id),
      name: asString(threadRaw?.name),
      agentState: asString(agentRaw?.state),
      effort: reasoningLevel,
      fastMode: serviceTier === 'fast' ? true : undefined,
      ...(approvalPolicy ? { cycleMode: approvalPolicy } : {}),
      ...(approvalReviewer ? { approvalReviewer } : {}),
    },
    model,
    contextWindow,
    tokens,
    ...(promptCache ? { promptCache } : {}),
    cost,
    quotas,
    ...(sandbox ? { sandbox } : {}),
    workspace: {
      cwd,
    },
    terminal: {
      // Codex MCP runs as a piped JSON-RPC daemon returning a declarative UI tree;
      // synchronous TTY probing is avoided here (live Codex TUI width is resolved
      // asynchronously by `createCodexWidthTracker` and passed via `options.terminalWidth`).
      width:
        options?.terminalWidth !== undefined
          ? options.terminalWidth
          : applyCodexChromeMargin(
              getTerminalWidth(120, options?.env ?? process.env, { probeTty: false }),
            ),
      colorLevel: resolveColorLevel(options?.colorLevel, options?.env),
    },
    rawPayload: payload,
  };
}

export const codexAdapter: HarnessAdapter = {
  id: 'codex',
  displayName: 'Codex CLI',
  shortCode: 'CDX',
  protocol: 'mcp-ui-tree',
  detect: detectCodexPayload,
  parse: parseCodexPayload,
};
