export function isatty(_fd?: number): boolean {
  return false;
}

export class WriteStream {
  columns = 120;
  rows = 40;
  isTTY = false;

  constructor(_fd?: number) {}

  on(_event: string, _listener: (...args: unknown[]) => void): this {
    return this;
  }

  destroy(): this {
    return this;
  }
}

export class ReadStream {
  isTTY = false;

  constructor(_fd?: number) {}

  on(_event: string, _listener: (...args: unknown[]) => void): this {
    return this;
  }

  destroy(): this {
    return this;
  }
}

const ttyShim = {
  isatty,
  WriteStream,
  ReadStream,
};

export default ttyShim;
