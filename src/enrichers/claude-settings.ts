import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getContextWindowMeta, setContextWindowMeta } from '../adapters/shared.js';
import { expandHome } from '../config/defaults.js';
import type { NormalizedStatusContext } from '../core/types.js';
import { getDefaultCacheDir, hashCacheKey, readCache, writeCache } from './cache.js';

export const CLAUDE_DEFAULT_USABLE_RATIO = 0.8;
export const CLAUDE_AUTO_COMPACT_WINDOW_MIN = 100_000;
const MAX_SETTINGS_FILE_BYTES = 2 * 1024 * 1024;
// `~/.claude.json` also stores per-project history and routinely grows past several MiB.
const MAX_CLAUDE_GLOBAL_CONFIG_BYTES = 64 * 1024 * 1024;
const CLAUDE_GLOBAL_CONFIG_CACHE_NAMESPACE = 'claude-global-config';
const CLAUDE_GLOBAL_CONFIG_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const TOKEN_COUNT_RE = /^(\d+(?:[,_]\d+)*(?:\.\d+)?|\.\d+)\s*([kKmM])?$/;

export interface ClaudeSettingsOptions {
  /** Optional environment variable map override (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv;
  /** Optional home directory override for deterministic isolation in tests. */
  homeDir?: string;
  /** Optional explicit Claude config directory override (takes precedence over `CLAUDE_CONFIG_DIR`). */
  claudeConfigDir?: string;
  /** Optional project root directory (checked alongside `cwd` when they differ). */
  projectDir?: string;
  /** Optional active model identifier used to match `modelSettings.<model>.autoCompactWindow` and `autoCompactWindow.byModel` entries. */
  modelId?: string;
  /** Skip reading `.claude.json` for `accountEmail` (e.g. when caller already resolved it). */
  skipAccountEmail?: boolean;
  /**
   * Pre-resolved legacy `autoCompactEnabled` from `.claude.json` (`null` means the caller already
   * inspected `.claude.json` and found no valid boolean, avoiding a duplicate disk read).
   */
  legacyAutoCompactEnabled?: boolean | null;
  /** Optional isolated cache directory (fields extracted from large `.claude.json` files). */
  cacheDir?: string;
}

export interface ClaudeLayeredSettings {
  sandboxEnabled?: boolean;
  voiceEnabled?: boolean;
  autoCompactEnabled?: boolean;
  autoCompactWindow?: number;
  autoCompactWindowByModel?: Record<string, number>;
  remoteControlEnabled?: boolean;
  env?: Record<string, string>;
}

const CLAUDE_CONTEXT_ENV_KEYS = [
  'DISABLE_AUTO_COMPACT',
  'DISABLE_COMPACT',
  'CLAUDE_CODE_AUTO_COMPACT_WINDOW',
  'CLAUDE_AUTOCOMPACT_PCT_OVERRIDE',
] as const;

const UNSAFE_MODEL_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const autoResetByModelMap = new WeakMap<ClaudeLayeredSettings, Set<string>>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function asTrimmedString(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function isTruthyEnvFlag(raw: string | undefined): boolean {
  if (!raw) {
    return false;
  }
  const normalized = raw.trim().toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'yes' || normalized === 'on';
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
 * Resolve the active Claude Code configuration directory, honoring `CLAUDE_CONFIG_DIR`
 * (with leading `~` expansion) or defaulting to `<home>/.claude`.
 *
 * When `homeDir` is explicitly supplied without `env`, ambient `process.env.CLAUDE_CONFIG_DIR`
 * is ignored so isolated callers never leak host paths.
 */
export function getClaudeConfigDir(env?: NodeJS.ProcessEnv, homeDir?: string): string {
  const effectiveEnv = env ?? process.env;
  const resolvedHome = resolveHomeDir(env, homeDir);
  const rawConfigDir =
    env !== undefined || homeDir === undefined ? effectiveEnv.CLAUDE_CONFIG_DIR?.trim() : undefined;
  if (rawConfigDir) {
    return path.resolve(expandHome(rawConfigDir, resolvedHome));
  }
  return path.join(resolvedHome, '.claude');
}

function resolveEffectiveClaudeConfigDir(options?: ClaudeSettingsOptions): string {
  const resolvedHome = resolveHomeDir(options?.env, options?.homeDir);
  if (options?.claudeConfigDir && options.claudeConfigDir.trim().length > 0) {
    return path.resolve(expandHome(options.claudeConfigDir.trim(), resolvedHome));
  }
  return getClaudeConfigDir(options?.env, options?.homeDir);
}

/**
 * Compute a deterministic 24-hex-character profile hash keyed by the resolved Claude config dir.
 */
export function getClaudeProfileHash(options?: ClaudeSettingsOptions): string {
  return hashCacheKey(resolveEffectiveClaudeConfigDir(options));
}

function parseTokenCount(raw: unknown): number | undefined {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) {
      return undefined;
    }
    return Math.round(raw);
  }
  if (typeof raw !== 'string') {
    return undefined;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return undefined;
  }
  const match = TOKEN_COUNT_RE.exec(trimmed);
  if (!match?.[1]) {
    return undefined;
  }
  const numeric = Number(match[1].replace(/[,_]/g, ''));
  if (!Number.isFinite(numeric) || numeric <= 0) {
    return undefined;
  }
  const suffix = match[2]?.toLowerCase();
  const multiplier = suffix === 'm' ? 1_000_000 : suffix === 'k' ? 1_000 : 1;
  const scaled = Math.round(numeric * multiplier);
  if (!Number.isFinite(scaled) || scaled <= 0 || scaled > Number.MAX_SAFE_INTEGER) {
    return undefined;
  }
  return scaled;
}

