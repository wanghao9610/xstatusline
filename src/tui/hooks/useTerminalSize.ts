import { useEffect, useState } from 'react';
import { useStdout } from 'ink';

export interface TerminalSize {
  columns: number;
  rows: number;
}

const DEFAULT_COLUMNS = 100;
const DEFAULT_ROWS = 30;

function readSize(stdout?: NodeJS.WriteStream): TerminalSize {
  const columns =
    typeof stdout?.columns === 'number' && stdout.columns > 0
      ? stdout.columns
      : typeof process.stdout.columns === 'number' && process.stdout.columns > 0
        ? process.stdout.columns
        : DEFAULT_COLUMNS;
  const rows =
    typeof stdout?.rows === 'number' && stdout.rows > 0
      ? stdout.rows
      : typeof process.stdout.rows === 'number' && process.stdout.rows > 0
        ? process.stdout.rows
        : DEFAULT_ROWS;
  return { columns, rows };
}

/**
 * Subscribe to terminal stdout resize events and return live `{ columns, rows }`
 * with safe fallbacks for non-TTY test environments.
 */
export function useTerminalSize(): TerminalSize {
  const { stdout } = useStdout();
  const [size, setSize] = useState<TerminalSize>(() => readSize(stdout));

  useEffect(() => {
    const stream = stdout ?? process.stdout;
    if (!stream || typeof stream.on !== 'function') {
      return undefined;
    }

    const handleResize = () => {
      const next = readSize(stream);
      setSize((prev) => (prev.columns === next.columns && prev.rows === next.rows ? prev : next));
    };

    handleResize();
    stream.on('resize', handleResize);
    return () => {
      if (typeof stream.off === 'function') {
        stream.off('resize', handleResize);
      } else if (typeof stream.removeListener === 'function') {
        stream.removeListener('resize', handleResize);
      }
    };
  }, [stdout]);

  return size;
}
