import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parsePayload } from '../src/adapters/registry.js';
import {
  enrichGit,
  probeGitStatus,
  readGitMtimeFingerprint,
  resolveGitDir,
} from '../src/enrichers/git.js';
import {
  enrichReview,
  parseGitHubCiChecks,
  parseGitHubPrJson,
  parseGitLabCiChecks,
  parseGitLabMrJson,
} from '../src/enrichers/review.js';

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
});
