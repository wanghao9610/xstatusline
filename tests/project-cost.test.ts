import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDefaultConfig } from '../src/config/defaults.js';
import type { StatuslineConfig, WidgetConfig } from '../src/config/schema.js';
import { runPipeline } from '../src/core/pipeline.js';
import type {
  HarnessId,
  NormalizedStatusContext,
  ResolvedStatuslineConfig,
  WidgetContext,
} from '../src/core/types.js';
import {
  PROJECT_COST_SUBDIR,
  enrichProjectCost,
  enrichProjectCostAsync,
  getProjectCostFilePath,
  resolveProjectRoot,
  resolveProjectRootAsync,
} from '../src/enrichers/project-cost.js';
import { getIconSet, getTheme } from '../src/render/themes.js';
import { resolveDefaultWidgetThemeColor } from '../src/tui/components/ColorMenu.js';
import { buildFieldsForWidget } from '../src/tui/components/WidgetConfigModal.js';
import { acquireProcLock, releaseProcLock } from '../src/utils/proc-lock.js';
import { getWidgetDefinition } from '../src/widgets/registry.js';

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup failures
    }
  }
});

function makeStatus(
  overrides: Partial<NormalizedStatusContext> & { harnessId?: HarnessId } = {},
): NormalizedStatusContext {
  const harnessId = overrides.harnessId ?? overrides.harness?.id ?? 'claude';
  return {
    harness: overrides.harness ?? {
      id: harnessId,
      displayName: harnessId.toUpperCase(),
    },
    session: overrides.session ?? { id: 'sess-1' },
    cost: overrides.cost,
    workspace: overrides.workspace ?? { cwd: '/tmp/project-a' },
    terminal: overrides.terminal ?? { width: 120, colorLevel: 3 },
    rawPayload: {},
    ...(overrides.model ? { model: overrides.model } : {}),
  };
}

function makeWidgetCtx(
  statusOverrides: Partial<NormalizedStatusContext> & { harnessId?: HarnessId } = {},
  configOverrides: Partial<ResolvedStatuslineConfig> = {},
): WidgetContext {
  const status = makeStatus(statusOverrides);
  const base = createDefaultConfig();
  const config: ResolvedStatuslineConfig = {
    ...base,
    activeHarness: status.harness.id,
    ...configOverrides,
  };
  return {
    status,
    config,
    theme: getTheme(config.theme),
    icons: getIconSet(config.iconStyle),
    now: 1_796_200_000_000,
  };
}

describe('resolveProjectRoot', () => {
  it('resolves git repository root from nested subdirectories and unifies linked git worktrees', () => {
    const root = createTempDir('xsl-proj-git-');
    const mainRepo = path.join(root, 'my-app');
    const nestedDir = path.join(mainRepo, 'packages', 'web', 'src');
    const worktreeRepo = path.join(root, 'my-app-wt');
    const worktreeSubdir = path.join(worktreeRepo, 'packages', 'web');
    const worktreeGitDir = path.join(mainRepo, '.git', 'worktrees', 'my-app-wt');

    fs.mkdirSync(nestedDir, { recursive: true });
    fs.mkdirSync(worktreeSubdir, { recursive: true });
    fs.mkdirSync(worktreeGitDir, { recursive: true });
    fs.writeFileSync(path.join(worktreeGitDir, 'commondir'), '../..\n', 'utf8');
    fs.writeFileSync(path.join(worktreeRepo, '.git'), `gitdir: ${worktreeGitDir}\n`, 'utf8');

    const expectedMain = fs.realpathSync(mainRepo);
    expect(resolveProjectRoot({ cwd: nestedDir })).toBe(expectedMain);
    expect(resolveProjectRoot({ cwd: worktreeSubdir })).toBe(expectedMain);
    expect(resolveProjectRoot({ repoRoot: worktreeRepo, cwd: worktreeSubdir })).toBe(expectedMain);
  });

  it('keeps git submodules scoped to their own root when no commondir exists', () => {
    const root = createTempDir('xsl-proj-submod-');
    const mainRepo = path.join(root, 'parent');
    const subRepo = path.join(mainRepo, 'libs', 'sub');
    const subGitDir = path.join(mainRepo, '.git', 'modules', 'libs', 'sub');

    fs.mkdirSync(subRepo, { recursive: true });
    fs.mkdirSync(subGitDir, { recursive: true });
    fs.writeFileSync(path.join(subRepo, '.git'), `gitdir: ${subGitDir}\n`, 'utf8');

    expect(resolveProjectRoot({ cwd: subRepo })).toBe(fs.realpathSync(subRepo));
  });

  it('resolves Jujutsu (.jj) root and falls back cleanly for non-VCS or empty workspaces', () => {
    const root = createTempDir('xsl-proj-jj-');
    const jjRepo = path.join(root, 'jj-app');
    const jjSub = path.join(jjRepo, 'src');
    fs.mkdirSync(path.join(jjRepo, '.jj'), { recursive: true });
    fs.mkdirSync(jjSub, { recursive: true });

    expect(resolveProjectRoot({ cwd: jjSub })).toBe(fs.realpathSync(jjRepo));

    const plainDir = path.join(root, 'plain-dir');
    fs.mkdirSync(plainDir, { recursive: true });
    expect(resolveProjectRoot({ cwd: plainDir })).toBe(fs.realpathSync(plainDir));

    // Synthetic non-existent path falls back to repoRoot -> projectDir -> cwd
    expect(
      resolveProjectRoot({
        cwd: '/nonexistent/work/sub',
        projectDir: '/nonexistent/work/',
      }),
    ).toBe('/nonexistent/work');
    expect(resolveProjectRoot({ cwd: '   ' })).toBeNull();
  });
});

