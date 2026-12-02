import type { WidgetDefinition } from '../core/types.js';
import { buildWidgetSegment, withIcon } from './helpers.js';

const SAFE_REMOTE_HOST_RE =
  /^[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?)*(?::\d{1,5})?$/;

function sanitizeHttpLinkUrl(rawUrl: string | undefined): string | undefined {
  if (!rawUrl) {
    return undefined;
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return undefined;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return undefined;
    }
    return parsed.toString();
  } catch {
    return undefined;
  }
}

export const gitBranchWidget: WidgetDefinition = {
  type: 'git-branch',
  name: 'Git Branch',
  description: 'Active Git or Jujutsu branch name',
  category: 'workspace-git',
  icon: '🌿',
  defaultPriority: 84,
  compat: { claude: 'enriched', agy: 'native', grok: 'native', codex: 'enriched' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: { showIcon: true },
  render(widgetConfig, ctx) {
    const branch = ctx.status.vcs?.branch?.trim();
    if (!branch) {
      return null;
    }
    const showIcon = widgetConfig.showIcon !== false && !widgetConfig.rawValue;
    const text = showIcon ? withIcon(ctx.icons.gitBranch, branch) : branch;

    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg: 'widgets.git',
      meta: { codexColor: 'status-branch' },
    });
  },
};

export const gitChangesWidget: WidgetDefinition = {
  type: 'git-changes',
  name: 'Git Changes',
  description: 'Dirty flag, merge conflicts (!N), ahead/behind counts, and +ins/-del diff stats',
  category: 'workspace-git',
  icon: '🔀',
  defaultPriority: 68,
  compat: { claude: 'enriched', agy: 'enriched', grok: 'enriched', codex: 'enriched' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: { showAheadBehind: true, showDiffStat: true, showCounts: false },
  render(widgetConfig, ctx) {
    const vcs = ctx.status.vcs;
    if (!vcs) {
      return null;
    }

    const staged = vcs.staged ?? 0;
    const unstaged = vcs.unstaged ?? 0;
    const untracked = vcs.untracked ?? 0;
    const conflicts = vcs.conflicts ?? 0;
    const ahead = vcs.ahead ?? 0;
    const behind = vcs.behind ?? 0;
    const insertions = vcs.insertions ?? 0;
    const deletions = vcs.deletions ?? 0;
    const isDirty = Boolean(
      vcs.dirty || staged > 0 || unstaged > 0 || untracked > 0 || conflicts > 0,
    );

    const showAheadBehind = widgetConfig.showAheadBehind !== false;
    const showDiffStat = widgetConfig.showDiffStat !== false;
    const showCounts = widgetConfig.showCounts === true;

    const leadParts: string[] = [];
    let lead = '';
    if (isDirty) {
      lead += ctx.icons.gitDirty || '*';
    }

    const hasDiffStat = showDiffStat && (insertions > 0 || deletions > 0);
    if (hasDiffStat) {
      if (insertions > 0) {
        leadParts.push(`${lead}+${insertions}`);
        lead = '';
      }
      if (deletions > 0) {
        leadParts.push(`${lead}-${deletions}`);
        lead = '';
      }
    }

    if (showCounts && (staged > 0 || unstaged > 0 || untracked > 0)) {
      const countTokens: string[] = [];
      if (staged > 0) countTokens.push(`+${staged}`);
      if (unstaged > 0) countTokens.push(`~${unstaged}`);
      if (untracked > 0) countTokens.push(`?${untracked}`);
      const countsStr = countTokens.join(' ');
      // Parenthesize file counts when shown alongside line diff stats so `+N` stays unambiguous.
      leadParts.push(hasDiffStat ? `(${countsStr})` : `${lead}${countsStr}`);
      lead = '';
    }

    if (conflicts > 0) {
      leadParts.push(`${lead}!${conflicts}`);
      lead = '';
    }

    if (showAheadBehind && (ahead > 0 || behind > 0)) {
      const ab = `${ahead > 0 ? `${ctx.icons.gitAhead}${ahead}` : ''}${behind > 0 ? `${ctx.icons.gitBehind}${behind}` : ''}`;
      if (lead) {
        leadParts.push(`${lead}${ab}`);
        lead = '';
      } else {
        leadParts.push(ab);
      }
    }

    if (lead) {
      leadParts.unshift(lead);
    }

    if (leadParts.length === 0) {
      return null;
    }

    const text = leadParts.join(' ');
    const defaultFg = conflicts > 0 ? 'danger' : isDirty ? 'widgets.gitDirty' : 'widgets.git';

    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg,
      meta: { codexColor: 'status-branch', dirty: isDirty, conflicts },
    });
  },
};

