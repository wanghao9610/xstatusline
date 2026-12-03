import type {
  AdapterParseOptions,
  HarnessAdapter,
  NormalizedStatusContext,
  QuotaBucket,
} from '../core/types.js';
import { getTerminalWidth } from '../render/width.js';
import {
  asNumber,
  asString,
  clamp,
  deriveContextWindow,
  isRecord,
  parseContextWindowOverride,
  resolveColorLevel,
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

function parseCodexRateLimitWindow(
  raw: unknown,
  fallbackLabel: string,
): ParsedRateLimitWindow | undefined {
  if (!isRecord(raw)) {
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
  if (mId && (idLower === mId || idLower.includes(mId) || nameLower.includes(mId))) {
    return 100;
  }
  if (mName && (idLower.includes(mName) || nameLower.includes(mName))) {
    return 90;
  }
  if (idLower === 'codex' || idLower.includes('default') || idLower === 'main') {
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
  const usageTotalRaw = usageRaw && isRecord(usageRaw.total) ? usageRaw.total : undefined;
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

  // Context window
  const cwEnv = parseContextWindowOverride(options?.env);
  const contextWindow = deriveContextWindow({
    usedTokens: asNumber(usageContextRaw?.used_tokens),
    maxTokens: asNumber(usageContextRaw?.context_window_size),
    usedPercent: asNumber(usageContextRaw?.used_percentage),
    remainingPercent: asNumber(usageContextRaw?.remaining_percentage),
    overrideMaxTokens: cwEnv.override,
    fallbackMaxTokens: cwEnv.fallback,
  });

  // Total token breakdown
  const tokensInput = asNumber(usageTotalRaw?.total_input_tokens);
  const tokensOutput = asNumber(usageTotalRaw?.output_tokens);
  const cachedRead = asNumber(usageTotalRaw?.cache_read_input_tokens);
  const cachedWrite = asNumber(usageTotalRaw?.cache_write_input_tokens);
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
        }
      : undefined;

  // Prompt cache hit ratio: Codex `total_input_tokens` is INCLUSIVE of cache_read + cache_write + other_input_tokens
  const promptCache =
    cachedRead !== undefined && tokensInput !== undefined && tokensInput > 0
      ? {
          hitRatio: clamp(cachedRead / tokensInput, 0, 1),
        }
      : undefined;

  // Cost & credits
  const totalUsd = asNumber(usageCostRaw?.total_cost_usd);
  const totalCredits = asNumber(usageCostRaw?.total_credits);
  const cost = totalUsd !== undefined ? { totalUsd } : undefined;
  const credits = totalCredits !== undefined ? { used: totalCredits } : undefined;

  // Account rate limits: array of { limit_id, limit_name, primary_limit, secondary_limit }.
  // Prefer entries matching the active model or default Codex limit over arbitrary model-specific entries.
  let fiveHour: QuotaBucket | undefined;
  let fiveHourScore = -1;
  let weekly: QuotaBucket | undefined;
  let weeklyScore = -1;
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

      if (primary) {
        const primaryKey = `${limitId}:primary`;
        extra[primaryKey in extra ? `${limitId}-${idx}:primary` : primaryKey] = primary.bucket;
        if (primary.windowMinutes !== undefined && primary.windowMinutes > 1440) {
          if (entryScore > weeklyScore) {
            weekly = primary.bucket;
            weeklyScore = entryScore;
          }
        } else if (entryScore > fiveHourScore) {
          fiveHour = primary.bucket;
          fiveHourScore = entryScore;
        }
      }

      if (secondary) {
        const secondaryKey = `${limitId}:secondary`;
        extra[secondaryKey in extra ? `${limitId}-${idx}:secondary` : secondaryKey] =
          secondary.bucket;
        if (secondary.windowMinutes !== undefined && secondary.windowMinutes <= 1440) {
          if (entryScore > fiveHourScore) {
            fiveHour = secondary.bucket;
            fiveHourScore = entryScore;
          }
        } else if (entryScore > weeklyScore) {
          weekly = secondary.bucket;
          weeklyScore = entryScore;
        }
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
