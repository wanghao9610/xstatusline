import type { CommandSpec } from './manager.js';

export const PI_EXTENSION_FILENAME = 'xstatusline.ts';
export const PI_EXTENSION_MANAGED_MARKER = '// xstatusline-managed: true';
export const PI_REFRESH_INTERVAL_MIN = 1;
export const PI_REFRESH_INTERVAL_MAX = 60;

export interface PiExtensionMetadata {
  managed: boolean;
  command?: string;
  args?: string[];
  shellCommand?: string;
  refreshInterval?: number | null;
}

export interface GeneratePiExtensionOptions {
  spec: CommandSpec;
  /** Periodic refresh interval in seconds (1..60), or `null` for event-driven only. */
  refreshInterval: number | null;
}

/**
 * Inspect a Pi extension file's contents to determine whether it is managed by `xstatusline`
 * and extract its configured command and refresh interval.
 */
export function parsePiExtensionMetadata(content: string): PiExtensionMetadata {
  const managed = content.includes(PI_EXTENSION_MANAGED_MARKER);
  if (!managed) {
    return { managed: false };
  }

  let shellCommand: string | undefined;
  const cmdCommentMatch = /^\/\/\s*xstatusline-command:\s*(.+)$/m.exec(content);
  if (cmdCommentMatch?.[1]?.trim()) {
    shellCommand = cmdCommentMatch[1].trim();
  }

  let command: string | undefined;
  const cmdConstMatch = /^const\s+XSL_COMMAND\s*=\s*("(?:[^"\\]|\\.)*");/m.exec(content);
  if (cmdConstMatch?.[1]) {
    try {
      const parsed = JSON.parse(cmdConstMatch[1]) as unknown;
      if (typeof parsed === 'string' && parsed.trim().length > 0) {
        command = parsed;
      }
    } catch {
      // Ignore malformed literal.
    }
  }

  let args: string[] | undefined;
  const argsConstMatch = /^const\s+XSL_ARGS(?::\s*string\[\])?\s*=\s*(\[[^\n]*\]);/m.exec(content);
  if (argsConstMatch?.[1]) {
    try {
      const parsed = JSON.parse(argsConstMatch[1]) as unknown;
      if (Array.isArray(parsed) && parsed.every((item) => typeof item === 'string')) {
        args = parsed;
      }
    } catch {
      // Ignore malformed literal.
    }
  }

  let refreshInterval: number | null | undefined;
  const refreshConstMatch =
    /^const\s+XSL_REFRESH_INTERVAL_SECONDS(?::\s*number\s*\|\s*null)?\s*=\s*(null|\d+);/m.exec(
      content,
    );
  if (refreshConstMatch?.[1]) {
    if (refreshConstMatch[1] === 'null' || refreshConstMatch[1] === '0') {
      refreshInterval = null;
    } else {
      const n = Number.parseInt(refreshConstMatch[1], 10);
      if (Number.isInteger(n) && n > 0) {
        refreshInterval = n;
      }
    }
  } else {
    const refreshCommentMatch = /^\/\/\s*xstatusline-refresh-interval:\s*(off|\d+)$/im.exec(
      content,
    );
    if (refreshCommentMatch?.[1]) {
      const val = refreshCommentMatch[1].toLowerCase();
      if (val === 'off' || val === '0') {
        refreshInterval = null;
      } else {
        const n = Number.parseInt(val, 10);
        if (Number.isInteger(n) && n > 0) {
          refreshInterval = n;
        }
      }
    }
  }

  return {
    managed: true,
    ...(command ? { command } : {}),
    ...(args ? { args } : {}),
    ...(shellCommand ? { shellCommand } : {}),
    ...(refreshInterval !== undefined ? { refreshInterval } : {}),
  };
}

/**
 * Generate the self-contained, zero-dependency Pi Coding Agent extension (`xstatusline.ts`)
 * that replaces Pi's footer via `ctx.ui.setFooter()` and pipes live Pi session telemetry
 * asynchronously to `xstatusline --harness pi`.
 */