export const gitWorktreeWidget: WidgetDefinition = {
  type: 'git-worktree',
  name: 'Git Worktree',
  description: 'Active linked git worktree name',
  category: 'workspace-git',
  icon: '🌳',
  defaultPriority: 52,
  compat: { claude: 'native', agy: 'enriched', grok: 'native', codex: 'enriched' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  render(widgetConfig, ctx) {
    const worktree = ctx.status.vcs?.worktree?.trim();
    if (!worktree) {
      return null;
    }
    const text = widgetConfig.rawValue ? worktree : withIcon(ctx.icons.gitWorktree, worktree);
    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg: 'widgets.git',
      meta: { codexColor: 'status-branch' },
    });
  },
};

export const gitRemoteWidget: WidgetDefinition = {
  type: 'git-remote',
  name: 'Git Remote',
  description: 'Repository owner/name with clickable HTTPS remote URL',
  category: 'workspace-git',
  icon: '🌐',
  defaultPriority: 44,
  compat: { claude: 'native', agy: 'enriched', grok: 'native', codex: 'enriched' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: { format: 'owner/repo', clickable: true },
  render(widgetConfig, ctx) {
    const host = ctx.status.vcs?.remoteHost?.trim();
    const owner = ctx.status.vcs?.remoteOwner?.trim();
    const repo = ctx.status.vcs?.remoteRepo?.trim();
    if (!repo) {
      return null;
    }

    const format = widgetConfig.format ?? 'owner/repo';
    const core = format === 'repo' || !owner ? repo : `${owner}/${repo}`;
    const text =
      widgetConfig.rawValue || widgetConfig.showIcon !== true
        ? core
        : withIcon(ctx.icons.gitRemote, core);

    const clickable = widgetConfig.clickable !== false;
    const normalizedHost = host?.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
    const safeHost =
      normalizedHost && SAFE_REMOTE_HOST_RE.test(normalizedHost) ? normalizedHost : undefined;
    const linkUrl =
      clickable && safeHost
        ? sanitizeHttpLinkUrl(`https://${safeHost}/${owner ? `${owner}/` : ''}${repo}`)
        : undefined;

    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg: 'widgets.git',
      linkUrl,
      meta: { codexColor: 'status-branch' },
    });
  },
};

export const prStatusWidget: WidgetDefinition = {
  type: 'pr-status',
  name: 'PR / MR Status',
  description:
    'Active GitHub PR or GitLab MR number, review state, draft status, and clickable URL',
  category: 'workspace-git',
  icon: '🔀',
  defaultPriority: 64,
  compat: { claude: 'native', agy: 'enriched', grok: 'enriched', codex: 'enriched' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: { showDraft: true, showReview: true },
  render(widgetConfig, ctx) {
    const pr = ctx.status.vcs?.pr;
    if (!pr || !Number.isFinite(pr.number) || pr.number <= 0) {
      return null;
    }

    const numStr = `#${pr.number}`;
    const showDraft = widgetConfig.showDraft !== false;
    const showReview = widgetConfig.showReview !== false;
    const reviewUpper = pr.reviewState?.trim().toUpperCase();
    const isDraft = pr.isDraft === true || reviewUpper === 'DRAFT';

    let reviewMarker: string | undefined;
    let defaultFg = 'widgets.git';

    if (reviewUpper === 'APPROVED') {
      reviewMarker = '✓';
      defaultFg = 'success';
    } else if (reviewUpper === 'MERGED') {
      reviewMarker = '✓';
      defaultFg = 'accent';
    } else if (reviewUpper === 'CHANGES_REQUESTED') {
      reviewMarker = '✗';
      defaultFg = 'danger';
    } else if (reviewUpper === 'CLOSED') {
      reviewMarker = '✗';
      defaultFg = 'muted';
    } else if (
      reviewUpper === 'REVIEW_REQUIRED' ||
      reviewUpper === 'PENDING' ||
      reviewUpper === 'COMMENTED'
    ) {
      reviewMarker = '•';
      defaultFg = 'warn';
    } else if (reviewUpper === 'OPENED') {
      reviewMarker = '•';
      defaultFg = 'widgets.git';
    }

    if (isDraft) {
      defaultFg = 'muted';
    }

    let text: string;
    if (widgetConfig.rawValue) {
      text = numStr;
    } else {
      const parts: string[] = [numStr];
      if (showDraft && isDraft) {
        parts.push('draft');
      }
      if (showReview && reviewMarker) {
        parts.push(reviewMarker);
      }
      const core = parts.join(' ');
      text = widgetConfig.showIcon === true ? withIcon(ctx.icons.pr, core) : core;
    }

    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg,
      linkUrl: widgetConfig.clickable !== false ? sanitizeHttpLinkUrl(pr.url) : undefined,
      meta: { codexColor: 'status-branch' },
    });
  },
};

export const GIT_WIDGETS: WidgetDefinition[] = [
  gitBranchWidget,
  gitChangesWidget,
  gitWorktreeWidget,
  gitRemoteWidget,
  prStatusWidget,
];
