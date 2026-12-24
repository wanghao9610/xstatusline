import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  asNonNegNumber,
  asString,
  getTokenCacheSemantics,
  isRecord,
  setTokenCacheSemantics,
} from '../adapters/shared.js';
import { expandHome } from '../config/defaults.js';
import type { NormalizedStatusContext } from '../core/types.js';
import { readCache, writeCache } from './cache.js';

/**
 * Codex child threads (guardian approval reviews, multi-agent `spawn_agent` workers) run as
 * separate rollouts whose `session_meta.parent_thread_id` names the parent, and the parent's
 * `thread.usage.total` covers only its own calls. This enricher adds every descendant thread's own
 * usage to the parent's session token totals.
 */

const PARENT_INDEX_NAMESPACE = 'codex-rollout-parents';
const PARENT_INDEX_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const CHILD_USAGE_NAMESPACE = 'codex-child-usage';
const CHILD_USAGE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const CHILD_USAGE_CACHE_VERSION = 1;
const THREAD_COMPACTIONS_NAMESPACE = 'codex-thread-compactions';
const THREAD_COMPACTIONS_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const THREAD_COMPACTIONS_CACHE_VERSION = 1;
const MAX_ROLLOUT_COMPACTION_DELTA_BYTES = 128 * 1024 * 1024;
const CONTEXT_COMPACTED_NEEDLE = Buffer.from('"context_compacted"');
const FIRST_LINE_MAX_BYTES = 1024 * 1024;
const READ_CHUNK_BYTES = 256 * 1024;
const MAX_CHILD_FILE_BYTES = 64 * 1024 * 1024;
const MAX_DESCENDANT_DEPTH = 4;
const MAX_CHILDREN = 256;
const DEFAULT_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const ROLLOUT_NAME_RE = /^rollout-.*\.jsonl$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface CodexSubagentEnrichOptions {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  cacheDir?: string;
  now?: number;
}

export interface CodexRolloutCompactionEnrichOptions extends CodexSubagentEnrichOptions {
  /**
   * Optional soft timeout (ms) for rollout compaction scanning in long-lived MCP daemons.
   * When exceeded, returns `status` immediately while letting the scan finish warming the
   * disk cache in the background for the next poll.
   */
  softTimeoutMs?: number;
}

interface ThreadCompactionsCacheEntry {
  version: number;
  filePath: string;
  size: number;
  mtimeMs: number;
  offset: number;
  compactionCount: number;
  trailingCompactions?: number;
}

const inFlightCompactionScans = new Map<string, Promise<number | undefined>>();

interface UsageFields {
  input: number;
  output: number;
}

interface ParentIndexEntry {
  /** Thread id from `session_meta.payload.id`. */
  i: string;
  /** `session_meta.payload.parent_thread_id`, or `''` for top-level threads. */
  p: string;
}

interface ChildUsageCacheEntry {
  version: number;
  size: number;
  mtimeMs: number;
  offset: number;
  startOrdinal?: number;
  inherited?: UsageFields;
  final?: UsageFields;
}

function resolveCodexHome(options?: CodexSubagentEnrichOptions): string {
  const env = options?.env ?? process.env;
  const home = options?.homeDir ?? env.HOME?.trim() ?? os.homedir();
  const override = env.CODEX_HOME?.trim();
  return override ? path.resolve(expandHome(override, home)) : path.join(home, '.codex');
}

/** UUIDv7 thread ids embed their creation time (ms) in the first 48 bits. */
export function uuidV7TimestampMs(id: string): number | undefined {
  if (!UUID_RE.test(id) || id[14] !== '7') {
    return undefined;
  }
  const ms = Number.parseInt(id.replace(/-/g, '').slice(0, 12), 16);
  return Number.isFinite(ms) && ms > 0 ? ms : undefined;
}

function rolloutIdFromName(name: string): string | undefined {
  const match = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i.exec(
    name,
  );
  return match?.[1];
}

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