describe('enrichProjectCost', () => {
  it('accumulates costs across multiple sessions & harnesses without double-counting refreshes', () => {
    const cacheDir = createTempDir('xsl-proj-cost-cache-');
    const projectDir = createTempDir('xsl-proj-cost-repo-');
    const now = 1_796_200_000_000;

    // Session 1 (Claude): $0.40 -> $1.25 -> stale $0.90 (ignored by monotonic max)
    const s1a = enrichProjectCost(
      makeStatus({
        harnessId: 'claude',
        session: { id: 'cc-1' },
        cost: { totalUsd: 0.4 },
        workspace: { cwd: projectDir },
      }),
      { cacheDir, now },
    );
    expect(s1a.cost?.project).toEqual({
      totalUsd: 0.4,
      sessionCount: 1,
      harnessTotalUsd: 0.4,
      harnessSessionCount: 1,
    });

    const s1b = enrichProjectCost(
      makeStatus({
        harnessId: 'claude',
        session: { id: 'cc-1' },
        cost: { totalUsd: 1.25 },
        workspace: { cwd: projectDir },
      }),
      { cacheDir, now: now + 1_000 },
    );
    expect(s1b.cost?.project?.totalUsd).toBe(1.25);
    expect(s1b.cost?.project?.sessionCount).toBe(1);

    const ledgerPath = getProjectCostFilePath(projectDir, { cacheDir });
    const mtimeBeforeNoop = fs.statSync(ledgerPath).mtimeMs;

    // Out-of-order lower sample does NOT decrease total or rewrite disk
    const s1c = enrichProjectCost(
      makeStatus({
        harnessId: 'claude',
        session: { id: 'cc-1' },
        cost: { totalUsd: 0.9 },
        workspace: { cwd: projectDir },
      }),
      { cacheDir, now: now + 2_000 },
    );
    expect(s1c.cost?.project?.totalUsd).toBe(1.25);
    expect(fs.statSync(ledgerPath).mtimeMs).toBe(mtimeBeforeNoop);

    // Session 2 (Claude): $0.75
    const s2 = enrichProjectCost(
      makeStatus({
        harnessId: 'claude',
        session: { id: 'cc-2' },
        cost: { totalUsd: 0.75 },
        workspace: { cwd: projectDir },
      }),
      { cacheDir, now: now + 3_000 },
    );
    expect(s2.cost?.project).toEqual({
      totalUsd: 2.0,
      sessionCount: 2,
      harnessTotalUsd: 2.0,
      harnessSessionCount: 2,
    });

    // Session 3 (Codex, estimated): $0.50 -> all harnesses = $2.50 (3), codex only = $0.50 (1)
    const s3 = enrichProjectCost(
      makeStatus({
        harnessId: 'codex',
        session: { id: 'thr-1' },
        cost: { totalUsd: 0.5, estimated: true },
        workspace: { cwd: projectDir },
      }),
      { cacheDir, now: now + 4_000 },
    );
    expect(s3.cost?.project).toEqual({
      totalUsd: 2.5,
      sessionCount: 3,
      harnessTotalUsd: 0.5,
      harnessSessionCount: 1,
      estimated: true,
      harnessEstimated: true,
    });

    // Turn-0 new session (Claude, $0) reads historical total without inflating sessionCount
    const s4 = enrichProjectCost(
      makeStatus({
        harnessId: 'claude',
        session: { id: 'cc-3' },
        cost: { totalUsd: 0 },
        workspace: { cwd: projectDir },
      }),
      { cacheDir, now: now + 5_000 },
    );
    expect(s4.cost?.project).toEqual({
      totalUsd: 2.5,
      sessionCount: 3,
      harnessTotalUsd: 2.0,
      harnessSessionCount: 2,
      estimated: true,
    });
  });

  it('isolates separate projects, preserves archived totals past maxSessions, and handles ephemeral sessions', () => {
    const cacheDir = createTempDir('xsl-proj-cost-iso-');
    const projA = createTempDir('xsl-proj-a-');
    const projB = createTempDir('xsl-proj-b-');
    const now = 1_796_200_000_000;

    // Record 4 sessions into projA with maxSessions = 2 -> 2 archived + 2 active = exact sum preserved
    for (let i = 1; i <= 4; i += 1) {
      enrichProjectCost(
        makeStatus({
          harnessId: i % 2 === 0 ? 'agy' : 'claude',
          session: { id: `s-${i}` },
          cost: { totalUsd: i * 1.1 },
          workspace: { cwd: projA },
        }),
        { cacheDir, now: now + i * 1000, maxSessions: 2 },
      );
    }

    const resA = enrichProjectCost(
      makeStatus({
        harnessId: 'claude',
        session: { id: 's-new' },
        workspace: { cwd: projA },
      }),
      { cacheDir, now: now + 10_000, maxSessions: 2 },
    );
    // 1.1 + 2.2 + 3.3 + 4.4 = 11.0 total; claude = 1.1 + 3.3 = 4.4 (2 sessions)
    expect(resA.cost?.project).toEqual({
      totalUsd: 11,
      sessionCount: 4,
      harnessTotalUsd: 4.4,
      harnessSessionCount: 2,
    });

    // projB is completely isolated
    const resB = enrichProjectCost(
      makeStatus({
        harnessId: 'claude',
        session: { id: 'b-1' },
        cost: { totalUsd: 0.25 },
        workspace: { cwd: projB },
      }),
      { cacheDir, now: now + 11_000 },
    );
    expect(resB.cost?.project?.totalUsd).toBe(0.25);
    expect(resB.cost?.project?.sessionCount).toBe(1);

    // Ephemeral session without session.id includes live cost without polluting persisted ledger
    const ephemeral = enrichProjectCost(
      makeStatus({
        harnessId: 'generic',
        session: {},
        cost: { totalUsd: 0.75 },
        workspace: { cwd: projB },
      }),
      { cacheDir, now: now + 12_000 },
    );
    expect(ephemeral.cost?.project?.totalUsd).toBe(1.0);
    expect(ephemeral.cost?.project?.sessionCount).toBe(2);

    const afterEphemeral = enrichProjectCost(
      makeStatus({
        harnessId: 'claude',
        session: { id: 'b-check' },
        workspace: { cwd: projB },
      }),
      { cacheDir, now: now + 13_000 },
    );
    expect(afterEphemeral.cost?.project?.totalUsd).toBe(0.25);
    expect(afterEphemeral.cost?.project?.sessionCount).toBe(1);
  });

  it('supports hydrate: false quiet recording and survives corrupt or symlinked ledger files', () => {
    const cacheDir = createTempDir('xsl-proj-cost-quiet-');
    const projectDir = createTempDir('xsl-proj-quiet-repo-');

    const quiet = enrichProjectCost(
      makeStatus({
        harnessId: 'pi',
        session: { id: 'pi-1' },
        cost: { totalUsd: 1.5 },
        workspace: { cwd: projectDir },
      }),
      { cacheDir, hydrate: false },
    );
    expect(quiet.cost?.project).toBeUndefined();

    // Hydrating on a subsequent call sees the quietly recorded session
    const hydrated = enrichProjectCost(
      makeStatus({
        harnessId: 'claude',
        session: { id: 'cc-1' },
        cost: { totalUsd: 0.5 },
        workspace: { cwd: projectDir },
      }),
      { cacheDir, hydrate: true },
    );
    expect(hydrated.cost?.project?.totalUsd).toBe(2.0);
    expect(hydrated.cost?.project?.sessionCount).toBe(2);

    // Corrupt ledger file falls back cleanly without throwing
    const ledgerPath = getProjectCostFilePath(projectDir, { cacheDir });
    fs.writeFileSync(ledgerPath, '{corrupt json', 'utf8');
    const recovered = enrichProjectCost(
      makeStatus({
        harnessId: 'claude',
        session: { id: 'cc-2' },
        cost: { totalUsd: 0.8 },
        workspace: { cwd: projectDir },
      }),
      { cacheDir },
    );
    expect(recovered.cost?.project?.totalUsd).toBe(0.8);
  });

  it('imports historical Pi Coding Agent session JSONL files with mtime/size caching and deduplicates live sessions', () => {
    const cacheDir = createTempDir('xsl-proj-pi-cache-');
    const piAgentDir = createTempDir('xsl-proj-pi-agent-');
    const projectDir = createTempDir('xsl-proj-pi-repo-');
    const realProjectDir = fs.realpathSync(projectDir);
    const safeDirName = `--${realProjectDir.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`;
    const piSessionDir = path.join(piAgentDir, 'sessions', safeDirName);
    fs.mkdirSync(piSessionDir, { recursive: true });

    const s1Lines = [
      JSON.stringify({ type: 'session', version: 3, id: 'pi-hist-1', cwd: realProjectDir }),
      JSON.stringify({
        type: 'message',
        message: { role: 'assistant', usage: { cost: { total: 0.04, totalFromProvider: true } } },
      }),
      JSON.stringify({
        type: 'usage',
        usage: { cost: { total: 0.015, totalFromProvider: false } },
      }),
    ].join('\n');
    fs.writeFileSync(path.join(piSessionDir, '2026-12-01_pi-hist-1.jsonl'), s1Lines, 'utf8');

    const s2Lines = [
      JSON.stringify({ type: 'session', version: 3, id: 'pi-live-2', cwd: realProjectDir }),
      JSON.stringify({
        type: 'compaction',
        usage: { cost: { total: 0.025, totalFromProvider: true } },
      }),
    ].join('\n');
    fs.writeFileSync(path.join(piSessionDir, '2026-12-02_pi-live-2.jsonl'), s2Lines, 'utf8');

    const env = { ...process.env, PI_CODING_AGENT_DIR: piAgentDir };
    const now = 1_796_200_000_000;

    // Live Pi session pi-live-2 reports 0.03 (higher than on-disk 0.025) -> 0.055 + 0.03 = 0.085 (2 sessions, no double count!)
    const res1 = enrichProjectCost(
      makeStatus({
        harnessId: 'pi',
        session: { id: 'pi-live-2' },
        cost: { totalUsd: 0.03, estimated: false },
        workspace: { cwd: realProjectDir },
      }),
      { cacheDir, env, now },
    );
    expect(res1.cost?.project).toEqual({
      totalUsd: 0.085,
      sessionCount: 2,
      harnessTotalUsd: 0.085,
      harnessSessionCount: 2,
      estimated: true,
      harnessEstimated: true,
    });

    // Second unchanged render hits piFiles (size, mtimeMs) cache with zero disk rewrites
    const ledgerPath = getProjectCostFilePath(realProjectDir, { cacheDir });
    const mtimeAfterFirst = fs.statSync(ledgerPath).mtimeMs;
    const res2 = enrichProjectCost(
      makeStatus({
        harnessId: 'pi',
        session: { id: 'pi-live-2' },
        cost: { totalUsd: 0.03, estimated: false },
        workspace: { cwd: realProjectDir },
      }),
      { cacheDir, env, now: now + 1000 },
    );
    expect(res2.cost?.project?.totalUsd).toBe(0.085);
    expect(fs.statSync(ledgerPath).mtimeMs).toBe(mtimeAfterFirst);
  });
});

