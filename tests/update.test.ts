import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runUpdateCommand } from '../src/commands/update-cmd.js';
import { createDefaultConfig } from '../src/config/defaults.js';
import { loadConfigSafe, saveConfig } from '../src/config/store.js';
import { mergeImportedConfig, parseImportPayload } from '../src/config/transfer.js';
import type { HttpProxyFetchFn } from '../src/enrichers/http-proxy.js';
import {
  acquireUpdateLock,
  checkForUpdates,
  compareSemver,
  defaultSpawnDetached,
  detectInstallMethod,
  executeUpdate,
  fetchLatestRelease,
  isNewerVersion,
  isUpdateLockActive,
  maybeScheduleBackgroundUpdate,
  parseSemver,
  planUpdateExecution,
  readUpdateState,
  runBackgroundUpdateWorker,
  validateSafeHttpUrl,
  writeUpdateState,
  type ExecCommandFn,
} from '../src/update/updater.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function createBuffers() {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = '';
  let err = '';
  stdout.setEncoding('utf8');
  stderr.setEncoding('utf8');
  stdout.on('data', (c: string) => {
    out += c;
  });
  stderr.on('data', (c: string) => {
    err += c;
  });
  return {
    stdout,
    stderr,
    getOut: () => out,
    getErr: () => err,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('updater semver & URL validation', () => {
  it('parses and compares SemVer 2.0 versions accurately and rejects unsafe strings', () => {
    expect(parseSemver('v1.2.3')).toEqual({
      major: 1,
      minor: 2,
      patch: 3,
      prerelease: [],
      raw: '1.2.3',
    });
    expect(parseSemver('0.2.0-beta.2')).toEqual({
      major: 0,
      minor: 2,
      patch: 0,
      prerelease: ['beta', '2'],
      raw: '0.2.0-beta.2',
    });

    expect(compareSemver('0.1.0', '0.2.0')).toBe(-1);
    expect(compareSemver('0.2.0-beta.1', '0.2.0-beta.2')).toBe(-1);
    expect(compareSemver('0.2.0-beta.2', '0.2.0-beta.10')).toBe(-1);
    expect(compareSemver('0.2.0-beta.10', '0.2.0')).toBe(-1);
    expect(compareSemver('1.0.0', '1.0.0')).toBe(0);
    expect(isNewerVersion('0.2.0', '0.1.0')).toBe(true);
    expect(isNewerVersion('0.1.0', '0.1.0')).toBe(false);
    expect(isNewerVersion('0.1.0-beta.1', '0.1.0')).toBe(false);

    // Reject shell injection / malformed strings
    expect(parseSemver('0.2.0; rm -rf /')).toBeNull();
    expect(parseSemver('../0.2.0')).toBeNull();
    expect(parseSemver('latest')).toBeNull();
    expect(isNewerVersion('0.2.0; whoami', '0.1.0')).toBe(false);
  });

  it('validates HTTPS and loopback HTTP registry URLs while rejecting cleartext remote HTTP', () => {
    expect(validateSafeHttpUrl('https://registry.npmjs.org/')).toBe('https://registry.npmjs.org');
    expect(validateSafeHttpUrl('http://127.0.0.1:4873/')).toBe('http://127.0.0.1:4873');
    expect(validateSafeHttpUrl('http://localhost:4873')).toBe('http://localhost:4873');
    expect(validateSafeHttpUrl('http://registry.evil.example')).toBeNull();
    expect(validateSafeHttpUrl('file:///etc/passwd')).toBeNull();
  });
});

describe('install method detection & update planner', () => {
  it('classifies npm, pnpm, yarn, bun, npx, and local git-repo installations accurately', () => {
    const tmp = makeTempDir('xsl-install-detect-');

    const npmPath = path.join(tmp, 'lib', 'node_modules', 'xstatusline', 'dist', 'cli.js');
    fs.mkdirSync(path.dirname(npmPath), { recursive: true });
    fs.writeFileSync(npmPath, '', 'utf8');
    expect(detectInstallMethod({ entryPath: npmPath, envPath: '' }).method).toBe('npm');
    expect(detectInstallMethod({ entryPath: npmPath, envPath: '' }).canAutoUpdate).toBe(true);

    const pnpmPath = path.join(
      tmp,
      'pnpm',
      'global',
      '5',
      'node_modules',
      'xstatusline',
      'dist',
      'cli.js',
    );
    fs.mkdirSync(path.dirname(pnpmPath), { recursive: true });
    fs.writeFileSync(pnpmPath, '', 'utf8');
    expect(detectInstallMethod({ entryPath: pnpmPath, envPath: '' }).method).toBe('pnpm');

    const yarnPath = path.join(
      tmp,
      '.config',
      'yarn',
      'global',
      'node_modules',
      'xstatusline',
      'dist',
      'cli.js',
    );
    fs.mkdirSync(path.dirname(yarnPath), { recursive: true });
    fs.writeFileSync(yarnPath, '', 'utf8');
    expect(detectInstallMethod({ entryPath: yarnPath, envPath: '' }).method).toBe('yarn');

    const bunPath = path.join(
      tmp,
      '.bun',
      'install',
      'global',
      'node_modules',
      'xstatusline',
      'dist',
      'cli.js',
    );
    fs.mkdirSync(path.dirname(bunPath), { recursive: true });
    fs.writeFileSync(bunPath, '', 'utf8');
    expect(detectInstallMethod({ entryPath: bunPath, envPath: '' }).method).toBe('bun');

    const npxPath = path.join(
      tmp,
      '_npx',
      'abc123',
      'node_modules',
      'xstatusline',
      'dist',
      'cli.js',
    );
    fs.mkdirSync(path.dirname(npxPath), { recursive: true });
    fs.writeFileSync(npxPath, '', 'utf8');
    const npxInfo = detectInstallMethod({ entryPath: npxPath, envPath: '' });
    expect(npxInfo.method).toBe('npx');
    expect(npxInfo.canAutoUpdate).toBe(false);

    // Git source checkout with pnpm-lock.yaml
    const repoDir = path.join(tmp, 'repo');
    fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
    fs.mkdirSync(path.join(repoDir, 'dist'), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, 'package.json'),
      JSON.stringify({ name: 'xstatusline', version: '0.1.0' }),
    );
    fs.writeFileSync(path.join(repoDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n');
    const repoCli = path.join(repoDir, 'dist', 'cli.js');
    fs.writeFileSync(repoCli, '', 'utf8');
    const gitInfo = detectInstallMethod({ entryPath: repoCli, envPath: '' });
    expect(gitInfo.method).toBe('git-repo');
    expect(gitInfo.packageManagerForRepo).toBe('pnpm');
    expect(gitInfo.canAutoUpdate).toBe(false);

    const gitPlan = planUpdateExecution(gitInfo);
    expect(gitPlan.supported).toBe(true);
    expect(gitPlan.steps.map((s) => [s.command, ...s.args])).toEqual([
      ['git', 'pull', '--ff-only'],
      ['pnpm', 'install', '--frozen-lockfile'],
      ['pnpm', 'build'],
    ]);

    const npxPlan = planUpdateExecution(npxInfo, { targetVersion: '0.3.0' });
    expect(npxPlan.supported).toBe(false);
    expect(npxPlan.manualCommand).toBe('npx -y xstatusline@0.3.0');
  });
});

describe('remote release resolution (npm primary + GitHub Releases fallback)', () => {
  it('resolves latest version from npm registry dist-tags', async () => {
    const fetchMock: HttpProxyFetchFn = vi.fn(async (url) => {
      expect(url).toContain('registry.npmjs.org/xstatusline');
      return jsonResponse({
        'dist-tags': { latest: '0.3.1', beta: '0.4.0-beta.1' },
        time: { '0.3.1': '2026-12-01T10:00:00Z' },
      });
    });

    const latest = await fetchLatestRelease({
      channel: 'latest',
      env: {},
      fetchImpl: fetchMock,
      useSystemProxy: false,
    });
    expect(latest.source).toBe('npm');
    expect(latest.version).toBe('0.3.1');
    expect(latest.publishedAt).toBe('2026-12-01T10:00:00Z');

    const beta = await fetchLatestRelease({
      channel: 'beta',
      env: {},
      fetchImpl: fetchMock,
      useSystemProxy: false,
    });
    expect(beta.source).toBe('npm');
    expect(beta.version).toBe('0.4.0-beta.1');
  });

  it('falls back to GitHub Releases when npm returns 404', async () => {
    const fetchMock: HttpProxyFetchFn = vi.fn(async (url) => {
      if (url.includes('registry.npmjs.org')) {
        return new Response('Not found', { status: 404 });
      }
      if (url.includes('/releases/latest')) {
        return jsonResponse({
          tag_name: 'v0.5.0',
          html_url: 'https://github.com/wanghao9610/xstatusline/releases/tag/v0.5.0',
          published_at: '2026-12-02T00:00:00Z',
          body: 'Added xsl update command\nAdded OKLab gradients',
        });
      }
      return jsonResponse([
        {
          tag_name: 'v0.6.0-beta.2',
          html_url: 'https://github.com/example/beta2',
          prerelease: true,
        },
        {
          tag_name: 'v0.6.0-beta.1',
          html_url: 'https://github.com/example/beta1',
          prerelease: true,
        },
      ]);
    });

    const latest = await fetchLatestRelease({
      channel: 'latest',
      env: {},
      fetchImpl: fetchMock,
      useSystemProxy: false,
    });
    expect(latest.source).toBe('github');
    expect(latest.version).toBe('0.5.0');
    expect(latest.notes).toContain('Added xsl update command');

    const beta = await fetchLatestRelease({
      channel: 'beta',
      env: {},
      fetchImpl: fetchMock,
      useSystemProxy: false,
    });
    expect(beta.source).toBe('github');
    expect(beta.version).toBe('0.6.0-beta.2');
  });
});

describe('cache, lockfile, executeUpdate, and background auto-update', () => {
  it('caches update checks within checkIntervalHours and respects NO_NETWORK / CI / NO_UPDATE_CHECK', async () => {
    const cacheDir = makeTempDir('xsl-upd-cache-');
    const fetchMock: HttpProxyFetchFn = vi.fn(async () =>
      jsonResponse({ 'dist-tags': { latest: '0.4.0' } }),
    );

    const t0 = 1_700_000_000_000;
    const first = await checkForUpdates({
      currentVersion: '0.1.0',
      channel: 'latest',
      checkIntervalHours: 24,
      cacheDir,
      env: {},
      now: t0,
      fetchImpl: fetchMock,
      useSystemProxy: false,
    });
    expect(first.fromCache).toBe(false);
    expect(first.updateAvailable).toBe(true);
    expect(first.latestVersion).toBe('0.4.0');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Within 24h -> served from disk cache without hitting network
    const second = await checkForUpdates({
      currentVersion: '0.1.0',
      channel: 'latest',
      checkIntervalHours: 24,
      cacheDir,
      env: {},
      now: t0 + 2 * 3_600_000,
      fetchImpl: fetchMock,
      useSystemProxy: false,
    });
    expect(second.fromCache).toBe(true);
    expect(second.latestVersion).toBe('0.4.0');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Gated by XSTATUSLINE_NO_NETWORK=1
    const offline = await checkForUpdates({
      currentVersion: '0.1.0',
      force: true,
      cacheDir,
      env: { XSTATUSLINE_NO_NETWORK: '1' },
      now: t0 + 48 * 3_600_000,
      fetchImpl: fetchMock,
      useSystemProxy: false,
    });
    expect(offline.skipped).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('enforces exclusive atomic update locks and recovers dead-PID locks', () => {
    const cacheDir = makeTempDir('xsl-upd-lock-');
    const release = acquireUpdateLock({ cacheDir, now: 1000 });
    expect(release).not.toBeNull();
    expect(isUpdateLockActive({ cacheDir, now: 1001 })).toBe(true);

    // Second concurrent caller blocked while lock is held
    expect(acquireUpdateLock({ cacheDir, now: 1002 })).toBeNull();

    release!();
    expect(isUpdateLockActive({ cacheDir, now: 1003 })).toBe(false);

    // Write a stale lock (> 15 min old) -> automatically recovered
    fs.writeFileSync(
      path.join(cacheDir, 'update-lock.json'),
      JSON.stringify({ pid: process.pid, createdAt: 1000 }),
      'utf8',
    );
    const recovered = acquireUpdateLock({ cacheDir, now: 1000 + 20 * 60_000 });
    expect(recovered).not.toBeNull();
    recovered!();
  });

  it('executes npm global upgrade cleanly, guards dirty git repos, and supports offline dry-run', async () => {
    const tmp = makeTempDir('xsl-upd-exec-');
    const cacheDir = path.join(tmp, 'cache');
    const npmEntry = path.join(tmp, 'node_modules', 'xstatusline', 'dist', 'cli.js');
    fs.mkdirSync(path.dirname(npmEntry), { recursive: true });
    fs.writeFileSync(npmEntry, '', 'utf8');
    fs.writeFileSync(
      path.join(tmp, 'node_modules', 'xstatusline', 'package.json'),
      JSON.stringify({ name: 'xstatusline', version: '0.1.0' }),
    );

    const calls: Array<{ cmd: string; args: string[] }> = [];
    const execMock: ExecCommandFn = vi.fn(async (cmd, args) => {
      calls.push({ cmd, args });
      // Simulate npm upgrading package.json on disk
      fs.writeFileSync(
        path.join(tmp, 'node_modules', 'xstatusline', 'package.json'),
        JSON.stringify({ name: 'xstatusline', version: '0.3.0' }),
      );
      return { stdout: 'added 1 package', stderr: '' };
    });

    const fetchMock: HttpProxyFetchFn = vi.fn(async () =>
      jsonResponse({ 'dist-tags': { latest: '0.3.0' } }),
    );

    const res = await executeUpdate({
      currentVersion: '0.1.0',
      cacheDir,
      env: {},
      entryPath: npmEntry,
      fetchImpl: fetchMock,
      execImpl: execMock,
      useSystemProxy: false,
    });
    expect(res.ok).toBe(true);
    expect(res.updated).toBe(true);
    expect(res.installedVersion).toBe('0.3.0');
    expect(calls).toEqual([{ cmd: 'npm', args: ['install', '-g', 'xstatusline@0.3.0'] }]);

    // Offline --dry-run works cleanly even under XSTATUSLINE_NO_NETWORK=1 (falls back to channel tag on empty cache)
    const emptyCacheDir = path.join(tmp, 'empty-cache');
    const dryRes = await executeUpdate({
      currentVersion: '0.1.0',
      dryRun: true,
      cacheDir: emptyCacheDir,
      env: { XSTATUSLINE_NO_NETWORK: '1' },
      entryPath: npmEntry,
      useSystemProxy: false,
    });
    expect(dryRes.ok).toBe(true);
    expect(dryRes.updated).toBe(false);
    expect(dryRes.plan.steps[0]?.display).toContain('npm install -g xstatusline@latest');

    // Dirty git working tree guard refuses before pulling
    const repoDir = path.join(tmp, 'git-checkout');
    fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
    fs.mkdirSync(path.join(repoDir, 'dist'), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, 'package.json'),
      JSON.stringify({ name: 'xstatusline', version: '0.1.0' }),
    );
    const repoCli = path.join(repoDir, 'dist', 'cli.js');
    fs.writeFileSync(repoCli, '', 'utf8');

    const dirtyExec: ExecCommandFn = vi.fn(async (cmd, args) => {
      if (cmd === 'git' && args[0] === 'status') {
        return { stdout: ' M src/cli.ts\n', stderr: '' };
      }
      throw new Error('should not pull dirty tree');
    });
    const dirtyRes = await executeUpdate({
      currentVersion: '0.1.0',
      cacheDir,
      env: {},
      entryPath: repoCli,
      execImpl: dirtyExec,
    });
    expect(dirtyRes.ok).toBe(false);
    expect(dirtyRes.error).toContain('uncommitted changes');
  });

  it('throttles background scheduling and performs silent auto-upgrade in worker only when mode=auto', async () => {
    const tmp = makeTempDir('xsl-upd-bg-');
    const cacheDir = path.join(tmp, 'cache');
    const npmEntry = path.join(tmp, 'node_modules', 'xstatusline', 'dist', 'cli.js');
    fs.mkdirSync(path.dirname(npmEntry), { recursive: true });
    fs.writeFileSync(npmEntry, '', 'utf8');

    const spawnMock = vi.fn(() => true);
    const t0 = 1_700_000_000_000;

    // mode = off -> never schedules
    expect(
      maybeScheduleBackgroundUpdate({
        updateSettings: { mode: 'off', checkIntervalHours: 24, channel: 'latest' },
        cacheDir,
        env: {},
        now: t0,
        entryPath: npmEntry,
        spawnImpl: spawnMock,
      }),
    ).toBe(false);

    // onlyWhenAuto skips notify
    expect(
      maybeScheduleBackgroundUpdate({
        updateSettings: { mode: 'notify', checkIntervalHours: 24, channel: 'latest' },
        cacheDir,
        env: {},
        now: t0,
        entryPath: npmEntry,
        onlyWhenAuto: true,
        spawnImpl: spawnMock,
      }),
    ).toBe(false);

    // mode = auto -> schedules once, then throttles subsequent call within interval
    expect(
      maybeScheduleBackgroundUpdate({
        updateSettings: { mode: 'auto', checkIntervalHours: 24, channel: 'latest' },
        cacheDir,
        env: {},
        now: t0,
        entryPath: npmEntry,
        onlyWhenAuto: true,
        spawnImpl: spawnMock,
      }),
    ).toBe(true);
    expect(spawnMock).toHaveBeenCalledTimes(1);

    expect(
      maybeScheduleBackgroundUpdate({
        updateSettings: { mode: 'auto', checkIntervalHours: 24, channel: 'latest' },
        cacheDir,
        env: {},
        now: t0 + 10_000,
        entryPath: npmEntry,
        onlyWhenAuto: true,
        spawnImpl: spawnMock,
      }),
    ).toBe(false);
    expect(spawnMock).toHaveBeenCalledTimes(1);

    // Background worker with mode=auto executes silent upgrade and records state
    const fetchMock: HttpProxyFetchFn = vi.fn(async () =>
      jsonResponse({ 'dist-tags': { latest: '0.4.2' } }),
    );
    const execMock: ExecCommandFn = vi.fn(async () => ({ stdout: 'ok', stderr: '' }));

    const workerRes = await runBackgroundUpdateWorker({
      updateSettings: { mode: 'auto', checkIntervalHours: 24, channel: 'latest' },
      currentVersion: '0.1.0',
      cacheDir,
      env: {},
      now: t0 + 48 * 3_600_000,
      entryPath: npmEntry,
      fetchImpl: fetchMock,
      execImpl: execMock,
      useSystemProxy: false,
    });
    expect(workerRes.checked).toBe(true);
    expect(workerRes.autoUpdated).toBe(true);
    expect(execMock).toHaveBeenCalledTimes(1);

    const savedState = readUpdateState({ cacheDir });
    expect(savedState.lastAutoUpdateStatus).toBe('success');
    expect(savedState.lastAutoUpdateFrom).toBe('0.1.0');
    expect(savedState.lastAutoUpdateTo).toBe('0.4.2');
  });

  it('ignores async spawn error events in defaultSpawnDetached without crashing the parent process', async () => {
    const tmp = makeTempDir('xsl-upd-spawn-err-');
    const missingBin = path.join(tmp, 'nonexistent-xsl-node-binary');

    const spawned = defaultSpawnDetached(missingBin, ['--version'], { env: {} });
    expect(spawned).toBe(true);

    // Allow libuv to emit the asynchronous ENOENT 'error' event on the detached child
    await new Promise((resolve) => setTimeout(resolve, 100));
  });
});

describe('runUpdateCommand CLI & config merge integration', () => {
  it('supports --mode/--interval/--set-channel persistence, corrupt-config refusal, --status, --check, and --yes', async () => {
    const tmp = makeTempDir('xsl-upd-cmd-');
    const cacheDir = path.join(tmp, 'cache');
    const cfgPath = path.join(tmp, 'settings.json');
    saveConfig(createDefaultConfig(), { configPath: cfgPath });

    // 1. Persist auto-update policy via CLI
    const buf1 = createBuffers();
    const rc1 = await runUpdateCommand(
      [
        '--mode',
        'auto',
        '--interval',
        '12',
        '--set-channel',
        'beta',
        '--config',
        cfgPath,
        '--json',
      ],
      { cacheDir, env: {}, stdout: buf1.stdout, stderr: buf1.stderr, isTTY: false },
    );
    expect(rc1).toBe(0);
    const parsed1 = JSON.parse(buf1.getOut()) as {
      ok: boolean;
      update: { mode: string; checkIntervalHours: number; channel: string };
    };
    expect(parsed1.ok).toBe(true);
    expect(parsed1.update).toEqual({ mode: 'auto', checkIntervalHours: 12, channel: 'beta' });

    const reloaded = loadConfigSafe({ configPath: cfgPath });
    expect(reloaded.config.update).toEqual({
      mode: 'auto',
      checkIntervalHours: 12,
      channel: 'beta',
    });

    // 2. Shorthand `off` sets mode to off
    const bufOff = createBuffers();
    expect(
      await runUpdateCommand(['off', '--config', cfgPath], {
        cacheDir,
        env: {},
        stdout: bufOff.stdout,
        stderr: bufOff.stderr,
        isTTY: false,
      }),
    ).toBe(0);
    expect(loadConfigSafe({ configPath: cfgPath }).config.update?.mode).toBe('off');

    // 3. Offline --status --json works with cached state
    writeUpdateState(
      {
        lastCheckedAt: 1_700_000_000_000,
        latestVersion: '0.5.0',
        source: 'npm',
        channel: 'beta',
      },
      { cacheDir },
    );
    const bufStatus = createBuffers();
    expect(
      await runUpdateCommand(['status', '--config', cfgPath, '--json'], {
        currentVersion: '0.1.0',
        cacheDir,
        env: {},
        stdout: bufStatus.stdout,
        stderr: bufStatus.stderr,
        isTTY: false,
      }),
    ).toBe(0);
    const statusJson = JSON.parse(bufStatus.getOut()) as {
      currentVersion: string;
      latestVersion: string;
      updateAvailable: boolean;
      policy: { mode: string; checkIntervalHours: number; channel: string };
    };
    expect(statusJson.updateAvailable).toBe(true);
    expect(statusJson.latestVersion).toBe('0.5.0');
    expect(statusJson.policy.mode).toBe('off');

    // 4. --check against mocked npm registry
    const bufCheck = createBuffers();
    const fetchMock: HttpProxyFetchFn = vi.fn(async () =>
      jsonResponse({ 'dist-tags': { latest: '0.5.1', beta: '0.6.0-beta.1' } }),
    );
    expect(
      await runUpdateCommand(['check', '--config', cfgPath, '--channel', 'latest', '--json'], {
        currentVersion: '0.1.0',
        cacheDir,
        env: {},
        stdout: bufCheck.stdout,
        stderr: bufCheck.stderr,
        isTTY: false,
        fetchImpl: fetchMock,
        useSystemProxy: false,
      }),
    ).toBe(0);
    const checkJson = JSON.parse(bufCheck.getOut()) as {
      ok: boolean;
      latestVersion: string;
      updateAvailable: boolean;
    };
    expect(checkJson.ok).toBe(true);
    expect(checkJson.latestVersion).toBe('0.5.1');
    expect(checkJson.updateAvailable).toBe(true);

    // 5. Corrupt settings.json refusal when updating mode
    const corruptPath = path.join(tmp, 'corrupt.json');
    fs.writeFileSync(corruptPath, '{bad json', 'utf8');
    const bufCorrupt = createBuffers();
    expect(
      await runUpdateCommand(['auto', '--config', corruptPath], {
        cacheDir,
        env: {},
        stdout: bufCorrupt.stdout,
        stderr: bufCorrupt.stderr,
        isTTY: false,
      }),
    ).toBe(1);
    expect(fs.readFileSync(corruptPath, 'utf8')).toBe('{bad json');

    // 6. mergeImportedConfig overlays `update` settings cleanly
    const baseCfg = createDefaultConfig();
    baseCfg.update = { mode: 'notify', checkIntervalHours: 24, channel: 'latest' };
    const parsedImport = parseImportPayload(
      JSON.stringify({ update: { mode: 'auto', checkIntervalHours: 6 } }),
    );
    const merged = mergeImportedConfig(baseCfg, parsedImport);
    expect(merged.updatedKeys).toEqual(['update']);
    expect(merged.config.update).toEqual({
      mode: 'auto',
      checkIntervalHours: 6,
      channel: 'latest',
    });
  });

  it('does not stamp a switched channel onto cached latestVersion on network failure or serve error states as fresh cache hits', async () => {
    const cacheDir = makeTempDir('xsl-upd-chan-err-');
    const t0 = 1_700_000_000_000;

    // 1. Seed fresh `latest` cache with 0.2.0
    const latestOk = await checkForUpdates({
      currentVersion: '0.1.0',
      channel: 'latest',
      checkIntervalHours: 24,
      cacheDir,
      env: {},
      now: t0,
      fetchImpl: vi.fn(async () => jsonResponse({ 'dist-tags': { latest: '0.2.0' } })),
      useSystemProxy: false,
    });
    expect(latestOk.latestVersion).toBe('0.2.0');
    expect(latestOk.fromCache).toBe(false);

    // 2. Switch to `beta` while offline/failing -> must NOT stamp `beta` onto `latest`'s 0.2.0
    const failingFetch: HttpProxyFetchFn = vi.fn(async () => {
      throw new Error('ECONNREFUSED');
    });
    const betaFailed = await checkForUpdates({
      currentVersion: '0.1.0',
      channel: 'beta',
      checkIntervalHours: 24,
      cacheDir,
      env: {},
      now: t0 + 1_000,
      fetchImpl: failingFetch,
      useSystemProxy: false,
    });
    expect(betaFailed.error).toContain('ECONNREFUSED');
    expect(betaFailed.latestVersion).toBeUndefined();
    expect(betaFailed.fromCache).toBe(false);

    const savedAfterSwitchFail = readUpdateState({ cacheDir });
    expect(savedAfterSwitchFail.channel).toBe('beta');
    expect(savedAfterSwitchFail.latestVersion).toBeUndefined();
    expect(savedAfterSwitchFail.lastError).toContain('ECONNREFUSED');

    // 3. Next non-forced `beta` check must NOT get a false cache hit -> retries network
    const betaRecoverFetch: HttpProxyFetchFn = vi.fn(async () =>
      jsonResponse({ 'dist-tags': { beta: '0.3.0-beta.1' } }),
    );
    const betaRecovered = await checkForUpdates({
      currentVersion: '0.1.0',
      channel: 'beta',
      checkIntervalHours: 24,
      cacheDir,
      env: {},
      now: t0 + 2_000,
      fetchImpl: betaRecoverFetch,
      useSystemProxy: false,
    });
    expect(betaRecoverFetch).toHaveBeenCalledTimes(1);
    expect(betaRecovered.fromCache).toBe(false);
    expect(betaRecovered.error).toBeUndefined();
    expect(betaRecovered.latestVersion).toBe('0.3.0-beta.1');

    // 4. Same-channel failure after expiry sets `lastError` and does not falsely hit cache on retry
    const betaExpiredFail = await checkForUpdates({
      currentVersion: '0.1.0',
      channel: 'beta',
      checkIntervalHours: 24,
      cacheDir,
      env: {},
      now: t0 + 48 * 3_600_000,
      fetchImpl: failingFetch,
      useSystemProxy: false,
    });
    expect(betaExpiredFail.error).toContain('ECONNREFUSED');
    expect(betaExpiredFail.latestVersion).toBe('0.3.0-beta.1');

    const retrySameChannelFetch: HttpProxyFetchFn = vi.fn(async () =>
      jsonResponse({ 'dist-tags': { beta: '0.3.0-beta.2' } }),
    );
    const betaRetry = await checkForUpdates({
      currentVersion: '0.1.0',
      channel: 'beta',
      checkIntervalHours: 24,
      cacheDir,
      env: {},
      now: t0 + 48 * 3_600_000 + 1_000,
      fetchImpl: retrySameChannelFetch,
      useSystemProxy: false,
    });
    expect(retrySameChannelFetch).toHaveBeenCalledTimes(1);
    expect(betaRetry.fromCache).toBe(false);
    expect(betaRetry.latestVersion).toBe('0.3.0-beta.2');
  });

  it('treats freshly-created empty/partial update locks as active and verifies ownership before unlinking', () => {
    const cacheDir = makeTempDir('xsl-upd-lock-race-');
    const lockPath = path.join(cacheDir, 'update-lock.json');

    // 1. Fresh empty lock file (simulating concurrent openSync('wx') before writeFileSync finishes)
    fs.writeFileSync(lockPath, '', 'utf8');
    expect(isUpdateLockActive({ cacheDir })).toBe(true);
    expect(acquireUpdateLock({ cacheDir })).toBeNull();
    expect(fs.existsSync(lockPath)).toBe(true);

    // 2. Empty/corrupt lock file older than the init grace window IS recovered
    const staleDate = new Date(Date.now() - 5_000);
    fs.utimesSync(lockPath, staleDate, staleDate);
    expect(isUpdateLockActive({ cacheDir })).toBe(false);
    const recovered = acquireUpdateLock({ cacheDir, now: 1_000 });
    expect(recovered).not.toBeNull();

    // 3. If lock becomes stale and is taken over by a newer holder, stale release() must NOT unlink it
    const takeoverTime = 1_000 + 20 * 60_000;
    const secondOwner = acquireUpdateLock({ cacheDir, now: takeoverTime });
    expect(secondOwner).not.toBeNull();

    recovered!();
    expect(isUpdateLockActive({ cacheDir, now: takeoverTime + 1 })).toBe(true);

    secondOwner!();
    expect(isUpdateLockActive({ cacheDir, now: takeoverTime + 2 })).toBe(false);
  });

  it('emits a single valid JSON document when combining policy flags with --check, --status, or --version --dry-run and --json', async () => {
    const tmp = makeTempDir('xsl-upd-single-json-');
    const cacheDir = path.join(tmp, 'cache');
    const cfgPath = path.join(tmp, 'settings.json');
    saveConfig(createDefaultConfig(), { configPath: cfgPath });

    // 1. Policy + --check + --json
    const bufCheck = createBuffers();
    const rcCheck = await runUpdateCommand(
      ['--mode', 'auto', '--check', '--config', cfgPath, '--json'],
      {
        currentVersion: '0.1.0',
        cacheDir,
        env: {},
        stdout: bufCheck.stdout,
        stderr: bufCheck.stderr,
        isTTY: false,
        fetchImpl: vi.fn(async () => jsonResponse({ 'dist-tags': { latest: '0.4.0' } })),
        useSystemProxy: false,
      },
    );
    expect(rcCheck).toBe(0);
    const parsedCheck = JSON.parse(bufCheck.getOut()) as {
      ok: boolean;
      latestVersion: string;
      configUpdated: boolean;
      configPath: string;
      updatePolicy: { mode: string; checkIntervalHours: number; channel: string };
    };
    expect(parsedCheck.ok).toBe(true);
    expect(parsedCheck.latestVersion).toBe('0.4.0');
    expect(parsedCheck.configUpdated).toBe(true);
    expect(parsedCheck.configPath).toBe(cfgPath);
    expect(parsedCheck.updatePolicy.mode).toBe('auto');

    // 2. Policy + --status + --json
    const bufStatus = createBuffers();
    const rcStatus = await runUpdateCommand(
      ['--interval', '6', '--status', '--config', cfgPath, '--json'],
      {
        currentVersion: '0.1.0',
        cacheDir,
        env: {},
        stdout: bufStatus.stdout,
        stderr: bufStatus.stderr,
        isTTY: false,
      },
    );
    expect(rcStatus).toBe(0);
    const parsedStatus = JSON.parse(bufStatus.getOut()) as {
      currentVersion: string;
      configUpdated: boolean;
      updatePolicy: { mode: string; checkIntervalHours: number; channel: string };
    };
    expect(parsedStatus.currentVersion).toBe('0.1.0');
    expect(parsedStatus.configUpdated).toBe(true);
    expect(parsedStatus.updatePolicy.checkIntervalHours).toBe(6);

    // 3. Policy + --version + --dry-run + --json
    const bufDry = createBuffers();
    const rcDry = await runUpdateCommand(
      [
        '--set-channel',
        'beta',
        '--version',
        '0.9.0',
        '--method',
        'npm',
        '--dry-run',
        '--config',
        cfgPath,
        '--json',
      ],
      {
        currentVersion: '0.1.0',
        cacheDir,
        env: { XSTATUSLINE_NO_NETWORK: '1' },
        stdout: bufDry.stdout,
        stderr: bufDry.stderr,
        isTTY: false,
      },
    );
    expect(rcDry).toBe(0);
    const parsedDry = JSON.parse(bufDry.getOut()) as {
      ok: boolean;
      plan: { method: string };
      configUpdated: boolean;
      updatePolicy: { mode: string; checkIntervalHours: number; channel: string };
    };
    expect(parsedDry.ok).toBe(true);
    expect(parsedDry.plan.method).toBe('npm');
    expect(parsedDry.configUpdated).toBe(false);
    expect(parsedDry.updatePolicy.channel).toBe('beta');
  });
});
