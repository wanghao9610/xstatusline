/**
 * Surgical, comment-preserving TOML editor for host CLI config files (`~/.grok/config.toml`,
 * `~/.codex/config.toml`).
 *
 * Design invariant: Instead of re-serializing the entire TOML AST (which strips comments,
 * formatting, and key ordering), this module locates table headers and key/value spans via
 * a lightweight TOML-aware line scanner (handling multiline strings, arrays, inline tables,
 * quoted keys, and dotted keys) and validates EVERY edit with `smol-toml.parse()` before
 * returning or writing to disk.
 */
import fs from 'node:fs';
import { parse as smolTomlParse } from 'smol-toml';
import {
  createBackupFile,
  deepEqual,
  formatUnifiedDiff,
  isPlainObject,
  writeFileAtomic,
} from './json-editor.js';

export type TomlEditableValue =
  string | number | boolean | TomlEditableValue[] | { [key: string]: TomlEditableValue };

export interface TomlFileReadResult {
  filePath: string;
  exists: boolean;
  raw: string;
  parsed: Record<string, unknown>;
}

export interface TomlFileUpdateOptions {
  dryRun?: boolean;
  backup?: boolean;
  now?: Date;
}

export interface TomlFileUpdateResult {
  filePath: string;
  exists: boolean;
  changed: boolean;
  dryRun: boolean;
  beforeContent: string;
  afterContent: string;
  diff: string;
  backupPath?: string;
  parsed: Record<string, unknown>;
}

interface TomlKeyEntry {
  keyPath: string[];
  startLine: number;
  endLine: number;
  trailingComment: string;
  indent: string;
}

interface TomlSectionSpan {
  path: string[];
  isArrayTable: boolean;
  headerLine: number;
  bodyStart: number;
  endLine: number;
  entries: TomlKeyEntry[];
}

interface ParsedDocument {
  lines: string[];
  sections: TomlSectionSpan[];
}

/**
 * Parse TOML content using `smol-toml`. Blank content yields `{}`.
 */
export function parseToml(content: string): Record<string, unknown> {
  if (content.trim().length === 0) {
    return {};
  }
  const parsed = smolTomlParse(content);
  return parsed as Record<string, unknown>;
}

/**
 * Validate TOML syntax with `smol-toml` and return the parsed object.
 */
export function validateToml(content: string, label = 'TOML document'): Record<string, unknown> {
  try {
    return parseToml(content);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid TOML in ${label}: ${msg}`, { cause: error });
  }
}

/**
 * Traverse a parsed TOML object along `keyPath` and return the value if present.
 */
export function getTomlValue(parsed: Record<string, unknown>, keyPath: readonly string[]): unknown {
  let current: unknown = parsed;
  for (const segment of keyPath) {
    if (!isPlainObject(current) || !Object.prototype.hasOwnProperty.call(current, segment)) {
      return undefined;
    }
    current = current[segment];
  }
  return current;
}

/**
 * Traverse a parsed TOML object along `sectionPath` and return the table object if present.
 */
export function getTomlSection(
  parsed: Record<string, unknown>,
  sectionPath: readonly string[],
): Record<string, unknown> | undefined {
  const value = getTomlValue(parsed, sectionPath);
  return isPlainObject(value) ? value : undefined;
}

function pathsEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function pathStartsWith(full: readonly string[], prefix: readonly string[]): boolean {
  if (full.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i += 1) {
    if (full[i] !== prefix[i]) return false;
  }
  return true;
}

/**
 * Format a TOML basic string with proper escaping.
 */
export function formatTomlString(value: string): string {
  let escaped = '';
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i]!;
    const code = value.charCodeAt(i);
    if (ch === '\\') {
      escaped += '\\\\';
    } else if (ch === '"') {
      escaped += '\\"';
    } else if (ch === '\b') {
      escaped += '\\b';
    } else if (ch === '\t') {
      escaped += '\\t';
    } else if (ch === '\n') {
      escaped += '\\n';
    } else if (ch === '\f') {
      escaped += '\\f';
    } else if (ch === '\r') {
      escaped += '\\r';
    } else if (code < 0x20 || code === 0x7f) {
      escaped += `\\u${code.toString(16).padStart(4, '0')}`;
    } else {
      escaped += ch;
    }
  }
  return `"${escaped}"`;
}

/**
 * Format a single TOML key segment (bare key when safe, otherwise quoted).
 */
export function formatTomlKeySegment(segment: string): string {
  return /^[A-Za-z0-9_-]+$/.test(segment) ? segment : formatTomlString(segment);
}

/**
 * Format a dotted TOML key or table path.
 */
export function formatTomlPath(segments: readonly string[]): string {
  return segments.map(formatTomlKeySegment).join('.');
}

/**
 * Serialize a primitive, array, or inline table value into valid TOML syntax.
 */
export function formatTomlValue(value: TomlEditableValue): string {
  if (typeof value === 'string') {
    return formatTomlString(value);
  }
  if (typeof value === 'boolean') {
    return value ? 'true' : 'false';
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error(`Cannot serialize non-finite TOML number: ${value}`);
    }
    return String(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => formatTomlValue(item)).join(', ')}]`;
  }
  if (isPlainObject(value)) {
    const pairs = Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => `${formatTomlKeySegment(k)} = ${formatTomlValue(v as TomlEditableValue)}`);
    return pairs.length === 0 ? '{}' : `{ ${pairs.join(', ')} }`;
  }
  throw new Error(`Unsupported TOML value type: ${typeof value}`);
}

