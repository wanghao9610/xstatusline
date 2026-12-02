import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { promoteStagedBuild } from '../tsup.config.js';

const execFileAsync = promisify(execFile);

let workDir = '';

beforeEach(() => {
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xsl-atomic-build-'));
});

afterEach(() => {
  if (workDir && fs.existsSync(workDir)) {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

describe('promoteStagedBuild (zero-downtime dist swap)', () => {
  it('promotes chunks before cli.js, sets executable mode, and prunes obsolete files and empty dirs', async () => {
    const targetDir = path.join(workDir, 'dist');
    const stagingDir = path.join(workDir, '.dist-staging-test');

    // Seed Build A in dist/ (ESM package root so Node resolves relative imports)
    fs.writeFileSync(path.join(workDir, 'package.json'), '{"type":"module"}\n', 'utf8');
    fs.mkdirSync(path.join(targetDir, 'obsolete-dir'), { recursive: true });
    fs.writeFileSync(
      path.join(targetDir, 'cli.js'),
      "#!/usr/bin/env node\nimport { v } from './chunk-old.js';\nconsole.log(v);\n",
      'utf8',
    );
    fs.writeFileSync(path.join(targetDir, 'chunk-old.js'), "export const v = 'build-a';\n", 'utf8');
    fs.writeFileSync(path.join(targetDir, 'obsolete-dir', 'stale.js'), 'export {};\n', 'utf8');

    // Seed Build B in staging/
    fs.mkdirSync(stagingDir, { recursive: true });
    fs.writeFileSync(
      path.join(stagingDir, 'cli.js'),
      "#!/usr/bin/env node\nimport { v } from './chunk-new.js';\nconsole.log(v);\n",
      'utf8',
    );
    fs.writeFileSync(
      path.join(stagingDir, 'chunk-new.js'),
      "export const v = 'build-b';\n",
      'utf8',
    );

    const result = await promoteStagedBuild(stagingDir, targetDir, {
      entryFiles: ['cli.js'],
      pruneGraceMs: 20,
    });

    expect(result.promotedFiles).toEqual(['chunk-new.js', 'cli.js']);
    expect(result.prunedFiles).toEqual(['chunk-old.js', 'obsolete-dir/stale.js']);
    expect(fs.existsSync(path.join(targetDir, 'chunk-old.js'))).toBe(false);
    expect(fs.existsSync(path.join(targetDir, 'obsolete-dir'))).toBe(false);

    const cliPath = path.join(targetDir, 'cli.js');
    if (process.platform !== 'win32') {
      const mode = fs.statSync(cliPath).mode;
      expect(mode & 0o111).not.toBe(0);

      // Verify executing via a global-bin-style symlink works directly.
      const binLink = path.join(workDir, 'xstatusline');
      fs.symlinkSync(cliPath, binLink);
      const { stdout: linkStdout } = await execFileAsync(binLink, []);
      expect(linkStdout.trim()).toBe('build-b');
    }

    const { stdout } = await execFileAsync(process.execPath, [cliPath]);
    expect(stdout.trim()).toBe('build-b');
  });

  it('keeps previous chunks readable during pruneGraceMs after cli.js is swapped', async () => {
    const targetDir = path.join(workDir, 'dist');
    const stagingDir = path.join(workDir, '.dist-staging-grace');

    fs.mkdirSync(targetDir, { recursive: true });
    fs.writeFileSync(path.join(targetDir, 'cli.js'), "console.log('a');\n", 'utf8');
    fs.writeFileSync(path.join(targetDir, 'chunk-old.js'), 'export const old = 1;\n', 'utf8');

    fs.mkdirSync(stagingDir, { recursive: true });
    fs.writeFileSync(path.join(stagingDir, 'cli.js'), "console.log('b');\n", 'utf8');
    fs.writeFileSync(path.join(stagingDir, 'chunk-new.js'), 'export const next = 2;\n', 'utf8');

    const promotePromise = promoteStagedBuild(stagingDir, targetDir, {
      entryFiles: ['cli.js'],
      pruneGraceMs: 120,
    });

    await new Promise<void>((resolve) => {
      setTimeout(resolve, 25);
    });

    // Mid-grace-window: Build B is live AND Build A's chunk is still readable for in-flight readers.
    expect(fs.readFileSync(path.join(targetDir, 'cli.js'), 'utf8')).toContain("'b'");
    expect(fs.existsSync(path.join(targetDir, 'chunk-new.js'))).toBe(true);
    expect(fs.existsSync(path.join(targetDir, 'chunk-old.js'))).toBe(true);

    const result = await promotePromise;
    expect(result.prunedFiles).toEqual(['chunk-old.js']);
    expect(fs.existsSync(path.join(targetDir, 'chunk-old.js'))).toBe(false);
  });

  it('skips pruneGraceMs when targetDir is fresh or filenames are unchanged', async () => {
    const targetDir = path.join(workDir, 'dist');
    const staging1 = path.join(workDir, '.dist-staging-1');
    const staging2 = path.join(workDir, '.dist-staging-2');

    fs.mkdirSync(staging1, { recursive: true });
    fs.writeFileSync(path.join(staging1, 'cli.js'), "console.log('v1');\n", 'utf8');
    fs.writeFileSync(path.join(staging1, 'chunk-same.js'), 'export const x = 1;\n', 'utf8');

    const start1 = Date.now();
    const first = await promoteStagedBuild(staging1, targetDir, {
      entryFiles: ['cli.js'],
      pruneGraceMs: 5_000,
    });
    expect(first.prunedFiles).toEqual([]);
    expect(Date.now() - start1).toBeLessThan(1_000);

    fs.mkdirSync(staging2, { recursive: true });
    fs.writeFileSync(path.join(staging2, 'cli.js'), "console.log('v2');\n", 'utf8');
    fs.writeFileSync(path.join(staging2, 'chunk-same.js'), 'export const x = 1;\n', 'utf8');

    const start2 = Date.now();
    const second = await promoteStagedBuild(staging2, targetDir, {
      entryFiles: ['cli.js'],
      pruneGraceMs: 5_000,
    });
    expect(second.prunedFiles).toEqual([]);
    expect(Date.now() - start2).toBeLessThan(1_000);
    expect(fs.readFileSync(path.join(targetDir, 'cli.js'), 'utf8')).toContain("'v2'");
  });

  it('does not touch targetDir when stagingDir is empty', async () => {
    const targetDir = path.join(workDir, 'dist');
    const stagingDir = path.join(workDir, '.dist-staging-empty');

    fs.mkdirSync(targetDir, { recursive: true });
    fs.mkdirSync(stagingDir, { recursive: true });
    fs.writeFileSync(path.join(targetDir, 'cli.js'), "console.log('keep');\n", 'utf8');

    const result = await promoteStagedBuild(stagingDir, targetDir);
    expect(result).toEqual({ promotedFiles: [], prunedFiles: [] });
    expect(fs.readFileSync(path.join(targetDir, 'cli.js'), 'utf8')).toContain("'keep'");
  });
});
