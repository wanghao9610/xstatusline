import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli } from '../src/cli.js';
import { runGitRefreshCommand } from '../src/commands/git-refresh-cmd.js';
import { parsePayload } from '../src/adapters/registry.js';
import { createDefaultConfig } from '../src/config/defaults.js';
import { resolveGitProbeRequirements, runPipeline } from '../src/core/pipeline.js';
import { writeCache } from '../src/enrichers/cache.js';
import { CLAUDE_STATUS_SUMMARY_URL, enrichClaudeStatus } from '../src/enrichers/claude-status.js';
import {
  DEFAULT_GIT_TIMEOUT_MS,
  GIT_BACKOFF_SCHEDULE_MS,
  SELF_HEAL_UNTRACKED_INTERVAL_MS,
  computeGitBackoffMs,
  enrichGit,
  probeGitStatus,
  readGitHeadFallback,
  readGitMtimeFingerprint,
  readGitRemotesFromConfig,
  resolveGitDir,
  resolveWorkspaceCwd,
  type GitBackgroundRefreshRequest,
} from '../src/enrichers/git.js';
import { acquireProcLock, isProcLockBusy, releaseProcLock } from '../src/utils/proc-lock.js';
import { getIconSet, getTheme } from '../src/render/themes.js';
import { customCommandWidget } from '../src/widgets/custom.js';
import {
  gitBranchWidget,
  gitChangesWidget,
  gitForkWidget,
  gitRemoteWidget,
} from '../src/widgets/git.js';
import {
  enrichReview,
  parseGitHubCiChecks,
  parseGitHubPrJson,
  parseGitLabCiChecks,
  parseGitLabMrJson,
} from '../src/enrichers/review.js';
import { enrichJj, probeJjStatus } from '../src/enrichers/jj.js';

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initGitRepo(branch = 'main'): string {
  const repoDir = createTempDir('xsl-git-ci-repo-');
  execFileSync('git', ['init', '-b', branch], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, 'README.md'), 'hello\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'initial commit'], { cwd: repoDir, stdio: 'ignore' });
  return repoDir;
}

