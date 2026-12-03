import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { NormalizedStatusContext, SkillsActivityInfo } from '../core/types.js';
import { getDefaultCacheDir, hashCacheKey, isSecureCacheDir } from './cache.js';

export const CLAUDE_SKILLS_SUBDIR = 'skills';
export const CLAUDE_SKILLS_MAX_RECENT = 10;
const MAX_SESSION_ID_LENGTH = 256;
const MAX_SKILL_NAME_LENGTH = 128;
const MAX_SKILLS_FILE_BYTES = 128 * 1024;

export interface ClaudeHookOptions {
  cacheDir?: string;
  now?: number;
  env?: NodeJS.ProcessEnv;
}

export interface PersistedClaudeSkillsState extends SkillsActivityInfo {
  updatedAt: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function sanitizeSkillName(raw: unknown): string | undefined {
  if (typeof raw !== 'string') {
    return undefined;
  }
  let cleaned = '';
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code > 0x1f && code !== 0x7f) {
      cleaned += raw[i]!;
    }
  }
  const trimmed = cleaned.trim();
  if (!trimmed) {
    return undefined;
  }
  return trimmed.length > MAX_SKILL_NAME_LENGTH ? trimmed.slice(0, MAX_SKILL_NAME_LENGTH) : trimmed;
}

/**
 * Strictly validate a Claude `session_id` before hashing or keying cache state.
 * Rejects empty/whitespace strings, path separators (`/` and `\`), parent traversal (`..`),
 * and ASCII control characters (`0x00..0x1f`, `0x7f`).
 */
export function isSafeSessionId(value: unknown): value is string {
  if (typeof value !== 'string') {
    return false;
  }
  if (value.length === 0 || value.length > MAX_SESSION_ID_LENGTH) {
    return false;
  }
  if (value.trim().length === 0 || value !== value.trim()) {
    return false;
  }
  if (value === '.' || value === '..' || value.includes('..')) {
    return false;
  }
  if (value.includes('/') || value.includes('\\')) {
    return false;
  }
  if (hasControlChars(value)) {
    return false;
  }
  return true;
}

/**
 * Check whether an unknown parsed JSON payload is a Claude hook event handled by xstatusline
 * (`PreToolUse` or `UserPromptSubmit`) with a valid safe `session_id`.
 */
export function isDispatchableClaudeHookPayload(data: unknown): boolean {
  if (!isRecord(data)) {
    return false;
  }
  const eventName = data.hook_event_name;
  if (eventName !== 'PreToolUse' && eventName !== 'UserPromptSubmit') {
    return false;
  }
  return isSafeSessionId(data.session_id);
}

function resolveSkillsDir(options?: ClaudeHookOptions): string {
  const baseDir =
    options?.cacheDir && options.cacheDir.trim().length > 0
      ? path.resolve(options.cacheDir.trim())
      : getDefaultCacheDir(options?.env ?? process.env);
  return path.join(baseDir, CLAUDE_SKILLS_SUBDIR);
}

/**
 * Compute the private cache file path for a validated Claude session's skills activity.
 */
export function getClaudeSkillsFilePath(
  sessionId: string,
  options?: ClaudeHookOptions,
): string | null {
  if (!isSafeSessionId(sessionId)) {
    return null;
  }
  const skillsDir = resolveSkillsDir(options);
  return path.join(skillsDir, `${hashCacheKey(sessionId)}.json`);
}

function readPersistedSkillsState(filePath: string): PersistedClaudeSkillsState | null {
  try {
    const dir = path.dirname(filePath);
    if (!isSecureCacheDir(dir, { requirePrivateMode: false })) {
      return null;
    }
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_SKILLS_FILE_BYTES) {
      return null;
    }
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) {
      return null;
    }

    const totalCalls =
      typeof parsed.totalCalls === 'number' &&
      Number.isFinite(parsed.totalCalls) &&
      parsed.totalCalls >= 0
        ? Math.floor(parsed.totalCalls)
        : 0;
    const updatedAt =
      typeof parsed.updatedAt === 'number' && Number.isFinite(parsed.updatedAt)
        ? parsed.updatedAt
        : 0;
    const current = sanitizeSkillName(parsed.current);

    const recent: string[] = [];
    if (Array.isArray(parsed.recent)) {
      for (const entry of parsed.recent) {
        const sanitized = sanitizeSkillName(entry);
        if (sanitized && !recent.includes(sanitized)) {
          recent.push(sanitized);
        }
      }
    }

    return {
      ...(current ? { current } : {}),
      totalCalls,
      recent: recent.slice(-CLAUDE_SKILLS_MAX_RECENT),
      updatedAt,
    };
  } catch {
    return null;
  }
}

