import type {
  AdapterParseOptions,
  HarnessAdapter,
  NormalizedStatusContext,
} from '../core/types.js';
import { detectLiveTerminalWidth } from '../render/width.js';
import {
  asNumber,
  asString,
  clamp,
  deriveContextWindow,
  extractWorktreeBasename,
  isRecord,
  parseContextWindowOverride,
  resolveColorLevel,
  round2,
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

  // Context window: live window uses `context_tokens`
  const cwEnv = parseContextWindowOverride(options?.env);
  const contextWindow = deriveContextWindow({
    usedTokens: asNumber(cwRaw?.context_tokens),
    maxTokens: asNumber(cwRaw?.context_window_size),
    usedPercent: asNumber(cwRaw?.used_percentage),
    remainingPercent: asNumber(cwRaw?.remaining_percentage),
    usableThreshold: asNumber(cwRaw?.auto_compact_threshold_percent),
    overrideMaxTokens: cwEnv.override,
    fallbackMaxTokens: cwEnv.fallback,
  });

  // Cumulative session token counters
  const sessionInputTokens = asNumber(cwRaw?.session_input_tokens);
  const sessionUsageInput = asNumber(sessionUsageRaw?.input_tokens);
  const cwInputTokens = asNumber(cwRaw?.input_tokens) ?? asNumber(cwRaw?.total_input_tokens);
  const tokensInput = pickTokenCount(sessionInputTokens, sessionUsageInput, cwInputTokens);
  const tokensOutput = pickTokenCount(
    asNumber(cwRaw?.session_output_tokens),
    asNumber(sessionUsageRaw?.output_tokens),
    asNumber(cwRaw?.output_tokens),
    asNumber(cwRaw?.total_output_tokens),
  );
  const cachedRead =
    asNumber(sessionUsageRaw?.cache_read_input_tokens) ?? asNumber(cwRaw?.cache_read_input_tokens);
  const cachedWrite =
    asNumber(sessionUsageRaw?.cache_creation_input_tokens) ??
    asNumber(cwRaw?.cache_creation_input_tokens);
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

  // Prompt cache hit ratio (guard additive vs inclusive `session_usage.input_tokens`).
  // If `baseInput < cachedRead + cw`, `baseInput` cannot include cached tokens so it MUST be additive.
  let promptCache: NormalizedStatusContext['promptCache'];
  if (cachedRead !== undefined) {
    const baseInput = sessionUsageInput ?? sessionInputTokens ?? cwInputTokens ?? 0;
    const cw = cachedWrite ?? 0;
    const additiveDenom = baseInput + cachedRead + cw;
    const isAdditive =
      baseInput < cachedRead + cw ||
      (sessionInputTokens !== undefined && sessionInputTokens >= additiveDenom);
    const denom = isAdditive ? additiveDenom : Math.max(baseInput, cachedRead + cw);
    if (denom > 0) {
      promptCache = {
        hitRatio: clamp(cachedRead / denom, 0, 1),
      };
    }
  }

  // Native token speed from `cost.total_api_duration_ms` (>= 500ms guard).
  // Guard against resumed-session scope mismatch (cumulative `session_output_tokens` divided
  // by post-resume `cost.total_api_duration_ms`), allowing `enrichGrokSpeed` to measure deltas.
  const apiDurationMs = asNumber(costRaw?.total_api_duration_ms);
  let speed: NormalizedStatusContext['speed'];
  if (apiDurationMs !== undefined && apiDurationMs >= 500) {
    const apiSec = apiDurationMs / 1000;
    const outputTokPerSec = tokensOutput !== undefined ? round2(tokensOutput / apiSec) : undefined;
    const inputTokPerSec = tokensInput !== undefined ? round2(tokensInput / apiSec) : undefined;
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
      width: options?.terminalWidth ?? detectLiveTerminalWidth(120),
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