describe('project-cost ledger safety', () => {
  const spend = (
    cacheDir: string,
    workspace: NormalizedStatusContext['workspace'],
    id: string,
    totalUsd: number,
    extra: { harnessId?: HarnessId; inheritedUsd?: number; env?: NodeJS.ProcessEnv } = {},
  ) =>
    enrichProjectCost(
      makeStatus({
        harnessId: extra.harnessId ?? 'claude',
        session: { id },
        cost: { totalUsd, ...(extra.inheritedUsd ? { inheritedUsd: extra.inheritedUsd } : {}) },
        workspace,
      }),
      { cacheDir, env: extra.env ?? { HOME: cacheDir } },
    ).cost?.project;

  it('does not rewrite the ledger when a cost with more than 6 decimals is unchanged', () => {
    const cacheDir = createTempDir('xsl-proj-round-');
    const cwd = createTempDir('xsl-proj-round-repo-');
    spend(cacheDir, { cwd }, 's', 1.2345674);
    const ledgerPath = getProjectCostFilePath(cwd, { cacheDir });
    const before = fs.statSync(ledgerPath).ino;
    expect(spend(cacheDir, { cwd }, 's', 1.2345674)?.totalUsd).toBe(1.234567);
    expect(fs.statSync(ledgerPath).ino).toBe(before);
  });

  it('never overwrites a ledger it cannot read, and keeps a corrupt one', () => {
    const cacheDir = createTempDir('xsl-proj-safe-');
    const cwd = createTempDir('xsl-proj-safe-repo-');
    spend(cacheDir, { cwd }, 'old', 50);
    const ledgerPath = getProjectCostFilePath(cwd, { cacheDir });
    const saved = fs.readFileSync(ledgerPath, 'utf8');

    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      fs.chmodSync(ledgerPath, 0o000);
      spend(cacheDir, { cwd }, 'new', 7);
      fs.chmodSync(ledgerPath, 0o600);
      expect(fs.readFileSync(ledgerPath, 'utf8')).toBe(saved);
      expect(spend(cacheDir, { cwd }, 'new', 7)?.totalUsd).toBe(57);
    }

    const newer = JSON.stringify({ version: 2, sessions: {} });
    fs.writeFileSync(ledgerPath, newer);
    spend(cacheDir, { cwd }, 'new', 8);
    expect(fs.readFileSync(ledgerPath, 'utf8')).toBe(newer);

    const truncated = saved.slice(0, -5);
    fs.writeFileSync(ledgerPath, truncated);
    expect(spend(cacheDir, { cwd }, 'new', 9)?.totalUsd).toBe(9);
    const backups = fs
      .readdirSync(path.dirname(ledgerPath))
      .filter((name) => name.startsWith(`${path.basename(ledgerPath)}.corrupt-`));
    expect(backups).toHaveLength(1);
    expect(fs.readFileSync(path.join(path.dirname(ledgerPath), backups[0]!), 'utf8')).toBe(
      truncated,
    );
  });

  it('counts a session once when it moves between projects', () => {
    const cacheDir = createTempDir('xsl-proj-move-');
    const root = createTempDir('xsl-proj-move-repos-');
    const [a, b] = ['a', 'b'].map((name) => {
      const dir = path.join(root, name);
      fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
      return dir;
    }) as [string, string];

    // Only the shell's folder moves: `repoRoot` (set when a git widget is active) follows it.
    expect(spend(cacheDir, { projectDir: a, cwd: a }, 's', 5)?.totalUsd).toBe(5);
    expect(spend(cacheDir, { projectDir: a, cwd: b, repoRoot: b }, 's', 6)?.totalUsd).toBe(6);
    expect(spend(cacheDir, { projectDir: b, cwd: b }, 'other', 1)).toMatchObject({
      totalUsd: 1,
      sessionCount: 1,
    });

    // The project itself moves (`/cd`), and then moves back.
    expect(spend(cacheDir, { projectDir: b, cwd: b }, 's', 8)).toMatchObject({
      totalUsd: 1,
      sessionCount: 1,
    });
    expect(spend(cacheDir, { projectDir: b, cwd: b }, 's', 9)?.totalUsd).toBe(1);
    expect(spend(cacheDir, { projectDir: a, cwd: a }, 'last', 0)?.totalUsd).toBe(9);
    expect(spend(cacheDir, { projectDir: a, cwd: a }, 's', 10)?.totalUsd).toBe(10);
  });

  it('does not count what a forked session inherited, live or from Pi transcripts', () => {
    const cacheDir = createTempDir('xsl-proj-fork-');
    const root = fs.realpathSync(createTempDir('xsl-proj-fork-repos-'));
    const cwd = path.join(root, 'x-y');
    const lookalike = path.join(root, 'x', 'y');
    const agentDir = path.join(root, 'agent');
    // `x-y` and `x/y` share one Pi session directory.
    const sessionDir = path.join(
      agentDir,
      'sessions',
      `--${cwd.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`,
    );
    for (const dir of [cwd, lookalike, sessionDir]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const write = (id: string, createdAt: string, dir: string, costs: Array<[string, number]>) =>
      fs.writeFileSync(
        path.join(sessionDir, `${id}.jsonl`),
        [
          { type: 'session', id, timestamp: createdAt, cwd: dir },
          ...costs.map(([timestamp, total]) => ({
            type: 'message',
            timestamp,
            message: { role: 'assistant', usage: { cost: { total } } },
          })),
        ]
          .map((entry) => JSON.stringify(entry))
          .join('\n'),
      );
    write('parent', '2026-12-22T10:00:00.000Z', cwd, [['2026-12-22T10:01:00.000Z', 4]]);
    write('fork', '2026-12-22T11:00:00.000Z', cwd, [
      ['2026-12-22T10:01:00.000Z', 4],
      ['2026-12-22T11:01:00.000Z', 1],
    ]);
    write('elsewhere', '2026-12-22T10:00:00.000Z', lookalike, [['2026-12-22T10:01:00.000Z', 100]]);

    const env = { HOME: cacheDir, PI_CODING_AGENT_DIR: agentDir };
    expect(spend(cacheDir, { cwd }, 'c', 0, { env })).toMatchObject({
      totalUsd: 5,
      sessionCount: 2,
    });
    // The fork keeps spending: $4 inherited + $2 of its own.
    expect(
      spend(cacheDir, { cwd }, 'fork', 6, { harnessId: 'pi', inheritedUsd: 4, env }),
    ).toMatchObject({ totalUsd: 6, sessionCount: 2 });
  });

  it('waits for the ledger lock and leaves the ledger alone while another process holds it', () => {
    const cacheDir = createTempDir('xsl-proj-lock-');
    const cwd = createTempDir('xsl-proj-lock-repo-');
    spend(cacheDir, { cwd }, 'a', 1);
    const ledgerPath = getProjectCostFilePath(cwd, { cacheDir });
    const saved = fs.readFileSync(ledgerPath, 'utf8');

    const lock = acquireProcLock(PROJECT_COST_SUBDIR, 'ledger', { cacheDir });
    expect(lock.status).toBe('acquired');
    // The new cost is still shown, but not saved until the lock is free.
    expect(spend(cacheDir, { cwd }, 'b', 2)?.totalUsd).toBe(3);
    expect(fs.readFileSync(ledgerPath, 'utf8')).toBe(saved);
    releaseProcLock(lock.status === 'acquired' ? lock.handle : null);

    spend(cacheDir, { cwd }, 'b', 2);
    expect(spend(cacheDir, { cwd }, 'c', 0)).toMatchObject({ totalUsd: 3, sessionCount: 2 });
  });

  it('unifies bare-repository worktrees and jj workspaces, and separates nested repositories', () => {
    const root = fs.realpathSync(createTempDir('xsl-proj-roots-'));
    const mk = (...parts: string[]) => {
      const dir = path.join(root, ...parts);
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    };
    const addWorktree = (gitDir: string, dir: string) => {
      const meta = path.join(gitDir, 'worktrees', path.basename(dir));
      fs.mkdirSync(meta, { recursive: true });
      fs.writeFileSync(path.join(meta, 'commondir'), '../..\n');
      fs.writeFileSync(path.join(dir, '.git'), `gitdir: ${meta}\n`);
    };

    const bare = mk('repo.git');
    const [w1, w2] = [mk('w1'), mk('w2')];
    addWorktree(bare, w1);
    addWorktree(bare, w2);
    expect(resolveProjectRoot({ cwd: w1 })).toBe(bare);
    expect(resolveProjectRoot({ cwd: w2 })).toBe(bare);

    // Common layout: `proj/.bare` with a `proj/.git` file pointing to it.
    const hidden = mk('proj', '.bare');
    fs.writeFileSync(path.join(root, 'proj', '.git'), 'gitdir: ./.bare\n');
    const branch = mk('proj', 'main');
    addWorktree(hidden, branch);
    expect(resolveProjectRoot({ cwd: branch })).toBe(path.join(root, 'proj'));
    expect(resolveProjectRoot({ cwd: path.join(root, 'proj') })).toBe(path.join(root, 'proj'));

    const jjMain = mk('jj');
    mk('jj', '.jj', 'repo');
    for (const [name, target] of [
      ['jj-abs', path.join(jjMain, '.jj', 'repo')],
      ['jj-rel', '../../jj/.jj/repo'],
    ] as const) {
      fs.writeFileSync(path.join(mk(name, '.jj'), 'repo'), target);
      expect(resolveProjectRoot({ cwd: mk(name, 'src') })).toBe(jjMain);
    }

    const nested = mk('jj', 'vendor', 'lib');
    mk('jj', 'vendor', 'lib', '.git');
    expect(resolveProjectRoot({ cwd: nested })).toBe(nested);
  });
});

