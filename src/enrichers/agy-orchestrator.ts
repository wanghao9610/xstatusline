import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expandHome } from '../config/defaults.js';
import type { NormalizedStatusContext } from '../core/types.js';
import { resolveTranscriptPath } from './transcript.js';

export const AGY_ORCHESTRATOR_DEFAULT_EFFORT = 'high';
const MAX_AGY_SETTINGS_BYTES = 2 * 1024 * 1024;
const TRANSCRIPT_HEAD_PEEK_BYTES = 8 * 1024;
const TRANSCRIPT_TAIL_BYTES = 128 * 1024;

const ORCHESTRATOR_NAME_RE = /\borchestrator\b/i;

const PAREN_EFFORT_RE =
  /\(\s*(none|off|minimal|low|medium|med|high|xhigh|x[-_\s]?high|extra(?:[-_\s]?high)?|very[-_\s]?high|max)\s*\)\s*$/i;
const SUFFIX_EFFORT_RE =
  /(?:^|[-_\s])(none|off|minimal|low|medium|med|high|xhigh|x[-_]high|extra(?:[-_]high)?|very[-_]high|max)$/i;

const HELPER_SUBMODEL_RE =
  /(?:^|[^a-z0-9])(?:flash[-_\s]?lite|nano|embedding|tts|transcribe|lyria|claude[-_\s]+haiku)(?:$|[^a-z0-9])/i;

const KNOWN_PLANNER_TAGS = new Set(['carbon', 'argon', 'claude-opus', 'gemini-pro']);
const KNOWN_EXECUTOR_TAGS = new Set(['helium', 'hydrogen', 'claude-sonnet', 'gemini-flash']);

const EFFORT_RANK: Record<string, number> = {
  off: 0,
  none: 0,
  minimal: 1,
  low: 2,
  medium: 3,
  high: 4,
  xhigh: 5,
  max: 6,
};

export interface AgyOrchestratorSettings {
  planner?: string;
  executor?: string;
}

export interface AgyOrchestratorOptions {
  /** Optional environment variable map override (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv;
  /** Optional home directory override for deterministic isolation in tests. */
  homeDir?: string;
  /** Optional explicit AGY config directory override (defaults to `<home>/.gemini/antigravity-cli`). */
  agyConfigDir?: string;
  /** Pre-loaded `orchestrator` settings (`null` means already read and absent/unreadable). */
  preloadedSettings?: AgyOrchestratorSettings | null;
  /** Pre-collected `PLANNER_RESPONSE` model IDs from `enrichTranscript` (avoids re-reading transcript). */
  observedModels?: readonly string[];
}

