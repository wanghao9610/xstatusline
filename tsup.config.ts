import { readFileSync } from 'node:fs';
import { defineConfig } from 'tsup';

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as {
  version: string;
};

export default defineConfig({
  entry: {
    cli: 'src/cli.ts',
  },
  format: ['esm'],
  target: 'node20',
  platform: 'node',
  splitting: true,
  sourcemap: process.env.XSTATUSLINE_SOURCEMAP === '1',
  clean: true,
  dts: false,
  shims: false,
  treeshake: true,
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
  },
});
