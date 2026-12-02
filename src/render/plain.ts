import type { NormalizedStatusContext, ResolvedStatuslineConfig } from '../core/types.js';
import { normalizeRenderedLine, type RenderedLine } from './ir.js';
import { stripAnsiCodes } from './width.js';

/**
 * Render IR lines into clean, ANSI-free plain text.
 */
export function renderPlain(lines: RenderedLine[], config?: ResolvedStatuslineConfig): string {
  const defaultSep = config?.defaultSeparator ?? ' | ';
  const outputLines: string[] = [];

  for (const rawLine of lines) {
    const line = normalizeRenderedLine(rawLine);
    if (line.segments.length === 0) {
      continue;
    }

    let out = '';
    for (let i = 0; i < line.segments.length; i += 1) {
      const seg = line.segments[i];
      const next = line.segments[i + 1];

      if (seg.kind === 'flex') {
        out += '  ';
        continue;
      }

      if (seg.kind === 'separator') {
        out += stripAnsiCodes(seg.text);
        continue;
      }

      out += stripAnsiCodes(seg.text);

      if (!next) {
        continue;
      }
      if (next.kind === 'separator' || next.kind === 'flex') {
        continue;
      }
      if (seg.mergeWithNext) {
        out += seg.mergeNoPad ? '' : ' ';
      } else {
        out += defaultSep;
      }
    }

    if (out.length > 0) {
      outputLines.push(out);
    }
  }

  return outputLines.join('\n');
}

export interface RenderJsonDebugOptions {
  config?: ResolvedStatuslineConfig;
  codexTree?: unknown;
}

/**
 * Render structured JSON debug output combining harness telemetry and normalized IR lines.
 */
export function renderJsonDebug(
  lines: RenderedLine[],
  status: NormalizedStatusContext,
  options?: RenderJsonDebugOptions,
): string {
  const normalizedLines = lines
    .map(normalizeRenderedLine)
    .filter((line) => line.segments.length > 0);

  return JSON.stringify(
    {
      harness: status.harness,
      status,
      lines: normalizedLines,
      plain: renderPlain(normalizedLines, options?.config),
      ...(options?.codexTree !== undefined ? { codexTree: options.codexTree } : {}),
    },
    null,
    2,
  );
}
