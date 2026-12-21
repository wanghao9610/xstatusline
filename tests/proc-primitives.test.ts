import { ChildProcess, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CACHE_PRUNE_GRACE_MS,
  clearCache,
  hashCacheKey,
  pruneCacheDir,
  writeCache,
} from '../src/enrichers/cache.js';
import {
  BoundedSpawnError,
  boundedExecFile,
  boundedSpawn,
  killProcessGroup,
} from '../src/utils/bounded-spawn.js';
import {
  acquireProcLock,
  adoptProcLock,
  getProcLockPath,
  isExpectedChildAlive,
  isPidAlive,
  isProcLockBusy,
  readProcLock,
  reclaimStaleProcLock,
  registerProcLockChild,
  releaseProcLock,
  updateProcLock,
} from '../src/utils/proc-lock.js';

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

async function getGuaranteedDeadPid(): Promise<number> {
  const res = await boundedSpawn(process.execPath, ['-e', 'process.exit(0)'], {
    timeoutMs: 5_000,
  });
  expect(res.ok).toBe(true);
  expect(res.childPid).toBeTypeOf('number');
  const deadPid = res.childPid as number;
  await waitForCondition(() => !isPidAlive(deadPid), 1_000);
  expect(isPidAlive(deadPid)).toBe(false);
  return deadPid;
}

