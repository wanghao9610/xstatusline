import type { WidgetDefinition } from '../core/types.js';
import {
  buildWidgetSegment,
  isEffectiveRawValue,
  isHarnessCompatible,
  resolveWidgetGlyph,
  withIcon,
} from './helpers.js';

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

function resolveSafeHost(host: string | undefined): string | undefined {
  const normalizedHost = host
    ?.trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '');
  return normalizedHost && SAFE_REMOTE_HOST_RE.test(normalizedHost) ? normalizedHost : undefined;
}

function encodePathSegments(path: string): string {
  return path
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

function formatFishBranch(branch: string): string {
  const parts = branch.split('/').filter((seg) => seg.length > 0);
  if (parts.length <= 1) {
    return branch;
  }
  return parts.map((seg, idx) => (idx === parts.length - 1 ? seg : seg.slice(0, 1))).join('/');
}

export const gitBranchWidget: WidgetDefinition = {
  type: 'git-branch',
  name: 'Git Branch',
  description: 'Active Git branch, detached HEAD SHA, or Jujutsu bookmarks',
  category: 'workspace-git',
  icon: '🌿',
  defaultPriority: 84,
  compat: { claude: 'enriched', agy: 'native', grok: 'native', codex: 'enriched', pi: 'native' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: { showIcon: true, fishStyle: false, clickable: false },
  render(widgetConfig, ctx) {
    const vcs = ctx.status.vcs;
    if (!vcs) {
      return null;
    }

    const fishStyle = widgetConfig.fishStyle === true;
    let displayBranch: string | undefined;
    let branchForUrl: string | undefined;
    let isDetached = false;

    if (vcs.type === 'jj' && Array.isArray(vcs.jjBookmarks) && vcs.jjBookmarks.length > 0) {
      const bookmarks = vcs.jjBookmarks.map((b) => b.trim()).filter(Boolean);
      if (bookmarks.length > 0) {
        displayBranch = bookmarks.map((b) => (fishStyle ? formatFishBranch(b) : b)).join(', ');
        branchForUrl = bookmarks[0];
      }
    }

    if (!displayBranch) {
      const branch = vcs.branch?.trim();
      if (branch && branch !== 'HEAD') {
        displayBranch = fishStyle ? formatFishBranch(branch) : branch;
        branchForUrl = branch;
      } else if (vcs.sha?.trim()) {
        displayBranch = `(${vcs.sha.trim().slice(0, 7)})`;
        isDetached = true;
      }
    }

    if (!displayBranch) {
      return null;
    }

    const raw = isEffectiveRawValue(widgetConfig, ctx);
    const defaultIcon = widgetConfig.showIcon !== false ? ctx.icons.gitBranch : '';
    const glyph = resolveWidgetGlyph(widgetConfig, defaultIcon);
    const text = raw ? displayBranch : withIcon(glyph, displayBranch);

    let linkUrl: string | undefined;
    if (widgetConfig.clickable === true && !isDetached && branchForUrl) {
      const safeHost = resolveSafeHost(vcs.remoteHost);
      const owner = vcs.remoteOwner?.trim();
      const repo = vcs.remoteRepo?.trim();
      if (safeHost && repo) {
        const ownerPath = owner ? `${encodePathSegments(owner)}/` : '';
        const repoPath = encodePathSegments(repo);
        const encodedBranch = encodePathSegments(branchForUrl);
        linkUrl = sanitizeHttpLinkUrl(
          `https://${safeHost}/${ownerPath}${repoPath}/tree/${encodedBranch}`,
        );
      }
    }

    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg: 'widgets.git',
      linkUrl,
      meta: { codexColor: 'status-branch', detached: isDetached },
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
  compat: {
    claude: 'enriched',
    agy: 'enriched',
    grok: 'enriched',
    codex: 'enriched',
    pi: 'enriched',
  },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: {
    showAheadBehind: true,
    showDiffStat: true,
    showCounts: false,
    part: 'all',
    showClean: false,
    untrackedFiles: 'auto',
  },
  render(widgetConfig, ctx) {
    const vcs = ctx.status.vcs;
    if (!vcs || vcs.statusUnavailable === true) {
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
      vcs.dirty ||
      staged > 0 ||
      unstaged > 0 ||
      untracked > 0 ||
      conflicts > 0 ||
      insertions > 0 ||
      deletions > 0,
    );

    const part = widgetConfig.part ?? 'all';
    const showClean = widgetConfig.showClean === true;
    const raw = isEffectiveRawValue(widgetConfig, ctx);

    if (part !== 'all') {
      let partText: string | null = null;
      let partFg = 'widgets.git';

      switch (part) {
        case 'status':
          if (isDirty) {
            partText = ctx.icons.gitDirty || '*';
            partFg = conflicts > 0 ? 'danger' : 'widgets.gitDirty';
          } else if (showClean) {
            partText = '✓';
            partFg = 'success';
          }
          break;
        case 'insertions':
          if (insertions > 0) {
            partText = raw ? String(insertions) : `+${insertions}`;
            partFg = 'widgets.gitAdded';
          }
          break;
        case 'deletions':
          if (deletions > 0) {
            partText = raw ? String(deletions) : `-${deletions}`;
            partFg = 'widgets.gitRemoved';
          }
          break;
        case 'staged':
          if (staged > 0) {
            partText = raw ? String(staged) : `+${staged}`;
            partFg = 'widgets.gitAdded';
          }
          break;
        case 'unstaged':
          if (unstaged > 0) {
            partText = raw ? String(unstaged) : `~${unstaged}`;
            partFg = 'widgets.gitDirty';
          }
          break;
        case 'untracked':
          if (untracked > 0) {
            partText = raw ? String(untracked) : `?${untracked}`;
            partFg = 'muted';
          }
          break;
        case 'conflicts':
          if (conflicts > 0) {
            partText = raw ? String(conflicts) : `!${conflicts}`;
            partFg = 'danger';
          }
          break;
        case 'ahead-behind':
          if (ahead > 0 || behind > 0) {
            partText = `${ahead > 0 ? `${ctx.icons.gitAhead}${ahead}` : ''}${behind > 0 ? `${ctx.icons.gitBehind}${behind}` : ''}`;
            partFg = 'widgets.git';
          }
          break;
      }

      if (!partText) {
        return null;
      }

      return buildWidgetSegment(widgetConfig, ctx, {
        text: partText,
        defaultPriority: this.defaultPriority,
        defaultFg: partFg,
        meta: { codexColor: 'status-branch', dirty: isDirty, conflicts, part },
      });
    }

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
      if (!showClean) {
        return null;
      }
      return buildWidgetSegment(widgetConfig, ctx, {
        text: '✓',
        defaultPriority: this.defaultPriority,
        defaultFg: 'success',
        meta: { codexColor: 'status-branch', dirty: false, conflicts: 0 },
      });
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

export const gitShaWidget: WidgetDefinition = {
  type: 'git-sha',
  name: 'Git Commit SHA',
  description: 'Short commit hash of the active Git HEAD',
  category: 'workspace-git',
  icon: '🔖',
  defaultPriority: 35,
  compat: {
    claude: 'enriched',
    agy: 'enriched',
    grok: 'enriched',
    codex: 'enriched',
    pi: 'enriched',
  },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: { length: 7, showIcon: true },
  render(widgetConfig, ctx) {
    const sha = ctx.status.vcs?.sha?.trim();
    if (!sha) {
      return null;
    }

    const displaySha =
      widgetConfig.length === 'full'
        ? sha
        : sha.slice(
            0,
            typeof widgetConfig.length === 'number' && widgetConfig.length > 0
              ? widgetConfig.length
              : 7,
          );
    const raw = isEffectiveRawValue(widgetConfig, ctx);
    const defaultIcon = widgetConfig.showIcon !== false ? ctx.icons.sha : '';
    const glyph = resolveWidgetGlyph(widgetConfig, defaultIcon);
    const text = raw ? displaySha : withIcon(glyph, displaySha);

    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg: 'widgets.git',
      meta: { codexColor: 'status-branch', sha },
    });
  },
};

export const gitWorktreeWidget: WidgetDefinition = {
  type: 'git-worktree',
  name: 'Git Worktree',
  description: 'Active linked git worktree name, mode, branch, or original branch',
  category: 'workspace-git',
  icon: '🌳',
  defaultPriority: 52,
  compat: { claude: 'native', agy: 'enriched', grok: 'native', codex: 'enriched', pi: 'enriched' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: { mode: 'name', fishStyle: false },
  render(widgetConfig, ctx) {
    const vcs = ctx.status.vcs;
    if (!vcs) {
      return null;
    }

    const mode = widgetConfig.mode ?? 'name';
    let value: string | undefined;

    if (mode === 'mode') {
      if (vcs.worktreeMode === true || Boolean(vcs.worktree?.trim())) {
        value = 'worktree';
      }
    } else if (mode === 'branch') {
      value =
        vcs.worktreeBranch?.trim() ||
        (vcs.worktreeMode === true || Boolean(vcs.worktree?.trim())
          ? vcs.branch?.trim()
          : undefined);
    } else if (mode === 'original-branch') {
      value = vcs.originalBranch?.trim();
    } else {
      value = vcs.worktree?.trim();
    }

    if (!value) {
      return null;
    }

    const displayValue =
      widgetConfig.fishStyle === true && mode !== 'mode' ? formatFishBranch(value) : value;
    const raw = isEffectiveRawValue(widgetConfig, ctx);
    const glyph = resolveWidgetGlyph(widgetConfig, ctx.icons.gitWorktree);
    const text = raw ? displayValue : withIcon(glyph, displayValue);

    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg: 'widgets.git',
      meta: { codexColor: 'status-branch', mode },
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
  compat: { claude: 'native', agy: 'enriched', grok: 'native', codex: 'enriched', pi: 'enriched' },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: { format: 'owner/repo', clickable: true, ownerOnlyIfFork: false },
  render(widgetConfig, ctx) {
    const host = ctx.status.vcs?.remoteHost?.trim();
    const owner = ctx.status.vcs?.remoteOwner?.trim();
    const repo = ctx.status.vcs?.remoteRepo?.trim();
    const format = widgetConfig.format ?? 'owner/repo';
    const ownerOnlyIfFork = widgetConfig.ownerOnlyIfFork === true;
    const isFork = ctx.status.vcs?.isFork === true;

    let core: string | undefined;
    if (format === 'owner') {
      if (!owner || (ownerOnlyIfFork && !isFork)) {
        return null;
      }
      core = owner;
    } else if (format === 'repo') {
      if (!repo) {
        return null;
      }
      core = repo;
    } else {
      if (!repo) {
        return null;
      }
      const includeOwner = Boolean(owner) && (!ownerOnlyIfFork || isFork);
      core = includeOwner ? `${owner}/${repo}` : repo;
    }

    const raw = isEffectiveRawValue(widgetConfig, ctx);
    const defaultIcon = widgetConfig.showIcon === true ? ctx.icons.gitRemote : '';
    const glyph = resolveWidgetGlyph(widgetConfig, defaultIcon);
    const text = raw ? core : withIcon(glyph, core);

    const clickable = widgetConfig.clickable !== false;
    const safeHost = resolveSafeHost(host);
    const encodedOwner = owner ? encodePathSegments(owner) : undefined;
    const encodedRepo = repo ? encodePathSegments(repo) : undefined;
    const linkUrl =
      clickable && safeHost && encodedRepo
        ? sanitizeHttpLinkUrl(
            `https://${safeHost}/${encodedOwner ? `${encodedOwner}/` : ''}${encodedRepo}`,
          )
        : clickable && safeHost && format === 'owner' && encodedOwner
          ? sanitizeHttpLinkUrl(`https://${safeHost}/${encodedOwner}`)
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
    'Active GitHub PR or GitLab MR number, review state, draft status, title, and clickable URL',
  category: 'workspace-git',
  icon: '🔀',
  defaultPriority: 64,
  compat: {
    claude: 'native',
    agy: 'enriched',
    grok: 'enriched',
    codex: 'enriched',
    pi: 'enriched',
  },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: { showDraft: true, showReview: true, showTitle: false },
  render(widgetConfig, ctx) {
    const pr = ctx.status.vcs?.pr;
    if (!pr || !Number.isFinite(pr.number) || pr.number <= 0) {
      return null;
    }

    const numStr = pr.kind === 'mr' ? `MR #${pr.number}` : `#${pr.number}`;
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

    const raw = isEffectiveRawValue(widgetConfig, ctx);
    let text: string;
    if (raw) {
      text = numStr;
    } else {
      const parts: string[] = [numStr];
      if (showDraft && isDraft) {
        parts.push('draft');
      }
      if (showReview && reviewMarker) {
        parts.push(reviewMarker);
      }
      const title = pr.title?.trim();
      if (widgetConfig.showTitle === true && title) {
        parts.push(title);
      }
      const core = parts.join(' ');
      const defaultIcon = widgetConfig.showIcon === true ? ctx.icons.pr : '';
      const glyph = resolveWidgetGlyph(widgetConfig, defaultIcon);
      text = withIcon(glyph, core);
    }

    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg,
      linkUrl: widgetConfig.clickable !== false ? sanitizeHttpLinkUrl(pr.url) : undefined,
      meta: { codexColor: 'status-branch', kind: pr.kind ?? 'pr' },
    });
  },
};

export const gitCiStatusWidget: WidgetDefinition = {
  type: 'git-ci-status',
  name: 'PR / MR CI Checks',
  description: 'CI check rollup counts (failing, pending, passing) for the active PR or MR',
  category: 'workspace-git',
  icon: '✓',
  defaultPriority: 58,
  compat: {
    claude: 'enriched',
    agy: 'enriched',
    grok: 'enriched',
    codex: 'enriched',
    pi: 'enriched',
  },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: { hideWhenEmpty: true, clickable: false },
  render(widgetConfig, ctx) {
    const pr = ctx.status.vcs?.pr;
    if (!pr || !Number.isFinite(pr.number) || pr.number <= 0) {
      return null;
    }

    const ci = pr.ciChecks;
    const hideWhenEmpty = widgetConfig.hideWhenEmpty !== false;
    if (!ci && (hideWhenEmpty || !isHarnessCompatible(this.compat, ctx.status.harness.id))) {
      return null;
    }

    const failing =
      ci && Number.isFinite(ci.failing) && ci.failing > 0 ? Math.floor(ci.failing) : 0;
    const pending =
      ci && Number.isFinite(ci.pending) && ci.pending > 0 ? Math.floor(ci.pending) : 0;
    const success =
      ci && Number.isFinite(ci.success) && ci.success > 0 ? Math.floor(ci.success) : 0;
    const total = failing + pending + success;

    if (total === 0 && hideWhenEmpty) {
      return null;
    }

    const raw = isEffectiveRawValue(widgetConfig, ctx);
    const isTextIcons = ctx.icons.style === 'text' && !raw;
    const failMark = raw ? '✗' : ctx.icons.ciFail || '✗';
    const pendMark = raw ? '●' : ctx.icons.ciPending || '●';
    const passMark = raw ? '✓' : ctx.icons.ciPass || '✓';
    const fmtItem = (mark: string, count: number): string =>
      isTextIcons ? `${mark}:${count}` : `${mark}${count}`;

    let text: string;
    if (total === 0) {
      text = fmtItem(passMark, 0);
    } else {
      const parts: string[] = [];
      if (failing > 0) parts.push(fmtItem(failMark, failing));
      if (pending > 0) parts.push(fmtItem(pendMark, pending));
      if (success > 0) parts.push(fmtItem(passMark, success));
      text = parts.join(' ');
    }

    const defaultFg =
      total === 0
        ? 'muted'
        : failing > 0 || ci?.state === 'failing'
          ? 'danger'
          : pending > 0 || ci?.state === 'pending'
            ? 'warn'
            : 'success';

    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg,
      defaultDim: total === 0 ? true : undefined,
      linkUrl: widgetConfig.clickable === true ? sanitizeHttpLinkUrl(pr.url) : undefined,
      meta: {
        codexColor: 'status-branch',
        state: ci?.state,
        failing,
        pending,
        success,
      },
    });
  },
};

export const gitForkWidget: WidgetDefinition = {
  type: 'git-fork',
  name: 'Upstream / Fork',
  description: 'Fork badge or upstream repository owner/name with clickable HTTPS URL',
  category: 'workspace-git',
  icon: '⑂',
  defaultPriority: 34,
  compat: {
    claude: 'enriched',
    agy: 'enriched',
    grok: 'enriched',
    codex: 'enriched',
    pi: 'enriched',
  },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: { mode: 'badge', clickable: true },
  render(widgetConfig, ctx) {
    const vcs = ctx.status.vcs;
    if (!vcs || vcs.isFork !== true) {
      return null;
    }

    const host = vcs.upstreamHost?.trim();
    const owner = vcs.upstreamOwner?.trim();
    const repo = vcs.upstreamRepo?.trim();
    const mode =
      widgetConfig.mode === 'upstream-owner' ||
      widgetConfig.mode === 'upstream-repo' ||
      widgetConfig.mode === 'upstream-owner/repo'
        ? widgetConfig.mode
        : 'badge';
    const raw = isEffectiveRawValue(widgetConfig, ctx);

    let text: string;
    if (mode === 'badge') {
      const badgeGlyph =
        widgetConfig.glyph && widgetConfig.glyph.length > 0
          ? widgetConfig.glyph
          : ctx.icons.fork || '⑂';
      text = raw ? '⑂' : badgeGlyph;
    } else if (mode === 'upstream-owner') {
      if (!owner) {
        return null;
      }
      const defaultIcon = widgetConfig.showIcon === true ? ctx.icons.fork || '⑂' : '';
      const glyph = resolveWidgetGlyph(widgetConfig, defaultIcon);
      text = raw ? owner : withIcon(glyph, owner);
    } else if (mode === 'upstream-repo') {
      if (!repo) {
        return null;
      }
      const defaultIcon = widgetConfig.showIcon === true ? ctx.icons.fork || '⑂' : '';
      const glyph = resolveWidgetGlyph(widgetConfig, defaultIcon);
      text = raw ? repo : withIcon(glyph, repo);
    } else {
      if (!repo) {
        return null;
      }
      const core = owner ? `${owner}/${repo}` : repo;
      const defaultIcon = widgetConfig.showIcon === true ? ctx.icons.fork || '⑂' : '';
      const glyph = resolveWidgetGlyph(widgetConfig, defaultIcon);
      text = raw ? core : withIcon(glyph, core);
    }

    const clickable = widgetConfig.clickable !== false;
    const safeHost = resolveSafeHost(host);
    const encodedOwner = owner ? encodePathSegments(owner) : undefined;
    const encodedRepo = repo ? encodePathSegments(repo) : undefined;
    const linkUrl =
      clickable && safeHost && encodedRepo
        ? sanitizeHttpLinkUrl(
            `https://${safeHost}/${encodedOwner ? `${encodedOwner}/` : ''}${encodedRepo}`,
          )
        : clickable && safeHost && mode === 'upstream-owner' && encodedOwner
          ? sanitizeHttpLinkUrl(`https://${safeHost}/${encodedOwner}`)
          : undefined;

    return buildWidgetSegment(widgetConfig, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg: 'widgets.git',
      linkUrl,
      meta: {
        codexColor: 'status-branch',
        isFork: true,
        mode,
        upstreamOwner: owner,
        upstreamRepo: repo,
      },
    });
  },
};

export const vcsRevisionWidget: WidgetDefinition = {
  type: 'vcs-revision',
  name: 'JJ / VCS Revision',
  description: 'Jujutsu change ID (with optional description) or fallback Git commit SHA',
  category: 'workspace-git',
  icon: '📌',
  defaultPriority: 42,
  compat: {
    claude: 'enriched',
    agy: 'enriched',
    grok: 'enriched',
    codex: 'enriched',
    pi: 'enriched',
  },
  supportsRawValue: true,
  supportsCustomLabel: true,
  defaultOptions: { showDescription: false, maxLength: 32, showIcon: true },
  render(widgetConfig, ctx) {
    const vcs = ctx.status.vcs;
    if (!vcs) {
      return null;
    }

    const changeId = vcs.jjChangeId?.trim();
    const sha = vcs.sha?.trim();
    const revision = changeId || (sha ? sha.slice(0, 7) : undefined);
    if (!revision) {
      return null;
    }

    const desc = vcs.jjDescription?.trim();
    const body = widgetConfig.showDescription === true && desc ? `${revision} ${desc}` : revision;
    const raw = isEffectiveRawValue(widgetConfig, ctx);
    const defaultIcon = widgetConfig.showIcon !== false ? ctx.icons.revision : '';
    const glyph = resolveWidgetGlyph(widgetConfig, defaultIcon);
    const text = raw ? body : withIcon(glyph, body);

    return buildWidgetSegment({ ...widgetConfig, maxLength: widgetConfig.maxLength ?? 32 }, ctx, {
      text,
      defaultPriority: this.defaultPriority,
      defaultFg: 'widgets.git',
      meta: {
        codexColor: 'status-branch',
        vcsType: vcs.type,
        revision,
        isJj: Boolean(changeId),
      },
    });
  },
};

export const GIT_WIDGETS: WidgetDefinition[] = [
  gitBranchWidget,
  gitChangesWidget,
  gitShaWidget,
  gitWorktreeWidget,
  gitRemoteWidget,
  prStatusWidget,
  gitCiStatusWidget,
  gitForkWidget,
  vcsRevisionWidget,
];
