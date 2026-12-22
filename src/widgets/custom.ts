import { spawn } from 'node:child_process';
import fs from 'node:fs';
import type { WidgetDefinition } from '../core/types.js';
import { readCache, writeCache } from '../enrichers/cache.js';
import { sanitizeSgrOnly, sanitizeTerminalText } from '../render/ansi.js';
import { createFlexSegment, createSeparatorSegment } from '../render/ir.js';
import { stripAnsiCodes, truncateAnsi } from '../render/width.js';
import {
  buildWidgetSegment,
  isEffectiveRawValue,
  resolveWidgetGlyph,
  withIcon,
} from './helpers.js';

const ALLOWED_LINK_PROTOCOLS = new Set(['http:', 'https:', 'file:', 'vscode:', 'cursor:', 'zed:']);

function hasControlCharacters(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

function sanitizeStaticLinkUrl(rawUrl: string | undefined): { href: string; host: string } | null {
  if (!rawUrl) {
    return null;
  }
  const trimmed = rawUrl.trim();
  if (!trimmed || hasControlCharacters(trimmed)) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (!ALLOWED_LINK_PROTOCOLS.has(parsed.protocol)) {
      return null;
    }
    return { href: parsed.toString(), host: parsed.host };
  } catch {
    return null;
  }
}

const CMD_CACHE_NAMESPACE = 'custom-cmd';
const PREVIEW_CMD_MAX_WIDTH = 24;

function execShellCommand(
  command: string,
  options: { cwd: string; timeoutMs: number; stdinData?: string },
): Promise<string | null> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: string | null) => {
      if (!settled) {
        settled = true;
        resolve(value);
      }
    };

    const isWin = process.platform === 'win32';
    let child;
    try {
      child = isWin
        ? spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', command], {
            cwd: options.cwd,
            stdio: ['pipe', 'pipe', 'ignore'],
          })
        : spawn('sh', ['-c', command], {
            cwd: options.cwd,
            stdio: ['pipe', 'pipe', 'ignore'],
            // Spawn in its own process group so timeout kills grandchild processes too.
            detached: true,
          });
    } catch {
      finish(null);
      return;
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    const MAX_BYTES = 16 * 1024;

    const timer = setTimeout(() => {
      try {
        if (!isWin && child.pid) {
          process.kill(-child.pid, 'SIGKILL');
        } else {
          child.kill('SIGKILL');
        }
      } catch {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
      finish(null);
    }, options.timeoutMs);

    child.stdout.on('data', (chunk: Buffer) => {
      if (totalBytes < MAX_BYTES) {
        const remaining = MAX_BYTES - totalBytes;
        const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
        chunks.push(slice);
        totalBytes += slice.length;
      }
    });

    child.on('error', () => {
      clearTimeout(timer);
      finish(null);
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        finish(null);
        return;
      }
      const raw = Buffer.concat(chunks).toString('utf8');
      const firstLine = raw.split(/\r?\n/)[0]?.trimEnd() ?? '';
      finish(firstLine.length > 0 ? firstLine : null);
    });

    child.stdin.on('error', () => {
      // Ignore EPIPE when child exits before consuming stdin.
    });

    if (options.stdinData !== undefined) {
      child.stdin.end(options.stdinData);
    } else {
      child.stdin.end();
    }
  });
}

export const separatorWidget: WidgetDefinition = {
  type: 'separator',
  name: 'Separator',
  description: 'Static visual divider between adjacent widgets',
  category: 'layout-custom',
  icon: '│',
  defaultPriority: 10,
  compat: { claude: 'native', agy: 'native', grok: 'native', codex: 'native', pi: 'native' },
  supportsRawValue: false,
  supportsCustomLabel: false,
  render(widgetConfig, ctx) {
    const char = widgetConfig.character ?? ctx.config.defaultSeparator;
    if (!char) {
      return null;
    }
    return createSeparatorSegment(widgetConfig.id, char, {
      fg: widgetConfig.fg ?? 'separator',
      bg: widgetConfig.bg,
      dim: widgetConfig.dim,
    });
  },
};

export const flexSeparatorWidget: WidgetDefinition = {
  type: 'flex-separator',
  name: 'Flex Separator',
  description: 'Elastic spacer pushing following widgets to the right edge',
  category: 'layout-custom',
  icon: '⇄',
  defaultPriority: 5,
  compat: { claude: 'native', agy: 'native', grok: 'native', codex: 'native', pi: 'native' },
  supportsRawValue: false,
  supportsCustomLabel: false,
  render(widgetConfig) {
    return createFlexSegment(widgetConfig.id);
  },
};

export const customTextWidget: WidgetDefinition = {
  type: 'custom-text',
  name: 'Custom Text',
  description: 'Static custom label or emoji snippet',
  category: 'layout-custom',
  icon: '📝',
  defaultPriority: 60,
  compat: { claude: 'native', agy: 'native', grok: 'native', codex: 'native', pi: 'native' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: { text: '✨ custom' },
  render(widgetConfig, ctx) {
    const text = widgetConfig.text;
    if (!text || text.length === 0) {
      return null;
    }
    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg: 'widgets.custom',
    });
  },
};

