import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseGitRefreshArgs, runGitRefreshCommand } from '../src/commands/git-refresh-cmd.js';
import { createCodexMcpRenderFn } from '../src/commands/mcp-cmd.js';
import { runRenderCommand } from '../src/commands/render-cmd.js';
import { createDefaultConfig } from '../src/config/defaults.js';
import type { StatuslineConfig } from '../src/config/schema.js';
import { saveConfig } from '../src/config/store.js';
import { resolveGitProbeRequirements, runPipeline } from '../src/core/pipeline.js';
import { resolveConfigForHarness } from '../src/config/store.js';
import { readCacheEntry } from '../src/enrichers/cache.js';
import {
  DEFAULT_GIT_TIMEOUT_MS,
  GIT_BACKOFF_SCHEDULE_MS,
  SELF_HEAL_UNTRACKED_INTERVAL_MS,
  computeGitBackoffMs,
  probeGitStatus,
  type CachedGitProbe,
  type GitCommandRunner,
} from '../src/enrichers/git.js';
import { probeJjStatus } from '../src/enrichers/jj.js';
import {
  acquireProcLock,
  getProcLockPath,
  isPidAlive,
  releaseProcLock,
} from '../src/utils/proc-lock.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST_CLI = path.join(ROOT_DIR, 'dist', 'cli.js');
const IS_POSIX = process.platform !== 'win32';

/**
 * Coarse wall-clock hang guard for renders. GitHub macOS runners can spend 300-1000ms on Node
 * startup alone, so bounds near the 300ms git soft budget are flaky there. Regressions (spawning
 * or waiting on git) are caught deterministically by the PID-log / call-log / PPID assertions;
 * this bound only catches outright hangs (the fake git scripts block for 5-30s).
 */
const RENDER_HANG_GUARD_MS = 2_000;

const tempDirs: string[] = [];
const pidsToCleanup: number[] = [];
const childrenToCleanup: ChildProcess[] = [];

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

function killPidBestEffort(pid: number): void {
  if (IS_POSIX) {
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

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 3_000,
  intervalMs = 25,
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

function initGitRepo(branch = 'main'): string {
  const repoDir = createTempDir('xsl-resilience-repo-');
  execFileSync('git', ['init', '-b', branch], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], {
    cwd: repoDir,
    stdio: 'ignore',
  });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir, stdio: 'ignore' });
  fs.writeFileSync(path.join(repoDir, 'README.md'), 'hello\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
  return repoDir;
}

function writeExecutableScript(dir: string, name: string, script: string): string {
  const filePath = path.join(dir, name);
  const warmedScript = script.startsWith('#!/bin/sh\n')
    ? `#!/bin/sh\nif [ "\${FAKE_GIT_WARMUP:-0}" = "1" ]; then exit 0; fi\n${script.slice('#!/bin/sh\n'.length)}`
    : script;
  fs.writeFileSync(filePath, warmedScript, { encoding: 'utf8', mode: 0o755 });
  fs.chmodSync(filePath, 0o755);
  // Pre-warm macOS EndpointSecurity/syspolicyd exec cache for freshly written scripts so
  // first-exec OS scanning (~250-300ms) never preempts the 300ms oneshot soft budget.
  if (IS_POSIX && script.startsWith('#!/bin/sh\n')) {
    spawnSync(filePath, [], {
      env: { ...process.env, FAKE_GIT_WARMUP: '1' },
      stdio: 'ignore',
    });
  }
  return filePath;
}

function makeGitTestConfig(options?: {
  lines?: StatuslineConfig['lines'];
  gitTtlSeconds?: number;
}): StatuslineConfig {
  const base = createDefaultConfig();
  return {
    ...base,
    iconStyle: 'text',
    lines: options?.lines ?? [
      [
        { id: 'w-branch', type: 'git-branch', clickable: false },
        {
          id: 'w-changes',
          type: 'git-changes',
          showClean: true,
          showDiffStat: true,
          untrackedFiles: 'auto',
        },
      ],
    ],
    cache: {
      ...base.cache,
      ...(options?.gitTtlSeconds !== undefined ? { gitTtlSeconds: options.gitTtlSeconds } : {}),
    },
    overrides: {},
  };
}

function runDistCli(
  args: string[],
  stdinText: string,
  env: NodeJS.ProcessEnv,
): Promise<{
  code: number | null;
  stdout: string;
  stderr: string;
  elapsedMs: number;
  pid: number | undefined;
}> {
  const start = performance.now();
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [DIST_CLI, ...args], {
      cwd: ROOT_DIR,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    childrenToCleanup.push(child);

    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({
        code,
        stdout,
        stderr,
        elapsedMs: performance.now() - start,
        pid: child.pid,
      });
    });
    child.stdin.end(stdinText);
  });
}

