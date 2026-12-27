import type {
  AdapterParseOptions,
  BankedResetsInfo,
  CreditsInfo,
  HarnessAdapter,
  NormalizedStatusContext,
  QuotaBucket,
  SubagentSummary,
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
  computeInclusiveCacheHitRatio,
  deriveContextWindow,
  detectModelFamily,
  extractAnthropicCacheCreationTokens,
  inferModelContextWindow,
  isRecord,
  parseContextWindowOverride,
  resolveColorLevel,
  setQuotaWindowMeta,
  setTokenCacheSemantics,
  totalIncludesCache,
  type ModelFamily,
} from './shared.js';

/**
 * Symmetric horizontal inset (columns) added on both the left and right ends of
 * AGY's statusline output so it matches the 2-column horizontal breathing room used
 * by Claude Code (`paddingX={2}`), Codex CLI (`FOOTER_INDENT_COLS = 2`), and Grok CLI.
 *
 * Unlike those harnesses, AGY's TUI footer renders custom statusline output flush
 * starting at column 0 across the full pane width, so `xstatusline` reserves
 * `AGY_CHROME_MARGIN` (`2` left + `2` right = `4` cols) from the detected pane width
 * and emits `AGY_HORIZONTAL_INSET` (`2`) transparent leading columns in ANSI output.
 */
export const AGY_HORIZONTAL_INSET = 2;
export const AGY_CHROME_MARGIN = AGY_HORIZONTAL_INSET * 2;
const AGY_MIN_EFFECTIVE_WIDTH = 40;

/**
 * Reserve symmetric left/right horizontal margin (`AGY_CHROME_MARGIN` = 4 cols) on a
 * detected AGY terminal width, preserving a safe 40-column floor.
 */
export function applyAgyChromeMargin(detectedWidth: number): number {
  return Math.max(AGY_MIN_EFFECTIVE_WIDTH, Math.floor(detectedWidth) - AGY_CHROME_MARGIN);
}

/**
 * Compute the leading transparent column inset for AGY's statusline output.
 * Normally returns `AGY_HORIZONTAL_INSET` (2 cols), gracefully shrinking to 1 or 0
 * on ultra-narrow panes where the 40-column floor absorbs the outer margin.
 */
export function computeAgyHorizontalInset(
  detectedWidth: number,
  effectiveWidth: number = applyAgyChromeMargin(detectedWidth),
): number {
  const slack = Math.floor(detectedWidth) - effectiveWidth;
  if (slack < 2) {
    return 0;
  }
  return Math.min(AGY_HORIZONTAL_INSET, Math.floor(slack / 2));
}

export type AgyParseOptions = AdapterParseOptions & {
  /** Optional width-probe overrides for deterministic unit testing. */
  probeTmuxPane?: () => number | undefined;
  detectWidth?: (fallback?: number) => number;
};

type QuotaBucketKind = 'session' | 'weekly' | 'credits' | 'other';

const SIX_HOURS_SECONDS = 6 * 3600;
const FIVE_HOURS_SECONDS = 5 * 3600;
const SEVEN_DAYS_SECONDS = 7 * 86_400;
const CREDITS_KEY_PATTERN = /credit|g1/i;
const THIRD_PARTY_KEY_PATTERN = /(?:^|[^a-z0-9])(?:3p|third[-_\s]?party)(?:$|[^a-z0-9])/i;
const SESSION_KEY_PATTERN = /(?:5h|five[-_\s]?hour|short|session|hourly|hour)/i;
const WEEKLY_KEY_PATTERN = /(?:weekly|7d|seven[-_\s]?day|seven|week)/i;
const AGY_TRAILING_EFFORT_PATTERN =
  /\s*\(\s*(none|off|minimal|low|medium|high|xhigh|x-high|extra[- ]?high|very[- ]?high|max)\s*\)\s*$/i;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeAgyModelAndEffort(
  rawDisplayName: string | undefined,
  rawEffort: string | undefined,
): { displayName: string | undefined; effort: string | undefined } {
  const explicitEffort = rawEffort?.trim().toLowerCase() || undefined;
  if (!rawDisplayName) {
    return { displayName: undefined, effort: explicitEffort };
  }

  let displayName = rawDisplayName.trim();
  let embeddedEffort: string | undefined;

  if (explicitEffort) {
    const explicitPattern = new RegExp(
      `\\s*\\(\\s*${escapeRegExp(explicitEffort)}\\s*\\)\\s*$`,
      'i',
    );
    const explicitMatch = displayName.match(explicitPattern);
    if (explicitMatch) {
      const stripped = displayName.slice(0, explicitMatch.index).trim();
      if (stripped.length > 0) {
        displayName = stripped;
        embeddedEffort = explicitEffort;
      }
    }
  }

  if (!embeddedEffort) {
    const knownMatch = displayName.match(AGY_TRAILING_EFFORT_PATTERN);
    if (knownMatch?.[1]) {
      const stripped = displayName.slice(0, knownMatch.index).trim();
      if (stripped.length > 0) {
        displayName = stripped;
        embeddedEffort = knownMatch[1].trim().replace(/\s+/g, ' ').toLowerCase();
      }
    }
  }

  return {
    displayName,
    effort: explicitEffort ?? embeddedEffort,
  };
}