function bumpMtime(filePath: string, offsetSeconds: number): void {
  const stat = fs.statSync(filePath);
  const nextSec = stat.mtimeMs / 1000 + offsetSeconds;
  fs.utimesSync(filePath, nextSec, nextSec);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Git enricher: lock safety, mtime cache invalidation, worktrees, repoRoot, upstream/isFork', () => {
  it('always passes --no-optional-locks on every git invocation', async () => {
    const repoDir = createTempDir('xsl-git-locks-');
    const cacheDir = createTempDir('xsl-git-locks-cache-');
    const seenArgs: string[][] = [];

    const probed = await probeGitStatus(repoDir, {
      cacheDir,
      cacheTtlMs: 0,
      execGit: async (args) => {
        seenArgs.push(args);
        if (args.includes('status')) {
          return '# branch.oid 1234567890abcdef\n# branch.head main\n';
        }
        if (args.includes('rev-parse')) {
          return `.git\n.git\n${repoDir}\n`;
        }
        if (args.includes('origin')) {
          return 'git@github.com:alice/repo.git\n';
        }
        if (args.includes('upstream')) {
          return 'https://github.com/org/repo.git\n';
        }
        return '';
      },
    });

    expect(seenArgs.length).toBeGreaterThanOrEqual(5);
    for (const args of seenArgs) {
      expect(args[0]).toBe('--no-optional-locks');
    }
    expect(probed?.branch).toBe('main');
    expect(probed?.repoRoot).toBe(path.resolve(repoDir));
    expect(probed?.isFork).toBe(true);
  });

  it('resolves .git directory from subdirectories and linked worktree .git files (absolute and relative gitdir)', () => {
    const repoDir = initGitRepo();
    const nested = path.join(repoDir, 'a', 'b', 'c');
    fs.mkdirSync(nested, { recursive: true });

    expect(resolveGitDir(repoDir)).toBe(path.join(path.resolve(repoDir), '.git'));
    expect(resolveGitDir(nested)).toBe(path.join(path.resolve(repoDir), '.git'));

    // Real linked git worktree (.git file with gitdir: pointer)
    const wtDir = path.join(createTempDir('xsl-git-wt-parent-'), 'wt-alpha');
    execFileSync('git', ['worktree', 'add', '-b', 'feat/wt', wtDir], {
      cwd: repoDir,
      stdio: 'ignore',
    });
    const resolvedWtGitDir = resolveGitDir(wtDir);
    expect(resolvedWtGitDir).toBeTruthy();
    expect(resolvedWtGitDir).toContain(path.join('worktrees', 'wt-alpha'));
    expect(fs.existsSync(path.join(resolvedWtGitDir!, 'HEAD'))).toBe(true);
    expect(fs.existsSync(path.join(resolvedWtGitDir!, 'index'))).toBe(true);

    // Relative gitdir pointer (e.g. git submodules / relative worktrees)
    const relParent = createTempDir('xsl-git-rel-');
    const targetGitDir = path.join(relParent, 'actual-git-dir');
    const subRepo = path.join(relParent, 'sub-mod');
    fs.mkdirSync(targetGitDir, { recursive: true });
    fs.mkdirSync(subRepo, { recursive: true });
    fs.writeFileSync(path.join(subRepo, '.git'), 'gitdir: ../actual-git-dir\n', 'utf8');
    expect(resolveGitDir(subRepo)).toBe(path.resolve(targetGitDir));

    // Non-git directory returns null
    const nonGit = createTempDir('xsl-git-non-');
    expect(resolveGitDir(nonGit)).toBeNull();
    expect(readGitMtimeFingerprint(nonGit)).toBeNull();
  });

  it('persists cacheTtlSeconds=0 across long time intervals and invalidates immediately when .git/HEAD or .git/index mtime changes', async () => {
    const repoDir = initGitRepo('main');
    const cacheDir = createTempDir('xsl-git-mtime0-cache-');
    const gitDir = resolveGitDir(repoDir)!;
    const headPath = path.join(gitDir, 'HEAD');
    const indexPath = path.join(gitDir, 'index');

    let execCount = 0;
    let fakeBranch = 'main';
    let fakeStaged = 0;
    const execGit = async (args: string[]): Promise<string> => {
      if (args.includes('status')) {
        execCount += 1;
        const stagedLine =
          fakeStaged > 0 ? '1 A. N... 000000 100644 100644 0000000 1111111 staged.txt\n' : '';
        return `# branch.oid a1b2c3d4e5f60000\n# branch.head ${fakeBranch}\n${stagedLine}`;
      }
      if (args.includes('rev-parse')) {
        return `.git\n.git\n${repoDir}\n`;
      }
      throw new Error('no remote');
    };

    const t0 = 1_796_200_000_000;
    const first = await probeGitStatus(repoDir, {
      cacheDir,
      cacheTtlSeconds: 0,
      now: t0,
      execGit,
    });
    expect(execCount).toBe(1);
    expect(first?.branch).toBe('main');

    // Advance clock by 30 days with unchanged .git/HEAD and .git/index -> still served from cache!
    fakeBranch = 'should-not-be-read';
    const thirtyDaysLater = await probeGitStatus(repoDir, {
      cacheDir,
      cacheTtlSeconds: 0,
      now: t0 + 30 * 24 * 60 * 60 * 1000,
      execGit,
    });
    expect(execCount).toBe(1);
    expect(thirtyDaysLater?.branch).toBe('main');

    // Touch .git/HEAD mtime -> invalidates immediately!
    fakeBranch = 'feat/new-head';
    bumpMtime(headPath, 10);
    const afterHeadChange = await probeGitStatus(repoDir, {
      cacheDir,
      cacheTtlSeconds: 0,
      now: t0 + 30 * 24 * 60 * 60 * 1000 + 50,
      execGit,
    });
    expect(execCount).toBe(2);
    expect(afterHeadChange?.branch).toBe('feat/new-head');

    // Touch .git/index mtime -> invalidates immediately!
    fakeStaged = 1;
    bumpMtime(indexPath, 10);
    const afterIndexChange = await probeGitStatus(repoDir, {
      cacheDir,
      cacheTtlSeconds: 0,
      now: t0 + 30 * 24 * 60 * 60 * 1000 + 100,
      execGit,
    });
    expect(execCount).toBe(3);
    expect(afterIndexChange?.staged).toBe(1);
  });

  it('invalidates cacheTtlSeconds>0 early on .git/HEAD or .git/index change and expires normally after TTL', async () => {
    const repoDir = initGitRepo('main');
    const cacheDir = createTempDir('xsl-git-ttl-cache-');
    const gitDir = resolveGitDir(repoDir)!;
    const indexPath = path.join(gitDir, 'index');

    let statusCalls = 0;
    const execGit = async (args: string[]): Promise<string> => {
      if (args.includes('status')) {
        statusCalls += 1;
        return `# branch.oid 9999999999999999\n# branch.head branch-${statusCalls}\n`;
      }
      if (args.includes('rev-parse')) {
        return `.git\n.git\n${repoDir}\n`;
      }
      throw new Error('no remote');
    };

    const t0 = 1_796_300_000_000;
    const r1 = await probeGitStatus(repoDir, {
      cacheDir,
      cacheTtlSeconds: 60,
      now: t0,
      execGit,
    });
    expect(statusCalls).toBe(1);
    expect(r1?.branch).toBe('branch-1');

    // Within 60s TTL and unchanged mtime -> cache hit
    const r2 = await probeGitStatus(repoDir, {
      cacheDir,
      cacheTtlSeconds: 60,
      now: t0 + 10_000,
      execGit,
    });
    expect(statusCalls).toBe(1);
    expect(r2?.branch).toBe('branch-1');

    // Within 60s TTL but .git/index mtime changed -> early invalidation!
    bumpMtime(indexPath, 15);
    const r3 = await probeGitStatus(repoDir, {
      cacheDir,
      cacheTtlSeconds: 60,
      now: t0 + 11_000,
      execGit,
    });
    expect(statusCalls).toBe(2);
    expect(r3?.branch).toBe('branch-2');

    // Past 60s TTL -> normal age expiry even without mtime change
    const r4 = await probeGitStatus(repoDir, {
      cacheDir,
      cacheTtlSeconds: 60,
      now: t0 + 80_000,
      execGit,
    });
    expect(statusCalls).toBe(3);
    expect(r4?.branch).toBe('branch-3');
  });

  it('invalidates linked worktree cache when the linked gitdir HEAD or index mtime changes', async () => {
    const repoDir = initGitRepo('main');
    const wtDir = path.join(createTempDir('xsl-git-wt-mtime-'), 'linked-wt');
    execFileSync('git', ['worktree', 'add', '-b', 'wt-one', wtDir], {
      cwd: repoDir,
      stdio: 'ignore',
    });
    const cacheDir = createTempDir('xsl-git-wt-cache-');
    const wtGitDir = resolveGitDir(wtDir)!;

    const t0 = 1_796_400_000_000;
    const initial = await probeGitStatus(wtDir, {
      timeoutMs: 2000,
      cacheTtlSeconds: 0,
      cacheDir,
      now: t0,
    });
    expect(initial?.branch).toBe('wt-one');
    expect(initial?.worktree).toBe('linked-wt');

    // Switch branch in linked worktree (updates linked gitdir HEAD)
    execFileSync('git', ['checkout', '-b', 'wt-two'], { cwd: wtDir, stdio: 'ignore' });
    bumpMtime(path.join(wtGitDir, 'HEAD'), 5);

    const updated = await probeGitStatus(wtDir, {
      timeoutMs: 2000,
      cacheTtlSeconds: 0,
      cacheDir,
      now: t0 + 100,
    });
    expect(updated?.branch).toBe('wt-two');
    expect(updated?.worktree).toBe('linked-wt');
  });

  it('probes repoRoot, upstream remote, and derives isFork across fork and non-fork repos', async () => {
    const repoDir = initGitRepo('main');
    const nestedDir = path.join(repoDir, 'packages', 'app');
    fs.mkdirSync(nestedDir, { recursive: true });
    const cacheDir = createTempDir('xsl-git-fork-cache-');

    // Fork: origin owner differs from upstream owner
    execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:alice/xstatusline.git'], {
      cwd: repoDir,
    });
    execFileSync(
      'git',
      ['remote', 'add', 'upstream', 'https://github.com/wanghao9610/xstatusline.git'],
      { cwd: repoDir },
    );

    const baseCtx = parsePayload({ cwd: nestedDir }, { harness: 'claude' });
    const enrichedFork = await enrichGit(baseCtx, {
      timeoutMs: 2000,
      cacheTtlMs: 0,
      cacheDir,
    });

    expect(enrichedFork.workspace.repoRoot).toBe(fs.realpathSync(repoDir));
    expect(enrichedFork.vcs?.remoteHost).toBe('github.com');
    expect(enrichedFork.vcs?.remoteOwner).toBe('alice');
    expect(enrichedFork.vcs?.remoteRepo).toBe('xstatusline');
    expect(enrichedFork.vcs?.upstreamHost).toBe('github.com');
    expect(enrichedFork.vcs?.upstreamOwner).toBe('wanghao9610');
    expect(enrichedFork.vcs?.upstreamRepo).toBe('xstatusline');
    expect(enrichedFork.vcs?.isFork).toBe(true);

    // Preserves pre-existing workspace.repoRoot when already present
    const withNativeRoot = {
      ...baseCtx,
      workspace: { ...baseCtx.workspace, repoRoot: '/native/root' },
    };
    const preserved = await enrichGit(withNativeRoot, {
      timeoutMs: 2000,
      cacheTtlMs: 0,
      cacheDir,
    });
    expect(preserved.workspace.repoRoot).toBe('/native/root');

    // Same host/owner/repo with different scheme & casing -> NOT a fork (isFork === false)
    execFileSync(
      'git',
      ['remote', 'set-url', 'upstream', 'https://GitHub.com/ALICE/XStatusline.git'],
      { cwd: repoDir },
    );
    const sameRepo = await probeGitStatus(repoDir, {
      timeoutMs: 2000,
      cacheTtlMs: 0,
      cacheDir,
    });
    expect(sameRepo?.upstreamOwner).toBe('ALICE');
    expect(sameRepo?.isFork).toBe(false);

    // Different host (e.g. GitLab mirror vs GitHub upstream) -> isFork === true
    execFileSync(
      'git',
      ['remote', 'set-url', 'upstream', 'https://gitlab.com/alice/xstatusline.git'],
      { cwd: repoDir },
    );
    const hostDiff = await probeGitStatus(repoDir, {
      timeoutMs: 2000,
      cacheTtlMs: 0,
      cacheDir,
    });
    expect(hostDiff?.upstreamHost).toBe('gitlab.com');
    expect(hostDiff?.isFork).toBe(true);

    // No upstream remote -> upstream fields and isFork omitted
    execFileSync('git', ['remote', 'remove', 'upstream'], { cwd: repoDir });
    const noUpstream = await probeGitStatus(repoDir, {
      timeoutMs: 2000,
      cacheTtlMs: 0,
      cacheDir,
    });
    expect(noUpstream?.upstreamHost).toBeUndefined();
    expect(noUpstream?.upstreamOwner).toBeUndefined();
    expect(noUpstream?.upstreamRepo).toBeUndefined();
    expect(noUpstream?.isFork).toBeUndefined();
  });

  it('uses a realistic default timeout (>= 1500ms), never caches isRepo=false on timeout/maxBuffer, and self-heals poisoned negative caches', async () => {
    const repoDir = initGitRepo('main');
    const cacheDir = createTempDir('xsl-git-poison-cache-');
    const seenTimeouts: number[] = [];

    // 1. Default timeout when omitted must be >= 1500ms (never 200ms); on a real repo with
    // readable `.git/config` (no includes), only `status` and `diff` subprocesses are spawned
    // (skipping `rev-parse` and `remote get-url`).
    const seenArgs: string[][] = [];
    await probeGitStatus(repoDir, {
      cacheDir,
      cacheTtlMs: 0,
      execGit: async (args, _cwd, timeoutMs) => {
        seenArgs.push(args);
        seenTimeouts.push(timeoutMs);
        if (args.includes('status')) {
          return '# branch.oid 1234567890abcdef\n# branch.head main\n';
        }
        if (args.includes('rev-parse')) {
          return `.git\n.git\n${repoDir}\n`;
        }
        return '';
      },
    });
    expect(DEFAULT_GIT_TIMEOUT_MS).toBeGreaterThanOrEqual(1500);
    expect(seenTimeouts).toHaveLength(2);
    expect(seenArgs.some((a) => a.includes('rev-parse'))).toBe(false);
    expect(seenArgs.some((a) => a.includes('remote'))).toBe(false);
    for (const t of seenTimeouts) {
      expect(t).toBe(DEFAULT_GIT_TIMEOUT_MS);
    }

    // 2. Seed a legacy poisoned `{ isRepo: false, fingerprint }` cache entry on disk (as older 200ms timeouts wrote)
    const fp = readGitMtimeFingerprint(repoDir)!;
    const t0 = 1_796_500_000_000;
    writeCache(
      'git',
      path.resolve(repoDir),
      { isRepo: false, fingerprint: fp },
      1000 * 365 * 24 * 60 * 60 * 1000,
      { cacheDir, now: t0 },
    );

    // Self-heals immediately on read even under cacheTtlSeconds=0 (mtime-only)
    const healed = await probeGitStatus(repoDir, {
      cacheDir,
      cacheTtlSeconds: 0,
      now: t0 + 100,
      execGit: async (args) => {
        if (args.includes('status')) {
          return '# branch.oid aabbccdd11223344\n# branch.head main\n# branch.ab +14 -0\n1 .M N... 100644 100644 100644 111 222 app.ts\n';
        }
        if (args.includes('diff')) {
          return '842\t534\tapp.ts\n';
        }
        if (args.includes('rev-parse')) {
          return `.git\n.git\n${repoDir}\n`;
        }
        throw new Error('no remote');
      },
    });
    expect(healed?.branch).toBe('main');
    expect(healed?.dirty).toBe(true);
    expect(healed?.insertions).toBe(842);
    expect(healed?.deletions).toBe(534);
    expect(healed?.ahead).toBe(14);

    // 3. Even if git times out in a non-git dir, never negative-cache the transient timeout
    const plainDir = createTempDir('xsl-git-transient-plain-');
    let plainAttempts = 0;
    const timeoutErr = Object.assign(new Error('Command timed out'), {
      killed: true,
      signal: 'SIGTERM',
    });
    const transientRes = await probeGitStatus(plainDir, {
      cacheDir,
      cacheTtlSeconds: 60,
      now: t0,
      execGit: async () => {
        plainAttempts += 1;
        throw timeoutErr;
      },
    });
    expect(transientRes).toBeNull();
    const retryRes = await probeGitStatus(plainDir, {
      cacheDir,
      cacheTtlSeconds: 60,
      now: t0 + 500,
      execGit: async () => {
        plainAttempts += 1;
        throw new Error('fatal: not a git repository');
      },
    });
    expect(retryRes).toBeNull();
    // Both attempts ran (timeout did NOT poison negative cache)
    expect(plainAttempts).toBeGreaterThanOrEqual(10);
  });

  it('falls back to Tier-2 tracked-only status on timeout/maxBuffer, applies exponential backoff, and self-heals under cacheTtlSeconds=0', async () => {
    const repoDir = initGitRepo('main');
    const cacheDir = createTempDir('xsl-git-tier2-cache-');
    const gitDir = resolveGitDir(repoDir)!;
    const t0 = 1_796_510_000_000;
    let fullStatusAttempts = 0;
    let tier2Attempts = 0;
    let shouldTimeoutFullStatus = true;

    const execGit = async (args: string[]): Promise<string> => {
      if (args.includes('status')) {
        if (args.includes('--untracked-files=no')) {
          tier2Attempts += 1;
          return [
            '# branch.oid 1122334455667788',
            '# branch.head main',
            '# branch.ab +14 -0',
            '1 .M N... 100644 100644 100644 111 222 src/main.py',
          ].join('\n');
        }
        fullStatusAttempts += 1;
        if (shouldTimeoutFullStatus) {
          throw Object.assign(new Error('stdout maxBuffer length exceeded'), {
            code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
          });
        }
        return [
          '# branch.oid 1122334455667788',
          '# branch.head main',
          '# branch.ab +14 -0',
          '1 .M N... 100644 100644 100644 111 222 src/main.py',
          '? untracked.py',
        ].join('\n');
      }
      if (args.includes('diff')) {
        return '842\t534\tsrc/main.py\n';
      }
      if (args.includes('rev-parse')) {
        return `.git\n.git\n${repoDir}\n`;
      }
      throw new Error('no remote');
    };

    const degraded = await probeGitStatus(repoDir, {
      cacheDir,
      cacheTtlSeconds: 0,
      now: t0,
      execGit,
    });
    expect(fullStatusAttempts).toBe(1);
    expect(tier2Attempts).toBe(1);
    expect(degraded?.branch).toBe('main');
    expect(degraded?.dirty).toBe(true);
    expect(degraded?.insertions).toBe(842);
    expect(degraded?.deletions).toBe(534);
    expect(degraded?.ahead).toBe(14);
    expect(degraded?.untracked).toBe(0);

    // Within 15s backoff window (unchanged mtimes), serves degraded cache without re-running git
    const withinBackoff = await probeGitStatus(repoDir, {
      cacheDir,
      cacheTtlSeconds: 0,
      now: t0 + GIT_BACKOFF_SCHEDULE_MS[0] - 5_000,
      execGit,
    });
    expect(fullStatusAttempts).toBe(1);
    expect(tier2Attempts).toBe(1);
    expect(withinBackoff?.branch).toBe('main');

    // Past 15s backoff on a known slowRepo under `untracked: 'auto'`, skips wasted full status
    // and runs direct `-uno` (fast `-uno` success #1).
    shouldTimeoutFullStatus = false;
    const directUno1 = await probeGitStatus(repoDir, {
      cacheDir,
      cacheTtlSeconds: 0,
      now: t0 + GIT_BACKOFF_SCHEDULE_MS[0] + 1_000,
      execGit,
    });
    expect(fullStatusAttempts).toBe(1);
    expect(tier2Attempts).toBe(2);
    expect(directUno1?.untracked).toBe(0);

    // Index mtime change triggers fast `-uno` success #2
    bumpMtime(path.join(gitDir, 'index'), 5);
    const directUno2 = await probeGitStatus(repoDir, {
      cacheDir,
      cacheTtlSeconds: 0,
      now: t0 + GIT_BACKOFF_SCHEDULE_MS[0] + 5_000,
      execGit,
    });
    expect(fullStatusAttempts).toBe(1);
    expect(tier2Attempts).toBe(3);
    expect(directUno2?.untracked).toBe(0);

    // After >= 2 fast `-uno` successes AND SELF_HEAL_UNTRACKED_INTERVAL_MS (10m) since last
    // full untracked attempt, attempts ONE full `--untracked-files=normal` self-heal probe!
    const recovered = await probeGitStatus(repoDir, {
      cacheDir,
      cacheTtlSeconds: 0,
      now: t0 + SELF_HEAL_UNTRACKED_INTERVAL_MS + GIT_BACKOFF_SCHEDULE_MS[0] + 6_000,
      execGit,
    });
    expect(fullStatusAttempts).toBe(2);
    expect(recovered?.untracked).toBe(1);
    expect(recovered?.insertions).toBe(842);
  });

  it('falls back to Tier-3 .git/HEAD + live diff/rev-parse on cold double-timeout and stale positive cache on warm double-timeout', async () => {
    const repoDir = initGitRepo('main');
    const cacheDir = createTempDir('xsl-git-tier3-cache-');
    const gitDir = resolveGitDir(repoDir)!;
    const headSha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: repoDir,
      encoding: 'utf8',
    }).trim();

    // Direct zero-subprocess HEAD fallback works for loose ref, packed-refs, detached HEAD, and linked worktree
    expect(readGitHeadFallback(gitDir)).toEqual({ branch: 'main', sha: headSha.slice(0, 7) });

    // Pack refs so loose refs/heads/main is removed and packed-refs resolution is exercised
    execFileSync('git', ['pack-refs', '--all'], { cwd: repoDir });
    expect(fs.existsSync(path.join(gitDir, 'refs', 'heads', 'main'))).toBe(false);
    expect(readGitHeadFallback(gitDir)).toEqual({ branch: 'main', sha: headSha.slice(0, 7) });

    const t0 = 1_796_520_000_000;
    const timeoutErr = Object.assign(new Error('timeout'), { killed: true, signal: 'SIGTERM' });

    // 1. Cold start: both full and tracked-only `git status` time out, while `diff` + `rev-parse` succeed
    const coldFallback = await probeGitStatus(repoDir, {
      cacheDir,
      cacheTtlSeconds: 2,
      now: t0,
      execGit: async (args) => {
        if (args.includes('status')) {
          throw timeoutErr;
        }
        if (args.includes('diff')) {
          return '842\t534\tREADME.md\n';
        }
        if (args.includes('rev-parse')) {
          return `.git\n.git\n${repoDir}\n`;
        }
        throw new Error('no remote');
      },
    });
    expect(coldFallback?.branch).toBe('main');
    expect(coldFallback?.sha).toBe(headSha.slice(0, 7));
    expect(coldFallback?.dirty).toBe(true);
    expect(coldFallback?.insertions).toBe(842);
    expect(coldFallback?.deletions).toBe(534);
    expect(coldFallback?.repoRoot).toBe(fs.realpathSync(repoDir));

    // 2. Within initial 15s backoff (unchanged mtimes), serves fallback without re-spawning git;
    // once backoff elapses, retries cleanly and seeds positive cache.
    let backoffSpyCalls = 0;
    const duringBackoff = await probeGitStatus(repoDir, {
      cacheDir,
      cacheTtlSeconds: 2,
      now: t0 + 100,
      execGit: async () => {
        backoffSpyCalls += 1;
        throw new Error('must not spawn during active backoff');
      },
    });
    expect(backoffSpyCalls).toBe(0);
    expect(duringBackoff?.branch).toBe('main');

    const warmOk = await probeGitStatus(repoDir, {
      cacheDir,
      cacheTtlSeconds: 2,
      now: t0 + GIT_BACKOFF_SCHEDULE_MS[0] + 1_000,
      execGit: async (args) => {
        if (args.includes('status')) {
          return `# branch.oid ${headSha}\n# branch.head main\n# branch.ab +14 -0\n1 .M N... 100644 100644 100644 111 222 README.md\n`;
        }
        if (args.includes('diff')) {
          return '100\t20\tREADME.md\n';
        }
        if (args.includes('rev-parse')) {
          return `.git\n.git\n${repoDir}\n`;
        }
        throw new Error('no remote');
      },
    });
    expect(warmOk?.ahead).toBe(14);
    expect(warmOk?.insertions).toBe(100);

    // 3. After TTL expires, both status tiers time out -> serves stale positive cache (preserving ahead=14) merged with live diff
    const staleServed = await probeGitStatus(repoDir, {
      cacheDir,
      cacheTtlSeconds: 2,
      now: t0 + GIT_BACKOFF_SCHEDULE_MS[0] + 10_000,
      execGit: async (args) => {
        if (args.includes('status')) {
          throw timeoutErr;
        }
        if (args.includes('diff')) {
          return '250\t40\tREADME.md\n';
        }
        throw timeoutErr;
      },
    });
    expect(staleServed?.branch).toBe('main');
    expect(staleServed?.ahead).toBe(14);
    expect(staleServed?.insertions).toBe(250);
    expect(staleServed?.deletions).toBe(40);
    expect(staleServed?.dirty).toBe(true);

    // 4. Branch switched on disk (breaks backoff early) + double-timeout -> stale fallback updates
    // branch from .git/HEAD, clears old branch's ahead/behind/diff stats, and merges live remote
    // metadata (including via `git remote get-url` fallback when `.git/config` has `[include]`).
    fs.appendFileSync(path.join(gitDir, 'config'), '\n[include]\n\tpath = extra.gitconfig\n');
    execFileSync('git', ['checkout', '-b', 'feat/switched'], { cwd: repoDir, stdio: 'ignore' });
    const switchedFallback = await probeGitStatus(repoDir, {
      cacheDir,
      cacheTtlSeconds: 2,
      now: t0 + GIT_BACKOFF_SCHEDULE_MS[0] + 15_000,
      execGit: async (args) => {
        if (args.includes('origin')) {
          return 'git@github.com:liveorg/liverepo.git\n';
        }
        if (args.includes('status')) {
          throw timeoutErr;
        }
        throw timeoutErr;
      },
    });
    expect(switchedFallback?.branch).toBe('feat/switched');
    expect(switchedFallback?.ahead).toBeUndefined();
    expect(switchedFallback?.behind).toBeUndefined();
    expect(switchedFallback?.staged).toBe(0);
    expect(switchedFallback?.dirty).toBe(false);
    expect(switchedFallback?.insertions).toBeUndefined();
    expect(switchedFallback?.deletions).toBeUndefined();
    // Live remote metadata is merged even on stale-cache fallback
    expect(switchedFallback?.remoteOwner).toBe('liveorg');
    expect(switchedFallback?.remoteRepo).toBe('liverepo');

    // 4b. Same-branch commit (SHA changes while branch stays 'main') -> clears pre-commit dirty/ahead/diff stats
    execFileSync('git', ['checkout', 'main'], { cwd: repoDir, stdio: 'ignore' });
    fs.writeFileSync(path.join(repoDir, 'README.md'), 'hello\ncommitted\n', 'utf8');
    execFileSync('git', ['add', 'README.md'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'second commit'], { cwd: repoDir, stdio: 'ignore' });
    const newHeadSha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: repoDir,
      encoding: 'utf8',
    }).trim();
    const afterCommitFallback = await probeGitStatus(repoDir, {
      cacheDir,
      cacheTtlSeconds: 2,
      now: t0 + GIT_BACKOFF_SCHEDULE_MS[0] + 20_000,
      execGit: async () => {
        throw timeoutErr;
      },
    });
    expect(afterCommitFallback?.branch).toBe('main');
    expect(afterCommitFallback?.sha).toBe(newHeadSha.slice(0, 7));
    expect(afterCommitFallback?.dirty).toBe(false);
    expect(afterCommitFallback?.ahead).toBeUndefined();
    expect(afterCommitFallback?.insertions).toBeUndefined();
    expect(afterCommitFallback?.deletions).toBeUndefined();

    // 5. Detached HEAD fallback reads short SHA as branch
    execFileSync('git', ['checkout', '--detach', headSha], { cwd: repoDir, stdio: 'ignore' });
    expect(readGitHeadFallback(gitDir)).toEqual({
      branch: headSha.slice(0, 7),
      sha: headSha.slice(0, 7),
    });
  });

  it('skips unborn-HEAD diff retries when git diff times out on a committed repo, handles fake empty .git dirs, symlinks, and projectDir fallback', async () => {
    const repoDir = initGitRepo('main');
    const cacheDir = createTempDir('xsl-git-edge-cache-');
    const t0 = 1_796_530_000_000;
    const diffCalls: string[][] = [];
    const timeoutErr = Object.assign(new Error('timeout'), { killed: true, signal: 'SIGTERM' });

    const diffTimeoutRes = await probeGitStatus(repoDir, {
      cacheDir,
      cacheTtlSeconds: 0,
      now: t0,
      execGit: async (args) => {
        if (args.includes('diff')) {
          diffCalls.push(args);
          throw timeoutErr;
        }
        if (args.includes('status')) {
          return '# branch.oid 1234567890abcdef\n# branch.head main\n1 .M N... 100644 100644 100644 111 222 README.md\n';
        }
        if (args.includes('rev-parse')) {
          return `.git\n.git\n${repoDir}\n`;
        }
        throw new Error('no remote');
      },
    });
    expect(diffTimeoutRes?.branch).toBe('main');
    expect(diffTimeoutRes?.dirty).toBe(true);
    expect(diffTimeoutRes?.insertions).toBeUndefined();
    // Must NOT spawn redundant `--cached` / working unborn-HEAD diff retries when HEAD exists and diff timed out
    expect(diffCalls.length).toBe(1);

    // Fake empty `.git` directory (no HEAD) must return null rather than bogus data
    const fakeRepo = createTempDir('xsl-git-fake-');
    fs.mkdirSync(path.join(fakeRepo, '.git'));
    expect(readGitHeadFallback(path.join(fakeRepo, '.git'))).toBeNull();
    expect(await probeGitStatus(fakeRepo, { cacheDir, cacheTtlMs: 0 })).toBeNull();

    // Symlinked subdirectory resolves `.git` via realpathSync fallback
    const nested = path.join(repoDir, 'nested', 'dir');
    fs.mkdirSync(nested, { recursive: true });
    const linkParent = createTempDir('xsl-git-link-');
    const symlinkPath = path.join(linkParent, 'linked-sub');
    fs.symlinkSync(nested, symlinkPath);
    expect(resolveGitDir(symlinkPath)).toBe(path.join(fs.realpathSync(repoDir), '.git'));

    // `enrichGit` falls back to `projectDir` when `cwd` is empty/whitespace/deleted and replaces whitespace-only native branch
    const baseCtx = parsePayload({ cwd: '' }, { harness: 'claude' });
    const ctxWithProjectDir = {
      ...baseCtx,
      workspace: { cwd: '   ', projectDir: repoDir },
      vcs: { type: 'git' as const, branch: '   ' },
    };
    const enriched = await enrichGit(ctxWithProjectDir, { cacheDir, cacheTtlMs: 0 });
    expect(enriched.vcs?.branch).toBe('main');
    expect(enriched.workspace.repoRoot).toBe(fs.realpathSync(repoDir));

    // `resolveWorkspaceCwd` skips deleted cwd when projectDir exists, and keeps mocked paths when none exist
    expect(
      resolveWorkspaceCwd({
        cwd: path.join(repoDir, 'does-not-exist-subdir'),
        projectDir: repoDir,
      }),
    ).toBe(repoDir);
    expect(resolveWorkspaceCwd({ cwd: '/mocked/nonexistent/repo' })).toBe(
      '/mocked/nonexistent/repo',
    );
  });

  it('passes safe git flags, tracks packed-refs mtime, handles dubious ownership / submodules / renamed worktrees / AGY dirty=false Tier-3', async () => {
    const repoDir = initGitRepo('main');
    const cacheDir = createTempDir('xsl-git-hardening-cache-');
    const seenArgs: string[][] = [];

    // 1. Safe flags: `--untracked-files=normal` on status and `--no-ext-diff --no-textconv` on diff
    await probeGitStatus(repoDir, {
      cacheDir,
      cacheTtlMs: 0,
      execGit: async (args) => {
        seenArgs.push(args);
        if (args.includes('status')) {
          return '# branch.oid 1234567890abcdef\n# branch.head main\n';
        }
        if (args.includes('rev-parse')) {
          return `.git\n.git\n${repoDir}\n`;
        }
        return '';
      },
    });
    const statusArgs = seenArgs.find((a) => a.includes('status'));
    const diffArgs = seenArgs.find((a) => a.includes('diff'));
    expect(statusArgs).toContain('--untracked-files=normal');
    expect(diffArgs).toContain('--no-ext-diff');
    expect(diffArgs).toContain('--no-textconv');

    // 2. Dubious ownership (exit 128, non-timeout) falls back to `.git/HEAD` without caching isRepo=false
    const dubiousErr = Object.assign(new Error('fatal: detected dubious ownership in repository'), {
      code: 128,
      stderr: 'fatal: detected dubious ownership in repository',
    });
    const dubiousRes = await probeGitStatus(repoDir, {
      cacheDir,
      cacheTtlSeconds: 60,
      execGit: async () => {
        throw dubiousErr;
      },
    });
    expect(dubiousRes?.branch).toBe('main');
    expect(dubiousRes?.repoRoot).toBe(fs.realpathSync(repoDir));

    // 3. Packed-refs mtime invalidation under cacheTtlSeconds=0
    execFileSync('git', ['pack-refs', '--all'], { cwd: repoDir });
    const gitDir = resolveGitDir(repoDir)!;
    const packedPath = path.join(gitDir, 'packed-refs');
    expect(fs.existsSync(packedPath)).toBe(true);
    const fpBefore = readGitMtimeFingerprint(repoDir);
    expect(fpBefore?.refMtimeMs).not.toBeNull();
    bumpMtime(packedPath, 10);
    const fpAfter = readGitMtimeFingerprint(repoDir);
    expect(fpAfter?.refMtimeMs).not.toBe(fpBefore?.refMtimeMs);

    // 4. Renamed linked worktree & submodule resolve exact repoRoot and worktree on Tier-3 fallback
    const wtParent = createTempDir('xsl-git-renamed-wt-');
    const origWtDir = path.join(wtParent, 'orig-wt');
    const renamedWtDir = path.join(wtParent, 'renamed-wt');
    execFileSync('git', ['worktree', 'add', '-b', 'wt-renamed-branch', origWtDir], {
      cwd: repoDir,
      stdio: 'ignore',
    });
    execFileSync('git', ['worktree', 'move', origWtDir, renamedWtDir], {
      cwd: repoDir,
      stdio: 'ignore',
    });
    const timeoutErr = Object.assign(new Error('timeout'), { killed: true, signal: 'SIGTERM' });
    const renamedWtFallback = await probeGitStatus(renamedWtDir, {
      cacheDir,
      cacheTtlMs: 0,
      execGit: async () => {
        throw timeoutErr;
      },
    });
    expect(renamedWtFallback?.branch).toBe('wt-renamed-branch');
    expect(renamedWtFallback?.worktree).toBe('renamed-wt');
    expect(renamedWtFallback?.repoRoot).toBe(fs.realpathSync(renamedWtDir));

    // Submodule (.git file pointing to modules dir without commondir) -> repoRoot set, worktree omitted
    const subParent = createTempDir('xsl-git-submod-');
    const subGitDir = path.join(subParent, 'modules', 'sub-a');
    const subWorkDir = path.join(subParent, 'sub-a');
    fs.mkdirSync(subGitDir, { recursive: true });
    fs.mkdirSync(subWorkDir, { recursive: true });
    fs.writeFileSync(path.join(subGitDir, 'HEAD'), 'ref: refs/heads/sub-main\n', 'utf8');
    fs.writeFileSync(path.join(subWorkDir, '.git'), 'gitdir: ../modules/sub-a\n', 'utf8');
    const subFallback = await probeGitStatus(subWorkDir, {
      cacheDir,
      cacheTtlMs: 0,
      execGit: async () => {
        throw timeoutErr;
      },
    });
    expect(subFallback?.branch).toBe('sub-main');
    expect(subFallback?.worktree).toBeUndefined();
    expect(subFallback?.repoRoot).toBe(fs.realpathSync(subWorkDir));

    // 5. AGY native `dirty: false` + Tier-3 live `insertions > 0` still renders `*+42` in git-changes widget
    const agyCtx = parsePayload(
      {
        product: 'antigravity-cli',
        cwd: repoDir,
        vcs: { type: 'git', branch: 'main', dirty: false },
      },
      { harness: 'agy' },
    );
    const agyTier3 = await enrichGit(agyCtx, {
      cacheDir,
      cacheTtlMs: 0,
      execGit: async (args) => {
        if (args.includes('diff')) {
          return '42\t7\tREADME.md\n';
        }
        throw timeoutErr;
      },
    });
    const cfg = createDefaultConfig();
    const seg = await gitChangesWidget.render(
      { id: 'gc', type: 'git-changes', showDiffStat: true },
      {
        status: agyTier3,
        config: { ...cfg, activeHarness: 'agy' },
        theme: getTheme('default'),
        icons: getIconSet('none'),
        now: Date.now(),
      },
    );
    expect(seg?.text).toBe('*+42 -7');
  });

  it('supports softTimeoutMs non-blocking fallback, in-flight deduplication, background cache warming, and daemon Tier-3 cooldown', async () => {
    const repoDir = initGitRepo('main');
    const cacheDir = createTempDir('xsl-git-soft-cache-');

    let releaseSlowStatus!: () => void;
    const slowGate = new Promise<void>((resolve) => {
      releaseSlowStatus = resolve;
    });
    let statusInvocations = 0;
    let seenBackgroundTimeoutMs = 0;

    const slowExecGit = async (
      args: string[],
      _cwd: string,
      timeoutMs: number,
    ): Promise<string> => {
      if (args.includes('status')) {
        statusInvocations += 1;
        seenBackgroundTimeoutMs = timeoutMs;
        await slowGate;
        return '# branch.oid 1122334455667788\n# branch.head main\n# branch.ab +5 -0\n1 .M N... 100644 100644 100644 111 222 README.md\n';
      }
      if (args.includes('diff')) {
        return '42\t3\tREADME.md\n';
      }
      if (args.includes('rev-parse')) {
        return `.git\n.git\n${repoDir}\n`;
      }
      throw new Error('no remote');
    };

    // Poll #1 hits softTimeoutMs -> returns `.git/HEAD` + already-completed fast live `diff` immediately without blocking
    const poll1 = await probeGitStatus(repoDir, {
      cacheDir,
      cacheTtlSeconds: 2,
      softTimeoutMs: 30,
      execGit: slowExecGit,
    });
    expect(poll1?.branch).toBe('main');
    expect(poll1?.dirty).toBe(true);
    expect(poll1?.insertions).toBe(42);
    expect(poll1?.deletions).toBe(3);
    expect(poll1?.ahead).toBeUndefined();
    expect(statusInvocations).toBe(1);
    // Background probes under softTimeoutMs get a generous default timeout (> DEFAULT_GIT_TIMEOUT_MS)
    expect(seenBackgroundTimeoutMs).toBeGreaterThan(DEFAULT_GIT_TIMEOUT_MS);

    // Poll #2 while Poll #1 is still in flight -> deduplicates (NO second status invocation!)
    const poll2 = await probeGitStatus(repoDir, {
      cacheDir,
      cacheTtlSeconds: 2,
      softTimeoutMs: 20,
      execGit: slowExecGit,
    });
    expect(poll2?.branch).toBe('main');
    expect(poll2?.insertions).toBe(42);
    expect(statusInvocations).toBe(1);

    // Release slow status -> background probe finishes and populates disk cache
    releaseSlowStatus();
    await new Promise((r) => setTimeout(r, 40));

    // Poll #3 hits fresh disk cache immediately with full git diff/ahead stats
    const poll3 = await probeGitStatus(repoDir, {
      cacheDir,
      cacheTtlSeconds: 2,
      softTimeoutMs: 30,
      execGit: slowExecGit,
    });
    expect(poll3?.branch).toBe('main');
    expect(poll3?.dirty).toBe(true);
    expect(poll3?.insertions).toBe(42);
    expect(poll3?.ahead).toBe(5);
    expect(statusInvocations).toBe(1);

    // Out-of-order softTimeoutMs probes: when HEAD changes mid-probe and the newer probe finishes
    // first, the older slow probe must NOT overwrite the fresher disk cache entry.
    const oooRepoDir = initGitRepo('branch-old');
    const oooCacheDir = createTempDir('xsl-git-soft-ooo-cache-');
    const oooGitDir = resolveGitDir(oooRepoDir)!;
    let releaseOldProbe!: () => void;
    const oldProbeGate = new Promise<void>((resolve) => {
      releaseOldProbe = resolve;
    });
    let oooStatusCalls = 0;
    const oooExec = async (args: string[]): Promise<string> => {
      if (args.includes('status')) {
        oooStatusCalls += 1;
        if (oooStatusCalls === 1) {
          await oldProbeGate;
          return '# branch.oid 1111111111111111\n# branch.head branch-old\n';
        }
        return '# branch.oid 2222222222222222\n# branch.head branch-new\n# branch.ab +3 -0\n';
      }
      if (args.includes('rev-parse')) {
        return `.git\n.git\n${oooRepoDir}\n`;
      }
      throw new Error('no remote');
    };

    const oldPoll = await probeGitStatus(oooRepoDir, {
      cacheDir: oooCacheDir,
      cacheTtlSeconds: 60,
      softTimeoutMs: 25,
      execGit: oooExec,
    });
    expect(oldPoll?.branch).toBe('branch-old');

    // Switch branch -> fingerprint changes -> new fast probe finishes and writes fresh disk cache
    execFileSync('git', ['checkout', '-b', 'branch-new'], { cwd: oooRepoDir, stdio: 'ignore' });
    bumpMtime(path.join(oooGitDir, 'HEAD'), 5);
    const newPoll = await probeGitStatus(oooRepoDir, {
      cacheDir: oooCacheDir,
      cacheTtlSeconds: 60,
      softTimeoutMs: 200,
      execGit: oooExec,
    });
    expect(newPoll?.branch).toBe('branch-new');
    expect(newPoll?.ahead).toBe(3);

    // Now let the older slow probe complete; disk cache must still serve branch-new with zero extra git calls
    releaseOldProbe();
    await new Promise((r) => setTimeout(r, 30));
    const afterOldComplete = await probeGitStatus(oooRepoDir, {
      cacheDir: oooCacheDir,
      cacheTtlSeconds: 60,
      softTimeoutMs: 200,
      execGit: async () => {
        throw new Error('cache should remain intact for branch-new');
      },
    });
    expect(afterOldComplete?.branch).toBe('branch-new');
    expect(afterOldComplete?.ahead).toBe(3);

    // Double-timeout repo under softTimeoutMs caches Tier-3 result in daemon fallback cache (avoiding repeated 2.3s stalls)
    const doubleTimeoutCacheDir = createTempDir('xsl-git-soft-tier3-cache-');
    let doubleTimeoutCalls = 0;
    const timeoutErr = Object.assign(new Error('timeout'), { killed: true, signal: 'SIGTERM' });
    const doubleTimeoutExec = async (args: string[]): Promise<string> => {
      if (args.includes('status')) {
        doubleTimeoutCalls += 1;
        throw timeoutErr;
      }
      if (args.includes('diff')) {
        return '19\t4\tREADME.md\n';
      }
      throw timeoutErr;
    };

    const firstTier3 = await probeGitStatus(repoDir, {
      cacheDir: doubleTimeoutCacheDir,
      cacheTtlSeconds: 2,
      softTimeoutMs: 200,
      execGit: doubleTimeoutExec,
    });
    expect(firstTier3?.branch).toBe('main');
    expect(firstTier3?.insertions).toBe(19);
    const callsAfterFirst = doubleTimeoutCalls;
    expect(callsAfterFirst).toBe(2); // Tier 1 + Tier 2

    // Wait one microtask for `.then` handler to populate daemonFallbackCache
    await new Promise((r) => setTimeout(r, 15));

    const secondTier3 = await probeGitStatus(repoDir, {
      cacheDir: doubleTimeoutCacheDir,
      cacheTtlSeconds: 2,
      softTimeoutMs: 200,
      execGit: doubleTimeoutExec,
    });
    expect(secondTier3?.branch).toBe('main');
    expect(secondTier3?.insertions).toBe(19);
    // Served from in-memory daemon fallback cache without spawning more doomed git processes!
    expect(doubleTimeoutCalls).toBe(callsAfterFirst);
  });

  it('guards mid-probe stale cache overwrites, latestSoftProbeSeq eviction, bypassCache isolation, unborn->commit transitions, non-positive timeoutMs, and XDG softKey scoping', async () => {
    // 1. One-shot CLI (no softTimeoutMs) mid-probe HEAD switch must NOT overwrite a fresher disk cache
    const cliRepo = initGitRepo('branch-a');
    const cliCacheDir = createTempDir('xsl-git-cli-ooo-cache-');
    const cliGitDir = resolveGitDir(cliRepo)!;
    let releaseCliOld!: () => void;
    const cliOldGate = new Promise<void>((resolve) => {
      releaseCliOld = resolve;
    });
    const slowCliProbe = probeGitStatus(cliRepo, {
      cacheDir: cliCacheDir,
      cacheTtlSeconds: 60,
      execGit: async (args) => {
        if (args.includes('status')) {
          await cliOldGate;
          return '# branch.oid 1111111111111111\n# branch.head branch-a\n';
        }
        if (args.includes('rev-parse')) {
          return `.git\n.git\n${cliRepo}\n`;
        }
        throw new Error('no remote');
      },
    });
    await new Promise((r) => setTimeout(r, 15));
    execFileSync('git', ['checkout', '-b', 'branch-b'], { cwd: cliRepo, stdio: 'ignore' });
    bumpMtime(path.join(cliGitDir, 'HEAD'), 5);
    const fastCliProbe = await probeGitStatus(cliRepo, {
      cacheDir: cliCacheDir,
      cacheTtlSeconds: 60,
      execGit: async (args) => {
        if (args.includes('status')) {
          return '# branch.oid 2222222222222222\n# branch.head branch-b\n# branch.ab +4 -0\n';
        }
        if (args.includes('rev-parse')) {
          return `.git\n.git\n${cliRepo}\n`;
        }
        throw new Error('no remote');
      },
    });
    expect(fastCliProbe?.branch).toBe('branch-b');
    releaseCliOld();
    await slowCliProbe;
    const cliCached = await probeGitStatus(cliRepo, {
      cacheDir: cliCacheDir,
      cacheTtlSeconds: 60,
      execGit: async () => {
        throw new Error('stale one-shot probe must not overwrite branch-b disk cache');
      },
    });
    expect(cliCached?.branch).toBe('branch-b');
    expect(cliCached?.ahead).toBe(4);

    // 2. Evicting > 64 entries from latestSoftProbeSeq must NOT let an older soft probe overwrite fresh cache
    const evictRepo = initGitRepo('evict-old');
    const evictCacheDir = createTempDir('xsl-git-evict-cache-');
    const evictGitDir = resolveGitDir(evictRepo)!;
    let releaseEvictOld!: () => void;
    const evictOldGate = new Promise<void>((resolve) => {
      releaseEvictOld = resolve;
    });
    await probeGitStatus(evictRepo, {
      cacheDir: evictCacheDir,
      cacheTtlSeconds: 60,
      softTimeoutMs: 20,
      execGit: async (args) => {
        if (args.includes('status')) {
          await evictOldGate;
          return '# branch.oid 1111111111111111\n# branch.head evict-old\n';
        }
        if (args.includes('rev-parse')) {
          return `.git\n.git\n${evictRepo}\n`;
        }
        throw new Error('no remote');
      },
    });
    execFileSync('git', ['checkout', '-b', 'evict-new'], { cwd: evictRepo, stdio: 'ignore' });
    bumpMtime(path.join(evictGitDir, 'HEAD'), 5);
    await probeGitStatus(evictRepo, {
      cacheDir: evictCacheDir,
      cacheTtlSeconds: 60,
      softTimeoutMs: 200,
      execGit: async (args) => {
        if (args.includes('status')) {
          return '# branch.oid 2222222222222222\n# branch.head evict-new\n';
        }
        if (args.includes('rev-parse')) {
          return `.git\n.git\n${evictRepo}\n`;
        }
        throw new Error('no remote');
      },
    });
    const dummyBase = createTempDir('xsl-git-evict-dummies-');
    for (let i = 0; i < 66; i += 1) {
      await probeGitStatus(path.join(dummyBase, `repo-${i}`), {
        cacheDir: evictCacheDir,
        cacheTtlSeconds: 60,
        softTimeoutMs: 50,
        execGit: async () => {
          throw new Error('fatal: not a git repository');
        },
      });
    }
    releaseEvictOld();
    await new Promise((r) => setTimeout(r, 30));
    const afterEvict = await probeGitStatus(evictRepo, {
      cacheDir: evictCacheDir,
      cacheTtlSeconds: 60,
      softTimeoutMs: 200,
      execGit: async () => {
        throw new Error('evicted stale probe must not overwrite evict-new cache');
      },
    });
    expect(afterEvict?.branch).toBe('evict-new');

    // 3. bypassCache=true (`cacheTtlMs: 0`) under softTimeoutMs must NOT suppress warming for caching callers
    const bypassRepo = initGitRepo('main');
    const bypassCacheDir = createTempDir('xsl-git-bypass-cache-');
    let releaseBypass!: () => void;
    const bypassGate = new Promise<void>((resolve) => {
      releaseBypass = resolve;
    });
    const sharedExec = async (args: string[]): Promise<string> => {
      if (args.includes('status')) {
        await bypassGate;
        return '# branch.oid 1111111111111111\n# branch.head main\n# branch.ab +2 -0\n';
      }
      if (args.includes('rev-parse')) {
        return `.git\n.git\n${bypassRepo}\n`;
      }
      throw new Error('no remote');
    };
    await probeGitStatus(bypassRepo, {
      cacheDir: bypassCacheDir,
      cacheTtlMs: 0,
      softTimeoutMs: 20,
      execGit: sharedExec,
    });
    await probeGitStatus(bypassRepo, {
      cacheDir: bypassCacheDir,
      cacheTtlSeconds: 60,
      softTimeoutMs: 20,
      execGit: sharedExec,
    });
    releaseBypass();
    await new Promise((r) => setTimeout(r, 30));
    const warmedAfterBypass = await probeGitStatus(bypassRepo, {
      cacheDir: bypassCacheDir,
      cacheTtlSeconds: 60,
      softTimeoutMs: 200,
      execGit: async () => {
        throw new Error('caching caller should have populated disk cache');
      },
    });
    expect(warmedAfterBypass?.ahead).toBe(2);

    // 4. Unborn HEAD -> initial commit transition clears pre-commit dirty/staged/diff on stale fallback
    const unbornRepo = createTempDir('xsl-git-unborn-commit-');
    const unbornCacheDir = createTempDir('xsl-git-unborn-cache-');
    execFileSync('git', ['init', '-b', 'main'], { cwd: unbornRepo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: unbornRepo });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: unbornRepo });
    fs.writeFileSync(path.join(unbornRepo, 'first.txt'), 'line1\nline2\n', 'utf8');
    execFileSync('git', ['add', 'first.txt'], { cwd: unbornRepo });
    const t0 = 1_796_600_000_000;
    const unbornInitial = await probeGitStatus(unbornRepo, {
      cacheDir: unbornCacheDir,
      cacheTtlSeconds: 2,
      now: t0,
    });
    expect(unbornInitial?.sha).toBeUndefined();
    expect(unbornInitial?.dirty).toBe(true);
    expect(unbornInitial?.staged).toBe(1);
    expect(unbornInitial?.insertions).toBe(2);

    execFileSync('git', ['commit', '-m', 'initial'], { cwd: unbornRepo, stdio: 'ignore' });
    const timeoutErr = Object.assign(new Error('timeout'), { killed: true, signal: 'SIGTERM' });
    const afterInitialCommit = await probeGitStatus(unbornRepo, {
      cacheDir: unbornCacheDir,
      cacheTtlSeconds: 2,
      now: t0 + 10_000,
      execGit: async () => {
        throw timeoutErr;
      },
    });
    expect(afterInitialCommit?.branch).toBe('main');
    expect(afterInitialCommit?.sha).toBeTruthy();
    expect(afterInitialCommit?.dirty).toBe(false);
    expect(afterInitialCommit?.staged).toBe(0);
    expect(afterInitialCommit?.insertions).toBeUndefined();

    // 5. Non-positive / NaN timeoutMs falls back safely, and explicit small timeoutMs < softTimeoutMs caps both tiers
    const seenZeroTimeouts: number[] = [];
    await probeGitStatus(cliRepo, {
      cacheTtlMs: 0,
      timeoutMs: 0,
      execGit: async (args, _cwd, t) => {
        seenZeroTimeouts.push(t);
        if (args.includes('status'))
          return '# branch.oid 2222222222222222\n# branch.head branch-b\n';
        if (args.includes('rev-parse')) return `.git\n.git\n${cliRepo}\n`;
        throw new Error('no remote');
      },
    });
    expect(seenZeroTimeouts.every((t) => t === DEFAULT_GIT_TIMEOUT_MS)).toBe(true);

    const seenSmallStatusTimeouts: number[] = [];
    const smallTimeoutCacheDir = createTempDir('xsl-git-small-timeout-');
    await probeGitStatus(cliRepo, {
      cacheDir: smallTimeoutCacheDir,
      cacheTtlSeconds: 2,
      timeoutMs: 200,
      softTimeoutMs: 500,
      execGit: async (args, _cwd, t) => {
        if (args.includes('status')) {
          seenSmallStatusTimeouts.push(t);
          throw timeoutErr;
        }
        throw timeoutErr;
      },
    });
    expect(seenSmallStatusTimeouts).toEqual([200, 200]);

    // 6. Omitted options.cacheDir scopes softKey by effective XDG_CACHE_HOME
    const xdgRepo = initGitRepo('main');
    const xdg1 = createTempDir('xsl-git-xdg1-');
    const xdg2 = createTempDir('xsl-git-xdg2-');
    const prevXdg = process.env.XDG_CACHE_HOME;
    try {
      process.env.XDG_CACHE_HOME = xdg1;
      await probeGitStatus(xdgRepo, {
        cacheTtlSeconds: 60,
        softTimeoutMs: 200,
        execGit: async (args) => {
          if (args.includes('diff')) return '77\t0\tREADME.md\n';
          throw timeoutErr;
        },
      });
      await new Promise((r) => setTimeout(r, 15));
      process.env.XDG_CACHE_HOME = xdg2;
      const xdg2Res = await probeGitStatus(xdgRepo, {
        cacheTtlSeconds: 60,
        softTimeoutMs: 200,
        execGit: async (args) => {
          if (args.includes('status')) {
            return '# branch.oid 1111111111111111\n# branch.head main\n';
          }
          if (args.includes('diff')) return '3\t1\tREADME.md\n';
          if (args.includes('rev-parse')) return `.git\n.git\n${xdgRepo}\n`;
          throw new Error('no remote');
        },
      });
      expect(xdg2Res?.insertions).toBe(3);
      expect(xdg2Res?.deletions).toBe(1);
    } finally {
      if (prevXdg === undefined) {
        delete process.env.XDG_CACHE_HOME;
      } else {
        process.env.XDG_CACHE_HOME = prevXdg;
      }
    }
  });

  it('renders git-branch and git-changes consistently across Claude, AGY, Grok, and Codex pipelines on a dirty repo', async () => {
    const repoDir = initGitRepo('main');
    const cacheDir = createTempDir('xsl-git-multi-harness-cache-');
    fs.writeFileSync(path.join(repoDir, 'README.md'), 'hello\nline2\nline3\n', 'utf8');

    const cfg = createDefaultConfig();
    cfg.lines = [
      [
        { id: '1', type: 'cwd', format: 'basename' },
        { id: '2', type: 'git-branch', merge: 'merge' },
        { id: '3', type: 'git-worktree' },
        { id: '4', type: 'git-changes', showAheadBehind: true, showDiffStat: true },
      ],
    ];

    const payloads = [
      {
        harness: 'claude' as const,
        payload: {
          cwd: repoDir,
          output_style: { name: 'default' },
          workspace: { current_dir: repoDir, project_dir: repoDir },
        },
      },
      {
        harness: 'agy' as const,
        payload: {
          product: 'antigravity-cli',
          cwd: repoDir,
          workspace: { current_dir: repoDir, project_dir: repoDir },
        },
      },
      {
        harness: 'grok' as const,
        payload: {
          schema_version: 1,
          cwd: repoDir,
          workspace: { current_dir: repoDir },
        },
      },
      {
        harness: 'codex' as const,
        payload: {
          app: { cli_version: '0.173.0' },
          thread: { id: 'thr_git_1', workspace: { cwd: repoDir } },
        },
      },
    ];

    for (const { harness, payload } of payloads) {
      const res = await runPipeline(payload, {
        harness,
        config: cfg,
        cacheDir,
        terminalWidth: 120,
      });
      expect(res.status.vcs?.branch, `${harness} branch`).toBe('main');
      expect(res.status.vcs?.dirty, `${harness} dirty`).toBe(true);
      expect(res.status.vcs?.insertions, `${harness} insertions`).toBe(2);
      expect(res.plain, `${harness} plain`).toContain('main');
      expect(res.plain, `${harness} plain diff`).toContain('*+2');
    }
  });

  it('supports XSTATUSLINE_GIT_MODE=off|head-only, zero-subprocess .git/config remotes, and widget-driven resolveGitProbeRequirements', async () => {
    const repoDir = initGitRepo('feat/config-remotes');
    const cacheDir = createTempDir('xsl-git-mode-cache-');
    const gitDir = resolveGitDir(repoDir)!;
    execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:alice/demo.git'], {
      cwd: repoDir,
    });
    execFileSync('git', ['remote', 'add', 'upstream', 'https://github.com/org/demo.git'], {
      cwd: repoDir,
    });

    // 1. Direct `.git/config` remote parser resolves origin, upstream, fork, includes, and unparseable aliases
    const parsed = readGitRemotesFromConfig(gitDir, 'feat/config-remotes');
    expect(parsed.readable).toBe(true);
    expect(parsed.hasIncludes).toBe(false);
    expect(parsed.needsFallback).toBe(false);
    expect(parsed.parsedRemote).toEqual({ host: 'github.com', owner: 'alice', repo: 'demo' });
    expect(parsed.parsedUpstream).toEqual({ host: 'github.com', owner: 'org', repo: 'demo' });
    expect(parsed.isFork).toBe(true);

    // 2. XSTATUSLINE_GIT_MODE=off skips probing completely
    let execCalls = 0;
    const failIfSpawned = async (): Promise<string> => {
      execCalls += 1;
      throw new Error('must not spawn git');
    };
    const offRes = await probeGitStatus(repoDir, {
      cacheDir,
      env: { ...process.env, XSTATUSLINE_GIT_MODE: 'OFF' },
      execGit: failIfSpawned,
    });
    expect(offRes).toBeNull();
    expect(execCalls).toBe(0);

    // 3. XSTATUSLINE_GIT_MODE=head-only uses zero subprocesses, reads HEAD + .git/config remotes, and sets statusUnavailable
    const headOnlyRes = await probeGitStatus(repoDir, {
      cacheDir,
      env: { ...process.env, XSTATUSLINE_GIT_MODE: 'Head-Only' },
      execGit: failIfSpawned,
    });
    expect(execCalls).toBe(0);
    expect(headOnlyRes?.branch).toBe('feat/config-remotes');
    expect(headOnlyRes?.remoteOwner).toBe('alice');
    expect(headOnlyRes?.isFork).toBe(true);
    expect(headOnlyRes?.statusUnavailable).toBe(true);

    const headOnlyCtx = await enrichGit(parsePayload({ cwd: repoDir }, { harness: 'claude' }), {
      cacheDir,
      env: { ...process.env, XSTATUSLINE_GIT_MODE: 'head-only' },
      execGit: failIfSpawned,
    });
    expect(headOnlyCtx.vcs?.statusUnavailable).toBe(true);

    // 4. resolveGitProbeRequirements inspects active widgets precisely
    const baseCfg = { ...createDefaultConfig(), activeHarness: 'claude' as const };
    expect(
      resolveGitProbeRequirements({
        ...baseCfg,
        lines: [[{ id: '1', type: 'model' }]],
      }),
    ).toBeNull();
    expect(
      resolveGitProbeRequirements({
        ...baseCfg,
        lines: [
          [
            { id: '1', type: 'git-branch' },
            { id: '2', type: 'git-sha' },
          ],
        ],
      }),
    ).toEqual({
      head: true,
      status: false,
      diffStat: false,
      remotes: false,
      untracked: 'auto',
    });
    expect(
      resolveGitProbeRequirements({
        ...baseCfg,
        lines: [[{ id: '1', type: 'git-branch', clickable: true }]],
      }),
    ).toEqual({
      head: true,
      status: false,
      diffStat: false,
      remotes: true,
      untracked: 'auto',
    });
    expect(
      resolveGitProbeRequirements({
        ...baseCfg,
        lines: [[{ id: '1', type: 'git-changes', showDiffStat: false, untrackedFiles: 'no' }]],
      }),
    ).toEqual({
      head: true,
      status: true,
      diffStat: false,
      remotes: false,
      untracked: 'no',
    });
    expect(
      resolveGitProbeRequirements({
        ...baseCfg,
        lines: [
          [
            { id: '1', type: 'git-changes', part: 'status', untrackedFiles: 'no' },
            { id: '2', type: 'git-changes', part: 'insertions', untrackedFiles: 'normal' },
          ],
        ],
      }),
    ).toEqual({
      head: true,
      status: true,
      diffStat: true,
      remotes: false,
      untracked: 'normal',
    });

    // 5. Head-only capability fast path spawns ZERO subprocesses and never clobbers a richer disk cache entry
    const fullSeed = await probeGitStatus(repoDir, {
      cacheDir,
      cacheTtlSeconds: 60,
      now: 1_796_700_000_000,
    });
    expect(fullSeed?.statusUnavailable).toBeUndefined();
    const headFastHit = await probeGitStatus(repoDir, {
      cacheDir,
      cacheTtlSeconds: 60,
      now: 1_796_700_000_500,
      requirements: {
        head: true,
        status: false,
        diffStat: false,
        remotes: false,
        untracked: 'auto',
      },
      execGit: failIfSpawned,
    });
    expect(execCalls).toBe(0);
    expect(headFastHit?.branch).toBe('feat/config-remotes');
    expect(headFastHit?.statusUnavailable).toBeUndefined();
  });

  it('enforces exponential backoff progression, cross-process single-flight locking, adaptive oneshot mode, and hidden __git-refresh worker', async () => {
    expect(computeGitBackoffMs(1)).toBe(15_000);
    expect(computeGitBackoffMs(2)).toBe(30_000);
    expect(computeGitBackoffMs(3)).toBe(60_000);
    expect(computeGitBackoffMs(4)).toBe(120_000);
    expect(computeGitBackoffMs(5)).toBe(300_000);
    expect(computeGitBackoffMs(99)).toBe(300_000);

    const repoDir = initGitRepo('main');
    const cacheDir = createTempDir('xsl-git-oneshot-cache-');
    const gitDir = resolveGitDir(repoDir)!;
    const t0 = 1_796_800_000_000;

    // 1. External active proc-lock skips git spawning immediately and returns `.git/HEAD` fallback
    const heldLock = acquireProcLock('git', path.resolve(repoDir), { cacheDir, now: t0 });
    expect(heldLock.status).toBe('acquired');
    let lockedExecCalls = 0;
    try {
      const busyRes = await probeGitStatus(repoDir, {
        cacheDir,
        cacheTtlSeconds: 60,
        now: t0,
        execGit: async () => {
          lockedExecCalls += 1;
          throw new Error('must not run while locked');
        },
      });
      expect(lockedExecCalls).toBe(0);
      expect(busyRes?.branch).toBe('main');
      expect(busyRes?.statusUnavailable).toBe(true);
    } finally {
      if (heldLock.status === 'acquired') {
        releaseProcLock(heldLock.handle);
      }
    }

    // 2. Oneshot mode on a slow cold repo aborts at softTimeoutMs, persists slowRepo + 15s backoff,
    // and marks statusUnavailable when no stale positive status exists.
    let oneshotTimeoutNotified = false;
    let slowAttempts = 0;
    const oneshotCold = await probeGitStatus(repoDir, {
      cacheDir,
      cacheTtlSeconds: 2,
      now: t0,
      executionMode: 'oneshot',
      softTimeoutMs: 30,
      onOneshotTimeout: () => {
        oneshotTimeoutNotified = true;
      },
      execGit: async (_args, _cwd, _timeoutMs, runOpts) => {
        slowAttempts += 1;
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, 500);
          timer.unref?.();
          runOpts?.signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              reject(Object.assign(new Error('aborted'), { code: 'ABORT_ERR', aborted: true }));
            },
            { once: true },
          );
        });
        return '';
      },
    });
    expect(oneshotTimeoutNotified).toBe(true);
    expect(slowAttempts).toBeGreaterThanOrEqual(1);
    expect(oneshotCold?.branch).toBe('main');
    expect(oneshotCold?.statusUnavailable).toBe(true);

    // 3. Within 15s backoff (unchanged core mtimes), spawns neither git nor background refresh worker
    const spawnedRequests: GitBackgroundRefreshRequest[] = [];
    const duringBackoff = await probeGitStatus(repoDir, {
      cacheDir,
      cacheTtlSeconds: 2,
      now: t0 + 5_000,
      executionMode: 'oneshot',
      softTimeoutMs: 30,
      spawnBackgroundRefresh: (req) => {
        spawnedRequests.push(req);
        return true;
      },
      execGit: async () => {
        throw new Error('must not spawn git during active backoff');
      },
    });
    expect(spawnedRequests).toHaveLength(0);
    expect(duringBackoff?.branch).toBe('main');

    // 4. Breaking backoff early via `.git/index` mtime change on known slowRepo returns immediate
    // zero-subprocess fallback and spawns ONE lock-protected background refresh worker.
    bumpMtime(path.join(gitDir, 'index'), 5);
    const afterMtime = await probeGitStatus(repoDir, {
      cacheDir,
      cacheTtlSeconds: 2,
      now: t0 + 6_000,
      executionMode: 'oneshot',
      softTimeoutMs: 30,
      spawnBackgroundRefresh: (req) => {
        spawnedRequests.push(req);
        return true;
      },
      execGit: async () => {
        throw new Error('foreground must not spawn git on known slowRepo');
      },
    });
    expect(afterMtime?.branch).toBe('main');
    expect(spawnedRequests).toHaveLength(1);
    expect(isProcLockBusy('git', path.resolve(repoDir), { cacheDir, now: t0 + 6_000 })).toBe(true);

    // 5. Concurrent foreground render while background worker holds lock spawns ZERO duplicate workers
    await probeGitStatus(repoDir, {
      cacheDir,
      cacheTtlSeconds: 2,
      now: t0 + 6_100,
      executionMode: 'oneshot',
      softTimeoutMs: 30,
      spawnBackgroundRefresh: (req) => {
        spawnedRequests.push(req);
        return true;
      },
    });
    expect(spawnedRequests).toHaveLength(1);

    // 6. Hidden `__git-refresh` worker adopts lock token, runs direct `-uno` on slowRepo,
    // writes fresh disk cache, and releases lock cleanly.
    const req = spawnedRequests[0]!;
    const workerSeenArgs: string[][] = [];
    const workerCode = await runGitRefreshCommand(
      [
        '--cwd',
        req.cwd,
        '--capabilities',
        'head,status,diffStat,remotes',
        '--untracked',
        req.capabilities.untracked,
        '--cache-dir',
        cacheDir,
        '--ttl-seconds',
        '60',
        '--timeout-ms',
        '3000',
        '--lock-token',
        req.lockToken,
      ],
      {
        now: t0 + 6_200,
        execGit: async (args) => {
          workerSeenArgs.push(args);
          if (args.includes('status')) {
            return '# branch.oid aabbccdd11223344\n# branch.head main\n# branch.ab +3 -0\n1 .M N... 100644 100644 100644 111 222 README.md\n';
          }
          if (args.includes('diff')) {
            return '12\t3\tREADME.md\n';
          }
          throw new Error('unexpected git call');
        },
      },
    );
    expect(workerCode).toBe(0);
    expect(workerSeenArgs.some((a) => a.includes('--untracked-files=no'))).toBe(true);
    expect(workerSeenArgs.some((a) => a.includes('--untracked-files=normal'))).toBe(false);
    expect(isProcLockBusy('git', path.resolve(repoDir), { cacheDir, now: t0 + 6_200 })).toBe(false);

    // 7. Subsequent foreground oneshot render hits warmed disk cache immediately with full stats!
    const warmed = await probeGitStatus(repoDir, {
      cacheDir,
      cacheTtlSeconds: 60,
      now: t0 + 6_500,
      executionMode: 'oneshot',
      softTimeoutMs: 30,
      execGit: async () => {
        throw new Error('must serve warmed cache without spawning git');
      },
    });
    expect(warmed?.branch).toBe('main');
    expect(warmed?.dirty).toBe(true);
    expect(warmed?.insertions).toBe(12);
    expect(warmed?.deletions).toBe(3);
    expect(warmed?.ahead).toBe(3);
    expect(warmed?.statusUnavailable).toBeUndefined();

    // 8. `__git-refresh` remains hidden from `--help` and `help __git-refresh`
    let helpOut = '';
    let helpErr = '';
    const origOut = process.stdout.write.bind(process.stdout);
    const origErr = process.stderr.write.bind(process.stderr);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      helpOut += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
      return true;
    }) as typeof process.stdout.write;
    process.stderr.write = ((chunk: string | Uint8Array) => {
      helpErr += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
      return true;
    }) as typeof process.stderr.write;
    try {
      expect(await runCli(['--help'])).toBe(0);
      expect(helpOut).not.toContain('__git-refresh');
      expect(await runCli(['help', '__git-refresh'])).toBe(1);
      expect(helpErr).toContain('Unknown command');
    } finally {
      process.stdout.write = origOut;
      process.stderr.write = origErr;
    }
  });
});