function readJsonRecordSafe(
  filePath: string,
  maxBytes: number = MAX_SETTINGS_FILE_BYTES,
): Record<string, unknown> | null {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size > maxBytes) {
      return null;
    }
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

interface ExtractedLayerSettings extends ClaudeLayeredSettings {
  autoCompactWindowIsAuto?: boolean;
  hasTopLevelAutoCompactWindow?: boolean;
  autoCompactWindowByModelAuto?: Set<string>;
}

function isAutoCompactWindowReset(raw: unknown): boolean {
  return typeof raw === 'string' && raw.trim().toLowerCase() === 'auto';
}

function canonicalizeClaudeModelKey(raw: string): string {
  let key = raw.trim().toLowerCase();
  if (!key) {
    return '';
  }
  // Strip repeated trailing bracket/paren annotations (e.g. `[1m]`, `[2m]`, `(1M context)`).
  key = key.replace(/(?:\s*(?:\[[^\]]*\]|\([^)]*\)))+\s*$/g, '').trim();
  // Strip ARN / path prefix (e.g. `arn:aws:bedrock:...:inference-profile/us.anthropic.claude-...`).
  const slashIdx = key.lastIndexOf('/');
  if (slashIdx !== -1) {
    key = key.slice(slashIdx + 1);
  }
  // Strip Bedrock / Mantle provider prefix (`us.anthropic.`, `global.anthropic.`, `anthropic.`).
  key = key.replace(/^(?:[a-z0-9-]+\.)?anthropic\./, '');
  // Strip Bedrock version suffix (`-v1:0`, `-v2`, `:0`).
  key = key.replace(/(?:-v\d+)?(?::\d+)$/, '').replace(/-v\d+$/, '');
  // Strip Vertex (`@20260101`) or first-party (`-20260101`) 8-digit release date suffix.
  key = key.replace(/(?:@|-)\d{8}$/, '');
  return key.trim();
}

function isClaudeAutoCompactScaledVersion(version: string | undefined): boolean {
  if (!version) {
    return false;
  }
  const match = /^v?(\d+)\.(\d+)/i.exec(version.trim());
  if (!match?.[1] || !match[2]) {
    return false;
  }
  const major = Number.parseInt(match[1], 10);
  const minor = Number.parseInt(match[2], 10);
  return major > 2 || (major === 2 && minor >= 1);
}