export const customCommandWidget: WidgetDefinition = {
  type: 'custom-command',
  name: 'Custom Command',
  description: 'Execute a user shell command with timeout, optional stdin JSON, and TTL cache',
  category: 'layout-custom',
  icon: '🧩',
  defaultPriority: 60,
  compat: { claude: 'native', agy: 'native', grok: 'native', codex: 'native', pi: 'native' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: { command: '', timeoutMs: 1000, preserveColors: false },
  async render(widgetConfig, ctx) {
    const command = widgetConfig.command?.trim();
    if (!command) {
      return null;
    }

    if (ctx.allowCustomCommands === false) {
      const safeCmd = sanitizeTerminalText(command);
      let placeholder = `⚡ ${truncateAnsi(safeCmd, PREVIEW_CMD_MAX_WIDTH)}`;
      if (widgetConfig.maxWidth && widgetConfig.maxWidth > 0) {
        placeholder = truncateAnsi(placeholder, widgetConfig.maxWidth);
      }
      return buildWidgetSegment(widgetConfig, ctx, {
        text: placeholder,
        defaultPriority: this.defaultPriority,
        defaultFg: 'widgets.custom',
      });
    }

    const cwd =
      ctx.status.workspace.cwd && fs.existsSync(ctx.status.workspace.cwd)
        ? ctx.status.workspace.cwd
        : process.cwd();
    const timeoutMs = Math.max(50, Math.min(10_000, widgetConfig.timeoutMs ?? 1_000));
    const rawWidgetTtlSec = widgetConfig.metadata?.cacheTtlSec;
    const hasWidgetTtl =
      typeof rawWidgetTtlSec === 'number' &&
      Number.isFinite(rawWidgetTtlSec) &&
      rawWidgetTtlSec >= 0;
    const rawConfigTtlSec = ctx.config.cache?.customCommandTtlSeconds;
    const configTtlSec =
      typeof rawConfigTtlSec === 'number' && Number.isFinite(rawConfigTtlSec) && rawConfigTtlSec > 0
        ? rawConfigTtlSec
        : 0;
    const cacheTtlSec = hasWidgetTtl ? rawWidgetTtlSec : configTtlSec;
    const cacheTtlMs = cacheTtlSec * 1_000;
    const cacheKey = `${command}\0${cwd}`;

    let output: string | null | undefined;
    if (cacheTtlMs > 0) {
      const cached = readCache<string>(CMD_CACHE_NAMESPACE, cacheKey, cacheTtlMs, {
        now: ctx.now,
        ...(ctx.cacheDir ? { cacheDir: ctx.cacheDir } : {}),
      });
      if (typeof cached === 'string') {
        output = cached;
      }
    }

    if (output === undefined) {
      const passStdin = widgetConfig.metadata?.passStdin !== false;
      const stdinData = passStdin ? JSON.stringify(ctx.status) : undefined;
      output = await execShellCommand(command, { cwd, timeoutMs, stdinData });
      if (output !== null && cacheTtlMs > 0) {
        writeCache(CMD_CACHE_NAMESPACE, cacheKey, output, cacheTtlMs, {
          now: ctx.now,
          ...(ctx.cacheDir ? { cacheDir: ctx.cacheDir } : {}),
        });
      }
    }

    if (!output) {
      return null;
    }

    const preserveColors = widgetConfig.preserveColors === true;
    let processed = preserveColors ? sanitizeSgrOnly(output) : sanitizeTerminalText(output);
    if (widgetConfig.maxWidth && widgetConfig.maxWidth > 0) {
      processed = truncateAnsi(processed, widgetConfig.maxWidth);
    }

    if (stripAnsiCodes(processed).length === 0) {
      return null;
    }

    return buildWidgetSegment(widgetConfig, ctx, {
      text: processed,
      defaultPriority: this.defaultPriority,
      defaultFg: preserveColors ? undefined : 'widgets.custom',
      rawAnsi: preserveColors,
    });
  },
};

export const linkWidget: WidgetDefinition = {
  type: 'link',
  name: 'Hyperlink',
  description: 'Static clickable OSC 8 hyperlink with sanitized URL schemes',
  category: 'layout-custom',
  icon: '🔗',
  defaultPriority: 55,
  compat: { claude: 'native', agy: 'native', grok: 'native', codex: 'native', pi: 'native' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: { url: '', text: '', showIcon: true },
  render(widgetConfig, ctx) {
    const safeUrl = sanitizeStaticLinkUrl(widgetConfig.url);
    if (!safeUrl) {
      return null;
    }

    const explicitText = widgetConfig.text?.trim();
    const explicitLabel = widgetConfig.label?.trim();
    const useLabelAsText = !explicitText && Boolean(explicitLabel);
    const displayText = sanitizeTerminalText(
      explicitText || explicitLabel || safeUrl.host || safeUrl.href,
    );
    if (!displayText) {
      return null;
    }

    const raw = isEffectiveRawValue(widgetConfig, ctx);
    const defaultIcon = widgetConfig.showIcon !== false ? ctx.icons.link : '';
    const glyph = resolveWidgetGlyph(widgetConfig, defaultIcon);
    const text = raw ? displayText : withIcon(glyph, displayText);

    return buildWidgetSegment(
      useLabelAsText ? { ...widgetConfig, label: undefined } : widgetConfig,
      ctx,
      {
        text,
        defaultPriority: this.defaultPriority,
        defaultFg: 'info',
        linkUrl: safeUrl.href,
        meta: { codexColor: 'accent', url: safeUrl.href },
      },
    );
  },
};

export const CUSTOM_WIDGETS: WidgetDefinition[] = [
  separatorWidget,
  flexSeparatorWidget,
  customTextWidget,
  customCommandWidget,
  linkWidget,
];
