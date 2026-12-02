import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface JsonFileReadResult {
  filePath: string;
  exists: boolean;
  raw: string;
  data: Record<string, unknown>;
}

export interface JsonFileUpdateOptions {
  dryRun?: boolean;
  backup?: boolean;
  now?: Date;
}

export interface JsonFileUpdateResult {
  filePath: string;
  exists: boolean;
  changed: boolean;
  dryRun: boolean;
  beforeContent: string;
  afterContent: string;
  diff: string;
  backupPath?: string;
  data: Record<string, unknown>;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Deep structural equality check for JSON/TOML-compatible values.
 */
export function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) {
    return true;
  }
  if (typeof a !== typeof b || a === null || b === null) {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
      return false;
    }
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqual(a[i], b[i])) {
        return false;
      }
    }
    return true;
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) {
      return false;
    }
    for (const key of keysA) {
      if (!Object.prototype.hasOwnProperty.call(b, key)) {
        return false;
      }
      if (!deepEqual(a[key], b[key])) {
        return false;
      }
    }
    return true;
  }
  return false;
}

/**
 * Format timestamp as `YYYYMMDD-HHMMSS` for backup file suffixes.
 */
export function formatBackupTimestamp(date: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
    '-',
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds()),
  ].join('');
}

/**
 * Create a timestamped `.bak` copy of `filePath` if it exists.
 * Uses `COPYFILE_EXCL` in a retry loop to prevent concurrent overwrites.
 * Returns the backup path, or `undefined` if `filePath` does not exist.
 */
export function createBackupFile(filePath: string, now: Date = new Date()): string | undefined {
  if (!fs.existsSync(filePath)) {
    return undefined;
  }
  const timestamp = formatBackupTimestamp(now);
  let suffix = 0;
  for (;;) {
    const backupPath =
      suffix === 0 ? `${filePath}.${timestamp}.bak` : `${filePath}.${timestamp}-${suffix}.bak`;
    try {
      fs.copyFileSync(filePath, backupPath, fs.constants.COPYFILE_EXCL);
      return backupPath;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'EEXIST') {
        suffix += 1;
        continue;
      }
      throw error;
    }
  }
}

/**
 * Resolve a symlinked config path to its real target so atomic temp+rename writes
 * preserve dotfile-manager symlinks instead of replacing them with regular files.
 */
function resolveWriteTargetPath(filePath: string): string {
  try {
    const lstat = fs.lstatSync(filePath);
    if (lstat.isSymbolicLink()) {
      try {
        return fs.realpathSync(filePath);
      } catch {
        // Dangling symlink: resolve link destination relative to the symlink's parent directory.
        const linkTarget = fs.readlinkSync(filePath);
        return path.resolve(path.dirname(filePath), linkTarget);
      }
    }
  } catch {
    // Target does not exist yet.
  }
  return filePath;
}

/**
 * Atomically write UTF-8 text to `filePath` using a temp file + rename in the same directory.
 * Preserves symlinks (writing atomically to the resolved target) and existing file permissions.
 */
export function writeFileAtomic(filePath: string, content: string): void {
  const targetPath = resolveWriteTargetPath(filePath);
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });

  let existingMode: number | undefined;
  try {
    existingMode = fs.statSync(targetPath).mode;
  } catch {
    existingMode = undefined;
  }

  const randomSuffix = crypto.randomBytes(6).toString('hex');
  const tempPath = path.join(
    dir,
    `.${path.basename(targetPath)}.${process.pid}.${Date.now()}.${randomSuffix}.tmp`,
  );

  try {
    fs.writeFileSync(tempPath, content, {
      encoding: 'utf8',
      flag: 'wx',
      mode: existingMode !== undefined ? existingMode & 0o777 : 0o600,
    });
    if (existingMode !== undefined) {
      try {
        fs.chmodSync(tempPath, existingMode);
      } catch {
        // Ignore chmod errors on platforms/filesystems that do not support it.
      }
    }
    fs.renameSync(tempPath, targetPath);
  } catch (error) {
    try {
      if (fs.existsSync(tempPath)) {
        fs.unlinkSync(tempPath);
      }
    } catch {
      // Ignore cleanup errors.
    }
    throw error;
  }
}

interface DiffOp {
  type: 'equal' | 'delete' | 'insert';
  line: string;
}

function splitLinesForDiff(text: string): string[] {
  if (text.length === 0) {
    return [];
  }
  const normalized = text.replace(/\r\n/g, '\n');
  const trimmed = normalized.endsWith('\n') ? normalized.slice(0, -1) : normalized;
  return trimmed.split('\n');
}