function extractSettingsFromRecord(raw: Record<string, unknown>): ExtractedLayerSettings {
  const result: ExtractedLayerSettings = {};

  const sandboxEnabled = isRecord(raw.sandbox)
    ? asBoolean(raw.sandbox.enabled)
    : asBoolean(raw.sandbox);
  if (sandboxEnabled !== undefined) {
    result.sandboxEnabled = sandboxEnabled;
  }

  const voiceEnabled =
    asBoolean(raw.voiceEnabled) ?? (isRecord(raw.voice) ? asBoolean(raw.voice.enabled) : undefined);
  if (voiceEnabled !== undefined) {
    result.voiceEnabled = voiceEnabled;
  }

  const autoCompactEnabled = asBoolean(raw.autoCompactEnabled);
  if (autoCompactEnabled !== undefined) {
    result.autoCompactEnabled = autoCompactEnabled;
  }

  const byModel: Record<string, number> = {};
  const byModelAuto = new Set<string>();
  // Priority combines source tier (`modelSettings` = 20, `autoCompactWindow.byModel` = 10)
  // with key specificity (exact canonical = 2, variant spelling = 1), so official
  // `modelSettings` always beats `byModel` while exact keys beat variants within either source.
  const byModelPriority = new Map<string, number>();

  const registerPerModelWindow = (rawKey: string, val: unknown, sourceTier: 1 | 2): void => {
    const trimmedKey = rawKey.trim();
    if (!trimmedKey || UNSAFE_MODEL_KEYS.has(trimmedKey)) {
      return;
    }
    const canonical = canonicalizeClaudeModelKey(trimmedKey);
    if (!canonical || UNSAFE_MODEL_KEYS.has(canonical)) {
      return;
    }
    const isReset = isAutoCompactWindowReset(val);
    const parsedVal = isReset ? undefined : parseTokenCount(val);
    if (!isReset && parsedVal === undefined) {
      return;
    }
    const specificity = trimmedKey.toLowerCase() === canonical ? 2 : 1;
    const priority = sourceTier * 10 + specificity;
    const prevPriority = byModelPriority.get(canonical) ?? 0;
    if (priority <= prevPriority) {
      return;
    }
    byModelPriority.set(canonical, priority);
    if (isReset) {
      delete byModel[canonical];
      byModelAuto.add(canonical);
    } else if (parsedVal !== undefined) {
      byModelAuto.delete(canonical);
      byModel[canonical] = parsedVal;
    }
  };

  // Official Claude Code 2.1+ per-model schema: `modelSettings.<model>.autoCompactWindow`
  if (isRecord(raw.modelSettings)) {
    for (const [key, entry] of Object.entries(raw.modelSettings)) {
      if (!isRecord(entry) || entry.autoCompactWindow === undefined) {
        continue;
      }
      registerPerModelWindow(key, entry.autoCompactWindow, 2);
    }
  }

  if (isAutoCompactWindowReset(raw.autoCompactWindow)) {
    result.autoCompactWindowIsAuto = true;
    result.hasTopLevelAutoCompactWindow = true;
  } else if (isRecord(raw.autoCompactWindow)) {
    const rawDefault = raw.autoCompactWindow.default;
    if (isAutoCompactWindowReset(rawDefault)) {
      result.autoCompactWindowIsAuto = true;
      result.hasTopLevelAutoCompactWindow = true;
    } else {
      const parsedDefault = parseTokenCount(rawDefault);
      if (parsedDefault !== undefined) {
        result.autoCompactWindow = parsedDefault;
        result.hasTopLevelAutoCompactWindow = true;
      }
    }
    const rawByModel = raw.autoCompactWindow.byModel;
    if (isRecord(rawByModel)) {
      for (const [key, val] of Object.entries(rawByModel)) {
        // Official `modelSettings` takes precedence if both appear in the same file.
        registerPerModelWindow(key, val, 1);
      }
    }
  } else {
    const autoCompactWindow = parseTokenCount(raw.autoCompactWindow);
    if (autoCompactWindow !== undefined) {
      result.autoCompactWindow = autoCompactWindow;
      result.hasTopLevelAutoCompactWindow = true;
    }
  }

  if (Object.keys(byModel).length > 0) {
    result.autoCompactWindowByModel = byModel;
  }
  if (byModelAuto.size > 0) {
    result.autoCompactWindowByModelAuto = byModelAuto;
  }

  const remoteControlEnabled =
    asBoolean(raw.remoteControlEnabled) ??
    asBoolean(raw.remoteControlAtStartup) ??
    (isRecord(raw.remoteControl)
      ? asBoolean(raw.remoteControl.enabled)
      : asBoolean(raw.remoteControl));
  if (remoteControlEnabled !== undefined) {
    result.remoteControlEnabled = remoteControlEnabled;
  }

  if (isRecord(raw.env)) {
    const envBlock: Record<string, string> = {};
    for (const key of CLAUDE_CONTEXT_ENV_KEYS) {
      const val = raw.env[key];
      if (typeof val === 'string') {
        envBlock[key] = val;
      } else if (typeof val === 'number' && Number.isFinite(val)) {
        envBlock[key] = String(val);
      } else if (typeof val === 'boolean') {
        envBlock[key] = val ? '1' : '0';
      }
    }
    if (Object.keys(envBlock).length > 0) {
      result.env = envBlock;
    }
  }

  return result;
}

function buildClaudeJsonCandidates(options?: ClaudeSettingsOptions): string[] {
  const resolvedHome = resolveHomeDir(options?.env, options?.homeDir);
  const claudeDir = resolveEffectiveClaudeConfigDir(options);
  const defaultClaudeDir = path.join(resolvedHome, '.claude');
  const isDefaultClaudeDir = claudeDir === defaultClaudeDir;

  const candidates: string[] = [];
  const addCandidate = (candidatePath: string): void => {
    const resolved = path.resolve(candidatePath);
    if (!candidates.includes(resolved)) {
      candidates.push(resolved);
    }
  };

  if (isDefaultClaudeDir) {
    addCandidate(path.join(path.dirname(claudeDir), '.claude.json'));
    addCandidate(path.join(claudeDir, '.claude.json'));
  } else {
    addCandidate(path.join(claudeDir, '.claude.json'));
    addCandidate(path.join(path.dirname(claudeDir), '.claude.json'));
    const hasExplicitHome = Boolean(options?.homeDir?.trim() || options?.env?.HOME?.trim());
    if (hasExplicitHome) {
      addCandidate(path.join(resolvedHome, '.claude.json'));
    }
  }

  return candidates;
}

/**
 * Read Claude Code layered settings JSON files in official precedence order:
 * `project/.claude/settings.local.json` > `project/.claude/settings.json` >
 * `<claudeDir>/settings.local.json` > `<claudeDir>/settings.json`.
 *
 * Missing or malformed JSON files are silently ignored; this function never throws.
 */
