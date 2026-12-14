export const EOL = '\n';

const TOTAL_MEM_BYTES = 32 * 1024 * 1024 * 1024;
const FREE_MEM_BYTES = Math.round(18.4 * 1024 * 1024 * 1024);

export function homedir(): string {
  return '/Users/dev';
}

export function totalmem(): number {
  return TOTAL_MEM_BYTES;
}

export function freemem(): number {
  return FREE_MEM_BYTES;
}

export function tmpdir(): string {
  return '/tmp';
}

export function platform(): string {
  return 'darwin';
}

export function arch(): string {
  return 'arm64';
}

export function hostname(): string {
  return 'dev-workstation';
}

const osShim = {
  EOL,
  homedir,
  totalmem,
  freemem,
  tmpdir,
  platform,
  arch,
  hostname,
};

export default osShim;