function unescapeBasicString(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    const next = raw[i + 1];
    if (next === undefined) {
      out += '\\';
      break;
    }
    i += 1;
    switch (next) {
      case 'b':
        out += '\b';
        break;
      case 't':
        out += '\t';
        break;
      case 'n':
        out += '\n';
        break;
      case 'f':
        out += '\f';
        break;
      case 'r':
        out += '\r';
        break;
      case '"':
        out += '"';
        break;
      case '\\':
        out += '\\';
        break;
      case 'u': {
        const hex = raw.slice(i + 1, i + 5);
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          out += String.fromCodePoint(parseInt(hex, 16));
          i += 4;
        }
        break;
      }
      case 'U': {
        const hex = raw.slice(i + 1, i + 9);
        if (/^[0-9a-fA-F]{8}$/.test(hex)) {
          out += String.fromCodePoint(parseInt(hex, 16));
          i += 8;
        }
        break;
      }
      default:
        out += next;
        break;
    }
  }
  return out;
}

/**
 * Parse a TOML dotted key starting at `startIndex`, stopping at `stopChars`.
 * Returns parsed key segments and the index immediately after the key (trimmed).
 */
function parseKeyPathAt(
  line: string,
  startIndex: number,
  stopChars: string,
): { segments: string[]; nextIndex: number } | null {
  const segments: string[] = [];
  let i = startIndex;
  const len = line.length;

  const skipWs = () => {
    while (i < len && (line[i] === ' ' || line[i] === '\t')) {
      i += 1;
    }
  };

  while (i < len) {
    skipWs();
    if (i >= len) return null;

    const ch = line[i]!;
    if (ch === '"') {
      i += 1;
      let buf = '';
      let closed = false;
      while (i < len) {
        const c = line[i]!;
        if (c === '\\' && i + 1 < len) {
          buf += c + line[i + 1]!;
          i += 2;
          continue;
        }
        if (c === '"') {
          i += 1;
          closed = true;
          break;
        }
        buf += c;
        i += 1;
      }
      if (!closed) return null;
      segments.push(unescapeBasicString(buf));
    } else if (ch === "'") {
      i += 1;
      const start = i;
      while (i < len && line[i] !== "'") {
        i += 1;
      }
      if (i >= len) return null;
      segments.push(line.slice(start, i));
      i += 1;
    } else {
      const start = i;
      while (i < len && /[A-Za-z0-9_-]/.test(line[i]!)) {
        i += 1;
      }
      if (i === start) return null;
      segments.push(line.slice(start, i));
    }

    skipWs();
    if (i < len && line[i] === '.') {
      i += 1;
      continue;
    }
    if (i < len && stopChars.includes(line[i]!)) {
      return { segments, nextIndex: i };
    }
    return null;
  }

  return null;
}