/** Codex shards rollouts by local date: `sessions/YYYY/MM/DD`. */
async function listCandidateRollouts(
  codexHome: string,
  sinceMs: number,
  now: number,
): Promise<string[]> {
  const dirs: string[] = [];
  const end = new Date(now + DAY_MS);
  for (let t = sinceMs - DAY_MS; t <= end.getTime(); t += DAY_MS) {
    const d = new Date(t);
    dirs.push(
      path.join(
        codexHome,
        'sessions',
        String(d.getFullYear()),
        pad2(d.getMonth() + 1),
        pad2(d.getDate()),
      ),
    );
  }
  dirs.push(path.join(codexHome, 'archived_sessions'));
  const files: string[] = [];
  for (const dir of [...new Set(dirs)]) {
    try {
      for (const name of await fs.readdir(dir)) {
        if (!ROLLOUT_NAME_RE.test(name)) {
          continue;
        }
        // Children are created after their parent, and their UUIDv7 ids say when.
        const createdMs = uuidV7TimestampMs(rolloutIdFromName(name) ?? '');
        if (createdMs !== undefined && createdMs < sinceMs - 60_000) {
          continue;
        }
        files.push(path.join(dir, name));
      }
    } catch {
      // Missing day directory.
    }
  }
  return files.sort();
}

async function readFirstLine(filePath: string): Promise<string | undefined> {
  const handle = await fs.open(filePath, 'r');
  try {
    const parts: Buffer[] = [];
    let total = 0;
    while (total < FIRST_LINE_MAX_BYTES) {
      const buf = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, FIRST_LINE_MAX_BYTES - total));
      const { bytesRead } = await handle.read(buf, 0, buf.length, total);
      if (bytesRead <= 0) {
        break;
      }
      const nl = buf.subarray(0, bytesRead).indexOf(0x0a);
      if (nl !== -1) {
        parts.push(buf.subarray(0, nl));
        return Buffer.concat(parts).toString('utf8');
      }
      parts.push(buf.subarray(0, bytesRead));
      total += bytesRead;
    }
    return undefined;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

async function readParentEntry(filePath: string): Promise<ParentIndexEntry | undefined> {
  const line = await readFirstLine(filePath);
  if (!line) {
    return undefined;
  }
  try {
    const record: unknown = JSON.parse(line);
    if (!isRecord(record) || record.type !== 'session_meta' || !isRecord(record.payload)) {
      return { i: '', p: '' };
    }
    return {
      i: asString(record.payload.id) ?? '',
      p: asString(record.payload.parent_thread_id) ?? '',
    };
  } catch {
    return undefined;
  }
}

function parseUsageFields(raw: unknown): UsageFields | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  const input = asNonNegNumber(raw.input_tokens);
  const output = asNonNegNumber(raw.output_tokens);
  if (input === undefined && output === undefined) {
    return undefined;
  }
  return { input: input ?? 0, output: output ?? 0 };
}

/**
 * A child's own usage: its final cumulative `total_token_usage` minus the last total it inherited.
 * Forked children (guardian reviews resuming a previous review) copy the earlier thread's history,
 * including its `token_count` events, ahead of `session_meta.subagent_history_start_ordinal`.
 * Scans incrementally from the last complete line, as rollouts are append-only.
 */