function readNonEmptyLines(filePath: string): string[] {
  if (!fs.existsSync(filePath)) {
    return [];
  }
  return fs
    .readFileSync(filePath, 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function parseLoggedPids(filePath: string): { mainPids: number[]; childPids: number[] } {
  const mainPids: number[] = [];
  const childPids: number[] = [];
  for (const line of readNonEmptyLines(filePath)) {
    const [kind, rawPid] = line.split(':');
    const pid = Number.parseInt(rawPid ?? '', 10);
    if (!Number.isInteger(pid) || pid <= 0) {
      continue;
    }
    if (kind === 'MAIN') {
      mainPids.push(pid);
    } else if (kind === 'CHILD') {
      childPids.push(pid);
    }
  }
  return { mainPids, childPids };
}

function bumpFileMtime(filePath: string, offsetSeconds = 5): void {
  const stat = fs.statSync(filePath);
  const nextSec = stat.mtimeMs / 1000 + offsetSeconds;
  fs.utimesSync(filePath, nextSec, nextSec);
}

afterEach(() => {
  while (childrenToCleanup.length > 0) {
    const child = childrenToCleanup.pop();
    if (child?.pid) {
      killPidBestEffort(child.pid);
    }
  }
  while (pidsToCleanup.length > 0) {
    const pid = pidsToCleanup.pop();
    if (pid) {
      killPidBestEffort(pid);
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Git & JJ Resilience End-to-End Verification Suite', () => {
  it.skipIf(!IS_POSIX)(
    'Scenario 1: SIGKILLs hung SIGTERM-ignoring fake git + process group within soft budget, prints .git/HEAD fallback without ✓, and persists slowRepo + backoff',
    async () => {
      expect(fs.existsSync(DIST_CLI)).toBe(true);

      const repoDir = initGitRepo('main');
      const scratchDir = createTempDir('xsl-scen1-');
      const fakeBinDir = path.join(scratchDir, 'bin');
      const xdgCacheHome = path.join(scratchDir, 'xdg-cache');
      const cacheDir = path.join(xdgCacheHome, 'xstatusline');
      const configPath = path.join(scratchDir, 'settings.json');
      const pidLogPath = path.join(scratchDir, 'fake-git-pids.log');
      fs.mkdirSync(fakeBinDir, { recursive: true });

      saveConfig(makeGitTestConfig({ gitTtlSeconds: 2 }), { configPath });

      writeExecutableScript(
        fakeBinDir,
        'git',
        [
          '#!/bin/sh',
          "trap '' TERM",
          'echo "MAIN:$$" >> "$FAKE_GIT_PID_LOG"',
          'sleep 30 &',
          'CHILD_PID=$!',
          'echo "CHILD:$CHILD_PID" >> "$FAKE_GIT_PID_LOG"',
          'wait "$CHILD_PID"',
          '',
        ].join('\n'),
      );

      const payload = JSON.stringify({
        workspace: { current_dir: repoDir },
        model: { display_name: 'Claude' },
      });
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        PATH: `${fakeBinDir}${path.delimiter}${process.env.PATH ?? ''}`,
        XDG_CACHE_HOME: xdgCacheHome,
        XSTATUSLINE_NO_NETWORK: '1',
        FAKE_GIT_PID_LOG: pidLogPath,
      };

      const res = await runDistCli(['render', '--plain', '--config', configPath], payload, env);

      const { mainPids, childPids } = parseLoggedPids(pidLogPath);
      for (const pid of [...mainPids, ...childPids]) {
        trackPid(pid);
      }

      expect(res.code).toBe(0);
      expect(res.elapsedMs).toBeLessThan(RENDER_HANG_GUARD_MS);
      expect(res.stdout).toContain('main');
      expect(res.stdout).not.toContain('✓');

      expect(mainPids.length).toBeGreaterThanOrEqual(1);
      expect(childPids.length).toBeGreaterThanOrEqual(1);

      const allKilled = await waitForCondition(
        () => [...mainPids, ...childPids].every((pid) => !isPidAlive(pid)),
        1_500,
        20,
      );
      expect(allKilled).toBe(true);

      const diskEntry = readCacheEntry<CachedGitProbe>('git', path.resolve(repoDir), 60_000, {
        cacheDir,
        allowExpired: true,
      });
      expect(diskEntry).not.toBeNull();
      expect(diskEntry?.value.isRepo).toBe(true);
      expect(diskEntry?.value.slowRepo).toBe(true);
      expect(diskEntry?.value.consecutiveTimeouts).toBe(1);
      expect(diskEntry?.value.data?.statusUnavailable).toBe(true);
      expect(diskEntry?.value.backoffUntil).toBeGreaterThanOrEqual(
        (diskEntry?.createdAt ?? 0) + GIT_BACKOFF_SCHEDULE_MS[0],
      );

      // Immediate follow-up render during active 15s backoff spawns zero new git processes
      const beforeFollowUpCount = readNonEmptyLines(pidLogPath).length;
      const followUp = await runDistCli(
        ['render', '--plain', '--config', configPath],
        payload,
        env,
      );
      expect(followUp.code).toBe(0);
      expect(followUp.elapsedMs).toBeLessThan(RENDER_HANG_GUARD_MS);
      expect(followUp.stdout).toContain('main');
      expect(followUp.stdout).not.toContain('✓');
      expect(readNonEmptyLines(pidLogPath).length).toBe(beforeFollowUpCount);

      // The cold render's extra time over the zero-git follow-up (same Node startup cost) stays
      // below the 1.5s hard git timeout, so the 300ms oneshot soft budget ended the hung probe.
      expect(res.elapsedMs - followUp.elapsedMs).toBeLessThan(DEFAULT_GIT_TIMEOUT_MS);
    },
  );

  it.skipIf(!IS_POSIX)(
    'Scenario 2: enforces cross-process single-flight across N=5 concurrent render-cmd processes and blocks spawning when lock has dead workerPid + live childPid',
    async () => {
      expect(fs.existsSync(DIST_CLI)).toBe(true);

      const repoDir = initGitRepo('main');
      const scratchDir = createTempDir('xsl-scen2-');
      const fakeBinDir = path.join(scratchDir, 'bin');
      const xdgCacheHome = path.join(scratchDir, 'xdg-cache');
      const configPath = path.join(scratchDir, 'settings.json');
      const callLogPath = path.join(scratchDir, 'git-calls.log');
      fs.mkdirSync(fakeBinDir, { recursive: true });

      // Disable diffStat so each git probe executes only `git status`, making call counting exact
      saveConfig(
        makeGitTestConfig({
          gitTtlSeconds: 60,
          lines: [
            [
              { id: 'w-branch', type: 'git-branch', clickable: false },
              {
                id: 'w-changes',
                type: 'git-changes',
                showClean: true,
                showDiffStat: false,
                untrackedFiles: 'auto',
              },
            ],
          ],
        }),
        { configPath },
      );

      writeExecutableScript(
        fakeBinDir,
        'git',
        [
          '#!/bin/sh',
          'case " $* " in',
          '  *" status "*)',
          '    echo "STATUS:$$:$*" >> "$FAKE_GIT_LOG"',
          '    sleep 0.15',
          '    printf "# branch.oid 1234567890abcdef1234567890abcdef12345678\\n# branch.head main\\n1 .M N... 100644 100644 100644 1111111 2222222 README.md\\n"',
          '    exit 0',
          '    ;;',
          '  *)',
          '    echo "OTHER:$$:$*" >> "$FAKE_GIT_LOG"',
          '    exit 0',
          '    ;;',
          'esac',
          '',
        ].join('\n'),
      );

      const payload = JSON.stringify({
        workspace: { current_dir: repoDir },
        model: { display_name: 'Claude' },
      });
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        PATH: `${fakeBinDir}${path.delimiter}${process.env.PATH ?? ''}`,
        XDG_CACHE_HOME: xdgCacheHome,
        XSTATUSLINE_NO_NETWORK: '1',
        FAKE_GIT_LOG: callLogPath,
      };

      // Part 2a: Spawn 5 concurrent dist/cli.js render processes against the same repo
      const results = await Promise.all(
        Array.from({ length: 5 }, () =>
          runDistCli(['render', '--plain', '--config', configPath], payload, env),
        ),
      );

      for (const r of results) {
        expect(r.code).toBe(0);
        expect(r.stdout).toContain('main');
      }

      const statusInvocations = readNonEmptyLines(callLogPath).filter((line) =>
        line.startsWith('STATUS:'),
      );
      // Single-flight: at most one of the 5 concurrent renders may spawn `git status`.
      expect(statusInvocations.length).toBeLessThanOrEqual(1);

      // Exactly one probe ran: it either completed (shared cache holds its dirty status) or, on a
      // heavily loaded runner, overran the 300ms oneshot soft budget and was SIGKILLed (possibly
      // before the fake git could even log), which the timeout path records once as `slowRepo`.
      const probeEntry = readCacheEntry<CachedGitProbe>('git', path.resolve(repoDir), 60_000, {
        cacheDir: path.join(xdgCacheHome, 'xstatusline'),
        allowExpired: true,
      });
      const probeCompleted =
        probeEntry?.value.slowRepo !== true && probeEntry?.value.data?.dirty === true;
      const probeSoftTimedOut =
        probeEntry?.value.slowRepo === true && probeEntry.value.consecutiveTimeouts === 1;
      expect(probeCompleted || probeSoftTimedOut).toBe(true);
      if (statusInvocations.length === 0) {
        expect(probeSoftTimedOut).toBe(true);
      }

      // Part 2b: Seed a lockfile with dead workerPid=0 and a live childPid carrying 'git' in argv
      const orphanRepoDir = initGitRepo('main');
      const orphanCacheDir = path.join(scratchDir, 'orphan-cache');
      const orphanXdgHome = path.join(scratchDir, 'orphan-xdg');
      const orphanXdgCacheDir = path.join(orphanXdgHome, 'xstatusline');
      fs.mkdirSync(orphanCacheDir, { recursive: true });
      fs.mkdirSync(orphanXdgCacheDir, { recursive: true });

      const liveChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', 'git'], {
        stdio: 'ignore',
      });
      childrenToCleanup.push(liveChild);
      expect(liveChild.pid).toBeGreaterThan(0);

      const orphanLockPayload = JSON.stringify({
        token: 'orphan-token-001',
        workerPid: 0,
        startedAt: Date.now(),
        leaseUntil: Date.now() + 60_000,
        childPids: [liveChild.pid!],
      });

      const directLockPath = getProcLockPath('git', path.resolve(orphanRepoDir), {
        cacheDir: orphanCacheDir,
      });
      const cliLockPath = getProcLockPath('git', path.resolve(orphanRepoDir), {
        cacheDir: orphanXdgCacheDir,
      });
      fs.writeFileSync(directLockPath, orphanLockPayload, { encoding: 'utf8', mode: 0o600 });
      fs.writeFileSync(cliLockPath, orphanLockPayload, { encoding: 'utf8', mode: 0o600 });

      try {
        const execGitSpy = vi.fn<GitCommandRunner>(async () => {
          throw new Error('git must not be spawned while live childPid holds lock');
        });

        const probeRes = await probeGitStatus(orphanRepoDir, {
          cacheDir: orphanCacheDir,
          execGit: execGitSpy,
        });
        expect(execGitSpy).not.toHaveBeenCalled();
        expect(probeRes?.branch).toBe('main');
        expect(probeRes?.statusUnavailable).toBe(true);

        const orphanLogPath = path.join(scratchDir, 'orphan-git-calls.log');
        const cliRes = await runDistCli(
          ['render', '--plain', '--config', configPath],
          JSON.stringify({ workspace: { current_dir: orphanRepoDir } }),
          {
            ...env,
            XDG_CACHE_HOME: orphanXdgHome,
            FAKE_GIT_LOG: orphanLogPath,
          },
        );
        expect(cliRes.code).toBe(0);
        expect(cliRes.stdout).toContain('main');
        expect(cliRes.stdout).not.toContain('✓');
        expect(readNonEmptyLines(orphanLogPath)).toHaveLength(0);
      } finally {
        if (liveChild.pid) {
          killPidBestEffort(liveChild.pid);
        }
      }
    },
  );

  it.skipIf(!IS_POSIX)(
    'Scenario 3: adaptive slowRepo foreground returns immediately, spawns 1 detached __git-refresh using direct -uno, warms cache, and next render shows *+2 with 0 git spawns',
    async () => {
      expect(fs.existsSync(DIST_CLI)).toBe(true);

      const repoDir = initGitRepo('main');
      const scratchDir = createTempDir('xsl-scen3-');
      const fakeBinDir = path.join(scratchDir, 'bin');
      const xdgCacheHome = path.join(scratchDir, 'xdg-cache');
      const cacheDir = path.join(xdgCacheHome, 'xstatusline');
      const configPath = path.join(scratchDir, 'settings.json');
      const modeFilePath = path.join(scratchDir, 'fake-git-mode.txt');
      const callLogPath = path.join(scratchDir, 'fake-git-args.log');
      fs.mkdirSync(fakeBinDir, { recursive: true });

      saveConfig(makeGitTestConfig({ gitTtlSeconds: 60 }), { configPath });

      writeExecutableScript(
        fakeBinDir,
        'git',
        [
          '#!/bin/sh',
          'MODE=$(cat "$FAKE_GIT_MODE_FILE" 2>/dev/null || echo "hang")',
          'echo "CALL:$MODE:ppid=$PPID:$*" >> "$FAKE_GIT_LOG"',
          'if [ "$MODE" = "hang" ]; then',
          "  trap '' TERM",
          '  sleep 30 &',
          '  wait $!',
          '  exit 0',
          'fi',
          'sleep 0.5',
          'case " $* " in',
          '  *" status "*)',
          '    printf "# branch.oid abcdef1234567890abcdef1234567890abcdef12\\n# branch.head main\\n1 .M N... 100644 100644 100644 1111111 2222222 README.md\\n"',
          '    exit 0',
          '    ;;',
          '  *" diff "*)',
          '    printf "2\\t0\\tREADME.md\\n"',
          '    exit 0',
          '    ;;',
          '  *)',
          '    exit 0',
          '    ;;',
          'esac',
          '',
        ].join('\n'),
      );

      const payload = JSON.stringify({
        workspace: { current_dir: repoDir },
        model: { display_name: 'Claude' },
      });
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        PATH: `${fakeBinDir}${path.delimiter}${process.env.PATH ?? ''}`,
        XDG_CACHE_HOME: xdgCacheHome,
        XSTATUSLINE_NO_NETWORK: '1',
        FAKE_GIT_MODE_FILE: modeFilePath,
        FAKE_GIT_LOG: callLogPath,
      };

      // Step 1: Trigger genuine slow-repo detection via cold timeout in oneshot render
      fs.writeFileSync(modeFilePath, 'hang', 'utf8');
      const coldRes = await runDistCli(['render', '--plain', '--config', configPath], payload, env);
      expect(coldRes.code).toBe(0);
      expect(coldRes.stdout).toContain('main');
      expect(coldRes.stdout).not.toContain('✓');

      const lockPath = getProcLockPath('git', path.resolve(repoDir), { cacheDir });
      // Allow kernel to finish tearing down SIGKILL'd fake git from step 1
      await waitForCondition(() => {
        if (!fs.existsSync(lockPath)) {
          return true;
        }
        try {
          const raw = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as { childPids?: number[] };
          return (raw.childPids ?? []).every((pid) => !isPidAlive(pid));
        } catch {
          return true;
        }
      }, 1_500);

      const markedSlow = readCacheEntry<CachedGitProbe>('git', path.resolve(repoDir), 60_000, {
        cacheDir,
        allowExpired: true,
      });
      expect(markedSlow?.value.slowRepo).toBe(true);

      // Step 2: Touch .git/index to break backoff early and switch fake git to 500ms dirty mode
      bumpFileMtime(path.join(repoDir, '.git', 'index'), 5);
      fs.writeFileSync(modeFilePath, 'slow-dirty', 'utf8');
      fs.writeFileSync(callLogPath, '', 'utf8');

      // Step 3: Foreground render returns immediately without spawning or waiting on git itself
      // (git is spawned directly, so the fake git's $PPID attributes each call to its spawner),
      // while spawning 1 detached `__git-refresh` worker that runs the 500ms fake git.
      const fgRes = await runDistCli(['render', '--plain', '--config', configPath], payload, env);
      expect(fgRes.code).toBe(0);
      expect(fgRes.pid).toBeGreaterThan(0);
      expect(fgRes.elapsedMs).toBeLessThan(RENDER_HANG_GUARD_MS);
      expect(fgRes.stdout).toContain('main');
      expect(fgRes.stdout).not.toContain('✓');
      expect(fgRes.stdout).not.toContain('*+2');

      // Step 4: Wait for detached `__git-refresh` worker to finish warming disk cache
      const warmed = await waitForCondition(
        () => {
          const entry = readCacheEntry<CachedGitProbe>('git', path.resolve(repoDir), 60_000, {
            cacheDir,
          });
          return (
            entry !== null &&
            entry.value.data?.dirty === true &&
            entry.value.data?.insertions === 2 &&
            entry.value.data?.statusUnavailable !== true &&
            !fs.existsSync(lockPath)
          );
        },
        6_000,
        40,
      );
      expect(warmed).toBe(true);

      // Step 5: Verify detached worker passed `--untracked-files=no --ignore-submodules=dirty` directly
      const refreshCalls = readNonEmptyLines(callLogPath);
      expect(refreshCalls.length).toBeGreaterThan(0);
      expect(refreshCalls.filter((line) => line.includes(`:ppid=${fgRes.pid}:`))).toEqual([]);
      const statusCalls = refreshCalls.filter((line) => line.includes(' status '));
      expect(statusCalls).toHaveLength(1);
      expect(statusCalls[0]).toContain('--untracked-files=no');
      expect(statusCalls[0]).toContain('--ignore-submodules=dirty');
      expect(statusCalls[0]).not.toContain('--untracked-files=normal');

      // Step 6: Next foreground render displays `*+2` from warm cache with ZERO git spawns
      fs.writeFileSync(callLogPath, '', 'utf8');
      const warmRes = await runDistCli(['render', '--plain', '--config', configPath], payload, env);
      expect(warmRes.code).toBe(0);
      expect(warmRes.elapsedMs).toBeLessThan(RENDER_HANG_GUARD_MS);
      expect(warmRes.stdout).toContain('main');
      expect(warmRes.stdout).toContain('*+2');
      expect(readNonEmptyLines(callLogPath)).toHaveLength(0);
    },
  );

  it('Scenario 4: verifies exponential backoff ladder (15s->30s->60s->120s->300s->300s), gitTtlSeconds:0, .git/index early break, -uno self-heal, custom env cache consistency, and __git-refresh arg contract', async () => {
    const repoDir = initGitRepo('main');
    const cacheDir = createTempDir('xsl-scen4-cache-');
    const timeoutErr = Object.assign(new Error('Command "git" timed out'), {
      code: 'ETIMEDOUT',
      killed: true,
      timedOut: true,
      signal: 'SIGKILL',
    });

    // 4a. Strict exponential backoff ladder: 15s -> 30s -> 60s -> 120s -> 300s -> 300s
    const expectedLadder = [15_000, 30_000, 60_000, 120_000, 300_000, 300_000];
    expect(expectedLadder.map((_, i) => computeGitBackoffMs(i + 1))).toEqual(expectedLadder);

    let clock = 1_800_000_000_000;
    let calls = 0;
    const alwaysTimeout: GitCommandRunner = async () => {
      calls += 1;
      throw timeoutErr;
    };

    for (let step = 0; step < expectedLadder.length; step += 1) {
      const expectedBackoff = expectedLadder[step]!;
      const beforeCalls = calls;
      await probeGitStatus(repoDir, {
        cacheDir,
        cacheTtlSeconds: 2,
        now: clock,
        execGit: alwaysTimeout,
      });
      expect(calls).toBeGreaterThan(beforeCalls);

      const entry = readCacheEntry<CachedGitProbe>('git', path.resolve(repoDir), 600_000, {
        cacheDir,
        now: clock,
        allowExpired: true,
      });
      expect(entry?.value.consecutiveTimeouts).toBe(step + 1);
      expect(entry?.value.slowRepo).toBe(true);
      expect(entry?.value.backoffUntil).toBe(clock + expectedBackoff);

      // 1ms before backoff expires -> stays in backoff with 0 git calls
      const callsBeforeGuard = calls;
      await probeGitStatus(repoDir, {
        cacheDir,
        cacheTtlSeconds: 2,
        now: clock + expectedBackoff - 1,
        execGit: alwaysTimeout,
      });
      expect(calls).toBe(callsBeforeGuard);

      // Exact boundary (`clock + expectedBackoff`) expires backoff cleanly
      clock += expectedBackoff;
    }

    // 4b. Finite user TTL > backoff uses max(userTTL, backoff)
    const finiteTtlCacheDir = createTempDir('xsl-scen4-finite-');
    const tFinite = 1_800_010_000_000;
    await probeGitStatus(repoDir, {
      cacheDir: finiteTtlCacheDir,
      cacheTtlSeconds: 45,
      now: tFinite,
      execGit: alwaysTimeout,
    });
    const finiteEntry = readCacheEntry<CachedGitProbe>('git', path.resolve(repoDir), 600_000, {
      cacheDir: finiteTtlCacheDir,
      now: tFinite,
      allowExpired: true,
    });
    expect(finiteEntry?.value.backoffUntil).toBe(tFinite + 45_000);

    // 4c. `gitTtlSeconds: 0` uses backoff (15s, NOT 2s cap, NOT permanent) and restores mtime-only after full success
    const mtimeCacheDir = createTempDir('xsl-scen4-mtime0-');
    const t0 = 1_800_020_000_000;
    let mtimeCalls = 0;
    await probeGitStatus(repoDir, {
      cacheDir: mtimeCacheDir,
      cacheTtlSeconds: 0,
      now: t0,
      execGit: async () => {
        mtimeCalls += 1;
        throw timeoutErr;
      },
    });
    const afterTimeout0 = readCacheEntry<CachedGitProbe>('git', path.resolve(repoDir), 600_000, {
      cacheDir: mtimeCacheDir,
      now: t0,
      allowExpired: true,
    });
    expect(afterTimeout0?.value.backoffUntil).toBe(t0 + 15_000);
    expect(afterTimeout0?.expiresAt).toBe(t0 + 15_000);

    // At +5s (>2s, <15s) -> still in backoff (proves NO leftover 2s cap)
    const callsAt5s = mtimeCalls;
    await probeGitStatus(repoDir, {
      cacheDir: mtimeCacheDir,
      cacheTtlSeconds: 0,
      now: t0 + 5_000,
      execGit: async () => {
        mtimeCalls += 1;
        throw timeoutErr;
      },
    });
    expect(mtimeCalls).toBe(callsAt5s);

    // At +15s -> backoff expires (proves NOT locked permanently); full success restores 30-day+ mtime cache
    const fullSuccessStatus =
      '# branch.oid abcdef1234567890abcdef1234567890abcdef12\n# branch.head main\n';
    const fullSuccessRunner: GitCommandRunner = async (args) => {
      mtimeCalls += 1;
      if (args.includes('status')) return fullSuccessStatus;
      if (args.includes('diff')) return '';
      return '';
    };
    const recovered = await probeGitStatus(repoDir, {
      cacheDir: mtimeCacheDir,
      cacheTtlSeconds: 0,
      now: t0 + 15_000,
      requirements: {
        head: true,
        status: true,
        diffStat: true,
        remotes: false,
        untracked: 'normal',
      },
      execGit: fullSuccessRunner,
    });
    expect(recovered?.branch).toBe('main');
    expect(recovered?.statusUnavailable).toBeUndefined();

    const restoredEntry = readCacheEntry<CachedGitProbe>(
      'git',
      path.resolve(repoDir),
      60 * 86_400_000,
      {
        cacheDir: mtimeCacheDir,
        now: t0 + 15_000,
      },
    );
    expect(restoredEntry?.value.consecutiveTimeouts).toBe(0);
    expect(restoredEntry?.value.slowRepo).toBe(false);
    expect(restoredEntry?.value.backoffUntil).toBeUndefined();

    // 30 days later with unchanged mtime -> hits mtime-only cache with 0 git calls!
    const callsBefore30Days = mtimeCalls;
    const hit30DaysLater = await probeGitStatus(repoDir, {
      cacheDir: mtimeCacheDir,
      cacheTtlSeconds: 0,
      now: t0 + 15_000 + 30 * 86_400_000,
      requirements: {
        head: true,
        status: true,
        diffStat: true,
        remotes: false,
        untracked: 'normal',
      },
      execGit: fullSuccessRunner,
    });
    expect(hit30DaysLater?.branch).toBe('main');
    expect(mtimeCalls).toBe(callsBefore30Days);

    // 4d. Touching `.git/index` mtime during active backoff breaks backoff early
    const earlyBreakCacheDir = createTempDir('xsl-scen4-early-');
    const tEarly = 1_800_030_000_000;
    await probeGitStatus(repoDir, {
      cacheDir: earlyBreakCacheDir,
      cacheTtlSeconds: 2,
      now: tEarly,
      execGit: alwaysTimeout,
    });
    let earlyProbeCalled = false;
    await probeGitStatus(repoDir, {
      cacheDir: earlyBreakCacheDir,
      cacheTtlSeconds: 2,
      now: tEarly + 3_000,
      execGit: async () => {
        earlyProbeCalled = true;
        return fullSuccessStatus;
      },
    });
    expect(earlyProbeCalled).toBe(false);

    bumpFileMtime(path.join(repoDir, '.git', 'index'), 5);
    const brokenEarly = await probeGitStatus(repoDir, {
      cacheDir: earlyBreakCacheDir,
      cacheTtlSeconds: 2,
      now: tEarly + 4_000,
      requirements: {
        head: true,
        status: true,
        diffStat: false,
        remotes: false,
        untracked: 'auto',
      },
      execGit: async (args) => {
        earlyProbeCalled = true;
        expect(args).toContain('--untracked-files=no');
        return fullSuccessStatus;
      },
    });
    expect(earlyProbeCalled).toBe(true);
    expect(brokenEarly?.branch).toBe('main');

    // 4e. `untrackedFiles: 'auto'` self-heal after >= 2 fast `-uno` successes + 10 min interval
    const healCacheDir = createTempDir('xsl-scen4-heal-');
    const tHeal = 1_800_040_000_000;
    const statusArgsSeen: string[][] = [];

    // Trigger slowRepo: true via initial timeout
    await probeGitStatus(repoDir, {
      cacheDir: healCacheDir,
      cacheTtlSeconds: 2,
      now: tHeal,
      requirements: {
        head: true,
        status: true,
        diffStat: false,
        remotes: false,
        untracked: 'auto',
      },
      execGit: async (args) => {
        if (args.includes('status')) statusArgsSeen.push([...args]);
        throw timeoutErr;
      },
    });

    const fastStatusRunner: GitCommandRunner = async (args) => {
      if (args.includes('status')) statusArgsSeen.push([...args]);
      return fullSuccessStatus;
    };

    // Fast `-uno` success #1 (after 15s backoff)
    statusArgsSeen.length = 0;
    await probeGitStatus(repoDir, {
      cacheDir: healCacheDir,
      cacheTtlSeconds: 2,
      now: tHeal + 16_000,
      requirements: {
        head: true,
        status: true,
        diffStat: false,
        remotes: false,
        untracked: 'auto',
      },
      execGit: fastStatusRunner,
    });
    expect(statusArgsSeen).toHaveLength(1);
    expect(statusArgsSeen[0]).toContain('--untracked-files=no');

    // Fast `-uno` success #2
    statusArgsSeen.length = 0;
    await probeGitStatus(repoDir, {
      cacheDir: healCacheDir,
      cacheTtlSeconds: 2,
      now: tHeal + 20_000,
      requirements: {
        head: true,
        status: true,
        diffStat: false,
        remotes: false,
        untracked: 'auto',
      },
      execGit: fastStatusRunner,
    });
    expect(statusArgsSeen).toHaveLength(1);
    expect(statusArgsSeen[0]).toContain('--untracked-files=no');

    // Before 10-minute interval (at +9 min): still uses `-uno`
    statusArgsSeen.length = 0;
    await probeGitStatus(repoDir, {
      cacheDir: healCacheDir,
      cacheTtlSeconds: 2,
      now: tHeal + 9 * 60_000,
      requirements: {
        head: true,
        status: true,
        diffStat: false,
        remotes: false,
        untracked: 'auto',
      },
      execGit: fastStatusRunner,
    });
    expect(statusArgsSeen).toHaveLength(1);
    expect(statusArgsSeen[0]).toContain('--untracked-files=no');

    // At >= 10-minute interval: attempts `--untracked-files=normal` and clears `slowRepo`!
    statusArgsSeen.length = 0;
    await probeGitStatus(repoDir, {
      cacheDir: healCacheDir,
      cacheTtlSeconds: 2,
      now: tHeal + SELF_HEAL_UNTRACKED_INTERVAL_MS,
      requirements: {
        head: true,
        status: true,
        diffStat: false,
        remotes: false,
        untracked: 'auto',
      },
      execGit: fastStatusRunner,
    });
    expect(statusArgsSeen).toHaveLength(1);
    expect(statusArgsSeen[0]).toContain('--untracked-files=normal');

    const healedEntry = readCacheEntry<CachedGitProbe>('git', path.resolve(repoDir), 60_000, {
      cacheDir: healCacheDir,
      now: tHeal + SELF_HEAL_UNTRACKED_INTERVAL_MS,
    });
    expect(healedEntry?.value.slowRepo).toBe(false);
    expect(healedEntry?.value.consecutiveTimeouts).toBe(0);

    // 4f. Custom `options.env` (XDG_CACHE_HOME) routes cache AND proc-lock consistently for BOTH git and jj
    const customEnvRoot = createTempDir('xsl-scen4-env-');
    const customXdg = path.join(customEnvRoot, 'xdg');
    const customEnvCacheDir = path.join(customXdg, 'xstatusline');
    const customEnv: NodeJS.ProcessEnv = { ...process.env, XDG_CACHE_HOME: customXdg };

    await probeGitStatus(repoDir, {
      env: customEnv,
      cacheTtlSeconds: 60,
      now: tHeal,
      requirements: {
        head: true,
        status: true,
        diffStat: false,
        remotes: false,
        untracked: 'auto',
      },
      execGit: async () => fullSuccessStatus,
    });
    expect(
      readCacheEntry<CachedGitProbe>('git', path.resolve(repoDir), 60_000, {
        cacheDir: customEnvCacheDir,
        now: tHeal,
      }),
    ).not.toBeNull();

    const jjRepoDir = createTempDir('xsl-scen4-jj-');
    fs.mkdirSync(path.join(jjRepoDir, '.jj', 'repo', 'op_heads', 'heads'), { recursive: true });
    await probeJjStatus(jjRepoDir, {
      env: customEnv,
      cacheTtlSeconds: 60,
      now: tHeal,
      execCommand: async (_cmd, args) => {
        if (args.includes('log')) {
          return {
            ok: true,
            stdout:
              'change_id:abcd1234\nbookmarks:main\nworkspaces:default@\nempty:true\ndescription:ok\n',
          };
        }
        return { ok: true, stdout: '' };
      },
    });
    expect(
      readCacheEntry('jj', path.resolve(jjRepoDir), 60_000, {
        cacheDir: customEnvCacheDir,
        now: tHeal,
      }),
    ).not.toBeNull();

    // 4g. `__git-refresh` flag/arg parser & recursion guard contract
    const parsedRefresh = parseGitRefreshArgs([
      '--cwd',
      repoDir,
      '--capabilities',
      'head,status,diffStat,remotes',
      '--untracked',
      'no',
      '--cache-dir',
      healCacheDir,
      '--ttl-seconds',
      '0',
      '--timeout-ms',
      '2500',
      '--lock-token',
      'tok-123',
    ]);
    expect(parsedRefresh).toEqual({
      cwd: repoDir,
      capabilities: {
        head: true,
        status: true,
        diffStat: true,
        remotes: true,
        untracked: 'no',
      },
      cacheDir: healCacheDir,
      cacheTtlSeconds: 0,
      timeoutMs: 2500,
      lockToken: 'tok-123',
    });

    let seenWorkerGuard: string | undefined;
    const refreshExit = await runGitRefreshCommand(
      [
        '--cwd',
        repoDir,
        '--capabilities',
        'head,status',
        '--untracked',
        'no',
        '--cache-dir',
        createTempDir('xsl-scen4-refresh-'),
        '--timeout-ms',
        '1200',
      ],
      {
        execGit: async (_args, _cwd, _timeout, runOpts) => {
          seenWorkerGuard = runOpts?.env?.XSTATUSLINE_GIT_REFRESH_WORKER;
          return fullSuccessStatus;
        },
      },
    );
    expect(refreshExit).toBe(0);
    expect(seenWorkerGuard).toBe('1');
  });

  it('Scenario 5: verifies zero-subprocess on-demand probing, showDiffStat:false, probedCapabilities isolation, XSTATUSLINE_GIT_MODE=head-only/off, and statusUnavailable UI', async () => {
    const repoDir = initGitRepo('main');
    const headSha = execFileSync('git', ['rev-parse', '--short=7', 'HEAD'], {
      cwd: repoDir,
      encoding: 'utf8',
    }).trim();

    // Create a real linked git worktree to verify zero-subprocess worktree detection
    const wtParent = createTempDir('xsl-scen5-wt-');
    const wtDir = path.join(wtParent, 'linked-wt');
    execFileSync('git', ['worktree', 'add', '-b', 'feat/zero-subproc', wtDir], {
      cwd: repoDir,
      stdio: 'ignore',
    });

    const scratchDir = createTempDir('xsl-scen5-');
    const fakeBinDir = path.join(scratchDir, 'bin');
    const gitLogPath = path.join(scratchDir, 'git-invocations.log');
    const cacheDir = path.join(scratchDir, 'cache');
    fs.mkdirSync(fakeBinDir, { recursive: true });

    if (IS_POSIX) {
      writeExecutableScript(
        fakeBinDir,
        'git',
        ['#!/bin/sh', 'echo "GIT:$*" >> "$FAKE_GIT_LOG"', 'exit 1', ''].join('\n'),
      );
    }

    const fakeGitEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...(IS_POSIX ? { PATH: `${fakeBinDir}${path.delimiter}${process.env.PATH ?? ''}` } : {}),
      FAKE_GIT_LOG: gitLogPath,
      XSTATUSLINE_NO_NETWORK: '1',
    };

    // 5a. `runPipeline` with ONLY git-branch (non-clickable) + git-worktree + git-sha + git-root-dir makes 0 git subprocess calls
    const headOnlyWidgetsConfig = makeGitTestConfig({
      lines: [
        [
          { id: 'w-branch', type: 'git-branch', clickable: false },
          { id: 'w-wt', type: 'git-worktree', mode: 'name' },
          { id: 'w-sha', type: 'git-sha', length: 7 },
          { id: 'w-root', type: 'git-root-dir' },
        ],
      ],
    });
    const reqsHeadOnly = resolveGitProbeRequirements(
      resolveConfigForHarness(headOnlyWidgetsConfig, 'claude'),
    );
    expect(reqsHeadOnly).toEqual({
      head: true,
      status: false,
      diffStat: false,
      remotes: false,
      untracked: 'auto',
    });

    const pipelineZeroRes = await runPipeline(
      { workspace: { current_dir: wtDir } },
      {
        harness: 'claude',
        config: headOnlyWidgetsConfig,
        cacheDir,
        env: fakeGitEnv,
      },
    );
    expect(pipelineZeroRes.plain).toContain('feat/zero-subproc');
    expect(pipelineZeroRes.plain).toContain('linked-wt');
    expect(pipelineZeroRes.plain).toContain(headSha);
    expect(readNonEmptyLines(gitLogPath)).toHaveLength(0);

    const execSpy = vi.fn<GitCommandRunner>(async () => {
      throw new Error('should not spawn git for head-only requirements');
    });
    const probeZeroRes = await probeGitStatus(wtDir, {
      cacheDir,
      requirements: reqsHeadOnly!,
      execGit: execSpy,
    });
    expect(execSpy).not.toHaveBeenCalled();
    expect(probeZeroRes?.branch).toBe('feat/zero-subproc');
    expect(probeZeroRes?.worktree).toBe('linked-wt');
    expect(probeZeroRes?.sha).toBe(headSha);

    // 5b. `git-changes` with `showDiffStat: false` skips `git diff --numstat HEAD`
    const noDiffConfig = makeGitTestConfig({
      lines: [
        [
          { id: 'w-branch', type: 'git-branch', clickable: false },
          { id: 'w-changes', type: 'git-changes', showDiffStat: false, showClean: true },
        ],
      ],
    });
    const reqsNoDiff = resolveGitProbeRequirements(resolveConfigForHarness(noDiffConfig, 'claude'));
    expect(reqsNoDiff).toEqual({
      head: true,
      status: true,
      diffStat: false,
      remotes: false,
      untracked: 'auto',
    });

    const capCacheDir = createTempDir('xsl-scen5-caps-');
    const tCap = 1_800_050_000_000;
    const calledCommands: string[][] = [];
    const capRunner: GitCommandRunner = async (args) => {
      calledCommands.push([...args]);
      if (args.includes('status')) {
        return '# branch.oid abcdef1234567890abcdef1234567890abcdef12\n# branch.head main\n';
      }
      if (args.includes('diff')) {
        return '5\t1\tREADME.md\n';
      }
      return '';
    };

    const statusOnlyHit = await probeGitStatus(repoDir, {
      cacheDir: capCacheDir,
      cacheTtlSeconds: 60,
      now: tCap,
      requirements: reqsNoDiff!,
      execGit: capRunner,
    });
    expect(statusOnlyHit?.branch).toBe('main');
    expect(calledCommands.some((args) => args.includes('status'))).toBe(true);
    expect(calledCommands.some((args) => args.includes('diff'))).toBe(false);

    // 5c. `probedCapabilities` prevents narrower cache entry (`diffStat: false`) from satisfying caller requiring `diffStat: true`
    calledCommands.length = 0;
    const upgradedDiffHit = await probeGitStatus(repoDir, {
      cacheDir: capCacheDir,
      cacheTtlSeconds: 60,
      now: tCap + 100,
      requirements: { head: true, status: true, diffStat: true, remotes: false, untracked: 'auto' },
      execGit: capRunner,
    });
    expect(calledCommands.some((args) => args.includes('diff'))).toBe(true);
    expect(upgradedDiffHit?.insertions).toBe(5);
    expect(upgradedDiffHit?.deletions).toBe(1);

    // 5d. `XSTATUSLINE_GIT_MODE=head-only` spawns 0 git processes, renders branch/worktree/sha, and suppresses git-changes even when showClean:true
    const fullConfigWithShowClean = makeGitTestConfig({
      lines: [
        [
          { id: 'w-branch', type: 'git-branch', clickable: false },
          { id: 'w-wt', type: 'git-worktree', mode: 'name' },
          { id: 'w-sha', type: 'git-sha', length: 7 },
          { id: 'w-changes', type: 'git-changes', showClean: true, showDiffStat: true },
        ],
      ],
    });
    const headOnlyModeRes = await runPipeline(
      { workspace: { current_dir: wtDir } },
      {
        harness: 'claude',
        config: fullConfigWithShowClean,
        cacheDir,
        env: { ...fakeGitEnv, XSTATUSLINE_GIT_MODE: 'head-only' },
      },
    );
    expect(readNonEmptyLines(gitLogPath)).toHaveLength(0);
    expect(headOnlyModeRes.status.vcs?.statusUnavailable).toBe(true);
    expect(headOnlyModeRes.plain).toContain('feat/zero-subproc');
    expect(headOnlyModeRes.plain).toContain('linked-wt');
    expect(headOnlyModeRes.plain).toContain(headSha);
    expect(headOnlyModeRes.plain).not.toContain('✓');

    // 5e. `XSTATUSLINE_GIT_MODE=off` skips git completely
    const offModeRes = await runPipeline(
      { workspace: { current_dir: wtDir } },
      {
        harness: 'claude',
        config: fullConfigWithShowClean,
        cacheDir,
        env: { ...fakeGitEnv, XSTATUSLINE_GIT_MODE: 'off' },
      },
    );
    expect(readNonEmptyLines(gitLogPath)).toHaveLength(0);
    expect(offModeRes.status.vcs).toBeUndefined();
    expect(offModeRes.plain).not.toContain('feat/zero-subproc');
    expect(offModeRes.plain).not.toContain('✓');

    // 5f. Stale positive cache + branch switch + timeout sets `statusUnavailable: true` (no false `✓`)
    const switchCacheDir = createTempDir('xsl-scen5-switch-');
    const tSw = 1_800_060_000_000;
    await probeGitStatus(repoDir, {
      cacheDir: switchCacheDir,
      cacheTtlSeconds: 2,
      now: tSw,
      execGit: async (args) => {
        if (args.includes('status')) {
          return '# branch.oid abcdef1234567890abcdef1234567890abcdef12\n# branch.head main\n';
        }
        return '';
      },
    });
    execFileSync('git', ['checkout', '-b', 'feat/unprobed-branch'], {
      cwd: repoDir,
      stdio: 'ignore',
    });
    const switchedTimedOut = await probeGitStatus(repoDir, {
      cacheDir: switchCacheDir,
      cacheTtlSeconds: 2,
      now: tSw + 5_000,
      execGit: async () => {
        throw Object.assign(new Error('timeout'), {
          killed: true,
          timedOut: true,
          code: 'ETIMEDOUT',
        });
      },
    });
    expect(switchedTimedOut?.branch).toBe('feat/unprobed-branch');
    expect(switchedTimedOut?.statusUnavailable).toBe(true);
  });

  it.skipIf(!IS_POSIX)(
    'Scenario 6: shares the exact git proc-lock between render-cmd and Codex MCP so Codex MCP skips duplicate git spawns and renders branch fallback promptly',
    async () => {
      const repoDir = initGitRepo('main');
      const scratchDir = createTempDir('xsl-scen6-');
      const fakeBinDir = path.join(scratchDir, 'bin');
      const cacheDir = path.join(scratchDir, 'shared-cache');
      const configPath = path.join(scratchDir, 'settings.json');
      const gitLogPath = path.join(scratchDir, 'mcp-git-calls.log');
      const modeFilePath = path.join(scratchDir, 'mcp-git-mode.txt');
      fs.mkdirSync(fakeBinDir, { recursive: true });
      fs.mkdirSync(cacheDir, { recursive: true });

      saveConfig(makeGitTestConfig({ gitTtlSeconds: 60 }), { configPath });

      writeExecutableScript(
        fakeBinDir,
        'git',
        [
          '#!/bin/sh',
          'MODE=$(cat "$FAKE_GIT_MODE_FILE" 2>/dev/null || echo "block")',
          'echo "GIT:$MODE:$*" >> "$FAKE_GIT_LOG"',
          'if [ "$MODE" = "block" ]; then',
          '  sleep 5',
          '  exit 0',
          'fi',
          'case " $* " in',
          '  *" status "*)',
          '    printf "# branch.oid 1234567890abcdef1234567890abcdef12345678\\n# branch.head main\\n1 .M N... 100644 100644 100644 1111111 2222222 README.md\\n"',
          '    exit 0',
          '    ;;',
          '  *" diff "*)',
          '    printf "3\\t1\\tREADME.md\\n"',
          '    exit 0',
          '    ;;',
          '  *)',
          '    exit 0',
          '    ;;',
          'esac',
          '',
        ].join('\n'),
      );

      fs.writeFileSync(modeFilePath, 'block', 'utf8');

      const prevPath = process.env.PATH;
      const prevFakeLog = process.env.FAKE_GIT_LOG;
      const prevFakeMode = process.env.FAKE_GIT_MODE_FILE;
      const prevNoNet = process.env.XSTATUSLINE_NO_NETWORK;

      process.env.PATH = `${fakeBinDir}${path.delimiter}${prevPath ?? ''}`;
      process.env.FAKE_GIT_LOG = gitLogPath;
      process.env.FAKE_GIT_MODE_FILE = modeFilePath;
      process.env.XSTATUSLINE_NO_NETWORK = '1';

      // Hold the exact cross-process git lock (`namespace: 'git'`, `key: path.resolve(repoDir)`)
      const lockRes = acquireProcLock('git', path.resolve(repoDir), {
        cacheDir,
        leaseMs: 15_000,
      });
      expect(lockRes.status).toBe('acquired');
      const heldLock = lockRes.status === 'acquired' ? lockRes.handle : null;

      try {
        const renderCodex = createCodexMcpRenderFn({
          configPath,
          cacheDir,
          skipWidthProbe: true,
        });

        const codexState = {
          thread: {
            id: 'thr_resilience_1',
            model: { display_name: 'GPT-5', id: 'gpt-5' },
            workspace: { cwd: repoDir },
          },
        };

        // While render-cmd / __git-refresh holds the git proc-lock, Codex MCP skips spawning git
        const mcpStart = performance.now();
        const lockedTree = await renderCodex(codexState);
        const mcpElapsedMs = performance.now() - mcpStart;

        const lockedTreeJson = JSON.stringify(lockedTree);
        expect(mcpElapsedMs).toBeLessThan(RENDER_HANG_GUARD_MS);
        expect(lockedTreeJson).toContain('main');
        expect(lockedTreeJson).not.toContain('✓');
        expect(readNonEmptyLines(gitLogPath)).toHaveLength(0);

        // Similarly, `runRenderCommand` sharing the same lock skips git and prints branch fallback
        const stdin = new PassThrough();
        const stdout = new PassThrough();
        let renderOut = '';
        stdout.on('data', (chunk: Buffer | string) => {
          renderOut += chunk.toString();
        });
        stdin.end(JSON.stringify({ workspace: { current_dir: repoDir } }));

        const renderStart = performance.now();
        const exitCode = await runRenderCommand({
          format: 'plain',
          configPath,
          cacheDir,
          stdin,
          stdout,
        });
        const renderElapsedMs = performance.now() - renderStart;
        expect(exitCode).toBe(0);
        expect(renderElapsedMs).toBeLessThan(RENDER_HANG_GUARD_MS);
        expect(renderOut).toContain('main');
        expect(renderOut).not.toContain('✓');
        expect(readNonEmptyLines(gitLogPath)).toHaveLength(0);

        // Release the lock and switch fake git to fast dirty mode -> Codex MCP probes live status
        releaseProcLock(heldLock);
        fs.writeFileSync(modeFilePath, 'fast', 'utf8');

        const liveTree = await renderCodex(codexState);
        const liveTreeJson = JSON.stringify(liveTree);
        expect(liveTreeJson).toContain('main');
        expect(liveTreeJson).toContain('*+3 -1');
        expect(
          readNonEmptyLines(gitLogPath).filter((line) => line.includes(' status ')),
        ).toHaveLength(1);
      } finally {
        releaseProcLock(heldLock);
        if (prevPath === undefined) delete process.env.PATH;
        else process.env.PATH = prevPath;
        if (prevFakeLog === undefined) delete process.env.FAKE_GIT_LOG;
        else process.env.FAKE_GIT_LOG = prevFakeLog;
        if (prevFakeMode === undefined) delete process.env.FAKE_GIT_MODE_FILE;
        else process.env.FAKE_GIT_MODE_FILE = prevFakeMode;
        if (prevNoNet === undefined) delete process.env.XSTATUSLINE_NO_NETWORK;
        else process.env.XSTATUSLINE_NO_NETWORK = prevNoNet;
      }
    },
  );

  it('Scenario 7: double-checks disk cache after acquiring proc-lock across oneshot, blocking, daemon, and jj modes to close TOCTOU races', async () => {
    const repoDir = initGitRepo('main');
    const seedCacheDir = createTempDir('xsl-scen7-seed-');
    const now = 200_000;
    const requirements = {
      head: true,
      status: true,
      diffStat: false,
      remotes: false,
      untracked: 'auto' as const,
    };

    const seeded = await probeGitStatus(repoDir, {
      cacheDir: seedCacheDir,
      cacheTtlSeconds: 60,
      now,
      requirements,
      execGit: async () =>
        '# branch.oid 1234567890abcdef1234567890abcdef12345678\n# branch.head main\n1 .M N... 100644 100644 100644 1111111 2222222 README.md\n',
    });
    expect(seeded?.dirty).toBe(true);
    expect(seeded?.unstaged).toBe(1);

    const seedJsonFile = fs.readdirSync(seedCacheDir).find((name) => name.endsWith('.json'));
    expect(seedJsonFile).toBeDefined();
    const seedJsonRaw = fs.readFileSync(path.join(seedCacheDir, seedJsonFile!), 'utf8');

    const modes: Array<{
      name: string;
      extraOpts: Parameters<typeof probeGitStatus>[1];
    }> = [
      { name: 'oneshot', extraOpts: { executionMode: 'oneshot', softTimeoutMs: 300 } },
      { name: 'blocking', extraOpts: {} },
      { name: 'daemon', extraOpts: { executionMode: 'daemon', softTimeoutMs: 300 } },
    ];

    for (const mode of modes) {
      const targetCacheDir = createTempDir(`xsl-scen7-${mode.name}-`);
      const targetLockPath = getProcLockPath('git', path.resolve(repoDir), {
        cacheDir: targetCacheDir,
      });
      const targetCachePath = path.join(targetCacheDir, seedJsonFile!);

      const realWriteFileSync = fs.writeFileSync.bind(fs);
      let injected = false;
      const writeSpy = vi.spyOn(fs, 'writeFileSync').mockImplementation((...args) => {
        const result = realWriteFileSync(...args);
        if (!injected && String(args[0]) === targetLockPath) {
          injected = true;
          // Simulate peer process finishing writeCache + releaseProcLock between our initial
          // cache miss and acquiring the lock.
          realWriteFileSync(targetCachePath, seedJsonRaw, { encoding: 'utf8', mode: 0o600 });
        }
        return result;
      });

      const execGitSpy = vi.fn<GitCommandRunner>(async () => {
        throw new Error(`git must not be spawned in ${mode.name} mode after post-lock cache hit`);
      });

      try {
        const res = await probeGitStatus(repoDir, {
          cacheDir: targetCacheDir,
          cacheTtlSeconds: 60,
          now: now + 50,
          requirements,
          execGit: execGitSpy,
          ...mode.extraOpts,
        });
        expect(injected).toBe(true);
        expect(execGitSpy).not.toHaveBeenCalled();
        expect(res?.branch).toBe('main');
        expect(res?.dirty).toBe(true);
        expect(res?.unstaged).toBe(1);
        expect(fs.existsSync(targetLockPath)).toBe(false);
      } finally {
        writeSpy.mockRestore();
      }
    }

    // Same TOCTOU double-check guarantee for jj enricher
    const jjRepoDir = createTempDir('xsl-scen7-jj-repo-');
    fs.mkdirSync(path.join(jjRepoDir, '.jj', 'repo', 'op_heads', 'heads'), { recursive: true });
    const jjSeedCacheDir = createTempDir('xsl-scen7-jj-seed-');
    const jjSeeded = await probeJjStatus(jjRepoDir, {
      cacheDir: jjSeedCacheDir,
      cacheTtlSeconds: 60,
      now,
      execCommand: async (_cmd, args) => {
        if (args.includes('log')) {
          return {
            ok: true,
            stdout:
              'change_id:abcd9999\nbookmarks:feat/double-check\nworkspaces:default@\nempty:true\ndescription:ok\n',
          };
        }
        return { ok: true, stdout: '' };
      },
    });
    expect(jjSeeded?.branch).toBe('feat/double-check');

    const jjSeedJsonFile = fs.readdirSync(jjSeedCacheDir).find((name) => name.endsWith('.json'));
    expect(jjSeedJsonFile).toBeDefined();
    const jjSeedJsonRaw = fs.readFileSync(path.join(jjSeedCacheDir, jjSeedJsonFile!), 'utf8');

    const jjTargetCacheDir = createTempDir('xsl-scen7-jj-target-');
    const jjTargetLockPath = getProcLockPath('jj', path.resolve(jjRepoDir), {
      cacheDir: jjTargetCacheDir,
    });
    const jjTargetCachePath = path.join(jjTargetCacheDir, jjSeedJsonFile!);

    const realWriteFileSync = fs.writeFileSync.bind(fs);
    let jjInjected = false;
    const jjWriteSpy = vi.spyOn(fs, 'writeFileSync').mockImplementation((...args) => {
      const result = realWriteFileSync(...args);
      if (!jjInjected && String(args[0]) === jjTargetLockPath) {
        jjInjected = true;
        realWriteFileSync(jjTargetCachePath, jjSeedJsonRaw, { encoding: 'utf8', mode: 0o600 });
      }
      return result;
    });

    const execJjSpy = vi.fn(async () => {
      throw new Error('jj must not be spawned after post-lock cache hit');
    });

    try {
      const jjRes = await probeJjStatus(jjRepoDir, {
        cacheDir: jjTargetCacheDir,
        cacheTtlSeconds: 60,
        now: now + 50,
        execCommand: execJjSpy,
      });
      expect(jjInjected).toBe(true);
      expect(execJjSpy).not.toHaveBeenCalled();
      expect(jjRes?.branch).toBe('feat/double-check');
      expect(jjRes?.jjChangeId).toBe('abcd9999');
      expect(fs.existsSync(jjTargetLockPath)).toBe(false);
    } finally {
      jjWriteSpy.mockRestore();
    }
  });

  it('Scenario 8: stays within soft budget on hung fs.promises.stat/readFile, avoids .jj parent walks for pure git/off, preserves colocated .jj precedence, and supports disabling slow-repo self-heal', async () => {
    const cacheDir = createTempDir('xsl-scen8-cache-');
    const hungPath = path.join(createTempDir('xsl-scen8-hung-'), 'workspace');
    fs.mkdirSync(hungPath, { recursive: true });
    const realStat = fs.promises.stat.bind(fs.promises);
    const realReadFile = fs.promises.readFile.bind(fs.promises);

    // 8a. Hung fs.promises.stat on workspace path during VCS enrichment:
    //     returns AGY payload VCS fallback within budget, sets hasAbandonedChildren, and calls onForceExitNeeded.
    const statHangSpy = vi.spyOn(fs.promises, 'stat').mockImplementation(async (target, opts) => {
      if (String(target).startsWith(hungPath)) {
        return new Promise<never>(() => {});
      }
      return realStat(target, opts as Parameters<typeof realStat>[1]);
    });
    try {
      const agyPayload = {
        product: 'Antigravity',
        cwd: hungPath,
        workspace: { current_dir: hungPath },
        vcs: { type: 'git', branch: 'feat/beegfs', dirty: true },
        terminal_width: 140,
      };
      const t0 = performance.now();
      const pipeRes = await runPipeline(agyPayload, {
        harness: 'agy',
        config: makeGitTestConfig(),
        cacheDir,
        gitSoftTimeoutMs: 60,
        renderSoftTimeoutMs: 60,
        gitExecutionMode: 'oneshot',
      });
      expect(performance.now() - t0).toBeLessThan(800);
      expect(pipeRes.hasAbandonedChildren).toBe(true);
      expect(pipeRes.status.vcs?.branch).toBe('feat/beegfs');
      expect(pipeRes.plain).toContain('feat/beegfs');

      let forceExitCalled = false;
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      let renderedOut = '';
      stdout.on('data', (chunk: Buffer | string) => {
        renderedOut += chunk.toString();
      });
      stdin.end(JSON.stringify(agyPayload));

      const t1 = performance.now();
      const exitCode = await runRenderCommand({
        harness: 'agy',
        format: 'plain',
        config: makeGitTestConfig(),
        cacheDir,
        gitSoftTimeoutMs: 60,
        renderSoftTimeoutMs: 60,
        stdin,
        stdout,
        onForceExitNeeded: () => {
          forceExitCalled = true;
        },
      });
      expect(exitCode).toBe(0);
      expect(performance.now() - t1).toBeLessThan(800);
      expect(forceExitCalled).toBe(true);
      expect(renderedOut).toContain('feat/beegfs');
    } finally {
      statHangSpy.mockRestore();
    }

    // 8b. Hung fs.promises.readFile on .git/HEAD returns within soft budget with hasAbandonedChildren: true
    const repoDir = initGitRepo('main');
    const headPath = path.join(repoDir, '.git', 'HEAD');
    const readHangSpy = vi
      .spyOn(fs.promises, 'readFile')
      .mockImplementation(async (target, opts) => {
        if (String(target) === headPath) {
          return new Promise<never>(() => {});
        }
        return realReadFile(target, opts as Parameters<typeof realReadFile>[1]);
      });
    try {
      const t0 = performance.now();
      const headHangRes = await runPipeline(
        {
          product: 'Antigravity',
          cwd: repoDir,
          vcs: { type: 'git', branch: 'feat/head-hang' },
          terminal_width: 140,
        },
        {
          harness: 'agy',
          config: makeGitTestConfig(),
          cacheDir,
          gitSoftTimeoutMs: 60,
          renderSoftTimeoutMs: 60,
          gitExecutionMode: 'oneshot',
        },
      );
      expect(performance.now() - t0).toBeLessThan(800);
      expect(headHangRes.hasAbandonedChildren).toBe(true);
      expect(headHangRes.status.vcs?.branch).toBe('feat/head-hang');
    } finally {
      readHangSpy.mockRestore();
    }

    // 8c. Hung fs.promises.stat with positive cost.total_usd and NO VCS widgets (enrichProjectCostAsync path)
    const noVcsConfig = makeGitTestConfig({
      lines: [[{ id: 'c1', type: 'session-cost' }]],
    });
    const costStatHangSpy = vi
      .spyOn(fs.promises, 'stat')
      .mockImplementation(async (target, opts) => {
        if (String(target).startsWith(hungPath)) {
          return new Promise<never>(() => {});
        }
        return realStat(target, opts as Parameters<typeof realStat>[1]);
      });
    try {
      let forceExitCalled = false;
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      stdin.end(
        JSON.stringify({
          product: 'Antigravity',
          session_id: 'agy-cost-hang',
          cwd: hungPath,
          cost: { total_usd: 1.25 },
          terminal_width: 140,
        }),
      );
      const t0 = performance.now();
      const code = await runRenderCommand({
        harness: 'agy',
        format: 'plain',
        config: noVcsConfig,
        cacheDir,
        renderSoftTimeoutMs: 60,
        stdin,
        stdout,
        onForceExitNeeded: () => {
          forceExitCalled = true;
        },
      });
      expect(code).toBe(0);
      expect(performance.now() - t0).toBeLessThan(800);
      expect(forceExitCalled).toBe(true);
    } finally {
      costStatHangSpy.mockRestore();
    }

    // 8d. Pure Git nested repo avoids sync workspace stats and never stats .jj above repo root
    const nestedRoot = createTempDir('xsl-scen8-pure-git-');
    const parentA = path.join(nestedRoot, 'a');
    const parentB = path.join(parentA, 'b');
    const nestedRepo = path.join(parentB, 'repo');
    const nestedSub = path.join(nestedRepo, 'sub');
    fs.mkdirSync(nestedSub, { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: nestedRepo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], {
      cwd: nestedRepo,
      stdio: 'ignore',
    });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: nestedRepo, stdio: 'ignore' });
    fs.writeFileSync(path.join(nestedRepo, 'file.txt'), 'hi\n', 'utf8');
    execFileSync('git', ['add', 'file.txt'], { cwd: nestedRepo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: nestedRepo, stdio: 'ignore' });

    const syncWorkspaceStats: string[] = [];
    const asyncJjParentStats: string[] = [];
    const origStatSync = fs.statSync.bind(fs);
    const statSyncSpy = vi.spyOn(fs, 'statSync').mockImplementation((target, opts) => {
      const s = String(target);
      if (s.startsWith(nestedRoot) && (s.endsWith('.jj') || s.endsWith('.git'))) {
        syncWorkspaceStats.push(s);
      }
      return origStatSync(target, opts as Parameters<typeof origStatSync>[1]);
    });
    const asyncStatSpy = vi.spyOn(fs.promises, 'stat').mockImplementation(async (target, opts) => {
      const s = String(target);
      if (s.endsWith(path.sep + '.jj') && (s.startsWith(parentA) || s.startsWith(nestedRoot))) {
        if (!s.startsWith(nestedRepo)) {
          asyncJjParentStats.push(s);
        }
      }
      return realStat(target, opts as Parameters<typeof realStat>[1]);
    });
    try {
      const gitRes = await runPipeline(
        { workspace: { current_dir: nestedSub } },
        { harness: 'claude', config: makeGitTestConfig(), cacheDir },
      );
      expect(gitRes.status.vcs?.branch).toBe('main');
      expect(syncWorkspaceStats).toHaveLength(0);
      expect(asyncJjParentStats).toHaveLength(0);

      // 8e. XSTATUSLINE_GIT_MODE=off performs zero .jj or .git stats (sync or async)
      const offStats: string[] = [];
      asyncStatSpy.mockImplementation(async (target, opts) => {
        const s = String(target);
        if (s.startsWith(nestedRoot) && (s.endsWith('.jj') || s.endsWith('.git'))) {
          offStats.push(s);
        }
        return realStat(target, opts as Parameters<typeof realStat>[1]);
      });
      await runPipeline(
        { workspace: { current_dir: nestedSub } },
        {
          harness: 'claude',
          config: makeGitTestConfig(),
          cacheDir,
          env: { ...process.env, XSTATUSLINE_GIT_MODE: 'off' },
        },
      );
      expect(syncWorkspaceStats).toHaveLength(0);
      expect(offStats).toHaveLength(0);
    } finally {
      statSyncSpy.mockRestore();
      asyncStatSpy.mockRestore();
    }

    // 8f. Colocated .jj + .git repository still gives .jj precedence over .git
    const colocatedDir = createTempDir('xsl-scen8-colocated-');
    fs.mkdirSync(path.join(colocatedDir, '.git'), { recursive: true });
    fs.mkdirSync(path.join(colocatedDir, '.jj', 'repo', 'op_heads', 'heads'), { recursive: true });
    const detected = await import('../src/enrichers/git.js').then((m) =>
      m.detectVcsLocationAsync(colocatedDir),
    );
    expect(detected?.type).toBe('jj');

    // 8g. Slow-repo self-heal interval is 60 minutes and XSTATUSLINE_GIT_SELF_HEAL_UNTRACKED=off disables retries
    expect(SELF_HEAL_UNTRACKED_INTERVAL_MS).toBe(60 * 60_000);
    const noHealCacheDir = createTempDir('xsl-scen8-noheal-');
    const tHeal = 1_800_100_000_000;
    const seenStatusArgs: string[][] = [];
    const statusRunner: GitCommandRunner = async (args) => {
      if (args.includes('status')) {
        seenStatusArgs.push([...args]);
        if (args.includes('--untracked-files=normal')) {
          throw Object.assign(new Error('timeout'), {
            killed: true,
            timedOut: true,
            code: 'ETIMEDOUT',
          });
        }
        return '# branch.oid 1234567890abcdef1234567890abcdef12345678\n# branch.head main\n';
      }
      return '';
    };
    await probeGitStatus(repoDir, {
      cacheDir: noHealCacheDir,
      cacheTtlSeconds: 0,
      now: tHeal,
      requirements: {
        head: true,
        status: true,
        diffStat: false,
        remotes: false,
        untracked: 'auto',
      },
      execGit: statusRunner,
    });
    // Advance past 60m and >= 2 fast -uno successes with self-heal disabled
    seenStatusArgs.length = 0;
    for (let i = 1; i <= 3; i += 1) {
      bumpFileMtime(path.join(repoDir, '.git', 'index'), 5);
      await probeGitStatus(repoDir, {
        cacheDir: noHealCacheDir,
        cacheTtlSeconds: 0,
        now: tHeal + i * (SELF_HEAL_UNTRACKED_INTERVAL_MS + 60_000),
        env: { ...process.env, XSTATUSLINE_GIT_SELF_HEAL_UNTRACKED: 'off' },
        requirements: {
          head: true,
          status: true,
          diffStat: false,
          remotes: false,
          untracked: 'auto',
        },
        execGit: statusRunner,
      });
    }
    expect(seenStatusArgs.length).toBeGreaterThanOrEqual(2);
    expect(seenStatusArgs.every((args) => args.includes('--untracked-files=no'))).toBe(true);
  });
});