describe('project-cost widget rendering & TUI metadata', () => {
  const def = getWidgetDefinition('project-cost');

  it('renders USD, CNY, custom exchangeRate, scope, showCounts, precision, icon/glyph, rawValue, and numberFormat', async () => {
    const ctx = makeWidgetCtx({
      harnessId: 'claude',
      cost: {
        totalUsd: 0.5,
        project: {
          totalUsd: 12.84,
          sessionCount: 15,
          harnessTotalUsd: 8.42,
          harnessSessionCount: 8,
          estimated: true,
          harnessEstimated: false,
        },
      },
    });

    const segAll = await def.render({ id: 'p1', type: 'project-cost' }, ctx);
    expect(segAll?.text).toBe('💼 ~$12.84');
    expect(segAll?.fg).toBe('widgets.cost');

    const segCounts = await def.render({ id: 'p2', type: 'project-cost', showCounts: true }, ctx);
    expect(segCounts?.text).toBe('💼 ~$12.84 (15)');

    const segHarness = await def.render(
      { id: 'p3', type: 'project-cost', scope: 'harness', showCounts: true },
      ctx,
    );
    expect(segHarness?.text).toBe('💼 $8.42 (8)');

    const segCny = await def.render(
      { id: 'p4', type: 'project-cost', currency: 'CNY', exchangeRate: 7.2 },
      ctx,
    );
    expect(segCny?.text).toBe('💼 ~¥92.45');

    const segCnyNoConv = await def.render(
      { id: 'p5', type: 'project-cost', currency: 'CNY', exchangeRate: 1, precision: 3 },
      ctx,
    );
    expect(segCnyNoConv?.text).toBe('💼 ~¥12.840');

    const segNoIcon = await def.render({ id: 'p6', type: 'project-cost', showIcon: false }, ctx);
    expect(segNoIcon?.text).toBe('~$12.84');

    const segGlyph = await def.render({ id: 'p7', type: 'project-cost', glyph: 'Σ' }, ctx);
    expect(segGlyph?.text).toBe('Σ ~$12.84');

    const segRaw = await def.render(
      { id: 'p8', type: 'project-cost', showCounts: true, rawValue: true },
      ctx,
    );
    expect(segRaw?.text).toBe('~$12.84');

    const segCompact = await def.render(
      { id: 'p9', type: 'project-cost', numberFormat: { style: 'compact', decimals: 1 } },
      ctx,
    );
    expect(segCompact?.text).toBe('💼 ~$12.8');

    const textIconCtx = makeWidgetCtx(
      {
        harnessId: 'claude',
        cost: { project: { totalUsd: 5.5, sessionCount: 2 } },
      },
      { iconStyle: 'text' },
    );
    expect((await def.render({ id: 'p10', type: 'project-cost' }, textIconCtx))?.text).toBe(
      'proj $5.50',
    );
  });

  it('applies warn/danger thresholds, zero baseline, hideWhenZero, AGY enterprise hide, and session fallback', async () => {
    const lowCtx = makeWidgetCtx({ cost: { project: { totalUsd: 10, sessionCount: 3 } } });
    const warnCtx = makeWidgetCtx({ cost: { project: { totalUsd: 30, sessionCount: 5 } } });
    const dangerCtx = makeWidgetCtx({ cost: { project: { totalUsd: 120, sessionCount: 9 } } });

    expect((await def.render({ id: 'w1', type: 'project-cost' }, lowCtx))?.fg).toBe('widgets.cost');
    expect((await def.render({ id: 'w2', type: 'project-cost' }, warnCtx))?.fg).toBe('warn');
    expect((await def.render({ id: 'w3', type: 'project-cost' }, dangerCtx))?.fg).toBe('danger');

    // Custom CNY thresholds
    expect(
      (
        await def.render(
          { id: 'w4', type: 'project-cost', currency: 'CNY', warnAt: 50, dangerAt: 100 },
          lowCtx,
        )
      )?.fg,
    ).toBe('warn'); // 10 * 7.2 = 72

    // Zero baseline & hideWhenZero
    const zeroCtx = makeWidgetCtx({ cost: undefined });
    const zeroSeg = await def.render({ id: 'z1', type: 'project-cost' }, zeroCtx);
    expect(zeroSeg?.text).toBe('💼 $0.00');
    expect(zeroSeg?.fg).toBe('muted');
    expect(zeroSeg?.dim).toBe(true);
    expect(
      await def.render({ id: 'z2', type: 'project-cost', hideWhenZero: true }, zeroCtx),
    ).toBeNull();

    // AGY Enterprise without cost hides cleanly
    const agyEntCtx = makeWidgetCtx({
      harness: { id: 'agy', displayName: 'AGY', planTier: 'Enterprise' },
      cost: undefined,
    });
    expect(await def.render({ id: 'ae1', type: 'project-cost' }, agyEntCtx)).toBeNull();

    // Cost recorded by other sessions does not bring back widgets that are hidden on that plan
    const agyEntProjectCtx = makeWidgetCtx({
      harness: { id: 'agy', displayName: 'AGY', planTier: 'Enterprise' },
      cost: { project: { totalUsd: 3, sessionCount: 1 } },
    });
    for (const type of ['session-cost', 'cost-rate'] as const) {
      expect(
        await getWidgetDefinition(type).render({ id: type, type }, agyEntProjectCtx),
      ).toBeNull();
    }
    expect((await def.render({ id: 'ae2', type: 'project-cost' }, agyEntProjectCtx))?.text).toBe(
      '💼 $3.00',
    );

    // Fallback to live cost.totalUsd when cost.project is absent (e.g. skipEnrichers)
    const fallbackCtx = makeWidgetCtx({ cost: { totalUsd: 1.75 } });
    expect(
      (await def.render({ id: 'fb1', type: 'project-cost', showCounts: true }, fallbackCtx))?.text,
    ).toBe('💼 $1.75 (1)');
  });

  it('exposes complete TUI WidgetConfigModal fields and ColorMenu theme mapping', () => {
    const widget: WidgetConfig = { id: 'pc1', type: 'project-cost' };
    const fields = buildFieldsForWidget(widget);
    const keys = fields.map((f) => ('key' in f ? f.key : f.kind));
    expect(keys).toEqual(
      expect.arrayContaining([
        'scope',
        'currency',
        'exchangeRate',
        'precision',
        'showCounts',
        'showIcon',
        'warnAt',
        'dangerAt',
        'hideWhenZero',
        'glyph',
        'numberFormat.style',
      ]),
    );

    const mocha = getTheme('catppuccin-mocha');
    expect(resolveDefaultWidgetThemeColor(widget, mocha, 'claude')).toEqual({
      fg: mocha.widgets.cost,
    });
  });
});