async function readChildOwnUsage(
  filePath: string,
  cacheOpts: { cacheDir?: string; now: number },
): Promise<UsageFields | undefined> {
  const handle = await fs.open(filePath, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_CHILD_FILE_BYTES) {
      return undefined;
    }
    const cached = readCache<ChildUsageCacheEntry>(
      CHILD_USAGE_NAMESPACE,
      filePath,
      CHILD_USAGE_TTL_MS,
      cacheOpts,
    );
    let state: ChildUsageCacheEntry =
      cached &&
      cached.version === CHILD_USAGE_CACHE_VERSION &&
      Number.isInteger(cached.offset) &&
      cached.offset > 0 &&
      cached.offset <= stat.size
        ? cached
        : { version: CHILD_USAGE_CACHE_VERSION, size: 0, mtimeMs: 0, offset: 0 };
    const unchanged = state.size === stat.size && state.mtimeMs === stat.mtimeMs;

    if (!unchanged) {
      let readPos = state.offset;
      let carry = Buffer.alloc(0);
      while (readPos < stat.size) {
        const buf = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, stat.size - readPos));
        const { bytesRead } = await handle.read(buf, 0, buf.length, readPos);
        if (bytesRead <= 0) {
          break;
        }
        const chunk =
          carry.length > 0
            ? Buffer.concat([carry, buf.subarray(0, bytesRead)])
            : buf.subarray(0, bytesRead);
        const chunkStart = readPos - carry.length;
        let cursor = 0;
        for (;;) {
          const nl = chunk.indexOf(0x0a, cursor);
          if (nl === -1) {
            break;
          }
          applyRolloutLine(chunk.subarray(cursor, nl), state);
          cursor = nl + 1;
          state = { ...state, offset: chunkStart + cursor };
        }
        carry = Buffer.from(chunk.subarray(cursor));
        readPos += bytesRead;
      }
      state = { ...state, size: stat.size, mtimeMs: stat.mtimeMs };
      writeCache(CHILD_USAGE_NAMESPACE, filePath, state, CHILD_USAGE_TTL_MS, cacheOpts);
    }

    if (!state.final) {
      return undefined;
    }
    const inherited = state.inherited ?? { input: 0, output: 0 };
    return {
      input: Math.max(0, state.final.input - inherited.input),
      output: Math.max(0, state.final.output - inherited.output),
    };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

function applyRolloutLine(lineBuf: Buffer, state: ChildUsageCacheEntry): void {
  if (lineBuf.length < 2) {
    return;
  }
  const isMeta = state.offset === 0 && state.startOrdinal === undefined;
  if (!isMeta && lineBuf.indexOf('"token_count"') === -1) {
    return;
  }
  let record: unknown;
  try {
    record = JSON.parse(lineBuf.toString('utf8'));
  } catch {
    return;
  }
  if (!isRecord(record) || !isRecord(record.payload)) {
    return;
  }
  const payload = record.payload;
  if (record.type === 'session_meta') {
    state.startOrdinal = asNonNegNumber(payload.subagent_history_start_ordinal) ?? 0;
    return;
  }
  if (record.type !== 'event_msg' || payload.type !== 'token_count' || !isRecord(payload.info)) {
    return;
  }
  const total = parseUsageFields(payload.info.total_token_usage);
  if (!total) {
    return;
  }
  const ordinal = asNonNegNumber(record.ordinal);
  if (ordinal !== undefined && ordinal < (state.startOrdinal ?? 0)) {
    state.inherited = total;
  } else {
    state.final = total;
  }
}

/**
 * Add descendant Codex thread usage (cache-inclusive input + output) to the parent's session
 * totals. Cache read/write volumes stay the parent's own. A thread id that matches no rollout's
 * `parent_thread_id` is a silent no-op.
 */