export function readClaudeLayeredSettings(
  cwd?: string,
  options?: ClaudeSettingsOptions,
): ClaudeLayeredSettings {
  try {
    const claudeDir = resolveEffectiveClaudeConfigDir(options);
    const layerPaths: string[] = [];
    const seen = new Set<string>();

    const pushLayer = (filePath: string): void => {
      const resolved = path.resolve(filePath);
      if (!seen.has(resolved)) {
        seen.add(resolved);
        layerPaths.push(resolved);
      }
    };

    const projectRoots: string[] = [];
    if (cwd && cwd.trim().length > 0) {
      projectRoots.push(path.resolve(cwd.trim()));
    }
    if (options?.projectDir && options.projectDir.trim().length > 0) {
      const resolvedProjectDir = path.resolve(options.projectDir.trim());
      if (!projectRoots.includes(resolvedProjectDir)) {
        projectRoots.push(resolvedProjectDir);
      }
    }

    for (const root of projectRoots) {
      pushLayer(path.join(root, '.claude', 'settings.local.json'));
      pushLayer(path.join(root, '.claude', 'settings.json'));
    }

    pushLayer(path.join(claudeDir, 'settings.local.json'));
    pushLayer(path.join(claudeDir, 'settings.json'));

    const merged: ClaudeLayeredSettings = {};
    let stopLowerAutoCompact = false;
    const mergedByModel: Record<string, number> = {};
    const lockedByModelKeys = new Set<string>();
    const autoResetModelKeys = new Set<string>();
    const mergedEnv: Record<string, string> = {};

    for (const layerPath of layerPaths) {
      const raw = readJsonRecordSafe(layerPath);
      if (!raw) {
        continue;
      }
      const extracted = extractSettingsFromRecord(raw);
      if (merged.sandboxEnabled === undefined && extracted.sandboxEnabled !== undefined) {
        merged.sandboxEnabled = extracted.sandboxEnabled;
      }
      if (merged.voiceEnabled === undefined && extracted.voiceEnabled !== undefined) {
        merged.voiceEnabled = extracted.voiceEnabled;
      }
      if (merged.autoCompactEnabled === undefined && extracted.autoCompactEnabled !== undefined) {
        merged.autoCompactEnabled = extracted.autoCompactEnabled;
      }
      if (!stopLowerAutoCompact) {
        if (extracted.autoCompactWindowByModelAuto) {
          for (const key of extracted.autoCompactWindowByModelAuto) {
            const canonical = canonicalizeClaudeModelKey(key);
            if (canonical && !lockedByModelKeys.has(canonical)) {
              lockedByModelKeys.add(canonical);
              autoResetModelKeys.add(canonical);
            }
          }
        }
        if (extracted.autoCompactWindowByModel) {
          for (const [key, val] of Object.entries(extracted.autoCompactWindowByModel)) {
            const canonical = canonicalizeClaudeModelKey(key);
            if (canonical && !lockedByModelKeys.has(canonical)) {
              mergedByModel[canonical] = val;
              lockedByModelKeys.add(canonical);
            }
          }
        }
        if (extracted.hasTopLevelAutoCompactWindow) {
          if (!extracted.autoCompactWindowIsAuto && extracted.autoCompactWindow !== undefined) {
            merged.autoCompactWindow = extracted.autoCompactWindow;
          }
          // Matching Claude Code 2.1+ layered settings precedence: a top-level `autoCompactWindow`
          // in a higher-priority layer supersedes lower-priority layers' defaults AND per-model
          // overrides, while preserving this layer's own `modelSettings`/`byModel` entries.
          stopLowerAutoCompact = true;
        }
      }
      if (
        merged.remoteControlEnabled === undefined &&
        extracted.remoteControlEnabled !== undefined
      ) {
        merged.remoteControlEnabled = extracted.remoteControlEnabled;
      }
      if (extracted.env) {
        for (const [key, val] of Object.entries(extracted.env)) {
          if (mergedEnv[key] === undefined) {
            mergedEnv[key] = val;
          }
        }
      }
    }

    // Legacy global config fallback (`~/.claude.json` top-level `autoCompactEnabled`), matching
    // Claude Code's fallback to local global config when `autoCompactEnabled` is unset in `settings*.json`.
    if (merged.autoCompactEnabled === undefined) {
      if (options?.legacyAutoCompactEnabled !== undefined) {
        if (typeof options.legacyAutoCompactEnabled === 'boolean') {
          merged.autoCompactEnabled = options.legacyAutoCompactEnabled;
        }
      } else {
        const legacyAutoCompact = readClaudeLocalGlobalConfig(options).autoCompactEnabled;
        if (legacyAutoCompact !== undefined) {
          merged.autoCompactEnabled = legacyAutoCompact;
        }
      }
    }

    if (Object.keys(mergedByModel).length > 0) {
      merged.autoCompactWindowByModel = mergedByModel;
    }
    if (autoResetModelKeys.size > 0) {
      autoResetByModelMap.set(merged, autoResetModelKeys);
    }
    if (Object.keys(mergedEnv).length > 0) {
      merged.env = mergedEnv;
    }

    return merged;
  } catch {
    return {};
  }
}