export interface ResolvedSettingsRoleEfforts {
  plannerEffort?: string;
  executorEffort?: string;
  plannerConflict: boolean;
  effectivePlannerTag?: string;
  effectiveExecutorTag?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function resolveHomeDir(env?: NodeJS.ProcessEnv, homeDir?: string): string {
  if (homeDir && homeDir.trim().length > 0) {
    return path.resolve(homeDir.trim());
  }
  const effectiveEnv = env ?? process.env;
  const envHome = effectiveEnv.HOME?.trim();
  if (envHome) {
    return path.resolve(envHome);
  }
  return path.resolve(os.homedir());
}

/**
 * Resolve the Antigravity CLI configuration directory (`~/.gemini/antigravity-cli` by default).
 */
export function getAgyConfigDir(
  env?: NodeJS.ProcessEnv,
  homeDir?: string,
  agyConfigDir?: string,
): string {
  const resolvedHome = resolveHomeDir(env, homeDir);
  if (agyConfigDir && agyConfigDir.trim().length > 0) {
    return path.resolve(expandHome(agyConfigDir.trim(), resolvedHome));
  }
  const effectiveEnv = env ?? process.env;
  const envDir =
    env !== undefined || homeDir === undefined ? effectiveEnv.AGY_CONFIG_DIR?.trim() : undefined;
  if (envDir) {
    return path.resolve(expandHome(envDir, resolvedHome));
  }
  return path.join(resolvedHome, '.gemini', 'antigravity-cli');
}

/**
 * Return true when an AGY model identifier or display name represents Orchestrator mode.
 */
export function isAgyOrchestratorModel(
  modelId: string | undefined,
  displayName: string | undefined,
): boolean {
  return Boolean(
    (modelId && ORCHESTRATOR_NAME_RE.test(modelId)) ||
    (displayName && ORCHESTRATOR_NAME_RE.test(displayName)),
  );
}

/**
 * Normalize raw effort tokens (e.g. `"XHigh"`, `"Extra"`, `"Extra High"`, `"Med"`) into
 * canonical lowercase effort names.
 */
export function normalizeAgyEffortToken(raw: string | undefined): string | undefined {
  if (!raw) {
    return undefined;
  }
  const compact = raw
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, '-');
  switch (compact) {
    case 'none':
    case 'off':
    case 'minimal':
    case 'low':
    case 'medium':
    case 'high':
    case 'xhigh':
    case 'max':
      return compact;
    case 'med':
      return 'medium';
    case 'extra':
    case 'extra-high':
    case 'x-high':
    case 'very-high':
      return 'xhigh';
    default:
      return undefined;
  }
}

/**
 * Extract a normalized reasoning effort level from an AGY model label or model ID
 * (e.g. `"Gemini Neon (XHigh)"`, `"Gemini Neon (Extra)"`, `"gemini-4-neon-xhigh"`,
 * `"Claude Opus 5.5 (1M) (Max)"`, `"claude-opus-5-5-medium"`).
 */
export function extractEffortFromModelSpec(spec: string | undefined): string | undefined {
  const trimmed = asNonEmptyString(spec);
  if (!trimmed) {
    return undefined;
  }
  const parenMatch = PAREN_EFFORT_RE.exec(trimmed);
  if (parenMatch?.[1]) {
    return normalizeAgyEffortToken(parenMatch[1]);
  }
  const suffixMatch = SUFFIX_EFFORT_RE.exec(trimmed);
  if (suffixMatch?.[1]) {
    return normalizeAgyEffortToken(suffixMatch[1]);
  }
  return undefined;
}

/**
 * Return true for auxiliary helper models (e.g. `gemini-3.5-flash-lite`) that should not be
 * treated as Orchestrator Planner or Executor steps.
 */
export function isHelperSubModel(spec: string | undefined): boolean {
  if (!spec) {
    return false;
  }
  return HELPER_SUBMODEL_RE.test(spec);
}

/**
 * Extract a canonical AGY model identity tag (e.g. `'neon'`, `'carbon'`, `'helium'`,
 * `'hydrogen'`, `'argon'`, `'claude-opus'`, `'claude-sonnet'`) for role matching and
 * settings-vs-session planner conflict detection.
 */
export function extractAgyModelTag(spec: string | undefined): string | undefined {
  const trimmed = asNonEmptyString(spec);
  if (!trimmed) {
    return undefined;
  }
  const lower = trimmed.toLowerCase();
  if (/(?:^|[^a-z0-9])claude[-_\s]+opus(?:$|[^a-z0-9])/.test(lower)) {
    return 'claude-opus';
  }
  if (/(?:^|[^a-z0-9])claude[-_\s]+sonnet(?:$|[^a-z0-9])/.test(lower)) {
    return 'claude-sonnet';
  }
  if (/(?:^|[^a-z0-9])claude[-_\s]+haiku(?:$|[^a-z0-9])/.test(lower)) {
    return 'claude-haiku';
  }
  if (/(?:^|[^a-z0-9])neon(?:$|[^a-z0-9])/.test(lower)) {
    return 'neon';
  }
  if (/(?:^|[^a-z0-9])carbon(?:$|[^a-z0-9])/.test(lower)) {
    return 'carbon';
  }
  if (/(?:^|[^a-z0-9])argon(?:$|[^a-z0-9])/.test(lower)) {
    return 'argon';
  }
  if (/(?:^|[^a-z0-9])helium(?:$|[^a-z0-9])/.test(lower)) {
    return 'helium';
  }
  if (/(?:^|[^a-z0-9])hydrogen(?:$|[^a-z0-9])/.test(lower)) {
    return 'hydrogen';
  }
  if (/gemini[-_\s]+3(?:\.\d+)?[-_\s]+pro(?:$|[^a-z0-9])/.test(lower)) {
    return 'gemini-pro';
  }
  if (
    !HELPER_SUBMODEL_RE.test(lower) &&
    /gemini[-_\s]+3(?:\.\d+)?[-_\s]+flash(?:$|[^a-z0-9])/.test(lower)
  ) {
    return 'gemini-flash';
  }
  return undefined;
}

