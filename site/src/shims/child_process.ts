type EventHandler = (...args: unknown[]) => void;

class StubStream {
  on(_event: string, _listener: EventHandler): this {
    return this;
  }
  end(_data?: unknown): this {
    return this;
  }
}

class StubChildProcess {
  pid = 0;
  stdout = new StubStream();
  stderr = new StubStream();
  stdin = new StubStream();

  on(event: string, listener: EventHandler): this {
    if (event === 'error') {
      queueMicrotask(() => listener(new Error('child_process.spawn is disabled in browser preview')));
    }
    return this;
  }

  kill(): boolean {
    return false;
  }
}

export function execFileSync(): never {
  throw new Error('child_process.execFileSync is not available in browser');
}

export function execFile(
  _file: string,
  _args?: unknown,
  _options?: unknown,
  callback?: (err: Error | null, stdout: string, stderr: string) => void,
): StubChildProcess {
  const cb =
    typeof callback === 'function'
      ? callback
      : typeof _options === 'function'
        ? (_options as (err: Error | null, stdout: string, stderr: string) => void)
        : typeof _args === 'function'
          ? (_args as (err: Error | null, stdout: string, stderr: string) => void)
          : undefined;
  if (cb) {
    queueMicrotask(() => cb(new Error('child_process.execFile is not available in browser'), '', ''));
  }
  return new StubChildProcess();
}

export function spawn(): StubChildProcess {
  return new StubChildProcess();
}

export function spawnSync(): {
  status: number;
  stdout: string;
  stderr: string;
  error: Error;
} {
  return {
    status: 1,
    stdout: '',
    stderr: '',
    error: new Error('child_process.spawnSync is not available in browser'),
  };
}

const childProcessShim = {
  execFileSync,
  execFile,
  spawn,
  spawnSync,
};

export default childProcessShim;
