import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  renameSync,
  statSync,
} from 'node:fs';
import path from 'node:path';
import { defineConfig } from 'tsup';

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as {
  version: string;
};

const DEFAULT_PRUNE_GRACE_MS = 250;

function collectRelativeFiles(rootDir: string, prefix = ''): string[] {
  if (!existsSync(rootDir)) {
    return [];
  }
  const currentDir = prefix ? path.join(rootDir, prefix) : rootDir;
  const entries = readdirSync(currentDir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  const files: string[] = [];

  for (const entry of entries) {
    const rel = prefix ? path.posix.join(prefix, entry.name) : entry.name;
    if (entry.isDirectory()) {
      files.push(...collectRelativeFiles(rootDir, rel));
    } else {
      files.push(rel);
    }
  }

  return files;
}

function pruneEmptySubdirs(rootDir: string, currentDir = rootDir): void {
  if (!existsSync(currentDir)) {
    return;
  }
  for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) {
      continue;
    }
    const childDir = path.join(currentDir, entry.name);
    pruneEmptySubdirs(rootDir, childDir);
    try {
      if (readdirSync(childDir).length === 0) {
        rmdirSync(childDir);
      }
    } catch {
      // Ignore concurrent deletion or non-empty directory races.
    }
  }
}

function atomicReplaceFile(srcPath: string, destPath: string): void {
  try {
    renameSync(srcPath, destPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') {
      throw error;
    }
    const tmpDest = `${destPath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
    const mode = statSync(srcPath).mode;
    copyFileSync(srcPath, tmpDest);
    if (process.platform !== 'win32') {
      chmodSync(tmpDest, mode);
    }
    renameSync(tmpDest, destPath);
    rmSync(srcPath, { force: true });
  }
}

export interface PromoteStagedBuildOptions {
  entryFiles?: readonly string[];
  pruneGraceMs?: number;
}

export interface PromoteStagedBuildResult {
  promotedFiles: string[];
  prunedFiles: string[];
}

/**
 * Promotes a completed staging build into `targetDir` without ever removing
 * `cli.js` or leaving its newly referenced split chunks missing.
 *
 * Order of operations:
 * 1. Atomically move all non-entry chunks/maps into `targetDir` first.
 * 2. Ensure executable bits on entry files (`cli.js`) and atomically rename them
 *    into `targetDir`, replacing the previous entrypoint in a single syscall.
 * 3. If obsolete files remain from a previous build, wait a short grace window
 *    so any in-flight CLI invocation finishes loading previous chunks, then prune.
 */
export async function promoteStagedBuild(
  stagingDir: string,
  targetDir: string,
  options: PromoteStagedBuildOptions = {},
): Promise<PromoteStagedBuildResult> {
  const entrySet = new Set(options.entryFiles ?? ['cli.js']);
  const pruneGraceMs = options.pruneGraceMs ?? DEFAULT_PRUNE_GRACE_MS;

  const stagedFiles = collectRelativeFiles(stagingDir);
  if (stagedFiles.length === 0) {
    return { promotedFiles: [], prunedFiles: [] };
  }

  const existingFiles = collectRelativeFiles(targetDir);
  mkdirSync(targetDir, { recursive: true });

  const stagedSet = new Set(stagedFiles);
  const nonEntryFiles = stagedFiles.filter((rel) => !entrySet.has(rel));
  const entryFiles = stagedFiles.filter((rel) => entrySet.has(rel));

  for (const rel of nonEntryFiles) {
    const srcPath = path.join(stagingDir, rel);
    const destPath = path.join(targetDir, rel);
    mkdirSync(path.dirname(destPath), { recursive: true });
    atomicReplaceFile(srcPath, destPath);
  }

  for (const rel of entryFiles) {
    const srcPath = path.join(stagingDir, rel);
    const destPath = path.join(targetDir, rel);
    mkdirSync(path.dirname(destPath), { recursive: true });
    if (process.platform !== 'win32') {
      chmodSync(srcPath, 0o755);
    }
    atomicReplaceFile(srcPath, destPath);
  }

  const obsoleteFiles = existingFiles.filter((rel) => !stagedSet.has(rel));
  if (obsoleteFiles.length > 0 && pruneGraceMs > 0) {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, pruneGraceMs);
    });
  }

  for (const rel of obsoleteFiles) {
    rmSync(path.join(targetDir, rel), { force: true });
  }
  if (obsoleteFiles.length > 0) {
    pruneEmptySubdirs(targetDir);
  }

  return {
    promotedFiles: stagedFiles,
    prunedFiles: obsoleteFiles,
  };
}

export default defineConfig((cliOptions) => {
  const useAtomicStaging = !cliOptions.outDir;
  const cwd = process.cwd();
  const targetDir = path.resolve(cwd, 'dist');
  const stagingDirName = `.dist-staging-${process.pid}-${randomBytes(4).toString('hex')}`;
  const stagingDir = path.resolve(cwd, stagingDirName);

  const cleanupStaging = (): void => {
    rmSync(stagingDir, { recursive: true, force: true });
  };

  if (useAtomicStaging) {
    process.once('exit', cleanupStaging);
  }

  return {
    entry: {
      cli: 'src/cli.ts',
    },
    outDir: useAtomicStaging ? stagingDirName : cliOptions.outDir,
    format: ['esm'],
    target: 'node20',
    platform: 'node',
    splitting: true,
    sourcemap: process.env.XSTATUSLINE_SOURCEMAP === '1',
    clean: true,
    dts: false,
    shims: false,
    treeshake: true,
    ignoreWatch: useAtomicStaging ? ['dist', 'dist/**', '.dist-staging*'] : undefined,
    define: {
      __APP_VERSION__: JSON.stringify(pkg.version),
    },
    onSuccess: useAtomicStaging
      ? async () => {
          try {
            await promoteStagedBuild(stagingDir, targetDir, {
              entryFiles: ['cli.js'],
            });
          } finally {
            cleanupStaging();
          }
        }
      : undefined,
  };
});