function writePersistedSkillsStateAtomic(
  filePath: string,
  state: PersistedClaudeSkillsState,
): boolean {
  const dir = path.dirname(filePath);
  const rand = crypto.randomBytes(6).toString('hex');
  const tmpPath = path.join(dir, `.skills.${process.pid}.${rand}.tmp`);

  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') {
      try {
        const dirStat = fs.lstatSync(dir);
        if (dirStat.isDirectory() && !dirStat.isSymbolicLink() && (dirStat.mode & 0o077) !== 0) {
          fs.chmodSync(dir, 0o700);
        }
      } catch {
        // ignore chmod errors on filesystems without POSIX mode support
      }
    }
    if (!isSecureCacheDir(dir, { requirePrivateMode: false })) {
      return false;
    }
    try {
      const existing = fs.lstatSync(filePath);
      if (existing.isSymbolicLink() || existing.isDirectory()) {
        return false;
      }
    } catch {
      // target file does not exist yet
    }

    fs.writeFileSync(tmpPath, JSON.stringify(state), {
      encoding: 'utf8',
      mode: 0o600,
      flag: 'wx',
    });
    fs.renameSync(tmpPath, filePath);
    return true;
  } catch {
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
    } catch {
      // ignore cleanup failures
    }
    return false;
  }
}

function extractSkillNameFromHookPayload(payload: Record<string, unknown>): string | undefined {
  if (isRecord(payload.tool_input)) {
    const fromInput =
      sanitizeSkillName(payload.tool_input.skill) ??
      sanitizeSkillName(payload.tool_input.skill_name) ??
      sanitizeSkillName(payload.tool_input.name);
    if (fromInput) {
      return fromInput;
    }
  }
  return sanitizeSkillName(payload.skill_name) ?? sanitizeSkillName(payload.skill);
}

/**
 * Record a Claude Code hook event (`PreToolUse` for `Skill` or `UserPromptSubmit`)
 * into `<cacheDir>/skills/<sha256(sessionId).slice(0,24)>.json`.
 *
 * Returns `true` when state was updated and persisted atomically, `false` otherwise.
 * Never throws.
 */
export function recordClaudeHookEvent(rawPayload: unknown, options?: ClaudeHookOptions): boolean {
  try {
    if (!isDispatchableClaudeHookPayload(rawPayload) || !isRecord(rawPayload)) {
      return false;
    }

    const sessionId = rawPayload.session_id as string;
    const filePath = getClaudeSkillsFilePath(sessionId, options);
    if (!filePath) {
      return false;
    }

    const now = options?.now ?? Date.now();
    const eventName = rawPayload.hook_event_name as 'PreToolUse' | 'UserPromptSubmit';
    const existing = readPersistedSkillsState(filePath);

    if (eventName === 'PreToolUse') {
      if (rawPayload.tool_name !== 'Skill') {
        return false;
      }
      const skillName = extractSkillNameFromHookPayload(rawPayload);
      if (!skillName) {
        return false;
      }

      const prevRecent = existing?.recent ?? [];
      const nextRecent = [...prevRecent.filter((entry) => entry !== skillName), skillName].slice(
        -CLAUDE_SKILLS_MAX_RECENT,
      );
      const nextState: PersistedClaudeSkillsState = {
        current: skillName,
        totalCalls: (existing?.totalCalls ?? 0) + 1,
        recent: nextRecent,
        updatedAt: now,
      };
      return writePersistedSkillsStateAtomic(filePath, nextState);
    }

    // UserPromptSubmit: starting a fresh user turn clears the active skill and refreshes `updatedAt`.
    const nextState: PersistedClaudeSkillsState = {
      totalCalls: existing?.totalCalls ?? 0,
      recent: existing?.recent ?? [],
      updatedAt: now,
    };
    return writePersistedSkillsStateAtomic(filePath, nextState);
  } catch {
    return false;
  }
}

/**
 * Enrich a Claude `NormalizedStatusContext` with persisted session skills activity
 * (`status.session.skills = { current, totalCalls, recent }`).
 */
export function enrichClaudeSkills(
  status: NormalizedStatusContext,
  options?: ClaudeHookOptions,
): NormalizedStatusContext {
  if (status.harness.id !== 'claude') {
    return status;
  }

  try {
    const sessionId = status.session.id;
    if (!isSafeSessionId(sessionId)) {
      return status;
    }
    const filePath = getClaudeSkillsFilePath(sessionId, options);
    if (!filePath) {
      return status;
    }
    const state = readPersistedSkillsState(filePath);
    if (!state) {
      return status;
    }

    const skills: SkillsActivityInfo = {
      ...(state.current ? { current: state.current } : {}),
      totalCalls: state.totalCalls,
      recent: state.recent,
    };

    return {
      ...status,
      session: {
        ...status.session,
        skills,
      },
    };
  } catch {
    return status;
  }
}