function parseTableHeaderLine(line: string): { path: string[]; isArrayTable: boolean } | null {
  let i = 0;
  while (i < line.length && (line[i] === ' ' || line[i] === '\t')) {
    i += 1;
  }
  if (line[i] !== '[') {
    return null;
  }

  const isArrayTable = line[i + 1] === '[';
  const openLen = isArrayTable ? 2 : 1;
  const parsed = parseKeyPathAt(line, i + openLen, ']');
  if (!parsed) {
    return null;
  }

  let end = parsed.nextIndex;
  if (isArrayTable) {
    if (line[end] !== ']' || line[end + 1] !== ']') {
      return null;
    }
    end += 2;
  } else {
    if (line[end] !== ']') {
      return null;
    }
    end += 1;
  }

  // Remaining characters must only be whitespace or an inline comment.
  while (end < line.length && (line[end] === ' ' || line[end] === '\t')) {
    end += 1;
  }
  if (end < line.length && line[end] !== '#') {
    return null;
  }

  return { path: parsed.segments, isArrayTable };
}

interface ValueScanState {
  multilineQuote: null | '"""' | "'''";
  bracketDepth: number;
  braceDepth: number;
}

function scanValueLine(
  line: string,
  startCol: number,
  state: ValueScanState,
): { commentStart: number } {
  let i = startCol;
  const len = line.length;

  while (i < len) {
    if (state.multilineQuote === '"""') {
      if (line[i] === '\\') {
        i += 2;
        continue;
      }
      if (line.startsWith('"""', i)) {
        // Consume 3..5 consecutive quotes (up to 2 inner quotes + 3 closing quotes).
        let run = 3;
        while (run < 5 && line[i + run] === '"') {
          run += 1;
        }
        i += run;
        state.multilineQuote = null;
        continue;
      }
      i += 1;
      continue;
    }

    if (state.multilineQuote === "'''") {
      if (line.startsWith("'''", i)) {
        let run = 3;
        while (run < 5 && line[i + run] === "'") {
          run += 1;
        }
        i += run;
        state.multilineQuote = null;
        continue;
      }
      i += 1;
      continue;
    }

    const ch = line[i]!;
    if (ch === '#') {
      return { commentStart: i };
    }
    if (line.startsWith('"""', i)) {
      state.multilineQuote = '"""';
      i += 3;
      continue;
    }
    if (line.startsWith("'''", i)) {
      state.multilineQuote = "'''";
      i += 3;
      continue;
    }
    if (ch === '"') {
      i += 1;
      while (i < len) {
        if (line[i] === '\\') {
          i += 2;
          continue;
        }
        if (line[i] === '"') {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === "'") {
      i += 1;
      while (i < len && line[i] !== "'") {
        i += 1;
      }
      if (i < len) i += 1;
      continue;
    }
    if (ch === '[') {
      state.bracketDepth += 1;
    } else if (ch === ']') {
      state.bracketDepth = Math.max(0, state.bracketDepth - 1);
    } else if (ch === '{') {
      state.braceDepth += 1;
    } else if (ch === '}') {
      state.braceDepth = Math.max(0, state.braceDepth - 1);
    }
    i += 1;
  }

  return { commentStart: -1 };
}

function extractTrailingComment(line: string, commentStart: number): string {
  if (commentStart < 0) return '';
  let start = commentStart;
  while (start > 0 && (line[start - 1] === ' ' || line[start - 1] === '\t')) {
    start -= 1;
  }
  return line.slice(start);
}

function splitRawLines(raw: string): string[] {
  if (raw.length === 0) {
    return [];
  }
  const normalized = raw.replace(/\r\n/g, '\n');
  const withoutTrailing = normalized.endsWith('\n') ? normalized.slice(0, -1) : normalized;
  return withoutTrailing.split('\n');
}

function joinRawLines(lines: string[]): string {
  if (lines.length === 0) {
    return '';
  }
  // Remove leading/trailing excess blank lines only if the whole document is empty.
  if (lines.every((l) => l.trim().length === 0)) {
    return '';
  }
  return `${lines.join('\n')}\n`;
}

function scanTomlDocument(raw: string): ParsedDocument {
  const lines = splitRawLines(raw);
  const sections: TomlSectionSpan[] = [
    {
      path: [],
      isArrayTable: false,
      headerLine: -1,
      bodyStart: 0,
      endLine: lines.length,
      entries: [],
    },
  ];

  let currentSection = sections[0]!;
  let lineIdx = 0;

  while (lineIdx < lines.length) {
    const line = lines[lineIdx]!;
    const trimmed = line.trim();

    if (trimmed.length === 0 || trimmed.startsWith('#')) {
      lineIdx += 1;
      continue;
    }

    const header = parseTableHeaderLine(line);
    if (header) {
      currentSection.endLine = lineIdx;
      const nextSection: TomlSectionSpan = {
        path: header.path,
        isArrayTable: header.isArrayTable,
        headerLine: lineIdx,
        bodyStart: lineIdx + 1,
        endLine: lines.length,
        entries: [],
      };
      sections.push(nextSection);
      currentSection = nextSection;
      lineIdx += 1;
      continue;
    }

    const indentMatch = /^([ \t]*)/.exec(line);
    const indent = indentMatch ? indentMatch[1]! : '';
    const parsedKey = parseKeyPathAt(line, indent.length, '=');
    if (!parsedKey || line[parsedKey.nextIndex] !== '=') {
      lineIdx += 1;
      continue;
    }

    const startLine = lineIdx;
    const state: ValueScanState = {
      multilineQuote: null,
      bracketDepth: 0,
      braceDepth: 0,
    };

    let commentStart = scanValueLine(line, parsedKey.nextIndex + 1, state).commentStart;
    while (
      (state.multilineQuote !== null || state.bracketDepth > 0 || state.braceDepth > 0) &&
      lineIdx + 1 < lines.length
    ) {
      lineIdx += 1;
      commentStart = scanValueLine(lines[lineIdx]!, 0, state).commentStart;
    }

    const endLine = lineIdx + 1;
    const trailingComment = extractTrailingComment(lines[lineIdx]!, commentStart);
    currentSection.entries.push({
      keyPath: parsedKey.segments,
      startLine,
      endLine,
      trailingComment,
      indent,
    });
    lineIdx = endLine;
  }

  return { lines, sections };
}

function spliceLinesCleanly(lines: string[], start: number, end: number): string[] {
  const before = lines.slice(0, start);
  const after = lines.slice(end);

  // Avoid leaving double blank lines at the splice boundary.
  while (
    before.length > 0 &&
    after.length > 0 &&
    before[before.length - 1]!.trim() === '' &&
    after[0]!.trim() === ''
  ) {
    after.shift();
  }

  // Trim leading blank lines if the deleted block was at the top of the file.
  if (before.length === 0) {
    while (after.length > 0 && after[0]!.trim() === '') {
      after.shift();
    }
  }

  // Trim trailing blank lines if the deleted block was at the end of the file.
  if (after.length === 0) {
    while (before.length > 0 && before[before.length - 1]!.trim() === '') {
      before.pop();
    }
  }

  return [...before, ...after];
}

function removeKeySpans(
  raw: string,
  predicate: (section: TomlSectionSpan, entry: TomlKeyEntry) => boolean,
): string {
  const doc = scanTomlDocument(raw);
  const spans: Array<{ start: number; end: number }> = [];

  for (const section of doc.sections) {
    for (const entry of section.entries) {
      if (predicate(section, entry)) {
        spans.push({ start: entry.startLine, end: entry.endLine });
      }
    }
  }

  if (spans.length === 0) {
    return raw;
  }

  spans.sort((a, b) => b.start - a.start);
  let nextLines = [...doc.lines];
  for (const span of spans) {
    nextLines = spliceLinesCleanly(nextLines, span.start, span.end);
  }
  return joinRawLines(nextLines);
}

/**
 * Surgically delete a TOML table section (e.g. `['ui', 'status_line']` or
 * `['mcp_servers', 'xstatusline']`) while preserving surrounding comments,
 * header comments belonging to subsequent sections, blank lines, and unrelated tables.
 */
export function deleteTomlSection(
  raw: string,
  sectionPath: readonly string[],
  options: { includeSubtables?: boolean } = {},
): string {
  if (sectionPath.length === 0 || raw.trim().length === 0) {
    return raw;
  }

  const includeSubtables = options.includeSubtables ?? true;
  let current = raw;

  // 1. Remove matching dotted keys in ancestor sections (e.g. `ui.status_line.type = ...`).
  current = removeKeySpans(current, (section, entry) => {
    if (section.isArrayTable) return false;
    const fullPath = [...section.path, ...entry.keyPath];
    return includeSubtables
      ? pathStartsWith(fullPath, sectionPath)
      : pathsEqual(fullPath, sectionPath);
  });

  // 2. Remove matching standard `[section]` blocks while keeping trailing comments
  //    that precede the next section header.
  const doc = scanTomlDocument(current);
  const matchingSections = doc.sections.filter((section) => {
    if (section.headerLine < 0 || section.isArrayTable) return false;
    return includeSubtables
      ? pathStartsWith(section.path, sectionPath)
      : pathsEqual(section.path, sectionPath);
  });

  if (matchingSections.length === 0) {
    validateToml(current);
    return current;
  }

  let nextLines = [...doc.lines];
  for (let idx = matchingSections.length - 1; idx >= 0; idx -= 1) {
    const section = matchingSections[idx]!;
    const lastEntry = section.entries[section.entries.length - 1];
    const deleteEnd = lastEntry ? lastEntry.endLine : section.headerLine + 1;
    nextLines = spliceLinesCleanly(nextLines, section.headerLine, deleteEnd);
  }

  const result = joinRawLines(nextLines);
  validateToml(result);
  return result;
}

/**
 * Surgically delete specific keys from `sectionPath` (also cleaning up matching
 * subtables like `[tui.status_line_provider]` and dotted keys).
 */
export function deleteTomlKeys(
  raw: string,
  sectionPath: readonly string[],
  keys: readonly string[],
): string {
  if (keys.length === 0 || raw.trim().length === 0) {
    return raw;
  }

  let current = raw;
  for (const key of keys) {
    const fullTarget = [...sectionPath, key];
    // Delete any subtable `[...sectionPath, key]` (and its subtables).
    current = deleteTomlSection(current, fullTarget, { includeSubtables: true });
    // Delete direct or dotted keys targeting `fullTarget`.
    current = removeKeySpans(current, (section, entry) => {
      if (section.isArrayTable) return false;
      const fullEntryPath = [...section.path, ...entry.keyPath];
      return pathStartsWith(fullEntryPath, fullTarget);
    });
  }

  validateToml(current);
  return current;
}

function setNestedPlainObjectValue(
  root: Record<string, unknown>,
  relPath: readonly string[],
  value: TomlEditableValue,
): Record<string, unknown> {
  const cloned = structuredClone(root);
  let cursor: Record<string, unknown> = cloned;
  for (let i = 0; i < relPath.length - 1; i += 1) {
    const seg = relPath[i]!;
    const next = cursor[seg];
    if (!isPlainObject(next)) {
      cursor[seg] = {};
    }
    cursor = cursor[seg] as Record<string, unknown>;
  }
  cursor[relPath[relPath.length - 1]!] = value;
  return cloned;
}

function tryFormatInlineTable(value: Record<string, unknown>): string | null {
  try {
    return formatTomlValue(value as TomlEditableValue);
  } catch {
    return null;
  }
}

/**
 * Surgically upsert one or more key/value pairs into a TOML table section while preserving
 * all existing comments, blank lines, inline comments, and unrelated tables.
 *
 * Automatically cleans up conflicting subtables (e.g. `[tui.status_line_provider]`) and
 * dotted subkeys when replacing them with a direct or inline-table assignment.
 */
export function upsertTomlTableKeys(
  raw: string,
  sectionPath: readonly string[],
  entries: Record<string, TomlEditableValue | undefined>,
): string {
  let current = raw;

  for (const [key, value] of Object.entries(entries)) {
    if (value === undefined) {
      continue;
    }

    const fullTargetPath = [...sectionPath, key];
    const parsedBefore = parseToml(current);
    const existingValue = getTomlValue(parsedBefore, fullTargetPath);

    // Check whether a conflicting subtable `[...sectionPath, key]` exists.
    const docBefore = scanTomlDocument(current);
    const hasSubtableConflict = docBefore.sections.some(
      (section) =>
        section.headerLine >= 0 &&
        !section.isArrayTable &&
        pathStartsWith(section.path, fullTargetPath),
    );
    const hasDottedSubkeyConflict = docBefore.sections.some(
      (section) =>
        !section.isArrayTable &&
        section.entries.some((entry) => {
          const full = [...section.path, ...entry.keyPath];
          return full.length > fullTargetPath.length && pathStartsWith(full, fullTargetPath);
        }),
    );

    // If the key already exists cleanly with an equal value and no conflicting subtables,
    // leave the existing line untouched for strict idempotency.
    if (!hasSubtableConflict && !hasDottedSubkeyConflict && deepEqual(existingValue, value)) {
      continue;
    }

    if (hasSubtableConflict) {
      current = deleteTomlSection(current, fullTargetPath, { includeSubtables: true });
    }
    if (hasDottedSubkeyConflict) {
      current = removeKeySpans(current, (section, entry) => {
        if (section.isArrayTable) return false;
        const full = [...section.path, ...entry.keyPath];
        return full.length > fullTargetPath.length && pathStartsWith(full, fullTargetPath);
      });
    }

    const formattedValue = formatTomlValue(value);
    const doc = scanTomlDocument(current);

    // Case 1: Target section header already exists (or root section `[]`).
    const targetSection = doc.sections.find(
      (section) => !section.isArrayTable && pathsEqual(section.path, sectionPath),
    );

    if (targetSection) {
      const existingEntry = targetSection.entries.find((entry) => pathsEqual(entry.keyPath, [key]));

      if (existingEntry) {
        const replacementLine = `${existingEntry.indent}${formatTomlKeySegment(key)} = ${formattedValue}${existingEntry.trailingComment}`;
        const nextLines = [
          ...doc.lines.slice(0, existingEntry.startLine),
          replacementLine,
          ...doc.lines.slice(existingEntry.endLine),
        ];
        current = joinRawLines(nextLines);
        continue;
      }

      const lastEntry = targetSection.entries[targetSection.entries.length - 1];
      const insertAt = lastEntry
        ? lastEntry.endLine
        : targetSection.headerLine >= 0
          ? targetSection.headerLine + 1
          : 0;
      const newLine = `${formatTomlKeySegment(key)} = ${formattedValue}`;
      const nextLines = [...doc.lines.slice(0, insertAt), newLine, ...doc.lines.slice(insertAt)];
      current = joinRawLines(nextLines);
      continue;
    }

    // Case 2: Target section header does not exist, but an ancestor section already defines
    // dotted keys, an inline table, or a conflicting scalar under `sectionPath` (TOML forbids
    // reopening a dotted-key table as `[section]` or extending an immutable inline table).
    let handledViaAncestor = false;
    for (const section of doc.sections) {
      if (section.isArrayTable || !pathStartsWith(sectionPath, section.path)) {
        continue;
      }
      const relativePrefix = sectionPath.slice(section.path.length);
      if (relativePrefix.length === 0) continue;

      // 2a. Exact dotted key `[...relativePrefix, key]` already exists in ancestor section.
      const exactEntry = section.entries.find((entry) =>
        pathsEqual(entry.keyPath, [...relativePrefix, key]),
      );
      if (exactEntry) {
        const replacementLine = `${exactEntry.indent}${formatTomlPath([...relativePrefix, key])} = ${formattedValue}${exactEntry.trailingComment}`;
        const nextLines = [
          ...doc.lines.slice(0, exactEntry.startLine),
          replacementLine,
          ...doc.lines.slice(exactEntry.endLine),
        ];
        current = joinRawLines(nextLines);
        handledViaAncestor = true;
        break;
      }

      // 2b. Inline table or scalar entry at `relativePrefix` (or an ancestor prefix of it),
      //     e.g. `[ui]\nstatus_line = { type = "builtin" }` or `status_line = "disabled"`.
      const inlineOrScalarEntry = section.entries.find(
        (entry) =>
          entry.keyPath.length <= relativePrefix.length &&
          pathStartsWith(relativePrefix, entry.keyPath),
      );
      if (inlineOrScalarEntry) {
        const entryFullPath = [...section.path, ...inlineOrScalarEntry.keyPath];
        const parsedNow = parseToml(current);
        const existingContainer = getTomlValue(parsedNow, entryFullPath);
        const tailIntoContainer = [
          ...relativePrefix.slice(inlineOrScalarEntry.keyPath.length),
          key,
        ];

        if (isPlainObject(existingContainer)) {
          const updatedContainer = setNestedPlainObjectValue(
            existingContainer,
            tailIntoContainer,
            value,
          );
          const serializedInline = tryFormatInlineTable(updatedContainer);
          if (serializedInline !== null) {
            const replacementLine = `${inlineOrScalarEntry.indent}${formatTomlPath(inlineOrScalarEntry.keyPath)} = ${serializedInline}${inlineOrScalarEntry.trailingComment}`;
            const nextLines = [
              ...doc.lines.slice(0, inlineOrScalarEntry.startLine),
              replacementLine,
              ...doc.lines.slice(inlineOrScalarEntry.endLine),
            ];
            current = joinRawLines(nextLines);
            handledViaAncestor = true;
            break;
          }
        }

        // Non-table scalar (or non-inline-serializable value) at exact `sectionPath`:
        // remove the conflicting entry so Case 3 can create a clean `[section.path]` table.
        if (pathsEqual(inlineOrScalarEntry.keyPath, relativePrefix)) {
          const nextLines = spliceLinesCleanly(
            doc.lines,
            inlineOrScalarEntry.startLine,
            inlineOrScalarEntry.endLine,
          );
          current = joinRawLines(nextLines);
          break;
        }
      }

      // 2c. Strict sibling dotted entries (`keyPath.length > relativePrefix.length`) under `relativePrefix`.
      const siblingDottedEntries = section.entries.filter(
        (entry) =>
          entry.keyPath.length > relativePrefix.length &&
          pathStartsWith(entry.keyPath, relativePrefix),
      );
      if (siblingDottedEntries.length > 0) {
        const lastSibling = siblingDottedEntries[siblingDottedEntries.length - 1]!;
        const newLine = `${lastSibling.indent}${formatTomlPath([...relativePrefix, key])} = ${formattedValue}`;
        const nextLines = [
          ...doc.lines.slice(0, lastSibling.endLine),
          newLine,
          ...doc.lines.slice(lastSibling.endLine),
        ];
        current = joinRawLines(nextLines);
        handledViaAncestor = true;
        break;
      }
    }

    if (handledViaAncestor) {
      continue;
    }

    // Re-scan if Case 2b removed a conflicting scalar entry before appending a new `[section]` block.
    const docForAppend = scanTomlDocument(current);

    // Case 3: Append a clean new `[section.path]` block at the end of the file.
    const nextLines = [...docForAppend.lines];
    while (nextLines.length > 0 && nextLines[nextLines.length - 1]!.trim() === '') {
      nextLines.pop();
    }
    if (nextLines.length > 0) {
      nextLines.push('');
    }
    nextLines.push(`[${formatTomlPath(sectionPath)}]`);
    nextLines.push(`${formatTomlKeySegment(key)} = ${formattedValue}`);
    current = joinRawLines(nextLines);
  }

  validateToml(current);
  return current;
}

/**
 * Safely read and validate a TOML file from disk.
 * Missing or blank files return empty raw string and `{}` parsed object.
 */
export function readTomlFile(filePath: string): TomlFileReadResult {
  if (!fs.existsSync(filePath)) {
    return {
      filePath,
      exists: false,
      raw: '',
      parsed: {},
    };
  }

  const raw = fs.readFileSync(filePath, 'utf8');
  const parsed = validateToml(raw, filePath);
  return {
    filePath,
    exists: true,
    raw,
    parsed,
  };
}

/**
 * Safely update a TOML file using a surgical raw-text updater, validating the output with
 * `smol-toml.parse()` before writing, generating a unified diff, creating a `.bak` backup
 * when modifying an existing file, and writing atomically.
 */
export function updateTomlFile(
  filePath: string,
  updater: (input: { raw: string; parsed: Record<string, unknown> }) => string,
  options: TomlFileUpdateOptions = {},
): TomlFileUpdateResult {
  const dryRun = options.dryRun ?? false;
  const shouldBackup = options.backup ?? true;
  const readResult = readTomlFile(filePath);
  const beforeContent = readResult.raw;
  const nextRaw = updater({ raw: readResult.raw, parsed: readResult.parsed });
  const nextParsed = validateToml(nextRaw, filePath);

  const unchanged = readResult.exists && beforeContent === nextRaw;
  const changed = !unchanged;
  const afterContent = unchanged ? beforeContent : nextRaw;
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
    parsed: nextParsed,
  };
}