/**
 * Extract the active Orchestrator planner tag from payload `displayName` (preferred, e.g.
 * `"Orchestrator (Carbon)"`) or `modelId` (e.g. `"gemini-pro-orchestrator-neon"`).
 */
export function extractPayloadPlannerTag(
  modelId: string | undefined,
  displayName: string | undefined,
): string | undefined {
  return extractAgyModelTag(displayName) ?? extractAgyModelTag(modelId);
}

/**
 * Asynchronously read the `orchestrator` (`planner`, `executor`) block from
 * `~/.gemini/antigravity-cli/settings.json`. Never throws.
 */
export async function readAgyOrchestratorSettingsAsync(
  options?: Pick<AgyOrchestratorOptions, 'env' | 'homeDir' | 'agyConfigDir'>,
): Promise<AgyOrchestratorSettings | null> {
  const configDir = getAgyConfigDir(options?.env, options?.homeDir, options?.agyConfigDir);
  const settingsPath = path.join(configDir, 'settings.json');
  try {
    const stat = await fs.stat(settingsPath);
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_AGY_SETTINGS_BYTES) {
      return null;
    }
    const raw = await fs.readFile(settingsPath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || !isRecord(parsed.orchestrator)) {
      return null;
    }
    const planner = asNonEmptyString(parsed.orchestrator.planner);
    const executor = asNonEmptyString(parsed.orchestrator.executor);
    if (!planner && !executor) {
      return {};
    }
    return {
      ...(planner ? { planner } : {}),
      ...(executor ? { executor } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Resolve per-role effort levels from `settings.json`, rejecting `orchestrator.planner`
 * when its model family contradicts the active payload's planner (e.g. `settings` has Neon
 * while the session was started with `Orchestrator (Carbon)`). `executor` is unaffected.
 */
export function resolveSettingsRoleEfforts(
  settings: AgyOrchestratorSettings | null | undefined,
  modelId: string | undefined,
  displayName: string | undefined,
): ResolvedSettingsRoleEfforts {
  const payloadPlannerTag = extractPayloadPlannerTag(modelId, displayName);
  const settingsPlannerTag = extractAgyModelTag(settings?.planner);
  const plannerConflict = Boolean(
    payloadPlannerTag && settingsPlannerTag && payloadPlannerTag !== settingsPlannerTag,
  );
  const plannerEffort = plannerConflict ? undefined : extractEffortFromModelSpec(settings?.planner);
  const executorEffort = extractEffortFromModelSpec(settings?.executor);
  const effectivePlannerTag =
    payloadPlannerTag ?? (plannerConflict ? undefined : settingsPlannerTag);
  const effectiveExecutorTag = extractAgyModelTag(settings?.executor);

  return {
    ...(plannerEffort ? { plannerEffort } : {}),
    ...(executorEffort ? { executorEffort } : {}),
    plannerConflict,
    ...(effectivePlannerTag ? { effectivePlannerTag } : {}),
    ...(effectiveExecutorTag ? { effectiveExecutorTag } : {}),
  };
}

function effortRank(effort: string): number {
  return Object.hasOwn(EFFORT_RANK, effort) ? EFFORT_RANK[effort]! : 3;
}

function splitSameModelEfforts(efforts: readonly string[]): {
  plannerEffort?: string;
  executorEffort?: string;
} {
  // Collect the latest 2 distinct efforts observed chronologically (scanning from the tail).
  const latestDistinct: string[] = [];
  for (let i = efforts.length - 1; i >= 0 && latestDistinct.length < 2; i -= 1) {
    const val = efforts[i]!;
    if (!latestDistinct.includes(val)) {
      latestDistinct.push(val);
    }
  }
  if (latestDistinct.length === 0) {
    return {};
  }
  if (latestDistinct.length === 1) {
    return { plannerEffort: latestDistinct[0] };
  }
  const [a, b] = latestDistinct as [string, string];
  if (effortRank(a) >= effortRank(b)) {
    return { plannerEffort: a, executorEffort: b };
  }
  return { plannerEffort: b, executorEffort: a };
}

/**
 * Infer Orchestrator planner & executor effort levels from chronologically ordered
 * `PLANNER_RESPONSE` model IDs captured from `transcript.jsonl`.
 */
export function inferOrchestratorEffortsFromModels(
  observedModels: readonly string[],
  context?: {
    plannerTag?: string;
    executorTag?: string;
  },
): { plannerEffort?: string; executorEffort?: string } {
  interface ParsedEntry {
    tag?: string;
    effort: string;
  }

  const entries: ParsedEntry[] = [];
  for (const rawModel of observedModels) {
    if (!rawModel || isHelperSubModel(rawModel)) {
      continue;
    }
    const effort = extractEffortFromModelSpec(rawModel);
    if (!effort) {
      continue;
    }
    entries.push({
      tag: extractAgyModelTag(rawModel),
      effort,
    });
  }

  if (entries.length === 0) {
    return {};
  }

  const expectedPlannerTag = context?.plannerTag;
  const expectedExecutorTag = context?.executorTag;

  if (expectedPlannerTag) {
    const plannerEntries = entries.filter((e) => e.tag === expectedPlannerTag);
    const sameModelExpected = expectedExecutorTag === expectedPlannerTag;
    const distinctTags = new Set(entries.map((e) => e.tag).filter(Boolean));

    // Same-model handoff (e.g. Gemini Neon XHigh planner + Gemini Neon Low executor)
    if (
      plannerEntries.length > 0 &&
      (sameModelExpected || (distinctTags.size === 1 && distinctTags.has(expectedPlannerTag)))
    ) {
      return splitSameModelEfforts(plannerEntries.map((e) => e.effort));
    }

    const plannerEffort =
      plannerEntries.length > 0 ? plannerEntries[plannerEntries.length - 1]!.effort : undefined;

    let executorEffort: string | undefined;
    if (expectedExecutorTag) {
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        if (entries[i]!.tag === expectedExecutorTag) {
          executorEffort = entries[i]!.effort;
          break;
        }
      }
    }
    if (!executorEffort) {
      // Prefer known executor families first, then any non-planner model with a valid tag.
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        const tag = entries[i]!.tag;
        if (tag && tag !== expectedPlannerTag && KNOWN_EXECUTOR_TAGS.has(tag)) {
          executorEffort = entries[i]!.effort;
          break;
        }
      }
    }
    if (!executorEffort) {
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        const tag = entries[i]!.tag;
        if (tag && tag !== expectedPlannerTag && !KNOWN_PLANNER_TAGS.has(tag)) {
          executorEffort = entries[i]!.effort;
          break;
        }
      }
    }

    return {
      ...(plannerEffort ? { plannerEffort } : {}),
      ...(executorEffort ? { executorEffort } : {}),
    };
  }

  // Fallback when payload & settings didn't specify a planner tag (e.g. bare `"Orchestrator"`).
  const distinctTags = new Set(entries.map((e) => e.tag).filter(Boolean));
  if (distinctTags.size === 1) {
    const [onlyTag] = [...distinctTags];
    if (onlyTag && KNOWN_EXECUTOR_TAGS.has(onlyTag)) {
      return { executorEffort: entries[entries.length - 1]!.effort };
    }
    return splitSameModelEfforts(entries.map((e) => e.effort));
  }

  let plannerEffort: string | undefined;
  let executorEffort: string | undefined;

  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i]!;
    if (!executorEffort) {
      if (
        (expectedExecutorTag && entry.tag === expectedExecutorTag) ||
        (entry.tag && KNOWN_EXECUTOR_TAGS.has(entry.tag))
      ) {
        executorEffort = entry.effort;
        continue;
      }
    }
    if (!plannerEffort) {
      if (entry.tag && (KNOWN_PLANNER_TAGS.has(entry.tag) || entry.tag === 'neon')) {
        plannerEffort = entry.effort;
      }
    }
    if (plannerEffort && executorEffort) {
      break;
    }
  }

  return {
    ...(plannerEffort ? { plannerEffort } : {}),
    ...(executorEffort ? { executorEffort } : {}),
  };
}