export function generatePiExtensionSource(options: GeneratePiExtensionOptions): string {
  const { spec, refreshInterval } = options;
  const refreshComment =
    typeof refreshInterval === 'number' && refreshInterval > 0 ? String(refreshInterval) : 'off';
  const refreshLiteral =
    typeof refreshInterval === 'number' && refreshInterval > 0 ? String(refreshInterval) : 'null';

  return `${PI_EXTENSION_MANAGED_MARKER}
// xstatusline-command: ${spec.shellCommand}
// xstatusline-refresh-interval: ${refreshComment}
// Managed by xstatusline (https://github.com/wanghao9610/xstatusline).
// Run \`xstatusline uninstall pi\` to remove, or \`/xstatusline\` inside Pi to toggle.

import { spawn, type ChildProcess } from "node:child_process";

const XSL_COMMAND = ${JSON.stringify(spec.command)};
const XSL_ARGS: string[] = ${JSON.stringify(spec.args)};
const XSL_REFRESH_INTERVAL_SECONDS: number | null = ${refreshLiteral};
const RENDER_TIMEOUT_MS = 4000;
const DEBOUNCE_MS = 80;
const IDLE_POLL_MS = 250;

const DEFAULT_CACHE_TTL_SECONDS = 300;
const DEFAULT_COMPACTION_RESERVE_TOKENS = 16384;
// Same noise floor as Pi's own cache-miss notices.
const CACHE_MISS_NOISE_TOKENS = 1024;

interface CachedSessionStats {
  sessionId: string | undefined;
  leafId: string | null | undefined;
  entryCount: number;
  totalInput: number;
  totalOutput: number;
  totalCacheRead: number;
  totalCacheWrite: number;
  totalTokens: number;
  totalCost: number;
  inheritedCost: number;
  hasAnyCost: boolean;
  estimated: boolean;
  turnCount: number;
  compactionCount: number;
  compactionAuto: number;
  compactionManual: number;
  compactionUnknown: number;
  compactionReclaimedTokens: number;
  lastTurnInput?: number;
  lastTurnOutput?: number;
  lastTurnCacheRead?: number;
  lastTurnCacheWrite?: number;
  lastAssistantTimestamp?: number;
  cacheRequests: number;
  cacheMisses: number;
  missRecacheTokens: number;
  lastMissAt?: number;
}

function asNum(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function parseTimestampMs(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return raw < 1e12 ? raw * 1000 : raw;
  }
  if (typeof raw === "string" && raw.trim().length > 0) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return undefined;
}

function sanitizeStatusText(text: string): string {
  return text
    .replace(/[\\r\\n\\t]/g, " ")
    .replace(/ +/g, " ")
    .trim();
}

function charCells(cp: number, ch: string, prevCells: number): number {
  if (cp === 0xfe0f) return prevCells === 1 ? 1 : 0;
  if (cp === 0x200d || (cp >= 0x300 && cp <= 0x36f)) return 0;
  if (cp >= 0xe000 && cp <= 0xf8ff) return 1;
  return cp >= 0x2e80 || (cp >= 0x1100 && cp <= 0x115f) || /\\p{Emoji_Presentation}/u.test(ch) ? 2 : 1;
}

/** Fallback for hosts whose \`pi-tui\` cannot be imported. */
function clampAnsiLine(line: string, maxWidth: number): string {
  if (maxWidth <= 0) return "";
  const escape = /\\x1b(?:\\[[0-9;:?]*[ -/]*[@-~]|\\][^\\x07\\x1b]*(?:\\x07|\\x1b\\\\))/y;
  let visible = 0;
  let prevCells = 0;
  let i = 0;
  let out = "";
  let hasSgr = false;
  let linkOpen = false;
  while (i < line.length) {
    if (line.charCodeAt(i) === 27) {
      escape.lastIndex = i;
      const seq = escape.exec(line)?.[0];
      if (seq) {
        out += seq;
        i += seq.length;
        if (seq.startsWith("\\x1b]8;")) {
          linkOpen = !/^\\x1b\\]8;[^;]*;(?:\\x07|\\x1b)/.test(seq);
        } else {
          hasSgr = true;
        }
        continue;
      }
    }
    const cp = line.codePointAt(i) ?? 0;
    const ch = String.fromCodePoint(cp);
    const cells = charCells(cp, ch, prevCells);
    if (visible + cells > maxWidth) {
      return out + (linkOpen ? "\\x1b]8;;\\x1b\\\\" : "") + (hasSgr ? "\\x1b[0m" : "");
    }
    out += ch;
    visible += cells;
    prevCells = cells;
    i += ch.length;
  }
  return out;
}

type FitLine = (line: string, maxWidth: number) => string;

/** Prefer Pi's own truncation: its width rules decide whether a line is too wide for the TUI. */
async function resolveFitLine(): Promise<FitLine> {
  for (const pkg of ["@earendil-works/pi-tui", "@mariozechner/pi-tui"]) {
    try {
      const mod: any = await import(pkg);
      if (typeof mod?.truncateToWidth === "function") {
        return (line, maxWidth) => mod.truncateToWidth(line, maxWidth, "");
      }
    } catch {
      // Ignore unavailable host package alias.
    }
  }
  return clampAnsiLine;
}

function resolveModelCacheTtlSeconds(model: any): number | undefined {
  const pc = model?.promptCache;
  if (!pc || typeof pc !== "object") {
    return undefined;
  }
  for (const key of ["short", "default", "long"]) {
    const val = (pc as Record<string, unknown>)[key];
    if (typeof val === "number" && Number.isFinite(val) && val > 0) {
      return val > 86_400 ? Math.round(val / 1000) : Math.round(val);
    }
  }
  return undefined;
}

async function resolvePiVersion(): Promise<string | undefined> {
  if (typeof process.env.PI_VERSION === "string" && process.env.PI_VERSION.trim().length > 0) {
    return process.env.PI_VERSION.trim();
  }
  for (const pkg of ["@earendil-works/pi-coding-agent", "@mariozechner/pi-coding-agent"]) {
    try {
      const mod: any = await import(pkg);
      if (typeof mod?.VERSION === "string" && mod.VERSION.trim().length > 0) {
        return mod.VERSION.trim();
      }
    } catch {
      // Ignore unavailable host package alias.
    }
  }
  return undefined;
}

export default function xstatuslineExtension(pi: any) {
  let enabled = true;
  let activeCtx: any = null;
  let activeTui: any = null;
  let activeFooterData: any = null;
  let cachedLines: string[] = [];
  let lastWidth = 120;
  let piVersion: string | undefined;
  let fitLine: FitLine | null = null;

  let sessionStartedAt = Date.now();
  let agentState = "idle";
  let activeToolCount = 0;
  let toolConfirmationPending = false;
  // The turn timer covers a whole agent run, including tool calls and automatic retries.
  let turnStartedAt = 0;
  let turnEndedAt = 0;
  let lastTurnDurationMs: number | undefined;
  let llmCallStartedAt = 0;
  let llmStreamStartedAt = 0;
  let firstDelta = 0;
  let lastDelta = 0;
  let wallStart = 0;
  const speedBatches: Array<{
    ms: number; apiMs: number; wallMs: number;
    input: number; output: number; streamed: boolean; firstToken: boolean;
  }> = [];
  let totalApiDurationMs = 0;
  let lastSpeed:
    | { output_tok_per_sec?: number; input_tok_per_sec?: number; total_tok_per_sec?: number }
    | undefined;

  let cachedStats: CachedSessionStats | null = null;
  // Session entries do not record what triggered a compaction, only the live event does.
  const compactionTriggers = new Map<string, "auto" | "manual">();
  let activeChild: ChildProcess | null = null;
  let renderInFlight = false;
  let renderPending = false;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let refreshTimer: ReturnType<typeof setInterval> | null = null;
  let idleTimer: ReturnType<typeof setInterval> | null = null;
  let unsubBranch: (() => void) | null = null;
  let disposed = false;

  function computeSessionStats(ctx: any): CachedSessionStats {
    const sm = ctx?.sessionManager;
    const entries: any[] = typeof sm?.getEntries === "function" ? sm.getEntries() : [];
    const sessionId = typeof sm?.getSessionId === "function" ? sm.getSessionId() : undefined;
    const leafId = typeof sm?.getLeafId === "function" ? sm.getLeafId() : undefined;
    const entryCount = entries.length;

    if (
      cachedStats &&
      cachedStats.sessionId === sessionId &&
      cachedStats.leafId === leafId &&
      cachedStats.entryCount === entryCount
    ) {
      return cachedStats;
    }

    let totalInput = 0;
    let totalOutput = 0;
    let totalCacheRead = 0;
    let totalCacheWrite = 0;
    let totalTokens = 0;
    let totalCost = 0;
    // A forked session starts with copies of its parent's entries, which keep their old timestamps.
    // Their cost was already spent in the parent session.
    let inheritedCost = 0;
    let entryInherited = false;
    const createdAt = parseTimestampMs(
      typeof sm?.getHeader === "function" ? sm.getHeader()?.timestamp : undefined,
    );
    let hasAnyCost = false;
    let anyNonProviderCost = false;
    let turnCount = 0;
    let compactionCount = 0;
    let compactionAuto = 0;
    let compactionManual = 0;
    let compactionUnknown = 0;
    let compactionReclaimedTokens = 0;

    let lastTurnInput: number | undefined;
    let lastTurnOutput: number | undefined;
    let lastTurnCacheRead: number | undefined;
    let lastTurnCacheWrite: number | undefined;
    let lastAssistantTimestamp: number | undefined;

    let cacheRequests = 0;
    let cacheMisses = 0;
    let missRecacheTokens = 0;
    let lastMissAt: number | undefined;
    let prevPromptTokens = 0;
    let cacheReported = false;

    const addUsage = (usage: any) => {
      if (!usage || typeof usage !== "object") return;
      const inp = asNum(usage.input);
      const out = asNum(usage.output);
      const cr = asNum(usage.cacheRead);
      const cw = asNum(usage.cacheWrite);
      const tot = asNum(usage.totalTokens) || inp + out + cr + cw;
      totalInput += inp;
      totalOutput += out;
      totalCacheRead += cr;
      totalCacheWrite += cw;
      totalTokens += tot;
      if (usage.cost && typeof usage.cost === "object" && typeof usage.cost.total === "number") {
        totalCost += Math.max(0, usage.cost.total);
        if (entryInherited) {
          inheritedCost += Math.max(0, usage.cost.total);
        }
        hasAnyCost = true;
        if (usage.cost.totalFromProvider !== true) {
          anyNonProviderCost = true;
        }
      }
    };

    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      if (!entry || typeof entry !== "object") continue;
      const entryAt = parseTimestampMs(entry.timestamp);
      entryInherited = createdAt !== undefined && entryAt !== undefined && entryAt <= createdAt;

      if (entry.type === "usage") {
        addUsage(entry.usage);
        if (entry.kind === "cache_warm" && entry.usage) {
          const warmed =
            asNum(entry.usage.input) + asNum(entry.usage.cacheRead) + asNum(entry.usage.cacheWrite);
          if (warmed > 0) {
            prevPromptTokens = warmed;
            cacheReported = true;
          }
        }
      } else if (entry.type === "message" && entry.message?.role === "user") {
        turnCount += 1;
      } else if (entry.type === "message" && entry.message?.role === "assistant") {
        const usage = entry.message.usage;
        if (usage && typeof usage === "object") {
          addUsage(usage);
          const inp = asNum(usage.input);
          const out = asNum(usage.output);
          const cr = asNum(usage.cacheRead);
          const cw = asNum(usage.cacheWrite);
          lastTurnInput = inp;
          lastTurnOutput = out;
          lastTurnCacheRead = cr;
          lastTurnCacheWrite = cw;

          const ts = parseTimestampMs(entry.message.timestamp ?? entry.timestamp);
          if (ts !== undefined) {
            lastAssistantTimestamp = ts;
          }

          const promptTokens = inp + cr + cw;
          // Mirrors Pi's own miss detection. A request without cache activity only counts once
          // the provider has reported caching before.
          if (cr > 0 || cw > 0) {
            cacheReported = true;
          }
          if (promptTokens > 0 && cacheReported) {
            cacheRequests += 1;
            const missedTokens = Math.min(prevPromptTokens, promptTokens) - cr;
            if (missedTokens > CACHE_MISS_NOISE_TOKENS) {
              cacheMisses += 1;
              missRecacheTokens += missedTokens;
              if (ts !== undefined) {
                lastMissAt = ts;
              }
            }
          }
          if (promptTokens > 0) {
            prevPromptTokens = promptTokens;
          }
        }
      } else if (entry.type === "message" && entry.message?.role === "toolResult" && entry.message?.usage) {
        addUsage(entry.message.usage);
      } else if (entry.type === "compaction") {
        compactionCount += 1;
        // The next prompt is new content, not a cache miss.
        prevPromptTokens = 0;
        const trigger = compactionTriggers.get(entry.id);
        if (trigger === "manual") {
          compactionManual += 1;
        } else if (trigger === "auto") {
          compactionAuto += 1;
        } else {
          compactionUnknown += 1;
        }
        const before = asNum(entry.tokensBefore);
        if (before > 0) {
          // Estimate reclaimed tokens when next assistant usage is known, otherwise count tokensBefore.
          let nextPrompt: number | undefined;
          for (let j = i + 1; j < entries.length; j += 1) {
            const next = entries[j];
            if (next?.type === "message" && next.message?.role === "assistant" && next.message.usage) {
              const u = next.message.usage;
              nextPrompt = asNum(u.input) + asNum(u.cacheRead) + asNum(u.cacheWrite);
              break;
            }
          }
          compactionReclaimedTokens +=
            nextPrompt !== undefined && before > nextPrompt ? before - nextPrompt : 0;
        }
        if (entry.usage) {
          addUsage(entry.usage);
        }
      } else if (entry.type === "branch_summary") {
        prevPromptTokens = 0;
        addUsage(entry.usage);
      }
    }

    cachedStats = {
      sessionId,
      leafId,
      entryCount,
      totalInput,
      totalOutput,
      totalCacheRead,
      totalCacheWrite,
      totalTokens,
      totalCost,
      inheritedCost,
      hasAnyCost,
      estimated: anyNonProviderCost,
      turnCount,
      compactionCount,
      compactionAuto,
      compactionManual,
      compactionUnknown,
      compactionReclaimedTokens,
      lastTurnInput,
      lastTurnOutput,
      lastTurnCacheRead,
      lastTurnCacheWrite,
      lastAssistantTimestamp,
      cacheRequests,
      cacheMisses,
      missRecacheTokens,
      lastMissAt,
    };
    return cachedStats;
  }

  function isHostIdle(ctx: any): boolean {
    return typeof ctx?.isIdle === "function" ? Boolean(ctx.isIdle()) : agentState === "idle";
  }

  function finishRun() {
    if (turnStartedAt > 0) {
      lastTurnDurationMs = Math.max(0, (turnEndedAt || Date.now()) - turnStartedAt);
    }
    turnStartedAt = 0;
    turnEndedAt = 0;
  }

  function stopIdleWatch() {
    if (idleTimer) {
      clearInterval(idleTimer);
      idleTimer = null;
    }
  }

  /**
   * Pi stays busy for a while after \`agent_end\` and \`session_compact\`, and a manual /compact
   * ends without any later extension event. Poll until it is idle so "working" never sticks.
   */
  function watchForIdle() {
    if (idleTimer) return;
    idleTimer = setInterval(() => {
      if (disposed || !activeCtx || agentState !== "idle") {
        stopIdleWatch();
        return;
      }
      if (isHostIdle(activeCtx)) {
        stopIdleWatch();
        scheduleRender(0);
      }
    }, IDLE_POLL_MS);
    idleTimer.unref?.();
  }

  function buildPayload(ctx: any, width: number): Record<string, unknown> {
    const now = Date.now();
    const sm = ctx?.sessionManager;
    const stats = computeSessionStats(ctx);
    const model = ctx?.model;
    const contextUsage =
      typeof ctx?.getContextUsage === "function" ? ctx.getContextUsage() : undefined;
    const settings = typeof pi?.getSettings === "function" ? pi.getSettings() : undefined;
    const contextWindowSize =
      contextUsage?.contextWindow ?? model?.contextWindow ?? undefined;
    const usedTokens =
      typeof contextUsage?.tokens === "number" && Number.isFinite(contextUsage.tokens)
        ? contextUsage.tokens
        : undefined;
    // Pi reports null after a compaction, until the next response.
    const usedTokensUnknown = contextUsage?.tokens === null;
    const usedPercentage =
      typeof contextUsage?.percent === "number" && Number.isFinite(contextUsage.percent)
        ? contextUsage.percent
        : undefined;

    let usableThresholdPercent: number | undefined;
    if (
      typeof contextWindowSize === "number" &&
      contextWindowSize > 0 &&
      settings?.compaction?.enabled !== false
    ) {
      const modelOverride = model
        ? settings?.compaction?.modelOverrides?.[\`\${model.provider}/\${model.id}\`]
        : undefined;
      const reserveTokens =
        [modelOverride?.reserveTokens, settings?.compaction?.reserveTokens].find(
          (value) => typeof value === "number",
        ) ?? DEFAULT_COMPACTION_RESERVE_TOKENS;
      if (reserveTokens > 0 && reserveTokens < contextWindowSize) {
        usableThresholdPercent =
          Math.round(((contextWindowSize - reserveTokens) / contextWindowSize) * 1000) / 10;
      }
    }

    const thinkingLevel =
      ctx?.thinkingLevel ??
      (typeof pi?.getThinkingLevel === "function" ? pi.getThinkingLevel() : undefined);
    const thinkingEnabled =
      model?.reasoning === true
        ? thinkingLevel !== "off" && thinkingLevel !== "none"
        : typeof thinkingLevel === "string"
          ? thinkingLevel !== "off" && thinkingLevel !== "none"
          : undefined;

    const headerTs = parseTimestampMs(
      typeof sm?.getHeader === "function" ? sm.getHeader()?.timestamp : undefined,
    );
    const effectiveStart = headerTs ?? sessionStartedAt;
    const totalDurationMs = Math.max(0, now - effectiveStart);
    const liveTurnDurationMs =
      turnStartedAt > 0
        ? Math.max(0, (turnEndedAt || now) - turnStartedAt)
        : lastTurnDurationMs;
    const liveApiDurationMs =
      totalApiDurationMs + (llmCallStartedAt > 0 ? Math.max(0, now - llmCallStartedAt) : 0);

    const turnPromptTokens =
      (stats.lastTurnInput ?? 0) + (stats.lastTurnCacheRead ?? 0) + (stats.lastTurnCacheWrite ?? 0);
    const turnHitRatio =
      turnPromptTokens > 0 && (stats.lastTurnCacheRead !== undefined || stats.lastTurnCacheWrite !== undefined)
        ? (stats.lastTurnCacheRead ?? 0) / turnPromptTokens
        : undefined;

    const ttlSeconds = resolveModelCacheTtlSeconds(model) ?? DEFAULT_CACHE_TTL_SECONDS;
    const cacheObserved = stats.totalCacheRead > 0 || stats.totalCacheWrite > 0;
    const expiresAt =
      cacheObserved && stats.lastAssistantTimestamp !== undefined
        ? stats.lastAssistantTimestamp + ttlSeconds * 1000
        : undefined;

    const cwd =
      (typeof sm?.getCwd === "function" ? sm.getCwd() : undefined) || ctx?.cwd || process.cwd();
    const sessionId = typeof sm?.getSessionId === "function" ? sm.getSessionId() : undefined;
    const sessionName =
      (typeof sm?.getSessionName === "function" ? sm.getSessionName() : undefined) ||
      (typeof pi?.getSessionName === "function" ? pi.getSessionName() : undefined);
    const transcriptPath =
      typeof sm?.getSessionFile === "function" ? sm.getSessionFile() : undefined;
    const gitBranch =
      typeof activeFooterData?.getGitBranch === "function"
        ? activeFooterData.getGitBranch()
        : undefined;
    const hasPending =
      typeof ctx?.hasPendingMessages === "function" ? Boolean(ctx.hasPendingMessages()) : false;
    const resolvedAgentState = isHostIdle(ctx) ? "idle" : agentState === "idle" ? "working" : agentState;

    return {
      harness: "pi",
      schema_version: 1,
      ...(piVersion ? { version: piVersion } : {}),
      cwd,
      ...(sessionId ? { session_id: sessionId } : {}),
      ...(sessionName ? { session_name: sessionName } : {}),
      ...(transcriptPath ? { transcript_path: transcriptPath } : {}),
      terminal_width: Math.max(20, Math.floor(width)),
      ...(model
        ? {
            model: {
              id: model.id,
              display_name: model.name || model.id,
              ...(model.provider ? { provider: model.provider } : {}),
              ...(typeof model.reasoning === "boolean" ? { reasoning: model.reasoning } : {}),
              ...(typeof model.contextWindow === "number"
                ? { context_window: model.contextWindow }
                : {}),
            },
          }
        : {}),
      ...(thinkingLevel !== undefined || thinkingEnabled !== undefined
        ? {
            thinking: {
              ...(thinkingEnabled !== undefined ? { enabled: thinkingEnabled } : {}),
              ...(thinkingLevel ? { level: thinkingLevel } : {}),
            },
          }
        : {}),
      context_window: {
        ...(contextWindowSize !== undefined ? { context_window_size: contextWindowSize } : {}),
        ...(usedTokens !== undefined
          ? { used_tokens: usedTokens }
          : usedTokensUnknown
            ? { used_tokens: null }
            : {}),
        ...(usedPercentage !== undefined ? { used_percentage: usedPercentage } : {}),
        ...(usedPercentage !== undefined
          ? { remaining_percentage: Math.max(0, Math.round((100 - usedPercentage) * 10) / 10) }
          : {}),
        ...(usableThresholdPercent !== undefined
          ? { usable_threshold_percent: usableThresholdPercent }
          : {}),
        total_input_tokens: stats.totalInput,
        total_output_tokens: stats.totalOutput,
        total_cache_read_tokens: stats.totalCacheRead,
        total_cache_write_tokens: stats.totalCacheWrite,
        total_tokens: stats.totalTokens,
        ...(stats.lastTurnInput !== undefined || stats.lastTurnOutput !== undefined
          ? {
              current_usage: {
                input_tokens: stats.lastTurnInput ?? 0,
                output_tokens: stats.lastTurnOutput ?? 0,
                cache_read_input_tokens: stats.lastTurnCacheRead ?? 0,
                cache_write_input_tokens: stats.lastTurnCacheWrite ?? 0,
              },
            }
          : {}),
      },
      ...(cacheObserved || turnHitRatio !== undefined
        ? {
            prompt_cache: {
              ...(turnHitRatio !== undefined ? { hit_ratio: turnHitRatio } : {}),
              ...(expiresAt !== undefined ? { warm: expiresAt > now, expires_at: expiresAt } : {}),
              ttl_seconds: ttlSeconds,
              requests: stats.cacheRequests,
              misses: stats.cacheMisses,
              ...(stats.lastTurnCacheWrite !== undefined
                ? { cache_write_tokens: stats.lastTurnCacheWrite }
                : {}),
              ...(stats.missRecacheTokens > 0
                ? { miss_recache_tokens: stats.missRecacheTokens }
                : {}),
              ...(stats.lastMissAt !== undefined ? { last_miss_at: stats.lastMissAt } : {}),
            },
          }
        : {}),
      cost: {
        ...(stats.hasAnyCost ? { total_usd: stats.totalCost, estimated: stats.estimated } : {}),
        ...(stats.inheritedCost > 0 ? { inherited_usd: stats.inheritedCost } : {}),
        total_duration_ms: totalDurationMs,
        ...(liveApiDurationMs > 0 ? { total_api_duration_ms: liveApiDurationMs } : {}),
      },
      session: {
        turn_count: stats.turnCount,
        ...(liveTurnDurationMs !== undefined ? { turn_duration_ms: liveTurnDurationMs } : {}),
        compaction_count: stats.compactionCount,
        ...(stats.compactionCount > 0
          ? {
              compaction_details: {
                auto: stats.compactionAuto,
                manual: stats.compactionManual,
                unknown: stats.compactionUnknown,
                reclaimed_tokens: stats.compactionReclaimedTokens,
              },
            }
          : {}),
      },
      ...(lastSpeed ? { speed: lastSpeed, speed_batches: speedBatches } : {}),
      agent_state: resolvedAgentState,
      pending_input_count: hasPending ? 1 : 0,
      tool_confirmation_pending: toolConfirmationPending,
      ...(usedTokens !== undefined ? { exceeds_200k_tokens: usedTokens > 200_000 } : {}),
      ...(gitBranch
        ? {
            vcs: {
              type: "git",
              branch: gitBranch,
            },
          }
        : {}),
      workspace: {
        current_dir: cwd,
      },
    };
  }

  function killActiveChild() {
    if (activeChild) {
      try {
        activeChild.kill();
      } catch {
        // Ignore already-exited child.
      }
      activeChild = null;
    }
  }

  function runRenderNow() {
    if (disposed || !enabled || !activeCtx || !activeTui) {
      return;
    }
    if (renderInFlight) {
      renderPending = true;
      return;
    }

    renderInFlight = true;
    renderPending = false;

    if (agentState === "idle") {
      if (isHostIdle(activeCtx)) {
        finishRun();
      } else {
        watchForIdle();
      }
    }

    const payloadJson = JSON.stringify(buildPayload(activeCtx, lastWidth));
    let stdout = "";
    let settled = false;

    let child: ChildProcess;
    try {
      child = spawn(XSL_COMMAND, XSL_ARGS, {
        stdio: ["pipe", "pipe", "ignore"],
        windowsHide: true,
        env: {
          ...process.env,
          FORCE_COLOR: process.env.NO_COLOR ? "0" : "3",
        },
      });
    } catch {
      renderInFlight = false;
      return;
    }

    activeChild = child;

    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      if (activeChild === child) {
        activeChild = null;
      }
      renderInFlight = false;

      if (ok && !disposed && enabled) {
        const cleaned = stdout.replace(/\\r\\n/g, "\\n").replace(/\\n+$/, "");
        const nextLines = cleaned.length > 0 ? cleaned.split("\\n") : [];
        const changed =
          nextLines.length !== cachedLines.length ||
          nextLines.some((line, idx) => line !== cachedLines[idx]);
        if (changed) {
          cachedLines = nextLines;
          activeTui?.requestRender?.();
        }
      }

      if (renderPending && !disposed && enabled) {
        renderPending = false;
        scheduleRender(DEBOUNCE_MS);
      }
    };

    const killTimer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // Ignore kill error.
      }
      finish(false);
    }, RENDER_TIMEOUT_MS);
    killTimer.unref?.();

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.on("error", () => finish(false));
    child.on("close", (code) => finish(code === 0));

    try {
      child.stdin?.on("error", () => {
        // Ignore EPIPE when child exits early.
      });
      child.stdin?.end(payloadJson);
    } catch {
      finish(false);
    }
  }

  function scheduleRender(delayMs = DEBOUNCE_MS) {
    if (disposed || !enabled || !activeCtx || !activeTui) {
      return;
    }
    if (delayMs <= 0) {
      if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      runRenderNow();
      return;
    }
    if (debounceTimer) {
      return;
    }
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      runRenderNow();
    }, delayMs);
    debounceTimer.unref?.();
  }

  function clearTimersAndSubs() {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (refreshTimer) {
      clearInterval(refreshTimer);
      refreshTimer = null;
    }
    stopIdleWatch();
    if (unsubBranch) {
      try {
        unsubBranch();
      } catch {
        // Ignore unsubscribe errors.
      }
      unsubBranch = null;
    }
    killActiveChild();
  }

  function attachFooter(ctx: any) {
    if (!ctx?.hasUI || (ctx.mode !== undefined && ctx.mode !== "tui")) {
      return;
    }
    activeCtx = ctx;
    disposed = false;
    ctx.ui.setFooter((tui: any, _theme: any, footerData: any) => {
      clearTimersAndSubs();
      activeTui = tui;
      activeFooterData = footerData;

      if (typeof footerData?.onBranchChange === "function") {
        unsubBranch = footerData.onBranchChange(() => {
          scheduleRender(0);
        });
      }

      if (XSL_REFRESH_INTERVAL_SECONDS && XSL_REFRESH_INTERVAL_SECONDS > 0) {
        refreshTimer = setInterval(() => {
          scheduleRender(0);
        }, XSL_REFRESH_INTERVAL_SECONDS * 1000);
        refreshTimer.unref?.();
      }

      scheduleRender(0);

      // Pi's main-screen TUI throws on a line wider than the terminal, and cached lines keep the
      // previous width until the next render finishes.
      let fitted: { source: string[]; width: number; lines: string[] } | null = null;
      const fitCachedLines = (width: number): string[] => {
        if (!fitted || fitted.source !== cachedLines || fitted.width !== width) {
          const fit = fitLine ?? clampAnsiLine;
          fitted = { source: cachedLines, width, lines: cachedLines.map((l) => fit(l, width)) };
        }
        return fitted.lines;
      };

      return {
        dispose() {
          clearTimersAndSubs();
          activeTui = null;
          activeFooterData = null;
        },
        invalidate() {
          scheduleRender(0);
        },
        render(width: number): string[] {
          if (width > 0 && width !== lastWidth) {
            lastWidth = width;
            scheduleRender(DEBOUNCE_MS);
          }
          const lines = [...fitCachedLines(width)];
          const statuses: ReadonlyMap<string, string> | undefined =
            typeof footerData?.getExtensionStatuses === "function"
              ? footerData.getExtensionStatuses()
              : undefined;
          if (statuses && statuses.size > 0) {
            const joined = Array.from(statuses.entries())
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([, text]) => sanitizeStatusText(text))
              .filter((s) => s.length > 0)
              .join(" ");
            if (joined.length > 0) {
              lines.push((fitLine ?? clampAnsiLine)(joined, width));
            }
          }
          return lines;
        },
      };
    });
  }

  pi.on("session_start", async (_event: any, ctx: any) => {
    activeCtx = ctx;
    cachedStats = null;
    sessionStartedAt = Date.now();
    totalApiDurationMs = 0;
    lastSpeed = undefined;
    speedBatches.length = 0;
    firstDelta = lastDelta = wallStart = 0;
    lastTurnDurationMs = undefined;
    turnStartedAt = 0;
    turnEndedAt = 0;
    compactionTriggers.clear();
    if (!piVersion) {
      piVersion = await resolvePiVersion();
    }
    if (!fitLine) {
      fitLine = await resolveFitLine();
    }
    if (enabled) {
      attachFooter(ctx);
    }
  });

  pi.on("session_shutdown", () => {
    disposed = true;
    clearTimersAndSubs();
    activeCtx = null;
    activeTui = null;
    activeFooterData = null;
  });

  pi.on("agent_start", (_event: any, ctx: any) => {
    activeCtx = ctx;
    agentState = "working";
    activeToolCount = 0;
    // An unsettled run is being retried or continued: keep its start time.
    if (turnStartedAt === 0) {
      turnStartedAt = Date.now();
      wallStart = turnStartedAt;
    }
    turnEndedAt = 0;
    scheduleRender(0);
  });

  pi.on("agent_end", (_event: any, ctx: any) => {
    activeCtx = ctx;
    activeToolCount = 0;
    agentState = "idle";
    turnEndedAt = Date.now();
    llmCallStartedAt = 0;
    llmStreamStartedAt = 0;
    scheduleRender(0);
  });

  pi.on("agent_settled", (_event: any, ctx: any) => {
    activeCtx = ctx;
    agentState = "idle";
    finishRun();
    scheduleRender(0);
  });

  pi.on("turn_start", (_event: any, ctx: any) => {
    activeCtx = ctx;
    firstDelta = lastDelta = 0;
    llmCallStartedAt = Date.now();
    llmStreamStartedAt = 0;
    scheduleRender(DEBOUNCE_MS);
  });

  pi.on("turn_end", (_event: any, ctx: any) => {
    activeCtx = ctx;
    llmCallStartedAt = 0;
    llmStreamStartedAt = 0;
    scheduleRender(0);
  });

  // Excludes work Pi does between \`turn_start\` and the request, such as compaction.
  pi.on("before_provider_request", () => {
    if (llmCallStartedAt > 0 && llmStreamStartedAt === 0) {
      llmCallStartedAt = Date.now();
    }
  });

  pi.on("message_start", (event: any, ctx: any) => {
    activeCtx = ctx;
    if (event?.message?.role === "assistant") {
      firstDelta = lastDelta = 0;
      llmStreamStartedAt = Date.now();
      if (llmCallStartedAt === 0) {
        llmCallStartedAt = llmStreamStartedAt;
      }
    }
  });

  // Fires for every streamed delta: only act on state changes.
  pi.on("message_update", (event: any, ctx: any) => {
    const type = event?.assistantMessageEvent?.type;
    if (typeof type !== "string") return;
    // Track content even if a tool is running concurrently. Ignore lifecycle events.
    if (llmCallStartedAt > 0 && /^(text|thinking|toolcall)_delta$/.test(type) &&
        typeof event.assistantMessageEvent.delta === "string" && event.assistantMessageEvent.delta.length) {
      lastDelta = Date.now();
      if (!firstDelta) firstDelta = lastDelta;
    }
    if (activeToolCount > 0) return;
    const next =
      type === "thinking_start" || type === "thinking_delta"
        ? "thinking"
        : /^(?:thinking_end|text_|toolcall_)/.test(type)
          ? "working"
          : agentState;
    if (next === agentState) return;
    activeCtx = ctx;
    agentState = next;
    scheduleRender(DEBOUNCE_MS);
  });

  pi.on("message_end", (event: any, ctx: any) => {
    activeCtx = ctx;
    if (event?.message?.role === "assistant") {
      if (agentState === "thinking") {
        agentState = "working";
      }
      // An empty sample marks a completed message without measurable timing.
      lastSpeed = {};
      if (llmCallStartedAt > 0) {
        const now = Date.now();
        const requestMs = Math.max(0, now - llmCallStartedAt);
        const streamMs = llmStreamStartedAt > 0 ? now - llmStreamStartedAt : 0;
        totalApiDurationMs += requestMs;
        const usage = event.message.usage;
        if (usage && typeof usage === "object" && requestMs > 0) {
          const rate = (tokens: number, ms: number) => Math.round((tokens / (ms / 1000)) * 10) / 10;
          const out = asNum(usage.output);
          const inp = asNum(usage.input) + asNum(usage.cacheRead) + asNum(usage.cacheWrite);
          const tot = asNum(usage.totalTokens) || inp + out;
          // Output is generated while streaming; input is processed before the first token.
          const streamed = firstDelta > 0 && lastDelta > firstDelta && out > 1;
          const outMs = streamed ? lastDelta - firstDelta : streamMs > 0 ? streamMs : requestMs;
          if (out > 0) {
            speedBatches.push({
              input: inp, output: out, ms: outMs, apiMs: requestMs,
              wallMs: wallStart ? now - wallStart : requestMs, streamed, firstToken: streamed,
            });
            if (speedBatches.length > 128) speedBatches.shift();
          }
          lastSpeed = {
            ...(out > 0 ? { output_tok_per_sec: rate(streamed ? out - 1 : out, outMs) } : {}),
            ...(inp > 0 ? { input_tok_per_sec: rate(inp, requestMs) } : {}),
            ...(tot > 0 ? { total_tok_per_sec: rate(tot, requestMs) } : {}),
          };
        }
        wallStart = now;
        llmCallStartedAt = 0;
        llmStreamStartedAt = 0;
      }
      cachedStats = null;
      scheduleRender(0);
    }
  });

  pi.on("tool_execution_start", (_event: any, ctx: any) => {
    activeCtx = ctx;
    activeToolCount += 1;
    agentState = "tool_use";
    scheduleRender(DEBOUNCE_MS);
  });

  pi.on("tool_execution_end", (_event: any, ctx: any) => {
    activeCtx = ctx;
    activeToolCount = Math.max(0, activeToolCount - 1);
    agentState = activeToolCount > 0 ? "tool_use" : ctx?.isIdle?.() ? "idle" : "working";
    scheduleRender(DEBOUNCE_MS);
  });

  pi.on("ui_prompt_start", (_event: any, ctx: any) => {
    activeCtx = ctx;
    toolConfirmationPending = true;
    scheduleRender(0);
  });

  pi.on("ui_prompt_end", (_event: any, ctx: any) => {
    activeCtx = ctx;
    toolConfirmationPending = false;
    scheduleRender(0);
  });

  pi.on("session_compact", (event: any, ctx: any) => {
    activeCtx = ctx;
    const id = event?.compactionEntry?.id;
    if (typeof id === "string" && typeof event.reason === "string") {
      compactionTriggers.set(id, event.reason === "manual" ? "manual" : "auto");
    }
    cachedStats = null;
    scheduleRender(0);
  });

  for (const ev of [
    "model_select",
    "thinking_level_select",
    "session_tree",
    "session_info_changed",
  ]) {
    pi.on(ev, (_event: any, ctx: any) => {
      if (ev === "model_select" || ev === "session_tree") {
        speedBatches.length = 0;
        lastSpeed = {};
        wallStart = firstDelta = lastDelta = 0;
      }
      activeCtx = ctx;
      cachedStats = null;
      scheduleRender(0);
    });
  }

  pi.registerCommand("xstatusline", {
    description: "Toggle or refresh the xstatusline custom footer",
    handler: async (args: string, ctx: any) => {
      activeCtx = ctx;
      const arg = (args || "").trim().toLowerCase();
      if (arg === "refresh" || arg === "reload") {
        cachedStats = null;
        if (!enabled) {
          enabled = true;
          attachFooter(ctx);
        } else {
          scheduleRender(0);
        }
        ctx.ui?.notify?.("xstatusline refreshed", "info");
        return;
      }

      enabled = !enabled;
      if (enabled) {
        attachFooter(ctx);
        ctx.ui?.notify?.("xstatusline footer enabled", "info");
      } else {
        clearTimersAndSubs();
        ctx.ui?.setFooter?.(undefined);
        ctx.ui?.notify?.("Default Pi footer restored", "info");
      }
    },
  });
}
`;
}
