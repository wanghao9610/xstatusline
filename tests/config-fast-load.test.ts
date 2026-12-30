import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as configConstants from '../src/config/constants.js';
import { createDefaultConfig } from '../src/config/defaults.js';
import {
  CONFIG_CACHE_NAMESPACE,
  CONFIG_CACHE_TTL_MS,
  MAX_CONFIG_BYTES,
  MAX_IMPORT_BYTES,
  loadConfigHotPathAsync,
  mergeRawWithDefaults,
  readRegularFileBounded,
  resolveConfigForHarness,
  sanitizeUntrustedJsonValue,
  sanitizeUntrustedRecord,
  type ValidatedConfigCacheEntry,
} from '../src/config/fast-load.js';
import * as configSchema from '../src/config/schema.js';
import * as configStore from '../src/config/store.js';
import { APP_VERSION } from '../src/core/version.js';
import { hashCacheKey, readCacheEntry, writeCache } from '../src/enrichers/cache.js';

let tempDir = '';
let cacheDir = '';

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xsl-config-fast-load-'));
  cacheDir = path.join(tempDir, 'cache');
});

afterEach(() => {
  vi.restoreAllMocks();
  if (tempDir && fs.existsSync(tempDir)) {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

function getConfigCacheFilePath(targetPath: string, dir: string = cacheDir): string {
  return path.join(dir, `${CONFIG_CACHE_NAMESPACE}-${hashCacheKey(path.resolve(targetPath))}.json`);
}

function readRawCacheEnvelope(
  targetPath: string,
  dir: string = cacheDir,
): { createdAt: number; expiresAt: number; value: ValidatedConfigCacheEntry } {
  const raw = fs.readFileSync(getConfigCacheFilePath(targetPath, dir), 'utf8');
  return JSON.parse(raw) as {
    createdAt: number;
    expiresAt: number;
    value: ValidatedConfigCacheEntry;
  };
}

describe('zero-zod module boundary and backward-compatible re-exports', () => {
  it('keeps src/config/constants.ts free of zod, schema, store, and json-editor imports', () => {
    const source = fs.readFileSync(path.resolve(process.cwd(), 'src/config/constants.ts'), 'utf8');
    expect(source).not.toMatch(/\bfrom\s+['"](?:zod|\.?\.?\/.*(?:schema|store|json-editor))/);
    expect(source).not.toMatch(/\bimport\s*\(/);
  });

  it('keeps src/config/fast-load.ts free of static runtime imports of zod, schema, store, and json-editor', () => {
    const source = fs.readFileSync(path.resolve(process.cwd(), 'src/config/fast-load.ts'), 'utf8');
    const staticRuntimeImports = Array.from(
      source.matchAll(/^import\s+(?!type\b)[^;]+from\s+['"]([^'"]+)['"];/gm),
      (match) => match[1],
    );
    for (const specifier of staticRuntimeImports) {
      expect(specifier).not.toBe('zod');
      expect(specifier).not.toMatch(/schema\.js$/);
      expect(specifier).not.toMatch(/store\.js$/);
      expect(specifier).not.toMatch(/json-editor\.js$/);
    }
  });

  it('re-exports every moved constant and helper from schema.ts and store.ts identically', () => {
    expect(configSchema.WIDGET_TYPES).toBe(configConstants.WIDGET_TYPES);
    expect(configSchema.COLOR_LEVELS).toBe(configConstants.COLOR_LEVELS);
    expect(configSchema.FLEX_MODES).toBe(configConstants.FLEX_MODES);
    expect(configSchema.TRUNCATE_MODES).toBe(configConstants.TRUNCATE_MODES);
    expect(configSchema.MERGE_MODES).toBe(configConstants.MERGE_MODES);
    expect(configSchema.NUMBER_STYLES).toBe(configConstants.NUMBER_STYLES);
    expect(configSchema.NUMBER_FORMAT_KINDS).toBe(configConstants.NUMBER_FORMAT_KINDS);
    expect(configSchema.COST_CURRENCIES).toBe(configConstants.COST_CURRENCIES);
    expect(configSchema.PADDING_SIDES).toBe(configConstants.PADDING_SIDES);
    expect(configSchema.UPDATE_MODES).toBe(configConstants.UPDATE_MODES);
    expect(configSchema.UPDATE_CHANNELS).toBe(configConstants.UPDATE_CHANNELS);
    expect(configSchema.DEFAULT_UPDATE_SETTINGS).toBe(configConstants.DEFAULT_UPDATE_SETTINGS);
    expect(configSchema.GIT_UNTRACKED_MODES).toBe(configConstants.GIT_UNTRACKED_MODES);
    expect(configSchema.colorLevelToNumber).toBe(configConstants.colorLevelToNumber);
    expect(configSchema.numberToColorLevel).toBe(configConstants.numberToColorLevel);
    expect(configSchema.normalizeMergeMode).toBe(configConstants.normalizeMergeMode);
    expect(configSchema.resolveUpdateSettings).toBe(configConstants.resolveUpdateSettings);

    expect(configStore.MAX_CONFIG_BYTES).toBe(MAX_CONFIG_BYTES);
    expect(configStore.MAX_IMPORT_BYTES).toBe(MAX_IMPORT_BYTES);
    expect(configStore.readRegularFileBounded).toBe(readRegularFileBounded);
    expect(configStore.sanitizeUntrustedJsonValue).toBe(sanitizeUntrustedJsonValue);
    expect(configStore.sanitizeUntrustedRecord).toBe(sanitizeUntrustedRecord);
    expect(configStore.mergeRawWithDefaults).toBe(mergeRawWithDefaults);
    expect(configStore.resolveConfigForHarness).toBe(resolveConfigForHarness);
  });
});

describe('loadConfigHotPathAsync zero-zod execution', () => {
  it('returns default config on missing file without loading zod or store.js', async () => {
    const missingPath = path.join(tempDir, 'does-not-exist.json');

    vi.resetModules();
    vi.doMock('zod', () => {
      throw new Error('zod must not be loaded when config is missing');
    });
    vi.doMock('../src/config/schema.js', () => {
      throw new Error('schema.js must not be loaded when config is missing');
    });
    vi.doMock('../src/config/store.js', () => {
      throw new Error('store.js must not be loaded when config is missing');
    });
    vi.doMock('../src/installers/json-editor.js', () => {
      throw new Error('json-editor.js must not be loaded when config is missing');
    });

    try {
      const freshFastLoad = await import('../src/config/fast-load.js');
      const freshConstants = await import('../src/config/constants.js');
      const result = await freshFastLoad.loadConfigHotPathAsync({
        configPath: missingPath,
        cacheDir,
      });

      expect(result).toEqual({
        config: createDefaultConfig(),
        path: path.resolve(missingPath),
        exists: false,
        hasError: false,
        warnings: [],
      });
      expect(fs.existsSync(getConfigCacheFilePath(missingPath))).toBe(false);

      // Pure helpers also run without zod/store.js
      expect(freshConstants.colorLevelToNumber('truecolor')).toBe(3);
      expect(freshConstants.numberToColorLevel(2)).toBe('256');
      expect(freshConstants.normalizeMergeMode(true)).toBe('merge');
      expect(freshConstants.resolveUpdateSettings(undefined)).toEqual({
        mode: 'notify',
        checkIntervalHours: 24,
        channel: 'latest',
      });
      expect(freshFastLoad.resolveConfigForHarness(result.config, 'codex').maxLines).toBe(1);
    } finally {
      vi.doUnmock('zod');
      vi.doUnmock('../src/config/schema.js');
      vi.doUnmock('../src/config/store.js');
      vi.doUnmock('../src/installers/json-editor.js');
    }
  });

  it('hits warm cache without importing zod or store.js', async () => {
    const configPath = path.join(tempDir, 'settings.json');
    const custom = createDefaultConfig();
    custom.theme = 'tokyo-night';
    custom.globalBold = true;
    fs.writeFileSync(configPath, `${JSON.stringify(custom, null, 2)}\n`, 'utf8');

    // Cold load populates cache via dynamic import of store.js
    const cold = await loadConfigHotPathAsync({ configPath, cacheDir, now: 1_700_000_000_000 });
    expect(cold.exists).toBe(true);
    expect(cold.hasError).toBe(false);
    expect(cold.warnings).toEqual([]);
    expect(cold.config.theme).toBe('tokyo-night');
    expect(cold.config.globalBold).toBe(true);

    const cacheFile = getConfigCacheFilePath(configPath);
    expect(fs.existsSync(cacheFile)).toBe(true);
    const envelope = readRawCacheEnvelope(configPath);
    expect(envelope.value.v).toBe(1);
    expect(envelope.value.appVersion).toBe(APP_VERSION);
    expect(envelope.value.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(envelope.value.config.theme).toBe('tokyo-night');

    // Warm load in an isolated module graph where zod/schema/store/json-editor throw if loaded
    vi.resetModules();
    vi.doMock('zod', () => {
      throw new Error('zod must not be loaded on warm cache hit');
    });
    vi.doMock('../src/config/schema.js', () => {
      throw new Error('schema.js must not be loaded on warm cache hit');
    });
    vi.doMock('../src/config/store.js', () => {
      throw new Error('store.js must not be loaded on warm cache hit');
    });
    vi.doMock('../src/installers/json-editor.js', () => {
      throw new Error('json-editor.js must not be loaded on warm cache hit');
    });

    try {
      const freshFastLoad = await import('../src/config/fast-load.js');
      const warm = await freshFastLoad.loadConfigHotPathAsync({
        configPath,
        cacheDir,
        now: 1_700_000_001_000,
      });
      expect(warm).toEqual(cold);
    } finally {
      vi.doUnmock('zod');
      vi.doUnmock('../src/config/schema.js');
      vi.doUnmock('../src/config/store.js');
      vi.doUnmock('../src/installers/json-editor.js');
    }
  });

  it('handles directory, oversized, and FIFO read errors identically to loadConfigSafe without loading zod or caching', async () => {
    const dirPath = path.join(tempDir, 'config-dir');
    fs.mkdirSync(dirPath);

    const hugePath = path.join(tempDir, 'huge-settings.json');
    fs.writeFileSync(hugePath, `{"pad":"${'x'.repeat(MAX_CONFIG_BYTES)}"}`, 'utf8');

    const fifoPath = path.join(tempDir, 'fifo-settings.json');
    if (process.platform !== 'win32') {
      execFileSync('mkfifo', [fifoPath]);
    }

    const expectedDir = configStore.loadConfigSafe({ configPath: dirPath });
    const expectedHuge = configStore.loadConfigSafe({ configPath: hugePath });
    const expectedFifo =
      process.platform !== 'win32' ? configStore.loadConfigSafe({ configPath: fifoPath }) : null;

    vi.resetModules();
    vi.doMock('zod', () => {
      throw new Error('zod must not be loaded on file read errors');
    });
    vi.doMock('../src/config/store.js', () => {
      throw new Error('store.js must not be loaded on file read errors');
    });

    try {
      const freshFastLoad = await import('../src/config/fast-load.js');

      const actualDir = await freshFastLoad.loadConfigHotPathAsync({
        configPath: dirPath,
        cacheDir,
      });
      expect(actualDir).toEqual(expectedDir);
      expect(actualDir.hasError).toBe(true);
      expect(fs.existsSync(getConfigCacheFilePath(dirPath))).toBe(false);

      const actualHuge = await freshFastLoad.loadConfigHotPathAsync({
        configPath: hugePath,
        cacheDir,
      });
      expect(actualHuge).toEqual(expectedHuge);
      expect(actualHuge.hasError).toBe(true);
      expect(fs.existsSync(getConfigCacheFilePath(hugePath))).toBe(false);

      if (expectedFifo) {
        const actualFifo = await freshFastLoad.loadConfigHotPathAsync({
          configPath: fifoPath,
          cacheDir,
        });
        expect(actualFifo).toEqual(expectedFifo);
        expect(actualFifo.hasError).toBe(true);
        expect(fs.existsSync(getConfigCacheFilePath(fifoPath))).toBe(false);
      }
    } finally {
      vi.doUnmock('zod');
      vi.doUnmock('../src/config/store.js');
    }
  });
});

describe('loadConfigHotPathAsync cache invalidation', () => {
  it('invalidates cache on content (sha256) change even when size, mtimeMs, and ino stay identical', async () => {
    const configPath = path.join(tempDir, 'settings.json');
    const cfgA = createDefaultConfig();
    cfgA.theme = 'dracula'; // 7 chars
    const cfgB = createDefaultConfig();
    cfgB.theme = 'gruvbox'; // 7 chars — identical byte length

    const textA = `${JSON.stringify(cfgA, null, 2)}\n`;
    const textB = `${JSON.stringify(cfgB, null, 2)}\n`;
    expect(Buffer.byteLength(textA, 'utf8')).toBe(Buffer.byteLength(textB, 'utf8'));

    const pinned = new Date(1_700_000_000_000);
    fs.writeFileSync(configPath, textA, 'utf8');
    fs.utimesSync(configPath, pinned, pinned);
    const statBefore = fs.statSync(configPath);

    const first = await loadConfigHotPathAsync({ configPath, cacheDir });
    expect(first.config.theme).toBe('dracula');

    // Overwrite in place (same ino, same size) and pin exact original mtimeMs
    fs.writeFileSync(configPath, textB, 'utf8');
    fs.utimesSync(configPath, pinned, pinned);
    const statAfter = fs.statSync(configPath);
    expect(statAfter.size).toBe(statBefore.size);
    expect(statAfter.ino).toBe(statBefore.ino);
    expect(statAfter.mtimeMs).toBe(statBefore.mtimeMs);

    const second = await loadConfigHotPathAsync({ configPath, cacheDir });
    expect(second.hasError).toBe(false);
    expect(second.config.theme).toBe('gruvbox');
    expect(readRawCacheEnvelope(configPath).value.config.theme).toBe('gruvbox');
  });

  it('invalidates cache on mtimeMs change', async () => {
    const configPath = path.join(tempDir, 'settings.json');
    const cfg = createDefaultConfig();
    cfg.theme = 'nord';
    fs.writeFileSync(configPath, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');

    await loadConfigHotPathAsync({ configPath, cacheDir });
    const envelope = readRawCacheEnvelope(configPath);
    const beforeMtime = envelope.value.mtimeMs;

    // Put a sentinel theme in cache and verify warm hit serves sentinel before mtime changes
    writeCache(
      CONFIG_CACHE_NAMESPACE,
      path.resolve(configPath),
      { ...envelope.value, config: { ...envelope.value.config, theme: 'default' } },
      CONFIG_CACHE_TTL_MS,
      { cacheDir },
    );
    expect((await loadConfigHotPathAsync({ configPath, cacheDir })).config.theme).toBe('default');

    // Bump mtime by +5 seconds without modifying file content
    const bumped = new Date(Math.trunc(beforeMtime) + 5_000);
    fs.utimesSync(configPath, bumped, bumped);

    const reloaded = await loadConfigHotPathAsync({ configPath, cacheDir });
    expect(reloaded.hasError).toBe(false);
    expect(reloaded.config.theme).toBe('nord');
    expect(readRawCacheEnvelope(configPath).value.mtimeMs).not.toBe(beforeMtime);
    expect(readRawCacheEnvelope(configPath).value.config.theme).toBe('nord');
  });

  it('invalidates cache on size change', async () => {
    const configPath = path.join(tempDir, 'settings.json');
    const cfg = createDefaultConfig();
    cfg.theme = 'monokai';
    fs.writeFileSync(configPath, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');

    await loadConfigHotPathAsync({ configPath, cacheDir });
    const envelope = readRawCacheEnvelope(configPath);
    const beforeSize = envelope.value.size;

    // Sentinel in cache confirms hit before size changes
    writeCache(
      CONFIG_CACHE_NAMESPACE,
      path.resolve(configPath),
      { ...envelope.value, config: { ...envelope.value.config, theme: 'default' } },
      CONFIG_CACHE_TTL_MS,
      { cacheDir },
    );
    expect((await loadConfigHotPathAsync({ configPath, cacheDir })).config.theme).toBe('default');

    // Append trailing whitespace so JSON parses identically but byte size changes
    fs.appendFileSync(configPath, '   \n', 'utf8');

    const reloaded = await loadConfigHotPathAsync({ configPath, cacheDir });
    expect(reloaded.hasError).toBe(false);
    expect(reloaded.config.theme).toBe('monokai');
    expect(readRawCacheEnvelope(configPath).value.size).toBe(beforeSize + 4);
    expect(readRawCacheEnvelope(configPath).value.config.theme).toBe('monokai');
  });

  it('invalidates cache on ino change', async () => {
    const configPath = path.join(tempDir, 'settings.json');
    const cfg = createDefaultConfig();
    cfg.theme = 'solarized';
    const raw = `${JSON.stringify(cfg, null, 2)}\n`;
    fs.writeFileSync(configPath, raw, 'utf8');

    await loadConfigHotPathAsync({ configPath, cacheDir });
    const envelope = readRawCacheEnvelope(configPath);

    // Tamper cached ino + sentinel theme while keeping every other field identical
    writeCache(
      CONFIG_CACHE_NAMESPACE,
      path.resolve(configPath),
      {
        ...envelope.value,
        ino: envelope.value.ino + 999,
        config: { ...envelope.value.config, theme: 'default' },
      },
      CONFIG_CACHE_TTL_MS,
      { cacheDir },
    );

    const reloaded = await loadConfigHotPathAsync({ configPath, cacheDir });
    expect(reloaded.hasError).toBe(false);
    expect(reloaded.config.theme).toBe('solarized');
    expect(readRawCacheEnvelope(configPath).value.ino).toBe(fs.statSync(configPath).ino);
    expect(readRawCacheEnvelope(configPath).value.config.theme).toBe('solarized');
  });

  it('invalidates cache on appVersion, cache schema version mismatch, or malformed cache entry', async () => {
    const configPath = path.join(tempDir, 'settings.json');
    const cfg = createDefaultConfig();
    cfg.theme = 'one-dark';
    fs.writeFileSync(configPath, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');

    await loadConfigHotPathAsync({ configPath, cacheDir });
    const envelope = readRawCacheEnvelope(configPath);

    // 1. appVersion mismatch
    writeCache(
      CONFIG_CACHE_NAMESPACE,
      path.resolve(configPath),
      {
        ...envelope.value,
        appVersion: '0.0.1-stale',
        config: { ...envelope.value.config, theme: 'default' },
      },
      CONFIG_CACHE_TTL_MS,
      { cacheDir },
    );

    const afterVersionBump = await loadConfigHotPathAsync({ configPath, cacheDir });
    expect(afterVersionBump.config.theme).toBe('one-dark');
    expect(readRawCacheEnvelope(configPath).value.appVersion).toBe(APP_VERSION);

    // 2. cache entry version `v` mismatch
    writeCache(
      CONFIG_CACHE_NAMESPACE,
      path.resolve(configPath),
      {
        ...envelope.value,
        v: 99,
        config: { ...envelope.value.config, theme: 'default' },
      },
      CONFIG_CACHE_TTL_MS,
      { cacheDir },
    );

    const afterSchemaBump = await loadConfigHotPathAsync({ configPath, cacheDir });
    expect(afterSchemaBump.config.theme).toBe('one-dark');
    expect(readRawCacheEnvelope(configPath).value.v).toBe(1);

    // 3. corrupt JSON in cache file recovers cleanly
    fs.writeFileSync(getConfigCacheFilePath(configPath), '{ corrupt cache', 'utf8');
    const afterCorruptCache = await loadConfigHotPathAsync({ configPath, cacheDir });
    expect(afterCorruptCache.hasError).toBe(false);
    expect(afterCorruptCache.config.theme).toBe('one-dark');
    expect(readRawCacheEnvelope(configPath).value.config.theme).toBe('one-dark');
  });

  it('invalidates cache when TTL expires', async () => {
    const configPath = path.join(tempDir, 'settings.json');
    const cfg = createDefaultConfig();
    cfg.theme = 'nord-aurora';
    fs.writeFileSync(configPath, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');

    const t0 = 1_700_000_000_000;
    await loadConfigHotPathAsync({ configPath, cacheDir, now: t0 });
    const envelope = readRawCacheEnvelope(configPath);

    // Inject sentinel theme at timestamp t0
    writeCache(
      CONFIG_CACHE_NAMESPACE,
      path.resolve(configPath),
      { ...envelope.value, config: { ...envelope.value.config, theme: 'default' } },
      CONFIG_CACHE_TTL_MS,
      { cacheDir, now: t0 },
    );

    // Within 30-day TTL -> cache hit (returns sentinel)
    const warmHit = await loadConfigHotPathAsync({ configPath, cacheDir, now: t0 + 1000 });
    expect(warmHit.config.theme).toBe('default');

    // Beyond 30-day TTL -> cache miss + refresh from disk
    const expiredReload = await loadConfigHotPathAsync({
      configPath,
      cacheDir,
      now: t0 + CONFIG_CACHE_TTL_MS + 1,
    });
    expect(expiredReload.config.theme).toBe('nord-aurora');
    const refreshed = readCacheEntry<ValidatedConfigCacheEntry>(
      CONFIG_CACHE_NAMESPACE,
      path.resolve(configPath),
      CONFIG_CACHE_TTL_MS,
      { cacheDir, now: t0 + CONFIG_CACHE_TTL_MS + 10 },
    );
    expect(refreshed?.createdAt).toBe(t0 + CONFIG_CACHE_TTL_MS + 1);
    expect(refreshed?.value.config.theme).toBe('nord-aurora');
  });

  it('invalidates cache on saveConfig() (including symlinks) and prevents stale reads even within the same millisecond', async () => {
    const configPath = path.join(tempDir, 'settings.json');
    const cfg1 = createDefaultConfig();
    cfg1.theme = 'dracula';
    configStore.saveConfig(cfg1, { configPath, cacheDir });

    // Warm the cache
    const first = await loadConfigHotPathAsync({ configPath, cacheDir });
    expect(first.config.theme).toBe('dracula');
    expect(fs.existsSync(getConfigCacheFilePath(configPath))).toBe(true);

    // saveConfig with explicit cacheDir deletes the cached entry immediately
    const cfg2 = createDefaultConfig();
    cfg2.theme = 'gruvbox';
    configStore.saveConfig(cfg2, { configPath, cacheDir });
    expect(fs.existsSync(getConfigCacheFilePath(configPath))).toBe(false);

    const second = await loadConfigHotPathAsync({ configPath, cacheDir });
    expect(second.config.theme).toBe('gruvbox');
    expect(fs.existsSync(getConfigCacheFilePath(configPath))).toBe(true);

    // Even when a caller calls saveConfig WITHOUT cacheDir (and even if mtimeMs matches),
    // sha256/ino still prevent any stale hit!
    const pinned = new Date(1_700_000_000_000);
    fs.utimesSync(configPath, pinned, pinned);
    await loadConfigHotPathAsync({ configPath, cacheDir });

    const cfg3 = createDefaultConfig();
    cfg3.theme = 'minimal'; // also 7 chars
    configStore.saveConfig(cfg3, { configPath });
    fs.utimesSync(configPath, pinned, pinned);

    const third = await loadConfigHotPathAsync({ configPath, cacheDir });
    expect(third.config.theme).toBe('minimal');

    // Symlinked config path invalidates both symlink and realpath cache keys
    if (process.platform !== 'win32') {
      const linkPath = path.join(tempDir, 'linked-settings.json');
      fs.symlinkSync(configPath, linkPath);
      await loadConfigHotPathAsync({ configPath: linkPath, cacheDir });
      await loadConfigHotPathAsync({ configPath, cacheDir });
      expect(fs.existsSync(getConfigCacheFilePath(linkPath))).toBe(true);
      expect(fs.existsSync(getConfigCacheFilePath(configPath))).toBe(true);

      const cfg4 = createDefaultConfig();
      cfg4.theme = 'tokyo-night';
      configStore.saveConfig(cfg4, { configPath: linkPath, cacheDir });
      expect(fs.lstatSync(linkPath).isSymbolicLink()).toBe(true);
      expect(fs.existsSync(getConfigCacheFilePath(linkPath))).toBe(false);
      expect(fs.existsSync(getConfigCacheFilePath(configPath))).toBe(false);

      const fourth = await loadConfigHotPathAsync({ configPath: linkPath, cacheDir });
      expect(fourth.config.theme).toBe('tokyo-night');
    }
  });
});

describe('loadConfigHotPathAsync error handling and loadConfigSafe compatibility', () => {
  it('returns hasError + warnings for invalid JSON, non-object JSON, and invalid schema without caching', async () => {
    const badJsonPath = path.join(tempDir, 'bad-json.json');
    fs.writeFileSync(badJsonPath, '{ broken json', 'utf8');
    const badJsonFast = await loadConfigHotPathAsync({ configPath: badJsonPath, cacheDir });
    const badJsonSafe = configStore.loadConfigSafe({ configPath: badJsonPath });
    expect(badJsonFast).toEqual(badJsonSafe);
    expect(badJsonFast.hasError).toBe(true);
    expect(badJsonFast.warnings[0]).toMatch(/Invalid JSON/);
    expect(fs.existsSync(getConfigCacheFilePath(badJsonPath))).toBe(false);

    const nonObjectPath = path.join(tempDir, 'array.json');
    fs.writeFileSync(nonObjectPath, '[1, 2, 3]', 'utf8');
    const nonObjFast = await loadConfigHotPathAsync({ configPath: nonObjectPath, cacheDir });
    const nonObjSafe = configStore.loadConfigSafe({ configPath: nonObjectPath });
    expect(nonObjFast).toEqual(nonObjSafe);
    expect(nonObjFast.hasError).toBe(true);
    expect(nonObjFast.warnings[0]).toMatch(/Expected a JSON object/);
    expect(fs.existsSync(getConfigCacheFilePath(nonObjectPath))).toBe(false);

    const badSchemaPath = path.join(tempDir, 'bad-schema.json');
    fs.writeFileSync(
      badSchemaPath,
      JSON.stringify({ version: 1, theme: 'not-a-valid-theme' }),
      'utf8',
    );
    const badSchemaFast = await loadConfigHotPathAsync({ configPath: badSchemaPath, cacheDir });
    const badSchemaSafe = configStore.loadConfigSafe({ configPath: badSchemaPath });
    expect(badSchemaFast).toEqual(badSchemaSafe);
    expect(badSchemaFast.hasError).toBe(true);
    expect(badSchemaFast.warnings[0]).toMatch(/Invalid config schema/);
    expect(fs.existsSync(getConfigCacheFilePath(badSchemaPath))).toBe(false);
  });

  it('never serves a stale cached config after the on-disk config becomes corrupt', async () => {
    const configPath = path.join(tempDir, 'settings.json');
    const valid = createDefaultConfig();
    valid.theme = 'tokyo-night';
    fs.writeFileSync(configPath, `${JSON.stringify(valid, null, 2)}\n`, 'utf8');

    const ok = await loadConfigHotPathAsync({ configPath, cacheDir });
    expect(ok.hasError).toBe(false);
    expect(ok.config.theme).toBe('tokyo-night');

    // Corrupt the file on disk
    fs.writeFileSync(configPath, '{ invalid', 'utf8');
    const broken = await loadConfigHotPathAsync({ configPath, cacheDir });
    expect(broken.exists).toBe(true);
    expect(broken.hasError).toBe(true);
    expect(broken.warnings[0]).toMatch(/Invalid JSON/);
    expect(broken.config).toEqual(createDefaultConfig());
  });

  it('succeeds gracefully when cache directory is unwritable', async () => {
    const configPath = path.join(tempDir, 'settings.json');
    const cfg = createDefaultConfig();
    cfg.theme = 'nord';
    fs.writeFileSync(configPath, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');

    // Pass a regular file path as cacheDir so cache read/write fail non-fatally
    const blockingFile = path.join(tempDir, 'not-a-dir');
    fs.writeFileSync(blockingFile, 'occupied', 'utf8');

    const loaded = await loadConfigHotPathAsync({ configPath, cacheDir: blockingFile });
    expect(loaded.exists).toBe(true);
    expect(loaded.hasError).toBe(false);
    expect(loaded.config.theme).toBe('nord');
  });

  it('matches loadConfigSafe path resolution via XSTATUSLINE_CONFIG and XDG_CONFIG_HOME / XDG_CACHE_HOME', async () => {
    const xdgConfig = path.join(tempDir, 'xdg-config');
    const xdgCache = path.join(tempDir, 'xdg-cache');
    const target = path.join(xdgConfig, 'xstatusline', 'settings.json');
    fs.mkdirSync(path.dirname(target), { recursive: true });

    const cfg = createDefaultConfig();
    cfg.theme = 'gruvbox';
    cfg.overrides = {};
    fs.writeFileSync(target, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: tempDir,
      XDG_CONFIG_HOME: xdgConfig,
      XDG_CACHE_HOME: xdgCache,
    };

    const hotLoaded = await loadConfigHotPathAsync({ env });
    const safeLoaded = configStore.loadConfigSafe({ env });
    expect(hotLoaded).toEqual(safeLoaded);
    expect(hotLoaded.config.overrides).toEqual({});

    // Cache file should be isolated inside XDG_CACHE_HOME/xstatusline
    expect(fs.existsSync(getConfigCacheFilePath(target, path.join(xdgCache, 'xstatusline')))).toBe(
      true,
    );

    // saveConfig with same env invalidates the isolated cache entry
    cfg.theme = 'dracula';
    configStore.saveConfig(cfg, { env });
    expect(fs.existsSync(getConfigCacheFilePath(target, path.join(xdgCache, 'xstatusline')))).toBe(
      false,
    );
  });
});
