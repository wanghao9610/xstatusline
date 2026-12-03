import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parsePayload } from '../src/adapters/registry.js';
import { createDefaultConfig } from '../src/config/defaults.js';
import { resolveConfigForHarness } from '../src/config/store.js';
import type { WidgetContext } from '../src/core/types.js';
import {
  JJ_READONLY_ARGS,
  detectJjRoot,
  enrichJj,
  parseJjDiffStat,
  parseJjLogOutput,
  probeJjStatus,
  type JjCommandExecutor,
} from '../src/enrichers/jj.js';
import { getIconSet, getTheme } from '../src/render/themes.js';
import { gitBranchWidget, gitChangesWidget, gitWorktreeWidget } from '../src/widgets/git.js';
import { gitRootDirWidget } from '../src/widgets/workspace.js';

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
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
});