function hasModelPrefixBoundary(candidate: string, prefix: string): boolean {
  if (!candidate.startsWith(prefix)) {
    return false;
  }
  if (candidate.length === prefix.length) {
    return true;
  }
  return /^[-_.\s@/:[]/.test(candidate.slice(prefix.length));
}

function resolveLayeredAutoCompactWindow(
  settings: ClaudeLayeredSettings,
  modelId?: string,
): number | undefined {
  if (modelId) {
    const exactLower = modelId.trim().toLowerCase();
    const targetCanonical = canonicalizeClaudeModelKey(modelId);
    const autoResetKeys = autoResetByModelMap.get(settings);

    // Evaluate both numeric entries and explicit `"auto"` resets using the same specificity rules
    // (exact > canonical > longest boundary-delimited prefix) so per-model `"auto"` resets do not
    // fall back to top-level `autoCompactWindow`.
    let bestRank = 0; // 3 = exact, 2 = canonical, 1 = prefix
    let bestPrefixLen = 0;
    let bestValue: number | 'auto' | undefined;

    const consider = (key: string, val: number | 'auto'): void => {
      const keyLower = key.trim().toLowerCase();
      if (!keyLower) {
        return;
      }
      if (keyLower === exactLower) {
        if (bestRank < 3) {
          bestRank = 3;
          bestValue = val;
        }
        return;
      }
      const keyCanonical = canonicalizeClaudeModelKey(key);
      if (
        targetCanonical &&
        (keyLower === targetCanonical || (keyCanonical && targetCanonical === keyCanonical))
      ) {
        if (bestRank < 2) {
          bestRank = 2;
          bestValue = val;
        }
        return;
      }
      if (
        targetCanonical &&
        keyCanonical &&
        hasModelPrefixBoundary(targetCanonical, keyCanonical) &&
        bestRank <= 1 &&
        keyCanonical.length > bestPrefixLen
      ) {
        bestRank = 1;
        bestPrefixLen = keyCanonical.length;
        bestValue = val;
      }
    };

    if (settings.autoCompactWindowByModel) {
      for (const [key, val] of Object.entries(settings.autoCompactWindowByModel)) {
        consider(key, val);
      }
    }
    if (autoResetKeys) {
      for (const key of autoResetKeys) {
        consider(key, 'auto');
      }
    }

    if (bestValue === 'auto') {
      return undefined;
    }
    if (bestValue !== undefined) {
      return bestValue;
    }
  }
  return settings.autoCompactWindow;
}

interface ClaudeUsableContextMeta {
  ratio: number;
  effectivePct: number;
  effectiveWindow?: number;
  hasExplicitCompactWindow: boolean;
  autoCompactDisabled: boolean;
}

function resolveClaudeUsableContextMeta(
  maxTokens: number | undefined,
  cwd?: string,
  options?: ClaudeSettingsOptions & { settings?: ClaudeLayeredSettings },
): ClaudeUsableContextMeta {
  const effectiveEnv = options?.env ?? process.env;
  const settings = options?.settings ?? readClaudeLayeredSettings(cwd, options);
  const settingsEnv = settings.env;

  const disableAutoCompact =
    effectiveEnv.DISABLE_AUTO_COMPACT !== undefined
      ? effectiveEnv.DISABLE_AUTO_COMPACT
      : settingsEnv?.DISABLE_AUTO_COMPACT;
  const disableCompact =
    effectiveEnv.DISABLE_COMPACT !== undefined
      ? effectiveEnv.DISABLE_COMPACT
      : settingsEnv?.DISABLE_COMPACT;

  if (
    isTruthyEnvFlag(disableAutoCompact) ||
    isTruthyEnvFlag(disableCompact) ||
    settings.autoCompactEnabled === false
  ) {
    return {
      ratio: 1,
      effectivePct: 100,
      hasExplicitCompactWindow: false,
      autoCompactDisabled: true,
    };
  }

  let effectivePct = CLAUDE_DEFAULT_USABLE_RATIO * 100;
  const rawPctOverride = (
    effectiveEnv.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE !== undefined
      ? effectiveEnv.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE
      : settingsEnv?.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE
  )?.trim();
  if (rawPctOverride) {
    const cleaned = rawPctOverride.replace(/%$/, '').trim();
    if (/^\d+(?:\.\d+)?$/.test(cleaned)) {
      const parsedPct = Number(cleaned);
      if (Number.isFinite(parsedPct) && parsedPct >= 1 && parsedPct <= 100) {
        effectivePct = Math.min(CLAUDE_DEFAULT_USABLE_RATIO * 100, parsedPct);
      }
    }
  }

  const rawEnvCompactWindow =
    effectiveEnv.CLAUDE_CODE_AUTO_COMPACT_WINDOW !== undefined
      ? effectiveEnv.CLAUDE_CODE_AUTO_COMPACT_WINDOW
      : settingsEnv?.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
  const rawCompactWindow =
    parseTokenCount(rawEnvCompactWindow) ??
    resolveLayeredAutoCompactWindow(settings, options?.modelId);

  if (
    rawCompactWindow !== undefined &&
    maxTokens !== undefined &&
    Number.isFinite(maxTokens) &&
    maxTokens > 0
  ) {
    const effectiveWindow = Math.min(
      Math.max(rawCompactWindow, CLAUDE_AUTO_COMPACT_WINDOW_MIN),
      maxTokens,
    );
    const ratio = (effectiveWindow / maxTokens) * (effectivePct / 100);
    return {
      ratio: clamp(ratio, 0.001, 1),
      effectivePct,
      effectiveWindow,
      hasExplicitCompactWindow: true,
      autoCompactDisabled: false,
    };
  }

  return {
    ratio: clamp(effectivePct / 100, 0.01, 1),
    effectivePct,
    hasExplicitCompactWindow: false,
    autoCompactDisabled: false,
  };
}

/**
 * Resolve Claude Code's usable context ratio in `(0, 1]` relative to `maxTokens`.
 *
 * Rules:
 * - `DISABLE_AUTO_COMPACT` / `DISABLE_COMPACT` (`1|true|yes|on`, process env or `settings.env`)
 *   or `autoCompactEnabled === false` disables auto-compaction -> `1` (100% of window usable).
 * - `CLAUDE_CODE_AUTO_COMPACT_WINDOW` (number or `k`/`M`, floored at `100_000` and capped at
 *   `maxTokens`) takes precedence over layered `modelSettings.<model>.autoCompactWindow` and
 *   `autoCompactWindow` (number/string/`"auto"` or `{ default, byModel }`).
 * - `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` (`1..100`) can lower the default 80% threshold, never raise it.
 */
export function resolveClaudeUsableContextRatio(
  maxTokens: number | undefined,
  cwd?: string,
  options?: ClaudeSettingsOptions & { settings?: ClaudeLayeredSettings },
): number {
  return resolveClaudeUsableContextMeta(maxTokens, cwd, options).ratio;
}

export interface ClaudeLocalGlobalConfig {
  accountEmail?: string;
  autoCompactEnabled?: boolean;
}

/**
 * Read Claude Code's locally cached `.claude.json` global config (`oauthAccount.emailAddress`
 * and legacy top-level `autoCompactEnabled`) in a single disk pass without network calls.
 * Never throws.
 */
function extractClaudeGlobalConfigFields(parsed: Record<string, unknown>): ClaudeLocalGlobalConfig {
  const email = isRecord(parsed.oauthAccount)
    ? asTrimmedString(parsed.oauthAccount.emailAddress)
    : undefined;
  const autoCompactEnabled = asBoolean(parsed.autoCompactEnabled);
  return {
    ...(email ? { accountEmail: email } : {}),
    ...(autoCompactEnabled !== undefined ? { autoCompactEnabled } : {}),
  };
}

/**
 * Cache location for fields extracted from large `.claude.json` files, or `null` to skip
 * caching (explicit `homeDir` overrides without a `cacheDir` stay fully isolated on disk).
 */
function resolveGlobalConfigCacheOptions(
  options?: ClaudeSettingsOptions,
): { cacheDir?: string } | null {
  const explicit = options?.cacheDir?.trim();
  if (explicit) {
    return { cacheDir: explicit };
  }
  if (options?.homeDir?.trim()) {
    return null;
  }
  if (options?.env && options.env !== process.env) {
    return { cacheDir: getDefaultCacheDir(options.env) };
  }
  return {};
}

/**
 * Read `oauthAccount.emailAddress` and top-level `autoCompactEnabled` from one `.claude.json`.
 * Files above the 2 MiB settings cap (up to 64 MiB) are still read, and their extracted fields
 * are cached keyed by path, inode, size, and mtime so unchanged large files are parsed once.
 */
function readClaudeGlobalConfigFile(
  filePath: string,
  options?: ClaudeSettingsOptions,
): ClaudeLocalGlobalConfig | null {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.size > MAX_CLAUDE_GLOBAL_CONFIG_BYTES) {
    return null;
  }
  if (stat.size <= MAX_SETTINGS_FILE_BYTES) {
    const parsed = readJsonRecordSafe(filePath);
    return parsed ? extractClaudeGlobalConfigFields(parsed) : null;
  }

  const cacheOptions = resolveGlobalConfigCacheOptions(options);
  const cacheKey = `${filePath}\0${stat.ino}\0${stat.size}\0${stat.mtimeMs}`;
  if (cacheOptions) {
    const cached = readCache<ClaudeLocalGlobalConfig>(
      CLAUDE_GLOBAL_CONFIG_CACHE_NAMESPACE,
      cacheKey,
      CLAUDE_GLOBAL_CONFIG_CACHE_TTL_MS,
      cacheOptions,
    );
    if (cached && typeof cached === 'object') {
      return cached;
    }
  }
  const parsed = readJsonRecordSafe(filePath, MAX_CLAUDE_GLOBAL_CONFIG_BYTES);
  if (!parsed) {
    return null;
  }
  const fields = extractClaudeGlobalConfigFields(parsed);
  if (cacheOptions) {
    writeCache(
      CLAUDE_GLOBAL_CONFIG_CACHE_NAMESPACE,
      cacheKey,
      fields,
      CLAUDE_GLOBAL_CONFIG_CACHE_TTL_MS,
      cacheOptions,
    );
  }
  return fields;
}