export async function enrichCodexSubagentTokens(
  status: NormalizedStatusContext,
  options?: CodexSubagentEnrichOptions,
): Promise<NormalizedStatusContext> {
  const threadId = status.session.id?.trim();
  const tokens = status.tokens;
  if (
    status.harness.id !== 'codex' ||
    !threadId ||
    !UUID_RE.test(threadId) ||
    !tokens ||
    getTokenCacheSemantics(tokens)?.totalsScope !== 'session'
  ) {
    return status;
  }

  try {
    const now = options?.now ?? Date.now();
    const cacheOpts = { cacheDir: options?.cacheDir, now };
    const codexHome = resolveCodexHome(options);
    const sinceMs = uuidV7TimestampMs(threadId) ?? now - DEFAULT_LOOKBACK_MS;
    const files = await listCandidateRollouts(codexHome, sinceMs, now);

    const cachedIndex =
      readCache<Record<string, ParentIndexEntry>>(
        PARENT_INDEX_NAMESPACE,
        codexHome,
        PARENT_INDEX_TTL_MS,
        cacheOpts,
      ) ?? {};
    const index: Record<string, ParentIndexEntry> = {};
    let indexChanged = false;
    for (const file of files) {
      const prev = cachedIndex[file];
      if (prev && typeof prev.i === 'string' && typeof prev.p === 'string') {
        index[file] = prev;
        continue;
      }
      const entry = await readParentEntry(file).catch(() => undefined);
      if (entry) {
        index[file] = entry;
        indexChanged = true;
      }
    }
    if (indexChanged) {
      // Keep entries outside the scanned window so other threads' lookups stay warm.
      writeCache(
        PARENT_INDEX_NAMESPACE,
        codexHome,
        { ...cachedIndex, ...index },
        PARENT_INDEX_TTL_MS,
        cacheOpts,
      );
    }

    const childFiles: string[] = [];
    const visited = new Set<string>([threadId]);
    let frontier = new Set<string>([threadId]);
    for (let depth = 0; depth < MAX_DESCENDANT_DEPTH && frontier.size > 0; depth += 1) {
      const next = new Set<string>();
      for (const [file, entry] of Object.entries(index)) {
        if (entry.p && frontier.has(entry.p) && entry.i && !visited.has(entry.i)) {
          visited.add(entry.i);
          next.add(entry.i);
          childFiles.push(file);
        }
      }
      frontier = next;
    }
    if (childFiles.length === 0) {
      return status;
    }

    let addInput = 0;
    let addOutput = 0;
    for (const file of childFiles.slice(0, MAX_CHILDREN)) {
      const own = await readChildOwnUsage(file, cacheOpts).catch(() => undefined);
      if (own) {
        addInput += own.input;
        addOutput += own.output;
      }
    }
    if (addInput === 0 && addOutput === 0) {
      return status;
    }

    const input = (tokens.input ?? 0) + addInput;
    const output = (tokens.output ?? 0) + addOutput;
    const baseTotal = tokens.total ?? (tokens.input ?? 0) + (tokens.output ?? 0);
    const nextTokens = {
      ...tokens,
      input,
      output,
      total: baseTotal + addInput + addOutput,
    };
    // Descendant rollouts add input/output only. The cache counters still
    // describe this thread, so retain their original denominator for cache-io.
    const semantics = getTokenCacheSemantics(tokens);
    setTokenCacheSemantics(nextTokens, {
      ...semantics,
      ...(semantics?.cacheScope === 'session' && tokens.input !== undefined
        ? { sessionCacheTotalInput: semantics.sessionCacheTotalInput ?? tokens.input }
        : {}),
    });
    return { ...status, tokens: nextTokens };
  } catch {
    return status;
  }
}

export async function resolveThreadRollout(threadId: string, options: CodexSubagentEnrichOptions) {
  if (!UUID_RE.test(threadId)) return undefined;
  return findThreadRolloutFile(resolveCodexHome(options), threadId, options.now ?? Date.now());
}

async function findThreadRolloutFile(
  codexHome: string,
  threadId: string,
  now: number,
): Promise<string | undefined> {
  const targetId = threadId.toLowerCase();
  const createdMs = uuidV7TimestampMs(threadId);
  const dirs: string[] = [];

  if (createdMs !== undefined) {
    for (const t of [createdMs - DAY_MS, createdMs, createdMs + DAY_MS]) {
      const d = new Date(t);
      dirs.push(
        path.join(
          codexHome,
          'sessions',
          String(d.getFullYear()),
          pad2(d.getMonth() + 1),
          pad2(d.getDate()),
        ),
      );
    }
  } else {
    const end = new Date(now + DAY_MS);
    for (let t = now - DEFAULT_LOOKBACK_MS - DAY_MS; t <= end.getTime(); t += DAY_MS) {
      const d = new Date(t);
      dirs.push(
        path.join(
          codexHome,
          'sessions',
          String(d.getFullYear()),
          pad2(d.getMonth() + 1),
          pad2(d.getDate()),
        ),
      );
    }
  }
  dirs.push(path.join(codexHome, 'archived_sessions'));

  for (const dir of [...new Set(dirs)]) {
    try {
      for (const name of await fs.readdir(dir)) {
        if (!ROLLOUT_NAME_RE.test(name)) {
          continue;
        }
        if (rolloutIdFromName(name)?.toLowerCase() === targetId) {
          return path.join(dir, name);
        }
      }
    } catch {
      // Missing day directory.
    }
  }

  return undefined;
}