describe('runPipeline project-cost end-to-end', () => {
  it('aggregates multiple sessions across Claude, Codex, and Pi under the same project and records quietly when omitted on an override', async () => {
    const cacheDir = createTempDir('xsl-pipe-proj-cache-');
    const repoDir = createTempDir('xsl-pipe-proj-repo-');
    const subDir = path.join(repoDir, 'packages', 'api');
    fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
    fs.mkdirSync(subDir, { recursive: true });

    const base = createDefaultConfig();
    const config: StatuslineConfig = {
      ...base,
      lines: [
        [
          { id: '1', type: 'session-cost' },
          { id: '2', type: 'project-cost', showCounts: true },
          { id: '3', type: 'project-cost', scope: 'harness', showCounts: true, label: 'H:' },
        ],
      ],
      overrides: {
        // Codex omits project-cost from its 1-line layout, yet its spend must still be recorded!
        codex: {
          powerline: { enabled: false },
          lines: [[{ id: 'c1', type: 'session-cost' }]],
        },
      },
    };

    const now = 1_796_200_000_000;

    // 1. Claude session 1 in repo root ($1.20)
    const r1 = await runPipeline(
      {
        session_id: 'cc-s1',
        cwd: repoDir,
        workspace: { current_dir: repoDir, project_dir: repoDir },
        model: { id: 'claude-opus-5-5', display_name: 'Claude Opus 5.5' },
        cost: { total_cost_usd: 1.2 },
      },
      { harness: 'claude', config, cacheDir, terminalWidth: 120, now },
    );
    expect(r1.plain).toContain('💼 $1.20 (1)');

    // 2. Codex thread in subdirectory ($0.80) - omitted project-cost widget, still recorded!
    const r2 = await runPipeline(
      {
        app: { cli_version: '0.173.0' },
        thread: {
          id: 'thr-s2',
          model: { id: 'gpt-6.2-sol', display_name: 'GPT-6.2-Sol' },
          workspace: { cwd: subDir },
          usage: { cost: { total_cost_usd: 0.8 } },
        },
      },
      { harness: 'codex', config, cacheDir, terminalWidth: 120, now: now + 1000 },
    );
    expect(r2.plain).toContain('$0.80');

    // 3. Claude session 2 in subdirectory ($0.50) -> all = $2.50 (3), claude-only = $1.70 (2)
    const r3 = await runPipeline(
      {
        session_id: 'cc-s2',
        cwd: subDir,
        workspace: { current_dir: subDir },
        model: { id: 'claude-opus-5-5', display_name: 'Claude Opus 5.5' },
        cost: { total_cost_usd: 0.5 },
      },
      { harness: 'claude', config, cacheDir, terminalWidth: 120, now: now + 2000 },
    );
    expect(r3.plain).toContain('💼 $2.50 (3)');
    expect(r3.plain).toContain('H: 💼 $1.70 (2)');

    // 4. Pi session in repo root ($0.30) -> all = $2.80 (4), pi-only = $0.30 (1)
    const r4 = await runPipeline(
      {
        harness: 'pi',
        session_id: 'pi-s4',
        cwd: repoDir,
        model: { id: 'deepseek-v4.1-flash', display_name: 'DeepSeek V4.1 Flash' },
        cost: { total_usd: 0.3 },
      },
      { harness: 'pi', config, cacheDir, terminalWidth: 120, now: now + 3000 },
    );
    expect(r4.plain).toContain('💼 $2.80 (4)');
    expect(r4.plain).toContain('H: 💼 $0.30 (1)');
  });

  it('reuses status.workspace.repoRoot from enrichVcs without walking parent directories and still unifies linked git worktrees', async () => {
    const root = createTempDir('xsl-pipe-proj-reuse-');
    const mainRepo = path.join(root, 'main-app');
    const subDir = path.join(mainRepo, 'src', 'deep');
    const wtDir = path.join(root, 'main-app-wt');
    const wtSubDir = path.join(wtDir, 'pkg');
    const wtGitDir = path.join(mainRepo, '.git', 'worktrees', 'main-app-wt');
    const cacheDir = createTempDir('xsl-pipe-proj-reuse-cache-');

    fs.mkdirSync(subDir, { recursive: true });
    fs.mkdirSync(wtSubDir, { recursive: true });
    fs.mkdirSync(wtGitDir, { recursive: true });
    fs.writeFileSync(path.join(wtGitDir, 'commondir'), '../..\n', 'utf8');
    fs.writeFileSync(path.join(wtDir, '.git'), `gitdir: ${wtGitDir}\n`, 'utf8');

    const expectedMain = fs.realpathSync(mainRepo);
    const realAsyncStat = fs.promises.stat.bind(fs.promises);
    const statCalls: string[] = [];
    const statSpy = vi.spyOn(fs.promises, 'stat').mockImplementation(async (target, opts) => {
      statCalls.push(String(target));
      return realAsyncStat(target, opts as Parameters<typeof realAsyncStat>[1]);
    });
    try {
      const reused = await resolveProjectRootAsync(
        { cwd: subDir, projectDir: subDir },
        { knownVcsRoot: { repoRoot: expectedMain, vcsType: 'git', isWorktree: false } },
      );
      expect(reused).toBe(expectedMain);
      // Zero workspace FS stats when non-worktree git repoRoot is reused
      expect(statCalls).toHaveLength(0);

      // Linked git worktree resolves to main repo root via commondir without upward walk
      const wtRoot = await resolveProjectRootAsync(
        { cwd: wtSubDir },
        { knownVcsRoot: { repoRoot: fs.realpathSync(wtDir), vcsType: 'git', isWorktree: true } },
      );
      expect(wtRoot).toBe(expectedMain);
    } finally {
      statSpy.mockRestore();
    }

    // End-to-end: enrichProjectCostAsync unifies main repo + worktree sessions
    const now = 1_796_200_000_000;
    await enrichProjectCostAsync(
      makeStatus({
        harnessId: 'claude',
        session: { id: 'reuse-main' },
        cost: { totalUsd: 1.5 },
        workspace: { cwd: subDir },
      }),
      {
        cacheDir,
        now,
        knownVcsRoot: { repoRoot: expectedMain, vcsType: 'git', isWorktree: false },
      },
    );
    const wtCost = await enrichProjectCostAsync(
      makeStatus({
        harnessId: 'agy',
        session: { id: 'reuse-wt' },
        cost: { totalUsd: 0.75 },
        workspace: { cwd: wtSubDir },
      }),
      {
        cacheDir,
        now: now + 1000,
        knownVcsRoot: { repoRoot: fs.realpathSync(wtDir), vcsType: 'git', isWorktree: true },
      },
    );
    expect(wtCost.cost?.project?.totalUsd).toBe(2.25);
    expect(wtCost.cost?.project?.sessionCount).toBe(2);
  });
});