interface ParsedAgyQuotaEntry {
  key: string;
  kind: QuotaBucketKind;
  family?: ModelFamily;
  isThirdParty?: boolean;
  bucket?: QuotaBucket;
  remainingAmount?: number;
  resetInSeconds?: number;
}

function isExplicitlyDisabledAgyQuota(raw: unknown): boolean {
  return isRecord(raw) && (raw.disabled === true || raw.enabled === false);
}

function isAgyQuotaFamilyEligible(
  family: ModelFamily | undefined,
  isThirdParty: boolean,
  activeFamily: ModelFamily | undefined,
): boolean {
  if (!activeFamily) {
    return true;
  }
  return (
    family === activeFamily ||
    (family === undefined && !(activeFamily === 'gemini' && isThirdParty))
  );
}

function parseAgyResetTiming(
  raw: Record<string, unknown>,
  now: number,
): { resetsAt: number | string | undefined; resetInSeconds: number | undefined } {
  let resetsAt: number | string | undefined;
  let resetInSeconds = asNumber(raw.reset_in_seconds);

  const resetTime = asString(raw.reset_time);
  if (resetTime) {
    const parsedMs = Date.parse(resetTime);
    if (Number.isFinite(parsedMs)) {
      if (parsedMs > 0) {
        resetsAt = parsedMs;
        if (resetInSeconds === undefined) {
          resetInSeconds = Math.max(0, Math.round((parsedMs - now) / 1000));
        }
      } else if (resetInSeconds !== undefined && resetInSeconds > 0) {
        resetsAt = now + Math.round(resetInSeconds * 1000);
      }
    } else {
      resetsAt = resetTime;
    }
  } else if (resetInSeconds !== undefined && resetInSeconds >= 0) {
    resetsAt = now + Math.round(resetInSeconds * 1000);
  }

  return { resetsAt, resetInSeconds };
}

function classifyDisabledAgyQuotaWindow(
  key: string,
  raw: Record<string, unknown>,
  now: number,
): { kind: QuotaBucketKind; family?: ModelFamily; isThirdParty: boolean } {
  const family = detectModelFamily(key);
  const isThirdParty = family === undefined && THIRD_PARTY_KEY_PATTERN.test(key);
  const { resetInSeconds } = parseAgyResetTiming(raw, now);

  let kind: QuotaBucketKind = 'other';
  if (CREDITS_KEY_PATTERN.test(key)) {
    kind = 'credits';
  } else if (SESSION_KEY_PATTERN.test(key)) {
    kind = 'session';
  } else if (WEEKLY_KEY_PATTERN.test(key)) {
    kind = 'weekly';
  } else if (resetInSeconds !== undefined) {
    kind = resetInSeconds <= SIX_HOURS_SECONDS ? 'session' : 'weekly';
  }

  return { kind, family, isThirdParty };
}