/**
 * Format planner and executor efforts: single value when equal (`"high"`), slash-delimited
 * pair when distinct (`"xhigh/medium"`).
 */
export function formatOrchestratorEffort(plannerEffort: string, executorEffort: string): string {
  const p = plannerEffort.trim().toLowerCase();
  const e = executorEffort.trim().toLowerCase();
  if (!p && !e) {
    return AGY_ORCHESTRATOR_DEFAULT_EFFORT;
  }
  if (!e || p === e) {
    return p || e;
  }
  if (!p) {
    return e;
  }
  return `${p}/${e}`;
}

function parsePlannerModelsFromChunk(chunk: string, out: string[]): void {
  for (const line of chunk.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed[0] !== '{' || !trimmed.includes('PLANNER_RESPONSE')) {
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (!isRecord(parsed)) {
        continue;
      }
      const rawType = asNonEmptyString(parsed.type)?.toUpperCase();
      if (rawType !== 'PLANNER_RESPONSE' || parsed.isSidechain === true) {
        continue;
      }
      const model = asNonEmptyString(parsed.model);
      if (model) {
        out.push(model);
      }
    } catch {
      // ignore truncated or malformed JSONL line
    }
  }
}

async function readTranscriptPlannerModelsAsync(transcriptPath: string): Promise<string[]> {
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(transcriptPath, 'r');
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size <= 0) {
      return [];
    }
    const models: string[] = [];
    const tailOffset = Math.max(0, stat.size - TRANSCRIPT_TAIL_BYTES);
    if (tailOffset > 0) {
      const headLen = Math.min(TRANSCRIPT_HEAD_PEEK_BYTES, stat.size);
      const headBuf = Buffer.allocUnsafe(headLen);
      const { bytesRead } = await handle.read(headBuf, 0, headLen, 0);
      parsePlannerModelsFromChunk(headBuf.subarray(0, bytesRead).toString('utf8'), models);
    }
    const tailLen = stat.size - tailOffset;
    const tailBuf = Buffer.allocUnsafe(tailLen);
    const { bytesRead } = await handle.read(tailBuf, 0, tailLen, tailOffset);
    let tailText = tailBuf.subarray(0, bytesRead).toString('utf8');
    if (tailOffset > 0) {
      const firstNewline = tailText.indexOf('\n');
      tailText = firstNewline >= 0 ? tailText.slice(firstNewline + 1) : '';
    }
    parsePlannerModelsFromChunk(tailText, models);
    return models;
  } catch {
    return [];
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

function extractConversationIdFromStatus(status: NormalizedStatusContext): string | undefined {
  const raw = status.rawPayload;
  if (isRecord(raw)) {
    const cid = asNonEmptyString(raw.conversation_id) ?? asNonEmptyString(raw.session_id);
    if (cid) {
      return cid;
    }
  }
  return asNonEmptyString(status.session.id);
}

/**
 * Apply resolved AGY Orchestrator planner/executor efforts to a `NormalizedStatusContext`.
 * Strictly limited to AGY Orchestrator sessions without a native effort value.
 */
export function applyAgyOrchestratorEffort(
  status: NormalizedStatusContext,
  settingsRoles: ResolvedSettingsRoleEfforts,
  observedModels: readonly string[] = [],
): NormalizedStatusContext {
  if (
    status.harness.id !== 'agy' ||
    status.session.effort ||
    status.model?.reasoningEffort ||
    !isAgyOrchestratorModel(status.model?.id, status.model?.displayName)
  ) {
    return status;
  }

  const transcriptRoles =
    settingsRoles.plannerEffort && settingsRoles.executorEffort
      ? {}
      : inferOrchestratorEffortsFromModels(observedModels, {
          plannerTag: settingsRoles.effectivePlannerTag,
          executorTag: settingsRoles.effectiveExecutorTag,
        });

  const plannerEffort =
    settingsRoles.plannerEffort ?? transcriptRoles.plannerEffort ?? AGY_ORCHESTRATOR_DEFAULT_EFFORT;
  const executorEffort =
    settingsRoles.executorEffort ??
    transcriptRoles.executorEffort ??
    AGY_ORCHESTRATOR_DEFAULT_EFFORT;
  const combined = formatOrchestratorEffort(plannerEffort, executorEffort);

  return {
    ...status,
    session: {
      ...status.session,
      effort: combined,
    },
    ...(status.model
      ? {
          model: {
            ...status.model,
            reasoningEffort: combined,
          },
        }
      : {}),
  };
}

/**
 * Enrich AGY Orchestrator sessions with Planner/Executor thinking effort using the 3-tier
 * per-role merge:
 *   1. `~/.gemini/antigravity-cli/settings.json` (`orchestrator.planner` / `executor`)
 *   2. Active conversation `transcript.jsonl` (`PLANNER_RESPONSE` `model` suffixes)
 *   3. Official AGY Orchestrator default (`high`)
 *
 * Yields immediately when native `model.effort` / `session.effort` is already present or
 * when the active model is not Orchestrator. Never throws.
 */
export async function enrichAgyOrchestratorEffort(
  status: NormalizedStatusContext,
  options?: AgyOrchestratorOptions,
): Promise<NormalizedStatusContext> {
  if (
    status.harness.id !== 'agy' ||
    status.session.effort ||
    status.model?.reasoningEffort ||
    !isAgyOrchestratorModel(status.model?.id, status.model?.displayName)
  ) {
    return status;
  }

  const settings =
    options?.preloadedSettings !== undefined
      ? options.preloadedSettings
      : await readAgyOrchestratorSettingsAsync(options);

  const settingsRoles = resolveSettingsRoleEfforts(
    settings,
    status.model?.id,
    status.model?.displayName,
  );

  if (settingsRoles.plannerEffort && settingsRoles.executorEffort) {
    return applyAgyOrchestratorEffort(status, settingsRoles, []);
  }

  let observedModels = options?.observedModels;
  if (observedModels === undefined) {
    const effectiveHomeDir = options?.homeDir ?? options?.env?.HOME?.trim() ?? undefined;
    const resolvedPath = resolveTranscriptPath(status.session.transcriptPath, {
      conversationId: extractConversationIdFromStatus(status),
      sessionId: status.session.id,
      homeDir: effectiveHomeDir,
      agyConfigDir: options?.agyConfigDir,
    });
    observedModels = resolvedPath ? await readTranscriptPlannerModelsAsync(resolvedPath) : [];
  }

  return applyAgyOrchestratorEffort(status, settingsRoles, observedModels);
}
