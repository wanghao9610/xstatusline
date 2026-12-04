import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expandHome } from '../config/defaults.js';
import type { NormalizedStatusContext } from '../core/types.js';
import { hashCacheKey } from './cache.js';

export const CLAUDE_DEFAULT_USABLE_RATIO = 0.8;
export const CLAUDE_AUTO_COMPACT_WINDOW_MIN = 100_000;
export const CLAUDE_AUTO_COMPACT_WINDOW_MAX = 1_000_000;
const MAX_SETTINGS_FILE_BYTES = 2 * 1024 * 1024;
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
  /** Skip reading `.claude.json` for `accountEmail` (e.g. when caller already resolved it). */
  skipAccountEmail?: boolean;
}

export interface ClaudeLayeredSettings {
  sandboxEnabled?: boolean;
  voiceEnabled?: boolean;
  autoCompactEnabled?: boolean;
  autoCompactWindow?: number;
  remoteControlEnabled?: boolean;
}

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

function readJsonRecordSafe(filePath: string): Record<string, unknown> | null {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size > MAX_SETTINGS_FILE_BYTES) {
      return null;
    }
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function extractSettingsFromRecord(raw: Record<string, unknown>): ClaudeLayeredSettings {
  const result: ClaudeLayeredSettings = {};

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

  const autoCompactWindow = parseTokenCount(raw.autoCompactWindow);
  if (autoCompactWindow !== undefined) {
    result.autoCompactWindow = autoCompactWindow;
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
      if (merged.autoCompactWindow === undefined && extracted.autoCompactWindow !== undefined) {
        merged.autoCompactWindow = extracted.autoCompactWindow;
      }
      if (
        merged.remoteControlEnabled === undefined &&
        extracted.remoteControlEnabled !== undefined
      ) {
        merged.remoteControlEnabled = extracted.remoteControlEnabled;
      }
    }

    return merged;
  } catch {
    return {};
  }
}

/**
 * Resolve Claude Code's usable context ratio in `(0, 1]` relative to `maxTokens`.
 *
 * Rules:
 * - `DISABLE_AUTO_COMPACT` / `DISABLE_COMPACT` (`1|true|yes|on`) or `autoCompactEnabled === false`
 *   disables auto-compaction -> `1` (100% of window usable).
 * - `CLAUDE_CODE_AUTO_COMPACT_WINDOW` (number or `k`/`M`, clamped `100_000..1_000_000`, capped at
 *   `maxTokens`) takes precedence over layered `autoCompactWindow`.
 * - `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` (`1..100`) can lower the default 80% threshold, never raise it.
 */
export function resolveClaudeUsableContextRatio(
  maxTokens: number | undefined,
  cwd?: string,
  options?: ClaudeSettingsOptions & { settings?: ClaudeLayeredSettings },
): number {
  const effectiveEnv = options?.env ?? process.env;
  const settings = options?.settings ?? readClaudeLayeredSettings(cwd, options);

  if (
    isTruthyEnvFlag(effectiveEnv.DISABLE_AUTO_COMPACT) ||
    isTruthyEnvFlag(effectiveEnv.DISABLE_COMPACT) ||
    settings.autoCompactEnabled === false
  ) {
    return 1;
  }

  let effectivePct = CLAUDE_DEFAULT_USABLE_RATIO * 100;
  const rawPctOverride = effectiveEnv.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE?.trim();
  if (rawPctOverride) {
    const cleaned = rawPctOverride.replace(/%$/, '').trim();
    if (/^\d+(?:\.\d+)?$/.test(cleaned)) {
      const parsedPct = Number(cleaned);
      if (Number.isFinite(parsedPct) && parsedPct >= 1 && parsedPct <= 100) {
        effectivePct = Math.min(CLAUDE_DEFAULT_USABLE_RATIO * 100, parsedPct);
      }
    }
  }

  const rawCompactWindow =
    parseTokenCount(effectiveEnv.CLAUDE_CODE_AUTO_COMPACT_WINDOW) ?? settings.autoCompactWindow;

  if (
    rawCompactWindow !== undefined &&
    maxTokens !== undefined &&
    Number.isFinite(maxTokens) &&
    maxTokens > 0
  ) {
    const clampedWindow = clamp(
      rawCompactWindow,
      CLAUDE_AUTO_COMPACT_WINDOW_MIN,
      CLAUDE_AUTO_COMPACT_WINDOW_MAX,
    );
    const effectiveWindow = Math.min(clampedWindow, maxTokens);
    const ratio = (effectiveWindow / maxTokens) * (effectivePct / 100);
    return clamp(ratio, 0.001, 1);
  }

  return clamp(effectivePct / 100, 0.01, 1);
}

/**
 * Read Claude Code's locally cached account email (`oauthAccount.emailAddress`) from
 * `.claude.json` without making any network calls. Never throws.
 */
export function readClaudeLocalAccountEmail(options?: ClaudeSettingsOptions): string | undefined {
  try {
    const candidates = buildClaudeJsonCandidates(options);
    for (const candidatePath of candidates) {
      const parsed = readJsonRecordSafe(candidatePath);
      if (!parsed) {
        continue;
      }
      if (isRecord(parsed.oauthAccount)) {
        const email = asTrimmedString(parsed.oauthAccount.emailAddress);
        if (email) {
          return email;
        }
      }
    }
    return undefined;
  } catch {
    return undefined;
  }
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
    };
    const settings = readClaudeLayeredSettings(cwd, mergedOptions);

    let nextHarness = status.harness;
    let harnessChanged = false;
    if (!options?.skipAccountEmail && !status.harness.accountEmail) {
      const email = readClaudeLocalAccountEmail(mergedOptions);
      if (email) {
        nextHarness = { ...status.harness, accountEmail: email };
        harnessChanged = true;
      }
    }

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
      const usedPercent =
        cw.usedPercent !== undefined && Number.isFinite(cw.usedPercent)
          ? cw.usedPercent
          : cw.usedTokens !== undefined &&
              cw.maxTokens !== undefined &&
              Number.isFinite(cw.usedTokens) &&
              Number.isFinite(cw.maxTokens) &&
              cw.maxTokens > 0
            ? (cw.usedTokens / cw.maxTokens) * 100
            : undefined;

      if (usedPercent !== undefined) {
        const ratio = resolveClaudeUsableContextRatio(cw.maxTokens, cwd, {
          ...mergedOptions,
          settings,
        });
        const nextUsablePercent = clamp(
          Math.round((usedPercent / (ratio * 100)) * 1000) / 10,
          0,
          100,
        );
        if (nextUsablePercent !== cw.usablePercent) {
          nextContextWindow = {
            ...cw,
            usablePercent: nextUsablePercent,
          };
          contextChanged = true;
        }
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