function parseAgyQuotaEntry(
  key: string,
  raw: unknown,
  now: number,
): ParsedAgyQuotaEntry | undefined {
  if (!isRecord(raw) || isExplicitlyDisabledAgyQuota(raw)) {
    return undefined;
  }

  const remainingFraction = asNumber(raw.remaining_fraction);
  const rawRemainingAmount = asNumber(raw.remaining_amount);
  const remainingAmount =
    rawRemainingAmount !== undefined ? Math.max(0, rawRemainingAmount) : undefined;

  if (remainingFraction === undefined && remainingAmount === undefined) {
    return undefined;
  }

  const { resetsAt, resetInSeconds } = parseAgyResetTiming(raw, now);

  const family = detectModelFamily(key);
  const isThirdParty = family === undefined && THIRD_PARTY_KEY_PATTERN.test(key);
  let kind: QuotaBucketKind = 'other';
  // Treat as credits only when the key names a credit bucket or when no fractional
  // quota is present (so a 5h/weekly bucket that also carries `remaining_amount` still
  // competes for `fiveHour`/`weekly` while retaining its discrete amount).
  if (CREDITS_KEY_PATTERN.test(key) || remainingFraction === undefined) {
    kind = 'credits';
  } else if (SESSION_KEY_PATTERN.test(key)) {
    kind = 'session';
  } else if (WEEKLY_KEY_PATTERN.test(key)) {
    kind = 'weekly';
  } else if (resetInSeconds !== undefined) {
    kind = resetInSeconds <= SIX_HOURS_SECONDS ? 'session' : 'weekly';
  }

  let bucket: QuotaBucket | undefined;
  if (remainingFraction !== undefined) {
    const clampedFraction = clamp(remainingFraction, 0, 1);
    const usedPercent = Math.round((1 - clampedFraction) * 1000) / 10;
    const remainingPercent = Math.round(clampedFraction * 1000) / 10;
    const windowSeconds =
      kind === 'session' ? FIVE_HOURS_SECONDS : kind === 'weekly' ? SEVEN_DAYS_SECONDS : undefined;

    bucket = {
      label: key,
      usedPercent,
      remainingPercent,
      resetsAt,
      ...(windowSeconds !== undefined ? { windowSeconds } : {}),
      ...(remainingAmount !== undefined ? { remainingAmount } : {}),
    };
  }

  return {
    key,
    kind,
    family,
    ...(isThirdParty ? { isThirdParty: true } : {}),
    bucket,
    remainingAmount,
    resetInSeconds,
  };
}

function scoreQuotaEntry(
  entry: ParsedAgyQuotaEntry,
  activeFamily: ModelFamily | undefined,
): number {
  let score = 0;
  if (activeFamily) {
    if (entry.family === activeFamily) {
      score += 100;
    } else if (entry.isThirdParty && activeFamily !== 'gemini') {
      score += 75;
    } else if (entry.family === undefined && !entry.isThirdParty) {
      score += 50;
    }
  } else if (entry.family === undefined && !entry.isThirdParty) {
    score += 20;
  } else if (entry.family === 'gemini') {
    score += 10;
  }
  if (entry.bucket !== undefined || entry.remainingAmount !== undefined) {
    score += 5;
  }
  return score;
}

/**
 * Pick the best quota entry for the active model family. With `restrictToFamily` (rolling
 * 5h/weekly windows), entries tagged with a different model family are never eligible, so a
 * weekly-only family cannot borrow another family's 5h bucket. Third-party (`3p-*`) pools are
 * likewise excluded for Gemini while remaining eligible for third-party families (Claude/GPT).
 * Account-wide pools such as credits keep the scored fallback (active family > unscoped > other).
 */
function pickBestAgyQuota(
  entries: ParsedAgyQuotaEntry[],
  activeFamily: ModelFamily | undefined,
  options?: { restrictToFamily?: boolean },
): ParsedAgyQuotaEntry | undefined {
  const eligible =
    activeFamily && options?.restrictToFamily === true
      ? entries.filter((entry) =>
          isAgyQuotaFamilyEligible(entry.family, entry.isThirdParty === true, activeFamily),
        )
      : entries;
  if (eligible.length === 0) {
    return undefined;
  }
  const sorted = [...eligible].sort((a, b) => {
    const diff = scoreQuotaEntry(b, activeFamily) - scoreQuotaEntry(a, activeFamily);
    if (diff !== 0) return diff;
    return a.key.localeCompare(b.key);
  });
  return sorted[0];
}

