import os from 'node:os';
import path from 'node:path';
import type { WidgetDefinition } from '../core/types.js';
import {
  buildWidgetSegment,
  isEffectiveRawValue,
  isHarnessCompatible,
  resolveWidgetGlyph,
  withIcon,
} from './helpers.js';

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

function limitPathSegments(formattedPath: string, segments: number | undefined): string {
  if (segments === undefined || !Number.isFinite(segments) || segments <= 0) {
    return formattedPath;
  }
  const maxSegments = Math.floor(segments);
  const normalized = formattedPath.replace(/\\/g, '/');
  if (normalized === '/' || normalized === '~') {
    return normalized;
  }
  if (normalized.startsWith('~/')) {
    const rest = normalized
      .slice(2)
      .split('/')
      .filter((seg) => seg.length > 0);
    if (rest.length <= maxSegments) {
      return normalized;
    }
    return `~/…/${rest.slice(-maxSegments).join('/')}`;
  }
  const parts = normalized.split('/').filter((seg) => seg.length > 0);
  if (parts.length <= maxSegments) {
    return normalized;
  }
  return `…/${parts.slice(-maxSegments).join('/')}`;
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
  compat: { claude: 'native', agy: 'native', grok: 'native', codex: 'native', pi: 'native' },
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
      displayPath = limitPathSegments(
        replaceHomeWithTilde(cwd, os.homedir()),
        widgetConfig.segments,
      );
    } else {
      displayPath = limitPathSegments(formatFishPath(cwd, os.homedir()), widgetConfig.segments);
    }

    const raw = isEffectiveRawValue(widgetConfig, ctx);
    const glyph = resolveWidgetGlyph(widgetConfig, ctx.icons.cwd);
    const text = raw ? displayPath : withIcon(glyph, displayPath);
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

export const addedDirsWidget: WidgetDefinition = {
  type: 'added-dirs',
  name: 'Added Directories',
  description: 'Count of extra workspace directories added to the session (Claude Code)',
  category: 'workspace-git',
  icon: '📁',
  defaultPriority: 38,
  compat: { claude: 'native', agy: 'hidden', grok: 'hidden', codex: 'hidden', pi: 'hidden' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: { hideWhenZero: true, showIcon: false },
  render(widgetConfig, ctx) {
    const dirs = ctx.status.workspace.addedDirs;
    const count = Array.isArray(dirs)
      ? dirs.filter((d) => typeof d === 'string' && d.trim().length > 0).length
      : 0;
    const hideWhenZero = widgetConfig.hideWhenZero !== false;

    if (hideWhenZero && count <= 0) {
      return null;
    }
    if (!dirs && !isHarnessCompatible(this.compat, ctx.status.harness.id)) {
      return null;
    }

    const raw = isEffectiveRawValue(widgetConfig, ctx);
    const core = count === 0 ? '0 dirs' : `+${count} ${count === 1 ? 'dir' : 'dirs'}`;
    const defaultIcon =
      widgetConfig.showIcon === true && ctx.icons.style !== 'text' ? ctx.icons.addedDirs : '';
    const glyph = resolveWidgetGlyph(widgetConfig, defaultIcon);
    const text = raw ? String(count) : withIcon(glyph, core);

    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg: count > 0 ? 'widgets.cwd' : 'muted',
      defaultDim: count === 0 ? true : undefined,
      meta: { codexColor: 'status-path', count },
    });
  },
};

export const gitRootDirWidget: WidgetDefinition = {
  type: 'git-root-dir',
  name: 'Repo Root Dir',
  description: 'Git/JJ repository root directory basename with optional clickable editor link',
  category: 'workspace-git',
  icon: '🏠',
  defaultPriority: 62,
  compat: {
    claude: 'enriched',
    agy: 'enriched',
    grok: 'native',
    codex: 'enriched',
    pi: 'enriched',
  },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: { clickable: false, showIcon: true },
  render(widgetConfig, ctx) {
    const repoRoot = ctx.status.workspace.repoRoot?.trim();
    if (!repoRoot) {
      return null;
    }

    const cleaned = repoRoot.replace(/[\\/]+$/, '') || repoRoot;
    const base = path.basename(cleaned) || cleaned;
    const raw = isEffectiveRawValue(widgetConfig, ctx);
    const defaultIcon = widgetConfig.showIcon !== false ? ctx.icons.repoRoot : '';
    const glyph = resolveWidgetGlyph(widgetConfig, defaultIcon);
    const text = raw ? base : withIcon(glyph, base);
    const linkUrl = buildClickableUrl(widgetConfig.clickable, path.resolve(repoRoot));

    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg: 'widgets.cwd',
      linkUrl,
      meta: { codexColor: 'status-path', repoRoot },
    });
  },
};

export const WORKSPACE_WIDGETS: WidgetDefinition[] = [cwdWidget, addedDirsWidget, gitRootDirWidget];
