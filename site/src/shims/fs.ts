function createEnoent(op: string, target?: string): Error & { code: string } {
  const err = new Error(`ENOENT: ${op} not available in browser${target ? ` (${target})` : ''}`) as Error & {
    code: string;
  };
  err.code = 'ENOENT';
  return err;
}

export function existsSync(_target: string): boolean {
  return false;
}

export function lstatSync(target: string): never {
  throw createEnoent('lstat', target);
}

export function statSync(target: string): never {
  throw createEnoent('stat', target);
}

export function fstatSync(_fd: number): never {
  throw createEnoent('fstat');
}

export function openSync(target: string, _flags?: string | number): never {
  throw createEnoent('open', target);
}

export function closeSync(_fd: number): void {
  // no-op in browser
}

export function readSync(): number {
  return 0;
}

export function readFileSync(target: string): never {
  throw createEnoent('readFile', target);
}

export function readdirSync(_target: string): string[] {
  return [];
}

export function mkdirSync(target: string): never {
  throw createEnoent('mkdir', target);
}

export function writeFileSync(target: string): never {
  throw createEnoent('writeFile', target);
}

export function renameSync(oldPath: string): never {
  throw createEnoent('rename', oldPath);
}

export function unlinkSync(_target: string): void {
  // no-op in browser
}

export function chmodSync(_target: string, _mode: number): void {
  // no-op in browser
}

export const promises = {
  async readFile(target: string): Promise<never> {
    throw createEnoent('readFile', target);
  },
  async stat(target: string): Promise<never> {
    throw createEnoent('stat', target);
  },
  async lstat(target: string): Promise<never> {
    throw createEnoent('lstat', target);
  },
  async readdir(): Promise<string[]> {
    return [];
  },
};

const fsShim = {
  existsSync,
  lstatSync,
  statSync,
  fstatSync,
  openSync,
  closeSync,
  readSync,
  readFileSync,
  readdirSync,
  mkdirSync,
  writeFileSync,
  renameSync,
  unlinkSync,
  chmodSync,
  promises,
};

export default fsShim;