export function detectAgyPayload(payload: unknown): number {
  if (!isRecord(payload)) {
    return 0;
  }
  if (typeof payload.harness === 'string' && payload.harness.toLowerCase() === 'pi') {
    return 0;
  }

  let uniqueSignals = 0;

  if (
    typeof payload.product === 'string' &&
    payload.product.toLowerCase().includes('antigravity')
  ) {
    uniqueSignals += 1;
  }
  if (typeof payload.conversation_id === 'string') uniqueSignals += 1;
  if (typeof payload.conversation_title === 'string') uniqueSignals += 1;
  if (isRecord(payload.quota)) uniqueSignals += 1;
  if (isRecord(payload.vcs)) uniqueSignals += 1;
  if (isRecord(payload.cost) && typeof payload.cost.total_usd === 'number') uniqueSignals += 1;
  if (typeof payload.agent_state === 'string') uniqueSignals += 1;
  if (typeof payload.cycle_mode === 'string') uniqueSignals += 1;
  if (typeof payload.plan_tier === 'string') uniqueSignals += 1;
  if (typeof payload.terminal_width === 'number') uniqueSignals += 1;
  if (isRecord(payload.banked_resets)) uniqueSignals += 1;
  if (isRecord(payload.model) && typeof payload.model.effort === 'string') uniqueSignals += 1;
  if (Array.isArray(payload.subagents)) uniqueSignals += 1;
  if (isRecord(payload.battle)) uniqueSignals += 1;
  if (isRecord(payload.sandbox)) uniqueSignals += 1;
  if (
    typeof payload.artifact_count === 'number' ||
    typeof payload.pending_input_count === 'number' ||
    typeof payload.tool_confirmation_pending === 'boolean' ||
    typeof payload.task_count === 'number'
  ) {
    uniqueSignals += 1;
  }

  if (uniqueSignals > 0) {
    return Math.min(1, 0.85 + uniqueSignals * 0.03);
  }

  return 0;
}