afterEach(() => {
  vi.restoreAllMocks();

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

describe('boundedSpawn & boundedExecFile', () => {
  it('runs a command normally, collects stdout/stderr, and invokes onSpawn', async () => {
    const spawnedPids: number[] = [];
    const abandonedPids: number[] = [];

    const result = await boundedSpawn(
      process.execPath,
      ['-e', 'process.stdout.write("hello world"); process.stderr.write("warn msg");'],
      {
        timeoutMs: 5_000,
        onSpawn: (pid) => spawnedPids.push(pid),
        onAbandon: (pid) => abandonedPids.push(pid),
      },
    );

    expect(result.ok).toBe(true);
    expect(result.stdout).toBe('hello world');
    expect(result.stderr).toBe('warn msg');
    expect(result.exitCode).toBe(0);
    expect(result.signal).toBeNull();
    expect(result.timedOut).toBe(false);
    expect(result.aborted).toBe(false);
    expect(result.maxBufferExceeded).toBe(false);
    expect(result.spawnError).toBeUndefined();
    expect(result.childPid).toBeTypeOf('number');
    expect(result.childPid).toBeGreaterThan(0);
    expect(spawnedPids).toEqual([result.childPid]);
    expect(abandonedPids).toEqual([]);
    expect(result.abandonedChildPids).toEqual([]);

    const execRes = await boundedExecFile(
      process.execPath,
      ['-e', 'process.stdout.write("exec-ok")'],
      { timeoutMs: 5_000 },
    );
    expect(execRes.stdout).toBe('exec-ok');
    expect(execRes.stderr).toBe('');
    expect(execRes.childPid).toBeGreaterThan(0);
  });

  it('handles non-zero exit codes cleanly in boundedSpawn and throws BoundedSpawnError in boundedExecFile', async () => {
    const result = await boundedSpawn(
      process.execPath,
      ['-e', 'process.stdout.write("partial"); process.stderr.write("boom"); process.exit(7);'],
      { timeoutMs: 5_000 },
    );

    expect(result.ok).toBe(false);
    expect(result.exitCode).toBe(7);
    expect(result.signal).toBeNull();
    expect(result.stdout).toBe('partial');
    expect(result.stderr).toBe('boom');
    expect(result.timedOut).toBe(false);
    expect(result.aborted).toBe(false);
    expect(result.maxBufferExceeded).toBe(false);
    expect(result.abandonedChildPids).toEqual([]);

    let caught: unknown;
    try {
      await boundedExecFile(
        process.execPath,
        ['-e', 'process.stderr.write("fatal"); process.exit(12);'],
        { timeoutMs: 5_000 },
      );
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(BoundedSpawnError);
    const err = caught as BoundedSpawnError;
    expect(err.code).toBe(12);
    expect(err.killed).toBe(false);
    expect(err.signal).toBeNull();
    expect(err.stderr).toBe('fatal');
    expect(err.timedOut).toBe(false);
    expect(err.aborted).toBe(false);
    expect(err.maxBufferExceeded).toBe(false);
    expect(err.abandonedChildPids).toEqual([]);
  });

  it('handles ENOENT spawn errors cleanly without unhandled rejections', async () => {
    const missingCmd = path.join(createTempDir('xsl-missing-'), 'definitely-does-not-exist-bin');
    const result = await boundedSpawn(missingCmd, [], { timeoutMs: 5_000 });

    expect(result.ok).toBe(false);
    expect(result.exitCode).toBeNull();
    expect(result.signal).toBeNull();
    expect(result.timedOut).toBe(false);
    expect(result.aborted).toBe(false);
    expect(result.maxBufferExceeded).toBe(false);
    expect(result.spawnError?.code).toBe('ENOENT');
    expect(result.abandonedChildPids).toEqual([]);

    let caught: unknown;
    try {
      await boundedExecFile(missingCmd, [], { timeoutMs: 5_000 });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(BoundedSpawnError);
    const err = caught as BoundedSpawnError;
    expect(err.code).toBe('ENOENT');
    expect(err.killed).toBe(false);
    expect(err.timedOut).toBe(false);
    expect(err.aborted).toBe(false);
    expect(err.maxBufferExceeded).toBe(false);
  });

  it('aborts and SIGKILLs when maxBufferBytes is exceeded', async () => {
    const abandoned: number[] = [];
    const result = await boundedSpawn(
      process.execPath,
      ['-e', 'process.stdout.write("x".repeat(4096)); setTimeout(() => {}, 10000);'],
      {
        timeoutMs: 5_000,
        maxBufferBytes: 128,
        onAbandon: (pid) => abandoned.push(pid),
      },
    );
    trackPid(result.childPid);

    expect(result.ok).toBe(false);
    expect(result.maxBufferExceeded).toBe(true);
    expect(result.timedOut).toBe(false);
    expect(result.aborted).toBe(false);
    expect(result.signal).toBe('SIGKILL');
    expect(Buffer.byteLength(result.stdout, 'utf8')).toBeLessThanOrEqual(128);
    expect(result.childPid).toBeTypeOf('number');
    expect(result.abandonedChildPids).toEqual([result.childPid]);
    expect(abandoned).toEqual([result.childPid]);

    const died = await waitForCondition(() => !isPidAlive(result.childPid as number), 1_500);
    expect(died).toBe(true);

    let caught: unknown;
    try {
      await boundedExecFile(process.execPath, ['-e', 'process.stdout.write("y".repeat(2048));'], {
        timeoutMs: 5_000,
        maxBufferBytes: 64,
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(BoundedSpawnError);
    const err = caught as BoundedSpawnError;
    expect(err.code).toBe('ERR_CHILD_PROCESS_STDIO_MAXBUFFER');
    expect(err.killed).toBe(true);
    expect(err.signal).toBe('SIGKILL');
    expect(err.maxBufferExceeded).toBe(true);
  });

  it('SIGKILLs a SIGTERM-ignoring script and its entire child process group on timeout without hanging', async () => {
    if (process.platform === 'win32') {
      return;
    }

    const dir = createTempDir('xsl-pgroup-');
    const grandchildPidFile = path.join(dir, 'grandchild.pid');
    const startMs = Date.now();

    const result = await boundedSpawn(
      '/bin/sh',
      ['-c', 'trap "" TERM; sleep 30 & echo $! > "$1"; sleep 30 & wait', 'sh', grandchildPidFile],
      {
        timeoutMs: 300,
      },
    );
    const elapsedMs = Date.now() - startMs;
    trackPid(result.childPid);

    expect(result.ok).toBe(false);
    expect(result.timedOut).toBe(true);
    expect(result.aborted).toBe(false);
    expect(result.maxBufferExceeded).toBe(false);
    expect(result.signal).toBe('SIGKILL');
    expect(result.childPid).toBeTypeOf('number');
    expect(result.abandonedChildPids).toEqual([result.childPid]);
    expect(elapsedMs).toBeLessThan(2_500);

    const grandchildPidRaw = fs.readFileSync(grandchildPidFile, 'utf8').trim();
    const grandchildPid = Number.parseInt(grandchildPidRaw, 10);
    expect(Number.isInteger(grandchildPid) && grandchildPid > 0).toBe(true);
    trackPid(grandchildPid);

    const bothDead = await waitForCondition(
      () => !isPidAlive(result.childPid as number) && !isPidAlive(grandchildPid),
      2_000,
    );
    expect(bothDead).toBe(true);

    // Also verify boundedExecFile throws BoundedSpawnError with ETIMEDOUT metadata.
    let caught: unknown;
    try {
      await boundedExecFile('/bin/sh', ['-c', 'trap "" TERM; sleep 30'], { timeoutMs: 120 });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(BoundedSpawnError);
    const err = caught as BoundedSpawnError;
    expect(err.code).toBe('ETIMEDOUT');
    expect(err.killed).toBe(true);
    expect(err.signal).toBe('SIGKILL');
    expect(err.timedOut).toBe(true);
    expect(err.abandonedChildPids.length).toBe(1);
  });

  it('supports pre-aborted and in-flight AbortSignal cancellation with abandonedChildPids', async () => {
    // 1. Already aborted before spawn -> never spawns
    const preAborted = new AbortController();
    preAborted.abort();
    const onSpawnPre = vi.fn();

    const preResult = await boundedSpawn(process.execPath, ['-e', 'process.stdout.write("nope")'], {
      timeoutMs: 5_000,
      signal: preAborted.signal,
      onSpawn: onSpawnPre,
    });
    expect(preResult.ok).toBe(false);
    expect(preResult.aborted).toBe(true);
    expect(preResult.timedOut).toBe(false);
    expect(preResult.childPid).toBeUndefined();
    expect(preResult.abandonedChildPids).toEqual([]);
    expect(onSpawnPre).not.toHaveBeenCalled();

    // 2. Abort while running -> kills child and reports abandonedChildPids
    const controller = new AbortController();
    const spawned: number[] = [];
    const abandoned: number[] = [];

    const promise = boundedSpawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], {
      timeoutMs: 10_000,
      signal: controller.signal,
      onSpawn: (pid) => {
        spawned.push(pid);
        trackPid(pid);
      },
      onAbandon: (pid) => abandoned.push(pid),
    });

    const gotPid = await waitForCondition(() => spawned.length === 1, 1_500);
    expect(gotPid).toBe(true);

    controller.abort();
    const abortedResult = await promise;

    expect(abortedResult.ok).toBe(false);
    expect(abortedResult.aborted).toBe(true);
    expect(abortedResult.timedOut).toBe(false);
    expect(abortedResult.signal).toBe('SIGKILL');
    expect(abortedResult.childPid).toBe(spawned[0]);
    expect(abortedResult.abandonedChildPids).toEqual([spawned[0]]);
    expect(abandoned).toEqual([spawned[0]]);

    const exited = await waitForCondition(() => !isPidAlive(spawned[0]), 1_500);
    expect(exited).toBe(true);

    // 3. boundedExecFile surfaces aborted BoundedSpawnError
    const execController = new AbortController();
    let execPid: number | undefined;
    const execPromise = boundedExecFile(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], {
      timeoutMs: 10_000,
      signal: execController.signal,
      onSpawn: (pid) => {
        execPid = pid;
        trackPid(pid);
        execController.abort();
      },
    });

    let caught: unknown;
    try {
      await execPromise;
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(BoundedSpawnError);
    const err = caught as BoundedSpawnError;
    expect(err.aborted).toBe(true);
    expect(err.code).toBe('ABORT_ERR');
    expect(err.killed).toBe(true);
    expect(err.abandonedChildPids).toEqual([execPid]);
  });

  it('destroys pipes and unrefs the child so the Node event loop is never hung by a detached grandchild holding stdout open', async () => {
    if (process.platform === 'win32') {
      return;
    }

    const dir = createTempDir('xsl-unref-');
    const holderPidFile = path.join(dir, 'holder.pid');
    const childScript = path.join(dir, 'spawn-holder.mjs');

    // This script spawns a *detached* grandchild inheriting stdout/stderr fds.
    // Even after SIGKILLing the child's process group, the detached grandchild keeps the
    // write ends of the pipes open for 10s. Because boundedSpawn destroys stdout/stderr
    // and unrefs the child, boundedSpawn must resolve immediately without waiting for close.
    fs.writeFileSync(
      childScript,
      [
        `import { spawn } from 'node:child_process';`,
        `import fs from 'node:fs';`,
        `const holder = spawn('/bin/sleep', ['10'], { detached: true, stdio: ['ignore', 1, 2] });`,
        `fs.writeFileSync(${JSON.stringify(holderPidFile)}, String(holder.pid), 'utf8');`,
        `holder.unref();`,
        `setInterval(() => {}, 1000);`,
      ].join('\n'),
      'utf8',
    );

    const unrefSpy = vi.spyOn(ChildProcess.prototype, 'unref');
    const startMs = Date.now();
    const result = await boundedSpawn(process.execPath, [childScript], {
      timeoutMs: 250,
    });
    const elapsedMs = Date.now() - startMs;
    trackPid(result.childPid);

    expect(result.ok).toBe(false);
    expect(result.timedOut).toBe(true);
    expect(elapsedMs).toBeLessThan(2_000);
    expect(unrefSpy).toHaveBeenCalledTimes(1);

    const holderCreated = await waitForCondition(() => fs.existsSync(holderPidFile), 1_000);
    expect(holderCreated).toBe(true);
    const holderPid = Number.parseInt(fs.readFileSync(holderPidFile, 'utf8').trim(), 10);
    expect(holderPid).toBeGreaterThan(0);
    trackPid(holderPid);

    // Crucially, boundedSpawn resolved immediately even while the detached grandchild was still
    // alive and holding the pipe's write ends open.
    expect(isPidAlive(holderPid)).toBe(true);
  });

  it('killProcessGroup falls back to child.kill when process.kill(-pid) fails', () => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], {
      stdio: 'ignore',
      detached: false,
    });
    trackPid(child.pid);

    const killSpy = vi.spyOn(child, 'kill');
    killProcessGroup(child, 'SIGKILL');

    // Because `detached: false`, `process.kill(-child.pid, 'SIGKILL')` throws ESRCH on POSIX
    // and `killProcessGroup` falls back to `child.kill('SIGKILL')`.
    expect(killSpy).toHaveBeenCalledWith('SIGKILL');
  });
});

describe('cache directory pruning', () => {
  it('removes only long-expired, untouched entries and stale temp files', () => {
    const cacheDir = createTempDir('xsl-cache-prune-');
    fs.chmodSync(cacheDir, 0o700);
    const now = Date.now();
    const old = new Date(now - CACHE_PRUNE_GRACE_MS - 60_000);
    const setMtime = (name: string, when: Date): string => {
      const filePath = path.join(cacheDir, name);
      fs.utimesSync(filePath, when, when);
      return filePath;
    };
    const writeEnvelope = (name: string, expiresAt: number, mtime?: Date): string => {
      fs.writeFileSync(
        path.join(cacheDir, name),
        JSON.stringify({ createdAt: expiresAt - 1_000, expiresAt, value: 1 }),
      );
      return mtime ? setMtime(name, mtime) : path.join(cacheDir, name);
    };
    const hash = (key: string): string => hashCacheKey(key);

    const deadEntry = writeEnvelope(`git-${hash('dead')}.json`, old.getTime(), old);
    // Expired long ago (e.g. written with a fake past `now`) but touched recently: kept for now.
    const recentlyTouched = writeEnvelope(`custom-cmd-${hash('recent')}.json`, old.getTime());
    // Untouched for a long time but still unexpired (long-TTL entry): kept.
    const longTtl = writeEnvelope(`codex-rollout-parents-${hash('ttl')}.json`, now + 60_000, old);
    fs.writeFileSync(path.join(cacheDir, `startup-${hash('corrupt')}.json`), '{not json');
    const corruptOld = setMtime(`startup-${hash('corrupt')}.json`, old);
    fs.writeFileSync(path.join(cacheDir, '.tmp-1-2-abc.tmp'), 'x');
    const staleTmp = setMtime('.tmp-1-2-abc.tmp', new Date(now - 2 * 60 * 60 * 1000));
    fs.writeFileSync(path.join(cacheDir, '.tmp-3-4-def.tmp'), 'x');
    const freshTmp = path.join(cacheDir, '.tmp-3-4-def.tmp');
    fs.writeFileSync(path.join(cacheDir, 'update-state.json'), '{}');
    const nonEntry = setMtime('update-state.json', old);
    fs.writeFileSync(path.join(cacheDir, `git-${hash('lock')}.lock`), '{}');
    const lockFile = setMtime(`git-${hash('lock')}.lock`, old);
    fs.mkdirSync(path.join(cacheDir, 'skills'), { mode: 0o700 });
    fs.writeFileSync(path.join(cacheDir, 'skills', `${hash('s1')}.json`), '{}');
    const oldSkills = path.join(cacheDir, 'skills', `${hash('s1')}.json`);
    fs.utimesSync(oldSkills, old, old);
    // Node compile cache: entries of an old build (untouched 30+ days) go, live builds stay.
    const veryOld = new Date(now - 31 * 24 * 60 * 60 * 1000);
    const oldBuildDir = path.join(cacheDir, 'compile-cache', 'v24.0.0-arm64-old-501');
    const liveBuildDir = path.join(cacheDir, 'compile-cache', 'v25.9.0-arm64-live-501');
    fs.mkdirSync(oldBuildDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(liveBuildDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(oldBuildDir, 'aaaa1111'), 'x');
    fs.utimesSync(path.join(oldBuildDir, 'aaaa1111'), veryOld, veryOld);
    fs.writeFileSync(path.join(liveBuildDir, 'bbbb2222'), 'x');
    const liveCompileEntry = path.join(liveBuildDir, 'bbbb2222');

    expect(pruneCacheDir(cacheDir, { now })).toBe(5);
    expect(fs.existsSync(oldBuildDir)).toBe(false);
    expect(fs.existsSync(liveCompileEntry)).toBe(true);
    expect(fs.existsSync(deadEntry)).toBe(false);
    expect(fs.existsSync(corruptOld)).toBe(false);
    expect(fs.existsSync(staleTmp)).toBe(false);
    expect(fs.existsSync(oldSkills)).toBe(false);
    for (const kept of [recentlyTouched, longTtl, freshTmp, nonEntry, lockFile]) {
      expect(fs.existsSync(kept)).toBe(true);
    }
  });

  it('sweeps automatically on write at most once per interval via a stamp file', () => {
    const cacheDir = createTempDir('xsl-cache-autoprune-');
    fs.chmodSync(cacheDir, 0o700);
    const old = new Date(Date.now() - CACHE_PRUNE_GRACE_MS - 60_000);
    const deadPath = path.join(cacheDir, `git-${hashCacheKey('dead')}.json`);
    fs.writeFileSync(deadPath, JSON.stringify({ createdAt: 0, expiresAt: 1, value: null }));
    fs.utimesSync(deadPath, old, old);

    expect(writeCache('custom-cmd', 'k1', 'v', 60_000, { cacheDir })).toBe(true);
    expect(fs.existsSync(deadPath)).toBe(false);
    expect(fs.existsSync(path.join(cacheDir, '.prune-stamp'))).toBe(true);
    expect(fs.existsSync(path.join(cacheDir, `custom-cmd-${hashCacheKey('k1')}.json`))).toBe(true);
  });
});

describe('proc-lock primitives', () => {
  it('reclaims a stale lock but never deletes a fresh lock that replaced it', () => {
    const cacheDir = createTempDir('xsl-lock-reclaim-');
    const lockPath = path.join(cacheDir, `git-${hashCacheKey('/repo/r')}.lock`);
    const writeLock = (token: string): void => {
      fs.writeFileSync(
        lockPath,
        JSON.stringify({ token, workerPid: 0, startedAt: 1, leaseUntil: 2, childPids: [] }),
      );
    };

    // The inspected stale lock is still in place: removed.
    writeLock('stale-token');
    expect(reclaimStaleProcLock(lockPath, 'stale-token')).toBe(true);
    expect(fs.existsSync(lockPath)).toBe(false);

    // Another process already removed it: the slot is free.
    expect(reclaimStaleProcLock(lockPath, 'stale-token')).toBe(true);

    // A racing process replaced it with a fresh lock: restored untouched.
    writeLock('fresh-token');
    expect(reclaimStaleProcLock(lockPath, 'stale-token')).toBe(false);
    expect(readProcLock(lockPath)?.token).toBe('fresh-token');
    expect(fs.readdirSync(cacheDir).filter((name) => name.includes('.reclaim-'))).toEqual([]);
  });

  it('computes .lock paths under cacheDir and is unaffected by clearCache()', () => {
    const cacheDir = createTempDir('xsl-lock-path-');
    const lockPath = getProcLockPath('git/status', '/repo/a', { cacheDir });

    expect(path.dirname(lockPath)).toBe(cacheDir);
    expect(path.basename(lockPath)).toBe(`git_status-${hashCacheKey('/repo/a')}.lock`);

    const acquired = acquireProcLock('git/status', '/repo/a', { cacheDir });
    expect(acquired.status).toBe('acquired');
    if (acquired.status !== 'acquired') {
      return;
    }

    writeCache('git/status', '/repo/a', { ok: true }, 60_000, { cacheDir });
    clearCache('git/status', { cacheDir });

    expect(fs.existsSync(acquired.handle.lockPath)).toBe(true);
    expect(isProcLockBusy('git/status', '/repo/a', { cacheDir })).toBe(true);

    releaseProcLock(acquired.handle);
    expect(fs.existsSync(acquired.handle.lockPath)).toBe(false);
  });

  it('checks PID liveness and Linux /proc/<pid>/cmdline matching via isPidAlive and isExpectedChildAlive', async () => {
    expect(isPidAlive(process.pid)).toBe(true);
    expect(isPidAlive(0)).toBe(false);
    expect(isPidAlive(-1)).toBe(false);
    expect(isPidAlive(1.5)).toBe(false);
    expect(isPidAlive(Number.NaN)).toBe(false);

    const deadPid = await getGuaranteedDeadPid();
    expect(isPidAlive(deadPid)).toBe(false);
    expect(isExpectedChildAlive(deadPid, ['git'])).toBe(false);

    // EPERM means process exists under another user -> alive
    const epermErr = Object.assign(new Error('Operation not permitted'), { code: 'EPERM' });
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => {
      throw epermErr;
    });
    expect(isPidAlive(999_999)).toBe(true);
    killSpy.mockRestore();

    // Linux cmdline matching behavior (simulated cleanly on any host OS)
    const platformSpy = vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    const readSpy = vi.spyOn(fs, 'readFileSync');

    readSpy.mockReturnValue('/usr/bin/git\x00status\x00--porcelain\x00');
    expect(isExpectedChildAlive(process.pid, ['git'])).toBe(true);

    readSpy.mockReturnValue('/tmp/bin/GIT\x00rev-parse\x00');
    expect(isExpectedChildAlive(process.pid, ['git'])).toBe(true);

    readSpy.mockReturnValue('/usr/lib/git-core/git-status\x00');
    expect(isExpectedChildAlive(process.pid, ['git'])).toBe(true);

    readSpy.mockReturnValue('/bin/sleep\x0060\x00');
    expect(isExpectedChildAlive(process.pid, ['git'])).toBe(false);

    readSpy.mockReturnValue('/usr/bin/github-cli\x00');
    expect(isExpectedChildAlive(process.pid, ['git'])).toBe(false);

    // Empty cmdline or no expectedCommands -> conservatively alive
    readSpy.mockReturnValue('');
    expect(isExpectedChildAlive(process.pid, ['git'])).toBe(true);
    readSpy.mockReturnValue('/bin/sleep\x0060\x00');
    expect(isExpectedChildAlive(process.pid)).toBe(true);

    // ENOENT / ESRCH -> dead; EACCES / EPERM -> alive
    readSpy.mockImplementation(() => {
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });
    expect(isExpectedChildAlive(process.pid, ['git'])).toBe(false);

    readSpy.mockImplementation(() => {
      throw Object.assign(new Error('gone'), { code: 'ESRCH' });
    });
    expect(isExpectedChildAlive(process.pid, ['git'])).toBe(false);

    readSpy.mockImplementation(() => {
      throw Object.assign(new Error('denied'), { code: 'EACCES' });
    });
    expect(isExpectedChildAlive(process.pid, ['git'])).toBe(true);

    readSpy.mockImplementation(() => {
      throw Object.assign(new Error('perm'), { code: 'EPERM' });
    });
    expect(isExpectedChildAlive(process.pid, ['git'])).toBe(true);

    readSpy.mockRestore();
    platformSpy.mockRestore();
  });

  it('acquires, blocks on EEXIST while workerPid is alive within lease, and releases cleanly', () => {
    const cacheDir = createTempDir('xsl-lock-basic-');
    const now = 1_700_000_000_000;

    const first = acquireProcLock('git', '/repo/main', {
      cacheDir,
      now,
      leaseMs: 15_000,
    });
    expect(first.status).toBe('acquired');
    if (first.status !== 'acquired') {
      return;
    }

    expect(first.handle.workerPid).toBe(process.pid);
    expect(first.handle.startedAt).toBe(now);
    expect(first.handle.leaseUntil).toBe(now + 15_000);
    expect(first.handle.childPids).toEqual([]);

    if (process.platform !== 'win32') {
      const mode = fs.lstatSync(first.handle.lockPath).mode & 0o777;
      expect(mode).toBe(0o600);
    }

    expect(isProcLockBusy('git', '/repo/main', { cacheDir, now: now + 5_000 })).toBe(true);

    const second = acquireProcLock('git', '/repo/main', {
      cacheDir,
      now: now + 5_000,
      leaseMs: 15_000,
    });
    expect(second.status).toBe('busy');
    if (second.status === 'busy') {
      expect(second.lock?.token).toBe(first.handle.token);
      expect(second.lock?.workerPid).toBe(process.pid);
    }

    releaseProcLock(first.handle);
    expect(readProcLock(first.handle.lockPath)).toBeNull();
    expect(isProcLockBusy('git', '/repo/main', { cacheDir, now: now + 5_000 })).toBe(false);
    // Releasing null or already-released lock is safe
    releaseProcLock(null);
    releaseProcLock(first.handle);
  });

  it('stays busy when workerPid is dead (0 or dead pid) but a live childPid is tracked', async () => {
    const cacheDir = createTempDir('xsl-lock-live-child-');
    const now = 1_700_000_000_000;
    const deadPid = await getGuaranteedDeadPid();

    // Spawn a real live child process
    const liveChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], {
      stdio: 'ignore',
    });
    expect(liveChild.pid).toBeGreaterThan(0);
    const liveChildPid = liveChild.pid as number;
    trackPid(liveChildPid);

    const first = acquireProcLock('git', '/repo/orphan', {
      cacheDir,
      now,
      leaseMs: 15_000,
      workerPid: deadPid,
    });
    expect(first.status).toBe('acquired');
    if (first.status !== 'acquired') {
      return;
    }

    expect(registerProcLockChild(first.handle, liveChildPid)).toBe(true);

    // Even with workerPid dead (and even past leaseUntil), live childPid keeps lock busy
    expect(isProcLockBusy('git', '/repo/orphan', { cacheDir, now: now + 20_000 })).toBe(true);
    const blocked = acquireProcLock('git', '/repo/orphan', {
      cacheDir,
      now: now + 20_000,
      maxOrphanLeaseMs: 120_000,
    });
    expect(blocked.status).toBe('busy');
    if (blocked.status === 'busy') {
      expect(blocked.lock?.childPids).toEqual([liveChildPid]);
    }

    // Same when workerPid === 0
    expect(updateProcLock(first.handle, { workerPid: 0 })).toBe(true);
    expect(isProcLockBusy('git', '/repo/orphan', { cacheDir, now: now + 20_000 })).toBe(true);
  });

  it('reclaims lock immediately when both workerPid and childPids are dead, or when maxOrphanLeaseMs expires', async () => {
    const cacheDir = createTempDir('xsl-lock-reclaim-');
    const now = 1_700_000_000_000;
    const deadWorkerPid = await getGuaranteedDeadPid();
    const deadChildPid = await getGuaranteedDeadPid();

    // 1. Both workerPid and childPids dead -> reclaimed even within leaseUntil
    const stale = acquireProcLock('git', '/repo/dead', {
      cacheDir,
      now,
      leaseMs: 60_000,
      workerPid: deadWorkerPid,
    });
    expect(stale.status).toBe('acquired');
    if (stale.status !== 'acquired') {
      return;
    }
    expect(registerProcLockChild(stale.handle, deadChildPid)).toBe(true);

    expect(isProcLockBusy('git', '/repo/dead', { cacheDir, now: now + 1_000 })).toBe(false);
    const reclaimed = acquireProcLock('git', '/repo/dead', {
      cacheDir,
      now: now + 1_000,
      leaseMs: 15_000,
    });
    expect(reclaimed.status).toBe('acquired');
    if (reclaimed.status === 'acquired') {
      expect(reclaimed.handle.token).not.toBe(stale.handle.token);
      expect(reclaimed.handle.workerPid).toBe(process.pid);
    }

    // 2. Past maxOrphanLeaseMs -> reclaimed even when workerPid and childPids are STILL alive
    const longLived = acquireProcLock('git', '/repo/ceiling', {
      cacheDir,
      now,
      leaseMs: 300_000,
      maxOrphanLeaseMs: 120_000,
      workerPid: process.pid,
    });
    expect(longLived.status).toBe('acquired');
    if (longLived.status !== 'acquired') {
      return;
    }
    expect(registerProcLockChild(longLived.handle, process.pid)).toBe(true);

    expect(
      isProcLockBusy('git', '/repo/ceiling', {
        cacheDir,
        now: now + 120_000,
        maxOrphanLeaseMs: 120_000,
      }),
    ).toBe(false);

    const reclaimedPastCeiling = acquireProcLock('git', '/repo/ceiling', {
      cacheDir,
      now: now + 120_000,
      maxOrphanLeaseMs: 120_000,
    });
    expect(reclaimedPastCeiling.status).toBe('acquired');
    if (reclaimedPastCeiling.status === 'acquired') {
      expect(reclaimedPastCeiling.handle.token).not.toBe(longLived.handle.token);
      releaseProcLock(reclaimedPastCeiling.handle);
    }
  });

  it('respects initGraceMs for freshly created corrupt lockfiles and reclaims them after grace expires', () => {
    const cacheDir = createTempDir('xsl-lock-corrupt-');
    const lockPath = getProcLockPath('git', '/repo/corrupt', { cacheDir });
    fs.writeFileSync(lockPath, '{partial-json', 'utf8');
    const mtimeMs = fs.lstatSync(lockPath).mtimeMs;

    // Within initGraceMs -> busy
    const duringGrace = acquireProcLock('git', '/repo/corrupt', {
      cacheDir,
      now: mtimeMs + 100,
      initGraceMs: 500,
    });
    expect(duringGrace.status).toBe('busy');
    if (duringGrace.status === 'busy') {
      expect(duringGrace.lock).toBeNull();
    }

    // Past initGraceMs -> reclaimed
    const afterGrace = acquireProcLock('git', '/repo/corrupt', {
      cacheDir,
      now: mtimeMs + 600,
      initGraceMs: 500,
    });
    expect(afterGrace.status).toBe('acquired');
    if (afterGrace.status === 'acquired') {
      releaseProcLock(afterGrace.handle);
    }
  });

  it('performs atomic updateProcLock and registerProcLockChild updates without leaving temp files', () => {
    const cacheDir = createTempDir('xsl-lock-update-');
    const now = 1_700_000_000_000;

    const res = acquireProcLock('jj', '/repo/u', { cacheDir, now, leaseMs: 10_000 });
    expect(res.status).toBe('acquired');
    if (res.status !== 'acquired') {
      return;
    }

    expect(registerProcLockChild(res.handle, 0)).toBe(false);
    expect(registerProcLockChild(res.handle, -10)).toBe(false);
    expect(registerProcLockChild(res.handle, 12.5)).toBe(false);

    expect(registerProcLockChild(res.handle, 4242)).toBe(true);
    expect(registerProcLockChild(res.handle, 4242)).toBe(true);
    expect(registerProcLockChild(res.handle, 5353)).toBe(true);
    expect(res.handle.childPids).toEqual([4242, 5353]);

    expect(updateProcLock(res.handle, { leaseUntil: now + 30_000 })).toBe(true);
    expect(res.handle.leaseUntil).toBe(now + 30_000);

    const onDisk = readProcLock(res.handle.lockPath);
    expect(onDisk).toEqual({
      token: res.handle.token,
      workerPid: process.pid,
      startedAt: now,
      leaseUntil: now + 30_000,
      childPids: [4242, 5353],
    });

    // No leftover `.locktmp-*` files
    const remainingFiles = fs.readdirSync(cacheDir);
    expect(remainingFiles.filter((f) => f.startsWith('.locktmp-'))).toEqual([]);

    releaseProcLock(res.handle);
  });

  it('adopts an existing lock by matching token and rejects mismatched tokens', () => {
    const cacheDir = createTempDir('xsl-lock-adopt-');
    const now = 1_700_000_000_000;

    const acquired = acquireProcLock('git', '/repo/adopt', {
      cacheDir,
      now,
      leaseMs: 10_000,
      workerPid: 11111,
    });
    expect(acquired.status).toBe('acquired');
    if (acquired.status !== 'acquired') {
      return;
    }
    expect(registerProcLockChild(acquired.handle, 22222)).toBe(true);

    // Wrong token rejected
    expect(
      adoptProcLock('git', '/repo/adopt', 'wrong-token', { cacheDir, now: now + 2_000 }),
    ).toBeNull();
    expect(adoptProcLock('git', '/repo/adopt', '', { cacheDir, now: now + 2_000 })).toBeNull();

    // Matching token updates workerPid and leaseUntil atomically while preserving startedAt & childPids
    const adopted = adoptProcLock('git', '/repo/adopt', acquired.handle.token, {
      cacheDir,
      now: now + 2_000,
      leaseMs: 25_000,
      workerPid: process.pid,
    });
    expect(adopted).not.toBeNull();
    expect(adopted?.token).toBe(acquired.handle.token);
    expect(adopted?.workerPid).toBe(process.pid);
    expect(adopted?.startedAt).toBe(now);
    expect(adopted?.leaseUntil).toBe(now + 27_000);
    expect(adopted?.childPids).toEqual([22222]);

    const onDisk = readProcLock(acquired.handle.lockPath);
    expect(onDisk?.workerPid).toBe(process.pid);
    expect(onDisk?.leaseUntil).toBe(now + 27_000);
    expect(onDisk?.childPids).toEqual([22222]);

    releaseProcLock(adopted);
  });

  it('releaseProcLock retains live retainChildPids with workerPid=0 instead of unlinking, and unlinks when retained PIDs are dead', async () => {
    const cacheDir = createTempDir('xsl-lock-retain-');
    const now = 1_700_000_000_000;
    const deadPid = await getGuaranteedDeadPid();

    const liveChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], {
      stdio: 'ignore',
    });
    const liveChildPid = liveChild.pid as number;
    trackPid(liveChildPid);

    const acquired = acquireProcLock('git', '/repo/retain', { cacheDir, now, leaseMs: 15_000 });
    expect(acquired.status).toBe('acquired');
    if (acquired.status !== 'acquired') {
      return;
    }

    releaseProcLock(acquired.handle, {
      retainChildPids: [deadPid, liveChildPid, liveChildPid],
      orphanLeaseMs: 45_000,
      now: now + 3_000,
    });

    // Lockfile MUST remain on disk with workerPid=0 and only liveChildPid
    expect(fs.existsSync(acquired.handle.lockPath)).toBe(true);
    const retained = readProcLock(acquired.handle.lockPath);
    expect(retained).toEqual({
      token: acquired.handle.token,
      workerPid: 0,
      startedAt: now,
      leaseUntil: now + 48_000,
      childPids: [liveChildPid],
    });
    expect(isProcLockBusy('git', '/repo/retain', { cacheDir, now: now + 10_000 })).toBe(true);

    // Releasing another handle with only dead retained PIDs unlinks cleanly
    const second = acquireProcLock('git', '/repo/retain-dead', { cacheDir, now });
    expect(second.status).toBe('acquired');
    if (second.status !== 'acquired') {
      return;
    }
    releaseProcLock(second.handle, { retainChildPids: [deadPid], now: now + 1_000 });
    expect(fs.existsSync(second.handle.lockPath)).toBe(false);
  });

  it('never unlinks or overwrites another owner lock when token does not match', () => {
    const cacheDir = createTempDir('xsl-lock-token-safety-');
    const now = 1_700_000_000_000;

    const ownerA = acquireProcLock('git', '/repo/shared', { cacheDir, now, leaseMs: 5_000 });
    expect(ownerA.status).toBe('acquired');
    if (ownerA.status !== 'acquired') {
      return;
    }

    // Reclaim after lease expiry by ownerB
    const ownerB = acquireProcLock('git', '/repo/shared', {
      cacheDir,
      now: now + 10_000,
      leaseMs: 15_000,
    });
    expect(ownerB.status).toBe('acquired');
    if (ownerB.status !== 'acquired') {
      return;
    }
    expect(ownerB.handle.token).not.toBe(ownerA.handle.token);

    // Stale ownerA attempts update, register, retain-release, and normal release -> all no-ops!
    expect(updateProcLock(ownerA.handle, { workerPid: 0, childPids: [999] })).toBe(false);
    expect(registerProcLockChild(ownerA.handle, process.pid)).toBe(false);
    releaseProcLock(ownerA.handle, { retainChildPids: [process.pid], now: now + 11_000 });
    releaseProcLock(ownerA.handle);

    // OwnerB's lock MUST remain intact on disk
    const onDisk = readProcLock(ownerB.handle.lockPath);
    expect(onDisk?.token).toBe(ownerB.handle.token);
    expect(onDisk?.workerPid).toBe(process.pid);
    expect(onDisk?.childPids).toEqual([]);

    releaseProcLock(ownerB.handle);
    expect(fs.existsSync(ownerB.handle.lockPath)).toBe(false);
  });

  it('rejects symlink lock paths without following or unlinking them', () => {
    if (process.platform === 'win32') {
      return;
    }

    const cacheDir = createTempDir('xsl-lock-symlink-');
    const targetFile = path.join(cacheDir, 'sensitive.txt');
    fs.writeFileSync(targetFile, 'keep-me', 'utf8');

    const lockPath = getProcLockPath('git', '/repo/symlink', { cacheDir });
    fs.symlinkSync(targetFile, lockPath);

    expect(readProcLock(lockPath)).toBeNull();
    expect(isProcLockBusy('git', '/repo/symlink', { cacheDir })).toBe(false);

    const res = acquireProcLock('git', '/repo/symlink', { cacheDir });
    expect(res.status).toBe('error');
    expect(fs.readFileSync(targetFile, 'utf8')).toBe('keep-me');
    expect(fs.lstatSync(lockPath).isSymbolicLink()).toBe(true);
  });

  it('guards against wildly future-skewed timestamps while allowing small clock drift', () => {
    const cacheDir = createTempDir('xsl-lock-skew-');
    const now = 1_700_000_000_000;
    const lockPath = getProcLockPath('git', '/repo/skew', { cacheDir });

    // 1. Small NTP drift (+5s) -> still treated as busy
    fs.writeFileSync(
      lockPath,
      JSON.stringify({
        token: 'small-skew',
        workerPid: process.pid,
        startedAt: now + 5_000,
        leaseUntil: now + 20_000,
        childPids: [],
      }),
      { mode: 0o600 },
    );
    expect(isProcLockBusy('git', '/repo/skew', { cacheDir, now })).toBe(true);

    // 2. Wildly future leaseUntil (> maxOrphanLeaseMs + 60_000) -> not busy / reclaimable
    fs.writeFileSync(
      lockPath,
      JSON.stringify({
        token: 'huge-lease-skew',
        workerPid: process.pid,
        startedAt: now,
        leaseUntil: now + 500_000,
        childPids: [],
      }),
      { mode: 0o600 },
    );
    expect(isProcLockBusy('git', '/repo/skew', { cacheDir, now, maxOrphanLeaseMs: 120_000 })).toBe(
      false,
    );

    // 3. Wildly future startedAt (> 60_000 ahead) -> reclaimable even with live childPid
    fs.writeFileSync(
      lockPath,
      JSON.stringify({
        token: 'huge-start-skew',
        workerPid: process.pid,
        startedAt: now + 500_000,
        leaseUntil: now + 515_000,
        childPids: [process.pid],
      }),
      { mode: 0o600 },
    );
    const reclaimed = acquireProcLock('git', '/repo/skew', { cacheDir, now });
    expect(reclaimed.status).toBe('acquired');
    if (reclaimed.status === 'acquired') {
      expect(reclaimed.handle.token).not.toBe('huge-start-skew');
      releaseProcLock(reclaimed.handle);
    }
  });
});