function isCodexContextCompactedLine(lineBuf: Buffer): boolean {
  if (lineBuf.length < 2 || lineBuf.indexOf(CONTEXT_COMPACTED_NEEDLE) === -1) {
    return false;
  }
  let record: unknown;
  try {
    record = JSON.parse(lineBuf.toString('utf8'));
  } catch {
    return false;
  }
  return (
    isRecord(record) &&
    record.type === 'event_msg' &&
    isRecord(record.payload) &&
    record.payload.type === 'context_compacted'
  );
}

async function scanThreadRolloutCompactions(
  codexHome: string,
  threadId: string,
  cacheOpts: { cacheDir?: string; now: number },
): Promise<number | undefined> {
  const cacheKey = `${codexHome}\0${threadId.toLowerCase()}`;
  const cached = readCache<ThreadCompactionsCacheEntry>(
    THREAD_COMPACTIONS_NAMESPACE,
    cacheKey,
    THREAD_COMPACTIONS_TTL_MS,
    cacheOpts,
  );
  const validCached =
    cached &&
    cached.version === THREAD_COMPACTIONS_CACHE_VERSION &&
    typeof cached.filePath === 'string' &&
    cached.filePath.length > 0 &&
    Number.isInteger(cached.offset) &&
    cached.offset >= 0 &&
    Number.isInteger(cached.compactionCount) &&
    cached.compactionCount >= 0
      ? cached
      : undefined;

  let filePath = validCached?.filePath;
  let cachedStat: Awaited<ReturnType<typeof fs.stat>> | undefined;
  if (filePath) {
    try {
      const s = await fs.stat(filePath);
      if (s.isFile()) {
        cachedStat = s;
      } else {
        filePath = undefined;
      }
    } catch {
      filePath = undefined;
    }
  }

  if (!filePath) {
    filePath = await findThreadRolloutFile(codexHome, threadId, cacheOpts.now);
    if (!filePath) {
      return undefined;
    }
  }

  // Fast path: unchanged file on cached path -> zero opens or reads.
  if (
    validCached &&
    validCached.filePath === filePath &&
    cachedStat &&
    cachedStat.size === validCached.size &&
    cachedStat.mtimeMs === validCached.mtimeMs
  ) {
    return validCached.compactionCount + (validCached.trailingCompactions ?? 0);
  }

  const handle = await fs.open(filePath, 'r');
  try {
    const fileStat = await handle.stat();
    if (!fileStat.isFile() || fileStat.size <= 0) {
      return undefined;
    }

    const canResume =
      validCached !== undefined &&
      validCached.filePath === filePath &&
      validCached.offset <= fileStat.size &&
      (fileStat.size > validCached.size ||
        (fileStat.size === validCached.size && fileStat.mtimeMs === validCached.mtimeMs));

    if (
      canResume &&
      fileStat.size === validCached.size &&
      fileStat.mtimeMs === validCached.mtimeMs
    ) {
      return validCached.compactionCount + (validCached.trailingCompactions ?? 0);
    }

    let offset = canResume ? validCached.offset : 0;
    let compactionCount = canResume ? validCached.compactionCount : 0;

    if (fileStat.size - offset > MAX_ROLLOUT_COMPACTION_DELTA_BYTES) {
      return compactionCount > 0 ? compactionCount : undefined;
    }

    let readPos = offset;
    let carry = Buffer.alloc(0);
    while (readPos < fileStat.size) {
      const buf = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, fileStat.size - readPos));
      const { bytesRead } = await handle.read(buf, 0, buf.length, readPos);
      if (bytesRead <= 0) {
        break;
      }
      const chunk =
        carry.length > 0
          ? Buffer.concat([carry, buf.subarray(0, bytesRead)])
          : buf.subarray(0, bytesRead);
      const chunkStart = readPos - carry.length;
      let cursor = 0;
      for (;;) {
        const nl = chunk.indexOf(0x0a, cursor);
        if (nl === -1) {
          break;
        }
        if (isCodexContextCompactedLine(chunk.subarray(cursor, nl))) {
          compactionCount += 1;
        }
        cursor = nl + 1;
        offset = chunkStart + cursor;
      }
      carry = Buffer.from(chunk.subarray(cursor));
      readPos += bytesRead;
    }

    const trailingCompactions = carry.length > 0 && isCodexContextCompactedLine(carry) ? 1 : 0;

    writeCache<ThreadCompactionsCacheEntry>(
      THREAD_COMPACTIONS_NAMESPACE,
      cacheKey,
      {
        version: THREAD_COMPACTIONS_CACHE_VERSION,
        filePath,
        size: fileStat.size,
        mtimeMs: fileStat.mtimeMs,
        offset,
        compactionCount,
        ...(trailingCompactions > 0 ? { trailingCompactions } : {}),
      },
      THREAD_COMPACTIONS_TTL_MS,
      cacheOpts,
    );

    return compactionCount + trailingCompactions;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/**
 * Incrementally scan the active Codex thread's rollout JSONL for explicit
 * `event_msg` (`payload.type === 'context_compacted'`) records and merge the count into
 * `status.session.compactionCount` (taking `Math.max` with any live tracker count so
 * resumed sessions recover prior compactions without double-counting live drops).
 */
