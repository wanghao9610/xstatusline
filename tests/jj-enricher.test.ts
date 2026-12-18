import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parsePayload } from '../src/adapters/registry.js';
import { createDefaultConfig } from '../src/config/defaults.js';
import { resolveConfigForHarness } from '../src/config/store.js';
import type { WidgetContext } from '../src/core/types.js';
import {
  JJ_BACKOFF_SCHEDULE_MS,
  JJ_READONLY_ARGS,
  computeJjBackoffMs,
  detectJjRoot,
  enrichJj,
  parseJjDiffStat,
  parseJjLogOutput,
  probeJjStatus,
  readJjMtimeFingerprint,
  type JjCommandExecutor,
} from '../src/enrichers/jj.js';
import { getIconSet, getTheme } from '../src/render/themes.js';
import {
  acquireProcLock,
  getProcLockPath,
  isPidAlive,
  readProcLock,
  releaseProcLock,
} from '../src/utils/proc-lock.js';
import { gitBranchWidget, gitChangesWidget, gitWorktreeWidget } from '../src/widgets/git.js';
import { gitRootDirWidget } from '../src/widgets/workspace.js';

const tempDirs: string[] = [];
const pidsToCleanup: number[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function trackPid(pid: number | undefined): void {
  if (typeof pid === 'number' && Number.isInteger(pid) && pid > 0) {
    pidsToCleanup.push(pid);
  }
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 2_000,
  intervalMs = 15,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return predicate();
}

afterEach(() => {
  while (pidsToCleanup.length > 0) {
    const pid = pidsToCleanup.pop();
    if (!pid) {
      continue;
    }
    if (process.platform !== 'win32') {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        // ignore
      }
    }
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // ignore
    }
  }

  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('JJ enricher: detectJjRoot & parsers', () => {
  it('detects .jj root by walking upward without spawning processes and ignores .jj files', () => {
    const repoRoot = createTempDir('xsl-jj-root-');
    fs.mkdirSync(path.join(repoRoot, '.jj'));
    const nested = path.join(repoRoot, 'packages', 'core', 'src');
    fs.mkdirSync(nested, { recursive: true });

    expect(detectJjRoot(repoRoot)).toBe(path.resolve(repoRoot));
    expect(detectJjRoot(nested)).toBe(path.resolve(repoRoot));

    const plainDir = createTempDir('xsl-jj-none-');
    expect(detectJjRoot(plainDir)).toBeNull();
    expect(detectJjRoot('')).toBeNull();
    expect(detectJjRoot('   ')).toBeNull();

    // A regular file named `.jj` must not be treated as a JJ repository directory
    const fileDir = createTempDir('xsl-jj-file-');
    fs.writeFileSync(path.join(fileDir, '.jj'), 'not a directory', 'utf8');
    expect(detectJjRoot(fileDir)).toBeNull();
  });

  it('parses labeled jj log template output including bookmarks, workspaces, and colon descriptions', () => {
    const parsed = parseJjLogOutput(
      [
        'change_id:qpvuntsm',
        'bookmarks:feat/jj*, main, feat/jj',
        'workspaces:feature-ws@ default@',
        'empty:false',
        'description:feat(jj): support read-only enricher',
      ].join('\n'),
    );

    expect(parsed).toEqual({
      jjChangeId: 'qpvuntsm',
      jjBookmarks: ['feat/jj', 'main'],
      workspaces: ['feature-ws', 'default'],
      empty: false,
      jjDescription: 'feat(jj): support read-only enricher',
    });

    // Empty bookmarks and description on a clean working copy
    const clean = parseJjLogOutput(
      [
        'change_id:zzzzzzzz',
        'bookmarks:',
        'workspaces:default@',
        'empty:true',
        'description:',
      ].join('\n'),
    );
    expect(clean).toEqual({
      jjChangeId: 'zzzzzzzz',
      workspaces: ['default'],
      empty: true,
    });

    expect(parseJjLogOutput('')).toBeNull();
    expect(parseJjLogOutput('unrecognized output without fields')).toBeNull();
  });

  it('parses jj diff --stat summaries across plural, singular, binary, and empty diffs', () => {
    expect(
      parseJjDiffStat(
        [
          'src/enrichers/jj.ts | 42 +++++++++++++++++++++++++++---------------',
          'tests/jj.test.ts    | 10 ++++++++++',
          '2 files changed, 37 insertions(+), 15 deletions(-)',
        ].join('\n'),
      ),
    ).toEqual({
      filesChanged: 2,
      insertions: 37,
      deletions: 15,
      hasChanges: true,
    });

    expect(parseJjDiffStat('1 file changed, 1 insertion(+), 0 deletions(-)')).toEqual({
      filesChanged: 1,
      insertions: 1,
      deletions: 0,
      hasChanges: true,
    });

    // Binary or empty new file counts as changed even with 0 line insertions/deletions
    expect(
      parseJjDiffStat('logo.png | (binary)\n1 file changed, 0 insertions(+), 0 deletions(-)'),
    ).toEqual({
      filesChanged: 1,
      insertions: 0,
      deletions: 0,
      hasChanges: true,
    });

    expect(parseJjDiffStat('0 files changed, 0 insertions(+), 0 deletions(-)')).toEqual({
      filesChanged: 0,
      insertions: 0,
      deletions: 0,
      hasChanges: false,
    });

    expect(parseJjDiffStat('')).toEqual({
      filesChanged: 0,
      insertions: 0,
      deletions: 0,
      hasChanges: false,
    });
  });
});

describe('JJ enricher: enrichJj & probeJjStatus', () => {
  it('skips immediately without invoking jj when not a JJ repo and vcs.type !== jj', async () => {
    const plainDir = createTempDir('xsl-jj-skip-');
    const cacheDir = createTempDir('xsl-jj-skip-cache-');
    const baseCtx = parsePayload({ cwd: plainDir }, { harness: 'claude' });

    let called = 0;
    const result = await enrichJj(baseCtx, {
      cacheDir,
      execCommand: async () => {
        called += 1;
        return { ok: true, stdout: '' };
      },
    });

    expect(called).toBe(0);
    expect(result).toBe(baseCtx);
  });

  it('runs read-only jj commands with --ignore-working-copy, populates vcs & repoRoot, and caches results', async () => {
    const repoRoot = createTempDir('xsl-jj-repo-');
    fs.mkdirSync(path.join(repoRoot, '.jj'));
    const subDir = path.join(repoRoot, 'src');
    fs.mkdirSync(subDir, { recursive: true });
    const cacheDir = createTempDir('xsl-jj-cache-');

    const calls: Array<{ cmd: string; args: string[]; timeoutMs: number }> = [];
    const mockExec: JjCommandExecutor = async (cmd, args, opts) => {
      calls.push({ cmd, args, timeoutMs: opts.timeoutMs });
      if (args.includes('log')) {
        return {
          ok: true,
          stdout: [
            'change_id:kmkuslsw',
            'bookmarks:feat/jj-support,main',
            'workspaces:agent-ws@',
            'empty:false',
            'description:Add Jujutsu enricher',
          ].join('\n'),
        };
      }
      if (args.includes('diff')) {
        return {
          ok: true,
          stdout:
            'src/enrichers/jj.ts | 18 +++++++++++++-----\n1 file changed, 13 insertions(+), 5 deletions(-)\n',
        };
      }
      return { ok: false, stdout: '' };
    };

    const baseCtx = parsePayload({ cwd: subDir }, { harness: 'claude' });
    const enriched = await enrichJj(baseCtx, {
      cacheDir,
      now: 100_000,
      execCommand: mockExec,
    });

    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.cmd).toBe('jj');
      expect(call.args.slice(0, JJ_READONLY_ARGS.length)).toEqual([...JJ_READONLY_ARGS]);
      expect(call.timeoutMs).toBe(1_500);
    }

    expect(enriched.workspace.repoRoot).toBe(path.resolve(repoRoot));
    expect(enriched.vcs).toMatchObject({
      type: 'jj',
      branch: 'feat/jj-support',
      worktree: 'agent-ws',
      dirty: true,
      insertions: 13,
      deletions: 5,
      jjChangeId: 'kmkuslsw',
      jjDescription: 'Add Jujutsu enricher',
      jjBookmarks: ['feat/jj-support', 'main'],
    });

    // Cached hit within default 2000ms TTL does not spawn jj again
    const cachedHit = await enrichJj(baseCtx, {
      cacheDir,
      now: 101_500,
      execCommand: mockExec,
    });
    expect(calls).toHaveLength(2);
    expect(cachedHit.vcs?.jjChangeId).toBe('kmkuslsw');

    // After TTL expiry, re-runs jj commands
    await enrichJj(baseCtx, {
      cacheDir,
      now: 103_000,
      execCommand: mockExec,
    });
    expect(calls).toHaveLength(4);

    // Preserves pre-existing native branch, repoRoot, and change ID
    const withNative = {
      ...baseCtx,
      workspace: { ...baseCtx.workspace, repoRoot: '/custom/root' },
      vcs: { type: 'jj' as const, branch: 'native-bm', jjChangeId: 'nativeid' },
    };
    const merged = await enrichJj(withNative, {
      cacheDir,
      now: 103_500,
      execCommand: mockExec,
    });
    expect(merged.workspace.repoRoot).toBe('/custom/root');
    expect(merged.vcs?.branch).toBe('native-bm');
    expect(merged.vcs?.jjChangeId).toBe('nativeid');
    expect(merged.vcs?.jjDescription).toBe('Add Jujutsu enricher');
  });

  it('resolves repoRoot via jj workspace root when vcs.type === jj without local .jj and picks matching workspace', async () => {
    const cacheDir = createTempDir('xsl-jj-virtual-cache-');
    const virtualCwd = path.join(os.tmpdir(), 'xsl-jj-nonexistent-ws', 'sub');
    const baseCtx = {
      ...parsePayload({ cwd: virtualCwd }, { harness: 'agy' }),
      vcs: { type: 'jj' as const },
    };

    const seenSubcmds: string[] = [];
    const enriched = await enrichJj(baseCtx, {
      cacheDir,
      cacheTtlMs: 0,
      execCommand: async (_cmd, args) => {
        if (args.includes('log')) {
          seenSubcmds.push('log');
          return {
            ok: true,
            stdout: [
              'change_id:pqrstuvw',
              'bookmarks:release/v2',
              'workspaces:default@ my-ws@',
              'empty:true',
              'description:Prepare v2 release',
            ].join('\n'),
          };
        }
        if (args.includes('diff')) {
          seenSubcmds.push('diff');
          return { ok: true, stdout: '0 files changed, 0 insertions(+), 0 deletions(-)\n' };
        }
        if (args.includes('workspace') && args.includes('root')) {
          seenSubcmds.push('workspace-root');
          return { ok: true, stdout: '/repos/my-ws\n' };
        }
        return { ok: false, stdout: '' };
      },
    });

    expect(seenSubcmds.sort()).toEqual(['diff', 'log', 'workspace-root']);
    expect(enriched.workspace.repoRoot).toBe(path.resolve('/repos/my-ws'));
    expect(enriched.vcs?.worktree).toBe('my-ws');
    expect(enriched.vcs?.branch).toBe('release/v2');
    expect(enriched.vcs?.dirty).toBe(false);
    expect(enriched.vcs?.insertions).toBe(0);
    expect(enriched.vcs?.deletions).toBe(0);
  });

  it('handles partial diff timeout and total command failure/exception without throwing', async () => {
    const repoRoot = createTempDir('xsl-jj-timeout-');
    fs.mkdirSync(path.join(repoRoot, '.jj'));
    const cacheDir = createTempDir('xsl-jj-timeout-cache-');
    const baseCtx = parsePayload({ cwd: repoRoot }, { harness: 'claude' });

    // Partial failure: diff times out / fails, log succeeds
    const partial = await enrichJj(baseCtx, {
      cacheDir,
      cacheTtlMs: 0,
      execCommand: async (_cmd, args) => {
        if (args.includes('log')) {
          return {
            ok: true,
            stdout: [
              'change_id:abcdef12',
              'bookmarks:',
              'workspaces:default@',
              'empty:false',
              'description:WIP change',
            ].join('\n'),
          };
        }
        throw new Error('ETIMEDOUT');
      },
    });
    expect(partial.vcs?.type).toBe('jj');
    expect(partial.vcs?.jjChangeId).toBe('abcdef12');
    expect(partial.vcs?.dirty).toBe(true);
    expect(partial.vcs?.insertions).toBeUndefined();
    expect(partial.vcs?.deletions).toBeUndefined();

    // Total failure (e.g. jj not installed or timed out): returns status unchanged and caches negative probe
    let failCalls = 0;
    const failed1 = await enrichJj(baseCtx, {
      cacheDir,
      now: 500_000,
      execCommand: async () => {
        failCalls += 1;
        throw new Error('ENOENT: jj not found');
      },
    });
    expect(failed1).toEqual(baseCtx);
    expect(failCalls).toBe(2);

    // Negative lookup is cached within TTL
    const probedCached = await probeJjStatus(repoRoot, {
      cacheDir,
      now: 501_000,
      execCommand: async () => {
        failCalls += 1;
        return { ok: true, stdout: 'change_id:shouldnotrun\n' };
      },
    });
    expect(probedCached).toBeNull();
    expect(failCalls).toBe(2);
  });

  it('integrates JJ-enriched context cleanly with git-branch, git-changes, git-worktree, and git-root-dir widgets', async () => {
    const repoRoot = path.join(createTempDir('xsl-jj-widget-parent-'), 'jj-demo-repo');
    fs.mkdirSync(path.join(repoRoot, '.jj'), { recursive: true });
    const cacheDir = createTempDir('xsl-jj-widget-cache-');

    const status = await enrichJj(parsePayload({ cwd: repoRoot }, { harness: 'claude' }), {
      cacheDir,
      cacheTtlMs: 0,
      execCommand: async (_cmd, args) => {
        if (args.includes('log')) {
          return {
            ok: true,
            stdout: [
              'change_id:wvutsrqp',
              'bookmarks:main,feat/jj',
              'workspaces:ws-jj@',
              'empty:false',
              'description:JJ widget synergy',
            ].join('\n'),
          };
        }
        return {
          ok: true,
          stdout: '2 files changed, 21 insertions(+), 4 deletions(-)\n',
        };
      },
    });

    const config = resolveConfigForHarness(createDefaultConfig(), 'claude');
    const widgetCtx: WidgetContext = {
      status,
      config,
      theme: getTheme(config.theme),
      icons: getIconSet('text'),
      now: 1_796_200_000_000,
    };

    const branchSeg = await gitBranchWidget.render({ id: 'b', type: 'git-branch' }, widgetCtx);
    const changesSeg = await gitChangesWidget.render({ id: 'c', type: 'git-changes' }, widgetCtx);
    const wtSeg = await gitWorktreeWidget.render({ id: 'w', type: 'git-worktree' }, widgetCtx);
    const rootSeg = await gitRootDirWidget.render({ id: 'r', type: 'git-root-dir' }, widgetCtx);

    expect(branchSeg?.text).toContain('main, feat/jj');
    expect(changesSeg?.text).toContain('+21');
    expect(changesSeg?.text).toContain('-4');
    expect(wtSeg?.text).toContain('ws-jj');
    expect(rootSeg?.text).toContain('jj-demo-repo');
  });

  it('preserves positive JJ cache across 15s transient-timeout backoff, caps non-transient negative TTL to <=3s, invalidates early on .jj/repo/op_heads/heads mtime, and prefers fresh probed branch/dirty on AGY/Grok', async () => {
    const repoRoot = createTempDir('xsl-jj-mtime-');
    const opHeadsDir = path.join(repoRoot, '.jj', 'repo', 'op_heads', 'heads');
    fs.mkdirSync(opHeadsDir, { recursive: true });
    const cacheDir = createTempDir('xsl-jj-mtime-cache-');

    const fpBefore = readJjMtimeFingerprint(repoRoot);
    expect(fpBefore?.opHeadsMtimeMs).not.toBeNull();

    let logCalls = 0;
    let fakeBookmark = 'feat/initial';
    let fakeEmpty = false;
    const mockExec: JjCommandExecutor = async (_cmd, args) => {
      if (args.includes('log')) {
        logCalls += 1;
        return {
          ok: true,
          stdout: [
            'change_id:aaaa1111',
            `bookmarks:${fakeBookmark}`,
            'workspaces:default@',
            `empty:${fakeEmpty}`,
            'description:jj op',
          ].join('\n'),
        };
      }
      return {
        ok: true,
        stdout: fakeEmpty
          ? '0 files changed, 0 insertions(+), 0 deletions(-)\n'
          : '1 file changed, 3 insertions(+), 1 deletion(-)\n',
      };
    };

    // 1. Seed positive JJ cache with long 60s TTL
    const first = await probeJjStatus(repoRoot, {
      cacheDir,
      cacheTtlSeconds: 60,
      now: 100_000,
      execCommand: mockExec,
    });
    expect(logCalls).toBe(1);
    expect(first?.branch).toBe('feat/initial');

    // Within 60s and unchanged op_heads mtime -> cache hit
    const cachedHit = await probeJjStatus(repoRoot, {
      cacheDir,
      cacheTtlSeconds: 60,
      now: 120_000,
      execCommand: mockExec,
    });
    expect(logCalls).toBe(1);
    expect(cachedHit?.branch).toBe('feat/initial');

    // Touch `.jj/repo/op_heads/heads` mtime -> early invalidation even within 60s TTL!
    fakeBookmark = 'feat/updated';
    const stat = fs.statSync(opHeadsDir);
    const nextSec = stat.mtimeMs / 1000 + 15;
    fs.utimesSync(opHeadsDir, nextSec, nextSec);
    const afterOpHeadBump = await probeJjStatus(repoRoot, {
      cacheDir,
      cacheTtlSeconds: 60,
      now: 121_000,
      execCommand: mockExec,
    });
    expect(logCalls).toBe(2);
    expect(afterOpHeadBump?.branch).toBe('feat/updated');

    // Secondary workspace `.jj/repo` file pointer also resolves `op_heads/heads` mtime
    const secondaryWs = createTempDir('xsl-jj-secondary-');
    fs.mkdirSync(path.join(secondaryWs, '.jj'), { recursive: true });
    fs.writeFileSync(
      path.join(secondaryWs, '.jj', 'repo'),
      path.join(repoRoot, '.jj', 'repo'),
      'utf8',
    );
    expect(readJjMtimeFingerprint(secondaryWs)?.opHeadsMtimeMs).toBe(
      readJjMtimeFingerprint(repoRoot)?.opHeadsMtimeMs,
    );

    // 2. After TTL expiry, transient timeout MUST NOT overwrite positive JJ cache with `{ ok: false }`
    //    and enters the 15s exponential backoff window (NOT truncated by the default 2s cache TTL).
    const onTimeout = await probeJjStatus(repoRoot, {
      cacheDir,
      now: 190_000,
      execCommand: async () => {
        throw Object.assign(new Error('Command timed out'), {
          killed: true,
          signal: 'SIGTERM',
        });
      },
    });
    expect(onTimeout?.branch).toBe('feat/updated');
    expect(onTimeout?.jjChangeId).toBe('aaaa1111');

    // Within 15s backoff (5s later), serves preserved stale positive cache without spawning jj
    let recoveredCalls = 0;
    const stillBackedOff = await probeJjStatus(repoRoot, {
      cacheDir,
      now: 195_000,
      execCommand: async (cmd, args, opts) => {
        if (args.includes('log')) recoveredCalls += 1;
        return mockExec(cmd, args, opts);
      },
    });
    expect(recoveredCalls).toBe(0);
    expect(stillBackedOff?.branch).toBe('feat/updated');

    // Once the 15s backoff window elapses, retries cleanly and recovers
    const recovered = await probeJjStatus(repoRoot, {
      cacheDir,
      now: 205_000,
      execCommand: async (cmd, args, opts) => {
        if (args.includes('log')) recoveredCalls += 1;
        return mockExec(cmd, args, opts);
      },
    });
    expect(recoveredCalls).toBe(1);
    expect(recovered?.branch).toBe('feat/updated');

    // 3. Cold negative cache TTL is capped to <= 5s even when cacheTtlSeconds=60
    const coldFailRepo = createTempDir('xsl-jj-cold-neg-');
    fs.mkdirSync(path.join(coldFailRepo, '.jj'), { recursive: true });
    let coldAttempts = 0;
    await probeJjStatus(coldFailRepo, {
      cacheDir,
      cacheTtlSeconds: 60,
      now: 300_000,
      execCommand: async (_cmd, args) => {
        if (args.includes('log')) coldAttempts += 1;
        throw new Error('ENOENT: jj not found');
      },
    });
    expect(coldAttempts).toBe(1);
    // 1s later -> negative cache hit
    await probeJjStatus(coldFailRepo, {
      cacheDir,
      cacheTtlSeconds: 60,
      now: 301_000,
      execCommand: async (_cmd, args) => {
        if (args.includes('log')) coldAttempts += 1;
        return { ok: true, stdout: '' };
      },
    });
    expect(coldAttempts).toBe(1);
    // 6s later (well under 60s!) -> negative cache expired, retries cleanly
    await probeJjStatus(coldFailRepo, {
      cacheDir,
      cacheTtlSeconds: 60,
      now: 306_000,
      execCommand: async (_cmd, args) => {
        if (args.includes('log')) coldAttempts += 1;
        return { ok: true, stdout: '' };
      },
    });
    expect(coldAttempts).toBe(2);

    // 4. Fresh non-degraded JJ probe supersedes stale AGY/Grok host branch and dirty fields
    fakeBookmark = 'feat/live-jj';
    fakeEmpty = true;
    const agyStaleJj = parsePayload(
      {
        product: 'antigravity-cli',
        cwd: repoRoot,
        vcs: { type: 'jj', branch: 'stale-agy-bm', dirty: true },
      },
      { harness: 'agy' },
    );
    const agyEnriched = await enrichJj(agyStaleJj, {
      cacheDir,
      cacheTtlMs: 0,
      execCommand: mockExec,
    });
    expect(agyEnriched.vcs?.branch).toBe('feat/live-jj');
    expect(agyEnriched.vcs?.dirty).toBe(false);

    const grokReplayJj = parsePayload(
      {
        schema_version: 1,
        trigger: 'refresh_interval',
        cwd: repoRoot,
        workspace: {
          current_dir: repoRoot,
          repo_root: '/native/jj-root',
          branch: 'stale-grok-bm',
        },
      },
      { harness: 'grok' },
    );
    const grokEnriched = await enrichJj(grokReplayJj, {
      cacheDir,
      cacheTtlMs: 0,
      execCommand: mockExec,
    });
    expect(grokEnriched.vcs?.branch).toBe('feat/live-jj');
    expect(grokEnriched.vcs?.dirty).toBe(false);
    expect(grokEnriched.workspace.repoRoot).toBe('/native/jj-root');
  });
});

