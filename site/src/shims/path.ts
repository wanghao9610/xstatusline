export const sep = '/';
export const delimiter = ':';

const DEFAULT_CWD = '/Users/dev/projects/xstatusline';

function normalizeSegments(parts: string[], allowAboveRoot: boolean): string[] {
  const out: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') {
      continue;
    }
    if (part === '..') {
      if (out.length > 0 && out[out.length - 1] !== '..') {
        out.pop();
      } else if (allowAboveRoot) {
        out.push('..');
      }
    } else {
      out.push(part);
    }
  }
  return out;
}

export function isAbsolute(p: string): boolean {
  return p.startsWith('/');
}

export function normalize(p: string): string {
  if (!p) {
    return '.';
  }
  const clean = p.replace(/\\/g, '/');
  const absolute = clean.startsWith('/');
  const trailingSlash = clean.length > 1 && clean.endsWith('/');
  const segments = normalizeSegments(clean.split('/'), !absolute);
  let out = segments.join('/');
  if (!out && !absolute) {
    out = '.';
  }
  if (out && trailingSlash) {
    out += '/';
  }
  return (absolute ? '/' : '') + out;
}

export function join(...paths: string[]): string {
  const filtered = paths.filter((p) => typeof p === 'string' && p.length > 0);
  if (filtered.length === 0) {
    return '.';
  }
  return normalize(filtered.join('/'));
}

export function resolve(...paths: string[]): string {
  let resolvedPath = '';
  let resolvedAbsolute = false;

  for (let i = paths.length - 1; i >= -1 && !resolvedAbsolute; i -= 1) {
    const p = i >= 0 ? paths[i] : DEFAULT_CWD;
    if (!p) {
      continue;
    }
    const clean = p.replace(/\\/g, '/');
    resolvedPath = resolvedPath ? `${clean}/${resolvedPath}` : clean;
    resolvedAbsolute = clean.startsWith('/');
  }

  const segments = normalizeSegments(resolvedPath.split('/'), !resolvedAbsolute);
  return `${resolvedAbsolute ? '/' : ''}${segments.join('/')}` || (resolvedAbsolute ? '/' : '.');
}

export function dirname(p: string): string {
  if (!p) {
    return '.';
  }
  const clean = p.replace(/\\/g, '/');
  const hasRoot = clean.startsWith('/');
  let end = clean.length;
  while (end > 1 && clean[end - 1] === '/') {
    end -= 1;
  }
  const trimmed = clean.slice(0, end);
  const slashIdx = trimmed.lastIndexOf('/');
  if (slashIdx === -1) {
    return '.';
  }
  if (slashIdx === 0) {
    return '/';
  }
  return trimmed.slice(0, slashIdx) || (hasRoot ? '/' : '.');
}

export function basename(p: string, suffix?: string): string {
  if (!p) {
    return '';
  }
  const clean = p.replace(/\\/g, '/');
  let end = clean.length;
  while (end > 0 && clean[end - 1] === '/') {
    end -= 1;
  }
  if (end === 0) {
    return '';
  }
  const start = clean.lastIndexOf('/', end - 1) + 1;
  const base = clean.slice(start, end);
  if (suffix && base.endsWith(suffix) && base.length >= suffix.length) {
    return base.slice(0, base.length - suffix.length);
  }
  return base;
}

export function extname(p: string): string {
  const base = basename(p);
  const dotIdx = base.lastIndexOf('.');
  if (dotIdx <= 0) {
    return '';
  }
  return base.slice(dotIdx);
}

export function relative(from: string, to: string): string {
  const fromResolved = resolve(from);
  const toResolved = resolve(to);
  if (fromResolved === toResolved) {
    return '';
  }
  const fromParts = fromResolved.split('/').filter(Boolean);
  const toParts = toResolved.split('/').filter(Boolean);
  let common = 0;
  while (common < fromParts.length && common < toParts.length && fromParts[common] === toParts[common]) {
    common += 1;
  }
  const up = Array<string>(fromParts.length - common).fill('..');
  const down = toParts.slice(common);
  return [...up, ...down].join('/');
}

export interface ParsedPath {
  root: string;
  dir: string;
  base: string;
  ext: string;
  name: string;
}

export function parse(p: string): ParsedPath {
  const root = isAbsolute(p) ? '/' : '';
  const dir = dirname(p);
  const base = basename(p);
  const ext = extname(base);
  const name = ext ? base.slice(0, -ext.length) : base;
  return { root, dir: p ? dir : '', base, ext, name };
}

export function format(pathObject: Partial<ParsedPath>): string {
  const dir = pathObject.dir || pathObject.root || '';
  const base = pathObject.base || `${pathObject.name ?? ''}${pathObject.ext ?? ''}`;
  if (!dir) {
    return base;
  }
  return dir === pathObject.root ? `${dir}${base}` : `${dir}/${base}`;
}

export interface PathApi {
  sep: string;
  delimiter: string;
  isAbsolute: typeof isAbsolute;
  normalize: typeof normalize;
  join: typeof join;
  resolve: typeof resolve;
  dirname: typeof dirname;
  basename: typeof basename;
  extname: typeof extname;
  relative: typeof relative;
  parse: typeof parse;
  format: typeof format;
  posix: PathApi;
  win32: PathApi;
}

const pathShim = {
  sep,
  delimiter,
  isAbsolute,
  normalize,
  join,
  resolve,
  dirname,
  basename,
  extname,
  relative,
  parse,
  format,
} as PathApi;

pathShim.posix = pathShim;
pathShim.win32 = pathShim;

export const posix = pathShim;
export const win32 = pathShim;
export default pathShim;