export function readClaudeLocalGlobalConfig(
  options?: ClaudeSettingsOptions,
): ClaudeLocalGlobalConfig {
  try {
    const candidates = buildClaudeJsonCandidates(options);
    let accountEmail: string | undefined;
    let autoCompactEnabled: boolean | undefined;
    for (const candidatePath of candidates) {
      const fields = readClaudeGlobalConfigFile(candidatePath, options);
      if (!fields) {
        continue;
      }
      if (accountEmail === undefined && fields.accountEmail) {
        accountEmail = fields.accountEmail;
      }
      if (autoCompactEnabled === undefined && fields.autoCompactEnabled !== undefined) {
        autoCompactEnabled = fields.autoCompactEnabled;
      }
      if (accountEmail !== undefined && autoCompactEnabled !== undefined) {
        break;
      }
    }
    return {
      ...(accountEmail !== undefined ? { accountEmail } : {}),
      ...(autoCompactEnabled !== undefined ? { autoCompactEnabled } : {}),
    };
  } catch {
    return {};
  }
}

/**
 * Read Claude Code's locally cached account email (`oauthAccount.emailAddress`) from
 * `.claude.json` without making any network calls. Never throws.
 */
export function readClaudeLocalAccountEmail(options?: ClaudeSettingsOptions): string | undefined {
  return readClaudeLocalGlobalConfig(options).accountEmail;
}