describe('JJ enricher: hardening (exponential backoff, proc-lock, boundedSpawn SIGKILL)', () => {
  it('enforces exponential backoff ladder (15s -> 30s -> 60s -> 120s -> 300s), resets to 0 on full success, and handles degraded partial and cold transient timeouts', async () => {
    expect(JJ_BACKOFF_SCHEDULE_MS).toEqual([15_000, 30_000, 60_000, 120_000, 300_000]);
    expect(computeJjBackoffMs(0)).toBe(0);
    expect(computeJjBackoffMs(-2)).toBe(0);
    expect(computeJjBackoffMs(0.5)).toBe(0);
    expect(computeJjBackoffMs(Number.NaN)).toBe(0);
    expect(computeJjBackoffMs(1)).toBe(15_000);
    expect(computeJjBackoffMs(2)).toBe(30_000);
    expect(computeJjBackoffMs(3)).toBe(60_000);
    expect(computeJjBackoffMs(4)).toBe(120_000);
    expect(computeJjBackoffMs(5)).toBe(300_000);
    expect(computeJjBackoffMs(6)).toBe(300_000);

    const repoRoot = createTempDir('xsl-jj-backoff-');
    fs.mkdirSync(path.join(repoRoot, '.jj', 'repo', 'op_heads', 'heads'), { recursive: true });
    fs.mkdirSync(path.join(repoRoot, '.jj', 'working_copy'), { recursive: true });
    fs.writeFileSync(path.join(repoRoot, '.jj', 'working_copy', 'checkout'), 'chk1', 'utf8');
    const cacheDir = createTempDir('xsl-jj-backoff-cache-');

    let logCalls = 0;
    const okExec: JjCommandExecutor = async (_cmd, args) => {
      if (args.includes('log')) {
        logCalls += 1;
        return {
          ok: true,
          stdout: [
            'change_id:bbbb2222',
            'bookmarks:feat/backoff',
            'workspaces:default@',
            'empty:false',
            'description:seed snapshot',
          ].join('\n'),
        };
      }
      return { ok: true, stdout: '1 file changed, 2 insertions(+), 1 deletion(-)\n' };
    };
    const timeoutExec: JjCommandExecutor = async (_cmd, args) => {
      if (args.includes('log')) {
        logCalls += 1;
      }
      return { ok: false, stdout: '', stderr: 'timed out', transientError: true };
    };

    // Seed positive cache with default short 2s TTL
    let now = 100_000;
    const seeded = await probeJjStatus(repoRoot, { cacheDir, now, execCommand: okExec });
    expect(seeded?.branch).toBe('feat/backoff');
    expect(logCalls).toBe(1);

    // Move past 2s TTL, then walk the entire 15s -> 30s -> 60s -> 120s -> 300s -> 300s ladder
    now = 105_000;
    const expectedWindows = [15_000, 30_000, 60_000, 120_000, 300_000, 300_000];
    let expectedLogCalls = 1;

    for (const windowMs of expectedWindows) {
      const duringTimeout = await probeJjStatus(repoRoot, {
        cacheDir,
        now,
        execCommand: timeoutExec,
      });
      expectedLogCalls += 1;
      expect(logCalls).toBe(expectedLogCalls);
      if (now - 100_000 <= 10 * 60_000) {
        expect(duringTimeout?.branch).toBe('feat/backoff');
      } else {
        expect(duringTimeout).toBeNull();
      }

      // 1ms before backoff expires -> MUST NOT spawn jj even though default cacheTtlMs is 2s!
      const beforeExpiry = await probeJjStatus(repoRoot, {
        cacheDir,
        now: now + windowMs - 1,
        execCommand: okExec,
      });
      expect(logCalls).toBe(expectedLogCalls);
      if (now - 100_000 <= 10 * 60_000) {
        expect(beforeExpiry?.branch).toBe('feat/backoff');
      } else {
        expect(beforeExpiry).toBeNull();
      }

      now += windowMs;
    }

    // Full non-degraded success at backoff expiry resets consecutiveTimeouts back to 0
    const recovered = await probeJjStatus(repoRoot, { cacheDir, now, execCommand: okExec });
    expectedLogCalls += 1;
    expect(logCalls).toBe(expectedLogCalls);
    expect(recovered?.branch).toBe('feat/backoff');

    // After 2s TTL expires, next transient timeout starts fresh at 15s (not 300s!)
    now += 3_000;
    await probeJjStatus(repoRoot, { cacheDir, now, execCommand: timeoutExec });
    expectedLogCalls += 1;
    expect(logCalls).toBe(expectedLogCalls);

    await probeJjStatus(repoRoot, { cacheDir, now: now + 14_999, execCommand: okExec });
    expect(logCalls).toBe(expectedLogCalls);

    await probeJjStatus(repoRoot, { cacheDir, now: now + 15_000, execCommand: okExec });
    expectedLogCalls += 1;
    expect(logCalls).toBe(expectedLogCalls);

    // Degraded partial probe (log ok, diff timed out) also enters 15s backoff with partial result
    now += 20_000;
    const partial = await probeJjStatus(repoRoot, {
      cacheDir,
      now,
      execCommand: async (_cmd, args) => {
        if (args.includes('log')) {
          logCalls += 1;
          return {
            ok: true,
            stdout: [
              'change_id:cccc3333',
              'bookmarks:feat/partial',
              'workspaces:default@',
              'empty:false',
              'description:partial result',
            ].join('\n'),
          };
        }
        return { ok: false, stdout: '', stderr: 'timed out', transientError: true };
      },
    });
    expectedLogCalls += 1;
    expect(logCalls).toBe(expectedLogCalls);
    expect(partial?.branch).toBe('feat/partial');
    expect(partial?.insertions).toBeUndefined();

    const partialBackedOff = await probeJjStatus(repoRoot, {
      cacheDir,
      now: now + 10_000,
      execCommand: okExec,
    });
    expect(logCalls).toBe(expectedLogCalls);
    expect(partialBackedOff?.branch).toBe('feat/partial');

    // Cold transient timeout (no prior positive cache) honors 15s backoff (returning null)
    const coldRepo = createTempDir('xsl-jj-cold-timeout-');
    fs.mkdirSync(path.join(coldRepo, '.jj'), { recursive: true });
    let coldTimeoutCalls = 0;
    const coldRes1 = await probeJjStatus(coldRepo, {
      cacheDir,
      now: 500_000,
      execCommand: async (_cmd, args) => {
        if (args.includes('log')) coldTimeoutCalls += 1;
        return { ok: false, stdout: '', transientError: true };
      },
    });
    expect(coldRes1).toBeNull();
    expect(coldTimeoutCalls).toBe(1);

    const coldRes2 = await probeJjStatus(coldRepo, {
      cacheDir,
      now: 510_000,
      execCommand: async (_cmd, args) => {
        if (args.includes('log')) coldTimeoutCalls += 1;
        return { ok: true, stdout: 'change_id:never\n' };
      },
    });
    expect(coldRes2).toBeNull();
    expect(coldTimeoutCalls).toBe(1);

    await probeJjStatus(coldRepo, {
      cacheDir,
      now: 515_000,
      execCommand: async (_cmd, args) => {
        if (args.includes('log')) coldTimeoutCalls += 1;
        return { ok: true, stdout: '' };
      },
    });
    expect(coldTimeoutCalls).toBe(2);
  });

  it('breaks exponential backoff early when .jj/repo/op_heads/heads or .jj/working_copy/checkout mtime changes', async () => {
    const repoRoot = createTempDir('xsl-jj-break-backoff-');
    const opHeadsDir = path.join(repoRoot, '.jj', 'repo', 'op_heads', 'heads');
    const checkoutPath = path.join(repoRoot, '.jj', 'working_copy', 'checkout');
    fs.mkdirSync(opHeadsDir, { recursive: true });
    fs.mkdirSync(path.dirname(checkoutPath), { recursive: true });
    fs.writeFileSync(checkoutPath, 'initial', 'utf8');
    const cacheDir = createTempDir('xsl-jj-break-backoff-cache-');

    let calls = 0;
    let currentBookmark = 'feat/v1';
    const okExec: JjCommandExecutor = async (_cmd, args) => {
      if (args.includes('log')) {
        calls += 1;
        return {
          ok: true,
          stdout: [
            'change_id:dddd4444',
            `bookmarks:${currentBookmark}`,
            'workspaces:default@',
            'empty:true',
            'description:mtime self-heal',
          ].join('\n'),
        };
      }
      return { ok: true, stdout: '0 files changed, 0 insertions(+), 0 deletions(-)\n' };
    };
    const timeoutExec: JjCommandExecutor = async (_cmd, args) => {
      if (args.includes('log')) calls += 1;
      return { ok: false, stdout: '', transientError: true };
    };

    // Seed positive cache, then trigger 15s backoff at t=105_000
    await probeJjStatus(repoRoot, { cacheDir, now: 100_000, execCommand: okExec });
    await probeJjStatus(repoRoot, { cacheDir, now: 105_000, execCommand: timeoutExec });
    expect(calls).toBe(2);

    // Unchanged mtimes at t=107_000 -> stays in backoff (0 new calls)
    const backedOff1 = await probeJjStatus(repoRoot, {
      cacheDir,
      now: 107_000,
      execCommand: okExec,
    });
    expect(calls).toBe(2);
    expect(backedOff1?.branch).toBe('feat/v1');

    // 1. Bump `.jj/repo/op_heads/heads` mtime -> breaks backoff early at t=108_000!
    currentBookmark = 'feat/after-op-heads';
    const opStat = fs.statSync(opHeadsDir);
    const nextOpSec = opStat.mtimeMs / 1000 + 20;
    fs.utimesSync(opHeadsDir, nextOpSec, nextOpSec);

    const healed1 = await probeJjStatus(repoRoot, {
      cacheDir,
      now: 108_000,
      execCommand: okExec,
    });
    expect(calls).toBe(3);
    expect(healed1?.branch).toBe('feat/after-op-heads');

    // Trigger another 15s backoff at t=115_000
    await probeJjStatus(repoRoot, { cacheDir, now: 115_000, execCommand: timeoutExec });
    expect(calls).toBe(4);

    // Unchanged mtimes at t=117_000 -> stays in backoff
    await probeJjStatus(repoRoot, { cacheDir, now: 117_000, execCommand: okExec });
    expect(calls).toBe(4);

    // 2. Bump `.jj/working_copy/checkout` mtime -> breaks backoff early at t=118_000!
    currentBookmark = 'feat/after-checkout';
    const chkStat = fs.statSync(checkoutPath);
    const nextChkSec = chkStat.mtimeMs / 1000 + 20;
    fs.utimesSync(checkoutPath, nextChkSec, nextChkSec);

    const healed2 = await probeJjStatus(repoRoot, {
      cacheDir,
      now: 118_000,
      execCommand: okExec,
    });
    expect(calls).toBe(5);
    expect(healed2?.branch).toBe('feat/after-checkout');
  });

  it('skips spawning jj when cross-process lock is busy, registers/retains live childPids, and returns stale positive cache', async () => {
    const repoRoot = createTempDir('xsl-jj-lock-');
    fs.mkdirSync(path.join(repoRoot, '.jj', 'repo', 'op_heads', 'heads'), { recursive: true });
    const cacheDir = createTempDir('xsl-jj-lock-cache-');
    const cacheKey = path.resolve(repoRoot);
    const lockPath = getProcLockPath('jj', cacheKey, { cacheDir });

    let calls = 0;
    let observedRegisteredPids: number[] = [];
    const okExec: JjCommandExecutor = async (_cmd, args, opts) => {
      if (args.includes('log')) {
        calls += 1;
        opts.onSpawn?.(process.pid);
        observedRegisteredPids = readProcLock(lockPath)?.childPids ?? [];
        return {
          ok: true,
          stdout: [
            'change_id:eeee5555',
            'bookmarks:feat/locked-seed',
            'workspaces:default@',
            'empty:false',
            'description:seeded before lock',
          ].join('\n'),
        };
      }
      return { ok: true, stdout: '1 file changed, 4 insertions(+), 1 deletion(-)\n' };
    };

    // 1. Seed cache and verify child PID was registered in lockfile during probe, then cleaned up
    const seeded = await probeJjStatus(repoRoot, { cacheDir, now: 100_000, execCommand: okExec });
    expect(seeded?.branch).toBe('feat/locked-seed');
    expect(calls).toBe(1);
    expect(observedRegisteredPids).toContain(process.pid);
    expect(fs.existsSync(lockPath)).toBe(false);

    // 2. Active worker lock held by another caller -> skip spawning jj and return stale cache
    const externalLock = acquireProcLock('jj', cacheKey, {
      cacheDir,
      now: 110_000,
      leaseMs: 15_000,
      expectedChildCommands: ['jj'],
    });
    expect(externalLock.status).toBe('acquired');
    if (externalLock.status !== 'acquired') {
      return;
    }

    try {
      const whileBusy = await probeJjStatus(repoRoot, {
        cacheDir,
        now: 110_100,
        execCommand: okExec,
      });
      expect(calls).toBe(1);
      expect(whileBusy?.branch).toBe('feat/locked-seed');
      expect(whileBusy?.jjChangeId).toBe('eeee5555');
    } finally {
      releaseProcLock(externalLock.handle, { now: 110_100 });
    }

    // 3. Abandoned live child PID retained in lockfile (workerPid: 0) blocks subsequent spawns
    //    until the child exits. Pass 'jj' in argv so Linux /proc/<pid>/cmdline matches ['jj'].
    const sleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)', 'jj'], {
      stdio: 'ignore',
    });
    expect(sleeper.pid).toBeTypeOf('number');
    const sleeperPid = sleeper.pid as number;
    trackPid(sleeperPid);

    try {
      const afterAbandon = await probeJjStatus(repoRoot, {
        cacheDir,
        now: 120_000,
        execCommand: async (_cmd, args, opts) => {
          if (args.includes('log')) {
            calls += 1;
            opts.onSpawn?.(sleeperPid);
            opts.onAbandon?.(sleeperPid);
          }
          return {
            ok: false,
            stdout: '',
            stderr: 'timed out',
            transientError: true,
            abandonedChildPids: [sleeperPid],
          };
        },
      });
      expect(calls).toBe(2);
      expect(afterAbandon?.branch).toBe('feat/locked-seed');

      // Lockfile MUST remain on disk with workerPid=0 and retained sleeperPid
      const retainedLock = readProcLock(lockPath);
      expect(retainedLock).not.toBeNull();
      expect(retainedLock?.workerPid).toBe(0);
      expect(retainedLock?.childPids).toEqual([sleeperPid]);

      // Even after the 15s backoff window expires (140_000 > 135_000), live childPid keeps lock busy!
      const blockedByChild = await probeJjStatus(repoRoot, {
        cacheDir,
        now: 140_000,
        execCommand: okExec,
      });
      expect(calls).toBe(2);
      expect(blockedByChild?.branch).toBe('feat/locked-seed');

      // Once the abandoned child exits, lock is automatically reclaimed and probe runs cleanly
      sleeper.kill('SIGKILL');
      const dead = await waitForCondition(() => !isPidAlive(sleeperPid), 2_000);
      expect(dead).toBe(true);

      const afterChildExited = await probeJjStatus(repoRoot, {
        cacheDir,
        now: 141_000,
        execCommand: okExec,
      });
      expect(calls).toBe(3);
      expect(afterChildExited?.branch).toBe('feat/locked-seed');
      expect(fs.existsSync(lockPath)).toBe(false);
    } finally {
      try {
        sleeper.kill('SIGKILL');
      } catch {
        // ignore
      }
    }
  });

  it('SIGKILLs a SIGTERM-ignoring fake jj script and its process group on timeout via boundedSpawn without hanging', async () => {
    if (process.platform === 'win32') {
      return;
    }

    const repoRoot = createTempDir('xsl-jj-sigkill-repo-');
    fs.mkdirSync(path.join(repoRoot, '.jj', 'repo', 'op_heads', 'heads'), { recursive: true });
    const cacheDir = createTempDir('xsl-jj-sigkill-cache-');
    const fakeBinDir = createTempDir('xsl-jj-fake-bin-');
    const pidLogPath = path.join(fakeBinDir, 'pids.log');
    const fakeJjPath = path.join(fakeBinDir, 'jj');

    fs.writeFileSync(
      fakeJjPath,
      [
        '#!/bin/sh',
        'if [ "${FAKE_JJ_WARMUP:-0}" = "1" ]; then exit 0; fi',
        'trap "" TERM',
        'echo "$$" >> "$FAKE_JJ_PID_LOG"',
        'sleep 30 &',
        'echo "$!" >> "$FAKE_JJ_PID_LOG"',
        'wait',
        '',
      ].join('\n'),
      { encoding: 'utf8', mode: 0o755 },
    );
    fs.chmodSync(fakeJjPath, 0o755);
    // Pre-warm macOS EndpointSecurity/syspolicyd exec cache for freshly written scripts so
    // first-exec OS scanning (~250-400ms under parallel test load) never preempts timeoutMs.
    spawnSync(fakeJjPath, [], {
      env: { ...process.env, FAKE_JJ_WARMUP: '1' },
      stdio: 'ignore',
    });

    // Seed positive cache first so we also verify stale fallback + backoff after real SIGKILL timeout
    const seeded = await probeJjStatus(repoRoot, {
      cacheDir,
      now: 100_000,
      execCommand: async (_cmd, args) => {
        if (args.includes('log')) {
          return {
            ok: true,
            stdout: [
              'change_id:ffff6666',
              'bookmarks:feat/before-hang',
              'workspaces:default@',
              'empty:true',
              'description:pre-timeout cache',
            ].join('\n'),
          };
        }
        return { ok: true, stdout: '0 files changed, 0 insertions(+), 0 deletions(-)\n' };
      },
    });
    expect(seeded?.branch).toBe('feat/before-hang');

    const envWithFakeJj: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${fakeBinDir}${path.delimiter}${process.env.PATH ?? ''}`,
      FAKE_JJ_PID_LOG: pidLogPath,
    };

    const startMs = Date.now();
    const timedOutResult = await probeJjStatus(repoRoot, {
      cacheDir,
      now: 110_000,
      timeoutMs: 500,
      env: envWithFakeJj,
    });
    const elapsedMs = Date.now() - startMs;

    expect(elapsedMs).toBeLessThan(2_500);
    expect(timedOutResult?.branch).toBe('feat/before-hang');
    expect(timedOutResult?.jjChangeId).toBe('ffff6666');

    expect(fs.existsSync(pidLogPath)).toBe(true);
    const recordedPids = fs
      .readFileSync(pidLogPath, 'utf8')
      .split(/\r?\n/)
      .map((line) => Number.parseInt(line.trim(), 10))
      .filter((pid) => Number.isInteger(pid) && pid > 0);
    for (const pid of recordedPids) {
      trackPid(pid);
    }
    expect(recordedPids.length).toBeGreaterThanOrEqual(2);

    const allDead = await waitForCondition(
      () => recordedPids.every((pid) => !isPidAlive(pid)),
      2_000,
    );
    expect(allDead).toBe(true);

    // Subsequent poll within 15s backoff window MUST NOT re-spawn fake jj
    const pidCountBefore = recordedPids.length;
    const backedOff = await probeJjStatus(repoRoot, {
      cacheDir,
      now: 115_000,
      timeoutMs: 350,
      env: envWithFakeJj,
    });
    expect(backedOff?.branch).toBe('feat/before-hang');
    const pidCountAfter = fs
      .readFileSync(pidLogPath, 'utf8')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean).length;
    expect(pidCountAfter).toBe(pidCountBefore);
  });
});