function computeLineDiffOps(beforeLines: string[], afterLines: string[]): DiffOp[] {
  let prefix = 0;
  const minLen = Math.min(beforeLines.length, afterLines.length);
  while (prefix < minLen && beforeLines[prefix] === afterLines[prefix]) {
    prefix += 1;
  }

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    beforeLines[beforeLines.length - 1 - suffix] === afterLines[afterLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const ops: DiffOp[] = [];
  for (let i = 0; i < prefix; i += 1) {
    ops.push({ type: 'equal', line: beforeLines[i]! });
  }

  const midBefore = beforeLines.slice(prefix, beforeLines.length - suffix);
  const midAfter = afterLines.slice(prefix, afterLines.length - suffix);
  const m = midBefore.length;
  const n = midAfter.length;

  if (m === 0) {
    for (const line of midAfter) {
      ops.push({ type: 'insert', line });
    }
  } else if (n === 0) {
    for (const line of midBefore) {
      ops.push({ type: 'delete', line });
    }
  } else if (m * n > 2_000_000) {
    // Fallback for unusually huge files to keep memory/time bounded.
    for (const line of midBefore) {
      ops.push({ type: 'delete', line });
    }
    for (const line of midAfter) {
      ops.push({ type: 'insert', line });
    }
  } else {
    // Classic LCS dynamic programming table over trimmed middle slice.
    const width = n + 1;
    const dp = new Int32Array((m + 1) * width);

    for (let i = m - 1; i >= 0; i -= 1) {
      const rowOffset = i * width;
      const nextRowOffset = (i + 1) * width;
      const lineA = midBefore[i]!;
      for (let j = n - 1; j >= 0; j -= 1) {
        if (lineA === midAfter[j]!) {
          dp[rowOffset + j] = dp[nextRowOffset + j + 1]! + 1;
        } else {
          const down = dp[nextRowOffset + j]!;
          const right = dp[rowOffset + j + 1]!;
          dp[rowOffset + j] = down >= right ? down : right;
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midBefore[i] === midAfter[j]) {
        ops.push({ type: 'equal', line: midBefore[i]! });
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * width + j]! >= dp[i * width + (j + 1)]!) {
        ops.push({ type: 'delete', line: midBefore[i]! });
        i += 1;
      } else {
        ops.push({ type: 'insert', line: midAfter[j]! });
        j += 1;
      }
    }
    while (i < m) {
      ops.push({ type: 'delete', line: midBefore[i]! });
      i += 1;
    }
    while (j < n) {
      ops.push({ type: 'insert', line: midAfter[j]! });
      j += 1;
    }
  }

  for (let i = beforeLines.length - suffix; i < beforeLines.length; i += 1) {
    ops.push({ type: 'equal', line: beforeLines[i]! });
  }

  return ops;
}

/**
 * Format a standard unified diff between `before` and `after` for display in CLI `--dry-run`
 * and the TUI confirmation modal. Returns an empty string when there are no differences.
 */
export function formatUnifiedDiff(
  before: string,
  after: string,
  filePath: string,
  contextLines = 3,
): string {
  if (before === after) {
    return '';
  }

  const beforeLines = splitLinesForDiff(before);
  const afterLines = splitLinesForDiff(after);
  const ops = computeLineDiffOps(beforeLines, afterLines);

  const changeIndices: number[] = [];
  for (let i = 0; i < ops.length; i += 1) {
    if (ops[i]!.type !== 'equal') {
      changeIndices.push(i);
    }
  }
  if (changeIndices.length === 0) {
    return '';
  }

  // Group nearby changes into hunks with surrounding context lines.
  const hunks: Array<{ start: number; end: number }> = [];
  let hunkStart = Math.max(0, changeIndices[0]! - contextLines);
  let hunkEnd = Math.min(ops.length, changeIndices[0]! + contextLines + 1);

  for (let idx = 1; idx < changeIndices.length; idx += 1) {
    const pos = changeIndices[idx]!;
    const nextStart = Math.max(0, pos - contextLines);
    const nextEnd = Math.min(ops.length, pos + contextLines + 1);
    if (nextStart <= hunkEnd) {
      hunkEnd = Math.max(hunkEnd, nextEnd);
    } else {
      hunks.push({ start: hunkStart, end: hunkEnd });
      hunkStart = nextStart;
      hunkEnd = nextEnd;
    }
  }
  hunks.push({ start: hunkStart, end: hunkEnd });

  // Precompute 1-based line numbers before each op.
  const oldLineBefore = new Array<number>(ops.length + 1);
  const newLineBefore = new Array<number>(ops.length + 1);
  let oldLine = 1;
  let newLine = 1;
  for (let i = 0; i < ops.length; i += 1) {
    oldLineBefore[i] = oldLine;
    newLineBefore[i] = newLine;
    const op = ops[i]!;
    if (op.type !== 'insert') oldLine += 1;
    if (op.type !== 'delete') newLine += 1;
  }
  oldLineBefore[ops.length] = oldLine;
  newLineBefore[ops.length] = newLine;

  const out: string[] = [
    `--- ${beforeLines.length === 0 ? '/dev/null' : filePath}`,
    `+++ ${afterLines.length === 0 ? '/dev/null' : filePath}`,
  ];

  for (const hunk of hunks) {
    let oldCount = 0;
    let newCount = 0;
    const body: string[] = [];

    for (let i = hunk.start; i < hunk.end; i += 1) {
      const op = ops[i]!;
      if (op.type === 'equal') {
        oldCount += 1;
        newCount += 1;
        body.push(` ${op.line}`);
      } else if (op.type === 'delete') {
        oldCount += 1;
        body.push(`-${op.line}`);
      } else {
        newCount += 1;
        body.push(`+${op.line}`);
      }
    }

    const oldStart =
      oldCount === 0 ? Math.max(0, oldLineBefore[hunk.start]! - 1) : oldLineBefore[hunk.start]!;
    const newStart =
      newCount === 0 ? Math.max(0, newLineBefore[hunk.start]! - 1) : newLineBefore[hunk.start]!;
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    out.push(...body);
  }

  return `${out.join('\n')}\n`;
}

/**
 * Safely read and parse a JSON object file from disk.
 * Missing or blank files return an empty object `{}`.
 */
export function readJsonFile(filePath: string): JsonFileReadResult {
  if (!fs.existsSync(filePath)) {
    return {
      filePath,
      exists: false,
      raw: '',
      data: {},
    };
  }

  const raw = fs.readFileSync(filePath, 'utf8');
  if (raw.trim().length === 0) {
    return {
      filePath,
      exists: true,
      raw,
      data: {},
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid JSON in ${filePath}: ${msg}`, { cause: error });
  }

  if (!isPlainObject(parsed)) {
    throw new Error(`Expected a top-level JSON object in ${filePath}.`);
  }

  return {
    filePath,
    exists: true,
    raw,
    data: parsed,
  };
}

/**
 * Serialize a JSON object with 2-space indentation and trailing newline.
 */
export function formatJson(data: Record<string, unknown>): string {
  return `${JSON.stringify(data, null, 2)}\n`;
}

/**
 * Safely update a JSON object file with 2-space indentation, trailing newline,
 * unified diff generation, optional timestamped `.bak` backup, and atomic write.
 */
export function updateJsonFile(
  filePath: string,
  updater: (draft: Record<string, unknown>) => Record<string, unknown> | void,
  options: JsonFileUpdateOptions = {},
): JsonFileUpdateResult {
  const dryRun = options.dryRun ?? false;
  const shouldBackup = options.backup ?? true;
  const readResult = readJsonFile(filePath);
  const draft = structuredClone(readResult.data);
  const returned = updater(draft);
  const nextData = returned !== undefined ? returned : draft;

  if (!isPlainObject(nextData)) {
    throw new Error(`JSON updater for ${filePath} must produce a plain object.`);
  }

  const unchanged = readResult.exists && deepEqual(readResult.data, nextData);
  const beforeContent = readResult.raw;
  const afterContent = unchanged ? beforeContent : formatJson(nextData);

  // Verify produced JSON parses cleanly before touching disk.
  if (!unchanged) {
    JSON.parse(afterContent);
  }

  const changed = !unchanged;
  const diff = changed ? formatUnifiedDiff(beforeContent, afterContent, filePath) : '';

  let backupPath: string | undefined;
  if (changed && !dryRun) {
    if (readResult.exists && shouldBackup) {
      backupPath = createBackupFile(filePath, options.now);
    }
    writeFileAtomic(filePath, afterContent);
  }

  return {
    filePath,
    exists: readResult.exists,
    changed,
    dryRun,
    beforeContent,
    afterContent,
    diff,
    backupPath,
    data: nextData,
  };
}
