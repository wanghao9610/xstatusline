import os from 'node:os';
import path from 'node:path';
import type { WidgetDefinition } from '../core/types.js';
import { buildWidgetSegment, withIcon } from './helpers.js';

function replaceHomeWithTilde(dirPath: string, homeDir: string): string {
  if (!homeDir) return dirPath;
  const normalizedHome = homeDir.endsWith(path.sep) ? homeDir.slice(0, -1) : homeDir;
  if (
    dirPath === homeDir ||
    dirPath === normalizedHome ||
    dirPath === `${normalizedHome}/` ||
    dirPath === `${normalizedHome}\\`
  ) {
    return '~';
  }
  if (dirPath.startsWith(`${normalizedHome}/`) || dirPath.startsWith(`${normalizedHome}\\`)) {
    return `~${dirPath.slice(normalizedHome.length)}`;
  }
  return dirPath;
}

/**
 * Format a path in fish-shell abbreviated style (e.g. `~/p/xstatusline`).
 */
export function formatFishPath(dirPath: string, homeDir: string = os.homedir()): string {
  const withTilde = replaceHomeWithTilde(dirPath, homeDir).replace(/\\/g, '/');
  if (withTilde === '/' || withTilde === '~') {
    return withTilde;
  }

  const isAbsolute = withTilde.startsWith('/');
  const parts = withTilde.split('/').filter((seg) => seg.length > 0);
  if (parts.length <= 1) {
    return isAbsolute ? `/${parts[0] ?? ''}` : (parts[0] ?? withTilde);
  }

  const abbreviated = parts.map((segment, index) => {
    if (index === parts.length - 1 || segment === '~') {
      return segment;
    }
    if (segment.startsWith('.') && segment.length > 1) {
      return segment.slice(0, 2);
    }
    return segment.slice(0, 1);
  });

  return (isAbsolute ? '/' : '') + abbreviated.join('/');
}

function encodePathForUri(absPath: string): string {
  const normalized = absPath.replace(/\\/g, '/');
  const prefixed = normalized.startsWith('/') ? normalized : `/${normalized}`;
  return prefixed
    .split('/')
    .map((part, idx) =>
      // Preserve Windows drive letter colon (e.g. `/C:/Users/...`) without percent-encoding.
      idx === 1 && /^[A-Za-z]:$/.test(part) ? part : encodeURIComponent(part),
    )
    .join('/');
}

function buildClickableUrl(
  clickable: boolean | 'file' | 'vscode' | 'cursor' | 'zed' | undefined,
  absPath: string,
): string | undefined {
  if (!clickable) {
    return undefined;
  }
  const encoded = encodePathForUri(absPath);
  if (clickable === 'vscode') {
    return `vscode://file${encoded}`;
  }
  if (clickable === 'cursor') {
    return `cursor://file${encoded}`;
  }
  if (clickable === 'zed') {
    return `zed://file${encoded}`;
  }
  return `file://${encoded}`;
}

export const cwdWidget: WidgetDefinition = {
  type: 'cwd',
  name: 'Working Directory',
  description: 'Current workspace directory (fish, basename, or full) with optional OSC 8 link',
  category: 'workspace-git',
  icon: '📂',
  defaultPriority: 88,
  compat: { claude: 'native', agy: 'native', grok: 'native', codex: 'native' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: { format: 'fish', clickable: false },
  render(widgetConfig, ctx) {
    const cwd = ctx.status.workspace.cwd?.trim();
    if (!cwd) {
      return null;
    }

    const format = widgetConfig.format ?? 'fish';
    let displayPath: string;
    if (format === 'basename') {
      const base = path.basename(cwd);
      displayPath = base || cwd;
    } else if (format === 'full') {
      displayPath = replaceHomeWithTilde(cwd, os.homedir());
    } else {
      displayPath = formatFishPath(cwd, os.homedir());
    }

    const text = widgetConfig.rawValue ? displayPath : withIcon(ctx.icons.cwd, displayPath);
    const linkUrl = buildClickableUrl(widgetConfig.clickable, path.resolve(cwd));

    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg: 'widgets.cwd',
      linkUrl,
      meta: { codexColor: 'status-path' },
    });
  },
};

export const WORKSPACE_WIDGETS: WidgetDefinition[] = [cwdWidget];