/**
 * Enrich a Claude `NormalizedStatusContext` with local layered settings (`sandbox`,
 * `voiceEnabled`, `remoteControlEnabled`, `accountEmail`, and `contextWindow.usablePercent`).
 */
export function enrichClaudeSettings(
  status: NormalizedStatusContext,
  options?: ClaudeSettingsOptions,
): NormalizedStatusContext {
  if (status.harness.id !== 'claude') {
    return status;
  }

  try {
    const cwd = status.workspace.cwd || status.workspace.projectDir || '';
    const mergedOptions: ClaudeSettingsOptions = {
      ...options,
      ...(options?.projectDir === undefined && status.workspace.projectDir
        ? { projectDir: status.workspace.projectDir }
        : {}),
      ...(options?.modelId === undefined && status.model?.id ? { modelId: status.model.id } : {}),
    };

    let nextHarness = status.harness;
    let harnessChanged = false;
    let effectiveLayeredOptions = mergedOptions;
    if (!options?.skipAccountEmail && !status.harness.accountEmail) {
      const localGlobal = readClaudeLocalGlobalConfig(mergedOptions);
      if (localGlobal.accountEmail) {
        nextHarness = { ...status.harness, accountEmail: localGlobal.accountEmail };
        harnessChanged = true;
      }
      if (mergedOptions.legacyAutoCompactEnabled === undefined) {
        effectiveLayeredOptions = {
          ...mergedOptions,
          legacyAutoCompactEnabled: localGlobal.autoCompactEnabled ?? null,
        };
      }
    }

    const settings = readClaudeLayeredSettings(cwd, effectiveLayeredOptions);

    let nextSession = status.session;
    let sessionChanged = false;
    if (status.session.voiceEnabled === undefined && settings.voiceEnabled !== undefined) {
      nextSession = { ...nextSession, voiceEnabled: settings.voiceEnabled };
      sessionChanged = true;
    }
    if (
      status.session.remoteControlEnabled === undefined &&
      settings.remoteControlEnabled !== undefined
    ) {
      nextSession = { ...nextSession, remoteControlEnabled: settings.remoteControlEnabled };
      sessionChanged = true;
    }

    let nextSandbox = status.sandbox;
    let sandboxChanged = false;
    if (status.sandbox === undefined && settings.sandboxEnabled !== undefined) {
      nextSandbox = { enabled: settings.sandboxEnabled };
      sandboxChanged = true;
    }

    let nextContextWindow = status.contextWindow;
    let contextChanged = false;
    if (status.contextWindow) {
      const cw = status.contextWindow;
      const cwMeta = getContextWindowMeta(cw);
      const tokenUsedPercent =
        cw.usedTokens !== undefined &&
        cw.maxTokens !== undefined &&
        Number.isFinite(cw.usedTokens) &&
        cw.usedTokens >= 0 &&
        Number.isFinite(cw.maxTokens) &&
        cw.maxTokens > 0
          ? (cw.usedTokens / cw.maxTokens) * 100
          : undefined;
      const payloadUsedPercent =
        cw.usedPercent !== undefined && Number.isFinite(cw.usedPercent) && cw.usedPercent >= 0
          ? cw.usedPercent
          : cw.remainingPercent !== undefined &&
              Number.isFinite(cw.remainingPercent) &&
              cw.remainingPercent >= 0 &&
              cw.remainingPercent <= 100
            ? clamp(100 - cw.remainingPercent, 0, 100)
            : undefined;

      const usableMeta = resolveClaudeUsableContextMeta(cw.maxTokens, cwd, {
        ...mergedOptions,
        settings,
      });

      // Claude Code 2.1+ computes `used_percentage` against the auto-compact window (when smaller
      // than `context_window_size`).
      // - If `current_usage` was omitted on Claude 2.1+ (`usedTokensSynthetic === true`),
      //   `payloadUsedPercent` is already scaled against `effectiveWindow`, so divide only by
      //   `effectivePct` (avoiding double-division) and rescale synthetic `usedTokens` against
      //   `effectiveWindow` rather than full `maxTokens`.
      // - When raw `usedTokens` is available and we resolved an explicit `autoCompactWindow` (or
      //   disabled auto-compact), derive `usedPercent` from `usedTokens / maxTokens` so we never
      //   double-divide an already auto-compact-scaled `used_percentage` by `effectiveWindow / maxTokens`.
      // - When no local `autoCompactWindow` is configured, preserve a diverged `payloadUsedPercent`
      //   (e.g. server/model-default auto-compact window) while preferring exact `tokenUsedPercent`
      //   when they agree within integer rounding (`<= 1%`).
      const isSyntheticCompactScaled =
        cwMeta?.usedTokensSynthetic === true &&
        usableMeta.hasExplicitCompactWindow &&
        usableMeta.effectiveWindow !== undefined &&
        cw.maxTokens !== undefined &&
        usableMeta.effectiveWindow < cw.maxTokens &&
        payloadUsedPercent !== undefined &&
        isClaudeAutoCompactScaledVersion(status.harness.version);

      let nextUsablePercent: number | undefined;
      let nextUsedTokens: number | undefined = cw.usedTokens;

      if (isSyntheticCompactScaled) {
        nextUsablePercent = clamp(
          Math.round((payloadUsedPercent / usableMeta.effectivePct) * 1000) / 10,
          0,
          100,
        );
        nextUsedTokens = Math.round((payloadUsedPercent / 100) * usableMeta.effectiveWindow!);
      } else {
        let effectiveUsedPercent: number | undefined;
        if (usableMeta.hasExplicitCompactWindow || usableMeta.autoCompactDisabled) {
          effectiveUsedPercent = tokenUsedPercent ?? payloadUsedPercent;
        } else if (
          tokenUsedPercent !== undefined &&
          payloadUsedPercent !== undefined &&
          Math.abs(payloadUsedPercent - tokenUsedPercent) <= 1
        ) {
          effectiveUsedPercent = tokenUsedPercent;
        } else {
          effectiveUsedPercent = payloadUsedPercent ?? tokenUsedPercent;
        }

        if (effectiveUsedPercent !== undefined) {
          nextUsablePercent = clamp(
            Math.round((effectiveUsedPercent / (usableMeta.ratio * 100)) * 1000) / 10,
            0,
            100,
          );
        }
      }

      if (
        (nextUsablePercent !== undefined && nextUsablePercent !== cw.usablePercent) ||
        nextUsedTokens !== cw.usedTokens
      ) {
        nextContextWindow = {
          ...cw,
          ...(nextUsedTokens !== undefined ? { usedTokens: nextUsedTokens } : {}),
          ...(nextUsablePercent !== undefined ? { usablePercent: nextUsablePercent } : {}),
        };
        if (cwMeta) {
          setContextWindowMeta(nextContextWindow, cwMeta);
        }
        contextChanged = true;
      }
    }

    if (!harnessChanged && !sessionChanged && !sandboxChanged && !contextChanged) {
      return status;
    }

    return {
      ...status,
      ...(harnessChanged ? { harness: nextHarness } : {}),
      ...(sessionChanged ? { session: nextSession } : {}),
      ...(sandboxChanged && nextSandbox ? { sandbox: nextSandbox } : {}),
      ...(contextChanged && nextContextWindow ? { contextWindow: nextContextWindow } : {}),
    };
  } catch {
    return status;
  }
}