describe('Review enricher: GitHub & GitLab CI check rollup parsing', () => {
  it('parses GitHub statusCheckRollup across CheckRun, StatusContext, nested nodes, and edge cases', () => {
    // All passing (including NEUTRAL and SKIPPED completed runs)
    expect(
      parseGitHubCiChecks([
        { __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' },
        { __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'NEUTRAL' },
        { __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SKIPPED' },
        { __typename: 'StatusContext', state: 'SUCCESS' },
      ]),
    ).toEqual({ state: 'passing', failing: 0, pending: 0, success: 4 });

    // Mixed passing + pending -> pending
    expect(
      parseGitHubCiChecks([
        { __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' },
        { __typename: 'CheckRun', status: 'IN_PROGRESS', conclusion: null },
        { __typename: 'CheckRun', status: 'QUEUED', conclusion: null },
        { __typename: 'StatusContext', state: 'PENDING' },
        { __typename: 'StatusContext', state: 'EXPECTED' },
      ]),
    ).toEqual({ state: 'pending', failing: 0, pending: 4, success: 1 });

    // Failing takes precedence over pending and passing
    expect(
      parseGitHubCiChecks([
        { __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'FAILURE' },
        { __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'TIMED_OUT' },
        { __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'ACTION_REQUIRED' },
        { __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'CANCELLED' },
        { __typename: 'StatusContext', state: 'ERROR' },
        { __typename: 'CheckRun', status: 'WAITING', conclusion: null },
        { __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' },
      ]),
    ).toEqual({ state: 'failing', failing: 5, pending: 1, success: 1 });

    // Completed CheckRun with missing/null conclusion counts as pending
    expect(
      parseGitHubCiChecks([{ __typename: 'CheckRun', status: 'COMPLETED', conclusion: null }]),
    ).toEqual({ state: 'pending', failing: 0, pending: 1, success: 0 });

    // Nested GraphQL contexts.nodes and top-level state object
    expect(
      parseGitHubCiChecks({
        contexts: {
          nodes: [
            { status: 'COMPLETED', conclusion: 'SUCCESS' },
            { status: 'COMPLETED', conclusion: 'STARTUP_FAILURE' },
          ],
        },
      }),
    ).toEqual({ state: 'failing', failing: 1, pending: 0, success: 1 });
    expect(parseGitHubCiChecks({ state: 'SUCCESS' })).toEqual({
      state: 'passing',
      failing: 0,
      pending: 0,
      success: 1,
    });

    // Empty / missing / unrecognized inputs -> undefined
    expect(parseGitHubCiChecks(undefined)).toBeUndefined();
    expect(parseGitHubCiChecks(null)).toBeUndefined();
    expect(parseGitHubCiChecks([])).toBeUndefined();
    expect(parseGitHubCiChecks([{}, { unknown: 'value' }])).toBeUndefined();
  });

  it('parses GitLab head_pipeline, pipeline fallback, and detailed_merge_status into ciChecks', () => {
    // head_pipeline takes priority over older pipeline field
    expect(
      parseGitLabCiChecks({
        head_pipeline: { status: 'success' },
        pipeline: { status: 'failed' },
      }),
    ).toEqual({ state: 'passing', failing: 0, pending: 0, success: 1 });

    // Falls back to pipeline.status when head_pipeline is null/missing
    expect(
      parseGitLabCiChecks({
        head_pipeline: null,
        pipeline: { status: 'failed' },
      }),
    ).toEqual({ state: 'failing', failing: 1, pending: 0, success: 0 });

    expect(parseGitLabCiChecks({ head_pipeline: { status: 'canceled' } })).toEqual({
      state: 'failing',
      failing: 1,
      pending: 0,
      success: 0,
    });

    for (const pendingStatus of [
      'running',
      'pending',
      'created',
      'waiting_for_resource',
      'preparing',
      'scheduled',
      'manual',
    ]) {
      expect(parseGitLabCiChecks({ head_pipeline: { status: pendingStatus } })).toEqual({
        state: 'pending',
        failing: 0,
        pending: 1,
        success: 0,
      });
    }

    // Skipped pipeline yields undefined
    expect(parseGitLabCiChecks({ head_pipeline: { status: 'skipped' } })).toBeUndefined();

    // Direct status string / pipeline object
    expect(parseGitLabCiChecks('running')).toEqual({
      state: 'pending',
      failing: 0,
      pending: 1,
      success: 0,
    });
    expect(parseGitLabCiChecks({ status: 'success' })).toEqual({
      state: 'passing',
      failing: 0,
      pending: 0,
      success: 1,
    });

    // detailed_merge_status fallback when pipeline is absent
    expect(
      parseGitLabCiChecks({ head_pipeline: null, detailed_merge_status: 'ci_still_running' }),
    ).toEqual({ state: 'pending', failing: 0, pending: 1, success: 0 });
    expect(
      parseGitLabCiChecks({ head_pipeline: null, detailed_merge_status: 'ci_must_pass' }),
    ).toEqual({ state: 'failing', failing: 1, pending: 0, success: 0 });

    expect(parseGitLabCiChecks({})).toBeUndefined();
    expect(parseGitLabCiChecks(null)).toBeUndefined();
  });

  it('requests statusCheckRollup in enrichReview, parses GitHub/GitLab CI checks, merges with native PR when needCiChecks=true, and respects XSTATUSLINE_NO_NETWORK', async () => {
    const cacheDir = createTempDir('xsl-review-ci-cache-');
    const baseCtx = parsePayload({ cwd: '/repo' }, { harness: 'claude' });

    // Direct JSON parsers include ciChecks only when present
    const ghParsed = parseGitHubPrJson(
      JSON.stringify({
        number: 201,
        url: 'https://github.com/dev/xstatusline/pull/201',
        state: 'OPEN',
        reviewDecision: 'APPROVED',
        isDraft: false,
        statusCheckRollup: [
          { __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' },
          { __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'FAILURE' },
          { __typename: 'StatusContext', state: 'PENDING' },
        ],
      }),
    );
    expect(ghParsed?.ciChecks).toEqual({ state: 'failing', failing: 1, pending: 1, success: 1 });

    const glParsed = parseGitLabMrJson(
      JSON.stringify({
        iid: 44,
        web_url: 'https://gitlab.com/org/repo/-/merge_requests/44',
        state: 'opened',
        head_pipeline: { status: 'running' },
      }),
    );
    expect(glParsed?.ciChecks).toEqual({ state: 'pending', failing: 0, pending: 1, success: 0 });

    // GitHub enrichReview passes statusCheckRollup in --json fields
    let seenGhArgs: string[] = [];
    const ghCtx = {
      ...baseCtx,
      vcs: {
        type: 'git' as const,
        branch: 'feat/ci',
        remoteHost: 'github.com',
        remoteOwner: 'dev',
        remoteRepo: 'xstatusline',
      },
    };
    const ghEnriched = await enrichReview(ghCtx, {
      cacheDir,
      now: 100_000,
      sshConfigContent: '',
      execCommand: async (_cmd, args) => {
        seenGhArgs = args;
        return {
          ok: true,
          stdout: JSON.stringify({
            number: 202,
            url: 'https://github.com/dev/xstatusline/pull/202',
            state: 'OPEN',
            statusCheckRollup: [
              { __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' },
              { __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' },
            ],
          }),
        };
      },
    });
    expect(seenGhArgs[0]).toBe('pr');
    expect(seenGhArgs[1]).toBe('view');
    expect(seenGhArgs[2]).toBe('--json');
    expect(seenGhArgs[3]?.split(',')).toContain('statusCheckRollup');
    expect(ghEnriched.vcs?.pr?.ciChecks).toEqual({
      state: 'passing',
      failing: 0,
      pending: 0,
      success: 2,
    });

    // needCiChecks=true hydrates ciChecks onto an existing native PR without overwriting native fields
    const nativePrCtx = {
      ...ghCtx,
      vcs: {
        ...ghCtx.vcs,
        pr: {
          number: 202,
          url: 'https://github.com/dev/xstatusline/pull/202',
          reviewState: 'CHANGES_REQUESTED',
          title: 'Native title',
        },
      },
    };
    const mergedCi = await enrichReview(nativePrCtx, {
      cacheDir,
      now: 105_000, // served from positive cache written above!
      sshConfigContent: '',
      needCiChecks: true,
      execCommand: async () => {
        throw new Error('should serve from cache');
      },
    });
    expect(mergedCi.vcs?.pr?.reviewState).toBe('CHANGES_REQUESTED');
    expect(mergedCi.vcs?.pr?.title).toBe('Native title');
    expect(mergedCi.vcs?.pr?.ciChecks).toEqual({
      state: 'passing',
      failing: 0,
      pending: 0,
      success: 2,
    });

    // GitLab enrichReview attaches kind='mr' and head_pipeline ciChecks
    const glCtx = {
      ...baseCtx,
      vcs: {
        type: 'git' as const,
        branch: 'feat/gl-ci',
        remoteHost: 'gitlab.com',
        remoteOwner: 'org',
        remoteRepo: 'repo',
      },
    };
    const glEnriched = await enrichReview(glCtx, {
      cacheDir,
      now: 100_000,
      sshConfigContent: '',
      execCommand: async (cmd) => {
        expect(cmd).toBe('glab');
        return {
          ok: true,
          stdout: JSON.stringify({
            iid: 55,
            web_url: 'https://gitlab.com/org/repo/-/merge_requests/55',
            state: 'opened',
            head_pipeline: { status: 'failed' },
          }),
        };
      },
    });
    expect(glEnriched.vcs?.pr?.kind).toBe('mr');
    expect(glEnriched.vcs?.pr?.ciChecks).toEqual({
      state: 'failing',
      failing: 1,
      pending: 0,
      success: 0,
    });

    // XSTATUSLINE_NO_NETWORK=1 prevents spawning gh/glab on cache miss
    let offlineCalls = 0;
    const offlineCtx = {
      ...ghCtx,
      vcs: { ...ghCtx.vcs, branch: 'feat/offline-branch' },
    };
    const offlineRes = await enrichReview(offlineCtx, {
      cacheDir,
      now: 200_000,
      sshConfigContent: '',
      env: { XSTATUSLINE_NO_NETWORK: '1' },
      execCommand: async () => {
        offlineCalls += 1;
        return { ok: true, stdout: '{}' };
      },
    });
    expect(offlineCalls).toBe(0);
    expect(offlineRes.vcs?.pr).toBeUndefined();
  });

  it('bounds slow enrichReview and enrichJj with softTimeoutMs, deduplicates background cache warming, and serves stale cache', async () => {
    const cacheDir = createTempDir('xsl-review-jj-soft-cache-');

    // 1. enrichReview softTimeoutMs: cold slow lookup returns immediately, deduplicates concurrent calls,
    //    and warms disk cache for follow-up calls
    let releaseReview1!: () => void;
    const reviewGate1 = new Promise<void>((resolve) => {
      releaseReview1 = resolve;
    });
    let reviewExecCalls = 0;
    const baseCtx = parsePayload({ thread: { workspace: { cwd: '/repo' } } }, { harness: 'codex' });
    const ghCtx = {
      ...baseCtx,
      vcs: {
        type: 'git' as const,
        branch: 'feat/soft-review',
        remoteHost: 'github.com',
        remoteOwner: 'dev',
        remoteRepo: 'xstatusline',
      },
    };
    const slowReviewExec = async () => {
      reviewExecCalls += 1;
      await reviewGate1;
      return {
        ok: true,
        stdout: JSON.stringify({
          number: 412,
          url: 'https://github.com/dev/xstatusline/pull/412',
          state: 'OPEN',
          reviewDecision: 'APPROVED',
          statusCheckRollup: [
            { __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' },
          ],
        }),
      };
    };

    const reviewStart1 = performance.now();
    const coldReview1 = await enrichReview(ghCtx, {
      cacheDir,
      now: 100_000,
      sshConfigContent: '',
      allowNetwork: true,
      softTimeoutMs: 25,
      execCommand: slowReviewExec,
    });
    expect(performance.now() - reviewStart1).toBeLessThan(200);
    expect(coldReview1.vcs?.pr).toBeUndefined();
    expect(reviewExecCalls).toBe(1);

    // Concurrent Poll #2 while Poll #1 lookup is still in flight deduplicates (no second gh call)
    const coldReview2 = await enrichReview(ghCtx, {
      cacheDir,
      now: 100_500,
      sshConfigContent: '',
      allowNetwork: true,
      softTimeoutMs: 25,
      execCommand: slowReviewExec,
    });
    expect(coldReview2.vcs?.pr).toBeUndefined();
    expect(reviewExecCalls).toBe(1);

    // Once background lookup completes, Poll #3 hits warm disk cache with 0 extra executions
    releaseReview1();
    await new Promise((r) => setTimeout(r, 25));
    const warmReview = await enrichReview(ghCtx, {
      cacheDir,
      now: 101_000,
      sshConfigContent: '',
      allowNetwork: true,
      softTimeoutMs: 25,
      execCommand: async () => {
        throw new Error('expected warm review cache hit');
      },
    });
    expect(warmReview.vcs?.pr?.number).toBe(412);
    expect(warmReview.vcs?.pr?.ciChecks).toEqual({
      state: 'passing',
      failing: 0,
      pending: 0,
      success: 1,
    });

    // After TTL expires (now + 70s > 60s), softTimeoutMs=0 returns stale positive PR immediately
    // while refreshing in background
    let releaseReview2!: () => void;
    const reviewGate2 = new Promise<void>((resolve) => {
      releaseReview2 = resolve;
    });
    const staleReview = await enrichReview(ghCtx, {
      cacheDir,
      now: 170_000,
      sshConfigContent: '',
      allowNetwork: true,
      softTimeoutMs: 0,
      execCommand: async () => {
        await reviewGate2;
        return {
          ok: true,
          stdout: JSON.stringify({
            number: 413,
            url: 'https://github.com/dev/xstatusline/pull/413',
            state: 'OPEN',
          }),
        };
      },
    });
    expect(staleReview.vcs?.pr?.number).toBe(412);

    releaseReview2();
    await new Promise((r) => setTimeout(r, 25));
    const refreshedReview = await enrichReview(ghCtx, {
      cacheDir,
      now: 171_000,
      sshConfigContent: '',
      allowNetwork: true,
      softTimeoutMs: 25,
      execCommand: async () => {
        throw new Error('expected refreshed review cache hit');
      },
    });
    expect(refreshedReview.vcs?.pr?.number).toBe(413);

    // 2. probeJjStatus & enrichJj softTimeoutMs: cold timeout returns immediately, deduplicates,
    //    warms disk cache, and serves stale positive jj cache when expired
    const jjRepoDir = createTempDir('xsl-jj-soft-repo-');
    fs.mkdirSync(path.join(jjRepoDir, '.jj'), { recursive: true });

    let releaseJj1!: () => void;
    const jjGate1 = new Promise<void>((resolve) => {
      releaseJj1 = resolve;
    });
    let jjLogCalls = 0;
    const slowJjExec = async (_cmd: string, args: string[]) => {
      if (args.includes('log')) {
        jjLogCalls += 1;
        await jjGate1;
        return {
          ok: true,
          stdout: [
            'change_id:qpvuntsm',
            'bookmarks:feat/jj-soft',
            'workspaces:default',
            'empty:false',
            'description:soft jj test',
          ].join('\n'),
        };
      }
      await jjGate1;
      return { ok: true, stdout: '1 file changed, 7 insertions(+), 2 deletions(-)\n' };
    };

    const jjStart1 = performance.now();
    const coldJj1 = await probeJjStatus(jjRepoDir, {
      cacheDir,
      now: 200_000,
      softTimeoutMs: 25,
      execCommand: slowJjExec,
    });
    expect(performance.now() - jjStart1).toBeLessThan(200);
    expect(coldJj1).toBeNull();
    expect(jjLogCalls).toBe(1);

    // Concurrent Poll #2 deduplicates onto Poll #1's in-flight jj probe
    const coldJj2 = await probeJjStatus(jjRepoDir, {
      cacheDir,
      now: 200_200,
      softTimeoutMs: 25,
      execCommand: slowJjExec,
    });
    expect(coldJj2).toBeNull();
    expect(jjLogCalls).toBe(1);

    // Once background jj finishes, enrichJj hits warm disk cache immediately
    releaseJj1();
    await new Promise((r) => setTimeout(r, 25));
    const jjBaseCtx = parsePayload(
      { thread: { workspace: { cwd: jjRepoDir } } },
      { harness: 'codex' },
    );
    const warmJj = await enrichJj(jjBaseCtx, {
      cacheDir,
      now: 200_500,
      softTimeoutMs: 25,
      execCommand: async () => {
        throw new Error('expected warm jj cache hit');
      },
    });
    expect(warmJj.vcs?.type).toBe('jj');
    expect(warmJj.vcs?.jjChangeId).toBe('qpvuntsm');
    expect(warmJj.vcs?.branch).toBe('feat/jj-soft');
    expect(warmJj.vcs?.insertions).toBe(7);

    // After TTL expires (205_000 > 202_000), softTimeoutMs=0 returns stale positive jj data immediately
    // while refreshing in background
    let releaseJj2!: () => void;
    const jjGate2 = new Promise<void>((resolve) => {
      releaseJj2 = resolve;
    });
    const staleJj = await enrichJj(jjBaseCtx, {
      cacheDir,
      now: 205_000,
      softTimeoutMs: 0,
      execCommand: async (_cmd, args) => {
        await jjGate2;
        if (args.includes('log')) {
          return {
            ok: true,
            stdout: [
              'change_id:zzzz9999',
              'bookmarks:feat/jj-refreshed',
              'workspaces:default',
              'empty:true',
              'description:refreshed',
            ].join('\n'),
          };
        }
        return { ok: true, stdout: '' };
      },
    });
    expect(staleJj.vcs?.type).toBe('jj');
    expect(staleJj.vcs?.jjChangeId).toBe('qpvuntsm');
    expect(staleJj.vcs?.branch).toBe('feat/jj-soft');

    releaseJj2();
    await new Promise((r) => setTimeout(r, 25));
    const refreshedJj = await enrichJj(jjBaseCtx, {
      cacheDir,
      now: 205_500,
      softTimeoutMs: 25,
      execCommand: async () => {
        throw new Error('expected refreshed jj cache hit');
      },
    });
    expect(refreshedJj.vcs?.jjChangeId).toBe('zzzz9999');
    expect(refreshedJj.vcs?.branch).toBe('feat/jj-refreshed');

    // 3. Rejecting execCommand under softTimeoutMs clears in-flight state without unhandled rejections
    const unhandledReasons: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandledReasons.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const rejectReviewCtx = {
        ...ghCtx,
        vcs: { ...ghCtx.vcs, branch: 'feat/soft-review-reject' },
      };
      let rejectReviewGate!: () => void;
      const reviewRejectWait = new Promise<void>((resolve) => {
        rejectReviewGate = resolve;
      });
      const rejectedReview = await enrichReview(rejectReviewCtx, {
        cacheDir,
        now: 300_000,
        sshConfigContent: '',
        allowNetwork: true,
        softTimeoutMs: 15,
        execCommand: async () => {
          await reviewRejectWait;
          throw new Error('simulated async gh failure');
        },
      });
      expect(rejectedReview.vcs?.pr).toBeUndefined();

      // Release rejection AFTER soft timeout has already returned, then verify a retry runs cleanly
      rejectReviewGate();
      await new Promise((r) => setTimeout(r, 25));

      let retryReviewCalls = 0;
      const recoveredReview = await enrichReview(rejectReviewCtx, {
        cacheDir,
        now: 301_000,
        sshConfigContent: '',
        allowNetwork: true,
        softTimeoutMs: 200,
        execCommand: async () => {
          retryReviewCalls += 1;
          return {
            ok: true,
            stdout: JSON.stringify({
              number: 414,
              url: 'https://github.com/dev/xstatusline/pull/414',
              state: 'OPEN',
            }),
          };
        },
      });
      expect(retryReviewCalls).toBe(1);
      expect(recoveredReview.vcs?.pr?.number).toBe(414);

      const rejectJjDir = createTempDir('xsl-jj-soft-reject-');
      fs.mkdirSync(path.join(rejectJjDir, '.jj'), { recursive: true });
      let rejectJjGate!: () => void;
      const jjRejectWait = new Promise<void>((resolve) => {
        rejectJjGate = resolve;
      });
      const rejectedJj = await probeJjStatus(rejectJjDir, {
        cacheDir,
        now: 300_000,
        softTimeoutMs: 15,
        execCommand: async () => {
          await jjRejectWait;
          throw new Error('simulated async jj failure');
        },
      });
      expect(rejectedJj).toBeNull();
      rejectJjGate();
      await new Promise((r) => setTimeout(r, 25));

      let retryJjCalls = 0;
      const recoveredJj = await probeJjStatus(rejectJjDir, {
        cacheDir,
        now: 305_000,
        softTimeoutMs: 200,
        execCommand: async (_cmd, args) => {
          if (args.includes('log')) {
            retryJjCalls += 1;
            return {
              ok: true,
              stdout:
                'change_id:abcd1234\nbookmarks:feat/recovered\nworkspaces:default\nempty:true\n',
            };
          }
          return { ok: true, stdout: '' };
        },
      });
      expect(retryJjCalls).toBe(1);
      expect(recoveredJj?.jjChangeId).toBe('abcd1234');
      expect(unhandledReasons).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('rejects stale positive git cache after .git is deleted under softTimeoutMs', async () => {
    const repoDir = initGitRepo('stale-branch');
    const cacheDir = createTempDir('xsl-git-deleted-cache-');

    const warmed = await probeGitStatus(repoDir, {
      cacheDir,
      cacheTtlSeconds: 60,
      now: 100_000,
    });
    expect(warmed?.branch).toBe('stale-branch');

    // Remove `.git` from the repo so `currentFingerprint` becomes `null`
    fs.rmSync(path.join(repoDir, '.git'), { recursive: true, force: true });

    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    try {
      const afterDelete = await probeGitStatus(repoDir, {
        cacheDir,
        cacheTtlSeconds: 60,
        now: 100_500,
        softTimeoutMs: 15,
        execGit: async () => {
          await slowGate;
          throw new Error('fatal: not a git repository');
        },
      });
      expect(afterDelete).toBeNull();
    } finally {
      releaseSlow();
      await new Promise((r) => setTimeout(r, 20));
    }
  });

  it('returns writeCache success boolean and preserves daemonFallbackCache when disk cache writes fail', async () => {
    const repoDir = initGitRepo('fallback-branch');
    const validCacheDir = createTempDir('xsl-cache-valid-');
    const symlinkTarget = createTempDir('xsl-cache-target-');
    const symlinkParent = createTempDir('xsl-cache-link-parent-');
    const symlinkCacheDir = path.join(symlinkParent, 'cache-link');
    fs.symlinkSync(symlinkTarget, symlinkCacheDir);

    expect(writeCache('git', 'valid-key', { ok: true }, 5_000, { cacheDir: validCacheDir })).toBe(
      true,
    );
    expect(writeCache('git', 'zero-ttl', { ok: true }, 0, { cacheDir: validCacheDir })).toBe(false);
    expect(writeCache('git', 'bad-dir', { ok: true }, 5_000, { cacheDir: symlinkCacheDir })).toBe(
      false,
    );

    let statusCalls = 0;
    const runner = async (args: string[]): Promise<string> => {
      if (args.includes('status')) {
        statusCalls += 1;
        return '# branch.oid 1234567890abcdef\n# branch.head fallback-branch\n';
      }
      if (args.includes('rev-parse')) {
        return `.git\n.git\n${repoDir}\n`;
      }
      throw new Error('no remote');
    };

    const first = await probeGitStatus(repoDir, {
      cacheDir: symlinkCacheDir,
      cacheTtlSeconds: 60,
      softTimeoutMs: 250,
      now: 200_000,
      execGit: runner,
    });
    expect(first?.branch).toBe('fallback-branch');
    expect(statusCalls).toBe(1);

    // Let probePromise.then() populate daemonFallbackCache because wroteDiskCache is false
    await new Promise((r) => setTimeout(r, 20));

    const second = await probeGitStatus(repoDir, {
      cacheDir: symlinkCacheDir,
      cacheTtlSeconds: 60,
      softTimeoutMs: 250,
      now: 200_500,
      execGit: runner,
    });
    expect(second?.branch).toBe('fallback-branch');
    expect(statusCalls).toBe(1);
  });

  it('encodes GitLab nested groups and special path segments in git-branch, git-remote, and git-fork URLs', async () => {
    const cfg = createDefaultConfig();
    const baseCtx = {
      config: { ...cfg, activeHarness: 'agy' as const },
      theme: getTheme('default'),
      icons: getIconSet('none'),
      now: Date.now(),
    };

    const baseParsed = parsePayload({ cwd: '/repo' }, { harness: 'agy' });
    const nestedStatus = {
      ...baseParsed,
      vcs: {
        type: 'git' as const,
        branch: 'feat/my branch#1',
        remoteHost: 'gitlab.com',
        remoteOwner: 'group/sub group',
        remoteRepo: 'my repo#1',
        isFork: true,
        upstreamHost: 'gitlab.com',
        upstreamOwner: 'org/sub team',
        upstreamRepo: 'up repo?v=1',
      },
    };

    const branchSeg = await gitBranchWidget.render(
      { id: 'gb', type: 'git-branch', clickable: true },
      { ...baseCtx, status: nestedStatus },
    );
    expect(branchSeg?.linkUrl).toBe(
      'https://gitlab.com/group/sub%20group/my%20repo%231/tree/feat/my%20branch%231',
    );

    const remoteSeg = await gitRemoteWidget.render(
      { id: 'gr', type: 'git-remote', format: 'owner/repo', clickable: true },
      { ...baseCtx, status: nestedStatus },
    );
    expect(remoteSeg?.linkUrl).toBe('https://gitlab.com/group/sub%20group/my%20repo%231');

    const remoteOwnerOnly = await gitRemoteWidget.render(
      { id: 'gr2', type: 'git-remote', format: 'owner', clickable: true },
      {
        ...baseCtx,
        status: {
          ...nestedStatus,
          vcs: { ...nestedStatus.vcs!, remoteRepo: undefined },
        },
      },
    );
    expect(remoteOwnerOnly?.linkUrl).toBe('https://gitlab.com/group/sub%20group');

    const forkSeg = await gitForkWidget.render(
      { id: 'gf', type: 'git-fork', mode: 'upstream-owner/repo', clickable: true },
      { ...baseCtx, status: nestedStatus },
    );
    expect(forkSeg?.linkUrl).toBe('https://gitlab.com/org/sub%20team/up%20repo%3Fv%3D1');

    const forkOwnerOnly = await gitForkWidget.render(
      { id: 'gf2', type: 'git-fork', mode: 'upstream-owner', clickable: true },
      {
        ...baseCtx,
        status: {
          ...nestedStatus,
          vcs: { ...nestedStatus.vcs!, upstreamRepo: undefined },
        },
      },
    );
    expect(forkOwnerOnly?.linkUrl).toBe('https://gitlab.com/org/sub%20team');
  });

  it('enrichReview falls back to projectDir/repoRoot via resolveWorkspaceCwd when cwd is blank or deleted', async () => {
    const fallbackRepo = createTempDir('xsl-review-cwd-fallback-');
    const cacheDir = createTempDir('xsl-review-cwd-cache-');
    const deletedCwd = path.join(fallbackRepo, 'removed-dir');
    const seenCwds: string[] = [];

    const baseReviewStatus = parsePayload({ cwd: deletedCwd }, { harness: 'agy' });
    const withDeletedCwd = {
      ...baseReviewStatus,
      workspace: { cwd: deletedCwd, projectDir: fallbackRepo },
      vcs: {
        type: 'git' as const,
        branch: 'feat/cwd-fallback',
        remoteHost: 'github.com',
        remoteOwner: 'acme',
        remoteRepo: 'demo',
      },
    };

    const enriched1 = await enrichReview(withDeletedCwd, {
      cacheDir,
      now: 400_000,
      sshConfigContent: '',
      allowNetwork: true,
      execCommand: async (_cmd, _args, opts) => {
        seenCwds.push(opts.cwd);
        return {
          ok: true,
          stdout: JSON.stringify({
            number: 77,
            url: 'https://github.com/acme/demo/pull/77',
            state: 'OPEN',
          }),
        };
      },
    });
    expect(seenCwds).toEqual([fallbackRepo]);
    expect(enriched1.vcs?.pr?.number).toBe(77);

    const withBlankCwd = {
      ...withDeletedCwd,
      workspace: { cwd: '   ', repoRoot: fallbackRepo },
      vcs: { ...withDeletedCwd.vcs!, branch: 'feat/cwd-blank' },
    };
    const enriched2 = await enrichReview(withBlankCwd, {
      cacheDir,
      now: 400_000,
      sshConfigContent: '',
      allowNetwork: true,
      execCommand: async (_cmd, _args, opts) => {
        seenCwds.push(opts.cwd);
        return {
          ok: true,
          stdout: JSON.stringify({
            number: 78,
            url: 'https://github.com/acme/demo/pull/78',
            state: 'OPEN',
          }),
        };
      },
    });
    expect(seenCwds).toEqual([fallbackRepo, fallbackRepo]);
    expect(enriched2.vcs?.pr?.number).toBe(78);
  });

  it('enrichClaudeStatus allows explicit allowNetwork: true to override XSTATUSLINE_NO_NETWORK=1', async () => {
    const cacheDir = createTempDir('xsl-claude-status-net-override-');
    const claudeStatus = parsePayload({ cwd: '/tmp/repo' }, { harness: 'claude' });
    let fetchCalls = 0;

    const fetchImpl = async (url: string): Promise<Response> => {
      fetchCalls += 1;
      if (url === CLAUDE_STATUS_SUMMARY_URL) {
        return new Response(
          JSON.stringify({
            status: { indicator: 'none', description: 'All Systems Operational' },
            incidents: [],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ incidents: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    const blocked = await enrichClaudeStatus(claudeStatus, {
      cacheDir,
      now: 1_796_200_000_000,
      env: { XSTATUSLINE_NO_NETWORK: '1' },
      fetchImpl,
    });
    expect(fetchCalls).toBe(0);
    expect(blocked.harness.serviceStatus).toEqual({ indicator: '?' });

    const overridden = await enrichClaudeStatus(claudeStatus, {
      cacheDir,
      now: 1_796_200_000_000,
      env: { XSTATUSLINE_NO_NETWORK: '1' },
      allowNetwork: true,
      fetchImpl,
    });
    expect(fetchCalls).toBe(2);
    expect(overridden.harness.serviceStatus?.indicator).toBe('none');
    expect(overridden.harness.serviceStatus?.stale).toBe(false);
  });

  it('invalidates git mtime cache on FETCH_HEAD and upstream remote-tracking ref updates and prefers fresh non-degraded probed branch/dirty over stale AGY/Grok payloads', async () => {
    const repoDir = initGitRepo('main');
    const cacheDir = createTempDir('xsl-git-fetch-upstream-cache-');
    const gitDir = resolveGitDir(repoDir)!;

    // Set up a configured upstream tracking branch `[branch "main"]` and loose remote tracking ref
    const headSha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: repoDir,
      encoding: 'utf8',
    }).trim();
    const remoteRefPath = path.join(gitDir, 'refs', 'remotes', 'origin', 'main');
    fs.mkdirSync(path.dirname(remoteRefPath), { recursive: true });
    fs.writeFileSync(remoteRefPath, `${headSha}\n`, 'utf8');
    execFileSync('git', ['config', 'branch.main.remote', 'origin'], { cwd: repoDir });
    execFileSync('git', ['config', 'branch.main.merge', 'refs/heads/main'], { cwd: repoDir });
    const fetchHeadPath = path.join(gitDir, 'FETCH_HEAD');
    fs.writeFileSync(fetchHeadPath, `${headSha}\tbranch 'main' of origin\n`, 'utf8');

    const fpInitial = readGitMtimeFingerprint(repoDir);
    expect(fpInitial?.fetchHeadMtimeMs).not.toBeNull();
    expect(fpInitial?.upstreamRefMtimeMs).not.toBeNull();

    let statusCalls = 0;
    let fakeBehind = 0;
    const execGit = async (args: string[]): Promise<string> => {
      if (args.includes('status')) {
        statusCalls += 1;
        return `# branch.oid ${headSha}\n# branch.head main\n# branch.ab +0 -${fakeBehind}\n`;
      }
      if (args.includes('rev-parse')) {
        return `.git\n.git\n${repoDir}\n`;
      }
      throw new Error('no remote');
    };

    const t0 = 1_797_000_000_000;
    const first = await probeGitStatus(repoDir, {
      cacheDir,
      cacheTtlSeconds: 0,
      now: t0,
      execGit,
    });
    expect(statusCalls).toBe(1);
    expect(first?.behind).toBe(0);

    // Touch FETCH_HEAD mtime (simulating `git fetch`) -> invalidates cacheTtlSeconds=0 immediately
    fakeBehind = 3;
    bumpMtime(fetchHeadPath, 10);
    const afterFetchHead = await probeGitStatus(repoDir, {
      cacheDir,
      cacheTtlSeconds: 0,
      now: t0 + 100,
      execGit,
    });
    expect(statusCalls).toBe(2);
    expect(afterFetchHead?.behind).toBe(3);

    // Touch upstream remote-tracking ref (`refs/remotes/origin/main`) -> invalidates immediately
    fakeBehind = 5;
    bumpMtime(remoteRefPath, 10);
    const afterUpstreamRef = await probeGitStatus(repoDir, {
      cacheDir,
      cacheTtlSeconds: 0,
      now: t0 + 200,
      execGit,
    });
    expect(statusCalls).toBe(3);
    expect(afterUpstreamRef?.behind).toBe(5);

    // Grok `refresh_interval` replay with stale branch gets fresh non-degraded probed branch/dirty while preserving repoRoot
    const grokReplay = parsePayload(
      {
        schema_version: 1,
        trigger: 'refresh_interval',
        cwd: repoDir,
        workspace: {
          current_dir: repoDir,
          repo_root: '/native/grok-root',
          branch: 'stale-old-branch',
        },
      },
      { harness: 'grok' },
    );
    const grokEnriched = await enrichGit(grokReplay, {
      cacheDir,
      cacheTtlMs: 0,
      execGit: async (args) => {
        if (args.includes('status')) {
          return `# branch.oid ${headSha}\n# branch.head feat/fresh-branch\n1 .M N... 100644 100644 100644 111 222 README.md\n`;
        }
        if (args.includes('rev-parse')) {
          return `.git\n.git\n${repoDir}\n`;
        }
        throw new Error('no remote');
      },
    });
    expect(grokEnriched.vcs?.branch).toBe('feat/fresh-branch');
    expect(grokEnriched.vcs?.dirty).toBe(true);
    expect(grokEnriched.workspace.repoRoot).toBe('/native/grok-root');

    // AGY cached `vcs.branch` & `vcs.dirty: true` are superseded by fresh non-degraded clean probe
    const agyStale = parsePayload(
      {
        product: 'antigravity-cli',
        cwd: repoDir,
        vcs: { type: 'git', branch: 'old-agy-branch', dirty: true },
      },
      { harness: 'agy' },
    );
    const agyFresh = await enrichGit(agyStale, {
      cacheDir,
      cacheTtlMs: 0,
      execGit: async (args) => {
        if (args.includes('status')) {
          return `# branch.oid ${headSha}\n# branch.head main\n`;
        }
        if (args.includes('rev-parse')) {
          return `.git\n.git\n${repoDir}\n`;
        }
        throw new Error('no remote');
      },
    });
    expect(agyFresh.vcs?.branch).toBe('main');
    expect(agyFresh.vcs?.dirty).toBe(false);

    // Degraded AGY Tier-2 probe does NOT clobber native `vcs.dirty: true` with incomplete `false`
    const timeoutErr = Object.assign(new Error('timeout'), { killed: true, signal: 'SIGTERM' });
    const agyDegraded = await enrichGit(agyStale, {
      cacheDir,
      cacheTtlMs: 0,
      execGit: async (args) => {
        if (args.includes('status')) {
          if (args.includes('--untracked-files=no')) {
            return `# branch.oid ${headSha}\n# branch.head main\n`;
          }
          throw timeoutErr;
        }
        if (args.includes('rev-parse')) {
          return `.git\n.git\n${repoDir}\n`;
        }
        throw new Error('no remote');
      },
    });
    expect(agyDegraded.vcs?.dirty).toBe(true);
  });

  it('preserves positive PR cache on transient review timeout/error, invalidates on sha change, and shortens TTL while CI is pending', async () => {
    const cacheDir = createTempDir('xsl-review-refresh-cache-');
    const baseCtx = parsePayload({ cwd: '/repo' }, { harness: 'claude' });
    const mkCtx = (branch: string, sha?: string) => ({
      ...baseCtx,
      vcs: {
        type: 'git' as const,
        branch,
        ...(sha ? { sha } : {}),
        remoteHost: 'github.com',
        remoteOwner: 'dev',
        remoteRepo: 'xstatusline',
      },
    });

    // 1. Seed positive PR cache with passing CI on sha `aaa1111`
    let calls = 0;
    const ctxSha1 = mkCtx('feat/pr-resilient', 'aaa1111');
    const seeded = await enrichReview(ctxSha1, {
      cacheDir,
      now: 100_000,
      sshConfigContent: '',
      execCommand: async () => {
        calls += 1;
        return {
          ok: true,
          stdout: JSON.stringify({
            number: 501,
            url: 'https://github.com/dev/xstatusline/pull/501',
            state: 'OPEN',
            statusCheckRollup: [
              { __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' },
            ],
          }),
        };
      },
    });
    expect(calls).toBe(1);
    expect(seeded.vcs?.pr?.number).toBe(501);

    // Within 60s on same sha -> cache hit
    const sameShaHit = await enrichReview(ctxSha1, {
      cacheDir,
      now: 120_000,
      sshConfigContent: '',
      execCommand: async () => {
        calls += 1;
        throw new Error('should hit cache');
      },
    });
    expect(calls).toBe(1);
    expect(sameShaHit.vcs?.pr?.number).toBe(501);

    // After 60s expiry, transient timeout MUST NOT wipe out PR #501 with `{ pr: null }`
    const afterTimeout = await enrichReview(ctxSha1, {
      cacheDir,
      now: 170_000,
      sshConfigContent: '',
      execCommand: async () => {
        calls += 1;
        return { ok: false, stdout: '', stderr: 'request timed out', transientError: true };
      },
    });
    expect(calls).toBe(2);
    expect(afterTimeout.vcs?.pr?.number).toBe(501);

    // Within short 5s retry backoff, serves preserved stale PR without re-invoking gh
    const withinBackoff = await enrichReview(ctxSha1, {
      cacheDir,
      now: 173_000,
      sshConfigContent: '',
      execCommand: async () => {
        calls += 1;
        throw new Error('should respect transient backoff');
      },
    });
    expect(calls).toBe(2);
    expect(withinBackoff.vcs?.pr?.number).toBe(501);

    // After 5s backoff expires, retries gh cleanly and updates PR/CI
    const recovered = await enrichReview(ctxSha1, {
      cacheDir,
      now: 176_000,
      sshConfigContent: '',
      execCommand: async () => {
        calls += 1;
        return {
          ok: true,
          stdout: JSON.stringify({
            number: 501,
            url: 'https://github.com/dev/xstatusline/pull/501',
            state: 'OPEN',
            statusCheckRollup: [
              { __typename: 'CheckRun', status: 'IN_PROGRESS', conclusion: null },
            ],
          }),
        };
      },
    });
    expect(calls).toBe(3);
    expect(recovered.vcs?.pr?.ciChecks?.state).toBe('pending');

    // 2. Pending CI shortens positive TTL to 15s (still cached at +10s, refreshes at +16s)
    const pendingHit = await enrichReview(ctxSha1, {
      cacheDir,
      now: 186_000,
      sshConfigContent: '',
      execCommand: async () => {
        calls += 1;
        throw new Error('pending CI should still be cached at +10s');
      },
    });
    expect(calls).toBe(3);
    expect(pendingHit.vcs?.pr?.ciChecks?.state).toBe('pending');

    const pendingRefreshed = await enrichReview(ctxSha1, {
      cacheDir,
      now: 192_000, // +16s > 15s pending TTL
      sshConfigContent: '',
      execCommand: async () => {
        calls += 1;
        return {
          ok: true,
          stdout: JSON.stringify({
            number: 501,
            url: 'https://github.com/dev/xstatusline/pull/501',
            state: 'OPEN',
            statusCheckRollup: [
              { __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' },
            ],
          }),
        };
      },
    });
    expect(calls).toBe(4);
    expect(pendingRefreshed.vcs?.pr?.ciChecks?.state).toBe('passing');

    // 3. New commit (`sha` changes to `bbb2222`) invalidates 60s positive cache immediately
    const ctxSha2 = mkCtx('feat/pr-resilient', 'bbb2222');
    const afterPush = await enrichReview(ctxSha2, {
      cacheDir,
      now: 194_000, // only +2s after previous passing fetch!
      sshConfigContent: '',
      execCommand: async () => {
        calls += 1;
        return {
          ok: true,
          stdout: JSON.stringify({
            number: 501,
            url: 'https://github.com/dev/xstatusline/pull/501',
            state: 'OPEN',
            statusCheckRollup: [{ __typename: 'CheckRun', status: 'QUEUED', conclusion: null }],
          }),
        };
      },
    });
    expect(calls).toBe(5);
    expect(afterPush.vcs?.pr?.ciChecks?.state).toBe('pending');

    // 4. Definitive "no pull requests found" still caches negative lookup for 15s
    let noPrCalls = 0;
    const noPrCtx = mkCtx('feat/definitive-none', 'ccc3333');
    await enrichReview(noPrCtx, {
      cacheDir,
      now: 300_000,
      sshConfigContent: '',
      execCommand: async () => {
        noPrCalls += 1;
        return {
          ok: false,
          stdout: '',
          stderr: 'no pull requests found for branch "feat/definitive-none"',
        };
      },
    });
    await enrichReview(noPrCtx, {
      cacheDir,
      now: 310_000,
      sshConfigContent: '',
      execCommand: async () => {
        noPrCalls += 1;
        return { ok: false, stdout: '' };
      },
    });
    expect(noPrCalls).toBe(1);
  });

  it('wires config.cache.customCommandTtlSeconds as default TTL in custom-command widget while honoring per-widget cacheTtlSec overrides', async () => {
    const tmpCwd = createTempDir('xsl-custom-cmd-ttl-');
    const isolatedXdg = createTempDir('xsl-custom-cmd-xdg-');
    const countFile = path.join(tmpCwd, 'runs.txt');
    const scriptFile = path.join(tmpCwd, 'counter.cjs');
    fs.writeFileSync(
      scriptFile,
      [
        "const fs = require('node:fs');",
        `const p = ${JSON.stringify(countFile)};`,
        "const n = fs.existsSync(p) ? Number(fs.readFileSync(p, 'utf8')) + 1 : 1;",
        'fs.writeFileSync(p, String(n));',
        "process.stdout.write('run-' + n);",
        '',
      ].join('\n'),
      'utf8',
    );
    const baseStatus = parsePayload({ cwd: tmpCwd }, { harness: 'claude' });
    const command = `${JSON.stringify(process.execPath)} ${JSON.stringify(scriptFile)}`;

    const mkWidgetCtx = (now: number, customCommandTtlSeconds?: number) => {
      const cfg = createDefaultConfig();
      if (customCommandTtlSeconds !== undefined) {
        cfg.cache = { customCommandTtlSeconds };
      }
      return {
        status: baseStatus,
        config: { ...cfg, activeHarness: 'claude' as const },
        theme: getTheme('default'),
        icons: getIconSet('none'),
        now,
      };
    };

    const prevXdg = process.env.XDG_CACHE_HOME;
    process.env.XDG_CACHE_HOME = isolatedXdg;
    try {
      // 1. Default config TTL (30s) caches output when widget metadata.cacheTtlSec is unset
      const seg1 = await customCommandWidget.render(
        { id: 'cc-1', type: 'custom-command', command, timeoutMs: 2000 },
        mkWidgetCtx(1_800_000_000_000, 30),
      );
      const seg2 = await customCommandWidget.render(
        { id: 'cc-1', type: 'custom-command', command, timeoutMs: 2000 },
        mkWidgetCtx(1_800_000_010_000, 30),
      );
      expect(seg1?.text).toBe('run-1');
      expect(seg2?.text).toBe('run-1');

      // Past 30s config TTL -> re-executes command
      const seg3 = await customCommandWidget.render(
        { id: 'cc-1', type: 'custom-command', command, timeoutMs: 2000 },
        mkWidgetCtx(1_800_000_035_000, 30),
      );
      expect(seg3?.text).toBe('run-2');

      // 2. Explicit per-widget `metadata.cacheTtlSec: 0` disables caching even when config TTL is 30s
      const seg4 = await customCommandWidget.render(
        {
          id: 'cc-1',
          type: 'custom-command',
          command,
          timeoutMs: 2000,
          metadata: { cacheTtlSec: 0 },
        },
        mkWidgetCtx(1_800_000_036_000, 30),
      );
      expect(seg4?.text).toBe('run-3');

      // 3. Explicit per-widget `metadata.cacheTtlSec: 120` overrides shorter config TTL (5s)
      const seg5 = await customCommandWidget.render(
        {
          id: 'cc-1',
          type: 'custom-command',
          command,
          timeoutMs: 2000,
          metadata: { cacheTtlSec: 120 },
        },
        mkWidgetCtx(1_800_000_070_000, 5),
      );
      const seg6 = await customCommandWidget.render(
        {
          id: 'cc-1',
          type: 'custom-command',
          command,
          timeoutMs: 2000,
          metadata: { cacheTtlSec: 120 },
        },
        mkWidgetCtx(1_800_000_120_000, 5),
      );
      expect(seg5?.text).toBe('run-4');
      expect(seg6?.text).toBe('run-4');
    } finally {
      if (prevXdg === undefined) {
        delete process.env.XDG_CACHE_HOME;
      } else {
        process.env.XDG_CACHE_HOME = prevXdg;
      }
    }
  });
});