export function parseAgyPayload(
  payload: unknown,
  options?: AgyParseOptions,
): NormalizedStatusContext {
  const root = isRecord(payload) ? payload : {};
  const now = options?.now ?? Date.now();
  const modelRaw = isRecord(root.model) ? root.model : undefined;
  const workspaceRaw = isRecord(root.workspace) ? root.workspace : undefined;
  const cwRaw = isRecord(root.context_window) ? root.context_window : undefined;
  const currentUsageRaw = cwRaw && isRecord(cwRaw.current_usage) ? cwRaw.current_usage : undefined;
  const costRaw = isRecord(root.cost) ? root.cost : undefined;
  const quotaRaw = isRecord(root.quota) ? root.quota : undefined;
  const vcsRaw = isRecord(root.vcs) ? root.vcs : undefined;
  const vimRaw = isRecord(root.vim) ? root.vim : undefined;

  const modelId = asString(modelRaw?.id);
  const rawModelDisplayName = asString(modelRaw?.display_name) ?? modelId;
  const { displayName: modelDisplayName, effort: modelEffort } = normalizeAgyModelAndEffort(
    rawModelDisplayName,
    asString(modelRaw?.effort),
  );
  const model = modelDisplayName
    ? {
        id: modelId,
        displayName: modelDisplayName,
        reasoningEffort: modelEffort,
      }
    : undefined;

  // Context window & current-turn breakdown (cacheRead/cacheWrite are turn-scoped from current_usage)
  const maxTokens = asPosNumber(cwRaw?.context_window_size) ?? asPosNumber(cwRaw?.max_tokens);
  // AGY 1.5.x reports `total_input_tokens` as the live context size (it equals
  // `used_percentage × context_window_size` on every refresh), not a session sum, while
  // `total_output_tokens` is the cumulative main-conversation output.
  const totalInputTokens = asNonNegNumber(cwRaw?.total_input_tokens);
  const payloadUsedPercent = asNumber(cwRaw?.used_percentage);
  const totalInputIsContext =
    totalInputTokens !== undefined &&
    maxTokens !== undefined &&
    payloadUsedPercent !== undefined &&
    Math.abs((payloadUsedPercent / 100) * maxTokens - totalInputTokens) <=
      (Number.isInteger(payloadUsedPercent) ? maxTokens * 0.005 + 1 : 2);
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
    (additiveTurnCachedRead === undefined && inclusiveTurnCachedRead !== undefined) ||
    totalIncludesCache(
      asNonNegNumber(currentUsageRaw?.total_tokens) ?? asNonNegNumber(currentUsageRaw?.totalTokens),
      turnInput,
      turnOutput,
      turnCachedRead,
      turnCachedWrite,
    );

  let derivedTurnUsedTokens: number | undefined;
  if (turnInput !== undefined || turnCachedWrite !== undefined || turnCachedRead !== undefined) {
    derivedTurnUsedTokens = turnInputIncludesCache
      ? Math.max(turnInput ?? 0, (turnCachedWrite ?? 0) + (turnCachedRead ?? 0))
      : (turnInput ?? 0) + (turnCachedWrite ?? 0) + (turnCachedRead ?? 0);
  }
  const explicitContextTokens =
    asNonNegNumber(cwRaw?.used_tokens) ??
    asNonNegNumber(cwRaw?.context_tokens) ??
    (totalInputIsContext ? totalInputTokens : undefined);
  const hasPositiveExplicitContext =
    explicitContextTokens !== undefined && explicitContextTokens > 0;
  const usedTokens = hasPositiveExplicitContext
    ? explicitContextTokens
    : (derivedTurnUsedTokens ?? explicitContextTokens);

  const cwEnv = parseContextWindowOverride(options?.env);
  const modelContextHint =
    inferModelContextWindow(modelId) ?? inferModelContextWindow(rawModelDisplayName);
  const contextWindow = deriveContextWindow({
    usedTokens,
    maxTokens,
    usedPercent: asNumber(cwRaw?.used_percentage),
    remainingPercent: asNumber(cwRaw?.remaining_percentage),
    usableThreshold: asPosNumber(cwRaw?.auto_compact_threshold_percent),
    overrideMaxTokens: cwEnv.override,
    fallbackMaxTokens: modelContextHint ?? cwEnv.fallback,
    usedTokensFromCurrentUsage:
      !hasPositiveExplicitContext &&
      (derivedTurnUsedTokens !== undefined || explicitContextTokens === 0),
  });

  // Token counters + current-turn breakdown (cacheRead/cacheWrite are turn-scoped from current_usage).
  // Context-scoped `total_input_tokens` is tagged so `enrichTranscript` swaps in full-session
  // transcript sums (main + subagent conversations) when token widgets are shown.
  const tokensInput = totalInputTokens ?? turnInput;
  const tokensOutput = asNonNegNumber(cwRaw?.total_output_tokens) ?? turnOutput;
  const cachedRead = turnCachedRead;
  const cachedWrite = turnCachedWrite;
  const tokensTotal =
    tokensInput !== undefined || tokensOutput !== undefined
      ? (totalInputTokens === undefined ? (derivedTurnUsedTokens ?? 0) : (tokensInput ?? 0)) +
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

  setTokenCacheSemantics(tokens, {
    cacheScope: 'turn',
    inputIncludesCache:
      totalInputTokens === undefined ? turnInputIncludesCache : totalInputIsContext,
    turnInputIncludesCache,
    ...(totalInputIsContext ? { totalsScope: 'context' as const } : {}),
  });

  // Prompt cache hit ratio (additive by default for AGY `current_usage`, inclusive if Gemini/OpenAI schema)
  const hitRatio = turnInputIncludesCache
    ? computeInclusiveCacheHitRatio(turnInput, turnCachedRead, turnCachedWrite)
    : computeAdditiveCacheHitRatio(turnInput, turnCachedRead, turnCachedWrite);
  const promptCache: NormalizedStatusContext['promptCache'] =
    hitRatio !== undefined ? { hitRatio } : undefined;

  // Cost: AGY uses `cost.total_usd`, optional `subagent_usd`, `estimated`
  const totalUsd = asNumber(costRaw?.total_usd);
  const subagentUsd = asNumber(costRaw?.subagent_usd);
  const estimated = asBoolean(costRaw?.estimated);
  const cost =
    totalUsd !== undefined || subagentUsd !== undefined || estimated !== undefined
      ? {
          ...(totalUsd !== undefined ? { totalUsd } : {}),
          ...(subagentUsd !== undefined ? { subagentUsd } : {}),
          ...(estimated !== undefined ? { estimated } : {}),
        }
      : undefined;

  // Quota map with active model-family scoring (claude / gpt / gemini) + credits + banked_resets
  const activeFamily = detectModelFamily([modelId, modelDisplayName].filter(Boolean).join(' '));
  const extra: Record<string, QuotaBucket> = {};
  const modelQuotas: Record<string, QuotaBucket> = {};
  const sessionCandidates: ParsedAgyQuotaEntry[] = [];
  const weeklyCandidates: ParsedAgyQuotaEntry[] = [];
  const otherCandidates: ParsedAgyQuotaEntry[] = [];
  const creditCandidates: ParsedAgyQuotaEntry[] = [];
  let fiveHourDisabled = false;
  let weeklyDisabled = false;

  if (quotaRaw) {
    for (const [key, entryRaw] of Object.entries(quotaRaw)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
        continue;
      }
      if (isRecord(entryRaw) && isExplicitlyDisabledAgyQuota(entryRaw)) {
        const disabled = classifyDisabledAgyQuotaWindow(key, entryRaw, now);
        if (isAgyQuotaFamilyEligible(disabled.family, disabled.isThirdParty, activeFamily)) {
          if (disabled.kind === 'session') {
            fiveHourDisabled = true;
          } else if (disabled.kind === 'weekly') {
            weeklyDisabled = true;
          }
        }
        continue;
      }
      const parsed = parseAgyQuotaEntry(key, entryRaw, now);
      if (!parsed) {
        continue;
      }
      if (parsed.bucket) {
        extra[key] = parsed.bucket;
      }

      if (parsed.kind === 'credits') {
        creditCandidates.push(parsed);
      } else if (parsed.kind === 'session' && parsed.bucket) {
        modelQuotas[key] = parsed.bucket;
        sessionCandidates.push(parsed);
      } else if (parsed.kind === 'weekly' && parsed.bucket) {
        modelQuotas[key] = parsed.bucket;
        weeklyCandidates.push(parsed);
      } else if (parsed.bucket) {
        modelQuotas[key] = parsed.bucket;
        otherCandidates.push(parsed);
      }
    }
  }

  const rollingPick = { restrictToFamily: true };
  const bestWeekly = pickBestAgyQuota(weeklyCandidates, activeFamily, rollingPick);
  const bestSession =
    pickBestAgyQuota(sessionCandidates, activeFamily, rollingPick) ??
    (bestWeekly ? undefined : pickBestAgyQuota(otherCandidates, activeFamily, rollingPick));
  const bestCredits = pickBestAgyQuota(creditCandidates, activeFamily);

  const fiveHour = bestSession?.bucket;
  const weekly = bestWeekly?.bucket;
  const credits: CreditsInfo | undefined =
    bestCredits?.remainingAmount !== undefined
      ? { remaining: bestCredits.remainingAmount }
      : undefined;

  // Banked resets (`agy` 1.5.21 Go struct)
  const bankedRaw = isRecord(root.banked_resets) ? root.banked_resets : undefined;
  let bankedResets: BankedResetsInfo | undefined;
  if (bankedRaw) {
    const totalRemaining = asNumber(bankedRaw.total_remaining);
    const claimableCount = asNumber(bankedRaw.claimable_count);
    const expireStr = asString(bankedRaw.soonest_expire_time);
    const expireMs = expireStr ? Date.parse(expireStr) : Number.NaN;
    if (totalRemaining !== undefined || claimableCount !== undefined) {
      bankedResets = {
        totalRemaining: Math.max(0, Math.floor(totalRemaining ?? 0)),
        claimableCount: Math.max(0, Math.floor(claimableCount ?? 0)),
        ...(Number.isFinite(expireMs) ? { soonestExpireAt: expireMs } : {}),
      };
    }
  }

  const hasExtra = Object.keys(extra).length > 0;
  const hasModelQuotas = Object.keys(modelQuotas).length > 0;
  const quotas =
    fiveHour || weekly || hasExtra || hasModelQuotas || credits || bankedResets
      ? {
          ...(fiveHour ? { fiveHour } : {}),
          ...(weekly ? { weekly } : {}),
          ...(hasExtra ? { extra } : {}),
          ...(hasModelQuotas ? { modelQuotas } : {}),
          ...(bankedResets ? { bankedResets } : {}),
          ...(credits ? { credits } : {}),
        }
      : undefined;
  const markFiveHourDisabled = !fiveHour && fiveHourDisabled;
  const markWeeklyDisabled = !weekly && weeklyDisabled;
  if (quotas && (markFiveHourDisabled || markWeeklyDisabled)) {
    setQuotaWindowMeta(quotas, {
      ...(markFiveHourDisabled ? { fiveHourDisabled: true } : {}),
      ...(markWeeklyDisabled ? { weeklyDisabled: true } : {}),
    });
  }

  // Agents / subagents / tasks / artifacts
  const agentRaw = isRecord(root.agent) ? root.agent : undefined;
  const activeAgentName = asString(agentRaw?.name);
  let subagents: SubagentSummary[] | undefined;
  if (Array.isArray(root.subagents)) {
    const parsedSubs: SubagentSummary[] = [];
    for (const item of root.subagents) {
      if (!isRecord(item)) continue;
      const name = asString(item.name);
      const status = asString(item.status);
      if (!name || !status) continue;
      parsedSubs.push({
        name,
        ...(asString(item.role) ? { role: asString(item.role) } : {}),
        ...(asString(item.model) ? { model: asString(item.model) } : {}),
        status,
      });
    }
    if (parsedSubs.length > 0) {
      subagents = parsedSubs;
    }
  }
  const backgroundTasks = asNumber(root.task_count);
  const artifacts = asNumber(root.artifact_count);
  const agents =
    activeAgentName || subagents || backgroundTasks !== undefined || artifacts !== undefined
      ? {
          ...(activeAgentName ? { activeName: activeAgentName } : {}),
          ...(subagents ? { subagents } : {}),
          ...(backgroundTasks !== undefined ? { backgroundTasks } : {}),
          ...(artifacts !== undefined ? { artifacts } : {}),
        }
      : undefined;

  // Sandbox
  const sandboxRaw = isRecord(root.sandbox) ? root.sandbox : undefined;
  const sandboxEnabled = asBoolean(sandboxRaw?.enabled);
  const sandbox =
    sandboxEnabled !== undefined
      ? {
          enabled: sandboxEnabled,
          ...(asBoolean(sandboxRaw?.allow_network) !== undefined
            ? { allowNetwork: asBoolean(sandboxRaw?.allow_network) }
            : {}),
        }
      : undefined;

  // VCS
  const vcsTypeRaw = asString(vcsRaw?.type)?.toLowerCase();
  const vcsType: 'git' | 'jj' | 'hg' =
    vcsTypeRaw === 'jj' ? 'jj' : vcsTypeRaw === 'hg' ? 'hg' : 'git';
  const vcs = vcsRaw
    ? {
        type: vcsType,
        branch: asString(vcsRaw.branch),
        worktree: asString(vcsRaw.client),
        dirty: asBoolean(vcsRaw.dirty),
      }
    : undefined;

  let terminalWidth: number;
  let insetLeft: number | undefined;
  if (options?.terminalWidth !== undefined) {
    terminalWidth = options.terminalWidth;
  } else {
    const payloadWidth = asNumber(root.terminal_width);
    const flooredPayload =
      payloadWidth !== undefined && Math.floor(payloadWidth) > 0
        ? Math.floor(payloadWidth)
        : undefined;
    const env = options?.env ?? process.env;
    const inTmux = Boolean(env.TMUX?.trim() && env.TMUX_PANE?.trim());
    // Skip synchronous tmux probing whenever AGY already provides a valid non-80 terminal_width.
    // Only probe tmux when width is missing or equals the stale pre-SIGWINCH default of 80.
    const needsTmuxProbe = inTmux && (flooredPayload === undefined || flooredPayload === 80);
    const rawTmuxWidth = needsTmuxProbe
      ? options?.preProbedTmuxWidth !== undefined
        ? (options.preProbedTmuxWidth ?? undefined)
        : options?.probeTmuxPane
          ? options.probeTmuxPane()
          : probeTmuxPaneWidth(env)
      : undefined;
    const tmuxWidth =
      typeof rawTmuxWidth === 'number' &&
      Number.isFinite(rawTmuxWidth) &&
      Math.floor(rawTmuxWidth) > 0 &&
      rawTmuxWidth <= 10000
        ? Math.floor(rawTmuxWidth)
        : undefined;

    // Tmux width disambiguation:
    // 1. Missing payload width -> use tmux pane width or live TTY fallback.
    // 2. Stale pre-SIGWINCH `80` (when pane != 80) -> trust tmux pane width.
    // 3. Otherwise use payload `terminal_width` directly without forking tmux, then apply
    //    symmetric horizontal inset (2 cols left + 2 cols right).
    let rawWidth: number;
    if (flooredPayload === undefined) {
      rawWidth =
        tmuxWidth ??
        (options?.detectWidth
          ? options.detectWidth(120)
          : options?.env !== undefined && options.env !== process.env
            ? getTerminalWidth(120, env, { probeTty: false })
            : getTerminalWidth(120, process.env, { probeTty: true, skipTmuxProbe: inTmux }));
    } else if (flooredPayload === 80 && tmuxWidth !== undefined && tmuxWidth !== 80) {
      rawWidth = tmuxWidth;
    } else {
      rawWidth = flooredPayload;
    }

    terminalWidth = applyAgyChromeMargin(rawWidth);
    const computedInset = computeAgyHorizontalInset(rawWidth, terminalWidth);
    if (computedInset > 0) {
      insetLeft = computedInset;
    }
  }

  const cwd = asString(workspaceRaw?.current_dir) ?? asString(root.cwd) ?? '';
  const projectDir = asString(workspaceRaw?.project_dir);

  const cycleMode = asString(root.cycle_mode);
  const toolConfirmationPending = asBoolean(root.tool_confirmation_pending);
  const pendingInputCount = asNumber(root.pending_input_count);
  const exceeds200k = asBoolean(root.exceeds_200k_tokens);

  return {
    harness: {
      id: 'agy',
      displayName: 'AGY',
      version: asString(root.version),
      planTier: asString(root.plan_tier),
      accountEmail: asString(root.email),
    },
    session: {
      id: asString(root.session_id) ?? asString(root.conversation_id),
      name: asString(root.conversation_title),
      agentState: asString(root.agent_state),
      effort: modelEffort,
      vimMode: asString(vimRaw?.mode),
      ...(cycleMode ? { cycleMode } : {}),
      ...(toolConfirmationPending !== undefined ? { toolConfirmationPending } : {}),
      ...(pendingInputCount !== undefined ? { pendingInputCount } : {}),
      ...(exceeds200k !== undefined ? { exceeds200k } : {}),
      transcriptPath: asString(root.transcript_path),
    },
    model,
    contextWindow,
    tokens,
    ...(promptCache ? { promptCache } : {}),
    cost,
    quotas,
    ...(agents ? { agents } : {}),
    ...(sandbox ? { sandbox } : {}),
    workspace: {
      cwd,
      projectDir,
    },
    vcs,
    terminal: {
      width: terminalWidth,
      colorLevel: resolveColorLevel(options?.colorLevel, options?.env),
      ...(insetLeft !== undefined ? { insetLeft } : {}),
    },
    rawPayload: payload,
  };
}

export const agyAdapter: HarnessAdapter = {
  id: 'agy',
  displayName: 'Antigravity',
  shortCode: 'AGY',
  protocol: 'stdin-ansi',
  detect: detectAgyPayload,
  parse: parseAgyPayload,
};