export async function enrichCodexRolloutCompactions(
  status: NormalizedStatusContext,
  options?: CodexRolloutCompactionEnrichOptions,
): Promise<NormalizedStatusContext> {
  const threadId = status.session.id?.trim();
  if (status.harness.id !== 'codex' || !threadId || !UUID_RE.test(threadId)) {
    return status;
  }

  try {
    const now = options?.now ?? Date.now();
    const cacheOpts = { cacheDir: options?.cacheDir, now };
    const codexHome = resolveCodexHome(options);
    const scanKey = `${options?.cacheDir ?? ''}\0${codexHome}\0${threadId.toLowerCase()}`;

    let scanPromise = inFlightCompactionScans.get(scanKey);
    if (!scanPromise) {
      scanPromise = scanThreadRolloutCompactions(codexHome, threadId, cacheOpts)
        .catch(() => undefined)
        .finally(() => {
          if (inFlightCompactionScans.get(scanKey) === scanPromise) {
            inFlightCompactionScans.delete(scanKey);
          }
        });
      inFlightCompactionScans.set(scanKey, scanPromise);
    }

    let rolloutCount: number | undefined;
    const softTimeoutMs = options?.softTimeoutMs;
    if (softTimeoutMs !== undefined && Number.isFinite(softTimeoutMs)) {
      if (softTimeoutMs <= 0) {
        return status;
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const timeoutPromise = new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), softTimeoutMs);
          timer.unref?.();
        });
        rolloutCount = await Promise.race([scanPromise, timeoutPromise]);
      } finally {
        if (timer !== undefined) {
          clearTimeout(timer);
        }
      }
    } else {
      rolloutCount = await scanPromise;
    }

    if (rolloutCount === undefined || rolloutCount <= 0) {
      return status;
    }

    const existing =
      typeof status.session.compactionCount === 'number' &&
      Number.isFinite(status.session.compactionCount) &&
      status.session.compactionCount >= 0
        ? Math.floor(status.session.compactionCount)
        : 0;
    const merged = Math.max(existing, rolloutCount);
    if (merged === status.session.compactionCount) {
      return status;
    }

    return {
      ...status,
      session: {
        ...status.session,
        compactionCount: merged,
      },
    };
  } catch {
    return status;
  }
}