const MAX_SESSION_REGISTRY_FILE_BYTES = 64 * 1024;
const MAX_SESSION_REGISTRY_FILES = 256;

/**
 * Scan `<claudeConfigDir>/sessions/*.json` to resolve a Claude Code session's registered/derived
 * name (`entry.name`) matching `entry.sessionId === sessionId`. Never throws.
 */
export function readClaudeSessionRegistryName(
  sessionId: string | undefined,
  options?: ClaudeSettingsOptions,
): string | undefined {
  const targetId = asTrimmedString(sessionId);
  if (!targetId) {
    return undefined;
  }

  try {
    const claudeDir = resolveEffectiveClaudeConfigDir(options);
    const sessionsDir = path.join(claudeDir, 'sessions');
    const entries = fs.readdirSync(sessionsDir, { withFileTypes: true });
    let bestName: string | undefined;
    let bestSortKey = Number.NEGATIVE_INFINITY;
    let scanned = 0;

    for (const dirent of entries) {
      if (scanned >= MAX_SESSION_REGISTRY_FILES) {
        break;
      }
      if (!dirent.name.endsWith('.json') || dirent.isDirectory() || dirent.isSymbolicLink()) {
        continue;
      }
      scanned += 1;
      const filePath = path.join(sessionsDir, dirent.name);
      try {
        const stat = fs.lstatSync(filePath);
        if (
          !stat.isFile() ||
          stat.isSymbolicLink() ||
          stat.size <= 0 ||
          stat.size > MAX_SESSION_REGISTRY_FILE_BYTES
        ) {
          continue;
        }
        const raw = fs.readFileSync(filePath, 'utf8');
        const parsed: unknown = JSON.parse(raw);
        if (!isRecord(parsed)) {
          continue;
        }
        if (asTrimmedString(parsed.sessionId) !== targetId) {
          continue;
        }
        const name = asTrimmedString(parsed.name);
        if (!name) {
          continue;
        }
        const startedAt =
          typeof parsed.startedAt === 'number' && Number.isFinite(parsed.startedAt)
            ? parsed.startedAt
            : Number.isFinite(stat.mtimeMs)
              ? stat.mtimeMs
              : 0;
        if (bestName === undefined || startedAt >= bestSortKey) {
          bestName = name;
          bestSortKey = startedAt;
        }
      } catch {
        // Ignore unreadable or malformed session registry file
      }
    }

    return bestName;
  } catch {
    return undefined;
  }
}

/**
 * Enrich a Claude `NormalizedStatusContext` with the session name from
 * `<claudeConfigDir>/sessions/*.json` as a fallback after native stdin `session_name` and
 * transcript title records. Never clobbers an existing `status.session.name` and never throws.
 */
export function enrichClaudeSessionRegistryName(
  status: NormalizedStatusContext,
  options?: ClaudeSettingsOptions,
): NormalizedStatusContext {
  if (status.harness.id !== 'claude' || status.session.name?.trim()) {
    return status;
  }

  const registryName = readClaudeSessionRegistryName(status.session.id, options);
  if (!registryName) {
    return status;
  }

  return {
    ...status,
    session: {
      ...status.session,
      name: registryName,
    },
  };
}
